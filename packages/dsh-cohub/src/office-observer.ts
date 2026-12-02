/**
 * 把 DelegateObserver 的 starting / bind / 终态事件写进 OfficeStore。
 *
 * 只做搬运：不做任何派发决策，不改变 delegate / delegate_batch 的返回与取消语义。
 * 所有写入都吞异常——观测失败绝不能让委派失败。
 *
 * 归属纪律（审查 P1-1）：
 * - 每条记录由「本次派发的唯一 dispatchId」精确定位，**绝不**按 (skill, attempt) 取队首；
 * - 同角色并发、逆序 bind、跨根会话并发、重复用户 task.id 都不会串记录；
 * - dispatchId 缺省（旧调用方 / 单发钩子未带）时才回落到 (skill, attempt) 键，保证兼容；
 * - 活动关联超过上限时给最旧记录补一条终态再释放，绝不静默丢弃尚存活的关联。
 */
import type {
  DelegateAttemptBindRecord,
  DelegateAttemptRecord,
  DelegateAttemptStartRecord,
  DelegateObserver,
} from "./delegate.ts";
import type { OfficeStore, OfficeTerminalStatus } from "./office-store.ts";

export interface OfficeObserverOptions {
  /** 默认团队 id（仅当事件里未带 teamId 时兜底；真实团队由派发方随事件传入）。 */
  teamId?: string;
  /** 根会话 id 兜底（记录里缺省时使用）。 */
  rootSessionId?: string;
}

interface ActiveRun {
  runId: string;
  bound: boolean;
}

/** 活动关联上限：超过时给最旧记录补终态，避免内存无界增长。 */
const MAX_ACTIVE = 500;

export function createOfficeObserver(
  store: OfficeStore,
  options: OfficeObserverOptions = {},
): DelegateObserver {
  const active = new Map<string, ActiveRun>();

  function keyOf(skill: string, attempt: number, dispatchId?: string): string {
    return typeof dispatchId === "string" && dispatchId !== "" ? dispatchId : skill + "#" + attempt;
  }

  function runIdFor(key: string): string | undefined {
    return active.get(key)?.runId ?? store.runIdFor(key);
  }

  function evictOverflow(): void {
    while (active.size > MAX_ACTIVE) {
      const first = active.keys().next();
      if (first.done === true) return;
      const key = first.value;
      const entry = active.get(key);
      active.delete(key);
      if (!entry) continue;
      try {
        // 补终态而不是丢弃：这些记录已在 store 里，静默丢弃会留下永不结束的 starting/running。
        store.finish(entry.runId, "failed", "observer: 活动关联溢出（超过 " + MAX_ACTIVE + " 条）");
      } catch {
        /* 观测失败不影响派发 */
      }
    }
  }

  return {
    ...(options.teamId === undefined ? {} : { teamId: options.teamId }),

    onAttemptStart(record: DelegateAttemptStartRecord): void {
      try {
        const root = record.rootSessionId || options.rootSessionId || "";
        if (root === "") return; // 拿不到根会话 → 不记录（绝不虚构会话）
        const key = keyOf(record.skill, record.attempt, record.dispatchId);
        const teamId = record.teamId ?? options.teamId;
        const runId = store.start({
          rootSessionId: root,
          role: record.skill,
          task: record.task,
          startedAt: record.startedAt,
          attemptKey: key,
          ...(teamId === undefined || teamId === "" ? {} : { teamId }),
          // 模型身份：只读元数据，store 侧还有一道白名单；缺省 = 不写该字段（向后兼容）。
          ...(record.model === undefined ? {} : { model: record.model }),
        });
        if (runId === "") return;
        active.set(key, { runId, bound: false });
        evictOverflow();
      } catch {
        /* 观测失败不影响派发 */
      }
    },

    onAttemptBind(record: DelegateAttemptBindRecord): void {
      try {
        if (record.childSessionId === "") return;
        const key = keyOf(record.skill, record.attempt, record.dispatchId);
        const runId = runIdFor(key);
        if (runId === undefined) return;
        store.bind(runId, record.childSessionId);
        const entry = active.get(key);
        if (entry) entry.bound = true;
      } catch {
        /* 观测失败不影响派发 */
      }
    },

    onAttempt(record: DelegateAttemptRecord): void {
      try {
        const key = keyOf(record.skill, record.attempt, record.dispatchId);
        let runId = runIdFor(key);
        if (runId === undefined) {
          // start 之前就失败（例如 guard 拒绝前的异常）：补一条本根会话的终态记录。
          const root = record.rootSessionId || options.rootSessionId || "";
          if (root === "") return;
          const teamId = record.teamId ?? options.teamId;
          runId = store.start({
            rootSessionId: root,
            role: record.skill,
            task: "",
            startedAt: record.startedAt,
            attemptKey: key,
            ...(teamId === undefined || teamId === "" ? {} : { teamId }),
            ...(record.model === undefined ? {} : { model: record.model }),
          });
          if (runId === "") return;
        }
        if (record.childSessionId !== "") store.bind(runId, record.childSessionId);
        // store.finish 幂等：迟到结果 / 重复上报都不会覆盖首次终态。
        store.finish(runId, record.outcome as OfficeTerminalStatus, record.stopReason);
        active.delete(key);
      } catch {
        /* 观测失败不影响派发 */
      }
    },
  };
}
