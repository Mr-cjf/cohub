# dsh-go 模型配置面板

CoHub 的 `model-config` 面板位于 dsh-go 的插件设置入口「CoHub 模型配置」（`settings.items`，`group: ai`，`kind: panel`）、插件自己入口（`placement: plugin`）、「全部功能」和会话详情页插件标签。设置项 ID 为 `model-config-entry`，目标面板 ID 为 `model-config`，避免跨插槽 ID 重复。该入口不接管或替换现有泛用「CoHub 代理」页。旧 App 不认识新入口时仍可使用原有面板位置。

面板读取 Host `SettingsForms.describe()` 中 `ns: "cohub"` 的生效 `value.skills` 与 `revision`，编辑每条技能路由的 `provider`、`model`、`maxTokens` 和 `reasoningEffort`。路由选择器用于逐条编辑，表单只提交选中的那一条；「新增角色路由」是独立表单，只追加新路由，不改动已有路由。空 `skills: []` 时，在「新增角色路由」中选择内置角色，填写明确的 Provider 和 Model 后保存。候选与角色目录共用 `COHUB_SKILLS` 正源；已配置角色不重复显示，不新增角色或改变权限档位。「不新增角色路由」用于仅编辑现有路由；缺少 Provider / Model、无效角色或同名角色会拒绝整次保存。

Provider、Model 优先以宿主可用模型目录生成下拉选项（`ctx.llm.listProviders` / `listModels`，其次 `modelController.catalog()`）：切换 Provider 自动匹配该 Provider 的可用模型并刷新 Model 与推理强度选项；目录不可用或读取失败时回退手动输入，已配置但不在目录中的 Provider / Model / 推理强度值仍保留在下拉中。推理强度为下拉选择，首项「默认（不指定）」写回空值、不写入 `reasoningEffort`，其余档位来自模型目录或 `resolveModelInfo` 的 `reasoning.efforts`；最大输出使用「留空使用默认」占位，并显示默认值提示与用途说明（单次回复最多生成的 token 数，留空用角色默认，例如 `co-planner` 为 4096）。新增角色路由表单同样提供 Provider / Model 下拉联动与推理强度选择。

保存时以 `settings.mutate("cohub", [{ op: "set", path: ["skills"], value: newSkills }], revision)` 提交完整路由数组；其它字段（包括 `outputContract`）按原路由保留。提交的是用户读取表单时的 revision，而不是保存时临时读取的新版本；并发更新会在本地比较或服务端 CAS 校验时拒绝，面板显示「未保存」，点击「重新读取」后再编辑。保存成功返回刷新与提示两个效果。配置为 volatile：保存后下一次委派调用即使用新路由，正在执行的一次仍使用起始快照，无需重载插件或重启宿主。

面板通过 `ctx.get("settings")` 取得 Host 服务，以服务的 `writable` 判断只读（不是 descriptor 字段）。Settings 服务、cohub 描述、版本或 `mutate` 能力缺失时显示 unsupported；只读时明确拒绝保存。面板不把 storage 草稿当作生效配置，也不修改 agent preset 或挂载 `tool-cordis`。
