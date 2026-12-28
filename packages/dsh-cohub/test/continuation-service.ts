// node test/continuation-service.ts —— Node 24 源级执行，不构建、不启动 Host。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContinuationTracker, ContinuationError } from "../src/background-continuation.ts";
import type { ContinuationSendRequest } from "../src/background-continuation.ts";
import { createContinuationService } from "../src/continuation-service.ts";
import type { ContinuationServiceOptions } from "../src/continuation-service.ts";
import { createBackgroundTaskRegistry } from "../src/background-tasks.ts";
import {
  COHUB_BACKGROUND_HANDOFF_SERVICE, createBackgroundHandoffHub, registerSuspendedRunRelease,
} from "../src/background-handoff.ts";

type Sender = { id: string };
type TestContext = { after(fn: () => void): void };
const code = (expected: string) => (error: unknown) => error instanceof ContinuationError && error.code === expected;
const run = { id: "child", runId: "new-run", parentSessionId: "owner", provider: "local", local: true };
const inbox = { agent: { id: "child" }, message: { id: "real-message" }, turn: 2 };

async function fixture(t: TestContext, overrides: Partial<ContinuationServiceOptions<Sender>> = {},
  release?: ContinuationServiceOptions<Sender>["registry"]["releaseParkedRun"]) {
  let handlesReleased = 0;
  let claims = 0;
  const releases: string[] = [];
  const sends: ContinuationSendRequest[] = [];
  const hub = createBackgroundHandoffHub({
    sendInstruction: () => "handoff-message", readSession: async () => ({ events: [] }),
    suspend: async () => {}, close: async () => {},
  });
  const registry = createBackgroundTaskRegistry({
    ctx: { get: (name: string) => name === COHUB_BACKGROUND_HANDOFF_SERVICE ? hub : undefined },
    handoffReuseTtlMs: 600_000,
  });
  const { taskId } = registry.prepareTask({
    origin: "delegate", ownerSessionId: "owner", parentSessionId: "owner", skill: "co-fixer", title: "旧任务",
  });
  await registry.bindJob(taskId, "old-job");
  await registry.bindAttempt(taskId, { attempt: 1, dispatchId: "old-dispatch", childSessionId: "child", runId: "old-run" });
  await registry.settleTask(taskId, { state: "timeout", stopReason: "timeout", reason: "原任务超时" });
  const handoff = await hub.requestHandoff({
    taskId, ownerSessionId: "owner", childSessionId: "child", runId: "old-run", reason: "timeout", readScene: false,
  });
  assert.equal(handoff.ok, true);
  if (!handoff.ok) throw Error("交接登记失败");
  assert.equal((await hub.suspendHandoff(handoff.handoffId)).ok, true);
  assert.equal((await registry.suspendForHandoff({ taskId, actorSessionId: "owner", handoffId: handoff.handoffId })).ok, true);
  registerSuspendedRunRelease(handoff.handoffId, () => { handlesReleased++; });
  const stopped = await registry.steer({ taskId, actorSessionId: "owner", handoffId: handoff.handoffId, verdict: "stop", message: "" });
  assert.equal(stopped.ok, true, stopped.reason);
  assert.equal(registry.get(taskId)?.reusable?.available, true);
  assert.equal(handlesReleased, 0);
  const tracker = createContinuationTracker();
  const service = createContinuationService<Sender>({
    registry: {
      get: registry.get,
      claimParkedRun(input) { claims++; return registry.claimParkedRun(input); },
      releaseParkedRun(input) { releases.push(input.outcome); return release ? release(input) : registry.releaseParkedRun(input); },
    },
    tracker,
    resolveLiveSender: (id) => ({ id }),
    send: (_sender, request) => { sends.push(request); return "real-message"; },
    ...overrides,
  });
  t.after(() => { service.dispose(); registry.dispose(); hub.dispose(); });
  const input = { taskId, ownerSessionId: "owner", message: "继续原现场", idempotencyKey: "key" };
  return { service, registry, tracker, sends, releases, input, claims: () => claims, handlesReleased: () => handlesReleased };
}

test("同一 child 原地续作且无 spawn 接口，send 成功只为 pending；旧任务/job 终态不改写", async (t) => {
  const f = await fixture(t);
  const before = f.registry.get(f.input.taskId)!;
  const response = await f.service.resume(f.input);
  assert.equal(response.ok, true, response.reason);
  assert.equal(response.record?.status, "pending");
  assert.equal(response.record?.messageId, "real-message");
  assert.equal(f.sends[0].childSessionId, before.childSessionId);
  assert.equal(f.sends[0].ownerSessionId, "owner");
  assert.deepEqual(f.sends[0].message.map(({ type, text }) => ({ type, text })), [{ type: "text", text: "继续原现场" }]);
  assert.deepEqual(f.releases, ["sent"]);
  assert.equal(f.handlesReleased(), 0);
  const { reusable: _old, ...oldTask } = before;
  const { reusable, ...newTask } = f.registry.get(f.input.taskId)!;
  assert.deepEqual(newTask, oldTask, "除 reusable 消费凭据外，旧任务的绑定、状态、时间戳不得变化");
  assert.equal(reusable?.available, true);
  assert.equal(typeof reusable?.consumedAt, "number");
  assert.equal(await f.registry.readResult(f.input.taskId, 0, 100), undefined);
  assert.throws(() => f.service.read("owner", response.continuationId!, 0, 100), code("NOT_READY"));
});

test("同 key 同载荷重复复用原 continuation，不再 claim、resolve 或 send（窗口释放后仍可重放）", async (t) => {
  let resolves = 0;
  const f = await fixture(t, { resolveLiveSender: (id) => { resolves++; return { id }; } });
  const original = await f.service.resume(f.input);
  await f.registry.releaseSession("owner");
  assert.equal(f.registry.get(f.input.taskId)?.reusable?.available, false);
  const repeated = await f.service.resume(f.input);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.reused, true);
  assert.equal(repeated.continuationId, original.continuationId);
  assert.equal(f.claims(), 1);
  assert.equal(f.sends.length, 1);
  assert.equal(resolves, 1);
});

test("同 key 异载荷冲突，不触碰 park，不再发送", async (t) => {
  const f = await fixture(t);
  await f.service.resume(f.input);
  const response = await f.service.resume({ ...f.input, message: "不同消息" });
  assert.equal(response.ok, false);
  assert.equal(response.code, "CONFLICT");
  assert.equal(f.claims(), 1);
  assert.equal(f.sends.length, 1);
});

test("并发同 key 在 resolve/claim 前即已登记幂等，另一 key 被 CHILD_BUSY 拒绝", async (t) => {
  let proceed!: (sender: Sender) => void;
  const f = await fixture(t, { resolveLiveSender: () => new Promise<Sender>((resolve) => { proceed = resolve; }) });
  const first = f.service.resume(f.input);
  const repeated = await f.service.resume(f.input);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.reused, true);
  assert.equal(repeated.record?.status, "dispatching");
  assert.equal(f.claims(), 0);
  const other = await f.service.resume({ ...f.input, idempotencyKey: "other" });
  assert.equal(other.code, "CHILD_BUSY");
  proceed({ id: "owner" });
  const original = await first;
  assert.equal(original.continuationId, repeated.continuationId);
  assert.equal(f.claims(), 1);
  assert.equal(f.sends.length, 1);
});

test("send 抛错必须 failed 收口、释放现场且留下可查询的失败 continuation", async (t) => {
  const f = await fixture(t, { send: () => { throw Object.assign(Error("inbox 拒绝"), { code: "INBOX_CLOSED" }); } });
  const response = await f.service.resume(f.input);
  assert.equal(response.ok, false);
  assert.equal(response.code, "INBOX_CLOSED");
  assert.match(response.reason!, /inbox 拒绝/);
  assert.deepEqual(f.releases, ["failed"]);
  assert.equal(f.handlesReleased(), 1);
  assert.equal(f.registry.get(f.input.taskId)?.reusable?.releasedReason, "resume-failed");
  assert.equal(f.service.get("owner", response.continuationId!).error?.code, "send-failed");
  const repeated = await f.service.resume(f.input);
  assert.equal(repeated.ok, false);
  assert.equal(repeated.continuationId, response.continuationId);
  assert.equal(repeated.reused, true);
  assert.equal(f.claims(), 1);
});

test("未返回真实 messageId 不能谎报投递成功", async (t) => {
  const f = await fixture(t, { send: () => "" });
  const response = await f.service.resume(f.input);
  assert.equal(response.code, "SEND_FAILED");
  assert.equal(response.record?.status, "error");
  assert.deepEqual(f.releases, ["failed"]);
});

test("真实 start/inbox claimed/end 事件令结果完整可取，result/get/read 均委托 tracker", async (t) => {
  const f = await fixture(t);
  const response = await f.service.resume(f.input);
  f.service.observe("subagent/start", run);
  f.service.observe("agent/inbox/inserted", inbox);
  f.service.observe("agent/inbox/claimed", inbox);
  f.service.observe("subagent/end", {
    ...run, stopReason: "completed", lastAssistantMessage: [{ type: "text", text: "完整续作结果🚀" }],
  });
  const record = f.service.result("owner", response.continuationId!);
  assert.equal(record.status, "completed");
  assert.equal(record.runId, "new-run");
  assert.equal(record.turn, 2);
  assert.deepEqual(record, f.tracker.get("owner", response.continuationId!));
  let text = "";
  for (let offset = 0;;) {
    const slice = f.service.read("owner", record.continuationId, offset, 4);
    text += slice.text;
    if (!slice.hasMore) break;
    offset = slice.nextOffset;
  }
  assert.equal(text, "完整续作结果🚀");
  assert.throws(() => f.service.get("other", record.continuationId), code("UNAUTHORIZED"));
  assert.throws(() => f.service.read("other", record.continuationId, 0, 100), code("UNAUTHORIZED"));
  assert.equal(f.registry.get(f.input.taskId)?.state, "timeout");
});

test("发送返回前的真实事件也不会丢失，begin 必须先登记再发送", async (t) => {
  let service!: ReturnType<typeof createContinuationService<Sender>>;
  const f = await fixture(t, { send: (_sender, request) => {
    assert.equal(service.get("owner", request.continuationId).status, "dispatching");
    service.observe("subagent/start", run);
    service.observe("agent/inbox/claimed", inbox);
    service.observe("subagent/end", { ...run, stopReason: "completed", lastAssistantMessage: [{ type: "text", text: "早到结果" }] });
    return "real-message";
  } });
  service = f.service;
  const response = await service.resume(f.input);
  assert.equal(response.record?.status, "completed");
  assert.equal(service.read("owner", response.continuationId!, 0, 100).text, "早到结果");
});

for (const mode of ["throw", "ok:false"] as const) {
  test(`真实投递和早到完成不被 release ${mode} 覆盖，同 key 不重发`, async (t) => {
    let service!: ReturnType<typeof createContinuationService<Sender>>;
    let sends = 0;
    const f = await fixture(t, { send: () => {
      sends++;
      service.observe("subagent/start", run);
      service.observe("agent/inbox/claimed", inbox);
      service.observe("subagent/end", {
        ...run, stopReason: "completed", lastAssistantMessage: [{ type: "text", text: "收口失败仍保留正文🚀" }],
      });
      return "real-message";
    } }, async (input) => {
      assert.equal(input.outcome, "sent");
      if (mode === "throw") throw Error("模拟收口异常");
      return { ok: false, taskId: input.taskId, code: "CONFLICT", reason: "模拟收口拒绝" };
    });
    service = f.service;
    const response = await service.resume(f.input);
    assert.equal(response.ok, true, response.reason);
    assert.equal(response.code, undefined);
    assert.equal(response.releaseFailure?.code, "RELEASE_FAILED");
    assert.match(response.releaseFailure!.reason, /模拟收口/);
    assert.equal(response.record?.messageId, "real-message");
    assert.equal(response.record?.status, "completed");
    assert.equal(response.record?.error, undefined);
    assert.equal(response.record?.runId, "new-run");
    assert.equal(response.record?.turn, 2);
    assert.equal(service.read("owner", response.continuationId!, 0, 100).text, "收口失败仍保留正文🚀");
    assert.deepEqual(service.get("owner", response.continuationId!), response.record);
    const repeated = await service.resume(f.input);
    assert.equal(repeated.ok, true);
    assert.equal(repeated.reused, true);
    assert.equal(repeated.continuationId, response.continuationId);
    assert.deepEqual(repeated.record, response.record);
    assert.equal(sends, 1);
    assert.equal(f.claims(), 1);
    assert.deepEqual(f.releases, ["sent"]);
  });
}

test("空消息、缺 owner、越权、无任务/child 在 claim/send 前具体拒绝", async (t) => {
  const f = await fixture(t);
  for (const [input, expected] of [
    [{ ...f.input, message: " \n" }, "INVALID_ARGUMENT"],
    [{ ...f.input, ownerSessionId: "" }, "UNAUTHORIZED"],
    [{ ...f.input, ownerSessionId: "other" }, "UNAUTHORIZED"],
    [{ ...f.input, taskId: "missing" }, "NOT_FOUND"],
    [{ ...f.input, idempotencyKey: "" }, "INVALID_ARGUMENT"],
  ] as const) {
    const response = await f.service.resume(input);
    assert.equal(response.ok, false);
    assert.equal(response.code, expected);
    assert.ok(response.reason);
  }
  const draft = f.registry.prepareTask({ origin: "delegate", ownerSessionId: "owner", parentSessionId: "owner", skill: "co-fixer", title: "无 child" });
  assert.equal((await f.service.resume({ ...f.input, taskId: draft.taskId })).code, "INVALID_STATE");
  assert.equal(f.claims(), 0);
  assert.equal(f.sends.length, 0);
});

test("live sender 缺失或身份不精确都不得 claim/send", async (t) => {
  for (const [sender, expected] of [[undefined, "OWNER_UNAVAILABLE"], [{ id: "other" }, "UNAUTHORIZED"]] as const) {
    const f = await fixture(t, { resolveLiveSender: () => sender });
    assert.equal((await f.service.resume(f.input)).code, expected);
    assert.equal(f.claims(), 0);
    assert.equal(f.sends.length, 0);
  }
});

test("beforeSend 显式先于发送；恢复过滤失败必须 failed 释放，不能假装已恢复", async (t) => {
  const order: string[] = [];
  const f = await fixture(t, {
    beforeSend: (_sender, request, task) => { order.push("restore"); assert.equal(request.childSessionId, task.childSessionId); },
    send: () => { order.push("send"); return "real-message"; },
  });
  assert.equal((await f.service.resume(f.input)).ok, true);
  assert.deepEqual(order, ["restore", "send"]);
  const broken = await fixture(t, { beforeSend: () => { throw Error("恢复工具过滤失败"); } });
  const response = await broken.service.resume(broken.input);
  assert.equal(response.ok, false);
  assert.match(response.reason!, /恢复工具过滤失败/);
  assert.deepEqual(broken.releases, ["failed"]);
  assert.equal(broken.sends.length, 0);
});

test("dispose 清理 tracker；在途 claim 已获得锁时仍成对 failed 释放", async (t) => {
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  let proceed!: () => void;
  const f = await fixture(t, { beforeSend: async () => { entered(); await new Promise<void>((resolve) => { proceed = resolve; }); } });
  const pending = f.service.resume(f.input);
  await enteredPromise;
  f.service.dispose();
  f.service.dispose();
  proceed();
  assert.equal((await pending).code, "DISPOSED");
  assert.deepEqual(f.releases, ["failed"]);
  assert.equal(f.handlesReleased(), 1);
  assert.equal((await f.service.resume(f.input)).code, "DISPOSED");
  assert.throws(() => f.service.get("owner", "any"), code("DISPOSED"));
  assert.equal(f.service.observe("subagent/start", run).note, "disposed");
});
