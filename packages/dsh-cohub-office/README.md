# dsh-cohub-office

> 本文对应 **v0.4.2**（适配 DSH `0.4.0-rc.2` 与后续 `0.4.x`，并已通过 `0.4.1-alpha.1` 真实 SDK 门禁，与内核 `dsh-cohub@0.30.6` 起配套发布）。完整变更历史见 [CHANGELOG.md](./CHANGELOG.md)。

CoHub 的**办公室视图**独立插件：把角色与任务状态投影成可交互的办公室场景，挂到 DeepSeek Harness
的全局主视图与每个会话的右侧栏。内核 `dsh-cohub` 不依赖本包，本包只消费内核公开的服务与公共 API。

## 与内核的关系

- 依赖方向单向：`dsh-cohub-office` → `dsh-cohub`（公共 API / 服务），反向 import 由测试约束禁止。
- 委派状态来自内核的版本化服务 `cohubLifecycle`（协议 `cohub.lifecycle/1`）。本包通过
  `ctx.inject(["cohubLifecycle"], child => child.effect(() => observer.attach(lifecycle)))` 订阅
  `delegate/start` / `delegate/bind` / `delegate/end`，分别写入 `OfficeStore.start` / `bind` / `finish`；
  返回幂等退订。内核不提供该服务或版本不兼容时，素材、日志与状态桥照常注册，只是快照为空。
- 首期只支持 CoHub 委派事件。`dispatchId` 未知的 `delegate/end`（例如 start 之前就失败，
  或服务重启后迟到的 end）：事件带根会话（或配置了兜底根会话）时补一条终态记录，不抛错；
  拿不到根会话时安静忽略（不虚构会话）。

## 装到宿主

`cordis.patch.yml` 提供唯一一行补丁：

```yaml
- insert:
    - id: cohub-office
      name: "dsh-cohub-office"
```

插件清单（`package.json` 的 `dsh` 字段）声明 `bundle.patch` 与 `client.inject`：
`dsh-client-locale`、`dsh-client-ui-settings`、`dsh-client-ui-sidebar-right`、`dsh-api-remotes`，
平台 `web`。服务端入口 `lib/index.js`，客户端入口 `lib/client.js`（`exports["./client"]`）。

## 兼容性

- **宿主版本范围**：`engines.dsh` 为 `^0.2.2-rc.1 || ^0.3.0-rc.2 || 0.4.0-alpha.1 || 0.4.0-rc.1 || ^0.4.0-rc.2 || ^0.4.1-alpha.1`。保留原有的 `^0.2.2-rc.1 || ^0.3.0-rc.2` 与精确版本 `0.4.0-alpha.1`、`0.4.0-rc.1`，再用 `^0.4.0-rc.2` 覆盖 0.4.0 整条线——`0.4.0-rc.2`、`0.4.0-rc.3` 与正式版 `0.4.0`、`0.4.x` 都在范围内；新增的 `^0.4.1-alpha.1` 与 `0.4.1` 同 tuple，接受 `0.4.1-alpha.1` 及之后的 0.4.x（含 `0.4.1` 的预发布与正式版）；`0.4.0-alpha.2` 等其他 0.4 预发布版与 `0.5.0` 起仍被拒绝。其中 `0.4.1-alpha.1` 已通过真实 SDK 门禁（88 通过 / 0 失败；该 SDK 随带 `cordis@4.3.1-alpha.2`、`schemastery@3.21.1-alpha.2`，均满足 peer 范围），`0.4.0-rc.2` 基线门禁同样 88 通过 / 0 失败。宿主在加载插件前会校验版本，不满足时插件不会加载。
- **peer 范围**：`@deepseek-ai/dsh-home-paths` 为 `^0.2.2-rc.1 || ^0.3.0-rc.2 || 0.4.0-alpha.1 || 0.4.0-rc.1 || ^0.4.0-rc.2 || ^0.4.1-alpha.1`；`@deepseek-ai/cordis` 为 `^4.1.0 || 4.2.2-alpha.3 || ^4.3.0 || ^4.3.1-alpha.1`（保留原范围与所列精确 alpha 版本，并额外接受 DSH `0.4.0-rc.2` 随附的 `cordis@4.3.0` 与 DSH `0.4.1-alpha.1` 随附的 `cordis@4.3.1-alpha.2`）。两者在 `peerDependenciesMeta` 中均标注为 `optional: true`。内核 `dsh-cohub` 对自身直接依赖声明同一套 DSH 版本范围，两包保持一致。
- **配套发布**：本版 `dsh-cohub-office@0.4.2` 与内核 `dsh-cohub@0.30.6` 配套发布：支持 DSH `0.4.0-rc.2` 与后续 `0.4.x`，`0.4.1-alpha.1` 已通过真实 SDK 门禁；使用 `0.4.0-rc.2` 或 `0.4.1-alpha.1` 时两包需同时升级到上述版本，仅升级其中一包不构成完整适配。上一对 `dsh-cohub-office@0.4.1` 与 `dsh-cohub@0.30.5` 支持 DSH `0.4.0-rc.2` 与后续 `0.4.x`，并声明兼容 `0.4.1-alpha.1`，但当时未在 `0.4.1-alpha.1` 宿主上实装验证；再上一对 `dsh-cohub-office@0.4.0` 与 `dsh-cohub@0.30.0` 支持 DSH `0.4.0-rc.2` 与后续 `0.4.x`（不含 `0.4.1-alpha.1` 声明）；此前已发布的 `dsh-cohub-office@0.2.0` 与 `dsh-cohub@0.24.0` 配套支持 `0.4.0-rc.1`；`dsh-cohub-office@0.1.1` 与 `dsh-cohub@0.18.1` 配套支持 `0.4.0-alpha.1`；`dsh-cohub-office@0.1.0` 与 `dsh-cohub@0.18.0` 均不包含 0.4 适配。改用 `^0.4.0-rc.2` 后，后续 `0.4.x` 宿主不必再改范围即可加载。**验证矩阵**：DSH `0.4.0-rc.2` 与 `0.4.1-alpha.1` 均已通过真实 SDK 门禁（`test:dsh-compat` PASS，88 通过 / 0 失败）；`0.4.1-alpha.1` 的 SDK 随带 `cordis@4.3.1-alpha.2`、`schemastery@3.21.1-alpha.2`，均满足 peer 范围。相关范围变更见 CHANGELOG 的 `0.4.1` 与 `0.4.2` 条目。
- **真实 SDK 校验**：门禁由内核包提供，一条命令同时校验 `dsh-cohub` 与 `dsh-cohub-office` 的 `engines.dsh` 和每条直接 peer；其中 `engines.dsh` 由传入 SDK 的 app-boot `evaluatePluginCompatibility` 判定，每条直接 peer 则从 SDK 显式安装清单读取实际版本，用标准 npm `semver.satisfies` 的默认 prerelease 语义独立判定（不依赖 `engines.dsh` 结果）。只读、离线，缺包、路径错误、版本不匹配或范围不兼容一律退出码 1 失败（绝不 SKIP）：

  ```bash
  # 内核需已 npm ci
  cd packages/dsh-cohub
  npm ci

  # SDK 目录可用独立空目录安装
  npm install --prefix <独立空目录> @deepseek-ai/dsh@<版本>

  npm run test:dsh-compat -- --sdk <独立空目录下 node_modules 的绝对路径> --version <精确版本>
  ```

  脚本参数：`--sdk` 必须是独立安装 `@deepseek-ai/dsh` 后的 `node_modules` 绝对路径，`--version` 必须是完整精确版本号（不接受范围或前缀，如 `0.4.0-rc.2`）。通过只证明当前源码与该 SDK 兼容，不替代宿主加载插件时的版本校验。内核旧 `test:rc5` 只对应 DSH `0.2.2-rc.5` 的路由回执验收，不校验本包。**验证矩阵**：DSH `0.4.0-rc.2` 与 `0.4.1-alpha.1` 均已通过真实 SDK 门禁（`test:dsh-compat` PASS，88 通过 / 0 失败）；`0.4.1-alpha.1` 的 SDK 随带 `cordis@4.3.1-alpha.2`、`schemastery@3.21.1-alpha.2`，均满足 peer 范围。

## 客户端注册项

客户端自行向内核 UI 声明并注册（这些注册已从内核客户端删除）：

- `inject`：`sidebarRightTabs`、`sidebarRight`。
- `main` 视图页：`key = office`。
- `sidebar.panellist`、`sidebar.right.pane.tab`：类型 `cohub-office`、ID `@lian/cohub-office`，
  并注册 `sidebarRight.registerCloseHandler` 关闭处理器。

## 办公室场景

基于上游 [Claude-Office](https://github.com/W17ant/Claude-Office)（MIT，固定 commit `ff2b52f5`，
v1.3.0），以原生闭包内联进客户端，复用宿主那一份 React，不引入第二份 React。

- **入口与缩放**：全局办公室与会话右侧栏两处入口共用同一份控制器状态；支持世界坐标缩放。
- **按真实状态显示**：角色与动作由 CoHub 的 roles / runs 投影而来，反映真实模型归属与任务状态，
  不是静态装饰图。
- **外置本地素材（可选）**：把素材放在 `$DSH_HOME/cohub/office-assets/community/`（社区图集）与
  `$DSH_HOME/cohub/office-assets/character-animation/`（角色 idle 片段），两个目录各自带
  `manifest.json` 供校验。目录缺失或校验不通过时，对应路由返回受控 404「暂无资源」，
  办公室其余功能照常运行，也不会发出多余请求。
- **许可边界**：公开 npm 包里只有 `vendor/claude-office/public` 的 MIT 原生素材；私绘立绘、
  衍生生成的图片与视频永不随包、**不进 npm 包、不进 git**。社区图集原画许可 unknown，仅作本地试用；
  衍生视频与社区图不随包发布，你自己已有的私用资源仍可放在上面的外置目录里继续使用。
- **当前支持范围**：可加载已有的三家社区图集，以及 **DeepSeek 与 GPT 的本地正面站定待机素材**——
  两者本版都已接入可用。Gemini 与其他角色本版无新增待机素材；AI 娘行走 / 工作仍按三视图切换，
  不是独立动作；默认原生角色保留其既有的步行动作。
- **导入素材**：`scripts/save-office-local-assets.mjs` 把候选目录里的素材写入上面固定的 canonical
  位置（`$DSH_HOME/cohub/office-assets/community/` 与 `.../character-animation/`）；
  `--source <候选包根目录>` 必填，可选 `--gpt-source <GPT 最终媒体目录>`（来源目录没有 GPT 素材只记
  skipped，不算失败）。用法见脚本头部注释。

## 开发

```bash
cd packages/dsh-cohub-office
bun run build          # lib/index.js + lib/office-upstream.js + lib/client.js
bun run typecheck      # typecheck:src + typecheck:test
bun run test:all       # test/ 顶层 + test/office-port/**
bun run test:e2e       # 真实 HTTP 传输端到端验证（隔离、127.0.0.1:0）
```

客户端产物由 `scripts/build-client.js` 组装：把 `src/client/index.js` 与 `role-catalog.data.js`
快照合并，并内联 `lib/office-upstream.js`。`lib/` 是构建产物，不入库（见 `.gitignore`）；
生成清单 `assets.generated.json` 则随源码入库，是素材 allowlist 的事实来源。

两个渲染测试需要 React：宿主环境缺少 React 时会报明确错误而不是伪造 SKIP；
设置 `COHUB_TEST_REACT=<react 入口路径>` 可让 `office-zoom` 在本机跑通，`office-idle-clip-mode`
还需要 `react-dom/server`。
