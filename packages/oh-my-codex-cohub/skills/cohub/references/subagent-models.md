# 子代理模型配置与原生派发

本参考集中给出配置与唯一操作示例；调度规则以[效率规范](efficiency.md)为唯一规则源，角色指令以各 `skills/co-*/SKILL.md` 为准。

## 唯一全局配置

角色模型配置只影响子代理，不改变主会话，使用唯一全局 JSON 文件：

- 默认路径：`${CODEX_HOME:-~/.codex}/oh-my-codex-cohub/config.json`。
- `COHUB_CONFIG` 必须使用绝对路径指定唯一的全局配置文件，相对路径会被拒绝。
- 设置 `CODEX_HOME` 时也必须使用绝对路径，相对路径会被拒绝。
- 不使用项目文件或旧配置；`--config` 仅用于独立 CLI 诊断（`scripts/resolve-agents.mjs`），不用于 `cohub_prepare_agent` 或正常派发。

配置仅读取 `subagents.defaults` 与 `subagents.roles.<role>` 中的 `model`、`reasoning_effort` 字段；先合并同层 `defaults`，再由同层角色字段覆盖。字段缺失保持已有值，字段设为 `null` 清除该字段的 CoHub 覆盖并回到原生继承。旧版 `agents` 字段不执行、不映射。以下仅为结构模板，不是模型推荐：

```json
{
  "subagents": {
    "defaults": {
      "model": null,
      "reasoning_effort": null
    },
    "roles": {
      "co-explorer": {
        "model": null,
        "reasoning_effort": null
      }
    }
  }
}
```

正常派发无需手写 `runtime-caps.json`；实时能力来自 `list_agent_models({})` 原始输出和真实 spawn 工具描述/`inputSchema`，`runtime-caps.json` 仅供独立 CLI 诊断。不提供静态模型映射或推荐表，也不假定所有模型使用同一个最高档；配置无效、模型或强度不可用、角色未知时必须明确阻断，不可静默降级。

## 真实工具发现与 cohub-agents MCP

本版本实测 `cohub-agents` 原生注册可用：`mcpServerStatus/list` 可列出 `cohub_prepare_agent` 与 `cohub_audit_agent`。安装声明不等同于当前会话实际可用，派发前必须检查当前 `ALL_TOOLS`（或 `mcpServerStatus/list` / MCP 状态）具备以下真实可调用工具：

- `list_agent_models`（或 `multi_agent_v1__list_agent_models`）
- `multi_agent_v1__spawn_agent` 或 `spawn_agent`（需有可用 `inputSchema` 或 `description`）
- `mcp__cohub_agents__cohub_prepare_agent`
- `mcp__cohub_agents__cohub_audit_agent`

`mcp__codex_app__read_thread` 为可选线程回读工具；不可用时 audit 将实际值留作 `unverified`。若代理工具未加载或缺失，停止显式派发并提示用户检查插件/MCP 状态后重开新会话；不要手写项目路径或重复注册同名 MCP，也不得把不声称已委派的等价安全路径误报为委派成功。

`.mcp.json` 注册 `cohub-agents` 服务（`node ./mcp/agents_server.mjs`，白名单转发 `COHUB_CONFIG`、`CODEX_HOME`），暴露两个真实工具：

### `cohub_prepare_agent({role, modelList, spawnTool, inherited?})`

- 每次调用都会读取唯一全局配置，不缓存旧配置或解析结果。
- `modelList`：传 `list_agent_models({})` 的原始列表文本或结构，不得手填静态模型表。
- `spawnTool`：传当前 `ALL_TOOLS` 中真实 spawn 工具的 `{name, description?, inputSchema?}`；可同时提供 `description` 与 `inputSchema`，服务端以 `inputSchema` 为准。
- `inherited?`：可选的当前原生继承值。
- 返回 `{plan, configPath, configPresent, warnings}`；`plan` 含 `role`、可选的 `model`/`reasoning_effort`、`spawnArgs`、`source` 与可选 `fieldSources`。
- 默认全局配置不存在时返回 `configPresent: false` 并保持原生继承（带 `warnings`）；显式 `COHUB_CONFIG` 缺失、配置无效、角色未知或模型/强度不在当前能力中时返回错误并阻断，不得 spawn。工具缺失时必须明确阻断显式派发并提示用户，不可静默降级；不宣称强制劫持宿主 spawn。

### `cohub_audit_agent({taskId, plan, configPath, receipt?, thread?, inherited?, failed?})`

- 只传筛选后的 `receipt={agent_id, model?, reasoning_effort?}` 与 `thread={id, model?, reasoningEffort?}`，`inherited?` 为顶层可选可信继承基线；不传完整回执、线程、prompt、turns 或日志。
- 需要读取宿主线程时调用 `mcp__codex_app__read_thread({threadId, includeTurns:false, includeOutputs:false})`，再只筛选上述线程字段。
- 返回包含 `requested`、`actual`、`status`、`agentId`、`evidence`（以及可选的 `note`）。
- `status` 只能是 `confirmed` / `unverified` / `mismatch` / `failed`：`confirmed` 表示观测到的实际值与请求匹配；`unverified` 表示实际值未知、无法读取或纯继承缺少可信 `inherited` 基线（未知不是启动失败）；`failed` 表示启动失败或缺少有效 `agent_id`；`mismatch` 表示观测值/计划冲突或与请求不符。
- `plan` 与 `spawnArgs` 是请求值，不是已确认的实际值；只有回执或线程观测匹配后才能记为 `confirmed`。spawn 已返回有效 ID 后若 audit 失败或结果无效，保留该 `agentId` 并记 `unverified`，已启动未核验不重派。

## 原生 spawn 参数规则

- 原样提交 `plan.spawnArgs` 与完整任务消息，不混用 fork 参数。
- 原生 fork 控制优先使用 `fork_turns: "none"`；其次支持 `fork_context: false`；两者都不支持时，仅当工具明确声明无 fork 的 `direct` 模式才直接传 `model`/`reasoning_effort`。
- 仅当所选无 fork 模式支持时才传 `model`/`reasoning_effort`；未配置有效覆盖时保持原生继承。
- MCP 2025-06-18 返回 `structuredContent` 与文本，旧版只返回文本；调用方须处理 `isError`，优先 `structuredContent` 并在缺失时回退到文本 JSON。

## 唯一 JS 操作示例（functions.exec，无动态 import）

V8 不能 `import` 时，将下方示例原样粘贴到 `functions.exec` 并替换 `taskId`、`role`、`message`；示例使用顶层 `await`，仅通过 `text(...)` 输出 JSON（`agentId`、`role`、`requested`、`actual`、`status` 与安全错误码 `error`），不回显原始响应、任务文本或配置原文。示例不替代宿主，不读取文件、禁止 `eval`、动态 `import` 与自动执行外部脚本。

```js
// functions.exec：替换 taskId/role/message 后运行；不 import、不读配置文件、不打印配置原文。
const taskId = "task-id", role = "co-fixer", message = "完整任务指令（目标、writeScope、验收）";
const inherited = undefined; // 宿主提供可信基线时改为 { model, reasoning_effort }
const pick = (...names) => (Array.isArray(ALL_TOOLS) ? ALL_TOOLS : ALL_TOOLS?.tools ?? []).find((t) => names.includes(t.name) && typeof tools?.[t.name] === "function");
const [list, spawn, prepare, audit, read] = [
  pick("list_agent_models", "multi_agent_v1__list_agent_models"), pick("multi_agent_v1__spawn_agent", "spawn_agent"),
  pick("mcp__cohub_agents__cohub_prepare_agent"), pick("mcp__cohub_agents__cohub_audit_agent"),
  pick("mcp__codex_app__read_thread"),
];
let agentId = null, requested = null, actual = { model: null, reasoning_effort: null }, status = "failed", error = null;
const parse = (text) => { try { return JSON.parse(text); } catch { return text; } };
const unwrap = (r) => {
  if (r?.isError) throw new Error(/collab spawn failed:\s*agent thread limit reached|agent thread limit reached|capacity/i.test(JSON.stringify(r)) ? "capacity_unavailable" : "mcp_error");
  if (r?.structuredContent !== undefined) return typeof r.structuredContent === "string" ? parse(r.structuredContent) : r.structuredContent;
  const texts = (r?.content ?? []).filter((b) => b.type === "text").map((b) => b.text);
  const json = texts.map(parse).find((v) => typeof v !== "string");
  return json ?? (texts.length ? texts.join("\n") : typeof r === "string" ? parse(r) : r);
};
try {
  if (!list || !spawn || !prepare || !audit || !(spawn.inputSchema || spawn.description)) throw new Error("missing_agent_tools");
  const modelList = unwrap(await tools[list.name]({}));
  const spawnTool = { name: spawn.name, ...(spawn.description ? { description: spawn.description } : {}), ...(spawn.inputSchema ? { inputSchema: spawn.inputSchema } : {}) };
  const prep = unwrap(await tools[prepare.name]({ role, modelList, spawnTool, ...(inherited ? { inherited } : {}) }));
  if (!prep?.plan) throw new Error("prepare_failed");
  requested = { model: prep.plan.model ?? prep.plan.spawnArgs?.model ?? null, reasoning_effort: prep.plan.reasoning_effort ?? prep.plan.spawnArgs?.reasoning_effort ?? null };
  let raw = null; try {
    raw = unwrap(await tools[spawn.name]({ message, ...prep.plan.spawnArgs }));
    if (typeof raw === "string" && /capacity_unavailable|collab spawn failed:\s*agent thread limit reached|agent thread limit reached|capacity/i.test(raw)) error = "capacity_unavailable";
  } catch (e) {
    error = /capacity_unavailable|collab spawn failed:\s*agent thread limit reached|agent thread limit reached|capacity/i.test(String(e?.message ?? e?.error ?? e)) ? "capacity_unavailable" : "spawn_failed";
  }
  const receipt = Object.fromEntries(["agent_id", "model", "reasoning_effort"].filter((k) => typeof raw?.[k] === "string").map((k) => [k, raw[k]]));
  agentId = receipt.agent_id ?? null;
  if (agentId) {
    let thread; if (read) try {
      const data = unwrap(await tools[read.name]({ threadId: agentId, includeTurns: false, includeOutputs: false })), t = data?.thread ?? data?.threads?.find((x) => x.id === agentId) ?? data;
      if (t?.id === agentId) thread = { id: t.id, ...(typeof t.model === "string" ? { model: t.model } : {}), ...(typeof (t.reasoningEffort ?? t.reasoning_effort) === "string" ? { reasoningEffort: t.reasoningEffort ?? t.reasoning_effort } : {}) };
    } catch {}
    try {
      const out = unwrap(await tools[audit.name]({ taskId, plan: prep.plan, configPath: prep.configPath, receipt, ...(thread ? { thread } : {}), ...(inherited ? { inherited } : {}) }));
      requested = { model: out.requested?.model ?? requested?.model ?? null, reasoning_effort: out.requested?.reasoning_effort ?? requested?.reasoning_effort ?? null }; actual = { model: out.actual?.model ?? null, reasoning_effort: out.actual?.reasoning_effort ?? null }; status = ["confirmed", "unverified", "mismatch", "failed"].includes(out.status) ? out.status : "unverified"; agentId = out.agentId ?? agentId;
    } catch { status = "unverified"; error = "audit_failed"; actual = { model: null, reasoning_effort: null }; }
  } else { status = "failed"; error ??= "spawn_failed"; try { unwrap(await tools[audit.name]({ taskId, plan: prep.plan, configPath: prep.configPath, failed: true, ...(inherited ? { inherited } : {}) })); } catch {} }
} catch (e) { status = "failed"; error = e?.message === "missing_agent_tools" ? "missing_agent_tools" : "prepare_failed"; }
text(JSON.stringify({ agentId, role, requested, actual, status, ...(error ? { error } : {}) }));
```

MCP 2025-06-18 的 `structuredContent`+文本与旧版纯文本均由示例兼容；`isError` 只输出固定安全错误码，不转发原始错误正文或响应内容。容量不足（如 `collab spawn failed: agent thread limit reached`）必须输出 `status: "failed"` 与 `error: "capacity_unavailable"`，表示未启动：外层队列保留任务意图，待槽位释放后重新读取配置并重新探测能力，再重新 prepare，不可在同一流程内盲重派。

`taskId` 语义：同一次派发内同一个 `taskId` 只用于只读复核（`cohub_audit_agent`）；已启动后明确重派必须先回收旧写权（`writeScope`）并换用带 attempt 序号的新 `taskId`（保留新旧对应关系）；失败未启动（含 `capacity_unavailable`）可沿用同一 `taskId` 重新准备。

每次队列补位、重试或配置变化后，先重读唯一全局配置并重新探测能力，再运行同一流程，绝不复用旧计划。`scripts/dispatch-agent.mjs` 的 `dispatchAgent({ taskId, role, message }, { tools, ALL_TOOLS, inherited? })` 仅供支持直接加载 JS 的宿主封装调用；它不是插件自动拦截器，不直接加载脚本的宿主使用上方真实工具示例。队列只缓存任务意图，`resume_agent`/`send_input` 不是新 spawn，重派、恢复与 `mismatch` 处置统一遵循[效率规范](efficiency.md)。

## 独立 CLI 诊断

`scripts/resolve-agents.mjs` 仅用于独立 CLI 诊断，不启动子代理，也不参与 `cohub_prepare_agent` 或正常派发；`--config` 与 `runtime-caps.json` 仅在此诊断场景使用：

```sh
node scripts/resolve-agents.mjs --roles co-explorer,co-oracle --cwd . --capabilities runtime-caps.json
```