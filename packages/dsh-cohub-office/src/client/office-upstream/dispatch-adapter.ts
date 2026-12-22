/**
 * 纯 runtime 适配器：把上游 `OfficeResult.effects`（尤其 `schedule`）统一递归
 * dispatch，并支持按任务代次（generation）与角色作用域取消。
 *
 * 这里没有 React / DOM / 定时器实现：时间源与定时器由 host 注入，因此
 * `test/office-upstream-bridge.ts` 可以用假时钟精确驱动，证明「不丢 effects」、
 * 「过期代次不执行」、「角色删除后其定时器取消」。这不是第二套状态机：
 * 状态推进全部仍交给上游 `reduceOffice` / `stepOffice`。
 */
import type {
  OfficeAction,
  OfficeEffect,
  OfficeResult,
  OfficeState,
} from "../../../vendor/claude-office/src/officeReducer";

/** 上游 `stepOffice` 的 dt 单位是 60fps 帧数（见 officeReducer stepOffice 文档）。 */
export const FRAME_MS = 1000 / 60;
/** 掉帧容忍上限：单帧最多补 6 帧（约 100ms），避免切回前台瞬移。 */
export const MAX_FRAMES = 6;

/** 毫秒 → 上游 dt（帧）。非数字/负数一律 0，避免 NaN 污染位置。 */
export function framesFromMs(elapsedMs: number, maxFrames = MAX_FRAMES): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
  return Math.min(maxFrames, elapsedMs / FRAME_MS);
}

export interface DispatchHost {
  reduce(state: OfficeState, action: OfficeAction): OfficeResult;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  /** 角色是否已被名册删除（删除后其 schedule 必须失效）。 */
  isRoleGone?(role: string | null): boolean;
  /** 每次结果落地后回调（渲染 / 家具状态等），不参与状态推进。 */
  onResult?(result: OfficeResult, generation: number): void;
}

export interface Dispatcher {
  getState(): OfficeState;
  setState(state: OfficeState): void;
  apply(result: OfficeResult): OfficeState;
  dispatch(action: OfficeAction): OfficeState;
  /** 新的任务代次：此前排队的 schedule 全部作废。 */
  bumpGeneration(): number;
  getGeneration(): number;
  /** 取消某个角色（roles 删除）名下所有排队 schedule。 */
  cancelRole(role: string): number;
  cancelAll(): void;
  pendingCount(): number;
}

export function actionRole(action: OfficeAction): string | null {
  const raw = action as unknown as { agentId?: string; agent?: { id?: string } };
  return raw.agentId ?? raw.agent?.id ?? null;
}

/**
 * 统一的 effects 出口：`schedule` 一定被接手（递归 dispatch，因此 schedule
 * 里再产生的 effects 也不会丢）；其余 kind 交给 `onEffect` 由调用方消费。
 */
export function createDispatcher(
  host: DispatchHost,
  initial: OfficeState,
  initialGeneration = 1,
): Dispatcher & { onEffect?: (effect: OfficeEffect, generation: number) => void } {
  let state = initial;
  let generation = initialGeneration;
  let disposed = false;
  const pending = new Set<{ handle: unknown; generation: number; role: string | null }>();

  function clearEntry(entry: { handle: unknown }): void {
    host.clearTimer(entry.handle);
  }

  function cancelWhere(predicate: (entry: { generation: number; role: string | null }) => boolean): number {
    let count = 0;
    for (const entry of [...pending]) {
      if (!predicate(entry)) continue;
      pending.delete(entry);
      clearEntry(entry);
      count += 1;
    }
    return count;
  }

  const api = {
    getState: () => state,
    setState(next: OfficeState) {
      state = next;
    },
    apply(result: OfficeResult): OfficeState {
      // 先落状态，再派发 effects：schedule 的回调总是基于最新状态。
      state = result.state;
      host.onResult?.(result, generation);
      for (const effect of result.effects) {
        if (effect.kind === "schedule") {
          const role = actionRole(effect.action);
          const entry = { handle: undefined as unknown, generation, role };
          pending.add(entry);
          entry.handle = host.setTimer(() => {
            pending.delete(entry);
            if (disposed || entry.generation !== generation) return;
            if (role && host.isRoleGone?.(role)) return;
            api.dispatch(effect.action);
          }, Math.max(0, effect.delayMs));
          continue;
        }
        api.onEffect?.(effect, generation);
      }
      return state;
    },
    dispatch(action: OfficeAction): OfficeState {
      return api.apply(host.reduce(state, action));
    },
    bumpGeneration(): number {
      generation += 1;
      cancelWhere(() => true);
      return generation;
    },
    getGeneration: () => generation,
    cancelRole(role: string): number {
      return cancelWhere((entry) => entry.role === role);
    },
    cancelAll(): void {
      disposed = true;
      cancelWhere(() => true);
    },
    pendingCount: () => pending.size,
    onEffect: undefined as undefined | ((effect: OfficeEffect, generation: number) => void),
  };
  return api;
}

/** `Omit<Record<string,T>, K>`：删除角色时清 meta / pendingStatus 用。 */
export function withoutKeys<T>(record: Record<string, T>, keys: Iterable<string>): Record<string, T> {
  const drop = new Set(keys);
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) if (!drop.has(key)) next[key] = value;
  return next;
}

export interface RosterPlan {
  add: string[];
  remove: string[];
}

/** roles 增删的最小 diff：新增走原生 spawn，删除释放原生 entity/座位。 */
export function planRosterSync(previous: Iterable<string>, roles: ReadonlyArray<{ id: string }>): RosterPlan {
  const before = new Set(previous);
  const after = new Set(roles.map((role) => role.id));
  return {
    add: [...after].filter((id) => !before.has(id)),
    remove: [...before].filter((id) => !after.has(id)),
  };
}
