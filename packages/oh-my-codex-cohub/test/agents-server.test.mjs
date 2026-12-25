import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createAgentsServer } from "../mcp/agents_server.mjs";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(packageRoot, "mcp", "agents_server.mjs");

const MODEL_A = "gpt-6.3-astra";
const MODEL_B = "ccs-minimax/MiniMax-M3.1-Flash";

const MODEL_LIST_TEXT = `Available model overrides (optional; inherited parent model is preferred):
- \`${MODEL_A}\`: Our most capable and intuitive model. Reasoning efforts: low (default), medium, high, xhigh, max, persistent.
- \`${MODEL_B}\`: MiniMax model. Reasoning efforts: low, medium, high (default), xhigh, max.`;

const MODEL_LIST_STRUCTURED = [
  { id: MODEL_A, reasoning_efforts: ["low", "medium", "high", "xhigh", "max"] },
  { model: MODEL_B, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
];

const MODERN_SPAWN = {
  name: "spawn_agent",
  description: `_spawn_agent(args: {
  // True forks the current thread history into the new agent; false or omitted starts with only the initial prompt.
  fork_context?: boolean;
  // Structured input items.
  items?: Array<{
    model?: string;
    reasoning_effort?: string;
    fork_turns?: "none";
  }>;
  // Initial plain-text task for the new agent.
  message?: string;
  // Model override for the new agent.
  model?: string;
  // Reasoning effort override for the new agent.
  reasoning_effort?: string;
}): Promise<{
  agent_id: string;
  nickname: string | null;
}>;`,
};

const LEGACY_SPAWN = {
  name: "spawn_agent",
  inputSchema: {
    type: "object",
    properties: {
      fork_turns: { type: "string", enum: ["all", "none"] },
      model: { type: "string" },
      reasoning_effort: { type: "string" },
    },
  },
};

const FORK_CONTEXT_SPAWN = {
  name: "spawn_agent",
  inputSchema: {
    type: "object",
    properties: {
      fork_context: { type: "boolean" },
      model: { type: "string" },
      reasoning_effort: { type: "string" },
    },
  },
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "cohub-agents-mcp-"));
  const codexHome = join(root, "codex-home");
  const project = join(root, "project");
  const configPath = join(codexHome, "oh-my-codex-cohub", "config.json");
  mkdirSync(dirname(configPath), { recursive: true });
  mkdirSync(join(project, ".codex"), { recursive: true });
  const harnesses = new Set();
  t.after(async () => {
    for (const cleanup of harnesses) await cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { root, codexHome, project, configPath, harnesses };
}

function envFor(fx, overrides = {}) {
  return {
    ...process.env,
    HOME: fx.root,
    USERPROFILE: fx.root,
    CODEX_HOME: fx.codexHome,
    COHUB_CONFIG: "",
    ...overrides,
  };
}

function writeConfig(path, config) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(config));
}

function manifestEntry() {
  const manifest = JSON.parse(readFileSync(join(packageRoot, ".mcp.json"), "utf8"));
  return manifest.mcpServers?.["cohub-agents"];
}

function delay(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function connect(t, {
  fx,
  env,
  cwd = tmpdir(),
  useManifest = false,
  protocolVersion = "2025-06-18",
}) {
  const entry = useManifest ? manifestEntry() : null;
  const command = entry ? entry.command : process.execPath;
  const args = entry ? entry.args : [SERVER];
  const spawnCwd = entry ? resolve(packageRoot, entry.cwd ?? ".") : cwd;
  const child = spawn(command, args, {
    cwd: spawnCwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let nextId = 0;
  let stderr = "";
  let exited = false;
  const pending = new Map();
  const messages = [];
  const lines = createInterface({ input: child.stdout });

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  function rejectPending(error) {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    pending.clear();
  }

  child.on("exit", (code, signal) => {
    exited = true;
    rejectPending(new Error(`MCP exited ${code ?? signal}: ${stderr}`));
  });
  child.on("error", (error) => {
    exited = true;
    rejectPending(error);
  });

  lines.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    messages.push(message);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    pending.delete(message.id);
    waiter.resolve(message);
  });

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    lines.close();
    child.stdin.end();
    if (!exited) {
      child.kill();
      await new Promise((done) => {
        let settled = false;
        let timer;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          done();
        };
        timer = setTimeout(finish, 1000);
        child.once("exit", finish);
      });
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  };
  if (fx?.harnesses) fx.harnesses.add(cleanup);
  else t.after(cleanup);

  const rpc = (method, params = {}) => new Promise((resolveResponse, reject) => {
    if (exited) {
      reject(new Error(`MCP exited before ${method}: ${stderr}`));
      return;
    }
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP timed out: ${method}: ${stderr}`));
    }, 5000);
    pending.set(id, { resolve: resolveResponse, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

  function notify(method, params) {
    const message = { jsonrpc: "2.0", method };
    if (params !== undefined) message.params = params;
    child.stdin.write(JSON.stringify(message) + "\n");
  }

  async function initialize(version = protocolVersion) {
    const response = await rpc("initialize", {
      protocolVersion: version,
      capabilities: {},
    });
    notify("notifications/initialized");
    return response;
  }

  return { child, rpc, initialize, notify, messages };
}

async function connected(t, fx, options = {}) {
  const client = connect(t, {
    fx,
    env: envFor(fx, options.env),
    cwd: options.cwd ?? tmpdir(),
    useManifest: options.useManifest === true,
    protocolVersion: options.protocolVersion,
  });
  const init = await client.initialize();
  return { client, init };
}

async function callTool(client, name, args, options = {}) {
  const response = await client.rpc("tools/call", { name, arguments: args });
  assert.ok(response.result, `missing tool result for ${name}: ${JSON.stringify(response.error ?? response)}`);
  assert.ok(Array.isArray(response.result.content) && response.result.content[0]?.type === "text");
  const text = response.result.content[0].text;
  assert.equal(typeof text, "string");
  const payload = JSON.parse(text);
  if (options.structured === false) {
    assert.equal(Object.hasOwn(response.result, "structuredContent"), false);
  } else {
    assert.notEqual(response.result.structuredContent, undefined, `missing structuredContent for ${name}`);
    if (response.result.isError === true) {
      const structuredError = response.result.structuredContent?.error;
      assert.equal(typeof structuredError, "object");
      assert.notEqual(structuredError, null);
      assert.equal(structuredError.message, payload.error);
      assert.equal(structuredError.fieldPath, payload.fieldPath);
    } else {
      assert.deepEqual(response.result.structuredContent, payload);
    }
  }
  return {
    isError: response.result.isError === true,
    payload,
    structuredContent: response.result.structuredContent,
    text,
    result: response.result,
  };
}

function strictRequiredErrors(schema, path = "#") {
  const errors = [];
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return errors;
  if (Array.isArray(schema.required)) {
    const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    const patterns = schema.patternProperties && typeof schema.patternProperties === "object"
      ? Object.keys(schema.patternProperties).map((pattern) => new RegExp(pattern)) : [];
    for (const key of schema.required) {
      if (
        !Object.hasOwn(properties, key)
        && !patterns.some((pattern) => pattern.test(key))
        && schema.additionalProperties !== true
      ) {
        errors.push(`${path}: required property ${key} is not defined (strictRequired)`);
      }
    }
  }
  if (schema.properties && typeof schema.properties === "object") {
    for (const [key, value] of Object.entries(schema.properties)) {
      errors.push(...strictRequiredErrors(value, `${path}/properties/${key}`));
    }
  }
  if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
    errors.push(...strictRequiredErrors(schema.items, `${path}/items`));
  }
  for (const keyword of ["anyOf", "oneOf", "allOf"]) {
    if (!Array.isArray(schema[keyword])) continue;
    schema[keyword].forEach((branch, index) => {
      errors.push(...strictRequiredErrors(branch, `${path}/${keyword}/${index}`));
    });
  }
  return errors;
}

test("starts from the real manifest and registers two strict, schema-consistent tools", async (t) => {
  const entry = manifestEntry();
  assert.ok(entry, ".mcp.json must register cohub-agents");
  assert.equal(entry.command, "node");
  assert.deepEqual(entry.args, ["./mcp/agents_server.mjs"]);
  assert.equal(entry.cwd, ".");
  assert.ok(entry.env_vars?.includes("COHUB_CONFIG"));
  assert.ok(entry.env_vars?.includes("CODEX_HOME"));

  const fx = fixture(t);
  const { client, init } = await connected(t, fx, { useManifest: true });
  assert.equal(init.result.serverInfo.name, "cohub-agents");
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.ok(init.result.capabilities?.tools);
  assert.equal(client.messages.length, 1);

  const listed = await client.rpc("tools/list", {});
  const tools = listed.result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), ["cohub_prepare_agent", "cohub_audit_agent"]);

  const prepare = tools[0];
  assert.equal(prepare.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(prepare.inputSchema.properties).sort(), [
    "inherited",
    "modelList",
    "role",
    "spawnTool",
  ]);
  const spawnSchema = prepare.inputSchema.properties.spawnTool;
  assert.equal(Object.hasOwn(spawnSchema, "oneOf"), false);
  assert.ok(Array.isArray(spawnSchema.anyOf));
  assert.ok(spawnSchema.anyOf.some((branch) => branch.required?.includes("description")));
  assert.ok(spawnSchema.anyOf.some((branch) => branch.required?.includes("inputSchema")));
  assert.deepEqual(spawnSchema.anyOf[0].properties, { description: { type: "string" } });
  assert.deepEqual(spawnSchema.anyOf[1].properties, { inputSchema: { type: "object" } });
  assert.deepEqual(strictRequiredErrors(prepare.inputSchema), []);
  for (const inheritedField of ["model", "reasoning_effort"]) {
    const schema = prepare.inputSchema.properties.inherited.properties[inheritedField];
    assert.ok(schema.anyOf?.some((branch) => branch.type === "null"));
  }

  const audit = tools[1];
  assert.deepEqual(strictRequiredErrors(audit.inputSchema), []);
  assert.equal(audit.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(audit.inputSchema.properties).sort(), [
    "configPath",
    "failed",
    "inherited",
    "plan",
    "receipt",
    "taskId",
    "thread",
  ]);
  const planSchema = audit.inputSchema.properties.plan;
  assert.equal(planSchema.properties.spawnArgs.properties.fork_context?.type, "boolean");
  assert.equal(planSchema.properties.warnings?.type, "array");
  assert.equal(planSchema.properties.warnings?.items?.type, "string");
  assert.equal(audit.inputSchema.properties.receipt.properties.reasoningEffort?.type, "string");
  assert.equal(audit.inputSchema.properties.thread.properties.reasoning_effort?.type, "string");
  assert.deepEqual(
    Object.keys(audit.inputSchema.properties.inherited.properties).sort(),
    ["model", "reasoning_effort"],
  );
});

test("prepare accepts a spawn tool with description and inputSchema and prefers the structured schema", async (t) => {
  const fx = fixture(t);
  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: MODEL_A, reasoning_effort: "high" } } },
  });
  const { client } = await connected(t, fx);
  const descriptionOnly = `_spawn_agent(args: {
  fork_context?: boolean;
  message?: string;
  model?: string;
  reasoning_effort?: string;
}): Promise<{ agent_id: string }>;`;

  const result = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_STRUCTURED,
    spawnTool: {
      name: "spawn_agent",
      description: descriptionOnly,
      inputSchema: LEGACY_SPAWN.inputSchema,
    },
  });

  assert.equal(result.isError, false);
  assert.deepEqual(result.payload.plan.spawnArgs, {
    fork_turns: "none",
    model: MODEL_A,
    reasoning_effort: "high",
  });
  assert.equal(Object.hasOwn(result.payload.plan.spawnArgs, "fork_context"), false);
});

test("audit accepts a full prepared plan, forwards inherited, and rejects failed/receipt contradictions", async (t) => {
  const fx = fixture(t);
  const serverEnv = {
    HOME: fx.root,
    CODEX_HOME: fx.codexHome,
    COHUB_CONFIG: "",
  };
  const responses = [];
  let capturedAudit;
  let capturedResolveOptions;
  let auditCalls = 0;
  const plan = {
    role: "co-fixer",
    source: "config",
    model: MODEL_A,
    reasoning_effort: "high",
    spawnArgs: {
      fork_context: false,
      model: MODEL_A,
      reasoning_effort: "high",
    },
    warnings: [],
  };
  const server = createAgentsServer({
    env: serverEnv,
    homeDir: fx.root,
    write: (line) => responses.push(JSON.parse(line)),
    resolvePlan: async (roles, options) => {
      capturedResolveOptions = { roles, options };
      return {
        results: [plan],
        configPath: fx.configPath,
        configPresent: true,
        warnings: [],
      };
    },
    audit: async (input) => {
      auditCalls += 1;
      capturedAudit = input;
      return { status: "confirmed" };
    },
  });

  await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {} },
  });
  await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "cohub_prepare_agent",
      arguments: {
        role: "co-fixer",
        modelList: MODEL_LIST_STRUCTURED,
        spawnTool: FORK_CONTEXT_SPAWN,
      },
    },
  });
  const prepared = responses.at(-1).result.structuredContent;
  assert.equal(prepared.plan.spawnArgs.fork_context, false);
  assert.equal(capturedResolveOptions.roles[0], "co-fixer");
  assert.equal(capturedResolveOptions.options.env?.CODEX_HOME, serverEnv.CODEX_HOME);
  assert.equal(capturedResolveOptions.options.env?.COHUB_CONFIG, serverEnv.COHUB_CONFIG);
  assert.equal(capturedResolveOptions.options.homeDir, fx.root);

  await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "cohub_audit_agent",
      arguments: {
        taskId: "task-roundtrip",
        configPath: prepared.configPath,
        plan: prepared.plan,
        inherited: { model: MODEL_A, reasoning_effort: "high" },
        receipt: { agent_id: "agent-roundtrip", model: MODEL_A, reasoning_effort: "high" },
        thread: { id: "agent-roundtrip", model: MODEL_A, reasoning_effort: "high" },
      },
    },
  });
  const audited = responses.at(-1).result;
  assert.equal(audited.isError, false);
  assert.deepEqual(capturedAudit.plan.spawnArgs, {
    fork_context: false,
    model: MODEL_A,
    reasoning_effort: "high",
  });
  assert.deepEqual(capturedAudit.plan.warnings, []);
  assert.deepEqual(capturedAudit.inherited, { model: MODEL_A, reasoning_effort: "high" });

  const callsBeforeConflict = auditCalls;
  await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "cohub_audit_agent",
      arguments: {
        taskId: "task-conflict",
        configPath: prepared.configPath,
        plan: prepared.plan,
        receipt: { agent_id: "agent-roundtrip", model: MODEL_A, reasoning_effort: "high" },
        thread: { id: "agent-roundtrip", model: MODEL_A, reasoning_effort: "high" },
        failed: true,
      },
    },
  });
  const contradiction = responses.at(-1).result;
  assert.equal(contradiction.isError, true);
  assert.equal(auditCalls, callsBeforeConflict);
  assert.match(contradiction.structuredContent.error.message, /failed|失败/i);
  assert.match(contradiction.structuredContent.error.message, /receipt|回执/i);
  assert.equal(contradiction.content[0].text.includes("agent-roundtrip"), false);
});

test("createAgentsServer injects its isolated env and homeDir into resolver discovery", async (t) => {
  const fx = fixture(t);
  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: MODEL_A, reasoning_effort: "high" } } },
  });
  const isolatedEnv = {
    HOME: fx.root,
    USERPROFILE: fx.root,
    CODEX_HOME: fx.codexHome,
    COHUB_CONFIG: "",
  };
  const responses = [];
  const server = createAgentsServer({
    env: isolatedEnv,
    homeDir: fx.root,
    write: (line) => responses.push(JSON.parse(line)),
  });

  await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {} },
  });
  await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "cohub_prepare_agent",
      arguments: {
        role: "co-fixer",
        modelList: MODEL_LIST_STRUCTURED,
        spawnTool: FORK_CONTEXT_SPAWN,
      },
    },
  });

  const result = responses.at(-1).result;
  assert.equal(result.isError, false);
  assert.equal(resolve(result.structuredContent.configPath), resolve(fx.configPath));
  assert.equal(result.structuredContent.plan.model, MODEL_A);
  assert.equal(result.structuredContent.plan.reasoning_effort, "high");
  assert.equal(result.structuredContent.plan.spawnArgs.fork_context, false);
});

test("audit accepts both reasoning key spellings and preserves receipt conflicts", async (t) => {
  const fx = fixture(t);
  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: MODEL_A, reasoning_effort: "high" } } },
  });
  const { client } = await connected(t, fx);
  const plan = {
    role: "co-fixer",
    source: "config",
    model: MODEL_A,
    reasoning_effort: "high",
    spawnArgs: {
      fork_context: false,
      model: MODEL_A,
      reasoning_effort: "high",
    },
    warnings: [],
  };

  const accepted = await callTool(client, "cohub_audit_agent", {
    taskId: "task-alias",
    configPath: fx.configPath,
    plan,
    receipt: { agent_id: "agent-alias", model: MODEL_A, reasoningEffort: "high" },
    thread: { id: "agent-alias", model: MODEL_A, reasoning_effort: "high" },
  });
  assert.equal(accepted.isError, false);
  assert.equal(accepted.payload.status, "confirmed");
  assert.equal(accepted.payload.evidence.reasoning_effort, "host-thread+receipt");

  const conflict = await callTool(client, "cohub_audit_agent", {
    taskId: "task-alias-conflict",
    configPath: fx.configPath,
    plan,
    receipt: {
      agent_id: "agent-alias-conflict",
      model: MODEL_A,
      reasoning_effort: "low",
      reasoningEffort: "high",
    },
    thread: { id: "agent-alias-conflict", model: MODEL_A, reasoning_effort: "high" },
  });
  assert.equal(conflict.isError, false);
  assert.equal(conflict.payload.status, "mismatch");
  assert.equal(conflict.payload.evidence.reasoning_effort, "conflict");
});

test("audit forwards an inherited baseline to confirm pure native inheritance", async (t) => {
  const fx = fixture(t);
  const { client } = await connected(t, fx);
  const prepared = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_STRUCTURED,
    spawnTool: FORK_CONTEXT_SPAWN,
  });
  assert.equal(prepared.isError, false);
  assert.equal(prepared.payload.configPresent, false);

  const audited = await callTool(client, "cohub_audit_agent", {
    taskId: "task-inherit-baseline",
    configPath: prepared.payload.configPath,
    plan: prepared.payload.plan,
    inherited: { model: MODEL_A, reasoning_effort: "high" },
    receipt: { agent_id: "agent-inherit" },
    thread: { id: "agent-inherit", model: MODEL_A, reasoningEffort: "high" },
  });
  assert.equal(audited.isError, false);
  assert.equal(audited.payload.status, "confirmed");
  assert.equal(audited.payload.note, "native inheritance confirmed");
});

test("prepare reads only the trusted global JSON and ignores project, legacy, and override inputs", async (t) => {
  const fx = fixture(t);
  writeConfig(fx.configPath, {
    subagents: {
      defaults: { model: MODEL_A },
      roles: { "co-fixer": { reasoning_effort: "high" } },
    },
  });
  const decoy = join(fx.root, "decoy.json");
  writeConfig(decoy, {
    subagents: { roles: { "co-fixer": { model: MODEL_B, reasoning_effort: "low" } } },
  });
  writeFileSync(
    join(fx.project, ".codex", "cohub.json"),
    `{"subagents":{"roles":{"co-fixer":{"model":"ZZ_PROJECT_SECRET"}}}`,
  );
  writeConfig(
    join(fx.root, ".config", "oh-my-codex-cohub", "config.json"),
    { subagents: { roles: { "co-fixer": { model: "legacy-model" } } } },
  );

  const { client } = await connected(t, fx, { cwd: fx.project });
  const result = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_TEXT,
    spawnTool: MODERN_SPAWN,
    inherited: { model: MODEL_A, reasoning_effort: "high" },
    configPath: decoy,
    config: { subagents: { roles: { "co-fixer": { model: MODEL_B } } } },
    cwd: fx.project,
    overrides: { model: MODEL_B, reasoning_effort: "low" },
  });

  assert.equal(result.isError, false);
  assert.equal(result.payload.plan.role, "co-fixer");
  assert.equal(result.payload.plan.model, MODEL_A);
  assert.equal(result.payload.plan.reasoning_effort, "high");
  assert.equal(result.payload.plan.spawnArgs.model, MODEL_A);
  assert.equal(result.payload.plan.spawnArgs.reasoning_effort, "high");
  assert.equal(Object.hasOwn(result.payload.plan.spawnArgs, "fork_turns"), false);
  assert.equal(resolve(result.payload.configPath), resolve(fx.configPath));
  assert.equal(result.payload.configPresent, true);
  assert.ok(Array.isArray(result.payload.warnings));
  assert.equal(resolve(result.payload.plan.fieldSources.model.path), resolve(fx.configPath));
  assert.equal(resolve(result.payload.plan.fieldSources.reasoning_effort.path), resolve(fx.configPath));
  assert.equal(result.text.includes(decoy), false);
  assert.equal(result.text.includes("ZZ_PROJECT_SECRET"), false);
});

test("prepare falls back to native inheritance with a warning when default global config was never configured", async (t) => {
  const fx = fixture(t);
  const { client } = await connected(t, fx);

  const modern = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_STRUCTURED,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(modern.isError, false);
  assert.equal(resolve(modern.payload.configPath), resolve(fx.configPath));
  assert.equal(modern.payload.configPresent, false);
  assert.equal(modern.payload.plan.model, undefined);
  assert.equal(modern.payload.plan.reasoning_effort, undefined);
  assert.deepEqual(modern.payload.plan.spawnArgs, {});
  assert.ok(modern.payload.warnings.length > 0);
  assert.match(modern.payload.warnings.join("\n"), /inherit|继承|missing|未找到|未配置|不存在/i);

  const legacy = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_STRUCTURED,
    spawnTool: LEGACY_SPAWN,
  });
  assert.equal(legacy.isError, false);
  assert.deepEqual(legacy.payload.plan.spawnArgs, {});
});

test("prepare re-reads global JSON on every call and recovers after malformed or unsupported config", async (t) => {
  const fx = fixture(t);
  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: MODEL_A, reasoning_effort: "high" } } },
  });
  const { client } = await connected(t, fx);

  const first = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_TEXT,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(first.isError, false);
  assert.equal(first.payload.plan.model, MODEL_A);
  assert.equal(first.payload.plan.reasoning_effort, "high");

  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: MODEL_B, reasoning_effort: "low" } } },
  });
  const changed = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_STRUCTURED,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(changed.isError, false);
  assert.equal(changed.payload.plan.model, MODEL_B);
  assert.equal(changed.payload.plan.reasoning_effort, "low");

  const malformedSecret = "ZZ_MALFORMED_JSON_SECRET";
  writeFileSync(
    fx.configPath,
    `{"subagents":{"roles":{"co-fixer":{"model":"${malformedSecret}",}}}}`,
  );
  const malformed = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_TEXT,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(malformed.isError, true);
  assert.equal(Object.hasOwn(malformed.payload, "plan"), false);
  assert.equal(malformed.text.includes(malformedSecret), false);
  assert.equal(Object.hasOwn(malformed.structuredContent.error, "fieldPath"), false);
  assert.match(malformed.payload.error, /JSON|格式/i);
  assert.match(malformed.payload.error, /line\s+\d+|第\s*\d+\s*行/i);
  assert.doesNotMatch(malformed.payload.error, /[{}"]/);
  assert.ok(malformed.payload.error.includes(resolve(fx.configPath)) || malformed.payload.error.includes(fx.configPath));

  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: MODEL_A, reasoning_effort: "high" } } },
  });
  const recovered = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_TEXT,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(recovered.isError, false);
  assert.equal(recovered.payload.plan.model, MODEL_A);

  const unsupportedModel = "ZZ_UNSUPPORTED_MODEL_SECRET";
  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: unsupportedModel } } },
  });
  const badModel = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_TEXT,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(badModel.isError, true);
  assert.equal(Object.hasOwn(badModel.payload, "plan"), false);
  assert.equal(badModel.text.includes(unsupportedModel), false);
  assert.match(badModel.payload.error, /model|模型/i);
  assert.ok(badModel.payload.error.includes(fx.configPath));

  const unsupportedEffort = "zz-unsupported-effort-secret";
  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: MODEL_A, reasoning_effort: unsupportedEffort } } },
  });
  const badEffort = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_TEXT,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(badEffort.isError, true);
  assert.equal(Object.hasOwn(badEffort.payload, "plan"), false);
  assert.equal(badEffort.text.includes(unsupportedEffort), false);
  assert.match(badEffort.payload.error, /reasoning|effort|档位/i);
  assert.ok(badEffort.payload.error.includes(fx.configPath));

  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: MODEL_A, reasoning_effort: "high" } } },
  });
  const badRole = await callTool(client, "cohub_prepare_agent", {
    role: "not-a-cohub-role",
    modelList: MODEL_LIST_TEXT,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(badRole.isError, true);
  assert.equal(Object.hasOwn(badRole.payload, "plan"), false);
  assert.match(badRole.payload.error, /role|角色/i);

  const configRoleMarker = "zz-config-role-secret";
  writeConfig(fx.configPath, {
    subagents: { roles: { [configRoleMarker]: { model: MODEL_A } } },
  });
  const invalidConfigRole = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_TEXT,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(invalidConfigRole.isError, true);
  assert.equal(Object.hasOwn(invalidConfigRole.payload, "plan"), false);
  assert.equal(invalidConfigRole.text.includes(configRoleMarker), false);
  assert.ok(invalidConfigRole.payload.error.includes(fx.configPath));
  assert.match(invalidConfigRole.payload.error, /配置|config|subagents/i);
});

test("prepare reports sanitized config field paths across wrong roles, models, and efforts", async (t) => {
  const fx = fixture(t);
  const { client } = await connected(t, fx);
  const prepare = (role = "co-fixer") => callTool(client, "cohub_prepare_agent", {
    role,
    modelList: MODEL_LIST_STRUCTURED,
    spawnTool: MODERN_SPAWN,
  });

  const wrongEffortSecret = "ZZ_ORACLE_EFFORT_SECRET";
  writeConfig(fx.configPath, {
    subagents: {
      roles: {
        "co-oracle": { model: MODEL_A, reasoning_effort: { token: wrongEffortSecret } },
      },
    },
  });
  const wrongEffortType = await prepare("co-fixer");
  assert.equal(wrongEffortType.isError, true);
  assert.equal(
    wrongEffortType.structuredContent.error.fieldPath,
    "subagents.roles.co-oracle.reasoning_effort",
  );
  assert.match(wrongEffortType.payload.error, /配置|字段|config|field/i);
  assert.ok(wrongEffortType.text.includes("subagents.roles.co-oracle.reasoning_effort"));
  assert.equal(wrongEffortType.text.includes("co-fixer.reasoning_effort"), false);
  assert.equal(wrongEffortType.text.includes(wrongEffortSecret), false);

  const badDefaultsSecret = "ZZ_DEFAULTS_MODEL_SECRET";
  writeConfig(fx.configPath, {
    subagents: {
      defaults: { model: { token: badDefaultsSecret } },
      roles: { "co-fixer": { reasoning_effort: "high" } },
    },
  });
  const badDefaultsModel = await prepare();
  assert.equal(badDefaultsModel.isError, true);
  assert.equal(badDefaultsModel.structuredContent.error.fieldPath, "subagents.defaults.model");
  assert.ok(badDefaultsModel.text.includes("subagents.defaults.model"));
  assert.equal(badDefaultsModel.text.includes(badDefaultsSecret), false);

  const unsupportedModel = "ZZ_UNSUPPORTED_ORACLE_MODEL";
  writeConfig(fx.configPath, {
    subagents: {
      roles: { "co-oracle": { model: unsupportedModel, reasoning_effort: "high" } },
    },
  });
  const badModel = await prepare("co-oracle");
  assert.equal(badModel.isError, true);
  assert.equal(badModel.structuredContent.error.fieldPath, "subagents.roles.co-oracle.model");
  assert.match(badModel.payload.error, /model|模型/i);
  assert.ok(badModel.text.includes("subagents.roles.co-oracle.model"));
  assert.equal(badModel.text.includes(unsupportedModel), false);

  const unsupportedEffort = "zz-oracle-effort-secret";
  writeConfig(fx.configPath, {
    subagents: {
      roles: { "co-oracle": { model: MODEL_A, reasoning_effort: unsupportedEffort } },
    },
  });
  const badEffort = await prepare("co-oracle");
  assert.equal(badEffort.isError, true);
  assert.equal(
    badEffort.structuredContent.error.fieldPath,
    "subagents.roles.co-oracle.reasoning_effort",
  );
  assert.match(badEffort.payload.error, /reasoning|effort|档位/i);
  assert.ok(badEffort.text.includes("subagents.roles.co-oracle.reasoning_effort"));
  assert.equal(badEffort.text.includes(unsupportedEffort), false);

  const unknownRoleSecret = "zz-config-role-secret-with-token";
  writeConfig(fx.configPath, {
    subagents: { roles: { [unknownRoleSecret]: { model: MODEL_A } } },
  });
  const badRole = await prepare();
  assert.equal(badRole.isError, true);
  assert.equal(badRole.structuredContent.error.fieldPath, "subagents.roles");
  assert.ok(badRole.text.includes("subagents.roles"));
  assert.equal(badRole.text.includes(unknownRoleSecret), false);

  const unknownFieldSecret = "zz-untrusted-field-secret";
  writeConfig(fx.configPath, {
    subagents: { roles: { "co-oracle": { [unknownFieldSecret]: "secret-value" } } },
  });
  const badField = await prepare();
  assert.equal(badField.isError, true);
  assert.equal(badField.structuredContent.error.fieldPath, "subagents.roles.co-oracle");
  assert.ok(badField.text.includes("subagents.roles.co-oracle"));
  assert.equal(badField.text.includes(unknownFieldSecret), false);
});

test("prepare rejects deletion of an observed global config and recovers after restoration", async (t) => {
  const fx = fixture(t);
  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: MODEL_A, reasoning_effort: "high" } } },
  });
  const { client } = await connected(t, fx);

  unlinkSync(fx.configPath);
  const deletedBeforeRead = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_TEXT,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(deletedBeforeRead.isError, true);
  assert.equal(Object.hasOwn(deletedBeforeRead.payload, "plan"), false);
  assert.match(deletedBeforeRead.payload.error, /delete|removed|missing|不存在|删除/i);
  assert.ok(deletedBeforeRead.payload.error.includes(fx.configPath));

  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: MODEL_A, reasoning_effort: "high" } } },
  });
  const restored = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_TEXT,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(restored.isError, false);
  assert.equal(restored.payload.plan.model, MODEL_A);

  unlinkSync(fx.configPath);
  const deletedAfterRead = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_TEXT,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(deletedAfterRead.isError, true);
  assert.equal(Object.hasOwn(deletedAfterRead.payload, "plan"), false);
  assert.ok(deletedAfterRead.payload.error.includes(fx.configPath));

  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: MODEL_B, reasoning_effort: "low" } } },
  });
  const recovered = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_STRUCTURED,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(recovered.isError, false);
  assert.equal(recovered.payload.plan.model, MODEL_B);
});

test("prepare records a malformed default config so later deletion cannot fall back to inheritance", async (t) => {
  const fx = fixture(t);
  const { client } = await connected(t, fx);
  const request = {
    role: "co-fixer",
    modelList: MODEL_LIST_STRUCTURED,
    spawnTool: MODERN_SPAWN,
  };

  const initial = await callTool(client, "cohub_prepare_agent", request);
  assert.equal(initial.isError, false);
  assert.equal(initial.payload.configPresent, false);

  writeFileSync(fx.configPath, `{"subagents":{"roles":{"co-fixer":{"model":"ZZ_MALFORMED"}}}}`);
  const malformed = await callTool(client, "cohub_prepare_agent", request);
  assert.equal(malformed.isError, true);
  assert.equal(Object.hasOwn(malformed.payload, "plan"), false);
  assert.match(malformed.payload.error, /JSON|格式/i);

  unlinkSync(fx.configPath);
  const deleted = await callTool(client, "cohub_prepare_agent", request);
  assert.equal(deleted.isError, true);
  assert.equal(Object.hasOwn(deleted.payload, "plan"), false);
  assert.match(deleted.payload.error, /delete|removed|missing|不存在|删除/i);
  assert.ok(deleted.payload.error.includes(fx.configPath));

  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: MODEL_A, reasoning_effort: "high" } } },
  });
  const restored = await callTool(client, "cohub_prepare_agent", request);
  assert.equal(restored.isError, false);
  assert.equal(restored.payload.plan.model, MODEL_A);
});

test("prepare uses COHUB_CONFIG as the single global file and rejects a missing explicit path", async (t) => {
  const fx = fixture(t);
  const explicit = join(fx.root, "explicit-global.json");
  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: MODEL_A, reasoning_effort: "high" } } },
  });
  writeConfig(explicit, {
    subagents: { roles: { "co-fixer": { model: MODEL_B } } },
  });

  const explicitClient = await connected(t, fx, { env: { COHUB_CONFIG: explicit } });
  const fromExplicit = await callTool(explicitClient.client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_STRUCTURED,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(fromExplicit.isError, false);
  assert.equal(fromExplicit.payload.plan.model, MODEL_B);
  assert.equal(fromExplicit.payload.plan.reasoning_effort, undefined);
  assert.equal(resolve(fromExplicit.payload.configPath), resolve(explicit));
  assert.equal(fromExplicit.payload.configPresent, true);

  const missing = join(fx.root, "missing-global.json");
  const missingClient = await connected(t, fx, { env: { COHUB_CONFIG: missing } });
  const failed = await callTool(missingClient.client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_STRUCTURED,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(failed.isError, true);
  assert.equal(Object.hasOwn(failed.payload, "plan"), false);
  assert.ok(failed.payload.error.includes(missing));
});

test("prepare rejects relative COHUB_CONFIG and CODEX_HOME without reading cwd decoys", async (t) => {
  const fx = fixture(t);
  const relativeConfig = join("global-dir", "config.json");
  const relativeConfigSecret = "ZZ_RELATIVE_CONFIG_SECRET";
  writeConfig(join(fx.project, relativeConfig), {
    subagents: { roles: { "co-fixer": { model: relativeConfigSecret } } },
  });
  const relativeConfigClient = await connected(t, fx, {
    cwd: fx.project,
    env: { COHUB_CONFIG: relativeConfig },
  });
  const configError = await callTool(relativeConfigClient.client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_STRUCTURED,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(configError.isError, true);
  assert.equal(Object.hasOwn(configError.payload, "plan"), false);
  assert.match(configError.payload.error, /absolute path|绝对路径|相对路径/i);
  assert.match(configError.payload.error, /COHUB_CONFIG/);
  assert.ok(configError.payload.error.includes(relativeConfig));
  assert.equal(configError.text.includes(relativeConfigSecret), false);

  const relativeHome = "codex-dir";
  const relativeHomeSecret = "ZZ_RELATIVE_HOME_SECRET";
  writeConfig(join(fx.project, relativeHome, "oh-my-codex-cohub", "config.json"), {
    subagents: { roles: { "co-fixer": { model: relativeHomeSecret } } },
  });
  const relativeHomeClient = await connected(t, fx, {
    cwd: fx.project,
    env: { COHUB_CONFIG: "", CODEX_HOME: relativeHome },
  });
  const homeError = await callTool(relativeHomeClient.client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_STRUCTURED,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(homeError.isError, true);
  assert.equal(Object.hasOwn(homeError.payload, "plan"), false);
  assert.match(homeError.payload.error, /absolute path|绝对路径|相对路径/i);
  assert.match(homeError.payload.error, /CODEX_HOME/);
  assert.ok(homeError.payload.error.includes(relativeHome));
  assert.equal(homeError.text.includes(relativeHomeSecret), false);
});

test("negotiates protocol versions, keeps legacy text output, and ignores notifications", async (t) => {
  const fx = fixture(t);
  const modern = await connected(t, fx);
  assert.equal(modern.init.result.protocolVersion, "2025-06-18");
  assert.equal(modern.client.messages.length, 1);

  const modernBefore = modern.client.messages.length;
  modern.client.notify("notifications/cancelled", { requestId: 7, reason: "test" });
  modern.client.notify("unknown/notification", {});
  await delay(100);
  assert.equal(modern.client.messages.length, modernBefore);

  const legacy = await connected(t, fx, { protocolVersion: "2024-11-05" });
  assert.equal(legacy.init.result.protocolVersion, "2024-11-05");
  assert.equal(legacy.client.messages.length, 1);
  const listed = await legacy.client.rpc("tools/list", {});
  assert.equal(listed.result.tools.length, 2);

  const legacyBefore = legacy.client.messages.length;
  legacy.client.notify("notifications/cancelled", { requestId: 9 });
  await delay(100);
  assert.equal(legacy.client.messages.length, legacyBefore);

  const prepared = await callTool(legacy.client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_STRUCTURED,
    spawnTool: FORK_CONTEXT_SPAWN,
  }, { structured: false });
  assert.equal(prepared.isError, false);
  assert.equal(prepared.payload.plan.role, "co-fixer");
  assert.equal(JSON.parse(prepared.text).plan.role, "co-fixer");

  writeConfig(fx.configPath, {
    subagents: { roles: { "co-oracle": { reasoning_effort: 7 } } },
  });
  const legacyError = await callTool(legacy.client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_STRUCTURED,
    spawnTool: FORK_CONTEXT_SPAWN,
  }, { structured: false });
  assert.equal(legacyError.isError, true);
  assert.equal(typeof legacyError.payload.error, "string");
  assert.equal(legacyError.payload.fieldPath, "subagents.roles.co-oracle.reasoning_effort");
  assert.ok(legacyError.text.includes("subagents.roles.co-oracle.reasoning_effort"));
});

test("audit maps sanitized receipt and thread metadata without leaking sensitive fields", async (t) => {
  const fx = fixture(t);
  writeConfig(fx.configPath, {
    subagents: { roles: { "co-fixer": { model: MODEL_A, reasoning_effort: "high" } } },
  });
  const { client } = await connected(t, fx);
  const prepared = await callTool(client, "cohub_prepare_agent", {
    role: "co-fixer",
    modelList: MODEL_LIST_TEXT,
    spawnTool: MODERN_SPAWN,
  });
  assert.equal(prepared.isError, false);

  const marker = "ZZ_PRIVATE_AUDIT_MATERIAL";
  const audited = await callTool(client, "cohub_audit_agent", {
    taskId: "task-audit-1",
    configPath: prepared.payload.configPath,
    plan: {
      ...prepared.payload.plan,
      prompt: `${marker} prompt`,
      spawnArgs: {
        ...prepared.payload.plan.spawnArgs,
        prompt: `${marker} spawn prompt`,
      },
    },
    receipt: {
      agent_id: "agent-1",
      model: MODEL_A,
      reasoning_effort: "high",
      nickname: `${marker} nickname`,
      token: `${marker} token`,
    },
    thread: {
      id: "agent-1",
      model: MODEL_A,
      reasoningEffort: "high",
      preview: `${marker} preview`,
      prompt: `${marker} thread prompt`,
      turns: [{ text: `${marker} full thread` }],
    },
    failed: false,
  });

  assert.equal(audited.isError, false);
  assert.equal(audited.payload.taskId, "task-audit-1");
  assert.equal(audited.payload.role, "co-fixer");
  assert.equal(audited.payload.agentId, "agent-1");
  assert.equal(audited.payload.configPath, prepared.payload.configPath);
  assert.deepEqual(audited.payload.requested, { model: MODEL_A, reasoning_effort: "high" });
  assert.deepEqual(audited.payload.actual, { model: MODEL_A, reasoning_effort: "high" });
  assert.equal(audited.payload.evidence.hostThread, "matched");
  assert.equal(audited.payload.status, "confirmed");
  assert.equal(audited.text.includes(marker), false);

  const failedAudit = await callTool(client, "cohub_audit_agent", {
    taskId: "task-audit-failed",
    configPath: prepared.payload.configPath,
    plan: prepared.payload.plan,
    receipt: { agent_id: "", token: marker },
    thread: {
      id: "agent-failed",
      model: MODEL_A,
      reasoningEffort: "high",
      prompt: `${marker} failed thread`,
    },
    failed: true,
  });

  assert.equal(failedAudit.isError, false);
  assert.equal(failedAudit.payload.status, "failed");
  assert.equal(failedAudit.payload.agentId, null);
  assert.equal(failedAudit.payload.note, "spawn failed without a valid agent id");
  assert.equal(failedAudit.text.includes(marker), false);
});