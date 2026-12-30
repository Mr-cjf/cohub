# CHANGELOG

## [1.26.3] - 2026-12-30

### 修复

- 后台任务看板改为依据 OpenCode 原生任务与执行生命周期事件更新，并结合子会话终态核验，及时收尾已完成或失败的后台子代理，不再依赖父会话消息扫描或轮询。
- 续作同一子会话时保留任务绑定，避免旧事件误将续作中的任务标记为已结束。

## [1.26.2] - 2026-12-27

### 修复

- 移除 `co-orchestrator` 与 `co-orchestrator-gpt` 提示词中的自主会话压缩指令。两位主代理仅在用户明确请求压缩当前会话且工具可用时调用 `compress`，必要时先用 `acp_status` 确认可压缩范围。

## [1.26.1] - 2026-12-26

### 修复

- **v2 会话 ID 透传与 Background Job Board 会话隔离**：`session.hook('context')` 将当前 `e.sessionID` 显式传入 `toV1Messages`（写入 `info.sessionID`）与 `messages.transform` 的 hook 上下文；看板注入优先取 hook 上下文 `sessionID`（缺失时回退最后一条 user 消息的 `info.sessionID`），不再回退 tracker 全局最近会话，也不按占位 prompt 文本过滤或猜测会话；缺少会话 ID 时不注入看板，避免跨会话串看板，且不改写非 text part 与 assistant 消息文本。
- **v2 原生 `subagent` 工具追踪与子会话绑定**：`tool.execute.before` / `tool.execute.after` 及工具 part 状态事件兼容原生 `subagent` 工具（`agent` 参数映射队员名；`args.sessionID` 续作参数在 `ses_` 前缀校验下预绑定子会话，不删除、不改写该参数；缺省 `background` 按 `true` 处理）。子会话 ID 提取支持 `metadata.sessionID`（大写 D），并在 v2 桥接层从结构化 `result.output.sessionID`（仅 `ses_` 前缀）兜底写入 `metadata.sessionID`，不从文本正文猜测；按 `(parentSessionID, callID)` 精确关联，乱序 `after` 不误绑，原生 subagent 后台运行期间 `after` 仅绑定子会话而保持 `running`。
- **原生 subagent 生命周期收尾与错误兼容**：终态核验兼容 v2 `ctx.session.context` 返回的存储消息形状（`{ type: 'assistant', time, finish, error, content }`），`session.idle` 在具备真实终态证据时完成对应子会话任务（未闭合工具轮仍保持活动）；v2 工具 `status='error'` 桥接写入顶层 `output.error`（缺省错误消息兜底 `'tool error'`）时精确落 `errored`，不计为完成也不进入可复用子会话列表；桥接层 `output` 文本提取兼容 `string`、`string[]` 与 text part 数组。
- 回归覆盖：`src/index.test.ts` 与 `src/v2/setup-guard.test.ts` 新增 v2 原生 `subagent` 参数映射与绑定、Board 会话隔离与占位空白注入、非 text part 保留、v2 存储消息 idle 收尾及显式 error 终态用例。

## [1.26.0] - 2026-12-25

### 新增
- 并行委派七条条款写入编排与方案提示词（`orchestrator.md`、`orchestrator-gpt.md`、`planner.md`）：① 并行前置评估（写入边界、拆分可行性、拆分代价量化、并行度 N→M 与净省时）② 任务书写「目的 + 已知可行手段」③ 同文件多写先查分文件/调整归属再定串行 ④ 瓶颈反推消除 ⑤ 禁止凭想象成本否决方案 ⑥ 最小可独立验收粒度 ⑦ 单任务预估超 15 分钟拆为串行波次
- planner 新增「规划前必做」小节；`orchestrator-gpt` 新增「补证职责」段；`routing.test.ts` 新增七条措辞级契约断言

### 变更
- 默认粒度口径由「先聚合再并行」改为「先拆分再并行 / 最小可独立验收工作单元」
- 同文件多写由「按冲突串行」改为「先视为冲突，决定串行前先查能否按职责分文件或调整写入归属并量化后再定」
- 审核重点、派发前检查清单、自检清单与 planner Wave 示例、规则 2 同步改为新口径

## [1.25.3] - 2026-12-16

### 修复

- 修复 OpenCode 2.x 两位主代理看不到 `acp_status`、`compress` 的问题。宿主按 ACP 的权限 action 过滤工具快照，主代理此前因通配拒绝规则在进入 CoHub 前就丢失了这两个工具；现在可直接压缩当前会话，同时继续禁止文件、命令和未授权工具。
- OpenCode 2.x 执行主代理的 ACP 工具前按精确工具名检查宿主权限，用户对 `acp_status`、`compress` 的拒绝或询问配置会生效。
- 更新主代理提示词与开发规范，明确当前会话压缩由主代理直接处理，并补充权限回归测试，防止后续白名单调整再次隐藏 ACP 工具。

## [1.25.2] - 2026-12-15

### 修复

- 修复 OpenCode 2.x 委派子代理时因模型目录缺少 `max` 等推理档位而报 `Variant unavailable` 的问题。插件现在通过宿主的模型编辑接口补齐代理声明的档位，并按提供商传递推理参数。
- 多个项目同时加载时，插件会等当前项目生成默认档位后再补齐缺项，保留已有档位和用户自定义参数。
- 在 CoHub 配置中新增、切换或删除代理档位时，插件先刷新模型目录，再刷新代理定义，使后续委派使用最新配置。

## [1.25.1] - 2026-12-15

### 修复

- `co-orchestrator` 和 `co-orchestrator-gpt` 不再直接使用 `read`、`grep`、`glob` 等工具。主代理保留委派、提问和任务管理能力，文件操作与检索交给队员。
- OpenCode 2.3+ 在生成模型请求和执行工具前检查主代理的工具白名单，避免全局 `allow` 重新开放工作工具或 Code Mode 的 `execute` 入口。
- 补齐 `co-explorer`、`co-librarian`、`co-oracle`、`co-designer` 的用途说明，避免宿主提示模型仅在用户点名时调用。两位主代理的提示词分别说明了 1.x 的 `task` 和 2.3+ 的 `subagent` 参数。
- 修复 OpenCode 1.x 将内部工具包装开关当作插件工厂调用，导致会话启动报错的问题。

## [1.25.0] - 2026-12-07

### 修复

- **配置热重载后「同一个主会话」派发仍用旧模型**：`src/index.ts` 用
  `{ ...agent.config, name, description }` 生成对外快照 `agentConfigs`（= 工厂返回的
  `hooks.agent`）。v2 入口在 setup 期用 `Object.values(hooks.agent)` 抓住这批对象，
  之后只靠 `ctx.agent.reload()` 重放 transform 读它们（reload **不会**重跑 setup）。
  旧实现里 `reloadConfig` 只更新 `agent.config`、没有回写快照，于是面板显示新模型、
  实际派发仍旧模型 —— 表现为「改完配置必须新开主会话才生效」。
  - 新增 `syncAgentSnapshots()`：把 `agent.config` 的 `model` / `variant` / `prompt`
    **原地**同步到快照对象（缺失键显式 `delete`，让「用户删掉覆盖」能回到无键状态）。
    只搬这三个字段、绝不整体替换，装配期加工出的 `permission` / `tools` 约束
    （队长 bash/edit deny、council_session / close_job 边界）完整保留。
  - 首次装配后立即对齐一次；`reloadConfig` 末尾再对齐一次，因此同一个 V2 实例后续
    派发从最新定义读取，无需新开会话。
- **坏配置不再静默回滚**：`src/config/loader.ts` 新增 `loadCoHubConfigStrict()`，
  文件存在但内容不是合法 JSON 时抛错（`loadCoHubConfig()` 首次加载仍保持宽松语义，
  插件不会因坏配置构造失败）。热重载改用严格加载，watcher 捕获异常后保留上一份有效
  配置，编辑到一半的半截 JSON 不会把已生效的 model/variant 打回内置默认值。
- **文件级提示词覆盖跟随热重载**：抽出 `applyFileOverrides()`，reload 时按
  `loadFileOverrides()` 重算，避免 `*_append.md` 片段在多次 reload 后重复叠加。

### 测试

- 新增 `src/v2/hot-reload-agent-sync.test.ts`（真实 v1 工厂 + 真实 `applyAgentDefinition`，
  在临时 HOME 子进程内隔离运行，不启动宿主、不调用模型、不读真实配置）：
  reload 后快照与内部配置一致、transform 读到新 provider/model/variant、
  权限字段不被整体替换、删覆盖后旧键被清除、坏 JSON 抛错且保留上一份有效配置、
  V1 config hook 读到同步后的值。

## [1.24.0] - 2026-12-04

### 新增

- **配置热重载（2.x 入口）**：`~/.config/opencode/oh-my-opencode-cohub.json` 与项目级 `.opencode/oh-my-opencode-cohub.json` 保存后**自动生效**，不再需要 `opencode reload` 或重启。实现分三层：
  - `src/v2/hot-reload.ts`（新增）：`watchConfigFiles({ files, onChange })` 监听配置文件所在**目录**而非文件本身（编辑器用 rename 替换目标文件时文件级监听会失效，且文件可能尚不存在）。用 `byDirectory: Map<string, Map<string,string>>` 记录**原始路径**作为键（`path.join` 在 Windows 上会把 `/` 换成 `\`，导致键对不上），只在内容真正变化时才回调；200ms 去抖，`timer.unref()` 不阻止进程退出；监听目录不存在只写诊断不抛错；`close()` 幂等。
  - `src/index.ts`：新增 `builtinAgentSettings` 记录 13 个代理「无用户配置时」的 model/variant/prompt 基线，抽出 `applyAgentOverrides(config)` 统一「先回滚基线、再叠加覆盖」（**没有基线回滚的话，用户删掉某条覆盖后旧模型会残留到下次进程重启**）。首次加载与热重载共用这一条路径，两者不会分叉。导出 `reloadConfig` 钩子供 v2 入口调用。
  - `src/v2/index.ts`：setup 末尾起 watcher，回调里 `reloadConfig()` 重读配置并写回 `agentDefs`（**必须是可变引用**），再调 `ctx.agent.reload()` 重放已注册的 transform。配置解析失败时**保留上一份有效配置**（插件不会因配置写坏而不可用）；`fs.watch` 不可用只写诊断、不阻断插件；卸载时先 `watcher.close()` 再 `dispose()`，避免卸载过程中再触发一次 reload。
- **`variant` 补齐跟随热重载**：原先 variant 只按 setup 期的 `agentDefs` 快照补齐；现在改为在 `catalog.transform` 回调内**重新收集**，改配置里的 `variant` 后补齐结果同步更新，不会因目录里缺 variant 抛 `VariantUnavailableError`。
- **`ctx.model` 兜底**：真实宿主（OpenCode 2.3.2 实测）**没有** `ctx.catalog` 域，模型目录挂在 `ctx.model` 上。现在 `ctx.catalog ?? ctx.model` 两处都接。

### 修复

- **`src/v2/index.ts` 的 `AgentEditor.default()` 与 `agentDefs` 顺序**：重排后 `projectDirectory` / `activeOverrides` 在 agent 注册之前声明，避免热重载回调读到 `undefined`。

### 变更

- **`src/config/loader.ts`**：导出 `USER_CONFIG_PATH` 与 `PROJECT_CONFIG_RELATIVE`，供 v2 入口监听（此前是模块私有常量）。

### 测试边界

- 单测 `bun test ./src`：**683 pass / 0 fail**（36 个文件、1872 条断言），含新增 `src/v2/hot-reload.test.ts`（11 例：内容未变不回调、去抖合并、rename 替换后仍能捕获、监听目录不存在不抛错、多个文件分别触发、`close()` 幂等、`filename: null` 时保守复查、回调抛错被捕获等）。
- `tsc --noEmit`、`npm run build` 通过；`dist/v2/index.js` 中 `@opencode-ai/plugin` **仅**出现在 `loadV1Tool()` 内的动态 `await import`（1 处），无静态 import。
- 离线端到端脚本（fake ctx + 构建产物）验证：`plugin id = oh-my-opencode-cohub`、setup 完成、写配置后 `reloadConfig` 被调用、`ctx.agent.reload()` 触发 1 次。
- **本轮未做真实宿主端到端验收**：未在运行中的 OpenCode 里用真实模型验证改配置后的实际生效链路。

## [1.23.0] - 2026-12-02

### 新增

- **队长委派边界：只能派给静态注册队员**：新增 `src/orchestrator-task-scope.ts` 作为唯一判定入口，从 `src/index.ts` 的 `agents` 注册数组**同源派生**队员名单（只收 `mode === 'subagent'` 的静态项，队长自身与任意外部/虚构代理名排除），生成有序 `permission.task`——先 `'*': 'deny'` 封住任意代理名，再逐个已注册队员 `allow`。新增队员只需注册进 `agents` 即自动进入白名单，无需另改权限清单。
- **V2 队长运行时守卫（`src/v2/captain-guard.ts`）**：挂官方 `ctx.permission.hook('evaluate')`，在宿主规则求值之后、放行之前改写 effect，压住用户 `opencode.json` 全局/agent 级 allow 对队长 `shell`/`edit`/`subagent`/`council_session` deny 的穿透。**fail-closed**：受控动作拿不到调用身份时一律 deny；宿主缺少 `permission.hook` 或 `session.get` 时**直接抛错**而不是静默降级（静默降级等于放行）。
- **V2 调用身份补全（`src/v2/tool-caller.ts`）**：2.x 工具上下文缺 `agent` 时，用 `ctx.session.get()` 的会话绑定身份补出调用者，且不修改宿主传入对象；补不出就保持缺失，交由工具层拒绝。
- **V1 队长命令/编辑硬 deny**：两位队长在注册装配与 `config` hook 两处强制 `bash: 'deny'`、`edit: 'deny'`（V1 的 `edit` 覆盖 `write`/`patch`），并同步把 legacy `tools` 的 `bash`/`edit`/`write`/`patch` 开关压回 `false`，防止旧宿主用 `tools: { bash: true }` 重新打开能力。合并用户权限时把顶层通配键固定到对象首位，具体拒绝键始终写在末尾，保证官方执行器「最后匹配优先」的结果仍为 deny。

### 修复

- **`council_session` 身份缺失由「放行」改为「拒绝」**：原先 `toolContext.agent` 为空时直接跳过专属校验，等于让任意代理绕过 co-council 专属契约。现在身份缺失（含空白串）一律拒绝，契约「仅 co-council 可调用」不变，只是缺失不再被当作无限制。
- **V1 → V2 权限词汇错配导致 deny 事实上失效**：`src/v2/adapt.ts` 补 `V1_TO_V2_ACTION` 映射（`task` → `subagent`、`bash` → `shell`、`write`/`patch` → `edit`）。此前未映射的旧 action 名在 v2 永不匹配，队长的 `task` deny 会变成事实放行。同时支持 v1 的嵌套有序子映射（`{ task: { '*': 'deny', 'co-fixer': 'allow' } }`）按插入顺序展开为 `resource` 规则，顺序即语义，不重排。
- **显式统一键被 legacy 键绕过**：一旦出现 `edit`（或 `bash`）标量键，legacy `write`/`patch`（或 v2 词汇 `shell`）条目被丢弃，避免 legacy `allow` 排在统一 `deny` 之后重新打开能力。
- **宿主更宽的 allow 残留**：插件对 `subagent`/`shell`/`edit` 声明 `resource: '*'` 的 deny 时，清掉宿主同 action 的所有旧规则（不只同 key），防止规则链里残留更宽的 allow；队员通常没有这些 action 的插件规则，其既有权限不受影响。`cohub_graph_refresh` 保持「宿主既有规则优先」不变。

### 变更

- 队长提示词（`orchestrator.md` / `orchestrator-gpt.md`）补入委派边界说明：只能派给可用代理列表中的静态队员，不得创建智能体或派给列表外代理名。

### 升级注意

- **OpenCode 2.x 宿主最低版本升到 2.3**：V2 队长运行时守卫依赖 `ctx.permission.hook('evaluate')` 与 `ctx.session.get()`（`src/v2/index.ts:328-341` 的 fail-closed 判定，守卫实现见 `src/v2/captain-guard.ts`）。2.0–2.2.x 宿主缺这两个能力时，插件**在加载期直接抛错拒绝运行**，不会静默把用户 `opencode.json` 的全局 `allow` 当作放行。老 2.x 宿主请先升级 OpenCode（本机目标宿主：CLI 2.3.2 / Desktop 2.4.3），再更新本插件。
- 1.x 宿主不受影响，行为与 1.22.x 一致。

### 测试边界

- 单测 `bun test ./src`：**672 pass / 0 fail**（35 个文件、1854 条断言），含新增 `captain-guard.test.ts`、`captain-guard-hook.test.ts`、`captain-scope-v2.test.ts`、`setup-guard.test.ts`、`tool-caller.test.ts`、`orchestrator-task-scope.test.ts`、`council-identity.test.ts`。
- `tsc --noEmit`、`npm run build`、`npm pack --dry-run`、`git diff --check` 均通过。
- **本轮未做真实宿主验收**：V1 宿主挂起问题未在本轮排障，未调用真实模型或凭据，因此不宣称 V1 或 LLM 端到端已通过；宿主侧生效性由后续独立验收任务确认。

## [1.22.1] - 2026-11-30

### 修复
- **POSIX 上刷新真正终止进程树**：`src/graphify/core.ts` 从 DSH 侧源重新生成，带上进程组终止修复（非 Windows 用 `detached` + `process.kill(-pid)`，2 秒后升级 SIGKILL）。1.22.0 在 Linux/macOS 只终止直接子进程，graphify 派生的 AST 孙进程会残留并拖住管道。

## [1.22.0] - 2026-11-30

### 新增
- **共享 Graphify 核心**：`build` 第一步 `scripts/sync-graphify-core.ts` 把 `packages/dsh-cohub/src/graphify.ts`（DSH 侧已单测覆盖的唯一真源）原样生成到 `src/graphify/core.ts`，加生成头并校验**自包含**（只允许 `node:` 内置 import），发布产物因此不含兄弟包路径、也不泄漏未发布的 sibling 类型。
- **角色引导短文案**：写类与只读角色各注入一段集中引导，同一工程共享一份索引。
- **查询不限并发，但仍有遍历预算与字符上限**：`query` 按符号/关系返回小结果（`budget` 控制节点/边遍历量，超出返回 TRUNCATED；输出另有字符上限），不读整图；只有建图/刷新受控（首建 single-flight 合并、refresh 同工程串行）。首次缺图自动本地 AST 建图（`--code-only`、单 worker、`--no-cluster`，不含语义 LLM），只写工程内 `graphify-out/`。

### 变更
- `src/graphify/core.ts` 是**生成物**（已被 `.gitignore` 排除），禁止手改；改核心一律改 DSH 侧源文件后重新构建。
- 核心漂移与自包含由构建期闸门拦截：核心引入非 `node:` 依赖时 `build` 直接失败。

## [1.21.0] - 2026-11-06

### 新增
- **委派粒度「聚合上界」契约**：orchestrator 提示词规则 3 补入聚合适用条件（证据重叠 / 结论互不依赖 / 无写冲突 / 未超上限，「同一上层目标」不构成聚合理由）、单包硬上限（可独立判定诉求 ≤3、模块域 ≤2、跨模块交叉比对与多条件合成判定禁止入包）、派发前强制「粒度自检」行。
- **拆分维度优先级**：按证据集聚类为默认；证据源 / skill 能力冲突时按类型拆；同一调用链上下游留在包内；禁止按文件数拆分。
- **跨包汇总归属规则**：由 orchestrator 基于各包「结论 + `path:line` 锚点」合成，或单独一个 co-oracle 合成判定包（置于本 Wave 最后一层，不与证据包并行）；禁止证据包顺手汇总其他包结论。
- **对称违规声明**：拆分不足与拆分过度同属违规。
- **`routing.test.ts` 新增「聚合上界契约」describe（6 个用例）**：含负向断言，防止「单个 task 调用是最后手段」回归。

### 变更
- **重写 orchestrator「并行退火警告」**：删除「单个 task 调用是最后手段，不是默认行为」，改为「多派是正常形态，聚合也是正常形态」；判断依据从调用个数改为证据重叠度与单包是否超限。
- **orchestrator 自检清单**：新增「包体量自检」勾选项。
- **planner 提示词**：「任务大小/复杂度不是多代理必要条件」限定为「不是拆分门槛，但是聚合上限」。

## [1.20.2] - 2026-11-03

### 修复
- **2.x 诊断输出收敛补齐**：1.20.1 声称已移除逐代理的临时诊断输出，但实际代码未改动。本次真正移除逐工具（`tool.update` / `tool.add`）与逐事件（`event <type> -> <mapped>`）的写入，`COHUB_V2_DIAG=1` 下仍保留代理/工具/上下文/hook 注册的汇总记录。
- **v2 子代理因无效 variant 加载失败**：OpenCode 2.x 宿主遇到模型未声明的 `variant` 会抛 `VariantUnavailableError` 导致子代理无法加载（1.x 只是静默降级）。插件现在会把代理配置声明的 `variant` 补齐进宿主模型目录，避免崩溃；请求体字段按 provider 的 AI SDK 包自动适配（`@ai-sdk/openai-compatible` → `reasoning_effort`、`@ai-sdk/openai` → `reasoning.effort`、`@ai-sdk/anthropic` → `output_config.effort`）。边界：仅在目标模型已存在于宿主目录时补齐（不会创建空模型），同 id 已声明时不覆盖，取不到 `api.package` 时只占位不生效；Council councillors 不在覆盖范围。

### 文档
- **测试清单校正**：包 `AGENTS.md` 的测试文件数由 13 更正为 25，补全 `src/`、`src/config/`、`src/prompts/`、`src/v2/` 等 4 个此前遗漏的目录；`src/v2/index.ts` 与 `src/v2/compat.ts` 注释不再写死具体测试文件数量。
- **variant 配置指导**：README 新增「variant 必须与模型声明对齐」注意事项、「手动声明 variants」示例（camelCase `reasoningEffort`，由宿主按 provider 自动转换）、以及「variant 不生效 / 子代理加载失败怎么查」排查步骤；修正 `MiniMax-M3` 搭配 `variant` 的无效示例（该模型仅支持 toggle 型推理，无 effort 档位）。
- **1.x variant 注入日志**：`config` hook 现在输出 `代理=model#variant` 清单，便于对照 provider 声明排查（1.x 无法在注册期校验，只能提示）。

## [1.20.1] - 2026-11-03

### 修复
- **代理构建日志收敛**：移除 2.x 入口里逐代理的临时诊断输出，`COHUB_V2_DIAG=1` 仍保留代理/工具/上下文注册的汇总记录。

### 文档
- **新增「升级陷阱」说明**：1.x 会把 13 条代理配置写进全局 `opencode.json` 的 `agent` 字段；2.x 中该字段在插件 `agent.transform` **之后**应用，会静默覆盖 `oh-my-opencode-cohub.json` 的模型设置。README 与包 AGENTS.md 补充迁移步骤（`plugin`→`plugins`、删除 `agent` 块、清理 `plugins/oh-my-opencode-cohub.bak-*` 残留）与自查方法。

## [1.20.0] - 2026-11-03

### 新增
- **OpenCode 2.x 支持**：新增 `./server` 入口（`src/v2/`），通过 `package.json` 的 `exports` 与 1.x 根入口共存——2.x 优先解析 `./server`，1.x 只读根导出，同一 npm 包服务两代宿主。
- **兼容适配层**：`src/v2/compat.ts` 把 2.x 的 `ctx` 反向适配为 1.x 的 `PluginInput`（`path/body/query` 调用风格），使上下文引擎、任务追踪、编排引擎、council 全部零改动复用。
- **事件桥接**：`src/v2/events.ts` 把 2.x 的事件模型映射回 1.x 语义（`session.retry.scheduled` → `session.status`、`session.execution.failed` → `session.error`，`sessionID` 补齐到 `properties.info.id`）。
- **定义转换**：`src/v2/adapt.ts` 统一 v1 → v2 的词汇差异：`prompt` → `system`、`'prov/model'` → `{ providerID, id, variant }`、`permission: { tool: effect }` → `permissions: [{ action, resource, effect }]`、`temperature` → `request.body.temperature`。
- **中立工具形状**：`src/tools/portable.ts` 让 `council_session` / `close_job` 不依赖任何宿主包，由入口层分别包装成 1.x 的 `tool()` 与 2.x 的 `ctx.tool.add()`。
- **2.x 可观测量**：`COHUB_V2_DIAG=1` 时把代理/工具/hook 注册结果写入临时日志，便于在真实宿主中核对。

### 变更
- **工具包装改为按需加载**：`src/index.ts` 的 `@opencode-ai/plugin` 从静态 import 改为动态 import。2.x 宿主不装该包，静态导入会让整个模块图解析失败（`Cannot find package`），即使那段代码不会执行。
- **`hooks.portableTools`**：工厂额外返回中立形状的原始工具定义，供 2.x 入口消费；1.x 的 `hooks.tool` 行为不变。

### 修复
- **代理配置读取**：适配层同时支持 `{ name, config: {...} }`（工厂内部 agents 数组）与 `{ name, mode, prompt, ... }`（工厂返回的扁平 `agent` 记录）两种形态，修复扁平形态下 prompt/mode/model 全部丢失的问题。

### 测试
- 新增 `src/v2/{adapt,events,compat}.test.ts` 共 35 个用例，覆盖模型解析、权限合并、prompt 映射、事件映射与入参折叠。
- 全量 554 个测试通过。

### 验证
- 在 OpenCode Desktop **2.2.5** 真实二进制上验证：13 个代理注册成功（含 `co-orchestrator-gpt`），prompt 长度与 1.x 基线逐项一致（8753 / 4061 / 3470 / 2532 等）；2 个工具注册成功；`session.context` 注入生效（system 4 → 6 段）；`experimental.idle` 与事件流均触发；实际会话以 `co-orchestrator` 身份运行。

## [1.19.1] - 2026-10-19

### 新增
- **同工作树构建互斥**：bash hook 自动识别构建命令并加互斥锁；同一 worktree 串行，不同 worktree 并行无干扰。
- **构建锁模块**：`src/task-manager/build-lock.ts`，基于 `fs.openSync('wx')` 原子创建 + pid 陈旧检测 + 30 分钟 TTL 兜底。

### 修复
- **状态文件并发竞争**：`cohub-shared/src/fs-atomic.ts` 临时文件名由固定 `.tmp` 改为 pid+随机数后缀，避免多会话互相覆盖。

### 文档
- `orchestrator-gpt.md` / `fixer.md`：新增构建互斥行为说明。
- `README.md`：新增构建互斥特性与独立 worktree 建议。

## [1.19.0] - 2026-10-19

### 新增
- **co-orchestrator-gpt**：GPT 专用 orchestrator 变体，独立 agent；DS 的 co-orchestrator 提示词与行为保持不变。
- GPT 变体采用"先最小修复 → 先定向验证 → 再查漏补缺"的节奏；分诊、阶段划分、验证级别由 co-planner 输出，orchestrator 保持纯调度。
- CLI 安装模板同步 13 个代理，为 co-orchestrator-gpt 分配重型模型/variant。

### 变更
- `close_job` 权限扩展至 co-orchestrator-gpt（运行时权限分支与 job-control 纵深防御同步）。
- TUI 兜底代理列表加入 co-orchestrator-gpt。
- 文档同步：包 README、包 AGENTS、.rules/05、根 README、根 AGENTS。

### 测试
- `routing.test.ts` 新增 GPT 变体断言（分诊归属、阶段性修复、批准语义、验证分级、纯调度约束）。
- `job-control.test.ts` 新增 co-orchestrator-gpt 调用 close_job 的权限放行用例。

## [1.18.8] - 2026-10-17

### 变更（⚠️ 行为变更）
- **依赖摘要按父会话隔离**：`DependencyResult` 新增 `parentSessionId` 字段，上下文引擎按父会话过滤后取最近 N 条依赖结果——不再混入同 Instance 内其他父会话的近期任务摘要；`captureResult` 支持可选 `parent`，缺失/为空时正常捕获但不写入传播缓存；生产唯一调用点透传 `parent` 并保留 `notBefore`
- **诚实声明**：隔离范围是「同 Instance 跨父会话」——不同父会话的任务摘要互不串入；同一父会话内仍是近期任务摘要，**不是**真实任务依赖图

### 变更（测试决策提示词约束）
- **验证范围由 orchestrator 委派指令明确指定**：fixer 只执行指定验证范围，不自行扩大全量；默认策略为已知失败先集中归因并修复、定向收敛后再按影响范围扩大；代码/测试/配置/环境状态与验证目标相同且无新理由时不重复验证，报告/复用已知结果
- **状态相同判定**不以 git diff 文件名为准，不自动忽略配置/文档等非源码变更对验证的影响
- **合理例外**（用户明确要求复验、TDD、竞态/稳定性计划性重复、合并/跨模块验证、有明确诊断目的的扩大）需说明目的与范围
- **边界**：不设置「全量永远只跑一次」上限、不把测试总次数当浪费；文本约束不承诺能强制模型行为（仅减少不必要重复的默认策略）
- **planner 方案须写明验证范围（定向/全量）与扩大条件**；保持既有约束：只调度、修改 Wave 不验证、真实依赖并行

### 测试
- `routing.test.ts` 新增 9 项测试决策契约断言（验证范围、扩大条件、复用已知结果、合理例外、边界条款、planner 注明范围）
- `engine` 新增 5 个父会话过滤行为用例；`index.test.ts` 新增 1 个真实入口 idle 隔离用例（after 侧由既有早到 idle 传播覆盖）

## [1.18.7] - 2026-10-17

### 变更（⚠️ 行为变更）
- **默认不再注入历史文件与依赖上下文**：所有代理上下文策略默认改为 `none`，`dependencyPropagation` 默认 `false`——默认不再读取父会话历史文件、不再注入历史文件内容 / 历史决策 / 历史错误 / 依赖摘要
- **显式 opt-in 保留**：显式配置的 context 策略与 `dependencyPropagation` 开关能力完整保留，需要历史上下文或依赖注入的代理可显式开启
- **去目标空壳与重复**：编排契约移除 goal-only 空目标壳与重复目标，保留实质契约内容

### 修复
- **后台任务 idle 早于 after 绑定时不再漏捕获结果 / 质量 / token 采样**：任务在 `tool.execute.after` 完成子会话绑定前先收到 `session.idle` 时，由 after 绑定后的有界核验兜底补齐结果捕获、质量回写与 token 采样，不因早到 idle 遗漏
- **修复 Windows 8.3 短路径（`RUNNER~1` 等含 `~` 目录段）被路径正则截断为伪文件**：路径提取正则的路径段字符类与相对路径首段接受 `~`，结构化路径与正则完整匹配以精确原字符串同键去重——不再出现「完整路径 + `~` 截断伪路径」两个文件条目导致 summary 预算按 2 个文件均摊减半（默认预算 2000 时单文件累计读取从 8004 恢复为 16004）

### 工程
- **新增本包 CI 校验工作流**：`.github/workflows/opencode-check.yml`——PR / push 路径过滤本包与 workflow 自身、支持 `workflow_dispatch`；仅 `contents: read` 权限，不触发发布；Node 24 + Bun 对齐发布工作流，npm 缓存依赖本包 package-lock；工作目录本包；步骤 npm ci → `npm run build`（先生成提示词）→ `npm run test`（即 `bun test ./src`）→ `npx tsc --noEmit -p tsconfig.json`；Ubuntu / Windows 双平台；同分支重复 run 自动取消，不阻断发布工作流

### 测试
- 更新上下文 / 契约 / 入口 / 统计默认策略断言，对齐「默认 none、显式 opt-in」行为；追踪看板结果记录机制不受影响，继续按原有机制记录

## [1.18.6] - 2026-10-16

### 变更
- **委派粒度优化**：主代理纯调度禁止条款原样保留；探索与修改任务改为先按交付目标聚合再决定并行数——同一目标的多项读/搜或紧耦合操作交单个子代理内部并行工具并汇总结论；可独立执行/独立验收且无实依赖的工作单元才并行子代理，共享总目标或基础上下文不强制合并，不按文件数/操作数拆分
- **Planner 两层并行语义**：明确区分「单个子代理内部的工具并行」与「独立工作单元之间的代理并行」，规划提示词同步表述
- **提示词契约测试**：新增 15 条契约覆盖委派与规划提示词内容（主代理禁止条款、聚合与并行语义）；内容契约仅校验提示词文本与生成流程，不代表模型实测或省 token 比例
- 上下文预算 200K 不变；无运行时路由器或权限变更

## [1.18.5] - 2026-10-16

### 变更
- **子会话复用软预算提示（默认 200,000 输入 token）**：看板 Reusable Sessions 追加「复用建议」列，三态展示——已采样未超阈值「最近输入 N」、严格超阈值「超预算，不建议复用」、采样缺失/未知「输入未知」；仅为软提示，不强制换会话、不清空历史、不删合法 task_id，不声称自动压缩；阈值可经配置 `reuseBudget.maxInputTokens` 调整、可 `enabled: false` 关闭（关闭时看板与旧版一致）；复用条件收紧为「同一任务紧接续作且原会话上下文仍必要」，跨任务/阶段新建会话，交接只保留目标、关键结论、文件位置与未解决问题
- **captureResult 有界读取与「可确认最新」采样**：子会话结果捕获改为 limit=20 有界读取；复用采样仅当存在带数值 time.created 的 assistant、无时间缺失消息、且最大时间唯一（无并列）时写入——三字段非负有限且求和不溢出才取归一化输入（input + cache.read + cache.write），任何不确定情形一律「未知」而非 0，绝不捞旧消息回填或伪造新鲜度（sampledAt 只用消息真实 time.created）
- **摘要时间优先回退**：keyOutput 优先取最大有效 time.created 候选组的 text，乱序/并列/缺时间时稳定回退，不再误取数组尾旧消息；未知采样不破坏摘要
- **精简交接与大输出提示**：orchestrator 规则 4「上下文预算与子会话复用」——委派时先定位再定向读大文件（offset/limit/分片），完整日志/证据保留位置、回传结论与必要片段，不截断测试错误、不破坏证据；子代理输出短而足够验收即可，不机械统一字数上限，用户显式要求完整输出时按要求输出

### 修复
- build 脚本 `--external` glob 参数（如 `"@opencode-ai/plugin/*"`）加引号，修复 Windows shell 通配符展开导致的构建问题

## [1.18.4] - 2026-10-16

### 文档
- README 补齐 1.15.1 至 1.18.4 版本变更记录：
  - 编排与并行 Wave：无依赖、无共享可变状态冲突的任务同消息并行派发，Wave 仅展示依赖层次、不构成整体等待屏障
  - 上下文读取与诊断配置：`summaryReadMode`（bounded 默认 / full 可选）与 opt-in 诊断开关（环境变量 / 配置文件）的配置说明
  - 任务取消与超时：任务生命周期精确关联与真实收尾说明；后台任务超时清理为兜底例外（非依赖级联取消）
- 仅文档修订，无运行时 API / TUI / MCP 变更。

## [1.18.3] - 2026-10-16

### 变更（提示词并发语义修正）
- 移除编排提示词中默认 2-3 / 固定数量 / 强制分批的限制：无依赖、无共享可变状态冲突的任务在同一条消息中同时派发，不以任务数量/文件数量或猜测的容量预先限制（容量未知不构成串行理由）
- Wave 仅展示依赖层次，不构成整体等待屏障：任务实际前置依赖完成且无共享可变状态冲突即可派发，同次所有已就绪任务同时启动，不等无关的慢任务
- 同文件独立只读可并行；仅真实写冲突（多写）或要求特定文件版本/读取结果的读写任务按实际冲突与依赖串行，其他任务不陪等
- 保留真实 429/TPM 限流反馈处理（尊重 retry.next / Retry-After）、有限重试、后台已启动任务不重复派发、定向规则分析与已核实事实复用

仅提示词文案调整，无运行时 API / TUI / MCP 变更，无自动 DAG 调度新增。

## [1.18.2] - 2026-10-16

### 修复
- **任务生命周期精确关联与真实收尾**：`tool.execute.before/after` 按 `(parentSessionID, callID)` 精确配对，消除共享别名回退；后台任务终态不再仅凭 `session.idle` 判定，需有界读取（`session.messages` limit=10）验证最新 assistant 明确结束/失败/取消才收尾，读失败/空/无终态信号/未知 finish 一律保持 running，不假成功
  - 复用子会话：已结束历史不阻碍唯一活动归属，按调用精确终结；消息时间晚于本轮调用开始的新鲜度边界防止旧完成消息抢新调用
  - 宿主 promotion：after 原生 metadata `background:true` 精确升级后台任务（不从输出文本推断）；首次 child 绑定前的早到 idle 由 after 绑定后补一次有界核验兜底
  - 原生 subtask 失败路径：after 结果 `undefined` 不再被当作成功，保留 running/unknown 等原生精确终态；`message.part.updated` 关联优先 `(parent, part.callID)`、兼容已登记 `(parent, part.id)`，两键命中不同 alias 拒绝歧义
  - 精确取消与质量回写：`close_job` 真实取消经第 4 回调同步内部状态并精确刷新父会话；质量回写按调用快照复核，不再按子会话首条匹配旧历史
  - 内部状态机诚实镜像原生 task 生命周期，不激活自动调度/自动重试；重复注册用预检避免异常路径

### 新增
- 上下文读取 `summaryReadMode` 支持 `bounded`（默认）与 `full` 可选：`bounded` 按预算读取，每文件正文窗口硬上限 1 MiB，另读 4 字节 lookahead，超限保守截断；UTF-8 安全仅指读取窗口边界；`full` 可显式回退
- 限流/网络错误分类器（rate_limit / retryable_network / other，仅信息透传不控制原生重试）与 opt-in 任务生命周期诊断（默认关闭，字段白名单与长度截断；分类摘要不携带原始错误正文或 headers）
- 编排提示词按需增量取证与分批软策略，替代无预算的批量整读

### 测试
- 新增集成回归（隔离 HOME 子进程）覆盖：并发乱序精确配对、复用收尾/歧义、宿主 promotion、早到 idle 补核验、after undefined、part.id 兼容关联、取消与质量写回、finish 中间轮/未知值/不成功结局分类、diag 默认关闭与开启结构化记录；tracker 侧固定种子随机序列与精确 callID 命中不变量保留

## [1.18.1] - 2026-10-16

### 修复
- **修复 Background Job Board 跨会话泄漏**：`messages.transform` 注入时未向 tracker 传父会话 ID，tracker 回退到最近一次 tool hook 收到的全局父会话，导致 A 会话的 Board 注入 B 会话的任务
  - `src/index.ts`：仅当 `sessionID` 为非空字符串时才注入 Board，并显式将当前 `sessionID` 传给 `getBoardText`，避免全局回退
  - `src/task-manager/tracker.ts`：`getBoardText` 参数由可选改为必传 string，移除 `_currentParentSessionId` 全局回退；未知/无效 ID（无参、空串、null、非字符串等）一律返回空、不注入任务

### 新增
- 会话隔离回归测试 14 个：
  - `tracker.test.ts` 新增 8 用例：父会话隔离 3（A/B 交错注册各自只看自己任务、未知会话返回空、嵌套 A→C→D 各直接父互不聚合孙任务）+ 空值/非法值 5（无参 / 空串 / null / 0 / 123 均不回退最近全局父会话）
  - 新增 `index.test.ts` 真实插件入口回归 6 用例：每用例经隔离临时 HOME 子进程加载真实插件、调用真实 `tool.execute.before` 与 `experimental.chat.messages.transform` hooks，验证 A/B 交错不泄漏、无任务会话不注入 Board、sessionID 缺失/为空不泄漏、空 content 补占位后 Board 仍可注入、非 user 消息不改写、嵌套 A→C→D 保持直接父不聚合孙任务

## [1.18.0] - 2026-10-16

### 变更（⚠️ 行为变更）
- **上下文注入诊断日志改为 opt-in，默认关闭**。此前每次委派都会向 `os.tmpdir()/opencode/ctx-diag.log` 同步写盘（`statSync` + `appendFileSync`），阻塞 opencode 主进程事件循环（实测 ~0.65ms/次委派）。
- 开启方式（二选一，环境变量优先）：
  - 环境变量 `COHUB_CTX_DIAG=1`（`=0` 强制关闭）
  - 配置 `~/.config/opencode/oh-my-opencode-cohub.json` → `{ "diag": { "enabled": true } }`（项目级 `.opencode/oh-my-opencode-cohub.json` 同样支持）
- 需继续排查上下文注入问题的用户请显式开启；开启后日志**路径与字段不变**，排查习惯不受影响。

### 修复
- 修复诊断日志的「读全文 + 重写」循环：旧逻辑「超 50KB → 读全文 → 重写末 30 行 → 立即又追加」，导致反复全量读+全量写；改为「异步追加 + 累计写入超 256KB 时压缩一次，且只读 64KB 尾部窗口」，文件体积有硬上界且不再全量读写。
- 诊断日志写入改为异步串行队列（`fs/promises`），不再阻塞事件循环；文件创建时使用 mode `0o600` 收紧权限。
- **oracle / council 提示词改为按需取证读取（软预算）**：替换原先无预算的批量整读指令。先确认问题与差异范围，分支审查优先利用调用方提供的 diff/stat/numstat 差异材料或现有只读工具定点定位（Grep 查符号/调用处、Read `offset`/`limit`），默认单次 Read 150–200 行，批次输出以 ≤30000 字符为软目标而非硬截断；保留互不依赖的定位搜索与片段读取并行，预留约 20% 上下文余量，大方法、关键生命周期/锁/异常/回调、跨文件不变量允许说明必要性后补读乃至整读，禁止因省预算把未核实项当安全；不新增硬轮数、不默认追加子代理，最终简明列出证据覆盖范围与未核实假设。多模型共识职责不受影响。

### 新增
- 新增 `src/context/diag-log.ts`：诊断日志开关解析（env > 配置 > 缺省关闭）与异步有界写入实现；`CoHubConfig` 新增可选字段 `diag`（缺省即安全，旧配置文件无需改动）。
- **规则分析代理接入仓库根 `.rules/` 规范发现**：
  - `co-rule-project` 职责扩展：从项目根目录（首个含 `.git` 的祖先目录）到当前目录逐级发现 `AGENTS.md` / `CLAUDE.md` / `AGENTS.local.md` / `CLAUDE.local.md` 及该级 `.rules/*.md`（存在则按文件名升序全部读入），越靠近当前目录优先级越高（就近覆盖）；输出实际读到的文件清单 + 内容摘要 + 与当前方案的遗漏/冲突，未读到任何规范时明确报告
  - `co-rule-user`：用户级 `~/.config/opencode/AGENTS.md` 不存在或为空时明确报告，不得默默返回空分析
  - `co-rule-app`：未指定文件时提示先由 `co-rule-project` 完成项目级规范发现或明确指定 `.opencode/rules/` 下要分析的文件名，不得自行猜测或扫描目录；仓库根 `.rules/*.md` 明确归属 `co-rule-project` 分析范围
  - `co-orchestrator`：`co-rule-project` 代理描述同步为「分析项目 AGENTS.md / .rules/*.md 等仓库级规范」

## [Unreleased]

## [1.17.0] - 2026-09-16

### 新增
- 新增 `co_ocr_review` 工具，`co-oracle` 可选调用 [alibaba/open-code-review](https://github.com/alibaba/open-code-review) 做结构化静态审查（逐行评论 + 类别 + 严重级别）
- 严格软依赖设计：未安装 OCR CLI 时返回引导提示并自动回退到原生审查方式，不影响任何现有功能

### 变更
- `co-oracle` 提示词新增「OCR 辅助审查」段，明确 preview 优先原则以控制双重 token 开销
- 工具权限收敛：`co_ocr_review` 仅 `co-oracle` 可调用（代码层 + 权限层双重防御）

## [1.16.0] - 2026-09-15

### 新增
- 新增 `PARALLEL_TOOL_INSTRUCTION` 并行工具调用总则，经 `experimental.chat.system.transform` hook 统一注入，覆盖全部 12 个代理（含未来新增的代理）

### 修复
- 修正 `co-observer` 提示词中唯一的串行指令（「逐一分析」→「并行读取」）
- 修正并行总则中与 `co-orchestrator`「禁止使用 bash」硬性规则冲突的措辞

### 变更
- 并行工具调用指导从「分散硬编码至 5 个提示词文件」升级为「hook 统一注入」，提示词源文件不再重复承载该指令

## [1.15.3] - 2026-09-15

### 变更
- 上下文引擎 `fillContextAsync` 缓存机制改为 in-flight promise 去重：并发同 key 调用共享同一请求，settle 后自动清理，兼顾去重与无脏读
- `co-explorer` 提示词新增「搜索策略」段落：首轮宽泛并行、最多 4 轮、结果收敛规则、glob→grep→read 优先级
- 上下文引擎测试重写为 8 个用例，覆盖并发共享、跨批次无脏读、失败重试、跨 session 隔离

### 修复
- 修正 `co-observer` 兜底模型残留（`codermxtest/gpt-5.5` → `deepseek/deepseek-v4-flash`），`src/tui.ts` 与 `README.md` 同步

## [1.15.1] - 2026-09-03

### 变更
- README 对齐 v1.15.0 现状：
  - 移除虚假功能描述（OpenSpec + Superpowers 死板路由）
  - 新增「编排引擎」章节（状态机/重试/契约/调度器 + 工具权限 + 上下文 4 策略 + 注入膨胀防护 + 质量回送 + stats）
  - 工作流章节重写为 Wave 波次分组并行模式
  - 版本历史补齐 v1.13.0 ~ v1.15.0

## [1.15.0] - 2026-09-03

### 新增
- 子代理并行工具调用指令：让 fixer/designer/librarian/rule-app/explorer 在调用工具时尽可能合并并发调用
  - fixer/designer/rule-app：需改/读多个文件时，同一条消息并行 read 所有目标文件
  - librarian：同一消息并行调用 context7 + gh_grep + websearch
  - explorer：在并行搜索基础上补"并行读取多个匹配文件"
  - 约束：并行仅限互相独立的调用，有依赖的仍串行

## [1.14.1] - 2026-09-03

### 修复
- 修复 Dependabot 安全漏洞（3 high + 1 moderate，均为传递依赖）
  - `brace-expansion` 2.1.2 → 2.1.4（DoS 内存溢出）
  - `browserslist` 4.28.5 → 4.28.9（无界内存增长 / 原型写入）
  - `toml` 4.1.2 → 4.3.0（无界递归 DoS）
  - `baseline-browser-mapping` 2.10.42 → 2.11.21（进程终止 DoS）
  - 全部为 patch/minor 升级，零 breaking risk；仅更新 package-lock.json

## [1.14.0] - 2026-09-03

### 变更
- 引入「修改 Wave vs 验证 Wave」区分，并行改文件不再各自编译：
  - fixer.md：验证策略场景区分——多文件并行修改 Wave 只改不编译（注明"验证待统一执行"），单文件独立任务正常自验
  - orchestrator.md：执行清单新增区分修改/验证 Wave 检查项；委派修改 Wave 的 fixer 必须注明"只修改不验证"
  - planner.md：Wave 模板标注"仅修改，不编译/测试 — 验证在下一 Wave"
- 多文件修改完成后统一编译一次，避免 N 个并行 fixer 各自跑 build 互相等待/失败

## [1.13.2] - 2026-09-03

### 修复
- 根治 CoHub 注入导致的 task prompt JSON 超长问题（`Unterminated string in JSON`，84K+ 处截断）
  - 总量兜底：`enforcePromptBudget` 拼接超 12,000 token 时降级为裸用户 prompt，JSON 从根上不再超限
  - CONTRACT 去重：`stripExistingContracts` 一次清空历史残留 30~80 个契约块
  - 错误防滚雪球：单条错误 ≤200 字符 + 渲染总量 ≤600，失败原文不再整段带入下一条
  - 依赖截断：captureResult 500→200 + 渲染端双保险
  - 无关文件过滤：denylist 精确锚点，不误伤同名项目源码
  - Job Board 折叠 15 条 + `pruneTerminalJobs` 接入运行时清理 30 分钟终态任务

## [1.13.1] - 2026-09-03

### 变更
- 重构调度/规划/审查三个核心代理提示词，引入 Wave（波次）分组并行执行模式
  - planner.md：输出格式改为按依赖关系分 Wave 1/2/3...，同一 Wave 内任务可全并行
  - orchestrator.md：调度执行改为"按波次并行"，同一 Wave 任务一次消息同时启动
  - oracle.md：新增结构化审查报告格式，要求多文件审查时先一次性并行读取再综合分析
- 解决 planner 输出扁平串行列表 → orchestrator 逐个执行 → 不并行的问题

## [1.13.0] - 2026-09-03

### 新增
- **编排引擎（Orchestration Engine）**：`src/orchestration/` 6 个模块 ~580 行，通过代码级保障 orchestrator 编排可靠性
  - 状态机引擎（engine.ts）：六状态 DAG（pending→ready→running→completed/failed→pending/cancelled），级联取消
  - 重试管理器（retry.ts）：指数退避 + 降级路由，按 agent 类型配置重试策略
  - 上下文契约（contract.ts）：`<!-- CONTRACT_BEGIN/END -->` 标记块，子代理间结构化上下文传递
  - 调度器（scheduler.ts）：全局并发控制，maxConcurrency=20，DAG 依赖自然控制并行度
  - 集成入口（index.ts）：工厂函数 + 3 个 hook 集成点（tool.execute.before/after + event）
  - orchestrator 提示词更新为"引擎驱动"工作流
- `close_job` 工具：主代理可按 Session ID 或任务别名真正中止卡住的子代理后台任务（session.abort + 任务状态同步），仅 co-orchestrator 可调用，其余代理配置层 deny 双层防护
- 定时清理增强：超时后台任务自动执行真实 abort，不再残留幽灵 running 状态
- TaskTracker 新增 abortJob 方法与幂等守卫；cleanupStaleJobs 返回超时会话列表
- 新增 tracker 单元测试 10 用例（pending abort / 重复 abort 幂等 / 终态守卫边界）

### 变更
- fixer/designer 提示词新增"最小实现自查阶梯"（复用优先、拒绝投机抽象；安全与验证永不省略）
- oracle 审查清单新增"该删没删的代码"与"过度工程检测"维度
- 默认并发上限从 5 提升到 20，让 DAG 依赖和 orchestrator 规则自然控制并行度

### 移除
- （无）

## [1.13.0-beta.1] - 2026-08-27

### 新增
- `close_job` 工具：主代理可按 Session ID 或任务别名真正中止卡住的子代理后台任务（session.abort + 任务状态同步），仅 co-orchestrator 可调用，其余代理配置层 deny 双层防护
- 定时清理增强：超时后台任务自动执行真实 abort，不再残留幽灵 running 状态
- TaskTracker 新增 abortJob 方法与幂等守卫；cleanupStaleJobs 返回超时会话列表
- 新增 tracker 单元测试 10 用例（pending abort / 重复 abort 幂等 / 终态守卫边界）

### 变更
- fixer/designer 提示词新增"最小实现自查阶梯"（复用优先、拒绝投机抽象；安全与验证永不省略）
- oracle 审查清单新增"该删没删的代码"与"过度工程检测"维度

### 移除
- （无）

## [1.13.0-beta.0] - 2026-08-26

### 新增
- council 共识机制鲁棒性升级：失败分类、重试决策表、共识检测（≥⌈2n/3⌉）、共享重试预算、前馈降级、自适应参数、协商轮次驱动态收敛
- 新增工具模块：adaptive-params（自适应调整 retries/timeout，带限幅+滞后防振荡）、model-stats（模型级失败历史）、quality（assessQuality 质量判定）
- CLI 新增 `stats [N]` 子命令，展示任务成功率/延迟/token
- summary 策略真正注入截断正文，truncateByTokens 中西文 token 估算
- TUI 读 State 轮询退避 + 独立 spinner 定时器
- docs/control-architecture.md：CoHub 多级分层控制架构文档
- 新增 6 个测试文件覆盖共识/质量/统计/截断逻辑

### 修复
- council_session 工具权限管控：仅 co-council 可调用，其余 11 代理配置层 deny + 运行时白名单纵深防御（原 orchestrator 等代理会尝试调用并报错）
- 任务质量回送闭环：子代理结果经 assessQuality 评估后回送到调度

### 变更
- src/config/loader.ts：Council 类型改为从 council.ts re-export，消除双定义漂移
- package.json test script 改为 `bun test ./src`（限定测试目录）

### 移除
- （无）

## [1.12.13] - 2026-08-07

### 修复
- 修复 messages.transform 仅对最后一条 user 消息做占位修复，恢复含 file-only 历史消息的旧会话时触发 API `messages.N: all messages must have non-empty content` 错误

## [1.12.12] - 2026-08-04

### 变更
- 子代理模型降级为 Flash：co-oracle、co-council、co-planner 从 deepseek-v4-pro 改为 deepseek-v4-flash（适配 DeepSeek-V4-Flash 2026-07-31 Agent 能力增强，优化扣费）

### 修复
- 修复 Board 诱导子代理会话复用：非背景任务完成即标记为已调和，不再暴露 session ID

## [1.12.11-beta.0] - 2026-07-31

### 修复
- 修复 Board 诱导子代理会话复用：非背景任务完成即标记为已调和，不再暴露 session ID

## [1.12.10] - 2026-07-31

### 修复
- 移除 `coreRulesInjectionText` 注入逻辑，修复 Orchestrator 提示词泄漏到子代理的问题

### 变更
- orchestrator 提示词优化：增强并行调度策略，新增四阶段并行决策框架，验证阶段 @co-oracle 与 @co-designer 并行
- orchestrator 提示词增强并行退火机制：执行前检查清单 + 退火警告 + 自检清单并行项

## [1.12.9] - 2026-07-29

### 修复
- install 后 OpenCode 报 `tool_use ids found without tool_result`：删除 messages.transform 全量兜底逻辑，避免破坏含 tool_use 块的 assistant 消息结构
- messages.transform 核心规则注入包裹标记（`--- 核心规则提醒 ---`）被发送给 AI 模型：去掉包裹标记，仅保留提示词内容
- install 架构缺陷：改为 `npm install` 到 `~/.cache/opencode/packages/` 缓存目录，含完整 node_modules 依赖树
- opencode.json plugin 条目改为带版本号格式 `oh-my-opencode-cohub@x.y.z`，已有条目自动更新版本号
- orchestrator 角色定义与规则1 流程不一致：补上"委派信息收集"步骤
- critical_rules 注入可能受覆盖影响：改为注入完整内置常量，不受外部配置覆盖
- publish CI 因 `package-lock.json` 版本不同步失败：`npm ci` 改为 `npm install`

### 变更
- 删除 `copyPluginFiles`/`copyRecursive`，不再手动复制 dist 到 plugins 目录
- 回退 v1.12.7-1.12.8 双保险架构（install 仅写 mode+description，model/variant 由 config hook 注入）
- CI publish 增加 prerelease 自动检测 `--tag beta`

### 新增
- `uninstallCoHub` 新增清理 `~/.cache/opencode/packages/` 缓存目录 + 旧 `~/.config/opencode/plugins/` 目录
- hub config 支持项目级覆盖（`.opencode/oh-my-opencode-cohub.json` > `~/.config/opencode/oh-my-opencode-cohub.json`）
- 全链路诊断日志：config hook / syncAgentConfig / messages.transform 均打印注入状态预览

## [1.12.6] - 2026-07-29

### 修复
- 修复子代理 `@` 不可见/无法调用：OpenCode 1.17.20 不从 `return { agent }` 发现代理，改为安装时将全部 12 个 co-* 代理最简模板（mode + description）写入 opencode.json，model/variant 仍由 config hook 从 oh-my-opencode-cohub.json 注入

## [1.12.5] - 2026-07-29

### 修复
- `co-orchestrator` 主代理条目兜底：opencode.json 保留最小化条目（仅 `mode: primary` + `description`）确保 TAB 切换可靠，其余 11 个子代理完全由插件运行时管理
- 修正安装提示文案：`已注册到 opencode.json` → `由插件运行时管理`

## [1.12.4] - 2026-07-29

### 修复
- 纯 slim 架构：opencode.json 不写任何 agent 定义（包括 co-orchestrator），`mode: primary` 由 `return { agent }` 和 `config` hook 运行时提供，消除一切覆盖冲突

## [1.12.3] - 2026-07-29

### 修复
- 根除 agent model/variant 配置不生效：参照 oh-my-opencode-slim 架构，agent 定义不再写入 opencode.json，改由 config hook 运行时管理。config hook 改为 slim 风格合并策略（插件兜底 + 用户优先），新增 model/variant 防御回填；registerCoHubAgents 简化为安全清理（仅删除纯模板条目，保留用户自定义）

### 变更
- agent 架构重构：opencode.json 不再写入 agent 定义，消除与插件运行时配置的优先级冲突

## [1.12.2] - 2026-07-28

### 修复
- 修复 `opencode.json` 中旧版残留的 `model`/`variant` 字段覆盖 `oh-my-opencode-cohub.json` 配置的问题——`registerCoHubAgents` 升级时自动清理，确保配置分离生效

### 变更
- `install` 重复运行完全幂等：多次安装不会重复清理、不覆盖用户自定义 prompt

## [1.12.1] - 2026-07-28

### 修复
- 修复 `install` 升级时 `co-orchestrator` 的 `mode` 字段未从 `subagent` 更新为 `primary` 的问题——`registerCoHubAgents` 新增 mode 不匹配检测，自动同步 prompt 和 mode

### 变更
- `.gitignore` 新增 `*.tgz` 和 `references/` 忽略规则，防止误提交

## [1.12.0] - 2026-07-28

### 新增
- CLI install 完成自动输出 AI 配置文案，README 新增"方式三：复制文案交给 AI 配置"章节，用户复制粘贴给 AI 即可自动生成 `oh-my-opencode-cohub.json`
- `writeDefaultConfig()` 智能模型匹配：从 `opencode.json` 动态读取 provider/model，按重型（pro/max/sonnet/opus）/轻型（flash/mini/haiku）/设计/观察者关键词自动分配，无 provider 时生成带 `_comment` 的引导配置

### 修复
- 代理数量硬编码 13→12 修正（`src/cli/index.ts` 注释和 console.log）
- README 部首字符错误修复（`执⾏` → `执行`）

### 变更
- 删除 `DEFAULT_CONFIG` / `DEFAULT_MODELS` 硬编码导出，配置完全由外部文件管理
- `src/index.ts` 移除所有 agent `config` 中的 `model`/`variant` 硬编码，council 默认 preset 改为空对象
- `messages.transform` hook 新增防御性编程兜底（空 parts 补全、content 为空设占位、诊断日志）
- Orchestrator 工作流优化：方案制定由 Orchestrator 自身执行改为委派 @co-planner，规则分析策略移至信息收集步骤

## [1.11.1] - 2026-07-28

### 修复
- 修复 v1.11.0 中 `install` 覆盖 `opencode.json` 的问题——`readJSON` 不支持 JSONC 格式导致解析失败后创建空对象覆盖全部配置（包括 provider 和 agent）
- 修复 agent model/variant 与 `opencode.json` 存在冲突的问题

### 变更
- agent 架构重构：`opencode.json` 只存 agent 结构（description/mode/prompt），model/variant 由 `oh-my-opencode-cohub.json` 唯一管理，消除一切覆盖冲突
- `co-orchestrator` 改为 `mode: "primary"`，install 自动写入 `default_agent`
- 移除 v1.11.0 引入的 `syncAgentConfigToOpencode` 同步机制

## [1.11.0] - 2026-07-28

### 新增
- 插件启动时自动将 `oh-my-opencode-cohub.json` 中 agent model/variant 同步写入 `opencode.json`，解决 OpenCode 内部配置合并优先级导致用户覆盖不生效的问题（采用原子写入、类型守卫、诊断日志）

## [1.10.3] - 2026-07-25

### 新增
- co-rule-app 代理支持并行分片分析：Orchestrator 可按规则文件数量并行派发多个实例（每实例负责 1-2 个文件），替代原先的串行全量分析

### 变更
- orchestrator.md：新增"规则分析并行策略"指导段落，更新 @co-rule-app 子代理描述
- rule-app.md：从简短描述重写为完整的结构化代理定义，支持接收指定文件子集分析

## [1.10.2] - 2026-07-25

### 新增
- 新增诊断日志工具 `src/utils/log.ts`，异常信息写入 `~/.local/share/opencode/log/oh-my-opencode-cohub.YYYYMMDD.log`，按天轮转保留 7 天

### 修复
- 修复 `messages.169: all messages must have non-empty content` 错误——消息对象 `m.info` 增加可选链、`lastUserMsg.parts` 增加数组防御、`part.text` 安全拼接、`system.transform` 加 try-catch 容错
- 修复 `tracker label` 在 `description` 为空字符串时显示空白标签的问题

### 变更
- 所有 `throw` 异常消息统一加 `[oh-my-opencode-cohub]` 前缀，便于快速溯源
- 12 处静默 `catch {}` 和 `console.warn` 迁移到 `appendLog` 结构化日志文件
- `council.ts` 新增 `promptText` 空值断言防御
- 日志工具增加 `mkdir` 兜底、UTC 时区统一、`escapeRegex` 防御

## [1.10.1] - 2026-07-25

### 修复
- 修复 CI 发布缺失构建步骤导致 dist/ 版本号与源码不一致的问题

### 变更
- 发版技能文档同步更新，构建职责从本地转移到 CI
- 添加 @babel/core 版本锁定（overrides）

## [1.10.0] - 2026-07-25

### 新增
- CLI install 命令添加版本号显示，从 package.json 动态读取当前版本

### 变更
- 产品显示名称统一为 `oh-my-opencode-cohub`

## [1.9.3] - 2026-07-25

### 移除
- 移除 co-guardian 代理及 context-guard 上下文卫士模块（11个文件），回归精简架构

### 变更
- 代理数量从 12 个减少为 11 个
- 移除 context-guard 全部 hooks（event/chat.params/messages.transform/chat.message）
- CLI install 默认配置不再包含 co-guardian

### 修复
- 移除 filterEmptyMessages 幽灵消息过滤逻辑（该方案未能解决 empty content 错误）

## [1.9.2] - 2026-07-25

### 修复
- 修复上下文压缩产生幽灵消息（text part 全空）导致 LLM API 报 `empty content` 错误的问题，在 `messages.transform` 钩子入口添加 `filterEmptyMessages` 过滤

## [1.9.1] - 2026-07-25

### 修复
- chat.message hook 回复改为追加而非清空 parts，避免 LLM API "empty content" 错误

## [1.9.0] - 2026-07-25

### 新增
- messages.transform 末尾注入核心规则：从 orchestrator 提示词动态提取 `<critical_rules>` 并注入到消息末尾，利用 recency bias 对抗长会话注意力衰减

### 变更
- 核心规则注入采用单一事实来源：从 resolved prompt 正则提取，消除硬编码双写，用户覆盖提示词后自动同步

## [1.8.2] - 2026-07-24

### 修复
- Token 累计算法从覆盖改为累加（+=），修复阈值永不触发的问题
- 添加消息去重（防重播事件重复计数）

### 新增
- 上下文卫士菜单新增"稍后提醒"选项，阶梯阈值 20%→40%→60%→80%

## [1.8.1] - 2026-07-24

### 修复
- 安装脚本硬编码 agent 列表缺少 co-guardian，bunx install 无法注册该代理

## [1.8.0] - 2026-07-24

### 新增
- 新增 ContextGuard 上下文卫士模块：20% 阈值时主动弹出三选一菜单（自动压缩 / 会话压缩 / 分析迁移）
- 新增 co-guardian 子代理：启发式分析会话状态，推荐最优上下文处理策略
- CJK 中文 token 修正估算（1.8 chars/token），避免中文文本被低估 2-3 倍
- TUI 面板新增 co-guardian agent 展示

### 变更
- 拆除 PlanGate 方案批准门禁：orchestrator 回归纯提示词 + 用户选择模式
- Background Job Board：getBoardText 返回值类型优化，无任务时不再注入空表格
- oracle 提示词增强：新增 @council vs @oracle 选择指南

### 修复
- event hook sessionID 路径修正（properties.info.sessionID 替代 properties.sessionID）
- chat.message hook 改为 output.parts 直接变异（符合 SDK 类型签名）

### 移除
- 移除 PlanGate 门禁系统（plan-gate.ts / plan-gate-audit.ts 及测试文件）
- 移除 request_plan_approval 工具

## [1.7.0] - 2026-07-23

### 新增
- PlanGate 有界审计日志：记录批准生命周期事件（50 条环形缓冲区 + 原子写入 + fail-open）
- messages.transform 末尾注入核心规则：利用 recency bias 对抗长会话注意力衰减，不持久化

### 修复
- 修复 plan-execute 权限弹窗不弹出：co-orchestrator 配置新增 "plan-execute": "ask" 规则

## [1.6.0] - 2026-07-23

### 新增
- request_plan_approval 自定义工具：通过 OpenCode 原生权限确认框发起方案批准
- PlanApprovalManager 许可租约：generation 机制，新用户消息自动撤销旧批准
- tool.execute.before 可写代理执行门禁：未批准方案时拒绝 co-fixer/co-designer 委派
- system.transform 动态注入 plan gate 状态，每次 LLM 请求刷新

### 变更
- orchestrator 提示词升级：todowrite 状态锁 → 方案批准门禁，覆盖范围扩展至 co-designer
- 替代旧的 RuleInjector 周期性提醒机制（用户可见注入 → 程序化硬门禁）

### 移除
- src/rule-injector.ts：L2 周期性规则提醒注入器

## [1.5.3] - 2026-07-22

### 修复
- 修复 Background Job Board "reusable by alias" 指令导致 orchestrator 误用 alias 作为 task_id，session 复用不生效。重写为正向指引（用 Session ID 列），陈述传 alias 的真实后果（静默创建新 session 而非复用）
- 新增 task_id 防御拦截：非 ses_ 前缀的非法值在 tool.execute.before hook 中直接删除，不依赖 OpenCode 静默兜底

### 变更
- Background Job Board 输出格式重构：Active Jobs 字段重排（agent 在前，alias 后置加 alias= 标注），Reusable Sessions 改为表格格式
- 删除 Board 中未实现的"超时恢复"指令（运行中任务无 sessionId，功能从未存在）
- orchestrator 提示词优化：规则 3 强调"方案检查→使用 co-explorer 搜索→co-librarian 验证方案信息"

### 移除
- Board 中 "Timed-out running sessions are recoverable by alias" 指令（幻影功能）

## [1.5.2] - 2026-07-22

### 修复
- 诊断日志增加自动截断：超过 50KB 保留最后 30 条，防止无限累计

## [1.5.1] - 2026-07-22

### 修复
- 修复子代理上下文提取器使用不存在的 SDK Part 类型名（`tool_call`/`tool_result`），改为 SDK 实际 `type: 'tool'` + `state` 结构，使 Read/Edit/Write 等工具调用信息能正确提取
- 修复 `extractErrors` 中 `||` 短路语义问题，改为显式 `status === 'error'` 判断
- 修复诊断日志硬编码路径，改用 `os.tmpdir()`

### 新增
- 新增 `src/context/extractor.test.ts`，31 个单元测试覆盖 extractRelevantFiles / extractErrors / extractDecisions
- 升级诊断日志：注入完成后记录完整上下文（time/session/subagent/detailsPreview/detailsLen）
- 新增 `npm test` 脚本（`bun test`）

## [1.5.0] - 2026-07-22

### 新增
- L2 规则重注入：RuleInjector 模块，通过 chat.message hook 每 5 轮为 orchestrator 注入规则提醒
- L3 状态锁：规则 4（todowrite 状态锁），委派 co-fixer 前强制检查 todowrite 方案状态
- 自检清单：每次回复前强制逐条确认核心行为准则

### 变更
- orchestrator 提示词重构：核心规则从文件中间移到末尾（利用 recency bias），四条规则用 XML 标签包裹
- 规则 1 增加长会话警告，强调每次新需求必须重新执行分析→方案→确认→执行
- 自检清单从初版 4 条精简为 2 条核心检查
- event hook 拆分 session.deleted 分支，增加 RuleInjector 清理逻辑

## [1.4.0] - 2026-07-21

### 新增
- 子代理上下文共享系统：ContextEngine 完整生命周期，覆盖 registerContext → fillContextAsync → formatContextDetails → captureResult
- 四种上下文策略（none/relevant/summary/full），支持代理级默认 + 任务级 context_override 覆盖
- TaskContext 结构化上下文传播：相关文件、前置决策、错误信息、依赖结果自动在子代理间流转
- `📋 任务上下文` 自动注入子代理 prompt，无需手动拼接

### 修复
- 修复插件所有 hooks 失效：CHINESE_PROMPTS / CHINESE_INSTRUCTION 字符串被 export 导致 getLegacyPlugins() 抛异常
- 修复上下文注入未到达子代理：output.args.description 仅为 session 标题，改为优先写入 output.args.prompt
- 修复 fillContextAsync 竞态条件：异步调用未 await，导致上下文填充未完成子代理已启动
- 修复上下文详情未注入：formatContextDetails 返回值未追加到子代理 prompt
- 修复提取器无法从父 session 提取文件路径：新增文本扫描 + tool_call args 字符串值扫描

### 变更
- 简化 resolveStrategy 三段式条件判断为单行
- 空 catch {} 改为 console.warn 日志输出，避免静默吞错

### 移除
- 移除 CHINESE_PROMPTS / CHINESE_INSTRUCTION 的 export（改为内部常量）

## [1.3.0] - 2026-07-20

### 新增
- 提示词源文件迁移为 Markdown 格式（`src/prompts/*.md`），直接编辑更直观
- 新增 `scripts/generate-prompts.ts`，构建时自动将 .md 转换为 .ts 常量文件
- 用户自定义 .md 覆盖机制现已生效，支持项目级和用户级覆盖

### 修复
- 修复 co-oracle / co-librarian / co-explorer / co-designer / co-fixer / co-observer / co-planner / co-rule-user / co-rule-project / co-rule-app 共 10 个代理使用占位符而非完整提示词的问题
- 修复 `loadFileOverrides()` 死代码，运行时 .md 文件覆盖逻辑现在正确应用

### 变更
- `src/prompts/*.ts` 转为构建时自动生成，不再手动维护
- `package.json` build 脚本前置增加 `bun run scripts/generate-prompts.ts` 步骤
- `.gitignore` 新增 `src/prompts/*.ts` 忽略规则

## [1.2.4] - 2026-07-20

### 新增
- 子代理上下文共享系统：ContextEngine 三阶段流程（构造→注入→捕获），子代理启动时自动获取结构化上下文
- `src/context/` 模块：types / strategy / extractor / formatter / engine，5 个新文件
- 上下文策略：`none` / `relevant` / `summary` / `full`，静态默认 + 运行时 `context_override` 覆盖
- 子代理结果依赖传播：co-explorer 发现自动注入到后续 co-fixer 的上下文
- TaskTracker 自动 reconcile：新一轮任务启动时自动归档旧任务，Board 不再累积
- cancel_task 集成：取消任务立即标记为 cancelled 并从 Board 移除
- server 别名导出：兼容 OpenCode `PluginModule` 类型
- `getJobBySessionId()`：按子 session ID 查找 JobRecord

### 修复
- 防御 `output.args` 为 undefined 导致上下文标记注入 TypeError 被静默吞掉
- `contextConfig` 深合并 strategy 字段，避免用户部分覆盖时丢失默认策略
- `captureResult` 添加 `void` 前缀，消除潜在 unhandled Promise rejection
- `contextCleanupTimer` 在 dispose 中清理
- `CONTEXT_MARKER_PATTERN` 导入替代内联正则，消除重复定义

### 变更
- `JobRecord` 新增 `contextStrategy`、`dependencies` 可选字段
- `AGENTS.md` 补充 `src/context/`、`src/tools/` 目录说明
- 版本号 `1.2.0` → `1.2.4`

## [1.2.3] - 2026-07-20

### 新增
- GitHub Actions CI：推送 `v*` tag 自动构建并发布到 npm（OIDC 认证，零 token 管理）
- 版本一致性校验：CI 自动对比 tag 版本与 package.json 版本

### 变更
- 发版规范更新：使用 `npm version` + `git push --follow-tags` 简化发布流程

## [1.0.18] - 2026-07-15

### 新增
- `council_session` 工具：真正的多模型并行共识（`src/tools/council.ts`，628 行）
- Council 预设系统：支持多组 councillor 配置，可通过 `preset` 参数切换
- 兜底默认配置：无用户配置文件时自动使用 3-councillor 内置预设
- README 新增 Council 多模型共识配置章节（配置表 + 3 个预设示例）

### 修复
- councillors 不再引用不存在的 `councillor` agent，直接指定 model
- 重试逻辑扩展：覆盖 timeout、rate limit、503、429 等瞬态错误
- CLI `install` 自动写入 council 配置和 `council_session` 工具权限

## [1.0.17] - 2026-07-15

### 新增
- orchestrator 提示词新增 `@co-council` vs `@co-oracle` 选择指南（对比表格 + 决策规则 + 场景对照 + 反面教材）

### 修复
- 移除 `.idea/` 目录追踪，已加入 `.gitignore`

### 变更
- 移除 tool.execute.after 中的 DEBUG 日志写入

## [1.0.16] - 2026-07-15

### 新增
- 背景任务事件驱动跟踪：`event` hook 监听 `session.idle/deleted/error` 更新任务状态
- 30 分钟超时兜底清理（`setInterval` + `cleanupStaleJobs`）
- `extractChildSessionId`：从 tool output 提取子任务 session ID
- `updateByChildSessionId`：按子 session ID 精确匹配更新任务状态

### 修复
- 背景任务在 `tool.execute.after` 中被过早标记为 `completed` 的问题
- task 调度后 sessionId 匹配断裂问题

## [1.0.15] - 2026-07-14

### 修复
- `co-orchestrator` prompt 从简短占位文本改为完整 `ORCHESTRATOR_PROMPT` + 中文语言指令
- Agent 新增 `agent` 字段直接返回，确保 HTTP 服务器模式（Desktop App）兼容

## [1.0.14] - 2026-07-14

### 修复
- Agent 仅通过 `config` hook 注册导致 HTTP 服务器模式下不显示的问题
- 改为双重注册：`agent` 字段返回 + `config` hook 写入

## [1.0.13] - 初始发布

- 12 个 `co-*` 中文代理（co-orchestrator、co-oracle、co-librarian 等）
- 纯调度模式：Orchestrator 只使用 task/todowrite，文件操作全部委派子代理
- 中文注入：`experimental.chat.system.transform` 推送中文指令
- Background Job Board：`experimental.chat.messages.transform` 注入任务跟踪面板
- TUI 侧边栏面板
- CLI `install` / `uninstall` 命令
