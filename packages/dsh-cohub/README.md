# dsh-cohub

> 本文对应 v0.31.5。完整变更历史见 [CHANGELOG.md](./CHANGELOG.md)。

DeepSeek Harness 版（对照 [OpenCode 版](../oh-my-opencode-cohub/)）：中文智能体编排插件。
把「纯调度模式 + 内置技能（代理编排体系 + co-cordis 组合创作 + 写作组）+ 多模型共识 + 运行期调度韧性」移植到 DSH 原生能力之上，并在宿主提供 Agent Teams 时自动接入 DSH 共享任务板。

## 后台结果与等待方式

`job_output` 的工具详情默认由 DSH 原生 jobs 视图展示。若显式开启 `nativeTakeover.jobOutputView: true`（默认 `false`），CoHub 会恢复自己的自定义结果视图：按 Markdown 显示文本结果，支持标题、列表和代码；`<summary>`、`<changes>`、`<verification>` 结果段落会显示为「摘要 / 变更 / 验证」，勾选「显示原文」可查看完整返回文本和状态。开启方式与生效时机见[后台控制面与原生接管开关](#后台控制面与原生接管开关)。

后台委派提交后，先推进独立工作；只剩等待时正常结束当前轮，由 DSH 完成通知送达结果。通知已带结果或完整正文时直接使用，不重复读；缺少正文才按 `jobId` 用 `job_output` 非阻塞读取一次。避免反复查询状态或定时轮询；只有用户要求查看进度或调整方向时，才按需 `job_list` / `delegate_control({ action: "status" })`。读取工具本身在本地执行，模型为每次查询产生的新续步仍可能产生费用。

**被裁剪的受管任务结果**：经 `delegate_batch` 提交、有 `taskId` / `jobId` 的受管后台任务，若完成结果被预算裁剪，纯调度角色（主代理 / 队长）不必再派子代理按落盘 locator 读行段。CoHub 任务完成通知已有正文/结果就直接采用，不重复读；需要更多且通知缺正文时，才按 `jobId` 用 `job_output({ job_id })` 非阻塞读一次；被裁剪的已完成任务可按原 `taskId`（或 `jobId`）调用 `delegate_control({ action: "result", jobId, offset: 0, limit: 4096 })` 直接读取最终文本。`offset` / `limit` 按 **UTF-8 字节**计，`limit` 范围 **4..8192**（默认 4096）；返回 `{ ok, text, offset, nextOffset, total, hasMore }`，按 `nextOffset` 与 `hasMore` 按需续读下一段，不重复读已取到的段。仅 `state=completed` 的任务可读（未完成返回 `INVALID_STATE`，不做等待轮询）；原文过期或不可用时返回明确的 `ok: false`（如 `NOT_FOUND`、`CAPABILITY_UNAVAILABLE` 或提示结果不可读/已过期），应如实说明「原文已过期或不可用」，不得凭 locator/路径读取任务（`result` 不接受 `path` / `locator` 等路径或定位参数）。仅适用于受管任务；工作区文件与非任务来源的 locator 仍按原读取纪律走委派，不为读取受管任务结果重复派人。

每次派发的返回（含失败、reject 与后台结果）都附一段**路由回执**：从子会话自身的请求头实测真实生效的 `provider` / `model` / `reasoningEffort` / `maxTokens`，与预选值对照后标 `selected`（预选即实际）、`confirmed`（有实测证据）或 `unconfirmed`（未捕获到证据）。未捕获时只写「实际路由未确认」，不会推断「请求未发出」；后台任务在 `job_output` 读回的结果正文里同样带着这段回执。

## 自动压缩与上下文整理

**CoHub 不设置任何压缩参数**。七个随包预设的 `compaction-basic` 都不写 `config`（不覆盖 `auto`、阈值等任何参数），自动压缩由 DSH 系统默认决定：`dsh-compaction-basic` 默认 `auto: true`、`thresholdRatio: 0.9`、`headroomTokens: 32768`，触发阈值为 `floor(min(W × 0.9, W − 32768))`。团队预设同样只注入不带 `config` 的 `compaction-basic`：`compaction` 组（`compaction-basic` + `command-compact` + `tool-result-pruner`）仅在宿主未提供 compaction 服务时注入，宿主已有 compaction 服务时省略整组，避免与宿主实例重名。DSH Web 会禁用宿主层的 compaction 插件，随包预设因此自带标准 `compaction` 组且不写 `config`，与 DSH 内置五个预设同形。v0.21.0 移除的 `delegationContextBudget.autoCompact` 和 `delegationContextBudget.maxModelRequests` 配置仍已失效，可以删除；CoHub 自有的步骤边界预算压缩与外部 provider 压缩提示词注入不会恢复。

**上下文容量门控已移除**。`delegationContextBudget` 配置（`enabled` / `capTokens`）不再生效，整个键可以删除；达到或超过 250K tokens 时 CoHub 不再拦截委派，也不再提示执行 `/compact`。

**不再改写已安装 preset 的 `auto`**。CoHub 不再迁移或改写旧 CoHub 预设声明中的自动压缩字段：升级后不会扫描、重写已安装 preset 与当前 profile `cordis.patch.yml` 中的 `compaction-basic` 配置（0.30.7 的迁移逻辑已移除）。本地文件里历史遗留的 `auto` / `thresholdRatio` 属于本地自定义内容，CoHub 不覆盖；如需回到系统默认口径，手动删除该 `config` 块即可。开启 `installPresets` 时，安装程序仍会按内容比较更新由 CoHub 管理且未被本地改动的预设目录副本。

需要立刻整理会话上下文时，仍可在当前会话输入并执行宿主的 `/compact`，也可以带上工作目标、进度和下一步在新会话接续。CoHub 不按会话上下文规模限制委派：超过 250K tokens 仍可单发或批量派发。

可通过 `nativeTakeover.compactConfirm: true` 启用会话标题栏的「上下文整理」入口。打开后可查看最近一次报告的上下文压力（含缓存命中）和已配置的阈值，并按当前 provider 支持的方式手动处理。也可以选择「生成交接后新会话」，先预览或填写交接稿，再确认创建新会话并带入草稿。开关配置与生效时机见[后台控制面与原生接管开关](#后台控制面与原生接管开关)。

## 快速开始

### 1. 前置条件

`engines.dsh` 和 `@deepseek-ai/dsh-*` 的 peer 依赖范围为 `^0.2.2-rc.1 || ^0.3.0-rc.2 || 0.4.0-alpha.1 || 0.4.0-rc.1 || ^0.4.0-rc.2 || ^0.4.1-alpha.1`：保留原有的 `^0.2.2-rc.1 || ^0.3.0-rc.2` 与精确版本 `0.4.0-alpha.1`、`0.4.0-rc.1`，再用 `^0.4.0-rc.2` 覆盖 0.4.0 整条线——`0.4.0-rc.2`、`0.4.0-rc.3` 与正式版 `0.4.0`、`0.4.x` 都在范围内；新增的 `^0.4.1-alpha.1` 与 `0.4.1` 同 tuple，接受 `0.4.1-alpha.1` 及之后的 0.4.x（含 `0.4.1` 的预发布与正式版）；`0.4.0-alpha.2` 等其他 0.4 预发布版与 `0.5.0` 起仍被拒绝。其中 `0.4.1-alpha.1` 已通过真实 SDK 门禁：在隔离目录安装 `@deepseek-ai/dsh@0.4.1-alpha.1` 后运行 `npm run test:dsh-compat -- --sdk <隔离目录>/node_modules --version 0.4.1-alpha.1` 为 88 通过 / 0 失败（PASS），该 SDK 随带 `cordis@4.3.1-alpha.2`、`schemastery@3.21.1-alpha.2`，均满足 peer 范围；`0.4.0-rc.2` 基线门禁同样 88 通过 / 0 失败。宿主在加载插件前会校验版本，未通过时 CoHub 的预设不会出现在列表中。

> 同时使用办公室插件和 DSH `0.4.0-rc.2` / `0.4.1-alpha.1` 时，请搭配 `dsh-cohub-office@0.4.2`（与 `dsh-cohub@0.30.6` 起配套发布；`dsh-cohub@0.31.0` 为内核侧修复，未改办公室包，继续搭配 `0.4.2`；上一对 `dsh-cohub-office@0.4.1` 与 `dsh-cohub@0.30.5` 已声明 `0.4.1-alpha.1` 但未在该宿主实装验证，再上一对 `dsh-cohub-office@0.4.0` 与 `dsh-cohub@0.30.0` 不含 `0.4.1-alpha.1` 声明）。内核从 `dsh-cohub@0.26.0` 起支持该宿主版本；DSH `0.4.0-rc.1` 搭配 `dsh-cohub-office@0.2.0` 与 `dsh-cohub@0.24.0` 起的版本，DSH `0.4.0-alpha.1` 则搭配 `dsh-cohub-office@0.1.1` 与 `dsh-cohub@0.18.1` 起的版本。改用 `^0.4.0-rc.2` 后，后续 0.4.x 宿主不必再改范围即可加载。**验证矩阵**：DSH `0.4.0-rc.2` 与 `0.4.1-alpha.1` 均已通过真实 SDK 门禁（`test:dsh-compat` PASS，88 通过 / 0 失败）；`0.4.1-alpha.1` 的 SDK 随带 `cordis@4.3.1-alpha.2`、`schemastery@3.21.1-alpha.2`，均满足 peer 范围。

- 子代理工具面硬隔离（per-child `agentPreset`）自 DSH `0.2.1` 起提供，已被上述下限涵盖，无需单独满足。
- Node.js 版本以宿主的 `engines.node` 为准。DSH `0.3.0-rc.2` 要求 `^24.22.3 || >=26.13.1`。

### 2. 安装

桌面版在插件管理中安装或更新 `dsh-cohub`。如果升级到 DSH `0.3.0-rc.2` 后只剩内置预设，请将插件更新到 `0.13.36` 或更高的兼容版本，按宿主提示重新加载。

如果升级到 DSH `0.3.0-rc.3` 及以上后预设卡片显示加载失败（`workflow-ptc` / `tool-workflow` / `tool-ralph` 为 `never started`），请将插件更新到 `0.26.1` 或更高版本；旧版预设引用了这些宿主已移除的插件。升级后首次启动会就地清理已安装 preset 组合里残留的退役插件行与 `workflowEngine` 隔离，并保留其它本地自定义内容；未纳入安装台账的自建或旧目录不会被自动改动。若仍失败，可删除或还原本机 `~/.dsh/.agent-presets/` 下对应的 `agent.cordis.yml`。

Web 版使用以下命令安装。

```bash
dsh plugin --profile web add dsh-cohub
```

> 请通过 `dsh plugin add dsh-cohub` 安装（由宿主提供 `@deepseek-ai/schemastery` 等 peer 依赖）；直接 `npm install dsh-cohub` 虽可安装，但缺少宿主运行时服务，插件无法独立加载。

本地开发安装：

```bash
dsh plugin --profile web add <monorepo>/packages/dsh-cohub
```

或手动：profile 的 package.json

以下为**本地开发/离线**安装方式，日常使用请用上面的 npm 安装：

```json
{
  "dependencies": { "dsh-cohub": "file:../dsh-cohub" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "dsh-cohub"] } }
}
```

### 3. 选择工作模式

- **开发团队**（`co-orchestrator`）由主代理调度专职子代理，适合软件开发、代码审查和多模型共识。
- **写作团队**（`cohub-team-writing`）负责提纲、撰写和编辑。
- 标为「内部」的预设由 CoHub 自动使用。会话首次发送消息后，切换预设需要新建会话。

## 办公室视图（Office）

办公室视图已拆成独立插件 [`packages/dsh-cohub-office`](../dsh-cohub-office/README.md)，随宿主另行安装
（`cordis.patch.yml` 插入 `id: cohub-office`）。内核不依赖它，也不内联其素材与客户端代码：未安装时
主视图与会话右侧栏都不出现办公室入口，其余功能不受影响。

安装办公室插件：

```bash
dsh plugin --profile web add dsh-cohub-office@0.4.2
```

办公室包通过内核公开的 `cohubLifecycle` 服务（协议 `cohub.lifecycle/1`）订阅委派事件，因此需要内核
`>=0.14.0`；从 0.13.x 升级后办公室入口会消失，属预期，装上本包即恢复。首期只支持 CoHub 委派事件。

完整说明见下文「工作模式与 preset」。

### 4. 验证安装

插件加载后，打开「设置 → CoHub 代理」查看团队。在「设置 → Agent 预设 → 自定义」中，默认配置会显示两个团队和五个内部预设。新建会话即可选择「开发团队」或「写作团队」。如果只看到内置模式，请先在插件管理中检查 CoHub 是否启用，以及宿主是否报告版本不兼容。

### 5. 首次调用

dsh-go 原生界面可从插件设置中的「CoHub 模型配置」、全部功能或会话插件标签打开模型路由面板。面板按路由逐条选择编辑，每次只提交选中的一条；即使 `skills: []`，也能选择内置角色并填写 Provider / Model 新增路由；已有路由与 `outputContract` 保留。保存后下一次委派调用即用新路由，正在执行的一次仍用起始快照。此入口只负责模型配置，**不接管现有泛用「CoHub 代理」页**。详见 [模型配置说明](./docs/model-config.md)。

先新建一个会话并在 preset 选择器里选中 `co-orchestrator`（preset 在会话首个 turn 后即锁定，中途无法切换）：

```
用 co-orchestrator 帮我审查 packages/dsh-cohub 的 README 结构
```

预期产出：主调度先派探索子代理（co-explorer）定位结构与引用，再把结果汇总成审查结论，全程不直接读写文件。

## 工作模式与 preset

### co-orchestrator（纯调度）

`co-orchestrator` 负责拆分任务、委派、跟踪进度和验收。开发团队、写作团队和自定义团队的纯调度队长都可以维护任务面板。

- 查看附件、查证或改动文件时，队长用 `delegate_batch` 派活：单任务时 `tasks` 只放一个元素，多项独立任务一次调用并行派发。队员名填入 `skill` 参数，由委派工具注入角色指令。DSH 0.3 的纯调度队长不会在技能目录中看到其他队员，也不会收到 `cua_run_code` 等执行工具。
- 任务返回后，队长逐项核对回执，继续处理未完成的工作。子代理继承当前模型时，若模型目录明确不支持探索角色默认的 `low`，则沿用父会话的推理设置。
- 任务面板本身由 DSH 原生能力提供：启用 Timeline 时，工具用法、任务状态语义、派发前的任务树/任务 ID 约定、进度提醒和收尾核对都以系统注入的 Timeline 指引为准；CoHub 的队长 persona 与编排技能不再重写这些步骤，只保留团队分工（主代理维护、队员只汇报）、Todo 回退和 CoHub 自身的批次节奏（验收后立即回写、下一批派发前完成）。CoHub 不重复实现任务树或进度投影。恢复会话时继续使用宿主保存的任务树。
- 未启用 Timeline 时，主代理用原生 `todo_write` 整表更新当轮待办。DSH 默认在 Timeline 生效时隐藏 Todo。如果宿主启用了 `allowTodo`，六个工具可以同时使用。CoHub 的委派返回提醒与收尾闸门是**可选的恢复入口**：只有 `nativeTakeover.todoReminder: true` 才启用（默认 `false`，由原生提醒接管）；启用后优先按 Timeline 工作，Todo 投影仅在 `todo_write` 可见时生效，同一任务只提醒一次。宿主的 `allowTodo` 设置保持不变。
- 子代理向主代理汇报结果，主代理负责更新任务面板。任务面板权限不包含文件读写、终端命令或联网检索。CoHub 的薄适配层：`src/task-panel.ts` 按当前可见工具判断面板；`src/lead-tools.ts` 负责队长工具白名单与 Timeline 可选空参数归一化；`src/todo-nudge.ts`（委派返回后提醒回写）与 `src/todo-gate.ts`（turn-stopping 收尾门禁，仅 Todo 面板且残留 `in_progress` 时）仅在 `nativeTakeover.todoReminder: true` 时生效，默认停用。
- 定时任务由宿主 `schedule` 服务驱动：**运行时探测到宿主提供 `schedule` 服务**（如 `0.4.0-rc.2`）时，团队预设自动挂上 `@deepseek-ai/dsh-tool-schedule` 行（紧跟 `tool-jobs`，与官方 `standard` 预设同位置），主代理可用 `schedule_create` / `schedule_list` / `schedule_view` / `schedule_edit` 排自己的后续回合，这四个名字已在主代理工具白名单内。宿主没有该服务时（如 `0.2.2-rc.1`，不随带该包）该行**不会被输出**——静态 `presets/co-orchestrator/agent.cordis.yml` 也不含它，因为缺包会让宿主 `mountPreset` 直接 throw、整份 preset 变成 broken（不是少 4 个工具）。门控实现见 `src/team-presets.ts` 的 `hostHasScheduleService`。设置页角色工具勾选里不再提供 `tool-schedule`：官方工具拒绝被委派的子代理（`delegationDepth > 0`）。

**自动安装**：preset 的**唯一正源是包内** `presets/<id>/`——本包在 `apply` 时由 `src/preset-runtime.ts` 直接 `agentPresets.register()` 运行时注册（当场生效，不需要重启）。同时还会把内置 preset 复制到 `~/.dsh/.agent-presets/co-orchestrator/`（幂等，不覆盖你已修改的同名 preset），**这份目录副本只为兼容依赖该路径的外部工具/部署脚本**；改副本不会改变实际加载的 preset 内容。`dsh plugin --profile web add dsh-cohub` 装完即可在 GUI 的 agent preset 选择器中切换，无需手动操作。

若本地开发工具需要预设的目录副本，可用以下命令复制。此操作无法解决宿主拒绝加载插件的问题。

```bash
mkdir -p ~/.dsh/.agent-presets/co-orchestrator
cp presets/co-orchestrator/* ~/.dsh/.agent-presets/co-orchestrator/
```

> ⚠️ 上面的 `cp presets/<name>/*` **不会带上子目录**。带 `skills/` 的 preset（如 `cohub-cordis`）必须整目录复制，否则技能丢失；Windows 上推荐直接用随仓库提供的脚本（递归复制 + 防 `Copy-Item` 同名嵌套陷阱）：
>
> ```powershell
> pwsh -File scripts/deploy-preset.ps1                       # 默认 cohub-cordis
> pwsh -File scripts/deploy-preset.ps1 -PresetName co-orchestrator
> ```

在 GUI 的 agent preset 选择器中切换。注意：**DSH 0.2.1 起支持 per-child `agentPreset`**（`SubagentStartRequest.agentPreset` 为一等字段，子代理经 `presets.mount()` 独立组装；本包支持的两个版本系列均已提供该能力），子代理不再继承父代理的 preset 组合与工具表——cohub 已用两个独立精简 preset（`cohub-subagent-readonly` / `cohub-subagent-write`）对子代理做**硬隔离**，故「绝不亲自操作文件」「窄权限档代理不跑 shell」由工具面物理保证，不再只靠提示词（`write` / `edit` 自 0.31.0 起对子代理开放，见下节）。`toolFilter` 仍保留作为补充收窄手段（但它对子代理 own 层挂载的工具无效）。主代理侧自 0.13.32 起同样有物理边界：纯调度主代理（`co-orchestrator` 与队长角色为 `lead` 的团队预设）在 agent 创建时由 `src/lead-guard.ts` 对自己的 scope 下发**工具白名单**，继承层里任何执行类工具（含运行期才注册的 MCP / 侧栏 / 浏览器工具）都不进 schema；注册在 agent 自己那层的工具由 dispatch 守卫拒绝执行。文件系统侧主代理**只挂只读 `read`**（读子代理交付文件 `<workspace>/.cohub/deliverables/*.md` 或任务书明确指定的文件；fs 行显式 `read:true` / `readImage:false` / `write:false` / `edit:false`），**不挂 write / edit / grep / glob / shell** 等写 / 搜索 / 执行工具。委派、子代理控制、`todo_write` 目标管理、后台作业与定时任务（`schedule_create` / `schedule_edit` / `schedule_list` / `schedule_view`）照常可用；联网检索（`web_search` / `web_fetch`）与历史会话检索（`session_search` / `session_event_*` / `session_trace`）自 0.13.35 起不在放行集内，分别委派 `co-librarian` 与 `co-explorer`。

完整变更历史（含 v0.3.0–v0.8.2 全部条目）见 [CHANGELOG.md](./CHANGELOG.md)。

> 迁移提示：若你曾手动改造过 ~/.dsh/.agent-presets/cohub-standard/，需自行删除该目录。

### cohub-cordis（创造模式）

`presets/cohub-cordis/` 是 **DSH 官方「创造模式」（`cordis` preset）的骨架 + cohub 中文身份与委派指引**：标准模式的全部工具面、`present` 产物交付、组合创作技能，加上直接可用的 cohub `delegate_batch`（单任务与批量同一入口）。

**⚠️ 本 preset 不含运行时自改能力（`cordis_*` 工具由官方「创造模式」提供）；需要读写 harness 组合请直接用官方创造模式。**

**两者定位**：

| preset | 工具模式 | 委派 | 运行时自改 | 适用场景 |
|---|---|---|---|---|
| co-orchestrator | 纯调度（仅只读 `read` 读交付文件，不挂写 / 搜索 / shell / web + persona 软约束） | ✅ delegate_batch | ✗ | 长链调度 / 多模型共识 / 严格自律 |
| **cohub-cordis** | **标准模式 + 中文身份 + 组合创作技能** | ✅ delegate_batch | ✗（用官方创造模式） | 直接动手 + 委派混合、插件开发日常 |
| 官方 **创造模式**（`cordis`） | 标准 + **Cordis 自指工具面** | ✅ delegate_batch（host plane，同样可用） | ✅ | 自改 harness / preset 创作 / 插件实验 |

**cohub 能力从哪来**：全部 co-* 技能与 `delegate_batch` 工具由 dsh-cohub bundle 在 **host plane 全局注册**，与 preset 解耦——所以本 preset 不需要（也没有）额外的委派工具行。已实测确认：`delegate_batch` 出现在会话工具表中，任何 preset 的会话（含创造模式）都能直接用，只要 dsh-cohub 挂在该 profile 上。

**使用方式**：agent preset 在会话**首次 turn 之后即锁定**（`agent-preset/locked: session has already started; its agent preset is fixed`），所以创造模式只能**新建会话**时选择，不能中途切换。

**自包含技能**：本 preset 自带 `skills/`（`cordis-plugin-development`、`editing-cordis-compositions` 两份组合创作指导），通过 `customSkillDirs` 指向 preset 自身目录，因此无论安装到哪里都能解析。

> **TRUST**：`cordis_mount` 会对模型写出的 JavaScript 求值并在活动运行时里执行，且本 agent 写出的组合会成为其他会话可挂载的 preset。请把使用本 preset 的会话**等同于 shell 访问权限**对待。

### 子代理 preset（工具面硬隔离）

`cohub-subagent-readonly` 与 `cohub-subagent-write` 是 0.8.0 起新增的支撑性 preset，服务于委派机制本身，用户不需要也无需手动选择。
DSH 0.2.1 起 `SubagentStartRequest.agentPreset` 是一等字段，`delegate_batch` 会按目标技能的档位自动挂载对应 preset。

**0.31.0 起权限变化（不兼容变更）**：除编排主代理 `co-orchestrator`（纯调度，仍不可写）外，**所有子代理开放 `write` / `edit`**：`cohub-subagent-readonly` / `cohub-subagent-readonly-net` 的 `tool-fs` 打开 `write: true` / `edit: true`，`src/roles.ts` 的 `READ_ONLY_DENY` 不再裁剪 `write` / `edit`。档位名 `ro` / `ro-net` 保留为历史名，含义变为「窄权限档」——只表达**无 shell**（`ro` 无联网抓取，`ro-net` 可联网），不再表示禁止写文件。研究/审查/分析类角色（co-explorer / co-oracle / co-librarian / co-observer / co-planner / co-council / co-rule-* / co-editor / co-outliner 等）可写文件但**默认不改项目文件**，落盘输出写到任务书指定路径（co-planner 长计划默认 `.plan-mode/plan.md`）；带 shell 的写类角色（co-fixer / co-designer / co-cordis）仍独有 build / test 能力。
因此「子代理不跑命令」「主代理不写文件 / 不跑命令（仅挂只读 `read` 读交付文件）」由工具面物理保证，不再只靠提示词层软约束；`toolFilter` 仅作为补充收窄手段保留。
手动 `subagent` 委派时也可显式指定这两个 preset 之一，但常规链路无需关心。

**档位独立、失败不降级（0.13.32）**：`delegate_batch` / `council_session` 为每次派发**显式**解析并挂载独立档位 preset（councillor 一律 `ro`，不从父组合继承）。preset 在宿主侧不可用时按**父组合**分流：只有可证明的执行型父才允许「去掉 preset 继承父组合」重试一次；纯调度父、窄权限档父（`ro` / `ro-net`）、取不到 preset 身份的父，以及**窄权限档任务**一律 fail-closed 终止并抛 `PresetUnavailableError`，错误正文给出真实 preset id 与拒绝原因。去掉 preset 继承纯调度父会得到一个没有 `read` / `write` / shell 的空壳子代理，继承执行型父又会让窄权限档任务凭空多出 shell / 联网抓取权限——两者都不做静默降级（写文件自 0.31.0 起不再是权限升级项）。

### 内部预设

`cohub-subagent-*` 与 `cohub-cordis` 是 cohub 派发子代理时自动挂载的内部工具集，不是给用户手动选择的模式。它们出现在 Agent 预设列表中是因为 DSH 未提供 preset 隐藏机制；名称以「内部 ·」开头、`order: 900` 沉底。手动选中会让会话以子代理身份运行，失去编排能力。

## 技能清单（数量以 `src/skills.ts` 生成物为准，本文不写死）

co-orchestrator（调度，不可写·仅只读 read）/ co-planner（方案，可写落盘）/ co-oracle（审查，可写·默认不改项目文件）/
co-explorer（搜索，可写·默认不改项目文件）/ co-librarian（研究，可写+Web·默认不改项目文件）/ co-observer（视觉，可写·默认不改项目文件）/
co-fixer（执行，读写+Bash）/ co-designer（UI，读写）/ co-council（共识，可写·默认不改项目文件）/
co-rule-user / co-rule-project / co-rule-app（规范分析，可写·默认不改项目文件）/
co-cordis（Cordis 插件与 preset 组合创造，需读写+Bash 权限）/
co-outliner（选题 + 写作提纲 + 素材清单，可写+联网·默认不改项目文件）/
co-writer（按提纲成稿与改稿，读写）/
co-editor（事实/逻辑/标点审校，可写·默认不改项目文件）

> 除 `co-cordis`（组合创作：修插件 / 改 harness 组合 / 写 preset）与写作组（co-outliner → co-writer → co-editor）外，其余即代理编排体系。
> `test/unit.ts` 断言的正是这份名单（逐个列出，不写死总数），改动技能清单需同步 `scripts/generate-skills.ts` 与测试。

## 使用

### 后台批量派发（`delegate_batch`）

`delegate_batch` 对外只公开 `tasks`：每个合法 task 各自注册 1 个独立后台 job，工具立即返回逐项提交回执（`status: "submitted"` + 各自 `jobId`；不合法的 task 单独标 error，不影响其它项提交）。委派固定后台，结果依赖 DSH 完成通知送达。`tasks` 之外还有一个**可选顶层参数 `fromHandoffId`**：超时交接挂起并裁决（`continue` / `redirect` / `guide`）后，接手重派时填原交接 id；不传则与旧行为完全一致（见下文「超时交接与裁决通道（超时不再直接终止）」）。

- **取结果**：通知已含结果或完整正文时直接采用，不重复读；只有缺正文才按 `jobId` 用 `job_output({ job_id })` 非阻塞读一次。用户要求查看进度或改方向时，才按需 `job_list` / `delegate_control({ action: "status" })`（发现活跃任务用 `list`），不做定时轮询、不要求每轮先 `list`、不建议 `wait: true`。被预算裁剪的已完成受管任务用 `delegate_control({ action: "result" })` 按 UTF-8 字节分页续读（见上文「被裁剪的受管任务结果」）。
- **失败隔离**：单项准备或提交失败只在该项返回 error，其余已提交 job 照常运行；不改为同步重跑，也不影响其它项。单项超时、取消与 strict 契约重写都在该项自己的 job 生命周期内闭环；迟到结算被幂等挡住，不覆盖首次终态。其中**超时不再直接终止**：先要求子代理交接现场、再挂起等主代理裁决，见下文「超时交接与裁决通道（超时不再直接终止）」。
- **原生暂停与恢复（不带 `message` 的旧 `resume`）**：宿主提供可注册的 `agent/pre-step` waterfall 且钩子注册成功时，`delegate_control({ action: "pause", taskId | jobId })` 登记后仅在子会话下一步骤边界原地阻塞，不 kill、不重派、不打断正在执行的工具。返回 `state: "interrupting"` 且 `pending: true` 只表示等待到达边界，`state: "paused"` 才表示已暂停。不带 `message` 的 `resume` 释放暂停，`cancel` 可直接取消已暂停任务，`steer` 向同一活子会话投递新方向，均在原任务上完成、不换会话。暂停期间**沿用原有墙钟上限**（不重置、不延长）；宿主不支持或钩子未注册成功时返回 `CAPABILITY_UNAVAILABLE` 明确拒绝，不得宣称已暂停或已恢复。带 `message` + `idempotencyKey` 的 `resume` 是 stop 后的显式续作，不能与暂停恢复混用，见下文。
- **取消**：单项可用 `job_kill({ job_id })`，也可用 `delegate_control({ action: "cancel", taskId | jobId })`；整批 / 成员用 `batchId`（可加 `itemId`）。`delegate_control` 始终注册，非子代理会话（主代理 / 纯调度队长）可按需使用 `list` / `status` / `result` / `steer` / `pause` / `resume` / `cancel`，子代理会话不可见、不可执行。

> **0.16.0 迁移**：`delegate` 单发工具已移除。原 `delegate({ skill, prompt })` 请改用 `delegate_batch({ tasks: [{ skill, prompt }] })`（单元素 `tasks`）；返回值由子代理正文变为逐项 `{ status, result, error }`（后台提交为 `submitted` + 各自 `jobId`）。
>
> **0.18.0 迁移（破坏性）**：`delegate_batch` 移除 `background` 前台选项，只公开 `tasks`；旧调用里的 `background`（包括 `background: false`）会被忽略并固定后台提交，不再前台内联等待。`delegateBackground` / `delegateControl` 配置键已于 0.17.0 移除，不再读取。

1. 主会话中让模型加载 co-orchestrator 技能（skill 工具）
2. 按提示词流程：信息收集（`delegate_batch` 同批并行委派）→ co-planner 方案 → 审核 → 执行 → 验证
3. 子代理统一通过 `delegate_batch` 委派（单任务也用它，固定后台提交）；后台任务按需用完成通知 / `job_output` / `delegate_control` 查看状态、读取结果，或暂停、恢复、取消、改方向。

### DSH 共享任务（Agent Teams）

宿主提供 Agent Teams（DSH `0.4.0-rc.2` 起内置）时，CoHub 会把纯调度会话和 `delegate_batch` 派发自动接入 DSH 共享任务板。它与 CoHub 原有的 Timeline / Todo 任务面板相互独立，也不替代宿主提供的 `team_task_*` 工具。

- **自动开启 Team 模式**：CoHub 的纯调度主代理（`co-orchestrator` 以及团队预设的纯调度队长）在根会话创建、切回该预设、插件加载后扫描存量根会话，或 Agent Teams 服务就绪时补扫现存根会话时，会自动开启 Team 模式，让 `team_task_*` 工具与 `team:policy` 指引出现；子代理会话与非纯调度预设不受影响。Team 模式仍由宿主管理：用户手动关闭后，CoHub 不会因模式切换强行重开，只有再次新建会话或切换纯调度预设时才按上述规则开启。
- **派发自动登记**：`delegate_batch` 中每个通过校验、准备提交的任务会先创建一条共享任务，标题为 `[CoHub] <角色名> · <taskId>`，描述包含角色、任务 id、批次 id 与原任务书 `prompt`；内容超长按宿主上限截断。初始任务为未分配的 `pending`，不自动设置 `blocked_by` / `write_scopes`，需要时可由主代理或子代理用 `team_task_update` 维护。
- **负责人与状态同步**：子代理启动并绑定到任务后，共享任务自动改派给该子代理并进入 `in_progress`，子代理提示词末尾会附上共享任务 id 与 `team_task_get` / `team_task_update` 协作指引。委派成功结算时任务自动标记 `completed`；失败、取消或超时则释放回 `pending`，并在描述末尾追加原因（过长截断）。若任务因未完成依赖无法认领或完成，则保持 `pending` 并追加说明。任务未能提交时，刚创建的空任务会被尽力删除。
- **降级边界**：宿主没有 Agent Teams 服务、当前调用方未开启 Team 或创建失败时，`delegate_batch` 不创建共享任务，照常派发；共享任务的创建与更新属于旁路，失败只记告警，不阻塞提交和结算。

### 超时交接与裁决通道（超时不再直接终止）

**超时 ≠ 任务失败**：墙钟到期、可控失败、看门狗致命档不再直接终止子代理——运行时先向子代理发出交接请求，要求按五项交代现场：**已完成工作、当前步骤、剩余事项、文件与命令现场、后续建议**；交接完成（或确认持续无响应）后转入**挂起**（保留子会话与现场，可续接）。任务表维持 `running`，包内阶段按 `active → reporting → suspended → resuming → active` 推进；阶段只在包内台账，**不新增 action / state / 终态 / 拒绝码**（冻结契约 v1 未动）。超时回执里**没有最终结论**：按原 taskId / jobId 读取的 `result` 仍只在 `state === "completed"` 时可读。主动取消先交接再按 `cancelled` 收口，不挂起待裁决；teardown / owner 释放及父轮 abort 不等待交接窗口。下述 `continuationId` 读取的是独立续作正文，不改变原任务终态。

- **主代理自动收到现场摘要**：交接进入 `reporting`（收尾中）、`suspended`（已挂起待裁决）、`closed`（已最终停止）时，或交接受阻（`delivery-failed`）时，通知器把摘要送进任务真实 owner 会话的私有 inbox（owner 忙走 steer、空闲走 followup，来源 `cohub-handoff-notice`；不写公开 reason、不进 `background/*` 冻结事件族、不广播）。摘要含 taskId / jobId、中止原因、预算与耗时、最后业务阶段、childSessionId / runId、轮次、最近三次工具名与安全结果摘录、五项交接、partial 片段、是否可续接、**裁决截止时间与可用动作**；已脱敏：文件只留相对路径与状态，命令只留名称 / 进度 / 退出状态，不含完整参数、文件内容、凭据或内部推理。
- **终态摘要走宿主 job 的 `result` 字段**（上限约 1.8KB）；其余交接通知正文预算 4096 字节（UTF-8，含头尾）。待投通知按指数退避重试（2s 起、封顶 30s，最多 5 次、自首次失败起不超过 15 分钟）；超限后不再重试，摘要留在超限滞留区仍可读（`listExhausted` / `getExhausted`，滞留区容量上限 64 条），不会静默丢弃。
- **四种裁决**：`delegate_control({ action: "steer", taskId | jobId, handoffId, verdict, verdictText? })`——沿用 `steer` 动作加三个**可选参数**（不是新动作，不需要 `message`；三个参数都不带时走的仍是原来的普通 steer 路径）：
  - `continue`：保留原目标 + 现场摘要重派；
  - `redirect`：明确新目标与验收条件重派（**必填非空 `verdictText`**）；
  - `guide`：保留原目标 + 指导语重派（**必填非空 `verdictText`**）；
  - `stop`：停止原轮、保留有界现场，**不自动重派或启动续作**；之后如需推进，必须另行显式续作。
- **校验与回执**：`handoffId` 与 `verdict` 必须成对同时提供；`verdictText` 只能随二者一起出现（三者只传其一或只传 `verdictText` 返回 `CONFLICT`）；`verdict` 只接受 `continue` / `redirect` / `guide` / `stop`；`redirect` / `guide` 缺非空 `verdictText` 被拒；`continue` / `stop` 可省略 `verdictText`，但带非空 `verdictText` 也会被拒；`verdictText` 超过 2000 字符按上限截断（末尾 …）并在回执标注 `verdictTextTruncated: true`。成功回执含 `handoffId`、`verdict`、`verdictStatus: "claimed" | "replayed"`、`handoffStage`；`stop` 未确认停住时返回 `ok: false`（`CONFLICT`，`handoffStage: "closing"`），不冒充已停。等待裁决期间普通 steer 被拒（`TERMINAL`）；显式 `cancel` 仍按原取消语义处理并清理挂起。`status` 可读裁决元信息及已有的脱敏、有界 `handoff.partialSummary`，有可复用记录时还返回只读 `reusable`（含可用性、childSessionId、到期时间等）；缺失字段不补造，查询不会唤醒会话或延长窗口。
- **新任务接手（`continue` / `redirect` / `guide`）**：裁决只完成认领，实际重派由主代理再调一次 `delegate_batch` 并带上**可选顶层参数 `fromHandoffId`**（填原交接 id）。运行时走 takeover 预占 → 校验（裁决已认领且旧轮已确认停住，任务表 `handoffWait.stage === "resuming"`）→ 新任务真正创建成功后才绑定；重放返回既有绑定（不重复创建新任务，也不释放既有绑定）；只有明确未创建新任务时才释放预占。运行时**自动带入脱敏摘要与裁决**，无需主代理抄写交接正文；`tasks[].prompt` 只需写本段目标、范围和验收条件，不能省掉必填任务书。摘要不可得时如实标注，不能假装新会话继承了历史。旧轮未确认结束时禁止并行接手；这是受管**新任务、新子会话**路径，与下述原会话续作不同。
- **stop 后复用原会话（带 `message` 的 `resume`）**：仅在 `stop` 成功、原轮已确认停止且 `reusable` 可用时，向原 taskId / jobId 调用 `delegate_control({ action: "resume", jobId, message, idempotencyKey })`。默认复用窗口为 **600000ms**，由 `schedule.handoffReuseTtlMs` 配置；窗口内复用原 `childSessionId`，**不新建会话**。成功返回 `continuationId` 与 `pending`，只表示续作已受理、不是完成；相同请求重试应沿用同一 `idempotencyKey`，不得换键重复启动。用 `delegate_control({ action: "result", continuationId, offset: 0, limit: 4096 })` 读取独立续作正文，按 UTF-8 字节分页；原 job / task 的终态及旧 `result` 均不改写。stop 停止的是原轮，随后显式请求新一轮续作，与原轮已停止不矛盾；`fromHandoffId` 不用于这条路径。
- **可用性与权限边界**：窗口超期、进程重启或记录不可得时，必须如实报告无法复用，不承诺跨重启恢复，也不静默改建新会话。权限恢复约束以最终实现与验收为准；不能因保留了 childSessionId 就宣称原 `toolFilter`、preset 与权限边界已安全恢复，更不能把冷恢复丢失 `toolFilter` 当成已保证安全。
- **单段任务再整合**：每次接手或续作只推进一个可独立验收的小段，写清「已完成 / 证据 / 未决 / 下一步」；已确认阶段结果直接复用，整合段只处理段间依赖与冲突、汇总「结论 + path:line」，不重新全量探索。以下是调用契约示例，不代表本轮已完成生产验收。
- **二次上限**：挂起后再等**一个原墙钟预算**（默认 600000ms）作为裁决截止时间；到期仍未裁决即按原 timeout 收口、释放临时资源、只保留有界现场记录。等待裁决期间不轮询；不裁决的后果就是到期按原 timeout 收口。
- **不变的**：原 taskId / jobId 的 `result` 仍仅 `state === "completed"` 时可读（超时回执里没有最终结论），续作正文另按 `continuationId` 读取；「同一个子代理任务连续超时两次必须拆任务、不得原样重试」的判据不变；墙钟缺省仍是 600000ms；raced abort 仍需用 `git status` / `git diff` 核对落盘副作用。

按需查看状态（不是轮询；以下均为 `delegate_control` 参数）：

```json
{"action":"status","jobId":"job-example"}
```

确认 stop 成功且窗口可用后，显式提交单段续作：

```json
{"action":"resume","jobId":"job-example","message":"只完成下一段文档校对，返回证据、未决与下一步，不重跑已确认检查。","idempotencyKey":"docs-segment-2"}
```

续作完成后，用上一步实际返回的 `continuationId` 取正文（不复用旧 job 的结果入口，也不轮询等待）：

```json
{"action":"result","continuationId":"cont-example","offset":0,"limit":4096}
```

### 设置页（「CoHub 代理」）

**DSH 0.2 起**：本插件**注册独立的设置页**「设置 → CoHub 代理」——客户端模块
（`src/client/index.js`）向 `settings.section` slot 注册一个 section（`order: 12`，插在
「模型」10 与「插件」15 之间）。页面分「团队」「角色」「多模型共识」三个 tab（默认落在「团队」）：

- **团队**：查看、新增、修改或删除团队（成员、队长、说明等）；这里的保存只写 `teams`。
- **角色**：角色库分内置角色与自定义角色。自定义角色可新建、按模板填充并编辑名称 / 职责 / 提示词 / 类型 / 档位 / 绑定工具；内置角色只读展示目录，可点「编辑」修改字段级覆盖，或「以此模板新建」一条自定义角色。
- **多模型共识**：配置 `council_session` 使用的 councillors（名称、供应商、模型、可选推理强度、可选提示词）。可添加或移除多行；名称、供应商、模型必填，去掉首尾空白后名称不能重复；切换供应商会清空模型与推理强度，切换模型时按模型目录校正强度；推理强度可选，默认「不覆盖（使用模型默认）」，档位来自所选模型目录，模型不支持强度时档位禁用并提示；已保存但当前模型目录里没有的供应商或模型会保留回显。保存写入 `Config.councillors` 并立即热生效，无需重启。0 个 councillor 时 `council_session` 仍注册，但调用会报错并指向本页；1 个时只调用该模型，页面显示警告且不构成多模型共识；至少 2 个才并行调用。`co-council` 角色卡详情提供跳转到本 tab 的入口。
- **运行模型**：每个角色卡展开（查看详情）或处于编辑态时显示「运行模型」区——供应商下拉 + 模型下拉（可降级手填）、推理强度分段按钮（默认跟随会话）、最大输出数字输入框。「重置本角色模型」只清空该角色的模型草稿。模型配置写的是 `Config.skills` 中按角色名的一条路由，**是独立草稿**。
- **四条保存路径互不替代**：
  - 内置角色编辑区的「保存覆盖」只提交 `roleOverrides`；「还原内置默认」立即清除该角色的覆盖字段（不动模型草稿）。
  - 自定义角色区的「保存自定义角色」只提交 `customRoles`；「放弃自定义角色修改」只丢弃这部分草稿。
  - 页面底部「运行模型配置」区的「保存模型路由」只提交 `Config.skills`；「放弃模型修改」只丢弃模型草稿。模型区里的改动**不会**被「保存覆盖」或「保存自定义角色」顺带提交。
  - 「多模型共识」区的「保存 councillors」只提交 `Config.councillors`；「放弃修改」只丢弃 councillors 草稿。保存冲突（revision 过期）时拒绝覆盖，需先丢弃或重新读取后再改。

页面通过 `configForms` 读写 Config 的 volatile 字段（走 `mutate` 提交，携带读取时的
revision 做冲突栅栏），因此保存后约 1 秒内生效，无需重启。`reasoningEffort` 可在角色卡的运行模型区或 councillor 行的推理强度控件中用分段按钮选择，档位来自模型目录，留空（默认）表示不覆盖；技能路由的可填档位见上文
[按代理配置推理强度](#按代理配置推理强度reasoningeffort)，councillor 的可选值由该 councillor 的 provider+model 决定。

`npm run test:client`（`test/client-runtime-0.2.ts`）覆盖该页的渲染契约、写回契约与原生恢复开关的异步时序（先 `loading` 后 `ready`、describe 失败/重试、开关反复切换、卸载清理）：
`value=""` 继承占位项、目录加载中/失败降级手填、已存值不可用时 disabled 回显、只读连接、
revision 冲突拒绝保存、只写显式配置的代理、councillors 增删改与推理强度目录降级等。

生效链路：Config 的 `skills`、`councillors` 等字段标为 `.volatile()`。配置经本页 `mutate` 写入 profile patch 后，
由 Loader 以 `loader/volatile-update` 提交到运行中的同一 Volatile 引用（无需重挂载）；
插件每次 `delegate_batch` / `council_session` 工具 execute 时 `get()` 当前快照，因此下一次工具调用即见更新，正在执行的一次使用起始快照。
`test/host-integration.ts` 用真实 Loader + `SettingsForms.describe()` 验证了 volatile 字段的投影与提交链路（含提交后 describe 的 value 与 `config.get()` 一致）。
**不要把「volatile」理解为每个字段都会自动出现在官方设置页**：官方表单只投影它支持的 schema 形状；`nativeTakeover` 三个键在 CoHub 设置页和官方表单中都不渲染，必须按下节在 profile 模板里显式配置。

## 配置（profile 的 cordis.patch.yml，按行 id "cohub" 覆盖）

最小配置（多模型共识默认未配置）：

```yaml
- id: cohub
  name: 'dsh-cohub'
  config:
    councillors: []          # 多模型共识：默认空；推荐在设置页「CoHub 代理 → 多模型共识」配置并热生效；
                             # 为空时 council_session 仍注册，调用会提示先到设置页配置
    councilTimeoutMs: 180000
    skills: []               # delegate_batch 委派路由（DSH 0.2 起由设置页按 profile entry id 投影此 volatile 字段，实时生效）
                             # 每条路由可配 provider/model/maxTokens/reasoningEffort，见下节「skills 字段」
    customRoles: []          # 用户自定义团队角色（内置角色之外）。默认 [] = 只用内置角色；
                             # volatile：设置页可改、热生效。每项字段：
                             #   name / description / prompt 必填（name 为 kebab-case，不得与内置角色重名）；
                             #   tools 可选，工具插件 id 数组（默认 []，如 [tool-fs, tool-web]），优先于 tier；
                             #   tier 可选，快捷组合/展示用（ro|ro-net|rw|rw-shell|cordis），
                             #     tools 非空时以 tools 为准，tools 与 tier 都空 = 窄权限组合（可写文件、无 shell）；
                             #   kind 可选，角色类型 lead|member（缺省 member，老配置不写按队员处理）：
                             #     lead=队长（可被 teams[].lead 指定为主代理），member=队员（只能被派发）。
                             # 内置角色的类型（roles.ts 的 BUILTIN_ROLE_KINDS）：co-orchestrator 与
                             # co-team-lead 是 lead，其余内置角色全是 member。
                             # 角色专属模型不在此配，而在 skills 路由里按角色名覆盖 provider/model 等。
                             # 重名检查与工具 id 存在性检查在运行时注册逻辑中进行。
    roleOverrides: []        # 内置角色的字段级覆盖（内置 18 个：co-orchestrator + 17 个专职代理）。
                             # 默认 [] = 全部沿用内置（行为与旧版逐字一致）；volatile：设置页可改、热生效。
                             # 每项字段（name 必填，其余全部可选，留空即沿用内置）：
                             #   name        内置角色名（精确匹配，如 co-fixer）；不在内置表 → 忽略 + 日志，不报错
                             #   prompt      覆盖 brief / 正文（主代理看到的 brief 与子代理收到的 content 同源）
                             #   description 覆盖职责描述（技能目录 + 团队 persona 的成员清单）
                             #   tier        覆盖档位（ro|ro-net|rw|rw-shell|cordis）
                             #   tools       覆盖工具集（工具插件 id 数组；留空沿用档位推导）
                             # 优先级（同名时）：customRoles > roleOverrides > 内置默认。
                             # 想「新增角色」用 customRoles；只改内置角色的话术 / 档位 / 工具用本字段。
    teams: []                # 团队（角色池编组）：把内置角色与 customRoles 按用途分组，
                             # 每个团队映射为一个 DSH Agent 预设（团队切换在 DSH 的 Agent 预设里选择）。
                             # volatile：设置页可改、热生效。每项 id（kebab-case）/ name（非空）/
                             # members（角色名数组，至少 1 个，取自内置角色或 customRoles 的 name）必填，
                             # description 可选；「成员必须真实存在」「id 不得重复」由运行时校验。
                             # lead（可选）：队长角色名，必须在本团队成员内；空 = 默认 co-orchestrator。
                             # presetId（可选）：该团队注册成的 Agent 预设 id；省略 = cohub-team-<id>。
    activeTeam: ""           # 已废弃：团队切换改为在 DSH 的 Agent 预设里选择；该字段仅作旧配置兼容，
                             # 不再参与派发判定。volatile（保留仅为兼容旧配置）。
```

**配置 council**：推荐在设置页「设置 → CoHub 代理 → 多模型共识」添加至少两个 councillor
（名称、供应商、模型、可选推理强度、可选提示词），保存后立即生效，无需重启。也可以在 profile 的
`cordis.patch.yml` 写初始值（下方示例）；`councillors` 是 volatile 字段，YAML 只是组合层初始值。
`council_session` 工具始终注册：0 个 councillor 时调用报错并提示到设置页配置；1 个时只调用该模型并在页面警告，
不构成多模型共识；至少 2 个才并行调用多个 councillor。

```yaml
- id: cohub
  name: 'dsh-cohub'
  config:
    councillors:
      - { name: expert1, provider: deepseek-official, model: deepseek-v4-flash }
      - { name: expert2, provider: pi-ai, model: pi-ai-large }
      - { name: expert3, provider: deepseek-official, model: deepseek-v4-pro, reasoningEffort: high, prompt: 你是首席架构师，先列风险再给结论 }
```

councillor 的 `reasoningEffort` 可选：留空表示不覆盖、按模型默认；合法档位由该 councillor 的 provider+model 在模型目录中的 `models[].reasoning.efforts[].id` 决定，直接透传为 `AgentOptions.reasoningEffort`。设置页只展示目录可用档位，模型不支持时禁用档位并提示；YAML 中写错档位时，该 councillor 调用会失败，其余 councillor 仍照常汇总，失败原因会显示在结果中。

**完整配置**（cordis.patch.yml 第 18 行起所有注释块都是可选 profile 覆盖）：

```yaml
- id: cohub
  name: 'dsh-cohub'
  config:
    # delegateEnvContract：环境契约注入（默认开）。部署已知环境可覆盖 text 跳过探测：
    delegateEnvContract: { enabled: true }
    # delegateRetry：中止/失败自动重试。默认不重试（保持现状）。
    # 停滞检测：默认关闭（enabled=false），启用后在 spawn 子代理时挂 StallWatchdog，
    # 按 session/event 在线估计 S1-S4 信号并提前中止（复用 delegateRetry 重试预算）。
    delegateRetry:
      maxRetries: 2
      retryDelayMs: 1500
      retryableReasons: ["aborted"]
      stall:
        enabled: true
        consecutiveErrors: 3      # S1 连续同类错误阈值
        idleMs: 600000            # S2 无结果空转毫秒（10 分钟）
        reasoningWithoutAction: 50 # S3 纯推理无动作阈值
        loopCount: 3              # S4 同工具名 + 同参数重复次数
        graceMs: 30000            # 宽限窗口
        recoverable: true         # 触发后按 retryableReasons 判定
    # 环境契约持久化：默认 auto（无缓存时行为不变）。
    # 累计同一归一化签名达 confirmCount 次后写入 dshHomePath("cohub","env-signatures.json")。
    envSignatures:
      use: auto                  # auto / off / manual
      ttlMs: 604800000           # 7 天
      confirmCount: 2
    # 调度参数：通过 systemPrompt.section 注入实际生效值（cohub:schedule），子代理可见。
    # 单批并行数量不设上限，每批规模由依赖拓扑与写冲突决定。
    # ⚠️ useJobTracking 与 adaptiveBatch 已于 2026-09-03 移除（声明了但代码不读的死参数），不要再配。
    schedule:
      wallClockBudgetMs: 600000   # 墙钟预算（缺省 600000ms = 10 分钟）
```

完整字段含义与缺省见 [`cordis.patch.yml`](cordis.patch.yml) 顶部注释块。

### 后台控制面与原生接管开关

`delegate_control` 与后台委派是固定能力，**没有开关**：`delegate_control` 始终注册，非子代理会话（主代理 / 纯调度队长）默认可见并可调用；子代理会话始终不可见、不可执行（按调用方角色 / 会话判定，与配置无关）。`delegate_batch` 公开必填 `tasks`，交接新任务接手还可带顶层 `fromHandoffId`，每个合法 task 各自后台提交，不受配置控制；旧 `background` 参数（含 `false`）被忽略，不再有前台内联模式。原 `delegateBackground` / `delegateControl` 配置键已于 0.17.0 移除，配置里残留的旧键不再读取（不报错、不生效）。

`nativeTakeover` 的三个键默认均为 `false`，使用 DSH 原生提醒、手动 `/compact` 与 jobs 结果视图。将某一键显式设为 `true` 可启用对应的 CoHub 入口。默认配置如下。

```yaml
- id: cohub
  name: 'dsh-cohub'
  config:
    # 原生接管（入口瘦身）：三个键默认 false = 由 DSH 原生能力接管；
    # 显式置 true 才恢复 cohub 旧入口（严格 === true，字符串 "true" / 1 不算）。
    nativeTakeover:
      todoReminder: false     # true = 恢复 cohub 自有提醒（todo-gate 收尾闸门 + todo-nudge 委派后提醒）
      compactConfirm: false   # true = 启用 CoHub 会话标题栏的上下文整理入口
      jobOutputView: false    # true = 恢复 cohub job_output 自定义结果视图（不遮蔽原生 jobs 展示）
```

`delegate_control`（`list` / `status` / `result` / `steer` / `pause` / `resume` / `cancel`，含整批与成员取消，owner 校验；`result` 按 `taskId` / `jobId` 读已完成受管任务的最终文本，或按 `continuationId` 读独立续作正文，UTF-8 字节分页）不再有 `delegateControl` 键：非子代理会话默认可用。`pause` / **不带 `message` 的 `resume`** 仅在宿主提供可注册的 `agent/pre-step` waterfall 且钩子注册成功时启用：在下一步骤边界原地暂停同一活子会话，不 kill、不重派；`state: "interrupting"` 且 `pending: true` 只表示等待到达边界，`state: "paused"` 才表示已暂停；该形态的 `resume` / `cancel` / `steer` 作用于同一任务，暂停沿用原墙钟上限（不重置、不延长）。宿主不支持或钩子未注册成功时返回 `CAPABILITY_UNAVAILABLE`。**带 `message` + `idempotencyKey` 的 `resume`** 是 stop 成功后窗口内复用原会话的新一轮续作，前置条件及独立结果见上文交接章节，不能借此绕过暂停能力门控。`delegateBackground` 键同样已移除：单任务与批量一律异步后台提交；旧 `background`（含 `false`）被忽略，不再有前台内联模式。

`steer` 的三个**可选参数** `handoffId` / `verdict` / `verdictText` 承载超时挂起后的主代理裁决（动作列表仍是上面 7 个，不新增动作）：`handoffId` 与 `verdict` 必须成对，`verdict` 只接受 `continue` / `redirect` / `guide` / `stop`；`redirect` / `guide` 必须带非空 `verdictText`，`continue` / `stop` 带非空 `verdictText` 会被拒；`verdictText` 超 2000 字符截断并标注 `verdictTextTruncated: true`。三者都不带时走原来的普通 steer 路径（向同一活子会话投递 `message`）。`delegate_batch` 的可选顶层参数 `fromHandoffId` 用于 `continue` / `redirect` / `guide` 裁决后以新任务接手，运行时自动带入摘要和裁决，无需手抄。stop 不自动重派；显式原会话续作另走带 `message` + `idempotencyKey` 的 `resume`。完整流程与校验见上文「超时交接与裁决通道（超时不再直接终止）」。

三个 `nativeTakeover` 键都声明为 `volatile`，但**生效时机各不相同**，不要一概当成「设置页改完立刻热生效」：

| 键 | 默认 | 恢复后的行为 | 何时读取 / 如何生效 |
| --- | --- | --- | --- |
| `todoReminder` | `false` | 恢复 CoHub 的 `todo-nudge` 委派返回提醒与 `todo-gate` 收尾闸门；`false` 由原生提醒接管 | 服务端在每次 turn-stopping 与派发返回时经 `resolveNativeTakeover` 现读；宿主推送新 volatile 值后，下一次事件即生效，无需重载插件 |
| `compactConfirm` | `false` | 启用 CoHub 会话标题栏的「上下文整理」，可查看压力、手动整理或准备交接稿 | 服务端每次调用都读取当前开关。客户端在收到 `configForms` 就绪快照且键值为 `true` 时显示标题栏入口 |
| `jobOutputView` | `false` | 恢复 CoHub 的 `job_output` 自定义 Markdown 结果视图（摘要 / 变更 / 验证 / 显示原文）；`false` 使用原生 jobs 展示 | 纯客户端开关：客户端订阅 `configForms` 快照，配置就绪或键值变化时自动挂载 / 卸载对应入口，无需重启插件本身；快照未就绪、`unavailable` 或键值非严格 `true` 都按停用。若只改了 profile 文件，仍需重载 CoHub 插件行并刷新页面让新配置到达客户端 |

三个键在 CoHub 设置页与官方表单中均不渲染；请在 profile 的 `cordis.patch.yml`（或等价的 volatile 配置源）的 `cohub.config.nativeTakeover` 下显式配置，模板与逐项说明见本包 [`cordis.patch.yml`](./cordis.patch.yml)。

> 生效时机差异：`todoReminder` 与 `compactConfirm` 的服务端均在事件 / 调用时现读 volatile 值，`jobOutputView` 为纯客户端开关。若绕过 volatile 推送直接修改 profile 文件，已加载的插件不会自动应用新值：请重载 CoHub 插件行并刷新页面，让新配置同时到达服务端和客户端。

**后台通知仅台账**：`cohubBackgroundNotices`（`createBackgroundNoticeRelay`）只对 `background/*` 终态做去重入账，**不发送任何展示通知**——插件内没有传 `deliver`，也没有 `on()` 订阅方；完成通知与结果展示由宿主原生 jobs 负责。`delegate_batch` 的提交回执与提示词只引导按 DSH 完成通知取结果，被裁剪的已完成受管结果用 `delegate_control({ action: "result" })` 分页读回。该服务暴露只读查询（`stats` / `getNotice` / `hasNotified`）供外部插件注入后自行消费，不要当作已接线的通知管道。

**私有交接通知另走 owner 私有 inbox**：`cohubBackgroundHandoffNotices`（`createBackgroundHandoffNotifier`）是独立于上述公开台账的服务，只把超时交接的摘要（`reporting` / `delivery-failed` / `suspended` / `closed`）经 `deliverBackgroundHandoffNotice` 投递给任务真实 owner 会话（owner 忙走 steer、空闲走 followup，来源 `cohub-handoff-notice`），不写公开 reason、不进 `background/*` 冻结事件族、不广播；待投失败按指数退避重试（最多 5 次 / 15 分钟），超限后摘要留在滞留区仍可读。两者互不影响：公开终态台账仍只入账、不发送任何展示通知。

### 按代理配置推理强度（reasoningEffort）

每条 skill 路由可写的字段：`name`（必填）、`provider`、`model`、`maxTokens`、`reasoningEffort`。

> 多模型共识的 councillors 也支持可选的 `reasoningEffort`（见上文「配置 council」）；该字段透传给 councillor 子代理的 `AgentOptions`，留空不覆盖，档位同样由所选 provider+model 的模型目录决定。

`reasoningEffort` 直接转发为 DSH 的 `AgentOptions.reasoningEffort`（`ReasoningEffortId`，
adapter 拥有的**不透明字符串**——`dsh-llm` 的 `brand.ts` 明确 "no validation is performed"，
所以本插件用 `z.string()` 而不是写死 `low/medium/high` 枚举，避免把别的 provider 的档位拒之门外）：

```yaml
skills:
  - { name: co-oracle,   provider: deepseek-official, model: deepseek-v4-pro, reasoningEffort: high }
  - { name: co-explorer, reasoningEffort: low }   # 只降档：provider/model 仍继承父会话
```

语义（依据官方 `@deepseek-ai/dsh-subagent` 的 `resolveChildAgentOptions`）：

| 配置 | 子代理实际模型/强度 |
| --- | --- |
| 都不配 | 完全继承父会话（provider/model/强度） |
| 只配 `provider`+`model` | 用该模型；**继承的强度会被清掉**，改用该模型的 `defaultEffort` |
| `provider`+`model`+`reasoningEffort` | 用该模型 + 指定强度（显式值覆盖继承值） |
| **只配 `reasoningEffort`** | provider/model 仍继承父会话，只覆盖推理强度 |
| `provider` 当前不可用 | 完全继承（强度一并忽略，并打印告警） |

- 合法档位 = 该 provider+model 在模型目录里暴露的 `models[].reasoning.efforts[].id`
  （`ctx.remote.session.modelCatalog()` / `ctx.llm.resolveModelInfo()` 同源）。
- 配了模型不支持的档位：DSH 会在发出请求前直接抛 `UNSUPPORTED_REASONING_EFFORT`（不做
  clamp/alias）。本插件因此在**provider+model 都确定**时先用 `resolveModelInfo` 预校验：
  不支持则丢弃该强度并告警（委派照常进行，按模型默认档跑）；查询不可用/抛错时放行不拦截。
- 空串与纯空白视为「未配置」；在角色卡运行模型区点选「默认」会清空该字段。
- 本字段可选、无默认值：不配置时解析结果不含该键，设置页也不会把默认档写回每条路由。

### 子代理交付文件（.cohub/deliverables）

每个子代理任务都有一个**固定交付文件**，由运行时在任务结束时**自动写出**（不依赖提示词要求、也不依赖子代理自觉落盘）：

- **路径**：`<workspace>/.cohub/deliverables/<taskId>#<attempt>.md`（`taskId` 做路径消毒、防穿越；`attempt` 为第几次尝试，避免同任务重试相互覆盖）。工作区不可写时会降级到 `$DSH_HOME/cohub/deliverables/` 下同名文件并在字段里标 `degraded:true`——**以返回的 `path` 绝对路径为准**。
- **写入时机**：子代理 run 结束（completed / max-tokens / failed / 取消 / 超时）时由运行时代码写出，写入失败**不阻断**任务终态（字段 `exists:false`，可能带 `degraded` / `error`）。
- **长内容分片写（0.31.5，从源头避免单次输出打满 maxTokens）**：`delegate` / `delegate_batch` 在任务书末尾注入「固定交付文件与分段写入协议」——预计内容 **>3000 字符**时，子代理不要一次性在最终回复输出全文、也不要一次 `write` 整篇：先列目录，再分次写同目录分片 `<消毒 taskId>#<attempt>.part-01.md`、`-02.md`…（编号两位以上递增、按数字排序，每片 **≤2000 字符左右**、每片一节），全部写完后最终回复只给 **≤10 行摘要 + 关键结论 + 交付文件路径**。运行时收尾（成功 / max-tokens / 失败出口）用 `collectDeliverableParts` 收集分片：**有分片时交付文件正文 = 分片拼接文本**（分隔符 `\n\n`，逐片原样不裁剪，不被最终回复摘要覆盖），**无分片才用最终回复全文**；取消/超时/启动失败等兜底出口同样优先已有分片，且 `keepIfExists` 保证不覆盖已存在的交付文件。子代理直接按协议书写分片即可，分片文件与交付文件同目录、同前缀，父代理仍只读 `deliverable.path` 指向的交付文件。
- **文件头部字段**：`taskId` / `skill` / `attempt` / `stopReason` / `truncated` / `status` / `writtenAt` / `promptDigest`；头部之后是**未裁剪的完整正文**（展示层裁剪只发生在回传给父会话的文本里，交付文件始终是全文；有分片时为分片拼接文本）。
- **三处结构化字段**：`delegate_batch` 回执、任务完成通知、`delegate_control({ action: "result" })` 的返回里都有 `deliverable` 字段（`{ path, bytes, exists }`，`result` 另可带 `stopReason` / `degraded` / `error`）。该字段来自任务记录、不做文本裁剪，也不进 `result` 的分页字节 / `nextOffset`。
- **父代理怎么用**：以回执里的 `deliverable.path` 为准**直接读交付文件**（有读工具的代理直接 read——纯调度主代理同样挂只读 `read`，可直接读该路径，也可交给 co-explorer 读），不要依赖回执正文里的复述，也不需要子代理「把路径写在正文里」——提示词只是补充，机制上路径由运行时给出。
- **保留策略**：交付文件**默认不自动删除**（`fileRetention` 只清理 `os.tmpdir()` 下的 spill 临时文件，不碰工作区交付物），可随时手动清理 `.cohub/deliverables/`。`.cohub/` 已列入 `.gitignore`，不入库。

### 中间文件清理（fileRetention）

CoHub 的中间文件（子代理结果/后台任务全文的 spill 落盘）由宿主 `spillStore`
（`@deepseek-ai/dsh-spill-local`）写到 `${os.tmpdir()}/dsh-spill-XXXXXX/session-<hash>/<file>`。
宿主自己的 `cleanupPeriodDays` 只在宿主启动时扫一次，长期不重启会持续累积；本插件因此在挂载期间
自带一份周期清理（`src/spill-gc.ts`），**默认开启、无需配置**：

- **启动时立即清理一次**，之后每 **6 小时**一次（定时器 `timer.unref()`，不阻止宿主进程退出；插件卸载时停定时器并等待在飞清理结束）。
- **TTL 7 天**：`lastUsed = max(mtime, atime)` 早于 now − 7×86400s 的普通文件删除；新鲜文件（含**刚被读过**的）保留。
- **总量 512MB 上限**：TTL 删除后剩余总量仍超过 512MB 时，按 mtime **最旧优先**逐个删到 ≤ 上限；但只淘汰**超过 60 分钟没动过**（mtime 早于 now − 60 分钟）的文件——还超限就保留并 warn 一行，等下一轮到点再删（不会删掉刚写的 spill）。
- **删空目录**：删空的 `session-<12hex>` 子目录与空 spill root 一并 `rmdir`（非空目录、符号链接一律不动）。

**安全边界**：只扫 `os.tmpdir()` 下名称**严格匹配宿主 mkdtemp 形状** `dsh-spill-[A-Za-z0-9]{6}` 的目录，以及宿主
`spillStore` 暴露的 `root`（自定义 spill 根，经安全校验：非空绝对路径、不是 `/`、不是 homedir / cwd 的祖先）；
每个根**只处理 `<root>/session-[0-9a-f]{12}/<直接子文件>`**（深度 ≤ 2，不递归子目录）；根与 session 目录做
宿主同款信任判定（当前用户所有且组/其他人不可写，Windows 放行），拒绝符号链接 root；只用 `lstat` 判定、
**不跟随符号链接**；只回收普通文件。
**工作区交付物（如 `.plan-mode/`、任务产物、代码仓库）不在扫描范围内，永不受影响**；
目录不存在 / 权限错误 / 并发删除全部吞掉并告警，绝不抛异常拖垮宿主。
宿主 `spillStore` 未挂载（没有活跃 spill root）时**直接跳过并只 warn 一次，绝不退回去扫 `os.tmpdir()`**。

> **提醒**：受管 result 引用的 spill 文件是**临时文件**，按 `retentionDays` 自动清理；需要长期保存的内容请
> 另存到工作区交付物里，**不要把 locator 当长期链接**。

配置（`Config.fileRetention`，非 volatile：改后重载 CoHub 插件行生效；schema 是默认值的唯一来源）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关；`false` = 完全不清理（不建定时器、不碰文件系统） |
| `retentionDays` | `7` | 保留天数（0–365，超范围加载期报错）：`lastUsed` 早于 N 天的文件删除；`0` = 不按 TTL 删除（只按总量上限淘汰） |
| `maxTotalBytes` | `536870912`（512MB） | spill 目录总量上限（≥0）：超限时按 mtime 最旧逐个删到 ≤ 上限（只淘汰超过 60 分钟没动过的）；`0` = 不设上限 |
| `intervalHours` | `6` | 清理间隔（小时，1–168，超范围加载期报错）：启动时先跑一次，之后每 N 小时一次 |

关闭清理（或调整参数）——写在 profile 的 `cordis.patch.yml` 的 `cohub.config` 下：

```yaml
- id: cohub
  name: 'dsh-cohub'
  config:
    fileRetention:
      enabled: false            # 关闭自动清理
      # retentionDays: 7
      # maxTotalBytes: 536870912
      # intervalHours: 6
```

每次清理完成记一条 info 日志：`[cohub file-retention] 清理完成：删除 N 个文件，释放 X 字节，保留 Y 字节，
清理空目录 Z 个，耗时 T ms`；单次清理失败只 warn（`[cohub file-retention] …`）不影响宿主。
单测见 `test/spill-gc.ts`（`node --no-warnings test/spill-gc.ts`）。

### Graphify 代码图（可选，默认关闭）

把代码库建成可查询的图，让子代理先按语义定位入口再读文件，而不是从头 grep。**默认关闭**（`enabled: false`）——关闭时不 spawn 子进程、不建图、不 watch、不装依赖，行为与未接入时逐字一致。

**前置（本机自备，插件不代装）**：Python 包 `graphifyy==0.9.123`（已在 Python 3.12 上实测可用），装出来的可执行文件叫 `graphify`——它是 **Python CLI，不是 npm 包**。

**启用**（profile 的 `cordis.patch.yml`，`cohub` 行内）：

```yaml
graphify:
  enabled: true
  cli: graphify        # 默认值；装在非 PATH 目录时填绝对路径
```

**工具与权限**（按子代理 preset 分发，主代理与 lead 两个工具都拿不到）：

| 子代理档位 | `cohub_graph_query` | `cohub_graph_refresh` |
|---|---|---|
| `ro` / `ro-net`（readonly、readonly-net；窄权限档：可写文件、无 shell） | ✓ | — |
| `rw` / `rw-shell` / `cordis`（write、write-shell、cohub-cordis） | ✓ | ✓ |

- **缺图不必人工建**：`query` 发现确实没有图时，会在授权范围内自动跑一次 AST 首次建图（`extract --code-only --no-cluster --max-workers 1`：单 worker、不做 community 聚类），**同一 workspace 的并发请求共用这一次首建并一起等待**；首建失败 / 超时 / 查询无结果再回退 `grep` / `read`，不阻塞任务。
- **已有图不会每次查询重建**：集成**不装 watch、不装 git hooks**，也**不跑文档多模态 LLM**，所以图不会自动跟着源码走——源码确实变化、需要新事实时由**写类角色显式 `refresh`**（有图走增量 `update`，无图才首建）。「图存在」不等于「内容最新」。
- **查询默认不限制并发**：`query` 不设全局并发闸门，多个子代理可以同时查；只有建图/刷新受控——同一条 query 触发的首建合并等待，`refresh` 之间互斥（同工程串行、不同工程排队），避免把机器打满。
- 查询带遍历预算与输出字符上限（`budget` 缺省 800、上限 100000，超出由 CLI 标 TRUNCATED）；查询失败一律回退 grep / read。
- 图按 `git rev-parse --show-toplevel` 归一后的工程根共享，同一仓库的多个子代理/会话读同一份图（结果里 `coalesced=true` 表示复用了同一次建图）——**不要为每个子代理各建一次图**。

**角色建议与使用策略**（仅 `enabled: true` 时注入；关闭时子代理 prompt 与未接入时逐字节一致）：

| 角色 | 是否注入 | 能力与口径 |
|---|---|---|
| `co-explorer` / `co-oracle` / `co-planner`（窄权限档，可写文件、无 shell） | ✓ 短提示 | 仅 `cohub_graph_query`；不手动 refresh，缺图首建由插件侧授权完成（query 可触发已授权初始化） |
| `co-fixer` / `co-designer` / `co-cordis`（读写） | ✓ 短提示 | query + refresh；仅源码确实变化、需要新事实时才显式 refresh |
| `co-orchestrator` / `co-team-lead` | — | 纯调度不查图（需要图事实请委派子代理） |
| `co-rule-*` / `co-librarian` / `co-observer` | — | 读规则文件 / 外部研究 / 视觉观察，不查代码图 |

- 上表是**内置默认档位**；若 `roleOverrides` / `customRoles` 改了某角色档位，提示按**委派实际最终档位**（`ResolvedRole.tier`）生成——把写类覆盖成 `ro` 后不会再提示 refresh。档位未知时宁可不注入。
- 提示是**一段集中短文案**（当前实测写类 209 字符、只读 222 字符，都落在 180–260 字口径内），由 `src/graphify-guidance.ts` 生成；单任务与批发（同一个 `delegate_batch`）都经 `buildDelegatePrompt` 注入（同一拼接点），不存在按角色维护的第二份模板。
- 策略口径是「**优先**用 query 拿小结果」，不是「所有任务都先查图 / 读整图」——后者反而更费 token：已知文件的精确行内容直接 `read`；图命中**不等于**源码最新或完整；索引缺失 / 未建图 / 过期 / 无结果时用 `grep` / `read` 回退。
- 工具权限仍由子代理 preset 决定（见上表档位），提示本身不扩大任何权限。
- 实测口径：本仓真实 887 个代码文件首次建图 107.6 秒——**只代表这一仓样本**，换仓库规模不同；**尚无 CPU 占用率与 token 节省的对照实测**，这两个数不要当性能宣传。
- 交付验证在隔离构建里跑：全量 `npm run build` 会重新生成 `src/skills.ts`、`src/client/role-catalog.data.js` 等既有生成物，覆盖掉当前未入库的修改，因此不需要你为此执行额外命令。

## 升级与卸载

### 升级

- 通过插件市场/安装命令升级：`dsh plugin add dsh-cohub@latest`；离线环境按 profile 的 `package.json` 改版本号后重装。
- 升级后重启 DSH。preset 内容有变化时，**老会话不会自动生效**——preset 在会话首个 turn 后锁定，需新建会话。

### 卸载

1. 从 profile 的 `cordis.patch.yml` 移除 `cohub` 那一行（或其 `plugins:` 项），或执行 `dsh plugin remove dsh-cohub`。
2. 删除 `~/.dsh/.agent-presets/` 下的 `co-orchestrator`、`cohub-cordis`、`cohub-subagent-readonly`、`cohub-subagent-write` 目录（若存在）。
3. 重启 DSH。技能与设置页区块应随之消失。

### 排查入口

- 设置页「设置 → CoHub 代理」的「角色」tab 底部可确认模型路由草稿与保存状态；「多模型共识」tab 可确认 councillors 草稿、校验错误与保存状态。已保存的路由以配置和实际委派回执为准。
- 行为异常时先确认宿主 DSH 版本（见「快速开始 → 前置条件」），再查看会话日志定位委派链路。

## 兼容性

宿主版本要求见「快速开始 → 前置条件」。`@deepseek-ai/cordis` 和 `@deepseek-ai/schemastery` 的 peer 范围分别为 `^4.1.0 || 4.2.2-alpha.3 || ^4.3.0 || ^4.3.1-alpha.1` 和 `^3.19.0 || 3.20.2-alpha.3 || ^3.21.0 || ^3.21.1-alpha.1`（各自保留原范围与所列精确 alpha 版本，并额外接受 DSH `0.4.0-rc.2` 随附的 `cordis@4.3.0` / `schemastery@3.21.0`，以及 DSH `0.4.1-alpha.1` 随附的 `cordis@4.3.1-alpha.2` / `schemastery@3.21.1-alpha.2`）。
本地测试依赖固定在 DSH `0.2.2-rc.1`。另用隔离的 DSH `0.3.0-rc.2` 实例验证预设和设置页；固定测试基座不代表 `0.4.0-alpha.1` / `0.4.0-rc.1` / `0.4.0-rc.2` / `0.4.1-alpha.1` 与后续 `0.4.x` 已由本地 devDependencies 覆盖，0.4 适配须用下面的真实 SDK 门禁单独校验；真实 SDK 门禁已在 `0.4.0-rc.2` 与 `0.4.1-alpha.1` 上运行并通过（各 88 通过 / 0 失败）。
Agent Teams 共享任务通过可选服务探测接入，不新增 peer 依赖；宿主缺少 `agentTeams` 服务（`@deepseek-ai/dsh-agent-team`）时自动降级为不创建共享任务，CoHub 原有派发与提示词保持不变。
注册 Graphify 工具时，新版宿主通过 `tools.include` 按代理筛选，旧版通过 `tools.register` 的 `when` 筛选。

- **0.1 的 settings namespace 机制已移除**：`installSettingsSection` / `settingsNamespace` 在
  dsh-settings 0.2 已删除。本插件不再注册 `cohub` namespace，改为 Config 的三个动态字段标
  `.volatile()`（见上节）。`settings.yaml` 的 `cohub.*` 段**不会被自动迁移**（旧 importer 是否
  支持自定义 namespace 未证实，明确不触发），请通过设置页或 `cordis.patch.yml` 重新配置。
- **不兼容 DSH 0.1**：宿主版本要求见「快速开始 → 前置条件」（0.1 宿主上 npm 会拒绝 peer 冲突，属预期行为）。
  同理，**0.2.0 / 0.2.1 及全部 `0.2.2-*` 早期 rc 也已不在支持范围**——peer 下限是 `0.2.2-rc.1`，低于它一律按 peer 冲突拒绝。
- **验证入口**：`npm run test:runtime`（`test/runtime-0.2.ts`，真实 schemastery/Volatile/defineTool
  契约 + 真实 cordis 挂载，离线 stub 子代理）、`npm run test:host`（`test/host-integration.ts`，
  真实 Loader + entry.update volatile 提交 + SettingsForms.describe 投影 + 真实 subagents 服务
  （正常/失败/capability/pre-aborted/运行中取消 + delegate 取消链） +
  app-boot preflight 官方 helper）、`npm run typecheck:0.2`
  （`test/types/runtime-0.2.ts`，strict 编译检查公共边界与真实 DSH 0.2 导出）。完整宿主链路
  （真实 spawn/fork transport 的进程内实现、真实 LLM provider、preset 树真实挂载）由宿主集成验证覆盖，
  单测不冒称完全覆盖。
- **continuable 子代理冷恢复后回到父 preset 全量工具**：`toolFilter` 不进 subagent descriptor，冷恢复（进程重启后接续）时子代理回到父 preset 的完整工具面。因此**工具隔离主要靠 `agentPreset` 承担**（`cohub-subagent-readonly` / `cohub-subagent-write`），不要把 `toolFilter` 当作安全边界。

### 真实 SDK 兼容门禁（`test:dsh-compat`）

从仓库根进入内核包，先确保内核自身依赖已安装，再对**独立安装**的目标版本 `@deepseek-ai/dsh` 运行兼容门禁（只读、离线，不读用户配置、不写文件）：

```bash
# 内核需已 npm ci（脚本使用内核 devDependencies 中的 semver）
cd packages/dsh-cohub
npm ci

# SDK 目录可用独立空目录安装，不影响主树或内核的 devDependencies
npm install --prefix <独立空目录> @deepseek-ai/dsh@<版本>

npm run test:dsh-compat -- --sdk <独立空目录下 node_modules 的绝对路径> --version <精确版本>
```

- 脚本参数：`--sdk` 必须指向独立安装 `@deepseek-ai/dsh` 后的 `node_modules` **绝对路径**，`--version` 必须是完整精确版本号（不接受范围或前缀）；例如验证 `0.4.0-rc.2` 时，`--version` 写 `0.4.0-rc.2`，`--sdk` 写该独立安装目录下的 `node_modules` 绝对路径。
- 门禁检查：CLI（`@deepseek-ai/dsh`）及 CoHub 实际依赖的 `@deepseek-ai/dsh-*` 包在传入 SDK 中显式存在且版本严格等于 `--version`；从该 SDK 解析并真实 import 各模块，拒绝缺包后向祖先 `node_modules` 回退，同时核对 CoHub 依赖的运行时导出；并校验预设 YAML 的 `name:` 声明与团队预设生成的插件包均在该 SDK 中显式存在（文档示例中的包名不计入）。
- 宿主兼容判定分两套：调用传入 SDK 的 app-boot `getDshRuntimeVersion` / `evaluatePluginCompatibility`，**仅判定** `dsh-cohub` 与 `dsh-cohub-office` 两个插件的 `engines.dsh`（不用于 peer 判定）；两包每条直接 `peerDependencies`（含可选 peer、`dsh-client-locale`、独立版本的 `cordis` / `schemastery`）则从该 SDK 显式安装清单读取实际版本，直接用标准 npm `semver.satisfies` 的默认 prerelease 语义逐条独立判定，不开启 `includePrerelease`、不依赖 `engines.dsh` 的结果，也不把 peer 伪装成 `engines.dsh`。范围须显式允许所需预发布版本（例如 `^4.1.0` 不匹配 `4.2.2-alpha.3`，必须写出 `4.2.2-alpha.3`）。
- **缺包、路径错误、版本不匹配、缺模块/缺导出、解析来源不在 SDK、manifest/peer 不兼容或参数缺失，一律退出码 1 失败（绝不 SKIP）**；全部通过才退出码 0。通过只证明**当前源码**与传入 SDK 兼容，不替代宿主加载插件时的版本校验。

已实测结果（2027-01-01）：

- DSH `0.4.0-rc.2`：`npm run test:dsh-compat -- --sdk <隔离目录>/node_modules --version 0.4.0-rc.2` → **88 通过 / 0 失败，PASS**。
- DSH `0.4.1-alpha.1`：`npm install --prefix /tmp/dsh-compat-0.4.1-alpha.1 @deepseek-ai/dsh@0.4.1-alpha.1` 后运行 `npm run test:dsh-compat -- --sdk /tmp/dsh-compat-0.4.1-alpha.1/node_modules --version 0.4.1-alpha.1` → **88 通过 / 0 失败，PASS**；该 SDK 随带 `cordis@4.3.1-alpha.2`、`schemastery@3.21.1-alpha.2`，均满足两包声明的 peer 范围。

### 旧 `test:rc5` 的用途（仅 DSH `0.2.2-rc.5`）

`npm run test:rc5`（`node test/route-receipt-rc5.ts`）是**旧版 `0.2.2-rc.5` 的离线路由回执生命周期验收**，保留用于守住那条宿主生命周期，不是长期兼容门禁，也不验证任何 `0.4.x` 宿主：

- 用安装态 `0.2.2-rc.5` SDK 起一个真实宿主（cordis + sessions + llm + tools + agent-loop + subagent 等），只把模型换成内存脚本 adapter（不发第三方请求），验证快速完成的子任务在 `await run.result` 返回时子会话已被宿主释放的情况下，`RouteEpochObserver` 仍能给出该 child 自己的 `provider` / `model`；并覆盖同模型换 provider、并发、重试、fork 归属与后台 job 回执贯通。
- SDK 解析：用环境变量 `DSH_COHUB_RC5_SDK` 指向 rc.5 的 `node_modules`（`DSH_COHUB_RC5_VERSION` 可覆盖预期版本，缺省为 `0.2.2-rc.5`）；未设置时从测试文件所在包向上逐级探测已安装的 `node_modules`，仅当其中 `@deepseek-ai/dsh-subagent` 版本正好符合预期才使用。
- 默认对应 **DSH `0.2.2-rc.5`**；找不到对应 SDK 或版本不符时打印 `SKIP` 并退出 0（不算失败）。因此「缺包与版本错误必须失败」的校验由上面的 `test:dsh-compat` 承担，不能拿 `test:rc5` 的 SKIP 当成兼容通过。

### 环境契约持久化

`envSignatures.use="auto"` 时：

- 累计同一归一化错误签名（`err:<msg>#`）出现 ≥ `confirmCount`（缺省 2）次
- 写入 `~/.dsh/cohub/env-signatures.json`（插件自管，不依赖 settings）
- 下次 spawn 命中缓存（指纹一致 + TTL 内）→ 用确定性契约文本前馈注入，跳过探针

`use="off"` 不读不写，每次都走 DEFAULT_ENV_CONTRACT 探针式。
`use="manual"` 只读 manual 配置（schema 中 `contract` 字段，部署可静态指定），不学习。

### 停滞检测

`delegateRetry.stall.enabled=true` 时启用：

- 通过 `ctx.on("session/event")` 监听 session/event 全局事件总线，按 `run.id` 归属子代理事件
- 四类噪声信号：S1 连续同类错误 / S2 无结果空转 / S3 纯推理无动作 / S4 重复调用循环
- 触发条件：`S1 ∪ (S2 ∪ S3 ∪ S4)` **且**距最近一次成功工具结果超过 `graceMs`（最近成功过不触发）
- 触发后 `ac.abort()` 提前中止，复用 `delegateRetry` 重试预算（`recoverable=true`）
- T3：父 `exec.signal` 中止通过内部 `AbortController` 转发到子代理
- 降级：若 `ctx.on` 缺失（无事件源），自动降级关闭，看门狗完全不介入（维持现状）
- `error.cause.stall` 写入结构化信息 `{ signals: [...], diagnostics: "..." }`

无事件源的部署会自动降级，不会因缺失 session/event 而崩。

### 会话审计

会话导出目录（含根 `session.jsonl` + `subagents/.../session.jsonl`）可跑：

```bash
npm run audit -- <sessionDir> [--rules <json>] [--rules-file <path>] [--json <out>]
```

输出工具调用/结果/错误、错误类别、通用"重复盲试"、委派树、墙钟超时与环境签名。完整规则与退出码见 `scripts/audit-session.mjs` 顶部注释。

### 会话复盘（`/cohub-review`）

在当前会话直接执行 `/cohub-review` 即可生成可追溯的复盘报告：命令零 turn、不经模型，输入框立即返回产物路径，分析在后台完成。

- **两段式**：每个 `turn/end` 只做纯统计落盘（零 LLM 调用，不阻塞主响应）；只有你主动执行命令时才发起一次 LLM 分析。
- **产物**：`<dshHome>/cohub/reviews/<cwdHash>/<sessionHash>/` 下有 JSON 与 Markdown 两份报告。
- **可追溯**：每条结论都带 `(sessionId, turn, seq)` 锚点可回溯原始事件，无证据的结论会被隔离到「未验证」区，不会混进正式结论。

## 开发与维护

### 与 OpenCode 版的机制映射

| OpenCode 版（oh-my-opencode-cohub） | DSH 版（本包） |
|---|---|
| 12 个 agent 注册（双重注册 + config hook） | runtime skills（本插件 apply 时注册） |
| 中文注入 experimental.chat.system.transform | ctx.systemPrompt.section |
| task 工具 + 并行派发 | DSH 原生 subagent 工具（后台/续聊） |
| todowrite | DSH 原生 Timeline 任务面板，兼容 `todo_write` |
| Background Job Board（消息注入） | DSH 原生 job board（删除） |
| ContextEngine 上下文提取 | subagent_fork 继承会话（删除） |
| council_session 工具 | workflow 并行 + provider/model 覆盖 |
| TUI 面板 | DSH Web GUI 原生面板（删除） |
| CLI 安装器 | dsh plugin add（转发 pnpm） |
| **调度韧性**（停滞检测 / 调度参数） | **切片**（stall 检测器 + schedule 配置 + systemPrompt 段） |
| **环境契约一次学习持续使用** | **切片**（envSignatures 模块 + 缓存到 `~/.dsh/cohub/env-signatures.json`） |

> 注：`dsh plugin add` 不是 CLI 独立子命令，而是把参数转发给 profile 目录内的 `pnpm`（`dsh plugin --profile <name> add <pkg>` ≡ 在该 profile 执行 `pnpm add <pkg>`），安装后自动把声明 `dsh.bundle` 的依赖加入 `dsh.profile.bundles`。

### 构建

前置：系统 bun（与主仓库一致）。

```bash
cd packages/dsh-cohub
npm run build
# 等价于：
#   bun run scripts/generate-skills.ts   # ① 生成 src/skills.ts（.md → 技能定义，必须先跑）
#   bun run scripts/guard-schema.ts      # ② 校验 Config / ScheduleConfig schema 与 cordis.patch.yml 一致
#   bun build src/index.ts --outdir lib --target node --format esm \
#     --external @deepseek-ai/cordis --external @deepseek-ai/schemastery \
#     --external @deepseek-ai/dsh-tools --external @deepseek-ai/dsh-system-prompt \
#     --external @deepseek-ai/dsh-skill --external @deepseek-ai/dsh-home-paths
#   bun build src/co-cordis-plugin.ts --outdir lib --target node --format esm \
#     --external @deepseek-ai/dsh-tools   # co-cordis 专用插件
#   bun run scripts/build-client.js       # src/client/index.js → lib/client.js
```

### 测试

```bash
node test/unit.ts          # 基础集成（13 技能 + 内容 + brief + 委派注入 + council）
node test/delegate-p1.ts   # P1：环境契约注入 + 重试
node test/stall-p3.ts      # 停滞检测（35 用例）
node test/schedule-p3.ts   # 调度参数（24 用例）
node test/env-sig-p3.ts    # 环境契约持久化（50 用例）
node test/skills-contract.ts # 技能契约：四角色验证纪律 + 证据复用 + 扩大条件（直接读 skills/*.md）
node test/delegation-without-context-gate.ts # 移除 250K 上下文门控回归（超 250K 仍可单发 / 批量派发）
node --no-warnings test/spill-gc.ts  # 中间文件清理（fileRetention）：TTL + 总量上限 + 安全边界（不碰工作区交付物）
node --no-warnings test/deliverable.ts  # 固定交付文件：路径消毒 / 三通道字段 / 展示层裁剪文案 / 写失败不阻断
node --no-warnings test/chunked-deliverable.ts  # 长内容分片写：分片命名 / 数字序拼接 / 忽略无关 / keepIfExists / 提示词注入 / 成功·max-tokens·失败出口分片优先
node --no-warnings test/max-tokens-recovery.ts  # 输出上限截断（stopReason=max-tokens）恢复
npm run test:runtime      # DSH 0.2 运行期契约（真实 schemastery/Volatile/defineTool + cordis 挂载）
npm run test:host         # DSH 0.2 宿主集成门禁（真实 Loader/SettingsForms/subagents/app-boot preflight）
npm run test:dsh-compat -- --sdk <独立安装 @deepseek-ai/dsh 后的 node_modules 绝对路径> --version <精确版本>
                          # 真实安装态 SDK 兼容门禁（缺包/版本/导出/peer 错误一律失败，见「兼容性」）
npm run test:rc5          # 旧版 0.2.2-rc.5 路由回执生命周期离线验收（找不到对应 SDK 时 SKIP，不代替门禁）
```

### 目录结构

```
skills/            提示词源文件（.md，人工编辑；scripts/generate-skills.ts 据此生成 src/skills.ts）
docs/              设计文档
scripts/
  generate-skills.ts    .md → src/skills.ts（必须先跑）
  guard-schema.ts       Config / ScheduleConfig schema 与 cordis.patch.yml 一致性校验
  build-client.js       src/client/index.js → lib/client.js
  audit-session.mjs     会话导出目录审计 / 回归
  test-dsh-compat.mjs   真实安装态 DSH SDK 兼容门禁（engines.dsh / peer / 导出 / 版本）
  deploy-preset.ps1     手动部署内置 preset 到用户 preset root（幂等，防嵌套）
src/
  index.ts              插件行入口（apply、Config schema、三切片 schema、preset 安装接线）
  co-cordis-plugin.ts   co-cordis 专用插件
  preset-install.ts     内置 preset 安装/升级台账（未改动则更新、用户改动则跳过、孤儿清理）
  delegate.ts           委派内核（createDelegateTool 仅内部/测试用）+ StallWatchdog
  delegate_batch.ts     delegate_batch 批量并行派发工具
  team-tasks.ts         DSH Agent Teams 共享任务桥接与纯调度主代理 Team 自动开启
  council.ts            多模型共识（council_session 工具）
  env-contract.ts       注入子代理的执行器环境契约文本（含「工具批处理」通用原则）
  env-signatures.ts     环境契约持久化（EnvSignatureLearner + 缓存）
  chinese.ts            中文身份与提示词文本
  result-budget.ts      子代理输出预算裁剪
  deliverable.ts        子代理固定交付文件（任务结束自动写出 .cohub/deliverables/<taskId>#<attempt>.md）
  spill-gc.ts           中间文件自动清理（fileRetention：TTL / 总量上限 / 只扫 dsh-spill-* 临时目录）
  text-utils.ts         文本处理小工具
  skills.ts             generate-skills.ts 生成物（禁止手编）
  shared/               主/客户端共享常量
   client/index.js       客户端模块（设置页「CoHub 代理」section 注册：团队 / 角色 / 多模型共识三 tab）
presets/
  co-orchestrator/          内置 agent preset（纯调度编排与委派工具面）
  cohub-cordis/             内置 agent preset（创造模式 + 中文身份 + 自包含组合创作技能）
  cohub-subagent-readonly/  子代理无 Shell preset（可写文件、无 shell，工具面硬隔离）
  cohub-subagent-write/     子代理可写 preset（工具面硬隔离）
test/
  unit.ts               基础集成
  client-runtime-0.2.ts 设置页渲染 / 写回契约 + 原生恢复开关异步时序
  delegate-p1.ts        P1 环境契约注入 + 重试 + 模型回退
  team-tasks.ts         Agent Teams 共享任务桥接、自动开启 Team 与 delegate_batch 接线
  stall-p3.ts           停滞检测
  schedule-p3.ts        调度参数
  env-sig-p3.ts         环境契约持久化
  runtime-0.2.ts        DSH 0.2 运行期契约
  host-integration.ts   宿主集成门禁（真实 Loader / SettingsForms / subagents）
  skills-contract.ts    技能契约（四角色验证纪律 + 证据复用）
  delegation-without-context-gate.ts  移除 250K 上下文门控回归（超 250K 仍可派发）
  spill-gc.ts           中间文件自动清理（fileRetention：TTL / 总量上限 / 安全边界）
  deliverable.ts        固定交付文件（路径消毒 / 三通道字段 / 展示层裁剪文案 / 写失败不阻断）
  route-receipt-rc5.ts  旧版 0.2.2-rc.5 路由回执生命周期离线验收（test:rc5）
  preset-copy.ts        preset 递归复制（含真实 preset 结构断言）
  preset-install.ts     preset 安装/升级台账（用户改动保护 + 孤儿清理 + 降级）
  preset-schema.ts      preset YAML schema 断言（persona.prefix / 无 text: / 不挂 tool-cordis / 无 tab 缩进）
  preset-persona-prompt.ts  persona 模板真实插值回归（未知变量 {{cwd}} 必须抛错；修复后模板可装配）
  types/                strict 类型检查入口（runtime-0.2.ts）
  helpers/deliverable.ts  交付文件回执剥离辅助（断言正文逐字时剥掉回执行）
cordis.patch.yml     bundle patch（含 P1/P3 全部 profile 字段示例）
CHANGELOG.md         变更历史
package.json         包定义与脚本
tsconfig.typecheck.json  src 类型检查配置（typecheck:src；0.2 用 test/tsconfig.runtime-0.2.json，见 typecheck:0.2）
```

> 宿主版本要求见「快速开始 → 前置条件」。
