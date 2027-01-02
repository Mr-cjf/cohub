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
import { createAgentPreStepHook, createBackgroundPauseGate } from "./background-pause.ts";
import type {
  BackgroundPauseGate,
  BackgroundPauseRequest,
  BackgroundPauseTarget,
  BackgroundPreStepHook,
  BackgroundStepOutcome,
  BackgroundStepPauseOptions,
} from "./background-pause.ts";

export { createAgentPreStepHook, createBackgroundPauseGate, pauseTargetFromInfo } from "./background-pause.ts";
export type {
  BackgroundPauseGate,
  BackgroundPauseGateOptions,
  BackgroundPauseRequest,
  BackgroundPauseTarget,
  BackgroundPreStepHook,
  BackgroundPreStepNext,
  BackgroundPreStepPayload,
  BackgroundStepOutcome,
  BackgroundStepPauseOptions,
  BackgroundStepScope,
} from "./background-pause.ts";
import { readBackgroundResult } from "./background-result.ts";
import type { BackgroundResultRef, BackgroundResultSlice } from "./background-result.ts";
// 固定交付文件元信息（结构化字段，进任务记录与快照；不参与任何文本预算）。
import type { DeliverableInfo } from "./deliverable.ts";
// 超时挂起后的主代理裁决通道（第 1–2 步）：只值导入服务名常量与纯校验函数；
// background-handoff.ts 不反向值导入本文件（background-pause 只 type 导入本文件），无循环依赖。
import {
  COHUB_BACKGROUND_HANDOFF_SERVICE,
  detachSuspendedRunRelease,
  hasSuspendedRunRelease,
  normalizeHandoffVerdict,
  releaseSuspendedRun,
} from "./background-handoff.ts";
import type { BackgroundHandoffHub, HandoffVerdict } from "./background-handoff.ts";
import { DEFAULT_HANDOFF_REUSE_TTL_MS } from "./shared/constants.ts";

export const COHUB_BACKGROUND_TASKS_SERVICE = "cohubBackgroundTasks" as const;
export const COHUB_BACKGROUND_TASKS_VERSION = 1 as const;
/** 主代理裁决（带 handoffId + verdict 的 steer 分流）：continue / redirect / guide / stop。 */
export type BackgroundSteerVerdict = HandoffVerdict;

/** 步骤边界暂停的 pending 默认等待上限（毫秒）：超过仍未真正阻塞则自动撤销并回到 running。 */
export const DEFAULT_STEP_PAUSE_TIMEOUT_MS = 60_000;

/** 每个 owner 会话默认保留的终态查询记录条数（超出后淘汰最旧的）。 */
export const DEFAULT_MAX_TERMINAL_PER_OWNER = 50;
/** 全表默认保留的终态记录总条数上限。 */
export const DEFAULT_MAX_TERMINAL_TOTAL = 500;
/** 每个任务保留的历次 attempt 绑定记录上限（有界；保留首条 + 最近若干条）。 */
export const MAX_ATTEMPT_RECORDS = 16;

// ─────────────────────────────────────────────────────────────────────────────
// 一、后台判定（delegate 与 delegate_batch 共用）
// ─────────────────────────────────────────────────────────────────────────────

export type BackgroundDecisionSource = "explicit" | "default";

export type BackgroundDecisionReason =
  | "explicit-true"
  | "explicit-false"
  | "default-background";

export interface BackgroundModeDecision {
  readonly background: boolean;
  readonly source: BackgroundDecisionSource;
  readonly reason: BackgroundDecisionReason;
}

export interface BackgroundModeInput {
  /** 工具调用的显式 background 参数：true=强制后台；false=强制前台内联；undefined/null=默认后台。 */
  readonly explicit?: boolean | null;
}

/**
 * 统一后台判定（0.17.0 起固定默认后台，无配置开关、不再按角色/defaultFor 判定）：
 *   1. explicit === false → 前台内联等待结果；
 *   2. explicit === true 或 缺省 → 后台提交（每个任务各自注册独立 job，立即返回 jobId）。
 * 不再读取任何配置键（原 delegateBackground.enabled / defaultFor 已移除）。
 */
export function decideBackgroundMode(input: BackgroundModeInput): BackgroundModeDecision {
  if (input?.explicit === false) return Object.freeze({ background: false, source: "explicit", reason: "explicit-false" });
  if (input?.explicit === true) return Object.freeze({ background: true, source: "explicit", reason: "explicit-true" });
  return Object.freeze({ background: true, source: "default", reason: "default-background" });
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

/**
 * 完整原文引用的结算凭据（提交方内部交接用，绝不进入快照 / 事件 / 普通结果）。
 * 仅当 taskId / attempt / dispatchId 与该任务当前绑定完全一致、且首次终态为 completed 时，
 * 才把 ref 原子写入私有 Entry；取消 / 失败 / 重试 / 迟到一律丢弃。
 */
export interface BackgroundFullResultClaim {
  readonly taskId: string;
  readonly attempt: number;
  readonly dispatchId: string;
  readonly ref: BackgroundResultRef;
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
  /** 可选：最终原文的私有引用凭据；仅由提交方在首次 completed 结算时附带，不参与快照/事件。 */
  readonly fullResult?: BackgroundFullResultClaim;
  /** 可选：固定交付文件元信息（path / bytes / exists，写失败也带 exists:false）；随终态持久化。 */
  readonly deliverable?: DeliverableInfo;
}

/** 最近一次 cancel 失败（抛错 / 异步 reject / 返回 ok:false）的记录。 */
export interface BackgroundCancelFailure {
  readonly controlId: string;
  readonly message: string;
  readonly at: number;
  /** 取消执行器抛错时的原始原生错误码（如 JOB_FOREIGN_SESSION）；供诊断与重试判断，不改变拒绝码集合。 */
  readonly code?: string;
}

/**
 * stop 裁决后的「可复用窗口（parked）」只读视图（S1）：只进任务快照，**不是** background/* 事件字段。
 *
 * 语义：超时裁决 stop 确认停止后，旧子代理的现场（Activation / inbox）不再立即 dispose，而是保留一个
 * 可配置 TTL（schedule.handoffReuseTtlMs，默认 10 分钟）的可复用窗口；窗口内可经内部
 * `resumeParkedRun` 向原 childSessionId 投递新指令（不新建子代理会话、不产生新 result）。
 *   - available: 窗口当前是否仍可复用（到期 / 被释放 / 被 supersede 后为 false）；
 *   - releasedReason: available=false 的原因（ttl-expired / superseded / entry-removed / session-released / disposed / resume-failed?）；
 *   - consumedAt: 最近一次 resume 投递成功的时刻（只投递指令，不改写已结算结果）。
 */
export interface BackgroundReusableView {
  readonly available: boolean;
  readonly childSessionId?: string;
  /** 对应交接号（park 来源；便于与 hub 台账对账）。 */
  readonly handoffId?: string;
  readonly parkedAt: number;
  readonly expiresAt: number;
  readonly consumedAt?: number;
  readonly releasedReason?: string;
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
  /** stop 裁决后的可复用窗口（只读视图；从未 park 时省略）。 */
  readonly reusable?: BackgroundReusableView;
  /** 固定交付文件元信息（path / bytes / exists / stopReason / degraded / error）；未结算时省略。 */
  readonly deliverable?: DeliverableInfo;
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
  /** 仅步骤边界 pause：true 表示暂停请求已登记待步骤边界阻塞（任务此刻为 interrupting，尚未 paused）。 */
  readonly pending?: boolean;
  /** 仅带裁决的 steer：关联的交接号。 */
  readonly handoffId?: string;
  /** 仅带裁决的 steer：主代理裁决（continue / redirect / guide / stop）。 */
  readonly verdict?: BackgroundSteerVerdict;
  /** 仅带裁决的 steer（guide / redirect）：裁决文本（已脱敏、有界）。 */
  readonly verdictText?: string;
  /** 仅带裁决的 steer：裁决认领状态（claimed = 首合法裁决生效；replayed = 同内容重放回原回执）。 */
  readonly verdictStatus?: "claimed" | "replayed";
  /** 仅带裁决的 steer：任务侧挂起阶段镜像（resuming / closing / closed）。 */
  readonly handoffStage?: "resuming" | "closing" | "closed";
}

export interface BackgroundSteerInput {
  readonly taskId: string;
  readonly actorSessionId: string;
  readonly message: string;
  readonly signal?: AbortSignal;
  /**
   * 仅「超时挂起后主代理裁决」使用：与 verdict / verdictText 任一出现即进入裁决分流；
   * 三字段全缺省 = 普通 steer，旧路径（含终态语义 TERMINAL）完全不变。走现有 steer 动作与既有拒绝码。
   */
  readonly handoffId?: string;
  readonly verdict?: BackgroundSteerVerdict;
  /** guide / redirect 必填非空；continue / stop 必须省略。 */
  readonly verdictText?: string;
}

/** 超时挂起后登记主代理裁决等待的输入（仅 owner 可登记；只写包内私有引用，不新增 state / 终态 / 拒绝码）。 */
export interface BackgroundHandoffSuspendInput {
  readonly taskId: string;
  readonly actorSessionId: string;
  readonly handoffId: string;
  /** 旧轮 runId（缺省取 entry.runId）。 */
  readonly runId?: string;
  /** 等待裁决的绝对截止时间（时钟值；缺省不设，以 hub 台账的 expiresAt 为准）。 */
  readonly expiresAt?: number;
  /** 挂起时固化的有界现场摘要（脱敏；超长截断）。 */
  readonly partialSummary?: string;
}

export type BackgroundHandoffSuspendReason =
  | "suspended"
  | "already-suspended"
  | "not-found"
  | "unauthorized"
  | "invalid-state"
  | "conflict";

export interface BackgroundHandoffSuspendResult {
  readonly ok: boolean;
  readonly reason: BackgroundHandoffSuspendReason;
  readonly handoffId?: string;
  readonly taskId?: string;
  readonly wait?: BackgroundHandoffWaitView;
}

/** 任务层挂起引用只读视图（供内部步骤/测试读取；不是 background/* 事件或快照的一部分）。 */
export interface BackgroundHandoffWaitView {
  readonly taskId: string;
  readonly handoffId: string;
  readonly ownerSessionId: string;
  readonly runId?: string;
  readonly expiresAt?: number;
  readonly stage: BackgroundHandoffStage;
  readonly verdict?: BackgroundSteerVerdict;
  readonly verdictText?: string;
  readonly controlId?: string;
  readonly partialSummary?: string;
  readonly partialSummaryBytes?: number;
  readonly takeoverNewTaskId?: string;
  readonly takeoverState?: "reserved" | "bound" | "released";
}

/**
 * 内部 resume（S1 可复用窗口）：向 parked 的原 childSessionId 投递新指令。
 *
 * 边界（刻意收窄）：
 *   - 不调用 startActivation、不新建子代理会话、不产生新 result Promise；
 *   - 不改写已结算的 job / 任务终态与结果（旧 result 仍作废），只把新指令送进原子会话的 inbox；
 *   - 幂等：相同 idempotencyKey 重复调用返回同一结果、不重复发送。
 */
export interface BackgroundParkedResumeInput {
  readonly taskId: string;
  /** 必须是任务 owner（与 steer / cancel 同一授权语义）。 */
  readonly ownerSessionId: string;
  readonly message: string;
  /** 幂等键（可选）：同键重复调用回原回执、不重复投递。 */
  readonly idempotencyKey?: string;
  readonly signal?: AbortSignal;
}

/**
 * 内部 resume 的结果。`noNewResult` 恒为 true：本调用只投递指令，
 * **不保证**返回新 result（新结果仍由被唤醒会话后续自行产生，不在本控制表结算范围内）。
 */
export interface BackgroundParkedResumeResult {
  readonly ok: boolean;
  /** 沿用既有拒绝码集合（不新增码）：NOT_FOUND / INVALID_STATE / CONFLICT / TERMINAL / UNAUTHORIZED。 */
  readonly code?: "NOT_FOUND" | "INVALID_STATE" | "CONFLICT" | "TERMINAL" | "UNAUTHORIZED";
  readonly reason?: string;
  /** 原生错误码（如 UNAUTHORIZED），仅如实报告。 */
  readonly errorCode?: string;
  readonly taskId: string;
  readonly childSessionId?: string;
  readonly handoffId?: string;
  /** 投递成功时刻（时钟值）；未投递时省略。 */
  readonly sentAt?: number;
  readonly messageId?: string;
  /** true = 同 idempotencyKey 重放，未重复发送。 */
  readonly replayed?: boolean;
  readonly expiresAt?: number;
  /** 恒为 true：resume 不产生新 result Promise，不改写已结算结果。 */
  readonly noNewResult: true;
}

/**
 * 内部认领（S1 可复用窗口）：供下一任务的 resume 接线调用（claim → 投递 → release 成对），
 * 不暴露给模型工具；校验 owner + 窗口可用 + 无在途认领，成功后置 inFlight（同一任务同一时刻只允许一次）。
 */
export interface BackgroundParkedClaimInput {
  readonly taskId: string;
  /** 必须是任务 owner（与 steer / cancel 同一授权语义）。 */
  readonly ownerSessionId: string;
}

export interface BackgroundParkedClaimResult {
  readonly ok: boolean;
  /** 沿用既有拒绝码集合（不新增码）。 */
  readonly code?: "NOT_FOUND" | "INVALID_STATE" | "CONFLICT" | "UNAUTHORIZED";
  readonly reason?: string;
  readonly taskId: string;
  readonly handoffId?: string;
  readonly childSessionId?: string;
  readonly parkedAt?: number;
  readonly expiresAt?: number;
}

/**
 * 内部收口已认领的窗口（与 claimParkedRun 成对）：
 *   - outcome="sent"：指令已送达，记录 consumedAt（窗口仍可用到 expiresAt）；
 *   - outcome="failed"：投递失败收口，立即释放旧现场句柄（releasedReason="resume-failed"），不留泄漏。
 */
export interface BackgroundParkedReleaseInput {
  readonly taskId: string;
  readonly ownerSessionId: string;
  readonly outcome: "sent" | "failed";
  /** 仅 sent：投递成功时刻（缺省 now()）。 */
  readonly sentAt?: number;
  readonly reason?: string;
}

export interface BackgroundParkedReleaseResult {
  readonly ok: boolean;
  readonly code?: "NOT_FOUND" | "INVALID_STATE" | "CONFLICT" | "UNAUTHORIZED";
  readonly reason?: string;
  readonly taskId: string;
  readonly handoffId?: string;
  readonly consumedAt?: number;
  readonly releasedReason?: string;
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
  /**
   * 可选步骤边界原地暂停（rc.4 同一活子会话）：必须显式 `{ enabled: true }` 才启用；
   * 缺省 → 不启用，pause/resume 仍按原生能力门控拒绝（不篡改原生探针）。
   */
  readonly stepPause?: BackgroundStepPauseOptions;
  readonly maxTerminalPerOwner?: number;
  readonly maxTerminalTotal?: number;
  /**
   * 可选：裁决已认领但后续动作（stop 的 close / 非 stop 的 resume）失败后的兜底回收调度器。
   * 缺省用 setTimeout + unref；测试注入假时钟（记录 callback / delay，手动推进）以确定性验证重试与到期收口。
   */
  readonly handoffReclaimScheduler?: BackgroundHandoffReclaimScheduler;
  /**
   * stop 裁决经 closeHandoff 确认停止后，旧子代理现场（Activation / inbox）保留的可复用窗口 TTL（毫秒）。
   * 默认 DEFAULT_HANDOFF_REUSE_TTL_MS（600000 = 10 分钟）；0 = 不保留可复用窗口（stop 确认后立即释放旧 run）。
   */
  readonly handoffReuseTtlMs?: number;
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
  /**
   * 读取已完成任务的最终原文分段（只接受任务 id 与分页参数，不接受路径 / locator）。
   * 未完成、无私有引用、引用已失效（取消 / 失败 / 重试 / 迟到 / 淘汰 / 释放 / dispose）返回 undefined；
   * 分页非法、内容过期或不完整由底层抛出 BackgroundResultError（消息不含路径）。
   */
  readResult(taskId: string, offset: number, limit: number): Promise<BackgroundResultSlice | undefined>;
  /**
   * 超时挂起后登记主代理裁决等待（仅任务 owner；同 handoffId 幂等 already-suspended，不同 handoffId → conflict）。
   * 只写包内私有字段（handoffWait / handoffStage / handoffPartialRef），不改 state / terminal / result，
   * 不发 background/* 事件（新字段绝不进事件与快照）。只接受未终态或已结算 timeout 的任务。
   */
  suspendForHandoff(input: BackgroundHandoffSuspendInput): Promise<BackgroundHandoffSuspendResult>;
  /** 只读副本：任务当前的挂起/裁决等待引用（内部步骤用；无则 undefined）。 */
  getHandoffWait(taskId: string): BackgroundHandoffWaitView | undefined;
  /**
   * 接手重派成功（hub.bindTakeover 已 bound）后推进任务侧等待阶段：resuming → closed。
   * 只改私有字段 stage，不发 background/* 事件；handoffId 不匹配返回 false。
   */
  closeHandoffWait(taskId: string, handoffId: string): boolean;
  /**
   * 等待裁决到期（二次上限）收口后清理任务侧 handoffWait / handoffStage / handoffPartialRef，
   * 不残留在终态记录上；handoffId 不匹配返回 false。
   */
  expireHandoffWait(taskId: string, handoffId: string): boolean;
  /**
   * 内部认领 stop 后的可复用窗口（S1；供下一任务接线 resume，不暴露给模型工具）：
   * 校验 owner + 窗口仍可用（未到期 / 未释放）+ 无在途认领；成功后返回原 childSessionId 等现场信息。
   */
  claimParkedRun(input: BackgroundParkedClaimInput): Promise<BackgroundParkedClaimResult>;
  /**
   * 内部收口已认领的可复用窗口（与 claimParkedRun 成对）：sent 记 consumedAt 并保留窗口；
   * failed 立即释放旧现场句柄（releasedReason="resume-failed"）。
   */
  releaseParkedRun(input: BackgroundParkedReleaseInput): Promise<BackgroundParkedReleaseResult>;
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
  /** 可选步骤边界闸门（仅显式接入 stepPause.enabled 后存在）；未启用返回 undefined。 */
  stepPauseGate(): BackgroundPauseGate | undefined;
  /** 可选 `agent/pre-step` waterfall 中间件（仅显式接入后存在）；未启用返回 undefined。 */
  preStepPauseHook(): BackgroundPreStepHook | undefined;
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

/** 任务层私有挂起阶段（与 hub 台账的 suspended → resuming / closing → closed 对齐；不是 background state）。 */
type BackgroundHandoffStage = "suspended" | "resuming" | "closing" | "closed";

/** 兜底回收定时器句柄。 */
export interface BackgroundHandoffReclaimTimer {
  cancel(): void;
}

/** 兜底回收调度器：延迟 delayMs 后调用 callback；返回可取消的句柄。 */
export type BackgroundHandoffReclaimScheduler = (callback: () => void, delayMs: number) => BackgroundHandoffReclaimTimer;

/**
 * 兜底回收的两类缺口（均为「裁决已认领、但后续动作未成功」）：
 * - closing：stop 已认领但 closeHandoff 未确认停止（停 closing，主代理可能不再重试）；
 * - resuming：非 stop 已认领但 resumeHandoff 失败（任务侧 stage 仍 suspended、hub verdict 已写入）。
 */
type HandoffReclaimKind = "closing" | "resuming";

/** 包内私有：兜底回收状态（绝不进 snapshot / background/* 事件 / 旧 result）。 */
interface HandoffReclaim {
  readonly handoffId: string;
  readonly kind: HandoffReclaimKind;
  attempts: number;
  inFlight?: boolean;
  timer?: BackgroundHandoffReclaimTimer;
}

/**
 * 包内私有：stop 裁决后的「可复用窗口（parked）」。
 *
 * 现场保留：`release` 是从 background-handoff 的挂起 run 释放登记表里**取走**的句柄（detach），
 * 本控制表保管它而**不调用**，于是旧子代理的 Activation / inbox 不会被 dispose，原 childSessionId
 * 仍可被 subagents.sendMessage 唤醒（含宿主的冷恢复）。
 *
 * 生命周期：park → TTL 到期（ttl-expired）/ 被新 park 取代（superseded）/ entry 淘汰（entry-removed）/
 * 会话释放（session-released）/ dispose（disposed）/ resume 失败收口（resume-failed）时释放一次句柄。
 * 绝不进 snapshot 原文（快照只给只读视图 BackgroundReusableView）。
 */
interface HandoffPark {
  readonly handoffId: string;
  readonly childSessionId?: string;
  readonly parkedAt: number;
  expiresAt: number;
  consumedAt?: number;
  releasedReason?: string;
  /** 现场句柄（一次性；释放后置 undefined，避免二次 dispose）。 */
  release?: () => void | Promise<void>;
  /** TTL 定时器（unref，不阻止进程退出；dispose 一并取消）。 */
  timer?: BackgroundHandoffReclaimTimer;
  /** 并发守卫：同一任务同一时刻只允许一次 resume 在途。 */
  inFlight?: boolean;
  /** 幂等回执（idempotencyKey → 首次结果；有界，超限淘汰最旧）。 */
  readonly receipts: Map<string, BackgroundParkedResumeResult>;
}

/** 包内私有：超时挂起后的主代理裁决等待引用（绝不进 snapshot / background/* 事件 / 旧 result）。 */
interface BackgroundHandoffWait {
  readonly handoffId: string;
  readonly ownerSessionId: string;
  readonly taskId: string;
  readonly runId?: string;
  readonly expiresAt?: number;
  stage: BackgroundHandoffStage;
  verdict?: HandoffVerdict;
  verdictText?: string;
  /** 首合法裁决的回执 controlId（同内容重试回原回执）。 */
  controlId?: string;
  /** 首合法裁决的完整回执（同内容重试原样返回）。 */
  receipt?: BackgroundControlResult;
  /** 接手预占（后续步骤使用；本步不写入）。 */
  takeoverNewTaskId?: string;
  takeoverState?: "reserved" | "bound" | "released";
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
  /** 当前登记的步骤边界 pause 请求（token === controlId）；未登记为 undefined。 */
  pauseToken?: string;
  pauseMeta?: {
    readonly controlId: string;
    readonly actorSessionId: string;
    readonly directionVersion: number;
    readonly target: BackgroundPauseTarget;
  };
  /** 已就 pauseMeta.controlId 发出 pause applied（真正进入 paused 且保活）；清除暂停字段时一并复位。 */
  pauseApplied?: boolean;
  pauseTimer?: ReturnType<typeof setTimeout>;
  /** 私有完整原文引用：仅首次 completed 终态且 task/attempt/dispatch 匹配时写入；绝不进快照/事件。 */
  resultRef?: BackgroundResultRef;
  /** resultRef 所属的绑定；读取与重验都必须与当前 attempt / dispatchId 一致。 */
  resultBinding?: { readonly attempt: number; readonly dispatchId: string };
  /** 会话释放后置 true：该 entry 不再接受新的 completed 引用（堵住结算与释放的竞态）。 */
  resultRevoked?: boolean;
  /** 私有：超时挂起后的主代理裁决等待引用（绝不进 snapshot / background/* 事件 / 旧 result）。 */
  handoffWait?: BackgroundHandoffWait;
  /** 私有：挂起阶段镜像（suspended → resuming / closing → closed），与 handoffWait.stage 同步。 */
  handoffStage?: BackgroundHandoffStage;
  /** 私有：挂起时固化的有界现场摘要引用（脱敏；绝不进事件或旧 result）。 */
  handoffPartialRef?: {
    readonly handoffId: string;
    readonly summary: string;
    readonly bytes: number;
    readonly frozenAt: number;
  };
  /** 私有：裁决已认领但后续动作失败后的兜底回收状态（绝不进 snapshot / background/* 事件）。 */
  handoffReclaim?: HandoffReclaim;
  /** 私有：stop 确认后的可复用窗口（句柄所有权唯一；快照只给只读视图 BackgroundReusableView）。 */
  park?: HandoffPark;
  /** 固定交付文件元信息（终态结算时写入；快照只读暴露，绝不进事件正文）。 */
  deliverable?: DeliverableInfo;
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
  /** stop 后可复用窗口 TTL（毫秒）：缺省 600000；0 = 不保留（stop 确认后立即释放旧 run）；非法值退回默认。 */
  const rawHandoffReuseTtl = options.handoffReuseTtlMs;
  const handoffReuseTtlMs =
    typeof rawHandoffReuseTtl === "number" && Number.isFinite(rawHandoffReuseTtl) && rawHandoffReuseTtl >= 0
      ? Math.floor(rawHandoffReuseTtl)
      : DEFAULT_HANDOFF_REUSE_TTL_MS;

  // ── 可选步骤边界原地暂停（rc.4 同一活子会话；仅显式 stepPause.enabled 后创建闸门） ──
  const stepPauseEnabled = options.stepPause?.enabled === true;
  const rawStepPauseTimeout = options.stepPause?.timeoutMs;
  const stepPauseTimeoutMs =
    typeof rawStepPauseTimeout === "number" && Number.isFinite(rawStepPauseTimeout) && rawStepPauseTimeout >= 0
      ? rawStepPauseTimeout
      : DEFAULT_STEP_PAUSE_TIMEOUT_MS;
  const pauseGate: BackgroundPauseGate | undefined = stepPauseEnabled
    ? createBackgroundPauseGate({ onBlocked: confirmPauseBlocked, now })
    : undefined;
  const preStepHook: BackgroundPreStepHook | undefined = pauseGate === undefined ? undefined : createAgentPreStepHook(pauseGate);

  function clearPauseFields(entry: Entry): void {
    if (entry.pauseTimer !== undefined) {
      try {
        clearTimeout(entry.pauseTimer);
      } catch {
        /* 清理阶段不再抛错 */
      }
      entry.pauseTimer = undefined;
    }
    entry.pauseToken = undefined;
    entry.pauseMeta = undefined;
    entry.pauseApplied = undefined;
  }

  // ── 超时挂起后的主代理裁决等待（包内私有引用；绝不进 snapshot / background/* 事件 / 旧 result） ──
  /** 单条挂起现场摘要的 UTF-8 字节上限（与 hub 的 partialSummary 预算对齐）。 */
  const HANDOFF_PARTIAL_REF_MAX_BYTES = 1800;
  /** 兜底回收：首次重试延迟（ms）；之后指数退避，上限 HANDOFF_RECLAIM_MAX_DELAY_MS。 */
  const HANDOFF_RECLAIM_BASE_DELAY_MS = 1_000;
  const HANDOFF_RECLAIM_MAX_DELAY_MS = 30_000;
  /** 兜底回收调度：缺省 setTimeout + unref（不让进程因兜底定时器无法退出）；测试可注入假调度。 */
  const scheduleHandoffReclaim: BackgroundHandoffReclaimScheduler =
    typeof options.handoffReclaimScheduler === "function"
      ? options.handoffReclaimScheduler
      : (callback, delayMs) => {
          const timer = setTimeout(() => {
            callback();
          }, delayMs);
          try {
            (timer as { unref?: () => void }).unref?.();
          } catch {
            /* 无 unref 的宿主不影响清理 */
          }
          return {
            cancel: () => {
              try {
                clearTimeout(timer);
              } catch {
                /* 清理阶段不再抛错 */
              }
            },
          };
        };

  function utf8Size(text: string): number {
    let bytes = 0;
    for (const ch of text) {
      const cp = ch.codePointAt(0) as number;
      bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    }
    return bytes;
  }

  function clipUtf8(text: string, maxBytes: number): string {
    let bytes = 0;
    let out = "";
    for (const ch of text) {
      const cp = ch.codePointAt(0) as number;
      const size = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
      if (bytes + size > maxBytes) break;
      bytes += size;
      out += ch;
    }
    return out;
  }

  function clearHandoffWait(entry: Entry): void {
    cancelHandoffReclaim(entry);
    entry.handoffWait = undefined;
    entry.handoffStage = undefined;
    entry.handoffPartialRef = undefined;
  }

  // ── stop 裁决确认后的可复用窗口（park）：句柄所有权唯一、释放恰一次 ─────────────────────────

  /** 释放一个 park 的现场句柄（幂等：句柄先取走再调用，重复调用不会二次 dispose）。 */
  function releasePark(park: HandoffPark, reason: string): void {
    if (park.timer !== undefined) {
      const timer = park.timer;
      park.timer = undefined;
      try {
        timer.cancel();
      } catch {
        /* 清理阶段不再抛错 */
      }
    }
    park.inFlight = false;
    if (park.releasedReason === undefined) park.releasedReason = reason;
    const release = park.release;
    park.release = undefined;
    if (release === undefined) return;
    try {
      void Promise.resolve(release()).catch(() => {
        /* 释放失败不产生无主拒绝 */
      });
    } catch {
      /* 已释放 */
    }
  }

  /** 释放 entry 当前 park（若有）；保留 park 对象（已释放）供快照如实显示 releasedReason。 */
  function releaseEntryPark(entry: Entry, reason: string): void {
    const park = entry.park;
    if (park !== undefined) releasePark(park, reason);
  }

  /** 快照只读视图：到期未及定时器回调时也如实报告不可用（available=false + ttl-expired）。 */
  function reusableView(park: HandoffPark): BackgroundReusableView {
    const expired = now() >= park.expiresAt;
    const releasedReason = park.releasedReason ?? (expired ? "ttl-expired" : undefined);
    return Object.freeze({
      available: releasedReason === undefined,
      ...(nonEmpty(park.childSessionId) ? { childSessionId: park.childSessionId } : {}),
      handoffId: park.handoffId,
      parkedAt: park.parkedAt,
      expiresAt: park.expiresAt,
      ...(park.consumedAt === undefined ? {} : { consumedAt: park.consumedAt }),
      ...(releasedReason === undefined ? {} : { releasedReason }),
    });
  }

  /** 布防 park 的 TTL 定时器（复用 unref 的兜底调度器；到期释放句柄恰一次）。 */
  function armParkTimer(entry: Entry, park: HandoffPark): void {
    const delayMs = Math.max(0, park.expiresAt - now());
    const timer = scheduleHandoffReclaim(() => {
      if (disposed || entry.park !== park || park.release === undefined) return;
      park.timer = undefined;
      releasePark(park, "ttl-expired");
    }, delayMs);
    // 假调度器可能同步触发回调并已释放（park.release 已置空）：此时不写回旧句柄。
    if (entry.park === park && park.release !== undefined && park.timer === undefined) park.timer = timer;
    else {
      try {
        timer.cancel();
      } catch {
        /* 清理阶段不再抛错 */
      }
    }
  }

  /**
   * stop 裁决经 closeHandoff 确认成功后调用：把挂起 run 的释放句柄从 background-handoff 的登记表取走（detach）
   * 交给本控制表持有，**不立即 dispose**，让旧子代理的 Activation / inbox 在 TTL 内保持可唤醒。
   * 无 childSessionId / 无未释放句柄 / TTL=0 / 已 dispose 时返回 false：调用方必须退回 releaseSuspendedRun。
   * 旧到期守卫之后调用 releaseSuspendedRun 因句柄已 detach 而成为 no-op，不会误释放本 park。
   */
  function parkReusableRun(entry: Entry, handoffId: string, fallbackChildSessionId?: string): boolean {
    if (disposed || handoffReuseTtlMs <= 0) return false;
    const childSessionId = nonEmpty(entry.childSessionId)
      ? entry.childSessionId
      : nonEmpty(fallbackChildSessionId)
        ? fallbackChildSessionId
        : undefined;
    if (childSessionId === undefined || !hasSuspendedRunRelease(handoffId)) return false;
    const existing = entry.park;
    if (existing !== undefined) releasePark(existing, "superseded");
    const release = detachSuspendedRunRelease(handoffId);
    if (release === undefined) {
      entry.park = undefined;
      return false;
    }
    const parkedAt = now();
    const park: HandoffPark = {
      handoffId,
      childSessionId,
      parkedAt,
      expiresAt: parkedAt + handoffReuseTtlMs,
      release,
      receipts: new Map(),
    };
    entry.park = park;
    try {
      armParkTimer(entry, park);
      return true;
    } catch {
      releasePark(park, "park-failed");
      return false;
    }
  }

  /** stop 已确认停止：优先 park 旧现场（可复用窗口）；不可 park 时退回原语义立即释放挂起 run。 */
  function parkOrReleaseSuspendedRun(entry: Entry, handoffId: string, fallbackChildSessionId?: string): void {
    let parked = false;
    try {
      parked = parkReusableRun(entry, handoffId, fallbackChildSessionId);
    } catch {
      parked = false;
    }
    if (parked) return;
    try {
      releaseSuspendedRun(handoffId, "verdict-stop");
    } catch {
      /* 已释放 */
    }
  }

  /** 取消兜底回收定时器并清掉回收状态（幂等）。 */
  function cancelHandoffReclaim(entry: Entry): void {
    const reclaim = entry.handoffReclaim;
    if (reclaim === undefined) return;
    entry.handoffReclaim = undefined;
    const timer = reclaim.timer;
    reclaim.timer = undefined;
    if (timer !== undefined) {
      try {
        timer.cancel();
      } catch {
        /* 清理阶段不再抛错 */
      }
    }
  }

  /** 当前任务侧阶段是否仍需要该类型的兜底回收（成功推进/清掉等待后即不再需要）。 */
  function handoffReclaimNeeded(stage: BackgroundHandoffStage, kind: HandoffReclaimKind): boolean {
    return kind === "closing" ? stage === "closing" : stage === "suspended";
  }

  /**
   * 排一次兜底回收（幂等：已有定时器或在途回收时不重复排）。
   * P5-a：stop 已认领但 close 未确认 → 停在 closing，主代理不重试也必须能自愈（定时重试 closeHandoff）；
   * P5-b：非 stop 已认领但 resumeHandoff 失败 → hub suspended+verdict、任务侧仍 suspended，定时重试 resume。
   * 两条路径都以 wait.expiresAt（二次上限）为止：到期仍未成功则按原 timeout 收口（force close + 释放挂起 run + 清任务侧等待），
   * 不允许记录/等待永久挂住。到期前本身不会触发（见 runHandoffReclaim），所以不会干扰主代理同步重试。
   */
  function armHandoffReclaim(entry: Entry, handoffId: string, kind: HandoffReclaimKind): void {
    if (disposed) return;
    const wait = entry.handoffWait;
    if (wait === undefined || wait.handoffId !== handoffId) return;
    if (!handoffReclaimNeeded(wait.stage, kind)) return;
    let reclaim = entry.handoffReclaim;
    if (reclaim === undefined || reclaim.handoffId !== handoffId || reclaim.kind !== kind) {
      cancelHandoffReclaim(entry);
      reclaim = { handoffId, kind, attempts: 0 };
      entry.handoffReclaim = reclaim;
    }
    if (reclaim.timer !== undefined || reclaim.inFlight === true) return;
    const delayMs = Math.min(HANDOFF_RECLAIM_MAX_DELAY_MS, HANDOFF_RECLAIM_BASE_DELAY_MS * 2 ** Math.min(reclaim.attempts, 6));
    reclaim.attempts += 1;
    const armed = reclaim;
    const timer = scheduleHandoffReclaim(() => {
      if (entry.handoffReclaim !== armed) return;
      armed.timer = undefined;
      void runHandoffReclaim(entry, armed).catch(() => {
        /* 兜底回收失败不产生无主拒绝；runHandoffReclaim 内部已按需重排下一轮或到期收口 */
      });
    }, delayMs);
    // 假调度器可能同步触发回调并已完成回收（entry.handoffReclaim 已不是 armed）：此时不写回旧句柄。
    if (entry.handoffReclaim === armed && armed.timer === undefined) armed.timer = timer;
  }

  /**
   * 兜底回收到期/重试主体。成功：
   * - closing：hub closed → 任务侧 stage closed、releaseSuspendedRun(verdict-stop)、刷新保存的成功回执（同内容重放可回成功）；
   * - resuming：hub resuming → 任务侧 stage resuming（此后由重派 bind 收口；不篡改 hub 阶段、不再发控制事件）。
   * 失败：未到期 → 指数退避再排；已到期（now() >= wait.expiresAt）→ 按原 timeout 收口：
   * force closeHandoff（保留有界现场）、releaseSuspendedRun、清任务侧 handoffWait，绝不永久占住。
   * 全程不发 background/control 事件（首发 accepted→rejected 是历史，这里只是内部自愈）。
   */
  async function runHandoffReclaim(entry: Entry, reclaim: HandoffReclaim): Promise<void> {
    if (disposed || entry.handoffReclaim !== reclaim || reclaim.inFlight === true) return;
    const wait = entry.handoffWait;
    if (wait === undefined || wait.handoffId !== reclaim.handoffId || !handoffReclaimNeeded(wait.stage, reclaim.kind)) {
      cancelHandoffReclaim(entry);
      return;
    }
    const hub = resolveHandoffHub();
    reclaim.inFlight = true;
    let reschedule = false;
    try {
      if (hub === undefined) {
        reschedule = true;
      } else if (wait.expiresAt !== undefined && now() >= wait.expiresAt) {
        // 二次上限到期仍未成功：按原 timeout 收口，释放挂起 run、清任务侧等待（hub 记录保留有界现场）。
        let closedOk = false;
        try {
          const closed = await hub.closeHandoff(reclaim.handoffId, {
            force: true,
            reason: "等待裁决到期（二次上限），按原 timeout 收口；保留有界现场",
          });
          closedOk = closed.ok === true;
        } catch {
          closedOk = false;
        }
        await entry.lock(() => {
          if (disposed || entry.handoffReclaim !== reclaim) return;
          const w = entry.handoffWait;
          if (w === undefined || w.handoffId !== reclaim.handoffId) return;
          cancelHandoffReclaim(entry);
          clearHandoffWait(entry);
          try {
            releaseSuspendedRun(reclaim.handoffId, closedOk && reclaim.kind === "closing" ? "verdict-stop" : "verdict-expired");
          } catch {
            /* 已释放 */
          }
        });
        return;
      } else if (reclaim.kind === "closing") {
        let closedOk = false;
        try {
          const closed = await hub.closeHandoff(reclaim.handoffId, { force: true, reason: "主代理裁决停止" });
          closedOk = closed.ok === true;
        } catch {
          closedOk = false;
        }
        if (closedOk) {
          let recordChild: string | undefined;
          try { recordChild = hub.getRecord(reclaim.handoffId)?.childSessionId; } catch { recordChild = undefined; }
          await entry.lock(() => {
            if (disposed || entry.handoffReclaim !== reclaim) return;
            const w = entry.handoffWait;
            if (w === undefined || w.handoffId !== reclaim.handoffId) return;
            setHandoffStage(entry, "closed");
            // S1：stop 已确认停止 → 旧现场交由 park 持有可复用窗口，不立即 dispose；不可 park 才退回原释放。
            parkOrReleaseSuspendedRun(entry, reclaim.handoffId, recordChild);
            // 刷新保存的成功回执（同内容重放直接回成功；首发 accepted→rejected 不追加事件）。
            const prev = w.receipt;
            w.receipt = {
              ok: true,
              action: "steer",
              taskId: entry.taskId,
              controlId: w.controlId ?? prev?.controlId ?? "",
              state: entry.state,
              directionVersion: entry.directionVersion,
              handoffId: reclaim.handoffId,
              verdict: "stop",
              verdictStatus: prev?.verdictStatus === "replayed" ? "replayed" : "claimed",
              handoffStage: "closed",
            };
            cancelHandoffReclaim(entry);
          });
          return;
        }
        reschedule = true;
      } else {
        // P5-b：重试 resumeHandoff。先看台账现状，避免与其它路径并发推进。
        const rec = hub.getRecord(reclaim.handoffId);
        if (rec !== undefined && rec.phase === "resuming") {
          await entry.lock(() => {
            if (disposed || entry.handoffReclaim !== reclaim) return;
            const w = entry.handoffWait;
            if (w === undefined || w.handoffId !== reclaim.handoffId) return;
            setHandoffStage(entry, "resuming");
            cancelHandoffReclaim(entry);
          });
          return;
        }
        if (rec !== undefined && rec.phase === "closed") {
          await entry.lock(() => {
            if (disposed || entry.handoffReclaim !== reclaim) return;
            const w = entry.handoffWait;
            if (w === undefined || w.handoffId !== reclaim.handoffId) return;
            setHandoffStage(entry, "closed");
            try {
              releaseSuspendedRun(reclaim.handoffId, "verdict-stop");
            } catch {
              /* 已释放 */
            }
            cancelHandoffReclaim(entry);
          });
          return;
        }
        if (rec !== undefined && rec.phase === "suspended") {
          const resumed = hub.resumeHandoff(reclaim.handoffId);
          if (resumed.ok === true) {
            await entry.lock(() => {
              if (disposed || entry.handoffReclaim !== reclaim) return;
              const w = entry.handoffWait;
              if (w === undefined || w.handoffId !== reclaim.handoffId) return;
              setHandoffStage(entry, "resuming");
              cancelHandoffReclaim(entry);
            });
            return;
          }
        }
        reschedule = true;
      }
    } finally {
      reclaim.inFlight = false;
    }
    if (reschedule) armHandoffReclaim(entry, reclaim.handoffId, reclaim.kind);
  }

  function setHandoffStage(entry: Entry, stage: BackgroundHandoffStage): void {
    if (entry.handoffWait === undefined) return;
    entry.handoffWait.stage = stage;
    entry.handoffStage = stage;
  }

  function handoffWaitView(entry: Entry): BackgroundHandoffWaitView | undefined {
    const wait = entry.handoffWait;
    if (wait === undefined) return undefined;
    const partial = entry.handoffPartialRef;
    return Object.freeze({
      taskId: wait.taskId,
      handoffId: wait.handoffId,
      ownerSessionId: wait.ownerSessionId,
      ...(wait.runId === undefined ? {} : { runId: wait.runId }),
      ...(wait.expiresAt === undefined ? {} : { expiresAt: wait.expiresAt }),
      stage: wait.stage,
      ...(wait.verdict === undefined ? {} : { verdict: wait.verdict }),
      ...(wait.verdictText === undefined ? {} : { verdictText: wait.verdictText }),
      ...(wait.controlId === undefined ? {} : { controlId: wait.controlId }),
      ...(partial === undefined ? {} : { partialSummary: partial.summary, partialSummaryBytes: partial.bytes }),
      ...(wait.takeoverNewTaskId === undefined ? {} : { takeoverNewTaskId: wait.takeoverNewTaskId }),
      ...(wait.takeoverState === undefined ? {} : { takeoverState: wait.takeoverState }),
    });
  }

  /** 交接协调器（hub 台账）：无/版本不符返回 undefined（裁决 steer 明确拒绝，不走旧路）。 */
  function resolveHandoffHub(): BackgroundHandoffHub | undefined {
    const candidate: any = resolveService(COHUB_BACKGROUND_HANDOFF_SERVICE);
    if (candidate === null || candidate === undefined) return undefined;
    if (typeof candidate.claimVerdict !== "function" || typeof candidate.closeHandoff !== "function") return undefined;
    return candidate as BackgroundHandoffHub;
  }

  /** 取消/结算/换 attempt/会话释放/卸载：清除登记并解除闸门等待（绝不留下挂起 Promise）。 */
  function invalidatePause(entry: Entry, outcome: BackgroundStepOutcome): void {
    const meta = entry.pauseMeta;
    const wasApplied = entry.pauseApplied === true;
    const had = entry.pauseToken !== undefined || meta !== undefined || (pauseGate?.has(entry.taskId) ?? false);
    // 已 accepted 但从未真正 paused：撤销必须给同一 controlId 一个明确终局 rejected（至多一条 applied 或 rejected）。
    // 已 applied 的暂停不走 rejected；dispose 仍走静默清理（不发布新事件）。
    if (meta !== undefined && !wasApplied) {
      emitControl(entry, {
        controlId: meta.controlId,
        action: "pause",
        stage: "rejected",
        actorSessionId: meta.actorSessionId,
        code: "CONFLICT",
        message: "暂停请求在到达步骤边界前已撤销（" + outcome + "），未生效",
        directionVersion: meta.directionVersion,
      });
    }
    clearPauseFields(entry);
    if (had) pauseGate?.cancel(entry.taskId, outcome);
  }

  /**
   * 闸门在 pre-step 真正命中并准备阻塞时回调：在 entry 锁内二次确认身份（token / attempt / 活会话 / 状态），
   * 只有此刻才转入 paused。返回 false → 闸门撤销请求，不阻塞。
   */
  function confirmPauseBlocked(req: BackgroundPauseRequest, markBlocked: () => boolean): Promise<boolean> | boolean {
    const entry = entries.get(req.target.taskId);
    if (entry === undefined) return false;
    return entry.lock((): boolean => {
      const meta = entry.pauseMeta;
      if (disposed || entry.terminal !== undefined || meta === undefined || entry.pauseToken !== req.token) {
        clearPauseFields(entry);
        return false;
      }
      const target = meta.target;
      const sameChild = (target.childSessionId ?? "") === (entry.childSessionId ?? "");
      const sameRun = target.childSessionId !== undefined || (target.runId ?? "") === (entry.runId ?? "");
      // 幂等：并发 pre-step 命中已确认的同一暂停请求时直接放行阻塞。
      if (entry.state === "paused" && entry.attempt === target.attempt && sameChild && sameRun) return true;
      if (entry.state !== "interrupting" || entry.attempt !== target.attempt || !sameChild || !sameRun) {
        clearPauseFields(entry);
        return false;
      }
      if (entry.pauseTimer !== undefined) {
        try {
          clearTimeout(entry.pauseTimer);
        } catch {
          /* ignore */
        }
        entry.pauseTimer = undefined;
      }
      // 顺序关键：先在 entry 锁内把闸门切到 blocked（建立 deferred），再发布 paused / pause applied 事件。
      // 事件监听者同步调用 resume 会排入 entry 锁；锁释放后 release() 立即看到 blocked 并成功放行一次。
      if (!markBlocked()) {
        clearPauseFields(entry);
        return false;
      }
      emitState(entry, { state: "paused", previous: "interrupting", reason: "paused", attempt: entry.attempt });
      entry.state = "paused";
      entry.updatedAt = now();
      entry.pauseApplied = true;
      emitControl(entry, {
        controlId: meta.controlId,
        action: "pause",
        stage: "applied",
        actorSessionId: meta.actorSessionId,
        directionVersion: meta.directionVersion,
      });
      return true;
    });
  }

  /** pending（尚未真正阻塞）超时：撤销请求并回到 running，不让任务永久停在 interrupting。 */
  function onPausePendingTimeout(entry: Entry, controlId: string): void {
    void entry
      .lock((): void => {
        const meta = entry.pauseMeta;
        if (entry.pauseToken !== controlId) return;
        // 同一请求的定时器已触发：先丢弃定时器句柄；是否允许撤销只看当前仍为 pending 的同一 token。
        entry.pauseTimer = undefined;
        if (
          meta === undefined ||
          meta.controlId !== controlId ||
          entry.terminal !== undefined ||
          entry.state !== "interrupting" ||
          (pauseGate?.statusOf(entry.taskId) ?? undefined) !== "pending"
        ) {
          // 迟到回调（已确认 paused / 已换绑 / 已结算 / 闸门已 blocked）：不得撤销暂停、不得发 rejected、不得放行旧步骤。
          return;
        }
        clearPauseFields(entry);
        pauseGate?.cancel(entry.taskId, "pending-timeout");
        const message = "步骤边界暂停超时：子会话未在限定时间内到达步骤边界，已撤销暂停请求并回到 running";
        emitControl(entry, {
          controlId,
          action: "pause",
          stage: "rejected",
          actorSessionId: meta.actorSessionId,
          code: "CONFLICT",
          message,
          directionVersion: entry.directionVersion,
        });
        emitState(entry, { state: "running", previous: "interrupting", reason: "pause-timeout" });
        entry.state = "running";
        entry.updatedAt = now();
      })
      .catch(() => undefined);
  }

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
    if (entry.state === "paused" && terminal !== "cancelled") {
      // paused 只能 → running / cancelled；非 cancelled 终态前先恢复 running（仅理论路径）；取消直接 paused → cancelled，不得桥接 running。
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
      ...(entry.park === undefined ? {} : { reusable: reusableView(entry.park) }),
      ...(entry.deliverable === undefined ? {} : { deliverable: Object.freeze({ ...entry.deliverable }) }),
    };
  }

  /** 只清私有引用（重试 / 非 completed 终态 / 淘汰）；不置 revoked，后续合法完成仍可写入。 */
  function clearResultRef(entry: Entry): void {
    entry.resultRef = undefined;
    entry.resultBinding = undefined;
  }

  function removeEntry(taskId: string): void {
    const entry = entries.get(taskId);
    if (entry !== undefined) {
      clearResultRef(entry);
      invalidatePause(entry, "session-released");
      // 可复用窗口随 entry 淘汰一并释放（句柄恰一次释放，不留泄漏）。
      releaseEntryPark(entry, "entry-removed");
      entry.park = undefined;
    }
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

  /**
   * 完整原文引用能否绑定到当前 entry（凭据初筛 / await 后复核 / 终态事件前复核共用）。
   * 独立函数每次读取 entry 当前字段，不沿用调用方跨 await 获得的旧收窄。
   */
  function resultBindingAllowed(
    entry: Entry,
    taskId: string,
    attempt: number,
    dispatchId: string,
    requireCompleted: boolean,
  ): boolean {
    if (disposed || entry.resultRevoked === true || entry.taskId !== taskId) return false;
    if (entry.attempt !== attempt || entry.dispatchId !== dispatchId) return false;
    return requireCompleted
      ? entry.terminal === "completed" && entry.outcome === "completed"
      : entry.terminal === undefined;
  }

  /** 终态结算（调用方已持有 entry 锁）：只写一次终态并尽力发布事件。 */
  function finalizeTerminal(
    entry: Entry,
    s: { state: BackgroundTerminalState; stopReason?: string; reason?: string },
    acceptedResult?: { readonly ref: BackgroundResultRef; readonly attempt: number; readonly dispatchId: string },
  ): void {
    if (entry.terminal !== undefined) return;
    invalidatePause(entry, "cancelled");
    const at = now();
    entry.terminal = s.state;
    // cancelled 不对应 outcome；其余终态 outcome === state。
    entry.outcome = s.state === "cancelled" ? undefined : s.state;
    // 取消 / 失败 / 超时等非 completed 终态：不留可读原文引用。
    if (s.state !== "completed") {
      clearResultRef(entry);
    } else if (
      acceptedResult !== undefined &&
      resultBindingAllowed(entry, entry.taskId, acceptedResult.attempt, acceptedResult.dispatchId, true)
    ) {
      // 必须在终态事件发布之前写入：订阅者在 completed 回调内同步 readResult 才能取到同一份引用。
      entry.resultRef = acceptedResult.ref;
      entry.resultBinding = { attempt: acceptedResult.attempt, dispatchId: acceptedResult.dispatchId };
    }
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
      // 重试 / 换派发：以本次绑定后的 dispatchId 比较；同 attempt 换 dispatchId 同样视为换绑。
      const nextDispatch = nonEmpty(binding.dispatchId) ? binding.dispatchId : entry.dispatchId;
      const dispatchChanged = (nextDispatch ?? "") !== (entry.dispatchId ?? "");
      if (entry.pauseToken !== undefined || entry.pauseMeta !== undefined) {
        const sameAttempt = attempt === entry.attempt;
        const sameChild = !nonEmpty(binding.childSessionId) || binding.childSessionId === entry.childSessionId;
        const sameRun = !nonEmpty(binding.runId) || entry.runId === undefined || binding.runId === entry.runId;
        if (!sameAttempt || !sameChild || !sameRun || dispatchChanged) {
          // 换 attempt / 换了子会话：旧请求作废、解除等待，interrupting 回滚到 running（不把新 attempt 误判 paused）。
          invalidatePause(entry, "attempt-changed");
          if (entry.state === "interrupting" || entry.state === "paused") {
            emitState(entry, { state: "running", previous: entry.state, reason: "attempt-changed" });
            entry.state = "running";
            entry.updatedAt = now();
          }
        }
      }
      // 重试 / 换派发：旧 attempt 的原文引用立即作废（不留给新 attempt 读）。
      if (attempt !== entry.attempt || dispatchChanged) clearResultRef(entry);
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

  /**
   * 校验带入结算的 ref 确实是本模块 registry 登记的冻结引用：读 offset===total 的空段不读盘；
   * 伪造 / 非法 / 已失效一律丢弃（warn 只记事实，不记正文 / 路径）。
   */
  async function verifyFullResultRef(ref: unknown): Promise<BackgroundResultRef | undefined> {
    if (typeof ref !== "object" || ref === null) return undefined;
    const total = (ref as { total?: unknown }).total;
    if (typeof total !== "number" || !Number.isInteger(total) || total < 0) return undefined;
    try {
      await readBackgroundResult(ref as BackgroundResultRef, total, 1);
      return ref as BackgroundResultRef;
    } catch {
      warn("后台任务结算携带的完整原文引用无效，已丢弃（仅保留终态）。");
      return undefined;
    }
  }

  async function settleTask(taskId: string, settlement: BackgroundTaskSettlement): Promise<boolean> {
    const entry = entries.get(taskId);
    if (entry === undefined) return false;
    return await entry.lock(async () => {
      if (entry.terminal !== undefined) return false;
      if (!isBackgroundTerminalState(settlement.state)) return false;
      // 旧 attempt / 旧 dispatch 的迟到结算不得覆盖当前绑定，也不得终结当前（可能已暂停的）attempt。
      if (
        settlement.attempt !== undefined &&
        Number.isInteger(settlement.attempt) &&
        settlement.attempt >= 1 &&
        settlement.attempt !== entry.attempt
      ) {
        return false;
      }
      if (nonEmpty(settlement.dispatchId) && nonEmpty(entry.dispatchId) && settlement.dispatchId !== entry.dispatchId) {
        return false;
      }
      if (settlement.attempt !== undefined && Number.isInteger(settlement.attempt) && settlement.attempt >= 1) {
        entry.attempt = settlement.attempt;
      }
      if (nonEmpty(settlement.dispatchId)) entry.dispatchId = settlement.dispatchId;
      if (nonEmpty(settlement.childSessionId)) entry.childSessionId = settlement.childSessionId;
      if (nonEmpty(settlement.runId)) entry.runId = settlement.runId;
      // 固定交付文件元信息：随终态结算持久化（写失败也带 exists:false，终态照常结算）。
      if (settlement.deliverable !== undefined) entry.deliverable = settlement.deliverable;
      if (!Number.isInteger(entry.attempt) || entry.attempt < 1) entry.attempt = 1;
      if (nonEmpty(entry.dispatchId)) {
        rememberAttempt(entry, {
          attempt: entry.attempt,
          dispatchId: entry.dispatchId,
          ...(nonEmpty(entry.childSessionId) ? { childSessionId: entry.childSessionId } : {}),
          ...(nonEmpty(entry.runId) ? { runId: entry.runId } : {}),
        });
      }
      // 完整原文凭据：仅「首次终态 + completed + task/attempt/dispatch 全部匹配当前绑定」才接受。
      // 校验在 entry 锁内、finalize 之前 await；校验失败只丢弃引用，不影响终态结算。
      let accepted: { readonly ref: BackgroundResultRef; readonly attempt: number; readonly dispatchId: string } | undefined;
      const claim = settlement.fullResult;
      if (
        settlement.state === "completed" &&
        claim !== undefined &&
        claim !== null &&
        typeof claim === "object" &&
        claim.taskId === taskId &&
        Number.isInteger(claim.attempt) &&
        nonEmpty(claim.dispatchId) &&
        resultBindingAllowed(entry, taskId, claim.attempt, claim.dispatchId, false)
      ) {
        const ref = await verifyFullResultRef(claim.ref);
        // await 之后重新按 entry 当前字段复核：释放 / dispose / 撤销 / 绑定变化一律丢弃引用。
        if (ref !== undefined && resultBindingAllowed(entry, taskId, claim.attempt, claim.dispatchId, false)) {
          accepted = { ref, attempt: claim.attempt, dispatchId: claim.dispatchId };
        }
      }
      // B2：绝不伪造 dispatchId（原 "bg-<taskId>-1" 已移除）。没有真实 dispatchId 的终态只保留
      // 终态查询记录；仅「已绑定 jobId 且未派发即被取消」由 emitTerminalEvents 发 cancelled 终态事件
      // （省略 dispatchId，以 taskId 关联 —— S7）。
      finalizeTerminal(
        entry,
        {
          state: settlement.state,
          ...(settlement.stopReason === undefined ? {} : { stopReason: settlement.stopReason }),
          ...(settlement.reason === undefined ? {} : { reason: settlement.reason }),
        },
        accepted,
      );
      // 引用已在 finalize 内、completed 终态事件发布前写入（订阅者可同步读取）。
      // 事件回调可能同步释放 / dispose：撤销后不得保留绑定，此处按 entry 当前字段复核清理。
      if (
        accepted !== undefined &&
        entry.resultBinding?.attempt === accepted.attempt &&
        entry.resultBinding?.dispatchId === accepted.dispatchId &&
        !resultBindingAllowed(entry, taskId, accepted.attempt, accepted.dispatchId, true)
      ) {
        clearResultRef(entry);
      }
      return true;
    });
  }

  function discardTask(taskId: string, _reason?: string): boolean {
    const entry = entries.get(taskId);
    if (entry === undefined || entry.terminal !== undefined) return false;
    invalidatePause(entry, "cancelled");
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

  /**
   * 读取已完成任务的最终原文分段：只认私有 Entry 持有的引用，不接受路径 / locator。
   * - 仅 terminal === completed 且 outcome === completed、存在私有引用、绑定与当前 attempt/dispatchId 一致时可读；
   * - 读后重验（不持锁等待，但期间被淘汰 / 释放 / dispose / 绑定变化 → 丢弃已读分段并返回 undefined）；
   * - 不存在 / 未完成 / 引用已失效一律 undefined；非法分页 / 过期由 readBackgroundResult 抛错。
   */
  async function readResult(taskId: string, offset: number, limit: number): Promise<BackgroundResultSlice | undefined> {
    if (typeof taskId !== "string" || taskId.length === 0) return undefined;
    const entry = entries.get(taskId);
    if (entry === undefined) return undefined;
    const ref = entry.resultRef;
    const binding = entry.resultBinding;
    if (ref === undefined || binding === undefined) return undefined;
    const readable = (): boolean =>
      !disposed &&
      entry.resultRevoked !== true &&
      entries.get(taskId) === entry &&
      entry.resultRef === ref &&
      entry.resultBinding === binding &&
      entry.terminal === "completed" &&
      entry.outcome === "completed" &&
      entry.attempt === binding.attempt &&
      entry.dispatchId === binding.dispatchId;
    if (!readable()) return undefined;
    const slice = await readBackgroundResult(ref, offset, limit);
    // 读后重验：失效（淘汰 / 释放 / dispose / 绑定变化 / 引用被清）不返回原文。
    if (!readable()) return undefined;
    return slice;
  }

  // ── 超时挂起后的主代理裁决通道（第 1–2 步）：挂起登记 + 只读视图 ────────────────

  /**
   * 在超时原位置（先停旧轮 / 写终态之前或之后皆可）登记「本轮交接等待主代理裁决」。
   * 只做包内私有引用登记：不改 state / terminal / resultRef / directionVersion / updatedAt，
   * 不发任何 background/* 事件（新字段永不进事件或快照）。仅任务 owner 可登记；同 handoffId 幂等。
   */
  async function suspendForHandoff(input: BackgroundHandoffSuspendInput): Promise<BackgroundHandoffSuspendResult> {
    const taskId = typeof input?.taskId === "string" ? input.taskId : "";
    const actor = typeof input?.actorSessionId === "string" ? input.actorSessionId : "";
    const handoffId = typeof input?.handoffId === "string" ? input.handoffId.trim() : "";
    const entry = entries.get(taskId);
    if (entry === undefined) {
      return { ok: false, reason: "not-found", ...(handoffId.length > 0 ? { handoffId } : {}), taskId };
    }
    return await entry.lock((): BackgroundHandoffSuspendResult => {
      if (disposed) return { ok: false, reason: "invalid-state", ...(handoffId.length > 0 ? { handoffId } : {}), taskId };
      if (handoffId.length === 0 || actor.length === 0 || actor !== entry.ownerSessionId) {
        return { ok: false, reason: "unauthorized", ...(handoffId.length > 0 ? { handoffId } : {}), taskId };
      }
      const existing = entry.handoffWait;
      if (existing !== undefined) {
        if (existing.handoffId === handoffId) {
          const view = handoffWaitView(entry);
          return { ok: true, reason: "already-suspended", handoffId, taskId, ...(view === undefined ? {} : { wait: view }) };
        }
        return { ok: false, reason: "conflict", handoffId, taskId, wait: handoffWaitView(entry) };
      }
      // 只有未终态（尚在收口）或已按 timeout 结算的任务可登记挂起等待；其它终态一律拒绝（不回滚已结算结果）。
      if (entry.terminal !== undefined && entry.terminal !== "timeout") {
        return { ok: false, reason: "invalid-state", handoffId, taskId };
      }
      const runId = nonEmpty(input.runId) ? input.runId : nonEmpty(entry.runId) ? entry.runId : undefined;
      const frozen: BackgroundHandoffWait = {
        handoffId,
        ownerSessionId: entry.ownerSessionId,
        taskId: entry.taskId,
        ...(runId === undefined ? {} : { runId }),
        ...(typeof input.expiresAt === "number" && Number.isFinite(input.expiresAt) ? { expiresAt: input.expiresAt } : {}),
        stage: "suspended",
      };
      entry.handoffWait = frozen;
      entry.handoffStage = "suspended";
      // 现场摘要（若提供）按 UTF-8 字节截断固化，只存在包内私有引用里（绝不进事件、不进旧 result）。
      const partialText = typeof input.partialSummary === "string" ? input.partialSummary : "";
      const summary = clipUtf8(partialText, HANDOFF_PARTIAL_REF_MAX_BYTES);
      entry.handoffPartialRef = { handoffId, summary, bytes: utf8Size(summary), frozenAt: now() };
      const view = handoffWaitView(entry);
      return { ok: true, reason: "suspended", handoffId, taskId, ...(view === undefined ? {} : { wait: view }) };
    });
  }

  /** 只读副本：任务当前的挂起/裁决等待引用（供后续步骤核对 owner/裁决/预占；无则 undefined）。 */
  function getHandoffWait(taskId: string): BackgroundHandoffWaitView | undefined {
    const entry = entries.get(typeof taskId === "string" ? taskId : "");
    if (entry === undefined) return undefined;
    return handoffWaitView(entry);
  }

  /** 接手重派已绑定（bindTakeover bound）：任务侧等待阶段由 resuming 推进到 closed（记录可回收）。 */
  function closeHandoffWait(taskId: string, handoffId: string): boolean {
    const entry = entries.get(typeof taskId === "string" ? taskId : "");
    if (entry === undefined) return false;
    const wait = entry.handoffWait;
    if (wait === undefined || wait.handoffId !== handoffId) return false;
    if (wait.stage !== "closed") setHandoffStage(entry, "closed");
    return true;
  }

  /** 二次上限到期收口：任务侧挂起等待引用整体清理（不残留在终态记录上）。 */
  function expireHandoffWait(taskId: string, handoffId: string): boolean {
    const entry = entries.get(typeof taskId === "string" ? taskId : "");
    if (entry === undefined) return false;
    const wait = entry.handoffWait;
    if (wait === undefined || wait.handoffId !== handoffId) return false;
    clearHandoffWait(entry);
    return true;
  }

  // ── 可复用窗口的内部认领 / 收口（S1；只供下一任务接线 resume，不暴露给模型工具） ──────────────

  /** 认领 parked 现场：owner 校验 + 窗口可用（未到期 / 未释放）+ 无在途认领；成功后置 inFlight。 */
  async function claimParkedRun(input: BackgroundParkedClaimInput): Promise<BackgroundParkedClaimResult> {
    const taskId = typeof input?.taskId === "string" ? input.taskId : "";
    const owner = typeof input?.ownerSessionId === "string" ? input.ownerSessionId : "";
    const entry = entries.get(taskId);
    if (entry === undefined) return { ok: false, code: "NOT_FOUND", taskId, reason: "未找到后台任务：" + taskId };
    return await entry.lock((): BackgroundParkedClaimResult => {
      if (disposed) return { ok: false, code: "INVALID_STATE", taskId, reason: "控制表已释放，不能认领可复用窗口" };
      if (owner.length === 0 || owner !== entry.ownerSessionId) {
        return { ok: false, code: "UNAUTHORIZED", taskId, reason: "可复用窗口只能由任务 owner 会话认领" };
      }
      const park = entry.park;
      if (park === undefined) return { ok: false, code: "INVALID_STATE", taskId, reason: "任务没有可复用的挂起现场（未 park）" };
      const view = reusableView(park);
      if (!view.available) {
        const why = view.releasedReason ?? "closed";
        if (why === "ttl-expired") releasePark(park, "ttl-expired");
        return { ok: false, code: "CONFLICT", taskId, handoffId: park.handoffId, reason: "可复用窗口已关闭（" + why + "）" };
      }
      if (park.inFlight === true) {
        return { ok: false, code: "CONFLICT", taskId, handoffId: park.handoffId, reason: "该可复用窗口已有一次 resume 认领在途" };
      }
      park.inFlight = true;
      return {
        ok: true,
        taskId,
        handoffId: park.handoffId,
        ...(nonEmpty(park.childSessionId) ? { childSessionId: park.childSessionId } : {}),
        parkedAt: park.parkedAt,
        expiresAt: park.expiresAt,
      };
    });
  }

  /** 收口已认领的窗口：sent 记录 consumedAt（窗口保留到期）；failed 立即释放句柄（resume-failed）。 */
  async function releaseParkedRun(input: BackgroundParkedReleaseInput): Promise<BackgroundParkedReleaseResult> {
    const taskId = typeof input?.taskId === "string" ? input.taskId : "";
    const owner = typeof input?.ownerSessionId === "string" ? input.ownerSessionId : "";
    const outcome = input?.outcome === "sent" || input?.outcome === "failed" ? input.outcome : undefined;
    const entry = entries.get(taskId);
    if (entry === undefined) return { ok: false, code: "NOT_FOUND", taskId, reason: "未找到后台任务：" + taskId };
    return await entry.lock((): BackgroundParkedReleaseResult => {
      if (disposed) return { ok: false, code: "INVALID_STATE", taskId, reason: "控制表已释放" };
      if (owner.length === 0 || owner !== entry.ownerSessionId) {
        return { ok: false, code: "UNAUTHORIZED", taskId, reason: "可复用窗口只能由任务 owner 会话收口" };
      }
      const park = entry.park;
      if (park === undefined) return { ok: false, code: "INVALID_STATE", taskId, reason: "任务没有可复用的挂起现场（未 park）" };
      if (outcome === undefined) {
        return { ok: false, code: "CONFLICT", taskId, handoffId: park.handoffId, reason: "outcome 必须是 sent / failed" };
      }
      if (park.inFlight !== true) {
        return {
          ok: false,
          code: "CONFLICT",
          taskId,
          handoffId: park.handoffId,
          ...(park.releasedReason === undefined ? {} : { releasedReason: park.releasedReason }),
          reason: "该可复用窗口没有在途认领可收口",
        };
      }
      if (outcome === "failed") {
        releasePark(park, "resume-failed");
        return {
          ok: true,
          taskId,
          handoffId: park.handoffId,
          ...(park.releasedReason === undefined ? {} : { releasedReason: park.releasedReason }),
        };
      }
      const sentAt = typeof input?.sentAt === "number" && Number.isFinite(input.sentAt) ? input.sentAt : now();
      park.consumedAt = sentAt;
      park.inFlight = false;
      const view = reusableView(park);
      if (!view.available && park.release !== undefined) releasePark(park, view.releasedReason ?? "ttl-expired");
      return {
        ok: true,
        taskId,
        handoffId: park.handoffId,
        consumedAt: sentAt,
        ...(park.releasedReason === undefined ? {} : { releasedReason: park.releasedReason }),
      };
    });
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
    // 裁决分流：handoffId / verdict / verdictText 任一出现即走主代理裁决通道（action 仍是 "steer"）；
    // 普通 steer 三字段全缺省 → 旧路径与终态语义（TERMINAL = 消息可能已送达、仅结果作废）完全不变。
    if (input !== null && input !== undefined && (input.handoffId !== undefined || input.verdict !== undefined || input.verdictText !== undefined)) {
      return await steerVerdictInner(input);
    }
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
      // 超时挂起后的裁决等待：等待裁决期间拒普通 steer（提示改带 handoffId + verdict）；已认领后旧轮同样不再接受普通 steer。
      if (entry.handoffWait !== undefined) {
        const wait = entry.handoffWait;
        if (wait.verdict === undefined) {
          return deny("TERMINAL", "任务已超时挂起，等待主代理裁决（handoffId=" + wait.handoffId + "）；等待裁决期间不接受普通 steer，请带 handoffId + verdict 裁决");
        }
        return deny("TERMINAL", "交接已进入裁决收口（handoffId=" + wait.handoffId + "，verdict=" + wait.verdict + "，stage=" + wait.stage + "）；旧轮不再接受普通 steer");
      }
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

  /**
   * 带裁决的 steer（超时挂起后主代理裁决通道）：仍走现有 steer 动作与既有拒绝码，不新增 action / state / 终态 / 拒绝码；
   * 普通 steer 的投递、directionVersion 递增与「消息可能已送达、仅结果作废」终态语义完全不经过这里。
   *
   * 锁内：身份校验 → 裁决参数归一 → 挂起引用核对 → 首合法裁决认领（hub.claimVerdict 同步纯内存）或同内容重放；
   * 锁外：只有 stop 需要等待 hub.closeHandoff(force) 的停止确认；未确认停在 closing（待核实），绝不冒充已停。
   */
  async function steerVerdictInner(input: BackgroundSteerInput): Promise<BackgroundControlResult> {
    const controlId = nextId("bgc", now());
    const action: BackgroundControlAction = "steer";
    const taskId = typeof input?.taskId === "string" ? input.taskId : "";
    const actor = typeof input?.actorSessionId === "string" ? input.actorSessionId : "";
    const entry = entries.get(taskId);
    if (entry === undefined) {
      return { ok: false, action, taskId, controlId, code: "NOT_FOUND", reason: "未找到后台任务：" + taskId };
    }
    type ClaimPhase =
      | { readonly kind: "done"; readonly result: BackgroundControlResult }
      | {
          readonly kind: "close";
          readonly handoffId: string;
          readonly hub: BackgroundHandoffHub;
          readonly verdictStatus: "claimed" | "replayed";
          readonly retry: boolean;
        };
    const phase = await entry.lock((): ClaimPhase => {
      /** 先 accepted 再 rejected（同一 controlId）——与普通 steer 的 deny 一致。 */
      const deny = (code: BackgroundControlRejectCode, reason: string): ClaimPhase => {
        emitControl(entry, { controlId, action, stage: "accepted", actorSessionId: actor, directionVersion: entry.directionVersion });
        emitControl(entry, { controlId, action, stage: "rejected", actorSessionId: actor, code, message: reason, directionVersion: entry.directionVersion });
        return {
          kind: "done",
          result: { ok: false, action, taskId, controlId, code, reason, state: entry.state, directionVersion: entry.directionVersion },
        };
      };
      if (entry.jobId === undefined) {
        return { kind: "done", result: { ok: false, action, taskId, controlId, code: "INVALID_STATE", reason: "任务尚未提交（无 jobId），无法接受主代理裁决", state: entry.state } };
      }
      if (actor.length === 0) {
        return { kind: "done", result: { ok: false, action, taskId, controlId, code: "UNAUTHORIZED", reason: "缺少 actorSessionId", state: entry.state } };
      }
      if (actor !== entry.ownerSessionId) return deny("UNAUTHORIZED", "控制指令只能由任务 owner 会话发出");
      const handoffId = typeof input.handoffId === "string" ? input.handoffId.trim() : "";
      if (handoffId.length === 0) return deny("CONFLICT", "裁决 steer 需要非空 handoffId");
      const normalized = normalizeHandoffVerdict(input.verdict, input.verdictText);
      if (!normalized.ok) return deny("CONFLICT", normalized.reason);
      const wait = entry.handoffWait;
      if (wait === undefined) {
        if (entry.terminal !== undefined) {
          return deny("TERMINAL", "任务已终态（" + entry.terminal + "），没有等待裁决的挂起交接，不回滚已结算结果");
        }
        return deny("INVALID_STATE", "当前没有等待主代理裁决的挂起交接（需先由超时挂起登记）");
      }
      if (wait.handoffId !== handoffId) {
        return deny("CONFLICT", "裁决 handoffId 与任务当前挂起的交接不一致（当前 handoffId=" + wait.handoffId + "）");
      }
      const requestedText = normalized.verdictText;
      if (wait.verdict !== undefined) {
        // 首合法裁决生效：同内容重试原样回原回执（零事件）；异内容冲突且无副作用。
        const sameContent = wait.verdict === normalized.verdict && (wait.verdictText ?? "") === (requestedText ?? "");
        if (!sameContent) {
          return deny("CONFLICT", "首合法裁决已生效（verdict=" + wait.verdict + "），不得改写为 " + normalized.verdict);
        }
        const saved = wait.receipt;
        if (normalized.verdict !== "stop") {
          if (saved !== undefined) return { kind: "done", result: saved };
          return {
            kind: "done",
            result: {
              ok: true, action, taskId, controlId: wait.controlId ?? controlId, state: entry.state, directionVersion: entry.directionVersion,
              handoffId, verdict: wait.verdict, verdictStatus: "replayed", handoffStage: "resuming",
              ...(wait.verdictText === undefined ? {} : { verdictText: wait.verdictText }),
            },
          };
        }
        if (wait.stage === "closed" && saved !== undefined && saved.ok === true) return { kind: "done", result: saved };
        // stop 已认领但停止未确认：同内容重试再次向 hub 核实停止（closeHandoff 幂等），未确认前绝不冒充已停。
        const hub = resolveHandoffHub();
        if (hub === undefined) return deny("CONFLICT", "未接入交接协调器（" + COHUB_BACKGROUND_HANDOFF_SERVICE + "），无法核实停止");
        return { kind: "close", handoffId, hub, verdictStatus: "replayed", retry: true };
      }
      const hub = resolveHandoffHub();
      if (hub === undefined) return deny("CONFLICT", "未接入交接协调器（" + COHUB_BACKGROUND_HANDOFF_SERVICE + "），无法认领主代理裁决");
      emitControl(entry, { controlId, action, stage: "accepted", actorSessionId: actor, directionVersion: entry.directionVersion });
      const runId = wait.runId ?? entry.runId;
      // hub.claimVerdict 是同步纯内存的原子认领（owner + taskId + runId + handoffId 四元组），在 entry 锁内调用不留竞态窗口。
      const claimed = hub.claimVerdict({
        handoffId,
        ownerSessionId: actor,
        taskId,
        ...(runId === undefined ? {} : { runId }),
        verdict: normalized.verdict,
        ...(requestedText === undefined ? {} : { verdictText: requestedText }),
        controlId,
      });
      if (!claimed.ok || (claimed.status !== "claimed" && claimed.status !== "replayed")) {
        const rawCode = claimed.code;
        const code: BackgroundControlRejectCode =
          rawCode !== undefined && (BACKGROUND_CONTROL_REJECT_CODES as readonly string[]).includes(rawCode)
            ? (rawCode as BackgroundControlRejectCode)
            : "CONFLICT";
        const reason = claimed.reason ?? "主代理裁决认领被拒（" + claimed.status + "）";
        // accepted 已在 hub.claimVerdict 之前发出（上面那一行 emitControl）：这里只补 rejected，
        // 同一 controlId 保持「accepted → rejected」恰两条（不能再走 deny()，否则会重复 accepted）。
        emitControl(entry, { controlId, action, stage: "rejected", actorSessionId: actor, code, message: reason, directionVersion: entry.directionVersion });
        return {
          kind: "done",
          result: { ok: false, action, taskId, controlId, code, reason, state: entry.state, directionVersion: entry.directionVersion },
        };
      }
      const receiptControlId = claimed.receipt !== undefined && nonEmpty(claimed.receipt.controlId) ? claimed.receipt.controlId : controlId;
      const verdict = claimed.verdict ?? normalized.verdict;
      const verdictText = claimed.receipt !== undefined && claimed.receipt.verdictText !== undefined ? claimed.receipt.verdictText : requestedText;
      const verdictStatus: "claimed" | "replayed" = claimed.status;
      wait.verdict = verdict;
      if (verdictText !== undefined) wait.verdictText = verdictText;
      wait.controlId = receiptControlId;
      if (verdict === "stop") {
        return { kind: "close", handoffId, hub, verdictStatus, retry: false };
      }
      // 第 3 项：裁决生效 → hub 台账 phase 同步推进（suspended → resuming）；claimVerdict 本身不改 phase
      // （冻结契约），由任务层在认领成功后推进，否则记录永停 suspended 占满 256 容量后拒建新交接。
      const resumed = hub.resumeHandoff(handoffId);
      if (resumed.ok !== true) {
        const reason = "裁决已认领，但交接台账未能进入 resuming（" + String(resumed.reason ?? "unknown") + "）；不冒充可续跑";
        emitControl(entry, { controlId: receiptControlId, action, stage: "rejected", actorSessionId: actor, code: "CONFLICT", message: reason, directionVersion: entry.directionVersion });
        // P5-b：verdict 已写入但 resumeHandoff 失败 → 任务侧仍 suspended、hub suspended+verdict（到期守卫的
        // unclaimedSuspended / orphanResuming 都不覆盖）→ 排兜底回收：定时重试 resume，到期仍未成功则按原 timeout 收口。
        armHandoffReclaim(entry, handoffId, "resuming");
        return {
          kind: "done",
          result: { ok: false, action, taskId, controlId: receiptControlId, code: "CONFLICT", reason, state: entry.state, directionVersion: entry.directionVersion, handoffId, verdict, verdictStatus },
        };
      }
      // continue / redirect / guide：认领即生效，进入 resuming（受管新子代理重派由后续步骤的 delegate_batch(fromHandoffId) 完成）。
      setHandoffStage(entry, "resuming");
      const receipt: BackgroundControlResult = {
        ok: true, action, taskId, controlId: receiptControlId, state: entry.state, directionVersion: entry.directionVersion,
        handoffId, verdict, verdictStatus, handoffStage: "resuming",
        ...(verdictText === undefined ? {} : { verdictText }),
      };
      wait.receipt = receipt;
      emitControl(entry, { controlId: receiptControlId, action, stage: "applied", actorSessionId: actor, directionVersion: entry.directionVersion });
      return { kind: "done", result: receipt };
    });
    if (phase.kind === "done") return phase.result;

    // 锁外等待 stop 的停止确认：只有 hub.closeHandoff(force) 成功才算已停；没有子会话 / 端口缺失时 hub 自己会给出明确结果。
    let closeOutcome: { readonly ok: boolean; readonly reason?: string };
    try {
      const closed = await phase.hub.closeHandoff(phase.handoffId, { force: true, reason: "主代理裁决停止" });
      closeOutcome = closed.ok === true ? { ok: true } : { ok: false, reason: closed.reason ?? "close-failed" };
    } catch (error) {
      closeOutcome = { ok: false, reason: describeError(error) };
    }
    let recordChild: string | undefined;
    try { recordChild = phase.hub.getRecord(phase.handoffId)?.childSessionId; } catch { recordChild = undefined; }
    return await entry.lock((): BackgroundControlResult => {
      const wait = entry.handoffWait;
      const receiptControlId = wait !== undefined && nonEmpty(wait.controlId) ? wait.controlId : controlId;
      if (closeOutcome.ok) {
        if (wait !== undefined) setHandoffStage(entry, "closed");
        // 第 4 项（S1）：stop 裁决已确认停止 → 旧现场不立即 dispose：把挂起 run 的释放句柄 detach 出来交给 park
        // 持有一个可复用窗口（schedule.handoffReuseTtlMs，默认 10 分钟）；取不到句柄 / 无现场时退回原释放。
        parkOrReleaseSuspendedRun(entry, phase.handoffId, recordChild);
        const receipt: BackgroundControlResult = {
          ok: true, action, taskId, controlId: receiptControlId, state: entry.state, directionVersion: entry.directionVersion,
          handoffId: phase.handoffId, verdict: "stop", verdictStatus: phase.verdictStatus, handoffStage: "closed",
        };
        if (wait !== undefined) wait.receipt = receipt;
        // 已确认停止：撤销可能还在排队的兜底回收（同内容重试成功时之前那轮失败排的定时器不再需要）。
        cancelHandoffReclaim(entry);
        if (!phase.retry) {
          emitControl(entry, { controlId: receiptControlId, action, stage: "applied", actorSessionId: actor, directionVersion: entry.directionVersion });
        }
        return receipt;
      }
      // 停止未确认：停在 closing（待核实），保留有界现场，绝不冒充已停；同内容重试可再次核实。
      if (wait !== undefined) setHandoffStage(entry, "closing");
      const reason =
        "主代理裁决 stop 已认领，但停止未确认（待核实）：" + (closeOutcome.reason ?? "close-failed") + "；不冒充已停，有界现场保留";
      const receipt: BackgroundControlResult = {
        ok: false, action, taskId, controlId: receiptControlId, code: "CONFLICT", reason, state: entry.state, directionVersion: entry.directionVersion,
        handoffId: phase.handoffId, verdict: "stop", verdictStatus: phase.verdictStatus, handoffStage: "closing",
      };
      if (wait !== undefined) wait.receipt = receipt;
      // P5-a：stop 已认领但 close 失败 → 停在 closing，不能只靠主代理同内容重试；
      // 排兜底回收：定时重试 closeHandoff（成功则 closed + 释放挂起 run），到期仍未确认则按原 timeout 收口。
      armHandoffReclaim(entry, phase.handoffId, "closing");
      if (!phase.retry) {
        emitControl(entry, { controlId: receiptControlId, action, stage: "rejected", actorSessionId: actor, code: "CONFLICT", message: reason, directionVersion: entry.directionVersion });
      }
      return receipt;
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
      if (entry.terminal !== undefined) {
        // 取消沿用原语义（已终态仍 TERMINAL，不回滚已结算结果）：挂起等待随之清理，不残留在终态记录上。
        if (entry.handoffWait !== undefined) clearHandoffWait(entry);
        return deny("TERMINAL", "任务已终态（" + entry.terminal + "），不回滚已结算结果");
      }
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
          // 任务已按实际终态结算：挂起等待不再保留（取消成功路径同样清理）。
          if (entry.handoffWait !== undefined) clearHandoffWait(entry);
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
      // 只有确认取消成功才撤销暂停（pending 未生效的 pause 会补 rejected）；取消执行失败时保留原暂停/闸门/可恢复性。
      invalidatePause(entry, "cancelled");
      // S3：成功取消的 applied 必须先于它触发的终态 state(cancelled) 发出：
      // 消费方按 accepted → applied → terminal 读事件；先发 terminal 会把迟到的 applied 当越序。
      emitControl(entry, { controlId, action, stage: "applied", actorSessionId: actor, directionVersion: entry.directionVersion });
      finalizeTerminal(entry, { state: "cancelled", reason, stopReason: "control-cancel" });
      // 取消成功：清掉超时挂起的裁决等待引用（已终态记录不再持有挂起/裁决/现场摘要）。
      if (entry.handoffWait !== undefined) clearHandoffWait(entry);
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
      if (entry.terminal !== undefined) {
        const wait = entry.handoffWait;
        if (wait !== undefined && wait.stage !== "closed") {
          return deny(
            "TERMINAL",
            "任务已超时挂起（" + entry.terminal + "），等待主代理裁决（handoffId=" + wait.handoffId + "）；等待裁决期间不接受 " + action + "，不回滚已结算结果",
          );
        }
        return deny("TERMINAL", "任务已终态（" + entry.terminal + "），不回滚已结算结果");
      }
      // ── 可选：步骤边界原地暂停（rc.4 同一活子会话；仅显式 stepPause.enabled 后启用） ──
      // 不篡改原生探针；未显式接入时走下面完全不变的原生门控 + hostAdapters 路径。
      if (stepPauseEnabled && pauseGate !== undefined) {
        const wantedStep: BackgroundTaskState = action === "pause" ? "running" : "paused";
        // 已真正暂停时再次 pause：幂等返回当前 paused 状态（不新建请求、不 kill）。
        if (action === "pause" && entry.state === "paused") {
          return {
            kind: "done",
            result: { ok: true, action, taskId, controlId: entry.pauseToken ?? controlId, state: "paused", directionVersion: entry.directionVersion, reason: "任务已在步骤边界暂停" },
          };
        }
        if (entry.state === wantedStep) {
          if (action === "pause") {
            if (!nonEmpty(entry.childSessionId)) {
              return deny("INVALID_STATE", "步骤边界暂停需要真实绑定的子会话（childSessionId 尚未绑定），无法原地暂停", { capability: "subagents.pauseResume" });
            }
            emitControl(entry, { controlId, action, stage: "accepted", actorSessionId: actor, directionVersion: entry.directionVersion });
            emitState(entry, { state: "interrupting", previous: "running", reason: "pause-requested" });
            entry.state = "interrupting";
            entry.updatedAt = now();
            const target: BackgroundPauseTarget = {
              taskId,
              jobId: entry.jobId,
              ownerSessionId: entry.ownerSessionId,
              attempt: entry.attempt,
              ...(nonEmpty(entry.dispatchId) ? { dispatchId: entry.dispatchId } : {}),
              ...(nonEmpty(entry.childSessionId) ? { childSessionId: entry.childSessionId } : {}),
              ...(nonEmpty(entry.runId) ? { runId: entry.runId } : {}),
            };
            pauseGate.request(target, controlId);
            entry.pauseToken = controlId;
            entry.pauseMeta = { controlId, actorSessionId: actor, directionVersion: entry.directionVersion, target };
            if (stepPauseTimeoutMs > 0) {
              entry.pauseTimer = setTimeout(() => onPausePendingTimeout(entry, controlId), stepPauseTimeoutMs);
              if (typeof (entry.pauseTimer as any)?.unref === "function") (entry.pauseTimer as any).unref();
            }
            // 锁内登记后立即返回 interrupting + pending（不等待真正阻塞、不 kill、不重派）。
            return {
              kind: "done",
              result: {
                ok: true, action, taskId, controlId, state: entry.state, directionVersion: entry.directionVersion, pending: true,
                reason: "pause 请求已登记：等待当前 attempt 的子会话到达下一步骤边界后原地暂停",
              },
            };
          }
          // resume：释放同一个 Promise，回到 running（终态不可回退已在上方 TERMINAL 拦截）。
          if (!pauseGate.release(taskId)) {
            return deny("INVALID_STATE", "任务当前没有等待恢复的步骤边界暂停请求", { capability: "subagents.pauseResume" });
          }
          clearPauseFields(entry);
          emitControl(entry, { controlId, action, stage: "accepted", actorSessionId: actor, directionVersion: entry.directionVersion });
          emitState(entry, { state: "running", previous: "paused", reason: "resumed" });
          entry.state = "running";
          entry.updatedAt = now();
          emitControl(entry, { controlId, action, stage: "applied", actorSessionId: actor, directionVersion: entry.directionVersion });
          // stepPause 分支已在锁内完成释放与 app 回执：必须包成 done，绝不落到下面原生 adapter 分支（否则 phase.adapter is not a function 且重复 applied）。
          return {
            kind: "done",
            result: { ok: true, action, taskId, controlId, state: entry.state, directionVersion: entry.directionVersion },
          };
        }
        // 状态不是 wantedStep：仍在 interrupting（已有 pending 请求）时给出明确 pending 语义，否则按 INVALID_STATE 拒绝。
        if (entry.state === "interrupting" && entry.pauseToken !== undefined && entry.pauseMeta !== undefined) {
          if (action === "pause") {
            return {
              kind: "done",
              result: {
                ok: true, action, taskId, controlId: entry.pauseToken, state: entry.state, directionVersion: entry.directionVersion, pending: true,
                reason: "pause 请求已登记，等待子会话到达步骤边界（interrupting / pending）",
              },
            };
          }
          return deny("INVALID_STATE", "任务仍在等待到达步骤边界（interrupting / pending），尚未真正暂停，无法 resume", { capability: "subagents.pauseResume" });
        }
      }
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
    // 释放：在途任务先立即吊销其引用资格（堵住「校验中 → 释放完成后写入」的竞态）。
    for (const target of targets) {
      target.resultRevoked = true;
      clearResultRef(target);
      // 会话释放：该 owner 的可复用窗口随之关闭（释放旧现场句柄恰一次，快照如实标 session-released）。
      releaseEntryPark(target, "session-released");
    }
    for (const target of targets) {
      if (target.terminal !== undefined) continue;
      if (target.jobId === undefined) {
        discardTask(target.taskId, reason);
        continue;
      }
      results.push(await cancel({ taskId: target.taskId, actorSessionId: owner, reason }));
    }
    // cancel 期间才结算完成 / 新登记的 entry 同样吊销：释放后不留可读原文。
    for (const entry of entries.values()) {
      if (entry.ownerSessionId === owner) {
        entry.resultRevoked = true;
        clearResultRef(entry);
        // cancel 期间才 park / 结算的 entry 同样收口，不留可复用句柄。
        releaseEntryPark(entry, "session-released");
      }
    }
    if (releaseOptions.purgeTerminal === true) {
      for (const entry of [...entries.values()]) {
        if (entry.ownerSessionId === owner && entry.terminal !== undefined) {
          cancelHandoffReclaim(entry);
          releaseEntryPark(entry, "session-released");
          entry.park?.receipts.clear();
          entry.park = undefined;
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
    pauseGate?.cancelAll("disposed");
    for (const entry of entries.values()) {
      clearPauseFields(entry);
      cancelHandoffReclaim(entry);
      // 卸载：全部可复用窗口立即关闭（释放旧现场句柄恰一次），并清掉幂等回执。
      releaseEntryPark(entry, "disposed");
      entry.park?.receipts.clear();
      entry.park = undefined;
      entry.resultRevoked = true;
      clearResultRef(entry);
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
    readResult,
    suspendForHandoff,
    getHandoffWait,
    closeHandoffWait,
    expireHandoffWait,
    claimParkedRun,
    releaseParkedRun,
    steer,
    cancel,
    pause,
    resume,
    cancelBatch,
    releaseSession,
    nativeReport,
    controlGate,
    stepPauseGate: () => pauseGate,
    preStepPauseHook: () => preStepHook,
    on,
    stats,
    dispose,
  });
}
