// 后台批量的真实执行路径 × 办公室观测。所有子代理与 jobs 均为离线契约桩。
import assert from "node:assert/strict";
import { test } from "node:test";
// 内核派发实现按源码相对路径引用（测试不发布）；办公室插件运行期只经 cohubLifecycle 事件。
import { createDelegateBatchTool } from "../../../dsh-cohub/src/delegate_batch.ts";
import { OfficeStore } from "../../src/office-store.ts";
import { officeLifecycle } from "../helpers/lifecycle-harness.ts";

type Outcome = { output: Array<{ type: string; text: string }>; stopReason: string };
const completed = (text: string): Outcome => ({ output: [{ type: "text", text }], stopReason: "completed" });
const tick = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function deferred() {
  let resolve!: (value: Outcome) => void;
  const promise = new Promise<Outcome>((done) => { resolve = done; });
  return { promise, resolve };
}
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 500;
  while (!predicate() && Date.now() < deadline) await tick(2);
  assert.ok(predicate(), "桩执行应在有界时间内进入预期阶段");
}
function harness(options: {
  store?: OfficeStore;
  observer?: any;
  respond?: (no: number, spec: any) => Outcome | Promise<Outcome>;
  wallClockBudgetMs?: number;
  strict?: boolean;
  startThrows?: boolean;
} = {}) {
  const store = options.store ?? new OfficeStore();
  const jobs: Array<{ done: Promise<any>; cancel: () => void }> = [];
  const spawned: number[] = [];
  const disposed: number[] = [];
  const service = {
    start(spec: any) {
      const handle = spec.run();
      jobs.push({ done: handle.done, cancel: handle.cancel });
      return "office-job-" + jobs.length;
    },
  };
  const ctx: any = {
    logger: { info() {}, warn() {} },
    get() {},
    llm: { listProviders: () => [], listModels: async () => [] },
    subagents: {
      async startActivation(spec: any) {
        const no = spawned.length + 1;
        spawned.push(no);
        if (options.startThrows) throw new Error("后台启动失败");
        return {
          id: "office-child-" + no,
          childId: "office-child-" + no,
          result: Promise.resolve(options.respond?.(no, spec) ?? completed("ok-" + no)),
          async dispose() { disposed.push(no); },
        };
      },
    },
  };
  const observer = options.observer ?? officeLifecycle(store).observer;
  const tool: any = createDelegateBatchTool(
    ctx,
    () => options.strict ? [{ name: "co-fixer", outputContract: "strict" }] as any : [],
    { observer },
    () => ({ schedule: { wallClockBudgetMs: options.wallClockBudgetMs ?? 500 } }),
  );
  const exec = (root: string) => ({
    agent: {
      id: "agent-" + root,
      ctx: { get: (name: string) => name === "jobs" ? service : undefined },
      session: { header: { id: root, delegationDepth: 0 } },
    },
    signal: new AbortController().signal,
  });
  const submit = (root: string, count = 1) => tool.execute({
    background: true,
    tasks: Array.from({ length: count }, () => ({ id: "same", skill: "co-fixer", prompt: "离线回归桩" })),
  }, exec(root));
  return { store, jobs, spawned, disposed, submit };
}

test("后台：重复 task.id、同角色并发、跨根会话及逆序完成仍各自归属", async () => {
  const pending = [deferred(), deferred(), deferred()];
  const h = harness({ respond: (no) => pending[no - 1].promise });
  await h.submit("root-A", 2);
  await h.submit("root-B");
  await until(() => h.spawned.length === 3);
  assert.equal(h.jobs.length, 3);
  assert.equal(h.store.snapshot("root-A").runs.length, 2);
  assert.equal(h.store.snapshot("root-B").runs.length, 1);
  assert.ok(h.store.snapshot("root-A").runs.every((run) => run.status === "running"));
  pending[1].resolve(completed("second"));
  pending[2].resolve(completed("third"));
  pending[0].resolve(completed("first"));
  const done = await Promise.all(h.jobs.map((job) => job.done));
  assert.ok(done.every((result) => result.status === "completed"));
  const a = h.store.snapshot("root-A").runs;
  const b = h.store.snapshot("root-B").runs;
  assert.equal(new Set([...a, ...b].map((run) => run.id)).size, 3);
  assert.deepEqual(a.map((run) => run.childSessionId), ["office-child-1", "office-child-2"]);
  assert.equal(b[0].childSessionId, "office-child-3");
  assert.ok([...a, ...b].every((run) => run.status === "completed"));
});

test("后台：strict 在同一个 job 中重写，每次真实派发各有记录", async () => {
  const valid = JSON.stringify({ changed: ["src/a.ts"], verification: "offline stub" });
  const h = harness({ strict: true, respond: (no) => completed(no === 1 ? "格式不符" : valid) });
  await h.submit("root-strict");
  assert.equal(h.jobs.length, 1);
  assert.equal((await h.jobs[0].done).status, "completed");
  assert.equal(h.spawned.length, 2);
  const runs = h.store.snapshot("root-strict").runs;
  assert.equal(runs.length, 2);
  assert.equal(new Set(runs.map((run) => run.id)).size, 2);
  assert.ok(runs.every((run) => run.status === "completed"));
});

test("后台：启动抛错终结为 failed，不残留 starting", async () => {
  const h = harness({ startThrows: true });
  await h.submit("root-failure");
  assert.equal((await h.jobs[0].done).status, "failed");
  assert.equal(h.store.snapshot("root-failure").runs[0].status, "failed");
});

test("后台：取消后迟到完成不覆盖 aborted", async () => {
  const pending = deferred();
  const h = harness({ respond: () => pending.promise });
  await h.submit("root-cancel");
  await until(() => h.store.snapshot("root-cancel").runs[0]?.status === "running");
  h.jobs[0].cancel();
  assert.equal((await h.jobs[0].done).status, "killed");
  assert.equal(h.store.snapshot("root-cancel").runs[0].status, "aborted");
  pending.resolve(completed("迟到"));
  await tick();
  assert.equal(h.store.snapshot("root-cancel").runs[0].status, "aborted");
  assert.equal(h.disposed.length, 1);
});

test("后台：截止触发同步 AbortError 时，办公室仍记录 timeout", async () => {
  const h = harness({
    wallClockBudgetMs: 25,
    respond: (_no, spec) => new Promise<Outcome>((_resolve, reject) => {
      spec.signal.addEventListener("abort", () => reject(new Error("AbortError")), { once: true });
    }),
  });
  await h.submit("root-timeout-reject");
  const result = await h.jobs[0].done;
  assert.equal(result.status, "failed");
  assert.match(String(result.detail), /超时/);
  assert.equal(h.store.snapshot("root-timeout-reject").runs[0].status, "timeout");
});

test("后台：observer 抛错不改变 job 完成及结果", async () => {
  const h = harness({ observer: {
    onAttemptStart() { throw new Error("start observer"); },
    onAttemptBind() { throw new Error("bind observer"); },
    onAttempt() { throw new Error("terminal observer"); },
  } });
  await h.submit("root-observer-throw");
  const result = await h.jobs[0].done;
  assert.equal(result.status, "completed");
  assert.match(String(result.result ?? result.detail ?? ""), /ok-1/);
});
