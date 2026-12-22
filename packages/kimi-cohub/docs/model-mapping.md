# Kimi Code 子代理模型映射（两档 · 2026-12-22 修订）

> 权威映射表。改动需同步：本文件 §2、`hooks/inject-subagent-model.cjs` 的 `ROLE_MODEL`、`skills/orchestrator.md`、`agents/co-orchestrator.md`、`~/.kimi-code/config.toml` 的 `[secondary_model.models]` 与 hook 注册。
>
> 修订依据：2026-12-22 本机实测 `kimi-code/*` 在本机订阅下**全部 403**（`Your current subscription does not have access to Kimi Code right now`），**订阅不可用，故未入池**；`[secondary_model.models]` 里只有 `guiyi/gpt-6.1-sol` 与 `guiyi/gpt-6.3-astra` 两个键，无占位键。旧「四档（flash / pro / astra / sol）」收拢为两档：**astra 只做重活，sol 承担轻活并兜底**。本次归属是基于职责性质的工程判断，**没有做模型跑分对比**，属于可随实测调整的决策，不是基准结论。

## 1. 模型池（`~/.kimi-code/config.toml` → `[secondary_model.models]`）

| 池键（`Agent(model:)` 原样字符串） | 档位 / 状态 | 说明 |
|---|---|---|
| `guiyi/gpt-6.3-astra` | **重活档** | 只给「需读大量代码并产出精确改动、需强推理」的角色 |
| `guiyi/gpt-6.1-sol` | **轻活档 + 兜底** | `[secondary_model].default_model`；轻活角色用它，任何角色缺省/兜底也用它 |

池里只有这两个键，没有占位键。`kimi-code/*` 因本机订阅不可用（403）未入池：`Agent(model:)` 写成 `kimi-code/*` 会在调用时直接报 `Invalid model`，错在调用时而不是运行到一半才 403。

## 2. 两档映射表（18 角色逐行归属与理由）

判据：**重活档 = 需读大量代码并产出精确改动、或需强推理**；**轻活档 + 兜底 = 检索 / 读文档 / 看图 / 规则扫描 / 文本创作**；纯调度且不产出内容/代码的角色也放轻活档。

| # | 角色（`subagent_type`） | 档位 | `model` 值 | 归属理由 |
|---|---|---|---|---|
| 1 | `co-fixer` | 重活 | `guiyi/gpt-6.3-astra` | 代码实现主力：需读大量源码、产出精确改动并跑构建/测试；错一行的代价最高 |
| 2 | `co-cordis` | 重活 | `guiyi/gpt-6.3-astra` | 插件/preset 组合排障与修复：跨文件理解配置链并产出精确改动，改源后还需重建 |
| 3 | `co-designer` | 重活 | `guiyi/gpt-6.3-astra` | UI/UX 实现：需读图/组件结构并产出视觉与结构都精确的代码，推理链长于纯看图 |
| 4 | `co-oracle` | 重活 | `guiyi/gpt-6.3-astra` | 架构/代码审查、YAGNI 简化、复杂调试、安全审查：典型强推理、多证据综合 |
| 5 | `co-planner` | 重活 | `guiyi/gpt-6.3-astra` | 综合需求 + 信息回执 + 规范，产出精确任务分解与依赖/批次判断，需强推理 |
| 6 | `co-council` | 重活 | `guiyi/gpt-6.3-astra` | 不可逆决策的并行共识：错了就完了，必须用最强可用推理；共识通道本身未验证，见 §4 |
| 7 | `co-team-member` | 重活 | `guiyi/gpt-6.3-astra` | 写类通用队员（有 Edit/Write/Bash）：可能直接改代码/配置并交付，按重活档保证精确改动能力；纯轻活时偏贵，可接受 |
| 8 | `co-explorer` | 轻活 | `guiyi/gpt-6.1-sol` | 高频、控 token 的检索定位与读指定行段：检索/读文件为主，不需要重推理 |
| 9 | `co-librarian` | 轻活 | `guiyi/gpt-6.1-sol` | 读官方文档/API/GitHub、报错溯源：读文档与检索摘要为主，外部检索口 |
| 10 | `co-observer` | 轻活 | `guiyi/gpt-6.1-sol` | 看图/PDF/截图/图表：视觉读取与描述；sol 视觉精度未单独评测（风险见 §4） |
| 11 | `co-rule-user` | 轻活 | `guiyi/gpt-6.1-sol` | 扫描用户级 AGENTS.md 并摘要：规则扫描/文本对照，低推理 |
| 12 | `co-rule-project` | 轻活 | `guiyi/gpt-6.1-sol` | 扫描项目级 AGENTS.md / CLAUDE.md / .rules：规则扫描/文本对照 |
| 13 | `co-rule-app` | 轻活 | `guiyi/gpt-6.1-sol` | 逐文件审查应用级规则：高并发、重复读文件，规则扫描与摘要为主 |
| 14 | `co-writer` | 轻活 | `guiyi/gpt-6.1-sol` | 中文成稿与改稿：文本创作，不需要代码级精确改动 |
| 15 | `co-editor` | 轻活 | `guiyi/gpt-6.1-sol` | 中文审校（事实/逻辑/结构/文字/标点）：文本校对，轻推理 |
| 16 | `co-outliner` | 轻活 | `guiyi/gpt-6.1-sol` | 中文选题与写作提纲（结构 + 素材 + 待查清单）：文本创作/结构整理 |
| 17 | `co-team-lead` | 轻活 | `guiyi/gpt-6.1-sol` | 通用队长：纯调度、验收汇总，不直接产出代码/内容，轻模型够用 |
| 18 | `co-orchestrator` | —（不派发） | 不传（会话自身模型，默认 `guiyi/gpt-6.1-sol`） | 编排者不被派发、也不派发自己；会话自身模型不受池约束（可另选 astra 等） |

统计：重活档 7（astra）、轻活档 + 兜底 10（sol）、不派发 1（co-orchestrator）= 18。`hooks/inject-subagent-model.cjs` 的 `ROLE_MODEL` 只有前 17 条（orchestrator 不派发）。

相对旧四档表的变化：重活档 7 个角色（`co-fixer` / `co-cordis` / `co-designer` / `co-oracle` / `co-planner` / `co-council` / `co-team-member`）统一用 `guiyi/gpt-6.3-astra`，轻活档 10 个角色统一用 `guiyi/gpt-6.1-sol`；`co-orchestrator` 不派发。

## 3. 关键机制

1. **角色 → 模型只认调用参数 / hook，不认 agent frontmatter**：`agent` 文件里的 `model` 字段被忽略。
2. **显式传参是提示词约定**：`skills/orchestrator.md` 要求每次 `Agent` / `AgentSwarm` 都带 `model`；但模型可能漏传，纪律本身没有强制力。
3. **`PreToolUse` hook 是实际强制层**：`hooks/inject-subagent-model.cjs` 收到 `tool_name` 为 `Agent` / `AgentSwarm` 的调用，按 `tool_input.subagent_type` 查 `ROLE_MODEL`；若 `input.model` 与目标值不同，输出 `{"hookSpecificOutput":{"updatedInput":{...input,model}}}`，宿主替换参数后重新 zod 校验再执行。因此已知角色**漏传会被补、传错会被覆盖**。
4. **hook 的例外**：`input.resume` 或 `input.resume_agent_ids` 存在时跳过（续跑保留原子代理模型，不能再传 `model`）；未知 `subagent_type` 原样放行；脚本异常静默放行（fail-open），不是安全边界。
5. **池键必须与 `[secondary_model.models]` 表键逐字一致**（含 provider 前缀）；池里只有 `guiyi/gpt-6.1-sol` 与 `guiyi/gpt-6.3-astra`，传入其它值（包括 `kimi-code/*`）在调用时直接报错：`Invalid model "xxx". Available models: guiyi/gpt-6.1-sol, guiyi/gpt-6.3-astra.` 必须配 `[secondary_model].default_model`（当前 `guiyi/gpt-6.1-sol`），否则无法解析池键。没有 hook 改写时，不传 `model` 的子代理继承调用方模型，不是快/强分流。
6. **kimi-code 未入池**：本机订阅对 `provider = "managed:kimi-code"` 全部 403，所以 `kimi-code/k3.1-pro`、`kimi-code/k3.2-flash` 不在 `[secondary_model.models]` 里，池里没有占位键。`ROLE_MODEL` 只有 guiyi 两档，hook 注入的永远是池内键；`Agent(model:)` 写成 `kimi-code/*` 会在调用时由宿主直接报 `Invalid model`。未知角色 hook 不介入，其显式传入的 `model` 原样交给宿主 schema 校验。
7. **co-orchestrator 自身不受池约束**；`UserPromptSubmit` hook（`inject-orchestrator-discipline.cjs`）只对 main profile 为 `co-orchestrator` 的会话注入纪律提醒，不改变模型。

## 4. 已知风险与未决点

1. **没有基准数据**：astra vs sol 的能力差距、两档归属都是职责判断，需后续用真实任务回执质量/超时率校准（尤其 co-planner、co-team-member 归重活是否值得）。
2. **co-observer 降到 sol**：图片/PDF 细节识别精度未评测；若出现读图错误，把 `ROLE_MODEL["co-observer"]` 改为 `HEAVY_MODEL` 即可（一行）。
3. **co-council 的共识通道未验证**：即使分发到 astra，多模型并发/共识是否真实存在未确认；全部落到同一 guiyi 供应商也削弱「多模型」独立性，不可把它当多厂商背书。
4. **co-team-member 升到 astra 增加成本**：通用轻活回执也会用重模型；由 `co-team-lead`（sol）派发时仍按此表。
5. **hook 是 fail-open**：Node 路径变化、脚本报错、工具名不匹配都会静默放行；判错时可设 `COHUB_HOOK_DEBUG=1` 看 stderr。hook 实际改写的是工具参数，不能强制模型「先声明档位 / 必须调 Skill」。
6. **续跑保留原模型**：`resume` 跳过注入，若原代理是旧映射启动，续跑不会自动换档。
7. **屏幕/模型调用实测范围**：本次只验证了 hook 协议（合成 payload 的 stdout）与壳层注入（空会话触发 `SessionStart` 日志）；没有为了验证而提交任何 prompt，也没有跑 co-council 共识链路。
8. **提示词约束会被绕过**：`Skill` 不自触发、先声明档位、显式 `model` 都属于提示词层；关键约束必须落 hook 或宿主 schema。编排纪律 hook 只做 `additionalContext` 提醒，不是校验器。

## 5. 配置位置与备份

- 模型池、hook 注册：`~/.kimi-code/config.toml`（`[secondary_model]`、`[secondary_model.models]`、三组 `[[hooks]]`）。
- hook 脚本：`packages/kimi-cohub/hooks/inject-subagent-model.cjs`、`packages/kimi-cohub/hooks/inject-orchestrator-discipline.cjs`。
- 编排纪律日志：`~/.kimi-code/hook-logs/inject-orchestrator-discipline.jsonl`（每行 JSON，不记录 prompt 内容）。
- 本次备份：`config.toml.bak-20261222-123830`、`config.toml.bak-20261222-132141`（旧四档）、`config.toml.bak-20261222-135000-two-tier-discipline`（改两档 + 新 hook 前）、`config.toml.bak-20261222-140207-two-tier-only`（移出 kimi-code 两键、池只留 guiyi 两档前）。
- 本文件只写模型池键与显示名，不含任何 API Key。
