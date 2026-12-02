// test/office-idle-clip-mode.ts —— 会话状态 unknown 时不得播「轻松待机」idle 动画。
// 用法：node --no-warnings test/office-idle-clip-mode.ts（在包根目录跑；test:all 自动收集）
//
// 修复对象（真机审查确认）：mode=unknown 表示本 Root 没拿到可靠的会话/任务权威，
// run-adapter 在这种模式下只能清工作意图、绝不 fake complete（run-adapter.ts:96）。
// 但人物背后可能仍有真实 job 在跑 —— 此时播「放松待机」会被读成「已经干完了」，
// 与原生任务徽标的 unknown 自相矛盾。因此资格规则增加 mode 维度：
//   ready（有权威快照）/ ambient（没绑定会话，纯演出）→ 允许静止正面 clip；
//   unknown → 一律不播，保持既有静态皮肤帧 / 上游 sprite（不造完成、不加工作动画）。
//
// 三层验证（全部真实，不造假绿）：
//   A. 纯函数资格矩阵（`idleClipEligible` 是唯一事实来源）；
//   B. 真实 React 18 + react-dom/server 渲染生产闭包里的 OfficeRoot（lib/office-upstream.js），
//      断言真实 DOM 的 data-mode 与 unknown 树里没有 idle 播放元素；
//   C. run-adapter 真实投影：unknown 下 activeRoles 为空且不产生 agent_completed。
// 说明（不掩盖）：`useMemo` 的同实例失效需要真实 client DOM runner，本包不安装 jsdom，
// 故对「ready→unknown 在同一 Root 实例上失效」用生产产物 `lib/office-upstream.js` 的
// deps 结构断言（deps 必须含 mode）+ A 层行为矩阵双覆盖；不声称做过同实例 DOM 更新。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

// 诊断日志隔离：绝不写生产 <dshHome>/logs/dsh-cohub/office.jsonl。
const logDir = path.join(tmpdir(), "cohub-tests");
mkdirSync(logDir, { recursive: true });
process.env.COHUB_OFFICE_LOG = path.join(logDir, "office-idle-clip-mode.jsonl");

const { idleClipEligible, idleClipFrameFor, skinPackForModelFamily } = await import("../src/client/office-upstream/model-skins.ts");
const { reconcileRuns, createRunLedger, nativeSkinForModelFamily } = await import("../src/client/office-upstream/run-adapter.ts");

let pass = 0;
let fail = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    fail += 1;
    console.log(`  ✗ ${name}  ← ${(error as Error).message}`);
  }
}

// ── A. 资格矩阵：mode 是白名单维度 ─────────────────────────────────────────
/** 与 OfficeRoot.scope.idleClip 完全相同的组合：资格通过才去取帧（皮肤/方向边界在取帧里）。 */
function playable(mode: string, extra: Partial<{ state: string; stepping: boolean; typing: boolean; active: boolean; pack: string; direction: string }> = {}) {
  const eligible = idleClipEligible({
    mode,
    state: extra.state ?? "idle",
    stepping: extra.stepping ?? false,
    typing: extra.typing ?? false,
    active: extra.active ?? false,
  });
  if (!eligible) return null;
  return idleClipFrameFor(extra.pack ?? "deepseek", extra.direction ?? "front-left", 92, "/api/cohub/office/assets");
}

console.log("[A] 资格矩阵（mode × 人物状态）");
check("模型家族 orbit/gpt 命中 GPT，Whale/Gemini 保持原映射", () => {
  for (const family of ["orbit", "gpt"]) {
    assert.equal(skinPackForModelFamily(family)?.id, "gpt");
    assert.equal(nativeSkinForModelFamily(family), "gpt");
  }
  assert.equal(nativeSkinForModelFamily("tide"), "deepseek");
  assert.equal(nativeSkinForModelFamily("prism"), "gemini");
  assert.equal(nativeSkinForModelFamily("unknown"), "Claude-1");
});
check("ready + 站定 idle + 非 active → 可播（原有正路径不回归）", () => {
  assert.notEqual(playable("ready"), null);
});
check("unknown + 站定 idle + 非 active → 不播（核心修复）", () => {
  assert.equal(playable("unknown"), null, "会话状态未明时不得播轻松待机");
});
check("ambient + 站定 idle → 可播（没绑定会话，纯演出）", () => {
  assert.notEqual(playable("ambient"), null);
});
check("unknown + coffee-break → 仍不播（休息态也要 mode 可信）", () => {
  assert.equal(playable("unknown", { state: "coffee-break" }), null);
});
check("unknown + working → 不播（不 show 工作动画）", () => {
  assert.equal(playable("unknown", { state: "working" }), null);
});
check("unknown + walking-to-desk → 不播", () => {
  assert.equal(playable("unknown", { state: "walking-to-desk" }), null);
});
check("ready + active（真实 job 在跑）→ 不播", () => {
  assert.equal(playable("ready", { active: true }), null);
});
check("ambient + active（理论上 ambient 无 active）→ 仍由 active 拒绝", () => {
  assert.equal(playable("ambient", { active: true }), null);
});
check("ready + stepping（还在走）→ 不播", () => {
  assert.equal(playable("ready", { stepping: true }), null);
});
check("ready + typing → 不播", () => {
  assert.equal(playable("ready", { typing: true }), null);
});
check("未定义/未来 mode（白名单外）→ 不播（默认保守）", () => {
  for (const mode of ["", "stale", "loading", "UNKNOWN"]) assert.equal(playable(mode), null, `mode=${mode}`);
});
check("ready + 背面 → null（素材边界不因本次修复改变）", () => {
  assert.equal(playable("ready", { direction: "rear-left" }), null);
});
check("两家 ready/ambient 正面可播，未知/移动/工作/背向不播", () => {
  for (const pack of ["deepseek", "gpt"]) {
    for (const mode of ["ready", "ambient"]) assert.notEqual(playable(mode, { pack }), null);
    for (const extra of [{ stepping: true }, { typing: true }, { active: true }, { state: "working" }, { direction: "rear-left" }]) {
      assert.equal(playable("ready", { pack, ...extra }), null);
    }
    assert.equal(playable("unknown", { pack }), null);
  }
  for (const pack of ["gemini", "unknown"]) assert.equal(playable("ready", { pack }), null);
});
check("GPT 固定 ID / 认证路径，完整 3:4 画布与独立脚锚", () => {
  const gpt = playable("ready", { pack: "gpt" })!;
  assert.equal(gpt.clipId, "gpt-idle");
  assert.equal(gpt.videoUrl, "/api/cohub/office/assets/animations/gpt-idle.webm");
  assert.equal(gpt.posterUrl, "/api/cohub/office/assets/animations/gpt-idle-poster.png");
  assert.equal(gpt.bodyWidth, 69);
  assert.equal(gpt.style.top, "calc(100% - 92px)");
  assert.equal(gpt.style.left, "calc(50% - 34.5px)");
  assert.equal(playable("ready")!.bodyWidth, 54.05);
});
check("ready + 移动中 front → 资格通过但取帧仍受方向约束（不改行为）", () => {
  assert.notEqual(playable("ready", { direction: "front-right" }), null);
});

// ── B. 真实 React 18 渲染生产闭包：data-mode 诚实 ─────────────────────────
const req = createRequire(import.meta.url);
function loadServer(): any {
  try {
    return req("react-dom/server");
  } catch {
    const explicit = process.env.COHUB_TEST_REACT;
    if (!explicit) throw new Error("缺真实 react-dom/server，且未设 COHUB_TEST_REACT");
    const dir = explicit.replace(/[\\/]react([\\/]index\.js)?$/, "");
    for (const candidate of [dir + "/react-dom/server", dir + "/react-dom/server.node.js"]) {
      try {
        return req(candidate);
      } catch {
        /* 下一个候选 */
      }
    }
    throw new Error("无法从 " + dir + " 加载 react-dom/server");
  }
}

console.log("[B] 真实 React 18 渲染（生产闭包 OfficeRoot）");
if (!existsSync(path.join(process.cwd(), "lib", "office-upstream.js"))) {
  console.error("[office-idle-clip-mode] ERROR 缺 lib/office-upstream.js：先跑 bun run build:office");
  process.exit(1);
}
const { native, React } = await import("./helpers/native-office.ts");
const server = loadServer();
check("真实播放器：GPT source 缺失立即保留图集/Claude-1 底层，不挂空 video", () => {
  for (const fallbackId of ["decoded-gpt-atlas", "Claude-1"]) {
    const html = server.renderToStaticMarkup(React.createElement(native.AnimatedIdleSkin, {
      clip: { ...playable("ready", { pack: "gpt" })!, videoUrl: "", posterUrl: "" },
      name: "GPT", color: "#7cbaaa", playing: true, state: "idle",
      fallback: React.createElement("span", { "data-source-fallback": fallbackId }),
    }));
    assert.match(html, new RegExp(`data-source-fallback="${fallbackId}"`));
    assert.match(html, /data-clip-id="gpt-idle"/);
    assert.doesNotMatch(html, /<video|data-clip-poster/);
  }
});
const BASE = (rel: string) => "/api/cohub/office/assets/claude-office/" + rel;
const ROLES = [
  { id: "co-fixer", name: "co-fixer", spriteBase: "deepseek" },
  { id: "co-oracle", name: "co-oracle", spriteBase: "gpt" },
];
const renderMode = (mode: string) =>
  String(server.renderToStaticMarkup(React.createElement(native.OfficeRoot, { assetUrl: BASE, roles: ROLES, runs: [], mode, motion: false })));

const htmlReady = renderMode("ready");
const htmlUnknown = renderMode("unknown");
const htmlAmbient = renderMode("ambient");
check("真实 DOM：ready 根节点 data-mode=ready", () => {
  assert.match(htmlReady, /data-mode="ready"/);
});
check("真实 DOM：unknown 根节点 data-mode=unknown（不冒充 ready）", () => {
  assert.match(htmlUnknown, /data-mode="unknown"/);
});
check("真实 DOM：ambient 根节点 data-mode=ambient", () => {
  assert.match(htmlAmbient, /data-mode="ambient"/);
});
check("真实 DOM：unknown 树里没有任何 idle 播放元素（<video>/poster）", () => {
  assert.equal(/<video/i.test(htmlUnknown), false, "unknown 不得出现 idle 视频元素");
  assert.equal(/deepseek-idle/i.test(htmlUnknown), false, "unknown 不得引用 idle 片段端点");
});
check("真实 DOM：ready/ambient 渲染正常完成（无异常、场景根唯一）", () => {
  for (const [name, html] of [["ready", htmlReady], ["ambient", htmlAmbient]] as const) {
    assert.equal(html.split("cohub-upstream-office-viewport").length - 1, 1, name + " 视口层唯一");
  }
});

// ── B2. 生产产物里的 scope 依赖：mode 必须在 deps 里 ─────────────────────
// 这是本包唯一能覆盖「同实例 useMemo 失效」的手段（无 DOM runner，见文件头说明）：
// 直接检查真实构建产物 lib/office-upstream.js 的 deps 数组，缺 mode 会被立刻抓出。
const artifact = readFileSync(path.join(process.cwd(), "lib", "office-upstream.js"), "utf8");
check("生产闭包：scope useMemo deps 含 mode（ready→unknown 必然重建 scope）", () => {
  assert.match(
    artifact,
    /\[assetKey,\s*roleKey,\s*skinBase,\s*motion,\s*mode(?:,\s*decodedSkins)?\]/,
    "lib/office-upstream.js 里的 scope deps 必须含 mode",
  );
});
check("生产闭包：idleClip 把 mode 传给资格判定（不是只写在注释里）", () => {
  assert.match(artifact, /idleClipEligible\(\{[^}]*mode/);
});

// ── C. run-adapter 真实投影：unknown 不 fake completed ────────────────────
console.log("[C] run-adapter：unknown 语义（不伪造完成）");
const runSet = [
  { id: "run-1", role: "co-fixer", task: "改代码", status: "running" as const },
  { id: "run-2", role: "co-oracle", task: "审查", status: "starting" as const },
];
check("ready：两个 run 都进 activeRoles", () => {
  const projection = reconcileRuns(createRunLedger(), runSet, "ready", new Set(["co-fixer", "co-oracle"]));
  assert.deepEqual([...projection.activeRoles].sort(), ["co-fixer", "co-oracle"]);
});
check("unknown：activeRoles 清空，且绝不产生 agent_completed", () => {
  const ledger = createRunLedger();
  reconcileRuns(ledger, runSet, "ready", new Set(["co-fixer", "co-oracle"]));
  const projection = reconcileRuns(ledger, runSet, "unknown", new Set(["co-fixer", "co-oracle"]));
  assert.equal(projection.activeRoles.size, 0, "unknown 不能宣称任何人在工作");
  assert.equal(
    projection.actions.some((a: any) => a.type === "agent_completed"),
    false,
    "unknown 绝不能伪造完成",
  );
  assert.equal(
    projection.actions.some((a: any) => a.type === "agent_working"),
    false,
    "unknown 也不能补发工作动画",
  );
});

console.log(`\noffice-idle-clip-mode: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
