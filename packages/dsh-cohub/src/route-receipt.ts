// dsh-cohub/src/route-receipt.ts
//
// 路由回执（route receipt）：把**预选的路由**与**子会话实际生效的 epoch 配置**绑到同一个
// childId 上报，phase 严格区分 selected / confirmed / unconfirmed。
//
// 为什么需要它：delegate / delegate_batch 只把「预选」交给 startActivation（spec.agentOptions），
// 宿主随后可能改写路由（继承父会话、目录回退、adapter 注入默认 effort/maxTokens、provider 别名…）。
// 只有子会话自己的 request/header 快照（EpochHeader）记录**真正发给模型的 config**。
// 所以「实际值」只能从子会话取，不能从本包入参推断 —— 拿不到就如实说 unconfirmed，
// 绝不把预选当成实际值回包（继承 / 回退 / 未发请求都不可伪报）。
//
// 证据纪律（这版的关键约束）：
//   · **双通道取证，全程零 IO**：
//     ① 主通道 = 派发前安装的 {@link RouteEpochObserver}：在 `startActivation` **之前**订阅插件
//        作用域的 `session/event`，按 childId 只留「本次 owned child 自己产生的 request/header」
//        精简快照（provider/model/effort/maxTokens + adapterDefaults 标记，最多 16 个 id）。
//        之所以必须前置：DSH 0.2.2-rc.5 的 finishDisposal 先 `await dispose()` 再 `resolve(result)`
//        （dsh-subagent/src/manager.ts:1077-1114）——`await run.result` 返回时子会话已不在注册表，
//        「result 之后回读」在 rc.5 上恒为 unconfirmed，这正是旧实现成功出口的真 bug。
//     ② 兜底 = 活会话同步读 `SessionStore.get(childId).requestHeader()`（兜底 `agents.get(childId).session`）：
//        只服务「观察器未安装 / 宿主无事件总线 / 事件早于绑定」的残余路径。
//     不调 `sessionQuery.readSession`（宿主实现可能整份日志读盘，长会话 = 全量扫盘），不枚举会话列表
//     → 无全量扫盘；订阅在 run.dispose() 时关闭、快照 Map 有界且绑定即裁掉无关项 → 无句柄泄漏；
//     事件按 `session.id` 归属、绑定后只认自己的 childId → 并发任务之间不可能串线。
//   · **fork 继承的父请求头不算证据**：宿主纪律「Seed events never publish on `session/event`」
//     （dsh-session/lib/index.js:1426），fork 种子不会作为事件到达；再用 `session.inheritedEventCount`
//     的 seq 护栏兜一层，继承前缀里的 request/header 永不被当成子会话自己提交的那一条。
//   · **没证据就不猜**：观察器没拿到快照且会话已释放 → 如实 unconfirmed + 原因（只描述观察到
//     的事实「未捕获到 request/header」，不断言「请求没发出」——其因果无法从这里证实），
//     绝不把预选值当实际值。
//   · **request/context 不是证据**：它只是「将要使用的上下文」，不是已确认的请求配置；
//     只有 request/header 才算。
//   · **无路由继承同样上报**：预选为空但有实际值时照样生成回执（父会话继承 / 目录回退是常态，
//     漏报等于看不见真实路由）。反之，既无预选又无实际 = 没有任何可展示的路由事实，不占正文。
// 测试：test/route-receipt.ts。

/** 回执阶段。selected = 只有预选（尚未派发）；confirmed = 实际 epoch 齐全；unconfirmed = 有归属但读不全。 */
export type RouteReceiptPhase = "selected" | "confirmed" | "unconfirmed";

/** 参与对比的路由字段名（只列字段，不归因）。 */
export type RouteField = "provider" | "model" | "reasoningEffort" | "maxTokens";

/** 预选视图：本次派发**提案**的 provider / model / 采样控制（取自路由配置，可能被宿主改写）。 */
export interface RouteProposalView {
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  maxTokens?: number;
}

/** 实际视图：子会话 request/header 里的 epoch 配置。 */
export interface RouteEpochView extends RouteProposalView {
  /** 宿主 canonicalHeader 的 adapterDefaults：该字段由 adapter 默认给出而非调用方提案。 */
  adapterDefaults?: { reasoningEffort?: true; maxTokens?: true };
}

/** 一次同步捕获的结果：读到 actual，或给出读不到的原因（detail 一律单行、有界）。 */
export interface RouteCapture {
  actual?: RouteEpochView;
  detail?: string;
}

/** 一条路由回执（结构化；渲染见 {@link formatRouteReceipt}）。 */
export interface RouteReceipt {
  phase: RouteReceiptPhase;
  /** 本次派发提案（路由配置）。未指定路由时省略。 */
  selected?: RouteProposalView;
  /** 子会话实际 epoch 配置。unconfirmed / selected 时可能缺失。 */
  actual?: RouteEpochView;
  /** 关联的子会话 id（成功与失败都尽量给出；拿不到则省略，不虚构）。 */
  childId?: string;
  /** 后台刚提交、尚未派发：jobId（此时 phase 恒为 selected）。 */
  jobId?: string;
  /** unconfirmed / selected 的原因（单行，只写观察到的事实）：会话已释放 / 未捕获到 header / 缺 provider… */
  detail?: string;
  /** 实际值与预选值不同的字段（不归因 —— 继承/回退/别名由宿主决定）。 */
  mismatch?: RouteField[];
}

/** 渲染行的字符上限（回执不进 result-budget 裁剪，自己必须有界）。 */
const RECEIPT_MAX_CHARS = 400;

/** 非空字符串归一：空白 / 非字符串一律视为「未知」。 */
function tokenOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length > 0 ? text : undefined;
}

function maxTokensOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** 从路由配置提取预选视图（无可用字段 → undefined）。 */
export function proposalFromRoute(route: {
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  maxTokens?: number;
} | undefined): RouteProposalView | undefined {
  if (route === undefined || route === null) return undefined;
  const provider = tokenOf(route.provider);
  const model = tokenOf(route.model);
  const reasoningEffort = tokenOf(route.reasoningEffort);
  const maxTokens = maxTokensOf(route.maxTokens);
  if (provider === undefined && model === undefined && reasoningEffort === undefined && maxTokens === undefined) {
    return undefined;
  }
  return {
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };
}

/** 预选视图里是否有任何可用字段（决定是否值得生成回执）。 */
export function hasRouteProposal(view: RouteProposalView | undefined): boolean {
  if (view === undefined) return false;
  return view.provider !== undefined
    || view.model !== undefined
    || view.reasoningEffort !== undefined
    || view.maxTokens !== undefined;
}

/**
 * 把宿主 EpochHeader 折成实际视图。
 *
 * 只认 `header.config.{provider,model}`：没有 provider/model 就没有路由证据，
 * 返回 undefined（哪怕 header 里只有 tools / adapterDefaults）。
 */
function epochFromHeader(header: unknown): RouteEpochView | undefined {
  const config = (header as any)?.config;
  if (config === undefined || config === null || typeof config !== "object") return undefined;
  const provider = tokenOf(config.provider);
  const model = tokenOf(config.model);
  if (provider === undefined && model === undefined) return undefined;
  const reasoningEffort = tokenOf(config.reasoningEffort);
  const maxTokens = maxTokensOf(config.maxTokens);
  const defaults = (header as any)?.adapterDefaults;
  const adapterDefaults: { reasoningEffort?: true; maxTokens?: true } = {};
  if (defaults !== null && typeof defaults === "object") {
    if ((defaults as any).reasoningEffort === true) adapterDefaults.reasoningEffort = true;
    if ((defaults as any).maxTokens === true) adapterDefaults.maxTokens = true;
  }
  return {
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(Object.keys(adapterDefaults).length === 0 ? {} : { adapterDefaults }),
  };
}

/** 服务解析：先 `scope.get(name)`，再 `scope.reflect.get(name, false)`（与 delegate-failure.ts 同纪律）。 */
function pickService(name: string, scope: any): any {
  if (scope === undefined || scope === null) return undefined;
  try {
    const value = typeof scope.get === "function" ? scope.get(name) : undefined;
    if (value !== undefined && value !== null) return value;
  } catch { /* scope 拒绝：继续 reflect */ }
  try {
    const value = typeof scope.reflect?.get === "function" ? scope.reflect.get(name, false) : undefined;
    if (value !== undefined && value !== null) return value;
  } catch { /* 没有该服务 */ }
  return undefined;
}

/** 按 childId 取 live Session 实例（sessions 服务优先，agents 服务的 .session 兜底）。 */
function findLiveSession(ctx: any, owner: any, childId: string): any | undefined {
  for (const scope of [owner?.ctx, owner, ctx]) {
    if (scope === undefined || scope === null) continue;
    const sessions = pickService("sessions", scope);
    try {
      const session = typeof sessions?.get === "function" ? sessions.get(childId) : undefined;
      if (session !== undefined && session !== null) return session;
    } catch { /* 不是该服务的形状：继续 */ }
    const agents = pickService("agents", scope);
    try {
      const agent = typeof agents?.get === "function" ? agents.get(childId) : undefined;
      if (agent?.session !== undefined && agent?.session !== null) return agent.session;
    } catch { /* 继续 */ }
  }
  return undefined;
}

/** 错误 → 单行短文本（回执不塞堆栈）。 */
function describeError(error: unknown): string {
  const message = (error as any)?.message;
  const raw = typeof message === "string" && message.length > 0 ? message : String(error);
  const flat = (raw.split(/\r?\n/, 1)[0] ?? "").replace(/\s+/g, " ").trim();
  if (flat.length === 0) return "unknown";
  return flat.length > 200 ? flat.slice(0, 200) + "…" : flat;
}

/** 观察器快照表上界：一次派发通常只涉及 1 个 child（strict 重写 2 个），上界只是绑定前窗口的兜底。 */
const OBSERVER_MAX_SESSIONS = 16;

/** 宿主 session store 提交 `request/header` 用的类型名（rc.1 ~ rc.5 一致）。 */
const REQUEST_HEADER_EVENT = "request/header";

/**
 * 派发前安装的 **owned-child 路由观察器**。
 *
 * 为什么不是「result 之后回读会话」：rc.5 的 `finishDisposal` 在 `resolve(result)` **之前**
 * `await dispose()`（dsh-subagent/src/manager.ts:1077-1114），所以调用方拿到 run.result 时子会话
 * （agent + Session）已经释放，回读必然为空。唯一还能在释放前拿到 request/header 的时机，
 * 就是**它被提交的那一刻**——宿主把每次 commit 广播成 `session/event`，插件作用域订阅即可收到
 * 子作用域会话的事件（本仓 StallWatchdog / review-collector / lead-guard 已依赖同一机制）。
 *
 * 三条安全约束：
 *   · **只认自己的 child**：`expect(childId)` 先登记「派发前就已知属于本 run 的 id」（预分配的
 *     childId），`bind(childId)` 再收敛到回执上的那一个；两者之外的会话事件一律丢弃，
 *     绑定同时裁掉无关快照。有了 `expect`，`startActivation` 返回前的未绑定窗口不会
 *     被并发里别家 child 的 header 挤掉（16 格 FIFO 淘汰永远轮不到自己那条）。
 *   · **不认继承证据**：fork 种子事件按宿主纪律不发布到 `session/event`；再用
 *     `session.inheritedEventCount` 的 seq 护栏兜一层（`event.seq < inherited` → 丢弃）。
 *   · **有界、可释放**：快照只存折好的 RouteEpochView（无原始 header、无 session 引用），
 *     最多 {@link OBSERVER_MAX_SESSIONS} 个 id；满窗时优先淘汰未登记的 id（`expect` 登记过的
 *     自己不会被挤掉），全部已登记才退回 FIFO；`close()` 退订并清表，
 *     调用方在 `run.dispose()` 时释放。
 */
export class RouteEpochObserver {
  private readonly snapshots = new Map<string, RouteCapture>();
  /** 派发前登记的候选 id（预分配 childId）：窗口期内也算「自己的 child」。 */
  private readonly expected = new Set<string>();
  private bound: string | undefined;
  private off: (() => void) | undefined;
  private closed = false;
  private readonly maxSessions: number;

  constructor(maxSessions: number = OBSERVER_MAX_SESSIONS) {
    this.maxSessions = Number.isFinite(maxSessions) && maxSessions > 0
      ? Math.trunc(maxSessions)
      : OBSERVER_MAX_SESSIONS;
  }

  /**
   * 在**派发之前**接入宿主事件总线。宿主没有可用的事件总线（单测桩 / 未来改名）时返回
   * undefined，调用方退回 {@link captureRouteEpoch} 的活会话兜底 —— 永不抛错。
   */
  static attach(ctx: any, maxSessions?: number): RouteEpochObserver | undefined {
    const observer = new RouteEpochObserver(maxSessions);
    return observer.listen(ctx) ? observer : undefined;
  }

  private listen(ctx: any): boolean {
    if (this.closed) return false;
    let offFn: unknown;
    try {
      if (typeof ctx?.on !== "function") return false;
      offFn = ctx.on("session/event", (session: any, event: any) => { this.observe(session, event); });
    } catch {
      return false;
    }
    this.off = typeof offFn === "function" ? offFn as () => void : undefined;
    return true;
  }

  /**
   * 在**派发之前**登记本次 owned child 的预分配 id（`spec.childId`）。
   *
   * 为什么需要：`startActivation` 返回前还不知道 `receipt.childId`，若这段时间不认任何 id，
   * 并发的别家 child 会先把 16 格填满并把本 run 那条按 FIFO 淘汰；若这段时间只认预分配 id，
   * 又会在「宿主忽略预分配 id（外部 backend，rc.5 manager.ts:457 直接丢弃 childId）」时
   * 把真正属于自己的 header 丢掉。故两者都登记：窗口期内按登记的 id 收，回执到手后 bind 收敛。
   */
  expect(childId?: string): void {
    const id = tokenOf(childId);
    if (id !== undefined) this.expected.add(id);
  }

  /** 绑定本次 owned child：只保留它的快照，别家会话的事件从此不再进表。 */
  bind(childId?: string): void {
    const id = tokenOf(childId);
    this.bound = id;
    if (id === undefined) return;
    for (const key of [...this.snapshots.keys()]) {
      if (key !== id) this.snapshots.delete(key);
    }
  }

  /** 取某 childId 的快照（没有 → undefined，由调用方决定是兜底读还是如实 unconfirmed）。 */
  snapshotFor(childId?: string): RouteCapture | undefined {
    const id = tokenOf(childId);
    return id === undefined ? undefined : this.snapshots.get(id);
  }

  /** 退订 + 清表（幂等）。调用方在 run.dispose() 的同一时刻释放。 */
  close(): void {
    this.closed = true;
    const off = this.off;
    this.off = undefined;
    if (off !== undefined) {
      try { off(); } catch { /* 已释放 */ }
    }
    this.snapshots.clear();
    this.expected.clear();
    this.bound = undefined;
  }

  private observe(session: any, event: any): void {
    if (this.closed) return;
    if (event === null || typeof event !== "object") return;
    if (event.type !== REQUEST_HEADER_EVENT) return;
    const id = tokenOf(session?.id);
    if (id === undefined) return;
    // 归属守卫①：绑定之后只收自己那一个 child（含派发前登记的预分配 id）。
    if (this.bound !== undefined && id !== this.bound && !this.expected.has(id)) return;
    // 归属守卫②：fork 继承前缀不得当成「自己的首个请求」。
    const inherited = typeof session?.inheritedEventCount === "number" ? session.inheritedEventCount : 0;
    const seq = typeof event.seq === "number" ? event.seq : undefined;
    if (seq !== undefined && inherited > 0 && seq < inherited) return;
    // 宿主事件形状：event.data.header = EpochHeader（兼容直接给 header 的版本）。
    const actual = epochFromHeader(event?.data?.header ?? event?.data);
    if (actual === undefined) return;
    if (!this.snapshots.has(id) && this.snapshots.size >= this.maxSessions) {
      // 淘汰优先选**未登记**的 id（别家 child 的窗口噪音），登记过的自己永不成为牺牲品；
      // 全部已登记时才退回 FIFO。
      let victim: string | undefined;
      for (const key of this.snapshots.keys()) {
        if (!this.expected.has(key)) { victim = key; break; }
      }
      if (victim === undefined) {
        const oldest = this.snapshots.keys().next();
        if (oldest.done !== true) victim = oldest.value;
      }
      if (victim !== undefined) this.snapshots.delete(victim);
    }
    this.snapshots.set(id, actual.provider === undefined || actual.model === undefined
      ? { actual, detail: "子会话 request/header 缺少 provider / model" }
      : { actual });
  }
}

/**
 * 捕获某个 childId 的实际路由（**零 IO**）。
 *
 * 取证顺序：① {@link RouteEpochObserver} 的派发前快照（rc.5 上唯一可靠的时机）；
 * ② 兜底——子会话仍在内存注册表时同步读 `requestHeader()`（老宿主 / 未装观察器 / 事件早于绑定）。
 * 永不抛错 —— 读不到只返回 detail，绝不把预选值冒充成 actual。
 *
 * @param observer - 派发前安装的观察器（没有就只走兜底读）。
 */
export function captureRouteEpoch(
  ctx: any,
  owner: any,
  childId?: string,
  observer?: RouteEpochObserver,
): RouteCapture {
  const id = tokenOf(childId);
  if (id === undefined) return { detail: "子会话 id 未知，无法关联实际路由" };
  // ① 派发前快照：这条路径与 dispose 无关，rc.5「result 前自动释放」也打不穿它。
  const snapshot = observer?.snapshotFor(id);
  if (snapshot !== undefined) return snapshot;
  // ② 兜底：活会话同步读（不读盘、不枚举）。
  const session = findLiveSession(ctx, owner, id);
  if (session === undefined) {
    return {
      detail: observer === undefined
        ? "子会话已不在内存注册表（已释放），实际路由未确认"
        : "子会话已释放且未捕获到自身 request/header，实际路由未确认",
    };
  }
  if (typeof session.requestHeader !== "function") {
    return { detail: "子会话缺少 requestHeader()（宿主版本不支持），实际路由未确认" };
  }
  let raw: unknown;
  try {
    raw = session.requestHeader();
  } catch (error) {
    return { detail: "子会话 requestHeader() 读取失败：" + describeError(error) };
  }
  if (raw === undefined || raw === null) {
    return { detail: "子会话尚未记录 request/header，实际路由未确认" };
  }
  const actual = epochFromHeader(raw);
  if (actual === undefined) {
    return { detail: "子会话 request/header 缺少 provider / model" };
  }
  // 只有一半证据（如只有 model）：字段照实保留，但整体仍算「未确认」—— 回执必须能看出
  // provider 缺失，绝不能拿预选值把缺的那一半补齐。
  if (actual.provider === undefined || actual.model === undefined) {
    return { actual, detail: "子会话 request/header 缺少 provider / model" };
  }
  return { actual };
}

/** 实际值与预选值的差异字段（只列字段名；不做归因）。 */
function mismatchOf(
  selected: RouteProposalView | undefined,
  actual: RouteEpochView | undefined,
): RouteField[] {
  if (selected === undefined || actual === undefined) return [];
  const diffs: RouteField[] = [];
  if (selected.provider !== undefined && actual.provider !== undefined && selected.provider !== actual.provider) {
    diffs.push("provider");
  }
  if (selected.model !== undefined && actual.model !== undefined && selected.model !== actual.model) {
    diffs.push("model");
  }
  if (selected.reasoningEffort !== undefined) {
    if (actual.reasoningEffort === undefined) {
      if (actual.adapterDefaults?.reasoningEffort === true) diffs.push("reasoningEffort");
    } else if (actual.reasoningEffort !== selected.reasoningEffort) {
      diffs.push("reasoningEffort");
    }
  }
  if (selected.maxTokens !== undefined) {
    if (actual.maxTokens === undefined) {
      if (actual.adapterDefaults?.maxTokens === true) diffs.push("maxTokens");
    } else if (actual.maxTokens !== selected.maxTokens) {
      diffs.push("maxTokens");
    }
  }
  return diffs;
}

/**
 * 生成一条回执（纯计算，无 IO）。
 *
 * 生成条件：有归属（childId / jobId）**且**至少有一项可展示的事实（预选、实际值、未派发状态）。
 * 既无预选又读不到实际时不生成 —— 「未知」本身不占正文；有预选或实际值时缺项一律如实标
 * unconfirmed + 原因（不静默、也不伪报）。
 */
export function buildRouteReceipt(input: {
  selected?: RouteProposalView;
  capture?: RouteCapture;
  childId?: string;
  pendingJobId?: string;
}): RouteReceipt | undefined {
  const childId = tokenOf(input.childId);
  const jobId = tokenOf(input.pendingJobId);
  if (childId === undefined && jobId === undefined) return undefined;
  const selected = hasRouteProposal(input.selected) ? input.selected : undefined;
  if (childId === undefined) {
    // 后台刚提交：job 尚未派发，子会话不存在 → 实际值此刻没有任何证据，只标 selected。
    return {
      phase: "selected",
      ...(selected === undefined ? {} : { selected }),
      jobId,
      detail: "后台任务尚未派发，实际路由待 job 运行时解析",
    };
  }
  const actual = input.capture?.actual;
  if (selected === undefined && actual === undefined) return undefined;
  const confirmed = actual !== undefined && actual.provider !== undefined && actual.model !== undefined;
  const mismatch = mismatchOf(selected, actual);
  return {
    phase: confirmed ? "confirmed" : "unconfirmed",
    ...(selected === undefined ? {} : { selected }),
    childId,
    ...(actual === undefined ? {} : { actual }),
    ...(mismatch.length === 0 ? {} : { mismatch }),
    ...(confirmed
      ? {}
      : {
        detail: input.capture?.detail
          ?? (actual === undefined ? "未捕获子会话内存快照" : "子会话 request/header 缺少 provider / model"),
      }),
  };
}

function describeProviderModel(provider: string | undefined, model: string | undefined): string {
  return (provider ?? "（未指定）") + "/" + (model ?? "（未指定）");
}

function describeControls(view: RouteProposalView | undefined, fromAdapterDefaults = false): string {
  if (view === undefined) return "";
  const parts: string[] = [];
  if (view.reasoningEffort !== undefined) parts.push("effort=" + view.reasoningEffort);
  if (view.maxTokens !== undefined) parts.push("maxTokens=" + String(view.maxTokens));
  if (parts.length === 0) return fromAdapterDefaults ? "（适配器默认）" : "";
  return "（" + parts.join("，") + (fromAdapterDefaults ? "，适配器默认" : "") + "）";
}

/**
 * 渲染回执行（无前导换行；空回执 → 空串）。单行、有界，绝不参与 result-budget 裁剪。
 *
 * 形如：
 *   [路由回执 child=s1：预选 tokenproto/m1 → 实际 tokenproto/m2（confirmed · 来源 子会话 request/header · 实际≠预选：model）]
 *   [路由回执 child=s2：预选（未指定） → 实际 pa/m1（confirmed · 来源 子会话 request/header · 未指定 provider/model，实际值取自子会话）]
 */
export function renderRouteReceiptLine(receipt: RouteReceipt | undefined): string {
  if (receipt === undefined) return "";
  const owner = receipt.childId !== undefined
    ? "child=" + receipt.childId
    : receipt.jobId !== undefined
      ? "job=" + receipt.jobId
      : "";
  const selectedText = receipt.selected !== undefined
    ? "预选 " + describeProviderModel(receipt.selected.provider, receipt.selected.model)
      + describeControls(receipt.selected)
    : "预选（未指定）";
  let actualText: string;
  if (receipt.actual !== undefined) {
    const fromDefaults = receipt.actual.adapterDefaults?.reasoningEffort === true
      || receipt.actual.adapterDefaults?.maxTokens === true;
    actualText = "实际 " + describeProviderModel(receipt.actual.provider, receipt.actual.model)
      + describeControls(receipt.actual, fromDefaults);
  } else if (receipt.phase === "selected") {
    actualText = "实际 未解析（后台已提交，待 job 运行时解析）";
  } else {
    actualText = "实际 未确认";
  }
  const tags: string[] = [receipt.phase];
  if (receipt.actual !== undefined) tags.push("来源 子会话 request/header");
  if (receipt.mismatch !== undefined && receipt.mismatch.length > 0) {
    tags.push("实际≠预选：" + receipt.mismatch.join("/"));
  } else if (receipt.selected === undefined && receipt.actual !== undefined) {
    tags.push("未指定 provider/model，实际值取自子会话");
  }
  if (receipt.phase !== "confirmed" && receipt.detail !== undefined) tags.push("原因 " + receipt.detail);
  const line = "[路由回执" + (owner.length > 0 ? " " + owner : "") + "：" + selectedText + " → " + actualText
    + "（" + tags.join(" · ") + "）]";
  return line.length > RECEIPT_MAX_CHARS ? line.slice(0, RECEIPT_MAX_CHARS - 1) + "…" : line;
}

/**
 * 渲染成可拼接的尾段（无回执时返回空串）。
 *
 * 位置纪律与 formatDegradeNotes 一致：必须拼在 budgetSubagentResult 的裁剪**之后**、
 * 契约违约标记**之前**（否则会被裁掉，等于静默）。
 */
export function formatRouteReceipt(receipt: RouteReceipt | undefined): string {
  const line = renderRouteReceiptLine(receipt);
  return line.length === 0 ? "" : "\n\n" + line;
}
