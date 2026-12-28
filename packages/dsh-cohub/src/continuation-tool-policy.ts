// 仅同进程保存实际委派工具策略；不持久化、不由 preset 反推权限、不保存 prompt/凭据。
export type ContinuationToolFilter = { allow?: string[]; deny?: string[] };

export interface ContinuationFilterHook {
  armed(): boolean;
  applied(): boolean;
  error(): unknown;
  dispose(): void;
}

export type PreparedContinuationToolPolicy = {
  readonly ok: true;
  readonly mode: "resident" | "cold" | "unrestricted";
  /** 仅供核对原组合；宿主负责恢复 preset，不能用它推导工具过滤。 */
  readonly agentPreset: string | undefined;
  readonly applied: () => boolean;
  readonly error: () => unknown;
  /** 只撤销本次监听，不解除已施加的 restrict。必须在 send 的 finally 调用。 */
  readonly cleanup: () => void;
} | {
  readonly ok: false;
  readonly code: "NOT_RESUMABLE";
  readonly reason: string;
  readonly cleanup: () => void;
};

interface Enforcement {
  arm(ctx: any, childId: string, filter: ContinuationToolFilter): ContinuationFilterHook;
  resident(ctx: any, childId: string): unknown;
  /** 必须原样施加；不得在拒绝时降级、求交集或放行全量工具。 */
  apply(ctx: any, childId: string, filter: ContinuationToolFilter): void;
}

interface Policy {
  childId: string;
  filter: ContinuationToolFilter | undefined;
  agentPreset: string | undefined;
  expiresAt: number | undefined;
}

const copyFilter = (filter: ContinuationToolFilter | undefined): ContinuationToolFilter | undefined =>
  filter === undefined ? undefined : {
    ...(filter.allow !== undefined ? { allow: [...filter.allow] } : {}),
    ...(filter.deny !== undefined ? { deny: [...filter.deny] } : {}),
  };
const denied = (reason: string): PreparedContinuationToolPolicy => ({
  ok: false, code: "NOT_RESUMABLE", reason, cleanup() {},
});

/** 有界策略表。运行期间不过期；result 结算/句柄释放后再保留完整 10 分钟窗口。 */
export class ContinuationToolPolicyStore {
  private readonly policies = new Map<string, Policy>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly enforcement: Enforcement;
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly reuseMs: number;

  constructor(enforcement: Enforcement, options: { now?: () => number; maxEntries?: number; reuseMs?: number } = {}) {
    this.enforcement = enforcement;
    this.now = options.now ?? Date.now;
    this.maxEntries = Math.max(1, options.maxEntries ?? 4096);
    this.reuseMs = Math.max(600_000, options.reuseMs ?? 600_000);
  }

  private prune(): void {
    const now = this.now();
    for (const [id, policy] of this.policies) {
      if (policy.expiresAt !== undefined && policy.expiresAt <= now) this.policies.delete(id);
    }
  }

  private schedule(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    let nearest = Infinity;
    for (const policy of this.policies.values()) nearest = Math.min(nearest, policy.expiresAt ?? Infinity);
    if (!Number.isFinite(nearest)) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.prune(); this.schedule(); },
      Math.min(2_147_483_647, Math.max(1, nearest - this.now())));
    this.timer.unref?.();
  }

  remember(childId: string, filter: ContinuationToolFilter | undefined, agentPreset: string | undefined) {
    this.prune();
    // 不驱逐仍在运行或仍在复用窗口内的旧记录；容量不足时拒绝新登记。
    if (this.policies.has(childId) || this.policies.size >= this.maxEntries) {
      throw Object.assign(new Error("无法保存原子代理工具策略：重复 childId 或同进程策略表容量已满"), { code: "NOT_RESUMABLE" });
    }
    const policy: Policy = { childId, filter: copyFilter(filter), agentPreset, expiresAt: undefined };
    this.policies.set(childId, policy);
    const current = () => this.policies.get(policy.childId) === policy;
    return {
      rebind: (id: string) => {
        if (!current() || id === policy.childId) return;
        if (this.policies.has(id)) throw new Error("子代理真实 childId 已绑定其他工具策略");
        this.policies.delete(policy.childId);
        policy.childId = id;
        this.policies.set(id, policy);
      },
      setFilter: (actual: ContinuationToolFilter | undefined) => { policy.filter = copyFilter(actual); },
      finish: () => {
        if (!current()) return;
        policy.expiresAt = Math.max(policy.expiresAt ?? 0, this.now() + this.reuseMs);
        this.schedule();
      },
      forget: () => { if (current()) this.policies.delete(policy.childId); this.schedule(); },
    };
  }

  prepare(ctx: any, childId: string): PreparedContinuationToolPolicy {
    this.prune();
    const policy = this.policies.get(childId);
    if (!policy) return denied("没有同进程保存的原工具策略（可能已过期、已重启或非本插件创建）；禁止续作或新建会话兜底");
    // undefined 是 remember 显式登记的「无额外裁剪」，不是查不到历史策略。
    if (policy.filter === undefined) return {
      ok: true, mode: "unrestricted", agentPreset: policy.agentPreset,
      applied: () => true, error: () => undefined, cleanup() {},
    };
    let hook: ContinuationFilterHook | undefined;
    try {
      // 必须先布防，再查 resident：覆盖检查后、send 前 child 被冷回收的窗口。
      hook = this.enforcement.arm(ctx, childId, copyFilter(policy.filter)!);
      if (!hook.armed()) throw new Error("无法布防可清理的 agent/created 钩子，不能保证冷恢复首步工具边界");
      const resident = this.enforcement.resident(ctx, childId);
      if (resident !== undefined && resident !== null) {
        this.enforcement.apply(ctx, childId, copyFilter(policy.filter)!);
      }
      const preparedHook = hook;
      return {
        ok: true, mode: resident == null ? "cold" : "resident", agentPreset: policy.agentPreset,
        applied: () => preparedHook.error() === undefined && (resident != null || preparedHook.applied()),
        error: () => preparedHook.error(),
        cleanup: () => preparedHook.dispose(),
      };
    } catch (error) {
      hook?.dispose();
      return denied("无法原样恢复工具策略，未允许发送：" + (error instanceof Error ? error.message : String(error)));
    }
  }
}
