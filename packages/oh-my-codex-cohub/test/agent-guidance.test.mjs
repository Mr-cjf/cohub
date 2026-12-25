// 子代理派发指引契约测试。
//
// 静态检查 README、入口技能与参考文档，并把示例原样作为 ESM 模块在模拟宿主中运行；
// 不加载真实 Codex 会话，也不证明真实模型回显或强制宿主行为。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

const readme = () => read("README.md");
const cohub = () => read("skills/cohub/SKILL.md");
const orchestrator = () => read("skills/co-orchestrator/SKILL.md");
const efficiency = () => read("skills/cohub/references/efficiency.md");
const batch = () => read("skills/cohub/references/batch-execution.md");
const subagent = () => read("skills/cohub/references/subagent-models.md");

function readmeSubagentSection() {
  const source = readme();
  const start = source.indexOf("### 子代理模型配置");
  const end = source.indexOf("## Council 配置", start);
  assert.ok(start >= 0 && end > start, "README 应包含子代理配置与派发章节");
  return source.slice(start, end);
}

function subagentExample() {
  const blocks = [...subagent().matchAll(/```js\r?\n([\s\S]*?)```/g)];
  assert.equal(blocks.length, 1, "subagent-models 应集中保留一个 js 操作示例");
  return blocks[0][1];
}

function mcpText(payload, { isError = false } = {}) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError,
  };
}

function mcpStructured(payload, options) {
  return { ...mcpText(payload, options), structuredContent: payload };
}

function makeExampleHost(options = {}) {
  const modern = options.modern !== false;
  const wrap = (payload, isError = false) => (
    modern ? mcpStructured(payload, { isError }) : mcpText(payload, { isError })
  );
  const plan = {
    role: "co-fixer",
    model: "fixture/model-a",
    reasoning_effort: "high",
    spawnArgs: { model: "fixture/model-a", reasoning_effort: "high", fork_context: false },
    source: "user",
    fieldSources: { model: { source: "user", path: "/fixture/config.json" } },
  };
  const calls = { list: [], prepare: [], spawn: [], read: [], audit: [] };
  const auditPayload = (args) => ({
    taskId: args.taskId,
    role: args.plan?.role ?? null,
    agentId: args.receipt?.agent_id ?? null,
    configPath: args.configPath,
    fieldSources: args.plan?.fieldSources ?? null,
    requested: {
      model: args.plan?.model ?? null,
      reasoning_effort: args.plan?.reasoning_effort ?? null,
    },
    actual: { model: "fixture/model-a", reasoning_effort: "high" },
    evidence: {
      request: "explicit",
      receipt: args.failed ? "missing" : "valid",
      hostThread: args.thread ? "matched" : "not-read",
      model: args.thread ? "host-thread" : null,
      reasoning_effort: args.thread ? "host-thread" : null,
    },
    status: args.failed ? "failed" : args.thread ? "confirmed" : "unverified",
  });
  const allTools = [
    { name: "list_agent_models", description: "List live models" },
    {
      name: "multi_agent_v1__spawn_agent",
      description: "Spawn native agent",
      inputSchema: { type: "object", properties: { fork_context: { type: "boolean" } } },
    },
    { name: "mcp__cohub_agents__cohub_prepare_agent", description: "Prepare agent" },
    { name: "mcp__cohub_agents__cohub_audit_agent", description: "Audit agent" },
    { name: "mcp__codex_app__read_thread", description: "Read thread" },
  ];
  const tools = {
    async list_agent_models(args) {
      calls.list.push(args);
      return options.modelList
        ?? "Available model overrides:\n- `fixture/model-a`: fixture. Reasoning efforts: low, high.";
    },
    async mcp__cohub_agents__cohub_prepare_agent(args) {
      calls.prepare.push(args);
      if (options.prepareResponse) return options.prepareResponse;
      return wrap({ plan, configPath: "/fixture/config.json", configPresent: true, warnings: [] });
    },
    async multi_agent_v1__spawn_agent(args) {
      calls.spawn.push(args);
      if (options.spawnImpl) return options.spawnImpl(args);
      return { agent_id: "agent-99", model: "fixture/model-a", reasoning_effort: "high" };
    },
    async mcp__codex_app__read_thread(args) {
      calls.read.push(args);
      if (options.readResponse) return options.readResponse;
      return wrap({
        thread: {
          id: "agent-99",
          model: "fixture/model-a",
          reasoningEffort: "high",
          preview: "must-not-forward",
        },
      });
    },
    async mcp__cohub_agents__cohub_audit_agent(args) {
      calls.audit.push(args);
      if (options.auditResponse) return options.auditResponse;
      return wrap(auditPayload(args));
    },
  };
  return { ALL_TOOLS: options.ALL_TOOLS ?? allTools, tools, calls, plan };
}

let exampleImportSequence = 0;

async function runSubagentExample(example, host = {}) {
  const outputs = [];
  const logs = [];
  const keys = ["ALL_TOOLS", "tools", "text", "console"];
  const saved = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  globalThis.ALL_TOOLS = host.ALL_TOOLS ?? [];
  globalThis.tools = host.tools ?? {};
  globalThis.text = (value) => outputs.push(value);
  globalThis.console = {
    log: (...args) => logs.push(args),
    error: (...args) => logs.push(args),
    info: (...args) => logs.push(args),
  };
  try {
    const encoded = Buffer.from(`${example}\n`, "utf8").toString("base64");
    await import(`data:text/javascript;base64,${encoded}#${++exampleImportSequence}`);
  } finally {
    for (const key of keys) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
  assert.deepEqual(logs, [], "示例不得打印配置或原始对象");
  assert.equal(outputs.length, 1, "示例应仅调用一次 text(...) 输出精简结果");
  assert.equal(typeof outputs[0], "string", "text(...) 应输出字符串");
  return JSON.parse(outputs[0]);
}

test("入口与编排技能要求每次派发 prepare → spawn → audit 并直接使用真实工具", () => {
  const eff = efficiency();
  const sub = subagent();
  const hub = cohub();
  const orc = orchestrator();
  const r = readmeSubagentSection();

  for (const [name, text] of [["efficiency", eff], ["subagent-models", sub], ["README", r]]) {
    assert.match(text, /cohub_prepare_agent/, `${name} 必须给出 prepare 工具`);
    assert.match(text, /cohub_audit_agent/, `${name} 必须给出 audit 工具`);
  }
  assert.match(hub, /prepare\s*→\s*spawn\s*→\s*audit/);
  assert.match(orc, /prepare\s*→\s*spawn\s*→\s*audit/);
  assert.match(eff, /prepare\s*→\s*spawn\s*→\s*audit/);
  assert.match(sub, /cohub-agents/);
  assert.match(sub, /mcp__codex_app__read_thread/);
  assert.match(sub, /includeTurns:\s*false/);
  assert.match(sub, /includeOutputs:\s*false/);
  assert.match(sub, /scripts\/dispatch-agent\.mjs/);
  assert.match(sub, /dispatchAgent\(\{\s*taskId,\s*role,\s*message\s*\}/);
  assert.match(sub, /不是插件自动拦截器/);
  assert.match(sub, /不直接加载脚本的宿主|无动态 import/);
  assert.match(sub, /真实原生工具|真实工具/);
  assert.match(r, /cohub-agents/);
  assert.match(r, /mcp\/agents_server\.mjs/);
});

test("functions.exec 调用指引允许真实工具调用，不把代码当宿主并禁止危险或泄密行为", () => {
  const eff = efficiency();
  const sub = subagent();
  const joined = [eff, sub, readmeSubagentSection(), cohub(), orchestrator()].join("\n");

  assert.doesNotMatch(joined, /不要将代理调用塞进\s*`?functions\.exec/);
  assert.match(eff, /functions\.exec/);
  assert.match(sub, /functions\.exec/);
  assert.match(joined, /不替代宿主|不是替代宿主|不能替代宿主/);
  assert.match(joined, /(?:不得|禁止)[^。\n]*`?eval`?/i);
  assert.match(joined, /自动执行外部(?:文件|脚本)|执行外部脚本/);
  assert.match(joined, /(?:原始配置|配置原文)/);
  assert.match(joined, /(?:不|禁止)[^。\n]*(?:打印|回显|转发|发给模型)[^。\n]*(?:配置|原文)/);
});

test("prepare 契约：每次读全局、原始模型列表、真实 spawn 工具描述与来源", () => {
  const eff = efficiency();
  const sub = subagent();
  const r = readmeSubagentSection();

  for (const [name, text] of [["efficiency", eff], ["subagent-models", sub], ["README", r]]) {
    assert.match(text, /cohub_prepare_agent\(\{\s*role,\s*modelList,\s*spawnTool,\s*inherited\?\s*\}\)/, `${name} 缺少 prepare 参数契约`);
    assert.match(text, /list_agent_models\(\{\}\)/, `${name} 缺少实时模型列表探测`);
    assert.match(text, /ALL_TOOLS/, `${name} 缺少真实 spawn 工具来源`);
    assert.match(text, /name,\s*description|inputSchema/, `${name} 缺少 spawn 工具描述形态`);
    assert.match(text, /可同时提供|同时提供/, `${name} 应允许同时提供 description 与 inputSchema`);
    assert.match(text, /inputSchema[^。\n]*(?:为准|优先)|优先[^。\n]*inputSchema/, `${name} 应声明 inputSchema 优先`);
    assert.doesNotMatch(text, /只传其一|二者只选其一/, `${name} 不得保留二选一旧限制`);
    assert.match(text, /configPresent/, `${name} 缺少 configPresent`);
    assert.match(text, /fieldSources/, `${name} 缺少 fieldSources`);
    assert.match(text, /spawnArgs/, `${name} 缺少 spawnArgs`);
    assert.match(text, /每次调用.*读取.*全局配置/, `${name} 必须说明每次调用读取全局配置`);
  }
  for (const text of [eff, sub]) {
    assert.match(text, /multi_agent_v1__spawn_agent/);
    assert.match(text, /\bspawn_agent\b/);
  }
  assert.match(r, /cohub_prepare_agent/);
  assert.match(r, /configPresent/);
  assert.match(r, /fieldSources/);
});

test("audit 契约：只传筛选字段，支持顶层 inherited，区分请求值与确认值、未知与启动失败", () => {
  const eff = efficiency();
  const sub = subagent();
  const r = readmeSubagentSection();

  for (const [name, text] of [["efficiency", eff], ["subagent-models", sub], ["README", r]]) {
    assert.match(
      text,
      /cohub_audit_agent\(\{\s*taskId,\s*plan,\s*configPath,\s*receipt\?,\s*thread\?,\s*inherited\?,\s*failed\?\s*\}\)/,
      `${name} 缺少 audit 参数契约或顶层 inherited`,
    );
    assert.match(text, /receipt=\{\s*agent_id,\s*model\?,\s*reasoning_effort\?\s*\}/, `${name} 缺少筛选后的 receipt 形态`);
    assert.match(text, /thread=\{\s*id,\s*model\?,\s*reasoningEffort\?\s*\}/, `${name} 缺少筛选后的 thread 形态`);
    assert.match(text, /agent_id/, `${name} 缺少 receipt.agent_id`);
    assert.match(text, /reasoningEffort/, `${name} 缺少 thread.reasoningEffort`);
    assert.match(text, /mcp__codex_app__read_thread\(\{\s*threadId,\s*includeTurns:\s*false,\s*includeOutputs:\s*false\s*\}\)/, `${name} 缺少线程回读契约`);
    assert.match(text, /requested/, `${name} 缺少 requested`);
    assert.match(text, /actual/, `${name} 缺少 actual`);
    assert.match(text, /status/, `${name} 缺少 status`);
    assert.match(text, /agentId/, `${name} 缺少 agentId`);
    assert.match(text, /evidence/, `${name} 缺少 evidence`);
    for (const status of ["confirmed", "unverified", "mismatch", "failed"]) {
      assert.match(text, new RegExp(`\`${status}\``), `${name} 缺少审计状态 ${status}`);
    }
    assert.match(text, /只传筛选/, `${name} 必须限定只传筛选后的回执/线程字段`);
    assert.match(text, /请求值/, `${name} 必须区分请求值`);
    assert.match(text, /确认值|实际值/, `${name} 必须区分确认值/实际值`);
    assert.match(text, /未知/, `${name} 必须区分未知`);
    assert.match(text, /启动失败/, `${name} 必须区分启动失败`);
  }
  assert.match(r, /cohub_audit_agent/);
  assert.match(r, /unverified/);
  assert.match(r, /failed/);
});

test("真实工具发现：安装后检查、缺失停止提示，Graphify 旧升级 helper 独立", () => {
  const r = readmeSubagentSection();
  const fullReadme = readme();
  const sub = subagent();
  const hub = cohub();
  const orc = orchestrator();

  for (const [name, text] of [["README", r], ["subagent-models", sub]]) {
    assert.match(text, /ALL_TOOLS/, `${name} 缺少 ALL_TOOLS 检查`);
    assert.match(text, /mcpServerStatus\/list|MCP 状态/, `${name} 缺少 MCP 状态检查`);
    assert.match(text, /mcp__cohub_agents__cohub_prepare_agent/, `${name} 缺少 agents prepare 工具名`);
    assert.match(text, /mcp__cohub_agents__cohub_audit_agent/, `${name} 缺少 agents audit 工具名`);
    assert.match(text, /list_agent_models/, `${name} 缺少模型列表工具名`);
    assert.match(text, /multi_agent_v1__spawn_agent/, `${name} 缺少原生 spawn 工具名`);
    assert.match(text, /\bspawn_agent\b/, `${name} 缺少 bare spawn_agent 兼容名`);
    assert.match(text, /未加载|缺失|不可用/, `${name} 未说明工具缺失`);
    assert.match(text, /停止/, `${name} 未说明缺失时停止`);
    assert.match(text, /提示用户|告知用户|报告/, `${name} 未说明向用户提示`);
    assert.match(text, /不.*(?:重复注册|手写项目路径|手工注册)/, `${name} 未禁止手工重复注册或项目路径`);
  }
  for (const [name, text] of [["cohub", hub], ["orchestrator", orc]]) {
    assert.match(text, /ALL_TOOLS|mcpServerStatus\/list|真实工具发现/, `${name} 缺少真实工具发现引用`);
    assert.match(text, /未加载|缺失|不可用/, `${name} 未说明工具缺失`);
    assert.match(text, /停止/, `${name} 未说明缺失时停止`);
    assert.match(text, /提示/, `${name} 未说明提示用户`);
  }
  assert.match(r, /本版本.*cohub-agents.*(?:原生注册|注册).*可用|mcpServerStatus\/list.*cohub_prepare_agent/, "README 应记录当前 Agents 原生注册可用");
  assert.match(fullReadme, /声明[^。\n]*不等同|不把声明注册当作实际可用/, "README 应避免把声明注册当作实际可用");
  assert.match(fullReadme, /Graphify[^。\n]*(?:旧升级|旧版本升级)/, "README 应说明 Graphify 用户级项仅用于旧升级");
  assert.match(fullReadme, /install-graphify-mcp\.mjs/, "README 应保留已有 Graphify helper");
});

test("全局唯一 JSON 配置，绝对路径、模板与 runtime-caps 边界清楚", () => {
  const eff = efficiency();
  const sub = subagent();
  const r = readmeSubagentSection();

  for (const [name, text] of [["efficiency", eff], ["subagent-models", sub], ["README", r]]) {
    assert.match(text, /\$\{CODEX_HOME:-~\/\.codex\}\/oh-my-codex-cohub\/config\.json/, `${name} 缺少默认全局配置路径`);
    assert.match(text, /COHUB_CONFIG/, `${name} 缺少 COHUB_CONFIG`);
    assert.match(text, /COHUB_CONFIG[^。\n]*(?:必须|须).*绝对路径|绝对路径[^。\n]*COHUB_CONFIG/, `${name} 必须要求 COHUB_CONFIG 绝对路径`);
    assert.match(text, /CODEX_HOME[^。\n]*(?:必须|须).*绝对路径|绝对路径[^。\n]*CODEX_HOME/, `${name} 必须要求 CODEX_HOME 绝对路径`);
    assert.match(text, /模板/, `${name} 应把示例标为模板`);
    assert.match(text, /null[^。\n]*清除|清除[^。\n]*null/, `${name} 应说明 null 清除覆盖`);
    assert.match(text, /正常派发(?:无需|不需要|不使用)[^。\n]*runtime-caps\.json/, `${name} 应说明正常派发无需手写 runtime-caps.json`);
    assert.match(text, /--config/, `${name} 缺少 --config 诊断边界`);
    assert.match(text, /独立 CLI 诊断/, `${name} 未限定 --config 仅供独立 CLI 诊断`);
    assert.match(text, /不改(?:变)?主会话/, `${name} 未声明不改主会话`);
    assert.match(text, /旧版 `agents`|旧版 agents/, `${name} 应说明旧版 agents 不生效`);
    assert.doesNotMatch(text, /\.codex\/cohub\.json/, `${name} 不得再引用项目配置文件`);
    assert.doesNotMatch(text, /~\/\.config\/oh-my-codex-cohub/, `${name} 不得再引用旧版配置`);
    assert.doesNotMatch(text, /部署映射|每个模型一律使用其自身支持的最高档推理强度/, `${name} 不得保留过期部署映射或静态最高档臆断`);
    assert.doesNotMatch(text, /ccs-minimax|gpt-6\.1-sol|gpt-6-astra|gpt-6-luna/, `${name} 不得硬编码私人模型映射`);
    assert.doesNotMatch(text, /本次显式选择/, `${name} 不得保留无 prepare 入参的“本次显式选择”`);
  }
  for (const [name, text] of [["efficiency", eff], ["subagent-models", sub], ["README", r], ["cohub", cohub()], ["co-orchestrator", orchestrator()], ["batch-execution", batch()]]) {
    assert.doesNotMatch(text, /C:[\\/]+Users[\\/]+/i, `${name} 不得硬编码用户路径`);
    assert.doesNotMatch(text, /14023/, `${name} 不得硬编码具体用户标识`);
  }
});

test("原生 spawn 优先序：fork_turns none → fork_context false → direct，不混用、未配置原生继承、错误明确阻断", () => {
  const eff = efficiency();
  const sub = subagent();
  const r = readmeSubagentSection();

  for (const [name, text] of [["efficiency", eff], ["subagent-models", sub], ["README", r]]) {
    assert.match(text, /fork_turns/, `${name} 缺少 fork_turns`);
    assert.match(text, /"none"|'none'/, `${name} 缺少 fork_turns none`);
    assert.match(text, /fork_context/, `${name} 缺少 fork_context`);
    assert.match(text, /false/, `${name} 缺少 fork_context false`);
    assert.match(text, /\bdirect\b/, `${name} 缺少 direct`);
    assert.match(text, /不混用/, `${name} 未禁止混用 fork 参数`);
    assert.match(text, /原生继承/, `${name} 未说明未配置时原生继承`);
    assert.match(text, /明确阻断/, `${name} 未说明能力/配置错误明确阻断`);
    assert.match(text, /不可静默降级|不静默降级/, `${name} 未禁止静默降级`);
  }
  const idxTurn = sub.indexOf("fork_turns");
  const idxContext = sub.indexOf("fork_context");
  const idxDirect = sub.indexOf("direct");
  assert.ok(idxTurn >= 0 && idxContext > idxTurn && idxDirect > idxContext, "subagent-models 应按 fork_turns → fork_context → direct 顺序说明");
  assert.doesNotMatch(eff, /`fork_turns=all` 继承原模型与推理设置/);
  assert.doesNotMatch(eff, /仅当 `fork_turns=none` 时[^。\n]*才可/);
});

test("队列只缓存任务意图，补位与重试发送前重读配置和重新探测，不复用旧计划", () => {
  const eff = efficiency();
  const bat = batch();
  const orc = orchestrator();

  for (const [name, text] of [["efficiency", eff], ["batch-execution", bat], ["co-orchestrator", orc]]) {
    assert.match(text, /只缓存任务意图/, `${name} 未声明队列只缓存任务意图`);
    assert.match(text, /补位|重试/, `${name} 未覆盖补位/重试`);
    assert.match(text, /重读|重新读取/, `${name} 未要求发送前重读配置`);
    assert.match(text, /重新探测|重探/, `${name} 未要求重新探测能力`);
    assert.match(text, /不复用旧计划/, `${name} 未禁止复用旧计划`);
    assert.match(text, /明确阻断/, `${name} 未声明错误明确阻断`);
  }
  assert.doesNotMatch(eff, /未发送项及已解析参数留在队列/);
  assert.doesNotMatch(eff, /nativeToolArgs/);
  assert.doesNotMatch(eff, /不要将代理调用塞进\s*`?functions\.exec/);
  assert.match(eff, /能力探测[^。\n]*prepare[^。\n]*spawn[^。\n]*audit/, "efficiency 应明确探测 → prepare → spawn → audit 顺序");
  assert.match(eff, /项间[^。\n]*允许[^。\n]*(?:能力探测|prepare|audit)|允许[^。\n]*必要的能力探测、prepare 和 audit/, "efficiency 应允许必要的探测、prepare 与 audit");
  assert.match(eff, /纯继承[^。\n]*可信[^。\n]*基线[^。\n]*`unverified`|没有可信[^。\n]*基线[^。\n]*`unverified`/, "efficiency 应说明纯继承缺可信基线为 unverified");
  assert.match(eff, /已启动未核验不重派/, "efficiency 应明确已启动未核验不重派");
  assert.match(eff, /保留[^。\n]*(?:agentId|代理 ID|ID)[^。\n]*(?:不重派|不重复)/, "efficiency 应保留已启动 ID 并禁止重复启动");
  assert.match(eff, /taskId[^。\n]*同一次派发[^。\n]*只读复核/, "efficiency 应说明同一次派发内同一 taskId 仅用于只读复核");
  assert.match(eff, /已启动[^。\n]*重派[^。\n]*回收旧写权[^。\n]*attempt[^。\n]*新[^。\n]*taskId/, "efficiency 应要求已启动重派回收写权并换带 attempt 的新 taskId");
  assert.match(eff, /失败未启动[^。\n]*同一 `?taskId`?[^。\n]*重新准备/, "efficiency 应允许未启动失败用同一 taskId 重新准备");
  assert.match(eff, /collab spawn failed:\s*agent thread limit reached[^。\n]*capacity_unavailable|capacity_unavailable[^。\n]*collab spawn failed/, "efficiency 应识别容量不足并记为可外层重新准备");
  const sub = subagent();
  assert.match(sub, /collab spawn failed:\s*agent thread limit reached/);
  assert.match(sub, /capacity_unavailable/);
  assert.match(sub, /attempt/);
  assert.match(sub, /只读复核/);
});

test("resume_agent/send_input 不是新 spawn；重派不跳过 prepare，mismatch 停止新增工作并收回写权后再委派", () => {
  const eff = efficiency();
  const sub = subagent();
  const orc = orchestrator();
  const r = readmeSubagentSection();
  const joined = [eff, sub, orc, r].join("\n");

  assert.match(joined, /resume_agent/);
  assert.match(joined, /send_input/);
  assert.match(joined, /不是新 spawn/);
  assert.match(joined, /不能附加新模型|不可附加新模型/);
  assert.match(joined, /新的 prepare\s*→\s*spawn|重新走.*prepare\s*→\s*spawn/);
  assert.match(joined, /不能以复用 thread 跳过|不得以复用 thread 跳过|不能.*复用.*thread.*跳过/);
  assert.match(joined, /核对线程与当前计划|核对.*线程.*当前计划/);
  assert.match(joined, /mismatch/);
  assert.match(joined, /停止新增工作/);
  assert.match(joined, /收回独占写权/);
  assert.match(joined, /按实际完成情况|按实际进度/);
  assert.match(joined, /重新委派/);
  assert.match(joined, /不盲重放|不得盲重放/);
  assert.match(joined, /已在运行的任务不热切换|运行中的任务不热切换/);
  assert.match(orc, /resume_agent/);
  assert.match(orc, /不是新 spawn/);
  assert.match(cohub(), /resume_agent/);
});

test("subagent-models 保留唯一短小顶层 await JS 示例并覆盖最终 MCP 契约", () => {
  const example = subagentExample();
  assert.ok(example.trim().split(/\r?\n/).length <= 45, "示例应控制在约 45 行以内");
  assert.match(example, /functions\.exec/);
  assert.match(example, /\bawait tools\[/);
  assert.doesNotMatch(example, /^\s*\(\s*async/m, "示例必须是顶层 await，避免额外异步包裹");
  assert.match(example, /text\(JSON\.stringify\(\{\s*agentId,\s*role,\s*requested,\s*actual,\s*status/);
  assert.match(example, /ALL_TOOLS/);
  for (const tool of [
    "list_agent_models",
    "multi_agent_v1__spawn_agent",
    "spawn_agent",
    "mcp__cohub_agents__cohub_prepare_agent",
    "mcp__cohub_agents__cohub_audit_agent",
    "mcp__codex_app__read_thread",
  ]) {
    assert.ok(example.includes(tool), `示例应通过 ALL_TOOLS 确认 ${tool}`);
  }
  assert.match(example, /structuredContent/);
  assert.match(example, /isError/);
  assert.match(example, /content/);
  assert.match(example, /reasoningEffort/);
  assert.match(example, /includeTurns:\s*false/);
  assert.match(example, /includeOutputs:\s*false/);
  assert.match(example, /plan\.spawnArgs/);
  assert.match(example, /inherited/);
  assert.match(example, /unverified/);
  assert.ok(example.includes("collab spawn failed:"));
  assert.ok(example.includes("agent thread limit reached"));
  assert.ok(example.includes("capacity_unavailable"));
  assert.doesNotMatch(example, /\beval\s*\(|new\s+Function\b|\bimport\s*\(|\brequire\s*\(|readFile|console\.(?:log|error|info)/);
  assert.doesNotMatch(example, /C:[\\/]+Users[\\/]+|gpt-6\.|ccs-minimax/i);
});

test("原样运行示例：顶层 await、text 精简输出，兼容 structuredContent+text 与旧版纯 text", async () => {
  const example = subagentExample();

  for (const modern of [true, false]) {
    const host = makeExampleHost({ modern });
    const result = await runSubagentExample(example, host);

    assert.deepEqual(
      Object.keys(result).sort(),
      ["actual", "agentId", "requested", "role", "status"],
      "text(...) 只输出允许的精简字段",
    );
    assert.equal(result.agentId, "agent-99");
    assert.equal(result.role, "co-fixer");
    assert.deepEqual(result.requested, { model: "fixture/model-a", reasoning_effort: "high" });
    assert.deepEqual(result.actual, { model: "fixture/model-a", reasoning_effort: "high" });
    assert.equal(result.status, "confirmed");
    assert.doesNotMatch(JSON.stringify(result), /完整任务指令|preview|must-not-forward|rawConfig|secret/);
    assert.equal(host.calls.list.length, 1);
    assert.deepEqual(host.calls.list[0], {});
    assert.equal(host.calls.prepare.length, 1);
    assert.equal(host.calls.prepare[0].role, "co-fixer");
    assert.match(host.calls.prepare[0].modelList, /fixture\/model-a/);
    assert.deepEqual(host.calls.prepare[0].spawnTool, {
      name: "multi_agent_v1__spawn_agent",
      description: "Spawn native agent",
      inputSchema: { type: "object", properties: { fork_context: { type: "boolean" } } },
    });
    assert.equal(host.calls.spawn.length, 1);
    assert.deepEqual(host.calls.spawn[0], {
      message: "完整任务指令（目标、writeScope、验收）",
      ...host.plan.spawnArgs,
    });
    assert.equal(host.calls.read.length, 1);
    assert.deepEqual(host.calls.read[0], {
      threadId: "agent-99",
      includeTurns: false,
      includeOutputs: false,
    });
    assert.equal(host.calls.audit.length, 1);
    const auditArgs = host.calls.audit[0];
    assert.equal(auditArgs.taskId, "task-id");
    assert.equal(auditArgs.plan.role, "co-fixer");
    assert.equal(auditArgs.configPath, "/fixture/config.json");
    assert.deepEqual(auditArgs.receipt, {
      agent_id: "agent-99",
      model: "fixture/model-a",
      reasoning_effort: "high",
    });
    assert.deepEqual(auditArgs.thread, {
      id: "agent-99",
      model: "fixture/model-a",
      reasoningEffort: "high",
    });
    assert.equal(Object.hasOwn(auditArgs, "failed"), false);
    assert.doesNotMatch(JSON.stringify(auditArgs), /preview|must-not-forward|rawConfig|secret/);
  }

  const alias = makeExampleHost();
  alias.ALL_TOOLS.find((tool) => tool.name === "list_agent_models").name = "multi_agent_v1__list_agent_models";
  alias.tools.multi_agent_v1__list_agent_models = alias.tools.list_agent_models;
  delete alias.tools.list_agent_models;
  const aliasResult = await runSubagentExample(example, alias);
  assert.equal(aliasResult.status, "confirmed");
  assert.equal(alias.calls.list.length, 1);
});

test("原样运行示例：工具缺失/错误安全输出、容量只标记外层重备、启动后核验失败保留 ID 且不重派", async () => {
  const example = subagentExample();

  const missing = makeExampleHost();
  missing.ALL_TOOLS = missing.ALL_TOOLS.filter((tool) => (
    tool.name !== "mcp__cohub_agents__cohub_prepare_agent"
  ));
  const missingResult = await runSubagentExample(example, missing);
  assert.equal(missingResult.agentId, null);
  assert.equal(missingResult.status, "failed");
  assert.equal(missingResult.error, "missing_agent_tools");
  assert.equal(missing.calls.spawn.length, 0);

  const blocked = makeExampleHost({
    prepareResponse: mcpStructured({ error: "invalid config" }, { isError: true }),
  });
  const blockedResult = await runSubagentExample(example, blocked);
  assert.equal(blockedResult.agentId, null);
  assert.equal(blockedResult.status, "failed");
  assert.equal(blockedResult.error, "prepare_failed");
  assert.equal(blocked.calls.spawn.length, 0);
  assert.equal(blocked.calls.audit.length, 0);

  for (const spawnImpl of [
    () => { throw new Error("collab spawn failed: agent thread limit reached"); },
    () => mcpStructured({ error: "collab spawn failed: agent thread limit reached" }, { isError: true }),
    () => "collab spawn failed: agent thread limit reached",
  ]) {
    const capacity = makeExampleHost({ spawnImpl });
    const capacityResult = await runSubagentExample(example, capacity);
    assert.equal(capacityResult.agentId, null);
    assert.equal(capacityResult.status, "failed");
    assert.equal(capacityResult.error, "capacity_unavailable");
    assert.doesNotMatch(JSON.stringify(capacityResult), /collab spawn failed|thread limit|threadId/i);
    assert.equal(capacity.calls.spawn.length, 1, "容量不足不得在同一示例内盲重派");
    assert.equal(capacity.calls.audit.length, 1);
    assert.equal(capacity.calls.audit[0].failed, true);
  }

  const noId = makeExampleHost({ spawnImpl: () => ({ nickname: "no-id" }) });
  const noIdResult = await runSubagentExample(example, noId);
  assert.equal(noIdResult.agentId, null);
  assert.equal(noIdResult.status, "failed");
  assert.equal(noIdResult.error, "spawn_failed");
  assert.equal(noId.calls.spawn.length, 1);
  assert.equal(noId.calls.audit.length, 1);

  const threadUnavailable = makeExampleHost({
    readResponse: mcpText({ error: "thread unavailable" }, { isError: true }),
  });
  const unverified = await runSubagentExample(example, threadUnavailable);
  assert.equal(unverified.agentId, "agent-99");
  assert.equal(unverified.status, "unverified");
  assert.equal(threadUnavailable.calls.spawn.length, 1);
  assert.equal(threadUnavailable.calls.audit.length, 1);
  assert.equal(Object.hasOwn(threadUnavailable.calls.audit[0], "thread"), false);

  const auditFailed = makeExampleHost({
    auditResponse: mcpStructured({ error: "audit transport failed" }, { isError: true }),
  });
  const retained = await runSubagentExample(example, auditFailed);
  assert.equal(retained.agentId, "agent-99");
  assert.equal(retained.status, "unverified");
  assert.equal(retained.error, "audit_failed");
  assert.doesNotMatch(JSON.stringify(retained), /audit transport failed|secret/i);
  assert.equal(auditFailed.calls.spawn.length, 1);
  assert.equal(auditFailed.calls.audit.length, 1);
});

test("不宣称强制劫持；工具不可用时明确阻断或给出等价安全路径", () => {
  for (const [name, text] of [["README", readmeSubagentSection()], ["subagent-models", subagent()], ["efficiency", efficiency()], ["co-orchestrator", orchestrator()]]) {
    assert.match(text, /明确阻断/, `${name} 缺少明确阻断`);
    assert.match(text, /等价安全路径/, `${name} 缺少等价安全路径说明`);
    assert.match(text, /不宣称强制劫持|不声称强制劫持/, `${name} 不得宣称强制劫持`);
  }
  assert.match(subagent(), /不是插件自动拦截器/);
});