function isRecord(value) {
  if (value === null || typeof value !== "object") return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function hasOwn(record, key) {
  if (!isRecord(record)) return false;
  try {
    return Object.prototype.hasOwnProperty.call(record, key);
  } catch {
    return false;
  }
}

function safeGet(record, key) {
  if (!isRecord(record)) return undefined;
  try {
    return record[key];
  } catch {
    return undefined;
  }
}

function normalizeToken(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

function normalizeAgentId(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  return value;
}

function normalizePrimitive(value) {
  if (typeof value === "string") return value.length > 0 ? value : null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  return null;
}

function normalizePath(value) {
  return typeof value === "string" && value.trim() ? value : null;
}

function cloneFieldSources(value) {
  if (!isRecord(value)) return null;
  const result = {};
  for (const field of ["model", "reasoning_effort"]) {
    if (!hasOwn(value, field)) continue;
    const entry = safeGet(value, field);
    if (!isRecord(entry)) continue;
    const source = {};
    for (const key of ["source", "path"]) {
      if (!hasOwn(entry, key)) continue;
      const part = safeGet(entry, key);
      if (typeof part === "string") source[key] = part;
    }
    result[field] = source;
  }
  return result;
}

function readTokens(record, keys) {
  const values = [];
  for (const key of keys) {
    if (!hasOwn(record, key)) continue;
    const value = normalizeToken(safeGet(record, key));
    if (value !== null) values.push(value);
  }
  return values;
}

function readRequestValue(record, key) {
  if (!hasOwn(record, key)) return { present: false, invalid: false, value: null };
  const raw = safeGet(record, key);
  if (raw === undefined) return { present: false, invalid: false, value: null };
  const value = normalizeToken(raw);
  return { present: true, invalid: value === null, value };
}

function resolveRequestField(plan, spawnArgs, key) {
  const planField = readRequestValue(plan, key);
  const spawnField = readRequestValue(spawnArgs, key);
  const value = spawnField.present ? spawnField.value : planField.present ? planField.value : null;
  const conflict = planField.present && spawnField.present && planField.value !== spawnField.value;
  return { value, conflict, invalid: planField.invalid || spawnField.invalid };
}

function parseJsonObject(text) {
  if (typeof text !== "string") return null;
  try {
    const parsed = JSON.parse(text.trim());
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function addThreadCandidates(payload, sink, seen, depth) {
  if (!isRecord(payload) || depth > 3 || seen.has(payload)) return;
  seen.add(payload);

  const thread = safeGet(payload, "thread");
  if (isRecord(thread)) sink.push(thread);

  const structured = safeGet(payload, "structuredContent");
  if (typeof structured === "string") {
    const parsed = parseJsonObject(structured);
    if (parsed) addThreadCandidates(parsed, sink, seen, depth + 1);
  } else if (isRecord(structured)) {
    if (hasOwn(structured, "thread") || hasOwn(structured, "structuredContent")) {
      addThreadCandidates(structured, sink, seen, depth + 1);
    } else if (hasOwn(structured, "id")) {
      sink.push(structured);
    }
  }
}

function extractThreadCandidates(response) {
  const sink = [];
  const seen = new WeakSet();
  let root = response;
  if (typeof root === "string") root = parseJsonObject(root);
  if (!isRecord(root)) return sink;

  addThreadCandidates(root, sink, seen, 0);
  const content = safeGet(root, "content");
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block) || safeGet(block, "type") !== "text") continue;
      const parsed = parseJsonObject(safeGet(block, "text"));
      if (parsed) addThreadCandidates(parsed, sink, seen, 0);
    }
  }
  return sink;
}

function readInheritedBaseline(value) {
  const baseline = { model: null, reasoning_effort: null, count: 0, invalid: false };
  if (!isRecord(value)) return baseline;
  for (const key of ["model", "reasoning_effort"]) {
    if (!hasOwn(value, key)) continue;
    const raw = safeGet(value, key);
    if (raw === undefined) continue;
    const token = normalizeToken(raw);
    if (token === null) {
      baseline.invalid = true;
      continue;
    }
    baseline[key] = token;
    baseline.count += 1;
  }
  return baseline;
}

function isErrorPayload(value, depth = 0, seen = new WeakSet()) {
  if (depth > 3) return false;
  let root = value;
  if (typeof root === "string") root = parseJsonObject(root);
  if (!isRecord(root) || seen.has(root)) return false;
  seen.add(root);
  if (safeGet(root, "isError") === true) return true;
  if (isErrorPayload(safeGet(root, "structuredContent"), depth + 1, seen)) return true;
  const content = safeGet(root, "content");
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block) || safeGet(block, "type") !== "text") continue;
      if (isErrorPayload(safeGet(block, "text"), depth + 1, seen)) return true;
    }
  }
  return false;
}

function reconcileField(requested, receiptValues, hostValues) {
  const values = new Set();
  const sources = new Set();
  for (const value of receiptValues) {
    values.add(value);
    sources.add("receipt");
  }
  for (const value of hostValues) {
    values.add(value);
    sources.add("host-thread");
  }

  if (values.size === 0) {
    return { actual: null, evidence: null, conflict: false, mismatch: false };
  }
  if (values.size > 1) {
    return { actual: null, evidence: "conflict", conflict: true, mismatch: false };
  }

  const actual = values.values().next().value;
  const evidence = sources.size === 2 ? "host-thread+receipt" : sources.values().next().value;
  return {
    actual,
    evidence,
    conflict: false,
    mismatch: requested !== null && actual !== requested,
  };
}

function makeNote({
  agentId,
  hasError,
  planConflicts,
  conflicts,
  mismatches,
  baselineMismatches = [],
  planInvalid = false,
  status,
  requestKind,
  hostState,
}) {
  if (!agentId) {
    return hasError ? "spawn failed without a valid agent id" : "receipt missing a valid agent id";
  }

  const reasons = [];
  if (planConflicts.length > 0) reasons.push(`plan request conflict for ${planConflicts.join(", ")}`);
  if (conflicts.length > 0) reasons.push(`metadata conflict for ${conflicts.join(", ")}`);
  if (mismatches.length > 0) reasons.push(`requested mismatch for ${mismatches.join(", ")}`);
  if (baselineMismatches.length > 0) {
    reasons.push(`inherited baseline mismatch for ${baselineMismatches.join(", ")}`);
  }
  if (planInvalid) reasons.push("invalid plan metadata");
  if (reasons.length > 0) return reasons.join("; ");

  if (status === "confirmed") {
    return requestKind === "inherit" ? "native inheritance confirmed" : null;
  }
  if (requestKind === "inherit") return "native inheritance unverified";
  if (hostState === "read-failed") return "host thread read failed";
  if (hostState === "id-mismatch") return "host thread id did not match receipt";
  if (hostState === "id-missing") return "host thread id missing";
  if (hostState === "unavailable") return "host thread metadata unavailable";
  return "partial metadata";
}

export async function auditAgent(options = {}) {
  const input = isRecord(options) ? options : {};
  const taskId = safeGet(input, "taskId");
  const plan = safeGet(input, "plan");
  const receipt = safeGet(input, "receipt");
  const readThread = safeGet(input, "readThread");
  const error = safeGet(input, "error");
  const configPath = safeGet(input, "configPath");
  const inherited = safeGet(input, "inherited");

  const planRecord = isRecord(plan);
  const spawnArgs = planRecord ? safeGet(plan, "spawnArgs") : undefined;
  const role = planRecord ? normalizeToken(safeGet(plan, "role")) : null;
  const spawnArgsRecord = isRecord(spawnArgs);
  const modelRequest = planRecord
    ? resolveRequestField(plan, spawnArgs, "model")
    : { value: null, conflict: false, invalid: false };
  const effortRequest = planRecord
    ? resolveRequestField(plan, spawnArgs, "reasoning_effort")
    : { value: null, conflict: false, invalid: false };
  const requested = {
    model: modelRequest.value,
    reasoning_effort: effortRequest.value,
  };

  const planConflicts = [];
  if (modelRequest.conflict) planConflicts.push("model");
  if (effortRequest.conflict) planConflicts.push("reasoning_effort");
  const planInvalid = planRecord
    && (role === null || !spawnArgsRecord || modelRequest.invalid || effortRequest.invalid);

  let requestKind = "missing";
  if (planRecord) {
    if (planConflicts.length > 0) requestKind = "conflict";
    else if (requested.model === null && requested.reasoning_effort === null) requestKind = "inherit";
    else if (requested.model !== null && requested.reasoning_effort !== null) requestKind = "explicit";
    else requestKind = "partial";
  }

  const receiptRecord = isRecord(receipt);
  let receiptState = "missing";
  let agentId = null;
  if (receipt !== null && receipt !== undefined) {
    if (receiptRecord) {
      agentId = normalizeAgentId(safeGet(receipt, "agent_id"));
      receiptState = agentId ? "valid" : "invalid";
    } else {
      receiptState = "invalid";
    }
  }

  const base = {
    taskId: normalizePrimitive(taskId),
    role,
    agentId,
    configPath: normalizePath(configPath),
    fieldSources: planRecord ? cloneFieldSources(safeGet(plan, "fieldSources")) : null,
    requested,
  };

  if (!agentId) {
    const hasError = error !== undefined && error !== null;
    return {
      ...base,
      actual: { model: null, reasoning_effort: null },
      evidence: {
        request: requestKind,
        receipt: receiptState,
        hostThread: "not-read",
        model: null,
        reasoning_effort: null,
      },
      status: "failed",
      note: makeNote({
        agentId,
        hasError,
        planConflicts,
        conflicts: [],
        mismatches: [],
        status: "failed",
        requestKind,
        hostState: "not-read",
      }),
    };
  }

  const receiptModelValues = receiptRecord ? readTokens(receipt, ["model"]) : [];
  const receiptEffortValues = receiptRecord
    ? readTokens(receipt, ["reasoning_effort", "reasoningEffort"])
    : [];

  let hostState = "not-read";
  const hostModelValues = [];
  const hostEffortValues = [];
  if (typeof readThread === "function") {
    let response;
    try {
      response = await readThread({
        threadId: agentId,
        includeTurns: false,
        includeOutputs: false,
      });
    } catch {
      hostState = "read-failed";
    }

    if (hostState !== "read-failed") {
      try {
        if (isErrorPayload(response)) {
          hostState = "read-failed";
        } else {
          const candidates = extractThreadCandidates(response);
          if (candidates.length === 0) {
            hostState = "unavailable";
          } else {
            let matched = 0;
            let mismatched = 0;
            let missingId = 0;
            for (const thread of candidates) {
              const threadId = safeGet(thread, "id");
              if (typeof threadId !== "string" || !threadId.trim()) {
                missingId += 1;
                continue;
              }
              if (threadId !== agentId) {
                mismatched += 1;
                continue;
              }
              matched += 1;
              hostModelValues.push(...readTokens(thread, ["model"]));
              hostEffortValues.push(...readTokens(thread, ["reasoningEffort", "reasoning_effort"]));
            }
            if (matched > 0) hostState = "matched";
            else if (mismatched > 0) hostState = "id-mismatch";
            else if (missingId > 0) hostState = "id-missing";
            else hostState = "unavailable";
          }
        }
      } catch {
        hostState = "unavailable";
      }
    }
  }

  const modelResult = reconcileField(requested.model, receiptModelValues, hostModelValues);
  const effortResult = reconcileField(
    requested.reasoning_effort,
    receiptEffortValues,
    hostEffortValues,
  );
  const actual = {
    model: modelResult.actual,
    reasoning_effort: effortResult.actual,
  };

  const conflicts = [];
  if (modelResult.conflict) conflicts.push("model");
  if (effortResult.conflict) conflicts.push("reasoning_effort");
  const mismatches = [];
  if (modelResult.mismatch) mismatches.push("model");
  if (effortResult.mismatch) mismatches.push("reasoning_effort");

  const inheritedBaseline = readInheritedBaseline(inherited);
  const baselineUsable = !inheritedBaseline.invalid && inheritedBaseline.count > 0;
  const baselineMismatches = [];
  let baselineComplete = false;
  if (!planInvalid && requestKind === "inherit" && baselineUsable) {
    baselineComplete = true;
    for (const key of ["model", "reasoning_effort"]) {
      const expected = inheritedBaseline[key];
      if (expected === null) continue;
      if (actual[key] === null) baselineComplete = false;
      else if (actual[key] !== expected) baselineMismatches.push(key);
    }
  }

  let status;
  if (
    planConflicts.length > 0
    || conflicts.length > 0
    || mismatches.length > 0
    || baselineMismatches.length > 0
  ) {
    status = "mismatch";
  } else if (planInvalid || requestKind === "missing") {
    status = "unverified";
  } else if (requestKind === "inherit") {
    status = baselineUsable && baselineComplete ? "confirmed" : "unverified";
  } else {
    const modelConfirmed = requested.model === null || actual.model === requested.model;
    const effortConfirmed = requested.reasoning_effort === null
      || actual.reasoning_effort === requested.reasoning_effort;
    status = modelConfirmed && effortConfirmed ? "confirmed" : "unverified";
  }

  return {
    ...base,
    actual,
    evidence: {
      request: requestKind,
      receipt: receiptState,
      hostThread: hostState,
      model: modelResult.evidence,
      reasoning_effort: effortResult.evidence,
    },
    status,
    note: makeNote({
      agentId,
      hasError: error !== undefined && error !== null,
      planConflicts,
      conflicts,
      mismatches,
      baselineMismatches,
      planInvalid,
      status,
      requestKind,
      hostState,
    }),
  };
}
