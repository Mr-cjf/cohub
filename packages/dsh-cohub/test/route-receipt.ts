// dsh-cohub/test/route-receipt.ts —— 「路由回执」（预选 vs 子会话实际 epoch）的针对性门禁
//
// 契约（对应 src/route-receipt.ts + src/delegate.ts / src/delegate_batch.ts 的接入点）：
//   ① 回执**零 IO、零扫盘**：主通道是派发前安装的 RouteEpochObserver（订阅插件作用域的
//      `session/event`，只留 owned child 自身 request/header 的**折叠快照**，不进原始 header、
//      不持有 session 引用）；兜底才读活会话 `requestHeader()`，但仅在会话仍 live 时可用。
//      从不用 sessionQuery.readSession 全量读盘（用例断言 reads 为空）。
//   ② 捕获时机：rc.5 的 `finishDisposal` 在 `resolve(result)` **之前** `await dispose()`
//      （dsh-subagent/src/manager.ts:1077-1114），所以「result 之后再回读会话」在真实宿主上必然
//      为空。用例 14 用 `releaseBeforeResult` 如实复刻该顺序：有事件总线时观察器仍确认；没有总线
//      （老宿主 / 无事件总线的桩）则如实写「未确认」，绝不拿预选值冒充实际值。
//   ③ **无路由也要展示实际路由**（父会话继承 / 目录回退）：预选缺省时写「预选（未指定） →
//      实际 pa/m1」，而不是静默跳过。零噪音只在「无预选且读不到实际」时成立（不占正文）。
//   ④ 三态严格区分：selected（后台未派发）/ confirmed（实际 provider+model 都有）/ unconfirmed
//      （读不到就写明原因）。绝不把预选值（含真实解析 fallback）冒充成「实际值」。
//   ⑤ 归属按**实际 childId**：批量并发各归各的；strict 契约重写换成 run2 时归到产出正文的那个。
//      fork 子会话的继承前缀由 `inheritedEventCount` 的 seq 护栏排除（用例 15）。
//   ⑥ 严格正文契约（lite/strict + 已登记 schema）：正文保持可解析，回执只进结构化日志，
//      正文里不追加尾段 —— 但不得因此漏报（日志里有）。
//
// 本文件全部用本地桩驱动（`ctx.subagents.startActivation` + `ctx.get("sessions"|"jobs")`）：
// 离线、不触网络、不触用户配置、不写盘、也不真的派子代理。**真实 rc.5 宿主**上的同一契约由
// test/route-receipt-rc5.ts 覆盖（需要 DSH_COHUB_RC5_SDK 指向安装态 rc.5 的 node_modules）。
// 用法：node test/route-receipt.ts（node >= 24 类型剥离）
import { createDelegateTool } from "../src/delegate.ts";
import type { SkillRouteConfig } from "../src/delegate.ts";
import { createDelegateBatchTool } from "../src/delegate_batch.ts";
import { DEFAULT_OUTPUT_CONTRACTS, validateContractText } from "../src/output-contract.ts";
import {
  RouteEpochObserver,
  buildRouteReceipt,
  captureRouteEpoch,
  formatRouteReceipt,
  hasRouteProposal,
  proposalFromRoute,
  renderRouteReceiptLine,
} from "../src/route-receipt.ts";
import type { RouteReceipt } from "../src/route-receipt.ts";
import { makeToolRunContext, makeSessionHeader, makeSessionId } from "./types/test-stubs.ts";
import { createBackgroundJobsFixture } from "./helpers/background-batch.ts";
import { stripDeliverableReceipts } from "./helpers/deliverable.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  // 仅在失败时打印诊断值，避免正常输出被淹没（旧调用只传两参，兼容）。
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

/** live Session 桩：只提供 requestHeader()（回执唯一读取通道）。config 为 undefined → 尚未发请求。 */
function makeLiveSession(config: Record<string, unknown> | undefined, adapterDefaults?: Record<string, unknown>) {
  return {
    requestHeader() {
      if (config === undefined) return undefined;
      return { config, ...(adapterDefaults === undefined ? {} : { adapterDefaults }) };
    },
  };
}

interface StubOptions {
  providers?: string[];
  models?: Record<string, string[]>;
  /** childId 决策：默认按派发顺序（c1 / c2 …），避免并发下依赖调度次序 */
  childIdFor?: (spec: any, index: number) => string;
  /** 子会话 request/header 的 config；默认沿用 spec.agentOptions（模拟宿主把解析结果落实到子会话） */
  headerFor?: (spec: any, childId: string) => Record<string, unknown> | undefined;
  adapterDefaultsFor?: (spec: any, childId: string) => Record<string, unknown> | undefined;
  /** 已存在的活会话（无路由继承 / agents 兜底通道用例） */
  sessions?: Record<string, unknown>;
  /** 子代理结果 reject（宿主原文透传路径） */
  rejectResult?: boolean;
  /** 子代理以 stopReason=error 结算（失败出口） */
  failOutcome?: boolean;
  /** 自定义结算结果（strict 重写用：首版违约、重写合规） */
  respond?: (attemptNo: number) => any;
  /** 不注册 sessions 服务（零噪音回归：宿主没有该服务时的既有行为） */
  withoutSessionsService?: boolean;
  /** 模拟 rc.5 宿主：插件作用域的 `session/event` 总线存在（派发前观察器通道可用）。 */
  eventBus?: boolean;
  /** 连订阅入口都没有（老宿主 / 无事件总线的单测桩）：观察器应缺席，退回活会话兜底。 */
  withoutEventBus?: boolean;
  /** 模拟 rc.5 的 finishDisposal：`result` resolve **之前**会话就被释放（旧实现必然失效的现场）。 */
  releaseBeforeResult?: boolean;
}

function makeStubCtx(options: StubOptions = {}) {
  const spawned: any[] = [];
  const disposed: string[] = [];
  const reads: string[] = [];
  const logs: string[] = [];
  const jobs: Array<{ id: string; done: any; cancel: any }> = [];
  const sessions: Record<string, any> = { ...(options.sessions ?? {}) };

  const sessionsService = {
    get(id: string) {
      return sessions[id];
    },
  };
  // 全量读盘通道：存在但**绝不该被回执使用** —— 用例会断言 reads 为空。
  const sessionQueryService = {
    async readSession(id: string) {
      reads.push(id);
      return { events: [] };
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

  const listeners: Array<(session: any, event: any) => void> = [];
  const emitSessionEvent = (sessionId: string, event: any) => {
    for (const listener of [...listeners]) listener(sessions[sessionId], event);
  };
  const ctx: any = {
    logger: {
      info(message: string) { logs.push(String(message)); },
      warn(message: string) { logs.push(String(message)); },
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
        const childId = options.childIdFor?.(spec, spawned.length) ?? "c" + spawned.length;
        // 宿主在创建子会话时就写入 request/header → 极快完成（同步 resolve）也必须能取到。
        const config = options.headerFor !== undefined
          ? options.headerFor(spec, childId)
          : (spec?.agentOptions?.provider === undefined
            ? undefined
            : { provider: spec.agentOptions.provider, model: spec.agentOptions.model });
        if (config !== undefined) {
          sessions[childId] = {
            ...makeLiveSession(config, options.adapterDefaultsFor?.(spec, childId)),
            id: childId,
            inheritedEventCount: 0,
          } as any;
          // 宿主把每次 commit 广播成 session/event（插件根作用域可见）；种子事件不在此列。
          if (options.eventBus === true) {
            emitSessionEvent(childId, { type: "request/header", seq: 0, data: { header: { config } } });
          }
        }
        const attemptNo = spawned.length;
        const outcome = options.respond !== undefined
          ? options.respond(attemptNo)
          : options.failOutcome === true
            ? { output: [], stopReason: "error" }
            : { output: [{ type: "text", text: "OK" }], stopReason: "completed" };
        // rc.5 的 finishDisposal 在 resolve(result) **之前** await dispose() —— 这里如实复刻，
        // 让「result 之后回读会话」的实现在本用例里必然退化成 unconfirmed。
        const release = () => { delete sessions[childId]; };
        const result = options.rejectResult === true
          ? Promise.resolve().then(() => {
            if (options.releaseBeforeResult === true) release();
            throw new Error("子代理爆炸");
          })
          : Promise.resolve(outcome).then((value: any) => {
            if (options.releaseBeforeResult === true) release();
            return value;
          });
        return {
          childId,
          messageId: "m-" + childId,
          result,
          async dispose() {
            disposed.push(childId);
            // 真实宿主语义：dispose 后该会话不再在内存注册表里 → 事后回读必然失败。
            delete sessions[childId];
          },
        };
      },
    },
    jobs: jobsService,
    get(name: string) {
      if (name === "sessions") return options.withoutSessionsService === true ? undefined : sessionsService;
      if (name === "sessionQuery") return sessionQueryService;
      if (name === "jobs") return jobsService;
      return undefined;
    },
  };
  // rc.5 的 ctx.on("session/event", …) 语义：订阅返回退订函数。
  // withoutEventBus → 连订阅入口都没有（老宿主 / 没有事件总线的单测桩），观察器应缺席。
  if (options.withoutEventBus !== true) {
    ctx.on = (name: string, fn: (session: any, event: any) => void) => {
      if (name !== "session/event") return () => { /* 其它事件本桩不广播 */ };
      listeners.push(fn);
      return () => {
        const at = listeners.indexOf(fn);
        if (at >= 0) listeners.splice(at, 1);
      };
    };
  }
  return { ctx, spawned, disposed, reads, logs, jobs, sessions, listenerCount: () => listeners.length };
}

function makeExec() {
  // delegationDepth: 0 = 主代理（depth guard fail-closed 后，桩必须显式声明身份）
  return makeToolRunContext({
    agent: {
      id: "p-route-receipt",
      session: { header: makeSessionHeader({ delegationDepth: 0, id: makeSessionId("p-route-receipt") }) },
    },
    signal: new AbortController().signal,
  });
}

async function runDelegate(options: StubOptions & { routes: SkillRouteConfig[]; args?: any; skill?: string }) {
  const bucket = makeStubCtx(options);
  const tool: any = createDelegateTool(bucket.ctx, () => options.routes);
  let text: string | undefined;
  let error: any;
  try {
    text = await tool.execute(
      { skill: options.skill ?? "co-fixer", prompt: "测试任务", background: false, ...(options.args ?? {}) },
      makeExec(),
    );
  } catch (thrown) {
    error = thrown;
  }
  return { text, error, ...bucket };
}

async function runBatch(options: StubOptions & { routes: SkillRouteConfig[]; tasks: any[]; args?: any }) {
  const bucket = makeStubCtx(options);
  const jobs = createBackgroundJobsFixture();
  jobs.attachToContext(bucket.ctx);
  const tool: any = createDelegateBatchTool(bucket.ctx, () => options.routes, {});
  const submitted = await jobs.submit(
    tool,
    { tasks: options.tasks, ...(options.args ?? {}) },
    makeToolRunContext({
      agent: {
        id: "p-route-receipt",
        session: { header: makeSessionHeader({ delegationDepth: 0, id: makeSessionId("p-route-receipt") }) },
      },
      signal: new AbortController().signal,
    }),
  );
  return {
    text: submitted.text,
    envelope: submitted.envelope,
    submitted,
    settleAll: () => jobs.settleAll(submitted),
    ...bucket,
  };
}

function resultOf(envelope: any, index: number): any {
  return envelope?.results?.[index];
}

/** 按契约 schema 生成合规样例（独立实现，不复用 src 私有 exampleValue）。 */
function sampleFor(schema: any): any {
  if (schema?.const !== undefined) return schema.const;
  if (Array.isArray(schema?.enum) && schema.enum.length > 0) return schema.enum[0];
  if (Array.isArray(schema?.oneOf) && schema.oneOf.length > 0) return sampleFor(schema.oneOf[0]);
  if (schema?.type === "array") return [sampleFor(schema.items ?? { type: "string" })];
  if (schema?.type === "object" || schema?.properties !== undefined) {
    const out: Record<string, unknown> = {};
    for (const [name, child] of Object.entries(schema.properties ?? {})) out[name] = sampleFor(child);
    return out;
  }
  if (schema?.type === "number") return 1;
  if (schema?.type === "boolean") return true;
  return "示例文本";
}
const EXPLORER_SCHEMA = DEFAULT_OUTPUT_CONTRACTS["co-explorer"]!;
const LEGAL = JSON.stringify(sampleFor(EXPLORER_SCHEMA));

// ---- 用例 1：纯函数契约 ----
{
  group("用例 1：纯函数契约（无归属 → 不生成回执）");
  check("proposalFromRoute(undefined) 为 undefined", proposalFromRoute(undefined) === undefined);
  check("proposalFromRoute({}) 为 undefined", proposalFromRoute({}) === undefined);
  check("空白 provider 被归一为未指定",
    JSON.stringify(proposalFromRoute({ provider: "   ", model: "m1" })) === JSON.stringify({ model: "m1" }));
  check("hasRouteProposal(undefined) 为 false", hasRouteProposal(undefined) === false);
  check("formatRouteReceipt(undefined) 为空串", formatRouteReceipt(undefined) === "");
  check("buildRouteReceipt(无归属) 为 undefined", buildRouteReceipt({}) === undefined);
  check("buildRouteReceipt(无预选无实际) 为 undefined",
    buildRouteReceipt({ childId: "c1", capture: { detail: "x" } }) === undefined);
  check("合规样例本身通过契约校验（用例 11 的前置条件）",
    validateContractText(LEGAL, EXPLORER_SCHEMA).ok === true);
}

// ---- 用例 2：captureRouteEpoch 同步零 IO，读不到只写原因 ----
{
  group("用例 2：captureRouteEpoch 三态 + 读不到时如实写原因");
  const bucket = makeStubCtx();
  const ctx = bucket.ctx;

  // (a) 活会话有 header（含适配器默认项）
  const good = { requestHeader: () => ({ config: { provider: "pb", model: "m2" }, adapterDefaults: { maxTokens: true } }) };
  bucket.sessions["c-good"] = good;
  const capture = captureRouteEpoch(ctx, undefined, "c-good");
  check("有 header → 取到实际 provider", capture.actual?.provider === "pb");
  check("有 header → 取到实际 model", capture.actual?.model === "m2");
  check("有 header → 保留适配器默认标记", capture.actual?.adapterDefaults?.maxTokens === true);
  check("有 header → 无 detail", capture.detail === undefined);
  check("全量读盘通道一次都没被调用", bucket.reads.length === 0);

  // (b) 会话里还没有 header：只描述观察到的事实，不替宿主断言「请求没发出」（因果不可证）
  bucket.sessions["c-noheader"] = makeLiveSession(undefined);
  const noHeader = captureRouteEpoch(ctx, undefined, "c-noheader");
  check("尚未 request/header → 无 actual", noHeader.actual === undefined);
  check("尚未 request/header → 原因写「尚未记录 request/header」",
    String(noHeader.detail ?? "").includes("尚未记录 request/header"));
  check("尚未 request/header → 不作「请求未发出」的因果断言",
    !String(noHeader.detail ?? "").includes("未发出") && !String(noHeader.detail ?? "").includes("没发出"));

  // (c) header 缺 provider（只有 model）：证据照实保留，但整体必须标未确认
  bucket.sessions["c-partial"] = makeLiveSession({ model: "m9" });
  const partial = captureRouteEpoch(ctx, undefined, "c-partial");
  check("header 缺 provider → 实际值只保留已有字段",
    partial.actual?.model === "m9" && partial.actual?.provider === undefined);
  check("header 缺 provider → 原因写明缺字段",
    String(partial.detail ?? "").includes("缺少 provider / model"));
  const partialReceipt = buildRouteReceipt({
    childId: "c-partial",
    selected: proposalFromRoute({ provider: "pa", model: "m9" }),
    capture: partial,
  });
  check("header 缺 provider → 整体未确认（不拿预选补空格位）",
    partialReceipt?.phase === "unconfirmed" && partialReceipt?.actual?.provider === undefined);

  // (d) 读取抛错
  bucket.sessions["c-boom"] = { requestHeader() { throw new Error("header boom"); } };
  const boom = captureRouteEpoch(ctx, undefined, "c-boom");
  check("requestHeader 抛错 → 无 actual", boom.actual === undefined);
  check("requestHeader 抛错 → 原因带原始错误", String(boom.detail ?? "").includes("header boom"));

  // (e) 宿主版本不支持
  bucket.sessions["c-legacy"] = {};
  const legacy = captureRouteEpoch(ctx, undefined, "c-legacy");
  check("无 requestHeader() → 原因写明宿主版本不支持",
    String(legacy.detail ?? "").includes("宿主版本不支持"));

  // (f) 已释放 / id 未知
  const gone = captureRouteEpoch(ctx, undefined, "c-gone");
  check("会话不在注册表 → 原因写明已释放", String(gone.detail ?? "").includes("已释放"));
  // 观察器在、快照没有、会话已释放：只写「未捕获到自身 request/header」，不替宿主断言原因。
  const probed = RouteEpochObserver.attach({ on: () => () => { /* 退订 */ } });
  const goneWithObserver = captureRouteEpoch(ctx, undefined, "c-gone", probed);
  check("有观察器但会话已释放 → 给出「已释放」原因", String(goneWithObserver.detail ?? "").includes("已释放"));
  check("有观察器但会话已释放 → 不作「请求未发出」的因果断言",
    probed !== undefined && !String(goneWithObserver.detail ?? "").includes("未发出"));
  probed?.close();
  const noId = captureRouteEpoch(ctx, undefined, "   ");
  check("childId 未知 → 原因写明无法关联", String(noId.detail ?? "").includes("无法关联"));
  check("以上全部路径都没有读盘", bucket.reads.length === 0);

  // (g) agents 服务的 .session 兜底通道
  const agentBucket: any = {
    get(name: string) {
      if (name !== "agents") return undefined;
      return { get: (id: string) => (id === "c-agent" ? { session: makeLiveSession({ provider: "pc", model: "m3" }) } : undefined) };
    },
  };
  const viaAgent = captureRouteEpoch(agentBucket, undefined, "c-agent");
  check("agents.get(id).session 兜底可读到实际值",
    viaAgent.actual?.provider === "pc" && viaAgent.actual?.model === "m3");
}

// ---- 用例 3：无路由 / 父会话继承 → 仍然展示实际路由（本轮核心契约） ----
{
  group("用例 3：未配路由但有实际值 → 回执照样展示（不再静默跳过）");
  const inherited = await runDelegate({
    providers: ["pa"],
    models: { pa: ["m1"] },
    routes: [],
    headerFor: () => ({ provider: "pa", model: "m1" }),
  });
  check("未配路由 → 回执出现在正文里", String(inherited.text ?? "").includes("[路由回执 child=c1"));
  check("未配路由 → 预选写作「未指定」", String(inherited.text ?? "").includes("预选（未指定）"));
  check("未配路由 → 实际值来自子会话", String(inherited.text ?? "").includes("实际 pa/m1"));
  check("未配路由 → phase=confirmed", String(inherited.text ?? "").includes("confirmed"));
  check("未配路由 → 说明实际值取自子会话",
    String(inherited.text ?? "").includes("未指定 provider/model，实际值取自子会话"));
  check("未配路由 → 正文仍在（回执只追加尾段）", stripDeliverableReceipts(inherited.text).startsWith("OK"));
  check("未配路由 → 全程未读盘", inherited.reads.length === 0);

  // 批量同契约
  const batchInherited = await runBatch({
    providers: ["pa"],
    models: { pa: ["m1"] },
    routes: [],
    headerFor: () => ({ provider: "pa", model: "m1" }),
    tasks: [{ id: "inh", skill: "co-fixer", prompt: "继承路由" }],
  });
  const entry = resultOf(batchInherited.envelope, 0);
  check("批量未配路由 → 仅提交独立后台 job", entry?.status === "submitted" && typeof entry?.jobId === "string");
  check("批量未配路由 → 提交回执 pending/selected，不冒充实际值",
    entry?.routeReceipt?.phase === "selected" && entry?.routeReceipt?.jobId === entry?.jobId
    && entry?.routeReceipt?.actual === undefined && !String(batchInherited.text ?? "").includes("实际 pa/m1"));
  check("批量未配路由 → 未读盘", batchInherited.reads.length === 0);
  const [inheritedOutcome] = await batchInherited.settleAll();
  const inheritedResult = String(inheritedOutcome?.result ?? "");
  check("批量未配路由 → job 最终 completed，结果才确认实际路由 pa/m1",
    inheritedOutcome?.status === "completed" && inheritedResult.includes("confirmed")
    && inheritedResult.includes("实际 pa/m1") && inheritedResult.includes("child=c1"), inheritedOutcome);
  check("批量未配路由 → job 结算后仍未读盘", batchInherited.reads.length === 0);
}

// ---- 用例 4：预选 vs 实际（同名不同供应商 → mismatch=provider） ----
{
  group("用例 4：同模型不同 provider → 回执按子会话实际值");
  const run = await runDelegate({
    providers: ["pa", "pb"],
    models: { pa: ["m1"], pb: ["m1"] },
    routes: [{ name: "co-fixer", provider: "pa", model: "m1" }],
    headerFor: () => ({ provider: "pb", model: "m1" }),
  });
  check("子代理被 spawn（回执不改变派发）", run.spawned.length === 1);
  check("文本含子会话实际 provider（pb）", String(run.text ?? "").includes("实际 pb/m1"));
  check("文本含预选 provider（pa）", String(run.text ?? "").includes("预选 pa/m1"));
  check("文本标注 confirmed", String(run.text ?? "").includes("confirmed"));
  check("文本标注「实际≠预选：provider」", String(run.text ?? "").includes("实际≠预选：provider"));
  check("文本归属 child=c1", String(run.text ?? "").includes("child=c1"));
  check("不伪装成失败/降级", !String(run.text ?? "").includes("未注册") && !String(run.text ?? "").includes("回退"));
  check("未读盘", run.reads.length === 0);
}

// ---- 用例 5：model 改写 + 适配器默认（mismatch 多字段） ----
{
  group("用例 5：实际值区别于预选 → mismatch 如实列出");
  const run = await runDelegate({
    providers: ["pa"],
    models: { pa: ["m1", "m1-mini"] },
    routes: [{ name: "co-fixer", provider: "pa", model: "m1", reasoningEffort: "high", maxTokens: 2048 }],
    headerFor: () => ({ provider: "pa", model: "m1-mini" }),
    adapterDefaultsFor: () => ({ reasoningEffort: true, maxTokens: true }),
  });
  check("文本写实际 model（m1-mini）", String(run.text ?? "").includes("实际 pa/m1-mini"));
  check("文本写预选 model 与控制项",
    String(run.text ?? "").includes("预选 pa/m1（effort=high，maxTokens=2048）"));
  check("mismatch 列出三个字段",
    String(run.text ?? "").includes("实际≠预选：model/reasoningEffort/maxTokens"));
  check("适配器默认项被标注", String(run.text ?? "").includes("适配器默认"));
}

// ---- 用例 6：dispose 竞态（快照必须早于 dispose） ----
{
  group("用例 6：dispose 之后会话已消失 → 只能靠 dispose 前的快照");
  const run = await runDelegate({
    providers: ["pa"],
    models: { pa: ["m1"] },
    routes: [{ name: "co-fixer", provider: "pa", model: "m1" }],
    headerFor: () => ({ provider: "pa", model: "m1" }),
  });
  check("成功路径确实 dispose 了子会话（桩语义）", run.disposed.includes("c1"));
  check("dispose 后注册表里已没有 c1", run.sessions["c1"] === undefined);
  check("回执仍是 confirmed（说明快照早于 dispose）", String(run.text ?? "").includes("confirmed"));
  check("回执仍写着实际 pa/m1", String(run.text ?? "").includes("实际 pa/m1"));
  // 反证：此刻再读（旧实现的错误时机）必然退化为 unconfirmed
  const late = captureRouteEpoch(run.ctx, undefined, "c1");
  check("事后回读 → 已释放（证明「完成后再查」不可行）",
    late.actual === undefined && String(late.detail ?? "").includes("已释放"));
  const lateReceipt = buildRouteReceipt({
    childId: "c1",
    selected: proposalFromRoute({ provider: "pa", model: "m1" }),
    capture: late,
  });
  check("事后回读 → phase=unconfirmed（不拿预选冒充实际）", lateReceipt?.phase === "unconfirmed");
  check("事后回读 → 绝不写 actual", lateReceipt?.actual === undefined);
  check("事后回读 → 原因如实写明", String(lateReceipt?.detail ?? "").includes("已释放"));
}

// ---- 用例 7：并发批量（各 task 按自己的 childId，不串线） ----
{
  group("用例 7：delegate_batch 并发 → 每 task 的回执归属各自 childId");
  const run = await runBatch({
    providers: ["pa", "pb"],
    models: { pa: ["m1"], pb: ["m2"] },
    routes: [
      { name: "co-fixer", provider: "pa", model: "m1" },
      { name: "co-planner", provider: "pb", model: "m2" },
    ],
    tasks: [
      { id: "t1", skill: "co-fixer", prompt: "任务A" },
      { id: "t2", skill: "co-planner", prompt: "任务B" },
    ],
    childIdFor: (spec: any) => (spec?.agentOptions?.provider === "pb" ? "c2" : "c1"),
    headerFor: (spec: any) => (spec?.agentOptions?.provider === "pb" ? { provider: "pb", model: "m2" } : { provider: "pa", model: "m1" }),
  });
  const r1 = resultOf(run.envelope, 0);
  const r2 = resultOf(run.envelope, 1);
  check("提交阶段两个 task 各注册一个独立 job", run.submitted.jobs.length === 2
    && r1?.status === "submitted" && r2?.status === "submitted"
    && typeof r1?.jobId === "string" && typeof r2?.jobId === "string" && r1.jobId !== r2.jobId);
  check("提交条目只带 pending/selected 回执（无 childId / actual）",
    r1?.routeReceipt?.phase === "selected" && r2?.routeReceipt?.phase === "selected"
    && r1?.routeReceipt?.jobId === r1?.jobId && r2?.routeReceipt?.jobId === r2?.jobId
    && r1?.routeReceipt?.actual === undefined && r2?.routeReceipt?.actual === undefined);
  check("提交回执不冒充实际路由", !String(run.text ?? "").includes("实际 pa/m1")
    && !String(run.text ?? "").includes("实际 pb/m2"));
  const outcomes = await run.settleAll();
  const result1 = String(outcomes[0]?.result ?? "");
  const result2 = String(outcomes[1]?.result ?? "");
  check("两个 task 都被 spawn", run.spawned.length === 2);
  check("t1 的 job 最终 completed，回执归属 c1 且实际 pa/m1",
    outcomes[0]?.status === "completed" && result1.includes("child=c1")
    && result1.includes("实际 pa/m1") && !result1.includes("child=c2") && !result1.includes("实际 pb/m2"), outcomes[0]);
  check("t2 的 job 最终 completed，回执归属 c2 且实际 pb/m2",
    outcomes[1]?.status === "completed" && result2.includes("child=c2")
    && result2.includes("实际 pb/m2") && !result2.includes("child=c1") && !result2.includes("实际 pa/m1"), outcomes[1]);
  check("两项回执不改变成败：两个 job 都以 completed 结算", outcomes.length === 2
    && outcomes.every((outcome) => outcome.status === "completed"));
  check("并发路径也未读盘", run.reads.length === 0);
  check("回执只带小字段（不挂会话对象/事件，防内存泄漏）",
    JSON.stringify(r1?.routeReceipt ?? {}).length < 600);
}

// ---- 用例 8：strict 契约重写（热切换：产出正文的 run2 才是归属） ----
{
  group("用例 8：strict 重写 → 回执改归重写子会话，且仍在 dispose 前取到");
  const run = await runBatch({
    providers: ["pa", "pb"],
    models: { pa: ["m1"], pb: ["m2"] },
    routes: [{ name: "co-explorer", provider: "pa", model: "m1", outputContract: "strict" }],
    tasks: [{ id: "rw", skill: "co-explorer", prompt: "检索" }],
    // 首版违约（非 JSON）、重写合规 → 正文最终来自第二次派发的子会话
    respond: (attemptNo: number) => ({
      output: [{ type: "text", text: attemptNo === 1 ? "随便说说" : LEGAL }],
      stopReason: "completed",
    }),
    childIdFor: (_spec: any, index: number) => (index === 1 ? "c1" : "c2"),
    headerFor: (_spec: any, childId: string) => (childId === "c2" ? { provider: "pb", model: "m2" } : { provider: "pa", model: "m1" }),
  });
  const entry = resultOf(run.envelope, 0);
  check("严格契约也先提交后台 job，不把提交当结果",
    entry?.status === "submitted" && !String(run.text ?? "").includes(LEGAL));
  const [outcome] = await run.settleAll();
  const finalResult = String(outcome?.result ?? "");
  check("strict 违约触发一次重写（spawn=2）", run.spawned.length === 2);
  check("job 最终 completed 且正文来自重写子会话（合规 JSON）",
    outcome?.status === "completed" && finalResult.includes(LEGAL), outcome);
  // 同前缀也可能有既有的路由降级告警（如忽略不支持的推理强度）；这里只取带 child 归属的回执日志，
  // 否则会把告警当成回执证据。下方对归属、实际值、mismatch 的断言保持不变。
  const routeLog = run.logs.find((line) => line.includes("[cohub route]") && line.includes("child=")) ?? "";
  check("结构化回执归属重写子会话 c2", routeLog.includes("child=c2") && !routeLog.includes("child=c1"), routeLog);
  check("结构化回执实际值取自重写子会话（pb/m2）",
    routeLog.includes("实际 pb/m2") && !routeLog.includes("实际 pa/m1"), routeLog);
  check("重写子会话已 dispose（快照必须更早）", run.disposed.includes("c2"));
  check("mismatch 如实列出 provider/model",
    routeLog.includes("实际≠预选：provider/model"), routeLog);
  check("严格契约激活 → 正文里不追加回执段（可解析性优先）",
    finalResult.includes("路由回执") === false);
  check("严格契约激活 → 回执进结构化日志（不漏报）",
    run.logs.some((line) => line.includes("[cohub route]") && line.includes("child=c2")));
  check("严格契约 job 结算后仍未读盘", run.reads.length === 0);
}

// ---- 用例 9：失败路径（reject 原文透传 / 失败出口 / 批量失败） ----
{
  group("用例 9：失败也按实际 childId 归属");
    // (a) 宿主 reject 且原文就是宿主这句本身 → message 不改（归因保护），结构化回执挂 cause
  const rejected = await runDelegate({
    providers: ["pa", "pb"],
    models: { pa: ["m1"], pb: ["m1"] },
    routes: [{ name: "co-fixer", provider: "pa", model: "m1" }],
    headerFor: () => ({ provider: "pb", model: "m1" }),
    rejectResult: true,
  });
  const rejectReceipt: RouteReceipt | undefined = rejected.error?.cause?.routeReceipt;
  check("宿主 reject 被抛出", rejected.error !== undefined);
  check("原文透传：message 不被追加回执（归因保护）",
    !String(rejected.error?.message ?? "").includes("路由回执"));
  check("原文透传：cause.routeReceipt 存在", rejectReceipt !== undefined);
  check("原文透传：回执 phase=confirmed", rejectReceipt?.phase === "confirmed");
  check("原文透传：回执写实际 provider（pb）", rejectReceipt?.actual?.provider === "pb");
  check("原文透传：回执归属 child=c1", rejectReceipt?.childId === "c1");

  // (b) 子代理以失败 stopReason 结算 → 失败出口文本尾部带回执
  const failed = await runDelegate({
    providers: ["pa", "pb"],
    models: { pa: ["m1"], pb: ["m1"] },
    routes: [{ name: "co-fixer", provider: "pa", model: "m1" }],
    headerFor: () => ({ provider: "pb", model: "m1" }),
    failOutcome: true,
  });
  const failReceipt: RouteReceipt | undefined = failed.error?.cause?.routeReceipt;
  check("失败出口被抛出", failed.error !== undefined);
  check("失败出口：错误文本尾部带回执",
    String(failed.error?.message ?? "").includes("[路由回执 child=c1"));
  check("失败出口：cause.routeReceipt 存在", failReceipt !== undefined);
  check("失败出口：回执 phase=confirmed", failReceipt?.phase === "confirmed");
  check("失败出口：回执保留 mismatch",
    JSON.stringify(failReceipt?.mismatch) === JSON.stringify(["provider"]));

  // (c) 批量失败 → error 文本与条目字段都带归属
  const batchFailed = await runBatch({
    providers: ["pa", "pb"],
    models: { pa: ["m1"], pb: ["m1"] },
    routes: [{ name: "co-fixer", provider: "pa", model: "m1" }],
    tasks: [{ id: "bad", skill: "co-fixer", prompt: "会失败" }],
    headerFor: () => ({ provider: "pb", model: "m1" }),
    failOutcome: true,
  });
  const badEntry = resultOf(batchFailed.envelope, 0);
  check("批量失败场景提交阶段仍是 submitted，不预判终态",
    badEntry?.status === "submitted" && typeof badEntry?.jobId === "string"
    && badEntry?.routeReceipt?.phase === "selected" && badEntry?.routeReceipt?.actual === undefined);
  check("批量失败场景提交侧不回显实际 provider pb",
    !String(batchFailed.text ?? "").includes("实际 pb/m1"));
  const [badOutcome] = await batchFailed.settleAll();
  const badDetail = String(badOutcome?.detail ?? "");
  check("批量失败以 job failed.detail 结算（不是提交条目 error）", badOutcome?.status === "failed", badOutcome);
  check("批量失败：job.detail 尾部带回执 child=c1",
    badDetail.includes("[路由回执 child=c1"), badDetail);
  check("批量失败：job.detail 回执为 confirmed，实际 provider 为 pb",
    badDetail.includes("confirmed") && badDetail.includes("实际 pb/m1") && badDetail.includes("实际≠预选：provider"), badDetail);
  // 失败结算的既有「失败原文」通道（delegate-failure.ts 优先级①）会读一次子会话，与路由回执无关。
  // 回执本身仍零读盘：除这一次失败原文读取外不得再有任何读取（成功/提交路径仍断言 reads 为空）。
  check("批量失败路径仅既有失败原文读取一次（c1），回执不额外读盘",
    JSON.stringify(batchFailed.reads) === JSON.stringify(["c1"]), batchFailed.reads);
}

// ---- 用例 10：后台（提交时 selected / 跑完 confirmed） ----
{
  group("用例 10：后台提交 selected → job 跑完 confirmed");
  const bg = await runDelegate({
    providers: ["pa"],
    models: { pa: ["m1"] },
    routes: [{ name: "co-fixer", provider: "pa", model: "m1" }],
    headerFor: () => ({ provider: "pa", model: "m1" }),
    args: { background: true },
  });
  check("后台提交 → 返回提交通知", String(bg.text ?? "").includes("后台"));
  check("后台提交 → 回执 job=job1", String(bg.text ?? "").includes("[路由回执 job=job1"));
  check("后台提交 → 明确「实际 未解析」", String(bg.text ?? "").includes("实际 未解析"));
  check("后台提交 → 不带 confirmed（不伪造实际值）", !String(bg.text ?? "").includes("confirmed"));
  check("后台提交 → 未读盘", bg.reads.length === 0);

  const settled = await bg.jobs[0]?.done;
  check("后台 job 完成", settled?.status === "completed");
  const jobText = String(settled?.result ?? "");
  check("后台 job 结果含 confirmed 回执", jobText.includes("confirmed") && jobText.includes("child=c1"));
  check("后台 job 结果写实际 provider", jobText.includes("实际 pa/m1"));
  check("后台 job 结果以正文开头", stripDeliverableReceipts(jobText).startsWith("OK"));
  check("后台 job 路径也未读盘", bg.reads.length === 0);

  // 批量后台提交：selected 回执同行归属 jobId
  const bgBatch = await runBatch({
    providers: ["pa"],
    models: { pa: ["m1"] },
    routes: [{ name: "co-fixer", provider: "pa", model: "m1" }],
    tasks: [{ id: "bg-task", skill: "co-fixer", prompt: "后台任务" }],
    headerFor: () => ({ provider: "pa", model: "m1" }),
  });
  const bgEntry = resultOf(bgBatch.envelope, 0);
  check("批量后台条目状态 submitted", bgEntry?.status === "submitted");
  check("批量后台条目回执 phase=selected", bgEntry?.routeReceipt?.phase === "selected");
  check("批量后台条目回执 jobId 与条目一致", bgEntry?.routeReceipt?.jobId === bgEntry?.jobId);
  check("批量后台条目回执不含 actual", bgEntry?.routeReceipt?.actual === undefined);
  check("批量后台提交行同行带 job 回执",
    String(bgBatch.text ?? "").includes("[路由回执 job=" + String(bgEntry?.jobId)));
  check("批量后台提交未读盘", bgBatch.reads.length === 0);
  const [bgOutcome] = await bgBatch.settleAll();
  const bgResult = String(bgOutcome?.result ?? "");
  check("批量后台 job 最终 completed，result 才带实际路由 pa/m1",
    bgOutcome?.status === "completed" && bgResult.includes("confirmed")
    && bgResult.includes("child=c1") && bgResult.includes("实际 pa/m1")
    && stripDeliverableReceipts(bgOutcome?.result).startsWith("OK"), bgOutcome);
  check("批量后台 job 结算后未读盘", bgBatch.reads.length === 0);
}

// ---- 用例 10b：后台 job 的终态 result 含「同名换商」回执（job_output 渲染的就是这段 result） ----
{
  group("用例 10b：后台 job 跑完 → result 带实际 provider（同模型换商），mismatch 如实标出");
  const bgSwap = await runDelegate({
    providers: ["pa", "pb"],
    models: { pa: ["m1"], pb: ["m1"] },
    routes: [{ name: "co-fixer", provider: "pa", model: "m1" }],
    headerFor: () => ({ provider: "pb", model: "m1" }),
    args: { background: true },
  });
  check("换商后台提交 → 提交行是 selected 且写预选 pa/m1",
    String(bgSwap.text ?? "").includes("[路由回执 job=job1") && String(bgSwap.text ?? "").includes("预选 pa/m1"));
  check("换商后台提交 → 不伪造实际值", !String(bgSwap.text ?? "").includes("实际 pb/m1"));
  const settledSwap = await bgSwap.jobs[0]?.done;
  const swapText = String(settledSwap?.result ?? "");
  check("换商后台 job 完成", settledSwap?.status === "completed");
  check("job result 写实际商 pb/m1（不是预选的 pa/m1）",
    swapText.includes("实际 pb/m1") && !swapText.includes("实际 pa/m1"));
  check("job result 标出「实际≠预选：provider」", swapText.includes("实际≠预选：provider"));
  check("job result 仍是 confirmed 且带 childId",
    swapText.includes("confirmed") && swapText.includes("child=c1"));
  check("job result 以正文开头（回执只追加尾段，job_output 渲染不被破坏）", stripDeliverableReceipts(swapText).startsWith("OK"));
  check("换商后台路径也未读盘", bgSwap.reads.length === 0);
}

// ---- 用例 11：严格正文契约（delegate 单发） ----
{
  group("用例 11：strict 契约合规 → 正文逐字不变，回执只进日志");
  const run = await runDelegate({
    skill: "co-explorer",
    providers: ["pa"],
    models: { pa: ["m1"] },
    routes: [{ name: "co-explorer", provider: "pa", model: "m1", outputContract: "strict" }],
    headerFor: () => ({ provider: "pa", model: "m1" }),
    respond: () => ({ output: [{ type: "text", text: LEGAL }], stopReason: "completed" }),
  });
  check("严格契约合规正文逐字等于子代理输出", run.text === LEGAL);
  check("正文里没有回执段（可解析性优先）", !String(run.text ?? "").includes("路由回执"));
  check("回执进结构化日志（不漏报）",
    run.logs.some((line) => line.includes("[cohub route]") && line.includes("child=c1")));
}

// ---- 用例 12：零噪音回归（无预选且读不到实际 → 正文逐字不变） ----
{
  group("用例 12：无预选且无快照 → 不生成回执（既有逐字契约保持）");
  const single = await runDelegate({
    providers: ["pa"],
    models: { pa: ["m1"] },
    routes: [],
    withoutSessionsService: true,
  });
  check("delegate 无路由无 sessions 服务：正文逐字等于子代理输出", stripDeliverableReceipts(single.text) === "OK");
  const batch = await runBatch({
    providers: ["pa"],
    models: { pa: ["m1"] },
    routes: [],
    tasks: [{ id: "plain", skill: "co-fixer", prompt: "普通任务" }],
    withoutSessionsService: true,
  });
  const plainEntry = resultOf(batch.envelope, 0);
  // 后台提交先给 job 归属的 pending 回执（无预选、无实际）；它不是正文，也不伪造实际路由。
  check("delegate_batch 同类情形：提交条目 submitted 且只带 pending/selected 回执（无预选/实际）",
    plainEntry?.status === "submitted" && plainEntry?.routeReceipt?.phase === "selected"
    && plainEntry?.routeReceipt?.jobId === plainEntry?.jobId
    && plainEntry?.routeReceipt?.selected === undefined && plainEntry?.routeReceipt?.actual === undefined);
  check("delegate_batch 同类情形：提交回执不冒充实际路由",
    !String(batch.text ?? "").includes("实际 pa/m1") && !String(batch.text ?? "").includes("confirmed"));
  check("零噪音路径也未读盘", batch.reads.length === 0);
  const [plainOutcome] = await batch.settleAll();
  check("delegate_batch 同类情形：job 最终正文逐字等于子代理输出，无回执尾段",
    plainOutcome?.status === "completed" && stripDeliverableReceipts(plainOutcome?.result) === "OK"
    && !String(plainOutcome?.result ?? "").includes("路由回执"), plainOutcome);
  check("delegate_batch 同类情形：job 结算后也未读盘", batch.reads.length === 0);
}

// ---- 用例 13：热切换（同名 co-fixer 换供应商，两次派发互不串线） ----
{
  group("用例 13：热切换同名角色到不同供应商 → 各自独立归属");
  const bucket = makeStubCtx({
    providers: ["pa", "pb"],
    models: { pa: ["m1"], pb: ["m2"] },
    childIdFor: (_spec: any, index: number) => (index === 1 ? "h1" : "h2"),
    headerFor: (_spec: any, childId: string) => (childId === "h1" ? { provider: "pa", model: "m1" } : { provider: "pb", model: "m2" }),
  });
  let routes: SkillRouteConfig[] = [{ name: "co-fixer", provider: "pa", model: "m1" }];
  const tool: any = createDelegateTool(bucket.ctx, () => routes);
  const first: string = await tool.execute({ skill: "co-fixer", prompt: "第一次", background: false }, makeExec());
  routes = [{ name: "co-fixer", provider: "pb", model: "m2" }];
  const second: string = await tool.execute({ skill: "co-fixer", prompt: "第二次", background: false }, makeExec());
  check("第一次归属 h1 且实际 pa/m1", first.includes("child=h1") && first.includes("实际 pa/m1"));
  check("第二次归属 h2 且实际 pb/m2", second.includes("child=h2") && second.includes("实际 pb/m2"));
  check("第一次结果没有被第二次污染", first.includes("pb/m2") === false);
  check("第二次结果没有被第一次残留污染", second.includes("pa/m1") === false);
  check("两次都未读盘", bucket.reads.length === 0);
}

// ---- 用例 14：rc.5 生命周期（result 前释放）下的两条通道 ----
{
  group("用例 14：宿主在 result 前释放子会话时，派发前观察器仍能确认；没有总线则如实未确认");
  const routed = { name: "co-fixer", provider: "pa", model: "m1" };
  const withObserver = await runDelegate({
    skill: "co-fixer",
    providers: ["pa"],
    models: { pa: ["m1"] },
    routes: [routed],
    headerFor: () => ({ provider: "pa", model: "m1" }),
    eventBus: true,
    releaseBeforeResult: true,
  });
  check("有观察器：确认实际 pa/m1", String(withObserver.text).includes("实际 pa/m1"), withObserver.text);
  check("有观察器：归属本次 child=c1", String(withObserver.text).includes("child=c1"));
  check("有观察器：没有退化成「未确认」", !String(withObserver.text).includes("未确认"));
  check("观察器在 run 结束后已退订（不泄漏订阅）", withObserver.listenerCount() === 0, withObserver.listenerCount());
  check("走观察器通道时仍未读盘", withObserver.reads.length === 0);

  const blind = await runDelegate({
    skill: "co-fixer",
    providers: ["pa"],
    models: { pa: ["m1"] },
    routes: [routed],
    headerFor: () => ({ provider: "pa", model: "m1" }),
    withoutEventBus: true,
    releaseBeforeResult: true,
  });
  check("无总线且会话已释放：回执如实写未确认", String(blind.text).includes("未确认"), blind.text);
  check("无总线且会话已释放：不拿预选值冒充实际", !String(blind.text).includes("实际 pa/m1"));
  check("无总线路径也未读盘", blind.reads.length === 0);

  const batch = await runBatch({
    providers: ["pa"],
    models: { pa: ["m1"] },
    routes: [routed],
    eventBus: true,
    releaseBeforeResult: true,
    tasks: [
      { id: "b1", skill: "co-fixer", prompt: "批量任务一" },
      { id: "b2", skill: "co-fixer", prompt: "批量任务二" },
    ],
  });
  check("批量：提交阶段两条都只到 selected，不冒充实测", batch.submitted.jobs.length === 2
    && !String(batch.text).includes("实际 pa/m1") && !String(batch.text).includes("confirmed"), batch.text);
  const batchOutcomes = await batch.settleAll();
  const receiptCount = batchOutcomes.reduce((count, outcome) =>
    count + (String(outcome?.result ?? "").split("实际 pa/m1").length - 1), 0);
  check("批量：两个 job 完整结束后都按实际路由 pa/m1 确认",
    batchOutcomes.length === 2 && batchOutcomes.every((outcome) => outcome.status === "completed"
      && String(outcome?.result ?? "").includes("confirmed") && String(outcome?.result ?? "").includes("child=c")),
    batchOutcomes);
  check("批量：两条真实路由回执各出现一次（观察器优先于已释放会话）", receiptCount === 2, receiptCount);
  check("批量：观察器全部退订", batch.listenerCount() === 0, batch.listenerCount());
  check("批量：结算后仍未读盘", batch.reads.length === 0);
}

// ---- 用例 15：RouteEpochObserver 的归属护栏（继承前缀 / 非 header / 半证据 / 上限）----
{
  group("用例 15：观察器只收 owned child 自身的 request/header（继承前缀与非 header 一律丢弃）");
  let emit: (session: any, event: any) => void = () => {};
  const ctx: any = {
    on(_name: string, callback: any) {
      emit = callback;
      return () => { emit = () => { /* 退订 */ }; };
    },
  };
  const observer = RouteEpochObserver.attach(ctx) as RouteEpochObserver;
  check("有事件总线时 attach 成功", observer !== undefined);

  // fork 继承前缀（seq < inheritedEventCount）的父 request/header 不得当成自己的首个请求。
  emit({ id: "f1", inheritedEventCount: 10 }, { type: "request/header", seq: 3, data: { header: { config: { provider: "parent", model: "pm" } } } });
  check("继承前缀里的父 header 被丢弃", observer.snapshotFor("f1") === undefined);
  emit({ id: "f1", inheritedEventCount: 10 }, { type: "request/header", seq: 12, data: { header: { config: { provider: "pa", model: "m1" } } } });
  check("继承前缀之后自身提交的 header 被记录", observer.snapshotFor("f1")?.actual?.model === "m1");
  const before = observer.snapshotFor("f1");
  emit({ id: "f1", inheritedEventCount: 10 }, { type: "turn/start", seq: 13, data: { turn: 1 } });
  check("非 request/header 事件不写表", observer.snapshotFor("f1") === before);

  // 半证据照实保留（缺 provider 时带 detail，整体仍算未确认）。
  emit({ id: "h1", inheritedEventCount: 0 }, { type: "request/header", seq: 0, data: { header: { config: { model: "only-model" } } } });
  const half = observer.snapshotFor("h1");
  check("半证据保留已有字段", half?.actual?.model === "only-model");
  check("半证据标出缺少 provider", half?.actual?.provider === undefined && String(half?.detail ?? "").includes("缺少 provider"));

  // bind 之后只认自己的 child。
  emit({ id: "s1", inheritedEventCount: 0 }, { type: "request/header", seq: 0, data: { header: { config: { provider: "pa", model: "a" } } } });
  emit({ id: "s2", inheritedEventCount: 0 }, { type: "request/header", seq: 0, data: { header: { config: { provider: "pa", model: "b" } } } });
  observer.bind("s2");
  check("bind 后裁掉别家 child 的快照", observer.snapshotFor("s1") === undefined);
  check("bind 后保留自己的快照", observer.snapshotFor("s2")?.actual?.model === "b");
  emit({ id: "s3", inheritedEventCount: 0 }, { type: "request/header", seq: 0, data: { header: { config: { provider: "pa", model: "c" } } } });
  check("bind 之后别家会话事件不再入表", observer.snapshotFor("s3") === undefined);

  // 上限：只留最近的 N 个 id（FIFO），不无限增长。
  let emitCapped: (session: any, event: any) => void = () => {};
  const capped = RouteEpochObserver.attach({
    on(_name: string, callback: any) {
      emitCapped = callback;
      return () => { emitCapped = () => { /* 退订 */ }; };
    },
  }, 2) as RouteEpochObserver;
  for (const id of ["x1", "x2", "x3"]) {
    emitCapped({ id, inheritedEventCount: 0 }, { type: "request/header", seq: 0, data: { header: { config: { provider: "pa", model: id } } } });
  }
  check("上限生效：最老的 id 被淘汰", capped.snapshotFor("x1") === undefined);
  check("上限生效：最新的 id 仍在", capped.snapshotFor("x3")?.actual?.model === "x3");

  // close 之后彻底退订 + 清表。
  observer.close();
  check("close 清表", observer.snapshotFor("s2") === undefined);
  emit({ id: "s9", inheritedEventCount: 0 }, { type: "request/header", seq: 0, data: { header: { config: { provider: "pa", model: "z" } } } });
  check("close 之后事件不再进表", observer.snapshotFor("s9") === undefined);
  check("没有事件总线的 ctx 上 attach 返回 undefined", RouteEpochObserver.attach({}) === undefined);
}

// ---- 用例 16：派发前登记的预分配 childId 不被并发窗口噪音挤掉 ----
{
  group("用例 16：expect(预分配 childId) 让本 run 那条在未绑定窗口内不被满窗淘汰");
  let emit2: (session: any, event: any) => void = () => {};
  const obs = RouteEpochObserver.attach({
    on(_name: string, callback: any) {
      emit2 = callback;
      return () => { emit2 = () => { /* 退订 */ }; };
    },
  }, 2) as RouteEpochObserver;
  // delegate 在派发前登记预分配 id（窗口容量只有 2 格，故意造挤兑）。
  obs.expect("pre-1");
  for (const id of ["other-1", "other-2", "other-3"]) {
    emit2({ id, inheritedEventCount: 0 }, { type: "request/header", seq: 0, data: { header: { config: { provider: "px", model: "noise" } } } });
  }
  emit2({ id: "pre-1", inheritedEventCount: 0 }, { type: "request/header", seq: 0, data: { header: { config: { provider: "pa", model: "m1" } } } });
  check("登记过的预分配 id 在满窗后仍被收下", obs.snapshotFor("pre-1")?.actual?.model === "m1");
  check("满窗时优先淘汰的是未登记的噪音", obs.snapshotFor("other-1") === undefined);

  // 外部 backend 忽略 spec.childId：宿主自选的 id 在窗口期（未绑定）也必须能收下。
  emit2({ id: "run-9", inheritedEventCount: 0 }, { type: "request/header", seq: 0, data: { header: { config: { provider: "pb", model: "m9" } } } });
  check("未绑定窗口内宿主自选 id 也能收下（兼容忽略 childId 的 backend）", obs.snapshotFor("run-9")?.actual?.provider === "pb");
  obs.bind("run-9");
  check("回执后 bind 实际 id：裁掉登记的候选 pre-1", obs.snapshotFor("pre-1") === undefined);
  check("回执后 bind 实际 id：保留本次快照", obs.snapshotFor("run-9")?.actual?.model === "m9");
  obs.close();
}

console.log("");
if (fail > 0) {
  console.error(`❌ ${fail} 个断言 FAIL（PASS ${pass} / 共 ${pass + fail}）`);
  process.exit(1);
}
console.log(`✅ 全部 PASS（共 ${pass} 个断言）`);
