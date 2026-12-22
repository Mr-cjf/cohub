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
//   · **投影 lastUsed 只认「最近一次 request/header」**（批 3）：宿主 modelSelection 投影的
//     `lastUsed` 口径是最近一次请求的配置（非首次、非唯一；宿主只保留最后一条）；`pending` / `next`
//     只是提案，绝不拿来冒充实际值。
//   · **直视证据半份就停，不用投影补全**（批次审查 S2 决策）：观察器快照与活会话 `requestHeader()`
//     都是「子会话自身 request/header」这一路直视证据；只要拿到半份（缺 provider 或 model），
//     就保留半份 actual + `unconfirmed` + 原因返回，**不再**让 `modelSelection.lastUsed` 投影
//     来补齐或覆盖。理由：投影只记最近一次请求，可能是更早请求的旧值；两条直视通道若一条短路、
//     一条让位给投影，会出现同一份半份证据得到相反结论。宁可如实 unconfirmed，也不混入旧投影。
//   · **fork 继承前缀下不采信活会话 requestHeader() 与投影 lastUsed**（批次审查 B1）：
//     两者都从整份 log（含 fork 继承前缀）折叠而来，没有 seq 可归因；子会话
//     `inheritedEventCount > 0` 时，尚未发出自己的请求前它们就是父会话最后一条 header。
//     同步零 IO 无法证明来源 → 一律返回带原因的 unconfirmed（不采信、不拿投影补）。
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

/**
 * 实际路由的证据来源（批 3）：
 * - `request/header`：子会话自身提交的 request/header 快照（观察器捕获或活会话 requestHeader()）；
 * - `modelSelection.lastUsed`：宿主 modelSelection 投影里**最近一次 request/header** 的 lastUsed
 *   （口径是「最近一次」，不是首次 / 唯一；绝不读 pending / next —— 那只是提案，不是实际值）。
 */
export type RouteEvidenceSource = "request/header" | "modelSelection.lastUsed";
export const ROUTE_EVIDENCE_REQUEST_HEADER = "request/header" as const;
export const ROUTE_EVIDENCE_MODEL_SELECTION = "modelSelection.lastUsed" as const;

/** 一次同步捕获的结果：读到 actual，或给出读不到的原因（detail 一律单行、有界）。 */
export interface RouteCapture {
  actual?: RouteEpochView;
  detail?: string;
  /** 实际值的证据来源（有 actual 时给出）。 */
  evidence?: RouteEvidenceSource;
}

interface RouteReceiptBase {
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
  /** 实际值的证据来源（有 actual 时给出；缺省按 request/header 兼容旧捕获）。 */
  evidence?: RouteEvidenceSource;
  /** 关联的 attempt dispatchId（与 delegate/start|bind|end 同一个 dispatchId）。 */
  dispatchId?: string;
}

/**
 * 一条路由回执（结构化；渲染见 {@link formatRouteReceipt}）。
 *
 * 关联键类型约束（批次审查 S4）：带 `taskId` 的回执**必须**同时带合法 `attempt`（≥1 整数）；
 * 仅 dispatch 关联或旧 v1 形状可省略 `taskId` / `attempt`。台账对缺失 attempt 的 taskId 回执
 * 一律 `INVALID_ATTEMPT` 拒收，不再默认 1 或沿用旧 attempt。
 */
export type RouteReceipt =
  | (RouteReceiptBase & {
    /** 关联的后台任务 id（后台任务回执才有；只做关联，不参与路由判定）。 */
    taskId: string;
    /** 关联的尝试序号（1-based；带 taskId 时必填）。 */
    attempt: number;
  })
  | (RouteReceiptBase & {
    taskId?: undefined;
    /** 仅 dispatch 关联：attempt 可选；旧 v1 形状可省。 */
    attempt?: number;
  });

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

/**
 * 把 modelSelection 投影的 `lastUsed` 折成实际视图（只认 lastUsed，不读 pending / next）。
 * 没有 provider/model 就没有路由证据 → undefined。
 */
function epochFromModelSelection(lastUsed: unknown): RouteEpochView | undefined {
  if (lastUsed === null || lastUsed === undefined || typeof lastUsed !== "object") return undefined;
  const view = lastUsed as { provider?: unknown; model?: unknown; reasoningEffort?: unknown };
  const provider = tokenOf(view.provider);
  const model = tokenOf(view.model);
  if (provider === undefined && model === undefined) return undefined;
  const reasoningEffort = tokenOf(view.reasoningEffort);
  return {
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
}

/**
 * fork 继承的事件前缀长度（宿主 `Session.inheritedEventCount`）。
 * 缺失 / 非数字 / ≤0（旧宿主或测试桩）视为无继承前缀。
 */
function inheritedCountOf(session: any): number {
  const value = session?.inheritedEventCount;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/** B1：fork 子会话带继承前缀时，活会话 requestHeader() 可能只是继承的父请求 → 不采信。 */
const FORK_INHERITED_REQUEST_HEADER_DETAIL = "子会话带 fork 继承前缀，requestHeader() 可能来自继承的父请求，实际路由未确认";
/** B1：fork 子会话带继承前缀时，投影 modelSelection.lastUsed 可能只是继承的父请求 → 不采信。 */
const FORK_INHERITED_MODEL_SELECTION_DETAIL = "子会话带 fork 继承前缀，modelSelection.lastUsed 不能证明是自身请求，实际路由未确认";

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
    const inherited = inheritedCountOf(session);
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
      ? { actual, detail: "子会话 request/header 缺少 provider / model", evidence: ROUTE_EVIDENCE_REQUEST_HEADER }
      : { actual, evidence: ROUTE_EVIDENCE_REQUEST_HEADER });
  }
}

/**
 * 投影兜底（批 3）：读宿主 `modelSelection` 投影的 **lastUsed**（最近一次 request/header 的配置）。
 *
 * 只认 lastUsed：pending / next 只是还没落地的提案，拿它当 actual 等于把预选洗成事实。
 * 投影服务不存在 / 抛错 / 没有 lastUsed → 没有证据，返回 undefined（调用方如实 unconfirmed）。
 *
 * 批次审查 S1：只走宿主当前投影接口 `getProjections(session, keys)`（同形 `{asOfSeq, values, meta}`），
 * 不再调用 `@deprecated` 的 `snapshot` / `stateOf`（后者还会打宿主弃用告警）；旧宿主缺该方法即无投影证据。
 * 批次审查 B1：`lastUsed` 由整份 log（含 fork 继承前缀）折叠而来、无 seq 归因，子会话
 * `inheritedEventCount > 0` 时不采信，返回带原因的 unconfirmed 捕获（不冒充 actual）。
 */
function projectionCapture(ctx: any, owner: any, session: any): RouteCapture | undefined {
  const inherited = inheritedCountOf(session);
  for (const scope of [owner?.ctx, owner, ctx]) {
    const projections = pickService("sessionProjections", scope);
    if (projections === undefined) continue;
    let state: any;
    try {
      if (typeof projections.getProjections !== "function") continue;
      const snapshot = projections.getProjections(session, ["modelSelection"]);
      // 该投影单元曾经 apply 抛错时 values 可能只是「可接受前缀」的旧值 → 不当作证据。
      if (snapshot?.meta?.modelSelection?.error === true) continue;
      state = snapshot?.values?.modelSelection;
    } catch {
      continue;
    }
    if (state === undefined || state === null) continue;
    const epoch = epochFromModelSelection(state.lastUsed);
    if (epoch === undefined) continue;
    // B1：lastUsed 取到也不能证明来自子会话自身（seq ≥ inheritedEventCount）的 request/header。
    if (inherited > 0) return { detail: FORK_INHERITED_MODEL_SELECTION_DETAIL };
    return epoch.provider === undefined || epoch.model === undefined
      ? { actual: epoch, evidence: ROUTE_EVIDENCE_MODEL_SELECTION, detail: "modelSelection.lastUsed 缺少 provider / model" }
      : { actual: epoch, evidence: ROUTE_EVIDENCE_MODEL_SELECTION };
  }
  return undefined;
}

/**
 * 捕获某个 childId 的实际路由（**零 IO**）。
 *
 * 取证顺序：① {@link RouteEpochObserver} 的派发前快照（rc.5 上唯一可靠的时机，来源 request/header）；
 * ② 兜底——子会话仍在内存注册表时同步读 `requestHeader()`（来源 request/header）；
 * ③ 投影兜底——宿主 `sessionProjections` 的 `modelSelection.lastUsed`（来源 modelSelection.lastUsed，
 *   只认 lastUsed，绝不读 pending / next）。①②属于「直视证据」：**完整值直接确认；半份值保留半份 actual
 *   + unconfirmed + 原因直接返回，不再调用投影补全**（S2）。只有直视通道完全没给出 actual 时才走③。
 *   fork 子会话（`inheritedEventCount > 0`）的活会话 `requestHeader()` 与投影 `lastUsed` 都可能来自
 *   继承的父请求，一律不采信并返回带原因的 unconfirmed（B1）。都读不到就是 unconfirmed。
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
  // B1：fork 子会话的 requestHeader() 会重建继承历史，未发自身请求时返回父会话最后一条 header；
  // 同步零 IO 无法证明它来自自身 seq ≥ inheritedEventCount 的 request/header → 不读、不采信。
  // 投影 lastUsed 同样含继承前缀（由 projectionCapture 自己拒绝并返回带原因的 unconfirmed）；
  // 没有投影证据时也要给出 fork 继承前缀的 unconfirmed 原因，绝不落到「尚未记录 header」或 confirmed。
  if (inheritedCountOf(session) > 0) {
    return projectionCapture(ctx, owner, session) ?? { detail: FORK_INHERITED_REQUEST_HEADER_DETAIL };
  }
  let headerDetail: string | undefined;
  let headerPartial: RouteCapture | undefined;
  if (typeof session.requestHeader !== "function") {
    headerDetail = "子会话缺少 requestHeader()（宿主版本不支持），实际路由未确认";
  } else {
    let raw: unknown;
    let readFailed = false;
    try {
      raw = session.requestHeader();
    } catch (error) {
      readFailed = true;
      headerDetail = "子会话 requestHeader() 读取失败：" + describeError(error);
    }
    if (!readFailed) {
      if (raw === undefined || raw === null) {
        headerDetail = "子会话尚未记录 request/header，实际路由未确认";
      } else {
        const actual = epochFromHeader(raw);
        if (actual === undefined) {
          headerDetail = "子会话 request/header 缺少 provider / model";
        } else if (actual.provider !== undefined && actual.model !== undefined) {
          return { actual, evidence: ROUTE_EVIDENCE_REQUEST_HEADER };
        } else {
          // 只有一半证据（如只有 model）：字段照实保留，整体仍算「未确认」—— 绝不能拿预选值补齐。
          headerPartial = {
            actual,
            detail: "子会话 request/header 缺少 provider / model",
            evidence: ROUTE_EVIDENCE_REQUEST_HEADER,
          };
        }
      }
    }
  }
  // S2：直视证据拿到半份就到此为止 —— 保留半份 actual + unconfirmed + 原因返回，不让投影补全/覆盖。
  if (headerPartial !== undefined) return headerPartial;
  // ③ 投影兜底：只有 lastUsed 是「已经发生过请求」的证据。
  const projected = projectionCapture(ctx, owner, session);
  if (projected !== undefined) return projected;
  return { detail: headerDetail ?? "未捕获到 request/header，实际路由未确认" };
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
 *
 * `attempt` 占位口径（N6）：delegate_batch 后台提交的 pending 回执（pendingJobId + taskId）此刻
 * 尚未派发，由调用方固定以 attempt: 1 占位入账（selected 阶段）；bindAttempt 之后由确认回执按
 * 真实 attempt / dispatchId 升级。占位值 1 是有意为之，不是硬编码 bug；台账仍按 attempt 严格分列。
 */
export function buildRouteReceipt(input: {
  selected?: RouteProposalView;
  capture?: RouteCapture;
  childId?: string;
  pendingJobId?: string;
  taskId?: string;
  dispatchId?: string;
  attempt?: number;
}): RouteReceipt | undefined {
  const childId = tokenOf(input.childId);
  const jobId = tokenOf(input.pendingJobId);
  if (childId === undefined && jobId === undefined) return undefined;
  const taskId = tokenOf(input.taskId);
  const dispatchId = tokenOf(input.dispatchId);
  const attempt = typeof input.attempt === "number" && Number.isInteger(input.attempt) && input.attempt >= 1
    ? input.attempt
    : undefined;
  // 关联键：只做去重/防串绑，不参与路由判定；没给就不出现在回执里（旧调用形状逐字不变）。
  // S4：taskId 与 attempt 绑定 —— 只有 attempt 是合法 ≥1 整数时才带 taskId；
  // 只给 taskId 不给合法 attempt 的回执不再产出该关联键（台账对这类形状以 INVALID_ATTEMPT 拒收）。
  const association = {
    ...(taskId === undefined || attempt === undefined ? {} : { taskId }),
    ...(dispatchId === undefined ? {} : { dispatchId }),
    ...(attempt === undefined ? {} : { attempt }),
  };
  const selected = hasRouteProposal(input.selected) ? input.selected : undefined;
  if (childId === undefined) {
    // 后台刚提交：job 尚未派发，子会话不存在 → 实际值此刻没有任何证据，只标 selected。
    return {
      phase: "selected",
      ...(selected === undefined ? {} : { selected }),
      jobId,
      ...association,
      detail: "后台任务尚未派发，实际路由待 job 运行时解析",
    } as RouteReceipt;
  }
  const actual = input.capture?.actual;
  if (selected === undefined && actual === undefined) return undefined;
  const confirmed = actual !== undefined && actual.provider !== undefined && actual.model !== undefined;
  const mismatch = mismatchOf(selected, actual);
  const evidence: RouteEvidenceSource | undefined = actual === undefined
    ? undefined
    : (input.capture?.evidence ?? ROUTE_EVIDENCE_REQUEST_HEADER);
  return {
    phase: confirmed ? "confirmed" : "unconfirmed",
    ...(selected === undefined ? {} : { selected }),
    childId,
    ...(actual === undefined ? {} : { actual }),
    ...(evidence === undefined ? {} : { evidence }),
    ...association,
    ...(mismatch.length === 0 ? {} : { mismatch }),
    ...(confirmed
      ? {}
      : {
        detail: input.capture?.detail
          ?? (actual === undefined ? "未捕获子会话内存快照" : "子会话 request/header 缺少 provider / model"),
      }),
  } as RouteReceipt;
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
  const ownerParts: string[] = [];
  if (receipt.childId !== undefined) ownerParts.push("child=" + receipt.childId);
  else if (receipt.jobId !== undefined) ownerParts.push("job=" + receipt.jobId);
  if (receipt.taskId !== undefined) ownerParts.push("task=" + receipt.taskId);
  if (receipt.dispatchId !== undefined) ownerParts.push("dispatch=" + receipt.dispatchId);
  if (receipt.attempt !== undefined) ownerParts.push("attempt=" + String(receipt.attempt));
  const owner = ownerParts.join(" · ");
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
  if (receipt.actual !== undefined) {
    const evidence = receipt.evidence ?? ROUTE_EVIDENCE_REQUEST_HEADER;
    tags.push("来源 " + (evidence === ROUTE_EVIDENCE_MODEL_SELECTION ? "modelSelection.lastUsed" : "子会话 request/header"));
  }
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

/**
 * 路由回执台账的宿主服务名（index.ts 实例化 {@link RouteReceiptLedger} 后 provide 给工具侧）。
 * 命名空间与 cohubBackgroundTasks / cohubLifecycle / cohubBackgroundNotices 并列。
 */
export const COHUB_ROUTE_RECEIPTS_SERVICE = "cohubRouteReceipts" as const;

/**
 * 只写不读的记账口：delegate / delegate_batch 只需把生成的回执交给台账，
 * 不关心准入结果（台账按 dispatchId / taskId+attempt 归并、拒收陈旧 attempt）。
 * 结构上兼容 {@link RouteReceiptLedger}，测试可注入自己的假实现。
 */
export interface RouteReceiptSink {
  record(receipt: RouteReceipt | undefined): unknown;
}

/**
 * 容错记账：台账是观测设施，任何异常（sink 缺失、实现抛错、被 dispose）都绝不能影响派发/回传。
 * 返回台账的准入结果（无 sink 或抛错时为 undefined），调用方不需要它也能正常工作。
 */
export function recordRouteReceipt(sink: RouteReceiptSink | undefined, receipt: RouteReceipt | undefined): unknown {
  if (sink === undefined || receipt === undefined) return undefined;
  try {
    return sink.record(receipt);
  } catch {
    return undefined;
  }
}

/** 台账累计计数（只增不减：重试 / 恢复 / 重复投递都不会把任何一项清零）。 */
export interface RouteReceiptLedgerStats {
  readonly attempts: number;
  readonly accepted: number;
  readonly duplicates: number;
  readonly stale: number;
  readonly conflicts: number;
  readonly rejected: number;
  readonly confirmed: number;
  readonly unconfirmed: number;
  readonly selected: number;
}

/** 台账准入结果：拒收时带误码与原因，不回显被丢弃的回执为「已绑定」。 */
export type RouteReceiptAdmission =
  | { readonly accepted: true; readonly duplicate: boolean; readonly receipt: RouteReceipt }
  | {
    readonly accepted: false;
    readonly code:
      | "MISSING_ASSOCIATION"
      | "INVALID_ATTEMPT"
      | "STALE_ATTEMPT"
      | "ASSOCIATION_CONFLICT"
      | "PHASE_REGRESSION"
      | "DISPOSED";
    readonly detail: string;
  };

interface RouteAttemptEpoch {
  attempt: number;
  dispatchId?: string;
  childIds: Set<string>;
}

function receiptFingerprint(receipt: RouteReceipt): string {
  return JSON.stringify([
    receipt.phase,
    receipt.childId ?? null,
    receipt.evidence ?? null,
    receipt.actual ?? null,
    receipt.selected ?? null,
    receipt.mismatch ?? null,
    receipt.detail ?? null,
  ]);
}

/** 台账容量选项（S5）：两档均有上限；缺省 / 非法值回退默认。 */
export interface RouteReceiptLedgerOptions {
  /** 最多跟踪多少个任务的最新 attempt / 回执（满时淘汰最久未被新任务入账的任务）。默认 512。 */
  maxTasks?: number;
  /** 最多保留多少条 dispatchId → 回执历史（满时淘汰最早入账的 dispatch 历史）。默认 2048。 */
  maxReceipts?: number;
}

const LEDGER_MAX_TASKS = 512;
const LEDGER_MAX_RECEIPTS = 2048;

/** 阶段只允许严格升级：selected(0) → unconfirmed(1) → confirmed(2)。 */
const PHASE_RANK: Record<RouteReceiptPhase, number> = { selected: 0, unconfirmed: 1, confirmed: 2 };

function normalizeLedgerCap(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

/** 淘汰最旧任务，并同步清掉它的最新回执、task-key 指纹与归属该任务的 dispatch 历史。 */
function evictOldestTaskForNewTask(
  attemptsByTask: Map<string, RouteAttemptEpoch>,
  latestByTask: Map<string, RouteReceipt>,
  receiptsByDispatch: Map<string, RouteReceipt>,
  fingerprintByKey: Map<string, string>,
  maxTasks: number,
): void {
  while (attemptsByTask.size >= maxTasks) {
    const oldest = attemptsByTask.keys().next();
    if (oldest.done === true) break;
    const victim = oldest.value;
    attemptsByTask.delete(victim);
    latestByTask.delete(victim);
    const taskPrefix = `task:${victim}#`;
    for (const key of [...fingerprintByKey.keys()]) {
      const suffix = key.startsWith(taskPrefix) ? key.slice(taskPrefix.length) : "";
      if (/^\d+$/.test(suffix)) fingerprintByKey.delete(key);
    }
    for (const [dispatchId, receipt] of [...receiptsByDispatch]) {
      if (tokenOf(receipt.taskId) === victim) {
        receiptsByDispatch.delete(dispatchId);
        fingerprintByKey.delete(`dispatch:${dispatchId}`);
      }
    }
  }
}

/** 新 dispatchId 入榜前淘汰最早入账的 dispatch 历史（同 key 升级不淘汰自己）。 */
function evictOldestDispatchForNewDispatch(
  receiptsByDispatch: Map<string, RouteReceipt>,
  fingerprintByKey: Map<string, string>,
  incomingDispatchId: string,
  maxReceipts: number,
): void {
  if (receiptsByDispatch.has(incomingDispatchId)) return;
  while (receiptsByDispatch.size >= maxReceipts) {
    const oldest = receiptsByDispatch.keys().next();
    if (oldest.done === true) break;
    receiptsByDispatch.delete(oldest.value);
    fingerprintByKey.delete(`dispatch:${oldest.value}`);
  }
}

/**
 * 路由回执台账（批 3）：按 taskId / dispatchId / attempt 把关，保证
 * - 旧 attempt 的回执绝不能绑到新 attempt（迟到 / 重放一律 STALE_ATTEMPT 拒收）；
 * - 同一 attempt 内 dispatchId 前后不一致 → ASSOCIATION_CONFLICT 拒收（不静默改绑）；
 * - 完全相同的回执重复投递 → duplicate:true 且 confirmed/unconfirmed/selected 不重复计数；
 * - 同一 attempt 的既有证据只允许阶段升级（selected → unconfirmed → confirmed，特别地
 *   selected/unconfirmed → confirmed）；confirmed 后回放 unconfirmed 等回退，或同阶段不同内容
 *   的横向替换 → PHASE_REGRESSION 拒收（计入 stale / rejected），latest 只保留最高阶段（S3）；
 * - 带 taskId 必须带 attempt（缺失 / 非法 → INVALID_ATTEMPT，不再默认 1 或沿用旧 attempt）（S4）；
 * - 四张表均有上限（maxTasks / maxReceipts），满时按最早入账淘汰并同步清索引（S5）；
 * - dispose 后为终态：record 返回 DISPOSED 拒收，直到新建实例前不再记账（S5）；
 * - 计数（attempts/accepted/...）只增不减：重试或恢复只会在同一份计数上累加，没有 reset。
 *
 * 它只记账，不改路由、不改预算、不发通知；`background/control` 这类事件不该喂给它。
 */
export class RouteReceiptLedger {
  private readonly attemptsByTask = new Map<string, RouteAttemptEpoch>();
  private readonly receiptsByDispatch = new Map<string, RouteReceipt>();
  private readonly latestByTask = new Map<string, RouteReceipt>();
  private readonly fingerprintByKey = new Map<string, string>();
  private readonly counters = {
    attempts: 0,
    accepted: 0,
    duplicates: 0,
    stale: 0,
    conflicts: 0,
    rejected: 0,
    confirmed: 0,
    unconfirmed: 0,
    selected: 0,
  };
  private readonly maxTasks: number;
  private readonly maxReceipts: number;
  private disposed = false;

  constructor(options: RouteReceiptLedgerOptions = {}) {
    this.maxTasks = normalizeLedgerCap(options?.maxTasks, LEDGER_MAX_TASKS);
    this.maxReceipts = normalizeLedgerCap(options?.maxReceipts, LEDGER_MAX_RECEIPTS);
  }

  record(receipt: RouteReceipt | undefined): RouteReceiptAdmission {
    // S5：dispose 是终态 —— 释放后的台账不再接纳任何回执（不清零计数，只计入 rejected）。
    if (this.disposed) {
      return this.reject("DISPOSED", "台账已释放（dispose），不再接纳回执");
    }
    if (receipt === undefined || receipt === null || typeof receipt !== "object") {
      return this.reject("MISSING_ASSOCIATION", "没有回执可登记：缺少 taskId / dispatchId 关联");
    }
    const taskId = tokenOf(receipt.taskId);
    const dispatchId = tokenOf(receipt.dispatchId);
    if (taskId === undefined && dispatchId === undefined) {
      return this.reject("MISSING_ASSOCIATION", "回执缺少 taskId / dispatchId，无法与任务或尝试关联");
    }
    if (receipt.attempt !== undefined
      && (typeof receipt.attempt !== "number" || !Number.isInteger(receipt.attempt) || receipt.attempt < 1)) {
      return this.reject("INVALID_ATTEMPT", "attempt 必须是 ≥1 的整数");
    }
    if (taskId === undefined) {
      // 只有 dispatchId：按 dispatchId 去重，不猜它属于哪个 attempt。
      const onlyDispatch = dispatchId as string;
      return this.admit(`dispatch:${onlyDispatch}`, receipt, receipt, onlyDispatch);
    }
    // S4：带 taskId 的回执必须显式带合法 attempt —— 不再默认 1，也不沿用 current.attempt。
    if (receipt.attempt === undefined) {
      return this.reject("INVALID_ATTEMPT", "带 taskId 的回执必须携带 attempt（≥1 的整数）");
    }
    const current = this.attemptsByTask.get(taskId);
    const attempt = receipt.attempt;
    if (current !== undefined) {
      if (attempt < current.attempt) {
        this.counters.stale += 1;
        this.counters.rejected += 1;
        return {
          accepted: false,
          code: "STALE_ATTEMPT",
          detail: `任务 ${taskId} 已进入 attempt ${current.attempt}，拒绝 attempt ${attempt} 的迟到回执`,
        };
      }
      if (attempt === current.attempt
        && current.dispatchId !== undefined
        && dispatchId !== undefined
        && current.dispatchId !== dispatchId) {
        this.counters.conflicts += 1;
        this.counters.rejected += 1;
        return {
          accepted: false,
          code: "ASSOCIATION_CONFLICT",
          detail: `任务 ${taskId} 的 attempt ${attempt} 已绑定 dispatchId ${current.dispatchId}，与回执的 ${dispatchId} 不一致`,
        };
      }
    }
    const normalized: RouteReceipt = receipt;
    const key = dispatchId !== undefined ? `dispatch:${dispatchId}` : `task:${taskId}#${attempt}`;
    const existing = this.fingerprintByKey.get(key);
    const fingerprint = receiptFingerprint(normalized);
    if (existing !== undefined && existing === fingerprint) {
      this.counters.duplicates += 1;
      const duplicate = (dispatchId !== undefined ? this.receiptsByDispatch.get(dispatchId) : this.latestByTask.get(taskId))
        ?? (Object.freeze(normalized) as RouteReceipt);
      return { accepted: true, duplicate: true, receipt: duplicate };
    }
    // S3：同一 attempt 的既有证据只允许阶段严格升级；回退（confirmed → unconfirmed/selected）与
    // 同阶段横向替换（同 phase 不同内容）一律拒收，latest 只保存最高阶段的回执。
    const prior = current !== undefined && current.attempt === attempt ? this.latestByTask.get(taskId) : undefined;
    if (prior !== undefined) {
      if (fingerprint === receiptFingerprint(prior)) {
        // 同一份证据换了一个关联键（例如后补 dispatchId）：按重复回执处理，不重复计数。
        this.counters.duplicates += 1;
        if (dispatchId !== undefined) {
          evictOldestDispatchForNewDispatch(this.receiptsByDispatch, this.fingerprintByKey, dispatchId, this.maxReceipts);
          this.fingerprintByKey.set(key, fingerprint);
          this.receiptsByDispatch.set(dispatchId, prior);
          if (current !== undefined && current.attempt === attempt) {
            if (current.dispatchId === undefined) current.dispatchId = dispatchId;
            const child = tokenOf(prior.childId);
            if (child !== undefined) current.childIds.add(child);
          }
        }
        return { accepted: true, duplicate: true, receipt: prior };
      }
      if (!(PHASE_RANK[normalized.phase] > PHASE_RANK[prior.phase])) {
        this.counters.stale += 1;
        return this.reject(
          "PHASE_REGRESSION",
          `任务 ${taskId} 的 attempt ${attempt} 已入账 ${prior.phase}，拒绝 ${normalized.phase} 回执：只允许阶段升级（selected → unconfirmed → confirmed；selected/unconfirmed → confirmed），不接受回退或同阶段横向替换`,
        );
      }
    }
    // 新 epoch：attempt 前进（或首次见任务）才计一次 attempts；同一 attempt 的更新不重复计。
    if (current === undefined || attempt > current.attempt) {
      if (current === undefined) {
        evictOldestTaskForNewTask(
          this.attemptsByTask,
          this.latestByTask,
          this.receiptsByDispatch,
          this.fingerprintByKey,
          this.maxTasks,
        );
      } else {
        // 进入新 attempt 后旧 attempt 的 task-key 索引不再保留（防键数随重试增长）。
        this.fingerprintByKey.delete(`task:${taskId}#${current.attempt}`);
      }
      if (dispatchId !== undefined) {
        evictOldestDispatchForNewDispatch(this.receiptsByDispatch, this.fingerprintByKey, dispatchId, this.maxReceipts);
      }
      this.counters.attempts += 1;
      this.attemptsByTask.set(taskId, {
        attempt,
        ...(dispatchId === undefined ? {} : { dispatchId }),
        childIds: new Set<string>(tokenOf(normalized.childId) === undefined ? [] : [tokenOf(normalized.childId) as string]),
      });
    } else {
      if (current.dispatchId === undefined && dispatchId !== undefined) current.dispatchId = dispatchId;
      if (dispatchId !== undefined) {
        // 从 task-key 升级 / 收编到 dispatch-key 后旧 task-key 索引不再保留（旧弱回执只能被判回退）。
        this.fingerprintByKey.delete(`task:${taskId}#${attempt}`);
        evictOldestDispatchForNewDispatch(this.receiptsByDispatch, this.fingerprintByKey, dispatchId, this.maxReceipts);
      }
      const child = tokenOf(normalized.childId);
      if (child !== undefined) current.childIds.add(child);
    }
    const stored = Object.freeze(normalized) as RouteReceipt;
    this.fingerprintByKey.set(key, fingerprint);
    if (dispatchId !== undefined) this.receiptsByDispatch.set(dispatchId, stored);
    this.latestByTask.set(taskId, stored);
    this.counters.accepted += 1;
    this.counters[stored.phase] += 1;
    return { accepted: true, duplicate: false, receipt: stored };
  }

  /** 某任务当前 attempt 的回执（旧 attempt 的迟到回执不会改写它）。 */
  latestFor(taskId: string): RouteReceipt | undefined {
    const id = tokenOf(taskId);
    return id === undefined ? undefined : this.latestByTask.get(id);
  }

  /** 某 dispatchId 当时被接纳的回执（历史尝试仍可查，不参与「最新」）。 */
  get(dispatchId: string): RouteReceipt | undefined {
    const id = tokenOf(dispatchId);
    return id === undefined ? undefined : this.receiptsByDispatch.get(id);
  }

  stats(): RouteReceiptLedgerStats {
    return Object.freeze({ ...this.counters });
  }

  /** 释放内存表并置终态（幂等）；累计计数保留不清零，此后 record 返回 DISPOSED 拒收。 */
  dispose(): void {
    this.disposed = true;
    this.attemptsByTask.clear();
    this.receiptsByDispatch.clear();
    this.latestByTask.clear();
    this.fingerprintByKey.clear();
  }

  private reject(
    code: "MISSING_ASSOCIATION" | "INVALID_ATTEMPT" | "PHASE_REGRESSION" | "DISPOSED",
    detail: string,
  ): RouteReceiptAdmission {
    this.counters.rejected += 1;
    return { accepted: false, code, detail };
  }

  private admit(key: string, original: RouteReceipt, stored: RouteReceipt, dispatchId: string): RouteReceiptAdmission {
    const fingerprint = receiptFingerprint(stored);
    const existing = this.fingerprintByKey.get(key);
    if (existing !== undefined && existing === fingerprint) {
      this.counters.duplicates += 1;
      return { accepted: true, duplicate: true, receipt: this.receiptsByDispatch.get(dispatchId) ?? Object.freeze(stored) };
    }
    // S3：仅 dispatchId 的路径同样只允许阶段升级（confirmed 后迟到 unconfirmed 不得覆盖）。
    const prior = this.receiptsByDispatch.get(dispatchId);
    if (prior !== undefined) {
      if (receiptFingerprint(prior) === fingerprint) {
        this.counters.duplicates += 1;
        return { accepted: true, duplicate: true, receipt: prior };
      }
      if (!(PHASE_RANK[stored.phase] > PHASE_RANK[prior.phase])) {
        this.counters.stale += 1;
        return this.reject(
          "PHASE_REGRESSION",
          `dispatchId ${dispatchId} 已入账 ${prior.phase}，拒绝 ${stored.phase} 回执：只允许阶段升级（selected → unconfirmed → confirmed；selected/unconfirmed → confirmed），不接受回退或同阶段横向替换`,
        );
      }
    }
    evictOldestDispatchForNewDispatch(this.receiptsByDispatch, this.fingerprintByKey, dispatchId, this.maxReceipts);
    const frozen = Object.freeze(original) as RouteReceipt;
    this.fingerprintByKey.set(key, fingerprint);
    this.receiptsByDispatch.set(dispatchId, frozen);
    this.counters.accepted += 1;
    this.counters[frozen.phase] += 1;
    return { accepted: true, duplicate: false, receipt: frozen };
  }
}
