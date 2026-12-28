// src/background-continuation.ts —— 后台子代理「续作结果」的有界跟踪（暂未接线）
//
// 定位：向一个既有子代理会话（childSessionId）发送续作消息后，用宿主真实事件流确认
// 「这条消息所在的那一轮」最终产出了什么，而不是把 sendMessage 成功当成完成。
//
// 宿主真实事件依据（不臆造事件）：
//   - subagent/start：载荷是 SubagentRunInfo
//     `{ runId, provider, parentSessionId?, id, local }`
//     （实际 lib/index.js:2147,2157-2164 与 src/manager.ts:1142,1153-1160 当前均带 parentSessionId；
//     兼容缺失父字段的 payload，但仅允许 begin 已登记的 child；父字段存在时必须匹配 owner）。
//   - subagent/end：载荷是 SubagentRunEndInfo = SubagentRunInfo + `{ stopReason, lastAssistantMessage? }`
//     （types.ts:122-131；manager.ts:1334-1338 只在 output 非空时附带 lastAssistantMessage，类型是 ContentBlock[]）。
//   - agent/inbox/inserted / claimed / discarded：载荷分别是
//     `{ agent, message }` / `{ agent, message, turn }` / `{ agent, message }`
//     （@deepseek-ai/dsh-agent/src/runtime-types.ts:383-402），message.id 是 MessageId（运行时为字符串）。
//
// 设计约束：
//   - begin 先登记记录、再调用 send；send 只确认投递（返回 messageId），返回时记录仍是 pending，
//     绝不把发送成功当作 completed，也不伪造新的 result Promise。
//   - 以 send 返回的 messageId 对齐 inbox/claimed，再取当时 child 的真实活跃 runId。
//     inserted 只代表入队，不绑定仍活跃的旧轮；只接受已 claimed 的对应 runId 的 end。
//   - 发送返回前到达的事件先进入有界缓冲，send 返回 messageId 后按原顺序回放，保证早到事件不丢。
//   - 每个 child 同时只允许一个活跃续作；同 idempotencyKey 同载荷复用（不重发），不同载荷 CONFLICT。
//   - 记录/正文/事件缓冲/child 状态全部有界；正文按 UTF-8 字节上限截断并做 UTF-8 字节分页。
//   - 终态（completed / empty / error / timeout）一旦落定不可被后续事件或 begin 改写。
//   - get/read 按 ownerSessionId 精确授权；越权明确 UNAUTHORIZED 且不泄露记录内容。
//   - dispose 清理所有定时器与内部表；之后 begin/get/read 明确 DISPOSED，observe 无副作用。
//
// 本文件不导入任何 @deepseek-ai/* 包（仅用 Node 内置 node:crypto），可被 Node 24 源级导入；
// 尚未接入 index.ts 的事件监听与 delegate-continuation 通路。

import { createHash } from "node:crypto";

/** 续作结果默认等待上限（毫秒）：沿用现有墙钟预算 600000，不改任何配置。 */
export const DEFAULT_CONTINUATION_TIMEOUT_MS = 600_000;
/** 终态记录与正文的默认保留时间（毫秒），独立于运行超时。 */
export const DEFAULT_CONTINUATION_RETENTION_MS = 600_000;
/** 默认保留的续作记录条数上限（超出时淘汰最旧的终态记录）。 */
export const DEFAULT_CONTINUATION_MAX_RECORDS = 256;
/** 单条续作结果正文的默认字节上限（UTF-8）。 */
export const DEFAULT_CONTINUATION_MAX_RESULT_BYTES = 8 * 1024;
/** 单次分段读取的正文默认字节上限（UTF-8）。 */
export const DEFAULT_CONTINUATION_MAX_SEGMENT_BYTES = 8 * 1024;
/** 续作消息载荷的默认字节上限（规范化后的 JSON，UTF-8）。 */
export const DEFAULT_CONTINUATION_MAX_MESSAGE_BYTES = 64 * 1024;
/** 单条记录在 send 返回前可缓冲的事件数上限。 */
export const DEFAULT_CONTINUATION_MAX_BUFFERED_EVENTS = 128;
/** 跟踪器保留的 child run 状态数上限。 */
export const DEFAULT_CONTINUATION_MAX_TRACKED_CHILDREN = 512;
/** 单个字符串标识（owner / child / continuationId / idempotencyKey）的最大字符数。 */
const MAX_ID_CHARS = 512;
/** 每个 child 记录最近已结束 runId 的上限（阻止重复 start 复活旧轮）。 */
const MAX_RECENT_ENDED_RUNS = 32;
/** UTF-8 单字符最长字节数，用于分页前瞻。 */
const UTF8_LOOKAHEAD = 4;

/** 支持的宿主事件名（与 @deepseek-ai/dsh-* 真实事件名一致）。 */
export const CONTINUATION_EVENT_TYPES = Object.freeze([
  "subagent/start",
  "subagent/end",
  "agent/inbox/inserted",
  "agent/inbox/claimed",
  "agent/inbox/discarded",
] as const);
export type ContinuationObservedEventType = (typeof CONTINUATION_EVENT_TYPES)[number];

/** 错误码：调用方按 code 判别失败类型，不从消息文本猜测。 */
export type ContinuationErrorCode =
  | "INVALID_ARGUMENT"
  | "INVALID_OFFSET"
  | "INVALID_LIMIT"
  | "CONFLICT"
  | "CHILD_BUSY"
  | "UNAUTHORIZED"
  | "NOT_FOUND"
  | "NOT_READY"
  | "NO_RESULT"
  | "CAPACITY"
  | "DISPOSED";

/** 续作结果跟踪错误。 */
export class ContinuationError extends Error {
  readonly code: ContinuationErrorCode;

  constructor(code: ContinuationErrorCode, message: string) {
    super(message);
    this.name = "ContinuationError";
    this.code = code;
  }
}

/** 公开内容块（与 @deepseek-ai/dsh-llm 的 ContentBlock 结构兼容；只声明本模块需要的字段）。 */
export interface ContinuationContentBlock {
  readonly type: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

/** 宿主 `subagent/start` 的真实载荷字段（SubagentRunInfo）。 */
export interface ContinuationSubagentRunInfo {
  readonly runId: string;
  readonly provider: string;
  readonly parentSessionId?: string;
  /** child 的会话 id。 */
  readonly id: string;
  readonly local: boolean;
}

/** 宿主 `subagent/end` 的真实载荷字段（SubagentRunEndInfo）。 */
export interface ContinuationSubagentRunEndInfo extends ContinuationSubagentRunInfo {
  /** 终态原因（completed / aborted / error / max-tokens / refusal，或后端扩展值）。 */
  readonly stopReason: string;
  /** 最后一条非空 assistant 正文块；子代理无输出或基础设施失败时省略。 */
  readonly lastAssistantMessage?: readonly ContinuationContentBlock[];
}

/** 宿主 inbox 事件中的 agent 引用（真实为 Agent，只取 id 叶子字段）。 */
export interface ContinuationInboxAgentRef {
  readonly id: string;
}

/** 宿主 inbox 事件中的消息引用（真实为 UserMessage，只取 id 叶子字段）。 */
export interface ContinuationInboxMessageRef {
  readonly id: string;
}

/** `agent/inbox/inserted` / `agent/inbox/discarded` 的真实载荷。 */
export interface ContinuationInboxInsertedPayload {
  readonly agent: ContinuationInboxAgentRef;
  readonly message: ContinuationInboxMessageRef;
}

/** `agent/inbox/claimed` 的真实载荷（额外带 turn）。 */
export interface ContinuationInboxClaimedPayload extends ContinuationInboxInsertedPayload {
  readonly turn: number;
}

/** 续作消息输入：字符串（转为单个 text 块）或真实 ContentBlock 数组。 */
export type ContinuationMessageInput = string | readonly ContinuationContentBlock[];

/** begin 的输入。 */
export interface ContinuationBeginInput {
  readonly ownerSessionId: string;
  readonly childSessionId: string;
  readonly message: ContinuationMessageInput;
  readonly idempotencyKey: string;
}

/** send 回调收到的只读请求（与宿主 subagents.sendMessage 的参数一一对应）。 */
export interface ContinuationSendRequest {
  readonly continuationId: string;
  readonly ownerSessionId: string;
  readonly childSessionId: string;
  readonly idempotencyKey: string;
  readonly message: readonly ContinuationContentBlock[];
}

/**
 * 发送回调：真实接线时调用 `subagents.sendMessage(...)` 并返回其 MessageId（字符串）。
 * 返回成功只代表消息被 inbox 接受，绝不代表续作完成。
 */
export type ContinuationSend = (request: ContinuationSendRequest) => Promise<string> | string;

/** 续作记录状态：终态为 completed / empty / error / timeout。 */
export type ContinuationStatus = "dispatching" | "pending" | "completed" | "empty" | "error" | "timeout";

/** 终态失败原因（明确错误 / 无正文 / 超时）。 */
export interface ContinuationFailure {
  readonly code: "send-failed" | "inbox-discarded" | "stop-reason" | "empty-output" | "timeout" | "buffer-overflow" | "correlation-lost";
  readonly message: string;
  readonly stopReason?: string;
}

/** 已完成正文的有界元数据。 */
export interface ContinuationResultInfo {
  /** 实际保留正文的 UTF-8 字节数（有界，供分页使用）。 */
  readonly total: number;
  /** 原始正文的 UTF-8 字节数（截断前）。 */
  readonly originalBytes: number;
  /** 是否因正文上限被截断。 */
  readonly truncated: boolean;
}

/** get 返回的只读记录快照（不含正文；正文只能经 read 分页读取）。 */
export interface ContinuationRecord {
  readonly continuationId: string;
  readonly ownerSessionId: string;
  readonly childSessionId: string;
  readonly idempotencyKey: string;
  /** 规范化消息载荷的 SHA-256（用于幂等载荷比对，不保存消息正文）。 */
  readonly messageFingerprint: string;
  readonly messageBytes: number;
  readonly status: ContinuationStatus;
  /** 是否观察到匹配消息的 `agent/inbox/claimed`。 */
  readonly claimed: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly messageId?: string;
  readonly runId?: string;
  readonly turn?: number;
  readonly stopReason?: string;
  readonly error?: ContinuationFailure;
  readonly result?: ContinuationResultInfo;
  readonly finishedAt?: number;
}

/** begin 的返回：reused 为 true 表示同键同载荷复用，未再次调用 send。 */
export interface ContinuationBeginResult {
  readonly reused: boolean;
  readonly record: ContinuationRecord;
}

/** read 返回的单段正文（按 UTF-8 字节分页，绝不切断码点）。 */
export interface ContinuationSlice {
  readonly text: string;
  readonly offset: number;
  readonly nextOffset: number;
  readonly total: number;
  readonly hasMore: boolean;
  readonly truncated: boolean;
  readonly originalBytes: number;
}

/** observe 的处理说明（供适配层/测试诊断，不参与状态判断）。 */
export type ContinuationObserveNote =
  | "disposed"
  | "unsupported-event"
  | "invalid-payload"
  | "capacity"
  | "observed"
  | "buffered"
  | "aligned"
  | "completed"
  | "terminal"
  | "ignored-old-run"
  | "ignored-other-message"
  | "ignored-other-child";

/** observe 的返回。 */
export interface ContinuationObserveResult {
  readonly applied: boolean;
  readonly continuationId?: string;
  readonly note: ContinuationObserveNote;
}

/** 可注入定时器（便于测试与 dispose 清理验证）；默认使用 globalThis.setTimeout/clearTimeout。 */
export interface ContinuationTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** createContinuationTracker 的选项。 */
export interface ContinuationTrackerOptions {
  readonly timeoutMs?: number;
  /** 终态保留 TTL；到期删除记录、正文、幂等键。 */
  readonly retentionMs?: number;
  readonly maxRecords?: number;
  readonly maxResultBytes?: number;
  readonly maxSegmentBytes?: number;
  readonly maxMessageBytes?: number;
  readonly maxBufferedEvents?: number;
  readonly maxTrackedChildren?: number;
  readonly now?: () => number;
  readonly timers?: ContinuationTimers;
}

/** 续作结果跟踪器。 */
export interface ContinuationTracker {
  begin(owner: string, child: string, message: ContinuationMessageInput, key: string, send: ContinuationSend): Promise<ContinuationBeginResult>;
  /** 兼容先前落盘的对象参数形式。 */
  begin(input: ContinuationBeginInput, send: ContinuationSend): Promise<ContinuationBeginResult>;
  observe(type: string, payload: unknown): ContinuationObserveResult;
  get(ownerSessionId: string, continuationId: string): ContinuationRecord;
  read(ownerSessionId: string, continuationId: string, offset: number, limit: number): ContinuationSlice;
  dispose(): void;
}

// ── 内部类型 ────────────────────────────────────────────────────────────────────────────────

interface ExtractedOutput {
  readonly empty: boolean;
  readonly text: string;
  readonly originalBytes: number;
  readonly truncated: boolean;
}

type BufferedContinuationEvent =
  | { readonly kind: "start"; readonly runId: string; readonly activeRunIdAtEvent: string }
  | {
    readonly kind: "end";
    readonly runId: string;
    readonly stopReason: string;
    readonly output: ExtractedOutput;
    readonly activeRunIdAtEvent?: string;
  }
  | { readonly kind: "inbox-inserted"; readonly messageId: string; readonly activeRunIdAtEvent?: string }
  | { readonly kind: "inbox-claimed"; readonly messageId: string; readonly turn: number; readonly activeRunIdAtEvent?: string }
  | { readonly kind: "inbox-discarded"; readonly messageId: string; readonly activeRunIdAtEvent?: string };

interface Entry {
  readonly continuationId: string;
  readonly ownerSessionId: string;
  readonly childSessionId: string;
  readonly idempotencyKey: string;
  readonly messageFingerprint: string;
  readonly messageBytes: number;
  readonly createdAt: number;
  updatedAt: number;
  status: ContinuationStatus;
  aligned: boolean;
  accepted: boolean;
  claimed: boolean;
  messageId?: string;
  runId?: string;
  turn?: number;
  stopReason?: string;
  error?: ContinuationFailure;
  body?: Buffer;
  result?: ContinuationResultInfo;
  finishedAt?: number;
  timerHandle?: unknown;
  buffer: BufferedContinuationEvent[];
}

interface ChildRunState {
  readonly ownerSessionId: string;
  activeRunId?: string;
  readonly recentEndedRunIds: string[];
  lastEventAt: number;
}

const TERMINAL_STATUSES: ReadonlySet<ContinuationStatus> = new Set([
  "completed",
  "empty",
  "error",
  "timeout",
]);

function isTerminal(status: ContinuationStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

function invalidArgument(message: string): ContinuationError {
  return new ContinuationError("INVALID_ARGUMENT", message);
}

function requireNonEmptyString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidArgument(`${name} 必须是非空字符串`);
  }
  if (value.length > MAX_ID_CHARS) {
    throw invalidArgument(`${name} 长度超过上限 ${MAX_ID_CHARS}`);
  }
  return value;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message.length > 0 ? error.message : error.name;
  if (typeof error === "string") return error;
  try {
    return String(error);
  } catch {
    return "未知错误";
  }
}

/** 稳定序列化：对象键按字典序，保证同一载荷的指纹不受键顺序影响。 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    return "[" + value.map((item) => stableStringify(item)).join(",") + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return "{" + keys.map((key) => JSON.stringify(key) + ":" + stableStringify(record[key])).join(",") + "}";
}

/** 深拷贝并深冻结 JSON 值；拒绝循环引用、非有限数与不可序列化值。 */
function cloneJson(value: unknown, path: string, seen: Set<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalidArgument(`${path} 包含非有限数值`);
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw invalidArgument(`${path} 包含循环引用`);
    seen.add(value);
    const out = value.map((item, index) => cloneJson(item, `${path}[${index}]`, seen));
    seen.delete(value);
    return Object.freeze(out);
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw invalidArgument(`${path} 必须是普通 JSON 对象`);
    }
    if (seen.has(value)) throw invalidArgument(`${path} 包含循环引用`);
    seen.add(value);
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(source)) {
      const child = source[key];
      if (child === undefined) continue;
      out[key] = cloneJson(child, `${path}.${key}`, seen);
    }
    seen.delete(value);
    return Object.freeze(out);
  }
  throw invalidArgument(`${path} 不是可序列化的 JSON 值`);
}

function normalizeMessage(
  input: unknown,
  maxBytes: number,
): { blocks: readonly ContinuationContentBlock[]; fingerprint: string; bytes: number } {
  let raw: unknown;
  if (typeof input === "string") {
    if (input.trim().length === 0) throw invalidArgument("续作消息不能为空");
    raw = [{ type: "text", text: input }];
  } else if (Array.isArray(input)) {
    if (input.length === 0) throw invalidArgument("续作消息不能为空");
    raw = input;
  } else {
    throw invalidArgument("续作消息必须是字符串或 ContentBlock 数组");
  }
  const cloned = cloneJson(raw, "message", new Set<object>());
  if (!Array.isArray(cloned) || cloned.length === 0) throw invalidArgument("续作消息块数组不能为空");
  for (const block of cloned) {
    if (block === null || typeof block !== "object" || Array.isArray(block)) {
      throw invalidArgument("续作消息块必须是对象");
    }
    const type = (block as Record<string, unknown>).type;
    if (typeof type !== "string" || type.length === 0) {
      throw invalidArgument("续作消息块缺少 type");
    }
  }
  const blocks = cloned as readonly ContinuationContentBlock[];
  const hasNonText = blocks.some((block) => block.type !== "text");
  if (!hasNonText) {
    const text = blocks.map((block) => (typeof block.text === "string" ? block.text : "")).join("");
    if (text.trim().length === 0) throw invalidArgument("续作消息不能为空");
  }
  const canonical = stableStringify(blocks);
  const bytes = Buffer.byteLength(canonical, "utf8");
  if (bytes > maxBytes) {
    throw invalidArgument(`续作消息载荷超过上限（${bytes} > ${maxBytes} 字节）`);
  }
  const fingerprint = createHash("sha256").update(canonical, "utf8").digest("hex");
  return { blocks, fingerprint, bytes };
}

/** 按 UTF-8 字节上限截断，绝不切在字符中间；返回截断后的文本。 */
function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  const full = Buffer.from(text, "utf8");
  if (full.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (full[end] & 0xc0) === 0x80) end -= 1;
  return full.subarray(0, end).toString("utf8");
}

function readRunInfo(payload: unknown): ContinuationSubagentRunInfo | undefined {
  if (payload === null || typeof payload !== "object") return undefined;
  const p = payload as Record<string, unknown>;
  if (typeof p.runId !== "string" || p.runId.length === 0 || p.runId.length > MAX_ID_CHARS) return undefined;
  if (typeof p.id !== "string" || p.id.length === 0 || p.id.length > MAX_ID_CHARS) return undefined;
  if (typeof p.provider !== "string") return undefined;
  if (p.parentSessionId !== undefined && (
    typeof p.parentSessionId !== "string" || p.parentSessionId.length === 0 || p.parentSessionId.length > MAX_ID_CHARS
  )) return undefined;
  if (typeof p.local !== "boolean") return undefined;
  return {
    runId: p.runId,
    provider: p.provider,
    parentSessionId: p.parentSessionId,
    id: p.id,
    local: p.local,
  };
}

/** 从宿主 `lastAssistantMessage`（ContentBlock[]）只读叶子字段提取公开正文（type === "text"）。 */
function extractAssistantOutput(
  blocks: unknown,
  maxBytes: number,
): { ok: true; output: ExtractedOutput } | { ok: false; reason: string } {
  if (blocks === undefined) {
    return { ok: true, output: { empty: true, text: "", originalBytes: 0, truncated: false } };
  }
  if (!Array.isArray(blocks)) return { ok: false, reason: "lastAssistantMessage 必须是数组" };
  const parts: string[] = [];
  for (const block of blocks) {
    if (block === null || typeof block !== "object" || Array.isArray(block)) {
      return { ok: false, reason: "lastAssistantMessage 块必须是对象" };
    }
    const b = block as { type?: unknown; text?: unknown };
    if (typeof b.type !== "string") return { ok: false, reason: "lastAssistantMessage 块缺少 type" };
    if (b.type === "text") {
      if (typeof b.text !== "string") return { ok: false, reason: "text 块缺少字符串 text" };
      parts.push(b.text);
    }
  }
  const joined = parts.join("\n");
  const originalBytes = Buffer.byteLength(joined, "utf8");
  if (joined.trim().length === 0) {
    return { ok: true, output: { empty: true, text: "", originalBytes, truncated: false } };
  }
  const text = truncateUtf8ToBytes(joined, maxBytes);
  const storedBytes = Buffer.byteLength(text, "utf8");
  if (storedBytes === 0) {
    return { ok: true, output: { empty: true, text: "", originalBytes, truncated: true } };
  }
  return {
    ok: true,
    output: { empty: false, text, originalBytes, truncated: originalBytes > storedBytes },
  };
}

function readInboxIdentity(
  payload: unknown,
  requireTurn: boolean,
): { childSessionId: string; messageId: string; turn?: number } | undefined {
  if (payload === null || typeof payload !== "object") return undefined;
  const p = payload as { agent?: unknown; message?: unknown; turn?: unknown };
  if (p.agent === null || typeof p.agent !== "object") return undefined;
  if (p.message === null || typeof p.message !== "object") return undefined;
  const agentId = (p.agent as { id?: unknown }).id;
  const messageId = (p.message as { id?: unknown }).id;
  if (typeof agentId !== "string" || agentId.length === 0 || agentId.length > MAX_ID_CHARS) return undefined;
  if (typeof messageId !== "string" || messageId.length === 0 || messageId.length > MAX_ID_CHARS) return undefined;
  if (requireTurn) {
    if (typeof p.turn !== "number" || !Number.isInteger(p.turn) || p.turn < 0) return undefined;
    return { childSessionId: agentId, messageId, turn: p.turn };
  }
  return { childSessionId: agentId, messageId };
}

function leadCharLength(lead: number): number {
  if (lead < 0x80) return 1;
  if ((lead & 0xe0) === 0xc0) return 2;
  if ((lead & 0xf0) === 0xe0) return 3;
  if ((lead & 0xf8) === 0xf0) return 4;
  return 1;
}

function readPositiveIntegerOption(
  name: string,
  value: unknown,
  fallback: number,
  minimum: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum) {
    throw invalidArgument(`${name} 必须是 >= ${minimum} 的整数`);
  }
  return value;
}

/**
 * 创建有界续作结果跟踪器。
 *
 * 典型接线（后续任务）：
 *   const tracker = createContinuationTracker();
 *   ctx.on("subagent/start", (info) => tracker.observe("subagent/start", info));
 *   ctx.on("subagent/end", (info) => tracker.observe("subagent/end", info));
 *   ctx.on("agent/inbox/inserted", (payload) => tracker.observe("agent/inbox/inserted", payload));
 *   ctx.on("agent/inbox/claimed", (payload) => tracker.observe("agent/inbox/claimed", payload));
 *   ctx.on("agent/inbox/discarded", (payload) => tracker.observe("agent/inbox/discarded", payload));
 *   const { record } = await tracker.begin(
 *     { ownerSessionId, childSessionId, message: blocks, idempotencyKey },
 *     (request) => subagents.sendMessage(ownerAgent, request.childSessionId, request.message, { signal }),
 *   );
 */
export function createContinuationTracker(options: ContinuationTrackerOptions = {}): ContinuationTracker {
  if (options === null || typeof options !== "object") {
    throw invalidArgument("tracker 选项必须是对象");
  }
  const timeoutMs = options.timeoutMs === undefined
    ? DEFAULT_CONTINUATION_TIMEOUT_MS
    : (typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
       : (() => { throw invalidArgument("timeoutMs 必须是有限正数"); })());
  const retentionMs = readPositiveIntegerOption(
    "retentionMs", options.retentionMs, DEFAULT_CONTINUATION_RETENTION_MS, 1,
  );
  const maxRecords = readPositiveIntegerOption("maxRecords", options.maxRecords, DEFAULT_CONTINUATION_MAX_RECORDS, 1);
  const maxResultBytes = readPositiveIntegerOption(
    "maxResultBytes", options.maxResultBytes, DEFAULT_CONTINUATION_MAX_RESULT_BYTES, 4,
  );
  const maxSegmentBytes = readPositiveIntegerOption(
    "maxSegmentBytes", options.maxSegmentBytes, DEFAULT_CONTINUATION_MAX_SEGMENT_BYTES, 4,
  );
  const maxMessageBytes = readPositiveIntegerOption(
    "maxMessageBytes", options.maxMessageBytes, DEFAULT_CONTINUATION_MAX_MESSAGE_BYTES, 1,
  );
  const maxBufferedEvents = readPositiveIntegerOption(
    "maxBufferedEvents", options.maxBufferedEvents, DEFAULT_CONTINUATION_MAX_BUFFERED_EVENTS, 1,
  );
  const maxTrackedChildren = readPositiveIntegerOption(
    "maxTrackedChildren", options.maxTrackedChildren, DEFAULT_CONTINUATION_MAX_TRACKED_CHILDREN, 1,
  );
  const now: () => number = options.now === undefined ? Date.now : options.now;
  if (typeof now !== "function") throw invalidArgument("now 必须是函数");
  const timers: ContinuationTimers = options.timers === undefined
    ? {
      setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
      clearTimeout: (handle) => {
        globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
      },
    }
    : options.timers;
  if (
    timers === null || typeof timers !== "object"
    || typeof timers.setTimeout !== "function"
    || typeof timers.clearTimeout !== "function"
  ) {
    throw invalidArgument("timers 必须提供 setTimeout/clearTimeout");
  }

  const records = new Map<string, Entry>();
  const keyIndex = new Map<string, Entry>();
  const activeByChild = new Map<string, Entry>();
  const children = new Map<string, ChildRunState>();
  let nextContinuationSeq = 1;
  let disposed = false;

  function assertNotDisposed(): void {
    if (disposed) throw new ContinuationError("DISPOSED", "续作跟踪器已释放");
  }

  function clearEntryTimer(entry: Entry): void {
    if (entry.timerHandle !== undefined) {
      timers.clearTimeout(entry.timerHandle);
      entry.timerHandle = undefined;
    }
  }

  function settle(entry: Entry, status: ContinuationStatus): void {
    if (isTerminal(entry.status)) return;
    const at = now();
    entry.status = status;
    entry.finishedAt = at;
    entry.updatedAt = at;
    entry.buffer = [];
    clearEntryTimer(entry);
    if (activeByChild.get(entry.childSessionId) === entry) {
      activeByChild.delete(entry.childSessionId);
    }
    entry.timerHandle = timers.setTimeout(() => removeEntry(entry), retentionMs);
  }

  function settleFailure(
    entry: Entry,
    status: ContinuationStatus,
    code: ContinuationFailure["code"],
    message: string,
    stopReason?: string,
  ): void {
    if (isTerminal(entry.status)) return;
    if (stopReason !== undefined) entry.stopReason = stopReason;
    entry.error = Object.freeze(
      stopReason === undefined
        ? { code, message }
        : { code, message, stopReason },
    );
    settle(entry, status);
  }

  function armTimer(entry: Entry): void {
    entry.timerHandle = timers.setTimeout(() => {
      entry.timerHandle = undefined;
      if (isTerminal(entry.status)) return;
      settleFailure(
        entry,
        "timeout",
        "timeout",
        `续作在 ${timeoutMs}ms 内未收到该轮结束（subagent/end），已按超时结束`,
      );
    }, timeoutMs);
  }

  function snapshot(entry: Entry): ContinuationRecord {
    const record: Record<string, unknown> = {
      continuationId: entry.continuationId,
      ownerSessionId: entry.ownerSessionId,
      childSessionId: entry.childSessionId,
      idempotencyKey: entry.idempotencyKey,
      messageFingerprint: entry.messageFingerprint,
      messageBytes: entry.messageBytes,
      status: entry.status,
      claimed: entry.claimed,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
    if (entry.messageId !== undefined) record.messageId = entry.messageId;
    if (entry.runId !== undefined) record.runId = entry.runId;
    if (entry.turn !== undefined) record.turn = entry.turn;
    if (entry.stopReason !== undefined) record.stopReason = entry.stopReason;
    if (entry.error !== undefined) record.error = Object.freeze({ ...entry.error });
    if (entry.result !== undefined) record.result = Object.freeze({ ...entry.result });
    if (entry.finishedAt !== undefined) record.finishedAt = entry.finishedAt;
    return Object.freeze(record) as unknown as ContinuationRecord;
  }

  function removeEntry(entry: Entry): void {
    clearEntryTimer(entry);
    entry.body = undefined;
    entry.buffer = [];
    records.delete(entry.continuationId);
    if (keyIndex.get(entry.idempotencyKey) === entry) keyIndex.delete(entry.idempotencyKey);
    if (activeByChild.get(entry.childSessionId) === entry) activeByChild.delete(entry.childSessionId);
  }

  function pruneExpiredRecords(): void {
    const at = now();
    for (const entry of records.values()) {
      if (entry.finishedAt !== undefined && at - entry.finishedAt >= retentionMs) removeEntry(entry);
    }
  }

  function ensureCapacityForNewRecord(): void {
    while (records.size >= maxRecords) {
      let victim: Entry | undefined;
      for (const entry of records.values()) {
        if (isTerminal(entry.status)) {
          victim = entry;
          break;
        }
      }
      if (victim === undefined) {
        throw new ContinuationError(
          "CAPACITY",
          `续作记录已达上限 ${maxRecords}，且没有可淘汰的终态记录`,
        );
      }
      removeEntry(victim);
    }
  }

  function stateForEvent(childSessionId: string, ownerSessionId: string): ChildRunState | undefined {
    const existing = children.get(childSessionId);
    if (existing !== undefined) return existing;
    if (children.size >= maxTrackedChildren) {
      for (const [id, state] of children) {
        if (state.activeRunId === undefined && !activeByChild.has(id)) {
          children.delete(id);
          break;
        }
      }
    }
    if (children.size >= maxTrackedChildren) return undefined;
    const created: ChildRunState = { ownerSessionId, recentEndedRunIds: [], lastEventAt: now() };
    children.set(childSessionId, created);
    return created;
  }

  function recordRecentEnded(state: ChildRunState, runId: string): void {
    if (state.recentEndedRunIds.includes(runId)) return;
    state.recentEndedRunIds.push(runId);
    while (state.recentEndedRunIds.length > MAX_RECENT_ENDED_RUNS) state.recentEndedRunIds.shift();
  }

  function bufferEvent(entry: Entry, event: BufferedContinuationEvent): void {
    if (entry.buffer.length >= maxBufferedEvents) {
      settleFailure(entry, "error", "buffer-overflow", "发送返回前事件缓冲超限，拒绝使用不完整关联链生成结果");
      return;
    }
    entry.buffer.push(event);
  }

  function finishFromEnd(entry: Entry, event: Extract<BufferedContinuationEvent, { kind: "end" }>): void {
    entry.stopReason = event.stopReason;
    if (event.stopReason !== "completed") {
      settleFailure(
        entry,
        "error",
        "stop-reason",
        `子代理以 stopReason "${event.stopReason}" 结束，未正常完成`,
        event.stopReason,
      );
      return;
    }
    if (event.output.empty || event.output.text.length === 0) {
      settleFailure(
        entry,
        "empty",
        "empty-output",
        "子代理正常结束但没有公开文本正文（lastAssistantMessage 缺失或仅空白）",
        event.stopReason,
      );
      return;
    }
    const body = Buffer.from(event.output.text, "utf8");
    const total = body.length;
    entry.body = body;
    entry.result = Object.freeze({
      total,
      originalBytes: event.output.originalBytes,
      truncated: event.output.truncated || total < event.output.originalBytes,
    });
    settle(entry, "completed");
  }

  function applyAlignedEvent(
    entry: Entry,
    event: BufferedContinuationEvent,
  ): { applied: boolean; note: ContinuationObserveNote } {
    if (isTerminal(entry.status)) return { applied: false, note: "terminal" };
    switch (event.kind) {
      case "start": {
        // start 不能补绑过去无法确认归属的 claimed；它可能属于另一条消息。
        return { applied: false, note: "observed" };
      }
      case "inbox-inserted": {
        if (event.messageId !== entry.messageId) {
          return { applied: false, note: "ignored-other-message" };
        }
        let applied = false;
        if (!entry.accepted) {
          entry.accepted = true;
          applied = true;
        }
        if (applied) entry.updatedAt = now();
        return { applied, note: applied ? "aligned" : "observed" };
      }
      case "inbox-claimed": {
        if (event.messageId !== entry.messageId) {
          return { applied: false, note: "ignored-other-message" };
        }
        let applied = false;
        if (entry.runId === undefined && event.activeRunIdAtEvent !== undefined) {
          entry.runId = event.activeRunIdAtEvent;
          applied = true;
        }
        if (!entry.accepted) {
          entry.accepted = true;
          applied = true;
        }
        if (!entry.claimed) {
          entry.claimed = true;
          applied = true;
        }
        if (entry.turn === undefined) {
          entry.turn = event.turn;
          applied = true;
        }
        if (entry.runId === undefined) {
          settleFailure(
            entry,
            "error",
            "correlation-lost",
            "续作消息已被 claimed，但无法确认所属 runId；拒绝使用未来轮次补绑结果",
          );
          return { applied: true, note: "terminal" };
        }
        if (applied) entry.updatedAt = now();
        return { applied, note: applied ? "aligned" : "observed" };
      }
      case "inbox-discarded": {
        if (event.messageId !== entry.messageId) {
          return { applied: false, note: "ignored-other-message" };
        }
        if (entry.claimed) return { applied: false, note: "observed" };
        settleFailure(
          entry,
          "error",
          "inbox-discarded",
          "续作消息在进入轮次前被从 inbox 丢弃，无法产生结果",
        );
        return { applied: true, note: "terminal" };
      }
      case "end": {
        if (!entry.claimed) return { applied: false, note: "ignored-old-run" };
        if (entry.runId === undefined) return { applied: false, note: "ignored-old-run" };
        if (event.runId !== entry.runId) return { applied: false, note: "ignored-old-run" };
        finishFromEnd(entry, event);
        return { applied: true, note: entry.status === "completed" ? "completed" : "terminal" };
      }
    }
  }

  function activeEntryOf(childSessionId: string): Entry | undefined {
    const entry = activeByChild.get(childSessionId);
    if (entry === undefined || isTerminal(entry.status)) return undefined;
    return entry;
  }

  function observeStart(payload: unknown): ContinuationObserveResult {
    const info = readRunInfo(payload);
    if (info === undefined) return { applied: false, note: "invalid-payload" };
    const entry = activeEntryOf(info.id);
    if (entry === undefined && info.parentSessionId === undefined) return { applied: false, note: "ignored-other-child" };
    if (entry !== undefined && info.parentSessionId !== undefined && info.parentSessionId !== entry.ownerSessionId) {
      return { applied: false, note: "ignored-other-child" };
    }
    const ownerSessionId = entry?.ownerSessionId ?? info.parentSessionId!;
    const state = stateForEvent(info.id, ownerSessionId);
    if (state === undefined) return { applied: false, note: "capacity" };
    if (state.ownerSessionId !== ownerSessionId) return { applied: false, note: "ignored-other-child" };
    if (state.recentEndedRunIds.includes(info.runId)) return { applied: false, note: "ignored-old-run" };
    state.activeRunId = info.runId;
    state.lastEventAt = now();
    if (entry === undefined) return { applied: false, note: "observed" };
    entry.updatedAt = now();
    const event: BufferedContinuationEvent = {
      kind: "start",
      runId: info.runId,
      activeRunIdAtEvent: info.runId,
    };
    if (!entry.aligned) {
      bufferEvent(entry, event);
      return { applied: true, continuationId: entry.continuationId, note: "buffered" };
    }
    const outcome = applyAlignedEvent(entry, event);
    return { applied: outcome.applied, continuationId: entry.continuationId, note: outcome.note };
  }

  function observeEnd(payload: unknown): ContinuationObserveResult {
    const info = readRunInfo(payload);
    if (info === undefined) return { applied: false, note: "invalid-payload" };
    const entry = activeEntryOf(info.id);
    if (entry === undefined && info.parentSessionId === undefined) return { applied: false, note: "ignored-other-child" };
    if (entry !== undefined && info.parentSessionId !== undefined && info.parentSessionId !== entry.ownerSessionId) {
      return { applied: false, note: "ignored-other-child" };
    }
    // 缺父字段的 end 不得替未知 run 建立状态；只接受已观察的 start 或已 claimed 的轮次。
    if (info.parentSessionId === undefined
      && children.get(info.id)?.activeRunId !== info.runId && entry?.runId !== info.runId) {
      return { applied: false, note: "ignored-old-run" };
    }
    const stopReason = (payload as { stopReason?: unknown }).stopReason;
    if (typeof stopReason !== "string" || stopReason.length === 0) {
      return { applied: false, note: "invalid-payload" };
    }
    const extracted = extractAssistantOutput(
      (payload as { lastAssistantMessage?: unknown }).lastAssistantMessage,
      maxResultBytes,
    );
    if (!extracted.ok) return { applied: false, note: "invalid-payload" };
    const ownerSessionId = entry?.ownerSessionId ?? info.parentSessionId!;
    const state = stateForEvent(info.id, ownerSessionId);
    if (state === undefined) return { applied: false, note: "capacity" };
    if (state.ownerSessionId !== ownerSessionId) return { applied: false, note: "ignored-other-child" };
    if (state.activeRunId === info.runId) state.activeRunId = undefined;
    recordRecentEnded(state, info.runId);
    state.lastEventAt = now();
    if (entry === undefined) return { applied: false, note: "observed" };
    entry.updatedAt = now();
    const event: BufferedContinuationEvent = {
      kind: "end",
      runId: info.runId,
      stopReason,
      output: extracted.output,
      ...(state.activeRunId === undefined ? {} : { activeRunIdAtEvent: state.activeRunId }),
    };
    if (!entry.aligned) {
      bufferEvent(entry, event);
      return { applied: true, continuationId: entry.continuationId, note: "buffered" };
    }
    const outcome = applyAlignedEvent(entry, event);
    return { applied: outcome.applied, continuationId: entry.continuationId, note: outcome.note };
  }

  function observeInbox(
    kind: "inserted" | "claimed" | "discarded",
    payload: unknown,
  ): ContinuationObserveResult {
    const identity = readInboxIdentity(payload, kind === "claimed");
    if (identity === undefined) return { applied: false, note: "invalid-payload" };
    const state = children.get(identity.childSessionId);
    const entry = activeEntryOf(identity.childSessionId);
    if (entry === undefined) {
      return { applied: false, note: children.has(identity.childSessionId) ? "observed" : "ignored-other-child" };
    }
    const activeRunIdAtEvent = state?.ownerSessionId === entry.ownerSessionId ? state.activeRunId : undefined;
    entry.updatedAt = now();
    let event: BufferedContinuationEvent;
    if (kind === "inserted") {
      event = {
        kind: "inbox-inserted",
        messageId: identity.messageId,
        ...(activeRunIdAtEvent === undefined ? {} : { activeRunIdAtEvent }),
      };
    } else if (kind === "claimed") {
      event = {
        kind: "inbox-claimed",
        messageId: identity.messageId,
        turn: identity.turn as number,
        ...(activeRunIdAtEvent === undefined ? {} : { activeRunIdAtEvent }),
      };
    } else {
      event = {
        kind: "inbox-discarded",
        messageId: identity.messageId,
        ...(activeRunIdAtEvent === undefined ? {} : { activeRunIdAtEvent }),
      };
    }
    if (!entry.aligned) {
      bufferEvent(entry, event);
      return { applied: true, continuationId: entry.continuationId, note: "buffered" };
    }
    const outcome = applyAlignedEvent(entry, event);
    return { applied: outcome.applied, continuationId: entry.continuationId, note: outcome.note };
  }

  function observe(type: string, payload: unknown): ContinuationObserveResult {
    if (disposed) return { applied: false, note: "disposed" };
    if (typeof type !== "string" || !(CONTINUATION_EVENT_TYPES as readonly string[]).includes(type)) {
      return { applied: false, note: "unsupported-event" };
    }
    switch (type as ContinuationObservedEventType) {
      case "subagent/start":
        return observeStart(payload);
      case "subagent/end":
        return observeEnd(payload);
      case "agent/inbox/inserted":
        return observeInbox("inserted", payload);
      case "agent/inbox/claimed":
        return observeInbox("claimed", payload);
      case "agent/inbox/discarded":
        return observeInbox("discarded", payload);
    }
  }

  function begin(owner: string, child: string, message: ContinuationMessageInput, key: string, send: ContinuationSend): Promise<ContinuationBeginResult>;
  function begin(input: ContinuationBeginInput, send: ContinuationSend): Promise<ContinuationBeginResult>;
  async function begin(
    inputOrOwner: ContinuationBeginInput | string,
    sendOrChild: ContinuationSend | string,
    message?: ContinuationMessageInput,
    key?: string,
    positionalSend?: ContinuationSend,
  ): Promise<ContinuationBeginResult> {
    assertNotDisposed();
    const input = typeof inputOrOwner === "string"
      ? { ownerSessionId: inputOrOwner, childSessionId: sendOrChild, message, idempotencyKey: key }
      : inputOrOwner;
    const send = typeof inputOrOwner === "string" ? positionalSend : sendOrChild;
    if (input === null || typeof input !== "object") {
      throw invalidArgument("续作输入必须是对象");
    }
    const ownerSessionId = requireNonEmptyString(input.ownerSessionId, "ownerSessionId");
    const childSessionId = requireNonEmptyString(input.childSessionId, "childSessionId");
    const idempotencyKey = requireNonEmptyString(input.idempotencyKey, "idempotencyKey");
    if (typeof send !== "function") throw invalidArgument("send 必须是函数");
    const normalized = normalizeMessage(input.message, maxMessageBytes);

    pruneExpiredRecords();
    const existing = keyIndex.get(idempotencyKey);
    if (existing !== undefined) {
      if (
        existing.ownerSessionId === ownerSessionId
        && existing.childSessionId === childSessionId
        && existing.messageFingerprint === normalized.fingerprint
      ) {
        return Object.freeze({ reused: true, record: snapshot(existing) });
      }
      throw new ContinuationError(
        "CONFLICT",
        `幂等键 "${idempotencyKey}" 已绑定不同的续作载荷（owner/child/message 不一致）`,
      );
    }
    const active = activeEntryOf(childSessionId);
    if (active !== undefined) {
      throw new ContinuationError(
        "CHILD_BUSY",
        `子代理 "${childSessionId}" 已有活跃续作 ${active.continuationId}`,
      );
    }
    ensureCapacityForNewRecord();
    // 未登记阶段缓存的其他 owner 状态，不能成为本次续作 claimed 的关联依据。
    if (children.get(childSessionId)?.ownerSessionId !== ownerSessionId) children.delete(childSessionId);

    const createdAt = now();
    const entry: Entry = {
      continuationId: `cont-${nextContinuationSeq}`,
      ownerSessionId,
      childSessionId,
      idempotencyKey,
      messageFingerprint: normalized.fingerprint,
      messageBytes: normalized.bytes,
      createdAt,
      updatedAt: createdAt,
      status: "dispatching",
      aligned: false,
      accepted: false,
      claimed: false,
      buffer: [],
    };
    nextContinuationSeq += 1;
    // 先登记（记录、幂等键、child 活跃占用、超时定时器），再调用 send。
    records.set(entry.continuationId, entry);
    keyIndex.set(idempotencyKey, entry);
    activeByChild.set(childSessionId, entry);
    armTimer(entry);

    const request: ContinuationSendRequest = Object.freeze({
      continuationId: entry.continuationId,
      ownerSessionId,
      childSessionId,
      idempotencyKey,
      message: normalized.blocks,
    });

    let rawMessageId: unknown;
    try {
      rawMessageId = await send(request);
    } catch (error) {
      assertNotDisposed();
      if (!isTerminal(entry.status)) {
        settleFailure(
          entry,
          "error",
          "send-failed",
          `续作消息发送失败：${truncateUtf8ToBytes(describeError(error), maxResultBytes)}`,
        );
      }
      return Object.freeze({ reused: false, record: snapshot(entry) });
    }
    assertNotDisposed();
    // send 挂起期间可能已超时（终态不可改写）。
    if (isTerminal(entry.status)) {
      return Object.freeze({ reused: false, record: snapshot(entry) });
    }
    if (typeof rawMessageId !== "string" || rawMessageId.trim().length === 0 || rawMessageId.length > MAX_ID_CHARS) {
      settleFailure(
        entry,
        "error",
        "send-failed",
        "send 回调未返回有效的 messageId；发送成功只确认投递，不代表续作完成",
      );
      return Object.freeze({ reused: false, record: snapshot(entry) });
    }
    entry.messageId = rawMessageId;
    entry.aligned = true;
    entry.status = "pending";
    entry.updatedAt = now();
    const buffered = entry.buffer;
    entry.buffer = [];
    for (const event of buffered) {
      if (isTerminal(entry.status)) break;
      applyAlignedEvent(entry, event);
    }
    return Object.freeze({ reused: false, record: snapshot(entry) });
  }

  function locate(ownerSessionId: string, continuationId: string): Entry {
    assertNotDisposed();
    const owner = requireNonEmptyString(ownerSessionId, "ownerSessionId");
    const id = requireNonEmptyString(continuationId, "continuationId");
    pruneExpiredRecords();
    const entry = records.get(id);
    if (entry === undefined) {
      throw new ContinuationError("NOT_FOUND", "未找到该续作记录");
    }
    if (entry.ownerSessionId !== owner) {
      throw new ContinuationError("UNAUTHORIZED", "无权访问该续作记录");
    }
    return entry;
  }

  function get(ownerSessionId: string, continuationId: string): ContinuationRecord {
    return snapshot(locate(ownerSessionId, continuationId));
  }

  function read(
    ownerSessionId: string,
    continuationId: string,
    offset: number,
    limit: number,
  ): ContinuationSlice {
    const entry = locate(ownerSessionId, continuationId);
    if (!isTerminal(entry.status)) {
      throw new ContinuationError(
        "NOT_READY",
        `续作尚未完成（当前状态：${entry.status}）；发送成功不代表完成`,
      );
    }
    if (entry.status !== "completed" || entry.body === undefined || entry.result === undefined) {
      const reason = entry.error !== undefined
        ? `${entry.error.code}：${entry.error.message}`
        : `状态：${entry.status}`;
      throw new ContinuationError("NO_RESULT", `续作没有可读的正文（${reason}）`);
    }
    const result = entry.result;
    const body = entry.body;
    const total = result.total;
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > total) {
      throw new ContinuationError("INVALID_OFFSET", "非法偏移：必须为结果范围内的整数字节偏移");
    }
    if (offset < total && (body[offset] & 0xc0) === 0x80) {
      throw new ContinuationError("INVALID_OFFSET", "非法偏移：不在 UTF-8 字符边界");
    }
    if (typeof limit !== "number" || !Number.isFinite(limit)) {
      throw new ContinuationError("INVALID_LIMIT", "非法的分段上限");
    }
    const floored = Math.floor(limit);
    if (floored < 1) throw new ContinuationError("INVALID_LIMIT", "非法的分段上限");
    if (offset === total) {
      return Object.freeze({
        text: "",
        offset,
        nextOffset: total,
        total,
        hasMore: false,
        truncated: result.truncated,
        originalBytes: result.originalBytes,
      });
    }
    const cap = Math.min(floored, maxSegmentBytes);
    const end = Math.min(total, offset + cap + UTF8_LOOKAHEAD);
    const window = body.subarray(offset, end);
    let consumed: number;
    if (window.length <= cap) {
      consumed = window.length;
    } else {
      let i = cap;
      while (i > 0 && (window[i] & 0xc0) === 0x80) i -= 1;
      if (i === 0) {
        // limit 小于首字符字节数时仍返回完整首字符，保证 nextOffset 必前进。
        consumed = Math.min(leadCharLength(window[0]), window.length);
      } else {
        consumed = i;
      }
    }
    const text = window.subarray(0, consumed).toString("utf8");
    const nextOffset = offset + consumed;
    return Object.freeze({
      text,
      offset,
      nextOffset,
      total,
      hasMore: nextOffset < total,
      truncated: result.truncated,
      originalBytes: result.originalBytes,
    });
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const entry of records.values()) clearEntryTimer(entry);
    records.clear();
    keyIndex.clear();
    activeByChild.clear();
    children.clear();
  }

  return Object.freeze({ begin, observe, get, read, dispose });
}
