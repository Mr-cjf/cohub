// test/lifecycle-background.ts —— 批 3：lifecycle 消费 background/* 独立事件族 + end 只表终态 + v1 兼容。
//
// 覆盖：
//   A. delegate/end 只对终态 outcome（completed/failed/cancelled/timeout/aborted）发出；非终态一律丢弃并 warn。
//   B. background/task-created|control|state 是独立事件族：经 on("background/…") / subscribeBackground 消费，
//      绝不混入 delegate/start|bind|end、subscribe()、typed delegate 订阅或 getDispatch 表。
//   C. 真实 BackgroundTasksService（publish → lifecycle.ingestBackgroundEvent）联调：
//      终态后迟到/篡改 state 拒收、重复 eventId 去重、旧 attempt 迟到 state 拒收、非法事件拒收。
//   D. control 事件独立转发：不产生 delegate/end、不改任务快照、不携带路由回执字段。
//   E. v1 向后兼容：COHUB_LIFECYCLE_VERSION=1、既有 delegate 事件名/字段语义不变；dispose 后不再接纳。
// 用法：node test/lifecycle-background.ts（node >= 24 类型剥离；离线、不写盘）。
import assert from "node:assert";
import {
  COHUB_LIFECYCLE_PROTOCOL,
  COHUB_LIFECYCLE_VERSION,
  LIFECYCLE_TERMINAL_OUTCOMES,
  createLifecycleService,
  isLifecycleTerminalOutcome,
} from "../src/lifecycle.ts";
import {
  BACKGROUND_TERMINAL_STATES,
  COHUB_BACKGROUND_CONTRACT_VERSION,
  COHUB_BACKGROUND_PROTOCOL,
  validateBackgroundEvent,
} from "../src/native-capabilities.ts";
import { createBackgroundTaskRegistry } from "../src/background-tasks.ts";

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
function group(title: string): void {
  console.log("\n── " + title);
}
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

const warns: string[] = [];
const service = createLifecycleService({
  readConfig: () => ({}),
  logger: { warn: (...args: unknown[]) => { warns.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" ")); } },
  pollIntervalMs: 600_000,
});
const delegateSeen: any[] = [];
const backgroundSeen: any[] = [];
const typed: Record<string, any[]> = { "background/task-created": [], "background/control": [], "background/state": [] };
const delegateTyped: any[] = [];
service.subscribe((event) => delegateSeen.push(event));
service.subscribeBackground((event) => backgroundSeen.push(event));
service.on("background/task-created", (event) => typed["background/task-created"].push(event));
service.on("background/control", (event) => typed["background/control"].push(event));
service.on("background/state", (event) => typed["background/state"].push(event));
for (const type of ["delegate/start", "delegate/bind", "delegate/end"] as const) {
  service.on(type, (event) => delegateTyped.push(event));
}
const obs = service.observer;

group("A. delegate/end 只表终态");
await check("非终态 outcome（queued/running/interrupting/paused/非法值/undefined）一律不触发 delegate/end", () => {
  obs.onAttemptStart!({ skill: "co-fixer", attempt: 1, rootSessionId: "root-bg", parentSessionId: "parent-bg", task: "t", startedAt: 10, dispatchId: "d-bg-1" });
  obs.onAttemptBind!({ skill: "co-fixer", attempt: 1, childSessionId: "c-bg-1", dispatchId: "d-bg-1" });
  for (const bad of ["queued", "running", "interrupting", "paused", "bogus", undefined]) {
    obs.onAttempt!({ skill: "co-fixer", attempt: 1, childSessionId: "c-bg-1", startedAt: 10, endedAt: 20, outcome: bad as any, dispatchId: "d-bg-1" });
  }
  assert.strictEqual(delegateSeen.filter((e) => e.type === "delegate/end").length, 0, "非终态不得发出 delegate/end");
  assert.ok(delegateSeen.some((e) => e.type === "delegate/start" && e.dispatchId === "d-bg-1"), "start 不受影响");
  assert.ok(delegateSeen.some((e) => e.type === "delegate/bind" && e.dispatchId === "d-bg-1"), "bind 不受影响");
  assert.ok(warns.some((w) => w.includes("非终态 outcome")), "应 warn 提示丢弃原因");
});
await check("终态 outcome 正常发出且仅一次；重复/迟到/非终态不再发（终态幂等）", () => {
  obs.onAttempt!({ skill: "co-fixer", attempt: 1, childSessionId: "c-bg-1", startedAt: 10, endedAt: 30, outcome: "completed", dispatchId: "d-bg-1" });
  const ends = delegateSeen.filter((e) => e.type === "delegate/end" && e.dispatchId === "d-bg-1");
  assert.strictEqual(ends.length, 1);
  const end: any = ends[0];
  assert.strictEqual(end.version, 1);
  assert.strictEqual(end.type, "delegate/end");
  assert.strictEqual(end.outcome, "completed");
  assert.strictEqual(end.childSessionId, "c-bg-1");
  assert.ok(Object.isFrozen(end));
  for (const later of ["completed", "failed", "aborted", "paused", "running"]) {
    obs.onAttempt!({ skill: "co-fixer", attempt: 1, childSessionId: "c-bg-1", startedAt: 10, endedAt: 40, outcome: later as any, dispatchId: "d-bg-1" });
  }
  assert.strictEqual(delegateSeen.filter((e) => e.type === "delegate/end" && e.dispatchId === "d-bg-1").length, 1, "同一 dispatchId 的 end 只发一次");
});
await check("completed/failed/cancelled/timeout/aborted 五种终态均被接受，白名单之外一律不是终态", () => {
  assert.deepStrictEqual([...LIFECYCLE_TERMINAL_OUTCOMES], ["completed", "failed", "cancelled", "timeout", "aborted"]);
  for (const outcome of LIFECYCLE_TERMINAL_OUTCOMES) {
    const dispatchId = "d-term-" + outcome;
    obs.onAttemptStart!({ skill: "co-fixer", attempt: 1, rootSessionId: "r-term", parentSessionId: "p-term", task: "t", startedAt: 1, dispatchId });
    obs.onAttempt!({ skill: "co-fixer", attempt: 1, childSessionId: "c-" + outcome, startedAt: 1, endedAt: 2, outcome: outcome as any, dispatchId });
    const ends = delegateSeen.filter((e) => e.type === "delegate/end" && e.dispatchId === dispatchId);
    assert.strictEqual(ends.length, 1, outcome + " 应发出且仅发一次 delegate/end");
    assert.strictEqual(ends[0].outcome, outcome);
  }
  for (const state of BACKGROUND_TERMINAL_STATES) {
    assert.ok(isLifecycleTerminalOutcome(state), state + " 与 background 终态同口径");
  }
  for (const bad of ["queued", "running", "interrupting", "paused", "", 1, null, undefined, {}]) {
    assert.strictEqual(isLifecycleTerminalOutcome(bad), false);
  }
});
const delegateCountBefore = delegateSeen.length;

group("B. background/* 独立事件族（真实 BackgroundTasksService → lifecycle）");
const registryEvents: any[] = [];
const reg = createBackgroundTaskRegistry({
  ctx: makeRc4Ctx(),
  publish: (event: any) => {
    registryEvents.push(event);
    service.ingestBackgroundEvent(event);
  },
});
let task1 = "";
let term1: any;
await check("准备+绑定：task-created/state 进入 lifecycle 消费面，不进 delegate 流、不产生 delegate/end", async () => {
  const draft = reg.prepareTask({
    origin: "delegate",
    ownerSessionId: "owner-1",
    parentSessionId: "owner-1",
    rootSessionId: "root-1",
    skill: "co-fixer",
    title: "delegate:co-fixer",
  });
  task1 = draft.taskId;
  await reg.bindJob(task1, "job-1");
  await reg.bindAttempt(task1, { attempt: 1, dispatchId: "d-run-1", childSessionId: "c-run-1", runId: "c-run-1" });
  const created = backgroundSeen.filter((e) => e.type === "background/task-created" && e.taskId === task1);
  assert.strictEqual(created.length, 1);
  assert.strictEqual(created[0].protocol, COHUB_BACKGROUND_PROTOCOL);
  assert.strictEqual(created[0].version, COHUB_BACKGROUND_CONTRACT_VERSION);
  assert.strictEqual(created[0].version, COHUB_LIFECYCLE_VERSION);
  assert.strictEqual(created[0].origin, "delegate");
  assert.strictEqual(created[0].skill, "co-fixer");
  const running = backgroundSeen.filter((e) => e.type === "background/state" && e.taskId === task1 && e.state === "running");
  assert.ok(running.length >= 1, "running state 应已发布");
  assert.strictEqual(running[0].attempt, 1);
  assert.strictEqual(running[0].dispatchId, "d-run-1");
  assert.strictEqual(running[0].childSessionId, "c-run-1");
  assert.ok(backgroundSeen.some((e) => e.type === "background/state" && e.taskId === task1 && e.state === "queued"));
  // typed background 订阅收到
  assert.strictEqual(typed["background/task-created"].filter((e) => e.taskId === task1).length, 1);
  assert.ok(typed["background/state"].filter((e) => e.taskId === task1).length >= 2);
  // 绝不混入 delegate 流
  assert.strictEqual(delegateSeen.length, delegateCountBefore, "background 事件不得进入 subscribe()");
  assert.strictEqual(delegateTyped.filter((e) => e.dispatchId === "d-run-1").length, 0, "background 事件不得进入 typed delegate 订阅");
  for (const e of delegateSeen) assert.ok(String(e.type).startsWith("delegate/"));
  for (const e of backgroundSeen) assert.ok(String(e.type).startsWith("background/"));
  // 生命周期独立快照
  const snap: any = service.getBackgroundTask(task1);
  assert.ok(snap !== undefined);
  assert.ok(Object.isFrozen(snap));
  assert.strictEqual(snap.taskId, task1);
  assert.strictEqual(snap.origin, "delegate");
  assert.strictEqual(snap.jobId, "job-1");
  assert.strictEqual(snap.attempt, 1);
  assert.strictEqual(snap.dispatchId, "d-run-1");
  assert.strictEqual(snap.childSessionId, "c-run-1");
  assert.strictEqual(snap.state, "running");
  assert.strictEqual(snap.terminal, undefined);
  // 合契约
  for (const e of registryEvents) assert.strictEqual(validateBackgroundEvent(e).ok, true, "registry 事件必须合 cohub.background/1");
});
await check("settleTask(completed)：终态 state 仅一条且字段/关联齐全，快照收口，仍无 delegate/end", async () => {
  const ok = await reg.settleTask(task1, { state: "completed", outcome: "completed", stopReason: "completed" });
  assert.strictEqual(ok, true);
  const terms = backgroundSeen.filter((e) => e.type === "background/state" && e.taskId === task1 && (BACKGROUND_TERMINAL_STATES as readonly string[]).includes(e.state));
  assert.strictEqual(terms.length, 1);
  term1 = terms[0];
  assert.strictEqual(term1.state, "completed");
  assert.strictEqual(term1.outcome, "completed");
  assert.strictEqual(term1.attempt, 1);
  assert.strictEqual(term1.dispatchId, "d-run-1");
  assert.strictEqual(term1.childSessionId, "c-run-1");
  assert.strictEqual(term1.ownerSessionId, "owner-1");
  assert.strictEqual(term1.jobId, "job-1");
  const snap: any = service.getBackgroundTask(task1);
  assert.strictEqual(snap.terminal, "completed");
  assert.strictEqual(snap.state, "completed");
  assert.strictEqual(snap.outcome, "completed");
  assert.strictEqual(delegateSeen.length, delegateCountBefore, "background 终态不得变成 delegate/end");
  assert.strictEqual(delegateSeen.filter((e) => e.type === "delegate/end" && e.dispatchId === "d-run-1").length, 0);
});
await check("终态后迟到/篡改 state、重复 eventId、非法事件一律拒收且不触达订阅者", () => {
  const before = backgroundSeen.length;
  const late = { ...term1, eventId: "evt-late-failed-1", state: "failed", previous: "running", outcome: "failed", at: term1.at + 1 };
  assert.strictEqual(validateBackgroundEvent(late).ok, true);
  assert.strictEqual(service.ingestBackgroundEvent(late), false, "终态之后不得再接受 state");
  assert.strictEqual(service.ingestBackgroundEvent(term1), false, "重复 eventId 必须去重");
  assert.strictEqual(service.ingestBackgroundEvent({ type: "background/state", taskId: task1 }), false, "非法事件拒收");
  assert.strictEqual(service.ingestBackgroundEvent({ ...term1, type: "delegate/end", eventId: "evt-x", outcome: "completed" }), false, "delegate/end 不是 background 类型");
  assert.strictEqual(service.ingestBackgroundEvent(null), false);
  assert.strictEqual(service.ingestBackgroundEvent("background/state"), false);
  assert.strictEqual(backgroundSeen.length, before, "被丢弃的事件不得到达订阅者");
  const snap: any = service.getBackgroundTask(task1);
  assert.strictEqual(snap.terminal, "completed");
  assert.strictEqual(snap.state, "completed");
  assert.strictEqual(snap.outcome, "completed");
});

group("C. control 事件独立且不碰任务快照 / 路由回执");
let task2 = "";
await check("cancel 产生的 control 只进 control 订阅：不带终态语义、不改快照、不触发 end、无路由回执字段", async () => {
  const draft = reg.prepareTask({ origin: "delegate", ownerSessionId: "owner-1", parentSessionId: "owner-1", skill: "co-fixer", title: "delegate:co-fixer" });
  task2 = draft.taskId;
  await reg.bindJob(task2, "job-2");
  await reg.bindAttempt(task2, { attempt: 1, dispatchId: "d-run-2", childSessionId: "c-run-2", runId: "c-run-2" });
  const delegateBefore = delegateSeen.length;
  await reg.cancel({ taskId: task2, actorSessionId: "owner-1", reason: "test-cancel" });
  const controls = backgroundSeen.filter((e) => e.type === "background/control" && e.taskId === task2);
  assert.ok(controls.length >= 2, "cancel 至少产生 accepted + applied 两条 control");
  assert.ok(controls.some((e) => e.stage === "accepted" && e.action === "cancel"));
  assert.ok(controls.some((e) => e.stage === "applied" && e.action === "cancel"));
  for (const c of controls) {
    assert.ok(typeof c.taskId === "string" && c.taskId.length > 0);
    assert.strictEqual(typeof c.actorSessionId, "string");
    if (c.attempt !== undefined) assert.ok(c.attempt >= 1);
    assert.ok(!("selected" in c) && !("actual" in c) && !("phase" in c) && !("receipt" in c), "control 不得携带路由回执");
    assert.strictEqual(validateBackgroundEvent(c).ok, true);
  }
  assert.strictEqual(typed["background/control"].filter((e) => e.taskId === task2).length, controls.length);
  assert.strictEqual(delegateSeen.length, delegateBefore, "control 不产生任何 delegate 事件");
  const snap: any = service.getBackgroundTask(task2);
  assert.strictEqual(snap.state, "cancelled");
  assert.strictEqual(snap.terminal, "cancelled");
  assert.strictEqual(snap.outcome, undefined);
  assert.ok(!("selected" in snap) && !("actual" in snap) && !("receipt" in snap), "lifecycle 快照不承载路由回执");
  // 终态之后再喂一条新的 control（新 eventId）：仍被接纳并转发，但绝不改快照、不触发 end
  const before: any = { ...service.getBackgroundTask(task2) };
  const cloneControl = { ...controls[0], eventId: "evt-control-after-terminal", stage: "rejected", code: "TERMINAL", message: "late" };
  assert.strictEqual(validateBackgroundEvent(cloneControl).ok, true);
  const seenBefore = backgroundSeen.length;
  assert.strictEqual(service.ingestBackgroundEvent(cloneControl), true, "control 独立于 state 终态闸");
  assert.strictEqual(backgroundSeen.length, seenBefore + 1);
  assert.deepStrictEqual({ ...service.getBackgroundTask(task2) }, before, "control 不得改动任务快照");
  assert.strictEqual(delegateSeen.length, delegateBefore);
  assert.strictEqual(backgroundSeen.filter((e) => e.taskId === task2 && BACKGROUND_TERMINAL_STATES.includes(e.state)).length, 1, "control 不是终态 state");
  // control 的 dispatchId/attempt/childSessionId 是可选对账键：缺失时只按 taskId 转发，不得报错、不得改动快照。
  const bare: any = { ...controls[0], eventId: "evt-control-bare-task-only", controlId: "bgc-bare-task-only" };
  delete bare.dispatchId;
  delete bare.attempt;
  delete bare.childSessionId;
  assert.strictEqual(validateBackgroundEvent(bare).ok, true, "缺 dispatchId/attempt/childSessionId 的 control 仍合契约");
  assert.strictEqual(service.ingestBackgroundEvent(bare), true, "control 以 taskId 为主键接纳");
  assert.strictEqual(backgroundSeen.length, seenBefore + 2);
  assert.deepStrictEqual({ ...service.getBackgroundTask(task2) }, before, "缺关联键的 control 不改动任务快照");
  assert.strictEqual(delegateSeen.length, delegateBefore);
});

group("D. 重试 attempt：新 attempt 推进，旧 attempt 迟到 state 拒收（不串尝试）");
let task3 = "";
await check("attempt 2 生效；attempt 1 迟到 state（新 eventId）被拒；终态归属 attempt 2", async () => {
  const draft = reg.prepareTask({ origin: "delegate_batch", ownerSessionId: "owner-1", parentSessionId: "owner-1", skill: "co-fixer", title: "batch-item", itemId: "item-1" });
  task3 = draft.taskId;
  await reg.bindJob(task3, "job-3");
  await reg.bindAttempt(task3, { attempt: 1, dispatchId: "d-task3-1", childSessionId: "c-task3-1", runId: "c-task3-1" });
  const attempt1States = backgroundSeen.filter((e) => e.type === "background/state" && e.taskId === task3 && e.attempt === 1);
  assert.ok(attempt1States.length >= 1);
  const ok2 = await reg.bindAttempt(task3, { attempt: 2, dispatchId: "d-task3-2", childSessionId: "c-task3-2", runId: "c-task3-2" });
  assert.strictEqual(ok2, true);
  const states = backgroundSeen.filter((e) => e.type === "background/state" && e.taskId === task3);
  const attempt2 = states.filter((e) => e.attempt === 2);
  assert.ok(attempt2.length >= 1, "attempt 2 应发布新状态");
  assert.ok(attempt2.every((e) => e.dispatchId === "d-task3-2"));
  assert.ok(attempt2.some((e) => e.state === "running"));
  assert.ok(attempt2.every((e) => e.childSessionId === "c-task3-2"));
  const stale = { ...attempt1States[attempt1States.length - 1], eventId: "evt-stale-attempt1", at: Date.now() + 5 };
  assert.strictEqual(validateBackgroundEvent(stale).ok, true);
  const before = backgroundSeen.length;
  assert.strictEqual(service.ingestBackgroundEvent(stale), false, "旧 attempt 的 state 不得被接纳");
  assert.strictEqual(backgroundSeen.length, before);
  const snap: any = service.getBackgroundTask(task3);
  assert.strictEqual(snap.attempt, 2);
  assert.strictEqual(snap.dispatchId, "d-task3-2");
  assert.strictEqual(snap.childSessionId, "c-task3-2");
  assert.strictEqual(snap.state, "running");
  const ok3 = await reg.settleTask(task3, { state: "failed", outcome: "failed", reason: "boom" });
  assert.strictEqual(ok3, true);
  const terms = backgroundSeen.filter((e) => e.type === "background/state" && e.taskId === task3 && (BACKGROUND_TERMINAL_STATES as readonly string[]).includes(e.state));
  assert.strictEqual(terms.length, 1);
  assert.strictEqual(terms[0].attempt, 2);
  assert.strictEqual(terms[0].dispatchId, "d-task3-2");
  assert.strictEqual(terms[0].childSessionId, "c-task3-2");
  assert.strictEqual(terms[0].state, "failed");
  assert.strictEqual(terms[0].outcome, "failed");
  assert.strictEqual(terms[0].reason, "boom");
  assert.strictEqual(delegateSeen.length, delegateCountBefore, "整个 background 流程不产生任何 delegate 事件");
});

group("E. v1 向后兼容 + dispose");
await check("COHUB_LIFECYCLE_VERSION=1 / protocol 不变；delegate 事件字段语义保持 v1 形状", () => {
  assert.strictEqual(COHUB_LIFECYCLE_VERSION, 1);
  assert.strictEqual(COHUB_LIFECYCLE_PROTOCOL, "cohub.lifecycle/1");
  assert.strictEqual(COHUB_BACKGROUND_CONTRACT_VERSION, COHUB_LIFECYCLE_VERSION);
  assert.strictEqual(COHUB_BACKGROUND_PROTOCOL, "cohub.background/1");
  const end: any = delegateSeen.find((e) => e.type === "delegate/end" && e.dispatchId === "d-bg-1");
  for (const key of ["version", "type", "dispatchId", "skill", "attempt", "childSessionId", "startedAt", "endedAt", "outcome"]) {
    assert.ok(key in end, "v1 delegate/end 字段缺失：" + key);
  }
  assert.strictEqual(end.version, 1);
  const start: any = delegateSeen.find((e) => e.type === "delegate/start" && e.dispatchId === "d-bg-1");
  for (const key of ["version", "type", "dispatchId", "skill", "attempt", "rootSessionId", "parentSessionId", "task", "startedAt"]) {
    assert.ok(key in start, "v1 delegate/start 字段缺失：" + key);
  }
  const bind: any = delegateSeen.find((e) => e.type === "delegate/bind" && e.dispatchId === "d-bg-1");
  for (const key of ["version", "type", "dispatchId", "skill", "attempt", "childSessionId", "boundAt"]) {
    assert.ok(key in bind, "v1 delegate/bind 字段缺失：" + key);
  }
  // delegate typed 订阅只收到 delegate 事件（共 3 个 dispatch：d-bg-1、5 个 d-term-*）
  assert.strictEqual(delegateTyped.length, delegateSeen.length);
  for (const e of delegateTyped) assert.ok(String(e.type).startsWith("delegate/"));
  // 独立事件族的 kind 不重叠
  for (const e of backgroundSeen) assert.notStrictEqual(e.type, "delegate/end");
});
await check("dispose 后不再接纳 background 事件、快照清空；已发布事件不受影响", () => {
  service.dispose();
  assert.strictEqual(service.ingestBackgroundEvent({ ...term1, eventId: "evt-after-dispose" }), false);
  assert.strictEqual(service.getBackgroundTask(task1), undefined);
  assert.strictEqual(service.getBackgroundTask(task3), undefined);
  reg.dispose();
});

console.log("\n结果: " + passed + " PASS / " + failures.length + " FAIL");
if (failures.length > 0) {
  for (const failure of failures) console.log("  ✗ " + failure);
  process.exitCode = 1;
}
