# Changelog

本文件记录 dsh-cohub-office 的所有重要变更。格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.1.0] - 2026-12-22

### 新增

- **办公室视图独立成包**：从内核 `dsh-cohub` 拆出的首发版本，提供全局主视图的办公室面板与每个会话的右侧栏 tab，展示角色与任务状态。内核不再内联素材与客户端代码，两包各自发版。
- **订阅内核 `cohubLifecycle` 服务（协议 `cohub.lifecycle/1`）**：通过 `delegate/start` / `delegate/bind` / `delegate/end` 事件驱动 `OfficeStore.start` / `bind` / `finish`，退订幂等。内核不提供服务或协议不兼容时，素材、日志与状态桥照常注册，只是快照为空，不影响宿主启动。首期只支持 CoHub 委派事件。
- **素材 vendor 归属明确**：`vendor/claude-office/` 随包发布，内含上游 `LICENSE`、`NOTICE.md`、`UPSTREAM.md` 与 `PATCHES.md`，改造点集中记录在 `PATCHES.md`。
