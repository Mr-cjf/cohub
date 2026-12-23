/**
 * background-tasks.ts — cohub 后台任务控制表（批 2）。
 *
 * 定位：独立于 office / observer 的「后台任务真值表」。所有后台 delegate / delegate_batch
 * 在提交（jobs.start）前先生成 taskId，并把 ownerSessionId → jobId → itemId / attempt /
 * dispatchId / childSessionId / runId 的绑定写进这里；子代理绑定回调补齐 job → child 映射。
 *
 * 约束（与 native-capabilities.ts 的 cohub.background/1 冻结契约一致）：
 *   - 事件只经 `validateBackgroundEvent` 校验后才发布；非法事件直接丢弃并 warn。分发前浅冻结。
 *   - 同一 task 的控制操作与终态结算全部走 entry 互斥队列（串行化）；同一 task 的 steer
 *     额外串行（前一次 send 完成并结算后，下一次才受理，基于最新 directionVersion）。
 *   - 终态 first-wins：取消与自然完成竞态只结算一次；之后到达的指令一律 TERMINAL。
 *   - cancel 先进入 interrupting，外部取消（requestCancel / jobs.kill）的返回被检查：
 *     抛错 / 异步失败 / 返回 ok:false → 不结算终态，记 cancelFailed 保留 interrupting（可再次 cancel），
 *     返回 ok:false + CONFLICT + stillActive:true；返回 already-finished → 按实际终态结算
 *     （结果里的 jobStatus 或 jobs.get(jobId, actor) 映射；查不到可识别终态时保守保留
 *     interrupting 并报告 CONFLICT，绝不把未知当 failed），绝不谎称 cancelled。
 *   - steer 只有投递成功才递增 directionVersion（失败不增，不出现「版本已增但无 accepted」）；
 *     只有在已有更新方向受理时才返回 STALE_DIRECTION（串行化后不会因并发 steer 出现）；
 *     锁外发送期间若任务终态，返回 TERMINAL 并在拒因写明「消息可能已送达，仅结果作废」。
 *   - 绝不伪造 dispatchId：只有真实绑定（bindAttempt / settleTask 的 dispatchId）才发布
 *     task-created / state 事件；无真实 dispatchId 的取消只发 cancelled 终态事件（省略 dispatchId，
 *     以 taskId 关联，S7）；其它无真实绑定的终态只保留查询记录（B2）。
 *   - 单值字段（attempt / dispatchId / childSessionId / runId）始终是「当前（最新）attempt」的值；
 *     历次 attempt 记录在 snapshot.attempts[]（有界：保留首条 + 最近若干条）。
 *   - 成员取消只调用该成员的 requestCancel（job kill + abort），绝不触碰同批其它成员；
 *     cancelBatch 先按 actor === ownerSessionId 预检 owner，非 owner 返回单条 UNAUTHORIZED 且不发逐项事件。
 *   - pause / resume 先经 `backgroundControlDenial(report, action)`：rc.4 上恒返回带
 *     CAPABILITY_UNAVAILABLE 的拒绝结果；即使门控放行，没有接入 hostAdapters 仍明确拒绝，
 *     绝不以 interrupt 冒充暂停；pause 执行器失败回滚 interrupting → running 并发状态事件（B1）。
 *   - 清理：终态结算后立即释放 requestCancel 等重闭包；每个 owner 保留有界的终态查询记录；
 *     `releaseSession()` 仅供宿主在会话关闭时调用（不暴露工具面）；`dispose()` 清空全部，
 *     dispose 后 prepareTask 拒绝新任务（不再登记孤儿 entry）。
 *
 * 本文件不依赖 lifecycle.ts / route-receipt.ts / background-notice.ts；批 3/5 可通过
 * `ctx.get(COHUB_BACKGROUND_TASKS_SERVICE)` 拿到服务，并用 `on()` 订阅事件。
 */
import {
  BACKGROUND_CONTROL_REJECT_CODES,
  BACKGROUND_EVENT_CONTROL,
  BACKGROUND_EVENT_STATE,
  BACKGROUND_EVENT_TASK_CREATED,
  COHUB_BACKGROUND_CONTRACT_VERSION,
  COHUB_BACKGROUND_PROTOCOL,
  backgroundControlDenial,
  detectNativeCapabilities,
  isBackgroundStateTransition,
  isBackgroundTerminalState,
  validateBackgroundEvent,
} from "./native-capabilities.ts";
import type {
  BackgroundControlAction,
  BackgroundControlEvent,
  BackgroundControlGate,
  BackgroundControlRejectCode,
  BackgroundControlStage,
  BackgroundEventBase,
  BackgroundEventType,
  BackgroundStateEvent,
  BackgroundTaskCreatedEvent,
  BackgroundTaskOrigin,
  BackgroundTaskState,
  BackgroundTerminalOutcome,
  BackgroundTerminalState,
  CohubBackgroundEvent,
  NativeCapabilityId,
  NativeCapabilityReport,
} from "./native-capabilities.ts";

export const COHUB_BACKGROUND_TASKS_SERVICE = "cohubBackgroundTasks" as const;
export const COHUB_BACKGROUND_TASKS_VERSION = 1 as const;

/** 每个 owner 会话默认保留的终态查询记录条数（超出后淘汰最旧的）。 */
export const DEFAULT_MAX_TERMINAL_PER_OWNER = 50;
/** 全表默认保留的终态记录总条数上限。 */
export const DEFAULT_MAX_TERMINAL_TOTAL = 500;
/** 每个任务保留的历次 attempt 绑定记录上限（有界；保留首条 + 最近若干条）。 */
export const MAX_ATTEMPT_RECORDS = 16;

// ─────────────────────────────────────────────────────────────────────────────
// 一、后台判定（delegate 与 delegate_batch 共用）
// ─────────────────────────────────────────────────────────────────────────────

export interface DelegateBackgroundPolicy {
  readonly enabled?: boolean;
  /** 仅精确角色名匹配（完整字符串相等）：不支持 "*" 等通配符（N2；通配符按字面量比较，不会展开命中）。 */
  readonly defaultFor?: readonly string[];
}

export type BackgroundDecisionSource = "explicit" | "config";

export type BackgroundDecisionReason =
  | "explicit-true"
  | "explicit-false"
  | "config-disabled"
  | "config-no-default-for"
  | "config-empty-skills"
  | "config-default-for"
  | "config-not-in-default-for";

export interface BackgroundModeDecision {
  readonly background: boolean;
  readonly source: BackgroundDecisionSource;
  readonly reason: BackgroundDecisionReason;
  /** 当前配置的 enabled 归一值（显式 true/false 时不参与判定，仅供诊断）。 */
  readonly enabled: boolean;
  readonly defaultFor: readonly string[];
  readonly skills: readonly string[];
  /** 未命中 defaultFor 的 skill（全部命中时为空）。 */
  readonly unmatched: readonly string[];
}

export interface BackgroundModeInput {
  /** 工具调用的显式 background 参数：true/false 强制；undefined/null 走配置。 */
  readonly explicit?: boolean | null;
  readonly config?: DelegateBackgroundPolicy | null;
  /** 参与判定的 skill 列表：delegate 传 [skill.name]；delegate_batch 传全体 requestedSkill。 */
  readonly skills: readonly string[];
}

/**
 * 统一后台判定：
 *   1. explicit === true  → 强制后台（不看配置）
 *   2. explicit === false → 强制前台（不看 defaultFor）
 *   3. 缺省 → config.enabled === true 且 defaultFor 非空，且**全部** skills 命中 defaultFor
 *      （delegate 一个 skill；delegate_batch 全部成员才后台）。enabled 缺省为 false。
 *   注（N2）：defaultFor 仅精确角色名匹配（完整字符串相等），不支持 "*" 或其它通配符。
 */
export function decideBackgroundMode(input: BackgroundModeInput): BackgroundModeDecision {
  const enabled = input?.config?.enabled === true;
  const rawDefaultFor = input?.config?.defaultFor;
  const defaultFor: readonly string[] = Object.freeze(
    Array.isArray(rawDefaultFor)
      ? rawDefaultFor.filter((name): name is string => typeof name === "string" && name.length > 0)
      : [],
  );
  const skills: readonly string[] = Object.freeze(
    Array.isArray(input?.skills)
      ? input.skills.filter((name): name is string => typeof name === "string" && name.length > 0)
      : [],
  );
  const make = (
    background: boolean,
    source: BackgroundDecisionSource,
    reason: BackgroundDecisionReason,
    unmatched: readonly string[] = [],
  ): BackgroundModeDecision =>
    Object.freeze({
      background,
      source,
      reason,
      enabled,
      defaultFor,
      skills,
      unmatched: Object.freeze([...unmatched]),
    });
  if (input?.explicit === true) return make(true, "explicit", "explicit-true");
  if (input?.explicit === false) return make(false, "explicit", "explicit-false");
  if (!enabled) return make(false, "config", "config-disabled");
  if (defaultFor.length === 0) return make(false, "config", "config-no-default-for");
  if (skills.length === 0) return make(false, "config", "config-empty-skills");
  const unmatched = skills.filter(skill => !defaultFor.includes(skill));
  if (unmatched.length === 0) return make(true, "config", "config-default-for");
  return make(false, "config", "config-not-in-default-for", unmatched);
}

// ─────────────────────────────────────────────────────────────────────────────
// 二、公开类型
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 提交方取消执行器。返回值被控制表检查（S1）：
 *   - undefined / null / `"requested"` / `{ ok: true }` 等 → 取消请求已发出；
 *   - `"already-finished"` 或 `{ status: "already-finished", jobStatus? }` → job 已自然结束
 *     （按实际终态结算，不结算为 cancelled）；
 *   - 抛错 / Promise reject / `{ ok: false, message? }` → 取消失败（保留 interrupting，可再次 cancel）。
 */
export type BackgroundTaskCancelHandler = (info: {
  readonly taskId: string;
  readonly jobId: string;
  readonly reason: string;
  readonly actorSessionId: string;
}) => unknown | Promise<unknown>;

export interface BackgroundTaskPrepareInput {
  readonly origin: BackgroundTaskOrigin;
  readonly ownerSessionId: string;
  readonly parentSessionId: string;
  readonly rootSessionId?: string;
  readonly skill: string;
  readonly title: string;
  readonly itemId?: string;
  readonly batchId?: string;
  /** 取消/owner 释放/整批清理时由控制表调用（提交方提供 job kill + abort）。 */
  readonly requestCancel?: BackgroundTaskCancelHandler;
}

export interface BackgroundTaskDraft {
  readonly taskId: string;
  readonly origin: BackgroundTaskOrigin;
  readonly ownerSessionId: string;
  readonly skill: string;
  readonly title: string;
  readonly createdAt: number;
  readonly itemId?: string;
  readonly batchId?: string;
}

/** 历次 attempt 的绑定记录（entry.attempts[] 的元素；有界保留）。 */
export interface BackgroundAttemptRecord {
  /** 1-based attempt。 */
  readonly attempt: number;
  readonly dispatchId?: string;
  readonly childSessionId?: string;
  readonly runId?: string;
}

export interface BackgroundAttemptBinding {
  /** 1-based attempt。 */
  readonly attempt: number;
  readonly dispatchId: string;
  readonly childSessionId?: string;
  readonly runId?: string;
}

export interface BackgroundTaskSettlement {
  readonly state: BackgroundTerminalState;
  readonly outcome?: BackgroundTerminalOutcome;
  readonly stopReason?: string;
  readonly reason?: string;
  readonly attempt?: number;
  readonly dispatchId?: string;
  readonly childSessionId?: string;
  readonly runId?: string;
}

/** 最近一次 cancel 失败（抛错 / 异步 reject / 返回 ok:false）的记录。 */
export interface BackgroundCancelFailure {
  readonly controlId: string;
  readonly message: string;
  readonly at: number;
  /** 取消执行器抛错时的原始原生错误码（如 JOB_FOREIGN_SESSION）；供诊断与重试判断，不改变拒绝码集合。 */
  readonly code?: string;
}

export interface BackgroundTaskSnapshot {
  readonly taskId: string;
  readonly origin: BackgroundTaskOrigin;
  readonly ownerSessionId: string;
  readonly parentSessionId: string;
  readonly skill: string;
  readonly title: string;
  readonly state: BackgroundTaskState;
  /** 当前（最新）attempt。历次绑定见 attempts[]。 */
  readonly attempt: number;
  readonly directionVersion: number;
  readonly terminal: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly rootSessionId?: string;
  readonly itemId?: string;
  readonly batchId?: string;
  readonly jobId?: string;
  /** 当前（最新）attempt 的 dispatchId；从未真实绑定时为 undefined（绝不伪造）。 */
  readonly dispatchId?: string;
  /** 当前（最新）attempt 的子代理会话 id。 */
  readonly childSessionId?: string;
  /** 当前（最新）attempt 的运行 id。 */
  readonly runId?: string;
  /** 历次 attempt 绑定记录（有界；首条 attempt 的 dispatchId 不丢）。 */
  readonly attempts: readonly BackgroundAttemptRecord[];
  /** 最近一次 cancel 失败记录（成功后清除）。 */
  readonly cancelFailed?: BackgroundCancelFailure;
  readonly submittedAt?: number;
  readonly terminalAt?: number;
  readonly terminalState?: BackgroundTerminalState;
  readonly outcome?: BackgroundTerminalOutcome;
  readonly stopReason?: string;
  readonly reason?: string;
}

export interface BackgroundTaskListFilter {
  readonly ownerSessionId?: string;
  readonly jobId?: string;
  readonly childSessionId?: string;
  readonly batchId?: string;
  readonly itemId?: string;
  readonly origin?: BackgroundTaskOrigin;
  readonly state?: BackgroundTaskState;
  readonly terminal?: boolean;
}

export interface BackgroundControlResult {
  readonly ok: boolean;
  readonly action: BackgroundControlAction;
  readonly taskId: string;
  readonly controlId: string;
  readonly code?: BackgroundControlRejectCode;
  /** 原生错误码（如 UNAUTHORIZED / JOB_FOREIGN_SESSION）；与 code 并存，保留原始失败类别。 */
  readonly errorCode?: string;
  readonly reason?: string;
  readonly capability?: NativeCapabilityId;
  readonly fallback?: string;
  readonly state?: BackgroundTaskState;
  readonly directionVersion?: number;
  readonly messageId?: string;
  /** 仅 cancel：true 表示取消未确认生效，任务可能仍在运行（可再次 cancel）。 */
  readonly stillActive?: boolean;
}

export interface BackgroundSteerInput {
  readonly taskId: string;
  readonly actorSessionId: string;
  readonly message: string;
  readonly signal?: AbortSignal;
}

export interface BackgroundCancelInput {
  readonly taskId: string;
  readonly actorSessionId: string;
  readonly reason?: string;
}

export interface BackgroundPauseResumeInput {
  readonly taskId: string;
  readonly actorSessionId: string;
  readonly reason?: string;
}

export interface BackgroundCancelBatchInput {
  readonly batchId: string;
  readonly actorSessionId: string;
  /** 省略 = 整批所有未终态成员；给出时只取消该 itemId 的成员（成员隔离）。 */
  readonly itemId?: string;
  readonly reason?: string;
}

export interface BackgroundReleaseSessionOptions {
  readonly reason?: string;
  /** true 时同时清除该会话的终态查询记录（默认保留）。 */
  readonly purgeTerminal?: boolean;
}

export interface BackgroundPauseResumeInfo {
  readonly taskId: string;
  readonly jobId: string;
  readonly ownerSessionId: string;
  readonly actorSessionId: string;
  readonly attempt: number;
  readonly dispatchId?: string;
  readonly childSessionId?: string;
}

export interface BackgroundHostAdapters {
  /** 仅在原生能力门控放行时才会被调用；rc.4 上永远不会走到（pauseResume 缺失）。 */
  readonly pause?: (info: BackgroundPauseResumeInfo) => void | Promise<void>;
  readonly resume?: (info: BackgroundPauseResumeInfo) => void | Promise<void>;
}

export type BackgroundEventListener = (event: CohubBackgroundEvent) => void;

export interface BackgroundTasksLogger {
  warn?(message: string, ...args: unknown[]): void;
  info?(message: string, ...args: unknown[]): void;
}

export interface BackgroundTaskRegistryOptions {
  /** 原生服务容器（用于能力探测与默认 sendMessage / jobs.kill 解析）。 */
  readonly ctx?: unknown;
  readonly logger?: BackgroundTasksLogger;
  /** 事件发布回调（批 3 可接到 lifecycle / 事件总线）；与 on() 订阅者同时生效。 */
  readonly publish?: (event: CohubBackgroundEvent) => void;
  /** 注入能力报告（测试用）；缺省 detectNativeCapabilities(ctx)。 */
  readonly report?: () => NativeCapabilityReport;
  readonly now?: () => number;
  /** 注入原生发送实现；缺省从 ctx 解析 subagents.sendMessage。 */
  readonly sendMessage?: (input: {
    readonly sender: string;
    /** 已解析出的 live Agent 对象（原生 sendMessage 的 sender 契约）；解析失败时不提供。 */
    readonly senderAgent?: unknown;
    readonly targetSessionId: string;
    readonly message: string;
    /** 原生 ContentBlock[]：单条 text block。 */
    readonly content: readonly { readonly type: "text"; readonly text: string }[];
    /** 真实 AbortSignal（调用方缺省时为永不自取消的哨兵）。 */
    readonly signal: AbortSignal;
  }) => unknown | Promise<unknown>;
  readonly hostAdapters?: BackgroundHostAdapters;
  readonly maxTerminalPerOwner?: number;
  readonly maxTerminalTotal?: number;
}

export interface BackgroundTasksService {
  readonly version: typeof COHUB_BACKGROUND_TASKS_VERSION;
  // ── 绑定（提交方调用） ──
  prepareTask(input: BackgroundTaskPrepareInput): BackgroundTaskDraft;
  bindJob(taskId: string, jobId: string): Promise<BackgroundTaskSnapshot | undefined>;
  bindAttempt(taskId: string, binding: BackgroundAttemptBinding): Promise<boolean>;
  settleTask(taskId: string, settlement: BackgroundTaskSettlement): Promise<boolean>;
  discardTask(taskId: string, reason?: string): boolean;
  // ── 查询 ──
  get(taskId: string): BackgroundTaskSnapshot | undefined;
  findByJobId(jobId: string): BackgroundTaskSnapshot | undefined;
  list(filter?: BackgroundTaskListFilter): BackgroundTaskSnapshot[];
  // ── 控制（供批 5 delegate-control 调用） ──
  steer(input: BackgroundSteerInput): Promise<BackgroundControlResult>;
  cancel(input: BackgroundCancelInput): Promise<BackgroundControlResult>;
  pause(input: BackgroundPauseResumeInput): Promise<BackgroundControlResult>;
  resume(input: BackgroundPauseResumeInput): Promise<BackgroundControlResult>;
  cancelBatch(input: BackgroundCancelBatchInput): Promise<BackgroundControlResult[]>;
  releaseSession(ownerSessionId: string, options?: BackgroundReleaseSessionOptions): Promise<BackgroundControlResult[]>;
  // ── 能力与事件 ──
  nativeReport(): NativeCapabilityReport;
  controlGate(): BackgroundControlGate;
  on(listener: BackgroundEventListener): () => void;
  stats(): { readonly active: number; readonly terminal: number; readonly listeners: number };
  dispose(): void;
}

// ─────────────────────────────────────────────────────────────────────────────
// 三、内部实现
// ─────────────────────────────────────────────────────────────────────────────

type Mutex = <T>(fn: () => T | Promise<T>) => Promise<T>;

function createMutex(): Mutex {
  let tail: Promise<void> = Promise.resolve();
  return <T>(fn: () => T | Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

let idCounter = 0;
function nextId(prefix: string, at: number): string {
  idCounter += 1;
  return prefix + "-" + at.toString(36) + "-" + idCounter.toString(36);
}

/** 调用方未提供 AbortSignal 时的哨兵：真实 AbortSignal 实例（原生 options.signal.throwIfAborted() 需要）。 */
const NEVER_ABORT_SIGNAL: AbortSignal = new AbortController().signal;

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function clipText(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return clipText(error.message.length > 0 ? error.message : String(error), 300);
  return clipText(String(error), 300);
}

interface Entry {
  readonly taskId: string;
  readonly origin: BackgroundTaskOrigin;
  readonly ownerSessionId: string;
  readonly parentSessionId: string;
  readonly rootSessionId?: string;
  readonly skill: string;
  readonly title: string;
  readonly itemId?: string;
  readonly batchId?: string;
  readonly createdAt: number;
  jobId?: string;
  attempt: number;
  dispatchId?: string;
  childSessionId?: string;
  runId?: string;
  /** 历次 attempt 绑定记录（有界；首条 attempt 的 dispatchId 不丢）。 */
  attempts: BackgroundAttemptRecord[];
  /** 最近一次 cancel 失败记录（成功后清除）。 */
  cancelFailed?: BackgroundCancelFailure;
  /** 对外可见状态：queued（已提交/被控制表受理）→ running → … → 终态。 */
  state: BackgroundTaskState;
  directionVersion: number;
  submittedAt?: number;
  updatedAt: number;
  terminalAt?: number;
  createdEmitted: boolean;
  started: boolean;
  runningPublished: boolean;
  lastRunningAttempt?: number;
  terminal?: BackgroundTerminalState;
  outcome?: BackgroundTerminalOutcome;
  stopReason?: string;
  reason?: string;
  terminalEmitted: boolean;
  requestCancel?: BackgroundTaskCancelHandler;
  readonly lock: Mutex;
}

/**
 * fallback 控制表的等价事件发布解析（S7）。
 *
 * 宿主 index.ts 注入 backgroundTasks 时自带 `publish`（接到 lifecycle.ingestBackgroundEvent）。
 * 但旧调用方 / forge 工具 / 测试未注入时，两工具会退回自建 registry（`config.backgroundTasks ?? create...`）；
 * 若该实例没有 publish，任务虽在本地控制表里可查，却不会进入 cohubLifecycle 的 background/* 事件家族，
 * 通知中继与外部订阅者看不到它 → 「静默产生无法对账的后台」。
 *
 * 这里做等价接线：从同一 ctx 解析 cohubLifecycle（宿主已 provide 时），把 registry 事件原样交给
 * ingestBackgroundEvent；由 {@link getFallbackBackgroundRegistry} 把它挂成 fallback registry 的 publish。
 * 解析不到（纯嵌入/测试宿主，没有 lifecycle 可发布）→ 返回 undefined：调用方不报错、不禁止后台
 * （既有嵌入行为不变），改由 getFallbackBackgroundRegistry 记一条 warn 留痕，并以「同 ctx 共享同一张表」
 * 保证 list()/stats()/on() 仍可对账。
 *
 * 注：服务名用字面量而不是从 lifecycle.ts 值导入 —— lifecycle → delegate → background-tasks
 * 已是值依赖链，反向值导入会成环；test/route-wiring.ts 断言该字面量 === COHUB_LIFECYCLE_SERVICE。
 */
export function resolveBackgroundPublisher(
  ctx: unknown,
  logger?: BackgroundTasksLogger,
): ((event: CohubBackgroundEvent) => void) | undefined {
  const c: any = ctx;
  if (c === null || c === undefined) return undefined;
  let lifecycle: any;
  const pick = (fn: () => any): any => {
    try { return fn(); } catch { return undefined; }
  };
  if (typeof c.get === "function") lifecycle = pick(() => c.get("cohubLifecycle"));
  if (lifecycle === undefined) lifecycle = pick(() => c["cohubLifecycle"]);
  if (lifecycle === undefined) lifecycle = pick(() => c.reflect?.get?.("cohubLifecycle", false));
  if (lifecycle === null || lifecycle === undefined) return undefined;
  const ingest = pick(() => lifecycle.ingestBackgroundEvent);
  if (typeof ingest !== "function") return undefined;
  return (event: CohubBackgroundEvent): void => {
    try {
      ingest.call(lifecycle, event);
    } catch (error) {
      try { logger?.warn?.("[cohub background] lifecycle 事件发布失败（已忽略）", error); } catch { /* ignore */ }
    }
  };
}

/**
 * S7：未注入 cohubBackgroundTasks 时的「等价可对账」fallback 控制表。
 *
 * 旧写法 `config.backgroundTasks ?? createBackgroundTaskRegistry({ ctx })` 会为每次 createDelegateTool /
 * createDelegateBatchTool 各建一个没有 publish 的孤立实例：事件不进 lifecycle 的 background/* 家族，
 * 另一工具 / 控制面也看不到 → 「静默产生无法对账的后台」。
 *
 * 这里按 ctx 共享同一个实例（WeakMap：同 ctx 的 delegate、delegate_batch 及后续拿到该实例的控制面
 * 对的是同一张表，list()/stats()/on() 可对账），并：
 *   · ctx 能解析到 cohubLifecycle → 挂等价 publish（事件照样进 background/* 家族）；
 *   · 解析不到（纯嵌入 / 无生命周期服务的宿主）→ 记一条 warn 留痕，自持控制表照常工作
 *     （测试 / 嵌入式既有行为不变：不禁止后台，只是事件不会进入不存在的 lifecycle）。
 * 真实宿主 index.ts 始终显式注入带 publish 的 registry，不走本 fallback。
 */
const FALLBACK_BACKGROUND_REGISTRIES = new WeakMap<object, BackgroundTasksService>();
export function getFallbackBackgroundRegistry(
  ctx: unknown,
  logger?: BackgroundTasksLogger,
): BackgroundTasksService {
  const key: object | undefined = ((typeof ctx === "object" && ctx !== null) || typeof ctx === "function")
    ? (ctx as object)
    : undefined;
  if (key !== undefined) {
    const existing = FALLBACK_BACKGROUND_REGISTRIES.get(key);
    if (existing !== undefined) return existing;
  }
  const publisher = resolveBackgroundPublisher(ctx, logger);
  if (publisher === undefined) {
    try {
      logger?.warn?.(
        "[cohub background-tasks] 未注入 cohubBackgroundTasks 且当前上下文解析不到 cohubLifecycle："
        + "以自持本地控制表运行（同 ctx 共享，可用 list()/stats()/on() 对账；事件不进入 lifecycle background/* 家族）",
      );
    } catch { /* logger 失败不影响控制表 */ }
  }
  const registry = createBackgroundTaskRegistry({
    ctx,
    ...(logger === undefined ? {} : { logger }),
    ...(publisher === undefined ? {} : { publish: publisher }),
  });
  if (key !== undefined) FALLBACK_BACKGROUND_REGISTRIES.set(key, registry);
  return registry;
}

interface CancelDispatchOutcome {
  readonly kind: "requested" | "already-finished" | "failed";
  readonly message?: string;
  readonly jobStatus?: string;
  /** 抛错时带上的原生错误码（JOB_FOREIGN_SESSION 等），仅用于如实报告。 */
  readonly errorCode?: string;
}

/**
 * S1：解释提交方 requestCancel / 原生 jobs.kill 的返回值（宽松兼容旧契约的 void）。
 * 该判定是「是否已请求取消」的单一事实源：控制表用它结算，提交方用它决定是否 abort 本地运行体。
 */
function interpretCancelOutcome(returned: unknown): CancelDispatchOutcome {
  if (returned === null || returned === undefined) return { kind: "requested" };
  if (typeof returned === "string") {
    return returned === "already-finished" ? { kind: "already-finished" } : { kind: "requested" };
  }
  if (typeof returned === "object") {
    const record = returned as Record<string, unknown>;
    const status = typeof record.status === "string" ? record.status : undefined;
    const jobStatus = nonEmpty(record.jobStatus)
      ? record.jobStatus
      : nonEmpty(record.jobState)
        ? record.jobState
        : undefined;
    if (status === "already-finished" || record.alreadyFinished === true) {
      return { kind: "already-finished", ...(jobStatus === undefined ? {} : { jobStatus }) };
    }
    if (record.ok === false || status === "failed" || status === "error") {
      const message = nonEmpty(record.message)
        ? record.message
        : nonEmpty(record.detail)
          ? record.detail
          : nonEmpty(record.error)
            ? record.error
            : "取消执行器返回失败";
      return {
        kind: "failed",
        message: clipText(message, 300),
        ...(nonEmpty(record.code) ? { errorCode: record.code } : {}),
      };
    }
    // 宽松：旧契约的 { ok: true } / { status: "killed" } / { jobId, status: "requested" } 等均视为已请求取消。
    return { kind: "requested" };
  }
  // number / boolean 等（例如 handler 内 Array.push 的返回值）→ 视为已请求取消。
  return { kind: "requested" };
}

/**
 * 提交方（delegate / delegate_batch 的 requestCancel）用：只有「已请求取消」才应 abort 本地运行体。
 * already-finished / 明确失败时任务仍在原生侧运行或已自然结束，abort 会造成终态与返回值不一致。
 */
export function isCancelRequested(returned: unknown): boolean {
  return interpretCancelOutcome(returned).kind === "requested";
}

export function createBackgroundTaskRegistry(options: BackgroundTaskRegistryOptions = {}): BackgroundTasksService {
  const now: () => number = typeof options.now === "function" ? options.now : () => Date.now();
  const maxTerminalPerOwner = Math.max(
    1,
    Number.isInteger(options.maxTerminalPerOwner) ? (options.maxTerminalPerOwner as number) : DEFAULT_MAX_TERMINAL_PER_OWNER,
  );
  const maxTerminalTotal = Math.max(
    1,
    Number.isInteger(options.maxTerminalTotal) ? (options.maxTerminalTotal as number) : DEFAULT_MAX_TERMINAL_TOTAL,
  );
  const entries = new Map<string, Entry>();
  const listeners = new Set<BackgroundEventListener>();
  // N1：终态记录序用 Set（插入序 + O(1) 查重/删除），淘汰与 purge 时统一清理两张表。
  const ownerTerminal = new Map<string, Set<string>>();
  const terminalOrder = new Set<string>();
  const batchTails = new Map<string, Promise<void>>();
  /** 同一 task 的 steer 串行队列（S2）：前一次 send 完成并结算后，下一次才受理。 */
  const steerTails = new Map<string, Promise<void>>();
  let disposed = false;

  function warn(message: string): void {
    try {
      options.logger?.warn?.(message);
    } catch {
      /* logger 失败不影响控制表 */
    }
  }

  function resolveService(name: string): any {
    const ctx: any = options.ctx;
    if (ctx === null || ctx === undefined) return undefined;
    try {
      if (typeof ctx.get === "function") {
        const value = ctx.get(name);
        if (value !== null && value !== undefined) return value;
      }
    } catch {
      /* 继续兜底 */
    }
    try {
      if (typeof ctx === "object" || typeof ctx === "function") {
        const value = ctx[name];
        if (value !== null && value !== undefined) return value;
      }
    } catch {
      /* 继续兜底 */
    }
    try {
      const reflected = ctx.reflect?.get?.(name, false);
      if (reflected !== null && reflected !== undefined) return reflected;
    } catch {
      /* ignore */
    }
    return undefined;
  }

  function nativeReport(): NativeCapabilityReport {
    if (typeof options.report === "function") {
      try {
        return options.report();
      } catch (error) {
        warn("[cohub background-tasks] 能力报告注入抛错，按全缺处理：" + describeError(error));
        return detectNativeCapabilities(undefined);
      }
    }
    return detectNativeCapabilities(options.ctx);
  }

  // ── 事件发布（所有事件先过冻结校验器） ────────────────────────────────────

  function deliver(event: CohubBackgroundEvent): void {
    if (disposed) return;
    const validation = validateBackgroundEvent(event);
    if (!validation.ok) {
      warn("[cohub background-tasks] 丢弃不符合 cohub.background/1 的事件（" + validation.errors.join("; ") + "）");
      return;
    }
    // S6：分发前浅冻结为独立对象：发布方/订阅者无法改写事件内容（任何改写尝试静默失败或抛错，
    // 不影响其它订阅者收到同一份不可变快照）。
    const frozen = Object.freeze({ ...validation.event }) as CohubBackgroundEvent;
    if (typeof options.publish === "function") {
      try {
        options.publish(frozen);
      } catch (error) {
        warn("[cohub background-tasks] publish 回调抛错（已忽略）：" + describeError(error));
      }
    }
    for (const listener of [...listeners]) {
      try {
        listener(frozen);
      } catch (error) {
        warn("[cohub background-tasks] 事件订阅者抛错（已忽略）：" + describeError(error));
      }
    }
  }

  function baseOf(entry: Entry, type: BackgroundEventType): BackgroundEventBase {
    return {
      version: COHUB_BACKGROUND_CONTRACT_VERSION,
      protocol: COHUB_BACKGROUND_PROTOCOL,
      type,
      eventId: nextId("bge", now()),
      at: now(),
      taskId: entry.taskId,
      ownerSessionId: entry.ownerSessionId,
      jobId: entry.jobId ?? "",
    };
  }

  function emitTaskCreated(entry: Entry): void {
    if (!nonEmpty(entry.jobId) || !nonEmpty(entry.dispatchId)) return;
    const event: BackgroundTaskCreatedEvent = {
      ...baseOf(entry, BACKGROUND_EVENT_TASK_CREATED),
      type: BACKGROUND_EVENT_TASK_CREATED,
      origin: entry.origin,
      skill: entry.skill.length > 0 ? entry.skill : "unknown",
      title: entry.title.length > 0 ? clipText(entry.title, 160) : entry.skill.length > 0 ? entry.skill : entry.taskId,
      parentSessionId: entry.parentSessionId.length > 0 ? entry.parentSessionId : entry.ownerSessionId,
      ...(nonEmpty(entry.rootSessionId) ? { rootSessionId: entry.rootSessionId } : {}),
      ...(nonEmpty(entry.itemId) ? { itemId: entry.itemId } : {}),
      // S3：契约要求 task-created.attempt 恒为 1（只描述首次创建；重试由 background/state 携带新值）。
      attempt: 1,
      dispatchId: entry.dispatchId,
      directionVersion: entry.directionVersion,
    };
    deliver(event);
  }

  interface StateFields {
    readonly state: BackgroundTaskState;
    readonly previous?: BackgroundTaskState;
    readonly attempt?: number;
    readonly dispatchId?: string;
    readonly directionVersion?: number;
    readonly outcome?: BackgroundTerminalOutcome;
    readonly stopReason?: string;
    readonly reason?: string;
  }

  function emitState(entry: Entry, fields: StateFields): void {
    const theAttempt = fields.attempt ?? entry.attempt;
    // 只有真实 dispatchId 才写入事件字段；无真实绑定时省略（S7），绝不填充伪造值或空串。
    const theDispatchId = nonEmpty(fields.dispatchId)
      ? fields.dispatchId
      : nonEmpty(entry.dispatchId)
        ? entry.dispatchId
        : undefined;
    const event: BackgroundStateEvent = {
      ...baseOf(entry, BACKGROUND_EVENT_STATE),
      type: BACKGROUND_EVENT_STATE,
      state: fields.state,
      ...(fields.previous === undefined || fields.previous === fields.state ? {} : { previous: fields.previous }),
      attempt: Number.isInteger(theAttempt) && theAttempt >= 1 ? theAttempt : 1,
      ...(theDispatchId === undefined ? {} : { dispatchId: theDispatchId }),
      directionVersion: fields.directionVersion ?? entry.directionVersion,
      ...(nonEmpty(entry.itemId) ? { itemId: entry.itemId } : {}),
      ...(nonEmpty(entry.childSessionId) ? { childSessionId: entry.childSessionId } : {}),
      ...(nonEmpty(entry.runId) ? { runId: entry.runId } : {}),
      ...(fields.outcome === undefined ? {} : { outcome: fields.outcome }),
      ...(fields.stopReason === undefined ? {} : { stopReason: clipText(fields.stopReason, 300) }),
      ...(fields.reason === undefined ? {} : { reason: clipText(fields.reason, 300) }),
    };
    deliver(event);
  }

  interface ControlFields {
    readonly controlId: string;
    readonly action: BackgroundControlAction;
    readonly stage: BackgroundControlStage;
    readonly actorSessionId: string;
    readonly directionVersion?: number;
    readonly code?: BackgroundControlRejectCode;
    readonly message?: string;
    readonly attempt?: number;
    readonly dispatchId?: string;
    readonly childSessionId?: string;
  }

  function emitControl(entry: Entry, fields: ControlFields): void {
    const event: BackgroundControlEvent = {
      ...baseOf(entry, BACKGROUND_EVENT_CONTROL),
      type: BACKGROUND_EVENT_CONTROL,
      controlId: fields.controlId,
      action: fields.action,
      stage: fields.stage,
      actorSessionId: fields.actorSessionId,
      ...(nonEmpty(entry.itemId) ? { itemId: entry.itemId } : {}),
      ...(nonEmpty(fields.dispatchId ?? entry.dispatchId)
        ? { dispatchId: fields.dispatchId ?? entry.dispatchId }
        : {}),
      ...(nonEmpty(fields.childSessionId ?? entry.childSessionId)
        ? { childSessionId: fields.childSessionId ?? entry.childSessionId }
        : {}),
      ...(fields.attempt !== undefined || entry.attempt >= 1 ? { attempt: fields.attempt ?? entry.attempt } : {}),
      ...(fields.directionVersion === undefined ? {} : { directionVersion: fields.directionVersion }),
      ...(fields.code === undefined ? {} : { code: fields.code }),
      ...(fields.message === undefined ? {} : { message: clipText(fields.message, 300) }),
    };
    deliver(event);
  }

  /**
   * 拿到 jobId 且已有真实 dispatchId 后发布 task-created + 初始 queued。
   * dispatchId 来自子代理绑定回调（与 delegate/start|bind|end 同一 dispatchId）。
   */
  function ensureCreatedEvents(entry: Entry): void {
    if (entry.createdEmitted) return;
    if (!nonEmpty(entry.jobId) || !nonEmpty(entry.dispatchId)) return;
    emitTaskCreated(entry);
    entry.createdEmitted = true;
    emitState(entry, { state: "queued", attempt: entry.attempt, dispatchId: entry.dispatchId });
    entry.state = "queued";
  }

  /** 已有创建事件且已发生派发绑定 → 发布 queued→running；重试（新 attempt）发同态补充事件。 */
  function syncRunning(entry: Entry): void {
    if (entry.terminal !== undefined) return;
    if (!entry.createdEmitted || !entry.started) return;
    if (!entry.runningPublished) {
      emitState(entry, { state: "running", previous: "queued", attempt: entry.attempt, dispatchId: entry.dispatchId });
      entry.state = "running";
      entry.runningPublished = true;
      entry.lastRunningAttempt = entry.attempt;
      return;
    }
    if (entry.state === "running" && entry.lastRunningAttempt !== entry.attempt) {
      emitState(entry, { state: "running", attempt: entry.attempt, dispatchId: entry.dispatchId, reason: "attempt-bound" });
      entry.lastRunningAttempt = entry.attempt;
    }
  }

  /** 终态事件：必要时补 queued→running 中间步（状态转移表不允许 queued→failed 等）。 */
  function emitTerminalEvents(entry: Entry): void {
    const terminal = entry.terminal;
    if (terminal === undefined) return;
    if (!nonEmpty(entry.jobId) || entry.terminalEmitted) return;
    ensureCreatedEvents(entry);
    if (!entry.createdEmitted || !nonEmpty(entry.dispatchId)) {
      // S7：任务已绑定 jobId（bindJob 完成）但从未真实派发绑定就被取消 → 没有 dispatchId 可写：
      // 不发 task-created / queued / running，但必须发出 cancelled 终态事件（省略 dispatchId，以 taskId 关联）。
      if (terminal === "cancelled" && !entry.createdEmitted) {
        emitState(entry, {
          state: "cancelled",
          attempt: entry.attempt,
          ...(entry.stopReason === undefined ? {} : { stopReason: entry.stopReason }),
          ...(entry.reason === undefined ? {} : { reason: entry.reason }),
        });
        entry.state = "cancelled";
        entry.terminalEmitted = true;
        return;
      }
      // B2：没有真实 dispatchId 时绝不伪造：非取消终态只保留终态查询记录（不发布事件）。
      return;
    }
    if (!entry.runningPublished && terminal !== "cancelled") {
      emitState(entry, {
        state: "running",
        ...(entry.state === "queued" ? { previous: "queued" as BackgroundTaskState } : {}),
        attempt: entry.attempt,
        dispatchId: entry.dispatchId,
        reason: "terminal-settlement",
      });
      entry.state = "running";
      entry.runningPublished = true;
      entry.lastRunningAttempt = entry.attempt;
    }
    if (entry.state === "paused") {
      // paused 只能 → running / cancelled；非 cancelled 终态前先恢复 running（仅理论路径）
      emitState(entry, { state: "running", previous: "paused", attempt: entry.attempt, dispatchId: entry.dispatchId, reason: "terminal-settlement" });
      entry.state = "running";
    }
    const previous = entry.state;
    const transitionOk = previous !== terminal && isBackgroundStateTransition(previous, terminal);
    emitState(entry, {
      state: terminal,
      ...(transitionOk ? { previous } : {}),
      attempt: entry.attempt,
      dispatchId: entry.dispatchId,
      ...(entry.outcome === undefined ? {} : { outcome: entry.outcome }),
      ...(entry.stopReason === undefined ? {} : { stopReason: entry.stopReason }),
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    });
    entry.state = terminal;
    entry.terminalEmitted = true;
  }

  function snapshot(entry: Entry): BackgroundTaskSnapshot {
    return {
      taskId: entry.taskId,
      origin: entry.origin,
      ownerSessionId: entry.ownerSessionId,
      parentSessionId: entry.parentSessionId,
      skill: entry.skill,
      title: entry.title,
      state: entry.state,
      attempt: entry.attempt,
      directionVersion: entry.directionVersion,
      terminal: entry.terminal !== undefined,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      ...(nonEmpty(entry.rootSessionId) ? { rootSessionId: entry.rootSessionId } : {}),
      ...(nonEmpty(entry.itemId) ? { itemId: entry.itemId } : {}),
      ...(nonEmpty(entry.batchId) ? { batchId: entry.batchId } : {}),
      ...(nonEmpty(entry.jobId) ? { jobId: entry.jobId } : {}),
      ...(nonEmpty(entry.dispatchId) ? { dispatchId: entry.dispatchId } : {}),
      ...(nonEmpty(entry.childSessionId) ? { childSessionId: entry.childSessionId } : {}),
      ...(nonEmpty(entry.runId) ? { runId: entry.runId } : {}),
      attempts: Object.freeze(entry.attempts.map((record) => Object.freeze({ ...record }))),
      ...(entry.cancelFailed === undefined ? {} : { cancelFailed: Object.freeze({ ...entry.cancelFailed }) }),
      ...(entry.submittedAt === undefined ? {} : { submittedAt: entry.submittedAt }),
      ...(entry.terminalAt === undefined ? {} : { terminalAt: entry.terminalAt }),
      ...(entry.terminal === undefined ? {} : { terminalState: entry.terminal }),
      ...(entry.outcome === undefined ? {} : { outcome: entry.outcome }),
      ...(entry.stopReason === undefined ? {} : { stopReason: entry.stopReason }),
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    };
  }

  function removeEntry(taskId: string): void {
    entries.delete(taskId);
  }

  function pruneTerminal(): void {
    // 每 owner 上限（同时从全表序中清理，避免残留已淘汰 id）
    for (const [owner, order] of [...ownerTerminal.entries()]) {
      while (order.size > maxTerminalPerOwner) {
        const oldest = order.values().next().value as string | undefined;
        if (oldest === undefined) break;
        order.delete(oldest);
        terminalOrder.delete(oldest);
        removeEntry(oldest);
      }
      if (order.size === 0) ownerTerminal.delete(owner);
    }
    // 全表上限（同时从该 owner 序中清理）
    while (terminalOrder.size > maxTerminalTotal) {
      const oldest = terminalOrder.values().next().value as string | undefined;
      if (oldest === undefined) break;
      terminalOrder.delete(oldest);
      const entry = entries.get(oldest);
      if (entry !== undefined) {
        removeEntry(oldest);
        const order = ownerTerminal.get(entry.ownerSessionId);
        if (order !== undefined) {
          order.delete(oldest);
          if (order.size === 0) ownerTerminal.delete(entry.ownerSessionId);
        }
      }
    }
  }

  function rememberTerminal(entry: Entry): void {
    let order = ownerTerminal.get(entry.ownerSessionId);
    if (order === undefined) {
      order = new Set<string>();
      ownerTerminal.set(entry.ownerSessionId, order);
    }
    order.add(entry.taskId);
    terminalOrder.add(entry.taskId);
    pruneTerminal();
  }

  /** S3：记录一次 attempt 绑定（按 attempt 去重覆盖；有界：保留首条 + 最近 MAX_ATTEMPT_RECORDS-1 条）。 */
  function rememberAttempt(entry: Entry, record: BackgroundAttemptRecord): void {
    const index = entry.attempts.findIndex((item) => item.attempt === record.attempt);
    if (index >= 0) {
      entry.attempts[index] = record;
      return;
    }
    entry.attempts.push(record);
    if (entry.attempts.length > MAX_ATTEMPT_RECORDS) {
      // 首条（首 attempt 的 dispatchId）永不丢；裁掉中间的旧记录。
      entry.attempts.splice(1, entry.attempts.length - MAX_ATTEMPT_RECORDS);
    }
  }

  /** 终态结算（调用方已持有 entry 锁）：只写一次终态并尽力发布事件。 */
  function finalizeTerminal(entry: Entry, s: { state: BackgroundTerminalState; stopReason?: string; reason?: string }): void {
    if (entry.terminal !== undefined) return;
    const at = now();
    entry.terminal = s.state;
    // cancelled 不对应 outcome；其余终态 outcome === state。
    entry.outcome = s.state === "cancelled" ? undefined : s.state;
    if (s.stopReason !== undefined) entry.stopReason = clipText(s.stopReason, 300);
    if (s.reason !== undefined) entry.reason = clipText(s.reason, 300);
    entry.terminalAt = at;
    entry.updatedAt = at;
    if (entry.jobId !== undefined) emitTerminalEvents(entry);
    entry.state = s.state;
    // 释放提交方闭包（cancelAc / jobs …），只留轻量终态快照；等待中的控制操作随后一律 TERMINAL。
    entry.requestCancel = undefined;
    rememberTerminal(entry);
  }

  function withEntry<T>(taskId: string, fn: (entry: Entry) => T | Promise<T>): Promise<T | undefined> {
    const entry = entries.get(taskId);
    if (entry === undefined) return Promise.resolve(undefined);
    return entry.lock(() => fn(entry));
  }

  /**
   * 原生 sendMessage 的 sender 必须是 live Agent 对象（manager.rootOf 以 `ctx.agents.get(caller.id) === caller`
   * 校验，字符串或失效会话都会被判 UNAUTHORIZED）。这里按 actor 会话 id 取回真实 Agent；取不到则明确失败。
   */
  function resolveLiveSender(sessionId: string): any {
    if (!nonEmpty(sessionId)) return undefined;
    const agents: any = resolveService("agents");
    if (agents === null || agents === undefined || typeof agents.get !== "function") return undefined;
    try {
      const agent = agents.get(sessionId);
      return agent === null || agent === undefined ? undefined : agent;
    } catch (error) {
      warn("[cohub background-tasks] agents.get 抛错，按发送方不可用处理：" + describeError(error));
      return undefined;
    }
  }

  async function dispatchSend(senderId: string, target: string, message: string, signal?: AbortSignal): Promise<unknown> {
    // rc.4 原生契约：content 是 ContentBlock[]，options.signal 必填（首行 signal.throwIfAborted()）。
    const content = [{ type: "text" as const, text: message }];
    const usableSignal =
      signal !== undefined && typeof (signal as any)?.aborted === "boolean" && typeof (signal as any)?.throwIfAborted === "function";
    const effectiveSignal: AbortSignal = usableSignal ? signal! : NEVER_ABORT_SIGNAL;
    const senderAgent = resolveLiveSender(senderId);
    if (typeof options.sendMessage === "function") {
      return await options.sendMessage({
        sender: senderId,
        ...(senderAgent === undefined ? {} : { senderAgent }),
        targetSessionId: target,
        message,
        content,
        signal: effectiveSignal,
      });
    }
    const subagents: any = resolveService("subagents");
    const send = subagents?.sendMessage;
    if (typeof send !== "function") {
      const error: any = new Error("原生 subagents.sendMessage 不可用（宿主未提供该方法）");
      error.capabilityUnavailable = true;
      throw error;
    }
    if (senderAgent === undefined) {
      const error: any = new Error(
        "原生 subagents.sendMessage 需要活着的发送方 Agent：agents 注册表里找不到会话 " + senderId +
        "（sender 必须是 live Agent，字符串或已失效会话会被 rootOf 判为越权）",
      );
      error.code = "UNAUTHORIZED";
      error.senderUnavailable = true;
      throw error;
    }
    return await send.call(subagents, senderAgent, target, content, { signal: effectiveSignal });
  }

  function extractMessageId(returned: unknown): string | undefined {
    if (nonEmpty(returned)) return returned;
    if (returned !== null && typeof returned === "object") {
      for (const key of ["id", "messageId", "inboxId"]) {
        const value = (returned as any)[key];
        if (nonEmpty(value)) return value;
      }
    }
    return undefined;
  }

  // ── 绑定 API ────────────────────────────────────────────────────────────────

  function prepareTask(input: BackgroundTaskPrepareInput): BackgroundTaskDraft {
    if (disposed) {
      // N8：dispose 后拒绝新任务，避免登记出永远无法结算 / 绑定的孤儿 entry。
      throw new Error("[cohub background-tasks] 控制表已 dispose，不再接受新任务");
    }
    const createdAt = now();
    const taskId = nextId("bgt", createdAt);
    const ownerSessionId = typeof input.ownerSessionId === "string" ? input.ownerSessionId : "";
    const entry: Entry = {
      taskId,
      origin: input.origin,
      ownerSessionId,
      parentSessionId: typeof input.parentSessionId === "string" && input.parentSessionId.length > 0 ? input.parentSessionId : ownerSessionId,
      ...(nonEmpty(input.rootSessionId) ? { rootSessionId: input.rootSessionId } : {}),
      skill: typeof input.skill === "string" ? input.skill : "",
      title: typeof input.title === "string" && input.title.length > 0 ? input.title : taskId,
      ...(nonEmpty(input.itemId) ? { itemId: input.itemId } : {}),
      ...(nonEmpty(input.batchId) ? { batchId: input.batchId } : {}),
      createdAt,
      attempt: 1,
      attempts: [],
      state: "queued",
      directionVersion: 1,
      updatedAt: createdAt,
      createdEmitted: false,
      started: false,
      runningPublished: false,
      terminalEmitted: false,
      ...(typeof input.requestCancel === "function" ? { requestCancel: input.requestCancel } : {}),
      lock: createMutex(),
    };
    entries.set(taskId, entry);
    return {
      taskId,
      origin: entry.origin,
      ownerSessionId: entry.ownerSessionId,
      skill: entry.skill,
      title: entry.title,
      createdAt,
      ...(entry.itemId === undefined ? {} : { itemId: entry.itemId }),
      ...(entry.batchId === undefined ? {} : { batchId: entry.batchId }),
    };
  }

  async function bindJob(taskId: string, jobId: string): Promise<BackgroundTaskSnapshot | undefined> {
    return await withEntry(taskId, entry => {
      if (nonEmpty(jobId) && entry.jobId === undefined) {
        entry.jobId = jobId;
        entry.submittedAt = now();
        entry.updatedAt = entry.submittedAt;
      }
      ensureCreatedEvents(entry);
      syncRunning(entry);
      if (entry.terminal !== undefined) emitTerminalEvents(entry);
      return snapshot(entry);
    });
  }

  async function bindAttempt(taskId: string, binding: BackgroundAttemptBinding): Promise<boolean> {
    const result = await withEntry(taskId, entry => {
      const attempt = Number.isInteger(binding.attempt) && binding.attempt >= 1 ? binding.attempt : entry.attempt;
      entry.attempt = attempt;
      if (nonEmpty(binding.dispatchId)) entry.dispatchId = binding.dispatchId;
      if (nonEmpty(binding.childSessionId)) entry.childSessionId = binding.childSessionId;
      if (nonEmpty(binding.runId)) entry.runId = binding.runId;
      // S3：历次 attempt 记录进有界 attempts[]（单值字段始终 = 当前/最新 attempt）。
      rememberAttempt(entry, {
        attempt,
        ...(nonEmpty(entry.dispatchId) ? { dispatchId: entry.dispatchId } : {}),
        ...(nonEmpty(entry.childSessionId) ? { childSessionId: entry.childSessionId } : {}),
        ...(nonEmpty(entry.runId) ? { runId: entry.runId } : {}),
      });
      entry.started = true;
      entry.updatedAt = now();
      if (entry.terminal === undefined) {
        ensureCreatedEvents(entry);
        syncRunning(entry);
      } else if (!entry.terminalEmitted) {
        emitTerminalEvents(entry);
      }
      return true;
    });
    return result === true;
  }

  async function settleTask(taskId: string, settlement: BackgroundTaskSettlement): Promise<boolean> {
    const entry = entries.get(taskId);
    if (entry === undefined) return false;
    return await entry.lock(() => {
      if (entry.terminal !== undefined) return false;
      if (!isBackgroundTerminalState(settlement.state)) return false;
      if (settlement.attempt !== undefined && Number.isInteger(settlement.attempt) && settlement.attempt >= 1) {
        entry.attempt = settlement.attempt;
      }
      if (nonEmpty(settlement.dispatchId)) entry.dispatchId = settlement.dispatchId;
      if (nonEmpty(settlement.childSessionId)) entry.childSessionId = settlement.childSessionId;
      if (nonEmpty(settlement.runId)) entry.runId = settlement.runId;
      if (!Number.isInteger(entry.attempt) || entry.attempt < 1) entry.attempt = 1;
      if (nonEmpty(entry.dispatchId)) {
        rememberAttempt(entry, {
          attempt: entry.attempt,
          dispatchId: entry.dispatchId,
          ...(nonEmpty(entry.childSessionId) ? { childSessionId: entry.childSessionId } : {}),
          ...(nonEmpty(entry.runId) ? { runId: entry.runId } : {}),
        });
      }
      // B2：绝不伪造 dispatchId（原 "bg-<taskId>-1" 已移除）。没有真实 dispatchId 的终态只保留
      // 终态查询记录；仅「已绑定 jobId 且未派发即被取消」由 emitTerminalEvents 发 cancelled 终态事件
      // （省略 dispatchId，以 taskId 关联 —— S7）。
      finalizeTerminal(entry, {
        state: settlement.state,
        ...(settlement.stopReason === undefined ? {} : { stopReason: settlement.stopReason }),
        ...(settlement.reason === undefined ? {} : { reason: settlement.reason }),
      });
      return true;
    });
  }

  function discardTask(taskId: string, _reason?: string): boolean {
    const entry = entries.get(taskId);
    if (entry === undefined || entry.terminal !== undefined) return false;
    entry.requestCancel = undefined;
    removeEntry(taskId);
    return true;
  }

  // ── 查询 ────────────────────────────────────────────────────────────────────

  function get(taskId: string): BackgroundTaskSnapshot | undefined {
    const entry = entries.get(taskId);
    return entry === undefined ? undefined : snapshot(entry);
  }

  function findByJobId(jobId: string): BackgroundTaskSnapshot | undefined {
    if (!nonEmpty(jobId)) return undefined;
    for (const entry of entries.values()) {
      if (entry.jobId === jobId) return snapshot(entry);
    }
    return undefined;
  }

  function list(filter: BackgroundTaskListFilter = {}): BackgroundTaskSnapshot[] {
    const out: BackgroundTaskSnapshot[] = [];
    for (const entry of entries.values()) {
      if (filter.ownerSessionId !== undefined && entry.ownerSessionId !== filter.ownerSessionId) continue;
      if (filter.jobId !== undefined && entry.jobId !== filter.jobId) continue;
      if (filter.childSessionId !== undefined && entry.childSessionId !== filter.childSessionId) continue;
      if (filter.batchId !== undefined && entry.batchId !== filter.batchId) continue;
      if (filter.itemId !== undefined && entry.itemId !== filter.itemId) continue;
      if (filter.origin !== undefined && entry.origin !== filter.origin) continue;
      if (filter.state !== undefined && entry.state !== filter.state) continue;
      if (filter.terminal !== undefined && (entry.terminal !== undefined) !== filter.terminal) continue;
      out.push(snapshot(entry));
    }
    return out;
  }

  // ── 控制 API ────────────────────────────────────────────────────────────────

  /**
   * S2：同一 task 的 steer 串行化 —— 等前一次 send 完成并结算后，下一次才进入受理阶段，
   * 因此总是基于最新 directionVersion 受理（并发 steer 不再产生 STALE_DIRECTION 丢失已送达消息）。
   */
  async function runSteerExclusive<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const tail = steerTails.get(taskId) ?? Promise.resolve();
    const run = tail.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    steerTails.set(taskId, settled);
    void settled.then(() => {
      if (steerTails.get(taskId) === settled) steerTails.delete(taskId);
    });
    return await run;
  }

  async function steer(input: BackgroundSteerInput): Promise<BackgroundControlResult> {
    const taskIdKey = typeof input?.taskId === "string" ? input.taskId : "";
    return await runSteerExclusive(taskIdKey, () => steerInner(input));
  }

  async function steerInner(input: BackgroundSteerInput): Promise<BackgroundControlResult> {
    const controlId = nextId("bgc", now());
    const action: BackgroundControlAction = "steer";
    const taskId = typeof input?.taskId === "string" ? input.taskId : "";
    const actor = typeof input?.actorSessionId === "string" ? input.actorSessionId : "";
    const entry = entries.get(taskId);
    if (entry === undefined) {
      return { ok: false, action, taskId, controlId, code: "NOT_FOUND", reason: "未找到后台任务：" + taskId };
    }
    type Phase =
      | { readonly kind: "done"; readonly result: BackgroundControlResult }
      | { readonly kind: "proceed"; readonly directionVersion: number; readonly target: string; readonly actor: string; readonly message: string };
    const phase = await entry.lock((): Phase => {
      if (entry.jobId === undefined) {
        return { kind: "done", result: { ok: false, action, taskId, controlId, code: "INVALID_STATE", reason: "任务尚未提交（无 jobId），无法 steer", state: entry.state } };
      }
      if (actor.length === 0) {
        return { kind: "done", result: { ok: false, action, taskId, controlId, code: "UNAUTHORIZED", reason: "缺少 actorSessionId", state: entry.state } };
      }
      /** 先 accepted 再 rejected（同一 controlId）。 */
      const deny = (
        code: BackgroundControlRejectCode,
        reason: string,
        extra: { capability?: NativeCapabilityId; fallback?: string } = {},
      ): Phase => {
        emitControl(entry, { controlId, action, stage: "accepted", actorSessionId: actor, directionVersion: entry.directionVersion });
        emitControl(entry, { controlId, action, stage: "rejected", actorSessionId: actor, code, message: reason, directionVersion: entry.directionVersion });
        return {
          kind: "done",
          result: {
            ok: false, action, taskId, controlId, code, reason, state: entry.state, directionVersion: entry.directionVersion,
            ...(extra.capability === undefined ? {} : { capability: extra.capability }),
            ...(extra.fallback === undefined ? {} : { fallback: extra.fallback }),
          },
        };
      };
      if (actor !== entry.ownerSessionId) return deny("UNAUTHORIZED", "控制指令只能由任务 owner 会话发出");
      if (entry.terminal !== undefined) return deny("TERMINAL", "任务已终态（" + entry.terminal + "），不回滚已结算结果");
      const denial = backgroundControlDenial(nativeReport(), "steer");
      if (denial !== undefined) return deny("CAPABILITY_UNAVAILABLE", denial.reason, { capability: denial.capability, fallback: denial.fallback });
      if (entry.state !== "running" || !nonEmpty(entry.childSessionId)) {
        return deny("INVALID_STATE", "任务当前状态为 " + entry.state + "，尚不能 steer（需要已绑定子代理会话的 running 任务）");
      }
      if (typeof input.message !== "string" || input.message.trim().length === 0) return deny("CONFLICT", "steer 需要非空 message");
      // accepted 先发（基线 directionVersion）：版本只在锁外投递成功后递增，失败不增、不回滚。
      emitControl(entry, { controlId, action, stage: "accepted", actorSessionId: actor, directionVersion: entry.directionVersion });
      return { kind: "proceed", directionVersion: entry.directionVersion, target: entry.childSessionId, actor, message: input.message };
    });
    if (phase.kind === "done") return phase.result;

    let sent = false;
    let sendError: unknown;
    let messageId: string | undefined;
    try {
      const returned = await dispatchSend(phase.actor, phase.target, phase.message, input.signal);
      sent = true;
      messageId = extractMessageId(returned);
    } catch (error) {
      sendError = error;
    }

    return await entry.lock((): BackgroundControlResult => {
      const reject = (
        code: BackgroundControlRejectCode,
        reason: string,
        extra: { capability?: NativeCapabilityId; fallback?: string; errorCode?: string } = {},
      ): BackgroundControlResult => {
        emitControl(entry, { controlId, action, stage: "rejected", actorSessionId: actor, code, message: reason, directionVersion: entry.directionVersion });
        return {
          ok: false, action, taskId, controlId, code, reason, state: entry.state, directionVersion: entry.directionVersion,
          ...(extra.capability === undefined ? {} : { capability: extra.capability }),
          ...(extra.fallback === undefined ? {} : { fallback: extra.fallback }),
          ...(extra.errorCode === undefined ? {} : { errorCode: extra.errorCode }),
        };
      };
      if (entry.terminal !== undefined) {
        // S2：消息已交给原生 sendMessage，无法撤回 —— 拒因必须写明「可能已送达，仅结果作废」。
        return reject("TERMINAL", "steer 结果返回前任务已终态（" + entry.terminal + "）；消息可能已送达子代理 inbox，仅结果作废（不回滚已结算终态）");
      }
      if (entry.directionVersion !== phase.directionVersion) {
        return reject("STALE_DIRECTION", "已有更新的 steer 方向受理（当前 directionVersion=" + entry.directionVersion + "）；消息可能已送达子代理 inbox，仅结果作废");
      }
      if (!sent) {
        const nativeCode =
          typeof (sendError as any)?.code === "string" && (sendError as any).code.length > 0 ? ((sendError as any).code as string) : undefined;
        const reason =
          "原生 subagents.sendMessage 调用失败：" + describeError(sendError) +
          (nativeCode === undefined ? "" : "（原生错误码 " + nativeCode + "）");
        // 透传原生错误码（UNAUTHORIZED 等属于控制拒绝码集合的）；其它原生码保留在 errorCode，拒绝码用 CONFLICT。
        const passthrough = nativeCode !== undefined && (BACKGROUND_CONTROL_REJECT_CODES as readonly string[]).includes(nativeCode)
          ? (nativeCode as BackgroundControlRejectCode)
          : undefined;
        const extra = { ...(nativeCode === undefined ? {} : { errorCode: nativeCode }) };
        if ((sendError as any)?.capabilityUnavailable === true) {
          return reject("CAPABILITY_UNAVAILABLE", reason, { capability: "subagents.sendMessage", ...extra });
        }
        return reject(passthrough ?? "CONFLICT", reason, extra);
      }
      // 投递成功才推进方向版本：此前版本保持基线，失败路径不会出现「版本已增但无 applied」。
      entry.directionVersion = phase.directionVersion + 1;
      entry.updatedAt = now();
      emitControl(entry, {
        controlId, action, stage: "applied", actorSessionId: actor, directionVersion: entry.directionVersion,
        ...(messageId === undefined ? {} : { message: "inbox messageId=" + clipText(messageId, 80) }),
      });
      return {
        ok: true, action, taskId, controlId, state: entry.state, directionVersion: entry.directionVersion,
        ...(messageId === undefined ? {} : { messageId }),
      };
    });
  }

  function mapJobStatusToTerminal(status: unknown): BackgroundTerminalState | undefined {
    if (typeof status !== "string") return undefined;
    const key = status.trim().toLowerCase();
    if (key === "completed" || key === "succeeded" || key === "success") return "completed";
    if (key === "failed" || key === "error") return "failed";
    if (key === "killed" || key === "cancelled" || key === "canceled") return "cancelled";
    if (key === "timeout" || key === "timedout" || key === "timed-out" || key === "timed_out") return "timeout";
    if (key === "aborted") return "aborted";
    return undefined;
  }

  type AlreadyFinishedTerminalResolution =
    | { readonly kind: "resolved"; readonly state: BackgroundTerminalState }
    | { readonly kind: "unknown"; readonly message: string; readonly errorCode?: string };

  /**
   * S1：already-finished 时按实际终态结算（结果里的 jobStatus 优先，其次宿主 jobs.get(jobId, actor)）。
   * 原生 jobs.get(id, caller?) 带 owner 围栏（job.owner.id !== caller → JOB_FOREIGN_SESSION），
   * 必须以 actor（任务 owner 会话）作 caller，否则 owned job 会被误判越权并吞成未知。
   * 拿不到可识别终态时返回 unknown（附实际错误与原生错误码），绝不把未知默认映射成 failed。
   */
  function resolveAlreadyFinishedTerminal(jobId: string, actor: string, hinted?: string): AlreadyFinishedTerminalResolution {
    const fromHint = mapJobStatusToTerminal(hinted);
    if (fromHint !== undefined) return { kind: "resolved", state: fromHint };
    let view: unknown;
    try {
      const jobsService: any = resolveService("jobs");
      if (typeof jobsService?.get !== "function") {
        return { kind: "unknown", message: "宿主 jobs.get 不可用，无法确认任务实际终态" };
      }
      view = jobsService.get(jobId, actor);
    } catch (error) {
      const rawCode = (error as any)?.code;
      const errorCode = typeof rawCode === "string" && rawCode.length > 0 ? rawCode : undefined;
      return {
        kind: "unknown",
        message: describeError(error),
        ...(errorCode === undefined ? {} : { errorCode }),
      };
    }
    let actual: unknown;
    if (typeof view === "string") {
      actual = view;
    } else if (view !== null && view !== undefined && typeof view === "object") {
      const record = view as Record<string, unknown>;
      actual = record.status ?? record.state;
      if (actual === undefined && record.outcome !== null && typeof record.outcome === "object") {
        actual = (record.outcome as Record<string, unknown>).status;
      }
    }
    const state = mapJobStatusToTerminal(actual);
    if (state === undefined) {
      return {
        kind: "unknown",
        message: "宿主 jobs.get 未返回可识别的终态（" + (actual === undefined ? "undefined" : String(actual)) + "）",
      };
    }
    return { kind: "resolved", state };
  }

  async function cancel(input: BackgroundCancelInput): Promise<BackgroundControlResult> {
    const controlId = nextId("bgc", now());
    const action: BackgroundControlAction = "cancel";
    const taskId = typeof input?.taskId === "string" ? input.taskId : "";
    const actor = typeof input?.actorSessionId === "string" ? input.actorSessionId : "";
    const reason = nonEmpty(input?.reason) ? input.reason : "control-cancel";
    const entry = entries.get(taskId);
    if (entry === undefined) {
      return { ok: false, action, taskId, controlId, code: "NOT_FOUND", reason: "未找到后台任务：" + taskId };
    }
    type Phase =
      | { readonly kind: "done"; readonly result: BackgroundControlResult }
      | {
          readonly kind: "proceed";
          readonly jobId: string;
          readonly handler?: BackgroundTaskCancelHandler;
          readonly directionVersion: number;
        };
    const phase = await entry.lock((): Phase => {
      if (entry.jobId === undefined) {
        return { kind: "done", result: { ok: false, action, taskId, controlId, code: "INVALID_STATE", reason: "任务尚未提交（无 jobId），无法取消", state: entry.state } };
      }
      if (actor.length === 0) {
        return { kind: "done", result: { ok: false, action, taskId, controlId, code: "UNAUTHORIZED", reason: "缺少 actorSessionId", state: entry.state } };
      }
      const deny = (
        code: BackgroundControlRejectCode,
        message: string,
        extra: { capability?: NativeCapabilityId; fallback?: string } = {},
      ): Phase => {
        emitControl(entry, { controlId, action, stage: "accepted", actorSessionId: actor, directionVersion: entry.directionVersion });
        emitControl(entry, { controlId, action, stage: "rejected", actorSessionId: actor, code, message, directionVersion: entry.directionVersion });
        return {
          kind: "done",
          result: {
            ok: false, action, taskId, controlId, code, reason: message, state: entry.state, directionVersion: entry.directionVersion,
            ...(extra.capability === undefined ? {} : { capability: extra.capability }),
            ...(extra.fallback === undefined ? {} : { fallback: extra.fallback }),
          },
        };
      };
      if (actor !== entry.ownerSessionId) return deny("UNAUTHORIZED", "控制指令只能由任务 owner 会话发出");
      if (entry.terminal !== undefined) return deny("TERMINAL", "任务已终态（" + entry.terminal + "），不回滚已结算结果");
      const handler = entry.requestCancel;
      const jobsService: any = resolveService("jobs");
      const canKill = typeof jobsService?.kill === "function";
      if (typeof handler !== "function" && !canKill) {
        const denial = backgroundControlDenial(nativeReport(), "cancel");
        return deny("CAPABILITY_UNAVAILABLE", denial?.reason ?? "取消不可用：提交方未提供取消执行器且宿主无 jobs.kill", {
          capability: denial?.capability ?? "jobs.kill",
          ...(denial?.fallback === undefined ? {} : { fallback: denial.fallback }),
        });
      }
      // S1：先在锁内进入 interrupting（仅 queued/running；paused / 已 interrupting 保持），
      // 外部取消（requestCancel / jobs.kill）在锁外执行，返回值被检查后才结算终态。
      emitControl(entry, { controlId, action, stage: "accepted", actorSessionId: actor, directionVersion: entry.directionVersion });
      // S7：无真实 dispatchId（bindAttempt 之前）时不得发 interrupting 状态事件（会被校验器丢弃）；
      // 直接走终态结算，由 emitTerminalEvents 发无 dispatchId 的 cancelled 终态事件（以 taskId/jobId 关联）。
      if ((entry.state === "queued" || entry.state === "running") && nonEmpty(entry.dispatchId)) {
        emitState(entry, { state: "interrupting", previous: entry.state, reason: "cancel-requested" });
        entry.state = "interrupting";
        entry.updatedAt = now();
      }
      return {
        kind: "proceed",
        jobId: entry.jobId,
        ...(typeof handler === "function" ? { handler } : {}),
        directionVersion: entry.directionVersion,
      };
    });
    if (phase.kind === "done") return phase.result;

    // 外部取消：锁外执行（不阻塞自然终态结算，也允许再次 cancel 或其它控制指令）。
    let dispatch: CancelDispatchOutcome;
    try {
      let returned: unknown;
      if (phase.handler !== undefined) {
        returned = phase.handler({ taskId, jobId: phase.jobId, reason, actorSessionId: actor });
      } else {
        const jobsService: any = resolveService("jobs");
        // 原生 jobs.kill(id, caller?) 带 owner 围栏（job.owner.id !== caller → JOB_FOREIGN_SESSION）：
        // 这里 actor 已通过 owner 校验，必须以它作 caller，否则原生必判越权。
        returned = jobsService.kill(phase.jobId, actor);
      }
      if (returned !== null && returned !== undefined && typeof (returned as any).then === "function") {
        returned = await returned;
      }
      dispatch = interpretCancelOutcome(returned);
    } catch (error) {
      dispatch = {
        kind: "failed",
        message: describeError(error),
        ...(typeof (error as any)?.code === "string" && (error as any).code.length > 0 ? { errorCode: (error as any).code as string } : {}),
      };
    }

    return await entry.lock((): BackgroundControlResult => {
      const reject = (
        code: BackgroundControlRejectCode,
        message: string,
        extra: { stillActive?: boolean; errorCode?: string } = {},
      ): BackgroundControlResult => {
        emitControl(entry, { controlId, action, stage: "rejected", actorSessionId: actor, code, message, directionVersion: entry.directionVersion });
        return {
          ok: false, action, taskId, controlId, code, reason: message, state: entry.state, directionVersion: entry.directionVersion,
          ...(extra.stillActive === undefined ? {} : { stillActive: extra.stillActive }),
          ...(extra.errorCode === undefined ? {} : { errorCode: extra.errorCode }),
        };
      };
      if (entry.terminal !== undefined) {
        // 外部取消期间任务已自然终态结算（first-wins）：不改写已结算终态。
        return reject("TERMINAL", "cancel 结果返回前任务已终态（" + entry.terminal + "），不回滚已结算结果");
      }
      if (dispatch.kind === "failed") {
        // S1：取消失败 → 不结算终态，保留 interrupting，记录 cancelFailed，允许再次 cancel。
        const at = now();
        const detail = clipText(dispatch.message ?? "取消执行器失败", 300);
        entry.cancelFailed = { controlId, message: detail, at, ...(dispatch.errorCode === undefined ? {} : { code: dispatch.errorCode }) };
        entry.updatedAt = at;
        return reject(
          "CONFLICT",
          "取消失败：" + detail + (dispatch.errorCode === undefined ? "" : "（原生错误码 " + dispatch.errorCode + "）") +
            "；任务可能仍在运行（当前状态 " + entry.state + "），可再次 cancel",
          { stillActive: true, ...(dispatch.errorCode === undefined ? {} : { errorCode: dispatch.errorCode }) },
        );
      }
      if (dispatch.kind === "already-finished") {
        // S1：job 已自然结束 → 按实际终态结算（绝不谎称 cancelled，也不把未知默认当 failed）。
        const resolution = resolveAlreadyFinishedTerminal(phase.jobId, actor, dispatch.jobStatus);
        if (resolution.kind === "resolved") {
          entry.cancelFailed = undefined;
          finalizeTerminal(entry, { state: resolution.state, reason: "cancel: job already finished（" + resolution.state + "）" });
          return reject("CONFLICT", "取消失败：job 已结束（already-finished），已按实际终态 " + resolution.state + " 结算，未取消");
        }
        // 拿不到实际终态：按实际错误保守处理——不结算终态，记 cancelFailed，保留 interrupting，
        // 等待自然结算或再次 cancel；绝不把未知映射成 failed。
        const at = now();
        const detail = clipText(resolution.message.length > 0 ? resolution.message : "无法确认任务实际终态", 300);
        entry.cancelFailed = { controlId, message: detail, at, ...(resolution.errorCode === undefined ? {} : { code: resolution.errorCode }) };
        entry.updatedAt = at;
        return reject(
          "CONFLICT",
          "取消失败：job 已结束（already-finished），但无法确认实际终态：" + detail +
            (resolution.errorCode === undefined ? "" : "（原生错误码 " + resolution.errorCode + "）") +
            "；未结算终态（当前状态 " + entry.state + "），不把未知当作 failed，可再次 cancel 或等待自然结算",
          { stillActive: true, ...(resolution.errorCode === undefined ? {} : { errorCode: resolution.errorCode }) },
        );
      }
      // 取消请求已发出：结算 cancelled（first-wins）。
      entry.cancelFailed = undefined;
      // S3：成功取消的 applied 必须先于它触发的终态 state(cancelled) 发出：
      // 消费方按 accepted → applied → terminal 读事件；先发 terminal 会把迟到的 applied 当越序。
      emitControl(entry, { controlId, action, stage: "applied", actorSessionId: actor, directionVersion: entry.directionVersion });
      finalizeTerminal(entry, { state: "cancelled", reason, stopReason: "control-cancel" });
      return { ok: true, action, taskId, controlId, state: entry.state, directionVersion: entry.directionVersion };
    });
  }

  async function runPauseResume(action: "pause" | "resume", input: BackgroundPauseResumeInput): Promise<BackgroundControlResult> {
    const controlId = nextId("bgc", now());
    const taskId = typeof input?.taskId === "string" ? input.taskId : "";
    const actor = typeof input?.actorSessionId === "string" ? input.actorSessionId : "";
    const entry = entries.get(taskId);
    if (entry === undefined) {
      return { ok: false, action, taskId, controlId, code: "NOT_FOUND", reason: "未找到后台任务：" + taskId };
    }
    type Phase =
      | { readonly kind: "done"; readonly result: BackgroundControlResult }
      | {
          readonly kind: "proceed";
          readonly info: BackgroundPauseResumeInfo;
          readonly adapter: (info: BackgroundPauseResumeInfo) => void | Promise<void>;
          readonly directionVersion: number;
        };
    const phase = await entry.lock((): Phase => {
      if (entry.jobId === undefined) {
        return { kind: "done", result: { ok: false, action, taskId, controlId, code: "INVALID_STATE", reason: "任务尚未提交（无 jobId），无法 " + action, state: entry.state } };
      }
      if (actor.length === 0) {
        return { kind: "done", result: { ok: false, action, taskId, controlId, code: "UNAUTHORIZED", reason: "缺少 actorSessionId", state: entry.state } };
      }
      const deny = (
        code: BackgroundControlRejectCode,
        reason: string,
        extra: { capability?: NativeCapabilityId; fallback?: string } = {},
      ): Phase => {
        emitControl(entry, { controlId, action, stage: "accepted", actorSessionId: actor, directionVersion: entry.directionVersion });
        emitControl(entry, { controlId, action, stage: "rejected", actorSessionId: actor, code, message: reason, directionVersion: entry.directionVersion });
        return {
          kind: "done",
          result: {
            ok: false, action, taskId, controlId, code, reason, state: entry.state, directionVersion: entry.directionVersion,
            ...(extra.capability === undefined ? {} : { capability: extra.capability }),
            ...(extra.fallback === undefined ? {} : { fallback: extra.fallback }),
          },
        };
      };
      if (actor !== entry.ownerSessionId) return deny("UNAUTHORIZED", "控制指令只能由任务 owner 会话发出");
      if (entry.terminal !== undefined) return deny("TERMINAL", "任务已终态（" + entry.terminal + "），不回滚已结算结果");
      // ① 原生能力门控：rc.4 上 pause/resume 恒被拒（主因 subagents.pauseResume 缺失）。
      const denial = backgroundControlDenial(nativeReport(), action);
      if (denial !== undefined) return deny("CAPABILITY_UNAVAILABLE", denial.reason, { capability: denial.capability, fallback: denial.fallback });
      // ② 即使门控放行，未接入真实执行器也必须明确拒绝（绝不以 interrupt / sendMessage 冒充）。
      const adapter = options.hostAdapters?.[action];
      if (typeof adapter !== "function") {
        return deny(
          "CAPABILITY_UNAVAILABLE",
          "原生能力门控未拒绝，但本适配器未接入 " + action + " 执行器（不得以 interrupt / sendMessage 冒充暂停或恢复）",
          { capability: "subagents.pauseResume" },
        );
      }
      const wanted: BackgroundTaskState = action === "pause" ? "running" : "paused";
      if (entry.state !== wanted) {
        return deny("INVALID_STATE", "任务当前状态为 " + entry.state + "，" + action + " 需要状态 " + wanted);
      }
      emitControl(entry, { controlId, action, stage: "accepted", actorSessionId: actor, directionVersion: entry.directionVersion });
      if (action === "pause") {
        emitState(entry, { state: "interrupting", previous: "running", reason: "pause-requested" });
        entry.state = "interrupting";
      }
      const info: BackgroundPauseResumeInfo = {
        taskId, jobId: entry.jobId, ownerSessionId: entry.ownerSessionId, actorSessionId: actor, attempt: entry.attempt,
        ...(nonEmpty(entry.dispatchId) ? { dispatchId: entry.dispatchId } : {}),
        ...(nonEmpty(entry.childSessionId) ? { childSessionId: entry.childSessionId } : {}),
      };
      return { kind: "proceed", info, adapter, directionVersion: entry.directionVersion };
    });
    if (phase.kind === "done") return phase.result;

    let adapterOk = false;
    let adapterError: unknown;
    try {
      await phase.adapter(phase.info);
      adapterOk = true;
    } catch (error) {
      adapterError = error;
    }

    return await entry.lock((): BackgroundControlResult => {
      const reject = (code: BackgroundControlRejectCode, reason: string): BackgroundControlResult => {
        emitControl(entry, { controlId, action, stage: "rejected", actorSessionId: actor, code, message: reason, directionVersion: entry.directionVersion });
        return { ok: false, action, taskId, controlId, code, reason, state: entry.state, directionVersion: entry.directionVersion };
      };
      if (entry.terminal !== undefined) return reject("TERMINAL", action + " 结果返回前任务已终态（" + entry.terminal + "）");
      if (entry.directionVersion !== phase.directionVersion) return reject("STALE_DIRECTION", "方向已变化（directionVersion=" + entry.directionVersion + "）");
      if (!adapterOk) {
        if (action === "pause" && entry.state === "interrupting") {
          emitState(entry, { state: "running", previous: "interrupting", reason: "pause-failed" });
          entry.state = "running";
          entry.updatedAt = now();
        }
        return reject("CONFLICT", "原生 " + action + " 执行器失败：" + describeError(adapterError));
      }
      if (action === "pause") {
        if (entry.state !== "interrupting") return reject("INVALID_STATE", "pause 完成时任务状态已变化：" + entry.state);
        emitState(entry, { state: "paused", previous: "interrupting", reason: "paused" });
        entry.state = "paused";
      } else {
        if (entry.state !== "paused") return reject("INVALID_STATE", "resume 完成时任务状态已变化：" + entry.state);
        emitState(entry, { state: "running", previous: "paused", reason: "resumed" });
        entry.state = "running";
      }
      entry.updatedAt = now();
      emitControl(entry, { controlId, action, stage: "applied", actorSessionId: actor, directionVersion: entry.directionVersion });
      return { ok: true, action, taskId, controlId, state: entry.state, directionVersion: entry.directionVersion };
    });
  }

  async function pause(input: BackgroundPauseResumeInput): Promise<BackgroundControlResult> {
    return await runPauseResume("pause", input);
  }

  async function resume(input: BackgroundPauseResumeInput): Promise<BackgroundControlResult> {
    return await runPauseResume("resume", input);
  }

  async function runBatchExclusive<T>(batchId: string, fn: () => Promise<T>): Promise<T> {
    const tail = batchTails.get(batchId) ?? Promise.resolve();
    const run = tail.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    batchTails.set(batchId, settled);
    void settled.then(() => {
      if (batchTails.get(batchId) === settled) batchTails.delete(batchId);
    });
    return await run;
  }

  async function cancelBatch(input: BackgroundCancelBatchInput): Promise<BackgroundControlResult[]> {
    const batchId = typeof input?.batchId === "string" ? input.batchId : "";
    // N3：空 batchId / 命中不到任何活跃成员时直接返回 []，**有意不发**任何控制事件（无 accepted / rejected / state）；
    // 服务层静默可接受——delegate_control 侧已用 active.length === 0 → TERMINAL 补成明确的单条拒绝。
    if (batchId.length === 0) return [];
    const actor = typeof input?.actorSessionId === "string" ? input.actorSessionId : "";
    return await runBatchExclusive(batchId, async () => {
      const inBatch = [...entries.values()].filter(
        entry =>
          entry.batchId === batchId &&
          entry.terminal === undefined &&
          (input.itemId === undefined || entry.itemId === input.itemId),
      );
      // S5：owner 预检 —— 非 owner（或空 actor）不得触发逐项取消：返回单条 UNAUTHORIZED，
      // 不发布任何 accepted/state/rejected 事件，也不调用任何 requestCancel。
      if (inBatch.length > 0 && (actor.length === 0 || inBatch.some((entry) => entry.ownerSessionId !== actor))) {
        return [
          {
            ok: false,
            action: "cancel",
            taskId: "",
            controlId: nextId("bgc", now()),
            code: "UNAUTHORIZED",
            reason: "控制指令只能由任务 owner 会话发出：非 owner 不得取消该批次",
          },
        ];
      }
      const targets = inBatch;
      const results: BackgroundControlResult[] = [];
      for (const target of targets) {
        results.push(
          await cancel({
            taskId: target.taskId,
            actorSessionId: input.actorSessionId,
            ...(input.reason === undefined ? {} : { reason: input.reason }),
          }),
        );
      }
      return results;
    });
  }

  /**
   * S5：仅供宿主在会话关闭 / owner 释放时调用，**不暴露给模型工具面**（delegate_control 不得调用）。
   * 取消该 owner 的全部在途任务并丢弃未提交草稿；`purgeTerminal:true` 时同时清除其终态查询记录
   * （并同步清掉全表终态序中的对应 id，N1）。
   */
  async function releaseSession(ownerSessionId: string, releaseOptions: BackgroundReleaseSessionOptions = {}): Promise<BackgroundControlResult[]> {
    const owner = typeof ownerSessionId === "string" ? ownerSessionId : "";
    if (owner.length === 0) return [];
    const reason = nonEmpty(releaseOptions.reason) ? releaseOptions.reason : "owner-released";
    const results: BackgroundControlResult[] = [];
    const targets = [...entries.values()].filter(entry => entry.ownerSessionId === owner);
    for (const target of targets) {
      if (target.terminal !== undefined) continue;
      if (target.jobId === undefined) {
        discardTask(target.taskId, reason);
        continue;
      }
      results.push(await cancel({ taskId: target.taskId, actorSessionId: owner, reason }));
    }
    if (releaseOptions.purgeTerminal === true) {
      for (const entry of [...entries.values()]) {
        if (entry.ownerSessionId === owner && entry.terminal !== undefined) {
          entries.delete(entry.taskId);
          terminalOrder.delete(entry.taskId);
        }
      }
      ownerTerminal.delete(owner);
    }
    return results;
  }

  function controlGate(): BackgroundControlGate {
    return nativeReport().background;
  }

  function on(listener: BackgroundEventListener): () => void {
    if (typeof listener !== "function") return () => undefined;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function stats(): { readonly active: number; readonly terminal: number; readonly listeners: number } {
    let active = 0;
    let terminal = 0;
    for (const entry of entries.values()) {
      if (entry.terminal === undefined) active += 1;
      else terminal += 1;
    }
    return { active, terminal, listeners: listeners.size };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const entry of entries.values()) {
      const handler = entry.requestCancel;
      if (entry.terminal === undefined && handler !== undefined && nonEmpty(entry.jobId)) {
        try {
          const maybe = handler({ taskId: entry.taskId, jobId: entry.jobId, reason: "registry-disposed", actorSessionId: entry.ownerSessionId });
          if (maybe !== null && maybe !== undefined && typeof (maybe as any).then === "function") {
            void Promise.resolve(maybe).catch(() => undefined);
          }
        } catch {
          /* 清理阶段不再抛错 */
        }
      }
      entry.requestCancel = undefined;
    }
    entries.clear();
    listeners.clear();
    ownerTerminal.clear();
    terminalOrder.clear();
    batchTails.clear();
    steerTails.clear();
  }

  return Object.freeze({
    version: COHUB_BACKGROUND_TASKS_VERSION,
    prepareTask,
    bindJob,
    bindAttempt,
    settleTask,
    discardTask,
    get,
    findByJobId,
    list,
    steer,
    cancel,
    pause,
    resume,
    cancelBatch,
    releaseSession,
    nativeReport,
    controlGate,
    on,
    stats,
    dispose,
  });
}
