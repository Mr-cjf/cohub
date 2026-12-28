// S2 工具面：node --no-warnings --test test/delegate-control-context.ts（需源码运行依赖）。
import assert from "node:assert/strict";
import { test } from "node:test";
import { executeDelegateControl } from "../src/delegate-control.ts";
import type {
  BackgroundHandoffWaitView,
  BackgroundReusableView,
  BackgroundTaskSnapshot,
  BackgroundTasksService,
} from "../src/background-tasks.ts";

function fixture() {
  const agent = (id: string, parentSession?: string) => ({
    id, session: { id, header: { id, ...(parentSession === undefined ? {} : { parentSession }) } },
  });
  const root = agent("root");
  const parent = agent("parent", root.id);
  const owner = agent("owner", parent.id);
  const sibling = agent("sibling", parent.id);
  const outsider = agent("outsider");
  const agents = new Map([root, parent, owner, sibling, outsider].map((a) => [a.id, a]));
  const ctx = { get: (name: string) => name === "agents" ? agents : undefined };
  const calls: string[] = [];
  const reusable: BackgroundReusableView = Object.freeze({
    available: true, childSessionId: "child", handoffId: "handoff",
    parkedAt: 100, expiresAt: 1000, consumedAt: 200,
  });
  const base: BackgroundTaskSnapshot = Object.freeze({
    taskId: "task", jobId: "job", origin: "delegate_batch", ownerSessionId: owner.id,
    parentSessionId: owner.id, skill: "co-fixer", title: "只读状态测试",
    state: "timeout", terminal: true, attempt: 1, directionVersion: 1,
    createdAt: 1, updatedAt: 2, attempts: [],
  });
  let park: BackgroundReusableView | undefined = reusable;
  const snapshot = Object.freeze({
    ...base,
    get reusable() { calls.push("reusable"); return park; },
  });
  let wait: BackgroundHandoffWaitView | undefined = Object.freeze({
    taskId: base.taskId, ownerSessionId: owner.id, handoffId: "handoff", stage: "closed",
    expiresAt: 900, verdict: "stop", controlId: "control",
    partialSummary: "已有脱敏有界摘要😀", partialSummaryBytes: Buffer.byteLength("已有脱敏有界摘要😀"),
    verdictText: "不得泄漏的裁决正文",
  });
  // 未列入的任何方法均立刻失败：status 不得误入唤醒、续期、控制或结果读取分支。
  const service = new Proxy({
    get(id: string) { calls.push("get"); assert.equal(id, base.taskId); return snapshot; },
    findByJobId(id: string) { calls.push("findByJobId"); assert.equal(id, base.jobId); return snapshot; },
    getHandoffWait(id: string) { calls.push("getHandoffWait"); assert.equal(id, base.taskId); return wait; },
  }, {
    get(target, key, receiver) {
      if (!(key in target)) assert.fail("status 不得访问服务方法：" + String(key));
      return Reflect.get(target, key, receiver);
    },
  }) as unknown as BackgroundTasksService;
  const status = (caller: typeof owner, args: Record<string, unknown> = {}) =>
    executeDelegateControl(service, ctx, { action: "status", taskId: base.taskId, ...args }, { agent: caller });
  return {
    owner, parent, root, sibling, outsider, agents, calls, reusable, snapshot, status,
    getWait: () => wait,
    setWait: (value: BackgroundHandoffWaitView | undefined) => { wait = value; },
    setPark: (value: BackgroundReusableView | undefined) => { park = value; },
  };
}

test("owner 与确切存活祖先可读已固化摘要及 reusable，支持 taskId / jobId", async () => {
  const f = fixture();
  for (const caller of [f.owner, f.parent, f.root]) {
    const result = await f.status(caller, caller === f.root ? { taskId: undefined, jobId: "job" } : {});
    assert.equal(result.ok, true);
    assert.equal(result.authorizedAs, caller === f.owner ? "owner" : "ancestor");
    assert.equal(result.handoff.partialSummary, f.getWait()!.partialSummary);
    assert.equal(result.handoff.partialSummaryBytes, f.getWait()!.partialSummaryBytes);
    assert.deepEqual(result.reusable, f.reusable);
    assert.notEqual(result.reusable, f.reusable, "不暴露服务视图的可变别名");
    assert.ok(!("verdictText" in result.handoff));
    assert.ok(!JSON.stringify(result).includes("不得泄漏"));
  }
});

test("兄弟、外人及伪造祖先实例不可读，模型自报身份无效", async () => {
  const f = fixture();
  for (const caller of [f.sibling, f.outsider, { ...f.parent }]) {
    f.calls.length = 0;
    const result = await f.status(caller, { ownerSessionId: "owner", actorSessionId: "owner" });
    assert.equal(result.ok, false);
    assert.equal(result.code, "UNAUTHORIZED");
    assert.ok(!("handoff" in result));
    assert.ok(!("reusable" in result));
    assert.ok(!JSON.stringify(result).includes("已有脱敏有界摘要"));
    assert.deepEqual(f.calls, ["get"], "授权失败不得读取摘要或 reusable");
  }
});

test("祖先链断开、owner 不存活或调用方已不存活时 fail-closed", async () => {
  for (const missing of ["parent", "owner", "root"]) {
    const f = fixture();
    f.agents.delete(missing);
    const result = await f.status(f.root);
    assert.equal(result.code, "UNAUTHORIZED");
    assert.deepEqual(f.calls, ["get"]);
  }
});

test("无摘要不补造；无交接或 reusable 时保持缺省，空摘要原样保留", async () => {
  const f = fixture();
  const { partialSummary: _summary, partialSummaryBytes: _bytes, ...metadata } = f.getWait()!;
  f.setWait(Object.freeze(metadata));
  f.setPark(undefined);
  const result = await f.status(f.owner);
  assert.equal(result.ok, true);
  assert.ok(!("partialSummary" in result.handoff));
  assert.ok(!("partialSummaryBytes" in result.handoff));
  assert.ok(!("reusable" in result));
  f.setWait(Object.freeze({ ...metadata, partialSummary: "", partialSummaryBytes: 0 }));
  const empty = await f.status(f.owner);
  assert.equal(empty.handoff.partialSummary, "");
  assert.equal(empty.handoff.partialSummaryBytes, 0);
  f.setWait(undefined);
  assert.ok(!("handoff" in await f.status(f.owner)));
});

test("反复 status 不控制、不读结果、不改等待状态或可复用窗口 TTL", async () => {
  const f = fixture();
  const before = JSON.stringify({ snapshot: f.snapshot, wait: f.getWait() });
  f.calls.length = 0;
  for (let i = 0; i < 3; i += 1) {
    const result = await f.status(f.owner);
    assert.equal(result.reusable.expiresAt, 1000);
    assert.equal(result.reusable.consumedAt, 200);
    result.reusable.expiresAt = 9999;
    result.handoff.stage = "resuming";
  }
  assert.ok(f.calls.every((op) => ["get", "getHandoffWait", "reusable"].includes(op)));
  assert.equal(f.calls.filter((op) => op === "getHandoffWait").length, 3);
  assert.equal(JSON.stringify({ snapshot: f.snapshot, wait: f.getWait() }), before);
  f.setPark(Object.freeze({ ...f.reusable, available: false, releasedReason: "ttl-expired" }));
  const expired = await f.status(f.owner);
  assert.equal(expired.reusable.available, false);
  assert.equal(expired.reusable.releasedReason, "ttl-expired");
  assert.equal(expired.reusable.expiresAt, 1000);
});
