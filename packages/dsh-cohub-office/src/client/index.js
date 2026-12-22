window.__ModuleLoader__.load({
  id: "dsh-cohub-office",
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    // BEGIN ROLE_CATALOG (构建期由 scripts/build-client.js 用 role-catalog.data.js 的快照替换；占位写作空结构避免运行期崩溃)
    const ROLE_CATALOG = { tiers: {}, roles: {}, builtinTeams: [] };
    // END ROLE_CATALOG

    var React = require("react");

    // ── 办公室插件客户端（T3 自主包 dsh-cohub 内核客户端迁出）────────────────────────
    // 只依赖宿主公开的 react；技能快照经 configForms.get("cohub") 的只读快照派生。
    var NS = "cohub-office";

var OFFICE_PANEL_ID = "office";
var OFFICE_PANEL_ORDER = 20;
var OFFICE_TAB_KIND = "cohub-office";
var OFFICE_TAB_ID = "@lian/cohub-office";
var defaultOfficePanel = Object.freeze({
      id: OFFICE_PANEL_ID,
      slot: "main",
      scope: Object.freeze({ mode: "global", rootSessionId: null }),
      tab: Object.freeze({ kind: OFFICE_TAB_KIND, id: OFFICE_TAB_ID, slot: "sidebar.right.pane.tab" })
    });

    // ── 纯数据层（随办公室迁出的最小闭包：字典、行归一、角色/团队投影、observable store）──
    /** src/skills.ts 中 COHUB_SKILLS 的真实清单与顺序。 */
    var SKILL_NAMES = [
      "co-orchestrator",
      "co-planner",
      "co-oracle",
      "co-explorer",
      "co-librarian",
      "co-observer",
      "co-fixer",
      "co-designer",
      "co-council",
      "co-rule-user",
      "co-rule-project",
      "co-rule-app",
      "co-cordis"
    ];

    /**
     * 内置角色全量清单（18 个）= 13 个可委派技能 + 5 个仅档位表登记的角色
     * （co-team-lead / co-team-member / co-editor / co-outliner / co-writer，见 src/roles.ts 的 BUILTIN_ROLE_TIERS）。
     * 团队成员的「内置角色」分组用这份清单，与派发层认可的档位表一致。
     */
    var BUILTIN_ROLE_NAMES = SKILL_NAMES.concat(["co-team-lead", "co-team-member", "co-editor", "co-outliner", "co-writer"]);

    /** Config.customRoles[].tier 的五个合法档位（自定义角色不得越权，取值与 Config schema 一致）。 */
    var ROLE_TIERS = ["ro", "ro-net", "rw", "rw-shell", "cordis"];

    /**
     * 主代理名。co-orchestrator 是会话主代理，**不在 roles.ts 的 BUILTIN_ROLE_TIERS 档位表里**，
     * 目录里它的 tier 是 null：档位/工具必须给专属文案，不能落进 tierLabel 的「未知档位」降级分支。
     */
    var MAIN_AGENT_NAME = "co-orchestrator";

    /**
     * 内置的「队长」类型角色名（与 src/roles.ts 的 BUILTIN_ROLE_KINDS 同源）。
     * 只作兜底：ROLE_CATALOG.roles[name].kind 缺失（旧生成物）时仍能正确认出队长类型。
     */
    var LEAD_ROLE_NAMES = ["co-orchestrator", "co-team-lead"];

    /** 自定义角色名必须是 kebab-case：运行时把它注册成 skill 名，含空格/大写会污染技能表。 */
    var ROLE_NAME_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

    var zh = {
      nav: "CoHub 代理",
      title: "CoHub 代理",
      description: "团队 → 角色库。每个角色的提示词、绑定工具与运行模型（供应商 / 模型 / 推理强度 / 最大输出）统一在「角色库」里配置。",
      loading: "加载中…",
      unavailable: "当前设置不可用（宿主未提供 cohub 配置命名空间）。",
      readOnly: "当前连接只读，无法修改设置。",
      conflicted: "设置已在其他位置更新，请放弃修改后重试。",
      failed: "保存失败，请重试。",
      retry: "重试",
      dirty: "有未保存的修改。",
      save: "保存",
      saving: "保存中…",
      saved: "已保存。",
      discard: "放弃修改",
      loadProvidersFailed: "模型供应商列表加载失败",
      emptyModel: "该供应商未提供模型目录",
      "skill.co-orchestrator": "调度编排",
      "skill.co-planner": "方案制定",
      "skill.co-oracle": "架构/代码审查",
      "skill.co-explorer": "搜索方案制定",
      "skill.co-librarian": "资料研究",
      "skill.co-observer": "视觉分析",
      "skill.co-fixer": "代码修改方案",
      "skill.co-designer": "UI/UX 设计",
      "skill.co-council": "多模型共识",
      "skill.co-rule-user": "用户规则",
      "skill.co-rule-project": "项目规则",
      "skill.co-rule-app": "应用规则",
      "skill.co-cordis": "Cordis 插件",
      tabTeams: "团队",
      tabRoles: "角色",
      officeOpen: "进入办公室",
      officePanelNav: "办公室",
      officePanelClose: "返回会话",
      officeClose: "返回团队与角色",
      officeTitle: "CoHub 办公室",
      officeDescription: "俯瞰当前团队工位；运行状态只显示已接通的会话快照。",
      officeShared: "共享区",
      officeMeeting: "讨论桌",
      officeCoffee: "茶水台",
      officeWindow: "采光窗",
      officeTeamLabel: "团队",
      officeRefresh: "刷新状态",
      officeRefreshBusy: "刷新中…",
      officeAvailable: "连接正常",
      officeUnavailable: "活动状态读取未接通",
      officeAuthUnavailable: "办公室授权服务不可用（不是没有任务）",
      officeLoading: "正在读取会话活动…",
      officeNoSession: "当前没有可观测的会话",
      officeNoTasks: "暂无观测任务",
      officeError: "读取活动状态失败",
      officeDisconnected: "连接中断，显示最近一次成功快照",
      officeStale: "快照已过期，状态可能不再准确",
      officeUpdated: "最后同步",
      officeRunning: "运行中",
      officeStarting: "启动中",
      officeCompleted: "已完成",
      officeFailed: "失败",
      officeTimeout: "超时",
      officeAborted: "已中止",
      officeIdle: "空闲",
      officeMembers: "位成员",
      officeRunCount: "{count} 个并发运行",
      officeStartingCount: "{count} 个启动中",
      officeLead: "队长",
      officeDuty: "职责",
      officeTask: "任务",
      officeStarted: "开始于",
      officeEnded: "结束于",
      officeErrorDetail: "停止原因",
      officeUnassigned: "条运行未标记团队",
      officeNoTeam: "没有可展示的团队",
      officeNoMembers: "这个团队还没有成员。",
      officeSelectSeat: "选择一个工位查看详情。",
      officeTeamPreview: "名册来自已保存的团队配置。",
      officeSeat: "工位",
      officeNoRoleDetail: "角色目录暂无职责说明。",
      officeUnknown: "状态未知",
      officeLastSeen: "上次观测",
      officeOutsideRoster: "{count} 条运行不在当前名册内",
      officeSessionLabel: "会话",
      officeGlobalScope: "全局 · 全部会话",
      officeNoSessionBound: "尚未绑定会话：右栏办公室只跟随对应会话，不读全局面板的数据。",
      officeRunSource: "来源会话",
      officeTabTitle: "办公室",
      officeTabDescription: "当前会话的办公室与任务",
      officeSessionCurrent: "当前",
      officeSessionEmpty: "暂无可选会话",
      officeSessionHint: "请选择要查看的会话",
      // 列表里有会话、用户还没选：这不是「没有会话」，文案必须给出可操作信息与总数。
      officeSessionPick: "尚未选择会话 · 共 {count} 个可观测会话",
      officeSessionPickNotice: "检测到 {count} 个可观测会话：在下方「会话」下拉里选择，即可查看该会话的办公室与返岗记录。",
      officeSessionBoundLabel: "本会话",
      officeSessionGroupLabel: "所属会话组",
      officeSessionBinding: "正在确认本会话的授权根…",
      officeSessionContextFailed: "无法绑定该会话的授权根：{reason}",
      officeUnauthorized: "需要登录宿主后才能读取办公室活动",
      officeForbidden: "当前账号无权读取办公室活动",
      officeEndpointMissing: "宿主未提供办公室活动端点",
      officeRootNotAuthorized: "该会话未获授权读取办公室活动",
      rolesTabHint: "先在这里建角色，再到「团队」里勾选",
      rolesTitle: "角色库",
      rolesDescription: "先在这里建角色，再到团队里勾选为成员。保存后运行时注册器约 1 秒内热加载，无需重启。",
      teamsTitle: "团队",
      teamsDescription: "把角色编成团队：每个团队会自动注册为一个 Agent 预设，在 DSH 的「Agent 预设」里选它即可开局。",
      teamBuiltinNote: "内置团队随插件提供，可复制后修改。",
      teamBuiltinBadge: "内置",
      teamBuiltinCopy: "复制为我的团队",
      teamEmpty: "还没有自定义团队。点「新建团队」开始。",
      teamAdd: "新建团队",
      teamRemove: "删除",
      teamPresetUnknown: "默认预设：未知（在 Agent 预设里选择后此处会显示）",
      teamPresetDefault: "默认预设：{label}",
      teamPresetDefaultHint: "在 设置 → Agent 预设 里可切换当前会话使用的团队",
      teamPresetSwitchHint: "切换请在 设置 → Agent 预设 里选择",
      teamPresetIdBadge: "预设 id：{id}",
      teamPresetSlug: "预设 id（slug，可改）",
      teamPresetIdFinal: "最终预设 id：{id}",
      teamSlugPlaceholder: "例如：writing",
      teamNewPresetHint: "保存后将注册为 Agent 预设，可在 Agent 预设列表中选择。",
      teamSaveRegisterHint: "保存后立即出现在 Agent 预设选择器中，无需重启。",
      teamMemberWarn: "成员警告：{names} 为空或已不在角色库中（不阻止保存）。",
      teamMemberEmpty: "（空成员）",
      teamActiveBadge: "当前会话",
      teamUnsaved: "未命名团队",
      teamNamePlaceholder: "例如：writing",
      teamLead: "队长",
      teamLeadBadge: "队长：{name}",
      teamLeadEmpty: "先选成员",
      teamLeadHint: "队长是本团队的主责角色，派发时优先使用。",
      teamLeadDangling: "已不在成员中",
      teamErrLeadNotMember: "队长必须是本团队已勾选的成员。",
      teamLeadNotLeadKind: "该角色不是队长类型，保存将被拒绝",
      teamLeadOnlyHint: "队长下拉只列「队长」类型的成员；把角色类型改成「队长」后才会出现在这里。",
      teamLeadNoLeadMember: "本团队没有「队长」类型的成员：先勾选 co-team-lead / co-orchestrator，或到角色库把某个自定义角色设为队长类型。",
      // 队长类型角色每队最多一个：勾选拦截 / 下拉占位 / 成员徽标 / 保存校验四条文案
      teamLeadKindOnly: "该团队已有一位队长（{name}），队长类型角色只能有一个",
      teamLeadPickFirst: "请先勾选一个队长类型的角色作为队长",
      teamLeadKindChip: "队长类型 · 只能一位",
      teamMemberLeadBadge: "队长",
      teamErrLeadSingle: "一个团队只能有一位队长",
      teamErrLeadRequired: "必须有一位队长类型角色",
      teamPreviewTitle: "队长提示词预览（含 {count} 个成员）",
      teamPreviewShow: "展开预览",
      teamPreviewHide: "收起预览",
      teamPreviewHint: "只读：与实际注册的 persona 同构，成员勾选 / 取消即时更新。",
      teamPreviewEmpty: "（勾选成员后这里会实时生成队长提示词）",
      "tier.mainAgent": "主代理·纯调度",
      roleToolMainAgent: "主代理 preset（含委派工具）",
      roleDetailMainAgent: "主代理不绑定档位，工具由会话的 agent preset 决定",
      teamMemberCount: "{count} 个成员",
      teamName: "团队名",
      teamDescription: "说明",
      teamMembers: "成员（内置角色 / 自定义角色）",
      teamMembersEmpty: "先到下方「角色库」创建自定义角色。",
      teamBuiltinGroup: "内置角色",
      teamCustomGroup: "自定义角色",
      teamSavedLabel: "保存并注册预设",
      teamSaved: "已保存并注册为 Agent 预设，约 1 秒后可在 Agent 预设选择器中看到，无需重启。",
      teamDirty: "有未保存的修改。",
      teamErrSummary: "有 {count} 处不合法，已标红，未保存。",
      teamErrNameRequired: "团队名不能为空。",
      teamErrMembersRequired: "至少选择 1 个成员。",
      teamErrIdFormat: "团队 id 不合法（kebab-case）。",
      teamErrIdDuplicate: "团队 id 与其他团队重复。",
      teamActiveCleared: "当前团队已删除，已清空「当前」。",
      teamIdHint: "id：{id}",
      roleName: "名称",
      roleDescription: "描述",
      rolePrompt: "提示词",
      roleTier: "权限档位",
      roleAdd: "添加角色",
      roleRemove: "删除",
      roleEmpty: "还没有自定义角色，点「添加角色」开始。",
      roleSaved: "已保存，约 1 秒后生效，无需重启。",
      roleDirty: "有未保存的修改。",
      roleSavedLabel: "保存",
      roleUnsaved: "未命名角色",
      roleErrSummary: "有 {count} 处不合法，已标红，未保存。",
      roleErrNameRequired: "名称必填。",
      roleErrNameFormat: "名称须为 kebab-case（小写字母/数字，用 - 连接）。",
      roleErrNameBuiltin: "名称与内置角色重名。",
      roleErrNameDuplicate: "名称与其他自定义角色重复。",
      roleErrDescription: "描述不能为空。",
      roleErrPrompt: "提示词不能为空。",
      roleKind: "角色类型",
      roleKindLead: "队长",
      roleKindMember: "队员",
      roleKindHint: "只有「队长」类型能被指定为团队队长；「队员」类型只能作为团队成员被派发。",
      roleErrKind: "请选择角色类型。",
      // ── 角色详情（档位 / 提示词 / 绑定工具）：三处共用同一套词条 ──
      "tier.ro": "只读",
      "tier.ro-net": "只读+联网",
      "tier.rw": "可读写",
      "tier.rw-shell": "读写+Shell",
      "tier.cordis": "插件创作",
      "tier.unknown": "未知档位",
      roleDetailToggle: "查看详情",
      roleDetailCollapse: "收起",
      roleDetailTier: "档位",
      roleDetailPrompt: "提示词",
      roleDetailTools: "绑定工具",
      roleToolCount: "{count} 个工具",
      roleDetailNoPrompt: "（无提示词）",
      roleDetailContent: "完整正文",
      roleDetailContentHint: "内置技能全文，点击展开",
      roleDetailContentCustom: "自定义角色没有内置正文，提示词即上方的自定义内容。",
      roleDetailContentEmpty: "（该角色没有内置正文）",
      roleDetailNoTools: "（该档位没有绑定工具）",
      roleDetailUnknownRole: "未知角色：角色目录与角色库都没有这个名称。",
      roleDetailBuiltinHint: "内置，只读",
      roleDetailCustomHint: "自定义，只读",
      roleDetailReadOnly: "仅展示：编辑提示词请用角色卡片里的「提示词」字段。",
      roleDetailNameLabel: "角色名",
      roleDetailNoDescription: "（未填写职责）",
      roleDetailModel: "模型",
      roleDetailModelInherit: "继承默认",
      roleRestoreTemplate: "恢复为模板默认",
      roleRestoreTemplateHint: "将按当前模板重新填充字段",
      roleRestoreTemplateNone: "空白角色没有模板可恢复",
      roleDuplicate: "另存为副本",
      roleDuplicateHint: "以当前字段生成一条新的自定义角色（名称加 -copy）。",
      roleGoEdit: "去编辑",
      // ── 内置角色覆盖（Config.roleOverrides）────────────────────────
      roleBuiltinBadge: "内置",
      roleBuiltinOverridden: "已覆盖",
      roleBuiltinEdit: "编辑",
      roleOverrideTitle: "覆盖内置定义",
      roleOverrideNameNote: "内置角色名不可修改。",
      roleOverrideKindNote: "角色类型是身份，不可覆盖。",
      roleOverridePromptNote: "改动将覆盖内置提示词，可点「恢复默认」还原。",
      roleOverrideDiffNote: "只有与内置默认不同的字段会被写进 roleOverrides。",
      roleOverrideReset: "恢复默认",
      roleOverrideSave: "保存",
      roleOverrideCancel: "取消",
      roleOverrideEmptyPrompt: "提示词留空视为恢复默认，不会写入覆盖。",
      roleOverrideTierInvalid: "档位不合法：请选择一个档位。",
      roleOverrideSaved: "覆盖已保存。",
      roleOverrideFailed: "覆盖保存失败，请重试。",
      roleOverrideResetModelNote: "「恢复默认」只还原提示词 / 档位 / 工具，模型配置请在模型区单独恢复默认。",
      // ── 模板新建 / 绑定工具 / 运行模型 ──────────────────────────────
      roleTemplateSection: "选择一个模板开始",
      roleTemplateHint: "选中模板会自动填好名称（加 -copy 后缀防重名）、职责、提示词、档位与绑定工具。",
      roleTemplateBlank: "空白角色",
      roleTemplateBlankDesc: "从零填写名称、职责与提示词。",
      roleTemplateMain: "co-orchestrator · 通用编排主代理",
      roleTemplateMainDesc: "通用编排主代理 · 纯调度 · 不绑定档位",
      roleTemplateBasedOn: "基于模板：{name}",
      roleTemplateReselect: "重新选择模板",
      roleTemplateNone: "未选模板：提示词 / 工具 / 模型区暂不可编辑。",
      roleToolCountSuffix: "{count} 个工具",
      roleToolsTitle: "绑定工具",
      roleToolsCount: "已选 {count} 个工具",
      roleToolsTierHint: "档位快捷组合（点一下批量勾选）",
      roleToolsEmpty: "还没绑定工具：保存后按档位组合兜底。",
      roleToolsShellWarn: "勾了 Shell 但没勾文件读写：子代理无法定位或修改文件，建议同时勾上「文件读写」。",
      roleModelTitle: "运行模型",
      roleModelBuiltinNote: "提示词与工具由插件维护，模型路由可单独配置。",
      roleModelInherit: "继承",
      roleModelProvider: "供应商",
      roleModelModel: "模型",
      roleModelProviderDefault: "继承默认（跟随会话）",
      roleModelPickProvider: "先选供应商",
      roleModelPickModel: "选择模型",
      roleModelReasoning: "推理强度",
      roleModelReasoningHint: "默认 = 跟随会话设置",
      // 推理强度分段按钮下方的只读生效值（前缀 + 档位名 / 「跟随会话设置」）。
      roleModelEffortNowPrefix: "当前：",
      roleModelEffortInherit: "跟随会话设置",
      roleModelEffortUnknown: "未知（{value}）",
      roleModelEffortUnsupported: "该模型不支持调整推理强度",
      roleModelMaxOutput: "最大输出",
      roleModelMaxOutputPlaceholder: "例如 4000",
      roleModelReset: "恢复默认",
      roleMainBadge: "通用编排主代理 · 纯调度 · 不绑定档位",
      roleMainNew: "以此模板新建",
      roleMainDetail: "查看详情",
      // 内置角色卡与新建入口的模板动作：写 customRoles（与「编辑」写 roleOverrides 不同）。
      roleTemplateNew: "以此模板新建",
      roleSearchPlaceholder: "搜索角色名或职责…",
      roleSearchLabel: "搜索角色名或职责",
      roleSearchEmpty: "没有匹配的角色：换个关键词，或清空搜索查看全部。",
      "effort.default": "默认",
      "effort.low": "低",
      "effort.medium": "中",
      "effort.high": "高",
      toolGroupFile: "文件",
      toolGroupNet: "联网",
      toolGroupExec: "执行",
      toolGroupOrch: "编排",
      toolGroupExt: "外部",
      "tool.tool-fs": "文件读写",
      "tool.tool-fs-search": "文件搜索",
      "tool.tool-web": "联网抓取",
      "tool.tool-bash": "Shell（bash）",
      "tool.tool-pwsh": "Shell（pwsh）",
      "tool.tool-skill": "技能",
      "tool.tool-todo": "待办",
      "tool.tool-jobs": "后台任务",
      "tool.tool-goal": "目标",
      "tool.tool-ask-user": "追问用户",
      "tool.tool-delegation": "委派",
      "tool.mcp-github": "GitHub MCP",
      "gate.posix": "仅 POSIX",
      "gate.windows": "仅 Windows",
      "gate.mcp": "需 MCP 授权",
      builtinRolesTitle: "内置角色",
      builtinRolesDescription: "内置角色来自插件目录，提示词与绑定工具只读展示，不能在这里删改。",
      teamTierDistribution: "成员档位分布",
      listSeparator: "、"
    };

    var en = {
      nav: "CoHub agents",
      title: "CoHub agents",
      description: "Teams → Roles. Each role's prompt, bound tools and runtime model (provider / model / reasoning effort / max output) are configured in the role library.",
      loading: "Loading…",
      unavailable: "This setting is unavailable (the Host does not serve the cohub configuration namespace).",
      readOnly: "This connection is read-only; settings cannot be changed.",
      conflicted: "Settings changed elsewhere. Discard your edits and retry.",
      failed: "Save failed. Please retry.",
      retry: "Retry",
      dirty: "Unsaved changes.",
      save: "Save",
      saving: "Saving…",
      saved: "Saved.",
      discard: "Discard",
      loadProvidersFailed: "Failed to load the provider catalog",
      emptyModel: "This provider publishes no model catalog",
      "skill.co-orchestrator": "Orchestrator",
      "skill.co-planner": "Planner",
      "skill.co-oracle": "Architecture/code review",
      "skill.co-explorer": "Codebase search",
      "skill.co-librarian": "Research",
      "skill.co-observer": "Visual analysis",
      "skill.co-fixer": "Implementation",
      "skill.co-designer": "UI/UX design",
      "skill.co-council": "Multi-model consensus",
      "skill.co-rule-user": "User rules",
      "skill.co-rule-project": "Project rules",
      "skill.co-rule-app": "App rules",
      "skill.co-cordis": "Cordis plugins",
      tabTeams: "Teams",
      tabRoles: "Roles",
      officeOpen: "Enter office",
      officePanelNav: "Office",
      officePanelClose: "Back to session",
      officeClose: "Back to teams and roles",
      officeTitle: "CoHub office",
      officeDescription: "A floor view of the selected team. Activity appears only from a connected session snapshot.",
      officeShared: "Shared area",
      officeMeeting: "Discussion table",
      officeCoffee: "Coffee bar",
      officeWindow: "Windows",
      officeTeamLabel: "Team",
      officeRefresh: "Refresh status",
      officeRefreshBusy: "Refreshing…",
      officeAvailable: "Connected",
      officeUnavailable: "Activity reader is not connected",
      officeAuthUnavailable: "Office authorization is unavailable (this does not mean there are no tasks)",
      officeLoading: "Reading session activity…",
      officeNoSession: "No observable session is selected",
      officeNoTasks: "No observed tasks yet",
      officeError: "Activity read failed",
      officeDisconnected: "Connection lost; showing the latest successful snapshot",
      officeStale: "Snapshot expired; status may no longer be accurate",
      officeUpdated: "Last synced",
      officeRunning: "Running",
      officeStarting: "Starting",
      officeCompleted: "Completed",
      officeFailed: "Failed",
      officeTimeout: "Timed out",
      officeAborted: "Aborted",
      officeIdle: "Idle",
      officeMembers: "member(s)",
      officeRunCount: "{count} concurrent run(s)",
      officeStartingCount: "{count} starting",
      officeLead: "Lead",
      officeDuty: "Responsibility",
      officeTask: "Task",
      officeStarted: "Started",
      officeEnded: "Ended",
      officeErrorDetail: "Stop reason",
      officeUnassigned: "run(s) without a team tag",
      officeNoTeam: "No team to display",
      officeNoMembers: "This team has no members yet.",
      officeSelectSeat: "Choose a desk to see its details.",
      officeTeamPreview: "Roster comes from saved team settings.",
      officeSeat: "Desk",
      officeNoRoleDetail: "No responsibility details are available for this role.",
      officeUnknown: "Status unknown",
      officeLastSeen: "Last seen",
      officeOutsideRoster: "{count} run(s) outside the current roster",
      officeSessionLabel: "Session",
      officeGlobalScope: "Global · all sessions",
      officeNoSessionBound: "No session bound: the right-pane office follows its own session and never reads global data.",
      officeRunSource: "Source session",
      officeTabTitle: "Office",
      officeTabDescription: "Office and tasks of this session",
      officeSessionCurrent: "current",
      officeSessionEmpty: "No session available",
      officeSessionHint: "Choose a session to view",
      officeSessionPick: "No session selected · {count} observable sessions",
      officeSessionPickNotice: "{count} observable sessions found: pick one in the session dropdown below to see its office and returns.",
      officeSessionBoundLabel: "This session",
      officeSessionGroupLabel: "Session group",
      officeSessionBinding: "Resolving this session's authorized root…",
      officeSessionContextFailed: "Cannot bind this session's authorized root: {reason}",
      officeUnauthorized: "Sign in to the host to read office activity",
      officeForbidden: "This account may not read office activity",
      officeEndpointMissing: "The host does not expose the office activity endpoint",
      officeRootNotAuthorized: "This session is not authorized for office activity",
      rolesTabHint: "Create roles here first, then tick them inside a team.",
      rolesTitle: "Role library",
      rolesDescription: "Create roles here first, then tick them as members under \"Teams\". The runtime registrar picks changes up in about 1 second — no restart needed.",
      teamsTitle: "Teams",
      teamsDescription: "Group roles into teams: every team is registered as an Agent preset — pick it in DSH's \"Agent presets\" to start a session.",
      teamBuiltinNote: "Built-in teams ship with the plugin; duplicate one to customise it.",
      teamBuiltinBadge: "Built-in",
      teamBuiltinCopy: "Duplicate as my team",
      teamEmpty: "No custom teams yet. Click \"New team\" to start.",
      teamAdd: "New team",
      teamRemove: "Remove",
      teamPresetUnknown: "Default preset: unknown (pick one under Agent presets and it will show here)",
      teamPresetDefault: "Default preset: {label}",
      teamPresetDefaultHint: "The team this session uses can be switched under Settings → Agent presets",
      teamPresetSwitchHint: "To switch, use Settings → Agent presets",
      teamPresetIdBadge: "Preset id: {id}",
      teamPresetSlug: "Preset id (slug, editable)",
      teamPresetIdFinal: "Final preset id: {id}",
      teamSlugPlaceholder: "e.g. writing",
      teamNewPresetHint: "Saving registers this team as an Agent preset, selectable in the Agent presets list.",
      teamSaveRegisterHint: "It appears in the Agent presets picker right after saving — no restart needed.",
      teamMemberWarn: "Member warning: {names} is empty or no longer in the role library (saving is still allowed).",
      teamMemberEmpty: "(empty member)",
      teamActiveBadge: "Current session",
      teamUnsaved: "Unnamed team",
      teamNamePlaceholder: "e.g. writing",
      teamLead: "Lead",
      teamLeadBadge: "Lead: {name}",
      teamLeadEmpty: "Pick members first",
      teamLeadHint: "The lead is the team's primary role, preferred when dispatching.",
      teamLeadDangling: "no longer a member",
      teamErrLeadNotMember: "The lead must be one of the members ticked for this team.",
      teamLeadNotLeadKind: "This role is not a lead type — saving will be rejected",
      teamLeadOnlyHint: "The lead dropdown only lists members of type \"Lead\"; set a role's type to Lead to make it selectable here.",
      teamLeadNoLeadMember: "This team has no member of type Lead: tick co-team-lead / co-orchestrator, or set a custom role's type to Lead.",
      teamLeadKindOnly: "This team already has a lead ({name}); only one Lead-type role is allowed per team",
      teamLeadPickFirst: "Tick a Lead-type role first — it will become the team lead",
      teamLeadKindChip: "Lead type · only one allowed",
      teamMemberLeadBadge: "Lead",
      teamErrLeadSingle: "A team can have only one lead",
      teamErrLeadRequired: "A Lead-type role is required",
      teamPreviewTitle: "Lead prompt preview ({count} member(s))",
      teamPreviewShow: "Show preview",
      teamPreviewHide: "Hide preview",
      teamPreviewHint: "Read-only: isomorphic with the registered persona and updates as you tick members.",
      teamPreviewEmpty: "(tick members and the lead prompt appears here in real time)",
      "tier.mainAgent": "Main agent · orchestration only",
      roleToolMainAgent: "Main agent preset (delegation tools included)",
      roleDetailMainAgent: "The main agent has no tier; its tools come from the session's agent preset.",
      teamMemberCount: "{count} member(s)",
      teamName: "Team name",
      teamDescription: "Description",
      teamMembers: "Members (built-in / custom roles)",
      teamMembersEmpty: "Create a custom role in the Role library below first.",
      teamBuiltinGroup: "Built-in roles",
      teamCustomGroup: "Custom roles",
      teamSavedLabel: "Save & register preset",
      teamSaved: "Saved and registered as an Agent preset — visible in the Agent presets picker in about 1 second, no restart needed.",
      teamDirty: "Unsaved changes.",
      teamErrSummary: "{count} invalid field(s), highlighted in red. Nothing was saved.",
      teamErrNameRequired: "Team name is required.",
      teamErrMembersRequired: "Pick at least one member.",
      teamErrIdFormat: "Team id must be kebab-case.",
      teamErrIdDuplicate: "Team id duplicates another team.",
      teamActiveCleared: "The active team was removed; \"Active\" has been cleared.",
      teamIdHint: "id: {id}",
      roleName: "Name",
      roleDescription: "Description",
      rolePrompt: "Prompt",
      roleTier: "Access tier",
      roleAdd: "Add role",
      roleRemove: "Remove",
      roleEmpty: "No custom roles yet. Click \"Add role\" to start.",
      roleSaved: "Saved. Takes effect in about 1 second — no restart needed.",
      roleDirty: "Unsaved changes.",
      roleSavedLabel: "Save",
      roleUnsaved: "Unnamed role",
      roleErrSummary: "{count} invalid field(s), highlighted in red. Nothing was saved.",
      roleErrNameRequired: "Name is required.",
      roleErrNameFormat: "Name must be kebab-case (lowercase letters/digits joined by -).",
      roleErrNameBuiltin: "Name collides with a built-in role.",
      roleErrNameDuplicate: "Name duplicates another custom role.",
      roleErrDescription: "Description is required.",
      roleErrPrompt: "Prompt is required.",
      roleKind: "Role type",
      roleKindLead: "Lead",
      roleKindMember: "Member",
      roleKindHint: "Only a Lead role can be a team's lead; a Member role can only be dispatched as a team member.",
      roleErrKind: "Pick a role type.",
      // ── Role details (tier / prompt / bound tools) shared by all three surfaces ──
      "tier.ro": "Read-only",
      "tier.ro-net": "Read-only + web",
      "tier.rw": "Read-write",
      "tier.rw-shell": "Read-write + shell",
      "tier.cordis": "Plugin authoring",
      "tier.unknown": "Unknown tier",
      roleDetailToggle: "View details",
      roleDetailCollapse: "Collapse",
      roleDetailTier: "Tier",
      roleDetailPrompt: "Prompt",
      roleDetailTools: "Bound tools",
      roleToolCount: "{count} tool(s)",
      roleDetailNoPrompt: "(no prompt)",
      roleDetailContent: "Full text",
      roleDetailContentHint: "Built-in skill text — click to expand",
      roleDetailContentCustom: "Custom roles have no built-in text; the prompt above is the custom content.",
      roleDetailContentEmpty: "(this role has no built-in text)",
      roleDetailNoTools: "(this tier binds no tools)",
      roleDetailUnknownRole: "Unknown role: absent from both the catalog and the role library.",
      roleDetailBuiltinHint: "built-in, read-only",
      roleDetailCustomHint: "custom, read-only",
      roleDetailReadOnly: "Read-only view — edit the prompt in the role card's \"Prompt\" field.",
      roleDetailNameLabel: "Role name",
      roleDetailNoDescription: "(no responsibility set)",
      roleDetailModel: "Model",
      roleDetailModelInherit: "Inherit default",
      roleRestoreTemplate: "Restore template defaults",
      roleRestoreTemplateHint: "Refills every field from the current template",
      roleRestoreTemplateNone: "A blank role has no template to restore",
      roleDuplicate: "Save as copy",
      roleDuplicateHint: "Creates a new custom role from the current fields (name gets a -copy suffix).",
      roleGoEdit: "Edit role",
      // ── Built-in overrides (Config.roleOverrides) ──────────────────
      roleBuiltinBadge: "Built-in",
      roleBuiltinOverridden: "Overridden",
      roleBuiltinEdit: "Edit",
      roleOverrideTitle: "Override the built-in definition",
      roleOverrideNameNote: "A built-in role name cannot be changed.",
      roleOverrideKindNote: "The role type is its identity and cannot be overridden.",
      roleOverridePromptNote: "Edits replace the built-in prompt; use \"Restore default\" to undo.",
      roleOverrideDiffNote: "Only fields that differ from the built-in default are written to roleOverrides.",
      roleOverrideReset: "Restore default",
      roleOverrideSave: "Save",
      roleOverrideCancel: "Cancel",
      roleOverrideEmptyPrompt: "An empty prompt counts as restoring the default and is not written.",
      roleOverrideTierInvalid: "Invalid tier — pick one of the listed tiers.",
      roleOverrideSaved: "Override saved.",
      roleOverrideFailed: "Saving the override failed. Please retry.",
      roleOverrideResetModelNote: "\"Restore default\" only restores prompt / tier / tools; reset the model separately in the Model block.",
      roleTemplateSection: "Start from a template",
      roleTemplateHint: "Picking a template fills in the name (-copy suffix avoids collisions), description, prompt, tier and bound tools.",
      roleTemplateBlank: "Blank role",
      roleTemplateBlankDesc: "Fill in name, description and prompt from scratch.",
      roleTemplateMain: "co-orchestrator · general orchestrator",
      roleTemplateMainDesc: "General orchestrator · dispatch only · no tier",
      roleTemplateBasedOn: "Based on template: {name}",
      roleTemplateReselect: "Pick another template",
      roleTemplateNone: "No template yet — prompt / tools / model stay disabled until you pick one.",
      roleToolCountSuffix: "{count} tools",
      roleToolsTitle: "Bound tools",
      roleToolsCount: "{count} tools selected",
      roleToolsTierHint: "Tier shortcut (click to check them all)",
      roleToolsEmpty: "No tools bound yet — saving falls back to the tier combination.",
      roleToolsShellWarn: "Shell is checked without file tools: the child agent cannot locate or edit files. Consider adding \"File access\".",
      roleModelTitle: "Model",
      roleModelBuiltinNote: "Prompt and tools are maintained by the plugin; model routing can be configured separately.",
      roleModelInherit: "Inherited",
      roleModelProvider: "Provider",
      roleModelModel: "Model",
      roleModelProviderDefault: "Inherit default (follow session)",
      roleModelPickProvider: "Pick a provider first",
      roleModelPickModel: "Pick a model",
      roleModelReasoning: "Reasoning effort",
      roleModelReasoningHint: "Default follows the session setting",
      roleModelEffortNowPrefix: "Current: ",
      roleModelEffortInherit: "Follow the session setting",
      roleModelEffortUnknown: "Unknown ({value})",
      roleModelEffortUnsupported: "This model does not support reasoning effort",
      roleModelMaxOutput: "Max output",
      roleModelMaxOutputPlaceholder: "e.g. 4000",
      roleModelReset: "Reset",
      roleMainBadge: "General orchestrator · dispatch only · no tier",
      roleMainNew: "New role from this template",
      roleMainDetail: "View details",
      roleTemplateNew: "New role from this template",
      roleSearchPlaceholder: "Search role name or responsibility…",
      roleSearchLabel: "Search role name or responsibility",
      roleSearchEmpty: "No matching roles: try another keyword, or clear the search to see all.",
      "effort.default": "Default",
      "effort.low": "Low",
      "effort.medium": "Medium",
      "effort.high": "High",
      toolGroupFile: "Files",
      toolGroupNet: "Web",
      toolGroupExec: "Execution",
      toolGroupOrch: "Orchestration",
      toolGroupExt: "External",
      "tool.tool-fs": "File access",
      "tool.tool-fs-search": "File search",
      "tool.tool-web": "Web fetch",
      "tool.tool-bash": "Shell (bash)",
      "tool.tool-pwsh": "Shell (pwsh)",
      "tool.tool-skill": "Skills",
      "tool.tool-todo": "Todo",
      "tool.tool-jobs": "Background jobs",
      "tool.tool-goal": "Goal",
      "tool.tool-ask-user": "Ask user",
      "tool.tool-delegation": "Delegation",
      "tool.mcp-github": "GitHub MCP",
      "gate.posix": "POSIX only",
      "gate.windows": "Windows only",
      "gate.mcp": "Needs MCP auth",
      builtinRolesTitle: "Built-in roles",
      builtinRolesDescription: "Built-in roles come from the plugin catalog; their prompts and bound tools are shown read-only and cannot be changed here.",
      teamTierDistribution: "Member tier mix",
      listSeparator: ", "
    };

    /** 无 locale 服务时的最小翻译（防止 props.t 缺失导致页面白屏）。 */
    function fallbackTranslate(key, params) {
      var template = zh[key] !== undefined ? zh[key] : key;
      if (!params) return template;
      return template.replace(/\{(\w+)\}/g, function (match, name) {
        return Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match;
      });
    }

    function messageOf(error) {
      if (!error) return "unknown error";
      if (typeof error === "string") return error;
      if (error.message) return error.message;
      return String(error);
    }

    function modelLabel(model) {
      var id = typeof model.id === "string" ? model.id : "";
      var name = typeof model.name === "string" ? model.name : "";
      return name !== "" && name !== id ? name + " (" + id + ")" : id;
    }

    function providerLabel(group) {
      var id = typeof group.id === "string" ? group.id : "";
      var name = typeof group.name === "string" ? group.name : "";
      return name !== "" && name !== id ? name + " (" + id + ")" : id;
    }

    /**
     * 从模型目录条目里抽出可选推理档位。
     * 契约（dsh-llm LlmModelReasoningInfo）：
     *   model.reasoning = { efforts: [{ id, name }], defaultEffort? }
     * 不支持的模型**整个 reasoning 字段缺失**（不是空数组）→ 返回空数组，调用方据此禁用控件。
     * @param model - modelCatalog() 的 groups[].models[] 单项（任意形状，逐项校验）。
     * @returns [{ id, label }]；label 优先取 effort.name，缺失时退回 id。
     */
    function reasoningEffortsOf(model) {
      var reasoning = model && typeof model === "object" ? model.reasoning : undefined;
      if (!reasoning || typeof reasoning !== "object") return [];
      var list = Array.isArray(reasoning.efforts) ? reasoning.efforts : [];
      var out = [];
      for (var i = 0; i < list.length; i += 1) {
        var effort = list[i];
        if (!effort || typeof effort !== "object") continue;
        var id = typeof effort.id === "string" ? effort.id : "";
        if (id === "") continue;
        var name = typeof effort.name === "string" ? effort.name : "";
        out.push({ id: id, label: name !== "" ? name : id });
      }
      return out;
    }

    /**
     * 行的推理强度归一为字符串（缺字段 / 非字符串都当空串 = 不配置，继承父会话）。
     * 注意不能用 row.reasoningEffort !== "" 直接判断：老数据没有该键，undefined !== "" 为真。
     */
    function effortOf(row) {
      return row && typeof row.reasoningEffort === "string" ? row.reasoningEffort : "";
    }

    /* ── 纯数据层：settings value.skills ↔ 编辑行 ─────────────────── */

    function emptyRow(name) {
      return { name: name, provider: "", model: "", reasoningEffort: "", extra: {} };
    }

    function copyRow(row) {
      var extra = {};
      for (var key in row.extra) {
        if (Object.prototype.hasOwnProperty.call(row.extra, key)) extra[key] = row.extra[key];
      }
      return {
        name: row.name,
        provider: row.provider,
        model: row.model,
        reasoningEffort: effortOf(row),
        extra: extra
      };
    }

    /**
     * 把 settings 里的 skills 数组转成编辑行。
     * 除 name/provider/model/reasoningEffort 之外的字段（maxTokens 等）原样收进 extra，写回时保留。
     * @param skills - configForms 快照里的 value.skills（任意形状，逐项校验）。
     * @returns 编辑行数组（顺序与存储顺序一致）。
     */
    function rowsFromSkills(skills) {
      var rows = [];
      if (!Array.isArray(skills)) return rows;
      for (var i = 0; i < skills.length; i += 1) {
        var entry = skills[i];
        if (!entry || typeof entry.name !== "string" || entry.name === "") continue;
        var extra = {};
        for (var key in entry) {
          if (!Object.prototype.hasOwnProperty.call(entry, key)) continue;
          // reasoningEffort 已提升为一等字段，不能再进 extra，否则写回时会重复/冲突。
          if (key === "name" || key === "provider" || key === "model" || key === "reasoningEffort") continue;
          extra[key] = entry[key];
        }
        rows.push({
          name: entry.name,
          provider: typeof entry.provider === "string" ? entry.provider : "",
          model: typeof entry.model === "string" ? entry.model : "",
          reasoningEffort: typeof entry.reasoningEffort === "string" ? entry.reasoningEffort : "",
          extra: extra
        });
      }
      return rows;
    }

    /**
     * 编辑行 → 待写入的 skills 数组。
     * 规则（第 1 条是正确性关键）：
     *   1. provider 为空 → 整行不写入（= 继承父模型）；否则 delegate 会拿空 provider 建路由。
     *   2. model 为空 → 不写 model 键（供应商默认模型），绝不写空字符串（否则 UNKNOWN_MODEL）。
     *   3. reasoningEffort 为空 → 不写该键（绝不写空串），继承父会话的推理强度。
     *   4. extra（maxTokens 等）与未知 skill 名原样保留，不静默丢配置。
     * @param rows - 编辑行数组。
     * @returns 可提交给 configForms.mutate 的 skills 数组。
     */
    function rowsToSkills(rows) {
      var out = [];
      if (!Array.isArray(rows)) return out;
      for (var i = 0; i < rows.length; i += 1) {
        var row = rows[i];
        if (!row || typeof row.name !== "string" || row.name === "") continue;
        var provider = typeof row.provider === "string" ? row.provider : "";
        if (provider === "") continue;
        var item = {};
        for (var key in row.extra) {
          if (!Object.prototype.hasOwnProperty.call(row.extra, key)) continue;
          if (key === "reasoningEffort") continue; // 以一等字段为准，不让 extra 覆盖/重复
          item[key] = row.extra[key];
        }
        item.name = row.name;
        item.provider = provider;
        var model = typeof row.model === "string" ? row.model : "";
        if (model !== "") item.model = model;
        var effort = effortOf(row);
        if (effort !== "") item.reasoningEffort = effort;
        out.push(item);
      }
      return out;
    }

    /** 已知 13 个代理按固定顺序，未知 skill 名按存储顺序追加（不丢用户配置）。 */
    function displayRows(stored) {
      var known = {};
      var unknown = [];
      for (var i = 0; i < stored.length; i += 1) {
        if (SKILL_NAMES.indexOf(stored[i].name) >= 0) known[stored[i].name] = stored[i];
        else unknown.push(stored[i]);
      }
      var rows = [];
      for (var j = 0; j < SKILL_NAMES.length; j += 1) {
        var name = SKILL_NAMES[j];
        rows.push(known[name] !== undefined ? known[name] : emptyRow(name));
      }
      for (var k = 0; k < unknown.length; k += 1) rows.push(unknown[k]);
      return rows;
    }

    /* ── 纯数据层：Config.customRoles ↔ 编辑行 ────────────────────── */

    /**
     * 角色类型（队长 / 队员）的合法值；其余（缺省 / 脏值）返回 ""。
     * 与 src/roles.ts 的 RoleKind 逐字一致，"": 「还没选」= 必填校验会拦下的状态。
     */
    function roleKindValue(value) {
      return value === "lead" || value === "member" ? value : "";
    }

    function emptyRole() {
      // kind = "": 新建空白角色默认不选类型，由用户在表单里显式选（必填）。
      return { name: "", description: "", prompt: "", tier: "ro", kind: "", tools: [] };
    }

    function copyRole(role) {
      var tools = [];
      var list = role && Array.isArray(role.tools) ? role.tools : [];
      for (var i = 0; i < list.length; i += 1) {
        if (typeof list[i] === "string" && list[i] !== "" && tools.indexOf(list[i]) < 0) tools.push(list[i]);
      }
      return {
        name: typeof role.name === "string" ? role.name : "",
        description: typeof role.description === "string" ? role.description : "",
        prompt: typeof role.prompt === "string" ? role.prompt : "",
        tier: ROLE_TIERS.indexOf(role.tier) >= 0 ? role.tier : "ro",
        kind: roleKindValue(role.kind),
        tools: tools
      };
    }

    /**
     * Config.customRoles → 编辑行。
     * 老配置没有该字段（undefined）时返回空数组，页面按「还没有自定义角色」展示。
     * @param roles - configForms 快照里的 value.customRoles（任意形状，逐项校验）。
     * @returns 编辑行数组。
     */
    function rowsFromCustomRoles(roles) {
      var rows = [];
      if (!Array.isArray(roles)) return rows;
      for (var i = 0; i < roles.length; i += 1) {
        var entry = roles[i];
        if (!entry || typeof entry !== "object") continue;
        var row = copyRole(entry);
        // 老配置没有 kind：运行时按 member 解析（src/roles.ts 的 resolveRoleKind 兜底），
        // 这里同口径补上，免得一次「保存」把用户的存量角色卡在「必填」校验上。
        if (row.kind === "") row.kind = "member";
        rows.push(row);
      }
      return rows;
    }

    /** 编辑行 → 待写入的 customRoles 数组（只写受控字段：name/description/prompt/tier/tools）。 */
    function rolesToCustomRoles(rows) {
      var out = [];
      if (!Array.isArray(rows)) return out;
      for (var i = 0; i < rows.length; i += 1) {
        var role = rows[i];
        if (!role || typeof role !== "object") continue;
        out.push(copyRole(role));
      }
      return out;
    }

    /* ── 纯数据层：Config.roleOverrides（内置角色的字段级覆盖） ─────── */

    /**
     * 允许被 override 覆盖的档位：五个可委派档位 + 内置主代理档位 "main"
     * （co-orchestrator 在目录里就是 main，覆盖它不能把档位改成未知值）。
     */
    var OVERRIDE_TIERS = ROLE_TIERS.concat(["main"]);

    /** 内置角色在 ROLE_CATALOG 里的条目（缺省 / 形状不对返回 null）。 */
    function builtinRoleOf(name) {
      var key = typeof name === "string" ? name : "";
      var roles = ROLE_CATALOG && ROLE_CATALOG.roles ? ROLE_CATALOG.roles : {};
      if (key === "" || !Object.prototype.hasOwnProperty.call(roles, key)) return null;
      var entry = roles[key];
      return entry && typeof entry === "object" ? entry : null;
    }

    /** 档位 → 工具 id 列表（与「角色库」里 customRoles[].tools 同一口径）。 */
    function toolIdsOfTier(tier) {
      var list = tierToolsOf(tier);
      var out = [];
      for (var i = 0; i < list.length; i += 1) {
        var id = toolIdOfPlugin(list[i].plugin);
        if (id !== "" && out.indexOf(id) < 0) out.push(id);
      }
      return out;
    }

    /** 工具 id 列表 → 详情面板用的只读工具项（与 tierToolsOf 同形状）。 */
    function toolsFromIds(ids) {
      var out = [];
      var list = Array.isArray(ids) ? ids : [];
      for (var i = 0; i < list.length; i += 1) {
        var item = toolItemOf(list[i]);
        if (item === null) continue;
        out.push({
          plugin: item.plugin,
          pluginShort: pluginShortName(item.plugin),
          label: "",
          note: ""
        });
      }
      return out;
    }

    /** 工具 id 列表去重成字符串数组（顺序保留）。 */
    function normalizeToolIds(list) {
      var out = [];
      var source = Array.isArray(list) ? list : [];
      for (var i = 0; i < source.length; i += 1) {
        if (typeof source[i] !== "string" || source[i] === "") continue;
        if (out.indexOf(source[i]) < 0) out.push(source[i]);
      }
      return out;
    }

    /** 两组工具 id 是否等价（顺序无关）。 */
    function sameToolIds(left, right) {
      var a = normalizeToolIds(left).slice().sort();
      var b = normalizeToolIds(right).slice().sort();
      if (a.length !== b.length) return false;
      for (var i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
      return true;
    }

    /** 单条 override 归一：只保留 name / description / prompt / tier / tools。 */
    function copyOverride(item) {
      var out = { name: "" };
      if (!item || typeof item !== "object") return out;
      out.name = typeof item.name === "string" ? item.name.trim() : "";
      if (typeof item.description === "string") out.description = item.description;
      if (typeof item.prompt === "string") out.prompt = item.prompt;
      if (typeof item.tier === "string" && OVERRIDE_TIERS.indexOf(item.tier) >= 0) out.tier = item.tier;
      var tools = normalizeToolIds(item.tools);
      if (tools.length > 0) out.tools = tools;
      return out;
    }

    /** Config.roleOverrides → 归一数组（空名 / 非对象条目跳过，同名校后者覆盖前者）。 */
    function rowsFromOverrides(list) {
      var out = [];
      if (!Array.isArray(list)) return out;
      for (var i = 0; i < list.length; i += 1) {
        var row = copyOverride(list[i]);
        if (row.name === "") continue;
        var replaced = false;
        for (var j = 0; j < out.length; j += 1) {
          if (out[j].name !== row.name) continue;
          out[j] = row;
          replaced = true;
          break;
        }
        if (!replaced) out.push(row);
      }
      return out;
    }

    /** 按角色名取 override（找不到返回 null）。 */
    function findOverride(list, name) {
      var key = typeof name === "string" ? name.trim() : "";
      if (key === "") return null;
      var rows = Array.isArray(list) ? list : [];
      for (var i = 0; i < rows.length; i += 1) {
        if (rows[i] && rows[i].name === key) return rows[i];
      }
      return null;
    }

    /**
     * 内置默认 + 编辑草稿 → **只含差异字段**的 override。
     * 规则（与 src/roles.ts 的合并语义对齐）：
     *   - description / prompt：与内置默认（含首尾空白）不同才写；prompt 留空 = 恢复默认，不写；
     *   - tier：必须是合法档位且与内置不同才写；
     *   - tools：留空 = 沿用档位推导，不写；否则与「内置档位推导出的工具集」不同才写。
     * 没有任何差异 → 返回 null（调用方据此从数组里删掉该条）。
     * @param name - 内置角色名
     * @param draft - { description, prompt, tier, tools }
     */
    function diffOverrideOf(name, draft) {
      var base = builtinRoleOf(name);
      if (base === null || !draft || typeof draft !== "object") return null;
      var source = draft;
      var out = { name: typeof name === "string" ? name.trim() : "" };
      var changed = false;
      var baseDescription = typeof base.description === "string" ? base.description : "";
      var draftDescription = typeof source.description === "string" ? source.description : "";
      if (draftDescription.trim() !== baseDescription.trim()) {
        out.description = draftDescription;
        changed = true;
      }
      var basePrompt = typeof base.brief === "string" ? base.brief : "";
      var draftPrompt = typeof source.prompt === "string" ? source.prompt : "";
      if (draftPrompt.trim() !== "" && draftPrompt.trim() !== basePrompt.trim()) {
        out.prompt = draftPrompt;
        changed = true;
      }
      var baseTier = typeof base.tier === "string" ? base.tier : "";
      var draftTier = typeof source.tier === "string" && OVERRIDE_TIERS.indexOf(source.tier) >= 0 ? source.tier : "";
      if (draftTier !== "" && draftTier !== baseTier) {
        out.tier = draftTier;
        changed = true;
      }
      var draftTools = normalizeToolIds(source.tools);
      if (draftTools.length > 0 && !sameToolIds(draftTools, toolIdsOfTier(baseTier))) {
        out.tools = draftTools;
        changed = true;
      }
      return changed ? out : null;
    }

    /**
     * 把一条编辑草稿写回 override 表：差异为空 → 删除该条；否则替换 / 追加。
     * @param overrides - 现有 override 数组（任意形状，逐项归一）
     * @param draft - { name, description, prompt, tier, tools }
     * @returns 待写入 Config.roleOverrides 的新数组
     */
    function applyOverrideDraft(overrides, draft) {
      var list = rowsFromOverrides(overrides);
      var name = draft && typeof draft.name === "string" ? draft.name.trim() : "";
      var patch = name !== "" ? diffOverrideOf(name, draft) : null;
      var out = [];
      var placed = false;
      for (var i = 0; i < list.length; i += 1) {
        if (list[i].name !== name) {
          out.push(list[i]);
          continue;
        }
        // 同名的重复条目一并丢弃（手改坏的配置在这里自愈）。
        if (patch !== null && !placed) {
          out.push(patch);
          placed = true;
        }
      }
      if (patch !== null && !placed) out.push(patch);
      return out;
    }

    /* ── 纯数据层：绑定工具分组 / 角色模板（模板新建用） ───────────── */

    /**
     * 工具分组：id 就是写进 Config.customRoles[].tools 的插件 id
     * （与 schema index.ts:152 的 `z.array(z.string().min(1))` 同口径，不做形状校验）。
     * gate 只是展示用的门控说明（bash 仅 POSIX / pwsh 仅 Windows / mcp 需授权）。
     */
    var TOOL_GROUPS = [
      {
        id: "file",
        labelKey: "toolGroupFile",
        items: [
          { id: "tool-fs", plugin: "dsh-tool-fs" },
          { id: "tool-fs-search", plugin: "dsh-tool-fs-search" }
        ]
      },
      {
        id: "net",
        labelKey: "toolGroupNet",
        items: [{ id: "tool-web", plugin: "dsh-tool-web" }]
      },
      {
        id: "exec",
        labelKey: "toolGroupExec",
        items: [
          { id: "tool-bash", plugin: "dsh-tool-bash", gate: "posix" },
          { id: "tool-pwsh", plugin: "dsh-tool-pwsh", gate: "windows" }
        ]
      },
      {
        id: "orch",
        labelKey: "toolGroupOrch",
        items: [
          { id: "tool-skill", plugin: "dsh-tool-skill" },
          { id: "tool-todo", plugin: "dsh-tool-todo" },
          { id: "tool-jobs", plugin: "dsh-tool-jobs" },
          { id: "tool-goal", plugin: "dsh-tool-goal" },
          { id: "tool-ask-user", plugin: "dsh-tool-ask-user" },
          { id: "tool-delegation", plugin: "dsh-tool-delegation" }
        ]
      },
      {
        id: "ext",
        labelKey: "toolGroupExt",
        items: [{ id: "mcp-github", plugin: "mcp-github", gate: "mcp" }]
      }
    ];

    /** 单个工具项在 TOOL_GROUPS 里的登记（找不到返回 null）。 */
    function toolItemOf(id) {
      for (var g = 0; g < TOOL_GROUPS.length; g += 1) {
        var items = TOOL_GROUPS[g].items;
        for (var i = 0; i < items.length; i += 1) if (items[i].id === id) return items[i];
      }
      return null;
    }

    /**
     * 角色目录里的插件短名 → 本页工具 id。
     * pluginShortName 已经剥掉 dsh-tool- 前缀（dsh-tool-fs → fs），所以这里补回 tool-；
     * dsh-tool-web-search / dsh-tool-web-fetch 都归到 tool-web；mcp-github 原样保留。
     */
    function toolIdOfPlugin(plugin) {
      var short = pluginShortName(plugin);
      if (short.indexOf("mcp-") === 0) return short;
      if (short.indexOf("web") === 0) return "tool-web";
      return "tool-" + short;
    }

    /** 档位对应的工具 id 列表（点档位快捷按钮时批量勾选它）。 */
    function tierToolIds(tier) {
      var list = tierToolsOf(tier);
      var out = [];
      for (var i = 0; i < list.length; i += 1) {
        var id = toolIdOfPlugin(list[i] && list[i].plugin ? list[i].plugin : "");
        if (id !== "" && out.indexOf(id) < 0) out.push(id);
      }
      return out;
    }

    /** 勾了 Shell 却没勾文件工具 → 回调里没法定位文件，给一条黄色提示。 */
    function shellWithoutFs(tools) {
      var list = Array.isArray(tools) ? tools : [];
      var hasShell = list.indexOf("tool-bash") >= 0 || list.indexOf("tool-pwsh") >= 0;
      return hasShell && list.indexOf("tool-fs") < 0;
    }

    /**
     * 模板清单：18 个内置角色 → 空白角色（co-team-lead / co-team-member 亦在内）。
     * 数据全部来自构建期生成的 ROLE_CATALOG，运行期零 IO。
     * 注意：co-orchestrator 的提示词写死了成员名单，**不再作为模板**（它仍是会话主代理）。
     */
    function roleTemplateList() {
      var roles = ROLE_CATALOG && ROLE_CATALOG.roles ? ROLE_CATALOG.roles : {};
      var out = [];
      for (var i = 0; i < BUILTIN_ROLE_NAMES.length; i += 1) {
        var name = BUILTIN_ROLE_NAMES[i];
        var entry = roles[name] && typeof roles[name] === "object" ? roles[name] : null;
        var tier = entry && typeof entry.tier === "string" ? entry.tier : "";
        var tools = tierToolIds(tier);
        out.push({
          id: name,
          name: name,
          main: false,
          description: entry && typeof entry.description === "string" ? entry.description : "",
          brief: entry && typeof entry.brief === "string" ? entry.brief : "",
          tier: tier,
          // 模板自带类型：新建角色按模板预填「角色类型」（co-orchestrator / co-team-lead → lead，
          // 其余 → member）。目录缺 kind 时由 roleKindOf 的兜底名单补上。
          kind: roleKindOf(name),
          tools: tools
        });
      }
      out.push({
        id: "blank", name: "", blank: true, main: false,
        description: "", brief: "", tier: "", kind: "", tools: []
      });
      return out;
    }

    /** 按 id 取模板（空白角色用 id=""）。 */
    function templateOf(id) {
      var list = roleTemplateList();
      for (var i = 0; i < list.length; i += 1) if (list[i].id === id) return list[i];
      return null;
    }

    /** 模板新建的默认名：加 -copy 后缀防与内置角色重名，重复时再追加序号。 */
    function templateRoleName(base, taken) {
      var raw = typeof base === "string" && base !== "" ? base : "co-role";
      var used = Array.isArray(taken) ? taken : [];
      var candidate = raw + "-copy";
      var n = 2;
      while (used.indexOf(candidate) >= 0) {
        candidate = raw + "-copy-" + n;
        n += 1;
      }
      return candidate;
    }

    /**
     * 角色库搜索匹配（纯函数）：关键词与「角色名 + 职责」文本的**不区分大小写**子串匹配。
     * 只影响渲染过滤，不改任何数据；关键词为空（含纯空格）时全部命中。
     */
    function roleMatchesSearch(keyword, text) {
      var needle = typeof keyword === "string" ? keyword.trim().toLowerCase() : "";
      if (needle === "") return true;
      var haystack = typeof text === "string" ? text.toLowerCase() : "";
      return haystack.indexOf(needle) >= 0;
    }

    /**
     * 提交前的前端校验：违反任一条就不写配置（写进去会污染技能表或让子代理拿错档位）。
     * 规则：name 必填 + kebab-case + 不撞内置 SKILL_NAMES + 表内不重名；description / prompt 非空。
     * @returns 与 rows 等长的错误数组，空串表示该字段合法。
     */
    function validateRoles(rows) {
      var errors = [];
      var counts = {};
      var list = Array.isArray(rows) ? rows : [];
      var i;
      for (i = 0; i < list.length; i += 1) {
        var name = list[i] && typeof list[i].name === "string" ? list[i].name : "";
        if (name === "") continue;
        counts[name] = (counts[name] || 0) + 1;
      }
      for (i = 0; i < list.length; i += 1) {
        var role = list[i] || {};
        var raw = typeof role.name === "string" ? role.name : "";
        var error = { name: "", description: "", prompt: "", kind: "" };
        if (raw === "") error.name = "nameRequired";
        else if (!ROLE_NAME_PATTERN.test(raw)) error.name = "nameFormat";
        else if (SKILL_NAMES.indexOf(raw) >= 0) error.name = "nameBuiltin";
        else if (counts[raw] > 1) error.name = "nameDuplicate";
        if (typeof role.description !== "string" || role.description.trim() === "") error.description = "required";
        if (typeof role.prompt !== "string" || role.prompt.trim() === "") error.prompt = "required";
        // 角色类型必填：漏选时保存直接被拦（空白角色尤其容易漏，它默认不选）。
        if (roleKindValue(role.kind) === "") error.kind = "kindRequired";
        errors.push(error);
      }
      return errors;
    }

    /** 错误表里被标红的字段数（0 = 可以提交）。 */
    function countRoleErrors(errors) {
      var count = 0;
      for (var i = 0; i < errors.length; i += 1) {
        var error = errors[i] || {};
        if (error.name !== "") count += 1;
        if (error.description !== "") count += 1;
        if (error.prompt !== "") count += 1;
        if (error.kind !== "") count += 1;
      }
      return count;
    }

    /* ── 纯数据层：Config.teams ↔ 编辑行 ─────────────────────────── */

    /** 团队 id 的合法形状，与服务端 Team.id 的 pattern 一致。 */
    var TEAM_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

    /** 团队预设 id 的固定前缀：注册器把团队落成一个叫 `cohub-team-<slug>` 的 Agent 预设。 */
    var TEAM_PRESET_PREFIX = "cohub-team-";

    /**
     * 团队 → Agent 预设 id：与 src/team-presets.ts 的 teamPresetId **同一条规则**：
     * 显式 presetId 优先，否则按 `cohub-team-<团队 id>` 推导（服务端注册时用的就是它）。
     * 空串 / 纯空白视为「未配置」。
     */
    function teamPresetId(team) {
      var declared = team && typeof team.presetId === "string" ? team.presetId.trim() : "";
      if (declared !== "") return declared;
      return TEAM_PRESET_PREFIX + (team && typeof team.id === "string" ? team.id.trim() : "");
    }

    /**
     * 编辑面板里那个 **可改的** slug 输入框的值：
     *   1. 用户手改过（slugEdited）→ 原样返回他填的（允许暂时不合法，交给 validateTeams 标红）；
     *   2. 否则显式 presetId 剥掉 `cohub-team-` 前缀（配置里手写过 prefix 形式时）；
     *   3. 再退到团队 id —— 中文名折成空串时 id 已被 uniqueTeamId 兜底成 "team"，所以这里是 "team"。
     * 这就是根修点：中文团队名默认 slug 只能是 "team"，现在用户可以亲手填成 writing。
     */
    function teamSlugOf(team) {
      if (team && team.slugEdited === true) return typeof team.slug === "string" ? team.slug : "";
      var declared = team && typeof team.presetId === "string" ? team.presetId.trim() : "";
      if (declared.indexOf(TEAM_PRESET_PREFIX) === 0 && declared.length > TEAM_PRESET_PREFIX.length) {
        return declared.slice(TEAM_PRESET_PREFIX.length);
      }
      var id = team && typeof team.id === "string" ? team.id.trim() : "";
      return id !== "" ? id : "team";
    }

    /**
     * 卡片徽标与输入框右侧提示共用的「最终预设 id」：
     * 手改过 → `cohub-team-<手填值>`；否则沿用 teamPresetId（显式 presetId，或 cohub-team-<id>）。
     * 落库规则见 teamsToConfig —— 三处口径必须一致，否则「提示的 id」和「注册出来的 id」会漂。
     */
    function teamPresetIdOf(team) {
      if (team && team.slugEdited === true) return TEAM_PRESET_PREFIX + teamSlugOf(team);
      return teamPresetId(team);
    }

    /**
     * 团队 id 生成：name 转 kebab-case（小写、非字母数字折成单连字符、去首尾连字符）。
     * 中文名折完是空串（ASCII 折叠规则，不做音译）→ 返回 ""，由 uniqueTeamId 兜底成 "team"。
     */
    function kebabIdOf(name) {
      var raw = typeof name === "string" ? name.trim().toLowerCase() : "";
      if (raw === "") return "";
      return raw.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    }

    /**
     * 生成不与 taken 冲突的团队 id：基准可用直接用，否则依次加 -2 / -3 …
     * （最多到 -99；极端情况退回时间戳后缀——宁可 id 难看，也不让两个团队撞 id，
     *  否则 Config.activeTeam 的含义就有歧义）。
     * @param name - 团队显示名（可中文；折叠为空时基准取 "team"）。
     * @param taken - 已被占用的 id 列表（其他团队）。
     */
    function uniqueTeamId(name, taken) {
      var base = kebabIdOf(name);
      if (base === "") base = "team";
      var used = {};
      var list = Array.isArray(taken) ? taken : [];
      for (var i = 0; i < list.length; i += 1) {
        if (typeof list[i] === "string") used[list[i]] = true;
      }
      if (used[base] !== true) return base;
      for (var n = 2; n <= 99; n += 1) {
        var candidate = base + "-" + n;
        if (used[candidate] !== true) return candidate;
      }
      return base + "-" + String(Date.now());
    }

    /**
     * 团队的有效队长（默认值规则唯一入口，下拉框默认选中与保存写回都用它）：
     *   1. 显式 lead 且（∈ members **或就是 co-orchestrator**）→ 用它；
     *   2. lead 为空（或悬空）且成员含 co-orchestrator → 选 co-orchestrator（主代理天然是调度者）；
     *   3. 否则取第一个成员；没有成员 → ""。
     *
     * ① 的 co-orchestrator 例外：主代理是团队队长而**不是子代理成员**，内置团队的 members
     * 只列专职子代理（见 src/builtin-teams.ts，dev 的 lead = co-orchestrator）。不放宽就会把
     * 「开发团队」的队长静默回退成 members[0]（co-fixer），与服务端 team-presets.ts 的
     * resolveTeamLead 口径漂移。用户自建团队的保存校验仍要求 lead ∈ members（validateTeams），
     * 这里只影响展示与写回默认值。
     */
    function effectiveTeamLead(team, customRows) {
      var members = team && Array.isArray(team.members) ? team.members : [];
      var lead = team && typeof team.lead === "string" ? team.lead : "";
      // 显式 lead 除了「是成员 / 是主代理」之外还要求**类型是队长**：队员类型当队长时
      // 服务端 resolveTeamLead 会静默回退（人格与配置不一致），客户端按「没指定」处理。
      if (lead !== "" && (members.indexOf(lead) >= 0 || lead === MAIN_AGENT_NAME)
        && roleKindOf(lead, customRows) === "lead") {
        return lead;
      }
      if (members.indexOf(MAIN_AGENT_NAME) >= 0) return MAIN_AGENT_NAME;
      for (var i = 0; i < members.length; i += 1) {
        if (roleKindOf(members[i], customRows) === "lead") return members[i];
      }
      return members.length > 0 && typeof members[0] === "string" ? members[0] : "";
    }

    /**
     * members 里**类型为队长**的角色（顺序即 members 顺序）。
     *
     * 唯一判据是 {@link roleKindOf}（与 src/roles.ts 的 resolveRoleKind 逐条对齐）：
     * 空名 / 非字符串 / 不在角色库的名字一律按 member 处理，故不会凭空多出队长。
     *
     * @param team - 团队编辑行（只用 members）
     * @param customRows - 角色库当前编辑行（自定义角色的 kind）
     * @returns 队长类型角色名数组（每次新建）
     */
    function leadKindMembersOf(team, customRows) {
      var out = [];
      var members = team && Array.isArray(team.members) ? team.members : [];
      for (var i = 0; i < members.length; i += 1) {
        var name = typeof members[i] === "string" ? members[i].trim() : "";
        if (name === "" || out.indexOf(name) >= 0) continue;
        if (roleKindOf(name, customRows) === "lead") out.push(name);
      }
      return out;
    }

    /**
     * 勾选 / 取消一个成员的**纯函数判定**（controller 与自测共用；不改入参）。
     *
     * 规则（一个团队最多一个队长类型角色）：
     *   ① 取消勾选 → 从 members 移除；取消的正是当前 lead → lead 清空（团队暂时无队长，
     *      保存时由 validateTeams 报「必须有一位队长类型角色」）；
     *   ② 勾选的是队长类型角色：
     *      - members 里还没有队长类型 → 允许，并**自动设为队长**；
     *      - members 里已有队长类型 → **拒绝**（members / lead 原样返回，rejected = 该角色名，
     *        currentLead = 现队长名，供 UI 提示）；
     *   ③ 勾选的是队员类型 → 照常加入，lead 不动。
     *
     * @param team - 团队编辑行（members / lead）
     * @param roleName - 被勾选 / 取消的角色名
     * @param customRows - 角色库当前编辑行（决定 kind）
     * @returns `{ members, lead, rejected, currentLead }`；rejected 非空 = 本次勾选被拒绝
     */
    function toggleMemberState(team, roleName, customRows) {
      var name = typeof roleName === "string" ? roleName.trim() : "";
      var members = team && Array.isArray(team.members) ? team.members.slice() : [];
      var lead = team && typeof team.lead === "string" ? team.lead : "";
      if (name === "") return { members: members, lead: lead, rejected: "", currentLead: "" };
      var at = members.indexOf(name);
      if (at >= 0) {
        members.splice(at, 1);
        return {
          members: members,
          lead: lead === name ? "" : lead,
          rejected: "",
          currentLead: ""
        };
      }
      var kind = roleKindOf(name, customRows);
      var leadsNow = leadKindMembersOf({ members: members }, customRows);
      if (kind === "lead" && leadsNow.length > 0) {
        return { members: members, lead: lead, rejected: name, currentLead: leadsNow[0] };
      }
      members.push(name);
      return {
        members: members,
        lead: kind === "lead" ? name : lead,
        rejected: "",
        currentLead: ""
      };
    }

    /** 成员职责缺失时的兜底文案（与 src/team-presets.ts 的 EMPTY_DUTY 逐字一致）。 */
    var EMPTY_DUTY = "（未填写职责）";

    /** 队长职责缺失时的兜底正文（与 src/team-presets.ts 的 body 兜底逐字一致）。 */
    var EMPTY_PERSONA = "你的职责：分析需求 → 委派给本团队的专职子代理 → 审核并汇总结果；绝不亲自操作文件（除非你本身是执行型角色）。";

    /**
     * 团队主代理 persona 的**本地重建**（团队编辑页的实时预览用），与
     * src/team-presets.ts 的 {@link buildTeamPersona} 同构：
     *
     *   ① 身份行：`你是 cohub 团队「<团队名>」的主代理（团队 id <id>；队长 <lead>）。`
     *   ② 队长职责全文（内置取 brief、自定义取 prompt；空则用运行时同一条兜底正文）
     *   ③ `团队成员（共 N 人）：` + 每行 `- <成员名>：<该角色 description>`，队长自己标「（你）」
     *
     * 三段用 `join("\n\n")` 拼（段间空一行），查不到的成员跳过并在计数里不出现——与运行时的
     * `persona skip unknown member` 同一口径，所以预览的 N 恒等于实际注册的 N。
     *
     * @param team - 团队编辑行（members / name / lead / id）
     * @param customRows - 角色库当前编辑行（自定义角色的 kind / prompt / description）
     * @param overrideRows - Config.roleOverrides（内置角色覆盖后，预览必须显示覆盖后的职责）
     * @returns { text, count }（count = 参与 persona 的成员数，即「共 N 人」）
     */
    function leadPersonaPreview(team, customRows, overrideRows) {
      var members = team && Array.isArray(team.members) ? team.members : [];
      var teamName = team && typeof team.name === "string" ? team.name.trim() : "";
      var teamId = teamSlugOf(team);
      var lead = effectiveTeamLead(team, customRows);
      var leadDetail = roleDetailOf(lead, customRows, overrideRows);
      var brief = typeof leadDetail.prompt === "string" ? leadDetail.prompt.trim() : "";
      var head = "你是 cohub 团队「" + teamName + "」的主代理（团队 id " + teamId +
        "；队长 " + (lead !== "" ? lead : "（未指定）") + "）。";
      var lines = [];
      for (var i = 0; i < members.length; i += 1) {
        var member = members[i];
        var detail = roleDetailOf(member, customRows, overrideRows);
        if (detail.promptSource === "none") continue;
        var duty = typeof detail.description === "string" ? detail.description.trim() : "";
        lines.push("- " + member + "：" + (duty !== "" ? duty : EMPTY_DUTY) + (member === lead ? "（你）" : ""));
      }
      var roster = lines.length > 0
        ? ["团队成员（共 " + lines.length + " 人）："].concat(lines).join("\n")
        : "团队成员（共 " + lines.length + " 人）：\n- （本团队没有可列出的成员）";
      return {
        text: [head, brief !== "" ? brief : EMPTY_PERSONA, roster].join("\n\n"),
        count: lines.length
      };
    }

    /**
     * 新建团队的草稿行（id 先占位，isNew 让改名时重算 id；保存时不外泄这些草稿标记）。
     * slug 初值 = 占位 id（中文名折空后 id 就是 "team"）；slugEdited=false 表示「还没手改，跟随推导」。
     */
    function emptyTeam(id) {
      return {
        id: id, name: "", description: "", members: [], lead: "", presetId: "",
        slug: typeof id === "string" ? id : "", slugEdited: false, isNew: true
      };
    }

    /** Config.teams 的一项 → 编辑行；members 只保留非空字符串。 */
    function copyTeam(team) {
      var members = [];
      var list = team && Array.isArray(team.members) ? team.members : [];
      for (var i = 0; i < list.length; i += 1) {
        if (typeof list[i] === "string" && list[i] !== "") members.push(list[i]);
      }
      return {
        id: team && typeof team.id === "string" ? team.id : "",
        name: team && typeof team.name === "string" ? team.name : "",
        description: team && typeof team.description === "string" ? team.description : "",
        members: members,
        // 显式 presetId 原样保留：它覆盖「cohub-team-<id>」的默认推导，不能让一次保存把它丢掉。
        presetId: team && typeof team.presetId === "string" ? team.presetId : "",
        // slug 输入框的值：手改过就原样带着（改名不再覆盖），没改过则跟着 id 重新推导。
        slug: team && team.slugEdited === true
          ? (typeof team.slug === "string" ? team.slug : "")
          : teamSlugOf(team),
        slugEdited: team && team.slugEdited === true,
        // lead 悬空（指向已取消勾选的角色）也原样保留：保存时由 validateTeams 拦下并标红。
        lead: team && typeof team.lead === "string" ? team.lead : "",
        isNew: false
      };
    }

    /**
     * Config.teams → 编辑行。老配置没有该字段（undefined）时返回空数组，页面按「还没有团队」展示。
     * @param teams - configForms 快照里的 value.teams（任意形状，逐项校验）。
     */
    function rowsFromTeams(teams) {
      var rows = [];
      if (!Array.isArray(teams)) return rows;
      for (var i = 0; i < teams.length; i += 1) {
        var entry = teams[i];
        if (!entry || typeof entry !== "object") continue;
        rows.push(copyTeam(entry));
      }
      return rows;
    }

    /**
     * 内置团队（构建期由 scripts/generate-role-catalog.ts 从 src/builtin-teams.ts 写进
     * ROLE_CATALOG.builtinTeams）。它们**不是用户配置**：不进 Config.teams，页面只读展示 +
     * 提供「复制为我的团队」。缺字段 / 形状不对的条目直接跳过，绝不抛错。
     */
    function builtinTeamsOf(catalog) {
      var source = catalog && Array.isArray(catalog.builtinTeams) ? catalog.builtinTeams : [];
      var out = [];
      for (var i = 0; i < source.length; i += 1) {
        var team = source[i];
        if (!team || typeof team !== "object") continue;
        if (typeof team.id !== "string" || team.id.trim() === "") continue;
        var members = [];
        var list = Array.isArray(team.members) ? team.members : [];
        for (var m = 0; m < list.length; m += 1) {
          if (typeof list[m] === "string" && list[m] !== "") members.push(list[m]);
        }
        out.push({
          id: team.id.trim(),
          name: typeof team.name === "string" && team.name.trim() !== "" ? team.name : team.id.trim(),
          description: typeof team.description === "string" ? team.description : "",
          members: members,
          lead: typeof team.lead === "string" ? team.lead : "",
          // 显式 presetId 必须保留：内置 dev 团队覆盖成 co-orchestrator（见 builtin-teams.ts），
          // 丢了这个字段 UI 就会把展示 id 推导成 `cohub-team-dev`，与注册日志对不上。
          presetId: typeof team.presetId === "string" ? team.presetId : "",
          builtin: true
        });
      }
      return out;
    }

    /** 编辑行 → 待写入的 teams 数组（只写受控字段，草稿标记不外泄）。 */
    function teamsToConfig(rows, customRows) {
      var out = [];
      if (!Array.isArray(rows)) return out;
      for (var i = 0; i < rows.length; i += 1) {
        var team = rows[i];
        if (!team || typeof team !== "object") continue;
        var members = Array.isArray(team.members) ? team.members.slice() : [];
        var item = {
          id: typeof team.id === "string" ? team.id : "",
          name: typeof team.name === "string" ? team.name : "",
          description: typeof team.description === "string" ? team.description : "",
          members: members,
          // lead 与 members 同一次 mutate 写入：空 lead 落成默认队长，配置文件里不留空。
          lead: effectiveTeamLead({ members: members, lead: team.lead }, customRows)
        };
        // 预设 id 落库规则（不新增 schema 字段，全走已有的 presetId）：
        //   - 用户手改过 slug → 写显式 presetId = `cohub-team-<手填值>`；
        //   - 没改过 → 沿用原显式 presetId（若有），否则省略，让注册器按 cohub-team-<id> 推导。
        var presetId = typeof team.presetId === "string" ? team.presetId.trim() : "";
        if (team.slugEdited === true) {
          var slug = typeof team.slug === "string" ? team.slug.trim() : "";
          presetId = slug !== "" ? TEAM_PRESET_PREFIX + slug : "";
        }
        if (presetId !== "") item.presetId = presetId;
        out.push(item);
      }
      return out;
    }

    /**
     * 团队校验（对齐服务端 Team schema，另加页面才判得了的 id 重复）：
     *   - name 去空白后非空；
     *   - members 至少 1 个；
     *   - 预设 id 的 slug 合法（kebab-case）且表内不重复（按最终 slug 判，手改过的也算）。
     * @returns 与 rows 等长的错误数组，空串表示该字段合法。
     */
    function validateTeams(rows, customRows) {
      var list = Array.isArray(rows) ? rows : [];
      var counts = {};
      var errors = [];
      var i;
      // 重名按 **最终 slug**（预设 id 的终段）统计：手填的 slug 撞上别人的 id 同样要拦。
      for (i = 0; i < list.length; i += 1) {
        var seeded = teamSlugOf(list[i]).trim();
        if (seeded === "") continue;
        counts[seeded] = (counts[seeded] || 0) + 1;
      }
      for (i = 0; i < list.length; i += 1) {
        var team = list[i] || {};
        var error = { name: "", members: "", id: "", lead: "" };
        var teamName = typeof team.name === "string" ? team.name.trim() : "";
        // 面板上标红的是 slug 输入框（沿用 error.id 这个键，渲染层与文案不用改）。
        var slug = teamSlugOf(team).trim();
        if (teamName === "") error.name = "nameRequired";
        if (!Array.isArray(team.members) || team.members.length === 0) error.members = "required";
        if (slug === "" || !TEAM_ID_PATTERN.test(slug)) error.id = "idFormat";
        else if (counts[slug] > 1) error.id = "idDuplicate";
        // 队长必须是本团队已勾选的成员；空 lead 合法（保存时按默认规则补成有效值）。
        var lead = typeof team.lead === "string" ? team.lead : "";
        // 空 lead 保存时会落成 effectiveTeamLead（默认队长），所以校验的必须是**将要写入的那个值**，
        // 否则会出现「校验通过但写进去的队长是队员类型」的静默错配。
        var written = lead !== "" ? lead : effectiveTeamLead(team, customRows);
        // 队长类型角色每队最多一个：先按 members 统计（同名重复只算一次），再逐条判定。
        var leadMembers = leadKindMembersOf(team, customRows);
        var memberCount = Array.isArray(team.members) ? team.members.length : 0;
        if (written !== "" && (!Array.isArray(team.members) || team.members.indexOf(written) < 0)) {
          error.lead = "notMember";
        } else if (memberCount > 0 && leadMembers.length === 0) {
          // members 非空却没有队长类型成员：此时 effectiveTeamLead 会回退成 members[0]（队员类型），
          // 落到下面只会报「不是队长类型」；真正的原因是「缺一个队长类型角色」，故优先报这条。
          error.lead = "leadRequired";
        } else if (leadMembers.length > 1) {
          error.lead = "leadSingle";
        } else if (written !== "" && roleKindOf(written, customRows) !== "lead") {
          // 队员类型当队长：服务端会静默回退成别的角色，这里直接拦截（提示语即「保存将被拒绝」）。
          error.lead = "notLeadKind";
        }
        errors.push(error);
      }
      return errors;
    }

    /** 团队错误表里被标红的字段数（0 = 可以提交）。 */
    function countTeamErrors(errors) {
      var count = 0;
      for (var i = 0; i < errors.length; i += 1) {
        var error = errors[i] || {};
        if (error.name !== "") count += 1;
        if (error.members !== "") count += 1;
        if (error.id !== "") count += 1;
        if (error.lead !== "") count += 1;
      }
      return count;
    }

    /**
     * 团队卡片标题：只认「字符串且去空白后非空」的 name，其余（"" / undefined / 纯空格 /
     * 非字符串）统一回退「未命名团队」。与角色标题同一口径——不能用 name 是否为空来猜，
     * 也不能把 undefined 直接渲染成空标题。
     */
    function teamTitle(team) {
      var name = team && typeof team.name === "string" ? team.name.trim() : "";
      return name !== "" ? name : null;
    }

    /** 角色是否主代理（co-orchestrator）：不绑定档位，工具由会话的 agent preset 决定。 */
    function isMainAgent(name) {
      return name === MAIN_AGENT_NAME;
    }

    /**
     * 档位标签的语义键：主代理走 "main"（专属文案），其余沿用 tier / unknown。
     * 渲染层拿它翻文案，纯函数层拿它做断言，两处口径不会漂。
     */
    function roleTierKey(detail) {
      if (isMainAgent(detail && detail.name)) return "main";
      return detail && detail.tierKnown === true ? detail.tier : "unknown";
    }

    /**
     * 成员候选：内置 16 角色 + customRoles（自定义与内置同名时不重复列出）。
     * customRoles 取「角色库」当前的编辑行，因此刚新建但未保存的角色也能先勾上。
     */
    function memberCandidates(customRows) {
      var builtin = [];
      for (var i = 0; i < BUILTIN_ROLE_NAMES.length; i += 1) builtin.push(BUILTIN_ROLE_NAMES[i]);
      var custom = [];
      var list = Array.isArray(customRows) ? customRows : [];
      for (var j = 0; j < list.length; j += 1) {
        var row = list[j] || {};
        var name = typeof row.name === "string" ? row.name : "";
        if (name === "" || builtin.indexOf(name) >= 0) continue;
        custom.push({ name: name, description: typeof row.description === "string" ? row.description : "" });
      }
      return { builtin: builtin, custom: custom };
    }

    /* ── 纯数据层：角色详情（档位 / 提示词 / 绑定工具），三处 UI 共用 ── */

    /**
     * 插件全名 → 短名。目录里写的是真实插件 id（dsh-tool-fs-search），
     * 窄卡片里只留工具段（fs-search），去掉 dsh-tool- / dsh- 前缀。
     */
    function pluginShortName(plugin) {
      var name = typeof plugin === "string" ? plugin : "";
      if (name.slice(0, 9) === "dsh-tool-") return name.slice(9);
      if (name.slice(0, 4) === "dsh-") return name.slice(4);
      return name;
    }

    /**
     * 档位的绑定工具清单（只读副本）。
     * 未知档位、目录缺字段、ROLE_CATALOG 缺失都返回空数组，绝不抛错。
     * @param tier - ro | ro-net | rw | rw-shell | cordis，或配置里写错的任意值。
     * @returns [{ plugin, pluginShort, label, note }]
     */
    function tierToolsOf(tier) {
      var tiers = ROLE_CATALOG && ROLE_CATALOG.tiers ? ROLE_CATALOG.tiers : {};
      var entry = typeof tier === "string" && Object.prototype.hasOwnProperty.call(tiers, tier) ? tiers[tier] : null;
      var list = entry && Array.isArray(entry.tools) ? entry.tools : [];
      var out = [];
      for (var i = 0; i < list.length; i += 1) {
        var tool = list[i] || {};
        out.push({
          plugin: typeof tool.plugin === "string" ? tool.plugin : "",
          pluginShort: pluginShortName(tool.plugin),
          label: typeof tool.label === "string" ? tool.label : "",
          note: typeof tool.note === "string" ? tool.note : ""
        });
      }
      return out;
    }

    /** 档位是否在 ROLE_CATALOG.tiers 里登记过（未知档位要优雅降级，不能裸值直显）。 */
    function tierKnown(tier) {
      var tiers = ROLE_CATALOG && ROLE_CATALOG.tiers ? ROLE_CATALOG.tiers : {};
      return typeof tier === "string" && tier !== "" && Object.prototype.hasOwnProperty.call(tiers, tier);
    }

    /**
     * 角色详情视图数据（纯函数，供角色库 / 团队成员 / 团队卡片共用）。
     *   内置角色 → ROLE_CATALOG.roles[name].brief（只读）
     *   自定义角色 → Config.customRoles[].prompt（只读）
     *   两者都没有 → tier/prompt 为空串、promptSource="none"，由 UI 显示未知角色文案。
     * @param name - 角色名（内置技能名或自定义角色名）。
     * @param customRows - 「角色库」当前编辑行（未保存的草稿也能查到）。
     * @param overrideRows - Config.roleOverrides（内置角色的字段级覆盖；缺省 = 全用内置默认）。
     */
    function roleDetailOf(name, customRows, overrideRows) {
      var roleName = typeof name === "string" ? name : "";
      var custom = null;
      var list = Array.isArray(customRows) ? customRows : [];
      for (var i = 0; i < list.length; i += 1) {
        var row = list[i] || {};
        if (roleName !== "" && row.name === roleName) {
          custom = row;
          break;
        }
      }
      var roles = ROLE_CATALOG && ROLE_CATALOG.roles ? ROLE_CATALOG.roles : {};
      var builtin = roleName !== "" && Object.prototype.hasOwnProperty.call(roles, roleName) ? roles[roleName] : null;
      var tier = "";
      var prompt = "";
      var description = "";
      var content = "";
      var source = "none";
      // 内置优先：校验层已禁止同名自定义角色（roleErrNameBuiltin），这里保持同一口径。
      if (builtin) {
        tier = typeof builtin.tier === "string" ? builtin.tier : "";
        prompt = typeof builtin.brief === "string" ? builtin.brief : "";
        description = typeof builtin.description === "string" ? builtin.description : "";
        // 完整技能正文（catalog 生成时写入）；自定义角色没有这份正文。
        content = typeof builtin.content === "string" ? builtin.content : "";
        source = "builtin";
      } else if (custom) {
        tier = typeof custom.tier === "string" ? custom.tier : "";
        prompt = typeof custom.prompt === "string" ? custom.prompt : "";
        description = typeof custom.description === "string" ? custom.description : "";
        source = "custom";
      }
      // 内置角色的字段级覆盖（Config.roleOverrides）：只影响展示，不夺权给自定义角色分支。
      var override = builtin ? findOverride(overrideRows, roleName) : null;
      var overridden = false;
      if (override !== null) {
        if (typeof override.tier === "string" && OVERRIDE_TIERS.indexOf(override.tier) >= 0) tier = override.tier;
        if (typeof override.prompt === "string" && override.prompt.trim() !== "") prompt = override.prompt;
        if (typeof override.description === "string") description = override.description;
        overridden = true;
      }
      var overrideTools = override && Array.isArray(override.tools) ? override.tools : null;
      var tools = overrideTools !== null && overrideTools.length > 0
        ? toolsFromIds(overrideTools)
        : tierToolsOf(tier);
      return {
        name: roleName,
        tier: tier,
        tierKnown: tierKnown(tier),
        toolCount: tools.length,
        tools: tools,
        prompt: prompt,
        promptSource: source,
        content: content,
        description: description,
        overridden: overridden,
        overrideTools: overrideTools
      };
    }

    /**
     * 角色类型解析（纯函数），优先级与运行时 src/roles.ts 的 resolveRoleKind **逐条对齐**：
     *   ① 自定义角色（角色库编辑行）里同名且 kind 合法 → 用它（同名覆盖内置）；
     *   ② ROLE_CATALOG.roles[name].kind（构建期从 BUILTIN_ROLE_KINDS 生成）；
     *   ③ 内置名单兜底（LEAD_ROLE_NAMES）→ 其余一律 "member"。
     * 未知角色 / 空名 / 脏值全部落到 "member"，与运行时一致，绝不抛错。
     *
     * @param name - 角色名
     * @param customRows - 角色库当前编辑行（未保存的草稿也算）
     * @returns "lead" | "member"
     */
    function roleKindOf(name, customRows) {
      var key = typeof name === "string" ? name.trim() : "";
      if (key === "") return "member";
      var list = Array.isArray(customRows) ? customRows : [];
      for (var i = 0; i < list.length; i += 1) {
        var row = list[i] || {};
        if (row.name !== key) continue;
        var customKind = roleKindValue(row.kind);
        if (customKind !== "") return customKind;
        break;
      }
      var roles = ROLE_CATALOG && ROLE_CATALOG.roles ? ROLE_CATALOG.roles : {};
      var entry = Object.prototype.hasOwnProperty.call(roles, key) ? roles[key] : null;
      var catalogKind = roleKindValue(entry && typeof entry === "object" ? entry.kind : "");
      if (catalogKind !== "") return catalogKind;
      return LEAD_ROLE_NAMES.indexOf(key) >= 0 ? "lead" : "member";
    }

    /**
     * 团队成员的档位分布：[{ tier, known, count }]，按 ROLE_TIERS 顺序，未知档位收尾。
     * 成员名查不到角色时归入 tier="unknown"，不会因为配置里多写一个名字而崩。
     */
    function tierDistributionOf(members, customRows, overrideRows) {
      var counts = {};
      var list = Array.isArray(members) ? members : [];
      for (var i = 0; i < list.length; i += 1) {
        var detail = roleDetailOf(list[i], customRows, overrideRows);
        var key = roleTierKey(detail) === "main" ? "main" : detail.tierKnown ? detail.tier : "unknown";
        counts[key] = Object.prototype.hasOwnProperty.call(counts, key) ? counts[key] + 1 : 1;
      }
      var sorted = [];
      for (var t = 0; t < ROLE_TIERS.length; t += 1) {
        if (Object.prototype.hasOwnProperty.call(counts, ROLE_TIERS[t])) {
          sorted.push({ tier: ROLE_TIERS[t], known: true, count: counts[ROLE_TIERS[t]] });
        }
      }
      if (Object.prototype.hasOwnProperty.call(counts, "main")) {
        sorted.unshift({ tier: "main", known: true, count: counts.main });
      }
      if (Object.prototype.hasOwnProperty.call(counts, "unknown")) {
        sorted.push({ tier: "unknown", known: false, count: counts.unknown });
      }
      return sorted;
    }

    /* ── 极简 observable store（uSES：快照未变必须返回同一引用） ──── */

    function createStateStore(initial) {
      var current = initial;
      var listeners = [];
      return {
        getSnapshot: function () {
          return current;
        },
        subscribe: function (listener) {
          listeners.push(listener);
          return function () {
            var index = listeners.indexOf(listener);
            if (index >= 0) listeners.splice(index, 1);
          };
        },
        set: function (next) {
          if (next === current) return;
          current = next;
          var snapshot = listeners.slice();
          for (var i = 0; i < snapshot.length; i += 1) {
            try {
              snapshot[i]();
            } catch (error) {
              /* 单个订阅者异常不阻断其他订阅者 */
            }
          }
        }
      };
    }

    // ── 办公室投影层：快照 normalize、controller、officeClientLog、头像图集 ────────────
var OFFICE_RUN_STATUSES = ["starting", "running", "completed", "failed", "timeout", "aborted"];
function officeModelFamily(model) {
      if (model && model.source === "inherited-unresolved") return "neutral";
      var id = model && typeof model.id === "string" ? model.id.toLowerCase() : "";
      var groups = [
        ["orbit", /(?:^|[^a-z0-9])(?:gpt|chatgpt|o1|o3|o4|codex)(?=$|[^a-z0-9])/],
        ["ember", /(?:^|[^a-z0-9])claude(?=$|[^a-z0-9])/],
        ["tide", /(?:^|[^a-z0-9])deepseek(?=$|[^a-z0-9])/],
        // gemini 家族额外接受「词根后直接跟数字」的网关别名（gemini3.1-pro / gemini-3.1-pro / google/gemini-3-pro），
        // 但仍要求词根两侧是边界，避免把 geminifoo 这类更长字母词算成 Gemini；其余家族边界保持不动。
        ["prism", /(?:^|[^a-z0-9])gemini(?=$|[^a-z])/],
        ["kite", /(?:^|[^a-z0-9])(?:qwen|qwq)(?=$|[^a-z0-9])|(?:^|[^a-z0-9])qwen\d+(?:[.\d]*)(?=$|[^a-z0-9])/],
        ["jade", /(?:^|[^a-z0-9])(?:glm|chatglm)(?=$|[^a-z0-9])/],
        ["crescent", /(?:^|[^a-z0-9])(?:kimi|moonshot)(?=$|[^a-z0-9])/],
        ["sprout", /(?:^|[^a-z0-9])doubao(?=$|[^a-z0-9])/]
      ];
      var found = groups.filter(function (group) { return group[1].test(id); });
      return found.length === 1 ? found[0][0] : "neutral";
    }
function normalizeOfficeModel(model) {
      if (!model || typeof model !== "object"
        || (model.source !== "activation" && model.source !== "inherited-unresolved")
        || model.inference !== "unknown") return undefined;
      var result = { source: model.source, inference: "unknown" };
      if (typeof model.provider === "string" && model.provider.trim()) result.provider = model.provider;
      if (typeof model.id === "string" && model.id.trim()) result.id = model.id;
      if (model.fallback === "catalog") result.fallback = "catalog";
      return result;
    }
function officeConfiguredModel(skills, role) {
      var rows = skills && Array.isArray(skills.savedModelRows) ? skills.savedModelRows : [];
      var wanted = typeof role === "string" ? role.trim().toLowerCase() : "";
      for (var i = 0; i < rows.length; i += 1) {
        var row = rows[i] && typeof rows[i] === "object" ? rows[i] : null;
        if (!row || typeof row.name !== "string" || wanted === "" || row.name.trim().toLowerCase() !== wanted) continue;
        var provider = typeof row.provider === "string" && row.provider.trim() ? row.provider.trim() : undefined;
        var id = typeof row.model === "string" && row.model.trim() ? row.model.trim()
          : typeof row.id === "string" && row.id.trim() ? row.id.trim() : undefined;
        return { provider: provider, id: id, source: "configuration" };
      }
      return { source: "configuration" };
    }
function officeAvatarModel(runModel, configured) {
      if (runModel && runModel.source !== "inherited-unresolved"
        && typeof runModel.id === "string" && runModel.id.trim() !== "") return runModel;
      if (configured && typeof configured.id === "string" && configured.id.trim() !== "") {
        return { source: "configuration", inference: "unknown", provider: configured.provider, id: configured.id };
      }
      return runModel;
    }
function officeRunSummary(runs) {
      var active = runs.filter(function (run) { return run.status === "running" || run.status === "starting"; })
        .sort(function (a, b) { return a.startedAt - b.startedAt || a.id.localeCompare(b.id); });
      var recent = runs.slice().sort(function (a, b) { return (b.endedAt || b.startedAt) - (a.endedAt || a.startedAt) || a.id.localeCompare(b.id); })[0];
      var models = [];
      active.forEach(function (run) {
        var key = run.model && run.model.id ? (run.model.provider || "?") + ":" + run.model.id : "unknown";
        if (models.indexOf(key) < 0) models.push(key);
      });
      return { primary: active[0] || recent || null, concurrent: active.length, modelCount: models.length };
    }
function officeModelText(model) {
      var origin = !model ? "旧记录，模型未知" : model.source === "configuration" ? "角色配置预览，非本次执行"
        : model.source === "activation" ? "本次派发指定，最终推理未知" : "继承未解析，最终推理未知";
      return "模型：" + (model && model.id || "未知") + " · 提供商：" + (model && model.provider || "未知")
        + " · 来源：" + origin + (model && model.fallback === "catalog" ? " · 目录回退" : "");
    }
var OFFICE_OUTFITS = {
      "co-orchestrator": "headset", "co-team-lead": "captain", "co-team-member": "badge",
      "co-fixer": "mechanic", "co-explorer": "scout", "co-designer": "artist", "co-oracle": "reviewer",
      "co-librarian": "scholar", "co-observer": "camera", "co-planner": "blueprint", "co-council": "council",
      "co-cordis": "connector", "co-rule-user": "rule-user", "co-rule-project": "rule-project",
      "co-rule-app": "rule-app", "co-editor": "editor", "co-outliner": "cards", "co-writer": "writer"
    };
function officeOutfit(role, kind) { return OFFICE_OUTFITS[role] || (kind === "lead" ? "captain" : "badge"); }
var OFFICE_LOG_PREFIX = "[cohub office]";
var OFFICE_LOG_ENDPOINT = "/api/cohub/office/client-log";
var OFFICE_LOG_PATHS = {
      "assets/deepseek.png": 1, "assets/gpt.png": 1, "assets/gemini.png": 1,
      roots: 1, snapshot: 1, "global-snapshot": 1, "client-log": 1, lifecycle: 1
    };
var OFFICE_LOG_KEYS = ["event", "path", "stage", "status", "errorCode", "correlationId"];
var OFFICE_LOG_MAX_BYTES = 2048;
var OFFICE_LOG_MAX_EVENTS = 40;
var OFFICE_LOG_MAX_PENDING = 16;
var OFFICE_LOG_DEDUPE_MS = 5000;
var OFFICE_LOG_RETRY_MS = 15000;
var officeLogState = {
      events: [],            // 有界 event cache（最近 N 条，供诊断/测试读取）
      seen: Object.create(null), // 去重键 → 上次时间戳
      pending: [],           // 端点不可用时的有限待发队列（不含自身）
      sent: [],              // 最近成功/尝试过的上报（测试断言用，有界）
      suppressed: 0,         // 被去重压掉的条数
      endpointMissing: false,// 404/501：进入退避（不是永久禁；see OFFICE_LOG_RETRY_MS）
      missingAt: 0,          // 上次判定端点缺失的时间戳
      rediscovered: 0,       // 重新发现次数（诊断用）
      inFlight: false,
      reporting: Object.create(null)
    };
function officeLogNowIso() {
      try { return new Date().toISOString(); } catch (error) { return ""; }
    }
function officeLogCorrelationId() {
      try {
        var cryptoObject = typeof crypto !== "undefined" ? crypto : null;
        if (cryptoObject && typeof cryptoObject.randomUUID === "function") return String(cryptoObject.randomUUID());
      } catch (error) { /* 无 crypto */ }
      var bytes = [];
      for (var i = 0; i < 16; i += 1) bytes.push(Math.floor(Math.random() * 256));
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      var hex = "";
      for (var b = 0; b < 16; b += 1) {
        hex += (bytes[b] < 16 ? "0" : "") + bytes[b].toString(16);
        if (b === 3 || b === 5 || b === 7 || b === 9) hex += "-";
      }
      return hex;
    }
function officeLogRecord(event, detail) {
      var source = detail && typeof detail === "object" ? detail : {};
      var path = typeof source.path === "string" && OFFICE_LOG_PATHS[source.path] === 1 ? source.path : "lifecycle";
      var status = typeof source.status === "number" && isFinite(source.status) ? source.status : null;
      var record = {
        event: typeof event === "string" && event !== "" ? event.slice(0, 64) : "unknown",
        time: officeLogNowIso(),
        subsystem: "client",
        path: path,
        stage: typeof source.stage === "string" && source.stage !== "" ? source.stage.slice(0, 32) : "request",
        status: status,
        errorCode: typeof source.errorCode === "string" && source.errorCode !== "" ? source.errorCode.slice(0, 64) : "",
        correlationId: typeof source.correlationId === "string" && source.correlationId !== "" ? source.correlationId.slice(0, 64) : ""
      };
      return record;
    }
function officeLogPayload(record) {
      var body = {};
      for (var i = 0; i < OFFICE_LOG_KEYS.length; i += 1) {
        var key = OFFICE_LOG_KEYS[i];
        var value = record[key];
        if (value === undefined || value === null || value === "") continue;
        body[key] = value;
      }
      try {
        if (JSON.stringify(body).length <= OFFICE_LOG_MAX_BYTES) return body;
        body.correlationId = "";
        if (JSON.stringify(body).length <= OFFICE_LOG_MAX_BYTES) return body;
        body.errorCode = body.errorCode.slice(0, 24);
        if (JSON.stringify(body).length <= OFFICE_LOG_MAX_BYTES) return body;
        body.event = body.event.slice(0, 24);
      } catch (error) { /* 保守兜底 */ }
      return body;
    }
function officeLogEndpointUsable() {
      if (typeof fetch !== "function") return false;
      if (officeLogState.endpointMissing) {
        var waited = Date.now() - (officeLogState.missingAt || 0);
        if (waited < OFFICE_LOG_RETRY_MS) return false;
        officeLogState.endpointMissing = false;
        officeLogState.missingAt = 0;
        officeLogState.rediscovered += 1;
        try {
          if (typeof console !== "undefined" && console && console.info) {
            console.info(OFFICE_LOG_PREFIX + " endpoint-rediscover after " + Math.round(waited / 1000) + "s");
          }
        } catch (error) { /* 无 console */ }
      }
      return true;
    }
function officeClientLog(event, detail) {
      var record = officeLogRecord(event, detail);
      var key = [record.event, record.path, record.stage, record.status === null ? "-" : String(record.status), record.errorCode].join("|");
      var now = Date.now();
      var previous = officeLogState.seen[key];
      if (typeof previous === "number" && now - previous < OFFICE_LOG_DEDUPE_MS) {
        officeLogState.suppressed += 1;
        return record; // 去重：重复状态不刷 console/server
      }
      officeLogState.seen[key] = now;
      officeLogState.events.push(record);
      if (officeLogState.events.length > OFFICE_LOG_MAX_EVENTS) officeLogState.events.shift();
      try {
        if (typeof console !== "undefined" && console && typeof console.info === "function") {
          console.info(OFFICE_LOG_PREFIX + " " + record.event
            + " path=" + record.path + " stage=" + record.stage
            + " status=" + (record.status === null ? "-" : record.status)
            + (record.errorCode ? " code=" + record.errorCode : "")
            + (record.correlationId ? " id=" + record.correlationId : ""));
        }
      } catch (error) { /* 无 console */ }
      // 上报：自身事件绝不再上报（防递归），端点不可用只入有限队列。
      if (record.path === "client-log" || record.event === "client-log" || record.event === "log-report") return record;
      if (!officeLogEndpointUsable()) {
        if (officeLogState.pending.length < OFFICE_LOG_MAX_PENDING) officeLogState.pending.push(record);
        return record;
      }
      officeLogPost(record);
      return record;
    }
function officeLogPost(record) {
      if (officeLogState.inFlight) {
        if (officeLogState.pending.length < OFFICE_LOG_MAX_PENDING) officeLogState.pending.push(record);
        return;
      }
      officeLogState.inFlight = true;
      var body;
      try { body = JSON.stringify(officeLogPayload(record)); } catch (error) { officeLogState.inFlight = false; return; }
      var settle = function (outcome, status) {
        officeLogState.inFlight = false;
        officeLogState.sent.push({ outcome: outcome, status: status, event: record.event });
        if (officeLogState.sent.length > 20) officeLogState.sent.shift();
        if (outcome === "missing") { officeLogState.endpointMissing = true; officeLogState.missingAt = Date.now(); }
        if (outcome === "failed" && officeLogState.pending.length < OFFICE_LOG_MAX_PENDING) officeLogState.pending.push(record);
      };
      var request;
      try {
        request = fetch(resolveOfficeUrl(OFFICE_LOG_ENDPOINT), {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", "x-cohub-office-id": record.correlationId || officeLogCorrelationId() },
          body: body
        });
      } catch (error) { settle("failed", 0); return; }
      Promise.resolve(request).then(function (response) {
        var status = response && typeof response.status === "number" ? response.status : 0;
        if (status === 404 || status === 501) { settle("missing", status); return; }
        if (!response || response.ok !== true) { settle("failed", status); return; }
        settle("ok", status);
        officeClientLogFlush({ silent: true });
      }).catch(function () { settle("failed", 0); });
    }
function officeClientLogFlush(options) {
      var silent = !!(options && options.silent);
      if (options && options.retry) {
        officeLogState.endpointMissing = false;
        officeLogState.missingAt = 0;
      }
      if (!officeLogEndpointUsable()) return 0;
      var queued = officeLogState.pending.slice();
      officeLogState.pending.length = 0;
      if (queued.length === 0) return 0;
      if (!silent) {
        try { if (console && console.info) console.info(OFFICE_LOG_PREFIX + " flush " + queued.length); } catch (error) { /* ignore */ }
      }
      for (var i = 0; i < queued.length; i += 1) {
        if (i === 0) officeLogPost(queued[i]);
        else if (officeLogState.pending.length < OFFICE_LOG_MAX_PENDING) officeLogState.pending.push(queued[i]);
      }
      return queued.length;
    }
function officeLogAssetPath(id) {
      return id === "deepseek" || id === "gpt" || id === "gemini" ? "assets/" + id + ".png" : "lifecycle";
    }
function officeArtwork(family) {
      var ids = { tide: "deepseek", orbit: "gpt", prism: "gemini" };
      var id = ids[family];
      return id ? { id: id, url: "/api/cohub/office/assets/" + id + ".png", label: { deepseek: "DeepSeek 鲸鱼娘", gpt: "GPT 白龙娘", gemini: "Gemini 猫娘" }[id] } : null;
    }
var OFFICE_ARTWORK_VIEWS = {"deepseek":{"width":2048,"height":2048,"views":{"front":{"sourceW":924,"sourceH":1658,"footX":398.469,"footY":1641,"bodyHeight":1626,"rect":[20,20,620,1113],"uv":[0.010009765625,0.010009765625,0.30224609375,0.54296875]},"side":{"sourceW":812,"sourceH":1645,"footX":246.5232,"footY":1638,"bodyHeight":1633,"rect":[694,20,620,1256],"uv":[0.339111328125,0.010009765625,0.30224609375,0.61279296875]},"back":{"sourceW":891,"sourceH":1631,"footX":482.4765,"footY":1624,"bodyHeight":1619,"rect":[1368,20,620,1135],"uv":[0.668212890625,0.010009765625,0.30224609375,0.5537109375]}}},"gpt":{"width":2048,"height":2048,"views":{"front":{"sourceW":1010,"sourceH":1586,"footX":752.995,"footY":1568.5,"bodyHeight":1553,"rect":[20,20,620,974],"uv":[0.010009765625,0.010009765625,0.30224609375,0.47509765625]},"side":{"sourceW":715,"sourceH":1948,"footX":518.0175,"footY":1941,"bodyHeight":1936,"rect":[694,20,620,1689],"uv":[0.339111328125,0.010009765625,0.30224609375,0.82421875]},"back":{"sourceW":924,"sourceH":1673,"footX":290.0436,"footY":1666,"bodyHeight":1661,"rect":[1368,20,620,1123],"uv":[0.668212890625,0.010009765625,0.30224609375,0.5478515625]}}},"gemini":{"width":2048,"height":2048,"views":{"front":{"sourceW":933,"sourceH":1613,"footX":396.4729,"footY":1596.5,"bodyHeight":1582,"rect":[20,20,620,1072],"uv":[0.010009765625,0.010009765625,0.30224609375,0.52294921875]},"side":{"sourceW":738,"sourceH":1580,"footX":149.0022,"footY":1573,"bodyHeight":1568,"rect":[694,20,620,1327],"uv":[0.339111328125,0.010009765625,0.30224609375,0.6474609375]},"back":{"sourceW":922,"sourceH":1572,"footX":414.9922,"footY":1565,"bodyHeight":1560,"rect":[1368,20,620,1057],"uv":[0.668212890625,0.010009765625,0.30224609375,0.515625]}}}};
function officeArtworkView(id, facing) { var pack=OFFICE_ARTWORK_VIEWS[id]; return pack && pack.views[facing==='sideL'||facing==='sideR'?'side':facing||'front']; }
var OFFICE_NEUTRAL_VIEW = {sourceW:1,sourceH:1,footX:.5,footY:1,bodyHeight:1,rect:[0,0,1,1],uv:[0,0,1,1]};
function officeViewGeometry(id, facing, height) {
      var v=officeArtworkView(id,facing), h=height||120;
      if(!v) return {view:OFFICE_NEUTRAL_VIEW,zoom:h,width:h,height:h,footX:0,footY:0,mirror:false,neutral:true};
      var zoom=h/v.bodyHeight, mirror=facing==='sideR';
      return {view:v,zoom:zoom,width:v.sourceW*zoom,height:v.sourceH*zoom,footX:(mirror?v.sourceW-v.footX:v.footX)*zoom,footY:v.footY*zoom,mirror:mirror};
    }
function officeFallbackStyle(id, facing, height) {
      // 未知家族同样给中性 pack/rect，缺项时不能抛错（回退样式必须在任何 family 下都能算出）。
      var g=officeViewGeometry(id,facing,height), pack=OFFICE_ARTWORK_VIEWS[id]||{width:2048,height:2048},r=g.view.rect;
      var scale=g.width/r[2];return {width:g.width+'px',height:g.height+'px',backgroundImage:'url(/api/cohub/office/assets/'+id+'.png)',backgroundSize:(pack.width*scale)+'px '+(pack.height*scale)+'px',backgroundPosition:(-r[0]*scale)+'px '+(-r[1]*scale)+'px',transform:g.mirror?'scaleX(-1)':'none',position:'absolute',left:'calc(50% - '+g.footX+'px)',top:'calc(100% - '+g.footY+'px)',objectFit:'none',padding:0,maxWidth:'none',backgroundRepeat:'no-repeat',mixBlendMode:'normal'};
    }
var OFFICE_DUTY_TOOLS = { headset: ["♬", "耳麦"], captain: ["★", "队长工牌"], badge: ["▣", "成员工牌"], mechanic: ["⚒", "工程工具"], scout: ["⌕", "检索镜"], artist: ["✎", "画笔"], reviewer: ["✓", "审查夹"], scholar: ["▤", "资料书"], camera: ["◉", "观察相机"], blueprint: ["⌘", "规划图"], council: ["♧", "共识席牌"], connector: ["⌁", "接线工具"], "rule-user": ["♙", "用户规范册"], "rule-project": ["⌂", "项目规范册"], "rule-app": ["▦", "应用规范册"], editor: ["✐", "审校笔"], cards: ["▱", "提纲卡"], writer: ["✒", "写作笔"] };
function OfficeAvatar(props) {
      var h = React.createElement, art = officeArtwork(props.family), tool = OFFICE_DUTY_TOOLS[props.outfit] || OFFICE_DUTY_TOOLS.badge;
      var failure = React.useState ? React.useState("") : ["", function () {}];
      var retryBox = React.useState ? React.useState(0) : [0, function () {}];
      if (React.useEffect) React.useEffect(function () { failure[1](""); }, [art && art.url]);
      var retryArt = function () {
        if (!art) return;
        // 用户显式重试：清退避窗口，下一次挂载立刻重新取（不靠无限自动重试）。
        if (officeArtworkAttempts[art.id]) officeArtworkAttempts[art.id].nextAt = 0;
        failure[1]("");
        retryBox[1](retryBox[0] + 1);
      };
      return h("span", { className: "cohub-office-avatar-position cohub-office-community cohub-office-action-" + props.action + (props.feedback ? " cohub-office-celebrate" : ""), "data-family": props.family, "data-outfit": props.outfit },
        h("span", { className: "cohub-office-art-slot", "data-office-art": props.seatKey || "avatar", "data-family": props.family, "data-action": props.action, "data-feedback": !!props.feedback, "data-layer": "model-base", "data-art-error": failure[0] ? "1" : "0" },
          art && !failure[0] ? h("span", { key: "art-" + retryBox[0], className: "cohub-office-original", role:"img", "aria-label":art.label + "完整社区原画", style:officeFallbackStyle(art.id,"front",180) },h('img',{src:art.url,alt:art.label+'完整社区原画',style:{display:'none'},onError:function(){failure[1](art.label+'原画资源不可用');},onLoad:function(e){if(!e.currentTarget.naturalWidth)failure[1](art.label+'原画解码失败');}}))
            : h("span", { className: "cohub-office-neutral", role: "img", "aria-label": art ? failure[0] : "暂无对应原画，模型未知或继承未解析" },
              h("span", { "aria-hidden": "true" }, "◇"),
              h("small", null, art ? failure[0] : "暂无对应原画"),
              art ? h("button", { type: "button", className: "cohub-office-art-retry", onClick: retryArt, title: "重新加载原画" }, "重试") : null)),
        h("span", { className: "cohub-office-duty-tool", "data-layer": "duty-tool", "data-outfit": props.outfit, title: tool[1], "aria-label": tool[1] }, tool[0], h("small", null, tool[1])));
    }
var officeArtworkPool = Object.create(null);
var officeArtworkAttempts = Object.create(null);
var OFFICE_ARTWORK_FREE_ATTEMPTS = 2;
var OFFICE_ARTWORK_BACKOFF_MS = [400, 1200, 3000, 8000];
function officeArtworkBackoff(id) {
      var entry = officeArtworkAttempts[id];
      if (!entry) return 0;
      if (entry.count <= OFFICE_ARTWORK_FREE_ATTEMPTS) return 0;
      var index = Math.min(entry.count - OFFICE_ARTWORK_FREE_ATTEMPTS - 1, OFFICE_ARTWORK_BACKOFF_MS.length - 1);
      return OFFICE_ARTWORK_BACKOFF_MS[index];
    }
function officeArtworkFail(id, error) {
      var entry = officeArtworkAttempts[id] || { count: 0, nextAt: 0 };
      entry.count += 1;
      entry.nextAt = Date.now() + officeArtworkBackoff(id);
      officeArtworkAttempts[id] = entry;
      return error;
    }
function acquireOfficeArtwork(family) {
      var art = officeArtwork(family);
      if (!art) return null;
      var assetPath = officeLogAssetPath(art.id);
      var entry = officeArtworkPool[art.id];
      if (!entry) {
        var attempts = officeArtworkAttempts[art.id] || { count: 0, nextAt: 0 };
        if (Date.now() < attempts.nextAt) {
          // 退避窗口内：不发请求，直接给出可重试的失败（status 为上次 HTTP 码）。
          var wait = Math.max(1, attempts.nextAt - Date.now());
          var cooled = new Error("原画暂时不可用，将在稍后重试（" + wait + "ms）");
          cooled.code = "office/asset-backoff";
          cooled.status = 0;
          return { promise: Promise.reject(cooled), release: function () {}, retryable: true };
        }
        var abort = new AbortController();
        var generation = (officeArtworkAttempts[art.id] && officeArtworkAttempts[art.id].count) || 0;
        entry = { refs: 0, abort: abort, image: null, generation: generation, failed: false };
        officeArtworkPool[art.id] = entry;
        var correlationId = officeLogCorrelationId();
        officeClientLog("asset-request", { path: assetPath, stage: "request", status: null, correlationId: correlationId });
        var settleFailure = function (error) {
          entry.failed = true;
          if (officeArtworkPool[art.id] === entry) delete officeArtworkPool[art.id];
          officeArtworkFail(art.id, error);
          return error;
        };
        var assetUrl = null;
        var resolveFailure = null;
        try {
          // 与 log / roots / snapshot 走**同一个**解析与同源门禁：桌面壳下
          // `dsh-app://app/` + `/api/...` 由壳的 protocol handler 转发到宿主并注入 cookie，
          // 绝不改成直连 http（那会绕开 shell 的认证注入）。
          assetUrl = resolveOfficeUrl(art.url);
        } catch (foreign) {
          resolveFailure = foreign;
        }
        // 跨源被拒时不发任何请求：直接进入下面的 .catch，统一记 asset-error + settleFailure。
        entry.promise = (resolveFailure === null
          ? fetch(assetUrl, { credentials: "same-origin", signal: abort.signal, headers: correlationId ? { "x-cohub-office-id": correlationId } : undefined })
          : Promise.reject(resolveFailure)).then(function (response) {
          var httpStatus = response && typeof response.status === "number" ? response.status : 0;
          if (!response || response.ok !== true) {
            if (httpStatus === 401 || httpStatus === 403 || httpStatus === 404) {
              var denied = new Error(httpStatus === 401
                ? "原画需要登录后才能读取（HTTP 401）"
                : httpStatus === 403 ? "当前账号无权读取原画（HTTP 403）" : "宿主未提供该原画资源（HTTP 404）");
              denied.code = httpStatus === 404 ? "office/asset-unavailable" : httpStatus === 403 ? "office/asset-forbidden" : "office/asset-unauthorized";
              denied.status = httpStatus;
              throw denied;
            }
            var failed = new Error("原画 HTTP " + (httpStatus > 0 ? httpStatus : "未知"));
            failed.code = "office/asset-http";
            failed.status = httpStatus;
            throw failed;
          }
          var contentType = "";
          try { contentType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase(); } catch (error) { contentType = ""; }
          if (contentType !== "image/png") {
            var mismatch = new Error("原画格式非 image/png（" + (contentType || "无 content-type") + "）");
            mismatch.code = "office/asset-content-type";
            mismatch.status = httpStatus;
            throw mismatch;
          }
          officeClientLog("asset-http", { path: assetPath, stage: "http", status: httpStatus, correlationId: correlationId });
          return response.blob();
        }).then(function (blob) {
          officeClientLog("asset-content", { path: assetPath, stage: "content-type", status: 200, correlationId: correlationId });
          return Promise.resolve().then(function () {
            return typeof createImageBitmap === "function" ? createImageBitmap(blob) : decodeOfficeBlob(blob, abort);
          });
        }).then(function (image) {
          if (abort.signal.aborted) { if (image && image.close) image.close(); throw new Error("原画已取消"); }
          officeClientLog("asset-decoded", { path: assetPath, stage: "decode", status: 200, correlationId: correlationId });
          entry.image = image;
          return image;
        }).catch(function (error) {
          var code = error && typeof error.code === "string" ? error.code : "office/asset-decode";
          var status = error && typeof error.status === "number" ? error.status : 0;
          // 阶段如实：解码失败 → decode；端点被同源门禁拒绝 → request；其余按传输/格式归类。
          var errorStage = code === "office/asset-decode" ? "decode" : (code === "office/url-foreign-origin" ? "request" : "content-type");
          officeClientLog("asset-error", { path: assetPath, stage: errorStage, status: status || null, errorCode: code, correlationId: correlationId });
          throw settleFailure(error && error.code ? error : Object.assign(new Error(error && error.message ? error.message : "原画解码失败"), { code: "office/asset-decode", status: status }));
        });
      }
      entry.refs += 1;
      var released = false;
      var own = entry;
      return { promise: own.promise, release: function () {
        if (released) return; released = true;
        own.refs -= 1;
        if (own.refs === 0) {
          try { own.abort.abort(); } catch (error) { /* 已结算 */ }
          if (own.image && own.image.close) { try { own.image.close(); } catch (error) { /* 已释放 */ } }
          // 只删自己这一代：新 generation 已有新 entry，绝不被旧引用误删。
          if (officeArtworkPool[art.id] === own) delete officeArtworkPool[art.id];
        }
      } };
    }
function decodeOfficeBlob(blob, abort) {
      return new Promise(function (resolve, reject) {
        var url = URL.createObjectURL(blob), image = new Image();
        function clean() { URL.revokeObjectURL(url); }
        image.onload = function () {
          clean();
          if (!image.naturalWidth) { reject(Object.assign(new Error("原画解码失败（0 宽）"), { code: "office/asset-decode" })); return; }
          resolve(image);
        };
        image.onerror = function () { clean(); reject(Object.assign(new Error("原画解码失败"), { code: "office/asset-decode" })); };
        abort.signal.addEventListener("abort", function () { image.src = ""; clean(); reject(new Error("原画已取消")); }, { once: true });
        image.src = url;
      });
    }
function normalizeOfficeSnapshot(input, expectedMode) {
      var want = expectedMode === "global" || expectedMode === "session" ? expectedMode : null;
      if (!input || typeof input !== "object" || input.version !== 1
        || typeof input.updatedAt !== "number" || !Number.isFinite(input.updatedAt)
        || !input.scope || typeof input.scope !== "object"
        || !Array.isArray(input.runs)) return null;
      // P2：显式 `mode` 只接受 global / session；其它值一律判无效（不得静默归一成 session）。
      // 只有**缺省** mode 才按旧格式（有 rootSessionId 即 session）兼容。
      var declaredMode = input.scope.mode;
      var scopeMode;
      if (declaredMode === "global") scopeMode = "global";
      else if (declaredMode === "session") scopeMode = "session";
      else if (declaredMode === undefined) scopeMode = (input.scope.rootSessionId === null || typeof input.scope.rootSessionId === "string") ? "session" : "";
      else scopeMode = "";
      if (scopeMode === "") return null;
      if (want !== null && scopeMode !== want) return null;
      var scopedRoot = null;
      if (scopeMode === "global") {
        if (input.scope.rootSessionId !== null && input.scope.rootSessionId !== undefined) return null;
      } else {
        scopedRoot = normalizeRootSessionId(input.scope.rootSessionId);
        if (scopedRoot === null) return null;
      }
      // 真实 roots 白名单（global）：只用于交叉校验 runs 的来源，不是授权判定。
      var roots = [];
      var allowedRoots = null;
      if (scopeMode === "global" && Array.isArray(input.roots)) {
        allowedRoots = Object.create(null);
        for (var ri = 0; ri < input.roots.length; ri += 1) {
          var rootItem = input.roots[ri];
          if (!rootItem || typeof rootItem !== "object" || typeof rootItem.sessionId !== "string") continue;
          var allowedId = rootItem.sessionId.trim();
          if (allowedId === "") continue;
          allowedRoots[allowedId] = 1;
          var rootEntry = { sessionId: allowedId };
          if (typeof rootItem.title === "string" && rootItem.title.trim() !== "") rootEntry.title = rootItem.title.trim();
          roots.push(rootEntry);
        }
      }

      var runs = [];
      for (var i = 0; i < input.runs.length; i += 1) {
        var item = input.runs[i];
        if (!item || typeof item !== "object"
          || typeof item.id !== "string" || item.id.trim() === ""
          || typeof item.rootSessionId !== "string" || item.rootSessionId.trim() === ""
          || typeof item.role !== "string" || item.role.trim() === ""
          || typeof item.task !== "string"
          || OFFICE_RUN_STATUSES.indexOf(item.status) < 0
          || typeof item.startedAt !== "number" || !Number.isFinite(item.startedAt)
          || (item.endedAt !== undefined && (typeof item.endedAt !== "number" || !Number.isFinite(item.endedAt)))
          || (item.teamId !== undefined && typeof item.teamId !== "string")
          || (item.childSessionId !== undefined && typeof item.childSessionId !== "string")
          || (item.error !== undefined && typeof item.error !== "string")) return null;
        // 不在真实 roots 白名单里的 run 不渲染（也不当作当前会话/授权事实）。
        if (allowedRoots !== null && allowedRoots[item.rootSessionId] !== 1) continue;
        runs.push({
          id: item.id,
          rootSessionId: item.rootSessionId,
          teamId: typeof item.teamId === "string" ? item.teamId : undefined,
          role: item.role,
          task: item.task,
          status: item.status,
          startedAt: item.startedAt,
          endedAt: typeof item.endedAt === "number" ? item.endedAt : undefined,
          childSessionId: typeof item.childSessionId === "string" ? item.childSessionId : undefined,
          error: typeof item.error === "string" ? item.error : undefined,
          model: normalizeOfficeModel(item.model)
        });
      }
      return {
        version: 1,
        updatedAt: input.updatedAt,
        scope: scopeMode === "global"
          ? { mode: "global", rootSessionId: null }
          : { mode: "session", rootSessionId: scopedRoot },
        roots: scopeMode === "global" ? roots : [],
        runs: runs
      };
    }
function normalizeRootSessionId(value) {
      return typeof value === "string" && value.trim() !== "" ? value : null;
    }
function createOfficeController(options) {
      var settings = options && typeof options === "object" ? options : {};
      var loadSnapshot = typeof settings.loadSnapshot === "function" ? settings.loadSnapshot : null;
      var readRoot = typeof settings.getRootSessionId === "function" ? settings.getRootSessionId : null;
      // reader 自身的传输状态（未授权 / 不可用 / 端点缺失）：由集成方提供，只用于展示与门禁。
      var readReaderState = typeof settings.getReaderState === "function" ? settings.getReaderState : null;
      // 重载 reader（会话列表）：打开与用户刷新时调用，失败不阻塞快照读取，也不缓存成永久失败。
      var refreshReader = typeof settings.refreshReader === "function" ? settings.refreshReader : null;
      // 作用域模式：同一个 controller 工厂服务两个域，**互不串**。
      //  - "global"：全局办公室（左侧栏 / 设置页），不读受信任 root、不发 rootSessionId、
      //    不显示会话下拉；数据来自正式 GET /api/cohub/office/global-snapshot。
      //  - "session"：右栏办公室 tab 等单会话视图，受信任 root（slot 注入的 sessionId）直连。
      var scopeMode = settings.scopeMode === "global" ? "global" : "session";
      var staticRoot = scopeMode === "global" ? null : normalizeRootSessionId(settings.rootSessionId);
      var pollMs = typeof settings.pollMs === "number" && settings.pollMs >= 500 ? settings.pollMs : 2000;
      // 过期阈值可以短于轮询间隔：过期判断是独立计时器，不等下一轮响应。
      var staleAfterMs = typeof settings.staleAfterMs === "number" && settings.staleAfterMs >= 200
        ? settings.staleAfterMs
        : 15000;
      var requestTimeoutMs = typeof settings.requestTimeoutMs === "number" && settings.requestTimeoutMs >= 200
        ? settings.requestTimeoutMs
        : Math.max(pollMs * 3, 5000);
      var store = createStateStore({
        open: false,
        status: loadSnapshot ? "loading" : "unavailable",
        snapshot: null,
        // 作用域模式随 store 发布：UI/tests 只读它决定是否显示会话选择。
        scopeMode: scopeMode,
        // 受信任的当前 root（null = 尚未绑定会话）；OfficeView 只按它过滤，不读响应里的 root。
        rootSessionId: null,
        error: "",
        refreshing: false,
        selectedTeamId: "",
        selectedRole: "",
        // 可选择的根会话列表（来自 reader 的授权列表；空 = 尚未拿到）。
        roots: [],
        rootsStatus: "",
        rootsError: "",
        rootsCode: "",
        // 失败阶段 + 业务码：UI 直接读 state.code 显示可复制的诊断码
        // （404 / 401 / 403 / 超时 / 解码各不相同，不再一律「读取失败」）。
        code: ""
      });
      var disposed = false;
      var opened = false;
      // 左侧栏「办公室」主面板是独立入口：它不写 store.open（设置页仍按自己的开关渲染），
      // 但活动读取 / 轮询必须同样生效 —— 用独立计数驱动，两个入口不会互相关闭。
      var panelOpened = 0;
      /** 任一入口（设置页进入办公室 / 左侧栏主面板）打开时才允许读活动。 */
      function isActive() { return opened || panelOpened > 0; }
      var timer = null;
      var staleTimer = null;
      var requestId = 0;
      // { id, root, startedAt, promise, abort }；null = 无在途请求。
      var inFlight = null;
      // updatedAt 比较基线所属 root 与其时间戳（root 改变时重置，避免跨会话比较）。
      var lastRoot = null;
      var lastUpdatedAt = -Infinity;

      /** reader 传输状态的只读快照（异常一律当“没有状态”，不冒充已授权）。 */
      function readerState() {
        if (!readReaderState) return null;
        try {
          var value = readReaderState();
          return value && typeof value === "object" ? value : null;
        } catch (error) {
          return null;
        }
      }

      /** reader 致命状态 → store.status（null = 可以继续读快照）。 */
      function readerGate() {
        var state = readerState();
        if (!state) return null;
        if (state.status === "unauthorized") return "unauthorized";
        if (state.status === "forbidden") return "forbidden";
        if (state.status === "missing" || state.status === "unavailable") return "unavailable";
        return null;
      }

      function update(fields) {
        if (disposed) return;
        var current = store.getSnapshot();
        var reader = readerState();
        store.set({
          open: fields.open !== undefined ? fields.open : current.open,
          status: fields.status !== undefined ? fields.status : current.status,
          snapshot: fields.snapshot !== undefined ? fields.snapshot : current.snapshot,
          // scopeMode 恒定随每次发布：UI 只读它就决定「有没有会话下拉」，绝不靠 root 猜测。
          scopeMode: scopeMode,
          rootSessionId: fields.rootSessionId !== undefined ? fields.rootSessionId : current.rootSessionId,
          error: fields.error !== undefined ? fields.error : current.error,
          refreshing: fields.refreshing !== undefined ? fields.refreshing : current.refreshing,
          selectedTeamId: fields.selectedTeamId !== undefined ? fields.selectedTeamId : current.selectedTeamId,
          selectedRole: fields.selectedRole !== undefined ? fields.selectedRole : current.selectedRole,
          roots: reader && Array.isArray(reader.roots) ? reader.roots : current.roots,
          rootsStatus: reader && typeof reader.status === "string" ? reader.status : current.rootsStatus,
          rootsError: reader && typeof reader.error === "string" ? reader.error : current.rootsError,
          rootsCode: reader && typeof reader.code === "string" ? reader.code : current.rootsCode,
          code: fields.code !== undefined ? fields.code : (typeof current.code === "string" ? current.code : "")
        });
      }

      /**
       * 把 reader（会话列表）状态同步进 store。
       *
       * 必须独立于快照分支：`refreshSnapshot()` 在「没有受信任 root」时走幂等短路，
       * 原来那条短路直接 return、不调用 `update()`，而 roots 唯一进入 store 的路径就是
       * update() 里的 `reader.roots`。结果：服务端 /roots 已 200 且返回 3~4 条，
       * `publish("ready", list)` 也发生了，但 store.roots 仍是打开前的空数组 →
       * 下拉只剩占位「当前没有可观测的会话」。同步器引用相等即跳过（不制造空转渲染）。
       */
      function syncReaderIntoStore() {
        if (disposed) return;
        var reader = readerState();
        if (!reader) return;
        var current = store.getSnapshot();
        var nextRoots = Array.isArray(reader.roots) ? reader.roots : current.roots;
        var nextStatus = typeof reader.status === "string" ? reader.status : current.rootsStatus;
        var nextError = typeof reader.error === "string" ? reader.error : current.rootsError;
        var nextCode = typeof reader.code === "string" ? reader.code : current.rootsCode;
        if (nextRoots === current.roots && nextStatus === current.rootsStatus
          && nextError === current.rootsError && nextCode === current.rootsCode) return;
        update({});
      }

      function clearTimer() {
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
        if (staleTimer !== null) {
          clearInterval(staleTimer);
          staleTimer = null;
        }
      }

      /** 启动轮询与过期检查（幂等：已存在就不重建）。 */
      function startTimers() {
        if (timer === null) timer = setInterval(function () { refresh(); }, pollMs);
        // 过期检查独立计时：没有新响应也能降级 stale，并让 UI 停止动效。
        if (staleTimer === null) staleTimer = setInterval(recomputeStale, Math.max(200, Math.min(Math.floor(staleAfterMs / 2), 1000)));
      }

      /** 受信任 root 读数：函数优先，其次显式设置值；异常一律当“无 root”。 */
      function resolveRoot() {
        var value = staticRoot;
        if (readRoot) {
          try {
            value = readRoot();
          } catch (error) {
            value = null;
          }
        }
        return normalizeRootSessionId(value);
      }

      /** 丢弃在途请求：撤销 signal（若 reader 支持）并释放互斥位；编号失效由调用方负责。 */
      function dropInFlight() {
        if (inFlight === null) return;
        var active = inFlight;
        inFlight = null;
        // 定时器必须一起清掉：否则挂起请求超时后仍会触发，且在 dispose 后拖住事件循环。
        if (active.timeout) {
          clearTimeout(active.timeout);
          active.timeout = null;
        }
        if (typeof active.abort === "function") {
          try {
            active.abort();
          } catch (error) {
            /* 已结算的请求无法撤销 */
          }
        }
      }

      /** root 变更：快照、选择、时间基线一起作废（旧会话的数据不许借尸还魂）。 */
      function resetForRoot(root) {
        lastRoot = root;
        lastUpdatedAt = -Infinity;
        update({
          snapshot: null, rootSessionId: root, selectedTeamId: "", selectedRole: "", error: ""
        });
      }

      /** 新鲜度：未来时间不许延长新鲜期（参考时间钳到现在），过期与有无新响应无关。 */
      function statusFor(snapshot, root) {
        // global 没有「会话绑定」：空快照 = loading，有快照只按时间判 ready/stale。
        // 空 runs 的 global 快照也是 ready（办公室就绪、当前没人接任务），绝不降成 no-session。
        if (scopeMode === "global") {
          if (!snapshot) return "loading";
          var nowG = Date.now();
          var observedG = snapshot.updatedAt > nowG ? nowG : snapshot.updatedAt;
          return nowG - observedG > staleAfterMs ? "stale" : "ready";
        }
        if (root === null) return "no-session";
        if (!snapshot) return "loading";
        var now = Date.now();
        var observedAt = snapshot.updatedAt > now ? now : snapshot.updatedAt;
        return now - observedAt > staleAfterMs ? "stale" : "ready";
      }

      /** 独立过期检查：没有新响应也能把 ready 降级成 stale（UI 据此停动效）。 */
      function recomputeStale() {
        if (disposed || !isActive() || !loadSnapshot) return;
        var current = store.getSnapshot();
        if (!current.snapshot) return;
        // global 没有 root 绑定，rootSessionId 恒为 null —— 不能用它当「无会话」提前返回，
        // 否则全局快照永远不降级 stale（活动停更也一直显示「进行中」）。
        if (scopeMode !== "global" && current.rootSessionId === null) return;
        if (current.status !== "ready" && current.status !== "stale") return;
        var next = statusFor(current.snapshot, current.rootSessionId);
        if (next !== current.status) update({ status: next });
      }

      /**
       * 公开刷新入口。
       * - `refresh(true)`（打开办公室 / 用户点刷新）：先重载 reader 的会话列表——401、暂时失败、
       *   新增/删除会话都能靠这一次重试自愈，不会永久停在 no-session；
       * - `refresh()`（2s 轮询）：只读快照，不给宿主端点加压。
       */
      // ── reader 自动重发现（P1：后台晚 ready 时同挂载自愈）────────────────
      // missing / unavailable 不是终态：宿主路由可能比插件晚 ready。
      // 办公室保持打开时，按轮询驱动「有界指数退避」自动重取 roots；成功立刻读快照，
      // 用户不需要手动刷新、也不需要重新挂载办公室。
      // 401/403 不在重试范围（认证/授权不会靠重试自愈，避免无限风暴）。
      // 只用时间戳门控，不新增 timer → close/dispose 不残留计时器。
      var readerRetryBaseMs = typeof settings.readerRetryMs === "number" && settings.readerRetryMs >= 200
        ? settings.readerRetryMs
        : 2000;
      var readerRetryMaxMs = typeof settings.readerRetryMaxMs === "number" && settings.readerRetryMaxMs >= readerRetryBaseMs
        ? settings.readerRetryMaxMs
        : 30000;
      var readerRetryAttempts = 0;
      var readerRetryNextAt = 0;
      var readerRetryInFlight = false;

      function resetReaderRetry() {
        readerRetryAttempts = 0;
        readerRetryNextAt = 0;
      }

      /** 有界退避重取 roots；返回 true 表示本次真的发起了重取。 */
      function rediscoverReader() {
        if (disposed || !refreshReader || !isActive()) return false;
        if (readerRetryInFlight) return false;
        var now = Date.now();
        if (now < readerRetryNextAt) return false;
        var delay = Math.min(readerRetryMaxMs, readerRetryBaseMs * Math.pow(2, readerRetryAttempts));
        readerRetryAttempts += 1;
        readerRetryNextAt = now + delay;
        readerRetryInFlight = true;
        Promise.resolve().then(function () {
          return refreshReader();
        }).catch(function () {
          return null;
        }).then(function () {
          readerRetryInFlight = false;
          if (disposed || !isActive()) return null;
          // 仍不可用（宿主还没 ready）：保持现状，等下一轮退避。
          if (readerGate() !== null) return null;
          resetReaderRetry();
          return refreshSnapshot();
        }).catch(function () {
          readerRetryInFlight = false;
        });
        return true;
      }

      function refresh(reloadReader) {
        if (disposed || !isActive()) return Promise.resolve(null);
        if (reloadReader === true && refreshReader) {
          resetReaderRetry();
          return Promise.resolve().then(function () {
            return refreshReader();
          }).catch(function () {
            return null;
          }).then(function () {
            // 列表已发布 → 立刻同步进 store（不依赖后面的快照分支是否走幂等短路）。
            syncReaderIntoStore();
            return refreshSnapshot();
          });
        }
        return refreshSnapshot();
      }

      /**
       * global 的有界重发现：正式端点可能比插件晚 ready（404/503）。
       * 复用 session 的退避参数，只重试**快照**（global 没有 roots reader）。
       */
      function rediscoverGlobal() {
        if (disposed || !isActive() || !loadSnapshot) return false;
        if (readerRetryInFlight) return false;
        var now = Date.now();
        if (now < readerRetryNextAt) return false;
        var delay = Math.min(readerRetryMaxMs, readerRetryBaseMs * Math.pow(2, readerRetryAttempts));
        readerRetryAttempts += 1;
        readerRetryNextAt = now + delay;
        readerRetryInFlight = true;
        Promise.resolve().then(function () {
          return refreshSnapshot();
        }).catch(function () {
          return null;
        }).then(function () {
          readerRetryInFlight = false;
        });
        return true;
      }

      /**
       * 全局（跨会话）刷新：同一个 controller，不解析受信任 root、不走 roots 授权门禁、
       * 请求不带 rootSessionId。单飞 / 期限 / 编号 / 迟到丢弃与 session 完全一致。
       */
      function refreshGlobalSnapshot() {
        if (inFlight !== null) {
          if (Date.now() - inFlight.startedAt <= requestTimeoutMs) return inFlight.promise;
          requestId += 1;
          dropInFlight();
        }
        var current = store.getSnapshot();
        var request = ++requestId;
        var controller = null;
        var signal;
        if (typeof AbortController === "function") {
          controller = new AbortController();
          signal = controller.signal;
        }
        update({ status: current.snapshot ? current.status : "loading", error: "", refreshing: true });
        var settled = false;
        var timeoutTimer = null;
        var entry = {
          id: request,
          root: null,
          startedAt: Date.now(),
          promise: null,
          timeout: null,
          abort: controller ? function () { controller.abort(); } : null
        };
        function expire() {
          if (settled || disposed || request !== requestId) return;
          settled = true;
          requestId += 1;
          if (inFlight && inFlight.id === request) inFlight = null;
          if (entry.abort) {
            try { entry.abort(); } catch (error) { /* 已结算 */ }
          }
          var previous = store.getSnapshot();
          update({
            status: previous.snapshot ? "disconnected" : "error",
            error: "活动状态读取超时。",
            refreshing: false
          });
        }
        entry.promise = Promise.resolve().then(function () {
          return loadSnapshot(null, signal, "global");
        }).then(function (value) {
          if (settled || disposed || request !== requestId || !isActive()) return null;
          settled = true;
          if (timeoutTimer !== null) { clearTimeout(timeoutTimer); timeoutTimer = null; }
          if (inFlight && inFlight.id === request) inFlight = null;
          var snapshot = normalizeOfficeSnapshot(value, "global");
          if (!snapshot) {
            update({ status: "error", error: "OfficeSnapshot V1 格式无效（全局）。", refreshing: false });
            return null;
          }
          if (lastRoot === null && snapshot.updatedAt < lastUpdatedAt) {
            // 同一作用域的 updatedAt 不许倒退（乱序/旧响应），保留现有快照。
            update({ refreshing: false });
            recomputeStale();
            return null;
          }
          lastRoot = null;
          lastUpdatedAt = snapshot.updatedAt;
          var selectedTeamId = store.getSnapshot().selectedTeamId;
          if (selectedTeamId === "") {
            for (var i = 0; i < snapshot.runs.length; i += 1) {
              if (snapshot.runs[i].status === "running" && snapshot.runs[i].teamId) {
                selectedTeamId = snapshot.runs[i].teamId;
                break;
              }
            }
          }
          update({
            status: statusFor(snapshot, null),
            snapshot: snapshot,
            rootSessionId: null,
            error: "",
            refreshing: false,
            selectedTeamId: selectedTeamId
          });
          return snapshot;
        }).catch(function (error) {
          if (settled || disposed || request !== requestId || !isActive()) return null;
          settled = true;
          if (timeoutTimer !== null) { clearTimeout(timeoutTimer); timeoutTimer = null; }
          if (inFlight && inFlight.id === request) inFlight = null;
          var previous = store.getSnapshot();
          var message = error && typeof error.message === "string" ? error.message.slice(0, 240) : "";
          var failureCode = error && typeof error.code === "string" ? error.code : "";
          var failureStatus = "";
          if (previous.snapshot === null) {
            if (failureCode === "office/unauthorized") failureStatus = "unauthorized";
            else if (failureCode === "office/forbidden") failureStatus = "forbidden";
            else if (failureCode === "office/endpoint-missing") failureStatus = "missing";
          }
          update({
            status: failureStatus !== "" ? failureStatus : (previous.snapshot ? "disconnected" : "error"),
            error: message,
            code: failureCode,
            refreshing: false
          });
          // 新端点 404 / 503 不是终态：有界退避重发现（成功即自愈），不永久空。
          if (failureCode === "office/endpoint-missing" || failureCode === "office/http-503" || failureCode === "office/unavailable") {
            rediscoverGlobal();
          }
          return null;
        });
        inFlight = entry;
        timeoutTimer = setTimeout(expire, requestTimeoutMs);
        entry.timeout = timeoutTimer;
        return entry.promise;
      }

      function refreshSnapshot() {
        if (disposed || !isActive()) return Promise.resolve(null);
        // 轮询路径也同步一次：roots/rootsStatus 变化必须能被 UI 看到。
        syncReaderIntoStore();
        if (!loadSnapshot) {
          update({ status: "unavailable", error: "", refreshing: false });
          return Promise.resolve(null);
        }
        // 全局域：没有 root 概念，直接走 global-snapshot。
        if (scopeMode === "global") return refreshGlobalSnapshot();
        // reader 传输层已明确不可用（401/403/端点缺失）：不发起必失败的快照请求，如实显示状态。
        var gate = readerGate();
        if (gate !== null) {
          requestId += 1;
          dropInFlight();
          var reader = readerState();
          update({
            status: gate,
            error: reader && typeof reader.error === "string" ? reader.error : "",
            code: reader && typeof reader.code === "string" ? reader.code : "",
            refreshing: false
          });
          // P1：missing/unavailable 只说明「远端此刻没有」，不是永久终态 ——
          // 宿主晚 ready 时靠共享退避自动重发现；401/403 不重试（不制造认证风暴）。
          if (gate === "unavailable") rediscoverReader();
          return Promise.resolve(null);
        }
        var root = resolveRoot();
        if (root === null) {
          // 没有受信任 root 就不读任何会话：绝不采信响应里的 root。
          // 列表仍在加载 / 上次读取失败时保留对应状态与原因，不要把它吞成"没有会话"。
          requestId += 1;
          dropInFlight();
          var readerNone = readerState();
          var emptyStatus = "no-session";
          var emptyError = "";
          if (readerNone && readerNone.status === "loading") {
            emptyStatus = "loading";
          } else if (readerNone && readerNone.status === "error") {
            emptyStatus = "error";
            emptyError = typeof readerNone.error === "string" ? readerNone.error : "";
          }
          var none = store.getSnapshot();
          if (none.rootSessionId === null && none.snapshot === null
            && none.status === emptyStatus && none.error === emptyError) {
            return Promise.resolve(null);
          }
          resetForRoot(null);
          update({ status: emptyStatus, snapshot: null, error: emptyError, refreshing: false });
          return Promise.resolve(null);
        }
        var current = store.getSnapshot();
        if (root !== current.rootSessionId) {
          // 会话切换：旧快照/选择作废，在途请求失效，迟到响应不得覆盖新会话。
          requestId += 1;
          dropInFlight();
          resetForRoot(root);
          current = store.getSnapshot();
        }
        if (inFlight !== null) {
          if (Date.now() - inFlight.startedAt <= requestTimeoutMs) return inFlight.promise;
          // 挂起超过期限：失效旧编号并释放互斥位，本次照常发起新请求。
          requestId += 1;
          dropInFlight();
          current = store.getSnapshot();
        }
        var request = ++requestId;
        var controller = null;
        var signal;
        if (typeof AbortController === "function") {
          controller = new AbortController();
          signal = controller.signal;
        }
        update({
          status: current.snapshot ? current.status : (root === null ? "no-session" : "loading"),
          error: "",
          refreshing: true
        });
        var settled = false;
        var timeoutTimer = null;
        var entry = {
          id: request,
          root: root,
          startedAt: Date.now(),
          promise: null,
          timeout: null,
          abort: controller ? function () { controller.abort(); } : null
        };
        function expire() {
          if (settled || disposed || request !== requestId) return;
          settled = true;
          // 旧编号立即失效：迟到的结果不会再被这个 controller 采信。
          requestId += 1;
          if (inFlight && inFlight.id === request) inFlight = null;
          if (entry.abort) {
            try {
              entry.abort();
            } catch (error) {
              /* 已结算 */
            }
          }
          var previous = store.getSnapshot();
          update({
            status: previous.snapshot ? "disconnected" : "error",
            error: "活动状态读取超时。",
            refreshing: false
          });
        }
        entry.promise = Promise.resolve().then(function () {
          return loadSnapshot(root, signal);
        }).then(function (value) {
          if (settled || disposed || request !== requestId || !isActive()) return null;
          settled = true;
          if (timeoutTimer !== null) {
            clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          if (inFlight && inFlight.id === request) inFlight = null;
          // 显式声明本轮期望域：session 刷新不接受任何 global 形态的响应。
          var snapshot = normalizeOfficeSnapshot(value, "session");
          if (!snapshot) {
            update({ status: "error", error: "OfficeSnapshot V1 格式无效。", refreshing: false });
            return null;
          }
          if (snapshot.scope.rootSessionId !== root) {
            // 返回的 scope 不是本次请求的 root：不采信，也绝不据此改当前 root。
            update({ status: "error", error: "活动快照的会话范围与当前会话不一致。", refreshing: false });
            return null;
          }
          if (lastRoot === root && snapshot.updatedAt < lastUpdatedAt) {
            // 同一 root 的 updatedAt 不许倒退（乱序/旧响应），保留现有快照。
            update({ refreshing: false });
            recomputeStale();
            return null;
          }
          lastRoot = root;
          lastUpdatedAt = snapshot.updatedAt;
          var selectedTeamId = store.getSnapshot().selectedTeamId;
          if (selectedTeamId === "") {
            for (var i = 0; i < snapshot.runs.length; i += 1) {
              if (snapshot.runs[i].status === "running" && snapshot.runs[i].teamId) {
                selectedTeamId = snapshot.runs[i].teamId;
                break;
              }
            }
          }
          update({
            status: statusFor(snapshot, root),
            snapshot: snapshot,
            rootSessionId: root,
            error: "",
            refreshing: false,
            selectedTeamId: selectedTeamId
          });
          return snapshot;
        }).catch(function (error) {
          if (settled || disposed || request !== requestId || !isActive()) return null;
          settled = true;
          if (timeoutTimer !== null) {
            clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          if (inFlight && inFlight.id === request) inFlight = null;
          var previous = store.getSnapshot();
          var message = error && typeof error.message === "string" ? error.message.slice(0, 240) : "";
          // 传输层错误码 → 精确状态：登录失效 / 该会话未授权 / 端点缺失各说各的，
          // 不把 401 说成“读取失败”、也不把 403 说成“没有活动”。
          var failureStatus = "";
          var failureCode = error && typeof error.code === "string" ? error.code : "";
          if (previous.snapshot === null) {
            if (failureCode === "office/unauthorized") failureStatus = "unauthorized";
            else if (failureCode === "office/forbidden") failureStatus = "forbidden";
            else if (failureCode === "office/root-not-authorized") failureStatus = "root-unauthorized";
            else if (failureCode === "office/endpoint-missing") failureStatus = "missing";
            else if (failureCode === "office/root-required") failureStatus = "no-session";
          }
          update({
            status: failureStatus !== "" ? failureStatus : (previous.snapshot ? "disconnected" : "error"),
            error: message,
            // 业务码必须贯穿到 UI：401 / 403（传输门禁 vs 逐 root 越权）/ 404 / 超时 / 解码各自可诊断。
            code: failureCode,
            refreshing: false
          });
          return null;
        });
        inFlight = entry;
        timeoutTimer = setTimeout(expire, requestTimeoutMs);
        entry.timeout = timeoutTimer;
        return entry.promise;
      }

      /** 把 root 读数与当前绑定对齐；集成方在切换会话时可主动调用。 */
      function syncRoot() {
        if (disposed) return store.getSnapshot().rootSessionId;
        // 全局域没有会话绑定：全局刷新/重新进入**绝不**改任何 sidebar 的绑定，也绝不清空快照。
        if (scopeMode === "global") return null;
        var root = resolveRoot();
        if (root === store.getSnapshot().rootSessionId) return root;
        requestId += 1;
        dropInFlight();
        resetForRoot(root);
        update({
          status: loadSnapshot ? (root === null ? "no-session" : "loading") : "unavailable",
          refreshing: false
        });
        return root;
      }

      /** 显式设置受信任 root（没有 getRootSessionId 时使用）；root 改变立即作废快照与选择。 */
      function setRootSessionId(value) {
        if (readRoot) return store.getSnapshot().rootSessionId;
        staticRoot = normalizeRootSessionId(value);
        var root = syncRoot();
        if (isActive() && loadSnapshot) refresh();
        return root;
      }

      /** 当前已绑定的受信任 root（未绑定 = null）；集成方读它判断“要不要显示选择/不可用”。 */
      function getRootSessionId() {
        return store.getSnapshot().rootSessionId;
      }

      function open() {
        if (disposed) return;
        opened = true;
        update({ open: true });
        syncRoot();
        if (!loadSnapshot) {
          update({ status: "unavailable", error: "", refreshing: false });
          return;
        }
        // 打开时重载会话列表：上次的 401/暂时失败不会变成本次打开的死状态。
        refresh(true);
        startTimers();
      }

      function close() {
        opened = false;
        update({ open: false, refreshing: false });
        // 左侧栏面板可能仍在看同一份活动：两个入口都关掉才撤销在途请求并停轮询。
        if (panelOpened > 0) return;
        requestId += 1;
        dropInFlight();
        clearTimer();
      }

      /**
       * 左侧栏主面板进入 / 离开。
       * 与 open() 独立：不写 store.open，所以「设置 → CoHub 代理」不会因为面板被点开而跳成办公室，
       * 面板切走也不会关掉设置页的办公室；两者只共享同一份 controller 与活动读取。
       */
      function enterPanel() {
        if (disposed) return;
        panelOpened += 1;
        if (panelOpened > 1 || opened) return;
        syncRoot();
        if (!loadSnapshot) {
          update({ status: "unavailable", error: "", refreshing: false });
          return;
        }
        refresh(true);
        startTimers();
      }

      function leavePanel() {
        if (disposed) return;
        panelOpened = Math.max(0, panelOpened - 1);
        if (panelOpened > 0 || opened) return;
        requestId += 1;
        dropInFlight();
        clearTimer();
      }

      function selectTeam(id) {
        var value = typeof id === "string" ? id : "";
        var current = store.getSnapshot();
        if (value === current.selectedTeamId && current.selectedRole === "") return;
        update({ selectedTeamId: value, selectedRole: "" });
      }

      function selectRole(id) {
        var value = typeof id === "string" ? id : "";
        if (value === store.getSnapshot().selectedRole) return;
        update({ selectedRole: value });
      }

      function dispose() {
        if (disposed) return;
        opened = false;
        panelOpened = 0;
        requestId += 1;
        dropInFlight();
        clearTimer();
        disposed = true;
        store.set({
          open: false,
          status: loadSnapshot ? "loading" : "unavailable",
          snapshot: null,
          scopeMode: scopeMode,
          rootSessionId: null,
          error: "",
          refreshing: false,
          selectedTeamId: "",
          selectedRole: "",
          roots: [],
          rootsStatus: "",
          rootsError: "",
          rootsCode: ""
        });
      }

      return {
        store: store,
        /** 'global' | 'session'：公开只读，供集成方与测试断言作用域不串。 */
        scopeMode: scopeMode,
        start: function () {
          disposed = false;
          return dispose;
        },
        open: open,
        close: close,
        enterPanel: enterPanel,
        leavePanel: leavePanel,
        refresh: refresh,
        syncRoot: syncRoot,
        getRootSessionId: getRootSessionId,
        setRootSessionId: setRootSessionId,
        selectTeam: selectTeam,
        selectRole: selectRole,
        dispose: dispose
      };
    }

    var EMPTY_STATE = Object.freeze({
      status: "loading",
      writable: false,
      dirty: false,
      conflicted: false,
      saving: false,
      saved: false,
      failed: false,
      rows: [],
      providers: [],
      modelsByProvider: {},
      // effortsByModel[provider][modelId] = [{ id, label }]；模型不支持推理强度时该键缺失。
      effortsByModel: {},
      catalogStatus: "loading",
      catalogError: "",
      roles: [],
      savedRoles: [],
      savedOverrides: [],
      rolesDirty: false,
      rolesSaved: false,
      rolesFailed: false,
      roleErrors: [],
      teams: [],
      savedTeams: [],
      activeTeam: "",
      teamsDirty: false,
      teamsSaved: false,
      teamsFailed: false,
      teamErrors: [],
      teamsNotice: "",
      expandedTeam: -1,
      // 队长提示词预览展开的是哪个团队行下标；-1 = 全收起（折叠区默认收起）。
      teamPreview: -1,
      // 角色详情面板（提示词 + 绑定工具）展开的是哪个角色名；"" = 全收起。
      expandedRole: "",
      // 设置页 tab 选中态（"teams" | "roles"）：只活在 controller 闭包里，不写配置。
      tab: "teams",
      // 默认预设（remote.agentPresets.list 里 isDefault=true 的那一项）；取不到时 null。
      presetStatus: "loading",
      presetDefault: null
    });

    function selectAllSnapshot(value) {
      return value;
    }

    /** props.useCohubSkills 缺失时的常量 hook（保持 hook 调用顺序稳定）。 */
    function useStaticState(selector) {
      return selector(EMPTY_STATE);
    }
function officeRunLabel(status, t) {
      var keys = { starting: "officeStarting", running: "officeRunning", completed: "officeCompleted", failed: "officeFailed", timeout: "officeTimeout", aborted: "officeAborted" };
      return keys[status] ? t(keys[status]) : t("officeIdle");
    }
function officeStatusMessage(status, t) {
      var keys = {
        loading: "officeLoading", unavailable: "officeUnavailable", error: "officeError",
        "auth-unavailable": "officeAuthUnavailable",
        unauthorized: "officeUnauthorized", forbidden: "officeForbidden",
        missing: "officeEndpointMissing", "root-unauthorized": "officeRootNotAuthorized",
        "no-session": "officeNoSession", ready: "officeAvailable", stale: "officeStale", disconnected: "officeDisconnected"
      };
      return keys[status] ? t(keys[status]) : t("officeUnavailable");
    }
function officeTime(value) {
      if (typeof value !== "number" || !Number.isFinite(value)) return "—";
      try { return new Date(value).toLocaleString(); } catch (error) { return "—"; }
    }
function stableRunOrder(a, b) {
      var sa = typeof a.startedAt === "number" ? a.startedAt : Number.MAX_SAFE_INTEGER;
      var sb = typeof b.startedAt === "number" ? b.startedAt : Number.MAX_SAFE_INTEGER;
      if (sa !== sb) return sa < sb ? -1 : 1;
      var ra = typeof a.rootSessionId === "string" ? a.rootSessionId : "";
      var rb = typeof b.rootSessionId === "string" ? b.rootSessionId : "";
      if (ra !== rb) return ra < rb ? -1 : 1;
      var ia = typeof a.id === "string" ? a.id : "";
      var ib = typeof b.id === "string" ? b.id : "";
      if (ia !== ib) return ia < ib ? -1 : 1;
      return 0;
    }
var OFFICE_DETAIL_ID = "cohub-office-detail-panel";
function revealOfficeDetail() {
      if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return;
      var schedule = typeof requestAnimationFrame === "function"
        ? requestAnimationFrame
        : function (fn) { return setTimeout(fn, 0); };
      schedule(function () {
        var panel = document.getElementById(OFFICE_DETAIL_ID);
        if (!panel) return;
        if (typeof panel.scrollIntoView === "function") {
          try { panel.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (error) { try { panel.scrollIntoView(); } catch (ignored) { /* 无 scrollIntoView */ } }
        }
        if (typeof panel.focus === "function") {
          // preventScroll：滚动已由上面负责，重复滚动会让焦点落在视口中缝。
          try { panel.focus({ preventScroll: true }); } catch (error) { try { panel.focus(); } catch (ignored) { /* 无焦点能力 */ } }
        }
      });
    }
function OfficeView(props) {
      var h = React.createElement;
      var t = typeof props.t === "function" ? props.t : fallbackTranslate;
      var state = props.state || {};
      var skills = props.skills || EMPTY_STATE;
      var snapshot = state.snapshot;
      var teams = builtinTeamsOf(ROLE_CATALOG).concat(Array.isArray(skills.savedTeams) ? skills.savedTeams : []);
      // 作用域：同一份 OfficeView 渲染两种域。
      //  - global：跨全部会话，**没有**当前会话、不显示会话下拉；空活动也是合法 ready。
      //  - session：右栏 tab 绑定单个会话，只认 controller 的受信任 root（不读响应里的 root）。
      var scopeMode = state.scopeMode === "global" ? "global" : "session";
      var isGlobal = scopeMode === "global";
      var rootId = isGlobal ? null : normalizeRootSessionId(state.rootSessionId);
      var hasUsableSnapshot = !!snapshot && (
        isGlobal
          ? (state.status === "ready" || state.status === "stale" || state.status === "disconnected")
          : (rootId !== null && (state.status === "ready" || state.status === "stale" || state.status === "disconnected")));
      var live = state.status === "ready" && !!snapshot && !!snapshot.scope && typeof snapshot.updatedAt === "number" && Date.now()-snapshot.updatedAt <= 15000 && snapshot.updatedAt <= Date.now()+5000
        && (isGlobal ? snapshot.scope.mode === "global" : (rootId !== null && snapshot.scope.rootSessionId === rootId));
      var nativeRef = React.useRef ? React.useRef(null) : {current:null};
      if (React.useEffect) React.useEffect(function(){
        var node=nativeRef.current;if(!node)return;
        function assetEvent(event){
          var image=event.target;if(!image || !image.closest || !image.closest('.cohub-upstream-office'))return;
          officeClientLog(event.type==='error' ? 'asset-error':'asset-decoded',{path:'lifecycle',stage:'decode',status:null,errorCode:event.type==='error' ? 'office/asset-load':undefined});
        }
        node.addEventListener('error',assetEvent,true);node.addEventListener('load',assetEvent,true);
        return function(){node.removeEventListener('error',assetEvent,true);node.removeEventListener('load',assetEvent,true);};
      },[]);
      var motionState = React.useState ? React.useState(true) : [true,function(){}];
      var visible = motionState[0];
      if (React.useEffect) React.useEffect(function () {
        var media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
        function sync(){motionState[1](!document.hidden && !(media && media.matches));}
        sync(); document.addEventListener('visibilitychange',sync);
        if(media && media.addEventListener) media.addEventListener('change',sync);
        return function(){document.removeEventListener('visibilitychange',sync);if(media && media.removeEventListener)media.removeEventListener('change',sync);};
      }, []);
      var team = null;
      for (var i = 0; i < teams.length; i += 1) if (teams[i].id === state.selectedTeamId) { team = teams[i]; break; }
      if (!team && teams.length) {
        // 没选中（或选中的团队已不存在）时优先落到当前 root 有活动记录的团队，不默认展示无活动的内置团队。
        var activeTeamId = "";
        if (hasUsableSnapshot) {
          for (var probeIndex = 0; probeIndex < snapshot.runs.length; probeIndex += 1) {
            var probe = snapshot.runs[probeIndex];
            // 全局域：活动团队从所有会话里挑，不按 root 过滤（团队筛选仍然生效）。
            if (!probe.teamId) continue;
            if (!isGlobal && probe.rootSessionId !== rootId) continue;
            if (probe.status === "running" || probe.status === "starting") { activeTeamId = probe.teamId; break; }
          }
        }
        for (var t2 = 0; t2 < teams.length; t2 += 1) {
          if (activeTeamId !== "" && teams[t2].id === activeTeamId) { team = teams[t2]; break; }
        }
        if (!team) team = teams[0];
      }
      var members = team && Array.isArray(team.members) ? team.members : [];
      var teamRuns = [];
      var unassigned = 0;
      if (hasUsableSnapshot) {
        for (var r = 0; r < snapshot.runs.length; r += 1) {
          var run = snapshot.runs[r];
          // 全局域不按 root 丢弃任何 run：只按团队筛（团队筛选在两种域都保留）。
          if (!isGlobal && run.rootSessionId !== rootId) continue;
          if (!run.teamId) unassigned += 1;
          if (team && run.teamId === team.id) teamRuns.push(run);
        }
      }
      // 名册外运行：当前 root + 当前团队有记录，但角色已不在保存的名册里（运行期间改了名册）。
      var orphanRuns = [];
      for (var orphanIndex = 0; orphanIndex < teamRuns.length; orphanIndex += 1) {
        if (members.indexOf(teamRuns[orphanIndex].role) < 0) orphanRuns.push(teamRuns[orphanIndex]);
      }
      var running = 0;
      var starting = 0;
      for (var c = 0; c < teamRuns.length; c += 1) {
        if (teamRuns[c].status === "running") running += 1;
        if (teamRuns[c].status === "starting") starting += 1;
      }
      function roleRuns(roleId) {
        var found = [];
        for (var n = 0; n < teamRuns.length; n += 1) if (teamRuns[n].role === roleId) found.push(teamRuns[n]);
        // 全局域同一角色可在多个会话里同时 active → 用稳定身份序，主任务/模型不随 poll 抖动。
        if (isGlobal) found.sort(stableRunOrder);
        return found;
      }
      var selectedRole = state.selectedRole || "";
      if (members.indexOf(selectedRole) < 0) selectedRole = "";
      var selected = selectedRole ? roleDetailOf(selectedRole, skills.savedRoles || [], skills.savedOverrides || []) : null;
      var selectedRuns = selectedRole ? roleRuns(selectedRole) : [];
      var nativeRoles = members.filter(function(id){return typeof id === 'string' && id;}).map(function(id){
        var configured = officeConfiguredModel(skills,id);
        var primary = officeRunSummary(roleRuns(id)).primary;
        var family = officeModelFamily(officeAvatarModel(primary ? primary.model : undefined,configured));
        var label = t('skill.'+id);
        var tool = OFFICE_DUTY_TOOLS[officeOutfit(id,roleKindOf(id,skills.savedRoles || []))] || OFFICE_DUTY_TOOLS.badge;
        return {id:id,name:label === 'skill.'+id ? ({"co-team-lead":"团队队长","co-team-member":"团队成员","co-writer":"中文写作","co-editor":"中文审校","co-outliner":"提纲规划"}[id] || id):label,spriteBase:typeof OfficeUpstream === 'object' ? OfficeUpstream.nativeSkinForModelFamily(family) : 'Claude-1',hat:tool[0]};
      });
      // 全局域：空 runs 是合法的「办公室就绪、当前没人接任务」→ 原生 mode 用 ambient
      // 保常驻名册 idle；只有快照不可信时才降 unknown（不造任务、不 fake 完成）。
      var nativeSignal = isGlobal
        ? { mode: !hasUsableSnapshot ? 'unknown' : live ? (teamRuns.length ? 'ready' : 'ambient') : 'unknown',
            runs: hasUsableSnapshot && team ? teamRuns.filter(function(run){return members.indexOf(run.role)>=0;}) : [] }
        : {mode:!rootId ? 'ambient' : live ? 'ready':'unknown',runs:live && team ? teamRuns.filter(function(run){return members.indexOf(run.role)>=0;}) : []};
      var detailPanelRef = React.useRef ? React.useRef(null) : {current:null};
      var detailFocusGeneration = React.useRef ? React.useRef(0) : {current:0};
      function chooseNativeRole(id){
        var ticket = ++detailFocusGeneration.current;
        if(typeof props.selectRole === 'function')props.selectRole(id);
        requestAnimationFrame(function(){if(ticket === detailFocusGeneration.current && detailPanelRef.current)detailPanelRef.current.focus({preventScroll:true});});
      }
      function closeNativeDetail(){
        ++detailFocusGeneration.current;
        var nodes = nativeRef.current ? nativeRef.current.querySelectorAll('[data-office-role]') : [];
        for(var i=0;i<nodes.length;i++)if(nodes[i].getAttribute('data-office-role')===selectedRole){var button=nodes[i].querySelector('.cohub-upstream-name');if(button)button.focus({preventScroll:true});break;}
        if(typeof props.selectRole === 'function')props.selectRole('');
      }
      function nativeAssetUrl(rel){return resolveOfficeUrl('/api/cohub/office/assets/claude-office/'+rel);}
      // 根会话选择：**全局域根本没有会话下拉** —— 只有 session 域才列授权端点给的会话；
      // 当前选择不在列表里时给占位项，绝不默默换成别人。
      var rootChoices = isGlobal
        ? (snapshot && Array.isArray(snapshot.roots) ? snapshot.roots : [])
        : (Array.isArray(state.roots) ? state.roots : []);
      var rootKnown = false;
      var rootOptions = [];
      for (var rc = 0; rc < rootChoices.length; rc += 1) {
        var choice = rootChoices[rc];
        var choiceId = choice && typeof choice.sessionId === "string" ? choice.sessionId : "";
        if (choiceId === "") continue;
        if (choiceId === rootId) rootKnown = true;
        var choiceLabel = choice.title ? choice.title : choiceId.slice(-8);
        // 同名会话靠服务端可信工作区标签区分（标签不含绝对路径）。
        if (choice.workspace && typeof choice.workspace.title === "string" && choice.workspace.title !== "") {
          choiceLabel = "[" + choice.workspace.title + "] " + choiceLabel;
        }
        if (choice.current === true) choiceLabel += " · " + t("officeSessionCurrent");
        rootOptions.push(h("option", { key: choiceId, value: choiceId }, choiceLabel));
      }
      if (!rootKnown) {
        // 列表为空 / 尚未选择 / 旧选择已不在授权列表：显示占位，不伪造一个会话。
        rootOptions.unshift(h("option", { key: "__none", value: "" },
          rootChoices.length === 0 ? t("officeSessionEmpty") : t("officeSessionHint")));
      }
      var teamOptions = [h("option", { key: "__none", value: "" }, t("officeNoTeam"))];
      // 列表非空但未选中：这不是「没有会话」，状态行与提示都要指向可操作的下拉。
      // 全局域恒定无会话可选（也不该有），所以永不进入「请选择会话」提示分支。
      var rootPickable = !isGlobal && rootChoices.length > 0 && rootId === null;
      for (var o = 0; o < teams.length; o += 1) teamOptions.push(h("option", {
        key: (teams[o].builtin ? "builtin-" : "custom-") + teams[o].id, value: teams[o].id
      }, teams[o].name + (teams[o].builtin ? " · " + t("teamBuiltinBadge") : "")));
      /**
       * 全局域来源会话标签：优先真实 roots 白名单里的标题，其次短 id。
       * 只用端点给的可展示字段，不含路径/凭据/绝对地址。
       */
      function rootLabelOf(sessionId) {
        var id = typeof sessionId === "string" ? sessionId : "";
        if (id === "") return "";
        for (var q = 0; q < rootChoices.length; q += 1) {
          var choiceQ = rootChoices[q];
          if (!choiceQ || choiceQ.sessionId !== id) continue;
          if (typeof choiceQ.title === "string" && choiceQ.title !== "") return choiceQ.title;
        }
        return id.length > 8 ? id.slice(-8) : id;
      }
      var detail;
      if (!team) detail = h("p", { className: "cohub-office-detail-empty" }, t("officeNoTeam"));
      else if (!selected) detail = h("p", { className: "cohub-office-detail-empty" }, t("officeSelectSeat") + " · " + t("officeTeamPreview"));
      else {
        var runsList = [];
        for (var d = 0; d < selectedRuns.length; d += 1) {
          var entry = selectedRuns[d];
          // 跨根同 id 的 run 是不同个体：React key 必须复合，否则详情列表会复用旧节点。
          runsList.push(h("article", { key: (entry.rootSessionId || "") + "\u0000" + entry.id, className: "cohub-office-run" },
            h("div", { className: "cohub-office-run-head" }, h("strong", null, officeRunLabel(entry.status, t)), h("code", null, entry.id)),
            h("p", { className: "cohub-office-run-task" }, entry.task),
            h("p", { className: "cohub-office-run-model" }, officeModelText(entry.model)),
            h("p", { className: "cohub-office-run-times" }, t("officeStarted") + " · " + officeTime(entry.startedAt)
              + (entry.endedAt !== undefined ? "　" + t("officeEnded") + " · " + officeTime(entry.endedAt) : "")),
            // 全局域：每条任务标注来源会话（title 优先，其次短 id），角色任务数与列表条数一致。
            isGlobal ? h("p", { className: "cohub-office-run-source" },
              t("officeRunSource") + " · " + rootLabelOf(entry.rootSessionId)) : null,
            entry.childSessionId ? h("code", { className: "cohub-office-run-id" }, entry.childSessionId) : null,
            entry.error ? h("p", { className: "cohub-office-run-error" }, t("officeErrorDetail") + "：" + entry.error) : null));
        }
        var label = t("skill." + selectedRole);
        var detailPrimary = officeRunSummary(selectedRuns).primary;
        var detailConfigured = officeConfiguredModel(skills, selectedRole);
        var detailModel = detailPrimary ? detailPrimary.model : detailConfigured;
        var detailFamily = officeModelFamily(officeAvatarModel(detailPrimary ? detailPrimary.model : undefined, detailConfigured));
        detail = h("div", { className: "cohub-office-detail" },
          h("div", { className: "cohub-office-art-detail" }, h(OfficeAvatar, { seatKey: "detail-" + selectedRole, family: detailFamily, outfit: officeOutfit(selectedRole), action: detailPrimary ? detailPrimary.status : "idle" })),
          h("p", { className: "cohub-office-run-model" }, "模型原画 · 办公室里按模型家族换成该角色的社区原画站姿单帧；模型决定人物，职责只换工具与工牌。素材暂无步行帧，移动时是同一站姿滑行"),
          h("p", {className:"cohub-office-art-credit"},"原画：",h("a",{href:"https://space.bilibili.com/4168597",target:"_blank",rel:"noreferrer"},"ZipZipPipe（胖次狐）")," · ",h("a",{href:"https://github.com/lmy414/ai-chan-sheets",target:"_blank",rel:"noreferrer"},"社区图集来源")),
          h("div", { className: "cohub-office-detail-heading" }, h("span", { className: "cohub-office-detail-avatar", "aria-hidden": "true" }, h("i", null)),
            h("div", null, h("h3", null, label === "skill." + selectedRole ? ({"co-team-lead":"团队队长","co-team-member":"团队成员","co-writer":"中文写作","co-editor":"中文审校","co-outliner":"提纲规划"}[selectedRole] || selectedRole) : label), h("code", null, selectedRole))),
          h("div", { className: "cohub-office-detail-meta" },
            h("span", { className: "cohub-badge cohub-badge-tier" }, roleKindOf(selectedRole, skills.savedRoles || []) === "lead" ? t("officeLead") : t("roleKindMember")),
            team.lead === selectedRole ? h("span", { className: "cohub-badge cohub-badge-lead" }, t("officeLead")) : null),
          h("section", { className: "cohub-office-duty" }, h("h4", null, t("officeDuty")), h("p", null, selected.description || t("officeNoRoleDetail"))),
          !selectedRuns.length ? h("p", { className: "cohub-office-run-model" }, officeModelText(officeConfiguredModel(skills, selectedRole))) : null,
          h("div", { className: "cohub-office-activity-head" }, h("h4", null, t("officeTask")), h("span", null, selectedRuns.length || (live ? t("officeIdle") : t("officeUnknown")))),
          runsList.length ? h("div", { className: "cohub-office-run-list" }, runsList)
            : h("p", { className: "cohub-office-detail-empty" }, state.status === "ready" ? t("officeNoTasks") : officeStatusMessage(state.status, t)));
      }
      var statusClass = "cohub-office-status" + (state.status === "ready" ? " cohub-office-status-ok" : state.status === "stale" ? " cohub-office-status-stale" : state.status === "error" || state.status === "disconnected" || state.status === "unauthorized" || state.status === "forbidden" || state.status === "root-unauthorized" ? " cohub-office-status-warn" : "");
      var notice = ""; // ready 时任务数已在状态行，留出场景可用高度。
      if (state.status === "unavailable" || state.status === "auth-unavailable" || state.status === "loading" || state.status === "no-session" || state.status === "stale" || state.status === "disconnected" || state.status === "error" || state.status === "unauthorized" || state.status === "forbidden" || state.status === "root-unauthorized") notice = officeStatusMessage(state.status, t) + (state.error ? " · " + state.error : "");
      // 有会话可选只是还没选：把「当前没有可观测的会话」换成可操作提示（含真实条数）。
      if (rootPickable) notice = t("officeSessionPickNotice", { count: rootChoices.length });
      // 诊断码：失败状态旁边给出可复制的 errorCode（路由缺失 / 401 / 403 / 素材缺失各不相同）。
      var officeDiagCode = typeof state.code === "string" && state.code !== "" ? state.code : "";
      var officeNoticeRetry = state.status !== "ready" && state.status !== "loading" && typeof props.refresh === "function"
        ? h("button", { type: "button", className: "cohub-button cohub-button-ghost cohub-office-retry", disabled: !props.canRefresh || state.refreshing, onClick: props.refresh }, t("officeRefresh"))
        : null;
      return h("div", { ref:nativeRef, className: "cohub-office-view",
        // 作用域/视图模式透出到 DOM：右栏 tab（session）与全局面板（global）永不共用一个状态。
        "data-office-scope": scopeMode,
        "data-office-view-mode": props.viewMode === "session" ? "session" : "global" },
        h("div", {className:'cohub-office-topbar'}, h("header", { className: "cohub-office-header" },
          h("div", null, h("span", { className: "cohub-office-eyebrow" }, "COHUB · TEAM FLOOR"), h("h2", { className: "cohub-office-title" }, t("officeTitle")), h("p", { className: "cohub-office-description" }, t("officeDescription"))),
          // 「返回对话」只属于宿主 main 面板；右栏 tab 由宿主自己的关闭按钮管理。
          typeof props.closeOffice === "function"
            ? h("button", { type: "button", className: "cohub-button cohub-button-ghost cohub-office-back", onClick: props.closeOffice },
              "← " + (typeof props.closeLabel === "string" && props.closeLabel !== "" ? props.closeLabel : t("officeClose")))
            : null),
        h("div", { className: "cohub-office-toolbar" },
          isGlobal
            // 全局域：不显示会话下拉，只说明作用域（团队筛选仍在下一条）。
            ? h("div", { className: "cohub-office-root-picker cohub-office-root-global", "data-office-scope": "global" },
              h("span", null, t("officeSessionLabel")),
              h("strong", { className: "cohub-office-scope-chip" }, t("officeGlobalScope")))
            : props.viewMode === "session" ? h("div", { className: "cohub-office-root-picker cohub-office-root-session", "data-office-scope": "session" },
              h("span", null, t("officeSessionBoundLabel")),
              h("strong", { className: "cohub-office-scope-chip", "data-office-session-label": props.sessionLabel || "" }, props.sessionLabel || t("officeSessionEmpty")),
              props.sessionGroupLabel ? h("small", { className: "cohub-office-scope-group" }, t("officeSessionGroupLabel") + " · " + props.sessionGroupLabel) : null)
              : h("label", { className: "cohub-office-root-picker" }, h("span", null, t("officeSessionLabel")),
              h("select", {
                className: "cohub-select",
                value: rootId || "",
                onChange: function (event) { if (typeof props.selectRoot === "function") props.selectRoot(event.target.value); },
                "aria-label": t("officeSessionLabel")
              }, rootOptions)),
          h("label", { className: "cohub-office-team-picker" }, h("span", null, t("officeTeamLabel")),
            h("select", { className: "cohub-select", value: team ? team.id : "", onChange: function (event) { props.selectTeam(event.target.value); }, "aria-label": t("officeTeamLabel") }, teamOptions)),
          h("div", { className: "cohub-office-summary" }, h("strong", null, live ? String(running) : "—"),
            h("span", null, live ? t("officeRunCount", { count: running }) : officeStatusMessage(state.status, t)),
            live && starting ? h("small", null, t("officeStartingCount", { count: starting })) : null),
          h("button", { type: "button", className: "cohub-button cohub-button-ghost", disabled: !props.canRefresh || state.refreshing, onClick: props.refresh }, state.refreshing ? t("officeRefreshBusy") : t("officeRefresh")))),
        h("div", { className: statusClass, role: "status", "aria-live": "polite" },
          h("i", { className: "cohub-office-status-dot", "aria-hidden": "true" }), h("span", null, rootPickable ? t("officeSessionPick", { count: rootChoices.length }) : officeStatusMessage(state.status, t)),
          snapshot ? h("span", { className: "cohub-office-updated" }, t("officeUpdated") + " · " + officeTime(snapshot.updatedAt)) : null),
        notice ? h("p", { className: "cohub-office-notice" }, notice,
          officeDiagCode ? h("code", { className: "cohub-office-notice-code" }, " · " + officeDiagCode) : null,
          officeNoticeRetry ? h("span", { className: "cohub-office-notice-retry" }, " ", officeNoticeRetry) : null) : null,
        unassigned ? h("p", { className: "cohub-office-unassigned" }, unassigned + " " + t("officeUnassigned")) : null,
        orphanRuns.length ? h("p", { className: "cohub-office-unassigned" },
          t("officeOutsideRoster", { count: orphanRuns.length }) + " · " + orphanRuns.map(function (run) { return run.role; })
            .filter(function (role, index, list) { return list.indexOf(role) === index; }).join("、")) : null,
        h("div", { className: "cohub-office-layout" },
          h("section", { className: "cohub-office-floor", "aria-label": t("officeTitle") },
            h("div", { className: "cohub-office-floor-label" }, h("span", null, team ? team.name : t("officeNoTeam")), h("span", null, members.length + " " + t("officeMembers"))),
            h('p',{className:'cohub-office-native-hint'},'CLAUDE OFFICE · 点击人物查看任务 · Ctrl / ⌘ + 滚轮缩放'),
            h('div',{className:'cohub-office-native-scroll',tabIndex:0,'aria-label':'原生办公室全景，可内部滚动'},
              h(typeof OfficeUpstream === 'object' ? OfficeUpstream.OfficeRoot : 'cohub-office-bundle-missing',{
                // 场景 key 稳定：全局域恒 'global'（不随 poll 变），session 域按绑定 root。
                // 每轮 poll 换 key 会让 OfficeRoot 重挂 → 人物瞬移 / 工位重分配。
                key:(isGlobal ? 'global' : (rootId || 'ambient'))+':'+(team ? team.id:''),assetUrl:nativeAssetUrl,roles:nativeRoles,runs:nativeSignal.runs,mode:nativeSignal.mode,selectedRole:selectedRole,onSelectRole:chooseNativeRole,motion:visible}))),
          selected ? h("aside", { ref:detailPanelRef, className: "cohub-office-detail-panel", tabIndex: -1, "aria-label": t("officeSeat"), onKeyDown:function(event){if(event.key==='Escape'){event.preventDefault();closeNativeDetail();}} },
            h("div", { className: "cohub-office-detail-panel-top" }, h("span", null, t("officeSeat")), h("button",{type:'button',className:'cohub-office-detail-close','aria-label':'关闭角色详情',onClick:closeNativeDetail},'关闭 ×')), detail) : null));
    }
function OfficePanelIcon(props) {
      var size = props && typeof props.size === "number" ? props.size : 18;
      return React.createElement("svg", {
        width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
        strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round",
        "aria-hidden": "true", focusable: "false"
      },
      React.createElement("path", { d: "M3 9.8 12 4.2l9 5.6" }),
      React.createElement("path", { d: "M5.2 10.4V20h13.6v-9.6" }),
      React.createElement("path", { d: "M9.6 20v-5.2h4.8V20" }));
    }
function OfficePanel(props) {
      var t = typeof props.t === "function" ? props.t : fallbackTranslate;
      var useOffice = typeof props.useCohubOffice === "function" ? props.useCohubOffice : useStaticState;
      var useSkills = typeof props.useCohubSkills === "function" ? props.useCohubSkills : useStaticState;
      var officeState = useOffice(selectAllSnapshot) || {};
      var skills = useSkills(selectAllSnapshot) || EMPTY_STATE;
      var enter = props.enterOfficePanel;
      var leave = props.leaveOfficePanel;
      React.useEffect(function () {
        if (typeof enter === "function") enter();
        return function () {
          if (typeof leave === "function") leave();
        };
      }, []);
      return React.createElement("div", { className: "cohub-section cohub-section-office cohub-office-panel" },
        React.createElement(OfficeView, {
          t: t,
          state: officeState,
          skills: skills,
          closeLabel: t("officePanelClose"),
          closeOffice: props.exitOfficePanel,
          refresh: props.refreshOffice,
          canRefresh: props.canRefreshOffice === true,
          selectTeam: props.selectOfficeTeam,
          selectRole: props.selectOfficeRole,
          selectRoot: props.selectOfficeRoot
        }));
    }
function shortSessionId(value) {
      var text = normalizeRootSessionId(value);
      if (text === null) return "";
      return text.length > 8 ? text.slice(0, 8) : text;
    }
function resolveOfficeSessionContext(sessionId, signal) {
      var requested = normalizeRootSessionId(sessionId);
      if (requested === null) {
        var missing = new Error("没有可绑定的会话。");
        missing.code = "office/session-required";
        return Promise.reject(missing);
      }
      var url;
      try {
        url = resolveOfficeUrl(officeUrl(OFFICE_ROUTE_BASE + "/session-context", { sessionId: requested }));
      } catch (foreign) {
        return Promise.reject(foreign);
      }
      return fetch(url, {
        method: "GET", credentials: "same-origin",
        headers: { accept: "application/json" }, signal: signal
      }).then(function (response) {
        if (!response || response.ok !== true) {
          var httpStatus = response && typeof response.status === "number" ? response.status : 0;
          var failure = new Error("会话绑定失败（HTTP " + httpStatus + "）。");
          failure.code = httpStatus === 401
            ? "office/unauthorized"
            : httpStatus === 403 ? "office/root-not-authorized" : "office/session-context-failed";
          failure.status = httpStatus;
          if (!response || typeof response.json !== "function") return Promise.reject(failure);
          return response.json().then(function (body) {
            var carried = body && body.error ? body.error : null;
            if (carried && typeof carried.code === "string" && carried.code !== "") failure.code = carried.code;
            if (carried && typeof carried.message === "string" && carried.message !== "") failure.message = carried.message;
            throw failure;
          }, function () { throw failure; });
        }
        return response.json();
      }).then(function (body) {
        var value = officeEnvelope(body);
        var boundSession = value && typeof value.sessionId === "string" ? normalizeRootSessionId(value.sessionId) : null;
        var root = value && typeof value.rootSessionId === "string" ? normalizeRootSessionId(value.rootSessionId) : null;
        if (boundSession !== requested || root === null) {
          var mismatch = new Error("会话绑定的响应与请求不一致。");
          mismatch.code = "office/scope-mismatch";
          throw mismatch;
        }
        return {
          sessionId: requested,
          rootSessionId: root,
          title: value && typeof value.title === "string" ? value.title : ""
        };
      });
    }
function createOfficeScope(ctx, mode, fixedRoot, integrations, requestedSessionId) {
      var isGlobal = mode === "global";
      // 兼容：集成方注入的 reader 只作用于 global（旧测试的 fake snapshot mode 照旧可用）。
      var bridge = createOfficeBridge(ctx, isGlobal && integrations && typeof integrations === "object" ? integrations : {});
      var fixedSessionId = isGlobal ? null : normalizeRootSessionId(fixedRoot);
      var controller = createOfficeController({
        scopeMode: isGlobal ? "global" : "session",
        loadSnapshot: bridge.loadSnapshot,
        // session 域：受信任 root 由 slot 注入的 sessionId 决定（函数读数 → 切会话即换绑定）。
        // global 域：没有 root，也绝不拿宿主「当前会话」猜。
        getRootSessionId: isGlobal ? null : function () { return fixedSessionId; },
        // session tab 不需要 roots 列表：少一次请求，也不让别处的 401/403 列表状态挡住本会话快照。
        getReaderState: null,
        refreshReader: null
      });
      var stopController = controller.start();
      var disposed = false;
      return {
        scopeMode: isGlobal ? "global" : "session",
        // sessionId 记录**请求方注入**的会话（标签/动作键），rootSessionId 才是授权根。
        sessionId: isGlobal ? null : (normalizeRootSessionId(requestedSessionId) || fixedSessionId),
        rootSessionId: fixedSessionId,
        bridge: bridge,
        controller: controller,
        /** 幂等销毁：派发器先停（撤销在途快照），再销毁 bridge（撤销 roots 请求）。 */
        dispose: function () {
          if (disposed) return;
          disposed = true;
          try { stopController(); } catch (error) { /* 已销毁 */ }
          try { if (typeof bridge.dispose === "function") bridge.dispose(); } catch (error) { /* 已销毁 */ }
        }
      };
    }
function useOfficeStoreSnapshot(store) {
      var usable = !!store && typeof store.getSnapshot === "function";
      var initial = usable ? store.getSnapshot() : null;
      if (!React.useState) return initial;
      var pair = React.useState(initial);
      var value = pair[0];
      var setValue = pair[1];
      React.useEffect(function () {
        if (!usable || typeof store.subscribe !== "function") return undefined;
        var sync = function () { setValue(store.getSnapshot()); };
        sync();
        var stop = store.subscribe(sync);
        return function () { if (typeof stop === "function") stop(); };
      }, [store]);
      return value;
    }
function OfficeTabBody(props) {
      var h = React.createElement;
      var t = typeof props.t === "function" ? props.t : fallbackTranslate;
      var sessionId = normalizeRootSessionId(props.officeSessionId);
      var pair = React.useState ? React.useState(null) : [null, function () {}];
      var officeStore = pair[0];
      var setOfficeStore = pair[1];
      // 绑定结果（授权根 + 展示标签）：未成功解析前**不创建** scope（fail-closed，不回落 global）。
      var bindPair = React.useState ? React.useState(null) : [null, function () {}];
      var binding = bindPair[0];
      var setBinding = bindPair[1];
      var useSkills = typeof props.useCohubSkills === "function" ? props.useCohubSkills : useStaticState;
      var skills = useSkills(selectAllSnapshot) || EMPTY_STATE;
      var actions = props.officeScopeActions && typeof props.officeScopeActions === "object" ? props.officeScopeActions : {};
      // 第一步：固定 sessionId → 已授权根（一次；sessionId 变才重解析，迟到响应必须 abort）。
      if (React.useEffect) React.useEffect(function () {
        setBinding(null);
        setOfficeStore(null);
        if (sessionId === null) return undefined;
        var active = true;
        if (typeof AbortController !== "function") {
          resolveOfficeSessionContext(sessionId, undefined).then(function (value) {
            if (active) setBinding(value);
          }, function (error) {
            if (active) setBinding({ error: error });
          });
          return function () { active = false; setBinding(null); };
        }
        var controller = new AbortController();
        resolveOfficeSessionContext(sessionId, controller.signal).then(function (value) {
          if (!active) return;
          setBinding(value);
        }, function (error) {
          if (!active) return;
          if (error && (error.name === "AbortError" || error.code === 20)) return;
          setBinding({ error: error });
        });
        return function () {
          // 会话切换 / 卸载：撤销在途绑定，绝不让迟到结果落到新会话。
          active = false;
          try { controller.abort(); } catch (error) { /* 已结算 */ }
          setBinding(null);
        };
      }, [sessionId]);
      var boundRoot = binding && typeof binding.rootSessionId === "string" ? binding.rootSessionId : null;
      // 第二步：只按**已授权根**创建 scope（旧 snapshot 端点语义不变，绝不把真实根换成子会话）。
      if (React.useEffect) React.useEffect(function () {
        var scope = boundRoot !== null && sessionId !== null && typeof props.acquireOfficeScope === "function"
          ? props.acquireOfficeScope(sessionId, boundRoot) : null;
        setOfficeStore(scope ? scope.store : null);
        return function () {
          setOfficeStore(null);
          if (boundRoot !== null && sessionId !== null && typeof props.releaseOfficeScope === "function") props.releaseOfficeScope(sessionId, boundRoot);
        };
      }, [sessionId, boundRoot]);
      var officeState = useOfficeStoreSnapshot(officeStore) || {};
      var sessionLabel = binding && typeof binding.title === "string" && binding.title !== ""
        ? binding.title
        : shortSessionId(boundRoot !== null ? boundRoot : sessionId);
      // 子会话（注入 id ≠ 授权根）才附「所属会话组」，不把 scope 暗示得比实际更大。
      var sessionGroupLabel = boundRoot !== null && sessionId !== null && boundRoot !== sessionId
        ? shortSessionId(sessionId) : "";
      var bindNotice = null;
      if (sessionId === null) bindNotice = t("officeNoSessionBound");
      else if (binding === null) bindNotice = t("officeSessionBinding");
      else if (binding.error) bindNotice = t("officeSessionContextFailed", {
        reason: binding.error && typeof binding.error.message === "string" && binding.error.message !== ""
          ? binding.error.message.slice(0, 160) : "未授权的会话"
      });
      else if (officeStore === null) bindNotice = t("officeNoSessionBound");
      return h("div", { className: "cohub-section cohub-section-office cohub-office-tab",
        "data-office-scope": "session", "data-office-session": sessionId || "",
        "data-office-root": boundRoot || "" },
      bindNotice !== null
        ? h("p", { className: "cohub-office-notice" }, bindNotice)
        : h(OfficeView, {
          t: t,
          state: officeState,
          skills: skills,
          viewMode: "session",
          sessionId: sessionId,
          sessionLabel: sessionLabel,
          sessionGroupLabel: sessionGroupLabel,
          refresh: function () { if (typeof actions.refresh === "function") actions.refresh(sessionId); },
          canRefresh: typeof actions.refresh === "function",
          selectTeam: function (id) { if (typeof actions.selectTeam === "function") actions.selectTeam(sessionId, id); },
          selectRole: function (id) { if (typeof actions.selectRole === "function") actions.selectRole(sessionId, id); },
          selectRoot: null,
          closeOffice: null
        }));
    }

    // ── 办公室 HTTP bridge ────────────────────────────────────────────────────────
var OFFICE_ROUTE_BASE = "/api/cohub/office";
var OFFICE_ROOTS_TIMEOUT_MS = 5000;
function officeUrl(path, params) {
      var query = "";
      if (params && typeof params === "object") {
        for (var key in params) {
          if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
          var value = params[key];
          if (typeof value !== "string" || value === "") continue;
          query += (query === "" ? "?" : "&") + encodeURIComponent(key) + "=" + encodeURIComponent(value);
        }
      }
      return path + query;
    }
var OFFICE_ALLOWED_PAGE_PROTOCOLS = { "dsh-app:": 1, "http:": 1, "https:": 1 };
function officeOriginKey(value) {
      if (value === null || typeof value !== "object") return "";
      var protocol = typeof value.protocol === "string" ? value.protocol.toLowerCase() : "";
      if (OFFICE_ALLOWED_PAGE_PROTOCOLS[protocol] !== 1) return "";
      return protocol + "//" + (typeof value.host === "string" ? value.host.toLowerCase() : "");
    }
function officeDocumentBase() {
      var candidates = [];
      try {
        if (typeof document !== "undefined" && document
          && typeof document.baseURI === "string" && document.baseURI !== "") candidates.push(document.baseURI);
      } catch (error) { /* 无 document */ }
      try {
        if (typeof location !== "undefined" && location
          && typeof location.href === "string" && location.href !== "") candidates.push(location.href);
      } catch (error) { /* 无 location */ }
      for (var index = 0; index < candidates.length; index += 1) {
        try {
          if (officeOriginKey(new URL(candidates[index])) !== "") return candidates[index];
        } catch (error) { /* 非法基址，试下一个 */ }
      }
      return null;
    }
function officeForeignOrigin(path) {
      var failure = new Error("办公室端点解析到非宿主同源地址，已拒绝请求（office/url-foreign-origin）。");
      failure.code = "office/url-foreign-origin";
      failure.status = 0;
      failure.stage = "resolve";
      try {
        officeClientLog("office-url-foreign-origin", { path: "lifecycle", stage: "request", status: null, errorCode: "office/url-foreign-origin" });
      } catch (error) { /* 诊断不可用不影响拒绝 */ }
      return failure;
    }
function resolveOfficeUrl(path) {
      var raw = typeof path === "string" ? path : "";
      if (raw === "") return raw;
      var base = officeDocumentBase();
      var baseKey = "";
      if (base !== null) {
        try { baseKey = officeOriginKey(new URL(base)); } catch (error) { baseKey = ""; }
      }
      var absolutePattern = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
      if (absolutePattern.test(raw)) {
        var absolute = null;
        try { absolute = new URL(raw); } catch (error) { absolute = null; }
        if (absolute === null) return raw;
        var absoluteKey = officeOriginKey(absolute);
        // 无页面基址（测试 / SSR）时只放行允许协议，无法判定同源就交给调用方。
        if (baseKey === "") {
          if (absoluteKey === "") throw officeForeignOrigin(raw);
          return absolute.toString();
        }
        if (absoluteKey !== baseKey) throw officeForeignOrigin(raw);
        return absolute.toString();
      }
      if (base === null) return raw;
      var resolved = null;
      try { resolved = new URL(raw, base); } catch (error) { return raw; }
      if (baseKey !== "" && officeOriginKey(resolved) !== baseKey) throw officeForeignOrigin(raw);
      return resolved.toString();
    }
function officeHttpFailure(httpStatus, subject) {
      var what = typeof subject === "string" && subject !== "" ? subject : "办公室数据";
      if (httpStatus === 401) {
        return { status: "unauthorized", code: "office/unauthorized", message: "需要登录宿主后才能读取" + what + "（HTTP 401）。" };
      }
      if (httpStatus === 403) {
        return { status: "forbidden", code: "office/forbidden", message: "当前账号无权读取" + what + "（HTTP 403）。" };
      }
      if (httpStatus === 404) {
        return { status: "missing", code: "office/endpoint-missing", message: "宿主未提供" + what + "端点（HTTP 404）。" };
      }
      return {
        status: "error",
        code: "office/http-" + (typeof httpStatus === "number" && httpStatus > 0 ? httpStatus : "unknown"),
        message: what + "读取失败（HTTP " + (typeof httpStatus === "number" && httpStatus > 0 ? httpStatus : "未知") + "）。"
      };
    }
function officeEnvelope(body) {
      if (!body || typeof body !== "object") throw new Error("活动状态响应不是 JSON 对象。");
      if (body.ok !== true) {
        var error = body.error && typeof body.error === "object" ? body.error : {};
        var message = typeof error.message === "string" && error.message !== "" ? error.message : "读取活动状态失败。";
        var failure = new Error(message);
        failure.code = typeof error.code === "string" ? error.code : "office/unavailable";
        throw failure;
      }
      return body.value;
    }
function createOfficeBridge(ctx, integrations) {
      var provided = integrations && typeof integrations === "object" ? integrations : {};
      var injectedRoot = typeof provided.getRootSessionId === "function" ? provided.getRootSessionId : null;
      var disposed = false;
      // 注入 reader：默认端点一个请求都不发（source=injected），roots 状态交给注入方。
      if (typeof provided.loadSnapshot === "function") {
        return {
          source: "injected",
          loadSnapshot: provided.loadSnapshot,
          getRootSessionId: injectedRoot,
          getRootsState: function () {
            return { status: "injected", error: "", code: "", roots: [] };
          },
          roots: function () { return []; },
          selectRoot: function () { return false; },
          refreshRoots: function () { return Promise.resolve(null); },
          warmup: function () { return Promise.resolve(); },
          dispose: function () { disposed = true; }
        };
      }
      if (typeof fetch !== "function") {
        return {
          source: "unavailable",
          loadSnapshot: null,
          getRootSessionId: injectedRoot,
          getRootsState: function () {
            return { status: "unavailable", error: "当前环境没有 fetch，无法读取会话列表。", code: "office/unavailable", roots: [] };
          },
          roots: function () { return []; },
          selectRoot: function () { return false; },
          refreshRoots: function () { return Promise.resolve(null); },
          warmup: function () { return Promise.resolve(); },
          dispose: function () { disposed = true; }
        };
      }
      var base = typeof provided.base === "string" && provided.base !== "" ? provided.base : OFFICE_ROUTE_BASE;
      var rootsPath = base + "/roots";
      var snapshotPath = base + "/snapshot";
      // 正式全局快照端点（另一个后台代理实现）：GET /api/cohub/office/global-snapshot。
      // 客户端只认这个 exact 路径 + 同源凭据；新端点 404 时 controller 走有界重发现，不永久空。
      var globalSnapshotPath = base + "/global-snapshot";
      // 不可变发布对象：内容不变就复用同一引用，UI 不会因为状态没变而白重渲染。
      var rootsState = Object.freeze({ status: "loading", error: "", code: "", roots: [] });
      // 受信任 root：只由 roots 端点/用户显式选择写入。
      var selectedRoot = null;
      // { promise, abort }；null = 无在途 roots 请求。**失败的 promise 不留在里面**。
      var rootsInFlight = null;
      var rootsSeq = 0;

      function publish(status, error, code, roots) {
        var nextRoots = Array.isArray(roots) ? roots : rootsState.roots;
        rootsState = Object.freeze({ status: status, error: error || "", code: code || "", roots: nextRoots });
        return rootsState;
      }

      /** 只收受信任字段：会话 id 必填，标题/时间戳/current/工作区标签只做展示与默认选择提示。 */
      function normalizeRootEntry(entry) {
        if (!entry || typeof entry !== "object") return null;
        var sessionId = typeof entry.sessionId === "string" ? entry.sessionId.trim() : "";
        if (sessionId === "") return null;
        var out = { sessionId: sessionId };
        if (typeof entry.title === "string" && entry.title.trim() !== "") out.title = entry.title.trim();
        if (typeof entry.updatedAt === "number" && isFinite(entry.updatedAt)) out.updatedAt = entry.updatedAt;
        if (entry.current === true) out.current = true;
        // 服务端附带的 workspaceRegistry 可信标签（不含路径）：只用于区分同名会话。
        var workspace = entry.workspace && typeof entry.workspace === "object" ? entry.workspace : null;
        if (workspace && typeof workspace.id === "string" && workspace.id.trim() !== "") {
          var label = { id: workspace.id.trim() };
          if (typeof workspace.title === "string" && workspace.title.trim() !== "") label.title = workspace.title.trim();
          out.workspace = label;
        }
        return out;
      }

      /**
       * 默认选择：保留当前**仍然有效**的选择（A→B 切换后回到 A 也不丢），
       * 其次唯一候选项，再次宿主 `current`；多会话且都没有 current → null（用户挑）。
       */
      function chooseRoot(list) {
        var index;
        var ids = [];
        for (index = 0; index < list.length; index += 1) ids.push(list[index].sessionId);
        if (selectedRoot !== null && ids.indexOf(selectedRoot) >= 0) return selectedRoot;
        if (list.length === 1) return list[0].sessionId;
        for (index = 0; index < list.length; index += 1) {
          if (list[index].current === true) return list[index].sessionId;
        }
        return null;
      }

      /**
       * 非 2xx 快照响应 → 精确失败（阶段 / 业务码 / HTTP 状态一起贯穿）。
       * 403 有两种来源，必须分开：
       * - 宿主传输层 owner 门禁（纯文本/HTML 403）→ office/forbidden（归属/认证问题）；
       * - 办公室路由的受控 envelope（ok:false 且 error.code 为 office/*）→ 采信服务端业务码。
       * 旧实现把所有 403 一律改写成 office/root-not-authorized，会把 owner 门禁误诊成「这个会话没权限」。
       */
      function officeSnapshotFailure(response, httpStatus, correlationId, logPath) {
        var pathLabel = typeof logPath === "string" && logPath !== "" ? logPath : "snapshot";
        function reject(message, code, stage) {
          officeClientLog("snapshot-error", { path: pathLabel, stage: stage, status: httpStatus || null, errorCode: code, correlationId: correlationId });
          var failure = new Error(message);
          failure.code = code;
          failure.status = httpStatus;
          failure.stage = stage;
          throw failure;
        }
        var fallback = officeHttpFailure(httpStatus, "办公室活动");
        if (httpStatus !== 403) return reject(fallback.message, fallback.code, "http");
        return Promise.resolve().then(function () {
          return response && typeof response.json === "function" ? response.json() : null;
        }).then(function (body) {
          var error = body && typeof body === "object" && body.error && typeof body.error === "object" ? body.error : null;
          var code = error && typeof error.code === "string" ? error.code : "";
          if (code.indexOf("office/") === 0) {
            return reject(
              error && typeof error.message === "string" && error.message !== "" ? error.message : fallback.message,
              code,
              "http"
            );
          }
          return reject(fallback.message, "office/forbidden", "http");
        }, function () {
          return reject(fallback.message, "office/forbidden", "http");
        });
      }

      /**
       * HTTP 503（受控 envelope）→ `unavailable` + 服务端业务码。
       *
       * 503 是**服务端暂不可用**（会话枚举故障 / 授权服务未就绪），不是"没有会话"：
       * - 绝不能发 ready 空数组（UI 会显示"当前没有可观测会话"，把故障说成事实）；
       * - 也不能压成 generic `error`：readerGate 不会重试，只能手动刷新，永久停住；
       * - 保留 envelope 里的 office/* 业务码，label 显示简短码、日志记对 stage/status。
       * 保留上一次已发布的 roots（不拿空数组覆盖），重发现成功后再整体替换。
       */
      function officeRootsUnavailable(response, correlationId) {
        function publishUnavailable(code, message) {
          officeClientLog("roots-error", { path: "roots", stage: "http", status: 503, errorCode: code, correlationId: correlationId });
          publish("unavailable", message, code, rootsState.roots);
          return null;
        }
        return Promise.resolve().then(function () {
          return response && typeof response.json === "function" ? response.json() : null;
        }).then(function (body) {
          var error = body && typeof body === "object" && body.error && typeof body.error === "object" ? body.error : null;
          var code = error && typeof error.code === "string" && error.code.indexOf("office/") === 0 ? error.code : "office/http-503";
          var message = error && typeof error.message === "string" && error.message !== ""
            ? error.message
            : "会话列表暂不可用（HTTP 503），可稍后重试。";
          return publishUnavailable(code, message);
        }, function () {
          return publishUnavailable("office/http-503", "会话列表暂不可用（HTTP 503），可稍后重试。");
        });
      }

      /** 重新读取根会话列表：单飞 + 5s 期限 + dispose 撤销；失败只发布状态，不缓存 rejection。 */
      function refreshRoots() {
        if (disposed) return Promise.resolve(null);
        if (rootsInFlight !== null) return rootsInFlight.promise;
        // 用户重试/连接恢复的机会点：先补发有限的诊断队列。
        // retry:true → 复位「端点缺失」退避并重新发现（宿主服务晚 ready 后能自动恢复上报）。
        officeClientLogFlush({ retry: true });
        rootsSeq += 1;
        var seq = rootsSeq;
        var controller = typeof AbortController === "function" ? new AbortController() : null;
        var correlationId = officeLogCorrelationId();
        publish("loading", "", "", rootsState.roots);
        officeClientLog("roots-request", { path: "roots", stage: "request", status: null, correlationId: correlationId });
        var timeoutTimer = setTimeout(function () {
          if (controller === null) return;
          try { controller.abort(); } catch (error) { /* 已结算 */ }
        }, OFFICE_ROOTS_TIMEOUT_MS);
        var promise = Promise.resolve().then(function () {
          return fetch(resolveOfficeUrl(officeUrl(rootsPath)), {
            method: "GET",
            credentials: "same-origin",
            headers: { accept: "application/json", "x-cohub-office-id": correlationId },
            signal: controller ? controller.signal : undefined
          });
        }).then(function (response) {
          if (disposed || seq !== rootsSeq) return null;
          if (!response || response.ok !== true) {
            var httpStatus = response && typeof response.status === "number" ? response.status : 0;
            // 503 单独成支：解析受控 envelope、保留业务码、映射 unavailable（有界重发现可自愈）。
            if (httpStatus === 503) return officeRootsUnavailable(response, correlationId);
            var failure = officeHttpFailure(httpStatus, "会话列表");
            officeClientLog("roots-error", { path: "roots", stage: "http", status: httpStatus || null, errorCode: failure.code, correlationId: correlationId });
            publish(failure.status, failure.message, failure.code, rootsState.roots);
            return null;
          }
          officeClientLog("roots-http", { path: "roots", stage: "http", status: response.status, correlationId: correlationId });
          return response.json();
        }).then(function (body) {
          if (disposed || seq !== rootsSeq || body === null || body === undefined) return null;
          var value;
          try {
            value = officeEnvelope(body);
          } catch (error) {
            var code = error && typeof error.code === "string" ? error.code : "office/roots-failed";
            officeClientLog("roots-error", { path: "roots", stage: "decode", status: 200, errorCode: code, correlationId: correlationId });
            publish("error", error && typeof error.message === "string" ? error.message : "会话列表读取失败。", code, rootsState.roots);
            return null;
          }
          var raw = value && Array.isArray(value.roots) ? value.roots : [];
          // 授权服务不可用（服务端 auth.status = "unavailable"）≠ 没有会话：
          // 必须发布准确状态并给出原因/可重试，绝不能默默 ready 空列表让用户以为没任务。
          var auth = value && value.auth && typeof value.auth === "object" ? value.auth : null;
          if (auth && auth.status === "unavailable") {
            var authReason = typeof auth.reason === "string" && auth.reason.trim() !== "" ? auth.reason.trim() : "";
            publish(
              "auth-unavailable",
              (authReason !== "" ? authReason : "宿主未提供办公室授权所需的会话服务") + "（可稍后重试）",
              "office/auth-unavailable",
              Object.freeze([])
            );
            return null;
          }
          var list = [];
          for (var i = 0; i < raw.length; i += 1) {
            var item = normalizeRootEntry(raw[i]);
            if (item !== null) list.push(item);
          }
          selectedRoot = chooseRoot(list);
          publish("ready", "", "", Object.freeze(list));
          return selectedRoot;
        }).catch(function (error) {
          if (disposed || seq !== rootsSeq) return null;
          var aborted = !!(error && (error.name === "AbortError" || error.code === 20));
          var message = aborted
            ? "会话列表读取超时。"
            : (error && typeof error.message === "string" && error.message !== "" ? error.message : "会话列表读取失败。");
          // 同源门禁拒绝（office/url-foreign-origin）等稳定码原样透出，不压成笼统失败。
          var failureCode = aborted
            ? "office/roots-timeout"
            : (error && typeof error.code === "string" && error.code.indexOf("office/") === 0 ? error.code : "office/roots-failed");
          officeClientLog("roots-error", { path: "roots", stage: "request", status: null, errorCode: failureCode, correlationId: correlationId });
          publish("error", message.slice(0, 240), failureCode, rootsState.roots);
          return null;
        });
        function release() {
          clearTimeout(timeoutTimer);
          if (rootsInFlight !== null && rootsInFlight.promise === promise) rootsInFlight = null;
        }
        rootsInFlight = {
          promise: promise,
          abort: function () {
            if (controller === null) return;
            try { controller.abort(); } catch (error) { /* 已结算 */ }
          }
        };
        promise.then(release, release);
        return promise;
      }

      /** 用户显式选择会话：不在已发布授权列表里的一律拒绝（不写不问、不猜）。 */
      function selectRoot(sessionId) {
        if (disposed) return false;
        var value = typeof sessionId === "string" ? sessionId.trim() : "";
        if (value === "" || value === selectedRoot) return false;
        var list = rootsState.roots;
        for (var i = 0; i < list.length; i += 1) {
          if (list[i].sessionId !== value) continue;
          selectedRoot = value;
          return true;
        }
        return false;
      }

      function rootForRequest() {
        if (injectedRoot) {
          try { return normalizeRootSessionId(injectedRoot()); } catch (error) { return null; }
        }
        return selectedRoot;
      }

      /**
       * 全局快照（正式端点）：GET `${base}/global-snapshot`，**同源 + same-origin 凭据 + 关联 id**。
       * 不带 rootSessionId、不带额外 query、不拼任意 URL（日志只记枚举 path，不泄 token/URL）。
       * envelope 与旧端点同构：`{ ok:true, value: { version, updatedAt, scope:{mode:"global",rootSessionId:null}, roots, runs } }`。
       */
      function loadGlobalSnapshot(signal) {
        if (disposed) {
          var closedGlobal = new Error("办公室读取通道已销毁。");
          closedGlobal.code = "office/disposed";
          return Promise.reject(closedGlobal);
        }
        var correlationId = officeLogCorrelationId();
        officeClientLog("snapshot-request", { path: "global-snapshot", stage: "request", status: null, correlationId: correlationId });
        var globalUrl;
        try {
          globalUrl = resolveOfficeUrl(officeUrl(globalSnapshotPath));
        } catch (foreign) {
          officeClientLog("snapshot-error", { path: "global-snapshot", stage: "request", status: null, errorCode: foreign && foreign.code ? foreign.code : "office/snapshot-failed", correlationId: correlationId });
          return Promise.reject(foreign);
        }
        return fetch(globalUrl, {
          method: "GET", credentials: "same-origin", headers: { accept: "application/json", "x-cohub-office-id": correlationId }, signal: signal
        }).then(function (response) {
          if (!response || response.ok !== true) {
            var httpStatus = response && typeof response.status === "number" ? response.status : 0;
            return officeSnapshotFailure(response, httpStatus, correlationId, "global-snapshot");
          }
          officeClientLog("snapshot-http", { path: "global-snapshot", stage: "http", status: response.status, correlationId: correlationId });
          return Promise.resolve().then(function () {
            var contentType = "";
            try {
              contentType = String(response.headers && typeof response.headers.get === "function"
                ? response.headers.get("content-type") || "" : "");
            } catch (error) {
              contentType = "";
            }
            return response.json().then(function (body) {
              officeClientLog("snapshot-content", { path: "global-snapshot", stage: "content-type", status: response.status, correlationId: correlationId });
              return body;
            }, function () {
              var failure = new Error("全局办公室活动响应不是合法 JSON（content-type: " + (contentType.slice(0, 48) || "未知") + "）。");
              failure.code = "office/snapshot-decode";
              failure.stage = "content-type";
              failure.status = response.status;
              officeClientLog("snapshot-error", { path: "global-snapshot", stage: "content-type", status: response.status, errorCode: failure.code, correlationId: correlationId });
              throw failure;
            });
          });
        }).then(function (body) {
          try {
            return officeEnvelope(body);
          } catch (error) {
            officeClientLog("snapshot-error", { path: "global-snapshot", stage: "decode", status: 200, errorCode: error && error.code ? error.code : "office/unavailable", correlationId: correlationId });
            throw error;
          }
        });
      }

      return {
        source: "http",
        base: base,
        rootsPath: rootsPath,
        snapshotPath: snapshotPath,
        globalSnapshotPath: globalSnapshotPath,
        loadGlobalSnapshot: loadGlobalSnapshot,
        dispose: function () {
          if (disposed) return;
          disposed = true;
          rootsSeq += 1;
          var active = rootsInFlight;
          rootsInFlight = null;
          if (active && typeof active.abort === "function") {
            try { active.abort(); } catch (error) { /* 已结算 */ }
          }
        },
        loadSnapshot: function (root, signal, mode) {
          // 统一 reader：global 作用域走正式 global-snapshot（不看 root，不发 rootSessionId）。
          if (mode === "global") return loadGlobalSnapshot(signal);
          if (disposed) {
            var closed = new Error("办公室读取通道已销毁。");
            closed.code = "office/disposed";
            return Promise.reject(closed);
          }
          if (typeof root !== "string" || root === "") return Promise.reject(new Error("缺少受信任的根会话。"));
          var correlationId = officeLogCorrelationId();
          officeClientLog("snapshot-request", { path: "snapshot", stage: "request", status: null, correlationId: correlationId });
          var snapshotUrl;
          try {
            snapshotUrl = resolveOfficeUrl(officeUrl(snapshotPath, { rootSessionId: root }));
          } catch (foreign) {
            // 同源门禁拒绝：不发请求，记录 request 阶段与该稳定码（可点重试）。
            officeClientLog("snapshot-error", { path: "snapshot", stage: "request", status: null, errorCode: foreign && foreign.code ? foreign.code : "office/snapshot-failed", correlationId: correlationId });
            return Promise.reject(foreign);
          }
          return fetch(snapshotUrl, {
            method: "GET", credentials: "same-origin", headers: { accept: "application/json", "x-cohub-office-id": correlationId }, signal: signal
          }).then(function (response) {
            if (!response || response.ok !== true) {
              var httpStatus = response && typeof response.status === "number" ? response.status : 0;
              return officeSnapshotFailure(response, httpStatus, correlationId);
            }
            officeClientLog("snapshot-http", { path: "snapshot", stage: "http", status: response.status, correlationId: correlationId });
            // content-type / JSON 解析单独捕获：response.json() 抛错不能绕过日志，
            // 否则「返回的不是 JSON」与「业务错误」在 JSONL 里无法区分。
            return Promise.resolve().then(function () {
              var contentType = "";
              try {
                contentType = String(response.headers && typeof response.headers.get === "function"
                  ? response.headers.get("content-type") || "" : "");
              } catch (error) {
                contentType = "";
              }
              return response.json().then(function (body) {
                officeClientLog("snapshot-content", { path: "snapshot", stage: "content-type", status: response.status, correlationId: correlationId });
                return body;
              }, function () {
                var failure = new Error("办公室活动响应不是合法 JSON（content-type: " + (contentType.slice(0, 48) || "未知") + "）。");
                failure.code = "office/snapshot-decode";
                failure.stage = "content-type";
                failure.status = response.status;
                officeClientLog("snapshot-error", { path: "snapshot", stage: "content-type", status: response.status, errorCode: failure.code, correlationId: correlationId });
                throw failure;
              });
            });
          }).then(function (body) {
            try {
              return officeEnvelope(body);
            } catch (error) {
              officeClientLog("snapshot-error", { path: "snapshot", stage: "decode", status: 200, errorCode: error && error.code ? error.code : "office/unavailable", correlationId: correlationId });
              throw error;
            }
          });
        },
        getRootSessionId: rootForRequest,
        getRootsState: function () { return rootsState; },
        roots: function () { return rootsState.roots; },
        selectRoot: selectRoot,
        refreshRoots: refreshRoots,
        warmup: function () { return refreshRoots(); }
      };
    }

    function installOfficeCss() {
      if (typeof document === "undefined") return;
      var tagId = "dsh-cohub-office/office.css";
      if (document.querySelector('style[data-plugin-css="' + tagId + '"]') !== null) return;
      var css = [
        ".cohub-office-launch{align-self:flex-start;display:inline-flex;align-items:center;gap:8px;}",
        ".cohub-section-office{max-width:1120px;width:100%;}",
      ".cohub-office-panel{height:100%;max-width:1120px;width:100%;margin:0 auto;padding:16px 20px 28px;box-sizing:border-box;overflow:auto;}",
        ".cohub-office-view{display:flex;flex-direction:column;gap:14px;min-width:0;color:var(--dsw-alias-label-primary);}",
        ".cohub-office-header{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;}",
        ".cohub-office-eyebrow{font-size:10px;letter-spacing:.18em;font-weight:700;color:var(--dsw-alias-brand-primary);}",
        ".cohub-office-title{margin:3px 0 2px;font-family:Georgia,'Noto Serif SC',serif;font-size:25px;line-height:1.2;letter-spacing:-.025em;}",
        ".cohub-office-description{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;}",
        ".cohub-office-back{flex:0 0 auto;}",
        ".cohub-office-toolbar{display:flex;align-items:end;gap:10px;flex-wrap:wrap;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-2);}",
        ".cohub-office-team-picker{display:flex;flex-direction:column;gap:4px;min-width:min(220px,100%);flex:1;}",
        ".cohub-office-team-picker>span{font-size:11px;color:var(--dsw-alias-label-tertiary);}",
        // 会话（根）选择器：与团队选择器同一形态，防止多会话时用户无从切换。
        ".cohub-office-root-picker{display:flex;flex-direction:column;gap:4px;min-width:min(240px,100%);flex:1.4;}",
        ".cohub-office-root-picker>span{font-size:11px;color:var(--dsw-alias-label-tertiary);}",
        ".cohub-office-root-picker select{min-width:0;max-width:100%;}",
        ".cohub-office-summary{display:flex;align-items:baseline;gap:7px;min-width:170px;flex:1;color:var(--dsw-alias-label-secondary);font-size:12px;}",
        ".cohub-office-summary strong{font-family:Georgia,serif;font-size:25px;line-height:1;color:var(--dsw-alias-brand-primary);}",
        ".cohub-office-summary small{color:var(--dsw-alias-label-tertiary);}",
        ".cohub-office-status{display:flex;align-items:center;gap:8px;min-height:20px;color:var(--dsw-alias-label-tertiary);font-size:11px;}",
        ".cohub-office-status-ok{color:var(--dsw-alias-state-success-primary);}",
        ".cohub-office-status-warn,.cohub-office-status-stale{color:var(--dsw-alias-state-warning-primary,#b7791f);}",
        ".cohub-office-status-dot{width:7px;height:7px;border-radius:50%;background:currentColor;}",
        ".cohub-office-updated{margin-left:auto;color:var(--dsw-alias-label-tertiary);text-align:right;}",
        ".cohub-office-notice,.cohub-office-unassigned{margin:0;padding:8px 11px;border-left:3px solid var(--dsw-alias-brand-primary);border-radius:0 8px 8px 0;background:var(--dsw-alias-bg-layer-2);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);}",
        ".cohub-office-notice-warn{border-left-color:var(--dsw-alias-state-warning-primary,#b7791f);}",
        ".cohub-office-unassigned{border-left-color:var(--dsw-alias-label-tertiary);}",
        ".cohub-office-layout{display:grid;grid-template-columns:minmax(0,1fr) minmax(250px,300px);gap:14px;align-items:stretch;}",
        ".cohub-office-floor{position:relative;overflow:hidden;min-width:0;padding:15px;border:1px solid var(--dsw-alias-border-l2);border-radius:18px;background-color:var(--dsw-alias-bg-layer-2);background-image:repeating-linear-gradient(0deg,transparent 0 43px,rgba(116,102,76,.075) 44px),repeating-linear-gradient(90deg,transparent 0 43px,rgba(116,102,76,.075) 44px);box-shadow:0 14px 34px rgba(28,35,31,.08);}",
        ".cohub-office-floor-label{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;font-size:12px;font-weight:650;}",
        ".cohub-office-floor-label span+span{font-size:10px;font-weight:500;color:var(--dsw-alias-label-tertiary);}",
        ".cohub-office-run-model{font-size:11px;line-height:17px;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary)}",
        ".cohub-office-detail-panel{min-width:0;padding:13px;border:1px solid var(--dsw-alias-border-l2);border-radius:16px;background:var(--dsw-alias-bg-layer-2);box-shadow:0 10px 26px rgba(28,35,31,.06);}",
        ".cohub-office-detail-panel-top{display:flex;justify-content:space-between;gap:8px;margin-bottom:11px;color:var(--dsw-alias-label-tertiary);font-size:10px;letter-spacing:.1em;text-transform:uppercase;}",
        ".cohub-office-detail-heading{display:flex;align-items:center;gap:10px;}",
        ".cohub-office-detail-avatar{display:grid;place-items:center;width:38px;height:38px;border-radius:13px;background:linear-gradient(145deg,#96b7a4,#5e8378);}",
        ".cohub-office-detail-avatar i{width:15px;height:15px;border:2px solid #f4d9b9;border-radius:50%;background:#ba8066;}",
        ".cohub-office-detail h3{margin:0;font-size:16px;line-height:21px;}",
        ".cohub-office-detail-heading code,.cohub-office-run-head code,.cohub-office-run-id{color:var(--dsw-alias-label-tertiary);font-size:10px;word-break:break-all;}",
        ".cohub-office-detail-meta{display:flex;gap:6px;margin:10px 0;}",
        ".cohub-office-duty{padding:10px 0;border-top:1px solid var(--dsw-alias-border-l2);border-bottom:1px solid var(--dsw-alias-border-l2);}",
        ".cohub-office-duty h4,.cohub-office-activity-head h4{margin:0 0 5px;font-size:11px;color:var(--dsw-alias-label-tertiary);}",
        ".cohub-office-duty p{margin:0;font-size:12px;line-height:18px;}",
        ".cohub-office-activity-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:11px 0 7px;}",
        ".cohub-office-activity-head h4{margin:0;color:var(--dsw-alias-label-primary);font-size:12px;}",
        ".cohub-office-activity-head span{color:var(--dsw-alias-label-tertiary);font-size:10px;}",
        ".cohub-office-run-list{display:flex;flex-direction:column;gap:7px;max-height:440px;overflow:auto;}",
        ".cohub-office-run{padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-3);}",
        ".cohub-office-run-head{display:flex;justify-content:space-between;align-items:baseline;gap:6px;font-size:11px;}",
        ".cohub-office-run-task{margin:6px 0;font-size:11px;line-height:16px;white-space:pre-wrap;overflow-wrap:anywhere;}",
        ".cohub-office-run-times{margin:0;color:var(--dsw-alias-label-tertiary);font-size:9px;line-height:14px;}",
        ".cohub-office-run-error{margin:5px 0 0;color:var(--dsw-alias-state-error-primary);font-size:10px;line-height:15px;overflow-wrap:anywhere;}",
        ".cohub-office-detail-empty,.cohub-office-empty-roster{margin:12px 0;padding:14px;border:1px dashed var(--dsw-alias-border-l2);border-radius:9px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;text-align:center;}",
      ].join("\n");
      css += "\n.cohub-office-view{position:relative;isolation:isolate;min-width:0;max-width:100%}.cohub-office-layout{grid-template-columns:minmax(0,1fr) 280px}.cohub-office-floor{min-width:0;padding:12px;background:#171a23}.cohub-office-floor-label{color:#ddd3bb}.cohub-office-native-hint{font-size:11px;line-height:1.7;color:#b9b6ae;margin:5px 0 10px}.cohub-office-native-scroll{min-width:0;max-width:100%;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;border-radius:8px;background:#0a0a0f}.cohub-office-community.cohub-office-avatar-position{position:relative;display:block;width:100%;height:210px;left:auto;bottom:auto;transform:none}.cohub-office-art-slot{position:absolute;inset:0;background:#fff;overflow:hidden;border-radius:8px}.cohub-office-original{display:block;width:100%;height:100%;object-fit:contain}.cohub-office-duty-tool{position:absolute;bottom:5px;left:5px;display:flex;gap:4px;padding:3px 5px;border-radius:4px;background:#f0eee6;color:#4d6158;font-size:17px}.cohub-office-duty-tool small{font-size:10px}.cohub-office-neutral{display:grid;place-items:center;height:100%;color:#748078}.cohub-office-art-credit{font-size:10px;line-height:1.5;word-break:break-word}.cohub-office-art-detail{min-width:0}.cohub-office-toolbar>*{min-width:0}.cohub-office-root-picker,.cohub-office-team-picker{min-width:0;max-width:100%}.cohub-office-toolbar select{max-width:100%}.cohub-office-detail-panel{min-width:0;overflow-wrap:anywhere}@media(max-width:850px){.cohub-office-layout{grid-template-columns:minmax(0,1fr)}.cohub-office-toolbar{flex-wrap:wrap}.cohub-office-header{gap:10px}.cohub-office-title{font-size:24px}}";
      css += '.cohub-office-topbar{display:flex;gap:16px;align-items:center;min-width:0}.cohub-office-topbar>.cohub-office-header{flex:0 1 280px;min-width:0}.cohub-office-topbar>.cohub-office-toolbar{flex:1;min-width:0}.cohub-office-view[data-office-view-mode=session] .cohub-office-topbar{flex-direction:column;align-items:stretch;gap:6px}.cohub-office-view[data-office-view-mode=session] .cohub-office-header{flex:auto}@media(max-width:850px){.cohub-office-topbar{flex-direction:column;align-items:stretch;gap:6px}.cohub-office-topbar>.cohub-office-header{flex:auto}}';
      css += '.cohub-office-panel{max-width:none;width:100%;flex:1;min-width:0;min-height:0;margin:0;padding:16px;overflow:hidden}.cohub-office-panel>.cohub-office-view,.cohub-office-tab>.cohub-office-view{height:100%;flex:1;min-height:0;gap:8px}.cohub-office-panel.cohub-section-office,.cohub-office-tab.cohub-section-office{max-width:none}.cohub-office-header{gap:8px;align-items:center}.cohub-office-title{font-size:21px;margin:1px 0}.cohub-office-description{font-size:11px}.cohub-office-toolbar{gap:8px;padding:7px 10px}.cohub-office-root-picker{flex:0 1 180px}.cohub-office-team-picker{flex:0 1 250px}.cohub-office-summary{min-width:100px}.cohub-office-summary strong{font-size:20px}.cohub-office-layout{position:relative;display:flex;flex:1;min-height:0;min-width:0;gap:0}.cohub-office-floor{display:flex;flex-direction:column;flex:1;width:100%;box-sizing:border-box;min-height:0;padding:10px;border-radius:12px}.cohub-office-floor-label{margin-bottom:6px}.cohub-office-native-hint{margin:0 0 6px;font-size:10px}.cohub-office-native-scroll{display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden}.cohub-office-detail-panel{position:absolute;z-index:110;right:10px;top:10px;bottom:10px;width:min(300px,calc(100% - 20px));box-sizing:border-box;overflow:auto;background:var(--dsw-alias-bg-layer-2,#20242c);box-shadow:0 12px 40px #0009}.cohub-office-detail-panel-top{align-items:center}.cohub-office-detail-close{font:inherit;cursor:pointer;background:transparent;color:inherit;border:1px solid currentColor;border-radius:5px;padding:4px 8px}.cohub-office-tab{display:flex;width:100%;height:100%;flex:1;min-width:0;min-height:0;padding:10px;box-sizing:border-box;overflow:hidden}.cohub-office-view[data-office-view-mode=session] .cohub-office-title{font-size:17px}.cohub-office-view[data-office-view-mode=session] .cohub-office-description{display:none}.cohub-office-view[data-office-view-mode=session] .cohub-office-toolbar{gap:6px;padding:6px}.cohub-office-view[data-office-view-mode=session] .cohub-office-team-picker{flex:1 1 120px}.cohub-office-view[data-office-view-mode=session] .cohub-office-summary{flex:1 1 90px}.cohub-office-view[data-office-view-mode=session] .cohub-office-updated{font-size:9px}.cohub-office-view[data-office-view-mode=session] .cohub-office-floor{padding:6px}.cohub-office-view[data-office-view-mode=session] .cohub-office-eyebrow{font-size:9px}@media(max-width:600px){.cohub-office-panel{padding:12px}.cohub-office-detail-panel{top:auto;max-height:70%;left:8px;right:8px;bottom:8px;width:auto}.cohub-office-header{flex-wrap:wrap}.cohub-office-root-picker{flex-basis:130px}.cohub-office-updated{font-size:9px}.cohub-office-toolbar{gap:6px}.cohub-office-status{flex-wrap:wrap}}';
      css += '.cohub-office-community[data-outfit=badge] .cohub-office-duty-tool{background:#edf2df;color:#4d6a5c}.cohub-office-community[data-outfit=camera] .cohub-office-duty-tool{background:#efeaf7;color:#5b5175}';
      if (typeof OfficeUpstream === "object") css += "\n" + OfficeUpstream.officeCss;
      var tag = document.createElement("style");
      tag.dataset.plugin = "dsh-cohub-office";
      tag.dataset.pluginCss = tagId;
      tag.textContent = css;
      document.head.appendChild(tag);
    }


    /* ── 办公室技能快照：从 cohub 配置表单 scope 只读派生 ──────────────────────────
     * 内核客户端与办公室插件各自独立加载，办公室不引用内核的 controller；
     * 这里只订阅 configForms.get("cohub")（命名空间与 dsh-cohub 的 ENTRY_ID 一致），
     * 把已保存的 skills / customRoles / teams / roleOverrides / activeTeam 投影成
     * OfficeView / OfficePanel / OfficeTabBody 读取的四个 saved* 字段。
     * 草稿不进入办公室：只反映已保存配置（与内核 controller 的 saved* 同口径）。 */
    function buildOfficeSkillsStore(ctx) {
      var scope = null;
      if (ctx && ctx.configForms && typeof ctx.configForms.get === "function") {
        try { scope = ctx.configForms.get("cohub") || null; } catch (error) { scope = null; }
      }
      var store = createStateStore(EMPTY_STATE);
      var lastValue;
      var hasValue = false;
      function readScope() {
        if (!scope || typeof scope.getSnapshot !== "function") return null;
        try {
          var snapshot = scope.getSnapshot();
          return snapshot && typeof snapshot === "object" ? snapshot : null;
        } catch (error) { return null; }
      }
      function refresh() {
        var snapshot = readScope();
        var value = snapshot ? snapshot.value : undefined;
        if (hasValue && value === lastValue) return;
        hasValue = true;
        lastValue = value;
        var rows = displayRows(rowsFromSkills(value && value.skills));
        var roles = rowsFromCustomRoles(value && value.customRoles);
        var teams = rowsFromTeams(value && value.teams);
        var overrides = rowsFromOverrides(value && value.roleOverrides);
        var activeTeam = value && typeof value.activeTeam === "string" ? value.activeTeam : "";
        var current = store.getSnapshot();
        if (current !== EMPTY_STATE && current.savedModelRows === rows && current.savedRoles === roles
          && current.savedTeams === teams && current.savedOverrides === overrides && current.activeTeam === activeTeam) return;
        store.set({
          status: "ready",
          writable: snapshot ? snapshot.status === "ready" && snapshot.writable === true : false,
          rows: rows,
          providers: [],
          modelsByProvider: {},
          effortsByModel: {},
          catalogStatus: "loading",
          catalogError: "",
          roles: roles,
          savedRoles: roles,
          savedModelRows: rows,
          overrides: overrides,
          savedOverrides: overrides,
          teams: teams,
          savedTeams: teams,
          activeTeam: activeTeam,
          dirty: false, conflicted: false, saving: false, saved: false, failed: false,
          rolesDirty: false, rolesSaved: false, rolesFailed: false, roleErrors: [],
          teamsDirty: false, teamsSaved: false, teamsFailed: false, teamErrors: [], teamsNotice: "",
          expandedTeam: -1, teamPreview: -1, expandedRole: "", tab: "teams",
          presetStatus: "loading", presetDefault: null
        });
      }
      function start() {
        refresh();
        var disposers = [];
        if (scope && typeof scope.subscribe === "function") {
          try {
            var offScope = scope.subscribe(function () { refresh(); });
            if (typeof offScope === "function") disposers.push(offScope);
          } catch (error) { /* 宿主 scope 异常不阻断插件装配 */ }
        }
        return function () {
          var list = disposers.slice();
          disposers = [];
          for (var i = 0; i < list.length; i += 1) {
            try { list[i](); } catch (error) { /* dispose 失败不影响其余清理 */ }
          }
        };
      }
      return { store: store, start: start };
    }

    /* ── 插件体 ───────────────────────────────────────────────────── */

    function apply(ctx, integrations) {
      ctx.effect(function () {
        return ctx.locale.register(NS, { zh: zh, en: en });
      }, "cohub-office: dictionaries");

      installOfficeCss();

      // 办公室读取的技能/团队/角色快照（只读，来自 cohub 配置表单）。
      var skillsStore = buildOfficeSkillsStore(ctx);
      ctx.effect(function () {
        return skillsStore.start();
      }, "cohub-office: skills binding");

      // ── 两个办公室作用域（同一个 factory，不是两份实现）────────────────
      // global：左侧栏面板的**默认**办公室（不选会话、跨全部会话）。
      var globalScope = createOfficeScope(ctx, "global", null, integrations);
      var officeController = globalScope.controller;
      var officeBridge = globalScope.bridge;
      var officeLoadSnapshot = officeBridge.loadSnapshot;

      // 右栏 per-session 作用域注册表：引用计数。A / B 各自独立，关掉一个不影响另一个；
      // 绑定只来自 slot 注入的受信任 sessionId，**全局会话选择改不了它**。
      var sessionScopes = new Map();
      function acquireSessionScope(sessionId, rootSessionId) {
        var rootOfScope = normalizeRootSessionId(rootSessionId);
        var key = normalizeRootSessionId(sessionId);
        if (key === null) return null;
        var record = sessionScopes.get(key);
        if (!record) {
          record = { refs: 0, rootSessionId: rootOfScope || key, scope: createOfficeScope(ctx, "session", rootOfScope || key, null, key) };
          sessionScopes.set(key, record);
        }
        record.refs += 1;
        record.scope.controller.enterPanel();
        return record.scope.controller;
      }
      function releaseSessionScope(sessionId) {
        var key = normalizeRootSessionId(sessionId);
        if (key === null) return;
        var record = sessionScopes.get(key);
        if (!record) return;
        try { record.scope.controller.leavePanel(); } catch (error) { /* 已销毁 */ }
        record.refs -= 1;
        if (record.refs > 0) return;
        sessionScopes.delete(key);
        record.scope.dispose();
      }
      var officeScopeActions = {
        refresh: function (sessionId) {
          var record = sessionScopes.get(normalizeRootSessionId(sessionId));
          return record ? record.scope.controller.refresh(true) : null;
        },
        selectTeam: function (sessionId, teamId) {
          var record = sessionScopes.get(normalizeRootSessionId(sessionId));
          if (record) record.scope.controller.selectTeam(teamId);
        },
        selectRole: function (sessionId, roleId) {
          var record = sessionScopes.get(normalizeRootSessionId(sessionId));
          if (record) record.scope.controller.selectRole(roleId);
        }
      };

      ctx.effect(function () {
        return function () {
          // 卸载：先停全局作用域，再逐个释放还活着的 session 作用域（互不依赖）。
          try { globalScope.dispose(); } catch (error) { /* 已销毁 */ }
          var records = [];
          sessionScopes.forEach(function (record) { records.push(record); });
          sessionScopes.clear();
          for (var i = 0; i < records.length; i += 1) {
            try { records[i].scope.dispose(); } catch (error) { /* 已销毁 */ }
          }
        };
      }, "cohub-office: office scope wiring");

      var injected = function () {
        return {
          hooks: { cohubSkills: skillsStore.store, cohubOffice: officeController.store },
          canRefreshOffice: typeof officeLoadSnapshot === "function",
          openOffice: function () { officeController.open(); },
          closeOffice: function () { officeController.close(); },
          // 用户点刷新：连同会话列表一起重载（401/暂时失败、会话增删都能自愈）。
          refreshOffice: function () { return officeController.refresh(true); },
          selectOfficeRoot: function (rootSessionId) {
            // 只接受授权列表里的会话；切换后旧快照/团队选择立即作废（controller.syncRoot 负责）。
            var accepted = typeof officeBridge.selectRoot === "function" ? officeBridge.selectRoot(rootSessionId) === true : false;
            if (!accepted) return false;
            officeController.syncRoot();
            officeController.refresh();
            return true;
          },
          selectOfficeTeam: function (teamId) { officeController.selectTeam(teamId); },
          selectOfficeRole: function (roleId) { officeController.selectRole(roleId); }
        };
      };

      // 左侧栏「办公室」：sidebar.panellist 提供导航条目，main 提供同 id 的主内容视图。
      // 打开 / 切到其他面板完全交给宿主（ctx.layout.selectPanel），不注入 DOM、不猜路由。
      var officePanelLabel = function () {
        return ctx.locale.bind(NS)("officePanelNav");
      };
      var exitOfficePanel = function () {
        if (ctx.layout && typeof ctx.layout.selectPanel === "function") {
          try { ctx.layout.selectPanel(null); } catch (error) { /* 宿主未提供 main 面板 */ }
        }
      };
      var officePanelInjected = function () {
        var props = injected();
        props.enterOfficePanel = function () { officeController.enterPanel(); };
        props.leaveOfficePanel = function () { officeController.leavePanel(); };
        props.exitOfficePanel = exitOfficePanel;
        return props;
      };

      ctx.slots.inject("main", function () {
        return ctx.slots.register({
          name: "main",
          key: OFFICE_PANEL_ID,
          locale: NS,
          inject: officePanelInjected
        }, OfficePanel);
      });

      ctx.slots.inject("sidebar.panellist", function () {
        return ctx.slots.register({
          name: "sidebar.panellist",
          id: OFFICE_PANEL_ID,
          order: OFFICE_PANEL_ORDER,
          label: officePanelLabel,
          locale: NS
        }, OfficePanelIcon);
      });

      // ── 官方右侧栏：办公室 tab 类型 + tab 内容 ──────────────────────────────
      // 依据 0.13.31 真实客户端源码（dsh-client-ui-sidebar-right/lib/client.js）核对：
      //  - ctx.sidebarRightTabs.register({id,kind,multiple,priority,title,guide[]})：只注册 tab 类型 + guide 元数据；
      //  - 「开始」卡片由宿主 GuideBody 用默认 EntryBox 渲染：该 slot 无插件注册时走 fallback，
      //    插件不注册 sidebar.right.tab.guide.entry —— 注册会顶掉默认卡片并丢掉打开动作；
      //  - ctx.slots.inject("sidebar.right.pane.tab", ...)：keyed per-session，tab 内容 seat；
      //  - 展开/全屏复用宿主自己的控件，不新建。
      var officeTabTitle = function () { return ctx.locale.bind(NS)("officeTabTitle"); };
      var officeTabDescription = function () { return ctx.locale.bind(NS)("officeTabDescription"); };
      if (ctx.sidebarRightTabs && typeof ctx.sidebarRightTabs.register === "function") {
        ctx.effect(function () {
          var stopTabType = ctx.sidebarRightTabs.register({
            id: OFFICE_TAB_ID,
            kind: OFFICE_TAB_KIND,
            multiple: true,
            priority: "extension",
            title: officeTabTitle,
            guide: [{ id: "open", order: 30, title: officeTabTitle, description: officeTabDescription, icon: OfficePanelIcon }]
          });
          return function () { if (typeof stopTabType === "function") stopTabType(); };
        }, "cohub-office: office sidebar tab type");

        ctx.slots.inject("sidebar.right.pane.tab", function () {
          return ctx.slots.register({
            name: "sidebar.right.pane.tab",
            key: OFFICE_TAB_ID,
            locale: NS,
            inject: function (sessionId) {
              return {
                officeSessionId: normalizeRootSessionId(sessionId),
                hooks: { cohubSkills: skillsStore.store },
                acquireOfficeScope: acquireSessionScope,
                releaseOfficeScope: releaseSessionScope,
                officeScopeActions: officeScopeActions
              };
            }
          }, OfficeTabBody);
        });

        if (ctx.sidebarRight && typeof ctx.sidebarRight.registerCloseHandler === "function") {
          ctx.effect(function () {
            var stopCloseHandler = ctx.sidebarRight.registerCloseHandler(OFFICE_TAB_KIND, function (sessionId) {
              // tab 关闭：内容组件卸载时按引用计数释放。这里只留诊断——同一会话可能有多个 tab。
              officeClientLog("office-tab-close", { path: "lifecycle", stage: "request", status: null });
            });
            return function () { if (typeof stopCloseHandler === "function") stopCloseHandler(); };
          }, "cohub-office: office tab close handler");
        }
      }
    }

    exports.apply = apply;
    exports.inject = [
      "slots", "locale", "remote", "remote.session", "remote.agentPresets", "configForms", "sessions",
      "sidebarRightTabs", "sidebarRight"
    ];
    exports.defaultOfficePanel = defaultOfficePanel;
    // 纯函数契约（仅测试断言用；宿主不读）。
    exports.__internals = {
      normalizeOfficeSnapshot: normalizeOfficeSnapshot,
      resolveOfficeSessionContext: resolveOfficeSessionContext,
      shortSessionId: shortSessionId,
      officeModelFamily: officeModelFamily,
      officeRunSummary: officeRunSummary,
      officeConfiguredModel: officeConfiguredModel,
      officeAvatarModel: officeAvatarModel,
      officeOutfit: officeOutfit,
      OfficeAvatar: OfficeAvatar,
      officeArtwork: officeArtwork,
      officeModelText: officeModelText,
      OFFICE_ARTWORK_VIEWS: OFFICE_ARTWORK_VIEWS,
      officeArtworkView: officeArtworkView,
      officeViewGeometry: officeViewGeometry,
      officeFallbackStyle: officeFallbackStyle,
      acquireOfficeArtwork: acquireOfficeArtwork,
      officeClientLog: officeClientLog,
      officeClientLogFlush: officeClientLogFlush,
      officeLogState: officeLogState,
      officeLogPayload: officeLogPayload,
      officeLogCorrelationId: officeLogCorrelationId,
      officeLogAssetPath: officeLogAssetPath,
      officeArtworkAttempts: officeArtworkAttempts,
      officeArtworkPool: officeArtworkPool,
      OFFICE_LOG_ENDPOINT: OFFICE_LOG_ENDPOINT,
      normalizeRootSessionId: normalizeRootSessionId,
      createOfficeController: createOfficeController,
      createOfficeBridge: createOfficeBridge,
      createOfficeScope: createOfficeScope,
      OfficeTabBody: OfficeTabBody,
      stableRunOrder: stableRunOrder,
      OFFICE_TAB_KIND: OFFICE_TAB_KIND,
      OFFICE_TAB_ID: OFFICE_TAB_ID,
      officeUrl: officeUrl,
      resolveOfficeUrl: resolveOfficeUrl,
      officeOriginKey: officeOriginKey,
      officeDocumentBase: officeDocumentBase,
      officeHttpFailure: officeHttpFailure,
      officeEnvelope: officeEnvelope,
      OfficeView: OfficeView,
      officeStatusMessage: officeStatusMessage,
      rowsFromSkills: rowsFromSkills,
      rowsToSkills: rowsToSkills,
      rowsFromCustomRoles: rowsFromCustomRoles,
      rowsFromTeams: rowsFromTeams,
      rowsFromOverrides: rowsFromOverrides,
      displayRows: displayRows,
      roleDetailOf: roleDetailOf,
      roleKindOf: roleKindOf,
      builtinTeamsOf: builtinTeamsOf,
      fallbackTranslate: fallbackTranslate,
      buildOfficeSkillsStore: buildOfficeSkillsStore,
      installOfficeCss: installOfficeCss
    };
    return module.exports;
  }
});

