# Graphify 图查询短规则（六角色共用）

代码图是**加速器**，不是必需品：它帮你在「符号在哪、谁调用、改这里会影响谁」这类问题上少扫文件；不命中就立刻回退，不要等建图。

## 通道（安装器已自动补好）

`npm run install:local`（= marketplace add + plugin add）之后会自动调用
`scripts/install-graphify-mcp.mjs`，补一条**标准用户级 MCP** `cohub-graphify`：
`node <CODEX_HOME>/plugins/cache/<marketplace>/oh-my-codex-cohub/<version>/mcp/graphify_server.mjs`，
**不设 cwd、不设静态 workspace**——会话启动时宿主以当前项目根为 cwd 拉起子进程，所以每个工程自动对应自己的根。
通常你不需要做任何事；新开会话后工具列表里就有 `cohub_graph_query` / `cohub_graph_status`。

## 怎么用

- 查符号定义 / 引用 / 调用链 / 改动影响范围：优先调用 MCP 工具 `cohub_graph_query`（参数只有 `query` 与可选 `budget`）。
  - 结果里 `state=ok` 就用它给的行号继续 `read` 求证，**不要**把图输出当最终证据。
- 只看索引状态（是否已建、多大、多久前）：`cohub_graph_status`。
- 已知文件 / 已知路径：直接 `read`，不要为了「先查图」多绕一步。

## 缺图、图旧、失败

- 首次查询缺图时，服务会**自动做一次本地 AST 初建**（`--code-only`，无 LLM，只写工程内 `graphify-out/`）。同工程并发查询共享这一次建图，**不要每个角色各建一次**，也不要手工跑建图。
- 已有图需要更新事实时：以 `read` / `grep` 为准；确实需要重建，交给有 shell 写权限的角色执行维护 CLI：
  `node scripts/graphify-refresh.mjs --refresh`（有图增量、无图首建）。
- 无命中（`state=no-match`）、超时、CLI 缺失、`state=building`：直接回退 `grep` + `read`，并在结论里说明「图未命中，已用 grep/read 核实」。
- **不要**每次查询都触发重建；索引维护是显式动作，不是查询的副作用。

## 宿主差异与 fallback

- 工具列表里**没有** `cohub_graph_query`（宿主没加载 MCP / 注册失败 / 用了不支持用户级 MCP 的客户端）：先跑
  `node scripts/install-graphify-mcp.mjs --check` 看诊断（会指出 CODEX_HOME、已装缓存版本、现有条目归属），
  再按提示重跑安装器；期间用 `grep` + `read` 照常工作，不要空等建图。
- 只读角色（co-explorer / co-oracle）只用 MCP 的只读工具，不跑维护 CLI。

## 权限事实（Codex 版）

- MCP 只暴露 `cohub_graph_query` / `cohub_graph_status`：**没有** refresh 工具。原因是 Codex 的 MCP 服务器拿不到可信 agent 身份，无法按角色区分写权限。
- 因此建图 / 增量更新只能由有 shell 写权限的角色显式跑维护 CLI。
- 工程根由宿主可信来源决定（`COHUB_GRAPHIFY_WORKSPACE` / 启动 cwd，客户端声明了 `capabilities.roots` 时才走 MCP roots），**不接受**模型自报路径，所以不要试图传 `workspace` / `project_path`。
