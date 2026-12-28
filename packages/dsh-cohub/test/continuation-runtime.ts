// node --no-warnings --test test/continuation-runtime.ts
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
// 直接验证 build 生成的 Host 入口；避免 Node 原生 TS loader 解析历史无扩展名依赖。
const { installContinuationRuntime } = await import(new URL("../lib/index.js", import.meta.url).href) as typeof import("../src/index.ts");
import type { BackgroundTasksService } from "../src/background-tasks.ts";
import type { PreparedContinuationToolPolicy } from "../src/continuation-tool-policy.ts";

type Handler = (...args: any[]) => void;
type SendOptions = { signal: AbortSignal };
const runtimes = new Set<{ dispose(): void }>();
afterEach(() => {
  for (const runtime of runtimes) runtime.dispose();
  runtimes.clear();
});
function fixture(policy: (ctx: any, childId: string) => PreparedContinuationToolPolicy = () => ({
  ok: true, mode: "resident", agentPreset: "readonly", applied: () => true, error: () => undefined, cleanup() {},
}), send?: (options: SendOptions) => string | Promise<string>) {
  const handlers = new Map<string, Set<Handler>>();
  const events: string[] = [];
  const owner = { id: "owner" };
  const agents = new Map([[owner.id, owner]]);
  const child = { id: "child" };
  const sends: [sender: unknown, childId: string, blocks: unknown[], options: SendOptions][] = [];
  let cleanups = 0;
  let releases = 0;
  const ctx = {
    get(name: string) { return name === "agents" ? { get: (id: string) => agents.get(id) } : name === "subagents" ? {
      async sendMessage(sender: unknown, childId: string, blocks: unknown[], options: SendOptions) {
        sends.push([sender, childId, blocks, options]);
        if (send) return send(options);
        return "real-message-id";
      },
    } : undefined; },
    on(name: string, fn: Handler) {
      events.push(name);
      const set = handlers.get(name) ?? new Set<Handler>(); set.add(fn); handlers.set(name, set);
      return () => set.delete(fn);
    },
  };
  let oldTask = { taskId: "task", ownerSessionId: "owner", childSessionId: "child", jobId: "old-job", state: "timeout", terminal: true };
  const registry = {
    get: (id: string) => id === "task" ? oldTask : undefined,
    claimParkedRun: () => ({ ok: true, childSessionId: "child" }),
    releaseParkedRun: () => { releases++; return { ok: true }; },
  } as unknown as BackgroundTasksService;
  const runtime = installContinuationRuntime(ctx, registry, (_ctx, childId) => {
    assert.equal(childId, "child");
    const result = policy(_ctx, childId);
    if (result.ok) {
      const cleanup = result.cleanup;
      return { ...result, cleanup() { cleanups++; cleanup(); } };
    }
    return result;
  });
  runtimes.add(runtime);
  const emit = (name: string, payload: unknown) => { for (const fn of handlers.get(name) ?? []) fn(payload); };
  return { runtime, events, emit, sends, owner, child, agents, registry, cleanups: () => cleanups, releases: () => releases, oldTask: () => oldTask, listeners: () => [...handlers.values()].reduce((sum, set) => sum + set.size, 0) };
}

test("订阅先行、真实事件完整串联取回正文且不改旧 job", async () => {
  const f = fixture();
  assert.deepEqual(f.events, ["subagent/start", "subagent/end", "agent/inbox/inserted", "agent/inbox/claimed", "agent/inbox/discarded"]);
  const resumed = await f.runtime.service.resume({ taskId: "task", ownerSessionId: "owner", message: "继续", idempotencyKey: "key" });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.record?.status, "pending");
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0][0], f.owner);
  assert.equal(f.sends[0][1], "child");
  assert.equal(f.sends[0][3].signal.aborted, false);
  f.emit("subagent/start", { runId: "new-run", provider: "local", parentSessionId: "owner", id: "child", local: true });
  f.emit("agent/inbox/inserted", { agent: f.child, message: { id: "real-message-id" } });
  f.emit("agent/inbox/claimed", { agent: f.child, message: { id: "real-message-id" }, turn: 3 });
  f.emit("subagent/end", { runId: "new-run", provider: "local", parentSessionId: "owner", id: "child", local: true, stopReason: "completed", lastAssistantMessage: [{ type: "text", text: "续作正文" }] });
  assert.equal(f.runtime.service.get("owner", resumed.continuationId!).status, "completed");
  assert.equal(f.runtime.service.read("owner", resumed.continuationId!, 0, 100).text, "续作正文");
  assert.deepEqual(f.oldTask(), { taskId: "task", ownerSessionId: "owner", childSessionId: "child", jobId: "old-job", state: "timeout", terminal: true });
  assert.equal(f.releases(), 1);
  assert.equal(f.cleanups(), 1);
  f.runtime.dispose();
  assert.equal(f.listeners(), 0);
  assert.equal(f.runtime.service.observe("subagent/start", {}).note, "disposed");
});

test("dispose 解绑事件；非 live sender 与缺策略均在发送前 fail-closed", async () => {
  const f = fixture();
  f.agents.delete("owner");
  const unavailable = await f.runtime.service.resume({ taskId: "task", ownerSessionId: "owner", message: "继续", idempotencyKey: "gone" });
  assert.equal(unavailable.code, "OWNER_UNAVAILABLE");
  assert.equal(f.sends.length, 0);
  f.agents.set("owner", f.owner);
  const denied = fixture(() => ({ ok: false, code: "NOT_RESUMABLE", reason: "无策略", cleanup() {} }));
  const refused = await denied.runtime.service.resume({ taskId: "task", ownerSessionId: "owner", message: "继续", idempotencyKey: "no-policy" });
  assert.equal(refused.code, "NOT_RESUMABLE");
  assert.equal(denied.sends.length, 0);
  denied.runtime.dispose();
  assert.equal(denied.emit("subagent/start", { runId: "late", provider: "local", parentSessionId: "owner", id: "child", local: true }), undefined);
  assert.equal(denied.runtime.service.observe("subagent/start", {}).note, "disposed");
});

test("send 返回前的真实事件不丢失；完成后幂等不重发、不改旧 result", async () => {
  const f = fixture(undefined, () => {
    f.emit("subagent/start", { runId: "early-run", provider: "local", parentSessionId: "owner", id: "child", local: true });
    f.emit("agent/inbox/inserted", { agent: f.child, message: { id: "real-message-id" } });
    f.emit("agent/inbox/claimed", { agent: f.child, message: { id: "real-message-id" }, turn: 1 });
    f.emit("subagent/end", { runId: "early-run", provider: "local", parentSessionId: "owner", id: "child", local: true, stopReason: "completed", lastAssistantMessage: [{ type: "text", text: "早到正文" }] });
    return "real-message-id";
  });
  const oldTask = structuredClone(f.oldTask());
  const input = { taskId: "task", ownerSessionId: "owner", message: "继续", idempotencyKey: "early" };
  const resumed = await f.runtime.service.resume(input);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.record?.status, "completed");
  assert.equal(f.runtime.service.read("owner", resumed.continuationId!, 0, 100).text, "早到正文");
  const repeated = await f.runtime.service.resume(input);
  assert.equal(repeated.reused, true);
  assert.equal(repeated.continuationId, resumed.continuationId);
  assert.equal(f.sends.length, 1);
  assert.equal(f.cleanups(), 1);
  assert.deepEqual(f.oldTask(), oldTask);
});

test("发送拒绝或策略未施加均 fail-closed 并清理钩子", async () => {
  const failed = fixture(undefined, () => { throw Object.assign(new Error("send failed"), { code: "SEND_FAILED" }); });
  const result = await failed.runtime.service.resume({ taskId: "task", ownerSessionId: "owner", message: "继续", idempotencyKey: "send-error" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "SEND_FAILED");
  assert.equal(failed.cleanups(), 1);
  assert.equal(failed.releases(), 1);
  const unapplied = fixture(() => ({ ok: true, mode: "cold", agentPreset: "readonly", applied: () => false, error: () => undefined, cleanup() {} }));
  const refused = await unapplied.runtime.service.resume({ taskId: "task", ownerSessionId: "owner", message: "继续", idempotencyKey: "unapplied" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "NOT_RESUMABLE");
  assert.equal(unapplied.cleanups(), 1);
  assert.equal(unapplied.releases(), 1);
});

test("dispose 中止在途 send、解绑事件且策略只清理一次", async () => {
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const f = fixture(undefined, ({ signal }) => new Promise<string>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    started();
  }));
  const pending = f.runtime.service.resume({ taskId: "task", ownerSessionId: "owner", message: "继续", idempotencyKey: "dispose" });
  await ready;
  f.runtime.dispose();
  f.runtime.dispose();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(f.sends[0][3].signal.aborted, true);
  assert.equal(f.listeners(), 0);
  assert.equal(f.cleanups(), 1);
  assert.equal(f.releases(), 1);
});
