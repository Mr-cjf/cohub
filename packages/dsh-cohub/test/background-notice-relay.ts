// test/background-notice-relay.ts —— 批 3：后台终态通知去重中继（createBackgroundNoticeRelay）。
//
// 覆盖（真实 BackgroundTasksService 发布的 background/* 事件驱动）：
//   A. 非终态（task-created / queued / running / control accepted|applied|rejected）一律不通知；
//   B. 终态（completed / cancelled / failed …）每个 taskId 恰好通知一次，notice 关联键齐全（taskId/dispatchId/attempt/childSessionId）；
//   C. 去重：重复终态、重试/恢复后的新终态、篡改终态、重复 eventId 一律不再发第二条；旧 attempt 的终态按旧证据丢弃；
//      jobId 已归属其它已通知任务不串通知；非法事件计入 invalid；
//   D. deliver 抛错（同步/异步）只入账一次、不重发，后续任务不受影响；on() 订阅者抛错隔离；
//   E. dispose 不再接纳、计数不清零；两个既有回包文案函数保持不变。
//   F. 批次审查修复：S8 stats.recorded 只表示入账（deliver 失败只计 failed，不叫 delivered）；
//      S6 四张表统一受 maxNotices 上限约束，超限淘汰最旧终态通知并同步清 notifiedJobs / meta / maxAttempt。
// 用法：node test/background-notice-relay.ts（node >= 24 类型剥离；离线、不写盘）。
import assert from "node:assert";
import {
  COHUB_BACKGROUND_NOTICES_SERVICE,
  createBackgroundNoticeRelay,
  formatBackgroundBatchNotice,
  formatBackgroundSubmittedNotice,
} from "../src/background-notice.ts";
import { createBackgroundTaskRegistry } from "../src/background-tasks.ts";
import { validateBackgroundEvent } from "../src/native-capabilities.ts";

let passed = 0;
const failures: string[] = [];
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log("  " + label + ": PASS");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(label + ": " + message);
    console.log("  " + label + ": FAIL —— " + message);
  }
}

const delivered: any[] = [];
const listenerGot: any[] = [];
const warns: string[] = [];
// rc.4 宿主桩（与 test/background-tasks.ts 同形）：cancel 需 jobs.kill 可用，控制门才放行。
function makeRc4Ctx(): { get(name: string): unknown } {
  const services: Record<string, any> = {
    subagents: { startActivation() {}, sendMessage() { return "inbox"; }, interrupt() {}, waitForTreeWork() {}, drainDescendants() {}, list() {}, get() {}, selectModel() {} },
    jobs: { start() {}, list() {}, get() {}, kill() { return { ok: true }; }, wait() {} },
    agentPresets: { list() {} },
    tools: {
      get(name: string): unknown { return name === "cordis_inspect" || name === "todo_write" ? { name } : undefined; },
      getAll(): unknown[] { return [{ name: "cordis_inspect" }, { name: "todo_write" }]; },
    },
    cordisInspect: {},
    timeline: {},
    settings: { describe() {} },
    compaction: { compactIfNeeded() {} },
  };
  return { get: (name: string) => services[name] };
}
const relay = createBackgroundNoticeRelay({
  deliver: (notice) => { delivered.push(notice); },
  logger: { warn: (message, ...args) => { warns.push(message + " " + args.map((a) => (a instanceof Error ? a.message : String(a))).join(" ")); } },
  now: () => 111,
});
relay.on(() => { throw new Error("listener boom"); });
relay.on((notice) => { listenerGot.push(notice); });

const events: any[] = [];
const reg = createBackgroundTaskRegistry({
  ctx: makeRc4Ctx(),
  publish: (event: any) => {
    events.push(event);
    relay.ingest(event);
  },
});

let taskA = "";
let termA: any;

await check("A1 非终态阶段（task-created / queued / running）一律不通知", async () => {
  const draft = reg.prepareTask({ origin: "delegate", ownerSessionId: "owner-1", parentSessionId: "owner-1", rootSessionId: "root-1", skill: "co-fixer", title: "delegate:co-fixer" });
  taskA = draft.taskId;
  await reg.bindJob(taskA, "job-a");
  await reg.bindAttempt(taskA, { attempt: 1, dispatchId: "d-a", childSessionId: "ca", runId: "ca" });
  assert.ok(events.some((e) => e.type === "background/task-created" && e.taskId === taskA));
  assert.ok(events.some((e) => e.type === "background/state" && e.taskId === taskA && e.state === "queued"));
  assert.ok(events.some((e) => e.type === "background/state" && e.taskId === taskA && e.state === "running"));
  assert.strictEqual(delivered.length, 0);
  assert.strictEqual(listenerGot.length, 0);
  assert.strictEqual(relay.hasNotified(taskA), false);
  const st: any = relay.stats();
  assert.strictEqual(st.recorded, 0);
  assert.ok(st.ignoredNonTerminal >= 3, "task-created + queued + running 都是非终态（实际 " + st.ignoredNonTerminal + "）");
  assert.strictEqual(st.ignoredStale, 0);
});

await check("B1 completed 终态恰好通知一次；notice 字段/关联键齐全且冻结；抛错订阅者不影响其他订阅者", async () => {
  const ok = await reg.settleTask(taskA, { state: "completed", outcome: "completed", stopReason: "completed" });
  assert.strictEqual(ok, true);
  assert.strictEqual(delivered.length, 1);
  assert.strictEqual(listenerGot.length, 1, "排在抛错订阅者之后的订阅者仍应收到");
  termA = events.find((e) => e.type === "background/state" && e.taskId === taskA && e.state === "completed");
  assert.ok(termA !== undefined);
  const n: any = delivered[0];
  assert.ok(Object.isFrozen(n));
  assert.strictEqual(n.noticeId, "bgn:" + taskA);
  assert.strictEqual(n.taskId, taskA);
  assert.strictEqual(n.jobId, "job-a");
  assert.strictEqual(n.ownerSessionId, "owner-1");
  assert.strictEqual(n.origin, "delegate");
  assert.strictEqual(n.skill, "co-fixer");
  assert.strictEqual(n.title, "delegate:co-fixer");
  assert.strictEqual(n.attempt, 1);
  assert.strictEqual(n.dispatchId, "d-a");
  assert.strictEqual(n.childSessionId, "ca");
  assert.strictEqual(n.runId, "ca");
  assert.strictEqual(n.state, "completed");
  assert.strictEqual(n.outcome, "completed");
  assert.strictEqual(n.stopReason, "completed");
  assert.strictEqual(n.at, termA.at);
  assert.strictEqual(relay.hasNotified(taskA), true);
  assert.strictEqual(relay.getNotice(taskA), n);
  assert.strictEqual(listenerGot[0], n);
  const st: any = relay.stats();
  assert.strictEqual(st.recorded, 1);
  assert.strictEqual(st.duplicates, 0);
  assert.strictEqual(st.invalid, 0);
  assert.strictEqual(st.failed, 0);
});

await check("C1 重复结算 / 重试 attempt 2 的终态 / 篡改终态：同一任务不再发第二条通知", async () => {
  assert.strictEqual(await reg.settleTask(taskA, { state: "completed", outcome: "completed" }), false, "同一任务重复结算被 registry 拒绝");
  assert.strictEqual(delivered.length, 1);
  const clones = [
    { ...termA, eventId: "evt-term-dup-same", at: termA.at + 1 },
    { ...termA, eventId: "evt-term-retry", at: termA.at + 2, attempt: 2, dispatchId: "d-a2", childSessionId: "ca2", runId: "ca2", outcome: "completed" },
    { ...termA, eventId: "evt-term-late-failed", at: termA.at + 3, state: "failed", previous: "running", outcome: "failed" },
  ];
  for (const clone of clones) {
    assert.strictEqual(validateBackgroundEvent(clone).ok, true, "克隆事件必须仍合契约");
    assert.strictEqual(relay.ingest(clone), false);
  }
  assert.strictEqual(delivered.length, 1);
  assert.strictEqual(listenerGot.length, 1);
  const st: any = relay.stats();
  assert.strictEqual(st.recorded, 1);
  assert.ok(st.duplicates >= 3, "重复终态 / 重试终态 / 篡改终态都应被去重（实际 " + st.duplicates + "）");
  assert.strictEqual(st.failed, 0);
  assert.strictEqual(relay.getNotice(taskA)?.state, "completed");
  assert.strictEqual(relay.getNotice(taskA)?.attempt, 1);
});

let taskB = "";
await check("A2/B2 cancel：control accepted/applied 不通知；只有 cancelled 终态通知一次（无 outcome），带 delegate_batch/itemId", async () => {
  const draft = reg.prepareTask({ origin: "delegate_batch", ownerSessionId: "owner-2", parentSessionId: "owner-2", skill: "co-explorer", title: "batch item", itemId: "item-1" });
  taskB = draft.taskId;
  await reg.bindJob(taskB, "job-b");
  await reg.bindAttempt(taskB, { attempt: 1, dispatchId: "d-b1", childSessionId: "cb", runId: "cb" });
  const before = delivered.length;
  await reg.cancel({ taskId: taskB, actorSessionId: "owner-2", reason: "user-cancel" });
  const controls = events.filter((e) => e.taskId === taskB && e.type === "background/control");
  assert.ok(controls.length >= 2, "cancel 至少产生 accepted + applied 两条 control");
  assert.strictEqual(delivered.length, before + 1, "control 事件不得产生通知；只有终态通知一次");
  const n: any = delivered[delivered.length - 1];
  assert.strictEqual(n.taskId, taskB);
  assert.strictEqual(n.state, "cancelled");
  assert.strictEqual(n.outcome, undefined);
  assert.ok(!("outcome" in n), "cancelled 不带 outcome");
  assert.strictEqual(n.attempt, 1);
  assert.strictEqual(n.dispatchId, "d-b1");
  assert.strictEqual(n.childSessionId, "cb");
  assert.strictEqual(n.origin, "delegate_batch");
  assert.strictEqual(n.itemId, "item-1");
  assert.strictEqual(n.skill, "co-explorer");
  assert.strictEqual(n.ownerSessionId, "owner-2");
  assert.strictEqual(n.jobId, "job-b");
});

await check("A3 control（含 rejected 克隆）永不通知、不重置去重状态", () => {
  const before = delivered.length;
  const stBefore: any = relay.stats();
  const rejected = { ...events.find((e) => e.type === "background/control"), eventId: "evt-control-rejected-x", stage: "rejected", code: "TERMINAL" };
  assert.strictEqual(validateBackgroundEvent(rejected).ok, true);
  assert.strictEqual(relay.ingest(rejected), false);
  assert.strictEqual(delivered.length, before);
  const st: any = relay.stats();
  assert.strictEqual(st.ignoredNonTerminal, stBefore.ignoredNonTerminal + 1);
  assert.strictEqual(st.duplicates, stBefore.duplicates);
  assert.strictEqual(relay.getNotice(taskB)?.state, "cancelled");
  assert.strictEqual(relay.getNotice(taskA)?.state, "completed");
});

let taskC = "";
await check("B3/C2 重试 attempt：中途 running(attempt 2) 不通知；终态只通知一次且归属当前 attempt", async () => {
  const draft = reg.prepareTask({ origin: "delegate", ownerSessionId: "owner-3", parentSessionId: "owner-3", skill: "co-fixer", title: "retry me" });
  taskC = draft.taskId;
  await reg.bindJob(taskC, "job-c");
  await reg.bindAttempt(taskC, { attempt: 1, dispatchId: "d-c1", childSessionId: "cc1", runId: "cc1" });
  assert.strictEqual(relay.hasNotified(taskC), false);
  const before = delivered.length;
  await reg.bindAttempt(taskC, { attempt: 2, dispatchId: "d-c2", childSessionId: "cc2", runId: "cc2" });
  assert.ok(events.some((e) => e.taskId === taskC && e.type === "background/state" && e.state === "running" && e.attempt === 2));
  assert.strictEqual(delivered.length, before, "running(attempt 2) 不是终态，不通知");
  assert.strictEqual(relay.hasNotified(taskC), false);
  const ok = await reg.settleTask(taskC, { state: "completed", outcome: "completed" });
  assert.strictEqual(ok, true);
  assert.strictEqual(delivered.length, before + 1);
  const n: any = delivered[delivered.length - 1];
  assert.strictEqual(n.taskId, taskC);
  assert.strictEqual(n.attempt, 2);
  assert.strictEqual(n.dispatchId, "d-c2");
  assert.strictEqual(n.childSessionId, "cc2");
  assert.strictEqual(n.runId, "cc2");
  assert.strictEqual(n.state, "completed");
  assert.strictEqual(n.outcome, "completed");
  const st: any = relay.stats();
  assert.strictEqual(st.recorded, delivered.length);
  assert.strictEqual(st.failed, 0);
});

let taskD = "";
await check("C3 旧 attempt 的终态（新 eventId、合契约）在任务未终态时到达：按旧证据丢弃，不通知不串任务；随后真实终态正常通知", async () => {
  const draft = reg.prepareTask({ origin: "delegate", ownerSessionId: "owner-4", parentSessionId: "owner-4", skill: "co-fixer", title: "stale attempt" });
  taskD = draft.taskId;
  await reg.bindJob(taskD, "job-d");
  await reg.bindAttempt(taskD, { attempt: 1, dispatchId: "d-d1", childSessionId: "cd1", runId: "cd1" });
  await reg.bindAttempt(taskD, { attempt: 2, dispatchId: "d-d2", childSessionId: "cd2", runId: "cd2" });
  const stale: any = {
    ...termA,
    eventId: "evt-stale-d-attempt1",
    taskId: taskD,
    jobId: "job-d",
    attempt: 1,
    dispatchId: "d-d1",
    childSessionId: "cd1",
    runId: "cd1",
    state: "failed",
    previous: "running",
    outcome: "failed",
    at: termA.at + 5,
  };
  delete stale.stopReason;
  assert.strictEqual(validateBackgroundEvent(stale).ok, true);
  const before = delivered.length;
  const stBefore: any = relay.stats();
  assert.strictEqual(relay.ingest(stale), false);
  assert.strictEqual(delivered.length, before);
  assert.strictEqual(relay.stats().ignoredStale, stBefore.ignoredStale + 1);
  assert.strictEqual(relay.hasNotified(taskD), false);
  const ok = await reg.settleTask(taskD, { state: "failed", outcome: "failed", reason: "boom" });
  assert.strictEqual(ok, true);
  assert.strictEqual(delivered.length, before + 1);
  const n: any = delivered[delivered.length - 1];
  assert.strictEqual(n.taskId, taskD);
  assert.strictEqual(n.attempt, 2);
  assert.strictEqual(n.dispatchId, "d-d2");
  assert.strictEqual(n.childSessionId, "cd2");
  assert.strictEqual(n.state, "failed");
  assert.strictEqual(n.outcome, "failed");
  assert.strictEqual(n.reason, "boom");
});

await check("C4 jobId 已归属其它已通知任务的事件：不串通知（ignoredStale）", () => {
  const foreign = { ...termA, eventId: "evt-foreign-job", taskId: "bgt-foreign", jobId: "job-a", dispatchId: "d-foreign", childSessionId: "c-foreign", runId: "c-foreign" };
  assert.strictEqual(validateBackgroundEvent(foreign).ok, true);
  const before = delivered.length;
  const stBefore: any = relay.stats();
  assert.strictEqual(relay.ingest(foreign), false);
  assert.strictEqual(delivered.length, before);
  assert.strictEqual(relay.stats().ignoredStale, stBefore.ignoredStale + 1);
  assert.strictEqual(relay.hasNotified("bgt-foreign"), false);
});

await check("C5 非法事件（null / 非 background 类型 / 空关联键）不计通知并计入 invalid", () => {
  const before = delivered.length;
  const stBefore: any = relay.stats();
  assert.strictEqual(relay.ingest(null), false);
  assert.strictEqual(relay.ingest({ type: "delegate/end", version: 1 }), false);
  assert.strictEqual(relay.ingest({ ...termA, eventId: "", taskId: "" }), false);
  const st: any = relay.stats();
  assert.strictEqual(delivered.length, before);
  assert.strictEqual(st.invalid, stBefore.invalid + 3);
  assert.ok(warns.some((w) => w.includes("拒绝非法 background 事件")));
});

await check("D1 deliver 抛错：通知仍只入账一次（不重发、不重试）；后续不同任务不受影响", () => {
  let calls = 0;
  const w: string[] = [];
  const r = createBackgroundNoticeRelay({ deliver: () => { calls += 1; throw new Error("sink down"); }, logger: { warn: (m) => w.push(m) } });
  const t = { ...termA, eventId: "evt-throw-1", taskId: "bgt-throw", jobId: "job-throw", dispatchId: "d-throw", childSessionId: "c-throw", runId: "c-throw" };
  assert.strictEqual(validateBackgroundEvent(t).ok, true);
  assert.strictEqual(r.ingest(t), true);
  assert.strictEqual(calls, 1);
  assert.strictEqual(r.stats().recorded, 1);
  assert.strictEqual(r.stats().failed, 1);
  assert.ok(w.some((x) => x.includes("通知出口失败")));
  assert.strictEqual(r.hasNotified("bgt-throw"), true);
  assert.strictEqual(r.ingest({ ...t, eventId: "evt-throw-2" }), false);
  assert.strictEqual(calls, 1, "重复/重试事件不得再次调用 deliver");
  assert.strictEqual(r.stats().duplicates, 1);
  assert.strictEqual(r.stats().recorded, 1);
  const other = { ...t, eventId: "evt-throw-3", taskId: "bgt-throw-2", jobId: "job-throw-2", dispatchId: "d-throw-2" };
  assert.strictEqual(r.ingest(other), true);
  assert.strictEqual(calls, 2);
  assert.strictEqual(r.stats().recorded, 2);
  assert.strictEqual(r.stats().failed, 2);
});

await check("D2 deliver 异步 reject：被捕获计入 failed，不重发", async () => {
  const w: string[] = [];
  let calls = 0;
  const r = createBackgroundNoticeRelay({ deliver: async () => { calls += 1; throw new Error("async sink down"); }, logger: { warn: (m) => w.push(m) } });
  const t = { ...termA, eventId: "evt-async-1", taskId: "bgt-async", jobId: "job-async", dispatchId: "d-async", childSessionId: "c-async", runId: "c-async" };
  assert.strictEqual(validateBackgroundEvent(t).ok, true);
  assert.strictEqual(r.ingest(t), true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.strictEqual(calls, 1);
  assert.strictEqual(r.stats().failed, 1);
  assert.strictEqual(r.stats().recorded, 1);
  assert.ok(w.some((x) => x.includes("异步失败")));
  assert.strictEqual(r.ingest({ ...t, eventId: "evt-async-2" }), false);
  assert.strictEqual(calls, 1);
});

await check("E dispose 后不再接纳、计数不清零；服务名与既有回包文案保持", () => {
  assert.strictEqual(COHUB_BACKGROUND_NOTICES_SERVICE, "cohubBackgroundNotices");
  assert.ok(formatBackgroundSubmittedNotice("co-fixer", "job-1").includes("已在后台启动：co-fixer（job: job-1）"));
  assert.ok(formatBackgroundSubmittedNotice("co-fixer", "job-1").includes("默认等完成通知"));
  assert.ok(formatBackgroundBatchNotice().includes("默认等完成通知"));
  assert.ok(formatBackgroundBatchNotice().includes("job_kill"));
  const before: any = relay.stats();
  relay.dispose();
  const fresh = { ...termA, eventId: "evt-after-dispose", taskId: "bgt-after", jobId: "job-after", dispatchId: "d-after", childSessionId: "c-after", runId: "c-after" };
  assert.strictEqual(validateBackgroundEvent(fresh).ok, true);
  assert.strictEqual(relay.ingest(fresh), false);
  assert.strictEqual(relay.hasNotified(taskA), false);
  assert.deepStrictEqual(relay.stats(), before, "dispose 不清零累计计数");
  reg.dispose();
});

const createdTemplate: any = events.find((e) => e.type === "background/task-created");
function fCreated(taskId: string, jobId: string, title: string): any {
  return { ...createdTemplate, eventId: "evt-f-created-" + taskId, taskId, jobId, title, at: 1 };
}
function fTerminal(taskId: string, jobId: string, attempt: number, eventId: string): any {
  return {
    ...termA,
    eventId,
    taskId,
    jobId,
    attempt,
    dispatchId: "d-" + taskId + "-" + attempt,
    childSessionId: "c-" + taskId,
    runId: "r-" + taskId,
    state: "completed",
    outcome: "completed",
    at: 100 + attempt,
  };
}

await check("F1/S6：maxNotices=2 超限淘汰最旧终态通知并同步清 notifiedJobs/meta/maxAttempt（旧 attempt 可重新入账且不复活元数据）", () => {
  assert.ok(createdTemplate !== undefined, "真实 task-created 模板存在");
  const w: string[] = [];
  const r = createBackgroundNoticeRelay({ maxNotices: 2, logger: { warn: (m) => w.push(String(m)) }, now: () => 333 });
  const c1 = fCreated("f-t1", "f-j1", "F1-Title");
  assert.strictEqual(validateBackgroundEvent(c1).ok, true, "合成的 task-created 合契约");
  assert.strictEqual(r.ingest(c1), false);
  const e1 = fTerminal("f-t1", "f-j1", 2, "evt-f1-term1");
  assert.strictEqual(validateBackgroundEvent(e1).ok, true);
  assert.strictEqual(r.ingest(e1), true);
  assert.strictEqual(r.stats().recorded, 1);
  assert.strictEqual(r.hasNotified("f-t1"), true);
  assert.strictEqual(r.getNotice("f-t1")?.title, "F1-Title");
  assert.strictEqual(r.getNotice("f-t1")?.attempt, 2);
  const c2 = fCreated("f-t2", "f-j2", "F2-Title");
  assert.strictEqual(validateBackgroundEvent(c2).ok, true);
  assert.strictEqual(r.ingest(c2), false);
  const e2 = fTerminal("f-t2", "f-j2", 1, "evt-f1-term2");
  assert.strictEqual(validateBackgroundEvent(e2).ok, true);
  assert.strictEqual(r.ingest(e2), true);
  assert.strictEqual(r.stats().recorded, 2);
  assert.strictEqual(r.hasNotified("f-t2"), true);
  assert.strictEqual(r.getNotice("f-t2")?.title, "F2-Title");
  // 第三条终态通知无 task-created 元数据；入账前 noticesByTask 已满 → 淘汰最旧 f-t1（连同其 job/meta/maxAttempt）。
  const e3 = fTerminal("f-t3", "f-j3", 1, "evt-f1-term3");
  assert.strictEqual(validateBackgroundEvent(e3).ok, true);
  assert.strictEqual(r.ingest(e3), true);
  assert.strictEqual(r.stats().recorded, 3);
  assert.strictEqual(r.hasNotified("f-t1"), false, "最旧终态通知 f-t1 被淘汰");
  assert.strictEqual(r.getNotice("f-t1"), undefined);
  assert.strictEqual(r.hasNotified("f-t2"), true);
  assert.strictEqual(r.hasNotified("f-t3"), true);
  assert.strictEqual(r.getNotice("f-t3")?.title, undefined);
  // f-t1 的 maxAttemptByTask（2）与 metaByTask 已随淘汰清除：迟到的旧 attempt=1 终态不再被 ignoredStale，且拿不到旧 title。
  const e1Old = fTerminal("f-t1", "f-j1", 1, "evt-f1-term1-oldattempt");
  assert.strictEqual(validateBackgroundEvent(e1Old).ok, true);
  assert.strictEqual(r.ingest(e1Old), true, "被淘汰任务的旧 attempt 作为新通知重新入账");
  const st: any = r.stats();
  assert.strictEqual(st.recorded, 4);
  assert.strictEqual(st.ignoredStale, 0);
  assert.strictEqual(r.hasNotified("f-t1"), true);
  assert.strictEqual(r.getNotice("f-t1")?.attempt, 1);
  assert.strictEqual(r.getNotice("f-t1")?.title, undefined, "metaByTask 已随淘汰清除，不复活旧元数据");
  assert.strictEqual(r.hasNotified("f-t2"), false, "重新入账 f-t1 时淘汰当前最旧 f-t2");
  assert.strictEqual(r.getNotice("f-t2"), undefined);
  assert.strictEqual(r.hasNotified("f-t3"), true);
  assert.ok(st.recorded - st.duplicates - st.invalid === 4, "累计 recorded 只增不减（淘汰不回退计数）");
});

await check("F2/S6：被淘汰通知的 jobId 归属（notifiedJobs）同步释放，可被新任务通知重新使用", () => {
  const r = createBackgroundNoticeRelay({ maxNotices: 1, now: () => 444 });
  const j1 = fTerminal("f-jr1", "jr-shared", 1, "evt-f2-j1");
  assert.strictEqual(validateBackgroundEvent(j1).ok, true);
  assert.strictEqual(r.ingest(j1), true);
  const blocked = fTerminal("f-jr2", "jr-shared", 1, "evt-f2-j2");
  assert.strictEqual(validateBackgroundEvent(blocked).ok, true);
  assert.strictEqual(r.ingest(blocked), false, "jobId 仍归属未淘汰的 f-jr1 → 拒绝串通知");
  assert.strictEqual(r.stats().ignoredStale, 1);
  assert.strictEqual(r.hasNotified("f-jr2"), false);
  const j3 = fTerminal("f-jr3", "jr-other", 1, "evt-f2-j3");
  assert.strictEqual(validateBackgroundEvent(j3).ok, true);
  assert.strictEqual(r.ingest(j3), true, "新任务 f-jr3 入账并淘汰唯一旧通知 f-jr1");
  assert.strictEqual(r.hasNotified("f-jr1"), false);
  assert.strictEqual(r.hasNotified("f-jr3"), true);
  const j4 = fTerminal("f-jr4", "jr-shared", 1, "evt-f2-j4");
  assert.strictEqual(validateBackgroundEvent(j4).ok, true);
  assert.strictEqual(r.ingest(j4), true, "f-jr1 淘汰后 notifiedJobs 中 jr-shared 归属已同步清除");
  const st: any = r.stats();
  assert.strictEqual(st.recorded, 3);
  assert.strictEqual(st.ignoredStale, 1);
  assert.strictEqual(r.hasNotified("f-jr4"), true);
  assert.strictEqual(r.getNotice("f-jr4")?.jobId, "jr-shared");
  assert.strictEqual(r.hasNotified("f-jr3"), false, "f-jr4 入账时淘汰 f-jr3");
});

await check("F3/S6：非法 maxNotices（0）回退默认上限，不把容量当 0/1 误淘汰", () => {
  const r = createBackgroundNoticeRelay({ maxNotices: 0 });
  for (let i = 1; i <= 3; i += 1) {
    const e = fTerminal("f-fb" + i, "f-fb-job" + i, 1, "evt-f3-fb" + i);
    assert.strictEqual(validateBackgroundEvent(e).ok, true);
    assert.strictEqual(r.ingest(e), true);
  }
  assert.strictEqual(r.stats().recorded, 3);
  for (let i = 1; i <= 3; i += 1) {
    assert.strictEqual(r.hasNotified("f-fb" + i), true);
    assert.ok(r.getNotice("f-fb" + i) !== undefined);
  }
});

console.log("\n结果: " + passed + " PASS / " + failures.length + " FAIL");
if (failures.length > 0) {
  for (const failure of failures) console.log("  ✗ " + failure);
  process.exitCode = 1;
}
