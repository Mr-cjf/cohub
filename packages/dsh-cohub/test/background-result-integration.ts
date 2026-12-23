// dsh-cohub/test/background-result-integration.ts —— 真实后台工具 → 登记表 → delegate_control result 接线门禁
//
// 与 background-result.ts 的区别：这里不再直接调用分段/预算函数，而是走生产入口：
//   delegate_batch 工具（真实 runBackgroundTask / budgetSubagentResult / onFullResult）
//     → createBackgroundTaskRegistry（真实 prepareTask / bindAttempt / bindJob / settleTask / readResult）
//     → createDelegateControlTool（真实授权、参数校验、分页、错误脱敏）。
// 边界桩：jobs 用 helpers/background-batch.ts（只捕获并驱动公开 run() 契约）；子代理用 ctx.subagents.startActivation
// 桩返回含中文 / emoji / ZWJ / 生僻字的超长正文；spillStore 把真实原文写进临时目录。不 mock readResult，
// 不改执行代码，不触网络。
//
// 覆盖：
//   ① job.result 已被结果预算截短（含省略标记、中段原文不在内），完整原文由真实 spillStore 落盘；
//   ② 仅凭 submit 回执里的 jobId，owner 经 delegate_control result 分页读回逐字节等于原文；
//   ③ 非 owner（无真实 agents 祖先链）result / status 均 UNAUTHORIZED，无 text / 路径；
//   ④ status 只返回元数据，不透正文 / locator / 文件路径；result 附带 path/locator 参数被 CONFLICT 拒绝且不回显；
//   ⑤ 终态后的迟到操作：错误 attempt 绑定清掉旧正文资格；cancel 拒绝 TERMINAL 且不回滚结果；releaseSession 吊销可读性；
//      这些操作中直接读、按 jobId、按 taskId 均拿不到旧正文，且错误响应不泄路径 / 正文。
//   ⑥ 受管 job.result 的省略标记与尾部都不暴露真实 locator / 路径，改为指引按回执 jobId 调 delegate_control 的 result、
//      按返回的 nextOffset 续读，且仍保留头尾原文；未传 onFullResult 的旧接口调用保持「全文 locator + 按该 locator 读」原行为。
//   ⑦ 落盘失败时真实 job.done 仍经预算裁剪并如实说「落盘失败 / 不可读回」，不承诺可按 jobId 读回，
//      不泄路径 / ENOSPC 详情，不产生私有引用，delegate_control result 查不到正文。
//
// 用法：node --experimental-strip-types test/background-result-integration.ts（node >= 24 类型剥离）
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackgroundTaskRegistry } from "../src/background-tasks.ts";
import { createInlineBackgroundResultRef } from "../src/background-result.ts";
import { budgetSubagentResult } from "../src/delegate.ts";
import { createDelegateBatchTool } from "../src/delegate_batch.ts";
import { createDelegateControlTool } from "../src/delegate-control.ts";
import { createBackgroundJobsFixture } from "./helpers/background-batch.ts";

const OWNER = "sess-bg-result-owner";
const OUTSIDER = "sess-bg-result-outsider";
const MARK_HEAD = "[[HEAD-头段-🚀]]";
const MARK_MID = "[[MID-中段-中文😀]]";
const MARK_TAIL = "[[TAIL-尾段-𠀀👨‍👩‍👧‍👦]]";
const RAW = MARK_HEAD
  + "中文正文与 emoji 🚀✨，段落一。\n"
  + "长文本😀👨‍👩‍👧‍👦𠀀".repeat(260)
  + "\n" + MARK_MID + "中间标记后的正文，保住头尾。\n"
  + "多段内容，超级长的一行文字。".repeat(160)
  + "\n" + MARK_TAIL;
const RAW_LATE = RAW + "\n[[LATE-RELEASE-仅此任务独有的尾标]]";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) {
    pass++;
    return;
  }
  fail++;
  if (detail !== undefined) {
    const text = typeof detail === "string" ? detail : JSON.stringify(detail);
    console.log("    detail: " + String(text).slice(0, 1200));
  }
}
function group(title: string) {
  console.log("===== " + title + " =====");
}

interface ReadPage {
  requestedOffset: number;
  page: any;
}

/** 只走公开 delegate_control result，从 offset=0 按 nextOffset 读到 hasMore=false。 */
async function readAllByJob(
  control: any,
  agent: any,
  jobId: string,
  limit: number,
): Promise<{ ok: boolean; pages: ReadPage[]; text: string; error?: any }> {
  let offset = 0;
  let text = "";
  const pages: ReadPage[] = [];
  for (let i = 0; i < 256; i++) {
    const page: any = await control.execute({ action: "result", jobId, offset, limit }, { agent, signal: undefined });
    pages.push({ requestedOffset: offset, page });
    if (page?.ok !== true) return { ok: false, pages, text, error: page };
    text += String(page.text ?? "");
    if (page.hasMore !== true) return { ok: true, pages, text };
    const next = Number(page.nextOffset);
    if (!Number.isInteger(next) || next <= offset) {
      return { ok: false, pages, text, error: { code: "BAD_NEXT_OFFSET", offset, next } };
    }
    offset = next;
  }
  return { ok: false, pages, text, error: { code: "TOO_MANY_PAGES" } };
}

async function main(): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  const tmpDir = mkdtempSync(join(tmpdir(), "cohub-bg-result-int-"));
  let service: any;

  try {
    const rawBytes = Buffer.byteLength(RAW, "utf8");
    const rawLateBytes = Buffer.byteLength(RAW_LATE, "utf8");
    check("夹具原文为超长多字节文本（>8192 字节，含中文/emoji/ZWJ/多段标记）",
      rawBytes > 8192 && rawBytes === rawLateBytes - Buffer.byteLength(RAW_LATE.slice(RAW.length), "utf8")
        && RAW.includes(MARK_HEAD) && RAW.includes(MARK_MID) && RAW.includes(MARK_TAIL),
      { rawChars: RAW.length, rawBytes, rawLateBytes });

    // ── 真实 spillStore 边界：把完整原文写成真实文件，返回后端 locator/bytes ──
    const saves: Array<{ request: any; locator: string; bytes: number }> = [];
    const spillStore = {
      async saveText(request: any) {
        const content = String(request?.content ?? "");
        const locator = join(tmpDir, "spill-" + (saves.length + 1) + ".txt");
        writeFileSync(locator, content, "utf8");
        const bytes = Buffer.byteLength(content, "utf8");
        saves.push({ request, locator, bytes });
        return { locator, bytes };
      },
    };

    // ── 子代理边界桩：按 prompt 区分两项任务，返回真实长文本 ──
    let spawnCount = 0;
    const ctx: any = {
      logger: { info: () => {}, warn: () => {} },
      llm: { listProviders: () => [], models: () => [], listModels: async () => [] },
      get(name: string) {
        return name === "spillStore" ? spillStore : undefined;
      },
      subagents: {
        async startActivation(spec: any) {
          if (!spec?.parent || !spec?.prompt) {
            throw new Error("startActivation spec 必须双写顶层 parent/prompt");
          }
          spawnCount++;
          const promptText = JSON.stringify(spec.prompt);
          const text = promptText.includes("LATE_TASK_PROMPT") ? RAW_LATE : RAW;
          return {
            childId: "bg-child-" + spawnCount,
            messageId: "msg-bg-" + spawnCount,
            result: Promise.resolve({ output: [{ type: "text", text }], stopReason: "completed" }),
            async dispose() {},
          };
        },
      },
    };

    const jobs = createBackgroundJobsFixture();
    jobs.attachToContext(ctx);
    service = createBackgroundTaskRegistry({ ctx } as any);
    const ownerAgent: any = {
      id: OWNER,
      ctx: {},
      session: { header: { delegationDepth: 0, id: OWNER } },
    };
    jobs.attachToAgent(ownerAgent);
    const exec: any = {
      agent: ownerAgent,
      signal: new AbortController().signal,
      onBatchEvents: () => {},
      deferContext: () => {},
    };

    // 真实 delegate_batch 工具入口：预算上限 480 字符，强制触发落盘与截短，并给头尾原文留出保留空间。
    const resultBudget = { enabled: true, batchTaskMaxChars: 480 };
    const batchTool: any = createDelegateBatchTool(ctx, () => [], { backgroundTasks: service, resultBudget }, () => ({ resultBudget }));
    const control: any = createDelegateControlTool(ctx, { backgroundTasks: service });
    const outsiderAgent: any = {
      id: OUTSIDER,
      ctx: {},
      session: { header: { delegationDepth: 0, id: OUTSIDER } },
    };

    group("一、真实后台提交与结算（delegate_batch → registry）");
    const submitted = await jobs.submit(batchTool, {
      tasks: [
        { id: "long", skill: "co-fixer", prompt: "输出长结果 LONG_TASK_PROMPT，保留中文 emoji 与多段标记。" },
        { id: "late", skill: "co-fixer", prompt: "输出长结果 LATE_TASK_PROMPT，用于迟到取消与释放验证。" },
      ],
    }, exec);
    check("提交阶段注册 2 个独立 job 且立即返回回执（含 jobId 与任务 id，不含长原文）",
      submitted.jobs.length === 2
        && submitted.jobs.every((job) => typeof job.jobId === "string" && job.jobId.length > 0)
        && submitted.results.length === 2
        && submitted.results.every((r: any) => r.status === "submitted")
        && submitted.text.includes(String(submitted.jobs[0]?.jobId))
        && submitted.text.includes(String(submitted.jobs[1]?.jobId))
        && submitted.text.includes("long") && submitted.text.includes("late")
        && !submitted.text.includes(RAW) && !submitted.text.includes(MARK_MID),
      { jobs: submitted.jobs.map((job) => job.jobId), results: submitted.results, receipt: submitted.text.slice(0, 600) });

    const jobLongId = String(submitted.jobs[0]?.jobId ?? "");
    const jobLateId = String(submitted.jobs[1]?.jobId ?? "");
    const terminalSyncReads = new Map<string, Promise<any>>();
    const completedStates: any[] = [];
    const offTerminalSyncRead = service.on((event: any) => {
      if (event?.type !== "background/state" || event.state !== "completed") return;
      completedStates.push(event);
      // 终态事件回调内同步发起读取：此时 settleTask 尚未返回，引用必须在事件发布前已可读。
      terminalSyncReads.set(event.taskId, service.readResult(event.taskId, 0, 1024));
    });
    const outcomes = await jobs.settleAll(submitted);
    offTerminalSyncRead();
    const doneLong: any = outcomes[0];
    const doneLate: any = outcomes[1];
    const resultLong = String(doneLong?.result ?? "");
    const resultLate = String(doneLate?.result ?? "");
    check("两 job 经真实 runBackgroundTask 完成，job.result 已被预算截短（含省略标记、中段标记不在内）",
      doneLong?.status === "completed" && doneLate?.status === "completed"
        && resultLong.length > 0 && resultLong.length < RAW.length && resultLong.includes("已省略") && !resultLong.includes(MARK_MID)
        && resultLate.length > 0 && resultLate.length < RAW_LATE.length && resultLate.includes("已省略") && !resultLate.includes(MARK_MID)
        && resultLong !== RAW && resultLate !== RAW_LATE,
      { status: outcomes.map((o: any) => o.status), longLen: resultLong.length, lateLen: resultLate.length, rawLen: RAW.length, sample: resultLong.slice(0, 260) });

    check("预算路径真实调用 spillStore 两次：owner=会话所属、toolName=delegate_batch、全文逐字符原样落盘",
      saves.length === 2
        && saves.every((s) => s.request?.owner?.sessionId === OWNER
          && s.request?.source?.kind === "tool"
          && s.request?.source?.toolName === "delegate_batch")
        && saves.every((s) => Buffer.byteLength(String(s.request?.content ?? ""), "utf8") === s.bytes),
      saves.map((s) => ({ owner: s.request?.owner?.sessionId, source: s.request?.source, chars: s.request?.content?.length, bytes: s.bytes })));
    const saveLong = saves.find((s) => s.request?.content === RAW);
    const saveLate = saves.find((s) => s.request?.content === RAW_LATE);
    if (!saveLong || !saveLate) throw new Error("spillStore 未收到两篇完整原文；无法继续验证 jobId 读回");
    check("落盘文件为真实文件且内容与原文逐字节一致",
      readFileSync(saveLong.locator, "utf8") === RAW && readFileSync(saveLate.locator, "utf8") === RAW_LATE,
      { long: saveLong.locator, late: saveLate.locator });

    // ── 受管输出（已传 onFullResult 的后台委派）：真实 job.done.result 的文案门禁 ──
    const looksLikeRealLocator = (text: string): boolean =>
      [tmpDir, "spill-", "全文 locator", "按该 locator", "全文已完整保存在该文件", saveLong.locator, saveLate.locator]
        .some((needle) => needle.length > 0 && text.includes(needle));
    const managedOk = (text: string): boolean =>
      text.includes("已省略")
      && text.includes("delegate_control")
      && text.includes("jobId")
      && text.includes("nextOffset")
      && text.includes(MARK_HEAD) && text.includes(MARK_TAIL) && !text.includes(MARK_MID)
      && !text.includes("落盘失败") && !text.includes("不可读回")
      && !text.includes("locator") && !looksLikeRealLocator(text);
    check("受管 job.result：省略标记与尾部均隐藏真实 locator / 路径，改为按回执 jobId 调 delegate_control 的 result、按 nextOffset 续读，且保留头尾原文",
      managedOk(resultLong) && managedOk(resultLate),
      { longTail: resultLong.slice(-460), lateTail: resultLate.slice(-460) });

    // ── 旧接口兼容：未传 onFullResult 的单发（delegate 内部路径）仍是原落盘 + 原 locator 文案 ──
    const legacyText = await budgetSubagentResult(ctx, exec, RAW, {
      enabled: true, maxChars: 480, scope: "task", label: "legacy-single", toolName: "delegate",
    });
    const legacySave = saves[saves.length - 1];
    check("旧接口兼容：未传 onFullResult 的预算调用保持旧行为（落盘原文 + 全文 locator + 按该 locator 派子代理读），不出现受管指引",
      saves.length === 3 && legacySave?.request?.content === RAW
        && legacySave?.request?.owner?.sessionId === OWNER
        && legacySave?.request?.source?.toolName === "delegate"
        && legacyText.includes("已省略") && legacyText.includes("全文 locator：")
        && legacyText.includes("派子代理按该 locator") && legacyText.includes(String(legacySave?.locator))
        && legacyText.includes(MARK_HEAD) && legacyText.includes(MARK_TAIL) && !legacyText.includes(MARK_MID)
        && !legacyText.includes("delegate_control") && !legacyText.includes("jobId"),
      { tail: legacyText.slice(-420), saves: saves.length });

    const snapLong: any = service.findByJobId(jobLongId);
    const snapLate: any = service.findByJobId(jobLateId);
    const wired = (snap: any, jobId: string, itemId: string): boolean =>
      Boolean(snap)
      && snap.jobId === jobId
      && snap.origin === "delegate_batch"
      && snap.itemId === itemId
      && snap.ownerSessionId === OWNER
      && snap.state === "completed"
      && snap.terminal === true
      && snap.terminalState === "completed"
      && snap.outcome === "completed"
      && snap.attempt === 1
      && typeof snap.dispatchId === "string" && snap.dispatchId.length > 0;
    check("真实登记表已按 jobId 绑定两项 completed 任务（真实 attempt=1 / dispatchId / owner / batch item）",
      wired(snapLong, jobLongId, "long") && wired(snapLate, jobLateId, "late") && snapLong.taskId !== snapLate.taskId,
      { snapLong, snapLate });
    if (!wired(snapLong, jobLongId, "long") || !wired(snapLate, jobLateId, "late")) {
      throw new Error("登记表绑定形状不符合预期；后续读取断言缺前置");
    }
    const syncLong: any = await terminalSyncReads.get(snapLong.taskId);
    const syncLate: any = await terminalSyncReads.get(snapLate.taskId);
    check("completed 终态事件回调内同步 readResult 立即取到完整原文引用（无先发事件后存引用的瞬时缺失）",
      completedStates.length === 2
        && completedStates.every((event) => event.outcome === "completed" && event.attempt === 1 && typeof event.dispatchId === "string" && event.dispatchId.length > 0)
        && syncLong !== undefined && syncLate !== undefined
        && syncLong.offset === 0 && syncLong.total === rawBytes && syncLong.hasMore === (syncLong.nextOffset < rawBytes)
        && syncLong.text.length > 0 && Buffer.byteLength(syncLong.text, "utf8") <= 1024 && RAW.startsWith(syncLong.text)
        && syncLate.offset === 0 && syncLate.total === rawLateBytes && syncLate.hasMore === (syncLate.nextOffset < rawLateBytes)
        && syncLate.text.length > 0 && Buffer.byteLength(syncLate.text, "utf8") <= 1024 && RAW_LATE.startsWith(syncLate.text),
      { completed: completedStates.map((event) => ({ taskId: event.taskId, attempt: event.attempt, dispatchId: event.dispatchId })), syncLong, syncLate });

    const beforeLateSettle: any = service.get(snapLate.taskId);
    const lateWrongAttemptSettle = await service.settleTask(snapLate.taskId, {
      state: "failed", outcome: "failed", reason: "late-wrong-attempt-settle",
      attempt: snapLate.attempt + 1, dispatchId: snapLate.dispatchId,
    });
    const lateWrongDispatchSettle = await service.settleTask(snapLate.taskId, {
      state: "failed", outcome: "failed", reason: "late-wrong-dispatch-settle",
      attempt: snapLate.attempt, dispatchId: "late-wrong-dispatch",
    });
    const lateDuplicateSettle = await service.settleTask(snapLate.taskId, {
      state: "failed", outcome: "failed", reason: "late-duplicate-settle",
    });
    const afterLateSettle: any = service.get(snapLate.taskId);
    const lateStillRead: any = await service.readResult(snapLate.taskId, 0, 1024);
    check("首次结算保持 first-wins：未匹配 attempt / dispatch 与已终态重复结算均返回 false，终态、绑定与私有引用不变",
      lateWrongAttemptSettle === false && lateWrongDispatchSettle === false && lateDuplicateSettle === false
        && afterLateSettle?.state === "completed" && afterLateSettle?.terminal === true && afterLateSettle?.outcome === "completed"
        && afterLateSettle?.attempt === beforeLateSettle.attempt && afterLateSettle?.dispatchId === beforeLateSettle.dispatchId
        && afterLateSettle?.stopReason === beforeLateSettle.stopReason
        && lateStillRead !== undefined && lateStillRead.total === rawLateBytes && lateStillRead.text === syncLate.text,
      { lateWrongAttemptSettle, lateWrongDispatchSettle, lateDuplicateSettle, beforeLateSettle, afterLateSettle, lateReadTotal: lateStillRead?.total });

    const escaped = (p: string) => p.replace(/\\/g, "\\\\");
    const pathNeedles = [escaped(tmpDir), escaped(saveLong.locator), escaped(saveLate.locator), "spill-"];
    const leaksPath = (value: any): boolean => {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      return pathNeedles.some((needle) => text.includes(needle))
        || text.includes(tmpDir)
        || text.includes(saveLong.locator)
        || text.includes(saveLate.locator);
    };

    group("二、owner 仅凭 jobId 经 delegate_control 读全；无权限读不到；status 不透路径");
    const ownerStatus: any = await control.execute({ action: "status", jobId: jobLongId }, { agent: ownerAgent, signal: undefined });
    check("owner status 返回任务元数据（jobId/taskId/completed），无 text/正文/locator/路径",
      ownerStatus?.ok === true
        && ownerStatus.action === "status"
        && ownerStatus.jobId === jobLongId
        && ownerStatus.taskId === snapLong.taskId
        && ownerStatus.state === "completed"
        && ownerStatus.authorizedAs === "owner"
        && !("text" in ownerStatus) && !("result" in ownerStatus)
        && !("locator" in ownerStatus) && !("path" in ownerStatus)
        && !JSON.stringify(ownerStatus).includes(MARK_MID)
        && !leaksPath(ownerStatus),
      ownerStatus);

    const readLong = await readAllByJob(control, ownerAgent, jobLongId, 1024);
    const lastLong: any = readLong.pages.length > 0 ? readLong.pages[readLong.pages.length - 1].page : undefined;
    check("owner 只凭 jobId 分页读回完整原文：拼接逐字符等于 RAW，UTF-8 字节数一致，三段标记齐全",
      readLong.ok === true
        && readLong.pages.length > 1
        && readLong.text === RAW
        && Buffer.byteLength(readLong.text, "utf8") === rawBytes
        && readLong.text.includes(MARK_HEAD) && readLong.text.includes(MARK_MID) && readLong.text.includes(MARK_TAIL),
      { ok: readLong.ok, pages: readLong.pages.length, gotChars: readLong.text.length, rawChars: RAW.length, bytes: Buffer.byteLength(readLong.text, "utf8"), rawBytes, error: readLong.error });
    const pagesMetaOk = readLong.pages.every(({ requestedOffset, page }: ReadPage) =>
      page?.ok === true
      && page.action === "result"
      && page.taskId === snapLong.taskId
      && page.jobId === jobLongId
      && page.callerSessionId === OWNER
      && page.authorizedAs === "owner"
      && page.offset === requestedOffset
      && page.total === rawBytes
      && !("locator" in page) && !("path" in page) && !("filePath" in page)
      && !leaksPath(page));
    const offsetsOk = readLong.pages.length > 1
      && readLong.pages[0].requestedOffset === 0
      && readLong.pages.every(({ requestedOffset, page }: ReadPage, index: number) =>
        index === readLong.pages.length - 1
          ? page.hasMore === false && page.nextOffset === rawBytes
          : page.hasMore === true && Number.isInteger(page.nextOffset) && page.nextOffset > requestedOffset && page.nextOffset < rawBytes)
      && lastLong?.ok === true;
    check("每页授权为 owner、按请求 offset 连续推进，仅返回文本与区间（无 locator/path 字段、不泄路径）",
      pagesMetaOk && offsetsOk, { pagesMetaOk, offsetsOk, pages: readLong.pages.map((p: ReadPage) => ({ req: p.requestedOffset, off: p.page?.offset, next: p.page?.nextOffset, more: p.page?.hasMore, len: p.page?.text?.length })) });

    const outsiderResult: any = await control.execute({ action: "result", jobId: jobLongId }, { agent: outsiderAgent, signal: undefined });
    check("非 owner（无真实 agents 关系）result → UNAUTHORIZED，无 text/原文/路径",
      outsiderResult?.ok === false
        && outsiderResult.action === "result"
        && outsiderResult.code === "UNAUTHORIZED"
        && outsiderResult.taskId === snapLong.taskId
        && !("text" in outsiderResult) && !("locator" in outsiderResult) && !("path" in outsiderResult)
        && !JSON.stringify(outsiderResult).includes(MARK_MID)
        && !leaksPath(outsiderResult),
      outsiderResult);
    const outsiderStatus: any = await control.execute({ action: "status", jobId: jobLongId }, { agent: outsiderAgent, signal: undefined });
    check("非 owner status → UNAUTHORIZED，元数据与错误均不透路径/正文",
      outsiderStatus?.ok === false
        && outsiderStatus.action === "status"
        && outsiderStatus.code === "UNAUTHORIZED"
        && !("text" in outsiderStatus)
        && !JSON.stringify(outsiderStatus).includes(MARK_MID)
        && !leaksPath(outsiderStatus),
      outsiderStatus);

    const badPath: any = await control.execute({ action: "result", jobId: jobLongId, path: saveLong.locator }, { agent: ownerAgent, signal: undefined });
    check("result 附带 path/locator 参数被 CONFLICT 拒绝，不回显路径、不返回正文",
      badPath?.ok === false
        && badPath.action === "result"
        && badPath.code === "CONFLICT"
        && !("text" in badPath) && !("locator" in badPath)
        && !leaksPath(badPath),
      badPath);

    group("三、终态后的迟到错误 attempt / cancel / release 不绑定或读取旧正文");
    const lateAttempt = snapLong.attempt + 1;
    const wrongBound = await service.bindAttempt(snapLong.taskId, {
      attempt: lateAttempt,
      dispatchId: "late-wrong-dispatch",
      childSessionId: "late-wrong-child",
    });
    const afterWrong: any = service.get(snapLong.taskId);
    check("迟到错误 attempt 只更新元数据，旧正文绑定立即失效（终态记录仍在）",
      wrongBound === true
        && afterWrong?.attempt === lateAttempt
        && afterWrong?.dispatchId === "late-wrong-dispatch"
        && afterWrong?.state === "completed"
        && afterWrong?.terminal === true,
      { wrongBound, afterWrong });
    const wrongDirect: any = await service.readResult(snapLong.taskId, 0, 256);
    const wrongControl: any = await control.execute({ action: "result", jobId: jobLongId }, { agent: ownerAgent, signal: undefined });
    check("错误 attempt 绑定后直接 readResult 与经 jobId 的 result 均拿不到旧正文，错误响应不透路径",
      wrongDirect === undefined
        && wrongControl?.ok === false
        && wrongControl.action === "result"
        && wrongControl.code === "NOT_FOUND"
        && !("text" in wrongControl) && !("locator" in wrongControl)
        && !JSON.stringify(wrongControl).includes(MARK_MID)
        && !leaksPath(wrongControl),
      { wrongDirect, wrongControl });

    const foreignCancel: any = await service.cancel({ taskId: snapLate.taskId, actorSessionId: OUTSIDER, reason: "late-foreign-cancel" });
    check("迟到越权 cancel → UNAUTHORIZED，不改变终态", foreignCancel?.ok === false && foreignCancel.code === "UNAUTHORIZED" && service.get(snapLate.taskId)?.state === "completed", foreignCancel);
    const lateCancel: any = await service.cancel({ taskId: snapLate.taskId, actorSessionId: OWNER, reason: "late-cancel-after-result" });
    check("已完成任务遇迟到 cancel → TERMINAL，不回滚已结算结果", lateCancel?.ok === false && lateCancel.code === "TERMINAL" && service.get(snapLate.taskId)?.terminal === true, lateCancel);
    const readLate = await readAllByJob(control, ownerAgent, jobLateId, 1024);
    check("迟到 cancel 后 owner 仍可凭 jobId 读全原文（cancel 未撤销正文资格）",
      readLate.ok === true && readLate.text === RAW_LATE && Buffer.byteLength(readLate.text, "utf8") === rawLateBytes,
      { ok: readLate.ok, pages: readLate.pages.length, error: readLate.error });

    const released: any = await service.releaseSession(OWNER, { reason: "session-closed-after-result" });
    check("releaseSession 对已终态任务不产生取消记录", Array.isArray(released) && released.length === 0, released);
    const directAfterRelease: any = await service.readResult(snapLate.taskId, 0, 256);
    const releasedByJob: any = await control.execute({ action: "result", jobId: jobLateId }, { agent: ownerAgent, signal: undefined });
    const releasedByTask: any = await control.execute({ action: "result", taskId: snapLate.taskId }, { agent: ownerAgent, signal: undefined });
    const noOldBody = (res: any): boolean =>
      res?.ok === false
      && res.action === "result"
      && res.code === "NOT_FOUND"
      && !("text" in res) && !("locator" in res) && !("path" in res)
      && !JSON.stringify(res).includes(MARK_MID)
      && !leaksPath(res);
    check("release 后直接 readResult / 按 jobId / 按 taskId 均拿不到旧正文，响应不泄路径",
      directAfterRelease === undefined && noOldBody(releasedByJob) && noOldBody(releasedByTask),
      { directAfterRelease, releasedByJob, releasedByTask });
    const statusAfterRelease: any = await control.execute({ action: "status", jobId: jobLateId }, { agent: ownerAgent, signal: undefined });
    check("release 后 status 仍只有元数据，不透路径/正文",
      statusAfterRelease?.ok === true
        && statusAfterRelease.action === "status"
        && statusAfterRelease.jobId === jobLateId
        && statusAfterRelease.taskId === snapLate.taskId
        && statusAfterRelease.state === "completed"
        && !("text" in statusAfterRelease) && !("locator" in statusAfterRelease) && !("path" in statusAfterRelease)
        && !JSON.stringify(statusAfterRelease).includes(MARK_MID)
        && !leaksPath(statusAfterRelease),
      statusAfterRelease);

    group("四、completed 事件回调内同步释放：撤销复核优先，不绑定私有引用");
    const revokeReg: any = createBackgroundTaskRegistry({ ctx } as any);
    const revokeDraft = revokeReg.prepareTask({
      origin: "delegate", ownerSessionId: "sess-bg-result-revoke", skill: "co-fixer", title: "revoke-in-terminal-event",
    });
    await revokeReg.bindJob(revokeDraft.taskId, "job-revoke");
    const revokeDispatch = "disp-revoke-in-event";
    await revokeReg.bindAttempt(revokeDraft.taskId, {
      attempt: 1, dispatchId: revokeDispatch, childSessionId: "child-revoke",
    });
    const revokeRaw = "[[REVOKE-IN-TERMINAL-EVENT-原文]]";
    const revokeRef = createInlineBackgroundResultRef(revokeRaw);
    if (!revokeRef) throw new Error("无法创建内联引用夹具");
    let releaseInEvent: Promise<any> | undefined;
    let readInEvent: Promise<any> | undefined;
    let releaseOwner = "";
    const offRevokeListener = revokeReg.on((event: any) => {
      if (event?.type !== "background/state" || event.state !== "completed") return;
      releaseOwner = event.ownerSessionId;
      // 监听者在 completed 当下同步释放 owner：引用已经写入，但撤销必须使其不可读且不保留绑定。
      releaseInEvent = revokeReg.releaseSession(releaseOwner, { reason: "revoke-during-terminal-event" });
      readInEvent = revokeReg.readResult(revokeDraft.taskId, 0, 256);
    });
    const revokeSettled = await revokeReg.settleTask(revokeDraft.taskId, {
      state: "completed", outcome: "completed", stopReason: "completed",
      fullResult: { taskId: revokeDraft.taskId, attempt: 1, dispatchId: revokeDispatch, ref: revokeRef },
    });
    offRevokeListener();
    if (releaseInEvent !== undefined) await releaseInEvent;
    const readInEventResult = readInEvent === undefined ? "missing" : await readInEvent;
    const readAfterRevoke = await revokeReg.readResult(revokeDraft.taskId, 0, 256);
    const revokeSnap: any = revokeReg.get(revokeDraft.taskId);
    check("completed 事件内同步释放后：readResult 取不到已撤销引用，终态仍保留 completed（释放/撤销复核未松动）",
      revokeSettled === true && releaseOwner === "sess-bg-result-revoke" && releaseInEvent !== undefined
        && readInEventResult === undefined && readAfterRevoke === undefined
        && revokeSnap?.terminal === true && revokeSnap?.state === "completed" && revokeSnap?.outcome === "completed",
      { revokeSettled, releaseOwner, readInEventResult, readAfterRevoke, revokeSnap });
    revokeReg.dispose();

    group("五、落盘失败：受管 job.done 如实提示不可读回，不泄路径、不产生私有引用");
    {
      const failAttempts: any[] = [];
      const secretPath = join(tmpDir, "secret-spill-failed-locator.txt");
      const failStore = {
        async saveText(request: any) {
          failAttempts.push(request);
          const error: any = new Error("ENOSPC: no space left on device, open '" + secretPath + "'");
          error.code = "ENOSPC";
          throw error;
        },
      };
      let failSpawn = 0;
      const failCtx: any = {
        logger: { info: () => {}, warn: () => {} },
        llm: { listProviders: () => [], models: () => [], listModels: async () => [] },
        get(name: string) {
          return name === "spillStore" ? failStore : undefined;
        },
        subagents: {
          async startActivation(spec: any) {
            if (!spec?.parent || !spec?.prompt) {
              throw new Error("startActivation spec 必须双写顶层 parent/prompt");
            }
            failSpawn++;
            return {
              childId: "bg-child-fail-" + failSpawn,
              messageId: "msg-bg-fail-" + failSpawn,
              result: Promise.resolve({ output: [{ type: "text", text: RAW }], stopReason: "completed" }),
              async dispose() {},
            };
          },
        },
      };
      const failJobs = createBackgroundJobsFixture();
      failJobs.attachToContext(failCtx);
      const failReg: any = createBackgroundTaskRegistry({ ctx: failCtx } as any);
      // 会话 id 刻意不含 "spill-" 等落盘命名片段，避免与路径泄露断言混淆。
      const failOwner = "sess-bg-result-diskfull-owner";
      const failOwnerAgent: any = {
        id: failOwner, ctx: {}, session: { header: { delegationDepth: 0, id: failOwner } },
      };
      failJobs.attachToAgent(failOwnerAgent);
      const failExec: any = {
        agent: failOwnerAgent,
        signal: new AbortController().signal,
        onBatchEvents: () => {},
        deferContext: () => {},
      };
      const failResultBudget = { enabled: true, batchTaskMaxChars: 480 };
      const failBatchTool: any = createDelegateBatchTool(
        failCtx, () => [], { backgroundTasks: failReg, resultBudget: failResultBudget }, () => ({ resultBudget: failResultBudget }),
      );
      const failControl: any = createDelegateControlTool(failCtx, { backgroundTasks: failReg });
      try {
        const failSubmitted = await failJobs.submit(failBatchTool, {
          tasks: [{
            id: "nospc",
            skill: "co-fixer",
            prompt: "输出超长结果 SPILL_FAIL_TASK，落盘失败时仍须裁剪并如实提示不可读回。",
          }],
        }, failExec);
        const failJobId = String(failSubmitted.jobs[0]?.jobId ?? "");
        const failOutcome: any = (await failJobs.settleAll(failSubmitted))[0];
        const failResult = String(failOutcome?.result ?? "");
        const failSnap: any = failReg.findByJobId(failJobId);
        const failDirectRead = failSnap ? await failReg.readResult(failSnap.taskId, 0, 256) : "no-snapshot";
        const failControlRead: any = await failControl.execute(
          { action: "result", jobId: failJobId, offset: 0, limit: 1024 },
          { agent: failOwnerAgent, signal: undefined },
        );
        const failStatus: any = await failControl.execute(
          { action: "status", jobId: failJobId },
          { agent: failOwnerAgent, signal: undefined },
        );
        const failLeakNeedles = [tmpDir, secretPath, "secret-spill-failed-locator", "spill-", "ENOSPC", "no space left", "locator", "全文 locator"];
        const failLeaks = (value: any): boolean => {
          const text = typeof value === "string" ? value : JSON.stringify(value);
          return failLeakNeedles.some((needle) => text.includes(needle));
        };
        check("落盘失败的真实 job.done：原样尝试落盘一次，仍裁剪并保留头尾原文；省略标记明确写「落盘失败 / 不可读回」，不承诺可按 jobId / nextOffset 读回",
          failOutcome?.status === "completed"
            && failAttempts.length === 1 && failAttempts[0]?.content === RAW
            && failAttempts[0]?.owner?.sessionId === failOwner
            && failResult.length > 0 && failResult.length < RAW.length
            && failResult.includes("已省略") && failResult.includes("落盘失败") && failResult.includes("不可读回")
            && failResult.includes(MARK_HEAD) && failResult.includes(MARK_TAIL) && !failResult.includes(MARK_MID)
            && !failResult.includes("jobId") && !failResult.includes("nextOffset")
            && !failResult.includes("由控制表托管") && !failResult.includes("全文已完整")
            && !failResult.includes("派子代理按该 locator") && !failLeaks(failResult),
          { status: failOutcome?.status, len: failResult.length, rawLen: RAW.length, attempts: failAttempts.length, result: failResult.slice(0, 520) });
        const failConditions = {
          snapCompleted: failSnap?.state === "completed" && failSnap?.outcome === "completed" && failSnap?.terminal === true,
          directReadUndefined: failDirectRead === undefined,
          controlNotFound: failControlRead?.ok !== true && failControlRead?.code === "NOT_FOUND",
          controlNoText: !("text" in failControlRead),
          controlNoLocator: !("locator" in failControlRead),
          controlNoPath: !("path" in failControlRead),
          controlNoLeak: !failLeaks(failControlRead),
          statusOk: failStatus?.ok === true && failStatus?.state === "completed",
          statusNoText: !("text" in failStatus),
          statusNoLocator: !("locator" in failStatus),
          statusNoPath: !("path" in failStatus),
          statusNoLeak: !failLeaks(failStatus),
        };
        check("落盘失败后登记表仍为 completed 但无私有引用：直接 readResult 取不到、delegate_control result 返回 NOT_FOUND，status 正常且响应均不泄路径 / 错误详情",
          Object.values(failConditions).every(Boolean),
          { failConditions, directReadType: String(failDirectRead), controlKeys: Object.keys(failControlRead ?? {}), statusKeys: Object.keys(failStatus ?? {}) });
      } finally {
        try { failReg.dispose(); } catch { /* 清理失败不掩盖用例结果 */ }
      }
    }
  } catch (error) {
    check("集成用例执行未抛异常", false, error instanceof Error ? (error.stack ?? error.message) : String(error));
  } finally {
    try { service?.dispose?.(); } catch { /* 清理失败不掩盖用例结果 */ }
    rmSync(tmpDir, { recursive: true, force: true });
  }

  await new Promise((resolve) => setTimeout(resolve, 20));
  check("全程无未处理拒绝（onFullResult / settle / 读链均有人消费）", unhandled.length === 0, unhandled.map(String).slice(0, 5));
  process.off("unhandledRejection", onUnhandled);
  console.log("\n" + pass + " passed, " + fail + " failed");
  if (fail > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
