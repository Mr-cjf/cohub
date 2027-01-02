// dsh-port/src/index.ts
// CoHub DSH 插件行：中文指令注入 + 13 技能（12 专职代理 + orchestrator）+（M4）多模型共识工具
// + 内置 agent preset（co-orchestrator）自动安装到用户 preset root。
//
// 插件行导出约定（cordis 组合行）：
//   name    —— 插件名（重复检测 / 注入元数据）
//   inject  —— 依赖的服务 seam（systemPrompt / skills / tools）
//   Config  —— schemastery 运行时配置 schema（cordis.patch.yml 的 config 据此校验）
//   apply   —— 挂载时执行：注册系统提示词 section、runtime skills、内置 agent preset
import z from "@deepseek-ai/schemastery";
import type { Volatile } from "@deepseek-ai/cosmokit";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { installShippedPresets } from "./preset-install";
import { registerCohubPresets, unregisterCohubPresets } from "./preset-runtime";
import { syncTeamPresets, unregisterTeamPresets } from "./team-presets.ts";
import { CHINESE_LANGUAGE_INSTRUCTION } from "./chinese";
import { COHUB_SKILLS } from "./skills";
import { renderLeadSection } from "./roles.ts";
import { CUSTOM_ROLE_POLL_MS, createCustomSkillRegistry } from "./custom-skills.ts";
import { createCouncilTool } from "./council";
import { createDelegateBatchTool } from "./delegate_batch.ts";
// 内核生命周期服务（T2）：版本化公开服务 cohubLifecycle —— 只发布委派生命周期事件与只读配置快照。
// 内核不再内联办公室：办公室等可选功能由外部插件经 ctx.inject(["cohubLifecycle"], …) 订阅。
import { COHUB_LIFECYCLE_SERVICE, createLifecycleService } from "./lifecycle.ts";
// 批2：后台任务控制表（独立于办公室/观察者）：统一 delegate_batch 的后台任务登记与控制面。
import { COHUB_BACKGROUND_TASKS_SERVICE, createBackgroundTaskRegistry, type BackgroundTasksService } from "./background-tasks.ts";
import { COHUB_BACKGROUND_NOTICES_SERVICE, createBackgroundNoticeRelay } from "./background-notice.ts";
// 任务 #1「交接框架与私有投递」：私有交接通知去重器 + 交接协调器（包内私有阶段，不改冻结 v1 状态机）。
import {
  BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS,
  BACKGROUND_HANDOFF_NOTICE_RETENTION_MS,
  COHUB_BACKGROUND_HANDOFF_NOTICES_SERVICE,
  createBackgroundHandoffNotifier,
  DEFAULT_BACKGROUND_HANDOFF_NOTICE_BYTES,
} from "./background-notice.ts";
import {
  COHUB_BACKGROUND_HANDOFF_SERVICE,
  createCohubBackgroundHandoffHub,
  deliverBackgroundHandoffNotice,
  handoffEventToNoticeInput,
  type BackgroundHandoffHub,
} from "./background-handoff.ts";
// 整合接线 a：路由回执台账（cohubRouteReceipts）——按 taskId+attempt / dispatchId 对回执做准入与新旧判定。
import { COHUB_ROUTE_RECEIPTS_SERVICE, RouteReceiptLedger } from "./route-receipt.ts";
// delegate_control 工具面（后台任务发现 / 查询 / 控制）：0.17.0 起默认常驻可用，无配置开关。
import { installDelegateControlTool } from "./delegate-control.ts";
import { CONTINUATION_EVENT_TYPES, createContinuationTracker } from "./background-continuation.ts";
import { createContinuationService } from "./continuation-service.ts";
import { prepareContinuationToolPolicy } from "./delegate.ts";
import type { PreparedContinuationToolPolicy } from "./continuation-tool-policy.ts";
import { createReviewCollector } from "./review-collector.ts";
import { registerReviewCommand } from "./review-command.ts";
import { registerModelConfigPanel } from "./dsh-go-model-config.ts";
import { registerTodoGate } from "./todo-gate.ts";
// 批4 入口瘦身：cohub 自有入口（待办提醒 / 压缩确认 / job_output 自定义视图）的恢复开关真值源；
// 三个键默认全 false = 由 DSH 原生能力接管，显式置 true 才恢复 cohub 旧入口（见 native-takeover.ts）。
import { resolveNativeTakeover } from "./native-takeover.ts";
// 中间文件（spill/partial）自动清理：TTL + 总量上限，只扫 dsh-spill-* 临时目录（见 src/spill-gc.ts）
import { activeSpillRoots, startSpillGc } from "./spill-gc.ts";
// 主代理工具面兜底：把「纯调度」从 persona 软约束升级为 scope 级 restrict（见 lead-guard.ts）
import { installLeadToolGuard } from "./lead-guard.ts";
import { createTeamTasksBridge, installAgentTeamsAutoEnable } from "./team-tasks.ts";
import { installCompactConfirmation } from "./compact-confirmation.ts";
import { COUNCIL_TIMEOUT_MS, DEFAULT_HANDOFF_REUSE_TTL_MS, WALL_CLOCK_BUDGET_MS } from "./shared/constants.ts";
import {
  DEFAULT_BATCH_TASK_CHARS,
  DEFAULT_BATCH_TOTAL_CHARS,
  DEFAULT_CONTEXT_WARN_TOKENS,
  DEFAULT_DIAGNOSTIC_TRAILER_CHARS,
  DEFAULT_DELEGATE_RESULT_CHARS,
  DEFAULT_PARTIAL_BUDGET_CHARS,
  resolveResultBudget,
} from "./result-budget.ts";

import { DEFAULT_ERROR_CATEGORIES } from "./env-signatures";
// Graphify 集成（第二包）：只接线，不建图策略。默认 enabled=false，关闭时两个工具仅 when 隐藏。
import { installGraphifyTools } from "./graphify-tools.ts";
import {
  resetGraphifyGuidanceEnabledSource,
  setGraphifyGuidanceEnabledSource,
} from "./graphify-guidance.ts";

/**
 * 安全地标记为 volatile（配置热更新）。
 * `Schema.prototype.volatile` 自 schemastery 3.18.4 起提供；
 * 若被安装到更旧的版本（如某些宿主环境或裸装场景），降级为普通字段，
 * 而不是在模块顶层求值时抛 TypeError 导致整个插件导入失败。
 *
 * 类型层面：`Config` 的 volatile 字段在类型上必须如实带 `.get()`。但不能把返回类型
 * 直接写成 `Volatile<T>`——schemastery 的 `z.object` 用 `TypeT<X> = ReturnType<From<X>>`
 * 推断字段类型，而 `From<X>` 只认 schema 节点；`Volatile<T>` 不是 schema 节点，会退化为
 * `never`（表现为 `parsed.skills.get()` 报 "Property 'get' does not exist on type 'never'"）。
 * 因此这里推导 `.volatile()` 自身的产物类型：它仍是 schema 节点，但解析输出是 `Volatile<T>`，
 * 同时用 `Volatile` 做静态保证（产物必须是 cosmokit 引用），避免退化成普通 schema。
 */
type VolatileSchema<S> = S extends { volatile: (...args: any[]) => infer R }
  ? R extends (...args: any[]) => infer O
    ? O extends Volatile<unknown> ? R : never
    : never
  : never;

function volatileSchema<T extends object>(schema: T): VolatileSchema<T> {
  const fn = (schema as { volatile?: () => VolatileSchema<T> }).volatile;
  return (typeof fn === "function" ? fn.call(schema) : schema) as VolatileSchema<T>;
}

/** 单个 councillor 配置（M4 council 工具使用） */
const Councillor = z.object({
  name: z.string(),
  provider: z.string(),
  model: z.string(),
  // 推理强度（DSH 的 ReasoningEffortId）：可选，留空 = 不覆盖。合法值由该
  // provider+model 的模型目录决定；不写死 union，避免拒掉 adapter 自有档位。
  reasoningEffort: z.string().description(
    "推理强度：合法值由该 provider+model 的模型目录决定（models[].reasoning.efforts[].id，常见 low/medium/high，可含 minimal/xhigh 等 adapter 自有档），非跨 provider 固定枚举；留空 = 不覆盖，按模型默认/宿主解析",
  ),
  // 字段可选：schemastery 3.18 的 default(value) 签名要求 T 或 Partial<S>，
  // 不接受 undefined；object 内字段本就允许缺省（缺省时输出对象不含该键，
  // 消费端按 undefined 处理），故去掉 default(undefined)，运行时语义不变。
  prompt: z.string(),
});

/** 单个 skill 的路由配置（delegate_batch 使用） */
const SkillRoute = z.object({
  name: z.string(),
  provider: z.string(),
  model: z.string(),
  maxTokens: z.number(),
  // 推理强度（DSH 的 ReasoningEffortId）：可选，缺省/空串 = 不覆盖。
  //
  // 为什么是 string 而不是 union：合法档位由「该 provider + model 的模型目录」决定
  // （LlmModelReasoningInfo.efforts[].id，如 low / medium / high），是 adapter 拥有的
  // 不透明字符串（dsh-llm brand.ts：ReasoningEffortId 无校验，"no validation is performed"），
  // 不是跨 provider 的固定枚举——写死 union 会把别的 provider 的档位拒之门外。
  //
  // 配了当前模型不支持的档位，DSH 会在发出请求前硬失败（llm resolveCallWithInfo 抛
  // UNSUPPORTED_REASONING_EFFORT），因此 delegate.ts 的 buildAgentOptions 会在
  // 「已确定 provider+model」时先用 resolveModelInfo 预校验，不支持则丢弃并告警（fail-soft）。
  //
  // 不加 .required()：schemastery 中未 required 即可选（缺省时解析结果不含该键）；
  // 不加 .default()：避免官方设置页把默认值强制写回每一条路由。
  reasoningEffort: z
    .string()
    .description(
      "推理强度：合法值由该 provider+model 的模型目录决定（models[].reasoning.efforts[].id，常见 low/medium/high，可含 minimal/xhigh 等 adapter 自有档），非跨 provider 固定枚举；留空 = 按模型默认档/继承父会话",
    ),
  // 输出契约启用等级（波2b）：定义在 src/output-contract.ts（12 角色的 JSON Schema 子集）。
  //
  // 缺省 off —— 不注入契约段、不校验、不重写，因此默认配置下运行时行为与旧版**完全一致**。
  //   lite   = 注入契约段 + 校验 + 标记违约（不改写子代理输出）
  //   strict = 注入 + 校验 + 违约重写一次
  // 本波只做配置管道（字段 + 透传），注入/校验/重写在波3 接入 delegate。
  //
  // 用 z.union 而不是 z.enum：schemastery 的枚举即 union（同 council 的工具模式字段）。
  // 不加 .default()：未配置的路由不写回该键，避免官方设置页把默认值强制写回每条路由
  // （与 reasoningEffort 的处理一致）。
  outputContract: z
    .union(["off", "lite", "strict"])
    .description("输出契约等级（off=不注入不校验 / lite=注入+校验+标记违约 / strict=注入+校验+重写一次；留空=off）"),
});

/**
 * 用户自定义团队角色的单条配置（Config.customRoles 的数组元素）。
 *
 * 定位：内置角色（co-orchestrator + 各专职代理，见 src/skills.ts）之外的**用户自带角色**，
 * 让用户在 profile patch 里声明「某个名字 + 该角色干什么 + 用哪些工具」，
 * 由后续批次的注册逻辑映射为一个可被 delegate_batch({ tasks: [{ skill }] }) 引用的 runtime skill。
 *
 * **工具与模型解耦**：`tools`（自由绑定工具插件 id）优先于 `tier`（快捷组合）；
 * 角色专属模型由 `Config.skills` 的路由（按角色名匹配）单独配置，不放在这里。
 *
 * 校验全部落在 schema 层（官方设置页 / cordis.patch.yml 校验共用同一份），便于 GUI 生成表单：
 *   - name / description / prompt 三个字段 `.required()`：缺字段报
 *     `$.customRoles[0].name missing required value`；
 *   - name 用 pattern 约束 kebab-case（首尾无分隔符、只含 a-z0-9 与单个连字符），
 *     与内置角色命名（co-explorer / co-rule-user）一致；空串也被该 pattern 拒绝；
 *   - description / prompt 用 `.min(1)`：空串报 `expected string length >= 1 but got 0`；
 *   - tools 用 `z.array(z.string().min(1)).default([])`：元素空串报
 *     `$.customRoles[0].tools[0] expected string length >= 1 but got 0`；缺省为 []
 *     （= 回退按 tier 取默认组合，tier 也空则视为窄权限组合）。**不做 id 形状校验**：
 *     工具插件 id 的存在性与可用性依赖运行时插件表，由注册/派发逻辑 fail-soft 处理；
 *   - tier 可选（不 `.required()`）：非法值仍报
 *     `expected "ro" | "ro-net" | "rw" | "rw-shell" | "cordis" but got "nope"`。
 *   - kind 可选（**不** `.required()`）：角色类型 lead / member。缺该字段时按 member 处理，
 *     保证老配置（本字段引入前写入的 customRoles）能原样加载；非法值仍报
 *     `expected "lead" | "member" but got "nope"`。
 *
 * **不在这里做重名检查**（是否与内置角色或彼此的 name 重复）——那需要运行时上下文
 * （内置角色表 / 已注册技能目录），由后续批次的注册逻辑负责。
 */
const CustomRole = z.object({
  /** 角色名：kebab-case，未来作为 delegate_batch 子任务 skill 的取值 */
  name: z
    .string()
    .pattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .required()
    .description("角色名（kebab-case，如 my-reviewer）；不得与内置角色重名（重名检查在注册时进行）"),
  /** 一句话职责：进技能目录给主代理选人，也作为 GUI 列表的副标题 */
  description: z.string().min(1).required().description("角色职责（必填，非空）：一句话说明什么时候该派给它"),
  /** 该角色的任务指令，未来映射为子代理 brief（prompt 前缀） */
  prompt: z.string().min(1).required().description("该角色的任务指令（必填，非空）：未来映射为子代理 brief"),
  /** 角色绑定的工具插件 id：优先于 tier；为空时回退按 tier 取默认组合 */
  tools: z
    .array(z.string().min(1))
    .default([])
    .description(
      "角色绑定的工具插件 id（如 tool-fs / tool-web / tool-pwsh）；为空 = 回退按 tier 取默认组合（tier 也空则视为窄权限组合：可写文件、无 shell、无联网）；id 存在性由运行时校验",
    ),
  /** 工具档位（快捷组合/展示用）：可选；tools 非空时以 tools 为准 */
  tier: z
    .union(["ro", "ro-net", "rw", "rw-shell", "cordis"])
    .description(
      "工具档位（可选，快捷组合/展示用）：ro=窄权限（可写文件、无 shell、无联网）/ ro-net=窄权限+联网（可写文件、无 shell）/ rw=读写 / rw-shell=读写+shell / cordis=Cordis 插件改写；tools 非空时以 tools 为准，tools 与 tier 都空 = 窄权限组合（可写文件、无 shell）",
    ),
  /**
   * 角色类型（队长 / 队员）：决定该角色能否被团队指定成队长（主代理）。
   *
   * **可选**（不 `.required()`）：老配置没有该字段时必须能原样加载，缺省语义 = member
   * （兜底在 roles.ts 的 resolveRoleKind）；不 `.default("member")`：避免官方设置页把默认值
   * 强制写回每一条 customRoles（与 SkillRoute.reasoningEffort 的处理一致）。
   */
  kind: z
    .union(["lead", "member"])
    .description(
      "角色类型（可选，缺省 member）：lead=队长（可被团队指定为主代理）；member=队员；老配置不写该字段按 member 处理",
    ),
});

/**
 * 内置角色的字段级覆盖（Config.roleOverrides 的数组元素）。
 *
 * 与 {@link CustomRole} 的分工：CustomRole 是「新增角色」（也允许同名覆盖），本 schema 只改
 * **内置 18 个角色**（co-orchestrator + 17 个专职代理）的四个字段——没写（或写空）的字段一律
 * 沿用内置，所以「只想换一句话术」不必把整个角色重抄一遍。
 *
 * 校验刻意宽松（与 CustomRole 的「必填 + min(1)」相反）：prompt / description / tier / tools 全部
 * 可选且允许空串，因为「空 = 沿用内置」正是本字段的核心语义；真值判定在运行时（roles.ts 的
 * applyRoleOverride / resolveTier）。只有 name 用 `.min(1)`：空名无意义且让日志无从定位。
 *
 * 优先级（同名时）：customRoles > roleOverrides > 内置默认。
 * name 不在内置角色表 → 运行时忽略并打印 `[cohub/role-override] skip unknown name=<x>`，不报错。
 */
const RoleOverride = z.object({
  /** 要覆盖的内置角色名（精确匹配；未知名字在运行时忽略） */
  name: z.string().min(1).required().description("要覆盖的内置角色名"),
  /** 覆盖 brief / 正文：留空沿用内置 */
  prompt: z.string().description("覆盖 brief/正文；留空沿用内置"),
  /** 覆盖职责描述：留空沿用内置 */
  description: z.string().description("覆盖职责描述；留空沿用内置"),
  /** 覆盖档位：留空沿用内置；tools 非空时以 tools 为准（与 customRoles 同规则） */
  tier: z
    .union(["ro", "ro-net", "rw", "rw-shell", "cordis"])
    .description("覆盖档位；留空沿用内置"),
  /** 覆盖工具集：留空沿用档位推导 */
  tools: z.array(z.string()).description("覆盖工具集；留空沿用档位推导"),
});

/**
 * 团队配置（Config.teams 的数组元素）：把角色池（内置角色 + customRoles）按用途编组，
 * 并映射为 DSH 的一个 **Agent 预设**——团队切换改为在 DSH 的 Agent 预设里选择
 * （Config.activeTeam 已废弃，仅作旧配置兼容）。
 *
 * 校验只落在 schema 能表达的范围内（与 CustomRole 同一风格）：
 *   - id 用 pattern 约束 kebab-case（首尾无分隔符、只含 a-z0-9 与单个连字符）；
 *   - name 用 `.min(1)`：空串报 `expected string length >= 1 but got 0`；
 *   - members 用 `z.array(z.string().min(1)).min(1)`：空数组报
 *     `expected array length >= 1 but got 0`，元素为空串同样被拒；
 *   - presetId 可选（不 `.required()`），省略时按 `cohub-team-<id>` 推导。
 *
 * **不在这里做**「成员必须是真实存在的角色（内置 16 或 customRoles 的 name）」与
 * 「id 之间不得重复」——两者都需要运行时上下文（内置角色表 / customRoles 快照），
 * 由后续批次的运行时校验负责。
 */
const Team = z.object({
  /** 团队 id：kebab-case；同时作为预设 id（presetId）的 slug 来源 */
  id: z
    .string()
    .pattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .required()
    .description(
      "团队 id（kebab-case，如 writing）；同时作为预设 id 的 slug 来源（见 presetId）；不得与其他团队重复（唯一性检查在运行时）",
    ),
  /** 显示名：进技能目录 / 设置页给人看 */
  name: z.string().min(1).required().description("团队显示名（必填，非空）"),
  /** 一句话说明这组角色适合什么任务；可省略 */
  description: z.string().description("团队说明（可省略）：一句话描述这组角色适合什么任务"),
  /** 成员角色名：内置角色或 customRoles 的 name，至少 1 个 */
  members: z
    .array(z.string().min(1))
    .min(1)
    .description("成员角色名（内置角色或 customRoles 的 name；至少 1 个；存在性检查在运行时）"),
  /** 队长角色名：可省略；空 = 默认 co-orchestrator。只有 string 这一层校验（非空由运行时判） */
  lead: z.string().description("队长的角色名；必须在本团队成员内；空 = 默认 co-orchestrator"),
  /** 该团队注册成的 Agent 预设 id：省略时按 cohub-team-<id> 推导 */
  presetId: z
    .string()
    .description("该团队注册成的 Agent 预设 id（省略 = 按 cohub-team-<id> 推导）；在 DSH 的 Agent 预设里选择团队"),
});

/** delegate 执行器环境契约注入配置（P1-1）：默认开、可关闭、文本可覆盖 */
const EnvContractConfig = z.object({
  /** 是否在 delegate spawn prompt 前注入执行器环境契约；默认开 */
  enabled: z.boolean().default(true),
  /** 部署覆盖文本；缺省 = 通用探测式默认文本（DEFAULT_ENV_CONTRACT，不写死环境断言） */
  text: z.string(),
}).default({});

/** N2 停滞检测器配置（P3-1）：默认关闭（保守），跨环境三态（探测/配置/降级） */
const StallDetector = z.object({
  /** 默认关闭（保守）：enabled=false 时看门狗完全不介入，走现有单次/重试逻辑 */
  enabled: z.boolean().default(false),
  /** S1 连续同类错误阈值（同一归一化错误签名连续出现且期间无成功工具结果） */
  consecutiveErrors: z.number().default(3),
  /** S2 无结果空转毫秒（距上次工具结果超过它且仍在产出推理块） */
  idleMs: z.number().default(600_000),
  /** S3 纯推理无动作阈值（连续推理块数，期间 0 次工具调用） */
  reasoningWithoutAction: z.number().default(50),
  /** S4 重复调用循环阈值（同工具名 + 归一化参数重复且结果均为错误/未变） */
  loopCount: z.number().default(3),
  /** 宽限窗口：距最近一次成功工具结果超过它才允许触发（最近成功过不触发） */
  graceMs: z.number().default(30_000),
  /** 触发后是否按可重试中止处理（进入 retryableReasons 判定与 maxRetries 预算） */
  recoverable: z.boolean().default(true),
  /**
   * 降级为「只告警不中止」的信号档位：只认 S2（无结果空转）/ S3（纯推理无动作），
   * 大小写与空白不敏感、其余值忽略。S1（连续同类错误）与 S4（重复调用循环）恒直接中止。
   * 默认 `["S2","S3"]`；**空数组 = 全部保留杀戮权**（退回本配置项引入前的旧行为）。
   * 告警经 `logger.warn` 以 `[cohub stall advisory] {signals, diagnostics}` 输出，不中止子代理。
   */
  advisorySignals: z.array(z.string()).default(["S2", "S3"]),
  /**
   * 告警升级上限（毫秒）：告警档持续满足条件超过它 → 升级为中止（`escalated=true`）。
   * 单体 delegate 的 `wallClockBudgetMs` 只在 delegate_batch 生效（delegate 内仅打日志），
   * 没有这层上限时「不杀」会让单个子代理无限静默挂着。
   * **省略 = `idleMs × 2`**；`0` = 告警后下一次检查即升级。
   */
  advisoryMaxMs: z.number().description("告警升级上限毫秒；省略 = idleMs × 2；0 = 告警后立即升级"),
}).default({});

/** delegate 中止/失败自动重试配置（P1-2）：默认不重试（maxRetries=0），保持现状 */
const DelegateRetry = z.object({
  /** 中止/可重试失败后的自动重试上限；0 = 不重试（保持现状） */
  maxRetries: z.number().default(0),
  /** 重试间隔（毫秒） */
  retryDelayMs: z.number().default(1000),
  /** 可自动重试的 stopReason 集合；默认 "aborted" + "max-tokens"（输出上限截断的 partial 可续跑）；
   *  其余未知 reason 一律不重试（保守，跨版本安全）。maxRetries 仍默认 0（不重试）。 */
  retryableReasons: z.array(z.string()).default(["aborted", "max-tokens"]),
  /** N2 停滞检测（P3-1）：默认关闭；启用后从运行期事件在线估计「停滞」并提前中止（复用本重试机制） */
  stall: StallDetector,
}).default({});

/** 已固化的执行器环境契约事实（manual 模式或自动学习缓存；moduleLoading=unknown 表示未固化，回退探针式） */
const EnvContractFacts = z.object({
  /** "await-import" | "require" | "static-import" | "unknown" */
  moduleLoading: z.string().default("unknown"),
  /** 顶层 await 是否可用（探测观测值；manual 模式部署可覆盖） */
  topLevelAwait: z.boolean().default(true),
  /** 单次执行墙钟上限毫秒（探测观测值；manual 模式部署可覆盖） */
  wallClockLimitMs: z.number().default(600_000),
  /** 后台任务跟踪（job）是否可用（探测观测值；manual 模式部署可覆盖） */
  hasJobTracking: z.boolean().default(false),
});

/** P3-2（N1）环境契约持久化配置：默认 auto（无缓存时行为不变，回退探针式）；读写失败静默降级 */
const EnvSignatures = z.object({
  /** auto（缺省，无缓存时行为不变）/ off（完全关闭读写）/ manual（只读手动契约事实） */
  use: z.union(["auto", "off", "manual"]).default("auto"),
  /** 缓存 TTL（毫秒），缺省 7 天（到期重探，防环境静默升级） */
  ttlMs: z.number().default(604_800_000),
  /** 同一签名确认次数后才写入，缺省 2（观察一致才写入，防瞬态误判） */
  confirmCount: z.number().default(2),
  /** manual 模式部署直接给的契约事实（可选；moduleLoading=unknown 视为未提供） */
  contract: EnvContractFacts,
  /** 环境契约类错误分类子串（仅观测分类用，缺省 DEFAULT_ERROR_CATEGORIES） */
  errorCategories: z.array(z.string()).default(DEFAULT_ERROR_CATEGORIES),
}).default({});

/** P3-3（N3）调度参数配置：批大小 / 墙钟预算。
 * 单批并行数量不设上限，每批规模由依赖拓扑与写冲突决定；墙钟预算缺省 600s（本环境观测值，部署可调）。
 * useJobTracking 与 adaptiveBatch 已于 2026-09-03 移除（声明但代码不读的死参数）。 */
const ScheduleConfig = z.object({
  /** 单批并行数量不设上限，每批规模由依赖拓扑与写冲突决定（运行时不再按任务数量拒绝） */
  maxParallelBatch: z.number().default(Number.POSITIVE_INFINITY),
  /** 单次执行单元墙钟预算（毫秒）；缺省取自共享常量 WALL_CLOCK_BUDGET_MS（本环境观测值，部署可调） */
  wallClockBudgetMs: z.number().default(WALL_CLOCK_BUDGET_MS),
  /** stop 裁决确认停止后可复用窗口（park）的 TTL（毫秒）；缺省取自共享常量 DEFAULT_HANDOFF_REUSE_TTL_MS（10 分钟），0 = 不保留（立即释放旧现场） */
  handoffReuseTtlMs: z.number().default(DEFAULT_HANDOFF_REUSE_TTL_MS),
}).default({});

/** P1-3（子代理结果预算）：契约保留 + 预算裁剪 + 落盘定位。
 *  全部字段内建默认值 → 用户不改也能生效；enabled=false 完全回到「全文回传」的旧行为。
 *  字符上限按 3 字符/token 折算：12000 字符 ≈ 4000 tokens（父会话每轮都要重发，故仍设上限；
 *  但阈值过低会让父代理拿到 locator 却因禁读无权读取、只能重复委派，实测得不偿失）。 */
const ResultBudgetConfig = z.object({
  /** 是否启用结果预算裁剪；默认 true */
  enabled: z.boolean().default(true),
  /** delegate 单次子代理结果上限（字符） */
  maxChars: z.number().default(DEFAULT_DELEGATE_RESULT_CHARS),
  /** 失败路径 partial 的预算上限（字符）；只进 err.cause，不进模型上下文 */
  partialMaxChars: z.number().default(DEFAULT_PARTIAL_BUDGET_CHARS),
  /** delegate_batch 单个任务结果上限（字符） */
  batchTaskMaxChars: z.number().default(DEFAULT_BATCH_TASK_CHARS),
  /** delegate_batch 拼装后总串上限（字符） */
  batchTotalMaxChars: z.number().default(DEFAULT_BATCH_TOTAL_CHARS),
  /** 回包尾部诊断/运行摘要段上限（字符）；默认 4000，覆盖正常最坏值 */
  diagnosticTrailerMaxChars: z.number().default(DEFAULT_DIAGNOSTIC_TRAILER_CHARS),
  /** 预算守卫告警阈值（消息体量 tokens）；超过只 warn，绝不阻断 agent loop */
  warnMessageTokens: z.number().default(DEFAULT_CONTEXT_WARN_TOKENS),
}).default({});

/** 中间文件（spill/partial）自动清理配置（fileRetention）：默认开启。
 *  只扫 OS 临时目录下名称严格匹配宿主 mkdtemp 形状的 `dsh-spill-XXXXXX` 目录（宿主 spillStore
 *  的落盘位置，见 src/spill-gc.ts）与其 `session-<12hex>` 子目录，外加 spillStore 暴露的根目录；
 *  工作区交付物（如 .plan-mode/）一律不碰。
 *  非 volatile：改动后需重载插件行才生效（清理调度在挂载时建立一次）。 */
const FileRetentionConfig = z.object({
  /** 总开关；默认 true。设 false = 完全不清理（不建定时器、不碰文件系统） */
  enabled: z.boolean().default(true),
  /** 保留天数（0–365）：lastUsed 早于 now - N*86400_000 的文件删除；0 = 不按 TTL 删除（只按总量上限淘汰） */
  retentionDays: z.number().min(0).max(365).default(7),
  /** spill 目录总量上限（字节，≥0）：TTL 删除后若剩余总量超出，按 mtime 最旧逐个删到 ≤ 上限；0 = 不设上限 */
  maxTotalBytes: z.number().min(0).default(512 * 1024 * 1024),
  /** 清理间隔（小时，1–168；上限 168 = 7 天）：启动时先跑一次，之后每 N 小时一次（timer.unref） */
  intervalHours: z.number().min(1).max(168).default(6),
}).default({});

// 0.17.0：后台委派为固定默认（delegate / delegate_batch 省略 background 即后台提交并立即返回 jobId；
// 显式 background:false 仍前台内联等待结果）。原 delegateBackground（enabled/defaultFor）配置键已移除、不再读取。

/** P1-1 子代理工具表裁剪（按角色 deny 裁剪子代理继承的工具表）。
 *  默认开启：把只读代理用不到的 write/pwsh、写类代理不该有的再委派工具从子代理
 *  工具表里裁掉（每请求省下数千 schema tokens）。裁剪被服务端拒绝时自动回退全量
 *  工具，只留一行 warn——绝不因此阻断委派。 */
const ToolFilterConfig = z.object({
  enabled: z.boolean().default(true),
}).default({});

/** 子代理独立精简 preset（按 skill 映射 cohub-subagent-readonly / cohub-subagent-write）。
 *  默认开启：子代理不再继承父 preset co-orchestrator（省下每子代理 ≈2.4k tokens 的
 *  错位人设），工具表也不再带 delegate_batch / subagent / workflow 等委派类工具。
 *  preset 缺失或挂载失败时自动降级为「继承父 preset」，绝不阻断委派。 */
const DelegateSubagentPresetConfig = z.object({
  /** 总开关；默认 true。设为 false = 回到子代理完整继承父 preset 的旧行为 */
  enabled: z.boolean().default(true),
}).default({});

/** Graphify 图查询工具集成（第二包）：**默认关闭**，关闭时不 spawn、不建图、不 watch、不装依赖。
 *  启用后只给「已知子代理 preset」两个工具（见 src/graphify-tools.ts 的权限矩阵）：
 *    · cohub-subagent-readonly / readonly-net（ro / ro-net）→ 仅 cohub_graph_query；
 *    · cohub-subagent-write / write-shell / cohub-cordis（rw / rw-shell / cordis）→ query + refresh；
 *    · 主代理、lead、未知 preset → 一律不暴露（主代理纯调度，不加载图查询）。
 *  权限判定走 `agentPresets.composedPreset(agent.ctx)` → roles.ts TIER_TO_PRESET 反查，
 *  不用 role.kind（kind 只表示「能否当团队队长」，与写权限无关）。 */
const GraphifyConfig = z.object({
  /** 总开关；缺省 false（默认关闭 = 现有行为逐字不变） */
  enabled: z.boolean().default(false),
  /** CLI 名或绝对路径；缺省 graphify（npm 包 graphifyy 装出的可执行文件）。
   *  仅在 Graphify 装在非 PATH 目录时才需要配；本插件不会自行下载或安装依赖。 */
  cli: z.string().description("graphify 可执行文件（名或绝对路径）；留空 = 默认 graphify"),
}).default({});

export const name = "cohub";
export const inject = ["systemPrompt", "skills", "tools", "sessionProjections", "llm", "subagents"];

/** 批4 入口瘦身：cohub 自有入口的恢复开关（默认全部 false = 原生能力接管；只有严格布尔 true 才恢复）。
 *  - todoReminder：恢复 cohub 的待办提醒（todo-gate 收尾闸门 + todo-nudge 委派后提醒），默认停用避免与原生提醒双提醒；
 *  - compactConfirm：恢复 cohub 的上下文整理入口（确认按钮 / 压力建议 / 交接草稿），默认使用原生 /compact；
 *  - jobOutputView：恢复 cohub 的 job_output 自定义结果视图，默认停用不遮蔽原生 jobs 展示与完成通知。
 *  字段虽为 volatile，但读取时机不同（不要照抄「设置页可改、每次现读」的一概而论）：
 *  - todoReminder：服务端在每次 turn-stopping / 派发返回时现读 volatile 值；宿主推送新配置后下一次事件即生效，无需重载；
 *  - compactConfirm：服务端命令始终注册，每次 read/act 调用时现读 volatile 开关（关闭即拒绝），
 *    客户端入口仍订阅 configForms 快照，就绪且键值为严格 true 时自动挂载；若只改 profile 文件需重载插件行并刷新页面；
 *  - jobOutputView：纯客户端开关，客户端订阅 configForms 快照，在就绪 / 开关变化时自动挂载或卸载入口。
 *  三个键都不在 cohub 设置页或官方表单中渲染；需在 profile 的 cordis.patch.yml（或等价的 volatile 配置源）显式配置，
 *  模板与用户说明见 cordis.patch.yml 的 nativeTakeover 段与 README「后台控制面与原生接管开关」。 */
const NativeTakeoverSettingsSchema = z.object({
  todoReminder: z.boolean().default(false),
  compactConfirm: z.boolean().default(false),
  jobOutputView: z.boolean().default(false),
}).default({});

export const Config = z.object({
  /** 多模型共识 councillors：设置页「CoHub 代理 → 多模型共识」编辑，热生效。
   *  council_session 工具始终注册，每次 execute 读取这里的最新快照；空配置时由工具给出配置指引。
   *  volatile：与 skills 等字段一致，DSH Loader 投影并提交到同一引用，无需重挂载。 */
  councillors: volatileSchema(z.array(Councillor).default([])),
  /** 单 councillor 超时（毫秒） */
  councilTimeoutMs: z.number().default(COUNCIL_TIMEOUT_MS),
  /** 子代理 provider（spawn 为内置进程内后端） */
  councilProvider: z.string().default("spawn"),
  /** skill 路由表（delegate_batch）：按 skill 名覆盖 provider/model/maxTokens/reasoningEffort，缺省继承父模型。
   *  角色专属模型即由此配置（按角色名给一条路由，如 { name: my-auditor, provider, model }），
   *  与 customRoles(工具绑定) 解耦；不配 provider/model 时只覆盖推理强度，provider/model 仍继承父会话。
   *  volatile：DSH 0.2 起由 Loader 按活动 profile entry id 投影为设置页可编辑字段，
   *  变更经 loader/volatile-update 提交到同一引用，无需重挂载（apply 内以 config.skills.get() 实时读取）。 */
  skills: volatileSchema(z.array(SkillRoute).default([])),
  /** 用户自定义团队角色（内置角色之外的扩展）：每项 name/description/prompt 必填、
   *  name 必须 kebab-case；tools 自由绑定工具插件 id（默认 []，优先于 tier）、
   *  tier 可选（快捷组合/展示用，取自 5 个档位枚举；tools 与 tier 都空 = 窄权限组合：可写文件、无 shell、无联网）、
   *  kind 可选（lead=队长 / member=队员，缺省 member；只有 lead 能被团队指定为主代理）。
   *  角色专属模型不在这里配，而在 skills 路由里按角色名覆盖 provider/model/maxTokens/reasoningEffort。
   *  默认 []（= 只用内置角色）。
   *  volatile：见 skills 字段注释（0.2 Loader 投影/提交语义）——用户可改、热生效。 */
  customRoles: volatileSchema(z.array(CustomRole).default([])),
  /** 内置角色（co-orchestrator + 17 个专职代理）的字段级覆盖：按 name 精确匹配，
   *  prompt / description / tier / tools 各自独立生效，留空即沿用内置；未知 name 忽略并留痕。
   *  优先级：customRoles > roleOverrides > 内置默认。默认 [] = 全部沿用内置（行为与旧版逐字一致）。
   *  volatile：见 skills 字段注释（0.2 Loader 投影/提交语义）——用户可改、热生效。 */
  roleOverrides: volatileSchema(z.array(RoleOverride).default([])),
  /** delegate 执行器环境契约注入（P1-1）：默认开，文本可覆盖 */
  delegateEnvContract: EnvContractConfig,
  /** delegate 中止/失败自动重试（P1-2）：默认不重试。
   *  volatile：见 skills 字段注释（0.2 Loader 投影/提交语义）。 */
  delegateRetry: volatileSchema(DelegateRetry),
  /** delegate 执行器环境契约持久化（P3-2/N1）：默认 auto（无缓存时行为不变） */
  envSignatures: EnvSignatures,
  /** 调度参数（P3-3/N3）：批大小 / 墙钟预算 / job 跟踪 / 批间自适应；settings 可覆盖。
   *  volatile：见 skills 字段注释（0.2 Loader 投影/提交语义）。 */
  schedule: volatileSchema(ScheduleConfig),
  /** 子代理结果预算（P1-3）：单次/批单任务/批总量上限与总开关；默认值即生效。
   *  volatile：见 skills 字段注释（0.2 Loader 投影/提交语义）。 */
  resultBudget: volatileSchema(ResultBudgetConfig),
  /** 中间文件（spill/partial）自动清理：默认开启（TTL 7 天 + 总量 512MB 上限 + 每 6 小时；
   *  启动时立即一次）。只扫 dsh-spill-* 临时目录，交付物（.plan-mode/ 等）不受影响；
   *  enabled=false 完全关闭。非 volatile：改后重载插件行生效。 */
  fileRetention: FileRetentionConfig,
  /** 0.17.0：delegate_control 与后台委派均为固定能力，不再有 delegateBackground / delegateControl 配置键。
   *  delegate / delegate_batch 缺省后台提交并立即返回 jobId；显式 background:false 前台内联。
   *  delegate_control 默认注册并对非子代理会话（主代理 / 纯调度队长）可见可用；子代理不可见。 */
  /** 子代理工具表裁剪（P1-1）：按角色 deny 裁剪，默认开启，失败自动回退全量工具 */
  toolFilter: ToolFilterConfig,
  /** 子代理独立精简 preset：按 skill 映射 readonly / write preset，默认开启。
   *  volatile：见 skills 字段注释（0.2 Loader 投影/提交语义）。 */
  delegateSubagentPreset: volatileSchema(DelegateSubagentPresetConfig),
  /** Graphify 图查询集成：默认关闭；启用后按子代理 preset 分权（见 GraphifyConfig 注释）。
   *  volatile：设置页可改、热生效（when 每次 step 重读，故不需要重挂载）。 */
  graphify: volatileSchema(GraphifyConfig),
  /** 是否把内置 agent preset 安装/升级到用户 preset root（~/.dsh/.agent-presets/）。
   *  默认 true。设为 false 后本插件不再动该目录（已安装的 preset 不会自动删除，
   *  需要时手动清理 ~/.dsh/.agent-presets/ 下对应目录）。 */
  installPresets: z.boolean().default(true),
  /** 团队（角色池编组）：与 customRoles 配合，把内置角色 + 自定义角色按用途分组，
   *  每个团队映射为一个 DSH Agent 预设（presetId，省略时按 cohub-team-<id> 推导），
   *  团队切换改为在 DSH 的 Agent 预设里选择（activeTeam 已废弃）。每项 id/name/members 必填，
   *  id 必须 kebab-case，members 至少 1 个，presetId 可选。默认 []（= 未编组，行为与旧版一致）。
   *  成员是否存在、id 是否重复均由后续批次的运行时逻辑接入；注册为预设、工具表派生
   *  （customRoles.tools 优先、tier 兜底）在后续批次接入。
   *  volatile：见 skills 字段注释（0.2 Loader 投影/提交语义）——用户可改、热生效。 */
  teams: volatileSchema(z.array(Team).default([])),
  /** 已废弃：团队切换改为在 DSH 的 Agent 预设里选择（见 teams.presetId）；
   *  该字段仅作旧配置兼容，不再参与派发判定。
   *  volatile：见 skills 字段注释（0.2 Loader 投影/提交语义）。
   *  「该 id 必须存在于 teams」的检查在运行时（schema 只能表达 string）。 */
  /** 批4 入口瘦身恢复开关：默认全 false（原生接管）；显式置 true 恢复 cohub 旧入口。 */
  nativeTakeover: volatileSchema(NativeTakeoverSettingsSchema),
});

/** 团队的解析后类型（供外部 / 测试引用） */
export type Team = ReturnType<typeof Team>;
export { ScheduleConfig, ResultBudgetConfig, FileRetentionConfig, CustomRole, RoleOverride, Team, CohubSettingsSchema, NativeTakeoverSettingsSchema };
/** 兼容/测试导出：preset 安装台账与递归复制（实现位于 preset-install.ts） */
export { copyTree, installShippedPresets, hashTree, removeInstallRecord } from "./preset-install";
// 测试与维护入口：preset 声明生成 / 幂等写入 profile patch / 活动 profile 解析
export { applyPresetPatchDeclarations, buildPresetPatchDeclarations, resolveProfilePatchPath } from "./preset-install";
// 测试与维护入口：档位 preset 的运行时注册（正解）/ 卸载 / 定义读取 / YAML 子集解析
export {
  COHUB_PRESETS_DIR,
  assertCustomSkillDirs,
  evaluatePlatformExpr,
  evaluateUrlDirExpr,
  loadCohubPresetDefs,
  materializeJsTags,
  parseMiniYaml,
  registerCohubPresets,
  TEAM_OWNED_PRESET_IDS,
  unregisterCohubPresets,
} from "./preset-runtime";
// 测试与维护入口：团队 preset（内置团队 ∪ Config.teams → Agent 预设）的定义生成 / 幂等同步 / 卸载
export {
  BUILTIN_TEAM_ORDER_BASE,
  TEAM_PRESET_ORDER_BASE,
  buildTeamPersona,
  buildTeamPresetDefs,
  buildTeamPresetPlugins,
  listRegisteredTeamPresets,
  syncTeamPresets,
  teamPresetId,
  unregisterTeamPresets,
} from "./team-presets.ts";
// 测试与维护入口：内置团队事实源（dev / writing）
export { BUILTIN_TEAMS } from "./builtin-teams.ts";
export type { BuiltinTeam } from "./builtin-teams.ts";

/**
 * 0.1 时代的 settings namespace 段 schema（settings.yaml 的 cohub.* 段）。
 *
 * DSH 0.2 起官方 settings 服务改为「按活动 profile entry id 投影 Config 的
 * `.volatile()` 字段」（SettingsForms.volatileForm），不再注册任意 cohub
 * namespace；本插件也不再调用 installSettingsSection/settingsNamespace。
 * 该 schema 保留仅为对外类型/测试 fixture（与 Config 的 volatile 字段同形状），
 * 不再参与运行时挂载。0.1 用户写在 settings.yaml 的 cohub.* 段不会被自动迁移。
 *
 * @deprecated 仅供测试/类型复用；运行时请读取 Config 的 volatile 字段（config.skills.get() 等）。
 */
const CohubSettingsSchema = z.object({
  skills: z.array(SkillRoute).default([]),
  schedule: ScheduleConfig,
  delegateRetry: DelegateRetry,
  resultBudget: ResultBudgetConfig,
});

/** 本包内置的 agent preset 目录（随 files 字段打包进 npm 包） */
const SHIPPED_PRESETS_DIR = fileURLToPath(new URL("../presets/", import.meta.url));

/** 本包 package.json（与 lib/ 同级）——读取当前版本用于 preset 安装台账 */
function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
    return typeof pkg?.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * 安装 / 升级内置 agent preset 到用户 preset root（`~/.dsh/.agent-presets/`）。
 *
 * 语义（见 preset-install.ts）：
 *   - 首次安装：整目录复制（含 skills/ 等子目录）；
 *   - 版本升级：只覆盖**未被用户改动**的文件，用户改过的文件跳过并告警；
 *   - 无台账（首次或从旧版本升级上来）：退化为「仅新增」，不覆盖任何已存在目录。
 * 安装失败只告警，绝不拖垮插件挂载（preset 是可选增强，技能才是核心能力）。
 *
 * 0.13.12 起**只做目录复制**：profile patch 的 preset **声明写入已停用**。
 * 原因：声明由 patch 先行加载，旧名声明（如 preset-cohub-subagent-readonly 等）会胜过
 * ②c 的运行时 agentPresets.register()，导致运行时注册覆盖不掉。preset 注册的唯一正源
 * 改为运行时注册（见下方 ②c / ②d）。声明写入的实现保留在 preset-install.ts 供外部工具复用。
 */
function installAgentPresets(logger: { info?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void } | undefined) {
  return installShippedPresets(SHIPPED_PRESETS_DIR, dshHomePath(".agent-presets"), readPackageVersion(), logger);
}

/**
 * 读取可能是 Volatile 引用的配置字段。
 * 正常情况（schemastery ≥ 3.18.4）teams / activeTeam / customRoles 是 Volatile，取 get() 得当前快照；
 * 旧版本降级为普通值，此时直接返回原值（与 customRoles 既有降级读法一致）。
 */
function readVolatile<T>(value: T | { get(): T }): T {
  const holder = value as { get?: () => T } | undefined;
  return typeof holder?.get === "function" ? holder.get() : (value as T);
}

/** Host 接线入口；先同步订阅真实事件，再把 service 交给工具，避免 send 返回前的事件丢失。 */
export function installContinuationRuntime(
  ctx: any,
  registry: BackgroundTasksService,
  preparePolicy: typeof prepareContinuationToolPolicy = prepareContinuationToolPolicy,
) {
  const tracker = createContinuationTracker();
  const lifetime = new AbortController();
  const policies = new Map<string, Extract<PreparedContinuationToolPolicy, { ok: true }>>();
  const unsubscribers: (() => void)[] = [];
  let disposed = false;
  const reject = (code: string, reason: string): never => { throw Object.assign(new Error(reason), { code }); };
  // 只接受宿主注册表中的真实 live owner；不从 session 日志重建、不用临时对象冒充 sender。
  const liveOwner = (id: string): any => {
    const agents = ctx.reflect?.get?.("agents", false) ?? ctx.get?.("agents");
    return typeof agents?.get === "function" ? agents.get(id) : undefined;
  };
  const service = createContinuationService<{ id: string }>({
    registry,
    tracker,
    resolveLiveSender: liveOwner,
    beforeSend: (_sender, request) => {
      lifetime.signal.throwIfAborted();
      const prepared = preparePolicy(ctx, request.childSessionId);
      if (!prepared.ok) {
        prepared.cleanup();
        reject(prepared.code, prepared.reason);
      } else {
        // dispose 与 send 的 finally 都可能收口；监听只释放一次，且同步布防期间卸载也不泄漏。
        let cleaned = false;
        const policy = { ...prepared, cleanup() {
          if (cleaned) return;
          cleaned = true;
          policies.delete(request.continuationId);
          prepared.cleanup();
        } };
        if (disposed) {
          policy.cleanup();
          lifetime.signal.throwIfAborted();
        }
        policies.set(request.continuationId, policy);
      }
    },
    send: async (sender, request) => {
      const prepared = policies.get(request.continuationId);
      try {
        lifetime.signal.throwIfAborted();
        if (!prepared) return reject("NOT_RESUMABLE", "缺少已布防的原工具策略，未发送");
        if (liveOwner(request.ownerSessionId) !== sender) return reject("OWNER_UNAVAILABLE", "任务 owner 已不再是原 live sender，未发送");
        const subagents = ctx.reflect?.get?.("subagents", false) ?? ctx.get?.("subagents");
        if (typeof subagents?.sendMessage !== "function") return reject("CAPABILITY_UNAVAILABLE", "宿主未提供 sendMessage，未发送");
        // signal 绑定插件生命周期，dispose 会实际取消尚未被 inbox 接受的投递，不是永不取消的哑 signal。
        const messageId = await subagents.sendMessage(sender, request.childSessionId, [...request.message], { signal: lifetime.signal });
        if (prepared.error() !== undefined || !prepared.applied()) {
          return reject("NOT_RESUMABLE", "消息可能已投递，但无法确认原工具策略已施加；拒绝宣称续作成功");
        }
        return messageId;
      } finally {
        policies.delete(request.continuationId);
        prepared?.cleanup();
      }
    },
  });
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const off of unsubscribers.splice(0)) { try { off(); } catch { /* 继续释放其余订阅 */ } }
    lifetime.abort(new Error("cohub continuation runtime disposed"));
    for (const prepared of policies.values()) { try { prepared.cleanup(); } catch { /* 继续清理 */ } }
    policies.clear();
    service.dispose(); // service 拥有 tracker，统一清理记录、正文及全部计时器。
  };
  try {
    for (const type of CONTINUATION_EVENT_TYPES) {
      // 不 await、不转发异步队列，严格按 Host 原事件顺序送入 tracker。
      const off = ctx.on(type, (payload: unknown) => { if (!disposed) service.observe(type, payload); });
      if (typeof off !== "function") reject("CAPABILITY_UNAVAILABLE", "宿主未提供可解绑的续作事件订阅：" + type);
      unsubscribers.push(off);
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return { service, dispose };
}

export function apply(ctx: any, config: any) {
  // dsh-go 原生模型配置面板：SettingsForms 是唯一生效配置源，面板不保存 storage 草稿。
  registerModelConfigPanel(ctx);

  // ① 中文语言指令 —— 注入到系统提示词（对应 OpenCode 的 experimental.chat.system.transform）
  ctx.effect(() => ctx.systemPrompt.section({
    name: "cohub:language",
    order: 95,
    text: CHINESE_LANGUAGE_INSTRUCTION,
  }), "cohub.section()");

  // ①b 团队队长人格 —— 运行时按 Config.activeTeam 的团队队长决定主代理人格。
  //    · text 是**函数**：每次 assemble 现读 volatile 配置 → 设置页换队长度热生效，无需重启；
  //    · 空串 = 不注入（宿主会丢弃空 section），故「无团队 / 队长为空 / 队长就是 co-orchestrator」
  //      三种情形下系统提示词与改动前**逐字一致**（co-orchestrator 人格由 preset persona 自带）；
  //    · 有队长时注入的是队长 brief（不是全文 content，避免撑大每轮系统提示词），并附带边界声明
  //      + 可派队员名单 + 原调度纪律段：换队长不允许丢掉 orchestrator 的调度本职。
  ctx.effect(() => ctx.systemPrompt.section({
    name: "cohub:lead",
    order: 96,
    text: () => renderLeadSection({
      teams: readVolatile(config.teams),
      activeTeam: readVolatile(config.activeTeam),
      customRoles: readVolatile(config.customRoles),
      roleOverrides: readVolatile(config.roleOverrides),
    }),
  }), "cohub.lead()");

  // ② 13 技能（12 专职代理 + orchestrator）→ runtime skills
  //    主代理用 skill 工具按需加载，再通过 subagent 委派（DSH 原生），
  //    运行时技能目录中即出现 co-explorer / co-fixer / co-council 等条目。
  //    内置技能为生成物（COHUB_SKILLS），此处原样注册、不做任何改写。
  for (const skill of COHUB_SKILLS) {
    ctx.skills.register(skill);
  }

  // ②b 用户自定义角色（Config.customRoles）→ 同构 runtime skill（内置 ∪ 自定义）
  //    · 转换：name = 角色名，description = 角色职责，正文 = prompt，metadata.tier = 档位；
  //      tier 的正源仍是 roles.ts 的 resolveTier（派发层直读 config，保持「唯一映射源」），
  //      metadata.tier 只用于技能目录展示 / 运维排查。
  //    · 冲突与脏值全部在运行时兜底：与内置重名 → 跳过并 warn；自定义之间重名 → 保留第一条并 warn；
  //      tier 非法 → 跳过并 warn。任何一条都不抛错，插件启动不受用户配置质量影响。
  //    · 热生效：customRoles 是 volatile 字段（Loader 就地提交同一引用），Volatile 只暴露 get()
  //      且宿主无配置变更回调，因此用「轮询对账 + 差量同步」——注销被删/被改的旧技能、注册新增技能。
  //    effect 返回 dispose：插件卸载时停轮询并注销全部自定义技能。
  ctx.effect(() => {
    const customRoleSkills = createCustomSkillRegistry({
      skills: ctx.skills,
      // volatile 降级（旧 schemastery）时字段是普通数组，两种形状都读
      getRoles: () => (typeof config.customRoles?.get === "function" ? config.customRoles.get() : config.customRoles),
      logger: ctx.logger,
    });
    const stopPolling = customRoleSkills.start(CUSTOM_ROLE_POLL_MS);
    return () => {
      stopPolling();
      customRoleSkills.dispose();
    };
  }, "cohub.customRoles()");

  // ②c 档位 preset 的**运行时注册**（正解，免除重启）
  //    ctx.agentPresets.register() 是「当场生效」的：内部立即 activate() → mountPreset()，
  //    因此不再需要「先把声明写进 profile 的 cordis.patch.yml，等下一次启动才加载」。
  //    · 事实源仍是包内 presets/<id>/（preset.yml + agent.cordis.yml），与 patch 声明同源；
  //    · 幂等：注册前先释放同 id 的旧注册（重复 apply / 热重载都不会撞 Duplicate）；
  //    · fail-soft：agentPresets 缺失或单个档位失败只 warn，绝不阻断插件启动；
  //    · 卸载：effect 的 dispose 返回 unregisterCohubPresets 的 Promise，插件卸载时清干净，
  //      且 cordis 会等待异步句柄（rc.4 的 async disposer）真正完成。
  //    注册是 async 且 apply 是同步的，故用 effect 承载 promise，不阻塞挂载。
  ctx.effect(() => {
    registerCohubPresets(ctx, ctx.logger).catch((error: unknown) => {
      ctx.logger?.warn?.("cohub: 运行时注册档位 preset 失败（忽略，回退到 profile patch 声明）", error);
    });
    return () => unregisterCohubPresets(ctx, ctx.logger).catch((error: unknown) => {
        ctx.logger?.warn?.("cohub: 卸载运行时 preset 失败（忽略）", error);
    });
  }, "cohub.agentPresets()");

  // ②d 团队 preset 的**运行时注册**（Config.teams → DSH 原生「Agent 预设」选择器）
  //    · 每个团队注册为一个预设：id = team.presetId || `cohub-team-<id>`，persona = 队长职责
  //      + 「团队成员（共 N 人）：- 名称：职责」清单，工具面抄 co-orchestrator 主代理（不挂 tool-cordis 全进程单例）；
  //    · 幂等：模块内按 registry 维护「已注册 id → 指纹 + handle」台账，指纹不变则完全跳过，
  //      改名 / 改成员 → 先 unregister 再 register，团队被删 → unregister；
  //    · 热生效：teams / customRoles 都是 volatile 字段且宿主无变更回调，故沿用 customRoles 的
  //      「1s 轮询 + 差量同步」模式（CUSTOM_ROLE_POLL_MS）；
  //    · fail-soft：无 agentPresets 服务 / 单团队注册失败只 warn，不阻断插件；
  //    · 卸载：dispose 里停轮询并注销全部团队预设。
  ctx.effect(() => {
    let inFlight = false;
    const readConfig = () => ({
      teams: readVolatile(config.teams),
      customRoles: readVolatile(config.customRoles),
      // 团队 preset 的 persona 必须取合并后的同一份快照（内置 + roleOverrides + customRoles），
      // 否则 override 改了职责 / 队长 brief，preset 里仍是内置文案（与运行时人格各说各话）。
      roleOverrides: readVolatile(config.roleOverrides),
    });
    const sync = () => {
      if (inFlight) return; // 轮询间隔短于一次注册耗时时，跳过本轮，避免台账竞争
      inFlight = true;
      syncTeamPresets(ctx, ctx.logger, readConfig())
        .catch((error: unknown) => {
          ctx.logger?.warn?.("cohub: 同步团队预设失败（忽略，不影响插件其余能力）", error);
        })
        .finally(() => {
          inFlight = false;
        });
    };
    sync();
    const timer = setInterval(sync, CUSTOM_ROLE_POLL_MS);
    // Node 定时器不阻止进程退出（与 custom-skills 的轮询同策略）
    (timer as { unref?: () => void }).unref?.();
    return () => {
      clearInterval(timer);
      try {
        unregisterTeamPresets(ctx, ctx.logger);
      } catch (error) {
        ctx.logger?.warn?.("cohub: 卸载团队预设失败（忽略）", error);
      }
    };
  }, "cohub.teamPresets()");

  // ③ 内置 agent preset（co-orchestrator / cohub-cordis 主调度 / 5 个子代理档位）的**目录安装**。
  //    ⚠️ preset 注册的唯一正源是 ②c 的**运行时注册**（当场可用，不需要重启）。
  //    这里的目录复制只为兼容外部工具/部署脚本对 ~/.dsh/.agent-presets/ 目录的依赖。
  //    0.13.12 起**不再写 profile patch 声明**：声明会先于运行时注册被宿主加载，
  //    旧名声明胜出后运行时注册覆盖不掉（实例曾出现 6 条旧名声明）。
  //    开关仍是 config.installPresets：false 时连目录复制也跳过。
  if (config.installPresets !== false) {
    try {
      const r = installAgentPresets(ctx.logger);
      if (r.skipped.length > 0) {
        ctx.logger?.warn?.(
          "cohub: " + r.skipped.length + " 个 preset 文件因本地修改而在升级时被跳过：" + r.skipped.join(", "),
        );
      }
    } catch (error) {
      // 防御：安装是可选增强，任何异常都不得拖垮插件挂载
      ctx.logger?.warn?.("cohub: agent preset 安装失败（忽略）", error);
    }
  }

// ④ delegate_batch 工具（核心，0.16.0 起唯一派发入口）：按 skill 名路由到配置的 provider/model 并委派专职代理（单任务用 tasks 单元素）
  //    始终注册，不依赖 councillors 是否配置。路由表可由 DSH 0.2 设置页（按活动 profile entry
  //    id 投影的 volatile 字段）实时修改，组合层（cordis.patch.yml 的 skills）作为初始值。
  // DSH 0.2 语义：Config 的 skills/schedule/delegateRetry 是 .volatile() 字段，apply 收到的是
  //    Volatile<T> 引用（stable reference）。Loader 在 loader/volatile-update 时把新值提交到
  //    同一引用（无需重挂载）；这里每次调用 get() 取得当前快照，因此：
  //      - 下一次工具 execute 即见设置更新；
  //      - 正在执行的一次使用 execute 起始时读取的 snapshot（既有每次 execute 读 getter 的行为保持）。
  const currentSettings = () => ({
    skills: config.skills.get(),
    schedule: config.schedule.get(),
    delegateRetry: config.delegateRetry.get(),
    resultBudget: config.resultBudget.get(),
    delegateSubagentPreset: config.delegateSubagentPreset.get(),
    // 团队过滤（Config.teams / activeTeam）：派发层据此限定可派角色；activeTeam 为空 → 不限制。
    // 两者都是 volatile，每次 execute 经 getSettings() 取当前快照 → 设置页热改即生效；
    // 用 readVolatile 读是为了兼容「旧 schemastery 的普通值」与「测试/嵌入式宿主的部分 config」
    // （缺失字段返回 undefined，而不是在 .get() 上抛 TypeError 让整次 execute 崩掉）。
    teams: readVolatile(config.teams),
    activeTeam: readVolatile(config.activeTeam),
    // T3：自定义角色表 / 内置角色字段级覆盖也要进派发侧快照——delegate / delegate_batch 的
    // 父组合判定（classifyParentComposition）与 lead-guard 的 isDispatchOnlyPresetId 必须读
    // 同一份 customRoles + roleOverrides，否则「自定义团队 + 自定义 lead 角色」会被判成
    // 普通执行父而错误允许隐式继承。两者都是 volatile，故每次现取（与上面 teams 同一条通道）。
    customRoles: readVolatile(config.customRoles),
    roleOverrides: readVolatile(config.roleOverrides),
    // 批4：入口瘦身恢复开关（默认全 false = 原生接管）。每次现取，delegate / delegate_batch 的
    // resolveRuntimeConfig 经它判定是否恢复 cohub 的 todo-nudge（停用时零 deferContext 注入）。
    nativeTakeover: resolveNativeTakeover(config.nativeTakeover),
  });
  const currentSkills = () => config.skills.get();

  // ③b 内核生命周期服务（T2）：版本化公开服务 `cohubLifecycle`（见 src/lifecycle.ts）。
  //    · 事件：delegate/start → delegate/bind → delegate/end，以唯一 dispatchId 关联同一次 attempt
  //      （重试各自独立）；observer 只搬运事件，绝不改变派发 / 取消 / 预算 / 权限 / 结果回执语义；
  //      所有钩子与订阅者抛错都被吞掉（warn 级日志），不会影响主流程。
  //    · 配置：只读的角色 / 团队 / 模型 / activeTeam 快照（revision 递增，订阅可感知变化）。
  //    · 办公室等可选功能不再由内核内联：外部插件用 ctx.inject(["cohubLifecycle"], child => …) 订阅。
  //    · 宿主 ctx 没有 provide（测试 / 嵌入式 stub）时静默降级：工具自身照常工作，只是不暴露服务。
  const lifecycle = createLifecycleService({
    logger: ctx.logger,
    readConfig: () => ({
      skills: currentSkills(),
      customRoles: readVolatile(config.customRoles),
      roleOverrides: readVolatile(config.roleOverrides),
      teams: readVolatile(config.teams),
      activeTeam: readVolatile(config.activeTeam),
    }),
  });
  try {
    if (typeof ctx.provide === "function") ctx.provide(COHUB_LIFECYCLE_SERVICE, lifecycle);
  } catch (error) {
    ctx.logger?.warn?.("[cohub lifecycle] 服务提供失败（已忽略，订阅不可用）：" + (error instanceof Error ? error.message : String(error)));
  }
  ctx.effect(() => () => lifecycle.dispose(), "cohub: lifecycle");

  // ③c 后台任务控制表（批2）：独立于办公室 / observer 的 cohubBackgroundTasks 服务。
  //     · delegate / delegate_batch 后台提交（默认即后台；显式 background:false 前台内联）时，提交前登记 taskId，
  //       提交后绑定 jobId → childSessionId/runId/attempt/dispatchId；终态结算与取消竞态只结算一次。
  //     · 控制面：list/get/steer/cancel/cancelBatch/releaseSession。pause/resume 只有在宿主真实提供可注册的
  //       `agent/pre-step` waterfall、且本插件的步骤边界闸门中间件注册成功后才启用（选中子会话的下一步骤边界
  //       原地阻塞，不 kill、不重派、不碰正在执行的工具）；否则不启用（原生能力门控照旧拒绝），绝不谎称可用。
  //       这里不新增任何配置开关：是否启用只取决于宿主真实支持 + 注册结果。
  //     · 宿主 ctx 没有 provide（测试 / 嵌入式 stub）时静默降级为仅内部登记。
  // rc.4 真实 waterfall 形状（dsh-agent/src/runtime-types.ts:351）：
  //   ctx.on('agent/pre-step', (payload, next) => Promise<PreStepDecision>)
  //   payload = { agent(活 Agent，agent.id 即子会话 id = childSessionId), messages, turn, step, signal, modelSelection }
  //   next = 下游链 / 宿主内置 enter 探针；未暂停时原样 `return next()`，不臆造 decision。
  const buildBackgroundTasks = (withStepPause: boolean): BackgroundTasksService => {
    // stop 后可复用窗口 TTL：来自 schedule.handoffReuseTtlMs（volatile，缺省 DEFAULT_HANDOFF_REUSE_TTL_MS）。
    const reuseTtl = readVolatile(config.schedule)?.handoffReuseTtlMs;
    return createBackgroundTaskRegistry({
      ctx,
      ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
      // 批3：background/* 是独立事件族，交给 lifecycle 的独立消费面（on("background/…") / subscribeBackground）。
      // 只做消费转发：不进 delegate/start|bind|end，不进 lifecycle.subscribe，不改任何派发/预算语义。
      publish: (event) => { lifecycle.ingestBackgroundEvent(event); },
      ...(withStepPause ? { stepPause: { enabled: true } } : {}),
      ...(typeof reuseTtl === "number" && Number.isFinite(reuseTtl) ? { handoffReuseTtlMs: reuseTtl } : {}),
    });
  };
  const canRegisterPreStep = typeof (ctx as any).on === "function";
  let backgroundTasks: BackgroundTasksService = buildBackgroundTasks(canRegisterPreStep);
  let removePreStepPauseHook: (() => void) | undefined;
  const candidatePreStepHook = backgroundTasks.preStepPauseHook();
  if (candidatePreStepHook !== undefined) {
    try {
      const off = (ctx as any).on("agent/pre-step", candidatePreStepHook);
      if (typeof off === "function") {
        removePreStepPauseHook = () => { try { off(); } catch { /* 已释放 */ } };
      }
    } catch (error) {
      ctx.logger?.warn?.("[cohub background-tasks] agent/pre-step 钩子注册失败（退回未启用步骤暂停）：" + (error instanceof Error ? error.message : String(error)));
    }
    if (removePreStepPauseHook === undefined) {
      // 钩子没挂上 → 不能保留一个会宣告 pause 可用的控制表：销毁候选实例，退回不启用步骤暂停的控制表。
      try { backgroundTasks.dispose(); } catch { /* 清理失败不阻塞 */ }
      backgroundTasks = buildBackgroundTasks(false);
    }
  }
  try {
    if (typeof ctx.provide === "function") ctx.provide(COHUB_BACKGROUND_TASKS_SERVICE, backgroundTasks);
  } catch (error) {
    ctx.logger?.warn?.("[cohub background-tasks] 服务提供失败（已忽略，仅内部登记可用）：" + (error instanceof Error ? error.message : String(error)));
  }
  ctx.effect(() => () => {
    // 卸载顺序：先摘掉 agent/pre-step 中间件（新步骤不再进入闸门），再 dispose 控制表
    // （内部 cancelAll("disposed") 解除已在步骤边界阻塞的等待，被解除的旧步骤抛 AbortError 不放行）。
    const off = removePreStepPauseHook;
    removePreStepPauseHook = undefined;
    if (off !== undefined) {
      try { off(); } catch { /* 已释放 */ }
    }
    backgroundTasks.dispose();
  }, "cohub: background-tasks");

  // ③d 后台终态通知去重中继（批3）：只消费 lifecycle 接纳的 background/* 事件。
  //     · 同一任务同一终态至多入账一条通知；重试 / 恢复 / 重复终态不再发；不碰预算、不串任务。
  //     · S1「仅台账」：本批只交付去重台账——创建时**不传 deliver**，插件内也**没有 on() 订阅方**，
  //       因此这里不会向主代理 / 用户发任何展示通知（展示与完成通知仍由宿主原生 jobs 负责）。
  //       中继仅以 cohubBackgroundNotices 暴露只读台账（stats / getNotice / hasNotified），供外部注入方
  //       查询或自行 on() 消费；不要把它当作已经接线的通知管道。
  //     · S5：订阅登记进同一个 effect：释放时先退订（停止把新事件投进将释放的 relay），再 dispose relay。
  const backgroundNotices = createBackgroundNoticeRelay({
    ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
    // 终态通知的交付文件短字段：从任务记录（任务结算时持久化到任务快照）读取，缺失则省略（不伪造）。
    // 事件本身不携带 deliverable（不进事件正文），因此必须由任务记录解析器提供。
    resolveDeliverable: (taskId) => {
      try {
        return backgroundTasks.get(taskId)?.deliverable;
      } catch {
        return undefined;
      }
    },
  });
  try {
    if (typeof ctx.provide === "function") ctx.provide(COHUB_BACKGROUND_NOTICES_SERVICE, backgroundNotices);
  } catch (error) {
    ctx.logger?.warn?.("[cohub background-notice] 服务提供失败（已忽略，去重中继仍随 lifecycle 事件工作）：" + (error instanceof Error ? error.message : String(error)));
  }
  ctx.effect(() => {
    const unsubscribe = lifecycle.subscribeBackground((event) => { backgroundNotices.ingest(event); });
    return () => {
      try { unsubscribe(); } catch { /* 已释放 */ }
      backgroundNotices.dispose();
    };
  }, "cohub: background-notices");

  // ③d2 交接框架与私有投递（任务 #1）：
  //     · 交接协调器（background-handoff.ts）：按任务/轮次去重发起交接请求 → 观察器增量缓存收集回复与现场
  //       → 挂起（interrupt keepInbox:true、不 dispose）→ 无响应窗口（默认 10s）到期判定 → 确认无响应才关闭；
  //       阶段标记只在包内台账，不改冻结 v1 的 background/* 状态机/事件/终态/拒绝码。
  //     · 私有交接通知（background-notice.ts 的 createBackgroundHandoffNotifier）：只对 reporting/delivery-failed/suspended/closed
  //       产出通知，按 任务|轮次|交接号|阶段 去重、先存后发、失败保留待投；经 deliverBackgroundHandoffNotice 走
  //       任务真实 owner 的私有 inbox（followup/steer/inject），不写公开 reason、不进广播台账。
  //     · 订阅登记进同一个 effect：卸载时先退订（停止把新事件投进将释放的对象），再 dispose。
  const backgroundHandoffNotifier = createBackgroundHandoffNotifier({
    ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
    deliver: (notice) => {
      deliverBackgroundHandoffNotice(ctx, notice);
    },
    // M3：待投通知有界重试（owner 恢复可用 / agents.get 能取到后重投）。
    //   · 触发：已知未投递（failed，例如 owner 离线或 agents.get 取不到）后按指数退避自动重试（定时器 unref，dispose 清理）；
    //   · 上界：单条最多 BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS 次尝试（含首次），或自首次失败起超过 BACKGROUND_HANDOFF_NOTICE_RETENTION_MS；
    //   · 超限：不再重试，摘要转入超限滞留区（listExhausted / getExhausted 可读），warn 日志 + stats.exhausted/retained 可见；
    //   · 入账表容量满只淘汰已送达 / 已留底 / 已关闭记录，绝不淘汰未关闭的活跃记录。
    autoRetry: true,
    maxAttempts: BACKGROUND_HANDOFF_NOTICE_MAX_ATTEMPTS,
    maxRetentionMs: BACKGROUND_HANDOFF_NOTICE_RETENTION_MS,
  });
  try {
    if (typeof ctx.provide === "function") ctx.provide(COHUB_BACKGROUND_HANDOFF_NOTICES_SERVICE, backgroundHandoffNotifier);
  } catch (error) {
    ctx.logger?.warn?.("[cohub background-handoff] 私有通知服务提供失败（已忽略，去重器仍随交接事件工作）：" + (error instanceof Error ? error.message : String(error)));
  }
  let backgroundHandoffHub: BackgroundHandoffHub | undefined;
  try {
    backgroundHandoffHub = createCohubBackgroundHandoffHub(ctx, {
      ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
      resolveOwner: (taskId) => {
        try {
          return lifecycle.getBackgroundTask(taskId);
        } catch {
          return undefined;
        }
      },
    });
    if (typeof ctx.provide === "function") ctx.provide(COHUB_BACKGROUND_HANDOFF_SERVICE, backgroundHandoffHub);
  } catch (error) {
    ctx.logger?.warn?.("[cohub background-handoff] 交接协调器创建失败（已忽略，后续入口接入时再重试）：" + (error instanceof Error ? error.message : String(error)));
  }
  ctx.effect(() => {
    const hub = backgroundHandoffHub;
    const offHandoff = hub === undefined
      ? undefined
      : hub.subscribe((event) => {
        const input = handoffEventToNoticeInput(event, { summaryBytes: DEFAULT_BACKGROUND_HANDOFF_NOTICE_BYTES });
        if (input !== undefined) backgroundHandoffNotifier.notify(input);
      });
    const offBackground = lifecycle.subscribeBackground((event) => {
      try { hub?.observeBackgroundEvent(event); } catch { /* 绑定补齐失败不影响主流程 */ }
    });
    const offSession = typeof ctx.on === "function"
      ? ctx.on("session/event", (session: any, event: any) => {
        try { hub?.observeSessionEvent(session?.id, event); } catch { /* 观察失败不影响主流程 */ }
      })
      : undefined;
    return () => {
      try { offHandoff?.(); } catch { /* 已释放 */ }
      try { offBackground(); } catch { /* 已释放 */ }
      try { offSession?.(); } catch { /* 已释放 */ }
      try { hub?.dispose(); } catch { /* 已释放 */ }
      backgroundHandoffNotifier.dispose();
    };
  }, "cohub: background-handoff");

  // ③e 路由回执台账（整合接线 a）：delegate / delegate_batch 的每条路由回执经 recordRouteReceipt 入账。
  //     · 准入规则：带 taskId 必须带合法 attempt（≥1 整数）；同 attempt 不同 dispatchId → ASSOCIATION_CONFLICT；
  //       同 attempt 阶段只允许严格升级 selected → unconfirmed → confirmed；旧 attempt 迟到 → STALE_ATTEMPT。
  //     · 观测设施：记账失败一律吞掉，绝不影响派发 / 预算 / 回执文本；以 cohubRouteReceipts 暴露只读查询
  //       （latestFor / get / stats），随插件 dispose 置终态。
  //     · 宿主 ctx 没有 provide（测试 / 嵌入式 stub）时静默降级：台账仍随派发记账，只是不暴露服务。
  const routeReceipts = new RouteReceiptLedger();
  try {
    if (typeof ctx.provide === "function") ctx.provide(COHUB_ROUTE_RECEIPTS_SERVICE, routeReceipts);
  } catch (error) {
    ctx.logger?.warn?.("[cohub route-receipts] 服务提供失败（已忽略，台账仍随派发记账）：" + (error instanceof Error ? error.message : String(error)));
  }
  ctx.effect(() => () => routeReceipts.dispose(), "cohub: route-receipts");

  // 防御性 subagents 检测：使用 ctx.reflect.get('subagents', false) 而不是直接读 ctx.subagents。
  // 原因：宿主 loader（如 @cordisjs/plugin-loader 的 cordis:include）可能把本插件 wrap 成新的
  // plugin 对象，导致 cordis 仅以包装层的 inject 解析依赖；若包装层未声明 subagents，
  // 直接读 ctx.subagents 会触发 cordis proxy 的 "cannot get property "subagents" without inject"
  // 错误（启动期 plugin tree failed to load）。reflect 是 cordis 内置 accessor，始终存在；
  // get(name, false) 不走 inject 强校验，缺失返回 undefined，于是我们落到自己的明确错误。
  const subagentsService = ctx.reflect?.get?.('subagents', false);
  if (!subagentsService) {
    throw new Error("cohub: delegate_batch tool requires the subagents service (@deepseek-ai/dsh-subagent)");
  }
  // DSH Agent Teams 共享任务桥接：探测式读取可选服务 agentTeams；缺失/旧宿主一律自动降级为无共享任务。
  const teamTasks = createTeamTasksBridge(ctx);
  // ④c delegate_batch 工具（批量并行委派：0.16.0 起唯一派发入口，单任务用 tasks 单元素）：
  //    一次调用并行启动多个子代理；复用 delegate.ts 的共享实现（skill 匹配、路由、契约注入），
  //    跳过 stalled 和重试。
  //    始终注册，不依赖任何可选配置。
  ctx.tools.register(createDelegateBatchTool(ctx, () => currentSkills(), {
    delegateEnvContract: config.delegateEnvContract,
    delegateRetry: config.delegateRetry,
    envSignatures: config.envSignatures,
    toolFilter: config.toolFilter,
    delegateSubagentPreset: config.delegateSubagentPreset,
    // 同一份口径：批量路径的 skill 快照 / toolFilter / agentPreset 读的也是这两项，
    // 漏传会让同一角色在不同调用之间得到两份不同的有效权限。
    customRoles: readVolatile(config.customRoles),
    roleOverrides: readVolatile(config.roleOverrides),
    // 内核生命周期事件：同上，仅观测（观察者由外部插件订阅）。
    observer: lifecycle.observer,
    // 后台任务控制表（同上；delegate_batch 缺省即后台提交，显式 background:false 才前台内联）。
    backgroundTasks,
    // 整合接线 a：路由回执台账（同上；后台项带 taskId+attempt+dispatchId，前台项带 dispatchId+attempt）。
    routeReceipts,
    // DSH Agent Teams：每个后台委派任务自动登记为共享任务，并随子代理绑定/结算更新状态。
    teamTasks,
  }, () => currentSettings()));

  // ④c2 delegate_control 控制面：后台任务的发现 / 查询 / 控制工具（0.17.0 起默认常驻可用，无配置开关）。
  //    · 始终注册定义（静态工具名在目录中，lead-guard 的 tools.restrict 白名单校验不会报未知名字）。
  //    · 默认只对非子代理会话可见可用（roles.ts 的 deny 表同时裁掉子代理侧同名工具）。
  //    · 身份/授权取自 exec.agent（owner 或真实存活祖先），pause/resume 等能力门控统一在服务层。
  ctx.effect(() => {
    const continuations = installContinuationRuntime(ctx, backgroundTasks);
    try {
      const control = installDelegateControlTool(ctx, {
        backgroundTasks,
        continuationService: continuations.service,
      });
      return () => { try { control.dispose(); } finally { continuations.dispose(); } };
    } catch (error) {
      continuations.dispose();
      throw error;
    }
  }, "cohub.delegateControl()");

  // ④d Graphify 图工具（默认关闭；开启后按子代理 preset 分权，见 src/graphify-tools.ts）
  //    · 0.3 通过 tools.include 按当前 scope 提供工具。旧版使用 register 的 when，
  //      保留静态工具名，供旧版 tools.restrict 校验 deny 列表。
  //    · 传入 getter：GraphifyConfig 是 volatile，设置页改 enabled 后下一次工具判定即生效。
  //    · manager 懒创建、随插件 dispose 释放（kill 在途进程、清缓存）；关闭时永不创建。
  //    · 不接收模型自报路径：workspace 由 workingDirectory 服务 / 会话 header 的可信 cwd 决定。
  ctx.effect(() => {
    // ⑤ Graphify「查代码优先」短提示的开关来源：与工具共用同一份 volatile 配置，
    //   委派（delegate_batch）经 buildDelegatePrompt 共用同一条拼接路径，
    //   故不需要在批发工具里再判定一次（见 src/graphify-guidance.ts）。
    setGraphifyGuidanceEnabledSource(() => readVolatile(config.graphify).enabled === true);
    const graphTools = installGraphifyTools(ctx, () => readVolatile(config.graphify));
    return () => {
      resetGraphifyGuidanceEnabledSource();
      graphTools.dispose();
    };
  }, "cohub.graphifyTools()");

// ④b 调度参数注入：已移除（2026-09-01）。
  //    之前通过 systemPrompt.section("cohub:schedule") 全局注入，但子代理不需要调度参数。
  //    约束改为在 presets/*/agent.cordis.yml persona 中声明，运行时代码直接读取 settings。

  

  // ⑤ council_session 工具（M4）：始终注册，每次调用读取 volatile 快照。
  //    这样设置页保存 councillors 后无需重挂载，下一次工具调用立即生效；空配置由工具给出配置指引。
  {
    // 防御性检测：同上一处（委派工具）。cordis:include 等包装 loader 可能剥离 inject，
    // 直接读 ctx.subagents 会抛 cordis 框架错误；用 reflect.get 走非强校验通道。
    if (!ctx.reflect?.get?.('subagents', false)) {
      throw new Error("cohub: council tool requires the subagents service (@deepseek-ai/dsh-subagent)");
    }
    ctx.tools.register(createCouncilTool(
      {
        // readVolatile 同时兼容 schemastery 降级为普通数组 / 直接 apply 的测试配置
        getCouncillors: () => readVolatile(config.councillors) ?? [],
        councilTimeoutMs: config.councilTimeoutMs ?? COUNCIL_TIMEOUT_MS,
        councilProvider: config.councilProvider ?? "spawn",
        // T3：councillor 父组合判定与委派工具共用同一份快照（否则团队型纯调度父被判成 exec）
        parentSnapshot: () => currentSettings(),
      },
      ctx,
    ));
  }

  // ⑥ tokenMeter + 预算守卫（P2-1）
  //    监听 session/event 的 request/header 事件，读取 sessionProjections 的 contextBreakdown：
  //    ① 始终输出 token 诊断日志（既有行为）；
  //    ② 消息体量超过阀值时额外打一条带数字的中文告警——**只告警，绝不阻断**（平台没有
  //       能阻断 agent loop 的公共 API）；不新增工具、不写进模型上下文，故模型可见行为不变。
  //    effect 返回 off，插件卸载时自动撤销监听。
  ctx.effect(() => {
    const off = ctx.on("session/event", (session: any, event: any) => {
      if (event.type !== "request/header") return;
      const snap = ctx.sessionProjections.snapshot(session);
      const cb = snap.values.contextBreakdown;
      if (!cb) return;
      const total = cb.systemTokens + cb.toolsTokens + cb.messageTokens;
      ctx.logger.info("[cohub token] session=" + session.id + " system=" + cb.systemTokens + " tools=" + cb.toolsTokens + " messages=" + cb.messageTokens + " total=" + total);

      const guard = resolveResultBudget(config.resultBudget.get());
      if (!guard.enabled) return;
      if (cb.messageTokens <= guard.warnMessageTokens) return;
      ctx.logger.warn(
        "[cohub budget] 上下文告警：会话 " + session.id + " 的消息体量 " + cb.messageTokens
        + " tokens 超过阀值 " + guard.warnMessageTokens + " tokens（system " + cb.systemTokens
        + " + tools " + cb.toolsTokens + " + messages " + cb.messageTokens + " = total " + total
        + "）；建议精简历史或调小 resultBudget.maxChars（子代理结果每轮都会被重发）。仅告警，不阻断。",
      );
    });
    return off;
  }, "cohub.tokenMeter()");

  // ⑧ 复盘采集器（A2）：监听 session/event，turn/end 时零 LLM 采集轮次统计并排队落盘。
  //    enabled/debounceMs 暂按硬编码缺省（本任务不新增 Config 字段，避免 guard-schema 联动）；
  //    effect 返回 dispose，插件卸载时摘监听并清理定时器。
  ctx.effect(() => {
    const collector = createReviewCollector(ctx, { enabled: true, debounceMs: 200 });
    return () => collector.dispose();
  }, "cohub.reviewCollector()");

  // ⑩ turn-stopping 收尾闸门：turn 即将关闭且 todo 投影仍有 in_progress 时，用 agent.steer()
  //    再走一步逼模型回写状态。官方语义见 todo-gate.ts 头部注释（@mode serial + 被 await）。
  //    注册包在 effect 内并返回 off → 插件卸载时自动摘监听（todo-gate.ts 的 ⑧）。
  //    纯副作用增强：内部全程 try/catch 吞错，任何失败都不得影响 turn 关闭。
  //    批4 入口瘦身：cohub 待办提醒默认停用（nativeTakeover.todoReminder 缺省 false）——原生提醒接管，
  //    本闸门每次 turn-stopping 现读开关，false 时静默（不读投影、不 steer），避免双提醒；
  //    显式置 nativeTakeover.todoReminder=true 即恢复 cohub 旧闸门（volatile，改后下一次 turn-stopping 生效）。
  ctx.effect(() => registerTodoGate(ctx, {
    enabled: () => resolveNativeTakeover(config.nativeTakeover).todoReminder,
  }), "cohub.todoGate()");
  // ⑩b 主代理工具面兜底（lead-guard.ts）：preset 的硬隔离只覆盖「preset 自己挂的行」，
  //     若部署在 host 层挂了 tool-fs / tool-pwsh，或主代理收敛到带全套执行行的默认组合，
  //     纯调度主代理就会**继承**到 write / edit / grep / glob / shell（只读 read 是放行的）—— persona 那句
  //     「禁止亲自操作文件」随之退化成劝告。这里在 agent 创建时对它自己的 scope 追加
  //     `tools.restrict({ allow: LEAD_SCHEDULER_TOOL_ALLOW })` 白名单（不是黑名单：运行期才注册的
  //     MCP / 侧栏 / 浏览器工具列不完），不在白名单里的工具直接不进 schema。
  //     裁的范围是继承层（global + 祖先层），preset 插件注册的 generation scope 也在其中；
  //     agent 自己那层注册的工具（own）不进 restrictableNames、无法隐藏 schema，由同文件
  //     的 dispatch 守卫（tools.guard）在 checkGuards 阶段拒绝执行。子代理 scope 是独立根、零影响。
  //     fail-closed：restrict 无法施加 → 抛错 → agent/created（serial）失败 → 该主代理建不出来。
  //     配置快照每次现取（teams / customRoles / roleOverrides 都是 volatile），支持热改。
  //     生命周期（lead-guard.ts 的 installLeadToolGuard）：除 agent/created 外还订阅 **session/event**，
  //     按 event.type === "agent-preset/selected" 过滤（宿主换预设不重发 created）并扫描
  //     agents.list() 补存量热挂；按实时 preset 决定 apply / revoke（纯调度 → 执行型会撤销旧限制）。
  //     run_code 等 PTC 传输通道不在放行集合内（可用 await import 触达 node:fs /
  //     node:child_process），主代理只能走原生 delegate / delegate_batch 委派。
  //     另装**插件级** tools.guard，每次用 exec.agent 实时判定，覆盖 own 层与切换窗口的执行面；
  //     该钩子在支持 guard 的宿主上安装失败会抛 LeadToolGuardError（不静默无钩子），卸载时统一撤销。
  ctx.effect(() => installLeadToolGuard(ctx, () => ({
    teams: readVolatile(config.teams),
    customRoles: readVolatile(config.customRoles),
    roleOverrides: readVolatile(config.roleOverrides),
  })), "cohub.leadToolGuard()");
  // CoHub 纯调度主代理自动开启 DSH Agent Teams 共享任务板（Team 模式）；
  // 仅创建/切入主代理 preset 时触发，用户手动关闭后不强行重开；服务缺失时 no-op。
  ctx.effect(() => installAgentTeamsAutoEnable(ctx, () => ({
    teams: readVolatile(config.teams),
    customRoles: readVolatile(config.customRoles),
    roleOverrides: readVolatile(config.roleOverrides),
  })), "cohub.agentTeamsAutoEnable()");

  // ⑨ `/cohub-review` 命令（零 turn、不经过模型）：立即返回，异步跑一次 LLM 分析生成 MD 报告。
  //    局部注入：commands + sessionQuery 两者都就绪时才挂命令；缺任一则不挂，
  //    但绝不影响主插件（全局 inject 不含这两项，否则 fiber 会停在 INACTIVE）。
  const mountReviewCommand = (child: any) => {
    try {
      registerReviewCommand(child);
    } catch (error) {
      ctx.logger?.warn?.("[cohub review] 命令挂载失败（忽略）：" + String((error as any)?.message ?? error));
    }
  };
  if (typeof (ctx as any).inject === "function") {
    (ctx as any).inject(["commands", "sessionQuery"], mountReviewCommand);
  } else {
    // 极简 stub 上下文（部分测试/嵌入式宿主）无 inject：退化为直接挂载，
    // review-command 内部对缺失服务的访问都有 try/catch 与可选链，不会抛。
    mountReviewCommand(ctx);
  }

  // ⑪ 上下文压缩确认（DSH 专用，宿主侧最小接线）：只读真实压力 + 宿主已配阈值产生建议，
  //    观测 compaction/* 使旧建议失效。手动确认后走宿主 compactNow 或准备模型请求草稿。
  //    同一 effect 内注册真实 Typert Remote 服务
  //    （CompactConfirmRemoteService：服务键/命名空间 cohub.compactConfirm，wire 端点
  //    cohub.compactConfirm/read 与 cohub.compactConfirm/act，owner 门禁在服务方法内）；
  //    effect 的 dispose 收尾，服务随插件卸载一同释放。
  //    批4 入口瘦身：cohub 的确认按钮 / 压力建议 / 交接草稿默认停用（默认使用原生 /compact，
  //    客户端不挂 header 入口）。服务端命令始终注册，但每次 read/act 调用时现读
  //    nativeTakeover.compactConfirm，未严格为 true 时拒绝且不触碰状态机；显式恢复后客户端按
  //    configForms 快照动态挂载，服务端下一次调用即放行，无需因服务端未注册而重载。
  ctx.effect(() => {
    const installed = installCompactConfirmation(ctx, {
      enabled: () => resolveNativeTakeover(config.nativeTakeover).compactConfirm,
    });
    return () => installed.dispose();
  }, "cohub.compactConfirm()");

  // ⑫ 中间文件（spill/partial）自动清理（fileRetention）：默认开启（TTL 7 天 + 总量 512MB 上限，
  //    挂载时立即清理一次 + 每 6 小时定时；timer.unref 不阻止进程退出）。
  //    只扫 os.tmpdir() 下名称严格匹配 `dsh-spill-XXXXXX` 的目录（及各自的 session-<12hex> 子目录）
  //    与宿主 spillStore 暴露的 root，不触碰工作区交付物（.plan-mode/ 等）；文件系统错误全部吞掉。
  //    H4：requireActiveRoot=true——每次运行现查 rootDirs()（activeSpillRoots(ctx)），为空即跳过本轮并只
  //    warn 一次，绝不 fallback 扫 os.tmpdir()，否则 stub ctx 的 apply() 会真删本机 /tmp 里的 spill 文件。
  //    enabled=false 时不跑（startSpillGc 直接返回 no-op 句柄）；卸载时 effect dispose 停定时器并等在飞清理。
  ctx.effect(() => {
    const handle = startSpillGc({
      getConfig: () => readVolatile(config.fileRetention),
      logger: ctx.logger,
      rootDirs: () => activeSpillRoots(ctx),
      requireActiveRoot: true,
    });
    return () => handle.dispose();
  }, "cohub.fileRetention()");
}
