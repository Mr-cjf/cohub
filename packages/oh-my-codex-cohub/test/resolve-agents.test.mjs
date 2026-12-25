import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseAgentConfig,
  readAgentConfig,
  resolveAgent,
  resolveAgentConfig,
  resolveAgents,
  resolveDispatchPlan,
} from "../scripts/resolve-agents.mjs";

const script = fileURLToPath(new URL("../scripts/resolve-agents.mjs", import.meta.url));
const schemaPath = fileURLToPath(new URL("../config/cohub.schema.json", import.meta.url));
const roles = [
  "co-orchestrator", "co-planner", "co-oracle", "co-librarian", "co-explorer", "co-designer",
  "co-fixer", "co-observer", "co-council", "co-rule-user", "co-rule-project", "co-rule-app",
];

// 最小合成夹具：仅用于覆盖合并、校验与派发参数适配，不代表真实模型目录。
const capabilities = {
  models: [
    { id: "gpt-6.1-sol", reasoning_efforts: ["low", "medium", "high"] },
    { id: "ccs-minimax/MiniMax-M3", reasoning_efforts: ["low", "high"] },
    { id: "gpt-6.3-astra", reasoning_efforts: ["low", "persistent"] },
    { id: "fixture-model-explicit", reasoning_efforts: ["low", "high"] },
  ],
  inherited: { model: "gpt-6.1-sol", reasoning_effort: "medium" },
  supports: { model: true, reasoning_effort: true, fork_turns_none: true },
};

const modernCapabilities = {
  ...capabilities,
  supports: { model: true, reasoning_effort: true, fork_context_false: true },
};

const directCapabilities = {
  ...capabilities,
  supports: { model: true, reasoning_effort: true, direct: true },
};

const RAW_MODEL_LIST = `Available model overrides (optional; inherited parent model is preferred):
- \`gpt-6.3-astra\`: Synthetic model. Reasoning efforts: low (default), persistent.
- \`ccs-minimax/MiniMax-M3\`: Synthetic model. Reasoning efforts: low, high.`;

const RAW_SPAWN_SCHEMA = {
  type: "object",
  properties: {
    fork_context: { type: "boolean" },
    model: { type: "string" },
    reasoning_effort: { type: "string" },
  },
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "cohub-agent-config-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, cwd, home };
}

function save(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
}

function defaultConfigPath(f) {
  return join(f.home, ".codex", "oh-my-codex-cohub", "config.json");
}

function userConfig(f, value) {
  return save(defaultConfigPath(f), value);
}

function options(f, extra = {}) {
  return { cwd: f.cwd, homeDir: f.home, env: {}, ...extra };
}

test("resolves one role with legacy fork_turns capability and emits only explicit spawn fields", (t) => {
  const f = fixture(t);
  const result = resolveAgent("co-explorer", options(f, {
    config: { subagents: { roles: { "co-explorer": { model: "ccs-minimax/MiniMax-M3" } } } },
    capabilities,
  }));
  assert.equal(result.model, "ccs-minimax/MiniMax-M3");
  assert.equal(result.reasoning_effort, undefined);
  assert.deepEqual(result.spawnArgs, { model: "ccs-minimax/MiniMax-M3", fork_turns: "none" });
});

test("merges explicit in-memory layers in order and records field sources", () => {
  const layers = [
    {
      source: "base",
      path: "/fixtures/base.json",
      config: { subagents: { defaults: { model: "ccs-minimax/MiniMax-M3", reasoning_effort: "low" } } },
    },
    {
      source: "role",
      path: "/fixtures/role.json",
      config: {
        subagents: {
          defaults: { reasoning_effort: "high" },
          roles: { "co-explorer": { model: "gpt-6.1-sol" } },
        },
      },
    },
  ];
  const result = resolveAgent("co-explorer", { layers, capabilities: modernCapabilities });
  assert.equal(result.source, "role");
  assert.equal(result.model, "gpt-6.1-sol");
  assert.equal(result.reasoning_effort, "high");
  assert.deepEqual(result.fieldSources, {
    model: { source: "role", path: "/fixtures/role.json" },
    reasoning_effort: { source: "role", path: "/fixtures/role.json" },
  });
  assert.deepEqual(result.spawnArgs, {
    model: "gpt-6.1-sol",
    reasoning_effort: "high",
    fork_context: false,
  });
});

test("in-memory config and per-role overrides bypass disk discovery", (t) => {
  const f = fixture(t);
  const opts = options(f, {
    env: { COHUB_CONFIG: join(f.root, "missing-env.json") },
    config: { subagents: { defaults: { model: "ccs-minimax/MiniMax-M3" } } },
    overrides: {
      "co-fixer": { model: "gpt-6.1-sol", reasoning_effort: "low" },
    },
    capabilities: modernCapabilities,
  });

  const results = resolveAgents(["co-explorer", "co-fixer"], opts);
  assert.equal(results[0].model, "ccs-minimax/MiniMax-M3");
  assert.equal(results[0].spawnArgs.fork_context, false);
  assert.equal(results[1].model, "gpt-6.1-sol");
  assert.equal(results[1].reasoning_effort, "low");
  assert.equal(results[1].source, "task");

  const plan = resolveDispatchPlan(["co-explorer", "co-fixer"], opts);
  assert.deepEqual(plan.results, results);
  assert.deepEqual(plan.warnings, []);
  assert.equal(Object.hasOwn(plan, "configPath"), false);
  assert.equal(Object.hasOwn(plan, "configPresent"), false);

  const direct = resolveAgent("co-fixer", {
    config: { subagents: { defaults: { model: "ccs-minimax/MiniMax-M3" } } },
    overrides: { model: "gpt-6.1-sol" },
    capabilities,
  });
  assert.equal(direct.model, "gpt-6.1-sol");
  assert.equal(direct.source, "task");
});

test("higher layer null and one-time null overrides restore native inheritance", () => {
  const layered = resolveAgentConfig("co-explorer", [
    { source: "base", config: { subagents: { defaults: { model: "gpt-6.1-sol", reasoning_effort: "high" } } } },
    { source: "reset", config: { subagents: { defaults: { model: null, reasoning_effort: null } } } },
  ], { capabilities: modernCapabilities });
  assert.equal(layered.model, undefined);
  assert.equal(layered.reasoning_effort, undefined);
  assert.deepEqual(layered.spawnArgs, {});

  const overridden = resolveAgent("co-fixer", {
    config: { subagents: { defaults: { model: "ccs-minimax/MiniMax-M3", reasoning_effort: "high" } } },
    overrides: { model: null, reasoning_effort: null },
    capabilities: modernCapabilities,
  });
  assert.deepEqual(overridden.spawnArgs, {});
});

test("requires and validates runtime model, effort, and isolation support", (t) => {
  const f = fixture(t);
  for (const config of [
    { model: "ccs-minimax/MiniMax-M3" },
    { reasoning_effort: "high" },
  ]) assert.throws(() => resolveAgent("co-fixer", options(f, { overrides: config })), /capabilit/i);

  assert.throws(() => resolveAgent("co-fixer", options(f, { overrides: { model: "unknown-model" }, capabilities })), /unknown model/i);
  assert.throws(() => resolveAgent("co-fixer", options(f, {
    overrides: { model: "ccs-minimax/MiniMax-M3", reasoning_effort: "medium" },
    capabilities,
  })), /does not support reasoning/i);
  assert.throws(() => resolveAgent("co-fixer", options(f, {
    overrides: { reasoning_effort: "high" },
    capabilities: { ...capabilities, inherited: { model: null } },
  })), /inherited model/i);
  assert.throws(() => resolveAgent("co-fixer", options(f, {
    overrides: { model: "ccs-minimax/MiniMax-M3" },
    capabilities: { ...capabilities, supports: { model: false, reasoning_effort: true, fork_turns_none: true } },
  })), /support.*model/i);
  assert.throws(() => resolveAgent("co-fixer", options(f, {
    overrides: { reasoning_effort: "high" },
    capabilities: { ...capabilities, supports: { model: true, reasoning_effort: false, fork_turns_none: true } },
  })), /support.*reasoning|support.*effort/i);
  assert.throws(() => resolveAgent("co-fixer", options(f, {
    overrides: { model: "ccs-minimax/MiniMax-M3" },
    capabilities: { ...capabilities, supports: { model: true, reasoning_effort: true } },
  })), /fork_turns|fork_context|direct|isolat/i);
});

test("normalizes raw model-list and spawn-schema capabilities including persistent effort", (t) => {
  const f = fixture(t);
  const result = resolveAgent("co-fixer", options(f, {
    config: {
      subagents: {
        roles: { "co-fixer": { model: "gpt-6.3-astra", reasoning_effort: "persistent" } },
      },
    },
    capabilities: {
      modelList: RAW_MODEL_LIST,
      spawnTool: RAW_SPAWN_SCHEMA,
      inherited: { model: "gpt-6.1-sol", reasoning_effort: "medium" },
    },
  }));
  assert.equal(result.model, "gpt-6.3-astra");
  assert.equal(result.reasoning_effort, "persistent");
  assert.deepEqual(result.spawnArgs, {
    model: "gpt-6.3-astra",
    reasoning_effort: "persistent",
    fork_context: false,
  });

  assert.throws(() => resolveAgent("co-fixer", options(f, {
    overrides: { model: "gpt-6.3-astra", reasoning_effort: "turbo" },
    capabilities: { modelList: RAW_MODEL_LIST, spawnTool: RAW_SPAWN_SCHEMA },
  })), /does not support reasoning/i);
});

test("adapts explicit overrides to legacy, modern, and direct host interfaces without mixing args", (t) => {
  const f = fixture(t);
  const config = { subagents: { roles: { "co-fixer": { model: "gpt-6.1-sol" } } } };
  const cases = [
    { capabilities, spawnArgs: { model: "gpt-6.1-sol", fork_turns: "none" } },
    { capabilities: modernCapabilities, spawnArgs: { model: "gpt-6.1-sol", fork_context: false } },
    { capabilities: directCapabilities, spawnArgs: { model: "gpt-6.1-sol" } },
    {
      capabilities: {
        ...capabilities,
        supports: {
          model: true,
          reasoning_effort: true,
          fork_turns_none: true,
          fork_context_false: true,
          direct: true,
        },
      },
      spawnArgs: { model: "gpt-6.1-sol", fork_turns: "none" },
    },
  ];
  for (const item of cases) {
    const result = resolveAgent("co-fixer", options(f, { config, capabilities: item.capabilities }));
    assert.deepEqual(result.spawnArgs, item.spawnArgs);
  }

  const effortOnly = resolveAgent("co-fixer", options(f, {
    config: {
      subagents: {
        roles: { "co-fixer": { reasoning_effort: "persistent" } },
      },
    },
    capabilities: {
      ...directCapabilities,
      inherited: { model: "gpt-6.3-astra", reasoning_effort: "low" },
    },
  }));
  assert.deepEqual(effortOnly.spawnArgs, { reasoning_effort: "persistent" });
});

test("omits fork args for raw native inheritance and preserves explicit legacy fork_turns capability", (t) => {
  const f = fixture(t);
  const rawForkTurnsNoneSchema = {
    type: "object",
    properties: {
      fork_turns: { type: "string", enum: ["none"] },
      model: { type: "string" },
      reasoning_effort: { type: "string" },
    },
  };
  const rawForkTurnsNoneCapabilities = {
    modelList: RAW_MODEL_LIST,
    spawnTool: rawForkTurnsNoneSchema,
  };
  const cases = [
    { capabilities: undefined, spawnArgs: {} },
    { capabilities, spawnArgs: { fork_turns: "all" } },
    { capabilities: modernCapabilities, spawnArgs: {} },
    { capabilities: directCapabilities, spawnArgs: {} },
    { capabilities: { modelList: RAW_MODEL_LIST, spawnTool: RAW_SPAWN_SCHEMA }, spawnArgs: {} },
    { capabilities: rawForkTurnsNoneCapabilities, spawnArgs: {} },
    {
      capabilities: {
        models: [],
        inherited: {},
        supports: {
          model: false,
          reasoning_effort: false,
          fork_turns_none: false,
          fork_context_false: false,
          direct: false,
        },
      },
      spawnArgs: {},
    },
  ];
  for (const item of cases) {
    const result = resolveAgent("co-explorer", options(f, {
      config: {},
      capabilities: item.capabilities,
    }));
    assert.deepEqual(result.spawnArgs, item.spawnArgs);
  }

  const rawWithOverride = resolveAgent("co-explorer", options(f, {
    config: { subagents: { roles: { "co-explorer": { model: "ccs-minimax/MiniMax-M3" } } } },
    capabilities: rawForkTurnsNoneCapabilities,
  }));
  assert.deepEqual(rawWithOverride.spawnArgs, {
    model: "ccs-minimax/MiniMax-M3",
    fork_turns: "none",
  });
});

test("rejects unknown roles, unknown fields, malformed types, and blank or padded values", (t) => {
  const f = fixture(t);
  assert.throws(() => resolveAgent("co-not-a-role", options(f)), /unknown role/i);

  for (const config of [
    { subagents: { defaults: { variant: "high" } } },
    { subagents: { roles: { "co-fixer": { variant: "high" } } } },
    { subagents: { typo: {} } },
    { unexpected: true },
    { subagents: { roles: { "co-fixer": { model: 4 } } } },
    { subagents: { roles: { "co-fixer": { model: "" } } } },
    { subagents: { roles: { "co-fixer": { model: "   " } } } },
    { subagents: { roles: { "co-fixer": { model: " gpt-6.1-sol " } } } },
    { subagents: { defaults: { reasoning_effort: "" } } },
    { subagents: { defaults: { reasoning_effort: "   " } } },
    { subagents: { defaults: { reasoning_effort: " high " } } },
    { subagents: { roles: { "co-fixer": null } } },
    { subagents: { roles: { "co-unknown": {} } } },
    { subagents: null },
  ]) {
    assert.throws(
      () => resolveAgent("co-fixer", { config, capabilities }),
      /unknown|invalid|variant|field|must be|whitespace|prototype|object/i,
    );
  }
  assert.throws(
    () => resolveAgent("co-fixer", {
      config: JSON.parse('{"subagents":{"defaults":{"__proto__":{"polluted":true}}}}'),
      capabilities,
    }),
    /unknown|prototype/i,
  );
  assert.equal({}.polluted, undefined);
});

test("allows dynamic effort tokens in config and validates them against the effective model", (t) => {
  const f = fixture(t);
  assert.doesNotThrow(() => parseAgentConfig(JSON.stringify({
    subagents: { roles: { "co-observer": { reasoning_effort: "persistent" } } },
  })));

  const config = { subagents: { roles: { "co-fixer": { reasoning_effort: "persistent" } } } };
  assert.throws(
    () => resolveAgent("co-fixer", options(f, { config, capabilities })),
    /does not support reasoning/i,
  );
  const result = resolveAgent("co-fixer", options(f, {
    config,
    capabilities: {
      ...modernCapabilities,
      inherited: { model: "gpt-6.3-astra", reasoning_effort: "low" },
    },
  }));
  assert.equal(result.reasoning_effort, "persistent");
  assert.deepEqual(result.spawnArgs, { reasoning_effort: "persistent", fork_context: false });
});

test("reads shipped examples and treats legacy agents settings as ignored with a warning", (t) => {
  const f = fixture(t);
  const full = readAgentConfig(new URL("../config/cohub.example.json", import.meta.url));
  const subagents = readAgentConfig(new URL("../config/subagents.example.json", import.meta.url));
  assert.equal(subagents.title, "Subagent model override example");
  for (const example of [full, subagents]) {
    assert.equal(example.subagents.defaults.model, null);
    assert.equal(example.subagents.defaults.reasoning_effort, null);
    for (const role of roles) {
      assert.equal(example.subagents.roles[role].model, null);
      assert.equal(example.subagents.roles[role].reasoning_effort, null);
    }
  }

  const legacyOnly = resolveAgent("co-explorer", options(f, {
    config: { agents: { "co-explorer": { model: "deepseek/deepseek-v4-flash", variant: "low" } } },
    capabilities,
  }));
  assert.deepEqual(legacyOnly.spawnArgs, { fork_turns: "all" });
  assert.match(legacyOnly.warnings.join(" "), /legacy.*agents/i);

  const mixed = resolveAgent("co-explorer", options(f, {
    config: {
      agents: { "co-explorer": { model: "deepseek/deepseek-v4-flash", variant: "low" } },
      subagents: { roles: { "co-explorer": { model: "ccs-minimax/MiniMax-M3" } } },
    },
    capabilities,
  }));
  assert.equal(mixed.model, "ccs-minimax/MiniMax-M3");
  assert.doesNotMatch(mixed.model, /deepseek/i);
  assert.match(mixed.warnings.join(" "), /legacy.*agents/i);
});

test("schema declares dynamic reasoning efforts, strict whitespace, metadata, and all roles", () => {
  const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
  assert.equal(schema.properties.subagents.additionalProperties, false);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.$schema.type, "string");
  assert.equal(schema.properties.title.type, "string");
  assert.equal(schema.properties.description.type, "string");
  assert.deepEqual(Object.keys(schema.properties.subagents.properties.roles.properties).sort(), [...roles].sort());
  for (const role of roles) {
    assert.equal(schema.properties.subagents.properties.roles.properties[role].$ref, "#/$defs/subagentSettings");
  }

  const settings = schema.$defs.subagentSettings;
  assert.equal(settings.additionalProperties, false);
  assert.equal(Object.hasOwn(settings.properties.reasoning_effort, "enum"), false);
  for (const key of ["model", "reasoning_effort"]) {
    const field = settings.properties[key];
    assert.ok(field.type.includes("string"));
    assert.ok(field.type.includes("null"));
    assert.equal(field.minLength, 1);
    const pattern = new RegExp(field.pattern);
    assert.equal(pattern.test("persistent"), true);
    assert.equal(pattern.test(""), false);
    assert.equal(pattern.test(" high "), false);
  }
  assert.match(settings.properties.reasoning_effort.description, /运行时|runtime/i);
});

test("parse and read errors are locatable without echoing invalid config content", (t) => {
  const f = fixture(t);
  const secret = "sk-invalid-config-secret-92841";
  assert.throws(() => parseAgentConfig(`not-json-${secret}`, "inline config"), (error) => {
    const message =String(error.message);
    assert.match(message, /Invalid JSON/i);
    assert.match(message, /inline config/);
    assert.doesNotMatch(message, new RegExp(secret));
    return true;
  });

  const badPath = save(join(f.root, "bad-config.json"), `not-json-${secret}`);
  for (const call of [
    () => readAgentConfig(badPath),
    () => resolveDispatchPlan(["co-explorer"], options(f, { configPath: badPath })),
  ]) {
    assert.throws(call, (error) => {
      const message = String(error.message);
      assert.match(message, /Invalid JSON/i);
      assert.match(message, /bad-config\.json/);
      assert.doesNotMatch(message, new RegExp(secret));
      return true;
    });
  }

  const asDir = join(f.root, "config-is-a-directory");
  mkdirSync(asDir);
  assert.throws(() => resolveDispatchPlan(["co-explorer"], options(f, { configPath: asDir })), (error) => {
    const message = String(error.message);
    assert.match(message, /read|EISDIR/i);
    assert.ok(message.includes(asDir));
    assert.doesNotMatch(message, new RegExp(secret));
    return true;
  });

  const homeWithDir = fixture(t);
  mkdirSync(defaultConfigPath(homeWithDir), { recursive: true });
  assert.throws(() => resolveDispatchPlan(["co-explorer"], options(homeWithDir)), /read|EISDIR/i);
});

test("ignores project and legacy config files, including bad JSON, and warns on missing default", (t) => {
  const f = fixture(t);
  const projectPath = save(join(f.cwd, ".codex", "cohub.json"), `not-json-project-secret`);
  const legacyPath = save(join(f.home, ".config", "oh-my-codex-cohub", "config.json"), `not-json-legacy-secret`);

  const first = resolveDispatchPlan(["co-explorer", "co-fixer"], options(f));
  const expectedPath = resolve(defaultConfigPath(f));
  assert.equal(first.configPath, expectedPath);
  assert.equal(first.configPresent, false);
  assert.equal(first.results[0].source, "default");
  assert.equal(first.results[0].model, undefined);
  assert.deepEqual(first.results[0].spawnArgs, {});
  assert.equal(first.warnings.length, 1);
  assert.deepEqual(first.results[0].warnings, first.warnings);
  assert.deepEqual(first.results[1].warnings, first.warnings);
  assert.ok(first.warnings[0].includes(expectedPath));
  assert.match(first.warnings[0], /not found|missing/i);
  assert.match(first.warnings[0], /native|inherit/i);

  save(projectPath, { subagents: { defaults: { model: "ccs-minimax/MiniMax-M3" } } });
  save(legacyPath, { subagents: { defaults: { model: "gpt-6.1-sol" } } });
  const second = resolveDispatchPlan(["co-explorer"], options(f, { capabilities }));
  assert.equal(second.configPresent, false);
  assert.equal(second.results[0].model, undefined);
  assert.equal(second.results[0].source, "default");
});

test("selects exactly one global file with configPath > COHUB_CONFIG > CODEX_HOME > home precedence", (t) => {
  const f = fixture(t);
  const codexHome = join(f.root, "codex-home");
  const homePath = userConfig(f, { subagents: { defaults: { model: "ccs-minimax/MiniMax-M3" } } });
  const codexHomePath = save(join(codexHome, "oh-my-codex-cohub", "config.json"), {
    subagents: { defaults: { model: "gpt-6.3-astra" } },
  });
  const envPath = save(join(f.root, "env-config.json"), {
    subagents: { defaults: { model: "gpt-6.1-sol" } },
  });
  const explicitPath = save(join(f.root, "explicit-config.json"), {
    subagents: { defaults: { model: "fixture-model-explicit" } },
  });

  const explicit = resolveDispatchPlan(["co-explorer"], options(f, {
    configPath: explicitPath,
    env: { COHUB_CONFIG: envPath, CODEX_HOME: codexHome },
    capabilities,
  }));
  assert.equal(explicit.results[0].model, "fixture-model-explicit");
  assert.equal(explicit.results[0].source, "config");
  assert.equal(explicit.configPath, resolve(explicitPath));
  assert.equal(explicit.configPresent, true);

  const envSelected = resolveDispatchPlan(["co-explorer"], options(f, {
    env: { COHUB_CONFIG: envPath, CODEX_HOME: codexHome },
    capabilities,
  }));
  assert.equal(envSelected.results[0].model, "gpt-6.1-sol");
  assert.equal(envSelected.results[0].source, "env");
  assert.equal(envSelected.configPath, resolve(envPath));
  assert.equal(envSelected.configPresent, true);

  const codexSelected = resolveDispatchPlan(["co-explorer"], options(f, {
    env: { COHUB_CONFIG: "", CODEX_HOME: codexHome },
    capabilities,
  }));
  assert.equal(codexSelected.results[0].model, "gpt-6.3-astra");
  assert.equal(codexSelected.results[0].source, "user");
  assert.equal(codexSelected.configPath, resolve(codexHomePath));
  assert.equal(codexSelected.configPresent, true);

  const homeSelected = resolveDispatchPlan(["co-explorer"], options(f, { capabilities }));
  assert.equal(homeSelected.results[0].model, "ccs-minimax/MiniMax-M3");
  assert.equal(homeSelected.results[0].source, "user");
  assert.equal(homeSelected.configPath, resolve(homePath));
  assert.equal(homeSelected.configPresent, true);
});

test("rejects relative COHUB_CONFIG and CODEX_HOME while retaining relative CLI --config diagnostics", (t) => {
  const f = fixture(t);
  const relativeConfigPath = join(".codex", "cohub.json");
  const relativeCodexHome = ".codex";
  save(join(f.cwd, relativeConfigPath), {
    subagents: { defaults: { model: "ccs-minimax/MiniMax-M3" } },
  });
  save(join(f.cwd, relativeCodexHome, "oh-my-codex-cohub", "config.json"), {
    subagents: { defaults: { model: "gpt-6.1-sol" } },
  });

  assert.throws(() => resolveDispatchPlan(["co-explorer"], options(f, {
    env: { COHUB_CONFIG: relativeConfigPath },
    capabilities,
  })), /COHUB_CONFIG.*absolute/i);
  assert.throws(() => resolveDispatchPlan(["co-explorer"], options(f, {
    env: { COHUB_CONFIG: "", CODEX_HOME: relativeCodexHome },
    capabilities,
  })), /CODEX_HOME.*absolute/i);

  const caps = save(join(f.root, "caps.json"), capabilities);
  const env = { ...process.env, COHUB_CONFIG: "", CODEX_HOME: f.home };
  const diagnostic = spawnSync(process.execPath, [
    script, "--roles", "co-explorer", "--config", relativeConfigPath, "--capabilities", caps,
  ], { cwd: f.cwd, encoding: "utf8", env });
  assert.equal(diagnostic.status, 0, diagnostic.stderr);
  assert.equal(JSON.parse(diagnostic.stdout).results[0].model, "ccs-minimax/MiniMax-M3");

  const relativeEnv = spawnSync(process.execPath, [
    script, "--roles", "co-explorer", "--capabilities", caps,
  ], { cwd: f.cwd, encoding: "utf8", env: { ...env, COHUB_CONFIG: relativeConfigPath } });
  assert.equal(relativeEnv.status, 2);
  assert.equal(relativeEnv.stdout, "");
  assert.match(relativeEnv.stderr, /COHUB_CONFIG.*absolute/i);

  const relativeHome = spawnSync(process.execPath, [
    script, "--roles", "co-explorer", "--capabilities", caps,
  ], { cwd: f.cwd, encoding: "utf8", env: { ...env, COHUB_CONFIG: "", CODEX_HOME: relativeCodexHome } });
  assert.equal(relativeHome.status, 2);
  assert.equal(relativeHome.stdout, "");
  assert.match(relativeHome.stderr, /CODEX_HOME.*absolute/i);
});

test("missing explicit configPath or COHUB_CONFIG never falls back to the default global file", (t) => {
  const f = fixture(t);
  userConfig(f, { subagents: { defaults: { model: "ccs-minimax/MiniMax-M3" } } });
  const missingExplicit = join(f.root, "missing-explicit.json");
  const missingEnv = join(f.root, "missing-env.json");

  assert.throws(() => resolveDispatchPlan(["co-explorer"], options(f, { configPath: missingExplicit })), (error) => {
    const message = String(error.message);
    assert.match(message, /configPath|--config/i);
    assert.match(message, /not exist|missing/i);
    assert.ok(message.includes(resolve(missingExplicit)));
    return true;
  });
  assert.throws(() => resolveDispatchPlan(["co-explorer"], options(f, {
    env: { COHUB_CONFIG: missingEnv },
  })), (error) => {
    const message = String(error.message);
    assert.match(message, /COHUB_CONFIG/);
    assert.match(message, /not exist|missing/i);
    assert.ok(message.includes(resolve(missingEnv)));
    return true;
  });
});

test("rereads the global config on every call in the same process, including deletion and repair", (t) => {
  const f = fixture(t);
  const globalPath = userConfig(f, { subagents: { defaults: { model: "ccs-minimax/MiniMax-M3" } } });

  const first = resolveDispatchPlan(["co-explorer"], options(f, { capabilities }));
  assert.equal(first.results[0].model, "ccs-minimax/MiniMax-M3");
  assert.equal(first.configPresent, true);
  assert.equal(first.configPath, resolve(globalPath));

  save(globalPath, { subagents: { defaults: { model: "gpt-6.1-sol" } } });
  const second = resolveDispatchPlan(["co-explorer"], options(f, { capabilities }));
  assert.equal(second.results[0].model, "gpt-6.1-sol");

  const secret = "sk-reload-secret-5102";
  save(globalPath, `not-json-${secret}`);
  assert.throws(() => resolveDispatchPlan(["co-explorer"], options(f, { capabilities })), (error) => {
    assert.match(String(error.message), /Invalid JSON/i);
    assert.doesNotMatch(String(error.message), new RegExp(secret));
    return true;
  });

  save(globalPath, { subagents: { defaults: { model: "ccs-minimax/MiniMax-M3" } } });
  const repaired = resolveDispatchPlan(["co-explorer"], options(f, { capabilities }));
  assert.equal(repaired.results[0].model, "ccs-minimax/MiniMax-M3");

  rmSync(globalPath);
  const deleted = resolveDispatchPlan(["co-explorer"], options(f, { capabilities: modernCapabilities }));
  assert.equal(deleted.configPresent, false);
  assert.equal(deleted.results[0].source, "default");
  assert.equal(deleted.results[0].model, undefined);
  assert.deepEqual(deleted.results[0].spawnArgs, {});
  assert.match(deleted.warnings.join(" "), /not found|missing/i);

  const explicitPath = save(join(f.root, "env-deleted.json"), {
    subagents: { defaults: { model: "gpt-6.1-sol" } },
  });
  const explicitOptions = options(f, { env: { COHUB_CONFIG: explicitPath }, capabilities });
  assert.equal(resolveDispatchPlan(["co-explorer"], explicitOptions).configPresent, true);
  rmSync(explicitPath);
  assert.throws(() => resolveDispatchPlan(["co-explorer"], explicitOptions), /COHUB_CONFIG.*not exist/i);
});

test("keeps resolveAgents array API, adds resolveDispatchPlan, and validates batches atomically", (t) => {
  const f = fixture(t);
  let reads = 0;
  const opts = {
    ...options(f),
    capabilities: modernCapabilities,
    get config() {
      reads += 1;
      return { subagents: { defaults: { model: "ccs-minimax/MiniMax-M3" } } };
    },
  };

  assert.throws(() => resolveAgents(["co-explorer", "unknown"], opts), /unknown role/i);
  assert.equal(reads, 0);

  const results = resolveAgents(["co-explorer", "co-fixer"], opts);
  assert.equal(reads, 1);
  assert.ok(Array.isArray(results));
  assert.deepEqual(results.map(({ role }) => role), ["co-explorer", "co-fixer"]);

  const plan = resolveDispatchPlan(["co-explorer", "co-fixer"], opts);
  assert.equal(reads, 2);
  assert.deepEqual(plan.results, results);
  assert.ok(Array.isArray(plan.warnings));
});

test("validates shared config once per batch and keeps the programmatic layer entry validated", (t) => {
  const f = fixture(t);
  let validations = 0;
  const config = new Proxy({
    subagents: {
      defaults: { model: "ccs-minimax/MiniMax-M3" },
      roles: { "co-observer": { model: "gpt-6.1-sol", reasoning_effort: null } },
    },
  }, {
    ownKeys(target) {
      validations += 1;
      return Reflect.ownKeys(target);
    },
  });

  const fromConfig = resolveAgents(["co-explorer", "co-fixer"], options(f, { config, capabilities }));
  assert.equal(validations, 1);
  assert.deepEqual(fromConfig.map(({ model }) => model), ["ccs-minimax/MiniMax-M3", "ccs-minimax/MiniMax-M3"]);

  const fromLayers = resolveAgents(["co-explorer", "co-fixer"], {
    layers: [{ source: "test", config }],
    capabilities,
  });
  assert.equal(validations, 2);
  assert.deepEqual(fromLayers.map(({ model }) => model), ["ccs-minimax/MiniMax-M3", "ccs-minimax/MiniMax-M3"]);

  const direct = resolveAgentConfig("co-explorer", [{ source: "test", config }], { capabilities });
  assert.equal(validations, 3);
  assert.equal(direct.model, "ccs-minimax/MiniMax-M3");
  assert.throws(() => resolveAgentConfig("co-explorer", [{
    source: "test",
    config: { subagents: { roles: { "co-unknown": {} } } },
  }], { capabilities }), /unknown role/i);
});

test("CLI honors explicit config, ignores cwd project config, outputs plan metadata, and fails safely", (t) => {
  const f = fixture(t);
  const secret = "sk-cli-project-secret-8841";
  save(join(f.cwd, ".codex", "cohub.json"), `not-json-${secret}`);
  const config = save(join(f.root, "config.json"), {
    subagents: { roles: { "co-explorer": { model: "ccs-minimax/MiniMax-M3" } } },
  });
  const caps = save(join(f.root, "caps.json"), capabilities);
  const env = {
    ...process.env,
    COHUB_CONFIG: join(f.root, "missing-env.json"),
    CODEX_HOME: f.home,
  };

  const good = spawnSync(process.execPath, [
    script, "--roles", "co-explorer,co-fixer", "--cwd", f.cwd, "--config", config, "--capabilities", caps,
  ], { encoding: "utf8", env });
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.stderr, "");
  const output = JSON.parse(good.stdout);
  assert.deepEqual(output.results.map(({ role }) => role), ["co-explorer", "co-fixer"]);
  assert.deepEqual(output.results[0].spawnArgs, { model: "ccs-minimax/MiniMax-M3", fork_turns: "none" });
  assert.equal(output.configPath, resolve(config));
  assert.equal(output.configPresent, true);
  assert.ok(Array.isArray(output.warnings));
  assert.doesNotMatch(good.stdout, new RegExp(`${secret}|api_key|providers|council`, "i"));

  const invalid = spawnSync(process.execPath, [
    script, "--roles", "co-explorer,co-fixer", "--cwd", f.cwd, "--config", config,
  ], { encoding: "utf8", env });
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, "");
  assert.match(invalid.stderr, /capabilit/i);

  const badConfig = save(join(f.root, "bad-config.json"), `not-json-${secret}`);
  const malformed = spawnSync(process.execPath, [
    script, "--roles", "co-explorer", "--cwd", f.cwd, "--config", badConfig,
  ], { encoding: "utf8", env });
  assert.equal(malformed.status, 2);
  assert.equal(malformed.stdout, "");
  assert.match(malformed.stderr, /Invalid JSON/i);
  assert.match(malformed.stderr, /bad-config\.json/);
  assert.doesNotMatch(malformed.stderr, new RegExp(secret));
});

test("CLI reads the single CODEX_HOME config and reports missing default without failing", (t) => {
  const f = fixture(t);
  const codexHome = join(f.root, "cli-codex-home");
  const cliConfig = save(join(codexHome, "oh-my-codex-cohub", "config.json"), {
    subagents: { defaults: { model: "gpt-6.1-sol" } },
  });
  const caps = save(join(f.root, "caps.json"), capabilities);
  save(join(f.cwd, ".codex", "cohub.json"), "not-json-project-secret");
  const env = { ...process.env, COHUB_CONFIG: "", CODEX_HOME: codexHome };

  const selected = spawnSync(process.execPath, [
    script, "--roles", "co-explorer,co-fixer", "--cwd", f.cwd, "--capabilities", caps,
  ], { encoding: "utf8", env });
  assert.equal(selected.status, 0, selected.stderr);
  const selectedOutput = JSON.parse(selected.stdout);
  assert.equal(selectedOutput.configPath, resolve(cliConfig));
  assert.equal(selectedOutput.configPresent, true);
  assert.equal(selectedOutput.results[0].model, "gpt-6.1-sol");

  const emptyCodexHome = join(f.root, "empty-codex-home");
  mkdirSync(emptyCodexHome, { recursive: true });
  const missing = spawnSync(process.execPath, [
    script, "--roles", "co-explorer", "--cwd", f.cwd,
  ], { encoding: "utf8", env: { ...process.env, COHUB_CONFIG: "", CODEX_HOME: emptyCodexHome } });
  assert.equal(missing.status, 0, missing.stderr);
  const missingOutput = JSON.parse(missing.stdout);
  assert.equal(missingOutput.configPath, resolve(join(emptyCodexHome, "oh-my-codex-cohub", "config.json")));
  assert.equal(missingOutput.configPresent, false);
  assert.deepEqual(missingOutput.results[0].spawnArgs, {});
  assert.equal(missingOutput.results[0].model, undefined);
  assert.match(missingOutput.warnings.join(" "), /native|inherit/i);
});

test("CLI rejects empty --overrides and --capabilities paths", (t) => {
  const f = fixture(t);
  const env = { ...process.env, COHUB_CONFIG: "", CODEX_HOME: f.home };
  for (const flag of ["--overrides", "--capabilities"]) {
    const result = spawnSync(process.execPath, [
      script, "--roles", "co-explorer", flag, "",
    ], { cwd: f.cwd, encoding: "utf8", env });
    assert.equal(result.status, 2, `${flag}: ${result.stderr}`);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, new RegExp(`${flag.slice(2)}.*(?:non-empty|path)`, "i"));
  }
});