# dsh-go 模型配置面板

CoHub 的 `model-config` 面板位于 dsh-go 的「全部功能」和会话详情页插件标签。面板读取 Host `SettingsForms.describe()` 中 `ns: "cohub"` 的生效 `value.skills` 与 `revision`，编辑每条技能路由的 `provider`、`model`、`maxTokens` 和 `reasoningEffort`。

保存时以 `settings.mutate("cohub", [{ op: "set", path: ["skills"], value: newSkills }], revision)` 提交完整路由数组；其它字段（包括 `outputContract`）按原路由保留。提交的是用户读取表单时的 revision，而不是保存时临时读取的新版本；并发更新会在本地比较或服务端 CAS 校验时拒绝，面板显示「未保存」，点击「重新读取」后再编辑。保存成功返回刷新与提示两个效果。

面板通过 `ctx.get("settings")` 取得 Host 服务，以服务的 `writable` 判断只读（不是 descriptor 字段）。Settings 服务、cohub 描述、版本或 `mutate` 能力缺失时显示 unsupported；只读时明确拒绝保存。面板不把 storage 草稿当作生效配置，也不修改 agent preset 或挂载 `tool-cordis`。
