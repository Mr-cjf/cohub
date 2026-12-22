/**
 * background-tasks.ts — cohub 后台任务控制表（批 2）。
 *
 * 定位：独立于 office / observer 的「后台任务真值表」。所有后台 delegate / delegate_batch
 * 在提交（jobs.start）前先生成 taskId，并把 ownerSessionId → jobId → itemId / attempt /
 * dispatchId / childSessionId / runId 的绑定写进这里；子代理绑定回调补齐 job → child 映射。
 *
 * 约束（与 native-capabilities.ts 的 cohub.background/1 冻结契约一致）：
 *   - 事件只经 `validateBackgroundEvent` 校验后才发布；非法事件直接丢弃并 warn。
 *   - 同一 task 的控制操作与终态结算全部走 entry 互斥队列（串行化）。
 *   - 终态 first-wins：取消与自然完成竞态只结算一次；之后到达的指令一律 TERMINAL。
 *   - 新方向（steer）受理时 directionVersion 递增；旧方向的结果到达时返回 STALE_DIRECTION。
 *   - 成员取消只调用该成员的 requestCancel（job kill + abort），绝不触碰同批其它成员。
 *   - pause / resume 先经 `backgroundControlDenial(report, action)`：rc.4 上恒返回带
 *     CAPABILITY_UNAVAILABLE 的拒绝结果；即使门控放行，没有接入 hostAdapters 仍明确拒绝，
 *     绝不以 interrupt 冒充暂停。
 *   - 清理：终态结算后立即释放 requestCancel 等重闭包；每个 owner 保留有界的终态查询记录；
 *     `releaseSession()` 供会话关闭时取消并释放该会话的全部在途任务；`dispose()` 清空全部。
 *
 * 本文件不依赖 lifecycle.ts / route-receipt.ts / background-notice.ts；批 3/5 可通过
 * `ctx.get(COHUB_BACKGROUND_TASKS_SERVICE)` 拿到服务，并用 `on()` 订阅事件。
 */
import {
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

// ─────────────────────────────────────────────────────────────────────────────
// 一、后台判定（delegate 与 delegate_batch 共用）
// ─────────────────────────────────────────────────────────────────────────────

export interface DelegateBackgroundPolicy {
  readonly enabled?: boolean;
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

export type BackgroundTaskCancelHandler = (info: {
  readonly taskId: string;
  readonly jobId: string;
  readonly reason: string;
  readonly actorSessionId: string;
}) => void | Promise<void>;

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

export interface BackgroundTaskSnapshot {
  readonly taskId: string;
  readonly origin: BackgroundTaskOrigin;
  readonly ownerSessionId: string;
  readonly parentSessionId: string;
  readonly skill: string;
  readonly title: string;
  readonly state: BackgroundTaskState;
  readonly attempt: number;
  readonly directionVersion: number;
  readonly terminal: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly rootSessionId?: string;
  readonly itemId?: string;
  readonly batchId?: string;
  readonly jobId?: string;
  readonly dispatchId?: string;
  readonly childSessionId?: string;
  readonly runId?: string;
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
  readonly reason?: string;
  readonly capability?: NativeCapabilityId;
  readonly fallback?: string;
  readonly state?: BackgroundTaskState;
  readonly directionVersion?: number;
  readonly messageId?: string;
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
    readonly targetSessionId: string;
    readonly message: string;
    readonly signal?: AbortSignal;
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
  const ownerTerminal = new Map<string, string[]>();
  const terminalOrder: string[] = [];
  const batchTails = new Map<string, Promise<void>>();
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
    const frozen = validation.event;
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
      attempt: Number.isInteger(entry.attempt) && entry.attempt >= 1 ? entry.attempt : 1,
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
    const theDispatchId = fields.dispatchId ?? entry.dispatchId ?? "";
    const event: BackgroundStateEvent = {
      ...baseOf(entry, BACKGROUND_EVENT_STATE),
      type: BACKGROUND_EVENT_STATE,
      state: fields.state,
      ...(fields.previous === undefined || fields.previous === fields.state ? {} : { previous: fields.previous }),
      attempt: Number.isInteger(theAttempt) && theAttempt >= 1 ? theAttempt : 1,
      dispatchId: theDispatchId,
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
      // 没有 jobId / dispatchId 时无法构造合法事件：只保留终态查询记录
      entry.terminalEmitted = false;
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
    // 每 owner 上限
    for (const [owner, order] of [...ownerTerminal.entries()]) {
      while (order.length > maxTerminalPerOwner) {
        const oldest = order.shift();
        if (oldest === undefined) break;
        const entry = entries.get(oldest);
        if (entry !== undefined && entry.terminal !== undefined) removeEntry(oldest);
      }
      if (order.length === 0) ownerTerminal.delete(owner);
    }
    // 全表上限
    while (terminalOrder.length > maxTerminalTotal) {
      const oldest = terminalOrder.shift();
      if (oldest === undefined) break;
      const entry = entries.get(oldest);
      if (entry !== undefined && entry.terminal !== undefined) removeEntry(oldest);
    }
  }

  function rememberTerminal(entry: Entry): void {
    let order = ownerTerminal.get(entry.ownerSessionId);
    if (order === undefined) {
      order = [];
      ownerTerminal.set(entry.ownerSessionId, order);
    }
    if (!order.includes(entry.taskId)) order.push(entry.taskId);
    if (!terminalOrder.includes(entry.taskId)) terminalOrder.push(entry.taskId);
    pruneTerminal();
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

  async function dispatchSend(sender: string, target: string, message: string, signal?: AbortSignal): Promise<unknown> {
    if (typeof options.sendMessage === "function") {
      return await options.sendMessage({ sender, targetSessionId: target, message, ...(signal === undefined ? {} : { signal }) });
    }
    const subagents: any = resolveService("subagents");
    const send = subagents?.sendMessage;
    if (typeof send !== "function") {
      const error: any = new Error("原生 subagents.sendMessage 不可用（宿主未提供该方法）");
      error.capabilityUnavailable = true;
      throw error;
    }
    return await send.call(subagents, sender, target, message, signal === undefined ? {} : { signal });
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
      if (!nonEmpty(entry.dispatchId)) {
        // 从未派发绑定（提交后立刻失败）：给一个任务级 dispatchId，保证事件仍符合冻结契约。
        entry.dispatchId = "bg-" + entry.taskId + "-1";
      }
      if (!Number.isInteger(entry.attempt) || entry.attempt < 1) entry.attempt = 1;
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

  async function steer(input: BackgroundSteerInput): Promise<BackgroundControlResult> {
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
      // 新方向受理：directionVersion 递增（旧方向随后返回的结果一律 STALE_DIRECTION）。
      entry.directionVersion += 1;
      entry.updatedAt = now();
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
        extra: { capability?: NativeCapabilityId; fallback?: string } = {},
      ): BackgroundControlResult => {
        emitControl(entry, { controlId, action, stage: "rejected", actorSessionId: actor, code, message: reason, directionVersion: entry.directionVersion });
        return {
          ok: false, action, taskId, controlId, code, reason, state: entry.state, directionVersion: entry.directionVersion,
          ...(extra.capability === undefined ? {} : { capability: extra.capability }),
          ...(extra.fallback === undefined ? {} : { fallback: extra.fallback }),
        };
      };
      if (entry.terminal !== undefined) {
        return reject("TERMINAL", "steer 结果返回前任务已终态（" + entry.terminal + "），指令未生效");
      }
      if (entry.directionVersion !== phase.directionVersion) {
        return reject("STALE_DIRECTION", "已有更新的 steer 方向受理（当前 directionVersion=" + entry.directionVersion + "），旧方向结果作废");
      }
      if (!sent) {
        const reason = "原生 subagents.sendMessage 调用失败：" + describeError(sendError);
        if ((sendError as any)?.capabilityUnavailable === true) {
          return reject("CAPABILITY_UNAVAILABLE", reason, { capability: "subagents.sendMessage" });
        }
        return reject("CONFLICT", reason);
      }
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
    interface CancelOutcome {
      readonly result: BackgroundControlResult;
      readonly handler?: BackgroundTaskCancelHandler;
      readonly handlerJobId?: string;
      readonly handlerReason?: string;
    }
    const outcome = await entry.lock((): CancelOutcome => {
      if (entry.jobId === undefined) {
        return { result: { ok: false, action, taskId, controlId, code: "INVALID_STATE", reason: "任务尚未提交（无 jobId），无法取消", state: entry.state } };
      }
      if (actor.length === 0) {
        return { result: { ok: false, action, taskId, controlId, code: "UNAUTHORIZED", reason: "缺少 actorSessionId", state: entry.state } };
      }
      const deny = (
        code: BackgroundControlRejectCode,
        message: string,
        extra: { capability?: NativeCapabilityId; fallback?: string } = {},
      ): CancelOutcome => {
        emitControl(entry, { controlId, action, stage: "accepted", actorSessionId: actor, directionVersion: entry.directionVersion });
        emitControl(entry, { controlId, action, stage: "rejected", actorSessionId: actor, code, message, directionVersion: entry.directionVersion });
        return {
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
      // accepted → 状态 interrupting（仅 running/queued 需要）→ 终态 cancelled → applied，全在同一把锁内完成：
      // 结算先于外部副作用，任何随后到达的自然完成结算都会被 first-wins 挡掉。
      emitControl(entry, { controlId, action, stage: "accepted", actorSessionId: actor, directionVersion: entry.directionVersion });
      if (entry.state === "queued" || entry.state === "running") {
        emitState(entry, { state: "interrupting", previous: entry.state, reason: "cancel-requested" });
        entry.state = "interrupting";
      }
      finalizeTerminal(entry, { state: "cancelled", reason, stopReason: "control-cancel" });
      emitControl(entry, { controlId, action, stage: "applied", actorSessionId: actor, directionVersion: entry.directionVersion });
      return {
        result: { ok: true, action, taskId, controlId, state: entry.state, directionVersion: entry.directionVersion },
        ...(typeof handler === "function" ? { handler, handlerJobId: entry.jobId, handlerReason: reason } : {}),
      };
    });
    if (outcome.handler !== undefined && outcome.handlerJobId !== undefined) {
      const handler = outcome.handler;
      const jobId = outcome.handlerJobId;
      try {
        const maybe = handler({ taskId, jobId, reason: outcome.handlerReason ?? reason, actorSessionId: actor });
        if (maybe !== null && maybe !== undefined && typeof (maybe as any).then === "function") {
          void Promise.resolve(maybe).catch((error: unknown) => {
            warn("[cohub background-tasks] requestCancel 异步失败（任务已按取消结算）：" + describeError(error));
          });
        }
      } catch (error) {
        warn("[cohub background-tasks] requestCancel 抛错（任务已按取消结算）：" + describeError(error));
      }
    } else if (outcome.result.ok) {
      // 未注入提交方执行器时的兜底：直接调用原生 jobs.kill(jobId)。
      const jobsService: any = resolveService("jobs");
      try {
        const maybe = jobsService.kill(outcome.handlerJobId ?? entry.jobId);
        if (maybe !== null && maybe !== undefined && typeof maybe.then === "function") {
          void Promise.resolve(maybe).catch((error: unknown) => {
            warn("[cohub background-tasks] jobs.kill 异步失败（任务已按取消结算）：" + describeError(error));
          });
        }
      } catch (error) {
        warn("[cohub background-tasks] jobs.kill 抛错（任务已按取消结算）：" + describeError(error));
      }
    }
    return outcome.result;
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
    if (batchId.length === 0) return [];
    return await runBatchExclusive(batchId, async () => {
      const targets = [...entries.values()].filter(
        entry =>
          entry.batchId === batchId &&
          entry.terminal === undefined &&
          (input.itemId === undefined || entry.itemId === input.itemId),
      );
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
        if (entry.ownerSessionId === owner && entry.terminal !== undefined) entries.delete(entry.taskId);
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
    terminalOrder.length = 0;
    batchTails.clear();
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
