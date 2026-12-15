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

/** 两代宿主共用的调度辅助工具。原生委派单独按队员名授权（v1 task / v2 subagent）。 */
export const CAPTAIN_SUPPORT_TOOLS = [
  'question', 'todowrite', 'close_job',
] as const;

/** 显式关闭旧宿主的常用工具开关，并让 v2 同名动作在权限求值时也受控。 */
export const CAPTAIN_WORK_TOOLS = [
  'read', 'grep', 'glob', 'list', 'lsp', 'webfetch', 'websearch', 'execute', 'council_session',
] as const;

/** 只对可选工具求值，沿用 OpenCode 的通配符和最后匹配优先顺序。 */
function optionalToolPermission(source: Record<string, unknown>, name: string): unknown {
  const lastMatch = (rules: unknown) => {
    if (!rules || typeof rules !== 'object') return rules;
    let result: unknown;
    for (const [pattern, value] of Object.entries(rules)) {
      // 工具名没有参数，宿主也允许末尾的「空格 + *」匹配无参数调用。
      const escaped = pattern.replace(/ \*$/, '').replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*+/g, '.*').replace(/\?/g, '.');
      if (new RegExp(`^${escaped}$`, process.platform === 'win32' ? 'i' : '').test(name)) result = value;
    }
    return result;
  };
  return lastMatch(source.permission) ?? (lastMatch(source.tools) === false ? 'deny' : 'allow');
}

/**
 * hooks.agent 和 config 合并后共用同一份规则。通配拒绝在前，唯一的例外是调度工具。
 * 不展开用户的任意工具授权，避免后置的通配模式或新装的 MCP 工具重新开放工作能力。
 */
export function applyCaptainScope(
  config: Record<string, unknown>,
  task: Record<string, 'allow' | 'deny'>,
  source: Record<string, unknown> = config,
): void {
  const permission: Record<string, unknown> = { '*': 'deny', bash: 'deny', edit: 'deny' };
  const tools: Record<string, boolean> = { '*': false, bash: false, edit: false, write: false, patch: false };
  for (const name of CAPTAIN_WORK_TOOLS) {
    permission[name] = 'deny';
    tools[name] = false;
  }
  for (const name of CAPTAIN_SUPPORT_TOOLS) {
    // 保留用户对交互、待办工具的限制，插件自有的调度工具沿用原有授权。
    const optional = name === 'question' || name === 'todowrite';
    permission[name] = optional ? optionalToolPermission(source, name) : 'allow';
    tools[name] = permission[name] !== 'deny';
  }
  permission.task = task;
  tools.task = true;
  config.permission = permission;
  config.tools = tools;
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
