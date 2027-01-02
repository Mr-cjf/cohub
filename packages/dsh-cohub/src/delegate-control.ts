// src/delegate-control.ts —— `delegate_control` 工具面（后台任务发现 / 查询 / 控制）。
//
// 定位：
//   · 只做「工具面 + 授权 + 结果成形」；真正的状态机 / 能力门控 / 取消结算全部在
//     background-tasks.ts（cohubBackgroundTasks 服务）与 native-capabilities.ts 中，本文件不重复实现，
//     也不改动服务的权限模型（服务层只认 actorSessionId === ownerSessionId）。
//   · 工具名 `delegate_control`（下划线，DSH 工具命名惯例）；单工具多 action：
//     list / status / result / steer / pause / resume / cancel（cancel 含整批 batchId 与成员 batchId+itemId）。
//   · 不暴露 releaseSession（会话释放是插件/宿主生命周期职责，不给模型调用）。
//   · 默认常驻可用（0.17.0 起无任何配置开关）：工具始终全局注册（保证 lead-guard 的
//     tools.restrict 白名单名校验通过、不会因未知名字被静默收窄），仅对**非子代理会话**
//     （主代理 / 纯调度 lead）可见与可执行；子代理会话一律不可见（roles.ts 的
//     READ_ONLY_DENY / WRITE_DENY 也同时 deny 了该名字，双保险）。
//
// 授权（工具层；服务层只认 owner）：
//   · 调用方身份只来自当前执行上下文 `resolveJobOwnerId(exec.agent)`（= 真实宿主里的 agent.id = SessionId），
//     绝不接受模型参数里自报的 actorSessionId / ownerSessionId。
//   · 任务 owner：caller.id === snapshot.ownerSessionId → 直接放行，以 ownerSessionId 作为 actorSessionId
//     调用服务方法（不是伪造：这正是服务层要求的任务 owner 身份）。
//   · 存活祖先：caller 不是 owner 时，必须同时满足
//       ① `agents.get(caller.id) === exec.agent`（调用方是当前存活的那个确切 agent 实例）；
//       ② 从任务 owner 的存活 agent（`agents.get(ownerSessionId)`）沿 `session.header.parentSession`
//          逐级 `agents.get(parentSession)` 向上走，能走到与 exec.agent **同一个对象**（exact identity）。
//     链路断开 / 出现环 / 超深 / agents 服务缺失 → 不认为存在存活祖先关系 → UNAUTHORIZED（fail-closed）。
//     通过后以任务 ownerSessionId 调用服务（服务层只认 owner，工具层已完成「受理人可为存活祖先」的授权）。
//   · 整批 / 成员取消（cancelBatch）只允许任务 owner 会话发起（祖先不代取消整批），与 co-oracle 审查结论一致。
//   · 不存在 → NOT_FOUND；已终态 → TERMINAL（由服务给出，或取消一个全终态批次时由工具给出）。
//
// 按需查看（不依赖任何未验证的宿主钩子、不与批 3 background-notice 重复）：
//   · list / status 按需调用（找回 taskId / 核实控制结果时）；不要求每轮先 list，也不常驻注入任何上下文文本。
//   · 通知已内联完整正文时直接使用；缺正文才按 jobId 用 job_output 非阻塞读一次。
//   · result 只对被裁剪的受管任务按需读取（taskId / jobId）：仅 completed 任务、仅 owner 或当前真实存活祖先；
//     不接受 path / locator 等文件定位参数；按 UTF-8 字节 offset / limit 小段读取（长正文靠 nextOffset 分页续读），
//     无可读结果或过期时只给简明失败，不透出底层错误与文件路径。list / status 不触发任何结果读取。
//   · list 以服务为唯一数据源，按「owner 或存活祖先」过滤可见任务；普通 list / status 与成功控制结果
//     不附整份 gate 或内部 note（不支持的 pause / resume 仅给简短明确原因 + 错误码）。
//
// 能力门控：
//   · pause / resume 不预检、不自行判断，统一交给 background-tasks 服务内的 native-capabilities 门控：
//     不支持时返回 `CAPABILITY_UNAVAILABLE` 与简短原因，绝不宣称已暂停 / 已恢复；steer / cancel 同理透传服务的降级结果。
//   · pause 返回 state=interrupting 时仅说明「暂停申请已登记、尚未确认暂停」；只有 state=paused 才确认已暂停。
//   · 结果保留服务返回的全部字段（含未来服务层可能增加的 cancelFailed / retryable 等），并把
//     cancelFailed / 无法确认成功的取消折算为 ok:false、cancelled:false，不谎报已取消。
import { defineTool } from "@deepseek-ai/dsh-tools";
import { isSubagentSession } from "./agent-scope.ts";
import { resolveJobOwnerId, resolveOwnerSessionId } from "./delegate.ts";
import type { BackgroundTaskSnapshot, BackgroundTasksService } from "./background-tasks.ts";
import type { BackgroundControlRejectCode } from "./native-capabilities.ts";
import type { ContinuationService } from "./continuation-service.ts";
import type { ContinuationRecord } from "./background-continuation.ts";
import {
  HANDOFF_VERDICT_TEXT_MAX_CHARS,
  normalizeHandoffVerdict,
  type HandoffVerdict,
} from "./background-handoff.ts";

/** 工具名（下划线；lead-tool-names.ts / roles.ts / native-capabilities.ts 注释同名）。 */
export const DELEGATE_CONTROL_TOOL = "delegate_control";

/** 工具支持的全部 action（单工具多 action）。 */
export const DELEGATE_CONTROL_ACTIONS = ["list", "status", "result", "steer", "pause", "resume", "cancel"] as const;
export type DelegateControlAction = (typeof DELEGATE_CONTROL_ACTIONS)[number];

/** result 分页参数（UTF-8 字节）：offset 默认 0（非负安全整数）；limit 默认 4096，范围 4..8192。 */
const RESULT_OFFSET_DEFAULT = 0;
const RESULT_LIMIT_DEFAULT = 4096;
const RESULT_LIMIT_MIN = 4;
const RESULT_LIMIT_MAX = 8192;

// ── 小工具 ────────────────────────────────────────────────────────────────────

function textOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

/** 非空字符串 id（trim 后仍非空才视为提供）。 */
function idOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 可选文本参数（原样保留内容，只判断是否为非空字符串）。 */
function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** 从上下文安全取服务：ctx.get → reflect.get → 直接属性（哨兵隔离，不触发 cordis inject 强校验）。 */
function serviceOf(context: any, name: string): any {
  if (context === undefined || context === null) return undefined;
  try {
    if (typeof context.get === "function") {
      const direct = context.get(name);
      if (direct !== undefined && direct !== null) return direct;
    }
  } catch { /* ignore */ }
  try {
    const reflected = context.reflect?.get?.(name, false);
    if (reflected !== undefined && reflected !== null) return reflected;
  } catch { /* ignore */ }
  return undefined;
}

function resolveAgentsService(agent: any, ctx: any): any {
  return serviceOf(agent?.ctx, "agents") ?? serviceOf(ctx, "agents");
}

type AgentsRegistry = { get?(id: string): any; list?(): any };

/**
 * 按 id 取「当前存活」的 agent 实例（与宿主 dsh-subagent 的 `ctx.agents.get(sessionId)` 同一套键：
 * 真实宿主里 agent.id === SessionId；ownerSessionId 即 resolveJobOwnerId(exec.agent) === agent.id）。
 * 仅在 agents.get 不可用或未命中时回退 list() 线性匹配（测试桩 / 兼容实现）。
 */
function liveAgentById(agents: AgentsRegistry | undefined, id: string | undefined): any {
  if (agents === undefined || agents === null || id === undefined) return undefined;
  try {
    if (typeof agents.get === "function") {
      const direct = agents.get(id);
      if (direct !== undefined && direct !== null) return direct;
    }
  } catch { /* ignore */ }
  try {
    if (typeof agents.list === "function") {
      const raw = agents.list();
      const all: any[] = raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : Array.from(raw as Iterable<any>);
      return all.find((item) => item?.id === id || item?.session?.id === id || item?.session?.header?.id === id);
    }
  } catch { /* ignore */ }
  return undefined;
}

interface CallerIdentity {
  readonly agent: any;
  readonly id: string | undefined;
  readonly sessionId: string | undefined;
}

function callerIdentity(exec: any): CallerIdentity {
  const agent = exec?.agent;
  let id: string | undefined;
  try {
    id = resolveJobOwnerId(agent);
  } catch {
    id = typeof agent?.id === "string" && agent.id.length > 0 ? agent.id : undefined;
  }
  let sessionId: string | undefined;
  try {
    sessionId = resolveOwnerSessionId(exec);
  } catch {
    sessionId = undefined;
  }
  if (sessionId === undefined) {
    const header = agent?.session?.header?.id;
    const sid = agent?.session?.id;
    sessionId = typeof header === "string" && header.length > 0 ? header : typeof sid === "string" && sid.length > 0 ? sid : undefined;
  }
  return { agent, id, sessionId };
}

type Access =
  | { readonly ok: true; readonly as: "owner" | "ancestor"; readonly ownerSessionId: string }
  | { readonly ok: false; readonly reason: string };

/**
 * 授权：任务 owner 或「真实存活祖先」会话。
 * batchOwnerOnly=true 时只允许 owner（整批 / 成员取消）。
 */
function authorize(ctx: any, caller: CallerIdentity, snapshot: BackgroundTaskSnapshot, batchOwnerOnly: boolean): Access {
  const owner = snapshot.ownerSessionId;
  if (caller.id !== undefined && caller.id === owner) return { ok: true, as: "owner", ownerSessionId: owner };
  if (batchOwnerOnly) {
    return { ok: false, reason: "整批 / 成员取消只允许任务 owner 会话发起（不支持祖先会话代取消整批）。" };
  }
  if (caller.id === undefined || caller.agent === undefined || caller.agent === null) {
    return { ok: false, reason: "无法从当前会话上下文确定调用方身份，无法以存活祖先身份授权。" };
  }
  const agents = resolveAgentsService(caller.agent, ctx);
  if (agents === undefined || agents === null) {
    return { ok: false, reason: "无法验证存活祖先关系：当前上下文没有 agents 注册表（fail-closed）。只有任务 owner 会话可以直接控制该任务。" };
  }
  // ① 调用方必须是当前存活的、确切的 agent 实例（与宿主 interrupt 的 exact live ancestor 校验同构）。
  const liveCaller = liveAgentById(agents, caller.id);
  if (liveCaller !== caller.agent) {
    return { ok: false, reason: "调用方不是当前存活的 Agent 实例，无法以祖先身份控制该任务（只有任务 owner 会话或真实存活的祖先会话可以控制）。" };
  }
  // ② 从任务 owner 的存活 agent 沿 parentSession 链向上，必须能走到与调用方相同的对象。
  const ownerLive = liveAgentById(agents, owner);
  if (ownerLive === undefined) {
    return { ok: false, reason: "任务 owner 会话当前不在存活 Agent 注册表中，无法验证存活祖先关系（只有任务 owner 会话或真实存活的祖先会话可以控制）。" };
  }
  const seen = new Set<string>();
  if (typeof ownerLive?.id === "string") seen.add(ownerLive.id);
  let cursor = ownerLive;
  for (let depth = 0; depth < 64; depth += 1) {
    const parentSession = cursor?.session?.header?.parentSession;
    if (typeof parentSession !== "string" || parentSession.length === 0) break;
    if (seen.has(parentSession)) break;
    seen.add(parentSession);
    const parent = liveAgentById(agents, parentSession);
    if (parent === undefined) break;
    if (parent === caller.agent) return { ok: true, as: "ancestor", ownerSessionId: owner };
    cursor = parent;
  }
  return { ok: false, reason: "只有任务 owner 会话或当前真实存活的祖先会话可以控制该后台任务；当前会话不是该任务的存活祖先。" };
}

// ── 结果成形 ──────────────────────────────────────────────────────────────────

/** 任务标识与状态字段（taskId / jobId / childSessionId / attempt / dispatchId / state 等）。 */
function idsOf(snapshot: BackgroundTaskSnapshot): Record<string, any> {
  const out: Record<string, any> = {
    taskId: snapshot.taskId,
    origin: snapshot.origin,
    ownerSessionId: snapshot.ownerSessionId,
    parentSessionId: snapshot.parentSessionId,
    skill: snapshot.skill,
    title: snapshot.title,
    attempt: snapshot.attempt,
    state: snapshot.state,
    directionVersion: snapshot.directionVersion,
    terminal: snapshot.terminal,
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
  };
  const optional: readonly (keyof BackgroundTaskSnapshot)[] = [
    "jobId", "dispatchId", "childSessionId", "runId", "rootSessionId", "itemId", "batchId",
    "submittedAt", "terminalAt", "terminalState", "outcome", "stopReason", "reason",
  ];
  for (const key of optional) {
    const value = snapshot[key];
    if (value !== undefined) out[key] = value;
  }
  // 服务层未来字段（attempts[] / cancelFailed）原样透传：不丢诊断信息，也不伪造（旧快照没有就不填）。
  for (const key of ["attempts", "cancelFailed"] as const) {
    const extra = (snapshot as any)[key];
    if (extra !== undefined) out[key] = extra;
  }
  return out;
}

/**
 * 任务记录上的交付文件字段（宽松读取：字段由运行时在任务结束时写入，类型可能晚于本文件落地）。
 * 归一保留 path（非空字符串）、bytes（非负有限数）、exists（布尔）；三者缺一即省略，
 * 另透传 stopReason / degraded / error 等诊断字段（不伪造）。
 */
interface ResultDeliverableView {
  path: string;
  bytes: number;
  exists: boolean;
  stopReason?: string;
  degraded?: boolean;
  error?: string;
}

function deliverableViewOf(snapshot: unknown): ResultDeliverableView | undefined {
  if (snapshot === null || typeof snapshot !== "object") return undefined;
  let raw: unknown;
  try {
    raw = Reflect.get(snapshot as object, "deliverable");
  } catch {
    return undefined;
  }
  if (raw === null || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const path = typeof record.path === "string" && record.path.length > 0 ? record.path : undefined;
  const bytes = typeof record.bytes === "number" && Number.isFinite(record.bytes) && record.bytes >= 0
    ? record.bytes
    : undefined;
  const exists = typeof record.exists === "boolean" ? record.exists : undefined;
  if (path === undefined || bytes === undefined || exists === undefined) return undefined;
  const view: ResultDeliverableView = { path, bytes, exists };
  if (typeof record.stopReason === "string" && record.stopReason.length > 0) view.stopReason = record.stopReason;
  if (typeof record.degraded === "boolean") view.degraded = record.degraded;
  if (typeof record.error === "string" && record.error.length > 0) view.error = record.error;
  return view;
}

function reject(action: string, code: BackgroundControlRejectCode, reason: string, snapshot?: BackgroundTaskSnapshot, extra: Record<string, any> = {}): Record<string, any> {
  return {
    ok: false,
    action,
    code,
    reason,
    ...(snapshot === undefined ? {} : idsOf(snapshot)),
    ...extra,
  };
}

function latestSnapshot(service: BackgroundTasksService, taskId: string): BackgroundTaskSnapshot | undefined {
  try {
    return service.get(taskId);
  } catch {
    return undefined;
  }
}

/** 单任务 steer / pause / resume 的结果：保留服务返回的全部字段，并补标识、调用方与如实提示。 */
function finalizeControl(
  action: DelegateControlAction,
  before: BackgroundTaskSnapshot,
  result: any,
  caller: CallerIdentity,
  access: { as: "owner" | "ancestor"; ownerSessionId: string },
  after: BackgroundTaskSnapshot | undefined,
  verdictPath = false,
): Record<string, any> {
  const snapshot = after ?? before;
  const out: Record<string, any> = {
    ...idsOf(snapshot),
    ...(result !== null && typeof result === "object" ? result : { ok: false, reason: "服务未返回控制结果：" + textOf(result) }),
    action,
    callerSessionId: caller.id,
    authorizedAs: access.as,
  };
  const code = out.code;
  // 带裁决的 steer 不走普通 steer 的「消息可能已送达、仅结果作废」提示：裁决被拒（如 TERMINAL）时任务并未
  // 收到任何消息，补这类 notice 会误导；裁决自己的语义只看服务回执（verdictStatus / handoffStage / reason）。
  if (action === "steer" && !verdictPath) {
    if (code === "STALE_DIRECTION") {
      out.notice = "已有更新的 steer 方向被受理：本次消息可能已送达子代理（进入其 inbox），仅结果作废（本方向的结果已作废），请以最新方向为准。";
    } else if (code === "TERMINAL") {
      out.notice = "任务已终态，steer 未生效：若任务是在消息投递期间进入终态，本次消息可能已送达子代理（进入其 inbox），仅结果作废；已终态不回滚。";
    } else if (code === "CAPABILITY_UNAVAILABLE") {
      out.notice = "宿主能力门控拒绝 steer：未向子代理投递任何新方向。";
    }
  }
  if (action === "pause" || action === "resume") {
    if (code === "CAPABILITY_UNAVAILABLE") {
      out.notice = action === "pause" ? "宿主不支持暂停：任务状态未变化，未暂停。" : "宿主不支持恢复：任务状态未变化，未恢复。";
    } else if (out.ok === true) {
      if (action === "pause") {
        if (out.state === "paused") out.notice = "任务已暂停。";
        else if (out.state === "interrupting") out.notice = "暂停申请已登记，任务尚未确认暂停；请稍后用 status 核实。";
      } else if (out.state === "running") {
        out.notice = "任务已恢复运行。";
      }
    }
  }
  return out;
}

// ── 带裁决的 steer：可选参数解析 + status 只读投影 ─────────────────────────────

/** 带裁决 steer 的三个可选参数名（出现任一即走裁决通道；普通 steer 必须三者全缺省）。 */
const VERDICT_STEER_ARGS = ["handoffId", "verdict", "verdictText"] as const;

/** 三字段中出现了哪些（出现 = 自有属性且 !== undefined，与 hasArg 同口径）。 */
function verdictArgPresence(args: any): string[] {
  return VERDICT_STEER_ARGS.filter((key) => hasArg(args, key));
}

interface VerdictSteerArgs {
  readonly handoffId: string;
  readonly verdict: HandoffVerdict;
  readonly verdictText?: string;
  readonly truncated: boolean;
}

type VerdictSteerParse =
  | { readonly ok: true; readonly value: VerdictSteerArgs }
  | { readonly ok: false; readonly reason: string };

/**
 * 解析带裁决的 steer 参数（纯校验，无副作用：不调用服务、不认领、不消费裁决机会）。
 *   · handoffId 与 verdict 必须同时提供；verdictText 只能随它们出现（只传其一 → 拒绝）。
 *   · verdict 只接受 continue / redirect / guide / stop。
 *   · guide / redirect 必须带非空 verdictText；continue / stop 可省略 verdictText。
 *   · verdictText 超过 HANDOFF_VERDICT_TEXT_MAX_CHARS（2000 字符）按上限截断（末尾 …，与交接台账的
 *     normalizeHandoffVerdict / sanitizeHandoffField 口径一致）并在回执标注 verdictTextTruncated: true。
 */
function parseVerdictSteer(args: any): VerdictSteerParse {
  const present = verdictArgPresence(args);
  const missing: string[] = [];
  if (!hasArg(args, "handoffId")) missing.push("handoffId");
  if (!hasArg(args, "verdict")) missing.push("verdict");
  if (missing.length > 0) {
    return {
      ok: false,
      reason: "带裁决的 steer 需要 handoffId 与 verdict 同时提供（verdictText 仅作附带说明），当前只传了 " + present.join(" / ") + "，缺少 " + missing.join(" / ") + "；普通 steer 请省略这三个参数。",
    };
  }
  const handoffId = typeof args.handoffId === "string" ? args.handoffId.trim() : "";
  if (handoffId.length === 0) {
    return { ok: false, reason: "带裁决的 steer 需要非空 handoffId（字符串），请使用挂起通知或 status 返回的 handoff.handoffId。" };
  }
  const normalized = normalizeHandoffVerdict(args.verdict, args.verdictText);
  if (!normalized.ok) return { ok: false, reason: normalized.reason };
  const rawText = typeof args.verdictText === "string" ? args.verdictText.trim() : "";
  const truncated = rawText.length > HANDOFF_VERDICT_TEXT_MAX_CHARS;
  return {
    ok: true,
    value: {
      handoffId,
      verdict: normalized.verdict,
      ...(normalized.verdictText === undefined ? {} : { verdictText: normalized.verdictText }),
      truncated,
    },
  };
}

/**
 * status 的只读裁决投影：授权后才读取挂起等待视图，包含已有脱敏、有界的 partialSummary。
 * 不带 verdictText 正文，也不写任何状态、不发任何事件。
 */
function handoffProjectionOf(service: BackgroundTasksService, taskId: string): Record<string, any> | undefined {
  const reader = (service as any)?.getHandoffWait;
  if (typeof reader !== "function") return undefined;
  let wait: any;
  try {
    wait = reader.call(service, taskId);
  } catch {
    return undefined;
  }
  if (wait === null || wait === undefined || typeof wait !== "object") return undefined;
  if (typeof wait.handoffId !== "string" || typeof wait.stage !== "string") return undefined;
  const out: Record<string, any> = { handoffId: wait.handoffId, stage: wait.stage };
  for (const key of ["expiresAt", "verdict", "controlId", "partialSummary", "partialSummaryBytes", "takeoverState", "takeoverNewTaskId"] as const) {
    if (wait[key] !== undefined) out[key] = wait[key];
  }
  return out;
}

interface CancelAssessment {
  readonly accepted: boolean;
  readonly cancelled: boolean;
  readonly stillActive?: boolean;
  readonly retryable?: boolean;
  readonly notice?: string;
}

/**
 * 取消结果归类（单任务与整批成员共用）：
 *   · 服务受理且已结算为 cancelled → accepted + cancelled；
 *   · 受理但尚未确认 cancelled → accepted、cancelled:false，如实提示；
 *   · 服务报失败（ok:false 且任务仍活跃 / stillActive:true / 旧版 ok:true+cancelFailed）→ 折算失败、cancelled:false、
 *     retryable、stillActive，并如实提示任务可能仍在运行；
 *   · 服务报 CONFLICT 且任务快照已终态（cf0cf53 的 already-finished）→ 提示已按实际终态结算、未取消、不回滚。
 */
function assessCancel(raw: any, snapshot: BackgroundTaskSnapshot | undefined): CancelAssessment {
  const rawOk = raw?.ok === true;
  const detail = raw?.cancelFailed;
  const failedFlag = detail === true || raw?.state === "cancelFailed" || (detail !== null && typeof detail === "object");
  const accepted = rawOk && !failedFlag;
  const cancelled = accepted && (raw?.state === "cancelled" || snapshot?.state === "cancelled" || (snapshot as any)?.terminalState === "cancelled");
  if (accepted) {
    if (cancelled) return { accepted: true, cancelled: true };
    return {
      accepted: true,
      cancelled: false,
      ...(snapshot === undefined ? {} : { stillActive: snapshot.terminal !== true }),
      notice: "取消请求已受理，但任务尚未确认结算为 cancelled；请用 delegate_control({action:\"status\"}) 核实。",
    };
  }
  const activeNow = snapshot !== undefined && snapshot.terminal !== true;
  if (rawOk || failedFlag || raw?.stillActive === true || (raw?.code === "CONFLICT" && activeNow)) {
    const stillActive = raw?.stillActive === true || activeNow;
    return {
      accepted: false,
      cancelled: false,
      ...(stillActive ? { stillActive: true } : {}),
      retryable: raw?.retryable === true || raw?.retryable === undefined ? true : raw.retryable,
      notice: "取消未能确认生效（宿主取消失败或任务可能仍在运行）：cancelled:false" + (stillActive ? "、stillActive:true" : "") + "，请用 delegate_control({action:\"status\"}) 核实后重试，或等待任务自然结束。",
    };
  }
  if (raw?.code === "CONFLICT" && snapshot !== undefined && snapshot.terminal === true) {
    const actual = (snapshot as any).terminalState ?? snapshot.state;
    return {
      accepted: false,
      cancelled: false,
      notice: "取消失败：任务在取消请求生效前已结束，已按实际终态 " + String(actual) + " 结算，未取消（cancelled:false）；不回滚已结算结果。",
    };
  }
  return { accepted: false, cancelled: false };
}

/** cancel 单任务结果：保留服务字段；cancelFailed / stillActive / 无法确认成功 → ok:false 且 cancelled:false（不谎报）。 */
function finalizeCancel(
  before: BackgroundTaskSnapshot,
  result: any,
  caller: CallerIdentity,
  access: { as: "owner" | "ancestor"; ownerSessionId: string },
  after: BackgroundTaskSnapshot | undefined,
): Record<string, any> {
  const snapshot = after ?? before;
  const raw = result !== null && typeof result === "object" ? result : { ok: false, code: "CONFLICT", reason: "服务未返回取消结果：" + textOf(result) };
  const out: Record<string, any> = {
    ...idsOf(snapshot),
    ...raw,
    action: "cancel",
    callerSessionId: caller.id,
    authorizedAs: access.as,
  };
  // 归类只看「服务原始结果 + 最新任务快照」；snapshot.terminal 是 boolean（见 background-tasks.ts）。
  const assessment = assessCancel(raw, snapshot);
  out.ok = assessment.accepted;
  out.cancelled = assessment.cancelled;
  if (assessment.stillActive === true) out.stillActive = true;
  // 取消未能确认生效且任务仍活跃：服务原始结果可能仍写着 state:"cancelled"（旧版 ok:true + cancelFailed），
  // 不能让 raw 的 state 覆盖成「看起来已取消」；以最新任务快照的实际状态为准，并保证有拒绝码。
  if (assessment.stillActive === true && snapshot !== undefined) out.state = snapshot.state;
  if (assessment.accepted === false && assessment.stillActive === true && out.code === undefined) out.code = "CONFLICT";
  if (assessment.stillActive === false) delete out.stillActive;
  if (assessment.retryable !== undefined) out.retryable = assessment.retryable;
  if (assessment.notice !== undefined) out.notice = assessment.notice;
  return out;
}

function resolveTarget(service: BackgroundTasksService, args: any): { snapshot?: BackgroundTaskSnapshot; reject?: { code: BackgroundControlRejectCode; reason: string } } {
  const taskId = idOf(args?.taskId);
  const jobId = idOf(args?.jobId);
  try {
    if (taskId !== undefined) {
      const snapshot = service.get(taskId);
      if (snapshot === undefined) return { reject: { code: "NOT_FOUND", reason: "未找到后台任务：" + taskId } };
      return { snapshot };
    }
    if (jobId !== undefined) {
      const snapshot = service.findByJobId(jobId);
      if (snapshot === undefined) return { reject: { code: "NOT_FOUND", reason: "未找到 jobId 对应的后台任务：" + jobId } };
      return { snapshot };
    }
  } catch (error) {
    return { reject: { code: "INVALID_STATE", reason: "读取后台任务失败：" + textOf(error) } };
  }
  return { reject: { code: "CONFLICT", reason: "需要提供 taskId（或 jobId）定位后台任务；可先调用 delegate_control({action:\"list\"}) 查看本会话的后台任务。" } };
}

function unseenCaller(action: string, code: BackgroundControlRejectCode): Record<string, any> {
  return {
    ok: false,
    action,
    code,
    reason: "无法从当前会话上下文确定调用方身份（exec.agent 缺失或不可识别）；delegate_control 不接受模型自报的 actorSessionId。",
  };
}

// ── result 分页 / 结果读取（服务接口按约定：readResult(taskId, offset, limit) → 切片 | undefined） ──

interface DelegateResultSlice {
  readonly text: string;
  readonly offset: number;
  readonly nextOffset: number;
  readonly total: number;
  readonly hasMore: boolean;
}

type BackgroundResultReader = {
  readResult?(taskId: string, offset: number, limit: number): Promise<DelegateResultSlice | undefined>;
};

/** Host 注入；不在工具层创建协调器、发送消息或订阅事件。 */
export type DelegateContinuationService = Pick<ContinuationService, "resume" | "get" | "read">;

/** 续作只投影真实状态，不混入旧任务的 terminal/state，也不泄漏消息指纹等内部字段。 */
function continuationView(record: ContinuationRecord) {
  return {
    continuationId: record.continuationId,
    childSessionId: record.childSessionId,
    status: record.status,
    pending: record.status === "pending" || record.status === "dispatching",
  };
}

/** 保留可判别错误码，但不暴露服务异常中的正文、路径与内部诊断。 */
function continuationFailure(action: string, error: any): Record<string, any> {
  const codes = ["UNAUTHORIZED", "NOT_FOUND", "NOT_READY", "NO_RESULT", "DISPOSED", "CONFLICT", "CHILD_BUSY", "CAPACITY", "INVALID_ARGUMENT", "INVALID_OFFSET", "INVALID_LIMIT"];
  const code = codes.includes(error?.code) ? error.code : "INVALID_STATE";
  return { ok: false, action, code, reason: "续作请求未能完成（" + code + "）；请核实身份、续作状态与参数。" };
}

async function readContinuationResult(
  service: DelegateContinuationService | undefined, args: any, caller: CallerIdentity,
): Promise<Record<string, any>> {
  const action = "result";
  const continuationId = idOf(args?.continuationId);
  if (continuationId === undefined) return reject(action, "CONFLICT", "continuationId 必须是非空字符串。");
  for (const key of RESULT_FORBIDDEN_ARGS) {
    if (hasArg(args, key)) return reject(action, "CONFLICT", "result 不接受路径 / 定位参数。");
  }
  const offset = intInRange(args?.offset, RESULT_OFFSET_DEFAULT, 0, Number.MAX_SAFE_INTEGER, "offset");
  if ("error" in offset) return reject(action, "CONFLICT", offset.error);
  const limit = intInRange(args?.limit, RESULT_LIMIT_DEFAULT, RESULT_LIMIT_MIN, RESULT_LIMIT_MAX, "limit");
  if ("error" in limit) return reject(action, "CONFLICT", limit.error);
  if (typeof service?.get !== "function" || typeof service?.read !== "function") {
    return reject(action, "CAPABILITY_UNAVAILABLE", "当前未提供续作结果读取服务。");
  }
  try {
    // 精确 owner 授权由 service 验证；绝不将模型参数或旧任务 owner 当作调用者。
    const record = await service.get(caller.id!, continuationId);
    if (record.ownerSessionId !== caller.id) return reject(action, "UNAUTHORIZED", "只有实际续作 owner 可以读取结果。");
    const base = { action, ...continuationView(record), callerSessionId: caller.id, authorizedAs: "owner" };
    if (record.status !== "completed") return { ...base, ok: false, code: base.pending ? "NOT_READY" : "NO_RESULT", reason: "续作尚无 completed 正文。" };
    const slice = await service.read(caller.id!, continuationId, offset.value, limit.value);
    if (!validResultSlice(slice)) return { ...base, ok: false, code: "NOT_FOUND", reason: "暂无可读的续作结果。" };
    return {
      ...base, ok: true, text: slice.text, offset: slice.offset, nextOffset: slice.nextOffset,
      total: slice.total, hasMore: slice.hasMore, truncated: slice.truncated, originalBytes: slice.originalBytes,
    };
  } catch (error) {
    return continuationFailure(action, error);
  }
}

/** result 不接受的文件定位 / 外部地址参数（只按 taskId / jobId 或互斥的 continuationId 读取）。 */
const RESULT_FORBIDDEN_ARGS = ["path", "locator", "filePath", "filepath", "file", "url", "uri"] as const;

function hasArg(args: any, key: string): boolean {
  return args !== null && typeof args === "object" && Object.prototype.hasOwnProperty.call(args, key) && args[key] !== undefined;
}

/** 安全整数参数校验（缺省取 fallback；非数字 / 非安全整数 / 越界均拒绝）。 */
function intInRange(value: unknown, fallback: number, min: number, max: number, name: string): { value: number } | { error: string } {
  if (value === undefined) return { value: fallback };
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return { error: name + " 必须是安全整数（默认 " + fallback + "）。" };
  if (value < min || value > max) return { error: name + " 超出范围：允许 " + min + ".." + max + "（默认 " + fallback + "）。" };
  return { value };
}

/** 只接受服务返回的约定切片形状（只读白名单字段，不透传任何其他字段）。 */
function validResultSlice(slice: any): slice is DelegateResultSlice {
  return slice !== null && typeof slice === "object"
    && typeof slice.text === "string"
    && typeof slice.offset === "number" && Number.isSafeInteger(slice.offset) && slice.offset >= 0
    && typeof slice.nextOffset === "number" && Number.isSafeInteger(slice.nextOffset) && slice.nextOffset >= 0
    && typeof slice.total === "number" && Number.isSafeInteger(slice.total) && slice.total >= 0
    && typeof slice.hasMore === "boolean";
}

// ── 主执行体 ──────────────────────────────────────────────────────────────────

/** 工具执行核心（导出供测试直接驱动；也由 defineTool 的 execute 调用）。 */
export async function executeDelegateControl(
  service: BackgroundTasksService,
  ctx: any,
  args: any,
  exec: any,
  continuationService?: DelegateContinuationService,
): Promise<Record<string, any>> {
  const rawAction = typeof args?.action === "string" ? args.action.trim() : "";
  const action = (DELEGATE_CONTROL_ACTIONS as readonly string[]).includes(rawAction) ? (rawAction as DelegateControlAction) : undefined;
  if (action === undefined) {
    return {
      ok: false,
      action: rawAction.length > 0 ? rawAction : "unknown",
      code: "CONFLICT",
      reason: "未知 action「" + rawAction + "」；可用动作：list / status / result / steer / pause / resume / cancel。",
    };
  }
  const caller = callerIdentity(exec);
  if (caller.id === undefined) return unseenCaller(action, "UNAUTHORIZED");

  // 裁决参数只属于 action=steer（three-field 可选参数）；其它动作出现即明确拒绝，不静默忽略。
  if (action !== "steer" && verdictArgPresence(args).length > 0) {
    return reject(action, "CONFLICT", "handoffId / verdict / verdictText 只用于带裁决的 steer（action:\"steer\"）；" + action + " 不接受这些参数。", undefined, { callerSessionId: caller.id });
  }

  // ── list：发现本会话仍活跃的后台任务（owner 或存活祖先可见） ──────────────
  if (action === "list") {
    const filter: Record<string, any> = {};
    const batchId = idOf(args?.batchId);
    const itemId = idOf(args?.itemId);
    if (batchId !== undefined) filter.batchId = batchId;
    if (itemId !== undefined) filter.itemId = itemId;
    if (args?.includeTerminal !== true) filter.terminal = false;
    let snapshots: BackgroundTaskSnapshot[];
    try {
      snapshots = service.list(filter);
    } catch (error) {
      return { ok: false, action, code: "INVALID_STATE", reason: "读取后台任务列表失败：" + textOf(error) };
    }
    const tasks: Record<string, any>[] = [];
    for (const snapshot of snapshots) {
      const access = authorize(ctx, caller, snapshot, false);
      if (!access.ok) continue;
      tasks.push({ ...idsOf(snapshot), authorizedAs: access.as });
    }
    return {
      ok: true,
      action,
      callerSessionId: caller.id,
      count: tasks.length,
      tasks,
    };
  }

  // ── status：查看单个任务（taskId 或 jobId） ─────────────────────────────────
  if (action === "status") {
    if (idOf(args?.batchId) !== undefined) {
      return reject(action, "CONFLICT", "status 只查询单个任务：请用 taskId（或 jobId）；查看整个批次请用 delegate_control({action:\"list\", batchId})。");
    }
    const target = resolveTarget(service, args);
    if (target.reject !== undefined) return reject(action, target.reject.code, target.reject.reason);
    const snapshot = target.snapshot!;
    const access = authorize(ctx, caller, snapshot, false);
    if (!access.ok) return reject(action, "UNAUTHORIZED", access.reason, snapshot);
    const handoff = handoffProjectionOf(service, snapshot.taskId);
    return {
      ok: true,
      action,
      ...idsOf(snapshot),
      callerSessionId: caller.id,
      authorizedAs: access.as,
      ...(handoff === undefined ? {} : { handoff }),
      // 只在授权成功的 status 中投影，不能放进拒绝响应也会复用的 idsOf。
      ...(snapshot.reusable === undefined ? {} : { reusable: { ...snapshot.reusable } }),
    };
  }

  // ── result：读取已完成任务的最终文本（UTF-8 字节分页；owner 或真实存活祖先） ──
  if (action === "result") {
    if (idOf(args?.batchId) !== undefined || idOf(args?.itemId) !== undefined) {
      return reject(action, "CONFLICT", "result 只读取单个任务：请用 taskId（或 jobId）；不支持 batchId / itemId。");
    }
    if (hasArg(args, "continuationId")) {
      if (hasArg(args, "taskId") || hasArg(args, "jobId")) {
        return reject(action, "CONFLICT", "continuationId 与 taskId / jobId 互斥：result 不能混用续作与旧任务定位参数。");
      }
      return readContinuationResult(continuationService, args, caller);
    }
    const target = resolveTarget(service, args);
    if (target.reject !== undefined) return reject(action, target.reject.code, target.reject.reason);
    const snapshot = target.snapshot!;
    // 调用方身份只来自 exec.agent（caller）；模型自报的 actorSessionId / ownerSessionId 等一律不采纳。
    const access = authorize(ctx, caller, snapshot, false);
    if (!access.ok) return reject(action, "UNAUTHORIZED", access.reason, snapshot);
    const context = { callerSessionId: caller.id, authorizedAs: access.as };
    for (const key of RESULT_FORBIDDEN_ARGS) {
      if (hasArg(args, key)) {
        return reject(action, "CONFLICT", "result 不接受 " + key + " 等路径 / 定位参数：只能按 taskId（或 jobId）读取服务保存的任务结果。", snapshot, context);
      }
    }
    if (snapshot.state !== "completed") {
      return reject(action, "INVALID_STATE", "任务尚未 completed（当前 state=" + String(snapshot.state) + "），暂无可读取的最终结果。", snapshot, context);
    }
    const offsetArg = intInRange(args?.offset, RESULT_OFFSET_DEFAULT, 0, Number.MAX_SAFE_INTEGER, "offset");
    if ("error" in offsetArg) return reject(action, "CONFLICT", offsetArg.error, snapshot, context);
    const limitArg = intInRange(args?.limit, RESULT_LIMIT_DEFAULT, RESULT_LIMIT_MIN, RESULT_LIMIT_MAX, "limit");
    if ("error" in limitArg) return reject(action, "CONFLICT", limitArg.error, snapshot, context);
    const offset = offsetArg.value;
    const limit = limitArg.value;
    const reader = (service as unknown as BackgroundResultReader).readResult;
    if (typeof reader !== "function") {
      return reject(action, "CAPABILITY_UNAVAILABLE", "当前后台任务服务不支持读取任务结果。", snapshot, context);
    }
    let slice: any;
    try {
      slice = await reader.call(service, snapshot.taskId, offset, limit);
    } catch {
      // 绝不透出底层错误文本 / 路径 / 存储位置。
      return reject(action, "INVALID_STATE", "读取任务结果失败：结果当前不可读或已过期。", snapshot, context);
    }
    if (!validResultSlice(slice)) {
      return reject(action, "NOT_FOUND", "暂无可读的任务结果：任务未产出最终文本，或结果已过期。", snapshot, context);
    }
    // 固定交付文件（运行时自动写出，结构化短字段）：不进分页字节，不影响 nextOffset / limit / total；
    // 任务记录尚无该字段时省略，绝不伪造路径或字节数。
    const deliverable = deliverableViewOf(snapshot);
    return {
      ok: true,
      action,
      ...idsOf(snapshot),
      callerSessionId: caller.id,
      authorizedAs: access.as,
      offset: slice.offset,
      nextOffset: slice.nextOffset,
      total: slice.total,
      hasMore: slice.hasMore,
      text: slice.text,
      ...(deliverable === undefined ? {} : { deliverable }),
    };
  }

  // ── steer / pause / resume：单任务控制 ─────────────────────────────────────
  if (action === "steer" || action === "pause" || action === "resume") {
    if (idOf(args?.batchId) !== undefined) {
      return reject(action, "CONFLICT", action + " 只作用于单个后台任务：请提供 taskId（或 jobId），不支持 batchId。");
    }
    const target = resolveTarget(service, args);
    if (target.reject !== undefined) return reject(action, target.reject.code, target.reject.reason);
    const snapshot = target.snapshot!;
    const access = authorize(ctx, caller, snapshot, false);
    if (!access.ok) return reject(action, "UNAUTHORIZED", access.reason, snapshot);
    const reason = optionalText(args?.reason);
    // message 显式出现即为终态续作，空值不能静默退回旧 resume，避免误恢复。
    if (action === "resume" && (hasArg(args, "message") || hasArg(args, "idempotencyKey"))) {
      if (caller.id !== snapshot.ownerSessionId) return reject(action, "UNAUTHORIZED", "只有实际任务 owner 可以发起续作。");
      const message = optionalText(args?.message);
      const idempotencyKey = idOf(args?.idempotencyKey);
      if (message === undefined || idempotencyKey === undefined) {
        return reject(action, "CONFLICT", "显式续作需要非空 message 与 idempotencyKey；重试必须沿用同一 key。", snapshot);
      }
      if (typeof continuationService?.resume !== "function") return reject(action, "CAPABILITY_UNAVAILABLE", "当前未提供续作服务。", snapshot);
      try {
        const result = await continuationService.resume({ taskId: snapshot.taskId, ownerSessionId: caller.id, message, idempotencyKey });
        return {
          ok: result.ok, action, taskId: snapshot.taskId, callerSessionId: caller.id, authorizedAs: "owner",
          ...(result.record === undefined ? {} : continuationView(result.record)),
          ...(result.continuationId === undefined ? {} : { continuationId: result.continuationId }),
          ...(result.reused === undefined ? {} : { reused: result.reused }),
          ...(result.ok ? {} : { code: result.code ?? "INVALID_STATE", reason: "续作未受理或投递失败；请核实续作状态。" }),
        };
      } catch (error) {
        return continuationFailure(action, error);
      }
    }
    // 带裁决的 steer：handoffId / verdict / verdictText 任一出现即走裁决通道（校验不通过时不调用服务）。
    // 三字段全缺省的普通 steer 走旧路：下游入参字段与顺序逐字节不变。
    let verdictSteer: VerdictSteerArgs | undefined;
    if (action === "steer" && verdictArgPresence(args).length > 0) {
      const parsed = parseVerdictSteer(args);
      if (!parsed.ok) {
        return reject(action, "CONFLICT", parsed.reason, snapshot, { callerSessionId: caller.id, authorizedAs: access.as });
      }
      verdictSteer = parsed.value;
    }
    let result: any;
    try {
      if (action === "steer") {
        const input: any = {
          taskId: snapshot.taskId,
          actorSessionId: access.ownerSessionId,
          message: typeof args?.message === "string" ? args.message : "",
          ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
        };
        if (verdictSteer !== undefined) {
          // 裁决三字段显式透传给任务表（actorSessionId 仍取 exec 授权后的任务 owner，绝不取模型自报参数）。
          input.handoffId = verdictSteer.handoffId;
          input.verdict = verdictSteer.verdict;
          if (verdictSteer.verdictText !== undefined) input.verdictText = verdictSteer.verdictText;
        }
        result = await service.steer(input);
      } else {
        const input = {
          taskId: snapshot.taskId,
          actorSessionId: access.ownerSessionId,
          ...(reason === undefined ? {} : { reason }),
        };
        result = action === "pause" ? await service.pause(input) : await service.resume(input);
      }
    } catch (error) {
      return reject(action, "INVALID_STATE", "控制指令执行异常：" + textOf(error), snapshot, { callerSessionId: caller.id, authorizedAs: access.as });
    }
    const after = latestSnapshot(service, snapshot.taskId);
    const finalized = finalizeControl(action, snapshot, result, caller, access, after, verdictSteer !== undefined);
    if (verdictSteer !== undefined && verdictSteer.truncated) finalized.verdictTextTruncated = true;
    return finalized;
  }

  // ── cancel：单任务（taskId | jobId）或 整批 / 成员（batchId [+ itemId]） ────
  const taskId = idOf(args?.taskId);
  const jobId = idOf(args?.jobId);
  const batchId = idOf(args?.batchId);
  const itemId = idOf(args?.itemId);
  const reason = optionalText(args?.reason);

  if ((taskId !== undefined || jobId !== undefined) && batchId !== undefined) {
    return reject(action, "CONFLICT", "cancel 的 taskId / jobId（单任务）与 batchId（整批/成员）只能二选一。");
  }
  if (taskId === undefined && jobId === undefined && batchId === undefined) {
    return reject(action, "CONFLICT", "cancel 需要 taskId（单任务）、jobId（单任务）或 batchId（整批；可加 itemId 只取消命中成员）。");
  }
  if (batchId === undefined) {
    if (itemId !== undefined) return reject(action, "CONFLICT", "itemId 只能与 batchId 一起使用（成员取消：batchId + itemId）。");
    const target = resolveTarget(service, args);
    if (target.reject !== undefined) return reject(action, target.reject.code, target.reject.reason);
    const snapshot = target.snapshot!;
    const access = authorize(ctx, caller, snapshot, false);
    if (!access.ok) return reject(action, "UNAUTHORIZED", access.reason, snapshot);
    let result: any;
    try {
      result = await service.cancel({
        taskId: snapshot.taskId,
        actorSessionId: access.ownerSessionId,
        ...(reason === undefined ? {} : { reason }),
      });
    } catch (error) {
      return reject(action, "INVALID_STATE", "取消指令执行异常：" + textOf(error), snapshot, { callerSessionId: caller.id, authorizedAs: access.as });
    }
    const after = latestSnapshot(service, snapshot.taskId);
    return finalizeCancel(snapshot, result, caller, access, after);
  }

  // 整批 / 成员取消：owner-only（oracle 审查结论：cancelBatch 仅 owner 可操作）。
  let all: BackgroundTaskSnapshot[];
  try {
    all = service.list({ batchId });
  } catch (error) {
    return reject(action, "INVALID_STATE", "读取批次成员失败：" + textOf(error), undefined, { batchId, ...(itemId === undefined ? {} : { itemId }) });
  }
  const matched = itemId === undefined ? all : all.filter((snapshot) => snapshot.itemId === itemId);
  if (matched.length === 0) {
    return reject(
      action,
      "NOT_FOUND",
      itemId === undefined ? "未找到后台任务批次：" + batchId : "未找到批次 " + batchId + " 中的成员 itemId=" + itemId,
      undefined,
      { batchId, ...(itemId === undefined ? {} : { itemId }) },
    );
  }
  const foreign = matched.filter((snapshot) => snapshot.ownerSessionId !== caller.id);
  if (foreign.length > 0) {
    return reject(action, "UNAUTHORIZED", "整批 / 成员取消只允许任务 owner 会话发起（不支持祖先或其他会话代取消）。", undefined, { batchId, ...(itemId === undefined ? {} : { itemId }) });
  }
  // snapshot.terminal 是 boolean：未终态即 terminal !== true。
  const active = matched.filter((snapshot) => snapshot.terminal !== true);
  const skippedTerminal = matched.length - active.length;
  const base = { batchId, ...(itemId === undefined ? {} : { itemId }), callerSessionId: caller.id, authorizedAs: "owner" as const };
  if (active.length === 0) {
    return reject(action, "TERMINAL", "命中成员均已终态，没有可取消的后台任务。", undefined, { ...base, total: matched.length, skippedTerminal, results: [], cancelled: 0, rejected: 0 });
  }
  let results: any[];
  try {
    results = await service.cancelBatch({
      batchId,
      actorSessionId: caller.id,
      ...(itemId === undefined ? {} : { itemId }),
      ...(reason === undefined ? {} : { reason }),
    });
  } catch (error) {
    return reject(action, "INVALID_STATE", "批量取消执行异常：" + textOf(error), undefined, base);
  }
  const snapshotOf = new Map(active.map((snapshot) => [snapshot.taskId, snapshot]));
  const mapped: Record<string, any>[] = (Array.isArray(results) ? results : []).map((raw) => {
    const snapshot = snapshotOf.get(raw?.taskId);
    // 用取消后的最新快照成形（terminal:true / state:"cancelled" 与 idsOf 一致），服务未留快照时退回取消前快照。
    const latest = snapshot === undefined ? undefined : latestSnapshot(service, raw?.taskId) ?? snapshot;
    const baseItem = latest === undefined ? {} : idsOf(latest);
    const assessment = assessCancel(raw, latest);
    const out: Record<string, any> = {
      ...baseItem,
      ...raw,
      ok: assessment.accepted,
      cancelled: assessment.cancelled,
    };
    if (assessment.stillActive === true) out.stillActive = true;
    // 仍活跃的成员以最新快照 state 为准（防旧版失败结果里的 state:"cancelled" 造成误读）。
    if (assessment.stillActive === true && latest !== undefined) out.state = latest.state;
    if (assessment.accepted === false && assessment.stillActive === true && out.code === undefined) out.code = "CONFLICT";
    if (assessment.stillActive === false) delete out.stillActive;
    if (assessment.retryable !== undefined) out.retryable = assessment.retryable;
    if (assessment.notice !== undefined) out.notice = assessment.notice;
    return out;
  });
  const rejected = mapped.filter((item) => item.ok !== true);
  const cancelled = mapped.filter((item) => item.ok === true && item.cancelled === true);
  const out: Record<string, any> = {
    ok: rejected.length === 0,
    action: "cancel",
    ...base,
    total: matched.length,
    targeted: active.length,
    cancelled: cancelled.length,
    rejected: rejected.length,
    ...(skippedTerminal > 0 ? { skippedTerminal } : {}),
    results: mapped,
    ...(rejected.length === 0 ? {} : { notice: "有 " + rejected.length + " 个命中成员未能确认取消（可能仍在运行，见 results 的 notice）；成员隔离：其余命中成员按各自结果独立处理，同批未命中成员不受影响。" }),
  };
  if (rejected.length > 0) {
    out.code = rejected[0].code ?? "CONFLICT";
    out.reason = "部分命中成员取消未成功（cancelled=" + cancelled.length + "/" + mapped.length + "）。";
  }
  return out;
}

// ── 工具定义 + 可见性安装 ────────────────────────────────────────────────────

const DESCRIPTION = [
  "后台任务控制面（delegate_control）：查看并控制本会话经 delegate_batch 提交的后台任务（数据源为 cohubBackgroundTasks 服务）。",
  "【按需查看】list / status 按需调用（例如需要找回 taskId / jobId，或核实某个任务的控制结果时）；不要求每轮调用 list。需要定位任务时用 list（默认只列未终态；includeTerminal:true 含终态），不要沿用记忆里的旧 jobId。",
  "【结果读取】通知已内联完整正文时直接使用，不重复读；缺正文时才按 jobId 用 job_output 非阻塞读一次。result 只对被裁剪的受管任务按需调用（taskId 或 jobId；不接受 path / locator 等路径或外部定位参数），仅对 state=completed 的任务有效；长正文按 nextOffset 分页续读（UTF-8 字节 offset/limit），不重复读已取到的段。list / status 不读取结果正文，也不自动触发任何查询；status 可附已固化的有界交接摘要。附加通道：result 带 continuationId 时读取续作 service 的分页正文；该通道不读取旧 task/job 结果，也不自动查询，失败不附底层错误与文件路径。固定交付文件：任务结束时运行时自动写出 `<workspace>/.cohub/deliverables/<taskId>#<attempt>.md`，回执 / 通知 / result 的结构化 `deliverable` 字段给出其绝对路径；父代理以该字段为准直接读交付文件，不必为取正文反复按 result 分页搬运。",
  "【身份与权限】调用方身份只取自宿主注入的 exec.agent（当前会话上下文），不接受任何模型自报的 actorSessionId / ownerSessionId 参数。只有任务 owner 会话，或当前真实存活的祖先会话（沿存活 agent 的 parentSession 链可走到当前 agent 实例）才能控制 / 读取该任务；否则 UNAUTHORIZED。任务不存在 NOT_FOUND；任务已终态 TERMINAL。整批 / 成员取消（batchId[/itemId]）只允许任务 owner 会话发起。",
  "【动作】",
  "· list：按需列出本会话（owner 或存活祖先）可见的后台任务。可选 batchId / itemId 过滤；includeTerminal（默认 false）。返回 {ok:true, action:\"list\", count, tasks:[{taskId, jobId, childSessionId, attempt, dispatchId, state, directionVersion, batchId, itemId, terminal, ...}]}，不附 gate。",
  "· status：按需查看单个任务（taskId 或 jobId）。返回 {ok:true, action:\"status\", 任务快照字段…}，不附 gate。任务有挂起交接时另附只读 handoff 投影：{handoffId, stage（suspended=等待裁决 | resuming=已接受续作裁决 | closing=收口中、停止待核实 | closed=已收口）, expiresAt（裁决绝对截止时间）, verdict, controlId, partialSummary（已有脱敏、有界摘要正文）, partialSummaryBytes, takeoverState, takeoverNewTaskId}；不附 verdictText 正文。有可复用窗口时另附快照的只读 reusable 状态（available / childSessionId / handoffId / parkedAt / expiresAt / consumedAt / releasedReason）；缺失字段不补造，查询不唤醒、不续期。",
  "· result：读取已完成任务（state=completed）的最终文本，需 taskId（或 jobId）；仅 owner 或真实存活祖先会话可读（跨会话 UNAUTHORIZED）。按 UTF-8 字节分页：offset 默认 0（非负安全整数），limit 默认 4096（安全整数，范围 4..8192）。返回 {ok:true, action:\"result\", taskId, jobId, childSessionId, attempt, dispatchId, state, terminal, directionVersion, callerSessionId, authorizedAs, offset, nextOffset, total, hasMore, text, deliverable?}：total 为 UTF-8 总字节数，text 为从 offset 起的至多 limit 字节的完整 UTF-8 片段（不会切断多字节字符），下一段从 nextOffset 读取，hasMore=false 表示已读完；deliverable 是任务记录上的固定交付文件短字段 {path, bytes, exists, stopReason?, degraded?, error?}（绝对路径；写入失败 / 缺失时 exists:false），不进分页字节、不改 nextOffset / limit。暂无可读结果 / 已过期 / 未完成时返回简明 ok:false（NOT_FOUND / INVALID_STATE，不附底层错误与文件路径）；不接受的路径类参数或分页参数非法返回 CONFLICT。",
  "· steer：给运行中的后台子代理追加新方向；需要 taskId（或 jobId）+ 非空 message。任务必须 running 且已绑定子代理，否则 INVALID_STATE / CONFLICT；成功 directionVersion 递增。返回 code=STALE_DIRECTION 或 TERMINAL 时表示：本次消息可能已送达子代理（进入其 inbox），仅结果作废（STALE_DIRECTION 以最新方向为准 / TERMINAL 已终态不回滚）。等待主代理裁决的挂起任务改用【裁决】段的 handoffId + verdict（不需要 message）；等待裁决期间无三字段的普通 steer 会被拒绝。",
  "【裁决】超时挂起、等待主代理裁决的后台任务，沿用 action:\"steer\" 的可选参数 handoffId + verdict（+ verdictText）提交（不是新动作，不需要 message）。四种裁决：continue=保留原目标与未完成项、按原验收条件继续（由主代理按回执以新任务接手，不保留进程）；redirect=改向，必须带非空 verdictText 写明新目标及验收条件；guide=引导，必须带非空 verdictText 写指导语（不改变原目标；要改目标用 redirect）；stop=停止（可省略 verdictText；不派新任务）。handoffId 与 verdict 必须成对同时提供，verdictText 只能随二者出现；三者只传其一或只传 verdictText 返回 CONFLICT。verdict 只接受 continue / redirect / guide / stop；guide / redirect 缺非空 verdictText 返回 CONFLICT；continue / stop 可省略 verdictText（带非空 verdictText 会被拒绝）。verdictText 超过 2000 字符按上限截断（末尾 …）并在回执标注 verdictTextTruncated:true。返回 {ok:true, action:\"steer\", handoffId, verdict, verdictStatus:claimed|replayed, handoffStage:resuming|closing|closed, verdictText?}；stop 未确认时 ok:false（CONFLICT，handoffStage:closing，不冒充已停）。等待裁决期间普通 steer 被拒绝。例：action:\"steer\", taskId:\"<原任务>\", handoffId:\"<本轮>\", verdict:\"guide\", verdictText:\"先复现失败用例，保留原验收条件\"。",
  "· pause / resume：需要 taskId（或 jobId），可选 reason。受宿主能力门控：宿主不支持时返回 {ok:false, code:\"CAPABILITY_UNAVAILABLE\"} 与简短原因，任务状态不变，绝不表示已暂停 / 已恢复。pause 返回 state:\"interrupting\" 时仅表示暂停申请已登记、尚未确认暂停（不要当作已暂停），只有 state:\"paused\" 才确认已暂停；resume 成功且 state:\"running\" 才表示已恢复运行。",
  "【终态续作】resume 带非空 message + 必填 idempotencyKey 时，改走续作 service（taskId 或 jobId 定位；仅实际 owner，祖先不能代充 owner）；同一请求重试必须使用同一 key，不自行生成新 key。返回 continuationId / childSessionId / status / pending，只代表真实受理状态，不代表旧任务恢复或续作完成。无 message 无 key 的 resume 保持原暂停恢复。result 带 continuationId 时仅从续作 service 按 offset/limit 分页读取；continuationId 与 taskId / jobId 互斥，混用返回 CONFLICT；不受旧任务是否 completed 影响，不回退读取旧 task/job 正文；仅实际 owner 可读，pending 时 NOT_READY，empty/error/timeout 时 NO_RESULT，缺 service 时 CAPABILITY_UNAVAILABLE。",
  "· cancel：单任务用 taskId（或 jobId）+ 可选 reason；整批用 batchId；只取消批次中的某个成员用 batchId + itemId。成员隔离：只取消命中成员，不影响同批其他成员。若返回 ok:false 或 cancelled:false，表示取消未能确认生效（任务可能仍在运行；stillActive:true 时尤其如此），请用 status 核实，不要当作已取消；若任务在取消请求生效前已结束，notice 会说明已按实际终态结算、未取消且不回滚。整批结果含 total / targeted / cancelled / rejected / skippedTerminal 与逐成员 results（每个成员独立成形，互不牵连）。",
  "【阶段语义】后台事件流里的 accepted 只表示控制请求已进入控制表处理（被拒绝的请求也会先 accepted 再 rejected），不代表最终生效；最终结果只看 applied / rejected。本工具的返回不含 accepted 字段：是否生效看 ok / cancelled / state（拒绝为 ok:false + code + reason）。",
  "【返回】结构化 JSON：成功 ok:true（不附整份 gate / 内部 note）；拒绝 ok:false 且 code ∈ CAPABILITY_UNAVAILABLE / INVALID_STATE / TERMINAL / STALE_DIRECTION / UNAUTHORIZED / NOT_FOUND / CONFLICT，带 reason，可能带 capability / fallback / notice；callerSessionId 与 authorizedAs（owner | ancestor）标明实际调用身份；单任务控制结果含 taskId / jobId / childSessionId / attempt / dispatchId / state / directionVersion 等。releaseSession 不对外暴露。",
].join("\n");

/** 构造 delegate_control 工具定义（测试可直接驱动 execute）。 */
export function createDelegateControlTool(ctx: any, options: { backgroundTasks: BackgroundTasksService; continuationService?: DelegateContinuationService; canExecute?: (agent: any) => boolean }): any {
  const service = options.backgroundTasks;
  return defineTool({
    name: DELEGATE_CONTROL_TOOL,
    description: DESCRIPTION,
    parameters: {
      action: {
        type: "string",
        required: true,
        description: "操作：list（按需列出后台任务）| status（单任务状态）| result（读取 completed 任务或 continuationId 的正文，按 UTF-8 字节 offset/limit 分页）| steer（给运行中子代理追加方向）| pause | resume（无 message 为暂停恢复；带 message + idempotencyKey 为终态续作，只表示受理、不冒充完成）| cancel（单任务，或 batchId 整批 / batchId+itemId 成员取消）",
      },
      taskId: { type: "string", description: "后台任务 id（status / result / steer / pause / resume / cancel 单任务时用；来自 list 或 status 结果）" },
      jobId: { type: "string", description: "宿主 jobId（可与 taskId 二选一，用于 status / result / steer / pause / resume / cancel 单任务；来自 delegate_batch 的后台回执）" },
      batchId: { type: "string", description: "批次 id：cancel 整批或成员取消时必填；list 时可按批次过滤；不能与 taskId 同时用于 cancel" },
      itemId: { type: "string", description: "批次成员 id：与 batchId 同用，cancel 只取消该成员；list 时可按成员过滤" },
      message: { type: "string", description: "steer 的新方向消息；resume 带非空 message 表示终态续作，必须同时提供 idempotencyKey；不带 message 的 resume 沿用暂停恢复" },
      continuationId: { type: "string", description: "可选：result 按续作 id 读取正文（仅实际 owner；不读取旧 task/job 结果），按 offset/limit 分页；与 taskId / jobId 互斥，混用返回 CONFLICT" },
      idempotencyKey: { type: "string", description: "可选：resume 带 message 的显式续作必填非空幂等键；重试同一请求必须沿用此 key，避免重复发送" },
      handoffId: { type: "string", description: "可选（仅带裁决的 steer）：等待主代理裁决的交接号 handoffId（来自超时挂起通知，或 status 返回的 handoff.handoffId）；必须与 verdict 同时提供，否则 CONFLICT" },
      verdict: { type: "string", enum: ["continue", "redirect", "guide", "stop"], description: "可选（仅带裁决的 steer）：continue（保留原目标继续）| redirect（改向，必须带非空 verdictText）| guide（引导，必须带非空 verdictText）| stop（停止）；必须与 handoffId 同时提供" },
      verdictText: { type: "string", description: "可选（仅带裁决的 steer）：guide / redirect 必填非空（指导语 / 新目标及验收条件）；continue / stop 省略（带非空文本被拒绝）；超过 2000 字符截断并在回执标注 verdictTextTruncated" },
      reason: { type: "string", description: "cancel / pause / resume 的可选原因（写入控制结果与任务记录）" },
      includeTerminal: { type: "boolean", description: "list 时是否包含已终态任务（默认 false，只列仍活跃的任务）" },
      offset: { type: "number", description: "result 分页起始位置：UTF-8 字节偏移，非负安全整数，默认 0；续读时传上一段的 nextOffset" },
      limit: { type: "number", description: "result 单次读取的最大 UTF-8 字节数：安全整数，默认 " + RESULT_LIMIT_DEFAULT + "，范围 " + RESULT_LIMIT_MIN + ".." + RESULT_LIMIT_MAX },
    },
    output: {
      schema: { type: "json" as const },
      render: (_args: any, value: any) => [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    },
    // 只读动作 list / status / result 可并发；steer（含带裁决的 steer）与 pause / resume / cancel 都是写操作 → false。
    isConcurrencySafe: (args: any) => args?.action === "list" || args?.action === "status" || args?.action === "result",
    async execute(args: any, exec: any): Promise<any> {
      // 运行期兜底授权：0.3 的 tools.include 为满足白名单校验会在 scope 为空时列出工具，
      // 若宿主直接执行而不看 when/include，也必须在这里拒绝（子代理 / 非真实会话一律不可执行）。
      if (typeof options.canExecute === "function") {
        let allowed = false;
        try {
          allowed = options.canExecute(exec?.agent) === true;
        } catch {
          allowed = false;
        }
        if (!allowed) {
          const requested = typeof args?.action === "string" && args.action.trim().length > 0 ? args.action.trim() : "unknown";
          return {
            ok: false,
            action: requested,
            code: "CAPABILITY_UNAVAILABLE",
            reason: "delegate_control 当前不可用：当前会话是子代理 / 无法确认的会话；只有非子代理的主会话可以调用。",
          };
        }
      }
      return executeDelegateControl(service, ctx, args ?? {}, exec, options.continuationService);
    },
  });
}

export interface InstallDelegateControlOptions {
  readonly backgroundTasks: BackgroundTasksService;
  readonly continuationService?: DelegateContinuationService;
}

export interface DelegateControlHandle {
  dispose(): void;
}

/**
 * 安装 delegate_control（始终注册定义，默认即可见，可见性由 when / include 按调用方会话判定）。
 * 无作用域的目录枚举（宿主 tools.restrict 白名单校验读取它）始终包含工具名，
 * 实际 agent 视图由 visibleFor(scope) 门控，执行期再由 canExecute 兜底：
 * 仅非子代理且可确认会话 id 的主会话可见 / 可执行；其余一律不可见 / 不可执行。
 */
export function installDelegateControlTool(ctx: any, options: InstallDelegateControlOptions): DelegateControlHandle {
  const service = options?.backgroundTasks;
  if (service === undefined || service === null) return { dispose() { /* noop */ } };
  const visibleFor = (agent: any): boolean => {
    try {
      if (agent === undefined || agent === null) return false;
      if (typeof agent.id !== "string" || agent.id.length === 0) return false;
      return !isSubagentSession(agent);
    } catch {
      return false;
    }
  };
  const tool = createDelegateControlTool(ctx, { backgroundTasks: service, continuationService: options.continuationService, canExecute: visibleFor });
  const tools = ctx?.tools;
  if (tools === undefined || tools === null) return { dispose() { /* noop */ } };

  let disposer: (() => void) | undefined;
  if (typeof tools.include === "function") {
    // DSH 0.3：tools.include 按当前 scope 动态暴露。
    //   · 无 scope（scope === undefined）是宿主 tools.restrict 校验白名单用的「全量目录」，
    //     必须返回 [tool]（与 graphify-tools 同法）；否则 restrict({ allow }) 会把工具名判为
    //     未注册并抛错，lead-guard 收窄白名单时丢弃 delegate_control。它不面向任何 agent 视图。
    //   · 显式 scope 的可见性只由 visibleFor 判定（子代理 / 无 id 一律不可见），
    //     运行期 canExecute 仍拒绝，双重防护；
    //   · include 返回的 disposer 与 register 分支一样收进 dispose。
    const getAll = (scope?: unknown): any[] => (scope === undefined || visibleFor(scope) ? [tool] : []);
    try {
      const maybeDisposer = tools.include({
        getAll,
        get(name: string, scope?: unknown): any {
          if (name !== DELEGATE_CONTROL_TOOL) return undefined;
          return getAll(scope).find((item) => item?.name === name);
        },
      });
      if (typeof maybeDisposer === "function") disposer = maybeDisposer;
    } catch (error) {
      // 与 register 分支一致：include 注册失败绝不拖垮插件。
      ctx?.logger?.warn?.("[cohub delegate_control] 工具 include 注册失败（已忽略）：" + textOf(error));
    }
  } else if (typeof tools.register === "function") {
    // DSH 0.2.2：全局 register + when(activation) 每次 step 重新判定可见性。
    try {
      const maybeDisposer = tools.register(tool, { when: (activation: any) => visibleFor(activation?.agent) });
      if (typeof maybeDisposer === "function") disposer = maybeDisposer;
    } catch (error) {
      // 注册失败绝不拖垮插件：记录告警，保持默认工具面不变。
      ctx?.logger?.warn?.("[cohub delegate_control] 工具注册失败（已忽略）：" + textOf(error));
    }
  }
  return {
    dispose(): void {
      try {
        if (typeof disposer === "function") disposer();
      } catch { /* ignore */ }
    },
  };
}
