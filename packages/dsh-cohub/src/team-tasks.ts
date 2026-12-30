// dsh-cohub/src/team-tasks.ts —— CoHub 与 DSH Agent Teams 共享任务板的自动桥接
//
// 职责：
//   ① 自动开启：CoHub 纯调度主代理（co-orchestrator 等）创建/切入时自动打开本会话树的
//      Team 模式，让 team_task_* 工具与 team:policy 出现；用户手动关闭后不会强行重开。
//   ② delegate_batch 派发联动：每个成功进入后台的任务自动创建一条 DSH 共享任务；
//      子代理启动后自动改派给它（reassign，任务变为 in_progress + owner=子代理），
//      任务完成时自动 complete，失败/取消/超时自动 release 并追加失败说明。
//
// 边界：Agent Teams 是宿主可选服务（0.4.0-rc.2 起）。所有读取都是探测式，服务缺失 /
// 旧宿主 / 未启用 Team / 调用失败一律静默降级为无共享任务，绝不影响 CoHub 既有派发。
import { isLeadPresetId } from "./lead-guard.ts";
import { isSubagentSession, readComposedPresetId } from "./agent-scope.ts";

/** 共享任务引用（仅需 id，revision 每次从服务现读） */
export interface TeamTaskRef { id: string }

/** 委派终态映射到共享任务汇报状态 */
export type SharedTaskOutcomeStatus = "completed" | "failed" | "killed" | "timeout";

export interface DelegateTeamTasksBridge {
  /** 在 Team 已开启时为本次委派创建一条 unowned pending 共享任务；服务缺失/未开启/失败返回 undefined */
  create(caller: any, request: { subject: string; description: string }): Promise<TeamTaskRef | undefined>;
  /** 子代理绑定后（异步串行）把共享任务改派给它；已删除/已完成或失败时静默跳过 */
  onBound(caller: any, taskId: string, childSessionId: string): void;
  /** 委派结算后（异步串行）更新共享任务：completed → complete；其它 → release/reopen + 追加说明 */
  onSettled(caller: any, taskId: string, outcome: { status: SharedTaskOutcomeStatus; detail?: string }): void;
  /** 任务未提交（jobs.start 失败）时尽力移除刚创建的共享任务 */
  discard(caller: any, taskId: string): void;
  /** 等待当前所有异步任务操作完成（测试 / 卸载收口用） */
  flush(): Promise<void>;
}

/** 读取宿主服务：reflect -> get -> 直属性，全部吞错；服务不存在返回 undefined */
function readService(ctx: any, name: string): any {
  const readers = [
    () => ctx?.reflect?.get?.(name, false),
    () => (typeof ctx?.get === "function" ? ctx.get(name) : undefined),
    () => ctx?.[name],
  ];
  for (const read of readers) {
    try {
      const value = read();
      if (value !== undefined && value !== null) return value;
    } catch { /* 换下一个读取途径 */ }
  }
  return undefined;
}

function listLiveAgents(service: any): any[] {
  if (service === undefined || service === null) return [];
  try {
    const raw = typeof service.list === "function" ? service.list() : undefined;
    if (!Array.isArray(raw)) return [];
    return raw.filter((agent: any) => agent !== null && typeof agent === "object");
  } catch {
    return [];
  }
}

function matchesSessionId(agent: any, sessionId: string): boolean {
  return agent?.id === sessionId
    || agent?.session?.id === sessionId
    || agent?.session?.header?.id === sessionId;
}

function readEventType(value: any): string {
  return typeof value?.type === "string" ? value.type : "";
}

function readSessionId(value: any): string | undefined {
  const candidates = [value?.id, value?.header?.id, value?.sessionId, value?.session?.id];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

/** 与 lead-guard 同口径解析宿主换 preset 事件（agent-preset/selected 载荷类型） */
function parsePresetSelectedEvent(args: any[]): { sessionId?: string } | undefined {
  const [first, second] = args;
  if (first !== null && typeof first === "object" && second !== null && typeof second === "object") {
    if (readEventType(second) !== "agent-preset/selected") return undefined;
    return { sessionId: readSessionId(first) ?? readSessionId(second) };
  }
  if (first === null || typeof first !== "object") return undefined;
  const nested = first.event ?? first.payload;
  const type = readEventType(nested).length === 0 ? readEventType(first) : readEventType(nested);
  if (type !== "agent-preset/selected") return undefined;
  return { sessionId: readSessionId(first) ?? readSessionId(nested) };
}

/** 解析 caller 的 session id（宽泛宿主形态） */
function callerSessionId(caller: any): string | undefined {
  const candidates = [caller?.id, caller?.session?.header?.id, caller?.session?.id];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

function errorCode(error: any): string {
  const code = error?.code;
  return typeof code === "string" ? code : "";
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)) + "…";
}

/** 共享任务 subject（≤200 字符，服务端硬上限） */
export function buildSharedTaskSubject(skillName: string, taskId: string): string {
  const subject = "[CoHub] " + skillName + " · " + taskId;
  return clip(subject, 200);
}

/** 共享任务 description（≤16384 字符，保留 skill/taskId 元信息与完整任务正文的前段） */
export function buildSharedTaskDescription(input: { skillName: string; taskId: string; prompt: string; batchId?: string }): string {
  const header = [
    "CoHub delegate_batch 委派任务",
    "角色：" + input.skillName,
    "任务 id：" + input.taskId,
    ...(input.batchId === undefined ? [] : ["批次 id：" + input.batchId]),
    "---",
  ].join("\n");
  const body = input.prompt.trim().length === 0 ? "(无任务正文)" : input.prompt;
  return clip(header + "\n" + body, 16384);
}

/** 追加到子代理任务提示词末尾的共享任务协作指引（原提示词不变，仅在末尾追加短段） */
export function appendSharedTaskGuidance(prompt: string, taskId: string): string {
  const guidance = [
    "",
    "【DSH 共享任务】本次委派已登记为共享任务 " + taskId + "（Agent Teams）。",
    "- 启动后先用 team_task_get 读取该任务与最新 revision；若任务尚未分配给你（owner 为空），用 team_task_update action=claim 认领。",
    "- 执行中可用 team_task_update action=edit 追加关键进展；完成后先 team_task_get 取最新 revision，再以 team_task_update action=complete 标记完成。",
    "- 如果当前会话没有 team_task_* 工具（Team 模式未开启或宿主版本不支持），忽略本段，按原要求直接汇报结果。",
  ].join("\n");
  return prompt + guidance;
}

/**
 * 创建共享任务桥接器。
 * 每个 taskId 的操作串行执行，避免 bind/settle 竞争同一 revision；CAS 冲突自动重读重试一次。
 */
export function createTeamTasksBridge(ctx: any, logger: any = ctx?.logger): DelegateTeamTasksBridge {
  const chains = new Map<string, Promise<void>>();
  const warned = new Set<string>();
  const warnOnce = (key: string, message: string): void => {
    if (warned.has(key)) return;
    warned.add(key);
    try { logger?.warn?.("[cohub team-tasks] " + message); } catch { /* 忽略 */ }
  };

  const service = (): any => {
    const svc = readService(ctx, "agentTeams");
    if (svc === undefined) return undefined;
    if (typeof svc.createTask !== "function" || typeof svc.updateTask !== "function" || typeof svc.getTask !== "function") return undefined;
    return svc;
  };

  /**
   * 取当前存活的调用方 agent：Agent Teams 的 rootOf 要求 caller 是同 id 的 live 实例；
   * 后台任务可能跨轮执行，原 parent 句柄可能已被同会话的新实例替换（或会话暂离线）。
   * 宿主没有 agents 服务（测试桩/极简宿主）时原样返回；明确离线时返回 undefined 跳过更新。
   */
  const resolveCaller = (caller: any): any => {
    if (caller === null || typeof caller !== "object") return undefined;
    const agents = readService(ctx, "agents");
    if (agents === undefined || agents === null) return caller;
    const id = typeof caller.id === "string" ? caller.id : "";
    try {
      const live = id.length > 0 && typeof agents.get === "function" ? agents.get(id) : undefined;
      if (live !== undefined && live !== null) return live;
    } catch { /* 走 list 兜底 */ }
    try {
      const live = listLiveAgents(agents);
      const sid = caller?.session?.header?.id ?? caller?.session?.id;
      const found = live.find((agent) => agent === caller
        || (id.length > 0 && agent?.id === id)
        || (typeof sid === "string" && sid.length > 0 && matchesSessionId(agent, sid)));
      if (found !== undefined) return found;
    } catch { /* 忽略 */ }
    return undefined;
  };

  const getView = async (caller: any, taskId: string): Promise<any> => {
    const svc = service();
    if (svc === undefined) return undefined;
    try { return await svc.getTask(caller, taskId); } catch (error) {
      if (errorCode(error) === "TEAM_TASK_NOT_FOUND") return undefined;
      throw error;
    }
  };

  /** CAS 更新：读取最新 revision → 由 buildRequest 决定动作（返回 null 表示无需动作）；STALE / 持久化未确认均重读后重试至多 2 次 */
  const update = async (caller: any, taskId: string, buildRequest: (view: any) => any): Promise<any> => {
    const svc = service();
    if (svc === undefined) return undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const view = await getView(caller, taskId);
      if (view === undefined || view?.status === "deleted") return view;
      const request = buildRequest(view);
      if (request === null || request === undefined) return view;
      try {
        await svc.updateTask(caller, { taskId, expectedRevision: view.revision, ...request });
        return (await getView(caller, taskId)) ?? view;
      } catch (error) {
        const code = errorCode(error);
        if (attempt < 2 && (code === "TEAM_TASK_STALE_REVISION" || code === "TEAM_TASK_PERSISTENCE_UNCONFIRMED")) continue;
        throw error;
      }
    }
    return undefined;
  };

  const enqueue = (taskId: string, label: string, op: () => Promise<void>): void => {
    const prev = chains.get(taskId) ?? Promise.resolve();
    const next = prev.catch(() => { /* 前序失败不阻断后续 */ }).then(op).catch((error: any) => {
      warnOnce(label + ":" + taskId + ":" + errorCode(error), label + " 失败（已忽略）：" + (error instanceof Error ? error.message : String(error)));
    }).finally(() => {
      if (chains.get(taskId) === next) chains.delete(taskId);
    });
    chains.set(taskId, next);
  };

  const appendNote = async (caller: any, taskId: string, note: string): Promise<void> => {
    await update(caller, taskId, (view: any) => {
      const current = typeof view?.description === "string" ? view.description : "";
      // 说明追加在末尾：正文已达上限时裁掉正文尾部给说明让位，而不是把说明本身截没
      const room = 16384 - note.length;
      const base = current.length <= room ? current : clip(current, Math.max(0, room));
      const next = base + note;
      if (next === current) return null;
      return { action: "edit", description: next };
    });
  };

  return {
    async create(caller, request) {
      const svc = service();
      if (svc === undefined) return undefined;
      const liveCaller = resolveCaller(caller);
      if (liveCaller === undefined) return undefined;
      try {
        if (typeof svc.isEnabled === "function" && svc.isEnabled(liveCaller) !== true) return undefined;
      } catch {
        return undefined;
      }
      const subject = clip(typeof request?.subject === "string" ? request.subject.trim() : "", 200);
      const description = clip(typeof request?.description === "string" ? request.description : "", 16384);
      if (subject.length === 0 || description.trim().length === 0) return undefined;
      try {
        const view = await svc.createTask(liveCaller, { subject, description });
        const id = typeof view?.id === "string" && view.id.length > 0 ? view.id : undefined;
        return id === undefined ? undefined : { id };
      } catch (error) {
        warnOnce("create:" + errorCode(error), "创建共享任务失败（已忽略）：" + (error instanceof Error ? error.message : String(error)));
        return undefined;
      }
    },

    onBound(caller, taskId, childSessionId) {
      if (typeof taskId !== "string" || taskId.length === 0) return;
      if (typeof childSessionId !== "string" || childSessionId.length === 0) return;
      enqueue(taskId, "bind", async () => {
        const liveCaller = resolveCaller(caller);
        if (liveCaller === undefined) { warnOnce("caller-offline", "调用方会话当前不在线，跳过共享任务改派（任务保留在任务板）"); return; }
        await update(liveCaller, taskId, (view: any) => {
          if (view?.status !== "pending" && view?.status !== "in_progress") return null;
          if (view?.ownerId === childSessionId) return null;
          if (view?.ready !== true) return null;
          return { action: "reassign", owner: childSessionId };
        });
      });
    },

    onSettled(caller, taskId, outcome) {
      if (typeof taskId !== "string" || taskId.length === 0) return;
      const status = outcome?.status ?? "failed";
      const detail = typeof outcome?.detail === "string" ? outcome.detail.replace(/\s+/g, " ").trim() : "";
      enqueue(taskId, "settle", async () => {
        const liveCaller = resolveCaller(caller);
        if (liveCaller === undefined) { warnOnce("caller-offline", "调用方会话当前不在线，跳过共享任务结算（任务保留在任务板）"); return; }
        const activeCaller = liveCaller;
        if (status === "completed") {
          const first = await getView(activeCaller, taskId);
          if (first === undefined || first?.status === "deleted" || first?.status === "completed") return;
          if (first.status === "pending") {
            if (first.ready !== true) {
              await appendNote(activeCaller, taskId, "\n\n[CoHub] 委派已执行完成，但共享任务存在未完成依赖，无法标记完成。");
              return;
            }
            const callerId = callerSessionId(activeCaller);
            const claimed = await update(activeCaller, taskId, (view: any) => {
              if (view?.status !== "pending" || view?.ready !== true) return null;
              if (view?.ownerId !== undefined && view.ownerId !== callerId && callerId !== undefined) {
                return { action: "reassign", owner: callerId };
              }
              return { action: "claim" };
            });
            if (!claimed || claimed.status !== "in_progress") return;
          }
          await update(activeCaller, taskId, (view: any) => view?.status === "in_progress" ? { action: "complete" } : null);
          return;
        }
        // failed / killed / timeout：确保任务回到 pending 并追加未完成说明（保留失败原因供重派者查看）
        const first = await getView(activeCaller, taskId);
        if (first === undefined || first?.status === "deleted") return;
        if (first.status === "completed") {
          await update(activeCaller, taskId, (view: any) => view?.status === "completed" ? { action: "reopen" } : null);
        } else if (first.status === "in_progress") {
          await update(activeCaller, taskId, (view: any) => view?.status === "in_progress" ? { action: "release" } : null);
        }
        const label = status === "killed" ? "已取消" : status === "timeout" ? "超时" : "未完成";
        const suffix = detail.length > 0 ? "：" + clip(detail, 400) : "";
        await appendNote(activeCaller, taskId, "\n\n[CoHub] 本次委派" + label + suffix);
      });
    },

    discard(caller, taskId) {
      if (typeof taskId !== "string" || taskId.length === 0) return;
      enqueue(taskId, "discard", async () => {
        try {
          const liveCaller = resolveCaller(caller);
          if (liveCaller === undefined) return;
          await update(liveCaller, taskId, (view: any) => {
            if (view?.status === "deleted") return null;
            return { action: "delete" };
          });
        } catch (error) {
          warnOnce("discard:" + errorCode(error), "移除共享任务失败（已忽略，任务保留在任务板）：" + (error instanceof Error ? error.message : String(error)));
        }
      });
    },

    async flush() {
      // 队列可能在 flush 期间继续入队，循环直到稳定（有界）
      for (let round = 0; round < 8; round += 1) {
        const pending = [...chains.values()];
        if (pending.length === 0) return;
        await Promise.allSettled(pending);
      }
    },
  };
}

/**
 * 自动开启 CoHub 主代理会话的 Team 模式。
 * 仅当 agent 是 root 且当前组合 preset 属于纯调度主代理、Team 服务可用且当前为关闭状态时调用
 * setEnabled(agent, true)。不监听 team/mode，因此用户手动关闭后不会被重新打开；
 * 仅在 agent 创建、切回主代理 preset、插件热挂载存量扫描时触发。
 */
export function installAgentTeamsAutoEnable(ctx: any, readSnapshot: () => any): () => void {
  if (typeof ctx?.on !== "function") return () => {};
  const logger = ctx?.logger;
  const inFlight = new WeakMap<object, Promise<void>>();
  // 服务可能晚于本插件就绪（宿主插件加载顺序不定）：每次现读，缺失时静默跳过，
  // 后续 agent/created、换 preset 或热挂扫描只要服务已就绪就能补上。
  const teamService = (): any => {
    const team = readService(ctx, "agentTeams");
    if (team === undefined || team === null) return undefined;
    if (typeof team.setEnabled !== "function" || typeof team.isEnabled !== "function") return undefined;
    return team;
  };

  const ensure = (agent: any): void => {
    if (agent === null || typeof agent !== "object") return;
    if (isSubagentSession(agent)) return;
    const team = teamService();
    if (team === undefined) return;
    try {
      if (!isLeadPresetId(readComposedPresetId(ctx, agent), readSnapshot())) return;
      if (team.isEnabled(agent) === true) return;
    } catch { return; }
    if (inFlight.has(agent)) return;
    const pending = Promise.resolve().then(async () => {
      try {
        const current = teamService();
        if (current !== undefined && current.isEnabled(agent) !== true) await current.setEnabled(agent, true);
      } catch (error) {
        try { logger?.warn?.("[cohub team-tasks] 自动开启 Team 模式失败（已忽略）：" + (error instanceof Error ? error.message : String(error))); } catch { /* 忽略 */ }
      } finally {
        inFlight.delete(agent);
      }
    });
    inFlight.set(agent, pending);
  };

  const onCreated = (payload: any): void => { ensure(payload?.agent ?? payload); };
  // 服务晚就绪兜底：Cordis 在服务绑定刷新时广播 internal/service，收到 agentTeams 后扫描现存根会话
  const onService = (...args: any[]): void => {
    const name = typeof args[0] === "string" ? args[0] : args[1]?.name;
    if (name !== "agentTeams") return;
    for (const agent of listLiveAgents(readService(ctx, "agents"))) ensure(agent);
  };
  const onSessionEvent = (...args: any[]): void => {
    const parsed = parsePresetSelectedEvent(args);
    if (parsed === undefined) return;
    const live = listLiveAgents(readService(ctx, "agents"));
    if (live.length === 0) return;
    const sid = parsed.sessionId;
    const targets = sid === undefined ? live : live.filter((agent) => matchesSessionId(agent, sid));
    for (const target of targets) ensure(target);
  };
  let offCreated: any;
  let offSelected: any;
  let offService: any;
  try { offCreated = ctx.on("agent/created", onCreated); } catch { offCreated = undefined; }
  try { offSelected = ctx.on("session/event", onSessionEvent); } catch { offSelected = undefined; }
  try { offService = ctx.on("internal/service", onService); } catch { offService = undefined; }
  for (const agent of listLiveAgents(readService(ctx, "agents"))) ensure(agent);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const off of [offCreated, offSelected, offService]) {
      try { if (typeof off === "function") off(); } catch { /* 忽略 */ }
    }
  };
}
