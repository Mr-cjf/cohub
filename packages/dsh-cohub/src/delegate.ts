import { evaluateInheritanceGate, shouldRetryWithoutPreset } from "./delegate-preset-gate.ts";
import { ContinuationToolPolicyStore, type ContinuationToolFilter, type PreparedContinuationToolPolicy } from "./continuation-tool-policy.ts";
// dsh-port/src/delegate.ts —— 专职代理委派工具（核心）
// 按 skill 名路由到配置的 provider/model，并自动注入该 skill 的精简指令（brief）后 spawn 子代理。
// 子代理不继承父上下文，因此 prompt 必须自包含（skill 精简指令 + 执行器环境契约（可选）+ 用户具体任务）。
//
// P3-1（N2 停滞检测器）：可选的运行期观测器（默认关闭）。通过全局事件总线 ctx.on("session/event")
// 按 session.id === run.id 归属子代理事件，从噪声观测（S1 连续同类错误 / S2 无结果空转 /
// S3 纯推理无动作 / S4 重复调用循环）在线估计「停滞」，提前中止并复用 P1 的重试/续跑机制。
// 跨环境三态：
//   探测 —— 事件总线可用性（ctx.on 缺失自动降级关闭，维持现状）；
//   配置 —— delegateRetry.stall.* 全部默认保守（enabled=false，阈值宽）；
//   降级 —— 无事件源 / 无 abort 通道时维持现状（最终超时兜底）。
//
// P3-2（N1 环境契约持久化）：可选的「一次学习、持续使用」。delegate 运行中从 session/event
// 总线观测环境契约类错误（tool/result），同一归一化签名累计 ≥ confirmCount（缺省 2）即把
// 环境事实缓存到 dshHomePath("cohub", "env-signatures.json")（插件自管，不依赖 settings）；
// 下次 spawn 命中缓存（指纹一致 + TTL 内）→ 用确定性契约文本前馈注入，跳过探针。
// 优先级：delegateEnvContract.text（P1 手工覆盖）> manual 的 Config contract > 命中缓存
// > DEFAULT_ENV_CONTRACT（探针式）；use="off" 不读不写；读写失败静默降级，行为不劣化。
import { defineTool } from "@deepseek-ai/dsh-tools";
import { clipUtf8Bytes, formatBackgroundSubmittedNotice, utf8ByteLength } from "./background-notice.ts";
// 任务 #4：把交接接入单发 delegate（复用任务 #1 的交接框架：同源指令文本、摘要生成器、协调器服务名）。
import {
  COHUB_BACKGROUND_HANDOFF_SERVICE,
  DEFAULT_VERDICT_BUDGET_MS,
  TERMINAL_HANDOFF_SUMMARY_BYTES,
  buildHandoffSummary,
  formatHandoffInstruction,
  registerSuspendedRunRelease,
  releaseSuspendedRun,
  sanitizeHandoffText,
  type BackgroundHandoffHub,
  type HandoffRecord,
} from "./background-handoff.ts";
import {
  buildRouteReceipt,
  captureRouteEpoch,
  formatRouteReceipt,
  proposalFromRoute,
  recordRouteReceipt,
  renderRouteReceiptLine,
  RouteEpochObserver,
  type RouteCapture,
  type RouteReceipt,
  type RouteReceiptSink,
} from "./route-receipt.ts";
import { COHUB_SKILLS, type CoHubSkill } from "./skills.ts";
import {
  allowsPresetInheritance,
  classifyParentComposition,
  describeRoleNotAllowed,
  isReadOnlyTier,
  isReadOnlyTierPresetId,
  isRoleAllowed,
  policyFromRole,
  presetForTier,
  resolveRolePolicy,
  resolveSkillSnapshot,
  resolveTeamFilter,
  resolveTier,
  TIER_TOOLS,
  type CustomRoleConfig,
  type ParentComposition,
  type EffectiveRolePolicy,
  type ResolvedRole,
  type RoleOverride,
  type SkillSnapshot,
  type TeamConfig,
  type TeamFilterConfig,
  type Tier,
} from "./roles.ts";
import { EnvSignatureLearner, envFingerprint, normalizeErrorSignature, pickEnvContractText, readEnvSignatures, writeEnvSignatures, type EnvContractFacts, type EnvFingerprint, type EnvSignaturesConfig } from "./env-signatures.ts";
import { contentText } from "./text-utils.ts";
import { formatTruncatedFailureFooter, isTruncatedStopReason, MAX_TOKENS_STOP_REASON } from "./stop-reason.ts";
import {
  buildDeliverableChunkProtocol,
  collectDeliverableParts,
  deliverablePromptDigest,
  formatDeliverableReceiptLine,
  resolveDeliverableWorkspace,
  writeDeliverable,
  type DeliverableInfo,
} from "./deliverable.ts";
import { WALL_CLOCK_BUDGET_MS } from "./shared/constants.ts";
import {
  applyResultBudget,
  approxTokens,
  budgetResultWithSpill,
  clipDiagnosticTrailer,
  resolveResultBudget,
  resolveSkillResultMaxChars,
  spillFullText,
  type ResultBudgetConfig,
} from "./result-budget.ts";
import {
  BackgroundResultError,
  createBackgroundResultRefFromSpill,
  createInlineBackgroundResultRef,
  type BackgroundResultRef,
} from "./background-result.ts";
import { maybeDeferTodoNudge } from "./todo-nudge.ts";
// 批4 入口瘦身：待办提醒默认停用（原生提醒接管），由 nativeTakeover.todoReminder 开关恢复。
import { resolveNativeTakeover } from "./native-takeover.ts";
import { assertDualActivationSpec, describeActivationContractError } from "./contract-probe.ts";
import { resolveRootSessionId } from "./review-collector.ts";
import type { OfficeRunModel } from "./run-model.ts";
import { cleanModelToken } from "./run-model.ts";
// 内核生命周期服务（T2）：dispatchId 生成器与事件服务同源；delegate 不再依赖办公室模块。
import { nextDispatchId } from "./lifecycle.ts";
// 批2：后台任务控制表 + 统一后台判定（delegate / delegate_batch 共用）。
import {
  decideBackgroundMode,
  getFallbackBackgroundRegistry,
  isCancelRequested,
  type BackgroundTaskDraft,
  type BackgroundTasksService,
} from "./background-tasks.ts";
import {
  resolveOutputContract,
  describeContractForPrompt,
  validateContractText,
  formatContractViolation,
  type OutputContractLevel,
  type OutputContractSchema,
} from "./output-contract.ts";
import { buildGraphifyGuidanceBlock } from "./graphify-guidance.ts";
// 失败「原文回传」单一出口（前台 / 批量 / 后台 job 共用）：见 delegate-failure.ts
import { resolveFailureRawText, resolveSessionReader, failureAbortedText } from "./delegate-failure.ts";

/** 单个 skill 的路由配置（来自组合层 cordis.patch.yml 或 DSH settings 的 cohub.skills） */
export interface SkillRouteConfig {
  name: string;
  provider?: string;
  model?: string;
  maxTokens?: number;
  /** 推理强度（DSH ReasoningEffortId，adapter 拥有的不透明字符串：low/medium/high/...）。
   *  合法取值由「该 provider+model 的模型目录」决定；空串/缺省 = 不覆盖。 */
  reasoningEffort?: string;
  /**
   * 输出契约启用等级（波2b 新增，缺省 off）。
   *
   * 契约本体（12 角色的 JSON Schema 子集）定义在 `src/output-contract.ts`；本字段只承载
   * 「该路由要不要启用」：off=不注入不校验（默认，行为与旧版一致）／lite=注入+校验+标记违约／
   * strict=注入+校验+违约重写一次。
   *
   * 透传路径：index.ts 的 SkillRoute（z.union 可选字段）→ Config.skills →
   * {@link resolveSkillAndRoute} 返回的 route 对象上（本波不新增任何消费方，故零行为变化）。
   */
  outputContract?: OutputContractLevel;
}

/** 委派工具运行时路由源：返回当前生效的 skill 路由表 */
export type SkillRouteSource = () => SkillRouteConfig[];

/** N2 停滞检测配置（P3-1）：默认关闭（保守），跨环境三态（探测/配置/降级） */
export interface StallDetectorConfig {
  enabled?: boolean;
  consecutiveErrors?: number;
  idleMs?: number;
  reasoningWithoutAction?: number;
  loopCount?: number;
  graceMs?: number;
  recoverable?: boolean;
  /**
   * 降级为「只告警不中止」的信号档位：只认 S2（无结果空转）/ S3（纯推理无动作）。
   * S1（连续同类错误）与 S4（重复调用循环）恒为致命档，不提供开关。
   * 缺省 `["S2","S3"]`；显式空数组 = 全部保留杀戮权（退回改动前的旧行为）。
   */
  advisorySignals?: readonly string[];
  /**
   * 告警升级上限（毫秒）：告警档持续满足条件超过它 → 升级为中止。
   * 单体 delegate 的 `wallClockBudgetMs` 只在 delegate_batch 生效（delegate 内仅打日志），
   * 没有这层上限时「不杀」会让一个子代理无限静默挂着。缺省 = `idleMs × 2`。
   */
  advisoryMaxMs?: number;
  /** 内部：判定检查间隔（毫秒），非 schema 字段（测试/低延迟部署可覆盖；缺省 1000） */
  checkIntervalMs?: number;
}

/** 停滞触发时回传给调用者的结构化信息（进入 error.cause.stall / 重试 prompt 停滞诊断） */
export interface StallInfo {
  signals: string[];
  diagnostics: string;
  /** true = 这是 advisory 告警（未中止）；省略 = 中止触发（与改动前逐字兼容） */
  advisory?: boolean;
  /** true = 由 advisory 告警超上限升级而来的中止（S2/S3 的兜底路径） */
  escalated?: boolean;
}

/**
 * advisory 档位归一：只认 S2/S3（其余值忽略，大小写与空白不敏感）。
 * 省略（undefined/null）→ 默认 `["S2","S3"]`；显式给出但过滤后为空 → `[]`（= 全部保留杀戮权）。
 * 注意不用 `||` 兜底：`[]` 是用户明确表达的「退回旧行为」，不能被默认值覆盖。
 */
export function normalizeAdvisorySignals(value: unknown): string[] {
  if (value === undefined || value === null) return ["S2", "S3"];
  const raw = Array.isArray(value) ? value : [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const sig = item.trim().toUpperCase();
    if ((sig === "S2" || sig === "S3") && !out.includes(sig)) out.push(sig);
  }
  return out;
}

/**
 * 一次 delegate attempt 的观测记录（P4）：每次 attempt 结束（成功/失败/超时/中止）上报一次。
 * 字段是 `AttemptRecord`（review-types.ts）的子集/兼容视图：skill+attempt(1-based)+
 * childSessionId+startedAt+endedAt 可直接对照；outcome 为其自由文本 outcome 的枚举化版本。
 */
export interface DelegateAttemptRecord {
  skill: string;
  /** 1-based 第几次尝试（= 循环内 attempt 索引 + 1）。 */
  attempt: number;
  /** 子会话 id；成功路径为 run.id（契约上等于子会话 session.id），拿不到时为空串。 */
  childSessionId: string;
  startedAt: number;
  endedAt: number;
  outcome: "completed" | "failed" | "timeout" | "aborted";
  stopReason?: string;
  /** 本次派发的唯一标识：observer 用它精确对齐 start/bind/finish，不按 skill+attempt 匹配。 */
  dispatchId?: string;
  /** 根会话（有血缘证据时上溯到真根）；未带时由 observer 兜底。 */
  rootSessionId?: string;
  /** 真实解析到的团队 id（未配置团队时 undefined）。 */
  teamId?: string;
  /** 本次派发实际交给 startActivation 的模型身份（只读元数据）。 */
  model?: OfficeRunModel;
}
/** attempt 起点记录（P6 办公室）：spawn 之前就产生，用于显示 starting。 */
export interface DelegateAttemptStartRecord {
  skill: string;
  attempt: number;
  rootSessionId: string;
  parentSessionId: string;
  /** 已有任务短标题（角色名/调用方给的短标题），不承载完整 prompt。 */
  task: string;
  startedAt: number;
  /** 本次派发的唯一标识（start / bind / finish 共用同一个）。 */
  dispatchId?: string;
  /** 真实解析到的团队 id。 */
  teamId?: string;
  /** 本次派发实际交给 startActivation 的模型身份（只读元数据，五个字段封顶）。 */
  model?: OfficeRunModel;
}

/**
 * 把「本次真的交给 startActivation 的 spec.agentOptions」翻译成 run.model 只读元数据。
 *
 * 取值纪律：
 * - 只取 `provider` / `model` 两个身份字段——绝不含 endpoint / API key / token / 完整配置；
 * - `source`：给出模型 id（`agentOptions.model`）才算 `activation`；没有 id 就是
 *   `inherited-unresolved`（模型继承父会话，具体 id 本包解析不出来，绝不编造）；
 * - `fallback: "catalog"`：仅当路由没配 model、实际用了 provider 目录首选模型时才标
 *   （没有 provider 目录回退就不可能出现 model 字段，所以这就是唯一的证据口径）；
 * - `inference: "unknown"`：宿主对最终推理是否再降级 / 别名转接，本包无从证实。
 *
 * provider 未注册（路由整条作废）时 buildAgentOptions 返回 undefined，
 * 这里自然落到 `inherited-unresolved` —— 与真实派发行为一致。
 */
export function resolveActivationModel(
  agentOptions: Record<string, unknown> | undefined,
  route?: SkillRouteConfig,
): OfficeRunModel {
  const provider = cleanModelToken(agentOptions?.provider);
  const id = cleanModelToken(agentOptions?.model);
  if (id === undefined) {
    return provider === undefined
      ? { source: "inherited-unresolved", inference: "unknown" }
      : { provider, source: "inherited-unresolved", inference: "unknown" };
  }
  const model: OfficeRunModel = { source: "activation", inference: "unknown" };
  if (provider !== undefined) model.provider = provider;
  model.id = id;
  if (cleanModelToken(route?.model) === undefined) model.fallback = "catalog";
  return model;
}
/** 绑定真实子会话 id 的时刻（startActivation 回执后）。 */
export interface DelegateAttemptBindRecord {
  skill: string;
  attempt: number;
  childSessionId: string;
  /** 与 onAttemptStart 同一个 dispatchId。 */
  dispatchId?: string;
}
/** 可选观测者：不传 = 完全零行为变化（所有调用点仅在非空时才执行）。 */
export interface DelegateObserver {
  onAttempt?(r: DelegateAttemptRecord): void;
  /** 派发开始（spawn 前）；缺省 = 零行为变化。 */
  onAttemptStart?(r: DelegateAttemptStartRecord): void;
  /** 拿到真实 childSessionId 的时刻；缺省 = 零行为变化。 */
  onAttemptBind?(r: DelegateAttemptBindRecord): void;
  /** 观测者默认团队 id（真实团队应随事件 record.teamId 传入；缺省 undefined = 无团队）。 */
  teamId?: string;
}

/**
 * 本次派发的唯一 dispatchId 生成器已迁至内核生命周期服务模块（./lifecycle.ts，T2）：
 * 模块级单调序号 + 时间戳，observer 用它精确定位记录，不依赖用户 task.id 或 (skill, attempt) 顺序。
 * 保留旧名 nextOfficeDispatchId 的再导出，既有调用方（delegate_batch.ts / 测试）零变化。
 */
export { nextDispatchId, nextOfficeDispatchId } from "./lifecycle.ts";

/**
 * 根会话判定：有 header.parentSession 血缘证据时上溯到真根（复用 review-collector 的共用判定），
 * 拿不到证据就停在调用会话本身——绝不把「未经验证的父 id」直接当根。
 */
export function resolveOfficeRootSessionId(parent: any): string {
  const session = parent?.session;
  const selfId = String(session?.header?.id ?? "");
  if (selfId === "") return "";
  return resolveRootSessionId(selfId, (id) => {
    if (id !== selfId) return null;
    const up = session?.header?.parentSession;
    return typeof up === "string" && up.length > 0 ? up : null;
  });
}

/** 委派工具配置（来自插件 Config 的 delegateEnvContract / delegateRetry；未配置时用内置保守默认） */
export interface DelegateConfig {
  /** P6（办公室）观测者：宿主注入；缺省 = 完全零行为变化。 */
  observer?: DelegateObserver;
  /** P1-1 执行器环境契约注入：默认开、可关闭、文本可覆盖 */
  delegateEnvContract?: {
    enabled?: boolean;
    text?: string;
  };
  /** P1-2 中止/失败自动重试：默认不重试（maxRetries=0），保持现状 */
  delegateRetry?: {
    maxRetries?: number;
    retryDelayMs?: number;
    retryableReasons?: string[];
    /** P3-1 N2 停滞检测：默认关闭 */
    stall?: StallDetectorConfig;
  };
  /** P3-2（N1）环境契约持久化：默认 auto（无缓存时行为不变，回退探针式） */
  envSignatures?: EnvSignaturesConfig;
  /** P3-3（N3）调度参数：maxParallelBatch / wallClockBudgetMs（settings 优先，config 为 fallback） */
  schedule?: {
    maxParallelBatch?: number;
    wallClockBudgetMs?: number;
  };
  /** 子代理结果预算（P1-3）：契约保留 + 预算裁剪 + 落盘定位；缺省值即生效 */
  resultBudget?: ResultBudgetConfig;
  /** P1-1 子代理工具表裁剪：默认开启（deny 减法，按角色裁剪；失败自动回退全量工具） */
  toolFilter?: {
    enabled?: boolean;
  };
  /** 子代理独立精简 preset（按 skill 映射 readonly / write 两个内置 preset）：
   *  默认开启。关闭后子代理回到「继承父 preset」的旧行为（人设与工具表全量继承）。
   *  preset 缺失 / 挂载失败时**不再降级继承父 preset**：继承会把父组合原样复制给子代理，
   *  纯调度父代理因此派出一个没有 read/write/edit/shell 的残废子代理（反之则越权多给全量工具），
   *  故一律 fail-closed 终止本次派发（见 {@link PresetUnavailableError}）。 */
  delegateSubagentPreset?: {
    enabled?: boolean;
  };
  /** 用户自定义团队角色（Config.customRoles 透传）：与内置角色走同一条解析路径——
   *  技能查表、档位 → preset、工具裁剪、提示词注入全部一致。缺省 = 仅内置角色。 */
  customRoles?: readonly CustomRoleConfig[];
  /** 内置角色的字段级覆盖（Config.roleOverrides 透传）：可把只读角色改写成写类档位、或反过来。
   *  档位解析与提示词注入必须用**合并后**的同一份结果，故两者一起传给快照。缺省 = 全部沿用内置。 */
  roleOverrides?: readonly RoleOverride[];
  /** 被禁用的角色名（可选配置渠道）：命中时错误文案区分「存在但被禁用」与「不存在」。 */
  disabledSkills?: readonly string[];
  /** 全部团队（Config.teams 透传）：与 activeTeam 一起决定「当前能派哪些角色」。
   *  缺省 / activeTeam 为空 → 不限制（全部角色可用，行为与接线前逐字一致）。 */
  teams?: readonly TeamConfig[];
  /** 当前团队 id（Config.activeTeam 透传）：空串 = 不限制；指向不存在的团队同样视为不限制。 */
  activeTeam?: string;
  // 0.17.0：原 delegateBackground（enabled/defaultFor）已移除。后台委派为固定默认：
  // delegate 省略 background 即后台提交；显式 background:false 仍前台内联。配置里残留的 delegateBackground 不再读取。
  // 后台语义：delegate 把这次运行注册为 DSH 后台 job 并立即返回 jobId；
  // 主代理默认等完成通知（完成通知与空闲唤醒由宿主及其配置决定，不承诺次数），
  // 需要正文时非阻塞 job_output 读一次，显式阻塞依赖才 wait: true。等待期间可并行推进其他工作。
  // jobs 服务不可用 / start() 拒绝且运行体尚未启动时，安全回退前台同步（见 ⑦b 注释）。
  /** 批2：后台任务控制表（index.ts 注入；独立于 office/observer）。缺省时工具自建一个本地实例。 */
  backgroundTasks?: BackgroundTasksService;
  /** 整合接线 a：路由回执台账（index.ts 注入 cohubRouteReceipts 服务；缺省时只产出回执不入账）。
   *  记账失败/缺失绝不影响派发结果 —— 台账是观测设施。 */
  routeReceipts?: RouteReceiptSink;
  /** 批4 入口瘦身恢复开关（index.ts 透传 nativeTakeover 归一值；settings 现读优先、config 兜底）。
   *  缺省 → 三键全 false = 原生能力接管：cohub 的 todo-nudge 等自有入口默认停用，避免双提醒。 */
  nativeTakeover?: unknown;
  /** DSH Agent Teams 共享任务桥接（index.ts 注入；缺省 = 不创建共享任务，行为与接线前一致）。 */
  teamTasks?: import("./team-tasks.ts").DelegateTeamTasksBridge;
}

/**
 * 并行工具纪律（注入 persona，进 system prompt）。
 * 依据 DSH agent loop 的 fail-closed 并发判定：只有显式声明 isConcurrencySafe 的工具才并发。
 * 硬约束：不得出现双花括号（persona 走 strict 插值，花括号会触发解析问题）；长度克制（每轮都在 system prompt 里）。
 */
export const PARALLEL_TOOL_DISCIPLINE =
  "【并行工具纪律】① 同一条消息内一次性发起全部独立只读查询，不要发一个等一个。"
  + "② 真并发的只读工具：read、read_image、web_search、web_fetch、subagent。"
  + "注意 glob、grep 虽然只读但不可并发（会被串行执行），别指望它们并行。"
  + "③ 可并发调用必须连续相邻，中间不要插 bash、edit、write、grep 等串行调用，"
  + "否则其后调用另起一组、并发度归零（[read, bash, read] 并发度=1，[read, read, read, bash] 并发度=3）。"
  + "④ 不要依赖平台真并发：需要 N 个互不依赖的子任务时，优先用 delegate_batch"
  + "（内部 Promise.allSettled，不依赖 agent loop 调度；该工具可用时）。";

/**
 * 解析本次派发使用的**实时**角色表（customRoles / roleOverrides）。
 *
 * 单一出口：`createDelegateTool` / `createDelegateBatchTool` 每次 execute 只调一次，
 * 单发、前台批量、后台批量都从这同一份结果继续往下走，避免三条路径各自读静态 config 而分叉。
 *
 * 读法优先级（缺一不可）：
 *   1. `settingsNow.customRoles` / `settingsNow.roleOverrides` —— 插件 `currentSettings()`
 *      每次 execute 现读的 volatile 快照（与 schedule / teams 同一出口，热改即生效）；
 *   2. 静态 `config.customRoles` / `config.roleOverrides` —— 注册时 `readVolatile` 的快照值，
 *      兼容不传 getSettings 的既有调用方（行为与改动前逐字一致）；
 *   3. 逐字段回落：某一层只覆盖其中一个字段时，另一个继续往下一层取。
 *
 * **空数组是有效值**：`[]` 表示「用户清空了自定义角色 / 覆盖表」，必须原样使用；
 * 只有 `undefined` / `null`（字段根本不存在）才回落下一层 —— 用 `??` 而不是 `||`。
 */
export function resolveRoleTables(config?: DelegateConfig, settingsNow?: any): {
  customRoles: readonly CustomRoleConfig[] | undefined;
  roleOverrides: readonly RoleOverride[] | undefined;
} {
  return {
    customRoles: settingsNow?.customRoles ?? config?.customRoles,
    roleOverrides: settingsNow?.roleOverrides ?? config?.roleOverrides,
  };
}

/** delegate 委派时注入子代理的统一 persona 文本 */
export const DELEGATE_PERSONA = "你是被委派的专职代理：严格遵循任务消息中的角色定义、关键约束、输出格式与工具指令，并完成末尾的具体任务。"
  + "你的首条用户消息（下方任务书）已含 `--- 你的具体任务 ---` 分隔符，即身份判据成立：不要调用 skill 工具加载 co-orchestrator 技能——技能指令已由 brief 注入。"
  + PARALLEL_TOOL_DISCIPLINE;

/**
 * 启动提示里的「交接约定」段（任务 #4）：让子代理**一开始就知道**被要求交接时要按五项交代。
 * 措辞与 formatHandoffInstruction 同源——直接取同一份五项清单行（同一函数输出按序号过滤），
 * 不另造一套模板；显式声明「只是格式预告，不是停机指令」，避免子代理误以为此刻就要停下。
 */
const HANDOFF_FORMAT_ITEMS: string = (() => {
  const sample = formatHandoffInstruction({ handoffId: "（交接号以请求为准）", reason: "（原因以请求为准）" });
  return sample.split("\n").filter((line) => /^[1-5]\. /.test(line)).join("\n");
})();

export const DELEGATE_HANDOFF_GUIDE = "\n\n--- 交接约定（收到【cohub 交接请求】时按此回报） ---\n\n"
  + "运行中若收到以【cohub 交接请求】开头、带交接号的消息，表示主代理要你立即交代现场："
  + "先停下新操作，不要重跑或继续原工作，也不要再修改文件；只依据已经发生的事实，"
  + "按下面五项简短回报当前情况，回复首行原样带上该交接号，写完五项后停下等待主代理裁决：\n"
  + HANDOFF_FORMAT_ITEMS
  + "\n要求：只要事实，简短直接；不要贴完整参数、文件内容、凭据或内部推理。"
  + "\n（本段只是格式预告，不是停机指令；没有收到交接请求时无需动作。）";

/** 子代理 spawn transport 名（非 LLM provider；别跟 agentOptions.provider 搞混） */
export const DEFAULT_SPAWN_TRANSPORT = "spawn";

/** 统一入口返回的运行句柄（由 startActivation 回执的 childId 归一而来） */
export interface SubagentRunHandle {
  id: string;
  result: Promise<any>;
  dispose: () => Promise<void>;
  /**
   * 派发前安装的路由观察器（{@link RouteEpochObserver}）：它在 `startActivation` **之前**订阅
   * `session/event`，因此能在 rc.5「result 之前自动释放子会话」的时序下仍然拿到本次 owned child
   * 自己产生的 request/header 快照。宿主无事件总线时为 undefined（调用方回退活会话读）。
   * 生命周期跟随 `dispose()`：dispose 时退订并清表。
   */
  routeObserver?: RouteEpochObserver;
}

// ── P1-1 子代理工具表裁剪 ────────────────────────────────────────────────
//
// 每请求约 75 个工具 schema（native 42 个 ≈ 9,014 tokens）被子代理无差别继承，
// 而窄权限代理用不到 shell（pwsh/bash）、任何子代理也不该再往下委派。
//
// 机制（cohub 自建）：0.2.2-rc.1 的 SubagentStartRequest 已不含 toolFilter，
// startActivation 的 composition 也只组装 { agentPreset }，request 里没有可透传的
// 裁剪通道。真正生效靠 applyChildToolFilterDirectly 在 child 发布后自行对子 scope
// 施加 tools.restrict()——时序在首次请求之前，因此不污染父代理工具表，
// 也不存在「先看见再被撤掉」的空窗。
//
// 策略：deny 减法，不用 allow 白名单。
//   - allow 会连带裁掉 todo_write / skill / list_agents / job_* / read_image 等
//     角色实际依赖的工具，漏一项就断链；deny 漏一项只是「没裁到」。
//   - restrict() 对未知名字是 loud 报错（unknown global tool），allow 拼错与 deny
//     拼错代价相同，但 allow 漏项是静默缺能力，deny 漏项无害。
//
// 硬约束：restrict() 只认**已挂载的全局工具精确名**。MCP 工具（mcp__github__*）、
// taskboard_* 以及本部署未挂载的工具一律不写；平台条件与 preset 的 disabled
// 表达式保持一致（tool-bash 仅非 win32 / tool-pwsh 仅 win32），否则换个平台
// 就是「未知名字 → 整个委派失败」。
//
// 档位化（批次 2）：三张手写表（只读 / 写类 / 通用）已上提到 roles.ts 的 TIER_TOOLS，
// 本文件只保留「未知名字」的兜底表。裁剪由 skill 名经 resolveTier → TIER_TOOLS[tier] 派生，
// 内置角色与自定义角色同一条路径。

/** 通用裁剪（所有角色都加）：与本职无关的交互 / 目标循环 / 多媒体工具 */
const UNIVERSAL_DENY: readonly string[] = [
  "ask_user_question",
  "create_goal",
  "update_goal",
  "get_goal",
  "weather",
  "video_search",
];

/**
 * 未提供 skill（缺字段 / 空串 / 纯空白）时的兜底代理名。
 *
 * 实测事故：某次 delegate_batch 调用的某个 task 漏传 skill，原始 undefined 直接流进了
 * descriptor label（产出 `delegate_batch:xxx:undefined`）、preset 解析（拿到 undefined =
 * 不挂子代理 preset）与工具裁剪（退化成通用 deny 表）。schema 改成必填是第一道防线，
 * 这里是第二道：任何绕过校验的旧调用 / 手写 args 都兜底到 co-fixer（修复类任务最常见）。
 */
export const DEFAULT_FALLBACK_SKILL = "co-fixer";

/**
 * 按 skill 名解析子代理工具裁剪 filter（deny 减法）。
 *
 * 档位化：base 表不再按「只读 / 写类」两个手写 Set 查，而是
 * `resolveTier(skillName, customRoles)` → `TIER_TOOLS[tier]`（唯一映射源 roles.ts）。
 * 未知名字（不在内置表也不在自定义表）仍只裁通用项——宁可少裁，不可炸链。
 *
 * fail-soft：任何构造异常都退回 undefined（= 全量工具，与改造前行为一致），
 * 只留一行 warn——裁剪是省 token 的优化，绝不能成为委派失败的来源。
 *
 * @param skillName - 规范化后的 skill 名（如 co-fixer / 自定义角色名）。
 * @param enabled - 总开关（Config.toolFilter.enabled，默认 true）。
 * @param logger - 可选日志器（仅用于 warn）。
 * @param customRoles - 自定义角色表（其 tier 覆盖内置）；缺省 = 仅内置角色。
 * @param roleOverrides - 内置角色字段级覆盖表（tier / tools）；缺省 = 无覆盖。
 * @param policy - 调用方已解析的有效判定（与 preset 读同一份）；缺省 = 本函数自行解析。
 * @returns filter；undefined 表示不裁剪。
 */
export function resolveSkillToolFilter(
  skillName: string | undefined,
  enabled = true,
  logger?: { warn?: (...args: unknown[]) => void },
  customRoles?: readonly CustomRoleConfig[],
  roleOverrides?: readonly RoleOverride[],
  policy?: EffectiveRolePolicy,
): { deny: string[] } | undefined {
  if (!enabled) return undefined;
  try {
    const key = (skillName ?? "").trim();
    // co-orchestrator 本身是委派发起方，被委派时保留全部工具；名字不在已知表里
    // （拼错 / 新增 skill）时只裁通用项——宁可少裁，不可炸链。
    if (key === "co-orchestrator") return undefined;
    // 单一有效判定：调用方传入的那份 policy 优先（与 preset 同源）；否则自行解析
    // （customRoles + roleOverrides 一起看；tools-only 角色按显式工具集收紧到只读档）。
    const effective = policy ?? resolveRolePolicy(key, { customRoles, roleOverrides });
    const base = effective.tier === null ? UNIVERSAL_DENY : TIER_TOOLS[effective.tier].deny;
    const deny = [...new Set<string>([...base, ...UNIVERSAL_DENY])];
    return deny.length > 0 ? { deny } : undefined;
  } catch (error) {
    logger?.warn?.("[cohub toolfilter] 构造子代理工具裁剪失败，已回退全量工具："
      + (error instanceof Error ? error.message : String(error)));
    return undefined;
  }
}

// ── 子代理独立精简 preset ────────────────────────────────────────────────
//
// 根因（实测）：此前子代理完整继承父 preset co-orchestrator —— 每个子代理都背着一份
// 「你是主调度者、绝不亲自操作文件」的 persona（≈2.4k tokens/子代理白烧），工具表里还
// 带着 delegate / delegate_batch / subagent / subagent_fork / workflow 等委派类工具。
//
// 修法：DSH 0.2.1 的 SubagentStartRequest.agentPreset 是一等字段，child 创建时
// `presets.mount(childCtx, id)`（dsh-subagent lib/types/child-agent.js applyChildComposition），
// 官方 dsh-tool-subagent 的 Config.agentPreset 走的就是这条路。cohub 自己构造 request，
// 因此直接传 id 即可，无需 allowlist。两个 preset 随包安装在 ~/.dsh/.agent-presets/。

/** 只读子代理 preset（包内 presets/cohub-subagent-readonly；由 preset-runtime 运行时注册） */
export const SUBAGENT_READONLY_PRESET = "cohub-subagent-readonly";

/** 实施类子代理 preset（包内 presets/cohub-subagent-write；由 preset-runtime 运行时注册） */
export const SUBAGENT_WRITE_PRESET = "cohub-subagent-write";

/**
 * cordis 档位仍需独立 preset：它提供 `tool-cordis` 类工具，父组合里没有，
 * 而 restrict 只能做减法（补不出工具）→ 无法用「继承父组合 + 裁剪」实现。
 */
export const CORDIS_PRESET = "cohub-cordis-executor";

/**
 * 按 skill 名解析子代理应挂载的独立 preset id。
 *
 * **本批语义（每个档位子代理挂自己的预设）**：
 *   - 除 `co-orchestrator` 外，一律 `presetForTier(resolveTier(...))` ——
 *     ro → cohub-subagent-readonly、ro-net → cohub-subagent-readonly-net、
 *     rw → cohub-subagent-write、rw-shell → cohub-subagent-write-shell、
 *     cordis → cohub-cordis-executor。
 *     子代理因此拿到「专职子代理」persona 与刚好够用的工具面。
 *   - `co-orchestrator` 是委派发起方，被委派时返回 undefined：继承父组合、不裁剪、不挂 preset。
 *   - 空名 / 未知角色：resolveTier 返回 null，按 `rw-shell` 兜底（与历史「未知 skill → 写类」一致）。
 *
 * 为什么必须挂档位预设（0.13.13 的回归教训）：0.13.13 曾让档位子代理改走「继承父组合 +
 * spawn 后 tools.restrict 裁剪」以省掉 4 份组合的维护。但 restrict 只做工具减法，**裁不掉
 * persona**——子代理继承了父（co-orchestrator / 团队队长）的「主调度者……绝不亲自调用任何
 * 文件/代码读写与执行工具」人格，且 system prompt 优先级高于任务书，于是子代理自认纯调度者、
 * 拒绝读写文件。故恢复每档一个独立预设；restrict 仍保留为第二层保险（fail-closed 不动）。
 *
 * @param skillName - 规范化后的 skill 名（如 co-fixer / 自定义角色名）。
 * @param enabled - 总开关（Config.delegateSubagentPreset.enabled，默认 true）。
 * @param customRoles - 自定义角色表（其 tier 覆盖内置）；缺省 = 仅内置角色。
 * @param _logger - 保留参数（签名不变以免破坏调用点）。
 * @param roleOverrides - 内置角色字段级覆盖表（tier / tools）；缺省 = 无覆盖。
 * @param policy - 调用方已解析的有效判定（与 toolFilter 读同一份）；缺省 = 本函数自行解析。
 * @returns preset id；undefined 表示不指定（继承父组合）。
 */
export function resolveSkillAgentPreset(
  skillName: string | undefined,
  enabled = true,
  customRoles?: readonly CustomRoleConfig[],
  _logger?: { warn?: (...args: unknown[]) => void },
  roleOverrides?: readonly RoleOverride[],
  policy?: EffectiveRolePolicy,
): string | undefined {
  if (!enabled) return undefined;
  const key = (skillName ?? "").trim();
  // co-orchestrator 是委派发起方，被委派时继承父组合（不裁剪、不挂 preset）
  if (key === "co-orchestrator") return undefined;
  // 与 toolFilter / 只读闸门读**同一份**判定：漏 roleOverrides 会把被覆盖成 ro 的内置角色
  // 仍挂到写类 preset（preset 层挂的工具决定实际写能力，工具裁剪只是第二层保险）。
  const effective = policy ?? resolveRolePolicy(key, { customRoles, roleOverrides });
  return presetForTier(effective.tier ?? "rw-shell");
}

/**
 * 用 restrictableNames 过滤 deny/allow 列表：只保留**真正可限制**的名字。
 * 背景（实测根因）：`tools.restrict(filter)` 会对 filter 里每个名字做 restrictableNames
 * 校验，不在名单里就 throw `unknown global tool ...`；而 restrictableNames 只含 inherited
 * （global + 祖先层）、**排除 own 层**（dsh-tools `view()`：限制只裁 scope 继承来的东西，
 * 永不裁它 own 层注册的）。preset 挂的工具在子 ctx 里成了 own 层工具 → 不在名单 →
 * 每次 spawn 都先炸一次、再被 fail-soft 丢掉整个 filter 全量重试（既没裁到，又白挨一次失败）。
 *
 * 解法：下发前先求交集，把「失败」前移成「过滤」。裁不到就是不下发（等价全量工具），绝不报错。
 *
 * @param filter - 原始裁剪意图（deny 减法 / allow 白名单）。
 * @param restrictableNames - 可限制名字集合；缺省（拿不到视图）时原样返回 filter（维持现有行为）。
 * @returns 交集后的 filter；两边都为空（无可裁项）时 undefined = 不下发
 *          （必须判空：`restrict({})` 会抛 "is a no-op" 错）。
 */
export function intersectWithRestrictable(
  filter: { allow?: string[]; deny?: string[] } | undefined,
  restrictableNames?: Set<string>,
): { allow?: string[]; deny?: string[] } | undefined {
  if (!filter || !restrictableNames) return filter;
  const allow = filter.allow?.filter(name => restrictableNames.has(name));
  const deny = filter.deny?.filter(name => restrictableNames.has(name));
  const next: { allow?: string[]; deny?: string[] } = {
    ...(allow !== undefined && allow.length > 0 ? { allow } : {}),
    ...(deny !== undefined && deny.length > 0 ? { deny } : {}),
  };
  return next.allow !== undefined || next.deny !== undefined ? next : undefined;
}

/** 统一入口的 spawn 参数 */
export interface SpawnRunSpec {
  label: string;
  prompt: Array<{ type: string; text: string }>;
  parent: any;
  /** 子代理人格前缀。0.2.1 起 SubagentStartRequest 不再把 persona 暴露给模型工具层，
   *  服务端也不再消费该字段；cohub 统一把它前置为 prompt 首个 text 块（见 startSubagentRunOnce）。 */
  persona?: string;
  /** P1-1 子代理工具表裁剪（deny 减法，见 resolveSkillToolFilter）。
   *  0.2.2-rc.1 的 SubagentStartRequest **已不含 toolFilter 字段**，startActivation 也不消费它
   *  （composition 只组装 agentPreset）——真正生效靠 applyChildToolFilterDirectly 自行 restrict。 */
  toolFilter?: { allow?: string[]; deny?: string[] };
  /** 子代理独立 agent preset id（见 resolveSkillAgentPreset）。
   *  DSH 0.2.1 起 SubagentStartRequest.agentPreset 是一等字段：child 创建时走
   *  presets.mount(childCtx, id) 硬切换组合，**不再继承父 preset** 的 persona 与工具表
   *  （dsh-subagent lib/types/child-agent.js applyChildComposition）。缺省 = 继承父（旧行为）。 */
  agentPreset?: string;
  agentOptions?: Record<string, unknown>;
  /** 父组合判定（见 roles.ts 的 classifyParentComposition）。
   *
   *  只有**显式提供**时才启用 T3 分流：`dispatch-only` / `readonly` / `unknown` 禁止隐式继承
   *  父组合（`agentPreset` 缺省或 preset 被宿主拒绝时都不允许「继承父」兜底），`exec` 才允许。
   *  缺省（undefined）= 保持改造前的旧行为——council 等不传该字段的调用面因此完全不受影响。 */
  parentComposition?: ParentComposition;
  /** 本次子任务解析出的真实档位（`resolveTier(skill)` 的结果；null = 解析不出）。
   *
   *  窄权限档任务（ro / ro-net；档位名是历史名，0.31.0 起子代理均可写文件）**无论父组合是
   *  什么**都不允许隐式继承父 preset：继承执行型父会让它凭空拿到 shell / 联网抓取（权限升级；
   *  写文件不再是升级项）。该字段独立于 `delegateSubagentPreset.enabled`
   *  与 `agentPreset` 是否解析成功——config 关闭时调用方仍能带上目标档位，防住隐式继承。 */
  taskTier?: Tier | null;
  signal?: AbortSignal;
  /** 降级原因的收集槽（可选）。
   *
   *  preset / toolFilter 的 fail-soft 会往这里 push 一条原因，由调用方在
   *  **result-budget 裁剪之后**拼到工具返回文本末尾——当前 DSH 进程不落盘 logger 输出，
   *  只打 warn 等于静默降级（preset 未声明、toolFilter 失效都不会被用户看到）。
   *  不传 = 保持旧行为（仅 warn），因此 delegate_batch / council 的调用面完全不受影响。
   *  注意是可变的共享数组：startSubagentRun 内部重试复用同一引用。 */
  degradeNotes?: DegradeNote[];
}

/** 只读判定所需的最小信息（startSubagentRun / delegate 的 fail-closed 文案共用） */
export type ReadOnlyTaskTarget = Pick<SpawnRunSpec, "label" | "taskTier" | "agentPreset">;

/** 一条降级提示（结构化，便于单条/多条合并成一行，不分散在多处拼字符串）。 */
export interface DegradeNote {
  /** 降级环节标识（去重键：同一环节多次重试只保留最后一次）
   *  - preset / toolfilter / skill：spawn 与技能解析的 fail-soft；
   *  - route-provider / route-model / route-effort：**路由配置没生效**的三处静默降级
   *    （见 {@link buildAgentOptions} 的 onDegrade）。 */
  id: "preset" | "toolfilter" | "skill" | "route-provider" | "route-model" | "route-effort";
  /** 简短标题，如「子代理 preset 未生效」 */
  what: string;
  /** 后果说明，如「已降级为继承父 preset」 */
  effect: string;
  /**
   * 原因（**单行**，最多 200 字符，超出时末尾加 `…`；半角 `[` `]` 被换成全角）
   *
   * 由 {@link describeDegradeReason} 归一，渲染时 {@link formatDegradeNotes} 再归一一次（双保险）。
   */
  reason: string;
}

/** 回显 skill 名的字符上限：超出即截断加 `…`（名字本身极短，超长一定是异常输入）。 */
const SKILL_NAME_ECHO_MAX = 80;

/** 把文本压成单行（所有空白压成一个空格并去掉首尾）：渲染前的兜底归一。 */
function flattenToOneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * 回显文本归一：只取首行（遇 `\r` / `\n` 截断）、把空白压成单空格、方括号换成全角
 * （避免伪造 `[` / `]` 边框）、按字符数截断（超出加 `…`）。
 * 供「降级原因」与「原样回显的用户输入」（如 skill 名）共用。
 *
 * 为什么要归一：这类文本会直接拼进返回文本的 `[...]` 提示里，原始输入可能带换行
 * （破坏单行结构）、带方括号（伪造提示边界）或极长（撑爆返回预算）。
 * 归一后长度有界、恒为单行、不含半角方括号。
 */
export function firstLineClamped(raw: string, maxChars: number): string {
  const firstLine = flattenToOneLine(raw.split(/[\r\n]/, 1)[0] ?? "")
    .replace(/\[/g, "［")
    .replace(/\]/g, "］");
  return firstLine.length > maxChars ? firstLine.slice(0, maxChars) + "…" : firstLine;
}

/**
 * 降级原因文本归一：只取 error.message 第一行并压平空白，截断到 200 字符（超出加 `…`）。
 *
 * 既去掉堆栈噪音，也不把内部路径/长上下文外泄。与后台降级（describeBgFallback）
 * 同一套取法 —— 那条路径已经证明「原因必须回到工具返回文本」才看得见。
 */
function describeDegradeReason(error: unknown): string {
  const message = (error as any)?.message;
  const raw = typeof message === "string" && message.length > 0 ? message : String(error);
  const text = firstLineClamped(raw, 200);
  return text.length > 0 ? text : "unknown";
}

/**
 * 把收集到的降级原因拼成返回文本末尾的一段（**无降级时返回空串**，
 * 因此正常路径的返回文本逐字不变）。
 *
 *   单条 → "\n\n[<what>，<effect>：<reason>]"
 *   多条 → "\n\n[降级提示：<what>，<effect>（<reason>）；<what2>，<effect2>（<reason2>）]"
 */
export function formatDegradeNotes(notes: readonly DegradeNote[] | undefined): string {
  if (notes === undefined || notes.length === 0) return "";
  // 兜底渲染兜底：无论 reason 来自哪条路径（未来新增调用点可能绕过 describeDegradeReason），
  // 这里统一再压成单行并限长，确保任何 reason 都不会带换行、也不会破坏 `[...]` 结构。
  const reasonOf = (note: DegradeNote): string => {
    const flat = firstLineClamped(String(note.reason ?? ""), 200);
    return flat.length > 0 ? flat : "unknown";
  };
  if (notes.length === 1) {
    const only = notes[0]!;
    return "\n\n[" + only.what + "，" + only.effect + "：" + reasonOf(only) + "]";
  }
  return "\n\n[降级提示：" + notes.map(n => n.what + "，" + n.effect + "（" + reasonOf(n) + "）").join("；") + "]";
}

/**
 * 覆盖式登记一条降级原因（同一 id 只保留最后一次）。
 *
 * 为什么覆盖而不是累加：spawn 的 fail-soft 会重试多次，同一个环节的降级会重复出现；
 * 累加只会让返回文本变长、信号变糊。notes 为 undefined（调用方不要诊断）时静默跳过。
 */
export function upsertDegradeNote(notes: DegradeNote[] | undefined, note: DegradeNote): void {
  if (notes === undefined) return;
  const index = notes.findIndex(n => n.id === note.id);
  if (index >= 0) notes[index] = note;
  else notes.push(note);
}

/**
 * 路由降级通知（三处 fail-soft 共用的出口）。
 *
 * **onDegrade 缺省时完全不产生动作**：不改返回值、不发日志、不登记 note
 * （因此旧调用点 / 旧测试看到的返回文本与行为逐字不变）。
 * 回调自身抛错也吞掉——观测能力不该让整条路由失败（与 batch 的 onBatchEvents 同一纪律）。
 */
function notifyRouteDegrade(
  onDegrade: ((note: DegradeNote) => void) | undefined,
  note: DegradeNote,
): void {
  if (onDegrade === undefined) return;
  try {
    onDegrade(note);
  } catch {
    /* 观测失败不影响路由结果 */
  }
}

/** 可用 provider 列表的短文本（最多 8 个，超出以 `/…` 收尾）：降级提示里的可操作信息。 */
function describeAvailableProviders(available: ReadonlySet<string>): string {
  const ids = [...available].filter((id): id is string => typeof id === "string" && id.length > 0);
  if (ids.length === 0) return "provider 注册表为空";
  return ids.slice(0, 8).join("/") + (ids.length > 8 ? "/…" : "");
}

/** 模型支持的推理强度档位文本（空目录时如实说明「一个档位都没暴露」）。 */
function describeSupportedEfforts(efforts: readonly string[] | undefined): string {
  if (efforts === undefined || efforts.length === 0) return "该模型未暴露任何强度档位";
  return efforts.join("/");
}

/**
 * agentPreset 被拒 / 不可用的可识别特征 —— fail-soft 触发条件。
 *
 * 覆盖实测到的三类真实文本：
 *   ① preset 未安装：preset registry 抛 `RemoteError('agent-preset/not-found',
 *      'Unknown agent preset: <id>')`（见 dsh-agent-preset-registry lib/types/index.js）；
 *   ② preset 挂载失败：`agent-preset/invalid` + 失败行详情；
 *   ③ 运行时缺服务 / provider 无该能力：子代理 runtime 抛 `PRESET_UNAVAILABLE` /
 *      `UNSUPPORTED_CAPABILITY`（"...does not support independent agent preset selection"）。
 * 另加宽松兜底 `preset.*unavailable|preset revision`，覆盖跨版本措辞变化。
 */
const PRESET_REJECTED = /PRESET_UNAVAILABLE|agent-preset\/(not-found|invalid)|Unknown agent preset|agent preset|preset revision|preset.*unavailable/i;

/**
 * toolFilter 被拒的可识别特征：restrict() 报未知全局工具名，或 provider 无该能力 */
const TOOL_FILTER_REJECTED = /unknown (?:global|inherited) tool|toolFilter|tool filter|capabilit/i;

/**
 * restrict() 报错文本里的「已知可限制名字」清单。
 * DSH 0.2 的清单前缀为 `known global tools`，0.3 改为 `known inherited tools`。
 * 只解析已知工具清单，不能把错误前半段列出的未知工具加入白名单。
 */
const RESTRICTABLE_NAMES_IN_ERROR = /\bknown (?:global|inherited) tools:\s*([^\n;]*)/i;

/**
 * 从 restrict() 的错误文本解析 restrictableNames（子 ctx 的「可限制」名字全集）。
 *
 * 为什么走错误文本而不是公开 API：`view()`（产出 restrictableNames 的地方）在 dsh-tools
 * 的类型里是 **private**，公开面只有 register / restrict / guard / get / schemas；而我们要的是
 * **子 ctx** 的视图，子 ctx 由 subagent runtime 内部创建，本插件根本拿不到它。
 * 唯一能如实反映「这个子 scope 允许裁哪些名字」的信息源，就是 restrict() 被拒时吐出的这份清单。
 *
 * @param message - 错误文本。
 * @returns 解析到的名字集合；文本中没有该清单（如 provider 无能力类错误）时 undefined。
 */
export function parseRestrictableNames(message: string): Set<string> | undefined {
  const matched = RESTRICTABLE_NAMES_IN_ERROR.exec(typeof message === "string" ? message : "");
  if (!matched) return undefined;
  const raw = matched[1].trim();
  if (raw.length === 0 || raw === "(none)") return new Set<string>();
  const names = raw
    .split(",")
    .map(name => name.trim().replace(/^"|"$/g, ""))
    .filter(name => name.length > 0);
  return new Set(names);
}

/**
 * 进程内已学到的 restrictableNames。
 *
 * 语义：「只有本进程第一条 spawn 可能白跑一次」——首条 spawn 失败后学到清单，
 * 之后每条 spawn 都在**下发前**求出交集，restrict() 不再因 own 层名字抛错，
 * 也就不再触发「丢 filter + 全量重试」的降级路径。
 * 失效处理：registry 变化导致交集后仍被拒时，下一次错误会刷成新清单（自愈）。
 */
let learnedRestrictableNames: Set<string> | undefined;

/** 读取已学到的 restrictableNames（诊断 / 测试） */
export function getLearnedRestrictableNames(): Set<string> | undefined {
  return learnedRestrictableNames;
}

/** 清空学习缓存（测试隔离用） */
export function resetLearnedRestrictableNames(): void {
  learnedRestrictableNames = undefined;
}

/** 两份 filter 是否等价（用于判定「求交集后有无进展」，防死循环） */
function sameToolFilter(
  a: { allow?: string[]; deny?: string[] } | undefined,
  b: { allow?: string[]; deny?: string[] } | undefined,
): boolean {
  const key = (f: { allow?: string[]; deny?: string[] } | undefined) =>
    JSON.stringify([f?.allow ?? null, f?.deny ?? null]);
  return key(a) === key(b);
}

/**
 * spawn 子代理的统一入口（对外）。只支持 dsh-subagent 0.2.2-rc.1+：统一走 startActivation。
 *
 * 两段式 fail-soft（把「失败」前移成「过滤」）：
 *   ① **下发前**：已学过 restrictableNames 时先用它求交集，直接下发「能裁的那部分」；
 *   ② 被拒时：从 restrict() 错误文本解析 restrictableNames → 求交集 → 用**更小的 filter 重试**
 *      （而不是像旧版那样整个丢掉）。求交集后为空 / 无进展时，才退回全量工具（最后防线）。
 *
 * **preset 的 fail-closed 按父组合分流（T3）**：给了 agentPreset 却被运行时拒绝时，
 * 只有**可证明的执行型父**（`parentComposition === "exec"`）才允许「去掉 id 继承父组合」重试
 * **恰好一次**；纯调度父（co-orchestrator / lead 型团队预设）、窄权限档位父、以及取不到 preset
 * 身份的父一律硬失败 —— 去掉 id 会让子代理继承父预设组合，纯调度父代理会得到一个没有任何
 * 执行工具的子代理（改不了代码 / 跑不了测试），窄权限父则让它连 shell 都没有。
 * 未声明 `parentComposition` 的调用面（council 等）保持改造前的行为，不受影响。
 */
export async function startSubagentRun(
  ctx: any,
  provider: string,
  spec: SpawnRunSpec,
): Promise<SubagentRunHandle> {
  const composition = spec.parentComposition;
  // 闸门输入：无 preset / 窄权限档任务的硬拒绝与「去 preset 重试一次」共用同一份判定输入
  const gateInput = {
    label: spec.label,
    ...(composition === undefined ? {} : { composition }),
    ...(spec.taskTier === undefined ? {} : { taskTier: spec.taskTier }),
    ...(spec.agentPreset === undefined ? {} : { agentPreset: spec.agentPreset }),
  };
  // 本次子任务是否窄权限档（ro / ro-net；档位名是历史名）：它的隐式继承**一律禁止**——父组合
  // 即使是执行型，继承也会让窄权限子代理凭空拿到 shell / 联网抓取（权限升级）。写文件不再受限
  // （0.31.0 起子代理均有 write/edit）。判定只依据真实 resolved tier 与确切窄权限 preset id，
  // 不看 prompt，也不依赖 delegateSubagentPreset 是否开启。
  const readOnlyTarget = isReadOnlyTier(spec.taskTier) || isReadOnlyTierPresetId(String(spec.agentPreset ?? ""));
  // 未指定 preset → 旧行为是「继承父组合」。只有父组合可证明是执行型时才允许继承：
  // 纯调度 / 窄权限 / 取不到身份三种父组合都会让子代理拿到一份没有执行工具的空壳，
  // 必须在**创建子代理之前**报可操作错误（spawn 之后再报，用户已经白等一次派发）。
  if (spec.agentPreset === undefined) {
    // ① 父组合不可继承 → 沿用既有 fail-closed 文案（纯调度 / 窄权限父 / 无身份父）。
    if (composition !== undefined && !allowsPresetInheritance(composition)) {
      const blocked = describePresetInheritanceBlocked(composition, spec.label);
      ctx?.logger?.warn?.("[cohub preset] " + blocked);
      throw new PresetUnavailableError(blocked);
    }
    // ② 窄权限档子任务（显式声明了 ro / ro-net）即使父组合可证明是执行型，也不得继承。
    if (readOnlyTarget) {
      const blocked = describeReadOnlyTaskBlocked(spec);
      ctx?.logger?.warn?.("[cohub preset] " + blocked);
      throw new PresetUnavailableError(blocked);
    }
    return spawnWithToolFilterFallout(ctx, provider, spec);
  }
  try {
    return await spawnWithToolFilterFallout(ctx, provider, spec);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const aborted = spec.signal?.aborted === true || /abort/i.test(message);
    // 早退三态（原样抛出，绝不包装、绝不重复启动子代理）：
    //   ① 中止 —— 不能把父轮次取消伪装成 preset 故障；
    //   ② 非 preset 类错误 —— 真实故障，包装成「preset 不可用」只会掩盖它；
    //   ③ 裁剪未能施加 —— 子代理**已经创建**（applyChildToolFilterDirectly 内部已 dispose），
    //      这条通道绝不重试，否则等于对同一次派发重复启动（并掩盖真正的权限边界故障）。
    // 其余**确认是 preset 被拒**的错误不再直接上抛裸宿主错误：能否「去 preset 继承父组合」
    // 重试一次由 shouldRetryWithoutPreset 判定，不可重试的（窄权限档任务 / 纯调度 / 窄权限 / 未知父）
    // 一律走下面的 fail-closed 分支包装成 PresetUnavailableError（正式失败，不宽权降级）。
    if (aborted || !PRESET_REJECTED.test(message) || isToolFilterEnforced(error)) throw error;
    const reason = describeDegradeReason(error);
    // ① 可证明的执行型父 + 任务本身不是窄权限档：恢复「去掉 preset 继承父组合」重试，恰好一次。
    //    窄权限档任务绝不能走这条：去掉窄权限档位 = 让它继承执行型父的 shell / 联网抓取能力。
    //    纯调度 / 窄权限 / 取不到身份的父同样不走：继承父组合只会让子代理拿到没有执行工具的空壳。
    if (shouldRetryWithoutPreset(gateInput, error)) {
      upsertDegradeNote(spec.degradeNotes, {
        id: "preset",
        what: "子代理 preset 不可用",
        effect: "已去掉 preset 继承父组合重试一次（父组合可证明是执行型）",
        reason,
      });
      ctx?.logger?.warn?.(
        "[cohub preset] 子代理 preset \"" + String(spec.agentPreset) + "\" 不可用，父组合为执行型"
        + "（" + spec.parentComposition + "）→ 去掉 preset 继承父组合重试一次：" + message.slice(0, 300),
      );
      const inheritSpec: SpawnRunSpec = { ...spec };
      delete inheritSpec.agentPreset;
      try {
        return await spawnWithToolFilterFallout(ctx, provider, inheritSpec);
      } catch (retryError) {
        const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
        // 重试仍被宿主按 preset 理由拒绝：统一成 PresetUnavailableError（保留原始原因，
        // 并说明「去掉 preset 继承仍失败」），避免调用方只看到一个裸的宿主错误。
        if (!PRESET_REJECTED.test(retryMessage)) throw retryError;
        throw new PresetUnavailableError(
          "cohub: 子代理 preset \"" + String(spec.agentPreset) + "\" 不可用，已去掉 preset 继承父组合"
          + "（父组合可证明是执行型）重试一次仍失败：" + describeDegradeReason(retryError),
        );
      }
    }
    // ② 窄权限档任务 / 纯调度 / 窄权限父 / 取不到身份 / 未声明 → 硬失败（绝不降级继承父 preset）
    upsertDegradeNote(spec.degradeNotes, {
      id: "preset",
      what: "子代理 preset 不可用",
      effect: "已终止本次派发（不降级继承父 preset）",
      reason,
    });
    ctx?.logger?.warn?.(
      "[cohub preset] 子代理 preset \"" + String(spec.agentPreset) + "\" 不可用，已 fail-closed 终止本次派发"
      + "（不降级继承父 preset：纯调度父代理会派出一个没有任何执行工具的子代理）："
      + message.slice(0, 300),
    );
    if (readOnlyTarget) {
      throw new PresetUnavailableError(
        "cohub: 子代理 preset \"" + String(spec.agentPreset) + "\" 不可用，已 fail-closed 终止本次派发（"
        + "不降级继承父 preset——" + describeReadOnlyTarget(spec) + " 是窄权限档任务（可写文件、无 shell），"
        + "继承执行型父组合会让它凭空多出 shell / 联网抓取权限；反过来继承纯调度父代理又只会得到一个没有 read/write/edit/shell 的空壳）："
        + reason + "；修复指引：" + describeReadOnlyTaskRepairHint(spec),
      );
    }
    throw new PresetUnavailableError(
      "cohub: 子代理 preset \"" + String(spec.agentPreset) + "\" 不可用，已 fail-closed 终止本次派发（"
      + "不降级继承父 preset——`applyChildComposition` 复制父组合会让纯调度父代理派出一个没有 "
      + "read/write/edit/shell 的子代理，执行型父代理则让子代理凭空多出全量工具）：" + reason
      + "；修复指引：" + describePresetRepairHint(composition),
    );
  }
}

/**
 * 「禁止隐式继承父组合」时的可操作错误文案（T3 共享判定的一部分）。
 *
 * 供 delegate / delegate_batch 复用；后续原生入口与 council 可直接调用同一函数，
 * 不必各自拼文案，也不依赖 {@link startSubagentRun} 的具体分支。
 *
 * @param composition - 父组合分类（{@link classifyParentComposition} 的结果）
 * @param label - 本次派发标签（用于定位是哪一次派发）
 */
export function describePresetInheritanceBlocked(
  composition: ParentComposition,
  label: string,
): string {
  const who = composition === "dispatch-only"
    ? "当前父代理是纯调度主代理（co-orchestrator / lead 型团队预设）"
    : composition === "readonly"
      ? "当前父代理是窄权限档位组合（可写文件，没有 shell 与联网抓取）"
      : "取不到当前父代理的 preset 身份（旧宿主 / preset-free 组合）";
  return "cohub: " + label + " 拒绝隐式继承父组合（" + who + "）——继承只会让子代理拿到一份"
    + "没有 read/write/edit/shell 的空壳，任务一条都执行不了。修复：① 开启独立子预设"
    + "（config.delegateSubagentPreset.enabled = true，让子代理挂自己的档位 preset）；"
    + "② 或核对该角色在 roles 里的档位 / 团队 lead 配置（cohub 团队预设的 lead 必须能证明有执行工具）；"
    + "③ 或换一个执行型父代理（普通 fork 的 preset / 写类或 shell 档位）再派发。";
}

/** preset 被宿主拒绝时的修复指引（按父组合给出不同建议） */
function describePresetRepairHint(composition: ParentComposition | undefined): string {
  if (composition === "exec") {
    return "已按执行型父组合去掉 preset 重试仍失败，请检查该 preset 是否已随插件注册（cohub presets 是否安装到当前 profile）";
  }
  if (composition === "dispatch-only" || composition === "readonly") {
    return "不要依赖继承父组合：请开启独立子预设（config.delegateSubagentPreset.enabled = true），"
      + "或核对团队 lead / 角色档位配置后换执行型父代理";
  }
  return "请确认宿主已注册该 preset（cohub presets 是否安装到当前 profile），"
    + "或开启独立子预设 / 换执行型父代理";
}

/** 窄权限档子任务的目标档位描述（错误文案用；档位名 ro / ro-net 是历史名，均可写文件） */
function describeReadOnlyTarget(target: ReadOnlyTaskTarget): string {
  const tier = target.taskTier === "ro-net" ? "ro-net" : target.taskTier === "ro" ? "ro" : "";
  const preset = String(target.agentPreset ?? "");
  if (tier.length > 0 && preset.length > 0) return "目标档位 " + tier + " / preset \"" + preset + "\"";
  if (preset.length > 0) return "窄权限档 preset \"" + preset + "\"（可写文件）";
  if (tier.length > 0) return "目标档位 " + tier + "（窄权限档，可写文件）";
  return "窄权限档子任务";
}

/**
 * 窄权限档子任务**禁止隐式继承**父组合时的可操作错误文案。
 *
 * 与 {@link describePresetInheritanceBlocked} 分开：那条讲「父组合没有执行工具，继承会得到空壳」，
 * 这条讲反方向的风险——父组合若是执行型，窄权限档任务继承后会凭空多出 shell / 联网抓取
 * （权限升级；0.31.0 起子代理均可写文件，写盘不再是升级项）。
 */
export function describeReadOnlyTaskBlocked(target: ReadOnlyTaskTarget): string {
  return "cohub: " + target.label + " 拒绝窄权限档任务隐式继承父组合（" + describeReadOnlyTarget(target)
    + "）——去掉独立窄权限档 preset 去继承父组合会让它拿到父代理的 shell / 联网抓取权限（反过来继承"
    + "纯调度父又只会得到没有 read/write/edit/shell 的空壳）。修复："
    + "① 开启独立子预设（config.delegateSubagentPreset.enabled = true，让窄权限档任务挂自己的档位 preset）；"
    + "② 或确认该角色的档位配置为 ro / ro-net 且对应 preset 已随插件注册；"
    + "③ 不要依赖继承父组合来绕过窄权限档位限制。";
}

/** 窄权限档任务显式 preset 被拒后的修复指引 */
function describeReadOnlyTaskRepairHint(target: ReadOnlyTaskTarget): string {
  return "窄权限档任务不降级继承父组合：请确认独立子预设已开启（config.delegateSubagentPreset.enabled = true）"
    + "且 " + describeReadOnlyTarget(target) + " 已随插件注册；不要依赖继承父组合";
}

/**
 * 带 toolFilter fail-soft 的实际 spawn 实现（原 startSubagentRun 主体，未改动语义）。
 *
 * 两段式 fail-soft（把「失败」前移成「过滤」）：
 *   ① **下发前**：已学过 restrictableNames 时先用它求交集，直接下发「能裁的那部分」；
 *   ② 被拒时：从 restrict() 错误文本解析 restrictableNames → 求交集 → 用**更小的 filter 重试**
 *      （而不是像旧版那样整个丢掉）。求交集后为空 / 无进展时，才退回全量工具（最后防线）。
 */
async function spawnWithToolFilterFallout(
  ctx: any,
  provider: string,
  spec: SpawnRunSpec,
): Promise<SubagentRunHandle> {
  const wanted = spec.toolFilter;
  let filter = wanted === undefined
    ? undefined
    : intersectWithRestrictable(wanted, learnedRestrictableNames);
  let lastFilterError: unknown;

  // 最多 3 次：① 用缓存交集试 → ② 学到清单后交集重试 → ③ 全量工具兜底
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const handle = await startSubagentRunOnce(ctx, provider, { ...spec, toolFilter: filter });
      // 真的降级了才登记：原本想裁（wanted 有值）但最终没下发任何 filter = 子代理用全量工具。
      // 放在「成功后」而不是循环里的赋值点：中途失败/抛错时不该产出降级提示。
      if (wanted !== undefined && filter === undefined) {
        upsertDegradeNote(spec.degradeNotes, {
          id: "toolfilter",
          what: "工具裁剪未生效",
          effect: "子代理使用全量工具",
          reason: lastFilterError === undefined
            ? "可限制工具清单交集为空，无可裁项"
            : describeDegradeReason(lastFilterError),
        });
      }
      return handle;
    } catch (error) {
      // fail-closed 前置：裁剪未能施加不是「可回退的 toolFilter 错误」，绝不降级成全量工具重试
      if (isToolFilterEnforced(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const aborted = spec.signal?.aborted === true || /abort/i.test(message);
      // 没有 filter 可背锅 / 中止 / 非 filter 类错误 → 原样抛出（不掩盖真实故障）
      if (filter === undefined || wanted === undefined || aborted || !TOOL_FILTER_REJECTED.test(message)) {
        throw error;
      }
      lastFilterError = error;
      const learned = parseRestrictableNames(message);
      if (learned) learnedRestrictableNames = learned;
      // 交集基于「原始意图」而非上一次的 filter：清单变大时可以重新裁出更多名字
      const next = learned ? intersectWithRestrictable(wanted, learned) : undefined;
      const progressed = next !== undefined && !sameToolFilter(next, filter);
      ctx?.logger?.warn?.(
        "[cohub toolfilter] 子代理工具表裁剪被拒绝：" + message
        + (progressed
          ? "；已按可限制名字求交集（deny=" + (next?.deny ?? []).join(",")
            + (next?.allow ? " allow=" + next.allow.join(",") : "") + "）后重试"
          : "；无可裁项，回退全量工具重试"),
      );
      filter = progressed ? next : undefined;
    }
  }
  // 三次都没成功：最后一次已是全量工具仍被拒 → 把最初的 filter 错误原样抛出（非裁剪之过）
  throw lastFilterError ?? new Error("cohub: subagent spawn failed after toolFilter fallout");
}

/**
 * 探测式取 `ctx.agents` 服务（DSH 0.2.x 的 AgentRegistry）。
 *
 * 为什么不直接 `ctx.agents`：cohub 插件的 `inject` 列表里**没有** agents
 * （index.ts: `["systemPrompt","skills","tools","sessionProjections","llm","subagents"]`），
 * 而 cordis 的 Context proxy 对未 inject 的服务名会抛
 * `cannot get property "agents" without inject`。故先走非强校验通道：
 *   ① `ctx.get("agents")`（Cordis 4 把 reflect.get 混入 Context，非 strict）；
 *   ② `ctx.reflect.get("agents", false)`（strict=false：不要求提供方 fiber 活跃）；
 *   ③ 最后才试属性访问（测试桩 / 后续 inject 补齐时可用）。
 *
 * @param ctx 插件上下文
 * @returns AgentRegistry 实例（含 get/list/roots/isOwnedBy）；全通道失败返回 undefined（fail-soft）
 */
function resolveAgentsService(ctx: any): any {
  const pick = (fn: () => any): any => {
    try {
      const value = fn();
      return value === null ? undefined : value;
    } catch { return undefined; }
  };
  const viaGet = pick(() => (typeof ctx?.get === "function" ? ctx.get("agents") : undefined));
  if (viaGet !== undefined) return viaGet;
  const viaReflect = pick(() => ctx?.reflect?.get?.("agents", false));
  if (viaReflect !== undefined) return viaReflect;
  return pick(() => ctx?.agents);
}

/**
 * 工具裁剪「未能施加」的**硬失败**（fail-closed）。
 *
 * 语义：档位子代理现在不再挂独立 preset，权限边界**完全**由 spawn 后的 restrict 决定。
 * 因此 restrict 抛错时不能像旧版那样「记一条降级提示就放行」（那等于让子代理带着父组合的
 * 全量工具跑，窄权限子代理也能拿到 shell / 联网抓取）——必须让该次派发失败。
 *
 * 携带 `code` 便于上层按类型判定（跨 bundle 时 instanceof 可能失效）。
 */
export class ToolFilterEnforcedError extends Error {
  readonly code = TOOL_FILTER_ENFORCED_CODE;
  constructor(message: string) {
    super(message);
    this.name = "ToolFilterEnforcedError";
  }
}

const TOOL_FILTER_ENFORCED_CODE = "cohub/toolfilter-enforced";

/** 是否是「裁剪未能施加」的硬失败（fail-closed 判定，不依赖 instanceof） */
export function isToolFilterEnforced(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === TOOL_FILTER_ENFORCED_CODE;
}

/**
 * 子代理 preset 不可用 —— **fail-closed** 终止本次派发（不再降级为「继承父 preset」）。
 *
 * 为什么必须硬失败而不是降级（旧行为，已删除）：`applyChildComposition` 在
 * `composition.agentPreset` 缺失时走 `presets.composeFrom(childCtx, parentCtx)`，
 * 即**原样复制父代理的 preset 组合**。父代理若是纯调度主代理（co-orchestrator /
 * lead 型团队预设，工具面只有 skill / todo / jobs / 委派 / web），子代理就会拿到一份
 * 没有 read / write / edit / grep / shell 的工具表 —— 任务书里写的「改代码 / 跑测试」
 * 一条都执行不了，只剩下一串 UNKNOWN_TOOL，且它连「自己为什么没有工具」都不知道；
 * 反过来父代理若是执行型，子代理又平白多出全量工具（越权）。两条都不是可接受的结果，
 * 唯一诚实的做法是把「preset 没挂上」这个环境故障暴露给调用方。
 */
export class PresetUnavailableError extends Error {
  readonly code = PRESET_UNAVAILABLE_CODE;
  constructor(message: string) {
    super(message);
    this.name = "PresetUnavailableError";
  }
}

const PRESET_UNAVAILABLE_CODE = "cohub/preset-unavailable";

/** 是否是「子代理 preset 不可用」的硬失败（fail-closed 判定，不依赖 instanceof） */
export function isPresetUnavailable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === PRESET_UNAVAILABLE_CODE;
}

/**
 * 直接对「已创建的子代理 scope」施加工具裁剪 —— 绕开运行时不消费 toolFilter 的问题。
 *
 * 根因（0.2.1-rc.3 实测，app.asar 内 dsh-subagent lib/index.js）：
 *   `startActivation` 组装子代理组合时写的是
 *     composition: { agentPreset: request.agentPreset }
 *   而 `applyChildComposition` 里 `if (composition.toolFilter !== void 0) tools.restrict(...)`
 *   只有在 composition 携带 toolFilter 时才会执行。于是 request.toolFilter 被**静默丢弃**：
 *   restrict 从未被调用 → 既不裁剪、也不抛错 → 不进入 spawnWithToolFilterFallout 的失败分支
 *   → 连降级提示都不会登记。这正是「只读子代理仍能看到 delegate/delegate_batch 且无提示」的原因。
 *
 * 修法：cohub 自己在 child 发布后取 `agents.get(childId).ctx.tools.restrict(filter)`。
 *   restrict 本来就是 scope-local 的层追加，语义与运行时内部那条完全一致（且晚追加同样有效，
 *   因为 view() 每次按 scope 链实时求值）。
 *
 * **fail-closed（本批）**：档位子代理不再挂独立 preset，裁剪是唯一的权限边界，
 *   故 restrict 抛错 → 抛 {@link ToolFilterEnforcedError} 让派发失败；
 *   普通 spawn 无 agents / childId / tools 时保留旧版兼容并明确告警，不宣称已施加；
 *   exact 续作则必须原样恢复，缺任一能力都硬失败。
 */
function applyChildToolFilterDirectly(
  ctx: any,
  childId: string | undefined,
  filter: { allow?: string[]; deny?: string[] } | undefined,
  degradeNotes: DegradeNote[] | undefined,
  exact = false,
): ContinuationToolFilter | undefined {
  if (filter === undefined) return;
  const warnOnly = (reason: string): void => {
    ctx?.logger?.warn?.("[cohub] 工具裁剪未生效：" + reason + "；未确认子代理工具边界");
  };
  const noteFailure = (reason: string): void => {
    upsertDegradeNote(degradeNotes, {
      id: "toolfilter",
      what: "工具裁剪未生效",
      effect: "子代理使用全量工具（仍可见 delegate/delegate_batch 等）",
      reason,
    });
    warnOnly(reason);
  };
  const agents = resolveAgentsService(ctx);
  if (agents === undefined) {
    // 普通 spawn：旧版兼容，仅留日志；绝不写降级提示污染公开正文。
    if (!exact) {
      warnOnly("无法取得 agents 服务，无法施加 restrict");
      return;
    }
    throw new ToolFilterEnforcedError("cohub: 无法取得 agents 服务，不能施加原工具裁剪");
  }
  if (childId === undefined) {
    if (!exact) {
      warnOnly("缺少 childId，无法施加 restrict");
      return;
    }
    throw new ToolFilterEnforcedError("cohub: 缺少 childId，不能施加原工具裁剪");
  }
  let child: any;
  let tools: any;
  try {
    child = agents.get(childId);
    // 必须用**属性访问**取 child ctx 上的 tools：它走 cordis 的 Context proxy，
    // 把 child 自己的 scoped ctx 作为调用上下文（createTraceable(ctx, …)），
    // restrict() 内部的 scopeOf(this.ctx) 才能拿到 child 的 scope。
    // 反过来 `child.ctx.get("tools")` 会以 ReflectService 所属的 root ctx 绑定，
    // scopeOf → undefined → 直接抛 "requires a scoped context"。
    tools = child?.ctx?.tools;
  } catch {
    tools = undefined;
  }
  if (tools === undefined || typeof tools.restrict !== "function") {
    const reason = child === undefined
      ? "子代理创建后未在 agents 注册表中存活（无法施加 restrict）"
      : "子代理 ctx 上取不到 tools 服务（无法施加 restrict）";
    noteFailure(reason);
    // 普通启动保持旧环境兼容；续作 exact 恢复绝不放行。
    if (!exact) return;
    throw new ToolFilterEnforcedError("cohub: " + reason);
  }
  try {
    tools.restrict(filter);
    return filter;
  } catch (error) {
    // 与 spawnWithToolFilterFallout 同一套自愈：从错误文本学可限制名字 → 求交集 → 重试一次
    const message = error instanceof Error ? error.message : String(error);
    const learned = parseRestrictableNames(message);
    if (!exact && learned !== undefined) {
      learnedRestrictableNames = learned;
      const next = intersectWithRestrictable(filter, learned);
      if (next !== undefined) {
        try {
          tools.restrict(next);
          return next;
        } catch (retryError) {
          throw new ToolFilterEnforcedError(
            "cohub: 子代理工具裁剪未能施加（restrict 被拒），已 fail-closed 终止本次派发："
            + describeDegradeReason(retryError),
          );
        }
      }
    }
    throw new ToolFilterEnforcedError(
      "cohub: 子代理工具裁剪未能施加（restrict 被拒），已 fail-closed 终止本次派发："
      + describeDegradeReason(error),
    );
  }
}

/** 宿主 agent 创建事件名（dsh-agent AgentRegistry.announce: `ctx.serial(carrier, "agent/created", …)`） */
const AGENT_CREATED_EVENT = "agent/created";

/** 生成预绑 childId（与宿主 `brandString(randomUUID())` 同形：纯 uuid 字符串） */
function randomChildId(): string {
  const uuid = (globalThis as { crypto?: { randomUUID?: () => string } })?.crypto?.randomUUID?.();
  if (typeof uuid === "string" && uuid.length > 0) return uuid;
  return "cohub-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

/**
 * 早鸟裁剪句柄：在 `startActivation` 返回**之前**把 restrict 施加到即将创建的子代理 scope 上。
 *
 * 为什么必须早于 `startActivation` 返回（首步窗口，rc.1/rc.3/rc.5 同构）：
 *   宿主 `startLocalNamed` 的顺序是
 *     materialize(→ agents.create → register → announce("agent/created")) → submitMaterialized(首条 prompt)
 *     → return receipt                       （rc.5 manager.ts:1491-1573；rc.1 lib/index.js:1397-1474 同构）
 *   即「子代理的第一条 prompt 在 startActivation resolve 之前就已进入它的 inbox」。等拿到 receipt 再
 *   restrict，子代理首步已经在用父组合的全量工具表（唯一例外是实现恰好没在首个 turn 之前读 schema）。
 *   而 `agents.create()` 内部的 `announce` 是 serial + await（dsh-agent lib/index.js:698-705），
 *   `agent/created` 在 create 返回前就已送达 —— 所以在这里施加就没有窗口。
 *
 * 为什么能提前拿到 childId：两版宿主都支持显式 `spec.childId`
 *   （rc.5 manager.ts:1495 / rc.1 lib/index.js:1403 `spec.childId ?? brandString(randomUUID())`）。
 *   预绑一个 uuid 传下去，就能在「还不知道 receipt」的时候认出这个 child。
 *
 * 失败语义：监听器里 restrict 抛错 → 记录并**原样抛出**，让 `agents.create()` 失败
 *   （于是 startActivation reject、本次派发 fail-closed），绝不放行未裁剪的子代理。
 *   `applied()` 为 false 时调用方必须回退到「拿到 receipt 再裁剪」的旧路径（多裁不漏裁）。
 */
export interface EarlyChildToolFilterHandle {
  /** 预绑给宿主的 childId */
  readonly childId: string;
  /** 是否已在 agent/created 里施加成功 */
  readonly applied: () => boolean;
  /** 是否成功注册了可退订钩子 */
  readonly armed: () => boolean;
  /** 实际成功施加的过滤（初次派发可能经过 restrictable 名单求交集） */
  readonly filter: () => ContinuationToolFilter | undefined;
  /** 监听器里捕获到的施加失败（fail-closed 用） */
  readonly error: () => unknown;
  /** 退订（初次派发一次性；exact 续作监听持续到 send 的 finally） */
  readonly dispose: () => void;
}

/** 订阅 `agent/created`，在目标 child 首次出现时立刻施加工具裁剪（见 {@link EarlyChildToolFilterHandle}） */
export function armEarlyChildToolFilter(
  ctx: any,
  filter: { allow?: string[]; deny?: string[] } | undefined,
  degradeNotes: DegradeNote[] | undefined,
  childId: string = randomChildId(),
  exact = false,
): EarlyChildToolFilterHandle {
  let applied = false;
  let failure: unknown;
  let appliedFilter: ContinuationToolFilter | undefined;
  let disposed = false;
  let unsubscribe: unknown;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    try { if (typeof unsubscribe === "function") unsubscribe(); } catch { /* 不掩盖原始错误 */ }
  };
  const onCreated = (payload: any): void => {
    if (disposed || (!exact && (applied || failure !== undefined))) return;
    const agent = payload?.agent ?? payload;
    const id = typeof agent?.id === "string" ? agent.id : agent?.session?.id;
    if (id !== childId) return;
    // 续作 send 可能等 closing 后再次 materialize 同 ID；不能被先前实例消耗监听。
    // 任一实例裁剪失败后，直到 cleanup 都持续阻断该 child 的后续创建。
    if (failure !== undefined) throw failure;
    try {
      appliedFilter = applyChildToolFilterDirectly(ctx, childId, filter, degradeNotes, exact);
      applied = appliedFilter !== undefined;
    } catch (error) {
      applied = false;
      failure = error;
      throw error;
    } finally {
      if (!exact) dispose();
    }
  };
  unsubscribe = typeof ctx?.on === "function" ? ctx.on(AGENT_CREATED_EVENT, onCreated) : undefined;
  return {
    childId,
    applied: () => applied,
    armed: () => !disposed && typeof unsubscribe === "function",
    filter: () => appliedFilter,
    error: () => failure,
    dispose,
  };
}

// 同一注册表共享策略；不同 Host/测试注册表不能因相同 childId 串用权限。
const continuationPolicyStores = new WeakMap<object, ContinuationToolPolicyStore>();
function continuationPoliciesFor(ctx: any): ContinuationToolPolicyStore {
  const owner = resolveAgentsService(ctx) ?? ctx;
  let store = continuationPolicyStores.get(owner);
  if (!store) {
    store = new ContinuationToolPolicyStore({
      arm: (ctx, childId, filter) => armEarlyChildToolFilter(ctx, filter, undefined, childId, true),
      resident: (ctx, childId) => {
        const agents = resolveAgentsService(ctx);
        if (typeof agents?.get !== "function") throw new Error("无法取得 agents 注册表");
        return agents.get(childId);
      },
      apply: (ctx, childId, filter) => { applyChildToolFilterDirectly(ctx, childId, filter, undefined, true); },
    });
    continuationPolicyStores.set(owner, store);
  }
  return store;
}

/** index 的 beforeSend 应先检查 ok，再 send；send 的 finally 必须 cleanup。无策略绝不兜底 spawn。 */
export function prepareContinuationToolPolicy(ctx: any, childId: string): PreparedContinuationToolPolicy {
  return continuationPoliciesFor(ctx).prepare(ctx, childId);
}

/**
 * `startActivation` 失败的归因包装（原始 message 一律保留）。
 *
 * 宿主若再迁一层/改字段名，会抛裸 TypeError；describeActivationContractError 只对
 * 「读 undefined 的 id/parent/prompt」这类特征返回归因文本。既有测试把报错原文当契约，
 * 且吞掉原文会让现场排查失去宿主侧的准确信息 —— 故只追加归因，不改原文。
 */
function wrapActivationError(err: unknown): unknown {
  const attribution = describeActivationContractError(err);
  if (attribution === undefined) return err;
  const original = err instanceof Error ? err.message : String(err);
  const wrapped = new Error(`cohub: startActivation 失败：${original}\n${attribution}`);
  // 保留 stack 便于定位（原错误对象上的 stack 比包装栈更有用）
  if (err instanceof Error && typeof err.stack === "string") wrapped.stack = err.stack;
  return wrapped;
}

/**
 * spawn 子代理的实际实现（单一路径：startActivation）。
 *
 * DSH 0.2.1 运行时 SubagentRuntime 移除了 start(provider, request)，改为 startActivation(spec)：
 *   - spec.provider 与 label/request/signal/delivery 同级；
 *   - request 是 Omit<SubagentStartRequest, "label" | "signal">：persona 已于 0.2.1 从字段表移除，
 *     toolFilter 在 0.2.2-rc.1 亦已移除，故两者都不再经 request 透传（cohub 自行补偿）；
 *   - 返回 { childId, messageId?, result, dispose } —— 注意是 childId 不是 id；
 *   - delivery 必须显式传 "caller"：默认 "parent" 会在子代理 prompt 末尾追加 send_message 返回指引、
 *     并在父会话写入完成通知，而 cohub 三个工具都自行聚合结果，走 parent 路径是行为回归。
 *
 * persona 补偿：startActivation 不再向模型工具层暴露 persona 原生能力，故把 spec.persona
 * 前置为 prompt 的首个 text 块（与原生能力等价）；toolFilter 在 SubagentStartRequest 里
 * 已无对应字段，需 cohub 自己在子 scope 上 restrict（见 applyChildToolFilterDirectly）。
 *
 * 只支持 0.2.2-rc.1+：该版本的 SubagentRuntime 已移除 start(provider, request)，
 * 方法表只剩 startActivation，旧的双分支特性探测（typeof subagents.start === "function"）
 * 永不可达，已删除；此后统一走 startActivation 单一路径。
 */
async function startSubagentRunOnce(
  ctx: any,
  provider: string,
  spec: SpawnRunSpec,
): Promise<SubagentRunHandle> {
  const subagents = ctx?.subagents;
  if (!subagents) throw new Error("cohub: startSubagentRun requires the subagents service");

  // 不可传哑 signal：过去用 `new AbortController().signal` 兜底，那个 signal 永不 abort，
  // 等于让子运行静默获得「中止免疫」，父轮停止/会话释放都杀不掉它。
  // signal 为 undefined 时按下方的「无 signal（不可中止）」分支显式处理。
  const signal: AbortSignal | undefined = spec.signal;
  // 显式处理：无 signal = 子运行不可中止。不伪造哑信号（那等于静默中止免疫），
  // 打一条 warn 让它可诊断，并把 signal 字段按需省略（不传 undefined）。
  if (signal === undefined) {
    ctx?.logger?.warn?.("[cohub] startSubagentRun 无可用 signal：子运行不可中止（父轮停止无法回收）");
  }

  // persona 前置到 prompt 首个 text 块补偿（原生能力不再对模型工具层暴露）
  const prompt = spec.persona !== undefined
    ? [{ type: "text", text: spec.persona }, ...spec.prompt]
    : spec.prompt;
  // 双写兼容两版宿主（rc.3 读 spec 顶层、rc.1 读 spec.request）：
  //   - DSH 0.2.2-rc.3 的 startActivation(spec) 从 **spec 顶层** 读 parent / prompt /
  //     agentPreset / agentOptions / maxDepth / outputSchema（app.asar 内
  //     dsh-subagent/lib/index.js:3019-3026，其中 :3025 直接读 spec.parent.id）；
  //   - 0.2.2-rc.1 仍从 **spec.request.*** 读（node_modules/@deepseek-ai/dsh-subagent/
  //     lib/index.js:3060 读 spec.request.parent.id，且 rc.3 无 request 兼容分支）；
  //   → 同一份数据两处都放，任一版本都能取到 parent/prompt，否则 rc.3 会在 spawn 前
  //     抛 TypeError: Cannot read properties of undefined (reading 'id')。
  // 副作用已评估：rc.3 进程内 spawn（spawn-in-process 提供 prepareContinuable → startLocal）
  // 只按名取 spec 字段（startLocalNamed:1493-1558），多余的 request 键被忽略、不会下发子代理；
  // 外部 backend 路径 startExternalNamed(:1598) 会把剩余字段 `...request` 透传给 provider.start，
  // 但 assertCapabilities(:3270-3286) 与 provider 均按名取键，未知键无副作用 → 保留双写。
  // spec 上并无 maxDepth / outputSchema 字段，故不凭空加（与改造前一致，走 provider-managed 默认）。
  //
  // 首步窗口修复：先预绑 childId 并订阅 `agent/created`（见 armEarlyChildToolFilter），
  // 让 restrict 落在子代理第一条 prompt 之前；childId 与 parent/prompt 一样双写（rc.3 读顶层、
  // rc.1 读 request.*）。
  const earlyFilter = spec.toolFilter !== undefined && Object.keys(spec.toolFilter).length > 0
    ? spec.toolFilter
    : undefined;
  // childId **无条件**预分配（不只在有 toolFilter 时）：路由观察器也要用它，
  // 否则 startActivation 返回前无从判断「哪条 session/event 是自己这个 child」，
  // 并发时别家 child 的 request/header 会先把 16 格填满并把本 run 那条按 FIFO 淘汰。
  const earlyChildId = randomChildId();
  const continuationPolicy = continuationPoliciesFor(ctx).remember(earlyChildId, spec.toolFilter, spec.agentPreset);
  const early = earlyFilter !== undefined
    ? armEarlyChildToolFilter(ctx, earlyFilter, spec.degradeNotes, earlyChildId)
    : undefined;
  const activationSpec = {
    provider,
    label: spec.label,
    prompt,
    parent: spec.parent,
    ...(spec.agentPreset !== undefined ? { agentPreset: spec.agentPreset } : {}),
    ...(spec.agentOptions !== undefined ? { agentOptions: spec.agentOptions } : {}),
    // 预绑 childId（本地 backend 才支持；外部 backend 抛 UNSUPPORTED_CAPABILITY → 下面回退）
    ...(earlyChildId !== undefined ? { childId: earlyChildId } : {}),
    // 旧形状（0.2.2-rc.1 宿主读取）：与上面顶层的同一份数据
    request: {
      prompt,
      parent: spec.parent,
      ...(spec.agentPreset !== undefined ? { agentPreset: spec.agentPreset } : {}),
      ...(spec.agentOptions !== undefined ? { agentOptions: spec.agentOptions } : {}),
      ...(earlyChildId !== undefined ? { childId: earlyChildId } : {}),
    },
    ...(signal !== undefined ? { signal } : {}),
    delivery: "caller",
  };
  // A · 派发前契约自检：**在 await 之前**校验自己构造的对象确实双写了
  // 顶层 parent/prompt 与 request.parent/prompt。这一步只读、不 spawn、零副作用：
  // 目的不是探测宿主，而是把「我们自己的双写被改坏」在派发前变成可读错误，
  // 而不是等宿主读到 undefined 抛裸 TypeError（Cannot read properties of undefined (reading 'id')）。
  assertDualActivationSpec(activationSpec, spec.label);
  // 路由观察器：**必须在 startActivation 之前**订阅 `session/event`。
  // rc.5 的 finishDisposal 先 await dispose() 再 resolve(result)（dsh-subagent/src/manager.ts:1077-1114），
  // 等调用方拿到 run.result 时子会话早已释放，「result 之后回读」拿不到任何东西 —— 只有「子会话
  // 自己提交 request/header 的那一刻」还在释放之前，所以观察必须前置。订阅只收 request/header、
  // 只留折好的 RouteEpochView（无原始 header / 无 session 引用），绑定后只认自己那个 childId；
  // dispose 时退订清表（见下方返回句柄的 dispose 包装），不扫盘、不枚举会话。
  // 预分配 id 立刻登记：窗口期（startActivation resolve 之前）就把它标成「本 run 的」，
  // 观察器淘汰时永远不选它 → 并发里别家 child 的 header 再多也挤不掉自己那条。
  // 这里**不 bind**：外部 backend 会忽略 spec.childId（rc.5 manager.ts:457），真实 id 由回执给出，
  // 过早 bind 会把「我自己那条真 header」也挡在门外；回执到手后再 bind 收敛。
  const routeObserver = RouteEpochObserver.attach(ctx);
  routeObserver?.expect(earlyChildId);
  let receipt: any;
  try {
    receipt = await subagents.startActivation(activationSpec);
  } catch (err) {
    // 预绑 childId 的兼容回退：外部 backend（provider 无 prepareContinuable）不支持
    // 「reserved child ids」（rc.1 lib/index.js:3053 / rc.5 manager.ts:1527-1532 前后的能力校验）。
    // 这类环境拿不到提前窗口，退化为旧路径（receipt 之后裁剪）比直接派发失败更可取；
    // restrict 的 fail-closed 语义仍由后面的施加失败分支保证。
    const message = err instanceof Error ? err.message : String(err);
    if (/UNSUPPORTED_CAPABILITY|reserved child ids|local backend/i.test(message)) {
      early?.dispose();
      delete (activationSpec as { childId?: string }).childId;
      delete (activationSpec.request as { childId?: string }).childId;
      try {
        receipt = await subagents.startActivation(activationSpec);
      } catch (retryError) {
        continuationPolicy.forget();
        early?.dispose();
        routeObserver?.close();
        throw wrapActivationError(retryError);
      }
    } else {
      continuationPolicy.forget();
      early?.dispose();
      routeObserver?.close();
      throw wrapActivationError(err);
    }
  }
  // A · 失败归因增强：宿主若再迁一层/改字段名，仍会抛裸 TypeError。
  // describeActivationContractError 只对「读 undefined 的 id/parent/prompt」这类特征返回归因文本；
  // **原始 message 一律保留**（由调用方拼在本条错误尾部）——既有测试把报错原文当契约，
  // 且吞掉原文会让现场排查失去宿主侧的准确信息。
  // 绑定本次 owned child：此后只保留它的快照（别家会话事件直接丢弃），并发批量不会串线。
  // 回执上的 id 才是权威（宿主可能忽略预分配 childId —— rc.5 外部 backend 直接把 childId
  // 从 spec 里丢掉，manager.ts:457）：与预分配 id 不同就换绑，两个 id 都留在 expected 里。
  const actualChildId = typeof receipt?.childId === "string" && receipt.childId.length > 0
    ? receipt.childId
    : undefined;
  if (actualChildId !== undefined) {
    routeObserver?.expect(actualChildId);
    routeObserver?.bind(actualChildId);
  }
  try {
    if (actualChildId !== undefined) continuationPolicy.rebind(actualChildId);
    else continuationPolicy.forget();
    // 早鸟监听是否已经把 restrict 落到了子代理首步之前：
    //   - 是 → 不再重复施加（restrict 是层追加，重复会叠两层 allow，语义虽然相同但台账会脏）；
    //   - 否 → 回退旧路径，用 receipt.childId 立刻补（宿主忽略了预绑 id / 事件没送达都在这里兜住）。
    const earlyError = early?.error?.();
    if (earlyError !== undefined) throw earlyError;
    const appliedFilter = early?.applied?.() === true
      ? early.filter()
      : applyChildToolFilterDirectly(ctx, actualChildId, spec.toolFilter, spec.degradeNotes);
    // 普通 spawn 的兼容放行不等于已验证工具边界，尤其不能把施加失败的
    // undefined 写成「原策略明确无裁剪」，让后续 strict 续作获得全量工具。
    if (spec.toolFilter !== undefined && appliedFilter === undefined) continuationPolicy.forget();
    else continuationPolicy.setFilter(appliedFilter);
  } catch (error) {
    continuationPolicy.forget();
    // fail-closed：档位子代理的权限边界只由裁剪决定，裁剪没施加上就回收子运行并让派发失败，
    // 绝不放行（放行 = 子代理带着父组合的全量工具跑，只读代理也能写盘/跑 shell）。
    // 失败回收可能异步拒绝；同时消费 result，避免受拒派发留下无主 rejection。
    void Promise.resolve(receipt?.result).catch(() => {});
    void Promise.resolve().then(() => receipt?.dispose?.()).catch(() => {});
    routeObserver?.close();
    throw error;
  } finally {
    early?.dispose();
  }
  // 不从启动时间倒数：即使旧任务运行超过 10 分钟，结算后仍有完整复用窗口。
  void Promise.resolve(receipt.result).then(continuationPolicy.finish, continuationPolicy.finish);
  return {
    id: receipt.childId,
    result: receipt.result,
    // 观察器的生命周期跟随句柄：dispose 后不再需要 request/header 证据 → 同一时刻退订清表。
    dispose: async () => {
      try {
        await receipt.dispose();
      } finally {
        continuationPolicy.finish();
        routeObserver?.close();
      }
    },
    routeObserver,
  };
}

/** 从 DelegateConfig 提取 envContract */
export function createEnvContract(config: DelegateConfig): { enabled: boolean; text?: string } {
  return {
    enabled: config.delegateEnvContract?.enabled ?? true,
    text: config.delegateEnvContract?.text,
  };
}

/** 归一化后的环境契约签名配置（createEnvSig 输出：use/ttlMs/confirmCount 已保证有值） */
export interface NormalizedEnvSig {
  use: "auto" | "off" | "manual";
  ttlMs: number;
  confirmCount: number;
  contract?: EnvContractFacts;
  errorCategories?: string[];
  cachePath?: string;
}

/** 从 DelegateConfig 提取 envSig 归一配置 */
export function createEnvSig(config: DelegateConfig): NormalizedEnvSig {
  return {
    use: (config.envSignatures?.use ?? "auto") as "auto" | "off" | "manual",
    ttlMs: Math.max(0, config.envSignatures?.ttlMs ?? 604_800_000),
    confirmCount: Math.max(1, Math.trunc(config.envSignatures?.confirmCount ?? 2)),
    contract: config.envSignatures?.contract,
    errorCategories: config.envSignatures?.errorCategories,
    cachePath: config.envSignatures?.cachePath,
  };
}

/** delegate / delegate_batch 共用 output 配置 */
export const DELEGATE_OUTPUT_CONFIG = {
  schema: { type: "string" as const },
  render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: String(value) }],
} as const;

/** 归一化工具参数（S4）：空白折叠 + 截断，用于「同工具名 + 同参数」比较 */
function normalizeArguments(args: unknown): string {
  let raw: string;
  if (typeof args === "string") raw = args;
  else {
    try { raw = JSON.stringify(args); } catch { raw = String(args); }
  }
  return raw.replace(/\s+/g, " ").trim().slice(0, 200);
}

/**
 * 错误文本脱敏（单点、纯函数、可单测）：
 * 上游 provider 常把请求头或 env 原文回显进错误文本，而该文本会进 error.message / err.cause
 * 与模型上下文 —— 一律把值换成 `***`。只做替换，不改长度以外的任何格式（裁剪在调用方）。
 * 覆盖四类：OpenAI 风格密钥、Bearer 头、`key=value` 形式（保留键名）、URL 查询串里的值。
 */
export function maskSecrets(text: string): string {
  return text
    // ① OpenAI 风格密钥：sk-abcdefgh12345678
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-***")
    // ② Authorization: Bearer <token>
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/g, "Bearer ***")
    // ③ 键值形式（保留键名）：api_key=xxx / token: xxx / secret=… / password=…
    .replace(
      /\b(api[_-]?key|token|secret|password)(\s*[:=]\s*)[^\s&,"']{6,}/gi,
      (_m: string, key: string, sep: string) => key + sep + "***",
    )
    // ④ URL 查询串：?key=… / &token=…（值为空或过短时不误伤）
    .replace(/([?&](?:api[_-]?key|key|token|secret|password)=)[^&\s"']{6,}/gi,
      (_m: string, prefix: string) => prefix + "***");
}

/**
 * 真实失败原因归一（delegate / delegate_batch 共用）：
 * 宿主把子代理失败归一成 stopReason="error" 时会丢掉 error 载荷 → 本地进程内 spawn 拿不到
 * diagnostic。这里从「catch 到的 err」或「结算结果对象上残留的 error/message/cause」剥壳取出
 * 可读文本：单行化（复用既有 `replace(/\s+/g, " ")` 写法）→ 脱敏（maskSecrets）→
 * 截断到 200 字符，避免一整页 HTML/堆栈（或明文密钥）进入模型上下文。
 */
export function describeFailureDetail(value: unknown): string | undefined {
  const seen = new Set<unknown>();
  let cur: any = value;
  let text: string | undefined;
  while (cur !== null && cur !== undefined && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    const next = cur.error ?? cur.errorMessage ?? cur.failure ?? cur.message ?? cur.cause;
    if (next === cur || next === null || next === undefined) break;
    cur = next;
  }
  if (typeof cur === "string") text = cur;
  else if (cur !== null && cur !== undefined && typeof cur !== "object") text = String(cur);
  if (text === undefined) return undefined;
  // 顺序固定：先单行化（换行折成空格，「键名: 值」规则才认得出）→ 再脱敏 → 最后截断。
  const oneLine = maskSecrets(text.replace(/\s+/g, " ").trim());
  if (oneLine.length === 0) return undefined;
  return oneLine.length > 200 ? oneLine.slice(0, 200) + "…" : oneLine;
}

/**
 * N2 停滞看门狗（P3-1）：spawn 前挂到全局 session/event 总线，按 run.id 归属子代理事件，
 * 增量维护 S1-S4 信号状态，事件驱动 + 定时判定「停滞」，触发时经回调中止（ac.abort()）。
 * 纯观测器：不修改子代理内容，只决定「是否提前中止」（控制侧动作）。
 * 组合判定：S1 或（S2/S3/S4 任一），且「距最近一次成功工具结果 > graceMs」（最近成功过不触发）。
 */
export class StallWatchdog {
  private readonly cfg: Required<StallDetectorConfig>;
  private readonly onStall: (info: StallInfo) => void;
  private readonly onAdvisory: ((info: StallInfo) => void) | undefined;
  private off: (() => void) | null = null;
  private timer: any = null;
  private boundId: string | null = null;
  private buffer = new Map<string, any[]>();
  private triggered = false;
  private readonly maxBuffer = 5000;
  /** advisory（只告警不中止）记账：sent=是否已发过告警；since=首次告警时刻；signals=当时的档位 */
  private advisory = { sent: false, since: 0, signals: [] as string[] };

  // 观测状态（每次 spawn 全新）
  private s = {
    lastToolAt: 0,
    lastToolResultAt: 0,       // 距上次工具结果（S2 用）
    lastSuccessAt: 0,          // 距最近一次成功工具结果（宽限窗口用；0 = 尚无成功）
    lastReasoningAt: 0,        // 最近一次推理产出时刻（仅诊断参考）
    lastActivityAt: 0,         // 最近一次任意活动（工具调用/工具结果/推理/正文输出）时刻（S2 用）
    lastReasoningIndex: -1,    // 最近 reasoning-delta 的 index（按块计数，S3 用）
    sawReasoningChunks: false, // 是否已见到 chunk 级推理事件（避免与 message 级重复计数）
    reasoningStreak: 0,        // 连续推理块且期间 0 次工具调用（S3）
    consecutiveErrors: 0,      // 连续同类错误次数（S1）
    lastErrorSig: null as string | null,
    loopStreak: 0,             // 同工具+同参数且结果错误连续次数（S4）
    lastCallKey: null as string | null,
    pendingCall: null as { key: string; callId: unknown } | null,
  };

  constructor(cfg: StallDetectorConfig, onStall: (info: StallInfo) => void, onAdvisory?: (info: StallInfo) => void) {
    const idleMs = Math.max(0, cfg.idleMs ?? 600_000);
    this.cfg = {
      enabled: cfg.enabled ?? false,
      consecutiveErrors: Math.max(1, Math.trunc(cfg.consecutiveErrors ?? 3)),
      idleMs,
      reasoningWithoutAction: Math.max(1, Math.trunc(cfg.reasoningWithoutAction ?? 50)),
      loopCount: Math.max(1, Math.trunc(cfg.loopCount ?? 3)),
      graceMs: Math.max(0, cfg.graceMs ?? 30_000),
      recoverable: cfg.recoverable ?? true,
      advisorySignals: normalizeAdvisorySignals(cfg.advisorySignals),
      // 缺省 = idleMs × 2：S2/S3 告警后的兜底升级上限（单体 delegate 无 wallClock 兜底）
      advisoryMaxMs: Math.max(0, cfg.advisoryMaxMs ?? idleMs * 2),
      checkIntervalMs: Math.max(50, cfg.checkIntervalMs ?? 1000),
    };
    this.onStall = onStall;
    this.onAdvisory = onAdvisory;
  }

  /** 挂载事件总线监听与定时检查；ctx.on 缺失（无事件源）返回 false → 调用方按降级处理 */
  attach(ctx: any): boolean {
    if (this.off) return true;
    if (typeof ctx?.on !== "function") return false;
    this.off = ctx.on("session/event", (session: any, event: any) => {
      const sid = session?.id;
      if (this.boundId === null) {
        // start 返回前：按 session.id 缓冲，稍后取 run.id 对应部分（start 返回前事件可能已产生）
        if (typeof sid === "string") {
          let list = this.buffer.get(sid);
          if (!list) { list = []; this.buffer.set(sid, list); }
          if (list.length < this.maxBuffer) list.push(event);
        }
        return;
      }
      if (sid !== this.boundId) return;
      this.consume(event);
    });
    this.timer = setInterval(() => this.check(), this.cfg.checkIntervalMs);
    if (typeof this.timer?.unref === "function") this.timer.unref();
    return true;
  }

  /** start 返回后绑定 run.id，回放缓冲事件并立即判定一次 */
  bind(runId: string) {
    this.boundId = runId;
    const buffered = this.buffer.get(runId) ?? [];
    this.buffer.clear();
    for (const event of buffered) this.consume(event);
    this.check();
  }

  detach() {
    if (this.off) { try { this.off(); } catch { /* 已释放 */ } this.off = null; }
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.buffer.clear();
    this.boundId = null;
  }

  private consume(event: any) {
    const type = event?.type;
    const d = event?.data ?? {};
    const now = Date.now();
    if (type === "tool/call") {
      this.s.lastToolAt = now;
      this.s.lastActivityAt = now;
      this.s.pendingCall = { key: String(d?.name ?? "") + "|" + normalizeArguments(d?.arguments), callId: d?.callId };
      // 工具调用打断纯推理连击（S3 重置）
      this.s.reasoningStreak = 0;
      this.s.lastReasoningIndex = -1;
    } else if (type === "tool/result") {
      const isError = d?.message?.isError === true || d?.error != null;
      const callId = d?.message?.callId;
      const key = this.s.pendingCall && this.s.pendingCall.callId === callId
        ? this.s.pendingCall.key
        : (this.s.pendingCall?.key ?? "");
      this.s.pendingCall = null;
      this.s.lastToolAt = now;
      this.s.lastToolResultAt = now;
      this.s.lastActivityAt = now;
      if (isError) {
        // S1：归一化签名连续相同 → 连续计数；签名变化 → 重置为 1
        // S1 停滞检测依赖签名区分度，不做数字归一，否则不同数值错误会被并成一类而误判停滞
        const sig = normalizeErrorSignature(d, { digits: "keep" }) ?? "err:unknown";
        this.s.consecutiveErrors = sig === this.s.lastErrorSig ? this.s.consecutiveErrors + 1 : 1;
        this.s.lastErrorSig = sig;
        // S4：同工具名+同参数且结果错误 → 连击；key 变化重置
        if (key && key === this.s.lastCallKey) this.s.loopStreak++;
        else { this.s.lastCallKey = key || null; this.s.loopStreak = 1; }
      } else {
        // 成功工具结果：重置 S1/S3/S4，并刷新宽限窗口
        this.s.consecutiveErrors = 0;
        this.s.lastErrorSig = null;
        this.s.reasoningStreak = 0;
        this.s.lastReasoningIndex = -1;
        this.s.loopStreak = 0;
        this.s.lastCallKey = null;
        this.s.lastSuccessAt = now;
      }
    } else if (type === "assistant/chunk") {
      const chunk = d?.chunk;
      if (chunk?.type === "reasoning-delta") {
        this.s.sawReasoningChunks = true;
        this.s.lastReasoningAt = now;
        this.s.lastActivityAt = now;
        // 按块（index 变化）计数，避免同一块的多个 delta 重复累计
        if (chunk.index !== this.s.lastReasoningIndex) {
          this.s.reasoningStreak++;
          this.s.lastReasoningIndex = chunk.index;
        }
      } else if (chunk?.type === "text-delta") {
        // 正文输出也算活动（刷新 S2 空闲时钟）；但不得计入推理连击（避免误触 S3）
        this.s.lastActivityAt = now;
      }
    } else if (type === "assistant/message" && !this.s.sawReasoningChunks) {
      // 无 chunk 级事件的 transport 兜底：按 assistant/message 内容里的 reasoning 块计数
      const blocks = Array.isArray(d?.message?.content) ? d.message.content : [];
      this.s.lastActivityAt = now;
      if (blocks.some((b: any) => b?.type === "reasoning")) {
        this.s.lastReasoningAt = now;
        this.s.reasoningStreak++;
      }
    }
    this.check();
  }

  /** 清除 advisory 记账（条件不再满足 / 已中止）：新一轮条件满足重新计「持续」时长 */
  private resetAdvisory() {
    if (!this.advisory.sent && this.advisory.since === 0) return;
    this.advisory = { sent: false, since: 0, signals: [] };
  }

  /**
   * 统一判定：分两档。
   *   - **致命档** → 立即中止（`triggered` one-shot → `onStall` → `ac.abort()`，与改动前逐字同义）：
   *     S1 连续同类错误、S4 重复调用循环，以及**未被 `advisorySignals` 降级的** S2/S3。
   *   - **告警档** → 只发一次 warning（`onAdvisory`）后**继续评估**，不设 `triggered`：
   *     `advisorySignals` 内的 S2/S3；持续满足超过 `advisoryMaxMs` 才升级为中止。
   * 两档共用同一道 `graceMs` 门（最近成功过且未超宽限则既不中止也不告警）。
   */
  private check() {
    if (this.triggered) return;
    const s = this.s;
    const cfg = this.cfg;
    const now = Date.now();
    const s1 = s.consecutiveErrors >= cfg.consecutiveErrors;
    const s2 = s.lastActivityAt > 0 && (now - s.lastActivityAt) > cfg.idleMs;
    const s3 = s.reasoningStreak >= cfg.reasoningWithoutAction;
    const s4 = s.loopStreak >= cfg.loopCount;
    if (!s1 && !s2 && !s3 && !s4) { this.resetAdvisory(); return; }
    // 宽限窗口：最近成功过且未超宽限 → 既不中止也不告警（S2 的 graceMs 门语义保持不变）
    const graceOk = s.lastSuccessAt === 0 || (now - s.lastSuccessAt) > cfg.graceMs;
    if (!graceOk) { this.resetAdvisory(); return; }
    const advisoryOn = new Set(cfg.advisorySignals);
    const fatal: string[] = [];
    const advisoryNow: string[] = [];
    // S1/S4 恒为致命档：签名相同的错误连击与死循环必须先止血，不给配置开关
    if (s1) fatal.push("S1:连续同类错误x" + s.consecutiveErrors);
    if (s4) fatal.push("S4:重复调用循环x" + s.loopStreak);
    // S2/S3：命中 advisorySignals → 降级为告警档；未命中 → 保留旧杀戮权
    if (s2) (advisoryOn.has("S2") ? advisoryNow : fatal).push("S2:无结果空转");
    if (s3) (advisoryOn.has("S3") ? advisoryNow : fatal).push("S3:纯推理无动作x" + s.reasoningStreak);
    const silentMs = s.lastActivityAt > 0 ? now - s.lastActivityAt : -1;
    const sinceSuccess = s.lastSuccessAt === 0 ? "无" : (now - s.lastSuccessAt) + "ms";
    if (fatal.length > 0) {
      // 致命档：立即中止。此前已发过告警的，语义上是「升级」，诊断里说明。
      const escalated = this.advisory.sent;
      const fired = [...new Set(fatal.concat(advisoryNow).concat(this.advisory.signals))];
      const diag = "停滞检测触发 [" + fired.join(", ") + "]；距最近成功工具结果 " + sinceSuccess
        + "；最近工具结果 " + (s.lastToolResultAt === 0 ? "无" : (now - s.lastToolResultAt) + "ms 前")
        + (escalated ? "；已由停滞告警升级（告警持续 " + (now - this.advisory.since) + "ms）" : "");
      this.triggered = true;
      const info: StallInfo = {
        signals: fired,
        diagnostics: diag,
        ...(escalated ? { escalated: true } : {}),
      };
      // 延迟到微任务：避免在事件派发栈内重入中止；detach 后（run 已结束）不再触发
      queueMicrotask(() => { if (this.triggered && this.off) this.onStall(info); });
      return;
    }
    // 告警档：只在首次发一条 warning（不刷屏），不中止、不设 triggered → 继续评估
    if (!this.advisory.sent) {
      this.advisory = { sent: true, since: now, signals: advisoryNow.slice() };
      const info: StallInfo = {
        signals: advisoryNow.slice(),
        diagnostics: "停滞告警（未中止）[" + advisoryNow.join(", ") + "]；距最近活动 "
          + (silentMs < 0 ? "无" : silentMs + "ms")
          + "；持续满足超过 " + cfg.advisoryMaxMs + "ms 未恢复将升级为中止；距最近成功工具结果 " + sinceSuccess,
        advisory: true,
      };
      queueMicrotask(() => { if (this.off && !this.triggered) this.onAdvisory?.(info); });
      return;
    }
    // 已告警且条件仍持续满足：超过上限 → 升级为中止（单体 delegate 的墙钟兜底）
    const heldMs = now - this.advisory.since;
    if (heldMs > cfg.advisoryMaxMs) {
      const fired = [...new Set(this.advisory.signals.concat(advisoryNow))];
      this.triggered = true;
      const info: StallInfo = {
        signals: fired,
        diagnostics: "停滞检测触发（告警超上限，已升级为中止）[" + fired.join(", ") + "]；告警已持续 "
          + heldMs + "ms（上限 " + cfg.advisoryMaxMs + "ms）；距最近活动 "
          + (silentMs < 0 ? "无" : silentMs + "ms") + "；距最近成功工具结果 " + sinceSuccess,
        escalated: true,
      };
      queueMicrotask(() => { if (this.triggered && this.off) this.onStall(info); });
    }
  }
}

/**
 * 按 skill 名在**统一技能快照**（内置 COHUB_SKILLS ∪ config.customRoles）里匹配；
 * 缺失 / 未知 / 已禁用时兜底 co-fixer 并 warn。同时查找该 skill 的路由配置。
 *
 * 规范化：先 trim，空串/纯空白一律视为「未提供」。此前 `requestedSkill || "co-fixer"`
 * 只挡得住空串，挡不住 `"   "`（truthy → 走 unknown skill 分支），也让空缺的 skill
 * 直接以 undefined 进入 label 与 preset 解析（实测产出 `:undefined`）。
 *
 * 注意：路由查找使用规范化后的 requested（可能为空），而非兜底后的 skill 名 ——
 * 兜底来的 co-fixer 不该冒领用户在路由表里为 co-fixer 配置的 provider/model。
 *
 * 错误文案区分两种失败（自定义角色接线后才有意义）：
 *   - 名字不存在（拼错 / 未登记）→「未匹配任何角色」；
 *   - 名字存在但被 config.disabledSkills 禁用 →「存在但已被禁用，请改配置而非改名」。
 *
 * @param snapshot - 统一技能快照（缺省 = 仅内置角色；由调用方按当前 config 构造以支持热改）。
 * @returns fallback=true 表示 skill 缺失/空白、已兜底到 {@link DEFAULT_FALLBACK_SKILL}；
 *          role 为命中的参数化角色（含 tier / builtin，供 preset 与提示词注入使用）；
 *          note 为可选降级说明，由调用方推进 degradeNotes，最终出现在工具返回文本里。
 */
export function resolveSkillAndRoute(
  requestedSkill: string,
  getRoutes: SkillRouteSource,
  ctx: any,
  logger?: any,
  snapshot?: SkillSnapshot,
): {
  skill: CoHubSkill;
  role: ResolvedRole | undefined;
  route: SkillRouteConfig | undefined;
  fallback: boolean;
  note?: string;
} {
  const requested = (typeof requestedSkill === "string" ? requestedSkill : "").trim();
  const skillName = requested || DEFAULT_FALLBACK_SKILL;
  const fallback = requested.length === 0;
  // 回显用的 skill 名：先归一（首行 / 压空白 / 截断到 80 字符）再拼进 note。
  // 原始名字来自模型输入，可能超长、带换行或带 `]`，原样拼接会破坏返回文本的
  // `[...]` 单行结构，并能绕过结果预算；归一后长度有界、恒为单行。
  const echoName = firstLineClamped(skillName, SKILL_NAME_ECHO_MAX) || "unknown";
  const snap = snapshot ?? resolveSkillSnapshot();
  const lookup = snap.resolve(skillName);
  let role = lookup.ok ? lookup.role : undefined;
  // 失败原因单独取出（TS 无法从 role === undefined 反向收窄 lookup，故用局部常量表达）
  const missReason: "unknown" | "disabled" = lookup.ok ? "unknown" : lookup.reason;
  let note: string | undefined;
  if (role === undefined) {
    const reason = missReason;
    (logger ?? ctx.logger)?.warn?.('delegate: ' + (reason === "disabled" ? "disabled" : "unknown")
      + ' skill "' + skillName + '", falling back to co-fixer');
    // 兜底角色同样经快照解析（若它被自定义覆盖，仍按用户配置执行）；快照里彻底没有才回到内置常量
    const fallbackLookup = snap.resolve(DEFAULT_FALLBACK_SKILL);
    role = fallbackLookup.ok
      ? fallbackLookup.role
      : {
        skill: COHUB_SKILLS.find(s => s.name === DEFAULT_FALLBACK_SKILL)!,
        tier: resolveTier(DEFAULT_FALLBACK_SKILL),
        builtin: true,
      };
    // 拼错 / 未登记的 skill 名：角色与 preset 一起落到 co-fixer（实施类 write preset），
    // 原因必须回到返回文本，否则调用方只会看到「跑出一个 co-fixer」而不知道是自己写错了名字。
    note = reason === "disabled"
      ? '传入的 skill 名 "' + echoName + '" 存在但已被禁用（config.disabledSkills），已兜底为 '
        + DEFAULT_FALLBACK_SKILL + "，子代理档位同步回退为 rw-shell（继承父组合 + restrict 裁剪）"
        + "；如需使用请从禁用清单中移除，而不是改名"
      : '传入的 skill 名 "' + echoName + '" 未匹配任何角色（内置角色 + config.customRoles），已兜底为 '
        + DEFAULT_FALLBACK_SKILL + "，子代理档位同步回退为 rw-shell（继承父组合 + restrict 裁剪）";
  } else if (fallback) {
    (logger ?? ctx.logger)?.warn?.(
      "delegate: skill 未提供（缺字段/空串/纯空白），已兜底为 " + DEFAULT_FALLBACK_SKILL
      + "；schema 已要求必填，出现本告警说明调用绕过了参数校验",
    );
    note = "skill 未提供（缺字段/空串/纯空白），已兜底为 " + DEFAULT_FALLBACK_SKILL
      + "，子代理档位回退为 rw-shell（继承父组合 + restrict 裁剪）";
  }
  // 路由查找使用规范化后的 requested（可能为空），而非 skillName（兜底后）
  const route = (getRoutes() ?? []).find(s => s.name === requested);
  return { skill: role.skill, role, route, fallback, ...(note === undefined ? {} : { note }) };
}

/**
 * 波3 接入点：把「路由表上的启用等级」与「技能名对应的契约」一起解析出来。
 *
 * 本波（2b）只建管道：函数已就绪但**没有调用方**，因此对 delegate 行为零影响。
 * 波3 的注入点在本文件 `delegate` 工具 execute 内、`resolveSkillAndRoute` 之后 /
 * spawn prompt 组装之前：拿到 `{ schema, level }`，level !== "off" 且有 schema 时
 * 用 `describeContractForPrompt(schema)` 追加一段契约说明，子代理返回后再用
 * `validateAgainstContract` 判定（lite=标记 / strict=重写一次）。
 *
 * @param skillName 兜底后的技能名（COHUB_SKILLS[].name）
 * @param route resolveSkillAndRoute 返回的路由条目（其上的 outputContract 缺省视为 off）
 */
export function resolveRouteOutputContract(
  skillName: string,
  route: SkillRouteConfig | undefined,
): { schema?: OutputContractSchema; level: OutputContractLevel } {
  return resolveOutputContract(skillName, route?.outputContract);
}

/**
 * 生成 descriptor label 里的 skill 片段：兜底时显式标注 `(default:co-fixer)`，
 * 绝不把 undefined/空串塞进 label（label 是事后排查的唯一锚点）。
 */
export function formatSkillLabel(skill: CoHubSkill, fallback: boolean): string {
  return fallback ? skill.name + " (default:" + DEFAULT_FALLBACK_SKILL + ")" : skill.name;
}

/**
 * 归一化推理强度：非字符串 / 空串 / 纯空白 一律视为「未配置」（undefined）。
 *
 * 必须归一化空串：官方设置页的文本字段被清空时会写回 ""（schemastery 的可选 string
 * 保留 ""，实测不吞空串），若把 "" 传给 DSH，会被当成一个显式档位去校验，
 * 以 UNSUPPORTED_REASONING_EFFORT 硬失败。
 */
export function normalizeReasoningEffort(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 根据路由配置构造 agentOptions。
 *
 * 三种出口（DSH 语义见 dsh-subagent resolveChildAgentOptions）：
 *   ① 配了 provider 且 provider 可用 → 覆盖 provider/model(/maxTokens/reasoningEffort)；
 *   ② 未配 provider、但配了 reasoningEffort → **只交出 { reasoningEffort }**
 *      （provider/model 仍继承父会话）。这是有意为之：DSH 先继承父的 provider/model/
 *      reasoningEffort/maxTokens，再展开 requested（本函数的返回值）覆盖，因此「只配强度、
 *      不配模型」是官方支持的差异化配置（例如让 co-explorer 用 low、co-oracle 用 high，
 *      两者都跑父会话的模型）。旧版此处 `if (!route?.provider) return undefined;` 会把这种
 *      配置静默丢弃。
 *   ③ 未配 provider 且未配强度 / provider 配了但不在可用集合 → 返回 undefined（完全继承，
 *      与旧行为一致）。provider 不可用时连强度一起丢弃：此时子代理会落到父会话的
 *      provider+model，而那段强度未必被父模型支持（会硬失败），保持「配置失效即完全继承」
 *      这一既有安全语义，只记一条告警。
 *
 * 模型回退（P4-1）：route 只配了 provider、没配 model 时**不能**只交出 provider ——
 * 子代理会回落到父会话的模型名，而该模型名往往不属于这个 provider，请求在发出前就会以
 * `UNKNOWN_MODEL` 失败（DSH 实测：provider: tokenproto + 继承父模型 deepseek-flash → 秒失败）。
 * 这里改为向该 provider 查询模型目录并取第一个（适配器偏好顺序的第一项）作为回退模型，
 * 使「留空则继承」退化为「用该 provider 自己的默认模型」这一安全语义。
 * 查询失败或无可用模型时保持原样（不传 model），维持旧行为，交由上层报错。
 *
 * reasoningEffort 预校验（fail-soft）：DSH 在发出请求前用模型目录校验档位，不支持的档位
 * 直接抛 UNSUPPORTED_REASONING_EFFORT（"no clamping or aliasing is performed"）。为免
 * 「改了个档位导致整次委派秒失败」，这里在 provider+model 都确定时先用 resolveModelInfo
 * 查该模型的 efforts，不支持就丢弃强度并告警（委派照常进行，只是按模型默认档跑）。
 * 无法判定时（无 resolveModelInfo / 查询抛错 / model 未定）一律放行，不改变既有行为。
 */
/**
 * P1-2 模型分层默认值：路由表未显式配置时，按 skill 名给保守默认。
 *
 * 用户已配置的字段**永远优先**——本函数只提供缺省值，绝不覆盖任何显式配置。
 * 依据：统一「高推理档 + 大输出预算」会让只做定位/读图的代理白付延迟与输出预算；
 * 探索类只降推理强度；实施类（co-fixer）不再设输出上限，完全继承 provider 默认 maxTokens；
 * 规划类（co-planner）同样**不设输出上限**（0.31.0 起移除 4096 硬编码：长计划改为先写文件
 * 再回摘要，输出由落盘文件承接），完全继承 provider 默认。
 * 其余代理（oracle / council / designer / rule-*）保持不动（完全继承父会话）。
 *
 * @param skillName 兜底后的 skill 名（COHUB_SKILLS 中的 name）
 * @returns 该 skill 的缺省 agentOptions 片段；无分层默认时 undefined
 */
export function skillTierDefaults(skillName: string | undefined): Record<string, unknown> | undefined {
  switch (skillName) {
    case "co-explorer":
    case "co-librarian":
    case "co-observer":
      return { reasoningEffort: "low" };
    default:
      return undefined;
  }
}

/**
 * 把 skill 路由配置翻译成 spawn 的 agentOptions（共享给 delegate / delegate_batch）。
 *
 * onDegrade（可选）：三处 **fail-soft 静默降级**的观测出口——用户配的 provider / model /
 * 推理强度没生效时，把「配了什么、实际用了什么、为什么」结构化成一条 {@link DegradeNote}
 * 交给调用方（delegate 侧进返回文本末尾，batch 侧进该 task 的 degrade 字段）。
 * **不传时完全无副作用**（返回值、日志、返回文本均与改动前逐字一致）。
 */
export async function buildAgentOptions(
  route: SkillRouteConfig | undefined,
  ctx: any,
  skillName?: string,
  onDegrade?: (note: DegradeNote) => void,
  parent?: any,
): Promise<Record<string, unknown> | undefined> {
  const tier = skillTierDefaults(skillName);
  const effort = normalizeReasoningEffort(route?.reasoningEffort);

  // 继承模型也要预校验。DSH 0.3 在启动子会话前就会拒绝不支持的 low 等档位。
  // 与 parentAgentOptionsForDelegation 一样读取当前选择，不能拿创建时的旧模型覆盖用户切换。
  if (!route?.provider) {
    const merged: Record<string, unknown> = {};
    const effectiveEffort = effort ?? normalizeReasoningEffort(tier?.reasoningEffort);
    if (effectiveEffort) {
      const current = parent?.model?.current?.() ?? parent?.options;
      const support = current?.provider && current?.model
        ? await resolveReasoningEffortSupport(current.provider, current.model, effectiveEffort, ctx)
        : undefined;
      if (support?.supported !== false) merged.reasoningEffort = effectiveEffort;
      else if (effort) notifyRouteDegrade(onDegrade, {
        id: "route-effort",
        what: "推理强度未生效",
        effect: "已忽略该强度，子代理继承父会话设置",
        reason: `父模型 ${current.provider}/${current.model} 不支持推理强度 ${effort}`,
      });
    }
    if (typeof tier?.maxTokens === "number") merged.maxTokens = tier.maxTokens;
    return Object.keys(merged).length > 0 ? merged : undefined;
  }

  const available = new Set<string>(ctx.llm.listProviders().map((p: any) => p.id));
  if (!available.has(route.provider)) {
    if (effort) {
      ctx.logger?.warn?.(
        '[cohub route] ' + route.name + ' 配置的 provider "' + route.provider
        + '" 当前不可用，推理强度 "' + effort + '" 一并忽略（完全继承父会话）',
      );
    }
    // 静默降级点①：provider 不在注册表 → 返回 undefined 等于**整条路由作废**。
    // 调用方原先只看到「跑出来的模型不是我要的」，因此这里写全可操作信息。
    notifyRouteDegrade(onDegrade, {
      id: "route-provider",
      what: "路由 provider 未注册",
      effect: "该 skill 的 provider/model 全部未生效，子代理继承父会话模型",
      reason: '配置的 provider "' + route.provider
        + '" 未注册（可用：' + describeAvailableProviders(available) + "）",
    });
    return undefined;
  }

  const options: Record<string, unknown> = { provider: route.provider };
  if (route.model) {
    options.model = route.model;
  } else {
    const fallback = await resolveProviderFallbackModel(route.provider, ctx);
    if (fallback) {
      options.model = fallback;
      ctx.logger?.info?.(
        '[cohub route] ' + route.name + ' 未配置 model，回退为 provider "'
        + route.provider + '" 的首个模型 "' + fallback + '"',
      );
      // 静默降级点②：用户没配 model → 实际用的是目录首个模型（多半不是用户预期的那个）
      notifyRouteDegrade(onDegrade, {
        id: "route-model",
        what: "路由未配置 model",
        effect: "该 skill 实际使用回退模型",
        reason: 'provider "' + route.provider + '" 未配置 model，已回退到该目录首个模型 "'
          + fallback + '"',
      });
    } else {
      // 连回退模型都解析不到：只有 warn（与改动前逐字一致）——这条不是「用户配了但没生效」，
      // 而是「provider 目录本身不可读」，报不进 provider/model/effort 三类的可操作提示。
      ctx.logger?.warn?.(
        '[cohub route] ' + route.name + ' 未配置 model，且无法解析 provider "'
        + route.provider + '" 的可用模型；将继承父会话模型（可能因模型不属于该 provider 而失败）',
      );
    }
  }
  if (route.maxTokens) options.maxTokens = route.maxTokens;
  else if (typeof tier?.maxTokens === "number") options.maxTokens = tier.maxTokens;
  // P1-2：分层默认的推理强度同样走预校验（fail-soft，判定不了时放行）
  const effectiveEffort = effort ?? normalizeReasoningEffort(tier?.reasoningEffort);
  if (effectiveEffort) {
    const eff = effectiveEffort;
    // 预校验只在 provider+model 都确定时进行（model 可能是上面解析出的回退模型）
    const support = await resolveReasoningEffortSupport(
      route.provider,
      options.model as string | undefined,
      eff,
      ctx,
    );
    if (support.supported === false) {
      ctx.logger?.warn?.(
        '[cohub route] ' + route.name + ' 的模型 "' + route.provider + '/' + String(options.model)
        + '" 不支持推理强度 "' + eff + '"，已忽略该强度（按模型默认档执行）',
      );
      // 静默降级点③：强度被丢弃 → 实际按模型默认档跑（用户以为配了 max）。
      // 仅在「模型给出了支持清单、而配置的档位不在其中」时提示：这种才有可操作信息
      //（换档位 / 换模型）；模型完全不暴露档位（efforts 空）时保持旧行为，只有 warn。
      if ((support.efforts?.length ?? 0) > 0) {
        notifyRouteDegrade(onDegrade, {
          id: "route-effort",
          what: "推理强度未生效",
          effect: "该强度已丢弃，子代理按模型默认档执行",
          reason: '配置的强度 "' + eff + '" 不被模型 "' + route.provider + '/' + String(options.model)
            + '" 支持（支持：' + describeSupportedEfforts(support.efforts) + "）",
        });
      }
    } else {
      options.reasoningEffort = eff;
    }
  }
  return options;
}

// ── 嵌套委派上限（depth guard） ──────────────────────────────────────────
//
// 依据（真实会话实测）：一条 `main → planner(1) → oracle(2) → explorer(3) → 更深(4)` 的
// 4 层嵌套链，最深层跑 59s **只调了一次 skill 就结束**——每多一层，子代理就要各自重建一份
// 完整上下文（系统提示 + 工具表 + skill brief），产出却逐层稀薄，是纯开销。
//
// 数据来源（已核对 DSH 本体 asar 内 `@deepseek-ai/dsh-subagent/lib/types/depth.js`）：
//   export function delegationDepthOf(agent) {
//     const runtime = agent.options.subagentDepth;
//     ...
//     return Math.max(agent.session.header.delegationDepth ?? 0, runtime ?? 0);
//   }
// 即官方口径是「会话 header 里持久化的 delegationDepth」与「运行期 options.subagentDepth」
// 取较大者。session header 就是会话日志首行那个 `{"type":"session",...}` 对象，实测确实带
// `delegationDepth` 字段（主会话为 0），本插件取父会话 id 时用的 `exec.agent.session.header.id`
// 与该对象是同一处，故 `agent.session.header.delegationDepth` 是可靠主来源。
//
// 三态（fail-open）：拿得到且 depth < MAX → 放行；拿得到且 depth ≥ MAX → 直接拒绝；
// 三处候选全缺失/非法且 header 未标记 `origin === "subagent"` → **warn 后放行**（返回 undefined）：
// 宿主版本差异不该让编排直接瘫痪，深度元数据读不到时按兼容策略继续，只留诊断日志备查。
// 代价是一条可能无限嵌套的链也能派生（见文件末尾 risk 说明）。

/** 嵌套委派上限：1 = 子代理不可再派子代理（主代理 depth=0 仍可派 1 层） */
export const MAX_DELEGATION_DEPTH = 1;

/**
 * 取当前 agent 的嵌套委派深度（0 = 主代理；1 = 一层子代理）。
 *
 * 逐层探测，任一层能给出合法值即返回；同时读 header（持久化）与 options（运行期），
 * 取较大者以复刻官方 `delegationDepthOf` 的 Math.max 语义。
 *
 * 兜底：header 明确标记 `origin === "subagent"` 却没写深度时按 1 层处理——子会话的
 * header 由 DSH 自己写入（`origin: "subagent"` 与 `delegationDepth` 总是同时出现），
 * 因此这条兜底只在极老版本上才会生效，语义仍是「我是子代理」。
 *
 * @param agent 调用方 agent（`exec.agent`）
 * @returns 深度；所有候选都取不到时 undefined（调用方据此**放行**，见 guardDelegationDepth）
 */
export function resolveDelegationDepth(agent: any): number | undefined {
  const header = agent?.session?.header;
  const candidates: unknown[] = [
    header?.delegationDepth,        // 主来源：会话 header 里持久化的深度
    agent?.options?.subagentDepth,  // 运行期镜像（官方取两者较大者）
    agent?.session?.delegationDepth, // 防御：某些版本把深度挂在 session 本体上
  ];
  let depth: number | undefined;
  for (const value of candidates) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) continue;
    depth = depth === undefined ? value : Math.max(depth, value);
  }
  if (depth === undefined && header?.origin === "subagent") return MAX_DELEGATION_DEPTH;
  return depth;
}

/**
 * 把一个深度候选值渲染成「原始值(typeof)」诊断片段，如 `undefined(undefined)` / `"0"(string)`。
 *
 * 仅用于「深度无法判定」路径的 warn：resolveDelegationDepth 会静默跳过非 number 的候选，
 * 若只报「缺失或非法」，就无法区分**元数据真缺失**与**类型写错（宿主写成字符串 "0"）**。
 */
function describeDepthCandidate(value: unknown): string {
  const kind = value === null ? "null" : typeof value;
  const shown = typeof value === "string" ? JSON.stringify(value) : String(value);
  return shown + "(" + kind + ")";
}

/** 取当前 Agent 预设 id 失败时的节流标记：进程内只 warn 一次，避免每次派发刷屏 */
let presetIdWarned = false;

/**
 * 取**当前会话的 Agent 预设 id**（团队限员的输入）。全程 fail-soft：任何一步取不到都返回 ""。
 *
 * 取法（按可靠性降序）：
 *   ① `ctx.reflect.get("agentPresets", false)` 拿宿主服务——不能走 inject：agentPresets 是可选
 *      服务，缺失时插件仍须正常启动；
 *   ② `agentPresets.composedPreset(agent.ctx)`：当前 agent 实际在跑的 preset id；
 *   ③ `agentPresets.presetForSession(agent.session)`：会话日志里最后记录的 preset id（兜底，
 *      用于 ② 不可用或抛错的宿主版本）。
 *
 * 返回 "" 的语义 = 无法判定，调用方按「不是团队预设 → 不限制」处理（与 fail-soft 纪律一致）。
 * 首次失败会 warn 一次（`[cohub team-filter]` 前缀），后续同类失败静默（节流）。
 *
 * @param ctx 插件上下文（import 的 ctx；只用 reflect.get）
 * @param agent 调用方 agent（`exec.agent`）
 * @param logger 可选日志器（缺省回落 ctx.logger）
 * @returns 预设 id（已 trim）；"" = 无法判定
 */
export function resolveAgentPresetId(ctx: any, agent: any, logger?: any): string {
  const warnOnce = (detail: string): void => {
    if (presetIdWarned) return;
    presetIdWarned = true;
    (logger ?? ctx?.logger)?.warn?.("[cohub team-filter] 取当前 Agent 预设失败（" + detail
      + "），本次按「不限制团队」处理；后续同类告警已节流");
  };
  try {
    const presets = ctx?.reflect?.get?.("agentPresets", false);
    if (!presets) {
      warnOnce("agentPresets 服务不可用");
      return "";
    }
    if (agent?.ctx !== undefined && typeof presets.composedPreset === "function") {
      try {
        const composed = presets.composedPreset(agent.ctx);
        if (typeof composed === "string" && composed.trim().length > 0) return composed.trim();
      } catch (error) {
        warnOnce("composedPreset 抛错：" + (error instanceof Error ? error.message : String(error)));
      }
    }
    if (agent?.session !== undefined && typeof presets.presetForSession === "function") {
      try {
        const stored = presets.presetForSession(agent.session);
        if (typeof stored === "string" && stored.trim().length > 0) return stored.trim();
      } catch (error) {
        warnOnce("presetForSession 抛错：" + (error instanceof Error ? error.message : String(error)));
      }
    }
  } catch (error) {
    warnOnce(error instanceof Error ? error.message : String(error));
  }
  return "";
}

/**
 * 嵌套委派守卫：子代理（depth ≥ MAX_DELEGATION_DEPTH）再派子代理时返回拒绝文案。
 *
 * 只读判定，无副作用（拿不到深度时打 `[cohub depth-guard]` warn 并**放行**，fail-open）。
 *
 * @param agent 调用方 agent（`exec.agent`）
 * @param logger 可选日志器（仅用于 warn）
 * @returns 拒绝文案；undefined = 放行
 */
export function guardDelegationDepth(agent: any, logger?: any): string | undefined {
  const depth = resolveDelegationDepth(agent);
  if (depth === undefined) {
    // fail-open：读不到深度时只 warn 后放行（与 commit 6c5c968 之前的行为一致）——宿主版本
    // 差异或元数据缺口不该让整条编排链拒绝服务。放行前仍打出三候选的原始值与 typeof，
    // 这样「元数据缺失」和「类型错（"0"）」在日志里可区分，排障照旧可用。
    const header = agent?.session?.header;
    logger?.warn?.("[cohub depth-guard] 深度候选原始值："
      + "header.delegationDepth=" + describeDepthCandidate(header?.delegationDepth)
      + " / options.subagentDepth=" + describeDepthCandidate(agent?.options?.subagentDepth)
      + " / session.delegationDepth=" + describeDepthCandidate(agent?.session?.delegationDepth)
      + " / header.origin=" + describeDepthCandidate(header?.origin));
    logger?.warn?.("[cohub depth-guard] 无法判定委派深度，按兼容策略放行（fail-open）"
      + "：session.header.delegationDepth / options.subagentDepth / session.delegationDepth 均缺失或非法，"
      + "且 header.origin 不是 \"subagent\"；本次委派继续执行，嵌套上限不再生效。"
      + "若上面某候选是字符串 \"0\" 之类的类型错误，请修宿主（合法值为 number 且为安全整数）");
    return undefined;
  }
  if (depth < MAX_DELEGATION_DEPTH) return undefined;
  return "拒绝：子代理不可再派子代理（当前嵌套 depth=" + depth + "，上限 " + MAX_DELEGATION_DEPTH
    + "）。请自己用 read/grep/glob 获取信息，或把需求回传主代理。";
}

/**
 * 取父会话 id（spill 落盘的归属命名空间）。
 *
 * 取法与官方消费方完全一致：`exec.agent.session.header.id`
 * （见 @deepseek-ai/dsh-spill-policy/lib/index.js 的 ownerSessionId）。
 *
 * @param exec 工具执行上下文
 * @returns 会话 id；缺失时 undefined（此后跳过落盘，只裁剪）
 */
export function resolveOwnerSessionId(exec: any): string | undefined {
  const id = exec?.agent?.session?.header?.id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

// ── 任务 #4：交接接入单发 delegate（协调器解析 + 终态摘要/详情） ─────────────────────────────

/** 一次 attempt 的交接停止结果（由致命档看门狗的「先交接再停」序列产出；失败出口与后台终态共用）。 */
export interface DelegateHandoffTerminal {
  readonly handoffId?: string;
  readonly requested: boolean;
  readonly delivered: boolean;
  /** 是否确认无响应（只有 delivered + 有观察通道 + 窗口到期 + 未完整回复 才为 true）。 */
  readonly unresponsive: boolean;
  readonly basis?: "unresponsive" | "forced" | "completed";
  readonly closed: boolean;
  /** M1：是否已进入挂起（hub phase=suspended + interrupt keepInbox:true，保留 Activation 等待主代理裁决）。 */
  readonly suspended?: boolean;
  readonly closeError?: string;
  /** 发起 / 序列异常的脱敏描述（不算无响应证据）。 */
  readonly error?: string;
  readonly summary?: string;
  readonly record?: HandoffRecord;
}

/**
 * 解析交接协调器（index.ts provide 的 cohubBackgroundHandoff 服务）：owner 的 ctx 优先、插件 ctx 兜底。
 * 找不到（旧宿主 / 嵌入测试未接线）返回 undefined → 调用方保持既有 stall 语义（立即中止，不等待窗口）。
 */
export function resolveBackgroundHandoffHub(ctx: any, owner?: any): BackgroundHandoffHub | undefined {
  const pick = (c: any): BackgroundHandoffHub | undefined => {
    if (!c) return undefined;
    try {
      const viaGet = typeof c.get === "function" ? c.get(COHUB_BACKGROUND_HANDOFF_SERVICE) : undefined;
      if (viaGet !== undefined && viaGet !== null) return viaGet as BackgroundHandoffHub;
    } catch { /* 落到 reflect 通道 */ }
    try {
      const viaReflect = c.reflect?.get?.(COHUB_BACKGROUND_HANDOFF_SERVICE, false);
      if (viaReflect !== undefined && viaReflect !== null) return viaReflect as BackgroundHandoffHub;
    } catch { /* 下一顺位 */ }
    try {
      const direct = c[COHUB_BACKGROUND_HANDOFF_SERVICE];
      if (direct !== undefined && direct !== null) return direct as BackgroundHandoffHub;
    } catch { /* 不可读属性：放弃 */ }
    return undefined;
  };
  const hub = pick(owner?.ctx) ?? pick(ctx);
  if (hub === undefined || hub === null) return undefined;
  if (typeof hub.requestHandoff !== "function" || typeof hub.closeHandoff !== "function") return undefined;
  return hub;
}

// ── 主动取消后台任务的「先交接再停」（delegate / delegate_batch 共用） ───────────────────────────
//
// 与超时/stall 交接的区别（主代理拍板契约）：
//   1. reason 固定为 "cancel"，走 requestHandoff → 轮询等子代理交齐五项或无响应窗口到期；
//   2. 窗口复用 hub.unresponsiveWindowMs（缺省/非法回退 10_000ms），硬上限 = deliveredAt + windowMs，
//      不因在途工具顺延而加长——取消等一个窗口已足够；
//   3. 收口走 closeHandoff(force: true) **而不是 suspendHandoff**：不留下等主代理裁决的挂起任务；
//      closeHandoff 完成 closePort 后发出 handoff/closed 事件，由 index.ts 的订阅把终态现场摘要推给主代理；
//   4. 本函数只负责「交接 + closeHandoff」，**不在这里 abort/dispose 子代理**：调用方在 await 本函数返回后
//      再执行自己的 fireInterrupt("cancelled") / inner abort / dispose，保证「先推摘要、后强停」；
//   5. 异常路径绝不卡住取消：requestHandoff 抛错或返回 ok!==true（投递失败/未下发/送达不明/容量满拒建）
//      时立即返回（投递失败但已登记的 reporting 记录用不 await 的后台 close 清理），调用方随即立即强停。

export interface CancelHandoffSequenceInput {
  readonly hub: BackgroundHandoffHub;
  readonly childSessionId: string;
  readonly taskId?: string;
  readonly jobId?: string;
  readonly attempt?: number;
  readonly dispatchId?: string;
  readonly ownerSessionId?: string;
  readonly skill?: string;
  readonly title?: string;
  /** 外部要求「立刻停、不再等交接」的信号（如父轮 abort / teardown）：触发即跳出轮询并 force close 后返回。 */
  readonly stopNow?: () => boolean;
}

export interface CancelHandoffSequenceResult {
  readonly requested: boolean;
  readonly delivered: boolean;
  readonly reportComplete: boolean;
  readonly closed: boolean;
  readonly handoffId?: string;
  readonly closeBasis?: string;
  readonly outcome: "reported" | "window-expired" | "delivery-failed" | "teardown" | "failed";
}

/**
 * 区分「用户/模型主动取消（job_kill、delegate_control cancel）」与「宿主/环境释放（teardown）」。
 * 只识别既有宿主与控制表使用的释放原因字面量（不新增任何枚举/状态/action）：
 * - dsh-jobs-local：owner dispose → 'owner disposed'，jobs service dispose → 'jobs service disposed'
 *   （job_kill 走 jobs.kill → job.cancel(reason)，其 reason 来自 job_kill 参数，不会是上述字面量）
 * - background-tasks.releaseSession 默认 reason 'owner-released'，dispose 传 'registry-disposed'
 */
export function isTeardownCancelReason(reason: unknown): boolean {
  if (typeof reason !== "string") return false;
  const value = reason.trim();
  return value === "owner-released"
    || value === "registry-disposed"
    || value === "owner disposed"
    || value === "jobs service disposed";
}

export async function runCancelHandoffSequence(
  input: CancelHandoffSequenceInput,
): Promise<CancelHandoffSequenceResult> {
  const hub = input.hub;
  let request: any;
  try {
    request = await hub.requestHandoff({
      ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
      attempt: typeof input.attempt === "number" && input.attempt > 0 ? input.attempt : 1,
      ...(input.dispatchId === undefined ? {} : { dispatchId: input.dispatchId }),
      ...(input.jobId === undefined ? {} : { jobId: input.jobId }),
      ...(input.ownerSessionId === undefined ? {} : { ownerSessionId: input.ownerSessionId }),
      childSessionId: input.childSessionId,
      runId: input.childSessionId,
      ...(input.skill === undefined ? {} : { skill: input.skill }),
      ...(input.title === undefined ? {} : { title: input.title }),
      reason: "cancel",
      readScene: true,
    } as any);
  } catch {
    return { requested: false, delivered: false, reportComplete: false, closed: false, outcome: "failed" };
  }
  const handoffId = typeof request?.handoffId === "string" ? request.handoffId : "";
  const reportCompleteNow = (): boolean => {
    try {
      return hub.getRecord(handoffId)?.report?.complete === true;
    } catch {
      return false;
    }
  };
  if (request?.ok !== true || handoffId.length === 0) {
    // 投递失败/未下发/送达不明：不构成等待窗口的理由，立即交还控制权让调用方立即强停；
    // 已落账但未关闭的 reporting 记录放后台 force close（不 await，绝不拖慢取消）。
    if (handoffId.length > 0) {
      try {
        const cleanup = hub.closeHandoff(handoffId, {
          force: true,
          reason: "主动取消交接未确认送达，立即收口强停",
        });
        void Promise.resolve(cleanup).catch(() => { /* 后台清理失败忽略 */ });
      } catch { /* 后台清理失败忽略 */ }
    }
    return {
      requested: true,
      delivered: false,
      reportComplete: reportCompleteNow(),
      closed: false,
      ...(handoffId.length > 0 ? { handoffId } : {}),
      outcome: "delivery-failed",
    };
  }

  const windowMs = typeof hub.unresponsiveWindowMs === "number" && Number.isFinite(hub.unresponsiveWindowMs) && hub.unresponsiveWindowMs > 0
    ? hub.unresponsiveWindowMs
    : 10_000;
  let deliveredAt = Date.now();
  try {
    const rec0 = hub.getRecord(handoffId);
    if (typeof rec0?.deliveredAt === "number" && Number.isFinite(rec0.deliveredAt)) deliveredAt = rec0.deliveredAt;
  } catch { /* 用当前时刻兜底 */ }
  // 取消窗口硬上限：送达时刻 + 一个无响应窗口，绝不因工具顺延加长。
  const hardDeadline = deliveredAt + windowMs;
  let outcome: CancelHandoffSequenceResult["outcome"] = "window-expired";
  for (;;) {
    if (input.stopNow?.() === true) {
      outcome = "teardown";
      break;
    }
    let rec: HandoffRecord | undefined;
    try { rec = hub.getRecord(handoffId); } catch { rec = undefined; }
    if (rec === undefined) {
      outcome = "failed";
      break;
    }
    if (rec.report?.complete === true) {
      outcome = "reported";
      break;
    }
    const now = Date.now();
    if (now >= hardDeadline) {
      outcome = "window-expired";
      break;
    }
    const sleepMs = Math.min(50, Math.max(1, hardDeadline - now));
    // 故意不 unref：取消交接窗口只有数秒，等待期间必须保持当前 node/bun 进程存活（与超时轮询一致；
    // raceWithTimeout 在 HEAD 原本就不 unref（其 :546 注释亦如此），这里同样不 unref，确保窗口到期必触发）。
    await new Promise<void>((resolve) => { setTimeout(resolve, sleepMs); });
  }

  if (outcome === "teardown") {
    // 交接窗口等待期间收到 teardown（父轮 abort / owner 释放等）：调用方已立即强停运行信号，
    // 这里绝不再 await 可能缓慢的 collectScene / closePort，放后台 force 收口清理 reporting 记录即可。
    try {
      const cleanup = hub.closeHandoff(handoffId, {
        force: true,
        reason: "主动取消交接期间 teardown，立即收口强停",
      });
      void Promise.resolve(cleanup).catch(() => { /* 后台收口失败忽略 */ });
    } catch { /* 后台收口失败忽略 */ }
    return {
      requested: true,
      delivered: true,
      reportComplete: reportCompleteNow(),
      closed: false,
      handoffId,
      outcome: "teardown",
    };
  }

  try { await hub.collectScene(handoffId); } catch { /* 观察缓存仍在，回读失败不阻塞收口 */ }
  let closeResult: any;
  try {
    closeResult = await hub.closeHandoff(handoffId, {
      force: true,
      reason: "主动取消（cancel）：交接后停止，不挂起待裁决",
    });
  } catch { /* closeHandoff 抛错也由调用方继续强停，不卡住取消 */ }
  return {
    requested: true,
    delivered: true,
    reportComplete: outcome === "reported" || reportCompleteNow(),
    closed: closeResult?.ok === true,
    handoffId,
    ...(closeResult?.basis === undefined ? {} : { closeBasis: String(closeResult.basis) }),
    outcome,
  };
}

/** 最后工具结果摘要（只取名称/状态/退出码；来源 = 交接现场的最近工具观察，非落盘核验）。 */
export function formatSceneToolDigest(record?: HandoffRecord): string {
  const scene = record?.scene;
  // 无交接 record 时不再给恒定占位：调用方（buildDelegateTimeoutDetail / buildDelegateTerminalSummary）
  // 用 normalizeToolDigest(input.toolDigest) 给出真实摘录或明写「无」。
  if (scene === undefined) return "无";
  const parts: string[] = [];
  for (const tool of scene.recentTools) {
    parts.push(tool.name + "[" + tool.status + (tool.exitCode === undefined ? "" : ", exit=" + tool.exitCode) + "]");
  }
  if (parts.length === 0) {
    for (const command of scene.commands) {
      parts.push(command.name + "[" + command.status + (command.exitCode === undefined ? "" : ", exit=" + command.exitCode) + "]");
    }
  }
  if (parts.length === 0) {
    return scene.readStatus === "ok" ? "（现场无工具调用记录）" : "（现场未读到：" + scene.readStatus + "）";
  }
  return parts.join(" · ");
}

/** 无交接 record 时，最后工具结果摘要的兜底文本：取不到就明写「无」，绝不留恒空占位。 */
function normalizeToolDigest(raw: string | undefined): string {
  const clean = typeof raw === "string" ? raw.trim() : "";
  return clean.length > 0 ? clean : "无";
}

// ── 无交接 record 时的安全摘录（与交接现场摘要同一套脱敏口径） ────────────────────────────────
// 只输出「工具名[状态(, exit=退出码)]」：不输出参数、不输出工具输出正文、不输出文件内容或凭据。

/** 命令类工具（小写短名）：只有它们才解析退出码，口径与 background-handoff.ts 的 classifyTool 一致。 */
const DIGEST_COMMAND_TOOLS: ReadonlySet<string> = new Set([
  "bash", "bash_command", "shell", "shell_command", "sh", "zsh", "exec", "execute", "execute_command",
  "run_command", "run_shell_command", "run", "command", "terminal", "pwsh", "powershell", "cmd",
  "process", "spawn", "start_process", "terminal_execute",
]);
/** 只扫最后多少条事件（有限窗口，绝不读全历史） */
const DIGEST_EVENT_WINDOW = 200;
/** 摘要最多展示最近几个工具 */
const DIGEST_TOOL_LIMIT = 3;
/** 摘录读取的墙钟上限（异常路径不能因为一次读取把终态摘要挂死） */
const DIGEST_READ_TIMEOUT_MS = 1_000;
/** 截断（max-tokens）partial 落盘的有界等待：超时回落纯裁剪，绝不把失败出口挂死。 */
const PARTIAL_SPILL_TIMEOUT_MS = 1_000;
/** 输出上限截断（max-tokens）自动续跑次数上限：最多 1 次（避免同一 prompt 反复撞上限、重复产出）。 */
const MAX_TOKENS_RETRY_LIMIT = 1;

function digestToolName(raw: unknown): string {
  const clean = String(raw ?? "").replace(/[^A-Za-z0-9._:/-]/g, "").slice(0, 48);
  return clean.length > 0 ? clean : "unknown";
}

function digestIsCommandTool(rawName: unknown): boolean {
  const lower = String(rawName ?? "").toLowerCase().trim();
  const short = lower.split(/[.:/]/).pop() ?? lower;
  return DIGEST_COMMAND_TOOLS.has(short);
}

function digestExitCode(text: string): number | undefined {
  const match = /(?:exit\s*code|exitcode|exit\s*status|退出码|退出状态)\s*[:：=]?\s*(-?\d{1,3})/i.exec(text);
  if (match === null) return undefined;
  const code = Number.parseInt(match[1], 10);
  return Number.isFinite(code) ? code : undefined;
}

/** 只取 type==='text' 的块（协议白名单），用于解析退出码；不取 reasoning / tool_call 等其它块 */
function digestTextBlocks(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}

function digestEventsOf(read: unknown): unknown[] {
  if (Array.isArray(read)) return read;
  if (read === null || typeof read !== "object") return [];
  const rec = read as Record<string, unknown>;
  if (Array.isArray(rec.events)) return rec.events;
  const session = rec.session;
  if (session !== null && typeof session === "object") {
    const events = (session as Record<string, unknown>).events;
    if (Array.isArray(events)) return events;
  }
  return [];
}

/**
 * 从已有的子会话事件（sessionQuery.readSession 的返回值 / 事件数组）里安全摘录「最后工具结果摘要」。
 * 形状与交接现场摘要一致：`name[status(, exit=N)]`，最近 ≤3 个，以 " · " 连接。
 * 关联口径：tool/call 的 data.callId ↔ tool/result 的 data.message.toolCallId（回退 data.toolCallId / data.callId），
 * 只按 id 关联、不按顺序猜。取不到任何工具调用记录返回 undefined（调用方写明「无」）。
 */
export function formatSessionToolDigest(read: unknown, windowEvents: number = DIGEST_EVENT_WINDOW): string | undefined {
  const all = digestEventsOf(read);
  if (all.length === 0) return undefined;
  const events = windowEvents > 0 && all.length > windowEvents ? all.slice(all.length - windowEvents) : all;
  interface DigestTool { name: string; status: "running" | "ok" | "failed"; exitCode?: number; command: boolean }
  const tools: DigestTool[] = [];
  const byCallId = new Map<string, DigestTool>();
  for (const event of events) {
    if (event === null || typeof event !== "object") continue;
    const e = event as { type?: unknown; data?: unknown };
    const type = typeof e.type === "string" ? e.type : "";
    if (type !== "tool/call" && type !== "tool/result") continue;
    const data = e.data !== null && typeof e.data === "object" && !Array.isArray(e.data) ? e.data as Record<string, unknown> : {};
    if (type === "tool/call") {
      const rawName = typeof data.name === "string" ? data.name : undefined;
      const entry: DigestTool = { name: digestToolName(rawName), status: "running", command: digestIsCommandTool(rawName) };
      tools.push(entry);
      const callId = typeof data.callId === "string" && data.callId.length > 0 ? data.callId : undefined;
      if (callId !== undefined) byCallId.set(callId, entry);
      continue;
    }
    const message = data.message !== null && typeof data.message === "object" && !Array.isArray(data.message)
      ? data.message as Record<string, unknown>
      : {};
    const toolCallId = typeof message.toolCallId === "string" && message.toolCallId.length > 0 ? message.toolCallId
      : typeof data.toolCallId === "string" && data.toolCallId.length > 0 ? data.toolCallId
        : typeof data.callId === "string" && data.callId.length > 0 ? data.callId : undefined;
    if (toolCallId === undefined) continue;
    const entry = byCallId.get(toolCallId);
    if (entry === undefined) continue;
    const error = data.error;
    const isError = message.isError === true
      || (error !== null && typeof error === "object" && Object.keys(error as object).length > 0);
    entry.status = isError ? "failed" : "ok";
    if (entry.command) {
      const exitCode = digestExitCode(digestTextBlocks(message.content).slice(0, 4000));
      if (exitCode !== undefined) entry.exitCode = exitCode;
    }
  }
  if (tools.length === 0) return undefined;
  const recent = tools.slice(Math.max(0, tools.length - DIGEST_TOOL_LIMIT));
  return recent.map((tool) => tool.name + "[" + tool.status + (tool.exitCode === undefined ? "" : ", exit=" + tool.exitCode) + "]").join(" · ");
}

/** 超时终态 detail 的输入事实。 */
export interface DelegateTimeoutDetailInput {
  readonly base: string;
  readonly attempts: number;
  readonly stopReason: string;
  readonly stall: StallInfo | null;
  readonly handoff?: DelegateHandoffTerminal;
  readonly skill?: string;
  /** 无交接 record 时的最后工具结果摘要（来自已有的安全摘录来源）；缺省 / 空 → 明写「无」。有 record 时以 record 现场为准。 */
  readonly toolDigest?: string;
}

/** 超时终态 detail：基础原文 + 最后阶段 + 最后工具结果摘要 + 明示「部分产出，非最终结论」。 */
export function buildDelegateTimeoutDetail(input: DelegateTimeoutDetailInput): string {
  const h = input.handoff;
  const stage: string[] = ["尝试 " + Math.max(1, input.attempts) + " 次"];
  if (input.stall !== null) {
    stage.push("停滞致命档" + (input.stall.escalated === true ? "（告警超上限升级）" : "") + " [" + input.stall.signals.join(", ") + "]");
  } else {
    stage.push("stopReason=" + (input.stopReason || "unknown"));
  }
  const turnEnd = h?.record?.scene?.turnEnd;
  if (turnEnd !== undefined) {
    stage.push("轮次结束=" + turnEnd.kind + (turnEnd.errorCode === undefined ? "" : "(" + turnEnd.errorCode + ")"));
  }
  if (h !== undefined) {
    // P1：延后收口（挂起未确认、有在途工具 → 保留子会话与现场到二次上限）与真正「已挂起待裁决」措辞必须区分：
    // 真挂起的 record.phase 已是 suspended/resuming；延后收口时 hub 仍停在 reporting（无法 claimVerdict）。
    const deferredHold = h.suspended === true && h.record !== undefined
      && h.record.phase !== "suspended" && h.record.phase !== "resuming";
    stage.push("交接 " + (h.handoffId ?? "-") + "：投递" + (h.delivered ? "已送达" : "未送达/送达不明")
      + "，无响应" + (h.unresponsive ? "是" : "否")
      + (h.suspended === true
        ? (deferredHold
          ? "，有在途工具：未强停（挂起未确认，保留子会话与现场，按二次上限到期收口）"
          : "，已挂起待主代理裁决（保留现场，不直接强停）")
        : "，关闭" + (h.closed ? "（" + (h.basis === "unresponsive" ? "确认无响应" : h.basis === "completed" ? "已完成交接" : "强制停止") + "）" : "未确认")));
  } else {
    stage.push("交接未发起");
  }
  return [
    input.base ?? "",
    "【最后阶段】" + stage.join(" · "),
    "【最后工具结果摘要】" + (h?.record !== undefined ? formatSceneToolDigest(h.record) : normalizeToolDigest(input.toolDigest)),
    "【说明】以上为部分产出，非最终结论（不得当作任务成功产出）。",
  ].join("\n");
}

/** 后台终态摘要的输入事实。 */
export interface DelegateTerminalSummaryInput {
  readonly skill?: string;
  readonly stopReason: string;
  readonly attempts: number;
  readonly stall: StallInfo | null;
  readonly partial: string;
  readonly handoff?: DelegateHandoffTerminal;
  /** 无交接 record 时的最后工具结果摘要（来自已有的安全摘录来源）；缺省 / 空 → 明写「无」。有 record 时以 record 摘要为准。 */
  readonly toolDigest?: string;
}

/**
 * 后台终态摘要（借宿主 job result 通道回传；≤ TERMINAL_HANDOFF_SUMMARY_BYTES=1800 字节 UTF-8）。
 * 有交接记录 → buildHandoffSummary（显式传 TERMINAL_HANDOFF_SUMMARY_BYTES，stage="closed"）；
 * 无交接记录（非停滞的普通超时）→ 现场事实的紧凑文本（最后阶段 / 最后工具结果 / 脱敏部分产出 / 明示非最终结论）。
 */
export function buildDelegateTerminalSummary(input: DelegateTerminalSummaryInput): string {
  const record = input.handoff?.record;
  if (record !== undefined) {
    // M1：挂起态用 stage="suspended"（标题「已挂起待裁决」且保留较完整的现场）；强停/完成仍用 closed。
    return buildHandoffSummary(record, {
      maxBytes: TERMINAL_HANDOFF_SUMMARY_BYTES,
      stage: input.handoff?.suspended === true ? "suspended" : "closed",
    });
  }
  const stallText = input.stall === null ? "无" : "停滞致命档[" + input.stall.signals.join(", ") + "]";
  // 最后阶段（无交接记录时也要写清楚停在哪：尝试次数 + stopReason 或停滞致命档）
  const stageText = "尝试 " + Math.max(1, input.attempts) + " 次 · "
    + (input.stall === null
      ? "stopReason=" + (input.stopReason || "timeout")
      : "停滞致命档" + (input.stall.escalated === true ? "（告警超上限升级）" : "") + " [" + input.stall.signals.join(", ") + "]");
  const cleanPartial = sanitizeHandoffText(maskSecrets(input.partial ?? "")).replace(/\s+\n/g, "\n").trim();
  const partialText = cleanPartial.length === 0
    ? "（无可见部分产出）"
    : cleanPartial.length > 900 ? cleanPartial.slice(0, 899) + "…" : cleanPartial;
  const body = [
    "【cohub 终态摘要 · 超时】skill=" + (input.skill ?? "-") + " · 尝试 " + Math.max(1, input.attempts)
      + " 次 · stopReason=" + (input.stopReason || "timeout") + " · " + stallText,
    "最后阶段: " + stageText,
    "最后工具结果摘要: " + normalizeToolDigest(input.toolDigest),
    "部分产出（已脱敏，仅供参考）:",
    partialText,
    "注意: 部分产出，非最终结论。",
  ].join("\n");
  return clipUtf8Bytes(body, TERMINAL_HANDOFF_SUMMARY_BYTES, "…（已截断）");
}

/** 精简成可进 err.cause 的交接终态（不带 record / 大段摘要）。 */
export function compactHandoffTerminal(t: DelegateHandoffTerminal): {
  requested: boolean;
  delivered: boolean;
  unresponsive: boolean;
  closed: boolean;
  suspended?: boolean;
  handoffId?: string;
  basis?: "unresponsive" | "forced" | "completed";
  closeError?: string;
} {
  return {
    requested: t.requested,
    delivered: t.delivered,
    unresponsive: t.unresponsive,
    closed: t.closed,
    ...(t.suspended === true ? { suspended: true } : {}),
    ...(t.handoffId === undefined ? {} : { handoffId: t.handoffId }),
    ...(t.basis === undefined ? {} : { basis: t.basis }),
    ...(t.closeError === undefined ? {} : { closeError: t.closeError }),
  };
}

/**
 * M1：挂起后的二次上限守卫（DEFAULT_VERDICT_BUDGET_MS 等，由 hub 的 expiresAt 决定）。
 * 到期仍未裁决（hub 仍 suspended 且 verdict 未写入）→ 按原 timeout 收口：closeHandoff(force) 释放挂起占用
 * （确认停住、keepInbox:false）；hub 记录保留有界 partialSummary / 现场（供终态读取）。
 * 收口成功（closed.ok）后同时：① 调用 onExpired()（任务侧清理 handoffWait / handoffStage / 现场引用）；
 * ② releaseSuspendedRun()（释放挂起期间保留的 run：Activation / inbox，不泄漏）。
 * 已认领 continue/redirect/guide 但二次上限内始终未完成接手绑定（resuming 且无有效预占）→ 同样到期收口并释放。
 * timer.unref()：不阻止进程退出。已 stop / 已绑定 / 已关闭时无副作用。
 */
export interface HandoffExpiryGuardOptions {
  /** 首次重试间隔（ms），之后指数退避到 maxRetryMs。 */
  retryMs?: number;
  /** 退避上限（ms）。 */
  maxRetryMs?: number;
  /** 到期后最多再重试多久（ms）；耗尽后放弃（unref 定时器不留常驻句柄）。 */
  retryWindowMs?: number;
  /** reserved/bound 预占至少这么久仍未收口才视为孤儿（避免抢在正常 bind 之前收口）。 */
  takeoverGraceMs?: number;
}

const clampGuardMs = (value: number | undefined, fallback: number, min: number, max: number): number => {
  const n = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
};

/**
 * M1：挂起后的二次上限守卫 + P3/P4：可重试的到期/孤儿回收。
 *
 * P3（旧缺陷）：旧实现是一次性 setTimeout——到点判断一次，不满足两种形态就直接 return，此后没有任何重试点。
 * 后果：`reserved`（新任务预占了接手却永远没 bind：run() 已执行但 jobs.start 抛错 / 无 jobId 时预占永久停在
 * reserved，delegate_batch 只在 !runBodyStarted 时 releaseTakeover）/ `bound`（已绑定但旧轮收口没完成）/
 * `closing`（close 端口失败停在 closing）的记录永不 closed → prune 只淘汰 closed → 容量满后拒绝新建交接 →
 * 挂起 run 的 Activation/inbox 永久泄漏（releaseSuspendedRun 只在收口成功时调用）。
 *
 * 现在：到点后按 retryMs 指数退避（上限 maxRetryMs）反复尝试，直到记录 closed / 消失，或 retryWindowMs 耗尽。
 * 可回收形态：
 *   · suspended 且未裁决（到期未裁决，按原 timeout 收口）；
 *   · suspended / resuming 且已裁决 continue/redirect/guide，但没有活跃预占（无预占 / 预占已 released）→ 孤儿；
 *   · suspended / resuming / closing 且 takeover 停留在 reserved 或 bound，且预占老化超过 takeoverGraceMs → 预占孤儿；
 *   · closing 且 stopConfirmed!==true（close 端口失败停在 closing）→ 重试收口（hub 对 closing 会重试 closePort）；
 *   · reporting（P1 延后收口：挂起未确认但有在途工具/未知 → 保留到二次上限）→ 到期按原 timeout 收口。
 * closeHandoff 失败（close-failed：仍停 closing）时同样退避重试。
 * 收口成功（closed.ok）后：① onExpired()（任务侧清理）；② releaseSuspendedRun()（一次性幂等释放保留的 run）。
 * timer.unref()：不阻止进程退出。已 stop / 已绑定并收口 / 已关闭时无副作用。
 */
export function scheduleVerdictExpiryGuard(
  hub: BackgroundHandoffHub,
  handoffId: string,
  expiresAt?: number,
  onExpired?: () => void,
  options: HandoffExpiryGuardOptions = {},
): void {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return;
  const retryMs = clampGuardMs(options.retryMs, 250, 1, 60_000);
  const maxRetryMs = clampGuardMs(options.maxRetryMs, 5_000, retryMs, 600_000);
  const retryWindowMs = clampGuardMs(options.retryWindowMs, 60_000, 0, 86_400_000);
  const takeoverGraceMs = clampGuardMs(options.takeoverGraceMs, 10_000, 0, 86_400_000);
  const waitToExpiry = Math.max(0, expiresAt - Date.now());
  // 到期后的重试窗口起点按「到期时刻」算：到点后仍有 retryWindowMs 的退避重试。
  const giveUpAt = Date.now() + waitToExpiry + retryWindowMs;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let attempts = 0;
  const stop = (): void => {
    stopped = true;
    if (timer !== null) { try { clearTimeout(timer); } catch { /* 忽略 */ } timer = null; }
  };
  const arm = (delay: number): void => {
    if (stopped) return;
    try {
      timer = setTimeout(() => { timer = null; void attempt(); }, Math.max(1, Math.min(delay, 2_147_000_000)));
      try { (timer as any).unref?.(); } catch { /* 无 unref 的宿主 */ }
    } catch { stopped = true; }
  };
  const attempt = async (): Promise<void> => {
    if (stopped) return;
    let reclaimable = false;
    try {
      const rec = hub.getRecord(handoffId);
      if (rec === undefined) { stop(); return; } // 记录已不在（dispose / 清理）：无对象可回收
      if (rec.phase === "closed") { stop(); return; } // 已收口：无需再释放
      const now = Date.now();
      const takeover = rec.takeover;
      const takeoverLive = takeover !== undefined && (takeover.state === "reserved" || takeover.state === "bound");
      // reserved/bound 预占：未老化前视为「接手正在进行中」，不抢跑收口。
      const takeoverOrphan = takeoverLive && now - takeover.reservedAt >= takeoverGraceMs;
      const openVerdict = rec.verdict !== undefined && rec.verdict !== "stop";
      if (rec.phase === "suspended") {
        // 已认领裁决（continue/steer）的挂起记录由接管流程负责，不在此处回收；
        // 仅回收「无人裁决」的挂起记录，或裁决后预占已老化的孤儿（reserved/bound 永不 bind）。
        reclaimable = rec.verdict === undefined || (openVerdict && takeoverOrphan);
      } else if (rec.phase === "resuming") {
        reclaimable = openVerdict && (takeoverOrphan || !takeoverLive);
      } else if (rec.phase === "reporting") {
        // P1 延后收口（挂起未确认、保留 run 到二次上限）：到期按原 timeout 收口。
        reclaimable = true;
      } else if (rec.phase === "closing") {
        // close 失败停在 closing（stopConfirmed=false）：重试收口（hub 对 closing 会重试 closePort）。
        reclaimable = rec.stopConfirmed !== true;
      }
      if (reclaimable && takeoverLive && !takeoverOrphan && rec.phase !== "closing") reclaimable = false;
    } catch { reclaimable = false; }
    if (reclaimable) {
      let closed: Awaited<ReturnType<BackgroundHandoffHub["closeHandoff"]>> | undefined;
      try {
        closed = await hub.closeHandoff(handoffId, {
          force: true,
          reason: "等待裁决到期（二次上限），按原 timeout 收口；保留有界现场",
        });
      } catch { closed = undefined; }
      if (closed?.ok === true) {
        try { onExpired?.(); } catch { /* 任务侧清理失败不影响到期收口 */ }
        try { releaseSuspendedRun(handoffId, "verdict-expired"); } catch { /* 释放失败不影响已完成的收口 */ }
        stop();
        return;
      }
      // close-failed（记录停在 closing，未确认停住）等：先退避重试；到 giveUpAt 仍失败则走下面「放弃重试」出清。
    }
    const nowAfter = Date.now();
    if (nowAfter >= giveUpAt) {
      // 放弃重试（二次上限窗口已尽）：不再只 stop 了事（旧缺陷：只进不出 —— 任务侧 wait 不清、run 泄漏、记录卡 closing）。
      // 与 background-tasks 的到期策略对齐：任务侧清理与保留的 run 无论 close 成败都必须出清；
      // hub 记录保持原样（仍是 closing / reporting 等，不写 closed、不写 stopConfirmed，保留 partialSummary），
      // 不冒充已停。releaseSuspendedRun 按 handoffId 一次性消费，重复调用幂等。
      try { onExpired?.(); } catch { /* 任务侧清理失败不影响释放 */ }
      try { releaseSuspendedRun(handoffId, "verdict-expired"); } catch { /* 释放失败不影响到期放弃 */ }
      stop();
      return;
    }
    attempts += 1;
    const backoff = Math.min(maxRetryMs, retryMs * Math.pow(2, Math.min(attempts - 1, 12)));
    arm(attempts === 1 ? Math.max(retryMs, Math.min(backoff, 2_147_000_000)) : backoff);
  };
  arm(Math.max(1, waitToExpiry) + 5);
}

/**
 * 窄的「未登记拒建」到期路径：容量满拒建（handoffId 以 "hof:capacity-full" 为前缀、每份回执唯一）这类回执不登记进 hub（S5 不变量：
 * 满则拒建、不占序号、不发事件），但挂起期间的 run 仍需在二次上限到期时收口。通用守卫
 * （scheduleVerdictExpiryGuard）的 getRecord 对未登记 id 恒为 undefined，会直接放弃 → 这里补一条到期定时器：
 * 到点按原 timeout 收口 —— 先 onExpire()（调用方负责中止整个 run 与任务侧清理），再 releaseSuspendedRun()
 * 释放保留的 run（按 handoffId 一次性消费、重复释放幂等）。不写 hub、不登记合成回执。timer.unref()。
 */
export function scheduleUnregisteredHoldExpiry(handoffId: string, expiresAt: number, onExpire?: () => void): void {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return;
  const delay = Math.max(0, expiresAt - Date.now());
  const timer = setTimeout(() => {
    try { onExpire?.(); } catch { /* 任务侧清理 / 中止失败不影响释放 */ }
    try { releaseSuspendedRun(handoffId, "verdict-expired-unregistered"); } catch { /* 释放失败不影响收口 */ }
  }, Math.max(1, Math.min(delay, 2_147_000_000)));
  try { (timer as any).unref?.(); } catch { /* 无 unref 的宿主 */ }
}

/**
 * 取后台任务注册表服务（`ctx.jobs`，由 @deepseek-ai/dsh-jobs-local 提供；`dsh-tool-jobs`
 * 提供「控制器」使 `start()` 对该 owner 可用）。
 *
 * 取法与 result-budget 取 spillStore 一致：先走 ctx.get 非 inject 通道，再退到
 * ctx.reflect.get（cordis 内置 accessor）。**绝不直接读 ctx.jobs**——包装 loader 会触发
 * cordis 的 inject 强校验报错。
 *
 * 解析顺序：**优先 owner（agent）的 ctx，其次插件 ctx**。dsh-jobs-local 的 `start()`
 * 用 `servesOwner(spec.owner)` 按 scope / controller layer 判定该 owner 是否可后台化，
 * 而 controller 是由 dsh-tool-jobs 挂到具体组合（agent scope）里的；只从插件 ctx（host 层）
 * 解析实例会撞上跨 layer 的 controller 缺口并抛 "no job controller serves this agent"。
 * 都取不到时返回 undefined，由调用方降级到前台。
 *
 * @param ctx 插件上下文（兜底通道）
 * @param owner 任务 owner（`exec.agent`），其 `ctx` 才是权威解析起点
 */
export function resolveJobsService(ctx: any, owner?: any): any {
  const pick = (c: any) => {
    if (!c) return undefined;
    try {
      const viaGet = typeof c.get === "function" ? c.get("jobs") : undefined;
      if (viaGet !== undefined && viaGet !== null) return viaGet;
    } catch { /* 落到 reflect 通道 */ }
    try {
      const viaReflect = c.reflect?.get?.("jobs", false);
      if (viaReflect !== undefined && viaReflect !== null) return viaReflect;
    } catch { /* 本层取不到，交给调用方的下一顺位 */ }
    return undefined;
  };
  // 关键：必须优先用 **owner（agent）的 ctx** —— dsh-jobs-local 的 start() 用
  // servesOwner(spec.owner) 按 scope/controller layer 判定，从插件 ctx（host 层）
  // 解析到的实例往往不覆盖该 agent scope 的 controller，会抛
  // "no job controller serves this agent" 并导致无谓降级。插件 ctx 保留为兜底。
  return pick(owner?.ctx) ?? pick(ctx);
}

/**
 * 解析后台 job 的 owner —— dsh-jobs-local 只接受「存活的 Agent 实例」：
 * `ensureOwnerCleanup(owner)`（lib/index.js:394-403）用 `agents.get(owner.id)` 校验实例身份、
 * 用 `owner.ctx.effect` 挂释放回调，`servesOwner` / `scopeOf`（:281）用 `owner.ctx` 做 controller 分层。
 * 因此 `owner.id` 必须是**字符串**、`owner.ctx` 必须可挂 effect。
 *
 * 实测把 `exec.agent` 原样当 owner 会以 `session "[object Object]" has no live agent` 降级：
 * 该字段在部分 DSH 版本里不是 Agent 实例本身（`id` 是对象），却被当 session 标识使用。
 * 故按官方契约探测：自身 → `.agent` / `.session.agent` / `.current` → agents 注册表按父 session id 反查。
 * 全部失败时返回入参（保持原行为：jobs.start 抛错 → 回退前台并把原因回传）。
 *
 * @param parent 调用方 agent（`exec.agent`）
 * @param ctx 插件上下文（取 agents 注册表的兜底通道）
 */
export function resolveJobOwner(parent: any, ctx: any): any {
  const isAgentLike = (x: any): boolean => !!x && typeof x === "object"
    && typeof x.id === "string" && x.id.length > 0 && x.ctx !== undefined;
  if (isAgentLike(parent)) return parent;
  for (const candidate of [parent?.agent, parent?.session?.agent, parent?.current]) {
    if (isAgentLike(candidate)) return candidate;
  }
  // agents 注册表反查：jobs-local 用 agents.get(owner.id) 校验存活，同一注册表可把 session 映射回实例
  const pickService = (c: any) => {
    if (!c) return undefined;
    try {
      const viaGet = typeof c.get === "function" ? c.get("agents") : undefined;
      if (viaGet !== undefined && viaGet !== null) return viaGet;
    } catch { /* 落到 reflect 通道 */ }
    try {
      const viaReflect = c.reflect?.get?.("agents", false);
      if (viaReflect !== undefined && viaReflect !== null) return viaReflect;
    } catch { /* 本层取不到，交给下一顺位 */ }
    return undefined;
  };
  const sessionId = resolveOwnerSessionId({ agent: parent });
  const agents = pickService(parent) ?? pickService(ctx);
  if (agents && sessionId) {
    try {
      const direct = typeof agents.get === "function" ? agents.get(sessionId) : undefined;
      if (isAgentLike(direct)) return direct;
    } catch { /* 键不是 session id：继续扫注册表 */ }
    try {
      const raw = typeof agents.list === "function" ? agents.list() : undefined;
      const all: any[] = raw === undefined ? [] : (Array.isArray(raw) ? raw : Array.from(raw));
      const found = all.find((a: any) => a?.id === sessionId
        || a?.session?.id === sessionId || a?.session?.header?.id === sessionId);
      if (isAgentLike(found)) return found;
    } catch { /* 注册表不可枚举：放弃探测，回退原行为 */ }
  }
  return parent;
}

/** 0.2.x 契约：owner = 调用方 agent 的 session id 字符串；jobs 服务自己 agents.get(id) 解析实例。
 *  0.1.x 只认实例、传字符串会被拒，故保留实例作为降级重试值。 */
export function resolveJobOwnerId(parent: any): string | undefined {
  const asId = (x: any) =>
    typeof x === "string" && x.length > 0 ? x
    : (typeof x?.id === "string" && x.id.length > 0 ? x.id
    : (typeof x?.session?.id === "string" && x.session.id.length > 0 ? x.session.id : undefined));
  return asId(parent) ?? asId(parent?.agent) ?? asId(parent?.session) ?? undefined;
}

/** 子代理结果预算处理的调用参数 */
export interface SubagentBudgetOptions {
  /** 本段字符上限 */
  maxChars: number;
  /** 语义范围（"delegate" / "batch:task"，用于日志与落盘命名） */
  scope: string;
  /** 段标识（skill 名 / taskId） */
  label: string;
  /** 是否启用（false 时原样返回，完全回到旧行为） */
  enabled: boolean;
  /** 来源工具名（用于落盘命名） */
  toolName?: string;
  /**
   * 固定交付文件绝对路径（`.cohub/deliverables/<taskId>#<attempt>.md`）。
   * 透传给 result-budget：非受管文案的省略标记写明「完整原文见交付文件 <路径>」；
   * 受管（onFullResult）文案继续用 jobId 续读，不受影响。
   */
  deliverablePath?: string;
  /**
   * 完整原文引用的可选回调（后台调用方接线用）。
   * 仅在产生引用后触发一次：引用与裁剪开关解耦——被裁剪时复用预算落盘并要求原文校验成功；
   * 未裁剪的短结果（含空文本）内联；未裁剪的大文本独立走同一原生 spill。保存失败不产生引用。
   * 回调自身抛错只告警，不影响返回文本与预算逻辑。
   */
  onFullResult?: (ref: BackgroundResultRef) => void;
}

/**
 * 把子代理结果按预算裁剪并（超预算时）落盘定位——delegate / delegate_batch 共用。
 *
 * 行为：
 *   - `enabled=false` 或未超预算 → **原样返回**（零行为变化）；
 *   - 超预算 → 走 result-budget 的单一入口（先落盘拿 locator，再裁剪）；
 *   - 任一步异常 / 落盘失败 → **fail-soft**：返回原文，只告警，绝不因预算逻辑丢掉结果。
 *
 * @param ctx 插件上下文（转发给 spillStore）
 * @param exec 工具执行上下文（取父会话 id）
 * @param raw 子代理结果原文
 * @param options 预算参数
 * @returns 回传给父代理的文本
 */
export async function budgetSubagentResult(
  ctx: any,
  exec: any,
  raw: string,
  options: SubagentBudgetOptions,
): Promise<string> {
  const text = typeof raw === "string" ? raw : "";
  const onFullResult = typeof options.onFullResult === "function" ? options.onFullResult : undefined;
  try {
    let resultText = text;
    let truncated = false;
    let spillLocator: string | undefined;
    let spillFailed = false;
    let spillReason: string | undefined;
    if (options.enabled && text.length > 0) {
      const budgeted = await budgetResultWithSpill(ctx, text, {
        maxChars: options.maxChars,
        scope: options.scope,
        label: options.label,
        toolName: options.toolName ?? "delegate",
        sessionId: resolveOwnerSessionId(exec),
        // 后台委派已接线 onFullResult → 输出走受管文案：不暴露真实 locator，
        // 引导按回执 jobId 调 delegate_control 的 result / nextOffset 续读；落盘失败明确不可读回。
        managed: onFullResult !== undefined,
        // 固定交付文件路径（仅非受管文案使用）：省略标记里写明「完整原文见交付文件 <路径>」。
        ...(options.deliverablePath === undefined ? {} : { deliverablePath: options.deliverablePath }),
      });
      resultText = budgeted.text;
      truncated = budgeted.truncated;
      spillFailed = budgeted.spillFailed;
      spillReason = budgeted.spillReason;
      if (truncated && !spillFailed && typeof budgeted.locator === "string" && budgeted.locator.length > 0) {
        spillLocator = budgeted.locator;
      }
      if (truncated) {
        const locatorNote = spillLocator
          ?? ("落盘失败" + (spillReason ? "（" + spillReason + "）" : ""));
        ctx?.logger?.warn?.(
          "[cohub budget] " + options.scope + " " + options.label + "：子代理结果 " + budgeted.fullChars
          + " 字符 ≈ " + approxTokens(budgeted.fullChars) + " tokens 超过预算 " + options.maxChars
          + " 字符，已裁剪保留 " + budgeted.keptChars + " 字符；locator=" + locatorNote + "。仅告警，不阻断。",
        );
      }
    }

    // 后台调用方接线：引用生成与裁剪开关解耦；只有拿到「完整原文」的可信引用时才回调。
    // 未传 onFullResult 的内部单发路径（delegate）不产生任何额外落盘。
    if (onFullResult !== undefined) {
      try {
        let ref: BackgroundResultRef | undefined;
        if (truncated) {
          // 被裁剪：复用预算阶段已成功落盘的原文，不重复写盘；保存失败则明确无引用。
          if (!spillFailed && spillLocator !== undefined) {
            ref = createBackgroundResultRefFromSpill(text, { locator: spillLocator });
          }
        } else {
          // 短结果（含空文本）内联，不写盘；未裁剪的大文本独立走同一原生 spill。
          ref = createInlineBackgroundResultRef(text);
          if (ref === undefined && text.length > 0) {
            const spill = await spillFullText(ctx, {
              sessionId: resolveOwnerSessionId(exec),
              text,
              toolName: options.toolName ?? "delegate",
              label: options.label,
            });
            if (!spill.failed && typeof spill.locator === "string" && spill.locator.length > 0) {
              ref = createBackgroundResultRefFromSpill(text, {
                locator: spill.locator,
                ...(typeof spill.bytes === "number" ? { bytes: spill.bytes } : {}),
              });
            } else {
              ctx?.logger?.warn?.(
                "[cohub budget] " + options.scope + " " + options.label + " 完整原文保存失败，未创建引用"
                + (spill.reason ? "（" + spill.reason + "）" : ""),
              );
            }
          }
        }
        if (ref !== undefined) {
          try {
            onFullResult(ref);
          } catch (error) {
            ctx?.logger?.warn?.(
              "[cohub budget] " + options.scope + " " + options.label + " 完整原文引用回调失败（"
              + safeErrorTag(error) + "）",
            );
          }
        }
      } catch (error) {
        ctx?.logger?.warn?.(
          "[cohub budget] " + options.scope + " " + options.label + " 完整原文引用创建失败，回调未触发（"
          + safeErrorTag(error) + "）",
        );
      }
    }
    return resultText;
  } catch (error) {
    ctx?.logger?.warn?.(
      "[cohub budget] " + options.scope + " " + options.label + " 预算处理失败，回退原文（"
      + safeErrorTag(error) + "）",
    );
    return text;
  }
}

/** 错误日志只输出安全类型名/错误码，绝不带可能含绝对路径的 message。 */
function safeErrorTag(error: unknown): string {
  if (error instanceof BackgroundResultError) return error.code;
  const name = error instanceof Error && typeof error.name === "string" ? error.name : "Error";
  return /^[A-Za-z][A-Za-z0-9_]*$/.test(name) ? name : "Error";
}

/**
 * 查询某 provider+model 的模型目录，判断该推理强度是否被支持。
 * @returns supported: true 支持 / false 明确不支持 / undefined 无法判定（放行，不改变行为）；
 *          efforts：目录里声明的档位 id（供降级提示写清「支持：…」；拿不到时为 undefined）
 *
 * 只读查询；resolveModelInfo 缺失（老宿主 / 测试 stub）或抛错都返回 undefined，
 * 让调用方维持「照传」的既有行为，而不是因查询失败把用户的配置丢掉。
 */
async function resolveReasoningEffortSupport(
  provider: string,
  model: string | undefined,
  effort: string,
  ctx: any,
): Promise<{ supported: boolean | undefined; efforts?: string[] }> {
  if (!model) return { supported: undefined }; // 继承父模型时无法在本层判定
  const resolve = ctx?.llm?.resolveModelInfo;
  if (typeof resolve !== 'function') return { supported: undefined };
  try {
    const info = await resolve.call(ctx.llm, provider, model);
    const efforts = info?.reasoning?.efforts;
    if (!Array.isArray(efforts) || efforts.length === 0) return { supported: false, efforts: [] }; // 该模型不暴露任何档位
    const ids = efforts
      .map((e: any) => (e && typeof e.id === 'string' ? e.id : ''))
      .filter((id: string) => id.length > 0);
    return { supported: ids.includes(effort), efforts: ids };
  } catch {
    return { supported: undefined };
  }
}

/**
 * 解析某个 provider 模型目录中的第一个模型 id。
 * 只读查询；任何失败（未实现 listModels / 目录为空 / 抛错）都返回 undefined，
 * 使调用方维持既有行为，而不是让整次委派失败。
 */
async function resolveProviderFallbackModel(provider: string, ctx: any): Promise<string | undefined> {
  try {
    const listModels = ctx?.llm?.listModels;
    if (typeof listModels !== 'function') return undefined;
    const models = await listModels.call(ctx.llm, provider);
    if (!Array.isArray(models)) return undefined;
    const first = models.find((m: any) => m && typeof m.id === 'string' && m.id);
    return first ? first.id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 解析执行器环境契约文本。
 * 优先级：manualText > manual contract > 命中缓存（指纹一致 + TTL 内）> DEFAULT_ENV_CONTRACT。
 * envContract.enabled 为 false 时返回空字符串。
 *
 * fpOverride：调用方已算好的指纹（避免同一流程内重复探测）。
 * 省略时现场计算——envFingerprint 自身已进程内记忆化，重复调用不再是 I/O 成本。
 */
export function resolveContractText(
  envContract: { enabled: boolean; text?: string },
  envSig: EnvSignaturesConfig,
  ctx: any,
  fpOverride?: EnvFingerprint,
): { text: string; source: string } {
  if (!envContract.enabled) return { text: "", source: "disabled" };
  const fp = fpOverride ?? envFingerprint();
  const cached = envSig.use !== "off" ? readEnvSignatures(envSig.cachePath) : null;
  const picked = pickEnvContractText({
    manualText: envContract.text,
    envSig,
    cached,
    fingerprint: fp,
  });
  if (picked.source === "cache") {
    ctx.logger?.info?.("[cohub envsig] 命中环境契约缓存（指纹一致 + TTL 内）");
  }
  const text = "\n\n--- "
    + (picked.source === "cache" || picked.source === "manual-contract"
      ? "执行器环境契约（本环境已验证）"
      : "执行器环境契约（通用原则 + 探测式自适应）")
    + " ---\n\n" + picked.text;
  return { text, source: picked.source };
}

/**
 * strict 档违约重写的**成本上限**：仅当首次结果长度 < 该值时才重写一次
 * （大输出重发等于把成本翻倍，收益远低于让调用方自己看到违约标记）。
 */
export const CONTRACT_REWRITE_MAX_CHARS = 8000;

/**
 * 生成注入子代理 prompt 的「输出契约」段（波3）。level=off 时**根本不会被调用**。
 *
 * 插入位置的选择与理由（契约段放在任务正文**之后**）：
 *   ① 既有的 `--- 你的具体任务 ---` 是「角色指令结束 / 用户任务开始」的分界。契约是**交付格式**
 *      要求，不是角色设定：放到分界之前会把格式规则混进角色指令，放到分界与正文之间则让同一个
 *      分界承担两种语义（正文前/后各一段），都会破坏它读起来「上一段是角色，下一段是任务」的直觉。
 *      放到正文之后再单起一个小标题，既有分隔语义完全不动。
 *   ② 输出格式约束靠近生成位置越有效（recency）：末尾是模型开始写答案前最后读到的内容。
 *   ③ 严格前缀性质：level=off 时调用方不传该参数 → 拼接结果与改动前**逐字节**相同。
 */
export function buildOutputContractBlock(schema: OutputContractSchema): string {
  return "\n\n--- 输出契约（必须遵守） ---\n\n" + describeContractForPrompt(schema) + "\n";
}

/**
 * 构建委派给子代理的完整 prompt。
 * 拼接：角色指令（内置 = skill.brief 或 content / 自定义 = 其 prompt）+ contractText
 *       + 任务分隔 + userPrompt + retryNote + outputContractText。
 *
 * 自定义角色的指令来源（批次 2）：其 `prompt` 字段即角色指令，**优先于** skill.brief
 * 作为 brief 注入；内置角色不传 customPrompt → 走 `brief || content`，拼接结果逐字节不变。
 */
export function buildDelegatePrompt(params: {
  skill: CoHubSkill;
  /** 自定义角色的角色指令（config.customRoles[].prompt）；缺省 = 用 skill.brief || skill.content */
  customPrompt?: string;
  contractText: string;
  userPrompt: string;
  retryNote?: string;
  /** 波3：输出契约段（缺省 ""/undefined = 不拼接，与旧版逐字节一致） */
  outputContractText?: string;
  /**
   * 委派实际最终档位（`ResolvedRole.tier`，已合并 customRoles / roleOverrides）：
   * Graphify 提示按它决定「只读 / 可 refresh」。缺省 undefined → 由提示层按内置档位推断
   * （批发路径与未接线调用方保持旧行为）。
   */
  tier?: Tier | null;
  /**
   * 任务 #4：是否追加启动交接格式预告（DELEGATE_HANDOFF_GUIDE）。
   * 单发 delegate 显式传 true；缺省 false → 与旧版逐字节一致（既有调用方 / 测试 / 批量路径不受影响）。
   */
  handoffGuide?: boolean;
  /**
   * 0.31.5：固定交付文件与分段写入协议段（buildDeliverableChunkProtocol 生成；拼在最末尾）。
   * 缺省 ""/undefined → 与旧版逐字节一致（既有调用方 / 测试不受影响）。
   */
  deliverableChunkText?: string;
}): string {
  const custom = (params.customPrompt ?? "").trim();
  const roleText = custom.length > 0 ? params.customPrompt! : (params.skill.brief || params.skill.content);
  // Graphify 短提示（集中一处）：单发 delegate 与批发 delegate_batch 都经本函数拼接，
  // 因此不需要在批发路径再写一份模板。仅当 Config.graphify.enabled=true 且该角色有图工具时
  // 非空（见 src/graphify-guidance.ts）；空串时下面拼接结果与接入前逐字节一致。
  // 档位**必须**用调用方给的实际最终档位（含 customRoles / roleOverrides 覆盖），否则把
  // co-fixer 覆盖成只读后仍会提示 refresh —— 提示与真实权限不一致。
  const graphifyHint = buildGraphifyGuidanceBlock(
    params.skill.name,
    params.tier === undefined ? {} : { tier: params.tier },
  );
  return roleText + params.contractText + graphifyHint + (params.handoffGuide === true ? DELEGATE_HANDOFF_GUIDE : "")
    + "\n\n--- 你的具体任务 ---\n\n" + params.userPrompt + (params.retryNote ?? "") + (params.outputContractText ?? "")
    + (params.deliverableChunkText ?? "");
}

/**
 * @internal 0.16.0 起不再注册工具面，由 delegate_batch 取代；仅内部/测试使用，后续迁移测试后删除。
 *
 * 创建委派工具实现。
 * 按 skill 名精确匹配 COHUB_SKILLS，注入该 skill 的精简指令（brief）+（可选）执行器环境契约 + 用户具体任务；
 * 通过 ctx.subagents.startActivation({ provider: "spawn", ... }) 自包含地 spawn 子代理。
 * 路由经 getRoutes() 读取（组合层或 settings 解析后的当前值）：配了可用 provider 时覆盖
 * provider/model(/maxTokens/reasoningEffort)；只配了 reasoningEffort 时只覆盖推理强度
 * （provider/model 仍继承父会话）；两者都没配（或 provider 不可用）则完全继承父/会话模型。
 *
 * P1-1：config.delegateEnvContract.enabled=true（默认）时，在 skill 内容与任务之间插入
 *       「--- 执行器环境契约 ---」+ 通用原则/探测流程文本（text 可覆盖，缺省 DEFAULT_ENV_CONTRACT），
 *       让子代理在陌生执行环境里「带地图干活」而非现场盲试；文本不写死任何环境断言。
 * P1-2：config.delegateRetry 控制中止/失败后的自动重试。默认 maxRetries=0（一次尝试，失败即抛错，
 *       且带结构化 cause）；>0 时仅对 retryableReasons 中的 reason 重试（未知 reason 一律不重试，保守），
 *       重试 prompt 追加原因 + 已完成部分，提示从中断处继续。
 * P3-1（N2）：config.delegateRetry.stall.enabled=true（默认 false）时，spawn 前挂载停滞看门狗，
 *       从运行期事件在线估计「停滞」并 ac.abort() 提前中止；中止经 P1 重试机制处置（recoverable 且
 *       有预算则续跑，否则抛错带 cause.stall）。T3：父 exec.signal 中止转发到内部 ac；start() 因
 *       预中止抛错时归一为 aborted 处理。无事件源（ctx.on 缺失）自动降级关闭，维持现状。
 * P3-2（N1）：config.envSignatures.use="auto"（默认）时挂环境契约学习器，累计环境契约类错误签名，
 *       flush() 写缓存；spawn prompt 按「text 覆盖 > manual contract > 命中缓存 > DEFAULT」选择契约文本。
 *       默认无缓存时与 P1 行为完全一致；读写失败静默降级。
 */
export function createDelegateTool(ctx: any, getRoutes: SkillRouteSource, config: DelegateConfig = {}, getSettings?: () => any) {
  // 生效的注入/重试配置（防御式默认，未配置或配置为 undefined 时回落保守默认）
  const envContract = createEnvContract(config);
  // 批2：后台任务控制表（宿主 index.ts 注入；旧调用方/测试未注入时退回本地实例，行为不缺失）。
  // S7（整合接线）：fallback 实例也必须可对账 —— 不再每次新建孤立 registry，改走
  // getFallbackBackgroundRegistry(ctx)：同 ctx 共享同一张表（delegate / delegate_batch / 控制面可对账），
  // ctx 能解析 cohubLifecycle 时补等价 publish → lifecycle.ingestBackgroundEvent；解析不到则 warn 留痕、
  // 自持控制表照常工作（纯嵌入/测试宿主没有 lifecycle 订阅面，不存在「外部看不到」）。
  // 宿主 index.ts 始终显式注入带 publish 的 registry（config.backgroundTasks），生产路径不经 fallback。
  const backgroundTasks: BackgroundTasksService = config.backgroundTasks
    ?? getFallbackBackgroundRegistry(ctx, ctx?.logger);
  // P3-3（N3）：delegateRetry（含 N2 stall 子配置）与 schedule 的生效值 = 当前 cohub settings
  // 优先（settings 未配置时回落 config，行为与现状完全一致）。settings 可在运行期变化
  // （设置卡片），故在每次 execute 时解析，而非工具注册时固定。
  function resolveRuntimeConfig() {
    const settingsNow = getSettings ? (getSettings() ?? {}) : {};
    const retryCfg = settingsNow.delegateRetry ?? config.delegateRetry;
    const retry = {
      maxRetries: Math.max(0, Math.trunc(retryCfg?.maxRetries ?? 0)),
      retryDelayMs: Math.max(0, retryCfg?.retryDelayMs ?? 1000),
      // "max-tokens"（输出上限截断）默认纳入可重试集合：仅当用户显式开 maxRetries>0 才会重试，
      // 且 max-tokens 另有限次（MAX_TOKENS_RETRY_LIMIT，最多 1 次，避免重复输出）。
      retryableReasons: retryCfg?.retryableReasons ?? ["aborted", MAX_TOKENS_STOP_REASON],
    };
    // N2（P3-1）：停滞检测配置归一（默认关闭，阈值保守）
    const stallIdleMs = Math.max(0, retryCfg?.stall?.idleMs ?? 600_000);
    const stall = {
      enabled: retryCfg?.stall?.enabled ?? false,
      consecutiveErrors: Math.max(1, Math.trunc(retryCfg?.stall?.consecutiveErrors ?? 3)),
      idleMs: stallIdleMs,
      reasoningWithoutAction: Math.max(1, Math.trunc(retryCfg?.stall?.reasoningWithoutAction ?? 50)),
      loopCount: Math.max(1, Math.trunc(retryCfg?.stall?.loopCount ?? 3)),
      graceMs: Math.max(0, retryCfg?.stall?.graceMs ?? 30_000),
      recoverable: retryCfg?.stall?.recoverable ?? true,
      // S2/S3 降级为「只告警不中止」的档位；显式空数组 = 全部保留杀戮权（旧行为）
      advisorySignals: normalizeAdvisorySignals(retryCfg?.stall?.advisorySignals),
      // 告警升级上限：缺省 = idleMs × 2（单体 delegate 无 wallClock 兜底，必须留上限）
      advisoryMaxMs: Math.max(0, retryCfg?.stall?.advisoryMaxMs ?? stallIdleMs * 2),
      checkIntervalMs: Math.max(50, retryCfg?.stall?.checkIntervalMs ?? 1000),
    };
    const scheduleCfg = settingsNow.schedule ?? config.schedule;
    // P1-3（子代理结果预算）：settings 优先，config 兜底；缺省值即生效（用户不改也能工作）
    const budget = resolveResultBudget(settingsNow.resultBudget ?? config.resultBudget);
    // 0.17.0：后台委派是固定默认，无 delegateBackground 配置可读。
    // 子代理独立精简 preset：默认开启（settings 优先，config 兜底；缺省 true = 新行为）
    const presetCfg = settingsNow.delegateSubagentPreset ?? config.delegateSubagentPreset;
    const subagentPresetEnabled = presetCfg?.enabled ?? true;
    // 角色表（customRoles / roleOverrides）：**每次 execute 只读一次**，本次派发的技能快照、
    // 工具裁剪、preset、团队过滤全部用这同一份已解析快照 —— 三条路径（单发 / 前台批 / 后台批）
    // 不再各自回头读静态 config，也就不会出现「快照看到新角色、preset 还是旧档位」的错配。
    // 空数组是有效值（用户清空自定义角色）→ 原样使用，绝不 `||` 回落旧配置。
    const roleTables = resolveRoleTables(config, settingsNow);
    // 团队过滤（Config.teams / activeTeam）：settings 优先，config 兜底。activeTeam 为空 →
    // 不限制（isRoleAllowed 恒 true），因此未配置团队的部署行为与接线前逐字一致。
    // T3：自定义角色表 / 角色覆盖同样 settings 优先、config 兜底。生产接线（index.ts 的
    // currentSettings）会现取 volatile 快照；直接构造工具（测试 / 程序化调用）时仍走 config。
    // 二者必须与 lead-guard 的判定快照同源，否则父组合判定会与主代理实际受限状态不一致。
    const customRoles = settingsNow.customRoles ?? config.customRoles;
    const roleOverrides = settingsNow.roleOverrides ?? config.roleOverrides;
    const teamFilter: TeamFilterConfig = {
      teams: settingsNow.teams ?? config.teams,
      activeTeam: settingsNow.activeTeam ?? config.activeTeam,
      customRoles,
      roleOverrides,
      disabledSkills: config.disabledSkills,
    };
    // 批4 入口瘦身：cohub 待办提醒（委派结果回来后催回写任务面板）默认停用，由原生提醒接管；
    // settings 优先、config 兜底；缺省（含旧调用方不带该字段）→ false = 不注入 deferContext。
    const todoReminder = resolveNativeTakeover(settingsNow.nativeTakeover ?? config.nativeTakeover).todoReminder;
    return { retry, stall, schedule: scheduleCfg, budget, subagentPresetEnabled, teamFilter, customRoles, roleOverrides, roleTables, todoReminder };
  }

  // P3-2（N1）：环境契约持久化配置归一（默认 auto；无缓存时行为不变；读写失败静默降级）
  const envSig = createEnvSig(config);

  return defineTool({
    name: "delegate",
    description: "委派单一子代理：直接传队员名和任务书，自动注入角色指令并执行，无需先调用 skill 工具。"
      + "background：缺省或 true=后台提交返 jobId；false=前台同步等待结果。",

    parameters: {
      skill: {
        type: "string",
        required: true,
        description: "必填，co-* 代理名（如 co-fixer/co-explorer/co-oracle）",
      },
      prompt: {
        type: "string",
        required: true,
        description: "必填，自包含：目标、路径、约束、输出格式",
      },
      background: {
        type: "boolean",
        description: "可选。缺省或 true=后台提交并立即返回 jobId（默认等完成通知，缺正文用 job_output 取）；false=前台同步等待结果",
      },
    },

    output: DELEGATE_OUTPUT_CONFIG,

    isConcurrencySafe: () => true,

    async execute(
      args: { skill: string; prompt: string; background?: boolean },
      exec: any,
      observer?: DelegateObserver,
    ) {
      const parent = exec?.agent;
      if (!parent) throw new Error("delegate requires a calling agent (exec.agent was undefined)");
      // P6（办公室）：宿主可经 config.observer 注入观测者；执行器形参优先，缺省时回落。
      if (!observer) observer = (config as any)?.observer as DelegateObserver | undefined;

      // 嵌套委派守卫：depth ≥ MAX_DELEGATION_DEPTH（自己就是子代理）时直接拒绝，不再 spawn。
      // 拒绝必须是硬失败（抛错）——返回成功文本会让子代理误以为已派出，继续等一个不存在的子代理。
      const depthRejection = guardDelegationDepth(parent, ctx.logger);
      if (depthRejection !== undefined) {
        ctx.logger?.warn?.("[cohub depth-guard] " + depthRejection + "（skill=" + String(args.skill) + "）");
        throw new Error(depthRejection);
      }

      const { retry, stall, schedule, budget, subagentPresetEnabled, teamFilter, customRoles, roleOverrides, roleTables, todoReminder } = resolveRuntimeConfig();
      const RETRYABLE = new Set(retry.retryableReasons);
      ctx.logger?.info?.("[cohub schedule] 生效调度参数：batch="
        + (Number.isFinite(schedule?.maxParallelBatch) ? schedule?.maxParallelBatch : "不限")
        + " wallMs=" + (schedule?.wallClockBudgetMs ?? WALL_CLOCK_BUDGET_MS));

      // ① 按 skill 名在**统一技能快照**（内置 ∪ config.customRoles）里匹配 + 查找路由配置。
      //    快照每次 execute 重建：customRoles 是 volatile 配置，热改后下一次派发即生效。
      const skillSnapshot = resolveSkillSnapshot({
        customRoles: roleTables.customRoles,
        roleOverrides: roleTables.roleOverrides,
        disabledSkills: config.disabledSkills,
      });
      const { skill, role: skillRole, route, fallback: skillFallback, note: skillNote } =
        resolveSkillAndRoute(args.skill, getRoutes, ctx, ctx.logger, skillSnapshot);
      // ①b 团队过滤（当前会话的 Agent 预设 → 团队 → members）：skill 名解析之后、任何 spawn
      //    之前硬性校验。预设取不到 / 不是团队预设 → 回退旧 activeTeam 行为（默认不限制），
      //    因此未迁移配置的部署行为与接线前逐字一致；团队生效时越界直接抛错
      //    （返回成功文本会让主代理误以为已派出）。兜底来的 co-fixer 同样受团队约束。
      const presetId = resolveAgentPresetId(ctx, parent);
      const teamScope = resolveTeamFilter(teamFilter, presetId);
      // T3：父组合判定。与 lead-guard / team-presets 共用 roles.ts 的同一判定 + 同一份配置快照
      // （teams 走 teamFilter 的合并结果，customRoles / roleOverrides 走 config），不另造规则。
      // 只在「拿不到独立子预设」与「preset 被宿主拒绝」两处消费：决定能否继承父组合。
      const parentComposition = classifyParentComposition(presetId, {
        teams: teamFilter.teams,
        customRoles,
        roleOverrides,
      });
      if (teamScope.team !== null && !isRoleAllowed(skill.name, teamFilter, presetId)) {
        const rejection = describeRoleNotAllowed(skill.name, teamFilter, presetId);
        ctx.logger?.warn?.("[cohub team-filter] delegate：" + rejection
          + "（预设 " + presetId + " → 团队 " + teamScope.team.id + "）");
        throw new Error(rejection);
      }
      // fail-soft 留痕：预设不是团队、而 activeTeam 指向不存在的 id 时，说明配置暂时不一致
      if (teamScope.source === "none" && (teamFilter.activeTeam ?? "").trim().length > 0) {
        ctx.logger?.warn?.("[cohub team-filter] activeTeam \"" + teamFilter.activeTeam
          + "\" 在 teams 中不存在，本次按「不限制」处理（全部角色可用），请修正配置");
      }
      // label 里的 skill 片段：兜底时显式标 (default:co-fixer)，绝不出现 ":undefined"
      const skillTag = formatSkillLabel(skill, skillFallback);

      // ② 输出契约（波3）：按路由启用等级解析该角色的 JSON 契约。
      //    level=off（默认）时以下全部零开销：不生成文本、不校验、不重写，返回结构也不出现新字段
      //    → 与改动前逐字节一致。
      const outputContract = resolveRouteOutputContract(skill.name, route);
      const contractActive = outputContract.level !== "off" && outputContract.schema !== undefined;
      const outputContractText = contractActive && outputContract.schema !== undefined
        ? buildOutputContractBlock(outputContract.schema)
        : "";
      // 违约标记（lite 恒置位；strict 仅在重写后仍违约时置位）：delegate 的 output 是 string，
      // 故标记经可选回调 onDelegateResult 交给程序化调用方（缺省无该能力 → 静默跳过）。
      const contractState: { violated: boolean } = { violated: false };

      // ③ 注入该 skill 的精简指令（brief）+ 用户具体任务（spawn 不继承父上下文，必须自包含）
      const brief = skill.brief?.trim();
      if (!brief) {
        ctx.logger?.warn?.('delegate: skill "' + skillTag + '" 缺少 brief，回退完整 content');
      }

      // 降级原因收集槽：preset / toolFilter / **路由** 的 fail-soft 各登记一条，最终由
      // runAttempts 在 result-budget 裁剪**之后**拼到返回文本末尾（当前进程不落盘日志，
      // 只打 warn 等于静默失败 —— 今天为此时踩坑：preset 未声明 / toolFilter 失效都看不见）。
      // 必须在 buildAgentOptions **之前**声明：路由三处降级经 onDegrade 直接回填这里。
      const degradeNotes: DegradeNote[] = [];

      // ④ 构造 agentOptions（共享函数；provider 未配 model 时解析该 provider 的默认模型；
      //    P1-2：路由未显式配置的字段由 skill 分层默认值补，用户配置永远优先）
      //    路由降级（provider 未注册 / model 回退 / 强度不支持）经 onDegrade 进 degradeNotes，
      //    再由 formatDegradeNotes 渲染进返回文本——「配了却没生效」不再静默。
      const agentOptions = await buildAgentOptions(
        route,
        ctx,
        skill.name,
        (note) => upsertDegradeNote(degradeNotes, note),
        parent,
      );

      // ④a' 模型身份（只读元数据）：取本次实际交给 startActivation 的 spec.agentOptions，
      //     不含 endpoint / API key / token / 完整配置；派生不出模型 id 就记「继承未解析」，
      //     绝不把 activation 谎称最终推理实证（inference 恒 unknown）。
      const officeModel = resolveActivationModel(agentOptions, route);

      // ④a″ 路由回执的「预选」视图：本次 dispatch 交给子会话的提案（宿主可能改写它，
      //      所以实际值必须另行从子会话读，不能把这里当成结果回包）。
      //      只收本包真的指定了的字段；未配路由 → undefined → 回执行恒为空串（返回文本逐字不变）。
      const selectedRoute = proposalFromRoute(route);

      // ④b P1-1 子代理工具表裁剪：skill 名 → resolveTier → TIER_TOOLS[tier] 的 deny（开关默认开；
      //     构造失败已在 resolveSkillToolFilter 内 fail-soft 成 undefined = 全量工具）。
      //     角色表取本次 execute 已解析的 roleTables（不是注册时的静态 config）：
      //     否则设置页把 co-fixer 覆盖成 ro 后，快照已是 ro 而裁剪仍按旧的写类档位算。
      // ④a″ 一次解析有效角色判定（档位 + 显式工具集）：其后的 preset / 工具裁剪 / 只读闸门
      //      全部读**同一份**结论。tools-only 角色（只写 tools、不写 tier）此前 tier=null，
      //      闸门按「非只读」放行，开关一关就继承父代理的写盘 / shell（权限升级）。
      const rolePolicy = policyFromRole(skillRole);
      const toolFilter = resolveSkillToolFilter(
        skill.name,
        config.toolFilter?.enabled ?? true,
        ctx.logger,
        roleTables.customRoles,
        roleTables.roleOverrides,
        rolePolicy,
      );

      // ①b skill 名未匹配 / skill 缺失兜底：resolveSkillAndRoute 已把原因写进 note，
      //     这里登记一条，确保「skill 拼错」这类静默降级经 formatDegradeNotes 出现在返回文本里。
      if (skillNote !== undefined) {
        upsertDegradeNote(degradeNotes, {
          id: "skill",
          what: "skill 名未命中",
          effect: "子代理已按兜底角色 " + skill.name + " 执行",
          reason: skillNote,
        });
      }

      // ④c 子代理独立精简 preset（按档位映射 readonly / readonly-net / write / write-shell / cordis）：
      //     undefined = 继承父 preset（仅 co-orchestrator 与关闭开关时）。
      //     preset 缺失 / 挂载失败**不再**降级继承父 preset（那会把父组合原样复制给子代理，
      //     纯调度父代理 → 残废子代理，执行型父代理 → 越权全量工具），由 startSubagentRun
      //     fail-closed 抛 PresetUnavailableError；
      //     档位本身没有 preset 映射时按权限族降级并 warn（见 resolveSkillAgentPreset）。
      const agentPreset = resolveSkillAgentPreset(
        skill.name,
        subagentPresetEnabled,
        customRoles,
        ctx.logger,
        roleTables.roleOverrides,
        rolePolicy,
      );
      // ④c″ 本次子任务的真实档位（**同一份**有效判定）：只读任务（ro / ro-net，含 tools-only
      //      角色派生出的只读档）即使父组合可证明是执行型，也不允许隐式继承——否则只读任务
      //      会凭空拿到写盘 / shell。config 关闭 / preset 解析不出时也要带上，startSubagentRun
      //      据此 fail-closed。
      const taskTier = rolePolicy?.tier ?? null;
      const readOnlyTarget = isReadOnlyTier(taskTier) || isReadOnlyTierPresetId(String(agentPreset ?? ""));
      // ④c′ T3：拿不到独立子预设（开关关闭 / co-orchestrator）时，只有可证明的执行型父才允许
      //      隐式继承父组合。纯调度父 / 只读父 / 取不到身份的父在**创建子代理之前**就报可操作错误
      //      （否则会派出一个没有 read/write/edit/shell 的空壳，用户白等一次派发）。
      if (agentPreset === undefined && readOnlyTarget) {
        const blocked = describeReadOnlyTaskBlocked({ label: "delegate:" + skillTag, taskTier });
        ctx.logger?.warn?.("[cohub preset] " + blocked);
        throw new PresetUnavailableError(blocked);
      }
      if (agentPreset === undefined && !allowsPresetInheritance(parentComposition)) {
        const blocked = describePresetInheritanceBlocked(parentComposition, "delegate:" + skillTag);
        ctx.logger?.warn?.("[cohub preset] " + blocked);
        throw new PresetUnavailableError(blocked);
      }

      // ⑤ 执行器环境契约注入（共享函数）：指纹只算一次，契约解析与随后的学习者共用
      const fp = envFingerprint();
      const contractResult = resolveContractText(
        { enabled: envContract.enabled, text: envContract.text },
        envSig,
        ctx,
        fp,
      );
      const contractText = contractResult.text;

      // ⑥ 中止/失败重试循环（P1-2）+ N2 停滞检测（P3-1）：
      //    默认 maxRetries=0 → 单次尝试，失败即抛错（带结构化 cause）；
      //    stall.enabled=true 时每个 attempt 挂看门狗，提前中止并计入同一 maxRetries 预算。
      // ⑥⑦ 前台/后台共用的尝试循环：原前台路径整体内联在此闭包内，前台照旧直接调用，
      //      后台由 job 生产者调用——同一个实现，避免两条路径行为分叉。
      // outerSignal：前台 = exec.signal（父轮次中止转发）；后台 = job cancel 驱动的独立 signal
      //      （后台不能沿用 exec.signal：工具返回后父轮次结束，会把子代理误杀）。
      // 批2：后台任务草稿（仅后台提交时设置）。reportAttemptBind 据此把 dispatchId / attempt /
      // childSessionId / runId 写回控制表 —— 补上「jobId → childSessionId」记录。
      let bgTaskRef: BackgroundTaskDraft | undefined;
      // 固定交付文件（运行时保证写，不靠提示词）：最近一次写出的结构化元信息。
      // 后台 settle 兜底据此判断「是否已写」；前台 success / failed 出口用它拼回执行。
      let lastDeliverable: DeliverableInfo | undefined;
      // 交付文件头部的 prompt 摘要（sha256 前 16 位；由 attempt 循环内的 promptText 生成后记录）。
      let lastPromptDigest: string | undefined;
      // 主动取消「先交接再停」的运行态观测（仅后台单发读取；前台不读，零行为变化）：
      // lastBgChildSessionId 在 reportAttemptBind 同步记录（不等 lastRunId 循环外赋值）；
      let lastBgChildSessionId = "";
      let lastBgAttemptNo = 1;
      let lastBgDispatchId: string | undefined;
      // 对象属性避免 TS 控制流把「定时器/回调内改写」的闭包 boolean 窄化成字面量 false。
      const bgCancelHandoffActiveRef: { active: boolean } = { active: false };
      const runAttempts = async (outerSignal: AbortSignal | undefined): Promise<string> => {
        let lastReason = "unknown";
        // P5：SubagentResult.diagnostic 原样保留（官方 run-settlement.js 用它拼错误详情）。
        // 必须与 lastReason 分开：lastReason 参与 RETRYABLE 精确匹配，拼接会破坏重试判定。
        let lastDiagnostic: string | undefined;
        let lastPartial = "";
        // P1-3：被丢弃的大段 partial 的预算内版本（只进 err.cause，不进 error.message）
        let lastPartialBudget = "";
        // 输出上限截断（max-tokens）要落盘的是「最终失败那次」的完整 partial：留原文，等重试定局后在 ⑧ 统一落盘一次。
        let lastPartialRaw = "";
        // 失败出口的「原文回传」素材：最后一次 attempt 的结算对象（含 output / diagnostic / 残留 error）。
        // 必须是可变声明而不是 error.message 内联：循环外（重试耗尽）仍要能读到它。
        let lastOutcome: any;
        // 子会话 id 同理：run 声明在 for 循环体内，循环外不可见 → 单独记一份
        let lastRunId = "";
        // 路由快照同理：必须在 dispose 前同步捕获（dispose 后会话已不在内存注册表），
        // 成功出口在 finally 之后才执行，所以只能靠这份循环外变量带过去。
        let lastRouteCapture: RouteCapture | undefined;
        // 停滞信息经可变状态对象承载：直接 let 声明会在闭包/循环内被 TS 流分析收窄为 never
        // （循环头声明值为 null 时，三元判断的真分支类型为 never），对象属性则保持 StallInfo | null。
        const stallState: { last: StallInfo | null } = { last: null };
        // 任务 #4：最近一次 attempt 的交接停止结果（致命档「先交接再停」序列产出；无交接时为 undefined）。
        // 经可变对象带出循环，供失败出口（err.cause / 终态 detail / 终态摘要）与后台 done 使用。
        const handoffState: { terminal?: DelegateHandoffTerminal; suspended?: boolean } = {};
        let retries = 0;
        // 输出上限截断（max-tokens）的续跑计数：与 retries / maxRetries 分开限次（最多 1 次）。
        let maxTokensRetries = 0;
        // 整合接线 a：最近一次 attempt 的派发标识。循环内的出口（成功 / 宿主 reject）直接用
        // attemptNo / dispatchId；循环外的失败出口（⑧ 重试耗尽）只能靠这里带出最后一次 attempt。
        const lastDispatch: { attemptNo?: number; dispatchId?: string } = {};
        // 波3：契约违约重写的状态（level=off 时 contractActive=false，下面全部分支都不进入；
        // 循环上界因此恒为 retry.maxRetries，迭代次数与旧版完全一致）。
        // 只加一次迭代：闭包式计数保证「最多重写一次」，不可能出现第三次派发。
        let contractExtraAttempts = 0;
        let contractRewriteNote = "";

        for (let attempt = 0; attempt <= retry.maxRetries + contractExtraAttempts; attempt++) {
          // P4（observer）：本 attempt 的起止时间与 1-based 序号；四条出口（成功/失败/超时/中止）
          // 统一经 reportAttempt 上报，observer 缺省时该函数立即 return（零行为变化）。
          const attemptStartedAt = Date.now();
          const attemptNo = attempt + 1;
          const dispatchId = nextDispatchId("delegate");
          // 每次 attempt 重置交接终态：不要把上一次 attempt 的现场当成这一次的。
          handoffState.terminal = undefined;
          handoffState.suspended = false;
          lastDispatch.attemptNo = attemptNo;
          lastDispatch.dispatchId = dispatchId;
          const officeRootId = resolveOfficeRootSessionId(parent);
          const officeTeamId = teamScope.team?.id;
          const reportAttempt = (
            childSessionId: string,
            outcome: DelegateAttemptRecord["outcome"],
            stopReason?: string,
          ): void => {
            const onAttempt = observer?.onAttempt;
            if (!onAttempt) return;
            try {
              onAttempt.call(observer, {
                skill: skill.name,
                attempt: attemptNo,
                childSessionId,
                startedAt: attemptStartedAt,
                endedAt: Date.now(),
                outcome,
                ...(stopReason === undefined ? {} : { stopReason }),
                dispatchId,
                rootSessionId: officeRootId,
                ...(officeTeamId === undefined ? {} : { teamId: officeTeamId }),
                model: officeModel,
              });
            } catch (error) {
              // 观测者抛错绝不能中断委派：只 warn，调用方的返回/抛错路径保持原样
              ctx.logger?.warn?.("[cohub observer] onAttempt 抛出异常（已忽略）："
                + String((error as any)?.message ?? error));
            }
          };
          const stallNote = stallState.last ? "；停滞诊断：" + stallState.last.diagnostics : "";
          // P6（办公室）：起点与绑定钩子。observer 缺省 / 无新方法时零行为变化。
          // 任务短标题只用角色名/短标签，**不收集 prompt**（首行也可能含密钥或内部路径）。
          const officeTask = skill.name;
          const reportAttemptStart = (): void => {
            if (!observer?.onAttemptStart) return;
            try {
              observer.onAttemptStart({
                skill: skill.name,
                attempt: attemptNo,
                rootSessionId: officeRootId,
                parentSessionId: officeRootId,
                task: officeTask,
                startedAt: attemptStartedAt,
                dispatchId,
                ...(officeTeamId === undefined ? {} : { teamId: officeTeamId }),
                model: officeModel,
              });
            } catch (error) {
              ctx.logger?.warn?.("[cohub observer] onAttemptStart 抛出异常（已忽略）："
                + String((error as any)?.message ?? error));
            }
          };
          const reportAttemptBind = (childSessionId: string): void => {
            if (childSessionId.length > 0) {
              lastBgChildSessionId = childSessionId;
            }
            lastBgAttemptNo = attemptNo;
            lastBgDispatchId = dispatchId;
            if (bgTaskRef !== undefined) {
              try {
                void backgroundTasks.bindAttempt(bgTaskRef.taskId, {
                  attempt: attemptNo,
                  dispatchId,
                  ...(childSessionId.length > 0 ? { childSessionId, runId: childSessionId } : {}),
                }).catch(() => { /* 绑定失败不影响派发 */ });
              } catch { /* 绑定失败不影响派发 */ }
            }
            if (!observer?.onAttemptBind) return;
            try {
              observer.onAttemptBind({ skill: skill.name, attempt: attemptNo, childSessionId, dispatchId });
            } catch (error) {
              ctx.logger?.warn?.("[cohub observer] onAttemptBind 抛出异常（已忽略）："
                + String((error as any)?.message ?? error));
            }
          };
          // 波3：契约重写迭代用专属说明（优先于中止重试说明——两者语义不同，不能混读）
          const retryNote = contractRewriteNote.length > 0 ? contractRewriteNote : attempt > 0
            ? "\n\n[重试 #" + attempt + "] 上一次执行中止，原因：" + lastReason
              + (lastDiagnostic === undefined ? "" : "；诊断：" + lastDiagnostic)
              + "；已完成部分：" + (lastPartial || "（无）") + stallNote
              + "。请从中断处继续，不要重复已完成步骤。"
            : "";
          const promptText = buildDelegatePrompt({
            skill,
            // 任务 #4：启动提示写交接格式（单发 delegate 才追加；批量路径与既有调用方缺省逐字节不变）。
            handoffGuide: true,
            // Graphify 短提示按**实际最终档位**定权限：读本次唯一那份有效判定（rolePolicy，
            // 含 customRoles / roleOverrides / tools-only 派生档），故把 co-fixer 覆盖成 ro
            // 或给一个 tools-only 角色后不会仍提示 refresh。
            // 判定缺失时省略该键 → 提示层回退内置档位，行为与接线前一致。
            ...(rolePolicy === undefined ? {} : { tier: rolePolicy.tier }),
            // 自定义角色：注入其 prompt 作为角色指令（brief）；内置角色不传 → 逐字不变
            ...(skillRole !== undefined && !skillRole.builtin && skillRole.skill.brief.length > 0
              ? { customPrompt: skillRole.skill.brief }
              : {}),
            contractText,
            userPrompt: args.prompt,
            retryNote,
            // off 时为空串 → 与旧版逐字节一致（空串拼接不改变任何字符）
            outputContractText,
            // 0.31.5：固定交付文件与分段写入协议（路径与成功/失败出口写出的交付文件同一口径：
            // taskId = 控制表 id（后台）或本次 dispatchId（前台），attempt = 本次 attemptNo）。
            deliverableChunkText: buildDeliverableChunkProtocol({
              workspace: resolveDeliverableWorkspace(ctx, exec?.agent),
              taskId: bgTaskRef?.taskId ?? dispatchId,
              attempt: attemptNo,
            }),
          });
          // 固定交付文件头部的 prompt 摘要（sha256 前 16 位，不落原文）。
          lastPromptDigest = deliverablePromptDigest(promptText);

          // N2（P3-1）：启用时自建 AbortController 并转发 exec.signal（T3：父中止 → 子中止）；
          // 看门狗在 start 之前挂事件总线；enabled=false 时保持 P1 原路径（signal 直传，不注册监听）。
          const ac = stall.enabled ? new AbortController() : null;
          let onExecAbort: (() => void) | null = null;
          const forwardAbort = () => { if (ac && !ac.signal.aborted) ac.abort(); };
          if (ac && outerSignal) {
            if (outerSignal.aborted) forwardAbort();
            else { onExecAbort = forwardAbort; outerSignal.addEventListener("abort", onExecAbort, { once: true }); }
          }
          const signal = ac ? ac.signal : outerSignal;
          // 任务 #4：致命档「先交接、再停」——requestHandoff → 无响应窗口 → 固化现场 → closeHandoff → forwardAbort。
          // 无交接协调器（旧宿主 / 嵌入测试）时维持原语义：立即 forwardAbort()。
          let attemptRunId = "";
          let handoffStop: Promise<DelegateHandoffTerminal> | null = null;
          // M1：挂起成功后用本信号让 run.result 竞速以「已挂起」收口（不 abort ac、不 dispose：保留 Activation 与 inbox）。
          const SUSPENDED_RACE = { delegateRaceSuspended: true } as const;
          let suspendRaceReject: ((reason: unknown) => void) | null = null;
          const suspendedSignal = new Promise<never>((_resolve, reject) => { suspendRaceReject = reject; });
          const beginHandoffStop = (info: StallInfo): Promise<DelegateHandoffTerminal> => {
            const hub = resolveBackgroundHandoffHub(ctx, parent);
            if (hub === undefined) {
              const noHub: DelegateHandoffTerminal = { requested: false, delivered: false, unresponsive: false, closed: false };
              forwardAbort();
              return Promise.resolve(noHub);
            }
            const runId = attemptRunId;
            const work = (async (): Promise<DelegateHandoffTerminal> => {
              let terminal: DelegateHandoffTerminal = { requested: false, delivered: false, unresponsive: false, closed: false };
              let handoffId: string | undefined;
              // P1：有在途工具（或「未知是否有在途」）时，回落路径也不得强停 —— 置 true 后走延后收口（见 deferClosure）。
              let inFlightRisk = false;
              // 未登记的拒建回执（容量满 → handoffId 以 "hof:capacity-full" 为前缀、每份回执唯一，hub.getRecord 恒为 undefined）：
              // 合成快照与 record.partialSummary（现场 + 占用概览）只存在于 request.record 上，必须带进终态，否则主代理无现场可裁决。
              // 注意：不把它登记进 hub（不占序号、不发事件）—— S5 不变量（prune 只删 closed、满则拒建）保持不变。
              let refusalRecord: HandoffRecord | undefined;
              /**
               * P1：回落路径的「延后收口」——挂起未确认（suspendHandoff 非 ok / 抛错，或交接序列异常）但仍有在途工具
               * （或无法判定）时，不强停、不丢现场：
               *   · 不 forwardAbort、不 dispose（finally 看到 handoffState.suspended 跳过 safeDispose）→ 保留子会话、Activation/inbox；
               *   · 仍固化现场摘要（buildHandoffSummary ≤1800 字节）供主代理判断；
               *   · 登记挂起 run 的释放（同一 handoffId 一次性消费、重复释放幂等）；
               *   · 按二次上限（verdictBudgetMs，自此刻起算）挂到期守卫：到点仍无法确认停住 → closeHandoff(force) 按原 timeout 收口并释放 run。
               * P6 语义边界：挂起/收口端口走宿主 subagents.interrupt 或 child.cancel(keepInbox:true)，会打断子会话当前轮
               * （宿主 cancel 可能中止正在跑的工具）——墙钟已超预算，打断当前轮是合理的；本路径保证的是
               * 「不杀整个 run、不丢现场、保留可续接的子会话」。
               */
              const deferClosure = (unresponsive: boolean): void => {
                let hubRecord: HandoffRecord | undefined;
                try { hubRecord = handoffId === undefined ? undefined : hub.getRecord(handoffId); } catch { hubRecord = undefined; }
                // 已登记 → 用 hub 的实时记录；未登记（容量满拒建 / 记录已回收）→ 退回拒建回执的合成快照（仅作现场来源，不登记回执）。
                const deferredRecord: HandoffRecord | undefined = hubRecord ?? refusalRecord;
                terminal = {
                  ...terminal,
                  unresponsive,
                  closed: false,
                  suspended: true,
                  ...(deferredRecord === undefined ? {} : { record: deferredRecord }),
                };
                try {
                  if (deferredRecord !== undefined) {
                    terminal = { ...terminal, summary: buildHandoffSummary(deferredRecord, { maxBytes: TERMINAL_HANDOFF_SUMMARY_BYTES, stage: "suspended" }) };
                  }
                } catch { /* 摘要生成失败不阻断保留 */ }
                if (handoffId === undefined) return;
                const hid = handoffId;
                try {
                  registerSuspendedRunRelease(hid, () => {
                    handoffState.suspended = false;
                    return safeDispose();
                  });
                } catch { /* 登记失败不影响保留 */ }
                const budgetMs = typeof hub.verdictBudgetMs === "number" && Number.isFinite(hub.verdictBudgetMs) && hub.verdictBudgetMs > 0
                  ? hub.verdictBudgetMs : DEFAULT_VERDICT_BUDGET_MS;
                const expireTaskId = bgTaskRef?.taskId;
                const expiresAt = Date.now() + budgetMs;
                const onExpired = (): void => {
                  try { if (expireTaskId !== undefined) (backgroundTasks as any).expireHandoffWait?.(expireTaskId, hid); } catch { /* 忽略 */ }
                };
                if (hubRecord !== undefined) {
                  try {
                    scheduleVerdictExpiryGuard(hub, hid, expiresAt, onExpired);
                  } catch { /* 守卫失败不影响保留 */ }
                } else {
                  // 窄的到期路径（仅未登记的拒建/记录已不在）：hub 里没有可 close 的记录，通用守卫的 getRecord 恒为 undefined 会直接放弃；
                  // 这里等到二次上限后按原 timeout 收口：中止并释放保留的 run（不登记合成回执、不破坏 S5）。
                  try {
                    scheduleUnregisteredHoldExpiry(hid, expiresAt, () => {
                      onExpired();
                      // 到期确认收口：此刻才强停（中止整个 run），再经登记的释放回调 dispose 保留的句柄。
                      forwardAbort();
                    });
                  } catch { /* 守卫失败不影响保留 */ }
                }
              };
              try {
              try {
                const ownerSessionId = resolveOwnerSessionId(exec);
                const request = await hub.requestHandoff({
                  ...(bgTaskRef === undefined ? {} : { taskId: bgTaskRef.taskId }),
                  attempt: attemptNo,
                  dispatchId,
                  round: attemptNo,
                  ...(ownerSessionId === undefined ? {} : { ownerSessionId }),
                  childSessionId: runId,
                  runId,
                  skill: skill.name,
                  title: "delegate:" + skillTag,
                  reason: "stall",
                  readScene: true,
                });
                handoffId = request.handoffId;
                // 容量满等拒建：回执带合成快照与 record.partialSummary（拒绝说明 + 观察缓存现场 + 占用概览），
                // 记录本身不落盘；保留到终态以便主代理仍能拿到有界现场，并能走「未登记拒建」的窄到期路径。
                // 只认「hub 里查不到」的回执：投递失败等已登记记录同样带 record（且 ok=false），它们走正常挂起/收口路径。
                let registeredInHub = true;
                try { registeredInHub = hub.getRecord(request.handoffId) !== undefined; } catch { registeredInHub = true; }
                if (request.ok !== true && request.record !== undefined && !registeredInHub) refusalRecord = request.record;
                terminal = {
                  ...terminal,
                  requested: true,
                  handoffId,
                  delivered: request.ok === true,
                  ...(request.error === undefined || request.ok === true ? {} : { error: maskSecrets(request.error).slice(0, 200) }),
                };
              } catch (error) {
                // 发起失败 / 无权限 / 无 childId 等：都不是「无响应」证据，也不等待窗口。
                const message = error instanceof Error ? error.message : String(error);
                terminal = { ...terminal, error: maskSecrets(message).slice(0, 200) };
              }
              if (handoffId !== undefined) {
                const delivered = terminal.delivered === true;
                if (delivered) {
                  // 无响应窗口：自 sendMessage 成功返回（deliveredAt）或最后一次有效交接进展起算，由 hub 的 deadlineAt 维护
                  // （有效进展会顺延 deadlineAt；重复事件不会）。投递失败 / 送达不明 / 无 childId / 无观察通道一律不判无响应。
                  const windowMs = typeof hub.unresponsiveWindowMs === "number" && Number.isFinite(hub.unresponsiveWindowMs) && hub.unresponsiveWindowMs > 0
                    ? hub.unresponsiveWindowMs
                    : 10_000;
                  const hardCapMs = windowMs + 5_000;
                  const waitStartedAt = Date.now();
                  while (true) {
                    const before = hub.getRecord(handoffId);
                    if (before === undefined) break;
                    if (before.report?.complete === true) break; // 子代理已完整交代：不是无响应
                    // 判定与到期比较必须共用同一个时钟样本：isUnresponsive 只在「采样时已到期」才顺延在途窗口，
                    // 若判定用较早的时钟、到期比较另取 Date.now()，跨过 deadline 毫秒边界时会把「尚未重新判定」误当成
                    // 「到期仍不满足无响应判定」而提前退出轮询（循环外那次判定才顺延 deadline，却已错过继续等待）。
                    const now = Date.now();
                    if (hub.isUnresponsive(handoffId, now)) break; // 确认无响应（送达 + 有观察通道 + 窗口到期 + 未完整回复）
                    // isUnresponsive 可能因在途工具（running）把窗口顺延到 now+windowMs：必须重新读最新 deadlineAt
                    const rec = hub.getRecord(handoffId);
                    if (rec === undefined) break;
                    if (rec.report?.complete === true) break;
                    const deadline = rec.deadlineAt;
                    if (deadline === undefined) break;
                    if (now >= deadline) break; // 同一时钟样本：窗口到期但仍不满足无响应判定 → 不按无响应计，也不无限等
                    if (now - waitStartedAt >= hardCapMs) break; // 进展无限顺延时的硬上限
                    await new Promise<void>((resolve) => {
                      // 交接等待期间**不 unref**：这段窗口（由 deadline / hardCapMs 封顶）本身就是要走完的等待，
                      // 提前 unref 会让进程在窗口走完前退出、丢掉交接记录与终态摘要；轮询结束即无残留 timer。
                      setTimeout(resolve, Math.min(50, Math.max(1, deadline - now)));
                    });
                  }
                }
                // 强停前固化已有现场（观察缓存优先、零 IO；否则 readSession 兜底 + 2s race）。
                try { await hub.collectScene(handoffId); } catch { /* 现场读取失败不阻断强停 */ }
                let confirmedUnresponsive = false;
                try {
                  if (delivered) {
                    try { hub.tick(); } catch { /* 标记失败不影响判定 */ }
                    confirmedUnresponsive = hub.isUnresponsive(handoffId) === true;
                  }
                } catch { confirmedUnresponsive = false; }
                // 只有确认无响应才按「无响应」关闭；已收到完整五项交接按「已完成交接」（completed）关闭，不冒充无响应也不标成强制停止；
                // 仍有在途工具（status==="running"）时绝不 force 强停——close 会被拒（not-unresponsive），如实记 closed=false；
                // 其余（窗口到期仍无证据 / 投递失败 / 查询失败）按最终停止关闭（basis="forced"）。
                const latestForClose = hub.getRecord(handoffId);
                const completedHandoff = latestForClose?.report?.complete === true;
                // P1：「是否有在途工具」未知（查询不可用 / 抛错 / 返回值非布尔）同样保守处理 —— 视为有在途风险。
                let inFlightTool = false;
                let inFlightUnknown = false;
                try {
                  if (typeof hub.hasInFlightWork === "function") {
                    const value = hub.hasInFlightWork(handoffId);
                    if (value === true) inFlightTool = true;
                    else if (value !== false) inFlightUnknown = true;
                  } else inFlightUnknown = true;
                } catch { inFlightUnknown = true; }
                inFlightRisk = inFlightTool || inFlightUnknown;
                // 未登记的拒建回执（容量满）不可能确认停住（record.phase 恒为 active、无 stopConfirmed）→ 一律按有风险保守处理，
                // 不落入 closeHandoff+forwardAbort 的强停出口；走延后收口并带出回执现场。
                if (refusalRecord !== undefined) inFlightRisk = true;
                // M1：超时/致命档先交接、再挂起（不直接强停）：
                //   · 子代理已完成交接（report.complete）或确认持续无响应 → suspendHandoff（interrupt keepInbox:true 保留 Activation/inbox）
                //   · hub 阶段进入 suspended；后台模式同时在任务表登记 handoffWait（私有，不进 snapshot/事件）
                //   · 未确认停住（suspend 失败 / 端口报错）绝不标为已挂起：有在途工具/未知 → 延后收口（保留 run，不 forwardAbort）；
                //     无在途工作且窗口到期无证据 → 才回落到旧的强停出口（closeHandoff → forwardAbort）
                let suspended = false;
                let suspendError: string | undefined;
                // 第 1 项：有在途工具（in-flight：如工具 status==="running"）时即使到 hardCap 也绝不强停——
                // 与「已完成交接 / 确认无响应」一样走挂起路径，把控制权交给主代理裁决。
                // 只有无在途工作且窗口到期（有证据→isUnresponsive 已在上列；投递失败/无观察通道等无证据情形）
                // 才落回 closeHandoff(force)+forwardAbort 的旧强停出口（强停前仍固化现场摘要）。
                if (confirmedUnresponsive || completedHandoff || inFlightRisk) {
                  try {
                    const suspendRes = await hub.suspendHandoff(handoffId, {
                      reason: "stall：" + (info.signals.join(",") || "unknown"),
                      interrupt: true,
                    });
                    if (suspendRes.ok === true) suspended = true;
                    else suspendError = maskSecrets(String(suspendRes.error ?? suspendRes.reason)).slice(0, 200);
                  } catch (error) {
                    suspendError = maskSecrets(error instanceof Error ? error.message : String(error)).slice(0, 200);
                  }
                }
                if (suspended) {
                  const liveRecord = hub.getRecord(handoffId);
                  terminal = {
                    ...terminal,
                    unresponsive: confirmedUnresponsive,
                    closed: false,
                    suspended: true,
                    ...(liveRecord === undefined ? {} : { record: liveRecord }),
                  };
                  if (bgTaskRef !== undefined) {
                    try {
                      const ownerForWait = resolveOwnerSessionId(exec);
                      if (ownerForWait !== undefined) {
                        const taskSuspend = await backgroundTasks.suspendForHandoff({
                          taskId: bgTaskRef.taskId,
                          actorSessionId: ownerForWait,
                          handoffId,
                          runId,
                          ...(liveRecord?.expiresAt === undefined ? {} : { expiresAt: liveRecord.expiresAt }),
                          ...(liveRecord?.partialSummary === undefined ? {} : { partialSummary: liveRecord.partialSummary }),
                        });
                        if (taskSuspend.ok !== true) {
                          ctx.logger?.warn?.("[cohub handoff] 任务表挂起登记未生效（" + taskSuspend.reason + "）");
                        }
                      }
                    } catch (error) {
                      ctx.logger?.warn?.("[cohub handoff] 任务表挂起登记失败（已忽略）：" + (error instanceof Error ? error.message : String(error)));
                    }
                  }
                  try {
                    const frozenRecord = hub.getRecord(handoffId) ?? liveRecord;
                    if (frozenRecord !== undefined) {
                      terminal = {
                        ...terminal,
                        record: frozenRecord,
                        summary: buildHandoffSummary(frozenRecord, { maxBytes: TERMINAL_HANDOFF_SUMMARY_BYTES, stage: "suspended" }),
                      };
                    }
                  } catch { /* 摘要生成失败不阻断挂起 */ }
                  // 第 4 项：挂起期间保留 run（Activation / inbox）；到期 / stop 裁决 / 重派绑定成功时释放。
                  registerSuspendedRunRelease(handoffId, () => {
                    handoffState.suspended = false;
                    return safeDispose();
                  });
                  const expireTaskId = bgTaskRef?.taskId;
                  scheduleVerdictExpiryGuard(hub, handoffId, terminal.record?.expiresAt, expireTaskId === undefined ? undefined : () => {
                    try { (backgroundTasks as any).expireHandoffWait?.(expireTaskId, handoffId); } catch { /* 忽略 */ }
                  });
                } else if (inFlightRisk) {
                  // P1：挂起未确认（suspendHandoff 非 ok / 抛错）但存在在途工具（或未知）→ 绝不走强停回落：
                  // 旧实现 force=false 的 closeHandoff 被 hub 以 not-unresponsive 拒绝后，仍无条件 forwardAbort()，
                  // 并在 finally 处 safeDispose() —— 等于强停有在途工具的 run。改为延后收口（保留 run 与现场）。
                  if (suspendError !== undefined) terminal = { ...terminal, error: suspendError };
                  try { await hub.collectScene(handoffId); } catch { /* 现场固化失败不阻断保留 */ }
                  deferClosure(confirmedUnresponsive);
                } else {
                if (suspendError !== undefined) terminal = { ...terminal, error: suspendError };
                try {
                  const closed = await hub.closeHandoff(handoffId, {
                    force: !confirmedUnresponsive && !completedHandoff && !inFlightRisk,
                    reason: "stall：" + (info.signals.join(",") || "unknown"),
                  });
                  terminal = {
                    ...terminal,
                    unresponsive: confirmedUnresponsive,
                    ...(closed.basis === undefined ? {} : { basis: closed.basis }),
                    closed: closed.ok === true,
                    ...(closed.error === undefined ? {} : { closeError: closed.error }),
                  };
                } catch (error) {
                  const message = error instanceof Error ? error.message : String(error);
                  terminal = {
                    ...terminal,
                    unresponsive: confirmedUnresponsive,
                    ...(confirmedUnresponsive ? { basis: "unresponsive" as const } : {}),
                    closed: false,
                    closeError: maskSecrets(message).slice(0, 200),
                  };
                }
                // 固化后的终态摘要（≤1800 字节 UTF-8）：显式传 TERMINAL_HANDOFF_SUMMARY_BYTES。
                const finalRecord = hub.getRecord(handoffId);
                if (finalRecord !== undefined) {
                  terminal = { ...terminal, record: finalRecord };
                  try {
                    terminal = {
                      ...terminal,
                      summary: buildHandoffSummary(finalRecord, { maxBytes: TERMINAL_HANDOFF_SUMMARY_BYTES, stage: "closed" }),
                    };
                  } catch { /* 摘要生成失败不阻断强停 */ }
                }
                }
              }
              } catch (error) {
                // 交接序列自身异常：有在途工具风险 → 同样延后收口（不强停、保留 run 与现场）；否则记录后照常 forwardAbort。
                const message = error instanceof Error ? error.message : String(error);
                terminal = { ...terminal, error: maskSecrets(message).slice(0, 200) };
                if (inFlightRisk) deferClosure(terminal.unresponsive === true);
              }
              handoffState.terminal = terminal;
              if (terminal.suspended === true) {
                // 已挂起：保留 Activation（不 abort ac、不 dispose；finally 据此跳过 safeDispose），只解除 run.result 竞速。
                handoffState.suspended = true;
                try { suspendRaceReject?.(SUSPENDED_RACE); } catch { /* 竞速已结束 */ }
                return terminal;
              }
              forwardAbort();
              return terminal;
            })();
            return work;
          };
          let watchdog: StallWatchdog | null = null;
          let stallInfo: StallInfo | null = null;
          if (ac) {
            watchdog = new StallWatchdog(stall, (info) => {
              // 致命档（或告警超上限升级）：任务 #4 起先交接再停——发起交接并给无响应窗口，确认后才 forwardAbort()。
              // 交接序列本身自行兜底：requestHandoff 抛错 / 无 hub 都不会让它悬空。
              // 主动取消交接已在途时不再触发 stall 交接，避免与 cancel 交接争用同一 scope 记录。
              if (bgCancelHandoffActiveRef.active) return;
              stallInfo = info;
              ctx.logger?.info?.("[cohub stall] " + JSON.stringify(info));
              if (handoffStop === null) handoffStop = beginHandoffStop(info);
            }, (info) => {
              // 告警档（S2/S3）：只发 warning、不中止。复用既有 logger 出口（不新造事件体系）；
              // 内容是结构化 StallInfo（含档位 signals / 静默时长 / 升级上限说明），外面能直接看到。
              ctx.logger?.warn?.("[cohub stall advisory] " + JSON.stringify(info));
            });
            const attached = watchdog.attach(ctx);
            if (!attached) {
              // 三态降级：无 session/event 事件源 → 看门狗不可用，维持现状（最终超时兜底）
              ctx.logger?.warn?.("[cohub stall] 无 session/event 事件源，停滞检测降级为关闭（维持现状）");
            }
          }

          // P3-2（N1）：use="auto" 时挂独立轻量观测，累计环境契约类错误签名；
          // 无事件源（ctx.on 缺失）自动降级（不观测不写，行为不变）。
          let learner: EnvSignatureLearner | null = null;
          if (envSig.use === "auto") {
            learner = new EnvSignatureLearner({
              fingerprint: fp,
              confirmCount: envSig.confirmCount,
              errorCategories: envSig.errorCategories,
              write: (data) => writeEnvSignatures(data, envSig.cachePath),
            });
            if (!learner.attach(ctx)) learner = null;
          }

          // ⑦ spawn 子代理（startSubagentRun → startActivation；本包只支持 0.2.2-rc.1+，
          //    provider 参数是 transport 名，固定 "spawn"；agentOptions.provider 才是 LLM 供应商名，别搞混）
          // T3（隔离增量）：调用前可判定的硬拒绝——早于 reportAttemptStart / 子代理创建
          // 父组合沿用本次 execute 已判定的一份（含 teams / customRoles 快照），不在此重算
          const presetGate = evaluateInheritanceGate({
            label: "delegate:" + skillTag,
            composition: parentComposition,
            ...(taskTier === null ? {} : { taskTier }),
            ...(agentPreset === undefined ? {} : { agentPreset }),
          });
          if (!presetGate.ok) {
            ctx.logger?.warn?.("[cohub preset] " + presetGate.error.message);
            throw presetGate.error;
          }
          let run: any;
          reportAttemptStart();
          try {
            run = await startSubagentRun(ctx, DEFAULT_SPAWN_TRANSPORT, {
              label: "delegate:" + skillTag,
              prompt: [{ type: "text", text: promptText }],
              parent,
              persona: DELEGATE_PERSONA,
              // P1-1：工具表裁剪（undefined 时不透传，等价于全量工具）
              ...(toolFilter !== undefined ? { toolFilter } : {}),
              // 子代理独立精简 preset（undefined 时不透传 = 继承父 preset）
              ...(agentPreset !== undefined ? { agentPreset } : {}),
              ...(agentOptions ? { agentOptions } : {}),
              // T3：父组合判定随 spec 下发，startSubagentRun 据此决定 preset 被拒时能否继承重试
              parentComposition,
              // T3：只读任务的真实档位（ro / ro-net）——被拒时禁止去掉 preset 继承执行父
              taskTier,
              signal,
              // preset / toolFilter 的 fail-soft 往这里登记降级原因（不传则仅 warn，旧行为）
              degradeNotes,
            });
            reportAttemptBind(String(run?.id ?? ""));
          } catch (error) {
            // T3：spawn 前/期间中止（prePublicationAbort）可能使 start() 抛错——归一为 aborted 处理
            if (watchdog) watchdog.detach();
            if (learner) learner.detach();
            if (onExecAbort && outerSignal) outerSignal.removeEventListener("abort", onExecAbort);
            // 同时判 outerSignal：stall 关闭时 ac 是 undefined（默认路径），
            // 只看 ac 会把父轮中止的 spawn 失败误归因为 failed 并直接 throw（重试语义也不同）。
            if (ac?.signal.aborted || outerSignal?.aborted === true) {
              lastReason = "aborted";
              lastDiagnostic = undefined;
              lastPartial = "";
              // 与上面两项同语义：中止路径没有「本次 attempt 的结算对象」，
              // 不清空会把上一 attempt 的输出当成本次终止原因（原文回传只能取本次可见内容）。
              lastOutcome = undefined;
              lastRunId = "";
              stallState.last = stallInfo;
              // P4：spawn 期间中止 —— 无子会话 id（run 未创建）
              if (stallInfo) reportAttempt("", "timeout", "aborted");
              else reportAttempt("", "aborted", "aborted");
              if (!RETRYABLE.has(lastReason) || attempt >= retry.maxRetries) break;
              retries++;
              await new Promise(r => setTimeout(r, retry.retryDelayMs));
              continue;
            }
            // P4：spawn 失败（非中止）—— 异常路径同样上报一次；原始 err 原样上抛
            // （真实错误文本随 error.message 到达调用方，不需要额外的 per-run 兜底变量）
            reportAttempt("", "failed", String((error as any)?.message ?? error));
            throw error;
          }
          // 任务 #4：交接序列按 childSessionId 下发指令，必须在 bind/看门狗触发前拿到真实 run.id。
          attemptRunId = String(run?.id ?? "");
          if (watchdog) watchdog.bind(run.id);
          if (learner) learner.bind(run.id);
          run.result.catch(() => {}); // dispose 后的拒绝不产生 unhandledRejection
          // 幂等释放：abort 竞速输掉时要先释放子运行，finally 里的释放必须是安全重入
          let disposed = false;
          const safeDispose = async (): Promise<void> => {
            if (disposed) return;
            disposed = true;
            try { await run.dispose(); } catch { /* 已释放 */ }
          };
          // 子代理不响应 signal 时 run.result 可能永不结算 —— 父轮次中止不能一直等：
          // 与同一 AbortSignal 竞速，输掉即先 safeDispose() 再抛（finally 要等 result 结算才到）。
          const RACED_ABORT = { delegateRaceAborted: true } as const;
          let abortHandler: (() => void) | null = null;
          let outcome: any;
          try {
            // 内层 try/catch 只负责竞速与错误归一；外层 finally 的清理在交接停止序列落定（见下方 gate）之后才执行。
            try {
            if (signal && !signal.aborted) {
              // 只有「开始等待时未中止」才参与竞速：竞速语义是「等待期间才中止」。
              const abortPromise = new Promise<never>((_, reject) => {
                const onAbort = () => reject(RACED_ABORT);
                abortHandler = onAbort;
                signal.addEventListener("abort", onAbort, { once: true });
              });
              outcome = await Promise.race([run.result, abortPromise, suspendedSignal]);
            } else {
              // 无 signal（不可中止）或进入前已中止：保持既有契约 —— 照常 spawn 并 await 结果，
              // 已中止的 signal 已原样转发给子代理，由子代理侧决定立即结算。
              // （此处不短路：竞速在 signal 已 abort 时会立刻输，不能用它取代等待。）
              // 已知风险（oracle 指出，测试契约反证不可改）：子代理完全不响应 signal 时此 await
              // 可能长期不结算；改成「不等待 + aborted 结算」会落到重试/抛错路径，
              // runtime-0.2 ④（pre-aborted 必须正常返回）直接红，故保留契约并记录风险。
              outcome = await Promise.race([run.result, suspendedSignal]);
            }
          } catch (error) {
            if (error === SUSPENDED_RACE) {
              // M1：交接完成 / 确认无响应后已挂起 —— 不进 dispose，按 aborted 归一到超时失败出口（cause 带 stall/handoff）。
              outcome = { stopReason: "aborted", output: [], diagnostic: "raced abort（已交接挂起，保留 Activation 等待主代理裁决）" };
            } else if (error === RACED_ABORT) {
              // race 输给 abort：先释放子运行，再归一到既有 aborted 出口（重试/结构化 cause 与本函数一致）
              await safeDispose();
              // 诊断信息：race 输掉时 run.result 未结算，output 拿不到 —— 显式标记，保住 partial 归因可辨性
              outcome = { stopReason: "aborted", output: [], diagnostic: "raced abort（result 未结算）" };
            } else if (stallInfo !== null) {
              // 任务 #4：致命档已发起交接后 run.result 迟到 reject —— 隔离为非成功结算（不原样上抛），
              // 保住 stall 归因（attemptOutcome=timeout / cause.stall），交接停止序列落定后统一走失败出口。
              reportAttempt(String(run?.id ?? ""), "failed", "error");
              const rejectText = error instanceof Error ? error.message : String(error);
              outcome = {
                stopReason: "aborted",
                output: [],
                diagnostic: "raced abort（交接后迟到拒绝，result 被隔离）：" + maskSecrets(rejectText).slice(0, 200),
              };
            } else {
              // P4：运行期拒绝也是失败出口（finally 已负责清理资源）。
              // 宿主 reject 常常只是一句概括（如 `… stopped with reason "error" …`），真正的终止原因
              // （如 `Concurrency limit exceeded …`）只在子会话最后事件里。**run 此刻尚未 dispose**
              // （finally 在下面才执行）：先按与 ⑧ 同一套优先级取末尾公开原文，再释放句柄。
              // aborted / timeout 已有确切归因时不读会话 —— 会话里更早的 assistant 片段不得替代它。
              const rejectRunId = String(run?.id ?? "");
              reportAttempt(rejectRunId, "failed", "error");
              if (signal?.aborted === true || outerSignal?.aborted === true || stallInfo !== null) throw error;
              const failure = await resolveFailureRawText({
                error,
                childSessionId: rejectRunId,
                reader: resolveSessionReader(ctx, exec?.agent),
                signal,
                sanitize: maskSecrets,
              });
              const hostMessage = String((error as any)?.message ?? error);
              // 路由回执（宿主 reject 路径）：主通道是派发前的 session/event 快照（rc.5 上 result
              // 结算时子会话已释放，回读必空），兜底才是尚未 dispose 的活会话；按本次 run 的
              // childId 归属，失败原因不变、绝不伪造实际值。
              const rejectReceipt = buildRouteReceipt({
                childId: rejectRunId,
                selected: selectedRoute,
                capture: captureRouteEpoch(ctx, parent, rejectRunId, run?.routeObserver),
                // 整合接线 a：带上本次 attempt 的派发标识（后台任务另带控制表 taskId）→ 台账可按
                // taskId+attempt 关联并拒收陈旧 attempt；无 taskId 的前台调用按 dispatchId 记账。
                dispatchId,
                attempt: attemptNo,
                ...(bgTaskRef === undefined ? {} : { taskId: bgTaskRef.taskId }),
              });
              recordRouteReceipt(config.routeReceipts, rejectReceipt);
              // 原文就是宿主这句本身时保留原错误对象（栈与既有语义逐字不变）：
              // message 一律不改（归因保护），只把结构化回执挂到 cause 供排查。
              if (failure.text === hostMessage) {
                if (rejectReceipt !== undefined && error !== null && typeof error === "object") {
                  const prior = (error as any).cause;
                  (error as any).cause = prior !== null && typeof prior === "object"
                    ? { ...prior, routeReceipt: rejectReceipt }
                    : { routeReceipt: rejectReceipt };
                }
                throw error;
              }
              const err: any = new Error(failure.text + formatRouteReceipt(rejectReceipt));
              err.cause = {
                // 本路径的失败语义恒为 error（aborted / timeout 已在上面原样上抛）
                stopReason: "error",
                hostError: hostMessage,
                failureSource: failure.source,
                skill: skill.name,
                retries,
                ...(failure.childSessionId === undefined ? {} : { childSessionId: failure.childSessionId }),
                ...(failure.readFailed === undefined ? {} : { readFailed: failure.readFailed }),
                ...(rejectReceipt === undefined ? {} : { routeReceipt: rejectReceipt }),
              };
              throw err;
            }
            }
            // 任务 #4：致命档已交给交接停止序列 —— 等它落定（请求 → 无响应窗口 → 固化现场 → closeHandoff → forwardAbort），
            // 并把交接期间迟到的 completed 结算隔离为非成功 outcome（交接回复不是任务成功产出）。
            if (stallInfo !== null) {
              if (handoffStop !== null) {
                try { await handoffStop; } catch { /* 交接序列失败不阻断强停 */ }
              }
              if (outcome?.stopReason === "completed" || outcome?.stopReason === undefined) {
                outcome = {
                  stopReason: "aborted",
                  output: Array.isArray(outcome?.output) ? outcome.output : [],
                  diagnostic: outcome?.stopReason === "completed"
                    ? "raced abort（交接后迟到结算，result 不作为成功正文）"
                    : "raced abort（交接后空输出，result 未结算）",
                };
              }
            }
          } finally {
            if (learner) {
              if (learner.flush()) {
                ctx.logger?.info?.("[cohub envsig] 写入环境契约缓存（确认 " + envSig.confirmCount + " 次一致签名）");
              }
              learner.detach();
            }
            if (watchdog) watchdog.detach();
            if (onExecAbort && outerSignal) outerSignal.removeEventListener("abort", onExecAbort);
            // 与 :1859 的 onExecAbort 同处清理：竞速 handler 共用同一引用，移除防监听器泄漏
            if (abortHandler && signal) signal.removeEventListener("abort", abortHandler);
            // 路由快照：**主通道是派发前安装的观察器**（routeObserver 在 startActivation 之前
            // 订阅 session/event，rc.5 即便在 resolve(result) 前就 dispose 了子会话，快照也已落袋）；
            // 兜底才是「此刻仍存活」的活会话同步读（老宿主 / 无事件总线）。
            // 零 IO：只带 provider/model/effort/maxTokens + adapterDefaults 标记，不读盘、不枚举会话。
            lastRouteCapture = captureRouteEpoch(ctx, parent, String(run?.id ?? ""), run?.routeObserver);
            // safeDispose → run.dispose() → 观察器退订清表（见 startSubagentRunOnce 的句柄包装）。
            // M1：已挂起等待裁决 → 绝不 dispose（保留 Activation 与 inbox）；释放由裁决/到期后的 hub 端口收回。
            if ((handoffState as { suspended?: boolean }).suspended !== true) await safeDispose();
          }

          if (outcome?.stopReason === "completed") {
            // P4：成功路径 —— childSessionId 用 run.id（契约上等于子会话 session.id）
            reportAttempt(String(run?.id ?? ""), "completed", "completed");
            const rawResult = contentText(outcome.output);
            // 固定交付文件（成功出口，正文定稿后、契约/预算之前）：写未裁剪全文。
            // taskId 取控制表 id（后台）或本次派发的 dispatchId（前台单发无控制表 id）。
            // 0.31.5 分片协议：子代理按提示词把长内容分片写到同目录 part-NN.md；有分片时交付文件正文
            // = 分片拼接文本（保留完整正文，不被摘要覆盖），无分片才用最终回复 rawResult。
            const deliverableTaskId = bgTaskRef?.taskId ?? dispatchId;
            const deliverableWorkspace = resolveDeliverableWorkspace(ctx, exec?.agent);
            const collectedParts = collectDeliverableParts(deliverableWorkspace, deliverableTaskId, attemptNo);
            lastDeliverable = writeDeliverable({
              workspace: deliverableWorkspace,
              taskId: deliverableTaskId,
              attempt: attemptNo,
              skill: skill.name,
              stopReason: "completed",
              truncated: false,
              status: "completed",
              content: collectedParts.exists ? collectedParts.text : rawResult,
              ...(lastPromptDigest === undefined ? {} : { promptDigest: lastPromptDigest }),
              onWarn: (message) => ctx.logger?.warn?.(message),
            });
            // 波3 校验点（delegate）：仅 lite | strict 且该角色登记了契约时进入。
            // 违约标记 contractMark 拼在 budgeted + degradeNotes **之后**（与降级提示同一位置逻辑：
            // 放进被裁剪的文本里会被 applyResultBudget 切掉，等于标记静默）。
            let contractMark = "";
            if (contractActive && outputContract.schema !== undefined) {
              const check = validateContractText(rawResult, outputContract.schema);
              if (!check.ok) {
                if (outputContract.level === "strict"
                  && contractExtraAttempts === 0
                  && rawResult.length < CONTRACT_REWRITE_MAX_CHARS
                  && outerSignal?.aborted !== true) {
                  // strict：新派发一次（不是续聊）。复用同一 for 循环 → 同一 runAttempts /
                  // startSubagentRun 通道，guard/abort/超时/看门狗/清理全部沿用既有语义。
                  contractExtraAttempts = 1;
                  contractRewriteNote = "\n\n[契约重写] 上次输出未满足以下约束："
                    + check.errors.join("；") + "。请重新输出一个完整合法的 JSON 对象（不要解释）。";
                  ctx.logger?.info?.("[cohub contract] " + skill.name + " strict：输出未满足契约，重写一次");
                  continue;
                }
                contractState.violated = true;
                contractMark = "\n\n" + formatContractViolation(check.errors);
                ctx.logger?.warn?.("[cohub contract] " + skill.name + " 输出未满足契约（"
                  + outputContract.level + "）：" + check.errors.join("；"));
              }
            }
            // P1-3：结果先经「契约保留 + 预算裁剪 + 落盘定位」再回传，
            // 避免子代理全文永久驻留父会话历史并被每轮重发。
            // 改动 3：按 skill 解析上限（现无分档特例，一律全局档 maxChars=12000；契约段仍优先保留）。
            const budgetPromise = budgetSubagentResult(ctx, exec, rawResult, {
              maxChars: resolveSkillResultMaxChars(budget, skill.name),
              scope: "delegate",
              label: skillTag,
              enabled: budget.enabled,
              // 固定交付文件路径 → 裁剪省略标记里直接给出可读路径（不参与预算/不丢头）。
              ...(lastDeliverable?.path === undefined ? {} : { deliverablePath: lastDeliverable.path }),
            });
            // 主动取消/外层中止（outerSignal 在预算落盘期间新触发 abort）时，saveText 挂起不得拖住收口：
            // 迟到预算结果不充当正文；预先挂拒绝消费防无主拒绝。
            // 注：监听 outerSignal（attempt finally 已移除 outerSignal→ac 的转发，且后台取消走 runOuterAc.abort）；
            // 进入前已 aborted 的转发链保持原样（不拦截），只响应本次等待期间新到达的中止。
            let budgeted: Awaited<typeof budgetPromise>;
            if (outerSignal) {
              budgetPromise.catch(() => { /* 迟到拒绝已由本处理器消费 */ });
              budgeted = await new Promise<Awaited<typeof budgetPromise>>((resolve, reject) => {
                const onAbort = () => {
                  outerSignal.removeEventListener("abort", onAbort);
                  const err = new Error("delegate 已取消（预算落盘期间中止）");
                  (err as { name?: string }).name = "AbortError";
                  reject(err);
                };
                outerSignal.addEventListener("abort", onAbort, { once: true });
                budgetPromise.then(
                  (v) => { outerSignal.removeEventListener("abort", onAbort); resolve(v); },
                  (e) => { outerSignal.removeEventListener("abort", onAbort); reject(e); },
                );
              });
            } else {
              budgeted = await budgetPromise;
            }
            // 降级提示必须拼在 budgeted **之后**（与 delegate_batch 统计行同一位置逻辑）：
            // 放进再被裁剪的文本里就会被 applyResultBudget 切掉，等于又回到静默降级。
            // 无降级时 formatDegradeNotes 返回空串 → 正常路径返回文本逐字不变。
            // 契约标记同理：off / 合规时 contractMark === "" → 逐字不变。
            // 尾段有界：降级提示拼在正文裁剪之后（否则会被从尾部切掉），代价是它自己没有
            // 长度上界。这里补一档独立上限（默认 4000 字符，覆盖正常最坏值 → 正常路径逐字不变）。
            // 契约标记 contractMark **不参与裁剪**：它是「是否违约」的可续跑依据。
            const notesText = formatDegradeNotes(degradeNotes);
            const clippedNotes = budget.enabled
              ? clipDiagnosticTrailer(notesText, budget.diagnosticTrailerMaxChars).text
              : notesText;
            // 路由回执（成功出口）：用 finally 里**dispose 之前**捕获的快照（同一份数据，
            // 不再回读会话）。未配路由但有实际值时也上报（父会话继承 / 目录回退都要看得见）。
            const routeReceipt = buildRouteReceipt({
              childId: String(run?.id ?? ""),
              selected: selectedRoute,
              capture: lastRouteCapture,
              // 整合接线 a：成功出口同样带本次 attempt 的派发标识（后台任务 taskId 取控制表草稿）。
              dispatchId,
              attempt: attemptNo,
              ...(bgTaskRef === undefined ? {} : { taskId: bgTaskRef.taskId }),
            });
            recordRouteReceipt(config.routeReceipts, routeReceipt);
            // 严格正文契约（lite / strict 且登记了 schema）激活时正文必须保持可解析：
            // 不追加文本尾段，回执只进结构化日志 —— 保留正文不等于漏报。
            if (contractActive) {
              if (routeReceipt !== undefined) {
                ctx.logger?.info?.("[cohub route] " + renderRouteReceiptLine(routeReceipt));
              }
              return budgeted + clippedNotes + contractMark;
            }
            // 固定交付文件行（不参与预算裁剪）：恒在正文之前 —— 正文被裁剪时它也始终可见。
            const deliverableLine = formatDeliverableReceiptLine(lastDeliverable);
            return (deliverableLine.length > 0 ? deliverableLine + "\n" : "")
              + budgeted + clippedNotes + formatRouteReceipt(routeReceipt) + contractMark;
          }
          lastReason = String(outcome?.stopReason ?? "unknown");
          // 兜底取真实错误（宿主把失败归一成 stopReason="error" 时 diagnostic 恒为 undefined）：
          // ① outcome.diagnostic 原样保留（有则行为不变）
          // ② 结算结果对象上残留的 error/message/cause 载荷，加来源前缀便于区分「宿主空壳」与真实错误文本。
          // 原 ③「本 run 内 catch 到的原始 err」已删除：两处 catch 都是「赋值后立即 throw」（spawn 期与
          // run.result 拒绝），控制流直接离开 runAttempts 闭包 → 读点恒为 undefined，属不可达死分支。
          const outcomeDiag = typeof outcome?.diagnostic === "string" && outcome.diagnostic.length > 0
            ? outcome.diagnostic
            : undefined;
          const residualDetail = describeFailureDetail(outcome);
          lastDiagnostic = outcomeDiag
            ?? (residualDetail === undefined ? undefined : "subagent error: " + residualDetail);
          const partialRawRaw = contentText(outcome?.output ?? []);
          // 任务 #4：致命档交接路径的 partial 来自交接回复 / 迟到结算，先脱敏（凭据、密钥、宿主机路径不外泄）
          // 再走既有的 slice(0,500) 与 partialBudget；非 stall 路径逐字不变。
          const partialRaw = stallInfo !== null ? sanitizeHandoffText(maskSecrets(partialRawRaw)) : partialRawRaw;
          // 失败出口要用结算对象的原始 output / diagnostic / 残留 error（见下方 ⑧）：循环外仍可读
          lastOutcome = outcome;
          lastRunId = String(run?.id ?? "");
          // 保留既有 slice(0, 500) 行为（error.message 与 retryNote 用它，绝不加长）
          lastPartial = partialRaw.slice(0, 500);
          // P1-3：被丢弃的大段 partial 也走同一个预算函数（上限更小，且**不落盘**——
          // 失败路径不额外引入失败点，也不产生无谓 I/O）；只进 cause，不进模型上下文
          lastPartialBudget = budget.enabled && partialRaw.length > budget.partialMaxChars
            ? applyResultBudget(partialRaw, {
              maxChars: budget.partialMaxChars,
              scope: "delegate:partial",
              label: skillTag,
              locatorFallback: "未落盘（失败路径不写盘）",
            }).text
            : partialRaw;
          // 截断路径需要完整 partial 才落盘：留原文，等重试定局后在 ⑧ 落盘（重试中间态不写盘，避免重复落盘）。
          lastPartialRaw = partialRaw;
          stallState.last = stallInfo;
          // P4：非成功出口 —— 停滞看门狗触发即归为 timeout，其余按 lastReason 判定 aborted/failed
          const attemptOutcome: DelegateAttemptRecord["outcome"] = stallInfo
            ? "timeout"
            : (lastReason === "aborted" ? "aborted" : "failed");
          reportAttempt(String(run?.id ?? ""), attemptOutcome, lastReason);
          // 第 2 项：交接已成功挂起是终态出口 —— 旧子会话仍挂起等待主代理裁决，绝不进入重试重派新子代理。
          if ((handoffState as { suspended?: boolean }).suspended === true) break;
          // N2：停滞触发的中止仅在 recoverable=true 时按可重试中止处理；否则直接失败
          if (stallInfo && !stall.recoverable) break;
          if (!RETRYABLE.has(lastReason) || attempt >= retry.maxRetries) break;
          // 输出上限截断的续跑最多 MAX_TOKENS_RETRY_LIMIT 次：同一 prompt 再跑大概率再次撞上限。
          if (isTruncatedStopReason(lastReason)) {
            if (maxTokensRetries >= MAX_TOKENS_RETRY_LIMIT) break;
            maxTokensRetries += 1;
          }
          retries++;
          await new Promise(r => setTimeout(r, retry.retryDelayMs));
        }

        // ⑧ 重试耗尽（或不可重试）：抛错并回传结构化 cause（通用，不依赖任何环境枚举）
        //    **人话错误 = 子会话最后可见原文**（delegate-failure.ts 统一解析）：不再套
        //    `delegate: subagent stopped with reason …; diagnostic: …; partial: …` generic 模板，
        //    也不截断/不改写。结构化 metadata（stopReason / diagnostic / partial / skill / retries /
        //    stall / degrade）全部保留在 err.cause 里供调试；失败语义仍由 throw 表达（不伪装成功）。
        //    降级提示照旧进 cause.degrade：它描述「跑了哪个代理」，不替代失败原文。
        const degradeText = formatDegradeNotes(degradeNotes).replace(/\s+/g, " ");
        const failure = await resolveFailureRawText({
          output: lastOutcome?.output,
          diagnostic: lastOutcome?.diagnostic,
          error: lastOutcome,
          childSessionId: lastRunId,
          reader: resolveSessionReader(ctx, exec?.agent),
          signal: outerSignal,
          sanitize: maskSecrets,
        });
        // 中止出口的原文修正（父轮 abort 的真实文本）：
        //   ① 无可回传原文（source=fallback）——父轮 abort 时子代理本就不产出内容，
        //      旧兜底「子会话异常结束」是错误归因（用户会去查子代理为什么崩）；
        //   ② 本实现在 run.result 竞速输给 abort 时合成的诊断「raced abort（result 未结算）」——
        //      那是内部术语，不是给用户的原因说明。
        // 两种情况都按真实 stopReason 输出中止原文；内部诊断仍保留在 cause.diagnostic 供调试。
        // 有真实原文（session / diagnostic(宿主) / error / output）时逐字上抛不变（归因保护）。
        const racedAbortDiagnostic = lastDiagnostic !== undefined && lastDiagnostic.startsWith("raced abort");
        const errTextBase = lastReason === "aborted" && (failure.source === "fallback" || racedAbortDiagnostic)
          ? failureAbortedText(failure.childSessionId)
          : failure.text;
        // 输出上限截断（max-tokens）：partial 已在 errText 原文里，补一条截断标注——
        // 否则父代理看不出这是「没写完」的部分产出（会当成普通失败）。
        const errText = isTruncatedStopReason(lastReason)
          ? errTextBase + formatTruncatedFailureFooter()
          : errTextBase;
        // 固定交付文件（失败 / max-tokens / 中止出口）：errText 已定稿（含截断标注）→ 立即写全文。
        // taskId 取控制表 id（后台）→ 最后一次派发的 dispatchId（前台单发）→ skill 兜底。
        // 0.31.5 分片协议：partial 分片保留 —— 有分片时交付文件正文 = 分片拼接文本（不丢已写出的部分）。
        const failureTaskId = bgTaskRef?.taskId ?? lastDispatch.dispatchId ?? ("delegate-" + skill.name);
        const failureAttempt = lastDispatch.attemptNo ?? 1;
        const failureWorkspace = resolveDeliverableWorkspace(ctx, exec?.agent);
        const failureParts = collectDeliverableParts(failureWorkspace, failureTaskId, failureAttempt);
        lastDeliverable = writeDeliverable({
          workspace: failureWorkspace,
          taskId: failureTaskId,
          attempt: failureAttempt,
          skill: skill.name,
          stopReason: lastReason,
          truncated: isTruncatedStopReason(lastReason),
          status: lastReason,
          content: failureParts.exists ? failureParts.text : errText,
          ...(lastPromptDigest === undefined ? {} : { promptDigest: lastPromptDigest }),
          onWarn: (message) => ctx.logger?.warn?.(message),
        });
        // 输出上限截断：partial 是唯一产出 → 允许落盘（不再整段丢弃）。只在最终失败出口落盘一次；
        // 落盘有界等待（PARTIAL_SPILL_TIMEOUT_MS），超时 / 失败回落纯裁剪，绝不挂住失败出口。
        if (budget.enabled && isTruncatedStopReason(lastReason) && lastPartialRaw.length > budget.partialMaxChars) {
          let spillTimer: ReturnType<typeof setTimeout> | undefined;
          const spillPromise = budgetResultWithSpill(ctx, lastPartialRaw, {
            maxChars: budget.partialMaxChars,
            scope: "delegate:partial",
            label: skillTag,
            toolName: "delegate",
            sessionId: resolveOwnerSessionId(exec),
          });
          // 迟到拒绝已无主：先挂消费（超时分支胜出后它才可能拒绝）
          void spillPromise.catch(() => { /* 已由竞速消费 */ });
          const spilled = await Promise.race([
            spillPromise,
            new Promise<undefined>((resolve) => {
              spillTimer = setTimeout(() => resolve(undefined), PARTIAL_SPILL_TIMEOUT_MS);
            }),
          ]);
          if (spillTimer !== undefined) clearTimeout(spillTimer);
          lastPartialBudget = spilled !== undefined && typeof spilled.text === "string"
            ? spilled.text
            : applyResultBudget(lastPartialRaw, {
              maxChars: budget.partialMaxChars,
              scope: "delegate:partial",
              label: skillTag,
              locatorFallback: "未落盘（落盘超时）",
            }).text;
        }
        // 路由回执（失败出口）：失败同样要能回看「预选 vs 实际」，用 dispose 前捕获的同一份快照
        // 按本 run 的 childId 归属。读不到就如实标 unconfirmed，绝不拿预选值冒充「实际值」。
        const failureReceipt = buildRouteReceipt({
          childId: lastRunId,
          selected: selectedRoute,
          capture: lastRouteCapture,
          // 整合接线 a：循环外只能拿到最近一次 attempt 的标识（lastDispatch）→ 失败回执按它归账；
          // 旧 attempt 迟到写入时由台账按 attempt 单调性拒收为 STALE_ATTEMPT。
          ...(lastDispatch.dispatchId === undefined ? {} : { dispatchId: lastDispatch.dispatchId }),
          ...(lastDispatch.attemptNo === undefined ? {} : { attempt: lastDispatch.attemptNo }),
          ...(bgTaskRef === undefined ? {} : { taskId: bgTaskRef.taskId }),
        });
        recordRouteReceipt(config.routeReceipts, failureReceipt);
        // 任务 #4：超时（停滞致命档 / 宿主 stopReason=timeout）终态：detail 带最后阶段与最后工具结果摘要，
        // 并明示「部分产出，非最终结论」；终态摘要 ≤1800 字节（显式传 TERMINAL_HANDOFF_SUMMARY_BYTES），
        // 借宿主 job result 通道回传（后台 done 把它放进返回对象的 result 字段）。
        const timeoutStall = stallState.last;
        const isTimeoutTerminal = timeoutStall !== null || lastReason === "timeout";
        const handoffTerminal = handoffState.terminal;
        // 缺陷修复：无交接 record（普通超时 / 无 hub / 未建起交接）时，从已有的安全摘录来源取「最后工具结果摘要」：
        // 有 record → 交接现场摘要；否则从子会话事件（sessionQuery.readSession，与失败原文回传同一读取通道）
        // 按名称/状态/退出码安全摘录（口径同交接现场：只认 tool/call ↔ tool/result 的 id 关联、只取 type==='text' 块、
        // 不输出参数/输出正文/文件内容/凭据）；读不到就明写「无」，绝不留恒定占位。
        let timeoutToolDigest: string | undefined;
        if (isTimeoutTerminal) {
          const digestRecord = handoffTerminal?.record;
          if (digestRecord !== undefined) {
            timeoutToolDigest = formatSceneToolDigest(digestRecord);
          } else if (lastRunId.length > 0 && outerSignal?.aborted !== true) {
            const digestReader = resolveSessionReader(ctx, exec?.agent);
            if (digestReader !== undefined) {
              let digestTimer: ReturnType<typeof setTimeout> | undefined;
              try {
                const digestRead = await Promise.race([
                  digestReader.readSession(lastRunId, outerSignal),
                  new Promise<undefined>((resolve) => {
                    digestTimer = setTimeout(() => resolve(undefined), DIGEST_READ_TIMEOUT_MS);
                  }),
                ]);
                timeoutToolDigest = formatSessionToolDigest(digestRead);
              } catch {
                timeoutToolDigest = undefined;
              } finally {
                if (digestTimer !== undefined) clearTimeout(digestTimer);
              }
            }
          }
        }
        const timeoutDetail = isTimeoutTerminal
          ? buildDelegateTimeoutDetail({
            base: errText,
            attempts: retries + 1,
            stopReason: lastReason,
            stall: timeoutStall,
            ...(handoffTerminal === undefined ? {} : { handoff: handoffTerminal }),
            ...(timeoutToolDigest === undefined ? {} : { toolDigest: timeoutToolDigest }),
            skill: skill.name,
          })
          : undefined;
        const terminalSummary = isTimeoutTerminal
          ? buildDelegateTerminalSummary({
            skill: skill.name,
            stopReason: lastReason,
            attempts: retries + 1,
            stall: timeoutStall,
            partial: lastPartial,
            ...(handoffTerminal === undefined ? {} : { handoff: handoffTerminal }),
            ...(timeoutToolDigest === undefined ? {} : { toolDigest: timeoutToolDigest }),
          })
          : undefined;
        // 固定交付文件行：与路由回执同位置追加在失败原文之后（不参与预算裁剪）。
        const failureDeliverableLine = formatDeliverableReceiptLine(lastDeliverable);
        const err: any = new Error(errText
          + (failureDeliverableLine.length > 0 ? "\n\n" + failureDeliverableLine : "")
          + formatRouteReceipt(failureReceipt));
        err.cause = {
          stopReason: lastReason,
          ...(lastDeliverable === undefined ? {} : { deliverable: lastDeliverable }),
          ...(lastDiagnostic === undefined ? {} : { diagnostic: lastDiagnostic }),
          partial: lastPartial,
          ...(lastPartialBudget === lastPartial ? {} : { partialBudget: lastPartialBudget }),
          // 规范化后的 skill（兜底时即 co-fixer），不让 undefined 流进结构化诊断
          skill: skill.name,
          retries,
          ...(stallState.last ? { stall: stallState.last } : {}),
          // 任务 #4（可选字段）：超时终态 detail / 终态摘要 / 交接终态（无交接时为 undefined，不新增字段）
          ...(timeoutDetail === undefined ? {} : { timeoutDetail }),
          ...(terminalSummary === undefined ? {} : { terminalSummary }),
          ...(handoffTerminal === undefined ? {} : { handoff: compactHandoffTerminal(handoffTerminal) }),
          ...(degradeText.length > 0 ? { degrade: degradeText } : {}),
          // 原文回传来源与子会话 id（调试用；不替代人话错误，也不改变失败状态）
          failureSource: failure.source,
          ...(failure.childSessionId === undefined ? {} : { childSessionId: failure.childSessionId }),
          ...(failure.readFailed === undefined ? {} : { readFailed: failure.readFailed }),
          // 结构化回执（与文本尾段同一份数据；无路由时为 undefined，不新增字段）
          ...(failureReceipt === undefined ? {} : { routeReceipt: failureReceipt }),
        };
        throw err;
      };

      // ⑦b 后台模式（background delegate）：把这次运行注册为 DSH 后台 job 并立即返回 jobId。
      //      0.17.0 起固定三档语义（无配置开关）：
      //        args.background === true 或 缺省 → 默认后台提交，立即返回 jobId
      //        args.background === false → 前台内联同步等待结果
      //      兜底（仅「未提交」才回退，防重复派发）：jobs 服务缺失 / start() 拒绝（无 job controller
      //      服务该 owner、超出每 owner 并发上限 10、owner 不是存活 Agent 实例…）且 run() 从未执行
      //      → 丢弃控制表草稿 + warn + 回退前台内联；若运行体已启动却拿不到 jobId → abort 本地运行体、
      //      丢弃草稿并明确报错，绝不回退前台重复派发。
      // 降级原因（诊断可见性）：后台不可用时的简短说明，供显式请求后台的调用方在返回文本里看到。
      // 当前 DSH 进程不落盘 logger 输出，只打 warn 等于静默降级 → 必须回传到工具返回文本。
      let bgFallbackReason: string | undefined;

      // 只取 error.message 第一行并压平空白：既去掉堆栈噪音，也不把内部路径/长上下文外泄；截断到 200 字符。
      const describeBgFallback = (error: unknown): string => {
        const message = (error as any)?.message;
        const raw = typeof message === "string" && message.length > 0 ? message : String(error);
        const firstLine = (raw.split(/\r?\n/)[0] ?? "").replace(/\s+/g, " ").trim();
        const text = firstLine.length > 0 ? firstLine : "unknown";
        return text.length > 200 ? text.slice(0, 200) : text;
      };

      // 统一后台判定（与 delegate_batch 同一 helper）：缺省或 true → 后台；显式 false → 前台内联。
      const bgDecision = decideBackgroundMode({
        explicit: args.background,
      });
      if (bgDecision.background) {
        // 优先从 owner（exec.agent）的 ctx 取：servesOwner 按 agent scope 判定 controller，
        // 只用插件 ctx（host 层）会取到不服务该 scope 的实例并抛错降级。
        // 注意：resolveJobOwner 返回的是**实例**，只用于解析 jobs 服务（要用 owner.ctx 判 scope），
        // 不再作为 start() 的 owner 传参 —— 传参见下方 jobOwnerId（0.2.x 要字符串）。
        const jobOwner = resolveJobOwner(parent, ctx);
        if (jobOwner !== parent) {
          ctx.logger?.info?.("[cohub background] job owner 已归一为 spawn 用的 Agent 实例（exec.agent 非实例本身）");
        }
        const jobs = resolveJobsService(ctx, jobOwner);
        // 0.2.x 契约（resolveOwner，asar lib/index.js:537）：spec.owner 是 **session id 字符串**，
        // 服务端自己 `agents.get(session)` 解析回实例。传实例 → get("[object Object]") === undefined
        // → 抛 `session "[object Object]" has no live agent`。官方调用方 dsh-tool-workflow 也传 parent.id。
        // 拿不到 id 就不启动 job：传 undefined 会变成 unowned job（永不被 owner 释放回收），比降级前台更糟。
        const jobOwnerId = resolveJobOwnerId(parent);
        if (jobOwnerId === undefined) {
          bgFallbackReason = "无法解析调用方 session id（background job owner 契约要求字符串）";
          ctx.logger?.warn?.("[cohub background-fallback] " + bgFallbackReason + "，回退前台");
        } else if (jobs !== undefined && typeof jobs.start === "function") {
          // 主动取消（job_kill / delegate_control cancel）→ cancelAc 触发「先交接再停」协程，
          // 协程收口后才 abort runOuterAc（子代理 signal）；run.dispose() 由 runAttempts 的 finally
          // 保证执行。父轮 abort / jobs.start 失败清理等 teardown 则立即 abort，不走交接。
          const cancelAc = new AbortController();
          // "none" 未触发；"user" 主动取消（job_kill / delegate_control cancel）；"teardown" 父轮中止/启动失败清理。
          let cancelMode: "none" | "user" | "teardown" = "none";
          // run() 内挂接的「立即强停」钩子：供 run() 外的 teardown 触发点（父轮 abort / jobs.start 失败等）
          // 以及 user 交接在途时收到的 teardown 立即中止 runOuterAc，不必等交接协程收尾。
          let teardownNowHook: (() => void) | undefined;
          // A：父轮中止 → 立即杀掉后台子代理（强硬语义）。正常轮次结束只切 idle、不 abort
          // exec.signal，所以不会误杀正常收尾的后台任务。
          // 实际实现**不区分** reason.kind：只要 exec.signal 触发 abort 就硬杀 —— 用户停止
          // （"user"）、会话释放（"disposed"）、hook/parent 触发的中止一律同等对待
          // （会话没了，后台任务留着无意义）。上面日志里的 reason.kind 仅用于观测，不参与判定。
          const parentSig: AbortSignal | undefined = exec?.signal;
          const onParentAbort = (): void => {
            cancelMode = "teardown";
            try { cancelAc.abort(); } catch { /* 已中止 */ }
            try { teardownNowHook?.(); } catch { /* 立即强停兜底忽略 */ }
          };
          const detachParentAbort = (): void => {
            try { parentSig?.removeEventListener("abort", onParentAbort); } catch { /* ignore */ }
            teardownNowHook = undefined;
          };
          if (parentSig) {
            if (parentSig.aborted) {
              ctx.logger?.info?.("[cohub background] 父轮已中止，后台 delegate 直接按取消处理（reason="
                + String((parentSig as any).reason?.kind ?? "unknown") + "）");
              onParentAbort();
            } else {
              parentSig.addEventListener("abort", onParentAbort, { once: true });
            }
          }
          let jobId: string | undefined;
          /** jobs.start 的 run() 是否已被执行：已执行即视为已提交，绝不回退前台（防重复派发）。 */
          let runBodyStarted = false;
          // 批2：提交前生成 taskId 并登记控制表；取消 = jobs.kill(jobId) + abort 本任务 cancelAc。
          const bgTask = backgroundTasks.prepareTask({
            origin: "delegate",
            ownerSessionId: jobOwnerId,
            parentSessionId: jobOwnerId,
            skill: skill.name,
            title: "delegate:" + skill.name,
            requestCancel: (info) => {
              // S1：把 jobs.kill 的返回值/异常原样交给控制表（BackgroundTasksService.cancel）解释：
              // void/"killed" → 已发取消请求；"already-finished"/{status:"already-finished"} → 按实际终态结算；
              // 抛错/{ok:false}/异步 reject → 控制表记录 cancelFailed 并保留 interrupting（任务可能仍在运行）。
              // 原生 jobs.kill(id, caller?) 带 owner 围栏：caller 必须是任务 owner（= actor），否则 JOB_FOREIGN_SESSION。
              // 只有「已请求取消」才 abort 本地运行体；kill 明确失败/已结束时不 abort，保证返回结果与最终终态一致。
              // owner 释放（releaseSession）等 teardown 原因先标记 teardown，使同步 jobs.kill → producer.cancel
              // 也看到 teardown 而不误走 10s 交接；仍只在确认「已请求取消」后才强停本地运行体。
              if (isTeardownCancelReason(info?.reason)) cancelMode = "teardown";
              if (typeof jobs.kill !== "function") {
                if (cancelMode === "none") cancelMode = "user";
                try { cancelAc.abort(); } catch { /* 已中止 */ }
                if (cancelMode === "teardown" || parentSig?.aborted === true) {
                  try { teardownNowHook?.(); } catch { /* 忽略 */ }
                }
                return undefined;
              }
              let killed: unknown;
              try {
                killed = jobs.kill(info.jobId, info.actorSessionId);
              } catch (error) {
                ctx.logger?.warn?.("[cohub background] jobs.kill 失败（任务仍在运行，不 abort 本地运行体）：" + describeBgFallback(error));
                return {
                  ok: false,
                  message: describeBgFallback(error),
                  ...(typeof (error as any)?.code === "string" ? { code: (error as any).code } : {}),
                };
              }
              if (isCancelRequested(killed)) {
                if (cancelMode === "none") cancelMode = "user";
                try { cancelAc.abort(); } catch { /* 已中止 */ }
                if (cancelMode === "teardown" || parentSig?.aborted === true) {
                  try { teardownNowHook?.(); } catch { /* 忽略 */ }
                }
              }
              return killed;
            },
          });
          bgTaskRef = bgTask;
          try {
            const startJob = (ownerValue: any) => jobs.start({
              kind: "delegate",
              label: skill.name + ": " + String(args.prompt ?? "").slice(0, 60),
              // owner 必须是 **session id 字符串**：0.2.x 的 resolveOwner（asar lib/index.js:413/537）
              // 把 spec.owner 直接当键 `agents.get(session)` 查注册表，再用解析出的实例做
              // servesOwner（:553）与 ensureOwnerCleanup（:802）。传实例会变成 [object Object] 键。
              owner: ownerValue,
              // outputLimitBytes 只在**渲染期**截断（保尾丢头）；结果已由 budgetSubagentResult
              // 裁到 budget.maxChars，这里给足余量以保证头部契约段不被吃掉。
              outputLimitBytes: Math.max(65_536, budget.maxChars * 4),
              run: () => {
                runBodyStarted = true;
                // runOuterAc 是真正传给 runAttempts 的运行中止信号：主动取消时等交接 closeHandoff 完成后才 abort，
                // teardown（父轮 abort / jobs.start 异常）时立即 abort。cancelAc 只作「取消请求已到达」的通知信号。
                const runOuterAc = new AbortController();
                let cancelSettlesAsKilled = false;
                let cancelHandoffStarted = false;
                let cancelHandoffPromise: Promise<void> | undefined;
                const bgBodyState = { settled: false, completed: false };
                const onCancelRequest = (): void => {
                  if (cancelHandoffStarted) return;
                  cancelHandoffStarted = true;
                  if (cancelMode === "teardown" || parentSig?.aborted === true) {
                    cancelSettlesAsKilled = true;
                    bgCancelHandoffActiveRef.active = true;
                    try { runOuterAc.abort(); } catch { /* 已中止 */ }
                    return;
                  }
                  cancelHandoffPromise = (async () => {
                    // 只给「取消信号到达同一拍已 resolve、但 .then 标记尚未落位」的微任务栅栏（不经过真实时钟）：
                    // 确保取消到达这一刻已完成的按 completed 结算，而取消到达后才完成的不会被放跑成 completed。
                    for (let i = 0; i < 12 && !bgBodyState.settled; i += 1) {
                      await Promise.resolve();
                    }
                    // 正常完成先赢以 runAttempts 整体已返回为准（仅子代理单次 result 完成但预算落盘/重写未完时仍属未完成）。
                    // 只在「取消信号到达这一刻」快照判定；一旦进入取消交接，之后子代理再 completed 也不抢回终态。
                    const normalWonAtCancel = bgBodyState.completed;
                    if (normalWonAtCancel) {
                      // 若该任务恰好已有 open 交接（如并行超时交接），主动关掉，不留下等裁决的记录。
                      try {
                        const hub0 = resolveBackgroundHandoffHub(ctx, parent);
                        const open = typeof (hub0 as any)?.findOpenByTask === "function"
                          ? (hub0 as any).findOpenByTask(bgTask.taskId) : undefined;
                        if (open !== undefined && open.phase === "reporting" && open.handoffId !== undefined) {
                          await hub0!.closeHandoff(String(open.handoffId), { force: true, reason: "正常完成先赢，取消交接" });
                        }
                      } catch { /* 清理 open 交接失败不影响已完成结算 */ }
                      return;
                    }
                    cancelSettlesAsKilled = true;
                    bgCancelHandoffActiveRef.active = true;
                    const hub = resolveBackgroundHandoffHub(ctx, parent);
                    const childId = lastBgChildSessionId;
                    if (hub === undefined || childId.length === 0) {
                      // 无 hub / 无 childId：保持原有立即停止行为。
                      try { runOuterAc.abort(); } catch { /* 已中止 */ }
                      return;
                    }
                    try {
                      await runCancelHandoffSequence({
                        hub,
                        childSessionId: childId,
                        taskId: bgTask.taskId,
                        ...(jobId === undefined ? {} : { jobId }),
                        attempt: lastBgAttemptNo,
                        ...(lastBgDispatchId === undefined ? {} : { dispatchId: lastBgDispatchId }),
                        ownerSessionId: resolveOwnerSessionId(exec) ?? jobOwnerId,
                        skill: skill.name,
                        title: "delegate:" + skill.name,
                        stopNow: () => cancelMode === "teardown" || parentSig?.aborted === true,
                      });
                    } catch { /* 交接异常兜底继续强停 */ }
                    // 交接摘要已由 closeHandoff → handoff/closed 推出；现在才真正强停子代理运行体。
                    try { runOuterAc.abort(); } catch { /* 已中止 */ }
                  })();
                  void cancelHandoffPromise.catch(() => { /* 协程内部已全兜底 */ });
                };
                const forceStopForTeardown = (): void => {
                  cancelMode = "teardown";
                  cancelSettlesAsKilled = true;
                  bgCancelHandoffActiveRef.active = true;
                  try { cancelAc.abort(); } catch { /* 已中止 */ }
                  try { runOuterAc.abort(); } catch { /* 已中止 */ }
                };
                teardownNowHook = forceStopForTeardown;
                if (cancelMode === "teardown" || parentSig?.aborted === true) {
                  forceStopForTeardown();
                }
                if (cancelAc.signal.aborted) onCancelRequest();
                else cancelAc.signal.addEventListener("abort", onCancelRequest, { once: true });
                const detachCancelRequest = (): void => {
                  try { cancelAc.signal.removeEventListener("abort", onCancelRequest); } catch { /* ignore */ }
                };
                const waitCancelHandoff = async (): Promise<void> => {
                  // teardown 已立即强停运行体：绝不再等仍在后台收尾的交接协程（closePort 慢也不拖住结算）；
                  // 交接协程自身继续后台收口，所有异常已在协程内部兜底。
                  if (cancelMode === "teardown" || parentSig?.aborted === true) return;
                  if (cancelHandoffPromise !== undefined) {
                    try { await cancelHandoffPromise; } catch { /* 已兜底 */ }
                  }
                };
                const done = (async () => {
                  try {
                    // 结果先过 cohub 的 result-budget（含 spill locator）再写 job 终态结果，
                    // 否则 outputLimitBytes 渲染期截断会把 locator 一起截掉。
                    // 字段名必须是 **result**：jobs-local 的 settle() 只读 outcome.result
                    // （lib/index.js: `job.result = outcome.result`），tool-jobs 的 job_output
                    // 再从 read().result 渲染正文。写 output → job.result === undefined →
                    // job_output 恒为 "(no new output)"（job 能完成但结果取不到）。
                    const text = await runAttempts(runOuterAc.signal);
                    bgBodyState.settled = true;
                    bgBodyState.completed = true;
                    await waitCancelHandoff();
                    if (cancelSettlesAsKilled || runOuterAc.signal.aborted) {
                      return { status: "killed", detail: "delegate 已取消（job_kill / owner 释放）" };
                    }
                    return { status: "completed", result: text };
                  } catch (error) {
                    // job 被 kill → 生产方按 killed 结算（jobs-local settle 为 first-wins，
                    // 终端状态由生产方给出，不由注册表改写）。
                    bgBodyState.settled = true;
                    await waitCancelHandoff();
                    if (cancelSettlesAsKilled || runOuterAc.signal.aborted || (!cancelHandoffStarted && cancelAc.signal.aborted)) {
                      return { status: "killed", detail: "delegate 已取消（job_kill / owner 释放）" };
                    }
                    // 失败没有正文结果：原因放 detail（job_output/job_list 的 statusLine 会渲染它）。
                    // detail 必须是**子会话最后可见原文**（Error.message 由 ⑧ 的 helper 产出）；
                    // 不能写 String(error) —— 那会带上 "Error: " 前缀，不再是原文。
                    const detailText = error instanceof Error
                      ? (error.message.length > 0 ? error.message : String(error))
                      : String(error);
                    // 任务 #4：超时统一记 timeout（state/outcome/stopReason 同语义，对齐 delegate_batch）；
                    // detail 带最后阶段与最后工具结果摘要并明示「部分产出，非最终结论」；
                    // 终态摘要（≤1.8KB UTF-8）放 result —— 宿主 jobs 对任何 status 都记 result。
                    const cause = (error as any)?.cause;
                    const timedOut = cause !== null && typeof cause === "object"
                      && (cause.stopReason === "timeout" || cause.stall !== undefined);
                    if (timedOut) {
                      const attempts = (typeof cause.retries === "number" && Number.isFinite(cause.retries) ? cause.retries : 0) + 1;
                      const detail = typeof cause.timeoutDetail === "string" && cause.timeoutDetail.length > 0
                        ? cause.timeoutDetail
                        : detailText + "\n【说明】部分产出，非最终结论（超时）。";
                      let result = typeof cause.terminalSummary === "string" && cause.terminalSummary.length > 0
                        ? cause.terminalSummary
                        : buildDelegateTerminalSummary({
                          skill: skill.name,
                          stopReason: String(cause.stopReason ?? "timeout"),
                          attempts,
                          stall: cause.stall ?? null,
                          partial: typeof cause.partial === "string" ? cause.partial : "",
                        });
                      if (utf8ByteLength(result) > TERMINAL_HANDOFF_SUMMARY_BYTES) {
                        result = clipUtf8Bytes(result, TERMINAL_HANDOFF_SUMMARY_BYTES, "…（已截断）");
                      }
                      return { status: "timeout", detail, result };
                    }
                    return { status: "failed", detail: detailText };
                  } finally {
                    // job 结束/失败/被 kill 都走到这里：移除父轮 abort 与取消请求监听器，防监听器泄漏
                    detachCancelRequest();
                    detachParentAbort();
                  }
                })();
                // 批2：终态结算（first-wins）。经控制表取消时已先结算 cancelled，这里对 killed 的结算会被忽略。
                const settledDone = done.then(async (settled: any) => {
                  try {
                    // 固定交付文件兜底：上面各出口都没写成功（取消 / 超时 / 启动失败 / 其它终态）时补写，
                    // 用最终可交付文本（job result / detail）；无正文写占位。保证路径确定 + exists 明确。
                    if (lastDeliverable?.exists !== true) {
                      const status = typeof settled?.status === "string" ? settled.status : "unknown";
                      const finalText = typeof settled?.result === "string" && settled.result.length > 0
                        ? settled.result
                        : (typeof settled?.detail === "string" ? settled.detail : "");
                      // 0.31.5：分片优先（已写出的分片是完整正文）；keepIfExists 保证已有交付文件
                      // 不被裁剪后的 result/detail 覆盖（取消 / 超时 / 启动失败等终态兜底）。
                      const fallbackWorkspace = resolveDeliverableWorkspace(ctx, exec?.agent);
                      const fallbackParts = collectDeliverableParts(fallbackWorkspace, bgTask.taskId, lastBgAttemptNo);
                      lastDeliverable = writeDeliverable({
                        workspace: fallbackWorkspace,
                        taskId: bgTask.taskId,
                        attempt: lastBgAttemptNo,
                        skill: skill.name,
                        stopReason: status,
                        truncated: status === MAX_TOKENS_STOP_REASON,
                        status,
                        content: fallbackParts.exists
                          ? fallbackParts.text
                          : (finalText.length > 0 ? finalText : "（无正文）\nreason: " + status),
                        keepIfExists: true,
                        onWarn: (message) => ctx.logger?.warn?.(message),
                      });
                    }
                    const deliverableField = lastDeliverable === undefined ? {} : { deliverable: lastDeliverable };
                    if (settled?.status === "completed") {
                      await backgroundTasks.settleTask(bgTask.taskId, {
                        state: "completed", outcome: "completed", stopReason: "completed", ...deliverableField,
                      });
                    } else if (settled?.status === "killed") {
                      const parentAborted = parentSig?.aborted === true;
                      await backgroundTasks.settleTask(bgTask.taskId, parentAborted
                        ? { state: "aborted", outcome: "aborted", stopReason: "aborted", reason: "parent-aborted", ...deliverableField }
                        : { state: "cancelled", stopReason: "killed", reason: "job-killed", ...deliverableField });
                    } else if (settled?.status === "timeout") {
                      // 任务 #4：超时统一记 timeout（与 delegate_batch 同一语义）；result 由宿主 jobs 记下（不在这里改）。
                      const detail = typeof settled?.detail === "string" && settled.detail.length > 0
                        ? settled.detail
                        : "delegate 超时（部分产出，非最终结论）";
                      await backgroundTasks.settleTask(bgTask.taskId, {
                        state: "timeout", outcome: "timeout", stopReason: "timeout", reason: detail, ...deliverableField,
                      });
                    } else {
                      const detail = typeof settled?.detail === "string" ? settled.detail : "子代理未完成";
                      await backgroundTasks.settleTask(bgTask.taskId, {
                        state: "failed", outcome: "failed", stopReason: "failed", reason: detail, ...deliverableField,
                      });
                    }
                  } catch (error) {
                    ctx.logger?.warn?.("[cohub background] 控制表终态结算失败（已忽略）：" + describeBgFallback(error));
                  }
                  return settled;
                });
                return {
                  cancel: (reason?: unknown) => {
                    if (isTeardownCancelReason(reason) || parentSig?.aborted === true) {
                      // 宿主 owner dispose（'owner disposed'）/ jobs service dispose / 父轮已中止 → teardown，立即停不等交接。
                      forceStopForTeardown();
                      return;
                    }
                    if (cancelMode === "none") cancelMode = "user";
                    try { cancelAc.abort(); } catch { /* 已中止 */ }
                    if (cancelMode === "teardown") forceStopForTeardown();
                  },
                  done: settledDone,
                };
              },
            });
            let started: unknown;
            try {
              started = startJob(jobOwnerId);
            } catch (error) {
              // 0.1.x 兼容：只认实例、传字符串会被拒 → 用实例再试一次。
              // 批2：run() 已执行过就绝不重试（否则同一任务启动两次 → 重复派发 + 孤儿）。
              const compatRejection = /is not the registered agent instance/i.test(String((error as any)?.message ?? error));
              if (!compatRejection || runBodyStarted) throw error;
              started = startJob(jobOwner);
            }
            if (typeof started === "string" && started.length > 0) jobId = started;
          } catch (error) {
            bgFallbackReason = describeBgFallback(error);
            // 批2：只有确认尚未提交（run 从未启动）才允许回退前台；运行体已启动却拿不到 jobId 时
            // 绝不重跑前台（会重复派发子代理）：abort 本地运行体 + 丢弃草稿 + 明确报错。
            if (runBodyStarted) {
              cancelMode = "teardown";
              try { cancelAc.abort(); } catch { /* 已中止 */ }
              detachParentAbort();
              backgroundTasks.discardTask(bgTask.taskId, "start-failed-after-run");
              bgTaskRef = undefined;
              throw new Error("[cohub background] 后台 job 启动失败且运行体已启动，已中止，不再回退前台重复派发：" + bgFallbackReason);
            }
            backgroundTasks.discardTask(bgTask.taskId, "start-failed");
            bgTaskRef = undefined;
            ctx.logger?.warn?.("[cohub background-fallback] background delegate 不可用，回退前台：" + bgFallbackReason);
          }
          if (jobId !== undefined) {
            ctx.logger?.info?.("[cohub background] delegate 已注册为后台 job：" + jobId + "（skill=" + skill.name + "）");
            // 批2：绑定 jobId → 控制表（task-created 等真实 dispatchId 绑定回调后发布；列表/取消已可用）。
            try {
              await backgroundTasks.bindJob(bgTask.taskId, jobId);
            } catch (error) {
              ctx.logger?.warn?.("[cohub background] 控制表绑定 jobId 失败（已忽略）：" + describeBgFallback(error));
            }
            // 路由回执（后台刚提交）：此刻 job 还没派发，子会话不存在 → 实际 epoch 无证据。
            // phase 固定为 selected 并标注「待 job 运行时解析」，不拿预选值冒充实际值。
            const pendingReceipt = buildRouteReceipt({
              selected: selectedRoute,
              pendingJobId: jobId,
              // 整合接线 a：pending 回执按 控制表 taskId + 首个 attempt（1）入账（selected 阶段）。
              // job 运行时同一 attempt 的实际回执（dispatchId + childId）只会严格升级 selected →
              // unconfirmed/confirmed；重试进入 attempt≥2 后旧 attempt 的迟到回执由台账拒收为 STALE_ATTEMPT。
              taskId: bgTask.taskId,
              attempt: 1,
            });
            recordRouteReceipt(config.routeReceipts, pendingReceipt);
            return formatBackgroundSubmittedNotice(skill.name, jobId) + formatRouteReceipt(pendingReceipt);
          }
          // 走到这里 = 没有 jobId（start 抛错 / 未返回 id）→ 回退前台，后台运行体不存在：
          // 父轮 abort 监听器必须在此摘除，否则会挂在父 signal 上直到会话释放（泄漏）。
          cancelMode = "teardown";
          try { cancelAc.abort(); } catch { /* 已中止 */ }
          detachParentAbort();
          backgroundTasks.discardTask(bgTask.taskId, "missing-job-id");
          bgTaskRef = undefined;
          // start() 未抛错但没给出 jobId：同样是降级，别让它静默
          if (bgFallbackReason === undefined) {
            bgFallbackReason = "jobs.start 未返回 jobId";
            ctx.logger?.warn?.("[cohub background-fallback] " + bgFallbackReason + "，回退前台");
          }
          if (runBodyStarted) {
            throw new Error("[cohub background] jobs.start 未返回 jobId 且运行体已启动，已中止，不再回退前台重复派发");
          }
        } else {
          bgFallbackReason = "jobs 服务不可用（本组合未加载 dsh-jobs / dsh-tool-jobs）";
          ctx.logger?.warn?.("[cohub background-fallback] " + bgFallbackReason + "，回退前台");
        }
      }

      // 前台同步路径：与加入后台模式之前完全一致
      const foregroundText = await runAttempts(exec.signal);
      // 波3：违约标记。delegate 的 output schema 是 string（render 走 String(value)），
      // 因此结构化标记只能经**可选**回调外发（与 delegate_batch 的 onBatchEvents 同一风格）：
      // 宿主不提供该能力/回调抛错都静默跳过；合规或 off 时完全不调用（返回结构无新增字段）。
      if (contractState.violated) {
        try {
          (exec as any)?.onDelegateResult?.({ skill: skill.name, contractViolated: true });
        } catch { /* 观测失败不影响结果回传 */ }
      }
      // 委派已拿到结果，提醒主代理更新当前可用的任务面板。
      // 上面 jobId 分支不加：那里任务只是排队/启动未完成，提醒语义不成立。
      // 批4 入口瘦身：cohub 提醒默认停用（todoReminder=false → 不调 deferContext），由原生提醒接管；
      // nativeTakeover.todoReminder=true 时恢复旧行为。
      if (todoReminder) maybeDeferTodoNudge(exec);
      // 后台（默认或显式 true）不可用而降级 → 把原因附在**前台结果之后**回传（不能提前 return：
      // 前台结果本身才是有用产出）。默认即后台，所以缺省调用降级时同样追加，让调用方知道这次是内联结果。
      if (bgFallbackReason !== undefined) {
        return foregroundText + "\n\n[后台不可用，已回退前台同步执行：" + bgFallbackReason + "]";
      }
      return foregroundText;
    },
  });
}
