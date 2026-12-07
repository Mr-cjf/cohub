# CoHub 共用浏览器设置

本包为 Codex 与 OpenCode 共用设置页面提供仅绑定本机回环地址的预览服务和受校验的配置读写接入层。无需额外依赖。

## 本地源码运行

在仓库根目录执行：

```sh
npm run config:web -- --project <项目目录>
```

省略 `--project` 时固定使用当前工作目录。终端打印的 `http://127.0.0.1:<port>/#token=...` 是本机操作者专用入口；不要分享、复制到 issue、截图或提交版本控制。令牌使用 URL fragment，不会附加到服务请求或 Referer。页面读取 fragment 后会立即移除；若刷新后失去授权，请重新从终端启动链接打开。退出终端服务后页面不可用；重启会生成新端口和令牌，需使用新的链接。

当前包直接使用 `src/adapters/codex.mjs`、`src/adapters/opencode.mjs` 中的显式命名适配器，以及 `public/index.html`、`public/app.js`、`public/style.css` 页面资源。API 不接受真实文件路径。OpenCode 使用启动用户的 home；Codex 默认遵循 `CODEX_HOME`，未设置时使用 `~/.codex`。代码调用者显式传入 `homeDir` 时，Codex 仍使用该隔离 home 下的 `.codex` 与 `.config`。

Codex 的相对 `CODEX_HOME` 和 `COHUB_CONFIG` 均以启动进程的工作目录解析；`--project` 只决定项目 `.codex/cohub.json` 的位置，不改变这两个环境路径的基准。legacy、user、project 配置文件允许缺失，且其存在状态参与 revision；显式指定的 `COHUB_CONFIG` 必须存在，否则预览与保存返回 422，与宿主的拒绝回退规则一致。

## 读取、校验与并发写入

预览只返回目标路径、版本摘要、已声明字段及合成后的角色值和警告，不回显未识别配置对象。写入只接受已声明角色/字段的 `set` / `delete` 变更；内容采用严格 UTF-8 JSON 读取、路径符号链接拒绝、同目录独占临时文件、同步关闭后原子重命名。文件解析、目标、revision 或适配器校验失败时不会提交该次写入。

revision 涵盖各只读合并配置层的文件身份、存在状态与完整字节内容；`If-Match` 不符时返回 409。写入按目标文件在当前 Node 进程内串行处理，并在替换前复查 revision；这不是跨进程原子 CAS。如果其他进程同时修改文件，需重新读取并由操作者确认后再保存。保存之后请在新会话或重启宿主，以验证最终生效配置。

运行测试：

```sh
npm run test:settings
```
