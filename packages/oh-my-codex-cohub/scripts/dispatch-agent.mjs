const HOST_FLIGHTS = new WeakMap();
const AUDIT_STATUSES = new Set(["confirmed", "unverified", "mismatch", "failed"]);
const CAPACITY_CODES = new Set([
  "CAPACITY_UNAVAILABLE", "AGENT_CAPACITY_REACHED", "AGENT_CAPACITY_EXHAUSTED",
  "AGENT_CAPACITY_UNAVAILABLE", "AGENT_LIMIT_REACHED", "THREAD_LIMIT_REACHED",
  "AGENT_SLOT_UNAVAILABLE", "AGENT_SLOTS_FULL", "AGENT_SLOTS_EXHAUSTED", "NO_AGENT_SLOTS",
]);
const CAPACITY_PATTERNS = [
  /\bcollab spawn failed:\s*agent thread limit reached\b/i,
  /\b(?:agent|subagent|thread)\s+limit\s+(?:reached|exceeded)\b/i,
  /\b(?:agent|subagent|thread)\s+(?:capacity|slots?)\s+(?:is\s+|are\s+)?(?:full|exhausted|reached|unavailable)\b/i,
  /\bmax(?:imum)?\s+(?:number\s+of\s+)?(?:agents|threads|subagents)\s+(?:reached|exceeded)\b/i,
  /\btoo\s+many\s+(?:agents|subagents|threads)\b/i,
  /\bno\s+(?:available\s+)?(?:agent|subagent|thread)?\s*slots?\b/i,
  /\bconcurrency\s+limit\s+(?:reached|exceeded)\b/i,
];

const isRecord = (value) => {
  if (value === null || typeof value !== "object") return false;
  try { return !Array.isArray(value); } catch { return false; }
};
const own = (record, key) => {
  if (!isRecord(record)) return false;
  try { return Object.prototype.hasOwnProperty.call(record, key); } catch { return false; }
};
const get = (record, key) => {
  if (!isRecord(record)) return undefined;
  try { return record[key]; } catch { return undefined; }
};
function safeToken(value, maxLength = 512) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) return null;
  return value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
}
function safeEffort(value) {
  const token = safeToken(value, 64);
  return token !== null && /^[A-Za-z][A-Za-z0-9_-]*$/.test(token) ? token : null;
}
function addWarning(warnings, warning) {
  if (typeof warning === "string" && warning.trim() !== "" && !warnings.includes(warning)) warnings.push(warning);
}
function failure(stage, code, message, options = {}) {
  const retryable = options.retryable === true;
  const result = {
    agentId: options.agentId ?? null, audit: options.audit ?? null,
    warnings: Array.isArray(options.warnings) ? [...options.warnings] : [], retryable,
    error: { stage, code, message, retryable },
  };
  if (options.verification) result.verification = options.verification;
  return result;
}
function parseJsonObject(text) {
  if (typeof text !== "string") return null;
  try { const parsed = JSON.parse(text.trim()); return isRecord(parsed) ? parsed : null; } catch { return null; }
}
function joinText(response) {
  const content = get(response, "content");
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const block of content) {
    if (isRecord(block) && get(block, "type") === "text" && typeof get(block, "text") === "string") parts.push(get(block, "text"));
  }
  return parts.length > 0 ? parts.join("\n") : null;
}
function unwrapPayload(response) {
  if (typeof response === "string") {
    const parsed = parseJsonObject(response);
    return parsed ? { ok: true, value: parsed } : { ok: false, isError: false };
  }
  if (!isRecord(response)) return { ok: false, isError: false };
  if (get(response, "isError") === true) return { ok: false, isError: true };
  const structured = get(response, "structuredContent");
  if (isRecord(structured)) return { ok: true, value: structured };
  const content = get(response, "content");
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block) || get(block, "type") !== "text") continue;
      const parsed = parseJsonObject(get(block, "text"));
      if (parsed) return { ok: true, value: parsed };
    }
    return { ok: false, isError: false };
  }
  return own(response, "structuredContent") ? { ok: false, isError: false } : { ok: true, value: response };
}
const isModelListData = (value) => Array.isArray(value)
  || (isRecord(value) && (Array.isArray(get(value, "models")) || Array.isArray(get(value, "modelList"))));
function extractModelList(response) {
  if (typeof response === "string" || Array.isArray(response)) return response;
  if (!isRecord(response) || get(response, "isError") === true) return undefined;
  const structured = get(response, "structuredContent");
  if (isModelListData(structured)) return structured;
  const text = joinText(response);
  if (text !== null && text.trim() !== "") return text;
  if (isModelListData(response)) return response;
  return isRecord(structured) && Object.keys(structured).length > 0 ? structured : undefined;
}
function usableSchema(value) {
  return isRecord(value) && (isRecord(get(value, "properties")) || typeof get(value, "type") === "string"
    || ["anyOf", "oneOf", "allOf"].some((key) => Array.isArray(get(value, key))));
}
function selectSpawnTool(info) {
  for (const key of ["inputSchema", "input_schema", "parameters", "schema"]) {
    const candidate = get(info.descriptor, key);
    if (usableSchema(candidate)) return { spawnTool: { name: info.name, inputSchema: candidate }, inputSchema: candidate };
  }
  const description = get(info.descriptor, "description");
  return typeof description === "string" && description.trim() !== ""
    ? { spawnTool: { name: info.name, description }, inputSchema: null } : null;
}
function spawnArgSupport(info, inputSchema) {
  if (inputSchema) {
    const properties = get(inputSchema, "properties");
    const has = (key) => isRecord(properties) && own(properties, key);
    return { has, hasFork: has("fork_turns") || has("fork_context") };
  }
  const description = get(info.descriptor, "description");
  if (typeof description !== "string" || !/\bargs\s*:\s*\{|_spawn_agent\s*\(/.test(description)) return null;
  const has = (key) => new RegExp(`(?:^|[\\s{;,(])${key}\\s*\\?:`).test(description);
  return { has, hasFork: has("fork_turns") || has("fork_context") };
}
function sanitizeFieldSources(value) {
  if (!isRecord(value)) return undefined;
  const result = {};
  for (const key of ["model", "reasoning_effort"]) {
    const entry = get(value, key);
    if (!isRecord(entry)) continue;
    const clean = {};
    const source = safeToken(get(entry, "source"), 64);
    const path = safeToken(get(entry, "path"), 1024);
    if (source !== null) clean.source = source;
    if (path !== null) clean.path = path;
    if (Object.keys(clean).length > 0) result[key] = clean;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}
function safeDiagnosticDetail(value) {
  if (typeof value !== "string") return null;
  const detail = value.trim();
  if (detail.length === 0 || detail.length > 360 || /[\u0000-\u001f\u007f]/.test(detail)) return null;
  const unsafe = /\bbearer\s+\S|\bsk-[A-Za-z0-9_-]{4,}|\b(?:token|secret|password|passwd|api[_-]?key|authorization)\b\s*[:=]|\b(?:stack|traceback)\b|\bError:/i;
  return unsafe.test(detail) ? null : detail;
}
const SAFE_FIELD_PATHS = [
  /^subagents\.(?:defaults|roles\.co-[a-z0-9-]+)\.(?:model|reasoning_effort)$/,
  /^subagents\.roles(?:\.co-[a-z0-9-]+)?$/,
  /^inherited\.(?:model|reasoning_effort)$/,
  /^spawnTool\.(?:name|description|inputSchema)$/,
  /^(?:role|modelList)$/,
];
function safeFieldPath(value) {
  return typeof value === "string" && value.length <= 160 && SAFE_FIELD_PATHS.some((pattern) => pattern.test(value))
    ? value : null;
}
function diagnosticText(detail, fieldPath) {
  if (detail !== null && fieldPath !== null && !detail.includes(fieldPath)) return `${detail}（字段路径：${fieldPath}）`;
  if (detail !== null) return detail;
  return fieldPath !== null ? `字段路径：${fieldPath}` : null;
}
function extractSafeError(response) {
  if (!isRecord(response) || get(response, "isError") !== true) return null;
  const structured = get(response, "structuredContent");
  const payload = isRecord(structured) ? structured : parseJsonObject(joinText(response));
  if (isRecord(payload)) {
    const errorValue = get(payload, "error");
    const errorRecord = isRecord(errorValue) ? errorValue : null;
    const detail = safeDiagnosticDetail(errorRecord ? get(errorRecord, "message") : errorValue)
      ?? safeDiagnosticDetail(get(errorRecord ?? payload, "detail"))
      ?? safeDiagnosticDetail(get(payload, "message"))
      ?? safeDiagnosticDetail(get(errorRecord ?? {}, "error"));
    const fieldPath = safeFieldPath(
      get(errorRecord ?? {}, "fieldPath") ?? get(payload, "fieldPath") ?? get(errorRecord ?? {}, "field") ?? get(payload, "field"),
    );
    const combined = diagnosticText(detail, fieldPath);
    if (combined !== null) return combined;
  }
  return safeDiagnosticDetail(joinText(response));
}
const capacityCode = (value) => typeof value === "string"
  && CAPACITY_CODES.has(value.trim().toUpperCase().replace(/[-\s]+/g, "_"));
const capacityText = (value) => typeof value === "string" && CAPACITY_PATTERNS.some((pattern) => pattern.test(value));
function isCapacityFailure(thrown, response) {
  if (typeof thrown === "string") return capacityText(thrown);
  if (isRecord(thrown) && (capacityCode(get(thrown, "code")) || capacityText(get(thrown, "message")) || capacityText(get(thrown, "name")))) return true;
  if (typeof response === "string") return capacityText(response);
  if (!isRecord(response)) return false;
  for (const record of [response, get(response, "structuredContent")]) {
    if (!isRecord(record)) continue;
    if (capacityCode(get(record, "code"))) return true;
    if (["message", "code", "reason", "detail", "error"].some((key) => capacityText(get(record, key)))) return true;
  }
  return capacityText(joinText(response));
}
function extractThreadCandidates(response) {
  if (!isRecord(response) || get(response, "isError") === true) return [];
  const sink = [];
  const seen = new WeakSet();
  const visit = (value, depth) => {
    if (!isRecord(value) || depth > 4 || seen.has(value)) return;
    seen.add(value);
    if (typeof get(value, "id") === "string") sink.push(value);
    const thread = get(value, "thread");
    if (isRecord(thread)) visit(thread, depth + 1);
    const structured = get(value, "structuredContent");
    if (typeof structured === "string") { const parsed = parseJsonObject(structured); if (parsed) visit(parsed, depth + 1); }
    else if (isRecord(structured)) visit(structured, depth + 1);
    const content = get(value, "content");
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!isRecord(block) || get(block, "type") !== "text") continue;
        const parsed = parseJsonObject(get(block, "text"));
        if (parsed) visit(parsed, depth + 1);
      }
    }
  };
  visit(response, 0);
  return sink;
}
function readThreadMetadata(response, agentId) {
  const candidates = extractThreadCandidates(response);
  const matched = candidates.filter((candidate) => get(candidate, "id") === agentId);
  if (matched.length === 0) {
    return { thread: null, conflictFields: [], warning: candidates.length > 0
      ? "host thread metadata id did not match agent; audit may be unverified"
      : "host thread metadata unavailable; audit may be unverified" };
  }
  const models = new Set();
  const efforts = new Set();
  const conflicts = [];
  let badModel = false;
  let badEffort = false;
  for (const candidate of matched) {
    if (own(candidate, "model") && get(candidate, "model") !== null) {
      const model = safeToken(get(candidate, "model"), 512);
      if (model === null) badModel = true; else models.add(model);
    }
    const rawEfforts = ["reasoningEffort", "reasoning_effort"]
      .filter((key) => own(candidate, key) && get(candidate, key) !== null)
      .map((key) => get(candidate, key));
    if (new Set(rawEfforts).size > 1) badEffort = true;
    for (const raw of rawEfforts) {
      const effort = safeEffort(raw);
      if (effort === null) badEffort = true; else efforts.add(effort);
    }
  }
  if (badModel || models.size > 1) conflicts.push("model");
  if (badEffort || efforts.size > 1) conflicts.push("reasoning_effort");
  if (conflicts.length > 0) {
    return { thread: null, conflictFields: conflicts, warning: `host thread metadata conflict for ${conflicts.join(", ")}; audit may be unverified` };
  }
  const thread = { id: agentId };
  if (models.size === 1) thread.model = [...models][0];
  if (efforts.size === 1) thread.reasoningEffort = [...efforts][0];
  return { thread, conflictFields: [], warning: null };
}

function analyzeObservations({ receipt, thread, request, requestKind, inherited, threadConflictFields = [] }) {
  const values = { model: new Set(), reasoning_effort: new Set() };
  const sources = { model: null, reasoning_effort: null };
  const conflicts = [...threadConflictFields];
  const mismatches = [];
  const pairs = [
    ["model", safeToken(get(receipt, "model"), 512), safeToken(get(thread, "model"), 512)],
    ["reasoning_effort", safeEffort(get(receipt, "reasoning_effort")), safeEffort(get(thread, "reasoningEffort"))],
  ];
  for (const [field, receiptValue, threadValue] of pairs) {
    if (receiptValue !== null) values[field].add(receiptValue);
    if (threadValue !== null) values[field].add(threadValue);
    if (receiptValue !== null && threadValue !== null) sources[field] = "host-thread+receipt";
    else if (threadValue !== null) sources[field] = "host-thread";
    else if (receiptValue !== null) sources[field] = "receipt";
    if (values[field].size > 1 && !conflicts.includes(field)) conflicts.push(field);
    if (conflicts.includes(field) || values[field].size !== 1) continue;
    const baseline = request[field] !== null ? request[field]
      : requestKind === "inherit" ? inherited?.[field] ?? null : null;
    if (baseline !== null && [...values[field]][0] !== baseline) mismatches.push(field);
  }
  return { values, sources, conflictFields: conflicts, mismatchFields: mismatches, hasIssue: conflicts.length > 0 || mismatches.length > 0 };
}
const invalidAudit = (field) => ({ ok: false, field });
const isNullableToken = (value, effort = false) => value === null || (effort ? safeEffort(value) !== null : safeToken(value, 512) !== null);
const isNullableEvidence = (value) => value === null
  || (typeof value === "string" && value.length > 0 && value.length <= 64 && /^[A-Za-z0-9+_-]+$/.test(value));

function validateAuditResult(raw, expected) {
  if (!isRecord(raw)) return invalidAudit("audit");
  if (raw.taskId !== expected.taskId) return invalidAudit("audit.taskId");
  if (raw.role !== expected.role) return invalidAudit("audit.role");
  if (raw.agentId !== expected.agentId) return invalidAudit("audit.agentId");
  if (!AUDIT_STATUSES.has(raw.status)) return invalidAudit("audit.status");
  if (expected.phase === "started" && raw.status === "failed") return invalidAudit("audit.status");
  if (expected.phase === "blocked" && raw.status !== "failed") return invalidAudit("audit.status");
  const requested = raw.requested;
  if (!isRecord(requested) || requested.model !== expected.request.model || requested.reasoning_effort !== expected.request.reasoning_effort) {
    return invalidAudit("audit.requested");
  }
  const actual = raw.actual;
  if (!isRecord(actual) || !isNullableToken(actual.model) || !isNullableToken(actual.reasoning_effort, true)) {
    return invalidAudit("audit.actual");
  }
  const evidence = raw.evidence;
  if (!isRecord(evidence) || evidence.request !== expected.requestKind || evidence.receipt !== expected.receiptState
    || evidence.hostThread !== expected.hostThreadState || !isNullableEvidence(evidence.model) || !isNullableEvidence(evidence.reasoning_effort)) {
    return invalidAudit("audit.evidence");
  }
  if (own(raw, "note") && raw.note !== null
    && (typeof raw.note !== "string" || raw.note.length > 512 || /[\u0000-\u001f\u007f]/.test(raw.note))) return invalidAudit("audit.note");
  if (raw.status === "confirmed" && !expected.analysis?.hasIssue) {
    const baseline = expected.requestKind === "inherit" ? expected.inherited : null;
    const hasBaseline = isRecord(baseline)
      && ["model", "reasoning_effort"].some((field) => baseline[field] != null);
    if (expected.requestKind === "inherit" && !hasBaseline) return invalidAudit("audit.evidence");
    for (const field of ["model", "reasoning_effort"]) {
      const required = expected.request[field] !== null ? expected.request[field]
        : expected.requestKind === "inherit" ? baseline?.[field] ?? null : null;
      if (required === null) continue;
      if (evidence[field] === null || evidence[field] === "conflict") return invalidAudit(`audit.evidence.${field}`);
      if (actual[field] !== required) return invalidAudit(`audit.actual.${field}`);
      if (expected.observed[field].size !== 1 || !expected.observed[field].has(required)) return invalidAudit(`audit.evidence.${field}`);
    }
  }
  return { ok: true };
}
function applyObservationIssue(audit, analysis) {
  if (!analysis.hasIssue) return audit;
  for (const field of ["model", "reasoning_effort"]) {
    if (analysis.conflictFields.includes(field)) {
      audit.actual[field] = null;
      audit.evidence[field] = "conflict";
    } else if (analysis.mismatchFields.includes(field) && analysis.values[field].size === 1) {
      audit.actual[field] = [...analysis.values[field]][0];
      audit.evidence[field] = analysis.sources[field] ?? audit.evidence[field] ?? "conflict";
    }
  }
  const reasons = [];
  if (analysis.conflictFields.length > 0) reasons.push(`metadata conflict for ${analysis.conflictFields.join(", ")}`);
  if (analysis.mismatchFields.length > 0) reasons.push(`requested mismatch for ${analysis.mismatchFields.join(", ")}`);
  audit.status = "mismatch";
  audit.note = reasons.join("; ");
  return audit;
}
function cleanAudit(raw, expected, analysis) {
  const rawPath = get(raw, "configPath");
  const actual = get(raw, "actual");
  const evidence = get(raw, "evidence");
  return applyObservationIssue({
    taskId: expected.taskId, role: expected.role, agentId: expected.agentId,
    configPath: typeof rawPath === "string" && rawPath.trim() !== "" ? rawPath : expected.configPath,
    fieldSources: sanitizeFieldSources(get(raw, "fieldSources")) ?? expected.auditPlan.fieldSources ?? null,
    requested: { model: expected.request.model, reasoning_effort: expected.request.reasoning_effort },
    actual: { model: actual.model, reasoning_effort: actual.reasoning_effort },
    evidence: { request: evidence.request, receipt: evidence.receipt, hostThread: evidence.hostThread, model: evidence.model, reasoning_effort: evidence.reasoning_effort },
    status: raw.status, note: own(raw, "note") ? raw.note : null,
  }, analysis);
}
function fallbackAudit({ taskId, role, agentId, configPath, auditPlan, requestKind, receiptState, hostThreadState, status, note }) {
  return {
    taskId, role, agentId, configPath, fieldSources: sanitizeFieldSources(auditPlan?.fieldSources) ?? null,
    requested: { model: auditPlan?.model ?? null, reasoning_effort: auditPlan?.reasoning_effort ?? null },
    actual: { model: null, reasoning_effort: null },
    evidence: { request: requestKind, receipt: receiptState, hostThread: hostThreadState, model: null, reasoning_effort: null },
    status, note,
  };
}
function flightsFor(context, tools) {
  const session = get(context, "session");
  const provided = get(context, "flights") ?? get(session, "flights");
  if (provided instanceof Map) return provided;
  const host = get(context, "host");
  const owner = isRecord(host) ? host : tools;
  let map = HOST_FLIGHTS.get(owner);
  if (!map) { map = new Map(); HOST_FLIGHTS.set(owner, map); }
  return map;
}

export async function dispatchAgent(request, context = {}) {
  if (!isRecord(request)) return failure("input", "invalid_input", "dispatchAgent requires an object with taskId, role, and message; no agent was launched");
  const taskToken = safeToken(get(request, "taskId"), 256);
  const roleToken = safeToken(get(request, "role"), 128);
  const message = get(request, "message");
  const badFields = [];
  if (taskToken === null) badFields.push("taskId");
  if (roleToken === null) badFields.push("role");
  if (typeof message !== "string" || message.trim() === "") badFields.push("message");
  if (badFields.length > 0) return failure("input", "invalid_input", `role ${roleToken ?? "<invalid>"}: invalid input field(s) ${badFields.join(", ")}; no agent was launched`);
  const ctx = isRecord(context) ? context : {};
  const tools = get(ctx, "tools");
  if (!isRecord(tools)) return failure("discovery", "host_tools_unavailable", `role ${roleToken}: Codex host tools are unavailable; no agent was launched`);
  const allTools = get(ctx, "ALL_TOOLS");
  const toolList = Array.isArray(allTools) ? allTools : isRecord(allTools) && Array.isArray(get(allTools, "tools")) ? get(allTools, "tools") : [];
  const descriptorFor = (name) => toolList.find((entry) => get(entry, "name") === name) ?? null;
  const callable = (name) => typeof get(tools, name) === "function";
  const findTool = (names, requireDescriptor) => {
    for (const name of names) {
      const descriptor = descriptorFor(name);
      if (callable(name) && (!requireDescriptor || descriptor !== null)) return { name, descriptor };
    }
    return null;
  };
  const stop = (stage, code, text, extra = {}) => failure(stage, code, `role ${roleToken}: ${text}; no agent was launched`, extra);

  const spawnInfo = findTool(["multi_agent_v1__spawn_agent", "spawn_agent"], true);
  if (!spawnInfo) return stop("discovery", "spawn_tool_unavailable", "no callable spawn_agent tool with a catalog descriptor was found");
  const selected = selectSpawnTool(spawnInfo);
  if (!selected) return stop("discovery", "spawn_descriptor_unavailable", "spawn_agent descriptor has neither a usable input schema nor description");
  const listInfo = findTool(["list_agent_models", "multi_agent_v1__list_agent_models"], false);
  if (!listInfo) return stop("discovery", "model_list_tool_unavailable", "list_agent_models is unavailable");
  const prepareInfo = findTool(["mcp__cohub_agents__cohub_prepare_agent"], false);
  if (!prepareInfo) return stop("prepare", "prepare_tool_unavailable", "mcp__cohub_agents__cohub_prepare_agent is unavailable");
  const auditInfo = findTool(["mcp__cohub_agents__cohub_audit_agent"], false);
  const readInfo = findTool(["mcp__codex_app__read_thread"], false);

  let inheritedArg;
  const inheritedInput = get(ctx, "inherited");
  if (inheritedInput !== undefined) {
    if (!isRecord(inheritedInput)) return stop("input", "invalid_input", "invalid input field inherited; expected model/reasoning_effort object");
    let keys = [];
    try { keys = Object.keys(inheritedInput); } catch { return stop("input", "invalid_input", "invalid input field inherited"); }
    if (keys.some((key) => key !== "model" && key !== "reasoning_effort")) return stop("input", "invalid_input", "invalid input field inherited contains unsupported keys");
    const filtered = {};
    for (const key of ["model", "reasoning_effort"]) {
      const raw = get(inheritedInput, key);
      if (raw === undefined || raw === null) continue;
      const value = key === "model" ? safeToken(raw, 512) : safeEffort(raw);
      if (value === null) return stop("input", "invalid_input", `invalid input field inherited.${key}`);
      filtered[key] = value;
    }
    if (Object.keys(filtered).length > 0) inheritedArg = filtered;
  }

  const flights = flightsFor(ctx, tools);
  const flightKey = `${spawnInfo.name}\u0000${taskToken}`;
  const requestKindOf = (requested) => requested.model !== null && requested.reasoning_effort !== null
    ? "explicit" : requested.model !== null || requested.reasoning_effort !== null ? "partial" : "inherit";
  const auditFailed = (agentId, warnings, reason, data) => failure(
    "audit", "audit_failed", `role ${roleToken}: ${reason} for agent ${agentId}; verification is unverified`,
    {
      agentId,
      audit: fallbackAudit({
        taskId: taskToken, role: roleToken, agentId, configPath: data.configPath,
        auditPlan: data.auditPlan, requestKind: data.requestKind, receiptState: "valid",
        hostThreadState: data.hostThreadState ?? "not-read", status: "unverified", note: data.note,
      }),
      warnings, retryable: false, verification: "unverified",
    },
  );

  const auditStarted = async ({ agentId, auditPlan, receipt, configPath, inherited, warnings }) => {
    const threadInfo = { thread: null, conflictFields: [], warning: null };
    if (readInfo) {
      let readResponse;
      let readFailed = false;
      try { readResponse = await tools[readInfo.name]({ threadId: agentId, includeTurns: false, includeOutputs: false }); } catch { readFailed = true; }
      if (readFailed) addWarning(warnings, "host thread metadata read failed; audit may be unverified");
      else {
        Object.assign(threadInfo, readThreadMetadata(readResponse, agentId));
        if (threadInfo.warning) addWarning(warnings, threadInfo.warning);
      }
    } else addWarning(warnings, "host thread reader unavailable; audit may be unverified");
    const requested = { model: safeToken(get(auditPlan.spawnArgs, "model"), 512), reasoning_effort: safeEffort(get(auditPlan.spawnArgs, "reasoning_effort")) };
    const requestKind = requestKindOf(requested);
    const analysis = analyzeObservations({ receipt, thread: threadInfo.thread, request: requested, requestKind, inherited, threadConflictFields: threadInfo.conflictFields });
    const auditArgs = { taskId: taskToken, plan: auditPlan, configPath, receipt };
    if (threadInfo.thread) auditArgs.thread = threadInfo.thread;
    if (inherited) auditArgs.inherited = inherited;
    let auditRaw = null;
    if (!auditInfo) addWarning(warnings, "cohub_audit_agent unavailable after spawn; agent retained as unverified");
    else {
      try {
        const parsed = unwrapPayload(await tools[auditInfo.name](auditArgs));
        auditRaw = parsed.ok && isRecord(parsed.value) ? parsed.value : null;
      } catch { auditRaw = null; }
      if (auditRaw === null) addWarning(warnings, "cohub_audit_agent failed after spawn; agent retained as unverified");
    }
    const expected = {
      phase: "started", taskId: taskToken, role: roleToken, agentId, configPath, auditPlan,
      request: requested, requestKind, inherited, receiptState: "valid",
      hostThreadState: threadInfo.thread ? "matched" : "not-read", observed: analysis.values, analysis,
    };
    const validation = auditRaw === null ? invalidAudit("audit") : validateAuditResult(auditRaw, expected);
    if (!validation.ok) {
      const reason = auditRaw === null ? "cohub_audit_agent failed after spawn" : `audit result failed validation at ${validation.field}`;
      addWarning(warnings, `${reason}; agent retained as unverified`);
      return auditFailed(agentId, warnings, reason, {
        configPath, auditPlan, requestKind, hostThreadState: expected.hostThreadState,
        note: auditRaw === null ? "audit unavailable after spawn" : `audit result invalid at ${validation.field}`,
      });
    }
    return { agentId, audit: cleanAudit(auditRaw, expected, analysis), warnings };
  };

  const auditBlocked = async (auditPlan, configPath, inherited, retryable, warnings) => {
    const requested = { model: safeToken(get(auditPlan.spawnArgs, "model"), 512), reasoning_effort: safeEffort(get(auditPlan.spawnArgs, "reasoning_effort")) };
    const requestKind = requestKindOf(requested);
    const analysis = analyzeObservations({ receipt: null, thread: null, request: requested, requestKind, inherited });
    const auditArgs = { taskId: taskToken, plan: auditPlan, configPath, failed: true };
    if (inherited) auditArgs.inherited = inherited;
    let auditRaw = null;
    if (auditInfo) {
      try {
        const parsed = unwrapPayload(await tools[auditInfo.name](auditArgs));
        auditRaw = parsed.ok && isRecord(parsed.value) ? parsed.value : null;
      } catch { auditRaw = null; }
    }
    const expected = {
      phase: "blocked", taskId: taskToken, role: roleToken, agentId: null, configPath, auditPlan,
      request: requested, requestKind, inherited, receiptState: "missing", hostThreadState: "not-read",
      observed: analysis.values, analysis,
    };
    if (auditRaw === null || !validateAuditResult(auditRaw, expected).ok) {
      addWarning(warnings, "cohub_audit_agent failed after a blocked spawn; no agent was launched");
      return fallbackAudit({
        taskId: taskToken, role: roleToken, agentId: null, configPath, auditPlan, requestKind,
        receiptState: "missing", hostThreadState: "not-read", status: "failed",
        note: retryable ? "spawn blocked before launch" : "spawn failed without a valid agent id",
      });
    }
    return cleanAudit(auditRaw, expected, analysis);
  };
  const finishBlockedSpawn = async (entry, code, retryable, text) => {
    const audit = await auditBlocked(entry.auditPlan, entry.configPath, entry.inherited, retryable, entry.warnings);
    return failure("spawn", code, text, { retryable, audit, warnings: entry.warnings });
  };

  const existing = flights.get(flightKey);
  if (existing) {
    if (existing.role !== roleToken) return failure("input", "task_conflict", `role ${roleToken}: taskId ${taskToken} is already associated with role ${existing.role}; no agent was launched`);
    if (existing.state === "pending") return existing.promise;
    if (!auditInfo) {
      const warnings = [...existing.warnings];
      addWarning(warnings, "cohub_audit_agent unavailable; agent retained as unverified");
      return auditFailed(existing.agentId, warnings, "cohub_audit_agent unavailable", {
        configPath: existing.configPath, auditPlan: existing.auditPlan, requestKind: existing.requestKind,
        note: "audit unavailable after spawn",
      });
    }
    return auditStarted({
      agentId: existing.agentId, auditPlan: existing.auditPlan, receipt: existing.receipt,
      configPath: existing.configPath, inherited: existing.inherited, warnings: [...existing.warnings],
    });
  }
  if (!auditInfo) return stop("discovery", "audit_tool_unavailable", "required mcp__cohub_agents__cohub_audit_agent tool is unavailable");
  const entry = {
    state: "pending", promise: null, role: roleToken, agentId: null, auditPlan: null,
    receipt: null, configPath: null, inherited: inheritedArg, requestKind: null, warnings: [],
  };
  flights.set(flightKey, entry);

  const runNew = async () => {
    let modelResponse;
    try { modelResponse = await tools[listInfo.name]({}); } catch { return stop("discovery", "model_list_failed", "list_agent_models failed"); }
    if (isRecord(modelResponse) && get(modelResponse, "isError") === true) return stop("discovery", "model_list_failed", "list_agent_models returned an error");
    const modelList = extractModelList(modelResponse);
    if (modelList === undefined || modelList === null) return stop("discovery", "model_list_invalid", "list_agent_models returned no usable model list");
    const prepareArgs = { role: roleToken, modelList, spawnTool: selected.spawnTool };
    if (inheritedArg) prepareArgs.inherited = inheritedArg;
    let prepareResponse;
    try { prepareResponse = await tools[prepareInfo.name](prepareArgs); } catch {
      return stop("prepare", "prepare_failed", "cohub_prepare_agent failed while preparing plan");
    }
    if (isRecord(prepareResponse) && get(prepareResponse, "isError") === true) {
      const detail = extractSafeError(prepareResponse);
      return stop("prepare", "prepare_failed", `cohub_prepare_agent failed${detail ? `: ${detail}` : ""}`);
    }
    const prepared = unwrapPayload(prepareResponse);
    if (!prepared.ok || !isRecord(prepared.value)) return stop("prepare", "prepare_failed", "cohub_prepare_agent returned an invalid MCP payload");
    const payload = prepared.value;
    const rawConfigPath = get(payload, "configPath");
    const configPath = typeof rawConfigPath === "string" && rawConfigPath.length > 0 && rawConfigPath.length <= 2048
      && rawConfigPath.trim() !== "" && !/[\u0000-\u001f\u007f]/.test(rawConfigPath) ? rawConfigPath : null;
    if (configPath === null) return stop("prepare", "prepare_payload_invalid", "prepare result field configPath is missing or invalid");
    if (own(payload, "configPresent") && typeof get(payload, "configPresent") !== "boolean") {
      return stop("prepare", "prepare_payload_invalid", "prepare result field configPresent is invalid");
    }
    const warnings = [];
    const rawWarnings = get(payload, "warnings");
    if (rawWarnings !== undefined) {
      if (!Array.isArray(rawWarnings) || rawWarnings.some((warning) => typeof warning !== "string")) {
        return stop("prepare", "prepare_payload_invalid", "prepare result field warnings is invalid");
      }
      for (const warning of rawWarnings) addWarning(warnings, warning);
    }
    const plan = get(payload, "plan");
    if (!isRecord(plan)) return stop("prepare", "prepare_payload_invalid", "prepare result field plan is missing or invalid", { warnings });
    if (get(plan, "role") !== roleToken) return stop("prepare", "plan_rejected", "prepare result field plan.role did not match requested role", { warnings });
    const rawSpawnArgs = get(plan, "spawnArgs");
    if (!isRecord(rawSpawnArgs)) return stop("prepare", "plan_rejected", "prepare result field plan.spawnArgs is missing or invalid", { warnings });
    const rejectPlan = (field, reason) => stop("prepare", "plan_rejected", `${field} ${reason}`, { warnings });

    const allowed = new Set(["model", "reasoning_effort", "fork_turns", "fork_context"]);
    let rawKeys = [];
    try { rawKeys = Object.keys(rawSpawnArgs); } catch { rawKeys = ["<invalid>"]; }
    for (const key of rawKeys) if (!allowed.has(key)) return rejectPlan(`plan.spawnArgs.${key}`, "is unsupported");
    if (own(rawSpawnArgs, "fork_turns") && own(rawSpawnArgs, "fork_context")) {
      return rejectPlan("plan.spawnArgs.fork_turns and plan.spawnArgs.fork_context", "are mutually exclusive");
    }
    const spawnArgs = {};
    if (own(rawSpawnArgs, "model")) {
      const value = safeToken(get(rawSpawnArgs, "model"), 512);
      if (value === null) return rejectPlan("plan.spawnArgs.model", "is invalid");
      spawnArgs.model = value;
    }
    if (own(rawSpawnArgs, "reasoning_effort")) {
      const value = safeEffort(get(rawSpawnArgs, "reasoning_effort"));
      if (value === null) return rejectPlan("plan.spawnArgs.reasoning_effort", "is invalid");
      spawnArgs.reasoning_effort = value;
    }
    if (own(rawSpawnArgs, "fork_turns")) {
      const value = get(rawSpawnArgs, "fork_turns");
      if (value !== "all" && value !== "none") return rejectPlan("plan.spawnArgs.fork_turns", `must be "all" or "none"`);
      spawnArgs.fork_turns = value;
    }
    if (own(rawSpawnArgs, "fork_context")) {
      const value = get(rawSpawnArgs, "fork_context");
      if (typeof value !== "boolean") return rejectPlan("plan.spawnArgs.fork_context", "must be boolean");
      spawnArgs.fork_context = value;
    }
    const support = spawnArgSupport(spawnInfo, selected.inputSchema);
    if (support) for (const key of Object.keys(spawnArgs)) if (!support.has(key)) return rejectPlan(`plan.spawnArgs.${key}`, "is not declared by the current spawn tool");
    let planModel = null;
    if (own(plan, "model") && get(plan, "model") !== undefined && get(plan, "model") !== null) {
      planModel = safeToken(get(plan, "model"), 512);
      if (planModel === null) return rejectPlan("plan.model", "is invalid");
    }
    let planEffort = null;
    if (own(plan, "reasoning_effort") && get(plan, "reasoning_effort") !== undefined && get(plan, "reasoning_effort") !== null) {
      planEffort = safeEffort(get(plan, "reasoning_effort"));
      if (planEffort === null) return rejectPlan("plan.reasoning_effort", "is invalid");
    }
    if (planModel !== (spawnArgs.model ?? null) || planEffort !== (spawnArgs.reasoning_effort ?? null)) {
      return rejectPlan("plan explicit model settings", "do not match plan.spawnArgs");
    }
    const explicit = spawnArgs.model !== undefined || spawnArgs.reasoning_effort !== undefined;
    if (explicit && support?.hasFork && spawnArgs.fork_turns !== "none" && spawnArgs.fork_context !== false) {
      const field = spawnArgs.fork_context === true ? "plan.spawnArgs.fork_context"
        : spawnArgs.fork_turns === "all" ? "plan.spawnArgs.fork_turns" : "plan.spawnArgs.fork_turns/fork_context";
      return rejectPlan(field, "must isolate explicit model or reasoning_effort overrides");
    }

    const auditPlan = { role: roleToken, spawnArgs: { ...spawnArgs } };
    if (planModel !== null) auditPlan.model = planModel;
    if (planEffort !== null) auditPlan.reasoning_effort = planEffort;
    const source = safeToken(get(plan, "source"), 64);
    if (source !== null) auditPlan.source = source;
    const fieldSources = sanitizeFieldSources(get(plan, "fieldSources"));
    if (fieldSources) auditPlan.fieldSources = fieldSources;
    Object.assign(entry, {
      auditPlan, configPath, inherited: inheritedArg,
      requestKind: requestKindOf({ model: planModel, reasoning_effort: planEffort }), warnings: [...warnings],
    });

    let spawnResponse;
    try { spawnResponse = await tools[spawnInfo.name]({ message, ...spawnArgs }); } catch (error) {
      if (isCapacityFailure(error, null)) return finishBlockedSpawn(entry, "capacity_unavailable", true, `role ${roleToken}: agent capacity is unavailable; no agent was launched`);
      return finishBlockedSpawn(entry, "spawn_failed", false, `role ${roleToken}: native spawn_agent failed; no automatic retry was attempted`);
    }
    const spawned = unwrapPayload(spawnResponse);
    if (!spawned.ok) {
      if (isCapacityFailure(null, spawnResponse)) {
        return finishBlockedSpawn(entry, "capacity_unavailable", true, `role ${roleToken}: agent capacity is unavailable; no agent was launched`);
      }
      return finishBlockedSpawn(entry, spawned.isError ? "spawn_failed" : "spawn_receipt_invalid", false, spawned.isError
        ? `role ${roleToken}: native spawn_agent returned an error; no automatic retry was attempted`
        : `role ${roleToken}: native spawn_agent returned an invalid response; launch outcome is unknown and no automatic retry was attempted`);
    }
    const agentId = safeToken(get(spawned.value, "agent_id"), 256);
    if (agentId === null) {
      return finishBlockedSpawn(entry, "spawn_receipt_invalid", false,
        `role ${roleToken}: native spawn_agent returned no reliable agent_id; launch outcome is unknown and no automatic retry was attempted`);
    }
    entry.agentId = agentId;
    const receipt = { agent_id: agentId };
    const receiptModel = safeToken(get(spawned.value, "model"), 512);
    const receiptEffort = safeEffort(get(spawned.value, "reasoning_effort"));
    if (receiptModel !== null) receipt.model = receiptModel;
    if (receiptEffort !== null) receipt.reasoning_effort = receiptEffort;
    entry.receipt = receipt;
    return auditStarted({ agentId, auditPlan, receipt, configPath, inherited: inheritedArg, warnings: [...warnings] });
  };

  entry.promise = Promise.resolve().then(runNew).then(
    (result) => {
      if (result.agentId) { entry.state = "started"; entry.agentId = result.agentId; entry.promise = null; }
      else flights.delete(flightKey);
      return result;
    },
    () => {
      if (!entry.agentId) { flights.delete(flightKey); return stop("prepare", "dispatch_failed", "dispatch failed before launch"); }
      entry.state = "started";
      entry.promise = null;
      return auditFailed(entry.agentId, [...entry.warnings], "audit failed", {
        configPath: entry.configPath, auditPlan: entry.auditPlan, requestKind: entry.requestKind, note: "audit failed",
      });
    },
  );
  return entry.promise;
}
