# 调度效率与交付契约

本文件是 CoHub Codex 工作流、委派上下文和任务状态的唯一规则源。入口技能与角色技能只引用本规范，不复制其细则。涉及文件/代码变更必须先加载本规范并先完成并行可行性评估。其他任务涉及委派或共享状态时也须加载本规范。

## 工作流与任务包

① 并行前置：有并行机会的变更任务按「需求 → 并行可行性评估 → 定向取证 → 规划 → 审核 → 执行」推进（纯问答免评；单一写入单元记 N=1→1）。评估四项：写入边界与工作单元、按职责拆分可行性、拆分代价、并行度 N→M 与净省时，均标明为排程估算。缺数由只读代理定向取证并计入原探索预算；四项未核清不排批次。

② 目的与手段：任务书写「目的 + 已知可行手段」，手段是候选而非常规唯一解；用户明令、权限边界及已证实的限制必须遵守。遇到「不可动」先核实其保护目的、来源与适用边界，允许执行者采用满足同一目的的其他方案。

⑤ 量化否决：不得凭想象成本否决方案。按候选拆法用引用统计或最小改动推演，分别列出文档、测试、工具的预计失效数、需改行数、来源与口径，区分命中数与失效数、实测值与估算值。缺数先补证并标待核，不得当作高成本或零成本。

文件归属与串行、瓶颈反推、任务粒度见[批量操作](batch-execution.md)。

普通任务按需执行理解、必要收集/规则分析、规划、执行和验证，不把六阶段变成固定的六次委派；复杂任务可采用完整流程。主代理在委派前一次准备当前范围的完整任务包与验收。仅新需求、真实阻断或审查发现触发追加委派，且一次交付完整新增范围；完整范围的判定按证据集划分，不按"上层主题相同"合并。

指导入口激活时，普通工程、仓库定位、部署状态、故障排查、测试和远程检查都先进入委派流程；轻任务至少一个相关 worker，独立任务进入同一发送队列。闲聊、改写已有材料、用户明确豁免或更高规则禁止时不派发。指导模式只改变行为约束，不提供权限隔离；严格模式必须另有宿主能力证据。

每个任务包含：稳定 `taskId`、目标（只表达一次）、约束、必要输入、已确认决策及来源（仅当有真实来源）、接口契约、`dependsOn`、独占 `writeScope`、`粒度自检`（诉求 N / 模块域 N / 交叉比对 有|无，派发前必填，超限即拆包）、验收标准、验证负责人、`effort`。任务指令与附加上下文分开：ContextGuard 默认对全部角色为 `none`，不按角色默认附加历史文件、决策、错误或依赖摘要；`none` 只表示不附附加上下文，不是零任务信息——代理仍收到完整任务、目标、约束、必要输入与验收。简单任务不生成仅重复目标的空壳契约，不填空字段。`dependsOn` 只表达调度依赖，不自动传播摘要；确实消费前序结果时，把关键结论及来源写入任务指令的"必要输入"或"真实约束"，`none` 下同样完成关键事实交接，不因此自动切换策略；任务明确选择 `relevant`/`summary` 时，才按 [ContextGuard 规范](context-guard.md) 的预算附补充材料。

## 并发与等待

不设置插件级或技能级数字并发上限，也不设默认并发配置。就绪条件是依赖已满足且写资源无冲突；宿主容量和用户明确提出的临时限制只影响发送时机，不限制插件准备任务的数量。不设并发上限 ≠ 不设单包体量上限：单包内容体量上限见[批量操作](batch-execution.md)的「单包容量上限」，超限应拆多包并行发出。

### dispatch_prepare：准备完整派发队列

每次准备一批时，收集当前全部就绪且无冲突的任务，不按预计可用槽位截断，也不等待其他尚未就绪的任务。为每项准备完整 prompt：任务指令（目标只表达一次、约束、必要输入、验收标准、验证负责人）与附加上下文分开；默认不附历史文件、决策、错误或依赖摘要，仅当任务明确选择 `relevant`/`summary` 时按 [ContextGuard 规范](context-guard.md) 的预算附加；`dependsOn` 只表达调度依赖，确实消费前序结果时把关键结论及来源写入任务指令的必要输入。保留稳定 `taskId`，并核对 prompt、写入范围与验收互相一致。

每个就绪任务在实际发送前通过真实工具 `cohub_prepare_agent({role, modelList, spawnTool, inherited?})` 生成计划：每次调用都会读取唯一全局配置，并使用当前 `list_agent_models({})` 的原始列表文本/结构，以及当前 `ALL_TOOLS` 中真实 spawn 工具（`multi_agent_v1__spawn_agent` 或 `spawn_agent`）的 `{name, description?, inputSchema?}` 重新探测能力；可同时提供 `description` 与 `inputSchema`，以 `inputSchema` 为准。配置无效、模型/强度不可用或工具不支持所需无 fork 覆盖时，明确阻断该项并报告，不可静默降级。将全部当前就绪任务的任务意图（`taskId`、角色、完整 prompt、`writeScope`、验收与验证负责人）组成 `dispatchQueue`；**只缓存任务意图，不缓存旧计划、`spawnArgs` 或已解析模型参数**。槽位不足时保留未发送的意图项。任务新就绪或配置改变后，队列补位、重试或重新派发都必须在实际发送前重新读取全局配置并重新探测，绝不复用旧计划。

### dispatch_send：连续发送原生调用

每个队列项按「能力探测 → prepare → spawn → 立即 audit」执行。如果宿主允许在同一 assistant 响应中发出多个原生委派调用，就在该响应中连续提交队列内所有可启动项；如果接口只能逐个 spawn，就连续提交当前容量允许的队列项，直到队列发完或宿主容量用尽。两种情况下都不设置插件侧任务数量上限。

同一 send pass 中，项间只允许必要的能力探测、prepare 与 audit，以及工具协议必需的结果中转；不得插入搜索、文件读取、进度消息、成功代理结果分析、重新规划或等待。每次 spawn 后立即 audit；spawn 返回的代理 ID 只用于记录 `taskId` 与原生代理 ID 的对应关系，不代表已经完成任务。用户插入的新需求、安全或权限要求、必要的许可请求和工具拒绝等情况可以中断发送并暂停队列。

若原生工具明确表示容量不足（如 `collab spawn failed: agent thread limit reached`，记为 `status: "failed"`、`error: "capacity_unavailable"`），保留未发送的任务意图，待活动任务释放槽位后外层重新读取全局配置并重新探测能力，再重新 prepare；不得在同一发送流程内盲重派，也不为了凑批次或制造重叠而 sleep。真实启动错误要记录为 `failed` 并执行 audit，不能记成已启动或成功，并只阻断依赖该任务的下游；无关任务仍可继续。已启动但核验未知或失败时保留该 `agentId` 并记 `unverified`，已启动未核验不重派，不得重复启动。能力或配置错误必须明确阻断该项，不可静默降级；工具不可用时明确阻断显式派发或使用等价安全路径。

`taskId` 语义：同一次派发内同一个 `taskId` 只用于只读复核（`cohub_audit_agent`）；已启动后明确重派必须先回收旧写权（`writeScope`）并换用带 attempt 序号的新 `taskId`（保留新旧对应关系）；失败未启动（含 `capacity_unavailable`）可沿用同一 `taskId` 重新准备。

优先使用原生事件等待接收完成。运行时没有事件等待时，使用有上限、间隔渐退的可用等待方式并向用户报告进度。宿主提供 `functions.exec` 的 V8 工具环境时，可直接在其中用顶层 `await` 调用会话真实注册的工具完成探测、prepare、spawn 与 audit，并仅通过 `text(...)` 输出 `agentId`/`role`/`requested`/`actual`/`status` 与安全错误码，不回显原始响应或任务文本；它不替代宿主，禁止 `eval`、动态 `import`、自动执行外部脚本，也不得读取、打印或向模型转发用户配置原文。不要声称技能或 MCP 实现了宿主调度。

### prepare → spawn → audit 闭环

每次实际发送都执行完整闭环，不得跳过 prepare 或 audit：

- **prepare**：调用 `cohub_prepare_agent({role, modelList, spawnTool, inherited?})`。`modelList` 传 `list_agent_models({})` 的原始列表文本/结构；`spawnTool` 传当前 `ALL_TOOLS` 中真实 spawn 工具的 `{name, description?, inputSchema?}`，可同时提供 `description` 与 `inputSchema`，以 `inputSchema` 为准；`inherited` 可选，传当前原生继承值。每次调用都会读取唯一全局配置，返回 `{plan, configPath, configPresent, warnings}`；`plan` 含 `role`、可选的 `model`/`reasoning_effort`、`spawnArgs`、`source` 与可选 `fieldSources`。工具未加载或不可用时停止显式派发并提示用户，明确阻断或使用不声称已委派的等价安全路径。
- **spawn**：用当前会话真实原生 spawn 工具原样提交 `plan.spawnArgs` 与完整任务消息。原生 fork 控制优先使用 `fork_turns: "none"`；其次 `fork_context: false`；两者都不支持时，仅当工具明确声明无 fork 的 `direct` 模式才直接传 `model`/`reasoning_effort`。不混用 fork 参数，只有所选无 fork 模式支持时才传模型/推理参数；未配置有效覆盖时保持原生继承。`cohub_prepare_agent` 返回配置/能力错误时不得启动该任务，也不得静默降级。
- **audit**：调用 `cohub_audit_agent({taskId, plan, configPath, receipt?, thread?, inherited?, failed?})`。只传筛选后的 `receipt={agent_id, model?, reasoning_effort?}` 与 `thread={id, model?, reasoningEffort?}`，`inherited?` 为顶层可选可信继承基线；不粘贴完整回执、线程、prompt 或日志。宿主可读取线程时使用 `mcp__codex_app__read_thread({threadId, includeTurns:false, includeOutputs:false})` 并只筛选上述字段。返回包含 `requested`、`actual`、`status`、`agentId`、`evidence`；`status` 为 `confirmed` / `unverified` / `mismatch` / `failed`。

`plan` 与 `spawnArgs` 是请求值，不是已确认的实际值；只有回执或线程观测匹配后才算 `confirmed`。纯继承缺少可信 `inherited` 基线时，即使观测到线程值也记 `unverified`；无法观测实际值同样记 `unverified`（未知不是启动失败），启动失败或缺少有效 `agentId` 时记为 `failed`，观测值/计划冲突或与请求不符时记为 `mismatch`。spawn 已返回有效 ID 后若 audit 失败或结果无效，保留该 `agentId` 并记 `unverified`，已启动未核验不重派。`scripts/dispatch-agent.mjs` 的 `dispatchAgent({taskId, role, message}, {tools, ALL_TOOLS, inherited?})` 只面向支持直接加载 JS 的宿主：每次调用上述 prepare/audit 工具、原生 spawn，并用 `mcp__codex_app__read_thread({threadId, includeTurns:false, includeOutputs:false})` 回读对应线程。它不是插件自动拦截器，也不宣称强制劫持；不直接加载脚本的宿主按[子代理模型配置参考](subagent-models.md)的唯一 JS 示例调用真实原生工具。

### 实际派发验收

测量真实派发时，记录首末原生 spawn 提交时刻，以及每项任务可观察到的 start/end 时刻；不可观察的字段记为未知。由实际 task start 计算启动 spread（最晚 start 减最早 start），并记录任务区间的重叠时长或并行数。准备队列后不加入人工等待。单次原生接口、模型轮次或服务调度仍可能形成启动间隔；规范不承诺毫秒级同时启动或固定提速。短任务之间没有重叠本身不表示派发能力失败。每次 spawn 后立即执行 audit（逐项核验，不推迟到整批结束），记录 `status`、`requested`、可观察的 `actual` 与 `evidence`；不得把请求值写成验证值，也不得把 `unverified` 当作启动失败。

## 上下文与推理

保持上下文短而完整：默认只附任务指令与必要输入路径，摘要/片段仅按 [ContextGuard 规范](context-guard.md) 在任务明确选择 `relevant`/`summary` 时附加；摘要默认最多 6000 Unicode 字符、交付结果最多 3000 字符、失败片段最多 4000 字符，均为可说明理由后超出的软预算，不是精确 token 限额。不得默认附加最近 20 条消息或使用 2000 token 摘要硬限；不得机械截断目标、接口契约、验收、阻断或写入归属。向执行者传路径和必要片段，原始文件及完整日志按路径读取。

不提供静态模型映射或推荐表，也不假定所有模型都使用同一个最高档（`ultra` 或 `max`）。模型与推理强度只来自唯一全局配置，且配置值必须存在于当前运行时通过 `list_agent_models({})` 与真实 spawn 工具探测到的能力中；未配置或值为 `null` 时保持宿主原生继承，不自动补档，不强制设置模型或强度。纯继承缺少可信 `inherited` 基线时记 `unverified`；显式配置覆盖仅在原生 spawn 支持无 fork 覆盖时提交，否则明确阻断，不可静默降级。ContextGuard 的 `none` 与宿主 `fork_turns=none` 无关，也与 `fork_context=false` 无关：宿主是否继承历史由原生 spawn 的 fork 参数决定，未配置时保持原生继承；插件不承诺宿主不继承历史，也绝不修改主会话模型或 `ultra` 设置。

Council 共识回传遵循 [`co-council`](../../co-council/SKILL.md) 的 `result_mode` 约定：普通请求显式 `summary`（仅当 chair 成功且有非空白可用综合时省略成员正文、完整保留 chair 综合与错误，成员保留状态/原始长度/省略标记），chair 未配置/配置不完整/空或空白响应/调用失败时自动回退 `full` 并说明原因、完整回传所有成员观点与主席错误/skip 信息，用户要求全文时 `full`，省略参数保持旧 full 行为兼容。`summary` 是选定视图而非整结果硬上限，不静默截断 prompt/context、不设置任意硬长度；chair 始终基于完整成员结果综合，`result_mode` 只改变最终回传。

### 角色模型配置

角色模型配置只影响子代理，不改变主会话，使用唯一全局 JSON 文件：

- 默认路径：`${CODEX_HOME:-~/.codex}/oh-my-codex-cohub/config.json`。
- `COHUB_CONFIG` 必须使用绝对路径指定唯一的全局配置文件，相对路径会被拒绝。
- 设置 `CODEX_HOME` 时也必须使用绝对路径，相对路径会被拒绝。
- 不使用项目文件或旧配置；`--config` 仅用于独立 CLI 诊断（`scripts/resolve-agents.mjs`），不用于 `cohub_prepare_agent` 或正常派发。

配置仅读取 `subagents.defaults` 与 `subagents.roles.<role>` 中的 `model`、`reasoning_effort` 字段。字段缺失保持已有值；字段设为 `null` 清除该字段的 CoHub 覆盖并回到原生继承。配置示例仅作结构模板，不是模型推荐。先合并 `defaults`，再用同层角色字段覆盖。旧版 `agents` 字段不执行、不映射。默认全局文件不存在时 `configPresent: false`，保持原生继承并返回 `warnings`；显式指定的 `COHUB_CONFIG` 不存在、配置无效、角色未知或模型/强度不在当前能力中时必须明确阻断，不可静默降级。

正常派发无需手写 `runtime-caps.json`；实时能力来自 `list_agent_models({})` 与真实 spawn 工具探测。`scripts/resolve-agents.mjs` 仅作独立 CLI 诊断，其 `runtime-caps.json` 输入不参与正常派发；不得把配置文件内容贴进 prompt 或打印给模型。角色配置变化后必须重新 prepare；同一批就绪任务也逐项调用 `cohub_prepare_agent`。不得在仓库、技能或示例中硬编码特定用户的模型映射与路径。

### 重派、恢复与热切换

`resume_agent` 与 `send_input` 不是新 spawn，不能附加新模型；恢复旧线程后其模型元数据也可能与原委派不同。

- 执行新任务或重新委派时必须重新走完整的 `prepare → spawn → audit`，不能以复用旧 thread 跳过。
- 确需恢复旧线程时，先核对线程与当前计划并执行 audit；审计为 `mismatch` 时停止新增工作，按实际完成情况收回独占写权（`writeScope`）后再重新委派，不得盲重放。
- 已在运行的任务不热切换模型或推理设置；配置变化只影响后续新的 prepare 与新的 spawn。

## 状态与回传

简单任务在内存任务看板跟踪，不为状态更新额外派写文档任务。需要跨阶段持久化时，以 `taskId` 隔离状态；仅指定的上下文负责人写状态，并只在初始化、批次完成、阻断变化、检查完成等里程碑更新。主代理可写独立任务状态元数据，但不改业务源码。建议结构：

```json
{
  "schemaVersion": 1,
  "taskId": "<stable-id>",
  "revision": 1,
  "goal": "<goal and acceptance summary>",
  "decisions": [{"text": "<decision>", "source": "<user or artifact path>"}],
  "contracts": [{"name": "<interface>", "value": "<agreed contract>"}],
  "writeOwners": [{"owner": "<alias>", "paths": ["<exclusive path>"]}],
  "tasks": [{"id": "<alias>", "dependsOn": [], "status": "pending"}],
  "checks": [{"id": "<check-id>", "status": "pending", "evidence": null}],
  "blockers": []
}
```

任务状态使用 `pending / running / implemented / completed / failed / blocked / cancelled`；统一验证通过前，`implementation-only` 结果保持 `implemented`。每个执行者只回传紧凑结构化结果：

```json
{
  "status": "implemented",
  "changedFiles": ["<path>"],
  "decisions": ["<decision>"],
  "checkEvidence": ["<check id, result and evidence path>"],
  "blockers": [],
  "artifactPaths": ["<output path>"]
}
```

协调者对账结果并维护依赖；不要要求执行者返回完整源码、整份文档或累计日志。日志摘要与检查证据由实现中的 helper 负责，位置为 [`scripts/summarize-log.mjs`](../../../scripts/summarize-log.mjs) 和 [`scripts/check-evidence.mjs`](../../../scripts/check-evidence.mjs)；在这些工具存在并适用前，不宣称日志摘要或证据缓存已经执行。

## 复核

所有相关写入结束后，由指定负责人统一验证，避免重复构建和共享输出冲突。结果记录状态、文件、决定、检查证据路径、阻断和产物路径。审查者读取最终 diff、短结果和证据，不重新传递全量历史；最终对账所有已派任务，并区分已实现、已验证、失败和阻断。
