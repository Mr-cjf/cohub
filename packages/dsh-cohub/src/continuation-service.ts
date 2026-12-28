// Host 内部续作协调器（未接工具/事件总线）：复用原 child，绝不创建 activation 或改写旧 job。
import { ContinuationError } from "./background-continuation.ts";
import type {
  ContinuationRecord, ContinuationSendRequest, ContinuationTracker,
} from "./background-continuation.ts";
import type { BackgroundTasksService, BackgroundTaskSnapshot } from "./background-tasks.ts";

export interface ContinuationResumeInput {
  readonly taskId: string;
  /** 由工具执行上下文注入的真实 owner，不能使用模型自报身份。 */
  readonly ownerSessionId: string;
  readonly message: string;
  readonly idempotencyKey: string;
}

export interface ContinuationServiceFailure {
  readonly code: string;
  readonly reason: string;
}

export interface ContinuationResumeResult {
  /** 只代表续作受理/投递，不代表完成；结果以 record.status 为准。 */
  readonly ok: boolean;
  readonly taskId: string;
  readonly code?: string;
  readonly reason?: string;
  readonly reused?: boolean;
  readonly continuationId?: string;
  readonly record?: ContinuationRecord;
  /** 窗口收口诊断；已投递时不代表发送失败，不能据此重发。 */
  readonly releaseFailure?: ContinuationServiceFailure;
}

export interface ContinuationServiceOptions<Sender extends { readonly id: string }> {
  readonly registry: Pick<BackgroundTasksService, "get" | "claimParkedRun" | "releaseParkedRun">;
  readonly tracker: ContinuationTracker;
  readonly resolveLiveSender: (ownerSessionId: string) => Sender | undefined | Promise<Sender | undefined>;
  /** 必须返回原生 sendMessage 的真实 MessageId。 */
  readonly send: (sender: Sender, request: ContinuationSendRequest) => string | Promise<string>;
  /** 可在接线时恢复原工具过滤；省略不代表已经恢复，也不在此模块模拟恢复。 */
  readonly beforeSend?: (sender: Sender, request: ContinuationSendRequest, task: BackgroundTaskSnapshot) => void | Promise<void>;
}

export interface ContinuationService {
  resume(input: ContinuationResumeInput): Promise<ContinuationResumeResult>;
  get: ContinuationTracker["get"];
  result: ContinuationTracker["get"];
  read: ContinuationTracker["read"];
  observe: ContinuationTracker["observe"];
  /** 释放本模块拥有的 tracker；registry 的生命周期仍由 Host 管理。 */
  dispose(): void;
}

function failure(error: unknown): ContinuationServiceFailure {
  const code = error instanceof ContinuationError ? error.code
    : typeof (error as { code?: unknown })?.code === "string"
      ? (error as { code: string }).code : "INTERNAL_ERROR";
  return { code, reason: error instanceof Error ? error.message : String(error) };
}

function denied(code: string, reason: string): Error & { code: string } {
  return Object.assign(new Error(reason), { code });
}

export function createContinuationService<Sender extends { readonly id: string }>(
  options: ContinuationServiceOptions<Sender>,
): ContinuationService {
  const { registry, tracker } = options;
  let disposed = false;

  function assertActive(): void {
    if (disposed) throw new ContinuationError("DISPOSED", "续作协调器已释放");
  }

  function taskFor(taskId: string, ownerSessionId: string): BackgroundTaskSnapshot {
    const task = registry.get(taskId);
    if (!task) throw denied("NOT_FOUND", "未找到后台任务");
    if (task.ownerSessionId !== ownerSessionId) throw denied("UNAUTHORIZED", "只有实际任务 owner 可以续作");
    if (!task.childSessionId) throw denied("INVALID_STATE", "任务未绑定可复用的 childSessionId");
    if (task.reusable?.childSessionId && task.reusable.childSessionId !== task.childSessionId) {
      throw denied("CONFLICT", "任务 child 与 parked child 不一致");
    }
    return task;
  }

  async function resume(input: ContinuationResumeInput): Promise<ContinuationResumeResult> {
    const taskId = typeof input?.taskId === "string" ? input.taskId : "";
    try {
      assertActive();
      const { ownerSessionId, message, idempotencyKey } = input ?? {};
      if (!taskId.trim()) throw denied("INVALID_ARGUMENT", "taskId 必须是非空字符串");
      if (typeof ownerSessionId !== "string" || !ownerSessionId.trim()) {
        throw denied("UNAUTHORIZED", "缺少执行上下文注入的 ownerSessionId");
      }
      if (typeof message !== "string" || !message.trim()) throw denied("INVALID_ARGUMENT", "续作消息不能为空");
      if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
        throw denied("INVALID_ARGUMENT", "idempotencyKey 必须是非空字符串");
      }
      const task = taskFor(taskId, ownerSessionId);
      const childSessionId = task.childSessionId!;
      let dispatchFailure: ContinuationServiceFailure | undefined;
      let releaseFailure: ContinuationServiceFailure | undefined;

      // 幂等与 child 互斥完全交给 tracker；新请求才会执行回调，重复请求不会 claim park。
      // key 沿用 tracker 的全局幂等语义：owner/child/message 任一不同即 CONFLICT。
      const begun = await tracker.begin({ ownerSessionId, childSessionId, message, idempotencyKey }, async (request) => {
        let claimed = false;
        let sent = false;
        try {
          assertActive();
          const sender = await options.resolveLiveSender(ownerSessionId);
          assertActive();
          if (!sender) throw denied("OWNER_UNAVAILABLE", "无法解析任务 owner 的 live sender，未发送");
          if (sender.id !== ownerSessionId) throw denied("UNAUTHORIZED", "解析到的 live sender 不是实际 owner");
          const current = taskFor(taskId, ownerSessionId);
          if (current.childSessionId !== childSessionId) throw denied("CONFLICT", "续作登记后任务 child 已变化");
          const claim = await registry.claimParkedRun({ taskId, ownerSessionId });
          if (!claim.ok) throw denied(claim.code ?? "INVALID_STATE", claim.reason ?? "无法认领可复用窗口");
          claimed = true;
          assertActive();
          if (claim.childSessionId !== childSessionId) throw denied("CONFLICT", "认领返回的 child 与任务绑定不一致");
          await options.beforeSend?.(sender, request, current);
          assertActive();
          const messageId = await options.send(sender, request);
          if (typeof messageId !== "string" || !messageId.trim() || messageId.length > 512) {
            throw denied("SEND_FAILED", "send 未返回有效的真实 messageId，不能确认投递");
          }
          sent = true;
          return messageId;
        } catch (error) {
          dispatchFailure = failure(error);
          throw error;
        } finally {
          if (claimed) {
            try {
              const released = await registry.releaseParkedRun({ taskId, ownerSessionId, outcome: sent ? "sent" : "failed" });
              if (!released.ok) throw denied(released.code ?? "INVALID_STATE", released.reason ?? "窗口收口被拒绝");
            } catch (error) {
              releaseFailure = {
                code: "RELEASE_FAILED",
                reason: `${sent ? "消息已送达，勿重发；" : ""}可复用窗口收口失败：${failure(error).reason}`,
              };
              // 真实投递不可回滚：必须让 tracker 获得 messageId 并关联早到事件。
              if (!sent) {
                dispatchFailure = releaseFailure;
                throw denied(dispatchFailure.code, dispatchFailure.reason);
              }
            }
          }
        }
      });
      const { record, reused } = begun;
      // tracker 会把发送异常登记为 error，而不是抛出；必须解释真实状态，不能谎报成功。
      const rejected = dispatchFailure ?? (record.status === "error" || record.status === "empty" || record.status === "timeout"
        ? { code: record.error?.code ?? record.status, reason: record.error?.message ?? "续作未产生可用结果" }
        : undefined);
      return Object.freeze({
        ok: rejected === undefined, taskId, reused, continuationId: record.continuationId, record,
        ...(rejected ?? {}),
        ...(releaseFailure === undefined ? {} : { releaseFailure }),
      });
    } catch (error) {
      return Object.freeze({ ok: false, taskId, ...failure(error) });
    }
  }

  const get: ContinuationTracker["get"] = (owner, id) => tracker.get(owner, id);
  const read: ContinuationTracker["read"] = (owner, id, offset, limit) => tracker.read(owner, id, offset, limit);
  const observe: ContinuationTracker["observe"] = (type, payload) => tracker.observe(type, payload);
  return Object.freeze({
    resume,
    get,
    result: get,
    read,
    observe,
    dispose() {
      if (disposed) return;
      disposed = true;
      tracker.dispose();
    },
  });
}
