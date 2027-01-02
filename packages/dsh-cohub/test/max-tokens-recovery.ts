// dsh-cohub/test/max-tokens-recovery.ts —— 输出上限截断（stopReason="max-tokens"）恢复门禁
//
// 覆盖：
//   ① 纯函数口径（src/stop-reason.ts）：isTruncatedStopReason 只认 "max-tokens"；
//      截断头部 / 失败尾部标注都带 truncated: true + stopReason "max-tokens" + 中文提示。
//   ② delegate_batch（真实 runBackgroundTask → 真实 budgetSubagentResult → 真实登记表 → delegate_control）：
//      子代理 stopReason="max-tokens" 不再按纯失败丢弃 ——
//      · partial 经同一预算出口（超长 spill 成受管 result，按回执 jobId 可 delegate_control result 分页读回原文）；
//      · job.done 仍是 completed，结果头部带截断标记（truncated: true / stopReason "max-tokens" / 中文提示）；
//      · 控制表终态 completed + stopReason="max-tokens" + reason 说明截断，delegate_control status 可查；
//      · completed 路径不变（无截断标记、stopReason 仍 "completed"）。
//   ③ delegate 单发（前台）：max-tokens 失败出口保留 partial 原文并**允许落盘**
//      （cause.partialBudget 带真实 locator，spillStore 收到完整 partial），error.message 带截断标注；
//      max-tokens 进入默认可重试集合（仅在用户开 maxRetries>0 时生效），且最多续跑 1 次、只落盘一次；
//      maxRetries=0（默认）不重试；显式 retryableReasons=["aborted"] 时不重试 max-tokens。
//
// 边界桩：jobs 用 helpers/background-batch.ts；子代理用 ctx.subagents.startActivation 桩；
// spillStore 用内存记录桩（不写盘、不触网络、不触用户配置）。
import { createDelegateBatchTool } from "../src/delegate_batch.ts";
import { createDelegateTool } from "../src/delegate.ts";
import { createDelegateControlTool } from "../src/delegate-control.ts";
import { createBackgroundTaskRegistry } from "../src/background-tasks.ts";
import {
  formatTruncatedFailureFooter,
  formatTruncatedResultHeader,
  isTruncatedStopReason,
} from "../src/stop-reason.ts";
import { createBackgroundJobsFixture } from "./helpers/background-batch.ts";
import { stripDeliverableReceipts } from "./helpers/deliverable.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 收集无主拒绝：截断路径的 spill / settle / 读链同样不得留无主拒绝 */
const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => { unhandled.push(reason); });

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

/** 只走公开 delegate_control result，从 offset=0 按 nextOffset 读到 hasMore=false。 */
async function readAllByJob(
  control: any,
  agent: any,
  jobId: string,
  limit: number,
): Promise<{ ok: boolean; text: string; pages: number }> {
  let offset = 0;
  let text = "";
  let pages = 0;
  for (let i = 0; i < 256; i++) {
    const page: any = await control.execute({ action: "result", jobId, offset, limit }, { agent, signal: undefined });
    pages += 1;
    if (page?.ok !== true) return { ok: false, text, pages };
    text += String(page.text ?? "");
    if (page.hasMore !== true) return { ok: true, text, pages };
    const next = Number(page.nextOffset);
    if (!Number.isInteger(next) || next <= offset) return { ok: false, text, pages };
    offset = next;
  }
  return { ok: false, text, pages };
}

async function main(): Promise<void> {
  const tmpDir = mkdtempSync(join(tmpdir(), "cohub-max-tokens-"));
  try {
  // ── 一、纯函数口径 ────────────────────────────────────────────────────────────
  group("一、纯函数口径：isTruncatedStopReason / 截断标记文案");
  check("isTruncatedStopReason 只认 max-tokens",
    isTruncatedStopReason("max-tokens") === true
    && isTruncatedStopReason("completed") === false
    && isTruncatedStopReason("aborted") === false
    && isTruncatedStopReason("error") === false
    && isTruncatedStopReason(undefined) === false
    && isTruncatedStopReason("MAX-TOKENS") === false);
  const header = formatTruncatedResultHeader();
  check("结果头部标记含 truncated: true + stopReason max-tokens + 中文提示（可 resume 继续或拆分任务重试）",
    header.includes("truncated: true")
    && header.includes('stopReason: "max-tokens"')
    && header.includes("子代理输出达到上限被截断")
    && header.includes("以下为已产出部分")
    && header.includes("resume 继续")
    && header.includes("拆分任务重试")
    && header.endsWith("\n\n"));
  const footer = formatTruncatedFailureFooter();
  check("失败尾部标注含 stopReason max-tokens + 中文提示（上方为已产出部分）",
    footer.includes('stopReason: "max-tokens"')
    && footer.includes("子代理输出达到上限被截断")
    && footer.includes("上方为已产出部分")
    && footer.includes("resume 继续"));

  // ── 二、delegate_batch：max-tokens 走 completed-with-truncation ─────────────────
  group("二、delegate_batch：max-tokens 保留 partial、标记截断并 spill 受管 result");
  const OWNER = "sess-max-tokens-owner";
  const PARTIAL_HEAD = "[[HEAD-截断前头段-🚀]]";
  const PARTIAL_MID = "[[MID-中段应被预算省略]]";
  const PARTIAL_TAIL = "[[TAIL-截断尾段-𠀀]]";
  const LONG_PARTIAL = PARTIAL_HEAD
    + "\n截断前已产出的正文与 emoji 🚀，段落一。\n"
    + "前段长文本😀👨‍👩‍👧‍👦".repeat(40)
    + "\n" + PARTIAL_MID + "\n"
    + "后段长文本😀👨‍👩‍👧‍👦".repeat(80)
    + PARTIAL_TAIL;
  const DONE_TEXT = "正常完成结果-OK";
  const spills: Array<{ request: any; locator: string; content: string }> = [];
  const spillStore = {
    async saveText(request: any) {
      const content = String(request?.content ?? "");
      const locator = join(tmpDir, "spill-" + (spills.length + 1) + ".txt");
      writeFileSync(locator, content, "utf8");
      spills.push({ request, locator, content });
      return { locator, bytes: Buffer.byteLength(content, "utf8") };
    },
  };
  let batchSpawns = 0;
  const batchCtx: any = {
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
        batchSpawns += 1;
        const promptText = JSON.stringify(spec.prompt);
        const outcome = promptText.includes("TRUNC_PROMPT")
          ? { output: [{ type: "text", text: LONG_PARTIAL }], stopReason: "max-tokens" }
          : { output: [{ type: "text", text: DONE_TEXT }], stopReason: "completed" };
        return {
          childId: "mt-child-" + batchSpawns,
          messageId: "mt-msg-" + batchSpawns,
          result: Promise.resolve(outcome),
          async dispose() {},
        };
      },
    },
  };
  const jobs = createBackgroundJobsFixture();
  jobs.attachToContext(batchCtx);
  const service: any = createBackgroundTaskRegistry({ ctx: batchCtx } as any);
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
  try {
    // batchTaskMaxChars=480: 强制长 partial 走 spill（受管 result）；短结果不落盘。
    const resultBudget = { enabled: true, batchTaskMaxChars: 480 };
    const batchTool: any = createDelegateBatchTool(
      batchCtx,
      () => [],
      { backgroundTasks: service, resultBudget },
      () => ({ resultBudget }),
    );
    const control: any = createDelegateControlTool(batchCtx, { backgroundTasks: service });

    const submitted = await jobs.submit(batchTool, {
      tasks: [
        { id: "trunc", skill: "co-fixer", prompt: "输出超长结果 TRUNC_PROMPT，验证输出上限截断恢复。" },
        { id: "done", skill: "co-fixer", prompt: "普通任务 DONE_PROMPT。" },
      ],
    }, exec);
    check("前置：两项任务各注册 1 个独立 job（提交回执含 jobId）",
      submitted.jobs.length === 2
      && submitted.jobs.every((job) => typeof job.jobId === "string" && job.jobId.length > 0)
      && submitted.results.length === 2
      && submitted.results.every((r: any) => r.status === "submitted"));
    const jobTruncId = String(submitted.jobs[0]?.jobId ?? "");
    const jobDoneId = String(submitted.jobs[1]?.jobId ?? "");

    const outcomes = await jobs.settleAll(submitted);
    const outTrunc: any = outcomes[0];
    const outDone: any = outcomes[1];
    const resultTrunc = String(outTrunc?.result ?? "");
    const resultDone = String(outDone?.result ?? "");

    check("max-tokens 不再落失败：job 仍结算 completed 且结果非空（partial 保留）",
      outTrunc?.status === "completed" && resultTrunc.length > 0,
      { status: outTrunc?.status, detail: outTrunc?.detail, resultLen: resultTrunc.length });
    check("回执开头即截断标记：truncated: true + stopReason max-tokens + 中文提示",
      resultTrunc.startsWith("[输出上限截断")
      && resultTrunc.includes("truncated: true")
      && resultTrunc.includes('stopReason: "max-tokens"')
      && resultTrunc.includes("子代理输出达到上限被截断")
      && resultTrunc.includes("以下为已产出部分")
      && resultTrunc.includes("可 resume 继续或拆分任务重试"),
      resultTrunc.slice(0, 260));
    check("长 partial 经预算 spill：结果保留头尾原文、中段被省略，且受管文案指向 delegate_control result / nextOffset",
      resultTrunc.includes(PARTIAL_HEAD) && resultTrunc.includes(PARTIAL_TAIL)
      && !resultTrunc.includes(PARTIAL_MID)
      && resultTrunc.includes("已省略")
      && resultTrunc.includes("delegate_control")
      && resultTrunc.includes("jobId")
      && resultTrunc.includes("nextOffset")
      && !resultTrunc.includes("不可读回"),
      resultTrunc.slice(-460));
    check("spillStore 收到完整 partial 原文（toolName=delegate_batch、owner=任务 owner 会话）",
      spills.length === 1
      && spills[0]?.content === LONG_PARTIAL
      && spills[0]?.request?.owner?.sessionId === OWNER
      && spills[0]?.request?.source?.kind === "tool"
      && spills[0]?.request?.source?.toolName === "delegate_batch",
      spills.map((s) => ({ owner: s.request?.owner?.sessionId, source: s.request?.source, len: s.content.length })));

    const snapTrunc: any = service.findByJobId(jobTruncId);
    const snapDone: any = service.findByJobId(jobDoneId);
    check("控制表终态：state/outcome=completed、stopReason=max-tokens、reason 说明截断（父代理可查）",
      snapTrunc?.state === "completed" && snapTrunc?.outcome === "completed"
      && snapTrunc?.stopReason === "max-tokens"
      && String(snapTrunc?.reason ?? "").includes("截断"),
      snakeGuard(snapTrunc));
    const statusTrunc: any = await control.execute({ action: "status", jobId: jobTruncId }, { agent: ownerAgent, signal: undefined });
    check("delegate_control status 透传 max-tokens（state=completed、stopReason=max-tokens）",
      statusTrunc?.ok === true && statusTrunc?.state === "completed" && statusTrunc?.stopReason === "max-tokens",
      statusTrunc);

    const readBack = await readAllByJob(control, ownerAgent, jobTruncId, 4096);
    check("凭回执 jobId 经 delegate_control result 分页读回完整 partial（逐字符一致）",
      readBack.ok === true && readBack.text === LONG_PARTIAL && readBack.pages >= 1,
      { ok: readBack.ok, pages: readBack.pages, len: readBack.text.length, expect: LONG_PARTIAL.length });

    const resultDoneCore = stripDeliverableReceipts(resultDone);
    check("completed 路径不变：结果无截断标记、正文逐字一致",
      outDone?.status === "completed" && resultDoneCore === DONE_TEXT
      && !resultDoneCore.includes("truncated: true") && !resultDoneCore.includes("max-tokens"),
      { status: outDone?.status, result: resultDone.slice(0, 200) });
    check("completed 路径控制表不变：stopReason=completed、无截断 reason",
      snapDone?.state === "completed" && snapDone?.stopReason === "completed" && snapDone?.reason === undefined,
      snakeGuard(snapDone));
    const statusDone: any = await control.execute({ action: "status", jobId: jobDoneId }, { agent: ownerAgent, signal: undefined });
    check("delegate_control status：completed 任务 stopReason=completed",
      statusDone?.ok === true && statusDone?.stopReason === "completed", statusDone);
  } catch (error) {
    check("delegate_batch 截断用例执行未抛异常", false, error instanceof Error ? (error.stack ?? error.message) : String(error));
  } finally {
    try { service?.dispose?.(); } catch { /* 清理失败不掩盖用例结果 */ }
  }

  // ── 三、delegate 单发：max-tokens 失败出口 partial 落盘 + 截断标注 + 限次重试 ─────
  group("三、delegate 单发：max-tokens 失败出口 partial 落盘、截断标注与限次重试");
  const SINGLE_PARTIAL = "P1-" + "partial-长文本-".repeat(60) + "-END";
  const singleSpills: Array<{ request: any; locator: string; content: string }> = [];
  let singleSpawns = 0;
  const singlePrompts: string[] = [];
  const singleCtx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], models: () => [], listModels: async () => [] },
    get(name: string) {
      if (name !== "spillStore") return undefined;
      return {
        async saveText(request: any) {
          const content = String(request?.content ?? "");
          const locator = "/tmp/cohub-single-partial-" + (singleSpills.length + 1) + ".txt";
          singleSpills.push({ request, locator, content });
          return { locator, bytes: Buffer.byteLength(content, "utf8") };
        },
      };
    },
    subagents: {
      async startActivation(spec: any) {
        singleSpawns += 1;
        singlePrompts.push(JSON.stringify(spec?.prompt ?? ""));
        return {
          childId: "s-child-" + singleSpawns,
          messageId: "s-msg-" + singleSpawns,
          result: Promise.resolve({ output: [{ type: "text", text: SINGLE_PARTIAL }], stopReason: "max-tokens" }),
          async dispose() {},
        };
      },
    },
  };
  const singleExec: any = {
    agent: { id: "sess-single", session: { header: { delegationDepth: 0, id: "sess-single" } } },
    signal: new AbortController().signal,
  };

  // 3a：默认 maxRetries=0 → 不重试；partial 落盘，cause 带 locator，error.message 带截断标注。
  {
    const tool = createDelegateTool(singleCtx, () => [], {
      delegateEnvContract: { enabled: false },
      delegateRetry: { maxRetries: 0, retryDelayMs: 1 },
      resultBudget: { partialMaxChars: 200 },
    });
    let err: any = null;
    try {
      await tool.execute({ skill: "co-fixer", prompt: "任务", background: false }, singleExec);
    } catch (e) { err = e; }
    check("max-tokens 失败出口抛错且 stopReason=max-tokens（不伪装成功）",
      err !== null && err?.cause?.stopReason === "max-tokens", { stopReason: err?.cause?.stopReason });
    check("默认 maxRetries=0 不重试（spawn=1）", singleSpawns === 1);
    check("partial 不再丢弃：cause.partial 含原文片段（≤500）",
      typeof err?.cause?.partial === "string"
      && err.cause.partial.includes("P1-") && err.cause.partial.length <= 500);
    check("partial 落盘：spillStore 收到完整 partial（toolName=delegate、owner=会话）+ cause.partialBudget 带 locator 与读回指引",
      singleSpills.length === 1
      && singleSpills[0]?.content === SINGLE_PARTIAL
      && singleSpills[0]?.request?.owner?.sessionId === "sess-single"
      && singleSpills[0]?.request?.source?.toolName === "delegate"
      && String(err?.cause?.partialBudget ?? "").includes(singleSpills[0]!.locator)
      && String(err?.cause?.partialBudget ?? "").includes("全文 locator")
      && !String(err?.cause?.partialBudget ?? "").includes("未落盘（失败路径不写盘）"),
      { spills: singleSpills.length, partialBudget: String(err?.cause?.partialBudget ?? "").slice(-300) });
    check("error.message 带截断标注（stopReason=max-tokens + 上方为已产出部分）",
      String(err?.message ?? "").includes('stopReason: "max-tokens"')
      && String(err?.message ?? "").includes("子代理输出达到上限被截断")
      && String(err?.message ?? "").includes("上方为已产出部分"),
      String(err?.message ?? "").slice(-260));
  }

  // 3b：maxRetries>0 时 max-tokens 默认进入可重试集合，但最多续跑 1 次（重试中间态不落盘，只落盘一次）。
  {
    singleSpawns = 0;
    singlePrompts.length = 0;
    singleSpills.length = 0;
    const tool = createDelegateTool(singleCtx, () => [], {
      delegateEnvContract: { enabled: false },
      delegateRetry: { maxRetries: 3, retryDelayMs: 1 },
      resultBudget: { partialMaxChars: 200 },
    });
    let err: any = null;
    try {
      await tool.execute({ skill: "co-fixer", prompt: "任务", background: false }, singleExec);
    } catch (e) { err = e; }
    check("未显式配置 retryableReasons 时 max-tokens 可重试，且续跑上限 1 次（maxRetries=3 → spawn=2）",
      singleSpawns === 2 && err?.cause?.retries === 1,
      { spawns: singleSpawns, retries: err?.cause?.retries });
    check("重试 prompt 带 [重试 #1] + 原因 max-tokens（可从断点继续）",
      String(singlePrompts[1] ?? "").includes("[重试 #1]")
      && String(singlePrompts[1] ?? "").includes("max-tokens"),
      String(singlePrompts[1] ?? "").slice(-320));
    check("重试中间态不落盘：最终失败出口只落盘 1 次完整 partial",
      singleSpills.length === 1 && singleSpills[0]?.content === SINGLE_PARTIAL,
      { spills: singleSpills.length });
    check("最终仍按失败出口抛错（stopReason=max-tokens、retries=1）",
      err !== null && err?.cause?.stopReason === "max-tokens" && err?.cause?.retries === 1);
  }

  // 3c：显式把 retryableReasons 收窄成 ["aborted"] → max-tokens 不再重试（配置语义保持）。
  {
    singleSpawns = 0;
    singlePrompts.length = 0;
    singleSpills.length = 0;
    const tool = createDelegateTool(singleCtx, () => [], {
      delegateEnvContract: { enabled: false },
      delegateRetry: { maxRetries: 3, retryDelayMs: 1, retryableReasons: ["aborted"] },
      resultBudget: { partialMaxChars: 200 },
    });
    let err: any = null;
    try {
      await tool.execute({ skill: "co-fixer", prompt: "任务", background: false }, singleExec);
    } catch (e) { err = e; }
    check("显式 retryableReasons=[\"aborted\"] 时 max-tokens 不重试（spawn=1、retries=0）",
      singleSpawns === 1 && err?.cause?.retries === 0,
      { spawns: singleSpawns, retries: err?.cause?.retries });
  }

  await new Promise((resolve) => setTimeout(resolve, 20));
  check("全程无未处理拒绝（截断路径 spill / settle / 读链均有人消费）", unhandled.length === 0, unhandled.map(String).slice(0, 5));
  console.log("\n总计：" + (pass + fail) + " 条断言，PASS " + pass + "，FAIL " + fail);
  process.exitCode = fail ? 1 : 0;
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 清理失败不掩盖用例结果 */ }
  }
}

/** 断言失败时只回显控制表快照的关键字段（避免整份 attempts 刷屏）。 */
function snakeGuard(snapshot: any): unknown {
  if (snapshot === undefined) return undefined;
  return {
    taskId: snapshot.taskId,
    state: snapshot.state,
    terminalState: snapshot.terminalState,
    outcome: snapshot.outcome,
    stopReason: snapshot.stopReason,
    reason: snapshot.reason,
  };
}

await main();
