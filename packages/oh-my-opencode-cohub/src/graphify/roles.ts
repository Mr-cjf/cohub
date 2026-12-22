/**
 * Graphify 角色策略（OpenCode 侧）
 *
 * 权限边界**不依赖模型自报，也不只看 agent 名字**：
 *   1. 查询（query / status）是只读能力：任何 cohub 角色都可用，身份不明时按只读处理；
 *   2. 手动刷新（refresh）会写 workspace 产物（graphify-out/），必须同时满足
 *      a) 身份来自宿主 context（`PortableToolContext.agent`）且属于写角色白名单；
 *      b) **最终生效权限**（用户 opencode.json / v2 agent 目录合并后的
 *         `permission.cohub_graph_refresh`）不是 deny，且可核实。
 *
 * 为什么需要 (b)：插件默认给写角色 `allow`，但用户可以在宿主配置里显式
 * `deny`（或把写角色覆盖成只读）——那个显式 deny 必须保留，不能被插件
 * 的键级修正改写回 allow。最终权限拿不到（宿主未提供配置来源）时保守拒绝，
 * 绝不「按默认批准」伪装成已核实。
 *
 * 角色名单刻意写死（与 .rules/05 的「权限由显式白名单维护」一致）：新增同角色变体
 * 必须同步这里，不依赖按名字前缀自动推断；自定义角色名即使被授予 allow 也只读。
 */

/** 可发起手动 refresh 的写角色（只读角色一律拒绝，见 refreshDecision） */
export const GRAPHIFY_WRITE_AGENTS: readonly string[] = ['co-fixer', 'co-designer'];

/** 需要「优先查图」引导的角色（六代码角色；其余角色不强行查图） */
export const GRAPHIFY_GUIDED_AGENTS: readonly string[] = [
  'co-explorer',
  'co-oracle',
  'co-librarian',
  'co-planner',
  'co-rule-project',
  'co-rule-app',
];

export type GraphifyRole = 'write' | 'readonly' | 'unknown';

/** 宿主权限取值（v1 `permission` / v2 `permissions[].effect` 的共同三态） */
export type GraphifyPermissionEffect = 'allow' | 'deny' | 'ask';

/** 身份来源：宿主 context 里是否存在非空 agent 字符串 */
export interface AgentIdentity {
  agent?: string | null;
}

/** 手动 refresh 判定结果（拒绝时必须带可原样回给模型的原因） */
export interface GraphifyRefreshDecision {
  allowed: boolean;
  reason?: string;
}

/**
 * 判定调用方角色。
 *
 * - 宿主给出非空 agent → 按白名单分 write / readonly；
 * - 宿主没给（undefined / null / 空串）→ unknown（不给任何写权限）。
 */
export function classifyAgent(identity: AgentIdentity | undefined): GraphifyRole {
  const agent = typeof identity?.agent === 'string' ? identity.agent.trim() : '';
  if (agent.length === 0) return 'unknown';
  return GRAPHIFY_WRITE_AGENTS.includes(agent) ? 'write' : 'readonly';
}

/** 只读查询：只读恒允许；unknown 也允许（query/status 不写盘） */
export function canQuery(_identity: AgentIdentity | undefined): boolean {
  return true;
}

/**
 * 手动刷新判定：**可信身份 + 最终权限**双条件。
 *
 * @param identity  宿主 context（`agent` 字段）
 * @param effective 合并后的最终权限；undefined 表示宿主未提供/无法核实
 */
export function refreshDecision(
  identity: AgentIdentity | undefined,
  effective: GraphifyPermissionEffect | undefined,
): GraphifyRefreshDecision {
  const agent = typeof identity?.agent === 'string' ? identity.agent.trim() : '';
  if (agent.length === 0) {
    return {
      allowed: false,
      reason:
        '无法核实调用方身份：宿主没有提供 agent 上下文，手动刷新（写索引）已拒绝。' +
        '可继续只读查询，或改由 co-fixer / co-designer 发起。',
    };
  }
  if (!GRAPHIFY_WRITE_AGENTS.includes(agent)) {
    return {
      allowed: false,
      reason:
        `角色 ${agent} 是只读角色：可以查询（cohub_graph_query / cohub_graph_status），` +
        '但不能手动刷新索引。需要新事实时请用 grep/read，或交由 co-fixer / co-designer 刷新。',
    };
  }
  if (effective === 'deny') {
    return {
      allowed: false,
      reason:
        `最终配置把 ${agent} 的 cohub_graph_refresh 设为 deny（用户显式拒绝或只读覆盖）：` +
        '手动刷新已拒绝。查询仍可用；需要新事实时请用 grep/read。',
    };
  }
  if (effective !== 'allow' && effective !== 'ask') {
    return {
      allowed: false,
      reason:
        `无法核实 ${agent} 的最终权限（宿主未提供合并后的配置来源）：保守拒绝手动刷新。` +
        '查询仍可用；需要新事实时请用 grep/read。',
    };
  }
  return { allowed: true };
}

/**
 * 手动刷新：返回拒绝原因（字符串）供工具层原样回给模型。
 *
 * 不要静默降级成「假装刷新成功」。
 */
export function refreshDenialReason(
  identity: AgentIdentity | undefined,
  effective?: GraphifyPermissionEffect,
): string | undefined {
  return refreshDecision(identity, effective).reason;
}

/** 该角色是否需要「优先查图」引导 */
export function isGuidedAgent(agent: string | undefined): boolean {
  return typeof agent === 'string' && GRAPHIFY_GUIDED_AGENTS.includes(agent.trim());
}

// ---------------------------------------------------------------------------
// 最终生效权限登记表
// ---------------------------------------------------------------------------

/**
 * agent → 最终权限。
 *
 * 写入方：
 * - v1 `config` hook：把 opencode.json 与插件默认**合并后**的值登记进来；
 * - v2 `setup`：从宿主 AgentEditor 上 `applyAgentDefinition` 之后的对象读回；
 * - 构造工具时先登记插件默认（`write → allow`、其余 `deny`），使配置 hook
 *   尚未运行时的行为与旧版一致；一旦拿到最终值就以最终值为准。
 *
 * 读取方：`tools/graphify.ts` 的 refresh 判定（进程级单例，按 agent 名分键；
 * 权限本身与 workspace 无关，故不需要按目录分区）。
 */
const effectiveRefreshPermissions = new Map<string, GraphifyPermissionEffect>();

/** 登记某 agent 的最终 refresh 权限（undefined = 无法核实，删除登记） */
export function setEffectiveRefreshPermission(
  agent: string,
  effect: GraphifyPermissionEffect | undefined,
): void {
  const name = typeof agent === 'string' ? agent.trim() : '';
  if (name.length === 0) return;
  if (effect === 'allow' || effect === 'deny' || effect === 'ask') {
    effectiveRefreshPermissions.set(name, effect);
  } else {
    effectiveRefreshPermissions.delete(name);
  }
}

/** 读取某 agent 的最终 refresh 权限（未登记 → undefined，调用方保守拒绝） */
export function getEffectiveRefreshPermission(
  agent: string | undefined,
): GraphifyPermissionEffect | undefined {
  const name = typeof agent === 'string' ? agent.trim() : '';
  if (name.length === 0) return undefined;
  return effectiveRefreshPermissions.get(name);
}

/** 测试用：清空登记表 */
export function resetEffectiveRefreshPermissions(): void {
  effectiveRefreshPermissions.clear();
}

/** 插件默认的 refresh 权限（未拿到宿主最终配置前的登记值） */
export function defaultRefreshPermissionFor(agent: string): GraphifyPermissionEffect {
  return GRAPHIFY_WRITE_AGENTS.includes(agent) ? 'allow' : 'deny';
}
