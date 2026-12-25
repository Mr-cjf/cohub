# oh-my-codex-cohub

[CoHub monorepo](https://github.com/Mr-cjf/cohub) 的 Codex 原生插件：主编排技能 `cohub`、12 个中文代理技能、3 个 Git 工作流技能，以及 Council、Graphify 与 `cohub-agents` MCP 服务。源码以本目录为准，安装缓存由 Codex 管理。

## 安装

需要 Node.js 20+ 和支持 `codex plugin` 的 Codex CLI。无需安装 npm 依赖，也无需编译 Markdown 技能。

在仓库根运行：

```bash
npm run build:codex
npm run test:codex
npm run install:codex
```

等价的原生命令：

```bash
codex plugin marketplace add .
codex plugin add oh-my-codex-cohub@cohub
```

marketplace 位于仓库根 `.agents/plugins/marketplace.json`，插件源指向 `./packages/oh-my-codex-cohub`。安装完成后新开会话；桌面端若未发现新 marketplace，重启应用。源码或技能补齐后不会自动更新已安装副本，需重新运行 `npm run install:codex` 并在新会话加载新版本。安装脚本随后自动调用已有 `scripts/install-graphify-mcp.mjs` 补齐 Graphify 独立用户级 MCP（仅用于旧升级兼容，已有正确条目时幂等跳过；只转发配置路径，不设 `cwd` / 静态 workspace，见下文「Graphify 代码图（MCP）」）。用户配置文件无需重新安装；每次派发子代理时都会读取最新配置。

安装后在新会话检查真实工具发现：`ALL_TOOLS`（以及 `mcpServerStatus/list` / MCP 状态）应包含 `mcp__cohub_agents__cohub_prepare_agent`、`mcp__cohub_agents__cohub_audit_agent`，且会话提供 `list_agent_models` 与 `multi_agent_v1__spawn_agent` / `spawn_agent`。本版本实测 `cohub-agents` 原生注册可用；声明注册不等同于当前会话实际可用。若未加载或缺失，先重装并以新会话复验，不要手写项目路径或重复注册同名 MCP；仍未可用时停止显式派发并提示用户。Graphify 是独立用户级项，仅旧升级未补齐时运行已有 `node scripts/install-graphify-mcp.mjs` 即可，不阻塞代理派发。

## 默认编排入口

插件安装不会擅自修改全局指令。要让普通工程请求（例如部署状态、故障排查、测试和远程检查）默认先进入 Orchestrator，在仓库根运行：

```bash
npm --prefix packages/oh-my-codex-cohub run orchestrator:status
npm --prefix packages/oh-my-codex-cohub run orchestrator:enable
```

启用命令只维护 `~/.codex/AGENTS.md` 或当前生效的 `AGENTS.override.md` 中的 CoHub 受管区块，保留其他内容；重复启用幂等。禁用使用 `orchestrator:disable`。启用后新建 Codex 会话验证入口，旧会话不能据此判定已经加载。指导模式要求主代理准备任务包并委派至少一个相关 worker；它不提供主代理的权限隔离。严格模式需要宿主额外提供可靠的主/子代理身份和独立工具权限，当前版本不宣称已具备。

升级说明：已启用默认编排入口的用户，若新版本更新了受管区块（`BLOCK`），请在更新插件后于仓库根重新运行 `npm --prefix packages/oh-my-codex-cohub run orchestrator:enable`，刷新已有受管区块，再新建 Codex 会话验证。仅更新插件不会自动刷新已写入的区块。

旧个人版可在新版本验证成功后卸载：

```bash
codex plugin remove oh-my-codex-cohub@personal
```

同时移除 `~/.agents/plugins/marketplace.json` 中旧的 CoHub 条目和旧独立插件目录，保留其他个人插件。不要把安装缓存当成维护源码。

## 使用与能力

```text
用 CoHub 六步工作流帮我完成：<任务>
让 co-oracle 审查这段代码。
用 co-council 对这个方案做多模型共识分析。
```

主编排采用「理解 → 收集 → 规范分析 → 制定方案 → 调度执行 → 验证」，包含 ContextGuard 上下文包、任务看板和文件冲突纪律。

上下文默认策略：所有角色 ContextGuard 默认 `none`——委派只携带完整任务指令（目标只表达一次、必要输入、真实约束、验收），不按角色默认附加历史文件、决策、错误或依赖摘要；任务明确选择 `relevant`/`summary` 时才附加相应材料（数量与字符软预算见[效率规范](skills/cohub/references/efficiency.md)）。`none` 不表示零任务信息，也不等于 `fork_turns=none` 或 `fork_context=false`：宿主 fork 控制、模型/推理覆盖限制由原生 spawn 能力决定，模型选择只影响子代理，主会话 `ultra` 设置保持不变。

## 批量操作

普通任务只执行必要的理解、收集、规则分析、规划、执行和验证步骤；复杂任务可采用完整流程。Codex 版的规划、调度和执行技能共享[效率规范](skills/cohub/references/efficiency.md)与[批量操作规范](skills/cohub/references/batch-execution.md)：

- **文件**：集中搜索和读取，关联文件合并为一次补丁，同文件写入串行，保留用户及其他代理改动。
- **代理**：每次实际派发走 `prepare → spawn → audit`（`cohub_prepare_agent` → 真实原生 spawn → `cohub_audit_agent`），活跃队列、原生调用连续发送、容量补位与失败记账遵循[效率规范](skills/cohub/references/efficiency.md)的 `dispatch_prepare` / `dispatch_send` 契约。队列只缓存任务意图；补位、重试或配置变化后，发送前重新读取唯一全局配置并重新探测能力，绝不复用旧计划；能力或配置错误明确阻断，不可静默降级。插件不设并发数上限，但单包内容体量受[批量操作规范](skills/cohub/references/batch-execution.md)的「单包容量上限」约束（诉求 ≤3、模块域 ≤2，禁跨模块合成判定），超限拆包同批并行；实际启动间隔由宿主决定。
- **命令**：独立命令一轮并行调用，有依赖或共享生成目录、锁文件、测试状态时串行；逐项记录结果及运行会话。
- **验证**：执行批次可标记 `implementation-only`，整批写入结束后由指定负责人统一构建及测试，验证前保持 `implemented` 状态。
- **失败**：仅阻断失败项的下游，独立任务可继续；确认旧执行已结束并修复原因后，重跑受影响的任务和检查。

这些是调度与执行指令，使用当前会话实际提供的 Codex 原生工具与 `cohub-agents` MCP（仅 prepare/audit），不额外注册批量执行或宿主调度工具。不直接加载脚本的宿主按[子代理模型配置参考](skills/cohub/references/subagent-models.md)逐步调用真实原生工具，`scripts/dispatch-agent.mjs` 不是插件自动拦截器，也不宣称强制劫持宿主 spawn。

### 日志摘要与检查证据

两个零依赖 helper 只处理调用方提供的日志、退出码和检查证据，不会启动或等待项目命令。摘要限长和密钥遮蔽是尽力处理，完整日志仍保留在原路径供检查。

命令结束后立即保存真实退出码，再生成摘要：

```sh
npm test > test.log 2>&1
test_exit=$?
node scripts/summarize-log.mjs --log test.log --exit-code "$test_exit"
```

PowerShell 中在运行摘要 helper 前保存 `$LASTEXITCODE`。API 与 CLI 接受 `-2147483648` 到 `4294967295` 的有符号或无符号 32 位退出码，JSON 保留传入的原值；Windows 子进程退出状态采用相同的无符号位图，POSIX 进程状态只能暴露低 8 位。CLI 输出 `passed`/`failed` 摘要，但摘要不能替代原命令结果。

检查证据 CLI 的 spec 必须声明完整输入范围、`environment.complete: true`、`environment.unknown: false`、`readOnly: true` 和 `externalState: false`。spec、before 快照及 evidence 文件都必须位于 scope 根目录之外。调用方执行 spec 中的命令并保存实际退出码后，按此顺序操作：

```sh
node scripts/check-evidence.mjs snapshot --spec ../.task/check.json --evidence ../.task/test.json --out ../.task/before.json
# 此处执行 spec.command；示例命令为 npm test
npm test
test_exit=$?
test_status=passed
if [ "$test_exit" -ne 0 ]; then test_status=failed; fi
node scripts/check-evidence.mjs record --spec ../.task/check.json --before ../.task/before.json --evidence ../.task/test.json --completed --exit-code "$test_exit" --status "$test_status"
node scripts/check-evidence.mjs check --spec ../.task/check.json --evidence ../.task/test.json
```

退出码非零时，应把真实码和 `--status failed` 传给 `record`。范围或环境无法完整声明、命令有副作用或依赖外部可变状态时，不应依赖复用；`check --force` 可强制返回 miss。证据只表示声明的文件输入稳定且检查通过，不是执行器或外部状态证明。

## 角色

| 技能 | 职责 |
|------|------|
| cohub | 主编排入口 |
| co-orchestrator | 规划、委派、验证 |
| co-planner | 任务分解与验收方案 |
| co-oracle | 架构与代码审查 |
| co-librarian | 外部文档研究 |
| co-explorer | 代码定位 |
| co-designer | UI/UX 设计与实现 |
| co-fixer | 代码修改 |
| co-observer | 图片与文档分析 |
| co-council | 多模型共识 |
| co-rule-user | `~/.codex/AGENTS.md` 等用户规范 |
| co-rule-project | 项目 `AGENTS.md` 及 `.rules/*.md` |
| co-rule-app | `.codex/rules/*.md` |

这些角色是技能指令，由主代理使用当前环境提供的真实原生工具委派。每次派发走 `cohub_prepare_agent` → 原生 spawn → `cohub_audit_agent`；不直接加载脚本的宿主按[子代理模型配置参考](skills/cohub/references/subagent-models.md)逐步调用真实工具。

## 工作流技能

除代理角色外，插件另含 3 个 Git 工作流技能，作为主代理的直接执行指令，**不属于代理角色，不进入 `subagents.roles` 角色映射**：

| 技能 | 用途 |
|------|------|
| co-git-commit | 普通提交工作流：确认暂存范围与授权后按分步逻辑提交，不触碰远程与分支管理 |
| co-git-commit-release | 明确发版触发的工作流：核实目标包、版本、渠道与发布机制，分别确认提交、标签、推送和发布的授权后执行 |
| co-branch-summary | 分支总结：只读汇总当前分支状态与未提交改动，不修改工作区、不执行写操作 |

三个工作流与代理角色遵循相同行为纪律：总结只读、无固定分支或硬编码 remote、不 `git add .`、不 amend/force push、不绕过 hooks、授权分别确认。仓库根 `.opencode/skills/` 提供同套工作流的 OpenCode 技能入口（`git-commit` / `git-commit-release` / `branch-summary`）。

旧版 `agents` 配置不生效；`subagents` 可按字段为子代理提供模型和推理强度参数，再交给 Codex 原生工具派发。显式模型或强度必须依据当前会话探测到的能力校验，模型不可用或配置无效时必须明确阻断，不可静默降级。

### 子代理模型配置

子代理配置只影响子代理，不改变主会话，使用唯一全局 JSON 文件：

- 默认路径：`${CODEX_HOME:-~/.codex}/oh-my-codex-cohub/config.json`。
- `COHUB_CONFIG` 必须使用绝对路径指定唯一的全局配置文件，相对路径会被拒绝。
- 设置 `CODEX_HOME` 时也必须使用绝对路径，相对路径会被拒绝。
- 不使用项目文件或旧配置；`--config` 仅用于独立 CLI 诊断（`scripts/resolve-agents.mjs`），常规 `cohub_prepare_agent` 与派发不读取其他配置。

配置仅读取 `subagents.defaults` 与 `subagents.roles.<co-role>` 中的 `model`、`reasoning_effort` 字段；先合并同层 `defaults`，再由同层角色字段覆盖。字段缺失保持已有值，字段设为 `null` 清除该字段的 CoHub 覆盖并回到原生继承。旧版 `agents` 字段不执行、不映射。只配置一两个角色即可，`defaults` 和 `roles` 也都可省略。以下仅为结构模板，不是模型推荐：

```json
{
  "subagents": {
    "roles": {
      "co-explorer": { "model": null, "reasoning_effort": null },
      "co-oracle": { "model": null, "reasoning_effort": null }
    }
  }
}
```

可用模型与推理强度必须来自当前会话的 `list_agent_models({})` 原始输出和真实 spawn 工具描述/`inputSchema`，不提供静态模型映射或推荐，也不假定所有模型使用同一个最高档。配置无效、角色未知或模型/强度不可用时必须明确阻断，不可静默降级。正常派发无需手写 `runtime-caps.json`，下面命令仅用于独立 CLI 诊断（`runtime-caps.json` 也只用于该场景）。配置示例见 [`config/cohub.example.json`](config/cohub.example.json) 和 [`config/subagents.example.json`](config/subagents.example.json)：

```bash
npm run resolve:agents -- --roles co-explorer,co-oracle --cwd . --capabilities runtime-caps.json
```

### 子代理派发（prepare → spawn → audit）

派发前检查当前 `ALL_TOOLS`（以及 `mcpServerStatus/list` / MCP 状态）：必须具备 `list_agent_models`、`multi_agent_v1__spawn_agent` 或 `spawn_agent`、`mcp__cohub_agents__cohub_prepare_agent`、`mcp__cohub_agents__cohub_audit_agent`。本版本实测 `cohub-agents` 原生注册可用，但声明注册不等同于当前会话实际可用；未加载或缺失时停止显式派发并提示用户检查插件/MCP 状态，不要手写项目路径或重复注册同名 MCP，也不得把不声称已委派的等价安全路径误报为成功。

`.mcp.json` 注册 `cohub-agents` 服务（`node ./mcp/agents_server.mjs`，白名单转发 `COHUB_CONFIG`、`CODEX_HOME`），暴露两个真实工具：

- `cohub_prepare_agent({role, modelList, spawnTool, inherited?})`：每次调用都会读取唯一全局配置。`modelList` 为 `list_agent_models({})` 的原始列表文本/结构；`spawnTool` 为真实 `ALL_TOOLS` 中 spawn 工具的 `{name, description?, inputSchema?}`，可同时提供 `description` 与 `inputSchema`，以 `inputSchema` 为准；`inherited?` 为当前继承值。返回 `{plan, configPath, configPresent, warnings}`；`plan` 含 `role`、可选的 `model`/`reasoning_effort`、`spawnArgs`、`source` 与可选 `fieldSources`。默认全局配置不存在时返回 `configPresent: false` 并保持原生继承（带 `warnings`）；显式 `COHUB_CONFIG` 缺失、配置无效、角色未知或模型/强度不受支持时返回错误并阻断。
- `cohub_audit_agent({taskId, plan, configPath, receipt?, thread?, inherited?, failed?})`：只传筛选后的 `receipt={agent_id, model?, reasoning_effort?}` 与 `thread={id, model?, reasoningEffort?}`，`inherited?` 为顶层可选可信继承基线，不粘贴完整回执、线程、prompt 或日志；宿主线程用 `mcp__codex_app__read_thread({threadId, includeTurns:false, includeOutputs:false})` 读取后只筛选上述字段。返回包含 `requested`、`actual`、`status`、`agentId`、`evidence`（以及可选的 `note`）。`status` 为 `confirmed` / `unverified` / `mismatch` / `failed`：`confirmed` 表示观测实际值与请求匹配，`unverified` 表示实际值未知、无法读取或纯继承缺少可信 `inherited` 基线（未知不是启动失败），`failed` 表示启动失败或缺少有效 `agent_id`，`mismatch` 表示观测值/计划冲突或与请求不符；启动后 audit 失败时保留 `agentId` 并记 `unverified`，已启动未核验不重派。

原生 spawn 参数规则：原样提交 `plan.spawnArgs` 与完整任务消息；优先使用 `fork_turns: "none"`，其次支持 `fork_context: false`，两者都不支持时仅当工具明确声明无 fork 的 `direct` 模式才直接传 `model`/`reasoning_effort`；不混用 fork 参数，仅所选无 fork 模式支持时才传模型/推理参数，未配置有效覆盖时保持原生继承。`plan` 与 `spawnArgs` 是请求值，不是已确认的实际值；只有回执或线程观测匹配后才记为 `confirmed`。

队列只缓存任务意图；补位、重试或配置变化后，在实际发送前重新读取唯一全局配置并重新探测能力，绝不复用旧计划。能力或配置错误明确阻断该项，不可静默降级；工具未加载时停止显式派发并提示用户，或使用不声称已委派的等价安全路径。纯继承缺少可信 `inherited` 基线、启动后 audit 失败均记 `unverified`，保留 `agentId`，已启动未核验不重派。插件不宣称强制劫持宿主 spawn，也不替代宿主的调度与等待。

不直接加载脚本的 Codex 会话无需动态 import，可在 `functions.exec` 中按[子代理模型配置参考](skills/cohub/references/subagent-models.md)的唯一 JS 示例，通过 `ALL_TOOLS` 调用真实工具完成 `list_agent_models({})` → `cohub_prepare_agent` → 原生 spawn → `mcp__codex_app__read_thread` → `cohub_audit_agent`；禁止 `eval`、动态 `import`、自动执行外部脚本，也不读取、打印或转发用户原始配置。`scripts/dispatch-agent.mjs` 的 `dispatchAgent({taskId, role, message}, {tools, ALL_TOOLS, inherited?})` 仅面向支持直接加载 JS 的宿主，不是插件自动拦截器，也不宣称强制劫持。

`resume_agent` 与 `send_input` 不是新 spawn，不能附加新模型；重派、恢复与 `mismatch` 处置遵循[效率规范](skills/cohub/references/efficiency.md)，不能以复用旧 thread 跳过新的 `prepare → spawn → audit`，已在运行的任务不热切换。

## Council 配置

配置读取顺序：

1. `COHUB_CONFIG` 指向的 JSON 文件。
2. `~/.codex/oh-my-codex-cohub/config.json`。
3. 旧版 `~/.config/oh-my-codex-cohub/config.json`，兼容已有配置。

在本包目录初始化配置：

```bash
npm run init:config
```

已有目标配置不会被覆盖；若旧路径存在配置，初始化命令会将它复制到新路径。`COHUB_CONFIG` 可覆盖初始化位置。

参考 `config/cohub.example.json` 设置自己的 provider 与模型。示例模型名称是占位建议，需按实际供应商可用性调整。

| 字段 | 说明 |
|------|------|
| `council.default_preset` | 默认预设，默认 `default` |
| `council.execution_mode` | `parallel`（默认）或 `serial` |
| `council.timeout_ms` | 单次请求超时，默认 180000 ms |
| `council.retries` | 失败或空响应重试次数，默认 3 |
| `council.providers` | `base_url` 和 `api_key_env` |
| `council.presets` | 各预设的 councillor 配置 |
| `council.chair` | 可选的共识主席 |

API Key 通过环境变量提供。MCP 注册默认转发 `COHUB_CONFIG`、`COHUB_API_KEY`、`DEEPSEEK_API_KEY`、`OPENAI_API_KEY`、`MINIMAX_API_KEY`；自定义 `api_key_env` 时也要把该名称加入 `.mcp.json` 的 `env_vars` 后重新安装。不要把密钥放进仓库。

`variant` 是历史温度预设（max=0.2、high=0.4、medium=0.6、low=0.8），并非 Codex 的 reasoning effort。可以用 `temperature` 覆盖。Council 请求调用配置供应商的 `/chat/completions` 接口；真实模型调用会使用对应供应商账户。

```text
列出 council_presets。
用 council_session 分析这个方案，preset 用 default：<问题>
```

## 开发与验证

```bash
npm run build
npm test
npm run install:local
```

`build` 校验清单版本、16 个技能（1 入口 + 12 角色 + 3 工作流）、资源路径、repo marketplace 和 MCP 环境变量。测试通过隔离目录与本地模拟服务验证 MCP 握手、工具发现、Council 汇总、子代理准备/审计与配置隔离，不调用外部模型、不需要真实密钥。

```text
.codex-plugin/plugin.json   Codex 兼容清单
.mcp.json                  Council / Graphify / cohub-agents MCP 注册
package.json               独立版本及开发命令
skills/                    主编排 + 12 个代理技能 + 3 个工作流技能
mcp/council_server.mjs     Council 零依赖 Node.js MCP 实现
mcp/graphify_server.mjs    Graphify 只读 MCP 实现
mcp/agents_server.mjs      子代理 prepare/audit MCP 实现
config/                    配置示例与 JSON Schema
scripts/                   校验、安装、初始化、诊断与派发辅助
test/                      隔离的 MCP 与契约测试
assets/logo.png            插件图标
```

卸载项目版：`codex plugin remove oh-my-codex-cohub@cohub`。插件不会删除用户 Council 配置。

## 数据与许可

技能使用 Codex 当前工作区和权限。Council 将问题及显式附加上下文发送到用户配置的模型供应商；本插件不另设遥测服务。MIT，见 `LICENSE`。

打包方式参考 [OpenAI 官方插件文档](https://developers.openai.com/plugins/build/plugins)，保留受支持的 `.codex-plugin/plugin.json` 兼容格式。

## Graphify 代码图（MCP）

`.mcp.json` 注册第二个零依赖 MCP 服务 `cohub-graphify`（`node ./mcp/graphify_server.mjs`），只暴露两个**只读**工具：

- `cohub_graph_query(query, budget?)`：查符号 / 引用 / 调用链 / 改动影响范围。首次查询缺图时自动做一次本地 AST 初建
  （`extract . --code-only --no-cluster --max-workers 1`，无 LLM），只写工程内 `graphify-out/`；同一工程并发首查共享这一次建图
  （single-flight）。图旧 / 失败 / 无命中 → 直接回退 `grep` + `read`。
- `cohub_graph_status()`：只看索引状态（是否已建、大小、mtime、CLI 可用性），不建图、不写盘。

### 核心复用与安装者自含

`mcp/graphify-core.mjs` 是 **生成文件**，由 `npm run build:graphify` 用 bun 从
`packages/dsh-cohub/src/graphify.ts`（DSH 版 GraphifyManager 唯一真源）打包成自包含 ESM：
只保留 `node:` 内置导入，不含 monorepo 兄弟包、不含第三方依赖、不含 TS 源引用。生成文件入库并在头部写入源文件
sha256；`npm run build` 会做 **drift 检测**（源改了没重新生成即失败）。安装者只需要 **Node ≥ 20**——不需要 bun、
不需要 clone monorepo 兄弟包、不需要 `npm install`。

### 可信 workspace（不接受模型自报路径）

工具参数里**没有** `workspace` / `project_path`。工程根只来自宿主侧：

1. **标准 MCP roots 握手**：`initialize` 只读客户端的 `capabilities.roots`（能力声明）；
   `notifications/initialized` 之后由**服务器**发 `roots/list` 请求（服务器自己的请求 id），
   响应按 id 关联生效；收到 `notifications/roots/list_changed` 时重新 `roots/list`。
   **不认** `initialize.params.roots` 这类自定义字段——真实客户端不会发，把它当「支持 roots」等于自欺。
2. 环境变量 `COHUB_GRAPHIFY_WORKSPACE`（`.mcp.json` 已白名单；可含多个，按 `path.delimiter` 分隔）；
3. 宿主启动 cwd——**仅当它不是插件包本身**时可用。

三条都必须 绝对路径 + 真实目录 + realpath 成功，并且**不能**落在插件安装缓存目录里。插件根由
**loader 绝对路径**（`import.meta.url`）反推，零猜测、不依赖任何环境变量：Codex 若用 `cwd:"."` 把进程钉在
插件包根，该 cwd 会被精确判等过滤，不会当成用户工程。全部候选都不可用时 **fail closed**：工具明确报
「无法确定可信工程根」并提示配置 `COHUB_GRAPHIFY_WORKSPACE`，不会乱扫、也不会把插件目录当成项目根。

### Codex MCP 实测：0.172.0 历史记录与 1.9.0 当前核验

用 `codex-cli 0.172.0`（`codex-mcp-client` 0.172.0）在**两个不同最小 TS 项目**上启动 MCP 子进程，stdio tee 记录到：

| 观测项 | 真实结果 | 含义 |
| --- | --- | --- |
| `initialize.params.capabilities` | `{ experimental: { "codex/auth-change": {} }, elicitation: { form, url } }` | **没有 `roots`**；服务器按规范不发 `roots/list`（0.172.0 不提供宿主工程根的 MCP 通道） |
| 子进程启动 cwd | `proj-a` / `proj-b` 各自的会话 workdir | 宿主**继承项目 cwd**；两个项目分别解析出各自的根（`source=startup-cwd`），模型无法传 `project_path` |
| `cohub_graph_status` 返回值 | `project=<该项目绝对路径> source=startup-cwd` | 自动适配在「cwd 继承项目根」这条通道上成立 |
| 插件安装形态 | `%CODEX_HOME%\plugins\cache\cohub\oh-my-codex-cohub\1.8.0`，`.mcp.json` 原样复制（相对 args + `cwd:"."`） | 插件缓存路径含 `plugins\cache\`，被 `isPluginCachePath` 判定为**非用户工程** |
| 插件 MCP 是否被 0.172.0 exec 会话加载 | `mcp_server_count=0`、`mcp_servers=""`（`codex mcp list` 亦为 “No MCP servers configured”） | 0.172.0 当时未在该 exec 会话加载插件内置 `.mcp.json`（同轮 curated plugin sync 报 403 / 文件名过长）；当前 1.9.0 已另经 `mcpServerStatus/list` 核验 `cohub-agents` 原生注册，不复用这条旧结论 |

当前 1.9.0 预演已通过 `mcpServerStatus/list` 确认 `cohub-agents` 原生注册，并暴露 `cohub_prepare_agent` 与 `cohub_audit_agent`；声明注册仍不等同于每个会话实际可用，新会话必须按上文检查 `ALL_TOOLS`。下表保留 0.172.0 历史观测。

**Graphify 独立用户级 MCP（旧升级兼容）**：已有 `scripts/install-graphify-mcp.mjs` 会在 `npm run install:local` 安装后自动调用，按真实安装缓存幂等补齐该用户级条目：
`codex mcp add cohub-graphify -- node <CODEX_HOME>/plugins/cache/<marketplace>/oh-my-codex-cohub/<version>/mcp/graphify_server.mjs`。
不设 `cwd`、不设静态 workspace：会话启动时宿主以**项目根**为 cwd 拉起子进程（实测两个不同项目各自解析出各自的根）。

- **已装缓存定位**：`CODEX_HOME`（缺省 `~/.codex`）→ `<CODEX_HOME>/plugins/cache/*/oh-my-codex-cohub/<version>`，
  以**插件清单版本** + `mcp/graphify_server.mjs` 与 `mcp/graphify-core.mjs` 双存在校验；不硬编码用户路径，
  也不注册指向仓库 / TEMP 源码目录的服务器。
- **配置转发（实测必需）**：Codex 拉起 MCP 子进程时环境是裁剪过的（把 `graphify.cli` 只放在
  `<CODEX_HOME>/oh-my-codex-cohub/config.json` 里，server 读不到，会报 `state=missing-cli`），所以安装器在存在
  CoHub 配置文件时加 `--env COHUB_CONFIG=<绝对路径>`；**只转发配置路径**，工程根仍由会话 cwd 决定。
- **幂等与归属**：已指向当前版本 → 跳过（不发任何命令）；仍指向旧版本 → 判为本包自有，`mcp remove` 后重加；
  同名但不像本 server → 判为用户自定义，**拒绝覆盖**并非零退出；其它 MCP 条目（含 `cohub-council`）一律不动。
- **CLI 视图是合并视图**（实测）：用户级条目与插件声明同名时，`codex mcp get/list` 返回用户级那条。
  因此统一用**同名** `cohub-graphify` 注册——只有一份条目生效；`.mcp.json` 仍保留声明，Graphify 在该声明下 `cwd:"."` 落在安装缓存内会被 fail closed，不会双开建图。
- **失败诊断**：缓存里没有对应版本、`CODEX_HOME` 不可写（沙箱 / LowIL 拒绝写）、`add` 后复核不一致，
  都以非零退出并给出下一步；不谎称已注册。`--check` 只诊断不写。
- 宿主差异（**记录事实，不是默认不可用**）：0.172.0 的 `initialize` 不含 `capabilities.roots`，当时该 exec 会话也未加载插件内置 `.mcp.json`；1.9.0 已另经 `mcpServerStatus/list` 核验 `cohub-agents` 原生注册。`${CLAUDE_PLUGIN_ROOT}` 一类变量展开仍未实测，代码与文档都不依赖它。
- 兜底：若工具列表里没有 `cohub_graph_query`（未注册 / 注册失败），工具 fail closed 并点名缺失；
  先 `node scripts/install-graphify-mcp.mjs --check` 看诊断，期间用 `grep` + `read` 照常工作。

传输层并发：stdio 上每条消息**独立异步分派**，没有全局队列——长 query / 首建在跑时 ping、status 与其他 query
立即返回；同一请求 id 重复到达归并为一次响应；`initialize` 与 roots 通知作为控制面单独串行；同工程首建仍由
核心层 single-flight 协调（并发首查只建一次，失败可重试）。

### 权限差异（Codex 特有，务必知道）

Codex 的 MCP 服务器**不携带可信 agent 身份**：同一次会话里主代理与子代理共用同一套 MCP 工具，服务器无法知道调用者
是 co-explorer 还是 co-fixer。因此本插件**不**声称「按 role 阻止 refresh」——那只是基于模型自填参数，等于没有闸门。
实际分层放在**进程边界**：

- MCP = 只读 query / status（所有角色可见，含只读角色）；
- 建图 / 增量更新 = 显式维护 CLI，由有 shell 写权限的角色或维护者手工执行：
  `node scripts/graphify-refresh.mjs --status` / `--refresh [--mode auto|build|incremental] [--workspace PATH]`
  （也可用 `npm run graphify:status` / `npm run graphify:refresh`）。

DSH 版按预设反查档位（ro 只 query、rw/rw-shell 可 refresh），Codex 版没有这个身份通道，故退化为「MCP 只读 + CLI 显式维护」，
这是两平台唯一的实质差异。

### 配置

沿用同一份 config（`$COHUB_CONFIG` → `~/.codex/oh-my-codex-cohub/config.json` → `~/.config/oh-my-codex-cohub/config.json`），
新增 `graphify` 段，**不影响** 既有 `council` 配置：

```json
{ "graphify": { "enabled": true, "cli": "graphify" } }
```

- `enabled`：缺省 `true`；`false` 时工具统一返回「未启用」并提示改用 grep/read。
- `cli`：graphify 可执行文件（缺省 PATH 里的 `graphify`；Windows 可填绝对 `.exe`，例如
  `C:\\Users\\<you>\\.dsh\\cohub\\graphify-runtime\\venv\\Scripts\\graphify.exe`）。源码里不硬编码任何用户路径。

### 角色提示

六个角色技能（co-explorer / co-fixer / co-oracle / co-designer / co-planner / co-council）统一引用
[`skills/cohub/references/graphify.md`](skills/cohub/references/graphify.md) 的短规则（集中一份、不重复长模板）；
`co-orchestrator` 保持纯调度，不加载图规则。

### 验证

`npm run build`（= `node scripts/validate.mjs`）分两种验收模式，安装者不需要 bun、不需要兄弟包：

- **仓库验收**（`packages/dsh-cohub/src/graphify.ts` 与 `.agents/plugins/marketplace.json` 都在）：额外做
  marketplace 入口校验与 `graphify-core.mjs` 的 **drift 检测**（源改了没重新生成即失败）。
- **独立包验收**（把本包单独复制出去、没有 siblings / 没有 bun / 没有 `node_modules`）：只校验本包自含内容——
  清单版本一致、技能结构与链接、config、MCP 注册、核心自包含（仅 `node:` 导入）+ 生成物 banner 哈希、只读断言；
  marketplace 与 drift 检查打印 `[skip]` 原因而不是 ENOENT。`build:graphify`（bun）只给维护者用。

`npm test`：JSON-RPC `tools/list` / `tools/call`、**标准 roots 握手与 `roots/list_changed`**、无 roots 客户端走启动 cwd、
插件包目录 fail closed、临时 root 隔离、无 refresh 工具、首查并发只建一次、同 id 响应归并、失败可重试、CLI 缺失诊断、
输出上限、dispose；**真实子进程 stdio 并发**（长 query 挂住时 ping / status 先返回、两 query 并发）；真实 CLI 用
`graphify --version` 探测（缺失自动跳过），不跑全仓索引、不调 LLM。
