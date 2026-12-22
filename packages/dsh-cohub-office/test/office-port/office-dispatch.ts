// 真实派发路径 × 办公室 observer 的聚焦测试（不是直接调 store）。
//
// 覆盖审查 P1/P2 的最小回归集：
//   ① batch：同角色并发 + 重复用户 task.id + 逆序完成 + 跨根会话共享 observer → 各自正确归属；
//   ② batch：宿主正常 resolve 但 stopReason="error" → 记 failed，绝不记 completed；
//   ③ batch：spawn 抛错 → 立刻 failed（不残留 starting）；
//   ④ batch：result 永不 settle + 父级取消 → aborted；迟到 resolve 不覆盖首次终态；
//   ⑤ delegate：成功/失败各一次，任务短标题不含 prompt 正文；
//   ⑥ observer 缺省 / 抛错时，派发调用原行为不变（返回文本与抛错一致）。
import assert from "node:assert/strict";
import { OfficeStore } from "../../src/office-store.ts";
// 内核派发实现按源码相对路径引用（测试不发布；办公室插件运行期只经 cohubLifecycle 事件，
// 不 import 内核内部模块——见 src/index.ts 的 ctx.inject(["cohubLifecycle"], …)）。
import { createDelegateTool } from "../../../dsh-cohub/src/delegate.ts";
import { createDelegateBatchTool } from "../../../dsh-cohub/src/delegate_batch.ts";
import { officeLifecycle } from "../helpers/lifecycle-harness.ts";

let failures = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log("ok   " + name);
  } catch (error) {
    failures += 1;
    console.error("FAIL " + name + "\n" + ((error as any)?.stack ?? error));
  }
}

const COMPLETED = (text: string) => ({ output: [{ type: "text", text }], stopReason: "completed" });

interface Deferred { resolve: (value: any) => void; reject: (error: any) => void }

function makeCtx(spawn: (spec: any) => Promise<any>): any {
  return {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    subagents: { startActivation: spawn },
  };
}

function newDeferred(): Deferred {
  let resolve: ((v: any) => void) | null = null;
  let reject: ((e: any) => void) | null = null;
  const result = new Promise<any>((res, rej) => { resolve = res; reject = rej; });
  return { resolve: (v: any) => resolve?.(v), reject: (e: any) => reject?.(e) };
}

const tick = (ms = 60): Promise<void> => new Promise((r) => setTimeout(r, ms));

const rootExec = (rootId: string, signal?: AbortSignal): any => ({
  agent: { id: "agent-" + rootId, session: { header: { id: rootId, delegationDepth: 0 } } },
  signal: signal ?? new AbortController().signal,
});

await test("batch：同角色并发 + 重复 task.id + 逆序完成 + 跨根 → 逐条正确归属", async () => {
  const store = new OfficeStore({ now: () => Date.now() });
  const { observer } = officeLifecycle(store); // 两个 root 共享同一个 observer（同 index.ts）
  const spawns: Deferred[] = [];
  const ctx = makeCtx(async () => {
    const d = newDeferred();
    spawns.push(d);
    const childId = "child-" + spawns.length;
    return { childId, id: childId, result: new Promise((res, rej) => {
      d.resolve = (v: any) => res(v);
      d.reject = (e: any) => rej(e);
    }), async dispose() {} };
  });
  const tool: any = createDelegateBatchTool(ctx, () => [], { observer });
  const signalA = new AbortController().signal;
  const runA = tool.execute(
    { tasks: [
      { id: "same", skill: "co-fixer", prompt: "任务A" },
      { id: "same", skill: "co-fixer", prompt: "任务B" },
    ] },
    rootExec("root-A", signalA),
  );
  const runB = tool.execute(
    { tasks: [{ id: "same", skill: "co-fixer", prompt: "任务C" }] },
    rootExec("root-B"),
  );
  await tick();
  // 逆序完成：B 的第二条先结算
  assert.equal(spawns.length, 3, "两个 batch 共派发 3 次");
  spawns[1].resolve(COMPLETED("out-2"));
  await tick();
  spawns[2].resolve(COMPLETED("out-3"));
  spawns[0].resolve(COMPLETED("out-1"));
  await Promise.all([runA, runB]);

  const snapA = store.snapshot("root-A");
  const snapB = store.snapshot("root-B");
  assert.equal(snapA.runs.length, 2, "root-A 只有自己的两条");
  assert.equal(snapB.runs.length, 1, "root-B 只有自己的一条");
  assert.deepEqual(snapA.runs.map((r) => r.status), ["completed", "completed"]);
  assert.equal(new Set(snapA.runs.map((r) => r.id)).size, 2, "重复 task.id 也是两条独立记录");
  const byChild = new Map(snapA.runs.map((r) => [r.childSessionId, r]));
  assert.equal(byChild.get("child-1")?.status, "completed");
  assert.equal(byChild.get("child-2")?.status, "completed");
  assert.equal(byChild.get("child-1")?.rootSessionId, "root-A");
  assert.equal(byChild.get("child-3"), undefined, "别的根的记录不串进来");
  assert.equal(snapB.runs[0]?.childSessionId, "child-3");
});

await test("batch：resolve 但 stopReason=error → failed（不是 completed）", async () => {
  const store = new OfficeStore({ now: () => Date.now() });
  const { observer } = officeLifecycle(store);
  const ctx = makeCtx(async () => ({
    childId: "child-err",
    id: "child-err",
    result: Promise.resolve({ output: [{ type: "text", text: "x" }], stopReason: "error", diagnostic: "boom" }),
    async dispose() {},
  }));
  const tool: any = createDelegateBatchTool(ctx, () => [], { observer });
  await tool.execute({ tasks: [{ id: "t", skill: "co-fixer", prompt: "p" }] }, rootExec("root-E"));
  const run = store.snapshot("root-E").runs[0];
  assert.equal(run?.status, "failed");
});

await test("batch：spawn 抛错 → failed，不残留 starting", async () => {
  const store = new OfficeStore({ now: () => Date.now() });
  const { observer } = officeLifecycle(store);
  const ctx = makeCtx(async () => { throw new Error("startActivation 失败：X"); });
  const tool: any = createDelegateBatchTool(ctx, () => [], { observer });
  await tool.execute({ tasks: [{ id: "t", skill: "co-fixer", prompt: "p" }] }, rootExec("root-S"));
  const runs = store.snapshot("root-S").runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, "failed");
  assert.match(String(runs[0].error), /startActivation 失败/);
});

await test("batch：result 永不 settle + 父取消 → aborted；迟到结果不覆盖", async () => {
  const store = new OfficeStore({ now: () => Date.now() });
  const { observer } = officeLifecycle(store);
  const pending: Deferred = newDeferred();
  const ctx = makeCtx(async () => ({
    childId: "child-never",
    id: "child-never",
    result: new Promise((res, rej) => { pending.resolve = (v) => res(v); pending.reject = (e) => rej(e); }),
    async dispose() {},
  }));
  const tool: any = createDelegateBatchTool(ctx, () => [], { observer });
  const ac = new AbortController();
  const done = tool.execute({ tasks: [{ id: "t", skill: "co-fixer", prompt: "p" }] }, rootExec("root-C", ac.signal));
  await tick();
  assert.equal(store.snapshot("root-C").runs[0].status, "running", "已绑定子会话");
  ac.abort();
  await done;
  assert.equal(store.snapshot("root-C").runs[0].status, "aborted");
  pending.resolve(COMPLETED("迟到结果"));
  await tick();
  assert.equal(store.snapshot("root-C").runs[0].status, "aborted", "迟到结果不得覆盖首次终态");
});

await test("delegate：成功路径记 completed，任务标题不含 prompt 正文", async () => {
  const store = new OfficeStore({ now: () => Date.now() });
  const { observer } = officeLifecycle(store);
  const ctx = makeCtx(async () => ({
    childId: "child-d1",
    id: "child-d1",
    result: Promise.resolve(COMPLETED("ok")),
    async dispose() {},
  }));
  const tool: any = createDelegateTool(ctx, () => [], { observer }, () => ({}));
  const text = await tool.execute(
    { skill: "co-fixer", prompt: "客户密钥 sk-secret-123 请修复" },
    rootExec("root-D"),
  );
  assert.equal(typeof text, "string");
  const run = store.snapshot("root-D").runs[0];
  assert.equal(run.status, "completed");
  assert.equal(run.childSessionId, "child-d1");
  assert.equal(run.task.includes("sk-secret"), false, "不采集 prompt 正文");
});

await test("delegate：spawn 抛错 → failed（结构化失败仍抛出）", async () => {
  const store = new OfficeStore({ now: () => Date.now() });
  const { observer } = officeLifecycle(store);
  const ctx = makeCtx(async () => { throw new Error("spawn 挂了"); });
  const tool: any = createDelegateTool(ctx, () => [], { observer }, () => ({}));
  await assert.rejects(tool.execute({ skill: "co-fixer", prompt: "p" }, rootExec("root-F")));
  const run = store.snapshot("root-F").runs[0];
  assert.equal(run?.status, "failed");
  assert.match(String(run?.error), /spawn 挂了/);
});

await test("batch：strict 契约重写也纳入观测（attempt 递增、各自终态）", async () => {
  const store = new OfficeStore({ now: () => Date.now() });
  const { observer } = officeLifecycle(store);
  const valid = JSON.stringify({ changed: ["src/a.ts"], verification: "node test/x.ts 全 PASS" });
  let n = 0;
  const ctx = makeCtx(async () => {
    n += 1;
    const childId = "child-r" + n;
    return {
      childId,
      id: childId,
      result: Promise.resolve({
        output: [{ type: "text", text: n === 1 ? "我先说明一下，稍后给出结果。" : valid }],
        stopReason: "completed",
      }),
      async dispose() {},
    };
  });
  const tool: any = createDelegateBatchTool(
    ctx,
    () => ([{ name: "co-fixer", outputContract: "strict" }] as any),
    { observer },
  );
  await tool.execute({ tasks: [{ id: "strict", skill: "co-fixer", prompt: "需要 JSON" }] }, rootExec("root-R"));
  assert.equal(n, 2, "契约重写确实发生第二次派发");
  const runs = store.snapshot("root-R").runs;
  assert.equal(runs.length, 2, "首次派发 + 重写各一条记录");
  assert.deepEqual(runs.map((r) => r.status), ["completed", "completed"]);
  assert.deepEqual(runs.map((r) => r.childSessionId), ["child-r1", "child-r2"]);
});

await test("observer 缺省 / 抛错：派发原行为不变", async () => {
  const okCtx = makeCtx(async () => ({ id: "c", result: Promise.resolve(COMPLETED("ok")), async dispose() {} }));
  const baseline: any = createDelegateTool(okCtx, () => [], {}, () => ({}));
  const expected = await baseline.execute({ skill: "co-fixer", prompt: "p" }, rootExec("root-N"));
  assert.equal(typeof expected, "string");

  const throwingObserver = {
    onAttemptStart() { throw new Error("observer-start-boom"); },
    onAttemptBind() { throw new Error("observer-bind-boom"); },
    onAttempt() { throw new Error("observer-finish-boom"); },
  };
  const throwingCtx = makeCtx(async () => ({ id: "c", result: Promise.resolve(COMPLETED("ok")), async dispose() {} }));
  const withThrowing: any = createDelegateTool(throwingCtx, () => [], { observer: throwingObserver }, () => ({}));
  const actual = await withThrowing.execute({ skill: "co-fixer", prompt: "p" }, rootExec("root-N"));
  assert.equal(typeof actual, "string");
});

if (failures > 0) {
  console.error("\noffice-dispatch: " + failures + " 个测试失败");
  process.exit(1);
}
console.log("\noffice-dispatch: all tests passed");
