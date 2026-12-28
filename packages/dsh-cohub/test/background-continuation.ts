// 用法：node test/background-continuation.ts；仅使用 Node 内置库，不启动宿主。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ContinuationError,
  createContinuationTracker,
  type ContinuationTracker,
  type ContinuationTrackerOptions,
} from "../src/background-continuation.ts";

// 缺父字段兼容 fixture；当前已核实的宿主 lib 带父字段，以 parentRun 另行覆盖。
const run = (runId = "run-new", id = "child") => ({
  runId, id, provider: "local", local: true,
});
const parentRun = (runId = "run-new", id = "child", parentSessionId = "owner") => ({
  ...run(runId, id), parentSessionId,
});
const inbox = (messageId = "message", child = "child") => ({
  agent: { id: child }, message: { id: messageId }, turn: 1,
});
const end = (runId = "run-new", text: string | null = "真实正文", stopReason = "completed") => ({
  ...run(runId), stopReason,
  ...(text === null ? {} : { lastAssistantMessage: [{ type: "text", text }] }),
});
const code = (expected: string) => (error: unknown) =>
  error instanceof ContinuationError && error.code === expected;

function fixture(t: { after: (fn: () => void) => void }, options: ContinuationTrackerOptions = {}) {
  const tracker = createContinuationTracker(options);
  t.after(() => tracker.dispose());
  return tracker;
}
function begin(tracker: ContinuationTracker, key = "key", child = "child", message = "继续") {
  return tracker.begin("owner", child, message, key, () => "message");
}
function claim(tracker: ContinuationTracker, runId = "run-new", messageId = "message") {
  tracker.observe("subagent/start", run(runId));
  tracker.observe("agent/inbox/inserted", inbox(messageId));
  tracker.observe("agent/inbox/claimed", inbox(messageId));
}

test("位置参数 API：send 仅投递成功，状态为 pending，不能读取正文", async (t) => {
  const tracker = fixture(t);
  const { record } = await begin(tracker);
  assert.equal(record.status, "pending");
  assert.equal(record.messageId, "message");
  assert.throws(() => tracker.read("owner", record.continuationId, 0, 100), code("NOT_READY"));
});

test("保留对象参数 API，并提供冻结的发送请求与快照", async (t) => {
  const tracker = fixture(t);
  const { record } = await tracker.begin({
    ownerSessionId: "owner", childSessionId: "child", message: "继续", idempotencyKey: "key",
  }, (request) => {
    assert.ok(Object.isFrozen(request));
    assert.ok(Object.isFrozen(request.message[0]));
    return "message";
  });
  assert.ok(Object.isFrozen(record));
  assert.equal(record.status, "pending");
});

test("真实 inbox messageId 与 runId 对齐后只读取 text 正文", async (t) => {
  const tracker = fixture(t);
  const { record } = await begin(tracker);
  claim(tracker);
  tracker.observe("subagent/end", {
    ...end(), lastAssistantMessage: [
      { type: "thinking", text: "不公开" }, { type: "text", text: "结果一" }, { type: "text", text: "结果二" },
    ],
  });
  const done = tracker.get("owner", record.continuationId);
  assert.equal(done.status, "completed");
  assert.equal(done.runId, "run-new");
  assert.equal(done.claimed, true);
  assert.equal(tracker.read("owner", record.continuationId, 0, 100).text, "结果一\n结果二");
});

test("带父字段的当前宿主格式仍完成，错 owner 不能覆盖已登记 run 或读取结果", async (t) => {
  const tracker = fixture(t);
  const { record } = await begin(tracker);
  tracker.observe("subagent/start", parentRun());
  assert.equal(tracker.observe("subagent/start", parentRun("attacker-run", "child", "attacker")).applied, false);
  tracker.observe("agent/inbox/claimed", inbox());
  assert.equal(tracker.get("owner", record.continuationId).runId, "run-new");
  assert.equal(tracker.observe("subagent/end", { ...end(), parentSessionId: "attacker" }).applied, false);
  assert.equal(tracker.get("owner", record.continuationId).status, "pending");
  tracker.observe("subagent/end", { ...end(), parentSessionId: "owner" });
  assert.equal(tracker.read("owner", record.continuationId, 0, 100).text, "真实正文");
  assert.throws(() => tracker.get("attacker", record.continuationId), code("UNAUTHORIZED"));
  assert.throws(() => tracker.read("attacker", record.continuationId, 0, 100), code("UNAUTHORIZED"));
});

test("缺父字段只接受已 begin 的 child，未知 child/run 不得污染关联", async (t) => {
  const tracker = fixture(t, { maxTrackedChildren: 1 });
  assert.equal(tracker.observe("subagent/start", run("unknown-run", "unknown-child")).applied, false);
  const { record } = await begin(tracker);
  tracker.observe("subagent/start", run());
  tracker.observe("agent/inbox/inserted", inbox());
  tracker.observe("agent/inbox/claimed", inbox());
  assert.equal(tracker.get("owner", record.continuationId).runId, "run-new");
  assert.equal(tracker.observe("subagent/end", { ...end("unknown-run"), id: "unknown-child" }).applied, false);
  assert.equal(tracker.observe("subagent/end", end("wrong-run", "错误正文")).applied, false);
  assert.equal(tracker.get("owner", record.continuationId).status, "pending");
  tracker.observe("subagent/end", end());
  assert.equal(tracker.read("owner", record.continuationId, 0, 100).text, "真实正文");
});

test("登记前缓存的其他 owner run 不能被本 owner 的 claimed 使用", async (t) => {
  const tracker = fixture(t);
  tracker.observe("subagent/start", parentRun("attacker-run", "child", "attacker"));
  const { record } = await begin(tracker);
  tracker.observe("agent/inbox/claimed", inbox());
  const failed = tracker.get("owner", record.continuationId);
  assert.equal(failed.error?.code, "correlation-lost");
  assert.equal(failed.runId, undefined);
  tracker.observe("subagent/end", { ...end("attacker-run", "他人正文"), parentSessionId: "attacker" });
  assert.deepEqual(tracker.get("owner", record.continuationId), failed);
  assert.throws(() => tracker.read("owner", record.continuationId, 0, 100), code("NO_RESULT"));
});

test("父字段存在时必须为有界非空字符串，不能当作缺失绕过", async (t) => {
  const tracker = fixture(t);
  const { record } = await begin(tracker);
  for (const parentSessionId of [null, 1, "", "x".repeat(513)]) {
    assert.equal(tracker.observe("subagent/start", { ...run(), parentSessionId }).note, "invalid-payload");
    assert.equal(tracker.observe("subagent/end", { ...end(), parentSessionId }).note, "invalid-payload");
  }
  assert.equal(tracker.get("owner", record.continuationId).status, "pending");
  claim(tracker);
  tracker.observe("subagent/end", end());
  assert.equal(tracker.get("owner", record.continuationId).status, "completed");
});

test("send 返回前的 start、inbox、end 按顺序回放", async (t) => {
  const tracker = fixture(t);
  const { record } = await tracker.begin("owner", "child", "继续", "key", () => {
    claim(tracker);
    tracker.observe("subagent/end", end());
    return "message";
  });
  assert.equal(record.status, "completed");
  assert.equal(tracker.read("owner", record.continuationId, 0, 100).text, "真实正文");
});

test("投递时旧轮仍活跃：inserted 不可把旧轮 end 当作续作结果", async (t) => {
  const tracker = fixture(t);
  tracker.observe("subagent/start", parentRun("run-old"));
  const { record } = await begin(tracker);
  tracker.observe("agent/inbox/inserted", inbox());
  tracker.observe("subagent/end", end("run-old", "旧正文"));
  assert.equal(tracker.get("owner", record.continuationId).status, "pending");
  claim(tracker);
  tracker.observe("subagent/end", end());
  assert.equal(tracker.read("owner", record.continuationId, 0, 100).text, "真实正文");
});

test("旧 end 早到缓冲以及重复 end 不覆盖已完成正文", async (t) => {
  const tracker = fixture(t);
  const { record } = await tracker.begin("owner", "child", "继续", "key", () => {
    tracker.observe("subagent/start", run("run-old"));
    tracker.observe("subagent/end", end("run-old", "旧正文"));
    claim(tracker);
    tracker.observe("subagent/end", end());
    return "message";
  });
  tracker.observe("subagent/end", end("run-new", "覆盖攻击"));
  assert.equal(tracker.read("owner", record.continuationId, 0, 100).text, "真实正文");
});

test("其他消息、child、run 的事件不得完成当前记录", async (t) => {
  const tracker = fixture(t);
  const { record } = await begin(tracker);
  tracker.observe("subagent/start", run());
  tracker.observe("agent/inbox/claimed", inbox("other"));
  tracker.observe("agent/inbox/claimed", inbox("message", "other-child"));
  tracker.observe("subagent/end", end());
  assert.equal(tracker.get("owner", record.continuationId).status, "pending");
  claim(tracker, "run-next");
  tracker.observe("subagent/end", end("run-old"));
  assert.equal(tracker.get("owner", record.continuationId).status, "pending");
  tracker.observe("subagent/end", end("run-next"));
  assert.equal(tracker.get("owner", record.continuationId).status, "completed");
});

test("已结束 run 的重复 start 不可重新绑定续作", async (t) => {
  const tracker = fixture(t);
  tracker.observe("subagent/start", parentRun("run-old"));
  tracker.observe("subagent/end", { ...end("run-old"), parentSessionId: "owner" });
  const { record } = await begin(tracker);
  tracker.observe("agent/inbox/inserted", inbox());
  claim(tracker, "run-old");
  tracker.observe("subagent/end", end("run-old"));
  assert.equal(tracker.get("owner", record.continuationId).status, "error");
  assert.equal(tracker.get("owner", record.continuationId).error?.code, "correlation-lost");
});

test("同键同规范化载荷只发送一次，dispatching 时也能复用", async (t) => {
  const tracker = fixture(t);
  let release!: (messageId: string) => void;
  let sends = 0;
  const first = tracker.begin("owner", "child", "继续", "key", () => {
    sends += 1;
    return new Promise<string>((resolve) => { release = resolve; });
  });
  const reused = await tracker.begin("owner", "child", [{ text: "继续", type: "text" }], "key", () => {
    sends += 1;
    return "wrong";
  });
  assert.equal(reused.reused, true);
  assert.equal(reused.record.status, "dispatching");
  release("message");
  const original = await first;
  assert.equal(original.record.continuationId, reused.record.continuationId);
  assert.equal(sends, 1);
});

test("同键异 message / owner / child 冲突，child 活跃互斥", async (t) => {
  const tracker = fixture(t);
  await begin(tracker);
  await assert.rejects(() => begin(tracker, "key", "child", "不同"), code("CONFLICT"));
  await assert.rejects(() => tracker.begin("other-owner", "child", "继续", "key", () => "m"), code("CONFLICT"));
  await assert.rejects(() => begin(tracker, "key", "other-child"), code("CONFLICT"));
  await assert.rejects(() => begin(tracker, "other-key"), code("CHILD_BUSY"));
});

test("get/read 必须精确授权 owner，不能泄露正文", async (t) => {
  const tracker = fixture(t);
  const { record } = await begin(tracker);
  claim(tracker);
  tracker.observe("subagent/end", end());
  assert.throws(() => tracker.get("attacker", record.continuationId), code("UNAUTHORIZED"));
  assert.throws(() => tracker.read("attacker", record.continuationId, 0, 100), code("UNAUTHORIZED"));
});

test("空正文和非 completed 的 stopReason 给出明确终态", async (t) => {
  for (const [text, reason, status] of [[null, "completed", "empty"], [" \n", "completed", "empty"], ["部分", "error", "error"], ["部分", "aborted", "error"]] as const) {
    const tracker = fixture(t);
    const { record } = await begin(tracker);
    claim(tracker);
    tracker.observe("subagent/end", end("run-new", text, reason));
    assert.equal(tracker.get("owner", record.continuationId).status, status);
    assert.throws(() => tracker.read("owner", record.continuationId, 0, 100), code("NO_RESULT"));
  }
});

test("send 抛错或返回无效 messageId 不是完成", async (t) => {
  for (const send of [() => { throw new Error("发送失败"); }, () => ""]) {
    const tracker = fixture(t);
    const { record } = await tracker.begin("owner", "child", "继续", "key", send);
    assert.equal(record.status, "error");
    assert.equal(record.error?.code, "send-failed");
  }
});

test("inbox 丢弃给出终态；claim 后的迟到 discarded 不改结果", async (t) => {
  const tracker = fixture(t);
  const { record } = await begin(tracker);
  tracker.observe("agent/inbox/discarded", inbox());
  assert.equal(tracker.get("owner", record.continuationId).error?.code, "inbox-discarded");
  const next = await begin(tracker, "next");
  claim(tracker);
  tracker.observe("agent/inbox/discarded", inbox());
  tracker.observe("subagent/end", end());
  assert.equal(tracker.get("owner", next.record.continuationId).status, "completed");
});

test("UTF-8 有界截断和字节分页均不切坏中文 emoji", async (t) => {
  const tracker = fixture(t, { maxResultBytes: 11, maxSegmentBytes: 4 });
  const { record } = await begin(tracker);
  claim(tracker);
  tracker.observe("subagent/end", end("run-new", "中🚀文XYZ"));
  let offset = 0;
  let text = "";
  for (let guard = 0; guard < 20; guard++) {
    const part = tracker.read("owner", record.continuationId, offset, 1);
    assert.ok(!part.text.includes("\ufffd"));
    assert.ok(Buffer.byteLength(part.text) <= 4);
    assert.equal(part.truncated, true);
    text += part.text;
    if (!part.hasMore) break;
    assert.ok(part.nextOffset > offset);
    offset = part.nextOffset;
  }
  assert.equal(text, "中🚀文X");
  assert.throws(() => tracker.read("owner", record.continuationId, 1, 4), code("INVALID_OFFSET"));
  assert.throws(() => tracker.read("owner", record.continuationId, 0, 0), code("INVALID_LIMIT"));
});

test("记录容量有界：只淘汰终态，不驱逐活跃续作", async (t) => {
  const tracker = fixture(t, { maxRecords: 1 });
  const { record } = await begin(tracker);
  await assert.rejects(() => begin(tracker, "next", "other-child"), code("CAPACITY"));
  claim(tracker);
  tracker.observe("subagent/end", end());
  await begin(tracker, "next", "other-child");
  assert.throws(() => tracker.get("owner", record.continuationId), code("NOT_FOUND"));
});

test("缓冲超限必须明确失败，不能静默丢弃关联事件", async (t) => {
  const tracker = fixture(t, { maxBufferedEvents: 2 });
  const { record } = await tracker.begin("owner", "child", "继续", "key", () => {
    claim(tracker);
    tracker.observe("subagent/end", end());
    return "message";
  });
  assert.equal(record.status, "error");
  assert.equal(record.error?.code, "buffer-overflow");
});

function clock() {
  let now = 100;
  let sequence = 0;
  const callbacks = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    callbacks,
    timers: {
      setTimeout(fn: () => void, ms: number) { const id = ++sequence; callbacks.set(id, { at: now + ms, fn }); return id; },
      clearTimeout(handle: unknown) { callbacks.delete(handle as number); },
    },
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...callbacks]) {
        if (timer.at <= now) { callbacks.delete(id); timer.fn(); }
      }
    },
  };
}

test("超时后迟到 send/end 不复活记录，child 可重用", async (t) => {
  const time = clock();
  const tracker = fixture(t, { ...time, timeoutMs: 10 });
  let release!: (value: string) => void;
  const pending = tracker.begin("owner", "child", "继续", "key", () => new Promise<string>((resolve) => { release = resolve; }));
  time.advance(10);
  release("message");
  const { record } = await pending;
  assert.equal(record.status, "timeout");
  tracker.observe("subagent/end", end());
  assert.equal(tracker.get("owner", record.continuationId).status, "timeout");
  assert.equal((await begin(tracker, "next")).record.status, "pending");
});

test("终态 TTL 到期清理正文、记录与幂等键", async (t) => {
  const time = clock();
  const tracker = fixture(t, { ...time, retentionMs: 20 });
  const { record } = await begin(tracker);
  claim(tracker);
  tracker.observe("subagent/end", end());
  time.advance(19);
  assert.equal(tracker.get("owner", record.continuationId).status, "completed");
  time.advance(1);
  assert.throws(() => tracker.read("owner", record.continuationId, 0, 100), code("NOT_FOUND"));
  assert.equal((await begin(tracker)).reused, false);
});

test("dispose 清理计时器且所有操作停止，挂起的 send 返回后也拒绝", async (t) => {
  const time = clock();
  const tracker = fixture(t, time);
  let release!: (value: string) => void;
  const pending = tracker.begin("owner", "child", "继续", "key", () => new Promise<string>((resolve) => { release = resolve; }));
  tracker.dispose();
  assert.equal(time.callbacks.size, 0);
  release("message");
  await assert.rejects(() => pending, code("DISPOSED"));
  await assert.rejects(() => begin(tracker), code("DISPOSED"));
  assert.throws(() => tracker.get("owner", "cont-1"), code("DISPOSED"));
  assert.throws(() => tracker.read("owner", "cont-1", 0, 100), code("DISPOSED"));
  assert.equal(tracker.observe("subagent/start", run()).note, "disposed");
});

test("非法事件不修改状态，非法输入在 send 前拒绝", async (t) => {
  const tracker = fixture(t);
  assert.equal(tracker.observe("imaginary/end", {}).note, "unsupported-event");
  assert.equal(tracker.observe("subagent/end", { childSessionId: "child", output: "伪造" }).note, "invalid-payload");
  assert.equal(tracker.observe("agent/inbox/claimed", { ...inbox(), turn: -1 }).note, "invalid-payload");
  await assert.rejects(() => begin(tracker, "key", "child", "  "), code("INVALID_ARGUMENT"));
});

test("无活跃 run 时 claimed 明确失败，后续 start/end 不可补绑或复活", async (t) => {
  const tracker = fixture(t);
  const { record } = await begin(tracker);
  tracker.observe("subagent/end", end("run-old"));
  assert.equal(tracker.observe("agent/inbox/claimed", inbox()).note, "terminal");
  const failed = tracker.get("owner", record.continuationId);
  assert.equal(failed.status, "error");
  assert.equal(failed.error?.code, "correlation-lost");
  assert.equal(failed.claimed, true);
  assert.equal(failed.runId, undefined);
  tracker.observe("subagent/end", end("run-old"));
  tracker.observe("subagent/start", run());
  tracker.observe("subagent/end", end());
  assert.deepEqual(tracker.get("owner", record.continuationId), failed);
  assert.throws(() => tracker.read("owner", record.continuationId, 0, 100), code("NO_RESULT"));
});

test("child 事件状态容量有界，已结束 child 可淘汰", (t) => {
  const tracker = fixture(t, { maxTrackedChildren: 1 });
  tracker.observe("subagent/start", parentRun("first", "child-one"));
  assert.equal(tracker.observe("subagent/start", parentRun("second", "child-two")).note, "capacity");
  tracker.observe("subagent/end", { ...end("first"), id: "child-one", parentSessionId: "owner" });
  assert.equal(tracker.observe("subagent/start", parentRun("second", "child-two")).note, "observed");
});

test("容量丢失 r1 关联后不得把其他消息的 r2 正文记为续作完成", async (t) => {
  for (const early of [false, true]) {
    const tracker = fixture(t, { maxTrackedChildren: 1 });
    tracker.observe("subagent/start", parentRun("run-a", "child-a"));
    const events = () => {
      assert.equal(tracker.observe("subagent/start", run("r1")).note, "capacity");
      tracker.observe("agent/inbox/claimed", inbox());
      assert.equal(tracker.observe("subagent/end", { ...end("r1", "续作真实正文"), parentSessionId: "owner" }).note, "capacity");
      tracker.observe("subagent/end", { ...end("run-a"), id: "child-a", parentSessionId: "owner" });
      tracker.observe("subagent/start", parentRun("r2"));
      tracker.observe("agent/inbox/claimed", inbox("other-message"));
      tracker.observe("subagent/end", end("r2", "其他消息的正文"));
    };
    const { record } = await tracker.begin("owner", "child", "继续", "key", () => {
      if (early) events();
      return "message";
    });
    if (!early) events();
    const failed = tracker.get("owner", record.continuationId);
    assert.equal(failed.status, "error");
    assert.equal(failed.error?.code, "correlation-lost");
    assert.equal(failed.runId, undefined);
    assert.equal(failed.result, undefined);
    assert.throws(() => tracker.read("owner", record.continuationId, 0, 100), code("NO_RESULT"));
  }
});

test("输入深拷贝、稳定指纹与消息体积上限", async (t) => {
  const tracker = fixture(t, { maxMessageBytes: 120 });
  const message = [{ type: "text", text: "原始", meta: { z: 1, a: 2 } }];
  const { record } = await tracker.begin("owner", "child", message, "key", (request) => {
    message[0].text = "已篡改";
    assert.equal(request.message[0].text, "原始");
    return "message";
  });
  const reused = await tracker.begin("owner", "child", [{ meta: { a: 2, z: 1 }, text: "原始", type: "text" }], "key", () => "wrong");
  assert.equal(reused.reused, true);
  assert.equal(record.messageFingerprint, reused.record.messageFingerprint);
  await assert.rejects(() => begin(tracker, "other", "other", "超长".repeat(100)), code("INVALID_ARGUMENT"));
});

test("TTL 不依赖定时器准时触发，过期访问会惰性清理", async (t) => {
  let at = 0;
  const tracker = fixture(t, {
    now: () => at, retentionMs: 10,
    timers: { setTimeout: () => 1, clearTimeout: () => {} },
  });
  const { record } = await begin(tracker);
  claim(tracker);
  tracker.observe("subagent/end", end());
  at = 10;
  assert.throws(() => tracker.get("owner", record.continuationId), code("NOT_FOUND"));
  assert.equal((await begin(tracker)).reused, false);
});

test("恶意超长 messageId/runId 与非法配置不能无限保留", async (t) => {
  const tracker = fixture(t);
  const long = "x".repeat(513);
  assert.equal(tracker.observe("subagent/start", run(long)).note, "invalid-payload");
  assert.equal(tracker.observe("agent/inbox/claimed", inbox(long)).note, "invalid-payload");
  const { record } = await tracker.begin("owner", "child", "继续", "key", () => long);
  assert.equal(record.error?.code, "send-failed");
  assert.throws(() => createContinuationTracker({ retentionMs: 0 }), code("INVALID_ARGUMENT"));
  assert.throws(() => createContinuationTracker({ timers: null as any }), code("INVALID_ARGUMENT"));
});
