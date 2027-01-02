// dsh-cohub/src/background-notice.ts
//
// 后台 job 的**回包文案契约**（单发 delegate / 批量 delegate_batch 共用）。
//
// 只做提示，不改任务语义：job 仍由宿主在完成时推送事件；回执不承诺唤醒次数。
// job_output / job_list / job_kill 全部保留。回执策略以「DSH 完成通知优先」，不推荐反复轮询：
//   · 推荐路径 = 等 DSH 完成通知 → 已内联完整正文则直接使用；缺正文时再按 jobId 用 job_output 非阻塞读一次；
//   · 按需核实任务状态/进度；被裁剪的受管任务凭 jobId 用 delegate_control result 并按 nextOffset 分页续读；
//   · 通知已内联完整正文时不得重复读取；不重复派发，不再建议 wait:true、前台切换或每轮 list。
// 测试：test/background-notice.ts（文案契约）+ test/batch-background.ts（真实回包）。
//
// 批 3 追加：**终态通知去重中继**（createBackgroundNoticeRelay）。它只消费 lifecycle 接纳的
// `background/*` 事件（独立事件族，不进 delegate/*），把「同一任务同一终态」折成**至多一条**
// 通知；重试 / 恢复 / 重复终态事件都不会再发第二条，也不串别的任务，不碰任何预算或计数。
// 事件中继逻辑保持原样；两个 format* 文案契约随后台通知策略更新（门禁见 test/background-notice.ts）。

import {
  isBackgroundTerminalState,
  validateBackgroundEvent,
  type BackgroundStateEvent,
  type BackgroundTaskOrigin,
  type BackgroundTerminalOutcome,
  type BackgroundTerminalState,
} from "./native-capabilities.ts";

/** 终态通知去重中继的服务名（ctx.provide / ctx.inject 用）。 */
export const COHUB_BACKGROUND_NOTICES_SERVICE = "cohubBackgroundNotices";

/** 单发 delegate 后台提交后的回包文案（含缺正文读取 / 按需核实 / 原文读取 / 取消说明）。 */
export function formatBackgroundSubmittedNotice(skillName: string, jobId: string): string {
  return "已在后台启动：" + skillName + "（job: " + jobId + "）。"
    + "DSH 完成通知优先：默认等完成通知，不要反复 job_output / job_list、睡眠或空转，也不要重复派发。"
    + "通知已内联完整正文时直接使用，不要重复读；缺正文时，再按 jobId 用 job_output({ job_id: \"" + jobId + "\" }) 非阻塞读一次。"
    + "按需核实任务状态/进度用 delegate_control({ action: \"status\", jobId: \"" + jobId + "\" })；"
    + "被裁剪的受管任务凭 jobId 用 delegate_control({ action: \"result\", jobId: \"" + jobId + "\" }) 按 nextOffset 分页续读（仅已完成任务）。"
    + "取消用 job_kill({ job_id: \"" + jobId + "\" })。";
}

/** delegate_batch 后台汇总的回包尾段（jobId 列表由调用方在前面逐项渲染）。 */
export function formatBackgroundBatchNotice(): string {
  return "\nDSH 完成通知优先：默认等完成通知，不要反复 job_output / job_list、睡眠或空转，也不要重复派发。\n"
    + "通知已内联完整正文时直接使用，不要重复读；缺正文时，再按 jobId 用 job_output({ job_id: \"<jobId>\" }) 非阻塞读一次，"
    + "一次续步收齐已完成且相关的结果。\n"
    + "按需核实任务状态/进度用 delegate_control({ action: \"status\", jobId: \"<jobId>\" })；"
    + "被裁剪的受管任务凭 jobId 用 delegate_control({ action: \"result\", jobId: \"<jobId>\" }) 按 nextOffset 分页续读（仅已完成任务）。\n"
    + "取消单项：job_kill({ job_id: \"<jobId>\" })。\n"
    + "这些任务在后台继续运行，本轮正常结束不会中止它们；同一批里某一项失败不会取消其它已提交的 job。\n\n";
}

/** 一条后台任务的终态通知（每个 taskId 至多一条；关联键齐全，消费方按 taskId / dispatchId 去重）。 */
export interface BackgroundTerminalNotice {
  readonly noticeId: string;
  readonly taskId: string;
  readonly ownerSessionId: string;
  readonly jobId: string;
  readonly origin?: BackgroundTaskOrigin;
  readonly skill?: string;
  readonly title?: string;
  readonly itemId?: string;
  readonly attempt: number;
  /**
   * 与 background/state 同口径（S7）：只在真实派发绑定后出现；任务在 bindJob 之后、
   * bindAttempt 之前被取消时没有真实 dispatchId，通知也省略它（以 taskId / jobId 关联，绝不伪造）。
   */
  readonly dispatchId?: string;
  readonly childSessionId?: string;
  readonly runId?: string;
  readonly state: BackgroundTerminalState;
  readonly outcome?: BackgroundTerminalOutcome;
  readonly stopReason?: string;
  readonly reason?: string;
  /**
   * 固定交付文件的短字段（结构清晰、取自任务记录，绝不参与任何文本裁剪/字节预算）：
   * 运行时在子代理任务结束时自动写出 `<workspace>/.cohub/deliverables/<taskId>#<attempt>.md`，
   * 父代理以此绝对路径为准直接读交付文件；任务记录尚无该字段时省略（绝不伪造 path / bytes）。
   */
  readonly deliverable?: BackgroundTerminalDeliverable;
  /** 事件时间（宿主时间戳；缺失时取本机时钟）。 */
  readonly at: number;
}

/** 终态通知 / 回执 / result 三处共用的交付文件短字段。 */
export interface BackgroundTerminalDeliverable {
  /** 固定交付文件的绝对路径（`.cohub/deliverables/<taskId>#<attempt>.md` 或降级目录下的同名文件）。 */
  readonly path: string;
  /** 写入字节数（UTF-8）。 */
  readonly bytes: number;
  /** 文件是否真实存在于该路径（写失败 / 缺失时 false）。 */
  readonly exists: boolean;
}

/**
 * 把任务记录 / 事件上的 `deliverable` 宽松归一成短字段。
 *
 * 只接受 path 非空字符串、bytes 非负有限数、exists 布尔；任一缺失或非法 → undefined
 * （宁可不给，也不伪造路径 / 字节数）。宽松读取是为兼容任务记录字段由运行时/并行改动补齐的时序。
 */
export function normalizeBackgroundDeliverable(value: unknown): BackgroundTerminalDeliverable | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  let path: unknown;
  let bytes: unknown;
  let exists: unknown;
  try {
    path = record.path;
    bytes = record.bytes;
    exists = record.exists;
  } catch {
    return undefined;
  }
  if (typeof path !== "string" || path.length === 0) return undefined;
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return undefined;
  if (typeof exists !== "boolean") return undefined;
  return Object.freeze({ path, bytes, exists });
}

/**
 * 通知正文里的一行短文本（`交付文件: <路径>`）。
 *
 * 正文的 2048 字节上限不变（见 {@link TERMINAL_BACKGROUND_HANDOFF_NOTICE_BYTES}）：
 * 调用方把这一行嵌进通知正文时须计入 2048 字节上限，超限时压缩摘要正文而不是丢掉这一行。
 * 交付文件路径之外的字段（bytes / exists）走结构化 `deliverable` 字段，不写进正文。
 */
export function formatDeliverableNoticeLine(value: unknown): string | undefined {
  const deliverable = normalizeBackgroundDeliverable(value);
  if (deliverable === undefined) return undefined;
  return "交付文件: " + deliverable.path;
}

/** 中继的累计计数（只增不减；dispose 不清零，没有 reset）。 */
export interface BackgroundNoticeRelayStats {
  /**
   * 新**入账**的终态通知条数（每个 taskId 至多 +1）。
   * 与 deliver 回调是否成功无关：入账即计一次（失败只计 failed，不重发、不回退 recorded）。
   */
  readonly recorded: number;
  /** 同一任务重复到达的终态（重复事件 / 重试 / 恢复 / 再结算）被抑制的次数。 */
  readonly duplicates: number;
  /** 非终态 state、task-created、control 等不产生通知的事件数。 */
  readonly ignoredNonTerminal: number;
  /** 关联不上当前尝试（旧 attempt 迟到 / jobId 已归属别的任务）而丢弃的终态事件数。 */
  readonly ignoredStale: number;
  /** 未通过 background/* 契约校验的事件数。 */
  readonly invalid: number;
  /** deliver 回调抛错（同步或异步）的次数；通知仍按「已入账、至多一次」处理，不重发。 */
  readonly failed: number;
}

export interface BackgroundNoticeRelayLogger {
  warn?: (message: string, ...args: unknown[]) => void;
}

export interface CreateBackgroundNoticeRelayOptions {
  /** 通知出口（可选）：只对新入账的终态通知调用一次；不传则仅记录，由 on() 订阅方消费。 */
  deliver?: (notice: BackgroundTerminalNotice) => void | Promise<void>;
  logger?: BackgroundNoticeRelayLogger;
  now?: () => number;
  /**
   * 中继四张表的统一容量上限（S6）：终态通知、job→task 归属、任务元数据、最大 attempt 记忆。
   * 缺省 / 非法（非数字、<1）回退 {@link DEFAULT_MAX_NOTICES}。满时淘汰最旧终态通知，并同步清掉
   * 它的 notifiedJobs / meta / maxAttempt 记忆；元数据与 attempt 记忆各自按最久未更新淘汰。
   */
  maxNotices?: number;
  /**
   * 可选的交付文件解析器：从任务记录（如 `cohubBackgroundTasks` 的 task 快照）按 taskId 读 `deliverable`。
   * 未提供（或返回 undefined）时退回从 `background/state` 事件本体宽松读取同名字段；
   * 归一结果不合规则不写入通知（不伪造）。
   */
  resolveDeliverable?: (taskId: string) => unknown;
}

export interface BackgroundNoticeRelay {
  /** 喂入一条 background/* 事件；只有「新入账了一条终态通知」时返回 true。 */
  ingest(event: unknown): boolean;
  /** 订阅新入账的终态通知（不是 deliver 的替代，二者都会收到同一条）。 */
  on(listener: (notice: BackgroundTerminalNotice) => void): () => void;
  /** 该任务是否已通知过（终态已入账）。 */
  hasNotified(taskId: string): boolean;
  /** 该任务的终态通知（未通知 → undefined）。 */
  getNotice(taskId: string): BackgroundTerminalNotice | undefined;
  stats(): BackgroundNoticeRelayStats;
  dispose(): void;
}

interface NoticeTaskMeta {
  origin?: BackgroundTaskOrigin;
  skill?: string;
  title?: string;
  itemId?: string;
}

/** 中继四张表的默认容量上限。 */
const DEFAULT_MAX_NOTICES = 512;

/**
 * 创建终态通知去重中继。
 *
 * 规则：
 * - 只认 `background/state` 且 state ∈ {completed, failed, cancelled, timeout, aborted}；
 *   `background/task-created` 只记元数据，`background/control` 与一切非终态 state 永不通知；
 * - 每个 taskId 只通知一次：终态一旦入账，后续同任务的任何事件（重复终态、重试 attempt、恢复、
 *   重新结算）都被抑制 —— 已发出的终态通知绝不重发；
 * - 旧 attempt 的终态（attempt 小于该任务见过的最大 attempt）与 jobId 已归属其它已通知任务的
 *   事件按旧证据丢弃，不串任务；
 * - 有界（S6）：四张表统一受 `maxNotices` 限制；新终态通知超限时淘汰最旧终态通知，并同步清
 *   `notifiedJobs` / `metaByTask` / `maxAttemptByTask` 中该任务的条目（被淘汰任务可重新通知）；
 * - 不发送原生消息、不改预算、不改计数器语义；stats 只增不减。`recorded` 只表示入账条数，
 *   deliver 失败只进 `failed`（S8）。
 */
export function createBackgroundNoticeRelay(options: CreateBackgroundNoticeRelayOptions = {}): BackgroundNoticeRelay {
  const deliver = typeof options.deliver === "function" ? options.deliver : undefined;
  const resolveDeliverable = typeof options.resolveDeliverable === "function" ? options.resolveDeliverable : undefined;
  const logger = options.logger;
  const clock = typeof options.now === "function" ? options.now : () => Date.now();
  const maxNotices = typeof options.maxNotices === "number"
    && Number.isFinite(options.maxNotices) && options.maxNotices >= 1
    ? Math.floor(options.maxNotices)
    : DEFAULT_MAX_NOTICES;
  const noticesByTask = new Map<string, BackgroundTerminalNotice>();
  const notifiedJobs = new Map<string, string>();
  const metaByTask = new Map<string, NoticeTaskMeta>();
  const maxAttemptByTask = new Map<string, number>();
  const listeners = new Set<(notice: BackgroundTerminalNotice) => void>();
  const counters = { recorded: 0, duplicates: 0, ignoredNonTerminal: 0, ignoredStale: 0, invalid: 0, failed: 0 };
  let disposed = false;

  const warn = (message: string, error?: unknown): void => {
    try {
      logger?.warn?.(message, error);
    } catch { /* 日志失败不影响通知判定 */ }
  };

  /** 记最大 attempt（有界）：已有任务更新时移到最新，新任务超限先淘汰最久未更新的那一项。 */
  const sawAttempt = (taskId: string, attempt: unknown): void => {
    if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1) return;
    const current = maxAttemptByTask.get(taskId);
    if (current !== undefined && attempt <= current) return;
    if (current !== undefined) {
      maxAttemptByTask.delete(taskId);
    } else if (maxAttemptByTask.size >= maxNotices) {
      const oldest = maxAttemptByTask.keys().next();
      if (oldest.done !== true) maxAttemptByTask.delete(oldest.value);
    }
    maxAttemptByTask.set(taskId, attempt);
  };

  /** 淘汰最早入账的终态通知，并同步清掉其它三张表中属于它的条目。 */
  const pruneOldestNotice = (): void => {
    const oldest = noticesByTask.keys().next();
    if (oldest.done === true) return;
    const victim = oldest.value;
    noticesByTask.delete(victim);
    for (const [jobId, owner] of [...notifiedJobs]) {
      if (owner === victim) notifiedJobs.delete(jobId);
    }
    metaByTask.delete(victim);
    maxAttemptByTask.delete(victim);
  };

  const ingest = (raw: unknown): boolean => {
    if (disposed) return false;
    const validation = validateBackgroundEvent(raw);
    if (!validation.ok) {
      counters.invalid += 1;
      warn("[cohub background-notice] 拒绝非法 background 事件：" + validation.errors.join("; "));
      return false;
    }
    const event = validation.event;
    if (event.type === "background/control") {
      // 控制回执（accepted/applied/rejected）既不是终态，也不得重置任何去重状态。
      counters.ignoredNonTerminal += 1;
      return false;
    }
    if (event.type === "background/task-created") {
      counters.ignoredNonTerminal += 1;
      sawAttempt(event.taskId, event.attempt);
      if (!metaByTask.has(event.taskId)) {
        if (metaByTask.size >= maxNotices) {
          const oldest = metaByTask.keys().next();
          if (oldest.done !== true) metaByTask.delete(oldest.value);
        }
        metaByTask.set(event.taskId, {
          origin: event.origin,
          skill: event.skill,
          title: event.title,
          ...(event.itemId === undefined ? {} : { itemId: event.itemId }),
        });
      }
      return false;
    }
    const state = event as BackgroundStateEvent;
    sawAttempt(state.taskId, state.attempt);
    if (!isBackgroundTerminalState(state.state)) {
      counters.ignoredNonTerminal += 1;
      return false;
    }
    if (noticesByTask.has(state.taskId)) {
      // 同一任务已有终态通知：重复终态 / 重试 / 恢复 / 再结算一律不再通知。
      counters.duplicates += 1;
      return false;
    }
    const maxAttempt = maxAttemptByTask.get(state.taskId);
    if (maxAttempt !== undefined && state.attempt < maxAttempt) {
      counters.ignoredStale += 1;
      return false;
    }
    const jobOwner = notifiedJobs.get(state.jobId);
    if (jobOwner !== undefined && jobOwner !== state.taskId) {
      counters.ignoredStale += 1;
      return false;
    }
    const meta = metaByTask.get(state.taskId);
    const terminalState = state.state as BackgroundTerminalState;
    // 交付文件短字段：优先从任务记录解析（resolveDeliverable），否则宽松读取事件上的同名可选字段。
    // 解析失败 / 缺失一律省略，绝不影响通知入账与投递。
    let rawDeliverable: unknown;
    if (resolveDeliverable !== undefined) {
      try {
        rawDeliverable = resolveDeliverable(state.taskId);
      } catch {
        rawDeliverable = undefined;
      }
    }
    if (rawDeliverable === undefined) {
      try {
        rawDeliverable = (state as unknown as { deliverable?: unknown }).deliverable;
      } catch {
        rawDeliverable = undefined;
      }
    }
    const deliverable = normalizeBackgroundDeliverable(rawDeliverable);
    const notice: BackgroundTerminalNotice = Object.freeze({
      noticeId: "bgn:" + state.taskId,
      taskId: state.taskId,
      ownerSessionId: state.ownerSessionId,
      jobId: state.jobId,
      ...(meta?.origin === undefined ? {} : { origin: meta.origin }),
      ...(meta?.skill === undefined ? {} : { skill: meta.skill }),
      ...(meta?.title === undefined ? {} : { title: meta.title }),
      ...(meta?.itemId === undefined ? {} : { itemId: meta.itemId }),
      attempt: state.attempt,
      ...(state.dispatchId === undefined ? {} : { dispatchId: state.dispatchId }),
      ...(state.childSessionId === undefined ? {} : { childSessionId: state.childSessionId }),
      ...(state.runId === undefined ? {} : { runId: state.runId }),
      state: terminalState,
      ...(state.outcome === undefined ? {} : { outcome: state.outcome }),
      ...(state.stopReason === undefined ? {} : { stopReason: state.stopReason }),
      ...(state.reason === undefined ? {} : { reason: state.reason }),
      ...(deliverable === undefined ? {} : { deliverable }),
      at: typeof state.at === "number" ? state.at : clock(),
    });
    // 先入账再投递：即使 deliver 抛错或重入，也不会为同一任务再发第二条。
    // S6：终态通知表满时淘汰最旧通知并同步清其它三张表的该任务条目，保证四张表都有界。
    while (noticesByTask.size >= maxNotices) pruneOldestNotice();
    noticesByTask.set(state.taskId, notice);
    notifiedJobs.set(state.jobId, state.taskId);
    // S8：recorded 只表示「新入账」；deliver 成败另计 failed，不把失败说成 delivered。
    counters.recorded += 1;
    if (deliver !== undefined) {
      try {
        const pending = deliver(notice);
        if (pending !== undefined && pending !== null && typeof (pending as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(pending).catch((error) => {
            counters.failed += 1;
            warn("[cohub background-notice] 通知出口异步失败（不重发）：", error);
          });
        }
      } catch (error) {
        counters.failed += 1;
        warn("[cohub background-notice] 通知出口失败（不重发）：", error);
      }
    }
    for (const listener of [...listeners]) {
      try {
        listener(notice);
      } catch (error) {
        warn("[cohub background-notice] 通知订阅者抛错：", error);
      }
    }
    return true;
  };

  const on = (listener: (notice: BackgroundTerminalNotice) => void): (() => void) => {
    if (typeof listener !== "function") return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    listeners.clear();
    noticesByTask.clear();
    notifiedJobs.clear();
    metaByTask.clear();
    maxAttemptByTask.clear();
  };

  return Object.freeze({
    ingest,
    on,
    hasNotified: (taskId: string): boolean => noticesByTask.has(taskId),
    getNotice: (taskId: string): BackgroundTerminalNotice | undefined => noticesByTask.get(taskId),
    stats: (): BackgroundNoticeRelayStats => Object.freeze({ ...counters }),
    dispose,
  });
}

// ── 批 5：私有交接通知（与上面的公开终态台账**并存**，互不影响） ──────────────────────────
//
// 设计边界（任务 #1「交接框架与私有投递」）：
//   · 上面的 formatBackgroundSubmittedNotice / formatBackgroundBatchNotice / BackgroundTerminalNotice /
//     createBackgroundNoticeRelay 是**公开回包文案与终态台账**，本段一行不改它们的行为；
//   · 本段只负责「私有交接通知」的格式化 + 去重 + 先存后发 + 待投重试：通知只应投递给任务真实 owner
//     （由 src/background-handoff.ts 的 deliverBackgroundHandoffNotice 走 owner 私有 inbox），
//     不写公开 reason、不进 background/* 冻结事件族、不广播；
//   · 去重键 = 任务（或前台 owner）| 轮次 | 交接号 | 阶段；同一键至多入账一条；
//   · 先存后发：记录先入账再调用 deliver；失败保留待投记录；只有「已知未投递（failed）」才允许
//     retryPending 重试；「在途（delivering，送达不明）」绝不重发；无 deliver 通道时保持 notAttempted。

/** 私有交接通知服务名（ctx.provide / ctx.inject 用）。 */
export const COHUB_BACKGROUND_HANDOFF_NOTICES_SERVICE = "cohubBackgroundHandoffNotices";

/** 私有交接通知的阶段（去重键的一部分；与冻结 v1 的 BackgroundTaskState 无关，不改冻结状态机）。 */
export const BACKGROUND_HANDOFF_NOTICE_STAGES = Object.freeze([
  "reporting",
  "delivery-failed",
  "suspended",
  "closed",
] as const);
export type BackgroundHandoffNoticeStage = (typeof BACKGROUND_HANDOFF_NOTICE_STAGES)[number];

/** 私有交接通知正文的默认字节预算（UTF-8，含头尾）。 */
export const DEFAULT_BACKGROUND_HANDOFF_NOTICE_BYTES = 4096;
/** 终态通道（宿主 job 完成通知正文上限 2048 字节，含头）用的摘要预算：留约 250 字节给头。 */
export const TERMINAL_BACKGROUND_HANDOFF_NOTICE_BYTES = 1800;
/**
 * 交付文件路径在通知正文里只放一行短文本（`交付文件: <path>`，用 {@link formatDeliverableNoticeLine} 生成）：
 * 正文的 2048 字节上限**不变**，这一行计入上限（超限时压缩摘要正文，不丢路径行）；
 * bytes / exists 等走结构化 `deliverable` 字段，不写进正文。
 */

// ── M3：待投通知的**有界**重试策略 ──────────────────────────────────────────────────────────
/** 单条通知的最大投递尝试次数（含首次；用尽后不再重试，摘要转入超限滞留区）。 */
export const BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS = 5;
/** 单条通知自首次失败起的最大保留时长（毫秒；超时后不再重试，摘要转入超限滞留区）。 */
export const BACKGROUND_HANDOFF_NOTICE_RETENTION_MS = 15 * 60 * 1000;
/** 自动重试的初始退避（毫秒）：2s → 4s → 8s → 16s …（指数退避）。 */
export const BACKGROUND_HANDOFF_NOTICE_RETRY_INTERVAL_MS = 2_000;
/** 自动重试退避封顶（毫秒）。 */
export const BACKGROUND_HANDOFF_NOTICE_RETRY_MAX_INTERVAL_MS = 30_000;
/** 超限滞留区容量上限（摘要留底供读取；自身也有界，淘汰最旧时 warn + 计数）。 */
export const BACKGROUND_HANDOFF_NOTICE_MAX_RETAINED = 64;

const HANDOFF_NOTICE_STAGE_LABELS: Readonly<Record<BackgroundHandoffNoticeStage, string>> = Object.freeze({
  reporting: "收尾中",
  "delivery-failed": "交接受阻",
  suspended: "已挂起待裁决",
  closed: "已最终停止",
});

/** 终态收口归类为「已接手重派」时的标题标签（仅展示用；stage 枚举与去重键不变，仍为 "closed"）。 */
const HANDOFF_NOTICE_HANDED_OFF_LABEL = "已交接给新任务（旧轮收口）";

/** UTF-8 字节长度（不依赖 Buffer，浏览器/Node 同口径）。 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const ch of String(text ?? "")) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x7f) bytes += 1;
    else if (cp <= 0x7ff) bytes += 2;
    else if (cp <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/** 按 UTF-8 字节预算切出前缀（不会切坏多字节字符）。 */
export function sliceUtf8Bytes(text: string, maxBytes: number): string {
  const src = String(text ?? "");
  if (maxBytes <= 0) return "";
  let used = 0;
  let out = "";
  for (const ch of src) {
    const cp = ch.codePointAt(0) ?? 0;
    const bytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (used + bytes > maxBytes) break;
    out += ch;
    used += bytes;
  }
  return out;
}

/** 按 UTF-8 字节预算截断并标注（`marker` 计入预算；预算连 marker 都放不下时只保留 `…`）。 */
export function clipUtf8Bytes(text: string, maxBytes: number, marker = "…（已截断）"): string {
  const src = String(text ?? "");
  const budget = Math.max(0, Math.floor(maxBytes));
  if (utf8ByteLength(src) <= budget) return src;
  const markerBytes = utf8ByteLength(marker);
  if (budget <= markerBytes) {
    const dots = "…";
    if (budget < utf8ByteLength(dots)) return sliceUtf8Bytes(src, budget);
    return sliceUtf8Bytes(src, budget - utf8ByteLength(dots)) + dots;
  }
  return sliceUtf8Bytes(src, budget - markerBytes) + marker;
}

/**
 * 一条私有交接通知（只投递给任务真实 owner，不进公开台账）。
 * `dedupeKey` = 任务（或前台 owner）| 轮次 | 交接号 | 阶段；`noticeId` = "bgh:" + dedupeKey。
 */
export interface BackgroundHandoffNotice {
  readonly noticeId: string;
  readonly dedupeKey: string;
  readonly stage: BackgroundHandoffNoticeStage;
  readonly taskId?: string;
  readonly jobId?: string;
  readonly ownerSessionId: string;
  readonly round: number;
  readonly handoffId: string;
  readonly attempt?: number;
  readonly dispatchId?: string;
  readonly childSessionId?: string;
  readonly runId?: string;
  readonly reason: string;
  readonly phase: string;
  readonly reportMissing: boolean;
  readonly stopConfirmed?: boolean;
  /** 收口归类（仅 stage="closed" 且主代理裁决 continue/redirect/guide 并已接手重派时为 true）：旧轮已收口、新任务接手，不是最终停止。仅影响标题展示。 */
  readonly handedOff?: boolean;
  /** 已按字节预算生成的摘要正文（不含通知头尾）。 */
  readonly summary: string;
  /** 本条通知正文（含头尾）的 UTF-8 字节预算。 */
  readonly summaryBytes: number;
  readonly at: number;
}

/** 入账一条私有交接通知所需的字段（由 background-handoff.ts 的 handoffEventToNoticeInput 产出）。 */
export interface BackgroundHandoffNoticeInput {
  readonly stage: BackgroundHandoffNoticeStage;
  readonly ownerSessionId: string;
  readonly handoffId: string;
  readonly round: number;
  readonly taskId?: string;
  readonly jobId?: string;
  readonly attempt?: number;
  readonly dispatchId?: string;
  readonly childSessionId?: string;
  readonly runId?: string;
  readonly reason: string;
  readonly phase: string;
  readonly reportMissing?: boolean;
  readonly stopConfirmed?: boolean;
  /** 收口归类（见 BackgroundHandoffNotice.handedOff）：仅 handedOff 收口为 true；其余缺省。 */
  readonly handedOff?: boolean;
  readonly summary: string;
  readonly summaryBytes?: number;
  readonly at?: number;
}

/** 去重键：任务（缺 taskId 用前台 owner 代位）| 轮次 | 交接号 | 阶段。 */
export function backgroundHandoffNoticeKey(
  input: Pick<BackgroundHandoffNoticeInput, "taskId" | "ownerSessionId" | "round" | "handoffId" | "stage">,
): string {
  const task = typeof input.taskId === "string" && input.taskId.length > 0
    ? input.taskId
    : "fg:" + (typeof input.ownerSessionId === "string" && input.ownerSessionId.length > 0 ? input.ownerSessionId : "unknown");
  return task + "|r" + String(input.round ?? 1) + "|" + String(input.handoffId ?? "") + "|" + String(input.stage ?? "");
}

/** 渲染一条私有交接通知的完整正文（头 + 摘要 + 尾注），并保证不超过 `notice.summaryBytes` 字节。 */
export function formatBackgroundHandoffNotice(notice: BackgroundHandoffNotice): string {
  const stageLabel = notice.stage === "closed" && notice.handedOff === true
    ? HANDOFF_NOTICE_HANDED_OFF_LABEL
    : HANDOFF_NOTICE_STAGE_LABELS[notice.stage] ?? notice.stage;
  const header = "[cohub 交接通知 · " + stageLabel + "] 交接号 " + notice.handoffId
    + " · 轮次 " + String(notice.round) + " · 原因 " + String(notice.reason ?? "unknown") + "\n"
    + "taskId=" + (notice.taskId ?? "-") + " · jobId=" + (notice.jobId ?? "-")
    + " · owner=" + notice.ownerSessionId;
  const footer = "（私有通知：仅投递给任务真实 owner，不进公开台账/广播；摘要为现场快照，按阶段去重，勿轮询。）";
  const budget = typeof notice.summaryBytes === "number" && Number.isFinite(notice.summaryBytes) && notice.summaryBytes >= 256
    ? Math.floor(notice.summaryBytes)
    : DEFAULT_BACKGROUND_HANDOFF_NOTICE_BYTES;
  const summary = typeof notice.summary === "string" ? notice.summary : "";
  const full = header + "\n" + summary + "\n" + footer;
  if (utf8ByteLength(full) <= budget) return full;
  const headerBytes = utf8ByteLength(header + "\n");
  const footerBytes = utf8ByteLength("\n" + footer);
  const bodyRoom = Math.max(64, budget - headerBytes - footerBytes);
  const marker = "…（已按 " + budget + " 字节预算截断）";
  const body = clipUtf8Bytes(summary, bodyRoom, marker);
  const composed = header + "\n" + body + "\n" + footer;
  if (utf8ByteLength(composed) <= budget) return composed;
  return clipUtf8Bytes(header + "\n" + summary, Math.max(64, budget - utf8ByteLength("…（已截断）")), "…（已截断）");
}

export type BackgroundHandoffDeliveryStatus = "pending" | "delivering" | "delivered" | "failed";

/** 重试超限原因：达到最大尝试次数 / 超过最大保留时长 / 入账表容量满且没有可淘汰的非活跃记录。 */
export type BackgroundHandoffNoticeExhaustedReason = "max-attempts" | "retention" | "capacity";

/** 一条私有交接通知的入账/投递记录（先存后发；失败保留待投）。 */
export interface BackgroundHandoffNoticeRecord {
  readonly notice: BackgroundHandoffNotice;
  readonly status: BackgroundHandoffDeliveryStatus;
  readonly attempts: number;
  readonly lastError?: string;
  /** true = 重试已超限（不再重试）；摘要保留在超限滞留区（listExhausted / getExhausted 可读）。 */
  readonly exhausted?: boolean;
  readonly exhaustedReason?: BackgroundHandoffNoticeExhaustedReason;
  readonly exhaustedAt?: number;
}

export interface BackgroundHandoffNotifierStats {
  /** 新入账的私有交接通知条数（每个去重键至多 +1）。 */
  readonly recorded: number;
  /** 同一去重键重复到达被抑制的次数。 */
  readonly duplicates: number;
  /** 已确认投递成功（同步返回或 Promise resolve）的条数。 */
  readonly delivered: number;
  /** 已知未投递（deliver 同步抛错或 Promise reject）的条数；只有这些允许重试。 */
  readonly failed: number;
  /** 在途 / 送达不明（deliver 尚未落定）的条数；绝不自动重发。 */
  readonly delivering: number;
  /** 无 deliver 通道而尚未尝试投递的条数。 */
  readonly notAttempted: number;
  /** 可重试条数（= failed 中尚未超限的部分）。 */
  readonly retryable: number;
  /** 入账表中已超限、不再重试的条数。 */
  readonly exhausted: number;
  /** 超限滞留区当前条数（摘要可经 listExhausted / getExhausted 读取，不再重试）。 */
  readonly retained: number;
  /** 累计超限转入超限滞留区的条数（含容量溢出 / 关闭后被淘汰留底的记录）。 */
  readonly exhaustedTotal: number;
  /** 超限滞留区自身超容量被淘汰的最旧条数（每次均 warn 留痕，不静默）。 */
  readonly retainedDropped: number;
  /** 入账表容量满时被淘汰的已送达 / 已留底 / 已关闭记录条数（绝不淘汰未关闭的活跃记录）。 */
  readonly evicted: number;
}

export interface CreateBackgroundHandoffNotifierOptions {
  /** 私有投递出口（应只投递给真实 owner）。不传则只入账、不投递。 */
  deliver?: (notice: BackgroundHandoffNotice) => void | Promise<void>;
  logger?: BackgroundNoticeRelayLogger;
  now?: () => number;
  /** 入账表容量上限（缺省 512）；满时只淘汰已送达 / 已留底 / 已关闭记录，绝不淘汰未关闭的活跃记录。 */
  maxNotices?: number;
  /** 单条通知最大投递尝试次数（含首次），缺省 BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS。 */
  maxAttempts?: number;
  /** 单条通知自首次失败起的最大保留时长（毫秒），缺省 BACKGROUND_HANDOFF_NOTICE_RETENTION_MS。 */
  maxRetentionMs?: number;
  /** 自动重试初始退避（毫秒），缺省 BACKGROUND_HANDOFF_NOTICE_RETRY_INTERVAL_MS。 */
  retryIntervalMs?: number;
  /** 自动重试退避封顶（毫秒），缺省 BACKGROUND_HANDOFF_NOTICE_RETRY_MAX_INTERVAL_MS。 */
  retryMaxIntervalMs?: number;
  /** 超限滞留区容量上限，缺省 BACKGROUND_HANDOFF_NOTICE_MAX_RETAINED。 */
  maxRetained?: number;
  /** 是否在已知未投递后按退避自动重试（缺省 true；定时器一律 unref，dispose 时 clearTimeout）。 */
  autoRetry?: boolean;
  /** 可注入的定时器（假时钟测试用）；缺省 globalThis.setTimeout。 */
  setTimeout?: (fn: () => void, ms: number) => unknown;
  /** 可注入的清除定时器（假时钟测试用）；缺省 globalThis.clearTimeout。 */
  clearTimeout?: (handle: unknown) => void;
}

export interface BackgroundHandoffNotifier {
  /** 入账一条私有交接通知：新入账返回 true；同去重键重复返回 false（抑制）。 */
  notify(input: BackgroundHandoffNoticeInput): boolean;
  /** 只重试「已知未投递（failed）」的待投记录；返回本次成功投递的条数。 */
  retryPending(): Promise<number>;
  hasNotified(dedupeKey: string): boolean;
  getNotice(dedupeKey: string): BackgroundHandoffNotice | undefined;
  getRecord(dedupeKey: string): BackgroundHandoffNoticeRecord | undefined;
  /** 尚未确认送达的记录（failed / delivering / pending）。 */
  listPending(): readonly BackgroundHandoffNoticeRecord[];
  /** 超限滞留区：重试已用尽（或容量溢出 / 淘汰留底）的摘要（仍可读取，不再重试）。 */
  listExhausted(): readonly BackgroundHandoffNoticeRecord[];
  /** 超限滞留区按去重键读取（摘要正文在 record.notice.summary）。 */
  getExhausted(dedupeKey: string): BackgroundHandoffNoticeRecord | undefined;
  stats(): BackgroundHandoffNotifierStats;
  on(listener: (notice: BackgroundHandoffNotice) => void): () => void;
  dispose(): void;
}

/**
 * 创建私有交接通知去重器（先存后发；失败保留待投；只在已知未投递时重试；送达不明不重发）。
 * 与上面的 createBackgroundNoticeRelay（公开终态台账）完全独立，互不共享状态。
 */
export function createBackgroundHandoffNotifier(
  options: CreateBackgroundHandoffNotifierOptions = {},
): BackgroundHandoffNotifier {
  const deliver = typeof options.deliver === "function" ? options.deliver : undefined;
  const logger = options.logger;
  const clock = typeof options.now === "function" ? options.now : () => Date.now();
  const positiveInt = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
  const nonNegative = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
  const maxNotices = positiveInt(options.maxNotices, DEFAULT_MAX_NOTICES);
  const maxAttempts = positiveInt(options.maxAttempts, BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS);
  const maxRetentionMs = nonNegative(options.maxRetentionMs, BACKGROUND_HANDOFF_NOTICE_RETENTION_MS);
  const retryIntervalMs = nonNegative(options.retryIntervalMs, BACKGROUND_HANDOFF_NOTICE_RETRY_INTERVAL_MS);
  const retryMaxIntervalMs = Math.max(retryIntervalMs, nonNegative(options.retryMaxIntervalMs, BACKGROUND_HANDOFF_NOTICE_RETRY_MAX_INTERVAL_MS));
  const maxRetained = positiveInt(options.maxRetained, BACKGROUND_HANDOFF_NOTICE_MAX_RETAINED);
  const autoRetry = options.autoRetry !== false;
  const setTimer = typeof options.setTimeout === "function"
    ? options.setTimeout
    : (fn: () => void, ms: number): unknown => setTimeout(fn, ms);
  const clearTimer = typeof options.clearTimeout === "function"
    ? options.clearTimeout
    : (handle: unknown): void => { clearTimeout(handle as any); };
  interface Entry {
    notice: BackgroundHandoffNotice;
    status: BackgroundHandoffDeliveryStatus;
    attempts: number;
    lastError?: string;
    /** 首次失败时刻（保留时长的起算点）。 */
    firstFailedAt?: number;
    /** 自动重试计划时刻（退避与保留时长取较早者）。 */
    nextRetryAt?: number;
    /** 自动重试定时器句柄（unref；dispose / 成功 / 超限时清理）。 */
    timer?: unknown;
    /** 已超限（不再重试）；摘要保留在超限滞留区。 */
    exhausted: boolean;
    exhaustedReason?: BackgroundHandoffNoticeExhaustedReason;
    exhaustedAt?: number;
  }
  const entries = new Map<string, Entry>();
  /** 超限滞留区：摘要可读、不再重试；容量有界（maxRetained）。 */
  const retained = new Map<string, BackgroundHandoffNoticeRecord>();
  /** 已入账过的去重键（有界），入账表淘汰后同键重复到达仍被抑制。 */
  const seenKeys = new Set<string>();
  const listeners = new Set<(notice: BackgroundHandoffNotice) => void>();
  const counters = { recorded: 0, duplicates: 0, exhaustedTotal: 0, retainedDropped: 0, evicted: 0 };
  let disposed = false;

  const warn = (message: string, error?: unknown): void => {
    try {
      logger?.warn?.(message, error);
    } catch { /* 日志失败不影响通知判定 */ }
  };

  const describe = (error: unknown): string => {
    if (error instanceof Error) return error.message.length > 0 ? error.message : error.name;
    if (typeof error === "string") return error;
    try { return JSON.stringify(error); } catch { return String(error); }
  };

  const unrefTimer = (handle: unknown): void => {
    try {
      const maybe = handle as { unref?: () => void } | null | undefined;
      if (maybe !== null && maybe !== undefined && typeof maybe.unref === "function") maybe.unref();
    } catch { /* unref 失败不影响退出与卸载 */ }
  };

  const clearEntryTimer = (entry: Entry): void => {
    if (entry.timer === undefined) return;
    const handle = entry.timer;
    entry.timer = undefined;
    try { clearTimer(handle); } catch { /* 已触发 / 已清理 */ }
  };

  const snapshotRecord = (entry: Entry): BackgroundHandoffNoticeRecord => Object.freeze({
    notice: entry.notice,
    status: entry.status,
    attempts: entry.attempts,
    ...(entry.lastError === undefined ? {} : { lastError: entry.lastError }),
    ...(entry.exhausted
      ? {
        exhausted: true,
        ...(entry.exhaustedReason === undefined ? {} : { exhaustedReason: entry.exhaustedReason }),
        ...(entry.exhaustedAt === undefined ? {} : { exhaustedAt: entry.exhaustedAt }),
      }
      : {}),
  });

  /** 摘要落入超限滞留区（容量有界；自身超容量淘汰最旧时 warn + 计数，不静默）。 */
  const retain = (record: BackgroundHandoffNoticeRecord): void => {
    const key = record.notice.dedupeKey;
    retained.delete(key);
    while (retained.size >= maxRetained) {
      const oldest = retained.keys().next();
      if (oldest.done === true) break;
      const victim = retained.get(oldest.value);
      retained.delete(oldest.value);
      counters.retainedDropped += 1;
      warn("[cohub background-handoff] 超限滞留区容量已满（maxRetained=" + maxRetained + "），淘汰最旧滞留记录：" + oldest.value
        + "（handoffId=" + (victim?.notice.handoffId ?? "-") + "，stage=" + (victim?.notice.stage ?? "-") + "，attempts=" + (victim?.attempts ?? 0) + "）");
    }
    retained.set(key, record);
  };

  /** 标记重试超限：不再重试；摘要转入超限滞留区（可读），日志 + 统计可见。 */
  const exhaust = (entry: Entry, reason: BackgroundHandoffNoticeExhaustedReason): void => {
    if (entry.exhausted) return;
    entry.exhausted = true;
    entry.exhaustedReason = reason;
    entry.exhaustedAt = clock();
    entry.nextRetryAt = undefined;
    clearEntryTimer(entry);
    counters.exhaustedTotal += 1;
    retain(snapshotRecord(entry));
    warn("[cohub background-handoff] 私有交接通知重试超限（" + reason + "），不再重试；摘要已保留在超限滞留区（listExhausted / getExhausted 可读）："
      + "dedupeKey=" + entry.notice.dedupeKey + " handoffId=" + entry.notice.handoffId + " stage=" + entry.notice.stage
      + " attempts=" + entry.attempts + " lastError=" + (entry.lastError ?? "-"));
  };

  /** 超限判定：达到最大尝试次数，或自首次失败起超过最大保留时长。 */
  const exceededReason = (entry: Entry, now: number): BackgroundHandoffNoticeExhaustedReason | undefined => {
    if (entry.attempts >= maxAttempts) return "max-attempts";
    if (entry.firstFailedAt !== undefined && now - entry.firstFailedAt >= maxRetentionMs) return "retention";
    return undefined;
  };

  /**
   * 入账表容量满时腾位：只淘汰「已送达 / 已超限留底 / 已最终关闭（未送达先转滞留区留底）」的记录；
   * 绝不淘汰未关闭（stage !== "closed"）的活跃待投记录。没有可淘汰项时返回 false（由调用方转滞留区）。
   */
  const makeRoom = (): boolean => {
    if (entries.size < maxNotices) return true;
    const list = [...entries.entries()];
    const delivered = list.find(([, e]) => e.status === "delivered" && e.notice.stage === "closed")
      ?? list.find(([, e]) => e.status === "delivered");
    if (delivered !== undefined) {
      clearEntryTimer(delivered[1]);
      entries.delete(delivered[0]);
      counters.evicted += 1;
      return true;
    }
    const exhausted = list.find(([, e]) => e.exhausted);
    if (exhausted !== undefined) {
      clearEntryTimer(exhausted[1]);
      entries.delete(exhausted[0]);
      counters.evicted += 1;
      return true;
    }
    const closed = list.find(([, e]) => e.notice.stage === "closed" && e.status !== "delivering");
    if (closed !== undefined) {
      exhaust(closed[1], "capacity");
      clearEntryTimer(closed[1]);
      entries.delete(closed[0]);
      counters.evicted += 1;
      return true;
    }
    return false;
  };

  /** 失败后按指数退避安排下一次自动重试（受最大尝试次数与最大保留时长；定时器 unref）。 */
  const scheduleRetry = (entry: Entry): void => {
    if (!autoRetry || disposed || entry.exhausted || entry.status !== "failed") return;
    const now = clock();
    const backoff = Math.min(retryIntervalMs * Math.pow(2, Math.max(0, entry.attempts - 1)), retryMaxIntervalMs);
    let due = now + Math.max(0, backoff);
    if (entry.firstFailedAt !== undefined) due = Math.min(due, entry.firstFailedAt + maxRetentionMs);
    entry.nextRetryAt = due;
    clearEntryTimer(entry);
    const delay = Math.max(0, due - now);
    const handle = setTimer(() => {
      entry.timer = undefined;
      if (disposed || entry.exhausted || entry.status !== "failed") return;
      void retryPending();
    }, delay);
    entry.timer = handle;
    unrefTimer(handle);
  };

  /** 尝试一次投递：状态先置 delivering（送达不明），落定后再置 delivered / failed。 */
  const attemptDelivery = async (entry: Entry): Promise<void> => {
    if (deliver === undefined) {
      entry.status = "pending";
      return;
    }
    entry.status = "delivering";
    entry.attempts += 1;
    entry.nextRetryAt = undefined;
    try {
      await deliver(entry.notice);
      if (entry.status === "delivering") {
        entry.status = "delivered";
        entry.lastError = undefined;
        entry.firstFailedAt = undefined;
        clearEntryTimer(entry);
      }
    } catch (error) {
      if (entry.status === "delivering") {
        entry.status = "failed";
        entry.lastError = describe(error);
      }
      if (entry.status === "failed") {
        const failedAt = clock();
        if (entry.firstFailedAt === undefined) entry.firstFailedAt = failedAt;
        warn("[cohub background-handoff] 私有交接通知投递失败（保留待投记录，仅已知未投递可重试）：", error);
        if (!disposed && !entry.exhausted) {
          const reason = exceededReason(entry, failedAt);
          if (reason !== undefined) exhaust(entry, reason);
          else scheduleRetry(entry);
        }
      }
    }
  };

  const notify = (input: BackgroundHandoffNoticeInput): boolean => {
    if (disposed) return false;
    if (input === null || typeof input !== "object") return false;
    if (typeof input.ownerSessionId !== "string" || input.ownerSessionId.length === 0) return false;
    if (typeof input.handoffId !== "string" || input.handoffId.length === 0) return false;
    if (typeof input.summary !== "string") return false;
    const key = backgroundHandoffNoticeKey(input);
    if (entries.has(key) || retained.has(key) || seenKeys.has(key)) {
      counters.duplicates += 1;
      return false;
    }
    const budget = typeof input.summaryBytes === "number" && Number.isFinite(input.summaryBytes) && input.summaryBytes >= 256
      ? Math.floor(input.summaryBytes)
      : DEFAULT_BACKGROUND_HANDOFF_NOTICE_BYTES;
    const notice: BackgroundHandoffNotice = Object.freeze({
      noticeId: "bgh:" + key,
      dedupeKey: key,
      stage: input.stage,
      ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
      ...(input.jobId === undefined ? {} : { jobId: input.jobId }),
      ownerSessionId: input.ownerSessionId,
      round: input.round,
      handoffId: input.handoffId,
      ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
      ...(input.dispatchId === undefined ? {} : { dispatchId: input.dispatchId }),
      ...(input.childSessionId === undefined ? {} : { childSessionId: input.childSessionId }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      reason: input.reason,
      phase: input.phase,
      reportMissing: input.reportMissing === true,
      ...(input.stopConfirmed === undefined ? {} : { stopConfirmed: input.stopConfirmed }),
      ...(input.handedOff === true ? { handedOff: true } : {}),
      summary: input.summary,
      summaryBytes: budget,
      at: typeof input.at === "number" && Number.isFinite(input.at) ? input.at : clock(),
    });
    // 先存后发：即使 deliver 同步抛错或重入，也不会为同一键再入账第二条。
    const entry: Entry = { notice, status: "pending", attempts: 0, exhausted: false };
    seenKeys.add(key);
    counters.recorded += 1;
    const room = makeRoom();
    const seenCap = maxNotices + maxRetained + 64;
    while (seenKeys.size > seenCap) {
      const oldestKey = seenKeys.values().next();
      if (oldestKey.done === true) break;
      seenKeys.delete(oldestKey.value);
    }
    if (!room) {
      // 入账表全是未关闭的活跃记录：绝不淘汰活跃摘要；新通知摘要转入超限滞留区（可读）+ warn + 计数。
      entry.status = "failed";
      entry.lastError = "入账表容量已满（maxNotices=" + maxNotices + "），且全部为未关闭的活跃记录";
      entry.exhausted = true;
      entry.exhaustedReason = "capacity";
      entry.exhaustedAt = clock();
      counters.exhaustedTotal += 1;
      retain(snapshotRecord(entry));
      warn("[cohub background-handoff] 私有交接通知入账表已满（maxNotices=" + maxNotices + "），且全部为未关闭的活跃记录（不淘汰活跃摘要）；本条摘要已转入超限滞留区（listExhausted / getExhausted 可读）："
        + "dedupeKey=" + key + " handoffId=" + notice.handoffId + " stage=" + notice.stage);
    } else {
      entries.set(key, entry);
      void attemptDelivery(entry);
    }
    for (const listener of [...listeners]) {
      try {
        listener(notice);
      } catch (error) {
        warn("[cohub background-handoff] 私有交接通知订阅者抛错：", error);
      }
    }
    return true;
  };

  /**
   * 重试所有「已知未投递（failed）且未超限」的记录：
   *   · 尝试前先判超限（次数用尽 / 保留时长到期）→ 转入超限滞留区，不再重试；
   *   · 仅重试 failed；delivering（送达不明）/ pending / delivered 绝不重发；
   *   · 每次失败后由 attemptDelivery 判定超限或安排下一次退避自动重试，因此自动/手动重试总次数有界。
   */
  async function retryPending(): Promise<number> {
    if (disposed || deliver === undefined) return 0;
    let delivered = 0;
    for (const entry of [...entries.values()]) {
      if (entry.status !== "failed" || entry.exhausted) continue; // 只重试已知未投递且未超限；delivering（送达不明）/pending/delivered 不重发
      const reason = exceededReason(entry, clock());
      if (reason !== undefined) {
        exhaust(entry, reason);
        continue;
      }
      await attemptDelivery(entry);
      if ((entry.status as BackgroundHandoffDeliveryStatus) === "delivered") delivered += 1;
    }
    return delivered;
  }

  const stats = (): BackgroundHandoffNotifierStats => {
    let delivered = 0;
    let failed = 0;
    let delivering = 0;
    let notAttempted = 0;
    let exhausted = 0;
    for (const entry of entries.values()) {
      if (entry.status === "delivered") delivered += 1;
      else if (entry.status === "failed") {
        failed += 1;
        if (entry.exhausted) exhausted += 1;
      }
      else if (entry.status === "delivering") delivering += 1;
      else notAttempted += 1;
    }
    return Object.freeze({
      recorded: counters.recorded,
      duplicates: counters.duplicates,
      delivered,
      failed,
      delivering,
      notAttempted,
      retryable: failed - exhausted,
      exhausted,
      retained: retained.size,
      exhaustedTotal: counters.exhaustedTotal,
      retainedDropped: counters.retainedDropped,
      evicted: counters.evicted,
    });
  };

  return Object.freeze({
    notify,
    retryPending,
    hasNotified: (dedupeKey: string): boolean => entries.has(dedupeKey) || retained.has(dedupeKey),
    getNotice: (dedupeKey: string): BackgroundHandoffNotice | undefined => entries.get(dedupeKey)?.notice ?? retained.get(dedupeKey)?.notice,
    getRecord: (dedupeKey: string): BackgroundHandoffNoticeRecord | undefined => {
      const entry = entries.get(dedupeKey);
      return entry === undefined ? retained.get(dedupeKey) : snapshotRecord(entry);
    },
    listPending: (): readonly BackgroundHandoffNoticeRecord[] => Object.freeze(
      [...entries.values()].filter((entry) => entry.status !== "delivered").map(snapshotRecord),
    ),
    listExhausted: (): readonly BackgroundHandoffNoticeRecord[] => Object.freeze([...retained.values()]),
    getExhausted: (dedupeKey: string): BackgroundHandoffNoticeRecord | undefined => retained.get(dedupeKey),
    stats,
    on: (listener: (notice: BackgroundHandoffNotice) => void): (() => void) => {
      if (typeof listener !== "function") return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      for (const entry of entries.values()) clearEntryTimer(entry);
      listeners.clear();
      entries.clear();
      retained.clear();
    },
  });
}
