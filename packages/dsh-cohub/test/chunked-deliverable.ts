// test/chunked-deliverable.ts —— 子代理长输出分片落盘（分片协议 + 运行时收尾保留正文）门禁
//
// 覆盖：
//   ① 分片协议纯函数（src/deliverable.ts）：
//      · 分片文件名 <消毒 taskId>#<attempt>.part-NN.md（两位以上编号、消毒、不越界）；
//      · collectDeliverableParts：part-01/02/03 按数字序拼接（分隔符 "\n\n"）、多位数排序
//        （09 在 10 前、100 在最后）、忽略无关文件 / 其它 taskId / 其它 attempt / 非 .md / 非法编号；
//      · 同号 part-01 与 part-1 只取其一；无分片 / 目录不存在 → exists:false 不抛错；
//      · 降级目录（DSH_HOME 夹具）同样可收集；writeDeliverable keepIfExists 不覆盖已有文件（缺省仍覆盖）。
//   ② 提示词注入：单发 delegate 与 delegate_batch 收到的 prompt（真实工具 → 真实 buildDelegatePrompt）
//      都含「固定交付文件与分段写入协议」、交付文件绝对路径（.cohub/deliverables/<taskId>#1.md）、
//      分片前缀 #1.part-01.md、>3000 字符阈值、每片 ≤2000 字符、≤10 行摘要要求。
//   ③ 成功结算有分片：交付文件正文 = 分片拼接文本（不被最终回复 rawText 摘要覆盖），头部
//      stopReason=completed / truncated=false；无分片时交付文件正文仍 = rawText（既有行为）。
//      （delegate_batch 成功出口 与 delegate 单发成功出口 都验证。）
//   ④ max-tokens 路径：已有分片优先写入交付文件（partial 分片保留），头部 stopReason=max-tokens /
//      truncated=true；错误消息 / 回执的既有截断标记与原文回传保持不变。
//   ⑤ 静态接线守卫：delegate / delegate_batch 都调用 collectDeliverableParts 与
//      buildDeliverableChunkProtocol，兜底出口带 keepIfExists: true。
//
// 边界桩：jobs 用 helpers/background-batch.ts；子代理用 ctx.subagents.startActivation 桩；
// 工作区用临时目录（exec.agent.session.header.cwd），DSH_HOME 指向临时目录避免污染真实主目录。
// 用法：node --no-warnings test/chunked-deliverable.ts
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDelegateTool } from "../src/delegate.ts";
import { createDelegateBatchTool } from "../src/delegate_batch.ts";
import { createBackgroundTaskRegistry } from "../src/background-tasks.ts";
import {
  DELIVERABLE_PART_SEPARATOR,
  buildDeliverableChunkProtocol,
  collectDeliverableParts,
  deliverableFileName,
  deliverablePartFileName,
  deliverablePartPrefix,
  deliverablePathFor,
  writeDeliverable,
} from "../src/deliverable.ts";
import { createBackgroundJobsFixture } from "./helpers/background-batch.ts";
import { stripDeliverableReceipts } from "./helpers/deliverable.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: unknown): void {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) {
    pass++;
    return;
  }
  fail++;
  if (detail !== undefined) {
    const text = typeof detail === "string" ? detail : JSON.stringify(detail);
    console.log("    detail: " + String(text).slice(0, 1400));
  }
}
function group(title: string): void {
  console.log("===== " + title + " =====");
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cohub-chunked-"));
const prevDshHome = process.env.DSH_HOME;
process.env.DSH_HOME = path.join(tmpRoot, "dsh-home");

function makeWs(name: string): string {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 取 prompt 文本块（带任务分隔符的那块，与宿主 startActivation 的块切分一致） */
function promptFromSpec(spec: any): string {
  const blocks: any[] = Array.isArray(spec?.prompt) ? spec.prompt : [];
  const texts = blocks.map((b) => String(b?.text ?? ""));
  return texts.find((t) => t.includes("\n\n--- 你的具体任务 ---\n\n")) ?? texts.join("\n");
}

/** 从提示词协议段取交付文件绝对路径 */
function deliverablePathFromPrompt(prompt: string): string {
  const matched = /固定交付文件（本次任务，运行时写出完整正文）：([^\r\n]+)/.exec(prompt);
  if (matched === null) throw new Error("prompt 缺少交付文件路径：" + prompt.slice(-400));
  return matched[1]!.trim();
}

/** 模拟子代理按协议分片写：从 prompt 的交付文件路径推导同目录 part-NN.md 并写入 */
function writePartsForPrompt(prompt: string, contents: string[]): string[] {
  const main = deliverablePathFromPrompt(prompt);
  const base = main.replace(/\.md$/, "");
  fs.mkdirSync(path.dirname(main), { recursive: true });
  return contents.map((content, index) => {
    const partPath = base + ".part-" + String(index + 1).padStart(2, "0") + ".md";
    fs.writeFileSync(partPath, content, "utf8");
    return partPath;
  });
}

/** 读交付文件：拆头部（HTML 注释块）与正文（头部后 "\n\n" 之后逐字保留） */
function readDeliverableFile(file: string): { head: string; body: string } {
  const text = fs.readFileSync(file, "utf8");
  const end = text.indexOf("-->\n\n");
  if (end < 0) throw new Error("交付文件缺少头部：" + file + "：" + text.slice(0, 120));
  return { head: text.slice(0, end + 3), body: text.slice(end + 5) };
}

/** 从回执 / 错误消息的「交付文件: <path>（N bytes…」行取交付文件路径 */
function deliverablePathFromReceipt(text: string): string {
  const matched = /交付文件(?:写入失败)?: (.+?)（\d+ bytes/.exec(text);
  if (matched === null) throw new Error("回执缺少交付文件行：" + text.slice(0, 400));
  return matched[1]!;
}

async function main(): Promise<void> {
  // ── 一、分片协议纯函数 ───────────────────────────────────────────────────────
  group("一、分片协议纯函数：命名 / 收集 / 排序 / 忽略无关 / 覆盖保护");
  {
    check("分片文件名：两位以上编号 + 消毒 + attempt",
      deliverablePartFileName("task-1", 1, 1) === "task-1#1.part-01.md"
      && deliverablePartFileName("task-1", 2, 10) === "task-1#2.part-10.md"
      && deliverablePartFileName("task-1", 1, 100) === "task-1#1.part-100.md"
      && deliverablePartFileName("../etc/passwd", 1, 3) === "_etc_passwd#1.part-03.md"
      && deliverablePartPrefix("task-1", 1) === "task-1#1.part-"
      && deliverablePartPrefix("task-1", 1).includes("#") && deliverablePartPrefix("task-1", 1).includes("part-"));
    check("DELIVERABLE_PART_SEPARATOR 为 \"\\n\\n\"（拼接分隔符定义清楚）", DELIVERABLE_PART_SEPARATOR === "\n\n");

    const ws = makeWs("ws-pure");
    const dir = path.dirname(deliverablePathFor(ws, "task-1", 1).path);
    fs.mkdirSync(dir, { recursive: true });
    const write = (name: string, text: string): void => { fs.writeFileSync(path.join(dir, name), text, "utf8"); };
    write("task-1#1.part-01.md", "A节一");
    write("task-1#1.part-02.md", "B节二");
    write("task-1#1.part-03.md", "C节三");
    // 无关文件：其它 taskId / 其它 attempt / 主交付文件 / 非 .md / 非法编号 / 缺 part 前缀
    write("other#1.part-01.md", "OTHER");
    write("task-1#2.part-01.md", "OTHER-ATTEMPT");
    write("task-1#1.md", "MAIN");
    write("task-1#1.part-01.txt", "TXT");
    write("task-1#1.part-abc.md", "ABC");
    write("task-1#1.part-00.md", "ZERO");
    write("task-1#1part-01.md", "NOPART");
    const collected = collectDeliverableParts(ws, "task-1", 1);
    check("part-01/02/03 按序号拼接（分隔符 \\n\\n），存在性正确，目录 = 交付文件同目录",
      collected.exists === true && collected.parts.length === 3
      && collected.parts.map((p) => p.index).join(",") === "1,2,3"
      && collected.text === "A节一\n\nB节二\n\nC节三"
      && collected.directory === dir,
      { parts: collected.parts.map((p) => p.name), text: collected.text, dir: collected.directory });
    check("忽略无关文件（其它 taskId / 其它 attempt / 主文件 / 非 md / 非法编号 / 缺前缀）",
      collected.text === "A节一\n\nB节二\n\nC节三"
      && !collected.text.includes("OTHER") && !collected.text.includes("OTHER-ATTEMPT")
      && !collected.text.includes("MAIN") && !collected.text.includes("TXT")
      && !collected.text.includes("ABC") && !collected.text.includes("ZERO")
      && !collected.text.includes("NOPART"));

    // 多位数编号按数字排序（而不是按字符串字典序）
    const dirMulti = path.dirname(deliverablePathFor(ws, "multi", 1).path);
    fs.mkdirSync(dirMulti, { recursive: true });
    const writeMulti = (name: string, text: string): void => { fs.writeFileSync(path.join(dirMulti, name), text, "utf8"); };
    writeMulti("multi#1.part-02.md", "two");
    writeMulti("multi#1.part-10.md", "ten");
    writeMulti("multi#1.part-09.md", "nine");
    writeMulti("multi#1.part-100.md", "hundred");
    const multi = collectDeliverableParts(ws, "multi", 1);
    check("多位数编号按数字排序：02 → 09 → 10 → 100（part-10 在 part-09 之后、part-100 最后）",
      multi.parts.map((p) => p.index).join(",") === "2,9,10,100"
      && multi.text === "two\n\nnine\n\nten\n\nhundred",
      { indexes: multi.parts.map((p) => p.index), text: multi.text });

    // 同号 part-01 与 part-1 并存：按文件名稳定只取其一
    writeMulti("multi#1.part-01.md", "one");
    writeMulti("multi#1.part-1.md", "NO-DUP");
    const dup = collectDeliverableParts(ws, "multi", 1);
    check("同号分片（part-01 与 part-1）只取其一（part-01），不重复拼接、不把 part-1 当第 1 片",
      dup.parts.filter((p) => p.index === 1).length === 1
      && dup.parts.some((p) => p.name === "multi#1.part-01.md")
      && dup.text.startsWith("one") && !dup.text.includes("NO-DUP"),
      { names: dup.parts.map((p) => p.name), text: dup.text });

    const none = collectDeliverableParts(ws, "no-such-task", 1);
    check("无分片 → exists:false / parts 空 / text 空串（不抛错）",
      none.exists === false && none.parts.length === 0 && none.text === "");
    const missingDir = collectDeliverableParts(makeWs("ws-empty-no-cohub"), "x", 1);
    check("目录不存在 → exists:false（fail-soft，不抛错）",
      missingDir.exists === false && missingDir.parts.length === 0 && missingDir.text === "");

    // 消毒 taskId 后仍可收集（"../etc/passwd" → "_etc_passwd"）
    const dirSafe = path.dirname(deliverablePathFor(ws, "../etc/passwd", 1).path);
    fs.mkdirSync(dirSafe, { recursive: true });
    fs.writeFileSync(path.join(dirSafe, "_etc_passwd#1.part-01.md"), "SAFE-PART", "utf8");
    const safeCollected = collectDeliverableParts(ws, "../etc/passwd", 1);
    check("消毒 taskId 的分片可收集（../etc/passwd → _etc_passwd#1.part-01.md）且不越界",
      safeCollected.exists === true && safeCollected.text === "SAFE-PART"
      && safeCollected.parts[0]?.path === path.join(ws, ".cohub", "deliverables", "_etc_passwd#1.part-01.md"));

    // 降级目录（无 workspace → DSH_HOME/cohub/deliverables）
    const degradedDir = path.dirname(deliverablePathFor(undefined, "deg-task", 2).path);
    check("降级路径目录 = DSH_HOME/cohub/deliverables（测试夹具隔离）",
      degradedDir === path.join(tmpRoot, "dsh-home", "cohub", "deliverables"), degradedDir);
    fs.mkdirSync(degradedDir, { recursive: true });
    fs.writeFileSync(path.join(degradedDir, "deg-task#2.part-01.md"), "DEG-1", "utf8");
    fs.writeFileSync(path.join(degradedDir, "deg-task#2.part-02.md"), "DEG-2", "utf8");
    const degraded = collectDeliverableParts(undefined, "deg-task", 2);
    check("无 workspace 时收集降级目录的分片（attempt=2 用 #2 前缀）",
      degraded.exists === true && degraded.text === "DEG-1\n\nDEG-2"
      && degraded.directory === degradedDir);

    // writeDeliverable keepIfExists：不覆盖已有文件；缺省仍覆盖（既有行为）
    const keepWs = makeWs("ws-keep");
    const mainPath = deliverablePathFor(keepWs, "keep-1", 1).path;
    fs.mkdirSync(path.dirname(mainPath), { recursive: true });
    fs.writeFileSync(mainPath, "EXISTING-FULL-BODY", "utf8");
    const kept = writeDeliverable({ workspace: keepWs, taskId: "keep-1", attempt: 1, content: "CLIPPED", keepIfExists: true });
    check("writeDeliverable keepIfExists：已有交付文件不被覆盖，返回 exists:true + 既有字节数",
      kept.exists === true && kept.bytes === Buffer.byteLength("EXISTING-FULL-BODY", "utf8")
      && fs.readFileSync(mainPath, "utf8") === "EXISTING-FULL-BODY",
      { kept, content: fs.readFileSync(mainPath, "utf8") });
    const overwritten = writeDeliverable({ workspace: keepWs, taskId: "keep-1", attempt: 1, content: "NEW-BODY" });
    check("writeDeliverable 缺省行为不变：同 taskId+attempt 覆盖写（新正文落盘）",
      overwritten.exists === true && readDeliverableFile(mainPath).body === "NEW-BODY"
      && deliverableFileName("keep-1", 1) === "keep-1#1.md");

    const protocol = buildDeliverableChunkProtocol({ workspace: ws, taskId: "task-1", attempt: 1 });
    check("协议文本：含交付路径 / 分片前缀 / >3000 字符 / 每片 ≤2000 字符 / ≤10 行摘要 / 先列目录",
      protocol.includes("--- 固定交付文件与分段写入协议 ---")
      && protocol.includes(deliverablePathFor(ws, "task-1", 1).path)
      && protocol.includes("task-1#1.part-01.md") && protocol.includes("task-1#1.part-02.md")
      && protocol.includes(">3000 字符") && protocol.includes("≤ 2000 字符")
      && protocol.includes("≤10 行摘要") && protocol.includes("先列目录"),
      protocol.slice(0, 400));
  }

  // ── 二、提示词注入（单发 / 批量）──────────────────────────────────────────────
  group("二、提示词注入：单发 delegate 与 delegate_batch 都收到交付路径与分段写入协议");
  const wsSingle = makeWs("ws-single");
  const wsBatch = makeWs("ws-batch");
  const singlePrompts: string[] = [];
  const batchPrompts: string[] = [];
  const singleSummary = "单发摘要：已完成（详见交付文件）";
  const batchSummary = "批量摘要：已完成（详见交付文件）";

  const singleCtx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], models: () => [], listModels: async () => [] },
    subagents: {
      async startActivation(spec: any) {
        const prompt = promptFromSpec(spec);
        singlePrompts.push(prompt);
        return {
          childId: "chunk-single-" + singlePrompts.length,
          messageId: "chunk-single-msg-" + singlePrompts.length,
          result: Promise.resolve({ output: [{ type: "text", text: singleSummary }], stopReason: "completed" }),
          async dispose() {},
        };
      },
    },
  };
  const singleExec: any = {
    agent: {
      id: "chunk-parent",
      session: { header: { delegationDepth: 0, id: "chunk-parent", cwd: wsSingle } },
    },
    signal: new AbortController().signal,
  };
  const singleTool: any = createDelegateTool(singleCtx, () => [], {
    delegateEnvContract: { enabled: false },
    delegateRetry: { maxRetries: 0, retryDelayMs: 1 },
  });
  const singleOut = String(await singleTool.execute({ skill: "co-fixer", prompt: "单发任务正文 CHUNK_SINGLE", background: false }, singleExec));
  const singlePrompt = singlePrompts[0] ?? "";
  const singlePromptPath = (() => {
    try { return deliverablePathFromPrompt(singlePrompt); } catch { return ""; }
  })();
  const singlePromptFile = path.basename(singlePromptPath);
  const singlePromptTaskId = singlePromptFile.replace(/#1\.md$/, "");
  check("单发提示词含「固定交付文件与分段写入协议」段（位于任务书之后）",
    singlePrompt.includes("--- 固定交付文件与分段写入协议 ---")
    && singlePrompt.indexOf("--- 固定交付文件与分段写入协议 ---") > singlePrompt.indexOf("单发任务正文 CHUNK_SINGLE"));
  check("单发提示词给出本次交付文件绝对路径（<ws>/.cohub/deliverables/<taskId>#1.md）",
    singlePromptPath.startsWith(path.join(wsSingle, ".cohub", "deliverables") + path.sep)
    && singlePromptFile.endsWith("#1.md") && singlePromptTaskId.length > 0,
    { singlePromptPath });
  check("单发提示词含分片命名 <消毒 taskId>#1.part-01.md / part-02.md 与写入约束（≤2000 字符/片、>3000 字符触发、≤10 行摘要）",
    singlePrompt.includes(singlePromptTaskId + "#1.part-01.md")
    && singlePrompt.includes(singlePromptTaskId + "#1.part-02.md")
    && singlePrompt.includes(">3000 字符") && singlePrompt.includes("≤ 2000 字符")
    && singlePrompt.includes("≤10 行摘要") && singlePrompt.includes("先列目录"));
  check("单发成功且无分片：返回正文剥回执后 = rawText（既有行为），交付文件正文 = rawText",
    (() => {
      const core = stripDeliverableReceipts(singleOut);
      const receiptPath = (() => { try { return deliverablePathFromReceipt(singleOut); } catch { return ""; } })();
      if (core !== singleSummary || receiptPath !== singlePromptPath) return false;
      const parsed = readDeliverableFile(receiptPath);
      return parsed.body === singleSummary
        && parsed.head.includes("stopReason: completed") && parsed.head.includes("truncated: false");
    })(), singleOut.slice(0, 300));

  // 批量（真实 delegate_batch 工具 → 真实 runBackgroundTask → 真实控制表）
  const batchCtx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], models: () => [], listModels: async () => [] },
    get() { return undefined; },
    subagents: {
      async startActivation(spec: any) {
        const prompt = promptFromSpec(spec);
        batchPrompts.push(prompt);
        return {
          childId: "chunk-batch-" + batchPrompts.length,
          messageId: "chunk-batch-msg-" + batchPrompts.length,
          result: Promise.resolve({ output: [{ type: "text", text: batchSummary }], stopReason: "completed" }),
          async dispose() {},
        };
      },
    },
  };
  const jobs = createBackgroundJobsFixture();
  jobs.attachToContext(batchCtx);
  const service: any = createBackgroundTaskRegistry({ ctx: batchCtx } as any);
  const ownerAgent: any = {
    id: "chunk-owner",
    ctx: {},
    session: { header: { delegationDepth: 0, id: "chunk-owner", cwd: wsBatch } },
  };
  jobs.attachToAgent(ownerAgent);
  const batchExec: any = {
    agent: ownerAgent,
    signal: new AbortController().signal,
    onBatchEvents: () => {},
    deferContext: () => {},
  };
  try {
    const batchTool: any = createDelegateBatchTool(
      batchCtx,
      () => [],
      { backgroundTasks: service, delegateEnvContract: { enabled: false }, resultBudget: { enabled: false } },
    );
    const submitted = await jobs.submit(batchTool, {
      tasks: [{ id: "inject", skill: "co-fixer", prompt: "批量任务正文 CHUNK_BATCH" }],
    }, batchExec);
    check("前置：批量任务已提交（1 个 job，status=submitted）",
      submitted.jobs.length === 1 && submitted.results[0]?.status === "submitted" && String(submitted.jobs[0]?.jobId ?? "").length > 0,
      submitted.text.slice(0, 300));
    const outcomes = await jobs.settleAll(submitted);
    const outBatch: any = outcomes[0];
    const batchResult = String(outBatch?.result ?? "");
    const batchPrompt = batchPrompts[0] ?? "";
    const batchPromptPath = (() => {
      try { return deliverablePathFromPrompt(batchPrompt); } catch { return ""; }
    })();
    const batchPromptFile = path.basename(batchPromptPath);
    const batchPromptTaskId = batchPromptFile.replace(/#1\.md$/, "");
    check("批量提示词含「固定交付文件与分段写入协议」段（位于任务书之后）",
      batchPrompt.includes("--- 固定交付文件与分段写入协议 ---")
      && batchPrompt.indexOf("--- 固定交付文件与分段写入协议 ---") > batchPrompt.indexOf("批量任务正文 CHUNK_BATCH"));
    check("批量提示词给出本次交付文件绝对路径（bgt-… taskId，与运行时写出路径一致）",
      batchPromptPath.startsWith(path.join(wsBatch, ".cohub", "deliverables") + path.sep)
      && batchPromptTaskId.startsWith("bgt-") && batchPromptFile.endsWith("#1.md"),
      { batchPromptPath, batchPromptTaskId });
    check("批量提示词含分片命名 <消毒 taskId>#1.part-01.md / part-02.md 与写入约束",
      batchPrompt.includes(batchPromptTaskId + "#1.part-01.md")
      && batchPrompt.includes(batchPromptTaskId + "#1.part-02.md")
      && batchPrompt.includes(">3000 字符") && batchPrompt.includes("≤ 2000 字符")
      && batchPrompt.includes("≤10 行摘要") && batchPrompt.includes("先列目录"));

    // ── 三、成功结算有分片：交付文件正文 = 分片拼接（不被 rawText 摘要覆盖）──────────
    group("三、成功结算有分片：交付文件正文 = 分片拼接文本，头部 completed / truncated=false");
    const PART_A = "## 第一节\n" + "甲段内容。".repeat(30);
    const PART_B = "## 第二节\n" + "乙段内容。".repeat(30);
    const PART_C = "## 第三节\n" + "丙段内容。".repeat(10);
    const expectedBody = PART_A + "\n\n" + PART_B + "\n\n" + PART_C;
    const batchPromptsBefore = batchPrompts.length;
    const batchCtxParts: any = {
      ...batchCtx,
      subagents: {
        async startActivation(spec: any) {
          const prompt = promptFromSpec(spec);
          batchPrompts.push(prompt);
          // 子代理按协议分片写：从 prompt 里给出的交付文件路径推导同目录 part-NN.md
          writePartsForPrompt(prompt, [PART_A, PART_B, PART_C]);
          return {
            childId: "chunk-batch-parts-" + batchPrompts.length,
            messageId: "chunk-batch-parts-msg-" + batchPrompts.length,
            result: Promise.resolve({ output: [{ type: "text", text: "长内容摘要（≤10 行）：已完成，详见交付文件" }], stopReason: "completed" }),
            async dispose() {},
          };
        },
      },
    };
    const jobsParts = createBackgroundJobsFixture();
    jobsParts.attachToContext(batchCtxParts);
    const serviceParts: any = createBackgroundTaskRegistry({ ctx: batchCtxParts } as any);
    const ownerParts: any = {
      id: "chunk-owner-parts",
      ctx: {},
      session: { header: { delegationDepth: 0, id: "chunk-owner-parts", cwd: wsBatch } },
    };
    jobsParts.attachToAgent(ownerParts);
    const execParts: any = { ...batchExec, agent: ownerParts, onBatchEvents: () => {} };
    const batchToolParts: any = createDelegateBatchTool(
      batchCtxParts,
      () => [],
      { backgroundTasks: serviceParts, delegateEnvContract: { enabled: false }, resultBudget: { enabled: false } },
    );
    const submittedParts = await jobsParts.submit(batchToolParts, {
      tasks: [{ id: "parts", skill: "co-fixer", prompt: "批量任务（分片写）CHUNK_PARTS" }],
    }, execParts);
    const outcomesParts = await jobsParts.settleAll(submittedParts);
    const outParts: any = outcomesParts[0];
    const resultParts = String(outParts?.result ?? "");
    const snapParts: any = serviceParts.findByJobId(String(submittedParts.jobs[0]?.jobId ?? ""));
    const deliverableInfo = snapParts?.deliverable;
    check("有分片的批量任务结算：status=completed、结果正文仍是摘要（rawText 不变）",
      outParts?.status === "completed"
      && stripDeliverableReceipts(resultParts) === "长内容摘要（≤10 行）：已完成，详见交付文件",
      { status: outParts?.status, result: resultParts.slice(0, 240) });
    check("有分片时交付文件正文 = 分片拼接文本（PART_A + \\n\\n + PART_B + \\n\\n + PART_C，不被 rawText 摘要覆盖）",
      typeof deliverableInfo?.path === "string" && deliverableInfo.exists === true
      && readDeliverableFile(deliverableInfo.path).body === expectedBody,
      { deliverable: deliverableInfo, parsed: typeof deliverableInfo?.path === "string" ? readDeliverableFile(deliverableInfo.path) : null });
    check("有分片时交付文件头部 stopReason=completed、truncated=false、status=completed",
      typeof deliverableInfo?.path === "string"
      && (() => {
        const head = readDeliverableFile(deliverableInfo.path).head;
        return head.includes("stopReason: completed") && head.includes("truncated: false") && head.includes("status: completed");
      })(),
      typeof deliverableInfo?.path === "string" ? readDeliverableFile(deliverableInfo.path).head : deliverableInfo);
    check("批量子代理确实按提示词写入了 3 个分片（part-01/02/03 在交付文件同目录）",
      batchPrompts.length > batchPromptsBefore
      && (() => {
        const promptPath = deliverablePathFromPrompt(batchPrompts[batchPrompts.length - 1] ?? "");
        const dir = path.dirname(promptPath);
        const base = path.basename(promptPath).replace(/\.md$/, "");
        return fs.existsSync(path.join(dir, base + ".part-01.md"))
          && fs.existsSync(path.join(dir, base + ".part-02.md"))
          && fs.existsSync(path.join(dir, base + ".part-03.md"));
      })());

    // 单发成功有分片：交付文件正文 = 分片拼接
    const singlePromptsBefore = singlePrompts.length;
    const singleSummary2 = "单发摘要（≤10 行）：已完成，详见交付文件";
    const singleCtxParts: any = {
      ...singleCtx,
      subagents: {
        async startActivation(spec: any) {
          const prompt = promptFromSpec(spec);
          singlePrompts.push(prompt);
          writePartsForPrompt(prompt, [PART_A, PART_B]);
          return {
            childId: "chunk-single-parts-" + singlePrompts.length,
            messageId: "chunk-single-parts-msg-" + singlePrompts.length,
            result: Promise.resolve({ output: [{ type: "text", text: singleSummary2 }], stopReason: "completed" }),
            async dispose() {},
          };
        },
      },
    };
    const singleToolParts: any = createDelegateTool(singleCtxParts, () => [], {
      delegateEnvContract: { enabled: false },
      delegateRetry: { maxRetries: 0, retryDelayMs: 1 },
    });
    const singleOutParts = String(await singleToolParts.execute({ skill: "co-fixer", prompt: "单发任务（分片写）CHUNK_SINGLE_PARTS", background: false }, singleExec));
    const singlePathParts = deliverablePathFromReceipt(singleOutParts);
    check("单发成功有分片：返回正文剥回执后仍是摘要；交付文件正文 = PART_A + \\n\\n + PART_B",
      singlePrompts.length > singlePromptsBefore
      && stripDeliverableReceipts(singleOutParts) === singleSummary2
      && readDeliverableFile(singlePathParts).body === PART_A + "\n\n" + PART_B,
      { result: singleOutParts.slice(0, 240), parsed: readDeliverableFile(singlePathParts) });
    check("单发成功有分片：交付文件头部 stopReason=completed、truncated=false",
      (() => {
        const head = readDeliverableFile(singlePathParts).head;
        return head.includes("stopReason: completed") && head.includes("truncated: false");
      })(), readDeliverableFile(singlePathParts).head);

    // ── 四、max-tokens 路径：分片优先 + 既有截断行为保持 ──────────────────────
    group("四、max-tokens 路径：已有分片优先（partial 分片保留），既有截断标记 / 原文回传保持");
    const PARTIAL_T = "PARTIAL-截断前已写出的正文-" + "段".repeat(40);
    const PARTIAL_TAIL = "PARTIAL-尾-EOF";
    const SINGLE_PARTIAL_TEXT = "单发截断前部分产出：已写分片";
    // 4a：批量 max-tokens
    const batchCtxMt: any = {
      ...batchCtx,
      subagents: {
        async startActivation(spec: any) {
          const prompt = promptFromSpec(spec);
          batchPrompts.push(prompt);
          writePartsForPrompt(prompt, [PARTIAL_T, PARTIAL_TAIL]);
          return {
            childId: "chunk-batch-mt-" + batchPrompts.length,
            messageId: "chunk-batch-mt-msg-" + batchPrompts.length,
            result: Promise.resolve({ output: [{ type: "text", text: SINGLE_PARTIAL_TEXT }], stopReason: "max-tokens" }),
            async dispose() {},
          };
        },
      },
    };
    const jobsMt = createBackgroundJobsFixture();
    jobsMt.attachToContext(batchCtxMt);
    const serviceMt: any = createBackgroundTaskRegistry({ ctx: batchCtxMt } as any);
    const ownerMt: any = {
      id: "chunk-owner-mt",
      ctx: {},
      session: { header: { delegationDepth: 0, id: "chunk-owner-mt", cwd: wsBatch } },
    };
    jobsMt.attachToAgent(ownerMt);
    const execMt: any = { ...batchExec, agent: ownerMt, onBatchEvents: () => {} };
    const batchToolMt: any = createDelegateBatchTool(
      batchCtxMt,
      () => [],
      { backgroundTasks: serviceMt, delegateEnvContract: { enabled: false }, resultBudget: { enabled: false } },
    );
    const submittedMt = await jobsMt.submit(batchToolMt, {
      tasks: [{ id: "mt-parts", skill: "co-fixer", prompt: "批量截断任务 CHUNK_MT" }],
    }, execMt);
    const outcomesMt = await jobsMt.settleAll(submittedMt);
    const outMt: any = outcomesMt[0];
    const resultMt = String(outMt?.result ?? "");
    const snapMt: any = serviceMt.findByJobId(String(submittedMt.jobs[0]?.jobId ?? ""));
    const deliverableMt = snapMt?.deliverable;
    check("批量 max-tokens 既有行为保持：job 仍 completed、结果以截断头开头、含 truncated: true",
      outMt?.status === "completed" && resultMt.startsWith("[输出上限截断")
      && resultMt.includes("truncated: true") && resultMt.includes("以下为已产出部分"),
      { status: outMt?.status, result: resultMt.slice(0, 260) });
    check("批量 max-tokens 有分片：交付文件正文 = 分片拼接（PARTIAL_T + \\n\\n + PARTIAL_TAIL）",
      typeof deliverableMt?.path === "string" && deliverableMt.exists === true
      && readDeliverableFile(deliverableMt.path).body === PARTIAL_T + "\n\n" + PARTIAL_TAIL,
      { deliverable: deliverableMt });
    check("批量 max-tokens 有分片：交付文件头部 stopReason=max-tokens、truncated=true",
      typeof deliverableMt?.path === "string"
      && (() => {
        const head = readDeliverableFile(deliverableMt.path).head;
        return head.includes("stopReason: max-tokens") && head.includes("truncated: true");
      })(), typeof deliverableMt?.path === "string" ? readDeliverableFile(deliverableMt.path).head : deliverableMt);

    // 4b：单发 max-tokens（失败出口优先分片）
    const singleCtxMt: any = {
      ...singleCtx,
      subagents: {
        async startActivation(spec: any) {
          const prompt = promptFromSpec(spec);
          singlePrompts.push(prompt);
          writePartsForPrompt(prompt, [PARTIAL_T, PARTIAL_TAIL]);
          return {
            childId: "chunk-single-mt-" + singlePrompts.length,
            messageId: "chunk-single-mt-msg-" + singlePrompts.length,
            result: Promise.resolve({ output: [{ type: "text", text: SINGLE_PARTIAL_TEXT }], stopReason: "max-tokens" }),
            async dispose() {},
          };
        },
      },
    };
    const singleToolMt: any = createDelegateTool(singleCtxMt, () => [], {
      delegateEnvContract: { enabled: false },
      delegateRetry: { maxRetries: 0, retryDelayMs: 1 },
      resultBudget: { partialMaxChars: 200 },
    });
    let errMt: any = null;
    try {
      await singleToolMt.execute({ skill: "co-fixer", prompt: "单发截断任务 CHUNK_SINGLE_MT", background: false }, singleExec);
    } catch (error) { errMt = error; }
    const errMessage = String(errMt?.message ?? "");
    check("单发 max-tokens 既有行为保持：抛错且 stopReason=max-tokens、error.message 带截断标注与原文",
      errMt !== null && errMt?.cause?.stopReason === "max-tokens"
      && errMessage.includes('stopReason: "max-tokens"')
      && errMessage.includes("子代理输出达到上限被截断")
      && errMessage.includes("上方为已产出部分")
      && errMessage.includes(SINGLE_PARTIAL_TEXT),
      { stopReason: errMt?.cause?.stopReason, tail: errMessage.slice(-200) });
    const errDeliverablePath = (() => { try { return deliverablePathFromReceipt(errMessage); } catch { return ""; } })();
    check("单发 max-tokens 有分片：交付文件正文 = 分片拼接（partial 分片保留），头部 stopReason=max-tokens、truncated=true",
      errDeliverablePath.length > 0
      && readDeliverableFile(errDeliverablePath).body === PARTIAL_T + "\n\n" + PARTIAL_TAIL
      && (() => {
        const head = readDeliverableFile(errDeliverablePath).head;
        return head.includes("stopReason: max-tokens") && head.includes("truncated: true");
      })(),
      { path: errDeliverablePath, parsed: errDeliverablePath.length > 0 ? readDeliverableFile(errDeliverablePath) : null });

    // 4c：失败（非 max-tokens）路径也有分片时优先分片；无分片仍用 failure.text（既有行为）
    const singleCtxFail: any = {
      ...singleCtx,
      subagents: {
        async startActivation(spec: any) {
          const prompt = promptFromSpec(spec);
          singlePrompts.push(prompt);
          // 只有带 FAIL_PARTS 的任务写分片
          if (prompt.includes("FAIL_PARTS")) writePartsForPrompt(prompt, ["失败前已写分片内容"]);
          return {
            childId: "chunk-single-fail-" + singlePrompts.length,
            messageId: "chunk-single-fail-msg-" + singlePrompts.length,
            result: Promise.resolve({ output: [{ type: "text", text: "普通失败原文" }], stopReason: "error", diagnostic: "子代理失败" }),
            async dispose() {},
          };
        },
      },
    };
    const singleToolFail: any = createDelegateTool(singleCtxFail, () => [], {
      delegateEnvContract: { enabled: false },
      delegateRetry: { maxRetries: 0, retryDelayMs: 1 },
    });
    let errFail: any = null;
    try {
      await singleToolFail.execute({ skill: "co-fixer", prompt: "失败任务 FAIL_PARTS", background: false }, singleExec);
    } catch (error) { errFail = error; }
    const failMsg = String(errFail?.message ?? "");
    const failDeliverablePath = (() => { try { return deliverablePathFromReceipt(failMsg); } catch { return ""; } })();
    check("单发失败（非截断）有分片：交付文件正文 = 分片内容（不丢已写部分）",
      failDeliverablePath.length > 0 && readDeliverableFile(failDeliverablePath).body === "失败前已写分片内容",
      { path: failDeliverablePath, parsed: failDeliverablePath.length > 0 ? readDeliverableFile(failDeliverablePath) : null });

    // ── 五、静态接线守卫 ───────────────────────────────────────────────────────
    group("五、静态接线守卫：分片收集 / 协议注入 / keepIfExists 兜底");
    const delegateSrc = fs.readFileSync(new URL("../src/delegate.ts", import.meta.url), "utf8");
    const batchSrc = fs.readFileSync(new URL("../src/delegate_batch.ts", import.meta.url), "utf8");
    check("delegate.ts：导入并调用 collectDeliverableParts / buildDeliverableChunkProtocol，成功/失败/兜底出口都接分片",
      delegateSrc.includes("collectDeliverableParts,") && delegateSrc.includes("buildDeliverableChunkProtocol,")
      && delegateSrc.includes("deliverableChunkText: buildDeliverableChunkProtocol({")
      && delegateSrc.includes("collectedParts.exists ? collectedParts.text : rawResult")
      && delegateSrc.includes("failureParts.exists ? failureParts.text : errText")
      && delegateSrc.includes("fallbackParts.exists") && delegateSrc.includes("keepIfExists: true"));
    check("delegate_batch.ts：导入并调用 collectDeliverableParts / buildDeliverableChunkProtocol，成功/失败/兜底出口都接分片",
      batchSrc.includes("collectDeliverableParts,") && batchSrc.includes("buildDeliverableChunkProtocol,")
      && batchSrc.includes("deliverableChunkText: buildDeliverableChunkProtocol({")
      && batchSrc.includes("deliverableParts.exists ? deliverableParts.text : rawText")
      && batchSrc.includes("failureParts.exists ? failureParts.text : failure.text")
      && batchSrc.includes("fallbackParts.exists") && batchSrc.includes("keepIfExists: true"));
    check("delegate_batch.ts：buildPrompt 闭包按调用点传入的 taskId/attempt 注入（strict 重写 attempt 随 officeAttempts.no+1 推进）",
      batchSrc.includes("attempt: officeAttempts.no + 1")
      && batchSrc.includes("taskId: deliverableTaskId") && batchSrc.includes("attempt: rawAssociation.attemptNo ?? 1"));
  } finally {
    try { service?.dispose?.(); } catch { /* 清理失败不掩盖用例结果 */ }
  }

  console.log("");
  console.log("总计：" + (pass + fail) + " 条断言，PASS " + pass + "，FAIL " + fail);
  process.exitCode = fail ? 1 : 0;
}

try {
  await main();
} finally {
  if (prevDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = prevDshHome;
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 清理失败不掩盖用例结果 */ }
}
