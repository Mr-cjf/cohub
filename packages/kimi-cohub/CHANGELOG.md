# Changelog

本包只记录面向使用者的交付内容与已知边界，不涉及运行时 API（本包无运行时代码）。

## 0.1.0 (2026-12-22)

首个版本：把 cohub 的中文智能体编排纪律以「agents + skills + hooks」三件套移植到 Kimi Code（实测宿主 Kimi Code 1.7.2 / KAP host 2.10.2）。本包**零运行时代码**——没有自建服务、没有编译插件、不改宿主安装包，全部依赖宿主已有的 agent 加载、frontmatter 工具白名单、hook 事件与 `[secondary_model]` 机制。

### 交付内容

- **18 个角色 agent**（`agents/co-*.md`）：orchestrator / team-lead / team-member / explorer / librarian / observer / oracle / planner / council / fixer / designer / cordis / rule-user / rule-project / rule-app / writer / editor / outliner。凭 frontmatter 的 `description` / `tools` / `disallowedTools` 提供角色与工具面；只读角色不含写工具，`co-orchestrator` 无 Edit/Write/Bash。
- **orchestrator skill**（`skills/orchestrator.md`）：主会话可选入口，与 `co-orchestrator` 正文同源纪律。**不是必需入口**——绑定 `co-orchestrator` profile 时正文即生效；`Skill` 不自触发。
- **2 个 hook**（`hooks/*.cjs`，仅用内置 `fs` / `os` / `path`）：
  - `inject-subagent-model.cjs`（`PreToolUse`，matcher `^(Agent|AgentSwarm)$`）：按 `subagent_type` 查 17 条角色→模型表，经 `hookSpecificOutput.updatedInput` 改写 `model`；漏传补、传错覆盖；`resume` / `resume_agent_ids` 跳过；未知角色与脚本异常 fail-open。
  - `inject-orchestrator-discipline.cjs`（`UserPromptSubmit` + `SessionStart` 各注册一条）：仅对 main profile 为 `co-orchestrator` 的会话注入「先声明档位、派发显式带 model」的 `additionalContext`；`SessionStart` 只写诊断日志、不注入。日志不记录 prompt 内容，不记录任何密钥。
- **模型映射两档**（权威表见 `docs/model-mapping.md`）：重活档 `guiyi/gpt-6.3-astra`（7 个角色）、轻活档兼兜底 `guiyi/gpt-6.1-sol`（10 个角色）、`co-orchestrator` 不派发（1 个）。档位归属是基于职责性质的工程判断，**未做模型基准对比**。
- **权限放行方案**：项目级 `.kimi-code/local.toml` 提供一条 `allow` 规则（`scope = "project"`、`pattern = "*"`），使默认 manual 模式下 Edit / Write / 非只读 Bash 不必逐次人工审批；危险命令守卫与用户级 deny / ask 规则仍排在 allow 之前生效；agent 的 `tools` / `disallowedTools` 是更窄的一层过滤，本规则不放宽只读角色。**前提：工作区已 trusted**，否则 local.toml 不被读取。
- **安装步骤**：见 `README.md` §3——复制 agents / skills 到项目 → 信任工作区 → 配置 `~/.kimi-code/config.toml` 的 `[secondary_model]` 与 3 组 `[[hooks]]` → 零额度验证 hook → 启动编排会话。

### 已知限制

- **Tower 不可用**：当前 KAP 内置工具面无 `Tower*`，worktree 隔离不可用；多写者只能串行或暂缓。
- **kimi-code 订阅 403**：本机订阅对 `provider = "managed:kimi-code"` 全部返回 403，故 `kimi-code/*` 未入模型池，`Agent(model:)` 写成它会直接报 `Invalid model`。若主会话默认模型仍选到这些条目，仍会 403，这不是配置错误。
- **无机器可读任务树**：Kimi Code 没有任务树 / 依赖图的原生数据结构，任务分解与依赖只存在于提示词与回执文本中，无法被程序校验、无法据此续跑。
- **Council 未实现**：`co-council` 目前只有角色定义与两档映射，多模型并行共识通道未验证；且各档同属一个供应商，不能当作多厂商交叉验证。
- **AgentSwarm 受限**：受宿主 schema 约束（`items` 2–128、`{{item}}` 占位、prompt 互异、需开启 swarm 模式），可用规模与稳定性未做端到端评测。
- 其他边界：hook 为 fail-open，不是安全边界；`resume` 续跑保留原子代理模型、不换档；`UserPromptSubmit` 只对真实用户来源 prompt 生效；先声明档位 / 显式传 model / 先调 Skill 等提示词层约束无运行时强制力。详见 `README.md` §4–§5 与 `docs/model-mapping.md` §4。
