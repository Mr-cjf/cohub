# Changelog

本文件记录 dsh-cohub-office 的所有重要变更。格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.4.2] - 2027-01-01

### 变更

- **DSH 0.4.1-alpha.1 真实 SDK 门禁已通过（与内核 `dsh-cohub@0.30.6` 配套发布）。** 隔离安装 `@deepseek-ai/dsh@0.4.1-alpha.1` 后由内核 `test:dsh-compat` 判定本包与内核均为 **88 通过 / 0 失败（PASS）**；该 SDK 随带 `cordis@4.3.1-alpha.2`、`schemastery@3.21.1-alpha.2`，均满足本包声明的 peer 范围。DSH `0.4.0-rc.2` 基线门禁同样 88 通过 / 0 失败。此前 `0.4.1-alpha.1` 仅停留在 semver 声明层接受、未在宿主实装验证。
- README 同步更新首屏版本锚点（`v0.4.2`）、验证矩阵（`0.4.1-alpha.1` 真实 SDK 门禁已通过）与配套发布说明（`dsh-cohub-office@0.4.2` ↔ `dsh-cohub@0.30.6`）。

## [0.4.1] - 2027-01-01

### 变更

- **声明兼容 DSH 0.4.1-alpha.1（与内核 `dsh-cohub@0.30.5` 配套发布）。** `engines.dsh` 与 `@deepseek-ai/dsh-home-paths` 的 peer 范围在原有 `^0.2.2-rc.1 || ^0.3.0-rc.2 || 0.4.0-alpha.1 || 0.4.0-rc.1 || ^0.4.0-rc.2` 基础上追加 `^0.4.1-alpha.1`，`@deepseek-ai/cordis` 的 peer 范围追加 `^4.3.1-alpha.1`（对应 DSH `0.4.1-alpha.1` 随附的 `cordis@4.3.1-alpha.1`）；`^0.4.1-alpha.1` 与 `0.4.1` 同 tuple，接受 `0.4.1-alpha.1` 及之后的 0.4.x；`0.4.0-alpha.2` 等其他 0.4 预发布版与 `0.5.0` 起仍被拒绝。本地 dev 依赖仍锁 `0.2.2-rc.1`。`package-lock.json` 同步（版本号与根 `engines` / `peerDependencies`）。**验证范围**：`0.4.1-alpha.1` 仅在 semver 判定层确认接受，未在 `0.4.1-alpha.1` 宿主上实装验证；真实 SDK 门禁仍在 `0.4.0-rc.2` 上运行并通过（`test:dsh-compat` PASS）。
- README 同步更新首屏版本锚点、宿主版本范围、peer 范围与验证矩阵，并补充 `0.4.1` 与 `dsh-cohub@0.30.5` 的配套发布说明。

## [0.4.0] - 2027-01-01

### 变更

- **DSH 0.4.0-rc.2 兼容范围放宽到整条 0.4.x 线（随内核 `dsh-cohub` 0.30.0 条目同步）。** `engines.dsh` 与 `@deepseek-ai/dsh-home-paths` 的 peer 范围由 `^0.2.2-rc.1 || ^0.3.0-rc.2 || 0.4.0-alpha.1 || 0.4.0-rc.1 || 0.4.0-rc.2` 改为 `^0.2.2-rc.1 || ^0.3.0-rc.2 || 0.4.0-alpha.1 || 0.4.0-rc.1 || ^0.4.0-rc.2`：`0.4.0-alpha.1` 与 `0.4.0-rc.1` 仍显式保留，`^0.4.0-rc.2` 接受 `0.4.0-rc.2`、`0.4.0-rc.3`、正式版 `0.4.0` 与后续 `0.4.x`；`0.4.0-alpha.2` 等其他 0.4 预发布版与 `0.5.0` 起仍被拒绝。`@deepseek-ai/cordis` 的 peer 范围扩展为 `^4.1.0 || 4.2.2-alpha.3 || ^4.3.0`（对应 DSH 0.4.0-rc.2 随附的 `cordis@4.3.0`）；本地 dev 依赖仍锁 `0.2.2-rc.1`。`package-lock.json` 根声明同步更新。
- README 同步更新宿主版本范围、peer 范围与配套发布说明（后续 `0.4.x` 无需再改范围，但本轮只在 `0.4.0-rc.2` 上做过真实 SDK 门禁验收）。

## [0.3.0] - 2026-12-30

### 变更

- **DSH 0.4.0-rc.2 兼容适配（与内核 `dsh-cohub@0.26.0` 配套发布）。** `engines.dsh` 与 `@deepseek-ai/dsh-home-paths` 的 peer 范围在原有 `^0.2.2-rc.1 || ^0.3.0-rc.2 || 0.4.0-alpha.1 || 0.4.0-rc.1` 基础上额外仅接受精确版本 `0.4.0-rc.2`；`@deepseek-ai/cordis` 的 peer 范围不变；本地 dev 依赖仍锁 `0.2.2-rc.1`。`package-lock.json` 根声明同步更新。此前已发布的 `0.2.0` 不包含这些改动。
- README 同步补充 `0.4.0-rc.2` 宿主版本范围、peer 范围以及与内核 `dsh-cohub@0.26.0` 的配套发布说明。

## [0.2.0] - 2026-12-27

### 变更

- **DSH 0.4.0-rc.1 兼容适配（与内核 `dsh-cohub@0.24.0` 配套发布）。** `engines.dsh` 与 `@deepseek-ai/dsh-home-paths` 的 peer 范围在原有 `^0.2.2-rc.1 || ^0.3.0-rc.2 || 0.4.0-alpha.1` 基础上额外仅接受精确版本 `0.4.0-rc.1`；`@deepseek-ai/cordis` 的 peer 范围不变；本地 dev 依赖仍锁 `0.2.2-rc.1`。`package-lock.json` 根声明同步更新。此前已发布的 `0.1.1` 不包含这些改动。
- README 同步补充 `0.4.0-rc.1` 宿主版本范围、peer 范围与与内核 `dsh-cohub@0.24.0` 的配套发布说明。

## [0.1.1] - 2026-12-24

### 变更

- **DSH 0.4.0-alpha.1 兼容适配（与内核 `dsh-cohub@0.18.1` 配套发布）。** `engines.dsh` 与 `@deepseek-ai/dsh-home-paths` 的 peer 范围在原有 `^0.2.2-rc.1 || ^0.3.0-rc.2` 基础上额外仅接受精确版本 `0.4.0-alpha.1`；`@deepseek-ai/cordis` 的 peer 范围扩展为 `^4.1.0 || 4.2.2-alpha.3`；本地 dev 依赖仍锁 `0.2.2-rc.1`。此前已发布的 `0.1.0` 不包含这些改动。
- 真实 SDK 兼容门禁由内核 `dsh-cohub@0.18.1` 提供（`npm run test:dsh-compat`），一条命令同时校验本包的 `engines.dsh`（传入 SDK 的 app-boot 判定）与直接 peer（标准 npm `semver.satisfies` 默认 prerelease 语义独立判定）；本包不新增单独的兼容门禁脚本。README 同步补充宿主版本与 peer 范围、校验命令及两包配套升级说明。

## [0.1.0] - 2026-12-22

### 新增

- **办公室视图独立成包**：从内核 `dsh-cohub` 拆出的首发版本，提供全局主视图的办公室面板与每个会话的右侧栏 tab，展示角色与任务状态。内核不再内联素材与客户端代码，两包各自发版。
- **订阅内核 `cohubLifecycle` 服务（协议 `cohub.lifecycle/1`）**：通过 `delegate/start` / `delegate/bind` / `delegate/end` 事件驱动 `OfficeStore.start` / `bind` / `finish`，退订幂等。内核不提供服务或协议不兼容时，素材、日志与状态桥照常注册，只是快照为空，不影响宿主启动。首期只支持 CoHub 委派事件。
- **素材 vendor 归属明确**：`vendor/claude-office/` 随包发布，内含上游 `LICENSE`、`NOTICE.md`、`UPSTREAM.md` 与 `PATCHES.md`，改造点集中记录在 `PATCHES.md`。
