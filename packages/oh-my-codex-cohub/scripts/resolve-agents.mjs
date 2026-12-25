#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeCapabilities } from "./agent-capabilities.mjs";

export const COHUB_ROLES = Object.freeze([
  "co-orchestrator", "co-planner", "co-oracle", "co-librarian", "co-explorer", "co-designer",
  "co-fixer", "co-observer", "co-council", "co-rule-user", "co-rule-project", "co-rule-app",
]);

const CONFIG_KEYS = new Set(["$schema", "title", "description", "council", "agents", "subagents", "graphify"]);
const VALUE_KEYS = new Set(["model", "reasoning_effort"]);
const SUBAGENT_KEYS = new Set(["defaults", "roles"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const SUPPORT_KEYS = ["model", "reasoning_effort", "fork_turns_none", "fork_context_false", "direct"];

function fail(message, fieldPath) {
  const error = new Error(message);
  if (typeof fieldPath === "string" && fieldPath.length > 0) {
    Object.defineProperty(error, "fieldPath", {
      value: fieldPath,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  throw error;
}

function object(value, label, fieldPath) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(`${label} must be a JSON object`, fieldPath);
  }
  return value;
}

function checkKeys(value, allowed, label, fieldPath) {
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      fail(`${label} contains forbidden prototype key: ${key}`, fieldPath);
    }
    if (!allowed.has(key)) fail(`${label} contains unknown field: ${key}`, fieldPath);
  }
}

function checkValueFields(value, label, fieldPathPrefix) {
  object(value, label, fieldPathPrefix);
  checkKeys(value, VALUE_KEYS, label, fieldPathPrefix);
  for (const key of VALUE_KEYS) {
    if (!Object.hasOwn(value, key) || value[key] === null) continue;
    if (typeof value[key] !== "string" || value[key].trim() === "" || value[key] !== value[key].trim()) {
      fail(
        `${label}.${key} must be a non-empty string without surrounding whitespace or null`,
        fieldPathPrefix ? `${fieldPathPrefix}.${key}` : undefined,
      );
    }
  }
}

function safeJsonLocation(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  const lineColumn = message.match(/line\s+(\d+)\s+column\s+(\d+)/i);
  if (lineColumn) return ` at line ${lineColumn[1]}, column ${lineColumn[2]}`;
  const position = message.match(/position\s+(\d+)/i);
  if (position) return ` at position ${position[1]}`;
  return "";
}

function parseJsonText(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`Invalid JSON in ${label}${safeJsonLocation(error)}`);
  }
}

export function parseAgentConfig(text, label = "configuration") {
  if (typeof text !== "string") fail(`Configuration text in ${label} must be a string`);
  return validateAgentConfig(parseJsonText(text, label), label);
}

export function validateAgentConfig(config, label = "configuration") {
  object(config, label);
  checkKeys(config, CONFIG_KEYS, label);
  for (const key of ["$schema", "title", "description"]) {
    if (Object.hasOwn(config, key) && typeof config[key] !== "string") fail(`${label}.${key} must be a string`);
  }
  if (Object.hasOwn(config, "subagents")) {
    const subagents = object(config.subagents, `${label}.subagents`, "subagents");
    checkKeys(subagents, SUBAGENT_KEYS, `${label}.subagents`, "subagents");
    if (Object.hasOwn(subagents, "defaults")) {
      checkValueFields(subagents.defaults, `${label}.subagents.defaults`, "subagents.defaults");
    }
    if (Object.hasOwn(subagents, "roles")) {
      const roleEntries = object(subagents.roles, `${label}.subagents.roles`, "subagents.roles");
      for (const [role, settings] of Object.entries(roleEntries)) {
        if (!COHUB_ROLES.includes(role)) {
          fail(`${label}.subagents.roles contains unknown role: ${role}`, "subagents.roles");
        }
        checkValueFields(settings, `${label}.subagents.roles.${role}`, `subagents.roles.${role}`);
      }
    }
  }
  return config;
}

function pathLabel(path) {
  if (path instanceof URL) return fileURLToPath(path);
  if (typeof path !== "string" || path.trim() === "") {
    fail("Configuration path must be a non-empty string or file URL");
  }
  return path;
}

function readFailure(label, error) {
  const code = typeof error?.code === "string" ? error.code : "";
  if (code === "ENOENT") return `Configuration file does not exist: ${label}`;
  return `Cannot read configuration ${label}${code ? ` (${code})` : ""}`;
}

export function readAgentConfig(path) {
  const label = pathLabel(path);
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    fail(readFailure(label, error));
  }
  return parseAgentConfig(text, label);
}
function validateOverrides(overrides) {
  if (overrides === undefined) return {};
  checkValueFields(overrides, "task overrides");
  return overrides;
}

function apply(target, values, fieldSources, sourceInfo, fieldPaths, fieldPathPrefix) {
  for (const key of VALUE_KEYS) {
    if (Object.hasOwn(values, key)) {
      target[key] = values[key];
      fieldSources[key] = sourceInfo;
      if (fieldPaths) {
        if (fieldPathPrefix) fieldPaths[key] = `${fieldPathPrefix}.${key}`;
        else delete fieldPaths[key];
      }
    }
  }
}

function prepareCapabilities(input) {
  if (input === undefined) return undefined;
  const explicitSupports = input !== null && typeof input === "object" && !Array.isArray(input)
    && (Object.hasOwn(input, "supports") || Object.hasOwn(input, "models"));
  const normalized = normalizeCapabilities(input);
  object(normalized, "normalized capabilities");
  if (!Array.isArray(normalized.models)) fail("Normalized capabilities.models must be an array");
  const models = new Map();
  for (const entry of normalized.models) {
    object(entry, "normalized capability model");
    checkKeys(entry, new Set(["id", "reasoning_efforts"]), "normalized capability model");
    if (
      typeof entry.id !== "string" || entry.id.trim() === "" || entry.id !== entry.id.trim()
      || !Array.isArray(entry.reasoning_efforts)
      || entry.reasoning_efforts.some((effort) => typeof effort !== "string" || effort.trim() === "")
    ) {
      fail("Normalized capability models require a non-empty id and reasoning_efforts string array");
    }
    if (models.has(entry.id)) fail(`Duplicate capability model: ${entry.id}`);
    models.set(entry.id, new Set(entry.reasoning_efforts));
  }
  const inherited = object(normalized.inherited, "normalized capabilities.inherited");
  checkKeys(inherited, new Set(["model", "reasoning_effort"]), "normalized capabilities.inherited");
  for (const key of ["model", "reasoning_effort"]) {
    if (Object.hasOwn(inherited, key) && inherited[key] !== null && typeof inherited[key] !== "string") {
      fail(`Normalized capabilities.inherited.${key} must be a string or null`);
    }
  }
  const supports = object(normalized.supports, "normalized capabilities.supports");
  checkKeys(supports, new Set(SUPPORT_KEYS), "normalized capabilities.supports");
  for (const key of SUPPORT_KEYS) {
    if (typeof supports[key] !== "boolean") fail(`Normalized capabilities.supports.${key} must be boolean`);
  }
  return { models, inherited, supports, explicitSupports };
}

function isolationSpawnArgs(capabilities) {
  if (capabilities.supports.fork_turns_none) return { fork_turns: "none" };
  if (capabilities.supports.fork_context_false) return { fork_context: false };
  if (capabilities.supports.direct) return {};
  fail("Runtime cannot isolate explicit subagent settings; requires fork_turns: 'none', fork_context: false, or direct model/effort parameters");
}

function inheritanceSpawnArgs(capabilities) {
  if (!capabilities) return {};
  if (capabilities.supports.fork_context_false || capabilities.supports.direct) return {};
  if (capabilities.explicitSupports && capabilities.supports.fork_turns_none) return { fork_turns: "all" };
  return {};
}

function finalizeResult(role, values, source, fieldSources, warnings, capabilities, fieldPaths = {}) {
  const explicitModel = values.model !== null && values.model !== undefined;
  const explicitEffort = values.reasoning_effort !== null && values.reasoning_effort !== undefined;
  const spawnArgs = {};
  if (explicitModel || explicitEffort) {
    if (!capabilities) fail("Explicit subagent model or reasoning effort requires runtime capabilities");
    Object.assign(spawnArgs, isolationSpawnArgs(capabilities));
    if (explicitModel) {
      if (!capabilities.supports.model) fail("Runtime does not support explicit subagent model selection");
      if (!capabilities.models.has(values.model)) {
        fail(`Unknown model in runtime capabilities: ${values.model}`, fieldPaths.model);
      }
      spawnArgs.model = values.model;
    }
    if (explicitEffort) {
      if (!capabilities.supports.reasoning_effort) fail("Runtime does not support explicit reasoning_effort selection");
      const targetModel = explicitModel ? values.model : capabilities.inherited.model;
      if (!targetModel) fail("An inherited model is required to validate an explicit reasoning_effort");
      const efforts = capabilities.models.get(targetModel);
      if (!efforts) fail(`Unknown inherited model in runtime capabilities: ${targetModel}`);
      if (!efforts.has(values.reasoning_effort)) {
        fail(
          `Runtime model ${targetModel} does not support reasoning_effort '${values.reasoning_effort}'`,
          fieldPaths.reasoning_effort,
        );
      }
      spawnArgs.reasoning_effort = values.reasoning_effort;
    }
  } else {
    Object.assign(spawnArgs, inheritanceSpawnArgs(capabilities));
  }

  const result = { source: source ?? "default", role };
  if (explicitModel) result.model = values.model;
  if (explicitEffort) result.reasoning_effort = values.reasoning_effort;
  if (Object.keys(fieldSources).length) result.fieldSources = fieldSources;
  result.spawnArgs = spawnArgs;
  result.warnings = warnings;
  return result;
}
function makePreparedLayer(source, path, config) {
  return {
    source,
    path,
    config,
    legacyWarning: Object.hasOwn(config, "agents")
      ? `${source}: legacy agents model settings are ignored; use subagents instead`
      : undefined,
  };
}

function prepareLayer(layer) {
  object(layer, "configuration layer");
  if (typeof layer.source !== "string" || layer.source.trim() === "") {
    fail("Each configuration layer requires a source and config");
  }
  if (layer.path !== undefined && (typeof layer.path !== "string" || layer.path.trim() === "")) {
    fail("Configuration layer path must be a non-empty string");
  }
  const config = validateAgentConfig(layer.config, layer.source);
  return makePreparedLayer(layer.source, layer.path, config);
}

function prepareLayers(layers) {
  if (!Array.isArray(layers)) fail("Configuration layers must be an array");
  return layers.map(prepareLayer);
}

function resolveAgentConfigInternal(role, layers, { overrides, capabilities, warnings: baseWarnings } = {}) {
  if (!COHUB_ROLES.includes(role)) fail(`Unknown role: ${role}`);
  const values = {};
  const fieldSources = {};
  const fieldPaths = {};
  const warnings = Array.isArray(baseWarnings) ? [...baseWarnings] : [];
  let source;

  for (const layer of layers) {
    if (layer.legacyWarning) warnings.push(layer.legacyWarning);
    const subagents = layer.config.subagents ?? {};
    const sourceInfo = { source: layer.source };
    if (layer.path !== undefined) sourceInfo.path = layer.path;
    let applied = false;
    if (subagents.defaults) {
      apply(values, subagents.defaults, fieldSources, sourceInfo, fieldPaths, "subagents.defaults");
      applied = Object.keys(subagents.defaults).length > 0;
    }
    if (subagents.roles && Object.hasOwn(subagents.roles, role)) {
      const roleSettings = subagents.roles[role];
      apply(values, roleSettings, fieldSources, sourceInfo, fieldPaths, `subagents.roles.${role}`);
      applied ||= Object.keys(roleSettings).length > 0;
    }
    if (applied) source = layer.source;
  }

  const taskOverrides = overrides ?? {};
  if (Object.keys(taskOverrides).length) {
    apply(values, taskOverrides, fieldSources, { source: "task" }, fieldPaths);
    source = "task";
  }
  return finalizeResult(role, values, source, fieldSources, warnings, capabilities, fieldPaths);
}

export function resolveAgentConfig(role, layers, { overrides, capabilities, warnings } = {}) {
  const prepared = capabilities === undefined ? undefined : prepareCapabilities(capabilities);
  if (!COHUB_ROLES.includes(role)) fail(`Unknown role: ${role}`);
  const preparedLayers = prepareLayers(layers);
  const preparedOverrides = validateOverrides(overrides);
  return resolveAgentConfigInternal(role, preparedLayers, {
    overrides: preparedOverrides,
    capabilities: prepared,
    warnings,
  });
}

function splitOverrides(overrides) {
  if (overrides === undefined) return { direct: false, byRole: undefined };
  const map = object(overrides, "overrides");
  const direct = Object.keys(map).some((key) => VALUE_KEYS.has(key));
  if (direct) {
    validateOverrides(map);
    return { direct: true, values: map };
  }
  for (const [role, values] of Object.entries(map)) {
    if (!COHUB_ROLES.includes(role)) fail(`overrides contains unknown role: ${role}`);
    validateOverrides(values);
  }
  return { direct: false, byRole: map };
}

function selectGlobalConfig(options) {
  const env = options.env ?? process.env;
  const rawConfigPath = options.configPath;
  if (rawConfigPath !== undefined) {
    if (typeof rawConfigPath !== "string" || rawConfigPath.trim() === "") {
      fail("configPath (--config) must be a non-empty string path");
    }
    return { source: "config", path: resolve(rawConfigPath), explicit: true, envKey: null };
  }

  const envConfig = env.COHUB_CONFIG;
  if (envConfig !== undefined) {
    if (typeof envConfig !== "string") fail("COHUB_CONFIG must be a string path");
    if (envConfig.length > 0) {
      if (envConfig.trim() === "") fail("COHUB_CONFIG must not be blank");
      if (!isAbsolute(envConfig)) fail("COHUB_CONFIG must be an absolute path");
      return { source: "env", path: resolve(envConfig), explicit: true, envKey: "COHUB_CONFIG" };
    }
  }

  const rawCodexHome = env.CODEX_HOME;
  let codexHome;
  if (rawCodexHome !== undefined) {
    if (typeof rawCodexHome !== "string") fail("CODEX_HOME must be a string path");
    if (rawCodexHome.length > 0) {
      if (rawCodexHome.trim() === "") fail("CODEX_HOME must not be blank");
      if (!isAbsolute(rawCodexHome)) fail("CODEX_HOME must be an absolute path");
      codexHome = resolve(rawCodexHome);
    }
  }
  if (!codexHome) {
    const rawHome = options.homeDir;
    const home = rawHome !== undefined ? rawHome : homedir();
    if (typeof home !== "string" || home.trim() === "") fail("homeDir must be a non-empty string path");
    codexHome = resolve(home, ".codex");
  }
  return {
    source: "user",
    path: join(codexHome, "oh-my-codex-cohub", "config.json"),
    explicit: false,
    envKey: null,
  };
}

function loadConfiguration(options) {
  const providedLayers = options.layers;
  if (providedLayers !== undefined) {
    return { layers: prepareLayers(providedLayers) };
  }
  const providedConfig = options.config;
  if (providedConfig !== undefined) {
    const config = validateAgentConfig(providedConfig, "provided config");
    return { layers: [makePreparedLayer("config", undefined, config)] };
  }

  const selected = selectGlobalConfig(options);
  let text;
  try {
    text = readFileSync(selected.path, "utf8");
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "";
    if (!selected.explicit && code === "ENOENT") {
      return {
        layers: [],
        configPath: selected.path,
        configPresent: false,
        warnings: [`Default global CoHub config not found at ${selected.path}; using native subagent inheritance`],
      };
    }
    if (code === "ENOENT") {
      const name = selected.envKey ?? "configPath (--config)";
      fail(`${name} file does not exist: ${selected.path}`);
    }
    fail(`Cannot read configuration ${selected.path}${code ? ` (${code})` : ""}`);
  }
  const config = parseAgentConfig(text, selected.path);
  return {
    layers: [makePreparedLayer(selected.source, selected.path, config)],
    configPath: selected.path,
    configPresent: true,
  };
}
function validateRoles(roles) {
  if (!Array.isArray(roles) || roles.length === 0) fail("At least one role is required");
  for (const role of roles) {
    if (!COHUB_ROLES.includes(role)) fail(`Unknown role: ${role}`);
  }
}

export function resolveDispatchPlan(roles, options = {}) {
  validateRoles(roles);
  object(options, "options");
  const overrideSpec = splitOverrides(options.overrides);
  const configuration = loadConfiguration(options);
  const capabilityInput = options.capabilities;
  const capabilities = capabilityInput === undefined ? undefined : prepareCapabilities(capabilityInput);

  const results = roles.map((role) => {
    const overrides = overrideSpec.direct ? overrideSpec.values : overrideSpec.byRole?.[role];
    return resolveAgentConfigInternal(role, configuration.layers, {
      overrides,
      capabilities,
      warnings: configuration.warnings,
    });
  });
  const plan = {
    results,
    warnings: [...new Set(results.flatMap((result) => result.warnings))],
  };
  if (Object.hasOwn(configuration, "configPath")) plan.configPath = configuration.configPath;
  if (Object.hasOwn(configuration, "configPresent")) plan.configPresent = configuration.configPresent;
  return plan;
}

export function resolveAgent(role, options = {}) {
  return resolveDispatchPlan([role], options).results[0];
}

export function resolveAgents(roles, options = {}) {
  return resolveDispatchPlan(roles, options).results;
}

function readJsonFile(path, label) {
  if (typeof path !== "string" || path.trim() === "") fail(`${label} path must be a non-empty string`);
  const absolute = resolve(path);
  let text;
  try {
    text = readFileSync(absolute, "utf8");
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "";
    if (code === "ENOENT") fail(`${label} file does not exist: ${absolute}`);
    fail(`Cannot read ${label} file ${absolute}${code ? ` (${code})` : ""}`);
  }
  return parseJsonText(text, `${label} file ${absolute}`);
}

function parseArgs(args) {
  const values = {};
  const allowed = new Set(["--roles", "--cwd", "--config", "--capabilities", "--overrides"]);
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    if (!allowed.has(flag)) fail(`Unknown option: ${flag}`);
    if (values[flag] !== undefined) fail(`Duplicate option: ${flag}`);
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) fail(`Missing value for ${flag}`);
    values[flag] = value;
  }
  if (!values["--roles"]) fail("--roles is required");
  const roles = values["--roles"].split(",").map((role) => role.trim()).filter(Boolean);
  if (!roles.length || new Set(roles).size !== roles.length) fail("--roles must contain unique comma-separated roles");
  return { values, roles };
}

function main() {
  try {
    const { values, roles } = parseArgs(process.argv.slice(2));
    const capabilities = Object.hasOwn(values, "--capabilities")
      ? readJsonFile(values["--capabilities"], "capabilities")
      : undefined;
    const overrides = Object.hasOwn(values, "--overrides")
      ? readJsonFile(values["--overrides"], "overrides")
      : undefined;
    const options = {
      capabilities,
      overrides,
    };
    if (Object.hasOwn(values, "--cwd")) options.cwd = resolve(values["--cwd"]);
    if (Object.hasOwn(values, "--config")) options.configPath = values["--config"];
    const plan = resolveDispatchPlan(roles, options);
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`resolve-agents: ${error.message}\n`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();