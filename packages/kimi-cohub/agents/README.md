# kimi-cohub · agents 草稿

**声明式资产，无运行时逻辑。** 本目录每个 `.md` 定义一个角色（agent），共 18 个，与 `packages/dsh-cohub/scripts/generate-skills.ts` 第 17–37 行的角色清单一一对应。

## 生成规则

1. **角色清单唯一来源**：`packages/dsh-cohub/scripts/generate-skills.ts` 的 `SKILLS` 数组（18 项）。文件名 `<角色名>.md`，frontmatter 的 `name` 保留原 `co-*` 名，不多不少。
2. **权限档位来源**：`packages/dsh-cohub/src/roles.ts` 第 21–83 行的角色档位（只读 / 只读+联网 / 读写 / 读写+shell）。档位只决定 `tools` 白名单，不改变正文职责。
3. **正文来源**：`packages/dsh-cohub/skills/<角色>.md`，保留职责、工作纪律、交付格式的原意；DSH 专有名词按下方映射表替换为 Kimi 对应物。
4. **frontmatter 四字段**（固定顺序）：`name` / `description` / `tools` / `disallowedTools`。
   - `tools`：该角色可用的工具白名单。
   - `disallowedTools`：其余 Kimi 工具名（与白名单互补，即不在 `tools` 里的都列入）。两字段均按**逗号分隔字符串**书写（精确格式待确认，见「待确认项」）。
5. **工具名以真实清单为准**：`GET /api/v1/tools`（KAP 2.10.2 host）实测内置工具 26 个，agents 用到的 11 个为 `Read`、`ReadMediaFile`、`Grep`、`Glob`、`Edit`、`Write`、`Bash`、`Agent`、`AgentSwarm`、`WebSearch`、`FetchURL`；其余一律进入「待确认」，不写入 `tools`。
6. **只读角色**的 `disallowedTools` 必含 `Edit`、`Write`、`Bash`；只读+联网角色额外在 `tools` 中加 `WebSearch`、`FetchURL`。
7. **不保留 DSH 专有引用**：正文不出现 Cordis / DSH SDK / hook 名称，不出现 `delegate`、`delegate_batch`、`ask_user_question`、`todo_write`、Timeline 等原词（README 的映射表除外，它是对照说明）。
8. **纯 Markdown**：正文不含 TypeScript/JavaScript，不含运行时逻辑；代码块只用于展示输出格式模板。

## DSH → Kimi 工具名映射表

| DSH 侧（原 cohub） | Kimi 侧 | 说明 |
|---|---|---|
| `read` | `Read` | 读取文件内容 |
| `grep` | `Grep` | 文本/正则搜索 |
| `glob` | `Glob` | 文件发现 |
| `edit` | `Edit` | 精确替换；先 Read 再 Edit |
| `write` | `Write` | 新建或整体重写文件 |
| `bash` / `pwsh` | `Bash` | 两个平台 shell 归一为 `Bash` |
| `web_search` | `WebSearch` | 仅只读+联网角色可用 |
| `web_fetch` | `FetchURL` | 仅只读+联网角色可用 |
| `delegate({ skill, prompt })` | `Agent` | 单个委派；prompt 必须自包含 |
| `delegate_batch({ tasks })` | `AgentSwarm` | 一次并发派发多个互不依赖、可独立验收的任务 |
| `subagent` / `subagent_fork` / `workflow` | `Agent` / `AgentSwarm` | 草稿中只把它们列入调度角色的白名单；队员角色一律禁用 |
| `skill` 工具（技能正文注入） | agent 文件正文 | 每个 `.md` 本身就是角色定义，不再有 skill 加载这一步 |
| `ask_user_question` | 直接问用户 | 无对应工具：以文字提问、给出 A/B/C 选项并等待回复 |
| `todo_write` / 任务面板 | 目标面板与结构化回执 | 无对应工具：调度者用 Markdown 复选框清单 + 结构化回执维护状态 |
| Timeline / 任务树 | 目标面板与结构化回执 | 同上：回执里的任务清单、状态词、`<summary>` 等 |
| `job_list` / `job_output` / 后台委派 `background:true` | 待确认（暂用前台分批） | 无已知对应工具；草稿改为前台分批、每步落盘 |
| `create_goal` / `update_goal` / `get_goal` | 目标面板 | 无对应工具名；草稿未列 |
| `council_session` | 待确认 | 无已知对应；未写入 `tools`，仅保留流程与输出格式 |
| Cordis 运行时工具（co_inspect_* / co_define / co_run 等） | 待确认 | 无已知对应；co-cordis 改为通用「改源 → 重建 → 静态校验」流程 |

## 角色摘要表（18 个）

| 文件 | name | 档位 | tools 白名单 | 一句话角色摘要 |
|---|---|---|---|---|
| co-orchestrator.md | co-orchestrator | 纯调度 | Agent, AgentSwarm | 需求→分档→委派→审核→验收的总调度，绝不亲自操作 |
| co-oracle.md | co-oracle | 只读 | Read, Grep, Glob | 架构审查、代码审查、YAGNI 简化与复杂调试的顾问 |
| co-explorer.md | co-explorer | 只读 | Read, Grep, Glob | 代码库搜索定位（Grep/Glob 发现，Read 取内容），只答不改 |
| co-librarian.md | co-librarian | 只读+联网 | Read, Grep, Glob, WebSearch, FetchURL | 官方文档、API、GitHub 与社区资料研究 |
| co-designer.md | co-designer | 读写+shell | Read, Write, Edit, Grep, Glob, Bash | 前端 UI/UX 设计实现与视觉/响应式润色 |
| co-fixer.md | co-fixer | 读写+shell | Read, Write, Edit, Grep, Glob, Bash | 只做代码变更实施、构建与测试 |
| co-observer.md | co-observer | 只读 | Read, ReadMediaFile, Grep, Glob | 图片、截图、图表的视觉分析（OCR 原样提取；PDF 需先转图片） |
| co-council.md | co-council | 只读 | Read, Grep, Glob | 不可逆决策的多模型共识背书（共识通道待确认） |
| co-rule-user.md | co-rule-user | 只读 | Read, Grep, Glob | 用户级 AGENTS.md 规范分析 |
| co-rule-project.md | co-rule-project | 只读 | Read, Grep, Glob | 项目级 AGENTS.md / CLAUDE.md / .rules 逐级发现与合并分析 |
| co-rule-app.md | co-rule-app | 只读 | Read, Grep, Glob | 逐个指定的应用级规则文件对照方案审查 |
| co-planner.md | co-planner | 只读 | Read, Grep, Glob | 综合需求、信息与规范输出任务分解与并行策略 |
| co-cordis.md | co-cordis | 读写+shell | Read, Write, Edit, Grep, Glob, Bash | 插件与 agent preset 组合的排障、修复与创作 |
| co-writer.md | co-writer | 读写 | Read, Write, Edit, Grep, Glob | 中文成稿与改稿，按提纲落笔、保持口吻一致 |
| co-editor.md | co-editor | 只读 | Read, Grep, Glob | 中文审校：事实/逻辑/结构/文字/标点/错别字，只给建议 |
| co-outliner.md | co-outliner | 只读+联网 | Read, Grep, Glob, WebSearch, FetchURL | 中文选题与写作提纲：结构 + 素材 + 待查清单 |
| co-team-lead.md | co-team-lead | 纯调度 | Agent, AgentSwarm | 通用队长：拆解目标、选队员、派发、验收、汇总 |
| co-team-member.md | co-team-member | 读写+shell | Read, Write, Edit, Grep, Glob, Bash | 通用队员示例：按任务书完成有界任务并交付四件事 |

## 待确认项

1. **agent 文件 schema**：Kimi Code 对 agent 定义文件的 frontmatter 字段名（`tools` / `disallowedTools` 的大小写与拼写）、取值格式（逗号分隔字符串还是 YAML 列表）、文件是否就是 `<name>.md`。本稿按任务书给定的四字段 + 逗号分隔字符串书写。
2. **`Agent` / `AgentSwarm` 的参数形态**：任务清单字段名、是否支持指定角色名/并行上限/后台运行/超时。正文只用这两个工具名与自然语言契约，**不写任何具体参数**；原 `maxParallelBatch`（缺省 5）与 600000ms 墙钟预算改写为文字约定「单批默认不超过 5 个」。
3. **`co-council` 的共识通道**：Kimi 侧未给出等效工具名，`council_session` 未写入 `tools`。
4. **`co-cordis` 的运行时工具**：原 Cordis 运行时工具（inspect/define/run 等七个）Kimi 侧无对应名，未写入 `tools`。
5. **`co-observer` 的视觉读取工具（已实测确认真实清单）**：`ReadMediaFile` 负责读取图片/视频（描述明确 "supports image and video files"），`Read` 只读文本、遇图片/视频会报错并提示改用 `ReadMediaFile`；内置 `plan`/`coder`/`explore` 均把 `ReadMediaFile` 列入工具集。co-observer 白名单已加入 `ReadMediaFile`。PDF 无内置读取工具（`ReadMediaFile` 仅声明 image/video，`Read` 仅文本），需调度方先转图片或提供截图。
6. **`co-rule-user` 的用户级规则路径**：原 cohub 使用宿主专属的用户级路径，Kimi 侧约定路径待确认，草稿未写死路径。
7. **`Bash` 的工具覆盖**：Windows 下是否仍是 `Bash` 还是另有 PowerShell 名称；草稿只用 `Bash`。
8. **`co-writer` 的 Bash**：源侧「读写」档的 write preset 实际也挂了 shell（`roles.ts` 注释自述的遗留不一致）。草稿按职责裁剪：`co-designer` / `co-fixer` / `co-cordis` / `co-team-member` 白名单含 `Bash`，`co-writer` 不含。

## 有争议的改写（≤3 条，其余见待确认项）

1. **`co-orchestrator` / `co-team-lead` 改为工具层硬隔离**：原 DSH 侧调度者的工具列表里可见 read/grep/fs/shell，靠「人格 + 运行时禁令」约束其绝不亲自操作；Kimi 稿把 `tools` 收窄为 `Agent, AgentSwarm`，靠白名单硬隔离。同时 `todo_write` / `job` / `goal` / `workflow` / `skill` 等无对应工具的流程细节，改写为「任务清单段落 + 结构化回执」。代价：调度者无法自读文件证据，需多一次委派。
2. **`co-cordis` 去具体化**：为满足「不保留 Cordis/DSH SDK/hook 名称引用」，删去了具体 patch 文件名、包名、字段错误文本、构建命令与 inspect provider 名，只保留机制描述（宿主组合层 vs 单会话预设层、隔离域、改源后重建产物、注册类工具全进程只挂一次等）。代价：失去可操作的精确字段与错误文本，落地时需对照 Kimi 的 preset 机制补回具体字段名。
3. **`co-council` 不把共识工具写入白名单**：`council_session` 不在任务给出的 10 个工具名内，草稿保留流程与输出格式，并明确「通道不可用时应如实回报，不得用单模型判断冒充多模型共识」；若 Kimi 有等效通道，把工具名补入 `tools` 即可。
