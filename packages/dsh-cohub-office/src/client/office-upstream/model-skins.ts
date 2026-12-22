/**
 * 模型身份 → 社区原画皮肤（本地换皮，最小适配）。
 *
 * 素材是已随包存在的三视图图集 `assets/office-community/<id>.png`（2048²，front/side/back 三列），
 * 由后端同源只读端点 `/api/cohub/office/assets/<id>.png` 提供；裁帧几何来自
 * `src/client/index.js` 的 OFFICE_ARTWORK_VIEWS（与 assets/office-community/manifest.json 一致）。
 * 这里只做一件事：把某一列**裁成一个站姿单帧**，交给原生 Character 的 sprite 层（而非 img 赋值整张图集）。
 *
 * 边界（如实写死）：
 *  - 素材只有正/侧/背三张**站姿**，没有步行帧。本轮只验证人物身份、朝向与比例；
 *    不伪造 walk1..4，也不把单帧变形冒充新 walkcycle。
 *  - 模型决定身份、职责只装饰：家族 → 皮肤在 FAMILY_SKIN 里唯一确定，责任/role 绝不参与选皮肤。
 *    未知家族返回 null（保持原生中性默认 + UI 明说「未提供皮肤」），绝不冒充任何已知角色。
 *  - 不改 reducer / BFS / walk / 房间渲染。
 */

import type { CSSProperties } from "react";

export type SkinViewName = "front" | "side" | "back";

export interface SkinView {
  sourceW: number;
  sourceH: number;
  footX: number;
  footY: number;
  bodyHeight: number;
  rect: [number, number, number, number];
}

export interface SkinPack {
  id: string;
  /** 端点文件名：/api/cohub/office/assets/<file> */
  file: string;
  width: number;
  height: number;
  views: Record<SkinViewName, SkinView>;
}

/** 三家社区原画（与 OFFICE_ARTWORK_VIEWS 同源同值）。 */
export const SKIN_PACKS: Record<string, SkinPack> = {
  deepseek: {
    id: "deepseek",
    file: "deepseek.png",
    width: 2048,
    height: 2048,
    views: {
      front: { sourceW: 924, sourceH: 1658, footX: 398.469, footY: 1641, bodyHeight: 1626, rect: [20, 20, 620, 1113] },
      side: { sourceW: 812, sourceH: 1645, footX: 246.5232, footY: 1638, bodyHeight: 1633, rect: [694, 20, 620, 1256] },
      back: { sourceW: 891, sourceH: 1631, footX: 482.4765, footY: 1624, bodyHeight: 1619, rect: [1368, 20, 620, 1135] },
    },
  },
  gpt: {
    id: "gpt",
    file: "gpt.png",
    width: 2048,
    height: 2048,
    views: {
      front: { sourceW: 1010, sourceH: 1586, footX: 752.995, footY: 1568.5, bodyHeight: 1553, rect: [20, 20, 620, 974] },
      side: { sourceW: 715, sourceH: 1948, footX: 518.0175, footY: 1941, bodyHeight: 1936, rect: [694, 20, 620, 1689] },
      back: { sourceW: 924, sourceH: 1673, footX: 290.0436, footY: 1666, bodyHeight: 1661, rect: [1368, 20, 620, 1123] },
    },
  },
  gemini: {
    id: "gemini",
    file: "gemini.png",
    width: 2048,
    height: 2048,
    views: {
      front: { sourceW: 933, sourceH: 1613, footX: 396.4729, footY: 1596.5, bodyHeight: 1582, rect: [20, 20, 620, 1072] },
      side: { sourceW: 738, sourceH: 1580, footX: 149.0022, footY: 1573, bodyHeight: 1568, rect: [694, 20, 620, 1327] },
      back: { sourceW: 922, sourceH: 1572, footX: 414.9922, footY: 1565, bodyHeight: 1560, rect: [1368, 20, 620, 1057] },
    },
  },
};

/** 模型家族（officeModelFamily 的产出）→ 皮肤 id。职责、角色 id 一律不在这里出现。 */
const FAMILY_SKIN: Record<string, string> = { tide: "deepseek", orbit: "gpt", gpt: "gpt", prism: "gemini" };

/** 原生 Character 的身高（px）。原生默认 78；原画细节更多，取 92 仍不挡桌椅与标签。 */
export const SKIN_BODY_PX = 92;

export function skinPackForModelFamily(family: string): SkinPack | null {
  const id = FAMILY_SKIN[String(family ?? "").trim()];
  return id ? SKIN_PACKS[id] ?? null : null;
}

export function skinPackById(id: string): SkinPack | null {
  return SKIN_PACKS[String(id ?? "").trim()] ?? null;
}

/**
 * 原生四个 sprite 朝向 → 图集视图 + 是否水平镜像。
 * 只有正/背两视图参与（侧视图留给点名/详情，避免斜走时错位）：
 * down-left(原生回落) 与 up-right 都是正面，up-left/down-left 靠镜像区分左右。
 */
export function skinViewForDirection(direction: string): { view: SkinViewName; mirror: boolean } {
  const dir = String(direction ?? "");
  return { view: dir.startsWith("rear") ? "back" : "front", mirror: dir.endsWith("right") };
}

export interface SkinFrame {
  url: string;
  view: SkinViewName;
  mirror: boolean;
  bodyHeight: number;
  bodyWidth: number;
  style: CSSProperties;
}

const BASE = (id: string) => `/api/cohub/office/assets/${SKIN_PACKS[id]?.file ?? id + ".png"}`;

/**
 * 单帧取景样式：元素尺寸 = 整张源图按 height/bodyHeight 缩放后的尺寸，
 * 背景是整张图集按同一比例放大，位移到 rect 这一列 —— 因此 rect 区域正好填满元素，
 * 等比无拉伸，脚锚落在元素底边中点（与原生 `.char-sprite` 的底边对齐方式一致）。
 */
export function skinFrameFor(
  packId: string,
  direction: string,
  height: number = SKIN_BODY_PX,
  atlasBase?: string,
): SkinFrame | null {
  const pack = skinPackById(packId);
  if (!pack) return null;
  const { view: viewName, mirror } = skinViewForDirection(direction);
  const view = pack.views[viewName];
  if (!view) return null;
  const h = Number.isFinite(height) && height > 0 ? height : SKIN_BODY_PX;
  const zoom = h / view.bodyHeight;
  const w = view.sourceW * zoom;
  const hh = view.sourceH * zoom;
  const scale = w / view.rect[2];
  const url = atlasBase ? joinBase(atlasBase, pack.file) : BASE(pack.id);
  // footX/footY 是**源图**坐标（与 bodyHeight / sourceW 同一坐标系）；
  // 镜像按整张源图宽翻转，不是按裁窗宽 —— 否则 gpt 这类窗口偏右的角色会锚错。
  const footX = (mirror ? view.sourceW - view.footX : view.footX) * zoom;
  const footY = view.footY * zoom;
  const style: CSSProperties = {
    width: round(w) + "px",
    height: round(hh) + "px",
    backgroundImage: `url(${url})`,
    backgroundRepeat: "no-repeat",
    backgroundSize: `${round(pack.width * scale)}px ${round(pack.height * scale)}px`,
    backgroundPosition: `${round(-view.rect[0] * scale)}px ${round(-view.rect[1] * scale)}px`,
    transform: mirror ? "scaleX(-1)" : "none",
    position: "absolute",
    left: `calc(50% - ${round(footX)}px)`,
    top: `calc(100% - ${round(footY)}px)`,
  };
  return { url, view: viewName, mirror, bodyHeight: h, bodyWidth: round(w), style };
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/** `atlasBase` 形如 '/api/cohub/office/assets' 或 'https://host/api/cohub/office/assets'。 */
export function joinBase(base: string, file: string): string {
  const b = String(base ?? "").replace(/\/+$/, "");
  return b === "" ? file : `${b}/${file}`;
}

// ── idle 动画（透明 WebM + poster） ──────────────────────────────────────────
/**
 * 已接入 deepseek / gpt 正面待机；每段使用各自的画布与脚锚。
 * Whale runtime 已裁到 alpha 包围盒，保持原 141×240 参数。
 * GPT final 尚未交付：暂按 834×1112（3:4）完整画布，保留脚锚/体高校准参数，
 * 不套用 Whale 的窄裁窗；final poster 到位后以其 alpha 与脚底校准。
 */
export interface IdleClipMeta {
  clipId: string;
  /** 端点相对文件名（`<base>/animations/<file>`）。 */
  file: string;
  posterFile: string;
  /** 完整 runtime 画布，不截掉翼尾。 */
  width: number;
  height: number;
  /** 画布内脚点与实际体高；未校准时以画布底边/高度为基准。 */
  footX: number;
  footY?: number;
  bodyHeight?: number;
}

export const IDLE_CLIPS: Record<string, IdleClipMeta> = {
  deepseek: {
    clipId: "deepseek-idle",
    file: "deepseek-idle.webm",
    posterFile: "deepseek-idle-poster.png",
    width: 141,
    height: 240,
    footX: 62.135,
  },
  gpt: {
    clipId: "gpt-idle",
    file: "gpt-idle.webm",
    posterFile: "gpt-idle-poster.png",
    width: 834,
    height: 1112,
    footX: 417,
    footY: 1112,
    bodyHeight: 1112,
  },
};

export interface IdleClipFrame {
  clipId: string;
  videoUrl: string;
  posterUrl: string;
  mirror: boolean;
  bodyHeight: number;
  bodyWidth: number;
  style: CSSProperties;
  label: string;
}

/**
 * idle 动画的**资格规则**（单一事实来源，纯函数、可单测）。
 *
 * 任务书要求「真正站定待机」才播，所以条件全部来自运行时观察而不是状态名猜测：
 *  0. `mode`：**会话状态的置信度**，与人物状态是两个不同维度。只有两种模式放行：
 *     - `ready`：拿到了本 Root 的权威会话/任务快照，人物状态可信；
 *     - `ambient`：本来就没有绑定会话，画面是纯演出，播不播都不构成"任务进度"陈述。
 *     `unknown` 一律不播：快照不可用 ≠ 任务结束，run adapter 在这种模式下只能清工作意图
 *     （`run-adapter.ts:96`，绝不 fake complete），人物背后可能仍有真实 job 在跑。
 *     此时播轻松待机会被读成「已经干完了」，是明确的错误信息。
 *  1. `active`：roster 投影里该角色**没有**在跑任务（正在推进任务的眨眼不是待机）；
 *  2. `stepping`：原生 Character 用**真实位置变化**判定的 250ms 步态窗口，走路/被挪动时必为 true；
 *  3. `state`：只接受 `idle` 与 `coffee-break`（休息**真的停下**也算待机）；
 *     `working` / `walking-*` / `new-hire` / `completed`（终态反馈）/ `changing-room` /
 *     `waiting`（在等工位）/ `talking-to-manager`（正在对话）一律不套正面 idle。
 * 另外 `typing` 为 true（外壳标记正在打字）时同样不播。
 */
export function idleClipEligible(input: {
  mode: string;
  state: string;
  stepping: boolean;
  typing: boolean;
  active: boolean;
}): boolean {
  // 白名单而不是黑名单：未来新增的模式默认不播，只有明确可信的两种放行。
  if (input.mode !== "ready" && input.mode !== "ambient") return false;
  if (input.active) return false;
  if (input.stepping) return false;
  if (input.typing) return false;
  return input.state === "idle" || input.state === "coffee-break";
}

/**
 * 皮肤 + 方向 → 可播放的 idle 片段取景。**背面/侧面返回 null**（原素材只有正面 idle，
 * 背面套正面 idle 会被看成「人转过来了但脸还在前面」）。没有片段的皮肤同样返回 null，
 * 调用方据此继续用静态帧，不会因此多发请求。
 */
export function idleClipFrameFor(
  packId: string,
  direction: string,
  height: number = SKIN_BODY_PX,
  assetBase?: string,
): IdleClipFrame | null {
  const meta = IDLE_CLIPS[String(packId ?? "").trim()];
  if (!meta) return null;
  const { view, mirror } = skinViewForDirection(direction);
  if (view !== "front") return null;
  const h = Number.isFinite(height) && height > 0 ? height : SKIN_BODY_PX;
  const zoom = h / (meta.bodyHeight ?? meta.height);
  const w = meta.width * zoom;
  const canvasHeight = meta.height * zoom;
  const footX = meta.footX * zoom;
  const footY = (meta.footY ?? meta.height) * zoom;
  const base = (assetBase ?? "/api/cohub/office/assets").replace(/\/+$/, "");
  // 镜像后视觉脚点在 box 内的 x = w − footX，所以 left 要按翻转后的位置算，脚点才仍落在格心。
  const anchorX = mirror ? w - footX : footX;
  const style: CSSProperties = {
    width: round(w) + "px",
    height: round(canvasHeight) + "px",
    position: "absolute",
    left: `calc(50% - ${round(anchorX)}px)`,
    top: `calc(100% - ${round(footY)}px)`,
  };
  return {
    clipId: meta.clipId,
    videoUrl: joinBase(base, "animations/" + meta.file),
    posterUrl: joinBase(base, "animations/" + meta.posterFile),
    mirror,
    bodyHeight: h,
    bodyWidth: round(w),
    style,
    label: "社区生成 idle 动画 · 仅正面站定",
  };
}
