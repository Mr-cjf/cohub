#!/usr/bin/env node
/**
 * CoHub subagent model MCP 服务器（零依赖，仅使用 Node 内置模块）。
 *
 * 暴露两个只读工具：
 *  - cohub_prepare_agent：从受信全局 JSON 与宿主提供的模型/工具能力中解析单个角色派发计划。
 *  - cohub_audit_agent：把已安全过滤的收据与线程元数据交给 auditAgent，返回结构化审计结果。
 *
 * 约束：
 *  - 不接受工具输入覆盖配置路径、cwd 或任务覆盖；只由 resolve-agents 读取唯一全局 JSON。
 *  - 不写文件、不持久化、不动态执行代码、不访问外网。
 *  - 任何失败都返回安全诊断，不回显配置内容、原始外部错误或默认派发计划。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
import { COHUB_ROLES, resolveDispatchPlan } from "../scripts/resolve-agents.mjs";
import { auditAgent } from "../scripts/agent-audit.mjs";

const SERVER_NAME = "cohub-agents";
const LEGACY_PROTOCOL_VERSION = "2024-11-05";
const STRUCTURED_PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  STRUCTURED_PROTOCOL_VERSION,
  LEGACY_PROTOCOL_VERSION,
]);
const INHERITED_CONFIG_WARNING = "全局子代理配置文件未找到，按宿主原生模型与推理档位继承";

function safeConfigFieldPath(value) {
  if (typeof value !== "string" || value.length > 160) return null;
  if (value === "subagents" || value === "subagents.defaults" || value === "subagents.roles") return value;
  if (/^subagents\.defaults\.(?:model|reasoning_effort)$/.test(value)) return value;
  const roleField = value.match(/^subagents\.roles\.(co-[a-z0-9-]+)(?:\.(?:model|reasoning_effort))?$/);
  return roleField && COHUB_ROLES.includes(roleField[1]) ? value : null;
}

class UserFacingError extends Error {
  constructor(message, fieldPath = null) {
    super(message);
    this.name = "UserFacingError";
    this.fieldPath = safeConfigFieldPath(fieldPath);
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readVersion() {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function inheritedSchema(description) {
  const nullableString = () => ({
    anyOf: [
      { type: "string", minLength: 1 },
      { type: "null" },
    ],
  });
  return {
    type: "object",
    description,
    properties: {
      model: nullableString(),
      reasoning_effort: nullableString(),
    },
    additionalProperties: false,
  };
}

const TOOLS = Object.freeze([
  {
    name: "cohub_prepare_agent",
    description:
      "只读解析单个 CoHub 子代理角色的模型与推理档位派发计划。配置仅来自受信全局 JSON；"
      + "不接受工具输入覆盖路径、cwd、配置内容或任务覆盖。",
    inputSchema: {
      type: "object",
      properties: {
        role: {
          type: "string",
          enum: [...COHUB_ROLES],
          description: "CoHub 子代理角色",
        },
        modelList: {
          description: "宿主 list_agent_models() 返回的原始文本、JSON 字符串或 JSON 结构",
          oneOf: [
            { type: "string" },
            { type: "array" },
            { type: "object" },
          ],
        },
        spawnTool: {
          type: "object",
          description: "宿主 spawn 工具的名称与 description 和/或 inputSchema（同时提供时优先 inputSchema）",
          properties: {
            name: { type: "string", minLength: 1 },
            description: { type: "string" },
            inputSchema: { type: "object" },
          },
          required: ["name"],
          additionalProperties: false,
          anyOf: [
            { properties: { description: { type: "string" } }, required: ["description"] },
            { properties: { inputSchema: { type: "object" } }, required: ["inputSchema"] },
          ],
        },
        inherited: inheritedSchema("宿主已确认的继承模型与推理档位（仅允许 model 与 reasoning_effort）"),
      },
      required: ["role", "modelList", "spawnTool"],
      additionalProperties: false,
    },
  },
  {
    name: "cohub_audit_agent",
    description:
      "审计子代理派发结果与宿主观测元数据是否一致。输入中的收据与线程会先按白名单过滤，"
      + "再调用 auditAgent；不转发用户文本、完整线程或任意外部错误。",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", minLength: 1, description: "任务标识" },
        plan: {
          type: "object",
          description: "cohub_prepare_agent 返回的单个角色计划",
          properties: {
            role: { type: "string" },
            model: { type: "string" },
            reasoning_effort: { type: "string" },
            source: { type: "string" },
            spawnArgs: {
              type: "object",
              properties: {
                model: { type: "string" },
                reasoning_effort: { type: "string" },
                fork_turns: { type: "string" },
                fork_context: { type: "boolean" },
              },
              additionalProperties: false,
            },
            fieldSources: { type: "object" },
            warnings: { type: "array", items: { type: "string" } },
          },
          required: ["role"],
          additionalProperties: false,
        },
        configPath: { type: "string", minLength: 1, description: "prepare 返回的实际全局配置路径" },
        receipt: {
          type: "object",
          description: "安全过滤后的派发收据",
          properties: {
            agent_id: { type: "string" },
            model: { type: "string" },
            reasoning_effort: { type: "string" },
            reasoningEffort: { type: "string" },
          },
          additionalProperties: false,
        },
        thread: {
          type: "object",
          description: "安全过滤后的宿主线程元数据",
          properties: {
            id: { type: "string" },
            model: { type: "string" },
            reasoningEffort: { type: "string" },
            reasoning_effort: { type: "string" },
          },
          additionalProperties: false,
        },
        inherited: inheritedSchema("可选的当前继承模型与推理档位，传递给 auditAgent"),
        failed: { type: "boolean", description: "宿主是否已报告派发失败" },
      },
      required: ["taskId", "plan", "configPath"],
      additionalProperties: false,
    },
  },
]);

function candidateConfigPath(env = process.env, homeDir) {
  const explicitRaw = typeof env?.COHUB_CONFIG === "string" ? env.COHUB_CONFIG : "";
  if (explicitRaw.length > 0) {
    const absolute = explicitRaw.trim().length > 0 && isAbsolute(explicitRaw);
    const path = absolute ? resolvePath(explicitRaw) : null;
    return { path, displayPath: path ?? explicitRaw, explicit: true };
  }
  const codexHomeRaw = typeof env?.CODEX_HOME === "string" ? env.CODEX_HOME : "";
  if (codexHomeRaw.length > 0) {
    const absolute = codexHomeRaw.trim().length > 0 && isAbsolute(codexHomeRaw);
    const path = absolute
      ? join(resolvePath(codexHomeRaw), "oh-my-codex-cohub", "config.json")
      : null;
    return { path, displayPath: path ?? codexHomeRaw, explicit: false };
  }
  const home = homeDir ?? homedir();
  if (typeof home !== "string" || home.trim().length === 0) {
    return { path: null, displayPath: "", explicit: false };
  }
  const path = join(resolvePath(home), ".codex", "oh-my-codex-cohub", "config.json");
  return { path, displayPath: path, explicit: false };
}

function pathKey(path) {
  const absolute = resolvePath(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function sanitizeSpawnTool(value) {
  if (!isRecord(value)) throw new UserFacingError("spawnTool 必须是包含 name 及 description 或 inputSchema 的对象");
  if (typeof value.name !== "string" || value.name.trim().length === 0) {
    throw new UserFacingError("spawnTool.name 必须是非空字符串");
  }
  const hasDescription = Object.hasOwn(value, "description");
  const hasInputSchema = Object.hasOwn(value, "inputSchema");
  if (!hasDescription && !hasInputSchema) {
    throw new UserFacingError("spawnTool 必须提供 description 或 inputSchema");
  }
  if (hasDescription && typeof value.description !== "string") {
    throw new UserFacingError("spawnTool.description 必须是字符串");
  }
  if (hasInputSchema && !isRecord(value.inputSchema)) {
    throw new UserFacingError("spawnTool.inputSchema 必须是对象");
  }
  if (hasInputSchema) {
    return { name: value.name.trim(), inputSchema: value.inputSchema };
  }
  return { name: value.name.trim(), description: value.description };
}

function sanitizeInherited(value) {
  if (!isRecord(value)) throw new UserFacingError("inherited 必须是仅含 model/reasoning_effort 的对象");
  const result = {};
  for (const key of ["model", "reasoning_effort"]) {
    if (!Object.hasOwn(value, key)) continue;
    const field = value[key];
    if (field === null) {
      result[key] = null;
      continue;
    }
    if (typeof field !== "string" || field.trim().length === 0) {
      throw new UserFacingError(`inherited.${key} 必须是非空字符串或 null`);
    }
    result[key] = field.trim();
  }
  return result;
}

function validatePrepareArgs(args) {
  if (!isRecord(args)) throw new UserFacingError("工具参数必须是对象");
  if (typeof args.role !== "string" || !COHUB_ROLES.includes(args.role)) {
    throw new UserFacingError("role 必须是受支持的 CoHub 子代理角色");
  }
  if (
    !(typeof args.modelList === "string" || Array.isArray(args.modelList) || isRecord(args.modelList))
  ) {
    throw new UserFacingError("modelList 必须是原始文本或 JSON 结构");
  }
  const spawnTool = sanitizeSpawnTool(args.spawnTool);
  const capabilities = { modelList: args.modelList, spawnTool };
  if (Object.hasOwn(args, "inherited") && args.inherited !== undefined) {
    capabilities.inherited = sanitizeInherited(args.inherited);
  }
  return { role: args.role, capabilities };
}

function sanitizeFieldSources(value) {
  const result = {};
  for (const key of ["model", "reasoning_effort"]) {
    if (!Object.hasOwn(value, key) || !isRecord(value[key])) continue;
    const source = {};
    if (typeof value[key].source === "string") source.source = value[key].source;
    if (typeof value[key].path === "string") source.path = value[key].path;
    result[key] = source;
  }
  return result;
}

function sanitizePlan(value) {
  if (!isRecord(value)) throw new UserFacingError("plan 必须是对象");
  const plan = {};
  if (typeof value.role === "string") plan.role = value.role;
  if (typeof value.source === "string") plan.source = value.source;
  for (const key of ["model", "reasoning_effort"]) {
    if (!Object.hasOwn(value, key)) continue;
    if (value[key] === null || typeof value[key] === "string") plan[key] = value[key];
  }
  if (isRecord(value.spawnArgs)) {
    const spawnArgs = {};
    for (const key of ["model", "reasoning_effort", "fork_turns"]) {
      if (!Object.hasOwn(value.spawnArgs, key)) continue;
      if (value.spawnArgs[key] === null || typeof value.spawnArgs[key] === "string") {
        spawnArgs[key] = value.spawnArgs[key];
      }
    }
    if (typeof value.spawnArgs.fork_context === "boolean") {
      spawnArgs.fork_context = value.spawnArgs.fork_context;
    }
    plan.spawnArgs = spawnArgs;
  }
  if (isRecord(value.fieldSources)) {
    plan.fieldSources = sanitizeFieldSources(value.fieldSources);
  }
  if (Array.isArray(value.warnings)) {
    plan.warnings = value.warnings.filter((warning) => typeof warning === "string");
  }
  return plan;
}

function sanitizeReceipt(value) {
  if (value === null) return null;
  if (!isRecord(value)) throw new UserFacingError("receipt 必须是安全过滤后的对象");
  const receipt = {};
  for (const key of ["agent_id", "model", "reasoning_effort", "reasoningEffort"]) {
    if (typeof value[key] === "string") receipt[key] = value[key];
  }
  return receipt;
}

function sanitizeThread(value) {
  if (!isRecord(value)) throw new UserFacingError("thread 必须是安全过滤后的对象");
  const thread = {};
  for (const key of ["id", "model", "reasoningEffort", "reasoning_effort"]) {
    if (typeof value[key] === "string") thread[key] = value[key];
  }
  return thread;
}

function validateAuditArgs(args) {
  if (!isRecord(args)) throw new UserFacingError("工具参数必须是对象");
  if (typeof args.taskId !== "string" || args.taskId.trim().length === 0) {
    throw new UserFacingError("taskId 必须是非空字符串");
  }
  if (!isRecord(args.plan)) throw new UserFacingError("plan 必须是对象");
  if (typeof args.configPath !== "string" || args.configPath.trim().length === 0) {
    throw new UserFacingError("configPath 必须是非空字符串");
  }
  let receipt;
  if (Object.hasOwn(args, "receipt") && args.receipt !== undefined) {
    receipt = sanitizeReceipt(args.receipt);
  }
  let thread;
  let readThread;
  if (Object.hasOwn(args, "thread") && args.thread !== undefined && args.thread !== null) {
    thread = sanitizeThread(args.thread);
    readThread = async () => ({ thread });
  }
  let inherited;
  if (Object.hasOwn(args, "inherited") && args.inherited !== undefined) {
    inherited = sanitizeInherited(args.inherited);
  }
  let failed = false;
  if (Object.hasOwn(args, "failed") && args.failed !== undefined) {
    if (typeof args.failed !== "boolean") throw new UserFacingError("failed 必须是布尔值");
    failed = args.failed;
  }
  if (
    failed && isRecord(receipt)
    && typeof receipt.agent_id === "string" && receipt.agent_id.trim().length > 0
  ) {
    throw new UserFacingError("failed=true 与 receipt 中的有效 agent_id 矛盾，不能同时声明派发失败和有效回执");
  }
  const input = {
    taskId: args.taskId,
    plan: sanitizePlan(args.plan),
    receipt,
    readThread,
    error: failed ? new Error("spawn failed") : undefined,
    configPath: args.configPath,
  };
  if (inherited !== undefined) input.inherited = inherited;
  return input;
}

function safePathText(value) {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (cleaned.length === 0) return "";
  return cleaned.length > 512 ? `${cleaned.slice(0, 509)}...` : cleaned;
}

function configPathSuffix(configPath) {
  const safe = safePathText(configPath);
  return safe ? `：${safe}` : "";
}

function safeJsonLocation(message) {
  const lineColumn = message.match(/line\s+(\d+)[,\s]+column\s+(\d+)/i);
  if (lineColumn) return `（第 ${lineColumn[1]} 行，第 ${lineColumn[2]} 列）`;
  const position = message.match(/position\s+(\d+)/i);
  if (position) return `（位置 ${position[1]}）`;
  return "";
}

function withFieldPath(message, fieldPath) {
  return fieldPath ? `${message}（字段路径：${fieldPath}）` : message;
}

function mapPrepareError(error, configPath) {
  const code = typeof error?.code === "string" ? error.code : "";
  const message = typeof error?.message === "string" ? error.message : "";
  const fieldPath = safeConfigFieldPath(error?.fieldPath);
  const envKey = message.match(/\b(COHUB_CONFIG|CODEX_HOME)\b/)?.[1] ?? "";
  const suffix = configPathSuffix(configPath);
  const mapped = (text, path = fieldPath) => ({ message: `${withFieldPath(text, path)}${suffix}`, fieldPath: path });
  if (/\bmust be an absolute path\b|\bmust not be relative\b|\brelative path\b/i.test(message)) {
    return mapped(`全局配置路径必须是绝对路径（${envKey || "COHUB_CONFIG/CODEX_HOME"} 不允许相对路径）`, null);
  }
  if (
    /\b(?:COHUB_CONFIG|CODEX_HOME) must be a string path\b/i.test(message)
    || /\b(?:COHUB_CONFIG|CODEX_HOME) must not be blank\b/i.test(message)
  ) {
    return mapped(`全局配置路径环境变量无效（${envKey || "COHUB_CONFIG/CODEX_HOME"}）`, null);
  }
  if (code === "ENOENT" || /\bENOENT\b|does not exist|not found|no such file/i.test(message)) {
    return mapped("全局配置文件不存在", null);
  }
  if (
    code === "EACCES" || code === "EPERM"
    || /\bEACCES\b|\bEPERM\b|permission denied|access denied|operation not permitted/i.test(message)
  ) {
    return mapped("无法读取全局配置文件（权限不足）", null);
  }
  if (/invalid JSON|JSON\.parse|unexpected token|unexpected end of JSON|not valid JSON|expected .*json/i.test(message)) {
    return { message: `全局配置文件 JSON 格式无效${safeJsonLocation(message)}${suffix}`, fieldPath: null };
  }
  if (
    code === "EISDIR" || code === "ENOTDIR"
    || /cannot read configuration|failed to read|illegal operation on a directory/i.test(message)
  ) {
    return mapped("无法读取全局配置文件", null);
  }
  if (
    /requires runtime capabilities|Runtime does not support|Runtime cannot isolate|fork_turns|fork_context/
      .test(message)
    || /An inherited model is required|Duplicate capability model|Normalized capabilities|capability model/i.test(message)
  ) {
    return mapped("宿主 spawn 工具或模型列表能力不足，无法验证显式子代理配置", null);
  }
  if (/unknown role/i.test(message)) {
    return mapped(fieldPath ? "全局子代理配置包含未知角色" : "全局子代理配置包含未知角色（subagents.roles）");
  }
  if (
    /contains unknown field|contains forbidden prototype key|must be a (?:non-empty )?string|must be a JSON object|must not be blank|without surrounding whitespace/i
      .test(message)
  ) {
    return mapped("全局子代理配置无效或包含不支持的字段");
  }
  if (/reasoning[_ -]?effort|reasoning effort|推理档位/i.test(message)) {
    return mapped("全局配置中的推理档位不受当前模型支持");
  }
  if (/unknown (?:inherited )?model|unsupported model|model .*not.*support/i.test(message)) {
    return mapped("全局配置中的模型不在宿主支持列表中");
  }
  if (/configuration|subagents|unknown field|must be|contains unknown|forbidden/i.test(message)) {
    return mapped("全局子代理配置无效或包含不支持的字段");
  }
  return mapped("无法读取或验证全局子代理配置");
}

function collectWarnings(dispatch, plan) {
  const values = [];
  if (Array.isArray(dispatch.warnings)) values.push(...dispatch.warnings);
  if (isRecord(plan) && Array.isArray(plan.warnings)) values.push(...plan.warnings);
  const result = [];
  for (const warning of values) {
    if (typeof warning !== "string") continue;
    const trimmed = warning.trim();
    if (trimmed.length > 0 && !result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

async function prepareAgent(args, ctx) {
  const validated = validatePrepareArgs(args);
  const candidate = candidateConfigPath(ctx.env, ctx.homeDir);
  const resolveOptions = {
    capabilities: validated.capabilities,
    env: ctx.env,
  };
  if (ctx.homeDir !== undefined) resolveOptions.homeDir = ctx.homeDir;

  let dispatch;
  try {
    dispatch = await ctx.resolvePlan([validated.role], resolveOptions);
  } catch (error) {
    if (candidate.path !== null && existsSync(candidate.path)) {
      ctx.observedConfigPaths.add(pathKey(candidate.path));
    }
    const mapped = mapPrepareError(error, candidate.displayPath);
    throw new UserFacingError(mapped.message, mapped.fieldPath);
  }
  if (!isRecord(dispatch) || !Array.isArray(dispatch.results) || dispatch.results.length !== 1) {
    throw new UserFacingError(`子代理配置解析结果无效${configPathSuffix(candidate.displayPath)}`);
  }
  const plan = dispatch.results[0];
  if (!isRecord(plan)) {
    throw new UserFacingError(`子代理配置解析结果无效${configPathSuffix(candidate.displayPath)}`);
  }
  const resolvedPath = typeof dispatch.configPath === "string" && dispatch.configPath.trim().length > 0
    ? dispatch.configPath
    : candidate.path;
  if (typeof resolvedPath !== "string" || !isAbsolute(resolvedPath)) {
    throw new UserFacingError(`子代理配置路径无效${configPathSuffix(candidate.displayPath || resolvedPath)}`);
  }
  const configPath = resolvePath(resolvedPath);
  const configPresent = typeof dispatch.configPresent === "boolean"
    ? dispatch.configPresent
    : existsSync(configPath);
  const key = pathKey(configPath);
  if (configPresent) {
    ctx.observedConfigPaths.add(key);
  } else if (candidate.explicit) {
    throw new UserFacingError(`全局配置文件不存在${configPathSuffix(configPath)}`);
  } else if (ctx.observedConfigPaths.has(key)) {
    throw new UserFacingError(`全局配置文件已删除或缺失（此前已存在）${configPathSuffix(configPath)}`);
  }

  const warnings = collectWarnings(dispatch, plan);
  if (!configPresent && !warnings.some((warning) => /inherit|继承|missing|未找到|未配置|不存在/i.test(warning))) {
    warnings.push(INHERITED_CONFIG_WARNING);
  }
  return { plan, configPath, configPresent, warnings };
}

async function auditAgentTool(args, ctx) {
  try {
    const input = validateAuditArgs(args);
    const result = await ctx.audit(input);
    if (!isRecord(result)) throw new UserFacingError("子代理审计结果无效");
    return result;
  } catch (error) {
    if (error instanceof UserFacingError) throw error;
    throw new UserFacingError("无法生成安全的子代理审计结果");
  }
}

function toolSuccess(payload, includeStructuredContent) {
  const result = {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: false,
  };
  if (includeStructuredContent) result.structuredContent = payload;
  return result;
}

function toolError(message, fieldPath, includeStructuredContent) {
  const safeFieldPath = safeConfigFieldPath(fieldPath);
  const textPayload = { error: message };
  if (safeFieldPath) textPayload.fieldPath = safeFieldPath;
  const structuredPayload = {
    error: {
      message,
      ...(safeFieldPath ? { fieldPath: safeFieldPath } : {}),
    },
  };
  const result = {
    content: [{ type: "text", text: JSON.stringify(textPayload) }],
    isError: true,
  };
  if (includeStructuredContent) result.structuredContent = structuredPayload;
  return result;
}

export function createAgentsServer(options = {}) {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir;
  const resolvePlan = options.resolvePlan ?? resolveDispatchPlan;
  const audit = options.audit ?? auditAgent;
  const write = options.write ?? ((text) => process.stdout.write(text));
  const observedConfigPaths = new Set();
  const initialConfig = candidateConfigPath(env, homeDir);
  if (initialConfig.path !== null && existsSync(initialConfig.path)) {
    observedConfigPaths.add(pathKey(initialConfig.path));
  }
  const ctx = { env, homeDir, resolvePlan, audit, observedConfigPaths };
  let disposed = false;
  let negotiatedProtocolVersion = STRUCTURED_PROTOCOL_VERSION;

  const respond = (id, result) => write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  const respondError = (id, code, message) => write(
    JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n",
  );

  async function executeToolCall(msg) {
    const params = isRecord(msg.params) ? msg.params : {};
    const name = params.name;
    const args = params.arguments;
    try {
      let payload;
      if (name === "cohub_prepare_agent") {
        payload = await prepareAgent(args, ctx);
      } else if (name === "cohub_audit_agent") {
        payload = await auditAgentTool(args, ctx);
      } else {
        const label = typeof name === "string" ? name.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 80) : String(name);
        throw new UserFacingError(`未知工具：${label}`);
      }
      const includeStructuredContent = negotiatedProtocolVersion === STRUCTURED_PROTOCOL_VERSION;
      respond(msg.id, toolSuccess(payload, includeStructuredContent));
    } catch (error) {
      const message = error instanceof UserFacingError ? error.message : "工具执行失败";
      const fieldPath = error instanceof UserFacingError ? error.fieldPath : null;
      const includeStructuredContent = negotiatedProtocolVersion === STRUCTURED_PROTOCOL_VERSION;
      respond(msg.id, toolError(message, fieldPath, includeStructuredContent));
    }
    return null;
  }

  async function handleMessage(msg) {
    if (disposed || !msg || typeof msg !== "object") return null;
    if (typeof msg.method !== "string") return null;
    const method = msg.method;
    const hasRequestId = Object.hasOwn(msg, "id") && msg.id !== undefined;
    if (!hasRequestId || method.startsWith("notifications/")) return null;
    if (method === "ping") {
      respond(msg.id, {});
      return null;
    }
    if (method === "initialize") {
      const params = isRecord(msg.params) ? msg.params : {};
      const requestedVersion = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      negotiatedProtocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : STRUCTURED_PROTOCOL_VERSION;
      respond(msg.id, {
        protocolVersion: negotiatedProtocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: readVersion() },
      });
      return null;
    }
    if (method === "tools/list") {
      respond(msg.id, { tools: TOOLS });
      return null;
    }
    if (method === "tools/call") return executeToolCall(msg);
    respondError(msg.id, -32601, `未知方法：${String(method)}`);
    return null;
  }

  function dispose() {
    disposed = true;
  }

  return {
    name: SERVER_NAME,
    tools: TOOLS,
    handleMessage,
    dispose,
    isDisposed: () => disposed,
  };
}

export function startStdioServer(options = {}) {
  const server = createAgentsServer(options);
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    void Promise.resolve()
      .then(() => server.handleMessage(msg))
      .catch(() => {});
  });
  const shutdown = () => {
    server.dispose();
    process.exit(0);
  };
  rl.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return server;
}

const invokedDirectly = process.argv[1] !== undefined
  && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) startStdioServer();