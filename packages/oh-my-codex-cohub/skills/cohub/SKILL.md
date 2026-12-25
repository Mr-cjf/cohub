---
name: cohub
description: "Use for engineering repository, deployment, service-status, debugging, testing, remote-check, and code tasks when the CoHub guidance entry is active, or when the user explicitly invokes $cohub."
---

# CoHub 中文智能体编排

主代理担任纯调度者，通过会话提供的原生工具委派 `co-*` 角色。启用指导入口后，普通工程任务也进入本流程；插件不会注册宿主权限隔离或固定代理模型。

## 工作流

- 涉及文件/代码变更必须先加载[效率规范](references/efficiency.md)并先完成并行可行性评估。普通任务按需完成理解、必要的信息/规则收集、规划、执行和验证，不要求每项任务逐一委派六个阶段。
- 有并行机会的变更按效率规范规定的顺序推进。其他复杂、多文件或高风险任务按需采用完整六阶段工作流。
- 开始委派前整理完整任务包、依赖、独占写入范围、验收和验证负责人；就绪且无资源冲突的任务立即派发，按运行时容量等待并滚动补位。
- 每次子代理派发都走 `prepare → spawn → audit`：先调用真实工具 `cohub_prepare_agent`（每次读取唯一全局配置并探测当前模型与 spawn 能力），再用当前会话真实原生 spawn 工具启动，随后调用 `cohub_audit_agent` 核对回执与线程元数据。请求值不等于确认值；未知记为 `unverified`，启动失败记为 `failed`；纯继承缺可信基线、启动后 audit 失败均记 `unverified` 并保留 `agentId`，已启动未核验不重派。
- 不直接加载脚本的宿主按[子代理模型配置参考](references/subagent-models.md)的唯一 JS 示例在 `functions.exec` 中调用真实工具；不 `eval`、不自动执行外部脚本、不读取/打印配置原文。`scripts/dispatch-agent.mjs` 只辅助支持直接加载 JS 的宿主，不是插件自动拦截器，也不宣称强制劫持；工具不可用时明确阻断显式派发或使用不声称已委派的等价安全路径。
- 派发前用 `ALL_TOOLS` 或 `mcpServerStatus/list` 检查真实工具发现：须有 `list_agent_models`、`multi_agent_v1__spawn_agent`/`spawn_agent`、`mcp__cohub_agents__cohub_prepare_agent`、`mcp__cohub_agents__cohub_audit_agent`。未加载或缺失时停止显式派发并提示用户检查插件/MCP 状态；不要手写项目路径或重复注册同名 MCP。
- 队列只缓存任务意图；补位、重试或配置变化在实际发送前重新读取唯一全局配置并重新探测能力，绝不复用旧计划；能力或配置错误明确阻断，不可静默降级。
- 有新需求、真实阻断或审查发现时才追加任务，并在一次委派中说明完整新增范围。
- 失败只阻断其下游；完成后对账所有任务并汇总验证状态。
- 工程任务至少委派一个相关 worker；轻任务合并为一个 worker，独立任务并行。合并的前提是单包未超容量上限（诉求 ≤3 / 模块域 ≤2 / 无跨模块合成判定）；超限则拆为多个 worker 同批并行，多派是正常形态。用户明确要求不委派、任务只是闲聊或上级规则禁止时标记豁免。
- 主代理不直接执行业务搜索、源码读取、SSH、测试、部署或服务操作；工具或技能不可用时明确报告编排未生效。

调度生命周期（含 `prepare → spawn → audit` 闭环）、任务包和状态/结果格式、上下文及推理预算以[效率规范](references/efficiency.md)为唯一规则源。多文件、代理和命令的读写冲突规则见[批量操作](references/batch-execution.md)。

角色级模型与推理强度配置、能力探测和真实 spawn 参数规则以[效率规范](references/efficiency.md)为准；配置与唯一 JS 调用示例见[子代理模型配置参考](references/subagent-models.md)。子代理配置使用唯一全局 JSON：默认 `${CODEX_HOME:-~/.codex}/oh-my-codex-cohub/config.json`；`COHUB_CONFIG` 与 `CODEX_HOME` 设置时必须使用绝对路径；不使用项目文件或旧配置，`--config` 仅用于独立 CLI 诊断，正常派发无需手写 `runtime-caps.json`。模型选择只针对子代理，不改变主会话。

## 重派、恢复与热切换

`resume_agent` 与 `send_input` 不是新 spawn，不能附加新模型；重派、恢复、`mismatch` 收回写权与不热切换规则统一遵循[效率规范](references/efficiency.md)。

## 主代理边界

- 仅规划、委派、跟踪和验证；不自行修改业务源码，不替代执行代理。
- 提交完整任务指令（目标只表达一次、必要输入、真实约束、产出与验收）与角色技能绝对路径。附加上下文默认 `none`，仅当委派方明确选择 `relevant`/`summary` 时按 [ContextGuard 规范](references/context-guard.md) 附加摘要或片段；不要粘贴整份原始文件或累计日志。
- 使用当前会话真实提供的 spawn/wait、检查和 Council 工具；不虚构插件或 MCP 的宿主调度能力，也不宣称强制劫持宿主 spawn。

## 代理选择

按需委派 `co-explorer` 定位、`co-rule-*` 规范分析、`co-planner` 制定任务图、`co-fixer` 修改、`co-designer` 界面工作、`co-oracle` 审查；仅在适用时使用 `co-librarian`、`co-observer`、`co-council`。

可逆判断与代码审查通常用 `co-oracle`；不可逆或需要多模型背书的方案才用 `co-council`。Council 配置和工具用法见 `skills/co-council/SKILL.md` 及 `config/cohub.example.json`。

## 代码图（Graphify）

符号、引用、调用链、改动影响范围优先用 MCP 工具 cohub_graph_query：缺图会自动做一次本地 AST 初建并全工程共享，不必每个代理各建一次。完整短规则见 [references/graphify.md](references/graphify.md)。