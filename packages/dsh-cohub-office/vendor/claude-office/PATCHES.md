# 对上游 Claude-Office 的最小补丁清单

基线：`W17ant/Claude-Office@ff2b52f530ebaa30ca8a48445ec7384d1fbf43a6`。
执行者：`packages/dsh-cohub/scripts/patch-upstream.mjs`（幂等，可重复执行）。

**原则**：只做「让上游能在 DSH 宿主里被 Bun 打包 + 资源走认证端点」这两件事。
行为分支（BFS 找位、走路、茶歇、到门离场）一律保留上游实现，不在这里改。

| # | 文件 | 改动 | 为什么 |
|---|---|---|---|
| 1 | `src/config.ts` | `import.meta.glob('../office.config.json')` → `{}` | `import.meta.glob` 是 Vite 专属；Bun/DSH 侧没有 `office.config.json`，空表即回退上游内置默认值 |
| 2 | `src/i18n.ts` | `import.meta.glob('../locales/*.json')` → `{}` | 同上；只锁 en，回退内置目录（未 vendor 多语言大套图） |
| 3 | `src/theme.ts` | 新增 `assetUrl` / `spriteBaseForRole` 导入；`getSpriteDir()` 与 `getRoomImage()` 的资源路径加认证前缀；`getSpritePath()` 的基址改为 `spriteBaseForRole(role) ?? getCharacterBaseForRole(...)` | 资源必须走 `/api/cohub/office/assets/claude-office/*`（同源、不回源站、不走 CDN）；且 **spriteBase 由调用方按模型选择**，role 只负责 name/hat |
| 4 | `src/theme.ts` | `getRoomImage()` 只返回默认主题 `office-day.png` / `office-night.png` | DM 粉丝皮不在 MIT 覆盖范围，不 vendor，直接删掉该分支（不是"换授权"） |
| 5 | `src/components/FurnitureRenderer.tsx` | 家具 sprite URL 包一层 `assetUrl(...)` | 家具图同属认证资源；上游 `ASSETS[...].path` 是 `/sprites/...` 绝对路径 |
| 6 | `src/agentManager.ts` | 仅新增导出常量 `EFFECT_SPRITE_BASE`（不改变行为） | 便于下一阶段接线时统一前缀；`/sprites/effects/*` 字面量保持上游原样 |
| 7 | `src/officeReducer.ts` | `OfficeEnv` 新增可选 `roster` / `activeRoles`；新增内部 action `roster_idle` | DSH 固定名册需要「DSH 只给工作信号、上游只管演出」：`roster` 标记常驻人，`activeRoles` 标记当前有任务的人 |
| 8 | `src/officeReducer.ts` | `completeAgent`：`roster` 内的人不走出门，改 `schedule(roster_idle, 1000ms)`；`agent_completed` 的 `MIN_VISIBLE_TIME` 30s 门只对非名册人生效 | 名册人完成要即时反馈并回岗，不再有「不足 30 秒排队」或「在门口工作」 |
| 9 | `src/officeReducer.ts` | `agent_working`：`roster` 内非 working 的人先 `walkTo(desk)` 再落 pendingStatus；`roster_idle`：随机主办公室路点 + `computePath` 原生巡游（state=`coffee-break`） | 复用上游 `walkTo`/BFS/咖啡巡游，不手写第二套移动状态机 |
| 10 | `src/officeReducer.ts` | `stepOffice`：到桌 idle/working 判定看 `roster`/`activeRoles`；随机茶歇条件追加 `!activeRoles.has(id)`；到门剪除追加 `!roster.has(id)` | 有任务的人不随机离岗休息；常驻人不会被当离场者删掉（座位/meta 保留） |
| 11 | `src/officeSpriteOverride.ts` | `OfficeAssetContext` 新增可选 `skinFrame?: (roleId, direction) => OfficeSkinFrame \| null`，并导出 `OfficeSkinFrame` / `OfficeSkinFrameLookup` 两个类型 | 让调用方按**模型身份**给原生 sprite 层注入「社区原画单帧」；per-root 走 context，不做全局 map |
| 12 | `src/components/Character.tsx` | 新增 `SKIN_FRAME_PLACEHOLDER`；`standingSrc` 在有皮肤帧时不请求 Claude-1 皮肤、`spriteSrc` 不调 `walkFrame`；皮肤帧存在时 `piece` 置 null（帽子锚点量不到）；`.char-sprite-stack` 渲染取景 `<span class="char-skin-frame">` 并给 stack 同高基准 | 换皮只换"画什么"，朝向仍由原生 `directionRef` 决定；素材没有步行帧，所以**不探测 walk1..4**、不伪造连续步态 |

**未改动**：`rooms.ts`、`walk.ts`、`officeReducer.ts` 的移动/BFS/茶歇逻辑、
`ResilientImg.tsx`、`SpeechBubble`/`EffectBubble`、`styles/*.css`。

## 本阶段（B）在 bridge 里做的策略，而不是改上游

`src/client/office-upstream/dispatch-adapter.ts`（纯 runtime，可被 Node 测试直接驱动）：

1. **原生时钟** —— `framesFromMs(ms) = ms / (1000/60)`，单帧最多补 6 帧；`stepOffice` 的 `dt` 是 60fps 帧数而非毫秒。
2. **effects 统一 dispatch** —— 每个 `OfficeResult` 都进同一个 `apply()`；`schedule` 由 dispatcher 接手并递归 `dispatch`，因此 schedule 里再产生的 effects 也不会丢。
3. **按代次/角色/root 取消** —— `bumpGeneration()` 在 mode 进 unknown/ambient 时作废旧排队；`cancelRole(id)` 在 roles 删除时清该角色定时器；`cancelAll()` 在 unmount 时停一切。
4. **roles 增删** —— `planRosterSync` 出 `add/remove`；删除时清 `agents/lobby/pendingStatus/meta`（释放原生 entity 与座位），新增走原生 `agent_spawned`。

`src/client/office-upstream/OfficeRoot.ts`：

5. **单一 rAF** —— `motion` 之外无依赖；`assetUrl`/`roles`/`runs` 抖动不重启 rAF、不清定时器（assetUrl 用 ref 持有最新值）。
6. **名册同步** —— 同一 effect 里先 `agent_spawned` 再 `roster_idle`；改名只在 state 上改 `name`，不重造 entity。

`src/client/office-upstream/run-adapter.ts`（run 快照投影）：

7. **首次历史终态不补播**、**重复 snapshot 无副作用**（内容键相同直接返回空动作）。
8. **同 role 多 active**：只有「本组件见过的 active」且「该 role 最后一个已观察 active」收到显式 terminal 才 `agent_completed`，且一角色只一次。
9. **run 消失 / mode unknown** → 不 fake complete，只 `roster_idle` 清工作意图；名册保留、不造任务。
10. **starting 空 task** 也登记并派 `agent_working`，文案用角色短标签（`runStatusText`），不丢任务、不编造任务名。

测试：`test/office-upstream.ts`（vendor 模块）、`test/office-upstream-bridge.ts`（时钟/effects/投影，假时钟）——
两者都被 `scripts/test-all.mjs` 用裸 `node` 自动发现；vendor 的 TS/JSON 解析由
`test/helpers/node-upstream-hooks.mjs` 提供（不安装依赖、不使用 bun:test）。
