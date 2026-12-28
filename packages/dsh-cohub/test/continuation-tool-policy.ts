// node test/continuation-tool-policy.ts —— 源级测试，实际执行 delegate 的早鸟监听回调。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  armEarlyChildToolFilter, isToolFilterEnforced, prepareContinuationToolPolicy, startSubagentRun,
} from "../src/delegate.ts";
import { ContinuationToolPolicyStore } from "../src/continuation-tool-policy.ts";
import type { ContinuationToolFilter } from "../src/continuation-tool-policy.ts";

function fixture() {
  const listeners = new Map<string, Set<(payload: any) => void>>();
  const children = new Map<string, any>();
  const calls: { id: string; filter: ContinuationToolFilter }[] = [];
  const events: string[] = [];
  const emit = async (id: string) => {
    for (const fn of [...(listeners.get("agent/created") ?? [])]) await fn({ agent: { id } });
  };
  const add = (id: string, tools = true) => {
    const child = { id, ctx: tools ? { tools: { restrict(filter: ContinuationToolFilter) {
      calls.push({ id, filter }); events.push("restrict:" + id);
      return () => { events.push("UNRESTRICT:" + id); };
    } } } : {} };
    children.set(id, child);
    return child;
  };
  const ctx: any = {
    logger: { warn() {} }, agents: { get: (id: string) => children.get(id) },
    on(name: string, fn: (payload: any) => void) {
      const callbacks = listeners.get(name) ?? new Set();
      callbacks.add(fn); listeners.set(name, callbacks);
      return () => callbacks.delete(fn);
    },
    subagents: { async startActivation(spec: any) {
      add(spec.childId); await emit(spec.childId);
      events.push("submit:" + spec.childId);
      return { childId: spec.childId, result: Promise.resolve({ text: "done" }), dispose: async () => {} };
    } },
  };
  const spawn = (filter?: ContinuationToolFilter) => startSubagentRun(ctx, "local", {
    label: "policy-test", parent: { id: "parent" }, prompt: [{ type: "text", text: "不保存此 prompt" }],
    agentPreset: "cohub-subagent-readonly", toolFilter: filter,
  });
  return { ctx, children, calls, events, emit, add, spawn, listenerCount: () => listeners.get("agent/created")?.size ?? 0 };
}

test("冷唤醒：预分配时保存策略，真实回调在首条续作 prompt 前恢复原 filter，且仅匹配目标 child", async () => {
  const f = fixture();
  const filter = { deny: ["bash", "write"] };
  const run = await f.spawn(filter);
  assert.equal(f.calls.length, 1);
  filter.deny.push("read"); // 不得改变已经保存的历史权限。
  f.children.delete(run.id);
  const prepared = prepareContinuationToolPolicy(f.ctx, run.id);
  if (!prepared.ok) assert.fail(prepared.reason);
  assert.equal(prepared.ok, true);
  assert.equal(prepared.mode, "cold");
  assert.equal(prepared.agentPreset, "cohub-subagent-readonly");
  assert.equal(prepared.applied(), false);
  try {
    f.add("other"); await f.emit("other");
    assert.equal(f.calls.length, 1);
    f.add(run.id); await f.emit(run.id);
    f.events.push("resume-submit:" + run.id);
    assert.deepEqual(f.calls[1], { id: run.id, filter: { deny: ["bash", "write"] } });
    assert.equal(prepared.applied(), true);
    assert.equal(prepared.error(), undefined);
    assert.equal(f.events.at(-2), "restrict:" + run.id);
    assert.equal(f.listenerCount(), 1, "续作监听保留到 send finally，覆盖同 ID 实例再次冷恢复");
  } finally { prepared.cleanup(); }
  assert.equal(f.listenerCount(), 0);
  assert.equal(f.events.some((event) => event.startsWith("UNRESTRICT:")), false);
});

test("续作期间同 childId 再建两次：每个实例都在各自首条 prompt 前施加原策略", async () => {
  const f = fixture();
  const filter = { deny: ["bash", "write"] };
  const run = await f.spawn(filter);
  f.children.delete(run.id);
  const prepared = prepareContinuationToolPolicy(f.ctx, run.id);
  if (!prepared.ok) assert.fail(prepared.reason);
  try {
    for (let instance = 1; instance <= 2; instance++) {
      f.add(run.id); await f.emit(run.id);
      f.events.push("resume-submit:" + instance);
      assert.deepEqual(f.calls[instance], { id: run.id, filter });
      assert.equal(f.events.at(-2), "restrict:" + run.id);
      assert.equal(prepared.applied(), true);
      assert.equal(f.listenerCount(), 1);
      f.children.delete(run.id);
    }
    assert.equal(f.calls.length, 3, "初次派发一次，加两个新实例各一次");
  } finally { prepared.cleanup(); }
  assert.equal(f.listenerCount(), 0);
});

test("同 ID 第一个恢复成功、第二个无 tools：持续阻断，第三个实例也不得用旧 applied 放行", async () => {
  const f = fixture();
  const run = await f.spawn({ deny: ["bash"] });
  f.children.delete(run.id);
  const prepared = prepareContinuationToolPolicy(f.ctx, run.id);
  if (!prepared.ok) assert.fail(prepared.reason);
  try {
    f.add(run.id); await f.emit(run.id);
    assert.equal(prepared.applied(), true);
    f.children.delete(run.id);
    f.add(run.id, false);
    await assert.rejects(() => f.emit(run.id), isToolFilterEnforced);
    assert.equal(prepared.applied(), false);
    assert.equal(isToolFilterEnforced(prepared.error()), true);
    f.children.delete(run.id);
    f.add(run.id);
    await assert.rejects(() => f.emit(run.id), isToolFilterEnforced);
    assert.equal(prepared.applied(), false);
    assert.equal(f.calls.length, 2, "失败后的实例不能绕过阻断，也不能覆盖原错误");
    assert.equal(f.listenerCount(), 1);
  } finally { prepared.cleanup(); }
  assert.equal(f.listenerCount(), 0);
});

test("resident child：发送前原样再施加原过滤；cleanup 不解除工具边界", async () => {
  const f = fixture();
  const run = await f.spawn({ allow: ["read"], deny: ["bash"] });
  const prepared = prepareContinuationToolPolicy(f.ctx, run.id);
  if (!prepared.ok) assert.fail(prepared.reason);
  assert.equal(prepared.ok, true);
  assert.equal(prepared.mode, "resident");
  assert.equal(prepared.applied(), true);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1].filter, { allow: ["read"], deny: ["bash"] });
  assert.equal(f.listenerCount(), 1, "保留钩子覆盖检查后到 send 前的冷回收窗口");
  prepared.cleanup(); prepared.cleanup();
  assert.equal(f.listenerCount(), 0);
  assert.equal(f.events.some((event) => event.startsWith("UNRESTRICT:")), false);
});

test("冷恢复无 tools：真实串行回调拒绝，applied 不能假阳性", async () => {
  const f = fixture();
  const run = await f.spawn({ deny: ["bash"] });
  f.children.delete(run.id);
  const prepared = prepareContinuationToolPolicy(f.ctx, run.id);
  if (!prepared.ok) assert.fail(prepared.reason);
  assert.equal(prepared.ok, true);
  f.add(run.id, false);
  await assert.rejects(() => f.emit(run.id), isToolFilterEnforced);
  assert.equal(prepared.applied(), false);
  assert.equal(isToolFilterEnforced(prepared.error()), true);
  assert.equal(f.listenerCount(), 1, "失败后仍保留阻断，直到 send finally 清理");
  prepared.cleanup();
  assert.equal(f.listenerCount(), 0);
});

test("resident 无 tools：准备阶段 NOT_RESUMABLE，监听立即清理", async () => {
  const f = fixture();
  const run = await f.spawn({ deny: ["bash"] });
  f.add(run.id, false);
  const prepared = prepareContinuationToolPolicy(f.ctx, run.id);
  assert.equal(prepared.ok, false);
  if (prepared.ok) throw Error("错误放行");
  assert.equal(prepared.code, "NOT_RESUMABLE");
  assert.match(prepared.reason, /tools/);
  assert.equal(f.listenerCount(), 0);
});

test("原策略明确无裁剪：与缺 policy 不同，不由相同 readonly preset 推导过滤", async () => {
  const f = fixture();
  const run = await f.spawn();
  f.children.delete(run.id);
  const prepared = prepareContinuationToolPolicy(f.ctx, run.id);
  if (!prepared.ok) assert.fail(prepared.reason);
  assert.equal(prepared.ok, true);
  assert.equal(prepared.mode, "unrestricted");
  assert.equal(prepared.agentPreset, "cohub-subagent-readonly");
  assert.equal(f.calls.length, 0);
  assert.equal(f.listenerCount(), 0);
  prepared.cleanup();
  const absent = prepareContinuationToolPolicy(f.ctx, "unknown-child");
  assert.equal(absent.ok, false);
  if (absent.ok) throw Error("错误放行");
  assert.equal(absent.code, "NOT_RESUMABLE");
  assert.match(absent.reason, /没有同进程保存/);
});

test("cleanup 取消未触发的钩子，后续目标事件不再施加；不同注册表不能借用历史 policy", async () => {
  const f = fixture();
  const run = await f.spawn({ deny: ["bash"] });
  f.children.delete(run.id);
  const prepared = prepareContinuationToolPolicy(f.ctx, run.id);
  assert.equal(prepared.ok, true);
  prepared.cleanup();
  f.add(run.id); await f.emit(run.id);
  assert.equal(f.calls.length, 1);
  assert.equal(f.listenerCount(), 0);
  assert.equal(prepareContinuationToolPolicy(fixture().ctx, run.id).ok, false);
});

test("没有可退订事件钩子时不能允许冷恢复；监听注册失败也返回 NOT_RESUMABLE", async () => {
  const f = fixture();
  const run = await f.spawn({ deny: ["bash"] });
  f.children.delete(run.id);
  f.ctx.on = undefined;
  assert.equal(prepareContinuationToolPolicy(f.ctx, run.id).ok, false);
  f.ctx.on = () => { throw Error("注册失败"); };
  const prepared = prepareContinuationToolPolicy(f.ctx, run.id);
  assert.equal(prepared.ok, false);
  if (!prepared.ok) assert.match(prepared.reason, /注册失败/);
});

test("恢复拒绝原过滤时不求交集、不重试、不变成全量工具", async () => {
  const f = fixture();
  const run = await f.spawn({ deny: ["bash", "write"] });
  let attempts = 0;
  f.children.get(run.id).ctx.tools.restrict = () => {
    attempts++;
    throw Error('tool filter unknown names; restrictable names: ["read"]');
  };
  const prepared = prepareContinuationToolPolicy(f.ctx, run.id);
  assert.equal(prepared.ok, false);
  assert.equal(attempts, 1);
  assert.equal(f.listenerCount(), 0);
});

test("普通早鸟缺 tools 保留兼容，但不得标记 applied；exact 续作仍拒绝", async () => {
  const f = fixture();
  const hook = armEarlyChildToolFilter(f.ctx, { deny: ["bash"] }, undefined, "missing-tools");
  f.add("missing-tools", false);
  await f.emit("missing-tools");
  assert.equal(hook.applied(), false);
  assert.equal(hook.armed(), false);
  assert.equal(f.listenerCount(), 0);
  const exact = armEarlyChildToolFilter(f.ctx, { deny: ["bash"] }, undefined, "missing-tools", true);
  await assert.rejects(() => f.emit("missing-tools"), isToolFilterEnforced);
  assert.equal(exact.applied(), false);
  exact.dispose();
});

test("普通 spawn 缺 agents/child/tools 可继续，显式诊断且不登记可续作策略", async () => {
  for (const missing of ["agents", "child", "tools", "childId"]) {
    const f = fixture();
    const warnings: string[] = [];
    const notes: any[] = [];
    f.ctx.logger.warn = (message: string) => warnings.push(message);
    if (missing === "agents") delete f.ctx.agents;
    f.ctx.subagents.startActivation = async (spec: any) => {
      if (missing !== "child") f.add(spec.childId, missing !== "tools");
      return { childId: missing === "childId" ? undefined : spec.childId,
        result: Promise.resolve({ text: "done" }), dispose: async () => {} };
    };
    const run = await startSubagentRun(f.ctx, "local", {
      label: "legacy-spawn", parent: { id: "parent" }, prompt: [{ type: "text", text: "兼容检查" }],
      toolFilter: { deny: ["bash"] }, degradeNotes: notes,
    });
    assert.deepEqual(await run.result, { text: "done" }, missing);
    // agents / childId 缺失走 warnOnly：只告警，不写降级说明污染子代理正文；
    // child 未注册 / tools 缺失走 noteFailure：告警同时保留降级说明。
    const warnOnly = missing === "agents" || missing === "childId";
    assert.equal(notes.some((note) => note.id === "toolfilter"), !warnOnly, missing);
    if (warnOnly) assert.deepEqual(notes, [], missing + "：warnOnly 不得写 degradeNotes");
    assert.equal(warnings.some((message) => message.includes("工具裁剪未生效")), true, missing);
    assert.equal(prepareContinuationToolPolicy(f.ctx, run.id).ok, false, missing);
    if (missing === "agents") {
      const exact = armEarlyChildToolFilter(f.ctx, { deny: ["bash"] }, undefined, "strict-no-agents", true);
      await assert.rejects(() => f.emit("strict-no-agents"), isToolFilterEnforced);
      assert.equal(exact.applied(), false);
      exact.dispose();
    }
    await run.dispose();
  }
});

test("裁剪被拒的失败回收同时消费 result 与异步 dispose 拒绝，不产生 unhandledRejection", async () => {
  const f = fixture();
  let disposed = false;
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    f.ctx.subagents.startActivation = async (spec: any) => {
      const child = f.add(spec.childId);
      child.ctx.tools!.restrict = () => { throw Error("restrict refused"); };
      return { childId: spec.childId, result: Promise.reject(Error("result rejected")),
        dispose: async () => { disposed = true; throw Error("dispose rejected"); } };
    };
    await assert.rejects(() => f.spawn({ deny: ["bash"] }), isToolFilterEnforced);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(disposed, true);
    assert.deepEqual(unhandled, []);
    assert.equal(f.listenerCount(), 0);
  } finally { process.off("unhandledRejection", onUnhandled); }
});

test("TTL 从运行结束计算，覆盖长运行 + 600000ms，过期明确拒绝；表满不驱逐旧窗口", () => {
  let now = 0;
  const store = new ContinuationToolPolicyStore({
    arm: () => { throw Error("无裁剪不需要钩子"); }, resident: () => undefined, apply() {},
  }, { now: () => now, maxEntries: 1, reuseMs: 1 });
  const policy = store.remember("child", undefined, "original-preset");
  now = 3_600_000; // 运行超过旧 task timeout，仍不得丢策略。
  assert.equal(store.prepare({}, "child").ok, true);
  assert.throws(() => store.remember("new-child", undefined, undefined), /容量已满/);
  policy.finish();
  now += 599_999;
  assert.equal(store.prepare({}, "child").ok, true);
  now++;
  assert.equal(store.prepare({}, "child").ok, false);
  const replacement = store.remember("new-child", undefined, undefined);
  replacement.forget(); // 清理定时器。
  assert.equal(store.prepare({}, "new-child").ok, false);
});

test("receipt 改写 childId 时仅真实 child 有策略；startActivation 失败不遗留 policy 或钩子", async () => {
  const f = fixture();
  let reserved = "";
  f.ctx.subagents.startActivation = async (spec: any) => {
    reserved = spec.childId;
    f.add("actual-child");
    return { childId: "actual-child", result: {}, dispose: async () => {} };
  };
  const run = await f.spawn({ deny: ["bash"] });
  assert.equal(prepareContinuationToolPolicy(f.ctx, reserved).ok, false);
  const prepared = prepareContinuationToolPolicy(f.ctx, run.id);
  assert.equal(prepared.ok, true);
  prepared.cleanup();
  f.ctx.subagents.startActivation = async (spec: any) => { reserved = spec.childId; throw Error("spawn failed"); };
  await assert.rejects(() => f.spawn({ deny: ["bash"] }), /spawn failed/);
  assert.equal(prepareContinuationToolPolicy(f.ctx, reserved).ok, false);
  assert.equal(f.listenerCount(), 0);
});
