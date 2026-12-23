// test/background-step-pause.ts —— 控制表步骤边界原地暂停（stepPause / stepPauseGate）回归测试。
//
// 只通过 gate.enter() 测控制表与闸门逻辑（真实 ctx.on('agent/pre-step') 接线由宿主负责），覆盖：
//   A. 主路径：pause 立即 pending(interrupting) → 到达步骤边界才 paused → resume 释放同一等待并续跑；任务标识不变；
//   B. 隔离：其它任务的步骤立即通过，暂停/恢复其它任务不释放本任务的等待；
//   C. 并发/重复控制与鉴权：并发 pause 同一 pending token、已 paused 重复 pause 幂等、并发 resume 仅一次成功；
//      非 owner / 空 actor 的 pause、resume、cancel 不改变暂停态、不释放等待、不调用取消；
//   D. 退出路径：暂停中取消、pending 超时、signal abort、pending/paused 真实终态、dispose、旧 attempt 更换；
//   E. 全程事件过原 validateBackgroundEvent 校验器，且无「丢弃不符合 cohub.background/1 的事件」告警。
//
// 用法：node test/background-step-pause.ts（node >= 24 类型剥离；离线、不写盘、不启动宿主）。
// 旧的能力门控拒绝测试仍保留在 test/background-tasks.ts，不在此处删除或改写。
import assert from "node:assert";
import { createBackgroundTaskRegistry } from "../src/background-tasks.ts";
import type { BackgroundTasksService } from "../src/background-tasks.ts";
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

const delay = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 600): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(2);
  }
  return predicate();
}

const UNRESOLVED = "__UNRESOLVED__";
/** 给可能卡死的等待加上限；正常路径会清掉计时器，不残留挂起。 */
async function within<T>(promise: Promise<T>, ms = 200): Promise<T | typeof UNRESOLVED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof UNRESOLVED>((resolve) => {
        timer = setTimeout(() => resolve(UNRESOLVED), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function lastOf<T>(list: readonly T[]): T {
  return list[list.length - 1]!;
}

function newRegistry(options: any = {}): { reg: BackgroundTasksService; events: any[]; warns: string[] } {
  const events: any[] = [];
  const warns: string[] = [];
  const reg = createBackgroundTaskRegistry({
    ...options,
    logger: {
      warn: (...args: any[]) => { warns.push(args.map((value) => String(value)).join(" ")); },
    },
    publish: (event: any) => { events.push(event); },
  });
  return { reg, events, warns };
}

function assertValidEvents(events: readonly any[]): void {
  for (const event of events) {
    const result = validateBackgroundEvent(event);
    assert.strictEqual(
      result.ok,
      true,
      "事件不符合 cohub.background/1：" + JSON.stringify((result as any).errors ?? result) + " event=" + JSON.stringify(event),
    );
  }
}

function assertNoDroppedWarnings(warns: readonly string[]): void {
  const dropped = warns.filter((line) => line.includes("丢弃不符合 cohub.background/1 的事件"));
  assert.strictEqual(dropped.length, 0, "存在被校验器丢弃的事件：" + dropped.join(" | "));
}

function stateEventsOf(events: readonly any[], taskId: string): any[] {
  return events.filter((event) => event.type === "background/state" && event.taskId === taskId);
}

function statesOf(events: readonly any[], taskId: string): string[] {
  return stateEventsOf(events, taskId).map((event) => event.state);
}

function lastStateOf(events: readonly any[], taskId: string): any {
  return lastOf(stateEventsOf(events, taskId));
}

function controlEvents(events: readonly any[], taskId: string, action: string): any[] {
  return events.filter(
    (event) => event.type === "background/control" && event.taskId === taskId && event.action === action,
  );
}

function terminalEventsOf(events: readonly any[], taskId: string): any[] {
  return stateEventsOf(events, taskId).filter((event) =>
    ["completed", "failed", "cancelled", "timeout", "aborted"].includes(event.state),
  );
}

/** 原任务标识：暂停/恢复不得改写这些字段（state/updatedAt/terminal 字段除外）。 */
function identityOf(snap: any): any {
  return {
    taskId: snap.taskId,
    origin: snap.origin,
    ownerSessionId: snap.ownerSessionId,
    parentSessionId: snap.parentSessionId,
    skill: snap.skill,
    title: snap.title,
    jobId: snap.jobId,
    dispatchId: snap.dispatchId,
    childSessionId: snap.childSessionId,
    runId: snap.runId,
    attempt: snap.attempt,
    directionVersion: snap.directionVersion,
    itemId: snap.itemId,
    batchId: snap.batchId,
    createdAt: snap.createdAt,
    submittedAt: snap.submittedAt,
    attempts: snap.attempts,
  };
}

async function seedRunning(reg: BackgroundTasksService, opts: any = {}): Promise<string> {
  const owner: string = opts.owner ?? "owner-1";
  const draft = reg.prepareTask({
    origin: opts.origin ?? "delegate_batch",
    ownerSessionId: owner,
    parentSessionId: owner,
    skill: "co-fixer",
    title: "task " + owner,
    itemId: opts.itemId ?? "item-1",
    batchId: opts.batchId ?? "batch-1",
    ...(typeof opts.requestCancel === "function" ? { requestCancel: opts.requestCancel } : {}),
  });
  await reg.bindJob(draft.taskId, opts.jobId ?? "job-1");
  await reg.bindAttempt(draft.taskId, {
    attempt: opts.attempt ?? 1,
    dispatchId: opts.dispatchId ?? "disp-1",
    childSessionId: opts.childId ?? "child-1",
    runId: opts.runId ?? (opts.childId ?? "child-1"),
  });
  return draft.taskId;
}

async function main(): Promise<void> {
  // ═════════════════════════════════════════════════════════════════════════
  console.log("\n── A. 旧能力门控不回归：未启用 stepPause 时仍拒绝、不创建闸门/钩子");

  await check("未启用 stepPause：stepPauseGate/preStepPauseHook 为 undefined，pause 仍 CAPABILITY_UNAVAILABLE 且状态不变", async () => {
    const { reg, events, warns } = newRegistry();
    assert.strictEqual(reg.stepPauseGate(), undefined);
    assert.strictEqual(reg.preStepPauseHook(), undefined);
    const taskId = await seedRunning(reg, {
      owner: "owner-native", jobId: "job-native", childId: "child-native", itemId: "native", batchId: "batch-native",
    });
    const result = await reg.pause({ taskId, actorSessionId: "owner-native" });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.action, "pause");
    assert.strictEqual(result.code, "CAPABILITY_UNAVAILABLE");
    assert.strictEqual(reg.get(taskId)!.state, "running");
    assert.strictEqual(reg.get(taskId)!.terminal, false);
    assert.strictEqual(reg.controlGate().canPause, false);
    assert.strictEqual(reg.controlGate().canResume, false);
    assert.deepStrictEqual(statesOf(events, taskId), ["queued", "running"]);
    assertValidEvents(events);
    assertNoDroppedWarnings(warns);
    reg.dispose();
  });

  // ═════════════════════════════════════════════════════════════════════════
  console.log("\n── B. 主路径：pending → 到达步骤边界 paused → resume 释放原等待；任务标识不变");

  await check("异步 pending 立即返回 interrupting；两个并发 enter 到达边界才转 paused 且不提前结束；resume 释放同一等待并续跑", async () => {
    const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
    const gate = reg.stepPauseGate();
    assert.ok(gate !== undefined, "启用后应提供闸门");
    assert.ok(reg.preStepPauseHook() !== undefined, "启用后应提供 pre-step 钩子");
    assert.strictEqual(reg.nativeReport().background.pauseResumeSupported, false, "步骤暂停不得篡改原生探针");

    const taskId = await seedRunning(reg, {
      owner: "owner-main", jobId: "job-main", childId: "child-main", itemId: "main", batchId: "batch-main",
    });
    const baseline = reg.get(taskId)!;
    assert.strictEqual(baseline.state, "running");

    const paused = await reg.pause({ taskId, actorSessionId: "owner-main" });
    assert.strictEqual(paused.ok, true);
    assert.strictEqual(paused.action, "pause");
    assert.strictEqual(paused.code, undefined);
    assert.strictEqual(paused.pending, true, "pause 只登记 pending，不等待步骤边界");
    assert.strictEqual(paused.state, "interrupting");
    assert.strictEqual(gate.has(taskId), true);
    assert.strictEqual(gate.statusOf(taskId), "pending");
    assert.strictEqual(reg.get(taskId)!.state, "interrupting");
    assert.strictEqual(reg.get(taskId)!.terminal, false);
    assert.deepStrictEqual(identityOf(reg.get(taskId)), identityOf(baseline));
    const pauseControls = controlEvents(events, taskId, "pause");
    assert.strictEqual(pauseControls[0].stage, "accepted");
    assert.strictEqual(pauseControls[0].controlId, paused.controlId);
    assert.ok(pauseControls.every((event) => event.stage !== "rejected"));
    assert.deepStrictEqual(statesOf(events, taskId), ["queued", "running", "interrupting"]);

    let firstSettled = false;
    let secondSettled = false;
    const first = gate.enter({ sessionId: "child-main", taskId, attempt: 1 });
    const second = gate.enter({ sessionId: "child-main" });
    void first.then(() => { firstSettled = true; });
    void second.then(() => { secondSettled = true; });

    assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true, "步骤到达后应转 paused");
    await delay(12);
    assert.strictEqual(firstSettled, false, "resume 前原等待不得结束");
    assert.strictEqual(secondSettled, false, "同一请求的并发等待不得提前结束");
    assert.strictEqual(gate.statusOf(taskId), "blocked");
    assert.strictEqual(gate.has(taskId), true);
    assert.deepStrictEqual(statesOf(events, taskId), ["queued", "running", "interrupting", "paused"]);
    const pauseAppliedEvents = controlEvents(events, taskId, "pause");
    assert.deepStrictEqual(pauseAppliedEvents.map((event) => event.stage), ["accepted", "applied"], "真正 paused 后必须发一次 pause applied");
    assert.ok(pauseAppliedEvents.every((event) => event.controlId === paused.controlId));
    const pausedEvent = lastStateOf(events, taskId);
    assert.strictEqual(pausedEvent.state, "paused");
    assert.strictEqual(pausedEvent.previous, "interrupting");
    assert.strictEqual(pausedEvent.reason, "paused");
    assert.strictEqual(pausedEvent.attempt, 1);
    assert.strictEqual(pausedEvent.dispatchId, "disp-1");
    assert.strictEqual(pausedEvent.childSessionId, "child-main");
    assert.deepStrictEqual(identityOf(reg.get(taskId)), identityOf(baseline), "paused 时原任务标识不变");

    const resumed = await reg.resume({ taskId, actorSessionId: "owner-main" });
    assert.strictEqual(resumed.ok, true, JSON.stringify(resumed));
    assert.strictEqual(resumed.action, "resume");
    assert.strictEqual(resumed.state, "running");
    assert.strictEqual(await within(first), "released");
    assert.strictEqual(await within(second), "released");
    assert.strictEqual(gate.has(taskId), false);
    assert.strictEqual(gate.statusOf(taskId), undefined);

    const finalSnap = reg.get(taskId)!;
    assert.strictEqual(finalSnap.state, "running");
    assert.strictEqual(finalSnap.terminal, false);
    assert.deepStrictEqual(identityOf(finalSnap), identityOf(baseline), "resume 后仍同一 taskId/jobId/attempt/dispatchId/childSessionId/runId");
    assert.deepStrictEqual(statesOf(events, taskId), ["queued", "running", "interrupting", "paused", "running"]);
    const resumedEvent = lastStateOf(events, taskId);
    assert.strictEqual(resumedEvent.previous, "paused");
    assert.strictEqual(resumedEvent.reason, "resumed");
    assert.strictEqual(resumedEvent.attempt, 1);
    assert.strictEqual(resumedEvent.dispatchId, "disp-1");
    assert.strictEqual(resumedEvent.childSessionId, "child-main");
    assert.strictEqual(resumedEvent.runId, "child-main");
    const resumeControls = controlEvents(events, taskId, "resume");
    assert.deepStrictEqual(resumeControls.map((event) => event.stage), ["accepted", "applied"]);
    assert.ok(resumeControls.every((event) => event.controlId === resumed.controlId));
    assert.deepStrictEqual(controlEvents(events, taskId, "pause").map((event) => event.stage), ["accepted", "applied"], "pause applied 只发一次");
    assert.strictEqual(events.filter((event) => event.type === "background/task-created" && event.taskId === taskId).length, 1);

    assertValidEvents(events);
    assertNoDroppedWarnings(warns);
    reg.dispose();
  });

  await check("任务隔离：A 暂停不阻塞 B 的步骤；恢复 B 只释放 B；B 自然完成时 A 仍 paused；恢复 A 才继续", async () => {
    const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
    const gate = reg.stepPauseGate()!;
    const taskA = await seedRunning(reg, {
      owner: "owner-a", jobId: "job-a", childId: "child-a", itemId: "a", batchId: "batch-a",
    });
    const taskB = await seedRunning(reg, {
      owner: "owner-b", jobId: "job-b", childId: "child-b", itemId: "b", batchId: "batch-b",
    });

    const pauseA = await reg.pause({ taskId: taskA, actorSessionId: "owner-a" });
    assert.strictEqual(pauseA.ok, true);
    assert.strictEqual(pauseA.pending, true);
    assert.strictEqual(await within(gate.enter({ sessionId: "child-b" })), "not-paused", "A pending 时 B 的步骤必须立即通过");
    assert.strictEqual(reg.get(taskB)!.state, "running");

    let aSettled = false;
    const waitA = gate.enter({ sessionId: "child-a" });
    void waitA.then(() => { aSettled = true; });
    assert.strictEqual(await waitFor(() => reg.get(taskA)!.state === "paused"), true);
    assert.strictEqual(await within(gate.enter({ sessionId: "child-b" })), "not-paused", "A paused 时 B 的步骤仍必须立即通过");

    const pauseB = await reg.pause({ taskId: taskB, actorSessionId: "owner-b" });
    assert.strictEqual(pauseB.ok, true);
    assert.strictEqual(pauseB.pending, true);
    let bSettled = false;
    const waitB = gate.enter({ sessionId: "child-b" });
    void waitB.then(() => { bSettled = true; });
    assert.strictEqual(await waitFor(() => reg.get(taskB)!.state === "paused"), true);
    await delay(10);
    assert.strictEqual(aSettled, false);
    assert.strictEqual(bSettled, false);

    const resumeB = await reg.resume({ taskId: taskB, actorSessionId: "owner-b" });
    assert.strictEqual(resumeB.ok, true);
    assert.strictEqual(await within(waitB), "released");
    await delay(10);
    assert.strictEqual(aSettled, false, "恢复 B 不得释放 A 的等待");
    assert.strictEqual(reg.get(taskA)!.state, "paused");
    assert.strictEqual(reg.get(taskB)!.state, "running");
    assert.strictEqual(gate.has(taskA), true);
    assert.strictEqual(gate.has(taskB), false);

    assert.strictEqual(await reg.settleTask(taskB, { state: "completed", outcome: "completed", stopReason: "completed" }), true);
    assert.strictEqual(reg.get(taskB)!.state, "completed");
    assert.strictEqual(reg.get(taskA)!.state, "paused");
    assert.strictEqual(aSettled, false, "B 自然完成不得释放 A 的等待");

    const resumeA = await reg.resume({ taskId: taskA, actorSessionId: "owner-a" });
    assert.strictEqual(resumeA.ok, true);
    assert.strictEqual(await within(waitA), "released");
    assert.strictEqual(reg.get(taskA)!.state, "running");
    assert.strictEqual(reg.get(taskA)!.terminal, false);
    assertValidEvents(events);
    assertNoDroppedWarnings(warns);
    reg.dispose();
  });

  // ═════════════════════════════════════════════════════════════════════════
  console.log("\n── C. 并发/重复控制与鉴权");

  await check("并发 pause 共享同一 pending 请求；paused 后重复 pause 幂等且不新增事件；并发 resume 仅一次成功并释放全部等待", async () => {
    const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
    const gate = reg.stepPauseGate()!;
    const taskId = await seedRunning(reg, {
      owner: "owner-repeat", jobId: "job-repeat", childId: "child-repeat", itemId: "repeat", batchId: "batch-repeat",
    });

    const [pause1, pause2] = await Promise.all([
      reg.pause({ taskId, actorSessionId: "owner-repeat" }),
      reg.pause({ taskId, actorSessionId: "owner-repeat" }),
    ]);
    assert.strictEqual(pause1.ok, true);
    assert.strictEqual(pause2.ok, true);
    assert.strictEqual(pause1.pending, true);
    assert.strictEqual(pause2.pending, true);
    assert.strictEqual(pause1.action, "pause");
    assert.strictEqual(pause2.action, "pause");
    assert.strictEqual(pause1.controlId, pause2.controlId, "并发 pause 必须复用同一 pending token");
    assert.strictEqual(reg.get(taskId)!.state, "interrupting");
    assert.strictEqual(gate.has(taskId), true);
    assert.strictEqual(gate.statusOf(taskId), "pending");
    assert.strictEqual(statesOf(events, taskId).filter((state) => state === "interrupting").length, 1);
    const firstPauseControls = controlEvents(events, taskId, "pause");
    assert.strictEqual(firstPauseControls.filter((event) => event.stage === "accepted").length, 1);
    assert.strictEqual(firstPauseControls.some((event) => event.stage === "rejected"), false);

    const wait1 = gate.enter({ sessionId: "child-repeat" });
    const wait2 = gate.enter({ sessionId: "child-repeat", taskId, attempt: 1 });
    assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true);
    assert.strictEqual(gate.statusOf(taskId), "blocked");
    assert.deepStrictEqual(controlEvents(events, taskId, "pause").map((event) => event.stage), ["accepted", "applied"], "并发 enter 共享确认，只发一次 pause applied");

    const eventsBeforeRepeat = events.length;
    const repeatedPause = await reg.pause({ taskId, actorSessionId: "owner-repeat" });
    assert.strictEqual(repeatedPause.ok, true);
    assert.strictEqual(repeatedPause.action, "pause");
    assert.strictEqual(repeatedPause.state, "paused");
    assert.strictEqual(repeatedPause.pending, undefined, "已 paused 的重复 pause 不应再标 pending");
    assert.strictEqual(repeatedPause.controlId, pause1.controlId);
    assert.strictEqual(events.length, eventsBeforeRepeat, "已 paused 的重复 pause 不得新增 accepted/state");
    assert.strictEqual(gate.has(taskId), true);
    assert.strictEqual(gate.statusOf(taskId), "blocked");

    const resumeResults = await Promise.all([
      reg.resume({ taskId, actorSessionId: "owner-repeat" }),
      reg.resume({ taskId, actorSessionId: "owner-repeat" }),
    ]);
    const winners = resumeResults.filter((result) => result.ok);
    const losers = resumeResults.filter((result) => !result.ok);
    assert.strictEqual(winners.length, 1, "并发 resume 只能有一次成功");
    assert.strictEqual(losers.length, 1, "另一方必须被拒且不二次生效");
    assert.strictEqual(winners[0].state, "running");
    assert.strictEqual(winners[0].action, "resume");
    assert.strictEqual(losers[0].state, "running");
    assert.strictEqual(await within(wait1), "released");
    assert.strictEqual(await within(wait2), "released");
    assert.strictEqual(reg.get(taskId)!.state, "running");
    assert.strictEqual(gate.has(taskId), false);
    assert.strictEqual(gate.statusOf(taskId), undefined);
    const states = statesOf(events, taskId);
    assert.strictEqual(states.filter((state) => state === "paused").length, 1);
    assert.strictEqual(states.filter((state) => state === "running").length, 2, "初始 running + 恢复 running 各一次");
    const resumeControls = controlEvents(events, taskId, "resume");
    assert.strictEqual(resumeControls.filter((event) => event.stage === "applied").length, 1, "resume applied 只能发一次");
    assert.strictEqual(resumeControls.filter((event) => event.stage === "rejected").length, 1, "失败方必须明确 rejected");
    assertValidEvents(events);
    assertNoDroppedWarnings(warns);
    reg.dispose();
  });

  await check("鉴权：非 owner / 空 actor 的 pause、resume、cancel 不改变暂停态、不释放等待、不调用取消；owner 可恢复", async () => {
    const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
    const gate = reg.stepPauseGate()!;
    const cancels: any[] = [];
    const taskId = await seedRunning(reg, {
      owner: "owner-auth", jobId: "job-auth", childId: "child-auth", itemId: "auth", batchId: "batch-auth",
      requestCancel: (info: any) => { cancels.push(info); },
    });

    const eventsBeforeDeniedPause = events.length;
    const deniedPause = await reg.pause({ taskId, actorSessionId: "owner-intruder" });
    assert.strictEqual(deniedPause.ok, false);
    assert.strictEqual(deniedPause.action, "pause");
    assert.strictEqual(deniedPause.code, "UNAUTHORIZED");
    assert.strictEqual(reg.get(taskId)!.state, "running");
    assert.strictEqual(gate.has(taskId), false);
    assert.strictEqual(gate.statusOf(taskId), undefined);
    const deniedPauseEvents = events.slice(eventsBeforeDeniedPause);
    assert.deepStrictEqual(deniedPauseEvents.map((event) => event.stage), ["accepted", "rejected"]);
    assert.ok(deniedPauseEvents.every((event) => event.action === "pause" && event.controlId === deniedPause.controlId));
    assert.strictEqual(lastOf(deniedPauseEvents).code, "UNAUTHORIZED");

    const eventsBeforeEmptyPause = events.length;
    const emptyPause = await reg.pause({ taskId, actorSessionId: "" });
    assert.strictEqual(emptyPause.ok, false);
    assert.strictEqual(emptyPause.code, "UNAUTHORIZED");
    assert.strictEqual(events.length, eventsBeforeEmptyPause, "空 actor 早退不发事件");
    assert.strictEqual(reg.get(taskId)!.state, "running");
    assert.strictEqual(gate.has(taskId), false);

    const pauseResult = await reg.pause({ taskId, actorSessionId: "owner-auth" });
    assert.strictEqual(pauseResult.ok, true);
    assert.strictEqual(pauseResult.pending, true);
    let waitSettled = false;
    const waiter = gate.enter({ sessionId: "child-auth" });
    void waiter.then(() => { waitSettled = true; });
    assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true);
    await delay(8);
    assert.strictEqual(waitSettled, false);

    const cases: Array<{
      name: string;
      action: "resume" | "cancel";
      actor: string;
      emits: boolean;
      run: () => Promise<any>;
    }> = [
      { name: "非 owner resume", action: "resume", actor: "owner-intruder", emits: true, run: () => reg.resume({ taskId, actorSessionId: "owner-intruder" }) },
      { name: "非 owner cancel", action: "cancel", actor: "owner-intruder", emits: true, run: () => reg.cancel({ taskId, actorSessionId: "owner-intruder" }) },
      { name: "空 actor resume", action: "resume", actor: "", emits: false, run: () => reg.resume({ taskId, actorSessionId: "" }) },
      { name: "空 actor cancel", action: "cancel", actor: "", emits: false, run: () => reg.cancel({ taskId, actorSessionId: "" }) },
    ];
    for (const item of cases) {
      const before = events.length;
      const result = await item.run();
      assert.strictEqual(result.ok, false, item.name + " 必须被拒绝");
      assert.strictEqual(result.code, "UNAUTHORIZED", item.name);
      assert.strictEqual(result.action, item.action, item.name);
      assert.strictEqual(cancels.length, 0, item.name + " 不得调用 requestCancel");
      assert.strictEqual(reg.get(taskId)!.state, "paused", item.name + " 不得改变暂停态");
      assert.strictEqual(gate.has(taskId), true, item.name + " 不得撤销闸门请求");
      assert.strictEqual(gate.statusOf(taskId), "blocked", item.name);
      await delay(6);
      assert.strictEqual(waitSettled, false, item.name + " 不得释放暂停等待");
      if (item.emits) {
        const added = events.slice(before);
        assert.deepStrictEqual(added.map((event) => event.stage), ["accepted", "rejected"], item.name);
        assert.ok(added.every((event) => event.action === item.action && event.controlId === result.controlId && event.actorSessionId === item.actor));
        assert.strictEqual(lastOf(added).code, "UNAUTHORIZED");
      } else {
        assert.strictEqual(events.length, before, item.name + " 空 actor 不发事件");
      }
    }

    const ownerResume = await reg.resume({ taskId, actorSessionId: "owner-auth" });
    assert.strictEqual(ownerResume.ok, true);
    assert.strictEqual(ownerResume.state, "running");
    assert.strictEqual(await within(waiter), "released");
    assert.strictEqual(cancels.length, 0);
    assert.strictEqual(gate.has(taskId), false);
    assertValidEvents(events);
    assertNoDroppedWarnings(warns);
    reg.dispose();
  });

  // ═════════════════════════════════════════════════════════════════════════
  console.log("\n── D. 退出路径：取消 / pending 超时 / signal abort / 真实终态 / dispose / 旧 attempt");

  await check("暂停中取消：paused 等待得 cancelled 而非 released，cancel applied 先于终态；pending 取消无 paused；取消后 resume=TERMINAL", async () => {
    {
      const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
      const gate = reg.stepPauseGate()!;
      const cancels: any[] = [];
      const taskId = await seedRunning(reg, {
        owner: "owner-cancel", jobId: "job-cancel", childId: "child-cancel", itemId: "cancel", batchId: "batch-cancel",
        requestCancel: (info: any) => { cancels.push(info); },
      });
      const paused = await reg.pause({ taskId, actorSessionId: "owner-cancel" });
      assert.strictEqual(paused.ok, true);
      const waiter = gate.enter({ sessionId: "child-cancel" });
      assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true);
      const cancelled = await reg.cancel({ taskId, actorSessionId: "owner-cancel", reason: "用户取消" });
      assert.strictEqual(cancelled.ok, true);
      assert.strictEqual(cancelled.action, "cancel");
      assert.strictEqual(cancelled.state, "cancelled");
      const outcome = await within(waiter);
      assert.strictEqual(outcome, "cancelled", "暂停等待只能以 cancelled 被解除");
      assert.notStrictEqual(outcome, "released", "取消绝不能伪装成 resume 放行");
      assert.strictEqual(cancels.length, 1);
      assert.strictEqual(cancels[0].taskId, taskId);
      assert.strictEqual(cancels[0].jobId, "job-cancel");
      const snap = reg.get(taskId)!;
      assert.strictEqual(snap.state, "cancelled");
      assert.strictEqual(snap.terminal, true);
      assert.strictEqual(snap.terminalState, "cancelled");
      assert.strictEqual(gate.has(taskId), false);
      assert.strictEqual(gate.statusOf(taskId), undefined);
      assert.deepStrictEqual(statesOf(events, taskId), ["queued", "running", "interrupting", "paused", "cancelled"]);
      const terminal = terminalEventsOf(events, taskId);
      assert.strictEqual(terminal.length, 1);
      assert.strictEqual(terminal[0].state, "cancelled");
      assert.strictEqual(terminal[0].previous, "paused");
      const cancelControls = controlEvents(events, taskId, "cancel");
      assert.deepStrictEqual(cancelControls.map((event) => event.stage), ["accepted", "applied"]);
      assert.deepStrictEqual(controlEvents(events, taskId, "pause").map((event) => event.stage), ["accepted", "applied"], "已 applied 的 pause 在取消时不得再发 rejected");
      const appliedIndex = events.findIndex((event) => event === cancelControls[1]);
      const terminalIndex = events.findIndex((event) => event === terminal[0]);
      assert.ok(appliedIndex >= 0 && terminalIndex > appliedIndex, "cancel applied 必须先于 cancelled 终态");
      const lateResume = await reg.resume({ taskId, actorSessionId: "owner-cancel" });
      assert.strictEqual(lateResume.ok, false);
      assert.strictEqual(lateResume.action, "resume");
      assert.strictEqual(lateResume.code, "TERMINAL");
      assert.strictEqual(reg.get(taskId)!.state, "cancelled");
      assert.strictEqual(gate.has(taskId), false);
      assertValidEvents(events);
      assertNoDroppedWarnings(warns);
      reg.dispose();
    }
    {
      const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
      const gate = reg.stepPauseGate()!;
      let cancels = 0;
      const taskId = await seedRunning(reg, {
        owner: "owner-cancel-p", jobId: "job-cancel-p", childId: "child-cancel-p", itemId: "cp", batchId: "batch-cancel-p",
        requestCancel: () => { cancels += 1; },
      });
      const paused = await reg.pause({ taskId, actorSessionId: "owner-cancel-p" });
      assert.strictEqual(paused.ok, true);
      assert.strictEqual(paused.pending, true);
      assert.strictEqual(gate.has(taskId), true);
      const cancelled = await reg.cancel({ taskId, actorSessionId: "owner-cancel-p", reason: "pending 取消" });
      assert.strictEqual(cancelled.ok, true);
      assert.strictEqual(cancelled.state, "cancelled");
      assert.strictEqual(cancels, 1);
      assert.strictEqual(gate.has(taskId), false);
      assert.strictEqual(await within(gate.enter({ sessionId: "child-cancel-p" })), "not-paused", "取消后旧步骤不得再被暂停");
      assert.deepStrictEqual(statesOf(events, taskId), ["queued", "running", "interrupting", "cancelled"]);
      const terminal = terminalEventsOf(events, taskId);
      assert.strictEqual(terminal.length, 1);
      assert.strictEqual(terminal[0].state, "cancelled");
      assert.strictEqual(terminal[0].previous, "interrupting");
      const pendingPauseControls = controlEvents(events, taskId, "pause");
      assert.deepStrictEqual(pendingPauseControls.map((event) => event.stage), ["accepted", "rejected"], "pending 取消必须明确 rejected");
      assert.strictEqual(pendingPauseControls[1].controlId, paused.controlId);
      assert.strictEqual(pendingPauseControls[1].code, "CONFLICT");
      assertValidEvents(events);
      assertNoDroppedWarnings(warns);
      reg.dispose();
    }
  });

  await check("pending 超时：未到达步骤边界 timeoutMs 后撤销、rejected CONFLICT 并回 running；enter 不卡死；之后可重新 pause", async () => {
    const { reg, events, warns } = newRegistry({ stepPause: { enabled: true, timeoutMs: 25 } });
    const gate = reg.stepPauseGate()!;
    const taskId = await seedRunning(reg, {
      owner: "owner-timeout", jobId: "job-timeout", childId: "child-timeout", itemId: "timeout", batchId: "batch-timeout",
    });
    const baseline = reg.get(taskId)!;
    const paused = await reg.pause({ taskId, actorSessionId: "owner-timeout" });
    assert.strictEqual(paused.ok, true);
    assert.strictEqual(paused.pending, true);
    assert.strictEqual(paused.state, "interrupting");
    assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "running", 600), true, "pending 超时应撤销并回到 running");

    const snap = reg.get(taskId)!;
    assert.strictEqual(snap.state, "running");
    assert.strictEqual(snap.terminal, false);
    assert.deepStrictEqual(identityOf(snap), identityOf(baseline), "超时撤销不改变任务标识/attempt");
    assert.strictEqual(gate.has(taskId), false);
    assert.strictEqual(gate.statusOf(taskId), undefined);
    assert.strictEqual(await within(gate.enter({ sessionId: "child-timeout" })), "not-paused");
    assert.deepStrictEqual(statesOf(events, taskId), ["queued", "running", "interrupting", "running"]);
    const timeoutState = lastStateOf(events, taskId);
    assert.strictEqual(timeoutState.state, "running");
    assert.strictEqual(timeoutState.previous, "interrupting");
    assert.strictEqual(timeoutState.reason, "pause-timeout");
    const pauseControls = controlEvents(events, taskId, "pause");
    assert.deepStrictEqual(pauseControls.map((event) => event.stage), ["accepted", "rejected"]);
    assert.strictEqual(pauseControls[1].controlId, paused.controlId);
    assert.strictEqual(pauseControls[1].code, "CONFLICT");
    assertValidEvents(events);
    assertNoDroppedWarnings(warns);

    const again = await reg.pause({ taskId, actorSessionId: "owner-timeout" });
    assert.strictEqual(again.ok, true);
    assert.strictEqual(again.pending, true);
    assert.notStrictEqual(again.controlId, paused.controlId, "重新 pause 应登记新的请求");
    assert.strictEqual(gate.has(taskId), true);
    assert.strictEqual(gate.statusOf(taskId), "pending");
    reg.dispose();
  });

  await check("步骤边界 signal 中止：只解除本次 enter 返回 aborted，任务保持 paused/闸门 blocked；后续 enter 仍阻塞，resume 才 released", async () => {
    const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
    const gate = reg.stepPauseGate()!;
    const taskId = await seedRunning(reg, {
      owner: "owner-abort", jobId: "job-abort", childId: "child-abort", itemId: "abort", batchId: "batch-abort",
    });
    const paused = await reg.pause({ taskId, actorSessionId: "owner-abort" });
    assert.strictEqual(paused.ok, true);
    const controller = new AbortController();
    const abortedWait = gate.enter({ sessionId: "child-abort", signal: controller.signal });
    assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true);
    controller.abort();
    assert.strictEqual(await within(abortedWait), "aborted", "signal 中止应解除本次步骤等待");
    assert.strictEqual(reg.get(taskId)!.state, "paused", "signal 中止不得冒充控制表 resume");
    assert.strictEqual(gate.has(taskId), true);
    assert.strictEqual(gate.statusOf(taskId), "blocked");

    let laterSettled = false;
    const later = gate.enter({ sessionId: "child-abort" });
    void later.then(() => { laterSettled = true; });
    await delay(12);
    assert.strictEqual(laterSettled, false, "后续步骤边界仍应等待同一暂停请求被 released");
    const resumed = await reg.resume({ taskId, actorSessionId: "owner-abort" });
    assert.strictEqual(resumed.ok, true);
    assert.strictEqual(await within(later), "released");
    assert.strictEqual(reg.get(taskId)!.state, "running");
    assertValidEvents(events);
    assertNoDroppedWarnings(warns);
    reg.dispose();
  });

  await check("真实终态矩阵：pending(interrupting) 直接按 completed/failed/timeout/aborted 结算；paused 经 running 桥接结算，等待解除但不得误标 released", async () => {
    for (const state of ["completed", "failed", "timeout", "aborted"] as const) {
      // pending（尚未到达步骤边界，仍是 interrupting）：以真实终态结算，绝不伪造 paused
      {
        const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
        const gate = reg.stepPauseGate()!;
        const owner = "owner-pending-" + state;
        const taskId = await seedRunning(reg, {
          owner, jobId: "job-pending-" + state, childId: "child-pending-" + state, itemId: "p-" + state, batchId: "batch-p-" + state,
        });
        const paused = await reg.pause({ taskId, actorSessionId: owner });
        assert.strictEqual(paused.ok, true);
        assert.strictEqual(paused.pending, true);
        assert.strictEqual(gate.has(taskId), true);
        assert.strictEqual(await reg.settleTask(taskId, { state, outcome: state, stopReason: state }), true);

        const snap = reg.get(taskId)!;
        assert.strictEqual(snap.state, state, state + "：pending 应按真实终态结算");
        assert.strictEqual(snap.terminal, true);
        assert.strictEqual(snap.terminalState, state);
        assert.strictEqual(snap.outcome, state);
        assert.strictEqual(gate.has(taskId), false);
        assert.deepStrictEqual(statesOf(events, taskId), ["queued", "running", "interrupting", state]);
        const terminal = terminalEventsOf(events, taskId);
        assert.strictEqual(terminal.length, 1, state + "：pending 终态只发一次");
        assert.strictEqual(terminal[0].state, state);
        assert.strictEqual(terminal[0].previous, "interrupting");
        assert.strictEqual(terminal[0].outcome, state);
        assert.strictEqual(await within(gate.enter({ sessionId: "child-pending-" + state })), "not-paused", state + "：终态后旧步骤不得再暂停");

        const latePause = await reg.pause({ taskId, actorSessionId: owner });
        assert.strictEqual(latePause.ok, false, state + "：终态后 pause 必须拒绝");
        assert.strictEqual(latePause.code, "TERMINAL");
        assert.strictEqual(latePause.state, state);
        const lateResume = await reg.resume({ taskId, actorSessionId: owner });
        assert.strictEqual(lateResume.ok, false, state + "：终态后 resume 必须拒绝");
        assert.strictEqual(lateResume.code, "TERMINAL");
        assert.strictEqual(lateResume.state, state);
        assert.strictEqual(reg.get(taskId)!.state, state);
        assert.strictEqual(gate.has(taskId), false);
        assertValidEvents(events);
        assertNoDroppedWarnings(warns);
        reg.dispose();
      }
      // paused（已有等待阻塞）：以真实终态结算；等待得到 cancelled 而非 released；事件经 paused→running 桥接后到真实终态
      {
        const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
        const gate = reg.stepPauseGate()!;
        const owner = "owner-paused-" + state;
        const taskId = await seedRunning(reg, {
          owner, jobId: "job-paused-" + state, childId: "child-paused-" + state, itemId: "s-" + state, batchId: "batch-s-" + state,
        });
        const paused = await reg.pause({ taskId, actorSessionId: owner });
        assert.strictEqual(paused.ok, true);
        const waiter = gate.enter({ sessionId: "child-paused-" + state });
        assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true, state + "：应到达 paused");
        assert.strictEqual(await reg.settleTask(taskId, { state, outcome: state, stopReason: state }), true);

        const outcome = await within(waiter);
        assert.strictEqual(outcome, "cancelled", state + "：真实终态必须解除等待");
        assert.notStrictEqual(outcome, "released", state + "：真实终态不得伪装成 resume 放行");
        const snap = reg.get(taskId)!;
        assert.strictEqual(snap.state, state, state + "：paused 任务应按真实终态结算");
        assert.strictEqual(snap.terminal, true);
        assert.strictEqual(snap.terminalState, state);
        assert.strictEqual(snap.outcome, state);
        assert.strictEqual(gate.has(taskId), false);
        assert.strictEqual(gate.statusOf(taskId), undefined);
        assert.deepStrictEqual(statesOf(events, taskId), ["queued", "running", "interrupting", "paused", "running", state]);
        const stateEvents = stateEventsOf(events, taskId);
        const bridge = stateEvents[stateEvents.length - 2];
        const terminal = stateEvents[stateEvents.length - 1];
        assert.strictEqual(bridge.state, "running");
        assert.strictEqual(bridge.previous, "paused");
        assert.strictEqual(bridge.reason, "terminal-settlement");
        assert.strictEqual(terminal.state, state);
        assert.strictEqual(terminal.previous, "running");
        assert.strictEqual(terminal.outcome, state);
        assert.strictEqual(terminalEventsOf(events, taskId).length, 1);
        assert.strictEqual(await within(gate.enter({ sessionId: "child-paused-" + state })), "not-paused");
        assertValidEvents(events);
        assertNoDroppedWarnings(warns);
        reg.dispose();
      }
    }
  });

  await check("卸载 dispose：pending 与 paused 均清空闸门并解除等待；paused waiter 得 disposed 而非 released，不发布新事件", async () => {
    {
      const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
      const gate = reg.stepPauseGate()!;
      let cancels = 0;
      const taskId = await seedRunning(reg, {
        owner: "owner-dispose", jobId: "job-dispose", childId: "child-dispose", itemId: "dispose", batchId: "batch-dispose",
        requestCancel: () => { cancels += 1; },
      });
      const paused = await reg.pause({ taskId, actorSessionId: "owner-dispose" });
      assert.strictEqual(paused.ok, true);
      const waiter = gate.enter({ sessionId: "child-dispose" });
      assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true);
      const eventsBeforeDispose = events.length;
      reg.dispose();
      const outcome = await within(waiter);
      assert.strictEqual(outcome, "disposed", "卸载必须以 disposed 解除等待");
      assert.notStrictEqual(outcome, "released", "卸载不得伪装成 resume 放行");
      assert.strictEqual(reg.get(taskId), undefined);
      assert.strictEqual(gate.has(taskId), false);
      assert.strictEqual(gate.statusOf(taskId), undefined);
      assert.strictEqual(events.length, eventsBeforeDispose, "dispose 不发布新事件");
      assert.strictEqual(cancels, 1, "dispose 对在途任务调用一次 requestCancel");
      assert.deepStrictEqual(reg.stats(), { active: 0, terminal: 0, listeners: 0 });
      assert.strictEqual(await within(gate.enter({ sessionId: "child-dispose" })), "not-paused");
      assertValidEvents(events);
      assertNoDroppedWarnings(warns);
    }
    {
      const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
      const gate = reg.stepPauseGate()!;
      const taskId = await seedRunning(reg, {
        owner: "owner-dispose-p", jobId: "job-dispose-p", childId: "child-dispose-p", itemId: "dispose-p", batchId: "batch-dispose-p",
      });
      const paused = await reg.pause({ taskId, actorSessionId: "owner-dispose-p" });
      assert.strictEqual(paused.ok, true);
      assert.strictEqual(paused.pending, true);
      assert.strictEqual(gate.has(taskId), true);
      const eventsBeforeDispose = events.length;
      reg.dispose();
      assert.strictEqual(reg.get(taskId), undefined);
      assert.strictEqual(gate.has(taskId), false);
      assert.strictEqual(events.length, eventsBeforeDispose);
      assert.strictEqual(await within(gate.enter({ sessionId: "child-dispose-p" })), "not-paused");
      assertValidEvents(events);
      assertNoDroppedWarnings(warns);
    }
  });

  await check("旧 attempt：换 attempt/子会话解除旧等待且不阻塞新 attempt；旧 scope/旧 token 不再命中；新 attempt 可独立暂停恢复", async () => {
    {
      const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
      const gate = reg.stepPauseGate()!;
      const taskId = await seedRunning(reg, {
        owner: "owner-old1", jobId: "job-old1", dispatchId: "disp-1", childId: "child-1", runId: "run-1", itemId: "o1", batchId: "batch-old1",
      });
      const paused = await reg.pause({ taskId, actorSessionId: "owner-old1" });
      assert.strictEqual(paused.ok, true);
      assert.strictEqual(paused.pending, true);
      let oldSettled = false;
      const oldWait = gate.enter({ sessionId: "child-1", taskId, attempt: 1 });
      void oldWait.then(() => { oldSettled = true; });
      assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true);

      assert.strictEqual(await reg.bindAttempt(taskId, {
        attempt: 2, dispatchId: "disp-2", childSessionId: "child-2", runId: "run-2",
      }), true);
      const oldOutcome = await within(oldWait);
      assert.strictEqual(oldOutcome, "attempt-changed", "旧 attempt 等待必须被解除且不得误标 released");
      assert.notStrictEqual(oldOutcome, "released");
      let snap = reg.get(taskId)!;
      assert.strictEqual(snap.state, "running");
      assert.strictEqual(snap.terminal, false);
      assert.strictEqual(snap.attempt, 2);
      assert.strictEqual(snap.dispatchId, "disp-2");
      assert.strictEqual(snap.childSessionId, "child-2");
      assert.strictEqual(snap.runId, "run-2");
      assert.strictEqual(snap.attempts.length, 2);
      assert.strictEqual(snap.attempts[0].attempt, 1);
      assert.strictEqual(snap.attempts[0].dispatchId, "disp-1");
      assert.strictEqual(snap.attempts[1].attempt, 2);
      assert.strictEqual(snap.attempts[1].dispatchId, "disp-2");
      assert.strictEqual(gate.has(taskId), false);
      assert.strictEqual(gate.statusOf(taskId), undefined);
      assert.deepStrictEqual(statesOf(events, taskId), ["queued", "running", "interrupting", "paused", "running", "running"]);
      const stateEvents = stateEventsOf(events, taskId);
      assert.strictEqual(stateEvents[4].state, "running");
      assert.strictEqual(stateEvents[4].previous, "paused");
      assert.strictEqual(stateEvents[4].reason, "attempt-changed");
      assert.strictEqual(stateEvents[4].attempt, 1);
      assert.strictEqual(stateEvents[5].state, "running");
      assert.strictEqual(stateEvents[5].previous, undefined);
      assert.strictEqual(stateEvents[5].reason, "attempt-bound");
      assert.strictEqual(stateEvents[5].attempt, 2);
      assert.strictEqual(stateEvents[5].dispatchId, "disp-2");
      assert.strictEqual(stateEvents[5].childSessionId, "child-2");

      assert.strictEqual(await within(gate.enter({ sessionId: "child-2" })), "not-paused", "新 attempt 不得被旧暂停阻塞");
      assert.strictEqual(await within(gate.enter({ sessionId: "child-1" })), "not-paused");
      assert.strictEqual(await within(gate.enter({ taskId, attempt: 1 })), "not-paused");

      const repause = await reg.pause({ taskId, actorSessionId: "owner-old1" });
      assert.strictEqual(repause.ok, true);
      assert.strictEqual(repause.pending, true);
      let newSettled = false;
      const newWait = gate.enter({ sessionId: "child-2", taskId, attempt: 2 });
      void newWait.then(() => { newSettled = true; });
      assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true);
      await delay(8);
      assert.strictEqual(newSettled, false);
      assert.strictEqual(await within(gate.enter({ sessionId: "child-1" })), "not-paused", "旧子会话不得命中新 attempt 的暂停");
      assert.strictEqual(await within(gate.enter({ taskId, attempt: 1 })), "not-paused", "旧 attempt 不得命中新 attempt 的暂停");
      snap = reg.get(taskId)!;
      assert.strictEqual(snap.state, "paused");
      assert.strictEqual(snap.attempt, 2);
      assert.strictEqual(newSettled, false, "旧 attempt 查询不得释放新 attempt 的等待");
      const resumed = await reg.resume({ taskId, actorSessionId: "owner-old1" });
      assert.strictEqual(resumed.ok, true);
      assert.strictEqual(resumed.state, "running");
      assert.strictEqual(await within(newWait), "released");
      snap = reg.get(taskId)!;
      assert.strictEqual(snap.state, "running");
      assert.strictEqual(snap.attempt, 2);
      assert.strictEqual(snap.dispatchId, "disp-2");
      assert.strictEqual(gate.has(taskId), false);
      assertValidEvents(events);
      assertNoDroppedWarnings(warns);
      reg.dispose();
    }
    {
      const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
      const gate = reg.stepPauseGate()!;
      const taskId = await seedRunning(reg, {
        owner: "owner-old2", jobId: "job-old2", dispatchId: "p1", childId: "old-child", runId: "old-run", itemId: "o2", batchId: "batch-old2",
      });
      const paused = await reg.pause({ taskId, actorSessionId: "owner-old2" });
      assert.strictEqual(paused.ok, true);
      assert.strictEqual(paused.pending, true);
      assert.strictEqual(gate.has(taskId), true);
      assert.strictEqual(await reg.bindAttempt(taskId, {
        attempt: 2, dispatchId: "p2", childSessionId: "new-child", runId: "new-run",
      }), true);

      const snap = reg.get(taskId)!;
      assert.strictEqual(snap.state, "running");
      assert.strictEqual(snap.attempt, 2);
      assert.strictEqual(snap.dispatchId, "p2");
      assert.strictEqual(snap.childSessionId, "new-child");
      assert.strictEqual(snap.runId, "new-run");
      assert.strictEqual(gate.has(taskId), false);
      assert.strictEqual(gate.statusOf(taskId), undefined);
      assert.deepStrictEqual(statesOf(events, taskId), ["queued", "running", "interrupting", "running", "running"]);
      const stateEvents = stateEventsOf(events, taskId);
      assert.strictEqual(stateEvents[3].previous, "interrupting");
      assert.strictEqual(stateEvents[3].reason, "attempt-changed");
      assert.strictEqual(stateEvents[4].reason, "attempt-bound");
      assert.strictEqual(stateEvents[4].attempt, 2);
      assert.strictEqual(await within(gate.enter({ sessionId: "old-child" })), "not-paused", "pending 旧请求撤销后旧子会话不得命中");
      assert.strictEqual(await within(gate.enter({ sessionId: "new-child" })), "not-paused", "pending 旧请求不得阻塞新 attempt");
      assert.strictEqual(await within(gate.enter({ taskId, attempt: 1 })), "not-paused");
      assertValidEvents(events);
      assertNoDroppedWarnings(warns);
      reg.dispose();
    }
  });

  await check("迟到 pending 超时：已 blocked/paused 后定时器到达不得撤销暂停或放行 next；timeout 结果只允许作用于 pending", async () => {
    const { reg, events, warns } = newRegistry({ stepPause: { enabled: true, timeoutMs: 20 } });
    const gate = reg.stepPauseGate()!;
    const hook = reg.preStepPauseHook()!;
    const owner = "owner-late-timeout";
    const taskId = await seedRunning(reg, {
      owner, jobId: "job-late-timeout", childId: "child-late-timeout", itemId: "lt", batchId: "batch-lt",
    });
    const paused = await reg.pause({ taskId, actorSessionId: owner });
    assert.strictEqual(paused.ok, true);
    assert.strictEqual(paused.pending, true);
    let nextCalls = 0;
    const step = hook(
      { agent: { id: "child-late-timeout" }, signal: new AbortController().signal, turn: 1, step: 1 },
      async () => {
        nextCalls += 1;
        return { kind: "enter", messages: [] };
      },
    );
    assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true);
    assert.strictEqual(gate.statusOf(taskId), "blocked");
    assert.strictEqual(gate.cancel(taskId, "timeout"), false, "timeout 不得取消已 blocked 的暂停");
    assert.strictEqual(gate.cancel(taskId, "pending-timeout"), false, "pending-timeout 不得取消已 blocked 的暂停");
    await delay(50);
    assert.strictEqual(reg.get(taskId)!.state, "paused", "迟到超时不得改变 paused");
    assert.strictEqual(reg.get(taskId)!.terminal, false);
    assert.strictEqual(gate.has(taskId), true);
    assert.strictEqual(gate.statusOf(taskId), "blocked");
    assert.strictEqual(nextCalls, 0, "迟到超时不得放行已阻塞步骤");
    assert.deepStrictEqual(controlEvents(events, taskId, "pause").map((event) => event.stage), ["accepted", "applied"]);

    const resumed = await reg.resume({ taskId, actorSessionId: owner });
    assert.strictEqual(resumed.ok, true);
    assert.deepStrictEqual(await within(step), { kind: "enter", messages: [] }, "resume 后同一等待才继续 next");
    assert.strictEqual(nextCalls, 1);
    assert.strictEqual(reg.get(taskId)!.state, "running");
    assertValidEvents(events);
    assertNoDroppedWarnings(warns);
    reg.dispose();
  });

  await check("取消失败保留暂停与 resume：ok:false/抛错/异步 reject 均不撤销闸门、不释放等待、不发 pause rejected；成功才清理", async () => {
    for (const mode of ["ok-false", "throw", "reject"] as const) {
      const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
      const gate = reg.stepPauseGate()!;
      const hook = reg.preStepPauseHook()!;
      const owner = "owner-cancel-fail-" + mode;
      let cancelCalls = 0;
      const taskId = await seedRunning(reg, {
        owner, jobId: "job-cancel-fail-" + mode, childId: "child-cancel-fail-" + mode, itemId: "cf-" + mode, batchId: "batch-cf-" + mode,
        requestCancel: () => {
          cancelCalls += 1;
          if (mode === "throw") throw new Error("取消执行器同步失败");
          if (mode === "reject") return Promise.reject(new Error("取消执行器异步失败"));
          return { ok: false, message: "仍存活" };
        },
      });
      const paused = await reg.pause({ taskId, actorSessionId: owner });
      assert.strictEqual(paused.ok, true);
      let nextCalls = 0;
      const step = hook(
        { agent: { id: "child-cancel-fail-" + mode }, signal: new AbortController().signal },
        async () => {
          nextCalls += 1;
          return { kind: "enter", messages: [] };
        },
      );
      assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true, mode + "：应到达 paused");
      const failed = await reg.cancel({ taskId, actorSessionId: owner });
      assert.strictEqual(failed.ok, false, mode + "：取消失败");
      assert.strictEqual(failed.code, "CONFLICT", mode);
      assert.strictEqual(cancelCalls, 1, mode);
      assert.strictEqual(reg.get(taskId)!.state, "paused", mode + "：取消失败后仍是 paused");
      assert.strictEqual(reg.get(taskId)!.terminal, false, mode);
      assert.strictEqual(gate.has(taskId), true, mode + "：闸门请求必须保留");
      assert.strictEqual(gate.statusOf(taskId), "blocked", mode);
      assert.strictEqual(nextCalls, 0, mode + "：取消失败不得放行步骤");
      assert.deepStrictEqual(controlEvents(events, taskId, "pause").map((event) => event.stage), ["accepted", "applied"], mode + "：已生效 pause 不得被补 rejected");
      const resumed = await reg.resume({ taskId, actorSessionId: owner });
      assert.strictEqual(resumed.ok, true, mode + "：取消失败后 resume 仍可用");
      assert.strictEqual(resumed.state, "running", mode);
      assert.deepStrictEqual(await within(step), { kind: "enter", messages: [] }, mode);
      assert.strictEqual(nextCalls, 1, mode);
      assert.strictEqual(gate.has(taskId), false, mode);
      assertValidEvents(events);
      assertNoDroppedWarnings(warns);
      reg.dispose();
    }

    {
      // interrupting/pending 时取消执行失败：原 pause pending 与定时器登记保持，随后仍能到达 paused 并 resume。
      const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
      const gate = reg.stepPauseGate()!;
      const owner = "owner-cancel-fail-pending";
      const taskId = await seedRunning(reg, {
        owner, jobId: "job-cancel-fail-pending", childId: "child-cancel-fail-pending", itemId: "cfp", batchId: "batch-cfp",
        requestCancel: () => { throw new Error("取消失败但任务仍在运行"); },
      });
      const paused = await reg.pause({ taskId, actorSessionId: owner });
      assert.strictEqual(paused.ok, true);
      assert.strictEqual(paused.pending, true);
      const failed = await reg.cancel({ taskId, actorSessionId: owner });
      assert.strictEqual(failed.ok, false);
      assert.strictEqual(failed.code, "CONFLICT");
      assert.strictEqual(reg.get(taskId)!.state, "interrupting", "pending 取消失败后保持 interrupting");
      assert.strictEqual(gate.has(taskId), true, "pending 闸门必须保留");
      assert.strictEqual(gate.statusOf(taskId), "pending");
      assert.deepStrictEqual(controlEvents(events, taskId, "pause").map((event) => event.stage), ["accepted"], "未确认取消不得发 pause rejected");
      const waiter = gate.enter({ sessionId: "child-cancel-fail-pending" });
      assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true, "原 pending 仍可到达 paused");
      const resumed = await reg.resume({ taskId, actorSessionId: owner });
      assert.strictEqual(resumed.ok, true);
      assert.strictEqual(await within(waiter), "released");
      assertValidEvents(events);
      assertNoDroppedWarnings(warns);
      reg.dispose();
    }
  });

  await check("旧 attempt 隔离：同 attempt 换 dispatch 解除暂停且旧钩子不放行 next；旧 attempt/dispatch 迟到结算不覆盖当前暂停", async () => {
    {
      const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
      const gate = reg.stepPauseGate()!;
      const hook = reg.preStepPauseHook()!;
      const owner = "owner-dispatch-change";
      const taskId = await seedRunning(reg, {
        owner, jobId: "job-dispatch-change", dispatchId: "disp-old", childId: "child-old", runId: "run-old", itemId: "dc", batchId: "batch-dc",
      });
      const paused = await reg.pause({ taskId, actorSessionId: owner });
      assert.strictEqual(paused.ok, true);
      let nextCalls = 0;
      let stepError: any;
      const step = hook(
        { agent: { id: "child-old" }, signal: new AbortController().signal },
        async () => {
          nextCalls += 1;
          return { kind: "enter", messages: [] };
        },
      ).catch((error) => { stepError = error; return undefined; });
      assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true);
      assert.strictEqual(gate.statusOf(taskId), "blocked");
      assert.strictEqual(await reg.bindAttempt(taskId, {
        attempt: 1, dispatchId: "disp-new", childSessionId: "child-new", runId: "run-new",
      }), true);
      await within(step);
      assert.strictEqual(stepError?.name, "AbortError", "换 dispatch 后旧步骤钩子必须抛 AbortError，不得 next");
      assert.strictEqual(nextCalls, 0, "旧 attempt 换绑不得放行 next");
      const snap = reg.get(taskId)!;
      assert.strictEqual(snap.state, "running");
      assert.strictEqual(snap.attempt, 1);
      assert.strictEqual(snap.dispatchId, "disp-new");
      assert.strictEqual(snap.childSessionId, "child-new");
      assert.strictEqual(gate.has(taskId), false);
      assert.strictEqual(gate.statusOf(taskId), undefined);
      assert.deepStrictEqual(controlEvents(events, taskId, "pause").map((event) => event.stage), ["accepted", "applied"], "已应用 pause 不因换绑补 rejected");
      assertValidEvents(events);
      assertNoDroppedWarnings(warns);
      reg.dispose();
    }
    {
      const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
      const gate = reg.stepPauseGate()!;
      const owner = "owner-stale-settle";
      const taskId = await seedRunning(reg, {
        owner, jobId: "job-stale-settle", dispatchId: "disp-1", childId: "child-1", runId: "run-1", itemId: "ss", batchId: "batch-ss",
      });
      assert.strictEqual(await reg.bindAttempt(taskId, {
        attempt: 2, dispatchId: "disp-2", childSessionId: "child-2", runId: "run-2",
      }), true);
      const paused = await reg.pause({ taskId, actorSessionId: owner });
      assert.strictEqual(paused.ok, true);
      let settled = false;
      const waiter = gate.enter({ sessionId: "child-2", taskId, attempt: 2 });
      void waiter.then(() => { settled = true; });
      assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true);
      await delay(8);
      assert.strictEqual(settled, false);

      const staleAttempt = await reg.settleTask(taskId, {
        state: "failed", outcome: "failed", stopReason: "stale-attempt", reason: "旧 attempt 迟到失败",
        attempt: 1, dispatchId: "disp-1", childSessionId: "child-1", runId: "run-1",
      });
      assert.strictEqual(staleAttempt, false, "旧 attempt 迟到结算必须被拒");
      const staleDispatch = await reg.settleTask(taskId, {
        state: "completed", outcome: "completed", stopReason: "stale-dispatch",
        attempt: 2, dispatchId: "disp-1",
      });
      assert.strictEqual(staleDispatch, false, "旧 dispatch 迟到结算必须被拒");
      let snap = reg.get(taskId)!;
      assert.strictEqual(snap.state, "paused", "迟到结算不得终结当前暂停");
      assert.strictEqual(snap.terminal, false);
      assert.strictEqual(snap.attempt, 2, "当前 attempt 不得被旧结算回退");
      assert.strictEqual(snap.dispatchId, "disp-2");
      assert.strictEqual(snap.childSessionId, "child-2");
      assert.strictEqual(snap.runId, "run-2");
      assert.strictEqual(gate.has(taskId), true);
      assert.strictEqual(gate.statusOf(taskId), "blocked");
      await delay(8);
      assert.strictEqual(settled, false, "迟到结算不得解除当前暂停等待");
      assert.deepStrictEqual(controlEvents(events, taskId, "pause").map((event) => event.stage), ["accepted", "applied"]);

      const resumed = await reg.resume({ taskId, actorSessionId: owner });
      assert.strictEqual(resumed.ok, true);
      assert.strictEqual(await within(waiter), "released");
      snap = reg.get(taskId)!;
      assert.strictEqual(snap.state, "running");
      assert.strictEqual(snap.attempt, 2);
      assert.strictEqual(snap.dispatchId, "disp-2");
      assertValidEvents(events);
      assertNoDroppedWarnings(warns);
      reg.dispose();
    }
  });

  // ═════════════════════════════════════════════════════════════════════════
  console.log("\n── E. build1 回归：stepPause 回执协议（ok:true 与 state/事件一致；绝不落入原生 adapter 分支）");

  await check("回归：stepPause 的 pause/resume 均在锁内 done，不调用原生 hostAdapters；同一任务重复 resume 不二次释放、不重复 applied/running", async () => {
    const adapterCalls: string[] = [];
    const { reg, events, warns } = newRegistry({
      stepPause: { enabled: true },
      hostAdapters: {
        pause: () => { adapterCalls.push("pause"); },
        resume: () => { adapterCalls.push("resume"); throw new Error("原生 adapter 不应被 stepPause 路径调用"); },
      },
    });
    const gate = reg.stepPauseGate()!;
    const owner = "owner-done-shape";
    const taskId = await seedRunning(reg, {
      owner, jobId: "job-done-shape", childId: "child-done-shape", itemId: "ds", batchId: "batch-ds",
    });
    const paused = await reg.pause({ taskId, actorSessionId: owner });
    assert.strictEqual(paused.ok, true, JSON.stringify(paused));
    assert.strictEqual(paused.pending, true);
    assert.strictEqual(paused.state, "interrupting");
    let released = 0;
    const waiter = gate.enter({ sessionId: "child-done-shape", taskId, attempt: 1 });
    void waiter.then((outcome) => { if (outcome === "released") released += 1; });
    assert.strictEqual(await waitFor(() => reg.get(taskId)!.state === "paused"), true);
    assert.strictEqual(adapterCalls.length, 0, "pause 阶段不得调用原生 hostAdapters.pause");

    const resumed = await reg.resume({ taskId, actorSessionId: owner });
    assert.strictEqual(resumed.ok, true, JSON.stringify(resumed));
    assert.strictEqual(resumed.action, "resume");
    assert.strictEqual(resumed.state, "running");
    assert.strictEqual(resumed.code, undefined);
    assert.strictEqual(await within(waiter), "released");
    await delay(8);
    assert.strictEqual(released, 1, "同一等待只能被释放一次");
    assert.strictEqual(reg.get(taskId)!.state, "running");
    assert.strictEqual(gate.has(taskId), false);
    assert.strictEqual(adapterCalls.length, 0, "stepPause 的 resume 不得调用原生 hostAdapters.resume");
    assert.deepStrictEqual(controlEvents(events, taskId, "resume").map((event) => event.stage), ["accepted", "applied"]);
    assert.deepStrictEqual(statesOf(events, taskId), ["queued", "running", "interrupting", "paused", "running"], "resume 事件与 state=running 一致");

    const repeated = await reg.resume({ taskId, actorSessionId: owner });
    assert.strictEqual(repeated.ok, false, "已 running 后再次 resume 不得成功");
    assert.strictEqual(repeated.action, "resume");
    assert.strictEqual(repeated.state, "running");
    assert.notStrictEqual(repeated.code, "CONFLICT", "重复 resume 不得伪装成 adapter 失败");
    assert.strictEqual(String(repeated.reason ?? "").includes("phase.adapter"), false);
    assert.strictEqual(controlEvents(events, taskId, "resume").filter((event) => event.stage === "applied").length, 1, "resume applied 只能发一次");
    assert.strictEqual(statesOf(events, taskId).filter((state) => state === "running").length, 2, "初始 running + 恢复 running 各一次");
    assert.strictEqual(adapterCalls.length, 0, "重复 resume 也不得落入原生 adapter 分支");
    assert.strictEqual(reg.get(taskId)!.state, "running");
    assertValidEvents(events);
    assertNoDroppedWarnings(warns);
    reg.dispose();
  });

  // ═════════════════════════════════════════════════════════════════════════
  console.log("\n── F. 事件内立即恢复：监听 paused 状态 / pause applied 事件时同步调用 resume");

  for (const trigger of ["state-paused", "control-applied"] as const) {
    await check("事件内同步 resume（" + trigger + "）：事件回调内立即恢复，第一次即成功、放行一次、事件不重复", async () => {
      const { reg, events, warns } = newRegistry({ stepPause: { enabled: true } });
      const gate = reg.stepPauseGate()!;
      const hook = reg.preStepPauseHook()!;
      const owner = "owner-sync-" + trigger;
      const child = "child-sync-" + trigger;
      const taskId = await seedRunning(reg, {
        owner, jobId: "job-sync-" + trigger, dispatchId: "disp-sync-" + trigger, childId: child, runId: "run-sync-" + trigger,
        itemId: "sync-" + trigger, batchId: "batch-sync-" + trigger,
      });
      let resumePromise: Promise<any> | undefined;
      let fired = 0;
      let invokedSynchronouslyInEvent = false;
      const off = reg.on((event: any) => {
        const hit = trigger === "state-paused"
          ? event.type === "background/state" && event.taskId === taskId && event.state === "paused"
          : event.type === "background/control" && event.taskId === taskId && event.action === "pause" && event.stage === "applied";
        if (!hit) return;
        fired += 1;
        if (resumePromise !== undefined) return;
        // 审查指出的顺序：监听者在此同步调用 resume（不 await、不 waitFor、不延时）。
        invokedSynchronouslyInEvent = true;
        resumePromise = reg.resume({ taskId, actorSessionId: owner });
      });
      let nextCalls = 0;
      try {
        const pause = await reg.pause({ taskId, actorSessionId: owner });
        assert.strictEqual(pause.ok, true, trigger + "：pause 应登记成功");
        assert.strictEqual(pause.pending, true, trigger + "：pause 应处于 pending");
        const step = hook(
          { agent: { id: child }, signal: new AbortController().signal, turn: 1, step: 1 },
          async () => {
            nextCalls += 1;
            return { kind: "enter", messages: [] };
          },
        ).then(
          (value) => ({ kind: "resolved", value }),
          (error) => ({ kind: "threw", error }),
        );

        assert.strictEqual(await waitFor(() => resumePromise !== undefined, 500), true, trigger + "：到达步骤边界后事件回调应同步发起 resume");
        assert.strictEqual(invokedSynchronouslyInEvent, true, trigger + "：resume 必须在事件回调内发起");
        const resumed: any = await within(resumePromise!, 500);
        assert.notStrictEqual(resumed, UNRESOLVED, trigger + "：事件内 resume 不得挂起");
        assert.strictEqual(resumed.ok, true, trigger + "：第一次 resume 必须成功；实际=" + JSON.stringify(resumed));
        assert.strictEqual(resumed.action, "resume");
        assert.strictEqual(resumed.code, undefined);
        assert.strictEqual(resumed.state, "running");

        const stepOutcome: any = await within(step, 500);
        assert.deepStrictEqual(stepOutcome, { kind: "resolved", value: { kind: "enter", messages: [] } }, trigger + "：gate 必须完整放行一次");
        assert.strictEqual(nextCalls, 1, trigger + "：next 必须恰好被放行一次");

        assert.strictEqual(fired, 1, trigger + "：目标事件只能触发一次");
        assert.strictEqual(reg.get(taskId)!.state, "running", trigger + "：最终必须 running");
        assert.strictEqual(reg.get(taskId)!.terminal, false);
        assert.strictEqual(gate.has(taskId), false, trigger + "：恢复后闸门不得残留");
        assert.strictEqual(gate.statusOf(taskId), undefined);
        assert.deepStrictEqual(statesOf(events, taskId), ["queued", "running", "interrupting", "paused", "running"], trigger + "：state 事件序列固定且不重复");
        assert.strictEqual(statesOf(events, taskId).filter((state) => state === "paused").length, 1);
        const pauseControls = controlEvents(events, taskId, "pause");
        assert.deepStrictEqual(pauseControls.map((event) => event.stage), ["accepted", "applied"], trigger + "：pause accepted/applied 各一次");
        const resumeControls = controlEvents(events, taskId, "resume");
        assert.deepStrictEqual(resumeControls.map((event) => event.stage), ["accepted", "applied"], trigger + "：resume accepted/applied 各一次且无 rejected");
        assert.ok(resumeControls.every((event) => event.controlId === resumed.controlId), trigger + "：resume 回执 controlId 必须一致");
        const at = (pred: (event: any) => boolean): number => events.findIndex(pred);
        const pausedIdx = at((event) => event.type === "background/state" && event.taskId === taskId && event.state === "paused");
        const pauseAppliedIdx = at((event) => event.type === "background/control" && event.taskId === taskId && event.action === "pause" && event.stage === "applied");
        const resumeAcceptedIdx = at((event) => event.type === "background/control" && event.taskId === taskId && event.action === "resume" && event.stage === "accepted");
        const runningIdx = at((event) => event.type === "background/state" && event.taskId === taskId && event.state === "running" && event.previous === "paused");
        assert.ok(pausedIdx >= 0 && pauseAppliedIdx > pausedIdx && resumeAcceptedIdx > pauseAppliedIdx && runningIdx > resumeAcceptedIdx, trigger + "：事件顺序应为 paused → pause applied → resume accepted → running");
        assertValidEvents(events);
        assertNoDroppedWarnings(warns);
      } finally {
        off();
        reg.dispose();
      }
    });
  }

  // ═════════════════════════════════════════════════════════════════════════
  console.log("\n结果: " + passed + " PASS / " + failures.length + " FAIL");
  if (failures.length > 0) {
    for (const line of failures) console.log("  ✗ " + line);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((error) => {
  console.error("测试主流程异常：", error);
  process.exit(1);
});
