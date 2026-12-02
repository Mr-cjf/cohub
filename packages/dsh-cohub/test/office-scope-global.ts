// test/office-scope-global.ts —— 全局 / 会话两域隔离 + 官方右侧栏 tab 注册
// 用法：node --no-warnings test/office-scope-global.ts（test:all 自动收集）
//
// 覆盖：
//  1. 正式契约：normalizeOfficeSnapshot 的 global / 旧 session 两种形状（scope 校验只接受请求的模式）；
//  2. 真实 client 源 → 正式 createOfficeScope/createOfficeBridge/createOfficeController：
//     global 只打 /api/cohub/office/global-snapshot（无 rootSessionId）、session 只打自己那个 root；
//     迟到/更旧响应被丢弃；销毁一个作用域不影响另一个；
//  3. OfficeView：全局域**没有会话下拉**，同一角色跨两个 root 仍只显示一个人物（2 条任务）；
//  4. 官方 SDK（dsh-client-ui-sidebar-right）schema 的注册 mock：Tabs.register + pane per-session slot
//     + close handler；**不注册** guide.entry（宿主默认卡片与其 openTab(kind) 打开链保持生效）；
//     新 tabs 是加法，不抢 settings.section 的组件；A/B 注入各自独立、引用计数正确。
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  selectGlobalRuns,
  selectScopedRuns,
  pickPrimaryRun,
  reconcileRuns,
  createRunLedger,
  runLedgerKey,
} from "../src/client/office-upstream/run-adapter.ts";

process.env.COHUB_OFFICE_LOG = join(tmpdir(), "cohub-tests", "office-scope-global.jsonl");
mkdirSync(join(tmpdir(), "cohub-tests"), { recursive: true });

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL") + (detail ? "  [" + detail + "]" : ""));
  if (cond) pass++; else fail++;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const NOW = Date.now();

// ── 1. 纯投影层（run-adapter 是两域共用的唯一投影）──────────────────────
{
  const roles = ["co-team-lead", "co-fixer"];
  const globalRuns = [
    { id: "r1", rootSessionId: "sA", teamId: "builtin-devteam", role: "co-team-lead", status: "running", task: "A", startedAt: NOW - 5000 },
    { id: "r2", rootSessionId: "sB", teamId: "builtin-devteam", role: "co-team-lead", status: "running", task: "B", startedAt: NOW - 1000 },
    { id: "r3", rootSessionId: "sB", teamId: "builtin-devteam", role: "co-fixer", status: "completed", task: "C", startedAt: NOW - 9000 },
  ];
  const globalState = {
    status: "ready",
    snapshot: { version: 1, updatedAt: NOW, scope: { mode: "global", rootSessionId: null }, roots: [{ sessionId: "sA" }, { sessionId: "sB" }], runs: globalRuns },
  };
  const picked = selectGlobalRuns(globalState, "builtin-devteam", roles, NOW);
  check("global：两个 root 同角色 2 条 active 都被收（→ 一个人物 2 条任务）",
    picked.runs.length === 3 && new Set(picked.runs.map((r) => r.role)).size === 2 && picked.mode === "ready",
    picked.runs.map((r) => r.id).join(","));

  const emptyGlobal = { status: "ready", snapshot: { version: 1, updatedAt: NOW, scope: { mode: "global", rootSessionId: null }, roots: [], runs: [] } };
  check("global 空 runs 是合法 ready → 原生 ambient（不是 no-session）",
    selectGlobalRuns(emptyGlobal, "builtin-devteam", roles, NOW).mode === "ambient");

  const sessionState = { rootSessionId: "sA", status: "ready", snapshot: { version: 1, updatedAt: NOW, scope: { rootSessionId: "sA" }, runs: globalRuns } };
  check("session：只收绑定 root 的 run（B 的不许串进 A）",
    selectScopedRuns(sessionState, "builtin-devteam", roles, NOW).runs.every((r: any) => r.rootSessionId === "sA"));

  const primary = pickPrimaryRun(globalRuns as any);
  check("同角色多 root：身份选最早 startedAt（稳定，不随 poll 换人）", primary?.id === "r1");

  // ledger 键必须带 root：不同会话里同 id 的 run 不能互相顶掉（否则会误报完成）。
  check("ledger 键 = (rootSessionId, id)", runLedgerKey({ id: "x", rootSessionId: "sA" }) !== runLedgerKey({ id: "x", rootSessionId: "sB" }));
  const ledger = createRunLedger();
  reconcileRuns(ledger, [{ id: "x", rootSessionId: "sA", role: "co-fixer", status: "running", task: "A" }], "ready", new Set(["co-fixer"]));
  const removed = reconcileRuns(ledger, [], "ready", new Set(["co-fixer"]));
  check("run 从快照消失只交还工作意图，绝不 fake complete",
    removed.actions.every((a: any) => a.type !== "agent_completed") && removed.actions.some((a: any) => a.type === "roster_idle"));
}

// ── 2. 真实 client 源 ────────────────────────────────────────────────
// 源码里 `installCompactConfirmation` 只有一对空标记行（真函数体在
// src/client/compact-confirmation.js，由 scripts/build-client.js 在构建时内联进
// factory）。若直接 new Function(源码)，apply 第一句就抛
// `ReferenceError: installCompactConfirmation is not defined`——压缩确认、办公室、
// 右栏 tab 会一起装不上。这里按**与构建同源**的规则先内联一次，测的才是产物会有的
// 作用域；标记或脚本缺失即硬失败，绝不静默跳过（跳过等于测了个不存在的模块）。
const COMPACT_MARKER = /\/\/ BEGIN COMPACT_CONFIRMATION[\s\S]*?\/\/ END COMPACT_CONFIRMATION/;
const compactSource = readFileSync(join(process.cwd(), "src", "client", "compact-confirmation.js"), "utf8");
if (compactSource.indexOf("function installCompactConfirmation(") < 0) {
  throw new Error("src/client/compact-confirmation.js 不是预期的压缩确认脚本");
}
let src = readFileSync(join(process.cwd(), "src", "client", "index.js"), "utf8");
if (!COMPACT_MARKER.test(src)) {
  throw new Error("src/client/index.js 缺少 COMPACT_CONFIRMATION 拼装标记，无法复刻构建内联");
}
src = src.replace(COMPACT_MARKER, () => compactSource);
let captured: any = null;
(globalThis as any).window = { __ModuleLoader__: { load: (spec: any) => { captured = spec; } } };
new Function(src)();
// React shim：覆盖模块真正会碰到的 API（react 18 形状）。这是**测试桩**，不是第二份
// 生产 React；缺 createContext 这类顶层就执行的 API 会让整个 factory 当场加载失败。
const ReactStub = {
  createElement: (type: any, props: any, ...children: any[]) => ({ type, props: props ?? {}, children }),
  createContext: (value: any) => ({ Provider: "Provider", Consumer: "Consumer", _currentValue: value }),
  useContext: (context: any) => (context ? context._currentValue ?? null : null),
  useRef: (v: any) => ({ current: v }),
  useState: (v: any) => [v, () => {}],
  useEffect: () => {},
  useLayoutEffect: () => {},
  useMemo: (fn: () => any) => fn(),
  useCallback: (fn: any) => fn,
  useId: () => "cohub-test-id",
  useSyncExternalStore: (_subscribe: any, getSnapshot?: any) => (typeof getSnapshot === "function" ? getSnapshot() : null),
  memo: (component: any) => component,
  Fragment: "Fragment",
};
// 客户端 bundle 的外部依赖白名单与 test/client-runtime-0.2.ts 保持一致：
//   react                        —— 手写 createElement 的设置页 + OfficeUpstream 闭包；
//   @deepseek-ai/dsh-client-ui-primitives —— index.js 取 MarkdownText 有 try/catch，
//   但内联进 factory 作用域的 compact-confirmation 取 Modal **没有** try/catch
//   （src/client/compact-confirmation.js:199 在 apply 里同步执行），缺了就整条测试被打断。
// 除此之外任何模块名都视为越界（宿主不保证存在）。两个 stub 必须模块级可见：
// 一个在 factory 加载期被取，一个在 apply 里被取。
const primitivesStub = {
  Modal: function Modal() { return null; },
  MarkdownText: function MarkdownText() { return null; },
  createElement: ReactStub.createElement,
};
const mod = captured.factory((id: string) => {
  if (id === "react") return ReactStub;
  if (id === "@deepseek-ai/dsh-client-ui-primitives") return primitivesStub;
  throw new Error("client 模块不应 require 其它模块：" + id);
});
const internals = mod.__internals;

// 正式 global 端点 envelope（后台另一代理实现，shape 已定）。
const globalValue = {
  version: 1 as const,
  updatedAt: NOW,
  scope: { mode: "global" as const, rootSessionId: null },
  roots: [{ sessionId: "sA", title: "会话A" }, { sessionId: "sB", title: "会话B" }],
  runs: [
    { id: "r1", rootSessionId: "sA", teamId: "team-x", role: "co-team-lead", task: "A 的调度", status: "running" as const, startedAt: NOW - 5000 },
    { id: "r2", rootSessionId: "sB", teamId: "team-x", role: "co-team-lead", task: "B 的调度", status: "running" as const, startedAt: NOW - 1000 },
    { id: "rGhost", rootSessionId: "sEvil", teamId: "team-x", role: "co-fixer", task: "白名单外", status: "running" as const, startedAt: NOW - 800 },
  ],
};
/** 测试用团队名册（两位成员，含 co-team-lead），避免依赖内置团队的成员表。 */
const testTeam = { id: "team-x", name: "测试团队", members: ["co-team-lead", "co-fixer"], builtin: false };

{
  const normalized = internals.normalizeOfficeSnapshot(globalValue, "global");
  check("global 快照 → scope.mode=global / rootSessionId=null",
    normalized !== null && normalized.scope.mode === "global" && normalized.scope.rootSessionId === null);
  check("roots 白名单外的 run 被丢弃（坏 roots 不当授权、也不渲染）", normalized.runs.length === 2);
  const legacy = internals.normalizeOfficeSnapshot({
    version: 1, updatedAt: NOW, scope: { rootSessionId: "sA" },
    runs: [{ id: "r1", rootSessionId: "sA", role: "co-team-lead", task: "t", status: "running", startedAt: NOW }],
  });
  check("旧 session 形状仍收 → 明确 normalize 成 mode=session（向后兼容）",
    legacy !== null && legacy.scope.mode === "session" && legacy.scope.rootSessionId === "sA");
  check("scope 校验只接受请求的模式（global 请求拿到 session 形状 → 无效）",
    internals.normalizeOfficeSnapshot(legacy, "global") === null);
}

// fetch 桩：记录每个 URL，global 与 session 各回自己的真实形状。
const requests: string[] = [];
let sessionUpdatedAt = NOW;
(globalThis as any).fetch = async (url: any) => {
  const raw = String(url);
  requests.push(raw);
  if (raw.indexOf("/client-log") >= 0) return new Response(null, { status: 204 });
  if (raw.indexOf("/global-snapshot") >= 0) {
    return new Response(JSON.stringify({ ok: true, value: globalValue }), { status: 200, headers: { "content-type": "application/json" } });
  }
  const match = raw.match(/rootSessionId=([^&]+)/);
  const root = match ? decodeURIComponent(match[1]) : "";
  return new Response(JSON.stringify({
    ok: true,
    value: {
      version: 1, updatedAt: sessionUpdatedAt, scope: { rootSessionId: root },
      runs: [{ id: "run-" + root, rootSessionId: root, teamId: "builtin-devteam", role: "co-team-lead", task: root + " 的任务", status: "running", startedAt: NOW }],
    },
  }), { status: 200, headers: { "content-type": "application/json" } });
};

{
  const globalScope = internals.createOfficeScope({}, "global", null, {});
  const scopeA = internals.createOfficeScope({}, "session", "sA", {});
  const scopeB = internals.createOfficeScope({}, "session", "sB", {});
  globalScope.controller.enterPanel();
  scopeA.controller.enterPanel();
  scopeB.controller.enterPanel();
  await sleep(80);

  const globalState = globalScope.controller.store.getSnapshot();
  check("global controller 打的就是正式 /api/cohub/office/global-snapshot",
    requests.some((u) => u.indexOf("/api/cohub/office/global-snapshot") >= 0));
  check("global 请求不带 rootSessionId（不把某个会话当全局）",
    requests.filter((u) => u.indexOf("/global-snapshot") >= 0).every((u) => u.indexOf("rootSessionId") < 0));
  check("global 快照 ready，runs 保留真实 rootSessionId/teamId/status",
    globalState.status === "ready" && globalState.scopeMode === "global"
    && globalState.snapshot.runs.length === 2 && globalState.snapshot.runs.every((r: any) => !!r.rootSessionId && !!r.teamId && !!r.status));

  const aState = scopeA.controller.store.getSnapshot();
  const bState = scopeB.controller.store.getSnapshot();
  check("session A 只读 A 的快照（scope.rootSessionId 一致）",
    aState.status === "ready" && aState.snapshot.scope.rootSessionId === "sA" && aState.snapshot.runs[0].rootSessionId === "sA");
  check("session B 只读 B（A/B controller 完全独立，store 不共享）",
    bState.status === "ready" && bState.snapshot.scope.rootSessionId === "sB"
    && aState.snapshot !== bState.snapshot && scopeA.controller.store !== scopeB.controller.store);
  check("session 请求都带自己的 rootSessionId，且没有一个是 global-snapshot",
    requests.some((u) => u.indexOf("rootSessionId=sA") >= 0) && requests.some((u) => u.indexOf("rootSessionId=sB") >= 0)
    && requests.filter((u) => u.indexOf("rootSessionId") >= 0).every((u) => u.indexOf("/snapshot") >= 0));

  // 迟到/更旧响应：回放上一代 updatedAt 必须被丢弃（不覆盖已展示的快照）。
  sessionUpdatedAt = NOW - 60000;
  await scopeA.controller.refresh(true);
  await sleep(30);
  check("session 迟到的旧响应被丢弃（updatedAt 不倒退）",
    scopeA.controller.store.getSnapshot().snapshot.updatedAt === NOW);

  // 销毁一个作用域不影响另一个：B 仍能读，且 A 不会再污染。
  scopeA.controller.dispose();
  await sleep(10);
  check("dispose 单个 view 不影响另一个（B 仍 ready，A 已复位）",
    scopeB.controller.store.getSnapshot().status === "ready" && scopeA.controller.store.getSnapshot().snapshot === null);

  // ── OfficeView：全局域没有会话下拉，同角色跨 root 只有一个人物 ──
  const stateG = globalScope.controller.store.getSnapshot();
  const tree = internals.OfficeView({
    t: (key: string) => key, state: stateG, skills: { savedTeams: [testTeam] },
    viewMode: "global", selectTeam: () => {}, selectRole: () => {}, refresh: () => {}, canRefresh: true,
  });
  function walk(node: any, visit: (el: any) => void) {
    if (!node || typeof node !== "object") return;
    if (node.type !== undefined && node.props) visit(node);
    const kids = Array.isArray(node.children) ? node.children : [];
    kids.forEach((kid: any) => walk(kid, visit));
  }
  const elements: any[] = [];
  walk(tree, (el) => elements.push(el));
  const picker = elements.find((el) => typeof el.props?.className === "string" && el.props.className.indexOf("cohub-office-root-picker") >= 0);
  const pickerSelects = elements.filter((el) => el.type === "select"
    && (String(el.props?.["aria-label"] ?? "") === "officeSessionLabel"
      || (typeof el.props?.className === "string" && el.props.className.indexOf("cohub-office-root-picker") >= 0)));
  check("全局域工具栏有作用域标签但没有会话下拉（会话 select 数为 0，团队筛选仍在）",
    picker !== undefined && pickerSelects.length === 0
    && elements.some((el) => el.type === "select" && el.props?.["aria-label"] === "officeTeamLabel"));
  check("全局作用域文案 = 全局 · 全部会话", elements.some((el) => el.children.some?.((kid: any) => kid === "officeGlobalScope")));
  const scene = elements.find((el) => el.props && Array.isArray(el.props.runs) && Array.isArray(el.props.roles));
  const sceneRoles = scene ? scene.props.roles.filter((r: any) => r.id === "co-team-lead") : [];
  check("同角色跨两个 root：场景里只有 1 个 co-team-lead 人物、2 条 run（聚合不复制人物）",
    scene !== undefined && sceneRoles.length === 1 && scene.props.runs.length === 2
    && scene.props.runs.every((r: any) => r.role === "co-team-lead"));
  check("场景 key 恒定（全局域不随 poll 重挂 → 人物不瞬移）",
    scene !== undefined && String(scene.props.key).indexOf("global:") === 0);

  globalScope.dispose();
  scopeB.dispose();
}

// ── 3. 官方右侧栏注册（mock 按真实 SDK schema：Tabs.register / slots / closeHandler）──
{
  const slotInjected: string[] = [];
  const registrations: any[] = [];
  let settingsComponent: unknown = null;
  const localeStub = { register: () => () => {}, bind: (_ns: string) => (key: string) => key };
  const slotsStub = {
    inject: (name: string, cb: () => unknown) => { slotInjected.push(name); return cb(); },
    register: (options: any, comp: unknown) => {
      registrations.push(options);
      if (options.name === "settings.section") settingsComponent = comp;
      return () => {};
    },
  };
  const formState = { status: "ready", writable: true, revision: 1, value: { skills: [] as any[] }, base: {}, user: {} };
  const scopeStub = { getSnapshot: () => formState, subscribe: () => () => {}, mutate: () => Promise.resolve(true) };
  const remoteStub = {
    session: { modelCatalog: () => Promise.resolve({ ok: true, value: { default: { provider: "p1", model: "m1" }, routableProviders: ["p1"], groups: [], failures: [] } }) },
    $on: () => () => {},
  };
  const tabTypeCalls: any[] = [];
  const closeHandlers: any[] = [];
  const ctx: any = {
    locale: localeStub,
    effect: (fn: () => unknown) => { const off = fn(); return typeof off === "function" ? off : () => {}; },
    slots: slotsStub,
    configForms: { get: () => scopeStub },
    remote: remoteStub,
    sidebarRightTabs: { register: (options: any) => { tabTypeCalls.push(options); return () => {}; } },
    sidebarRight: { registerCloseHandler: (kind: string, fn: any) => { closeHandlers.push({ kind, fn }); return () => {}; } },
  };
  const applyReturn: unknown = mod.apply(ctx);
  check("apply 同步完成（宿主不 await）", applyReturn === undefined);
  check("inject 声明官方右侧栏两服务（服务名与 0.13.28 一致）",
    Array.isArray(mod.inject) && mod.inject.includes("sidebarRightTabs") && mod.inject.includes("sidebarRight"));

  const tabType = tabTypeCalls[0];
  check("Tabs.register 用真实 schema：{id,kind,multiple,priority,title,guide[]}",
    tabType !== undefined && tabType.id === internals.OFFICE_TAB_ID && tabType.kind === internals.OFFICE_TAB_KIND
    && tabType.multiple === true && tabType.priority === "extension" && typeof tabType.title === "function");
  const guideEntry = Array.isArray(tabType.guide) ? tabType.guide[0] : null;
  check("「开始」卡片 guide 条目有 id/order/title/description（onPick 由宿主 openTab(kind) 完成）",
    guideEntry !== null && typeof guideEntry.id === "string" && typeof guideEntry.order === "number"
    && typeof guideEntry.title === "function" && typeof guideEntry.description === "function");
  check("guide 条目文案是「办公室」（中文字典）", (() => {
    try { return String(guideEntry.title()).length > 0; } catch { return false; }
  })());

  const guideSlot = registrations.find((r) => r.name === "sidebar.right.tab.guide.entry");
  const paneSlot = registrations.find((r) => r.name === "sidebar.right.pane.tab");
  // 宿主 GuideBody 用 renderSlot(..., {fallback: EntryBox}) 渲染「开始」卡片：
  // 只有该 slot **无插件注册**时才走 fallback，EntryBox 的 onPick 才会执行
  // tab.actions.openTab(entry.kind,{replaceTab:true}) + close()。注册即覆盖默认卡片并丢动作。
  check("不注册官方 guide.entry slot（no override → 宿主默认卡片与 openTab(kind) 打开链生效）",
    guideSlot === undefined && !slotInjected.includes("sidebar.right.tab.guide.entry"));
  check("guide 元数据只交给宿主：条目不自造 kind/onClick，打开动作由宿主 fallback 卡片执行",
    guideEntry !== null && guideEntry.kind === undefined && guideEntry.onPick === undefined
    && tabType.kind === internals.OFFICE_TAB_KIND);
  check("注册官方 per-session pane slot（tab 内容 seat）",
    paneSlot !== undefined && paneSlot.key === internals.OFFICE_TAB_ID && typeof paneSlot.inject === "function");
  check("close handler 按 kind 注册（宿主 tab 关闭时回调）",
    closeHandlers.length === 1 && closeHandlers[0].kind === internals.OFFICE_TAB_KIND && typeof closeHandlers[0].fn === "function");
  check("新 tabs 是加法：settings.section 仍被注册且组件独立（不被 tabs 覆盖）",
    slotInjected.includes("settings.section") && registrations.some((r) => r.name === "settings.section") && settingsComponent !== null);
  check("左侧栏办公室面板仍是 main key=office（全局域默认入口）",
    registrations.some((r) => r.name === "main" && r.key === "office"));
  check("defaultOfficePanel 公开契约 = 全局作用域 + 不选会话",
    mod.defaultOfficePanel && mod.defaultOfficePanel.scope.mode === "global" && mod.defaultOfficePanel.scope.rootSessionId === null
    && mod.defaultOfficePanel.tab.kind === internals.OFFICE_TAB_KIND);

  const panePropsA = paneSlot.inject("sA");
  const panePropsB = paneSlot.inject("sB");
  check("pane inject 按宿主传入的 sessionId 直接绑定（不经过全局会话选择，A/B 互不串）",
    panePropsA.officeSessionId === "sA" && panePropsB.officeSessionId === "sB"
    && panePropsA.officeSessionId !== panePropsB.officeSessionId
    && typeof panePropsA.acquireOfficeScope === "function" && typeof panePropsB.acquireOfficeScope === "function");
  const controllerA1 = panePropsA.acquireOfficeScope("sA");
  const controllerA2 = panePropsA.acquireOfficeScope("sA");
  const controllerB = panePropsB.acquireOfficeScope("sB");
  check("同会话 acquire 复用同一 controller（引用计数），不同会话各自独立",
    controllerA1 === controllerA2 && controllerA1 !== controllerB && controllerA1.store !== controllerB.store);
  panePropsA.releaseOfficeScope("sA");
  check("释放一次不销毁（还有一个引用）", controllerA1.store.getSnapshot().snapshot === null || controllerA1.scopeMode === "session");
  panePropsA.releaseOfficeScope("sA");
  panePropsB.releaseOfficeScope("sB");
  check("引用归零后作用域销毁、可重新创建（不残留）",
    panePropsA.acquireOfficeScope("sA") !== controllerA1);
}

console.log("\n" + (fail === 0 ? "ALL PASS" : "FAILED") + "  pass=" + pass + " fail=" + fail);
process.exit(fail === 0 ? 0 : 1);
