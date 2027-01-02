/**
 * 纯调度主代理**允许**持有的工具（精确白名单，`tools.restrict({ allow })` 的唯一输入）。
 *
 * 分组说明（每一组都必须能在「不亲自操作」的前提下完成调度）：
 *   · 委派面：delegate_batch（cohub 派发，0.16.0 起单任务也用 tasks 单元素）、council_session（多模型共识）；
 *   · 子代理控制：list_agents / send_message / wait_agent / interrupt_agent /
 *     list_subagent_models；
 *   · 任务与目标：Timeline 五个任务工具、todo_write、create_goal / get_goal / update_goal、
 *     present（交付物呈现）；
 *   · 只读文件：**只放 `read`**（读子代理交付文件 `<workspace>/.cohub/deliverables/*.md`
 *     或任务书明确指定的文件）。write / edit / grep / glob / shell 等写 / 执行 / 搜索工具
 *     仍不在白名单里——「纯调度」的边界没有放宽，只是把「读交付文件」还给了主代理；
 *   · 后台作业：job_list / job_output / job_kill；
 *   · 定时任务：schedule_create / schedule_edit / schedule_list / schedule_view（宿主
 *     `schedule` 服务驱动的自建定时任务；主代理只编排，用它排自己的后续回合，不碰文件）；
 *   · 用户交互与技能：ask_user_question、skill；
 *   · **联网检索不放行**：web_search / web_fetch 已从白名单移除（见
 *     lead-guard.ts 的 LEAD_DENIED_WEB_TOOL_NAMES）。主代理亲自联网＝自己「查事实」，与「只编排不操作」
 *     的边界冲突；查事实统一委派 co-librarian（它持有 web_search / web_fetch）；
 *   · **历史会话检索同样不放行**：session_search / session_event_search / session_event_read /
 *     session_event_trace / session_trace 已从白名单移除（见
 *     lead-guard.ts 的 LEAD_DENIED_SESSION_TOOL_NAMES）。它们是证据生产工具而不是调度能力——
 *     只读排查统一委派 co-explorer，确认需要写入才升级 co-fixer；
 *   · 团队任务板：team_task_*（多人协作时写的是任务条目，不是代码）；
 *   · 只读诊断：cordis_inspect_*。
 *
 * 明确**不在**白名单里的（= 会被裁掉）：write / edit / apply_patch / read_image /
 * str_replace_editor / glob / grep / bash / pwsh / terminal_* / create_worktree /
 * office_* / working_directory / load_workspace_dependencies、session_*（历史会话检索）、
 * web_search / web_fetch，以及所有 `mcp__*`、`browser_*`、侧栏类运行期工具。
 * 文件系统侧**只放 `read`**（读交付文件/任务书指定文件）：写（write / edit /
 * apply_patch）、搜索（glob / grep）、执行（bash / pwsh / terminal_*）一律不在白名单里。
 *
 * 注意 **不要**把 "run_code" 写进来：`restrict()` 对 reserved 传输名是 loud 报错
 * （dsh-tools lib/index.js:463）；更重要的是它**不在放行集合里**——PTC runtime 支持
 * `await import(...)`，可以直连 node:fs / node:child_process，工具白名单与 dispatch 守卫
 * 都管不到传输通道内部（原因见 lead-guard.ts 的 LEAD_DENIED_TRANSPORT_TOOL_NAMES）。
 * `isSchedulerToolName("run_code")` 一律 false，所以即使有人把它加进白名单，dispatch
 * 守卫仍会拒绝。
 */
export const LEAD_SCHEDULER_TOOL_ALLOW: readonly string[] = [
  // cohub 委派面（host 层注册，对本 agent 是 global 层，可裁可留）
  "delegate_batch",
  "delegate_control",
  "council_session",
  // T3 包B：**不含** subagent / subagent_fork。宿主 dsh-tool-subagent 的模型参数 agent_preset
  // 只有在 preset 行配置 allowedAgentPresets 时才启用；纯调度 lead-only 组合没有配置，
  // 模型省略该参数 → 宿主按「继承父当前 preset」复制父组合。纯调度父没有执行工具可继承，
  // 派出的子代理是空壳（连 read 都没有），所以这两个精确创建入口既不在 preset 里注册，
  // 也不在白名单里放行（见 lead-guard.ts 的 NATIVE_SPAWN_TOOL_SET）。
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
  // 只读文件：仅 read（读子代理交付文件 `.cohub/deliverables/*.md` 或任务书明确指定的文件）。
  // write / edit / glob / grep / bash 等写 / 搜索 / 执行工具仍不在白名单里。
  "read",
  // 后台作业
  "job_list",
  "job_output",
  "job_kill",
  // 定时任务（宿主 `schedule` 服务 + dsh-tool-schedule 注册；写的是定时条目，
  // 不是文件 / 命令——与 todo_write / 团队任务板同属「记账类」能力）。
  // 兼容注记：宿主没有 schedule 服务时该插件行只挂壳、这四个工具根本不会注册，
  // 本白名单里多写它们无害（restrict 的未知名字自愈逻辑会按实际可裁名字收窄）。
  "schedule_create",
  "schedule_edit",
  "schedule_list",
  "schedule_view",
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
