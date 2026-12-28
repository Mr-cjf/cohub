// test/route-wiring.ts —— 整合接线（a/b/c）的针对性门禁。
//
// 覆盖：
//   A. 接线 a（RouteReceiptLedger 入工具）：
//      · 服务常量 COHUB_ROUTE_RECEIPTS_SERVICE / RouteReceiptSink / recordRouteReceipt 的容错契约；
//      · delegate 前台：回执带 dispatchId + attempt 入账（无 taskId → 按 dispatchId 记账）；
//      · delegate 后台：pending 回执按 taskId + attempt=1 记 selected，运行完的 confirmed 回执按
//        同一 taskId + attempt + dispatchId 严格升级（attempts 不重复计）；
//      · delegate_batch 前台：每任务各自 dispatchId + attempt 入账（不串号）；后台：pending → confirmed 升级；
//      · 台账准入：带 taskId 缺 attempt → INVALID_ATTEMPT；旧 attempt 迟到 → STALE_ATTEMPT。
//   B. 接线 b（S7「两工具 fallback registry 无 publish」）：
//      · resolveBackgroundPublisher：ctx.get / ctx.cohubLifecycle / ctx.reflect.get 三种通道 + ingest 抛错隔离；
//      · getFallbackBackgroundRegistry：同 ctx 共享同一实例（list/stats/on 可对账）；ctx 有 lifecycle 时补等价
//        publish（background/* 事件进 lifecycle.ingestBackgroundEvent）；没有 lifecycle 时 warn 留痕但照常工作；
//      · 端到端：未注入 backgroundTasks 的 delegate 与 delegate_batch 落在同一张共享控制表（不再各建孤立实例）。
//   C. 接线 c：index.ts 源码断言 —— routeReceipts 实例化 / provide / dispose / 两工具传参，以及批2/3 的
//      backgroundTasks / lifecycle / background-notices / delegate_control 接线在合并后仍完整。
//
// 用法：node test/route-wiring.ts（node >= 24 类型剥离；离线、不写盘、不触网络）。
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createDelegateTool } from "../src/delegate.ts";
import type { SkillRouteConfig } from "../src/delegate.ts";
import { createDelegateBatchTool } from "../src/delegate_batch.ts";
import { getFallbackBackgroundRegistry, resolveBackgroundPublisher } from "../src/background-tasks.ts";
import { COHUB_LIFECYCLE_SERVICE } from "../src/lifecycle.ts";
import { COHUB_BACKGROUND_HANDOFF_SERVICE } from "../src/background-handoff.ts";
import {
  BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS,
  BACKGROUND_HANDOFF_NOTICE_MAX_RETAINED,
  BACKGROUND_HANDOFF_NOTICE_RETENTION_MS,
  BACKGROUND_HANDOFF_NOTICE_RETRY_INTERVAL_MS,
  BACKGROUND_HANDOFF_NOTICE_RETRY_MAX_INTERVAL_MS,
  COHUB_BACKGROUND_HANDOFF_NOTICES_SERVICE,
} from "../src/background-notice.ts";
import {
  COHUB_ROUTE_RECEIPTS_SERVICE,
  RouteReceiptLedger,
  recordRouteReceipt,
} from "../src/route-receipt.ts";
import type { RouteReceipt } from "../src/route-receipt.ts";
import { makeToolRunContext, makeSessionHeader, makeSessionId } from "./types/test-stubs.ts";
import { createBackgroundJobsFixture } from "./helpers/background-batch.ts";

let pass = 0;
let fail = 0;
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
  if (cond) pass++;
  else fail++;
}
function group(title: string): void {
  console.log("===== " + title + " =====");
}

const ROUTED: SkillRouteConfig[] = [{ name: "co-fixer", provider: "pa", model: "m1" } as SkillRouteConfig];

interface StubOptions {
  providers?: string[];
  models?: Record<string, string[]>;
  headerFor?: (spec: any, childId: string) => Record<string, unknown> | undefined;
  /** 生命周期服务的挂载通道：get / prop（ctx.cohubLifecycle）/ reflect（ctx.reflect.get） */
  withLifecycle?: "get" | "prop" | "reflect";
  respond?: (attemptNo: number) => any;
}

/** 本地桩：subagents.startActivation / jobs / sessions / 可选 cohubLifecycle；不触网络、不读盘。 */
function makeStubCtx(options: StubOptions = {}) {
  const spawned: any[] = [];
  const logs: string[] = [];
  const warns: string[] = [];
  const jobs: Array<{ id: string; done: any; cancel: any }> = [];
  const sessions: Record<string, any> = {};
  const events: any[] = [];
  const listeners: Array<(session: any, event: any) => void> = [];
  const lifecycle = {
    ingestBackgroundEvent(event: any) {
      events.push(event);
      return true;
    },
    subscribeBackground() {
      return () => { /* 本测试不订阅通知中继 */ };
    },
  };
  const sessionsService = {
    get(id: string) {
      return sessions[id];
    },
  };
  const jobsService = {
    start(input: any): string {
      const id = "job" + (jobs.length + 1);
      const handle: any = typeof input?.run === "function" ? input.run() : undefined;
      jobs.push({ id, done: handle?.done, cancel: handle?.cancel });
      return id;
    },
  };
  const ctx: any = {
    logger: {
      info(message: string) { logs.push(String(message)); },
      warn(message: string) { logs.push(String(message)); warns.push(String(message)); },
    },
    llm: {
      listProviders: () => (options.providers ?? ["pa", "pb"]).map((id) => ({ id })),
      async listModels(provider: string) {
        return (options.models?.[provider] ?? ["m1"]).map((id) => ({ id, name: id }));
      },
      async resolveModelInfo(provider: string, model: string) {
        return { provider, id: model, name: model };
      },
    },
    subagents: {
      async startActivation(spec: any) {
        spawned.push(spec);
        const childId = "c" + spawned.length;
        const config = options.headerFor !== undefined
          ? options.headerFor(spec, childId)
          : (spec?.agentOptions?.provider === undefined
            ? undefined
            : { provider: spec.agentOptions.provider, model: spec.agentOptions.model });
        if (config !== undefined) {
          sessions[childId] = { id: childId, requestHeader: () => ({ config }) };
        }
        const attemptNo = spawned.length;
        const outcome = options.respond !== undefined
          ? options.respond(attemptNo)
          : { output: [{ type: "text", text: "OK" }], stopReason: "completed" };
        const result = Promise.resolve(outcome);
        return {
          childId,
          messageId: "m-" + childId,
          result,
          async dispose() {
            delete sessions[childId];
          },
        };
      },
    },
    jobs: jobsService,
    get(name: string) {
      if (name === "sessions") return sessionsService;
      if (name === "jobs") return jobsService;
      if (name === "cohubLifecycle") return options.withLifecycle === "get" ? lifecycle : undefined;
      return undefined;
    },
  };
  if (options.withLifecycle === "prop") ctx.cohubLifecycle = lifecycle;
  if (options.withLifecycle === "reflect") {
    ctx.reflect = { get: (name: string) => (name === "cohubLifecycle" ? lifecycle : undefined) };
  }
  // 观察器通道（RouteEpochObserver.attach 需要 ctx.on）；本测试不广播事件，实际路由走活会话 requestHeader()。
  ctx.on = (_name: string, fn: (session: any, event: any) => void) => {
    listeners.push(fn);
    return () => {
      const at = listeners.indexOf(fn);
      if (at >= 0) listeners.splice(at, 1);
    };
  };
  return { ctx, spawned, logs, warns, jobs, sessions, events, lifecycle };
}

function makeExec(onBatchEvents?: (envelope: any) => void) {
  return makeToolRunContext({
    agent: {
      id: "p-route-wiring",
      session: { header: makeSessionHeader({ delegationDepth: 0, id: makeSessionId("p-route-wiring") }) },
    },
    signal: new AbortController().signal,
    ...(onBatchEvents === undefined ? {} : { onBatchEvents }),
  });
}

function resultOf(envelope: any, index: number): any {
  return envelope?.results?.[index];
}

const HEADER = () => ({ provider: "pa", model: "m1" });
const SAME_PROVIDER = { providers: ["pa"], models: { pa: ["m1"] }, headerFor: HEADER };

// ───────────────────────── A. 接线 a：RouteReceiptLedger 入工具 ─────────────────────────
group("A1. 服务常量 / RouteReceiptSink / recordRouteReceipt 容错");
{
  check("服务常量 COHUB_ROUTE_RECEIPTS_SERVICE === cohubRouteReceipts", COHUB_ROUTE_RECEIPTS_SERVICE === "cohubRouteReceipts");
  check("生命周期服务名 COHUB_LIFECYCLE_SERVICE === cohubLifecycle（与 background-tasks 内部字面量一致）",
    COHUB_LIFECYCLE_SERVICE === "cohubLifecycle");
  check("recordRouteReceipt：无 sink → 安全返回 undefined", recordRouteReceipt(undefined, { phase: "selected", jobId: "j" } as any) === undefined);
  check("recordRouteReceipt：无回执 → 安全返回 undefined", recordRouteReceipt(new RouteReceiptLedger(), undefined) === undefined);
  let threw = false;
  try {
    recordRouteReceipt({ record() { throw new Error("sink 爆炸"); } }, { phase: "selected", jobId: "j" } as any);
  } catch {
    threw = true;
  }
  check("recordRouteReceipt：sink 抛错被吞（观测设施绝不影响派发）", threw === false);

  const ledger = new RouteReceiptLedger();
  const pending = recordRouteReceipt(ledger, { phase: "selected", taskId: "T1", attempt: 1, jobId: "j1" } as any);
  check("recordRouteReceipt 透传台账准入结果（selected 受理）",
    (pending as any)?.accepted === true && ledger.latestFor("T1")?.phase === "selected");
  const upgraded = recordRouteReceipt(ledger, {
    phase: "confirmed", taskId: "T1", attempt: 1, dispatchId: "d1", childId: "c1",
  } as any);
  check("同 attempt 的 selected → confirmed 严格升级被接纳",
    (upgraded as any)?.accepted === true && ledger.latestFor("T1")?.dispatchId === "d1" && ledger.latestFor("T1")?.phase === "confirmed");
  recordRouteReceipt(ledger, { phase: "confirmed", taskId: "T1", attempt: 2, dispatchId: "d2", childId: "c2" } as any);
  const stale = recordRouteReceipt(ledger, {
    phase: "confirmed", taskId: "T1", attempt: 1, dispatchId: "d1", childId: "c1",
  } as any);
  check("旧 attempt 迟到回执 → STALE_ATTEMPT 拒收（不串绑到新 attempt）",
    (stale as any)?.accepted === false && (stale as any)?.code === "STALE_ATTEMPT", stale);
  const noAttempt = recordRouteReceipt(ledger, { phase: "selected", taskId: "T9", jobId: "j9" } as any);
  check("带 taskId 缺 attempt → INVALID_ATTEMPT 拒收", (noAttempt as any)?.code === "INVALID_ATTEMPT", noAttempt);
}

group("A2. delegate 前台：成功回执按 dispatchId + attempt 入账");
{
  const ledger = new RouteReceiptLedger();
  const stub = makeStubCtx(SAME_PROVIDER);
  const tool: any = createDelegateTool(stub.ctx, () => ROUTED, { routeReceipts: ledger });
  const text = String(await tool.execute({ skill: "co-fixer", prompt: "前台任务", background: false }, makeExec()));
  const match = /dispatch=([^\s·\]]+)/.exec(text);
  check("前台回执文本带上 dispatch= 与 attempt=1", match !== null && text.includes("attempt=1"), text);
  const receipt: RouteReceipt | undefined = match === null ? undefined : ledger.get(match[1]);
  check("台账按 dispatchId 记到前台成功回执", receipt !== undefined && receipt.phase === "confirmed", receipt);
  check("前台回执带 attempt=1 / childId=c1，且不带 taskId（无控制表任务）",
    receipt?.attempt === 1 && receipt?.childId === "c1" && receipt?.taskId === undefined, receipt);
  const st = ledger.stats();
  check("前台台账计数：accepted=1 / confirmed=1 / attempts=0（仅 dispatchId 路径不计任务 attempt）",
    st.accepted === 1 && st.confirmed === 1 && st.attempts === 0, st);
}

group("A3. delegate 后台：pending(selected, taskId+attempt=1) → 运行完(confirmed, +dispatchId) 同 attempt 升级");
{
  const ledger = new RouteReceiptLedger();
  const stub = makeStubCtx(SAME_PROVIDER);
  const tool: any = createDelegateTool(stub.ctx, () => ROUTED, { routeReceipts: ledger });
  const text = String(await tool.execute({ skill: "co-fixer", prompt: "后台任务", background: true }, makeExec()));
  check("后台提交返回提交通知并带 pending 回执行（job + task + attempt，无 dispatch）",
    text.includes("已在后台启动") && text.includes("job=job1") && text.includes("task=") && text.includes("attempt=1") && !text.includes("dispatch="), text);
  const registry = getFallbackBackgroundRegistry(stub.ctx, stub.ctx.logger);
  const tasks = registry.list();
  check("后台提交：控制表登记 1 个任务且 jobs.start 被调用", tasks.length === 1 && stub.jobs.length === 1, { tasks: tasks.length, jobs: stub.jobs.length });
  const taskId = tasks[0]?.taskId;
  const pending = taskId === undefined ? undefined : ledger.latestFor(taskId);
  check("pending 回执按 taskId + attempt=1 入账：phase=selected / jobId=job1 / 无 dispatchId",
    pending?.phase === "selected" && pending?.attempt === 1 && pending?.jobId === "job1" && pending?.taskId === taskId && pending?.dispatchId === undefined, pending);
  check("pending 阶段计数：attempts=1 / selected=1 / accepted=1",
    ledger.stats().attempts === 1 && ledger.stats().selected === 1 && ledger.stats().accepted === 1, ledger.stats());

  const settled = await stub.jobs[0]?.done;
  check("后台 job 完成", settled?.status === "completed");
  const finalReceipt = taskId === undefined ? undefined : ledger.latestFor(taskId);
  check("运行完的 confirmed 回执按同一 taskId + attempt=1 入账：带 dispatchId / childId=c1",
    finalReceipt?.phase === "confirmed" && typeof finalReceipt?.dispatchId === "string" && finalReceipt?.childId === "c1" && finalReceipt?.attempt === 1, finalReceipt);
  check("台账按 dispatchId 也能查到同一份 confirmed 回执",
    finalReceipt?.dispatchId !== undefined && ledger.get(finalReceipt.dispatchId)?.phase === "confirmed");
  const st = ledger.stats();
  check("同 attempt 升级不重复计 attempts：attempts=1 / selected=1 / confirmed=1 / accepted=2 / duplicates=0",
    st.attempts === 1 && st.selected === 1 && st.confirmed === 1 && st.accepted === 2 && st.duplicates === 0, st);
}

group("A4. delegate_batch 旧 background:false 仍固定后台：各 task 先 pending/selected，job 跑完才按各自 dispatchId 入 confirmed");
{
  const ledger = new RouteReceiptLedger();
  const stub = makeStubCtx(SAME_PROVIDER);
  const jobs = createBackgroundJobsFixture();
  jobs.attachToContext(stub.ctx);
  const tool: any = createDelegateBatchTool(stub.ctx, () => ROUTED, { routeReceipts: ledger });
  const submitted = await jobs.submit(tool, {
    tasks: [
      { id: "t1", skill: "co-fixer", prompt: "任务一" },
      { id: "t2", skill: "co-fixer", prompt: "任务二" },
    ],
    background: false,
  }, makeExec());
  const e0 = resultOf(submitted.envelope, 0);
  const e1 = resultOf(submitted.envelope, 1);
  const pending0 = e0?.routeReceipt;
  const pending1 = e1?.routeReceipt;
  check("旧 background:false 被忽略：两条都提交为独立后台 job（各自 jobId）",
    submitted.jobs.length === 2 && e0?.status === "submitted" && e1?.status === "submitted"
    && typeof e0?.jobId === "string" && typeof e1?.jobId === "string" && e0.jobId !== e1.jobId
    && e0.jobId === submitted.jobs[0]?.jobId && e1.jobId === submitted.jobs[1]?.jobId,
    { e0, e1, jobs: submitted.jobs.map((job) => job.jobId) });
  check("提交条目只带 pending/selected（jobId 对齐、attempt=1，无 dispatchId / childId / actual）",
    pending0?.phase === "selected" && pending1?.phase === "selected"
    && pending0?.jobId === e0?.jobId && pending1?.jobId === e1?.jobId
    && pending0?.attempt === 1 && pending1?.attempt === 1
    && typeof pending0?.taskId === "string" && typeof pending1?.taskId === "string" && pending0.taskId !== pending1.taskId
    && pending0.dispatchId === undefined && pending1.dispatchId === undefined
    && pending0.childId === undefined && pending1.childId === undefined
    && pending0.actual === undefined && pending1.actual === undefined,
    { pending0, pending1 });
  const p0 = typeof pending0?.taskId === "string" ? ledger.latestFor(pending0.taskId) : undefined;
  const p1 = typeof pending1?.taskId === "string" ? ledger.latestFor(pending1.taskId) : undefined;
  check("pending 回执按各自 taskId + attempt=1 入账（selected / jobId，无 dispatchId）",
    p0?.phase === "selected" && p1?.phase === "selected"
    && p0?.jobId === e0?.jobId && p1?.jobId === e1?.jobId
    && p0?.attempt === 1 && p1?.attempt === 1
    && p0?.dispatchId === undefined && p1?.dispatchId === undefined, { p0, p1 });
  const pendingStats = ledger.stats();
  check("pending 台账计数：attempts=2 / selected=2 / confirmed=0 / accepted=2",
    pendingStats.attempts === 2 && pendingStats.selected === 2
    && pendingStats.confirmed === 0 && pendingStats.accepted === 2, pendingStats);

  const outcomes = await jobs.settleAll(submitted);
  check("两个 job 最终 completed 且结果正文各自带 confirmed 实际 pa/m1（不是提交时伪造）",
    outcomes.length === 2 && outcomes.every((outcome) => outcome.status === "completed"
      && String(outcome.result ?? "").includes("confirmed")
      && String(outcome.result ?? "").includes("实际 pa/m1")
      && String(outcome.result ?? "").includes("child=c")), outcomes);
  const r0 = typeof pending0?.taskId === "string" ? ledger.latestFor(pending0.taskId) : undefined;
  const r1 = typeof pending1?.taskId === "string" ? ledger.latestFor(pending1.taskId) : undefined;
  check("job 跑完后按各自 taskId + attempt=1 严格升级 confirmed（dispatchId 互不相同、childId 各自归属）",
    r0?.phase === "confirmed" && r1?.phase === "confirmed"
    && typeof r0?.dispatchId === "string" && typeof r1?.dispatchId === "string" && r0.dispatchId !== r1.dispatchId
    && typeof r0?.childId === "string" && typeof r1?.childId === "string" && r0.childId !== r1.childId
    && r0?.attempt === 1 && r1?.attempt === 1 && r0?.taskId === pending0?.taskId && r1?.taskId === pending1?.taskId,
    { r0, r1 });
  check("台账按各自 dispatchId 也能查到同一份 confirmed 回执",
    r0?.dispatchId !== undefined && r1?.dispatchId !== undefined
    && ledger.get(r0.dispatchId)?.phase === "confirmed" && ledger.get(r1.dispatchId)?.phase === "confirmed"
    && ledger.get(r0.dispatchId)?.taskId === pending0?.taskId && ledger.get(r1.dispatchId)?.taskId === pending1?.taskId);
  const st = ledger.stats();
  check("同 attempt 升级后计数：attempts=2 / selected=2 / confirmed=2 / accepted=4 / duplicates=0",
    st.attempts === 2 && st.selected === 2 && st.confirmed === 2
    && st.accepted === 4 && st.duplicates === 0, st);
}

group("A5. delegate_batch 后台：pending(selected, taskId+attempt=1) → 运行完(confirmed, +dispatchId) 同 attempt 升级");
{
  const ledger = new RouteReceiptLedger();
  const stub = makeStubCtx(SAME_PROVIDER);
  const tool: any = createDelegateBatchTool(stub.ctx, () => ROUTED, { routeReceipts: ledger });
  const envelopes: any[] = [];
  await tool.execute({
    tasks: [{ id: "b1", skill: "co-fixer", prompt: "后台批量任务" }],
    background: true,
  }, makeExec((envelope: any) => envelopes.push(envelope)));
  const entry = resultOf(envelopes[0], 0);
  const pendingFromEntry = entry?.routeReceipt;
  check("后台批量条目 status=submitted，回执 phase=selected 且带 taskId + attempt=1",
    entry?.status === "submitted" && pendingFromEntry?.phase === "selected" && typeof pendingFromEntry?.taskId === "string" && pendingFromEntry?.attempt === 1,
    pendingFromEntry);
  const taskId = pendingFromEntry?.taskId;
  const pending = typeof taskId === "string" ? ledger.latestFor(taskId) : undefined;
  check("pending 回执已按 taskId + attempt=1 入账（selected / jobId）",
    pending?.phase === "selected" && pending?.taskId === taskId && pending?.attempt === 1 && typeof pending?.jobId === "string", pending);
  check("pending 阶段计数：attempts=1 / selected=1 / accepted=1",
    ledger.stats().attempts === 1 && ledger.stats().selected === 1 && ledger.stats().accepted === 1, ledger.stats());

  const settled = await stub.jobs[0]?.done;
  check("后台批量 job 完成", settled?.status === "completed");
  const finalReceipt = typeof taskId === "string" ? ledger.latestFor(taskId) : undefined;
  check("运行完回执按同一 taskId + attempt=1 升级为 confirmed（带 dispatchId + childId）",
    finalReceipt?.phase === "confirmed" && typeof finalReceipt?.dispatchId === "string" && typeof finalReceipt?.childId === "string" && finalReceipt?.attempt === 1,
    finalReceipt);
  const st = ledger.stats();
  check("后台批量台账计数：attempts=1 / selected=1 / confirmed=1 / accepted=2 / duplicates=0",
    st.attempts === 1 && st.selected === 1 && st.confirmed === 1 && st.accepted === 2 && st.duplicates === 0, st);
}

// ───────────────────────── B. 接线 b：S7 fallback 可对账 ─────────────────────────
group("B1. resolveBackgroundPublisher：三种解析通道 + ingest 抛错隔离");
{
  const calls: any[] = [];
  const lifecycle = {
    ingestBackgroundEvent(event: any) {
      calls.push(event);
      return true;
    },
  };
  const viaGet = resolveBackgroundPublisher({ get: (name: string) => (name === "cohubLifecycle" ? lifecycle : undefined) });
  check("ctx.get('cohubLifecycle') 解析到 publisher", typeof viaGet === "function");
  viaGet?.({ type: "background/task-created" } as any);
  check("publisher 被调用 → lifecycle.ingestBackgroundEvent 收到事件",
    calls.length === 1 && calls[0]?.type === "background/task-created", calls);
  const viaProp = resolveBackgroundPublisher({ cohubLifecycle: lifecycle });
  check("ctx.cohubLifecycle 属性通道解析到 publisher", typeof viaProp === "function");
  const viaReflect = resolveBackgroundPublisher({
    reflect: { get: (name: string) => (name === "cohubLifecycle" ? lifecycle : undefined) },
  });
  check("ctx.reflect.get('cohubLifecycle', false) 通道解析到 publisher", typeof viaReflect === "function");
  check("解析不到 lifecycle → undefined（不伪造发布）",
    resolveBackgroundPublisher({ get: () => undefined }) === undefined && resolveBackgroundPublisher(undefined) === undefined);
  check("lifecycle 缺失 ingestBackgroundEvent 方法 → undefined",
    resolveBackgroundPublisher({ get: () => ({}) }) === undefined);

  const warns: string[] = [];
  const broken = { ingestBackgroundEvent() { throw new Error("ingest 爆炸"); } };
  const viaBroken = resolveBackgroundPublisher({ get: () => broken }, { warn: (message: string) => warns.push(message) });
  let threw = false;
  try {
    viaBroken?.({ type: "background/task-created" } as any);
  } catch {
    threw = true;
  }
  check("ingest 抛错被吞并 warn 留痕（发布失败不影响控制表）",
    threw === false && warns.some((m) => m.includes("lifecycle 事件发布失败")), warns);
}

group("B2. getFallbackBackgroundRegistry：同 ctx 共享同一实例；无 lifecycle 时 warn 留痕但照常工作");
{
  const warns: string[] = [];
  const bare: any = { logger: { warn: (message: string) => warns.push(message), info: () => {} } };
  const r1 = getFallbackBackgroundRegistry(bare, bare.logger);
  const r2 = getFallbackBackgroundRegistry(bare, bare.logger);
  check("同 ctx 两次获取返回同一实例（共享一张表，可对账）", r1 === r2);
  const other = getFallbackBackgroundRegistry({}, undefined);
  check("不同 ctx 各自独立实例", r1 !== other);
  check("无 lifecycle 时创建即 warn 留痕（自持本地控制表，说明如何对账）",
    warns.length === 1 && warns[0].includes("cohubBackgroundTasks") && warns[0].includes("自持本地控制表"), warns);
  const draft = r1.prepareTask({ origin: "delegate", ownerSessionId: "o1", parentSessionId: "o1", skill: "co-fixer", title: "t" } as any);
  check("自持控制表照常 prepareTask / list / stats",
    draft.taskId.length > 0 && r1.list().length === 1 && r1.stats().active === 1, r1.stats());
  r1.dispose();
}

group("B3. ctx 可解析 lifecycle 时：fallback 控制表补等价 publish（事件进入 background/* 家族）");
{
  const events: any[] = [];
  const lifecycle = {
    ingestBackgroundEvent(event: any) {
      events.push(event);
      return true;
    },
  };
  const host: any = { get: (name: string) => (name === "cohubLifecycle" ? lifecycle : undefined) };
  const registry = getFallbackBackgroundRegistry(host);
  const draft = registry.prepareTask({ origin: "delegate_batch", ownerSessionId: "owner-1", parentSessionId: "owner-1", skill: "co-fixer", title: "事件" } as any);
  await registry.bindJob(draft.taskId, "job-1");
  await registry.bindAttempt(draft.taskId, { attempt: 1, dispatchId: "dispatch-1", childSessionId: "child-1" });
  check("fallback registry 经等价 publish 把 background/* 事件送进 lifecycle.ingestBackgroundEvent",
    events.length > 0 && events.every((e) => typeof e?.type === "string" && e.type.startsWith("background/")), events.map((e) => e?.type));
  check("事件带 taskId + jobId 关联键", events.some((e) => e.taskId === draft.taskId && e.jobId === "job-1"), events[0]);
  registry.dispose();
}

group("B4. S7 端到端：未注入 backgroundTasks 的 delegate / delegate_batch 共享同一 fallback 控制表");
{
  const stub = makeStubCtx(SAME_PROVIDER);
  const delegateTool: any = createDelegateTool(stub.ctx, () => ROUTED, {});
  await delegateTool.execute({ skill: "co-fixer", prompt: "后台单发", background: true }, makeExec());
  const shared = getFallbackBackgroundRegistry(stub.ctx, stub.ctx.logger);
  check("delegate 的后台任务出现在同 ctx 的共享控制表（可见可对账）",
    shared.list().some((t) => t.origin === "delegate"), shared.list().map((t) => t.origin));
  await stub.jobs[0]?.done;
  check("delegate 后台终态在共享表可见（terminal=1）", shared.stats().terminal === 1, shared.stats());

  const batchTool: any = createDelegateBatchTool(stub.ctx, () => ROUTED, {});
  const envelopes: any[] = [];
  await batchTool.execute({
    tasks: [{ id: "sb1", skill: "co-fixer", prompt: "后台批量" }],
    background: true,
  }, makeExec((envelope: any) => envelopes.push(envelope)));
  await stub.jobs[1]?.done;
  const origins = shared.list().map((t) => t.origin);
  check("delegate_batch 的后台任务进入同一张共享表（不是另一份孤立实例）",
    origins.includes("delegate") && origins.includes("delegate_batch") && shared.list().length === 2, origins);
  check("两个工具共享的控制表统计：terminal=2", shared.stats().terminal === 2, shared.stats());
  check("无 lifecycle 的宿主照常走后台（不禁止既有行为），并有 warn 留痕说明自持控制表",
    shared.stats().terminal === 2 && stub.warns.some((m) => m.includes("[cohub background-tasks]") && m.includes("自持本地控制表")),
    stub.warns);
}

group("B5. S7：ctx 带 lifecycle 时工具 fallback 路径的事件真实进入 ingestBackgroundEvent");
{
  const stub = makeStubCtx({ ...SAME_PROVIDER, withLifecycle: "get" });
  const tool: any = createDelegateTool(stub.ctx, () => ROUTED, {});
  await tool.execute({ skill: "co-fixer", prompt: "后台带生命周期", background: true }, makeExec());
  await stub.jobs[0]?.done;
  check("delegate 后台事件经 fallback registry 的等价 publish 进入 lifecycle",
    stub.events.length > 0 && stub.events.every((e) => typeof e?.type === "string" && e.type.startsWith("background/")),
    stub.events.map((e) => e?.type));
  check("已接等价 publish 时不再出现「自持本地控制表」降级警告",
    !stub.warns.some((m) => m.includes("自持本地控制表")), stub.warns);
}

// ───────────────────────── C. 接线 c：index.ts 源码接线断言 ─────────────────────────
group("C. index.ts 接线：routeReceipts（a）+ 批2/3 后台/生命周期/通知中继 + 批5 控制面在合并后完整");
{
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(path.join(here, "../src/index.ts"), "utf8");
  check("导入 RouteReceiptLedger 与 COHUB_ROUTE_RECEIPTS_SERVICE",
    source.includes("import { COHUB_ROUTE_RECEIPTS_SERVICE, RouteReceiptLedger } from \"./route-receipt.ts\";"));
  check("实例化 RouteReceiptLedger", source.includes("const routeReceipts = new RouteReceiptLedger();"));
  check("provide cohubRouteReceipts 服务", source.includes("ctx.provide(COHUB_ROUTE_RECEIPTS_SERVICE, routeReceipts)"));
  check("dispose 时释放台账", source.includes("ctx.effect(() => () => routeReceipts.dispose(), \"cohub: route-receipts\")"));
  const injected = source.match(/^\s+routeReceipts,\s*$/gm) ?? [];
  // 0.16.0：delegate 单发工具已移除，工具面只剩 delegate_batch → 注入点恰 1 处。
  check("唯一派发工具（delegate_batch）的 options 注入 routeReceipts（delegate 已移除）",
    injected.length === 1 && !source.includes("createDelegateTool("), injected.length);
  // 批2 的 backgroundTasks dispose 不再是单行箭头：真实清理体先摘掉 agent/pre-step 中间件（off），
  // 再释放后台控制表。这里按真实 effect 块断言「真实钩子会解除 + 后台表会释放」的绑定与顺序。
  const bgEffectBody = /ctx\.effect\(\(\) => \(\) => \{([\s\S]*?)\}, "cohub: background-tasks"\);/.exec(source)?.[1] ?? "";
  const offBindAt = bgEffectBody.indexOf("const off = removePreStepPauseHook;");
  const offCallAt = bgEffectBody.indexOf("try { off(); } catch { /* 已释放 */ }");
  const bgDisposeAt = bgEffectBody.indexOf("backgroundTasks.dispose();");
  check("批2：backgroundTasks 的 provide 仍在；dispose effect 先解除真实 agent/pre-step 钩子（ctx.on 返回的 off），再释放后台表",
    source.includes("ctx.provide(COHUB_BACKGROUND_TASKS_SERVICE, backgroundTasks)")
    && source.includes("const off = (ctx as any).on(\"agent/pre-step\", candidatePreStepHook);")
    && source.includes("removePreStepPauseHook = () => { try { off(); } catch { /* 已释放 */ } };")
    && bgEffectBody.length > 0
    && offBindAt > -1 && offCallAt > -1 && bgDisposeAt > -1
    && offBindAt < offCallAt && offCallAt < bgDisposeAt, bgEffectBody);
  check("批2/3：lifecycle / background-notices 的 provide 与 dispose 仍在（中继先退订再释放）",
    source.includes("ctx.provide(COHUB_LIFECYCLE_SERVICE, lifecycle)")
    && source.includes("ctx.effect(() => () => lifecycle.dispose(), \"cohub: lifecycle\")")
    && source.includes("ctx.provide(COHUB_BACKGROUND_NOTICES_SERVICE, backgroundNotices)")
    && source.includes("const unsubscribe = lifecycle.subscribeBackground((event) => { backgroundNotices.ingest(event); });")
    && /try \{ unsubscribe\(\); \} catch \{ \/\* 已释放 \*\/ \}\s+backgroundNotices\.dispose\(\);\s+\};\s+\}, "cohub: background-notices"\)/.test(source));
  check("批3：backgroundTasks 的 publish 接到 lifecycle.ingestBackgroundEvent，通知中继订阅 lifecycle.subscribeBackground",
    source.includes("publish: (event) => { lifecycle.ingestBackgroundEvent(event); }")
    && source.includes("lifecycle.subscribeBackground((event) => { backgroundNotices.ingest(event); })"));
  check("S1：通知中继只做台账（创建时不传 deliver、插件内无 on 订阅方），并在源码注释里写明仅台账",
    source.includes("S1「仅台账」") && !/createBackgroundNoticeRelay\(\{[^}]*deliver\s*:/.test(source) && !/backgroundNotices\.on\(/.test(source));
  // continuation 与控制工具共用 effect；finally 保证工具释放抛错时仍清理续作运行时，且不吞工具错误。
  const controlEffectBody = /ctx\.effect\(\(\) => \{\s+const continuations = installContinuationRuntime\(ctx, backgroundTasks\);([\s\S]*?)\}, "cohub\.delegateControl\(\)"\);/.exec(source)?.[1] ?? "";
  check("批5：delegate_control 注入 continuation；dispose 先释放控制工具并在 finally 清理续作，安装失败也清理且重抛",
    controlEffectBody.includes("const control = installDelegateControlTool(ctx, {")
    && controlEffectBody.includes("continuationService: continuations.service,")
    && controlEffectBody.includes("return () => { try { control.dispose(); } finally { continuations.dispose(); } };")
    && /catch \(error\) \{\s+continuations\.dispose\(\);\s+throw error;/.test(controlEffectBody)
    && !source.includes("readEnabled: () => isDelegateControlEnabled")
    && !source.includes("isDelegateControlEnabled")
    && !source.includes("config.delegateControl"), controlEffectBody);
  check("0.17.0：delegate_control 安装不再传开关，Config 中已移除 delegateControl / delegateBackground 键",
    !/delegateControl\s*:/.test(source.slice(source.indexOf("export const Config"), source.indexOf("export { ScheduleConfig")))
    && !/delegateBackground\s*:/.test(source.slice(source.indexOf("export const Config"), source.indexOf("export { ScheduleConfig"))));
  const btLines = source.match(/^\s+backgroundTasks,\s*$/gm) ?? [];
  // 0.16.0：1 处 delegate_batch 工具 + 1 处 delegate_control 安装 = 2；routeReceipts 恰 1 处。
  check("delegate_batch 注入 backgroundTasks（1 处工具 + 1 处 delegate_control 安装 = 2）且 routeReceipts 恰 1 处",
    btLines.length === 2 && (source.match(/^\s+routeReceipts,\s*$/gm) ?? []).length === 1, btLines.length);
  const root = path.join(here, "..");
  const orchestratorMd = readFileSync(path.join(root, "skills/orchestrator.md"), "utf8");
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  const changelog = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
  const batchSource = readFileSync(path.join(here, "../src/delegate_batch.ts"), "utf8");
  check("B1：工具契约 / 提示词 / README 固定后台、必填 tasks、接手可选 fromHandoffId；不要求 background、不自动查结果、不建议 wait:true",
    batchSource.includes("固定后台、不提供前台内联模式")
    && batchSource.includes("旧参数或绕过 schema 传入均忽略并固定后台")
    && batchSource.includes("禁止定时轮询 / 反复 job_output / job_list / 睡眠空转")
    && !batchSource.includes("wait: true") && !batchSource.includes("自动查询") && !batchSource.includes("自动查结果")
    && orchestratorMd.includes("公开参数必填 `tasks`，交接新任务接手可另带顶层 `fromHandoffId`")
    && orchestratorMd.includes("提交即返回 `submitted` + 各自 `jobId`")
    && orchestratorMd.includes("通知已含结果/正文时直接采用，不重复读")
    && orchestratorMd.includes("**禁止**反复 `job_output` / `job_list`")
    && orchestratorMd.includes("顶层必传 `tasks`，交接新任务接手可带 `fromHandoffId`，不传 `background`")
    && /fromHandoffId: \{\s+type: "string",\s+description: "可选，仅主代理裁决（continue\/redirect\/guide）后的接手重派使用/.test(batchSource)
    && readme.includes("`delegate_batch` 对外只公开 `tasks`：每个合法 task 各自注册 1 个独立后台 job")
    && readme.includes("`tasks` 之外还有一个**可选顶层参数 `fromHandoffId`**")
    && readme.includes("移除 `background` 前台选项，只公开 `tasks`")
    && readme.includes("旧 `background` 参数（含 `false`）被忽略，不再有前台内联模式")
    && readme.includes("不建议 `wait: true`")
    && !readme.includes("显式 `background: false` 才前台内联"));
  const release018At = changelog.indexOf("## [0.18.0]");
  const release017At = release018At >= 0 ? changelog.indexOf("## [0.17.0]", release018At + 1) : -1;
  const changelog018 = release018At >= 0 && release017At > release018At ? changelog.slice(release018At, release017At) : "";
  check("B1/S1：CHANGELOG [0.18.0] 记录只后台 / 完成通知口径；仅台账说明同步到 README/CHANGELOG，历史台账保留",
    changelog018.length > 0
    && changelog018.includes("`delegate_batch` 对外仅公开 `tasks`")
    && changelog018.includes("不再要求传 `background`")
    && changelog018.includes("不轮询") && changelog018.includes("不建议 `wait: true`")
    && readme.includes("后台通知仅台账") && changelog.includes("通知中继本版只做台账"));
}

// ───────────────────────── D. 裁决通道第 4 步：交接协调器接线（index.ts）+ M3 有界重试 ─────────────────────────
group("D0. 服务名常量与 M3 有界重试默认策略（直接校验模块导出）");
{
  check("D0.1 交接协调器服务名常量恰为 cohubBackgroundHandoff（主代理发带裁决 steer 时按此名解析）",
    COHUB_BACKGROUND_HANDOFF_SERVICE === "cohubBackgroundHandoff", COHUB_BACKGROUND_HANDOFF_SERVICE);
  // 两个服务名常量都是字面量类型：「互不相同」是这里要守的契约（防两服务名被改成同一个），
  // 但 TS 会把两个字面量类型的直接比较判为无重叠（TS2367）；先各自拓宽为 string 再比较，运行期断言不变。
  const hubServiceName: string = COHUB_BACKGROUND_HANDOFF_SERVICE;
  const noticesServiceName: string = COHUB_BACKGROUND_HANDOFF_NOTICES_SERVICE;
  check("D0.2 私有交接通知服务名仍独立为 cohubBackgroundHandoffNotices（未与交接 hub 服务名混用）",
    noticesServiceName === "cohubBackgroundHandoffNotices"
    && noticesServiceName !== hubServiceName,
    COHUB_BACKGROUND_HANDOFF_NOTICES_SERVICE);
  check("D0.3 M3 默认策略有界：最多 5 次尝试（含首次）/ 自首次失败起保留 15min / 退避 2s 起封顶 30s / 滞留区 64 条",
    BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS === 5
    && BACKGROUND_HANDOFF_NOTICE_RETENTION_MS === 900_000
    && BACKGROUND_HANDOFF_NOTICE_RETRY_INTERVAL_MS === 2_000
    && BACKGROUND_HANDOFF_NOTICE_RETRY_MAX_INTERVAL_MS === 30_000
    && BACKGROUND_HANDOFF_NOTICE_MAX_RETAINED === 64,
    { BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS, BACKGROUND_HANDOFF_NOTICE_RETENTION_MS });
}

group("D. index.ts 交接协调器接线（provide / 订阅 / lifecycle / 卸载清理）与 M3 重试接线源码断言");
{
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(path.join(here, "../src/index.ts"), "utf8");
  check("D1 从 background-handoff 导入服务名常量 COHUB_BACKGROUND_HANDOFF_SERVICE 及创建/投递/事件转换函数",
    /import \{[\s\S]*?COHUB_BACKGROUND_HANDOFF_SERVICE,[\s\S]*?createCohubBackgroundHandoffHub,[\s\S]*?deliverBackgroundHandoffNotice,[\s\S]*?handoffEventToNoticeInput,[\s\S]*?type BackgroundHandoffHub,[\s\S]*?\} from "\.\/background-handoff\.ts";/.test(source));
  check("D2 交接 hub 由 createCohubBackgroundHandoffHub(ctx, ...) 创建，并以服务名常量 COHUB_BACKGROUND_HANDOFF_SERVICE 对外 provide（不是字面量、不是其他名字）",
    source.includes("backgroundHandoffHub = createCohubBackgroundHandoffHub(ctx, {")
    && source.includes("if (typeof ctx.provide === \"function\") ctx.provide(COHUB_BACKGROUND_HANDOFF_SERVICE, backgroundHandoffHub);")
    && !source.includes("ctx.provide(\"cohubBackgroundHandoff\"")
    && !source.includes("ctx.provide('cohubBackgroundHandoff'"));
  check("D3 私有交接通知 notifier 仍以 COHUB_BACKGROUND_HANDOFF_NOTICES_SERVICE provide，deliver 走 deliverBackgroundHandoffNotice(ctx, notice)（owner 私有 inbox）",
    source.includes("ctx.provide(COHUB_BACKGROUND_HANDOFF_NOTICES_SERVICE, backgroundHandoffNotifier)")
    && /deliver: \(notice\) => \{\s+deliverBackgroundHandoffNotice\(ctx, notice\);\s+\},/.test(source));
  const effectMatch = /const hub = backgroundHandoffHub;([\s\S]*?)\}, "cohub: background-handoff"\);/.exec(source);
  const body = effectMatch?.[1] ?? "";
  check("D4 订阅交接事件：hub.subscribe → handoffEventToNoticeInput(event, { summaryBytes: DEFAULT_BACKGROUND_HANDOFF_NOTICE_BYTES }) → notifier.notify；无 owner 的输入不入账",
    body.includes("hub.subscribe((event) => {")
    && body.includes("const input = handoffEventToNoticeInput(event, { summaryBytes: DEFAULT_BACKGROUND_HANDOFF_NOTICE_BYTES });")
    && body.includes("if (input !== undefined) backgroundHandoffNotifier.notify(input);"),
    body);
  check("D5 lifecycle 绑定：lifecycle.subscribeBackground 的返回值作为退订函数保存（offBackground），事件转 hub.observeBackgroundEvent",
    body.includes("const offBackground = lifecycle.subscribeBackground((event) => {")
    && body.includes("hub?.observeBackgroundEvent(event);"),
    body);
  check("D6 会话观察绑定：ctx.on(\"session/event\", ...) 的返回值作为退订函数保存（offSession），事件转 hub.observeSessionEvent(session?.id, event)",
    body.includes("const offSession = typeof ctx.on === \"function\"")
    && body.includes("? ctx.on(\"session/event\", (session: any, event: any) => {")
    && body.includes("hub?.observeSessionEvent(session?.id, event);")
    && body.includes(": undefined;"),
    body);
  const cleanAt = body.indexOf("return () => {");
  const cleanBody = cleanAt >= 0 ? body.slice(cleanAt) : "";
  const steps = [
    "try { offHandoff?.(); } catch { /* 已释放 */ }",
    "try { offBackground(); } catch { /* 已释放 */ }",
    "try { offSession?.(); } catch { /* 已释放 */ }",
    "try { hub?.dispose(); } catch { /* 已释放 */ }",
    "backgroundHandoffNotifier.dispose();",
  ];
  let lastAt = -1;
  let ordered = cleanBody.length > 0;
  for (const step of steps) {
    const at = cleanBody.indexOf(step);
    if (at <= lastAt) { ordered = false; break; }
    lastAt = at;
  }
  check("D7 卸载清理（同一 effect 的 disposer）：先退订 offHandoff → offBackground → offSession，再 hub.dispose() → notifier.dispose()（顺序保证新事件不再进入将释放对象）",
    ordered, cleanBody);
  check("D8 M3 接线：notifier 显式启用 autoRetry 并传入有界策略常量 maxAttempts=BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS / maxRetentionMs=BACKGROUND_HANDOFF_NOTICE_RETENTION_MS（定时器由 notifier unref + dispose 清理）",
    /autoRetry: true,\s+maxAttempts: BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS,\s+maxRetentionMs: BACKGROUND_HANDOFF_NOTICE_RETENTION_MS,\s+\}\);/.test(source)
    && /import \{[\s\S]*?BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS,[\s\S]*?BACKGROUND_HANDOFF_NOTICE_RETENTION_MS,[\s\S]*?createBackgroundHandoffNotifier,[\s\S]*?\} from "\.\/background-notice\.ts";/.test(source),
    source.slice(source.indexOf("createBackgroundHandoffNotifier({"), source.indexOf("createBackgroundHandoffNotifier({") + 900));
  check("D9 既有公开终态台账（background-notices relay）仍独立 provide / ingest / dispose，未被交接 notifier 取代或改动",
    source.includes("ctx.provide(COHUB_BACKGROUND_NOTICES_SERVICE, backgroundNotices)")
    && source.includes("backgroundNotices.ingest(event)")
    && source.includes("const backgroundNotices = createBackgroundNoticeRelay({")
    && !source.includes("backgroundNotices = createBackgroundHandoffNotifier")
    && /try \{ unsubscribe\(\); \} catch \{ \/\* 已释放 \*\/ \}\s+backgroundNotices\.dispose\(\);\s+\};\s+\}, "cohub: background-notices"\)/.test(source));
}

console.log("");
if (fail > 0) {
  console.error(`❌ ${fail} 个断言 FAIL（PASS ${pass} / 共 ${pass + fail}）`);
  process.exit(1);
}
console.log(`✅ route-wiring：${pass} 项断言全部 PASS`);
