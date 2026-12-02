/**
 * 队长委派边界（OpenCode）
 *
 * 用户原意：队长（co-orchestrator / co-orchestrator-gpt）不能创建智能体，
 * 只能把 `task` 委派给插件**静态注册**的队员。
 *
 * 真源：`src/index.ts` 里那一份 `agents` 数组（同一份注册数据），不另行手维护
 * 权限名单——新增/删除队员自动反映到权限，不会漏改。
 *
 * 队长 = `mode: 'primary'` 的两个 co-orchestrator 变体；
 * 队员 = `config.mode === 'subagent'` 的静态注册项（队长自身与任意外部代理都不纳入）。
 */

/** 两位队长（同角色变体，必须同时受同一限制） */
export const CAPTAIN_AGENTS = ['co-orchestrator', 'co-orchestrator-gpt'] as const;

export type CaptainName = (typeof CAPTAIN_AGENTS)[number];

/** 与 `src/index.ts` 的 agents 数组元素同形（允许扁平/嵌套两种历史形态） */
export interface AgentDefinitionLike {
  name: string;
  config?: Record<string, unknown>;
  [key: string]: unknown;
}

/** 取代理定义里的配置对象（与 v2/adapt.ts 的 resolveConfig 同语义） */
function configOf(agent: AgentDefinitionLike): Record<string, unknown> {
  if (agent.config && typeof agent.config === 'object') return agent.config;
  return agent as Record<string, unknown>;
}

/** 是否为队长（同角色变体集合，唯一判定入口） */
export function isCaptain(name: string): boolean {
  return (CAPTAIN_AGENTS as readonly string[]).includes(name);
}

/**
 * 从真实注册定义派生队员名单。
 *
 * 规则：
 * - 只收 `mode === 'subagent'` 的静态注册项（队长是 `primary`，天然排除）；
 * - 保持注册顺序并去重；
 * - 不读用户配置、不读工作区，因此不会把外部非队员混进来。
 */
export function listTeamMembers(agents: readonly AgentDefinitionLike[]): string[] {
  const out: string[] = [];
  for (const agent of agents) {
    if (!agent || typeof agent.name !== 'string' || agent.name.length === 0) continue;
    if (isCaptain(agent.name)) continue;
    if (configOf(agent).mode !== 'subagent') continue;
    if (!out.includes(agent.name)) out.push(agent.name);
  }
  return out;
}

/**
 * 生成队长专属的 `permission.task`（V1 有序映射）。
 *
 * OpenCode 的 task 权限按「最后匹配优先」判定，因此必须保持顺序：
 * 先 `'*': 'deny'` 封住任意（含虚构/外部）代理名，再逐个已注册队员 `allow`。
 *
 * 返回 `undefined` 表示当前没有可委派的队员（调用方仍写入通配 deny，不放开委派）。
 */
export function buildCaptainTaskPermission(
  agents: readonly AgentDefinitionLike[],
): Record<string, 'allow' | 'deny'> {
  const permission: Record<string, 'allow' | 'deny'> = { '*': 'deny' };
  for (const member of listTeamMembers(agents)) {
    permission[member] = 'allow';
  }
  return permission;
}
