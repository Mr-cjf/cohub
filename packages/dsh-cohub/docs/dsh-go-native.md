# dsh-go 原生胶囊

`dshGo` 清单在输入框上方提供「复盘对话」胶囊。点按后由 App 直接执行静态命令效果 `cohub-review`，对应 CoHub 已注册的 `/cohub-review`；不经过插件 JS，也不会自动发送普通文本。

验证清单：

```sh
node "$HOME/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs" packages/dsh-cohub --load
node packages/dsh-cohub/test/dsh-go-manifest.mjs
```
