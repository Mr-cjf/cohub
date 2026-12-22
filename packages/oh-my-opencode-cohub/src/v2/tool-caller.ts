/**
 * v2 工具调用的「调用身份」补全。
 *
 * 背景：`council_session` 的专属契约要求调用身份**明确**是 `co-council`（见
 * `src/tools/council.ts`），身份缺失一律拒绝。1.x 宿主在 `tool.execute` 的
 * 上下文里直接给 `agent`；2.x 的工具上下文形状与 1.x 不完全一致，缺 `agent`
 * 时若原样传下去，真正的 `co-council` 也会被拒（功能回归）。
 *
 * 这里的策略是**只补不猜**：
 * - 上下文已有 `agent`（非空字符串）→ 原样使用，绝不改写；
 * - 缺 `agent` 但有 `sessionID` 且宿主能读会话 → 用会话绑定的 agent 补出；
 * - 读不到 / 读到空 / 宿主无该能力 → 保持缺失，交由工具层 fail-closed 拒绝。
 *
 * 任何情况下都不默认成 `co-council` 或任何放行身份。
 */

/** 工具上下文里与身份相关的最小形状（宿主形状不稳定，全部按 unknown 收） */
export interface ToolCallContextLike {
  agent?: unknown;
  sessionID?: unknown;
}

export interface ResolveCallerAgentDeps {
  /** 宿主 `ctx.session.get`；缺失表示无法读会话 */
  getSessionAgent?: (sessionID: string) => Promise<string | undefined>;
}

/**
 * 返回补全后的调用身份。
 * - 上下文里的 `agent` 非空白字符串 → 直接返回（含首尾空白，由工具层自行归一化）；
 * - 否则尝试从会话记录补出；补不出返回 `undefined`。
 */
export async function resolveCallerAgent(
  toolCtx: ToolCallContextLike | undefined,
  deps: ResolveCallerAgentDeps = {},
): Promise<string | undefined> {
  if (!toolCtx || typeof toolCtx !== 'object') return undefined;

  if (typeof toolCtx.agent === 'string' && toolCtx.agent.trim().length > 0) {
    return toolCtx.agent;
  }

  const sessionID =
    typeof toolCtx.sessionID === 'string' && toolCtx.sessionID.trim().length > 0
      ? toolCtx.sessionID.trim()
      : undefined;
  if (!sessionID) return undefined;
  if (typeof deps.getSessionAgent !== 'function') return undefined;

  try {
    const agent = await deps.getSessionAgent(sessionID);
    if (typeof agent === 'string' && agent.trim().length > 0) return agent;
  } catch {
    // 读不到身份就保持缺失，绝不伪造或默认放行
  }
  return undefined;
}

/**
 * 把补全后的身份写回一份**浅拷贝**的上下文（不修改宿主传入的对象）。
 * 补不出身份时不写 `agent` 字段，工具层照旧拒绝。
 */
export async function withResolvedCallerAgent(
  toolCtx: unknown,
  deps: ResolveCallerAgentDeps = {},
): Promise<Record<string, unknown>> {
  const copy: Record<string, unknown> =
    toolCtx && typeof toolCtx === 'object' ? { ...(toolCtx as Record<string, unknown>) } : {};
  const agent = await resolveCallerAgent(copy as ToolCallContextLike, deps);
  if (agent !== undefined && typeof copy.agent !== 'string') copy.agent = agent;
  return copy;
}
