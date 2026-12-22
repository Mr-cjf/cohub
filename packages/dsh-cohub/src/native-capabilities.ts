/**
 * src/native-capabilities.ts —— 原生能力探针 + 后台控制事件契约冻结（批 1，T2 内核）。
 *
 * 定位：cohub「原生整合」的前置闸门。只做两件事：
 *   1. 运行时检测 DSH 宿主（以 0.3.0-rc.4 为基线）暴露给插件的公开原生能力，输出冻结的能力表
 *      （`detectNativeCapabilities(ctx)`）；任何探测失败都只降级为 `missing`，绝不抛异常。
 *   2. 冻结后台任务控制事件契约（`background/task-created` / `background/control` /
 *      `background/state`，版本与 lifecycle v1 同源），供批 3 的 lifecycle / 回执 / 通知与
 *      批 5 的 delegate_control 共用；并提供无抛异常的校验/降级辅助。
 *
 * 批 1 纪律：本模块是纯函数 + 常量，**不导出 `apply` / `inject` / `Config`**，不被 index.ts
 * import，不改变任何默认行为（委派默认前台、不新增工具/开关、不删入口）。
 *
 * 宿主依据（rc.4 解包源码根 `host/`，以下 evidence 用包内相对路径）：
 *   - dsh-subagent/src/index.ts（上下文服务名 `subagents`，:213）
 *   - dsh-subagent/src/manager.ts（Activation 结算观察者）
 *   - dsh-subagent/src/types.ts / control.ts / control-types.ts
 *   - dsh-jobs/src/index.ts（`jobs`）、dsh-tools/src/index.ts（`tools`）
 *   - dsh-agent-preset-registry/src/index.ts（`agentPresets`）
 *   - dsh-timeline/src/index.ts + storage.ts（`timeline`）、dsh-tool-todo/src/index.ts（`todo_write`）
 *   - dsh-settings/src/index.ts（`settings`）、dsh-compaction/src/index.ts（`compaction`）
 *   - dsh-tool-cordis/src/index.ts（`cordis_inspect`）、dsh-cordis-host-runner/src/inspect-registry.ts（`cordisInspect`）
 */
// 仅类型导入（零运行时耦合：本模块不加载 lifecycle / roles / 生成的 skills.ts，独立可测可部署）。
import type { COHUB_LIFECYCLE_VERSION as LifecycleContractVersion } from "./lifecycle.ts";

/** 能力探针报告自身的结构版本（字段变更即递增；与宿主版本无关）。 */
export const COHUB_NATIVE_CAPABILITIES_VERSION = 1 as const;
/** 能力探针报告的人类可读协议标识。 */
export const COHUB_NATIVE_CAPABILITIES_PROTOCOL = "cohub.native-capabilities/1" as const;

/** 后台控制事件契约的协议标识。 */
export const COHUB_BACKGROUND_PROTOCOL = "cohub.background/1" as const;
/** 后台控制事件契约的版本：与 lifecycle v1 同值（`1`），破坏性变更必须与 lifecycle 同步递增。 */
export const COHUB_BACKGROUND_CONTRACT_VERSION = 1 as const;

type AssertEquals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
// 编译期断言（被擦除、零运行时开销）：后台契约版本必须与 lifecycle 契约版本同值；
// 若 lifecycle 递增版本而这里没跟，tsc 在本行报错。
const LIFECYCLE_VERSION_MATCHES: AssertEquals<typeof COHUB_BACKGROUND_CONTRACT_VERSION, typeof LifecycleContractVersion> = true;
void LIFECYCLE_VERSION_MATCHES;

// ─────────────────────────────────────────────────────────────────────────────
// 一、能力标识与冻结目录
// ─────────────────────────────────────────────────────────────────────────────

export const NATIVE_CAPABILITY_IDS = [
  "subagents.service",
  "subagents.startActivation",
  "subagents.sendMessage",
  "subagents.interrupt",
  "subagents.waitForTreeWork",
  "subagents.drainDescendants",
  "subagents.pauseResume",
  "subagents.pauseKeepAlive",
  "subagents.resumeSameChannel",
  "jobs.service",
  "jobs.start",
  "jobs.list",
  "jobs.kill",
  "agentPresets.service",
  "tools.service",
  "cordisInspect.service",
  "cordisInspect.tool",
  "timeline.service",
  "todo.tool",
  "settings.service",
  "compaction.service",
  "compaction.preCompactHook",
] as const;

export type NativeCapabilityId = (typeof NATIVE_CAPABILITY_IDS)[number];

export type NativeCapabilityGroup =
  | "subagents"
  | "jobs"
  | "registry"
  | "inspection"
  | "planning"
  | "settings"
  | "compaction";

/**
 * - `available`：运行时存在所需公开面，满足契约；
 * - `partial`：存在相关原生面，但不满足所需完整语义（门控视为不可用）；
 * - `missing`：运行时/宿主版本未暴露所需公开面。
 */
export type NativeCapabilityStatus = "available" | "partial" | "missing";

export interface NativeCapabilitySpec {
  readonly id: NativeCapabilityId;
  readonly group: NativeCapabilityGroup;
  readonly kind: "service" | "method" | "tool" | "semantic";
  /** 运行时探测路径（人类可读）。 */
  readonly probe: string;
  /** 0.3.0-rc.4 宿主源码依据（包内相对路径:行）。 */
  readonly evidence: string;
  /** 契约语义说明。 */
  readonly detail: string;
  /** 已知限制（缺省为空数组）。 */
  readonly limits?: readonly string[];
  /** 缺失时的降级建议（不抛异常，返回明确降级结果）。 */
  readonly fallback: string;
}

const SPECS: readonly NativeCapabilitySpec[] = [
  // ── ctx.subagents（dsh-subagent 0.3.0-rc.4） ──────────────────────────────
  {
    id: "subagents.service",
    group: "subagents",
    kind: "service",
    probe: "ctx.subagents（经 ctx.get(\"subagents\")）",
    evidence: "dsh-subagent/src/index.ts:213（super(ctx, 'subagents')）",
    detail: "SubagentService：子代理启动、消息、中断、模型选择与审批的唯一公开入口。",
    fallback: "子代理服务缺失：委派保持前台并如实报告不可用，不注册后台 job。",
  },
  {
    id: "subagents.startActivation",
    group: "subagents",
    kind: "method",
    probe: "ctx.subagents.startActivation（function）",
    evidence: "dsh-subagent/src/index.ts:260-299；types.ts:37-74",
    detail: "startActivation(spec: SubagentActivationSpec): Promise<SubagentActivation>；continuable 的 local 后端走 manager.startLocal，回执含 childId / result / dispose()。",
    limits: ["reserved childId 仅 local 后端可用，否则 UNSUPPORTED_CAPABILITY"],
    fallback: "无法创建子代理：委派返回显式不可用，不假装已派发。",
  },
  {
    id: "subagents.sendMessage",
    group: "subagents",
    kind: "method",
    probe: "ctx.subagents.sendMessage（function）",
    evidence: "dsh-subagent/src/index.ts:371-391",
    detail: "sendMessage(sender, targetId, content, {signal})：running 目标在下一步收件（steer），idle 目标开新轮（queue），cold 目标按 durable childId 恢复；返回 inbox messageId。",
    limits: ["sender 必须是同一子代理树的存活根或可继续成员", "对 idle/cold 目标是新 Activation，不复用原结果通道"],
    fallback: "steer 不可用：控制指令以 CAPABILITY_UNAVAILABLE 降级拒绝，不静默丢弃。",
  },
  {
    id: "subagents.interrupt",
    group: "subagents",
    kind: "method",
    probe: "ctx.subagents.interrupt（function）",
    evidence: "dsh-subagent/src/index.ts:393-410",
    detail: "interrupt(targetSessionId, authority)：fire-and-return；发出取消信号，目标观察到信号后停止当前执行。未领取的 inbox 工作、Activation 与已发布子代保留；已领取工作不重回队列。",
    limits: [
      "同步返回只代表取消信号已发出，不代表目标已 idle",
      "不能关闭执行准入，不能阻止后续消息开启新轮",
      "不是暂停：不提供原子 park，也不保活 Activation",
    ],
    fallback: "取消控制改走 jobs.kill（请求取消当前后台 job）；不得用 interrupt 冒充 pause。",
  },
  {
    id: "subagents.waitForTreeWork",
    group: "subagents",
    kind: "method",
    probe: "ctx.subagents.waitForTreeWork（function）",
    evidence: "dsh-subagent/src/index.ts:361-369",
    detail: "等待子代理树中仍在推进的工作；带 parked input 的 idle 成员保持驻留但不延迟宿主完成。",
    limits: ["只保证「有 parked input 的 idle 成员」驻留；无待处理输入即自动结算"],
    fallback: "不依赖其做保活；缺失时按无此优化处理。",
  },
  {
    id: "subagents.drainDescendants",
    group: "subagents",
    kind: "method",
    probe: "ctx.subagents.drainDescendants（function）",
    evidence: "dsh-subagent/src/index.ts:434-447",
    detail: "drainDescendants(parents)：关闭准入并停止所选子代理树的全部实例，等待启动/清理结算。",
    fallback: "整树停止不可用：仅按 jobs.kill / owner 释放逐任务取消。",
  },
  {
    id: "subagents.pauseResume",
    group: "subagents",
    kind: "semantic",
    probe: "ctx.subagents.parkActivation + ctx.subagents.resumeActivation（前向预留/推测名：宿主未发布，rc.4 两者皆无）",
    evidence: "dsh-subagent/src/index.ts:213-578 公开方法全表无 park/resume；control.ts:15-29 仅 subagent.prompt/interrupt/selectModel；control-types.ts:128-146 无对应错误码",
    detail: "原子 park/resume：先关闭执行准入再 interrupt，观察到 idle 才报告 paused；暂停期间不自动释放 Activation，恢复复用同一 Activation / childId / 权限快照 / 结果通道。",
    limits: [
      "rc.4 不支持：interrupt 是 fire-and-return，没有执行准入闸门，也没有 park/resume 服务方法",
      "rc.4 远端控制面只有 prompt / interrupt / selectModel 三种",
      "仅跳过 cohub 自身的 dispose() 不能阻止宿主结算 Activation",
      "探测名是**预留/推测名**（parkActivation + resumeActivation），不是宿主已公开的接口承诺；宿主若以其它名字提供等价语义，探针保守报 missing 而非误报 available",
    ],
    fallback: "delegate_control 的 pause/resume 必须以 CAPABILITY_UNAVAILABLE 明确降级拒绝；批 2 不得默认启用暂停恢复语义。",
  },
  {
    id: "subagents.pauseKeepAlive",
    group: "subagents",
    kind: "semantic",
    probe: "ctx.subagents.parkActivation + ctx.subagents.retainActivationWhileIdle（前向预留/推测名：宿主未发布；与 park/resume 成对判据解耦）",
    evidence: "dsh-subagent/src/manager.ts:1172-1221（watchLocalSettlement）→ 1229-1238（settlementState：无 pending nextTurn/nextStep 即 'ready'）→ 1198-1201（runMaintenance+close）→ finishDisposal；index.ts:362-363 仅说明 idle parked input 驻留",
    detail: "idle 保活：子代理空闲且没有待处理 inbox 消息时，宿主仍保留 Activation 与结果 Promise，直到显式 resume 或取消。",
    limits: [
      "rc.4 的自然结算：空闲且 inbox 无未领取消息 → 立即 close 并释放 Activation",
      "parked input 保活只对已入队待处理消息成立，不能用作暂停机制",
      "**独立探测**：本项不复用 park/resume 的成对判据；只有宿主同时提供 parkActivation 与 retainActivationWhileIdle 才报 available，否则一律 missing（宁可少报也不误报 idle 保活）",
      "探测名是预留/推测名，不代表宿主已承诺任何接口",
    ],
    fallback: "不能承诺暂停保活；暂停驻留期与驻留期限在 rc.4 上无意义（无暂停态）。",
  },
  {
    id: "subagents.resumeSameChannel",
    group: "subagents",
    kind: "semantic",
    probe: "前向：ctx.subagents.resumeActivation；rc.4 仅有 ctx.subagents.sendMessage（按 durable childId 唤醒）",
    evidence: "dsh-subagent/src/types.ts:57-74（dispose 只针对该次 activation，永不指向后续 resume）；manager.ts:1198-1200 自然结算即 close；index.ts:371-383（idle 开新轮 / cold 新 Activation）",
    detail: "恢复沿用原 childId、原权限快照与原结果通道（同一 Activation 的 result Promise）。",
    limits: ["rc.4 的 sendMessage 能按 durable childId 唤醒 idle/cold 子代理，但那是新的 Activation、新的结果通道，权限按新轮重新解析（partial，不等价）"],
    fallback: "需要「恢复后原结果通道继续结算」的场景不可用；仅允许把 steered 后续指令作为新轮发往同一 childId，并在回执中标注新 attempt。",
  },

  // ── ctx.jobs（dsh-jobs 0.3.0-rc.4） ─────────────────────────────────────────
  {
    id: "jobs.service",
    group: "jobs",
    kind: "service",
    probe: "ctx.jobs（经 ctx.get(\"jobs\")）",
    evidence: "dsh-jobs/src/index.ts:89-97（abstract class JobRegistry，super(ctx, 'jobs')）",
    detail: "后台 job 注册表：按 owner（session id）栅栏登记、查询、等待、取消与释放；具体实现由 dsh-jobs-local 提供。",
    limits: ["抽象服务；无 controller 服务该 owner 时 start() 拒绝", "kill 是请求取消，不保证同步停止"],
    fallback: "后台 job 服务缺失：委派保持前台同步执行并说明原因。",
  },
  {
    id: "jobs.start",
    group: "jobs",
    kind: "method",
    probe: "ctx.jobs.start（function）",
    evidence: "dsh-jobs/src/index.ts:104-196（抽象方法表）",
    detail: "start(spec: JobSpec): JobId；登记并启动后台 job，返回 jobId。",
    limits: ["owner 为 session id 字符串；无服务该 owner 的 controller 时拒绝"],
    fallback: "无法注册后台任务：回退前台（仅当确认尚未提交）；已在执行的任务不得重复派发。",
  },
  {
    id: "jobs.list",
    group: "jobs",
    kind: "method",
    probe: "ctx.jobs.list（function）",
    evidence: "dsh-jobs/src/index.ts:104-196（list(caller?) / get(id, caller?)）",
    detail: "按 owner 列出 / 读取 JobView：状态、结果、detail；供控制表状态查询与对账。",
    fallback: "无法枚举后台任务：delegate_control 的 list/status 返回空并标注降级原因。",
  },
  {
    id: "jobs.kill",
    group: "jobs",
    kind: "method",
    probe: "ctx.jobs.kill（function）",
    evidence: "dsh-jobs/src/index.ts:104-196（kill 返回 'requested' | 'already-finished'）",
    detail: "请求取消后台 job；settlement first-wins，终态由生产方给出。",
    limits: ["只请求取消，不保证同步停止；已完成的外部操作不回滚"],
    fallback: "取消不可用：delegate_control.cancel 以 CAPABILITY_UNAVAILABLE 降级拒绝，告知用户等待自然结束。",
  },

  // ── 注册表 / 工具 / 检查 / 计划 / 设置 / 压缩 ──────────────────────────────
  {
    id: "agentPresets.service",
    group: "registry",
    kind: "service",
    probe: "ctx.agentPresets（经 ctx.get(\"agentPresets\")）",
    evidence: "dsh-agent-preset-registry/src/index.ts:53-70（class AgentPresetRegistry，static inject=['loader','sessionProjections','agents']，super(ctx,'agentPresets')）",
    detail: "声明式 YAML 预设注册表与 Preset 组合审计（agentPresetProjectionDefinition 等）。",
    limits: ["预设来自 YAML 声明 + loader 条目；公开面不是任意 register 外部预设的通用 API"],
    fallback: "预设服务缺失：cohub 自有角色/团队表照常工作，不注册预设。",
  },
  {
    id: "tools.service",
    group: "registry",
    kind: "service",
    probe: "ctx.tools（经 ctx.get(\"tools\")）",
    evidence: "dsh-tools/src/index.ts:113-168（class ToolsService，super(ctx,'tools')，register(tool)），:373 get(name, scope?)",
    detail: "模型工具注册表：register / include / restrict / get / getAll / execute / guard。",
    fallback: "工具服务缺失：插件无法注册工具，保持静默不注册。",
  },
  {
    id: "cordisInspect.service",
    group: "inspection",
    kind: "service",
    probe: "ctx.cordisInspect（经 ctx.get(\"cordisInspect\")）",
    evidence: "dsh-cordis-host-runner/src/inspect-registry.ts:97（super(ctx, 'cordisInspect')）",
    detail: "cordis_inspect 工具的服务端实现（宿主侧检查注册表）。",
    fallback: "缺失时 co-cordis 相关插件不注入（其 inject 已声明 cordisInspect）。",
  },
  {
    id: "cordisInspect.tool",
    group: "inspection",
    kind: "tool",
    probe: "ctx.tools.get(\"cordis_inspect\")",
    evidence: "dsh-tool-cordis/src/index.ts:24（name: 'cordis_inspect'）",
    detail: "模型可调用的原生运行时检查工具（另见 cordis_inspect_list / _query / _self）。",
    fallback: "工具缺失：不在提示中引导模型调用 cordis_inspect，省去该通用能力指引。",
  },
  {
    id: "timeline.service",
    group: "planning",
    kind: "service",
    probe: "ctx.timeline（经 ctx.get(\"timeline\")）",
    evidence: "dsh-timeline/src/storage.ts:73（super(ctx, 'timeline')）；dsh-timeline/src/index.ts:32-55（inject: agents,sessions,sessionProjections,tools,llm,systemPrompt）",
    detail: "原生 Timeline 服务：projection / storage / tools（timeline_tree、timeline_tasks 等）/ guidance / reminders / delegation。",
    fallback: "Timeline 缺失：cohub 自有的 todo 提醒等旧行为保持原样（批 1 不改默认）。",
  },
  {
    id: "todo.tool",
    group: "planning",
    kind: "tool",
    probe: "ctx.tools.get(\"todo_write\")",
    evidence: "dsh-tool-todo/src/index.ts:37-38（name='tool-todo'，inject=['tools','sessionProjections']，TODO_WRITE_TOOL_NAME）",
    detail: "模型侧 Todo 整表替换工具：每次调用向会话追加 todo/write 快照，UI 由会话事件渲染。",
    fallback: "todo_write 缺失：不引导模型使用原生 Todo，保留 cohub 原有任务提醒路径。",
  },
  {
    id: "settings.service",
    group: "settings",
    kind: "service",
    probe: "ctx.settings（经 ctx.get(\"settings\")）",
    evidence: "dsh-settings/src/index.ts:223-231（class SettingsForms，static inject=['configEditor','profileContext']，super(ownerContext,'settings')），:266 configure / :304 describe / :350-370 update/replace/mutate",
    detail: "设置页通用表单：按 namespace 描述、带 revision 的并发冲突保护更新（拒绝时抛 SETTINGS_CONFLICT）。",
    limits: ["configure 受 owner fiber 生命周期约束；revision 不匹配即拒绝写"],
    fallback: "设置服务缺失：cohub 自有 volatile config 照常读取，不注册通用设置页。",
  },
  {
    id: "compaction.service",
    group: "compaction",
    kind: "service",
    probe: "ctx.compaction（经 ctx.get(\"compaction\")）",
    evidence: "dsh-compaction/src/index.ts:119-122（abstract class CompactionEngine，super(ctx,'compaction')）；:88-108 Context 声明",
    detail: "上下文压缩引擎：compactIfNeeded(agent, trigger, signal) 与显式压缩（以 durable compaction/start 标记为锁）。",
    fallback: "压缩服务缺失：不提供压缩相关开关/提示，cohub 原有结果预算逻辑不受影响。",
  },
  {
    id: "compaction.preCompactHook",
    group: "compaction",
    kind: "semantic",
    probe: "宿主前置钩子（rc.4 无此公开面）",
    evidence: "dsh-compaction/src/index.ts:88-108 仅注册 compaction/summary-error（@mode waterfall，事后错误恢复）；:142-159 显式压缩以 durable compaction/start 标记即锁，无前置拦截/确认钩子",
    detail: "压缩前可拦截/确认的原生钩子（用于 cohub 在压缩前注入或保全上下文）。",
    limits: ["rc.4 只有事后错误恢复 waterfall 与不可阻断的事务锁"],
    fallback: "不依赖压缩前置钩子；若需保全上下文由 cohub 自身在写入路径处理。",
  },
];

/** 冻结的能力目录（每条只读；顺序与 NATIVE_CAPABILITY_IDS 一致）。 */
export const NATIVE_CAPABILITY_CATALOG: readonly NativeCapabilitySpec[] = Object.freeze(
  SPECS.map((spec) =>
    Object.freeze({
      ...spec,
      limits: Object.freeze([...(spec.limits ?? [])]),
    }),
  ),
);

// ─────────────────────────────────────────────────────────────────────────────
// 二、运行时探测（零副作用、绝不抛异常）
// ─────────────────────────────────────────────────────────────────────────────

const NATIVE_SERVICE_NAMES = [
  "subagents",
  "jobs",
  "agentPresets",
  "tools",
  "cordisInspect",
  "timeline",
  "settings",
  "compaction",
] as const;

interface ProbeEnvironment {
  readonly subagents: unknown;
  readonly jobs: unknown;
  readonly agentPresets: unknown;
  readonly tools: unknown;
  readonly cordisInspect: unknown;
  readonly timeline: unknown;
  readonly settings: unknown;
  readonly compaction: unknown;
}

function normalizeService(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "object" || typeof value === "function") return value;
  return undefined;
}

function safeService(ctx: unknown, name: string): unknown {
  if (ctx === null || ctx === undefined) return undefined;
  if (typeof ctx !== "object" && typeof ctx !== "function") return undefined;
  try {
    const get: unknown = Reflect.get(ctx as object, "get");
    if (typeof get === "function") {
      // 只认 ctx.get(name)：Cordis 4 的 Context 直接属性访问可能绑定到 root ctx，不能作为存在性证据。
      try {
        return normalizeService(Reflect.apply(get, ctx, [name]));
      } catch {
        return undefined;
      }
    }
    return normalizeService(Reflect.get(ctx as object, name));
  } catch {
    return undefined;
  }
}

function methodOf(value: unknown, key: string): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "object" && typeof value !== "function") return undefined;
  try {
    return Reflect.get(value as object, key);
  } catch {
    return undefined;
  }
}

function isMethod(value: unknown, key: string): boolean {
  return typeof methodOf(value, key) === "function";
}

function hasTool(tools: unknown, name: string): boolean {
  if (tools === null || tools === undefined) return false;
  if (typeof tools !== "object" && typeof tools !== "function") return false;
  try {
    const get: unknown = Reflect.get(tools as object, "get");
    if (typeof get === "function") {
      const found: unknown = Reflect.apply(get, tools, [name]);
      if (found !== undefined && found !== null) return true;
    }
  } catch {
    /* 继续尝试 getAll */
  }
  try {
    const getAll: unknown = Reflect.get(tools as object, "getAll");
    if (typeof getAll === "function") {
      const all: unknown = Reflect.apply(getAll, tools, []);
      if (Array.isArray(all)) {
        return all.some(item => item !== null && typeof item === "object" && (item as { name?: unknown }).name === name);
      }
    }
  } catch {
    /* ignore */
  }
  return false;
}

/**
 * 前向探测宿主尚未发布的 park/resume 扩展面（rc.4 已核实两个方法都不存在）。
 * 命名只用于未来版本自动放行；在宿主正式发布前，它不代表任何接口承诺。
 * **只判 park/resume 原子对**；idle 保活另有独立判据（hasForwardKeepAlive）。
 */
function hasForwardParkResume(subagents: unknown): boolean {
  return isMethod(subagents, "parkActivation") && isMethod(subagents, "resumeActivation");
}

/**
 * 前向预留/推测名探测：`retainActivationWhileIdle` 表示「idle 期间宿主仍保留 Activation」，
 * 是 pauseKeepAlive 的**独立**判据——不与 park/resume 成对判据共用，否则未探测的保活语义
 * 会被 park/resume 的存在连带报成 available。宿主未发布该方法时一律 missing（宁可少报）。
 */
function hasForwardKeepAlive(subagents: unknown): boolean {
  return isMethod(subagents, "parkActivation") && isMethod(subagents, "retainActivationWhileIdle");
}

function probeEnvironment(ctx: unknown): ProbeEnvironment {
  const services: Record<string, unknown> = {};
  for (const name of NATIVE_SERVICE_NAMES) services[name] = safeService(ctx, name);
  return services as unknown as ProbeEnvironment;
}

function detectStatus(id: NativeCapabilityId, env: ProbeEnvironment): NativeCapabilityStatus {
  switch (id) {
    case "subagents.service":
      return env.subagents !== undefined ? "available" : "missing";
    case "subagents.startActivation":
      return isMethod(env.subagents, "startActivation") ? "available" : "missing";
    case "subagents.sendMessage":
      return isMethod(env.subagents, "sendMessage") ? "available" : "missing";
    case "subagents.interrupt":
      return isMethod(env.subagents, "interrupt") ? "available" : "missing";
    case "subagents.waitForTreeWork":
      return isMethod(env.subagents, "waitForTreeWork") ? "available" : "missing";
    case "subagents.drainDescendants":
      return isMethod(env.subagents, "drainDescendants") ? "available" : "missing";
    case "subagents.pauseResume":
      return hasForwardParkResume(env.subagents) ? "available" : "missing";
    case "subagents.pauseKeepAlive":
      return hasForwardKeepAlive(env.subagents) ? "available" : "missing";
    case "subagents.resumeSameChannel":
      if (hasForwardParkResume(env.subagents)) return "available";
      // rc.4：sendMessage 可按 durable childId 唤醒，但那是新 Activation / 新结果通道（partial）。
      return isMethod(env.subagents, "sendMessage") ? "partial" : "missing";
    case "jobs.service":
      return env.jobs !== undefined ? "available" : "missing";
    case "jobs.start":
      return isMethod(env.jobs, "start") ? "available" : "missing";
    case "jobs.list":
      return isMethod(env.jobs, "list") ? "available" : "missing";
    case "jobs.kill":
      return isMethod(env.jobs, "kill") ? "available" : "missing";
    case "agentPresets.service":
      return env.agentPresets !== undefined ? "available" : "missing";
    case "tools.service":
      return env.tools !== undefined ? "available" : "missing";
    case "cordisInspect.service":
      return env.cordisInspect !== undefined ? "available" : "missing";
    case "cordisInspect.tool":
      return hasTool(env.tools, "cordis_inspect") ? "available" : "missing";
    case "timeline.service":
      return env.timeline !== undefined ? "available" : "missing";
    case "todo.tool":
      return hasTool(env.tools, "todo_write") ? "available" : "missing";
    case "settings.service":
      return env.settings !== undefined ? "available" : "missing";
    case "compaction.service":
      return env.compaction !== undefined ? "available" : "missing";
    case "compaction.preCompactHook":
      // rc.4：只有 compaction/summary-error 事后 waterfall，没有前置钩子。
      return "missing";
    default:
      return "missing";
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 三、报告、门控与降级结果
// ─────────────────────────────────────────────────────────────────────────────

export interface NativeCapabilityEntry {
  readonly id: NativeCapabilityId;
  readonly group: NativeCapabilityGroup;
  readonly kind: NativeCapabilitySpec["kind"];
  readonly status: NativeCapabilityStatus;
  /** 仅 `status === "available"` 为 true；`partial` 不算满足。 */
  readonly usable: boolean;
  readonly probe: string;
  readonly evidence: string;
  readonly detail: string;
  readonly limits: readonly string[];
  readonly fallback: string;
}

export type BackgroundControlAction = "steer" | "pause" | "resume" | "cancel";

export const BACKGROUND_CONTROL_ACTIONS: readonly BackgroundControlAction[] = Object.freeze([
  "steer",
  "pause",
  "resume",
  "cancel",
]);

/** 每个控制指令所需的最小原生能力集合（按顺序；首个未满足项作为降级主因）。 */
export const BACKGROUND_CONTROL_REQUIREMENTS: Readonly<Record<BackgroundControlAction, readonly NativeCapabilityId[]>> =
  Object.freeze({
    steer: Object.freeze(["subagents.service", "subagents.sendMessage"] as const),
    pause: Object.freeze(["subagents.service", "subagents.interrupt", "subagents.pauseResume", "subagents.pauseKeepAlive"] as const),
    resume: Object.freeze(["subagents.service", "subagents.sendMessage", "subagents.pauseResume", "subagents.resumeSameChannel"] as const),
    cancel: Object.freeze(["jobs.service", "jobs.kill"] as const),
  });

/** 提交后台任务所需的最小原生能力集合。 */
export const BACKGROUND_SUBMIT_REQUIREMENTS: readonly NativeCapabilityId[] = Object.freeze([
  "jobs.service",
  "jobs.start",
] as const);

export interface BackgroundControlActionGate {
  readonly action: BackgroundControlAction;
  readonly available: boolean;
  /** 未满足（missing 或 partial）的能力 id；空数组表示可用。 */
  readonly missing: readonly NativeCapabilityId[];
}

export interface BackgroundControlGate {
  readonly version: typeof COHUB_BACKGROUND_CONTRACT_VERSION;
  readonly canSubmitBackground: boolean;
  readonly submitMissing: readonly NativeCapabilityId[];
  readonly canSteer: boolean;
  readonly canPause: boolean;
  readonly canResume: boolean;
  readonly canCancel: boolean;
  /** canPause && canResume：批 2「默认后台 + 暂停恢复」开关的唯一判据。 */
  readonly pauseResumeSupported: boolean;
  readonly actions: Readonly<Record<BackgroundControlAction, BackgroundControlActionGate>>;
  /** 人读结论（供批 2/5 直接引用）。 */
  readonly note: string;
}

export interface NativeCapabilityReport {
  readonly version: typeof COHUB_NATIVE_CAPABILITIES_VERSION;
  readonly protocol: typeof COHUB_NATIVE_CAPABILITIES_PROTOCOL;
  readonly entries: readonly NativeCapabilityEntry[];
  readonly byId: Readonly<Record<NativeCapabilityId, NativeCapabilityEntry>>;
  readonly missing: readonly NativeCapabilityId[];
  readonly partial: readonly NativeCapabilityId[];
  /** 所有目录能力均为 available。 */
  readonly complete: boolean;
  /** 存在 missing 或 partial（任何降级）。 */
  readonly degraded: boolean;
  readonly background: BackgroundControlGate;
}

function buildGate(byId: Readonly<Record<NativeCapabilityId, NativeCapabilityEntry>>): BackgroundControlGate {
  const usable = (id: NativeCapabilityId): boolean => byId[id]?.usable === true;
  const gateFor = (action: BackgroundControlAction): BackgroundControlActionGate => {
    const missing = BACKGROUND_CONTROL_REQUIREMENTS[action].filter(id => !usable(id));
    return Object.freeze({ action, available: missing.length === 0, missing: Object.freeze(missing) });
  };
  const actions = Object.freeze({
    steer: gateFor("steer"),
    pause: gateFor("pause"),
    resume: gateFor("resume"),
    cancel: gateFor("cancel"),
  });
  const submitMissing = Object.freeze(BACKGROUND_SUBMIT_REQUIREMENTS.filter(id => !usable(id)));
  const canSubmitBackground = submitMissing.length === 0;
  const canSteer = actions.steer.available;
  const canPause = actions.pause.available;
  const canResume = actions.resume.available;
  const canCancel = actions.cancel.available;
  const pauseResumeSupported = canPause && canResume;
  const parts: string[] = [];
  if (!canSubmitBackground) {
    parts.push("后台提交不可用（缺 " + submitMissing.join(", ") + "）：委派保持前台并说明降级原因");
  }
  if (pauseResumeSupported) {
    parts.push("原生 park/resume（parkActivation+resumeActivation）、idle 保活（retainActivationWhileIdle，独立探测）与同通道恢复均可用：后台控制（含暂停/恢复）可按契约启用");
  } else {
    const missingPauseParts: string[] = [];
    if (!usable("subagents.pauseResume")) missingPauseParts.push("park/resume 原子对");
    if (!usable("subagents.pauseKeepAlive")) missingPauseParts.push("idle 保活（独立探测）");
    if (!usable("subagents.resumeSameChannel")) missingPauseParts.push("同通道恢复");
    const detail = missingPauseParts.length > 0
      ? "缺 " + missingPauseParts.join("、")
      : "pause/resume 所需基础能力（interrupt / sendMessage / subagents.service）未满足";
    parts.push("原生 " + detail + "：pause/resume 必须以 CAPABILITY_UNAVAILABLE 降级拒绝，不得以 interrupt 冒充暂停；批 2 不得默认启用暂停恢复语义");
  }
  if (!canSteer) parts.push("steer 不可用：补充信息需排队等待或取消后重派");
  if (!canCancel) parts.push("cancel 不可用：只能等待任务自然结束");
  return Object.freeze({
    version: COHUB_BACKGROUND_CONTRACT_VERSION,
    canSubmitBackground,
    submitMissing,
    canSteer,
    canPause,
    canResume,
    canCancel,
    pauseResumeSupported,
    actions,
    note: parts.join("；"),
  });
}

function buildReport(env: ProbeEnvironment): NativeCapabilityReport {
  const entries: NativeCapabilityEntry[] = [];
  const byId = {} as Record<NativeCapabilityId, NativeCapabilityEntry>;
  for (const spec of NATIVE_CAPABILITY_CATALOG) {
    let status: NativeCapabilityStatus;
    try {
      status = detectStatus(spec.id, env);
    } catch {
      status = "missing";
    }
    const entry: NativeCapabilityEntry = Object.freeze({
      id: spec.id,
      group: spec.group,
      kind: spec.kind,
      status,
      usable: status === "available",
      probe: spec.probe,
      evidence: spec.evidence,
      detail: spec.detail,
      limits: Object.freeze([...(spec.limits ?? [])]),
      fallback: spec.fallback,
    });
    entries.push(entry);
    byId[spec.id] = entry;
  }
  for (const id of NATIVE_CAPABILITY_IDS) {
    if (byId[id] === undefined) {
      // 目录与 id 表不一致属于编程错误：降级为 missing 条目而不是抛错。
      const fallbackEntry: NativeCapabilityEntry = Object.freeze({
        id,
        group: "registry",
        kind: "semantic",
        status: "missing",
        usable: false,
        probe: "（目录缺失）",
        evidence: "NATIVE_CAPABILITY_CATALOG 未登记该 id",
        detail: "能力目录与 NATIVE_CAPABILITY_IDS 不一致",
        limits: Object.freeze([]),
        fallback: "按缺失能力降级。",
      });
      entries.push(fallbackEntry);
      byId[id] = fallbackEntry;
    }
  }
  Object.freeze(entries);
  Object.freeze(byId);
  const missing = Object.freeze(entries.filter(e => e.status === "missing").map(e => e.id));
  const partial = Object.freeze(entries.filter(e => e.status === "partial").map(e => e.id));
  const complete = missing.length === 0 && partial.length === 0;
  const background = buildGate(byId);
  return Object.freeze({
    version: COHUB_NATIVE_CAPABILITIES_VERSION,
    protocol: COHUB_NATIVE_CAPABILITIES_PROTOCOL,
    entries: Object.freeze(entries),
    byId: Object.freeze(byId),
    missing,
    partial,
    complete,
    degraded: !complete,
    background,
  });
}

/** 兜底门控：全缺失（字面量构造，不依赖 buildGate，任何情况下都不抛异常）。 */
function missingGate(): BackgroundControlGate {
  const gateFor = (action: BackgroundControlAction): BackgroundControlActionGate =>
    Object.freeze({ action, available: false, missing: Object.freeze([...NATIVE_CAPABILITY_IDS]) });
  const actions = Object.freeze({
    steer: gateFor("steer"),
    pause: gateFor("pause"),
    resume: gateFor("resume"),
    cancel: gateFor("cancel"),
  });
  return Object.freeze({
    version: COHUB_BACKGROUND_CONTRACT_VERSION,
    canSubmitBackground: false,
    submitMissing: Object.freeze([...NATIVE_CAPABILITY_IDS]),
    canSteer: false,
    canPause: false,
    canResume: false,
    canCancel: false,
    pauseResumeSupported: false,
    actions,
    note: "原生能力探测失败：全部能力按缺失处理，后台提交与控制一律降级拒绝。",
  });
}

/** 最后兜底：不依赖任何探测的全缺失报告（纯字面量构造，见 N4）。 */
function minimalReport(): NativeCapabilityReport {
  const entries: NativeCapabilityEntry[] = [];
  const byId = {} as Record<NativeCapabilityId, NativeCapabilityEntry>;
  for (const id of NATIVE_CAPABILITY_IDS) {
    const entry: NativeCapabilityEntry = Object.freeze({
      id,
      group: "registry" as const,
      kind: "semantic" as const,
      status: "missing" as const,
      usable: false,
      probe: "（探测失败）",
      evidence: "detectNativeCapabilities 兜底：探测/报告构建抛错，按全缺失降级",
      detail: "原生能力探测失败，按缺失处理。",
      limits: Object.freeze([] as string[]),
      fallback: "按缺失能力降级：后台提交与控制一律返回明确不可用，不抛异常。",
    });
    entries.push(entry);
    byId[id] = entry;
  }
  Object.freeze(entries);
  Object.freeze(byId);
  return Object.freeze({
    version: COHUB_NATIVE_CAPABILITIES_VERSION,
    protocol: COHUB_NATIVE_CAPABILITIES_PROTOCOL,
    entries: Object.freeze(entries),
    byId: Object.freeze(byId),
    missing: Object.freeze([...NATIVE_CAPABILITY_IDS]),
    partial: Object.freeze([] as NativeCapabilityId[]),
    complete: false,
    degraded: true,
    background: missingGate(),
  });
}

/**
 * 运行时检测全部原生能力。任何 `ctx` 形态（null / undefined / 旧宿主 / get 抛错 / 代理陷阱）
 * 都返回一份完整报告；缺失的能力状态为 `missing`，绝不抛异常（N4：最外层兜底返回全缺失报告）。
 */
export function detectNativeCapabilities(ctx: unknown): NativeCapabilityReport {
  let env: ProbeEnvironment;
  try {
    env = probeEnvironment(ctx);
  } catch {
    env = probeEnvironment(undefined);
  }
  try {
    return buildReport(env);
  } catch {
    // 兜底不抛异常：先退回无 ctx 的最小环境重建一次，仍失败则返回纯字面量全缺失报告。
    try {
      return buildReport(probeEnvironment(undefined));
    } catch {
      return minimalReport();
    }
  }
}

/** 单能力便捷判定：仅 `available` 为 true（partial 不算）。 */
export function hasNativeCapability(ctx: unknown, id: NativeCapabilityId): boolean {
  try {
    return detectNativeCapabilities(ctx).byId[id]?.usable === true;
  } catch {
    return false;
  }
}

// ── 明确的降级结果（批 2/5 直接返回给调用方，不抛异常） ──────────────────────

export type NativeDegradationCode = "CAPABILITY_UNAVAILABLE";

export interface NativeCapabilityDegradation {
  readonly ok: false;
  readonly code: NativeDegradationCode;
  readonly capability: NativeCapabilityId;
  readonly status: NativeCapabilityStatus;
  readonly reason: string;
  readonly fallback: string;
}

export interface NativeCapabilityApproval {
  readonly ok: true;
  readonly capability: NativeCapabilityId;
  readonly status: "available" | "partial";
}

export type NativeCapabilityDecision = NativeCapabilityApproval | NativeCapabilityDegradation;

function entryOf(report: unknown, id: NativeCapabilityId): NativeCapabilityEntry | undefined {
  if (report === null || report === undefined || typeof report !== "object") return undefined;
  try {
    const byId: unknown = Reflect.get(report as object, "byId");
    if (byId === null || byId === undefined || typeof byId !== "object") return undefined;
    const entry: unknown = Reflect.get(byId as object, id);
    if (entry === null || entry === undefined || typeof entry !== "object") return undefined;
    return entry as NativeCapabilityEntry;
  } catch {
    return undefined;
  }
}

function degrade(id: NativeCapabilityId, status: NativeCapabilityStatus, entry?: NativeCapabilityEntry): NativeCapabilityDegradation {
  const evidence = entry?.evidence ?? "（无能力条目）";
  const fallback = entry?.fallback ?? "按能力缺失处理：返回明确不可用，不假装支持。";
  return Object.freeze({
    ok: false as const,
    code: "CAPABILITY_UNAVAILABLE" as const,
    capability: id,
    status,
    reason: "原生能力 " + id + " 不可用（" + status + "）；宿主依据：" + evidence,
    fallback,
  });
}

/**
 * 请求一项原生能力：可用返回 `{ok:true}`；缺失/仅部分满足返回明确降级对象（不抛异常）。
 * `allowPartial: true` 时 `partial` 也放行（给明确知道只用到部分语义的调用方）。
 */
export function requireNativeCapability(
  report: NativeCapabilityReport | null | undefined,
  id: NativeCapabilityId,
  options?: { readonly allowPartial?: boolean },
): NativeCapabilityDecision {
  const entry = entryOf(report, id);
  if (entry === undefined) return degrade(id, "missing", undefined);
  const status = entry.status;
  if (status === "available") {
    return Object.freeze({ ok: true as const, capability: id, status: "available" as const });
  }
  if (status === "partial" && options?.allowPartial === true) {
    return Object.freeze({ ok: true as const, capability: id, status: "partial" as const });
  }
  return degrade(id, status, entry);
}

/**
 * 控制指令的后台门控：可用返回 `undefined`；不可用返回明确降级对象（不抛异常）。
 * 例：rc.4 上 pause/resume → 降级（主因 subagents.pauseResume）；steer/cancel → undefined（放行）。
 */
export function backgroundControlDenial(
  report: NativeCapabilityReport | null | undefined,
  action: BackgroundControlAction,
): NativeCapabilityDegradation | undefined {
  const requirementIds: readonly NativeCapabilityId[] = BACKGROUND_CONTROL_REQUIREMENTS[action] ?? [];
  const fallbackId: NativeCapabilityId = requirementIds[0] ?? "subagents.service";
  const actionDenied = (base: NativeCapabilityDegradation): NativeCapabilityDegradation =>
    Object.freeze({
      ok: false as const,
      code: "CAPABILITY_UNAVAILABLE" as const,
      capability: base.capability,
      status: base.status,
      reason: "后台控制指令 " + action + " 不可用；" + base.reason,
      fallback: base.fallback,
    });
  try {
    if (report === null || report === undefined || typeof report !== "object") {
      return actionDenied(degrade(fallbackId, "missing", undefined));
    }
    const gate = (report as NativeCapabilityReport).background;
    const actionGate = gate?.actions?.[action];
    if (actionGate === undefined) {
      return actionDenied(degrade(fallbackId, "missing", undefined));
    }
    if (actionGate.available) return undefined;
    const primary = actionGate.missing[0] ?? fallbackId;
    const entry = entryOf(report, primary);
    const status: NativeCapabilityStatus = entry?.status ?? "missing";
    return actionDenied(degrade(primary, status, entry));
  } catch {
    return actionDenied(degrade(fallbackId, "missing", undefined));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 四、后台控制事件契约（冻结；v1，与 lifecycle v1 兼容）
// ─────────────────────────────────────────────────────────────────────────────
//
// 与现有 lifecycle v1 的关系：
//   - 既有 `delegate/start` / `delegate/bind` / `delegate/end`（COHUB_LIFECYCLE_VERSION = 1）
//     字段、语义、终态幂等完全不变；新事件是**独立的类型族** `background/*`，不写进
//     `CohubLifecycleEvent` 联合，旧订阅者（on("delegate/end") 等）不会收到新事件。
//   - 批 3 由 lifecycle 服务以 `on("background/…")` 暴露；每个事件带 `version: 1` 与
//     `protocol: "cohub.background/1"`，并以 `taskId` 关联控制，以 `dispatchId` 关联同一
//     attempt 的 `delegate/start|bind|end`。
//   - `delegate/end` 仍是 attempt 级终态的唯一权威事件：暂停**不**发 `delegate/end`、
//     不增加 attempt、不 dispose；`background/state` 只描述后台任务监督状态机。
//
// 状态机（冻结）：
//   queued → running | cancelled
//   running → interrupting | completed | failed | timeout | aborted | cancelled
//   interrupting → running | paused | completed | failed | timeout | aborted | cancelled
//     interrupting → running：pause 执行器失败时的**回滚**（任务回退到 running 且必须发事件，
//     否则 entry.state 与事件流分叉 —— B1）。
//   paused → running | cancelled
//   completed / failed / cancelled / timeout / aborted → （终态，无出边）
//   暂停成功 = interrupting → paused（已关闭执行准入且观察到 idle）；恢复 = paused → running
//   （保留 dispatchId；不新增 attempt；同一 taskId）。
//
// 控制阶段（冻结）：
//   accepted  = 控制请求已进入控制表处理（受理入口）；**不代表最终生效**——被拒绝的请求
//               （UNAUTHORIZED / TERMINAL / CAPABILITY_UNAVAILABLE / INVALID_STATE / CONFLICT 等）
//               同样先发 accepted 再发 rejected（同一 controlId）。最终结果只看 applied / rejected；
//               delegate_control 的返回也不含 accepted 字段（生效与否看 ok / cancelled / state）。
//   applied   = 指令已生效（steer: 消息已进子代理 inbox；pause: 已 paused 且保活；
//               resume: 已恢复运行；cancel: 取消已结算）；
//   rejected  = 未生效（code 必填）；终态先到 → TERMINAL，不回滚已结算结果。
//   同一 controlId 恰好一条 accepted，随后至多一条 applied 或 rejected。
//   与 state 事件的相对顺序（S3）：成功 cancel 的 applied 先于它触发的终态 background/state(cancelled) 发出；
//   消费方不得先收到该 controlId 的终态 state 再收到 applied。
//   新方向先受理（directionVersion 递增）后，旧方向版本的结果不得结算成功（STALE_DIRECTION）。

export const BACKGROUND_EVENT_TASK_CREATED = "background/task-created" as const;
export const BACKGROUND_EVENT_CONTROL = "background/control" as const;
export const BACKGROUND_EVENT_STATE = "background/state" as const;

export const BACKGROUND_EVENT_TYPES = Object.freeze([
  BACKGROUND_EVENT_TASK_CREATED,
  BACKGROUND_EVENT_CONTROL,
  BACKGROUND_EVENT_STATE,
] as const);

export type BackgroundEventType = (typeof BACKGROUND_EVENT_TYPES)[number];

export type BackgroundTaskOrigin = "delegate" | "delegate_batch";

export interface BackgroundEventBase {
  /** 与 lifecycle v1 同值（1）。 */
  readonly version: typeof COHUB_BACKGROUND_CONTRACT_VERSION;
  readonly protocol: typeof COHUB_BACKGROUND_PROTOCOL;
  readonly type: BackgroundEventType;
  /** 每条事件唯一；重投/重放保持同一 eventId（订阅方幂等去重键）。 */
  readonly eventId: string;
  /** 发布时刻（内核钟，毫秒）。 */
  readonly at: number;
  /** 后台任务稳定标识：提交前生成，跨重试 / 暂停 / 恢复不变。 */
  readonly taskId: string;
  /** 任务归属的 owner 会话（主代理）；owner 释放即走取消通道。 */
  readonly ownerSessionId: string;
  /** jobs.start 返回的原生 job id；task-created 在拿到 jobId 后才发布。 */
  readonly jobId: string;
}

/** 任务创建：后台 job 注册成功（拿到 jobId）后发布一次。 */
export interface BackgroundTaskCreatedEvent extends BackgroundEventBase {
  readonly type: typeof BACKGROUND_EVENT_TASK_CREATED;
  readonly origin: BackgroundTaskOrigin;
  readonly skill: string;
  /** 短标题（不承载完整 prompt）。 */
  readonly title: string;
  readonly rootSessionId?: string;
  readonly parentSessionId: string;
  /** 批次成员 id；单 delegate 省略。 */
  readonly itemId?: string;
  /** 1-based 第几次尝试；创建时恒为 1，重试由 background/state 携带新值。 */
  readonly attempt: number;
  /** 与 delegate/start / delegate/bind / delegate/end 同一 dispatchId。 */
  readonly dispatchId: string;
  /** 方向版本：自 1 起；每条新方向（带新指令的 steer/resume）受理时递增。 */
  readonly directionVersion: number;
}

export const BACKGROUND_CONTROL_STAGES = Object.freeze(["accepted", "applied", "rejected"] as const);
export type BackgroundControlStage = (typeof BACKGROUND_CONTROL_STAGES)[number];

export const BACKGROUND_CONTROL_REJECT_CODES = Object.freeze([
  "CAPABILITY_UNAVAILABLE",
  "INVALID_STATE",
  "TERMINAL",
  "STALE_DIRECTION",
  "UNAUTHORIZED",
  "NOT_FOUND",
  "CONFLICT",
] as const);
export type BackgroundControlRejectCode = (typeof BACKGROUND_CONTROL_REJECT_CODES)[number];

/** 控制指令事件：只记录变更类指令（steer/pause/resume/cancel）；list/status 查询不发事件。 */
export interface BackgroundControlEvent extends BackgroundEventBase {
  readonly type: typeof BACKGROUND_EVENT_CONTROL;
  /** 一条控制指令的唯一标识；accepted / applied / rejected 共用。 */
  readonly controlId: string;
  readonly action: BackgroundControlAction;
  readonly stage: BackgroundControlStage;
  /** 发出指令的主代理会话（权限校验对象）。 */
  readonly actorSessionId: string;
  /** 目标批次成员；省略 = 整任务 / 整批。 */
  readonly itemId?: string;
  readonly attempt?: number;
  readonly dispatchId?: string;
  readonly childSessionId?: string;
  /** 指令生效后的方向版本（仅 steer / 带新指令的 resume 受理后递增；其余省略或沿用）。 */
  readonly directionVersion?: number;
  /** 仅 rejected 时出现。 */
  readonly code?: BackgroundControlRejectCode;
  /** 短说明（不承载 prompt 全文）。 */
  readonly message?: string;
}

export const BACKGROUND_TASK_STATES = Object.freeze([
  "queued",
  "running",
  "interrupting",
  "paused",
  "completed",
  "failed",
  "cancelled",
  "timeout",
  "aborted",
] as const);
export type BackgroundTaskState = (typeof BACKGROUND_TASK_STATES)[number];

export const BACKGROUND_TERMINAL_STATES = Object.freeze(["completed", "failed", "cancelled", "timeout", "aborted"] as const);
export type BackgroundTerminalState = (typeof BACKGROUND_TERMINAL_STATES)[number];

/** 与 delegate/end 的 outcome 同口径（cancelled 不对应 outcome）。 */
export type BackgroundTerminalOutcome = "completed" | "failed" | "timeout" | "aborted";

export const BACKGROUND_STATE_TRANSITIONS: Readonly<Record<BackgroundTaskState, readonly BackgroundTaskState[]>> =
  Object.freeze({
    queued: Object.freeze(["running", "cancelled"] as const),
    running: Object.freeze(["interrupting", "completed", "failed", "timeout", "aborted", "cancelled"] as const),
    // interrupting → running：pause 执行器失败回滚（B1）。
    interrupting: Object.freeze(["running", "paused", "completed", "failed", "timeout", "aborted", "cancelled"] as const),
    paused: Object.freeze(["running", "cancelled"] as const),
    completed: Object.freeze([] as const),
    failed: Object.freeze([] as const),
    cancelled: Object.freeze([] as const),
    timeout: Object.freeze([] as const),
    aborted: Object.freeze([] as const),
  });

/** 后台任务监督状态变更事件（含终态；不替代 delegate/end）。 */
export interface BackgroundStateEvent extends BackgroundEventBase {
  readonly type: typeof BACKGROUND_EVENT_STATE;
  readonly state: BackgroundTaskState;
  readonly previous?: BackgroundTaskState;
  /** 1-based 当前尝试；暂停/恢复不递增。 */
  readonly attempt: number;
  /**
   * 当前尝试的 dispatchId；恢复保留原值。
   * 可省略（S7）：任务在派发绑定之前就被取消（bindJob 后、bindAttempt 前）时没有真实 dispatchId，
   * 此时终态事件以 `taskId`（+ jobId）关联，**绝不伪造** dispatchId。
   */
  readonly dispatchId?: string;
  readonly directionVersion: number;
  readonly itemId?: string;
  readonly childSessionId?: string;
  /** 原生子代理运行 id（可得时）。 */
  readonly runId?: string;
  /** 仅终态 completed/failed/timeout/aborted 出现，且等于 state。 */
  readonly outcome?: BackgroundTerminalOutcome;
  readonly stopReason?: string;
  /** 短机器原因（如 pause-requested / control-cancel / owner-released / residency-expired）。 */
  readonly reason?: string;
}

export type CohubBackgroundEvent = BackgroundTaskCreatedEvent | BackgroundControlEvent | BackgroundStateEvent;

export interface CohubBackgroundEventMap {
  "background/task-created": BackgroundTaskCreatedEvent;
  "background/control": BackgroundControlEvent;
  "background/state": BackgroundStateEvent;
}

/** 每类事件的必填字段（冻结元数据；与 validateBackgroundEvent 的必填检查一致）。 */
export const BACKGROUND_EVENT_REQUIRED_FIELDS: Readonly<Record<BackgroundEventType, readonly string[]>> = Object.freeze({
  "background/task-created": Object.freeze([
    "version",
    "protocol",
    "type",
    "eventId",
    "at",
    "taskId",
    "ownerSessionId",
    "jobId",
    "origin",
    "skill",
    "title",
    "parentSessionId",
    "attempt",
    "dispatchId",
    "directionVersion",
  ] as const),
  "background/control": Object.freeze([
    "version",
    "protocol",
    "type",
    "eventId",
    "at",
    "taskId",
    "ownerSessionId",
    "jobId",
    "controlId",
    "action",
    "stage",
    "actorSessionId",
  ] as const),
  "background/state": Object.freeze([
    "version",
    "protocol",
    "type",
    "eventId",
    "at",
    "taskId",
    "ownerSessionId",
    "jobId",
    "state",
    "attempt",
    "directionVersion",
  ] as const),
});

/** 状态机转移是否合法（未知状态一律 false，不抛异常）。 */
export function isBackgroundStateTransition(from: BackgroundTaskState, to: BackgroundTaskState): boolean {
  const allowed = BACKGROUND_STATE_TRANSITIONS[from];
  if (allowed === undefined) return false;
  return allowed.includes(to);
}

/** 是否终态（未知值一律 false）。 */
export function isBackgroundTerminalState(state: BackgroundTaskState): boolean {
  return (BACKGROUND_TERMINAL_STATES as readonly string[]).includes(state);
}

export type BackgroundEventValidation =
  | { readonly ok: true; readonly event: CohubBackgroundEvent }
  | { readonly ok: false; readonly errors: readonly string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  try {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

function readField(record: Record<string, unknown>, key: string): unknown {
  try {
    return Reflect.get(record, key);
  } catch {
    return undefined;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function includes<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

function isAbsent(value: unknown): boolean {
  return value === undefined;
}

function checkOptionalString(record: Record<string, unknown>, key: string, errors: string[], allowEmpty = false): void {
  const value = readField(record, key);
  if (value === undefined) return;
  if (typeof value !== "string") {
    errors.push(key + " 必须是字符串");
  } else if (!allowEmpty && value.length === 0) {
    errors.push(key + " 必须是非空字符串");
  }
}

function checkOptionalPositiveInteger(record: Record<string, unknown>, key: string, errors: string[]): void {
  const value = readField(record, key);
  if (value === undefined) return;
  if (!isPositiveInteger(value)) errors.push(key + " 必须是 >= 1 的整数");
}

const BACKGROUND_ORIGINS: readonly BackgroundTaskOrigin[] = Object.freeze(["delegate", "delegate_batch"] as const);
const BACKGROUND_OUTCOMES: readonly BackgroundTerminalOutcome[] = Object.freeze([
  "completed",
  "failed",
  "timeout",
  "aborted",
] as const);

function validateCreated(record: Record<string, unknown>, errors: string[]): void {
  const origin = readField(record, "origin");
  if (!includes(BACKGROUND_ORIGINS, origin)) errors.push("origin 必须是 delegate / delegate_batch 之一");
  for (const key of ["skill", "title", "parentSessionId", "dispatchId"] as const) {
    if (!isNonEmptyString(readField(record, key))) errors.push(key + " 必须是非空字符串");
  }
  checkOptionalString(record, "rootSessionId", errors);
  checkOptionalString(record, "itemId", errors);
  if (!isPositiveInteger(readField(record, "attempt"))) errors.push("attempt 必须是 >= 1 的整数");
  if (!isPositiveInteger(readField(record, "directionVersion"))) errors.push("directionVersion 必须是 >= 1 的整数");
}

function validateControl(record: Record<string, unknown>, errors: string[]): void {
  for (const key of ["controlId", "actorSessionId"] as const) {
    if (!isNonEmptyString(readField(record, key))) errors.push(key + " 必须是非空字符串");
  }
  const action = readField(record, "action");
  if (!includes(BACKGROUND_CONTROL_ACTIONS, action)) errors.push("action 必须是 steer / pause / resume / cancel 之一");
  const stage = readField(record, "stage");
  if (!includes(BACKGROUND_CONTROL_STAGES, stage)) errors.push("stage 必须是 accepted / applied / rejected 之一");
  const code = readField(record, "code");
  if (stage === "rejected") {
    if (!includes(BACKGROUND_CONTROL_REJECT_CODES, code)) {
      errors.push("rejected 事件必须带合法 code（" + BACKGROUND_CONTROL_REJECT_CODES.join(" / ") + "）");
    }
  } else if (code !== undefined) {
    errors.push("code 只允许出现在 stage=rejected 的事件上");
  }
  checkOptionalString(record, "itemId", errors);
  checkOptionalPositiveInteger(record, "attempt", errors);
  checkOptionalString(record, "dispatchId", errors);
  checkOptionalString(record, "childSessionId", errors);
  checkOptionalPositiveInteger(record, "directionVersion", errors);
  checkOptionalString(record, "message", errors, true);
}

function validateState(record: Record<string, unknown>, errors: string[]): void {
  const state = readField(record, "state");
  if (!includes(BACKGROUND_TASK_STATES, state)) {
    errors.push("state 必须是 " + BACKGROUND_TASK_STATES.join(" / ") + " 之一");
  }
  const previous = readField(record, "previous");
  if (previous !== undefined) {
    if (!includes(BACKGROUND_TASK_STATES, previous)) {
      errors.push("previous 必须是合法 BackgroundTaskState");
    } else if (includes(BACKGROUND_TASK_STATES, state) && !isBackgroundStateTransition(previous, state)) {
      errors.push("非法状态转移：" + previous + " → " + state);
    }
  }
  if (!isPositiveInteger(readField(record, "attempt"))) errors.push("attempt 必须是 >= 1 的整数");
  // S7：dispatchId 可省略，但只允许「未派发即取消的 cancelled 终态」（以 taskId 关联）；
  // 出现时必须是 非空字符串。
  const dispatchId = readField(record, "dispatchId");
  if (dispatchId === undefined) {
    if (state !== "cancelled") {
      errors.push("dispatchId 缺失：只有 cancelled 终态事件允许省略 dispatchId（未派发即取消，以 taskId 关联）");
    }
  } else if (!isNonEmptyString(dispatchId)) {
    errors.push("dispatchId 必须是非空字符串");
  }
  if (!isPositiveInteger(readField(record, "directionVersion"))) errors.push("directionVersion 必须是 >= 1 的整数");
  checkOptionalString(record, "itemId", errors);
  checkOptionalString(record, "childSessionId", errors);
  checkOptionalString(record, "runId", errors);
  const outcome = readField(record, "outcome");
  if (includes(BACKGROUND_OUTCOMES, state)) {
    if (outcome !== state) errors.push("终态 " + state + " 的 outcome 必须等于 state");
  } else if (outcome !== undefined) {
    errors.push("outcome 只允许出现在 completed / failed / timeout / aborted 终态事件上");
  }
  checkOptionalString(record, "stopReason", errors, true);
  checkOptionalString(record, "reason", errors, true);
}

/**
 * 校验一条后台事件是否符合冻结契约（结构 + 枚举 + 状态转移）。
 * 绝不抛异常：非法输入返回 `{ok:false, errors}`。
 */
export function validateBackgroundEvent(value: unknown): BackgroundEventValidation {
  const errors: string[] = [];
  try {
    if (!isRecord(value)) {
      return Object.freeze({ ok: false as const, errors: Object.freeze(["事件必须是普通对象"]) });
    }
    const type = readField(value, "type");
    if (!includes(BACKGROUND_EVENT_TYPES, type)) {
      return Object.freeze({
        ok: false as const,
        errors: Object.freeze(["type 必须是 " + BACKGROUND_EVENT_TYPES.join(" / ") + " 之一"]),
      });
    }
    for (const field of BACKGROUND_EVENT_REQUIRED_FIELDS[type]) {
      if (readField(value, field) === undefined) errors.push("缺少必填字段 " + field);
    }
    if (readField(value, "version") !== COHUB_BACKGROUND_CONTRACT_VERSION) {
      errors.push("version 必须等于 " + String(COHUB_BACKGROUND_CONTRACT_VERSION));
    }
    if (readField(value, "protocol") !== COHUB_BACKGROUND_PROTOCOL) {
      errors.push("protocol 必须等于 " + COHUB_BACKGROUND_PROTOCOL);
    }
    for (const field of ["eventId", "taskId", "ownerSessionId", "jobId"] as const) {
      if (!isNonEmptyString(readField(value, field))) errors.push(field + " 必须是非空字符串");
    }
    const at = readField(value, "at");
    if (typeof at !== "number" || !Number.isFinite(at)) errors.push("at 必须是有限数字");
    if (type === BACKGROUND_EVENT_TASK_CREATED) validateCreated(value, errors);
    else if (type === BACKGROUND_EVENT_CONTROL) validateControl(value, errors);
    else validateState(value, errors);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return Object.freeze({ ok: false as const, errors: Object.freeze(["事件校验异常：" + detail]) });
  }
  if (errors.length > 0) return Object.freeze({ ok: false as const, errors: Object.freeze(errors) });
  return Object.freeze({ ok: true as const, event: value as unknown as CohubBackgroundEvent });
}
