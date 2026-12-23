// test/background-tasks.ts —— 批 2「delegate / delegate_batch 统一后台适配 + 后台任务控制表」回归测试。
//
// 覆盖：
//   A. 统一后台判定矩阵 decideBackgroundMode（0.17.0：缺省一律后台；显式 true 后台、显式 false 前台；不再有配置开关/ defaultFor）；
//   B. 控制表登记与绑定：提交前 taskId → jobId → attempt/dispatchId/childSessionId/runId，事件全部合契约；
//   C. steer：原生 ctx.subagents.sendMessage 成功/失败/缺失/非 owner/终态/方向过时；
//   D. cancel / cancelBatch / releaseSession：先结算后副作用、取消↔自然完成竞态只结算一次、成员隔离；
//   E. pause/resume：rc.4 经 backgroundControlDenial 返回 CAPABILITY_UNAVAILABLE，绝不宣称支持；
//   F. 清理：终态保留与上限淘汰、dispose、订阅者/发布者抛错隔离；
//   G. 工具集成（createDelegateTool）：缺省即后台、显式 false 才前台内联、
//      已启动运行体后提交失败不回退前台（不重复派发；未提交时丢弃草稿回退前台一次）、jobId/childSessionId 绑定、
//      自然完成结算、成员取消不误伤同批其他成员。
//   H. 工具集成（createDelegateBatchTool）：固定后台（不传/显式 false/显式 true/遗留 delegateBackground 配置
//      均逐项提交独立 job，先提交后按实际结算）、逐项隔离、提交失败逐项 error 不回退前台、成员隔离/整批取消。
// 用法：node test/background-tasks.ts（node >= 24 类型剥离；离线、不写盘）。
import assert from "node:assert";
import {
  COHUB_BACKGROUND_TASKS_SERVICE,
  COHUB_BACKGROUND_TASKS_VERSION,
  createBackgroundTaskRegistry,
  decideBackgroundMode,
} from "../src/background-tasks.ts";
import type { BackgroundTasksService } from "../src/background-tasks.ts";
import { detectNativeCapabilities, validateBackgroundEvent } from "../src/native-capabilities.ts";
import { createDelegateTool } from "../src/delegate.ts";
import { createDelegateBatchTool } from "../src/delegate_batch.ts";

let passed = 0;
const failures: string[] = [];

async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log("  " + label + ": PASS");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(label + ": " + message);
    console.log("  " + label + ": FAIL —— " + message);
  }
}
function group(title: string): void {
  console.log("\n── " + title);
}
const delay = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate: () => boolean, timeoutMs = 800): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(2);
  }
  return predicate();
}
function lastOf<T>(list: readonly T[]): T {
  return list[list.length - 1]!;
}

// ── rc.4 模拟宿主（与 test/native-capabilities.ts 同形：无 park/resume 公开接口） ──
function makeRc4Ctx(overrides: Record<string, unknown> = {}): { get(name: string): unknown; services: Record<string, any>; liveAgents: Map<string, any> } {
  const tools = {
    get(name: string): unknown { return name === "cordis_inspect" || name === "todo_write" ? { name } : undefined; },
    getAll(): unknown[] { return [{ name: "cordis_inspect" }, { name: "todo_write" }]; },
  };
  // 原生 subagents.sendMessage(sender: Agent, ...) 的 sender 必须是活着的 Agent 对象
  // （rootOf 校验 ctx.agents.get(sender.id) === sender）。这里提供最小 agents 注册表：
  // 同一 sessionId 恒返回同一对象，便于断言「投递的是 Agent 而非字符串」。
  const liveAgents = new Map<string, any>();
  const agentsRegistry = {
    get(sessionId: string) {
      if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
      let agent = liveAgents.get(sessionId);
      if (agent === undefined) {
        agent = { id: sessionId, session: { id: sessionId } };
        liveAgents.set(sessionId, agent);
      }
      return agent;
    },
    list() { return Array.from(liveAgents.values()); },
  };
  const services: Record<string, any> = {
    agents: agentsRegistry,
    subagents: {
      startActivation() {},
      sendMessage() { return "inbox-default"; },
      interrupt() {},
      waitForTreeWork() {},
      drainDescendants() {},
      list() {},
      get() {},
      selectModel() {},
    },
    jobs: { start() {}, list() {}, get() {}, kill() { return { ok: true }; }, wait() {} },
    agentPresets: { list() {} },
    tools,
    cordisInspect: {},
    timeline: {},
    settings: { describe() {} },
    compaction: { compactIfNeeded() {} },
    ...overrides,
  };
  return { get: (name: string) => services[name], services, liveAgents };
}

/**
 * 全局收集所有发布出的事件，最后统一过冻结校验器。
 * S6：默认挂一个收集 warns 的 logger（可传 options.logger 叠加），用于断言全程无
 * 「丢弃不符合 cohub.background/1 的事件」告警（deliver 校验失败只 warn 不抛）。
 */
const publishedAll: any[] = [];
function newRegistry(options: any = {}): { reg: BackgroundTasksService; events: any[]; warns: string[] } {
  const events: any[] = [];
  const warns: string[] = [];
  const { publish: extraPublish, logger: extraLogger, ...rest } = options;
  const reg = createBackgroundTaskRegistry({
    ...rest,
    logger: {
      ...(extraLogger ?? {}),
      warn: (...args: any[]) => {
        warns.push(args.map((value) => String(value)).join(" "));
        if (typeof extraLogger?.warn === "function") extraLogger.warn(...args);
      },
    },
    publish: (event: any) => {
      events.push(event);
      publishedAll.push(event);
      if (typeof extraPublish === "function") extraPublish(event);
    },
  });
  return { reg, events, warns };
}
/** S6：全程不得出现事件被校验器丢弃的告警。 */
function assertNoDroppedWarnings(warns: readonly string[]): void {
  const dropped = warns.filter((line) => line.includes("丢弃不符合 cohub.background/1 的事件"));
  assert.strictEqual(dropped.length, 0, "存在被校验器丢弃的事件：" + dropped.join(" | "));
}
function assertValidEvents(events: readonly any[]): void {
  for (const event of events) {
    const result = validateBackgroundEvent(event);
    assert.strictEqual(result.ok, true, "事件不符合 cohub.background/1：" + JSON.stringify((result as any).errors ?? result));
  }
}
async function seedRunning(reg: BackgroundTasksService, opts: any = {}): Promise<string> {
  const owner: string = opts.owner ?? "owner-1";
  const draft = reg.prepareTask({
    origin: opts.origin ?? "delegate_batch",
    ownerSessionId: owner,
    parentSessionId: owner,
    skill: "co-fixer",
    title: "task " + owner,
    itemId: opts.itemId ?? "t1",
    batchId: opts.batchId ?? "batch-1",
    ...(opts.rootSessionId !== undefined ? { rootSessionId: opts.rootSessionId } : {}),
    ...(opts.requestCancel !== undefined ? { requestCancel: opts.requestCancel } : {}),
  });
  await reg.bindJob(draft.taskId, opts.jobId ?? "job-1");
  await reg.bindAttempt(draft.taskId, {
    attempt: 1,
    dispatchId: opts.dispatchId ?? "disp-1",
    childSessionId: opts.childId ?? "child-1",
    runId: opts.runId ?? (opts.childId ?? "child-1"),
  });
  return draft.taskId;
}
function assertRejected(events: any[], result: any, code: string): void {
  assert.strictEqual(result.ok, false, "应被拒绝");
  assert.strictEqual(result.code, code, "拒绝码应为 " + code + "，实际 " + result.code);
  const last = lastOf(events);
  assert.strictEqual(last.type, "background/control");
  assert.strictEqual(last.stage, "rejected");
  assert.strictEqual(last.controlId, result.controlId);
  assert.strictEqual(last.code, code);
  const accepted = events.filter((event) => event.type === "background/control" && event.controlId === result.controlId && event.stage === "accepted");
  assert.strictEqual(accepted.length, 1, "同一 controlId 恰一条 accepted");
  assert.strictEqual(accepted[0].action, result.action);
}
function terminalEventsOf(events: any[], taskId: string): any[] {
  return events.filter((event) => event.taskId === taskId && event.type === "background/state" && ["completed", "failed", "cancelled", "timeout", "aborted"].includes(event.state));
}

// ── 工具集成桩：子代理 startActivation + jobs 服务 ─────────────────────────────
const ROUTES = [
  { name: "co-fixer", provider: "pa", model: "m1" },
  { name: "co-explorer", provider: "pa", model: "m1" },
];

function makeDelegateHarness(options: any = {}): any {
  const spawned: any[] = [];
  const disposals: string[] = [];
  const logs: string[] = [];
  const records: any[] = [];
  const jobsService = options.jobs ?? {
    start(spec: any): string {
      const id = "djob-" + (records.length + 1);
      const rec: any = { id, spec, runCalls: 1, cancelCalls: 0 };
      const handle = spec.run();
      rec.handle = handle;
      rec.done = handle?.done;
      rec.cancel = () => { rec.cancelCalls += 1; return handle?.cancel?.(); };
      records.push(rec);
      return id;
    },
    kill(jobId: string): unknown {
      const rec = records.find((item) => item.id === jobId);
      return rec === undefined ? undefined : rec.cancel();
    },
  };
  const ctx: any = {
    logger: { info: (m: any) => logs.push(String(m)), warn: (m: any) => logs.push(String(m)) },
    llm: {
      listProviders: () => [{ id: "pa" }],
      listModels: async () => [{ id: "m1", name: "m1" }],
      resolveModelInfo: async (provider: string, model: string) => ({ provider, id: model, name: model }),
    },
    subagents: {
      async startActivation(spec: any) {
        spawned.push(spec);
        const no = spawned.length;
        const childId = "dchild-" + no;
        const signal: AbortSignal | undefined = spec?.signal;
        const ms: number = options.delayMs ?? 8;
        const result = new Promise<any>((resolve) => {
          let settled = false;
          const finish = (outcome: any) => { if (settled) return; settled = true; resolve(outcome); };
          const timer = setTimeout(() => finish({ output: [{ type: "text", text: "OK-DELEGATE-" + no }], stopReason: "completed" }), ms);
          if (signal !== undefined) {
            const onAbort = () => { clearTimeout(timer); finish({ output: [], stopReason: "aborted" }); };
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          }
        });
        return {
          childId, messageId: "msg-" + childId, result,
          async dispose() { disposals.push(childId); },
        };
      },
    },
    get(name: string) { return name === "jobs" ? jobsService : undefined; },
  };
  const exec: any = {
    agent: { id: "p-del", ctx: { get: (name: string) => (name === "jobs" ? jobsService : undefined) }, session: { header: { delegationDepth: 0, id: "sess-del" } } },
    signal: new AbortController().signal,
  };
  const tool: any = createDelegateTool(ctx, () => ROUTES, options.config ?? {}, options.settings === undefined ? undefined : () => options.settings);
  return { tool, exec, ctx, jobsService, records, spawned, disposals, logs };
}

function makeBatchHarness(options: any = {}): any {
  const spawned: any[] = [];
  const disposals: string[] = [];
  const envelopes: any[] = [];
  const records: any[] = [];
  let no = 0;
  const jobs = options.jobs ?? {
    start(spec: any): string {
      const id = "bjob-" + (records.length + 1);
      const rec: any = { id, spec, cancelCalls: 0 };
      const handle = spec.run();
      rec.done = handle?.done;
      rec.cancel = () => { rec.cancelCalls += 1; return handle?.cancel?.(); };
      records.push(rec);
      return id;
    },
    kill(jobId: string): unknown {
      const rec = records.find((item) => item.id === jobId);
      return rec === undefined ? undefined : rec.cancel();
    },
  };
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [{ id: "pa" }], models: () => [], listModels: async () => [{ id: "m1", name: "m1" }] },
    get() { return undefined; },
    subagents: {
      async startActivation(spec: any) {
        no += 1;
        const seq = no;
        spawned.push(spec);
        const childId = "bchild-" + seq;
        const signal: AbortSignal | undefined = spec?.signal;
        const ms: number = options.delayMs ?? 12;
        const result = new Promise<any>((resolve) => {
          let settled = false;
          const finish = (outcome: any) => { if (settled) return; settled = true; resolve(outcome); };
          const timer = setTimeout(() => finish({ output: [{ type: "text", text: "STUB-OUT-" + seq }], stopReason: "completed" }), ms);
          if (signal !== undefined) {
            const onAbort = () => { clearTimeout(timer); finish({ output: [], stopReason: "aborted" }); };
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          }
        });
        return { childId, messageId: "msg-" + childId, result, async dispose() { disposals.push(childId); } };
      },
    },
  };
  const agent = { id: "p-batch", ctx: { get: (name: string) => (name === "jobs" ? jobs : undefined) }, session: { header: { delegationDepth: 0, id: "sess-batch" } } };
  const controller = new AbortController();
  const exec: any = { agent, signal: controller.signal, onBatchEvents: (envelope: any) => envelopes.push(envelope), deferContext: () => {} };
  const tool: any = createDelegateBatchTool(ctx, () => ROUTES, options.config ?? {}, options.settings === undefined ? undefined : () => options.settings);
  return { tool, exec, ctx, jobs, records, spawned, disposals, envelopes, controller };
}

async function main(): Promise<void> {
  // ═════════════════════════════════════════════════════════════════════════
  group("A. 统一后台判定矩阵 decideBackgroundMode（0.17.0：缺省一律后台，显式 false 才前台）");

  await check("常量与服务名稳定", () => {
    assert.strictEqual(COHUB_BACKGROUND_TASKS_VERSION, 1);
    assert.strictEqual(COHUB_BACKGROUND_TASKS_SERVICE, "cohubBackgroundTasks");
    assert.ok(Object.isFrozen(decideBackgroundMode({ explicit: undefined })));
  });
  await check("显式 true → 后台（explicit-true）", () => {
    assert.deepStrictEqual(decideBackgroundMode({ explicit: true }), { background: true, source: "explicit", reason: "explicit-true" });
  });
  await check("显式 false → 前台内联（explicit-false）", () => {
    assert.deepStrictEqual(decideBackgroundMode({ explicit: false }), { background: false, source: "explicit", reason: "explicit-false" });
  });
  await check("缺省（undefined）→ 后台（default-background；不按角色、无配置开关）", () => {
    assert.deepStrictEqual(decideBackgroundMode({ explicit: undefined }), { background: true, source: "default", reason: "default-background" });
    assert.deepStrictEqual(decideBackgroundMode({}), { background: true, source: "default", reason: "default-background" });
  });
  await check("null / 非布尔缺省同样 → 后台（只有显式 false 才前台）", () => {
    assert.strictEqual(decideBackgroundMode({ explicit: null as any }).background, true);
    assert.strictEqual(decideBackgroundMode({ explicit: null as any }).reason, "default-background");
    assert.strictEqual(decideBackgroundMode({ explicit: "false" as any }).background, true);
  });
  await check("旧配置字段 config.enabled/defaultFor 与 skills 不再参与判定（传入也不影响结果；返回值不含 enabled/defaultFor/skills/unmatched）", () => {
    const legacy: any = { explicit: undefined, config: { enabled: false, defaultFor: [] }, skills: ["co-fixer", "co-explorer"] };
    const decision: any = decideBackgroundMode(legacy);
    assert.deepStrictEqual(decision, { background: true, source: "default", reason: "default-background" });
    for (const key of ["enabled", "defaultFor", "skills", "unmatched"]) assert.strictEqual(key in decision, false, key);
    const explicitFalse: any = decideBackgroundMode({ explicit: false, config: { enabled: true, defaultFor: ["co-fixer"] }, skills: ["co-fixer"] } as any);
    assert.deepStrictEqual(explicitFalse, { background: false, source: "explicit", reason: "explicit-false" });
  });

  // ═════════════════════════════════════════════════════════════════════════
  group("B. 控制表登记与绑定：taskId → jobId → attempt/dispatchId/childSessionId/runId");

  await check("提交前生成 taskId；bindJob 后尚无真实绑定不发事件；bindAttempt 后发 created→queued→running", async () => {
    const { reg, events } = newRegistry({ now: () => 1000 });
    const draft = reg.prepareTask({ origin: "delegate", ownerSessionId: "owner-1", parentSessionId: "parent-1", skill: "co-fixer", title: "delegate:co-fixer" });
    assert.match(draft.taskId, /^bgt-/);
    const fresh = reg.get(draft.taskId)!;
    assert.strictEqual(fresh.state, "queued");
    assert.strictEqual(fresh.terminal, false);
    assert.strictEqual(fresh.jobId, undefined);
    assert.strictEqual(fresh.attempt, 1);
    assert.strictEqual(fresh.directionVersion, 1);
    assert.strictEqual(events.length, 0, "提交前不得发 task-created");
    const boundJob = await reg.bindJob(draft.taskId, "job-1");
    assert.strictEqual(boundJob?.jobId, "job-1");
    assert.strictEqual(boundJob?.childSessionId, undefined);
    assert.strictEqual(events.length, 0, "无真实 dispatchId/子代理绑定前不发事件");
    const ok = await reg.bindAttempt(draft.taskId, { attempt: 1, dispatchId: "disp-1", childSessionId: "child-1", runId: "child-1" });
    assert.strictEqual(ok, true);
    const snap = reg.get(draft.taskId)!;
    assert.strictEqual(snap.jobId, "job-1");
    assert.strictEqual(snap.attempt, 1);
    assert.strictEqual(snap.dispatchId, "disp-1");
    assert.strictEqual(snap.childSessionId, "child-1");
    assert.strictEqual(snap.runId, "child-1");
    assert.strictEqual(snap.state, "running");
    assert.strictEqual(snap.terminal, false);
    assert.deepStrictEqual(events.map((event) => event.type === "background/state" ? "state:" + event.state : event.type), ["background/task-created", "state:queued", "state:running"]);
    assert.strictEqual(events[0].origin, "delegate");
    assert.strictEqual(events[0].ownerSessionId, "owner-1");
    assert.strictEqual(events[0].parentSessionId, "parent-1");
    assert.strictEqual(events[0].jobId, "job-1");
    assert.strictEqual(events[0].attempt, 1);
    assert.strictEqual(events[0].dispatchId, "disp-1");
    assert.strictEqual(events[0].directionVersion, 1);
    assert.strictEqual(events[1].previous, undefined);
    assert.strictEqual(events[2].previous, "queued");
    assert.strictEqual(events[2].childSessionId, "child-1");
    assert.strictEqual(events[2].runId, "child-1");
    assert.strictEqual(new Set(events.map((event) => event.eventId)).size, events.length, "eventId 唯一");
    assertValidEvents(events);
    // 查询：按 jobId / owner / childSessionId / batchId 等
    assert.strictEqual(reg.findByJobId("job-1")?.taskId, draft.taskId);
    assert.strictEqual(reg.findByJobId("nope"), undefined);
    assert.strictEqual(reg.findByJobId(""), undefined);
    assert.strictEqual(reg.list({ jobId: "job-1" }).length, 1);
    assert.strictEqual(reg.list({ ownerSessionId: "owner-1", childSessionId: "child-1" }).length, 1);
    assert.strictEqual(reg.list({ ownerSessionId: "other" }).length, 0);
    assert.strictEqual(reg.list({ terminal: false }).length, 1);
    assert.strictEqual(reg.list({ terminal: true }).length, 0);
    // 未知 task：查询为空、绑定/结算安全返回
    assert.strictEqual(reg.get("bgt-missing"), undefined);
    assert.strictEqual(await reg.bindJob("bgt-missing", "job-x"), undefined);
    assert.strictEqual(await reg.bindAttempt("bgt-missing", { attempt: 1, dispatchId: "d" }), false);
    assert.strictEqual(await reg.settleTask("bgt-missing", { state: "completed" }), false);
    assert.strictEqual(reg.discardTask("bgt-missing"), false);
    reg.dispose();
  });

  await check("新 attempt 绑定（strict 重写/重试）：更新 dispatchId/child 并发同态 running 补充事件（previous 省略）", async () => {
    const { reg, events } = newRegistry();
    const taskId = await seedRunning(reg, { jobId: "job-2", dispatchId: "d-1", childId: "c-1" });
    assert.strictEqual(await reg.bindAttempt(taskId, { attempt: 2, dispatchId: "d-2", childSessionId: "c-2", runId: "c-2" }), true);
    const snap = reg.get(taskId)!;
    assert.strictEqual(snap.attempt, 2);
    assert.strictEqual(snap.dispatchId, "d-2");
    assert.strictEqual(snap.childSessionId, "c-2");
    assert.strictEqual(snap.runId, "c-2");
    assert.strictEqual(snap.state, "running");
    const last = lastOf(events);
    assert.strictEqual(last.type, "background/state");
    assert.strictEqual(last.state, "running");
    assert.strictEqual(last.previous, undefined);
    assert.strictEqual(last.attempt, 2);
    assert.strictEqual(last.dispatchId, "d-2");
    assert.strictEqual(last.reason, "attempt-bound");
    assertValidEvents(events);
    reg.dispose();
  });

  await check("discardTask：未提交流程丢弃草稿不留孤儿；已终态不可丢弃", async () => {
    const { reg, events } = newRegistry();
    const draft = reg.prepareTask({ origin: "delegate", ownerSessionId: "owner-1", parentSessionId: "owner-1", skill: "co-fixer", title: "t" });
    await reg.bindJob(draft.taskId, "job-draft");
    assert.strictEqual(reg.stats().active, 1);
    assert.strictEqual(reg.discardTask(draft.taskId, "start-failed"), true);
    assert.strictEqual(reg.get(draft.taskId), undefined);
    assert.strictEqual(reg.findByJobId("job-draft"), undefined);
    assert.strictEqual(reg.stats().active, 0);
    assert.strictEqual(events.length, 0);
    const taskId = await seedRunning(reg, { jobId: "job-keep" });
    assert.strictEqual(await reg.settleTask(taskId, { state: "completed", outcome: "completed" }), true);
    assert.strictEqual(reg.discardTask(taskId), false, "终态记录由保留/淘汰策略管理");
    assert.ok(reg.get(taskId) !== undefined);
    reg.dispose();
  });

  // ═════════════════════════════════════════════════════════════════════════
  group("C. steer（原生 ctx.subagents.sendMessage）");

  await check("owner 对 running 任务 steer 成功：sender 为 live Agent、content 为 text block、真实 AbortSignal + accepted→applied + directionVersion 递增", async () => {
    const ctx = makeRc4Ctx();
    const calls: any[] = [];
    const { reg, events } = newRegistry({ ctx });
    ctx.services.subagents.sendMessage = function (this: any, sender: any, target: string, content: any, opts: any) {
      calls.push({ self: this, sender, target, content, opts, eventsAtCall: events.length });
      return "inbox-1";
    };
    const taskId = await seedRunning(reg, { owner: "owner-s", jobId: "job-s1", childId: "child-s1" });
    assert.strictEqual(reg.controlGate().canSteer, true);
    const before = events.length;
    const result = await reg.steer({ taskId, actorSessionId: "owner-s", message: "请聚焦 A" });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.action, "steer");
    assert.strictEqual(result.taskId, taskId);
    assert.strictEqual(result.code, undefined);
    assert.strictEqual(result.state, "running");
    assert.strictEqual(result.directionVersion, 2);
    assert.strictEqual(result.messageId, "inbox-1");
    assert.strictEqual(calls.length, 1);
    // 缺陷 1：sender 必须是活着的 Agent 对象（rootOf 校验），不是 sessionId 字符串。
    assert.strictEqual(typeof calls[0].sender, "object", "sender 必须是 Agent 对象");
    assert.strictEqual(calls[0].sender, ctx.liveAgents.get("owner-s"), "sender 必须是 agents 注册表里的同一 live Agent 对象");
    assert.strictEqual(calls[0].sender.id, "owner-s");
    assert.strictEqual(calls[0].target, "child-s1");
    assert.deepStrictEqual(calls[0].content, [{ type: "text", text: "请聚焦 A" }], "content 必须是 [{type:'text',text}]");
    assert.ok(calls[0].opts?.signal instanceof AbortSignal, "options.signal 必须是真实 AbortSignal 实例");
    assert.strictEqual(calls[0].self, ctx.services.subagents, "sendMessage 必须以 subagents 为 this");
    assert.strictEqual(calls[0].eventsAtCall, before + 1, "accepted 必须先于 sendMessage 调用发布");
    const added = events.slice(before);
    assert.deepStrictEqual(added.map((event) => event.stage), ["accepted", "applied"]);
    assert.strictEqual(added[0].controlId, result.controlId);
    assert.strictEqual(added[1].controlId, result.controlId);
    assert.strictEqual(added[0].action, "steer");
    assert.strictEqual(added[0].directionVersion, 1, "accepted 携带基线版本（投递成功后才递增）");
    assert.strictEqual(added[1].directionVersion, 2);
    assert.strictEqual(added[1].actorSessionId, "owner-s");
    assert.ok(!("code" in added[0]) && !("code" in added[1]));
    assert.strictEqual(reg.get(taskId)!.directionVersion, 2);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("非 owner → UNAUTHORIZED（accepted→rejected）；空 actor → UNAUTHORIZED 无事件；NOT_FOUND 无事件", async () => {
    const ctx = makeRc4Ctx();
    let sends = 0;
    ctx.services.subagents.sendMessage = () => { sends += 1; return "x"; };
    const { reg, events } = newRegistry({ ctx });
    const taskId = await seedRunning(reg, { owner: "owner-a", jobId: "job-a" });
    const intruder = await reg.steer({ taskId, actorSessionId: "owner-b", message: "越权" });
    assertRejected(events, intruder, "UNAUTHORIZED");
    assert.strictEqual(intruder.capability, undefined);
    const count1 = events.length;
    const emptyActor = await reg.steer({ taskId, actorSessionId: "", message: "x" });
    assert.strictEqual(emptyActor.ok, false);
    assert.strictEqual(emptyActor.code, "UNAUTHORIZED");
    assert.strictEqual(events.length, count1, "空 actor 早退不发事件");
    const missing = await reg.steer({ taskId: "bgt-none", actorSessionId: "owner-a", message: "x" });
    assert.strictEqual(missing.ok, false);
    assert.strictEqual(missing.code, "NOT_FOUND");
    assert.strictEqual(events.length, count1);
    assert.strictEqual(sends, 0);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("queued（尚未绑定子代理）/ 空 message → INVALID_STATE / CONFLICT", async () => {
    const ctx = makeRc4Ctx();
    let sends = 0;
    ctx.services.subagents.sendMessage = () => { sends += 1; return "x"; };
    const { reg, events } = newRegistry({ ctx });
    const taskId = await seedRunning(reg, { owner: "owner-q", jobId: "job-q" });
    const tooLong = await reg.steer({ taskId, actorSessionId: "owner-q", message: "   " });
    assertRejected(events, tooLong, "CONFLICT");
    assert.strictEqual(sends, 0);
    // 只提交 jobId、未绑定子代理 → state 仍 queued
    const draft = reg.prepareTask({ origin: "delegate", ownerSessionId: "owner-q2", parentSessionId: "owner-q2", skill: "co-fixer", title: "t" });
    await reg.bindJob(draft.taskId, "job-q2");
    const early = await reg.steer({ taskId: draft.taskId, actorSessionId: "owner-q2", message: "太早" });
    assertRejected(events, early, "INVALID_STATE");
    assert.strictEqual(sends, 0);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("sendMessage 异步拒绝 / 同步抛错 → rejected CONFLICT，任务仍 running，不冒充生效", async () => {
    for (const mode of ["reject", "throw"] as const) {
      const ctx = makeRc4Ctx();
      ctx.services.subagents.sendMessage = mode === "reject"
        ? async () => { throw new Error("inbox full"); }
        : () => { throw new Error("sync send boom"); };
      const { reg, events } = newRegistry({ ctx });
      const taskId = await seedRunning(reg, { owner: "owner-f", jobId: "job-f", childId: "child-f" });
      const result = await reg.steer({ taskId, actorSessionId: "owner-f", message: "继续" });
      assertRejected(events, result, "CONFLICT");
      assert.ok(String(result.reason).includes(mode === "reject" ? "inbox full" : "sync send boom"));
      assert.strictEqual(result.state, "running");
      assert.strictEqual(reg.get(taskId)!.state, "running");
      assert.strictEqual(reg.get(taskId)!.terminal, false);
      const stages = events.filter((event) => event.type === "background/control" && event.controlId === result.controlId).map((event) => event.stage);
      assert.deepStrictEqual(stages, ["accepted", "rejected"]);
      assert.strictEqual(result.directionVersion, 1, "投递失败不得推进 directionVersion");
      assert.strictEqual(reg.get(taskId)!.directionVersion, 1, "失败后 entry 版本保持基线");
      assertValidEvents(events);
      reg.dispose();
    }
  });

  await check("原生错误码透传：UNAUTHORIZED 进 code/errorCode；集合外原生码进 errorCode + CONFLICT；均不推进版本", async () => {
    for (const [nativeCode, expected] of [["UNAUTHORIZED", "UNAUTHORIZED"], ["INBOX_FULL", "CONFLICT"]] as const) {
      const ctx = makeRc4Ctx();
      ctx.services.subagents.sendMessage = () => {
        const error: any = new Error("send rejected by native");
        error.code = nativeCode;
        throw error;
      };
      const { reg, events } = newRegistry({ ctx });
      const taskId = await seedRunning(reg, { owner: "owner-code", jobId: "job-code", childId: "child-code" });
      const result = await reg.steer({ taskId, actorSessionId: "owner-code", message: "x" });
      assertRejected(events, result, expected);
      assert.strictEqual(result.errorCode, nativeCode, "原始原生错误码必须保留在 errorCode");
      assert.ok(String(result.reason).includes(nativeCode), "拒因须包含原生错误码");
      assert.strictEqual(result.directionVersion, 1);
      assert.strictEqual(reg.get(taskId)!.directionVersion, 1);
      assert.strictEqual(reg.get(taskId)!.state, "running");
      assertValidEvents(events);
      reg.dispose();
    }
  });

  await check("发送方不是活着的 Agent（agents 缺失 / get 返回 undefined）→ rejected UNAUTHORIZED 且不调用 sendMessage", async () => {
    for (const mode of ["no-service", "no-agent"] as const) {
      const ctx = makeRc4Ctx();
      let sends = 0;
      ctx.services.subagents.sendMessage = () => { sends += 1; return "x"; };
      if (mode === "no-service") delete ctx.services.agents;
      else ctx.services.agents = { get: () => undefined, list: () => [] };
      const { reg, events } = newRegistry({ ctx });
      const taskId = await seedRunning(reg, { owner: "owner-live", jobId: "job-live", childId: "child-live" });
      const result = await reg.steer({ taskId, actorSessionId: "owner-live", message: "x" });
      assertRejected(events, result, "UNAUTHORIZED");
      assert.strictEqual(sends, 0, "拿不到 live sender 时不得调用 sendMessage");
      assert.strictEqual(result.directionVersion, 1);
      assert.strictEqual(reg.get(taskId)!.directionVersion, 1);
      assert.strictEqual(reg.get(taskId)!.state, "running");
      assertValidEvents(events);
      reg.dispose();
    }
  });

  await check("S2：同一 task 的 steer 串行化——前一次 send 完成前后一次不进入 sendMessage；按最新 directionVersion 依次受理", async () => {
    const ctx = makeRc4Ctx();
    let releaseFirst: ((value: unknown) => void) | undefined;
    const order: string[] = [];
    const { reg, events, warns } = newRegistry({ ctx });
    ctx.services.subagents.sendMessage = (_sender: any, _target: string, content: any[]) => {
      const message = content[0]?.text;
      order.push("call:" + message);
      if (message === "first") return new Promise((resolve) => { releaseFirst = resolve; });
      return Promise.resolve({ id: "inbox-2" });
    };
    const taskId = await seedRunning(reg, { owner: "owner-d", jobId: "job-d", childId: "child-d" });
    const p1 = reg.steer({ taskId, actorSessionId: "owner-d", message: "first" });
    assert.ok(await waitFor(() => releaseFirst !== undefined, 300), "第一次 steer 已进入原生发送");
    const p2 = reg.steer({ taskId, actorSessionId: "owner-d", message: "second" });
    await delay(15);
    assert.deepStrictEqual(order, ["call:first"], "前一次 send 未完成时，后续 steer 不得进入 sendMessage");
    assert.strictEqual(reg.get(taskId)!.directionVersion, 1, "first 已受理但投递未完成（版本仍为基线 1，投递成功才递增），second 尚未受理");
    releaseFirst!("inbox-1");
    const r1 = await p1;
    assert.strictEqual(r1.ok, true, "串行化后 first 不再 STALE：" + JSON.stringify(r1));
    assert.strictEqual(r1.directionVersion, 2);
    assert.strictEqual(r1.messageId, "inbox-1");
    const r2 = await p2;
    assert.strictEqual(r2.ok, true, JSON.stringify(r2));
    assert.strictEqual(r2.directionVersion, 3);
    assert.strictEqual(r2.messageId, "inbox-2");
    assert.deepStrictEqual(order, ["call:first", "call:second"]);
    assert.strictEqual(events.filter((event) => event.type === "background/control" && event.stage === "applied" && event.action === "steer").length, 2);
    assert.strictEqual(reg.get(taskId)!.directionVersion, 3);
    assert.strictEqual(reg.get(taskId)!.state, "running");
    assertNoDroppedWarnings(warns);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("宿主缺少 subagents.sendMessage → rejected CAPABILITY_UNAVAILABLE（不调用不存在的接口）", async () => {
    const ctx = makeRc4Ctx();
    delete ctx.services.subagents.sendMessage;
    const { reg, events } = newRegistry({ ctx });
    const taskId = await seedRunning(reg, { owner: "owner-c", jobId: "job-c" });
    assert.strictEqual(reg.controlGate().canSteer, false);
    const result = await reg.steer({ taskId, actorSessionId: "owner-c", message: "x" });
    assertRejected(events, result, "CAPABILITY_UNAVAILABLE");
    assert.strictEqual(result.capability, "subagents.sendMessage");
    assert.ok(typeof result.fallback === "string" && result.fallback!.length > 0);
    reg.dispose();
  });

  await check("终态任务 steer → rejected TERMINAL，不再调用 sendMessage", async () => {
    const ctx = makeRc4Ctx();
    let sends = 0;
    ctx.services.sendMessage = undefined;
    ctx.services.subagents.sendMessage = () => { sends += 1; return "x"; };
    const { reg, events } = newRegistry({ ctx });
    const taskId = await seedRunning(reg, { owner: "owner-t", jobId: "job-t" });
    assert.strictEqual(await reg.settleTask(taskId, { state: "completed", outcome: "completed", stopReason: "completed" }), true);
    const before = events.length;
    const result = await reg.steer({ taskId, actorSessionId: "owner-t", message: "迟到指令" });
    assertRejected(events, result, "TERMINAL");
    assert.strictEqual(sends, 0);
    assert.strictEqual(result.state, "completed");
    assert.strictEqual(events.length, before + 2);
    reg.dispose();
  });

  // ═════════════════════════════════════════════════════════════════════════
  group("D. cancel / 竞态单次结算 / 成员隔离 / 整批取消 / releaseSession");

  await check("cancel running：accepted→state interrupting→control applied→state cancelled（S3：applied 先于终态）；handler 收到 taskId/jobId/reason/actor", async () => {
    const ctx = makeRc4Ctx();
    const cancels: any[] = [];
    const { reg, events } = newRegistry({ ctx });
    const taskId = await seedRunning(reg, {
      owner: "owner-k", jobId: "job-k", itemId: "tk", batchId: "batch-k",
      requestCancel: (info: any) => { cancels.push(info); },
    });
    const result = await reg.cancel({ taskId, actorSessionId: "owner-k", reason: "用户取消" });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.action, "cancel");
    assert.strictEqual(result.state, "cancelled");
    assert.strictEqual(result.directionVersion, 1);
    assert.deepStrictEqual(cancels, [{ taskId, jobId: "job-k", reason: "用户取消", actorSessionId: "owner-k" }]);
    const snap = reg.get(taskId)!;
    assert.strictEqual(snap.terminal, true);
    assert.strictEqual(snap.state, "cancelled");
    assert.strictEqual(snap.terminalState, "cancelled");
    assert.strictEqual(snap.outcome, undefined, "cancelled 不对应 outcome");
    assert.strictEqual(snap.reason, "用户取消");
    assert.strictEqual(snap.stopReason, "control-cancel");
    assert.ok(typeof snap.terminalAt === "number");
    const added = events.slice(3);
    assert.deepStrictEqual(added.map((event) => event.type === "background/control" ? "control:" + event.stage : "state:" + event.state), ["control:accepted", "state:interrupting", "control:applied", "state:cancelled"]);
    assert.strictEqual(added[0].controlId, result.controlId);
    assert.strictEqual(added[2].controlId, result.controlId);
    assert.strictEqual(added[2].stage, "applied");
    assert.strictEqual(added[1].previous, "running");
    assert.strictEqual(added[1].reason, "cancel-requested");
    assert.strictEqual(added[3].previous, "interrupting");
    assert.strictEqual(added[3].state, "cancelled");
    assert.strictEqual(added[3].outcome, undefined);
    assert.strictEqual(added[3].reason, "用户取消");
    assert.strictEqual(added[3].stopReason, "control-cancel");
    assertValidEvents(events);
    // 终态后再次 cancel → TERMINAL rejected；handler 不再被调用（闭包已释放）
    const again = await reg.cancel({ taskId, actorSessionId: "owner-k" });
    assertRejected(events, again, "TERMINAL");
    assert.strictEqual(cancels.length, 1);
    // dispose 不重复取消已终态任务
    reg.dispose();
    assert.strictEqual(cancels.length, 1);
  });

  await check("无 requestCancel 时走宿主 jobs.kill(jobId) 兜底；无 kill 且无 handler → CAPABILITY_UNAVAILABLE", async () => {
    const ctx = makeRc4Ctx();
    const killed: any[] = [];
    ctx.services.jobs.kill = (jobId: string, caller?: string) => { killed.push({ jobId, caller }); return { jobId, status: "killed" }; };
    const { reg, events } = newRegistry({ ctx });
    const taskId = await seedRunning(reg, { owner: "owner-fb", jobId: "job-fb" });
    const result = await reg.cancel({ taskId, actorSessionId: "owner-fb" });
    assert.strictEqual(result.ok, true);
    // 缺陷 2：原生 jobs.kill(id, caller) 有 owner 围栏，必须把 actor/owner session id 作 caller 传入。
    assert.deepStrictEqual(killed, [{ jobId: "job-fb", caller: "owner-fb" }], "jobs.kill 必须带 caller=owner session id");
    assertValidEvents(events);
    reg.dispose();

    const ctx2 = makeRc4Ctx();
    delete ctx2.services.jobs.kill;
    const second = newRegistry({ ctx: ctx2 });
    const t2 = await seedRunning(second.reg, { owner: "owner-fb2", jobId: "job-fb2" });
    const denied = await second.reg.cancel({ taskId: t2, actorSessionId: "owner-fb2" });
    assertRejected(second.events, denied, "CAPABILITY_UNAVAILABLE");
    assert.strictEqual(second.reg.get(t2)!.state, "running", "拒绝不改状态");
    second.reg.dispose();
  });

  await check("兜底 jobs.kill 明确失败（JOB_FOREIGN_SESSION）→ rejected CONFLICT + stillActive + errorCode，保留 interrupting 不冒充已取消", async () => {
    const ctx = makeRc4Ctx();
    ctx.services.jobs.kill = () => {
      const error: any = new Error("job job-fk belongs to another session");
      error.code = "JOB_FOREIGN_SESSION";
      throw error;
    };
    const { reg, events } = newRegistry({ ctx });
    const taskId = await seedRunning(reg, { owner: "owner-fk", jobId: "job-fk" });
    const result = await reg.cancel({ taskId, actorSessionId: "owner-fk" });
    assertRejected(events, result, "CONFLICT");
    assert.strictEqual(result.stillActive, true, "kill 失败时任务仍在运行");
    assert.strictEqual(result.errorCode, "JOB_FOREIGN_SESSION", "原始原生错误码必须透传");
    assert.ok(String(result.reason).includes("JOB_FOREIGN_SESSION"));
    const snap = reg.get(taskId)!;
    assert.strictEqual(snap.state, "interrupting", "失败保留 interrupting，可再次 cancel");
    assert.strictEqual(snap.terminal, false);
    assert.strictEqual(snap.cancelFailed?.code, "JOB_FOREIGN_SESSION");
    assert.strictEqual(terminalEventsOf(events, taskId).length, 0, "kill 失败不得结算 cancelled");
    assertValidEvents(events);
    // 后续真实完成仍按自然终态结算，与「stillActive」当时的判断一致。
    assert.strictEqual(await reg.settleTask(taskId, { state: "completed", outcome: "completed", stopReason: "completed" }), true);
    assert.strictEqual(reg.get(taskId)!.state, "completed");
    assert.strictEqual(terminalEventsOf(events, taskId).length, 1);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("非 owner cancel → UNAUTHORIZED 不调 handler；空 actor → UNAUTHORIZED 无事件；缺 jobId → INVALID_STATE", async () => {
    let calls = 0;
    const { reg, events } = newRegistry();
    const taskId = await seedRunning(reg, { owner: "owner-o", jobId: "job-o", requestCancel: () => { calls += 1; } });
    const bad = await reg.cancel({ taskId, actorSessionId: "someone-else" });
    assertRejected(events, bad, "UNAUTHORIZED");
    const before = events.length;
    const empty = await reg.cancel({ taskId, actorSessionId: "" });
    assert.strictEqual(empty.ok, false);
    assert.strictEqual(empty.code, "UNAUTHORIZED");
    assert.strictEqual(events.length, before);
    assert.strictEqual(calls, 0);
    assert.strictEqual(reg.get(taskId)!.state, "running");
    const draft = reg.prepareTask({ origin: "delegate", ownerSessionId: "owner-o", parentSessionId: "owner-o", skill: "co-fixer", title: "t" });
    const unsubmitted = await reg.cancel({ taskId: draft.taskId, actorSessionId: "owner-o" });
    assert.strictEqual(unsubmitted.ok, false);
    assert.strictEqual(unsubmitted.code, "INVALID_STATE");
    assert.strictEqual(calls, 0);
    reg.dispose();
  });

  await check("竞态：自然完成先到 → 随后 cancel 得 TERMINAL，終态事件只一次，handler 不执行", async () => {
    let calls = 0;
    const { reg, events } = newRegistry();
    const taskId = await seedRunning(reg, { owner: "owner-r", jobId: "job-r", requestCancel: () => { calls += 1; } });
    assert.strictEqual(await reg.settleTask(taskId, { state: "completed", outcome: "completed", stopReason: "completed" }), true);
    const afterSettle = events.length;
    assert.strictEqual(terminalEventsOf(events, taskId).length, 1);
    assert.strictEqual(lastOf(events).state, "completed");
    assert.strictEqual(lastOf(events).outcome, "completed");
    assert.strictEqual(lastOf(events).previous, "running");
    const cancelResult = await reg.cancel({ taskId, actorSessionId: "owner-r" });
    assertRejected(events, cancelResult, "TERMINAL");
    assert.strictEqual(cancelResult.state, "completed");
    assert.strictEqual(calls, 0);
    assert.strictEqual(terminalEventsOf(events, taskId).length, 1);
    assert.strictEqual(events.slice(afterSettle).filter((event) => event.type === "background/state").length, 0, "TERMINAL 拒绝不得发布状态事件");
    assert.strictEqual(reg.get(taskId)!.state, "completed");
    assert.strictEqual(await reg.settleTask(taskId, { state: "failed", outcome: "failed" }), false);
    assert.strictEqual(terminalEventsOf(events, taskId).length, 1);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("竞态：cancel 先结算 → 随后到达的自然完成被 first-wins 忽略，状态保持 cancelled 且只发一次终态", async () => {
    const { reg, events } = newRegistry();
    const taskId = await seedRunning(reg, { owner: "owner-r2", jobId: "job-r2", requestCancel: () => {} });
    const cancelResult = await reg.cancel({ taskId, actorSessionId: "owner-r2" });
    assert.strictEqual(cancelResult.ok, true);
    assert.strictEqual(await reg.settleTask(taskId, { state: "completed", outcome: "completed", stopReason: "completed" }), false);
    assert.strictEqual(reg.get(taskId)!.state, "cancelled");
    assert.strictEqual(reg.get(taskId)!.terminalState, "cancelled");
    assert.strictEqual(reg.get(taskId)!.stopReason, "control-cancel");
    assert.strictEqual(terminalEventsOf(events, taskId).length, 1);
    assert.strictEqual(lastOf(terminalEventsOf(events, taskId)).state, "cancelled");
    assert.strictEqual(events.filter((event) => event.type === "background/state" && event.state === "completed").length, 0);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("竞态：同一 tick 并发 cancel 与 settleTask → 恰好一方胜出，只结算一次", async () => {
    for (let round = 0; round < 6; round += 1) {
      let calls = 0;
      const { reg, events } = newRegistry();
      const taskId = await seedRunning(reg, { owner: "owner-race", jobId: "job-race-" + round, requestCancel: () => { calls += 1; } });
      const [cancelResult, settled] = await Promise.all([
        reg.cancel({ taskId, actorSessionId: "owner-race" }),
        reg.settleTask(taskId, { state: "completed", outcome: "completed", stopReason: "completed" }),
      ]);
      const snap = reg.get(taskId)!;
      assert.strictEqual(snap.terminal, true);
      assert.strictEqual(terminalEventsOf(events, taskId).length, 1, "第 " + round + " 轮只能有一个终态事件");
      if (cancelResult.ok) {
        assert.strictEqual(settled, false);
        assert.strictEqual(snap.state, "cancelled");
        assert.strictEqual(calls, 1);
      } else {
        assert.strictEqual(cancelResult.code, "TERMINAL");
        assert.strictEqual(settled, true);
        assert.strictEqual(snap.state, "completed");
        // S1：cancel 改为两阶段（先发 accepted/interrupting，再在锁外调 handler）。settle 先拿锁时
        // handler 不会被调用（0）；cancel 阶段1 先拿锁时 handler 已调用一次（1），随后被 first-wins 挡掉。
        assert.ok(calls === 0 || calls === 1, "handler 至多调用一次，实际 " + calls);
      }
      assertValidEvents(events);
      reg.dispose();
    }
  });

  await check("成员隔离：同批 A/B 各用各的 requestCancel/jobId；cancel A 不触碰 B；cancelBatch 可按 itemId 只取消一项或整批", async () => {
    const handlers: Record<string, any[]> = { A: [], B: [], C: [] };
    const { reg, events } = newRegistry();
    const taskA = await seedRunning(reg, { owner: "owner-m", jobId: "job-A", itemId: "item-A", batchId: "batch-m", childId: "child-A", requestCancel: (info: any) => handlers.A.push(info) });
    const taskB = await seedRunning(reg, { owner: "owner-m", jobId: "job-B", itemId: "item-B", batchId: "batch-m", childId: "child-B", requestCancel: (info: any) => handlers.B.push(info) });
    const taskC = await seedRunning(reg, { owner: "owner-m", jobId: "job-C", itemId: "item-C", batchId: "batch-other", childId: "child-C", requestCancel: (info: any) => handlers.C.push(info) });
    // 只取消 A
    const resA = await reg.cancel({ taskId: taskA, actorSessionId: "owner-m", reason: "只取消 A" });
    assert.strictEqual(resA.ok, true);
    assert.deepStrictEqual(handlers.A.map((info) => info.jobId), ["job-A"]);
    assert.strictEqual(handlers.B.length, 0);
    assert.strictEqual(handlers.C.length, 0);
    assert.strictEqual(reg.get(taskA)!.state, "cancelled");
    assert.strictEqual(reg.get(taskB)!.state, "running");
    assert.strictEqual(reg.get(taskB)!.terminal, false);
    assert.strictEqual(reg.get(taskC)!.state, "running");
    assert.strictEqual(reg.get(taskB)!.directionVersion, 1);
    // 按 itemId 只取消同批的 B（已终态的 A 不在目标集）
    const scoped = await reg.cancelBatch({ batchId: "batch-m", itemId: "item-B", actorSessionId: "owner-m", reason: "按成员取消" });
    assert.strictEqual(scoped.length, 1);
    assert.strictEqual(scoped[0].ok, true);
    assert.strictEqual(scoped[0].taskId, taskB);
    assert.deepStrictEqual(handlers.B.map((info) => info.jobId), ["job-B"]);
    assert.strictEqual(handlers.C.length, 0, "别的批次不受影响");
    assert.strictEqual(reg.get(taskC)!.state, "running");
    // 整批取消另一个批次（C 单独）用无 itemId 的 cancelBatch
    const whole = await reg.cancelBatch({ batchId: "batch-other", actorSessionId: "owner-m", reason: "整批取消" });
    assert.strictEqual(whole.length, 1);
    assert.strictEqual(whole[0].taskId, taskC);
    assert.deepStrictEqual(handlers.C.map((info) => info.jobId), ["job-C"]);
    // 已全部终态后再整批取消 → 空目标集
    const none = await reg.cancelBatch({ batchId: "batch-m", actorSessionId: "owner-m" });
    assert.strictEqual(none.length, 0);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("releaseSession：只取消该 owner 的在途任务、丢弃未提交草稿；其它 owner 不受影响；purgeTerminal 清终态记录", async () => {
    const calls: string[] = [];
    const { reg, events } = newRegistry();
    const liveOurs = await seedRunning(reg, { owner: "owner-us", jobId: "job-us1", childId: "child-us1", requestCancel: (info: any) => calls.push("us1:" + info.jobId + ":" + info.reason + ":" + info.actorSessionId) });
    const doneOurs = await seedRunning(reg, { owner: "owner-us", jobId: "job-us2", childId: "child-us2", itemId: "t2" });
    assert.strictEqual(await reg.settleTask(doneOurs, { state: "completed", outcome: "completed" }), true);
    const draftOurs = reg.prepareTask({ origin: "delegate", ownerSessionId: "owner-us", parentSessionId: "owner-us", skill: "co-fixer", title: "draft" });
    const liveTheirs = await seedRunning(reg, { owner: "owner-them", jobId: "job-them", childId: "child-them", requestCancel: (info: any) => calls.push("them:" + info.jobId) });
    const released = await reg.releaseSession("owner-us", { reason: "session-closed" });
    assert.strictEqual(released.length, 1);
    assert.strictEqual(released[0].ok, true);
    assert.strictEqual(released[0].taskId, liveOurs);
    assert.deepStrictEqual(calls, ["us1:job-us1:session-closed:owner-us"]);
    assert.strictEqual(reg.get(liveOurs)!.state, "cancelled");
    assert.strictEqual(reg.get(draftOurs.taskId), undefined, "未提交草稿被清理");
    assert.ok(reg.get(doneOurs) !== undefined, "默认保留终态查询记录");
    assert.strictEqual(reg.get(doneOurs)!.state, "completed");
    assert.strictEqual(reg.get(liveTheirs)!.state, "running");
    assert.strictEqual(reg.stats().active, 1);
    assert.strictEqual(reg.stats().terminal, 2);
    const purged = await reg.releaseSession("owner-us", { purgeTerminal: true });
    assert.strictEqual(purged.length, 0);
    assert.strictEqual(reg.get(liveOurs), undefined);
    assert.strictEqual(reg.get(doneOurs), undefined);
    assert.strictEqual(reg.stats().terminal, 0);
    assert.strictEqual(reg.get(liveTheirs)!.state, "running");
    assertValidEvents(events);
    reg.dispose();
  });

  // ═════════════════════════════════════════════════════════════════════════
  group("E. pause / resume：rc.4 能力门控拒绝（CAPABILITY_UNAVAILABLE），不宣称支持");

  await check("rc.4：controlGate 明确 canPause/canResume/pauseResumeSupported=false；pause/resume 均被拒且状态不变", async () => {
    const ctx = makeRc4Ctx();
    const { reg, events } = newRegistry({ ctx });
    const gate = reg.controlGate();
    assert.strictEqual(gate.canSubmitBackground, true);
    assert.strictEqual(gate.canSteer, true);
    assert.strictEqual(gate.canCancel, true);
    assert.strictEqual(gate.canPause, false);
    assert.strictEqual(gate.canResume, false);
    assert.strictEqual(gate.pauseResumeSupported, false);
    assert.strictEqual(reg.nativeReport().background.canPause, false);
    const taskId = await seedRunning(reg, { owner: "owner-p", jobId: "job-p", childId: "child-p" });
    const before = events.length;
    const paused = await reg.pause({ taskId, actorSessionId: "owner-p" });
    assertRejected(events, paused, "CAPABILITY_UNAVAILABLE");
    assert.strictEqual(paused.action, "pause");
    assert.strictEqual(paused.ok, false);
    assert.strictEqual(paused.capability, "subagents.pauseResume");
    assert.ok(typeof paused.fallback === "string" && paused.fallback!.length > 0);
    assert.strictEqual(reg.get(taskId)!.state, "running");
    assert.strictEqual(reg.get(taskId)!.terminal, false);
    assert.strictEqual(reg.get(taskId)!.directionVersion, 1);
    const resumed = await reg.resume({ taskId, actorSessionId: "owner-p" });
    assertRejected(events, resumed, "CAPABILITY_UNAVAILABLE");
    assert.strictEqual(resumed.action, "resume");
    assert.ok(typeof resumed.capability === "string" && resumed.capability!.includes("pause"));
    assert.strictEqual(reg.get(taskId)!.state, "running");
    const states = events.slice(before).filter((event) => event.type === "background/state").map((event) => event.state);
    assert.ok(!states.includes("paused") && !states.includes("interrupting"), "拒绝不得发布 paused/interrupting 状态");
    assertValidEvents(events);
    reg.dispose();
  });

  await check("门控放行但未接真实执行器 → 仍 CAPABILITY_UNAVAILABLE；注入执行器后才真正 paused/running", async () => {
    const ctx = makeRc4Ctx();
    const base = detectNativeCapabilities(ctx);
    const baseGate = base.background;
    const fakeReport: any = {
      ...base,
      background: {
        ...baseGate,
        canPause: true, canResume: true, pauseResumeSupported: true,
        actions: {
          ...baseGate.actions,
          pause: { ...baseGate.actions.pause, available: true },
          resume: { ...baseGate.actions.resume, available: true },
        },
      },
    };
    const withoutAdapters = newRegistry({ ctx, report: () => fakeReport });
    const taskId = await seedRunning(withoutAdapters.reg, { owner: "owner-g", jobId: "job-g", childId: "child-g" });
    const denied = await withoutAdapters.reg.pause({ taskId, actorSessionId: "owner-g" });
    assertRejected(withoutAdapters.events, denied, "CAPABILITY_UNAVAILABLE");
    assert.strictEqual(denied.capability, "subagents.pauseResume");
    assert.strictEqual(withoutAdapters.reg.get(taskId)!.state, "running");
    withoutAdapters.reg.dispose();

    const seen: string[] = [];
    const withAdapters = newRegistry({ ctx, report: () => fakeReport, hostAdapters: { pause: (info: any) => { seen.push("pause:" + info.taskId + ":" + info.childSessionId); }, resume: (info: any) => { seen.push("resume:" + info.taskId); } } });
    const id = await seedRunning(withAdapters.reg, { owner: "owner-g", jobId: "job-g2", childId: "child-g2" });
    const paused = await withAdapters.reg.pause({ taskId: id, actorSessionId: "owner-g" });
    assert.strictEqual(paused.ok, true, JSON.stringify(paused));
    assert.strictEqual(paused.state, "paused");
    assert.strictEqual(withAdapters.reg.get(id)!.state, "paused");
    assert.deepStrictEqual(seen, ["pause:" + id + ":child-g2"]);
    const resumeResult = await withAdapters.reg.resume({ taskId: id, actorSessionId: "owner-g" });
    assert.strictEqual(resumeResult.ok, true, JSON.stringify(resumeResult));
    assert.strictEqual(resumeResult.state, "running");
    assert.strictEqual(withAdapters.reg.get(id)!.state, "running");
    assert.deepStrictEqual(seen, ["pause:" + id + ":child-g2", "resume:" + id]);
    const stateEvents = withAdapters.events.filter((event) => event.taskId === id && event.type === "background/state").map((event) => event.state);
    assert.deepStrictEqual(stateEvents, ["queued", "running", "interrupting", "paused", "running"]);
    assertValidEvents(withAdapters.events);
    withAdapters.reg.dispose();
  });

  // ═════════════════════════════════════════════════════════════════════════
  group("F. 清理：终态上限淘汰 / dispose / 订阅与发布抛错隔离 / 事件全量校验");

  await check("终态记录按每 owner 上限淘汰最旧，只保留轻量终态快照可查询", async () => {
    const { reg, events } = newRegistry({ maxTerminalPerOwner: 2, maxTerminalTotal: 10 });
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const taskId = await seedRunning(reg, { owner: "owner-cap", jobId: "job-cap-" + i, childId: "child-cap-" + i, itemId: "t" + i });
      ids.push(taskId);
      assert.strictEqual(await reg.settleTask(taskId, { state: "completed", outcome: "completed", stopReason: "completed" }), true);
    }
    assert.strictEqual(reg.get(ids[0]), undefined, "最旧终态被淘汰");
    assert.ok(reg.get(ids[1]) !== undefined && reg.get(ids[2]) !== undefined);
    assert.strictEqual(reg.list({ ownerSessionId: "owner-cap" }).length, 2);
    assert.strictEqual(reg.stats().active, 0);
    assert.strictEqual(reg.stats().terminal, 2);
    assert.strictEqual(reg.list({ terminal: true }).length, 2);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("dispose：对在途任务调用 requestCancel 后清空全部记录/监听/批次队列，且幂等", async () => {
    const cancels: any[] = [];
    const { reg, events } = newRegistry();
    const live = await seedRunning(reg, { owner: "owner-x", jobId: "job-x", requestCancel: (info: any) => cancels.push(info) });
    const terminal = await seedRunning(reg, { owner: "owner-x", jobId: "job-x2", childId: "child-x2" });
    await reg.settleTask(terminal, { state: "failed", outcome: "failed", reason: "boom" });
    assert.strictEqual(reg.stats().active, 1);
    const off = reg.on(() => {});
    assert.strictEqual(reg.stats().listeners, 1);
    reg.dispose();
    assert.strictEqual(cancels.length, 1);
    assert.strictEqual(cancels[0].jobId, "job-x");
    assert.strictEqual(cancels[0].reason, "registry-disposed");
    assert.deepStrictEqual(reg.stats(), { active: 0, terminal: 0, listeners: 0 });
    assert.strictEqual(reg.get(live), undefined);
    assert.strictEqual(reg.get(terminal), undefined);
    const publishedBefore = events.length;
    assert.strictEqual(await reg.settleTask(live, { state: "completed" }), false);
    off();
    assert.strictEqual(events.length, publishedBefore, "dispose 后不再发布");
    reg.dispose();
    assert.strictEqual(cancels.length, 1, "dispose 幂等");
  });

  await check("订阅者/发布回调抛错被隔离：不影响状态落定、其它监听者照常收到；on() 可退订", async () => {
    const seen: any[] = [];
    const events: any[] = [];
    const reg = createBackgroundTaskRegistry({
      publish: (event: any) => { events.push(event); throw new Error("publish boom"); },
    });
    const offBad = reg.on(() => { throw new Error("bad listener"); });
    const offGood = reg.on((event: any) => { seen.push(event); });
    const taskId = await seedRunning(reg, { owner: "owner-iso", jobId: "job-iso" });
    assert.strictEqual(reg.get(taskId)!.state, "running");
    assert.ok(events.length >= 3 && seen.length === events.length, "坏监听者不阻断好监听者与后续发布");
    offBad();
    offGood();
    const before = seen.length;
    await reg.bindAttempt(taskId, { attempt: 2, dispatchId: "d-2", childSessionId: "c-2" });
    assert.strictEqual(seen.length, before, "退订后不再收到");
    assert.strictEqual(reg.stats().listeners, 0);
    reg.dispose();
  });

  await check("所有已发布事件通过 cohub.background/1 冻结校验器，eventId 全局唯一，终态后不再发事件", async () => {
    assert.ok(publishedAll.length > 30, "应有足够事件样本（实际 " + publishedAll.length + "）");
    assertValidEvents(publishedAll);
    assert.strictEqual(new Set(publishedAll.map((event) => event.eventId)).size, publishedAll.length);
    for (const event of publishedAll) {
      assert.strictEqual(event.protocol, "cohub.background/1");
      assert.strictEqual(event.version, 1);
      assert.ok(["background/task-created", "background/control", "background/state"].includes(event.type));
    }
  });

  // ═════════════════════════════════════════════════════════════════════════
  group("G. delegate 工具集成：默认前台；显式/配置统一判定；绑定与结算；已启动不回退");

  await check("delegate 显式 background:false → 前台内联等待结果，不触 jobs，无控制表记录（0.17.0：缺省已改为后台）", async () => {
    const { reg } = newRegistry();
    const h = makeDelegateHarness({ config: { backgroundTasks: reg } });
    const text: string = await h.tool.execute({ skill: "co-fixer", prompt: "做点事", background: false }, h.exec);
    assert.ok(text.includes("OK-DELEGATE-1"), "应返回前台子代理正文：" + text.slice(0, 120));
    assert.ok(!text.includes("后台"));
    assert.strictEqual(h.records.length, 0);
    assert.strictEqual(h.spawned.length, 1);
    assert.strictEqual(reg.list().length, 0);
    assert.strictEqual(reg.stats().active, 0);
    reg.dispose();
  });

  await check("delegate 默认（缺省 background / 无 delegateBackground 配置）→ 后台提交；立即返回 jobId，绑定 jobId→childSessionId，完成结算 completed", async () => {
    const { reg, events } = newRegistry();
    const h = makeDelegateHarness({ config: { backgroundTasks: reg } });
    const text: string = await h.tool.execute({ skill: "co-fixer", prompt: "后台干活" }, h.exec);
    assert.ok(text.includes("后台") && text.includes("djob-1"), "应立即返回后台回执与 jobId：" + text.slice(0, 200));
    assert.ok(!text.includes("OK-DELEGATE-1"), "提交回执不得冒充完成");
    assert.strictEqual(h.records.length, 1);
    assert.strictEqual(h.spawned.length, 1);
    const task = reg.list({ ownerSessionId: "p-del" })[0]!;
    assert.ok(task !== undefined, "owner 应为调用方 p-del");
    assert.strictEqual(task.origin, "delegate");
    assert.strictEqual(task.skill, "co-fixer");
    assert.strictEqual(task.jobId, "djob-1");
    assert.strictEqual(reg.findByJobId("djob-1")?.taskId, task.taskId);
    assert.ok(task.childSessionId === undefined || task.childSessionId.length > 0);
    assert.ok(await waitFor(() => reg.get(task.taskId)?.childSessionId !== undefined, 500), "绑定回调应写入 childSessionId");
    const running = reg.get(task.taskId)!;
    assert.strictEqual(running.state, "running");
    assert.strictEqual(running.childSessionId, "dchild-1");
    assert.strictEqual(running.runId, "dchild-1");
    assert.strictEqual(running.attempt, 1);
    assert.ok(typeof running.dispatchId === "string" && running.dispatchId.length > 0);
    assert.strictEqual(running.terminal, false);
    const done = await h.records[0].done;
    assert.strictEqual(done.status, "completed");
    assert.ok(String(done.result).includes("OK-DELEGATE-1"));
    const finished = reg.get(task.taskId)!;
    assert.strictEqual(finished.state, "completed");
    assert.strictEqual(finished.terminal, true);
    assert.strictEqual(finished.outcome, "completed");
    assert.strictEqual(finished.stopReason, "completed");
    assert.strictEqual(h.records[0].cancelCalls, 0, "自然完成不得被取消");
    assert.strictEqual(events.filter((event) => event.type === "background/state" && event.state === "completed" && event.taskId === task.taskId).length, 1);
    assert.ok(events.some((event) => event.type === "background/task-created" && event.taskId === task.taskId && event.jobId === "djob-1" && event.dispatchId === running.dispatchId));
    const stateEvents = events.filter((event) => event.type === "background/state" && event.taskId === task.taskId).map((event) => event.state);
    assert.deepStrictEqual(stateEvents, ["queued", "running", "completed"]);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("delegate 矩阵（0.17.0）：缺省一律后台（不按角色/defaultFor）；显式 false 才前台；显式 true 仍后台；遗留 delegateBackground 配置（含 settings 热配置）不再参与判定", async () => {
    // 缺省 + 无任何 delegateBackground 配置：任意角色都后台
    for (const skill of ["co-fixer", "co-explorer"]) {
      const { reg } = newRegistry();
      const h = makeDelegateHarness({ config: { backgroundTasks: reg } });
      const text: string = await h.tool.execute({ skill, prompt: "x" }, h.exec);
      assert.ok(text.includes("后台") && text.includes("djob-1"), "缺省应后台返回 jobId：" + text.slice(0, 200));
      assert.ok(!text.includes("OK-DELEGATE-1"), "提交回执不得冒充完成");
      assert.strictEqual(h.records.length, 1);
      await h.records[0].done;
      reg.dispose();
    }
    // 显式 false（即使带旧配置 enabled:true + defaultFor 命中）→ 前台内联
    {
      const { reg } = newRegistry();
      const h = makeDelegateHarness({ config: { backgroundTasks: reg, delegateBackground: { enabled: true, defaultFor: ["co-fixer"] } } });
      const text: string = await h.tool.execute({ skill: "co-fixer", prompt: "x", background: false }, h.exec);
      assert.ok(text.includes("OK-DELEGATE-1") && !text.includes("后台提交"));
      assert.strictEqual(h.records.length, 0);
      assert.strictEqual(reg.list().length, 0);
      reg.dispose();
    }
    // 显式 true（带旧配置 enabled:false + 空 defaultFor）→ 后台
    {
      const { reg } = newRegistry();
      const h = makeDelegateHarness({ config: { backgroundTasks: reg, delegateBackground: { enabled: false, defaultFor: [] } } });
      const text: string = await h.tool.execute({ skill: "co-fixer", prompt: "x", background: true }, h.exec);
      assert.ok(text.includes("后台") && text.includes("djob-1"));
      assert.strictEqual(h.records.length, 1);
      await h.records[0].done;
      reg.dispose();
    }
    // 遗留 delegateBackground（静态 config 与 settings 热配置）不再读取：缺省仍后台，defaultFor 为空/通配符也不影响
    {
      const { reg } = newRegistry();
      const h = makeDelegateHarness({
        config: { backgroundTasks: reg, delegateBackground: { enabled: false, defaultFor: [] } },
        settings: { delegateBackground: { enabled: false, defaultFor: ["*"] } },
      });
      const text: string = await h.tool.execute({ skill: "co-fixer", prompt: "x" }, h.exec);
      assert.ok(text.includes("后台") && text.includes("djob-1"), "遗留 delegateBackground 不得把默认拉回前台：" + text.slice(0, 200));
      assert.strictEqual(h.records.length, 1);
      await h.records[0].done;
      reg.dispose();
    }
  });

  await check("delegate 默认后台提交失败且 run 尚未启动 → 确认未提交才回退前台（附原因），草稿被清理", async () => {
    const { reg } = newRegistry();
    const jobs = { start() { throw new Error("jobs capacity full"); }, kill() {} };
    const h = makeDelegateHarness({ config: { backgroundTasks: reg }, jobs });
    const text: string = await h.tool.execute({ skill: "co-fixer", prompt: "x" }, h.exec);
    assert.ok(text.includes("后台不可用，已回退前台同步执行"), "应回退前台并注明原因：" + text.slice(0, 200));
    assert.ok(text.includes("jobs capacity full"));
    assert.ok(text.includes("OK-DELEGATE-1"));
    assert.strictEqual(h.records.length, 0);
    assert.strictEqual(h.spawned.length, 1, "回退只派发一次");
    assert.strictEqual(reg.list().length, 0, "未提交草稿不残留");
    assert.deepStrictEqual(reg.stats(), { active: 0, terminal: 0, listeners: 0 });
    reg.dispose();
  });

  await check("delegate 默认后台 start() 未返回 jobId 且未启动 run → 未提交才回退前台，草稿清理", async () => {
    const { reg } = newRegistry();
    const jobs = { start() { return undefined; }, kill() {} };
    const h = makeDelegateHarness({ config: { backgroundTasks: reg }, jobs });
    const text: string = await h.tool.execute({ skill: "co-fixer", prompt: "x" }, h.exec);
    assert.ok(text.includes("后台不可用，已回退前台同步执行"));
    assert.ok(text.includes("未返回 jobId"));
    assert.ok(text.includes("OK-DELEGATE-1"));
    assert.strictEqual(h.spawned.length, 1);
    assert.strictEqual(reg.list().length, 0);
    reg.dispose();
  });

  await check("delegate start() 已执行 run 后抛错（含兼容性错误字样）→ 中止并抛错，不重试、不回退前台、不重复派发", async () => {
    const { reg } = newRegistry();
    let startCalls = 0;
    const jobs = {
      start(spec: any) {
        startCalls += 1;
        spec.run();
        throw new Error("is not the registered agent instance");
      },
      kill() {},
    };
    const h = makeDelegateHarness({ config: { backgroundTasks: reg }, jobs });
    let error: any;
    let text: any;
    try {
      text = await h.tool.execute({ skill: "co-fixer", prompt: "x", background: true }, h.exec);
    } catch (thrown) {
      error = thrown;
    }
    assert.strictEqual(text, undefined, "不得返回前台正文");
    assert.ok(error instanceof Error, "应抛错");
    assert.ok(error.message.includes("不再回退前台重复派发"), "错误应说明已中止不回退：" + error.message);
    assert.strictEqual(startCalls, 1, "不得二次调用 jobs.start 重试");
    assert.ok(await waitFor(() => h.spawned.length === 1, 300));
    await delay(10);
    assert.strictEqual(h.spawned.length, 1, "已启动的子代理不得被前台重复派发");
    assert.strictEqual(reg.list().length, 0, "启动失败的草稿被丢弃");
    assert.deepStrictEqual(reg.stats(), { active: 0, terminal: 0, listeners: 0 });
    reg.dispose();
  });

  await check("delegate start() 执行 run 后返回 undefined（无 jobId）→ 中止并抛错，不回退前台", async () => {
    const { reg } = newRegistry();
    let startCalls = 0;
    const jobs = {
      start(spec: any) { startCalls += 1; spec.run(); return undefined; },
      kill() {},
    };
    const h = makeDelegateHarness({ config: { backgroundTasks: reg }, jobs });
    let error: any;
    try {
      await h.tool.execute({ skill: "co-fixer", prompt: "x", background: true }, h.exec);
    } catch (thrown) {
      error = thrown;
    }
    assert.ok(error instanceof Error, "应抛错");
    assert.ok(error.message.includes("未返回 jobId") && error.message.includes("不再回退前台重复派发"), error.message);
    assert.strictEqual(startCalls, 1);
    assert.ok(await waitFor(() => h.spawned.length === 1, 300));
    await delay(10);
    assert.strictEqual(h.spawned.length, 1);
    assert.strictEqual(reg.list().length, 0);
    reg.dispose();
  });

  await check("delegate 后台任务经控制表 cancel：jobs.kill/abort 被调用，取消先结算 cancelled，job done 为 killed 且不覆盖终态", async () => {
    const { reg, events } = newRegistry();
    const h = makeDelegateHarness({ config: { backgroundTasks: reg }, delayMs: 50 });
    const text: string = await h.tool.execute({ skill: "co-fixer", prompt: "长任务" }, h.exec);
    assert.ok(text.includes("djob-1"));
    const taskId = reg.list({ ownerSessionId: "p-del" })[0]!.taskId;
    assert.ok(await waitFor(() => reg.get(taskId)?.state === "running" && reg.get(taskId)?.childSessionId !== undefined, 500));
    const rec = h.records[0];
    const cancelled = await reg.cancel({ taskId, actorSessionId: "p-del", reason: "别做了" });
    assert.strictEqual(cancelled.ok, true);
    assert.strictEqual(cancelled.state, "cancelled");
    assert.strictEqual(rec.cancelCalls, 1, "requestCancel 应调用宿主 jobs.kill → cancel");
    const settled = await rec.done;
    assert.strictEqual(settled.status, "killed");
    assert.strictEqual(reg.get(taskId)!.state, "cancelled", "killed 到达不得覆盖 cancel 已结算的终态");
    assert.strictEqual(reg.get(taskId)!.reason, "别做了");
    assert.strictEqual(terminalEventsOf(events, taskId).length, 1);
    assert.strictEqual(terminalEventsOf(events, taskId)[0].state, "cancelled");
    assert.strictEqual(events.filter((event) => event.type === "background/control" && event.action === "cancel" && event.taskId === taskId).map((event) => event.stage).join(","), "accepted,applied");
    const appliedIdx = events.findIndex((event) => event.type === "background/control" && event.action === "cancel" && event.taskId === taskId && event.stage === "applied");
    const terminalIdx = events.findIndex((event) => event === terminalEventsOf(events, taskId)[0]);
    assert.ok(appliedIdx >= 0 && terminalIdx >= 0 && appliedIdx < terminalIdx, "S3：cancel 的 control applied 必须先于 cancelled 终态 state 发出");
    assertValidEvents(events);
    reg.dispose();
  });

  await check("delegate 后台任务 cancel 时 jobs.kill 失败 → 不 abort 本地运行体，任务自然完成并结算 completed", async () => {
    const { reg, events, warns } = newRegistry();
    const h = makeDelegateHarness({ config: { backgroundTasks: reg }, delayMs: 60 });
    const text: string = await h.tool.execute({ skill: "co-fixer", prompt: "长任务" }, h.exec);
    assert.ok(text.includes("djob-1"), text.slice(0, 200));
    const taskId = reg.list({ ownerSessionId: "p-del" })[0]!.taskId;
    assert.ok(await waitFor(() => reg.get(taskId)?.state === "running" && reg.get(taskId)?.childSessionId !== undefined, 500));
    const rec = h.records[0];
    let killCalls = 0;
    h.jobsService.kill = () => {
      killCalls += 1;
      throw Object.assign(new Error("job djob-1 belongs to another session"), { code: "JOB_FOREIGN_SESSION" });
    };
    const result = await reg.cancel({ taskId, actorSessionId: "p-del", reason: "试着取消" });
    assert.strictEqual(killCalls, 1, "requestCancel 应调用宿主 jobs.kill 一次");
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, "CONFLICT");
    assert.strictEqual(result.errorCode, "JOB_FOREIGN_SESSION");
    assert.strictEqual(result.stillActive, true);
    assert.strictEqual(result.state, "interrupting");
    assert.strictEqual(rec.cancelCalls, 0, "kill 失败不得 abort 本地运行体");
    assert.strictEqual(h.spawned[0].signal.aborted, false, "子代理 signal 不得被中止");
    const snap = reg.get(taskId)!;
    assert.strictEqual(snap.state, "interrupting");
    assert.strictEqual(snap.terminal, false);
    assert.strictEqual(snap.cancelFailed?.code, "JOB_FOREIGN_SESSION");
    assert.strictEqual(terminalEventsOf(events, taskId).length, 0, "kill 失败不得结算终态");
    // 本地运行体继续跑完 → job 自然 completed → 控制表按 completed 结算（不是 killed / failed）
    const settled = await rec.done;
    assert.strictEqual(settled.status, "completed", "kill 失败后 job 应自然完成");
    assert.ok(String(settled.result).includes("OK-DELEGATE-1"));
    assert.ok(await waitFor(() => reg.get(taskId)?.state === "completed", 500), "控制表应按实际终态 completed 结算");
    const finalSnap = reg.get(taskId)!;
    assert.strictEqual(finalSnap.state, "completed");
    assert.strictEqual(finalSnap.terminalState, "completed");
    assert.strictEqual(finalSnap.outcome, "completed");
    assert.deepStrictEqual(terminalEventsOf(events, taskId).map((event) => event.state), ["completed"]);
    assertNoDroppedWarnings(warns);
    assertValidEvents(events);
    reg.dispose();
  });

  // ═════════════════════════════════════════════════════════════════════════
  group("H. delegate_batch 工具集成：默认后台（缺省即后台，无配置开关）/ 绑定 / 结算 / 成员隔离");

  await check("delegate_batch 缺省（无 background / 无 delegateBackground 配置）→ 默认后台：单任务也立即返回 jobId，不等待前台结果", async () => {
    const { reg } = newRegistry();
    const h = makeBatchHarness({ config: { backgroundTasks: reg } });
    const text: string = await h.tool.execute({ tasks: [{ id: "solo", skill: "co-fixer", prompt: "改一处" }] }, h.exec);
    assert.ok(text.includes("后台提交结果") && text.includes("bjob-1"), text.slice(0, 240));
    assert.ok(text.includes("不等待结果"), "应提示后台提交不等待结果：" + text.slice(0, 240));
    assert.ok(!text.includes("STUB-OUT"), "提交回执不得含前台正文");
    assert.strictEqual(h.records.length, 1, "默认应提交一个后台 job");
    assert.strictEqual(h.envelopes.length, 1);
    assert.deepStrictEqual(h.envelopes[0].results.map((r: any) => r.status), ["submitted"]);
    assert.strictEqual(h.envelopes[0].results[0].jobId, "bjob-1");
    const tasks = reg.list({ ownerSessionId: "p-batch", origin: "delegate_batch" });
    assert.strictEqual(tasks.length, 1);
    assert.strictEqual(tasks[0].jobId, "bjob-1");
    assert.strictEqual(tasks[0].skill, "co-fixer");
    assert.strictEqual(tasks[0].itemId, "solo");
    await h.records[0].done;
    assert.ok(await waitFor(() => reg.get(tasks[0].taskId)?.state === "completed", 500), "默认后台任务应结算 completed");
    reg.dispose();
  });

  await check("N5：delegate_batch 缺省走后台（0.17.0 默认后台，不依赖 delegateBackground）；按规范化后的实际角色名（skill 空白裁剪为 co-fixer）登记", async () => {
    const { reg } = newRegistry();
    const h = makeBatchHarness({ config: { backgroundTasks: reg } });
    const text: string = await h.tool.execute({ tasks: [{ id: "fb", skill: "  co-fixer  ", prompt: "带空白的角色名" }] }, h.exec);
    assert.ok(text.includes("后台提交结果") && text.includes("不等待结果"), text.slice(0, 240));
    assert.strictEqual(h.records.length, 1, "应按规范化后的 co-fixer 提交为后台 job");
    const tasks = reg.list({ ownerSessionId: "p-batch", origin: "delegate_batch" });
    assert.strictEqual(tasks.length, 1);
    assert.strictEqual(tasks[0].skill, "co-fixer");
    await h.records[0].done;
    reg.dispose();
  });

  await check("delegate_batch 缺省即后台 → 逐项 job，立即返回并完整绑定/结算（不需要任何配置开关）", async () => {
    const { reg, events } = newRegistry();
    const h = makeBatchHarness({ config: { backgroundTasks: reg } });
    const text: string = await h.tool.execute({ tasks: [{ id: "t1", skill: "co-fixer", prompt: "任务一" }, { id: "t2", skill: "co-explorer", prompt: "任务二" }] }, h.exec);
    assert.ok(text.includes("后台提交结果") && text.includes("不等待结果"), text.slice(0, 160));
    assert.ok(!text.includes("STUB-OUT"), "提交回执不得含正文");
    assert.strictEqual(h.records.length, 2);
    assert.strictEqual(h.records[0].spec.owner, "p-batch");
    assert.strictEqual(h.records[0].spec.kind, "delegate_batch");
    assert.ok(text.includes("bjob-1") && text.includes("bjob-2"));
    const envelope = h.envelopes[0];
    assert.ok(envelope !== undefined);
    assert.deepStrictEqual(envelope.results.map((r: any) => r.status), ["submitted", "submitted"]);
    assert.strictEqual(envelope.results[0].jobId, "bjob-1");
    assert.strictEqual(envelope.results[1].jobId, "bjob-2");
    const tasks = reg.list({ ownerSessionId: "p-batch", origin: "delegate_batch" });
    assert.strictEqual(tasks.length, 2);
    assert.strictEqual(reg.stats().active, 2);
    const byItem: Record<string, any> = {};
    for (const task of tasks) byItem[task.itemId!] = task;
    assert.strictEqual(byItem.t1.jobId, "bjob-1");
    assert.strictEqual(byItem.t2.jobId, "bjob-2");
    assert.ok(typeof byItem.t1.batchId === "string" && byItem.t1.batchId.length > 0 && byItem.t1.batchId === byItem.t2.batchId, "同一批共享 batchId");
    assert.strictEqual(reg.findByJobId("bjob-2")?.taskId, byItem.t2.taskId);
    assert.ok(await waitFor(() => reg.list({ ownerSessionId: "p-batch" }).every((task) => task.state === "running" && task.childSessionId !== undefined), 600), "两项都应绑定到 running");
    const t1 = reg.get(byItem.t1.taskId)!;
    const t2 = reg.get(byItem.t2.taskId)!;
    assert.strictEqual(t1.childSessionId, "bchild-1");
    assert.strictEqual(t1.runId, "bchild-1");
    assert.strictEqual(t2.childSessionId, "bchild-2");
    assert.strictEqual(t2.runId, "bchild-2");
    assert.strictEqual(t1.skill, "co-fixer");
    assert.strictEqual(t2.skill, "co-explorer");
    assert.strictEqual(t1.attempt, 1);
    assert.ok(typeof t1.dispatchId === "string" && t1.dispatchId.length > 0 && t1.dispatchId !== t2.dispatchId, "各成员 dispatchId 独立");
    // 自然完成 → 各自结算 completed
    const done1 = await h.records[0].done;
    const done2 = await h.records[1].done;
    assert.strictEqual(done1.status, "completed");
    assert.strictEqual(done2.status, "completed");
    assert.ok(String(done1.result).includes("STUB-OUT-1") && String(done2.result).includes("STUB-OUT-2"));
    assert.strictEqual(reg.get(t1.taskId)!.state, "completed");
    assert.strictEqual(reg.get(t2.taskId)!.state, "completed");
    assert.strictEqual(reg.get(t1.taskId)!.outcome, "completed");
    assert.strictEqual(reg.stats().active, 0);
    assert.strictEqual(reg.stats().terminal, 2);
    for (const task of [t1, t2]) {
      const states = events.filter((event) => event.taskId === task.taskId && event.type === "background/state").map((event) => event.state);
      assert.deepStrictEqual(states, ["queued", "running", "completed"]);
      assert.strictEqual(events.filter((event) => event.taskId === task.taskId && event.type === "background/task-created").length, 1);
      assert.strictEqual(events.filter((event) => event.taskId === task.taskId && event.type === "background/task-created")[0].origin, "delegate_batch");
    }
    assert.ok(h.records[0].cancelCalls === 0 && h.records[1].cancelCalls === 0);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("delegate_batch 矩阵（固定后台）：不传 / 显式 false / 显式 true / 遗留 delegateBackground（含 settings）均逐项提交独立 job，先提交后按实际结算、逐项隔离", async () => {
    const twoTasks = [{ id: "a", skill: "co-fixer", prompt: "改一处" }, { id: "b", skill: "co-explorer", prompt: "看看" }];
    // ① 提交阶段：不传 / 显式 false / 显式 true / 遗留配置都必须返回后台提交回执，而不是前台内联正文。
    const variants: Array<{ name: string; legacy: Record<string, any>; args: any }> = [
      {
        name: "缺省 + 旧配置只命中一个角色",
        legacy: { enabled: true, defaultFor: ["co-fixer"] },
        args: { tasks: twoTasks },
      },
      {
        name: "缺省 + 旧配置 enabled:false / defaultFor 为空",
        legacy: { enabled: false, defaultFor: [] },
        args: { tasks: twoTasks },
      },
      {
        name: "显式 false + 旧配置 enabled:true 且全命中",
        legacy: { enabled: true, defaultFor: ["co-fixer", "co-explorer"] },
        args: { tasks: twoTasks, background: false },
      },
      {
        name: "显式 true + 旧配置 enabled:false",
        legacy: { enabled: false, defaultFor: [] },
        args: { tasks: twoTasks, background: true },
      },
    ];
    for (const variant of variants) {
      const { reg } = newRegistry();
      const h = makeBatchHarness({
        config: { backgroundTasks: reg, delegateBackground: variant.legacy },
        delayMs: 12,
      });
      const text: string = await h.tool.execute(variant.args, h.exec);
      assert.ok(text.includes("后台提交结果") && text.includes("不等待结果"), variant.name + "：应返回后台提交回执 " + text.slice(0, 240));
      assert.ok(text.includes("bjob-1") && text.includes("bjob-2"), variant.name + "：回执应含两个独立 jobId " + text.slice(0, 240));
      assert.ok(!text.includes("STUB-OUT"), variant.name + "：提交回执不得含前台正文");
      assert.strictEqual(h.records.length, 2, variant.name + "：两项应各注册一个独立 job（不整批合并、不回退前台内联）");
      assert.strictEqual(h.envelopes.length, 1, variant.name + "：提交应发射一次 envelope");
      assert.deepStrictEqual(h.envelopes[0].results.map((r: any) => r.status), ["submitted", "submitted"], variant.name + "：信封只到 submitted");
      assert.strictEqual(h.envelopes[0].results[0].jobId, "bjob-1", variant.name + "：首项 jobId");
      assert.strictEqual(h.envelopes[0].results[1].jobId, "bjob-2", variant.name + "：次项 jobId");
      assert.notStrictEqual(h.records[0].id, h.records[1].id, variant.name + "：两项 jobId 必须独立");
      assert.ok(String(h.records[0].spec.label).includes("a") && String(h.records[1].spec.label).includes("b"), variant.name + "：每项 label 各自带 taskId");
      assert.strictEqual(h.records[0].spec.owner, "p-batch", variant.name + "：首项 owner");
      assert.strictEqual(h.records[1].spec.owner, "p-batch", variant.name + "：次项 owner");
      assert.strictEqual(h.records[0].spec.kind, "delegate_batch", variant.name + "：首项 kind");
      assert.strictEqual(h.records[1].spec.kind, "delegate_batch", variant.name + "：次项 kind");
      const tasks = reg.list({ ownerSessionId: "p-batch", origin: "delegate_batch" });
      assert.strictEqual(tasks.length, 2, variant.name + "：控制表应登记两个独立任务");
      const byItem: Record<string, any> = {};
      for (const task of tasks) byItem[task.itemId!] = task;
      assert.strictEqual(byItem.a?.jobId, "bjob-1", variant.name + "：a → bjob-1");
      assert.strictEqual(byItem.b?.jobId, "bjob-2", variant.name + "：b → bjob-2");
      // ② 结算阶段：提交返回后再分别等待真实 job.done，按实际结果确认逐项完成、互不取消。
      const outcomes = await Promise.all(h.records.map((rec: any) => rec.done));
      assert.deepStrictEqual(outcomes.map((done: any) => done.status), ["completed", "completed"], variant.name + "：两个 job 各自实际结算 completed");
      assert.ok(String(outcomes[0].result).includes("STUB-OUT-1"), variant.name + "：job-1 结果带首项正文");
      assert.ok(String(outcomes[1].result).includes("STUB-OUT-2"), variant.name + "：job-2 结果带次项正文");
      assert.ok(await waitFor(() => reg.get(byItem.a.taskId)?.state === "completed" && reg.get(byItem.b.taskId)?.state === "completed", 500), variant.name + "：a、b 的受管任务均按实际结算 completed");
      assert.strictEqual(reg.get(byItem.a.taskId)?.outcome, "completed", variant.name + "：a outcome");
      assert.strictEqual(reg.get(byItem.b.taskId)?.outcome, "completed", variant.name + "：b outcome");
      assert.strictEqual(h.spawned.length, 2, variant.name + "：两个独立 job 各派发一次，不重复派发");
      assert.ok(h.records.every((rec: any) => rec.cancelCalls === 0), variant.name + "：逐项隔离——任一 job 完成/失败路径均不取消另一项");
      reg.dispose();
    }
    // 遗留 settings 热配置 delegateBackground 同样不再读取：缺省与显式 false 都是独立后台 job，先提交后逐项结算。
    {
      const { reg } = newRegistry();
      const h = makeBatchHarness({
        config: { backgroundTasks: reg, delegateBackground: { enabled: false, defaultFor: [] } },
        settings: { delegateBackground: { enabled: false, defaultFor: ["co-fixer"] } },
        delayMs: 12,
      });
      const bgText: string = await h.tool.execute({ tasks: [{ id: "solo", skill: "co-fixer", prompt: "x" }] }, h.exec);
      assert.ok(bgText.includes("后台提交结果") && bgText.includes("不等待结果") && bgText.includes("bjob-1"), bgText.slice(0, 240));
      assert.ok(!bgText.includes("STUB-OUT"), "缺省提交回执不得含正文");
      assert.strictEqual(h.records.length, 1, "缺省先提交 1 个 solo job");
      const fgText: string = await h.tool.execute({ tasks: twoTasks, background: false }, h.exec);
      assert.ok(fgText.includes("后台提交结果") && fgText.includes("不等待结果"), "显式 false 仍应返回后台提交回执 " + fgText.slice(0, 240));
      assert.ok(fgText.includes("bjob-2") && fgText.includes("bjob-3"), "显式 false 两任务应各自提交为独立 job " + fgText.slice(0, 240));
      assert.ok(!fgText.includes("STUB-OUT"), "显式 false 提交回执不得含正文（不得前台内联）");
      assert.strictEqual(h.records.length, 3, "缺省 solo + 显式 false 两项 = 3 个独立 job");
      assert.strictEqual(new Set(h.records.map((rec: any) => rec.id)).size, 3, "三次提交 jobId 互不复用");
      assert.strictEqual(reg.list({ ownerSessionId: "p-batch", origin: "delegate_batch" }).length, 3, "控制表登记 3 个独立任务");
      // 先提交后确认实际结算：三个 job 各自 done 完成，结果正文按项对应。
      const outcomes = await Promise.all(h.records.map((rec: any) => rec.done));
      assert.deepStrictEqual(outcomes.map((done: any) => done.status), ["completed", "completed", "completed"], "三个 job 均应实际结算 completed");
      assert.ok(String(outcomes[0].result).includes("STUB-OUT-1"), "solo 结果带正文");
      assert.ok(String(outcomes[1].result).includes("STUB-OUT-2"), "显式 false 首项结果带正文");
      assert.ok(String(outcomes[2].result).includes("STUB-OUT-3"), "显式 false 次项结果带正文");
      assert.ok(await waitFor(() => reg.list({ ownerSessionId: "p-batch", origin: "delegate_batch" }).every((task) => reg.get(task.taskId)?.state === "completed"), 500), "控制表 3 项全部按实际结算 completed");
      assert.ok(h.records.every((rec: any) => rec.cancelCalls === 0), "逐项隔离：三次提交互不取消");
      reg.dispose();
    }
  });

  await check("delegate_batch 提交阶段失败（无效角色/start 抛错/无 jobId）→ 该项 error 不回退前台，其余成员不受影响，预检失败不登记", async () => {
    const { reg, events } = newRegistry();
    const h = makeBatchHarness({ config: { backgroundTasks: reg } });
    // 注：0.17.0 缺省即后台（不再有 defaultFor 整批判定）；预检失败的非法项直接 error，不回退前台。
    const text: string = await h.tool.execute({ tasks: [{ id: "ok", skill: "co-fixer", prompt: "合法" }, { id: "bad", skill: "co-not-a-role", prompt: "非法" }] }, h.exec);
    assert.ok(text.includes("后台提交结果") && text.includes("## 未提交"));
    assert.ok(text.includes("bjob-1"));
    assert.strictEqual(h.records.length, 1, "只提交合法项");
    assert.strictEqual(h.spawned.length, 1, "无效项不 spawn、不回退前台");
    const tasks = reg.list({ ownerSessionId: "p-batch" });
    assert.strictEqual(tasks.length, 1, "预检失败项不留在控制表");
    assert.strictEqual(tasks[0].itemId, "ok");
    assert.strictEqual(tasks[0].jobId, "bjob-1");
    await h.records[0].done;
    assertValidEvents(events);
    reg.dispose();
  });

  await check("delegate_batch 成员隔离（真实工具）：cancel 一项只取消该成员 job，另一项继续运行并自然完成", async () => {
    const { reg, events } = newRegistry();
    const h = makeBatchHarness({ config: { backgroundTasks: reg }, delayMs: 40 });
    await h.tool.execute({ tasks: [{ id: "one", skill: "co-fixer", prompt: "一" }, { id: "two", skill: "co-explorer", prompt: "二" }] }, h.exec);
    assert.ok(await waitFor(() => reg.list({ ownerSessionId: "p-batch" }).length === 2 && reg.list({ ownerSessionId: "p-batch" }).every((task) => task.state === "running" && task.childSessionId !== undefined), 600));
    const list = reg.list({ ownerSessionId: "p-batch" });
    const one = list.find((task) => task.itemId === "one")!;
    const two = list.find((task) => task.itemId === "two")!;
    const recOne = h.records.find((rec: any) => rec.id === one.jobId)!;
    const recTwo = h.records.find((rec: any) => rec.id === two.jobId)!;
    const result = await reg.cancel({ taskId: one.taskId, actorSessionId: "p-batch", reason: "只取消 one" });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.state, "cancelled");
    assert.strictEqual(recOne.cancelCalls, 1, "只 kill one 的 job");
    assert.strictEqual(recTwo.cancelCalls, 0, "two 的 job 不得被取消");
    assert.strictEqual(reg.get(two.taskId)!.state, "running");
    assert.strictEqual(reg.get(two.taskId)!.terminal, false);
    const doneOne = await recOne.done;
    assert.strictEqual(doneOne.status, "killed");
    assert.strictEqual(reg.get(one.taskId)!.state, "cancelled");
    const doneTwo = await recTwo.done;
    assert.strictEqual(doneTwo.status, "completed");
    assert.strictEqual(reg.get(two.taskId)!.state, "completed");
    assert.strictEqual(reg.get(two.taskId)!.outcome, "completed");
    assert.strictEqual(recOne.cancelCalls, 1);
    assert.strictEqual(recTwo.cancelCalls, 0);
    assert.strictEqual(terminalEventsOf(events, one.taskId).map((event) => event.state).join(","), "cancelled");
    assert.strictEqual(terminalEventsOf(events, two.taskId).map((event) => event.state).join(","), "completed");
    assert.strictEqual(h.spawned.length, 2, "取消不触发重派");
    assertValidEvents(events);
    reg.dispose();
  });

  await check("delegate_batch cancelBatch（整批）经控制表取消同批所有在途成员，各自 done 为 killed，终态只结算一次", async () => {
    const { reg, events } = newRegistry();
    const h = makeBatchHarness({ config: { backgroundTasks: reg }, delayMs: 60 });
    await h.tool.execute({ tasks: [{ id: "x1", skill: "co-fixer", prompt: "一" }, { id: "x2", skill: "co-explorer", prompt: "二" }] }, h.exec);
    assert.ok(await waitFor(() => reg.list({ ownerSessionId: "p-batch" }).length === 2 && reg.list({ ownerSessionId: "p-batch" }).every((task) => task.childSessionId !== undefined), 600));
    const list = reg.list({ ownerSessionId: "p-batch" });
    const batchId = list[0]!.batchId!;
    assert.ok(list.every((task) => task.batchId === batchId));
    const results = await reg.cancelBatch({ batchId, actorSessionId: "p-batch", reason: "整批停" });
    assert.strictEqual(results.length, 2);
    assert.ok(results.every((result) => result.ok && result.state === "cancelled"));
    for (const rec of h.records) {
      const done = await rec.done;
      assert.strictEqual(done.status, "killed");
      assert.strictEqual(rec.cancelCalls, 1);
    }
    for (const task of list) {
      const snap = reg.get(task.taskId)!;
      assert.strictEqual(snap.state, "cancelled");
      assert.strictEqual(snap.reason, "整批停");
      assert.strictEqual(terminalEventsOf(events, task.taskId).length, 1);
    }
    assertValidEvents(events);
    reg.dispose();
  });

  // ═════════════════════════════════════════════════════════════════════════
  group("I. 审查修复回归（B1/B2/S1/S2/S3/S5/S6/S7/N1/N8）");

  await check("B1：pause 适配器抛错回滚 interrupting→running 发布合法状态事件，entry 与事件流一致且无丢弃告警", async () => {
    const ctx = makeRc4Ctx();
    const base = detectNativeCapabilities(ctx);
    const baseGate = base.background;
    const fakeReport: any = {
      ...base,
      background: {
        ...baseGate,
        canPause: true, canResume: true, pauseResumeSupported: true,
        actions: {
          ...baseGate.actions,
          pause: { ...baseGate.actions.pause, available: true },
          resume: { ...baseGate.actions.resume, available: true },
        },
      },
    };
    const { reg, events, warns } = newRegistry({
      ctx,
      report: () => fakeReport,
      hostAdapters: {
        pause: () => { throw new Error("pause adapter boom"); },
        resume: () => {},
      },
    });
    const taskId = await seedRunning(reg, { owner: "owner-b1", jobId: "job-b1", childId: "child-b1" });
    const before = events.length;
    const result = await reg.pause({ taskId, actorSessionId: "owner-b1" });
    assertRejected(events, result, "CONFLICT");
    assert.ok(String(result.reason).includes("pause adapter boom"));
    assert.strictEqual(result.state, "running");
    const snap = reg.get(taskId)!;
    assert.strictEqual(snap.state, "running", "回滚后 entry.state 必须为 running");
    assert.strictEqual(snap.terminal, false);
    const stateEvents = events.slice(before).filter((event) => event.type === "background/state");
    assert.deepStrictEqual(stateEvents.map((event) => event.state), ["interrupting", "running"], "回滚必须发布 interrupting→running 状态事件");
    assert.strictEqual(stateEvents[1].previous, "interrupting");
    assert.strictEqual(stateEvents[1].reason, "pause-failed");
    assert.strictEqual(validateBackgroundEvent(stateEvents[1]).ok, true, "回滚事件必须合法");
    assert.strictEqual(snap.state, lastOf(stateEvents).state, "entry.state 必须与最后一条状态事件一致（事件流与状态不分叉）");
    assert.ok(warns.every((line) => !line.includes("丢弃不符合 cohub.background/1 的事件")), "回滚事件不得被 validate 丢弃：" + warns.join(" | "));
    assertNoDroppedWarnings(warns);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("B2：无真实 dispatchId 时不伪造（无 bg- 前缀）、不发布 created/state 事件，但保留终态查询记录", async () => {
    const { reg, events, warns } = newRegistry();
    const draft = reg.prepareTask({ origin: "delegate", ownerSessionId: "owner-b2", parentSessionId: "owner-b2", skill: "co-fixer", title: "no dispatch" });
    await reg.bindJob(draft.taskId, "job-b2");
    const before = events.length;
    const settled = await reg.settleTask(draft.taskId, { state: "completed", outcome: "completed", stopReason: "completed" });
    assert.strictEqual(settled, true);
    const snap = reg.get(draft.taskId)!;
    assert.strictEqual(snap.dispatchId, undefined, "不得伪造 dispatchId");
    assert.ok(!String(snap.dispatchId ?? "").startsWith("bg-"), "不得使用伪造的 bg- 前缀");
    assert.strictEqual(snap.terminal, true);
    assert.strictEqual(snap.terminalState, "completed");
    assert.strictEqual(snap.state, "completed");
    assert.strictEqual(snap.outcome, "completed");
    const added = events.slice(before).filter((event) => event.taskId === draft.taskId);
    assert.strictEqual(added.length, 0, "无真实 dispatchId 时不得发布 task-created/state 事件");
    assert.strictEqual(events.filter((event) => event.type === "background/task-created" && event.taskId === draft.taskId).length, 0);
    assert.strictEqual(events.filter((event) => event.type === "background/state" && event.taskId === draft.taskId).length, 0);
    // 终态查询仍可用
    assert.strictEqual(reg.get(draft.taskId)?.state, "completed");
    assert.strictEqual(reg.list({ terminal: true }).length, 1);
    assert.strictEqual(await reg.settleTask(draft.taskId, { state: "failed", outcome: "failed" }), false, "终态 first-wins");
    assertNoDroppedWarnings(warns);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("S1：cancel 检查外部取消结果——handler 抛错 / 异步 reject / {ok:false} / jobs.kill 抛错 → CONFLICT+stillActive，保留 interrupting，可再次 cancel", async () => {
    for (const mode of ["throw", "reject", "object", "killThrow"] as const) {
      const ctx = makeRc4Ctx();
      const { reg, events, warns } = newRegistry({ ctx });
      let calls = 0;
      let failMode: string = mode === "killThrow" ? "ok" : mode;
      if (mode === "killThrow") {
        ctx.services.jobs.kill = () => { calls += 1; throw new Error("host kill boom"); };
      }
      const requestCancel = mode === "killThrow" ? undefined : () => {
        calls += 1;
        if (failMode === "throw") throw new Error("kill boom");
        if (failMode === "reject") return Promise.reject(new Error("kill async boom"));
        if (failMode === "object") return { ok: false, message: "kill refused" };
        return undefined;
      };
      const taskId = await seedRunning(reg, {
        owner: "owner-s1", jobId: "job-s1-" + mode, childId: "child-s1-" + mode,
        ...(requestCancel === undefined ? {} : { requestCancel }),
      });
      const result = await reg.cancel({ taskId, actorSessionId: "owner-s1", reason: "取消" });
      assert.strictEqual(result.ok, false, mode + "：取消失败必须返回失败");
      assert.strictEqual(result.code, "CONFLICT", mode);
      assert.strictEqual(result.stillActive, true, mode + "：结果须体现任务可能仍在运行");
      assert.strictEqual(result.state, "interrupting", mode);
      assert.ok(String(result.reason).includes("任务可能仍在运行") && String(result.reason).includes("可再次 cancel"), mode + "：" + result.reason);
      assert.strictEqual(calls, 1, mode + "：外部取消只调用一次");
      const snap = reg.get(taskId)!;
      assert.strictEqual(snap.state, "interrupting", mode + "：entry 保持 interrupting");
      assert.strictEqual(snap.terminal, false, mode);
      assert.ok(snap.cancelFailed !== undefined, mode + "：记录 cancelFailed");
      assert.strictEqual(snap.cancelFailed!.controlId, result.controlId);
      assert.ok(snap.cancelFailed!.message.length > 0 && typeof snap.cancelFailed!.at === "number");
      assertNoDroppedWarnings(warns);
      assertValidEvents(events);
      // 再次 cancel（本次成功）→ cancelled，cancelFailed 清除
      if (mode === "killThrow") {
        ctx.services.jobs.kill = () => { calls += 1; return "killed"; };
      } else {
        failMode = "ok";
      }
      const retry = await reg.cancel({ taskId, actorSessionId: "owner-s1", reason: "再取消" });
      assert.strictEqual(retry.ok, true, mode + "：再次 cancel 应成功 " + JSON.stringify(retry));
      assert.strictEqual(retry.state, "cancelled");
      const finalSnap = reg.get(taskId)!;
      assert.strictEqual(finalSnap.terminalState, "cancelled");
      assert.strictEqual(finalSnap.cancelFailed, undefined, mode + "：成功后清除 cancelFailed");
      assert.strictEqual(calls, 2, mode);
      const stateEvents = events.filter((event) => event.taskId === taskId && event.type === "background/state").map((event) => event.state);
      assert.deepStrictEqual(stateEvents, ["queued", "running", "interrupting", "cancelled"], mode + "：状态事件序列");
      const lastStateEvent = lastOf(events.filter((event) => event.taskId === taskId && event.type === "background/state"));
      assert.strictEqual(finalSnap.state, lastStateEvent.state, mode + "：entry 与最后状态事件一致");
      assertNoDroppedWarnings(warns);
      assertValidEvents(events);
      reg.dispose();
    }
  });

  await check("S1：already-finished → 按实际终态结算（不谎称 cancelled）；结果返回 CONFLICT 并列明实际终态", async () => {
    // 变体1：宿主 jobs.kill 返回 "already-finished" + jobs.get 带 owner 围栏（须传 caller=owner）显示 completed
    {
      const ctx = makeRc4Ctx();
      ctx.services.jobs.kill = () => "already-finished";
      const getCalls: Array<{ jobId: string; caller: string | undefined }> = [];
      ctx.services.jobs.get = (jobId: string, caller?: string) => {
        getCalls.push({ jobId, caller });
        if (caller !== "owner-af") {
          throw Object.assign(new Error("job " + jobId + " belongs to another session"), { code: "JOB_FOREIGN_SESSION" });
        }
        return { jobId, status: "completed" };
      };
      const { reg, events, warns } = newRegistry({ ctx });
      const taskId = await seedRunning(reg, { owner: "owner-af", jobId: "job-af", childId: "child-af" });
      const result = await reg.cancel({ taskId, actorSessionId: "owner-af", reason: "已经好了" });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.code, "CONFLICT");
      assert.ok(String(result.reason).includes("already-finished"), result.reason);
      assert.ok(String(result.reason).includes("completed"), result.reason);
      assert.deepStrictEqual(getCalls, [{ jobId: "job-af", caller: "owner-af" }], "owned job 查终态必须带 caller=owner（actor），否则 JOB_FOREIGN_SESSION");
      const snap = reg.get(taskId)!;
      assert.strictEqual(snap.state, "completed", "须按实际终态 completed 结算");
      assert.strictEqual(snap.terminalState, "completed");
      assert.strictEqual(snap.outcome, "completed");
      const term = terminalEventsOf(events, taskId);
      assert.strictEqual(term.length, 1);
      assert.strictEqual(term[0].state, "completed");
      assert.strictEqual(term[0].outcome, "completed");
      assert.strictEqual(snap.state, lastOf(events.filter((event) => event.taskId === taskId && event.type === "background/state")).state);
      assertNoDroppedWarnings(warns);
      assertValidEvents(events);
      reg.dispose();
    }
    // 变体2：handler 返回 { status: "already-finished", jobStatus: "failed" } → 按 failed 结算（hint 优先，不查 jobs.get）
    {
      const ctx = makeRc4Ctx();
      ctx.services.jobs.get = () => { throw new Error("hint 已给出，不应再查 jobs.get"); };
      const { reg, events, warns } = newRegistry({ ctx });
      const taskId = await seedRunning(reg, { owner: "owner-af2", jobId: "job-af2", childId: "child-af2", requestCancel: () => ({ status: "already-finished", jobStatus: "failed" }) });
      const result = await reg.cancel({ taskId, actorSessionId: "owner-af2" });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.code, "CONFLICT");
      const snap = reg.get(taskId)!;
      assert.strictEqual(snap.state, "failed");
      assert.strictEqual(snap.outcome, "failed");
      assert.strictEqual(terminalEventsOf(events, taskId)[0].state, "failed");
      assertNoDroppedWarnings(warns);
      assertValidEvents(events);
      reg.dispose();
    }
    // 变体3：handler 返回 "already-finished" 且 jobs.get 无可识别终态 → 保守保留 interrupting，不把未知当 failed
    {
      const ctx = makeRc4Ctx();
      const { reg, events, warns } = newRegistry({ ctx });
      const taskId = await seedRunning(reg, { owner: "owner-af3", jobId: "job-af3", childId: "child-af3", requestCancel: () => "already-finished" });
      const result = await reg.cancel({ taskId, actorSessionId: "owner-af3" });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.code, "CONFLICT");
      assert.strictEqual(result.state, "interrupting");
      assert.strictEqual(result.stillActive, true);
      assert.strictEqual(result.errorCode, undefined);
      assert.ok(String(result.reason).includes("无法确认实际终态"), String(result.reason));
      assert.ok(String(result.reason).includes("不把未知当作 failed"), String(result.reason));
      const snap = reg.get(taskId)!;
      assert.strictEqual(snap.state, "interrupting", "未知实际终态不得默认成 failed");
      assert.strictEqual(snap.terminal, false);
      assert.strictEqual(snap.terminalState, undefined);
      assert.strictEqual(snap.outcome, undefined);
      assert.strictEqual(snap.cancelFailed?.code, undefined);
      assert.ok(typeof snap.cancelFailed?.message === "string" && snap.cancelFailed.message.length > 0, "记录 cancelFailed 诊断");
      assert.strictEqual(terminalEventsOf(events, taskId).length, 0, "未知终态不得发终态事件");
      assertNoDroppedWarnings(warns);
      assertValidEvents(events);
      reg.dispose();
    }
    // 变体4：jobs.get 抛原生错误（如 JOB_FOREIGN_SESSION）→ 传播实际 errorCode，保守保留 interrupting，不把未知当 failed
    {
      const ctx = makeRc4Ctx();
      ctx.services.jobs.get = () => {
        throw Object.assign(new Error("job job-af4 belongs to another session"), { code: "JOB_FOREIGN_SESSION" });
      };
      const { reg, events, warns } = newRegistry({ ctx });
      const taskId = await seedRunning(reg, { owner: "owner-af4", jobId: "job-af4", childId: "child-af4", requestCancel: () => "already-finished" });
      const result = await reg.cancel({ taskId, actorSessionId: "owner-af4" });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.code, "CONFLICT");
      assert.strictEqual(result.errorCode, "JOB_FOREIGN_SESSION", "必须传播原生错误码");
      assert.strictEqual(result.state, "interrupting");
      assert.strictEqual(result.stillActive, true);
      assert.ok(String(result.reason).includes("无法确认实际终态") && String(result.reason).includes("JOB_FOREIGN_SESSION"), String(result.reason));
      const snap = reg.get(taskId)!;
      assert.strictEqual(snap.state, "interrupting", "查询抛错不得把实际已结束的 job 误结算成 failed");
      assert.strictEqual(snap.terminal, false);
      assert.strictEqual(snap.cancelFailed?.code, "JOB_FOREIGN_SESSION");
      assert.strictEqual(terminalEventsOf(events, taskId).length, 0, "未知终态不得发终态事件");
      assertNoDroppedWarnings(warns);
      assertValidEvents(events);
      reg.dispose();
    }
  });

  await check("S2：steer 锁外发送期间 cancel 到达 → steer 返回 TERMINAL 且文案标明消息可能已送达，任务终态 cancelled 不被回滚", async () => {
    const ctx = makeRc4Ctx();
    let releaseSend: ((value: unknown) => void) | undefined;
    let sendCalls = 0;
    ctx.services.subagents.sendMessage = () => { sendCalls += 1; return new Promise((resolve) => { releaseSend = resolve; }); };
    const { reg, events, warns } = newRegistry({ ctx });
    const taskId = await seedRunning(reg, { owner: "owner-s2c", jobId: "job-s2c", childId: "child-s2c", requestCancel: () => {} });
    const pSteer = reg.steer({ taskId, actorSessionId: "owner-s2c", message: "在途" });
    assert.ok(await waitFor(() => releaseSend !== undefined, 300), "steer 已进入 sendMessage（锁外）");
    const cancelResult = await reg.cancel({ taskId, actorSessionId: "owner-s2c", reason: "取消" });
    assert.strictEqual(cancelResult.ok, true, JSON.stringify(cancelResult));
    assert.strictEqual(cancelResult.state, "cancelled");
    releaseSend!("inbox-late");
    const steerResult = await pSteer;
    assert.strictEqual(steerResult.ok, false);
    assert.strictEqual(steerResult.code, "TERMINAL");
    assert.ok(String(steerResult.reason).includes("消息可能已送达"), "拒因须标明消息可能已送达：" + steerResult.reason);
    assert.strictEqual(steerResult.state, "cancelled");
    assert.strictEqual(reg.get(taskId)!.state, "cancelled");
    assert.strictEqual(reg.get(taskId)!.terminalState, "cancelled");
    assert.strictEqual(sendCalls, 1);
    const lastStateEvent = lastOf(events.filter((event) => event.taskId === taskId && event.type === "background/state"));
    assert.strictEqual(reg.get(taskId)!.state, lastStateEvent.state, "entry 与最后状态事件一致（cancelled）");
    assertNoDroppedWarnings(warns);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("S3：attempts[] 保留各 attempt 的 dispatchId/childSessionId/runId（有界 16、首条永不丢）；单值字段=当前 attempt；task-created.attempt 恒为 1", async () => {
    const { reg, events, warns } = newRegistry();
    const draft = reg.prepareTask({ origin: "delegate", ownerSessionId: "owner-s3", parentSessionId: "owner-s3", skill: "co-fixer", title: "s3" });
    await reg.bindJob(draft.taskId, "job-s3");
    await reg.bindAttempt(draft.taskId, { attempt: 1, dispatchId: "disp-a1", childSessionId: "child-a1", runId: "run-a1" });
    await reg.bindAttempt(draft.taskId, { attempt: 2, dispatchId: "disp-a2", childSessionId: "child-a2", runId: "run-a2" });
    const snap = reg.get(draft.taskId)!;
    assert.strictEqual(snap.attempt, 2);
    assert.strictEqual(snap.dispatchId, "disp-a2", "单值字段=当前（最新）attempt");
    assert.strictEqual(snap.childSessionId, "child-a2");
    assert.strictEqual(snap.runId, "run-a2");
    assert.deepStrictEqual(
      snap.attempts.map((item) => ({ attempt: item.attempt, dispatchId: item.dispatchId, childSessionId: item.childSessionId, runId: item.runId })),
      [
        { attempt: 1, dispatchId: "disp-a1", childSessionId: "child-a1", runId: "run-a1" },
        { attempt: 2, dispatchId: "disp-a2", childSessionId: "child-a2", runId: "run-a2" },
      ],
      "attempts[] 必须保留历次 attempt 绑定",
    );
    const created = events.filter((event) => event.type === "background/task-created" && event.taskId === draft.taskId);
    assert.strictEqual(created.length, 1, "只发一次 task-created");
    assert.strictEqual(created[0].attempt, 1, "task-created.attempt 必须固定为 1（首 attempt）");
    assert.strictEqual(created[0].dispatchId, "disp-a1", "task-created 记录首 attempt 的 dispatchId");
    assert.strictEqual(Object.isFrozen(snap.attempts), true, "attempts 应为冻结副本");
    assert.strictEqual(Object.isFrozen(snap.attempts[0]), true, "attempts 元素应为冻结副本");
    // 有界：再绑定 20 个 attempt（3..22）→ 保留首条 + 最近 15 条 = 16
    for (let n = 3; n <= 22; n += 1) {
      await reg.bindAttempt(draft.taskId, { attempt: n, dispatchId: "disp-a" + n, childSessionId: "child-a" + n, runId: "run-a" + n });
    }
    const many = reg.get(draft.taskId)!;
    assert.strictEqual(many.attempts.length, 16, "attempts 必须有界（MAX_ATTEMPT_RECORDS=16）");
    assert.strictEqual(many.attempts[0].attempt, 1, "首条（首 attempt 的 dispatchId）永不丢");
    assert.strictEqual(many.attempts[0].dispatchId, "disp-a1");
    assert.strictEqual(many.attempts[15].attempt, 22, "保留最新 attempt");
    assert.strictEqual(many.attempt, 22, "单值字段=当前 attempt");
    assert.strictEqual(many.dispatchId, "disp-a22");
    assert.strictEqual(many.attempts[1].attempt, 8, "中间最旧的记录被裁剪");
    assertNoDroppedWarnings(warns);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("S5：cancelBatch 非 owner / 空 actor → 单条 UNAUTHORIZED，不逐项发事件、不调 handler；owner 正常整批取消", async () => {
    let calls = 0;
    const { reg, events, warns } = newRegistry();
    const taskId = await seedRunning(reg, { owner: "owner-s5", jobId: "job-s5", itemId: "i1", batchId: "batch-s5", requestCancel: () => { calls += 1; } });
    const before = events.length;
    const denied = await reg.cancelBatch({ batchId: "batch-s5", actorSessionId: "intruder" });
    assert.strictEqual(denied.length, 1, "非 owner 返回单条结果");
    assert.strictEqual(denied[0].ok, false);
    assert.strictEqual(denied[0].code, "UNAUTHORIZED");
    assert.strictEqual(denied[0].action, "cancel");
    assert.strictEqual(events.length, before, "预检拒绝不得发布任何逐项事件");
    assert.strictEqual(calls, 0, "不得调用 requestCancel");
    assert.strictEqual(reg.get(taskId)!.state, "running");
    const empty = await reg.cancelBatch({ batchId: "batch-s5", actorSessionId: "" });
    assert.strictEqual(empty.length, 1);
    assert.strictEqual(empty[0].code, "UNAUTHORIZED");
    assert.strictEqual(events.length, before, "空 actor 同样不发布事件");
    assert.strictEqual(calls, 0);
    const ok = await reg.cancelBatch({ batchId: "batch-s5", actorSessionId: "owner-s5" });
    assert.strictEqual(ok.length, 1);
    assert.strictEqual(ok[0].ok, true);
    assert.strictEqual(calls, 1);
    assert.strictEqual(reg.get(taskId)!.state, "cancelled");
    assertNoDroppedWarnings(warns);
    assertValidEvents(events);
    reg.dispose();
  });

  await check("S6：发布事件浅冻结（顺序不可变），全程无「丢弃不符合 cohub.background/1 的事件」告警，entry.state 与最后状态事件一致", async () => {
    const ctx = makeRc4Ctx();
    const { reg, events, warns } = newRegistry({ ctx });
    const taskId = await seedRunning(reg, { owner: "owner-s6", jobId: "job-s6", childId: "child-s6", requestCancel: () => {} });
    const steerResult = await reg.steer({ taskId, actorSessionId: "owner-s6", message: "hello" });
    assert.strictEqual(steerResult.ok, true, "steer 应成功：" + JSON.stringify(steerResult));
    const settled = await reg.settleTask(taskId, { state: "completed", outcome: "completed", stopReason: "completed" });
    assert.strictEqual(settled, true);
    assert.ok(events.length >= 5, "至少包含 created/queued/running/control/终态事件，实际 " + events.length);
    for (const event of events) {
      assert.strictEqual(Object.isFrozen(event), true, "分发的事件对象必须浅冻结：" + event.type);
      assert.throws(() => { (event as { state?: string }).state = "failed"; }, TypeError, "冻结事件不可改写：" + event.type);
    }
    assertNoDroppedWarnings(warns);
    assertValidEvents(events);
    const snap = reg.get(taskId)!;
    const stateEvents = events.filter((event) => event.taskId === taskId && event.type === "background/state");
    assert.ok(stateEvents.length > 0);
    assert.strictEqual(snap.state, lastOf(stateEvents).state, "entry.state 必须等于最后一条状态事件");
    assert.strictEqual(snap.state, "completed");
    assert.strictEqual(terminalEventsOf(events, taskId).length, 1);
    reg.dispose();
  });

  await check("S7：bindJob 后、bindAttempt 前取消 → 允许无 dispatchId 的 cancelled 终态事件（以 taskId/jobId 关联），不发 task-created", async () => {
    const ctx = makeRc4Ctx();
    const { reg, events, warns } = newRegistry({ ctx });
    const draft = reg.prepareTask({ origin: "delegate", ownerSessionId: "owner-s7", parentSessionId: "owner-s7", skill: "co-fixer", title: "s7" });
    await reg.bindJob(draft.taskId, "job-s7");
    const result = await reg.cancel({ taskId: draft.taskId, actorSessionId: "owner-s7", reason: "还没开始就取消" });
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    assert.strictEqual(result.state, "cancelled");
    const snap = reg.get(draft.taskId)!;
    assert.strictEqual(snap.state, "cancelled");
    assert.strictEqual(snap.terminalState, "cancelled");
    assert.strictEqual(snap.terminal, true);
    assert.strictEqual(snap.dispatchId, undefined);
    assert.strictEqual(snap.attempts.length, 0, "未 bindAttempt 时 attempts 为空");
    assert.strictEqual(events.filter((event) => event.type === "background/task-created" && event.taskId === draft.taskId).length, 0, "无 dispatchId 不得发 task-created");
    const term = terminalEventsOf(events, draft.taskId);
    assert.strictEqual(term.length, 1, "必须发出 cancelled 终态事件");
    assert.strictEqual(term[0].type, "background/state");
    assert.strictEqual(term[0].state, "cancelled");
    assert.strictEqual(term[0].taskId, draft.taskId, "以 taskId 关联");
    assert.strictEqual(term[0].jobId, "job-s7");
    assert.strictEqual("dispatchId" in term[0], false, "省略 dispatchId，不伪造");
    assert.strictEqual(validateBackgroundEvent(term[0]).ok, true, "无 dispatchId 的 cancelled 终态事件必须通过校验");
    assertNoDroppedWarnings(warns);
    assertValidEvents(events);
    const lastStateEvent = lastOf(events.filter((event) => event.taskId === draft.taskId && event.type === "background/state"));
    assert.strictEqual(snap.state, lastStateEvent.state);
    reg.dispose();
  });

  await check("N1：pruneTerminal / releaseSession(purgeTerminal) 后 terminalOrder 无残留，不误删其它 owner 的终态记录", async () => {
    const { reg, warns } = newRegistry({ maxTerminalPerOwner: 2, maxTerminalTotal: 3 });
    const settleOne = async (owner: string, title: string): Promise<string> => {
      const draft = reg.prepareTask({ origin: "delegate", ownerSessionId: owner, parentSessionId: owner, skill: "co-fixer", title });
      await reg.bindJob(draft.taskId, "job-" + title);
      const ok = await reg.settleTask(draft.taskId, { state: "completed", outcome: "completed", stopReason: "completed" });
      assert.strictEqual(ok, true, title + " 应结算成功");
      return draft.taskId;
    };
    const a1 = await settleOne("owner-a", "a1");
    const a2 = await settleOne("owner-a", "a2");
    const a3 = await settleOne("owner-a", "a3");
    // 每 owner 上限 2：a1 被淘汰
    assert.strictEqual(reg.get(a1), undefined, "a1 超过每 owner 上限被淘汰");
    assert.strictEqual(reg.get(a2)?.state, "completed");
    assert.strictEqual(reg.get(a3)?.state, "completed");
    assert.strictEqual(reg.stats().terminal, 2, "每 owner 上限后 terminal 应为 2");
    const b1 = await settleOne("owner-b", "b1");
    assert.strictEqual(reg.stats().terminal, 3, "terminal 应为 3（未超全表上限）");
    const b2 = await settleOne("owner-b", "b2");
    // 全表上限 3：最旧的是 a2 → 淘汰 a2；a3/b1/b2 保留
    assert.strictEqual(reg.get(a2), undefined, "全表上限淘汰最旧的 a2");
    assert.strictEqual(reg.stats().terminal, 3, "全表上限后 terminal 应为 3（若 terminalOrder 残留会多删）");
    assert.strictEqual(reg.get(a3)?.state, "completed", "owner-a 较新的 a3 保留");
    assert.strictEqual(reg.get(b1)?.state, "completed");
    assert.strictEqual(reg.get(b2)?.state, "completed");
    const released = await reg.releaseSession("owner-b", { purgeTerminal: true });
    assert.strictEqual(released.length, 0, "owner-b 无在途任务");
    assert.strictEqual(reg.get(b1), undefined, "purgeTerminal 清除 b1");
    assert.strictEqual(reg.get(b2), undefined, "purgeTerminal 清除 b2");
    assert.strictEqual(reg.get(a3)?.state, "completed", "purge 其它 owner 后 a3 不受影响（terminalOrder 已同步清理）");
    assert.strictEqual(reg.stats().terminal, 1, "purge 后 terminal 应为 1");
    assertNoDroppedWarnings(warns);
    reg.dispose();
  });

  await check("N8：dispose 后 prepareTask 被拒绝（不再产生孤儿 entry）", async () => {
    const { reg } = newRegistry();
    reg.dispose();
    assert.throws(
      () => reg.prepareTask({ origin: "delegate", ownerSessionId: "owner-n8", parentSessionId: "owner-n8", skill: "co-fixer", title: "n8" }),
      (error: unknown) => error instanceof Error && error.message.includes("dispose"),
      "dispose 后 prepareTask 必须抛错",
    );
    assert.strictEqual(reg.list().length, 0, "不得产生孤儿 entry");
    assert.strictEqual(reg.stats().active, 0);
    assert.strictEqual(reg.stats().terminal, 0);
  });

  // ═════════════════════════════════════════════════════════════════════════
  assertValidEvents(publishedAll);
  const failed = failures.length;
  console.log("\n结果: " + passed + " PASS / " + failed + " FAIL（发布并校验事件 " + publishedAll.length + " 条）");
  if (failed > 0) {
    for (const line of failures) console.log("  ✗ " + line);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((error) => {
  console.error("测试主流程异常：", error);
  process.exit(1);
});
