# isolated-mount 证据归档（subagent-reuse-0250）

- 任务：isolated-runtime；Timeline tree=tree-38fc6f9ad2d64cfa
- 输入（仅读取）：/tmp/probe-result.json、/tmp/cohub-mount-0250-66RpJQ/{startup.log,cleanup.json,libhash.log}
- 归档：仅记录脱敏摘要，未将含真实 token 的原始日志正文写入证据。

## schema 探针（/tmp/probe-result.json）
- ok=true；source=poll#1；pid=25359；字段清单 15 项
- assertions 5/5 为 true：
  - message=true
  - idempotencyKey=true
  - continuationId=true
  - resume=true
  - listed=true

## 启动与清理（startup.log / cleanup.json）
- startup.log 共 6 行：custom-role/team-preset 同步与 watcher 启动
- dsh web 监听 http://127.0.0.1:33487（token 已脱敏）；PID 25359 见 cleanup.json/probe-result.json
- cleanup.json：pid=25359，closed=true，exitResult.code=0，signal=null
- 生产实例 productionPid=15628，productionAlive=true，httpStatus=401
  （调试实例已退出；存活字段表明既有生产实例未动。3080 端口未在日志出现，归属来自任务说明。）

## libhash（libhash.log）
- 共 4 行 sha256；按任务上下文当时包为 0.25.0 记录，日志本身未含版本字段，未独立复核：
  - `6f2e32bfbb8a8d17ac94732ef075c8575ff36a8c6ac740acc564aa66329a989f`  `lib/client.js`
  - `ac5792a8d7c2f5994c9907a1e246829f0d0a3bc2967bfa6bb8911b6576902c34`  `lib/co-cordis-plugin.js`
  - `1d5917d4af2b704af8cd603711e8e67ab1d369c815cdcf4f7416cfbfa55f859e`  `lib/index.js`
  - `cde88054badc38519424b74cc821b3bd4f17351d80ef577a52ecdc5382550c00`  `lib/lead-tools.js`

## 边界与真实性
- 上述 5 项 assertions 仅覆盖工具 schema/元数据层（字段、幂等键、continuationId、resume、列表），
  不夸大为真实模型 stop/resume 全链路验收；native 副作用另见同目录 native-continuation.md。
- 脱敏扫描：startup.log 的 URL token 已替换；归档文件扫描 token/API key 模式 0 命中。
- 本次归档未构建、未提交，仅新增本文件。
