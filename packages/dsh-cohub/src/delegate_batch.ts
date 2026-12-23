// src/delegate_batch.ts —— 批量并行委派工具
// 在一次工具调用内部用 Promise.allSettled() 并行启动多个子代理任务，
// 每个 task 有独立的 AbortController 超时控制，超时时主动中止子代理。
// 跳过 N2 停滞检测和 P1-2 重试，保持简单可靠。
import { defineTool } from "@deepseek-ai/dsh-tools";
import { formatBackgroundBatchNotice } from "./background-notice.ts";
// 批2：后台任务控制表 + 统一后台判定（与 delegate 单发共用同一 helper）。
import {
  decideBackgroundMode,
  getFallbackBackgroundRegistry,
  isCancelRequested,
  type BackgroundAttemptBinding,
  type BackgroundTasksService,
} from "./background-tasks.ts";
import {
  buildRouteReceipt,
  captureRouteEpoch,
  formatRouteReceipt,
  proposalFromRoute,
  recordRouteReceipt,
  renderRouteReceiptLine,
  type RouteCapture,
  type RouteReceipt,
  type RouteReceiptSink,
} from "./route-receipt.ts";
import { assertDelegationBudget, budgetFromConfig } from "./delegation-context-budget.ts";
import {
  resolveSkillAndRoute,
  buildAgentOptions,
  budgetSubagentResult,
  resolveContractText,
  buildDelegatePrompt,
  createEnvContract,
  createEnvSig,
  resolveSkillToolFilter,
  resolveSkillAgentPreset,
  formatSkillLabel,
  formatDegradeNotes,
  upsertDegradeNote,
  firstLineClamped,
  DEFAULT_FALLBACK_SKILL,
  guardDelegationDepth,
  DELEGATE_PERSONA,
  DEFAULT_SPAWN_TRANSPORT,
  describeFailureDetail,
  maskSecrets,
  startSubagentRun,
  DELEGATE_OUTPUT_CONFIG,
  resolveRouteOutputContract,
  buildOutputContractBlock,
  CONTRACT_REWRITE_MAX_CHARS,
  resolveAgentPresetId,
  // T3：纯调度父 / 只读父 / 无身份父禁止隐式继承父组合（判定与文案与单发共用同一实现）
  describePresetInheritanceBlocked,
  // T3：只读子任务（ro / ro-net）禁止隐式继承——即使父组合可证明是执行型
  describeReadOnlyTaskBlocked,
  PresetUnavailableError,
  // 后台批量：jobs 服务/owner 解析复用 delegate 单发后台的同一套探测式解析
  // （owner.ctx 优先、绝不直读 ctx.jobs、0.2.x owner=session id 字符串）。
  resolveJobsService,
  resolveJobOwner,
  resolveJobOwnerId,
  resolveRoleTables,
  type SkillRouteSource,
  type DelegateConfig,
  type SkillRouteConfig,
  type DegradeNote,
} from "./delegate.ts";
// 失败「原文回传」单一出口（与 delegate 同一套优先级：子会话最后公开事件 → diagnostic → 残留 error → output）
import { resolveFailureRawText, resolveSessionReader } from "./delegate-failure.ts";
import { applyResultBudget, approxTokens, clipDiagnosticTrailer, resolveResultBudget, resolveSkillResultMaxChars } from "./result-budget.ts";
import { validateContractText, formatContractViolation } from "./output-contract.ts";
import { COHUB_SKILLS, type CoHubSkill } from "./skills.ts";
import {
  allowsPresetInheritance,
  classifyParentComposition,
  describeRoleNotAllowed,
  isReadOnlyTier,
  isReadOnlyTierPresetId,
  isRoleAllowed,
  listAllowedRoles,
  policyFromRole,
  resolveActiveTeam,
  resolveRolePolicy,
  resolveSkillSnapshot,
  resolveTeamFilter,
  type ParentComposition,
  type EffectiveRolePolicy,
  type RoleOverride,
  type SkillSnapshot,
  type TeamFilterConfig,
  type Tier,
} from "./roles.ts";
import { contentText } from "./text-utils.ts";
import { evaluateInheritanceGate } from "./delegate-preset-gate.ts";
import { WALL_CLOCK_BUDGET_MS } from "./shared/constants.ts";
import { maybeDeferTodoNudge } from "./todo-nudge.ts";
// 批4 入口瘦身：待办提醒默认停用（原生提醒接管），由 nativeTakeover.todoReminder 开关恢复。
import { resolveNativeTakeover } from "./native-takeover.ts";
import { validateTaskScope } from "./granularity.ts";
import { describeActivationContractError } from "./contract-probe.ts";
import { nextOfficeDispatchId, resolveActivationModel, resolveOfficeRootSessionId } from "./delegate.ts";

/**
 * 降级提示里回显 taskId 的字符上限。
 *
 * 只作用于提示回显（`[<taskId> <what>，…]`）：taskId 是调用方自由填写的字符串，
 * 可能带换行（破坏单行）、带半角方括号（伪造提示边界）或极长（撑爆返回预算）。
 * 归一用 delegate.ts 的 firstLineClamped（取首行 + 压空白 + 方括号转全角 + 截断加 `…`）。
 * `task.id` 的原始值在结果映射等处**不受此上限影响**——这里只是展示层归一。
 */
const BATCH_TASK_ID_ECHO_MAX = 40;

/**
 * **内置**角色的静态名单（唯一权威来源：skills.ts 的 COHUB_SKILLS 运行时值）。
 * 仍用于 parameters 里 skill.description 的可读名单（schema 是静态的，装不下运行时自定义角色）。
 *
 * 派发前的**白名单校验**已改为运行时统一快照（内置 ∪ config.customRoles，见
 * {@link assertKnownSkill}）——自定义角色因此可被 delegate_batch 引用，与 delegate 一致。
 */
const KNOWN_SKILL_NAMES: readonly string[] = COHUB_SKILLS.map(s => s.name);

/** 内置名单的「13 选 1」单行文案（schema description 用） */
const SKILL_NAMES_TEXT = KNOWN_SKILL_NAMES.join(", ");

/**
 * 白名单校验：非空 skill 必须在**运行时快照**（内置 ∪ config.customRoles）内，且未被禁用。
 * 空串/缺失一律放行（由调用方的既有兜底逻辑处理，保持 :382-394 行为不变）。
 * 命中返回 { ok: true }；未命中返回带「正确写法」的错误文案，由调用方转成该 task 的 error 结果。
 *
 * 错误文案区分两种失败（接线自定义角色后才可能出现第二种）：
 *   - 不存在（拼错 / 未登记）→ 回显**当前**可用角色全名单（含自定义角色）；
 *   - 存在但被 config.disabledSkills 禁用 → 明确提示「改配置而非改名」。
 *
 * 导出仅为单测（test/roles-dispatch.ts）覆盖批量路径的白名单判据；运行时只在本文件内调用。
 */
export function assertKnownSkill(
  raw: string,
  snapshot: SkillSnapshot,
  teamConfig?: TeamFilterConfig,
  presetId?: string,
): { ok: true } | { ok: false; error: string } {
  if (raw.length === 0) return { ok: true };
  const lookup = snapshot.resolve(raw);
  if (lookup.ok) return { ok: true };
  // 可用名单按团队限员动态生成：当前会话预设命中团队（或旧 activeTeam 生效）时只列该团队成员，
  // 否则列统一快照的全部角色（内置 ∪ customRoles）——文案与 orchestrator 看到的名单保持同源。
  const activeTeam = teamConfig === undefined
    ? null
    : (presetId === undefined ? resolveActiveTeam(teamConfig) : resolveTeamFilter(teamConfig, presetId).team);
  const scoped = activeTeam === null
    ? [...snapshot.names]
    : snapshot.names.filter((name) => activeTeam.members.includes(name));
  const allowedNames = activeTeam === null
    // 未传团队配置（旧调用 / 单测）→ 用调用方快照；传了 → 按 listAllowedRoles 动态生成
    // （其内置 ∪ customRoles 与上面的 skillSnapshot 同源，名单一致）
    ? (teamConfig === undefined ? [...snapshot.names] : listAllowedRoles(teamConfig))
    : (scoped.length > 0 ? scoped : [...activeTeam.members]);
  const names = allowedNames.join(" / ");
  const scopeNote = activeTeam === null
    ? ""
    : `（当前团队 "${activeTeam.name}"(${activeTeam.id}) 限定）`;
  if (lookup.reason === "disabled") {
    return {
      ok: false,
      error: `skill 名 "${raw}" 存在但已被禁用（config.disabledSkills），当前不可派发；`
        + `如需使用请将其从禁用清单中移除，而不是改名。可用角色${scopeNote}：${names}`,
    };
  }
  return {
    ok: false,
    error: `skill 名 "${raw}" 不存在。可用角色${scopeNote}：${names}`
      + (activeTeam === null
        ? `（co-orchestrator 为主代理，通常委派用其余 ${snapshot.names.length - 1} 个）`
        : ""),
  };
}

/** 单个批量委派任务 */
export interface DelegateBatchTask {
  /** 可选任务标识，用于结果映射；不提供时自动生成 task-0, task-1... */
  id?: string;
  /** 必填，专职代理技能名（必须是 co-* 代理名），如 co-fixer / co-explorer / co-oracle。
   *  漏传会被参数校验直接拒绝；万一绕过校验（旧调用 / 手写 args），运行时兜底到 co-fixer 并 warn。 */
  skill: string;
  /** 必填，给该代理的具体任务描述（自包含，写全目标、文件路径、约束） */
  prompt: string;
  /** 可选，任务粒度声明 —— 「单包硬上限」的**运行时版本**（软约束见 orchestrator 技能的粒度纪律）。
   *  - demands：可独立判定诉求数，上限 3；
   *  - domains：模块域（受影响的模块名），上限 2。
   *  超限时本 task 直接落 error 并附拆分建议（其它 task 照常派发）；**不传 = 不校验**，
   *  向后兼容历史调用（详见 granularity.ts 的 validateTaskScope）。 */
  scope?: { demands?: number; domains?: string[] };
}

/** 规范化后的批量任务：skill 已 trim 并兜底，taskId 已生成 */
interface NormalizedBatchTask {
  task: DelegateBatchTask;
  taskId: string;
  /** 规范化后的 skill 名（空值已兜底为 DEFAULT_FALLBACK_SKILL） */
  requestedSkill: string;
  /** 是否为「未提供 skill → 兜底」的情形（决定 label 里是否带 (default:co-fixer)） */
  skillFallback: boolean;
}

/** 单个批量委派结果 */
export interface DelegateBatchResult {
  id: string;
  skill: string;
  /**
   * - `completed` / `failed` / `error`：前台模式（本批等待结果）的终态；
   * - `submitted`：**后台模式**下「该 task 已注册为独立后台 job」——只是提交成功，
   *   **不代表完成**。完成/失败/取消的终态由 job 自身记录，结果经 `job_output` 取。
   */
  status: "completed" | "failed" | "error" | "submitted";
  result?: string;
  error?: string;
  stopReason?: string;
  /** SubagentResult.diagnostic 原样透传（provider 侧失败详情） */
  diagnostic?: string;
  /** 本任务的降级提示（已 formatDegradeNotes 渲染；无降级时省略）。
   *  仅作结构化字段供程序化排查——返回文本里的降级提示统一在末尾合并输出一次，
   *  这里不再重复拼进 output，避免同一提示出现两遍。 */
  degrade?: string;
  /** 该 task 实际开始派发的 epoch ms（闭包内取 Date.now()；未进入派发时省略） */
  startedAt?: number;
  /** 该 task 结束的 epoch ms（完成 / 失败 / 超时 / 启动失败 / 白名单拒绝都补） */
  endedAt?: number;
  /** endedAt - startedAt（毫秒，恒 ≥ 0）；startedAt 缺失时一并省略 */
  durationMs?: number;
  /** 子运行 id（run.id，契约上等于宿主 childId）；拿不到时省略 */
  runId?: string;
  /** 波3：结果未满足输出契约（lite 恒为标记；strict 仅在重写后仍违约时标记）。
   *  level=off / 合规时**字段不出现**（逐字节兼容）。 */
  contractViolated?: true;
  /** 后台模式：该 task 对应的后台 job id（`status === "submitted"` 时必有）。
   *  取结果用 `job_output({ job_id, wait: true })`，取消用 `job_kill({ job_id })`。 */
  jobId?: string;
  /** 后台模式：job 注册成功的 epoch ms（只表示「提交成功」这个时刻，不是完成时刻） */
  submittedAt?: number;
  /** 路由回执（预选 vs 子会话实际 epoch 配置）。
   *  - 前台 completed / failed：phase 为 confirmed / unconfirmed，childId 为实际派发（重写则重写）的子会话；
   *  - 后台 submitted：phase 恒为 selected + jobId（job 尚未派发，实际值此刻不存在，绝不伪造）；
   *  - 未配路由时为 undefined（字段不出现，逐字节兼容）。 */
  routeReceipt?: RouteReceipt;
}

/** 批量事件阶段枚举 */
export type BatchEventPhase =
  | "queued"
  | "started"
  | "completed"
  | "failed"
  | "timeout"
  | "skill-error"
  | "scope-error"
  /** 波3：strict 档契约违约 → 重写一次（该 task 的第二次派发） */
  | "contract-retry"
  /** 后台模式：该 task 已注册为独立后台 job（提交成功，**不是完成**） */
  | "submitted"
  /** 后台模式：jobs.start 失败 / jobs 服务缺失 / owner 无法解析（该 task 未提交） */
  | "job-error";

/** 单个 task 的时间线事件（每 task 最多 MAX_EVENTS_PER_TASK 条，detail ≤ BATCH_EVENT_DETAIL_MAX） */
export interface BatchEvent {
  /** 归属 task（调用方传入的 id 或自动生成的 task-N） */
  taskId: string;
  phase: BatchEventPhase;
  /** 事件发生时刻（epoch ms） */
  at: number;
  /** 附加说明（已单行化并截断到 ≤120 字符）；无内容时省略 */
  detail?: string;
}

/**
 * 工具返回的结构化载荷：`text` 是拼好的返回文本，`events` 是**顶层可选**的事件流。
 *
 * 为什么 execute 仍返回字符串而不是本对象：`DELEGATE_OUTPUT_CONFIG.schema` 是 string，
 * 宿主 render 走 `String(value)`——返回对象会被渲染成 "[object Object]"，
 * 直接打断 runtime-0.2.ts 对返回文本的既有断言。因此结构化字段通过本类型约定：
 * 文本里有人可读的「task 时间线」，程序化调用方可从 `events` 取同一批事件
 * （execute 末尾经 `exec.onBatchEvents` 可选回调发射；宿主不支持则静默跳过）。
 */
export interface DelegateBatchEnvelope {
  text: string;
  results: DelegateBatchResult[];
  events?: BatchEvent[];
}

/** 批量委派最大任务数（硬上限，防止意外超量并行压垮系统） */
const MAX_BATCH_SIZE = 20;

/**
 * 每个 task 最多保留的事件条数。
 * 事件会进上下文，必须硬限：超出**静默丢弃**（pushBatchEvent 返回 false），绝不抛错——
 * 打点是观测手段，任何情况下都不允许反过来打断派发或收集。
 */
const MAX_EVENTS_PER_TASK = 5;

/** 单条事件 detail 的字符上限（超长截断并补 `…`） */
const BATCH_EVENT_DETAIL_MAX = 120;

/** task 时间线最多渲染的 task 行数（超出的折叠成一行 `…+N`） */
const TIMELINE_MAX_ROWS = 20;

/** task 时间线单行字符上限（超长截断并补 `…`） */
const TIMELINE_LINE_MAX_CHARS = 120;

/** detail 归一：压成单行 + 压空白 + 截断到 BATCH_EVENT_DETAIL_MAX（超长保留前 N-1 字符加 `…`） */
function clampEventDetail(raw: string): string {
  const oneLine = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (oneLine.length <= BATCH_EVENT_DETAIL_MAX) return oneLine;
  return oneLine.slice(0, BATCH_EVENT_DETAIL_MAX - 1) + "…";
}

/** 记录一条事件：超每 task 上限即丢弃（返回 false），任何入参都不抛错 */
function pushBatchEvent(events: BatchEvent[], event: BatchEvent): boolean {
  if (events.length >= MAX_EVENTS_PER_TASK) return false;
  events.push({
    taskId: event.taskId,
    phase: event.phase,
    at: event.at,
    ...(event.detail === undefined ? {} : { detail: clampEventDetail(event.detail) }),
  });
  return true;
}

/**
 * 单 task 的真实完成时刻槽：由并行 map 闭包在 `run.result` settle 的**那一刻**就地写入。
 * 收集阶段（逐个 await 的串行循环）只读取它——读取时刻 ≠ 完成时刻，队头阻塞会把后者拖高。
 * 超时 / 父级 abort 时 result 可能永不 settle → 保持 undefined，消费点自行兜底取当前时刻。
 */
type TaskTiming = { endedAt?: number };

/**
 * 结果条目补时间字段（startedAt / endedAt / durationMs / runId）。
 * startedAt 缺失时整组字段省略——旧调用与测试桩的行为零变化（向后兼容）。
 * endedAt 必须传 task 的**真实完成时刻**（闭包内 TaskTiming.endedAt），不得传收集时刻。
 * 只用 Date.now() 的差值，不插入任何 await / sleep（stall-p3 有 5-8ms 级时序断言）。
 */
function withTiming(
  entry: DelegateBatchResult,
  startedAt: number | undefined,
  endedAt: number,
  runId?: string,
): DelegateBatchResult {
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt)) return entry;
  return {
    ...entry,
    startedAt,
    endedAt,
    durationMs: Math.max(0, endedAt - startedAt),
    ...(typeof runId === "string" && runId.length > 0 ? { runId } : {}),
  };
}

/**
 * 渲染「task 时间线」段：每 task 一行
 * `- [任务id] 状态 · 耗时 1234ms · 关键事件串`。
 *
 * 无任何耗时数据时返回空串（整段省略，向后兼容）；最多 TIMELINE_MAX_ROWS 行 + 一行 `…+N`；
 * 单行超 TIMELINE_LINE_MAX_CHARS 截断。**本段必须在 applyResultBudget 之后拼接**，
 * 与 degradeNotes 同策略，保证预算裁剪切不到它。
 */
function renderTaskTimeline(results: DelegateBatchResult[], eventsByTask: BatchEvent[][]): string {
  // 行按 startedAt 升序（同刻保留收集顺序）：时间线本来就该按时间读，
  // 而不是按「先收集失败条目、再收集 run 结果」的实现顺序读。
  const entries: Array<{ line: string; startedAt: number; order: number }> = [];
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    if (r === undefined) continue;
    const duration = typeof r.durationMs === "number"
      ? r.durationMs
      : typeof r.startedAt === "number" && typeof r.endedAt === "number"
        ? Math.max(0, r.endedAt - r.startedAt)
        : undefined;
    if (duration === undefined) continue;
    const chain = (eventsByTask[i] ?? []).map(e => e.phase).join("→");
    let line = "- [" + firstLineClamped(r.id, BATCH_TASK_ID_ECHO_MAX) + "] " + r.status
      + " · 耗时 " + duration + "ms" + (chain.length > 0 ? " · " + chain : "");
    if (line.length > TIMELINE_LINE_MAX_CHARS) line = line.slice(0, TIMELINE_LINE_MAX_CHARS - 1) + "…";
    entries.push({ line, startedAt: typeof r.startedAt === "number" ? r.startedAt : (r.endedAt ?? 0), order: i });
  }
  if (entries.length === 0) return "";
  entries.sort((a, b) => (a.startedAt - b.startedAt) || (a.order - b.order));
  const rows = entries.map(e => e.line);
  const shown = rows.length > TIMELINE_MAX_ROWS ? rows.slice(0, TIMELINE_MAX_ROWS) : rows;
  const overflow = rows.length - shown.length;
  return "## task 时间线\n" + shown.join("\n") + (overflow > 0 ? "\n…+" + overflow : "") + "\n\n";
}

/**
 * 创建 delegate_batch 工具。
 * 一次调用并行启动多个子代理任务，返回结构化结果。
 * 每个 task 有独立的 AbortController，超时时主动中止子代理。
 * 跳过 N2 停滞检测和 P1-2 重试。
 */
export function createDelegateBatchTool(
  ctx: any,
  getRoutes: SkillRouteSource,
  config: DelegateConfig = {},
  getSettings?: () => any,
) {
  const envContract = createEnvContract(config);
  const envSig = createEnvSig(config);
  // 批2：后台任务控制表（宿主 index.ts 注入；旧调用方/测试未注入时退回本地实例）。
  // S7（整合接线）：同 delegate —— 未注入时走 getFallbackBackgroundRegistry(ctx)：
  // 同 ctx 共享同一张控制表（delegate / delegate_batch / 控制面看到同一队列，可对账），
  // ctx 能解析 cohubLifecycle 时补等价 publish → lifecycle.ingestBackgroundEvent；
  // 解析不到则 warn 留痕、自持控制表照常工作（纯嵌入/测试宿主没有 lifecycle 订阅面）。
  // 真实宿主 index.ts 始终显式注入带 publish 的 registry，生产路径不经 fallback。
  const backgroundTasks: BackgroundTasksService = config.backgroundTasks
    ?? getFallbackBackgroundRegistry(ctx, ctx?.logger);

  function resolveRuntimeConfig() {
    const settingsNow = getSettings ? (getSettings() ?? {}) : {};
    const scheduleCfg = settingsNow.schedule ?? config.schedule;
    // maxParallelBatch：从 settings 读取（默认 5，与 ScheduleConfig schema 缺省一致），与硬上限 MAX_BATCH_SIZE 取小值；
    // 保留 MAX_BATCH_SIZE 作为绝对安全上限（防止配置错误导致超量并行）。
    const rawMaxParallel = Math.max(1, scheduleCfg?.maxParallelBatch ?? 5);
    // P1-3（子代理结果预算）：settings 优先，config 兜底；缺省值即生效
    const budget = resolveResultBudget(settingsNow.resultBudget ?? config.resultBudget);
    // P1-1（子代理工具表裁剪）：默认开启；settings 未提供时回落 config
    const toolFilterEnabled = (settingsNow.toolFilter ?? config.toolFilter)?.enabled ?? true;
    // 子代理独立精简 preset：默认开启（settings 优先，config 兜底）
    const presetEnabled = (settingsNow.delegateSubagentPreset ?? config.delegateSubagentPreset)?.enabled ?? true;
    // 角色表（customRoles / roleOverrides）：**每批只读一次**，本次批量的技能快照、白名单、
    // 工具裁剪、preset、团队过滤全部用这同一份已解析快照（与 delegate 单发同一出口）。
    // 空数组是有效值（用户清空自定义角色）→ 原样使用，绝不回落旧配置。
    const roleTables = resolveRoleTables(config, settingsNow);
    // 团队过滤（Config.teams / activeTeam）：settings 优先，config 兜底；activeTeam 为空 → 不限制
    const teamFilter: TeamFilterConfig = {
      teams: settingsNow.teams ?? config.teams,
      activeTeam: settingsNow.activeTeam ?? config.activeTeam,
      customRoles: roleTables.customRoles,
      disabledSkills: config.disabledSkills,
    };
    // 批2：后台判定配置与 delegate 单发同口径：settings 优先，config 兜底；enabled 缺省 false。
    const bgCfg = settingsNow.delegateBackground ?? config.delegateBackground;
    const background = {
      enabled: bgCfg?.enabled === true,
      defaultFor: Array.isArray(bgCfg?.defaultFor)
        ? bgCfg.defaultFor.filter((name: unknown): name is string => typeof name === "string" && name.length > 0)
        : ([] as string[]),
    };
    // 批4 入口瘦身：cohub 待办提醒（批量结果回来后催回写任务面板）默认停用，由原生提醒接管；
    // settings 优先、config 兜底；缺省（含旧调用方不带该字段）→ false = 不注入 deferContext。
    const todoReminder = resolveNativeTakeover(settingsNow.nativeTakeover ?? config.nativeTakeover).todoReminder;
    return {
      wallClockBudgetMs: Math.max(0, scheduleCfg?.wallClockBudgetMs ?? WALL_CLOCK_BUDGET_MS),
      maxParallelBatch: Math.min(rawMaxParallel, MAX_BATCH_SIZE),
      budget,
      toolFilterEnabled,
      presetEnabled,
      teamFilter,
      roleTables,
      background,
      todoReminder,
    };
  }

  /**
   * 后台批量的启动错误文本（与 delegate 单发后台 `describeBgFallback` 同口径）：
   * 只取首行 + 压空白 + ≤200 字符 —— 不把内部路径/多行堆栈/整页 HTML 回传给调用方。
   */
  function describeJobStartError(error: unknown): string {
    const message = (error as any)?.message;
    const raw = typeof message === "string" && message.length > 0 ? message : String(error);
    const firstLine = (raw.split(/\r?\n/)[0] ?? "").replace(/\s+/g, " ").trim();
    const text = firstLine.length > 0 ? firstLine : "unknown";
    return text.length > 200 ? text.slice(0, 200) : text;
  }

  /**
   * 中断标记错误：用字段 `batchInterrupt` 而不是 instanceof —— 类身份跨模块重载不稳定，
   * 字段判定才可靠。job 结算阶段据此区分 killed（取消）与 failed（超时）。
   */
  function interruptError(reason: "cancelled" | "timeout", message: string): Error {
    const error = new Error(message);
    (error as any).batchInterrupt = reason;
    return error;
  }

  /** 幂等释放子代理句柄：**同步发起**（不留延迟窗口），返回的 Promise 只挂吞掉旁路，绝不 await。 */
  function disposeRunHandle(handle: any): void {
    if (handle === undefined || handle === null) return;
    try {
      const maybe = handle.dispose?.();
      if (maybe !== undefined && maybe !== null && typeof (maybe as any).then === "function") {
        void (maybe as Promise<unknown>).then(undefined, () => { /* 已释放 */ });
      }
    } catch { /* 已释放 */ }
  }

  /**
   * **先消费、后释放**：迟到 receipt 的 `result` 可能是一个永不观察的 promise——
   * 它的拒绝（`dispose()` 同步触发的 AbortError 是最常见的一种）若无人持有，就是 unhandledRejection。
   * 因此这里先挂一个拒绝处理器（`Promise.resolve` 把 thenable 的 `then` 抛错也转成被消费的拒绝），
   * 再去 dispose。getter / 非 thenable / `then` 抛错一律吞掉，绝不因此引入新的无主拒绝。
   */
  function consumeRunResult(handle: any): void {
    try {
      const result = handle?.result;
      if (result === undefined || result === null) return;
      void Promise.resolve(result).then(undefined, () => { /* 迟到结果已无主，拒绝在此消费 */ });
    } catch { /* getter 抛错：已无主，忽略 */ }
  }

  /** runBackgroundTask 的入参（每项独立，绝无跨 job 共享的可变引用） */
  interface BackgroundTaskInput {
    cancelAc: AbortController;
    taskId: string;
    skillName: string;
    skillTag: string;
    route: SkillRouteConfig | undefined;
    buildPrompt: (rewriteNote?: string) => string;
    outputContract: ReturnType<typeof resolveRouteOutputContract>;
    taskNotes: DegradeNote[];
    toolFilter: any;
    agentPreset: any;
    /** T3：父组合判定（见 roles.ts classifyParentComposition），决定 preset 被拒时能否继承重试 */
    parentComposition: ParentComposition;
    /** T3：本次子任务的真实档位（ro / ro-net = 只读任务，任何父组合都不得隐式继承） */
    taskTier: Tier | null;
    wallClockBudgetMs: number;
    budget: ReturnType<typeof resolveResultBudget>;
    /** 派发用的父 Agent 实例（exec.agent，owner 契约用 session id，这里只用于 spawn） */
    parent: any;
    /** 本次工具调用的 exec（结果预算要经它落盘 / 取 signal） */
    exec: any;
    /**
     * P6（办公室）观测者：后台 job 的每次真实派发同样要出现在办公室里。
     * 缺省 = 完全零行为变化（所有观测点仅在非空时才执行）。
     */
    observer?: import("./delegate.ts").DelegateObserver;
    /** 办公室 dispatchId 前缀（与前台同一批次标识；**不依赖用户可重复的 task.id**）。 */
    officeDispatchPrefix?: string;
    /** 本 task 在本批中的下标（dispatchId 中间段，保证同批内唯一）。 */
    officeTaskIndex?: number;
    /** 根会话 id（有血缘证据时上溯到真根；空串 = observer 侧不记录，绝不虚构）。 */
    officeRootSessionId?: string;
    /** 真实解析到的团队 id（未配置团队时 undefined）。 */
    officeTeamId?: string | undefined;
    /** 批2：真实派发成功后的子代理绑定回传（给控制表补 jobId→childSessionId）。 */
    onAttemptBound?: (binding: BackgroundAttemptBinding) => void;
    /** 整合接线 a：控制表 taskId（后台提交时由 submitBackgroundBatch 注入）。路由回执据此按
     *  taskId + attempt 入台账，与 pending 回执（selected）在同一任务下单调升级、拒收陈旧 attempt。 */
    backgroundTaskId?: string;
  }

  /**
   * 单个后台 job 的运行体：**整项墙钟截止 + 独立取消竞速**覆盖
   * 「准备（buildAgentOptions）→ 启动（startSubagentRun）→ 结果 → strict 契约重写」全过程。
   *
   * 三条硬约束（对应 review 的 P1 边界缺陷）：
   *   1. 截止定时器在 run() **第一刻**建立，而不是等 startSubagentRun 回来才建 ——
   *      挂死在「路由 / 启动」阶段的 job 同样会超时，不会无限挂起；
   *   2. cancel（job_kill / owner 释放）与父轮 abort **不等**子代理服从 signal：中断通道一经触发即抛，
   *      done 立即结算 killed，句柄在 finally 里同步发起 dispose，绝不无限等待清理；
   *   3. 迟到 receipt（中断先到、start 后到）拿到即 dispose，绝不留无人持有的孤儿子代理。
   *
   * strict 契约语义与前台一致：首次违约时在**同一个 job 内**重写一次（同一 route / toolFilter /
   * preset / 预算 / 超时 / 取消），首次合规绝不重试，重写仍违约 / 取消 / 超时按既有合同结算。
   */
  async function runBackgroundTask(
    input: BackgroundTaskInput,
  ): Promise<{ status: "completed"; result: string } | { status: "failed"; error: string }> {
    const jobStartedAt = Date.now();
    const ac = new AbortController();
    const detachers: Array<() => void> = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    let activeRun: any;
    let interruptReason: "cancelled" | "timeout" | undefined;
    let resolveInterrupt: ((reason: "cancelled" | "timeout") => void) | null = null;
    // 中断通道用 **resolve** 而不是 reject：只结算一次、永远有人持有，天然不会产生无主拒绝
    const interrupt = new Promise<"cancelled" | "timeout">((resolve) => { resolveInterrupt = resolve; });
    const fireInterrupt = (reason: "cancelled" | "timeout"): void => {
      if (interruptReason !== undefined) return;
      interruptReason = reason;
      if (!ac.signal.aborted) { try { ac.abort(); } catch { /* 已中止 */ } }
      try { resolveInterrupt?.(reason); } catch { /* 观测失败不影响中断 */ }
    };
    /** 命中中断就按合同抛对应错误：超时 → failed，取消 → killed */
    const throwIfInterrupted = (): void => {
      if (interruptReason === "timeout") {
        throw interruptError("timeout", "超时：实际耗时 " + (Date.now() - jobStartedAt)
          + "ms（预算 " + input.wallClockBudgetMs + "ms）");
      }
      if (interruptReason === "cancelled") {
        throw interruptError("cancelled", "delegate_batch 已取消（job_kill / owner 释放）");
      }
    };
    /**
     * work 与「本项截止 / 取消」竞速：准备、启动、结果、契约重写、预算落盘全部经此。
     *
     * **归因优先于工作分支**：底层 abort 可能让 work **同步** reject（AbortError），此时 race 会输给
     * 工作分支而不是 interrupt 分支。若不先看已记录的中断原因，timeout 会被一条普通 AbortError
     * 覆盖成 failed（detail 里没有「超时」），取消也可能丢掉 killed 归因。因此两条路径都先
     * `throwIfInterrupted()`：只要本 job 已记录中断，一律按 batchInterrupt 抛。
     */
    const raceInterrupt = async <T>(work: Promise<T>): Promise<T> => {
      let settledOutcome: { kind: "value"; value: T } | { kind: "interrupt"; reason: "cancelled" | "timeout" };
      try {
        settledOutcome = await Promise.race([
          work.then((value) => ({ kind: "value" as const, value })),
          interrupt.then((reason) => ({ kind: "interrupt" as const, reason })),
        ]);
      } catch (workError) {
        // 拒绝路径：中断已记录 → 抛 batchInterrupt（timeout/killed），绝不让 AbortError 冒充归因
        throwIfInterrupted();
        throw workError;
      }
      if (settledOutcome.kind === "interrupt" || interruptReason !== undefined) {
        throwIfInterrupted();
        // 仅为让 TS 的类型收窄可证明（throwIfInterrupted 必抛）
        throw interruptError("cancelled", "delegate_batch 已取消（job_kill / owner 释放）");
      }
      return settledOutcome.value;
    };
    // ── P6（办公室）后台观测：与前台 batch **同一套** dispatchId / attempt 语义 ──────────────
    // 后台 job 的每次真实派发（含 strict 契约重写）各算一次 attempt，共享本 job 的批次前缀，
    // 用「前缀 + 任务下标 + attempt」生成唯一 dispatchId；每个 attempt 有幂等 finish，
    // 保证 start / bind / 终态（completed / failed / timeout / aborted）恰好各产生一次，
    // 迟到结算被 finished 标志挡住 —— 绝不覆盖首次终态，也绝不影响派发与取消语义。
    const officeObserver = input.observer;
    const officeAttempts = { no: 0 };
    // 整合接线 a：最近一次真实派发的 attempt / dispatchId。二者是 spawnAttempt 的局部变量，
    // 成功 / 失败出口在 spawnAttempt 之外，经这个可变对象带出 → 路由回执按
    // 控制表 taskId + attempt + dispatchId 入台账（重写会推进 attempt，旧回执迟到即 STALE_ATTEMPT）。
    const lastDispatch: { attemptNo?: number; dispatchId?: string } = {};
    /** 后台单项回执的关联键：taskId 取控制表（input.backgroundTaskId），attempt/dispatchId 取最近一次派发。 */
    const bgReceiptAssociation = (): { taskId?: string; dispatchId?: string; attempt?: number } => ({
      ...(input.backgroundTaskId === undefined ? {} : { taskId: input.backgroundTaskId }),
      ...(lastDispatch.dispatchId === undefined ? {} : { dispatchId: lastDispatch.dispatchId }),
      ...(lastDispatch.attemptNo === undefined ? {} : { attempt: lastDispatch.attemptNo }),
    });
    /** 本 attempt 的终态口（幂等）：观测失败一律吞掉，绝不让办公室拖垮后台 job */
    type OfficeFinish = (o: "completed" | "failed" | "timeout" | "aborted", reason?: string) => void;
    let officeFinishCurrent: OfficeFinish = () => { /* 尚未派发，无事可做 */ };
    /**
     * 把「本 job 的终态」映射到当前 attempt：取消 / 超时 / 句柄 reject 都要有办公室终态，
     * 否则记录会永久停在 starting / running（等于编造「一直在跑」的假状态）。
     */
    const finishOffice = (o: "completed" | "failed" | "timeout" | "aborted", reason?: string): void => {
      try { officeFinishCurrent(o, reason); } catch { /* 观测失败不影响派发 */ }
    };
    /** 一次真实派发：准备 → 启动 → 结果，全程与该 job 的截止 / 取消竞速 */
    const spawnAttempt = async (text: string): Promise<any> => {
      officeAttempts.no += 1;
      const attemptNo = officeAttempts.no;
      const dispatchId = (input.officeDispatchPrefix ?? "batch")
        + "-" + (input.officeTaskIndex ?? 0) + "-" + attemptNo;
      lastDispatch.attemptNo = attemptNo;
      lastDispatch.dispatchId = dispatchId;
      const attemptStartedAt = Date.now();
      let childId = "";
      let finished = false;
      /** 本次派发实际交给 startSubagentRun 的模型身份（只读元数据；解析出来再补一次 start 记录）。 */
      let officeAttemptModel: import("./run-model.ts").OfficeRunModel | undefined;
      const finish: OfficeFinish = (outcome, reason) => {
        if (finished) return;
        // fireInterrupt 先记录归因再 abort；result 可能在 abort 时同步拒绝，
        // 终态必须优先服从该归因，避免超时被先到的 AbortError 记成取消。
        if (interruptReason === "timeout") {
          outcome = "timeout";
          reason = "超时";
        } else if (interruptReason === "cancelled") {
          outcome = "aborted";
          reason = "已取消（job_kill / owner 释放）";
        }
        finished = true;
        try {
          officeObserver?.onAttempt?.({
            skill: input.skillName,
            attempt: attemptNo,
            childSessionId: childId,
            startedAt: attemptStartedAt,
            endedAt: Date.now(),
            outcome,
            ...(reason === undefined ? {} : { stopReason: reason }),
            dispatchId,
            ...(input.officeRootSessionId === undefined ? {} : { rootSessionId: input.officeRootSessionId }),
            ...(input.officeTeamId === undefined ? {} : { teamId: input.officeTeamId }),
            ...(officeAttemptModel === undefined ? {} : { model: officeAttemptModel }),
          });
        } catch { /* 观测失败绝不影响派发 */ }
      };
      officeFinishCurrent = finish;
      // 路由解析先做：模型身份要随「起点记录」一起上报（只读元数据，绝不编造）。
      // 该步被中断 / 抛错时尚未真正派发，故不产生 start 记录 —— 与前台「spawn 前才记 starting」一致。
      const agentOptions = await raceInterrupt(buildAgentOptions(
        input.route, ctx, input.skillName, (note) => upsertDegradeNote(input.taskNotes, note), input.parent,
      ));
      officeAttemptModel = resolveActivationModel(agentOptions, input.route);
      try {
        officeObserver?.onAttemptStart?.({
          skill: input.skillName,
          attempt: attemptNo,
          rootSessionId: input.officeRootSessionId ?? "",
          parentSessionId: input.officeRootSessionId ?? "",
          task: input.skillName,
          startedAt: attemptStartedAt,
          dispatchId,
          ...(input.officeTeamId === undefined ? {} : { teamId: input.officeTeamId }),
          model: officeAttemptModel,
        });
      } catch { /* 观测失败绝不影响派发 */ }
      const startPromise = startSubagentRun(ctx, DEFAULT_SPAWN_TRANSPORT, {
        label: "delegate_batch:" + input.taskId + ":" + input.skillTag,
        prompt: [{ type: "text", text }],
        parent: input.parent,
        persona: DELEGATE_PERSONA,
        ...(input.toolFilter !== undefined ? { toolFilter: input.toolFilter } : {}),
        ...(input.agentPreset !== undefined ? { agentPreset: input.agentPreset } : {}),
        ...(input.parentComposition === undefined ? {} : { parentComposition: input.parentComposition }),
        ...(input.taskTier === undefined ? {} : { taskTier: input.taskTier }),
        ...(agentOptions ? { agentOptions } : {}),
        // T3：父组合判定随 spec 下发（batch 后台路径与单发共用同一分流）
        parentComposition: input.parentComposition,
        // T3：只读任务（ro / ro-net）任何父组合下都不得隐式继承
        taskTier: input.taskTier,
        signal: ac.signal,
        degradeNotes: input.taskNotes,
      });
      // 迟到 receipt：中断先到、启动后到 → 拿到即清理（否则这个子代理既没人持句柄、也没人读结果）。
      // **顺序是硬约束**：先给 late.result 挂拒绝消费，再 dispose —— dispose 会同步触发 result 的
      // AbortError 拒绝，此时启动竞速早已结束，没有第二个消费者，晚挂就是 unhandledRejection。
      startPromise.then(
        (late) => {
          if (interruptReason !== undefined) {
            // 中断先到、receipt 后到：拿到即消费再释放（顺序是硬约束，见上）
            consumeRunResult(late);
            disposeRunHandle(late);
            return;
          }
          // **receipt 交接窄窗**：本回调排在 raceInterrupt 的续体之前执行。旧实现此处直接 return，
          // 若中断恰在这两个微任务之间到达（cancel / deadline 已排队），续体的 throwIfInterrupted()
          // 会抛错并跳过 activeRun=started，finally 没有句柄可 dispose —— 底层若不服从 abort，
          // 子代理就永久无人释放；若底层在 abort 上同步 reject result，还会留下无主拒绝。
          // 因此**先登记再离开回调**：此后该句柄必定由 finally 收口（dispose 幂等，只登记同一次
          // attempt 的句柄；已有别的 attempt 句柄在场时绝不覆盖，避免 stale run 抢占后续 attempt）。
          consumeRunResult(late);
          if (activeRun === undefined || activeRun === late) activeRun = late;
          else disposeRunHandle(late);
        },
        () => { /* 拒绝由下面的竞速消费 */ },
      );
      const started = await raceInterrupt(startPromise);
      activeRun = started;
      childId = typeof started?.id === "string" ? started.id : "";
      try {
        officeObserver?.onAttemptBind?.({
          skill: input.skillName, attempt: attemptNo, childSessionId: childId, dispatchId,
        });
      } catch { /* 观测失败绝不影响派发 */ }
      // 批2：把真实绑定写回后台任务控制表（attempt / dispatchId / childSessionId / runId）。
      try {
        input.onAttemptBound?.({
          attempt: attemptNo,
          dispatchId,
          ...(childId.length > 0 ? { childSessionId: childId, runId: childId } : {}),
        });
      } catch { /* 绑定失败绝不影响派发 */ }
      // 防 unhandledRejection：result 的拒绝由下面的竞速消费，这里只是兜底旁路
      void started.result?.catch?.(() => { /* 消费于 raceInterrupt */ });
      // 结果 settle 的那一刻就补齐终态：超时 / 取消抢先时由 finally 的 finishOffice 收口，
      // 二者都经 finished 幂等 —— 只会有一次终态，迟到分支绝不覆盖。
      void Promise.resolve(started.result).then(
        (value: any) => {
          const sr = value?.stopReason;
          finish(
            sr === "completed" ? "completed"
              : sr === "aborted" ? "aborted"
                : sr === "timeout" ? "timeout"
                  : "failed",
            typeof sr === "string" ? sr : undefined,
          );
        },
        (error: any) => finish(
          ac.signal.aborted ? "aborted" : "failed",
          String((error as any)?.message ?? error),
        ),
      );
      return await raceInterrupt(started.result);
    };
    try {
      // ① 墙钟截止：run() 第一刻建立（不等 start 回来），预算覆盖 准备 + 启动 + 结果 + 重写
      timer = setTimeout(() => fireInterrupt("timeout"), Math.max(0, input.wallClockBudgetMs));
      // ② 取消（job_kill / owner 释放）与父轮 abort 走同一通道：及时中断，不依赖子代理遵守 signal
      if (input.cancelAc.signal.aborted) fireInterrupt("cancelled");
      else {
        const onCancel = (): void => fireInterrupt("cancelled");
        input.cancelAc.signal.addEventListener("abort", onCancel, { once: true });
        detachers.push(() => {
          try { input.cancelAc.signal.removeEventListener("abort", onCancel); } catch { /* 已释放 */ }
        });
      }
      const outcome = await spawnAttempt(input.buildPrompt());
      if (outcome?.stopReason === "completed") {
        let rawText = contentText(outcome.output);
        const schema = input.outputContract.schema;
        const contractLevel = input.outputContract.level;
        let check: { ok: boolean; errors?: string[] } = contractLevel !== "off" && schema !== undefined
          ? validateContractText(rawText, schema)
          : { ok: true };
        // strict：与前台同一条「一次重写」合同 —— 首次合规绝不重试；重写在**同一个 job 内**完成
        //（同一 route / toolFilter / preset / 预算 / 超时 / 取消），job 接口与管理面不变。
        if (!check.ok && contractLevel === "strict" && schema !== undefined
          && rawText.length < CONTRACT_REWRITE_MAX_CHARS && interruptReason === undefined) {
          const firstErrors = check.errors ?? ["契约未满足"];
          ctx.logger?.warn?.("[cohub contract] " + input.taskId + " 首次输出未满足契约（strict，job 内重写一次）："
            + firstErrors.join("；"));
          try {
            disposeRunHandle(activeRun);
            activeRun = undefined;
            const retried = await spawnAttempt(input.buildPrompt(
              "\n\n[契约重写] 上次输出未满足以下约束：" + firstErrors.join("；")
              + "。请重新输出一个完整合法的 JSON 对象（不要解释）。",
            ));
            if (retried?.stopReason === "completed") {
              const again = contentText(retried.output);
              const recheck = validateContractText(again, schema);
              if (recheck.ok) {
                rawText = again;
                check = { ok: true };
              } else {
                check = recheck;
              }
            }
          } catch (retryError) {
            // 重写失败（含取消 / 超时）：首版输出对调用方仍有价值 → 保留首版并标记违约；
            // 只有「取消 / 超时」才按中断结算（绝不因重写坏了把整项降级成 failed）。
            throwIfInterrupted();
            ctx.logger?.warn?.("[cohub contract] " + input.taskId + " 契约重写未完成（按违约标记收口）："
              + describeJobStartError(retryError));
          }
        }
        let contractMark = "";
        if (!check.ok) {
          contractMark = "\n\n" + formatContractViolation(check.errors ?? []);
          ctx.logger?.warn?.("[cohub contract] " + input.taskId + " 输出未满足契约（" + contractLevel
            + (contractLevel === "strict" ? "，已重写一次仍违约" : "") + "）："
            + (check.errors ?? []).join("；"));
        }
        // 重写 / 预算期间被取消或超时：绝不把已完成的首版当作 completed 结算
        throwIfInterrupted();
        // **预算落盘也必须竞速**：超预算时 budgetSubagentResult 会经 spillStore.saveText 落盘，
        // 这个 I/O 可能长时间挂起（远端 / 大文件 / 磁盘慢）。裸 await 会让 kill / 父轮 abort / deadline
        // 在落盘阶段完全不结算，甚至 deadline 已过仍以 completed 收尾。异步 saveText 自身不可取消，
        // 但迟到结算只会被丢弃（下面的旁路 + 竞速各挂一次消费），绝不改写已结算终态。
        const budgetPromise = budgetSubagentResult(ctx, input.exec, rawText, {
          maxChars: Math.min(input.budget.batchTaskMaxChars, resolveSkillResultMaxChars(input.budget, input.skillName)),
          scope: "batch:task",
          label: input.taskId + ":" + input.skillTag,
          enabled: input.budget.enabled,
          toolName: "delegate_batch",
        });
        void budgetPromise.then(undefined, () => { /* 迟到拒绝已无主，在此消费 */ });
        const resultText = await raceInterrupt(budgetPromise);
        // 竞速胜出后中断可能刚好到：返回 completed 前再确认一次
        throwIfInterrupted();
        // 路由回执（后台单项成功）：childId 取**最后一次真实派发**的 run（strict 重写会把 activeRun
        // 换成重写 attempt）→ 归到实际产出正文的那个子会话上。
        // 拼在 resultText 之后、契约标记之前：同一位置纪律，绝不被 job 的 outputLimit 从头部吃掉。
        const receiptChildId = typeof activeRun?.id === "string" && activeRun.id.length > 0 ? activeRun.id : undefined;
        // 路由证据：主通道是派发前安装的 session/event 观察器（rc.5 在 resolve(result) 前就已
        // dispose 子会话，回读必空）；兜底才是尚存活句柄的同步读 —— 两者都零 IO。
        const completionReceipt = buildRouteReceipt({
          childId: receiptChildId,
          selected: proposalFromRoute(input.route),
          capture: captureRouteEpoch(ctx, input.parent, receiptChildId, activeRun?.routeObserver),
          // 整合接线 a：后台单项成功回执带控制表 taskId + 最近一次派发的 attempt/dispatchId。
          ...bgReceiptAssociation(),
        });
        recordRouteReceipt(config.routeReceipts, completionReceipt);
        // 严格正文契约（lite / strict 且登记了 schema）激活时正文必须保持可解析：
        // 回执不追加进正文，改走结构化日志（保留正文 ≠ 漏报）。
        let receiptText = "";
        if (completionReceipt !== undefined) {
          if (input.outputContract.level !== "off" && schema !== undefined) {
            ctx.logger?.info?.("[cohub route] " + input.taskId + " " + renderRouteReceiptLine(completionReceipt));
          } else {
            receiptText = formatRouteReceipt(completionReceipt);
          }
        }
        return { status: "completed", result: resultText + receiptText + contractMark };
      }
      // 非 completed：与前台同口径兜底真实错误（宿主归一成 stopReason="error" 时只有残值可取）。
      // job 的 detail 最终由 job_output / job_list 渲染给调用方 → 直接放**原文**（delegate-failure.ts），
      // 不拼 `stopReason: …; diagnostic: …` 模板、不截断、不改写（失败状态由 status="failed" 表达）。
      const childSessionId = typeof activeRun?.id === "string" && activeRun.id.length > 0 ? activeRun.id : undefined;
      const failure = await resolveFailureRawText({
        output: outcome?.output,
        diagnostic: outcome?.diagnostic,
        error: outcome,
        childSessionId,
        reader: resolveSessionReader(ctx, input.exec?.agent),
        signal: input.exec?.signal,
        sanitize: maskSecrets,
      });
      // 路由回执（后台单项失败）：失败同样要能看出「预选 vs 实际」，按子会话 id 归属；
      // 派发前的 session/event 快照优先（rc.5 上 result 结算时子会话已释放），读不到就如实标 unconfirmed。
      const failureReceipt = buildRouteReceipt({
        childId: childSessionId,
        selected: proposalFromRoute(input.route),
        capture: captureRouteEpoch(ctx, input.parent, childSessionId, activeRun?.routeObserver),
        // 整合接线 a：后台单项失败回执同样按控制表 taskId + attempt + dispatchId 入台账。
        ...bgReceiptAssociation(),
      });
      recordRouteReceipt(config.routeReceipts, failureReceipt);
      return { status: "failed", error: failure.text + formatRouteReceipt(failureReceipt) };
    } catch (error) {
      // 中断（cancel / deadline）归因已由 batchInterrupt 明确给出 —— 原样抛，绝不被会话里的旧 partial 替换。
      if ((error as any)?.batchInterrupt !== undefined) throw error;
      // run.result **真的 reject**（宿主抛错）：此时 activeRun 仍存活（finally 在其后才 dispose），
      // 先按失败原文同一套优先级取子会话末尾公开原文，再释放句柄并抛。
      // 旧实现只把 error.message 交给 job 结算，宿主一句概括（如 `… stopped with reason "error" …`）
      // 会盖掉子会话末尾真正的终止原因（如 `Concurrency limit exceeded …`）。
      const childSessionId = typeof activeRun?.id === "string" && activeRun.id.length > 0 ? activeRun.id : undefined;
      const failure = await resolveFailureRawText({
        error,
        childSessionId,
        reader: resolveSessionReader(ctx, input.exec?.agent),
        signal: input.exec?.signal,
        sanitize: maskSecrets,
      });
      const hostMessage = error instanceof Error ? error.message : String(error);
      // 原文就是宿主这句本身时保留原错误对象（栈与既有语义逐字不变）
      if (failure.text === hostMessage) throw error;
      // 路由回执：宿主 reject 路径与「子会话失败原文」同一归属（activeRun 的 childId）；
      // 派发前快照优先，兜底才是此刻可能仍存活的活会话 —— 零 IO、不读盘。
      const hostFailureReceipt = buildRouteReceipt({
        childId: childSessionId,
        selected: proposalFromRoute(input.route),
        capture: captureRouteEpoch(ctx, input.parent, childSessionId, activeRun?.routeObserver),
        // 整合接线 a：宿主 reject 路径同样带控制表 taskId + attempt + dispatchId。
        ...bgReceiptAssociation(),
      });
      recordRouteReceipt(config.routeReceipts, hostFailureReceipt);
      const wrapped: any = new Error(failure.text + formatRouteReceipt(hostFailureReceipt));
      // 只加诊断 metadata，绝不设 batchInterrupt（本路径恒为 failed，不能伪装 killed/timeout）
      wrapped.cause = {
        stopReason: "error",
        hostError: hostMessage,
        failureSource: failure.source,
        ...(childSessionId === undefined ? {} : { childSessionId }),
        ...(failure.readFailed === undefined ? {} : { readFailed: failure.readFailed }),
        ...(hostFailureReceipt === undefined ? {} : { routeReceipt: hostFailureReceipt }),
      };
      throw wrapped;
    } finally {
      // 办公室终态收口：取消 / 超时 / 抛错都必须有终态 —— 否则记录会永久停在 starting /
      // running，等于向办公室编造「一直在跑」的假状态。finish 幂等：completed 路径已上报过，
      // 此处绝不覆盖首次终态。
      finishOffice(
        interruptReason === "timeout" ? "timeout"
          : interruptReason === "cancelled" ? "aborted"
            : "failed",
        interruptReason === "timeout" ? "超时"
          : interruptReason === "cancelled" ? "已取消（job_kill / owner 释放）"
            : undefined,
      );
      // timer / 监听器 / 子代理句柄一律在这里收口：不留 timer、不留 abort 监听、不留句柄
      if (timer !== null) { clearTimeout(timer); timer = null; }
      for (const off of detachers) { try { off(); } catch { /* 已释放 */ } }
      if (!ac.signal.aborted) { try { ac.abort(); } catch { /* 已中止 */ } }
      disposeRunHandle(activeRun);
      activeRun = undefined;
    }
  }

  /**
   * **后台批量**（`background: true`）：每个合法 task 各注册 1 个独立后台 job，立即返回汇总。
   *
   * 与前台路径的分工（刻意不共用执行体，避免动到已被大量测试锁定的前台时序）：
   *   - 前台：本批并行 spawn + 串行收集，等待结果（旧行为，逐字节不变）；
   *   - 后台：预检 → `jobs.start()` 注册 → 提交即返回；每项的 spawn / 超时 / 契约校验 /
   *     结果预算都在**各自的 job.run() 内**执行，job 之间互不取消、互不阻塞。
   *
   * 硬约束（对应实施合同）：
 *   1. 后台判定统一走 `decideBackgroundMode`（批2）：显式 `true`/`false` 强制；缺省时才看
 *      `delegateBackground` 配置（enabled && defaultFor 命中本批**全部成员**才后台；缺省关闭 → 前台）。
   *   2. 无效 task（skill 非法 / 团队越界 / 粒度超限）**不启动 job**，只在自身条目返回 error。
   *   3. jobs 服务缺失、owner 无法解析、`jobs.start` 抛错（容量满 / 无 controller 服务该 owner）
   *      → **该项明确失败**，绝不悄悄回退前台（否则调用方会以为「已后台」而白等 jobId）。
   *   4. 已提交成功的 job 不受其它项失败影响：不整批 cancel、不重启。
   *   5. 本轮正常结束后台任务继续跑（只 detach 监听器，不 abort）；父轮 exec.signal 中止
   *      （用户停止 / 会话释放）沿用 delegate 既有契约：硬杀对应后台 job。
   *   6. 返回值/事件里 `submitted` ≠ 完成：文本明确写「已提交、尚未完成」并给出取结果方式。
   */
  async function submitBackgroundBatch(input: {
    tasks: DelegateBatchTask[];
    normalized: NormalizedBatchTask[];
    batchEvents: BatchEvent[][];
    parent: any;
    exec: any;
    batchStartedAt: number;
    contractText: string;
    skillSnapshot: SkillSnapshot;
    /** 本批已解析的实时角色表（customRoles / roleOverrides）：与 skillSnapshot 同一次读取 */
    roleTables: ReturnType<typeof resolveRoleTables>;
    teamFilter: TeamFilterConfig;
    presetId: string;
    teamScope: ReturnType<typeof resolveTeamFilter>;
    wallClockBudgetMs: number;
    budget: ReturnType<typeof resolveResultBudget>;
    toolFilterEnabled: boolean;
    presetEnabled: boolean;
    /** T3：父组合判定（整批一次，见 delegate_batch 执行体的 classifyParentComposition） */
    parentComposition: ParentComposition;
    /**
     * P6（办公室）观测者：后台批量里的每个 attempt 也要出现在办公室里（与前台同一套
     * dispatchId / start / bind / 终态语义），绝不因为走了后台就变成"办公室里看不到的真实任务"。
     * 缺省 = 完全零行为变化。
     */
    observer?: import("./delegate.ts").DelegateObserver;
    /** 办公室批次标识前缀（由调用方生成，保证同批内 dispatchId 唯一且不依赖用户 task.id）。 */
    officeDispatchPrefix?: string;
    /** 根会话 id（与前台同一条血缘判定；空串 = observer 侧不记录）。 */
    officeRootSessionId?: string;
    /** 真实解析到的团队 id。 */
    officeTeamId?: string | undefined;
  }): Promise<string> {
    const {
      tasks, normalized, batchEvents, parent, exec, batchStartedAt, contractText,
      skillSnapshot, roleTables, teamFilter, presetId, teamScope, wallClockBudgetMs,
      budget, toolFilterEnabled, presetEnabled, parentComposition,
      observer, officeDispatchPrefix, officeRootSessionId, officeTeamId,
    } = input;
    // 批2：整批控制表分组 id（与办公室 dispatchId 前缀同源；缺省生成唯一批次号）。
    const bgBatchId = officeDispatchPrefix !== undefined && officeDispatchPrefix.length > 0
      ? officeDispatchPrefix
      : "batch-" + batchStartedAt.toString(36) + "-" + Math.random().toString(36).slice(2, 8);

    const results: DelegateBatchResult[] = [];
    const resultEvents: BatchEvent[][] = [];
    const perTaskNotes: Array<{ taskId: string; notes: DegradeNote[] }> = [];
    const degradeField = (notes: DegradeNote[]): { degrade?: string } => {
      const text = formatDegradeNotes(notes).trim();
      return text.length > 0 ? { degrade: text } : {};
    };

    /**
     * 单 task 的同步预检 + 解析（步骤 ④：路由 / 契约 / 提示词 / 工具表 / preset）。
     *
     * **必须整项 catch**：`getRoutes()`、`resolveSkillAndRoute`、`buildDelegatePrompt`
     * 都可能抛错（自定义路由源、坏 provider 表、自定义角色 brief 异常…）。这些调用原先在
     * 循环体的 try 之外，第二项抛错会**拒绝整次调用**，前面已提交成功的 jobId 全部丢失
     * （job 仍在跑，调用方却拿不到 id → 既取不到结果也杀不掉）。现在失败只让**本项**落 error，
     * 其它项照常提交、已提交的 jobId 完整保留。
     */
    function prepareOne(seed: NormalizedBatchTask, taskNotes: DegradeNote[]):
      | {
        ok: true; prepared: {
          skill: CoHubSkill;
          skillTag: string;
          route: SkillRouteConfig | undefined;
          outputContract: ReturnType<typeof resolveRouteOutputContract>;
          buildPrompt: (rewriteNote?: string) => string;
          toolFilter: any;
          agentPreset: any;
          /** T3：本项真实档位（ro / ro-net = 只读任务，任何父组合都不得隐式继承） */
          taskTier: Tier | null;
        };
      }
      | { ok: false; error: string } {
      const { task, taskId, requestedSkill, skillFallback } = seed;
      try {
        const { skill, role: skillRole, route, note: skillNote } =
          resolveSkillAndRoute(requestedSkill, getRoutes, ctx, ctx.logger, skillSnapshot);
        if (skillNote !== undefined) {
          taskNotes.push({
            id: "skill",
            what: "skill 名未命中",
            effect: "子代理已按兜底角色 " + skill.name + " 执行",
            reason: skillNote,
          });
        }
        const skillTag = formatSkillLabel(skill, skillFallback);
        // 一次解析有效角色判定（档位 + 显式工具集）：preset / 工具裁剪 / 只读闸门 / 提示层
        // 全部读同一份 —— tools-only 角色此前 tier=null，关闭开关后会被当成可写任务继承父写权。
        const rolePolicy = policyFromRole(skillRole);
        const outputContract = resolveRouteOutputContract(skill.name, route);
        const contractActive = outputContract.level !== "off" && outputContract.schema !== undefined;
        const outputContractText = contractActive && outputContract.schema !== undefined
          ? buildOutputContractBlock(outputContract.schema)
          : "";
        // 契约段插在任务正文之后（理由见 buildOutputContractBlock 注释）；
        // rewriteNote 仅在 strict 重写时传入，正常路径为 undefined → 拼接结果不变。
        const buildPrompt = (rewriteNote?: string): string => buildDelegatePrompt({
          skill,
          // Graphify 短提示按**实际最终档位**定权限（同一份有效判定，含 tools-only 派生档）；
          // 缺失时省略该键 → 回退内置档位，与接线前一致。
          ...(rolePolicy === undefined ? {} : { tier: rolePolicy.tier }),
          ...(skillRole !== undefined && !skillRole.builtin && skillRole.skill.brief.length > 0
            ? { customPrompt: skillRole.skill.brief }
            : {}),
          contractText,
          userPrompt: task.prompt,
          ...(rewriteNote === undefined ? {} : { retryNote: rewriteNote }),
          outputContractText,
        });
        const toolFilter = resolveSkillToolFilter(skill.name, toolFilterEnabled, ctx.logger, roleTables.customRoles, roleTables.roleOverrides, rolePolicy);
        const agentPreset = resolveSkillAgentPreset(skill.name, presetEnabled, roleTables.customRoles, ctx.logger, roleTables.roleOverrides, rolePolicy);
        // T3：本项真实档位（**同一份**有效判定）；只读任务即使是执行型父也不继承。
        const taskTier = rolePolicy?.tier ?? null;
        const readOnlyTarget = isReadOnlyTier(taskTier) || isReadOnlyTierPresetId(String(agentPreset ?? ""));
        // T3：拿不到独立子预设时，只有可证明的执行型父才允许隐式继承父组合。
        // 纯调度父 / 只读父 / 取不到身份的父：本项直接落 error，**不注册后台 job、不创建子代理**
        // （否则会派出没有 read/write/edit/shell 的空壳，用户等一个跑不完的 job）。
        if (agentPreset === undefined && readOnlyTarget) {
          const blocked = describeReadOnlyTaskBlocked({ label: "delegate_batch:" + taskId + ":" + skillTag, taskTier });
          ctx.logger?.warn?.("[cohub preset] " + blocked);
          return { ok: false, error: blocked };
        }
        if (agentPreset === undefined && !allowsPresetInheritance(parentComposition)) {
          const blocked = describePresetInheritanceBlocked(parentComposition, "delegate_batch:" + taskId + ":" + skillTag);
          ctx.logger?.warn?.("[cohub preset] " + blocked);
          return { ok: false, error: blocked };
        }
        return {
          ok: true,
          prepared: { skill, skillTag, route, outputContract, buildPrompt, toolFilter, agentPreset, taskTier },
        };
      } catch (error) {
        return {
          ok: false,
          error: "本项预处理失败（路由 / 契约 / 提示词解析）：" + describeJobStartError(error),
        };
      }
    }

    // jobs 服务与 owner 每批解析一次：同一批同属一个 owner / 一个组合层，逐 task 重解析没有意义。
    // 解析顺序与 delegate 单发一致：优先 owner(agent).ctx（servesOwner 按 agent scope 判 controller），
    // 插件 ctx 仅兜底；owner 传参用 session id 字符串（0.2.x 契约，实例仅用于 0.1.x 兼容重试）。
    const jobOwner = resolveJobOwner(parent, ctx);
    const jobs = resolveJobsService(ctx, jobOwner);
    const jobOwnerId = resolveJobOwnerId(parent);

    for (let index = 0; index < normalized.length; index += 1) {
      const seed = normalized[index];
      if (seed === undefined) continue;
      const { task, taskId, requestedSkill } = seed;
      const submittedAt = Date.now();
      const taskEvents = batchEvents[index] ?? [];
      const taskNotes: DegradeNote[] = [];
      /** 该 task 是否已产出结果条目：全程只允许一条（预检异常与提交成功互斥，防重复记账） */
      let pushed = false;
      /** 结果里回显的 skill 标签；路由解析前先用请求值兜底（提交/预检失败分支也要有标签） */
      let skillTag = requestedSkill;

      /** 结果条目收口：**幂等**（每个 task 恰好一条），事件流与降级原因一并归位 */
      const pushResult = (entry: DelegateBatchResult): void => {
        if (pushed) return;
        pushed = true;
        resultEvents.push(taskEvents);
        results.push(entry);
        perTaskNotes.push({ taskId, notes: taskNotes });
      };

      /** 未提交项的收口：统一补事件 + error 条目（无效 task 与 job 启动失败同一条通道） */
      const fail = (
        message: string,
        phase: "skill-error" | "scope-error" | "job-error",
        tag: string,
      ): void => {
        pushBatchEvent(taskEvents, { taskId, phase, at: Date.now(), detail: message });
        pushResult(withTiming({
          id: taskId,
          skill: tag,
          status: "error",
          error: message,
        }, submittedAt, Date.now()));
      };

      // ① 白名单（与前台同一判据）：非空 skill 必须在运行时快照（内置 ∪ customRoles）内
      const skillCheck = assertKnownSkill(requestedSkill, skillSnapshot, teamFilter, presetId);
      if (!skillCheck.ok) {
        ctx.logger?.warn?.("[cohub delegate_batch] task \"" + taskId + "\" 的 skill 名 \""
          + requestedSkill + "\" 不在合法名单内，该任务不启动后台 job");
        fail(skillCheck.error, "skill-error", requestedSkill);
        continue;
      }
      // ② 团队限员（当前会话预设 → 团队 → members）
      if (teamScope.team !== null && !isRoleAllowed(requestedSkill, teamFilter, presetId)) {
        const rejection = describeRoleNotAllowed(requestedSkill, teamFilter, presetId);
        ctx.logger?.warn?.("[cohub team-filter] delegate_batch task \"" + taskId + "\"：" + rejection
          + "（预设 " + presetId + " → 团队 " + teamScope.team.id + "）");
        fail(rejection, "skill-error", requestedSkill);
        continue;
      }
      // ③ 粒度自检（scope 未传 = 不校验）
      const scopeCheck = validateTaskScope(task.scope);
      if (!scopeCheck.ok) {
        ctx.logger?.warn?.("[cohub delegate_batch] task \"" + taskId + "\" 的 scope 超出单包粒度上限");
        fail(scopeCheck.error, "scope-error", requestedSkill);
        continue;
      }

      // ④ 技能解析 / 路由 / 契约 / 工具表 / preset：与前台同一条解析链。
      //    **逐项完整 catch**（在 prepareOne 内）：任一项解析抛错只让本项落 error +
      //    job-error 事件，其余项照常提交，已提交 jobId 完整保留 —— 绝不整批吞掉。
      const preparation = prepareOne(seed, taskNotes);
      if (!preparation.ok) {
        ctx.logger?.warn?.("[cohub background-batch] task \"" + taskId + "\"：" + preparation.error);
        fail(preparation.error, "job-error", requestedSkill);
        continue;
      }
      const { skill, route, outputContract, buildPrompt, toolFilter, agentPreset, taskTier } = preparation.prepared;
      skillTag = preparation.prepared.skillTag;

      // ④.5 派发继承闸门（调用前可判定的硬拒绝）：必须在 jobs.start 之前 ——
      //     拒绝即「不注册 job、不写办公室 started」，绝不留下无人认领的 running 假状态。
      // 父组合复用本批已解析的 parentComposition（含 teams / customRoles / roleOverrides 快照）：
      // 不在此重分类——空快照会把自定义执行团队判成 unknown，从而误拒本可执行的派发。
      const bgGate = evaluateInheritanceGate({
        label: "delegate_batch:" + taskId + ":" + skillTag,
        ...(agentPreset === undefined ? {} : { agentPreset }),
        composition: parentComposition,
        taskTier,
      });
      if (!bgGate.ok) {
        ctx.logger?.warn?.("[cohub preset] " + bgGate.error.message);
        fail(bgGate.error.message, "job-error", skillTag);
        continue;
      }

      // ⑤ jobs 可用性：缺失 / owner 解析不到 → 该项明确失败（不回退前台）
      if (jobOwnerId === undefined) {
        const reason = "无法解析调用方 session id（background job owner 契约要求字符串），本任务未提交";
        ctx.logger?.warn?.("[cohub background-batch] task \"" + taskId + "\"：" + reason);
        fail(reason, "job-error", skillTag);
        continue;
      }
      if (jobs === undefined || typeof jobs.start !== "function") {
        const reason = "jobs 服务不可用（本组合未加载 dsh-jobs / dsh-tool-jobs），本任务未提交";
        ctx.logger?.warn?.("[cohub background-batch] task \"" + taskId + "\"：" + reason);
        fail(reason, "job-error", skillTag);
        continue;
      }

      // ⑥ 注册独立 job：cancel/abort 只作用于本 job（cancelAc），绝不整批共享
      const cancelAc = new AbortController();
      const parentSig: AbortSignal | undefined = exec?.signal;
      /** run() 闭包是否已被 jobs.start 真正执行（防「start 抛错后 0.1.x 实例重试」把同一任务启动两次） */
      let runBodyStarted = false;
      const onParentAbort = (): void => { try { cancelAc.abort(); } catch { /* 已中止 */ } };
      const detachParentAbort = (): void => {
        try { parentSig?.removeEventListener("abort", onParentAbort); } catch { /* ignore */ }
      };
      if (parentSig) {
        if (parentSig.aborted) onParentAbort();
        else parentSig.addEventListener("abort", onParentAbort, { once: true });
      }

      // 批2：提交前生成 taskId 并登记控制表。每项独立 entry / 互斥锁 / requestCancel：
      // 成员取消只 kill 本 jobId + abort 本项的 cancelAc（绝不触碰同批其它成员）。
      const bgTask = backgroundTasks.prepareTask({
        origin: "delegate_batch",
        ownerSessionId: jobOwnerId,
        parentSessionId: jobOwnerId,
        skill: skill.name,
        title: "delegate_batch:" + taskId + ":" + skill.name,
        itemId: taskId,
        batchId: bgBatchId,
        ...(typeof officeRootSessionId === "string" && officeRootSessionId.length > 0 ? { rootSessionId: officeRootSessionId } : {}),
        requestCancel: (info) => {
          // S1：把 jobs.kill 的返回值/异常原样交给控制表解释（见 delegate.ts 同款注释）。
          // 原生 jobs.kill(id, caller?) 带 owner 围栏：caller 必须是任务 owner（= actor），否则 JOB_FOREIGN_SESSION。
          // 只有「已请求取消」才 abort 本地运行体；kill 明确失败/已结束时不 abort，保证返回结果与最终终态一致。
          const killFn = (jobs as any)?.kill;
          if (typeof killFn !== "function") {
            try { cancelAc.abort(); } catch { /* 已中止 */ }
            return undefined;
          }
          let killed: unknown;
          try {
            killed = killFn.call(jobs, info.jobId, info.actorSessionId);
          } catch (error) {
            ctx.logger?.warn?.("[cohub background-batch] jobs.kill 失败（任务仍在运行，不 abort 本地运行体）：" + describeJobStartError(error));
            return {
              ok: false,
              message: describeJobStartError(error),
              ...(typeof (error as any)?.code === "string" ? { code: (error as any).code } : {}),
            };
          }
          if (isCancelRequested(killed)) {
            try { cancelAc.abort(); } catch { /* 已中止 */ }
          }
          return killed;
        },
      });

      let jobId: string | undefined;
      try {
        const startJob = (ownerValue: any) => jobs.start({
          kind: "delegate_batch",
          label: "delegate_batch:" + taskId + ":" + skillTag,
          owner: ownerValue,
          // outputLimitBytes 只在渲染期截断（保尾丢头）：给足余量，确保结果头部的契约段不被吃掉
          outputLimitBytes: Math.max(65_536, budget.batchTaskMaxChars * 4),
          run: () => {
            runBodyStarted = true;
            // 整项生命周期（截止 / 取消 / 启动 / 结果 / strict 重写）都在 runBackgroundTask 内闭环
            const body = runBackgroundTask({
              cancelAc, taskId, skillName: skill.name, skillTag, route,
              buildPrompt, outputContract, taskNotes,
              toolFilter, agentPreset, parentComposition, taskTier, wallClockBudgetMs, budget, parent, exec,
              // P6（办公室）：后台 job 的每次真实派发同样上报（同一套 dispatchId / attempt / 终态语义）
              ...(observer === undefined ? {} : { observer }),
              ...(officeDispatchPrefix === undefined ? {} : { officeDispatchPrefix }),
              officeTaskIndex: index,
              ...(officeRootSessionId === undefined ? {} : { officeRootSessionId }),
              ...(officeTeamId === undefined ? {} : { officeTeamId }),
              // 整合接线 a：控制表 taskId → 路由回执按 taskId+attempt 入台账（与 pending 回执同 key）。
              backgroundTaskId: bgTask.taskId,
              // 批2：真实子代理绑定回调 → 写回控制表（jobId→childSessionId 映射 / attempt / dispatchId / runId）。
              onAttemptBound: (binding: BackgroundAttemptBinding) => {
                try {
                  void backgroundTasks.bindAttempt(bgTask.taskId, binding).catch(() => { /* 绑定失败不影响派发 */ });
                } catch { /* 绑定失败不影响派发 */ }
              },
            });
            // 独立的吞掉旁路：job 生产方（jobs-local）会读 done，这里再挂一条防 unhandledRejection
            body.catch(() => { /* done 消费同一结果 */ });
            /** 拒绝分支识别到的超时归因（jobs 终态仍按 failed 结算，控制表记 timeout）。 */
            let bgTimeoutHint = false;
            const done = body.then(
              (outcome): any => {
                if (cancelAc.signal.aborted) {
                  return { status: "killed", detail: "delegate_batch 已取消（job_kill / owner 释放）" };
                }
                if (outcome?.status === "completed") {
                  // 字段名必须是 result：jobs-local settle() 只读 outcome.result，job_output 再从 read().result
                  // 渲染正文（写 output → job 完成但恒为 "(no new output)"）
                  return { status: "completed", result: String(outcome.result ?? "") };
                }
                return { status: "failed", detail: String(outcome?.error ?? "子代理未完成") };
              },
              (error: any): any => {
                const kind = (error as any)?.batchInterrupt;
                // 原文优先（子会话最后可见错误）：describeJobStartError 只作非 Error 兜底，
                // 不再把「原文压成首行 + 200 字」当作可见 detail 的唯一来源。
                const message = error instanceof Error && error.message.length > 0
                  ? error.message
                  : describeJobStartError(error);
                // 取消 → killed（立即结算，不依赖子代理服从 signal）；超时 → failed（含「超时」原因）
                if (kind === "cancelled") {
                  return { status: "killed", detail: "delegate_batch 已取消（job_kill / owner 释放）" };
                }
                if (kind === "timeout") {
                  bgTimeoutHint = true;
                  return { status: "failed", detail: message };
                }
                return cancelAc.signal.aborted
                  ? { status: "killed", detail: "delegate_batch 已取消（job_kill / owner 释放）：" + message }
                  : { status: "failed", detail: message };
              },
            ).then(async (settled: any) => {
              detachParentAbort();
              // 批2：终态结算（first-wins）。取消经控制表已先结算 cancelled，这里对 killed 的结算会被忽略；
              // 自然完成先结算则后续 cancel 得到 TERMINAL —— 取消与完成的竞态只结算一次。
              try {
                if (settled?.status === "completed") {
                  await backgroundTasks.settleTask(bgTask.taskId, { state: "completed", outcome: "completed", stopReason: "completed" });
                } else if (settled?.status === "killed") {
                  const parentAborted = parentSig?.aborted === true;
                  await backgroundTasks.settleTask(bgTask.taskId, parentAborted
                    ? { state: "aborted", outcome: "aborted", stopReason: "aborted", reason: "parent-aborted" }
                    : { state: "cancelled", stopReason: "killed", reason: "job-killed" });
                } else if (bgTimeoutHint) {
                  await backgroundTasks.settleTask(bgTask.taskId, {
                    state: "timeout", outcome: "timeout", stopReason: "timeout",
                    reason: typeof settled?.detail === "string" ? settled.detail : "wall-clock-timeout",
                  });
                } else {
                  const detail = typeof settled?.detail === "string" ? settled.detail : "子代理未完成";
                  await backgroundTasks.settleTask(bgTask.taskId, { state: "failed", outcome: "failed", stopReason: "failed", reason: detail });
                }
              } catch (error) {
                ctx.logger?.warn?.("[cohub background-batch] 控制表终态结算失败（已忽略）：" + describeJobStartError(error));
              }
              return settled;
            });
            return {
              cancel: () => { try { cancelAc.abort(); } catch { /* 已中止 */ } },
              done,
            };
          },
        });
        let started: unknown;
        try {
          started = startJob(jobOwnerId);
        } catch (error) {
          // 0.1.x 兼容：只认实例、传字符串会被拒 → 用实例再试一次（与 delegate 单发同策略）。
          // **但 run() 已执行过就绝不重试**：那会把同一个任务启动两次（重复子代理 + 无主孤儿）。
          const compatRejection = /is not the registered agent instance/i.test(String((error as any)?.message ?? error));
          if (!compatRejection || runBodyStarted) throw error;
          started = startJob(jobOwner);
        }
        if (typeof started === "string" && started.length > 0) jobId = started;
      } catch (error) {
        // 容量满（每 owner 并发 10）/ 无 job controller 服务该 owner / 其它 start 失败：
        // 该项明确失败并保留其它已提交 job —— 绝不回退前台，也绝不整批取消。
        // **孤儿清理**：jobs.start 可能已经执行过 run()（producer 启动后才抛），没有 jobId 就再也没人
        // 能取消它 —— 这里主动中止，让运行体按 killed 结算并 dispose 子代理句柄。
        try { cancelAc.abort(); } catch { /* 已中止 */ }
        detachParentAbort();
        // 批2：未提交（无 jobId）→ 丢弃控制表草稿，不发布 task-created / 不保留孤儿 entry。
        backgroundTasks.discardTask(bgTask.taskId, "start-failed");
        const reason = "后台 job 启动失败：" + describeJobStartError(error);
        ctx.logger?.warn?.("[cohub background-batch] task \"" + taskId + "\"：" + reason);
        pushBatchEvent(taskEvents, { taskId, phase: "job-error", at: Date.now(), detail: reason });
        pushResult(withTiming({
          id: taskId,
          skill: skillTag,
          status: "error",
          error: reason,
          ...degradeField(taskNotes),
        }, submittedAt, Date.now()));
        continue;
      }

      if (jobId === undefined) {
        // start() 未抛错但没返回 jobId：同样是未提交 → 中止可能已启动的运行体（不留孤儿）并摘监听器
        try { cancelAc.abort(); } catch { /* 已中止 */ }
        detachParentAbort();
        backgroundTasks.discardTask(bgTask.taskId, "missing-job-id");
        const reason = "jobs.start 未返回 jobId，本任务未提交";
        ctx.logger?.warn?.("[cohub background-batch] task \"" + taskId + "\"：" + reason);
        pushBatchEvent(taskEvents, { taskId, phase: "job-error", at: Date.now(), detail: reason });
        pushResult(withTiming({
          id: taskId,
          skill: skillTag,
          status: "error",
          error: reason,
          ...degradeField(taskNotes),
        }, submittedAt, Date.now()));
        continue;
      }

      // ⑦ 提交成功：只记「已提交」，不冒充完成
      ctx.logger?.info?.("[cohub background-batch] task \"" + taskId + "\" 已注册为后台 job：" + jobId
        + "（skill=" + skill.name + "）");
      // 批2：绑定 jobId → 控制表（task-created 等真实 dispatchId 绑定回调后发布；列表/取消已可用）。
      try {
        await backgroundTasks.bindJob(bgTask.taskId, jobId);
      } catch (error) {
        ctx.logger?.warn?.("[cohub background-batch] 控制表绑定 jobId 失败（已忽略）：" + describeJobStartError(error));
      }
      pushBatchEvent(taskEvents, {
        taskId, phase: "submitted", at: Date.now(), detail: "job " + jobId + " · " + skill.name,
      });
      // 路由回执（后台刚提交）：job 尚未派发 → phase=selected + jobId，明确标「待 job 运行时解析」。
      // 绝不在这里去读一个还不存在的子会话（也不拿预选值冒充实际值）。
      const pendingReceipt = buildRouteReceipt({
        selected: proposalFromRoute(route),
        pendingJobId: jobId,
        // 整合接线 a：pending 回执按控制表 taskId + 首个 attempt（1）入账（selected 阶段）。
        // job 运行时同一 attempt 的实际回执（dispatchId + childId）只允许严格升级到
        // unconfirmed/confirmed；重试进入 attempt≥2 后旧 attempt 的迟到回执被台账拒收为 STALE_ATTEMPT。
        taskId: bgTask.taskId,
        attempt: 1,
      });
      recordRouteReceipt(config.routeReceipts, pendingReceipt);
      pushResult(withTiming({
        id: taskId,
        skill: skillTag,
        status: "submitted",
        jobId,
        submittedAt: Date.now(),
        ...degradeField(taskNotes),
        ...(pendingReceipt === undefined ? {} : { routeReceipt: pendingReceipt }),
      }, submittedAt, Date.now()));
    }

    // ── 汇总返回（立即返回，不等任何 job） ──
    const submitted = results.filter(r => r.status === "submitted");
    const notSubmitted = results.filter(r => r.status !== "submitted");
    const statsLine = `并发 ${tasks.length} 个子代理 · 已提交 ${submitted.length}/${tasks.length} 个独立后台 job · `
      + `提交耗时 ${((Date.now() - batchStartedAt) / 1000).toFixed(1)}s\n\n`;

    let output = "--- delegate_batch 后台提交结果（本次调用不等待结果）---\n";
    output += `总计: ${results.length} 个任务 | 已提交: ${submitted.length} | 未提交: ${notSubmitted.length}\n\n`;

    if (submitted.length > 0) {
      output += "## 已提交（尚未完成，完成情况见各自 job）\n\n";
      for (const r of submitted) {
        // 路由回执同行归属该 task（未配路由 → 逐字节不变）
        output += `- [${firstLineClamped(r.id, BATCH_TASK_ID_ECHO_MAX)}] ${r.skill} · job ${r.jobId}`
          + (r.routeReceipt === undefined ? "" : " · " + renderRouteReceiptLine(r.routeReceipt)) + "\n";
      }
      output += formatBackgroundBatchNotice();
    }

    if (notSubmitted.length > 0) {
      output += "## 未提交（本项失败，未回退前台）\n\n";
      for (const r of notSubmitted) {
        output += `- [${firstLineClamped(r.id, BATCH_TASK_ID_ECHO_MAX)}] ${r.skill} · ${r.error ?? r.status}\n`;
      }
      output += "\n";
    }

    // 降级提示：逐任务渲染（与前台同一格式，带 taskId 回显）
    const allNotes: DegradeNote[] = [];
    for (const { taskId, notes } of perTaskNotes) {
      const echoTaskId = firstLineClamped(taskId, BATCH_TASK_ID_ECHO_MAX);
      for (const note of notes) {
        allNotes.push({ id: note.id, what: echoTaskId + " " + note.what, effect: note.effect, reason: note.reason });
      }
    }

    // 尾段有界（与前台同一档）：降级提示拼在 output 之后，这里给它独立的字符上限；
    // 未超限（正常路径）逐字不变，超限时保留头尾并附省略标记。
    const notesTrailer = formatDegradeNotes(allNotes);
    const finalText = statsLine + output
      + (budget.enabled ? clipDiagnosticTrailer(notesTrailer, budget.diagnosticTrailerMaxChars).text : notesTrailer);

    // 事件流：经可选回调外发（状态只到 submitted / job-error，绝不把提交当完成）
    const allEvents: BatchEvent[] = [];
    for (const evts of resultEvents) {
      for (const e of evts) allEvents.push(e);
    }
    if (allEvents.length > 0) {
      try {
        const envelope: DelegateBatchEnvelope = { text: finalText, results, events: allEvents };
        (exec as any)?.onBatchEvents?.(envelope);
      } catch { /* 观测失败不影响结果回传 */ }
    }

    return finalText;
  }

  return defineTool({
    name: "delegate_batch",
    description: "并发执行多个子代理任务：一次调用并行派发 N 个无依赖任务，返回各自结果。"
      + "直接传每项的 skill 和 prompt，无需先加载队员技能。单批默认 5（上限 20），不重试。"
      + "background:true 时改为「每项各自注册一个独立后台 job」并立即返回各自 jobId（默认等完成通知；缺正文再非阻塞读一次 job_output），不等结果；"
      + "background:false 强制前台等待结果；省略时由 delegateBackground 配置决定（缺省关闭，即前台；开启后须全部角色命中 defaultFor 才后台）。"
      + "降级差异（与单发 delegate 不同）：单发后台 start 失败且尚未开始运行时会丢弃草稿并回退前台同步执行；delegate_batch 某项后台提交失败不回退前台，只在该项返回 error，其余已提交 job 不受影响。",

    parameters: {
      // 后台批量开关（仅本批生效）。批2 起与 delegate 单发统一：显式 true/false 强制；
      // 省略时看 delegateBackground 配置（enabled 缺省 false → 仍是前台；开启后须全部角色命中 defaultFor）。
      background: {
        type: "boolean",
        description: "可选，仅作用于本批。true = 每个合法 task 各自注册为一个独立后台 job 并尽快返回汇总"
          + "（含原 id/skill/提交状态/jobId；默认等完成通知，缺正文再非阻塞读一次 job_output，取消用 job_kill），"
          + "本次调用不等待完成；任务不会因本轮正常结束而被中止。false = 强制前台等待结果。"
          + "省略 = 若配置 delegateBackground.enabled 且 defaultFor 命中本批全部角色（按解析后的实际角色名，与单发同口径）则后台，否则前台（配置缺省关闭 → 前台）。"
          + "后台批量不会悄悄回退前台：单项提交失败直接在该项返回 error（单发 delegate 在尚未开始运行时失败会回退前台同步执行）。",
      },
      tasks: {
        type: "array",
        required: true,
        description: "任务列表（≤maxParallelBatch）。每项仅接受 4 个字段：id(可选) / skill(必填) / prompt(必填) / scope(可选，任务粒度声明)；出现其它字段会被参数校验拒绝。",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string", description: "可选任务标识，用于结果映射" },
            skill: {
              type: "string",
              required: true,
              description: "必填。合法值（" + KNOWN_SKILL_NAMES.length + " 选 1）：" + SKILL_NAMES_TEXT
                + "。注意 co-orchestrator 为主代理，通常委派用其余 " + (KNOWN_SKILL_NAMES.length - 1) + " 个。"
                + "若配置了 activeTeam，实际可派发角色收窄为该团队 members（越界该 task 单独返回 error）。",
            },
            prompt: { type: "string", required: true, description: "必填，给该代理的具体任务（自包含）" },
            // 粒度自检（「单包硬上限」的运行时版本）：可选声明，超限只让本 task 落 error 并附拆分建议。
            // 不传 = 不校验（历史调用零行为变化）；规则与文案见 granularity.ts。
            scope: {
              type: "object",
              additionalProperties: false,
              description: "可选，任务粒度声明：demands（可独立判定诉求数，上限 3）/ domains（模块域，上限 2）。"
                + "超限时本 task 直接落 error 并给出拆分建议（其它 task 照常执行）；不传则跳过校验。",
              properties: {
                demands: { type: "number", description: "可选，可独立判定诉求数（每个需单独拍板/验收的点算 1），上限 3" },
                domains: {
                  type: "array",
                  description: "可选，模块域（受影响的模块名），上限 2",
                  items: { type: "string" },
                },
              },
            },
          },
        },
      },
    },

    output: DELEGATE_OUTPUT_CONFIG,

    isConcurrencySafe: () => true,

    async execute(args: { tasks: DelegateBatchTask[]; background?: boolean }, exec: any) {
      const parent = exec?.agent;
      if (!parent) throw new Error("delegate_batch requires a calling agent (exec.agent was undefined)");

      // 嵌套委派守卫（与 delegate 同一判定）：子代理不可再派子代理。
      // 整批拒绝而非逐条跳过——一批全是同层子代理，跳过只会让调用方误判为「任务失败」。
      const depthRejection = guardDelegationDepth(parent, ctx.logger);
      if (depthRejection !== undefined) {
        ctx.logger?.warn?.("[cohub depth-guard] delegate_batch：" + depthRejection);
        throw new Error(depthRejection);
      }

      // 委派准入闸门（与 delegate 同一判定，250K 上下文预算）：整批拒绝而非逐条跳过 ——
      // 一批任务的上下文是同一个父会话，跳过会让调用方误判为任务失败。
      // 预算真值源：工具配置透传的**原始 volatile 引用**（index.ts 装配），每次 execute 重读——
      // 设置页热改 cap 下一次准入即生效；enabled=false（用户整体关闭）→ 用无上界放行，不误挡。
      const budgetCfg = budgetFromConfig(config);
      const budgetAdmission = assertDelegationBudget(ctx, parent, { capTokens: budgetCfg.enabled ? budgetCfg.capTokens : Number.MAX_SAFE_INTEGER });
      if (!budgetAdmission.allowed) {
        ctx.logger?.warn?.("[cohub context-gate] delegate_batch 被拒绝：" + budgetAdmission.reason);
        throw new Error("[cohub context-gate] " + budgetAdmission.reason);
      }
      const observer = (config as any)?.observer as import("./delegate.ts").DelegateObserver | undefined;
      const { wallClockBudgetMs, maxParallelBatch, budget, toolFilterEnabled, presetEnabled, teamFilter, roleTables, background, todoReminder } = resolveRuntimeConfig();
      // 统一技能快照（内置 ∪ 实时 customRoles）：白名单、技能解析、档位裁剪、preset、提示词
      // 全部经这一份名单，与 delegate 单发路径同一条解析链。每批重建 → customRoles 热改即生效。
      // 角色表来自上面这一次 resolveRuntimeConfig（读 currentSettings() 的 volatile 快照），
      // 前台与后台批量都从这条快照往下传，绝不在子路径回头读静态 config。
      const skillSnapshot = resolveSkillSnapshot({
        customRoles: roleTables.customRoles,
        roleOverrides: roleTables.roleOverrides,
        disabledSkills: config.disabledSkills,
      });
      const tasks = args.tasks ?? [];

      if (tasks.length === 0) {
        return "delegate_batch: 无任务";
      }

      if (tasks.length > maxParallelBatch) {
        return `delegate_batch: 任务数 ${tasks.length} 超过上限 ${maxParallelBatch}，请分批执行。`;
      }

      // 团队限员的输入：**当前会话的 Agent 预设 id**（预设取不到 → ""，按「不限制」处理）。
      // 每批只解析一次：agentPresets 服务调用不便宜，且同一批内预设不会变化。
      const presetId = resolveAgentPresetId(ctx, parent);
      const teamScope = resolveTeamFilter(teamFilter, presetId);
      // T3：父组合判定（整批一次）。与 lead-guard / team-presets 共用 roles.ts 的同一判定 +
      // 同一份配置快照，不另造规则：决定「拿不到独立子预设」与「preset 被宿主拒绝」时
      // 本批的子代理能否隐式继承父组合。前台与后台两条路径都用这一个结果。
      const parentComposition = classifyParentComposition(presetId, {
        teams: teamFilter.teams,
        customRoles: roleTables.customRoles,
        roleOverrides: roleTables.roleOverrides,
      });

      // 批次计时起点：统计行「总耗时」的两个时间点之一（并发的 Promise.allSettled 从这里之后启动）
      const batchStartedAt = Date.now();
      // 本次调用的内部批次标识：办公室 dispatchId 以它开头，**不依赖用户可重复的 task.id**。
      const officeBatchId = nextOfficeDispatchId("batch");

      // 所有 task 共享同一份环境契约文本（只计算一次，避免重复 I/O）
      const contractText = envContract.enabled ? resolveContractText(envContract, envSig, ctx).text : "";

      // 规范化每个 task 的 skill（schema 必填之外的**第二道防线**）：
      // 旧调用（改必填之前的 args）或手写 args 仍可能漏传——绝不把 undefined 带进
      // label / preset 解析 / 结果字段，一律 trim 后兜底 co-fixer 并打一条 warn。
      const normalized: NormalizedBatchTask[] = tasks.map((task, index) => {
        const taskId = task.id ?? `task-${index}`;
        const raw = typeof task.skill === "string" ? task.skill.trim() : "";
        const skillFallback = raw.length === 0;
        if (skillFallback) {
          ctx.logger?.warn?.(
            "[cohub delegate_batch] task \"" + taskId + "\" 缺少 skill（收到 "
            + JSON.stringify(task.skill ?? null) + "），已兜底为 " + DEFAULT_FALLBACK_SKILL
            + "；schema 已要求 skill 必填，出现本告警说明调用绕过了参数校验",
          );
        }
        return { task, taskId, requestedSkill: skillFallback ? DEFAULT_FALLBACK_SKILL : raw, skillFallback };
      });

      // 每 task 一条事件流（按 normalized 下标对齐，不用 taskId 做 key——调用方可以传重复 id）。
      // 事件全部由 pushBatchEvent 写入：每 task ≤ MAX_EVENTS_PER_TASK 条、detail ≤ 120 字符，
      // 超出静默丢弃，因此事件规模与上下文开销都是**有界**的。
      const batchEvents: BatchEvent[][] = normalized.map(() => []);
      for (let i = 0; i < normalized.length; i += 1) {
        const seed = normalized[i];
        if (seed === undefined) continue;
        pushBatchEvent(batchEvents[i], {
          taskId: seed.taskId,
          phase: "queued",
          at: batchStartedAt,
          detail: seed.skillFallback ? "skill 缺失，兜底 " + DEFAULT_FALLBACK_SKILL : seed.requestedSkill,
        });
      }

      // ★ 批2：统一后台判定（与 delegate 单发同一 helper decideBackgroundMode）。
      //   - 显式 true 强制后台；显式 false 强制前台；
      //   - 缺省走 settings/config 的 delegateBackground：enabled 且 defaultFor 命中**全部成员**才后台
      //     （enabled 缺省 false → 仍为前台，既有默认行为不变）；
      //   - 只有确认尚未提交（未启动任何子代理/job）才允许回退前台：submitBackgroundBatch 对
      //     提交失败的项直接返回 error，绝不回退；分支点仍在所有 task 规范化之后，无效 task 同样
      //     走「不启动、单独报错」的通道。
      //   - N5：defaultFor 比对的角色名与单发同口径 —— 取解析后的实际角色名 skill.name。
      //     resolveSkillAndRoute 的 skill 恒来自技能快照（未登记/被禁用 → 兜底默认实施角色），与路由无关；
      //     这里只读快照、不再调用 getRoutes（避免为判定额外触发路由解析 / listModels 等副作用）。
      //     若拿原始 requestedSkill 比对，同一配置下可能单发按兜底后的 skill.name 进了后台、批量却留在前台。
      //     快照异常时保守回退到 requestedSkill（仅影响判定，真正提交时该项照常按失败报 error）。
      const fallbackSkillName = (() => {
        try {
          const fb = skillSnapshot.resolve(DEFAULT_FALLBACK_SKILL);
          return fb.ok ? fb.role.skill.name : DEFAULT_FALLBACK_SKILL;
        } catch {
          return DEFAULT_FALLBACK_SKILL;
        }
      })();
      const backgroundSkillNames = normalized.map(seed => {
        try {
          const lookup = skillSnapshot.resolve(seed.requestedSkill);
          return lookup.ok ? lookup.role.skill.name : fallbackSkillName;
        } catch {
          return seed.requestedSkill;
        }
      });
      const backgroundDecision = decideBackgroundMode({
        explicit: args.background,
        config: background,
        skills: backgroundSkillNames,
      });
      const submitResolvedBackground = () => submitBackgroundBatch({
        tasks,
        normalized,
        batchEvents,
        parent,
        exec,
        batchStartedAt,
        contractText,
        skillSnapshot,
        roleTables,
        teamFilter,
        presetId,
        teamScope,
        wallClockBudgetMs,
        budget,
        toolFilterEnabled,
        presetEnabled,
        parentComposition,
        // P6（办公室）：后台批量同样要出现在办公室里（每个 attempt 一条，语义与前台一致）。
        ...(observer === undefined ? {} : { observer }),
        officeDispatchPrefix: officeBatchId,
        officeRootSessionId: resolveOfficeRootSessionId(parent),
        officeTeamId: teamScope.team?.id,
      });
      // 显式 true 的独立入口（源码级断言要求该字面量位于唯一 maybeDeferTodoNudge 之前且分支内有 return）。
      if (args.background === true) {
        return await submitResolvedBackground();
      }
      // 缺省且配置命中（全部成员 defaultFor）→ 走同一后台提交路径；显式 false 时 backgroundDecision.background=false。
      if (backgroundDecision.background) {
        return await submitResolvedBackground();
      }

      // 并行启动所有子代理
      const starts = await Promise.allSettled(
        normalized.map(async ({ task, taskId, requestedSkill, skillFallback }, index) => {
          // spawn 起算时刻：单个 task 的超时预算从这里开始计（见下方 Promise.race），
          // 而不是从「逐个收集结果」的 await 时刻开始计——后者会让第 i 个 task 拿到
          // 从第 i-1 个 settle 起算的完整预算，整批最坏退化为 N × wallClockBudgetMs。
          const startedAt = Date.now();
          const taskEvents = batchEvents[index];
          pushBatchEvent(taskEvents, { taskId, phase: "started", at: startedAt });
          // 白名单校验（第三道防线）：非空 skill 必须在**运行时快照**（内置 ∪ config.customRoles）内。
          // 不合法时**只让该 task 失败**（返回 skillError，由收集阶段转成 status:"error"），
          // 绝不抛全局异常——同批其它 task 照常派发，不被一个写错的 skill 名拖垮。
          // 空串/缺失仍走上方的兜底（:382-394 不变），这里只拦「非空但不合法 / 已禁用」。
          const skillCheck = assertKnownSkill(requestedSkill, skillSnapshot, teamFilter, presetId);
          if (!skillCheck.ok) {
            ctx.logger?.warn?.(
              "[cohub delegate_batch] task \"" + taskId + "\" 的 skill 名 \"" + requestedSkill
              + "\" 不在合法名单内，已按错误返回（不再静默降级为 " + DEFAULT_FALLBACK_SKILL + "）",
            );
            // 不创建 run / AbortController：该 task 不进入 runs 清理列表
            // （终态事件 skill-error 在收集阶段统一补，闭包只负责 queued/started）
            return {
              taskId, skillName: requestedSkill, skillTag: requestedSkill, task,
              taskNotes: [], run: undefined, ac: undefined, onExecAbort: null, startedAt,
              startError: undefined, skillError: skillCheck.error,
            };
          }
          // ② 团队过滤（当前会话预设 → 团队 → members）：白名单之后、路由与 spawn 之前逐 task 校验。
          //    与白名单同一纪律——只让该 task 落 error，同批其它 task 照常派发，绝不整批失败。
          //    预设不是团队（或取不到）→ 回退旧 activeTeam 行为（默认不限制），历史调用零行为变化。
          if (teamScope.team !== null && !isRoleAllowed(requestedSkill, teamFilter, presetId)) {
            const rejection = describeRoleNotAllowed(requestedSkill, teamFilter, presetId);
            ctx.logger?.warn?.("[cohub team-filter] delegate_batch task \"" + taskId + "\"：" + rejection
              + "（预设 " + presetId + " → 团队 " + teamScope.team.id + "）");
            return {
              taskId, skillName: requestedSkill, skillTag: requestedSkill, task,
              taskNotes: [], run: undefined, ac: undefined, onExecAbort: null, startedAt,
              startError: undefined, skillError: rejection,
            };
          }
          // D · 粒度自检（「单包硬上限」的运行时版本）：白名单之后、路由之前。
          // scope 未传 = 不校验（ok，历史调用零行为变化）；超限只让本 task 落 error 条目并附拆分建议，
          // 同批其它 task 照常派发——与上面的 skill 白名单同一风格，绝不整批拒绝。
          const scopeCheck = validateTaskScope(task.scope);
          if (!scopeCheck.ok) {
            ctx.logger?.warn?.(
              "[cohub delegate_batch] task \"" + taskId + "\" 的 scope 超出单包粒度上限（诉求 ≤"
              + "3 / 模块域 ≤2），已按错误返回并给出拆分建议",
            );
            // （终态事件 scope-error 在收集阶段统一补，闭包只负责 queued/started）
            return {
              taskId, skillName: requestedSkill, skillTag: requestedSkill, task,
              taskNotes: [], run: undefined, ac: undefined, onExecAbort: null, startedAt,
              startError: undefined, skillError: undefined, scopeError: scopeCheck.error,
            };
          }
          const { skill, role: skillRole, route, note: skillNote } =
            resolveSkillAndRoute(requestedSkill, getRoutes, ctx, ctx.logger, skillSnapshot);
          // 降级原因收集槽：**每个 task 独立一个数组**（对应 delegate 的单次 execute）。
          // 若整批共用一个数组，同一 id（如 "skill"）的 note 会被后一个 task 覆盖，
          // 前面任务的降级就再也回不到返回文本里了。
          const taskNotes: DegradeNote[] = [];
          // ① skill 名未命中 / skill 缺失兜底：resolveSkillAndRoute 已把原因写进 note，
          //    这里登记一条，确保「skill 拼错」这类静默降级出现在 batch 返回文本里。
          //    （upsertDegradeNote 现已由 delegate.ts 导出；每任务只登记一条，直接 push 等价。）
          if (skillNote !== undefined) {
            taskNotes.push({
              id: "skill",
              what: "skill 名未命中",
              effect: "子代理已按兜底角色 " + skill.name + " 执行",
              reason: skillNote,
            });
          }
          // label / 结果里的 skill 片段：兜底时显式标 (default:co-fixer)，绝不出现 ":undefined"
          const skillTag = formatSkillLabel(skill, skillFallback);
          // P1-1：按角色档位裁剪子代理工具表（resolveTier → TIER_TOOLS；构造失败已 fail-soft 成全量工具）。
          // 角色表用**本批已解析的那一份**（roleTables），与 skillSnapshot 同一次读取。
          // 一次解析有效角色判定：preset / 工具裁剪 / 只读闸门 / 提示层读同一份
          // （tools-only 角色据此派生只读档，不再按 tier=null 被当成可写任务）。
          const rolePolicy = policyFromRole(skillRole);
          const toolFilter = resolveSkillToolFilter(skill.name, toolFilterEnabled, ctx.logger, roleTables.customRoles, roleTables.roleOverrides, rolePolicy);
          // 子代理独立精简 preset：每个 task 按各自的 skill 档位解析（undefined = 继承父 preset）
          const agentPreset = resolveSkillAgentPreset(skill.name, presetEnabled, roleTables.customRoles, ctx.logger, roleTables.roleOverrides, rolePolicy);
          // 本项真实档位（**同一份**有效判定）：只读任务即使是执行型父也不继承。
          const taskTier = rolePolicy?.tier ?? null;
          // 派发继承闸门（调用前可判定的硬拒绝）：必须在 spawnObserved / 办公室 start /
          // AbortController 之前抛出 —— 拒绝路径不产生办公室 started、也不留无主句柄。
          // 父组合复用本批已解析的 parentComposition：不在此重分类（空快照会把自定义执行团队
          // 判成 unknown 而误拒）。
          const fgGate = evaluateInheritanceGate({
            label: "delegate_batch:" + taskId + ":" + skillTag,
            ...(agentPreset === undefined ? {} : { agentPreset }),
            composition: parentComposition,
            taskTier,
          });
          if (!fgGate.ok) throw fgGate.error;
          // 波3：契约**按 task** 解析——同一批里各 task 的 skill 可能不同，绝不能整批共用一个契约。
          // off（默认）时 outputContractText === ""，prompt 与改动前逐字节一致。
          const outputContract = resolveRouteOutputContract(skill.name, route);
          const contractActive = outputContract.level !== "off" && outputContract.schema !== undefined;
          const outputContractText = contractActive && outputContract.schema !== undefined
            ? buildOutputContractBlock(outputContract.schema)
            : "";
          // 契约段插在任务正文之后（理由见 delegate.ts 的 buildOutputContractBlock 注释）；
          // rewriteNote 仅在 strict 重写时传入，正常路径为 undefined → 拼接结果不变。
          const buildPrompt = (rewriteNote?: string): string => buildDelegatePrompt({
            skill,
            // Graphify 短提示按**实际最终档位**定权限（同一份有效判定，含 tools-only 派生档）；
            // 缺失时省略该键 → 回退内置档位，与接线前一致。
            ...(rolePolicy === undefined ? {} : { tier: rolePolicy.tier }),
            // 自定义角色：注入其 prompt 作为角色指令（brief）；内置角色不传 → 逐字不变
            ...(skillRole !== undefined && !skillRole.builtin && skillRole.skill.brief.length > 0
              ? { customPrompt: skillRole.skill.brief }
              : {}),
            contractText,
            userPrompt: task.prompt,
            ...(rewriteNote === undefined ? {} : { retryNote: rewriteNote }),
            outputContractText,
          });
          const promptText = buildPrompt();
          const readOnlyTarget = isReadOnlyTier(taskTier) || isReadOnlyTierPresetId(String(agentPreset ?? ""));
          // T3：拿不到独立子预设时，只有可证明的执行型父才允许隐式继承父组合；否则本项直接报错，
          // 不创建子代理（与 delegate 单发 ④c′ 同一判定、同一文案）。
          if (agentPreset === undefined && readOnlyTarget) {
            const blocked = describeReadOnlyTaskBlocked({ label: "delegate_batch:" + taskId + ":" + skillTag, taskTier });
            ctx.logger?.warn?.("[cohub preset] " + blocked);
            throw new PresetUnavailableError(blocked);
          }
          if (agentPreset === undefined && !allowsPresetInheritance(parentComposition)) {
            const blocked = describePresetInheritanceBlocked(parentComposition, "delegate_batch:" + taskId + ":" + skillTag);
            ctx.logger?.warn?.("[cohub preset] " + blocked);
            throw new PresetUnavailableError(blocked);
          }

          // 每个 task 独立的 AbortController
          const ac = new AbortController();
          let onExecAbort: (() => void) | null = null;

          if (exec.signal) {
            if (exec.signal.aborted) {
              ac.abort();
            } else {
              onExecAbort = () => { if (!ac.signal.aborted) ac.abort(); };
              exec.signal.addEventListener("abort", onExecAbort, { once: true });
            }
          }

          try {
            // buildAgentOptions 可能 await 路由解析（外部 provider 查询）：必须放在 try 内。
            // 否则它抛的错会被外层 Promise.allSettled 收成 rejected，收集阶段再静默 continue，
            // 整批只剩「0/N 完成 0.0s」——看不到任何原因（本函数修的就是这个静默失败）。
            // 降级收集：路由三处 fail-soft（provider 未注册 / model 回退 / 强度不支持）
            // 只登记进**本任务的** taskNotes —— 每 task 一个数组，绝不跨 task 串味；
            // 随后经 degradeField 进该 task 结果条目的 degrade 字段，并在批级降级段合并渲染。
            const agentOptions = await buildAgentOptions(
              route,
              ctx,
              skill.name,
              (note) => upsertDegradeNote(taskNotes, note),
              parent,
            );
            // 模型身份（只读元数据）：取本次实际交给 startActivation 的 spec.agentOptions，
            // 不含 endpoint / API key / token / 完整配置；派生不出就按 inherited-unresolved 记。
            const officeModel = resolveActivationModel(agentOptions, route);
            // 派发工厂：首次派发与 strict 契约重写**共用同一通道**（同一 startSubagentRun 入参形状、
            // 同一 guard/preset/toolFilter/degradeNotes 槽），重写不会绕开任何既有机制。
            const spawnAgain = async (text: string, spawnSignal: AbortSignal): Promise<any> =>
              startSubagentRun(ctx, DEFAULT_SPAWN_TRANSPORT, {
                label: `delegate_batch:${taskId}:${skillTag}`,
                prompt: [{ type: "text", text }],
                parent,
                persona: DELEGATE_PERSONA,
                // P1-1：工具表裁剪（undefined 时不透传，等价于全量工具）
                ...(toolFilter !== undefined ? { toolFilter } : {}),
                // 子代理独立精简 preset（undefined 时不透传 = 继承父 preset）
                ...(agentPreset !== undefined ? { agentPreset } : {}),
                parentComposition,
                taskTier,
                ...(agentOptions ? { agentOptions } : {}),
                signal: spawnSignal,
                // 降级原因收集槽：preset / toolFilter 的 fail-soft 会往这里登记原因，
                // 少了这一行，batch 路径的 preset/toolFilter 降级就只剩 warn（等同静默）。
                degradeNotes: taskNotes,
              });
            // P6（办公室）：把观测封装进**派发工厂**——首次派发与 strict 契约重写走同一条通道，
            // 每次派发递增 attempt，用「批次标识 + 任务下标 + attempt」生成唯一 dispatchId。
            // 每个 attempt 有幂等 finish：spawn 抛错 / 超时 / 取消 / 结果结算恰好产生一次终态；
            // 迟到结算被 finished 标志与 store.finish 的双重幂等挡住，绝不覆盖首次终态。
            const officeRootId = resolveOfficeRootSessionId(parent);
            const officeTeamId = teamScope.team?.id;
            let officeAttemptNo = 0;
            // 整合接线 a：前台最近一次真实派发的 attempt / dispatchId（spawnObserved 局部变量 → 带出，
            // 成功/失败出口据此按 dispatchId + attempt 入台账；重写会推进 attempt，旧回执迟到即 STALE_ATTEMPT）。
            // 前台无后台控制表 taskId，故只带 dispatchId + attempt（ledger 以 dispatch:<dispatchId> 记账）。
            const lastOfficeDispatch: { attemptNo?: number; dispatchId?: string } = {};
            const spawnObserved = async (
              text: string,
              spawnSignal: AbortSignal,
            ): Promise<{
              run: any;
              finish: (outcome: "completed" | "failed" | "timeout" | "aborted", reason?: string) => void;
            }> => {
              officeAttemptNo += 1;
              const attemptNo = officeAttemptNo;
              const dispatchId = officeBatchId + "-" + index + "-" + attemptNo;
              lastOfficeDispatch.attemptNo = attemptNo;
              lastOfficeDispatch.dispatchId = dispatchId;
              const attemptStartedAt = Date.now();
              let childId = "";
              let finished = false;
              const finish = (
                outcome: "completed" | "failed" | "timeout" | "aborted",
                reason?: string,
              ): void => {
                if (finished) return;
                finished = true;
                try {
                  observer?.onAttempt?.({
                    skill: skill.name,
                    attempt: attemptNo,
                    childSessionId: childId,
                    startedAt: attemptStartedAt,
                    endedAt: Date.now(),
                    outcome,
                    ...(reason === undefined ? {} : { stopReason: reason }),
                    dispatchId,
                    rootSessionId: officeRootId,
                    ...(officeTeamId === undefined ? {} : { teamId: officeTeamId }),
                    model: officeModel,
                  });
                } catch { /* 观测失败绝不影响派发 */ }
              };
              try {
                observer?.onAttemptStart?.({
                  skill: skill.name,
                  attempt: attemptNo,
                  rootSessionId: officeRootId,
                  parentSessionId: officeRootId,
                  task: skill.name,
                  startedAt: attemptStartedAt,
                  dispatchId,
                  ...(officeTeamId === undefined ? {} : { teamId: officeTeamId }),
                  model: officeModel,
                });
              } catch { /* 观测失败绝不影响派发 */ }
              let run: any;
              try {
                run = await spawnAgain(text, spawnSignal);
              } catch (error) {
                // spawn 抛错也要有终态：否则记录会永久停在 starting，形成无界残留。
                finish("failed", String((error as any)?.message ?? error));
                throw error;
              }
              childId = String(run?.id ?? "");
              try {
                observer?.onAttemptBind?.({
                  skill: skill.name, attempt: attemptNo, childSessionId: childId, dispatchId,
                });
              } catch { /* 观测失败绝不影响派发 */ }
              // 按真实 stopReason 分类：宿主正常 resolve 的 "error" 不能记成 completed；
              // 本地超时/取消由收集阶段的 finish 抢先收口，这里的迟到结算被幂等挡住。
              void run.result.then(
                (value: any) => {
                  const sr = value?.stopReason;
                  finish(
                    sr === "completed" ? "completed"
                      : sr === "aborted" ? "aborted"
                        : sr === "timeout" ? "timeout"
                          : "failed",
                    typeof sr === "string" ? sr : undefined,
                  );
                },
                (error: any) => finish(
                  spawnSignal.aborted ? "aborted" : "failed",
                  String((error as any)?.message ?? error),
                ),
              );
              return { run, finish };
            };
            const observed = await spawnObserved(promptText, ac.signal);
            const run = observed.run;
            // ◈ 完成时刻就地取：run.result settle 的那一刻记录 endedAt，而不是等到下面的
            // 串行收集循环逐个 await 时才取——收集是排队进行的，队头 task 慢会把后面**早已完成**
            // 的 task 的取时点一起往后拖，durationMs / completed 事件 at 因此虚高。
            // 只挂一条旁路 then：不参与 race、不影响超时判定、不改事件顺序，纯粹记录时间。
            // 超时/父级 abort 时 result 可能永不 settle → endedAt 保持 undefined，由消费点兜底。
            const timing: TaskTiming = {};
            const markSettled = (): void => {
              if (timing.endedAt === undefined) timing.endedAt = Date.now();
            };
            void run.result.then(markSettled, markSettled);
            return {
              taskId, skillName: skill.name, skillTag, task, taskNotes, run, ac, onExecAbort, startedAt, timing,
              startError: undefined, skillError: undefined,
              outputContract, buildPrompt, spawnAgain, route,
              officeSpawn: spawnObserved, officeFinish: observed.finish,
              // 整合接线 a：前景最近一次派发的 attempt / dispatchId（可变对象随派发更新，收集阶段读最新值）。
              officeDispatch: lastOfficeDispatch,
            };
          } catch (startError) {
            // start 失败：清理 onExecAbort 监听器，返回带错误标记的对象
            if (onExecAbort && exec.signal) {
              try { exec.signal.removeEventListener("abort", onExecAbort); } catch { /* 可能已释放 */ }
            }
            return { taskId, skillName: skill.name, skillTag, task, taskNotes, run: undefined, ac, onExecAbort: null, startedAt, startError, skillError: undefined, route };
          }
        }),
      );

      // 收集结果（最外层 try-finally 确保所有 runs 被清理）
      const results: DelegateBatchResult[] = [];
      /** 与 results 下标一一对应的事件流（渲染 task 时间线用；不依赖 taskId 唯一） */
      const resultEvents: BatchEvent[][] = [];
      const runs: Array<{ run: any; safeDispose: () => void; ac: AbortController; onExecAbort: (() => void) | null; taskId: string; skillName: string; skillTag: string; taskNotes: DegradeNote[]; startedAt: number; timing: TaskTiming; taskEvents: BatchEvent[]; outputContract: ReturnType<typeof resolveRouteOutputContract>; buildPrompt: (rewriteNote?: string) => string; spawnAgain: (text: string, signal: AbortSignal) => Promise<any>; officeSpawn?: (text: string, signal: AbortSignal) => Promise<{ run: any; finish: (o: "completed" | "failed" | "timeout" | "aborted", reason?: string) => void }>; officeFinish?: (o: "completed" | "failed" | "timeout" | "aborted", reason?: string) => void; officeDispatch?: { attemptNo?: number; dispatchId?: string }; route: SkillRouteConfig | undefined }> = [];
      // 每任务的降级原因（按 starts 顺序），供末尾统一合并成一段提示
      const perTaskNotes: Array<{ taskId: string; notes: DegradeNote[] }> = [];
      // 结果对象上的 degrade 字段：渲染后逐字 trim（末尾合并提示另走 formatDegradeNotes 原样前缀）
      const degradeField = (notes: DegradeNote[]): { degrade?: string } => {
        const text = formatDegradeNotes(notes).trim();
        return text.length > 0 ? { degrade: text } : {};
      };

      try {
        // 索引循环（不用 starts.entries()）：与 normalized 一一对应，落 error 条目时要拿 taskId
        for (let index = 0; index < starts.length; index += 1) {
          const s = starts[index];
          if (s === undefined) continue;
          if (s.status === "rejected") {
            // 派发前异常（skill 解析 / buildAgentOptions / 其它 await）会被外层 allSettled 收成
            // rejected；原实现只 continue → 该 task 在输出里彻底消失，整批只剩「0/N 完成 0.0s」。
            // 这里改为落一条 error 结果，把原因（error.message）回显到输出，绝不静默。
            const seed = normalized[index];
            const rejectedId = seed?.taskId ?? `task-${index}`;
            const rejectedNotes: DegradeNote[] = [];
            perTaskNotes.push({ taskId: rejectedId, notes: rejectedNotes });
            // 打点：rejected（派发前异常）同样补终态事件 + endedAt/durationMs，
            // 起点用批次起点兜底（闭包内的 startedAt 随异常丢失，没有更精确的锚点）。
            // 派发前异常的**完整原 message**：不压 200、不单行化（只经 maskSecrets 脱敏）；
            // 事件 detail 仍由 pushBatchEvent 的 clampEventDetail 收口（事件流不塞长文）。
            const rejectedMessage = s.reason instanceof Error ? s.reason.message : String(s.reason);
            const rejectedAt = Date.now();
            const rejectedEvents = batchEvents[index] ?? [];
            pushBatchEvent(rejectedEvents, {
              taskId: rejectedId, phase: "failed", at: rejectedAt, detail: rejectedMessage,
            });
            resultEvents.push(rejectedEvents);
            results.push(withTiming({
              id: rejectedId,
              skill: seed?.requestedSkill ?? DEFAULT_FALLBACK_SKILL,
              status: "error",
              error: maskSecrets(rejectedMessage),
              ...degradeField(rejectedNotes),
            }, batchStartedAt, rejectedAt));
            continue;
          }
          const val = s.value as any;
          if (val.scopeError) {
            // 粒度超限（D）：只让本 task 失败，同批其它 task 继续（无 run 对象，不加入 runs 清理列表）
            perTaskNotes.push({ taskId: val.taskId, notes: val.taskNotes ?? [] });
            // 打点：粒度超限也补终态事件 + endedAt/durationMs（起点用闭包内的 startedAt）
            const scopeAt = Date.now();
            const scopeEvents = batchEvents[index] ?? [];
            pushBatchEvent(scopeEvents, {
              taskId: val.taskId, phase: "scope-error", at: scopeAt, detail: String(val.scopeError ?? ""),
            });
            resultEvents.push(scopeEvents);
            results.push(withTiming({
              id: val.taskId,
              skill: val.skillTag,
              status: "error",
              error: val.scopeError,
              ...degradeField(val.taskNotes ?? []),
            }, val.startedAt, scopeAt));
            continue;
          }
          if (val.skillError) {
            // skill 名不合法：只让本 task 失败，同批其它 task 继续（无 run 对象，不加入 runs 清理列表）
            perTaskNotes.push({ taskId: val.taskId, notes: val.taskNotes ?? [] });
            // 打点：白名单拒绝同样有完整时间线（started → skill-error），失败也带耗时。
            const skillErrAt = Date.now();
            const skillErrEvents = batchEvents[index] ?? [];
            pushBatchEvent(skillErrEvents, {
              taskId: val.taskId, phase: "skill-error", at: skillErrAt, detail: String(val.skillError ?? ""),
            });
            resultEvents.push(skillErrEvents);
            results.push(withTiming({
              id: val.taskId,
              skill: val.skillTag,
              status: "error",
              error: val.skillError,
              ...degradeField(val.taskNotes ?? []),
            }, val.startedAt, skillErrAt));
            continue;
          }
          if (val.startError) {
            // start 失败：记录失败结果，不加入 runs 列表（没有 run 对象）
            perTaskNotes.push({ taskId: val.taskId, notes: val.taskNotes ?? [] });
            const startMessage = val.startError instanceof Error ? val.startError.message : String(val.startError);
            // A · 契约自检的归因兜底：宿主 reads 位置漂移时抛的是裸 TypeError
            // （Cannot read properties of undefined (reading 'id')），原始 message 无法归因。
            // 有归因文本就追加（**原文保留在前**，不被替换）；只影响本 task 的 error 条目，
            // 同批其它 task 的结果不受影响（逐 task 独立的对象字段，不是整批错误）。
            const attribution = describeActivationContractError(val.startError);
            // 打点：启动失败也要有终态事件与耗时（否则「卡在启动」在时间线里完全不可见）
            const startErrAt = Date.now();
            const startErrEvents = batchEvents[index] ?? [];
            pushBatchEvent(startErrEvents, {
              taskId: val.taskId, phase: "failed", at: startErrAt, detail: startMessage,
            });
            resultEvents.push(startErrEvents);
            results.push(withTiming({
              id: val.taskId,
              skill: val.skillTag,
              status: "error",
              error: attribution === undefined ? startMessage : `${startMessage}\n${attribution}`,
              ...degradeField(val.taskNotes ?? []),
            }, val.startedAt, startErrAt));
            continue;
          }
          const { run, taskId, skillName, skillTag, taskNotes, ac, onExecAbort, startedAt, timing, outputContract, buildPrompt, spawnAgain, officeSpawn, officeFinish, officeDispatch, route } = val;
          // events 沿用闭包内那条流（queued → started 已在其中），终态事件由下面的收集循环追加
          const taskEvents: BatchEvent[] = batchEvents[index] ?? [];
          // 幂等 dispose：race 的超时/abort 分支与末尾统一清理共用同一个，重复调用安全。
          let disposed = false;
          const safeDispose = (): void => {
            if (disposed) return;
            disposed = true;
            // 同步调用的 reject 无人接（unhandledRejection）：显式吞掉并异步等释放完成
            void Promise.resolve().then(() => run.dispose()).catch(() => { /* 已释放 */ });
          };
          runs.push({ run, safeDispose, taskId, skillName, skillTag, taskNotes, ac, onExecAbort, startedAt, timing, taskEvents, outputContract, buildPrompt, spawnAgain, officeSpawn, officeFinish, officeDispatch, route });
          perTaskNotes.push({ taskId, notes: taskNotes });

          // 防 unhandledRejection
          run.result.catch(() => {});
        }

        // 逐个 await run.result（带独立超时和独立 AbortController；父级 abort 也参与竞速）
        // 注意：本循环是**串行排队**的，这里的 Date.now() 是「轮到这个 task」的时刻而非它的完成时刻。
        // 所有对外耗时字段一律取 timing.endedAt（闭包内 settle 时就地记录的真实完成时刻）。
        for (const { run, safeDispose, taskId, skillName, skillTag, taskNotes, ac, startedAt, timing, taskEvents, outputContract, buildPrompt, spawnAgain, officeSpawn, officeFinish, officeDispatch, route } of runs) {
          let outcome: any;
          let timer: ReturnType<typeof setTimeout> | null = null;
          // 子运行 id（run.id 契约上等于宿主 childId）；拿不到就省略 runId 字段
          const runId = typeof run?.id === "string" && run.id.length > 0 ? run.id : undefined;
          // 路由回执归属：strict 契约重写会换一个子会话（run2），产出正文的那个才是「实际路由」的
          // 证据来源 → 重写成功时就地改指向，避免把回执挂到首版（不是最终输出）的 childId 上。
          let receiptChildId = runId;
          // 路由快照：与 receiptChildId 同源 —— 谁产出正文就抓谁。必须在子会话 dispose **之前**
          // 同步抓（重写子会话在该 attempt 的 finally 就释放了，完成后再读只能读到 unconfirmed）。
          let receiptCapture: RouteCapture | undefined;
          // 用数组收集监听器清理函数：避开 TS 对「只在回调内赋值」的 let 变量窄化成 null
          const abortOffs: Array<() => void> = [];

          // 超时预算以 spawn 时刻为起点：扣除该 task 已耗时（含 start 前的 route/agentOptions 解析
          // 与前面 task 的等待）。若已耗尽则立即走超时分支（delay=0）。
          // 错误文本报「实际耗时」（= 此刻 - startedAt），预算值仅作括号内参考，便于排查。
          const remainingMs = Math.max(0, wallClockBudgetMs - (Date.now() - startedAt));
          const parentSignal: AbortSignal | undefined = exec.signal;

          // 中断归因（先记录、后 abort）：deadline 命中时先写 timeout 再 abort 子代理。
          // 旧实现先 abort 后记录，子 run 会同步以 AbortError / stopReason=aborted 结算，
          // 抢在 race 与收口之前把本 attempt 的办公室终态锁成 aborted，超时归因永久丢失。
          let interrupt: { kind: "timeout" | "abort"; message: string } | null = null;
          let rejectInterrupt: ((e: any) => void) | null = null;
          const interruptPromise = new Promise<never>((_, reject) => { rejectInterrupt = reject; });
          // race 之外的兜底消费：中断先于 race 建立时也绝不产生 unhandledRejection
          void interruptPromise.catch(() => { /* 已由 race / 归因记录消费 */ });
          /**
           * 以「已记录的中断原因」收口（先到者胜）：先记录归因 → 先落办公室终态 →
           * 再 dispose / abort 子 run → 最后结束竞速。
           *
           * 顺序是硬约束：`ac.abort()` 会让子 run 同步结算，spawnObserved 的迟到结算钩子
           * 若先跑，幂等 finish 就把终态锁成 aborted，timeout 再也写不进去。因此
           * failFast 的语义必须由「记录在前」承担，而不是靠 race 的先后。
           */
          const closeInterrupt = (kind: "timeout" | "abort", message: string): void => {
            if (interrupt !== null) return;
            interrupt = { kind, message };
            if (timer) { clearTimeout(timer); timer = null; }
            try {
              officeFinish?.(kind === "timeout" ? "timeout" : "aborted",
                kind === "timeout" ? "超时" : "已取消（父级 abort）");
            } catch { /* 观测失败不影响派发 */ }
            safeDispose();
            // 合成中断错误（超时 / 父级 abort）：文案本身**就是**本次终止的可见原文，
            // 打 batchFailFast 标记后，catch 分支不再用子会话里的旧内容替换它
            //（否则「超时/已取消」的真实归因会被更早的 assistant 片段遮掉）。
            const err: any = new Error(message);
            err.batchFailFast = kind;
            if (rejectInterrupt) rejectInterrupt(err);
            if (!ac.signal.aborted) ac.abort();
          };
          try {
            outcome = await Promise.race([
              // 中断已记录时，子 run 的（同步）结算一律折算成中断结论 —— 绝不让 AbortError 抢赢 race
              run.result.then(
                (value: any) => (interrupt === null ? value : interruptPromise),
                (error: any) => (interrupt === null ? Promise.reject(error) : interruptPromise),
              ),
              interruptPromise,
              new Promise<never>(() => {
                // abort 与超时共用同一条收尾路径（closeInterrupt）：先记录归因、
                // 先 dispose 释放 run、再 reject 结束等待，避免死等一个永不 settle 的 result。
                const onAbort = (): void => {
                  closeInterrupt("abort", `已取消：实际耗时 ${Date.now() - startedAt}ms（父级 abort）`);
                };
                if (parentSignal) {
                  if (parentSignal.aborted) { onAbort(); return; }
                  parentSignal.addEventListener("abort", onAbort, { once: true });
                  abortOffs.push(() => parentSignal.removeEventListener("abort", onAbort));
                }
                timer = setTimeout(() => {
                  closeInterrupt("timeout", `超时：实际耗时 ${Date.now() - startedAt}ms（预算 ${wallClockBudgetMs}ms）`);
                }, remainingMs);
              }),
            ]);

            if (outcome?.stopReason === "completed") {
              // 波3 校验点（batch）：按**本 task** 的契约校验；off 时整段跳过（不解析、不校验）。
              // 违约处理：
              //   lite   → 不重写，末尾追加紧凑标记 + contractViolated 字段；
              //   strict → 长度 < CONTRACT_REWRITE_MAX_CHARS 时重写一次（新派发，非续聊），
              //            失败/仍违约都只标记，绝不第三次。
              // 校验与重写都发生在 completed 事件**之前**，使时间线读作 started→contract-retry→completed。
              let rawText = contentText(outcome.output);
              let contractViolated = false;
              let contractMark = "";
              if (outputContract.level !== "off" && outputContract.schema !== undefined) {
                let check = validateContractText(rawText, outputContract.schema);
                if (!check.ok && outputContract.level === "strict"
                  && rawText.length < CONTRACT_REWRITE_MAX_CHARS
                  && !ac.signal.aborted
                  && exec.signal?.aborted !== true) {
                  pushBatchEvent(taskEvents, {
                    taskId, phase: "contract-retry", at: Date.now(),
                    detail: check.errors[0] ?? "契约未满足",
                  });
                  // 独立 AbortController + 父级 abort 转发：与首次派发同一套中止语义
                  const ac2 = new AbortController();
                  const onParentAbort2 = (): void => { if (!ac2.signal.aborted) ac2.abort(); };
                  let off2: (() => void) | null = null;
                  if (exec.signal) {
                    if (exec.signal.aborted) ac2.abort();
                    else {
                      exec.signal.addEventListener("abort", onParentAbort2, { once: true });
                      off2 = () => { try { exec.signal.removeEventListener("abort", onParentAbort2); } catch { /* 已释放 */ } };
                    }
                  }
                  let run2: any;
                  let timer2: ReturnType<typeof setTimeout> | null = null;
                  // 可变状态 holder：这三项只在闭包（closeRetry / spawn 回填 / 竞速分支）内赋值，
                  // 外层控制流分析看不到赋值，直接读 let 会被收窄成 null；再 `!== null` 即 never
                  // （TS2339 'kind' on never / TS2349 not callable）。逐字段显式声明后，读取处
                  // 始终是声明的联合类型；取消/超时/observer 语义不变。
                  const retryState: {
                    abortOff: (() => void) | null;
                    finish: ((o: "completed" | "failed" | "timeout" | "aborted", r?: string) => void) | null;
                    interrupt: { kind: "timeout" | "abort"; message: string } | null;
                  } = { abortOff: null, finish: null, interrupt: null };
                  // 重写 attempt 的中断归因（先记录、后 abort；先到者胜）：与首次派发同一套纪律。
                  // 缺了这段，宿主 result 永不结算时只能等到原绝对截止才结束（父取消被无视），
                  // 且该 attempt 会永久停在 running —— 调用方看到「批次卡住 + 办公室有僵尸 attempt」。
                  let rejectRetry: ((e: any) => void) | null = null;
                  const retryInterruptPromise = new Promise<never>((_, reject) => { rejectRetry = reject; });
                  void retryInterruptPromise.catch(() => { /* 已由 race / 归因记录消费 */ });
                  /** 本 attempt 的唯一终态（finish 自身幂等：迟到结算绝不复写首次终态） */
                  const closeRetry = (kind: "timeout" | "abort", message: string): void => {
                    if (retryState.interrupt !== null) return;
                    retryState.interrupt = { kind, message };
                    if (timer2) { clearTimeout(timer2); timer2 = null; }
                    try {
                      retryState.finish?.(kind === "timeout" ? "timeout" : "aborted",
                        kind === "timeout" ? "超时" : "已取消（父级 abort）");
                    } catch { /* 观测失败不影响派发 */ }
                    const err: any = new Error(message);
                    err.batchFailFast = kind;
                    if (rejectRetry) rejectRetry(err);
                    if (!ac2.signal.aborted) ac2.abort();
                  };
                  try {
                    // strict 重写也是一次真实派发：走同一个观测工厂（attempt 递增），不留观测空洞。
                    const spawnRetry = officeSpawn!(
                      buildPrompt("\n\n[契约重写] 上次输出未满足以下约束："
                        + check.errors.join("；") + "。请重新输出一个完整合法的 JSON 对象（不要解释）。"),
                      ac2.signal,
                    );
                    // 迟到 receipt：竞速先撤走、spawn 后到 → 拿到即按已记录原因收口并释放，
                    // 绝不留下无人持有的 running 关联（finish / dispose 均幂等）。
                    void spawnRetry.then(
                      (late: any) => {
                        if (retryState.interrupt === null) return;
                        try { late.finish(retryState.interrupt!.kind === "timeout" ? "timeout" : "aborted"); } catch { /* 观测失败 */ }
                        try { void Promise.resolve().then(() => late.run?.dispose?.()).catch(() => { /* 已释放 */ }); } catch { /* 已释放 */ }
                      },
                      () => { /* spawn 抛错已由观测工厂内部 finish("failed") 收口 */ },
                    );
                    const observed2 = await spawnRetry;
                    run2 = observed2.run;
                    retryState.finish = observed2.finish;
                    // spawn 期间就已中断（父取消 / 截止）：终态立刻补到真实 attempt 上，不留在 running
                    if (retryState.interrupt !== null) {
                      try { retryState.finish(retryState.interrupt.kind === "timeout" ? "timeout" : "aborted"); } catch { /* 观测失败 */ }
                    }
                    run2.result.catch(() => {});
                    // 超时预算沿用本 task 的同一**绝对**墙钟截止（扣除已耗时，绝不因重写而延长）
                    const remaining2 = Math.max(0, wallClockBudgetMs - (Date.now() - startedAt));
                    const outcome2 = await Promise.race([
                      // 中断已记录时，子 run 的（同步）结算一律折算成中断结论 —— 不让 AbortError 抢赢
                      run2.result.then(
                        (value: any) => (retryState.interrupt === null ? value : retryInterruptPromise),
                        (error: any) => (retryState.interrupt === null ? Promise.reject(error) : retryInterruptPromise),
                      ),
                      retryInterruptPromise,
                      new Promise<never>(() => {
                        // 父级取消与截止走同一通道：父取消必须**立即**收尾，不等截止
                        if (exec.signal) {
                          if (exec.signal.aborted) {
                            closeRetry("abort", "已取消：实际耗时 " + (Date.now() - startedAt) + "ms（父级 abort）");
                            return;
                          }
                          const onParentAbort3 = (): void => {
                            closeRetry("abort", "已取消：实际耗时 " + (Date.now() - startedAt) + "ms（父级 abort）");
                          };
                          exec.signal.addEventListener("abort", onParentAbort3, { once: true });
                          retryState.abortOff = () => { try { exec.signal.removeEventListener("abort", onParentAbort3); } catch { /* 已释放 */ } };
                        }
                        timer2 = setTimeout(() => {
                          closeRetry("timeout", "超时：实际耗时 " + (Date.now() - startedAt) + "ms（预算 " + wallClockBudgetMs + "ms）");
                        }, remaining2);
                      }),
                    ]);
                    // 竞速正常返回 → 本 attempt 的唯一终态先落地，再读内容（迟到结算已被幂等挡住）
                    const stop2 = outcome2?.stopReason;
                    try {
                      retryState.finish(
                        stop2 === "completed" ? "completed"
                          : stop2 === "aborted" ? "aborted"
                            : stop2 === "timeout" ? "timeout" : "failed",
                        typeof stop2 === "string" ? stop2 : undefined,
                      );
                    } catch { /* 观测失败 */ }
                    if (outcome2?.stopReason === "completed") {
                      const retried = contentText(outcome2.output);
                      const recheck = validateContractText(retried, outputContract.schema);
                      if (recheck.ok) {
                        rawText = retried;
                        // 最终正文来自重写 attempt → 回执归属改指重写子会话
                        receiptChildId = typeof run2?.id === "string" && run2.id.length > 0 ? run2.id : receiptChildId;
                        // 就地抓快照：run2 在本 attempt 的 finally 里就被 dispose 了。
                        // 主通道是 run2 派发前安装的 session/event 观察器（rc.5 在 resolve(result) 前
                        // 就已释放子会话，活会话回读在这里同样不可靠）。
                        receiptCapture = captureRouteEpoch(ctx, exec?.agent, receiptChildId, run2?.routeObserver);
                        check = { ok: true };
                      } else {
                        check = recheck;
                      }
                    }
                  } catch (retryError) {
                    // abort / 超时 / 启动失败：按既有失败语义**保留首次结果**并标记违约，
                    // 不让契约重写的失败把整条结果降级成 error（首版输出对调用方仍有价值）。
                    const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
                    // 中断已由 closeRetry 收口（终态已落地）；其余异常在这里补本 attempt 的唯一终态
                    if (retryState.interrupt === null) {
                      try { retryState.finish?.("failed", retryMessage); } catch { /* 观测失败 */ }
                    }
                    ctx.logger?.warn?.(
                      "[cohub contract] " + taskId + " 契约重写未完成（按违约标记收口）："
                      + retryMessage,
                    );
                  } finally {
                    if (timer2) clearTimeout(timer2);
                    if (retryState.abortOff) { try { retryState.abortOff(); } catch { /* 已释放 */ } }
                    if (off2) off2();
                    // attempt 唯一的终态兜底（幂等）：中断 / spawn 抛错 / 宿主不结算，都在这里补一次，
                    // 绝不让重写 attempt 永久停在 running（旧实现从不调用 retryState.finish）。
                    try {
                      if (retryState.interrupt !== null) {
                        retryState.finish?.(retryState.interrupt.kind === "timeout" ? "timeout" : "aborted");
                      } else {
                        retryState.finish?.("failed", "契约重写未产生终态（兜底收尾）");
                      }
                    } catch { /* 观测失败 */ }
                    if (!ac2.signal.aborted) ac2.abort();
                    if (run2) { try { await run2.dispose?.(); } catch { /* 已释放 */ } }
                  }
                }
                if (!check.ok) {
                  contractViolated = true;
                  contractMark = "\n\n" + formatContractViolation(check.errors);
                  ctx.logger?.warn?.("[cohub contract] " + taskId + " 输出未满足契约（"
                    + outputContract.level + "）：" + check.errors.join("；"));
                }
              }
              // 真实完成时刻：闭包内 run.result settle 时就地记录的 timing.endedAt。
              // 契约重写耗时不计入（重写是收尾补救，不改变「首版子代理何时完成」这一事实）；
              // 兜底 Date.now() 只服务 result 未 settle 的异常路径，不参与正常计时。
              const endedAt = timing.endedAt ?? Date.now();
              // 办公室终态：真实完成（结算钩子已按 stopReason 分类，这里同值确认，幂等）。
              officeFinish?.("completed", "completed");
              pushBatchEvent(taskEvents, {
                taskId, phase: "completed", at: endedAt,
                detail: "stopReason: completed · 输出 " + rawText.length + " 字符"
                  + (contractViolated ? " · 契约违约" : ""),
              });
              resultEvents.push(taskEvents);
              // P1-3：每个任务结果先各自预算裁剪（超预算时落盘定位），之后才参与总串拼接
              // 改动 3 同款：按 skill 解析上限（现无分档特例，一律全局档；契约段仍优先保留）
              const resultText = await budgetSubagentResult(ctx, exec, rawText, {
                maxChars: Math.min(budget.batchTaskMaxChars, resolveSkillResultMaxChars(budget, skillName)),
                scope: "batch:task",
                label: taskId + ":" + skillTag,
                enabled: budget.enabled,
                toolName: "delegate_batch",
              });
              // 路由回执（批量前台成功）：按本 task 的 childId（重写成功则指向重写子会话）取快照。
              // 拼在预算裁剪之后、契约标记之前（与 delegate 同一位置纪律）。
              // 证据优先顺序：重写 attempt 就地快照 → 本 attempt 派发前的 session/event 观察器
              // → 尚存活会话的同步读（rc.5 上最后一条基本为空）。
              const completionReceipt = buildRouteReceipt({
                childId: receiptChildId,
                selected: proposalFromRoute(route),
                capture: receiptCapture ?? captureRouteEpoch(ctx, exec?.agent, receiptChildId, run?.routeObserver),
                // 整合接线 a：前台成功回执按最近一次派发的 dispatchId + attempt 入账（无控制表 taskId）。
                ...(officeDispatch?.dispatchId === undefined ? {} : { dispatchId: officeDispatch.dispatchId }),
                ...(officeDispatch?.attemptNo === undefined ? {} : { attempt: officeDispatch.attemptNo }),
              });
              recordRouteReceipt(config.routeReceipts, completionReceipt);
              // 严格正文契约激活时正文必须保持可解析：不追加文本尾段，回执只进结构化日志
              // （结果对象的 routeReceipt 字段照旧携带 —— 保留正文 ≠ 漏报）。
              let receiptText = "";
              if (completionReceipt !== undefined) {
                if (outputContract.level !== "off" && outputContract.schema !== undefined) {
                  ctx.logger?.info?.("[cohub route] " + taskId + " " + renderRouteReceiptLine(completionReceipt));
                } else {
                  receiptText = formatRouteReceipt(completionReceipt);
                }
              }
              results.push(withTiming({
                id: taskId,
                skill: skillTag,
                status: "completed",
                // 契约标记拼在预算裁剪之后（与 delegate 一致：放进被裁文本里会被切掉）
                result: resultText + receiptText + contractMark,
                ...degradeField(taskNotes),
                ...(contractViolated ? { contractViolated: true as const } : {}),
                ...(completionReceipt === undefined ? {} : { routeReceipt: completionReceipt }),
              }, startedAt, endedAt, runId));
            } else {
              // 同上：非 completed 的 stopReason 也取 result settle 时刻（timeout/abort 时兜底当前时刻）
              const endedAt = timing.endedAt ?? Date.now();
              // 办公室终态：按真实 stopReason 分类——宿主正常 resolve 的 "error" 绝不是 completed。
              const officeStop = outcome?.stopReason;
              officeFinish?.(
                officeStop === "aborted" ? "aborted" : officeStop === "timeout" ? "timeout" : "failed",
                typeof officeStop === "string" ? officeStop : undefined,
              );
              // 兜底取真实错误（与 delegate 同口径）：宿主把失败归一成 stopReason="error" 时
              // 不产出 diagnostic，只能从结算对象残留的 error/message/cause 剥壳取值。
              // 事件 detail 仍走 describeFailureDetail（单行化 + ≤200：事件流不塞长文）；
              // 用户可见的 error 字段改用**原文**（delegate-failure.ts）：不截断、不改写、保留换行。
              const residual = describeFailureDetail(outcome);
              const diag = typeof outcome?.diagnostic === "string" && outcome.diagnostic.length > 0
                ? outcome.diagnostic
                : (residual === undefined ? undefined : "subagent error: " + residual);
              const failure = await resolveFailureRawText({
                output: outcome?.output,
                diagnostic: outcome?.diagnostic,
                error: outcome,
                childSessionId: runId,
                reader: resolveSessionReader(ctx, exec?.agent),
                signal: exec?.signal,
                sanitize: maskSecrets,
              });
              // 打点：非 completed 的 stopReason（aborted / error / timeout…）也必须留痕
              pushBatchEvent(taskEvents, {
                taskId, phase: "failed", at: endedAt,
                detail: "stopReason: " + (outcome?.stopReason ?? "unknown") + (diag === undefined ? "" : " · " + diag),
              });
              resultEvents.push(taskEvents);
              // 路由回执（批量前台失败）：失败同样按 childId 归属，读不到就如实标 unconfirmed。
              const failureReceipt = buildRouteReceipt({
                childId: receiptChildId,
                selected: proposalFromRoute(route),
                capture: receiptCapture ?? captureRouteEpoch(ctx, exec?.agent, receiptChildId, run?.routeObserver),
                // 整合接线 a：前台失败回执同样按最近一次派发的 dispatchId + attempt 入账。
                ...(officeDispatch?.dispatchId === undefined ? {} : { dispatchId: officeDispatch.dispatchId }),
                ...(officeDispatch?.attemptNo === undefined ? {} : { attempt: officeDispatch.attemptNo }),
              });
              recordRouteReceipt(config.routeReceipts, failureReceipt);
              results.push(withTiming({
                id: taskId,
                skill: skillTag,
                status: "failed",
                // 人话错误 = 子会话最后可见原文（多行原样；失败状态由 status="failed" 表达，不伪装 completed）
                error: failure.text + formatRouteReceipt(failureReceipt),
                stopReason: outcome?.stopReason,
                ...(diag === undefined ? {} : { diagnostic: diag }),
                ...degradeField(taskNotes),
                ...(failureReceipt === undefined ? {} : { routeReceipt: failureReceipt }),
              }, startedAt, endedAt, runId));
            }
          } catch (e) {
            // 打点：超时 / 父级 abort / result 抛错都在这里收口——终态事件 + endedAt 一个都不能少。
            // result 自己 reject 时 timing.endedAt 已在 settle 那刻写好；超时/abort 没有 settle，
            // 回退当前时刻（与改动前一致）。错误文案里的「实际耗时」是超时发生那一瞬的实时值，
            // 语义本就正确，保持不动。
            const endedAt = timing.endedAt ?? Date.now();
            // 办公室终态收口（P6）：超时 / 父级取消在这里**先**结算，否则记录会永久停在 running
            //（result 永不 settle 时闭包内的结算钩子根本不会触发，等于向办公室编造「一直在跑」）。
            // 幂等：completed / 非 completed 已上报过的 attempt 由 finished 标志挡住，绝不覆盖首次终态。
            const interruptKind = (e as any)?.batchFailFast;
            officeFinish?.(
              interruptKind === "timeout" ? "timeout"
                : interruptKind === "abort" ? "aborted"
                  : (!ac.signal.aborted && exec.signal?.aborted !== true) ? "failed" : "aborted",
              interruptKind === "timeout" ? "超时"
                : interruptKind === "abort" ? "已取消（父级 abort）"
                  : undefined,
            );
            // 事件 detail 仍走 describeFailureDetail（单行化 + ≤200：事件流不塞长文）；
            // **用户可见的 error 用完整原文**——多行 / 长堆栈原样保留，只经 maskSecrets 脱敏，
            // 不单行化、不截断（`startsWith("超时")` 的超时归类仍用单行化后的 message，不受影响）。
            const rawMessage = e instanceof Error ? e.message : String(e);
            const message = describeFailureDetail(rawMessage) ?? rawMessage;
            // run.result **真的 reject**（宿主抛错）时，Error.message 可能只是宿主的一句概括，
            // 真正的公开原文在子会话最后事件 / 诊断 / 残留载荷里 → 与失败出口同一套优先级解析；
            // 唯一例外是上面 failFast 合成的中断错误：它的文案就是本次终止原因，不再被子会话旧内容替换。
            const failure = (e as any)?.batchFailFast !== undefined
              ? undefined
              : await resolveFailureRawText({
                error: e,
                childSessionId: runId,
                reader: resolveSessionReader(ctx, exec?.agent),
                signal: exec?.signal,
                sanitize: maskSecrets,
              });
            const fullMessage = failure === undefined ? maskSecrets(rawMessage) : failure.text;
            pushBatchEvent(taskEvents, {
              taskId, phase: message.startsWith("超时") ? "timeout" : "failed", at: endedAt, detail: message,
            });
            resultEvents.push(taskEvents);
            results.push(withTiming({
              id: taskId,
              skill: skillTag,
              status: "error",
              error: fullMessage,
              ...degradeField(taskNotes),
            }, startedAt, endedAt, runId));
          } finally {
            if (timer) clearTimeout(timer);
            for (const off of abortOffs) { try { off(); } catch { /* 可能已释放 */ } }
          }
        }
      } finally {
        // 统一清理所有 runs（safeDispose 幂等：超时/abort 分支已释放过的不再重复）
        for (const { safeDispose, ac, onExecAbort } of runs) {
          if (onExecAbort && exec.signal) {
            try { exec.signal.removeEventListener("abort", onExecAbort); } catch { /* 可能已释放 */ }
          }
          if (!ac.signal.aborted) ac.abort();
          safeDispose();
        }
      }

      // 批次计时终点：所有 task 均已 settle（成功/失败/超时/启动失败）后的时间点
      const batchElapsedMs = Date.now() - batchStartedAt;

      // 格式化输出
      const completed = results.filter(r => r.status === "completed");
      const failed = results.filter(r => r.status !== "completed");

      // 统计行：自报并行度与总耗时，让「到底并行没并行」当场可见。
      // **独立前置、不参与 result-budget 裁剪**：下方 output 才进 applyResultBudget，
      // 本行在裁剪完成后才拼到最终返回值最前面，因此任何裁剪路径都切不到它。
      const statsLine = `并发 ${tasks.length} 个子代理 · ${completed.length}/${tasks.length} 完成 · 总耗时 ${(batchElapsedMs / 1000).toFixed(1)}s\n\n`;

      const headerBlock = "--- delegate_batch 结果 ---\n"
        + `总计: ${results.length} 个任务 | 完成: ${completed.length} | 失败: ${failed.length}\n\n`;

      let completedBlock = "";
      if (completed.length > 0) {
        completedBlock += "## 已完成任务\n\n";
        for (const r of completed) {
          completedBlock += `### ${r.id} (${r.skill})\n${r.result}\n\n`;
        }
      }

      // 失败段**单独成块**：错误正文是用户唯一可见的终止原因，
      // 绝不能被「成功结果的总预算」裁掉（多任务成功时的目标就是吞掉长失败原文）。
      let failedBlock = "";
      if (failed.length > 0) {
        failedBlock += "## 失败/错误任务\n\n";
        for (const r of failed) {
          failedBlock += `### ${r.id} (${r.skill})\n`;
          failedBlock += `状态: ${r.status}\n`;
          if (r.error) failedBlock += `错误: ${r.error}\n`;
          if (r.stopReason) failedBlock += `stopReason: ${r.stopReason}\n`;
          if (r.diagnostic) failedBlock += `diagnostic: ${r.diagnostic}\n`;
          failedBlock += "\n";
        }
      }

      // P1-3：总预算**只裁「头部 + 成功段」**（**不落盘**——各任务全文已各自落盘，
      // 重复写盘只产生无用副本）；失败段在裁剪之后原样拼接，batchTotalMaxChars 再小也切不到错误原文。
      // 成功段的预算语义保持原样：整体超预算就按 applyResultBudget 单次裁剪并告警。
      let budgeted = headerBlock + completedBlock;
      if (budget.enabled && completedBlock.length > 0
        && (budgeted.length + failedBlock.length) > budget.batchTotalMaxChars) {
        const fullChars = budgeted.length + failedBlock.length;
        budgeted = applyResultBudget(budgeted, {
          maxChars: budget.batchTotalMaxChars,
          scope: "batch:total",
          label: "total",
          locatorFallback: "见各任务 locator",
        }).text;
        ctx?.logger?.warn?.(
          "[cohub budget] batch:total：拼装结果 " + fullChars + " 字符 ≈ " + approxTokens(fullChars)
          + " tokens 超过总预算 " + budget.batchTotalMaxChars
          + " 字符，已裁剪（仅裁头部+成功段，失败原文原样保留）；各任务全文见各自的 locator。仅告警，不阻断。",
        );
      }
      const output = budgeted + failedBlock;

      // 批量结果已成型，提醒主代理更新当前可用的任务面板。
      // 批4 入口瘦身：cohub 提醒默认停用（todoReminder=false → 不调 deferContext），由原生提醒接管；
      // nativeTakeover.todoReminder=true 时恢复旧行为。
      if (todoReminder) maybeDeferTodoNudge(exec);

      // task 时间线：与 degradeNotes 同策略——**在 applyResultBudget 之后**拼接
      //（timelineText 不进入 output，预算裁剪永远切不到它）；无耗时数据时返回空串，
      // 旧调用返回文本逐字不变（向后兼容）。
      const timelineText = renderTaskTimeline(results, resultEvents);

      // 降级提示合并：**逐任务**渲染（每任务独立 notes，不会互相覆盖），并在每个
      // what 前带 taskId，让「哪个任务降级了」在返回文本里可见。
      // 关键：本段拼在 statsLine + output **之后**，即 applyResultBudget 已裁剪完毕——
      // 因此 batchTotalMaxChars 再小也切不到它（若放进 output 内会被从尾部裁掉，
      // 等于把本次修复的静默降级缺陷原样搬到小预算场景）。
      // formatDegradeNotes 无降级时返回空串，故正常路径的返回文本逐字不变。
      const allNotes: DegradeNote[] = [];
      for (const { taskId, notes } of perTaskNotes) {
        // 回显归一：taskId 是调用方自由填写的字符串（schema 只声明 string），可能带换行、
        // 半角方括号或极长内容——不归一会破坏 `[...]` 提示结构与单行形态。
        // 只归一**提示里的回显**：task.id 的原始值在结果映射、`### ${r.id}` 正文等处不受影响。
        const echoTaskId = firstLineClamped(taskId, BATCH_TASK_ID_ECHO_MAX);
        for (const note of notes) {
          allNotes.push({ id: note.id, what: echoTaskId + " " + note.what, effect: note.effect, reason: note.reason });
        }
      }

      // 尾段有界：task 时间线与逐任务降级提示都在 applyResultBudget **之后**拼接（预算裁剪切
      // 不到它们，这正是它们不被裁掉的原因），代价是它们自己没有长度上界。这里补一档独立上限
      //（默认 4000 字符 ≥ 现有正常最坏值 → 正常路径逐字不变）；statsLine / output / 失败原文
      //（budgeted + failedBlock）不受影响。
      const trailer = timelineText + formatDegradeNotes(allNotes);
      const finalText = statsLine + output
        + (budget.enabled ? clipDiagnosticTrailer(trailer, budget.diagnosticTrailerMaxChars).text : trailer);

      // 结构化返回载荷的**顶层可选 events**：execute 仍返回字符串（output.schema=string，
      // 宿主 render 走 String(value)，返回对象会退化成 "[object Object]"），
      // 事件流经可选回调交给程序化调用方；没有该能力或回调抛错都静默跳过（观测不得打断回传）。
      const allEvents: BatchEvent[] = [];
      for (const evts of resultEvents) {
        for (const e of evts) allEvents.push(e);
      }
      if (allEvents.length > 0) {
        try {
          const envelope: DelegateBatchEnvelope = { text: finalText, results, events: allEvents };
          (exec as any)?.onBatchEvents?.(envelope);
        } catch { /* 观测失败不影响结果回传 */ }
      }

      return finalText;
    },
  });
}
