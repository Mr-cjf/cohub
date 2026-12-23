// test/delegate-control.ts —— 批 5：delegate_control 工具面（动作 / 归属授权 / 能力门控 / 开关注册 / 取消结果归类）。
// 运行：node --no-warnings test/delegate-control.ts（由 scripts/test-all.mjs 自动纳入）。
import { createBackgroundTaskRegistry } from "../src/background-tasks.ts";
import {
  DELEGATE_CONTROL_ACTIONS,
  DELEGATE_CONTROL_TOOL,
  DelegateControlConfig,
  createDelegateControlTool,
  executeDelegateControl,
  installDelegateControlTool,
  isDelegateControlEnabled,
} from "../src/delegate-control.ts";
import { LEAD_SCHEDULER_TOOL_ALLOW } from "../src/lead-tool-names.ts";
import { ALL_TIERS, SHELL_TOOL, TIER_TOOLS } from "../src/roles.ts";
import { CohubSettingsSchema, Config } from "../lib/index.js";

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
    controlGate() {
      return handlers.gate ?? { fakeGate: true };
    },
  };
  return { service, calls, put };
}

// ── G1：常量 / 配置 schema / 纯函数 ─────────────────────────────────────────

group("G1 常量 / 开关 schema / 纯函数");
{
  check("工具名 delegate_control", DELEGATE_CONTROL_TOOL === "delegate_control");
  check("六个动作", same([...DELEGATE_CONTROL_ACTIONS].sort(), ["cancel", "list", "pause", "resume", "status", "steer"]));
  check("DelegateControlConfig({}) 默认 enabled:false", (DelegateControlConfig as any)({})?.enabled === false);
  check("DelegateControlConfig(undefined) 默认 enabled:false", (DelegateControlConfig as any)(undefined)?.enabled === false);
  check("DelegateControlConfig({enabled:true}) 读回 true", (DelegateControlConfig as any)({ enabled: true })?.enabled === true);
  check("isDelegateControlEnabled({enabled:\"yes\"}) 非布尔 true 不算启用", isDelegateControlEnabled({ enabled: "yes" }) === false);
  check("isDelegateControlEnabled(false)", isDelegateControlEnabled(false) === false);
  check("isDelegateControlEnabled({enabled:true})", isDelegateControlEnabled({ enabled: true }) === true);
  check("isDelegateControlEnabled({}) 默认关闭", isDelegateControlEnabled({}) === false);
  check("isDelegateControlEnabled(volatile.get → enabled:true)", isDelegateControlEnabled({ get: () => ({ enabled: true }) }) === true);
  check("isDelegateControlEnabled(volatile.get → enabled:false)", isDelegateControlEnabled({ get: () => ({ enabled: false }) }) === false);
  check("isDelegateControlEnabled(undefined) 默认关闭", isDelegateControlEnabled(undefined) === false);
  const cfgDefault: any = Config({});
  check("Config({}).delegateControl.get() 默认 enabled:false", cfgDefault.delegateControl?.get?.()?.enabled === false);
  check("CohubSettingsSchema({}).delegateControl 默认 enabled:false", (CohubSettingsSchema as any)({})?.delegateControl?.enabled === false);
  const cfgOn: any = Config({ delegateControl: { enabled: true } });
  check("Config({delegateControl:{enabled:true}}) 读回 enabled:true（volatileSchema → Config → currentSettings 路径）", cfgOn.delegateControl?.get?.()?.enabled === true);
  check("启用 delegateControl 不影响 delegateBackground 默认关闭", cfgOn.delegateBackground?.get?.()?.enabled === false);
}

// ── G2：注册（0.2 register + when）与运行期 guard ────────────────────────────

group("G2 注册与可见性（0.2 register + when，热切换，运行期 guard）");
{
  const w = world();
  let enabled = false;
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
  const handle: any = installDelegateControlTool(ctx, { backgroundTasks: w.registry, readEnabled: () => enabled });
  check("常驻注册一次（开关关闭也注册，工具名稳定）", regs.length === 1);
  const tool = regs[0].tool;
  check("注册的工具名", tool?.name === "delegate_control");
  check("关闭时 when(lead)=false（不暴露）", regs[0].opts.when({ agent: lead }) === false);
  check("关闭时 when(undefined)/when({}) 安全返回 false", regs[0].opts.when(undefined) === false && regs[0].opts.when({}) === false);
  const tVis = await spawn(w.registry, "sess-lead", "job-vis");
  let r: any = await call(tool, lead, { action: "list" });
  check("关闭时运行期 guard 拒绝 list（CAPABILITY_UNAVAILABLE）", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE" && r.action === "list", JSON.stringify(r));
  check("guard 文案指明开关未开启与会话限制", includesAll(r.reason, ["delegateControl.enabled", "未开启"]));
  enabled = true;
  check("开启后 when(lead)=true", regs[0].opts.when({ agent: lead }) === true);
  check("开启后 when(origin:subagent)=false", regs[0].opts.when({ agent: child }) === false);
  check("开启后 when(delegationDepth:1)=false", regs[0].opts.when({ agent: deepChild }) === false);
  check("开启后 when 无 agent=false", regs[0].opts.when({}) === false && regs[0].opts.when(undefined) === false);
  check("开启后 when 无 id 的 agent=false", regs[0].opts.when({ agent: {} }) === false);
  r = await call(tool, lead, { action: "list" });
  check("开启后 lead list 成功并返回后台任务", r.ok === true && r.action === "list" && r.count === 1 && r.tasks?.[0]?.taskId === tVis.taskId && r.tasks?.[0]?.jobId === "job-vis", JSON.stringify(r));
  r = await call(tool, child, { action: "list" });
  check("开启后子代理运行期仍被拒（不暴露、不可用）", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE", JSON.stringify(r));
  r = await call(tool, deepChild, { action: "list" });
  check("开启后 delegationDepth 子代理运行期仍被拒", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE");
  r = await call(tool, lead, { action: "steer", taskId: tVis.taskId, message: "启用后第一条方向" });
  check("开启后 steer 经工具可用", r.ok === true && r.directionVersion === 2 && r.state === "running" && r.messageId === "msg-1", JSON.stringify(r));
  r = await call(tool, lead, { action: "cancel", taskId: tVis.taskId });
  check("开启后 cancel 经工具可用", r.ok === true && r.cancelled === true && r.state === "cancelled" && r.terminal === true, JSON.stringify(r));
  enabled = false;
  check("关闭后 when(lead)=false（开关热切换即生效，无需重注册）", regs[0].opts.when({ agent: lead }) === false);
  r = await call(tool, lead, { action: "list" });
  check("关闭后再次运行期拒绝 list", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE", JSON.stringify(r));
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
    handle = installDelegateControlTool(ctx, { backgroundTasks: w.registry, readEnabled: () => true });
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
  let enabled = false;
  let included: any;
  let includeDisposed = 0;
  const ctx: any = { tools: { include(reg: any) { included = reg; return () => { includeDisposed += 1; }; } } };
  const tVis = await spawn(w.registry, "sess-lead", "job-inc");
  const handle: any = installDelegateControlTool(ctx, { backgroundTasks: w.registry, readEnabled: () => enabled });
  check("include 被调用且提供 getAll/get", included !== undefined && typeof included.getAll === "function" && typeof included.get === "function");
  check("关闭时 getAll(undefined) 仍含工具定义（无作用域目录供宿主 restrict 白名单校验）", Array.isArray(included.getAll(undefined)) && included.getAll(undefined).length === 1 && included.getAll(undefined)[0]?.name === "delegate_control");
  check("关闭时 getAll(lead)=[] 且 get(lead)=undefined；get(name) 无 scope 返回同一目录定义", included.getAll(lead).length === 0 && included.get("delegate_control", lead) === undefined && included.get("delegate_control") === included.getAll(undefined)[0]);
  // 运行期 guard：用开启时拿到的工具对象在关闭后调用仍须被拒（scope 可见性 + canExecute 双重防护）。
  enabled = true;
  const listed = included.get("delegate_control", lead);
  check("开启后 get(lead) 返回工具对象且与 getAll(lead)[0] 同一", listed !== undefined && listed === included.getAll(lead)[0] && listed.name === "delegate_control");
  enabled = false;
  let r: any = await call(listed, lead, { action: "list" });
  check("include 路径关闭时即使拿到工具对象，运行期 guard 仍拒绝（when 等价机制）", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE", JSON.stringify(r));
  enabled = true;
  check("开启后 getAll(lead) 含 delegate_control", included.getAll(lead).length === 1 && included.get("delegate_control", lead)?.name === "delegate_control");
  check("开启后 getAll(undefined) 仍含同一工具、get(name) 无 scope 返回该工具（目录稳定，可见性由 scope + 运行期 guard 负责）", included.getAll(undefined).length === 1 && included.getAll(undefined)[0] === listed && included.get("delegate_control") === listed);
  check("开启后子代理 / 无 id / null scope 不可见", included.getAll(child).length === 0 && included.get("delegate_control", child) === undefined && included.getAll({}).length === 0 && included.getAll(null).length === 0 && included.get("delegate_control", null) === undefined);
  check("get 其他名字返回 undefined", included.get("delegate_resume", lead) === undefined);
  r = await call(listed, lead, { action: "list" });
  check("include 路径开启后 lead 可用", r.ok === true && r.count === 1 && r.tasks[0].taskId === tVis.taskId, JSON.stringify(r));
  check("S4：delegate_control 返回不含 accepted 字段（最终结果只看 ok / state）", r.ok === true && !("accepted" in r) && !("stage" in r), JSON.stringify(r));
  r = await call(listed, child, { action: "list" });
  check("include 路径开启后子代理运行期仍拒（防拿到工具对象后越权）", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE", JSON.stringify(r));
  enabled = false;
  r = await call(listed, lead, { action: "list" });
  check("include 路径关闭后运行期拒绝", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE");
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
  check("list 附 gate：rc.4-like 下 canSteer/canCancel=true, canPause/canResume=false", r.gate && r.gate.canSteer === true && r.gate.canCancel === true && r.gate.canPause === false && r.gate.canResume === false, JSON.stringify(r.gate));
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
  check("status 带 callerSessionId/authorizedAs/gate", r.callerSessionId === "sess-lead" && r.authorizedAs === "owner" && r.gate?.canPause === false);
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
  check("pause 被拒如实：state=running、terminal:false、notice 表明未被暂停/状态未变化", r.state === "running" && r.terminal === false && includesAll(r.notice, ["未被暂停", "任务状态未发生变化", "绝不宣称已暂停"]), JSON.stringify(r));
  check("pause 被拒带 gate：canPause=false/canResume=false/canSteer=true/canCancel=true", r.gate && r.gate.canPause === false && r.gate.canResume === false && r.gate.canSteer === true && r.gate.canCancel === true, JSON.stringify(r.gate));
  let cur: any = w.registry.get(t1.taskId);
  check("pause 被拒后任务实际状态未变", cur.state === "running" && cur.terminal === false);
  r = await call(tool, lead, { action: "resume", jobId: "job-1" });
  check("rc.4-like：resume→CAPABILITY_UNAVAILABLE 且未被恢复（notice 如实）", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE" && r.action === "resume" && r.state === "running" && r.terminal === false && r.taskId === t1.taskId && includesAll(r.notice, ["未被恢复", "任务状态未发生变化", "绝不宣称已恢复"]) && r.gate?.canPause === false, JSON.stringify(r));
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
  check("无宿主能力：pause→CAPABILITY_UNAVAILABLE 未被暂停", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE" && r.state === "running" && includesAll(r.notice, ["未被暂停", "任务状态未发生变化"]), JSON.stringify(r));
  r = await call(tool, lead, { action: "resume", taskId: td.taskId });
  check("无宿主能力：resume→CAPABILITY_UNAVAILABLE 未被恢复", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE" && r.state === "running" && includesAll(r.notice, ["未被恢复"]), JSON.stringify(r));
  r = await call(tool, lead, { action: "cancel", taskId: td.taskId });
  check("无宿主能力：cancel→CAPABILITY_UNAVAILABLE，如实 cancelled:false、仍 running、带原因", r.ok === false && r.code === "CAPABILITY_UNAVAILABLE" && r.cancelled === false && r.state === "running" && r.terminal === false && typeof r.reason === "string" && r.reason.length > 0, JSON.stringify(r));
  check("无宿主能力：任务实际仍未取消", degRegistry.get(td.taskId).state === "running" && degRegistry.get(td.taskId).terminal === false);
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
  check("cancel 成功无失败码/无取消失败提示", r.code === undefined && r.retryable === undefined && r.notice === undefined && r.stillActive === undefined, JSON.stringify(r));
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
  check("成员取消成功：ok:true, total=1(命中成员),targeted=1,cancelled=1,rejected=0,无 skippedTerminal", r.ok === true && r.action === "cancel" && r.batchId === "batch-A" && r.itemId === "item-1" && r.callerSessionId === "sess-lead" && r.authorizedAs === "owner" && r.total === 1 && r.targeted === 1 && r.cancelled === 1 && r.rejected === 0 && r.skippedTerminal === undefined && Array.isArray(r.results) && r.results.length === 1 && r.code === undefined, JSON.stringify(r));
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

// ── G9：可见性（纯调度允许、读写子代理仍禁） / 说明与参数 / 新轮发现 ──────────

group("G9 可见性、工具说明、参数面、每轮发现");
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
  for (const name of ["write", "edit", SHELL_TOOL, "delegate_batch", "subagent"]) {
    check("纯调度只读档（ro/ro-net）仍禁 " + name, ro.includes(name) && roNet.includes(name));
  }
  for (const name of ["delegate_batch", "subagent"]) {
    check("读写档（rw/rw-shell/cordis）仍禁再委派工具 " + name, rw.includes(name) && rwShell.includes(name) && cordis.includes(name));
  }
  check("纯调度仍禁 shell / 写文件（写档不受新增 delegate_control deny 影响）", ro.includes(SHELL_TOOL) && roNet.includes(SHELL_TOOL) && !rw.includes("write") && !rw.includes("edit") && !rwShell.includes("write") && !rwShell.includes("edit") && !cordis.includes("write"));
}
{
  const w = world();
  const tool = toolFor(w.registry);
  const desc = String(tool.description ?? "");
  const params: any = tool.parameters ?? {};
  check("工具名 delegate_control", tool.name === "delegate_control");
  check("说明要求每个新用户轮先发现：先 list、不要沿用上一轮记忆里的 jobId", includesAll(desc, ["每个新用户轮先发现", "delegate_control({action:\"list\"})", "不要沿用上一轮记忆里的 jobId"]), desc.slice(0, 400));
  check("说明覆盖六个动作", ["list", "status", "steer", "pause", "resume", "cancel"].every((a) => desc.includes(a)));
  check("说明含 steer STALE_DIRECTION/TERMINAL 语义（可能已送达子代理、仅结果作废）", includesAll(desc, ["STALE_DIRECTION", "TERMINAL", "可能已送达子代理", "仅结果作废"]));
  check("说明含 cancel 如实语义（stillActive、cancelled:false、未取消）", includesAll(desc, ["stillActive", "cancelled:false", "未取消"]));
  check("说明声明 pause/resume 能力门控恒 CAPABILITY_UNAVAILABLE", includesAll(desc, ["CAPABILITY_UNAVAILABLE", "pause", "resume"]));
  check("S4：说明写清阶段语义（accepted 已受理不代表生效，最终看 applied / rejected，返回不含 accepted）", includesAll(desc, ["accepted", "不代表最终生效", "applied / rejected", "不含 accepted 字段"]), desc.slice(0, 600));
  check("说明声明 releaseSession 不对外暴露", desc.includes("releaseSession"));
  check("说明声明身份来自宿主上下文、不信任模型自报", desc.includes("actorSessionId") || desc.includes("exec.agent"));
  const props: any = params?.properties ?? {};
  const keys = Object.keys(props).sort();
  check("parameters 仅暴露设计内参数", same(keys, ["action", "batchId", "includeTerminal", "itemId", "jobId", "message", "reason", "taskId"]), JSON.stringify(keys));
  check("parameters required 仅 action", Array.isArray(params?.required) && params.required.length === 1 && params.required[0] === "action", JSON.stringify(params?.required));
  check("parameters 不含 releaseSession / actorSessionId / ownerSessionId", !keys.includes("releaseSession") && !keys.includes("actorSessionId") && !keys.includes("ownerSessionId"));
  const actionDesc = String(props.action?.description ?? "");
  check("action 参数说明列出六个动作", ["list", "status", "steer", "pause", "resume", "cancel"].every((a) => actionDesc.includes(a)), actionDesc);
  check("isConcurrencySafe：只读 list/status=true", tool.isConcurrencySafe?.({ action: "list" }) === true && tool.isConcurrencySafe?.({ action: "status" }) === true);
  check("isConcurrencySafe：写动作 steer/pause/resume/cancel=false", ["steer", "pause", "resume", "cancel"].every((a) => tool.isConcurrencySafe?.({ action: a }) === false));
  check("output 带 render（结构化返回；defineTool 会把 schema 规范化为 {}）", typeof tool.output?.render === "function" && tool.output?.schema !== undefined, JSON.stringify(tool.output?.schema));
  const rendered: any = tool.output.render({ action: "list" }, { ok: true, action: "list", count: 0, tasks: [] });
  check("render 输出 pretty JSON 文本（ok:true 可直接解析）", Array.isArray(rendered) && rendered.length === 1 && rendered[0]?.type === "text" && typeof rendered[0]?.text === "string" && JSON.parse(rendered[0].text).ok === true && JSON.parse(rendered[0].text).action === "list", JSON.stringify(rendered).slice(0, 200));

  // 每轮发现兜底：新轮里 list 总能给出当前活跃任务，其 taskId 可直接用于 status。
  const t = await spawn(w.registry, "sess-lead", "job-disc");
  const r: any = await call(tool, lead, { action: "list" });
  check("每轮发现兜底：list 返回当前活跃任务（taskId/jobId/state）", r.ok === true && r.count === 1 && r.tasks[0].taskId === t.taskId && r.tasks[0].jobId === "job-disc" && r.tasks[0].state === "running", JSON.stringify(r));
  const s: any = await call(tool, lead, { action: "status", taskId: r.tasks[0].taskId });
  check("list 给出的 taskId 可直接用于 status", s.ok === true && s.taskId === t.taskId && s.state === "running" && s.directionVersion === 1);
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────

if (failures.length > 0) {
  console.error("\nFAIL delegate-control: " + failures.length + " failed / " + (passed + failures.length) + " checks");
  process.exit(1);
}
console.log("\nPASS delegate-control: " + passed + " checks");
