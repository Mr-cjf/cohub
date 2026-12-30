// dsh-cohub/test/team-tasks.ts —— CoHub 自动接入 DSH Agent Teams 共享任务（src/team-tasks.ts）的离线验证
// 用法：node test/team-tasks.ts（node >= 24 类型剥离）；由 scripts/test-all.mjs 自动发现。
//
// 覆盖：
//   ① 文案构造：subject/description/子代理协作指引；
//   ② 桥接 create：服务缺失 / Team 关闭 / 创建失败 / 参数裁剪 全部降级不抛；
//   ③ 绑定与结算：onBound 改派、onSettled 完成/失败/取消/超时、阻塞依赖、CAS 重试与串行队列；
//   ④ discard：任务删除与有依赖时的吞错；
//   ⑤ 自动开启 Team：仅 root + 纯调度主代理；子代理/执行型 preset/已开启不动；手动关闭不重开；
//   ⑥ delegate_batch 接线：创建共享任务、指引追加、绑定与终态上报。
import { createTeamTasksBridge, installAgentTeamsAutoEnable, buildSharedTaskSubject, buildSharedTaskDescription, appendSharedTaskGuidance } from "../src/team-tasks.ts";
import { createDelegateBatchTool } from "../src/delegate_batch.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}
function group(title: string): void {
  console.log("===== " + title + " =====");
}

function teamError(code: string): any {
  const error: any = new Error(code);
  error.code = code;
  return error;
}

interface FakeTeamOptions {
  enabled?: boolean;
  createThrows?: any;
  setEnabledThrows?: any;
  deleteHasDependents?: boolean;
}

/** 内存版 Agent Teams 服务桩：语义对齐 @deepseek-ai/dsh-agent-team 的 TeamService */
function createFakeTeam(options: FakeTeamOptions = {}) {
  const tasks = new Map<string, any>();
  const enabled = new Set<any>();
  const staleOnce = new Set<string>();
  const staleCounts = new Map<string, number>();
  const children = new Set<string>();
  const calls = { create: [] as any[], update: [] as any[], setEnabled: [] as any[] };
  let nextId = 0;
  const rootId = "lead-root";
  if (options.enabled === true) enabled.add(rootId);
  const isEnabled = (caller: any): boolean => enabled.has(caller?.id ?? caller);
  const clone = (task: any): any => ({ ...task, ...(task.blockedBy === undefined ? {} : { blockedBy: [...task.blockedBy] }) });
  const write = (task: any, patch: any): any => {
    const next = { ...task, ...patch, revision: task.revision + 1 };
    tasks.set(next.id, next);
    return clone(next);
  };
  const service: any = {
    isEnabled,
    async setEnabled(agent: any, on: boolean) {
      calls.setEnabled.push({ agent, on });
      if (options.setEnabledThrows !== undefined) throw options.setEnabledThrows;
      if (on) enabled.add(agent?.id ?? agent); else enabled.delete(agent?.id ?? agent);
    },
    allowChild(id: string) { children.add(id); },
    staleOnce(id: string) { staleOnce.add(id); },
    staleTimes(id: string, count: number) { staleCounts.set(id, count); },
    state(id: string) { return tasks.get(id); },
    patch(id: string, patch: any) { const task = tasks.get(id); if (task !== undefined) tasks.set(id, { ...task, ...patch }); },
    async createTask(caller: any, request: any) {
      calls.create.push({ caller: caller?.id, request });
      if (!isEnabled(caller)) throw new Error("team not enabled");
      if (options.createThrows !== undefined) throw options.createThrows;
      nextId += 1;
      const id = "tt-" + nextId;
      const task = { id, subject: request.subject, description: request.description, status: "pending", revision: 1, ready: true, blockedBy: [] as string[] };
      tasks.set(id, task);
      return clone(task);
    },
    getTask(_caller: any, id: string) {
      const task = tasks.get(id);
      if (task === undefined) throw teamError("TEAM_TASK_NOT_FOUND");
      return clone(task);
    },
    async updateTask(caller: any, request: any) {
      calls.update.push({ caller: caller?.id, ...request });
      if (staleOnce.has(request.taskId)) {
        staleOnce.delete(request.taskId);
        throw teamError("TEAM_TASK_STALE_REVISION");
      }
      const pendingStale = staleCounts.get(request.taskId) ?? 0;
      if (pendingStale > 0) {
        if (pendingStale <= 1) staleCounts.delete(request.taskId); else staleCounts.set(request.taskId, pendingStale - 1);
        throw teamError("TEAM_TASK_STALE_REVISION");
      }
      const task = tasks.get(request.taskId);
      if (task === undefined) throw teamError("TEAM_TASK_NOT_FOUND");
      if (task.revision !== request.expectedRevision) throw teamError("TEAM_TASK_STALE_REVISION");
      if (task.status === "deleted") throw teamError("TEAM_TASK_DELETED");
      const lead = caller?.id === rootId;
      const owner = task.ownerId === caller?.id;
      const authorize = () => { if (!lead && !owner) throw teamError("TEAM_TASK_UNAUTHORIZED"); };
      switch (request.action) {
        case "claim": {
          if (task.ownerId !== undefined && task.ownerId !== caller?.id) throw teamError("TEAM_TASK_ALREADY_CLAIMED");
          if (task.status !== "pending") throw teamError("TEAM_TASK_BLOCKED");
          if (task.ready !== true) throw teamError("TEAM_TASK_BLOCKED");
          return write(task, { status: "in_progress", ownerId: caller?.id });
        }
        case "release": {
          authorize();
          if (task.status !== "in_progress") throw teamError("TEAM_TASK_INVALID_TRANSITION");
          const { ownerId: _o, ownerName: _n, ...rest } = task;
          void _o; void _n;
          return write(rest, { status: "pending" });
        }
        case "edit": {
          authorize();
          const patch: any = {};
          if (request.subject !== undefined) patch.subject = request.subject;
          if (request.description !== undefined) patch.description = request.description;
          return write(task, patch);
        }
        case "complete": {
          authorize();
          if (task.status !== "in_progress") throw teamError("TEAM_TASK_INVALID_TRANSITION");
          return write(task, { status: "completed" });
        }
        case "reopen": {
          authorize();
          if (task.status !== "completed") throw teamError("TEAM_TASK_INVALID_TRANSITION");
          const { ownerId: _o, ownerName: _n, ...rest } = task;
          void _o; void _n;
          return write(rest, { status: "pending" });
        }
        case "reassign": {
          if (!lead) throw teamError("TEAM_LEAD_REQUIRED");
          if (task.status !== "pending" && task.status !== "in_progress") throw teamError("TEAM_TASK_INVALID_TRANSITION");
          if (request.owner === undefined) {
            const { ownerId: _o, ownerName: _n, ...rest } = task;
            void _o; void _n;
            return write(rest, { status: "pending" });
          }
          if (task.ready !== true) throw teamError("TEAM_TASK_BLOCKED");
          if (request.owner !== rootId && !children.has(request.owner)) throw teamError("TEAM_MEMBER_NOT_FOUND");
          const { ownerId: _o, ownerName: _n, ...rest } = task;
          void _o; void _n;
          return write(rest, { status: "in_progress", ownerId: request.owner });
        }
        case "delete": {
          authorize();
          if (options.deleteHasDependents === true) throw teamError("TEAM_TASK_HAS_DEPENDENTS");
          return write(task, { status: "deleted" });
        }
        default: throw teamError("TEAM_INVALID_ARGUMENT");
      }
    },
  };
  return {
    service, tasks, calls, enabled, children, rootId,
    allowChild: (id: string) => service.allowChild(id),
    staleOnce: (id: string) => service.staleOnce(id),
    staleTimes: (id: string, count: number) => service.staleTimes(id, count),
    state: (id: string) => service.state(id),
    patch: (id: string, patch: any) => service.patch(id, patch),
  };
}

function makeLogger() {
  const warnings: string[] = [];
  return { warnings, logger: { warn: (message: string) => { warnings.push(String(message)); }, info: () => {} } };
}

async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return predicate();
}

async function main(): Promise<void> {
  // ── 用例 1：文案构造 ──────────────────────────────────────────────────
  group("用例 1：共享任务文案构造");
  {
    const subject = buildSharedTaskSubject("co-fixer", "t1");
    check("subject 含 [CoHub]、角色与任务 id", subject === "[CoHub] co-fixer · t1");
    check("subject 超长裁剪到 200 字符", buildSharedTaskSubject("x".repeat(300), "t1").length === 200);
    const description = buildSharedTaskDescription({ skillName: "co-fixer", taskId: "t1", prompt: "修复问题\n第二行", batchId: "batch-1" });
    check("description 含标题、角色、任务 id、批次 id 与正文", description.includes("CoHub delegate_batch 委派任务") && description.includes("角色：co-fixer") && description.includes("任务 id：t1") && description.includes("批次 id：batch-1") && description.includes("修复问题\n第二行"));
    check("description 空正文使用占位", buildSharedTaskDescription({ skillName: "co-fixer", taskId: "t2", prompt: "   " }).includes("(无任务正文)"));
    check("description 超长裁剪到 16384 字符", buildSharedTaskDescription({ skillName: "co-fixer", taskId: "t3", prompt: "y".repeat(20000) }).length === 16384);
    const withGuidance = appendSharedTaskGuidance("原始提示词", "tt-9");
    check("指引以原提示词开头并追加共享任务段", withGuidance.startsWith("原始提示词") && withGuidance.includes("【DSH 共享任务】") && withGuidance.includes("tt-9"));
    check("指引包含 team_task_get / claim / edit / complete 与降级说明", withGuidance.includes("team_task_get") && withGuidance.includes("action=claim") && withGuidance.includes("action=edit") && withGuidance.includes("action=complete") && withGuidance.includes("忽略本段"));
  }

  // ── 用例 2：create 的降级与裁剪 ──────────────────────────────────────
  group("用例 2：桥接 create 的降级路径");
  {
    const noService = createTeamTasksBridge({ agentTeams: {} }, makeLogger().logger);
    check("服务缺方法 → create 返回 undefined", await noService.create({ id: "lead-root" }, { subject: "s", description: "d" }) === undefined);
    await noService.flush();
    const fake = createFakeTeam({ enabled: false });
    const log = makeLogger();
    const disabledBridge = createTeamTasksBridge({ agentTeams: fake.service }, log.logger);
    const disabled = await disabledBridge.create({ id: "lead-root" }, { subject: "s", description: "d" });
    check("Team 未开启 → 不创建共享任务", disabled === undefined && fake.calls.create.length === 0);
    fake.enabled.add("lead-root");
    const created = await disabledBridge.create({ id: "lead-root" }, { subject: "  " + "s".repeat(250) + "  ", description: "d".repeat(17000) });
    check("开启后创建成功并返回 id", created !== undefined && typeof created.id === "string" && created.id.startsWith("tt-"));
    const stored = created === undefined ? undefined : fake.state(created.id);
    check("subject/description 均裁剪至宿主上限", stored !== undefined && stored.subject.length === 200 && stored.description.length === 16384);
    check("新任务为 unowned pending", stored !== undefined && stored.status === "pending" && stored.ownerId === undefined);
    const empty = await disabledBridge.create({ id: "lead-root" }, { subject: "   ", description: "d" });
    check("空 subject 不创建任务", empty === undefined);
    const failure = createFakeTeam({ enabled: true, createThrows: new Error("boom") });
    const failureLog = makeLogger();
    const failureBridge = createTeamTasksBridge({ agentTeams: failure.service }, failureLog.logger);
    const first = await failureBridge.create({ id: "lead-root" }, { subject: "s", description: "d" });
    const second = await failureBridge.create({ id: "lead-root" }, { subject: "s", description: "d" });
    check("createTask 抛错 → 返回 undefined 且只 warn 一次", first === undefined && second === undefined && failureLog.warnings.length === 1 && failureLog.warnings[0].includes("创建共享任务失败"));
  }

  // ── 用例 3：onBound 改派 ──────────────────────────────────────────────
  group("用例 3：onBound 自动改派给子代理");
  {
    const fake = createFakeTeam({ enabled: true });
    fake.allowChild("child-1");
    const log = makeLogger();
    const bridge = createTeamTasksBridge({ agentTeams: fake.service }, log.logger);
    const caller = { id: "lead-root" };
    const created = await bridge.create(caller, { subject: "s", description: "d" });
    const id = created!.id;
    bridge.onBound(caller, id, "child-1");
    await bridge.flush();
    const bound = fake.state(id);
    check("绑定后任务变为 in_progress 且 owner 为子代理", bound.status === "in_progress" && bound.ownerId === "child-1");
    const before = fake.calls.update.length;
    bridge.onBound(caller, id, "child-1");
    await bridge.flush();
    check("已是同一 owner → 不重复更新", fake.calls.update.length === before);
    const blocked = await bridge.create(caller, { subject: "s2", description: "d2" });
    fake.patch(blocked!.id, { ready: false });
    bridge.onBound(caller, blocked!.id, "child-1");
    await bridge.flush();
    check("未就绪（有依赖）任务不改派", fake.state(blocked!.id).status === "pending" && fake.state(blocked!.id).ownerId === undefined);
    let missingThrew = false;
    try {
      bridge.onBound(caller, "tt-missing", "child-1");
      await bridge.flush();
    } catch { missingThrew = true; }
    check("不存在任务静默忽略且不抛错", !missingThrew);
  }

  // ── 用例 4：完成与 CAS 重试 ──────────────────────────────────────────
  group("用例 4：onSettled completed 与 CAS 重试");
  {
    const fake = createFakeTeam({ enabled: true });
    fake.allowChild("child-1");
    fake.allowChild("child-2");
    const log = makeLogger();
    const bridge = createTeamTasksBridge({ agentTeams: fake.service }, log.logger);
    const caller = { id: "lead-root" };
    const boundTask = await bridge.create(caller, { subject: "s", description: "d" });
    bridge.onBound(caller, boundTask!.id, "child-1");
    await bridge.flush();
    fake.staleOnce(boundTask!.id);
    bridge.onSettled(caller, boundTask!.id, { status: "completed" });
    await bridge.flush();
    check("已绑定任务在 CAS 冲突重试后完成", fake.state(boundTask!.id).status === "completed");
    check("CAS 冲突触发过一次额外更新", fake.calls.update.filter((c) => c.taskId === boundTask!.id).length >= 3);
    const twiceTask = await bridge.create(caller, { subject: "s1b", description: "d1b" });
    bridge.onBound(caller, twiceTask!.id, "child-1");
    await bridge.flush();
    fake.staleTimes(twiceTask!.id, 2);
    bridge.onSettled(caller, twiceTask!.id, { status: "completed" });
    await bridge.flush();
    check("连续两次 CAS 冲突仍重试成功完成", fake.state(twiceTask!.id).status === "completed");
    const rawUpdate = fake.service.updateTask;
    let unconfirmedNext = false;
    fake.service.updateTask = async (callerArg: any, request: any) => {
      const result = await rawUpdate(callerArg, request);
      if (unconfirmedNext) { unconfirmedNext = false; throw teamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED"); }
      return result;
    };
    const unconfirmedTask = await bridge.create(caller, { subject: "s1c", description: "d1c" });
    bridge.onBound(caller, unconfirmedTask!.id, "child-1");
    await bridge.flush();
    unconfirmedNext = true;
    bridge.onSettled(caller, unconfirmedTask!.id, { status: "completed" });
    await bridge.flush();
    fake.service.updateTask = rawUpdate;
    check("持久化未确认（写已生效）→ 重读后不再重复写入且任务完成", fake.state(unconfirmedTask!.id).status === "completed" && log.warnings.length === 0);
    const pendingTask = await bridge.create(caller, { subject: "s2", description: "d2" });
    bridge.onSettled(caller, pendingTask!.id, { status: "completed" });
    await bridge.flush();
    check("未绑定 pending 任务由 lead claim 后完成", fake.state(pendingTask!.id).status === "completed" && fake.state(pendingTask!.id).ownerId === "lead-root");
    const ownedByOther = await bridge.create(caller, { subject: "s3", description: "d3" });
    fake.patch(ownedByOther!.id, { ownerId: "child-2" });
    bridge.onSettled(caller, ownedByOther!.id, { status: "completed" });
    await bridge.flush();
    check("pending 但 owner 是别的成员 → lead 改派给自己再完成", fake.state(ownedByOther!.id).status === "completed" && fake.state(ownedByOther!.id).ownerId === "lead-root");
    const blockedTask = await bridge.create(caller, { subject: "s4", description: "d4" });
    fake.patch(blockedTask!.id, { ready: false });
    bridge.onSettled(caller, blockedTask!.id, { status: "completed" });
    await bridge.flush();
    check("有未完成依赖 → 保持 pending 并追加说明", fake.state(blockedTask!.id).status === "pending" && fake.state(blockedTask!.id).description.includes("存在未完成依赖"));
    const already = await bridge.create(caller, { subject: "s5", description: "d5" });
    fake.patch(already!.id, { status: "completed" });
    const updatesBefore = fake.calls.update.length;
    bridge.onSettled(caller, already!.id, { status: "completed" });
    await bridge.flush();
    check("已完成任务不重复更新", fake.calls.update.length === updatesBefore);
  }

  // ── 用例 4b：调用方存活解析（后台任务跨轮） ──────────────────────────
  group("用例 4b：调用方句柄失效时改用当前存活实例 / 离线跳过");
  {
    const fake = createFakeTeam({ enabled: true });
    fake.allowChild("child-1");
    const liveRoot = { id: "lead-root", mark: "live" };
    const seenCreate: any[] = [];
    const seenUpdate: any[] = [];
    const rawCreate = fake.service.createTask;
    const rawUpdate = fake.service.updateTask;
    fake.service.createTask = async (caller: any, request: any) => { seenCreate.push(caller); return rawCreate(caller, request); };
    fake.service.updateTask = async (caller: any, request: any) => { seenUpdate.push(caller); return rawUpdate(caller, request); };
    const agents = { get: (id: string) => (id === "lead-root" ? liveRoot : undefined), list: () => [liveRoot] };
    const bridge = createTeamTasksBridge({ agentTeams: fake.service, agents }, makeLogger().logger);
    const staleCaller = { id: "lead-root", mark: "stale-parent" };
    const created = await bridge.create(staleCaller, { subject: "s", description: "d" });
    check("create 使用当前存活的调用方实例", created !== undefined && seenCreate.length > 0 && seenCreate[0] === liveRoot);
    bridge.onBound(staleCaller, created!.id, "child-1");
    await bridge.flush();
    check("onBound 用存活实例改派成功", fake.state(created!.id).status === "in_progress" && fake.state(created!.id).ownerId === "child-1" && seenUpdate.every((c) => c === liveRoot));
    bridge.onSettled(staleCaller, created!.id, { status: "completed" });
    await bridge.flush();
    check("onSettled 用存活实例完成", fake.state(created!.id).status === "completed" && seenUpdate.every((c) => c === liveRoot));

    const offlineFake = createFakeTeam({ enabled: true });
    const offlineLog = makeLogger();
    const offlineBridge = createTeamTasksBridge({ agentTeams: offlineFake.service, agents: { get: () => undefined, list: () => [] } }, offlineLog.logger);
    const offlineCaller = { id: "lead-root" };
    const offlineMaker = createTeamTasksBridge({ agentTeams: offlineFake.service }, makeLogger().logger);
    const offlineTask = await offlineMaker.create(offlineCaller, { subject: "offline", description: "d" });
    offlineBridge.onBound(offlineCaller, offlineTask!.id, "child-1");
    offlineBridge.onSettled(offlineCaller, offlineTask!.id, { status: "completed" });
    await offlineBridge.flush();
    check("调用方离线 → 跳过绑定与结算且只告警一次", offlineFake.state(offlineTask!.id).status === "pending" && offlineLog.warnings.filter((w) => w.includes("不在线")).length === 1);
  }

  // ── 用例 5：失败 / 取消 / 超时 ──────────────────────────────────────
  group("用例 5：onSettled 失败、取消、超时与串行");
  {
    const fake = createFakeTeam({ enabled: true });
    fake.allowChild("child-1");
    const bridge = createTeamTasksBridge({ agentTeams: fake.service }, makeLogger().logger);
    const caller = { id: "lead-root" };
    const runCase = async (status: "failed" | "killed" | "timeout", detail?: string) => {
      const created = await bridge.create(caller, { subject: "s", description: "原始描述" });
      bridge.onBound(caller, created!.id, "child-1");
      bridge.onSettled(caller, created!.id, detail === undefined ? { status } : { status, detail });
      await bridge.flush();
      return created!.id;
    };
    const failedId = await runCase("failed", "  boom\n 原因  ");
    const failed = fake.state(failedId);
    check("failed → release 回 pending 且清除 owner", failed.status === "pending" && failed.ownerId === undefined);
    check("失败说明写入 description（空白归一、保留原因）", failed.description.startsWith("原始描述") && failed.description.includes("[CoHub] 本次委派未完成：boom 原因"));
    const killed = fake.state(await runCase("killed"));
    check("killed → pending 且标记已取消", killed.status === "pending" && killed.description.includes("本次委派已取消"));
    const timeout = fake.state(await runCase("timeout", "超过 2 分钟"));
    check("timeout → pending 且标记超时与原因", timeout.status === "pending" && timeout.description.includes("本次委派超时：超过 2 分钟"));
    const reopened = await bridge.create(caller, { subject: "s", description: "d" });
    fake.patch(reopened!.id, { status: "completed", ownerId: "child-1" });
    bridge.onSettled(caller, reopened!.id, { status: "failed" });
    await bridge.flush();
    check("已完成任务遇到失败结算 → reopen 回 pending 并追加说明", fake.state(reopened!.id).status === "pending" && fake.state(reopened!.id).description.includes("未完成"));
    const serial = await bridge.create(caller, { subject: "serial", description: "d" });
    fake.allowChild("child-2");
    bridge.onBound(caller, serial!.id, "child-2");
    bridge.onSettled(caller, serial!.id, { status: "completed" });
    await bridge.flush();
    check("连续绑定与结算按队列串行 → 最终 completed", fake.state(serial!.id).status === "completed" && fake.state(serial!.id).ownerId === "child-2");
    const longDetail = "z".repeat(600);
    const longId = await runCase("failed", longDetail);
    check("失败原因裁剪至 400 字符", fake.state(longId).description.length <= 200 + 400 + 40);
  }

  // ── 用例 6：discard ────────────────────────────────────────────────
  group("用例 6：discard 删除与依赖错误吞掉");
  {
    const fake = createFakeTeam({ enabled: true });
    const log = makeLogger();
    const bridge = createTeamTasksBridge({ agentTeams: fake.service }, log.logger);
    const caller = { id: "lead-root" };
    const created = await bridge.create(caller, { subject: "s", description: "d" });
    bridge.discard(caller, created!.id);
    await bridge.flush();
    check("discard → 任务标记 deleted", fake.state(created!.id).status === "deleted");
    const blockedFake = createFakeTeam({ enabled: true, deleteHasDependents: true });
    const blockedLog = makeLogger();
    const blockedBridge = createTeamTasksBridge({ agentTeams: blockedFake.service }, blockedLog.logger);
    const blocked = await blockedBridge.create(caller, { subject: "s", description: "d" });
    blockedBridge.discard(caller, blocked!.id);
    await blockedBridge.flush();
    check("有依赖删除失败 → 任务保留、warn 且不抛", blockedFake.state(blocked!.id).status === "pending" && blockedLog.warnings.some((w) => w.includes("移除共享任务失败")));
  }

  // ── 用例 7：自动开启 Team ────────────────────────────────────────────
  group("用例 7：installAgentTeamsAutoEnable 自动开启 Team 模式");
  {
    const handlers: Record<string, any> = {};
    const liveAgents: any[] = [];
    const fake = createFakeTeam({ enabled: false });
    const warnings: string[] = [];
    const ctx: any = {
      logger: { warn: (m: string) => warnings.push(String(m)), info: () => {} },
      get(name: string) { return name === "agentTeams" ? fake.service : name === "agents" ? { list: () => liveAgents } : undefined; },
      on(event: string, handler: any) { handlers[event] = handler; return () => { delete handlers[event]; }; },
    };
    const makeAgent = (id: string, preset: string, header: any = {}) => {
      const agent: any = { id, session: { header: { id, ...header } }, ctx: { get(name: string) { return name === "agentPresets" ? { composedPreset: () => preset } : undefined; } } };
      return agent;
    };
    const dispose = installAgentTeamsAutoEnable(ctx, () => ({ teams: [] }));
    check("安装时注册 agent/created / session/event / internal/service", typeof handlers["agent/created"] === "function" && typeof handlers["session/event"] === "function" && typeof handlers["internal/service"] === "function");
    const root = makeAgent("lead-root", "co-orchestrator");
    liveAgents.push(root);
    handlers["agent/created"]({ agent: root });
    await waitFor(() => fake.enabled.has("lead-root"));
    check("root + 纯调度主代理 → 自动开启", fake.enabled.has("lead-root") && fake.calls.setEnabled.length === 1 && fake.calls.setEnabled[0].on === true);
    const subagent = makeAgent("child-9", "co-orchestrator", { origin: "subagent" });
    liveAgents.push(subagent);
    handlers["agent/created"]({ agent: subagent });
    const beforeCreated = fake.calls.setEnabled.length;
    handlers["agent/created"]({ agent: makeAgent("exec-root", "cohub-subagent-write") });
    handlers["agent/created"]({ agent: makeAgent("plain-root", "code") });
    await new Promise((resolve) => setTimeout(resolve, 10));
    check("子代理 / 非纯调度 preset 不开启", fake.calls.setEnabled.length === beforeCreated);
    const already = makeAgent("already-root", "co-orchestrator");
    fake.enabled.add("already-root");
    handlers["agent/created"]({ agent: already });
    await new Promise((resolve) => setTimeout(resolve, 10));
    check("已开启的 agent 不重复调用 setEnabled", fake.calls.setEnabled.length === beforeCreated);
    // 模拟宿主切到主代理 preset：事件载荷类型 agent-preset/selected（session, event）
    const switched = makeAgent("switch-root", "code");
    const live2 = [switched];
    const ctx3: any = {
      logger: { warn: () => {}, info: () => {} },
      get(name: string) {
        if (name === "agentTeams") return fake.service;
        if (name === "agents") return { list: () => live2 };
        return undefined;
      },
      on(event: string, handler: any) {
        handlers[event] = handler;
        return () => { if (handlers[event] === handler) delete handlers[event]; };
      },
    };
    const dispose2 = installAgentTeamsAutoEnable(ctx3, () => ({ teams: [] }));
    switched.ctx.get = (name: string) => name === "agentPresets" ? { composedPreset: () => "code" } : undefined;
    handlers["agent/created"]?.({ agent: switched });
    await new Promise((resolve) => setTimeout(resolve, 10));
    check("切 preset 前未开启", !fake.enabled.has("switch-root"));
    switched.ctx.get = (name: string) => name === "agentPresets" ? { composedPreset: () => "co-orchestrator" } : undefined;
    handlers["session/event"]?.({ id: "switch-root" }, { type: "agent-preset/selected" });
    await waitFor(() => fake.enabled.has("switch-root"));
    check("session/event 切到主代理 preset → 开启 Team", fake.enabled.has("switch-root"));
    // 用户手动关闭：只发 team/mode 或无关事件不得重开
    fake.enabled.delete("switch-root");
    const countAfterSwitch = fake.calls.setEnabled.length;
    handlers["session/event"]?.({ id: "switch-root" }, { type: "team/mode" });
    handlers["session/event"]?.({ id: "switch-root" }, { type: "message/created" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    check("用户关闭后无关事件不重开 Team", !fake.enabled.has("switch-root") && fake.calls.setEnabled.length === countAfterSwitch);
    dispose2();
    const disposedEvent = handlers["session/event"];
    if (typeof disposedEvent === "function") disposedEvent({ id: "switch-root" }, { type: "agent-preset/selected" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    check("dispose 后监听注销/不再开启", fake.calls.setEnabled.length === countAfterSwitch);
    void dispose;
    // setEnabled 抛错：warn 且不抛
    const failFake = createFakeTeam({ enabled: false, setEnabledThrows: new Error("denied") });
    const failWarnings: string[] = [];
    const failHandlers: Record<string, any> = {};
    const failCtx: any = { logger: { warn: (m: string) => failWarnings.push(String(m)), info: () => {} }, get(name: string) { return name === "agentTeams" ? failFake.service : name === "agents" ? { list: () => [] } : undefined; }, on: (event: string, handler: any) => { failHandlers[event] = handler; return () => {}; } };
    installAgentTeamsAutoEnable(failCtx, () => ({ teams: [] }));
    failHandlers["agent/created"]({ agent: makeAgent("fail-root", "co-orchestrator") });
    await waitFor(() => failWarnings.length > 0);
    check("setEnabled 失败 → warn 且不抛出", failWarnings.some((w) => w.includes("自动开启 Team 模式失败")));
    const noop = installAgentTeamsAutoEnable({}, () => ({ teams: [] }));
    check("服务或事件源缺失 → 返回空 disposer", typeof noop === "function" && typeof noop() === "undefined");
    // 服务晚于插件就绪（宿主插件加载顺序不定）：安装后再出现 agentTeams 仍能自动开启
    const lateFake = createFakeTeam({ enabled: false });
    const lateHandlers: Record<string, any> = {};
    const lateAgents: any[] = [];
    let lateService: any = undefined;
    const lateCtx: any = {
      logger: { warn: () => {}, info: () => {} },
      get(name: string) {
        if (name === "agentTeams") return lateService;
        if (name === "agents") return { list: () => lateAgents };
        return undefined;
      },
      on(event: string, handler: any) { lateHandlers[event] = handler; return () => { if (lateHandlers[event] === handler) delete lateHandlers[event]; }; },
    };
    const disposeLate = installAgentTeamsAutoEnable(lateCtx, () => ({ teams: [] }));
    const lateRoot = makeAgent("late-root", "co-orchestrator");
    lateAgents.push(lateRoot);
    lateHandlers["agent/created"]?.({ agent: lateRoot });
    await new Promise((resolve) => setTimeout(resolve, 10));
    check("agentTeams 服务尚未就绪时不抛错也不开启", !lateFake.enabled.has("late-root") && lateFake.calls.setEnabled.length === 0);
    lateService = lateFake.service;
    lateHandlers["agent/created"]?.({ agent: lateRoot });
    await waitFor(() => lateFake.enabled.has("late-root"));
    check("agentTeams 服务就绪后由后续事件触发开启", lateFake.enabled.has("late-root") && lateFake.calls.setEnabled.length === 1);
    // 服务晚就绪且此后再无 agent/created 或 preset 事件：靠 Cordis internal/service 广播补扫
    const serviceLateFake = createFakeTeam({ enabled: false });
    const serviceLateHandlers: Record<string, any> = {};
    const serviceLateAgents: any[] = [];
    let serviceLateValue: any = undefined;
    const serviceLateCtx: any = {
      logger: { warn: () => {}, info: () => {} },
      get(name: string) {
        if (name === "agentTeams") return serviceLateValue;
        if (name === "agents") return { list: () => serviceLateAgents };
        return undefined;
      },
      on(event: string, handler: any) { serviceLateHandlers[event] = handler; return () => { if (serviceLateHandlers[event] === handler) delete serviceLateHandlers[event]; }; },
    };
    installAgentTeamsAutoEnable(serviceLateCtx, () => ({ teams: [] }));
    serviceLateAgents.push(makeAgent("svc-late-root", "co-orchestrator"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    check("安装时服务缺失 → 存量根会话暂不开启", !serviceLateFake.enabled.has("svc-late-root"));
    serviceLateValue = serviceLateFake.service;
    serviceLateHandlers["internal/service"]?.("agentTeams", serviceLateFake.service);
    await waitFor(() => serviceLateFake.enabled.has("svc-late-root"));
    check("服务就绪广播 internal/service → 无新事件也补扫开启", serviceLateFake.enabled.has("svc-late-root") && serviceLateFake.calls.setEnabled.length === 1);
    disposeLate();
  }

  // ── 用例 8：delegate_batch 接线 ──────────────────────────────────────
  group("用例 8：delegate_batch 自动登记共享任务");
  {
    const prompts: string[] = [];
    const started: any[] = [];
    const calls: any = { create: [], onBound: [], onSettled: [], discard: [] };
    const bridgeStub: any = {
      async create(caller: any, request: any) { calls.create.push({ caller, request }); return { id: "tt-batch" }; },
      onBound(caller: any, taskId: string, child: string) { calls.onBound.push({ caller, taskId, child }); },
      onSettled(caller: any, taskId: string, outcome: any) { calls.onSettled.push({ caller, taskId, outcome }); },
      discard(caller: any, taskId: string) { calls.discard.push({ caller, taskId }); },
      async flush() {},
    };
    const jobs = {
      start(spec: any) {
        const record: any = { spec };
        const handle = spec.run();
        record.done = handle.done;
        record.cancel = handle.cancel;
        started.push(record);
        return "job-" + started.length;
      },
    };
    const ctx: any = {
      logger: { info: () => {}, warn: () => {} },
      llm: { listProviders: () => [], models: () => [], listModels: async () => [] },
      get() { return undefined; },
      subagents: {
        async startActivation(spec: any) {
          if (!spec?.parent || !spec?.prompt) throw new Error("startActivation spec 必须双写顶层 parent/prompt");
          prompts.push((Array.isArray(spec.prompt) ? spec.prompt : []).map((b: any) => String(b?.text ?? "")).join("\n"));
          return { id: "child-1", childId: "child-1", messageId: "msg-1", result: Promise.resolve({ output: [{ type: "text", text: "DONE" }], stopReason: "completed" }), async dispose() {} };
        },
      },
    };
    const agent: any = { id: "lead-root", ctx: { get(name: string) { return name === "jobs" ? jobs : undefined; } }, session: { header: { delegationDepth: 0, id: "lead-root" } } };
    const exec: any = { agent, signal: new AbortController().signal, onBatchEvents: () => {}, deferContext: () => {} };
    const tool: any = createDelegateBatchTool(ctx, () => [], { teamTasks: bridgeStub });
    const text = await tool.execute({ tasks: [{ id: "t1", skill: "co-fixer", prompt: "修复问题" }] }, exec);
    check("delegate_batch 仍然立即返回后台提交回执", typeof text === "string" && text.includes("job-1"));
    check("create 收到正确的 caller 与 subject/description", calls.create.length === 1 && calls.create[0].caller === agent && calls.create[0].request.subject === "[CoHub] co-fixer · t1" && calls.create[0].request.description.includes("修复问题"));
    const done = await started[0].done;
    check("子代理提示词保留原文并追加共享任务指引", prompts.length === 1 && prompts[0].includes("修复问题") && prompts[0].includes("【DSH 共享任务】") && prompts[0].includes("tt-batch"));
    check("子代理绑定时上报 onBound(child-1)", calls.onBound.length === 1 && calls.onBound[0].taskId === "tt-batch" && calls.onBound[0].child === "child-1");
    check("job 完成后上报 onSettled completed", done?.status === "completed" && calls.onSettled.length === 1 && calls.onSettled[0].taskId === "tt-batch" && calls.onSettled[0].outcome?.status === "completed");
    check("成功提交不调用 discard", calls.discard.length === 0);
  }

  // ── 用例 8b：提交失败 / 创建失败时的共享任务兜底 ───────────────────
  group("用例 8b：delegate_batch 失败分支的共享任务清理与降级");
  {
    const makeCtx = (jobs: any, prompts: string[]) => {
      const ctx: any = {
        logger: { info: () => {}, warn: () => {} },
        llm: { listProviders: () => [], models: () => [], listModels: async () => [] },
        get() { return undefined; },
        subagents: {
          async startActivation(spec: any) {
            prompts.push((Array.isArray(spec.prompt) ? spec.prompt : []).map((b: any) => String(b?.text ?? "")).join("\n"));
            return { id: "child-x", result: Promise.resolve({ output: [{ type: "text", text: "DONE" }], stopReason: "completed" }), async dispose() {} };
          },
        },
      };
      const agent: any = { id: "lead-root", ctx: { get(name: string) { return name === "jobs" ? jobs : undefined; } }, session: { header: { delegationDepth: 0, id: "lead-root" } } };
      const exec: any = { agent, signal: new AbortController().signal, onBatchEvents: () => {}, deferContext: () => {} };
      return { ctx, agent, exec };
    };
    const makeBridge = (calls: any, createThrows = false): any => ({
      async create() { if (createThrows) throw new Error("boom"); calls.create += 1; return { id: "tt-fail" }; },
      onBound() { calls.onBound += 1; },
      onSettled() { calls.onSettled += 1; },
      discard(caller: any, taskId: string) { calls.discard.push({ caller, taskId }); },
      async flush() {},
    });
    // ① jobs.start 抛错 → discard 共享任务草稿，调用不抛
    {
      const prompts: string[] = [];
      const calls: any = { create: 0, onBound: 0, onSettled: 0, discard: [] };
      const jobs = { start() { throw new Error("capacity full"); } };
      const { ctx, exec } = makeCtx(jobs, prompts);
      const tool: any = createDelegateBatchTool(ctx, () => [], { teamTasks: makeBridge(calls) });
      let rejected = false;
      let out = "";
      try { out = await tool.execute({ tasks: [{ id: "t1", skill: "co-fixer", prompt: "任务" }] }, exec); } catch { rejected = true; }
      await new Promise((resolve) => setTimeout(resolve, 10));
      check("jobs.start 抛错 → 回执正常返回且 discard 共享任务", !rejected && typeof out === "string" && calls.discard.length === 1 && calls.discard[0].taskId === "tt-fail");
      check("jobs.start 抛错 → 不上报 onBound / onSettled", calls.onBound === 0 && calls.onSettled === 0);
    }
    // ② jobs.start 未返回 jobId → discard 共享任务
    {
      const prompts: string[] = [];
      const calls: any = { create: 0, onBound: 0, onSettled: 0, discard: [] };
      const jobs = { start() { return undefined; } };
      const { ctx, exec } = makeCtx(jobs, prompts);
      const tool: any = createDelegateBatchTool(ctx, () => [], { teamTasks: makeBridge(calls) });
      let rejected = false;
      try { await tool.execute({ tasks: [{ id: "t1", skill: "co-fixer", prompt: "任务" }] }, exec); } catch { rejected = true; }
      await new Promise((resolve) => setTimeout(resolve, 10));
      check("jobs.start 无 jobId → 回执正常返回且 discard 共享任务", !rejected && calls.discard.length === 1 && calls.discard[0].taskId === "tt-fail");
    }
    // ③ 创建共享任务抛错 → 仍正常派发，不追加指引，不 discard
    {
      const prompts: string[] = [];
      const calls: any = { create: 0, onBound: 0, onSettled: 0, discard: [] };
      let resolveDone: any;
      const started: any[] = [];
      const jobs = {
        start(spec: any) {
          const rec: any = { done: spec.run().done };
          started.push(rec);
          return "job-ok";
        },
      };
      const { ctx, exec } = makeCtx(jobs, prompts);
      const tool: any = createDelegateBatchTool(ctx, () => [], { teamTasks: makeBridge(calls, true) });
      const text = await tool.execute({ tasks: [{ id: "t1", skill: "co-fixer", prompt: "任务" }] }, exec);
      await started[0]?.done;
      check("共享任务创建抛错 → 正常提交且提示词不追加指引", text.includes("job-ok") && prompts.length > 0 && !prompts[0].includes("【DSH 共享任务】"));
      check("共享任务创建抛错 → 不调用 discard", calls.discard.length === 0);
      void resolveDone;
    }
  }

  // ── 用例 9：delegate_batch 在无桥接时保持原行为 ──────────────────────
  group("用例 9：teamTasks 缺省不影响既有派发");
  {
    const prompts: string[] = [];
    const started: any[] = [];
    const jobs2 = { start(spec: any) { const rec: any = { done: spec.run().done }; started.push(rec); return "job-1"; } };
    const ctx: any = {
      logger: { info: () => {}, warn: () => {} },
      llm: { listProviders: () => [], models: () => [], listModels: async () => [] },
      get() { return undefined; },
      subagents: { async startActivation(spec: any) { prompts.push((Array.isArray(spec.prompt) ? spec.prompt : []).map((b: any) => String(b?.text ?? "")).join("\n")); return { id: "child-1", result: Promise.resolve({ output: [{ type: "text", text: "DONE" }], stopReason: "completed" }), async dispose() {} }; } },
    };
    const agent: any = { id: "lead-root", ctx: { get(name: string) { return name === "jobs" ? jobs2 : undefined; } }, session: { header: { delegationDepth: 0, id: "lead-root" } } };
    const exec: any = { agent, signal: new AbortController().signal, onBatchEvents: () => {}, deferContext: () => {} };
    const tool: any = createDelegateBatchTool(ctx, () => [], {});
    const text = await tool.execute({ tasks: [{ id: "t1", skill: "co-fixer", prompt: "普通任务" }] }, exec);
    const done = await started[0].done;
    check("未注入 teamTasks 时仍正常提交与完成", text.includes("job-1") && done?.status === "completed");
    check("未注入 teamTasks 时不追加共享任务指引", prompts.length === 1 && prompts[0].includes("普通任务") && !prompts[0].includes("【DSH 共享任务】"));
  }

  console.log("");
  console.log(`===== 汇总：PASS ${pass}，FAIL ${fail}（共 ${pass + fail} 个用例） =====`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((error) => { console.error(error); process.exit(1); });
