/**
 * 内核通用「会话身份」辅助：识别子代理会话 + 读取当前 agent 的组合预设 id。
 *
 * 这里只做只读身份解析，不依赖任何可选功能模块（T2 起重定向：task-panel / todo-gate /
 * lead-guard 等内核守卫从本文件取用，不再反向依赖 graphify-tools.ts）。
 * graphify-tools.ts 继续再导出这两个函数，Graphify 业务本身不变。
 */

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

/**
 * 取当前 agent 的 preset id：`agentPresets.composedPreset(agent.ctx)`，兜底 `presetForSession`。
 *
 * 只读探测，全部吞错：取不到返回 ""，调用方按「未知 preset」保守处理。
 * 该函数自 graphify-tools.ts 原样迁入（T2），语义不变。
 */
export function readComposedPresetId(ctx: any, agent: any): string {
  const readService = (): any => {
    try {
      const viaReflect = ctx?.reflect?.get?.("agentPresets", false);
      if (viaReflect) return viaReflect;
    } catch {
      /* 非 cordis 上下文（测试 stub）：继续走下面的 get */
    }
    try {
      const viaGet = typeof ctx?.get === "function" ? ctx.get("agentPresets") : undefined;
      if (viaGet) return viaGet;
    } catch {
      /* 服务缺失：视为不可用 */
    }
    try {
      const viaAgent = typeof agent?.ctx?.get === "function" ? agent.ctx.get("agentPresets") : undefined;
      if (viaAgent) return viaAgent;
    } catch {
      /* 同上 */
    }
    return undefined;
  };
  const presets = readService();
  if (!presets) return "";
  try {
    if (agent?.ctx !== undefined && typeof presets.composedPreset === "function") {
      const composed = presets.composedPreset(agent.ctx);
      if (typeof composed === "string" && composed.trim().length > 0) return composed.trim();
    }
  } catch {
    /* 取不到就落下一档 */
  }
  try {
    if (agent?.session !== undefined && typeof presets.presetForSession === "function") {
      const stored = presets.presetForSession(agent.session);
      if (typeof stored === "string" && stored.trim().length > 0) return stored.trim();
    }
  } catch {
    /* 兜底失败 → 空串，调用方按未知处理 */
  }
  return "";
}
