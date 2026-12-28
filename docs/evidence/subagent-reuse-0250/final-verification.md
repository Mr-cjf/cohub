# dsh-cohub 0.25.0 最终验收记录

## 结论与交付范围

- Timeline：`tree-38fc6f9ad2d64cfa / commit-push`。
- 最终自动验收：**87/87 个测试脚本退出 0，0 失败，0 未执行**；build、src / 0.2 / test 三组类型检查、schema 均退出 0。
- 原始验收完成于 `2026-12-28T03:31:36.906Z`；证据目录为 `/tmp/cohub-final-87-20261228T032915Z/`。本次 Git 交付只读取并核对这些证据，**没有重新执行 87 项，也没有修改功能源码**。
- `git fetch origin` 退出 0；校准后 `origin/main` 仍为 `1d866bf3faf084104413e71aa1c6599f26505a22`。本段只提交并推送 `feat/subagent-reuse-0250`，不 merge main、不打 tag、不 npm publish、不安装生产 profile。
- package、lock 顶层、lock `packages[""].version`、README 首屏版本锚点均为 `0.25.0`；CHANGELOG 已有对应条目。

## 命令、退出码与证据索引

以下记录来自既有日志和逐文件结果，不将本次只读核对冒充重新测试。命令工作目录为 `/root/workspace/cohub/.agents/worktrees/cohub-reuse-0250/packages/dsh-cohub`。

| 验收项 | 已有日志对应命令 | 退出码 | 原始证据（相对于上述临时证据目录） |
| --- | --- | --- | --- |
| 完整构建 | `bun run build`，展开命令见 `build.log:1` | 0 | `build.log:1-14`、`build.exit:1` |
| 源码类型检查 | `bun run typecheck:src` → `bunx typescript@5.9.3 --noEmit -p tsconfig.typecheck.json` | 0 | `typecheck-src.log:1`、`typecheck-src.exit:1` |
| 0.2 运行时类型检查 | `bun run typecheck:0.2` → `bunx typescript@5.9.3 --noEmit -p test/tsconfig.runtime-0.2.json` | 0 | `typecheck-0.2.log:1`、`typecheck-0.2.exit:1` |
| 测试类型检查 | `bun run typecheck:test` → `bunx typescript@5.9.3 --noEmit -p test/tsconfig.typecheck.test.json` | 0 | `typecheck-test.log:1`、`typecheck-test.exit:1` |
| schema | `bun run lint:schema` → `bun run scripts/guard-schema.ts` | 0 | `schema.log:1-2`、`schema.exit:1` |
| 分批逐文件完整测试 | `node --no-warnings <包目录>/test/<manifest.files[].name>` | 每项均为 0 | `results/01.json` 至 `results/87.json`，各自的 `log` 字段指向完整输出 |
| 本次只读复核 | Node 脚本核对 manifest SHA、87 项结果及其源码 SHA、测试发现清单、当前四个 bundle SHA、共享常量同步内容 | 0 | `/tmp/cohub-0250-delivery-evidence-recheck.json`；控制台 `EVIDENCE_RECHECK_EXIT=0` |
| 空白与补丁检查 | `git diff --check` | 0 | 本次控制台 `DIFF_CHECK_EXIT=0` |

构建日志确认：18 个 skill 定义、18 角色 / 5 档位 / 2 团队目录生成完成；schema guard 检查 12 个文件（含 defineTool 调用）、61 个 TypeScript 文件通过。`src/client/role-catalog.data.js` 是正常 build 生成的已跟踪同步产物；不强制加入被忽略的 `lib/` 或 `src/skills.ts`。

## 分批执行与 test:all 的等价范围

- 权威清单由临时 `make-manifest.mjs:7-16` 生成：只枚举 `test/` 顶层 `.ts` / `.mjs` / `.cjs`，排除 `tsconfig*` 并排序，共 87 项。
- 仓库统一入口 [test-all.mjs:23–27](/root/workspace/cohub/.agents/worktrees/cohub-reuse-0250/packages/dsh-cohub/scripts/test-all.mjs#L23-L27) 不传过滤词时使用同一发现条件；其实际子进程参数见 [test-all.mjs:37–44](/root/workspace/cohub/.agents/worktrees/cohub-reuse-0250/packages/dsh-cohub/scripts/test-all.mjs#L37-L44)。本次只读比较确认当前发现清单与 manifest **逐项、顺序完全相同**。
- 分批 runner 为临时 `run-group.mjs`：接收零基 `[start,end)` 范围；每文件单独启动同一 Node 可执行文件、同一参数 `--no-warnings`、同一包工作目录，落盘输出并记录真实退出码。已有结果会跳过；超组预算会明确记为 `NOT_RUN`，而不是算通过。最终逐项核对没有 `NOT_RUN`、缺失结果、错误退出、清单或源码 hash 漂移。
- 这是**无过滤 test:all 的完整文件范围及逐文件执行命令等价验收**，不是声称执行过一次不间断的 `bun run test:all`。分批 runner 另有组级预算、日志落盘和跳过已记结果行为；现存文件不记录每次 shell 调用的具体 start/end 组合，故不编造分组历史。
- `summary.json:5-9` 为汇总，`summary.json:33-38` 为 build / schema / typecheck 退出码；本次同时复核全部 87 个原始结果的 `rel`、`sha256`、`exit=0`、`ok=true`，而非仅信任汇总数字。

| 指纹对象 | SHA256 |
| --- | --- |
| 完整 `manifest.json` 原始字节 | `c639bb688613dcfb2140ba7b77eaeda88e9d268ee616f4733c759e780325122c` |
| 排序后的 87 项 `rel`，每项一行并保留末尾换行 | `649cdf233c1716dbd5fda29cc9ecb4edb1a4d0b05cb1256a3b41ec74f7b812fc` |
| 仓库 `scripts/test-all.mjs` | `7dde1e0d8bdbdc83ce7be8364a4edef33234989f71fab141e8d0f5bef1711303` |
| 临时 `run-group.mjs` | `c81693ef82052c2c8d186332cf92fa3aca1545c49be1425c427217b482ecc844` |
| 依 manifest 顺序解析 87 项结果后 `JSON.stringify`、逐项换行含末尾换行 | `e723ae71e6931e2f7949eb91a72a24599655008d0ffc97b0f878d132633ce475` |

Node 版本为 `v24.22.3`。87 个测试源文件的逐项 SHA256 均保存在 manifest；本次复核与当前文件一致。以上哈希仅用于证据完整性，不代替测试。

## 最终构建产物

| 产物（包内相对路径） | SHA256 | 字节数 |
| --- | --- | ---: |
| `lib/index.js` | `422d9caf8d081f2dd44b1ea50b871659fa4f46913bc17fbc791868c510ac171b` | 1164984 |
| `lib/client.js` | `6f2e32bfbb8a8d17ac94732ef075c8575ff36a8c6ac740acc564aa66329a989f` | 477778 |
| `lib/co-cordis-plugin.js` | `ac5792a8d7c2f5994c9907a1e246829f0d0a3bc2967bfa6bb8911b6576902c34` | 41515 |
| `lib/lead-tools.js` | `cde88054badc38519424b74cc821b3bd4f17351d80ef577a52ecdc5382550c00` | 3527 |

`summary.json:10-32` 与 `lib-sha256.txt:1-4` 一致；`libChangedByBuild=[]`，`hash-drift.json:3` 为 `drift=[]`；本次对当前产物重新计算 SHA256 亦无漂移。

## 隔离运行时与原生 same-child 证据的真实边界

1. [isolated-mount.md:7–32](/root/workspace/cohub/.agents/worktrees/cohub-reuse-0250/docs/evidence/subagent-reuse-0250/isolated-mount.md#L7-L32)：独立端口临时实例真实加载；工具 schema 的 message / idempotencyKey / continuationId / resume / listed 五项断言全真，实例退出 0，既有生产实例仍存活。**仅覆盖加载、schema / 元数据与清理**，不是外部模型 stop/resume 链路。该次隔离记录的主 bundle 为 `1d5917d4…`，早于本次最终 `422d9caf…`；不能声称最终 bundle 又完成了一次隔离挂载，也不能用旧指纹替换最终指纹。
2. [native-continuation.md:7–22](/root/workspace/cohub/.agents/worktrees/cohub-reuse-0250/docs/evidence/subagent-reuse-0250/native-continuation.md#L7-L22)：已有宿主原生 `send_message` 冷续聊的两阶段文件副作用；A/B 均为同一 child session `eac7ea9a-ba57-4675-b712-2bf3bee1f8e7`，文件均 32 字节、SHA256 相同，7/7 证据核验通过。**这是已安装旧 cohub 宿主的原生能力，不是新 0.25.0 控制工具全链验证**；记录本身亦不独立证明禁止读 A 的行为约束。
3. 新插件的 park、续作 tracker / service、控制工具、Host 事件接线、同进程工具策略恢复、现场注入及相关竞态 / 清理边界由本次 87 项自动验收中的相应脚本覆盖；这些自动测试含桩或合成事件，不替代真实外部模型 E2E。
4. **未完成覆盖：新 0.25.0 插件驱动真实外部模型经历完整超时 → stop 裁决 → 原 child resume → 独立 continuation 结果读取的端到端验收。** 不承诺跨进程重启恢复；没有同进程原策略时必须拒绝，不能静默改建会话。

## 交付核对说明

- 共享常量副本首两行是生成器告示；移除该告示后与权威源内容完全一致。首次简单逐字节比较将这两行误判为不一致、核验命令退出 1；读取两文件确认原因后，改为核对生成头与正文边界，第二次核验退出 0。未因此修改源码或重跑测试。
- 本次环境未提供 `pwsh`；已有验收由 Node / Bun 完成，本段沿用现有工具，不安装额外执行器、不再重建。
- 原始逐项日志和完整 manifest 保存在 `/tmp`，不是版本控制内的长期完整原始档案；本报告保存其路径、结果、指纹和覆盖边界。临时目录若被清理，仅凭本报告无法还原完整日志。
- commit 后的分支 SHA、远端 `ls-remote` 一致性、clean 状态及静态 `prepublish-check` 结果由交付回执与 `/tmp/cohub-0250-delivery-*` 日志记录，避免为回填提交自身 SHA 再产生第二次提交。
