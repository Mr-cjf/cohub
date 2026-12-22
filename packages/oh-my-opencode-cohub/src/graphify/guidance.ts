/**
 * Graphify 角色引导（集中一处，六代码角色共用模板）
 *
 * 设计取舍：
 *   - 只在**插件启用且角色命中**时注入一小段（disabled 时零影响）；
 *   - 措辞统一「优先、但不强制」：图只是加速器，已知文件直接 read，失败/过期/无命中
 *     一律回退 grep/read；
 *   - 只读角色明确「不能手动刷新」，写角色明确「只有需要新事实才刷」；
 *   - 主调度（co-orchestrator*）与纯规则研究不强行查图，避免把调度步骤拖成索引操作。
 *
 * 这段文本是**提示**而非权限：真正的权限在 tools/graphify.ts 的 refresh 拒绝逻辑
 * 与 index.ts 的 agent permission 白名单两处硬拦。
 */

/** 只读角色共用模板（explorer / oracle / librarian / planner / rule-*） */
export const GRAPHIFY_READONLY_GUIDANCE = [
  '## 图查询（cohub_graph_query，只读加速器）',
  '- 查符号定义 / 引用 / 调用关系 / 改动影响面时，**优先**先跑 `cohub_graph_query`（一次一问，问题带上符号或文件限定名）。',
  '- 已知确切文件路径时直接 `read`，不要为了「先查图」绕路。',
  '- 图**不是**完整、也不保证最新：结果为空、报错、或与源码冲突时，立即回退 `grep` / `read`，不要反复重试。',
  '- 你是只读角色：**不要**手动刷新索引（`cohub_graph_refresh` 会被拒绝）；需要新事实时用 grep/read。',
  '- `cohub_graph_status` 只报告索引是否存在，不建图、不保证内容最新。',
].join('\n');

/** 写角色共用模板（fixer / designer） */
export const GRAPHIFY_WRITE_GUIDANCE = [
  '## 图查询（cohub_graph_query / cohub_graph_refresh）',
  '- 改动前查影响面：优先 `cohub_graph_query`（谁调用 / 谁引用 / 依赖方向），再决定动哪里。',
  '- 已知确切文件时直接 `read`；图结果为空、报错或与源码冲突时回退 `grep` / `read`。',
  '- 只有**确实需要新事实**（刚改了大量文件、查询明显对不上代码）才调 `cohub_graph_refresh`（默认增量，无图才首建）。不要每次任务都刷新。',
  '- 手动刷新是写操作：仅 co-fixer / co-designer 可用；主调度与只读角色不可调用。',
].join('\n');

/** 需要注入的角色（与 roles.ts 的 GRAPHIFY_GUIDED_AGENTS 同步） */
export const GRAPHIFY_GUIDED_AGENT_PROMPTS: Record<string, string> = {
  'co-explorer': GRAPHIFY_READONLY_GUIDANCE,
  'co-oracle': GRAPHIFY_READONLY_GUIDANCE,
  'co-librarian': GRAPHIFY_READONLY_GUIDANCE,
  'co-planner': GRAPHIFY_READONLY_GUIDANCE,
  'co-rule-project': GRAPHIFY_READONLY_GUIDANCE,
  'co-rule-app': GRAPHIFY_READONLY_GUIDANCE,
  'co-fixer': GRAPHIFY_WRITE_GUIDANCE,
  'co-designer': GRAPHIFY_WRITE_GUIDANCE,
};

/** 取某角色的引导文本（未命中返回 undefined，调用方据此跳过注入） */
export function guidanceForAgent(agent: string | undefined): string | undefined {
  if (typeof agent !== 'string') return undefined;
  return GRAPHIFY_GUIDED_AGENT_PROMPTS[agent.trim()];
}
