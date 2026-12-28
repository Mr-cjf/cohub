# 子代理复用：宿主原生冷续聊证据记录

- 日期：2026-12-28
- 证据目录：`/tmp/cohub-real-reuse-b056b764/`
- 核验方式：只读落盘证据，实际计算文件字节数、SHA256 与 session id。

## 实际文件数据

| 文件 | 字节数 | SHA256 |
| --- | --- | --- |
| phase-a.txt | 32 | `0ae9b32422f8a598ff62f274722e21012e048e65b65e06b8a9ff626fbf816f33` |
| phase-b.txt | 32 | `0ae9b32422f8a598ff62f274722e21012e048e65b65e06b8a9ff626fbf816f33` |

- 两文件 SHA256 一致，且等于预期值 `0ae9b32422f8a598ff62f274722e21012e048e65b65e06b8a9ff626fbf816f33`：通过。
- A 侧（phase-a.txt / evidence-a.json）session id：`eac7ea9a-ba57-4675-b712-2bf3bee1f8e7`；B 侧（phase-b.txt / evidence-b.json）session id：`eac7ea9a-ba57-4675-b712-2bf3bee1f8e7`；两段一致：通过。
- 核验通过项：7/7（文件非空、两文件 hash 均为预期、两 hash 一致、A/B session id 均为预期且一致）。

## 结论与边界

- 宿主原生续聊测试通过：这是已安装旧 cohub 宿主的原生冷续聊能力，由主代理原生 send_message 对已终态原 child 唤醒。
- B 段第二条消息未提供目录/nonce 且禁止读 A；本记录仅核验落盘证据，不能声称独立证明未读操作（原会话可见回执另证）。
- 上述结论不等同新 0.25.0 插件 stop/resume 全链真实模型验收；后者已有集成自动测试，隔离仍另验。
