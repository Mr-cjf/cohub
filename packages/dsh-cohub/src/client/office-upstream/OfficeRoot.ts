/** DSH → Claude-Office 原生 reducer / BFS / Character 的唯一场景入口。 */
import React, { createElement as h, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { initialOfficeState, reduceOffice, stepOffice, type OfficeState, type OfficeEnv } from "../../../vendor/claude-office/src/officeReducer";
import { findWaypointPath } from "../../../vendor/claude-office/src/agentManager";
import { ROOMS } from "../../../vendor/claude-office/src/rooms";
import { getRoomImage } from "../../../vendor/claude-office/src/theme";
import { OfficeAssetContext } from "../../../vendor/claude-office/src/officeSpriteOverride";
import Character from "../../../vendor/claude-office/src/components/Character";
import RoomBackdrop from "../../../vendor/claude-office/src/components/RoomBackdrop";
import FurnitureRenderer from "../../../vendor/claude-office/src/components/FurnitureRenderer";
import resources from "../../../assets.generated.json";
import { reconcileRuns, createRunLedger, selectScopedRuns, nativeSkinForModelFamily } from "./run-adapter";
import { createDispatcher, framesFromMs, planRosterSync, withoutKeys } from "./dispatch-adapter";
import { SKIN_BODY_PX, skinFrameFor, skinPackById, idleClipFrameFor, idleClipEligible } from "./model-skins";
import AnimatedIdleSkin from "./animated-idle-skin";
import { useDecodedImages } from "./decoded-images";

export type OfficeRunStatus = "starting" | "running" | "completed" | "failed" | "timeout" | "aborted";
export type OfficeMode = "ready" | "unknown" | "ambient";
export interface OfficeRoleSpec { id: string; name: string; spriteBase: string; hat?: string }
/**
 * 一条投影给原生 reducer 的 run。`rootSessionId` 是**身份的一部分**：
 * 全局办公室里不同会话可以有同 id run，投影键必须是 (root, id)。
 */
export interface OfficeRunSpec { id: string; role: string; task: string; status: OfficeRunStatus; startedAt: number; endedAt?: number; rootSessionId?: string }
export interface OfficeRootProps {
  assetUrl: string | ((relative: string) => string);
  roles: OfficeRoleSpec[]; runs: OfficeRunSpec[]; mode: OfficeMode;
  selectedRole?: string | null; onSelectRole?: (id: string) => void; motion?: boolean;
  /**
   * 社区原画图集端点前缀（如 '/api/cohub/office/assets'）。
   * 省略时从 assetUrl 末段去掉 `claude-office` 推导：皮肤帧只读已注册的同源图集，不开新路由。
   */
  skinAssetBase?: string;
  /** 默认 fit；每个挂载实例独立，轮询不改它。数值 zoom 为初始手动比例。 */
  zoom?: "fit" | number;
  viewport?: { height?: number | string };
}

export const OFFICE_WORLD = { width: 960, height: 717 };
export function clampOfficeZoom(value: number): number { return Math.min(2.5, Math.max(.5, Number.isFinite(value) ? value : 1)); }
// fit 在窄栏可低于 50%，确保 360px 下看全；手动缩放严格 50–250%。
export function fitOfficeZoom(width: number, height: number): number {
  return Math.min(2.5, Math.max(.1, Math.min(Math.max(1,width) / 960, Math.max(1,height) / 717)));
}

/** `/api/cohub/office/assets/claude-office` → `/api/cohub/office/assets`（末段是上游资源目录）。 */
function deriveSkinAssetBase(assetUrl: string | ((relative: string) => string)): string {
  const raw = typeof assetUrl === "function" ? assetUrl("") : assetUrl;
  return String(raw ?? "").trim().replace(/\/+$/, "").replace(/\/[^/]+$/, "");
}
const ROOM = ROOMS["main-office"];
const ALLOWED = new Set(resources.map(r => r.path));
const EMPTY_IMAGE = "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";
// P1：房间图取**逻辑路径**（不带 base）。上游 RoomBackdrop 末端会再 resolve 一次，
// 若这里先 resolve 成端点 URL，二次 resolve 会把 URL 当相对路径查清单 → EMPTY_IMAGE（背景透明）。
const ROOM_ART_PATHS = {
  day: getRoomImage("day", true, p => p),
  night: getRoomImage("night", true, p => p),
};

export function OfficeRoot({assetUrl, roles, runs, mode, selectedRole = null, onSelectRole, motion = true, skinAssetBase, zoom = "fit", viewport}: OfficeRootProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [manualZoom, setManualZoom] = useState<number | null>(() => typeof zoom === "number" ? clampOfficeZoom(zoom) : null);
  const [size, setSize] = useState({width:960,height:717});
  const scale = manualZoom ?? fitOfficeZoom(size.width,size.height);
  const scaleRef = useRef(scale); scaleRef.current = scale;
  const previousScale = useRef({scale,width:960,height:717});
  useLayoutEffect(() => {
    const node = viewportRef.current; if (!node) return;
    const measure = () => setSize(old => {
      const width = node.clientWidth, height = node.clientHeight;
      return old.width === width && old.height === height ? old : {width,height};
    });
    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(node);
    window.addEventListener("resize",measure);
    return () => {observer?.disconnect();window.removeEventListener("resize",measure);};
  }, []);
  useLayoutEffect(() => {
    const node = viewportRef.current, old = previousScale.current;
    if (node && manualZoom !== null) {
      node.scrollLeft = (node.scrollLeft + old.width/2) * scale/old.scale - node.clientWidth/2;
      node.scrollTop = (node.scrollTop + old.height/2) * scale/old.scale - node.clientHeight/2;
    }
    previousScale.current = {scale,width:size.width,height:size.height};
  }, [scale,manualZoom,size.width,size.height]);
  useEffect(() => {
    const node = viewportRef.current; if (!node) return;
    const wheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      setManualZoom(clampOfficeZoom(scaleRef.current * Math.exp(-Math.max(-100,Math.min(100,event.deltaY))*.002)));
    };
    node.addEventListener("wheel",wheel,{passive:false});
    return () => node.removeEventListener("wheel",wheel);
  }, []);
  const adjustZoom = (step: number) => setManualZoom(clampOfficeZoom((Math.round(scaleRef.current*4)+step)/4));
  const [, render] = useState(0);
  const alive = useRef(false);
  const roster = useRef(new Set<string>());
  const active = useRef(new Set<string>());
  const ledger = useRef(createRunLedger());
  const furnitureState = useRef<Record<string,string>>({});
  const rolesRef = useRef(roles); rolesRef.current = roles;
  // assetUrl 可能是每次 render 新建的函数：用 ref 持有最新值，raf / scope 不因它重启。
  const assetRef = useRef(assetUrl); assetRef.current = assetUrl;
  const roleKey = roles.map(r => [r.id,r.name,r.spriteBase,r.hat ?? ""].join(":" )).join("|");
  // root 是身份的一部分：授权根从 A 换成 B 而 run id/role/status/task 全同，也必须重跑投影。
  const runKey = runs.map(r => [r.rootSessionId ?? "", r.id, r.role, r.status, r.task].join("\u0001")).join("\u0002");
  const assetKey = typeof assetUrl === "string" ? assetUrl : "fn";
  // 皮肤图集端点：调用方显式给就用它，否则从上游资源前缀推导（同一 origin，只读已注册图集）。
  const skinBase = (skinAssetBase ?? deriveSkinAssetBase(assetUrl)).replace(/\/+$/, "");
  const decodedSkins = useDecodedImages(roles.flatMap(role => {
    const frame = skinFrameFor(role.spriteBase, "front-left", SKIN_BODY_PX, skinBase);
    return frame ? [frame.url] : [];
  }));

  // 单一 dispatch：上游每个结果（含 schedule 递归产生的）都走这里。
  const dispatcher = useRef<ReturnType<typeof createDispatcher>>(null as never);
  if (!dispatcher.current) {
    const env = (): OfficeEnv => ({ now: Date.now(), live: true, random: Math.random,
      roster: roster.current, activeRoles: active.current,
      computePath: (from, to, room = "main-office") => findWaypointPath(from.x, from.y, to.x, to.y, ROOMS[room].waypoints ?? []),
    });
    const d = createDispatcher({
      reduce: (state, action) => reduceOffice(state, action, env()),
      setTimer: (fn, delayMs) => setTimeout(fn, delayMs),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      isRoleGone: (role) => (role ? !roster.current.has(role) : false),
      onResult: (result) => {
        for (const effect of result.effects) {
          // 家具保留上游反馈；音频、聊天和远程服务不接入。
          if (effect.kind === "furniture") furnitureState.current[effect.id] = effect.state;
        }
        if (alive.current) render(n => n + 1);
      },
    }, initialOfficeState([], Date.now()));
    (d as unknown as { onEffect: (effect: { kind: string; id?: string; state?: string }) => void }).onEffect = (effect) => {
      if (effect.kind === "furniture" && effect.id && effect.state) furnitureState.current[effect.id] = effect.state;
    };
    dispatcher.current = d;
  }

  useEffect(() => { alive.current = true; return () => {
    alive.current = false;
    // root 卸载：撤销全部排队 schedule，避免注销后仍往死组件里 dispatch。
    dispatcher.current.cancelAll();
  }; }, []);

  // 名册增删 + 任务投影：同一 effect 保证先上人再派任务。
  useEffect(() => {
    if (!alive.current) return;
    const d = dispatcher.current;
    const plan = planRosterSync(roster.current, roles);
    if (mode !== "ready" && ledger.current.mode !== mode) d.bumpGeneration();
    if (plan.remove.length) {
      for (const id of plan.remove) d.cancelRole(id);
      const state = d.getState();
      d.setState({ ...state,
        agents: state.agents.filter(a => !plan.remove.includes(a.id)),
        lobby: state.lobby.filter(id => !plan.remove.includes(id)),
        pendingStatus: withoutKeys(state.pendingStatus, plan.remove),
        meta: withoutKeys(state.meta, plan.remove) });
    }
    roster.current = new Set(roles.map(r => r.id));
    for (const role of (plan.add.length ? roles.filter(r => plan.add.includes(r.id)) : [])) {
      d.dispatch({ type: "agent_spawned", agent: { id: role.id, name: role.name, role: role.id } });
    }
    // 改名 / 换皮不重造 entity。
    const state = d.getState();
    d.setState({ ...state, agents: state.agents.map(a => {
      const spec = roles.find(r => r.id === a.id);
      return spec && spec.name !== a.name ? { ...a, name: spec.name } : a;
    }) });
    // 顺序是正确性条件：先算投影 → 再把本轮 active 集合落地 → 最后才发 idle。
    // 旧顺序用上一轮 active 判 idle，原生 reducer 的 roster_idle 会因
    // `env.activeRoles.has(id)` 直接拒绝（officeReducer.ts:1094），
    // 于是失去最后一个 run 的角色永久停在 working。
    const projection = reconcileRuns(ledger.current, runs, mode, roster.current);
    active.current = projection.activeRoles;
    const completed = new Set(projection.actions.flatMap(a => (a.type === "agent_completed" ? [a.agentId] : [])));
    for (const role of roles) {
      // 仍 active 的角色交给 agent_working；本轮刚显式完成的走原生 completed → 自动 idle。
      if (projection.activeRoles.has(role.id) || completed.has(role.id)) continue;
      const agent = d.getState().agents.find(a => a.id === role.id);
      if (!agent) continue;
      // idle 仍走原生咖啡巡游；只有工作/完成/入场态需要重新落回常驻 idle。
      if (agent.state === "working" || agent.state === "completed" || agent.state === "new-hire" || agent.state === "walking-to-desk") {
        d.dispatch({ type: "roster_idle", agentId: role.id });
      }
    }
    for (const action of projection.actions) d.dispatch(action);
    render(n => n + 1);
  }, [roleKey, runKey, mode]);

  // 原生时钟：props 抖动（assetUrl 身份、runs 新数组）不会重启 rAF。
  useEffect(() => {
    if (!motion) return;
    let raf = 0, last = performance.now();
    function tick(now: number) {
      // 上游 dt 单位是 60Hz 帧：毫秒必须除以 (1000/60)，并钳住单帧补帧数。
      const dt = framesFromMs(now - last);
      last = now;
      const result = stepOffice(dispatcher.current.getState(), dt, {
        now: Date.now(), live: true, random: Math.random,
        roster: roster.current, activeRoles: active.current,
        computePath: (from, to, room = "main-office") => findWaypointPath(from.x, from.y, to.x, to.y, ROOMS[room].waypoints ?? []),
      });
      if (result.changed || result.effects.length) dispatcher.current.apply(result);
      raf = requestAnimationFrame(tick);
    }
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [motion]);

  const scope = useMemo(() => ({
    resolve(path: string) {
      const base = assetRef.current;
      if (path.startsWith("data:")) return path;
      // 幂等：base 无论 string 还是生产函数，已解析过的端点 URL 都原样返回。
      // （上游 RoomBackdrop/theme 可能对同一个值再 resolve 一次，不幂等就会查清单失败。）
      const prefix = (typeof base === "function" ? base("") : base).replace(/\/$/, "");
      if (prefix !== "" && (path === prefix || path.startsWith(prefix + "/"))) return path;
      const rel = path.replace(/^\//, "");
      // 精确清单：不会探测缺失的季节皮肤、外网或任意路径。
      if (!ALLOWED.has(rel)) return EMPTY_IMAGE;
      // 唯一的 base 消费点：函数型 base 只在这里调用一次。
      return typeof base === "function" ? base(rel) : prefix + "/" + rel;
    },
    sprites: new Map(roles.map(r => [r.id,
      ALLOWED.has(`sprites/characters/${r.spriteBase}-front-left.png`) ? r.spriteBase : "Claude-1"])),
    /**
     * PATCH (cohub): 模型身份 → 原生 sprite 层显示的社区原画单帧（图集里的一列站姿）。
     * - 只按 role.spriteBase（由模型家族决定）选皮肤，职责/角色名不参与；
     * - 未提供皮肤的家族返回 null，仍然走上游中性默认 sprite，绝不冒充任何已知角色；
     * - 站姿素材没有步行帧：这里只给站姿取景，不合成 walkcycle。
     */
    skinFrame(roleId: string, direction: string): { style: CSSProperties; view: string; mirror: boolean; label: string; bodyHeight: number; bodyWidth: number } | null {
      const role = roles.find(r => r.id === roleId);
      const packId = role?.spriteBase ?? "";
      if (!skinPackById(packId)) return null;
      const frame = skinFrameFor(packId, direction, SKIN_BODY_PX, skinBase);
      if (!frame || !decodedSkins.has(frame.url)) return null;
      return {
        style: { ...frame.style, backgroundImage: `url(${decodedSkins.get(frame.url)})` }, view: frame.view, mirror: frame.mirror,
        label: `${role?.name ?? roleId} · 社区原画站姿`,
        bodyHeight: frame.bodyHeight, bodyWidth: frame.bodyWidth,
      };
    },
    /**
     * PATCH (cohub) G: idle 动画片段（透明 WebM + poster）。
     * 资格（全部满足才返回，否则 Character 继续用静态皮肤帧 / 上游 sprite）：
     *  - `mode` 可信（`ready` 有权威快照 / `ambient` 纯演出）；`unknown`（会话状态未明）一律不播。
     *    人物可能仍在真实 job 里工作，播轻松待机会被误读成「已完成」，与任务徽标 unknown 自相矛盾；
     *    此时保持既有静态皮肤 + 原生任务徽标（不造完成）。
     *  - 该角色当前**没有**在跑任务（`active.current` 是 roster 真实投影的 activeRoles）；
     *  - 皮肤是 deepseek / gpt 且朝向是**正面**（背面/侧面素材不存在，返回 null）；
     *  - 具体「站定」判定（stepping / 工作态 / 移动态）在 Character 里用原生位移做。
     * 未接入片段的模型（gemini / unknown）返回 null，**不会**因此多发一次 404。
     */
    idleClip(roleId: string, direction: string, mediaState?: { stepping: boolean; typing: boolean }): ReturnType<typeof idleClipFrameFor> {
      const role = roles.find(r => r.id === roleId);
      const packId = role?.spriteBase ?? "";
      if (!skinPackById(packId)) return null;
      const agent = dispatcher.current.getState().agents.find(a => a.id === roleId);
      if (!idleClipEligible({
        // 闭包捕获的是本次 render 的 mode；下面的 deps 含 mode，ready→unknown 一定会重建 scope。
        mode,
        state: String(agent?.state ?? ""),
        stepping: mediaState?.stepping === true,
        typing: mediaState?.typing === true,
        active: active.current.has(roleId),
      })) return null;
      return idleClipFrameFor(packId, direction, SKIN_BODY_PX, skinBase);
    },
    // 注入播放组件：vendor 侧只认 context 里的组件类型，不 import 包内实现。
    idleClipHost: AnimatedIdleSkin,
    motion,
  }), [assetKey, roleKey, skinBase, motion, mode, decodedSkins]);

  const state: OfficeState = dispatcher.current.getState();
  const furniture = ROOM.furniture.map(item => {
    const value = furnitureState.current[item.id];
    return {...item, interactive:item.type.startsWith("desk") || item.interactive,
      sprite:value && item.id === "coffee" ? "coffee-" + value : value && item.id === "filing-1" ? "filing-" + value : item.sprite};
  });
  function chooseDesk(itemId: string) {
    const item = ROOM.furniture.find(i => i.id === itemId);
    if (!item) return;
    const nearest = [...dispatcher.current.getState().agents].sort((a,b) =>
      Math.hypot(a.deskPosition.x-item.x,a.deskPosition.y-item.y)-Math.hypot(b.deskPosition.x-item.x,b.deskPosition.y-item.y))[0];
    if (nearest) onSelectRole?.(nearest.id);
  }
  // 世界层包含全部原生 DOM，浏览器同步缩放视觉与命中区；占位层承担真实滚动尺寸。
  return h(OfficeAssetContext.Provider,{value:scope},
    h("div",{className:"cohub-office-scene",style:{height:viewport?.height ?? "100%"}},
      h("div",{className:"cohub-office-zoom",role:"toolbar","aria-label":"场景缩放"},
        h("button",{type:"button","aria-label":"缩小场景",disabled:scale <= .5,onClick:()=>adjustZoom(-1)},"−"),
        h("output",{"aria-label":"当前缩放","data-zoom-mode":manualZoom === null ? "fit":"manual"},Math.round(scale*100)+"%"),
        h("button",{type:"button","aria-label":"放大场景",disabled:scale >= 2.5,onClick:()=>adjustZoom(1)},"+"),
        h("button",{type:"button","aria-pressed":manualZoom === null,onClick:()=>setManualZoom(null)},"适应窗口"),
        h("button",{type:"button",onClick:()=>setManualZoom(1)},"100%")),
    h("div",{ref:viewportRef,className:"cohub-upstream-office-viewport","data-office-viewport":"960",tabIndex:0,"aria-label":"办公室场景，Ctrl 或 Command 加滚轮缩放"},
      h("div",{className:"cohub-office-world-space",style:{width:960*scale,height:717*scale}},
      h("div",{className:"cohub-upstream-office office-container room-container",style:{transform:`scale(${scale})`,transformOrigin:"0 0"},"data-mode":mode,"data-motion":motion ? "on":"off"},
        h(RoomBackdrop,{room:"main-office",theme:"default",night:0,art:ROOM_ART_PATHS}),
        h(FurnitureRenderer,{items:furniture,onItemClick:chooseDesk}),
        ...state.agents.filter(agent => scope.sprites.has(agent.id)).map(agent => {
          const role = rolesRef.current.find(r => r.id === agent.id);
          const spot = ROOM.agentSpots.find(s => s.id === agent.assignedSpotId);
          const atDesk = Math.hypot(agent.position.x-agent.deskPosition.x,agent.position.y-agent.deskPosition.y)<1;
          return h("div",{key:agent.id,"data-office-role":agent.id,"data-agent-state":agent.state,"data-active":active.current.has(agent.id) ? "true":"false"},
            h(Character,{agent,inspected:selectedRole===agent.id,onClick:() => onSelectRole?.(agent.id),zIndex:atDesk ? spot?.zIndex : undefined}),
            h("button",{type:"button",className:"cohub-upstream-name",style:{left:agent.position.x+"%",top:agent.position.y+"%"},
              onClick: () => onSelectRole?.(agent.id),"aria-pressed":selectedRole===agent.id,title:role?.name},role?.hat ? role.hat + " " : "",agent.name));
        }))))));
}
export const OfficeUpstream = {OfficeRoot};
export default OfficeUpstream;
export { nativeSkinForModelFamily, selectScopedRuns };
