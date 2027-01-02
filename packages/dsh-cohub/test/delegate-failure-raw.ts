// dsh-cohub/test/delegate-failure-raw.ts —— 失败「原文回传」门禁（前台 / 批量 / 后台 job 全覆盖）
//
// 用户契约：无论前台还是后台委派异常，直接回传**子会话最后可见原始内容**——
// 不总结、不改写、不重新分类、不截成 500 字符、不套
// `delegate: subagent stopped with reason "error" after 0 retry(ies); partial: …` 这类 generic 模板。
//
// 覆盖：
//   ① helper 单测：事件倒序取最后可见文本（跳过 tool/*、优先 assistant、无 assistant 时取 error 事件、
//      turn/end 非 completed 带 message）；窗口限制；null/空安全；
//   ② 优先级：子会话最后可见事件 > diagnostic > 残留 error > outcome.output > 兜底说明
//      （旧 partial output 垫底，不得遮掉会话末尾的真正终止原因）；
//   ③ 原文保真：>500 字、多换行逐字保留（不截断、不折叠）；脱敏只掩码密钥值；
//   ④ 无 sessionQuery 的降级：仍用 outcome 原文，不崩；读取抛错不吞原始错误；两者全空才兜底；
//   ⑤ 前台 delegate：结算 output 为空但子会话里有 terminal error → Error.message === 原文，
//      结构化 metadata（stopReason / skill / childSessionId / failureSource）仍保留在 cause；
//   ⑥ 公开 delegate_batch 固定后台：提交回执只有 submitted + jobId（不含失败原文/前台失败段），
//      真实 job 结算 failed 时 detail === 原文（无 "Error: " 前缀、无模板）；
//   ⑦ 后台 delegate / 后台 delegate_batch：job 结算 detail === 原文（无 "Error: " 前缀、无模板）。
//
// 定位：全部用 test/failure-detail.ts / batch-background.ts / helpers/background-batch.ts
//       同一套 startActivation + jobs 契约桩，
//       离线、不触网络、不触用户配置、不写盘、不调 LLM。
// 用法：node test/delegate-failure-raw.ts（node >= 24 类型剥离）
import { createDelegateTool, maskSecrets } from "../src/delegate.ts";
import { createDelegateBatchTool } from "../src/delegate_batch.ts";
import { extractLastVisibleText, failureFallbackText, resolveFailureRawText } from "../src/delegate-failure.ts";
import { createBackgroundJobsFixture } from "./helpers/background-batch.ts";
import { stripDeliverableReceipts } from "./helpers/deliverable.ts";
import { makeSessionHeader, makeToolRunContext } from "./types/test-stubs.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}
function group(title: string) {
  console.log("===== " + title + " =====");
}

/** 真实宿主错误原文（本轮截图里被 generic 模板吃掉的那类） */
const RAW = "Concurrency limit exceeded for user, please retry later";

/** 会话事件桩：最后一条是 assistant 正文，前面有工具成功提示（不得当终止原因） */
function assistantEvents(text: string): any[] {
  return [
    { seq: 1, type: "turn/start", data: { turn: 1 } },
    { seq: 2, type: "tool/result", data: { callId: "c1", message: "工具成功：文件已读取" } },
    { seq: 3, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text }] } } },
    { seq: 4, type: "tool/result", data: { callId: "c2", message: "工具成功：命令已执行" } },
    { seq: 5, type: "turn/end", data: { reason: { kind: "error" } } },
  ];
}

/** sessionQuery 服务桩（readSession(id, signal) → { session, events }） */
function makeSessionQuery(events: any[], options: { throwWith?: string } = {}) {
  const calls: string[] = [];
  return {
    calls,
    service: {
      async readSession(id: string, _signal?: AbortSignal) {
        calls.push(id);
        if (options.throwWith !== undefined) throw new Error(options.throwWith);
        return { session: { id }, events };
      },
    },
  };
}

/** delegate 的插件 ctx 桩（sessionQuery 走 ctx.get 非 inject 通道） */
function makeDelegateCtx(startImpl: () => any, sessionQuery?: any) {
  return {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    get(name: string) { return name === "sessionQuery" ? sessionQuery : undefined; },
    subagents: {
      async startActivation(spec: any) {
        if (!spec?.parent || !spec?.prompt) {
          throw new Error("startActivation spec 必须双写顶层 parent/prompt");
        }
        const run = startImpl();
        return {
          childId: run?.id ?? "child-fd",
          messageId: "msg-fd",
          result: run?.result ?? Promise.resolve({ output: [], stopReason: "completed" }),
          async dispose() { run?.dispose?.(); },
        };
      },
    },
  } as any;
}

/** exec 桩：delegationDepth:0（主代理）；agentCtx 用于 sessionQuery / jobs 的服务解析 */
function makeExec(options: { agentCtx?: any; signal?: AbortSignal } = {}) {
  const agent: any = {
    id: "parent-raw",
    session: { header: makeSessionHeader({ delegationDepth: 0 }) },
  };
  if (options.agentCtx !== undefined) agent.ctx = options.agentCtx;
  return makeToolRunContext({ agent, signal: options.signal ?? new AbortController().signal });
}

/** 跑一次前台 delegate，返回抛出的错误（成功返回则抛断言错，避免用例静默通过） */
async function delegateError(options: {
  outcome: any;
  id?: string;
  sessionQuery?: any;
  agentCtx?: any;
}): Promise<any> {
  const tool: any = createDelegateTool(
    makeDelegateCtx(() => ({
      id: options.id ?? "run-raw",
      result: Promise.resolve(options.outcome),
      dispose() {},
    }), options.sessionQuery),
    () => [],
    { delegateRetry: { maxRetries: 0 } },
  );
  try {
    await tool.execute({ skill: "co-fixer", prompt: "任务", background: false }, makeExec({ agentCtx: options.agentCtx }));
  } catch (error) {
    return error;
  }
  throw new Error("预期 delegate 抛错，但正常返回了");
}

/** jobs 服务契约桩：start(spec) 立刻执行 spec.run()（与 jobs-local producer 启动语义一致） */
function makeJobsService() {
  const started: any[] = [];
  return {
    started,
    service: {
      start(spec: any) {
        const handle = spec.run();
        const record: any = { spec, done: handle.done, cancelCalls: 0 };
        record.cancel = () => { record.cancelCalls += 1; handle.cancel(); };
        started.push(record);
        return "job-" + started.length;
      },
    },
  };
}

/** 有界等待：轮询直到条件成立，超时返回 false */
async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(r => setTimeout(r, 2));
  }
  return predicate();
}

// ── 用例 1：事件提取口径（只取用户可见的错误/assistant 文字，跳过工具提示） ──
{
  group("用例 1：extractLastVisibleText 口径");
  const fromAssistant = extractLastVisibleText(assistantEvents("最后一段正文\n第二行"));
  check("跳过 tool/*，取最后 assistant 正文", fromAssistant === "最后一段正文\n第二行");
  check("换行原样保留（未折叠）", String(fromAssistant).includes("\n") && !String(fromAssistant).includes("\n "));

  const errorOnly = [
    { seq: 1, type: "tool/result", data: { message: "工具成功：不该被当成终止原因" } },
    { seq: 2, type: "error", data: { message: RAW } },
  ];
  check("无 assistant 终稿时取 error 事件原文", extractLastVisibleText(errorOnly) === RAW);

  const turnEndReason = [
    { seq: 1, type: "turn/end", data: { reason: { kind: "error", message: "上游中断：request timeout" } } },
  ];
  check("turn/end 非 completed 且带 message → 原文",
    extractLastVisibleText(turnEndReason) === "上游中断：request timeout");

  const windowed = [
    { seq: 1, type: "assistant/message", data: { message: { content: [{ type: "text", text: "窗口外" }] } } },
    { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "窗口内" }] } } },
  ];
  check("windowEvents=1 只扫最后一条（不读全历史）", extractLastVisibleText(windowed, 1) === "窗口内");
  check("空事件 → undefined", extractLastVisibleText([]) === undefined && extractLastVisibleText(undefined) === undefined);
  check("只有工具事件 → undefined（不拿成功提示冒充错误）",
    extractLastVisibleText([{ type: "tool/result", data: { message: "ok" } }]) === undefined);

  // 真实反例①：末尾 terminal error 与 assistant 正文乱序时，终止原因必须赢
  const errorBeforeAssistant = [
    { seq: 1, type: "error", data: { message: RAW } },
    { seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "更晚的 assistant 片段" }] } } },
  ];
  check("末尾 terminal error 优先于更晚 assistant 片段",
    extractLastVisibleText(errorBeforeAssistant) === RAW);

  // 真实反例②：reasoning / thinking / tool_call / secret / input_text 都不是公开正文
  const leaky = [
    {
      seq: 1, type: "assistant/message", data: {
        message: {
          role: "assistant",
          content: [
            { type: "reasoning", text: "私有推理：不该出现" },
            { type: "thinking", content: [{ type: "text", text: "嵌套思考：不该出现" }] },
            { type: "tool_call", id: "c1", name: "bash" },
            { type: "secret", text: "sk-shouldnotleak1234" },
            { type: "input_text", text: "输入侧文本：不该出现" },
            { type: "text", text: "公开正文" },
            { type: "output_text", text: "公开输出" },
          ],
        },
      },
    },
  ];
  const leaked = extractLastVisibleText(leaky);
  check("只取公开 text/output_text 块", leaked === "公开正文\n公开输出");
  check("reasoning / thinking 文本不泄漏", !String(leaked).includes("不该出现"));
  check("tool_call / secret / input_text 不泄漏", !String(leaked).includes("sk-shouldnotleak"));
  check("显式私有块被拒后不递归穿透（无绕过）", extractLastVisibleText([
    { type: "assistant/message", data: { message: { content: [
      { type: "reasoning", content: [{ type: "text", text: "递归绕过：不该出现" }] },
    ] } } },
  ]) === undefined);
  check("对象级 reasoning 不得当正文", extractLastVisibleText([
    { type: "assistant/message", data: { message: { type: "reasoning", text: "对象级推理：不该出现" } } },
  ]) === undefined);
  check("未知结构不被 stringify 成公开文本", extractLastVisibleText([
    { type: "assistant/message", data: { message: { content: [{ foo: "bar", nested: { x: 1 } }] } } },
  ]) === undefined);
}

// ── 用例 2：优先级与原文保真（helper 单测） ──
{
  group("用例 2：resolveFailureRawText 优先级 + 原文保真");
  const longText = "provider returned 400\n第二行细节\n" + "x".repeat(900) + "\n最后一行";
  // 空会话桩：读取成功但窗口内没有可见文本 → 才降级到 diagnostic / error / output
  const emptySession = makeSessionQuery([]);

  // 降级顺序（新契约）：会话 → diagnostic → 残留 error → output（旧 partial 垫底）。
  // 本用例专测 output 这一支，故刻意不传 diagnostic / error，否则 output 永远轮不到。
  const fromOutput = await resolveFailureRawText({
    output: [{ type: "text", text: longText }],
    childSessionId: "c-out",
    reader: emptySession.service,
  });
  check("会话无可见文本 → 降级取 output（>500 字、多换行原样）",
    fromOutput.source === "output" && fromOutput.text === longText);
  check("output 文本长度未被截断（>500）", fromOutput.text.length > 500);

  const fromDiag = await resolveFailureRawText({
    output: [],
    diagnostic: longText,
    childSessionId: "c-diag",
    reader: emptySession.service,
  });
  check("会话无可见文本 → diagnostic 次之（原样，含换行）",
    fromDiag.source === "diagnostic" && fromDiag.text === longText);

  const fromError = await resolveFailureRawText({
    output: [],
    diagnostic: undefined,
    error: { error: RAW },
    childSessionId: "c-err",
    reader: emptySession.service,
  });
  check("会话无可见文本 → 残留 error 剥壳取原文", fromError.source === "error" && fromError.text === RAW);

  // 新契约：子会话最后公开事件是**最高优先**——旧 output / 诊断 / 残留 error 都不得遮它
  const sessionWithText = makeSessionQuery(assistantEvents("会话里的最后一段"));
  const sessionFirst = await resolveFailureRawText({
    output: [{ type: "text", text: "旧 partial 片段" }],
    diagnostic: "旧诊断",
    error: { error: "旧残留" },
    childSessionId: "c-first",
    reader: sessionWithText.service,
  });
  check("会话最后事件优先于旧 output / 诊断 / 残留",
    sessionFirst.source === "session" && sessionFirst.text === "会话里的最后一段");
  check("优先读取只读一次（有界，不重复 IO）", sessionWithText.calls.length === 1);

  // 真实反例：旧 output（早前的 assistant 片段）+ 末尾 Concurrency limit exceeded
  const stalePartial = "旧的 assistant 片段\n第二行";
  const sqTerminal = makeSessionQuery([
    {
      seq: 1, type: "assistant/message", data: {
        message: { role: "assistant", content: [{ type: "text", text: stalePartial }] },
      },
    },
    { seq: 2, type: "error", data: { message: RAW } },
  ]);
  const stale = await resolveFailureRawText({
    output: [{ type: "text", text: stalePartial }],
    diagnostic: "旧诊断",
    childSessionId: "c-stale",
    reader: sqTerminal.service,
  });
  check("旧 output 不遮末尾 terminal error（Concurrency limit exceeded）",
    stale.source === "session" && stale.text === RAW);

  const sqSess = makeSessionQuery(assistantEvents("会话里的最后一段"));
  const fromSession = await resolveFailureRawText({
    output: [],
    childSessionId: "c-sess",
    reader: sqSess.service,
  });
  check("output/diagnostic/error 全空 → 读子会话最后可见事件",
    fromSession.source === "session" && fromSession.text === "会话里的最后一段");
  check("读取使用 run.id 作为 childSessionId",
    sqSess.calls[0] === "c-sess" && fromSession.childSessionId === "c-sess");

  const masked = await resolveFailureRawText({
    diagnostic: "provider 400: api_key=secretvalue123 rejected",
    sanitize: maskSecrets,
  });
  check("脱敏只掩码敏感值（保留原文其余部分）",
    masked.text === "provider 400: api_key=*** rejected");

  const noReader = await resolveFailureRawText({ output: [], childSessionId: "c-noreader" });
  check("无 sessionQuery → 不崩，返回兜底说明",
    noReader.source === "fallback" && noReader.text === failureFallbackText("c-noreader"));
  check("兜底说明含会话 ID 且不含 generic 模板",
    noReader.text.includes("c-noreader") && !noReader.text.includes("stopped with reason"));

  const readFailKeep = await resolveFailureRawText({
    diagnostic: "宿主原文",
    childSessionId: "c-keep",
    reader: { readSession: async () => { throw new Error("读取炸了"); } },
  });
  check("读取失败不覆盖已有原始错误", readFailKeep.text === "宿主原文" && readFailKeep.source === "diagnostic");

  const readFailEmpty = await resolveFailureRawText({
    childSessionId: "c-500",
    reader: { readSession: async () => { throw new Error("读取炸了"); } },
  });
  check("读取失败 + 无原始错误 → 兜底说明（读取原因只进结构化字段）",
    readFailEmpty.source === "fallback" && readFailEmpty.readFailed === "读取炸了");
  check("读取失败原因不进正文", !readFailEmpty.text.includes("读取炸了"));
}

// ── 用例 3：前台 delegate —— output 空 + terminal error → Error.message 就是原文 ──
{
  group("用例 3：前台 delegate 原文回传（截图场景）");
  const sq = makeSessionQuery(assistantEvents(RAW));
  const err = await delegateError({
    outcome: { output: [], stopReason: "error" },
    id: "child-conc",
    sessionQuery: sq.service,
  });
  check("抛错（失败状态保留）", err instanceof Error);
  check("Error.message === 子会话最后可见原文", stripDeliverableReceipts(err?.message) === RAW);
  check("不再出现 generic 模板", !String(err?.message).includes("stopped with reason")
    && !String(err?.message).includes("partial:"));
  check("case.cause.stopReason 保留", err?.cause?.stopReason === "error");
  check("cause.failureSource === session", err?.cause?.failureSource === "session");
  check("cause.childSessionId === run.id", err?.cause?.childSessionId === "child-conc");
  check("cause.skill 保留", err?.cause?.skill === "co-fixer");

  // output 非空且很长：原文逐字回传（不截断、不 500）
  const longOut = "第一段结论\n" + "y".repeat(900) + "\n最后一行";
  const errLong = await delegateError({
    outcome: { output: [{ type: "text", text: longOut }], stopReason: "error" },
    id: "child-long",
  });
  check("长于 500 的 output 原文回传", stripDeliverableReceipts(errLong?.message) === longOut);
  check("换行保持原样", stripDeliverableReceipts(errLong?.message).split("\n").length === 3);

  // 会话末尾有可见正文 → 会话原文优先（outcome.diagnostic 不再遮它）；cause.diagnostic 照旧保留
  const errDiag = await delegateError({
    outcome: { output: [], stopReason: "error", diagnostic: "host diagnostic: provider 502" },
    id: "child-diag",
    sessionQuery: makeSessionQuery(assistantEvents("会话内容")).service,
  });
  check("会话最后可见正文优先于 outcome.diagnostic", stripDeliverableReceipts(errDiag?.message) === "会话内容");
  check("cause.diagnostic 保留宿主原文", errDiag?.cause?.diagnostic === "host diagnostic: provider 502");

  // 会话读不到可见文本 → diagnostic 原文回传
  const errDiagOnly = await delegateError({
    outcome: { output: [], stopReason: "error", diagnostic: "host diagnostic: provider 502" },
    id: "child-diag2",
    sessionQuery: makeSessionQuery([]).service,
  });
  check("会话无可见文本时 diagnostic 原文回传", stripDeliverableReceipts(errDiagOnly?.message) === "host diagnostic: provider 502");

  // 全空 + 无 sessionQuery → 明确说明未取得最后内容
  const errEmpty = await delegateError({ outcome: { output: [], stopReason: "error" }, id: "child-empty" });
  check("全空时回传兜底说明（含会话 ID）",
    stripDeliverableReceipts(errEmpty?.message) === failureFallbackText("child-empty"));
  check("兜底说明不含 generic 模板", !String(errEmpty?.message).includes("stopped with reason"));

  // 成功路径不受影响
  const okTool: any = createDelegateTool(
    makeDelegateCtx(() => ({
      id: "child-ok",
      result: Promise.resolve({ output: [{ type: "text", text: "正常结果" }], stopReason: "completed" }),
      dispose() {},
    })),
    () => [],
    { delegateRetry: { maxRetries: 0 } },
  );
  const okText = await okTool.execute({ skill: "co-fixer", prompt: "任务", background: false }, makeExec());
  check("成功路径逐字不变", String(okText).includes("正常结果") && !String(okText).includes("pending"));
}

// ── 用例 4：公开 delegate_batch 固定后台 —— 提交回执只到 submitted，真实 job detail 就是原文 ──
{
  group("用例 4：delegate_batch 后台 job 原文回传");
  const sq = makeSessionQuery(assistantEvents(RAW));
  const jobs = createBackgroundJobsFixture();
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    get(name: string) { return name === "sessionQuery" ? sq.service : undefined; },
    subagents: {
      async startActivation() {
        return {
          childId: "b-child-raw",
          messageId: "bm-raw",
          result: Promise.resolve({ output: [], stopReason: "error" }),
          async dispose() {},
        };
      },
    },
  };
  jobs.attachToContext(ctx);
  const tool: any = createDelegateBatchTool(ctx, () => [], {});
  const submitted = await jobs.submit(
    tool,
    { tasks: [{ id: "t-raw", skill: "co-fixer", prompt: "会失败的任务" }] },
    {
      agent: { id: "p-batch-raw", session: { header: { delegationDepth: 0 } } },
      signal: new AbortController().signal,
    },
  );
  const entry = submitted.results[0];
  const jobId = String(submitted.jobs[0]?.jobId ?? "");
  check("提交条目为 submitted（提交回执不伪装失败/完成）", entry?.status === "submitted");
  check("提交回执含 jobId 与任务 id", submitted.jobs.length === 1 && jobId.length > 0
    && submitted.text.includes(jobId) && submitted.text.includes("t-raw"));
  check("提交回执不含失败原文与前台失败段（提交 ≠ 最终结果）",
    !submitted.text.includes(RAW) && !submitted.text.includes("## 失败/错误任务"));
  const [outcome] = await jobs.settleAll(submitted);
  check("job 终态为 failed（不伪装成功）", outcome?.status === "failed");
  check("job detail === 原文", stripDeliverableReceipts(outcome?.detail) === RAW);
  check("job detail 不含 generic 模板/前台失败段", !String(outcome?.detail).includes("stopReason:")
    && !String(outcome?.detail).includes("## 失败/错误任务"));
  check("读取的是 run.id（childId）", sq.calls[0] === "b-child-raw");

  // 长文本 + 换行：真实后台 job 结算同样不截断
  const longText = "batch 失败原文\n" + "z".repeat(700) + "\n尾";
  const jobs2 = createBackgroundJobsFixture();
  const ctx2: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    subagents: {
      async startActivation() {
        return {
          childId: "b-long",
          messageId: "bm-long",
          result: Promise.resolve({ output: [], stopReason: "error", diagnostic: longText }),
          async dispose() {},
        };
      },
    },
  };
  jobs2.attachToContext(ctx2);
  const tool2: any = createDelegateBatchTool(ctx2, () => [], {});
  const submitted2 = await jobs2.submit(
    tool2,
    { tasks: [{ id: "t-long", skill: "co-fixer", prompt: "长失败" }] },
    {
      agent: { id: "p-batch-long", session: { header: { delegationDepth: 0 } } },
      signal: new AbortController().signal,
    },
  );
  check("长失败提交回执不含 diagnostic 原文", !submitted2.text.includes(longText));
  const [outcome2] = await jobs2.settleAll(submitted2);
  check("批量长文本原文回传（>500、换行保留）",
    outcome2?.status === "failed" && stripDeliverableReceipts(outcome2?.detail) === longText
    && stripDeliverableReceipts(outcome2?.detail).split("\n").length === 3 && String(outcome2?.detail).length > 500);
}

// ── 用例 5：后台 delegate job —— detail 就是原文 ──
{
  group("用例 5：后台 delegate（job detail）原文回传");
  const sq = makeSessionQuery(assistantEvents(RAW));
  const jobs = makeJobsService();
  const agentCtx = {
    get(name: string) {
      if (name === "jobs") return jobs.service;
      if (name === "sessionQuery") return sq.service;
      return undefined;
    },
  };
  const tool: any = createDelegateTool(
    makeDelegateCtx(() => ({
      id: "bg-child-raw",
      result: Promise.resolve({ output: [], stopReason: "error" }),
      dispose() {},
    })),
    () => [],
    { delegateRetry: { maxRetries: 0 } },
  );
  const submitText: string = await tool.execute(
    { background: true, skill: "co-fixer", prompt: "后台任务" },
    makeExec({ agentCtx }),
  );
  check("已注册为后台 job", submitText.includes("job-1"));
  check("job 已启动", await waitFor(() => jobs.started.length === 1));
  const settled = await jobs.started[0].done;
  check("job 终态 failed（保留失败状态）", settled?.status === "failed");
  check("job detail === 原文", stripDeliverableReceipts(settled?.detail) === RAW);
  check("job detail 无 Error: 前缀", !String(settled?.detail).startsWith("Error:"));
  check("job detail 无 generic 模板", !String(settled?.detail).includes("stopped with reason"));
}

// ── 用例 6：后台 delegate_batch job —— detail 就是原文 ──
{
  group("用例 6：后台 delegate_batch（job detail）原文回传");
  const sq = makeSessionQuery(assistantEvents(RAW));
  const jobs = makeJobsService();
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    get(name: string) { return name === "sessionQuery" ? sq.service : undefined; },
    subagents: {
      async startActivation() {
        return {
          childId: "bb-child-raw",
          messageId: "bbm-raw",
          result: Promise.resolve({ output: [], stopReason: "error" }),
          async dispose() {},
        };
      },
    },
  };
  const tool: any = createDelegateBatchTool(ctx, () => [], {});
  const env: any[] = [];
  const submitText: string = await tool.execute(
    { background: true, tasks: [{ id: "bt-raw", skill: "co-fixer", prompt: "后台批量失败" }] },
    {
      agent: {
        id: "p-bb-raw",
        session: { header: { delegationDepth: 0 } },
        ctx: { get: (name: string) => (name === "jobs" ? jobs.service : undefined) },
      },
      signal: new AbortController().signal,
      onBatchEvents: (envelope: any) => { env.push(envelope); },
    },
  );
  check("批量项已提交为 job", submitText.includes("job-1"));
  check("提交 ≠ 完成（envelope 只有 submitted）",
    String((env[0]?.results ?? [])[0]?.status) === "submitted");
  check("job 已启动", await waitFor(() => jobs.started.length === 1));
  const settled = await jobs.started[0].done;
  check("job 终态 failed（保留失败状态）", settled?.status === "failed");
  check("job detail === 原文", stripDeliverableReceipts(settled?.detail) === RAW);
  check("job detail 无 generic 模板", !String(settled?.detail).includes("stopReason:"));
}

// ── 用例 6b：后台 job 的 rejected 分支 —— 长原文进 job detail，不被压成 200 字 ──
{
  group("用例 6b：后台 delegate_batch —— run.result reject 的长原文进 job detail");
  const LONG_BG = [
    "后台子代理执行失败",
    "provider returned 502: upstream gateway error",
    JSON.stringify({ code: "UPSTREAM", detail: "b".repeat(400) }),
    "    at handler (src/server.ts:42:7)",
    "最后一行：请稍后重试",
  ].join("\n");
  const jobs = makeJobsService();
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    subagents: {
      async startActivation() {
        return {
          childId: "bg-reject", messageId: "bgm-reject", async dispose() {},
          result: new Promise((_resolve, reject) => {
            setTimeout(() => reject(new Error(LONG_BG)), 0);
          }),
        };
      },
    },
  };
  const tool: any = createDelegateBatchTool(ctx, () => [], {});
  const env: any[] = [];
  await tool.execute(
    { background: true, tasks: [{ id: "bt-reject", skill: "co-fixer", prompt: "后台 reject" }] },
    {
      agent: {
        id: "p-bg-reject",
        session: { header: { delegationDepth: 0 } },
        ctx: { get: (name: string) => (name === "jobs" ? jobs.service : undefined) },
      },
      signal: new AbortController().signal,
      onBatchEvents: (envelope: any) => { env.push(envelope); },
    },
  );
  check("job 已启动", await waitFor(() => jobs.started.length === 1));
  const settled = await jobs.started[0].done;
  check("job 终态 failed（保留失败状态）", settled?.status === "failed");
  check("job detail === 完整原文（未压 200、未加模板）", settled?.detail === LONG_BG);
  check("job detail 保留全部换行", String(settled?.detail).split("\n").length === 5);
  check("job detail 长度 > 500（未被截断）", String(settled?.detail ?? "").length > 500);
}

// ── 用例 7：真实 rejected 路径 —— run.result 直接 reject，原文不被压 200 / 不被折叠 ──
{
  group("用例 7：delegate_batch 后台 job —— run.result reject 的原文回传");
  // 真实宿主错误：多行 + >500 字（旧实现会被 describeFailureDetail 压成单行 200 字）
  const LONG_REJECT = [
    "delegate_batch: 子代理执行失败",
    "provider returned 502: upstream gateway error",
    JSON.stringify({ code: "UPSTREAM", detail: "d".repeat(420) }),
    "    at handler (src/server.ts:42:7)",
    "最后一行：请稍后重试",
  ].join("\n");
  /** run.result 拒绝（延迟一拍 reject：src 会先挂 .catch / markSettled 再 await race） */
  function rejectCtx(sessionQuery?: any): any {
    return {
      logger: { info: () => {}, warn: () => {} },
      llm: { listProviders: () => [], listModels: async () => [] },
      get(name: string) { return name === "sessionQuery" ? sessionQuery : undefined; },
      subagents: {
        async startActivation() {
          return {
            childId: "b-reject",
            messageId: "bm-reject",
            result: new Promise((_resolve, reject) => {
              setTimeout(() => reject(new Error(LONG_REJECT)), 0);
            }),
            async dispose() {},
          };
        },
      },
    };
  }

  const jobs = createBackgroundJobsFixture();
  const ctx = rejectCtx();
  jobs.attachToContext(ctx);
  const tool: any = createDelegateBatchTool(ctx, () => [], {});
  const submitted = await jobs.submit(
    tool,
    { tasks: [{ id: "t-reject", skill: "co-fixer", prompt: "会 reject 的任务" }] },
    {
      agent: { id: "p-reject", session: { header: { delegationDepth: 0 } } },
      signal: new AbortController().signal,
    },
  );
  const entry = submitted.results[0];
  check("rejected 任务提交态为 submitted（不伪装 completed/error 终态）", entry?.status === "submitted");
  check("提交回执不含 rejected 完整原文（提交 ≠ 最终结果）", !submitted.text.includes(LONG_REJECT));
  const [outcome] = await jobs.settleAll(submitted);
  check("rejected job 终态仍为失败（failed，不伪装 completed）", outcome?.status === "failed");
  check("rejected 的 detail 就是完整原 message（不再压成单行 200 字）", outcome?.detail === LONG_REJECT);
  check("rejected 的 detail 保留全部换行", String(outcome?.detail).split("\n").length === 5);
  check("rejected 的 detail 长度 > 500（未被截断）", String(outcome?.detail ?? "").length > 500);

  // rejected + 子会话里有终止原因 → 会话原文优先（与失败出口同一优先级）
  const sq = makeSessionQuery([{ seq: 1, type: "error", data: { message: RAW } }]);
  const jobs2 = createBackgroundJobsFixture();
  const ctx2 = rejectCtx(sq.service);
  jobs2.attachToContext(ctx2);
  const tool2: any = createDelegateBatchTool(ctx2, () => [], {});
  const submitted2 = await jobs2.submit(
    tool2,
    { tasks: [{ id: "t-reject2", skill: "co-fixer", prompt: "会 reject 的任务" }] },
    {
      agent: { id: "p-reject2", session: { header: { delegationDepth: 0 } } },
      signal: new AbortController().signal,
    },
  );
  check("子会话兜底提交回执不含会话原文", !submitted2.text.includes(RAW));
  const [outcome2] = await jobs2.settleAll(submitted2);
  check("rejected 时子会话最后可见原文优先（覆盖 generic reject message）",
    outcome2?.status === "failed" && outcome2?.detail === RAW);
  check("rejected 时读取的是 run.id", sq.calls[0] === "b-reject");
}

// ── 用例 8：极小总预算 —— 成功段被裁，失败原文仍原样保留 ──
{
  group("用例 8：极小 resultBudget 下后台成功段被裁、失败 job detail 仍原样");
  const LONG_FAIL = "失败原文第一行\n" + "q".repeat(600) + "\n最后一行";
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    subagents: {
      async startActivation(spec: any) {
        const promptText = (Array.isArray(spec?.prompt) ? spec.prompt : [])
          .map((block: any) => String(block?.text ?? "")).join("\n");
        if (promptText.includes("成功任务")) {
          return {
            childId: "ok-small", messageId: "okm", async dispose() {},
            result: Promise.resolve({ output: [{ type: "text", text: "成功正文-" + "s".repeat(900) }], stopReason: "completed" }),
          };
        }
        return {
          childId: "fail-small", messageId: "fm", async dispose() {},
          result: Promise.resolve({ output: [], stopReason: "error", diagnostic: LONG_FAIL }),
        };
      },
    },
  };
  // 两档都压到 MIN_BUDGET_CHARS(=200)：任务级预算真实裁剪成功正文，总串预算配置仍在
  const jobs = createBackgroundJobsFixture();
  jobs.attachToContext(ctx);
  const tool: any = createDelegateBatchTool(ctx, () => [], {
    resultBudget: { batchTaskMaxChars: 200, batchTotalMaxChars: 200 },
  });
  const submitted = await jobs.submit(
    tool,
    {
      tasks: [
        { id: "t-ok", skill: "co-fixer", prompt: "成功任务" },
        { id: "t-fail", skill: "co-fixer", prompt: "失败任务" },
      ],
    },
    {
      agent: { id: "p-small", session: { header: { delegationDepth: 0 } } },
      signal: new AbortController().signal,
    },
  );
  check("两个任务均以 submitted 提交（提交回执不含任务正文/终态）",
    submitted.jobs.length === 2 && submitted.results.length === 2
    && submitted.results.every((r: any) => r?.status === "submitted"));
  check("提交回执不含成功正文省略标记/失败原文（预算在结算阶段生效）",
    !submitted.text.includes("…[已省略") && !submitted.text.includes(LONG_FAIL));
  check("提交回执统计行不被裁剪，且不报前台完成进度",
    submitted.text.includes("并发 2 个子代理") && submitted.text.includes("已提交 2/2 个独立后台 job")
    && !submitted.text.includes("1/2 完成"));
  const outcomes = await jobs.settleAll(submitted);
  const okOutcome = outcomes.find((o) => o?.status === "completed");
  const failOutcome = outcomes.find((o) => o?.status === "failed");
  check("两个 job 各自给出唯一终态（1 completed + 1 failed）",
    outcomes.length === 2 && outcomes.filter((o) => o?.status === "completed").length === 1
    && outcomes.filter((o) => o?.status === "failed").length === 1);
  check("构造前提：成功段被任务预算真实裁剪过（job result 含省略标记）",
    String(okOutcome?.result ?? "").includes("…[已省略"));
  check("极小总预算下失败 job 终态为 failed（状态由 job.status 表达，无前台失败段模板）",
    failOutcome?.status === "failed"
    && !String(failOutcome?.detail).includes("## 失败/错误任务")
    && !String(failOutcome?.detail).includes("状态: failed"));
  check("极小总预算下失败 job detail 仍带完整原文（>500 字、多行，不被总预算吞掉）",
    stripDeliverableReceipts(failOutcome?.detail) === LONG_FAIL && stripDeliverableReceipts(failOutcome?.detail).split("\n").length === 3
    && String(failOutcome?.detail).length > 500);
}

// ── 用例 9：真实 reject 路径（前台 delegate）—— 宿主 generic 概括 + 子会话末尾 terminal error ──
// 审查证实：delegate.ts 运行期 reject 原先直接 `throw error`，宿主那句概括（stopped with reason …）
// 会盖掉子会话末尾真正的终止原因；run 此刻仍存活，必须先用同一 helper 取末尾公开原文再释放。
{
  group("用例 9：前台 delegate —— run.result reject 不吞会话末尾 error");
  const GENERIC = 'delegate: subagent stopped with reason "error" after 0 retry(ies) partial: 旧片段';
  const STALE = "旧的 assistant 片段（前台，不得当作终止原因）";
  const sq = makeSessionQuery([
    {
      seq: 1, type: "assistant/message", data: {
        message: { role: "assistant", content: [{ type: "text", text: STALE }] },
      },
    },
    { seq: 2, type: "error", data: { message: RAW } },
  ]);
  const rejectRun = (id: string) => () => ({
    id,
    result: new Promise((_resolve, reject) => { setTimeout(() => reject(new Error(GENERIC)), 0); }),
    dispose() {},
  });

  const tool: any = createDelegateTool(makeDelegateCtx(rejectRun("child-generic"), sq.service), () => [],
    { delegateRetry: { maxRetries: 0 } });
  let err: any = null;
  try {
    await tool.execute({ skill: "co-fixer", prompt: "任务", background: false }, makeExec());
  } catch (error) { err = error; }
  check("仍抛错（失败状态保留，不伪装成功）", err instanceof Error);
  check("Error.message === 子会话末尾 terminal error", err?.message === RAW);
  check("旧 assistant 片段不遮末尾 error", !String(err?.message).includes(STALE));
  check("Error.message 不含 generic 概括", !String(err?.message).includes("stopped with reason")
    && !String(err?.message).includes("partial:"));
  check("metadata 保留：cause.stopReason === error", err?.cause?.stopReason === "error");
  check("metadata 保留：cause.failureSource === session", err?.cause?.failureSource === "session");
  check("metadata 保留：cause.childSessionId === run.id", err?.cause?.childSessionId === "child-generic");
  check("metadata 保留：cause.hostError === 宿主概括原文", err?.cause?.hostError === GENERIC);
  check("metadata 保留：cause.skill", err?.cause?.skill === "co-fixer");
  check("读取的是 run.id（childId）", sq.calls[0] === "child-generic");

  // 反例：无 sessionQuery 时原样上抛（不伪造、不改写、不引入新 cause）
  const tool2: any = createDelegateTool(makeDelegateCtx(rejectRun("child-generic-2")), () => [],
    { delegateRetry: { maxRetries: 0 } });
  let err2: any = null;
  try {
    await tool2.execute({ skill: "co-fixer", prompt: "任务", background: false }, makeExec());
  } catch (error) { err2 = error; }
  check("无会话通道时原 message 原样上抛", err2?.message === GENERIC);
  check("无会话通道时不新增 cause（旧行为不变）", err2?.cause === undefined);

  // 归因保护：父轮已中止时，会话里的旧 assistant 片段不得替代中止归因（原样上抛、不再读会话）
  const abortedAc = new AbortController();
  abortedAc.abort();
  const tool3: any = createDelegateTool(makeDelegateCtx(rejectRun("child-generic-3"), sq.service), () => [],
    { delegateRetry: { maxRetries: 0 } });
  const callsBefore = sq.calls.length;
  let err3: any = null;
  try {
    await tool3.execute({ skill: "co-fixer", prompt: "任务", background: false }, makeExec({ signal: abortedAc.signal }));
  } catch (error) { err3 = error; }
  check("已中止时原样上抛（旧 assistant 片段不替代 abort 归因）", err3?.message === GENERIC);
  check("已中止时不读子会话（不新增 readSession）", sq.calls.length === callsBefore);
}

// ── 用例 10：真实 reject 路径（后台 delegate_batch job）—— job.done reject 同样不得只留 message ──
// 审查证实：batch.ts 后台 job.done 的 reject 分支只取 error.message；宿主 generic reject 时
// 子会话末尾的真实 error 会漏。修复点是 runBackgroundTask 的 reject 收口（activeRun 仍存活时读取）。
{
  group("用例 10：后台 delegate_batch —— job.done reject 不吞会话末尾 error");
  const GENERIC = 'delegate_batch: subagent stopped with reason "error" after 0 retry(ies) partial: stale';
  const STALE = "旧的 assistant 片段（后台，不得当作终止原因）";
  const sq = makeSessionQuery([
    {
      seq: 1, type: "assistant/message", data: {
        message: { role: "assistant", content: [{ type: "text", text: STALE }] },
      },
    },
    { seq: 2, type: "error", data: { message: RAW } },
  ]);
  const jobs = makeJobsService();
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    get(name: string) { return name === "sessionQuery" ? sq.service : undefined; },
    subagents: {
      async startActivation() {
        return {
          childId: "bg-generic", messageId: "bgm-generic", async dispose() {},
          result: new Promise((_resolve, reject) => { setTimeout(() => reject(new Error(GENERIC)), 0); }),
        };
      },
    },
  };
  const tool: any = createDelegateBatchTool(ctx, () => [], {});
  const env: any[] = [];
  await tool.execute(
    { background: true, tasks: [{ id: "bt-generic", skill: "co-fixer", prompt: "后台 reject" }] },
    {
      agent: {
        id: "p-bg-generic",
        session: { header: { delegationDepth: 0 } },
        ctx: { get: (name: string) => (name === "jobs" ? jobs.service : undefined) },
      },
      signal: new AbortController().signal,
      onBatchEvents: (envelope: any) => { env.push(envelope); },
    },
  );
  check("job 已启动", await waitFor(() => jobs.started.length === 1));
  const settled = await jobs.started[0].done;
  check("job 终态 failed（保留失败状态）", settled?.status === "failed");
  check("job detail === 子会话末尾 terminal error", settled?.detail === RAW);
  check("job detail 不含 generic 概括", !String(settled?.detail).includes("stopped with reason")
    && !String(settled?.detail).includes("partial:"));
  check("旧 assistant 片段不遮末尾 error", !String(settled?.detail).includes(STALE));
  check("读取的是 run.id（childId）", sq.calls[0] === "bg-generic");

  // 反例：无会话通道时仍按原 message 结算（不伪造、不截断）
  const jobs2 = makeJobsService();
  const ctx2: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    subagents: {
      async startActivation() {
        return {
          childId: "bg-generic-2", messageId: "bgm-generic-2", async dispose() {},
          result: new Promise((_resolve, reject) => { setTimeout(() => reject(new Error(GENERIC)), 0); }),
        };
      },
    },
  };
  const tool2: any = createDelegateBatchTool(ctx2, () => [], {});
  await tool2.execute(
    { background: true, tasks: [{ id: "bt-generic-2", skill: "co-fixer", prompt: "后台 reject 无会话通道" }] },
    {
      agent: {
        id: "p-bg-generic-2",
        session: { header: { delegationDepth: 0 } },
        ctx: { get: (name: string) => (name === "jobs" ? jobs2.service : undefined) },
      },
      signal: new AbortController().signal,
      onBatchEvents: () => {},
    },
  );
  check("第二个 job 已启动", await waitFor(() => jobs2.started.length === 1));
  const settled2 = await jobs2.started[0].done;
  check("无会话通道时 job detail === 原 message（旧行为不变）", settled2?.detail === GENERIC);
}

console.log("");
const allOk = fail === 0;
console.log(`结果: ${pass} PASS / ${fail} FAIL`);
console.log(allOk ? "✅ 全部 PASS" : "❌ 存在 FAIL");
process.exit(allOk ? 0 : 1);
