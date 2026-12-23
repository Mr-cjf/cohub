/**
 * background-pause.ts — 同一活子会话原地暂停：DSH 步骤边界（`agent/pre-step`）闸门（rc.4）。
 *
 * 设计（只做步骤边界阻塞；不 kill、不 abort、不重派、不触碰正在执行的工具）：
 *   - 控制表在 entry 锁内调用 `request(target, token)` 登记一次 pause：不阻塞、立即返回；
 *     控制指令此刻返回 `interrupting` + `pending:true`。
 *   - 接线方在 DSH `agent/pre-step` waterfall 里 `await service.awaitStepBoundary(scope)`（即本闸门 `enter`）。
 *     仅当 scope 精确匹配某个请求的**当前 attempt 的活子会话**（childSessionId 首选；目标未绑 childSessionId 时
 *     才允许用 runId）才原地阻塞；不匹配任何请求时立即返回 "not-paused"，绝不误暂停其他任务。
 *   - 阻塞真正发生的那一刻（首个 pre-step 命中）由 `onBlocked` 在控制表 entry 锁内确认并转入 `paused`；
 *     之后同一 attempt 的每次步骤边界都 await 同一个 Promise（`req.deferred`）。
 *   - resume 调用 `release(taskId)`：同步释放同一个 Promise；所有等待者继续执行。
 *   - 取消 / 超时 / 实际结算 / 换 attempt / 会话释放 / 卸载：`cancel(taskId, outcome)` 立即解除等待；
 *     步骤边界 signal abort 时当前等待返回 "aborted"（不改变闸门状态），绝不死锁。
 */
import type { BackgroundPauseResumeInfo } from "./background-tasks.ts";

export type BackgroundStepOutcome =
  | "not-paused"
  | "released"
  | "aborted"
  | "cancelled"
  /** pending（尚未真正阻塞）超时撤销：只有这一安全结果可放行 next()。 */
  | "pending-timeout"
  | "timeout"
  | "attempt-changed"
  | "session-released"
  | "disposed";

export interface BackgroundStepPauseOptions {
  /** 必须显式 `true` 才启用步骤边界原地暂停；缺省/其它值 → 不启用（pause/resume 仍按原生门控拒绝）。 */
  readonly enabled?: boolean;
  /** pending（尚未真正阻塞）的暂停请求最长等待毫秒数，超时自动撤销并回到 running；缺省 60000，0 表示不设时限。 */
  readonly timeoutMs?: number;
}

/** 一次 pause 请求对应的任务 + 当前 attempt 身份。 */
export interface BackgroundPauseTarget {
  readonly taskId: string;
  readonly jobId: string;
  readonly ownerSessionId: string;
  readonly attempt: number;
  readonly dispatchId?: string;
  readonly childSessionId?: string;
  readonly runId?: string;
}

/** `agent/pre-step` waterfall 传入的当前执行体身份（接入方从 agent/事件上下文提取）。 */
export interface BackgroundStepScope {
  /** 子代理活会话 id（首选匹配键，必须与 target.childSessionId 精确相等）。 */
  readonly sessionId?: string;
  /** 运行 id（备选匹配键；仅当目标未绑定 childSessionId 时才用于匹配）。 */
  readonly runId?: string;
  /** 直接指定任务（可选；仅在调用方确知 taskId 时提供，仍校验 attempt）。 */
  readonly taskId?: string;
  /** 仅在同时给出 taskId 时用于校验 attempt。 */
  readonly attempt?: number;
  /** pre-step 的 AbortSignal：中止时当前等待立刻返回 "aborted"，不改变闸门状态。 */
  readonly signal?: AbortSignal;
}

export interface BackgroundPauseRequest {
  /** 与控制指令 controlId 相同，供控制表 entry 锁内校验身份。 */
  readonly token: string;
  readonly taskId: string;
  readonly target: BackgroundPauseTarget;
  readonly createdAt: number;
  readonly status: "pending" | "blocked" | "released" | "invalidated";
}

export interface BackgroundPauseGateOptions {
  /**
   * 阻塞真正发生前，在控制表 entry 锁内确认并可转入 paused；返回 false → 不阻塞。
   * 确认成功时必须先调用 markBlocked() 再发布 paused / pause applied 事件：让闸门 blocked（deferred 已建立）
   * 与状态确认对事件监听者原子可见，监听者同步调用 resume 时 release() 立即成功。
   */
  readonly onBlocked: (request: BackgroundPauseRequest, markBlocked: () => boolean) => boolean | Promise<boolean>;
  readonly now?: () => number;
}

export interface BackgroundPauseGate {
  /** 锁内登记（同一任务已有请求时旧请求作废）。 */
  request(target: BackgroundPauseTarget, token: string): BackgroundPauseRequest;
  /** 步骤边界：无命中立即返回 "not-paused"；命中则原地阻塞直到 release / cancel / abort。 */
  enter(scope: BackgroundStepScope): Promise<BackgroundStepOutcome>;
  /** resume：释放同一个等待 Promise（仅 blocked 时成功）。 */
  release(taskId: string): boolean;
  /** 取消 / 结算 / 换 attempt / 会话释放 / 卸载：解除等待并移除请求。 */
  cancel(taskId: string, outcome?: BackgroundStepOutcome): boolean;
  cancelAll(outcome: BackgroundStepOutcome): void;
  has(taskId: string): boolean;
  statusOf(taskId: string): "pending" | "blocked" | "released" | "invalidated" | undefined;
}

interface InternalRequest {
  readonly token: string;
  readonly target: BackgroundPauseTarget;
  readonly createdAt: number;
  status: "pending" | "blocked" | "released" | "invalidated";
  outcome?: BackgroundStepOutcome;
  /** 并发的 pre-step 命中同一 pending 请求时共享同一次 onBlocked 确认。 */
  blocking?: Promise<boolean>;
  deferred?: Promise<BackgroundStepOutcome>;
  resolve?: (outcome: BackgroundStepOutcome) => void;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function createBackgroundPauseGate(options: BackgroundPauseGateOptions): BackgroundPauseGate {
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const requests = new Map<string, InternalRequest>();

  const snapshotOf = (req: InternalRequest): BackgroundPauseRequest => ({
    token: req.token,
    taskId: req.target.taskId,
    target: req.target,
    createdAt: req.createdAt,
    status: req.status,
  });

  // await 期间并发 release / cancel / 其它 pre-step 可推进状态：重新读取实时状态，避免沿用 await 前对 pending 的收窄。
  const readStatus = (req: InternalRequest): InternalRequest["status"] => req.status;

  const settle = (req: InternalRequest, status: "released" | "invalidated", outcome: BackgroundStepOutcome): void => {
    if (req.status === "released" || req.status === "invalidated") return;
    req.status = status;
    req.outcome = outcome;
    const resolve = req.resolve;
    req.resolve = undefined;
    if (requests.get(req.target.taskId) === req) requests.delete(req.target.taskId);
    if (resolve !== undefined) resolve(outcome);
  };

  const findMatch = (scope: BackgroundStepScope): InternalRequest | undefined => {
    const taskId = nonEmpty(scope.taskId) ? scope.taskId : undefined;
    const sessionId = nonEmpty(scope.sessionId) ? scope.sessionId : undefined;
    const runId = nonEmpty(scope.runId) ? scope.runId : undefined;
    for (const req of requests.values()) {
      const t = req.target;
      if (taskId !== undefined && taskId === t.taskId) {
        if (scope.attempt === undefined || scope.attempt === t.attempt) return req;
        continue;
      }
      // 目标已绑定 childSessionId：只允许按该会话 id 精确命中（runId 不参与，避免误伤）。
      if (sessionId !== undefined && nonEmpty(t.childSessionId) && t.childSessionId === sessionId) return req;
      // 目标尚未绑定 childSessionId：才允许退回到 runId 精确匹配。
      if (sessionId === undefined && runId !== undefined && !nonEmpty(t.childSessionId) && nonEmpty(t.runId) && t.runId === runId) {
        return req;
      }
    }
    return undefined;
  };

  return {
    request(target, token) {
      const existing = requests.get(target.taskId);
      if (existing !== undefined) settle(existing, "invalidated", "cancelled");
      const req: InternalRequest = { token, target, createdAt: now(), status: "pending" };
      requests.set(target.taskId, req);
      return snapshotOf(req);
    },

    async enter(scope) {
      if (scope === undefined || scope === null || typeof scope !== "object") return "not-paused";
      const signal = scope.signal;
      const req = findMatch(scope);
      // 先查是否命中暂停请求：未命中时完全不看 signal、不改变任何行为，把 abort 处理原样留给原生 pre-step 链。
      if (req === undefined) return "not-paused";
      if (signal !== undefined && signal.aborted) return "aborted";
      if (req.status === "pending") {
        // 确认与闸门 blocked 合并为同一个同步临界点：onBlocked 在发布 paused 事件前调用 markBlocked()，
        // 不再依赖 enter 的 await 续体微任务（它晚于事件监听者排入 entry 锁的 resume）。
        const markBlocked = (): boolean => {
          if (req.status === "blocked") return true;
          if (req.status !== "pending") return false;
          req.status = "blocked";
          if (req.deferred === undefined) {
            req.deferred = new Promise<BackgroundStepOutcome>((resolve) => {
              req.resolve = resolve;
            });
          }
          return true;
        };
        if (req.blocking === undefined) {
          req.blocking = (async () => {
            try {
              return (await options.onBlocked(snapshotOf(req), markBlocked)) === true;
            } catch {
              return false;
            }
          })();
        }
        const ok = await req.blocking;
        const status = readStatus(req);
        if (status === "released" || status === "invalidated") return req.outcome ?? "cancelled";
        if (!ok) {
          // 控制表确认不可暂停（终态 / 换 attempt / 状态不符）：撤销请求，绝不残留挂起。
          settle(req, "invalidated", "cancelled");
          return "not-paused";
        }
        // 兼容未调用 markBlocked 的 onBlocked 实现：确认成功后同样转入 blocked。
        if (status === "pending") markBlocked();
      }
      if (req.status !== "blocked" || req.deferred === undefined) return req.outcome ?? "cancelled";
      const wait = req.deferred;
      if (signal === undefined) return await wait;
      if (signal.aborted) return "aborted";
      return await new Promise<BackgroundStepOutcome>((resolve) => {
        const onAbort = (): void => {
          // 只解除本次等待；请求状态不变（任务若仍活着，后续边界会再次阻塞；被 abort 的 agent 会自然结算）。
          resolve("aborted");
        };
        signal.addEventListener("abort", onAbort, { once: true });
        void wait.then((outcome) => {
          signal.removeEventListener("abort", onAbort);
          resolve(outcome);
        });
      });
    },

    release(taskId) {
      const req = requests.get(taskId);
      if (req === undefined || req.status !== "blocked") return false;
      settle(req, "released", "released");
      return true;
    },

    cancel(taskId, outcome = "cancelled") {
      const req = requests.get(taskId);
      if (req === undefined) return false;
      // timeout / pending-timeout 只描述“从未真正阻塞的 pending 请求被撤销”。
      // 已 blocked 的等待绝不能因超时/pending-timeout 被解除成可放行结果（迟到定时器不得放行旧步骤）。
      if ((outcome === "timeout" || outcome === "pending-timeout") && req.status !== "pending") return false;
      settle(req, "invalidated", outcome);
      return true;
    },

    cancelAll(outcome) {
      for (const req of [...requests.values()]) settle(req, "invalidated", outcome);
      requests.clear();
    },

    has(taskId) {
      return requests.has(taskId);
    },

    statusOf(taskId) {
      return requests.get(taskId)?.status;
    },
  };
}

/**
 * `agent/pre-step` waterfall 的 payload 形状（rc.4 真实事件声明见 dsh-agent/src/runtime-types.ts:351）。
 * cordis 的 waterfall 由 dispatch 追加 `next` 形参，payload 本身不含 `next`：
 *   { agent: Agent, messages: UserMessage[], turn: number, step: number, signal: AbortSignal, modelSelection }
 * 其中 `agent` 是活 Agent 对象且 `agent.id` 即 SessionId（= 子代理绑定的 childSessionId）；这里用最小结构化
 * 声明描述它，并保留字符串形式以兼容测试桩。
 */
export interface BackgroundPreStepPayload {
  readonly agent?: { readonly id?: string } | string;
  readonly messages?: readonly unknown[];
  readonly turn?: number;
  readonly step?: number;
  readonly signal?: AbortSignal;
  readonly modelSelection?: unknown;
}

/** rc.4 下游 decision 形状（与 dsh-agent/src/runtime-types.ts:139 的 PreStepDecision 一致）。 */
export type BackgroundPreStepDecision =
  | { readonly kind: "enter"; readonly messages: readonly unknown[]; readonly startsRequestSeries?: true }
  | { readonly kind: "reject" };

/** 真实 waterfall 的 `next`：调用下游 listener 链 / 宿主内置探针，原样返回其 decision（绝不臆造）。 */
export type BackgroundPreStepNext = () => Promise<BackgroundPreStepDecision>;

/** 可直接注册到 DSH `agent/pre-step` waterfall 的中间件签名（与 rc.4 真实声明一致）。 */
export type BackgroundPreStepHook = (payload: BackgroundPreStepPayload, next: BackgroundPreStepNext) => Promise<BackgroundPreStepDecision>;

/**
 * 返回可直接注册到 DSH `agent/pre-step` waterfall 的中间件：
 *   `ctx.on('agent/pre-step', createAgentPreStepHook(gate))`
 * 约定：只对命中暂停请求的当前 attempt 子会话原地 `await`；未命中时立刻原样 `return next()`（不改写、不臆造
 * decision、不触碰 signal），绝不阻塞或改写其他任务；恢复后照常 `next()` 继续原生 pre-step 链（不篡改原生
 * 探针/装配结果）。被取消 / 换 attempt / 会话释放 / 卸载 / abort 中断的等待一律抛 AbortError 阻断旧步骤，
 * 绝不放行（取消不能变成继续执行模型步骤）。
 */
export function createAgentPreStepHook(
  gate: BackgroundPauseGate,
): BackgroundPreStepHook {
  return async function backgroundStepPause(payload, next) {
    const agent = payload?.agent;
    const sessionId = typeof agent === "string" ? agent : typeof agent?.id === "string" ? agent.id : undefined;
    const signal = payload?.signal;
    const outcome = await gate.enter({
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(signal === undefined ? {} : { signal }),
    });
    // 仅「未命中暂停」「resume 释放」「pending 超时撤销（尚未真正阻塞）」才原样返回下游 decision；
    // 取消 / 换 attempt（旧请求作废）/ 会话释放 / 卸载 / abort / 旧 timeout 结果一律阻断旧步骤。
    if (outcome === "not-paused") {
      return next();
    }
    if (outcome === "released" || outcome === "pending-timeout") {
      // 放行前复核：已被 abort 的步骤即便同时收到 resume/pending-timeout 也不得继续执行。
      if (signal !== undefined && signal.aborted) signal.throwIfAborted();
      return next();
    }
    if (outcome === "aborted" && signal !== undefined && signal.aborted) signal.throwIfAborted();
    const error = new Error("agent/pre-step aborted while paused at step boundary: " + outcome);
    error.name = "AbortError";
    throw error;
  };
}

/** 从控制表的 BackgroundPauseResumeInfo 取步骤边界注册所需的 resume 目标（接线人员可用）。 */
export function pauseTargetFromInfo(info: BackgroundPauseResumeInfo): BackgroundPauseTarget {
  return {
    taskId: info.taskId,
    jobId: info.jobId,
    ownerSessionId: info.ownerSessionId,
    attempt: info.attempt,
    ...(info.dispatchId === undefined ? {} : { dispatchId: info.dispatchId }),
    ...(info.childSessionId === undefined ? {} : { childSessionId: info.childSessionId }),
  };
  // 注：runId 不在 BackgroundPauseResumeInfo 中；步骤边界只按 childSessionId 精确匹配。
}
