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
  /** 事件时间（宿主时间戳；缺失时取本机时钟）。 */
  readonly at: number;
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
