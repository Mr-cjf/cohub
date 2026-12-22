# Claude-Office 上游固定基线（vendor）

| 项 | 值 |
|---|---|
| 上游仓库 | https://github.com/W17ant/Claude-Office |
| 固定 commit | `ff2b52f530ebaa30ca8a48445ec7384d1fbf43a6`（v1.3.0，2026-11-18） |
| 源码许可 | MIT，`Copyright (c) 2026 W17ANT`（见本目录 `LICENSE`） |
| 美术许可 | MIT，覆盖原版办公室、家具、特效、默认 worker/boss/Claude sprites、incident 美术；**不含** Dunder Mifflin 粉丝皮（见 `NOTICE.md`） |
| 获取方式 | `https://codeload.github.com/W17ant/Claude-Office/tar.gz/ff2b52f530ebaa30ca8a48445ec7384d1fbf43a6`，仅解压取文件，未执行上游任何脚本（无 install/postinstall/hooks） |

## 为什么 vendor 整个 `src/`

单文件 `src/officeReducer.ts` 就有 102KB，且 `officeReducer` / `agentManager` / `walk` /
`rooms` / `Character.tsx` 之间是**真实依赖闭包**（BFS 路点图在 `rooms.ts`，四帧 walk 在
`walk.ts`，渲染在 `components/*`）。只挑两个函数再自造 scene 与 FSM 等于重写上游，
因此保留完整 `src/` 以保证依赖完整；**实际进 bundle 的只有 `src/client/office-upstream`
入口可达的闭包**（Bun 打包按引用裁剪），`App.tsx`、`server/`、`electron/`、`hooks/`、
`hooks/*.sh`、`cli/` 均未引入，也不在构建路径上。

## 未 vendor 的内容

| 未带 | 原因 |
|---|---|
| `public/sprites/office/**`、`public/rooms/*-dm.*` | Dunder Mifflin 粉丝皮，**不在 MIT 覆盖范围**（上游 `NOTICE.md` 明确排除） |
| `src/theme.ts` 的 Office 台词池 / `OFFICE_CHARACTERS` / `FIXED_ROLE_CASTING` | 同上（粉丝引用台词）。文件保留以保证 import 完整，但运行期永远是 `default` 主题，这些分支不可达 |
| 四季 / 万圣节 / 复活节 / 情人节的 walk 与房间变体 | 体积裁剪。上游 walk 是 probe-then-fallback，缺帧自动回退站立图（`walk.ts`） |
| `locales/*.json` 之外的 i18n 资源 | 只锁 en；`i18n.ts` 的 `import.meta.glob` 已补丁为空表回退内置 en |
| `server/`、`electron/`、`hooks/`、`better-sqlite3`、`express`、`ws` | 上游服务端与认证链路，DSH 侧一律不接 |

## 改动范围

见 `PATCHES.md`：只有 5 个文件、6 处最小补丁（Vite `import.meta.glob` → 空表；
资源基址前缀；sprite 基址可由外部注入）。`officeReducer.ts` / `agentManager.ts` /
`walk.ts` / `rooms.ts` / `Character.tsx` **一行未改**。

## 精选资源清单

`packages/dsh-cohub/assets.generated.json`（127 项，18.28 MB）逐条登记
`{ path, mime, bytes, sha256, source }`，`path` 相对 `vendor/claude-office/public/`。
后端据此注册 `GET/HEAD /api/cohub/office/assets/claude-office/<rel>` 的精确 allowlist。
