/**
 * 把 CoHub 生命周期服务（`cohubLifecycle`，协议 `cohub.lifecycle/1`）的
 * delegate/start → delegate/bind → delegate/end 事件写进 OfficeStore。
 *
 * 首期只支持 CoHub 委派事件：本插件不订阅宿主 subagents 服务、不钩挂 delegate 工具，
 * 只通过内核公开的版本化服务取事件；内核（dsh-cohub）不反向依赖本包。
 *
 * 只做搬运：不做任何派发决策，不改变 delegate / delegate_batch 的返回与取消语义。
 * 所有写入都吞异常——观测失败绝不能让委派失败。
 *
 * 归属纪律：
 * - 每条记录由「本次派发的唯一 dispatchId」精确定位，绝不按 (skill, attempt) 取队首；
 * - 同角色并发、逆序 bind、跨根会话并发、重复用户 task.id 都不会串记录；
 * - 未知 dispatchId 的 end 仍会发布（内核设计如此）→ 有根会话时补一条终态记录，
 *   拿不到根会话（也不虚构）时安静忽略，绝不抛错、绝不污染其它记录；
 * - 活动关联超过上限时给最旧记录补一条终态再释放，绝不静默丢弃尚存活的关联。
 */
import type { OfficeStore, OfficeTerminalStatus } from "./office-store.ts";

/** cohubLifecycle 服务的事件结构子集（本地声明，避免运行时依赖内核包）。 */
export interface OfficeLifecycleEventBase {
  readonly type?: string;
  readonly version?: number;
  readonly dispatchId?: string;
  readonly skill: string;
  readonly attempt: number;
  readonly teamId?: string;
  readonly model?: unknown;
}

export interface OfficeDelegateStartEvent extends OfficeLifecycleEventBase {
  readonly type: "delegate/start";
  readonly rootSessionId?: string;
  readonly parentSessionId?: string;
  readonly task?: string;
  readonly startedAt?: number;
}

export interface OfficeDelegateBindEvent extends OfficeLifecycleEventBase {
  readonly type: "delegate/bind";
  readonly childSessionId?: string;
  readonly boundAt?: number;
}

export interface OfficeDelegateEndEvent extends OfficeLifecycleEventBase {
  readonly type: "delegate/end";
  readonly rootSessionId?: string;
  readonly parentSessionId?: string;
  readonly task?: string;
  readonly childSessionId?: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly outcome: OfficeTerminalStatus;
  readonly stopReason?: string;
}

/** 订阅所需的最小生命周期服务形状（CohubLifecycleService 结构化兼容）。 */
export interface OfficeLifecycleSource {
  on(type: string, listener: (event: any) => void): () => void;
}

export interface OfficeObserverOptions {
  /** 默认团队 id（仅当事件里未带 teamId 时兜底；真实团队由派发方随事件传入）。 */
  teamId?: string;
  /** 根会话 id 兜底（事件里缺省时使用）。 */
  rootSessionId?: string;
}

export interface OfficeObserver {
  /**
   * 订阅 delegate/start、delegate/bind、delegate/end；重复调用会先退订旧的订阅。
   * 返回幂等退订函数（与 lifecycle.on 的返回约定一致）。
   */
  attach(lifecycle: OfficeLifecycleSource): () => void;
  /** 退订全部事件（幂等）；不改变 store 中已有记录。 */
  dispose(): void;
}

interface ActiveRun {
  runId: string;
  bound: boolean;
}

/** 活动关联上限：超过时给最旧记录补终态，避免内存无界增长。 */
const MAX_ACTIVE = 500;

const EVENT_START = "delegate/start";
const EVENT_BIND = "delegate/bind";
const EVENT_END = "delegate/end";

export function createOfficeObserver(
  store: OfficeStore,
  options: OfficeObserverOptions = {},
): OfficeObserver {
  const active = new Map<string, ActiveRun>();
  let detach: (() => void) | null = null;

  function keyOf(skill: unknown, attempt: unknown, dispatchId: unknown): string {
    return typeof dispatchId === "string" && dispatchId !== ""
      ? dispatchId
      : String(skill ?? "") + "#" + String(attempt ?? "");
  }

  function runIdFor(key: string): string | undefined {
    return active.get(key)?.runId ?? store.runIdFor(key);
  }

  function teamOf(event: OfficeLifecycleEventBase): string | undefined {
    return event.teamId ?? options.teamId;
  }

  function modelOf(event: OfficeLifecycleEventBase): Record<string, unknown> | undefined {
    return event.model === undefined || event.model === null
      ? undefined
      : (event.model as Record<string, unknown>);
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

  /** start 事件：根会话缺失时不记录（绝不虚构会话）。 */
  function onStart(event: OfficeDelegateStartEvent): void {
    try {
      if (!event || typeof event !== "object") return;
      const root = event.rootSessionId || options.rootSessionId || "";
      if (root === "") return;
      const key = keyOf(event.skill, event.attempt, event.dispatchId);
      const teamId = teamOf(event);
      const model = modelOf(event);
      // 同一 attemptKey 的重复 start（服务重放 / 重复通知）幂等跳过：复用已有活跃关联，
      // 不再新建第二条 run。否则旧 run 会永远停在 starting（end 只会结算最新那条）。
      if (active.has(key)) return;
      const runId = store.start({
        rootSessionId: root,
        role: String(event.skill ?? ""),
        task: String(event.task ?? ""),
        ...(typeof event.startedAt === "number" ? { startedAt: event.startedAt } : {}),
        attemptKey: key,
        ...(teamId === undefined || teamId === "" ? {} : { teamId }),
        // 模型身份：只读元数据，store 侧还有一道白名单；缺省 = 不写该字段（向后兼容）。
        ...(model === undefined ? {} : { model: model as any }),
      });
      if (runId === "") return;
      // store.start 按 attemptKey upsert：若已有记录（含活跃关联外的终态记录）则返回同一个
      // run id；这里只登记关联，不覆盖既有记录。
      active.set(key, { runId, bound: false });
      evictOverflow();
    } catch {
      /* 观测失败不影响派发 */
    }
  }

  /** bind 事件：只给已知记录绑定子会话；空 childSessionId 或未知 dispatchId 直接忽略。 */
  function onBind(event: OfficeDelegateBindEvent): void {
    try {
      if (!event || typeof event !== "object") return;
      const childSessionId = typeof event.childSessionId === "string" ? event.childSessionId : "";
      if (childSessionId === "") return;
      const key = keyOf(event.skill, event.attempt, event.dispatchId);
      const runId = runIdFor(key);
      if (runId === undefined) return;
      store.bind(runId, childSessionId);
      const entry = active.get(key);
      if (entry) entry.bound = true;
    } catch {
      /* 观测失败不影响派发 */
    }
  }

  /**
   * end 事件：终态。未知 dispatchId（没有 start 记录，例如 start 之前就失败，或服务重启后
   * 迟到的 end）→ 若事件带了根会话（或配置了兜底根会话）则补一条本根会话的终态记录，
   * 否则安静忽略。store.finish 幂等：迟到 / 重复上报不会覆盖首次终态。
   */
  function onEnd(event: OfficeDelegateEndEvent): void {
    try {
      if (!event || typeof event !== "object") return;
      const key = keyOf(event.skill, event.attempt, event.dispatchId);
      let runId = runIdFor(key);
      const teamId = teamOf(event);
      const model = modelOf(event);
      if (runId === undefined) {
        const root = event.rootSessionId || options.rootSessionId || "";
        if (root === "") return;
        runId = store.start({
          rootSessionId: root,
          role: String(event.skill ?? ""),
          task: String(event.task ?? ""),
          ...(typeof event.startedAt === "number" ? { startedAt: event.startedAt } : {}),
          attemptKey: key,
          ...(teamId === undefined || teamId === "" ? {} : { teamId }),
          ...(model === undefined ? {} : { model: model as any }),
        });
        if (runId === "") return;
      }
      const childSessionId = typeof event.childSessionId === "string" ? event.childSessionId : "";
      if (childSessionId !== "") store.bind(runId, childSessionId);
      store.finish(runId, event.outcome as OfficeTerminalStatus, event.stopReason);
      active.delete(key);
    } catch {
      /* 观测失败不影响派发 */
    }
  }

  function dispose(): void {
    const current = detach;
    detach = null;
    if (current) {
      try {
        current();
      } catch {
        /* 退订失败不影响关闭 */
      }
    }
  }

  function attach(lifecycle: OfficeLifecycleSource): () => void {
    dispose();
    const offs: Array<() => void> = [];
    const register = (type: string, listener: (event: any) => void): void => {
      try {
        const off = lifecycle.on(type, listener);
        if (typeof off === "function") offs.push(off);
      } catch {
        /* 单个事件订阅失败不影响其它事件 */
      }
    };
    register(EVENT_START, onStart);
    register(EVENT_BIND, onBind);
    register(EVENT_END, onEnd);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      if (detach === release) detach = null;
      for (const off of offs.splice(0)) {
        try {
          off();
        } catch {
          /* 退订失败不影响关闭 */
        }
      }
    };
    detach = release;
    return release;
  }

  return { attach, dispose };
}
