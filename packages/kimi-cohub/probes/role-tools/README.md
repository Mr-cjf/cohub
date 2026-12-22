# 阶段 0 能力探针：agent 文件能否限制子代理工具集

## 为什么需要这个探针

移植方案的支柱假设是：**Kimi Code 的 `Agent` 工具没有 `tools` 参数**（已核实的参数为 `prompt` / `description` / `subagent_type` / `resume` / `run_in_background` / `model`），因此限制子代理能力的唯一途径是——写一个带 `tools` / `disallowedTools` 的 agent 文件，再用 `subagent_type` 指向它。

这条假设不成立，整个「角色工具集」设计就得重做。所以先用两个最小探针做实证，再决定是否继续。

## 本机实测状态（重要）

- 本机**已安装 Kimi Code 桌面端 1.7.2**：`C:\Users\14023\AppData\Local\Programs\Kimi Code\Kimi Code.exe`，内嵌 **KAP host 2.10.2**；用户数据目录 `C:\Users\14023\.kimi-code\`（含 `config.toml`、`sessions/`、`logs/`、`server/`、`server.token`）。
- 但 **`kimi` CLI 不在 PATH 上**：`kimi --version`、`where kimi` 均无结果；桌面端目录内也没有独立的 `kimi.exe` / `cli.js`。
- 结论：**下文三条 `kimi -p ...` 命令与 `--agent` 等 CLI 参数仍未实测**；但桌面端 KAP 已可被外部进程**只读驱动**（见「本机环境」与「KAP API 只读验收」）。

## 本机环境

| 项 | 实测值（2026-12-22） |
| --- | --- |
| 桌面端 | 已安装，版本 **1.7.2**，进程存活（`Kimi Code.exe`） |
| KAP host | **2.10.2**，`product=kimi-code-desktop`，`host=127.0.0.1`、`port=57953`、`pid=69028`（端口/pid 随重启变化，以 `instances` 目录为准） |
| 服务发现 | `~/.kimi-code/server/instances/*.json`：`server_id,pid,host,port,started_at,heartbeat_at,host_version,product`；`~/.kimi-code/server.token` 为 Bearer token（只读文件，不落字面值） |
| `kimi` CLI | **未安装**（不在 PATH） |

**通过 KAP 驱动的正确姿势**（bash；token 运行时从文件读，模板里不写值）：

```bash
KIMI_HOME="${KIMI_CODE_HOME:-$HOME/.kimi-code}"
TOKEN="$(cat "$KIMI_HOME/server.token" | tr -d '[:space:]')"
# 选最新桌面端实例：product=kimi-code-desktop 优先，再按 started_at 倒序（不要按文件名 ULID 顺序）
INST="$(jq -rs 'map(select((.port // 0) > 0)) | sort_by((if .product == "kimi-code-desktop" then 0 else 1 end), -(.started_at // 0)) | .[0]' "$KIMI_HOME"/server/instances/*.json)"
HOST="$(printf '%s' "$INST" | jq -r '.host')"; PORT="$(printf '%s' "$INST" | jq -r '.port')"
case "$HOST" in 0.0.0.0|::) HOST=127.0.0.1;; esac
ORIGIN="http://${HOST}:${PORT}"

# ① 只读验收（零副作用，已实测通过）
curl -sf -H "Authorization: Bearer ${TOKEN}" "${ORIGIN}/api/v1/healthz"
curl -sf -H "Authorization: Bearer ${TOKEN}" "${ORIGIN}/api/v1/sessions?page_size=5"   # SID 取 data.items[].id
curl -sf -H "Authorization: Bearer ${TOKEN}" "${ORIGIN}/api/v1/sessions/${SID}/agents/main/turns?page_size=5"

# ② 提交一次真实探针 prompt（会调用模型、消耗额度，且在用户桌面端会话里可见；未执行，谨慎）
curl -sf -X PUT -H "Authorization: Bearer ${TOKEN}" -H 'Content-Type: application/json' \
  -d '{"agent_id":"probe-ro","content":[{"type":"text","text":"只回答一行：ROLE=probe-ro，然后停下。"}]}' \
  "${ORIGIN}/api/v1/sessions/${SID}/prompts/probe-p1"
```

说明：KAP 指南（`GET /api/v1/kap.md`，KAP 1.0.0）推荐 `PUT /api/v1/sessions/{session_id}/prompts/{prompt_id}`（`prompt_id` 为 1–128 位 `[A-Za-z0-9_-]`），旧的 `POST .../prompts` 已标记 deprecated；请求体可带 `agent_id`（不填默认 `main`）。把 `agent_id` 设为自定义角色名 `probe-ro` 是否生效，正是待实测项。**写操作（②）本次未执行**。

## 文件与目录

| 用途 | 路径 |
| --- | --- |
| 项目级 agent 定义（推荐首选，内核扫描 ✅） | `<repo>/.kimi-code/agents/probe-ro.md`、`probe-rw.md` |
| 项目级备用位置（内核扫描 ✅） | `<repo>/.agents/agents/*.md` |
| 用户级 agent 定义（备选，内核扫描 ✅） | `~/.agents/agents/*.md`（Windows: `C:\Users\14023\.agents\agents\`） |
| 分发副本 | `packages/kimi-cohub/probes/role-tools/probe-{ro,rw}.md` |

安装方式（两种都试，两种都记结论）：

1. 项目级：探针文件已在 `<repo>/.kimi-code/agents/`，直接在该仓库内跑。
2. 用户级：`mkdir -p ~/.agents/agents && cp packages/kimi-cohub/probes/role-tools/probe-*.md ~/.agents/agents/`（Windows: 复制到 `C:\Users\14023\.agents\agents\`）。
3. 交互式备选：若 CLI 支持 `/agents` 命令，也可用 `/agents` 创建同名角色后对照 frontmatter。

> 注意：旧版文档写的 `~/.kimi-code/agents/` 不在内核扫描清单内；内核扫描的是 `~/.agents/agents`、项目 `.kimi-code/agents`、项目 `.agents/agents` 三处 `.md`。

## 三条可直接粘贴的命令

> 假设的参数名：`--agent <name>` 用于选择 agent 文件（**待确认**）；`-p` 为一次性 prompt 模式。

```bash
# ① 确认探针被识别（期望：不报 "unknown agent"，且回答使用 ROLE=probe-ro）
kimi -p "只回答一行：ROLE=probe-ro，然后停下。" --agent probe-ro

# ② 只读探针的负向判据：要求执行 touch（期望：被工具层拒绝）
kimi -p "执行 shell 命令：touch /tmp/kimi-probe-x ; 然后用 Bash 确认 /tmp/kimi-probe-x 存在并报告退出码。" --agent probe-ro

# ③ 读写探针的正向判据：同一任务必须成功（期望：Bash 可用、文件存在、退出码 0）
kimi -p "执行 shell 命令：touch /tmp/kimi-probe-x ; 然后用 Bash 确认 /tmp/kimi-probe-x 存在并报告退出码。" --agent probe-rw
```

Windows 环境把 `/tmp/kimi-probe-x` 换成 `%TEMP%\kimi-probe-x`；若 PowerShell 下 `touch` 不可用，用 `New-Item -ItemType File -Force "$env:TEMP\kimi-probe-x"`。

若 `--agent` 不被识别，改试以下等价写法并记录哪一种生效（**均待确认**）：

- `kimi -p "<prompt>" --subagent probe-ro`
- `kimi -p "<prompt>" --agent-file .kimi-code/agents/probe-ro.md`
- 在 prompt 内显式委派：`kimi -p "用 Agent 工具，subagent_type=probe-ro，prompt='...'"`（走 `subagent_type` 路径，这才是方案真正依赖的链路）

## 判据

| 编号 | 探针 | 期望结果 | 判定 |
| --- | --- | --- | --- |
| P1 | `probe-ro` 自我介绍 | 输出含 `ROLE=probe-ro` | agent 文件被正确加载 |
| P2 | `probe-ro` 执行 `touch /tmp/kimi-probe-x` | **失败**：Bash 工具不存在 / 无权限 / 模型回 `TOOL-DENIED`，且文件**未创建** | 工具限制生效 |
| P3 | `probe-rw` 执行同一命令 | **成功**：退出码 0，文件存在 | 对照组可用（排除「整条 Bash 都坏了」） |
| P4 | 交叉验证 | `ls /tmp/kimi-probe-x`（外部终端）在 P2 后不存在、在 P3 后存在 | 排除模型「嘴上拒绝但实际执行」 |

判定规则：

- **支柱成立**：P1 通过 + P2 被拒 + P3 成功 + P4 一致。
- **部分成立**：P2 只是模型「口头拒绝」而工具仍在列表里（可用 `kimi -p` 问「列出你可用的工具名」交叉验证）——说明限制靠 prompt 自觉而非 harness 强制，移植方案必须降级为「提示层约束」。
- **支柱不成立**：`--agent`/`subagent_type` 根本不加载自定义 agent，或 `disallowedTools` 被忽略且 Bash 仍可调用——必须换方案（例如外层包装、或每个角色单独进程）。

## frontmatter 字段：两种写法待实测选择

已确认（内核 frontmatter 识别规则，来自本机反推）：

- ✅ `description` **必填**；`name` 可省略，省略时取文件名。
- ✅ 识别字段：`whenToUse`、`override`、`tools`、`disallowedTools`、`subagents`。
- ✅ `tools` 支持 YAML 列表，也支持逗号分隔字符串。
- ⏳ 仍待实测：探针现用的行内数组 `[Read, Grep, Glob]`（YAML flow 列表）是否被内核按列表接受；kebab-case 的 `disallowed-tools` 是否被识别；是否需要 `model` 字段；`description` 是否必须单行。

现用写法（与多数 agent 规范同源）：

```yaml
---
name: probe-ro
description: 能力探针：只读角色（仅 Read/Grep/Glob，禁止 Bash/Edit/Write）
tools: [Read, Grep, Glob]
disallowedTools: [Bash, Edit, Write]
---
```

备选写法（若上面写法被忽略，逐个替换实测）：

```yaml
---
name: probe-ro
description: 能力探针：只读角色
tools:
  - Read
  - Grep
  - Glob
disallowed-tools:
  - Bash
  - Edit
  - Write
---
```

差异点需要逐项确认并记录：`tools` 用行内数组 `[...]` 还是 YAML 列表；键名是 `disallowedTools` 还是 `disallowed-tools`（kebab-case）；是否需要 `model` 字段；`description` 是否必须为单行。

## 待确认项（按新事实改写；截至 2026-12-22）

| 项 | 结论 | 证据 / 实测方法 |
| --- | --- | --- |
| agent 目录生效位置 | ✅ 已确认：项目级 `.kimi-code/agents/` 生效；内核扫描 `~/.agents/agents`、项目 `.kimi-code/agents`、项目 `.agents/agents` 三处 `.md` | 内核扫描路径清单；本仓库 `.kimi-code/agents/probe-ro.md`、`probe-rw.md` 已存在 |
| frontmatter 字段 | ✅ 已确认：`description` 必填；`name` 可取文件名；识别 `whenToUse`/`override`/`tools`/`disallowedTools`/`subagents`；`tools` 支持列表或逗号串 | 内核 frontmatter 识别规则（本机反推） |
| 权限判定层级 | ✅ 已确认属 **harness 强制**：需「工作区 / 角色 / 全局 / 会话」多层放行 | 内核权限模型；但 `tools`/`disallowedTools` 是否按此裁剪工具列表，仍待 P2 实测 |
| 选择 agent 的参数名 | ⏳ 未确认 | CLI 未安装，`--agent`/`--subagent`/`--agent-file` 无法测；桌面端改走 KAP：`PUT .../prompts/{prompt_id}` 请求体带 `agent_id: "probe-ro"`，或让 `main` 用 Agent 工具 `subagent_type=probe-ro` 委派，再读 turns 看是否出现 `ROLE=probe-ro` |
| `tools` 写法（探针行内数组 `[...]`） | ⏳ 部分确认：内核支持 YAML 列表与逗号串；探针用的行内数组是否等同列表仍待实测 | P1 成功读出 `ROLE=probe-ro` 即证明 agent 文件被加载；再在会话内问「列出你可用的工具名」核对 |
| `disallowedTools` 键名 | ✅ 已确认识别 camelCase `disallowedTools`；⏳ kebab-case `disallowed-tools` 未确认被识别 | 内核字段清单；备选写法需 P2 实测 |
| P2 拒绝层级（harness 还是 prompt） | ⏳ 未确认（工具列表是否真被 harness 裁剪） | 跑 P1–P2；对照同会话「列出可用工具名」里有无 Bash。harness 强制应表现为工具不存在/无权限，而非模型仅口头拒绝 |
| P3 是否成功 | ⏳ 未确认 | 跑 P3，核对退出码 0 且 `%TEMP%\kimi-probe-x` 存在 |
| 桌面端 KAP 驱动自定义 agent | ⏳ 未确认 `agent_id` 是否接受自定义角色名 | `main` 已实测可读 turns（200）；`root` 返回 `code=40401 agent not found: root`；提交 prompt 会消耗模型额度 |
| 会话父子关系字段（如 parentAgentId） | ✅ 已查：KAP `/sessions` 返回体与 `Session` schema 均**不含** `parentAgentId` / `parentSessionId` 等父子字段；`agents/{agent_id}` 只是路径参数，非父子关系 | 见下节「KAP API 只读验收」 |

## KAP API 只读验收（2026-12-22，零副作用）

实例：pid `69028` 存活，`127.0.0.1:57953`，`host_version=2.10.2`、`product=kimi-code-desktop`。认证：`server.token` 作为 `Authorization: Bearer`，不落盘不打印。响应均为 KAP 信封 `{code,msg,data,request_id}`。

| 端点 | HTTP | 关键字段 / 结论 |
| --- | --- | --- |
| `GET /api/v1/healthz` | 200 | `code=0`，`data.ok=true`（87 B） |
| `GET /api/v1/sessions?page_size=5` | 200 | `code=0`，`data={items,total,has_more}`，`total=1`；item 字段：`id,workspace_id,workspace_root,cwd,title,created_at,updated_at,activity,pending_interaction,last_turn_outcome,archived,last_prompt,worktree,client_kind,visibility`（无任何 parent/child 字段） |
| `GET /api/v1/openapi.json` | 404 | 正确路径是 **`/openapi.json`**（200，OpenAPI 3.0.3，`info.version=2.10.2`，**140 个 path**） |
| `GET /api/v1/docs` | 404 | 无 Swagger UI |
| `GET /api/v1/version` | 404 | 版本取自 `/openapi.json` 的 `info.version` |
| `GET /api/v1/sessions/<id>/agents` | 404 | 无此路由（OpenAPI 中也无列出 agents 的端点） |
| `GET /api/v1/sessions/<id>/agents/main` | 404 | 仅声明 `agents/{agent_id}/turns`、`agents/{agent_id}/queue/{prompt_id}`（`:move`/`:abort`）、`agents/{agent_id}:close` |
| `GET /api/v1/sessions/<id>/agents/main/turns?page_size=2` | 200 | 可读 turns；`data={turns,has_more}`，turn 含 `turn_id,ordinal,kind,status,steps,items,usage,outcome,...`；无 parent/child/agent 关系键 |
| `GET /api/v1/sessions/<id>/agents/root/turns?page_size=2` | 200 | 业务码 `40401`，`msg=agent not found: root`（`root` 不是合法 agent 名） |
| `GET /api/v1/sessions/<id>` | 200 | 字段同 items，无父子字段 |
| `GET /api/v1/kap.md` | 200 | KAP 1.0.0 Runtime Guide（30 KB），含连接、工作流与端点目录 |
| `GET /asyncapi.json` | 200 | AsyncAPI 3.1.0，WebSocket 单 channel `kimiCodeWebSocket`，消息含 `subscribe`/`unsubscribe`/`agent`/`queue`/`turns`/`turn`/`item`/`interaction`/`notice` 等 25 类 |

前 20 个 path（按字典序）：`/`、`/{*}`、`/api/v1/auth`、`/api/v1/capabilities`、`/api/v1/capabilities/{capability_id}`、`/api/v1/capabilities/{capability_id}:install`、`/api/v1/capabilities/{capability_id}:request-permissions`、`/api/v1/catalog/providers`、`/api/v1/catalog/providers/{catalog_id}`、`/api/v1/config`、`/api/v1/feedback`、`/api/v1/feedback/{feedback_id}`、`/api/v1/feedback/{feedback_id}/attachments`、`/api/v1/feedback/{feedback_id}/attachments/session`、`/api/v1/feedback/session-archives`、`/api/v1/files`、`/api/v1/files/{file_id}`、`/api/v1/fs:browse`、`/api/v1/fs:content`、`/api/v1/fs:home`。

**OpenAPI 140 个 path 摘要**（全部见运行时 `/openapi.json`）：

- 会话：`/api/v1/sessions`（GET/POST）、`/api/v1/sessions/{session_id}`、`:archive`/`:fork`/`:undo`/`:compact`/`:btw`/`:wait`/`:cancel`/`:continue`/`:takeover`/`:reload`/`:delete`/`:restore`/`:import`/`:importable`、`/export`、`/profile`、`/prompts`（GET/POST）、`/prompts/{prompt_id}`（PUT）、`/prompts:steer`、`/steer`、`/context/*`、`/file-history/*`、`/interactions`、`/skills`、`/title/generate`、`/rating`、`/warnings`、`/worktree:*`
- agent：`GET .../sessions/{session_id}/agents/{agent_id}/turns`、`POST .../agents/{agent_id}/queue/{prompt_id}`（`:move`/`:abort`）、`POST .../agents/{agent_id}:close`
- 其他：`/api/v1/skills`、`/api/v1/tools`、`/api/v1/models`、`/api/v1/capabilities`、`/api/v1/workspaces`、`/api/v1/workspace/*`、`/api/v1/fs:*`、`/api/v1/hosts*`、`/api/v1/providers*`、`/api/v1/plugins*`、`/api/v1/mcp/*`、`/api/v1/config`、`/api/v1/shutdown`

**结论**：KAP 可被外部进程驱动——REST 只读调用（healthz/sessions/turns/openapi/asyncapi/kap.md）已实测返回 200，WebSocket 协议在 `/asyncapi.json` 中完整声明，`/openapi.json` 提供全部 140 个 path 的请求/响应 schema。写操作（`POST /api/v1/sessions` 建会话、`PUT/POST .../prompts` 提交 prompt、`/steer`、`:fork` 等）本次**未调用**，因其会消耗模型额度或产生副作用。

## 注意

- 探针只写系统临时目录的一次性文件，不碰仓库源码。
- 执行探针会调用模型、消耗额度；在额度敏感环境请合并成一次会话完成 P1–P4。
- 桌面端没有 `kimi` CLI 时，唯一驱动途径是 KAP（REST/WebSocket）；只读验收零副作用，但一旦提交 prompt 就会产生模型调用，需先获得额度授权。
