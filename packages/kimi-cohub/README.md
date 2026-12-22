# kimi-cohub —— Kimi Code 版 cohub 编排套件

> **v0.1.1**（2026-12-22）—— 一句话定位：把 cohub 的中文智能体编排纪律以「agents + skills + hooks」三件套、零运行时代码地移植到 Kimi Code；18 个角色文件、其中 `Agent` 工具实际可派 16 个（见 §4.1），加宿主级 hook 强制，不编译插件、不改宿主安装包。

> 状态：**可行，但能力边界明确**（2026-12-22，Kimi Code 1.7.2 / KAP host 2.10.2 实测）。本包是「agents + skills + hooks」三件套，**零运行时代码**：没有自建服务、没有编译插件、不改 Kimi Code 安装包，全部依赖宿主已有的 agent 加载、frontmatter 工具白名单、hook 事件与 `[secondary_model]` 机制。
>
> 核心结论：**提示词没有强制力，关键约束必须落 hook**。本机用两个 hook 解决了两件事——① `PreToolUse` 强制子代理按角色用两档模型（astra / sol）；② `UserPromptSubmit` 给 `co-orchestrator` 会话每条用户消息注入「先声明档位、派发带 model 键」提醒。`Skill` 不自触发、分档/拆包纪律仍只是提示词约定。

## 1. 目录结构

```
packages/kimi-cohub/
├── agents/                      # 18 个 co-*.md（可直接复制到项目 .kimi-code/agents/）
│   ├── co-orchestrator.md       # 纯调度；正文自足，不依赖 Skill
│   ├── co-team-lead.md / co-team-member.md
│   ├── co-explorer.md / co-librarian.md / co-observer.md
│   ├── co-oracle.md / co-planner.md / co-council.md
│   ├── co-fixer.md / co-designer.md / co-cordis.md
│   ├── co-rule-user.md / co-rule-project.md / co-rule-app.md
│   ├── co-writer.md / co-editor.md / co-outliner.md
│   └── README.md                # 早期草稿（多处「待确认」已过时，非运行文件）
├── skills/
│   └── orchestrator.md          # 主会话 Skill 参考版；与 co-orchestrator 正文同源纪律
├── hooks/
│   ├── inject-subagent-model.cjs            # PreToolUse：按角色强制注入两档 model
│   └── inject-orchestrator-discipline.cjs   # UserPromptSubmit 注入纪律；SessionStart 仅日志
├── docs/
│   └── model-mapping.md         # 模型映射权威表：两档 + 18 角色逐行理据
├── probes/role-tools/           # 宿主 API / 角色工具面实测记录（诊断参考）
└── README.md                    # 本文件
```

项目内实际安装位置（本仓）：`.kimi-code/agents/co-*.md`、`.kimi-code/skills/orchestrator.md`、`.kimi-code/local.toml`。改完 `packages/kimi-cohub/` 的 agent/skill 后要重新复制到 `.kimi-code/` 才生效。

## 2. 架构（三件套 + 零运行时代码）

| 件 | 内容 | 宿主如何加载 | 角色 |
|---|---|---|---|
| **agents** | 18 个角色定义（frontmatter `description` / `tools` / `disallowedTools`）；`Agent` 工具实际只列 16 个，见 §4.1 | 扫描项目 `.kimi-code/agents/`（也支持 `.agents/agents/`、`~/.agents/agents/`）；选中 co-orchestrator profile 时其正文成为会话纪律 | 提供角色、工具面与提示词；`co-orchestrator` 正文自带分档/委派/验收规则 |
| **skills** | `orchestrator.md`（frontmatter `name: orchestrator`） | 主会话可调用 `Skill` 加载；**不是必需入口**，co-orchestrator agent 加载即生效，不依赖 Skill | 编排纪律的参考版/主会话入口 |
| **hooks** | 两个 Node 单文件脚本（仅内置模块 `fs`/`os`/`path`） | `~/.kimi-code/config.toml` 的 `[[hooks]]`；stdin 收 snake_case JSON，stdout 回 JSON | 宿主层强制：改工具参数、注入上下文、落诊断日志 |

### 两个 hook 的真实契约

1. **`inject-subagent-model.cjs`（`PreToolUse`，matcher `^(Agent|AgentSwarm)$`）**
   - 输入：`hook_event_name`、`tool_name`、`tool_input`（含 `subagent_type`、`prompt`、可选 `model`、`resume` / `resume_agent_ids`）。
   - 行为：按 `subagent_type` 查 `ROLE_MODEL`（17 条；co-orchestrator 不派发）；若 `input.model` 不等于目标值，输出 `{"hookSpecificOutput":{"updatedInput":{...input,"model":目标值}}}`。宿主据此替换参数，再走一遍 zod 校验后执行。
   - 跳过：`resume` / `resume_agent_ids` 续跑；未知角色；脚本异常静默放行（fail-open）。`COHUB_HOOK_DEBUG=1` 时 stderr 打印 `[inject-subagent-model] role -> model`。
   - 两档：重活 `guiyi/gpt-6.3-astra`（7 角色）；轻活+兜底 `guiyi/gpt-6.1-sol`（10 角色）。池里只有这两个键，无占位键；`kimi-code/*` 因订阅不可用（实测 403）未入池，`Agent(model:)` 写成它会在调用时直接报 `Invalid model`。`ROLE_MODEL` 只含池内两档，hook 注入的永远是池内键；未知角色 hook 不介入（fail-open），其 `model` 原样交给宿主 schema 校验。

2. **`inject-orchestrator-discipline.cjs`（`UserPromptSubmit` + `SessionStart` 各注册一条）**
   - `UserPromptSubmit`：从 payload 取 `session_id`；payload **没有** `profile` 字段，所以脚本读取 `~/.kimi-code/sessions/<ws>/<session_id>/agents/main/wire.jsonl`，取 last `profile.bind` 的 `profileName`。仅当其为 `co-orchestrator` 时，stdout 输出 `{"hookSpecificOutput":{"additionalContext":"【co-orchestrator 纪律…】…"}}`，宿主包成 `<hook_result hook_event="UserPromptSubmit">…</hook_result>` 注入本轮上下文；内容要求「第一行声明档位 T1/T2/T3（含 T0）；派发 Agent/AgentSwarm 必须显式带 model 键，并列出两档角色表；resume 不传 model；不需要先调 Skill」。
   - `SessionStart`：只写诊断日志（**不注入**）。它的 payload `profile` 是全局默认 `agent`，不是会话最终绑定的 `co-orchestrator`，因此不能用来判断 profile；注册它只是为了用「建空会话」零额度验证宿主确实调用了本 hook。
   - 日志：`~/.kimi-code/hook-logs/inject-orchestrator-discipline.jsonl`，每行 `{ts, hook, event, session_id, profile/payload_profile, source, injected/reason}`，**不记录 prompt 内容，不记录任何密钥**。环境变量 `COHUB_DISCIPLINE_LOG` 可覆盖路径（仅本地探针用）。异常静默放行，退出码始终 0。

> 为什么不用 `PreToolUse` 注入纪律：源码实测 `UserPromptSubmit` 输出处理函数 `nDt(r)` 会读取 `additionalContext` 并放进本轮 `parts`，所以它是原生支持的；只有真实用户来源的 prompt 才触发它（零额度验证不能提交 prompt，故实际端到端验证仅覆盖 `SessionStart` + 合成 payload）。

## 3. 安装 / 复现步骤（Windows，PowerShell）

路径按本机写死的地方是 `config.toml` 里的 hook `command`，仓库搬家后要同步改。以下不含任何 API Key。

### Step 1 复制 agents / skills 到项目

```powershell
$repo = "C:\Users\14023\myproject\cohub"
$pkg  = "$repo\packages\kimi-cohub"
New-Item -ItemType Directory -Force "$repo\.kimi-code\agents", "$repo\.kimi-code\skills" | Out-Null
Copy-Item "$pkg\agents\co-*.md" "$repo\.kimi-code\agents\" -Force   # 只复制 18 个角色，不要复制 agents/README.md
Copy-Item "$pkg\skills\orchestrator.md" "$repo\.kimi-code\skills\orchestrator.md" -Force
# 可选：诊断探针 co-* 不含它们；需要时复制 probes/role-tools/probe-*.md 到 .kimi-code/agents/
```

角色前置条件：`.kimi-code/local.toml`（本仓已提供）只含一条项目级 `allow` 规则，详见 `probes/role-tools/README.md`。若要复用到别的项目，可照抄该文件。

### Step 2 信任工作区

`.kimi-code/local.toml` 与项目级配置**仅在 workspace trusted 后被读取**。用桌面端点「信任」，或调用本地 API `POST /api/v1/workspaces/{workspace_id}/trust`。信任状态存于 `~/.kimi-code/workspace-trust/<workspace-id>`。

### Step 3 配置 `~/.kimi-code/config.toml`

先备份（本机已有 `config.toml.bak-20261222-140207-two-tier-only` 等）。在已有 `models` / `providers`（`guiyi` 的 API Key 与端点由用户自己配置，本包不包含）基础上，确保尾部包含：

```toml
[secondary_model]
default_model = "guiyi/gpt-6.1-sol"   # 轻活档 + 兜底
default_effort = "on"

[secondary_model.models]
"guiyi/gpt-6.1-sol" = "GPT-6.1 Sol（轻活档+兜底）"
"guiyi/gpt-6.3-astra" = "GPT-6.3 Astra（重活档）"

[[hooks]]
event = "PreToolUse"
matcher = "^(Agent|AgentSwarm)$"
command = '"C:/Program Files/nodejs/node.exe" "C:/Users/14023/myproject/cohub/packages/kimi-cohub/hooks/inject-subagent-model.cjs"'
timeout = 10

[[hooks]]
event = "UserPromptSubmit"
command = '"C:/Program Files/nodejs/node.exe" "C:/Users/14023/myproject/cohub/packages/kimi-cohub/hooks/inject-orchestrator-discipline.cjs"'
timeout = 10

[[hooks]]
event = "SessionStart"
command = '"C:/Program Files/nodejs/node.exe" "C:/Users/14023/myproject/cohub/packages/kimi-cohub/hooks/inject-orchestrator-discipline.cjs"'
timeout = 10
```

要点：
- 池里 2 个键必须与 `[models."<键>"]`（Provider 侧模型定义，此前已在配置里）逐字一致；`Agent(model:)` 只接受池键，传不存在的键硬报 `Invalid model "xxx". Available models: guiyi/gpt-6.1-sol, guiyi/gpt-6.3-astra.`，缺池键/缺 `default_model` 会报 could not be resolved 类错误。
- hook `command` 路径改为你机器的 Node 与脚本绝对路径；`timeout` 1–600 秒。`matcher` 省略即匹配全部（纪律脚本自己按事件和 profile 过滤）。TOML 中多条 `[[hooks]]` 是数组，可共存。
- 池里只有 `guiyi/gpt-6.3-astra`、`guiyi/gpt-6.1-sol` 两个键；`kimi-code/*` 因订阅不可用未入池，不是池键。

### Step 4 验证本地 hook（零额度）

```powershell
node --check "$pkg\hooks\inject-subagent-model.cjs"
node --check "$pkg\hooks\inject-orchestrator-discipline.cjs"
# 1) 映射：应输出 updatedInput，co-oracle → guiyi/gpt-6.3-astra
'{"hook_event_name":"PreToolUse","tool_name":"Agent","tool_input":{"subagent_type":"co-oracle","prompt":"x","description":"x"}}' | node "$pkg\hooks\inject-subagent-model.cjs"
# 2) 漏传 co-explorer → 应补 guiyi/gpt-6.1-sol；带 resume → 应无输出
```

纪律 hook 合成探针（不经过宿主，不消耗额度）：把 `COHUB_DISCIPLINE_LOG` 指向临时文件，jsonl 里按 `{"hook_event_name":"SessionStart","session_id":"probe"}`、`{"hook_event_name":"UserPromptSubmit","session_id":"<真实 co-orchestrator 会话 id>"}` 喂 stdin；应看到 `injected:false` 与 `injected:true, source:"wire"`，后者 stdout 是以 `{"hookSpecificOutput":{"additionalContext":…}}` 开头的 JSON。

### Step 5 用空会话验证宿主真的调用 hook（不提交 prompt，零额度）

本地 KAP API：`~/.kimi-code/server.token` 作为 `Authorization: Bearer <token>`（**只读进内存，不要打印或写入脚本**）；端口/实例从 `~/.kimi-code/server/instances/*.json` 选 `product=kimi-code-desktop` 且 `started_at` 最大者。创建空会话：

```http
POST /api/v1/sessions
Content-Type: application/json
{"title":"hook-empty-verify","cwd":"C:\\Users\\14023\\myproject\\cohub","agent_config":{"profile":"co-orchestrator","model":"guiyi/gpt-6.1-sol"}}
```

**不要调用任何 prompts 提交端点**（`PUT/POST /api/v1/sessions/{sid}/prompts/...` 会调模型计费）。创建后等 1–2 秒查日志 `~/.kimi-code/hook-logs/inject-orchestrator-discipline.jsonl`，应出现：

```json
{"ts":"…","hook":"inject-orchestrator-discipline","event":"SessionStart","session_id":"session_…","payload_profile":"agent","source":"startup","mode":"diagnostic_only"}
```

同时 `~/.kimi-code/sessions/<ws>/<sid>/agents/main/wire.jsonl` 出现 `{"type":"profile.bind","agentId":"main","profileName":"co-orchestrator"}`（实际记录不带 `modelAlias`）——这证明绑定了 co-orchestrator profile，也解释了为何 `SessionStart` 的 `payload.profile` 不能用来判定（它是默认 `agent`），而 `UserPromptSubmit` 必须回查 wire。

### Step 6 启动编排会话

在 Kimi Code 选择/绑定 `co-orchestrator` profile（或 API 以 `agent_config.profile="co-orchestrator"` 建会话）即可；首条用户消息到达时宿主触发 `UserPromptSubmit` hook，日志出现 `injected:true`，模型上下文出现纪律提醒。主会话若想手动加载技能，也可用 `Skill("orchestrator")`；不调用不影响 co-orchestrator 正文生效。

## 4. 能力边界：哪些硬、哪些软、哪些没有

| 类别 | 约束 | 由谁保证 |
|---|---|---|
| **hook 强制（硬）** | `ROLE_MODEL` 17 条中实际可派的 16 个角色（`co-team-lead` 被防嵌套过滤，见 §4.1）经 `Agent` / `AgentSwarm` 派发时，实际 `model` 落到两档之一；漏传补、传错覆盖 | `inject-subagent-model.cjs` + 宿主 `updatedInput` → 重新 zod 校验 |
| **工具 schema / 白名单（硬）** | `Agent` 必填 `prompt`/`description`/`subagent_type`；`AgentSwarm` 的 `items` 2–128、`{{item}}`、prompt 互异、swarm 模式开启；`Invalid model` 报错；各 agent `tools`/`disallowedTools` 过滤 | Kimi Code / KAP host |
| **上下文注入（软性强制提醒）** | co-orchestrator 会话每条用户消息看到「先声明档位 T1/T2/T3；派发带 model；resume 不传 model」 | UserPromptSubmit hook 注入 `additionalContext`；**只提醒，不校验回复、不阻断调用** |
| **提示词约定（无运行时强制力）** | 首行声明档位、显式按表传 `model`、拆包 ≤3 诉求/≤2 模块域、单批 ≤5、时间预算 ≤5 分钟、目标 ≤8 步、先 Skill 等全部流程纪律 | `agents/*.md` / `skills/orchestrator.md` 提示词；违规只能事后审核 |
| **不可用 / 未验证** | Tower / worktree 隔离（当前 KAP 内置工具无 `Tower*`，需实验开关且暂不可用；多写者只有串行或暂缓）；`kimi-code/*` 订阅 403（故未入池）；co-council 共识通道未验证；co-observer 在 sol 上的视觉精度未评测 | 见 §5 与 `docs/model-mapping.md` §4 |

补充：Kimi Code 的主会话工具面包含 Skill，但**模型不保证主动调用 Skill**；`co-orchestrator` 的定义已改为正文自足、Skill 可选，并把旧的「启动第一步必须先 Skill 激活」删掉。Skill 若被加载，与正文冲突时以 agent 正文为准。

### 4.1 可派角色与限制（16/18）

本包提供 18 个角色文件，但 **`Agent` 工具的「Available agent types」只列 16 个**。原因是宿主对 `tools` 里含 `Agent` / `AgentSwarm` 的角色做**防嵌套过滤**——带这两个工具的角色（本包中是 `co-orchestrator` 与 `co-team-lead`）不出现在可选类型列表里，以免代理无限自我嵌套。

| 缺失角色 | 影响 | 说明 |
|---|---|---|
| `co-orchestrator` | **无实际损失** | 它本身就是主代理：把 `agent_config.profile` 设为它时其正文即成为会话纪律，不需要再被另一个代理派发一次 |
| `co-team-lead` | **真损失** | 队长无法被 orchestrator 派发，见下方「两级团队退化」 |

对照事实：`profile=agent` 的会话（不绑定任何 `co-*` profile 的普通会话）**可列全 18 个**，因为它自身不在被过滤的代理集合内。也就是说过滤跟随「当前主代理是谁」变化，不是角色文件写错了。

**两级团队结构退化为一级。** 设计意图是 orchestrator → `co-team-lead` → `co-team-member`：orchestrator 只拆大目标，队长再把每个大目标往下拆成成员粒度的任务。由于 `co-team-lead` 不可被派发，同一会话内实际只剩 orchestrator → 成员 的一级结构，拆包粒度只能由 orchestrator 自己一次拆到位。

**绕法**：需要两级结构时，另开一个会话把 `agent_config.profile` 设为 `co-team-lead`，让队长本身当主代理（其正文直接生效），再由它派发 `co-team-member` 等成员。这样两级结构成立于**会话边界**上：上层会话的 orchestrator 只对下层会话派活，而不是在同一会话内嵌套派发队长。代价是跨会话交接要人工或外部脚本搬运上下文，宿主没有跨会话任务树。

## 5. 失败模式（为什么必须落 hook）

1. **提示词约束会让模型绕过**：模型常忽略「必须调 Skill」「必须先声明档位」「必须显式传 model」。任何关键约束如果只写在 markdown 里，就只是建议；先跑再修不可靠。解决：把能改运行时状态的约束做成 hook（如模型注入），把状态注入做成 hook（如纪律提醒），其余在文档中诚实标成约定。
2. **hook 也可能静默失效（fail-open）**：Node 路径变化、脚本语法错、stdin 解析失败、工具名不是 `Agent`/`AgentSwarm`、`subagent_type` 不匹配表时都放行。排查：`COHUB_HOOK_DEBUG=1` 看 stderr；看纪律日志是否增长；看 `config.toml` 的 `[[hooks]]` 是否被 GUI 回写覆盖（配置类文件有并发写者，改完必须复查全量 diff）。
3. **profile 取不到**：`UserPromptSubmit` payload 无 profile；若 `wire.jsonl` 路径变化/会话没有 `profile.bind`，脚本判为「非 co-orchestrator」不注入（日志 `source:"wire", profile:null`）。可查日志定位；SessionStart 的 `profile` 是全局默认值，不能替代。
4. **UserPromptSubmit 只对真实用户来源 prompt 生效**：合成事件、部分自动消息可能不触发；不要靠它做安全拦截，它只是上下文提示。
5. **续跑不换档**：`resume` / `resume_agent_ids` 跳过模型注入，保留原子代理模型（也是宿主硬限制：续跑不能传 `model`）。
6. **kimi-code 403 仍可能以其他路径出现**：两键已移出子代理池，`Agent(model:)` 写它们会直接 `Invalid model`；但 `[models]` 里 `provider = "managed:kimi-code"` 的条目仍在，主会话或子代理默认模型直接选到它们时仍会 403，这不是配置错误。检查实际日志里的 `model=`。
7. **配置漂移**：`[secondary_model.models]` 显示名、池键、`ROLE_MODEL`、两份文档必须同步；改模型只改 `docs/model-mapping.md` 不同步脚本 = 文档与运行不一致。`config.toml` 含密钥，任何输出/提交前必须脱敏。
8. **不要把演示性验证当端到端**：本次零额度只验证了合成 payload 与空会话 `SessionStart` 被宿主调用；`UserPromptSubmit` 的真实用户回合注入需在允许消耗额度的会话里看日志 `injected:true` 与模型是否照做来确认。

## 6. 本次收尾证据（2026-12-22）

- `inject-subagent-model.cjs` 探针：co-oracle 传 `guiyi/gpt-6.1-sol` → 被覆盖为 `guiyi/gpt-6.3-astra`；co-explorer 漏传 → 补 `guiyi/gpt-6.1-sol`；带 `resume` → 无输出。
- `inject-orchestrator-discipline.cjs` 合成 stdin 探针（不经过宿主）：非 co-orchestrator 的 UserPromptSubmit → 无输出；用真实 `session_2cbddaf9-fec6-4ed5-9f13-bea4df7e2e00`（wire `profileName:"co-orchestrator"`）的会话 id → 输出 950 字节 `additionalContext`；日志写 `injected:true`。另以本次空会话 id 做同样合成探针 → 从 wire 解析 profile 后注入成功。
- 空会话 `session_8d493d9d-62ea-42b8-aa86-9b8ab6f4b9d2`（title `fix-breaks-hook-empty-verify-1348`，`agent_config.profile=co-orchestrator`）创建后：日志出现 `SessionStart … payload_profile:"agent", source:"startup", mode:"diagnostic_only"`；wire 出现 `profile.bind … profileName:"co-orchestrator", modelAlias:"guiyi/gpt-6.1-sol"`。**未提交任何 prompt，未调用任何模型**，所以 `UserPromptSubmit` 的真实宿主调用未在此次空会话中发生（仅合成验证 + SessionStart 宿主调用）。
- 配置校验（2026-12-22 14:11 最终两档）：`/api/v1/config` 返回 `secondary_model.models` 正好 2 键（`guiyi/gpt-6.1-sol`、`guiyi/gpt-6.3-astra`）、`defaultModel = guiyi/gpt-6.1-sol`、响应无 `warnings` 字段（空）；`hooks` 3 条（PreToolUse→`inject-subagent-model.cjs`，UserPromptSubmit / SessionStart→`inject-orchestrator-discipline.cjs`），两个脚本 `node --check` 通过。
- 最终空会话 `session_10f40ed8-f48a-4bc9-8af6-14f8d229bbef`（title `fix-breaks-pool-two-tier-verify-20261222-141132`，`agent_config.profile=co-orchestrator`）：纪律日志出现该会话的 `SessionStart`，wire 出现 `profile.bind → co-orchestrator`；**未提交任何 prompt，未调用任何模型**。
- 一致性核对（一次性脚本，跑完已删，27 项全 PASS）：池键集合精确等于 `{guiyi/gpt-6.1-sol, guiyi/gpt-6.3-astra}`；`ROLE_MODEL` 17 条取值全部 ⊆ 池键且与 `docs/model-mapping.md` §2 逐字一致（重活 7→astra，轻活 10→sol），泄漏/错值注入均被改写为池内目标值；18 角色在 §2 表格无遗漏无多余；纪律 hook 文本的两档角色与 `ROLE_MODEL` 分档一致；仓库 `.kimi-code/agents/*.md` 18 个与 `packages/kimi-cohub/agents/*.md` 哈希逐一一致，`.kimi-code/skills/orchestrator.md` 与源一致。

权威模型表与逐角色理由见 [docs/model-mapping.md](docs/model-mapping.md)；工具名/参数实测背景见 [probes/role-tools/README.md](probes/role-tools/README.md)。
