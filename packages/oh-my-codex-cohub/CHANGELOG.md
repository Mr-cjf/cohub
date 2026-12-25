# 变更记录

## [1.9.0] - 2026-12-25

### 新增

- **Codex 子代理派发与审计链路**：新增 `cohub-agents` MCP（`cohub_prepare_agent` / `cohub_audit_agent`）以及 `scripts/agent-capabilities.mjs`、`scripts/agent-audit.mjs`、`scripts/dispatch-agent.mjs`。JS 宿主可逐次准备、原生 `spawn` 并回读线程审计；无脚本加载能力的宿主按技能逐步调用真实工具。
- **全局唯一子代理配置**：默认读取 `${CODEX_HOME:-~/.codex}/oh-my-codex-cohub/config.json`，仅由 `COHUB_CONFIG` 覆盖该全局文件；`--config` 仅用于独立 CLI 诊断，不读取项目配置或旧配置，也不修改主会话。
- **原生能力门禁与计划时效**：原生 spawn 优先使用 `fork_turns: "none"`，其次 `fork_context: false`，仅在明确支持无 fork 的直接覆盖时传模型/推理强度，不混用参数；队列补位与重试在实际发送前重读配置并重新探测，不复用旧计划，能力或配置错误明确阻断。

### 验证

- `scripts/validate.mjs` 增加 `cohub-agents` 注册、环境变量白名单与派发脚本打包检查；示例配置解析改用显式隔离层，不再读取用户、旧版或项目配置。
- `test/plugin.test.mjs` 覆盖 Agents MCP 初始化/工具发现、派发 helper 公开入口与 validate 全局隔离。

## [1.8.4] - 2026-11-30

### 修复

- **测试断言在 Windows runner 上比较未规范化的路径**：`test/graphify-mcp.test.mjs` 的「模型硬塞 workspace / project_path」用例改为比较 `realpath` 后的路径，并允许 `project=` 输出长名或短名。windows-latest 的 `tempdir()` 是 8.3 短名（`C:\Users\RUNNER~1\…`），而 runner cwd 与结果里的 project 都已被 realpath 变成长名（`C:\Users\runneradmin\…`），直接比字符串会误报「cwd 没停在可信根」。**产品行为无需改动**（可信根解析正确），只是断言口径与事实对齐。

## [1.8.3] - 2026-11-30

### 修复

- **Windows 检出下的 drift 误报**：`scripts/build-graphify-core.mjs` 的 `sourceHash()` 先做行尾规范化（`\r\n` → `\n`）再哈希。本仓 `core.autocrlf=true`，windows-latest 检出为 CRLF、Linux 为 LF，同一份源算出两个哈希，`npm run build:codex`（validate）在 Windows runner 上误报「源变了没重新生成」（实测 CRLF 原文 `165898c…` vs 规范化 `9fa945…`）。规范化后两端一致，已入库的 `graphify-core.mjs` banner 无需重写。

## [1.8.2] - 2026-11-30

### 修复

- **POSIX 主机上的绝对路径判定**：`planRegistration` 改用与平台无关的 `isAbsolutePathOf`（本机 `isAbsolute` 或 `win32.isAbsolute` 任一成立即算绝对路径）。1.8.1 只修了 basename，Linux 上 `C:\...\graphify_server.mjs` 仍被当成「插件声明的相对 args」而走 `add`（Linux CI 实证：`'add' !== 'skip'`），导致已指向当前版本的条目被反复重加。

## [1.8.1] - 2026-11-30

### 修复

- **安装器在 POSIX 主机上误判自己的条目**：`scripts/install-graphify-mcp.mjs` 原先直接用平台相关的 `node:path.basename` 比较，Linux 上 `C:\...\graphify_server.mjs` 取不到文件名，导致本插件自己的条目被判为「用户自定义」并 refuse（Linux CI 实证：`'refuse' !== 'skip'`）。改为与平台无关的 `baseNameOf`：先把反斜杠统一成 `/` 再取 basename；Windows 行为不变。
- **`mcp/graphify-core.mjs` 随 DSH 源重新生成**：带上 POSIX 进程组终止修复，`source-sha256` 同步更新（drift 门禁通过）。

## [1.8.0] - 2026-11-30

### 新增

- **`cohub-graphify` MCP 服务**：`.mcp.json` 注册第二个零依赖服务（`node ./mcp/graphify_server.mjs`），只暴露两个只读工具 `cohub_graph_query`（查符号/关系）与 `cohub_graph_status`（看索引状态与新鲜度），不提供写/刷新工具。
- **共享 Graphify 核心**：`mcp/graphify-core.mjs` 由 `npm run build:graphify` 用 bun 从唯一真源 `packages/dsh-cohub/src/graphify.ts` 打包成自包含 ESM，只依赖 `node:` 内置模块；安装者只需 Node ≥ 20，不需要 bun、不需要 `npm install`。生成文件**必须入库**（Codex marketplace 直接读仓库），文件头写入源文件 sha256。
- **首次缺图自动建图**：目标工程没有图时自动跑一次本地 AST 派生索引（`extract . --code-only --no-cluster --max-workers 1`，不含语义 LLM），只写工程内 `graphify-out/`；同一工程并发首查只建一次。
- **查询不限并发，但仍有遍历预算与字符上限**：按符号/关系返回小结果（`budget` 控制节点/边遍历量，超出返回 TRUNCATED；输出另有字符上限），不读整图；同一工程并发首查由 single-flight 合并为一次建图（刷新走 CLI，不在 MCP 内）。图不保证最新或完整，初建失败/过期/无结果时回退 grep。

### 变更

- **维护走 CLI，不走 MCP**：刷新用 `npm run graphify:refresh`（或 `scripts/graphify-refresh.mjs --status/--refresh`）；MCP 侧只有 `graphify_query` / `graphify_status`，不提供 refresh 工具。角色引导与写类角色手刷权限属宿主差异，本宿主由 CLI 承担。
- **drift 门禁**：`npm run build`（`scripts/validate.mjs`）校验 `mcp/graphify-core.mjs` 的 source-sha256 与源文件一致，并断言其自包含（无相对路径、无兄弟包、无 `@deepseek-ai/*` 引用）；源变了没重新生成即构建失败。

## 1.7.0（2026-11-06）

### 新增

- `references/batch-execution.md` 新增「单包容量上限」小节：单包可独立判定的诉求 ≤3 项、涉及模块或子系统域 ≤2 个；跨模块交叉比对与多条件合成判定禁止入包，须单独收口；超限时拆分为多包同批并行。
- 新增聚合四条件（证据重叠 / 结论互不依赖 / 无写冲突 / 未超容量上限），并明确「同一上层目标、同一交付主题」本身不构成聚合理由。
- 新增跨包汇总归属规则，以及「拆分不足 / 拆分过度」的对称违规判据。
- `references/efficiency.md` 任务字段新增 `粒度自检`（诉求 N / 模块域 N / 交叉比对 有|无），派发前必填。

### 变更

- 明确区分「并发数上限」与「单包体量上限」：并发数仍不设任何数字上限，单包内容体量受上述容量上限约束；`efficiency.md` 与 `batch-execution.md` 双向交叉引用。
- 「一次交付完整新增范围」的判定改为按证据集划分，不再按「上层主题相同」合并。
- `skills/cohub/SKILL.md`：轻任务合并为一个 worker 的前提补入容量上限约束。

## 1.6.4（2026-10-17）

- 明确验证遵循委派范围、不自行扩大为全量：确需扩大时说明目的与范围，由主调度决策（co-fixer / co-planner）。
- 成功只读检查证据仅在覆盖相同输入、范围和环境时复用，外部状态或后台任务未结束时不得复用；保留合理复验例外（用户要求、TDD、竞态/稳定性计划性重复、相关变更或明确诊断目的）。
- 失败只阻断下游：只修复失败任务及受影响任务，完成后复核受影响检查；统一验证不逐项重复同一整套构建，失败后只重跑受影响检查。
- 输入 diff 未变化且审查范围不变时不重复审查；新增修复或变更再复核受影响部分。
- 新增验证策略契约静态回归（`test/verification-policy.test.mjs`）：只锚定稳定策略文字条款，不保证运行时模型行为。

## 1.6.3（2026-10-17）

- ContextGuard 默认策略统一为全部角色 `none`：任务指令与附加上下文分开，默认不附历史文件、决策、错误或依赖摘要；`none` 仍携带完整任务指令（目标只表达一次、必要输入、真实约束、验收），不是零任务信息。
- 前序关键结论及来源经任务指令的「必要输入 / 真实约束」显式交接，不依赖附加上下文；`dependsOn` 只表达调度依赖，不自动传播摘要。
- `relevant`/`summary` 仅在委派方明确选择时启用，保留既有数量与字符软预算，只补充材料、不取代必要输入。
- 目标去重（只表达一次）；简单任务不生成仅重复目标的空壳契约，不填空字段；决策与验收必须来自真实输入或前序产出。
- 任务状态机与回传字段、宿主 `fork_turns` / 主会话 `ultra` 规则保留不变；`none` 与 `fork_turns=none` 无关，插件不承诺宿主不继承历史。
- 新增 8 项 ContextGuard 默认策略静态回归（`test/context-policy.test.mjs`），覆盖默认表、显式 opt-in、依赖交接、空壳去重、状态保留与 fork 边界；静态回归只防规范回退，不验证运行时模型行为。

## 1.6.2（2026-10-17）

- Council 兼容 `summary` / `full` 两种结果模式：默认省略 `result_mode` 时保持既有 full 行为；`summary` 下省略成员正文并标注「原始长度 / 已省略」，chair 综合与错误信息完整保留。
- 无 chair 显式配置时回退到任一成员观点，不丢失立场。
- chair 汇总保留元信息与完整错误：broken 成员错误完整上抛且不标记成功。
- 纯调度语义与既有两层聚合行为保持不变。

## 1.6.1（2026-10-15）

- 修复 Orchestrator 入口启停时改写受管区块外用户空白和尾部内容的问题。
- 修复入口文件并发修改保护：最终提交前再次校验，原子替换失败时不覆盖用户文件。
- 修复测试解析器读取真实用户配置导致的污染，完整测试恢复为 56/56 通过。

## 1.6.0（2026-10-15）

- 增加可撤销的默认 Orchestrator 入口：`orchestrator:status`、`orchestrator:enable`、`orchestrator:disable`。
- 启用入口后，普通工程、部署状态、故障排查、测试和远程检查任务默认先委派 worker；闲聊、用户明确豁免和更高优先级规则继续跳过。
- 管理脚本保留用户 AGENTS 内容，支持幂等启停、override 选择、CRLF、备份和损坏标记拒绝写入。
- 明确指导模式与严格权限隔离的边界；当前版本不把 Hooks 或模型提示包装成严格模式保证。

## 1.5.1（2026-10-14）

- 明确 `dispatch_prepare` / `dispatch_send` 两阶段派发：先收齐全部就绪任务及完整参数，再连续提交原生调用；容量不足时保留队列。
- 增加实际派发时间、启动 spread 和任务重叠量的验收记录要求，并说明宿主启动间隔的边界。
- 将派发准备、发送与模型解析约束集中到效率规范，其他技能改为引用。

## 1.5.0（2026-10-14）

- 新增按角色解析的 `subagents` 配置，可为 defaults 和各 `co-*` 角色指定模型及 `reasoning_effort`，并按字段合并项目、用户与临时覆盖。
- 新增 `resolve:agents` 批量解析 CLI；CLI 输出供 Codex 原生子代理工具使用的参数，不自行启动子代理。
- 旧 `agents` 字段不生效；运行时从当前工具能力校验显式模型与推理强度。
- 更新配置示例、JSON Schema 与本地结构校验。

## 1.4.0（2026-10-14）

- 精简普通任务流程，按宿主容量调度无冲突的就绪任务；移除插件默认并发上限。
- 统一委派上下文、任务状态和结果回传规范，改用字符软预算并保留必要契约。
- 新增日志摘要与检查证据 helper；调用方提供已完成日志和真实退出码，helper 不运行项目命令。
- 增加 Codex 技能引用/frontmatter 结构校验及辅助命令文档。

## 1.3.0（2026-10-13）

- 增加 Codex 原生批量操作规范，并接入主编排、调度、规划、执行、设计、定位和审查技能。
- 批量文件读取与补丁合并；文件及生成目录、锁文件等共享资源均纳入写入冲突判断。
- 按运行时名额分批派发独立代理，默认每批最多 3 个，完成后为已就绪任务补位。
- 独立命令一轮并行调用，逐项核对退出码、错误及运行会话；依赖命令按顺序执行。
- 支持 `implementation-only` 执行批次，由指定负责人统一验证；区分已实现、已验证和失败阻断状态。

## 1.2.0（2026-10-13）

- 纳入 `Mr-cjf/cohub` monorepo，项目内源码成为唯一维护来源。
- 添加仓库 marketplace、结构校验、MCP 测试和本地安装命令。
- Council 配置迁入 `~/.codex/oh-my-codex-cohub/`，兼容旧路径和 `COHUB_CONFIG`。
- 修复 MCP API Key 环境变量转发，统一版本号及仓库链接。
- 项目规范代理读取 `.rules/*.md`；说明技能不会自动注册固定模型的 Codex 子代理。

## 1.1.0（2026-08-04）

- 同步参考插件 1.12.x 特性：
  - ContextGuard 上下文卫士（`none` / `relevant` / `summary` 策略 + 「📋 任务上下文」注入，见 `skills/cohub/references/context-guard.md`）
  - 四阶段并行决策框架（信息收集/规则分析总是并行；执行按文件冲突并行或串行；验证并行）
  - 任务看板（Task Board）与最终对账、产出复用
  - co-oracle vs co-council 选择指南（可逆→oracle，不可逆→council）
  - 历史子代理模型建议：仅 orchestrator 用 Pro，其余用 Flash（旧 `agents` 配置不生效）
  - 配置外化与「AI 配置文案」说明
- 更新 co-orchestrator / co-oracle / co-council / co-fixer / co-planner 提示词

## 1.0.1（2026-08-01）

- co-rule-app 完全 Codex 化：只读取 `.codex/rules/*.md`，移除 `.opencode/rules/` 回退

## 1.0.0（2026-08-01）

- 首个 Codex 插件版 CoHub
- 12 个中文代理技能（co-orchestrator / co-oracle / co-librarian / co-explorer / co-designer / co-fixer / co-observer / co-council / co-rule-user / co-rule-project / co-rule-app / co-planner）
- 主编排技能 cohub：六步工作流 + 纯调度 Orchestrator 规则
- council_session / council_presets MCP 工具（零依赖 Node 实现）
- 配置示例与 JSON Schema
