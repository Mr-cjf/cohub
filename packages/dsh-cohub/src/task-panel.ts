import { isSubagentSession } from "./graphify-tools.ts";

/** 按当前代理实际可见的写入工具选择面板。宿主可能只对某个会话隐藏 Todo。 */
export function taskPanelFor(agent: any): "timeline" | "todo" | undefined {
  if (!agent || isSubagentSession(agent)) return;
  const tools = agent.ctx?.tools;
  if (typeof tools?.get !== "function") return;
  if (tools.get("timeline_tasks", agent)) return "timeline";
  if (tools.get("todo_write", agent)) return "todo";
}
