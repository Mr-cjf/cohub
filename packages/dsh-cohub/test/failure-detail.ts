// dsh-cohub/test/failure-detail.ts —— 「真实错误透传」门禁（describeFailureDetail + 两条失败出口）
//
// 覆盖（对应 src/delegate.ts:999-1014 describeFailureDetail、:2440-2452 失败收口、
//       src/delegate_batch.ts:850 后台失败 detail 原文出口）：
//   ① 单元：对象剥壳（error → errorMessage → failure → message → cause）、Set 防环、
//      空白折叠单行化、>200 字符截断 + 末尾 `…`、空/无文本返回 undefined；
//   ② delegate 端到端：宿主把失败归一成 stopReason="error" 且不产出 diagnostic，
//      只在结算对象上残留 { error } 时 —— 抛出的 Error.message 必须含该原文，
//      cause.diagnostic 带 `subagent error: ` 来源前缀；
//   ③ delegate 端到端：>500 字且多换行的错误 → 单行化、≤200（含末尾 `…`）、不含换行；
//   ④ 公开 delegate_batch 固定后台：submit 只到 submitted（无失败正文）；真实 job.done 以
//      failed + detail 带出同一原文（无来源前缀、无前台 diagnostic/stopReason/失败段模板）；
//   ⑤ 反向对照：无残留错误、无 diagnostic 时不伪造文本（旧行为逐字不变）。
//
// 定位：全部用 test/delegate-p1.ts / test/batch-events.ts 同一套 startActivation 桩驱动；
//       用例 4 经 test/helpers/background-batch.ts 走真实后台提交与 job.done 结算，
//       离线、不触网络、不触用户配置、不写盘。
// 用法：node test/failure-detail.ts（node >= 24 类型剥离）
import { createDelegateTool, describeFailureDetail } from "../src/delegate.ts";
import { createDelegateBatchTool } from "../src/delegate_batch.ts";
import { createBackgroundJobsFixture } from "./helpers/background-batch.ts";
import { stripDeliverableReceipts } from "./helpers/deliverable.ts";
import { makeToolRunContext, makeSessionHeader } from "./types/test-stubs.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}
function group(title: string) {
  console.log("===== " + title + " =====");
}

/** 宿主真实错误样本：并发限流（就是本轮被吞掉的那类文案） */
const RAW_ERROR = "Concurrency limit exceeded for user, please retry later";

/** 与 test/delegate-p1.ts makeCtx 同构的最小桩：只提供 delegate 真正读取的字段。
 *  startImpl 每被调用一次 = 一次 spawn；spec 顶层 parent/prompt 双写校验与真实宿主一致。 */
function makeDelegateCtx(startImpl: () => any) {
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    subagents: {
      async startActivation(spec: any) {
        if (!spec?.parent || !spec?.prompt) {
          throw new Error("startActivation spec 必须双写顶层 parent/prompt（0.2.2-rc.3 只读 spec.parent）");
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
  };
  return ctx;
}

/** delegationDepth: 0 = 主代理（depth guard fail-closed 后桩必须显式声明身份） */
function makeExec() {
  return makeToolRunContext({
    agent: { id: "parent-fd", session: { header: makeSessionHeader({ delegationDepth: 0 }) } },
    signal: new AbortController().signal,
  });
}

/** 跑一次 delegate，返回抛出的 err（成功时抛断言错，避免用例静默通过） */
async function delegateError(outcome: any): Promise<any> {
  const tool = createDelegateTool(makeDelegateCtx(() => ({
    id: "fd-run",
    result: Promise.resolve(outcome),
    dispose() {},
  })), () => [], { delegateRetry: { maxRetries: 0 } });
  try {
    await tool.execute({ skill: "co-fixer", prompt: "任务", background: false }, makeExec());
  } catch (e) {
    return e;
  }
  throw new Error("预期 delegate 抛错，但正常返回了");
}

// ── 用例 1：describeFailureDetail 单元口径 ──
{
  group("用例 1：describeFailureDetail 剥壳 / 单行化 / 截断");
  check("字符串直取", describeFailureDetail(RAW_ERROR) === RAW_ERROR);
  check("Error 实例取 message", describeFailureDetail(new Error(RAW_ERROR)) === RAW_ERROR);
  check("对象剥壳 error 字段", describeFailureDetail({ error: RAW_ERROR }) === RAW_ERROR);
  check("嵌套剥壳（error.message）", describeFailureDetail({ error: { message: RAW_ERROR } }) === RAW_ERROR);
  check("errorMessage 兜底", describeFailureDetail({ errorMessage: RAW_ERROR }) === RAW_ERROR);
  check("failure 兜底", describeFailureDetail({ failure: RAW_ERROR }) === RAW_ERROR);
  check("cause 兜底", describeFailureDetail({ cause: RAW_ERROR }) === RAW_ERROR);

  // 防环：自引用对象不能死循环
  const cyclic: any = {};
  cyclic.error = cyclic;
  check("自引用对象不死循环（返回 undefined）", describeFailureDetail(cyclic) === undefined);
  const two: any = {};
  const other: any = { error: two };
  two.error = other;
  check("互相引用不死循环（返回 undefined）", describeFailureDetail(two) === undefined);

  check("纯空白折叠后为空 → undefined", describeFailureDetail("   \n\t  ") === undefined);
  check("undefined 输入 → undefined", describeFailureDetail(undefined) === undefined);
  check("空对象 → undefined", describeFailureDetail({}) === undefined);

  // 多换行 + 连续空白：一律折成单个空格并去掉首尾
  const multiline = "第一行错误\n\n第二行  细节\t\t第三行";
  check("多换行/多空白折成单空格单行", describeFailureDetail(multiline) === "第一行错误 第二行 细节 第三行");

  // 200 字符边界
  check("恰好 200 字符不截断（无省略号）",
    describeFailureDetail("a".repeat(200)) === "a".repeat(200));
  const long = "b".repeat(201);
  const cut = describeFailureDetail(long);
  check("201 字符截断到 200 + `…`", cut === "b".repeat(200) + "…");
  check("截断结果长度 = 201（200 + 省略号）", String(cut).length === 201);
}

// ── 用例 2：delegate —— 结算对象残留 error → error.message 带原文 ──
{
  group("用例 2：delegate 失败携带 error 载荷 → message 含原文");
  const err = await delegateError({ output: [], stopReason: "error", error: RAW_ERROR });
  const msg = String(err?.message ?? "");
  check("抛错", !!err && err instanceof Error);
  check("Error.message 含原始错误全文", msg.includes(RAW_ERROR));
  check("cause.diagnostic 带来源前缀 subagent error: ",
    err?.cause?.diagnostic === "subagent error: " + RAW_ERROR);
  check("cause.stopReason 仍为纯 error（未被诊断污染）", err?.cause?.stopReason === "error");
  check("message 就是原文本身（剥掉交付文件回执行后不再套 generic 模板）",
    stripDeliverableReceipts(msg) === RAW_ERROR);

  // 另一条真实来源：spawn / result 抛出的原始 err 必须原样上抛（不吞成「stopped with reason」）
  const tool = createDelegateTool(makeDelegateCtx(() => {
    throw new Error(RAW_ERROR);
  }), () => [], { delegateRetry: { maxRetries: 0 } });
  let thrown: any = null;
  try {
    await tool.execute({ skill: "co-fixer", prompt: "任务", background: false }, makeExec());
  } catch (e) { thrown = e; }
  check("spawn 抛错时原错误原样上抛（message 含原文）",
    String(thrown?.message ?? "").includes(RAW_ERROR));
}

// ── 用例 3：delegate —— 超长多行错误被归一 ──
{
  group("用例 3：超长多行错误 → 单行化 + ≤200 含 `…` + 无换行");
  const longError = [
    "Error: provider returned 400",
    "{\"code\":\"Illegal Channel\",\"detail\":\"" + "x".repeat(400) + "\"}",
    "    at handler (src/server.ts:42:7)",
    "    at process (node:internal/process:1:1)",
    "第二段说明：请稍后重试",
  ].join("\n");
  check("样本本身 >500 字且含 5 个换行", longError.length > 500 && (longError.match(/\n/g) ?? []).length === 4);

  const err = await delegateError({ output: [], stopReason: "error", error: longError });
  const diag = String(err?.cause?.diagnostic ?? "");
  const detail = diag.replace(/^subagent error: /, "");
  check("diagnostic 带来源前缀", diag.startsWith("subagent error: "));
  check("detail 长度 ≤201（200 字符 + 省略号）", detail.length <= 201);
  check("detail 以 `…` 收尾（确认被截断而非原样透传）", detail.endsWith("…"));
  check("detail 不含换行符", !detail.includes("\n") && !detail.includes("\r"));
  check("detail 不含连续空白（已单行化）", !/\s{2,}/.test(detail));
  // 新契约：错误出口回传**原文**（不单行化、不截断），结构化归一仍在 cause.diagnostic 里
  check("message 保留原文全文（>500 字，不再截断）",
    String(err?.message ?? "").length > 500);
  check("message 保留原始换行（不折叠堆栈）",
    String(err?.message ?? "").includes("\n"));
  check("message 与原始错误逐字一致", stripDeliverableReceipts(err?.message) === longError);
  check("整条 message 不含 generic 模板",
    !String(err?.message ?? "").includes("stopped with reason"));
}

// ── 用例 4：delegate_batch —— 后台 job detail 带出同一原文 ──
{
  group("用例 4：delegate_batch 后台 job detail 带出同一原文");
  let spawns = 0;
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    subagents: {
      async startActivation(spec: any) {
        spawns++;
        if (!spec?.parent || !spec?.prompt) throw new Error("spec 必须双写顶层 parent/prompt");
        return {
          childId: "b" + spawns,
          messageId: "bm" + spawns,
          // 宿主归一：stopReason="error" 且无 diagnostic，真实原因只在 error 字段上
          result: Promise.resolve({ output: [], stopReason: "error", error: RAW_ERROR }),
          async dispose() {},
        };
      },
    },
  };
  const jobs = createBackgroundJobsFixture();
  jobs.attachToContext(ctx);
  const tool: any = createDelegateBatchTool(ctx, () => [], {});
  const submitted = await jobs.submit(
    tool,
    { tasks: [{ id: "t-fail", skill: "co-fixer", prompt: "会失败的任务" }] },
    {
      agent: { id: "p-fd-batch", session: { header: { delegationDepth: 0 } } },
      signal: new AbortController().signal,
    },
  );
  const entry = submitted.results.find((r: any) => r.id === "t-fail");
  const jobId = String(submitted.jobs[0]?.jobId ?? "");
  check("spawn 1 次", spawns === 1);
  check("提交条目为 submitted（提交态 ≠ 失败/完成终态）", entry?.status === "submitted");
  check("提交回执含 t-fail 与 jobId", submitted.text.includes("t-fail")
    && jobId.length > 0 && submitted.text.includes(jobId));
  check("提交回执不含原始错误全文（提交 ≠ 最终结果）", !submitted.text.includes(RAW_ERROR));
  const [outcome] = await jobs.settleAll(submitted);
  check("job 终态为 failed（stopReason 归一，非 error 出口）", outcome?.status === "failed");
  check("job detail 含原始错误全文", String(outcome?.detail ?? "").includes(RAW_ERROR));
  check("job detail 就是原文（剥掉交付文件回执行后不再拼来源前缀）",
    stripDeliverableReceipts(outcome?.detail) === RAW_ERROR);
  check("失败正文不带前台 diagnostic 来源前缀（后台 detail 为裸原文）",
    !String(outcome?.detail ?? "").startsWith("subagent error: "));
}

// ── 用例 5：反向对照 —— 无残留错误时不伪造文本（旧行为不变） ──
{
  group("用例 5：无错误载荷 → 不伪造 diagnostic");
  const err = await delegateError({ output: [], stopReason: "error" });
  const msg = String(err?.message ?? "");
  check("仍抛错", !!err);
  check("message 不含 diagnostic 字样", !msg.includes("diagnostic"));
  check("cause 不含 diagnostic 字段", err?.cause?.diagnostic === undefined);
  check("无原文时回传兜底说明（含子会话 ID）",
    msg.includes("子会话异常结束，未取得最后内容") && msg.includes("fd-run"));
  check("兜底说明也不套 generic 模板", !msg.includes("stopped with reason"));

  // 有 diagnostic 时优先用宿主原文，不被 error 载荷顶替
  const DIAG = "host produced diagnostic";
  const err2 = await delegateError({ output: [], stopReason: "error", diagnostic: DIAG, error: RAW_ERROR });
  check("宿主 diagnostic 优先", err2?.cause?.diagnostic === DIAG);
  check("上游残留 error 不顶替宿主 diagnostic", !String(err2?.cause?.diagnostic ?? "").includes(RAW_ERROR));
}

// ── 用例 6：脱敏 —— 敏感值掩码，正常错误文本逐字不变 ──
{
  group("用例 6：脱敏（OpenAI 密钥 / Bearer / 键值 / URL）且不误伤");
  const skKey = "sk-abcdefgh12345678";
  const withKey = "provider 400: invalid api key " + skKey + " (retry)";
  const masked = String(describeFailureDetail(withKey));
  check("OpenAI 风格密钥被掩码为 sk-***", masked.includes("sk-***"));
  check("密钥原文不再出现（abcdefgh12345678）", !masked.includes("abcdefgh12345678"));
  check("密钥前后的普通文本保留",
    masked.startsWith("provider 400") && masked.endsWith("(retry)"));

  const bearer = "Authorization: Bearer abc.def-1234567890 rejected";
  const maskedBearer = String(describeFailureDetail(bearer));
  check("Bearer token 被掩码为 Bearer ***", maskedBearer.includes("Bearer ***"));
  check("Bearer token 原文不再出现（1234567890）", !maskedBearer.includes("1234567890"));
  check("Bearer 之外的文本保留", maskedBearer.startsWith("Authorization: Bearer *** rejected"));

  const kv = "request failed: api_key=secretvalue123&model=gpt-4";
  const maskedKv = String(describeFailureDetail(kv));
  check("api_key 保留键名、值变 ***", maskedKv.includes("api_key=***"));
  check("键值形式的原值不再出现（secretvalue123）", !maskedKv.includes("secretvalue123"));
  check("同串里的非敏感参数保留（model=gpt-4）", maskedKv.includes("model=gpt-4"));

  const url = "GET https://api.example.com/v1/chat?key=abcdef123456&x=1 failed";
  const maskedUrl = String(describeFailureDetail(url));
  check("URL 查询串里的 key 值被掩码（?key=***）", maskedUrl.includes("?key=***"));
  check("URL 主机路径与非敏感参数保留",
    maskedUrl.includes("https://api.example.com/v1/chat") && maskedUrl.includes("x=1"));

  // 防误伤：不含敏感词的普通错误必须逐字不变
  check("普通错误逐字不变（Concurrency limit …）", describeFailureDetail(RAW_ERROR) === RAW_ERROR);
  const plainNet = "ECONNREFUSED 127.0.0.1:5432 — connection refused by peer";
  check("普通网络错误逐字不变", describeFailureDetail(plainNet) === plainNet);
  const plainLongWord = "ERR_MODULE_NOT_FOUND: cannot resolve packages/dsh-cohub/src/delegate.ts";
  check("含短横线路径的普通错误逐字不变", describeFailureDetail(plainLongWord) === plainLongWord);

  // 顺序契约：脱敏在单行化之后、截断之前；输出仍 ≤201 且不含明文
  const multilineSecret = "first line\napi_key=secretvalue123\nlast line";
  const maskedMulti = String(describeFailureDetail(multilineSecret));
  check("脱敏后仍单行化（无换行）", !maskedMulti.includes("\n") && !maskedMulti.includes("\r"));
  const longSecret = skKey + " " + "z".repeat(400);
  const longCut = String(describeFailureDetail(longSecret));
  check("脱敏先于截断：>200 输入仍 ≤201 且不含密钥原文",
    longCut.length <= 201 && !longCut.includes("abcdefgh12345678"));
}

console.log("");
const allOk = fail === 0;
console.log(`结果: ${pass} PASS / ${fail} FAIL`);
console.log(allOk ? "✅ 全部 PASS" : "❌ 存在 FAIL");
process.exit(allOk ? 0 : 1);
