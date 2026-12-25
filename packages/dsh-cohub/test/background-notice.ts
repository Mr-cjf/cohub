// dsh-cohub/test/background-notice.ts —— 后台 job 回包文案契约门禁
//
// 覆盖（后台提交回执：DSH 完成通知优先，不推荐轮询 / wait:true / 前台切换 / 每轮 list）：
//   ① 单发 delegate 回包：回显 skill/jobId、DSH 完成通知优先、通知已内联完整正文直接使用、
//      缺正文才按 jobId 非阻塞读一次、按需核实任务状态/进度、被裁剪的受管任务用 delegate_control result 按 nextOffset 分页续读、取消保留；
//   ② 批量 delegate_batch 尾段：同口径 + 一次续步收齐 + 失败隔离；
//   ③ 反向断言：不得再出现 wait:true、前台切换、每轮 list、重复派发或唤醒次数承诺。
// 真实回包与 job 生命周期由 test/batch-background.ts 覆盖；本文件零依赖、不触宿主。
// 用法：node test/background-notice.ts（node >= 24 类型剥离）
import * as backgroundNotice from "../src/background-notice.ts";
import {
  BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS,
  BACKGROUND_HANDOFF_NOTICE_MAX_RETAINED,
  BACKGROUND_HANDOFF_NOTICE_RETENTION_MS,
  BACKGROUND_HANDOFF_NOTICE_RETRY_INTERVAL_MS,
  BACKGROUND_HANDOFF_NOTICE_RETRY_MAX_INTERVAL_MS,
  createBackgroundHandoffNotifier,
  formatBackgroundBatchNotice,
  formatBackgroundHandoffNotice,
  formatBackgroundSubmittedNotice,
} from "../src/background-notice.ts";

let pass = 0;
let fail = 0;
// 第三个参数 detail 只用于 FAIL 时打印诊断上下文（与 test/route-wiring.ts 的 check 同口径），
// 不参与 PASS/FAIL 判定，也不改变通过时的输出。M3 用例的 18 处 check 均传入了该诊断实参。
function check(name: string, cond: boolean, detail?: unknown): void {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (!cond && detail !== undefined) {
    let shown: string;
    try {
      shown = typeof detail === "string" ? detail : JSON.stringify(detail);
    } catch {
      shown = String(detail);
    }
    console.log("    ↳ " + shown);
  }
  if (cond) pass++; else fail++;
}
function group(title: string) {
  console.log("===== " + title + " =====");
}

/** 假时钟 + 假定时器（M3 有界重试用）：不触真实墙钟、不留下真实挂起定时器。 */
function createFakeClock(start: number = 1_000_000) {
  let current = start;
  let nextId = 1;
  const pending = new Map<number, { due: number; fn: () => void }>();
  const cleared: number[] = [];
  const unrefed: number[] = [];
  return {
    now: (): number => current,
    setTimeout: (fn: () => void, ms: number): unknown => {
      const id = nextId;
      nextId += 1;
      pending.set(id, { due: current + Math.max(0, ms), fn });
      return { id, unref: () => { unrefed.push(id); return { id, unref: () => ({ id }) }; } };
    },
    clearTimeout: (handle: unknown): void => {
      const id = (handle as { id?: number } | null | undefined)?.id;
      if (typeof id !== "number") return;
      cleared.push(id);
      pending.delete(id);
    },
    pendingCount: (): number => pending.size,
    clearedCount: (): number => cleared.length,
    unrefedCount: (): number => unrefed.length,
    /** 推进假时钟：按到期时间顺序触发到期定时器（含一次触发后连环排期的新定时器），直到没有到期项。 */
    async advance(ms: number): Promise<void> {
      const target = current + ms;
      for (;;) {
        let next: { id: number; due: number; fn: () => void } | undefined;
        for (const [id, timer] of pending) {
          if (timer.due > target) continue;
          if (next === undefined || timer.due < next.due || (timer.due === next.due && id < next.id)) {
            next = { id, due: timer.due, fn: timer.fn };
          }
        }
        if (next === undefined) break;
        pending.delete(next.id);
        current = Math.max(current, next.due);
        next.fn();
        await flushAsync();
      }
      current = target;
    },
  };
}

async function flushAsync(times: number = 16): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

function handoffInput(overrides: Record<string, unknown> = {}) {
  return {
    stage: "reporting" as const,
    ownerSessionId: "owner-m3",
    handoffId: "hof:m3#1",
    round: 1,
    taskId: "tm3",
    reason: "timeout",
    phase: "reporting",
    reportMissing: true,
    summary: "强停前现场摘要-M3",
    summaryBytes: 4096,
    ...overrides,
  };
}

async function main() {
  group("契约常量：不再对外声明唤醒次数（宿主及其配置决定，不是硬保证）");
  check("不再导出 BACKGROUND_MAX_WAKEUPS",
    !Object.prototype.hasOwnProperty.call(backgroundNotice, "BACKGROUND_MAX_WAKEUPS"));

  group("用例 1：单发 delegate 后台回包 —— DSH 完成通知优先");
  const single = formatBackgroundSubmittedNotice("co-fixer", "job-abc123");
  check("回显 skill 与 jobId", single.includes("已在后台启动：co-fixer（job: job-abc123）"));
  check("DSH 完成通知优先 + 默认等完成通知",
    single.includes("DSH 完成通知优先") && single.includes("默认等完成通知"));
  check("禁止反复 job_output / job_list、睡眠或空转、重复派发",
    single.includes("不要反复 job_output / job_list、睡眠或空转，也不要重复派发"));
  check("通知已内联完整正文时直接使用，不重复读",
    single.includes("通知已内联完整正文时直接使用，不要重复读"));
  check("缺正文时按 jobId 用 job_output 非阻塞读一次",
    single.includes("缺正文时，再按 jobId 用 job_output({ job_id: \"job-abc123\" }) 非阻塞读一次"));
  check("按需核实任务状态/进度",
    single.includes("按需核实任务状态/进度用 delegate_control({ action: \"status\", jobId: \"job-abc123\" })"));
  check("被裁剪的受管任务凭 jobId 用 delegate_control result 并按 nextOffset 分页续读",
    single.includes("被裁剪的受管任务凭 jobId 用 delegate_control({ action: \"result\", jobId: \"job-abc123\" }) 按 nextOffset 分页续读（仅已完成任务）"));
  check("取消用 job_kill", single.includes("取消用 job_kill({ job_id: \"job-abc123\" })"));
  check("不含 wait:true", !/wait\s*:\s*true/.test(single));
  check("不含前台切换 / 回退前台", !single.includes("前台切换") && !single.includes("回退前台"));
  check("不含每轮 list", !single.includes("每轮") && !single.includes("逐轮"));
  check("不含已移除的显式阻塞 / 只剩等待 / 空闲唤醒 / 无限续跑指令",
    !single.includes("显式阻塞依赖") && !single.includes("只剩等待")
    && !single.includes("正常结束当前轮") && !single.includes("空闲唤醒") && !single.includes("无限续跑"));

  group("用例 2：批量 delegate_batch 回包尾段 —— 同口径 + 一次续步收齐 + 失败隔离");
  const batch = formatBackgroundBatchNotice();
  check("含 jobId 占位 <jobId>", batch.includes("<jobId>"));
  check("DSH 完成通知优先 + 默认等完成通知",
    batch.includes("DSH 完成通知优先") && batch.includes("默认等完成通知"));
  check("禁止反复 job_output / job_list、睡眠或空转、重复派发",
    batch.includes("不要反复 job_output / job_list、睡眠或空转，也不要重复派发"));
  check("通知已内联完整正文时直接使用，不重复读",
    batch.includes("通知已内联完整正文时直接使用，不要重复读"));
  check("缺正文时按 jobId 用 job_output 非阻塞读一次 + 一次续步收齐",
    batch.includes("缺正文时，再按 jobId 用 job_output({ job_id: \"<jobId>\" }) 非阻塞读一次，一次续步收齐已完成且相关的结果"));
  check("按需核实任务状态/进度",
    batch.includes("按需核实任务状态/进度用 delegate_control({ action: \"status\", jobId: \"<jobId>\" })"));
  check("被裁剪的受管任务凭 jobId 用 delegate_control result 并按 nextOffset 分页续读",
    batch.includes("被裁剪的受管任务凭 jobId 用 delegate_control({ action: \"result\", jobId: \"<jobId>\" }) 按 nextOffset 分页续读（仅已完成任务）"));
  check("取消单项保留 job_kill", batch.includes("取消单项：job_kill({ job_id: \"<jobId>\" })"));
  check("失败隔离与后台继续运行",
    batch.includes("这些任务在后台继续运行，本轮正常结束不会中止它们；同一批里某一项失败不会取消其它已提交的 job。"));
  check("不含 wait:true", !/wait\s*:\s*true/.test(batch));
  check("不含前台切换 / 回退前台", !batch.includes("前台切换") && !batch.includes("回退前台"));
  check("不含每轮 list", !batch.includes("每轮") && !batch.includes("逐轮"));
  check("不含已移除的显式阻塞 / 只剩等待 / 空闲唤醒 / 无限续跑指令",
    !batch.includes("显式阻塞依赖") && !batch.includes("只剩等待")
    && !batch.includes("正常结束当前轮") && !batch.includes("空闲唤醒") && !batch.includes("无限续跑"));

  group("用例 3：两条回包的反向门禁 —— 不再保留旧等待机制与重复派发指令");
  check("都不出现 wait:true",
    !/wait\s*:\s*true/.test(single) && !/wait\s*:\s*true/.test(batch));
  check("都不出现前台切换",
    !single.includes("前台切换") && !batch.includes("前台切换"));
  check("都不出现每轮 list / 逐轮 list",
    !single.includes("每轮") && !single.includes("逐轮") && !batch.includes("每轮") && !batch.includes("逐轮"));
  check("都不承诺唤醒次数或无限续跑",
    !/空闲唤醒|无限续跑|最多连续\s*\d+\s*次/.test(single + batch));
  check("两者都声明已内联完整正文直接使用，只在缺正文时读一次，且不重复派发",
    single.includes("通知已内联完整正文时直接使用") && batch.includes("通知已内联完整正文时直接使用")
    && single.includes("缺正文时") && batch.includes("缺正文时")
    && single.includes("非阻塞读一次") && batch.includes("非阻塞读一次")
    && single.includes("也不要重复派发") && batch.includes("也不要重复派发"));
  check("两者都指向被裁剪的受管任务用 delegate_control result 按 nextOffset 分页，不引导传路径",
    single.includes("被裁剪的受管任务") && batch.includes("被裁剪的受管任务")
    && single.includes("按 nextOffset 分页续读") && batch.includes("按 nextOffset 分页续读")
    && !/locator|filePath|path\s*[:=]/i.test(single + batch));

  // ── M3：私有交接通知待投重试（有界、超限留底可读、不淘汰活跃记录） ───────────────────────────
  group("M3-0：有界重试策略常量与服务名");
  check("默认策略明确：最多 5 次尝试（含首次）、首次失败起最多保留 15min、退避 2s 起 / 封顶 30s、滞留区 64 条",
    BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS === 5
    && BACKGROUND_HANDOFF_NOTICE_RETENTION_MS === 900_000
    && BACKGROUND_HANDOFF_NOTICE_RETRY_INTERVAL_MS === 2_000
    && BACKGROUND_HANDOFF_NOTICE_RETRY_MAX_INTERVAL_MS === 30_000
    && BACKGROUND_HANDOFF_NOTICE_MAX_RETAINED === 64,
    { BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS, BACKGROUND_HANDOFF_NOTICE_RETENTION_MS });
  check("私有交接通知服务名仍为 cohubBackgroundHandoffNotices（未被 M3 改名）",
    backgroundNotice.COHUB_BACKGROUND_HANDOFF_NOTICES_SERVICE === "cohubBackgroundHandoffNotices");

  group("M3-1：owner 恢复可用后自动重投（假时钟 + 指数退避 + timer.unref）");
  {
    const clock1 = createFakeClock(5_000_000);
    const attemptsAt: number[] = [];
    const delivered1: any[] = [];
    const warns1: string[] = [];
    let failOwner = true;
    const notifier1 = createBackgroundHandoffNotifier({
      now: clock1.now,
      setTimeout: clock1.setTimeout,
      clearTimeout: clock1.clearTimeout,
      logger: { warn: (message: string) => { warns1.push(String(message)); } },
      retryIntervalMs: 1000,
      retryMaxIntervalMs: 8000,
      deliver: (notice: any) => {
        attemptsAt.push(clock1.now());
        if (failOwner) throw new Error("owner 会话不可用，无法投递私有交接通知：owner-m3");
        delivered1.push(notice);
      },
    });
    const input1 = handoffInput();
    const key1 = "tm3|r1|hof:m3#1|reporting";
    check("M3-1a 首次投递失败（owner 不可用）→ 保留 failed 待投并排期自动重试（定时器 unref）",
      notifier1.notify(input1 as any) === true
      && notifier1.stats().failed === 1 && notifier1.listPending().length === 1
      && attemptsAt.length === 1 && clock1.pendingCount() === 1 && clock1.unrefedCount() === 1,
      notifier1.stats());
    await clock1.advance(999);
    check("M3-1b 未到退避点（999ms < 1000ms）不重试", attemptsAt.length === 1 && delivered1.length === 0);
    await clock1.advance(1);
    check("M3-1c 到第 1 个退避点（+1000ms）自动重试一次仍失败，退避翻倍为 2000ms",
      attemptsAt.length === 2 && attemptsAt[1] === 5_001_000 && clock1.pendingCount() === 1
      && notifier1.stats().failed === 1 && notifier1.stats().exhausted === 0,
      { attemptsAt, pending: clock1.pendingCount(), stats: notifier1.stats() });
    await clock1.advance(1999);
    check("M3-1d 第二个退避点前（1999ms < 2000ms）不重试", attemptsAt.length === 2);
    failOwner = false; // owner 恢复可用 / agents.get 能取到
    await clock1.advance(1);
    check("M3-1e owner 恢复后第 3 次尝试送达：摘要完整到达 owner，不再排期（无残留定时器）",
      attemptsAt.length === 3 && attemptsAt[2] === 5_003_000 && delivered1.length === 1
      && delivered1[0].summary === "强停前现场摘要-M3" && delivered1[0].dedupeKey === key1
      && formatBackgroundHandoffNotice(delivered1[0]).includes("强停前现场摘要-M3")
      && notifier1.stats().delivered === 1 && notifier1.stats().failed === 0 && notifier1.stats().retryable === 0
      && clock1.pendingCount() === 0 && notifier1.getRecord(key1)?.attempts === 3,
      { attemptsAt, stats: notifier1.stats(), pending: clock1.pendingCount() });
    check("M3-1f 失败留痕日志（含待投重试说明）", warns1.some((m) => m.includes("投递失败") && m.includes("保留待投记录")), warns1);
    check("M3-1g 送达后手动 retryPending 不再重发", (await notifier1.retryPending()) === 0 && attemptsAt.length === 3);
    notifier1.dispose();
  }

  group("M3-2：最大尝试次数有界；超限后摘要留在超限滞留区（日志/统计可见），不再重试");
  {
    const clock2 = createFakeClock(7_000_000);
    const warns2: string[] = [];
    let attempts2 = 0;
    const notifier2 = createBackgroundHandoffNotifier({
      now: clock2.now,
      setTimeout: clock2.setTimeout,
      clearTimeout: clock2.clearTimeout,
      logger: { warn: (m: string) => { warns2.push(String(m)); } },
      retryIntervalMs: 100,
      retryMaxIntervalMs: 1000,
      maxAttempts: 3,
      maxRetentionMs: 60_000,
      deliver: () => { attempts2 += 1; throw new Error("agents.get 取不到 owner"); },
    });
    const input2 = handoffInput({ stage: "closed", phase: "closed", stopConfirmed: true, taskId: "tm3-max", handoffId: "hof:m3#2", summary: "最终现场摘要-M3-MAX" });
    const key2 = "tm3-max|r1|hof:m3#2|closed";
    check("M3-2a 失败后保留待投并可重试（retryable=1）",
      notifier2.notify(input2 as any) === true && notifier2.stats().failed === 1 && notifier2.stats().retryable === 1
      && notifier2.stats().exhausted === 0 && attempts2 === 1 && clock2.pendingCount() === 1, notifier2.stats());
    await clock2.advance(100);
    check("M3-2b 第 2 次尝试仍失败，未到上限继续排期", attempts2 === 2 && notifier2.stats().exhausted === 0 && clock2.pendingCount() === 1);
    await clock2.advance(200);
    const rec2 = notifier2.getRecord(key2);
    const st2 = notifier2.stats();
    check("M3-2c 第 3 次尝试（= maxAttempts）失败即超限：不再排期，统计 exhausted=1 / retryable=0 / retained=1",
      attempts2 === 3 && clock2.pendingCount() === 0 && st2.failed === 1 && st2.exhausted === 1 && st2.retryable === 0
      && st2.retained === 1 && st2.exhaustedTotal === 1, st2);
    check("M3-2d 超限记录带 exhausted / exhaustedReason=max-attempts / attempts=3 / lastError 原文",
      rec2?.exhausted === true && rec2?.exhaustedReason === "max-attempts" && rec2?.attempts === 3
      && (rec2?.lastError ?? "").includes("agents.get 取不到 owner"), rec2);
    const kept2 = notifier2.getExhausted(key2);
    check("M3-2e 超限后摘要仍可读：getExhausted / listExhausted / getNotice 保留完整现场摘要与交接元数据",
      notifier2.listExhausted().length === 1
      && kept2 !== undefined && kept2.notice.summary === "最终现场摘要-M3-MAX"
      && kept2.notice.handoffId === "hof:m3#2" && kept2.notice.stage === "closed" && kept2.notice.stopConfirmed === true
      && notifier2.getNotice(key2)?.summary === "最终现场摘要-M3-MAX" && notifier2.hasNotified(key2) === true,
      kept2?.notice.handoffId);
    check("M3-2f 超限在日志/统计里可见（warn 含原因 / 去重键 / 交接号 / 尝试次数 / 摘要去向）",
      warns2.some((m) => m.includes("重试超限（max-attempts）") && m.includes(key2) && m.includes("hof:m3#2") && m.includes("attempts=3") && m.includes("超限滞留区"))
      && st2.exhaustedTotal === 1, warns2);
    check("M3-2g 超限后不再重试：手动 retryPending 返回 0", (await notifier2.retryPending()) === 0 && attempts2 === 3);
    await clock2.advance(120_000);
    check("M3-2h 推进假时钟 120s 后尝试次数仍为 3（有界，无定时器残留）", attempts2 === 3 && clock2.pendingCount() === 0);
    check("M3-2i 超限后同去重键重复到达仍被抑制（不重新入账、不重试）",
      notifier2.notify(input2 as any) === false && notifier2.stats().duplicates === 1 && attempts2 === 3 && notifier2.stats().recorded === 1);
    notifier2.dispose();
  }

  group("M3-3：最大保留时长有界（自首次失败起到期即超限留底，不再尝试）");
  {
    const clock3 = createFakeClock(9_000_000);
    const warns3: string[] = [];
    let attempts3 = 0;
    const notifier3 = createBackgroundHandoffNotifier({
      now: clock3.now,
      setTimeout: clock3.setTimeout,
      clearTimeout: clock3.clearTimeout,
      logger: { warn: (m: string) => { warns3.push(String(m)); } },
      retryIntervalMs: 1000,
      retryMaxIntervalMs: 1000,
      maxAttempts: 10,
      maxRetentionMs: 1500,
      deliver: () => { attempts3 += 1; throw new Error("owner 离线"); },
    });
    const input3 = handoffInput({ taskId: "tm3-ret", handoffId: "hof:m3#3", summary: "保留时长到期摘要" });
    const key3 = "tm3-ret|r1|hof:m3#3|reporting";
    notifier3.notify(input3 as any);
    await clock3.advance(1000);
    check("M3-3a 保留时长内第 2 次尝试仍失败，尚未超限", attempts3 === 2 && notifier3.stats().exhausted === 0 && notifier3.stats().retryable === 1);
    await clock3.advance(499);
    check("M3-3b 距保留到期还差 1ms 不动作", attempts3 === 2 && notifier3.stats().exhausted === 0);
    await clock3.advance(1);
    const rec3 = notifier3.getRecord(key3);
    const kept3 = notifier3.getExhausted(key3);
    check("M3-3c 到期（自首次失败满 1500ms）即判超限 retention：不再发起第 3 次尝试，摘要留底可读",
      attempts3 === 2 && clock3.pendingCount() === 0
      && rec3?.exhausted === true && rec3?.exhaustedReason === "retention" && rec3?.attempts === 2
      && kept3?.notice.summary === "保留时长到期摘要" && notifier3.listExhausted().length === 1
      && notifier3.stats().exhausted === 1 && notifier3.stats().retryable === 0,
      { attempts3, rec3, stats: notifier3.stats() });
    check("M3-3d retention 超限 warn 可见", warns3.some((m) => m.includes("重试超限（retention）") && m.includes("hof:m3#3")), warns3);
    check("M3-3e 超限后手动 retryPending 返回 0 且不再尝试", (await notifier3.retryPending()) === 0 && attempts3 === 2);
    notifier3.dispose();
  }

  group("M3-4：容量满不淘汰活跃未关闭记录；只淘汰已送达 / 已留底 / 已关闭；滞留区自身有界");
  {
    const keyOf = (input: any): string => backgroundNotice.backgroundHandoffNoticeKey(input);
    // A) 全是未关闭的活跃记录：绝不淘汰；新通知摘要转滞留区留底 + warn + 统计；投递次数有界
    const clock4 = createFakeClock(11_000_000);
    const warns4: string[] = [];
    let attempts4 = 0;
    let fail4 = true;
    const notifier4 = createBackgroundHandoffNotifier({
      now: clock4.now,
      setTimeout: clock4.setTimeout,
      clearTimeout: clock4.clearTimeout,
      logger: { warn: (m: string) => { warns4.push(String(m)); } },
      maxNotices: 2,
      maxRetained: 8,
      autoRetry: false,
      deliver: () => { attempts4 += 1; if (fail4) throw new Error("owner 离线"); },
    });
    const a4 = handoffInput({ taskId: "active-a", handoffId: "hof:active-a#1", stage: "reporting", phase: "reporting", summary: "活跃摘要-A" });
    const b4 = handoffInput({ taskId: "active-b", handoffId: "hof:active-b#1", stage: "reporting", phase: "reporting", summary: "活跃摘要-B" });
    const c4 = handoffInput({ taskId: "active-c", handoffId: "hof:active-c#1", stage: "reporting", phase: "reporting", summary: "活跃摘要-C-溢出留底" });
    const ka4 = keyOf(a4);
    const kb4 = keyOf(b4);
    const kc4 = keyOf(c4);
    notifier4.notify(a4 as any);
    notifier4.notify(b4 as any);
    notifier4.notify(c4 as any);
    const st4 = notifier4.stats();
    check("M3-4a 容量满且全是未关闭活跃记录：不淘汰 A/B（仍 failed 待投、有界不成灾），C 摘要转超限滞留区可读且未对其调用 deliver",
      notifier4.getRecord(ka4)?.status === "failed" && notifier4.getRecord(kb4)?.status === "failed"
      && st4.failed === 2 && st4.exhausted === 0 && attempts4 === 2
      && notifier4.getExhausted(kc4)?.notice.summary === "活跃摘要-C-溢出留底"
      && notifier4.getExhausted(kc4)?.exhaustedReason === "capacity"
      && st4.retained === 1 && st4.exhaustedTotal === 1 && st4.evicted === 0
      && warns4.some((m) => m.includes("入账表已满") && m.includes(kc4)),
      { attempts4, stats: st4, warns: warns4 });
    fail4 = false;
    check("M3-4a2 owner 恢复后 retryPending 只重投在册待投的 A/B（2 条），滞留区 C 不重投也不丢",
      (await notifier4.retryPending()) === 2 && attempts4 === 4
      && notifier4.stats().delivered === 2 && notifier4.stats().failed === 0 && notifier4.stats().retryable === 0
      && notifier4.getExhausted(kc4)?.notice.summary === "活跃摘要-C-溢出留底",
      { attempts4, stats: notifier4.stats() });
    notifier4.dispose();

    // B) 已关闭但未送达：先转滞留区留底（exhaustedReason=capacity）再淘汰，不静默丢
    const warns5: string[] = [];
    let attempts5 = 0;
    const notifier5 = createBackgroundHandoffNotifier({
      autoRetry: false,
      maxNotices: 1,
      maxRetained: 8,
      logger: { warn: (m: string) => { warns5.push(String(m)); } },
      deliver: () => { attempts5 += 1; throw new Error("owner 离线"); },
    });
    const g5 = handoffInput({ taskId: "closed-g", handoffId: "hof:closed-g#1", stage: "closed", phase: "closed", summary: "已关闭但未送达摘要-G" });
    const h5 = handoffInput({ taskId: "active-h", handoffId: "hof:active-h#1", stage: "reporting", phase: "reporting", summary: "活跃摘要-H" });
    const kg5 = keyOf(g5);
    const kh5 = keyOf(h5);
    notifier5.notify(g5 as any);
    notifier5.notify(h5 as any);
    check("M3-4b 容量满且只有已关闭未送达记录：先转超限滞留区留底再淘汰（capacity）；活跃 H 正常入账待投",
      notifier5.getExhausted(kg5)?.notice.summary === "已关闭但未送达摘要-G"
      && notifier5.getExhausted(kg5)?.exhaustedReason === "capacity"
      && notifier5.getRecord(kg5)?.exhausted === true && notifier5.getRecord(kh5)?.status === "failed"
      && notifier5.stats().evicted === 1 && notifier5.stats().retained === 1 && attempts5 === 2
      && warns5.some((m) => m.includes("重试超限（capacity）") && m.includes("hof:closed-g#1")),
      { stats: notifier5.stats(), warns: warns5 });
    notifier5.dispose();

    // C) 已送达记录可淘汰；活跃已送达保留；被淘汰键重复到达仍被抑制
    let delivered6 = 0;
    const notifier6 = createBackgroundHandoffNotifier({
      autoRetry: false,
      maxNotices: 2,
      deliver: () => { delivered6 += 1; },
    });
    const d6 = handoffInput({ taskId: "closed-d", handoffId: "hof:closed-d#1", stage: "closed", phase: "closed", summary: "已送达关闭摘要-D" });
    const e6 = handoffInput({ taskId: "active-e", handoffId: "hof:active-e#1", stage: "reporting", phase: "reporting", summary: "活跃摘要-E" });
    const f6 = handoffInput({ taskId: "closed-f", handoffId: "hof:closed-f#1", stage: "closed", phase: "closed", summary: "已送达关闭摘要-F" });
    const kd6 = keyOf(d6);
    const ke6 = keyOf(e6);
    const kf6 = keyOf(f6);
    notifier6.notify(d6 as any);
    notifier6.notify(e6 as any);
    await flushAsync();
    check("M3-4c 前两条均送达", notifier6.stats().delivered === 2 && notifier6.stats().evicted === 0 && delivered6 === 2);
    notifier6.notify(f6 as any);
    await flushAsync();
    check("M3-4d 容量满优先淘汰已送达的 closed 记录（D）腾位；活跃已送达 E 保留，新记录 F 送达",
      notifier6.stats().evicted === 1 && notifier6.getRecord(kd6) === undefined && notifier6.getRecord(ke6)?.status === "delivered"
      && notifier6.getRecord(kf6)?.status === "delivered" && notifier6.stats().delivered === 2 && delivered6 === 3, notifier6.stats());
    check("M3-4e 被淘汰的已送达记录同键重复到达仍被抑制（不重新投递、不重新入账）",
      notifier6.notify(d6 as any) === false && notifier6.stats().duplicates === 1 && delivered6 === 3 && notifier6.stats().recorded === 3);
    notifier6.dispose();

    // D) 超限滞留区自身有界：超出 maxRetained 淘汰最旧滞留记录并 warn + 计数，不静默
    const warns7: string[] = [];
    const notifier7 = createBackgroundHandoffNotifier({
      autoRetry: false,
      maxNotices: 1,
      maxRetained: 2,
      logger: { warn: (m: string) => { warns7.push(String(m)); } },
      deliver: () => { throw new Error("owner 离线"); },
    });
    const x7 = handoffInput({ taskId: "x7", handoffId: "hof:x7#1", stage: "reporting", phase: "reporting", summary: "在册活跃摘要-X" });
    const o1 = handoffInput({ taskId: "ov1", handoffId: "hof:ov1#1", stage: "reporting", phase: "reporting", summary: "溢出摘要-1" });
    const o2 = handoffInput({ taskId: "ov2", handoffId: "hof:ov2#1", stage: "reporting", phase: "reporting", summary: "溢出摘要-2" });
    const o3 = handoffInput({ taskId: "ov3", handoffId: "hof:ov3#1", stage: "reporting", phase: "reporting", summary: "溢出摘要-3" });
    const kx7 = keyOf(x7);
    const ko1 = keyOf(o1);
    const ko2 = keyOf(o2);
    const ko3 = keyOf(o3);
    notifier7.notify(x7 as any);
    notifier7.notify(o1 as any);
    notifier7.notify(o2 as any);
    notifier7.notify(o3 as any);
    check("M3-4f 滞留区容量有界（maxRetained=2）：超出时淘汰最旧滞留记录并 warn + 计数（不静默），在册活跃记录仍在",
      notifier7.getRecord(kx7)?.status === "failed" && notifier7.getExhausted(ko1) === undefined
      && notifier7.getExhausted(ko2)?.notice.summary === "溢出摘要-2" && notifier7.getExhausted(ko3)?.notice.summary === "溢出摘要-3"
      && notifier7.listExhausted().length === 2 && notifier7.stats().retained === 2 && notifier7.stats().retainedDropped === 1
      && notifier7.stats().exhaustedTotal === 3
      && warns7.some((m) => m.includes("超限滞留区容量已满") && m.includes(ko1) && m.includes("hof:ov1#1")),
      { stats: notifier7.stats(), warns: warns7 });
    notifier7.dispose();
  }

  group("M3-5：dispose 清理自动重试定时器（clearTimeout）");
  {
    const clock8 = createFakeClock(13_000_000);
    let attempts8 = 0;
    const notifier8 = createBackgroundHandoffNotifier({
      now: clock8.now,
      setTimeout: clock8.setTimeout,
      clearTimeout: clock8.clearTimeout,
      retryIntervalMs: 50,
      deliver: () => { attempts8 += 1; throw new Error("owner 离线"); },
    });
    notifier8.notify(handoffInput({ taskId: "tm3-dispose", handoffId: "hof:m3#8" }) as any);
    const scheduledBeforeDispose = clock8.pendingCount();
    notifier8.dispose();
    await clock8.advance(10_000);
    check("M3-5 dispose 清理自动重试定时器（clearTimeout 调用），之后推进假时钟不再重试、不再接收入账",
      scheduledBeforeDispose === 1 && attempts8 === 1 && clock8.pendingCount() === 0 && clock8.clearedCount() >= 1
      && notifier8.notify(handoffInput({ taskId: "tm3-dispose2", handoffId: "hof:m3#9" }) as any) === false,
      { attempts8, cleared: clock8.clearedCount() });
  }

  console.log("\n结果: " + pass + " passed, " + fail + " failed");
  if (fail > 0) process.exitCode = 1;
}

await main();
