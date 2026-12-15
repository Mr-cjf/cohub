// dsh-port/src/lead-guard.ts
// 主代理（lead）工具面兜底：把「纯调度」从 persona 软约束升级为 scope 级硬边界。
//
// 背景（本文件要解决的问题）：
//   preset 的硬隔离只覆盖 preset **自己挂**的插件行。主代理 preset（co-orchestrator /
//   cohub-team-*）故意不挂 tool-fs / tool-fs-search / tool-pwsh / tool-bash，于是主代理
//   看不到 read / write / edit / grep / glob / shell —— 只要它真的在挂载时**没有**从别处
//   继承到这些工具行。而「继承」在 DSH 里是常态：
//     · `tools` 是 host 单例，加载器可以在 host 层（cordis.patch.yml / 部署默认组合）挂
//       tool-fs，此时该工具进的是 **global 层**，任何 agent 的 view() 都能看到它；
//     · 部署方为了让某些会话能干活，常给「部署默认 persona」挂全套执行行，主代理一旦
//       收敛到那条默认组合就一并继承；
//     · 旧安装里残留的执行类插件行同理；
//     · MCP / 侧栏 / 浏览器这类插件是**运行期**注册的（连了 MCP server 才有工具），
//       枚举式的「执行工具黑名单」永远追不上它们。
//   一旦发生，persona 里那句「禁止亲自操作文件」就只剩劝告，长会话里模型迟早会自己 read
//   一次、grep 一次、跑一次测试 —— 这正是本文件要堵住的洞。
//
// 做法（三层，从强到弱）：
//   ① **白名单减法**（主手段）：在 `agent/created` 时对该 agent 自己的 scope 下发
//      `tools.restrict({ allow: LEAD_SCHEDULER_TOOL_ALLOW })`。
//      `ToolLayer.admits()` 的语义是「不在 allow 里就不可见」（dsh-tools lib/index.js:392-395），
//      于是**所有**非调度工具——标准执行工具、迟注册的 MCP、侧栏 / 浏览器 / office 之类——
//      一次性全部消失，既不需要维护黑名单，也不会因为「名单没跟上新插件」而漏裁。
//      白名单是**精确名字**：绝不写 `cohub_*` / `mcp__*` 这类宽泛通配（那等于把执行工具
//      又放回来）。
//   ② **dispatch 期守卫**（兜底）：`view()` 里 own 层（`own.tools`）无条件进 visible、不进
//      restrictableNames（dsh-tools lib/index.js:477-508），所以**注册在 agent 自己那一层**
//      的工具无法被 restrict 隐藏 schema。这类工具改用 `tools.guard()` 在 dispatch 前拒绝
//      （pipeline 在 pre-execute 之后、真正执行之前调 `checkGuards()`：
//      dsh-tools lib/pipeline.js:402）。语义上仍是「执行不了」，只是模型先看到一次 schema。
//      正常部署里 agent 层不该有工具；这一层是防漏，不是常规路径。
//   ③ **身份判定**：只有「纯调度主代理」才施加 ①②（见 {@link isLeadPresetId}）；子代理
//      用 {@link isSubagentSession} 的 origin / delegationDepth 判据绕开，**不看
//      `parentSession`**（普通 fork 会话也有父会话血缘，但它不是子代理，不能因此漏裁）。
//
// **不泄漏到子代理**：agent scope 由 dsh-agent-loop 用 `createScope(loopCtx, this)` 铸造
// （无 parent，dsh-agent-loop lib/index.js:552）→ 每个 agent 的 scope 链是独立根；子代理
// scope 不是主代理 scope 的子节点，其链上只有 preset generation scope
// （dsh-agent-preset-registry lib/index.js:684-696 的 `parent: generation.key`）。restrict /
// guard 都追加在 agent 自己那层，故对子代理零影响。

import { parseRestrictableNames } from "./delegate.ts";
import { isSubagentSession, readComposedPresetId } from "./graphify-tools.ts";
import type { CustomRoleConfig, RoleOverride, TeamConfig } from "./roles.ts";
import { isDispatchOnlyPresetId, PRIMARY_AGENT_ROLE } from "./roles.ts";

/**
 * 主代理**额外显式拒绝**的传输工具名（诊断 / 回归断言用，永远不在白名单里）。
 *
 * `run_code` 是 PTC 模式的传输通道（dsh-tools shared 里的 RUN_CODE_NAME，reserved，不可被
 * restrict 命名）。纯调度主代理**必须连它一起拒绝**：
 *   · 当前宿主 dsh-ptc-runtime-node 的运行时支持 `await import(...)`，于是 run_code 里的
 *     TypeScript 可以直接 `await import("node:fs/promises")` / `await import("node:child_process")`
 *     读写文件、跑命令；
 *   · 这种能力**不经过 tools 层**：`tools.restrict()` 只裁工具 schema，`tools.guard()` 只在
 *     `tools/pre-execute` 之后裁决「工具调用」，两者都够不到传输通道内部的 JS / Node API；
 *   · 所以把 run_code 当「调度传输」放行 = 把整条执行后门留在主代理手里。
 *
 * 派发能力不受影响：主代理用原生 `delegate` / `delegate_batch`（以及 subagent / workflow）
 * 委派，不需要 run_code。若将来要放开，必须先在本仓核实宿主提供**无 Node API** 的受限
 * runtime（例如禁止 `import` 的沙箱 worker），否则不得放行。
 */
export const LEAD_DENIED_TRANSPORT_TOOL_NAMES: readonly string[] = ["run_code"];

const DENIED_TRANSPORT_TOOL_SET: ReadonlySet<string> = new Set(LEAD_DENIED_TRANSPORT_TOOL_NAMES);

/**
 * 纯调度主代理**不得亲自联网**的工具名（精确名字，不是通配）。
 *
 * 这两个工具曾经在白名单里（理由是「只读检索不算执行」），但那是把「查事实」和「编排」混为一谈：
 *   · 主代理一旦自己 web_search / web_fetch，就等于在会话里直接产出事实结论 —— 没有经过
 *     co-librarian 的来源甄别、没有引用链接、也不进入任何可复核的委派记录；
 *   · 编排体系的边界是「主代理只调度，事实由专职代理产出」，联网恰恰是 co-librarian 的本职
 *     （它持有 web_search / web_fetch 与来源链接纪律）；
 *   · 与 run_code 同理，restrict 的白名单减法一旦放行就再无二次裁决点，故必须在白名单里删掉。
 *
 * 保留 co-librarian 的联网能力：本清单只约束**主代理自己的** scope，子代理 scope 是独立根
 * （见文件头「不泄漏到子代理」），co-librarian 的 preset 不受影响。
 */
export const LEAD_DENIED_WEB_TOOL_NAMES: readonly string[] = ["web_search", "web_fetch"];

const DENIED_WEB_TOOL_SET: ReadonlySet<string> = new Set(LEAD_DENIED_WEB_TOOL_NAMES);

/**
 * 纯调度主代理**不得亲自检索历史会话**的工具名（精确名字，不是通配）。
 *
 * 这五个工具（`session_search` / `session_event_search` / `session_event_read` /
 * `session_event_trace` / `session_trace`）曾经在白名单里（理由是「读本机会话库、不碰文件系统」），
 * 但那把「只读」当成了「允许」：
 *   · 它们是**证据生产工具**：直接查会话库会得到未经甄别、没有 path:line 锚点、也不进任何
 *     委派记录的零散历史，主代理据此下结论就等于自己「查事实」，与 run_code / web_* 同一个洞；
 *   · 纯编排的边界是「主代理只调度，事实由专职代理产出」。历史会话同样是证据源，交只读专职代理
 *     （co-explorer 的 grep/glob + 会话排查）产出结论，需要落盘改动才升级到 co-fixer；
 *   · 白名单减法一旦放行就再无二次裁决点（restrict 只看 allow 集合），故必须从白名单删掉并
 *     在这里显式登记，让 dispatch 守卫也拒（own 层 / 存量 / 切换窗口同样生效）。
 *
 * 子代理不受影响：子代理 scope 是独立根（见文件头「不泄漏到子代理」），它们自己的 preset 决定
 * 各自能看哪些工具。
 */
export const LEAD_DENIED_SESSION_TOOL_NAMES: readonly string[] = [
  "session_search",
  "session_event_search",
  "session_event_read",
  "session_event_trace",
  "session_trace",
];

const DENIED_SESSION_TOOL_SET: ReadonlySet<string> = new Set(LEAD_DENIED_SESSION_TOOL_NAMES);

/**
 * 纯调度主代理**允许**持有的工具（精确白名单，`tools.restrict({ allow })` 的唯一输入）。
 *
 * 分组说明（每一组都必须能在「不亲自操作」的前提下完成调度）：
 *   · 委派面：delegate / delegate_batch（cohub 派发）、council_session（多模型共识）、
 *     subagent / subagent_fork / workflow / ralph（宿主原生编排）；
 *   · 子代理控制：list_agents / send_message / wait_agent / interrupt_agent /
 *     list_subagent_models；
 *   · 任务与目标：Timeline 五个任务工具、todo_write、create_goal / get_goal / update_goal、
 *     present（交付物呈现）；
 *   · 后台作业：job_list / job_output / job_kill；
 *   · 用户交互与技能：ask_user_question、skill；
 *   · **联网检索不放行**：web_search / web_fetch 已从白名单移除（见
 *     {@link LEAD_DENIED_WEB_TOOL_NAMES}）。主代理亲自联网＝自己「查事实」，与「只编排不操作」
 *     的边界冲突；查事实统一委派 co-librarian（它持有 web_search / web_fetch）；
 *   · **历史会话检索同样不放行**：session_search / session_event_search / session_event_read /
 *     session_event_trace / session_trace 已从白名单移除（见
 *     {@link LEAD_DENIED_SESSION_TOOL_NAMES}）。它们是证据生产工具而不是调度能力——
 *     只读排查统一委派 co-explorer，确认需要写入才升级 co-fixer；
 *   · 团队任务板：team_task_*（多人协作时写的是任务条目，不是代码）；
 *   · 只读诊断：cordis_inspect_*。
 *
 * 明确**不在**白名单里的（= 会被裁掉）：read / write / edit / apply_patch / read_image /
 * str_replace_editor / glob / grep / bash / pwsh / terminal_* / create_worktree /
 * office_* / working_directory / load_workspace_dependencies、session_*（历史会话检索）、
 * web_search / web_fetch，以及所有 `mcp__*`、`browser_*`、侧栏类运行期工具。
 *
 * 注意 **不要**把 "run_code" 写进来：`restrict()` 对 reserved 传输名是 loud 报错
 * （dsh-tools lib/index.js:463）；更重要的是它**不在放行集合里**——PTC runtime 支持
 * `await import(...)`，可以直连 node:fs / node:child_process，工具白名单与 dispatch 守卫
 * 都管不到传输通道内部（原因见 {@link LEAD_DENIED_TRANSPORT_TOOL_NAMES}）。
 * `isSchedulerToolName("run_code")` 一律 false，所以即使有人把它加进白名单，dispatch
 * 守卫仍会拒绝。
 */
export const LEAD_SCHEDULER_TOOL_ALLOW: readonly string[] = [
  // cohub 委派面（host 层注册，对本 agent 是 global 层，可裁可留）
  "delegate",
  "delegate_batch",
  "council_session",
  // 宿主原生编排（preset 已挂 workflow）
  //
  // T3 包B：**不含** subagent / subagent_fork。宿主 dsh-tool-subagent 的模型参数 agent_preset
  // 只有在 preset 行配置 allowedAgentPresets 时才启用；纯调度 lead-only 组合没有配置，
  // 模型省略该参数 → 宿主按「继承父当前 preset」复制父组合。纯调度父没有执行工具可继承，
  // 派出的子代理是空壳（连 read 都没有），所以这两个精确创建入口既不在 preset 里注册，
  // 也不在白名单里放行（见 {@link NATIVE_SPAWN_TOOL_SET}）。
  "workflow",
  "ralph",
  // 子代理控制
  "list_agents",
  "send_message",
  "wait_agent",
  "interrupt_agent",
  "list_subagent_models",
  // 任务 / 目标 / 交付物
  // Timeline 由宿主提供，是否同时展示旧版 Todo 仍由宿主的 allowTodo 决定。
  "timeline_tree",
  "timeline_tasks",
  "timeline_read",
  "timeline_pull",
  "timeline_reply",
  "todo_write",
  "create_goal",
  "get_goal",
  "update_goal",
  "present",
  // 后台作业
  "job_list",
  "job_output",
  "job_kill",
  // 用户交互与技能
  "ask_user_question",
  "skill",
  // 上下文压缩 / 历史检索（billion-context：压缩、解压、检索；不碰文件系统命令）
  "compress",
  "decompress",
  "search_context",
  "acp_status",
  "acp_cache",
  // 团队任务板
  "team_task_create",
  "team_task_list",
  "team_task_get",
  "team_task_update",
  // 只读诊断
  "cordis_inspect_list",
  "cordis_inspect_query",
];

const SCHEDULER_TOOL_ALLOW_SET: ReadonlySet<string> = new Set(LEAD_SCHEDULER_TOOL_ALLOW);

/**
 * 该工具名是否属于「主代理可执行」的调度白名单。
 *
 * 白名单是**精确名字集合**，不含任何通配；`run_code` 这类传输通道显式拒之门外
 * （{@link LEAD_DENIED_TRANSPORT_TOOL_NAMES}），所以这里是 false —— 主代理要干活只能委派。
 */
export function isSchedulerToolName(name: string): boolean {
  const trimmed = (name ?? "").trim();
  if (trimmed.length === 0) return false;
  if (DENIED_TRANSPORT_TOOL_SET.has(trimmed)) return false;
  if (DENIED_WEB_TOOL_SET.has(trimmed)) return false;
  if (DENIED_SESSION_TOOL_SET.has(trimmed)) return false;
  return SCHEDULER_TOOL_ALLOW_SET.has(trimmed);
}

/**
 * 纯调度 scope 里**不得使用**的宿主原生创建入口（精确名字，不含通配）。
 *
 * 宿主 `dsh-tool-subagent` 的模型参数是 `agent_preset`，且只有在 preset 行配置
 * `allowedAgentPresets` 时才启用（app.asar 内 lib/types/preset-selection.js 的
 * `resolve(request)`：`request.agent_preset === undefined` → 返回 `this.config.agentPreset`，
 * 即落回父组合）。本包两套纯调度组合（presets/co-orchestrator 与 lead-only 团队 preset）
 * 都没有配置 allowedAgentPresets → 模型无法显式指定独立 preset，派出的是空壳子代理。
 */
const NATIVE_SPAWN_TOOL_SET: ReadonlySet<string> = new Set(["subagent", "subagent_fork"]);

/** dispatch 拒绝文案（传输通道 / 联网 / 历史会话各自说明原因与替代路径，避免模型以为「换个名字就能跑」） */
export function leadDenyReason(name: string): string {
  // 与 isSchedulerToolName 同一口径先归一化：否则 " session_search " 会漏到通用文案，
  // 模型看到「不在调度白名单内」就不知道真正该派谁。
  const tool = (name ?? "").trim();
  if (NATIVE_SPAWN_TOOL_SET.has(tool)) {
    return "cohub: 纯调度主代理不得使用原生 \"" + tool + "\" 创建子代理"
      + "（该工具在本组合里未启用 agent_preset 模型参数，省略就会继承你这个纯调度组合，派出的子代理没有执行工具）。"
      + "要派活请用 delegate({ skill, prompt }) 或 delegate_batch —— 它们会给子代理显式独立预设。";
  }
  if (DENIED_WEB_TOOL_SET.has(tool)) {
    return "cohub: 纯调度主代理不得亲自联网 \"" + tool + "\""
      + "（联网查事实是 co-librarian 的本职，主代理只负责编排，避免绕过来源甄别与引用纪律）。"
      + "要查官方文档 / API / GitHub / 网页原文请委派：delegate({ skill: \"co-librarian\", prompt })"
      + "（可配合 delegate_batch 并行多路）；要本地改动请委派 co-explorer / co-fixer。";
  }
  if (DENIED_SESSION_TOOL_SET.has(tool)) {
    return "cohub: 纯调度主代理不得亲自检索历史会话 \"" + tool + "\""
      + "（会话历史是证据源，和 files / web 一样：只读排查统一委派 co-explorer，"
      + "确认需要落盘改动才升级 co-fixer——主代理只编排，避免产出未经甄别的零散历史结论）。"
      + "要查历史 / 配置证据请委派：delegate({ skill: \"co-explorer\", prompt })"
      + "（只读；它的 preset 若没挂会话工具，让它如实回报「证据不可得」；可配合 delegate_batch 并行多路）；"
      + "需要写入再派 co-fixer。";
  }
  if (DENIED_TRANSPORT_TOOL_SET.has(tool)) {
    return "cohub: 纯调度主代理不得使用 \"" + tool + "\" 传输通道"
      + "（该运行时支持 await import，可直接加载 node:fs / node:child_process，绕过工具白名单）。"
      + "要事实 / 要改动请走委派：delegate({ skill, prompt }) 或 delegate_batch。";
  }
  return "cohub: 纯调度主代理不得执行 \"" + tool + "\"（不在调度白名单内）。"
    + "要事实 / 要改动请走委派：delegate({ skill, prompt }) 或 delegate_batch。";
}

/**
 * 纯调度主代理**应当被屏蔽**的执行类工具名（历史黑名单，现仅作诊断 / 回归断言的样例集）。
 *
 * 从 0.13.26 起真实拦截改由 {@link LEAD_SCHEDULER_TOOL_ALLOW} 白名单完成——黑名单永远追
 * 不上运行期注册的 MCP / 侧栏 / 浏览器工具，这正是旧实现漏裁的根因。本清单保留两个用途：
 *   ① 测试断言「白名单与黑名单无交集」（防止有人手滑把 read 加回白名单）；
 *   ② 诊断日志里点出「本 scope 实际裁掉了哪些已知执行工具」。
 *
 * 名字以宿主实际注册为准（app.asar 内的 dsh-tool-fs / -fs-search / -bash / -pwsh /
 * -str-replace-editor / -terminal / -office / -working-directory / -workspace-dependencies）。
 */
export const LEAD_EXEC_TOOL_DENY: readonly string[] = [
  // 文件读写（dsh-tool-fs）
  "read",
  "write",
  "edit",
  "apply_patch",
  "read_image",
  // 字符串替换编辑器（dsh-tool-str-replace-editor）
  "str_replace_editor",
  // 文件搜索（dsh-tool-fs-search）
  "glob",
  "grep",
  // Shell（dsh-tool-bash / dsh-tool-pwsh，按平台互斥挂载）
  "bash",
  "pwsh",
  // 终端会话（dsh-tool-terminal）
  "terminal_open",
  "terminal_send",
  "terminal_read",
  "terminal_signal",
  "terminal_close",
  "terminal_list",
  // 工作树（会写磁盘）
  "create_worktree",
  // 文档生成 / 依赖探测 / 工作目录切换（都会写盘或改变执行上下文）
  "office_render",
  "office_convert",
  "office_recalculate",
  "load_workspace_dependencies",
  "working_directory",
  // 联网检索（不是「执行」，但主代理同样不得亲自做——查事实是 co-librarian 的本职）
  "web_search",
  "web_fetch",
  // 历史会话检索（同样不是「执行」，但证据生产统一走委派：只读排查 co-explorer → 写入 co-fixer）
  "session_search",
  "session_event_search",
  "session_event_read",
  "session_event_trace",
  "session_trace",
];

/** 判定所需的配置快照（每次新 agent 创建时现取，支持设置页热改） */
export interface LeadGuardSnapshot {
  readonly teams?: readonly TeamConfig[];
  readonly customRoles?: readonly CustomRoleConfig[];
  readonly roleOverrides?: readonly RoleOverride[];
}

/**
 * 该 preset id 是否「纯调度主代理」。
 *
 * 命中路径（与运行时人格、团队限员同源）：
 *   ① **用户团队显式占用该 preset id**（`teams[].presetId`）→ 以该团队实际队长为准
 *      （用户可接管 `co-orchestrator`：team-presets.ts「id 冲突时用户优先」+ resolveSessionTeam
 *      「用户团队优先」）。执行型队长接管时本函数返回 false —— 它是实施者，不该被裁执行工具；
 *   ② `co-orchestrator`（{@link PRIMARY_AGENT_ROLE}）且无用户团队占用 —— 内置主调度者 preset；
 *      内置 dev 团队复用 `presetId: "co-orchestrator"` 属包内数据、不算用户覆盖，仍走这里；
 *   ③ 其它团队预设（`cohub-team-<id>` 或团队自定义 `presetId`）且该团队的队长 kind 为 `lead`。
 *
 * 判定为 false 的情形（**故意不裁**）：
 *   · presetId 为空 —— 拿不到 preset 身份（旧宿主 / preset-free 组合），无法判定，按通用
 *     编码代理对待（它不是「纯调度」，不该被剥夺执行工具）；
 *   · 执行型队长的团队（`lead` 回退到 co-fixer 之类的 member）—— 这个队长要自己干活；
 *   · 任意子代理档位 preset（`cohub-subagent-*`）与官方 code preset。
 */
export function isLeadPresetId(presetId: string, snapshot: LeadGuardSnapshot = {}): boolean {
  // 判定实现下沉到 roles.ts（isDispatchOnlyPresetId）：delegate 的「子代理隐式继承父 preset」
  // 判定必须与这里同源，而 lead-guard 依赖 delegate（parseRestrictableNames），delegate 不能
  // 反向 import 本文件（循环导入）。签名与语义保持逐字不变。
  return isDispatchOnlyPresetId(presetId, snapshot);
}

/** 兜底施加失败的硬错误（fail-closed 判定，不依赖 instanceof） */
export class LeadToolGuardError extends Error {
  readonly code = LEAD_GUARD_CODE;
  constructor(message: string) {
    super(message);
    this.name = "LeadToolGuardError";
  }
}

const LEAD_GUARD_CODE = "cohub/lead-guard";

/** 是否是「主代理工具面兜底未能施加」的硬失败 */
export function isLeadToolGuardError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === LEAD_GUARD_CODE;
}

/**
 * 已施加工具面边界的 agent 台账：`agent → 撤销器`。
 *
 * 用 Map 而不是 WeakSet/WeakMap 的两个理由：
 *   ① **必须能撤销**：`tools.restrict()` 与 `tools.guard()` 都返回 disposer
 *      （宿主 dsh-tools lib/index.js:467 `layers.effect(...)`、:650 `this.guards.effect(...)`），
 *      换 preset（纯调度→执行型）、卸载插件时必须把旧限制摘掉，否则执行型代理被误裁。
 *   ② **必须能遍历**：插件卸载要撤销所有存量 agent 的限制，WeakMap 不可枚举。
 * 生命周期由 {@link installLeadToolGuard} 的卸载函数兜底清空；agent 自己的 scope 销毁时
 * 宿主也会回收其 layer，这里只保证插件侧不再持有引用。
 */
interface LeadGuardRecord {
  /** `tools.restrict({ allow })` 的撤销器（撤销后继承层工具恢复可见） */
  restrictDisposer?: unknown;
  /** `tools.guard(fn)` 的撤销器（撤销后 own 层工具恢复可执行） */
  guardDisposer?: unknown;
  /** 本 agent 的 dispatch 守卫是否已挂（disposer 可能是 undefined，不能拿它当幂等判据） */
  guardInstalled?: boolean;
}

const appliedGuards = new Map<object, LeadGuardRecord>();

/** disposer 兼容：函数 / `{ dispose() }` / `[Symbol.dispose]`（cordis effect 返回函数）。 */
function disposeQuietly(disposer: unknown): void {
  if (typeof disposer === "function") {
    try { disposer(); } catch { /* 撤销失败不阻断其余撤销 */ }
    return;
  }
  if (typeof disposer !== "object" || disposer === null) return;
  for (const key of ["dispose", Symbol.dispose] as const) {
    const method: unknown = Reflect.get(disposer, key);
    if (typeof method !== "function") continue;
    try { Reflect.apply(method, disposer, []); } catch { /* 同上 */ }
    return;
  }
}

/**
 * 给一个 agent 挂 dispatch 期守卫：不在白名单里的工具一律拒绝执行。
 *
 * 为什么还需要它：`restrict()` 只裁**继承层**（global + 祖先层），agent 自己那层注册的
 * 工具无条件留在 `visible` 里（dsh-tools lib/index.js:497-501），schema 无法物理隐藏。
 * 这类工具（正常部署里不该有）用 guard 在真正执行前拦下：pipeline 先跑 `tools/pre-execute`，
 * 再在 `decision.kind === "allow"` 时调 `this.tools.checkGuards(exec)`
 * （dsh-tools lib/pipeline.js:386、:402），返回字符串即被当作拒绝原因渲染成错误结果。
 *
 * 幂等：同一个 agent 只挂一份（台账 `guardInstalled` 判据），撤销器记进台账，
 * 换 preset / 卸载插件时由 {@link revokeLeadToolRestriction} 摘掉。
 *
 * @param tools - `agent.ctx.tools`（scoped 服务实例）。
 * @param record - 该 agent 的台账条目（守卫 disposer 记在这里）。
 * @param logger - 可选 logger。
 */
function installDispatchGuard(tools: any, record: LeadGuardRecord, logger?: any): void {
  if (typeof tools.guard !== "function") {
    logger?.warn?.(
      "cohub: 宿主 tools 服务没有 guard()，主代理工具面只做了 restrict 白名单（own 层工具无法在 dispatch 期兜底）",
    );
    return;
  }
  if (record.guardInstalled === true) return;
  try {
    record.guardDisposer = tools.guard((exec: any) => {
      const name = typeof exec?.name === "string" ? exec.name : "";
      if (name.length === 0) return undefined;
      if (isSchedulerToolName(name)) return undefined;
      return leadDenyReason(name);
    });
    record.guardInstalled = true;
  } catch (error) {
    // guard 挂不上不阻断创建：restrict 白名单已在（继承层已裁），own 层本身不该有工具
    logger?.warn?.("cohub: 主代理 dispatch 守卫挂载失败（restrict 白名单仍生效）：" + describeFailure(error));
  }
}

/**
 * 对**一个主代理 agent** 施加工具面硬边界（restrict 白名单 + dispatch 守卫）。
 *
 * 自愈重试（与 delegate.ts 的 applyChildToolFilterDirectly 同一套）：restrict() 对未知名字
 * 报告未知工具（精简部署里可能没挂某些白名单插件）。从错误文本解析本 scope 的
 * 可裁清单（0.2 的 global tools 或 0.3 的 inherited tools），取交集后重试一次。
 *
 * ⚠️ 交集为空时**必须仍下发 `{ allow: [] }`**，不能像黑名单那样「视作已达成直接返回」：
 * allow 是白名单，空交集意味着「白名单工具一个都没有」，此时若不下发 restrict，继承层里的
 * read / bash 会**全部保留**，正好是最坏结果。`{ allow: [] }` 是合法调用（unknown 为空数组，
 * 不会命中 no-op 检查），语义是继承层全裁。
 *
 * **fail-closed**：拿不到 tools 服务 / restrict 被拒且无法自愈 → 抛
 * {@link LeadToolGuardError}。`agent/created` 是 serial 事件（dsh-agent lib/index.js:698-714），
 * listener 抛错会让 agent 创建失败 —— 这正是要的语义：宁可不建这个主代理，也不要建出一个
 * 能在长会话里绕过委派自己改代码 / 跑测试的「纯调度」代理。
 *
 * @param agent - 刚创建的主代理（payload.agent）。
 * @param logger - 可选 logger（warn 记录自愈过程）。
 */
export function applyLeadToolRestriction(agent: any, logger?: any): void {
  const key: object | undefined = agent !== null && typeof agent === "object" ? (agent as object) : undefined;
  // 幂等：同一 agent 重复施加（重复 agent/created、sync 已施加）不叠加 layer / 守卫
  if (key !== undefined && appliedGuards.has(key)) return;
  let tools: any;
  try {
    tools = agent?.ctx?.tools;
  } catch {
    tools = undefined;
  }
  if (tools === undefined || typeof tools.restrict !== "function") {
    throw new LeadToolGuardError(
      "cohub: 主代理工具面兜底未能施加（agent.ctx 上取不到 tools 服务），已 fail-closed 终止该主代理创建："
      + "纯调度主代理若继承到执行工具，长会话里会绕过委派直接读写文件 / 跑命令",
    );
  }
  const allow = [...LEAD_SCHEDULER_TOOL_ALLOW];
  const record: LeadGuardRecord = {};
  let applied = false;
  try {
    record.restrictDisposer = tools.restrict({ allow });
    applied = true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const learned = parseRestrictableNames(message);
    if (learned === undefined) {
      throw new LeadToolGuardError(
        "cohub: 主代理工具面兜底未能施加（restrict 被拒），已 fail-closed 终止该主代理创建："
        + describeFailure(error),
      );
    }
    const narrowed = allow.filter((name) => learned.has(name));
    try {
      record.restrictDisposer = tools.restrict({ allow: narrowed });
      applied = true;
      if (narrowed.length < allow.length) {
        const dropped = allow.filter((name) => !learned.has(name));
        logger?.warn?.(
          "cohub: 主代理调度白名单按本 scope 可裁名字收窄为 " + String(narrowed.length)
          + " 项（restrict 初次被拒，已从错误清单自愈；宿主未注册：" + dropped.join(", ") + "）",
        );
      }
    } catch (retryError) {
      throw new LeadToolGuardError(
        "cohub: 主代理工具面兜底未能施加（restrict 被拒，自愈重试仍失败），已 fail-closed 终止该主代理创建："
        + describeFailure(retryError),
      );
    }
  }
  if (!applied) {
    throw new LeadToolGuardError(
      "cohub: 主代理工具面兜底未能施加（restrict 未成功），已 fail-closed 终止该主代理创建",
    );
  }
  if (key !== undefined) appliedGuards.set(key, record);
  installDispatchGuard(tools, record, logger);
}

/**
 * 撤销**一个 agent** 的工具面边界（换出纯调度 preset、卸载插件时用）。
 *
 * @returns 是否真的撤销了（无台账 → false，调用方据此判断「本来就没裁」）。
 */
export function revokeLeadToolRestriction(agent: any, logger?: any): boolean {
  const key: object | undefined = agent !== null && typeof agent === "object" ? (agent as object) : undefined;
  if (key === undefined) return false;
  const record = appliedGuards.get(key);
  if (record === undefined) return false;
  disposeQuietly(record.guardDisposer);
  disposeQuietly(record.restrictDisposer);
  appliedGuards.delete(key);
  logger?.info?.("cohub: 已撤销主代理工具面边界（agent 不再是纯调度主代理或插件卸载）");
  return true;
}

/** 错误首行截断（诊断文案用，避免把整段栈塞进事件错误） */
function describeFailure(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const first = raw.split(/\r?\n/)[0] ?? raw;
  return first.length > 200 ? first.slice(0, 200) + "…" : first;
}

/**
 * 是否**子代理**（本兜底要绕开的对象）。
 *
 * 判据只有 {@link isSubagentSession}：`header.origin === "subagent"` 或任一深度候选 ≥ 1
 * （与 delegate.ts 的深度守卫同源）。
 *
 * **不看 `session.header.parentSession`**：普通 fork 会话（用户从某个会话分叉出的新根会话）
 * 同样带父会话血缘，但它不是子代理、也不会走子代理档位 preset——旧实现把它当子代理短路，
 * 结果是一个 preset 为 co-orchestrator 的 fork 会话**漏裁**了继承来的执行工具。身份应由
 * 「子代理语义（origin / depth）」+「实际 preset（{@link isLeadPresetId}）」共同决定。
 *
 * 读不到任何证据 → false（当主代理处理：宁可多裁一次继承来的执行工具，也不要漏裁）。
 */
function isChildSession(agent: any): boolean {
  return isSubagentSession(agent);
}

/**
 * 从插件 ctx 上宽泛地取服务（宿主不同版本暴露层不同：reflect / get / 直属性）。
 * 取不到返回 undefined，**不抛**：调用方据此决定降级文案。
 */
function readService(ctx: any, name: string): any {
  const readers = [
    () => ctx?.reflect?.get?.(name, false),
    () => ctx?.get?.(name),
    () => ctx?.[name],
  ];
  for (const read of readers) {
    try {
      const value = read();
      if (value !== undefined && value !== null) return value;
    } catch {
      // 换下一个读取途径
    }
  }
  return undefined;
}

/** `agents.list()` → 活着的 agent 数组（宿主 API，delegate.ts:2030-2042 同源用法）。 */
function listLiveAgents(service: any): any[] {
  if (service === undefined || service === null) return [];
  try {
    const raw = typeof service.list === "function" ? service.list() : undefined;
    if (!Array.isArray(raw)) return [];
    return raw.filter((agent) => agent !== null && typeof agent === "object");
  } catch {
    return [];
  }
}

/** agent ↔ sessionId 匹配（三种宿主形态，与 delegate.ts 的定位判据一致）。 */
function matchesSessionId(agent: any, sessionId: string): boolean {
  return agent?.id === sessionId
    || agent?.session?.id === sessionId
    || agent?.session?.header?.id === sessionId;
}

/** 宿主换 preset 时 append 到会话的事件类型（是**载荷类型**，不是事件总线的事件名）。 */
const PRESET_SELECTED_EVENT_TYPE = "agent-preset/selected";

/** 读事件的 type 字段（非字符串视作「无类型」） */
function readEventType(value: any): string {
  const type = value?.type;
  return typeof type === "string" ? type : "";
}

/** 读会话 id：宽容 `id` / `header.id` / `sessionId` / `session.id` 四种宿主形态。 */
function readSessionId(value: any): string | undefined {
  const candidates = [value?.id, value?.header?.id, value?.sessionId, value?.session?.id];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

/**
 * 解析宿主**真正发布**的「换 preset」事件。
 *
 * 事实依据：宿主换 preset 不重发 `agent/created`，而是
 * `session.append("agent-preset/selected", …)`（dsh-agent-preset-registry lib/index.js:776），
 * Session 再把每次 append 广播成全局 `session/event`（dsh-agent-session lib/index.js:1668），
 * listener 形状是 `(session, event)`（与 src/delegate.ts:1309、src/index.ts:922 同源用法）。
 * 所以：
 *   · 只认总线事件名 `session/event`；`agent-preset/selected` 是**载荷类型**，不是事件名
 *     —— 旧实现直接 `ctx.on("agent-preset/selected")` 等于永不触发（切进不补裁、切出不撤销）；
 *   · 事件类型取第二参数 `event.type`，会话 id 取第一参数 `session.id`（其次 `header.id`）；
 *   · 另外宽容单参形态 `{ session, event }` 与裸载荷 `{ type, sessionId }`（极简宿主 / 测试桩）。
 *
 * @returns 命中时返回 `{ sessionId }`（可能为空 = 事件没带会话身份，调用方按「全量同步」处理）；
 *          不是换 preset 事件时返回 `undefined`（调用方直接返回，不做任何同步）。
 */
function parsePresetSelectedEvent(args: any[]): { sessionId?: string } | undefined {
  const [first, second] = args;
  // 标准形态：(session, event)
  if (first !== null && typeof first === "object" && second !== null && typeof second === "object") {
    if (readEventType(second) !== PRESET_SELECTED_EVENT_TYPE) return undefined;
    return { sessionId: readSessionId(first) ?? readSessionId(second) };
  }
  if (first === null || typeof first !== "object") return undefined;
  // 单参形态：{ session, event } / { type, sessionId } / { payload: { type, sessionId } }
  const nested = first.event ?? first.payload;
  const type = readEventType(nested).length === 0 ? readEventType(first) : readEventType(nested);
  if (type !== PRESET_SELECTED_EVENT_TYPE) return undefined;
  return { sessionId: readSessionId(first) ?? readSessionId(nested) };
}

/**
 * 按 agent **当前真实 preset** 同步工具面边界：{@link applyLeadToolRestriction} /
 * {@link revokeLeadToolRestriction} 的单一决策点。
 *
 * 覆盖四类时机：新建成（agent/created）、换 preset（session/event 里的 agent-preset/selected
 * 载荷：执行型→纯调度 / 纯调度→执行型）、插件热挂在存量会话上（安装时扫 agents.list()）、
 * 配置热改后的下一次事件。
 * 单次开销只有一次 preset 解析 + Map 查询，不做无条件重装。
 *
 * @returns 同步后该 agent 是否处于「已施加边界」状态。
 */
export function syncLeadToolRestriction(
  ctx: any,
  agent: any,
  readSnapshot: () => LeadGuardSnapshot,
  logger?: any,
): boolean {
  if (agent === null || typeof agent !== "object") return false;
  // 子代理：执行工具由自己的档位 preset + per-child restrict 决定，本兜底不干预
  if (isChildSession(agent)) {
    revokeLeadToolRestriction(agent, logger);
    return false;
  }
  if (!isLeadPresetId(readComposedPresetId(ctx, agent), readSnapshot())) {
    // 换出纯调度 preset：必须摘掉旧限制，否则执行型代理被误裁
    revokeLeadToolRestriction(agent, logger);
    return false;
  }
  if (appliedGuards.has(agent)) return true;
  applyLeadToolRestriction(agent, logger);
  return true;
}

/**
 * 构造 `agent/created` 监听器。
 *
 * 只处理「纯调度主代理」：子代理（{@link isChildSession}）直接返回 —— 子代理的执行工具由
 * 它自己的档位 preset + per-child restrict 决定，与本兜底无关；preset id 取不到（无法判定
 * 身份）时同样返回，不做猜测。
 *
 * @param ctx - 插件 ctx（用于 reflect 取 agentPresets 服务）。
 * @param readSnapshot - 配置快照读取器（volatile 热改每次现取）。
 * @returns `agent/created` 的 listener。
 */
export function createLeadGuardHandler(
  ctx: any,
  readSnapshot: () => LeadGuardSnapshot,
): (payload: any) => void {
  return function onAgentCreated(payload: any): void {
    const agent = payload?.agent ?? payload;
    if (agent === undefined || agent === null) return;
    syncLeadToolRestriction(ctx, agent, readSnapshot, ctx?.logger);
  };
}

/**
 * 插件级动态工具安全钩子：每次执行前按 `exec.agent` 的**实时**角色判定。
 *
 * 为什么必须是插件级（不是 per-agent）：`tools.restrict()` 只能裁继承层，agent 自己那层注册的
 * 工具（own layer）留下的 schema 无法物理隐藏；而 `tools.guard()` 在 `tools/pre-execute` 与
 * 审批之后、工具体之前统一裁决（dsh-tools lib/pipeline.js:386、:402），对 own layer、
 * 存量 agent、**换 preset 的切换窗口**都立即生效，不依赖重装。
 *
 * 判定只认两条证据：`isChildSession`（子代理 / 普通 fork 语义）与实时 `readComposedPresetId`。
 * 任何一条读不到 / 判定抛错 → 放行（宁可少裁一次，也不能误裁执行型代理与真实子代理），
 * 并以 warn 让降级可见。
 */
function createPluginGuardPredicate(
  ctx: any,
  readSnapshot: () => LeadGuardSnapshot,
  logger?: any,
): (exec: any) => string | undefined {
  let warned = false;
  return function leadPluginGuard(exec: any): string | undefined {
    try {
      const agent = exec?.agent;
      if (agent === null || typeof agent !== "object") return undefined;
      if (isChildSession(agent)) return undefined;
      if (!isLeadPresetId(readComposedPresetId(ctx, agent), readSnapshot())) return undefined;
      const name = typeof exec?.name === "string" ? exec.name : "";
      if (name.length === 0) return undefined;
      if (isSchedulerToolName(name)) return undefined;
      return leadDenyReason(name);
    } catch (error) {
      if (!warned) {
        warned = true;
        logger?.warn?.("cohub: 全局工具安全钩子判定抛错，本次按放行处理（不误裁执行型代理）：" + describeFailure(error));
      }
      return undefined;
    }
  };
}

/**
 * 安装插件级工具安全钩子。
 *
 * 语义分三档（任务要求「安装失败须可见且不得继续默许」）：
 *   · 宿主提供 `tools.guard()` 且安装成功 → 生效，返回撤销器；
 *   · 宿主**明确没有** guard 能力（旧宿主 / 精简装配）→ warn 可见降级，不阻断挂载；
 *   · guard 存在但安装**抛错** → 抛 {@link LeadToolGuardError}，让插件挂载失败（fail-closed），
 *     不允许「静默无钩子」地继续运行。
 */
function installPluginGlobalGuard(
  ctx: any,
  readSnapshot: () => LeadGuardSnapshot,
  logger?: any,
): () => void {
  const tools = readService(ctx, "tools");
  if (tools === undefined) {
    logger?.warn?.(
      "cohub: 取不到插件级 tools 服务，全局主代理工具安全钩子未安装（per-agent restrict 与 dispatch 守卫仍生效）",
    );
    return () => {};
  }
  if (typeof tools.guard !== "function") {
    logger?.warn?.(
      "cohub: 当前宿主 tools 服务没有 guard()，全局主代理工具安全钩子不可用（own 层工具仅靠 per-agent 守卫，存量/切换窗口无兜底）",
    );
    return () => {};
  }
  let disposer: unknown;
  try {
    disposer = tools.guard(createPluginGuardPredicate(ctx, readSnapshot, logger));
  } catch (error) {
    throw new LeadToolGuardError(
      "cohub: 全局主代理工具安全钩子安装失败（tools.guard 抛错），已 fail-closed 终止插件挂载："
      + describeFailure(error),
    );
  }
  return () => disposeQuietly(disposer);
}

/**
 * 把主代理工具面兜底挂到插件上。
 *
 * 安装四件事（顺序即生效顺序）：
 *   ① 订阅 `agent/created`（新建成 / 冷恢复 / 普通 fork 的 agent 都会经过，dsh-agent lib/index.js:705）；
 *   ② 订阅 `session/event` 并按 `event.type === "agent-preset/selected"` 过滤：宿主换 preset
 *      **不重发 created**，只重绑 parent 后 `session.append(...)`（dsh-agent-preset-registry
 *      lib/index.js:776），Session 再把 append 广播成全局 `session/event`
 *      （dsh-agent-session lib/index.js:1668）—— 空白会话「执行型→lead」靠它补裁、
 *      「lead→执行型」靠它撤销。`agent-preset/selected` 是载荷类型，**不是**总线事件名。
 *   ③ 扫描 `agents.list()` 补存量（插件热挂在已有会话上时，created 早已发生过）；
 *   ④ 安装插件级 `tools.guard`（覆盖 own layer / 存量 / 切换窗口的执行面）。
 *
 * 能力探测：`ctx.on` 缺失（单测桩 ctx / 极简宿主）时 warn 后返回 no-op —— 兜底是**增强**，
 * 不能因为缺少事件总线就让整个插件挂载失败；此时 preset 层的硬隔离仍然有效。
 *
 * @param ctx - 插件 ctx。
 * @param readSnapshot - 配置快照读取器。
 * @returns 卸载函数（注销两个监听 + 撤销全局钩子 + 撤销所有存量 agent 的限制）。
 */
export function installLeadToolGuard(
  ctx: any,
  readSnapshot: () => LeadGuardSnapshot,
): () => void {
  if (typeof ctx?.on !== "function") {
    ctx?.logger?.warn?.(
      "cohub: 无 agent/created 事件源，主代理工具面兜底降级为关闭（preset 层硬隔离仍然有效）",
    );
    return () => {};
  }
  const logger = ctx?.logger;
  const offCreated = ctx.on("agent/created", createLeadGuardHandler(ctx, readSnapshot));

  /**
   * 换 preset 的实时同步：宿主只发 `session/event`，事件名 `agent-preset/selected` 只是
   * **载荷类型**（见 {@link parsePresetSelectedEvent}）。这里只注册 **一个** session/event
   * 监听（高频事件，非换预设的立刻 return），不额外订阅旧事件名 —— 重复注册会让同一 agent
   * 被同步两次、撤销两次。
   */
  const onSessionEvent = (...args: any[]): void => {
    const parsed = parsePresetSelectedEvent(args);
    if (parsed === undefined) return;
    const agents = readService(ctx, "agents");
    if (agents === undefined) {
      logger?.warn?.("cohub: 换 preset 事件到达但取不到 agents 服务，存量主代理工具面未重算");
      return;
    }
    const live = listLiveAgents(agents);
    if (live.length === 0) return;
    const { sessionId } = parsed;
    const targets = sessionId === undefined
      ? live
      : live.filter((agent) => matchesSessionId(agent, sessionId));
    for (const target of targets) syncLeadToolRestriction(ctx, target, readSnapshot, logger);
  };
  const offSelected = ctx.on("session/event", onSessionEvent);

  // 存量热挂：插件在已有会话上挂载时 created 不会再发，必须主动扫一遍
  const agents = readService(ctx, "agents");
  if (agents === undefined) {
    logger?.warn?.("cohub: 取不到 agents 服务，已有主代理会话的工具面不会在本次挂载时补装");
  } else {
    for (const agent of listLiveAgents(agents)) syncLeadToolRestriction(ctx, agent, readSnapshot, logger);
  }

  const offPluginGuard = installPluginGlobalGuard(ctx, readSnapshot, logger);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const off of [offCreated, offSelected]) {
      try {
        if (typeof off === "function") off();
      } catch {
        // 卸载失败不影响插件其余能力
      }
    }
    offPluginGuard();
    // 插件卸载后 agent scope 上的 restrict/guard 不能残留（否则会话失去执行工具）
    for (const agent of [...appliedGuards.keys()]) revokeLeadToolRestriction(agent, logger);
  };
}
