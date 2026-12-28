// node --no-warnings --test test/delegate-control-continuation.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDelegateControlTool, type DelegateContinuationService } from "../src/delegate-control.ts";
import { createContinuationTracker, type ContinuationRecord } from "../src/background-continuation.ts";
import type { BackgroundTasksService } from "../src/background-tasks.ts";

function fixture(withContinuation = true) {
  const agent = (id: string, parentSession?: string) => ({ id, session: { id, header: { id, parentSession } } });
  const parent = agent("parent");
  const owner = agent("owner", parent.id);
  const outsider = agent("outsider");
  const agents = new Map([parent, owner, outsider].map((a) => [a.id, a]));
  const ctx = { get: (name: string) => name === "agents" ? agents : undefined };
  let state = "timeout";
  const snapshot = () => ({
    taskId: "task", jobId: "job", childSessionId: "child", ownerSessionId: owner.id,
    parentSessionId: owner.id, origin: "delegate_batch", skill: "co-fixer", title: "续作工具测试",
    state, terminal: state !== "running" && state !== "paused", attempt: 1, directionVersion: 1, createdAt: 1, updatedAt: 2,
  });
  const calls: { name: string; input: any }[] = [];
  const background = {
    get: (id: string) => id === "task" ? snapshot() : undefined,
    findByJobId: (id: string) => id === "job" ? snapshot() : undefined,
    resume: async (input: any) => { calls.push({ name: "legacy-resume", input }); state = "running"; return { ok: true, state }; },
    readResult: async (...input: any[]) => {
      calls.push({ name: "legacy-result", input });
      return { text: "旧正文", offset: 0, nextOffset: 9, total: 9, hasMore: false };
    },
  } as unknown as BackgroundTasksService;
  let record: ContinuationRecord = {
    continuationId: "cont", ownerSessionId: owner.id, childSessionId: "child", idempotencyKey: "key",
    messageFingerprint: "内部指纹", messageBytes: 6, status: "pending", claimed: false, createdAt: 3, updatedAt: 4,
  };
  const continuation: DelegateContinuationService = {
    async resume(input) {
      calls.push({ name: "continuation-resume", input });
      return { ok: true, taskId: input.taskId, continuationId: record.continuationId, record, reused: false };
    },
    get(ownerId, id) {
      calls.push({ name: "continuation-get", input: [ownerId, id] });
      if (ownerId !== owner.id) throw Object.assign(new Error("禁止泄露 /private/path"), { code: "UNAUTHORIZED" });
      if (id !== record.continuationId) throw Object.assign(new Error("不存在 /private/path"), { code: "NOT_FOUND" });
      return record;
    },
    read(ownerId, id, offset, limit) {
      calls.push({ name: "continuation-read", input: [ownerId, id, offset, limit] });
      return { text: "续", offset, nextOffset: offset + 3, total: 6, hasMore: true, truncated: false, originalBytes: 6 };
    },
  };
  const tool = createDelegateControlTool(ctx, { backgroundTasks: background, ...(withContinuation ? { continuationService: continuation } : {}) });
  const run = (args: any, caller: any = owner) => tool.execute(args, { agent: caller });
  return { calls, continuation, background, ctx, owner, parent, outsider, run, tool,
    setState(value: string) { state = value; }, setStatus(status: ContinuationRecord["status"]) { record = { ...record, status }; } };
}

test("真实 tool.execute：无 message 的 resume 保持原暂停恢复入参与状态提示", async () => {
  const f = fixture(false);
  f.setState("paused");
  const out = await f.run({ action: "resume", taskId: "task", reason: "恢复" });
  assert.equal(out.ok, true);
  assert.equal(out.state, "running");
  assert.match(out.notice, /已恢复运行/);
  assert.deepEqual(f.calls, [{ name: "legacy-resume", input: { taskId: "task", actorSessionId: "owner", reason: "恢复" } }]);
});

test("显式 resume 用 taskId/jobId 定位，仅透传 exec 身份与必需载荷，返回 pending 而非旧终态", async () => {
  for (const locator of [{ taskId: "task" }, { jobId: "job" }]) {
    const f = fixture();
    const out = await f.run({ action: "resume", ...locator, message: "  继续完成  ", idempotencyKey: "key", ownerSessionId: "伪造", actorSessionId: "伪造", childSessionId: "伪造" });
    assert.deepEqual(f.calls, [{ name: "continuation-resume", input: { taskId: "task", ownerSessionId: "owner", message: "  继续完成  ", idempotencyKey: "key" } }]);
    assert.deepEqual(out, { ok: true, action: "resume", taskId: "task", callerSessionId: "owner", authorizedAs: "owner", continuationId: "cont", childSessionId: "child", status: "pending", pending: true, reused: false });
    assert.ok(!JSON.stringify(out).includes("内部指纹"));
    assert.ok(!("state" in out));
    assert.ok(!("terminal" in out));
  }
});

test("未注入续作 service 时 resume/result 明确能力拒绝，不走旧通道", async () => {
  const f = fixture(false);
  for (const args of [
    { action: "resume", taskId: "task", message: "继续", idempotencyKey: "key" },
    { action: "result", continuationId: "cont" },
  ]) assert.equal((await f.run(args)).code, "CAPABILITY_UNAVAILABLE");
  assert.deepEqual(f.calls, []);
});

test("message/key 空白、缺失、错类型必须拒绝，不生成幂等键或退回暂停恢复", async () => {
  const f = fixture();
  for (const params of [
    { message: "继续" }, { message: "继续", idempotencyKey: " " },
    { message: "", idempotencyKey: "key" }, { message: " \n" }, { idempotencyKey: "key" },
  ]) assert.equal((await f.run({ action: "resume", taskId: "task", ...params })).code, "CONFLICT");
  // 真实 defineTool 在进入业务 execute 之前按 DSL 拒绝错类型。
  for (const params of [{ message: null }, { message: 3 }, { message: "继续", idempotencyKey: 3 }]) {
    await assert.rejects(() => f.run({ action: "resume", taskId: "task", ...params }), { code: "INVALID_ARGS" });
  }
  assert.deepEqual(f.calls, []);
});

test("显式续作拒绝祖先、外人及模型自报 owner；普通祖先 resume 不受影响", async () => {
  const f = fixture();
  for (const caller of [f.parent, f.outsider, undefined]) {
    const out = await f.tool.execute({ action: "resume", taskId: "task", message: "继续", idempotencyKey: "key", ownerSessionId: "owner" }, { agent: caller });
    assert.equal(out.code, "UNAUTHORIZED");
  }
  assert.equal(f.calls.length, 0);
  assert.equal((await f.run({ action: "resume", taskId: "task" }, f.parent)).ok, true);
  assert.equal(f.calls[0].name, "legacy-resume");
});

test("continuation result 只读新 service，传真实身份与分页，不要求旧任务 completed", async () => {
  const f = fixture();
  f.setStatus("completed");
  const out = await f.run({ action: "result", continuationId: "cont", offset: 3, limit: 4, ownerSessionId: "伪造" });
  assert.equal(out.ok, true);
  assert.equal(out.text, "续");
  assert.equal(out.pending, false);
  assert.equal(out.childSessionId, "child");
  assert.equal(out.nextOffset, 6);
  assert.equal(out.total, 6);
  assert.equal(out.hasMore, true);
  assert.deepEqual(f.calls, [{ name: "continuation-get", input: ["owner", "cont"] }, { name: "continuation-read", input: ["owner", "cont", 3, 4] }]);
});

test("continuationId 与 taskId/jobId 混用一律 CONFLICT，不存在或错配也不读取正文", async () => {
  const f = fixture();
  f.setStatus("completed");
  for (const locator of [
    { taskId: "task" }, { jobId: "job" },
    { taskId: "missing-task" }, { jobId: "missing-job" },
    { taskId: "task", jobId: "job" },
    { taskId: "missing-task", jobId: "missing-job" },
    { taskId: "task", jobId: "missing-job" },
    { taskId: "missing-task", jobId: "job" },
    { taskId: "" }, { jobId: " " },
  ]) {
    const out = await f.run({ action: "result", continuationId: "cont", ...locator });
    assert.equal(out.ok, false, JSON.stringify(locator));
    assert.equal(out.code, "CONFLICT", JSON.stringify(locator));
    assert.match(out.reason, /continuationId.*taskId.*jobId.*互斥/);
    assert.ok(!("text" in out));
  }
  assert.deepEqual(f.calls, []);
});

test("continuation result pending/失败状态不读正文，不伪造 completed", async () => {
  const f = fixture();
  for (const status of ["dispatching", "pending", "empty", "error", "timeout"] as const) {
    f.setStatus(status);
    const out = await f.run({ action: "result", continuationId: "cont" });
    assert.equal(out.ok, false);
    assert.equal(out.status, status);
    assert.equal(out.pending, status === "pending" || status === "dispatching");
    assert.equal(out.code, out.pending ? "NOT_READY" : "NO_RESULT");
  }
  assert.ok(f.calls.every((call) => call.name === "continuation-get"));
});

test("continuation result 精确 owner 隔离，祖先不能代读，异常不泄露正文路径", async () => {
  const f = fixture();
  f.setStatus("completed");
  for (const caller of [f.parent, f.outsider]) {
    const out = await f.run({ action: "result", continuationId: "cont", ownerSessionId: "owner", actorSessionId: "owner" }, caller);
    assert.equal(out.code, "UNAUTHORIZED");
    assert.ok(!JSON.stringify(out).includes("/private/path"));
    assert.ok(!("childSessionId" in out));
  }
  assert.equal((await f.run({ action: "result", continuationId: "unknown" })).code, "NOT_FOUND");
  assert.ok(f.calls.every((call) => call.name === "continuation-get"));
});

test("continuation result 参数拒绝：空 id、非法分页、路径、批次", async () => {
  const f = fixture();
  for (const args of [
    { continuationId: " " }, { offset: -1 }, { offset: 0.5 }, { limit: 3 }, { limit: 8193 },
    { path: "/private/path" }, { locator: "file" }, { batchId: "batch" }, { itemId: "item" },
  ]) assert.equal((await f.run({ action: "result", continuationId: "cont", ...args })).code, "CONFLICT");
  assert.deepEqual(f.calls, []);
});

test("普通 taskId/jobId result 保持旧正文、分页默认值与祖先授权", async () => {
  for (const locator of [{ taskId: "task" }, { jobId: "job" }]) {
    const f = fixture();
    f.setState("completed");
    const out = await f.run({ action: "result", ...locator }, f.parent);
    assert.equal(out.ok, true);
    assert.equal(out.text, "旧正文");
    assert.equal(out.authorizedAs, "ancestor");
    assert.ok(!("continuationId" in out));
    assert.deepEqual(f.calls, [{ name: "legacy-result", input: ["task", 0, 4096] }]);
  }
});

test("续作 service 拒绝/异常不谎报 pending 或 completed、不泄露内部异常", async () => {
  const f = fixture();
  f.continuation.resume = async () => ({ ok: false, taskId: "task", code: "CHILD_BUSY", reason: "/private/path" });
  const args = { action: "resume", taskId: "task", message: "继续", idempotencyKey: "key" };
  const rejected = await f.run(args);
  assert.equal(rejected.code, "CHILD_BUSY");
  assert.ok(!("pending" in rejected));
  f.continuation.resume = async () => { throw new Error("/private/path"); };
  assert.equal((await f.run(args)).code, "INVALID_STATE");
  assert.ok(!JSON.stringify([rejected, await f.run(args)]).includes("/private/path"));
});

test("真实 tracker 结果经真实 tool.execute 按 UTF-8 nextOffset 完整续读", async () => {
  const f = fixture();
  const tracker = createContinuationTracker();
  try {
    const { record } = await tracker.begin("owner", "child", "继续", "key", () => "message");
    const run = { runId: "run", provider: "local", parentSessionId: "owner", id: "child", local: true };
    tracker.observe("subagent/start", run);
    tracker.observe("agent/inbox/claimed", { agent: { id: "child" }, message: { id: "message" }, turn: 1 });
    tracker.observe("subagent/end", { ...run, stopReason: "completed", lastAssistantMessage: [{ type: "text", text: "续作😀完成" }] });
    const tool = createDelegateControlTool(f.ctx, { backgroundTasks: f.background, continuationService: { ...f.continuation, get: tracker.get, read: tracker.read } });
    let offset = 0;
    let text = "";
    for (let i = 0; i < 10; i++) {
      const out = await tool.execute({ action: "result", continuationId: record.continuationId, offset, limit: 4 }, { agent: f.owner });
      assert.equal(out.ok, true);
      assert.equal(out.status, "completed");
      assert.ok(!out.text.includes("�"));
      text += out.text;
      offset = out.nextOffset;
      if (!out.hasMore) break;
    }
    assert.equal(text, "续作😀完成");
    assert.equal(offset, Buffer.byteLength(text));
  } finally { tracker.dispose(); }
});

test("schema 沿用单一 resume，新增两个可选 string 参数", () => {
  const { tool } = fixture();
  for (const key of ["continuationId", "idempotencyKey"]) {
    assert.equal(tool.parameters.properties[key].type, "string");
    assert.ok(!tool.parameters.required.includes(key));
  }
  assert.match(tool.parameters.properties.continuationId.description, /taskId.*jobId.*互斥.*CONFLICT/);
  assert.equal(tool.isConcurrencySafe({ action: "resume" }), false);
  assert.equal(tool.isConcurrencySafe({ action: "result" }), true);
});
