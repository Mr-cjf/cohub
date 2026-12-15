// 仅由纯调度团队的 preset 挂载。DSH 0.3 的 restrict 只限制继承工具，
// 同一 Agent 上动态注册的工具（例如 cua_run_code）还会出现在模型请求中。
import * as pipeline from "@deepseek-ai/dsh-tools/pipeline";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { isSubagentSession } from "./agent-scope.ts";
import { LEAD_SCHEDULER_TOOL_ALLOW } from "./lead-tool-names.ts";

export const name = "cohub-lead-tools";
export const inject = ["tools", "systemPrompt"];

const allowed = new Set(LEAD_SCHEDULER_TOOL_ALLOW);
const optionalText: Record<string, readonly string[]> = {
  timeline_read: ["tree", "task", "report", "annotation", "status"],
  timeline_pull: ["tree"],
  timeline_tasks: ["tree"],
  timeline_tree: ["id", "title", "description"],
};

// 某些模型把省略的可选字符串补成 ""。只处理顶层的空占位符，保留必填字段、
// 互斥的非空选择器、未知 ID 以及任务补丁原文，交给 Timeline 自己校验。
export function timelineArgs(name: string, args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const input = args as Record<string, unknown>;
  let result = input;
  for (const key of optionalText[name] ?? []) {
    if (name === "timeline_tree" && (input.action === "select" ? key === "id" : key === "title")) continue;
    const value = input[key];
    if (typeof value !== "string" || value.trim()) continue;
    if (result === input) result = { ...input };
    delete result[key];
  }
  return result;
}

interface Registry {
  get(name: string, scope?: unknown): ToolDefinition | undefined;
  getAll(scope?: unknown): readonly ToolDefinition[];
  register(tool: ToolDefinition): () => void;
  include(source: Pick<Registry, "get" | "getAll">): () => void;
}

export function leadRegistry(base: Registry): Registry {
  // ToolStep 要求 get / getAll 返回同一对象。工具卸载再挂载时按新定义重新包装。
  const adapted = new WeakMap<ToolDefinition, ToolDefinition>();
  function view(tool: ToolDefinition): ToolDefinition {
    if (!Object.hasOwn(optionalText, tool.name)) return tool;
    let cached = adapted.get(tool);
    if (!cached) {
      cached = { ...tool, execute: (args, exec) => tool.execute(timelineArgs(tool.name, args), exec) };
      adapted.set(tool, cached);
    }
    return cached;
  }
  return {
    register: tool => base.register(tool),
    include: source => base.include(source),
    get(name, scope) {
      if (isSubagentSession(scope)) return base.get(name, scope);
      if (!allowed.has(name)) return undefined;
      const tool = base.get(name, scope);
      return tool && view(tool);
    },
    getAll(scope) {
      const all = base.getAll(scope);
      return isSubagentSession(scope) ? all : all.filter(tool => allowed.has(tool.name)).map(view);
    },
  };
}

export function apply(ctx: any): void {
  // 0.2 的 pipeline 没有 NativeToolRegistry，保留原 restrict + guard。
  if (typeof ctx.tools.setRoot !== "function") return;
  const Registry = Reflect.get(pipeline, "NativeToolRegistry");
  ctx.tools.setRoot(leadRegistry(new Registry("cohub dispatch lead")));
  ctx.on("system-prompt/assemble", async (_: unknown, context: any, next: () => Promise<any>) => {
    const prompt = await next();
    if (isSubagentSession(context.scope)) return prompt;
    return { ...prompt, sections: prompt.sections.filter((section: any) => section.name !== "computer-use:dsh-cua") };
  });
}
