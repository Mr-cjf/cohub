const SUPPORT_KEYS = ["model", "reasoning_effort", "fork_turns_none", "fork_context_false", "direct"];
const INHERITED_KEYS = ["model", "reasoning_effort"];
const SPAWN_TOOL_NAMES = new Set(["spawn_agent", "multi_agent_v1__spawn_agent"]);
const STRING_PROBE = "__cohub_string_probe_7f3a__";
const STOP_SCAN = Symbol("stop-scan");
const SCHEMA_JSON_TYPES = new Set(["null", "boolean", "object", "array", "number", "string", "integer"]);
const SCHEMA_ANNOTATION_KEYS = new Set([
  "$comment",
  "$id",
  "$schema",
  "default",
  "deprecated",
  "description",
  "examples",
  "markdownDescription",
  "readOnly",
  "title",
  "writeOnly",
]);
const SCHEMA_VALUE_KEYS = new Set(["type", "const", "enum", "anyOf", "oneOf", "allOf"]);
const ROOT_SCHEMA_KEYS = new Set([
  ...SCHEMA_ANNOTATION_KEYS,
  "$defs",
  "additionalProperties",
  "definitions",
  "outputSchema",
  "output_schema",
  "properties",
  "required",
  "type",
]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function emptySupports() {
  return {
    model: false,
    reasoning_effort: false,
    fork_turns_none: false,
    fork_context_false: false,
    direct: false,
  };
}

function normalizeInherited(value) {
  const result = {};
  if (!isRecord(value)) return result;
  for (const key of INHERITED_KEYS) {
    if (!Object.hasOwn(value, key)) continue;
    if (value[key] === null || typeof value[key] === "string") result[key] = value[key];
  }
  return result;
}

function normalizeExplicitSupports(value) {
  const result = emptySupports();
  if (!isRecord(value)) return result;
  for (const key of SUPPORT_KEYS) {
    if (value[key] === true) result[key] = true;
  }
  return result;
}

function normalizeModelId(value) {
  if (typeof value !== "string") return "";
  let id = value.trim();
  const first = id[0];
  if ((first === "`" || first === '"' || first === "'") && id.at(-1) === first) {
    id = id.slice(1, -1).trim();
  }
  return id;
}

function normalizeEfforts(value) {
  const parts = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const result = [];
  for (const part of parts) {
    if (typeof part !== "string") continue;
    const cleaned = part
      .replace(/\(\s*default\s*\)/gi, "")
      .trim()
      .replace(/^[`'"\s]+|[`'"\s]+$/g, "")
      .replace(/[\s.,;]+$/g, "")
      .trim();
    if (!cleaned || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(cleaned) || result.includes(cleaned)) continue;
    result.push(cleaned);
  }
  return result;
}

function sameEffortSet(left, right) {
  if (left.length !== right.length) return false;
  const values = new Set(left);
  return right.every((effort) => values.has(effort));
}

function mergeModels(entries) {
  const models = new Map();
  const conflicts = new Set();
  for (const entry of entries) {
    let id = "";
    let efforts = [];
    if (typeof entry === "string") {
      id = normalizeModelId(entry);
    } else if (isRecord(entry)) {
      id = normalizeModelId(entry.id ?? entry.model ?? entry.name);
      efforts = normalizeEfforts(entry.reasoning_efforts ?? entry.reasoningEfforts);
    } else {
      continue;
    }
    if (!id || conflicts.has(id)) continue;
    if (!models.has(id)) {
      models.set(id, efforts);
      continue;
    }
    if (sameEffortSet(models.get(id), efforts)) continue;
    models.delete(id);
    conflicts.add(id);
  }
  return [...models].map(([id, reasoning_efforts]) => ({ id, reasoning_efforts }));
}

function parseStructuredModels(value) {
  if (Array.isArray(value)) return mergeModels(value);
  if (isRecord(value) && Array.isArray(value.models)) return mergeModels(value.models);
  if (isRecord(value) && Array.isArray(value.modelList)) return mergeModels(value.modelList);
  return null;
}

function parseModelText(text) {
  const entries = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const bullet = rawLine.trim().match(/^[-*]\s+(.+)$/);
    if (!bullet) continue;
    const body = bullet[1];
    const idMatch = body.match(/^`([^`\r\n]+)`\s*:\s*(.+)$/);
    if (!idMatch) continue;
    const id = normalizeModelId(idMatch[1]);
    if (!id || /[\s`]/.test(id)) continue;
    const rest = idMatch[2];
    const efforts = rest.match(/Reasoning efforts\s*:\s*([^.\n]*)/i);
    entries.push({ id, reasoning_efforts: normalizeEfforts(efforts?.[1] ?? "") });
  }
  return mergeModels(entries);
}

function parseModelList(value) {
  if (typeof value !== "string") return parseStructuredModels(value) ?? [];
  const text = value.trim();
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      return parseStructuredModels(JSON.parse(text)) ?? [];
    } catch {
      return [];
    }
  }
  return parseModelText(value);
}

function isQuote(ch) {
  return ch === '"' || ch === "'" || ch === "`";
}

function findStringEnd(text, start, { allowUnterminated = true } = {}) {
  const quote = text[start];
  let i = start + 1;
  let escaped = false;
  while (i < text.length) {
    const ch = text[i];
    if (!allowUnterminated && quote !== "`" && (ch === "\n" || ch === "\r")) return -1;
    if (escaped) escaped = false;
    else if (ch === "\\") escaped = true;
    else if (ch === quote) return i;
    i += 1;
  }
  return allowUnterminated ? text.length - 1 : -1;
}

function skipString(text, start) {
  const end = findStringEnd(text, start);
  return end === -1 ? start : end;
}

function skipLineComment(text, start) {
  let i = start + 2;
  while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
  return i;
}

function skipBlockComment(text, start) {
  let i = start + 2;
  while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
  return Math.min(text.length, i + 2);
}

function stripComments(text) {
  let out = "";
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    const next = text[i + 1];
    if (isQuote(ch)) {
      const end = Math.min(skipString(text, i) + 1, text.length);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && next === "/") {
      const end = skipLineComment(text, i);
      out += " ";
      i = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = skipBlockComment(text, i);
      out += text.slice(i, end).replace(/[^\r\n]/g, " ");
      i = end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function isTopDepth(depth) {
  return depth.curly === 0 && depth.square === 0 && depth.round === 0 && depth.angle === 0;
}

function updateDepth(depth, ch, previous) {
  if (ch === "{") depth.curly += 1;
  else if (ch === "}") depth.curly = Math.max(0, depth.curly - 1);
  else if (ch === "[") depth.square += 1;
  else if (ch === "]") depth.square = Math.max(0, depth.square - 1);
  else if (ch === "(") depth.round += 1;
  else if (ch === ")") depth.round = Math.max(0, depth.round - 1);
  else if (ch === "<") depth.angle += 1;
  else if (ch === ">" && previous !== "=" && depth.angle > 0) depth.angle -= 1;
}

function scanStructure(text, onCodeChar) {
  const depth = { curly: 0, square: 0, round: 0, angle: 0 };
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      i = skipLineComment(text, i);
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipBlockComment(text, i);
      continue;
    }
    const nextIndex = onCodeChar(ch, i, depth, text);
    if (nextIndex === STOP_SCAN) break;
    if (Number.isInteger(nextIndex) && nextIndex > i) {
      i = Math.min(nextIndex, text.length);
      continue;
    }
    if (isQuote(ch)) {
      i = Math.min(skipString(text, i) + 1, text.length);
      continue;
    }
    updateDepth(depth, ch, i > 0 ? text[i - 1] : "");
    i += 1;
  }
}

function findMatchingBrace(text, open) {
  const slice = text.slice(open);
  let depth = 0;
  let span = null;
  scanStructure(slice, (ch, offset) => {
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        span = { start: open + 1, end: open + offset };
        return STOP_SCAN;
      }
    }
    return undefined;
  });
  return span;
}

function findTypeEnd(text, start) {
  const slice = text.slice(start);
  let result = text.length;
  scanStructure(slice, (ch, offset, depth) => {
    if (!isTopDepth(depth)) return undefined;
    const index = start + offset;
    if (ch === ";" || ch === ",") {
      result = index;
      return STOP_SCAN;
    }
    if (ch === "\n" || ch === "\r") {
      const before = slice.slice(0, offset).trimEnd();
      const after = slice.slice(offset + 1).trimStart();
      if (!/[|&<,]$/.test(before) && !/^[|&]/.test(after)) {
        result = index;
        return STOP_SCAN;
      }
    }
    return undefined;
  });
  return result;
}

function parseTopLevelFields(body) {
  const text = stripComments(body);
  const fields = new Map();
  const required = new Set();
  let atBoundary = true;
  scanStructure(text, (ch, i, depth) => {
    if (/\s/.test(ch)) {
      if ((ch === "\n" || ch === "\r") && isTopDepth(depth)) atBoundary = true;
      return undefined;
    }
    if ((ch === ";" || ch === ",") && isTopDepth(depth)) {
      atBoundary = true;
      return undefined;
    }
    if (atBoundary && isTopDepth(depth)) {
      const match = /^(?:readonly\s+)?(?:([A-Za-z_$][\w$]*)|"([^"\n]+)"|'([^'\n]+)')\s*(\?)?\s*:/.exec(text.slice(i));
      if (match) {
        const name = match[1] ?? match[2] ?? match[3];
        const optional = Boolean(match[4]);
        const typeStart = i + match[0].length;
        const typeEnd = findTypeEnd(text, typeStart);
        fields.set(name, text.slice(typeStart, typeEnd).trim());
        if (!optional) required.add(name);
        atBoundary = false;
        return typeEnd;
      }
    }
    atBoundary = false;
    return undefined;
  });
  return { fields, required };
}

function splitTopLevel(text, delimiter) {
  const parts = [];
  let start = 0;
  scanStructure(text, (ch, i, depth) => {
    if (ch === delimiter && isTopDepth(depth)) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
    return undefined;
  });
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

function maskDescriptionCode(text) {
  let out = "";
  let atLineStart = true;
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "\n" || ch === "\r") {
      out += ch;
      i += 1;
      atLineStart = true;
      continue;
    }
    if (atLineStart && (ch === " " || ch === "\t")) {
      out += ch;
      i += 1;
      continue;
    }
    if (atLineStart && text.startsWith("```", i)) {
      let end = i + 3;
      while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end += 1;
      out += " ".repeat(end - i);
      i = end;
      atLineStart = false;
      continue;
    }
    atLineStart = false;
    if (ch === "/" && next === "/") {
      const end = skipLineComment(text, i);
      out += text.slice(i, end).replace(/[^\r\n]/g, " ");
      i = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = skipBlockComment(text, i);
      const chunk = text.slice(i, end);
      out += chunk.replace(/[^\r\n]/g, " ");
      i = end;
      const lastBreak = Math.max(chunk.lastIndexOf("\n"), chunk.lastIndexOf("\r"));
      if (lastBreak >= 0) atLineStart = /^[ \t]*$/.test(chunk.slice(lastBreak + 1));
      continue;
    }
    if (isQuote(ch)) {
      const apostrophe = ch === "'" && /[A-Za-z0-9]/.test(text[i - 1] ?? "") && /[A-Za-z0-9]/.test(next ?? "");
      const end = apostrophe ? -1 : findStringEnd(text, i, { allowUnterminated: false });
      if (end !== -1) {
        const chunk = text.slice(i, end + 1);
        out += chunk.replace(/[^\r\n]/g, " ");
        i = end + 1;
        const lastBreak = Math.max(chunk.lastIndexOf("\n"), chunk.lastIndexOf("\r"));
        if (lastBreak >= 0) atLineStart = /^[ \t]*$/.test(chunk.slice(lastBreak + 1));
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractSignatureBody(description) {
  if (typeof description !== "string") return null;
  const masked = maskDescriptionCode(description);
  const pattern = /\b(multi_agent_v1__spawn_agent|_spawn_agent|spawn_agent)\s*\(\s*(?:args|input|params|options)\s*:\s*\{/g;
  const candidates = [];
  let match;
  while ((match = pattern.exec(masked)) !== null) {
    if (match.index > 0 && masked[match.index - 1] === ".") continue;
    const open = match.index + match[0].lastIndexOf("{");
    const span = findMatchingBrace(description, open);
    if (!span) continue;
    let cursor = span.end + 1;
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor += 1;
    if (masked[cursor] !== ")") continue;
    cursor += 1;
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor += 1;
    if (masked[cursor] !== ":") continue;
    candidates.push(description.slice(span.start, span.end));
  }
  return candidates.length === 1 ? candidates[0] : null;
}

function stringLiteralValue(text) {
  const value = text.trim();
  if (value.length < 2) return undefined;
  const quote = value[0];
  if (!isQuote(quote) || value.at(-1) !== quote) return undefined;
  const inner = value.slice(1, -1);
  if (quote === "`" && inner.includes("${")) return undefined;
  let escaped = false;
  for (let i = 0; i < inner.length; i += 1) {
    if (escaped) {
      if (inner[i] !== "\\" && inner[i] !== quote) return undefined;
      escaped = false;
      continue;
    }
    if (inner[i] === "\\") escaped = true;
    else if (inner[i] === quote) return undefined;
  }
  if (escaped) return undefined;
  return inner.replace(/\\(['"`\\])/g, "$1");
}

function tsSimpleAllows(typeText, value) {
  const branch = typeText.trim();
  if (!branch) return false;
  if (typeof value === "string") {
    if (branch === "string") return true;
    const literal = stringLiteralValue(branch);
    return literal !== undefined && literal === value;
  }
  if (typeof value === "boolean") {
    if (branch === "boolean") return true;
    if (branch === "true") return value === true;
    if (branch === "false") return value === false;
  }
  return false;
}

function tsAllowsValue(typeText, value) {
  const unionBranches = splitTopLevel(typeText, "|");
  if (unionBranches.length === 0) return false;
  return unionBranches.some((branch) => {
    const intersectionParts = splitTopLevel(branch, "&");
    return intersectionParts.length > 0 && intersectionParts.every((part) => tsSimpleAllows(part, value));
  });
}

function tsAllowsString(typeText) {
  const witnesses = [STRING_PROBE];
  for (const unionBranch of splitTopLevel(typeText, "|")) {
    for (const part of splitTopLevel(unionBranch, "&")) {
      const literal = stringLiteralValue(part);
      if (literal !== undefined) witnesses.push(literal);
    }
  }
  return witnesses.some((candidate) => tsAllowsValue(typeText, candidate));
}

function createTsField(typeText) {
  return {
    allows: (value) => tsAllowsValue(typeText, value),
    allowsString: () => tsAllowsString(typeText),
  };
}

function capabilitiesFromDescription(description) {
  const body = extractSignatureBody(description);
  if (body === null) return null;
  const parsed = parseTopLevelFields(body);
  const fields = new Map();
  for (const [name, typeText] of parsed.fields) fields.set(name, createTsField(typeText));
  return { fields, required: parsed.required };
}

function jsonEqual(left, right) {
  if (left === right) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => jsonEqual(item, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]));
  }
  return false;
}

function jsonTypeMatches(value, type) {
  if (type === "null") return value === null;
  if (type === "boolean") return typeof value === "boolean";
  if (type === "object") return isRecord(value);
  if (type === "array") return Array.isArray(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "string") return typeof value === "string";
  return false;
}

function evaluateSchemaValue(schema, value) {
  if (schema === true) return "yes";
  if (schema === false) return "no";
  if (!isRecord(schema)) return "unknown";
  for (const key of Object.keys(schema)) {
    if (!SCHEMA_ANNOTATION_KEYS.has(key) && !SCHEMA_VALUE_KEYS.has(key)) return "unknown";
  }
  let constrained = false;
  let unknown = false;
  if (Object.hasOwn(schema, "const")) {
    constrained = true;
    if (!jsonEqual(schema.const, value)) return "no";
  }
  if (Object.hasOwn(schema, "enum")) {
    constrained = true;
    if (!Array.isArray(schema.enum)) return "unknown";
    if (!schema.enum.some((candidate) => jsonEqual(candidate, value))) return "no";
  }
  if (Object.hasOwn(schema, "type")) {
    constrained = true;
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (types.length === 0 || types.some((type) => typeof type !== "string" || !SCHEMA_JSON_TYPES.has(type))) {
      return "unknown";
    }
    if (!types.some((type) => jsonTypeMatches(value, type))) return "no";
  }
  for (const key of ["allOf", "anyOf", "oneOf"]) {
    if (!Object.hasOwn(schema, key)) continue;
    constrained = true;
    if (!Array.isArray(schema[key])) return "unknown";
    const branches = schema[key];
    const results = branches.map((branch) => evaluateSchemaValue(branch, value));
    if (key === "allOf") {
      if (results.some((result) => result === "no")) return "no";
      if (results.some((result) => result === "unknown")) unknown = true;
    } else if (key === "anyOf") {
      if (branches.length === 0) return "no";
      if (results.some((result) => result === "yes")) continue;
      if (results.some((result) => result === "unknown")) unknown = true;
      else return "no";
    } else {
      if (branches.length === 0) return "no";
      if (results.some((result) => result === "unknown")) {
        unknown = true;
        continue;
      }
      if (results.filter((result) => result === "yes").length !== 1) return "no";
    }
  }
  if (unknown) return "unknown";
  return constrained ? "yes" : "unknown";
}

function schemaAllowsValue(schema, value) {
  return evaluateSchemaValue(schema, value) === "yes";
}

function collectSchemaStringLiterals(schema, result) {
  if (!isRecord(schema)) return;
  if (typeof schema.const === "string") result.push(schema.const);
  if (Array.isArray(schema.enum)) {
    for (const value of schema.enum) {
      if (typeof value === "string") result.push(value);
    }
  }
  for (const key of ["allOf", "anyOf", "oneOf"]) {
    if (!Array.isArray(schema[key])) continue;
    for (const branch of schema[key]) collectSchemaStringLiterals(branch, result);
  }
}

function schemaAllowsAnyString(schema) {
  const witnesses = [STRING_PROBE];
  collectSchemaStringLiterals(schema, witnesses);
  return witnesses.some((candidate) => schemaAllowsValue(schema, candidate));
}

function createSchemaField(schema) {
  return {
    allows: (value) => schemaAllowsValue(schema, value),
    allowsString: () => schemaAllowsAnyString(schema),
  };
}

function capabilitiesFromSchema(schema) {
  if (!isRecord(schema)) return null;
  for (const key of Object.keys(schema)) {
    if (!ROOT_SCHEMA_KEYS.has(key)) return null;
  }
  if (Object.hasOwn(schema, "type")) {
    if (schema.type !== "object") return null;
  } else if (!isRecord(schema.properties)) {
    return null;
  }
  if (Object.hasOwn(schema, "properties") && !isRecord(schema.properties)) return null;
  const fields = new Map();
  if (isRecord(schema.properties)) {
    for (const [name, propertySchema] of Object.entries(schema.properties)) {
      fields.set(name, createSchemaField(propertySchema));
    }
  }
  const required = new Set();
  if (Object.hasOwn(schema, "required")) {
    if (!Array.isArray(schema.required) || schema.required.some((name) => typeof name !== "string")) {
      return null;
    }
    for (const name of schema.required) required.add(name);
  }
  return { fields, required };
}

function isSpawnToolName(name) {
  if (typeof name !== "string") return false;
  return SPAWN_TOOL_NAMES.has(name.trim());
}

function extractInputSchema(spawnTool) {
  for (const key of ["inputSchema", "input_schema", "parameters"]) {
    if (!Object.hasOwn(spawnTool, key) || spawnTool[key] == null) continue;
    const raw = spawnTool[key];
    if (typeof raw !== "string") return isRecord(raw) ? raw : null;
    try {
      const parsed = JSON.parse(raw);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  if (Object.hasOwn(spawnTool, "properties") || Object.hasOwn(spawnTool, "type") || Object.hasOwn(spawnTool, "$schema")) {
    return spawnTool;
  }
  return undefined;
}

function buildCapabilitiesFromFields(fields, required) {
  const has = (name) => fields.has(name);
  const allows = (name, value) => has(name) && fields.get(name).allows(value);
  const allowsString = (name) => has(name) && fields.get(name).allowsString();
  const model = allowsString("model");
  const reasoning_effort = allowsString("reasoning_effort");
  const hasFork = has("fork_turns") || has("fork_context") || required.has("fork_turns") || required.has("fork_context");
  const fork_turns_none = allows("fork_turns", "none") && !required.has("fork_context");
  const fork_context_false = !fork_turns_none
    && allows("fork_context", false)
    && !required.has("fork_turns");
  return {
    fields,
    supports: {
      model,
      reasoning_effort,
      fork_turns_none,
      fork_context_false,
      direct: !hasFork && model && reasoning_effort,
    },
  };
}

function applyToolConstraints(models, fields) {
  const modelField = fields.get("model");
  const effortField = fields.get("reasoning_effort");
  if (!modelField && !effortField) return models;
  const result = [];
  for (const model of models) {
    if (modelField && !modelField.allows(model.id)) continue;
    const reasoning_efforts = effortField
      ? model.reasoning_efforts.filter((effort) => effortField.allows(effort))
      : model.reasoning_efforts;
    result.push({ id: model.id, reasoning_efforts });
  }
  return result;
}

function detectSpawnCapabilities(spawnTool) {
  if (typeof spawnTool === "string") {
    const parsed = capabilitiesFromDescription(spawnTool);
    return parsed ? buildCapabilitiesFromFields(parsed.fields, parsed.required) : null;
  }
  if (!isRecord(spawnTool)) return null;
  if (Object.hasOwn(spawnTool, "name") && !isSpawnToolName(spawnTool.name)) return null;
  const schema = extractInputSchema(spawnTool);
  if (schema !== undefined) {
    const parsed = schema === null ? null : capabilitiesFromSchema(schema);
    return parsed ? buildCapabilitiesFromFields(parsed.fields, parsed.required) : null;
  }
  if (typeof spawnTool.description === "string") {
    const parsed = capabilitiesFromDescription(spawnTool.description);
    return parsed ? buildCapabilitiesFromFields(parsed.fields, parsed.required) : null;
  }
  return null;
}

export function normalizeCapabilities(input = {}) {
  const value = isRecord(input) ? input : {};
  const explicit = Object.hasOwn(value, "supports") || Object.hasOwn(value, "models");
  let models = Object.hasOwn(value, "models")
    ? (parseStructuredModels(value.models) ?? [])
    : parseModelList(value.modelList);
  const inherited = normalizeInherited(value.inherited);
  let supports;
  if (explicit) {
    supports = normalizeExplicitSupports(value.supports);
  } else {
    const detected = detectSpawnCapabilities(value.spawnTool);
    if (detected) {
      models = applyToolConstraints(models, detected.fields);
      supports = detected.supports;
    } else {
      supports = emptySupports();
    }
  }
  return { models, inherited, supports };
}

export async function discoverCapabilities(input = {}) {
  const value = isRecord(input) ? input : {};
  const inherited = normalizeInherited(value.inherited);
  const denied = () => ({ models: [], inherited, supports: emptySupports() });
  if (typeof value.listAgentModels !== "function") return denied();
  try {
    const modelList = await value.listAgentModels();
    return normalizeCapabilities({ modelList, spawnTool: value.spawnTool, inherited });
  } catch {
    return denied();
  }
}