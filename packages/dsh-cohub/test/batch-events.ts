// dsh-cohub/test/batch-events.ts —— delegate_batch 的「提交事件 + 后台真实结算」门禁
//
// 公开入口固定后台，onBatchEvents 只是**提交阶段**观测（queued / submitted / skill-error / job-error），
// 终态与最终正文只从真实 job.done 读取（经 test/helpers/background-batch.ts 的 jobs 夹具）。
// 覆盖：
//   ① 成功批：提交回执逐 task 带 submittedAt / startedAt / endedAt / durationMs 与 jobId；
//      真实 job.done 全部 completed 且各自携带子代理正文；事件串 queued→submitted；
//   ② 1 成功 + 1 skill 名写错：写错项不注册 job，提交结果 error + queued→skill-error；
//      成功项照常注册独立 job 并 completed，取消/失败互不污染（同批隔离）；
//   ③ events 约束：每 task ≤5 条、detail ≤120 字符且单行；strict 重写与违约标记由真实
//      spawn 次数 / prompt / job.done 结果证明，不伪造 contract-retry/completed/failed 事件；
//   ④ 预算裁剪：极小 batchTotalMaxChars 只裁 job 最终正文，提交回执的统计行与 jobId 不被裁；
//   ⑤ 无 task 数据（空批次）不发射事件、不注册 job；超过旧上限的 6 任务批次不再按数量拒绝，
//      全部提交、各自注册 job、照常发射 events；
//   ⑥ onBatchEvents 抛错不干扰提交、后台执行与结算。
// 用法：node test/batch-events.ts（node >= 24 类型剥离）
import { createDelegateBatchTool } from "../src/delegate_batch.ts";
import type { SkillRouteConfig } from "../src/delegate.ts";
import {
  createBackgroundJobsFixture,
  type BackgroundJobOutcome,
  type BackgroundJobRecord,
  type BackgroundJobsStubOptions,
} from "./helpers/background-batch.ts";
import { stripDeliverableReceipts } from "./helpers/deliverable.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}
function group(title: string) {
  console.log("===== " + title + " =====");
}

/** 子代理桩的返回形状（只复刻 src 真正读取的字段：output / stopReason / diagnostic） */
type StubOutcome = { output: Array<{ type: string; text: string }>; stopReason: string; diagnostic?: string };

/** 一批的观测结果：提交回执 + 提交期事件包 + 真实 job 记录与结算终态 */
interface BatchRun {
  text: string;
  envelope: any;
  envelopeCount: number;
  spawns: number;
  prompts: string[];
  jobs: BackgroundJobRecord[];
  outcomes: BackgroundJobOutcome[];
}

const COMPLETED = (text: string): StubOutcome => ({ output: [{ type: "text", text }], stopReason: "completed" });

/**
 * 与 test/runtime-0.2.ts 层 3b 同构的 startActivation 桩：
 *  - 校验 spec 顶层双写 parent/prompt（0.2.2-rc.3 只读顶层，缺了必崩在 spawn 前）；
 *  - 记录每次派发的 prompt 全文（用于契约注入/重写断言的旁证）；
 *  - jobs 服务采用公开后台测试夹具：提交与结算分离，结果只来自真实 job.done。
 */
async function runBatch(options: {
  tasks: any[];
  routes?: SkillRouteConfig[];
  config?: any;
  jobsOptions?: BackgroundJobsStubOptions;
  respond: (spawnNo: number) => StubOutcome;
}): Promise<BatchRun> {
  const prompts: string[] = [];
  const envelopes: any[] = [];
  let spawns = 0;
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    subagents: {
      async startActivation(spec: any) {
        spawns += 1;
        if (!spec?.parent || !spec?.prompt) {
          throw new Error("startActivation spec 必须双写顶层 parent/prompt（0.2.2-rc.3 只读 spec.parent）");
        }
        const blocks: any[] = Array.isArray(spec.prompt) ? spec.prompt : [];
        prompts.push(blocks.map((b: any) => String(b?.text ?? "")).join("\n"));
        const outcome = options.respond(spawns);
        return {
          childId: "b" + spawns,
          messageId: "bm" + spawns,
          result: Promise.resolve(outcome),
          async dispose() {},
        };
      },
    },
  };
  const jobs = createBackgroundJobsFixture(options.jobsOptions);
  jobs.attachToContext(ctx);
  const tool: any = createDelegateBatchTool(ctx, () => options.routes ?? [], options.config ?? {});
  const submitted = await jobs.submit(
    tool,
    { tasks: options.tasks },
    {
      agent: { id: "p-batch-events", session: { header: { delegationDepth: 0 } } },
      signal: new AbortController().signal,
      onBatchEvents: (envelope: any) => { envelopes.push(envelope); },
    },
  );
  // 结算阶段：只等真实 job.done（run() 返回的 done），绝不伪造终态或事件。
  const outcomes = await jobs.settleAll(submitted);
  return {
    text: submitted.text,
    envelope: envelopes[0],
    envelopeCount: envelopes.length,
    spawns,
    prompts,
    jobs: submitted.jobs,
    outcomes,
  };
}

const TIMELINE_HEADER = "## task 时间线";

/** 按 taskId 归并事件（确认「每 task ≤5 条」的口径是逐 task，而不是整批总数） */
function eventsByTask(events: any[]): Record<string, any[]> {
  const out: Record<string, any[]> = {};
  for (const e of events) {
    const key = String(e?.taskId);
    (out[key] ??= []).push(e);
  }
  return out;
}

function phasesOf(events: any[]): string[] {
  return events.map(e => String(e?.phase));
}

/** 结果条目时间字段的形态：startedAt / endedAt 为数值，durationMs = endedAt - startedAt */
function hasTiming(entry: any): boolean {
  return typeof entry?.startedAt === "number" && typeof entry?.endedAt === "number"
    && typeof entry?.durationMs === "number"
    && entry.endedAt >= entry.startedAt
    && entry.durationMs === Math.max(0, entry.endedAt - entry.startedAt);
}

/** 成功提交条目额外带 submittedAt（仅表示提交成功时刻，不代表完成） */
function hasSubmitTiming(entry: any): boolean {
  return hasTiming(entry) && typeof entry?.submittedAt === "number";
}

// ── 用例 1：成功批（2 task）——提交字段 + 回执 + 真实 job 结算 ──
{
  group("用例 1：成功批 2 task → 提交回执时间字段 + 事件 queued→submitted + job.done 正文");
  const run = await runBatch({
    tasks: [
      { id: "t-a", skill: "co-fixer", prompt: "任务 A" },
      { id: "t-b", skill: "co-explorer", prompt: "任务 B" },
    ],
    respond: n => COMPLETED("结果正文-" + n),
  });

  check("每个 task 各注册 1 个独立 job（2 个 jobId）",
    run.jobs.length === 2 && run.jobs.every(j => typeof j.jobId === "string" && j.jobId.length > 0));
  check("结算后 spawn 2 次（2 个 task 都真的派发了）", run.spawns === 2);
  const results: any[] = run.envelope?.results ?? [];
  check("提交期结构化结果 2 条且均为 submitted", results.length === 2 && results.every(r => r.status === "submitted"));
  check("每个提交条目都带 startedAt/endedAt/durationMs/submittedAt",
    results.length === 2 && results.every(hasSubmitTiming));
  check("每个提交条目都回显对应 jobId 且与真实注册一致",
    results.length === 2
    && results.every(r => typeof r.jobId === "string" && run.jobs.some(j => j.jobId === r.jobId)));
  check("job.done 全部 completed 且各自携带真实子代理正文",
    run.outcomes.length === 2 && run.outcomes.every(o => o.status === "completed")
    && run.outcomes.some(o => String(o.result ?? "").includes("结果正文-1"))
    && run.outcomes.some(o => String(o.result ?? "").includes("结果正文-2")));

  check("提交回执含后台提交结果与两个 jobId（不把提交当完成）",
    run.text.includes("后台提交结果") && run.text.includes("本次调用不等待结果")
    && run.jobs.every(j => run.text.includes(String(j.jobId))));
  check("提交回执统计行完整（并发 2 个子代理 / 已提交 2/2）",
    run.text.includes("并发 2 个子代理") && run.text.includes("已提交 2/2 个独立后台 job"));
  check("提交回执不含子代理正文（正文只在 job.done）",
    !run.text.includes("结果正文-1") && !run.text.includes("结果正文-2"));
  check("后台回执不再输出前台专属「## task 时间线」", !run.text.includes(TIMELINE_HEADER));

  const events: any[] = run.envelope?.events ?? [];
  check("onBatchEvents 提交期发射 1 次且携带 events", run.envelopeCount === 1 && events.length === 4);
  check("envelope.text 与工具返回文本一致", run.envelope?.text === run.text);
  check("每条事件都有 taskId / phase / at",
    events.every(e => typeof e.taskId === "string" && typeof e.phase === "string" && typeof e.at === "number"));
  const byTask = eventsByTask(events);
  check("逐 task 相位序列 = queued,submitted（终态只来自 job.done）",
    JSON.stringify(phasesOf(byTask["t-a"] ?? [])) === JSON.stringify(["queued", "submitted"])
    && JSON.stringify(phasesOf(byTask["t-b"] ?? [])) === JSON.stringify(["queued", "submitted"]));
  check("queued 事件 detail 回显 skill 名",
    (byTask["t-a"] ?? [])[0]?.detail === "co-fixer" && (byTask["t-b"] ?? [])[0]?.detail === "co-explorer");
  check("submitted 事件 detail 回显对应 jobId 与 skill",
    (byTask["t-a"] ?? [])[1]?.detail === "job " + results.find(r => r.id === "t-a")?.jobId + " · co-fixer"
    && (byTask["t-b"] ?? [])[1]?.detail === "job " + results.find(r => r.id === "t-b")?.jobId + " · co-explorer");
  check("提交期不伪造 completed / failed 终态事件",
    !events.some(e => e.phase === "completed" || e.phase === "failed" || e.phase === "timeout"));
}

// ── 用例 2：1 成功 + 1 skill 名写错 —— 失败隔离，写错项不注册 job ──
{
  group("用例 2：1 成功 + 1 skill 名写错 → 失败项 queued→skill-error，成功 job 独立结算");
  const run = await runBatch({
    tasks: [
      { id: "ok-1", skill: "co-fixer", prompt: "正常任务" },
      { id: "bad-1", skill: "co-fixer-typo", prompt: "写错 skill 的任务" },
    ],
    respond: () => COMPLETED("成功任务的结果正文"),
  });

  check("只注册 1 个 job（写错的 skill 不启动后台 job）", run.jobs.length === 1);
  check("只 spawn 1 次（写错的 skill 不派发）", run.spawns === 1);
  const results: any[] = run.envelope?.results ?? [];
  const okEntry = results.find(r => r.id === "ok-1");
  const badEntry = results.find(r => r.id === "bad-1");
  check("两条结果都在（失败不吞条）", results.length === 2 && okEntry !== undefined && badEntry !== undefined);
  check("失败 task 状态为 error", badEntry?.status === "error");
  check("失败 task 条目也带提交期时间字段",
    hasTiming(badEntry) && badEntry.durationMs >= 0);
  check("失败 task 不携带 jobId", badEntry?.jobId === undefined);
  check("失败 task 的 error 给出合法名单",
    String(badEntry?.error ?? "").includes("可用角色：")
    && String(badEntry?.error ?? "").includes("co-fixer"));
  check("成功 task 提交为 submitted 且带 jobId",
    okEntry?.status === "submitted" && typeof okEntry?.jobId === "string" && okEntry.jobId.length > 0);
  check("成功 task 的时间字段未被失败 task 污染",
    hasSubmitTiming(okEntry));
  check("成功 job.done completed 且正文完整",
    run.outcomes.length === 1 && run.outcomes[0]?.status === "completed"
    && String(run.outcomes[0]?.result ?? "").includes("成功任务的结果正文"));
  check("已提交 job 未被失败项取消", run.jobs.every(j => j.cancelCalls === 0));

  const events: any[] = run.envelope?.events ?? [];
  const byTask = eventsByTask(events);
  const badPhases = phasesOf(byTask["bad-1"] ?? []);
  const okPhases = phasesOf(byTask["ok-1"] ?? []);
  check("失败 task 的事件串含 skill-error", badPhases.includes("skill-error"));
  check("失败 task 的事件串以 queued 起、以 skill-error 止（不走到 submitted）",
    badPhases[0] === "queued" && badPhases[badPhases.length - 1] === "skill-error"
    && !badPhases.includes("submitted"));
  check("成功 task 的事件串为 queued→submitted 且不含 skill-error",
    JSON.stringify(okPhases) === JSON.stringify(["queued", "submitted"]) && !okPhases.includes("skill-error"));
  check("失败 task 的 skill-error detail 回显合法名单且 ≤120 字符",
    String((byTask["bad-1"] ?? [])[1]?.detail ?? "").includes("可用角色：")
    && String((byTask["bad-1"] ?? [])[1]?.detail ?? "").length <= 120);

  check("提交回执同时有已提交段与未提交段，失败项回显 taskId",
    run.text.includes("## 已提交") && run.text.includes("## 未提交（本项失败，未回退前台）")
    && run.text.includes("[ok-1]") && run.text.includes("[bad-1]"));
  check("提交回执不再使用前台专属「## 失败/错误任务」段", !run.text.includes("## 失败/错误任务"));
}

// ── 用例 3：events 约束——每 task ≤5 条、detail ≤120 字符且单行 ──
{
  group("用例 3：events 约束（≤5 条/task、detail ≤120 字符）+ 真实 strict 重写/违约结算");
  // 3a strict 契约重写：真实 spawn 2 次，事件仍在提交期只发 queued→submitted
  const strictValid = JSON.stringify({ changed: ["src/a.ts"], verification: "node test/x.ts 全 PASS" });
  const retryRun = await runBatch({
    tasks: [{ id: "strict-ok", skill: "co-fixer", prompt: "需要 JSON 输出的任务" }],
    routes: [{ name: "co-fixer", outputContract: "strict" }],
    respond: n => COMPLETED(n === 1 ? "我先说明一下，稍后给出结果。" : strictValid),
  });
  check("strict 重写触发第二次派发（spawn=2）", retryRun.spawns === 2);
  const retryEvents: any[] = retryRun.envelope?.events ?? [];
  const retryPhases = phasesOf(retryEvents);
  check("提交期事件串 = queued,submitted（重写不伪造 contract-retry 事件）",
    JSON.stringify(retryPhases) === JSON.stringify(["queued", "submitted"]));
  check("多相位重写下每 task 事件数仍 ≤5", retryEvents.length <= 5);
  check("第二次派发的 prompt 含重写说明", String(retryRun.prompts[1] ?? "").includes("[契约重写]"));
  check("重写后合规：job.done completed、结果正文恰为合规正文（剥掉交付文件回执行）且不带 [契约] 标记",
    retryRun.outcomes.length === 1 && retryRun.outcomes[0]?.status === "completed"
    && stripDeliverableReceipts(retryRun.outcomes[0]?.result) === strictValid
    && !String(retryRun.outcomes[0]?.result ?? "").includes("[契约]"));

  // 3b 仍违约：只重写一次，最终 job 仍 completed 且保留正文并追加 [契约] 违约标记
  const garbage = "依然不是 JSON 的说明文字";
  const stillBadRun = await runBatch({
    tasks: [{ id: "strict-bad", skill: "co-fixer", prompt: "仍然不守契约" }],
    routes: [{ name: "co-fixer", outputContract: "strict" }],
    respond: () => COMPLETED(garbage),
  });
  check("二次违约也只有 2 次派发（绝不第三次）", stillBadRun.spawns === 2);
  const badEvents: any[] = stillBadRun.envelope?.events ?? [];
  check("二次违约提交期事件数 ≤5 且仍只有 queued,submitted",
    badEvents.length <= 5 && JSON.stringify(phasesOf(badEvents)) === JSON.stringify(["queued", "submitted"]));
  const badOutcome = stillBadRun.outcomes[0];
  check("二次违约真实结算：job.done 仍 completed、保留正文并落 [契约] 标记",
    stillBadRun.outcomes.length === 1 && badOutcome?.status === "completed"
    && String(badOutcome?.result ?? "").includes(garbage)
    && String(badOutcome?.result ?? "").includes("[契约]"));
  check("二次违约不伪造 completed 事件（终态只在 job.done）",
    !badEvents.some(e => e.phase === "completed" || e.phase === "failed"));

  // 3c diagnostic 失败：真实 job.done failed 且保留原文；提交期只有 queued→submitted
  const longDiag = "D".repeat(400) + "\n第二行\n第三行";
  const diagRun = await runBatch({
    tasks: [{ id: "diag-1", skill: "co-fixer", prompt: "返回 error" }],
    respond: () => ({ output: [{ type: "text", text: "半成品" }], stopReason: "error", diagnostic: longDiag }),
  });
  const diagEvents: any[] = diagRun.envelope?.events ?? [];
  check("diagnostic 失败提交期事件为 queued→submitted（不伪造 failed 事件）",
    JSON.stringify(phasesOf(diagEvents)) === JSON.stringify(["queued", "submitted"])
    && !diagEvents.some(e => e.phase === "failed"));
  check("diagnostic 失败真实 job.done 以 failed 结算并原样保留 diagnostic 原文",
    diagRun.outcomes.length === 1 && diagRun.outcomes[0]?.status === "failed"
    && String(diagRun.outcomes[0]?.detail ?? "").includes("D".repeat(400))
    && String(diagRun.outcomes[0]?.detail ?? "").includes("第二行"));
  check("失败 job 的 detail 不混入过期半成品",
    !String(diagRun.outcomes[0]?.detail ?? "").includes("半成品"));
  check("提交条目仍带 endedAt/durationMs（失败终态由 job 自身结算）",
    hasSubmitTiming(diagRun.envelope?.results?.[0]));

  // 3d detail 归一真实触发：提交期 job-error 的 400 字符多行错误必须压成 ≤120 字符单行
  const longStartError = "E".repeat(400) + "\n第二行\n第三行";
  const jobErrRun = await runBatch({
    tasks: [{ id: "joberr-1", skill: "co-fixer", prompt: "jobs.start 抛错" }],
    jobsOptions: { failWith: longStartError },
    respond: () => COMPLETED("不该被调用"),
  });
  const jobErrEvents: any[] = jobErrRun.envelope?.events ?? [];
  const jobErrEvent = jobErrEvents.find(e => e.phase === "job-error");
  check("jobs.start 抛错提交期发射 job-error 事件且不注册 job",
    jobErrEvent !== undefined && jobErrRun.jobs.length === 0 && jobErrRun.spawns === 0);
  check("job-error 超长 detail 被截断到 ≤120 字符", String(jobErrEvent?.detail ?? "").length <= 120);
  check("job-error detail 已被压成单行", jobErrEvent !== undefined && !String(jobErrEvent?.detail ?? "").includes("\n"));
  check("job-error 条目落 error 且带提交期时间字段",
    jobErrRun.envelope?.results?.[0]?.status === "error" && hasTiming(jobErrRun.envelope?.results?.[0])
    && String(jobErrRun.envelope?.results?.[0]?.error ?? "").includes("后台 job 启动失败："));

  // 3e 全局不变量：以上所有批次里，任一 task 的事件数 ≤5、任一 detail ≤120
  const suites: any[][] = [retryEvents, badEvents, diagEvents, jobErrEvents];
  const allTasksOk = suites.every(evts => Object.values(eventsByTask(evts)).every(list => list.length <= 5));
  const allDetailOk = suites.every(evts => evts.every(e => e.detail === undefined || String(e.detail).length <= 120));
  check("全部场景：每 task 事件数 ≤5", allTasksOk);
  check("全部场景：detail ≤120 字符", allDetailOk);
}

// ── 用例 4：预算裁剪——只裁 job 最终正文，提交回执统计行与 jobId 完整 ──
{
  group("用例 4：预算裁剪（batchTotalMaxChars 极小）→ 回执不裁、job.done 正文裁剪");
  const run = await runBatch({
    tasks: [
      { id: "big-1", skill: "co-fixer", prompt: "长输出任务 1" },
      { id: "big-2", skill: "co-fixer", prompt: "长输出任务 2" },
    ],
    // 两档都压到 MIN_BUDGET_CHARS(=200)，确保任务级与总串级裁剪都会真的发生
    config: { resultBudget: { batchTaskMaxChars: 200, batchTotalMaxChars: 200 } },
    respond: n => COMPLETED("正文-" + n + "-" + "x".repeat(1200)),
  });

  check("每个 task 各注册 1 个 job 且真实 spawn 2 次", run.jobs.length === 2 && run.spawns === 2);
  check("job.done 均 completed 且预算裁剪确实发生（结果含省略标记与正文头）",
    run.outcomes.length === 2 && run.outcomes.every(o => o.status === "completed"
      && String(o.result ?? "").includes("…[已省略")));
  // 交付文件回执行（`交付文件: <path>（…）\n`）恒在正文之前、不参与预算裁剪：
  // 先剥掉它再断言预算正文被真实裁短（原文 1200+ 字符的长串不得留在结果里）。
  check("较小总预算下结果正文确实被裁短（不含原文长串、保留量远小于原文）",
    run.outcomes.every(o => {
      const kept = stripDeliverableReceipts(o.result);
      return !kept.includes("x".repeat(60)) && kept.length <= 400;
    }));
  check("提交回执不含被裁剪的任务正文（提交与结算分离）",
    !run.text.includes("xxxx") && !run.text.includes("正文-1"));
  check("极小预算下提交回执仍保留统计行与两个 jobId",
    run.text.includes("并发 2 个子代理") && run.text.includes("已提交 2/2 个独立后台 job")
    && run.jobs.every(j => run.text.includes(String(j.jobId))));
  const events: any[] = run.envelope?.events ?? [];
  const byTask = eventsByTask(events);
  check("极小预算下事件仍完整覆盖两个 task 的 queued→submitted",
    JSON.stringify(phasesOf(byTask["big-1"] ?? [])) === JSON.stringify(["queued", "submitted"])
    && JSON.stringify(phasesOf(byTask["big-2"] ?? [])) === JSON.stringify(["queued", "submitted"]));
}

// ── 用例 5：无 task 数据 → 不注册 job、不发射事件 ──
{
  group("用例 5：无 task 数据 → 不注册 job、不发射事件");
  const emptyRun = await runBatch({ tasks: [], respond: () => COMPLETED("不该被调用") });
  check("空批次返回既有占位文案", emptyRun.text === "delegate_batch: 无任务");
  check("空批次不注册 job、不 spawn", emptyRun.jobs.length === 0 && emptyRun.spawns === 0);
  check("空批次不发射 events（无 task 数据）", emptyRun.envelopeCount === 0);
  check("空批次返回文本不含「## task 时间线」", !emptyRun.text.includes(TIMELINE_HEADER));

  // 单批硬上限已取消（缺省 maxParallelBatch=Number.POSITIVE_INFINITY）：6 任务不再按数量拒绝，
  // 全部提交、各自注册独立 job 并真实派发（旧口径「超过上限 → 不注册 job / 不发射 events」已失效）。
  const overRun = await runBatch({
    tasks: Array.from({ length: 6 }, (_v, i) => ({ id: "over-" + i, skill: "co-fixer", prompt: "任务 " + i })),
    respond: n => COMPLETED("超旧上限批次结果-" + n),
  });
  check("超过旧上限（6 任务）不再被拒：回执为提交结果而非分批提示",
    overRun.text.includes("后台提交结果") && overRun.text.includes("本次调用不等待结果")
    && !overRun.text.includes("超过上限"));
  check("6 个任务全部提交：各注册 1 个独立 job、全部 spawn（6 个 job / 6 次派发）",
    overRun.jobs.length === 6 && overRun.spawns === 6);
  check("6 个任务全部 status=submitted 且各自带 jobId",
    (overRun.envelope?.results ?? []).length === 6
    && (overRun.envelope?.results ?? []).every((r: any) =>
      r.status === "submitted" && typeof r.jobId === "string" && overRun.jobs.some(j => j.jobId === r.jobId)));
  check("提交回执统计行完整（并发 6 个子代理 / 已提交 6/6）",
    overRun.text.includes("并发 6 个子代理") && overRun.text.includes("已提交 6/6 个独立后台 job")
    && overRun.jobs.every(j => overRun.text.includes(String(j.jobId))));
  check("6 任务批次照常发射 events（1 次，逐 task queued→submitted）",
    overRun.envelopeCount === 1
    && (() => {
      const byTask = eventsByTask(overRun.envelope?.events ?? []);
      return Object.keys(byTask).length === 6
        && Object.values(byTask).every(list => JSON.stringify(phasesOf(list)) === JSON.stringify(["queued", "submitted"]));
    })());
  check("6 任务批次结算全部 completed 且正文来自各自子代理",
    overRun.outcomes.length === 6 && overRun.outcomes.every(o => o.status === "completed"
      && String(o.result ?? "").includes("超旧上限批次结果-")));
  check("超旧上限批次不含「## task 时间线」", !overRun.text.includes(TIMELINE_HEADER));

  // 反向对照：正常批次必有提交回执/job/事件，结算后结果可达（避免上面的断言空转）
  const controlRun = await runBatch({
    tasks: [{ id: "ctl-1", skill: "co-fixer", prompt: "对照任务" }],
    respond: () => COMPLETED("对照结果"),
  });
  check("对照批次：提交回执含 jobId、事件 queued→submitted、结算 completed 且正文为对照结果",
    controlRun.jobs.length === 1 && controlRun.text.includes(String(controlRun.jobs[0]?.jobId))
    && JSON.stringify(phasesOf(controlRun.envelope?.events ?? [])) === JSON.stringify(["queued", "submitted"])
    && controlRun.envelopeCount === 1
    && controlRun.outcomes[0]?.status === "completed" && String(controlRun.outcomes[0]?.result ?? "").includes("对照结果"));
}

// ── 用例 6：onBatchEvents 观测 hook 抛错不干扰提交与后台执行 ──
{
  group("用例 6：onBatchEvents 抛错 → 提交、派发、结算均不受干扰");
  const prompts: string[] = [];
  let spawns = 0;
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    subagents: {
      async startActivation(spec: any) {
        spawns += 1;
        prompts.push(String((spec?.prompt ?? [])[0]?.text ?? ""));
        return {
          childId: "h" + spawns,
          messageId: "hm" + spawns,
          result: Promise.resolve(COMPLETED("hook 不干扰的结果")),
          async dispose() {},
        };
      },
    },
  };
  const jobs = createBackgroundJobsFixture();
  jobs.attachToContext(ctx);
  const tool: any = createDelegateBatchTool(ctx, () => [], {});
  let threw = false;
  let submitted: any;
  try {
    submitted = await jobs.submit(
      tool,
      { tasks: [{ id: "hook-1", skill: "co-fixer", prompt: "hook 观测失败不应影响执行" }] },
      {
        agent: { id: "p-batch-hook", session: { header: { delegationDepth: 0 } } },
        signal: new AbortController().signal,
        onBatchEvents: () => { throw new Error("hook 观测失败"); },
      },
    );
  } catch {
    threw = true;
  }
  check("hook 抛错未中断工具提交（未向上抛错、回执完整）",
    !threw && submitted?.jobs?.length === 1
    && String(submitted.text).includes(String(submitted.jobs[0]?.jobId)));
  const outcomes = threw || !submitted ? [] : await jobs.settleAll(submitted);
  check("hook 抛错后后台仍真实派发并 completed 结算",
    spawns === 1 && outcomes.length === 1 && outcomes[0]?.status === "completed"
    && String(outcomes[0]?.result ?? "").includes("hook 不干扰的结果"));
}

console.log("");
const allOk = fail === 0;
console.log(`结果: ${pass} PASS / ${fail} FAIL`);
console.log(allOk ? "✅ 全部 PASS" : "❌ 存在 FAIL");
process.exit(allOk ? 0 : 1);
