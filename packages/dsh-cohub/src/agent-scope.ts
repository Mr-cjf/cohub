/**
 * 识别子代理会话，供调度工具与图工具共用。普通分支会话也可能有 parentSession。
 *
 * 判据与 delegate.ts 的深度守卫同源：header.origin === "subagent"，或任一深度候选 ≥ 1。
 * 读不到时按主代理处理。
 */
export function isSubagentSession(agent: any): boolean {
  const header = agent?.session?.header;
  if (header?.origin === "subagent") return true;
  const candidates = [header?.delegationDepth, agent?.options?.subagentDepth, agent?.session?.delegationDepth];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) return true;
  }
  return false;
}
