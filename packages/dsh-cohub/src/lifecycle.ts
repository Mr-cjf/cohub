/**
 * src/lifecycle.ts —— cohub 内核公开的版本化生命周期服务（T2，服务名 `cohubLifecycle`）。
 *
 * 定位：内核（dsh-cohub 包）不再内联办公室。内核只负责发布「委派 attempt 的生命周期事件」
 * 与「只读的角色 / 团队 / 模型配置快照」，由外部可选插件（T3 起的办公室包等）通过 Cordis
 * `ctx.inject(["cohubLifecycle"], child => …)` 订阅。本模块不 import 任何办公室 / Graphify 模块，
 * 对 delegate.ts 仅作类型导入（避免运行时循环依赖）。
 *
 * 协议版本：`COHUB_LIFECYCLE_VERSION = 1`；服务对象带 `name` / `version` / `protocol`
 * （`"cohub.lifecycle/1"`），所有事件与配置快照都带 `version: 1`。破坏性变更必须递增版本。
 *
 * 事件（以唯一 dispatchId 关联同一次 attempt 的 start → bind → end，重试各自持有独立的
 * dispatchId；不按 skill+attempt 猜测）：
 * - `delegate/start`：spawn 之前发布（parentSessionId / task / startedAt / model / teamId）；
 * - `delegate/bind`：拿到真实 childSessionId 时发布（boundAt）；
 * - `delegate/end`：终态（completed / failed / timeout / aborted，另有 endedAt / stopReason）。
 * 语义保证：
 * - 发布只做搬运：所有 observer 钩子最外层 try/catch，任何异常都不会传回 delegate / delegate_batch；
 * - 每个订阅者独立 try/catch：一个订阅者抛错不影响其它订阅者与主流程；
 * - 终态幂等：同一 dispatchId 的重复 / 迟到 end 只发布一次；end 之后迟到的 start / bind 忽略；
 * - 未知 dispatchId 的 end 仍会发布（带该 dispatchId），不吞掉可观测事实。
 *
 * 后台控制事件（批 3；独立类型族，不并入上面的 v1 联合）：
 * - `background/task-created` / `background/control` / `background/state`（`cohub.background/1`）
 *   经 {@link CohubLifecycleService.ingestBackgroundEvent}（或 backgroundTasks 的 `options.publish`）
 *   进入本服务，由 `on("background/…")` 与 `subscribeBackground` 分发给订阅者。
 * - **完全隔离**：`subscribe` / `on("delegate/…")` / `getDispatch` 的语义与负载不变，
 *   旧订阅者不会收到 background/*；`background/*` 只是被搬运，绝不会推出 `delegate/end`。
 * - `delegate/end`（以及任何终态事件）只接受终态 outcome（completed / failed / cancelled /
 *   timeout / aborted）；非终态 outcome 被丢弃并 warn。background/state 的非终态（queued /
 *   running / interrupting / paused）只属于 background/*，不触发任何 delegate 终态事件。
 * - 幂等与防串：同一 eventId 只转发一次；同一 taskId 的终态之后，迟到 / 重复的 state 一律丢弃；
 *   attempt 小于任务最新 attempt 的旧事件（task-created / state）丢弃，旧 attempt 不覆盖新 attempt。
 *   `background/control` 仅原样搬运（不修改任务快照、不产生或重置任何路由回执 / 计数）。
 * - 审查说明（N1/N2，不改行为）：① 非终态 state 的附加语义只由 `validateBackgroundEvent` 的契约
 *   门禁负责，本服务不再额外校验，只有终态才落 `terminal / outcome`（中间态只搬运 state 等字段）；
 *   ② 合法且首次出现的 eventId 在去重 / 终态 / 旧 attempt 判闸**之前**登记（先记后判闸），
 *   被后置判闸丢弃的事件也不会被重放 —— 幂等口径是「见过即不再转发」。
 *
 * 配置快照（只读）：roles / teams / models / activeTeam。用 revision（自 1 起、内容变化才递增）
 * 标识快照版本；`getConfig()` 每次现读配置源并去重，变化时同步通知 `subscribeConfig` 订阅者。
 * 订阅者抛错同样被隔离。另以 `pollIntervalMs`（缺省 1000ms）轮询以捕获 volatile 配置的变化。
 */
import { BUILTIN_TEAMS } from "./builtin-teams.ts";
import { resolveSkillSnapshot, type CustomRoleConfig, type ResolvedRole, type RoleOverride, type TeamConfig } from "./roles.ts";
import type {
  DelegateAttemptBindRecord,
  DelegateAttemptRecord,
  DelegateAttemptStartRecord,
  DelegateObserver,
  SkillRouteConfig,
} from "./delegate.ts";
import type { OfficeRunModel } from "./run-model.ts";
import {
  BACKGROUND_EVENT_TYPES,
  isBackgroundTerminalState,
  validateBackgroundEvent,
  type BackgroundEventType,
  type BackgroundStateEvent,
  type BackgroundTaskOrigin,
  type BackgroundTaskState,
  type BackgroundTerminalState,
  type BackgroundTerminalOutcome,
  type CohubBackgroundEvent,
  type CohubBackgroundEventMap,
} from "./native-capabilities.ts";

/** Cordis 服务名（外部插件用 `ctx.inject(["cohubLifecycle"], …)` 订阅）。 */
export const COHUB_LIFECYCLE_SERVICE = "cohubLifecycle";
/** 服务协议版本（事件与配置快照的 `version` 字段同源）。 */
export const COHUB_LIFECYCLE_VERSION = 1 as const;
/** 人类可读的协议标识。 */
export const COHUB_LIFECYCLE_PROTOCOL = "cohub.lifecycle/1" as const;

export const LIFECYCLE_EVENT_START = "delegate/start" as const;
export const LIFECYCLE_EVENT_BIND = "delegate/bind" as const;
export const LIFECYCLE_EVENT_END = "delegate/end" as const;

/** 终态 outcome 白名单：只有这些值才允许推出 delegate/end（非终态一律丢弃）。 */
export const LIFECYCLE_TERMINAL_OUTCOMES = Object.freeze([
  "completed",
  "failed",
  "cancelled",
  "timeout",
  "aborted",
] as const);
export type LifecycleTerminalOutcome = (typeof LIFECYCLE_TERMINAL_OUTCOMES)[number];

export function isLifecycleTerminalOutcome(value: unknown): value is LifecycleTerminalOutcome {
  return typeof value === "string" && (LIFECYCLE_TERMINAL_OUTCOMES as readonly string[]).includes(value);
}

/** 一次派发 attempt 的生命周期事件公共字段（全部冻结、只读）。 */
export interface DelegateLifecycleEventBase {
  readonly version: typeof COHUB_LIFECYCLE_VERSION;
  /** 本次 attempt 的唯一标识：start / bind / end 共用同一个；重试各自独立。 */
  readonly dispatchId: string;
  /** 角色（skill）名。 */
  readonly skill: string;
  /** 1-based 第几次尝试。 */
  readonly attempt: number;
  /** 真实解析到的团队 id（未配置团队时省略）。 */
  readonly teamId?: string;
  /** 本次派发实际交给 startActivation 的模型身份（只读元数据，五个字段封顶）。 */
  readonly model?: OfficeRunModel;
}

export interface DelegateStartEvent extends DelegateLifecycleEventBase {
  readonly type: typeof LIFECYCLE_EVENT_START;
  readonly rootSessionId: string;
  readonly parentSessionId: string;
  /** 短标题（角色名 / 调用方给的短标题），不承载完整 prompt。 */
  readonly task: string;
  readonly startedAt: number;
}

export interface DelegateBindEvent extends DelegateLifecycleEventBase {
  readonly type: typeof LIFECYCLE_EVENT_BIND;
  readonly rootSessionId?: string;
  readonly childSessionId: string;
  /** 绑定时刻（内核钟）。 */
  readonly boundAt: number;
}

export interface DelegateEndEvent extends DelegateLifecycleEventBase {
  readonly type: typeof LIFECYCLE_EVENT_END;
  readonly rootSessionId?: string;
  readonly parentSessionId?: string;
  readonly task?: string;
  /** 子会话 id；拿不到时为空串。 */
  readonly childSessionId: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly outcome: LifecycleTerminalOutcome;
  readonly stopReason?: string;
}

export type CohubLifecycleEvent = DelegateStartEvent | DelegateBindEvent | DelegateEndEvent;
export type CohubLifecycleEventType = CohubLifecycleEvent["type"];

export interface CohubLifecycleEventMap {
  "delegate/start": DelegateStartEvent;
  "delegate/bind": DelegateBindEvent;
  "delegate/end": DelegateEndEvent;
}

/** `on()` 可订阅的全部事件类型：delegate/*（v1）与 background/*（独立族）。 */
export type LifecycleEventTypeAll = CohubLifecycleEventType | BackgroundEventType;
/** `on()` 的类型映射；delegate/* 的映射仍是原 v1 `CohubLifecycleEventMap`（未被改写）。 */
export type LifecycleEventMapAll = CohubLifecycleEventMap & CohubBackgroundEventMap;

/** 某后台任务的关联快照（只读；由 background/task-created 与 background/state 维护）。 */
export interface BackgroundTaskSnapshot {
  readonly taskId: string;
  readonly ownerSessionId?: string;
  readonly jobId?: string;
  readonly origin?: BackgroundTaskOrigin;
  readonly skill?: string;
  readonly title?: string;
  readonly parentSessionId?: string;
  readonly rootSessionId?: string;
  readonly itemId?: string;
  readonly attempt?: number;
  readonly dispatchId?: string;
  readonly directionVersion?: number;
  readonly childSessionId?: string;
  readonly runId?: string;
  readonly state?: BackgroundTaskState;
  readonly terminal?: BackgroundTerminalState;
  readonly outcome?: BackgroundTerminalOutcome;
  readonly stopReason?: string;
  readonly reason?: string;
  readonly updatedAt?: number;
}

/** 只读角色视图（来自 resolveSkillSnapshot 的派生字段，不含提示词 / prompt 内容）。 */
export interface CohubRoleView {
  readonly name: string;
  readonly description: string;
  readonly tier: ResolvedRole["tier"];
  readonly builtin: boolean;
  /** 显式工具集（仅内置角色命中 roleOverrides.tools 且非空时出现）。 */
  readonly tools?: readonly string[];
}

/** 只读团队视图：内置团队 + 用户配置团队（同 id 时用户配置覆盖内置，builtin=false）。 */
export interface CohubTeamView {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly members: readonly string[];
  readonly presetId?: string;
  readonly lead?: string;
  readonly builtin: boolean;
}

/** 只读模型路由视图（来自 config.skills 的每条路由，不含任何凭据 / endpoint）。 */
export interface CohubModelView {
  readonly name: string;
  readonly provider?: string;
  readonly model?: string;
  readonly maxTokens?: number;
  readonly reasoningEffort?: string;
  readonly outputContract?: SkillRouteConfig["outputContract"];
}

/** 冻结的只读配置快照；`revision` 自 1 起、内容变化才递增。 */
export interface CohubConfigSnapshot {
  readonly version: typeof COHUB_LIFECYCLE_VERSION;
  readonly revision: number;
  readonly activeTeam: string | null;
  readonly roles: readonly CohubRoleView[];
  readonly teams: readonly CohubTeamView[];
  readonly models: readonly CohubModelView[];
}

/** 配置源：由 index.ts 注入（每次现读 volatile，不缓存可变引用）。 */
export interface LifecycleConfigSource {
  readonly skills?: readonly SkillRouteConfig[];
  readonly customRoles?: readonly CustomRoleConfig[];
  readonly roleOverrides?: readonly RoleOverride[];
  readonly teams?: readonly TeamConfig[];
  readonly activeTeam?: string;
}

/** 某次 dispatchId 的记录快照（即使已结束也保留到剪枝；只读）。 */
export interface DispatchSnapshot {
  readonly dispatchId: string;
  readonly skill: string;
  readonly attempt: number;
  readonly rootSessionId?: string;
  readonly parentSessionId?: string;
  readonly task?: string;
  readonly teamId?: string;
  readonly model?: OfficeRunModel;
  readonly startedAt?: number;
  readonly childSessionId?: string;
  readonly ended: boolean;
  readonly endedAt?: number;
  readonly outcome?: LifecycleTerminalOutcome;
  readonly stopReason?: string;
}

export interface LifecycleLogger {
  warn?: (...args: unknown[]) => void;
}

export interface CreateLifecycleOptions {
  /** 现读配置源（必须是纯读取；本服务不改写它）。 */
  readConfig: () => LifecycleConfigSource | undefined;
  /** 可选日志器（缺省不输出）；仅用于 warn 级诊断。 */
  logger?: LifecycleLogger;
  /** 配置变化轮询间隔（毫秒；缺省 1000）。 */
  pollIntervalMs?: number;
}

/**
 * 版本化公开服务对象（挂在 Cordis 服务名 `cohubLifecycle` 上）。
 *
 * 订阅示例（外部插件）：
 * ```ts
 * ctx.inject(["cohubLifecycle"], (child) => {
 *   child.effect(() => child.cohubLifecycle.on("delegate/end", (event) => { … }), "my-plugin: delegate events");
 *   child.effect(() => child.cohubLifecycle.subscribeConfig((snapshot) => { … }), "my-plugin: config");
 * });
 * ```
 */
export interface CohubLifecycleService {
  readonly name: typeof COHUB_LIFECYCLE_SERVICE;
  readonly version: typeof COHUB_LIFECYCLE_VERSION;
  readonly protocol: typeof COHUB_LIFECYCLE_PROTOCOL;
  /** 按事件类型订阅；返回取消订阅函数（幂等）。 */
  on<K extends LifecycleEventTypeAll>(type: K, listener: (event: LifecycleEventMapAll[K]) => void): () => void;
  /** 订阅全部 delegate/* 事件（v1 语义不变；不会收到 background/*）；返回取消订阅函数（幂等）。 */
  subscribe(listener: (event: CohubLifecycleEvent) => void): () => void;
  /** 订阅全部 background/* 事件（独立族；与 subscribe 隔离）；返回取消订阅函数（幂等）。 */
  subscribeBackground(listener: (event: CohubBackgroundEvent) => void): () => void;
  /**
   * 接入一条 background/* 事件：校验 → 幂等 / attempt 栅栏 → 分发给 background 订阅者。
   * 绝不推出 delegate/* 事件；返回是否被接受并转发。
   */
  ingestBackgroundEvent(event: unknown): boolean;
  /** 按 taskId 查后台任务关联快照（只读；未见过 → undefined）。 */
  getBackgroundTask(taskId: string): BackgroundTaskSnapshot | undefined;
  /** 按 dispatchId 查只读记录快照（start 见过即存在；end 之后保留到剪枝）。 */
  getDispatch(dispatchId: string): DispatchSnapshot | undefined;
  /** 现读并返回冻结的只读配置快照（内容变化时递增 revision 并通知 subscribeConfig 订阅者）。 */
  getConfig(): CohubConfigSnapshot;
  /** 订阅配置快照变化（只在内容变化、revision 递增时通知）；返回取消订阅函数（幂等）。 */
  subscribeConfig(listener: (snapshot: CohubConfigSnapshot) => void): () => void;
  /** 交给 delegate / delegate_batch 的内核观测者（只搬运事件）。 */
  readonly observer: DelegateObserver;
  /** 释放监听器、定时器与记录（幂等；由插件 effect 调用）。 */
  dispose(): void;
}

const DEFAULT_CONFIG_POLL_MS = 1000;
/** 保留的 dispatchId 记录上限（只淘汰已结束记录，活跃记录不淘汰）。 */
const MAX_DISPATCHES = 1000;
/** legacy（无 dispatchId）映射表上限。 */
const MAX_LEGACY_IDS = 1000;
/** 后台任务关联快照上限（只淘汰已终态的最旧记录）。 */
const MAX_BACKGROUND_TASKS = 500;
/** 已转发的 background eventId 去重表上限（FIFO 淘汰；重投同 eventId 仍在该窗口内幂等）。 */
const MAX_BACKGROUND_EVENT_IDS = 4000;

let dispatchSeq = 0;

/**
 * 本次派发的唯一 dispatchId（模块级单调序号 + 时间戳）：精确关联 start / bind / end，
 * 不依赖用户 task.id，也不依赖 (skill, attempt) 的队列顺序。
 */
export function nextDispatchId(prefix: string): string {
  dispatchSeq += 1;
  return prefix + "-" + Date.now().toString(36) + "-" + dispatchSeq.toString(36);
}

/** 兼容旧名（delegate.ts 历史上导出 nextOfficeDispatchId；delegate_batch.ts 仍在用）。 */
export function nextOfficeDispatchId(prefix: string): string {
  return nextDispatchId(prefix);
}

interface DispatchRecord {
  dispatchId: string;
  skill: string;
  attempt: number;
  rootSessionId?: string;
  parentSessionId?: string;
  task?: string;
  teamId?: string;
  model?: OfficeRunModel;
  startedAt?: number;
  childSessionId?: string;
  ended: boolean;
  endedAt?: number;
  outcome?: LifecycleTerminalOutcome;
  stopReason?: string;
}

interface BackgroundTaskRecord {
  taskId: string;
  ownerSessionId?: string;
  jobId?: string;
  origin?: BackgroundTaskOrigin;
  skill?: string;
  title?: string;
  parentSessionId?: string;
  rootSessionId?: string;
  itemId?: string;
  attempt?: number;
  dispatchId?: string;
  directionVersion?: number;
  childSessionId?: string;
  runId?: string;
  state?: BackgroundTaskState;
  terminal?: BackgroundTerminalState;
  outcome?: BackgroundTerminalOutcome;
  stopReason?: string;
  reason?: string;
  updatedAt?: number;
}

type CohubConfigData = Pick<CohubConfigSnapshot, "activeTeam" | "roles" | "teams" | "models">;

function freezeModel(model: OfficeRunModel | undefined): OfficeRunModel | undefined {
  if (model === null || model === undefined || typeof model !== "object") return undefined;
  const copy: OfficeRunModel = { ...model };
  return Object.freeze(copy);
}

function buildRoles(source: LifecycleConfigSource): readonly CohubRoleView[] {
  try {
    const config: { customRoles?: readonly CustomRoleConfig[]; roleOverrides?: readonly RoleOverride[] } = {};
    if (source.customRoles !== undefined) config.customRoles = source.customRoles;
    if (source.roleOverrides !== undefined) config.roleOverrides = source.roleOverrides;
    const snapshot = resolveSkillSnapshot(config);
    return Object.freeze(
      snapshot.roles.map((role: ResolvedRole): CohubRoleView => {
        const view: CohubRoleView = {
          name: role.skill.name,
          description: role.skill.description,
          tier: role.tier,
          builtin: role.builtin,
          ...(role.tools !== undefined ? { tools: Object.freeze([...role.tools]) } : {}),
        };
        return Object.freeze(view);
      }),
    );
  } catch {
    return Object.freeze([]);
  }
}

function buildTeams(source: LifecycleConfigSource): readonly CohubTeamView[] {
  const byId = new Map<string, CohubTeamView>();
  for (const team of BUILTIN_TEAMS) {
    const view: CohubTeamView = {
      id: team.id,
      name: team.name,
      description: team.description,
      members: Object.freeze([...team.members]),
      ...(team.presetId !== undefined ? { presetId: team.presetId } : {}),
      lead: team.lead,
      builtin: true,
    };
    byId.set(team.id, Object.freeze(view));
  }
  const custom = source.teams;
  if (Array.isArray(custom)) {
    for (const team of custom) {
      if (team === null || team === undefined || typeof team !== "object") continue;
      if (typeof team.id !== "string" || team.id === "") continue;
      const view: CohubTeamView = {
        id: team.id,
        name: typeof team.name === "string" ? team.name : team.id,
        ...(team.description !== undefined ? { description: team.description } : {}),
        members: Object.freeze(Array.isArray(team.members) ? [...team.members] : []),
        ...(team.presetId !== undefined ? { presetId: team.presetId } : {}),
        ...(team.lead !== undefined ? { lead: team.lead } : {}),
        builtin: false,
      };
      byId.set(team.id, Object.freeze(view));
    }
  }
  return Object.freeze([...byId.values()]);
}

function buildModels(source: LifecycleConfigSource): readonly CohubModelView[] {
  const skills = source.skills;
  if (!Array.isArray(skills)) return Object.freeze([]);
  const models: CohubModelView[] = [];
  for (const skill of skills) {
    if (skill === null || skill === undefined || typeof skill !== "object") continue;
    if (typeof skill.name !== "string" || skill.name === "") continue;
    const view: CohubModelView = {
      name: skill.name,
      ...(skill.provider !== undefined ? { provider: skill.provider } : {}),
      ...(skill.model !== undefined ? { model: skill.model } : {}),
      ...(skill.maxTokens !== undefined ? { maxTokens: skill.maxTokens } : {}),
      ...(skill.reasoningEffort !== undefined ? { reasoningEffort: skill.reasoningEffort } : {}),
      ...(skill.outputContract !== undefined ? { outputContract: skill.outputContract } : {}),
    };
    models.push(Object.freeze(view));
  }
  return Object.freeze(models);
}

function buildConfigData(source: LifecycleConfigSource): CohubConfigData {
  const activeTeam = typeof source.activeTeam === "string" && source.activeTeam.trim() !== "" ? source.activeTeam.trim() : null;
  const data: CohubConfigData = {
    activeTeam,
    roles: buildRoles(source),
    teams: buildTeams(source),
    models: buildModels(source),
  };
  return Object.freeze(data);
}

/**
 * 创建服务实例（由 index.ts 在 apply 中调用一次，并以 `ctx.provide("cohubLifecycle", …)` 公开）。
 * 工厂本身不抛错：配置读取 / 定时器 / 日志全部包裹降级。
 */
export function createLifecycleService(options: CreateLifecycleOptions): CohubLifecycleService {
  const logger = options?.logger;
  const warn = (message: string, error?: unknown): void => {
    try {
      const detail = error instanceof Error ? error.message : error === undefined ? "" : String(error);
      logger?.warn?.(detail === "" ? message : message + detail);
    } catch {
      /* 日志器自身异常也忽略 */
    }
  };
  const safeInvoke = (label: string, invoke: () => void): void => {
    try {
      invoke();
    } catch (error) {
      warn("[cohub lifecycle] " + label + " 订阅者抛出异常（已忽略）：", error);
    }
  };

  let disposed = false;
  const typedListeners = new Map<CohubLifecycleEventType, Set<(event: any) => void>>();
  const anyListeners = new Set<(event: CohubLifecycleEvent) => void>();
  const configListeners = new Set<(snapshot: CohubConfigSnapshot) => void>();
  const dispatches = new Map<string, DispatchRecord>();
  const legacyIds = new Map<string, string>();
  // background/* 独立族：独立的类型表、全量订阅表与任务快照（与 delegate/* 的上面几组互不相通）。
  const backgroundTypedListeners = new Map<BackgroundEventType, Set<(event: any) => void>>();
  const backgroundListeners = new Set<(event: CohubBackgroundEvent) => void>();
  const backgroundTasks = new Map<string, BackgroundTaskRecord>();
  const seenBackgroundEventIds = new Set<string>();

  // ── 事件发布 ────────────────────────────────────────────────────────────────
  const publish = (event: CohubLifecycleEvent): void => {
    if (disposed) return;
    const typed = typedListeners.get(event.type);
    if (typed && typed.size > 0) {
      for (const listener of [...typed]) safeInvoke(event.type + " on", () => listener(event));
    }
    if (anyListeners.size > 0) {
      for (const listener of [...anyListeners]) safeInvoke("subscribe", () => listener(event));
    }
  };

  const publishBackground = (event: CohubBackgroundEvent): void => {
    if (disposed) return;
    const typed = backgroundTypedListeners.get(event.type);
    if (typed && typed.size > 0) {
      for (const listener of [...typed]) safeInvoke(event.type + " on", () => listener(event));
    }
    if (backgroundListeners.size > 0) {
      for (const listener of [...backgroundListeners]) safeInvoke("subscribeBackground", () => listener(event));
    }
  };

  const rememberBackgroundEventId = (eventId: string): void => {
    seenBackgroundEventIds.add(eventId);
    while (seenBackgroundEventIds.size > MAX_BACKGROUND_EVENT_IDS) {
      const first = seenBackgroundEventIds.values().next();
      if (first.done === true) break;
      seenBackgroundEventIds.delete(first.value);
    }
  };

  const rememberBackgroundTask = (rec: BackgroundTaskRecord): void => {
    backgroundTasks.delete(rec.taskId);
    backgroundTasks.set(rec.taskId, rec);
    while (backgroundTasks.size > MAX_BACKGROUND_TASKS) {
      // 只淘汰已终态的最旧记录；活跃任务不淘汰（活跃数天然有界于后台容量）。
      let victim: string | undefined;
      for (const [id, candidate] of backgroundTasks) {
        if (candidate.terminal !== undefined) { victim = id; break; }
      }
      if (victim === undefined) break;
      backgroundTasks.delete(victim);
    }
  };

  /**
   * 接入 background/*（独立族）。只搬运 + 维护任务关联快照：
   *   · 校验失败 → warn 丢弃；重复 eventId → 丢弃；
   *   · 同一 taskId 已终态 → 之后任何 state 丢弃（不重发终态、不推出 end、不产生通知）；
   *   · 旧 attempt（< 任务最新 attempt）的 task-created / state 迟到 → 丢弃（旧 attempt 不得覆盖新 attempt）；
   *   · background/control 只原样转发：不改任务快照、不产生 / 重置路由回执、不触发任何 delegate 事件。
   */
  const ingestBackgroundEvent = (raw: unknown): boolean => {
    if (disposed) return false;
    try {
      const validation = validateBackgroundEvent(raw);
      if (!validation.ok) {
        warn("[cohub lifecycle] 拒绝非法 background 事件（已忽略）：" + validation.errors.join("; "));
        return false;
      }
      const event = validation.event;
      if (seenBackgroundEventIds.has(event.eventId)) return false;
      // N2：先记后判闸 —— 下面即使因终态幂等 / 旧 attempt / 非终态而不再转发，eventId 也已登记，
      // 同一事件重放按重复丢弃；有界 FIFO（MAX_BACKGROUND_EVENT_IDS）只记 id，不存事件载荷。
      rememberBackgroundEventId(event.eventId);
      const existing = backgroundTasks.get(event.taskId);
      if (event.type === "background/control") {
        if (existing === undefined) {
          rememberBackgroundTask({
            taskId: event.taskId,
            ownerSessionId: event.ownerSessionId,
            jobId: event.jobId,
            updatedAt: event.at,
          });
        }
        publishBackground(event);
        return true;
      }
      // 终态之后：不再接受任何 task-created / state（终态幂等、不可回滚）。
      if (existing?.terminal !== undefined) return false;
      if (existing?.attempt !== undefined && typeof event.attempt === "number" && event.attempt < existing.attempt) return false;
      const rec: BackgroundTaskRecord = existing ?? { taskId: event.taskId };
      rec.ownerSessionId = event.ownerSessionId;
      rec.jobId = event.jobId;
      // attempt / dispatchId 只在事件真实携带时才对账落账：缺失或伪造的空值不得抹掉已绑定的关联。
      if (typeof event.attempt === "number" && Number.isInteger(event.attempt) && event.attempt >= 1) rec.attempt = event.attempt;
      if (typeof event.dispatchId === "string" && event.dispatchId.length > 0) rec.dispatchId = event.dispatchId;
      rec.updatedAt = event.at;
      if (event.type === "background/task-created") {
        rec.origin = event.origin;
        rec.skill = event.skill;
        rec.title = event.title;
        rec.parentSessionId = event.parentSessionId;
        rec.rootSessionId = event.rootSessionId;
        rec.itemId = event.itemId;
        rec.directionVersion = event.directionVersion;
      } else {
        const state: BackgroundStateEvent = event;
        // N1：下面是纯搬运（不校验中间态附加语义，契约门禁已由 validateBackgroundEvent 完成）；
        // 只有 isBackgroundTerminalState 才落 terminal / outcome，非终态不写 outcome、不推出终态。
        rec.state = state.state;
        rec.directionVersion = state.directionVersion;
        rec.itemId = state.itemId ?? rec.itemId;
        rec.childSessionId = state.childSessionId;
        rec.runId = state.runId;
        rec.stopReason = state.stopReason;
        rec.reason = state.reason;
        if (isBackgroundTerminalState(state.state)) {
          rec.terminal = state.state as BackgroundTerminalState;
          rec.outcome = state.outcome;
        }
      }
      rememberBackgroundTask(rec);
      publishBackground(event);
      return true;
    } catch (error) {
      warn("[cohub lifecycle] ingestBackgroundEvent 处理失败（已忽略）：", error);
      return false;
    }
  };

  const getBackgroundTask = (taskId: string): BackgroundTaskSnapshot | undefined => {
    if (typeof taskId !== "string" || taskId.length === 0) return undefined;
    const rec = backgroundTasks.get(taskId);
    if (rec === undefined) return undefined;
    const snapshot: BackgroundTaskSnapshot = { taskId: rec.taskId };
    for (const key of [
      "ownerSessionId", "jobId", "origin", "skill", "title", "parentSessionId", "rootSessionId", "itemId",
      "attempt", "dispatchId", "directionVersion", "childSessionId", "runId", "state", "terminal", "outcome",
      "stopReason", "reason", "updatedAt",
    ] as const) {
      const value = rec[key];
      if (value !== undefined) (snapshot as unknown as Record<string, unknown>)[key] = value;
    }
    return Object.freeze(snapshot);
  };

  const optionalBase = (rec: DispatchRecord): { teamId?: string; model?: OfficeRunModel } => {
    const out: { teamId?: string; model?: OfficeRunModel } = {};
    if (rec.teamId !== undefined) out.teamId = rec.teamId;
    const model = freezeModel(rec.model);
    if (model !== undefined) out.model = model;
    return out;
  };

  const pruneDispatches = (protectId?: string): void => {
    if (dispatches.size <= MAX_DISPATCHES) return;
    for (const [id, rec] of [...dispatches]) {
      if (dispatches.size <= MAX_DISPATCHES) break;
      if (id === protectId) continue;
      if (rec.ended) dispatches.delete(id);
    }
  };

  const pruneLegacyIds = (): void => {
    while (legacyIds.size > MAX_LEGACY_IDS) {
      const first = legacyIds.keys().next().value;
      if (first === undefined) break;
      legacyIds.delete(first);
    }
  };

  const legacyKeyOf = (record: { skill: string; attempt: number }): string => String(record.skill ?? "") + "#" + String(record.attempt ?? 0);

  /**
   * 解析 dispatchId：调用方给出（delegate / delegate_batch 都给出）就用它；旧调用方没给时，
   * 以 skill+"#"+attempt 的 legacy 键兜底（start 补发一个 id 并记录映射，bind / end 沿用它），
   * 保证同一 attempt 的 start / bind / end 仍能关联；无任何记录可关联的 end 仍带一个新 id 发布。
   */
  const resolveDispatchId = (record: { skill: string; attempt: number; dispatchId?: string }, starting: boolean): string => {
    const direct = record.dispatchId;
    const key = legacyKeyOf(record);
    if (typeof direct === "string" && direct.length > 0) {
      legacyIds.set(key, direct);
      pruneLegacyIds();
      return direct;
    }
    const mapped = legacyIds.get(key);
    if (starting) {
      const fresh = mapped ?? nextDispatchId("attempt");
      legacyIds.set(key, fresh);
      pruneLegacyIds();
      return fresh;
    }
    return mapped ?? nextDispatchId("untracked");
  };

  const onAttemptStart = (record: DelegateAttemptStartRecord): void => {
    if (disposed) return;
    try {
      if (record === null || record === undefined || typeof record !== "object") return;
      const dispatchId = resolveDispatchId(record, true);
      if (dispatchId === "") return;
      const known = dispatches.get(dispatchId);
      // 已收口后迟到的 start：不复活、不再发布（终态已定）。
      if (known?.ended === true) return;
      const rec: DispatchRecord = known ?? { dispatchId, skill: String(record.skill ?? ""), attempt: Number(record.attempt ?? 0), ended: false };
      rec.skill = String(record.skill ?? rec.skill);
      rec.attempt = Number.isFinite(Number(record.attempt)) ? Number(record.attempt) : rec.attempt;
      rec.rootSessionId = typeof record.rootSessionId === "string" ? record.rootSessionId : rec.rootSessionId;
      rec.parentSessionId = typeof record.parentSessionId === "string" ? record.parentSessionId : rec.parentSessionId;
      rec.task = typeof record.task === "string" ? record.task : rec.task;
      if (record.teamId !== undefined) rec.teamId = record.teamId;
      if (record.model !== undefined) rec.model = freezeModel(record.model);
      if (typeof record.startedAt === "number") rec.startedAt = record.startedAt;
      dispatches.delete(dispatchId);
      dispatches.set(dispatchId, rec);
      pruneDispatches(dispatchId);
      const event: DelegateStartEvent = Object.freeze({
        version: COHUB_LIFECYCLE_VERSION,
        type: LIFECYCLE_EVENT_START,
        dispatchId,
        skill: rec.skill,
        attempt: rec.attempt,
        rootSessionId: typeof rec.rootSessionId === "string" ? rec.rootSessionId : "",
        parentSessionId: typeof rec.parentSessionId === "string" ? rec.parentSessionId : "",
        task: typeof rec.task === "string" ? rec.task : rec.skill,
        startedAt: typeof rec.startedAt === "number" ? rec.startedAt : Date.now(),
        ...optionalBase(rec),
      });
      publish(event);
    } catch (error) {
      warn("[cohub lifecycle] onAttemptStart 处理失败（已忽略）：", error);
    }
  };

  const onAttemptBind = (record: DelegateAttemptBindRecord): void => {
    if (disposed) return;
    try {
      if (record === null || record === undefined || typeof record !== "object") return;
      const dispatchId = resolveDispatchId(record, false);
      if (dispatchId === "") return;
      const known = dispatches.get(dispatchId);
      // 已收口后迟到的 bind：忽略（终态已定，不再发布绑定）。
      if (known?.ended === true) return;
      const rec: DispatchRecord = known ?? { dispatchId, skill: String(record.skill ?? ""), attempt: Number(record.attempt ?? 0), ended: false };
      const childSessionId = typeof record.childSessionId === "string" ? record.childSessionId : "";
      rec.childSessionId = childSessionId;
      if (known === undefined) {
        dispatches.set(dispatchId, rec);
        pruneDispatches(dispatchId);
      }
      const event: DelegateBindEvent = Object.freeze({
        version: COHUB_LIFECYCLE_VERSION,
        type: LIFECYCLE_EVENT_BIND,
        dispatchId,
        skill: rec.skill,
        attempt: rec.attempt,
        ...(typeof rec.rootSessionId === "string" ? { rootSessionId: rec.rootSessionId } : {}),
        childSessionId,
        boundAt: Date.now(),
        ...optionalBase(rec),
      });
      publish(event);
    } catch (error) {
      warn("[cohub lifecycle] onAttemptBind 处理失败（已忽略）：", error);
    }
  };

  const onAttempt = (record: DelegateAttemptRecord): void => {
    if (disposed) return;
    try {
      if (record === null || record === undefined || typeof record !== "object") return;
      const dispatchId = resolveDispatchId(record, false);
      if (dispatchId === "") return;
      const known = dispatches.get(dispatchId);
      // 终态幂等：同一 dispatchId 的重复 / 迟到 end 只发布一次。
      if (known?.ended === true) return;
      // 终态闸门：delegate/end 只对终态 outcome 发出；非终态（running / paused / …）一律丢弃并 warn。
      const outcome = (record as { outcome?: unknown }).outcome;
      if (!isLifecycleTerminalOutcome(outcome)) {
        warn("[cohub lifecycle] onAttempt 收到非终态 outcome（不发布 delegate/end）：", String(outcome));
        return;
      }
      const rec: DispatchRecord = known ?? { dispatchId, skill: String(record.skill ?? ""), attempt: Number(record.attempt ?? 0), ended: false };
      if (typeof record.skill === "string" && record.skill !== "") rec.skill = record.skill;
      if (typeof record.attempt === "number" && Number.isFinite(record.attempt)) rec.attempt = record.attempt;
      if (record.rootSessionId !== undefined) rec.rootSessionId = record.rootSessionId;
      if (record.teamId !== undefined) rec.teamId = record.teamId;
      if (record.model !== undefined) rec.model = freezeModel(record.model);
      if (typeof record.startedAt === "number") rec.startedAt = record.startedAt;
      if (typeof record.childSessionId === "string" && record.childSessionId !== "") rec.childSessionId = record.childSessionId;
      rec.ended = true;
      const endedAt = typeof record.endedAt === "number" ? record.endedAt : Date.now();
      rec.endedAt = endedAt;
      rec.outcome = outcome;
      if (record.stopReason !== undefined) rec.stopReason = record.stopReason;
      dispatches.delete(dispatchId);
      dispatches.set(dispatchId, rec);
      pruneDispatches(dispatchId);
      const event: DelegateEndEvent = Object.freeze({
        version: COHUB_LIFECYCLE_VERSION,
        type: LIFECYCLE_EVENT_END,
        dispatchId,
        skill: rec.skill,
        attempt: rec.attempt,
        ...(typeof rec.rootSessionId === "string" ? { rootSessionId: rec.rootSessionId } : {}),
        ...(typeof rec.parentSessionId === "string" ? { parentSessionId: rec.parentSessionId } : {}),
        ...(typeof rec.task === "string" ? { task: rec.task } : {}),
        childSessionId: typeof rec.childSessionId === "string" ? rec.childSessionId : "",
        startedAt: typeof rec.startedAt === "number" ? rec.startedAt : endedAt,
        endedAt,
        outcome,
        ...(record.stopReason !== undefined ? { stopReason: record.stopReason } : {}),
        ...optionalBase(rec),
      });
      publish(event);
    } catch (error) {
      warn("[cohub lifecycle] onAttempt 处理失败（已忽略）：", error);
    }
  };

  // ── 只读配置快照 ────────────────────────────────────────────────────────────
  let currentConfig: CohubConfigSnapshot | undefined;
  let configFingerprint = "";
  let revision = 0;

  const getConfig = (): CohubConfigSnapshot => {
    if (disposed) {
      return Object.freeze({ version: COHUB_LIFECYCLE_VERSION, revision, activeTeam: null, roles: Object.freeze([]), teams: Object.freeze([]), models: Object.freeze([]) });
    }
    try {
      const source = options?.readConfig?.() ?? {};
      const data = buildConfigData(source);
      const fingerprint = JSON.stringify([data.activeTeam, data.roles, data.teams, data.models]);
      if (currentConfig === undefined || fingerprint !== configFingerprint) {
        revision = currentConfig === undefined ? 1 : revision + 1;
        configFingerprint = fingerprint;
        currentConfig = Object.freeze({ version: COHUB_LIFECYCLE_VERSION, revision, ...data });
        const snapshot = currentConfig;
        if (configListeners.size > 0) {
          for (const listener of [...configListeners]) safeInvoke("subscribeConfig", () => listener(snapshot));
        }
      }
    } catch (error) {
      warn("[cohub lifecycle] 读取配置快照失败（沿用上次快照）：", error);
    }
    if (currentConfig === undefined) {
      currentConfig = Object.freeze({ version: COHUB_LIFECYCLE_VERSION, revision, activeTeam: null, roles: Object.freeze([]), teams: Object.freeze([]), models: Object.freeze([]) });
    }
    return currentConfig;
  };

  const subscribeConfig = (listener: (snapshot: CohubConfigSnapshot) => void): (() => void) => {
    if (typeof listener !== "function") return () => {};
    configListeners.add(listener);
    return () => {
      configListeners.delete(listener);
    };
  };

  const on = <K extends LifecycleEventTypeAll>(type: K, listener: (event: LifecycleEventMapAll[K]) => void): (() => void) => {
    if (typeof listener !== "function") return () => {};
    const entry = listener as (event: any) => void;
    if ((BACKGROUND_EVENT_TYPES as readonly string[]).includes(type)) {
      // background/*：独立的类型表，绝不进入 delegate 的 typedListeners / anyListeners。
      const btype = type as unknown as BackgroundEventType;
      let bset = backgroundTypedListeners.get(btype);
      if (!bset) {
        bset = new Set<(event: any) => void>();
        backgroundTypedListeners.set(btype, bset);
      }
      bset.add(entry);
      return () => {
        const current = backgroundTypedListeners.get(btype);
        if (!current) return;
        current.delete(entry);
        if (current.size === 0) backgroundTypedListeners.delete(btype);
      };
    }
    const dtype = type as unknown as CohubLifecycleEventType;
    let set = typedListeners.get(dtype);
    if (!set) {
      set = new Set<(event: any) => void>();
      typedListeners.set(dtype, set);
    }
    set.add(entry);
    return () => {
      const current = typedListeners.get(dtype);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) typedListeners.delete(dtype);
    };
  };

  const subscribe = (listener: (event: CohubLifecycleEvent) => void): (() => void) => {
    if (typeof listener !== "function") return () => {};
    anyListeners.add(listener);
    return () => {
      anyListeners.delete(listener);
    };
  };

  const subscribeBackground = (listener: (event: CohubBackgroundEvent) => void): (() => void) => {
    if (typeof listener !== "function") return () => {};
    backgroundListeners.add(listener);
    return () => {
      backgroundListeners.delete(listener);
    };
  };

  const getDispatch = (dispatchId: string): DispatchSnapshot | undefined => {
    const rec = dispatches.get(dispatchId);
    if (rec === undefined) return undefined;
    const model = freezeModel(rec.model);
    const snapshot: DispatchSnapshot = {
      dispatchId: rec.dispatchId,
      skill: rec.skill,
      attempt: rec.attempt,
      ...(typeof rec.rootSessionId === "string" ? { rootSessionId: rec.rootSessionId } : {}),
      ...(typeof rec.parentSessionId === "string" ? { parentSessionId: rec.parentSessionId } : {}),
      ...(typeof rec.task === "string" ? { task: rec.task } : {}),
      ...(rec.teamId !== undefined ? { teamId: rec.teamId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(typeof rec.startedAt === "number" ? { startedAt: rec.startedAt } : {}),
      ...(typeof rec.childSessionId === "string" ? { childSessionId: rec.childSessionId } : {}),
      ended: rec.ended === true,
      ...(typeof rec.endedAt === "number" ? { endedAt: rec.endedAt } : {}),
      ...(rec.outcome !== undefined ? { outcome: rec.outcome } : {}),
      ...(rec.stopReason !== undefined ? { stopReason: rec.stopReason } : {}),
    };
    return Object.freeze(snapshot);
  };

  // 轮询：volatile 配置在设置页热改不会回调本服务，用低频轮询触发 getConfig() 的去重比较并通知订阅者。
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    const intervalMs = typeof options?.pollIntervalMs === "number" && options.pollIntervalMs > 0 ? options.pollIntervalMs : DEFAULT_CONFIG_POLL_MS;
    timer = setInterval(() => {
      try {
        getConfig();
      } catch (error) {
        warn("[cohub lifecycle] 配置轮询失败（已忽略）：", error);
      }
    }, intervalMs);
    // 不让轮询句柄阻止宿主进程退出（Node / Bun 均有 unref；缺失则降级保留）。
    (timer as unknown as { unref?: () => void })?.unref?.();
  } catch (error) {
    warn("[cohub lifecycle] 配置轮询定时器创建失败（降级为按需读取）：", error);
    timer = undefined;
  }

  const observer: DelegateObserver = {
    onAttemptStart,
    onAttemptBind,
    onAttempt,
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (timer !== undefined) {
      try {
        clearInterval(timer);
      } catch {
        /* 忽略 */
      }
      timer = undefined;
    }
    typedListeners.clear();
    anyListeners.clear();
    configListeners.clear();
    dispatches.clear();
    legacyIds.clear();
    backgroundTypedListeners.clear();
    backgroundListeners.clear();
    backgroundTasks.clear();
    seenBackgroundEventIds.clear();
  };

  const service: CohubLifecycleService = {
    name: COHUB_LIFECYCLE_SERVICE,
    version: COHUB_LIFECYCLE_VERSION,
    protocol: COHUB_LIFECYCLE_PROTOCOL,
    on,
    subscribe,
    subscribeBackground,
    ingestBackgroundEvent,
    getBackgroundTask,
    getDispatch,
    getConfig,
    subscribeConfig,
    observer: Object.freeze(observer),
    dispose,
  };
  return Object.freeze(service);
}
