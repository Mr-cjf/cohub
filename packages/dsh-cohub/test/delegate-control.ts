// test/delegate-control.ts —— 批 5：delegate_control 工具面（动作 / 归属授权 / 能力门控 / 常驻注册与默认可见 / 取消结果归类）。
// 运行：node --no-warnings test/delegate-control.ts（由 scripts/test-all.mjs 自动纳入）。
import * as delegateControlApi from "../src/delegate-control.ts";
import { createBackgroundTaskRegistry } from "../src/background-tasks.ts";
import { COHUB_BACKGROUND_HANDOFF_SERVICE, createBackgroundHandoffHub, registerSuspendedRunRelease } from "../src/background-handoff.ts";
import {
  DELEGATE_CONTROL_ACTIONS,
  DELEGATE_CONTROL_TOOL,
  createDelegateControlTool,
  executeDelegateControl,
  installDelegateControlTool,
} from "../src/delegate-control.ts";
import { LEAD_SCHEDULER_TOOL_ALLOW } from "../src/lead-tool-names.ts";
import { ALL_TIERS, SHELL_TOOL, TIER_TOOLS } from "../src/roles.ts";
import { CohubSettingsSchema, Config } from "../lib/index.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { budgetSubagentResult } from "../src/delegate.ts";

let passed = 0;
const failures: string[] = [];

function check(name: string, cond: any, detail?: any): void {
  if (cond) {
    passed += 1;
    return;
  }
  const msg = name + (detail === undefined ? "" : " — " + String(detail));
  failures.push(msg);
  console.error("  FAIL " + msg);
}

function group(title: string): void {
  console.log("▶ " + title);
}

function includesAll(hay: any, needles: string[]): boolean {
  const s = String(hay ?? "");
  return needles.every((n) => s.includes(n));
}

function same(a: any, b: any): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ── 时钟 / agent / 宿主桩 ─────────────────────────────────────────────────────

let clock = 1000;
const now = (): number => {
  clock += 1;
  return clock;
};

function makeAgent(id: string, extra: any = {}): any {
  const header: any = { id };
  if (extra.origin !== undefined) header.origin = extra.origin;
  if (extra.delegationDepth !== undefined) header.delegationDepth = extra.delegationDepth;
  if (extra.parentSession !== undefined) header.parentSession = extra.parentSession;
  return { id, ctx: {}, session: { id, header } };
}

// 会话树：sess-grand → sess-parent → { sess-owner（另一条子任务的 owner）, sess-sibling }；sess-lead 独立。
const grand = makeAgent("sess-grand");
const parent = makeAgent("sess-parent", { parentSession: "sess-grand" });
const ownerAgent = makeAgent("sess-owner", { parentSession: "sess-parent" });
const sibling = makeAgent("sess-sibling", { parentSession: "sess-parent" });
const lead = makeAgent("sess-lead");
const outsider = makeAgent("sess-outsider");
const child = makeAgent("sess-sub", { origin: "subagent", parentSession: "sess-lead" });
const deepChild = makeAgent("sess-deep", { delegationDepth: 1, parentSession: "sess-lead" });

const liveAgents: Map<string, any> = new Map();
for (const a of [grand, parent, ownerAgent, sibling, lead, outsider, child, deepChild]) liveAgents.set(a.id, a);
const agentsRegistry: any = { get: (id: string) => liveAgents.get(id), list: () => Array.from(liveAgents.values()) };
const hostCtx: any = {
  get(name: string) {
    if (name === "agents") return agentsRegistry;
    return undefined;
  },
};

function makeNativeCtx(): { ctx: any; sends: any[]; kills: any[]; killCallers: string[]; agentsSeen: any[]; sendSignals: any[] } {
  const sends: any[] = [];
  const kills: any[] = [];
  const killCallers: string[] = [];
  const agentsSeen: any[] = [];
  const sendSignals: any[] = [];
  const services: any = {
    subagents: {
      // 与原生 dsh-subagent 0.3.0 契约一致：sender 必须是 Agent 对象、content 是 ContentBlock[]、
      // options.signal 必填。这里记录原始值以便断言 cohub 没有退回字符串调用。
      async sendMessage(sender: any, target: string, content: any, opts?: any) {
        agentsSeen.push(sender);
        sendSignals.push(opts?.signal);
        sends.push({ sender: typeof sender === "string" ? sender : sender?.id, target, message: content?.[0]?.text });
        return "msg-" + sends.length;
      },
      interrupt() {
        return true;
      },
    },
    jobs: {
      async kill(jobId: string, caller?: string) {
        kills.push(jobId);
        killCallers.push(caller as string);
        return true;
      },
      start() {
        return "job";
      },
    },
  };
  // 原生 subagents.sendMessage 的 rootOf 需要 ctx.agents.get(id) === sender，故必须提供 agents 注册表。
  const ctx: any = { get: (name: string) => (name === "agents" ? agentsRegistry : services[name]) };
  return { ctx, sends, kills, killCallers, agentsSeen, sendSignals };
}

function world(): { env: any; registry: any } {
  const env = makeNativeCtx();
  const registry: any = createBackgroundTaskRegistry({ ctx: env.ctx, now } as any);
  return { env, registry };
}

async function spawn(registry: any, ownerId: string, jobId: string, opts: any = {}): Promise<any> {
  const draft: any = await registry.prepareTask({
    origin: opts.batchId !== undefined ? "delegate_batch" : "delegate",
    ownerSessionId: ownerId,
    skill: "co-fixer",
    title: opts.title ?? "task-" + jobId,
    ...(opts.batchId !== undefined ? { batchId: opts.batchId } : {}),
    ...(opts.itemId !== undefined ? { itemId: opts.itemId } : {}),
  });
  await registry.bindJob(draft.taskId, jobId);
  if (opts.bindAttempt !== false) {
    await registry.bindAttempt(draft.taskId, { attempt: 1, dispatchId: "disp-" + jobId, childSessionId: "child-" + jobId });
  }
  return registry.get(draft.taskId);
}

function toolFor(registryOrFake: any, ctx: any = hostCtx): any {
  const service = registryOrFake?.service ?? registryOrFake;
  return createDelegateControlTool(ctx, { backgroundTasks: service });
}

async function call(tool: any, agent: any, args: any): Promise<any> {
  return await tool.execute(args, { agent, signal: undefined });
}

// ── fake service（可控返回形状） ─────────────────────────────────────────────

function fakeSnap(over: any = {}): any {
  return {
    taskId: "bgt-1",
    origin: "delegate",
    ownerSessionId: "sess-lead",
    parentSessionId: "sess-lead",
    skill: "co-fixer",
    title: "t",
    state: "running",
    attempt: 1,
    directionVersion: 1,
    terminal: false,
    createdAt: 1,
    updatedAt: 1,
    jobId: "job-1",
    dispatchId: "disp-1",
    childSessionId: "child-1",
    ...over,
  };
}

function makeFake(handlers: any = {}): any {
  const snaps: Map<string, any> = new Map();
  const calls: any[] = [];
  const put = (snap: any): any => {
    snaps.set(snap.taskId, snap);
    return snap;
  };
  const service: any = {
    get(taskId: string) {
      calls.push({ op: "get", taskId });
      return snaps.get(taskId);
    },
    findByJobId(jobId: string) {
      calls.push({ op: "findByJobId", jobId });
      return Array.from(snaps.values()).find((s: any) => s.jobId === jobId);
    },
    list(filter: any = {}) {
      calls.push({ op: "list", filter });
      return Array.from(snaps.values()).filter(
        (s: any) =>
          (filter.batchId === undefined || s.batchId === filter.batchId) &&
          (filter.itemId === undefined || s.itemId === filter.itemId) &&
          (filter.terminal === undefined || s.terminal === filter.terminal) &&
          (filter.ownerSessionId === undefined || s.ownerSessionId === filter.ownerSessionId),
      );
    },
    async steer(input: any) {
      calls.push({ op: "steer", input });
      if (handlers.steer) return await handlers.steer(input, snaps);
      return { ok: true, action: "steer", taskId: input.taskId, controlId: "bgc-steer", state: snaps.get(input.taskId)?.state, directionVersion: (snaps.get(input.taskId)?.directionVersion ?? 1) + 1 };
    },
    async cancel(input: any) {
      calls.push({ op: "cancel", input });
      if (handlers.cancel) return await handlers.cancel(input, snaps);
      return { ok: false, action: "cancel", taskId: input.taskId, controlId: "bgc-none", code: "INVALID_STATE", reason: "fake 未配置 cancel" };
    },
    async pause(input: any) {
      calls.push({ op: "pause", input });
      if (handlers.pause) return await handlers.pause(input, snaps);
      return { ok: false, action: "pause", taskId: input.taskId, controlId: "bgc-pause", code: "CAPABILITY_UNAVAILABLE", reason: "fake pause" };
    },
    async resume(input: any) {
      calls.push({ op: "resume", input });
      if (handlers.resume) return await handlers.resume(input, snaps);
      return { ok: false, action: "resume", taskId: input.taskId, controlId: "bgc-resume", code: "CAPABILITY_UNAVAILABLE", reason: "fake resume" };
    },
    async cancelBatch(input: any) {
      calls.push({ op: "cancelBatch", input });
      if (handlers.cancelBatch) return await handlers.cancelBatch(input, snaps);
      return [];
    },
    async readResult(taskId: string, offset: number, limit: number) {
      calls.push({ op: "readResult", taskId, offset, limit });
      if (handlers.readResult) return await handlers.readResult(taskId, offset, limit, snaps);
      return undefined;
    },
    controlGate() {
      return handlers.gate ?? { fakeGate: true };
    },
  };
  return { service, calls, put };
}

// ── G1：常量 / 配置 schema / 纯函数 ─────────────────────────────────────────

group("G1 常量 / 无开关 schema（0.17.0 固定默认）");
{
  check("工具名 delegate_control", DELEGATE_CONTROL_TOOL === "delegate_control");
  check("七个动作（含 result）", same([...DELEGATE_CONTROL_ACTIONS].sort(), ["cancel", "list", "pause", "result", "resume", "status", "steer"]));
  check("delegate-control 模块不再导出 DelegateControlConfig / isDelegateControlEnabled", !("DelegateControlConfig" in delegateControlApi) && !("isDelegateControlEnabled" in delegateControlApi));
  const cfgDefault: any = Config({});
  check("Config({}) 不再暴露 delegateControl / delegateBackground 配置（无开关可开）", cfgDefault.delegateControl === undefined && cfgDefault.delegateBackground === undefined);
  const settingsDefault: any = (CohubSettingsSchema as any)({});
  check("CohubSettingsSchema({}) 不再包含 delegateControl / delegateBackground 键", settingsDefault.delegateControl === undefined && settingsDefault.delegateBackground === undefined);
  const cfgLegacy: any = Config({ delegateControl: { enabled: true }, delegateBackground: { enabled: true, defaultFor: ["co-fixer"] } });
  check("残留 delegateControl / delegateBackground 键不再被解析（不是 volatileSchema：无 get）", typeof cfgLegacy.delegateControl?.get !== "function" && typeof cfgLegacy.delegateBackground?.get !== "function");
  const settingsLegacy: any = (CohubSettingsSchema as any)({ delegateControl: { enabled: false }, delegateBackground: { enabled: false } });
  check("残留键在 settings 里不被读取（无 get 访问器，工具面默认行为不受影响）", typeof settingsLegacy.delegateControl?.get !== "function" && typeof settingsLegacy.delegateBackground?.get !== "function");
  check("其余配置键仍正常解析（未被误删）", typeof cfgDefault.delegateRetry?.get === "function" && typeof cfgDefault.schedule?.get === "function");
}

// ── G2：注册（0.2 register + when）与运行期 guard ────────────────────────────

group("G2 注册与可见性（0.2 register + when，默认可用，仅非子代理主会话可见，运行期 guard）");
{
  const w = world();
  const regs: any[] = [];
  const ctx: any = {
    tools: {
      register(tool: any, opts: any) {
        const rec: any = { tool, opts, disposed: 0 };
        regs.push(rec);
        return () => {
          rec.disposed += 1;
        };
      },
    },
  };
  const handle: any = installDelegateControlTool(ctx, { backgroundTasks: w.registry });
  check("常驻注册一次（无开关，工具始终注册，工具名稳定）", regs.length === 1);
  const tool = regs[0].tool;
  check("注册的工具名", tool?.name === "delegate_control");
  check("默认即可见：when(lead)=true（无需任何开关）", regs[0].opts.when({ agent: lead }) === true);
  check("默认 when(undefined)/when({}) 安全返回 false", regs[0].opts.when(undefined) === false && regs[0].opts.when({}) === false);
  check("默认非子代理主会话以外的会话不可见：子代理 origin / delegationDepth / 无 id", regs[0].opts.when({ agent: child }) === false && regs[0].opts.when({ agent: deepChild }) === false && regs[0].opts.when({ agent: {} }) === false);
  const tVis = await spawn(w.registry, "sess-lead", "job-vis");
  let r: any = await call(tool, lead, { action: "list" });
  check("默认 lead list 成功并返回后台任务", r.ok === true && r.action === "list" && r.count === 1 && r.tasks?.[0]?.taskId === tVis.taskId && r.tasks?.[0]?.jobId === "job-vis", JSON.stringify(r));
  r = await call(tool, child, { action: "list" });
  check("子代理运行期被拒（不暴露、不可用）", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE" && r.action === "list", JSON.stringify(r));
  check("guard 文案指明仅非子代理主会话可用", includesAll(r.reason, ["子代理", "不可用", "主会话"]));
  r = await call(tool, deepChild, { action: "list" });
  check("delegationDepth 子代理运行期同样被拒", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE");
  r = await call(tool, lead, { action: "steer", taskId: tVis.taskId, message: "默认可用后的第一条方向" });
  check("默认即可 steer（无需开关）", r.ok === true && r.directionVersion === 2 && r.state === "running" && r.messageId === "msg-1", JSON.stringify(r));
  r = await call(tool, lead, { action: "cancel", taskId: tVis.taskId });
  check("默认即可 cancel（无需开关）", r.ok === true && r.cancelled === true && r.state === "cancelled" && r.terminal === true, JSON.stringify(r));
  handle.dispose();
  check("dispose 调用注册返回的注销函数", regs[0].disposed === 1);
  handle.dispose();
  check("重复 dispose 安全", regs[0].disposed === 2);
}
{
  // 注册抛错不拖垮插件
  const w = world();
  let warned = "";
  const ctx: any = { tools: { register() { throw new Error("register boom"); } }, logger: { warn(msg: string) { warned = msg; } } };
  let threw = false;
  let handle: any;
  try {
    handle = installDelegateControlTool(ctx, { backgroundTasks: w.registry });
  } catch {
    threw = true;
  }
  check("注册抛错不拖垮插件，仅记录 warn", threw === false && warned.includes("工具注册失败") && warned.includes("register boom"), warned);
  let disposeThrew = false;
  try {
    handle?.dispose?.();
  } catch {
    disposeThrew = true;
  }
  check("注册失败时 dispose 安全 no-op", disposeThrew === false);
}

// ── G2b：DSH 0.3 tools.include 路径 ─────────────────────────────────────────

group("G2b tools.include 路径（白名单校验 getAll(undefined) + scope 可见性 + 运行期 guard）");
{
  const w = world();
  let included: any;
  let includeDisposed = 0;
  const ctx: any = { tools: { include(reg: any) { included = reg; return () => { includeDisposed += 1; }; } } };
  const tVis = await spawn(w.registry, "sess-lead", "job-inc");
  const handle: any = installDelegateControlTool(ctx, { backgroundTasks: w.registry });
  check("include 被调用且提供 getAll/get", included !== undefined && typeof included.getAll === "function" && typeof included.get === "function");
  check("getAll(undefined) 含工具定义（无作用域目录供宿主 restrict 白名单校验）", Array.isArray(included.getAll(undefined)) && included.getAll(undefined).length === 1 && included.getAll(undefined)[0]?.name === "delegate_control");
  const listed = included.get("delegate_control", lead);
  check("默认即出现：get(lead) 返回工具对象且与 getAll(lead)[0] 同一、getAll(lead) 含 delegate_control", listed !== undefined && listed === included.getAll(lead)[0] && listed.name === "delegate_control" && included.getAll(lead).length === 1);
  check("get(name) 无 scope 返回同一目录定义（目录稳定，可见性由 scope + 运行期 guard 负责）", included.getAll(undefined).length === 1 && included.getAll(undefined)[0] === listed && included.get("delegate_control") === listed);
  check("默认子代理 / 无 id / null scope 不可见", included.getAll(child).length === 0 && included.get("delegate_control", child) === undefined && included.getAll(deepChild).length === 0 && included.getAll({}).length === 0 && included.getAll(null).length === 0 && included.get("delegate_control", null) === undefined);
  check("get 其他名字返回 undefined", included.get("delegate_resume", lead) === undefined);
  let r: any = await call(listed, lead, { action: "list" });
  check("include 路径默认 lead 可用", r.ok === true && r.count === 1 && r.tasks[0].taskId === tVis.taskId, JSON.stringify(r));
  check("S4：delegate_control 返回不含 accepted 字段（最终结果只看 ok / state）", r.ok === true && !("accepted" in r) && !("stage" in r), JSON.stringify(r));
  r = await call(listed, child, { action: "list" });
  check("include 路径子代理运行期仍拒（防拿到工具对象后越权）", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE", JSON.stringify(r));
  handle.dispose();
  check("S2：include 路径 dispose 调用 include 返回的 disposer", includeDisposed === 1, String(includeDisposed));
  let includeDisposeTwice = false;
  try { handle.dispose(); includeDisposeTwice = true; } catch { includeDisposeTwice = false; }
  check("include 路径重复 dispose 安全（与 register 分支一致：再次调用 disposer，不抛错）", includeDisposeTwice && includeDisposed === 2, String(includeDisposed));
}

// ── G3：真实 registry —— list / status / 授权 ───────────────────────────────

group("G3 真实 registry：list / status（发现、归属、存活祖先、fail-closed）");
{
  const w = world();
  const t1 = await spawn(w.registry, "sess-lead", "job-1");
  check("前置：绑定 attempt 后任务 state=running/attempt=1/dispatchId/childSessionId", t1.state === "running" && t1.attempt === 1 && t1.terminal === false && t1.dispatchId === "disp-job-1" && t1.childSessionId === "child-job-1", JSON.stringify(t1));
  const t2 = await spawn(w.registry, "sess-lead", "job-2", { batchId: "batch-A", itemId: "item-1" });
  const t3 = await spawn(w.registry, "sess-lead", "job-3", { batchId: "batch-A", itemId: "item-2" });
  const t4 = await spawn(w.registry, "sess-lead", "job-4", { batchId: "batch-B", itemId: "item-1" });
  const t5 = await spawn(w.registry, "sess-owner", "job-5");
  const tDone = await spawn(w.registry, "sess-lead", "job-6");
  await w.registry.settleTask(tDone.taskId, { state: "completed" });
  const tool = toolFor(w.registry);

  let r: any = await call(tool, lead, { action: "list" });
  check("list 默认只列本会话活跃任务（不含他人任务、不含终态）", r.ok === true && r.action === "list" && r.callerSessionId === "sess-lead" && r.count === 4 && same((r.tasks ?? []).map((t: any) => t.taskId).sort(), [t1, t2, t3, t4].map((t: any) => t.taskId).sort()), JSON.stringify(r));
  const first = (r.tasks ?? []).find((t: any) => t.taskId === t1.taskId) ?? {};
  check("list 条目带完整标识与归属", first.jobId === "job-1" && first.childSessionId === "child-job-1" && first.attempt === 1 && first.dispatchId === "disp-job-1" && first.state === "running" && first.terminal === false && first.authorizedAs === "owner" && first.ownerSessionId === "sess-lead", JSON.stringify(first));
  check("普通 list 不附整份 gate（rc.4-like 门控信息不常驻注入）", r.gate === undefined && !("gate" in r), JSON.stringify(r));
  r = await call(tool, lead, { action: "list", includeTerminal: true });
  check("list includeTerminal:true 含终态任务", r.ok === true && r.count === 5 && same((r.tasks ?? []).map((t: any) => t.taskId).sort(), [t1, t2, t3, t4, tDone].map((t: any) => t.taskId).sort()), JSON.stringify(r));
  const doneEntry: any = (r.tasks ?? []).find((t: any) => t.taskId === tDone.taskId) ?? {};
  check("终态条目 state=completed/terminal=true/terminalState=completed", doneEntry.state === "completed" && doneEntry.terminal === true && doneEntry.terminalState === "completed");
  r = await call(tool, lead, { action: "list", batchId: "batch-A" });
  check("list batchId 过滤", r.ok === true && r.count === 2 && same((r.tasks ?? []).map((t: any) => t.taskId).sort(), [t2.taskId, t3.taskId].sort()), JSON.stringify(r));
  r = await call(tool, lead, { action: "list", batchId: "batch-A", itemId: "item-1" });
  check("list batchId+itemId 过滤命中单成员", r.ok === true && r.count === 1 && r.tasks[0].taskId === t2.taskId);
  r = await call(tool, lead, { action: "list", batchId: "batch-B", itemId: "item-1" });
  check("list batchId+itemId 过滤命中另一批次同 itemId 成员", r.ok === true && r.count === 1 && r.tasks[0].taskId === t4.taskId);
  r = await call(tool, parent, { action: "list" });
  check("存活祖先 list：只见其后代 owner 的任务，authorizedAs=ancestor", r.ok === true && r.count === 1 && r.tasks[0].taskId === t5.taskId && r.tasks[0].authorizedAs === "ancestor" && r.tasks[0].ownerSessionId === "sess-owner" && r.callerSessionId === "sess-parent", JSON.stringify(r));
  r = await call(tool, grand, { action: "list" });
  check("更高层存活祖先 list 同样可见（ancestor）", r.ok === true && r.count === 1 && r.tasks[0].taskId === t5.taskId && r.tasks[0].authorizedAs === "ancestor");
  r = await call(tool, ownerAgent, { action: "list" });
  check("任务 owner 自己 list：authorizedAs=owner", r.ok === true && r.count === 1 && r.tasks[0].taskId === t5.taskId && r.tasks[0].authorizedAs === "owner" && r.callerSessionId === "sess-owner");
  r = await call(tool, sibling, { action: "list" });
  check("旁系会话 list 看不到任何任务（count 0，不泄露）", r.ok === true && r.count === 0 && Array.isArray(r.tasks) && r.tasks.length === 0);
  r = await call(tool, outsider, { action: "list" });
  check("无关会话 list 看不到任何任务（count 0）", r.ok === true && r.count === 0 && r.tasks.length === 0);

  // status
  r = await call(tool, lead, { action: "status", taskId: t1.taskId });
  check("status by taskId 成功", r.ok === true && r.action === "status" && r.taskId === t1.taskId && r.jobId === "job-1" && r.childSessionId === "child-job-1" && r.attempt === 1 && r.dispatchId === "disp-job-1" && r.state === "running" && r.terminal === false, JSON.stringify(r));
  check("status 带 callerSessionId/authorizedAs 且不附 gate", r.callerSessionId === "sess-lead" && r.authorizedAs === "owner" && r.gate === undefined && !("gate" in r), JSON.stringify(r));
  r = await call(tool, lead, { action: "status", jobId: "job-1" });
  check("status by jobId 成功且定位同一任务", r.ok === true && r.taskId === t1.taskId && r.jobId === "job-1" && r.state === "running");
  r = await call(tool, lead, { action: "status", taskId: tDone.taskId });
  check("status 终态任务可查（terminal:true）", r.ok === true && r.state === "completed" && r.terminal === true && r.terminalState === "completed");
  r = await call(tool, parent, { action: "status", taskId: t5.taskId });
  check("存活祖先 status 成功（ancestor）", r.ok === true && r.taskId === t5.taskId && r.jobId === "job-5" && r.state === "running" && r.authorizedAs === "ancestor" && r.callerSessionId === "sess-parent", JSON.stringify(r));
  r = await call(tool, grand, { action: "status", jobId: "job-5" });
  check("祖父 status by jobId 成功（ancestor）", r.ok === true && r.taskId === t5.taskId && r.authorizedAs === "ancestor" && r.callerSessionId === "sess-grand");
  r = await call(tool, outsider, { action: "status", taskId: t1.taskId });
  check("无关会话 status→UNAUTHORIZED 且带快照标识（不泄露以外仍如实拒绝）", r.ok === false && r.code === "UNAUTHORIZED" && r.action === "status" && r.taskId === t1.taskId && r.jobId === "job-1" && r.ownerSessionId === "sess-lead", JSON.stringify(r));
  r = await call(tool, sibling, { action: "status", taskId: t1.taskId });
  check("旁系会话 status→UNAUTHORIZED", r.ok === false && r.code === "UNAUTHORIZED");
  r = await call(tool, lead, { action: "status", taskId: "bgt-missing" });
  check("status 不存在 taskId→NOT_FOUND", r.ok === false && r.code === "NOT_FOUND" && r.action === "status" && r.reason.includes("bgt-missing"));
  r = await call(tool, lead, { action: "status", jobId: "job-missing" });
  check("status 不存在 jobId→NOT_FOUND", r.ok === false && r.code === "NOT_FOUND" && r.reason.includes("job-missing"));
  r = await call(tool, lead, { action: "status" });
  check("status 无定位参数→CONFLICT", r.ok === false && r.code === "CONFLICT");
  r = await call(tool, lead, { action: "status", batchId: "batch-A" });
  check("status 带 batchId→CONFLICT（只查单任务）", r.ok === false && r.code === "CONFLICT" && r.reason.includes("batchId"));
  r = await call(tool, lead, { action: "bogus" });
  check("未知 action→CONFLICT 且列出可用动作", r.ok === false && r.code === "CONFLICT" && r.action === "bogus" && includesAll(r.reason, ["未知 action", "list", "status", "steer", "pause", "resume", "cancel"]), JSON.stringify(r));
  let threw = false;
  try {
    await call(tool, lead, {});
  } catch {
    threw = true;
  }
  check("缺少 action 被工具 schema 拒绝（不进入业务）", threw === true);

  // 死祖先 / owner 不存活 / 无 agents 服务 fail-closed
  liveAgents.delete("sess-parent");
  r = await call(tool, parent, { action: "status", taskId: t5.taskId });
  check("祖先实例不在存活注册表→UNAUTHORIZED", r.ok === false && r.code === "UNAUTHORIZED", JSON.stringify(r));
  liveAgents.set("sess-parent", parent);
  liveAgents.delete("sess-owner");
  r = await call(tool, grand, { action: "status", taskId: t5.taskId });
  check("owner 不存活时祖先也不能控制→UNAUTHORIZED", r.ok === false && r.code === "UNAUTHORIZED", JSON.stringify(r));
  liveAgents.set("sess-owner", ownerAgent);
  const noAgentsTool = toolFor(w.registry, {});
  r = await call(noAgentsTool, parent, { action: "status", taskId: t5.taskId });
  check("无 agents 注册表时祖先 fail-closed→UNAUTHORIZED", r.ok === false && r.code === "UNAUTHORIZED" && includesAll(r.reason, ["agents 注册表", "fail-closed"]), JSON.stringify(r));
  r = await call(noAgentsTool, lead, { action: "status", taskId: t1.taskId });
  check("无 agents 注册表时 owner 仍可直接控制自己的任务", r.ok === true && r.taskId === t1.taskId && r.authorizedAs === "owner");

  // 不信任模型参数（直接驱动核心，绕过 schema 以便注入伪造字段）
  const f = makeFake();
  f.put(fakeSnap({ taskId: "t-owned", jobId: "job-owned", ownerSessionId: "sess-lead" }));
  let s: any = await executeDelegateControl(f.service, hostCtx, { action: "status", taskId: "t-owned", actorSessionId: "sess-lead", ownerSessionId: "sess-lead" }, { agent: outsider, signal: undefined });
  check("伪造 actorSessionId/ownerSessionId 参数无效：外人仍 UNAUTHORIZED", s.ok === false && s.code === "UNAUTHORIZED", JSON.stringify(s));
  s = await executeDelegateControl(f.service, hostCtx, { action: "status", taskId: "t-owned", actorSessionId: "sess-victim", ownerSessionId: "sess-victim" }, { agent: lead, signal: undefined });
  check("owner 调用不信任模型传参：callerSessionId/authorizedAs 来自 exec.agent", s.ok === true && s.callerSessionId === "sess-lead" && s.authorizedAs === "owner", JSON.stringify(s));
  s = await executeDelegateControl(f.service, hostCtx, { action: "cancel", taskId: "t-owned", actorSessionId: "sess-lead" }, { agent: outsider });
  check("伪造参数发 cancel：外人被拒且服务未调用 cancel", s.ok === false && s.code === "UNAUTHORIZED" && !f.calls.some((c: any) => c.op === "cancel"), JSON.stringify(s));
  s = await executeDelegateControl(f.service, hostCtx, { action: "steer", taskId: "t-owned", message: "x", actorSessionId: "sess-lead" }, { agent: outsider });
  check("伪造参数发 steer：外人被拒且服务未调用 steer", s.ok === false && s.code === "UNAUTHORIZED" && !f.calls.some((c: any) => c.op === "steer"), JSON.stringify(s));
  s = await executeDelegateControl(f.service, hostCtx, { action: "status", taskId: "t-owned" }, { agent: undefined });
  check("exec.agent 缺失→UNAUTHORIZED（不接受自报身份）", s.ok === false && s.code === "UNAUTHORIZED" && includesAll(s.reason, ["exec.agent", "actorSessionId"]), JSON.stringify(s));
  s = await executeDelegateControl(f.service, hostCtx, { action: "status", taskId: "t-owned" }, { agent: { id: "", session: {} } });
  check("exec.agent 无 id→UNAUTHORIZED", s.ok === false && s.code === "UNAUTHORIZED");
}

// ── G4：真实 registry —— steer ──────────────────────────────────────────────

group("G4 真实 registry：steer 成功投递 / 归属 / 拒码 / 终态文案");
{
  const w = world();
  const tool = toolFor(w.registry);
  const t1 = await spawn(w.registry, "sess-lead", "job-1");
  let r: any = await call(tool, lead, { action: "steer", taskId: t1.taskId, message: "请改为先跑单测" });
  check("owner steer 成功", r.ok === true && r.action === "steer", JSON.stringify(r));
  check("steer 返回标识字段（taskId/jobId/childSessionId/attempt/dispatchId/terminal）", r.taskId === t1.taskId && r.jobId === "job-1" && r.childSessionId === "child-job-1" && r.attempt === 1 && r.dispatchId === "disp-job-1" && r.terminal === false, JSON.stringify(r));
  check("steer 成功 state=running、directionVersion 递增、controlId/messageId 原样", r.state === "running" && r.directionVersion === 2 && typeof r.controlId === "string" && r.messageId === "msg-1", JSON.stringify(r));
  check("steer 返回 callerSessionId/authorizedAs", r.callerSessionId === "sess-lead" && r.authorizedAs === "owner");
  check("steer 实际投递：sender=owner、target=childSessionId、message 原样", w.env.sends.length === 1 && same(w.env.sends[0], { sender: "sess-lead", target: "child-job-1", message: "请改为先跑单测" }), JSON.stringify(w.env.sends));
  // 缺陷 1 回归：原生 sendMessage 的 sender 必须是 live Agent 对象（rootOf 校验），不能退化为 sessionId 字符串。
  check(
    "steer 投递的 sender 是 live Agent 对象、content 为 [{type:'text'}]、options.signal 是 AbortSignal",
    w.env.agentsSeen.length === 1 && w.env.agentsSeen[0] === liveAgents.get("sess-lead") && w.env.sendSignals.every((signal: any) => signal instanceof AbortSignal),
    JSON.stringify({ senders: w.env.agentsSeen.map((agent: any) => agent?.id), signals: w.env.sendSignals.map((signal: any) => String(signal)) }),
  );
  let cur: any = w.registry.get(t1.taskId);
  check("steer 不改变任务生命周期状态，只推进方向版本", cur.state === "running" && cur.directionVersion === 2 && cur.terminal === false);
  r = await call(tool, lead, { action: "steer", jobId: "job-1", message: "第二条方向" });
  check("按 jobId steer 成功且方向版本继续递增", r.ok === true && r.taskId === t1.taskId && r.directionVersion === 3 && r.messageId === "msg-2" && w.env.sends.length === 2, JSON.stringify(r));

  const t5 = await spawn(w.registry, "sess-owner", "job-5");
  r = await call(tool, parent, { action: "steer", jobId: "job-5", message: "来自存活祖先的方向" });
  check("存活祖先可 steer（authorizedAs=ancestor）", r.ok === true && r.authorizedAs === "ancestor" && r.callerSessionId === "sess-parent" && r.directionVersion === 2 && r.state === "running" && r.jobId === "job-5", JSON.stringify(r));
  check("祖先 steer 以任务 owner 身份投递", w.env.sends.length === 3 && w.env.sends[2].sender === "sess-owner" && w.env.sends[2].target === "child-job-5" && w.env.sends[2].message === "来自存活祖先的方向", JSON.stringify(w.env.sends));
  r = await call(tool, grand, { action: "steer", taskId: t5.taskId, message: "祖父方向" });
  check("更高层存活祖先也可 steer", r.ok === true && r.authorizedAs === "ancestor" && r.callerSessionId === "sess-grand" && r.directionVersion === 3 && w.env.sends.length === 4 && w.env.sends[3]?.sender === "sess-owner" && w.env.sends[3]?.target === "child-job-5", JSON.stringify(r));

  const beforeEmpty: any = w.registry.get(t1.taskId);
  r = await call(tool, lead, { action: "steer", taskId: t1.taskId, message: "   " });
  check("空 steer 消息→CONFLICT 且不推进版本/不投递", r.ok === false && r.code === "CONFLICT" && r.state === "running" && r.directionVersion === beforeEmpty.directionVersion && w.env.sends.length === 4, JSON.stringify(r));
  r = await call(tool, lead, { action: "steer", taskId: t1.taskId });
  check("缺 message→CONFLICT（不投递）", r.ok === false && r.code === "CONFLICT" && w.env.sends.length === 4, JSON.stringify(r));

  const tQ = await spawn(w.registry, "sess-lead", "job-q", { bindAttempt: false });
  r = await call(tool, lead, { action: "steer", taskId: tQ.taskId, message: "还没子会话" });
  check("尚未绑定子会话的任务 steer→INVALID_STATE 且不投递", r.ok === false && r.code === "INVALID_STATE" && w.env.sends.length === 4, JSON.stringify(r));

  r = await call(tool, outsider, { action: "steer", taskId: t1.taskId, message: "越权" });
  check("非 owner 非祖先 steer→UNAUTHORIZED 且带快照标识", r.ok === false && r.code === "UNAUTHORIZED" && r.taskId === t1.taskId && r.ownerSessionId === "sess-lead" && r.jobId === "job-1" && w.env.sends.length === 4, JSON.stringify(r));
  r = await call(tool, sibling, { action: "steer", taskId: t1.taskId, message: "旁系越权" });
  check("旁系会话 steer→UNAUTHORIZED 且不泄露消息", r.ok === false && r.code === "UNAUTHORIZED" && w.env.sends.length === 4);
  r = await call(tool, lead, { action: "steer", taskId: "bgt-missing", message: "x" });
  check("steer 不存在 taskId→NOT_FOUND", r.ok === false && r.code === "NOT_FOUND" && r.action === "steer", JSON.stringify(r));
  r = await call(tool, lead, { action: "steer", jobId: "job-missing", message: "x" });
  check("steer 不存在 jobId→NOT_FOUND", r.ok === false && r.code === "NOT_FOUND");
  r = await call(tool, lead, { action: "steer", batchId: "batch-A", message: "x" });
  check("steer 带 batchId→CONFLICT（不支持批量 steer）", r.ok === false && r.code === "CONFLICT" && r.reason.includes("batchId"), JSON.stringify(r));

  const tDone = await spawn(w.registry, "sess-lead", "job-done");
  await w.registry.settleTask(tDone.taskId, { state: "completed" });
  r = await call(tool, lead, { action: "steer", taskId: tDone.taskId, message: "太晚了" });
  check("终态任务 steer→TERMINAL 且最终快照 terminal/completed", r.ok === false && r.code === "TERMINAL" && r.state === "completed" && r.terminal === true && r.terminalState === "completed", JSON.stringify(r));
  check("TERMINAL 文案：消息可能已送达子代理、仅结果作废、已终态不回滚", includesAll(r.notice, ["可能已送达子代理", "仅结果作废", "不回滚"]) && includesAll(r.reason, ["终态"]), JSON.stringify(r));
  check("终态 steer 不投递任何消息", w.env.sends.length === 4);
}

// ── G5：pause / resume 能力门控 ─────────────────────────────────────────────

group("G5 pause / resume 与能力门控（rc.4-like 宿主 / 无宿主能力）");
{
  const w = world();
  const tool = toolFor(w.registry);
  const t1 = await spawn(w.registry, "sess-lead", "job-1");
  let r: any = await call(tool, lead, { action: "pause", taskId: t1.taskId, reason: "先停一下" });
  check("rc.4-like：pause→CAPABILITY_UNAVAILABLE", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE" && r.action === "pause", JSON.stringify(r));
  check("pause 被拒仍返回完整标识", r.taskId === t1.taskId && r.jobId === "job-1" && r.childSessionId === "child-job-1" && r.attempt === 1 && r.dispatchId === "disp-job-1" && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner" && typeof r.controlId === "string", JSON.stringify(r));
  check("pause 被拒如实：state=running、terminal:false、notice 简短表明未暂停/状态未变化", r.state === "running" && r.terminal === false && includesAll(r.notice, ["未暂停", "任务状态未变化"]) && !r.notice.includes("绝不宣称"), JSON.stringify(r));
  check("pause 被拒不附整份 gate：保留错误码 CAPABILITY_UNAVAILABLE、reason 与必要状态", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE" && typeof r.reason === "string" && r.reason.length > 0 && r.gate === undefined && !("gate" in r), JSON.stringify(r));
  let cur: any = w.registry.get(t1.taskId);
  check("pause 被拒后任务实际状态未变", cur.state === "running" && cur.terminal === false);
  r = await call(tool, lead, { action: "resume", jobId: "job-1" });
  check("rc.4-like：resume→CAPABILITY_UNAVAILABLE 且未被恢复（notice 简短如实、不附 gate）", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE" && r.action === "resume" && r.state === "running" && r.terminal === false && r.taskId === t1.taskId && includesAll(r.notice, ["未恢复", "任务状态未变化"]) && !r.notice.includes("绝不宣称") && r.gate === undefined && !("gate" in r), JSON.stringify(r));
  r = await call(tool, outsider, { action: "pause", taskId: t1.taskId });
  check("非 owner pause→UNAUTHORIZED（授权先于能力门控）", r.ok === false && r.code === "UNAUTHORIZED" && r.taskId === t1.taskId, JSON.stringify(r));
  r = await call(tool, parent, { action: "pause", taskId: t1.taskId });
  check("非祖先 pause→UNAUTHORIZED", r.ok === false && r.code === "UNAUTHORIZED");
  r = await call(tool, lead, { action: "pause", taskId: "bgt-missing" });
  check("pause 不存在→NOT_FOUND", r.ok === false && r.code === "NOT_FOUND");
  r = await call(tool, lead, { action: "resume", batchId: "batch-A" });
  check("resume 带 batchId→CONFLICT", r.ok === false && r.code === "CONFLICT");
}
{
  const emptyCtx: any = { get: (_name: string) => undefined };
  const degRegistry: any = createBackgroundTaskRegistry({ ctx: emptyCtx, now } as any);
  const td = await spawn(degRegistry, "sess-lead", "job-deg");
  const tool = toolFor(degRegistry);
  let r: any = await call(tool, lead, { action: "steer", taskId: td.taskId, message: "没有宿主能力" });
  check("无宿主能力：steer→CAPABILITY_UNAVAILABLE 且未投递、版本不变", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE" && r.state === "running" && r.directionVersion === 1 && includesAll(r.notice, ["未向子代理投递任何新方向"]), JSON.stringify(r));
  r = await call(tool, lead, { action: "pause", taskId: td.taskId });
  check("无宿主能力：pause→CAPABILITY_UNAVAILABLE 未暂停（保留错误码与简短原因）", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE" && r.state === "running" && includesAll(r.notice, ["未暂停", "任务状态未变化"]) && r.gate === undefined, JSON.stringify(r));
  r = await call(tool, lead, { action: "resume", taskId: td.taskId });
  check("无宿主能力：resume→CAPABILITY_UNAVAILABLE 未恢复（保留错误码与简短原因）", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE" && r.state === "running" && includesAll(r.notice, ["未恢复", "任务状态未变化"]) && r.gate === undefined, JSON.stringify(r));
  r = await call(tool, lead, { action: "cancel", taskId: td.taskId });
  check("无宿主能力：cancel→CAPABILITY_UNAVAILABLE，如实 cancelled:false、仍 running、带原因", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE" && r.cancelled === false && r.state === "running" && r.terminal === false && typeof r.reason === "string" && r.reason.length > 0, JSON.stringify(r));
  check("无宿主能力：任务实际仍未取消", degRegistry.get(td.taskId).state === "running" && degRegistry.get(td.taskId).terminal === false);
}

// ── G5b：pause 的 interrupting / paused 文案（fake service 可控状态迁移） ─────

group("G5b pause 异步状态：interrupting 只称申请已登记，paused 才确认已暂停");
{
  const fInt = makeFake({
    pause: async (input: any, snaps: any) => {
      const s = snaps.get(input.taskId);
      snaps.set(input.taskId, { ...s, state: "interrupting", updatedAt: s.updatedAt + 1 });
      return { ok: true, action: "pause", taskId: input.taskId, controlId: "bgc-p-int", state: "interrupting", directionVersion: 1 };
    },
  });
  fInt.put(fakeSnap({ taskId: "t-p-int", jobId: "job-p-int" }));
  let r: any = await call(toolFor(fInt.service), lead, { action: "pause", taskId: "t-p-int" });
  check("pause 返回 interrupting：ok:true/state=interrupting，不附 gate", r.ok === true && r.action === "pause" && r.state === "interrupting" && r.terminal === false && r.gate === undefined && r.controlId === "bgc-p-int", JSON.stringify(r));
  check("interrupting 文案仅称暂停申请已登记、尚未确认暂停（不宣称已暂停）", includesAll(r.notice, ["暂停申请已登记", "尚未确认暂停"]) && !r.notice.includes("任务已暂停"), JSON.stringify(r));
  check("interrupting 保留任务标识与调用方身份", r.taskId === "t-p-int" && r.jobId === "job-p-int" && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner", JSON.stringify(r));

  const fPaused = makeFake({
    pause: async (input: any, snaps: any) => {
      const s = snaps.get(input.taskId);
      snaps.set(input.taskId, { ...s, state: "paused", updatedAt: s.updatedAt + 1 });
      return { ok: true, action: "pause", taskId: input.taskId, controlId: "bgc-p-ok", state: "paused", directionVersion: 1 };
    },
  });
  fPaused.put(fakeSnap({ taskId: "t-p-ok", jobId: "job-p-ok" }));
  r = await call(toolFor(fPaused.service), lead, { action: "pause", taskId: "t-p-ok" });
  check("pause 到 paused 才确认已暂停", r.ok === true && r.state === "paused" && r.gate === undefined && r.notice === "任务已暂停。", JSON.stringify(r));

  const fResume = makeFake({
    resume: async (input: any, snaps: any) => {
      const s = snaps.get(input.taskId);
      snaps.set(input.taskId, { ...s, state: "running", updatedAt: s.updatedAt + 1 });
      return { ok: true, action: "resume", taskId: input.taskId, controlId: "bgc-r-ok", state: "running", directionVersion: 1 };
    },
  });
  fResume.put(fakeSnap({ taskId: "t-r-ok", jobId: "job-r-ok", state: "paused" }));
  r = await call(toolFor(fResume.service), lead, { action: "resume", taskId: "t-r-ok" });
  check("resume 成功到 running 才确认已恢复，不附 gate", r.ok === true && r.state === "running" && r.gate === undefined && r.notice === "任务已恢复运行。", JSON.stringify(r));
}

// ── G6：真实 registry —— 单任务 cancel ──────────────────────────────────────

group("G6 真实 registry：单任务 cancel（成功 / 定位 / 越权 / 终态 / 参数互斥）");
{
  const w = world();
  const tool = toolFor(w.registry);
  const t1 = await spawn(w.registry, "sess-lead", "job-1");
  const t2 = await spawn(w.registry, "sess-lead", "job-2");
  let r: any = await call(tool, lead, { action: "cancel", taskId: t1.taskId, reason: "不再需要" });
  check("owner cancel 成功：ok:true, cancelled:true, action:cancel", r.ok === true && r.cancelled === true && r.action === "cancel", JSON.stringify(r));
  check("cancel 返回完整标识（taskId/jobId/childSessionId/attempt/dispatchId）", r.taskId === t1.taskId && r.jobId === "job-1" && r.childSessionId === "child-job-1" && r.attempt === 1 && r.dispatchId === "disp-job-1");
  check("cancel 成功后快照结算为 cancelled 终态", r.state === "cancelled" && r.terminalState === "cancelled" && r.terminal === true && typeof r.controlId === "string" && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner", JSON.stringify(r));
  check("cancel 成功无失败码/无内部 note", r.code === undefined && r.retryable === undefined && r.notice === undefined && !("notice" in r) && r.stillActive === undefined, JSON.stringify(r));
  check("cancel 实际调用宿主 jobs.kill(jobId)", same(w.env.kills, ["job-1"]), JSON.stringify(w.env.kills));
  check("成员隔离：同 owner 其他任务不受影响", w.registry.get(t2.taskId).state === "running" && w.registry.get(t2.taskId).terminal === false);
  r = await call(tool, lead, { action: "cancel", jobId: "job-2" });
  check("按 jobId cancel 成功", r.ok === true && r.cancelled === true && r.taskId === t2.taskId && r.jobId === "job-2" && r.state === "cancelled" && r.terminal === true, JSON.stringify(r));
  check("jobs.kill 记录 job-2", same(w.env.kills, ["job-1", "job-2"]));
  // 缺陷 2 回归：原生 jobs.kill(id, caller) 带 owner 围栏，caller 必须是任务 owner session id。
  check("jobs.kill 的 caller 均为任务 owner", same(w.env.killCallers, ["sess-lead", "sess-lead"]), JSON.stringify(w.env.killCallers));
  r = await call(tool, lead, { action: "cancel", taskId: t1.taskId });
  check("重复 cancel 已终态任务→TERMINAL 且不改写终态", r.ok === false && r.cancelled === false && r.code === "TERMINAL" && r.state === "cancelled" && r.terminal === true && r.taskId === t1.taskId, JSON.stringify(r));
  check("重复 cancel 不再调用 jobs.kill", same(w.env.kills, ["job-1", "job-2"]));
  r = await call(tool, lead, { action: "cancel", jobId: "job-1" });
  check("按 jobId 重复 cancel→TERMINAL", r.ok === false && r.cancelled === false && r.code === "TERMINAL" && r.terminal === true);

  const tA = await spawn(w.registry, "sess-owner", "job-7");
  r = await call(tool, parent, { action: "cancel", taskId: tA.taskId, reason: "祖先决定取消" });
  check("存活祖先可单任务取消（authorizedAs=ancestor）", r.ok === true && r.cancelled === true && r.authorizedAs === "ancestor" && r.callerSessionId === "sess-parent" && r.state === "cancelled" && r.terminal === true, JSON.stringify(r));
  check("祖先取消仍以任务 owner 为服务 actor（jobs.kill 生效）", w.env.kills.includes("job-7") && w.registry.get(tA.taskId).state === "cancelled");
  check("祖先取消以 owner sess-owner 作 jobs.kill caller", same(w.env.killCallers, ["sess-lead", "sess-lead", "sess-owner"]), JSON.stringify(w.env.killCallers));

  const t3 = await spawn(w.registry, "sess-lead", "job-3");
  const killsBefore = w.env.kills.length;
  r = await call(tool, outsider, { action: "cancel", taskId: t3.taskId });
  check("非 owner 非祖先 cancel→UNAUTHORIZED（无 cancelled:true）且不 kill", r.ok === false && r.cancelled !== true && r.code === "UNAUTHORIZED" && r.taskId === t3.taskId && r.jobId === "job-3" && w.env.kills.length === killsBefore, JSON.stringify(r));
  r = await call(tool, sibling, { action: "cancel", taskId: t3.taskId });
  check("旁系会话 cancel→UNAUTHORIZED", r.ok === false && r.code === "UNAUTHORIZED" && w.env.kills.length === killsBefore);
  check("越权后任务仍 running", w.registry.get(t3.taskId).state === "running" && w.registry.get(t3.taskId).terminal === false);

  r = await call(tool, lead, { action: "cancel", taskId: "bgt-missing" });
  check("cancel 不存在 taskId→NOT_FOUND", r.ok === false && r.code === "NOT_FOUND" && r.action === "cancel");
  r = await call(tool, lead, { action: "cancel", taskId: t3.taskId, batchId: "batch-A" });
  check("cancel taskId+batchId 并给→CONFLICT", r.ok === false && r.code === "CONFLICT");
  r = await call(tool, lead, { action: "cancel", jobId: "job-3", batchId: "batch-A" });
  check("cancel jobId+batchId 并给→CONFLICT（不静默当整批）", r.ok === false && r.code === "CONFLICT" && w.registry.get(t3.taskId).state === "running", JSON.stringify(r));
  r = await call(tool, lead, { action: "cancel", itemId: "item-1" });
  check("cancel 单独 itemId→CONFLICT", r.ok === false && r.code === "CONFLICT");
  r = await call(tool, lead, { action: "cancel" });
  check("cancel 无任何目标→CONFLICT", r.ok === false && r.code === "CONFLICT");
  r = await call(tool, lead, { action: "cancel", taskId: t3.taskId, itemId: "item-1" });
  check("单任务 cancel 带 itemId→CONFLICT 且不 kill", r.ok === false && r.code === "CONFLICT" && w.registry.get(t3.taskId).state === "running" && w.env.kills.length === killsBefore, JSON.stringify(r));
}

// ── G7：真实 registry —— 整批 / 成员取消与隔离 ──────────────────────────────

group("G7 真实 registry：整批 / 成员取消（命中隔离、跳过终态、owner-only）");
{
  const w = world();
  const tool = toolFor(w.registry);
  const a1 = await spawn(w.registry, "sess-lead", "job-a1", { batchId: "batch-A", itemId: "item-1" });
  const a2 = await spawn(w.registry, "sess-lead", "job-a2", { batchId: "batch-A", itemId: "item-2" });
  const b1 = await spawn(w.registry, "sess-lead", "job-b1", { batchId: "batch-B", itemId: "item-1" });
  let r: any = await call(tool, lead, { action: "cancel", batchId: "batch-A", itemId: "item-1" });
  check("成员取消成功：ok:true, total=1(命中成员),targeted=1,cancelled=1,rejected=0,无 skippedTerminal、无整份 notice", r.ok === true && r.action === "cancel" && r.batchId === "batch-A" && r.itemId === "item-1" && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner" && r.total === 1 && r.targeted === 1 && r.cancelled === 1 && r.rejected === 0 && r.skippedTerminal === undefined && Array.isArray(r.results) && r.results.length === 1 && r.code === undefined && r.notice === undefined && !("notice" in r), JSON.stringify(r));
  const m1: any = r.results?.[0] ?? {};
  check("成员结果含完整标识与结算状态", m1.taskId === a1.taskId && m1.jobId === "job-a1" && m1.attempt === 1 && m1.dispatchId === "disp-job-a1" && m1.childSessionId === "child-job-a1" && m1.state === "cancelled" && m1.terminal === true && m1.terminalState === "cancelled" && m1.ok === true && m1.cancelled === true, JSON.stringify(m1));
  check("成员取消只 kill 命中成员", same(w.env.kills, ["job-a1"]), JSON.stringify(w.env.kills));
  check("隔离：同批未命中成员仍在运行", w.registry.get(a2.taskId).state === "running" && w.registry.get(a2.taskId).terminal === false);
  check("隔离：其他批次同 itemId 任务仍在运行", w.registry.get(b1.taskId).state === "running" && w.registry.get(b1.taskId).terminal === false);

  r = await call(tool, lead, { action: "cancel", batchId: "batch-A" });
  check("整批取消：跳过已终态成员，仅取消剩余活跃成员", r.ok === true && r.batchId === "batch-A" && r.total === 2 && r.targeted === 1 && r.cancelled === 1 && r.rejected === 0 && r.skippedTerminal === 1 && r.results.length === 1 && r.results[0].taskId === a2.taskId && r.results[0].cancelled === true && r.results[0].state === "cancelled", JSON.stringify(r));
  check("整批取消只 kill 剩余活跃成员", same(w.env.kills, ["job-a1", "job-a2"]), JSON.stringify(w.env.kills));
  check("隔离：batch-B 不受整批取消 batch-A 影响", w.registry.get(b1.taskId).state === "running" && w.registry.get(b1.taskId).terminal === false);

  r = await call(tool, lead, { action: "cancel", batchId: "batch-B" });
  check("整批取消 batch-B 成功且不影响已终态的 batch-A", r.ok === true && r.total === 1 && r.targeted === 1 && r.cancelled === 1 && r.rejected === 0 && r.results.length === 1 && r.results[0].taskId === b1.taskId && r.results[0].cancelled === true, JSON.stringify(r));
  check("jobs.kill 累计每个任务恰好一次", same(w.env.kills, ["job-a1", "job-a2", "job-b1"]), JSON.stringify(w.env.kills));

  r = await call(tool, lead, { action: "cancel", batchId: "batch-A" });
  check("整批再次取消（全部已终态）→TERMINAL，逐项计数如实", r.ok === false && r.code === "TERMINAL" && r.batchId === "batch-A" && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner" && r.total === 2 && r.skippedTerminal === 2 && r.cancelled === 0 && r.rejected === 0 && Array.isArray(r.results) && r.results.length === 0, JSON.stringify(r));
  r = await call(tool, lead, { action: "cancel", batchId: "batch-A", itemId: "item-1" });
  check("成员全终态→TERMINAL（带 itemId）", r.ok === false && r.code === "TERMINAL" && r.batchId === "batch-A" && r.itemId === "item-1" && r.total === 1 && r.skippedTerminal === 1 && r.results.length === 0, JSON.stringify(r));
  r = await call(tool, lead, { action: "cancel", batchId: "batch-nope" });
  check("未知批次→NOT_FOUND", r.ok === false && r.code === "NOT_FOUND" && r.batchId === "batch-nope");
  r = await call(tool, lead, { action: "cancel", batchId: "batch-A", itemId: "item-999" });
  check("已知批次的未知成员→NOT_FOUND", r.ok === false && r.code === "NOT_FOUND" && r.batchId === "batch-A" && r.itemId === "item-999");
  check("失败请求未产生额外 kill", same(w.env.kills, ["job-a1", "job-a2", "job-b1"]), JSON.stringify(w.env.kills));
}
{
  // 混合 owner：整批/成员取消只允许 owner；成员命中隔离。
  const w = world();
  const tool = toolFor(w.registry);
  const l1 = await spawn(w.registry, "sess-lead", "job-l1", { batchId: "batch-X", itemId: "item-1" });
  const l2 = await spawn(w.registry, "sess-lead", "job-l2", { batchId: "batch-X", itemId: "item-2" });
  const o1 = await spawn(w.registry, "sess-owner", "job-o1", { batchId: "batch-X", itemId: "item-3" });
  let r: any = await call(tool, lead, { action: "cancel", batchId: "batch-X" });
  check("同批含他人任务：整批取消→UNAUTHORIZED（owner-only），不透露已成功取消", r.ok === false && r.code === "UNAUTHORIZED" && r.batchId === "batch-X" && r.cancelled === undefined, JSON.stringify(r));
  r = await call(tool, parent, { action: "cancel", batchId: "batch-X" });
  check("祖先也不能取消整批→UNAUTHORIZED（即便其是部分成员的祖先）", r.ok === false && r.code === "UNAUTHORIZED" && r.batchId === "batch-X" && r.cancelled === undefined, JSON.stringify(r));
  check("拒绝后同批任何任务未被 kill 且仍 running", w.env.kills.length === 0 && w.registry.get(l1.taskId).state === "running" && w.registry.get(l2.taskId).state === "running" && w.registry.get(o1.taskId).state === "running");

  r = await call(tool, lead, { action: "cancel", batchId: "batch-X", itemId: "item-1" });
  check("lead 只取消自有命中成员 item-1 成功", r.ok === true && r.cancelled === 1 && r.total === 1 && r.targeted === 1 && r.results[0].taskId === l1.taskId && r.results[0].cancelled === true, JSON.stringify(r));
  check("成员取消隔离：lead 的 item-2 与 owner 的 item-3 不受影响", w.registry.get(l2.taskId).state === "running" && w.registry.get(o1.taskId).state === "running" && same(w.env.kills, ["job-l1"]), JSON.stringify(w.env.kills));

  r = await call(tool, outsider, { action: "cancel", batchId: "batch-X", itemId: "item-3" });
  check("外人按成员取消他人任务→UNAUTHORIZED", r.ok === false && r.code === "UNAUTHORIZED" && r.batchId === "batch-X" && r.itemId === "item-3", JSON.stringify(r));
  check("外人被拒后 owner 的 item-3 仍在运行且未 kill", w.registry.get(o1.taskId).state === "running" && same(w.env.kills, ["job-l1"]));

  r = await call(tool, ownerAgent, { action: "cancel", batchId: "batch-X", itemId: "item-3" });
  check("owner 取消自有成员 item-3 成功", r.ok === true && r.cancelled === 1 && r.total === 1 && r.targeted === 1 && r.results[0].taskId === o1.taskId && r.results[0].cancelled === true && w.env.kills.includes("job-o1"), JSON.stringify(r));
  check("lead 的 item-2 始终不受影响", w.registry.get(l2.taskId).state === "running" && w.registry.get(l2.taskId).terminal === false && same(w.env.kills, ["job-l1", "job-o1"]), JSON.stringify(w.env.kills));
}

// ── G8：fake service —— 取消结果归类 / steer 文案 / 诊断透传 ────────────────

group("G8 取消结果归类 / steer 文案（fake service 可控原始结果）");
{
  // STALE_DIRECTION
  const f = makeFake({ steer: async (input: any) => ({ ok: false, action: "steer", taskId: input.taskId, controlId: "bgc-stale", code: "STALE_DIRECTION", reason: "方向版本已变化", state: "running", directionVersion: 5 }) });
  f.put(fakeSnap({ taskId: "t-stale", jobId: "job-stale", directionVersion: 5 }));
  const tool = toolFor(f.service);
  const r: any = await call(tool, lead, { action: "steer", taskId: "t-stale", message: "旧方向" });
  check("STALE_DIRECTION：ok:false/code 透传、版本与状态原样", r.ok === false && r.code === "STALE_DIRECTION" && r.action === "steer" && r.taskId === "t-stale" && r.controlId === "bgc-stale" && r.directionVersion === 5 && r.state === "running", JSON.stringify(r));
  check("STALE_DIRECTION 文案：可能已送达子代理、仅结果作废、以最新方向为准", includesAll(r.notice, ["可能已送达子代理", "结果已作废", "以最新方向为准"]) && includesAll(r.reason, ["方向版本已变化"]), JSON.stringify(r));
  check("STALE_DIRECTION 仍带标识与归属", r.jobId === "job-stale" && r.attempt === 1 && r.dispatchId === "disp-1" && r.childSessionId === "child-1" && r.terminal === false && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner");
  const steerCall: any = f.calls.find((c: any) => c.op === "steer");
  check("steer 服务入参 actorSessionId=owner、message 原样、不额外注入参数", steerCall?.input?.taskId === "t-stale" && steerCall?.input?.actorSessionId === "sess-lead" && steerCall?.input?.message === "旧方向" && !("signal" in (steerCall?.input ?? {})), JSON.stringify(steerCall));
}
{
  // TERMINAL steer（fake 也验证 notice）
  const f = makeFake({ steer: async (input: any) => ({ ok: false, action: "steer", taskId: input.taskId, controlId: "bgc-term", code: "TERMINAL", reason: "任务已终态（completed），不回滚已结算结果", state: "completed", directionVersion: 2 }) });
  f.put(fakeSnap({ taskId: "t-term", state: "completed", terminal: true, terminalState: "completed", jobId: "job-term", directionVersion: 2 }));
  const r: any = await call(toolFor(f.service), lead, { action: "steer", taskId: "t-term", message: "迟到消息" });
  check("TERMINAL steer：最终快照 terminal/completed", r.ok === false && r.code === "TERMINAL" && r.state === "completed" && r.terminal === true && r.terminalState === "completed", JSON.stringify(r));
  check("TERMINAL steer 文案：可能已送达子代理、仅结果作废、已终态不回滚", includesAll(r.notice, ["可能已送达子代理", "仅结果作废", "不回滚"]) && includesAll(r.reason, ["终态"]), JSON.stringify(r));
}
{
  // 取消失败仍 active（cf0cf53 形状：ok:false, code:CONFLICT, stillActive:true）
  const f = makeFake({
    cancel: async (input: any, snaps: any) => {
      const s = snaps.get(input.taskId);
      snaps.set(input.taskId, { ...s, state: "interrupting", updatedAt: s.updatedAt + 1 });
      return { ok: false, action: "cancel", taskId: input.taskId, controlId: "bgc-fail", code: "CONFLICT", reason: "取消失败：jobs.kill 抛错；任务可能仍在运行（当前状态 interrupting），可再次 cancel", state: "interrupting", directionVersion: 3, stillActive: true };
    },
  });
  f.put(fakeSnap({ taskId: "t-stuck", jobId: "job-stuck", directionVersion: 3 }));
  const r: any = await call(toolFor(f.service), lead, { action: "cancel", taskId: "t-stuck", reason: "停" });
  check("取消失败(ok:false/stillActive)→ok:false,cancelled:false,code:CONFLICT,stillActive:true", r.ok === false && r.cancelled === false && r.code === "CONFLICT" && r.stillActive === true && r.action === "cancel", JSON.stringify(r));
  check("取消失败如实：state=最新 interrupting、terminal:false、retryable:true、reason 保留", r.state === "interrupting" && r.terminal === false && r.retryable === true && r.reason.includes("取消失败"), JSON.stringify(r));
  check("取消失败 notice：取消未能确认生效、可能仍在运行、cancelled:false、stillActive:true、核实重试", includesAll(r.notice, ["取消未能确认生效", "可能仍在运行", "cancelled:false", "stillActive:true", "action:\"status\"", "重试"]), JSON.stringify(r));
  check("取消失败仍带完整标识与归属", r.taskId === "t-stuck" && r.jobId === "job-stuck" && r.attempt === 1 && r.dispatchId === "disp-1" && r.childSessionId === "child-1" && r.controlId === "bgc-fail" && r.directionVersion === 3 && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner");
  const cancelCall: any = f.calls.find((c: any) => c.op === "cancel");
  check("cancel 服务入参：actorSessionId=owner、reason 透传", cancelCall?.input?.taskId === "t-stuck" && cancelCall?.input?.actorSessionId === "sess-lead" && cancelCall?.input?.reason === "停", JSON.stringify(cancelCall));
}
{
  // 旧版形状：ok:true + cancelFailed:true，但快照仍活跃
  const f = makeFake({ cancel: async (input: any) => ({ ok: true, action: "cancel", taskId: input.taskId, controlId: "bgc-legacy", state: "cancelled", directionVersion: 1, cancelFailed: true }) });
  f.put(fakeSnap({ taskId: "t-legacy", jobId: "job-legacy" }));
  const r: any = await call(toolFor(f.service), lead, { action: "cancel", taskId: "t-legacy" });
  check("旧版 ok:true+cancelFailed:true 且快照仍活跃→不谎报成功：ok:false, cancelled:false, code:CONFLICT, stillActive:true, retryable:true", r.ok === false && r.cancelled === false && r.code === "CONFLICT" && r.stillActive === true && r.retryable === true, JSON.stringify(r));
  check("旧版失败结果不把 raw.state:cancelled 透出成已取消：state 取最新快照 running", r.state === "running" && r.terminal === false, JSON.stringify(r));
  check("旧版失败 notice 如实提示可能仍在运行", includesAll(r.notice, ["取消未能确认生效", "可能仍在运行", "cancelled:false", "stillActive:true"]), JSON.stringify(r));
}
{
  // 受理但尚未确认结算 cancelled
  const f = makeFake({ cancel: async (input: any) => ({ ok: true, action: "cancel", taskId: input.taskId, controlId: "bgc-soft", directionVersion: 1 }) });
  f.put(fakeSnap({ taskId: "t-soft", jobId: "job-soft" }));
  const r: any = await call(toolFor(f.service), lead, { action: "cancel", taskId: "t-soft" });
  check("受理但未确认 cancelled→ok:true(受理), cancelled:false, state 仍 running, terminal:false", r.ok === true && r.cancelled === false && r.code === undefined && r.state === "running" && r.terminal === false && r.controlId === "bgc-soft", JSON.stringify(r));
  check("受理未确认：stillActive:true 且提示尚待 status 核实", r.stillActive === true && includesAll(r.notice, ["取消请求已受理", "尚未确认结算为 cancelled", "action:\"status\"", "核实"]), JSON.stringify(r));
}
{
  // already-finished（cf0cf53 形状：ok:false code:CONFLICT，快照已按实际终态结算）
  const f = makeFake({
    cancel: async (input: any, snaps: any) => {
      const s = snaps.get(input.taskId);
      snaps.set(input.taskId, { ...s, state: "completed", terminal: true, terminalState: "completed", outcome: "completed", terminalAt: 99 });
      return { ok: false, action: "cancel", taskId: input.taskId, controlId: "bgc-fin", code: "CONFLICT", reason: "取消失败：job 已结束（already-finished），已按实际终态 completed 结算，未取消", state: "completed", directionVersion: 1 };
    },
  });
  f.put(fakeSnap({ taskId: "t-fin", jobId: "job-fin" }));
  const r: any = await call(toolFor(f.service), lead, { action: "cancel", taskId: "t-fin" });
  check("already-finished→ok:false,cancelled:false,code:CONFLICT，终态按实际 completed", r.ok === false && r.cancelled === false && r.code === "CONFLICT" && r.state === "completed" && r.terminal === true && r.terminalState === "completed" && r.outcome === "completed", JSON.stringify(r));
  check("already-finished 不标 stillActive/retryable", r.stillActive === undefined && r.retryable === undefined && !("stillActive" in r), JSON.stringify(r));
  check("already-finished notice：已按实际终态 completed 结算、未取消、不回滚", includesAll(r.notice, ["已按实际终态 completed 结算", "未取消（cancelled:false）", "不回滚已结算结果"]), JSON.stringify(r));
}
{
  // 服务抛错 → INVALID_STATE + 原因原样
  const f = makeFake({
    cancel: async () => { throw new Error("cancel boom"); },
    steer: async () => { throw new Error("steer boom"); },
  });
  f.put(fakeSnap({ taskId: "t-boom", jobId: "job-boom" }));
  const tool = toolFor(f.service);
  let r: any = await call(tool, lead, { action: "cancel", taskId: "t-boom" });
  check("服务抛错：cancel→INVALID_STATE 且带原因与标识", r.ok === false && r.code === "INVALID_STATE" && r.action === "cancel" && r.reason.includes("取消指令执行异常") && r.reason.includes("cancel boom") && r.taskId === "t-boom" && r.jobId === "job-boom" && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner", JSON.stringify(r));
  r = await call(tool, lead, { action: "steer", taskId: "t-boom", message: "x" });
  check("服务抛错：steer→INVALID_STATE 且带原因与标识", r.ok === false && r.code === "INVALID_STATE" && r.action === "steer" && r.reason.includes("steer boom") && r.taskId === "t-boom" && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner", JSON.stringify(r));
}
{
  // attempts[] / cancelFailed 诊断透传
  const attempts = [{ attempt: 1, dispatchId: "disp-x", childSessionId: "child-x" }];
  const cancelFailed = { controlId: "bgc-old", message: "kill 失败", at: 123 };
  const f = makeFake();
  f.put(fakeSnap({ taskId: "t-diag", jobId: "job-diag", state: "interrupting", attempt: 2, directionVersion: 4, attempts, cancelFailed }));
  let r: any = await call(toolFor(f.service), lead, { action: "status", taskId: "t-diag" });
  check("status 原样透传 attempts[] 与 cancelFailed 诊断（不丢信息）", r.ok === true && Array.isArray(r.attempts) && r.attempts.length === 1 && r.attempts[0].dispatchId === "disp-x" && r.cancelFailed?.controlId === "bgc-old" && r.cancelFailed?.message === "kill 失败" && r.cancelFailed?.at === 123, JSON.stringify(r));
  const g = makeFake({ steer: async (input: any) => ({ ok: false, action: "steer", taskId: input.taskId, controlId: "bgc-c", code: "STALE_DIRECTION", state: "running", directionVersion: 5 }) });
  g.put(fakeSnap({ taskId: "t-diag2", directionVersion: 5, attempts }));
  r = await call(toolFor(g.service), lead, { action: "steer", taskId: "t-diag2", message: "x" });
  check("steer 结果也透传 attempts[]；旧快照没有 cancelFailed 时不伪造字段", Array.isArray(r.attempts) && r.attempts[0].childSessionId === "child-x" && r.cancelFailed === undefined && !("cancelFailed" in r), JSON.stringify(r));
}
{
  // fake cancelBatch：混合成功 / 取消失败仍 active / 受理未确认
  const f = makeFake({
    cancelBatch: async (_input: any, snaps: any) => {
      const a = snaps.get("t-A");
      snaps.set("t-A", { ...a, state: "cancelled", terminal: true, terminalState: "cancelled" });
      const b = snaps.get("t-B");
      snaps.set("t-B", { ...b, state: "interrupting", updatedAt: b.updatedAt + 1 });
      return [
        { ok: true, action: "cancel", taskId: "t-A", controlId: "bgc-1", state: "cancelled", directionVersion: 1 },
        { ok: false, action: "cancel", taskId: "t-B", controlId: "bgc-2", code: "CONFLICT", reason: "取消失败：kill 抛错；任务可能仍在运行", state: "interrupting", directionVersion: 1, stillActive: true },
        { ok: true, action: "cancel", taskId: "t-C", controlId: "bgc-3", directionVersion: 1 },
      ];
    },
  });
  f.put(fakeSnap({ taskId: "t-A", jobId: "job-A", batchId: "batch-F", itemId: "item-a" }));
  f.put(fakeSnap({ taskId: "t-B", jobId: "job-B", batchId: "batch-F", itemId: "item-b" }));
  f.put(fakeSnap({ taskId: "t-C", jobId: "job-C", batchId: "batch-F", itemId: "item-c" }));
  const r: any = await call(toolFor(f.service), lead, { action: "cancel", batchId: "batch-F" });
  check("批量混合结果：有成员未成功→整批 ok:false，带 batchId/caller/authorizedAs", r.ok === false && r.action === "cancel" && r.batchId === "batch-F" && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner", JSON.stringify(r));
  check("批量汇总计数：total=3,targeted=3,cancelled=1,rejected=1,code=CONFLICT", r.total === 3 && r.targeted === 3 && r.cancelled === 1 && r.rejected === 1 && r.results.length === 3 && r.code === "CONFLICT", JSON.stringify(r));
  check("批量部分失败 reason 给出比例，notice 说明成员独立处理", r.reason.includes("部分命中成员取消未成功（cancelled=1/3）") && includesAll(r.notice, ["1 个命中成员未能确认取消", "成员隔离"]), JSON.stringify(r));
  const [ra, rb, rc]: any[] = r.results;
  check("results[0] 成功成员：ok/cancelled true，终态 cancelled，带标识", ra.taskId === "t-A" && ra.ok === true && ra.cancelled === true && ra.state === "cancelled" && ra.terminal === true && ra.terminalState === "cancelled" && ra.jobId === "job-A" && ra.controlId === "bgc-1" && ra.notice === undefined, JSON.stringify(ra));
  check("results[1] 取消失败成员：ok:false,cancelled:false,stillActive:true,retryable:true,state=interrupting,terminal:false", rb.taskId === "t-B" && rb.ok === false && rb.cancelled === false && rb.stillActive === true && rb.retryable === true && rb.code === "CONFLICT" && rb.state === "interrupting" && rb.terminal === false && rb.controlId === "bgc-2" && includesAll(rb.notice, ["取消未能确认生效", "可能仍在运行", "stillActive:true", "cancelled:false"]), JSON.stringify(rb));
  check("results[2] 受理未确认成员：ok:true,cancelled:false,stillActive:true,state=running,terminal:false,无拒绝码", rc.taskId === "t-C" && rc.ok === true && rc.cancelled === false && rc.stillActive === true && rc.state === "running" && rc.terminal === false && rc.code === undefined && rc.controlId === "bgc-3" && includesAll(rc.notice, ["取消请求已受理", "尚未确认结算为 cancelled"]), JSON.stringify(rc));
  const batchCall: any = f.calls.find((c: any) => c.op === "cancelBatch");
  check("cancelBatch 入参：actorSessionId=owner、batchId 原样、无 itemId", batchCall?.input?.batchId === "batch-F" && batchCall?.input?.actorSessionId === "sess-lead" && batchCall?.input?.itemId === undefined, JSON.stringify(batchCall));
}
{
  // 批量取消：旧版 ok:true+cancelFailed 成员也被如实归类；服务抛错→INVALID_STATE
  const f = makeFake({
    cancelBatch: async () => [{ ok: true, action: "cancel", taskId: "t-old", controlId: "bgc-old", state: "cancelled", directionVersion: 1, cancelFailed: true }],
  });
  f.put(fakeSnap({ taskId: "t-old", jobId: "job-old", batchId: "batch-old", itemId: "item-1" }));
  let r: any = await call(toolFor(f.service), lead, { action: "cancel", batchId: "batch-old" });
  check("批量中旧版 ok:true+cancelFailed 成员→不入 cancelled，成员 ok:false/cancelled:false/code:CONFLICT/stillActive:true/state=running", r.ok === false && r.cancelled === 0 && r.rejected === 1 && r.results[0].ok === false && r.results[0].cancelled === false && r.results[0].code === "CONFLICT" && r.results[0].stillActive === true && r.results[0].state === "running" && includesAll(r.results[0].notice, ["取消未能确认生效", "可能仍在运行"]), JSON.stringify(r));
  const g = makeFake({ cancelBatch: async () => { throw new Error("batch boom"); } });
  g.put(fakeSnap({ taskId: "t-b", jobId: "job-b", batchId: "batch-E", itemId: "item-1" }));
  r = await call(toolFor(g.service), lead, { action: "cancel", batchId: "batch-E" });
  check("批量取消服务抛错→INVALID_STATE 且带 batchId/caller/原因", r.ok === false && r.code === "INVALID_STATE" && r.reason.includes("批量取消执行异常") && r.reason.includes("batch boom") && r.batchId === "batch-E" && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner", JSON.stringify(r));
}

// ── G9：可见性（纯调度允许、读写子代理仍禁） / 说明与参数 / 按需查询 ──────────

group("G9 可见性、工具说明、参数面、按需查询");
{
  check("LEAD_SCHEDULER_TOOL_ALLOW 含 delegate_control", LEAD_SCHEDULER_TOOL_ALLOW.includes("delegate_control"));
  check("ALL_TIERS 五档仍齐全", ALL_TIERS.length === 5 && same([...ALL_TIERS].sort(), ["cordis", "ro", "ro-net", "rw", "rw-shell"]));
  const tiers: any = TIER_TOOLS as any;
  for (const tier of ALL_TIERS as readonly string[]) {
    const deny: any[] = tiers[tier]?.deny ?? [];
    check("tier " + tier + " deny 含 delegate_control", Array.isArray(deny) && deny.includes("delegate_control"), JSON.stringify(deny));
  }
  const ro: any[] = tiers.ro.deny;
  const roNet: any[] = tiers["ro-net"].deny;
  const rw: any[] = tiers.rw.deny;
  const rwShell: any[] = tiers["rw-shell"].deny;
  const cordis: any[] = tiers.cordis.deny;
  for (const name of [SHELL_TOOL, "delegate_batch", "subagent"]) {
    check("窄权限档（ro/ro-net）仍禁 " + name, ro.includes(name) && roNet.includes(name));
  }
  for (const name of ["write", "edit"]) {
    check("窄权限档（ro/ro-net）不再裁 " + name + "（0.31.0 起子代理可写文件落盘）",
      !ro.includes(name) && !roNet.includes(name));
  }
  for (const name of ["delegate_batch", "subagent"]) {
    check("读写档（rw/rw-shell/cordis）仍禁再委派工具 " + name, rw.includes(name) && rwShell.includes(name) && cordis.includes(name));
  }
  check("窄权限档仍禁 shell（写档不受新增 delegate_control deny 影响）", ro.includes(SHELL_TOOL) && roNet.includes(SHELL_TOOL) && !rw.includes("write") && !rw.includes("edit") && !rwShell.includes("write") && !rwShell.includes("edit") && !cordis.includes("write"));
}
{
  const w = world();
  const tool = toolFor(w.registry);
  const desc = String(tool.description ?? "");
  const params: any = tool.parameters ?? {};
  check("工具名 delegate_control", tool.name === "delegate_control");
  check("说明改为按需查看：不再要求每个新用户轮先 list，list/status 供按需调用", !desc.includes("每个新用户轮") && !desc.includes("每收到一条新的用户消息") && includesAll(desc, ["按需查看", "list / status 按需调用", "不要求每轮调用 list"]), desc.slice(0, 400));
  check("说明写明 list/status 与成功控制结果不附整份 gate / 内部 note", includesAll(desc, ["不附 gate", "不附整份 gate / 内部 note"]), desc.slice(0, 600));
  check("说明覆盖七个动作", ["list", "status", "result", "steer", "pause", "resume", "cancel"].every((a) => desc.includes(a)));
  check("说明含 steer STALE_DIRECTION/TERMINAL 语义（可能已送达子代理、仅结果作废）", includesAll(desc, ["STALE_DIRECTION", "TERMINAL", "可能已送达子代理", "仅结果作废"]));
  check("说明含 cancel 如实语义（stillActive、cancelled:false、未取消）", includesAll(desc, ["stillActive", "cancelled:false", "未取消"]));
  check("说明声明 pause/resume 能力门控（不支持返回 CAPABILITY_UNAVAILABLE + 简短原因）", includesAll(desc, ["CAPABILITY_UNAVAILABLE", "pause", "resume", "宿主不支持时返回"]) && !desc.includes("当前 rc.4 宿主一律返回"));
  check("说明写明 pause interrupting 仅申请已登记、paused 才确认已暂停", includesAll(desc, ["interrupting", "暂停申请已登记", "尚未确认暂停", "state:\"paused\" 才确认已暂停"]));
  check("S4：说明写清阶段语义（accepted 已受理不代表生效，最终看 applied / rejected，返回不含 accepted）", includesAll(desc, ["accepted", "不代表最终生效", "applied / rejected", "不含 accepted 字段"]), desc.slice(0, 600));
  check("说明声明 releaseSession 不对外暴露", desc.includes("releaseSession"));
  check("说明声明身份来自宿主上下文、不信任模型自报", desc.includes("actorSessionId") || desc.includes("exec.agent"));
  check("说明含 result 语义：旧任务 completed / 续作 continuationId 互斥定位 / 按需分页 / 不自动查询 / 不接受路径或透底层错误", includesAll(desc, ["result", "state=completed", "按需", "nextOffset", "UTF-8", "不读取结果", "path / locator", "不附底层错误与文件路径", "continuationId 与 taskId / jobId 互斥，混用返回 CONFLICT", "仅实际 owner 可读"]));
  const props: any = params?.properties ?? {};
  const keys = Object.keys(props).sort();
  check("parameters 仅暴露设计内参数（含可选 continuationId / idempotencyKey、裁决与分页；无 path / locator）", same(keys, ["action", "batchId", "continuationId", "handoffId", "idempotencyKey", "includeTerminal", "itemId", "jobId", "limit", "message", "offset", "reason", "taskId", "verdict", "verdictText"]), JSON.stringify(keys));
  check("offset / limit 为 number 且说明默认值与范围", props.offset?.type === "number" && props.limit?.type === "number" && includesAll(props.offset?.description, ["默认 0", "UTF-8"]) && includesAll(props.limit?.description, ["4096", "4..8192"]), JSON.stringify({ offset: props.offset, limit: props.limit }));
  check("parameters required 仅 action", Array.isArray(params?.required) && params.required.length === 1 && params.required[0] === "action", JSON.stringify(params?.required));
  check("parameters 不含 releaseSession / actorSessionId / ownerSessionId", !keys.includes("releaseSession") && !keys.includes("actorSessionId") && !keys.includes("ownerSessionId"));
  const actionDesc = String(props.action?.description ?? "");
  check("action 参数说明列出七个动作且不再要求每轮发现", ["list", "status", "result", "steer", "pause", "resume", "cancel"].every((a) => actionDesc.includes(a)) && actionDesc.includes("按需") && !actionDesc.includes("新用户轮发现"), actionDesc);
  check("action 参数说明含 result 的 completed 与 UTF-8 字节分页", includesAll(actionDesc, ["result", "completed", "UTF-8", "offset/limit"]), actionDesc);
  check("isConcurrencySafe：只读 list/status/result=true", tool.isConcurrencySafe?.({ action: "list" }) === true && tool.isConcurrencySafe?.({ action: "status" }) === true && tool.isConcurrencySafe?.({ action: "result" }) === true);
  check("isConcurrencySafe：写动作 steer/pause/resume/cancel=false", ["steer", "pause", "resume", "cancel"].every((a) => tool.isConcurrencySafe?.({ action: a }) === false));
  check("output 带 render（结构化返回；defineTool 会把 schema 规范化为 {}）", typeof tool.output?.render === "function" && tool.output?.schema !== undefined, JSON.stringify(tool.output?.schema));
  const rendered: any = tool.output.render({ action: "list" }, { ok: true, action: "list", count: 0, tasks: [] });
  check("render 输出 pretty JSON 文本（ok:true 可直接解析）", Array.isArray(rendered) && rendered.length === 1 && rendered[0]?.type === "text" && typeof rendered[0]?.text === "string" && JSON.parse(rendered[0].text).ok === true && JSON.parse(rendered[0].text).action === "list", JSON.stringify(rendered).slice(0, 200));

  // 按需查询：需要定位时 list 给出当前活跃任务，其 taskId 可直接用于 status。
  const t = await spawn(w.registry, "sess-lead", "job-disc");
  const r: any = await call(tool, lead, { action: "list" });
  check("按需查询：list 返回当前活跃任务（taskId/jobId/state），不带 gate", r.ok === true && r.count === 1 && r.tasks[0].taskId === t.taskId && r.tasks[0].jobId === "job-disc" && r.tasks[0].state === "running" && r.gate === undefined, JSON.stringify(r));
  const s: any = await call(tool, lead, { action: "status", taskId: r.tasks[0].taskId });
  check("list 给出的 taskId 可直接用于 status", s.ok === true && s.taskId === t.taskId && s.state === "running" && s.directionVersion === 1);
}

// ── G10：result —— 按需读取已完成任务的最终文本（UTF-8 字节分页 / 授权 / 失败不透底） ──

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** 参考实现：按 UTF-8 字节切片且不切断多字节字符（offset 落在字符边界）。 */
function sliceUtf8(text: string, offset: number, limit: number): any {
  const buf = Buffer.from(text, "utf8");
  const total = buf.length;
  if (offset >= total) return { text: "", offset, nextOffset: offset, total, hasMore: false };
  let end = Math.min(total, offset + limit);
  while (end > offset && end < total && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(offset, end).toString("utf8"), offset, nextOffset: end, total, hasMore: end < total };
}

group("G10 result：按需读取 completed 任务最终文本（分页 / owner 或存活祖先 / 拒绝跨会话与非法参数 / 不泄底层）");
const bigBody = "RESULT ✅ " + "中文结果，带 emoji 🚀。".repeat(200) + " THE-END";
const bigTotal = utf8Bytes(bigBody);
{
  const f = makeFake({
    readResult: async (taskId: string, offset: number, limit: number, snaps: any) => {
      const snap = snaps.get(taskId);
      if (snap === undefined || snap.state !== "completed") return undefined;
      // 故意附带 path / locator 额外字段：工具面必须白名单过滤，不透出。
      return { ...sliceUtf8(bigBody, offset, limit), path: "C:\\secret\\results\\bgt.json", locator: "file:///secret" };
    },
  });
  f.put(fakeSnap({ taskId: "t-res", jobId: "job-res", ownerSessionId: "sess-lead", state: "completed", terminal: true, terminalState: "completed", terminalAt: 2000 }));
  f.put(fakeSnap({ taskId: "t-run", jobId: "job-run", ownerSessionId: "sess-lead", state: "running" }));
  f.put(fakeSnap({ taskId: "t-paused", jobId: "job-paused", ownerSessionId: "sess-lead", state: "paused" }));
  f.put(fakeSnap({ taskId: "t-cancel", jobId: "job-cancel", ownerSessionId: "sess-lead", state: "cancelled", terminal: true, terminalState: "cancelled" }));
  f.put(fakeSnap({ taskId: "t-anc", jobId: "job-anc", ownerSessionId: "sess-owner", state: "completed", terminal: true, terminalState: "completed" }));
  const tool = toolFor(f.service);
  const readCount = (): number => f.calls.filter((c: any) => c.op === "readResult").length;

  // owner：按 taskId 默认分页（正文 > 4096 字节，默认 limit=4096 → 首段 + hasMore）
  let r: any = await call(tool, lead, { action: "result", taskId: "t-res" });
  check("owner 按 taskId 默认 offset=0 / limit=4096：ok:true 返回约定字段", r.ok === true && r.action === "result" && r.taskId === "t-res" && r.jobId === "job-res" && r.ownerSessionId === "sess-lead" && r.state === "completed" && r.terminal === true && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner" && r.offset === 0 && r.total === bigTotal && r.hasMore === true && typeof r.text === "string" && typeof r.nextOffset === "number" && r.nextOffset > 0 && r.nextOffset < bigTotal && utf8Bytes(r.text) <= 4096 && utf8Bytes(r.text) > 4000, JSON.stringify(r).slice(0, 300));
  check("首段按 UTF-8 字节切且不切断多字节字符（nextOffset=已消费字节数，≤limit）", utf8Bytes(r.text) <= 4096 && utf8Bytes(r.text) > 4000 && !r.text.includes("\uFFFD") && bigBody.startsWith(r.text) && r.nextOffset === utf8Bytes(r.text), JSON.stringify({ bytes: utf8Bytes(r.text), next: r.nextOffset, total: bigTotal }));
  const call1: any = f.calls.filter((c: any) => c.op === "readResult")[0];
  check("服务入参 readResult(taskId, offset, limit) 为默认 0 / 4096（数值）", call1?.taskId === "t-res" && call1?.offset === 0 && call1?.limit === 4096, JSON.stringify(call1));
  check("成功结果不透出服务的额外字段（path / locator 等被白名单过滤）且不附 gate", !("path" in r) && !("locator" in r) && r.gate === undefined && !JSON.stringify(r).includes("secret"), JSON.stringify(Object.keys(r)));

  // 续读：传上一段 nextOffset，读完剩余部分；拼接与原文逐字节一致
  const next: any = await call(tool, lead, { action: "result", taskId: "t-res", offset: r.nextOffset, limit: 8192 });
  check("续读（offset=上一段 nextOffset, limit=8192）到末尾：hasMore:false、nextOffset=total、无替换符", next.ok === true && next.offset === r.nextOffset && next.hasMore === false && next.nextOffset === bigTotal && next.total === bigTotal && !next.text.includes("\uFFFD") && r.text + next.text === bigBody, JSON.stringify({ offset: next.offset, nextOffset: next.nextOffset, total: next.total, hasMore: next.hasMore }));
  const call2: any = f.calls.filter((c: any) => c.op === "readResult")[1];
  check("续读时服务收到调用方传入的上一段 nextOffset 与 limit=8192", call2?.offset === r.nextOffset && call2?.limit === 8192 && call2?.taskId === "t-res", JSON.stringify(call2));

  // limit 边界 4 与 8192；by jobId
  let rj: any = await call(tool, lead, { action: "result", jobId: "job-res", offset: 0, limit: 4 });
  check("by jobId 定位同一任务且接受边界 limit=4", rj.ok === true && rj.action === "result" && rj.taskId === "t-res" && rj.jobId === "job-res" && rj.offset === 0 && rj.total === bigTotal && rj.hasMore === true && utf8Bytes(rj.text) <= 4 && utf8Bytes(rj.text) > 0 && bigBody.startsWith(rj.text), JSON.stringify(rj));
  rj = await call(tool, lead, { action: "result", taskId: "t-res", limit: 8192 });
  check("limit=8192 为上限合法：一次读完 hasMore:false、text 全文一致", rj.ok === true && rj.offset === 0 && rj.hasMore === false && rj.text === bigBody && rj.nextOffset === bigTotal, JSON.stringify({ ok: rj.ok, hasMore: rj.hasMore, next: rj.nextOffset }));
  rj = await call(tool, lead, { action: "result", taskId: "t-res", offset: r.nextOffset, limit: 8192 });
  check("按显式 nextOffset 续读尾部结果与默认续读相同", rj.ok === true && rj.offset === r.nextOffset && rj.text === next.text && rj.hasMore === false && rj.nextOffset === bigTotal);

  // offset 在末尾 / 超出末尾：空文本、hasMore:false
  let rEnd: any = await call(tool, lead, { action: "result", taskId: "t-res", offset: bigTotal, limit: 16 });
  check("offset=total：ok:true、text 空、hasMore:false、nextOffset=total", rEnd.ok === true && rEnd.text === "" && rEnd.hasMore === false && rEnd.offset === bigTotal && rEnd.nextOffset === bigTotal && rEnd.total === bigTotal, JSON.stringify(rEnd));
  rEnd = await call(tool, lead, { action: "result", taskId: "t-res", offset: bigTotal + 100, limit: 16 });
  check("offset>total（安全整数）：不报错、空文本、hasMore:false", rEnd.ok === true && rEnd.text === "" && rEnd.hasMore === false && rEnd.total === bigTotal, JSON.stringify(rEnd));

  // 非 completed 一律拒绝、不调用服务读取
  for (const [id, label] of [["t-run", "running"], ["t-paused", "paused"], ["t-cancel", "cancelled（已终态但非 completed）"]] as const) {
    const before = readCount();
    const rr: any = await call(tool, lead, { action: "result", taskId: id });
    check("任务未 completed（" + label + "）→ok:false、INVALID_STATE 且不调用 readResult", rr.ok === false && rr.code === "INVALID_STATE" && rr.action === "result" && rr.taskId === id && rr.callerSessionId === "sess-lead" && rr.authorizedAs === "owner" && typeof rr.reason === "string" && rr.reason.includes("completed") && readCount() === before, JSON.stringify(rr));
  }
  const runByJob: any = await call(tool, lead, { action: "result", jobId: "job-run" });
  check("按 jobId 读未 completed 任务同样 INVALID_STATE（不调用 readResult）", runByJob.ok === false && runByJob.code === "INVALID_STATE" && runByJob.taskId === "t-run" && readCount() === 7, JSON.stringify({ runByJob, reads: readCount(), calls: f.calls.filter((c: any) => c.op === "readResult") }));

  // 授权：真实存活祖先可读；旁系 / 外人不可以
  // 正文总字节数 > 默认 limit=4096：读取全文需显式传合法上限 8192（分页契约见上文默认首段断言）。
  let ra: any = await call(tool, parent, { action: "result", taskId: "t-anc", limit: 8192 });
  check("存活祖先 parent 按 taskId 读取后代任务：authorizedAs=ancestor、callerSessionId=exec.agent、text=全文", ra.ok === true && ra.action === "result" && ra.taskId === "t-anc" && ra.ownerSessionId === "sess-owner" && ra.authorizedAs === "ancestor" && ra.callerSessionId === "sess-parent" && ra.text === bigBody && ra.hasMore === false, JSON.stringify(ra).slice(0, 300));
  ra = await call(tool, grand, { action: "result", jobId: "job-anc", limit: 8192 });
  check("更高层存活祖先 grand 按 jobId 读取：authorizedAs=ancestor", ra.ok === true && ra.taskId === "t-anc" && ra.authorizedAs === "ancestor" && ra.callerSessionId === "sess-grand" && ra.text === bigBody, JSON.stringify(ra).slice(0, 300));
  ra = await call(tool, ownerAgent, { action: "result", taskId: "t-anc", limit: 8192 });
  check("owner 自己读：authorizedAs=owner", ra.ok === true && ra.authorizedAs === "owner" && ra.callerSessionId === "sess-owner" && ra.text === bigBody);
  let countBefore = readCount();
  let rDeny: any = await call(tool, sibling, { action: "result", taskId: "t-anc" });
  check("旁系会话读后代任务→UNAUTHORIZED，不调用 readResult、无 text", rDeny.ok === false && rDeny.code === "UNAUTHORIZED" && rDeny.action === "result" && rDeny.taskId === "t-anc" && readCount() === countBefore && !("text" in rDeny), JSON.stringify(rDeny));
  rDeny = await call(tool, outsider, { action: "result", taskId: "t-res" });
  check("跨会话外人按 taskId 读→UNAUTHORIZED，不调用 readResult", rDeny.ok === false && rDeny.code === "UNAUTHORIZED" && readCount() === countBefore && !("text" in rDeny), JSON.stringify(rDeny));
  rDeny = await call(tool, outsider, { action: "result", jobId: "job-res", offset: 0, limit: 4 });
  check("跨会话外人按 jobId 读→UNAUTHORIZED", rDeny.ok === false && rDeny.code === "UNAUTHORIZED" && readCount() === countBefore);
  // 死祖先 / owner 不存活 / 无 agents 注册表：result 同样 fail-closed
  liveAgents.delete("sess-parent");
  rDeny = await call(tool, parent, { action: "result", taskId: "t-anc" });
  check("祖先实例不存活时 result→UNAUTHORIZED", rDeny.ok === false && rDeny.code === "UNAUTHORIZED" && readCount() === countBefore, JSON.stringify(rDeny));
  liveAgents.set("sess-parent", parent);
  liveAgents.delete("sess-owner");
  rDeny = await call(tool, grand, { action: "result", taskId: "t-anc" });
  check("owner 不存活时祖先 result→UNAUTHORIZED", rDeny.ok === false && rDeny.code === "UNAUTHORIZED" && readCount() === countBefore);
  liveAgents.set("sess-owner", ownerAgent);
  const noAgents: any = toolFor(f.service, {});
  rDeny = await call(noAgents, parent, { action: "result", taskId: "t-anc" });
  check("无 agents 注册表时 result 祖先 fail-closed→UNAUTHORIZED", rDeny.ok === false && rDeny.code === "UNAUTHORIZED" && readCount() === countBefore, JSON.stringify(rDeny));
  const ownerNoAgents: any = await call(noAgents, lead, { action: "result", taskId: "t-res", limit: 8192 });
  check("无 agents 注册表时 owner 仍可读自己的结果", ownerNoAgents.ok === true && ownerNoAgents.text === bigBody && ownerNoAgents.authorizedAs === "owner");

  // 伪造身份（绕过 schema 直接驱动核心）：自报 actorSessionId / ownerSessionId / authorizedAs 均无效
  countBefore = readCount();
  let s: any = await executeDelegateControl(f.service, hostCtx, { action: "result", taskId: "t-res", actorSessionId: "sess-lead", ownerSessionId: "sess-lead", callerSessionId: "sess-lead", authorizedAs: "owner" }, { agent: outsider, signal: undefined });
  check("伪造身份参数：外人 result 仍 UNAUTHORIZED 且不调用 readResult", s.ok === false && s.code === "UNAUTHORIZED" && readCount() === countBefore, JSON.stringify(s));
  s = await executeDelegateControl(f.service, hostCtx, { action: "result", taskId: "t-res", actorSessionId: "sess-outsider", ownerSessionId: "sess-owner", authorizedAs: "ancestor", limit: 8192 }, { agent: lead, signal: undefined });
  check("owner 读结果不采纳自报身份：callerSessionId/authorizedAs 来自 exec.agent", s.ok === true && s.callerSessionId === "sess-lead" && s.authorizedAs === "owner" && s.text === bigBody, JSON.stringify(s).slice(0, 300));
  s = await executeDelegateControl(f.service, hostCtx, { action: "result", taskId: "t-res" }, { agent: undefined });
  check("exec.agent 缺失读 result→UNAUTHORIZED（不接受自报身份）", s.ok === false && s.code === "UNAUTHORIZED" && includesAll(s.reason, ["exec.agent"]), JSON.stringify(s));
  s = await executeDelegateControl(f.service, hostCtx, { action: "result", taskId: "t-res" }, { agent: { id: "", session: {} } });
  check("exec.agent 无 id 读 result→UNAUTHORIZED", s.ok === false && s.code === "UNAUTHORIZED");

  // path / locator / 外部地址类参数一律拒绝，且不调用 readResult
  countBefore = readCount();
  for (const key of ["path", "locator", "filePath", "file", "url", "uri"]) {
    const bad: any = await call(tool, lead, { action: "result", taskId: "t-res", [key]: "C:\\or\\anywhere\\elsewhere.json" });
    check("result 附带 " + key + " 参数→CONFLICT 且不调用 readResult", bad.ok === false && bad.code === "CONFLICT" && bad.action === "result" && bad.taskId === "t-res" && bad.callerSessionId === "sess-lead" && bad.authorizedAs === "owner" && includesAll(bad.reason, ["不接受", key]) && !bad.reason.includes("elsewhere") && readCount() === countBefore && !("text" in bad), JSON.stringify(bad));
  }
  s = await executeDelegateControl(f.service, hostCtx, { action: "result", taskId: "t-res", path: "C:\\secret\\other-task.txt" }, { agent: outsider, signal: undefined });
  check("外人带 path 仍先被授权拒绝（UNAUTHORIZED 优先，不泄露 path 是否有效）", s.ok === false && s.code === "UNAUTHORIZED" && readCount() === countBefore, JSON.stringify(s));
  const fakeLoc: any = await call(tool, lead, { action: "result", locator: "/etc/passwd" });
  check("只给 locator 不给 taskId→CONFLICT（需要 taskId 或 jobId）且不调用 readResult", fakeLoc.ok === false && fakeLoc.code === "CONFLICT" && readCount() === countBefore, JSON.stringify(fakeLoc));

  // 参数校验：offset / limit 必须为安全整数且在界内
  const badLimits: any[] = [0, 3, -1, 8193, 9000, 4.5, 4096.0001, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "4096", null, true, {}];
  for (const limit of badLimits) {
    try {
      const bad: any = await call(tool, lead, { action: "result", taskId: "t-res", limit });
      // 合法 JSON 数值但非安全整数 / 越界：宿主 schema 放行，由执行期校验返回 CONFLICT。
      check("非法 limit=" + String(limit) + "→CONFLICT「安全整数 / 范围」且不调用 readResult", bad.ok === false && bad.code === "CONFLICT" && bad.action === "result" && includesAll(bad.reason, ["limit"]) && readCount() === countBefore && !("text" in bad), JSON.stringify(bad));
    } catch (error: any) {
      // 非数值 / 非有限 JSON 数值（NaN、Infinity、字符串、null、布尔、对象）：宿主 schema 先以 ToolArgsError 拒绝，核心不会被调用。
      check(
        "非法 limit=" + String(limit) + "→宿主 schema 以 ToolArgsError 拒绝（field=limit）且不调用 readResult",
        error?.name === "ToolArgsError" && includesAll(error?.message, ["invalid arguments", "limit"]) && readCount() === countBefore,
        String(error?.stack ?? error),
      );
    }
  }
  const badOffsets: any[] = [-1, -100, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "0", null, true];
  for (const offset of badOffsets) {
    try {
      const bad: any = await call(tool, lead, { action: "result", taskId: "t-res", offset });
      check("非法 offset=" + String(offset) + "→CONFLICT「安全整数 / 范围」且不调用 readResult", bad.ok === false && bad.code === "CONFLICT" && includesAll(bad.reason, ["offset"]) && readCount() === countBefore && !("text" in bad), JSON.stringify(bad));
    } catch (error: any) {
      // 同 limit：非有限 JSON 数值 / 非数值由宿主 schema 先拒绝，必须断言为 ToolArgsError 且不触达 readResult。
      check(
        "非法 offset=" + String(offset) + "→宿主 schema 以 ToolArgsError 拒绝（field=offset）且不调用 readResult",
        error?.name === "ToolArgsError" && includesAll(error?.message, ["invalid arguments", "offset"]) && readCount() === countBefore,
        String(error?.stack ?? error),
      );
    }
  }
  const maxSafe: any = await call(tool, lead, { action: "result", taskId: "t-res", offset: Number.MAX_SAFE_INTEGER });
  check("offset=Number.MAX_SAFE_INTEGER 属安全整数：放行并由服务决定（空片段 hasMore:false）", maxSafe.ok === true && maxSafe.hasMore === false && maxSafe.text === "", JSON.stringify(maxSafe));

  // 定位参数互斥 / 缺失 / 不存在
  let rr: any = await call(tool, lead, { action: "result", taskId: "t-res", batchId: "batch-A" });
  check("result 带 batchId→CONFLICT（只读单个任务）", rr.ok === false && rr.code === "CONFLICT" && includesAll(rr.reason, ["batchId"]) && !("text" in rr), JSON.stringify(rr));
  rr = await call(tool, lead, { action: "result", taskId: "t-res", itemId: "item-1" });
  check("result 带 itemId→CONFLICT", rr.ok === false && rr.code === "CONFLICT" && !("text" in rr));
  rr = await call(tool, lead, { action: "result" });
  check("result 无定位参数→CONFLICT 且给出 taskId/jobId 提示", rr.ok === false && rr.code === "CONFLICT" && includesAll(rr.reason, ["taskId", "jobId"]) && !("text" in rr), JSON.stringify(rr));
  rr = await call(tool, lead, { action: "result", taskId: "bgt-missing" });
  check("result 不存在 taskId→NOT_FOUND 且不含 text", rr.ok === false && rr.code === "NOT_FOUND" && rr.action === "result" && includesAll(rr.reason, ["bgt-missing"]) && !("text" in rr), JSON.stringify(rr));
  rr = await call(tool, lead, { action: "result", jobId: "job-missing" });
  check("result 不存在 jobId→NOT_FOUND", rr.ok === false && rr.code === "NOT_FOUND" && !("text" in rr));

  // list / status 不自动触发结果读取（无自动查询、不附正文）；未知 action 提示含 result
  const beforeAuto = readCount();
  const rList: any = await call(tool, lead, { action: "list", includeTerminal: true });
  const rStatus: any = await call(tool, lead, { action: "status", taskId: "t-res" });
  check("list / status 不调用 readResult，也不附 result 正文", readCount() === beforeAuto && rList.ok === true && !("text" in rList) && rStatus.ok === true && rStatus.state === "completed" && !("text" in rStatus) && !JSON.stringify(rList).includes("THE-END") && !JSON.stringify(rStatus).includes("THE-END"), JSON.stringify(rStatus).slice(0, 200));
  const rBogus: any = await call(tool, lead, { action: "bogus" });
  check("未知 action 的可用动作提示含 result", rBogus.ok === false && rBogus.code === "CONFLICT" && includesAll(rBogus.reason, ["result", "list", "status"]), JSON.stringify(rBogus));
}
{
  // 多字节字符跨 limit 边界（limit=4 / 7）：逐段续读直至 hasMore:false，拼接与原文一致
  const uni = "A中🚀B文C";
  const f = makeFake({ readResult: async (_taskId: string, offset: number, limit: number) => sliceUtf8(uni, offset, limit) });
  f.put(fakeSnap({ taskId: "t-uni", jobId: "job-uni", ownerSessionId: "sess-lead", state: "completed", terminal: true, terminalState: "completed" }));
  const tool = toolFor(f.service);
  for (const limit of [4, 7]) {
    let assembled = "";
    let cursor = 0;
    let segments = 0;
    let ok = true;
    let r: any;
    do {
      r = await call(tool, lead, { action: "result", taskId: "t-uni", offset: cursor, limit });
      if (r.ok !== true || r.offset !== cursor || r.total !== utf8Bytes(uni)) { ok = false; break; }
      if (r.text.includes("\uFFFD")) ok = false;
      if (utf8Bytes(r.text) > limit) ok = false;
      if (r.hasMore && r.nextOffset <= cursor) ok = false; // 防止不前进导致死循环
      assembled += r.text;
      cursor = r.nextOffset;
      segments += 1;
    } while (r.hasMore === true && segments < 50);
    check("UTF-8 多字节边界连续读（limit=" + limit + "）恢复原文、无替换符、不死循环、最后 hasMore:false", ok && r.hasMore === false && assembled === uni && cursor === utf8Bytes(uni) && segments >= 2 && segments < 50, JSON.stringify({ limit, assembled, cursor, segments, hasMore: r?.hasMore }));
  }
  const calls = f.calls.filter((c: any) => c.op === "readResult");
  check("每次续读服务都收到调用方传入的 offset/limit（原样数值）", calls.length > 5 && calls.every((c: any) => typeof c.offset === "number" && c.taskId === "t-uni" && (c.limit === 4 || c.limit === 7)), JSON.stringify(calls.slice(0, 3)));
}
{
  // 无可读结果 / 过期 / 服务抛错 / 服务损坏 / 服务缺失：简明失败，不透出底层错误与文件路径
  const secret = "C:\\Users\\hidden\\dsh\\results\\bgt-1.json";
  const toolOf = (handlers: any) => {
    const f = makeFake(handlers);
    f.put(fakeSnap({ taskId: "t-completed", jobId: "job-completed", ownerSessionId: "sess-lead", state: "completed", terminal: true, terminalState: "completed" }));
    return { f, tool: toolFor(f.service) };
  };
  let { f, tool } = toolOf({ readResult: async () => undefined });
  let r: any = await call(tool, lead, { action: "result", taskId: "t-completed" });
  check("服务返回 undefined（无可读结果 / 已过期）→ok:false、NOT_FOUND、reason 简明、无 text", r.ok === false && r.code === "NOT_FOUND" && r.action === "result" && typeof r.reason === "string" && r.reason.includes("过期") && !("text" in r) && !("hasMore" in r) && !("nextOffset" in r) && !JSON.stringify(r).includes("secret") && !JSON.stringify(r).includes("C:\\"), JSON.stringify(r));
  check("无可读结果仍带身份（授权通过后才读取）：authorizedAs=owner / callerSessionId", r.taskId === "t-completed" && r.jobId === "job-completed" && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner");
  const undefCall: any = f.calls.find((c: any) => c.op === "readResult");
  check("读取入参为 taskId / offset=0 / limit=4096", undefCall?.taskId === "t-completed" && undefCall?.offset === 0 && undefCall?.limit === 4096, JSON.stringify(undefCall));

  ({ f, tool } = toolOf({ readResult: async () => { throw new Error("ENOENT: no such file or directory, open '" + secret + "'"); } }));
  r = await call(tool, lead, { action: "result", taskId: "t-completed" });
  const serialized = JSON.stringify(r);
  check("服务抛错（底层错误含文件路径）→ok:false、INVALID_STATE，绝不透出底层错误文本 / 路径 / ENOENT / stack", r.ok === false && r.code === "INVALID_STATE" && r.action === "result" && typeof r.reason === "string" && !serialized.includes("ENOENT") && !serialized.includes("hidden") && !serialized.includes("bgt-1.json") && !serialized.includes("open '") && !("text" in r) && !("stack" in r), serialized);

  ({ f, tool } = toolOf({ readResult: async () => ({ ok: true, text: 123, path: secret }) }));
  r = await call(tool, lead, { action: "result", taskId: "t-completed" });
  check("服务返回非法切片（text 非 string）→ok:false（NOT_FOUND 简明失败），不透出服务返回的其他字段", r.ok === false && r.code === "NOT_FOUND" && !("text" in r) && !JSON.stringify(r).includes("hidden") && !("path" in r), JSON.stringify(r));

  ({ f, tool } = toolOf({ readResult: async () => ({ text: "半截", offset: -1, nextOffset: 2, total: 4, hasMore: false, path: secret }) }));
  r = await call(tool, lead, { action: "result", taskId: "t-completed" });
  check("服务返回越界切片（offset=-1）→拒绝且不透出 path", r.ok === false && r.code === "NOT_FOUND" && !("text" in r) && !JSON.stringify(r).includes("hidden"), JSON.stringify(r));

  const fNo = makeFake();
  fNo.put(fakeSnap({ taskId: "t-completed", jobId: "job-completed", ownerSessionId: "sess-lead", state: "completed", terminal: true, terminalState: "completed" }));
  const svcNoRead: any = { ...fNo.service };
  delete svcNoRead.readResult;
  r = await call(toolFor(svcNoRead), lead, { action: "result", taskId: "t-completed" });
  check("后台服务未实现 readResult→CAPABILITY_UNAVAILABLE 简明失败（不崩溃、无 text、无 stack）", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE" && r.action === "result" && typeof r.reason === "string" && !("text" in r) && !("stack" in r), JSON.stringify(r));

  // 真实 registry：running→INVALID_STATE；服务启用后，completed 任务按页返回真实原文；
  // 伪造引用 / 绑定不符的引用被丢弃→NOT_FOUND；跨会话优先 UNAUTHORIZED。
  const w = world();
  const realTool = toolFor(w.registry);
  const tReal = await spawn(w.registry, "sess-lead", "job-real");
  const rRun: any = await call(realTool, lead, { action: "result", taskId: tReal.taskId });
  check("真实 registry：未 completed 任务→INVALID_STATE（不读取结果）", rRun.ok === false && rRun.code === "INVALID_STATE" && !("text" in rRun), JSON.stringify(rRun));

  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), "cohub-control-result-"));
  try {
    const raw = "已完成任务的完整原文🚀🧪：\n" + "中文逐字节恢复…👨‍👩‍👧‍👦𠀀é".repeat(180) + "\nEND-原文";
    const rawBytes = Buffer.from(raw, "utf8");
    const locator = path.join(realDir, "完整原文-result.txt");
    let saved: any;
    const spillStore: any = {
      saveText(request: any) {
        const content = String(request?.content ?? "");
        fs.writeFileSync(locator, content, "utf8");
        saved = request;
        return { locator, bytes: Buffer.byteLength(content, "utf8") };
      },
    };
    const budgetCtx: any = {
      get(name: string) {
        return name === "spillStore" ? spillStore : hostCtx.get(name);
      },
      logger: { warn() {} },
    };
    let ref: any;
    const budgeted = await budgetSubagentResult(budgetCtx, { agent: lead }, raw, {
      maxChars: 240,
      scope: "control-test",
      label: "job-real",
      enabled: true,
      toolName: "delegate",
      onFullResult: (value: any) => { ref = value; },
    });
    check("真实原文先落盘并产出私有引用（返回给模型的只是裁剪文本）", saved?.content === raw && ref !== undefined && Object.keys(ref).length === 1 && ref.total === rawBytes.length && budgeted !== raw && budgeted.length < raw.length, JSON.stringify({ hasSaved: saved !== undefined, ref, kept: budgeted.length, raw: raw.length }));
    const settled = await w.registry.settleTask(tReal.taskId, {
      state: "completed",
      outcome: "completed",
      stopReason: "completed",
      fullResult: { taskId: tReal.taskId, attempt: tReal.attempt, dispatchId: tReal.dispatchId, ref },
    });
    check("真实 registry：completed 结算凭 taskId/attempt/dispatchId 绑定接收私有引用", settled === true, JSON.stringify({ settled, attempt: tReal.attempt, dispatchId: tReal.dispatchId }));

    const pages: string[] = [];
    let cursor = 0;
    let guard = 0;
    let page: any;
    let firstPage: any;
    let paginationOkay = true;
    do {
      // 首段不传 offset/limit（验证默认 offset=0 / limit=4096），续读显式传 offset/limit。
      const args: any = cursor === 0 && guard === 0
        ? { action: "result", taskId: tReal.taskId }
        : { action: "result", taskId: tReal.taskId, offset: cursor, limit: 4096 };
      page = await call(realTool, lead, args);
      if (guard === 0) firstPage = page;
      if (page?.ok !== true || page.action !== "result" || page.offset !== cursor || page.total !== rawBytes.length || typeof page.text !== "string" || typeof page.hasMore !== "boolean" || typeof page.nextOffset !== "number" || page.nextOffset <= cursor || page.nextOffset > rawBytes.length || page.nextOffset !== cursor + Buffer.byteLength(page.text, "utf8")) {
        paginationOkay = false;
        break;
      }
      if (Object.keys(page).some((key) => ["path", "locator", "file", "filePath", "url", "stack"].includes(key)) || JSON.stringify(page).includes(locator)) {
        paginationOkay = false;
        break;
      }
      pages.push(page.text);
      cursor = page.nextOffset;
      guard += 1;
    } while (page.hasMore === true && guard < 100);
    check("真实 registry 服务：默认分段返回原文前缀（逐字节一致），带身份且不带路径/locator/stack", firstPage?.ok === true && firstPage.action === "result" && firstPage.taskId === tReal.taskId && firstPage.jobId === "job-real" && firstPage.callerSessionId === "sess-lead" && firstPage.authorizedAs === "owner" && firstPage.offset === 0 && firstPage.total === rawBytes.length && firstPage.hasMore === true && Buffer.from(firstPage.text, "utf8").equals(rawBytes.subarray(0, Buffer.byteLength(firstPage.text, "utf8"))) && !("path" in firstPage) && !("locator" in firstPage) && !("stack" in firstPage), JSON.stringify({ firstPage: firstPage === undefined ? undefined : Object.keys(firstPage), nextOffset: firstPage?.nextOffset, hasMore: firstPage?.hasMore }));
    const joined = pages.join("");
    check("真实 registry 服务：按 offset/limit 多页读取，中文与 emoji 逐字节拼回原文且最终 hasMore:false", paginationOkay && guard >= 3 && guard < 100 && page?.hasMore === false && cursor === rawBytes.length && joined === raw && Buffer.from(joined, "utf8").equals(rawBytes) && !joined.includes("\uFFFD"), JSON.stringify({ paginationOkay, pages: guard, cursor, total: rawBytes.length, hasMore: page?.hasMore }));

    const firstTiny: any = await call(realTool, lead, { action: "result", taskId: tReal.taskId, offset: 0, limit: 4 });
    check("真实 registry 服务：limit=4 返回完整首字符且回传 offset/nextOffset/total/hasMore/authorizedAs", firstTiny.ok === true && firstTiny.action === "result" && firstTiny.taskId === tReal.taskId && firstTiny.callerSessionId === "sess-lead" && firstTiny.authorizedAs === "owner" && firstTiny.offset === 0 && firstTiny.nextOffset === Buffer.byteLength(firstTiny.text, "utf8") && firstTiny.nextOffset <= 4 && raw.startsWith(firstTiny.text) && firstTiny.total === rawBytes.length && firstTiny.hasMore === true, JSON.stringify(firstTiny));

    const rForeign: any = await call(realTool, outsider, { action: "result", taskId: tReal.taskId });
    check("真实 registry：跨会话优先 UNAUTHORIZED（不暴露结果内容）", rForeign.ok === false && rForeign.code === "UNAUTHORIZED" && !("text" in rForeign), JSON.stringify(rForeign));

    // 伪造引用：结算保留终态并丢弃引用；已 completed 但无可读结果 → NOT_FOUND（无 text / 路径）。
    const tForged = await spawn(w.registry, "sess-lead", "job-forged");
    const forgedRef = { total: ref.total };
    const forgedSettled = await w.registry.settleTask(tForged.taskId, {
      state: "completed",
      outcome: "completed",
      stopReason: "completed",
      fullResult: { taskId: tForged.taskId, attempt: tForged.attempt, dispatchId: tForged.dispatchId, ref: forgedRef },
    });
    const forgedSlice = await w.registry.readResult(tForged.taskId, 0, 64);
    const rForged: any = await call(realTool, lead, { action: "result", taskId: tForged.taskId });
    check("真实 registry：伪造引用不入库→终态仍 completed，readResult 返回 undefined、工具为 NOT_FOUND 且无 text/路径", forgedSettled === true && forgedSlice === undefined && rForged.ok === false && rForged.code === "NOT_FOUND" && !("text" in rForged) && !("stack" in rForged) && !JSON.stringify(rForged).includes(locator), JSON.stringify({ forgedSettled, forgedSlice, rForged }));

    // 绑定不一致（dispatchId 不符）时私有引用同样不被接受。
    const tWrong = await spawn(w.registry, "sess-lead", "job-wrong");
    await w.registry.settleTask(tWrong.taskId, {
      state: "completed",
      outcome: "completed",
      stopReason: "completed",
      fullResult: { taskId: tWrong.taskId, attempt: tWrong.attempt, dispatchId: "disp-other", ref },
    });
    const wrongSlice = await w.registry.readResult(tWrong.taskId, 0, 64);
    const rWrong: any = await call(realTool, lead, { action: "result", taskId: tWrong.taskId });
    check("真实 registry：dispatchId 与当前绑定不符的引用被丢弃→readResult 返回 undefined、工具为 NOT_FOUND，不泄露原文", wrongSlice === undefined && rWrong.ok === false && rWrong.code === "NOT_FOUND" && !("text" in rWrong) && !JSON.stringify(rWrong).includes("已完成任务的完整原文"), JSON.stringify({ wrongSlice, rWrong }));
  } finally {
    fs.rmSync(realDir, { recursive: true, force: true });
  }
}

// ── G11：带裁决的 steer（可选参数 handoffId / verdict / verdictText） ─────────

group("G11 带裁决的 steer：可选参数透传 / 整组校验 / status 只读投影 / 普通 steer 不变");
{
  const VERDICT_KEYS = ["handoffId", "verdict", "verdictText"];
  // HandoffRecord 的裁决新字段只在包内：background/* 事件不得出现这些键。
  const HANDOFF_EVENT_FORBIDDEN = ["handoffId", "handoffWait", "handoffStage", "verdict", "verdictText", "verdictStatus", "partialSummary", "partialSummaryBytes", "expiresAt"];

  /** 真实 hub + 真实任务表：用可控端口让 handoff 记录走到 suspended。 */
  function handoffWorld(opts: any = {}): any {
    const events: any[] = [];
    const closes: any[] = [];
    const hub: any = createBackgroundHandoffHub({
      now,
      sendInstruction: () => "m-1",
      readSession: async () => ({ events: [] }),
      suspend: async () => undefined,
      close: async (input: any) => {
        closes.push(input);
        if (opts.closeFails === true) throw new Error("stop 未确认");
      },
    });
    const env: any = makeNativeCtx();
    const innerGet = env.ctx.get;
    env.ctx.get = (name: string): any => (name === COHUB_BACKGROUND_HANDOFF_SERVICE ? hub : innerGet(name));
    const registry: any = createBackgroundTaskRegistry({ ctx: env.ctx, now, publish: (event: any) => events.push(event) } as any);
    return { env, hub, registry, events, closes };
  }

  /** 建一条 running 任务，并在 hub 与任务表两侧都登记「已挂起、等待裁决」。 */
  async function suspendedTask(w: any, jobId: string, runId: string): Promise<any> {
    const snap = await spawn(w.registry, "sess-lead", jobId);
    const req: any = await w.hub.requestHandoff({
      taskId: snap.taskId,
      ownerSessionId: "sess-lead",
      childSessionId: snap.childSessionId,
      runId,
      reason: "timeout",
      readScene: false,
    });
    const handoffId: string = req.ok === true ? req.handoffId : "";
    const sus: any = handoffId.length > 0 ? await w.hub.suspendHandoff(handoffId) : { ok: false };
    const expiresAt = now() + 600_000;
    const regSus: any = handoffId.length > 0
      ? await w.registry.suspendForHandoff({ taskId: snap.taskId, actorSessionId: "sess-lead", handoffId, runId, expiresAt, partialSummary: "现场摘要正文-仅授权 status 可读" })
      : { ok: false };
    return { snap, handoffId, expiresAt, hubOk: req.ok === true && sus.ok === true, regOk: regSus.ok === true, regSus };
  }

  // ── 四种裁决各一条（真实 hub + 真实任务表，端到端） ─────────────────────────
  const CASES: any[] = [
    { verdict: "continue", args: {}, expectStage: "resuming" },
    { verdict: "redirect", args: { verdictText: "改为只修 X 子命令，验收条件为 Y 通过" }, expectStage: "resuming" },
    { verdict: "guide", args: { verdictText: "先复现失败用例，保留原验收条件" }, expectStage: "resuming" },
    { verdict: "stop", args: {}, expectStage: "closed" },
  ];
  for (const tc of CASES) {
    const w = handoffWorld();
    const t = await suspendedTask(w, "job-" + tc.verdict, "run-" + tc.verdict);
    check("G11 前置：" + tc.verdict + " 场景任务 / hub / 任务表都已挂起", t.hubOk === true && t.regOk === true && w.registry.get(t.snap.taskId).state === "running" && w.hub.getRecord(t.handoffId).phase === "suspended", JSON.stringify({ hubOk: t.hubOk, regOk: t.regOk, regSus: t.regSus, rec: w.hub.getRecord(t.handoffId)?.phase }));
    const tool = toolFor(w.registry);
    const r: any = await call(tool, lead, { action: "steer", taskId: t.snap.taskId, handoffId: t.handoffId, verdict: tc.verdict, ...tc.args });
    const wait: any = w.registry.getHandoffWait(t.snap.taskId);
    const rec: any = w.hub.getRecord(t.handoffId);
    check("G11 " + tc.verdict + "：裁决回执 ok:true / action=steer / handoffId / verdict / verdictStatus=claimed", r.ok === true && r.action === "steer" && r.handoffId === t.handoffId && r.verdict === tc.verdict && r.verdictStatus === "claimed", JSON.stringify(r));
    check("G11 " + tc.verdict + "：handoffStage=" + tc.expectStage + "，任务表 wait.stage 与 hub record 的 verdict 同步（stop 时 phase=closed）", r.handoffStage === tc.expectStage && wait.stage === tc.expectStage && rec.verdict === tc.verdict && (tc.expectStage === "closed" ? rec.phase === "closed" : true), JSON.stringify({ stage: r.handoffStage, waitStage: wait.stage, recPhase: rec.phase, recVerdict: rec.verdict }));
    check("G11 " + tc.verdict + "：verdictText 与请求一致（未带则无该字段、无截断标注）", tc.args.verdictText === undefined ? !("verdictText" in r) && !("verdictTextTruncated" in r) : r.verdictText === tc.args.verdictText && !("verdictTextTruncated" in r), JSON.stringify(r));
    const leaked = w.events.filter((e: any) => HANDOFF_EVENT_FORBIDDEN.some((k) => k in e) || VERDICT_KEYS.some((k) => k in e));
    const appliedStages = w.events.filter((e: any) => e.type === "background/control" && e.controlId === r.controlId).map((e: any) => e.stage);
    check("G11 " + tc.verdict + "：background/* 事件不含 handoff/verdict 字段，控制事件仍为 accepted→applied", w.events.length > 0 && leaked.length === 0 && same(appliedStages, ["accepted", "applied"]), JSON.stringify({ leaked, appliedStages }));
  }

  // ── stop 未确认：ok:false / CONFLICT / handoffStage=closing，不冒充已停 ─────
  {
    const w = handoffWorld({ closeFails: true });
    const t = await suspendedTask(w, "job-stop-unconf", "run-stop-unconf");
    const tool = toolFor(w.registry);
    const r: any = await call(tool, lead, { action: "steer", taskId: t.snap.taskId, handoffId: t.handoffId, verdict: "stop" });
    const wait: any = w.registry.getHandoffWait(t.snap.taskId);
    check("G11 stop 未确认：ok:false / code=CONFLICT / verdict=stop / handoffStage=closing，任务表 wait.stage=closing，理由声明不冒充已停", r.ok === false && r.code === "CONFLICT" && r.action === "steer" && r.verdict === "stop" && r.handoffStage === "closing" && wait.stage === "closing" && includesAll(r.reason, ["停止未确认", "不冒充已停"]), JSON.stringify(r));
    check("G11 stop 未确认：裁决回执不补普通 steer 的「消息可能已送达 / 仅结果作废」notice", r.notice === undefined && !("notice" in r), JSON.stringify(r));
    // 同内容重试：hub 幂等 close 再次尝试；close 仍失败 → 仍 closing（replayed）。
    const r2: any = await call(tool, lead, { action: "steer", taskId: t.snap.taskId, handoffId: t.handoffId, verdict: "stop" });
    check("G11 stop 同内容重试：verdictStatus=replayed，仍未确认 → 仍 ok:false / closing", r2.ok === false && r2.code === "CONFLICT" && r2.verdictStatus === "replayed" && r2.handoffStage === "closing" && w.closes.length === 2, JSON.stringify({ r2, closes: w.closes.length }));
  }

  // ── status 只读投影（授权后可读已有摘要和 park 元信息，不附 verdictText、不发事件） ──
  {
    const w = handoffWorld();
    const t = await suspendedTask(w, "job-status", "run-status");
    const tool = toolFor(w.registry);
    const eventsBefore = w.events.length;
    const s: any = await call(tool, lead, { action: "status", taskId: t.snap.taskId, actorSessionId: "sess-outsider", ownerSessionId: "sess-outsider" });
    check("G11 status 投影（挂起中）：只读 handoff 含 handoffId / stage=suspended / expiresAt / partialSummaryBytes，且不发事件", s.ok === true && s.action === "status" && s.handoff !== undefined && s.handoff.handoffId === t.handoffId && s.handoff.stage === "suspended" && s.handoff.expiresAt === t.expiresAt && typeof s.handoff.partialSummaryBytes === "number" && s.handoff.partialSummaryBytes > 0 && w.events.length === eventsBefore, JSON.stringify(s));
    check("G11 status 授权投影包含已有摘要正文及精确 UTF-8 字节数，仍无 verdictText / 顶层 text / 未裁决 verdict", s.handoff.partialSummary === "现场摘要正文-仅授权 status 可读" && s.handoff.partialSummaryBytes === Buffer.byteLength(s.handoff.partialSummary, "utf8") && !("verdictText" in s.handoff) && !("text" in s) && !("verdict" in s.handoff), JSON.stringify(s));
    check("G11 status 投影身份仍只取 exec 上下文（模型自报的 actorSessionId / ownerSessionId 被忽略）", s.callerSessionId === "sess-lead" && s.authorizedAs === "owner" && s.ownerSessionId === "sess-lead", JSON.stringify(s));
    const denied: any = await executeDelegateControl(w.registry, hostCtx, { action: "status", taskId: t.snap.taskId, actorSessionId: "sess-lead", ownerSessionId: "sess-lead" }, { agent: outsider, signal: undefined });
    check("G11 status 越权自报 owner 仍 UNAUTHORIZED，不返回 handoff / reusable / 摘要正文且不发事件", denied.ok === false && denied.code === "UNAUTHORIZED" && !("handoff" in denied) && !("reusable" in denied) && !("partialSummary" in denied) && !JSON.stringify(denied).includes("现场摘要正文") && w.events.length === eventsBefore, JSON.stringify(denied));
    const steer: any = await call(tool, lead, { action: "steer", taskId: t.snap.taskId, handoffId: t.handoffId, verdict: "redirect", verdictText: "新目标与验收：仅修 A；跑通 B 用例" });
    const s2: any = await call(tool, lead, { action: "status", taskId: t.snap.taskId });
    check("G11 status 投影（裁决后）：stage=resuming / verdict=redirect / controlId 与回执一致，仍不附 verdictText 正文", steer.ok === true && s2.ok === true && s2.handoff !== undefined && s2.handoff.stage === "resuming" && s2.handoff.verdict === "redirect" && s2.handoff.controlId === steer.controlId && !("verdictText" in s2.handoff) && !JSON.stringify(s2).includes("新目标与验收"), JSON.stringify(s2));
    const plain = await spawn(w.registry, "sess-lead", "job-plain");
    const s3: any = await call(tool, lead, { action: "status", taskId: plain.taskId });
    check("G11 status 无挂起交接时不附 handoff 字段（旧形状不变）", s3.ok === true && !("handoff" in s3), JSON.stringify(s3));

    const parked = await suspendedTask(w, "job-status-park", "run-status-park");
    let releases = 0;
    registerSuspendedRunRelease(parked.handoffId, () => { releases += 1; });
    const stopped: any = await call(tool, lead, { action: "steer", taskId: parked.snap.taskId, handoffId: parked.handoffId, verdict: "stop" });
    const parkEventsBefore = w.events.length;
    const ps: any = await call(tool, lead, { action: "status", taskId: parked.snap.taskId });
    const ps2: any = await call(tool, lead, { action: "status", taskId: parked.snap.taskId });
    const parkRecord = w.hub.getRecord(parked.handoffId);
    check("G11 stop 确认后 status 保留 closed 与摘要，并投影真实可复用 park 元信息；查询不释放、不续期、不发事件", stopped.ok === true && stopped.handoffStage === "closed" && parkRecord.phase === "closed" && parkRecord.stopConfirmed === true && ps.ok === true && ps.handoff?.stage === "closed" && ps.handoff.partialSummary === s.handoff.partialSummary && ps.reusable?.available === true && ps.reusable.childSessionId === parked.snap.childSessionId && ps.reusable.handoffId === parked.handoffId && typeof ps.reusable.parkedAt === "number" && ps.reusable.expiresAt === ps.reusable.parkedAt + 600_000 && same(ps2.reusable, ps.reusable) && releases === 0 && w.events.length === parkEventsBefore, JSON.stringify({ stopped, ps, ps2, releases }));
    const deniedPark: any = await executeDelegateControl(w.registry, hostCtx, { action: "status", taskId: parked.snap.taskId, actorSessionId: "sess-lead", ownerSessionId: "sess-lead" }, { agent: outsider, signal: undefined });
    check("G11 parked status 越权仍 UNAUTHORIZED，不泄露 handoff / reusable / 摘要 / park 时间且不发事件", deniedPark.ok === false && deniedPark.code === "UNAUTHORIZED" && ["handoff", "reusable", "partialSummary", "parkedAt", "expiresAt"].every((key) => !(key in deniedPark)) && !JSON.stringify(deniedPark).includes("现场摘要正文") && releases === 0 && w.events.length === parkEventsBefore, JSON.stringify(deniedPark));
    await w.registry.dispose();
    check("G11 status 查询未消费 park：清理 registry 才释放挂起句柄且恰一次", releases === 1, String(releases));
  }

  // ── 三字段整组校验：只传其一 / 非法 verdict / guide·redirect 缺 verdictText / 非 steer 携带 ──
  {
    const fake = makeFake();
    fake.put(fakeSnap({ taskId: "bgt-v" }));
    const tool = toolFor(fake);
    const steerCalls = (): any[] => fake.calls.filter((c: any) => c.op === "steer");
    const parseRejects: [string, any, string[]][] = [
      ["只传 verdict 被拒（缺 handoffId）", { action: "steer", taskId: "bgt-v", verdict: "continue" }, ["handoffId", "verdict"]],
      ["只传 verdictText 被拒（缺 handoffId 与 verdict）", { action: "steer", taskId: "bgt-v", verdictText: "指导语" }, ["handoffId", "verdict"]],
      ["只传 handoffId 被拒（缺 verdict）", { action: "steer", taskId: "bgt-v", handoffId: "h-1" }, ["verdict"]],
      ["handoffId + verdictText 缺 verdict 被拒", { action: "steer", taskId: "bgt-v", handoffId: "h-1", verdictText: "指导语" }, ["verdict"]],
      ["verdict + verdictText 缺 handoffId 被拒", { action: "steer", taskId: "bgt-v", verdict: "guide", verdictText: "指导语" }, ["handoffId"]],
      ["空 handoffId 被拒", { action: "steer", taskId: "bgt-v", handoffId: "   ", verdict: "continue" }, ["handoffId"]],
    ];
    for (const [name, args, needles] of parseRejects) {
      const before = steerCalls().length;
      const r: any = await call(tool, lead, args);
      check("G11 " + name + "：ok:false / action=steer / code=CONFLICT，理由清晰（含 " + needles.join(" / ") + "），不调用 service.steer", r.ok === false && r.action === "steer" && r.code === "CONFLICT" && needles.every((n) => String(r.reason).includes(n)) && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner" && steerCalls().length === before, JSON.stringify(r));
    }
    // 非法 verdict 值：宿主 schema（enum 四值）先拒（ToolArgsError INVALID_ARGS）；绕过 schema 直调工具核心时由 normalize 拒为 CONFLICT。
    let schemaRejectedPause: any;
    try { await call(tool, lead, { action: "steer", taskId: "bgt-v", handoffId: "h-1", verdict: "pause" }); } catch (error) { schemaRejectedPause = error; }
    check("G11 非法 verdict 值（pause）经工具入口被宿主 schema 拒绝：ToolArgsError / code=INVALID_ARGS，理由列出四个合法值，不调用 service.steer", schemaRejectedPause?.code === "INVALID_ARGS" && String(schemaRejectedPause?.message).includes("must be one of") && includesAll(schemaRejectedPause?.message, ["continue", "redirect", "guide", "stop"]) && steerCalls().length === 0, String(schemaRejectedPause?.message));
    let schemaRejectedUpper: any;
    try { await call(tool, lead, { action: "steer", taskId: "bgt-v", handoffId: "h-1", verdict: "CONTINUE" }); } catch (error) { schemaRejectedUpper = error; }
    check("G11 非法 verdict 值（大小写不符 CONTINUE）同样被宿主 schema 拒绝：ToolArgsError / INVALID_ARGS，不调用 service.steer", schemaRejectedUpper?.code === "INVALID_ARGS" && steerCalls().length === 0, String(schemaRejectedUpper?.message));
    const invalidVerdict: any = await executeDelegateControl(fake.service, hostCtx, { action: "steer", taskId: "bgt-v", handoffId: "h-1", verdict: "pause" }, { agent: lead, signal: undefined });
    check("G11 非法 verdict 值（pause）绕过 schema 直调工具核心：工具层 normalize 拒绝为 CONFLICT（理由列出四个合法值），不调用 service.steer", invalidVerdict.ok === false && invalidVerdict.action === "steer" && invalidVerdict.code === "CONFLICT" && includesAll(invalidVerdict.reason, ["verdict 必须是 continue / redirect / guide / stop 之一"]) && steerCalls().length === 0, JSON.stringify(invalidVerdict));
    const upperVerdict: any = await executeDelegateControl(fake.service, hostCtx, { action: "steer", taskId: "bgt-v", handoffId: "h-1", verdict: "CONTINUE" }, { agent: lead, signal: undefined });
    check("G11 非法 verdict 值（CONTINUE）绕过 schema 直调工具核心：CONFLICT，不调用 service.steer", upperVerdict.ok === false && upperVerdict.code === "CONFLICT" && upperVerdict.reason.includes("continue / redirect / guide / stop") && steerCalls().length === 0, JSON.stringify(upperVerdict));
    for (const kind of ["guide", "redirect"]) {
      const r: any = await call(tool, lead, { action: "steer", taskId: "bgt-v", handoffId: "h-1", verdict: kind });
      check("G11 " + kind + " 缺 verdictText 被拒：CONFLICT，理由说明必须提供非空 verdictText，不调用 service.steer", r.ok === false && r.code === "CONFLICT" && r.reason.includes(kind + " 裁决必须提供非空 verdictText") && steerCalls().length === 0, JSON.stringify(r));
      const blank: any = await call(tool, lead, { action: "steer", taskId: "bgt-v", handoffId: "h-1", verdict: kind, verdictText: "   " });
      check("G11 " + kind + " 的空白 verdictText 同样被拒（CONFLICT，不调用 service.steer）", blank.ok === false && blank.code === "CONFLICT" && blank.reason.includes(kind + " 裁决必须提供非空 verdictText") && steerCalls().length === 0, JSON.stringify(blank));
    }
    const withText: any = await call(tool, lead, { action: "steer", taskId: "bgt-v", handoffId: "h-1", verdict: "continue", verdictText: "不要文本" });
    check("G11 continue 带非空 verdictText 被拒：CONFLICT，理由说明 continue 裁决不接受 verdictText / 请省略，不调用 service.steer", withText.ok === false && withText.code === "CONFLICT" && withText.reason.includes("continue 裁决不接受 verdictText") && steerCalls().length === 0, JSON.stringify(withText));
    const stopText: any = await call(tool, lead, { action: "steer", taskId: "bgt-v", handoffId: "h-1", verdict: "stop", verdictText: "别停" });
    check("G11 stop 带非空 verdictText 被拒：CONFLICT，不调用 service.steer", stopText.ok === false && stopText.code === "CONFLICT" && stopText.reason.includes("stop 裁决不接受 verdictText") && steerCalls().length === 0, JSON.stringify(stopText));
    const nonSteer: any = await call(tool, lead, { action: "list", verdict: "continue" });
    check("G11 非 steer 动作携带裁决参数被拒：CONFLICT（不静默忽略），不调用 service.steer", nonSteer.ok === false && nonSteer.code === "CONFLICT" && String(nonSteer.reason).includes("只用于带裁决的 steer") && steerCalls().length === 0, JSON.stringify(nonSteer));

    // actorSessionId 只取 exec 上下文，不接受模型自报参数（裁决路径同样如此；绕过 schema 直调以注入伪造字段）。
    const forgedOutsider: any = await executeDelegateControl(fake.service, hostCtx, { action: "steer", taskId: "bgt-v", handoffId: "h-1", verdict: "continue", actorSessionId: "sess-lead", ownerSessionId: "sess-lead" }, { agent: outsider, signal: undefined });
    check("G11 裁决路径：outsider 自报 actorSessionId=owner 仍被拒（UNAUTHORIZED，不调用 service.steer）", forgedOutsider.ok === false && forgedOutsider.code === "UNAUTHORIZED" && steerCalls().length === 0, JSON.stringify(forgedOutsider));
    const okForge: any = await executeDelegateControl(fake.service, hostCtx, { action: "steer", taskId: "bgt-v", handoffId: "h-1", verdict: "continue", actorSessionId: "sess-outsider", ownerSessionId: "sess-outsider" }, { agent: lead, signal: undefined });
    const call1: any = steerCalls()[0];
    check("G11 裁决路径：service.steer 的 actorSessionId 取 exec 上下文（sess-lead），忽略模型自报的 actorSessionId / ownerSessionId；三字段显式透传", okForge.ok === true && call1 !== undefined && call1.input.actorSessionId === "sess-lead" && call1.input.taskId === "bgt-v" && call1.input.handoffId === "h-1" && call1.input.verdict === "continue" && !("verdictText" in call1.input) && !("signal" in call1.input), JSON.stringify(call1));
  }

  // ── verdictText 超 2000 字符：截断（末尾 …）并在回执标注 verdictTextTruncated:true ──
  {
    const fake = makeFake({
      steer: async (input: any) => ({
        ok: true, action: "steer", taskId: input.taskId, controlId: "bgc-verdict", state: "running", directionVersion: 1,
        handoffId: input.handoffId, verdict: input.verdict, verdictStatus: "claimed", handoffStage: "resuming",
        ...(input.verdictText === undefined ? {} : { verdictText: input.verdictText }),
      }),
    });
    fake.put(fakeSnap({ taskId: "bgt-long" }));
    const tool = toolFor(fake);
    const longText = "长".repeat(2300);
    const truncated: any = await call(tool, lead, { action: "steer", taskId: "bgt-long", handoffId: "h-long", verdict: "guide", verdictText: longText });
    const tc: any = fake.calls.filter((c: any) => c.op === "steer").pop();
    check("G11 verdictText 超 2000 字符：截断到 2000 字符（末尾 … 标注）再透传，回执 verdictText 与之一致并标注 verdictTextTruncated:true", truncated.ok === true && tc !== undefined && tc.input.verdictText.length === 2000 && tc.input.verdictText === "长".repeat(1999) + "…" && truncated.verdictTextTruncated === true && truncated.verdictText === tc.input.verdictText, JSON.stringify({ sent: tc?.input?.verdictText?.length, flag: truncated.verdictTextTruncated, verdictTextLength: truncated.verdictText?.length }));
    const exact: any = await call(tool, lead, { action: "steer", taskId: "bgt-long", handoffId: "h-long", verdict: "redirect", verdictText: "短".repeat(2000) });
    const ec: any = fake.calls.filter((c: any) => c.op === "steer").pop();
    check("G11 verdictText 恰 2000 字符不截断、不标注；redirect 的 verdictText 原样透传", exact.ok === true && ec !== undefined && ec.input.verdictText === "短".repeat(2000) && ec.input.verdict === "redirect" && !("verdictTextTruncated" in exact), JSON.stringify({ length: ec?.input?.verdictText?.length, flag: exact.verdictTextTruncated }));
  }

  // ── 独立用例：普通 steer（无三字段）行为与旧版完全一致 ────────────────────────
  {
    const fake = makeFake();
    fake.put(fakeSnap({}));
    const tool = toolFor(fake);
    const r: any = await call(tool, lead, { action: "steer", taskId: "bgt-1", message: "继续按原目标推进" });
    const steerCalls = fake.calls.filter((c: any) => c.op === "steer");
    const inputKeys = steerCalls[0] === undefined ? [] : Object.keys(steerCalls[0].input).sort();
    const replyKeys = Object.keys(r).sort();
    check("G11 普通 steer（无三字段）独立用例：service.steer 入参仍只有 taskId / actorSessionId / message（无 handoffId / verdict / verdictText / signal）", steerCalls.length === 1 && same(inputKeys, ["actorSessionId", "message", "taskId"]) && steerCalls[0].input.actorSessionId === "sess-lead" && steerCalls[0].input.taskId === "bgt-1" && steerCalls[0].input.message === "继续按原目标推进", JSON.stringify(inputKeys));
    const OLD_REPLY_KEYS = ["action", "attempt", "authorizedAs", "callerSessionId", "childSessionId", "controlId", "createdAt", "directionVersion", "dispatchId", "jobId", "ok", "origin", "ownerSessionId", "parentSessionId", "skill", "state", "taskId", "terminal", "title", "updatedAt"];
    check("G11 普通 steer（无三字段）独立用例：回执字段集合与旧版逐字节一致（无 verdict / verdictStatus / handoffStage / verdictTextTruncated 等新字段）", same(replyKeys, OLD_REPLY_KEYS) && r.ok === true && r.action === "steer" && r.controlId === "bgc-steer" && r.directionVersion === 2 && r.state === "running" && r.notice === undefined && !("handoff" in r), JSON.stringify({ replyKeys, r }));
    const s: any = await call(tool, lead, { action: "status", taskId: "bgt-1" });
    check("G11 普通任务 status 无 handoff 投影字段（fake 未提供 getHandoffWait 时形状与旧版一致）", s.ok === true && !("handoff" in s), JSON.stringify(s));
  }

  // ── isConcurrencySafe / DESCRIPTION / parameters ───────────────────────────────
  {
    const tool = toolFor(makeFake());
    check("G11 isConcurrencySafe：带裁决的 steer 仍为 false（continue / redirect / guide / stop 四形）", [
      { action: "steer", handoffId: "h-1", verdict: "continue" },
      { action: "steer", handoffId: "h-1", verdict: "redirect", verdictText: "新目标" },
      { action: "steer", handoffId: "h-1", verdict: "guide", verdictText: "指导语" },
      { action: "steer", handoffId: "h-1", verdict: "stop" },
    ].every((a) => tool.isConcurrencySafe?.(a) === false));
    check("G11 isConcurrencySafe：list / status / result 仍为 true（未受裁决参数影响）", tool.isConcurrencySafe?.({ action: "status", handoffId: "h-1", verdict: "guide", verdictText: "指导语" }) === true && tool.isConcurrencySafe?.({ action: "list" }) === true && tool.isConcurrencySafe?.({ action: "result" }) === true);
    const desc = String(tool.description ?? "");
    check("G11 DESCRIPTION 追加【裁决】段：四种裁决语义、guide/redirect 必须带 verdictText、可选参数与 CONFLICT 拒绝", includesAll(desc, ["【裁决】", "continue=", "redirect=", "guide=", "stop=", "必须带非空 verdictText", "可选参数", "handoffId 与 verdict 必须成对同时提供", "CONFLICT", "verdictTextTruncated", "handoffStage"]), desc.slice(0, 300));
    check("G11 DESCRIPTION 的 status 行写明已有脱敏有界摘要与只读 reusable 状态，不附 verdictText 正文且不唤醒、不续期", includesAll(desc, ["只读 handoff 投影", "handoffId", "stage", "expiresAt", "partialSummary（已有脱敏、有界摘要正文）", "只读 reusable 状态", "parkedAt", "不附 verdictText 正文", "不唤醒、不续期"]));
    const props: any = tool.parameters?.properties ?? {};
    check("G11 parameters 新增三个可选参数 handoffId / verdict / verdictText（type:string；verdict 枚举四值；required 仍仅 action）", props.handoffId?.type === "string" && props.verdict?.type === "string" && same(props.verdict?.enum, ["continue", "redirect", "guide", "stop"]) && props.verdictText?.type === "string" && includesAll(props.handoffId?.description, ["可选", "handoffId"]) && includesAll(props.verdict?.description, ["可选", "continue", "redirect", "guide", "stop"]) && includesAll(props.verdictText?.description, ["可选", "2000", "verdictTextTruncated"]) && !tool.parameters?.required?.includes("handoffId") && !tool.parameters?.required?.includes("verdict") && !tool.parameters?.required?.includes("verdictText"), JSON.stringify({ handoffId: props.handoffId, verdict: props.verdict, verdictText: props.verdictText, required: tool.parameters?.required }));
  }
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────

if (failures.length > 0) {
  console.error("\nFAIL delegate-control: " + failures.length + " failed / " + (passed + failures.length) + " checks");
  process.exit(1);
}
console.log("\nPASS delegate-control: " + passed + " checks");
