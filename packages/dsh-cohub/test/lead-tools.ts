// DSH 0.3 允许在 Agent 自身注册工具，模型还可能为面板参数补齐空串。
import assert from "node:assert/strict";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { apply, leadRegistry, timelineArgs } from "../src/lead-tools.ts";
import { makeToolRunContext } from "./types/test-stubs.ts";

const lead = { session: { header: { parentSession: "fork" } } };
const child = { session: { header: { origin: "subagent" } } };
const exec = makeToolRunContext();
const tools = new Map<string, ToolDefinition>();
const registry = leadRegistry({
  get: name => tools.get(name),
  getAll: () => [...tools.values()],
  register(tool) {
    tools.set(tool.name, tool);
    return () => { tools.delete(tool.name); };
  },
  include() { throw new Error("unexpected include"); },
});
function tool(name: string): ToolDefinition {
  return {
    name, description: name, parameters: {},
    output: { schema: { type: "object" }, render: () => [{ type: "text", text: "ok" }] },
    async execute(args, context) {
      assert.equal(context, exec);
      return args;
    },
  };
}

for (const name of ["delegate_batch", "timeline_reply", "cua_run_code", "read", "timeline_unknown"]) {
  registry.register(tool(name));
}
const original = tool("timeline_read");
const dispose = registry.register(original);
assert.deepEqual(registry.getAll(lead).map(t => t.name), ["delegate_batch", "timeline_reply", "read", "timeline_read"]);
assert.equal(registry.get("cua_run_code", lead), undefined);
assert.equal(registry.get("timeline_unknown", lead), undefined);
// 0.16.0：delegate 单发工具已从工具面移除 → 白名单里查不到
assert.equal(registry.get("delegate", lead), undefined);
assert.equal(registry.get("delegate_batch", lead), tools.get("delegate_batch"));
assert.equal(registry.get("timeline_reply", lead), tools.get("timeline_reply"));
assert.equal(registry.get("read", lead), tools.get("read"));
assert.equal(registry.get("timeline_read", child), original);
assert.equal(registry.get("read", child), tools.get("read"));
assert.deepEqual(registry.getAll(child), [...tools.values()]);

// DSH 的 ToolStep 检查查找结果与枚举结果是否为同一个对象。
const read = registry.get("timeline_read", lead)!;
assert.equal(registry.getAll(lead).find(t => t.name === read.name), read);
const padded = Object.freeze({ tree: "", task: " ", report: "", annotation: "", status: "unfinished", limit: 12 });
assert.deepEqual(await read.execute(padded, exec), { status: "unfinished", limit: 12 });
assert.equal(await original.execute(padded, exec), padded);
dispose();
assert.equal(registry.get("timeline_read", lead), undefined);
registry.register(tool("timeline_read"));
assert.notEqual(registry.get("timeline_read", lead), read);

assert.deepEqual(timelineArgs("timeline_pull", { tree: "\t", limit: 0 }), { limit: 0 });
assert.deepEqual(timelineArgs("timeline_tree", { action: "start", title: "跟踪", id: "", description: "" }),
  { action: "start", title: "跟踪" });
assert.deepEqual(timelineArgs("timeline_tree", { action: "select", title: "", id: "" }), { action: "select", id: "" });
assert.deepEqual(timelineArgs("timeline_tree", { action: "start", title: "" }), { action: "start", title: "" });
assert.deepEqual(timelineArgs("timeline_read", { tree: "", report: "r", annotation: "a" }), { report: "r", annotation: "a" });
const tasks = [{ id: "a", note: "", parent: null }];
assert.deepEqual(timelineArgs("timeline_tasks", { tree: "", tasks }), { tasks });
assert.equal(timelineArgs("timeline_reply", padded), padded);
// DSH 0.2 没有 setRoot，挂载时不能调用任何新版 API。
apply({ tools: {} });
console.log("PASS lead-tools");
