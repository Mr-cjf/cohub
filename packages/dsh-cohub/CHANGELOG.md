# Changelog

本文件记录 dsh-cohub 的所有重要变更。格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.31.5] - 2027-01-02

### 修复

- **子代理长输出分片落盘 + 运行时收尾保留正文（从源头避免单次模型输出打满 `maxTokens`）。** `delegate`（单发）与 `delegate_batch` 的任务提示词末尾新增「固定交付文件与分段写入协议」段（`src/deliverable.ts` `buildDeliverableChunkProtocol`）：给出本次交付文件绝对路径与同目录分片命名 `<消毒 taskId>#<attempt>.part-01.md`、`-02.md`…；预计内容 >3000 字符时要求子代理不要一次性输出全文 / 不要一次 `write` 整篇，而是先列目录、分次写分片（每片 ≤2000 字符左右、每片一节），全部写完后最终回复只给 ≤10 行摘要 + 关键结论 + 交付文件路径。单发在 `promptText` 组装处注入（taskId = 控制表 id 或本次 `dispatchId`，attempt = 本次 `attemptNo`）；批量在 `buildPrompt` 闭包按调用点传入的 `{ taskId, attempt }` 延迟注入（`bgt-` taskId 在 `prepareTask` 后可得；strict 重写 attempt=2 用 `#2` 分片前缀）。
  - **分片协议纯函数**（`src/deliverable.ts`）：`deliverablePartFileName` / `deliverablePartPrefix`、`collectDeliverableParts(workspace, taskId, attempt) → { parts, text, exists, directory }`（只读同目录、匹配自有前缀 `part-<编号>.md` 的分片，编号必须为正整数、按数字升序拼接，分隔符 `DELIVERABLE_PART_SEPARATOR = "\n\n"`，逐片原样不裁剪；忽略其它 taskId / attempt / 非 .md / 非法编号；fail-soft 不抛错）。`writeDeliverable` 新增可选 `keepIfExists`（兜底出口用：已有交付文件不被裁剪后的 result/detail 覆盖；缺省行为仍为同路径补写覆盖）。
  - **运行时收尾**：`delegate.ts` 成功出口（4578 附近）与 `delegate_batch.ts` 单项成功出口（1324 附近）写交付文件前先收集分片——有分片时正文 = 分片拼接文本（不被 `rawText` 摘要覆盖），无分片才用 `rawText`，头部 `stopReason` / `truncated` 口径不变；max-tokens / 失败出口（`delegate.ts` 4772 附近、`delegate_batch.ts` 1440 附近）同样优先已有 partial 分片；后台/终态兜底出口（`delegate.ts` 5213 附近、`delegate_batch.ts` 2211 附近）分片优先 + `keepIfExists: true`。
  - **测试与文案**：新增 `test/chunked-deliverable.ts`（37 条断言：分片命名/排序/忽略无关/消毒/降级/同号去重/keepIfExists；单发与批量提示词注入；成功结算有分片 vs 无分片；max-tokens 与失败路径分片优先且既有截断行为保持；静态接线守卫）；同步 `test/delegate-handoff.ts`、`test/handoff-context-injection.ts` 中受提示词追加影响的逐字节断言；README「子代理交付文件」节与 `skills/`（explorer / fixer / planner / orchestrator / co-team-lead / co-team-member）补「长内容分片写」，README「测试」清单补 `test/chunked-deliverable.ts` 与 `test/max-tokens-recovery.ts` 两条命令；重跑 `bun run scripts/generate-skills.ts`（`src/skills.ts` 与 `src/client/role-catalog.data.js` 生成物一致、无漂移）。

## [0.31.4] - 2027-01-02

### 新增

- **主代理支持只读 `read` 读取交付文件。** 主代理（`co-orchestrator` 与团队预设的 lead 角色）此前被工具白名单裁掉全部文件工具，拿到子代理 `deliverable.path` 后只能再派 `co-explorer` 代读；现在文件系统侧**只放行只读 `read`**（读子代理交付文件 `<workspace>/.cohub/deliverables/*.md` 或任务书明确指定的文件），写 / 搜索 / 执行边界没有放宽。
  - **白名单**：`src/lead-tool-names.ts` 的 `LEAD_SCHEDULER_TOOL_ALLOW` 加入 `read`；`src/lead-guard.ts` 的 `LEAD_EXEC_TOOL_DENY` 去掉 `read`（`write` / `edit` / `apply_patch` / `read_image` / `glob` / `grep` / `bash` / `pwsh` / `terminal_*` 等仍在黑名单里，也不在白名单里）。
  - **只读 fs 行**：`src/team-presets.ts` 新增 `LEAD_READ_FS_LINE`（`id: tool-fs-read`、`name: @deepseek-ai/dsh-tool-fs`、`config: { read: true, readImage: false, write: false, edit: false }`，显式关掉宿主默认全开的 write / edit / readImage），并在 `leadOnly` 分支挂载（仍不挂 `tool-fs-search` / `tool-bash` / `tool-pwsh`；执行型队长走 `EXEC_TOOL_LINES` 不变）；`presets/co-orchestrator/agent.cordis.yml` 同步挂载只读 fs 行。
  - **提示词与文档同步**：`presets/co-orchestrator/agent.cordis.yml`、`presets/co-orchestrator/preset.yml`、`skills/orchestrator.md`、`skills/co-team-lead.md`、`scripts/generate-skills.ts`、`src/team-presets.ts` 的 persona 与 README 改为「只读 `read` 读交付文件；write / edit / grep / glob / bash / terminal 仍禁，搜索代码 / 读配置仍交 `co-explorer`」；`src/client/role-catalog.data.js` 同步角色描述。
  - **测试同步**：`test/lead-guard.ts`、`test/lead-tools.ts`、`test/team-presets.ts`、`test/preset-schema.ts`、`test/unit.ts`、`test/skills-background-guidance.ts` 断言白名单含 `read`、黑名单不含 `read`、只读 fs 行配置与挂载分支；版本号升至 0.31.4。

## [0.31.3] - 2027-01-02

### 新增

- **固定交付文件（`src/deliverable.ts`）。** 每个子代理任务结束时，**由运行时自动**把未裁剪的完整正文写到确定路径 `<workspace>/.cohub/deliverables/<taskId>#<attempt>.md`（不依赖提示词要求）：`taskId` 严格消毒防路径穿越、`attempt` 避免同任务重试互相覆盖，工作区不可用时降级到 `$DSH_HOME/cohub/deliverables/` 并标 `degraded:true`；文件头部是 HTML 注释块（`taskId` / `skill` / `attempt` / `stopReason` / `truncated` / `status` / `writtenAt` / `promptDigest`）。
  - **三通道结构化 `deliverable` 字段（`path` / `bytes` / `exists`）**：`delegate_batch` 回执、任务完成通知、`delegate_control` 的 `result` 返回都带该字段；字段来自任务记录、不参与文本预算裁剪，也不计入 `result` 的分页字节 / `nextOffset`。父代理按回执给出的 `path` 直接读交付文件，不必再「找文件」。
  - **预算裁剪文案改为「展示层裁剪（非模型截断）」并带交付文件路径 / 实际 `jobId`**：预算裁剪只发生在回传给父会话的展示文本，模型输出与交付文件始终是全文；非受管路径的省略标记写明交付文件路径（保留全文 locator 兜底），受管路径继续使用实际 `jobId` / `nextOffset` 读回文案。
  - **写失败不阻断**：交付文件写入失败时任务终态不变，返回 `exists:false` 并 `warn`（含 `degraded` / `error`）；原子写（mkdir -p → 临时文件 → rename）不留半写文件。
  - `.cohub/` 入 `.gitignore`（交付文件默认保留、不自动删除）；README 新增「子代理交付文件（.cohub/deliverables）」一节并同步目录结构与测试命令，`skills/*.md` 同步交付文件口径；新增 `test/deliverable.ts` 与 `test/helpers/deliverable.ts`；版本号升至 0.31.3。

## [0.31.2] - 2027-01-02

### 新增

- **中间文件自动清理（`fileRetention`）。** 新增 `src/spill-gc.ts`：宿主 `spillStore`（`@deepseek-ai/dsh-spill-local`）把子代理结果/后台任务全文 spill 到 `${os.tmpdir()}/dsh-spill-XXXXXX/session-<12hex>/<file>`，宿主自身的 `cleanupPeriodDays` 只在启动时扫一次，长期不重启会持续累积；本插件因此在挂载期间自带周期清理，**默认开启、无需配置**。
  - 配置 `Config.fileRetention`：默认 TTL **7 天**（`retentionDays: 7`）、总量上限 **512MB**（`maxTotalBytes: 536870912`）、**每 6 小时 + 启动时一次**（`intervalHours: 6`）、`enabled: true` 总开关；schema 为默认值唯一来源；非 volatile（改后重载 CoHub 插件行生效）。
  - 扫描范围：宿主 spill 根（`/tmp/dsh-spill-*/session-<12hex>/`）与宿主 `spillStore` 暴露的 `root`，只处理 `<root>/session-[0-9a-f]{12}/<直接子文件>`（深度 ≤ 2，不递归子目录）；删空的 session 目录与空 spill root 一并 `rmdir`。
  - 删除策略：只删 TTL 过期（`lastUsed = max(mtime, atime)` 早于 now − 7 天）或总量超限时按 mtime **最旧优先**淘汰的**普通文件**；容量淘汰有 **60 分钟新鲜度地板**（只淘汰超过 60 分钟没动过的文件），仍超限则保留并 warn，等下一轮到点再删；`retentionDays: 0` 只按总量淘汰，`maxTotalBytes: 0` 不设上限。
  - 无 `spillStore`（没有活跃 spill root）时**直接跳过并只 warn 一次，绝不退回去扫 `os.tmpdir()`**；**不碰工作区交付物**（`.plan-mode/`、任务产物、代码仓库等永不在扫描范围内）。
  - 安全边界：路径形状严格匹配（`dsh-spill-[A-Za-z0-9]{6}`、`session-[0-9a-f]{12}`）、根与 session 目录做信任位判定（当前用户所有且组/其他人不可写，Windows 放行）、拒绝符号链接 root、只用 `lstat` 判定**不跟随 symlink**；目录不存在 / 权限错误 / 并发删除全部吞掉并告警，不抛异常拖垮宿主。
  - 测试与文档同步：新增 `test/spill-gc.ts`（`node --no-warnings test/spill-gc.ts`）；README 新增「中间文件清理（fileRetention）」一节，并在测试命令与目录结构章节补 `src/spill-gc.ts` / `test/spill-gc.ts`；`cordis.patch.yml` 补 `fileRetention` 配置注释示例；版本号升至 0.31.2。

## [0.31.1] - 2027-01-01

### 变更

- **不再对 compaction 做任何设置：随包预设的 `compaction-basic` 删掉 `config`。** `presets/*/agent.cordis.yml`（7 个预设）的 `compaction-basic` 移除 `auto: true` / `thresholdRatio: 0.35`，保留 `compaction` 组、`command-compact`、`tool-result-pruner` 与 `isolate`；`src/team-presets.ts` 注入的 `compaction-basic` 同样不写 `config`（保留 `hostHasCompactionService` 门控）。自动压缩改为采用 DSH 系统默认：`dsh-compaction-basic` 默认 `auto: true`、`thresholdRatio: 0.9`、`headroomTokens: 32768`，触发阈值 `floor(min(W × 0.9, W − 32768))`。DSH Web 禁用宿主层 compaction 插件，因此 preset 需自带标准 `compaction` 组且不写 `config`（与 DSH 内置 5 个预设同形）。
- **移除自动压缩的迁移/改写逻辑。** `src/preset-install.ts` 删除 `enableAutoCompactionInText` / `disableAutoCompactionInText` / `migrateInstalledPresetAutoCompaction` / `migrateProfilePatchAutoCompaction`，并移除 `autoEnabled` / `autoDisabled` 字段；`src/index.ts` 删除启动时迁移块。升级不再扫描或改写已安装 preset 与 profile `cordis.patch.yml` 中的 `auto`，本地已有的 `auto` / `thresholdRatio` 保持原样。**破坏性变更**：主入口不再公开导出 `enableAutoCompactionInText` / `disableAutoCompactionInText` / `migrateProfilePatchAutoCompaction`，引用这些导出的外部脚本需注意。
- 测试与文档同步：测试断言改为 `compaction-basic` 不写配置、不再迁移或改写 `auto`；README「自动压缩与上下文整理」、`docs/dsh-home-setup.md`（含附录 A 自检脚本改为检查 `compaction-basic` 无 `config`）、`docs/minimal-mode-analysis.md`、`editing-cordis-compositions` 技能与 `cordis.patch.yml` 注释同步更新。

## [0.31.0] - 2027-01-01

### 不兼容变更

- **子代理写权限开放。** 除编排主代理 `co-orchestrator` 外，所有子代理的 `write` / `edit` 由禁用改为允许：`presets/cohub-subagent-readonly*` 的 `write` / `edit` 改为 `true`，`src/roles.ts` 的 `READ_ONLY_DENY` 去掉 `write` / `edit`。研究/审查类角色（explorer / oracle / librarian / observer / editor / rule-* 等）可写，但按提示词约定不改项目文件；`co-orchestrator` 仍不可写。依赖旧「子代理一律只读」约束的调用方需注意此行为变化。

### 新增

- **max-tokens 截断恢复。** 新增 `src/stop-reason.ts`；`delegate_batch` 识别 `stopReason=max-tokens`，partial 经 `budgetSubagentResult` 落盘（超长 spill 成受管 result，凭 jobId 可读），回执带 `truncated:true` + `stopReason` + 中文提示；`delegate` 失败出口保留 partial 并允许 1 次 max-tokens 重试；`retryableReasons` 默认包含 `max-tokens`。新增 `test/max-tokens-recovery.ts` 回归测试。

### 变更

- **提示词：长计划先落盘。** `skills/planner.md` 改为长计划先写入文件（默认 `.plan-mode/plan.md`）再回 ≤8 行摘要 + 锚点；`skills/orchestrator.md` 口径统一（子代理可写、落盘为默认推荐）；其余 `skills/*.md` 同步「子代理可写 / 落盘」口径。
- **输出上限：移除 co-planner 的 maxTokens 4096 硬编码。** `src/delegate.ts` 不再对 `co-planner` 强制 4096，改为继承 provider 默认；`docs/model-config.md` 与 `src/dsh-go-model-config.ts` 文案改为「留空继承 provider 默认」。

## [0.30.7] - 2027-01-01

### 修复

- **恢复七个随包预设的自动压缩。** `presets/*/agent.cordis.yml` 的 `compaction-basic` 改为开启自动压缩（`auto: true` / `thresholdRatio: 0.35`，原为关闭 + 阈值 0.5）：会话达到阈值时由 DSH 自动压缩，不再只依赖手动 `/compact`。
- **团队预设注入 `compaction` 组（含门控）。** `src/team-presets.ts` 为生成的团队预设加入 `compaction` 组——`compaction-basic`（`auto: true`、`thresholdRatio: 0.35`、`retainTokens: 20000`）+ `command-compact` + `tool-result-pruner`（`thresholdChars: 8192` / `headChars: 4096` / `tailChars: 1024`），`isolate` 含 `compaction: true` 与 `toolResultPruner: true`；宿主已有 compaction 服务时由 `hostHasCompactionService` 门控省略整组，避免与宿主实例重名。

### 变更

- **迁移/安装逻辑反转：改为开启自动压缩。** `enableAutoCompactionInText` 负责把 `compaction-basic` 的 `auto` 打开；`disableAutoCompactionInText` 保留导出但安装流程不再调用；`migrateInstalledPresetAutoCompaction` 迁移旧 preset 时开启 `auto`（结果字段 `autoEnabled`，`autoDisabled` 保留为兼容别名）；`migrateProfilePatchAutoCompaction` 改用 `setAutoCompaction` 开启；`adoptExistingPreset` 改用 `sameContent` 判断内容是否一致。
- **安装短路改为按内容比较。** `version-equal` 由「台账版本等于包版本即跳过」改为 `known.version === version && sameTree(src, dst, known)`：同版本但目录内容不一致时不再跳过。
- 测试与文档同步：README、`editing-cordis-compositions` 技能、`docs/minimal-mode-analysis.md`、`docs/dsh-home-setup.md`（含附录 A 自检脚本）改为「自动压缩已启用（`auto: true` / `thresholdRatio: 0.35`）」口径；测试断言同步为 `auto: true` 及对应的迁移/安装/团队预设回归。

## [0.30.6] - 2027-01-01

### 变更

- **DSH 0.4.1-alpha.1 真实 SDK 门禁实跑通过（与 `dsh-cohub-office@0.4.2` 配套发布）。** 在隔离目录安装 `@deepseek-ai/dsh@0.4.1-alpha.1` 后运行 `npm run test:dsh-compat -- --sdk <隔离目录>/node_modules --version 0.4.1-alpha.1` 为 **88 通过 / 0 失败（PASS）**；该 SDK 随带 `cordis@4.3.1-alpha.2`、`schemastery@3.21.1-alpha.2`，均满足两包声明的 peer 范围。DSH `0.4.0-rc.2` 基线门禁同样 88 通过 / 0 失败。此前 `0.4.1-alpha.1` 仅停留在 semver 声明层接受、未在宿主实装验证，本轮已在真实 SDK 上完成验证。
- README 同步更新验证矩阵（`0.4.0-rc.2` 与 `0.4.1-alpha.1` 均标为已通过真实 SDK 门禁）、真实 SDK 校验段（补充 `0.4.1-alpha.1` 的验证命令与实测结果）、`0.4.1-alpha.1` 随附依赖版本说明，以及配套版本与安装示例（`dsh-cohub-office@0.4.2`）。

## [0.30.5] - 2027-01-01

### 变更

- **文档与版本同步（与 `dsh-cohub-office@0.4.1` 配套发布）。** README 兼容段与 peer 范围更新至与 `package.json` 一致：`engines.dsh` 与 `@deepseek-ai/dsh-*` 含 `^0.4.1-alpha.1`，`@deepseek-ai/cordis` 含 `^4.3.1-alpha.1`，`@deepseek-ai/schemastery` 含 `^3.21.1-alpha.1`；配套 `dsh-cohub-office` 版本更新为 `0.4.1`，安装示例同步。明确验证矩阵：DSH `0.4.0-rc.2` 已通过真实 SDK 门禁（`test:dsh-compat` PASS）；`0.4.1-alpha.1` 仅 semver 声明层接受、未在 `0.4.1-alpha.1` 宿主上实装验证。
- **澄清**：`0.30.4` 仅发布 `dsh-cohub` 本包；`dsh-cohub-office` 配套版本 `0.4.1` 随 `0.30.5` 同步发布。

## [0.30.4] - 2027-01-01

### 变更

- **声明支持 DSH 0.4.1-alpha.1（`dsh-cohub` 与 `dsh-cohub-office` 两包同步）。** `engines.dsh` 与 `@deepseek-ai/dsh-*` 的 peer 范围追加 `^0.4.1-alpha.1`，`@deepseek-ai/cordis` 追加 `^4.3.1-alpha.1`、`@deepseek-ai/schemastery` 追加 `^3.21.1-alpha.1`：`^0.4.1-alpha.1` 与 `0.4.1` 同 tuple，接受 `0.4.1-alpha.1` 及之后的 0.4.x（含 0.4.1 的预发布与正式版）；`0.4.0-alpha.2` 等其他 0.4 预发布与 `0.5.0` 起仍被拒绝。两包的 `package.json` 与 `package-lock.json`（根 `engines` / `peerDependencies` 同步）一并更新，测试兼容矩阵同步：`test/host-integration.ts` 的 accepted 加入 `0.4.1-alpha.1`，`test/client-runtime-0.2.ts` 的 cordis / schemastery peer 期望加入新范围。**验证范围**：本次只在 semver 判定层面确认 `0.4.1-alpha.1` 可接受，真实 SDK 门禁仍只在 `0.4.0-rc.2` 上运行，未在 `0.4.1-alpha.1` 宿主上实装验证。

## [0.30.3] - 2027-01-01

### 新增

- **宿主 `dsh-compaction-basic` 版本探测（新文件 `src/host-compaction-version.ts`）。** 用于区分新旧阈值兜底公式：四条路径按可信度递减尽力探测宿主压缩包版本（① 直接 require 包清单；② 解析入口文件后逐级向上找宿主包清单；③ 按 `require.resolve.paths` 扫各层 `node_modules`；④ 从宿主主程序入口 `process.argv` 逐级向上找——插件与宿主不在同一棵树时只有这条能命中）。只读包清单的 `name` / `version`，全程不抛错、不写死版本号；包名不匹配的同名清单不采信，`-` 开头的 node 选项跳过。读不到版本时按 0.4 新公式兜底，旧宿主（`0.2.2-rc.1` / `0.3.0-rc.2` 等）继续走 legacy 分支，保持向后兼容。`test/compact-confirmation-server.ts` 新增公式分支与探测断言。

### 变更

- **客户端服务键保留点号写法，未改动。** `src/client/index.js` 的 `inject` 声明与 `ctx.get` 调用继续使用 `remote.session` / `remote.agentPresets` / `remote.models`：Cordis 4.3.0 会把点号写法归一化为冒号服务键，而 `engines` 仍声明支持的 4.1.0 旧宿主不归一化——改成冒号反而会让客户端插件 `inject` 永不满足、`apply` 不执行，故保留点号写法以兼容旧宿主。

### 修复

- **压缩阈值回退公式按宿主版本分支，默认常量对齐 DSH 0.4。** 宿主 0.4.0 起 `dsh-compaction-basic` 的默认阈值比例由 0.8 改为 0.9、默认 headroom 由 65536 改为 32768，且压力预算 `thresholdTokens = floor(min(W * thresholdRatio, W - headroomTokens))` **不再**扣 completion reservation（`reservedCompletionTokens` 只影响 retainTail）。`src/compact-confirmation.ts` 的兜底公式按宿主版本分支：0.4.0+ 用 0.9 / 32768 / `W - headroom`（不依赖 reservation，未知也能给出阈值），<0.4.0 旧宿主仍用 0.8 / 65536 / `W - reserved - headroom`（reservation 未知则返回 null，不给「精确」阈值）；已解析 `spec.thresholdTokens` 仍最优先、不再重算。对使用者的影响：0.4 宿主上压缩确认弹窗展示的预期阈值不再偏低。

## [0.30.2] - 2027-01-01

### 修复

- **DSH Go 模型配置面板「这部分无法显示」的根因修复：动态子树内的 options 绑定不解析。** 视图的动态 `children`（`stack.children` / `data.editControls` 等）不会被 App 二次解析 `$` 绑定，其中 `select` 的 `options: { $: "data.xxxOptions" }` 始终拿不到选项，控件构建失败后整块降级为「这部分无法显示」。`src/dsh-go-model-config.ts` 改为在生成控件时就携带已解析的具体 `options` 数组：路由编辑的 Provider / Model / 推理强度三个下拉、新增路由的同名三个下拉；`newRouteControls` 改为接收预解析的选项集合，`routeControls` 新增 `efforts` 入参，`panelData` 与切换路由的 patch 分支同步预解析。`test/dsh-go-model-config.mjs` 同步断言下拉 `options` 为具体数组、面板数据与切换路由后的控件都不再带 `$` 绑定，`checkView` broken 6 → 0。
- **「不新增角色路由」下拉选项改用哨兵值。** 空字符串选项会被 App 跳过，`roleOptions` 首项与 `selectedRole` 改用 `none` 哨兵承载，`addRoleRoute` 保存前映射回空串（选择「不新增角色路由」时按无路由处理，不落配置）。

## [0.30.1] - 2027-01-01

### 修复

- **DSH Go 模型配置页三处「这部分无法显示」恢复显示。** App 对同时写 `bind` 与 `value` 的 `select` 视图构建失败，整块降级为「这部分无法显示」。`src/dsh-go-model-config.ts` 的 6 个下拉（路由编辑的 Provider / Model / 推理强度，新增路由的 Provider / Model / 推理强度）改为只写 `bind`，选中值由绑定的数据字段提供；`test/dsh-go-model-config.mjs` 补齐 select 不带 `value` 与表单草稿往返的断言。
- **推理强度「默认（不指定）」选项改用 `default` 哨兵值。** 空字符串选项会被 App 跳过，路由编辑与新增路由的推理强度下拉改用哨兵值承载「不指定档位」，表单草稿读取与保存时映射回空串（`reasoningEffort` 判断非空后才落配置，字段形状不变）。

## [0.30.0] - 2027-01-01

### 变更

- **DSH 0.4.0-rc.2 兼容范围放宽到整条 0.4.x 线。** `engines.dsh` 与 `@deepseek-ai/dsh-*` 的 peer 范围由 `^0.2.2-rc.1 || ^0.3.0-rc.2 || 0.4.0-alpha.1 || 0.4.0-rc.1 || 0.4.0-rc.2` 改为 `^0.2.2-rc.1 || ^0.3.0-rc.2 || 0.4.0-alpha.1 || 0.4.0-rc.1 || ^0.4.0-rc.2`：`0.4.0-alpha.1` 与 `0.4.0-rc.1` 仍显式保留，`^0.4.0-rc.2` 与 `0.4.0` 同 tuple，接受 `0.4.0-rc.2`、`0.4.0-rc.3`、正式版 `0.4.0` 与后续 `0.4.x`；`0.4.0-alpha.2` 等其他 0.4 预发布版与 `0.5.0` 起仍被拒绝。`@deepseek-ai/cordis` 的 peer 范围扩展为 `^4.1.0 || 4.2.2-alpha.3 || ^4.3.0`，`@deepseek-ai/schemastery` 扩展为 `^3.19.0 || 3.20.2-alpha.3 || ^3.21.0`（对应 DSH 0.4.0-rc.2 随附的 `cordis@4.3.0` / `schemastery@3.21.0`）；本地 dev 依赖仍锁 `0.2.2-rc.1`。`package-lock.json` 根 `engines` / `peerDependencies` 同步更新。
- **主代理工具面新增定时任务（按宿主能力门控）。** 运行时探测到宿主提供 `schedule` 服务时，团队预设挂上 `@deepseek-ai/dsh-tool-schedule` 行（紧跟 `tool-jobs`，与官方 `standard` 预设同位置），主代理工具白名单加入 `schedule_create` / `schedule_edit` / `schedule_list` / `schedule_view`。这四个工具由宿主 `schedule` 服务（`@deepseek-ai/dsh-schedule`）驱动：`@deepseek-ai/dsh-tool-schedule` 自 `0.3.0-rc.2` 起随宿主发布，`0.2.2-rc.1` 宿主不随带该包，而缺包会让宿主 `mountPreset` 直接 throw、整份 preset 变成 broken（不是少 4 个工具）——因此 `src/team-presets.ts` 用 `hostHasScheduleService`（`reflect.get('schedule', false)`，与 `agentPresets` 同一非强校验通道）门控该行，静态 `presets/co-orchestrator/agent.cordis.yml` 同步移除该行。设置页角色工具勾选里不再提供 `tool-schedule`：官方工具拒绝被委派的子代理（`delegationDepth > 0` → `subagent_session`），而该勾选写的是子代理角色的 `tools`。
- `src/todo-nudge.ts` 的类型增广目标由 `@deepseek-ai/dsh-llm` 改为子路径 `@deepseek-ai/dsh-llm/types`（该子路径在 `0.2.2-rc.1` / `0.3.x` / `0.4.0-rc.2` 的 `package.json` exports 中均存在，与 0.4 的类型入口一致）。
- 测试与文档同步：`test/host-integration.ts` 的兼容矩阵按新语义调整（`0.4.0-rc.3`、`0.4.0`、`0.4.1` 归入 accepted，`0.4.0-alpha.2` 与 `0.5.0` 归入 rejected），`test/client-runtime-0.2.ts` 的 `cordis` / `schemastery` peer 期望同步，`test/team-presets.ts` 与 `test/lead-guard.ts` 补充 `tool-schedule` 与 `schedule_*` 断言；README 同步补充新宿主范围、cordis / schemastery 范围与定时任务工具面。

## [0.29.0] - 2026-12-30

### 新增

- CoHub 纯调度主代理自动接入 DSH Agent Teams：`co-orchestrator` 与团队预设的纯调度队长在根会话创建、切回该预设、插件加载扫描存量会话或 Agent Teams 服务就绪补扫时自动开启 Team 模式（仅当宿主提供 `agentTeams` 服务；用户手动关闭后不因模式变化重开）。
- `delegate_batch` 每个成功进入后台的任务自动创建一条 DSH 共享任务：标题 `[CoHub] <角色名> · <taskId>`，描述包含角色、任务 id、批次 id 与任务书；子代理绑定后改派为负责人并转为 `in_progress`，提示词末尾附共享任务协作与汇报指引；任务成功结算时自动 `completed`，失败、取消或超时释放回 `pending` 并追加原因，存在未完成依赖时保持 `pending` 并注明；后台任务提交失败时删除刚创建的草稿任务。
- 共享任务桥接为可选能力：通过服务探测接入，不新增 peer 依赖；宿主缺少 Agent Teams、Team 未开启、创建失败或版本冲突时静默降级，不阻塞 CoHub 原有派发与结算。新增 `test/team-tasks.ts` 覆盖任务文案、创建降级、绑定改派、完成/失败/取消/超时、CAS 与持久化未确认重试、调用方跨轮存活解析、依赖阻塞与 `delegate_batch` 接线。

### 变更

- README 增加「DSH 共享任务（Agent Teams）」说明，区分宿主共享任务板与 CoHub 原有的 Timeline / Todo 任务面板。

## [0.28.0] - 2026-12-30

### 新增

- 多模型共识 councillors 支持可选 `reasoningEffort`（推理强度）：设置页 councillor 行新增分段控件（默认 + 模型目录可用档位，如 low/medium/high），档位来自所选 provider+model 的模型目录；留空表示不覆盖、使用模型默认。切换供应商会同时清空模型与推理强度，切换模型时按目录校正强度；模型不支持强度时禁用档位并提示，目录加载失败时降级为默认/低/中/高字面档位；只读与 revision 冲突保护沿用既有保存路径。
- `councillors` 配置新增可选 `reasoningEffort` 字段，运行时按次读取快照并 trim 后仅在非空时透传到 councillor 子代理的 `AgentOptions.reasoningEffort`；留空省略该键。`cordis.patch.yml` 与 README 补充该字段及示例。

## [0.27.0] - 2026-12-30

### 新增

- 设置页「设置 → CoHub 代理」新增「多模型共识」tab：可视化添加、修改或移除 `councillors`（名称、供应商、模型、可选提示词）。支持必填与重名校验、切换供应商时清空模型选择、模型目录缺失时回显已保存值、只读连接与 revision 冲突保护；保存写入 volatile 的 `Config.councillors` 并热生效，无需重启。`co-council` 角色卡详情提供跳转到该 tab 的入口。

### 变更

- `councillors` 改为 volatile 配置字段，`council_session` 工具始终注册，每次调用读取最新草稿快照。未配置 councillor 时调用报错并指引到设置页；仅配置 1 个时调用该模型并在页面警告，不构成多模型共识；至少 2 个时并行调用多个 councillor，由 `co-council` 综合响应并评级。`cordis.patch.yml` 中的 `councillors` 仍是组合层初始值。
- `co-council` 技能与 README 同步：`council_session` 只传 `prompt`（移除未实现的 preset 参数说明），councillor 成功响应少于 2 个时声明样本不足且不评级；未配置时指引用户到设置页，不自行修改 profile 或 YAML。

## [0.26.1] - 2026-12-30

### 修复

- 移除 `cohub-cordis` 与 `co-orchestrator` 预设中对 DSH `0.3.0-rc.3` 起已移除的 `@deepseek-ai/dsh-workflow-ptc` / `@deepseek-ai/dsh-tool-workflow` / `@deepseek-ai/dsh-tool-ralph` 插件及 `workflowEngine` 隔离的引用，修复在 DSH 0.4.0-rc.2 下预设卡片显示「加载失败」且上述插件为 `never started` 的问题；团队预设生成逻辑同步不再输出 `workflowEngine` 隔离。
- 升级已安装的 preset 时就地清理本地组合中残留的退役插件行、仅含退役插件的空 `cordis:group` 与 `workflowEngine` 隔离，保留其它本地自定义内容；未纳入安装台账的目录不改动。
- 主代理调度白名单、`orchestrator` 技能与角色档位的工具裁剪表移除已退役的 `workflow` / `ralph` 工具说明或残留项，避免对未知工具名告警或误引用。
- 兼容门禁 `test:dsh-compat` 新增检查：预设 YAML 的 `name:` 声明与团队预设生成的 `@deepseek-ai/dsh-*` 插件必须在目标 SDK 中显式存在（SKILL.md 等文档示例不计入）；预设、白名单、团队预设、迁移测试补充对应回归断言。宿主兼容范围不变。

## [0.26.0] - 2026-12-30

### 变更

- **DSH 0.4.0-rc.2 兼容适配。** `engines.dsh` 与 `@deepseek-ai/dsh-*` 的 peer 范围在原有 `^0.2.2-rc.1 || ^0.3.0-rc.2 || 0.4.0-alpha.1 || 0.4.0-rc.1` 基础上额外仅接受精确版本 `0.4.0-rc.2`（`0.4.0-rc.3`、`0.4.0` 等仍在范围之外）；`@deepseek-ai/cordis` / `@deepseek-ai/schemastery` 范围不变；本地 dev 依赖仍为 `0.2.2-rc.1`。`package-lock.json` 根 `engines` / `peerDependencies` / `devDependencies` 同步更新。此前已发布的 `0.25.0` 不包含这些改动。
- 兼容矩阵测试在 `accepted` 中加入 `0.4.0-rc.2`、在 `rejected` 中将 `0.4.0-rc.2` 替换为 `0.4.0-rc.3`；README 同步补充 `0.4.0-rc.2` 兼容范围与配套的 `dsh-cohub-office@0.3.0`。

## [0.25.0] - 2026-12-28

### 新增

- 超时交接裁决 `stop` 后保留原子代理会话复用窗口，默认 10 分钟且可配置；仅限同进程内有界保留，不跨重启恢复。
- `resume` 支持携带消息继续原会话，续接生成独立的 continuation 结果，不覆盖原任务结果；保留原有 `pause` / `resume` 兼容行为。
- `status` 提供可读现场摘要，接手时自动注入相关上下文，减少重复交接。

### 变更

- 细化小任务拆分与分段整合约定，按可独立验收的最小单元执行并汇总。

## [0.24.3] - 2026-12-28

### 变更

- dsh-go 模型配置面板的 Provider / Model 改为下拉联动：从宿主模型目录（`ctx.llm.listProviders` / `listModels`，其次 `modelController.catalog()`）生成选项，切换 Provider 自动匹配该 Provider 可用模型并刷新 Model 与推理强度选项；目录缺失或读取失败时回退手动输入，不在目录中的已配置值仍保留在下拉中。
- 推理强度改为下拉选择，首项为「默认（不指定）」（写回空值，不写入 `reasoningEffort`），其余档位来自模型目录或 `resolveModelInfo` 的 `reasoning.efforts`；最大输出显示「留空使用默认」占位、默认值提示与用途说明（单次回复最多生成的 token 数，留空用角色默认，例如 `co-planner` 为 4096）。
- 新增角色路由表单同样支持 Provider / Model 下拉联动与推理强度选择。

## [0.24.2] - 2026-12-27

### 修复

- dsh-go 新增插件专属 `settings.items` 入口「CoHub 模型配置」，指向 `model-config` 并增加 `plugin` placement；不接管泛用「CoHub 代理」页。
- 面板改为选择单条路由编辑，新增角色使用独立表单；空 `skills` 也可选择内置角色并填写 Provider / Model 新增路由；拒绝重复角色、无效角色与缺少模型信息的提交。编辑和追加均保留其它路由及 `outputContract`，继续使用 SettingsForms revision/CAS 防并发覆盖。
- 保留 0.24.0 的 DSH 0.4 兼容声明；没有修改 preset、权限档位或模型默认值。

## [0.24.1] - 2026-12-27

### 变更

- 优化子代理任务书上下文、交付物、来源、边界与必要核验约束；兼容 Explorer 结构化回执。

## [0.24.0] - 2026-12-27

### 变更

- **DSH 0.4.0-rc.1 兼容适配。** `engines.dsh` 与 `@deepseek-ai/dsh-*` 的 peer 范围在原有 `^0.2.2-rc.1 || ^0.3.0-rc.2 || 0.4.0-alpha.1` 基础上额外仅接受精确版本 `0.4.0-rc.1`（`0.4.0-rc.2`、`0.4.0` 等仍在范围之外）；`@deepseek-ai/cordis` / `@deepseek-ai/schemastery` 范围不变；本地 dev 依赖仍为 `0.2.2-rc.1`。`package-lock.json` 根 `engines` / `peerDependencies` / `devDependencies` 同步更新。此前已发布的 `0.23.0` 不包含这些改动。
- 兼容矩阵测试在 `accepted` 中加入 `0.4.0-rc.1`、在 `rejected` 中加入 `0.4.0-rc.2`；README 同步补充 `0.4.0-rc.1` 兼容范围与配套的 `dsh-cohub-office@0.2.0`。

## [0.23.0] - 2026-12-27

### 移除

- **破坏性变更**。移除 250K 上下文容量门控与超限后的派发拦截：删除 `delegationContextBudget` 配置（`enabled` / `capTokens` 不再生效，旧键可删除且不阻止加载）。`delegate` / `delegate_batch` 不再因会话输入规模拒绝派发，也不再提示执行 `/compact`；超过 250K tokens 仍可单发与批量派发。手动 `/compact`、上下文整理确认与压力测量、后台任务步骤暂停、子代理结果预算等其他限制保持不变。

## [0.22.0] - 2026-12-27

### 新增

- 新增 dsh-go 原生「模型配置」面板（`model-config`，位于「全部功能」与会话详情页插件标签）。面板读取 Host `SettingsForms.describe()` 中 `ns: "cohub"` 的生效 `value.skills` 与 `revision`，编辑每条技能路由的 `provider`、`model`、`maxTokens` 和 `reasoningEffort`；保存时以 `settings.mutate("cohub", [{ op: "set", path: ["skills"], value: newSkills }], revision)` 提交完整路由数组，其它字段（包括 `outputContract`）按原路由保留。
- 面板提交的是用户读取表单时的 `revision`，并发更新在本地比较或服务端 CAS 校验时拒绝并提示「未保存」，点击「重新读取」后再编辑。面板以 Settings 服务的 `writable` 判断只读，Settings 服务、cohub 描述、版本或 `mutate` 能力缺失时显示 unsupported；不把 storage 草稿当作生效配置，也不修改 agent preset 或挂载 `tool-cordis`。说明见 [docs/model-config.md](./docs/model-config.md)。

## [0.21.1] - 2026-12-27

### 修复

- 修复 `co-fixer` 的 `roleOverrides.tools` / `customRoles.tools` 仅配置插件 ID（如 `tool-fs`、`tool-bash`、`tool-pwsh`）时被误判为只读的问题；保留原始 ID，并按已知插件能力推导 `rw` / `rw-shell`。
- 修复上述插件 ID 场景下工具过滤器错误拒绝 `bash`、`edit`、`write` 的回归；未知插件 ID 仍按只读处理，不因猜测而扩权。
- Cordis 执行型子代理使用独立的 `cohub-cordis-executor` preset，避免继承纯调度预设。

## [0.21.0] - 2026-12-27

### 移除

- **破坏性变更**。移除 CoHub 在 `agent/pre-step` 的自动预算压缩及外部 provider 压缩提示词的自动注入。旧 `delegationContextBudget.autoCompact` 和 `delegationContextBudget.maxModelRequests` 配置已失效。

### 变更

- 六个随包预设均将 `compaction-basic` 的 `auto` 设为 `false`。CoHub 加载时迁移当前 profile 中的旧 CoHub 预设声明，有改动时仅修改对应的 `auto` 字段并备份原 `cordis.patch.yml`。写盘迁移后需重新加载 profile，再新建会话使用更新后的预设。开启 `installPresets` 时也会更新由 CoHub 管理的预设目录副本。
- `delegationContextBudget.enabled` 和 `capTokens` 继续控制委派准入，后台任务的步骤边界暂停与恢复仍可用。需要整理长会话时，手动运行宿主的 `/compact`，或交接到新会话后继续工作。

## [0.20.1] - 2026-12-25

本版修复主动取消直接强停与取消结算误判问题：主动取消同样先交接再停，owner 释放保持立即停。

### 修复

- **主动取消（`job_kill` / `delegate_control cancel`）不再直接强停，先交接再停。** 运行时先要求子代理交代现场，交接窗口到期或子代理无响应后收口关闭交接并推送现场摘要；任务终态仍为 `cancelled`，**不挂起待裁决**。
- **teardown / owner 释放保持立即停。** 系统 teardown reason 与父轮 abort 等 owner 释放场景不进入交接窗口，保持立即停。
- **修正取消判定与单发预算落盘挂起。** 不再把「取消后宽限期内才完成」误判为已完成（`completed`）；修复单发预算落盘挂起拖住取消结算的问题。

## [0.20.0] - 2026-12-25

本版完全取消并发上限，新增七条并行委派条款，并统一旧串行口径。

### 新增

- **七条并行委派条款。** 编排代理与方案代理的提示词新增七条：①并行可行性前置评估（四项：写入边界、拆分可行性、拆分代价、并行度 N→M 与净省时）②任务书写「目的 + 已知可行手段」而非写死单一手段 ③同文件多写先视为冲突，决定串行前先查能否按职责分文件 ④识别瓶颈先反推能否消除 ⑤不得凭想象成本否决方案，代价必须量化 ⑥任务粒度以可独立验收、失败可独立返工的最小单元为默认 ⑦单个任务预估耗时不得超过 15 分钟，同一文件多处改动超时则拆成多个串行波次。

### 变更

- **并发上限完全取消。** `delegate_batch` 不再按任务数量拒绝（删除 `MAX_BATCH_SIZE = 20` 与运行时拒绝点），`schedule.maxParallelBatch` 缺省改为不限制；提示词、preset、README 与 docs 口径统一为「单批并行数量不设上限，每批规模由依赖拓扑与写冲突决定」。
- **旧串行口径统一。** 三份 DSH 提示词里「同文件写冲突直接串行」的旧句统一改为「同文件多写先视为冲突，先查能否按职责分文件或调整写入归属并量化，确需串行才串行」；数据依赖仍直接串行。
- **planner 子任务清单条数不设固定上限。** 原「≤6 条」的限制取消。
- **契约测试同步。** `test/skills-contract.ts` 补七条条款的锚串与负向守卫，`test/unit.ts`、`test/schedule-p3.ts`、`test/runtime-0.2.ts`、`test/batch-events.ts` 断言改新口径。

### 修复

- **根 `AGENTS.md` 补上 Codex 包。** 原只列 DSH 与 OC 两个包，「两个 AI 编程平台」与「两个包」改为三个。

## [0.19.1] - 2026-12-25

本版修复裁决接手重派后关闭通知的文案矛盾。冻结契约保持不变：未新增 action / state / 终态 / 拒绝码。

### 修复

- **主代理裁决 `continue` / `redirect` / `guide` 并接手重派后，旧交接的关闭通知不再误报「已最终停止」。** 此前主代理裁决 `continue` / `redirect` / `guide` 并经 `fromHandoffId` 接手重派后，旧交接的关闭通知仍误写为「已最终停止」/「主代理明确裁决最终停止（force）」，与实际裁决矛盾。现在标题与摘要终态标签改为「已交接给新任务（旧轮收口）」，证据行与尾注写明裁决类型（主代理裁决 `<verdict>` 并已接手重派，新任务 id 可见）；`stage` 仍为 `closed`、`closedBy` 枚举不变。裁决 `stop`、无响应强停、子代理自己交代完整三种收口的文案不变。仅展示层新增 `handedOff` 标记，未新增 action / state / 终态 / 拒绝码。

## [0.19.0] - 2026-12-25

本版把超时从「直接终止」改为「先交接现场、再挂起等主代理裁决」，并新增自动现场摘要与裁决通道。冻结契约保持不变：未新增 action / state / 终态 / 拒绝码。

### 新增

- **超时不再直接终止，统一先要求交接五项。** 墙钟到期、主动取消、可控失败、停滞看门狗致命档不再直接杀掉子代理：运行时先向子代理发出交接请求，要求按五项交代现场（已完成工作、当前步骤、剩余事项、文件与命令现场、后续建议）；确认子代理持续无响应才强停，不再丢失现场。
- **超时后挂起待主代理裁决。** 交接完成（或确认持续无响应）后任务挂起，保留子代理会话与现场，任务表登记等待状态；包内阶段按 `active → reporting → suspended → resuming → closing → closed` 推进。阶段只在包内台账，未新增 action / state / 终态 / 拒绝码，冻结契约不变。
- **自动现场摘要。** 超时、挂起、停止时自动向主代理推送脱敏摘要：最后业务阶段、最近工具名与安全结果摘录、交接五项、partial 片段、是否可续接、裁决截止时间与可用动作。投递失败按指数退避重试（最多 5 次、自首次失败起不超过 15 分钟），超限后进入有界滞留区仍可读，不会静默丢弃。
- **裁决通道。** `delegate_control` 的 `steer` 新增三个可选参数 `handoffId` / `verdict` / `verdictText`，支持四种裁决 `continue` / `redirect` / `guide` / `stop`；`delegate_batch` 新增可选参数 `fromHandoffId`，用于裁决后由主代理接手重派。

### 变更

- **超时终态一致性。** 单发 `delegate` 后台超时统一记为 `timeout`（原先记为 `failed`）；超时 `detail` 带上最后阶段与最后工具结果摘要，并明示「部分产出，非最终结论」。
- **二次上限。** 挂起后再等一个原墙钟预算（默认 600000ms）作为裁决截止时间；到期仍未裁决即按原 `timeout` 收口，并保留有界现场。
- **主代理提示词与文档同步。** `skills/orchestrator.md` 新增「超时交接与裁决通道」一节并同步旧超时口径；README 同步。

### 安全

- **现场摘要全程脱敏。** 文件只保留相对路径与状态，命令只保留名称 / 进度 / 退出状态，排除完整参数、文件内容、凭据与内部推理；`result` 仍仅 `completed` 可读，超时 / 失败不留可读原文引用。

## [0.18.1] - 2026-12-24

### 变更

- **DSH 0.4.0-alpha.1 兼容适配。** `engines.dsh` 与 `@deepseek-ai/dsh-*` 的 peer 范围在原有 `^0.2.2-rc.1 || ^0.3.0-rc.2` 基础上额外仅接受精确版本 `0.4.0-alpha.1`；`@deepseek-ai/cordis` 额外接受 `4.2.2-alpha.3`，`@deepseek-ai/schemastery` 额外接受 `3.20.2-alpha.3`。本地 dev 依赖仍为 `0.2.2-rc.1`。此前已发布的 `0.18.0` 不包含这些改动。
- **新增 `npm run test:dsh-compat` 真实 SDK 兼容门禁。** 通过 `--sdk` 传入独立安装的 `@deepseek-ai/dsh` 的 `node_modules` 绝对路径、通过 `--version` 传入精确版本，校验 CLI 及 CoHub 依赖的 `@deepseek-ai/dsh-*` 包显式存在、版本一致、模块解析不回退到祖先 `node_modules` 且运行时导出完整；同时校验 `dsh-cohub` 与 `dsh-cohub-office` 的 `engines.dsh` 及全部直接 peer 依赖。缺包、版本错误、不兼容或参数缺失一律失败，不 SKIP；通过只代表当前源码与传入 SDK 兼容。
- 保留旧 `npm run test:rc5`（`test/route-receipt-rc5.ts`）作为 `0.2.2-rc.5` 的路由回执生命周期验收：默认要求 `0.2.2-rc.5`，找不到对应 SDK 时 SKIP，不替代 `test:dsh-compat`。README 同步补充兼容范围、真实 SDK 校验命令与旧 `test:rc5` 的用途。

### 修复

- **后台子代理启动失败时，办公室视图会显示失败原因。** 固定后台委派路径下，启动失败后办公室视图此前只显示失败状态而没有原因，用户无法判断是启动失败还是运行中失败，也无法据此排查；失败原文仍保留在后台 job 的 `detail` 中。现在内核会把启动异常的单行、脱敏、截短（不超过 200 字符）失败原因发送到办公室终态；取消、超时仍沿用原有文案，优先级与协议未改。该问题属于 CoHub 自身后台委派的报错展示缺陷，不是宿主升级导致；此前已发布的 `0.18.0` 不包含此修复。

## [0.18.0] - 2026-12-24

本版把委派固定为后台提交，移除最后的同步/异步切换；暂停/恢复改为原生步骤边界原地控制，并新增受管结果分页读取。**破坏性变更**：旧 `background: false` 不再前台等待。

### 变更（含破坏性变更）

- **破坏性变更：委派只走后台。** `delegate_batch` 对外仅公开 `tasks`（每项 `id` / `skill` / `prompt` / `scope`）；旧 `background` 参数（含显式 `false`）被忽略，固定后台提交，每项返回 `submitted` + 各自 `jobId`，不再前台内联等待，提交失败也不改为同步重跑。`delegate` 单发工具自 0.16.0 已移除；本次移除的是批量工具的前台选项。`delegateBackground` / `delegateControl` 配置键延续 0.17.0 的移除状态，不再读取。
- **原生步骤边界暂停与同会话恢复、取消、引导。** 宿主提供可注册的 `agent/pre-step` waterfall 且本插件注册成功时，`pause` 登记后仅在下一步骤边界原地阻塞同一活子会话，不 kill、不重派、不打断正在执行的工具；`state: "interrupting"` 且 `pending: true` 只表示等待到达边界，`state: "paused"` 才表示已暂停。`resume` 在同一任务原会话释放并继续，`cancel` 可直接取消已暂停任务，`steer` 向同一活子会话投递新方向，均不换会话、不重派。暂停期间沿用原墙钟上限（不重置、不延长）；宿主不支持或注册失败时返回 `CAPABILITY_UNAVAILABLE`，不宣称已暂停或已恢复。
- **完成通知与受管结果分页。** 结果优先采用 DSH 完成通知：通知已含结果或完整正文时直接采用，不重复读；缺正文才按 `jobId` 用 `job_output` 非阻塞读一次；不强制每轮 `list`、不轮询、不建议 `wait: true`。被预算裁剪的已完成受管任务可按 `taskId` / `jobId` 调用 `delegate_control({ action: "result", offset, limit })` 读取原文：`offset` / `limit` 按 UTF-8 字节计，`limit` 范围 4..8192（默认 4096）；返回 `{ ok, text, offset, nextOffset, total, hasMore }`，按 `nextOffset` / `hasMore` 续读，不重复读已取到的段。仅 `state=completed` 的受管任务可读（未完成返回 `INVALID_STATE`，不做等待轮询）；原文过期或不可用时返回 `ok: false`（如 `NOT_FOUND`、`CAPABILITY_UNAVAILABLE` 或提示结果不可读/已过期），应如实说明，不得凭 locator / 路径读取任务，`result` 不接受 `path` / `locator` 等定位参数。非任务来源的 locator 纪律不变。
- **简化回执与提示词口径。** 委派技能源文档、brief、README、配置注释与后台提交／控制回执统一为完成通知优先：去掉同步/异步模式切换与同步重跑回退，不再要求传 `background`、不强制每轮 `list`、不建议 `wait: true`；提交回执明示 `submitted` 不是完成、缺正文才按 `jobId` 读一次、被裁剪时用 `result` 分页、取消方式与逐项失败隔离，按需用 `status` / `list` 查看进度或改方向。

## [0.17.0] - 2026-12-23

本版把后台委派与 `delegate_control` 固定为默认能力，移除两个配置开关。**破坏性变更**：省略 `background` 的委派默认后台提交。

### 变更（含破坏性变更）

- **破坏性变更：后台委派默认启用。** `delegate_batch`（内部单发实现 `delegate` 同规则）省略 `background` 时一律后台提交：每个合法 task 各自注册独立后台 job 并立即返回 `submitted` + 各自 `jobId`；显式 `background: true` 同后台；显式 `background: false` 仍前台内联等待。后台判定不再按角色 / `defaultFor`，也不再读取 `delegateBackground.enabled` / `delegateBackground.defaultFor`。迁移：需要同步等结果请显式传 `background: false`。
- **`delegate_control` 默认可见可用，无需开关。** 工具始终注册；非子代理会话（主代理 / 纯调度队长）默认可见并可调用，子代理按角色 / 会话判定仍不可见、不可执行。`delegateControl.enabled` 配置键与 `isDelegateControlEnabled` 读取逻辑已删除。
- 配置键 `delegateBackground` 与 `delegateControl` 已从 `Config`、`CohubSettingsSchema` 移除，配置里残留的旧键不再读取（不报错、不生效）。
- 保留：显式 `background` 参数；`delegate_batch` 后台提交失败逐项返回 error、不回退前台；内部单发 `delegate` 仅在运行体尚未启动时丢弃草稿回退前台，运行体已启动时不重复派发并报错。`delegate_control` 的 `pause` / `resume` 语义不变（仍受宿主能力门控，宿主不支持时返回 `CAPABILITY_UNAVAILABLE`）。

## [0.16.1] - 2026-12-23

本版修复 `delegate_control` 后台控制面的协议缺陷。

### 修复

- `delegate_control` 的 `steer`：`dispatchSend` 改用 `ctx.agents` 的 live Agent 作 sender，`content` 改用 `ContentBlock`（text block），`options.signal` 必填真实 `AbortSignal`；原生错误码经 `errorCode` 透传；`directionVersion` 仅在投递成功后递增，投递失败不消耗版本号。
- `delegate_control` 的 `cancel`：所有 `jobs.kill` 传入 caller（owner/actor session id）；kill 明确失败或任务已结束时不再 abort 本地运行体，保留 `interrupting` 与 `errorCode`，返回结果与最终终态一致。
- `resolveAlreadyFinishedTerminal` 传入 caller，按实际终态结算已结束任务。

## [0.16.0] - 2026-12-23

本版移除 `delegate` 单发工具，派发面收敛为 `delegate_batch`：单任务用 `tasks` 单元素，多项独立任务仍一次批量并行。

### 变更（含破坏性变更）

- **破坏性变更：移除 `delegate` 工具。** 工具表不再注册 `delegate`；单任务改用 `delegate_batch({ tasks: [{ skill, prompt }] })`，后台化加顶层 `background: true`。纯调度白名单、只读 / 写类 deny 列表、`lead-guard` 拒绝文案、团队预设 persona、技能文档与 README 同步改为 `delegate_batch` 口径。
- `createDelegateTool` 与 `DelegateConfig` 保留为内部实现与测试夹具（不再注册工具面），`delegateEnvContract` / `delegateRetry` / `delegateBackground` / 路由回执 / `delegate_control` 的语义不变，继续作用于 `delegate_batch`。
- 迁移口径：原 `delegate({ skill, prompt })` 返回子代理正文；`delegate_batch` 单元素返回逐项 `{ status, result, error }`（后台提交为 `submitted` + 各自 `jobId`）。旧的重试 / 停滞检测行为改由派发方按项重派。

## [0.15.0] - 2026-12-23

本版将 DSH 原生能力整合到 CoHub 的委派、后台任务、生命周期、提醒与客户端入口，共六个批次，并包含发版审查后的门控修复。默认由 DSH 原生能力接管提醒、压缩确认与 jobs 视图；CoHub 旧入口只在对应恢复开关显式为 `true` 时启用。

### 新增

- **原生能力探针与后台控制契约（批 1）**：`detectNativeCapabilities` 对 22 项宿主能力逐项零抛错探测（含外层 fail-soft），缺失能力统一以 `CAPABILITY_UNAVAILABLE` 降级；冻结 `background/task-created`、`background/control`、`background/state` 事件契约、任务状态机与校验器，并用编译期约束锁定 lifecycle v1。实测当前 rc.4 宿主缺少子代理原子 `park` / `resume` 与 `idle` 保活，因此 `pause` / `resume` 降级关闭。
- **统一后台适配与后台任务控制表（批 2）**：`delegate` 与 `delegate_batch` 共用后台提交适配，新增 `cohubBackgroundTasks` 服务管理任务、批次、控制请求与终态；控制操作覆盖 `list` / `status` / `steer` / `pause` / `resume` / `cancel`，owner 校验不可绕过，整批与成员取消隔离，同一任务的 `steer` 串行处理，历次 attempt 有界记录。
- **后台事件接入 lifecycle 与路由回执台账（批 3）**：`cohubLifecycle` 新增 `subscribeBackground` / `ingestBackgroundEvent` / `getBackgroundTask`，接入独立的 `background/*` 事件族，`delegate/end` 只在终态发出；新增 `cohubRouteReceipts` 与 `RouteReceiptLedger`，每次派发（含失败、reject、后台读回）附路由回执，从子会话请求头实测 `provider` / `model` / `reasoningEffort` / `maxTokens`，与预选值对照后标记 `selected` / `confirmed` / `unconfirmed`，未捕获证据时只报「实际路由未确认」；委派与两个后台工具的回执均入账，并支持共享注册表兜底。
- **后台任务控制面 `delegate_control`（批 5，默认关闭）**：新增 `delegateControl.enabled` 开关（缺省 `false`，工具对模型不可见、不可执行）。开启后非子代理会话可 `list` / `status` / `steer` / `pause` / `resume` / `cancel` 本会话提交的后台任务；`pause` / `resume` 受宿主能力门控，rc.4 恒返回 `CAPABILITY_UNAVAILABLE`。纯调度主代理的白名单包含该工具，开启开关后无需放宽执行工具限制。
- **原生接管恢复开关 `nativeTakeover`（批 4、批 6；默认三键全 `false`）**：`todoReminder` / `compactConfirm` / `jobOutputView` 默认 `false` 表示由 DSH 原生提醒、原生 `/compact` 与自动压缩、原生 jobs 视图接管；显式置 `true` 才恢复 CoHub 旧入口。三个键是恢复旧入口的开关，**不是**关闭原生整合的开关。详见 README「后台控制面与原生接管开关」。
- 新增 `cohubBackgroundNotices` 终态通知去重台账与 `cohubRouteReceipts` 路由回执台账两个只读服务。**通知中继本版只做台账**：不传 `deliver`、没有 `on()` 订阅方，不向主代理或用户展示通知，展示与完成通知仍由宿主原生 jobs 负责。

### 变更（含破坏性变更）

- **默认入口改由 DSH 原生能力接管（批 4）**：不配置 `nativeTakeover` 时不再挂载 CoHub 的 todo 提醒、会话标题栏压缩确认入口与自定义 job 输出视图，对应行为由宿主原生提醒、`/compact` 与自动压缩、原生 jobs 视图承担；需要 0.14 的 CoHub 旧入口时分别显式开启三个恢复键。`co_inspect_query` 改为薄转发原生 `cordis_inspect`。
- **破坏性变更：开启 `delegateBackground` 的部署，`delegate_batch` 省略 `background` 时改为自动后台提交。** 批量与单发 `delegate` 统一走 `decideBackgroundMode`：仅当 `delegateBackground.enabled === true` 且 `defaultFor` 命中本批**全部**角色（按解析后的实际角色名 `skill.name`，与单发同口径）时，省略 `background` 才会为每项注册独立后台 job 并立即返回 `submitted` + `jobId`；显式 `background: false` 仍强制前台。此前批量只认显式 `background: true`、不读 `delegateBackground`，因此已配置 `defaultFor` 的部署升级后同一调用会从「前台等结果」变为「后台提交」。**默认安装（`enabled: false`）行为不变**：两工具均前台。官方 orchestrator 提示词、README 已同步为配置驱动口径。
- 降级差异在 `delegate_batch` 工具描述中写明：单发后台 start 失败且尚未开始运行时会回退前台同步执行；批量某项后台提交失败只在该项返回 error，不回退前台，也不影响其它已提交 job。

### 修复

- **修复开启 `delegateControl` 后纯调度主代理仍看不到 `delegate_control` 并触发白名单告警**：`delegate_control` 的 `tools.include` 原先在无作用域目录枚举时返回 `[]`，而宿主 `tools.restrict` 的白名单校验读取的正是无作用域目录，导致该名字被判为未知，`lead-guard` 收窄白名单时将其丢弃并告警。现与 `graphify-tools` 同法，无作用域目录始终包含工具名供白名单校验；实际 agent 视图仍由 `visibleFor`（开关、非子代理、有效会话 id）门控，执行期再由 `canExecute` 拒绝，开关关闭时默认工具面不暴露、不可执行。`include` 返回的 disposer 在卸载时照常释放，注册抛错只告警不拖垮插件。
- **修复运行期切换 `nativeTakeover.compactConfirm` 后入口出现但服务端命令未注册**：服务端现在始终注册 `cohub.compactConfirm`，每次 `read` / `act` 先校验 owner，再现读 `nativeTakeover.compactConfirm`；未严格为 `true` 时返回清晰错误（提示开启开关或重载 CoHub 插件行后重试），不压缩、不触碰状态机。状态机与 `session/event` 订阅共用同一 server 实例，避免 Remote 服务与事件流各持一份状态。客户端继续按 `configForms` 快照动态挂载/卸载入口，热改开关两端即时一致；仅直接改 profile 文件时仍需重载插件行并刷新页面。
- **后台任务控制事件契约补充**：`accepted` 只表示控制请求已进入控制表处理，**不代表最终生效**（被拒绝的请求同样先 `accepted` 再 `rejected`）；最终结果只看 `applied` / `rejected`，`delegate_control` 的返回不含 `accepted` 字段（看 `ok` / `cancelled` / `state`）。契约注释与 README 已写明。
- cancel 成功路径改为先发 `control applied` 再结算并发出 `background/state(cancelled)` 终态事件，消费方可按 `accepted → applied → terminal` 顺序读取。
- 委派与后台控制健壮性修复（批 1–3 审查）：`interrupting → running` 回滚；无真实 `dispatchId` 不伪造事件；取消时 kill 失败与终态结算补齐；`steer` 同任务串行；`pauseKeepAlive` 独立探测；`cancelBatch` 先做 actor 预检；事件浅冻结；无 `dispatchId` 的 cancelled 终态省略过期信息；`terminalOrder` 清理；`defaultFor` 精确匹配角色名；`dispose` 后 `prepareTask` 拒绝；路由回执的 fork / 半份证据 / 容量边界处理。
- `cohubBackgroundNotices` 的 `lifecycle.subscribeBackground` 订阅与 relay 释放登记进同一个 effect：先退订再 dispose，消除释放窗口内继续向已释放 sink 投递的泄漏；通知中继的 `dispatchId` 保持可选并做终态去重。
- `co_inspect_query` 转发原生 `cordis_inspect` 时，`input` 未传则省略该键（不再发送 `input: undefined`）。
- 清理若干实现细节：删除 `emitTerminalEvents` 中的无效赋值；`index.ts` 的配置 schema 改名 `NativeTakeoverSettingsSchema`，与 `native-takeover.ts` 的 `NativeTakeoverConfig` 接口区分；补充 `cancelBatch` 空批次静默返回 `[]` 的说明与路由回执 `attempt: 1` 占位口径的文档。
- **修复 `nativeTakeover` 客户端恢复开关在正常异步加载下不生效（批 6 H1）**：此前客户端在 `apply` 时只同步读取一次 `configForms` 快照来做是否恢复 `compactConfirm` / `jobOutputView`，而宿主 `ConfigFormController` 初始快照为 `loading`、describe 完成后才异步变 `ready`，导致开关即使为 `true` 也几乎必然读不到。现在改为订阅配置快照：`loading`/`unavailable`/读取失败一律按停用，就绪后若键值为严格 `true` 才挂载，键值反复切换时只做一次安装或卸载（不重复注册），插件卸载时退订并释放全部 slot / style / effect 清理。`compact-confirmation.js` 的生命周期与槽位注册、`registerJobOutputView` 现在都返回幂等释放函数，安装中途抛错会回滚已登记资源并按停用处理。同步补充异步时序测试（loading → ready、describe 失败后重试成功、开关切换、卸载清理）。
- **设置页「CoHub 代理」区分三套互不替代的草稿（批 6 H2）**：内置角色动作条改称「保存覆盖 / 放弃覆盖修改 / 还原内置默认」，自定义角色改称「保存自定义角色 / 放弃自定义角色修改」，运行模型区独立为页面底部「运行模型配置」并改称「保存模型路由 / 放弃模型修改」；模型区明确标注为 `Config.skills` 独立草稿，不随另两套保存提交，移除与现场矛盾的旧提示（原「提示词与工具由插件维护」），并精简模型区重复提示。仅文案与提示调整，保存、放弃、重置的写入范围与热更新语义不变。
- **配置模板与用户文档更正（批 6 M4/M5/M6 及发版审查）**：`cordis.patch.yml` 将 `delegateControl` 注释与键移到 `graphify` 键之后，使 graphify 说明紧贴其键；新增 `nativeTakeover` 段并逐项写明默认 `false`、恢复的行为与生效时机。统一 README 默认行为描述：三个恢复键默认 `false` 即原生接管，不是「维持 0.14 既有行为」；`delegateControl.enabled` 默认 `false` 时工具不可见、不可执行；`delegateBackground.enabled` 默认 `false` 时两工具均前台；更正 `NativeTakeoverSettingsSchema` 注释与文档：`todoReminder` 服务端每次事件现读、`compactConfirm` 服务端每次调用现读且客户端订阅快照动态挂载、`jobOutputView` 由客户端订阅快照自动挂载/卸载（直接改 profile 文件仍需重载并刷新）。README 同步更新设置页团队/角色双 tab、实际模型编辑控件、三条保存路径与 `delegateControl` 的 volatile 生效口径。

## [0.14.0] - 2026-12-22

### 新增

- **新增 `cohubLifecycle` 服务（协议 `cohub.lifecycle/1`）**：向其他插件公开委派生命周期与只读配置，订阅方可以拿到 `delegate/start` / `delegate/bind` / `delegate/end` 三类事件，把 CoHub 的委派状态投影成自己的视图，无需 import 内核内部模块。服务缺失或协议版本不兼容时，订阅方应安静降级（不注册视图、不报错），内核自身行为不变。
- 办公室视图拆分为独立插件 `dsh-cohub-office`（首发 0.1.0），改为通过 `cohubLifecycle` 消费委派事件。

### 变更

- 任务面板提示词改用宿主原生 `timeline_*` 工具；老版本宿主只有 `todo_*` 时仍走原路径，两者同时可用时不重复催办。
- **办公室搬迁对用户的影响（升级须知）**：内核不再内联办公室素材与客户端代码，也不再依赖办公室包。升级到 0.14.0 后，主视图与会话右侧栏的办公室入口会消失，这是预期行为；需另行安装办公室插件才会恢复：

  ```bash
  dsh plugin --profile web add dsh-cohub-office@0.1.0
  ```

  未安装办公室插件时其余功能（预设、委派、任务面板、上下文整理等）不受影响。0.13.x 内的办公室偏好不会自动迁移，需在新插件里重新确认。

### 移除

- 内核包移除办公室视图实现及其 vendor 素材（迁至 `packages/dsh-cohub-office`）。

## [0.13.38] - 2026-12-15

### 修复

- 在 DSH 0.3 上，纯调度队长只看到调度工具和适用的技能。查看附件、查证和修改由队长通过 `delegate` 或 `delegate_batch` 直接派给队员，避免加载队员技能后误调 `cua_run_code`。执行型队长和子代理保留原有工具。
- 修复模型给 Timeline 可选字段填入空字符串时，主代理反复查询失败、无法更新任务的问题。必填字段和互斥查询仍由宿主校验。
- 子代理继承父会话模型时，先核对当前模型支持的推理档位。若模型不支持探索角色默认的 `low`，子代理沿用父会话设置，避免在启动前失败。

## [0.13.37] - 2026-12-15

### 修复

- 修复纯调度主代理无法使用 DSH 任务面板的问题。开发团队、写作团队和自定义团队的纯调度队长现在可以创建或切换任务树、更新进度、读取任务、核对剩余工作和回复讨论。重启后可继续使用原任务树。
- 委派后的进度提醒优先使用 Timeline。仅有 `todo_write` 时继续使用旧版待办。两者同时可用时不重复催办，子代理也不会收到更新主面板的提醒。宿主的 `allowTodo` 设置保持不变。

## [0.13.36] - 2026-12-15

### 修复

- 修复升级到 DSH `0.3.0-rc.2` 后 CoHub 无法加载、Agent 预设只剩内置模式的问题。更新插件后，「开发团队」和「写作团队」会重新出现在新会话的预设选择器中，无需手动复制预设。
- 兼容新版 `tools.restrict()` 返回的继承工具清单，修复两个团队在部分工具未安装时无法启动的问题。主代理仍只能使用白名单内的工具。
- 修复新版 DSH 上「CoHub 代理」设置页无法读取模型目录的问题。

### 变更

- DSH 兼容范围调整为 `^0.2.2-rc.1 || ^0.3.0-rc.2`。Graphify 在新版使用 `tools.include` 按代理提供工具，在旧版保留原有的可见性检查。

## [0.13.35] - 2026-12-15

### 新增

- **委派回执给出「实际路由」的实测证据**：`delegate` / `delegate_batch` 的成功、失败、reject 与后台四个出口统一附一段路由回执——从子会话自身的请求头读出真实生效的 `provider` / `model` / `reasoningEffort` / `maxTokens`，与预选值对照后给 `selected`（预选即实际）、`confirmed`（有实测证据）或 `unconfirmed`（未捕获到证据）三态。后台任务在 `job_output` 读回的结果正文里同样带着这段回执；文本契约生效时回执改走 logger，不污染交付物正文。对使用者的影响：模型换商、推理强度被改写这类「配的和跑的不一样」现在有据可查；未捕获证据时只写「实际路由未确认」，不编造「请求未发出」之类的因果结论。

### 修复

- **并发子任务不再互相挤掉路由观察窗口**：观察窗口改为 `expect()` 预登记 + 满窗优先淘汰未登记 id，预分配的 per-child 窗口不会被无关事件冲掉；对未绑定窗口内忽略 `childId` 的外部 backend 也兼容，回执给出真实 id 后再收敛。

### 变更

- **纯调度主代理与队长不再持有历史会话检索工具**：`session_search` / `session_event_search` / `session_event_read` / `session_event_trace` / `session_trace` 从主代理与 lead 的放行集移除，并登记为显式拒绝（dispatch 守卫同样拒，继承层与运行期注册的同名工具一并裁掉）。理由是历史会话同样属于证据源——只读排查统一委派 `co-explorer`，确认需要写入才升级 `co-fixer`。对使用者的影响：主代理不会再自己去翻旧会话下结论；已装的团队与预设无需改配置，子代理侧不受影响。

## [0.13.34] - 2026-12-09

### 变更

- **网页检索统一委派给 `co-librarian`**：纯调度队长（`co-orchestrator` / `co-team-lead`）不再直接调用 `web_search` / `web_fetch` 两件联网检索工具，改为把检索委派给 `co-librarian`，由它取回带链接的来源后再汇总进方案；调度队长的工具面里不再有联网入口，「绝不亲自操作」由此覆盖到联网检索。
- **普通 Agent 与执行型队长保留网页工具**：普通角色（`co-explorer` / `co-oracle` / `co-fixer` / `co-librarian` 等）与带执行工具的队长继续保留网页检索能力，可直接联网核对文档与 API，不受本次收窄影响。
- 对使用者的影响：纯调度队长在需要外部资料时会先起一个 `co-librarian` 子任务，拿到的是带引用链接的检索结论而不是原始网页；执行型角色行为不变，无需改配置。

## [0.13.33] - 2026-12-02

### 新增

- **办公室视图（Office）前端接线**：客户端接入全局办公室与世界坐标缩放，`apply(ctx, integrations)` 取得宿主集成，设置页 hooks 暴露 `cohubOffice` 与 `openOffice` / `closeOffice` / `refreshOffice` / `selectOfficeRoot` / `selectOfficeTeam` / `selectOfficeRole`；`dsh.client.inject` 追加 `@deepseek-ai/dsh-client-ui-sidebar-right`，会话右侧栏与全局两处入口共用同一控制器状态。
- **上游原生闭包 `src/client/office-upstream/`**：`OfficeRoot`（上游 Claude-Office 冻结契约）+ `run-adapter` / `dispatch-adapter` 把 CoHub 的 roles / runs 投影成办公室角色与动作帧，`model-skins` 负责皮肤包映射，`animated-idle-skin` 在资格规则放行时播放 idle 片段、否则回退原生静态帧。整个闭包以 CJS 工厂形式由 `scripts/build-office-upstream.js` 产出 `lib/office-upstream.js`，再由 `scripts/build-client.js` 在 `var React = require("react");` 之后内联进客户端 factory——`react` / `react-dom` 一律 external，**只有宿主那一份 React**，不新增全局变量，也不打进第二份 React。
- **原生 Claude-Office vendor（MIT）**：`vendor/claude-office/` 收录上游源码、127 项位图素材（59 PNG + 68 WebP，19,168,048 B）与 `LICENSE` / `NOTICE.md` / `UPSTREAM.md` / `PATCHES.md`。上游为 https://github.com/W17ant/Claude-Office，固定 commit `ff2b52f530ebaa30ca8a48445ec7384d1fbf43a6`（v1.3.0），素材许可 MIT，版权 `Copyright (c) 2026 W17ANT`。`NOTICE.md` 明确排除 Dunder Mifflin 粉丝皮、`public/sprites/office/**` 与主题台词，这些均未被收录。
- **素材白名单 `assets.generated.json`**：由 `scripts/gen-office-assets.mjs` 扫描 `vendor/claude-office/public/` 生成，127 条，字段 `{path,mime,bytes,sha256,source:"upstream"}`，是 host 侧逐条精确 allowlist 路由的唯一事实来源（`src/office-upstream-assets.ts`）。清单与磁盘字节数、sha256 逐条一致，无未列入的多余文件。
- **Office 皮肤与待机动作的支持范围**：本版可加载 DeepSeek 与 GPT 的本地正面站定待机素材（GPT 皮肤前后端均已接入）。Gemini 及其他角色本版无新增待机素材；AI 娘行走 / 工作仍按三视图切换，不是独立动作；默认原生角色保留既有步行动作。此条只说明已实现的支持范围，不构成包级真实 Web 环境的验收结论。
- **`build:office` 脚本**：`bun run build:office` 单独产出原生闭包；`build` 链在 `build-client.js` 之前接入它，`build-client.js` 在闭包缺失、缺 `require("react")`、含 ESM 语法或锚点不存在时直接抛错，不产出会白屏的客户端。

### 修复

- **job 行标签解析与跨行 code mask**：后台结果文本的 `<summary>` / `<changes>` / `<verification>` 行标签改走 `jobContractMarkdown`，按行遮罩代码块后再判定，围栏内的标签不再被当作段落边界；`jobCodeMask` 同时服务整篇遮罩与逐行放行，跨行代码块内外口径一致，行内反引号与缩进代码同样不再泄漏标签。

### 变更

- **分发边界收紧**：`files` 只追加 `assets.generated.json` 与 `vendor/claude-office/{LICENSE,NOTICE.md,UPSTREAM.md,PATCHES.md,public}`。社区绘制的立绘图集与角色 idle 动画（`assets/office-community/`、`assets/office-character-animation/`）原画许可 unknown，**不进 npm 包、不进 git**，仅作为本地试用素材由 host 侧固定路由可选加载：目录缺失时三张图集与两条动画路由返回受控 404「暂无资源」，办公室其余功能照常运行，客户端也不发多余请求。
- **设置与既有界面保持完整**：设置页、角色库、结果分区（摘要 / 变更 / 验证）、Markdown / 原始文本切换、compact 与会话内上下文整理、toolview 详情等既有能力不变；新增样式追加在既有样式之后，不覆盖原有规则。

### 可验证性

- 新增 `scripts/build-office-upstream.js`、`scripts/gen-office-assets.mjs` 与 `build:office` 脚本，均为可复现构建步骤（`bun run build` 全链：生成技能 → 生成角色目录 → schema 校验 → host/co-cordis 打包 → 原生闭包 → 客户端内联）。
- 办公室前端的 TypeScript 类型检查入口（`typecheck:office` + `test/tsconfig.typecheck.office.json`，以及 `tsconfig.typecheck.json` 的 `lib` / `jsx` / `include` 调整）随 `test/office-port/*` 用例一起，由后端改动方统一落地；本版不声明会指向缺失配置的脚本。

## [0.13.32] - 2026-12-01

### 新增

- **主代理工具面硬边界（`src/lead-guard.ts`）**：纯调度主代理（`co-orchestrator` 与队长角色种类为 `lead` 的团队预设）在 agent 创建时对自己的 scope 下发工具**白名单**（`tools.restrict({ allow })`），不在名单里的工具直接不进 schema。裁掉的是继承层——host 层挂载、部署默认组合、旧安装残留以及运行期才注册的 MCP / 侧栏 / 浏览器工具；这类工具列举不完，所以用「白名单减法」而不是黑名单。「绝不亲自操作文件」由此从 persona 劝告升级为工具面事实，长会话里不会再退化成模型自己读一次、跑一次命令。
- **`LEAD_SCHEDULER_TOOL_ALLOW` 精确名单**：只放行委派、子代理控制、任务/目标、后台作业、用户交互、只读检索与上下文整理；全部是精确工具名，不用 `cohub_*` / `mcp__*` 这类前缀通配（那样等于把执行面又放回来）。原生 `subagent` / `subagent_fork` 显式**不放行**——纯调度父没有执行工具可继承，这两个入口只会派出空壳子代理。
- **调度能力与待办保留**：`delegate` / `delegate_batch` / `workflow` / `council_session`、`todo_write`、`create_goal` / `get_goal` / `update_goal`、`job_list` / `job_output` / `job_kill`、`present`、`skill`、`ask_user_question` 与只读检索类均在白名单内，委派链路与收尾 todo 闸门照常工作。
- **own 层兜底守卫**：注册在主代理**自己那层**的工具无法被 restrict 隐藏 schema，改用 `tools.guard` 在 dispatch 前拒绝执行；钩子安装失败会抛 `LeadToolGuardError`，不静默留空。

### 修复

- **子代理档位独立性**：`council_session` 的 councillor 一律显式挂独立只读档位（tier `ro`），不再从父组合继承——继承纯调度父会让 councillor 拿到没有 `read` / `grep` / `glob` 的空壳组合，council 连只读代码检查都做不了。councillor 的父组合判定与 `delegate` 共用同一份配置快照（`customRoles` / `roleOverrides` 参与），避免团队型纯调度父被判成 `exec`。
- **不安全的隐式回退改为明确报错**：子代理 preset 不可用时，只有**可证明的执行型父**（`parentComposition === "exec"`）才允许「去掉 preset 继承父组合」重试，且恰好一次；纯调度父、只读档位父、取不到 preset 身份的父，以及**只读任务**（`ro` / `ro-net`）一律 fail-closed 终止派发并抛 `PresetUnavailableError`。错误正文写清真实 preset id 与拒绝原因，调用方不再看到裸的宿主错误。
- **只读任务绝不继承执行型父**：只读子任务即使父组合可证明是执行型也不得继承——继承会让它凭空多出写盘与 shell（权限升级）。判定只看真实 resolved tier 与确切只读 preset id，不看 prompt。
- **自定义角色/覆盖进派发快照**：`customRoles` 与 `roleOverrides` 进入派发侧快照，与设置页读同一份配置；「自定义团队 + 自定义 lead 角色」不再被误判为普通执行父而错误允许隐式继承。
- **纯调度判定下沉为唯一源**：`isDispatchOnlyPresetId` 等判定移入 `src/roles.ts`，`lead-guard` 与 `delegate` 共用，`lead-guard.ts` → `delegate.ts` 的依赖不再成环。

### 变更

- 纯调度主代理的工具面由「preset 不挂执行行 + persona 软约束」升级为「preset 不挂 + 运行期白名单兜底」。除 `agent/created` 外还按 `agent-preset/selected` 事件与 `agents.list()` 补齐存量热挂，按**实时** preset 决定施加或撤销限制（切到执行型 preset 会撤销旧限制）。子代理 scope 是独立根，restrict / guard 对其零影响。

### 可验证性

- 新增 `test/lead-guard.ts`（白名单裁剪、dispatch 守卫、子代理与 fork 绕开、身份判定、热切换与撤销）、`test/preset-inherit.ts`（父组合分流与 fail-closed 文案）、`test/council-preset.ts`（councillor 独立只读档位）；扩展 `test/roles-dispatch.ts`、`test/team-presets.ts`、`test/preset-schema.ts`。

## [0.13.31] - 2026-11-30

### 变更

- **`job_output` 结果卡分区阅读**：默认按「摘要 / 变更 / 验证」分区展示，摘要置顶，其它正文（包括风险说明）保持可见；支持代码围栏、行内代码和表格中的契约标签不误解析。
- **保留完整证据**：结果卡提供「完整正文」「完整原文」折叠阅读，以及调用参数、状态和字符数；错误正文始终可见并以错误样式提示。安全 Markdown 组件不可用时回退为完整原文，不改变工具返回给模型的正文。
- **通知边界明确**：结果卡只负责显示 `job_output` 返回内容，不覆盖宿主的自动完成通知或空闲唤醒机制。

### 可验证性

- 新增/扩展 `test/job-output-view.mjs`，覆盖分区顺序、风险与错误可见、完整原文折叠、Markdown 回退、代码中的契约标签和状态展示。


### 修复

- **`cohub-cordis` preset 首步 `unknown prompt variable "{{cwd}}"` 导致会话无法启动**：该 preset 的 persona 行此前把工作目录写进模板（`suffix: Your working directory is {{cwd}}.`，prefix 里还有「工作目录 {{cwd}}」）。`cwd` **从来不是** `@deepseek-ai/dsh-system-prompt` 的提示词变量——宿主只为 `provider` / `model` 注册变量，工作目录由 `dsh-working-directory` 以 **required runtime context**（`interpolate: false`）每步按 agent/session 注入。strict 插值遇到未注册的 `{{cwd}}` 直接抛错，于是选中该 preset 的会话在首步组装系统提示词时就失败。现已从 `presets/cohub-cordis/agent.cordis.yml` 的 prefix / suffix 移除全部 `{{cwd}}`（保留 `{{model}}`）；工作目录仍由宿主 runtime context 照常注入，不依赖 persona 占位符。
- **改动应落在包内 `presets/`，不是用户目录副本**：生效的预设由 `src/preset-runtime.ts` 在 `apply` 时用**包内** `presets/<id>/` 运行时注册（当场生效，不需重启）；复制到 `~/.dsh/.agent-presets/<id>/` 只是兼容依赖该目录的外部工具/部署脚本，改那份副本**不会**改变实际加载的 persona。排查本问题时不要再去编辑 `~/.dsh/.agent-presets/cohub-cordis/agent.cordis.yml`。

### 可验证性

- 新增 `test/preset-persona-prompt.ts`：从真实 preset 文件读出 persona 模板，喂给**真实的** `@deepseek-ai/dsh-system-prompt` 跑 `assemble()` + `renderPrompt()`——修复前的模板必须抛 `unknown prompt variable "{{cwd}}"`（回归锚点），修复后的模板必须成功且 `{{model}}` 被真实替换；再注册一条 required + `interpolate: false` 的 runtime context（正文含字面 `{{cwd}}`，等价 `dsh-working-directory`），证明工作目录本就由宿主 runtime 承载。

> 0.13.29 已在 npm 公开且**不含**本修复，请勿把 0.13.29 当作修复版本。

## [0.13.29] - 2026-11-30

### 新增

- **后台任务结果卡**：`job_output` 文本结果按 Markdown 展示，契约段落显示中文标题，支持完整原文切换；代码中的标签、未闭合标签、空结果和其它任务结果均保留可见内容。展示层不修改工具返回给模型的正文。
- **上下文整理确认**：会话标题栏提供整理入口，按会话和 epoch 持久化提示状态；原生 provider 支持真实压缩动作，外部 provider 先预览请求并经确认填入草稿，保留已有草稿；交接稿可预览后创建新会话。
- **委派上下文预算**：默认 250000 tokens 的自动预算与委派准入检查，包含缓存和投影压力；未实际降到阈值内时拒绝继续派发，设置变更在下一次检查生效。

### 修复

- **预算日志回调的接收者绑定**：保留 logger 方法的接收者，避免日志路径抛出 `TypeError: this is not a function` 中断会话。
- **委派失败原文回传**：前台、批量和后台统一读取子会话最后可见错误原文；缺失时按诊断降级，取消保持原有失败状态并保留结构化调试字段。
- 测试入口同时执行 `.ts` 与 `.mjs` 测试，结果卡测试纳入发布门禁。

### 变更

- **后台事件等待**：提交提示、调度技能和预设默认等待真实完成通知；通知已带完整正文时不重复读取，缺少正文时仅非阻塞读取一次。保留进度查询、通知恢复和显式阻塞依赖，不再承诺固定自动唤醒次数。

## [0.13.28] - 2026-11-30

### 修复

- **POSIX 超时/取消真正终止整棵进程树**：`createDefaultRunner` 在非 Windows 上用 `detached` 建立独立进程组，终止时改走 `process.kill(-pid)`（SIGTERM，2 秒后 SIGKILL），组不存在再回退单进程 kill。此前只 kill 直接子进程，父进程退出后 graphify 派生的 AST 孙进程仍存活——Linux CI 的 `FAIL 真实 default runner：timeout 终止整棵进程树` 就是这条的实证，孙进程既泄漏又会拖住管道。
- **Windows 行为不变**：仍走 `taskkill /PID <pid> /T /F`，不启用 detached（避免改变已验证的强杀路径）。

## [0.13.27] - 2026-11-30

### 新增

- **Graphify 代码图查询**：新增 `cohub_graph_query`（查询符号/关系）与 `cohub_graph_refresh`（刷新索引）两个工具，核心 `src/graphify.ts`（GraphifyManager + 纯函数）、工具注册 `src/graphify-tools.ts`、角色引导文案 `src/graphify-guidance.ts`。
- **首次缺图自动建图**：目标工程还没有图时，宿主自动跑一次本地 AST 派生索引（`--code-only`，不含语义 LLM），单 worker、`--no-cluster`；只写工程内 `graphify-out/`，不碰源码。同一 workspace 的并发首查合并为一次建图。
- **查询不限并发，但仍有遍历预算与字符上限**：`cohub_graph_query` 按符号/关系输出**小结果**（`budget` 控制节点/边遍历量，超出返回 TRUNCATED 诊断；输出另有字符上限），不读整图；同一 workspace 的并发查询不设全局闸门，只有建图/刷新受控。`mode=status` 只报索引状态与新鲜度、不建图。
- 图不保证最新或完整：初建失败 / 过期 / 无结果时回退 `grep` / `read`，不阻塞任务。

### 变更

- **角色引导**：按「写类角色 / 只读角色」分别注入一段集中短文案，同一工程共享一份索引、不重复建图。
- **刷新权限分档**：`cohub_graph_refresh` 仅写类 / Cordis 子代理可调用，主代理与只读代理无权调用；同一工程并发刷新被合并且不同工程串行。

### 可验证性

- 新增 `test/graphify.ts`、`test/graphify-tools.ts`、`test/graphify-guidance.ts`（`test:all` 覆盖）。

## [0.13.26] - 2026-11-29

### 新增

- **`delegate_batch` 支持后台批量（`background: true`）**：顶层加 `background: true` 后由「等整批结果」改为「只提交、立即返回」——每个合法 task 各自注册 1 个独立后台 job，返回每项自己的 `jobId`；结果用 `job_output` 取，取消用 `job_kill`。前台批量行为完全不变（缺省 `false`）。
- 后台批量**只认显式 `background: true`**，不读 `config.delegateBackground`，不会把普通批量自动转成后台。

### 变更

- 后台批量下 todo 提醒只在结果成型时注入一次（前台路径）；后台分支在注入点之前 `return`，不再对后台任务注入「立刻回写 todo」提醒。
- `skills/orchestrator.md`、`skills/co-team-lead.md` 补充后台批量用法与取消纪律（`job_kill` 前先用 `job_output` 取已得进度；每项都要有 `submitted` 记录；batch 与单发后台兼容）。

### 修复

- **失败隔离**：单项准备失败（skill 解析 / 路由 / 模型）只把该项标为 error 并在输出里写明原因，其余项照常提交；不再因一项失败让整批静默少项。
- **取消与超时**：单项 job 的截止 / 取消 / strict 契约重写都在自己的生命周期内闭环，迟到结算被幂等挡住，不覆盖首次终态。

### 可验证性

- 新增 `test/batch-background.ts`（130 条断言）：后台提交、每项独立 jobId、失败隔离、取消、超时、strict 重写、前台兼容；`test/todo-nudge.ts` 同步更新断言。
## [0.13.25] - 2026-11-28

### 新增

- **内置角色编辑面板补齐模型区**：供应商 / 模型 / 推理强度 / 最大输出四个控件，与自定义角色共用同一套读写通道（写 `Config.skills`）。「恢复默认」只还原提示词/档位/工具，模型配置需在模型区单独重置。

### 修复

- **推理强度按钮点了没反应**：选中态原先只改背景色、灰字叠灰底几乎不可辨；且从不读取模型目录的 `efforts`，模型不支持时也不禁用。现在按钮改为按**语义槽**驱动（`high`/`max`/`xhigh` 归一到「高」），当前档位用主色实底 + 白字高亮，并新增「当前：高 / 跟随会话设置 / 未知（xx）」文案；模型不支持时四按钮置灰并提示。
- **档位 id 与显示名不匹配**：adapter 返回的 id 可能是 `max`、`xhigh` 等，原先按 `low/high` 硬编码比对导致高亮永不命中；现改为按语义槽归一后比对，按钮的 `value` 取目录中该槽的真实 id。
- **角色详情与编辑面板的能力差异补齐 8 项**：详情补角色名/描述/模型行/「已覆盖」徽标；自定义角色补「恢复为模板默认」与「另存为副本」；内置编辑器补工具摘要行；团队里的成员详情加「去编辑」跳转。

## [0.13.24] - 2026-11-27

### 新增

- **角色库对齐原型**：删除顶部固定的主代理专属卡（`co-orchestrator` 回归内置角色列表）；每张内置角色卡统一提供「查看详情 / 编辑 / 以此模板新建」三个动作；新增角色搜索框（按名称与职责实时过滤）。

### 变更

- **团队限制只能有一位队长类型角色**：勾选 `kind=lead` 的角色时，若团队已有队长类型角色则拒绝并提示；若尚未有，则自动将其设为队长。保存校验增加「必须有一位队长类型角色」与「一个团队只能有一位队长」两条。

### 说明

- 队长类型角色在成员列表里标注「队长类型 · 只能一位」，担任队长的再加「队长」徽标。
- 本版改动均在隔离实例与本机会话中验证（tab 切换、模板面板、搜索、单队长拦截）。

## [0.13.23] - 2026-11-27

### 新增

- **内置角色可编辑**：18 个内置角色的**描述 / 提示词 / 档位 / 绑定工具**现在都能改，通过新增的 `Config.roleOverrides` 覆盖，不修改内置定义本身。
- 已覆盖的内置角色卡片显示「已覆盖」徽标，编辑面板提供「恢复默认」（删除对应覆盖条目）。
- 落库只写差异：只把与内置默认不同的字段写入 override，全部还原即删除该条目，避免把默认值全量复制进用户配置。
- 模型与思考强度仍由 `Config.skills` 配置（内置与自定义角色都支持），与 roleOverrides 互不干扰。

### 说明

- 合并优先级：`customRoles`（用户新建的角色）> `roleOverrides`（内置覆盖）> 内置默认。角色类型（队长/队员）不可覆盖。
- override 的 `name` 不在 18 个内置角色内时会被忽略并记录日志，不会导致插件挂载失败。

## [0.13.22] - 2026-11-27

### 变更

- **内部预设的描述说明误选后果**：`cohub-subagent-readonly` / `-readonly-net` / `-write` / `-write-shell` / `cohub-cordis` 五个内部预设的描述统一改为「内部工具集，供 cohub 编排在派发子代理时自动挂载。<能力>。请勿手动选择——手动选中后，该会话会以“子代理”身份直接运行（没有编排与派发能力，也不会按团队配置限员）。」
- README 新增「内部预设」小节，说明这些 preset 为什么会出现在 Agent 预设列表里（DSH 未提供隐藏机制），以及误选的代价。
- 说明：preset 定义在运行时从包内 `presets/` 目录读取，不内联进 `lib/index.js`，因此产物 grep 看不到这些文案属正常。

## [0.13.21] - 2026-11-27

### 变更

- **撤销「按 agent 类型分流注入」方案**：该方案用 `systemPrompt.section` 判断 `agent.session.header.origin === 'subagent'` 来给主代理注入纯调度约束、对子代理返回空串。实测子代理 assemble 时 `context.agent` 为 undefined，兜底按主代理注入，导致子代理仍被「不要亲自调用 read/edit/write/bash」拦住。section 的注入时机无法可靠区分主代理与子代理，此路作废。
- **恢复档位 preset 挂载**：子代理重新挂载 `cohub-subagent-*` / `cohub-cordis` 预设，获得「专职子代理」persona 与正确工具面。这 4 个内部预设因此重新出现在 Agent 预设列表中（`order: 900` + 「内部 ·」前缀沉底）。
- **保留 `co-orchestrator` 的 persona 中性化**：删除其中「绝不亲自调用任何文件/代码读写与执行工具」的硬禁令，改为「优先委派」的中性表述，减少对子代理的间接影响。

### 说明

- 实测确认：内置与自定义角色的 prompt 仍按任务书层注入子代理（例如 `co-designer` 会同时看到 system 层的「专职子代理」与任务书里的「Designer，前端 UI/UX 专家」），角色定义有效，只是不再位于 system 层。
- DSH 未提供 preset 隐藏机制（`PresetDefinition` 仅 id/name/description/order/plugins），内部预设无法隐藏，属公开 API 的硬边界。

## [0.13.20] - 2026-11-27

### 修复

- **子代理继承了父代理的「纯调度」persona**：0.13.13 让档位子代理不再挂载独立 preset、改为继承父组合（`co-orchestrator`），而后者 persona 写着「绝不亲自调用任何文件/代码读写与执行工具」；该 persona 进入子代理的 system prompt，优先级高于任务书，导致 `co-designer` 等子代理拒绝对文件做任何修改（`tools.restrict` 只能裁工具、裁不掉 persona）。

### 变更

- 恢复档位子代理挂载各自的预设（`cohub-subagent-readonly` / `-readonly-net` / `-write` / `-write-shell`），子代理重新获得「专职子代理」人格与正确工具面；主代理 `co-orchestrator` 仍不挂子代理预设。
- 这 4 个内部预设重新出现在「Agent 预设」列表中，但保持 `order: 900` 与「内部 ·」名称前缀沉底——这是为换取子代理人格正确所做的取舍。
- 保留 0.13.13 引入的 `restrict` fail-closed 行为，作为工具裁剪的第二层保险。

## [0.13.19] - 2026-11-27

### 变更

- **队长并发派发口径**：有 2 个以上可独立验收的任务时，必须用 `delegate_batch` 一次批量派出，不再并列推荐"多个并行 delegate"（同消息多个 delegate 常被串行执行，batch 才是真并行）。
- 派发顺序规则：先按职责切分（不按数量）→ 同职责且无依赖的任务放入同一批次、可给同一职责派多个实例 → 任务书必须自包含且单批不超过 `maxParallelBatch` → 有依赖必须串行并把上一步产出写进后一任务书 → 拿不准默认串行 → 只有一个任务时用单发 `delegate`，不为凑批次拆碎任务。
- 该口径已同步到 `co-team-lead`（通用队长）、`co-orchestrator`（开发团队队长）与 `orchestrator` 技能正文三处。

## [0.13.18] - 2026-11-27

### 新增

- **角色类型（队长 / 队员）**：`CustomRole.kind` 区分两类角色；内置角色中 `co-orchestrator` 与 `co-team-lead` 为队长类型，其余为队员。新建角色时必须选择类型，角色卡片显示类型徽标。
- **团队队长提示词动态生成**：团队注册为 Agent 预设时，队长 persona 由「队长角色说明 + 团队成员清单」动态拼装，逐条列出每个成员的名称与职责；成员增减或职责修改会自动重建预设。设置页团队编辑面板提供实时预览，与实际注册的 persona 逐字同构。
- **队长校验**：团队队长必须是队长类型角色；指向队员类型会被拒绝并提示。

### 变更

- 团队预设与运行时派发共用同一套队长判定（删除了重复实现），避免 persona 与限员规则不一致。

## [0.13.17] - 2026-11-27

### 新增

- **两个通用内置角色**：`co-team-lead`（通用队长，纯调度：拆解目标 → 选队员 → 派发 → 验收汇总）与 `co-team-member`（通用队员，示例角色：按任务书完成并交付）。二者作为参考范例，可直接选进团队，也可作为新建角色的模板；提示词不写死成员名单，成员以当前团队配置为准。

### 修复

- **`agentPresets` 未 inject 导致插件同步失败**：设置页「内置插件」报 `cannot get property "remote.agentPresets" without inject`。已在 client inject 声明 `remote.agentPresets`，并给属性访问加 try/catch 兜底。
- **团队卡片预设 id 显示错误**：内置开发团队显示 `cohub-team-dev`，实际注册为 `co-orchestrator`。已改为优先读 `team.presetId`（数据生成器与客户端两处补齐）。
- **内置开发团队队长显示成 `co-fixer`**：`co-orchestrator` 不在该团队 members 内，被 lead 校验回退到第一个成员。已改为「主代理例外」（`lead === co-orchestrator` 直接采纳），用户自建团队仍要求 lead 在成员内。

### 说明

- 本版改动均在隔离实例（独立 DSH_HOME + mobile profile）中真实验证：CoHub 代理菜单正常、双 tab 可切、18 个内置角色可见、默认预设显示为「开发团队（co-orchestrator）」、运行时日志 `registered id=co-orchestrator` / `registered id=cohub-team-writing` 正常。

## [0.13.16] - 2026-11-27

### 修复

- **设置页「CoHub 代理」菜单消失**（0.13.15 回归）：tab 切换原用 `React.useState` 在组件函数体内调用，宿主以直接函数调用方式渲染时抛 `Invalid hook call`，导致整个设置节未注册。改为 controller 闭包状态（与编辑/保存同一重渲染通道），不再依赖任何 React hook。

## [0.13.15] - 2026-11-27

### 新增

- **设置页拆分为「团队 / 角色」双 tab**：团队 tab 管团队（内置团队、自定义团队、队长与成员），角色 tab 管角色库（模板新建、工具绑定、模型配置）；两个 tab 各自保留未保存草稿。
- **通用队长 / 通用队员模板**：新建角色时可选用不绑定具体成员名单的「通用队长（纯调度）」与「通用队员（示例）」，不再把 `co-orchestrator` 当模板（它的提示词写死 12 个成员，新建会带出过期名单）。
- **团队区块显示默认预设**：顶部由「当前会话预设：未知」改为显示实际默认预设（如「默认预设：开发团队（co-orchestrator）」）。

### 修复

- **Release 正文偶发退化为 compare 链接**（0.13.14 仅 87 字符）：`git show … | awk … exit` 管道在 CHANGELOG 超过 64KB 管道缓冲时触发 SIGPIPE（退出码 141），配合 `set -euo pipefail` 使抽取被判失败并静默回退 `--generate-notes`。改为先落盘再 awk、`index()` 精确匹配版本号、抽取失败只回退不误判。

## [0.13.14] - 2026-11-27

### 修复

- **`cohub-cordis` 预设挂载失败**（Agent 预设页显示「加载失败」）：`skill-filesystem` 的 `customSkillDirs` 被解析成对象而非字符串。
- 根因两处：① mini-YAML 解析器把 `- !!js "process.getBuiltinModule('node:url')..."` 中 `node:url` 的冒号误判为 `key: value` 映射，序列项变成对象；② `!!js` 求值只支持平台布尔表达式，URL 目录表达式被原样透传。
- 修法：`- !!js <expr>` 走标量快速路径跳过映射解析；新增 URL 目录表达式求值（基于 preset 目录算绝对路径，拒绝绝对路径与 `..` 逃逸，不做代码求值）；无法识别的 `!!js` 键/项一律丢弃并告警，绝不把非字符串值交给宿主；注册前对 `customSkillDirs` 再做一次类型兜底校验。

## [0.13.13] - 2026-11-27

### 变更

- **子代理不再注册档位预设**：`cohub-subagent-readonly` / `-readonly-net` / `-write` / `-write-shell` 四个预设不再注册，Agent 预设列表里不再出现这些内部项。子代理改为继承父组合，由 spawn 后的 `tools.restrict` 按档位裁剪工具。
- **工具裁剪改为 fail-closed**：`restrict` 失败时该次派发直接失败并释放子代理，不再降级为全量工具（此前 fail-soft 会放行子代理拥有父的全部权限）。
- 保留 `cohub-cordis` 预设：它提供父组合没有的 `tool-cordis` 类工具，`restrict` 无法凭空添加，只能靠 preset 继承。

### 说明

- 升级后 Agent 预设自定义组只剩：`co-orchestrator`（开发团队）、`cohub-team-writing`（写作团队）、`cohub-cordis`。
- 若 profile patch 里仍有历史 preset 声明，请升级到 0.13.12+ 后手动清理并重启，否则会与运行时注册冲突。

## [0.13.12] - 2026-11-27

### 变更

- **预设注册统一走运行时**：停止把 preset 声明写入 profile 的 `cordis.patch.yml`，唯一来源改为插件启动时的 `ctx.agentPresets.register()`。
- 背景：patch 声明在插件之前加载，同名 id 会抢先注册，导致运行时注册无法覆盖——改名、改工具集都不会生效。本版起不再产生这份副本。
- `presets/profile-patch-presets.yml` 已废弃（保留文件仅作迁移说明）；`installPresets` 仍控制 preset 资源目录的复制。
- 升级后若 profile patch 里仍有历史 preset 声明，建议手动移除并重启（声明与运行时注册同 id 会冲突）。

## [0.13.11] - 2026-11-27

### 变更

- **`co-orchestrator` 升级为「开发团队」**：预设 id 保持不变（旧会话与默认设置继续可用），显示名改为「开发团队」，承载 12 个子代理与团队限员；不再单独注册 `cohub-team-dev`，消除两者功能重复。
- **内部预设弱化沉底**：4 个档位预设（`cohub-subagent-*`）与 `cohub-cordis` 的名称统一加「内部 ·」前缀、描述标注「内部工具集，供 cohub 编排自动选择，请勿手动选择。」、`order` 统一 900，避免与真正的团队预设混淆。

### 说明

- 本版包含 0.13.10 的全部内容（stall 告警分级、错误文本脱敏、死代码清理）。0.13.10 未对外发布（tag 仅存在于本地且已作废）。

## [0.13.10] - 2026-11-27

### 新增

- **停滞检测分档可配置**：新增 `stall.advisorySignals`（默认 `["S2","S3"]`，置空数组即退回旧行为，所有信号都直接中止）与 `stall.advisoryMaxMs`（省略时默认 `idleMs × 2`）。
- **S2/S3 降级为告警**：S2（无事件空转）与 S3（推理多不行动）不再直接中止，改为经 `logger.warn` 输出告警，含档位、静默时长与升级上限；S1（连续同类错误）与 S4（循环）保留直接中止。

### 变更

- **清理 `delegate.ts` 死代码**：移除不可达的 `"run error:"` 兜底分支与死变量 `lastRunError`。
- **错误文本脱敏**：新增 `maskSecrets`，对 `sk-*`、`Bearer *`、`api_key`/`token`/`secret`/`password` 键值与 URL 查询串值做掩码，执行顺序为「单行化 → 脱敏 → 200 字截断」。
- **收紧测试断言**：`client-runtime` 测试中的恒真断言改为真校验。

## [0.13.9] - 2026-11-26

### 变更

- **设置页移除「CoHub 代理模型」全局区块**：它按角色列出的供应商/模型/推理强度与角色详情里的「运行模型」重复，现在模型配置统一在角色详情里做。
- **子代理失败时透传真实错误详情**：新增 `describeFailureDetail` 剥掉框架错误外壳（error → errorMessage → failure → message → cause，防环、空白折行、超长截断），单发与批量两条失败出口接入。
- **批量路径记录 per-task 真实完成时刻**：避免队头阻塞把后续 task 的 `endedAt` 拉高。

## [0.13.8] - 2026-11-25

### 新增

- **内置团队**：随插件提供两套团队并注册为 Agent 预设——`cohub-team-dev`（开发团队，队长 co-orchestrator，含 12 个子代理）与 `cohub-team-writing`（写作团队，含 co-writer / co-editor / co-outliner）。
- 设置页团队区块**先列内置团队**（带「内置」徽标、成员数、队长、档位分布、预设 id），不可编辑或删除，支持「复制为我的团队」后改成员与队长。
- 内置团队同样受团队限员约束：在其预设下只能派该团队成员。

## [0.13.7] - 2026-11-25

### 新增

- **团队 = Agent 预设**：每个团队在运行时注册为一个 DSH Agent 预设（`cohub-team-<id>`），在原生「Agent 预设」选择器里选它即可开局；增删改名实时同步，无需重启。
- **团队限员**：`delegate` / `delegate_batch` 按当前会话预设判定团队，越界角色会被拒绝并列出可用成员。
- **团队队长（lead）**：团队可指定任一成员担当主代理，运行时按队长角色说明注入主代理提示词，调度纪律保留。
- **角色模板新建**：新建角色可先选 16 个内置角色（含通用编排主代理 `co-orchestrator`）作为模板，自动填充名称/描述/提示词/工具。
- **角色自由绑定工具**：按分组勾选具体工具，档位降化为快捷组合；每角色独立工具集。
- **角色模型路由 UI**：可单独为角色指定供应商/模型/推理强度/最大输出（写入 `Config.skills`），内置角色也可配。
- **团队预设 id 可手填**，避免中文团队名折叠为 `cohub-team-team`。

### 修复

- 团队预设原先只增不减、改名不同步（释放路径在真实宿主返回对象形态句柄时失效）；现在删除/改名都会正确注销与重建，并增加 `[cohub/team-preset]` 日志。

## [0.13.6] - 2026-11-25

### 变更

- **预置（agent preset）改为运行时注册**：插件在 `apply()` 内直接 `ctx.agentPresets.register()`，注册后立即挂载、当场可用；新增或调整档位 preset 不再依赖「写进 profile patch 等下次启动加载」。
- 保留 profile patch 写入逻辑作为兼容备用（由 `installPresets` 控制），运行时注册失败时自动回退。

### 修复

- 修复 `cohub-subagent-write-shell` / `cohub-subagent-readonly-net` 报 `Unknown agent preset` 的问题——根因是声明由插件启动时写入 patch，而 patch 的加载早于插件启动。
- `!!js` 平台门控表达式按当前进程安全求值（不使用 eval），避免把 `disabled: 'process.platform === "win32"'` 这种非空字符串当 truthy 而误禁工具。

## [0.13.5] - 2026-11-25

### 新增

- **团队组装**：`Config.teams`（团队容器，含 id/name/description/members）+ `Config.activeTeam`（当前团队）。设置当前团队后，`delegate` / `delegate_batch` 只允许派该团队成员，越界会明确报错并列出可用角色。
- **角色详情**：设置页可展开查看每个角色的工具档位、brief 提示词、**完整技能正文**、以及绑定工具清单（中文名 + 平台门控 + 插件名）。
- **团队视图**：设置页重构为「团队 + 角色库」双区块；团队卡片显示成员档位分布（如 `rw-shell ×1、ro ×2`）。

### 修复

- 角色卡片标题不显示角色名、一律显示「未命名角色」（原实现只判空串，`undefined` / 纯空格被误判为有名字）。
- 角色目录数据改为构建期生成 + 构建时拼接，避免 87KB 数据污染客户端源码。

## [0.13.4] - 2026-11-25

### 新增

- **用户自定义团队（自定义子代理角色）**：`Config.customRoles` 支持在设置页自行增删改角色（名称/职责/提示词/工具档位），保存后约 1 秒热生效，无需重启。
- **工具档位**：`ro` / `ro-net` / `rw` / `rw-shell` / `cordis` 五档，映射到独立 preset；新增 `cohub-subagent-readonly-net` 与 `cohub-subagent-write-shell` 两个档位 preset。
- **预置写作组**：新增 `co-writer` / `co-editor` / `co-outliner` 三个内置角色（内置角色达 16 个）。
- **设置页「自定义团队」编辑器**：列表 / 新增 / 编辑 / 删除 / 前端校验（kebab-case、内置重名、非空）。

### 变更

- **派发层按档位决定工具与 preset**：内置角色行为逐字不变（有 13 角色向后兼容对比断言）。
- **preset 声明自动写入**：安装/升级时幂等写入 profile patch，冲突时保留用户版本并告警。
- **可观测**：自定义角色注册/注销/跳过增加 console 日志。

## [0.13.3] - 2026-11-24

### 变更

- **结果预算：取消 co-planner 的 1500 字符硬上限**——方案正文不再被中段截断（co-planner 跑在只读 preset，无法自行落盘，硬压只会丢信息）。
- **取消子代理字数自我压缩契约**：explorer / fixer / orchestrator 不再要求输出 ≤3000 字符；超长由宿主自动落盘并返回 locator，主代理直接回读。
- **调整 spill 使用指引**：全文完整保存在 locator 文件，主代理需要明细时直接 read。

## [0.13.2] - 2026-11-24

### 变更

- **orchestrator 技能：delegate_batch 增加「skill 首键」构造约束**：每个 task 按 `skill` → `id` → `prompt` 顺序写，闭合前默数三键，防止长 prompt 挤掉必填键导致整批校验失败。

## [0.13.1] - 2026-11-17

### 修复

- **模型路由的三处静默降级现在会在返回文本里明确提示**：`provider` 未注册、未配 `model`（回退到目录首个）、推理强度不被模型支持——这三种情况此前只落 `logger`，调用方只看到「跑出来的模型和配的不一样」，无从判断是配置没写到还是被静默改写。现新增可选 `onDegrade` 回调，`delegate` 与 `delegate_batch` 两处调用点均已接入（batch **按 task 隔离**，一条降级只归到出问题的那一项，不牵连同批其它 task），每条降级说明写明**配置值、实际生效值、可用清单**：provider 未注册 → 说明该 skill 的 provider/model 全部未生效、子代理继承父会话模型，并列出当前可用的 provider；未配 model → 说明已回退到哪个模型；推理强度不被模型支持 → 说明该强度已丢弃、按模型默认档执行，并列出模型支持的档位。新增 `test/route-degrade.ts`（35 条断言）覆盖三处降级与「默认零噪音」路径，`test:all` 由 26 项增至 27 项。对使用者的影响：模型没按配置生效时，返回文本直接给出原因与可选项，不必再翻日志反推。**未触发降级时无任何提示，默认行为不变**——`onDegrade` 缺省时返回值、日志与返回文本与 0.13.0 逐字节一致。**已知未覆盖**：provider 目录本身不可读、模型完全不暴露强度档位这两种情况仍只有日志。

## [0.13.0] - 2026-11-17

### 新增

- **派发前双写契约自检与 `TypeError` 归因**：新增 `src/contract-probe.ts`。子代理 spawn 之前先在本地校验「双写契约」是否成立——`parent` / `prompt` 须同时写在 `spec` 顶层与 `spec.request`（两代宿主各自只读其中一层），缺字段当场给出可读错误，而不是等宿主在启动阶段抛裸 `TypeError`；若宿主仍先行抛错，则把症状翻译成四段式归因（契约缺失 / 宿主版本漂移 / 插件侧读取位置 / 未知），并完整保留原始 message 不吞栈。该模块**不发起任何探测式调用、不真 spawn**，纯本地静态校验。对使用者的影响：宿主契约再迁移时，失败信息直接指出是哪一段契约没对上，不必再从 `Cannot read properties of undefined (reading 'id')` 反推。**默认常开**：属派发前本地自检、无独立开关，也不产生额外宿主动作与调用。
- **任务粒度自检运行时化**：新增 `src/granularity.ts`，把技能里「单包粒度上限」的提示词自律落成可执行校验：`delegate_batch` 的每个 task 可选传 `scope: { demands?, domains? }`，当可独立判定诉求 >3 或模块域 >2 时，**该 task 单独**落 error 并回传拆分建议（点名超了哪一项、按上限算需拆成几包），同批其它 task 照常执行、不受牵连；非法值（`NaN` / 负数 / 非整数 / 空串域名）按「未声明」处理，不误伤。对使用者的影响：把多件事塞进一个包会在派发前被拦下并给出拆分方案，而不是让子代理在一轮里做多个决策、失败后无法归因。**默认不校验**：不传 `scope` 时行为与旧版完全一致，需在 `cordis.patch.yml` 的 `cohub.skills` 项里显式传 `scope` 才生效。
- **task 级进度事件与时间线**：`delegate_batch` 的每个结果条目新增 `startedAt` / `endedAt` / `durationMs` / `runId`，并新增顶层可选 `events` 数组承载同一批 task 级事件；返回文本新增「## task 时间线」段，**排在预算裁剪之后**（先裁剪后渲染，时间线不会被预算裁掉）。`startedAt` 缺失时整组时间字段一并省略，旧调用与测试桩行为零变化。对使用者的影响：批量委派的时间分布可读，长尾 task 与「名为并行实为串行」一眼可见；程序化调用方从 `events` 取结构化事件，无需解析文本。**默认常开**：纯增量字段与新增段落，不改任何既有字段语义。
- **角色级输出契约**：新增 `src/output-contract.ts`，为 12 个角色各定义一份输出 JSON Schema 子集，分 `off` / `lite` / `strict` 三档：`lite` 注入契约段 + 校验，违约只标记不改写；`strict` 在此基础上对违约重写一次，且**仅当结果 <8000 字符才重试**（避免把长输出整段再喂一遍）。对使用者的影响：需要结构化回收结论时可按路由逐条打开，收到的子代理结果可校验、格式稳定；默认档位不动，无契约的旧用法不受影响。**默认 `off`**（不注入、不校验、不重写）：需在 `cordis.patch.yml` 的 `cohub.skills` 项里为该路由配 `outputContract: lite|strict` 才生效；非法值一律归一到 `off`。

> 上述四项中，粒度自检与输出契约为**默认关闭、需显式配置**：在 `cordis.patch.yml` 的 `cohub.skills` 项里配 `outputContract: lite|strict`，或在调用 `delegate_batch` 时给 task 传 `scope`，对应能力才开始介入；不配置则运行时行为与 0.12.1 保持一致。派发前契约自检与 task 时间线为常开的增量能力，无开关。

### 变更

- **测试门禁扩容**：新增 4 个测试文件（`test/contract-probe.ts` / `test/granularity.ts` / `test/output-contract.ts` / `test/batch-events.ts`）共 262 条断言，`test:all` 由 22 项增至 26 项并全绿；新增 `makeSubagentReceipt` 工厂统一子代理回执桩，替换各测试文件里散落的裸对象构造。对使用者的影响：四项新能力的行为都有回归覆盖，其中「默认 off 时 prompt 与旧版逐字节一致」这一条被单独断言守护，后续改动破坏默认档静默性会被门禁直接挡下，不会悄悄改变既有编排结果。

## [0.12.1] - 2026-11-17

### 修复

- **委派工具在 DSH `0.2.2-rc.3` 上直接抛 `TypeError: Cannot read properties of undefined (reading 'id')`**：宿主 `startActivation` 契约在 0.2.2-rc 系列发生迁移，`parent` 由 `request.parent` 迁到 `spec` 顶层。`delegate` / `delegate_batch` 仍按旧位置读取，拿到的 `parent` 为 `undefined`，子代理启动阶段即崩，整次委派失败。现改为**顶层 + `request` 双写**：在 `spec.parent` 总写，且当宿主仍携带旧字段时保持 `request.parent` 同步，同一份代码在 `0.2.2-rc.1` 与 `0.2.2-rc.3` 上都能正常启动子代理。对使用者的影响：在 `0.2.2-rc.3` 宿主上委派不再一调用就崩，升级宿主无需降级插件。
- **`delegate_batch` 把派发前异常静默吞成「0/N 完成 0.0s」**：整批在派发前就失败时（上述 `startActivation` 抛错、参数或预设装配异常等），返回摘要只报零完成与 `0.0s`，错误本身被丢弃，调用方无从判断是「全部失败」还是「压根没派出去」。现改为把该异常落成一条带原始错误信息的 error 结果条目回显，摘要与实际失败一一对应。对使用者的影响：批量委派失败时能直接看到原因，不需要再去翻日志反推。

### 变更

- **测试类型债清零并纳入门禁主链**：`test/` 的 TypeScript 类型错误由 141 个清零到 0——新增 `test/types/test-stubs.ts` 统一桩工厂（`ToolRunContext` / `SessionId` / `SessionHeader` / `SubagentRun` / `StubFileSystem`），7 个既有测试文件改用工厂，并删掉宿主已不再提供的 `persona` / `toolFilter` 字段；新增 `test:all` 聚合入口。`typecheck:test` 的 `include` 由「只枚举迁移涉及的 7 个文件」扩到 `test/` 全量，以 `allowJs` + `checkJs: false` 处理按设计从构建产物加载的 `../lib/index.js`；`bun run typecheck` 主链由 `src && 0.2` 扩为 `src && 0.2 && test`。对使用者的影响：测试代码与 `src` 同受类型门禁覆盖，契约迁移类回归在类型检查阶段即暴露，不必等到运行期；合并前跑 `typecheck` 即覆盖全链。

## [0.12.0] - 2026-11-06

### 新增

- **委派粒度对称约束（单包粒度上限）**：`skills/orchestrator.md` 与 `skills/planner.md` 同步补入「单包粒度上限」——可独立判定的诉求 ≤3 个、涉及模块或子系统域 ≤2 个、跨模块交叉比对与多条件合成判定一律禁止入包；派发前的任务书须填写「粒度自检」行，写明诉求数、域数与是否含交叉比对，缺填即视为派发前检查未完成。对使用者的影响：子代理拿到的包不再需要跨多个域做合成判断，超限时在派发前被拆开，而不是在子代理里半途折戟。
- **拆分维度优先级与跨包汇总归属**：明确以「按证据集聚类」为默认拆分维度（同一组证据、同一文件集合的诉求归入同一包），**禁止按文件数拆分**；跨包得到的结论统一由编排者汇总，不要求任何单个子代理掌握其他包的结果。对使用者的影响：切分方式从「凑够数量」变为「跟着证据走」，重复读取与结论拼接的歧义同时减少。
- **对称违规声明**：拆分不足（包内超出粒度上限）与拆分过度（同批文件被多个包重复读取）明确并列为同类违规，两者都须在派发前自检中发现并修正。

### 变更

- **`maxParallelBatch` 默认值由 3 提升到 5**：`src/index.ts` 的 schema 默认值、`delegate_batch` / `delegate` 的兜底值与工具描述、内置 presets、README 示例已同步。对使用者的影响：同一批可并行的子代理更多，长链编排墙钟时间下降；并发压力相应上升，需要收紧时可在 `schedule.maxParallelBatch` 显式配置。
- **信息收集口径改为「包数 = 证据集数」**：原「总子任务 ≤3」的一刀切上限取消，改按证据集聚类后的包数决定；T2 分档允许在证据集 >2 时突破「≤2 个 explorer」的限制。对使用者的影响：证据天然分散的大任务不再被迫压成 3 个子任务，探索覆盖面完整。
- **并行度建议区间由「每批 2-3」调整为「每批 3-5」**：与新的默认值及包数口径对齐。

## [0.11.1] - 2026-11-06

### 修复

- **移除 preset 中已废弃的 `@deepseek-ai/dsh-tool-subagent-control/list-agents` 挂载行**：该子路径导出在 0.2.2-rc 已删除，preset 继续挂载会导致宿主加载报错；`list_agents` 工具由主插件 `tool-subagent-control` 自动注册，无需单独挂载。受影响的 preset：`co-orchestrator`、`cohub-cordis`。

### 变更

- **最低支持宿主版本抬升至 DSH `0.2.2-rc.1`**：`@deepseek-ai/dsh-*` 的 peer range 由 `^0.2.0-rc.2` 改为 `^0.2.2-rc.1`，devDependencies 精确固定 `0.2.2-rc.1`。改用 `^0.2.2-rc.1` 而非沿用 `^0.2.0-rc.2` 是必需的：`^0.2.0-rc.2` 按 npm 的 prerelease 元组规则只匹配 `0.2.0-*`，匹配不到 `0.2.2-rc.1`；新区间仍以 `0.2.2-rc.1` 为下限，低于它一律拒绝。`@deepseek-ai/cordis` peer `^4.0.1` 与 `@deepseek-ai/schemastery` peer `^3.18.4` **保持不变**（区间已覆盖宿主内置的 cordis 4.1.0 与 schemastery 3.19.0，且两者非 prerelease，不存在元组匹配问题）。对使用者的影响：**行为不兼容变更**——宿主低于 `0.2.2-rc.1` 时将因 peer 冲突无法安装，需先升级 DSH。

### 文档

- **README 依赖表 schemastery peer 修正**：兼容性一节原写 `schemastery` peer `^3.18.1`，与 `package.json` 实际的 `^3.18.4` 不符，现已对齐。
- **README 前置条件同步至 `0.2.2-rc.1`**：原文写「宿主 DSH ≥ `0.2.0-rc.2`」，与新的 peer range 自相矛盾，已改写为 `^0.2.2-rc.1`；同时补明该版本为 prerelease（dist-tag `next`）以及宿主自身要求 Node ≥ 24.9.0，并说明 per-child `agentPreset` 所需的 `0.2.1` 已被新下限涵盖。
- **组合创作技能的 workflow 示例修正**：`presets/cohub-cordis/skills/editing-cordis-compositions/SKILL.md` 中的示例原写 `dsh-workflow-worker-thread`，该名称在宿主运行时不提供，已改为实测存在的 `dsh-workflow-ptc`。
- **技能补充 preset 布局形态与并发写风险说明**：`skills/cordis.md` 注明 `~/.dsh/.agent-presets/<id>/agent.cordis.yml` 属目录式 preset 布局，新版宿主另支持 `dsh-agent-preset` 声明行，动手前须先确认目标 preset 是哪种形态；`skills/orchestrator.md` 把 `~/.dsh/.agent-presets/**` 列入需要标注并发风险的配置类文件（cohub 自身会重装、宿主亦可能回写），并要求改完复查全量 diff 而非只看目标行。

## [0.11.0] - 2026-11-04

### 修复

- **停滞检测不再误杀慢思考子代理**：S2「无结果空转」原先以「距上次工具结果」计时，且完全忽略 `text-delta` 与长命令执行期，导致「先读上下文再写长方案」的规划类任务与带构建验证的任务被结构性中断（实测空转 188s–957s 后被 abort）。现将 tool/call、tool/result、reasoning-delta、text-delta 四类事件统一刷新活动时钟，S2 改为只判「最近任意活动」。对使用者的影响：长时间思考或执行长命令的子代理不再被误判中止。
- **`volatileSchema` 返回类型失真**：原签名标注返回 `T`，抹掉了 `.volatile()` 产物的 `Volatile<T>` 信息，导致 `typecheck:0.2` 的契约夹具报 4 条 TS2741（运行时一直正确）。现改为推导 `.volatile()` 产物类型。对使用者的影响：类型检查恢复全绿，无运行时行为变化。

### 变更

- **`delegate_batch` 增加 skill 白名单校验**：原先拼错 skill 名（如 `analyze`）会被静默降级为 `co-fixer`，且返回标签不带任何兜底标记，调用方无从察觉。现改为：非空但无效的 skill 名使该 task 单独返回 error 并列出全部合法值，同批其它 task 不受影响；空串/缺失仍保留原兜底行为。对使用者的影响：**行为不兼容变更**——拼错 skill 名将明确报错而非静默执行。
- **`delegate_batch` 参数描述补全**：`tasks` 与 `skill` 的 description 现明确写出「每项仅接受 id/skill/prompt 三个字段」及 13 个合法 skill 值。对使用者的影响：调用方在调用前即可看到正确形态，减少因字段名拼写错误导致的整批校验失败。

### 文档

- **orchestrator 技能新增「通道前置检查（bootstrap 检查）」**：当待修对象与执行工具是同一套基础设施时，先派极小探针验证通道可用，连续 2 次基础设施类中止即停手止血而非继续委派；并记录「raced abort（result 未结算）不代表子代理未执行，须用 git status/diff 核对落盘副作用」。

## [0.10.5] - 2026-11-02

### 修复

- **前台委派中止后仍卡在等待**：`delegate` 原先直接 `await run.result`，用户点停止后即便中止信号已触发，调用方仍要等子代理自己停下来才返回，表现为「点了停止没反应」。现在把 `run.result` 与 abort 竞速，中止时先释放（abort）子代理、再返回中止结果。对使用者的影响：停止立即生效，不再有数秒到数十秒的等待。
- **主代理已停、后台子代理还在跑**：后台委派的取消控制器此前没有绑定父轮次的 `exec.signal`，父轮被中止后后台子代理成孤儿继续消耗。现在 `cancelAc` 绑定父轮信号，父轮停止即连带杀掉后台子代理。
- **无信号时静默免疫中止**：原实现会造一个永不 abort 的哑 signal 作为兜底，等价于让该次委派彻底无法被中止，且无任何提示。现移除该兜底，无 signal 时改为打印告警，让「为什么停不下来」变得可查。
- **中止被误记为失败**：中止归因判断漏了 `outerSignal?.aborted`，经由外层信号触发的中止会被当成普通失败记入结果与日志，误导排查。现已补判。
- **`delegate_batch` 同类问题**：同步补齐前台竞速收回、幂等 `dispose`（并显式吃掉 `dispose` 的 rejection，避免未处理拒绝）、超时文案改报实际耗时（此前报的是配置上限而非真实等待时长）。

  > 保留既有契约：入口前已中止的 signal 仍会 spawn 并原样转发，由子代理侧结算，不做短路——这样中止的判定与回收责任始终留在子代理一侧，避免入口处提前返回与子代理真实状态不一致。

## [0.10.4] - 2026-10-30

### 修复

- **委派给未知 skill 名会继承 orchestrator 全量工具面**：`delegate` 传入无法识别的 skill 名时，兜底逻辑退回 orchestrator preset，子代理因此在只该写文档或改代码的场景里拿到了编排者的全部工具。现在兜底收窄为 write preset，并把兜底原因写进返回文本。对使用者的影响：skill 名拼错不会再把超出所需的权限交给子代理，且从返回结果就能看出发生了降级。
- **降级提示中回显的 skill 名会破坏提示结构**：skill 名是调用方自由填写的字符串，带换行、超长内容或半角方括号时会撑破提示的单行形态与 `[...]` 结构。现在回显前统一归一：只取首行、连续空白压成单个空格、截断到 80 字符、半角方括号转全角。
- **`delegate_batch` 降级提示中回显的 taskId 会破坏提示结构**：原因同上（换行／半角方括号／超长），现同样走归一，上限 40 字符；`task.id` 的原始值在结果映射等处不受影响。

### 变更

- **无法判定委派深度时改为按兼容策略放行**：深度守卫在三处候选（`header.delegationDepth`、`options.subagentDepth`、`session.delegationDepth`）全部缺失或非法、且 `header.origin` 非 subagent 时，曾改为 fail-closed 直接拒绝，实测宿主元数据缺口会连带瘫痪整条编排链，故回滚为 fail-open：warn 后放行。同时保留诊断 warn，打印四个候选的原始值与 `typeof`，便于区分「元数据缺失」与「类型写错（如字符串 `"0"`）」；拒绝文案也补了对应提示。`depth=0` 放行、`depth>=1` 拒绝、`origin` 为 subagent 时兜底为 1 仍拒绝这三条不变。

## [0.10.3] - 2026-10-28

### 变更

- **`/cohub-review` 改为阻塞式执行，跑完直接返回结果**：此前命令立即返回「正在生成报告…」后转入后台，分析完成或失败都不会再通知，用户只能自己去报告目录翻找。现在 handler 会等待分析结束再返回，结果文本直接包含报告路径、结论条数与分类分布、子会话覆盖情况与耗时；失败时返回错误详情与错误日志路径而不是静默失败。对使用者的影响：命令会占用几十秒才返回（实测期间不影响会话内发消息、不阻塞其他操作、无网关超时），换来的是跑完立刻知道结果落在哪、有没有成功。
- **`--no-llm` 仍为秒级返回**：只做统计不调模型的路径不受影响。

### 修复

- **取消分析会产出残缺报告并报成功**：读根会话、发现子会话、读取子会话这几步都有「失败就地降级」的异常处理，会把取消信号产生的 AbortError 当作普通读取失败吞掉，继续用残缺数据生成报告，最后返回成功。对使用者的影响：现在取消会真正中断并返回失败状态，不再产生看起来正常、实际缺数据的报告。
- **外部取消信号未被接入**：命令的取消信号此前没有传入分析链路，只有内部的 60 秒超时会生效。现在两者合并，任一触发都会中断，且监听器在结束时清理。

## [0.10.2] - 2026-10-28

### 修复

- **复盘报告会静默丢弃超量的子会话，却声称覆盖完整**：发现子会话时存在 50 个的硬上限，超出部分直接丢弃，且不写进缺口列表、也不影响「覆盖完整」的结论。实测某个 32 轮的会话产生了 109 个子会话，报告只分析了前 50 个（漏掉 54%），却仍显示为完整覆盖。同时取样顺序按遍历序（早期先取），导致近期的修复与交付会话反而被挤掉。现在改为全量收集后按创建时间倒序取样，并在报告首页明确显示「已分析 N / 共 M 个子会话」。对使用者的影响：**报告里的会话数会比以前大**（以前是被截断后的数字），且会如实标出取样比例；此前基于旧报告得出的「某会话消耗不大」之类结论可能低估，建议重新生成。
- **读取失败的子会话未计入不完整**：原先只有取样截断才算不完整，若取样范围内有子会话读取失败（如文件损坏、持久化校验不通过），报告仍会宣称「全部 N 个子会话」已覆盖。现改为按「实际分析数 < 血缘总数」判定，两种情况都会如实标注。
- **根会话可能被重复计入子会话数**：真实数据中根会话 id 带 `session-` 前缀而子会话为裸 uuid，原先按原始字符串比较无法识别同一个会话，导致血缘总数多算一个。现引入 id 归一化比较。
- **删除从未生效的子会话查询退化路径**：该路径的调用签名与宿主接口不符（传对象而接口要求数组），每次触发都落进异常分支，从未产出过结果；且其单次调用成本等同于一次全量会话列举，保留反而会在修好签名后变成性能隐患。
- **血缘遍历存在深度 8 的隐性截断**：原实现超过 8 层即静默停止，深层子会话会被无声丢弃。现改为 64 层（仅防栈溢出），并在计数上如实反映。

### 变更

- **`coverage` 新增会话集合覆盖字段**：`lineageTotal`（子会话血缘总数）、`sessionsAnalyzed`（实际分析数）、`sessionsTruncated`（是否不完整）、`samplingNote`（取样规则）。四个字段均为可选，`schemaVersion` 保持 1。对使用者的影响：报告首页与索引都能直接看到覆盖比例；旧报告没有这些字段时显示「未知」，不再暗示完整覆盖。
- **拆分「事件流完整性」与「会话集合覆盖」两个维度**：原先的「采集完整性：complete（所有目标会话已读至末尾）」把两件事混为一谈。现在分别显示，两者可同时成立（例如事件流完整、但子会话有取样截断）。
- **报告新增快照边界提示**：覆盖范围章节顶部明确「根会话截至 seq N，此后的 turn 与委派需重新生成报告」。

## [0.10.1] - 2026-10-27

### 新增

- **复盘报告写入项目内**：执行 `/cohub-review` 后，除原有位置外额外写一份 Markdown 到 `<项目根>/.cohub/reviews/report-<时间戳>.md`，并在该目录自动创建 `.gitignore`（内容 `*`）使其被 git 忽略，无需改动你自己的 `.gitignore`。对使用者的影响：报告就在项目里，不用再去 `~/.dsh` 下按哈希目录翻找，也便于在新会话里直接把这份文档交给 agent 分析。
- **复盘报告全局索引**：`~/.dsh/cohub/reviews/` 下新增 `index.json`（机器读）与 `INDEX.md`（人读），记录每个项目的 cwd、项目名、最近报告的状态/findings 数/会话数与三份报告路径，按最近时间倒序。对使用者的影响：目录名是 cwd 的 sha256 前 16 位、无法辨认项目的问题得到解决，一眼能看到所有项目的复盘情况；索引损坏时会隔离为 `.corrupt` 后重建，失败的报告（`error-*.json`）也会出现在索引里。
- **复盘 findings 增加严重程度分级**：`kind` 表类型、`severity` 表严重程度，仅 `issue` 类型必需（`low`/`medium`/`high`），其它类型不输出。issue 在发现区内按严重度降序排列，并在区块开头显示「问题分布：high X / medium Y / low Z」。对使用者的影响：面对十几条发现时能先看高严重度的问题；判据明确写入分析提示词（high 含任务失败/数据丢失/单轮 200 倍以上 token 比例等）。

### 变更

- **分析提示词输出预算提高**：生成复盘分析时 `maxTokens` 由 2000 提高到 5000。对使用者的影响：会话较多时不再因输出被截断导致结论整体丢失。

### 修复

- **0.10.0 发布内容不完整，请升级**：`0.10.0` 的 git tag 指向的提交早于本版本多项改动，导致 npm 上的 `0.10.0` 实际只含委派静默降级相关的 todo 改动，**缺少**本应一同发布的会话复盘能力增强、报告容错与 finding 分级。对使用者的影响：安装过 `0.10.0` 的请升级到 `0.10.1`，否则 `/cohub-review` 不会把报告写到项目内、没有全局索引、findings 也没有严重程度分级。
- **复盘分析输出被截断时结论全丢**：原解析用「最后一个 `]`」定位 JSON 数组，一旦模型输出被截断就找不到结尾、直接返回空，未报错也未保存。现改为括号配对扫描并支持剥除 Markdown 围栏、修复尾随逗号，截断时逐个抢救完整对象并标记 `interrupted`。
- **复盘分析失败原因不可见**：新增 `analysis.rawOutput`（前 2000 字）与 `rawOutputLength` 诊断字段，并在 Markdown 的「分析状态」与「限制说明」两处渲染。对使用者的影响：分析失败时能直接看到模型原始输出，不必再去翻日志。
- **根会话判定为单跳**：`resolveRootSessionId` 原先只上溯一层，出现多层委派时会把孙会话挂到中间层。现改为沿 `parentSession` 逐级上溯至根。

## [0.10.0] - 2026-10-27

### 新增

- **turn-stopping 收尾闸门（`src/todo-gate.ts`）**：监听官方 `agent/turn-stopping` 事件（`@mode serial` 且被 await），在「本可以关闭」的轮次边界前读 `sessionProjections` 的 `todo` 投影，若仍有 `in_progress` 项，就用 `agent.steer()` 投递一条动作指令，让状态机重读 inbox 再走一步，逼模型把状态回写，而不是留下面板与实际不符的 `in_progress`。文案给出三个明确出口（已完成→`completed`／确需继续→保持并立刻做完／等外部条件→降级 `pending` 并写明在等什么）。对使用者的影响：委派链跑完后，编排者的 `todo` 面板不再可能停在「进行中」——turn 关不掉，除非每项都有交代。
- **闸门的三道防噪硬约束**：① 子会话隔离（`session.header.parentSession` 非空直接 return），否则 `delegate` / `delegate_batch` 场景下每个子代理 turn 关闭都被催，会成倍放大成噪音风暴；② 每 session 硬上限 2 次（`WeakMap` 计数，对齐 `todo-nudge.ts` 的口径）；③ `in_progress` 内容指纹去重（`pickInProgress` + `fingerprintOf` 排序快照），指纹不变就不催，同一 turn 内重复 emit 与同状态反复关闭都被吸收。
- **闸门全程 fail-soft + 可撤销**：`steer` 前先扣额度（抛错也已记账，不会无限重试）、同步函数不 await 网络/LLM、不看返回值、整体 `try/catch` 吞错；注册包在 `ctx.effect(() => registerTodoGate(ctx))` 内，返回的 `off` 自身也吞错，插件卸载时自动摘监听。另有 kill switch `COHUB_TODO_GATE=0` 可整体禁用。
- **单测 `test/todo-gate.ts`（270 行）与 `test/todo-nudge.ts`（173 行）**：独立运行不连真宿主，覆盖纯函数契约、指纹去重、无 `in_progress` 时不催、内容变化后的第二次触发与上限截断、子会话隔离、`steer` 抛错时额度已扣、kill switch 生效与恢复。

### 说明

- 承接 0.9.2 的 `todo` 闭环：0.9.2 已提供「编排流程写入 `todo` 状态维护纪律」（`skills/orchestrator.md`，派发前置 `in_progress`、验收通过立即 `completed`、收尾对账）与「委派返回后自动注入 `todo` 回写提醒」（`src/todo-nudge.ts`），本版补上最后一环——turn 关闭前若仍漏写，由闸门强制回写。
- 本版为纯增量：不新增配置项，不改既有默认行为；`COHUB_TODO_GATE=0` 即可退回 0.9.2 的观感。

### 修复

- **`/cohub-review` 异常时静默零产物**：生成报告链路的首步会话读取是唯一没有异常保护的调用，一旦宿主 `readSession` 抛错（如分析期间会话仍在写入导致 replay 校验失败），异常会被 fire-and-forget 的 catch 吞成一条不落盘的 warn，用户只看到「正在生成报告」却什么都拿不到。现在改为三层兜底：会话读取失败降级为空事件并让报告照常落盘（自带「采集不完整」标记）、任何未捕获异常写 `error-<时间戳>.json`、错误同时追加到 `_errors.log`。对使用者的影响：即使遇到异常也能拿到可诊断的产物，不再出现「提示成功但磁盘空白」。
- **复盘分析全链路无超时**：此前 `readSession` 与 LLM 调用均无时限，而子会话查找会列举该工作目录下的全部历史会话（实测某项目 690 个），可能长时间挂起。现加 60 秒总超时，并改用手父会话过滤的 BFS 查找，避免全量列举。
- **复盘报告与采集统计目录不同源**：报告曾按根会话写盘、`stats.json` 按发起会话写盘，同一会话会出现两种目录，导致「以为没产出」的误判。现统一按发起会话归档，报告内容中的 `rootSessionId` 语义不变。

## [0.9.2] - 2026-10-27

### 修复

- **裸装时 `schemastery` 旧版缺 `volatile` 导致整个插件导入失败**：`peerDependencies` 里 `@deepseek-ai/schemastery` 的下限原本是 `^3.18.1`，而 `Schema.prototype.volatile` 自 **3.18.4** 才提供；更关键的是它同时被登记在 `peerDependenciesMeta.optional`，npm 既不会自动安装也不做版本校验，于是解析到 3.18.1～3.18.3 时，`src/index.ts` 里 6 处 `.volatile()` 在**模块顶层求值**就抛 `TypeError`，插件连加载都进不去。现把下限提到 `^3.18.4`。对使用者的影响：`npm install dsh-cohub` 的裸装场景不再因为一个次版本差就整包导入失败。
- **`schemastery` 从 `peerDependenciesMeta` 移除，改为必需 peer**：此前标 `optional: true` 意味着「宿主没装也不报错」，实际后果是缺失/过旧都被静默放过，问题延迟到运行期才以 `TypeError` 形式爆出来。对使用者的影响：依赖不对时在安装阶段就能被发现，而不是等插件加载时才崩。
- **新增 `volatileSchema()` 包装 6 处 `.volatile()` 调用**：`skills` / `delegateRetry` / `schedule` / `resultBudget` / `delegateBackground` / `delegateSubagentPreset` 统一经该 helper 标记——旧版 `schemastery` 环境下降级为**普通配置字段**（失去热更新投影，但功能可用），而不是在模块顶层直接抛错。对使用者的影响：即便宿主锁死在旧版 `schemastery`，插件也能正常加载并工作，只是这几个字段不再享受设置页热更新。

### 新增

- **委派返回后自动注入 `todo` 回写提醒（`src/todo-nudge.ts`）**：`delegate` 与 `delegate_batch` 拿到结果后，经官方 `ToolRunContext.deferContext()` 把一条 plugin-sourced user 上下文挂到本次工具结果之后（`tool/result` 落盘才追加，不抢正文位置），正文是一条可立即执行的动作指令「立刻 `todo_write` 回写对应项状态」。同会话最多注入 2 次（`WeakMap` 按 `exec.agent` 计数），后台 job 分支不注入（那里任务只是排队，提醒语义不成立）。全程 fail-soft：宿主没有 `deferContext` 或构造被拒即静默跳过，绝不影响委派结果。对使用者的影响：子代理做完后，编排者的 `todo` 面板不再长期停在「进行中」——提醒会跟着委派结果一起到达，最多两次，不刷屏。
- **编排流程写入 `todo` 状态维护纪律（`skills/orchestrator.md`）**：明确「状态维护归父代理」（派发前置 `in_progress`、未开始项保持 `pending`，子代理不碰面板）、「单项完成立即回写」（每项验收通过即标 `completed`，同批可合并但必须在下一批派发前写回）、「收尾对账硬性要求」（最终回复前再调一次 `todo_write`，不得遗留任何 `in_progress`）。对使用者的影响：编排过程的状态面板与实际进度一致，不再出现「活干完了面板还亮着」的错觉。

## [0.9.1] - 2026-10-27

### 修复

- **复盘分析输出被截断时 findings 全丢**：`/cohub-review` 的分析阶段 `maxTokens` 只有 2000，而 13 个会话的统计摘要本身就占掉大半预算，模型刚开头就被硬截断；更糟的是解析器用 `lastIndexOf("]")` 定位数组结尾，截断的输出里根本不存在 `]`，于是直接返回 `null`。对使用者的影响：此前跑十几轮会话的复盘，报告恒定 `status=failed` + 0 条结论，看起来像「本次会话没有值得复盘之处」，实际是分析结果被整段丢弃；现在同一份真实数据（13 会话）能稳定产出 12 条全带锚点的 findings。
- **`extractJsonArray` 改为括号配对扫描**：不再依赖「输出完整」这个前提，改为剥掉 Markdown 围栏（` ```json `）后逐字符做括号配对扫描，并在遇到截断时抢救已闭合的完整对象；`maxTokens` 同步从 2000 提到 5000，给统计摘要留出足够输出预算。对使用者的影响：模型带围栏或长尾截断都不再导致解析直接失败。
- **截断但救出完整对象时标记 `interrupted` 而非 `completed`**：此前只要没抛错就记 `completed`，用户无法区分「模型确实只找到这些结论」与「输出被截断、后面的结论没写出来」。对使用者的影响：报告状态如实反映分析是否完整，遇到 `interrupted` 就知道结论可能不全、值得重跑。
- **`analysis` 新增 `rawOutput` / `rawOutputLength` 诊断字段**：仅在状态非 `completed` 时写入，Markdown 侧同步渲染「模型原始输出：全长 N 字、留档前 M 字」。此前分析失败只留一句 `error`，无从判断是「被 maxTokens 截断」还是「模型格式跑偏」。对使用者的影响：出问题时不用翻日志，报告里直接能看出原始输出长什么样。
- **`resolveRootSessionId` 改为沿 `parentSession` 逐级上溯**：原实现只跳一跳，遇到「子代理的子代理」（孙会话）就把祖会话当成根，导致复盘归属错位、统计落不到真正的主会话上。对使用者的影响：多层委派的会话复盘现在能正确归到根会话。

## [0.9.0] - 2026-10-27

### 新增

- **`/cohub-review` 会话复盘命令**：在任意会话执行即可生成可追溯的复盘报告，命令经宿主 commands 通道执行、零 turn 不经模型，输入框立即返回产物路径、分析在后台完成。采用「A2 静默采集 + A1 手动分析」两段式：每个 `turn/end` 只做纯统计落盘（零 LLM 调用，不阻塞主响应），用户主动执行命令时才发起一次 LLM 分析。对使用者的影响：报告落 `<dshHome>/cohub/reviews/<cwdHash>/<sessionHash>/` 下的 JSON 与 Markdown 双份，每条结论都带 `(sessionId, turn, seq)` 锚点可回溯原始事件，无证据的结论会被隔离到「未验证」区而不是混进正式结论。
- **复盘模块 `review-command` / `review-collector` / `review-report` / `review-render` / `review-store` / `review-types`**：分别负责命令入口与 LLM 调用、事件采集、统计重放、Markdown 渲染、原子落盘、报告 DTO。
- **`src/error-signature.mjs`（含 `.d.mts`）**：错误签名归一化的单一实现，`env-signatures` 与 `audit-session` 共用，消除两套不兼容算法（原 `<audit>` 侧文本优先 + 数字归一 + 240 截断，`env-signatures` 侧结构优先 + 无数字归一 + 120 截断）。对使用者的影响：`audit` 报告与运行期环境签名可用同一把尺子比对。
- **`delegate` / `delegate_batch` 新增 `DelegateObserver` 埋点**：`onAttempt` 回调覆盖成功、失败、超时、中止四条出口，成功路径也保留实际重试次数（此前只在失败时记进 `err.cause.retries`，成功即丢）。对使用者的影响：不传 observer 时行为逐字节不变，属纯增量能力。

### 变更

- **`CACHE_VERSION` 1 → 2**：因错误签名算法统一，旧缓存签名与新算法不匹配，整体判废后按现有门槛重新学习。对使用者的影响：升级后首次委派会回落到环境契约探针文本（行为不劣化，仅多一次探测），`confirmCount` 达标后自动以 v2 写回。

### 修复

- **`/cohub-review` 命令返回值补齐 `kind` 字段**：此前 handler 返回 `{ text }` 而契约要求 `{ kind, text }`，导致执行时始终报 `gateway/internal: command "cohub-review" handler must return a CommandResult`，用户看不到任何提示。
- **复盘 LLM 路由解析**：改为优先读 `agent.options` / `session.requestHeader()`，解决命令经局部注入（`ctx.inject(['commands','sessionQuery'])`）挂载后 `ctx.llm` 不可用、`provider`/`model` 落空的问题。
- **LLM prepared call 配置比对失败**：`prepareCall` 会回填模型默认 `reasoningEffort`，而 `stream()` 按逐字段严格相等校验，导致 `prepared LLM call config changed before adapter dispatch`。改为 `stream()` 时展开 `prepared.config` 再叠加调用参数。对使用者的影响：分析阶段不再必然失败。
- **分析失败原因写入报告**：`analysis` 新增 `error` 字段并在 Markdown「分析状态」与「限制说明」两处渲染，此前失败只 `logger.warn`（实测日志中检索不到），用户无法得知为何没有结论。
- **`findings` 为空时的措辞矛盾**：此前一边写「没有带证据的结论」一边写「所有结论均已带锚点」，现按分析状态分支区分。
- **删除 `scripts/audit-session.mjs` 的 `blindPatterns` 死代码**：`matchesBlindPatterns` 全文件零调用点，规则字段解析却仍在，属「配置了却不生效」。删除 5 处共 9 行，向后兼容天然成立（`parseRules` 是白名单式合并，残留字段被静默忽略）。
- **补回 `orchestrator` / `planner` brief 丢失的专责与并行判据**：`orchestrator` brief 缺 `co-designer` 专责提示、`planner` brief 缺「不按文件数拆」并行判据，属 brief 精简时的内容退化。

## [0.8.2] - 2026-10-27

### 性能

- **`delegate` / `delegate_batch` 的工具描述从 1162 字符压到 423 字符**（含参数级描述），每请求少发 739 字符。对使用者的影响：这两个工具常驻每次请求的工具表里，现在每个请求的固定开销更小、留给实际对话的上下文更宽；详细用法原本就在 orchestrator 技能中覆盖，调用方式与功能完全不变。

### 新增

- **子代理 preset 与工具裁剪的降级原因现在会出现在委派结果末尾**：此前这类问题只打一条 `logger.warn`，而进程并不落盘日志，于是「preset 未声明」「工具裁剪未生效」完全是静默的——委派照常返回结果，你没法知道子代理其实跑在错误的工具面上。对使用者的影响：以后收到委派结果时，末尾会直接标出降级原因，一眼可见「这个子代理没按预期裁剪工具」；注意降级逻辑本身未变（仍然是 fail-soft，不会因此中断委派），只是从不可见变为可见。

## [0.8.1] - 2026-10-26

### 修复

- **`delegate_batch` 的 `skill` 改为必填，漏传不再静默降级**：此前某个 task 漏写 `skill` 只会静默产出一个 `delegate_batch:xxx:undefined` 的子代理——既没有 preset 路由，也没有按角色裁剪工具表，等于派出去一个「谁都不是」的执行者，事后只能从 label 里的 `undefined` 看出问题。现在缺 `skill` 的调用会在参数校验阶段直接报 `invalid arguments: missing required property "tasks[i].skill"`；即使旧调用绕过校验，运行时也会打一条 warn 并兜底到 `co-fixer`，label 显示 `co-fixer (default:co-fixer)`。单个 `delegate` 的 `skill` 同样标为必填（此前技能文档声称必填，schema 实际未校验）。对使用者的影响：写错的委派当场报错，而不是悄悄退化成低效子代理；升级后漏传 `skill` 的旧脚本会被拒绝，需要补上代理名。

## [0.8.0] - 2026-10-26

### 新增

- **子代理改用独立精简 preset（硬隔离）**：子代理不再继承主代理的「主调度者」人设与完整工具表，而是按是否需要写入分别挂 `cohub-subagent-readonly` / `cohub-subagent-write` 两个精简 preset，经 `request.agentPreset` 由运行时独立组装。对使用者的影响：每个子代理少烧约 2.4k tokens 的系统提示词；工具面里不再出现 delegate / subagent / workflow，子代理不会再试图「再派一层」；只读代理（explorer / oracle / librarian 等）在物理上就没有写文件与跑命令的工具，人设与「你是执行者」的实际职责终于一致。
- **`co-explorer` / `co-fixer` 增加效率硬约束**：无依赖的工具调用必须打包成同一批发出，输出控制在 3000 字符以内。对使用者的影响：同一批探索与改动明显更快——反面案例里 16 次串行调用耗掉 107 秒，批量化后往返次数与回传数据量同时下降。

### 变更

- **`delegate` 结果裁剪阈值 6000 → 12000 字符，并为超长结果开了受控读取口**：子代理的长输出不再那么早被砍掉；中间产物落盘后，orchestrator 可以直接读取 locator 指向的行段（仅限本会话产出的中间产物，限行段、限 2 次）。对使用者的影响：检索结果、测试报告这类长输出能保留更多有效信息，同时父会话上下文预算仍然受控。

### 修复

- **`co-planner` / `co-librarian` / `co-designer` 等技能与只读 preset 能力对齐**：此前这些技能要求子代理「写文件 / 跑命令」，在只读工具面下只会失败或空转；现已改为在只读能力内完成职责（产出文本方案、结论与设计说明）。对使用者的影响：这些代理的任务不再因为「工具不存在」而失败。

## [0.7.0] - 2026-10-26

### 新增

- **`delegate_batch` 结果首行自报并发度**：批量委派的结果第一行会写明 `并发 N 个子代理 · M/N 完成 · 总耗时 Xs`，不用再自己数结果条数就能判断有没有任务被静默丢弃、这批到底省了多少时间。
- **子代理禁止再派子代理**：depth ≥ 1 的委派被硬拒绝，避免「孙代理」层层套娃——同一件事被拆散到多层上下文里，耗时和 token 翻倍却没人对结果负责。
- **单次委派目标 ≤8 steps 纪律**：一个子任务的目标被约束在能一次交付的粒度，派出去的活不再拖成巨型任务、超时后整批白跑。
- **`co-planner` 输出上限 1500 字符**：方案文本不再无限膨胀，交给下游执行时信噪比更高，也避免规划本身吃掉大量上下文。

### 变更

- **build/test 分离纪律限定为「仅多批并行修改」适用**：只有一次改动跨多批并行下发时才需要单独跑构建与测试门禁；单批改动仍由 `co-fixer` 自行验证，小改动不必再多付一轮验证往返。

### 文档

- **新增「并发写与 FS_STALE_VERSION」三段式处理纪律**：写文件撞上版本号冲突时有了固定的处理顺序，不用再临场猜该重试还是重读。
- **委派配置类文件须标注并发风险**：改这类文件时会收到明确提醒，减少多代理同时改同一处导致的丢失更新。
- **发版流程修正 12 处不一致并补齐两处缺口**：按文档操作即可走通发版，不必自己判断哪句指导已经过时。

## [0.6.0] - 2026-10-24

### 新增

- **`delegate` 支持后台 job 模式**：开启 `delegateBackground` 后，子代理注册为 DSH 后台 job 并立即返回 jobId，主代理用 `job_output` 取结果或等待自动唤醒，等待期间可并行推进其他工作；默认关闭，jobs 服务不可用时自动降级为前台同步。
- **后台委派的显式开关与纪律**：`background: true` 可绕过总开关单独指定；技能文档补充了「何时该后台化、如何取结果、等待期如何并行、取消需用 `job_kill`、每个 agent 10 个并发上限」的完整规则。
- **子代理结果预算**：父会话工具结果按契约段保留 + 头尾裁剪 + 全文落盘 locator，防止长输出把上下文撑爆；复用平台 spillStore，不再自建存储。
- **子代理按角色裁剪工具表**：`toolFilter` 以 deny 方式收敛每个代理可见的工具，fail-soft 降级，越权调用在设计上就不成立。
- **子代理模型分层默认值**：只读类代理（explorer / oracle / librarian / observer）默认走 low reasoning effort，重型代理保留高投入，无需逐个手工配置。
- **CoHub 代理模型设置页（恢复）**：在设置页注册独立的 `settings.section`，13 个代理逐行配置 provider / model 双下拉，走 `configForms` 直接读写 volatile `skills`；未配置的代理保持继承父模型。
- **按代理配置推理强度**：设置页每行新增推理强度下拉，档位从 `modelCatalog()` 的 `models[].reasoning.efforts[]` 动态读取；模型不支持时禁用并提示，换模型时自动清空不兼容档位，空值不写入配置（继承父会话）。

### 修复

- **`delegate` 适配 DSH 0.2.1 `startActivation` API**：委派链路在新版运行时上恢复可用。
- **委派错误信息透传 `SubagentResult.diagnostic`**：子代理失败时父会话能看到原始诊断，而不是一句「未知错误」。
- **阻止子代理重复加载 orchestrator 技能**：修复子代理把 orchestrator 技能当成自身职责、错误地再套一层调度的浪费。
- **persona 身份判据收紧到首条用户消息**：此前判据过宽会误触发身份切换，现在只认任务书中的 `--- 你的具体任务 ---` 分隔符。
- **`toolFilter` 下发前求交集**：避免与运行时已有白名单冲突导致的无谓降级。
- **显式请求后台失败时回传降级原因**：不再静默变成前台同步，调用方能看到为什么没进后台。
- **后台 delegate 修正 job owner 与 jobs 服务获取**：owner 改为传 session id 字符串，并从 owner 的 ctx 取 jobs 服务，避免取到错误的挂载点。
- **后台 delegate 把结果写入 `job.result`**：此前结果落在别处，`job_output` 读不到。
- **preset 对齐运行时 0.2.1-rc.2**：preset 组合与当前运行时版本匹配，避免 peer 校验告警。

### 变更

- **任务分档 T0-T3**：单文件改动不再强制走完整五阶段流程，显著降低子代理数量与往返次数，小改动不再被大流程拖住。
- **验证收敛**：T1/T2 档位不再强制召唤 `co-oracle`，按档位选择验证强度。
- **单任务 5 分钟预算 + 先落盘证据纪律**：委派 prompt 附带统一模板，要求先写证据再汇报，超预算即收口。
- **preset compaction 阈值 0.8 → 0.5**：上下文压缩更早触发，长会话更稳。
- **设置页表述与依赖注入同步**：`dsh.client.inject` 补齐 `dsh-client-ui-settings` 与 `dsh-api-remotes`，README 更新到当前形态。

### 文档

- **preset 中 spill-policy 的版本与字段注释修正**：模型分层与 spill 策略的注释不再与实际运行时版本脱节。

## [0.5.1] - 2026-10-19

> 注：README 历史段落记为 2026-10-17，实际发布日待核实。

### 新增

- **恢复「CoHub 代理模型」设置页**：撤销 v0.5.0 收尾中「删除自定义设置卡片」的决定——该决定的理由是「官方设置页会自动按 volatile 字段生成表单」，但官方 README 明说「目前没有已发布的客户端会那样渲染 volatile 字段」，官方 settings 导航 / 页面全部由客户端插件注册（general / models / plugins / agent-presets / account 皆然），故该理由不成立。
- **设置页回到向 `settings.section` 注册独立页面**：`src/client/index.js` 恢复独立设置页（`order: 12`），13 个代理的 provider / model 双下拉经 `configForms` 读写 volatile `skills`（`mutate` + revision 冲突栅栏）。
- **`test/client-runtime-0.2.ts` 扩为 84 条断言**：覆盖渲染契约（`value=""` 继承占位项、目录加载中 / 失败降级手填、已存值不可用 disabled 回显、只读、冲突、保存失败）与写回契约（只写显式配置的代理、空 model 不写键、保留未知 skill 名）。
- **新增 `test/skills-contract.ts` 契约测试**：直接读取 `skills/*.md` 磁盘正文（不依赖生成物 `src/skills.ts`，build 前后均可运行、与调用时 cwd 无关，`node test/skills-contract.ts` 即可），断言四角色验证纪律——orchestrator 验证节（范围 / 负责人 / 扩大条件 / 修改 Wave 不自测、批量改完统一验证）、planner 验证步骤、fixer 委派范围纪律、oracle 成功证据复用安全条件。
- **`test/preset-schema.ts` 增加移除性断言**：persona 必须 `prefix` 非空、不得残留 `text:`、preset 不得挂 `tool-cordis`、关键工具行齐全、无制表符缩进、`cohub-standard` 不得复活。

### 变更

- **`dsh.client.inject` 补回 `@deepseek-ai/dsh-client-ui-settings` / `@deepseek-ai/dsh-api-remotes`**：由宿主 web 组合提供，本包不直接依赖。
- **收紧验证纪律（第二轮）**：多代理并行修改的 Wave 本轮只改不验证，批量修改全部完成后统一验证；失败先集中归因（真实退出码 / 错误消息 / 日志位置）→ 定向修复最小范围 → 验证通过后再按影响面扩大，诊断 / 交互类问题说明理由可作例外。
- **证据复用契约化**：仅限成功完成的只读检查，且仍覆盖当前输入 / 源码与测试 / 配置 / 范围 / 环境状态；证据不足就必要重验，失败不是通过证据，无新变更 / 目标时不机械重跑已知失败。
- **本版本不含新的 API 适配**：仅收敛验证范围 / 证据复用规则并新增对应契约测试，v0.5.0 的 DSH 0.2 适配与 0.1 不兼容说明保持有效。

## [0.5.0] - 2026-10-17

### 新增

- **正式面向 DSH 0.2.0-rc.2**：本包锁定 DSH 0.2 契约，peer / dev 依赖升至 `0.2.0-rc.2`；`@deepseek-ai/cordis` peer `^4.0.1` / `@deepseek-ai/schemastery` peer `^3.18.1` 保持合法 range。
- **新增 peer `@deepseek-ai/dsh-session-projection ^0.2.0-rc.2`（required）**：tokenMeter 真实调用 `ctx.sessionProjections.snapshot`。
- **新增 `npm run test:client`**（`test/client-runtime-0.2.ts`）：执行真实构建产物 `lib/client.js` 的 ModuleLoader 注册，断言 module id / inject 仅 locale、apply 只访问声明服务、不触碰旧 settingsScope / slot / 未声明 remote（locale 与 window 为内存 stub，非 React 真实浏览器 UI，浏览器实测留给宿主）。
- **`test/host-integration.ts` 新增运行中取消门禁**：真实 SubagentRuntime + in-memory provider 验证 start 已发布后 mid-flight abort 的 result 停止 / 失败传播（signal 驱动受控 result settle 为 `stopReason=aborted`，非仅断言 `signal.aborted`）与 dispose 资源清理，并验证 delegate 工具 execution 的取消链（父 `exec.signal` → run.result 停止 → 结构化 cause）。

### 变更

- **设置改为 Config 的 `.volatile()` 动态字段**：由官方设置页按活动 profile entry id 原生投影，取代并删除 0.1 的 `installSettingsSection` / `settingsNamespace` 自定义卡片机制。
- **客户端收敛**：`src/client/index.js` 删除 0.1 `settingsScope` / `settings.plugin.item` 兼容死分支与不可达的自定义设置卡片（约 800 行，0.2 下该分支永不执行），仅保留 locale 设置字典注册。
- **`dsh.client.inject` 收敛为仅 `@deepseek-ai/dsh-client-locale`**：peer 移除不再使用的 `react` / `dsh-client-connection` / `dsh-client-ui-settings` / `dsh-client-ui-slots` / `dsh-api-remotes`。
- **不再支持 DSH 0.1（不兼容）**：0.1 宿主因 peer 冲突被 npm 拒绝安装，属预期。
- **不自动迁移旧 `cohub` settings namespace 与用户 preset（不兼容）**：旧配置请经设置页或 `cordis.patch.yml` 重配；preset 由安装台账按「用户是否改过」逐文件保护。

## [0.4.11] - 2026-10-17

### 变更

- **`skills/orchestrator.md` 瘦身 20587 → 15532 bytes（约 -24.6%）**：主代理保持纯调度不变，压缩的是冗余叙述而非纪律。
- **规格不变项**：两层并行 / 聚合、brief 300、planner 237、批次上限 3 均不变；不伪造 runtime 200K，不自动压缩 / 硬裁 delegate。

## [0.4.10] - 日期待核实

### 修复

- **撤销 v0.4.9 的 host 层单次挂载方案**：v0.4.9 在 `dsh-cohub` 自带的 `cordis.patch.yml`（bundle 层）里用顶层 `insert`（无 id → 追加到 host 组合）挂了一次 `tool-cordis`，假设「host 层挂一次，创造模式就不必自己挂」——那是个更糟的修复。
- **撤回原因**：官方 `cordis` preset 是部署自带、不可修改的（升级会覆盖），它仍会自己挂那一行，于是 host 层那份变成抢占者——创造模式的 standing mount 失败 → agent 创建在 preset 的 compose 阶段被回滚 → 每次对话都报 `client api: session/prompt failed: Failed to fetch (gateway/internal)`；host 同时以 ~10 次/秒重试失败的挂载，日志写到 10MB/分钟（一天 200MB+）。
- **`tool-cordis` 全进程只由官方「创造模式」挂载**：`dsh-cohub` 的 bundle patch 不再插入该行，`cohub-cordis` 也不挂它，而 cohub 插件行照常挂载。

## [0.4.9] - 日期待核实

### 修复

- **persona 字段名过时**：`@deepseek-ai/dsh-persona` 的 schema 是 `prefix`（required）/ `suffix`，两个内置 preset 一直沿用旧字段 `text:`，挂载期报 `invalid config: - $.prefix missing required value (at prefix)`；已把两个 preset 的字段统一为 `prefix`。
- **`tool-cordis` 与官方创造模式撞名**：`@deepseek-ai/dsh-tool-cordis` 挂载时会把一组 Host 级 inspect provider（`Service` / `Event` / `Builtin` / `Tool`）注册进进程单例注册表（`dsh-cordis-host-runner` 的 `CordisInspectRegistryService.register()`：`if (this.providers.has(manifest.id)) throw ...`），而官方 `cordis`（创造模式）preset 同样挂这一行，同一进程里各自挂载必然撞名，报 `Host Cordis inspect provider "Service" is already registered`。
- **症状同源**：以上是两个独立的挂载期故障，症状相同——preset 不可用，以它为默认 preset 时新会话建不出来，日志在 `%APPDATA%\DSH Desktop\logs\host\dsh-*.log`。
- **本版本的 host 层单次挂载方案后来被 v0.4.10 撤销**。

## [0.4.8] - 日期待核实

### 新增

- **preset 安装 / 升级台账**（`src/preset-install.ts`）：在 preset root 的上一级写 `<root>/../.cohub-preset-install.json`，记录每个 preset 的安装版本与逐文件 sha256；包版本升级时逐文件比对——未被用户改动的文件跟随更新，用户改过的文件跳过并告警，解决旧实现「目录已存在就跳过、老用户永远收不到 preset 修复」的问题。
- **台账纳入与降级策略**：首次遇到「已存在但台账未记录」的目录时会尝试纳入台账（与包内有内容一致即视为插件早前安装），完全无一致文件的目录视为用户自建、永不触碰；台账损坏 / 读写失败一律降级为「仅新增」，绝不覆盖既有内容。
- **安装开关 `cohub.installPresets`（默认 `true`）**：设为 `false` 后本插件完全不再触碰 `~/.dsh/.agent-presets/`，给不需要这些 preset 的部署一个干净出口。
- **孤儿清理**：包内已不再发布、但曾记录在台账中的 preset 会在加载时从用户目录移除，避免选择器残留幽灵条目；只清理台账确认由本插件安装过的 id，不碰用户自建目录。

### 变更

- **移除 `cohub-standard`**：其工具面是 `cohub-cordis` 的真子集，移除原因与老用户迁移指引见 v0.4.7 条目。

## [0.4.7] - 日期待核实

### 新增

- **执行器环境契约新增「工具批处理」通用原则**（`src/env-contract.ts`）：一条消息里可发多个无依赖调用、无依赖只读调用应打包同批、`pwsh` / `bash` 按批执行是逐条串行所以能用一条命令表达的不要拆成多次 shell 调用；同时明确批处理只省往返、不等于并行加速（实测同批调用多被串行执行），并列出必须串行留白的场景（后续参数取决于前序结果 / 同文件写 / 破坏性 shell）。契约由 `delegate` 注入所有子代理，一处生效覆盖 13 个技能。
- **orchestrator 增加「信息收集的细分原则」**（`skills/orchestrator.md`）：先列独立事实清单 → 每个事实维度一个子任务 → ≥2 时用一次 `delegate_batch` 并行发出（实测 agent loop 对同批 tool_use 极少真并发，而 `delegate_batch` 内部 `Promise.allSettled` 是真并行）。
- **新增 `cohub-cordis` preset（创造模式）**：DSH 官方「创造模式」（`cordis` preset）的骨架 + cohub 中文身份与委派指引，含标准模式全部工具面、`present` 产物交付、组合创作技能，以及直接可用的 cohub `delegate` / `delegate_batch`。

### 变更

- **移除 `cohub-standard`（标准模式 + cohub 身份）**：其 29 行工具面是 `cohub-cordis` 的真子集——只少了 `tool-cordis`、`present`、`command-goal`，而两者的 delegate 能力完全相同；因此删除该 preset，统一指向 `cohub-cordis`（标准模式全部能力 + 自改运行时）。
- **老用户迁移**：插件加载时会读取安装台账，自动移除「曾由本插件安装、但已不再随包发布」的目录，重启后选择器里不会再出现它；若你手动改造过 `~/.dsh/.agent-presets/cohub-standard/`，或该目录早于台账机制存在，它不会被自动清理——按需手动删除即可。

## [0.4.6] - 日期待核实

### 修复

- **修复「留空 model」的秒失败**：`cohub.skills` 中只配 `provider`、不配 `model` 时，旧版 `buildAgentOptions()` 只把 `provider` 交给子代理，模型则回落到父会话的模型名；当该模型名不属于这个 provider（例：`provider: tokenproto` 而父会话是 `deepseek-official/deepseek-flash`），DSH 的 pi-ai 适配器在网络 I/O 前就以 `UNKNOWN_MODEL` 拒绝，`delegate` 只返回 `subagent stopped with reason "error" after 0 retry(ies); partial:`，子代理会话里没有任何模型消息。
- **model 缺失时回退到该 provider 目录首个模型**：用 `ctx.llm.listModels(provider)` 取适配器偏好顺序的第一项；查询失败或空目录则降级为旧行为。
- **设置卡片的模型下拉框新增 `value=""` 占位项**：旧版在 `value=""` 时会被浏览器渲染成列表第一项，让「留空」看起来像已经选好了模型。

## [0.3.0] - 日期待核实

### 修复

- **修复派发：补齐委派工具行**：原 preset 只挂 `tool-workflow`，缺 spawn / fork 委派工具行，主代理无法实际 spawn co-* 子代理。
- **补齐 `delegation-subagents` group**（subagent / subagent_fork / control / list-agents / ralph）：persona「全部委派给专职子代理」由此才能落地。
- **补齐 compaction group**：防长会话爆 context。

### 变更

- **回退运行时 `tools.restrict({deny})` 物理收口方案**：前序版本尝试用它限制文件 / Shell / 外网工具，实测该 API 在 DSH 0.1.0-rc.6 上行为不符合预期，会连带影响委派工具导致主代理无法派发；现回到「preset 不挂 fs / shell / web 工具行 + persona 软约束」方案。

---

历史版本详见 git tag `dsh-v0.5.1` 及之前的提交。
