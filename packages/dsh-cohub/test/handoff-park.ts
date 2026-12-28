// test/handoff-park.ts —— stop 确认后的可复用窗口回归测试。
// 用法：node test/handoff-park.ts（Node >= 24）；统一入口 test:all 自动发现。
// 生命周期用假时钟/调度器；生产默认 timer 则在子进程中验证不阻止自然退出。
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  COHUB_BACKGROUND_HANDOFF_SERVICE,
  createBackgroundHandoffHub,
  registerSuspendedRunRelease,
  releaseSuspendedRun,
} from "../src/background-handoff.ts";
import { createBackgroundTaskRegistry } from "../src/background-tasks.ts";

interface Job {
  readonly callback: () => void;
  readonly delayMs: number;
  cancelled: boolean;
  done: boolean;
}
function makeScheduler() {
  const jobs: Job[] = [];
  const pending = () => jobs.filter((job) => !job.cancelled && !job.done);
  return {
    pending,
    schedule(callback: () => void, delayMs: number) {
      const job: Job = { callback, delayMs, cancelled: false, done: false };
      jobs.push(job);
      return { cancel: () => { job.cancelled = true; } };
    },
    runNext() {
      const job = pending()[0];
      assert.ok(job, "应有待执行的回收任务");
      job.done = true;
      job.callback();
      return job;
    },
  };
}

interface BoxOptions {
  readonly ttl?: number;
  readonly closeFails?: boolean;
  readonly closeFailsTimes?: number;
  readonly maxTerminalPerOwner?: number;
  readonly defaultScheduler?: boolean;
}
function makeBox(options: BoxOptions = {}) {
  let now = 5_000_000;
  let closeCalls = 0;
  let sequence = 0;
  const owner = "owner-1";
  const scheduler = makeScheduler();
  const handoffIds: string[] = [];
  const hub = createBackgroundHandoffHub({
    now: () => now,
    sendInstruction: () => "message-1",
    readSession: async () => ({ events: [] }),
    suspend: async () => {},
    close: async () => {
      closeCalls += 1;
      if (options.closeFails || closeCalls <= (options.closeFailsTimes ?? 0)) throw new Error("stop 未确认");
    },
  });
  const services: Record<string, unknown> = {
    [COHUB_BACKGROUND_HANDOFF_SERVICE]: hub,
    agents: { get: (id: string) => ({ id, session: { id } }), list: () => [] },
    subagents: { sendMessage: () => "inbox", interrupt() {}, list() {}, get() {} },
    jobs: { start() {}, list() {}, get() {}, kill: () => ({ ok: true }), wait() {} },
    tools: { get: () => undefined, getAll: () => [] },
  };
  const reg = createBackgroundTaskRegistry({
    ctx: { get: (name: string) => services[name] },
    now: () => now,
    publish() {},
    ...(options.defaultScheduler ? {} : { handoffReclaimScheduler: scheduler.schedule }),
    ...(options.ttl === undefined ? {} : { handoffReuseTtlMs: options.ttl }),
    ...(options.maxTerminalPerOwner === undefined ? {} : { maxTerminalPerOwner: options.maxTerminalPerOwner }),
  });
  return {
    reg, hub, owner, scheduler,
    now: () => now,
    advance: (ms: number) => { now += ms; },
    closeCalls: () => closeCalls,
    async seed(registerRelease = true) {
      sequence += 1;
      const childSessionId = "child-" + sequence;
      const runId = "run-" + sequence;
      const { taskId } = reg.prepareTask({
        origin: "delegate_batch", ownerSessionId: owner, parentSessionId: owner,
        skill: "co-fixer", title: "park 回归 " + sequence,
        itemId: "item-" + sequence, batchId: "batch-" + sequence,
      });
      await reg.bindJob(taskId, "job-" + sequence);
      assert.strictEqual(await reg.bindAttempt(taskId, {
        attempt: 1, dispatchId: "dispatch-" + sequence, childSessionId, runId,
      }), true);
      const requested = await hub.requestHandoff({
        taskId, ownerSessionId: owner, childSessionId, runId, reason: "timeout", readScene: false,
      });
      assert.ok(requested.ok, "requestHandoff 应成功");
      const handoffId = requested.handoffId;
      handoffIds.push(handoffId);
      assert.ok((await hub.suspendHandoff(handoffId)).ok, "suspendHandoff 应成功");
      assert.ok((await reg.suspendForHandoff({ taskId, actorSessionId: owner, handoffId, runId })).ok);
      const run = {
        taskId, handoffId, childSessionId, releases: 0,
        stop: () => reg.steer({ taskId, actorSessionId: owner, message: "", handoffId, verdict: "stop" }),
      };
      if (registerRelease) registerSuspendedRunRelease(handoffId, () => { run.releases += 1; });
      return run;
    },
    cleanup() {
      reg.dispose();
      // 未确认停止的句柄仍归 handoff 登记表；用例结束时清掉，避免污染后续用例。
      for (const handoffId of handoffIds) releaseSuspendedRun(handoffId, "test-cleanup");
    },
  };
}

let passed = 0;
const failures: string[] = [];
async function check(label: string, fn: (box: ReturnType<typeof makeBox>) => void | Promise<void>, options: BoxOptions = {}) {
  const box = makeBox(options);
  try {
    await fn(box);
    passed += 1;
    console.log("  " + label + ": PASS");
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    failures.push(label + ": " + message);
    console.error("  " + label + ": FAIL —— " + message);
  } finally {
    box.cleanup();
  }
}

if (process.argv.includes("--park-timer-exit-probe")) {
  // 不注入调度器、不 dispose、不主动 process.exit：只有真正 unref 才会自然退出。
  const box = makeBox({ defaultScheduler: true });
  const run = await box.seed();
  assert.ok((await run.stop()).ok);
  assert.strictEqual(box.reg.get(run.taskId)?.reusable?.available, true);
  assert.strictEqual(run.releases, 0);
  console.log("PARK_TIMER_EXIT_READY");
} else {
  await check("P1 confirmed stop 才 park，stop 不 dispose，旧到期 guard 不误释放", async (box) => {
    const run = await box.seed();
    const parkedAt = box.now();
    const result = await run.stop();
    assert.ok(result.ok);
    assert.strictEqual(result.handoffStage, "closed");
    assert.strictEqual(box.hub.getRecord(run.handoffId)?.phase, "closed");
    assert.strictEqual(run.releases, 0, "stop 确认后保留 Activation/inbox");
    const view = box.reg.get(run.taskId)?.reusable;
    assert.ok(view);
    assert.strictEqual(Object.isFrozen(view), true);
    assert.strictEqual(view.available, true);
    assert.strictEqual(view.childSessionId, run.childSessionId);
    assert.strictEqual(view.handoffId, run.handoffId);
    assert.strictEqual(view.parkedAt, parkedAt);
    assert.strictEqual(view.expiresAt, parkedAt + 600_000);
    releaseSuspendedRun(run.handoffId, "verdict-expired");
    assert.strictEqual(run.releases, 0, "park 已接管句柄，旧 guard 必须 no-op");
    assert.strictEqual(box.scheduler.pending().length, 1);
    assert.strictEqual(box.scheduler.pending()[0]!.delayMs, 600_000);
  });

  await check("P2 stop 未确认不 park、不释放，仍处于 closing", async (box) => {
    const run = await box.seed();
    const result = await run.stop();
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.handoffStage, "closing");
    assert.strictEqual(box.reg.getHandoffWait(run.taskId)?.stage, "closing");
    assert.strictEqual(box.reg.get(run.taskId)?.reusable, undefined);
    assert.strictEqual(run.releases, 0);
    box.reg.dispose();
    assert.strictEqual(run.releases, 0, "未 park 的句柄仍由 handoff 兜底路径管理");
  }, { closeFails: true });

  await check("P3 TTL=0 不 park，确认后立即且仅释放一次", async (box) => {
    const run = await box.seed();
    assert.ok((await run.stop()).ok);
    assert.strictEqual(run.releases, 1);
    assert.strictEqual(box.reg.get(run.taskId)?.reusable, undefined);
    assert.strictEqual(box.scheduler.pending().length, 0);
    releaseSuspendedRun(run.handoffId, "again");
    box.reg.dispose();
    assert.strictEqual(run.releases, 1);
  }, { ttl: 0 });

  await check("P4 TTL 截止前可用，到期只读快照不释放，timer 释放恰一次", async (box) => {
    const run = await box.seed();
    assert.ok((await run.stop()).ok);
    box.advance(999);
    assert.strictEqual(box.reg.get(run.taskId)?.reusable?.available, true);
    assert.strictEqual(run.releases, 0);
    box.advance(1);
    assert.strictEqual(box.reg.get(run.taskId)?.reusable?.available, false);
    assert.strictEqual(box.reg.get(run.taskId)?.reusable?.releasedReason, "ttl-expired");
    assert.strictEqual(run.releases, 0, "查询不负责释放现场");
    const timer = box.scheduler.runNext();
    assert.strictEqual(run.releases, 1);
    timer.callback();
    releaseSuspendedRun(run.handoffId, "again");
    box.reg.dispose();
    assert.strictEqual(run.releases, 1, "重复回调、旧 guard、dispose 均幂等");
  }, { ttl: 1000 });

  await check("P5 claim/release 校验 owner，并发 claim 只允许一个在途", async (box) => {
    const run = await box.seed();
    assert.ok((await run.stop()).ok);
    const input = { taskId: run.taskId, ownerSessionId: box.owner };
    assert.strictEqual((await box.reg.claimParkedRun({ ...input, ownerSessionId: "other" })).code, "UNAUTHORIZED");
    assert.strictEqual((await box.reg.releaseParkedRun({ ...input, outcome: "sent" })).code, "CONFLICT");
    const claims = await Promise.all([box.reg.claimParkedRun(input), box.reg.claimParkedRun(input)]);
    assert.strictEqual(claims.filter((claim) => claim.ok).length, 1);
    assert.strictEqual(claims.filter((claim) => !claim.ok && claim.code === "CONFLICT").length, 1);
    const winner = claims.find((claim) => claim.ok)!;
    assert.strictEqual(winner.childSessionId, run.childSessionId);
    assert.strictEqual(winner.handoffId, run.handoffId);
    assert.strictEqual((await box.reg.releaseParkedRun({ ...input, ownerSessionId: "other", outcome: "failed" })).code, "UNAUTHORIZED");
    assert.strictEqual(run.releases, 0);
    assert.strictEqual((await box.reg.claimParkedRun(input)).code, "CONFLICT", "越权 release 不得解除在途认领");
    assert.ok((await box.reg.releaseParkedRun({ ...input, outcome: "sent" })).ok);
  });

  await check("P6 sent 记录 consumedAt 并保留原窗口，可再次认领但不延长 TTL", async (box) => {
    const run = await box.seed();
    assert.ok((await run.stop()).ok);
    const input = { taskId: run.taskId, ownerSessionId: box.owner };
    const expiresAt = box.reg.get(run.taskId)?.reusable?.expiresAt;
    assert.ok((await box.reg.claimParkedRun(input)).ok);
    box.advance(100);
    const sent = await box.reg.releaseParkedRun({ ...input, outcome: "sent" });
    assert.ok(sent.ok);
    assert.strictEqual(sent.consumedAt, box.now());
    assert.strictEqual(box.reg.get(run.taskId)?.reusable?.consumedAt, box.now());
    assert.strictEqual(box.reg.get(run.taskId)?.reusable?.available, true);
    assert.strictEqual(box.reg.get(run.taskId)?.reusable?.expiresAt, expiresAt);
    assert.strictEqual(run.releases, 0);
    assert.ok((await box.reg.claimParkedRun(input)).ok);
    assert.ok((await box.reg.releaseParkedRun({ ...input, outcome: "sent", sentAt: box.now() - 1 })).ok);
    assert.strictEqual(box.reg.get(run.taskId)?.reusable?.consumedAt, box.now() - 1);
    assert.strictEqual(box.reg.get(run.taskId)?.reusable?.expiresAt, expiresAt);
    box.advance(900);
    box.scheduler.runNext();
    assert.strictEqual(run.releases, 1, "sent 后仍须在原截止释放");
  }, { ttl: 1000 });

  await check("P7 failed 立即释放且取消 timer，重复收口不二次释放", async (box) => {
    const run = await box.seed();
    assert.ok((await run.stop()).ok);
    const input = { taskId: run.taskId, ownerSessionId: box.owner };
    const timer = box.scheduler.pending()[0]!;
    assert.ok((await box.reg.claimParkedRun(input)).ok);
    const failed = await box.reg.releaseParkedRun({ ...input, outcome: "failed" });
    assert.ok(failed.ok);
    assert.strictEqual(failed.releasedReason, "resume-failed");
    assert.strictEqual(box.reg.get(run.taskId)?.reusable?.available, false);
    assert.strictEqual(run.releases, 1);
    assert.strictEqual(box.scheduler.pending().length, 0);
    assert.strictEqual((await box.reg.releaseParkedRun({ ...input, outcome: "failed" })).code, "CONFLICT");
    assert.strictEqual((await box.reg.claimParkedRun(input)).code, "CONFLICT");
    timer.callback();
    box.reg.dispose();
    assert.strictEqual(run.releases, 1);
  });

  await check("P8 timer 未运行时，到期 claim 拒绝并释放一次", async (box) => {
    const run = await box.seed();
    assert.ok((await run.stop()).ok);
    const timer = box.scheduler.pending()[0]!;
    box.advance(1000);
    const input = { taskId: run.taskId, ownerSessionId: box.owner };
    assert.strictEqual((await box.reg.claimParkedRun(input)).code, "CONFLICT");
    assert.strictEqual(run.releases, 1);
    assert.strictEqual((await box.reg.claimParkedRun(input)).code, "CONFLICT");
    timer.callback();
    assert.strictEqual(run.releases, 1);
  }, { ttl: 1000 });

  await check("P9 releaseSession 清理 park，不改写旧 job 终态，重复释放幂等", async (box) => {
    const run = await box.seed();
    assert.ok((await run.stop()).ok);
    await box.reg.settleTask(run.taskId, { state: "timeout", stopReason: "timeout" });
    assert.strictEqual(box.reg.get(run.taskId)?.reusable?.available, true);
    await box.reg.releaseSession("other");
    assert.strictEqual(run.releases, 0);
    await box.reg.releaseSession(box.owner);
    assert.strictEqual(run.releases, 1);
    assert.strictEqual(box.reg.get(run.taskId)?.terminalState, "timeout");
    assert.strictEqual(box.reg.get(run.taskId)?.reusable?.releasedReason, "session-released");
    assert.strictEqual(box.scheduler.pending().length, 0);
    await box.reg.releaseSession(box.owner);
    box.reg.dispose();
    assert.strictEqual(run.releases, 1);
  });

  await check("P10 prune 淘汰 entry 时释放 park 并取消 timer", async (box) => {
    const first = await box.seed();
    assert.ok((await first.stop()).ok);
    const timer = box.scheduler.pending()[0]!;
    await box.reg.settleTask(first.taskId, { state: "timeout", stopReason: "timeout" });
    assert.strictEqual(first.releases, 0);
    const second = await box.seed();
    await box.reg.settleTask(second.taskId, { state: "completed", outcome: "completed" });
    assert.strictEqual(box.reg.get(first.taskId), undefined);
    assert.strictEqual(first.releases, 1);
    assert.strictEqual(box.scheduler.pending().length, 0);
    timer.callback();
    box.reg.dispose();
    assert.strictEqual(first.releases, 1);
  }, { maxTerminalPerOwner: 1 });

  await check("P11 dispose 主动释放全部 park，重复 dispose/迟到 timer 幂等", async (box) => {
    const first = await box.seed();
    const second = await box.seed();
    assert.ok((await first.stop()).ok);
    assert.ok((await second.stop()).ok);
    const timers = box.scheduler.pending();
    assert.strictEqual(timers.length, 2);
    box.reg.dispose();
    assert.strictEqual(first.releases, 1);
    assert.strictEqual(second.releases, 1);
    assert.strictEqual(box.scheduler.pending().length, 0);
    assert.strictEqual(box.reg.get(first.taskId), undefined);
    box.reg.dispose();
    for (const timer of timers) timer.callback();
    assert.strictEqual(first.releases, 1);
    assert.strictEqual(second.releases, 1);
  });

  await check("P12 closing 首败后兜底确认也会 park，TTL 到期释放一次", async (box) => {
    const run = await box.seed();
    assert.strictEqual((await run.stop()).ok, false);
    assert.strictEqual(box.reg.get(run.taskId)?.reusable, undefined);
    assert.strictEqual(run.releases, 0);
    // close 桩与锁仅含 Promise；跨一个事件循环轮次排空续体，不用 sleep 猜测耗时。
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.strictEqual(box.scheduler.pending().length, 1);
    box.advance(box.scheduler.pending()[0]!.delayMs);
    box.scheduler.runNext();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.strictEqual(box.closeCalls(), 2);
    assert.strictEqual(box.reg.getHandoffWait(run.taskId)?.stage, "closed");
    assert.strictEqual(box.reg.get(run.taskId)?.reusable?.available, true);
    assert.strictEqual(run.releases, 0);
    assert.strictEqual(box.scheduler.pending().length, 1);
    assert.strictEqual(box.scheduler.pending()[0]!.delayMs, 5000);
    box.advance(5000);
    box.scheduler.runNext();
    assert.strictEqual(run.releases, 1);
    box.reg.dispose();
    assert.strictEqual(run.releases, 1);
  }, { ttl: 5000, closeFailsTimes: 1 });

  await check("P13 没有未释放句柄时不能假装 park", async (box) => {
    const run = await box.seed(false);
    assert.ok((await run.stop()).ok);
    assert.strictEqual(box.reg.get(run.taskId)?.reusable, undefined);
    assert.strictEqual(box.scheduler.pending().length, 0);
    assert.strictEqual((await box.reg.claimParkedRun({ taskId: run.taskId, ownerSessionId: box.owner })).code, "INVALID_STATE");
  });

  await check("P14 生产默认 TTL timer 不 keepalive（独立进程自然退出）", () => {
    const child = spawnSync(process.execPath, [
      ...process.execArgv, fileURLToPath(import.meta.url), "--park-timer-exit-probe",
    ], { encoding: "utf8", timeout: 10_000 });
    assert.ifError(child.error);
    assert.strictEqual(child.signal, null, child.stderr);
    assert.strictEqual(child.status, 0, child.stderr);
    assert.match(child.stdout, /PARK_TIMER_EXIT_READY/, "必须实际完成 park，不能把启动失败当作自然退出");
  });

  console.log("\nhandoff-park: " + passed + " passed, " + failures.length + " failed");
  if (failures.length > 0) {
    console.error("FAILURES:\n" + failures.map((line) => "  - " + line).join("\n"));
    process.exitCode = 1;
  }
}
