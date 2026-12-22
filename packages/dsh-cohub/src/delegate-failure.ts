// src/delegate-failure.ts —— 委派失败「原文回传」单一出口（delegate / delegate_batch / 后台 job 共用）
//
// 目标（用户契约）：无论前台还是后台委派异常，调用方最终看到的就是**子会话最后可见的原始内容**——
// 不总结、不改写、不重新分类错误、不截成 500 字符、不套 generic 模板
//（如 `delegate: subagent stopped with reason "error" after 0 retry(ies) partial: …`）。
//
// 取值优先级（都是「宿主已产出的原文」，本文件不做任何语义归因）：
//   ① 子会话最后公开可见事件 —— sessionQuery.readSession(run.id) 最后窗口内的 terminal error / assistant 正文
//                              （有界读取 + 墙钟上限；**末尾 error 优先于更早的 assistant**，跳过 tool/*）
//   ② outcome.diagnostic      —— 宿主给出的诊断原文
//   ③ outcome 残留载荷        —— 宿主把失败归一成 stopReason="error" 时留在结算对象上的 error/message/cause
//   ④ outcome.output          —— 结算结果里的输出块（**最后顺位**：可能是过期/截断的旧 partial，
//                              旧 partial 不得遮掉会话末尾的真正终止原因）
//   ⑤ 兜底一句话              —— 上述全无时明确说明「未取得最后内容（会话ID …）」，绝不伪造
//
// 纪律：
//   · 读取失败**绝不覆盖**已有原始错误（有原文就用原文；读取错误只进结构化 readFailed，不进正文）；
//   · 只读最后 windowEvents 条事件（默认 200），不读全历史；正文经可选的 sanitize（maskSecrets）脱敏；
//   · 不调用 LLM、不做 summary、不改变长度（换行与原始文本逐字保留）、不截 500；
//   · 结构化 metadata（stopReason / diagnostic / partial / skill / retries）仍由调用方的 cause 保留，
//     这里只负责「人话错误」那一份文本。
import { contentText } from "./text-utils.ts";

/** sessionQuery 服务里本文件唯一需要的能力（宿主把服务实例传给 readSession，必须绑定 this）。 */
export interface SessionReadService {
  readSession(id: string, signal?: AbortSignal): Promise<unknown> | unknown;
}

/** 归一后的安全读取通道：调用方不必关心宿主服务形状。 */
export interface SessionFailureReader {
  readSession(id: string, signal?: AbortSignal): Promise<unknown>;
}

/** 只扫最后多少条事件（有限窗口，绝不读全历史） */
export const FAILURE_EVENT_WINDOW = 200;

/** 会话读取的墙钟上限：异常路径不能因为一次读取把错误回传挂死 */
export const FAILURE_READ_TIMEOUT_MS = 2_000;

/** 走 get → reflect.get 的非 inject 通道取宿主服务（与 delegate.resolveJobsService 同策略） */
function pickService(name: string, scope: any): any {
  if (!scope) return undefined;
  try {
    const viaGet = typeof scope.get === "function" ? scope.get(name) : undefined;
    if (viaGet !== undefined && viaGet !== null) return viaGet;
  } catch { /* 落到 reflect 通道 */ }
  try {
    const viaReflect = scope.reflect?.get?.(name, false);
    if (viaReflect !== undefined && viaReflect !== null) return viaReflect;
  } catch { /* 本层取不到，交给调用方的下一顺位 */ }
  return undefined;
}

/**
 * 解析子会话读取通道：优先 owner（exec.agent）的 ctx，其次插件 ctx。
 * 取不到 / 服务没有 readSession → undefined（调用方按「无 sessionQuery」降级，不抛错）。
 */
export function resolveSessionReader(ctx: any, owner?: any): SessionFailureReader | undefined {
  const service: any = pickService("sessionQuery", owner?.ctx) ?? pickService("sessionQuery", ctx);
  if (!service || typeof service.readSession !== "function") return undefined;
  return {
    readSession: (id: string, signal?: AbortSignal) => Promise.resolve(service.readSession(id, signal)),
  };
}

/**
 * 允许被当作「公开可见文本」的块类型——这是**协议字段白名单**，不是错误语义解析：
 * 只有 `text` / `output_text` 是模型对调用方公开的正文。
 * reasoning / thinking / analysis / tool_call / tool_result / secret 等一律不算。
 * （旧实现写成「类型不认识但 text 是字符串就放行」+「块被拒后继续递归」，
 *  等于把 `{ type: "reasoning", text: … }` 及其嵌套 content 当成可见错误回传。）
 */
const TEXT_BLOCK_TYPES = new Set(["text", "output_text"]);

/** 明确非公开（私有推理 / 工具调用 / 密钥类）的块类型：命中即整棵子树丢弃，不取 text 也不递归 */
const PRIVATE_BLOCK_TYPES = new Set([
  "reasoning", "thinking", "analysis", "reasoning_content", "redacted_reasoning",
  "tool_call", "tool_calls", "tool_use", "tool_result", "function_call",
  "secret", "secrets", "credential", "encrypted", "signature",
]);

/** 是否为「显式声明的块」（带字符串 type）——是块就只按白名单取，绝不递归绕过 */
function isTypedBlock(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && typeof (value as Record<string, unknown>).type === "string";
}

/** 只从公开文本块取正文；非公开 / 未知块类型一律 undefined（不退回其它键） */
function blockText(block: unknown): string | undefined {
  if (!block || typeof block !== "object" || Array.isArray(block)) return undefined;
  const rec = block as Record<string, unknown>;
  const kind = typeof rec.type === "string" ? rec.type : undefined;
  if (kind !== undefined) {
    // 显式块：只有 text / output_text 的 text 是公开正文；其它类型（含 reasoning:text）一律不取
    return TEXT_BLOCK_TYPES.has(kind) && typeof rec.text === "string" ? rec.text : undefined;
  }
  // 无 type 的裸文本：text 是字符串且不是容器（有 content 说明交给递归）
  return typeof rec.text === "string" && rec.content === undefined ? rec.text : undefined;
}

/**
 * 宽松取可见文本（最小字段提取，返回内容原样）：
 * 字符串直取；数组按块取 text（非公开块直接丢弃，**不递归**）；对象按 content/message/output/detail/error/reason 递归。
 * 显式块类型只走白名单：私有推理 / 工具调用 / 密钥块既不取 text，也不导航其内部键；
 * 未知结构绝不被 stringify 成公开文本。只做结构导航，不做空白折叠、不截断、不改换行。
 */
function textOf(value: unknown, depth = 0): string | undefined {
  if (typeof value === "string") return value;
  if (depth > 4) return undefined;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === "string") {
        if (item.trim().length > 0) parts.push(item);
        continue;
      }
      const direct = blockText(item);
      if (direct !== undefined) {
        if (direct.trim().length > 0) parts.push(direct);
        continue;
      }
      // 显式块被拒（reasoning / tool_call / secret…）→ 丢弃，绝不递归进它的 content 绕过过滤
      if (isTypedBlock(item)) continue;
      const nested = textOf(item, depth + 1);
      if (nested !== undefined && nested.trim().length > 0) parts.push(nested);
    }
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const rec = value as Record<string, unknown>;
  const kind = typeof rec.type === "string" ? rec.type : undefined;
  if (kind !== undefined && !TEXT_BLOCK_TYPES.has(kind)) {
    // 私有推理 / 工具调用 / 密钥：整棵子树不可见
    if (PRIVATE_BLOCK_TYPES.has(kind) || kind.startsWith("tool")) return undefined;
    // 其它显式类型（message / content / error 等宿主容器形状）继续按下面的固定键导航，
    // 未声明的字段一律不导出。
  }
  if (kind !== undefined && TEXT_BLOCK_TYPES.has(kind)) {
    return typeof rec.text === "string" ? rec.text : undefined;
  }
  for (const key of ["text", "content", "message", "output", "detail", "error", "reason"]) {
    const inner = rec[key];
    if (inner === undefined || inner === null) continue;
    const text = textOf(inner, depth + 1);
    if (text !== undefined && text.trim().length > 0) return text;
  }
  return undefined;
}

/**
 * 从会话事件里取「最后一条用户可见的终止原因/正文」。
 *
 * **两遍扫描**（都只在最后 `windowEvents` 条事件内，绝不读全历史）：
 *   第一遍：终止原因优先——`error` 事件、非 completed 的 `turn/end`（带 message/detail）。
 *           末尾的 terminal error（如 `Concurrency limit exceeded…`）必须胜过更早的 assistant 正文，
 *           否则「旧 assistant 片段」会遮掉真正让子会话停下的原因。
 *   第二遍：没有终止原因时，取最后一条 `assistant/*` 正文（text / output_text 块）。
 *   `tool/*` 两遍都跳过（工具成功提示不是终止原因）。
 * 返回内容原样（不折叠、不截断、不改换行）。
 */
export function extractLastVisibleText(events: unknown, windowEvents = FAILURE_EVENT_WINDOW): string | undefined {
  if (!Array.isArray(events) || events.length === 0) return undefined;
  const start = windowEvents > 0 && events.length > windowEvents ? events.length - windowEvents : 0;

  // ① 终止原因（error / 非 completed 的 turn/end）优先于任何更早的 assistant 正文
  for (let i = events.length - 1; i >= start; i--) {
    const event = events[i] as any;
    const type = typeof event?.type === "string" ? event.type : "";
    if (type.length === 0) continue;
    if (type.startsWith("tool/")) continue;
    const data = event?.data && typeof event.data === "object" ? event.data : {};
    if (type.includes("error")) {
      const text = textOf(data?.message) ?? textOf(data?.error) ?? textOf(data?.detail) ?? textOf(data);
      if (text !== undefined && text.trim().length > 0) return text;
      continue;
    }
    if (type === "turn/end") {
      const reason = data?.reason;
      const kind = typeof reason === "string" ? reason : reason?.kind;
      if (kind === undefined || kind === "completed") continue;
      const text = textOf(reason?.message) ?? textOf(reason?.detail) ?? textOf(reason?.error);
      if (text !== undefined && text.trim().length > 0) return text;
      continue;
    }
  }

  // ② 没有终止原因 → 最后一条 assistant 正文
  for (let i = events.length - 1; i >= start; i--) {
    const event = events[i] as any;
    const type = typeof event?.type === "string" ? event.type : "";
    if (type.length === 0 || type.startsWith("tool/")) continue;
    if (!type.startsWith("assistant/")) continue;
    const data = event?.data && typeof event.data === "object" ? event.data : {};
    const text = textOf(data?.message) ?? textOf(data?.output) ?? textOf(data?.content) ?? textOf(data?.text);
    if (text !== undefined && text.trim().length > 0) return text;
  }
  return undefined;
}

/** 兜底文案（两者均空时才用）：明确说明未取得最后内容，不伪造原因 */
export function failureFallbackText(childSessionId?: string): string {
  const id = typeof childSessionId === "string" && childSessionId.length > 0 ? childSessionId : "未知";
  return "子会话异常结束，未取得最后内容（会话ID " + id + "）";
}

/**
 * 中止出口的兜底文案：仅在「stopReason=aborted 且没有任何可回传原文」时使用。
 *
 * 为什么不复用 failureFallbackText：父轮 abort 驱动 run.result 以 aborted 结算时，
 * 子会话本来就没产出内容，把它说成「异常结束」是错误归因（用户会去查子代理为什么崩）。
 * 这里如实写明「已中止 + stopReason」，中止语义只在 cause.stopReason 里出现对用户不可见。
 */
export function failureAbortedText(childSessionId?: string): string {
  const id = typeof childSessionId === "string" && childSessionId.length > 0 ? childSessionId : "未知";
  return "delegate 已中止（stopReason=aborted）：父轮中止，子代理未回传内容（会话ID " + id + "）";
}

/**
 * 剥壳取残留错误原文：与 delegate.describeFailureDetail 同一剥壳顺序
 * （error → errorMessage → failure → message → cause），但**不单行化、不截断**（脱敏由调用方 sanitize 完成）。
 */
function unwrapRaw(value: unknown): string | undefined {
  const seen = new Set<unknown>();
  let cur: any = value;
  while (cur !== null && cur !== undefined && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    const next = cur.error ?? cur.errorMessage ?? cur.failure ?? cur.message ?? cur.cause;
    if (next === cur || next === null || next === undefined) break;
    cur = next;
  }
  if (typeof cur === "string") return cur;
  if (cur !== null && cur !== undefined && typeof cur !== "object") return String(cur);
  return undefined;
}

/** 读取竞速：读取挂死/超时按读取失败处理（不阻塞错误回传） */
async function withReadTimeout(read: Promise<unknown>, timeoutMs: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("子会话内容读取超时（" + timeoutMs + "ms）")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 失败原文的来源（调试/测试用，不替代正文） */
export type FailureRawTextSource = "output" | "diagnostic" | "error" | "session" | "fallback";

export interface FailureRawTextOptions {
  /** 结算结果里的输出块（outcome.output） */
  output?: unknown;
  /** 宿主诊断原文（outcome.diagnostic） */
  diagnostic?: unknown;
  /** 结算对象本身或残留载荷（outcome）——仅在 output/diagnostic 都空时剥壳取原文 */
  error?: unknown;
  /** 子会话 id（run.id） */
  childSessionId?: string;
  /** sessionQuery 读取通道（readSession(id, signal)）；缺失时跳过会话读取 */
  reader?: SessionFailureReader;
  /** 上游中止信号（已中止则不再读会话） */
  signal?: AbortSignal;
  /** 只扫最后多少条事件（默认 200） */
  windowEvents?: number;
  /** 正文脱敏（调用方传 delegate.maskSecrets）；不传则原文不动 */
  sanitize?: (text: string) => string;
  /** 读取墙钟上限（默认 2000ms；测试可调小） */
  readTimeoutMs?: number;
  logger?: { warn?: (message: string) => void };
}

export interface FailureRawTextResult {
  /** 交给调用方可见的原文（可能多行、可能很长） */
  text: string;
  source: FailureRawTextSource;
  childSessionId?: string;
  /** 会话读取失败原因（结构化诊断，不进正文；不覆盖已有原始错误） */
  readFailed?: string;
}

/**
 * 解析失败原文（唯一入口）。
 *
 * 有原始错误时**绝不**被读取失败覆盖；两者都没有才返回兜底说明。
 * 返回的 text 就是调用方应直接展示/抛出的文本（不加任何包装前缀）。
 */
export async function resolveFailureRawText(options: FailureRawTextOptions = {}): Promise<FailureRawTextResult> {
  const sanitize = options.sanitize;
  const clean = (raw: string | undefined): string | undefined => {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    return sanitize ? sanitize(trimmed) : trimmed;
  };
  const childSessionId = typeof options.childSessionId === "string" && options.childSessionId.length > 0
    ? options.childSessionId
    : undefined;
  const base = childSessionId === undefined ? {} : { childSessionId };
  let readFailed: string | undefined;
  const attachReadFailed = (result: FailureRawTextResult): FailureRawTextResult =>
    readFailed === undefined ? result : { ...result, readFailed };

  // ① 子会话最后公开可见事件（**最高优先**）。
  //    结算对象的 output 往往是更早的 partial（被截断的 assistant 片段），真正让子会话停下的
  //    terminal error（如 `Concurrency limit exceeded…`）只存在于会话事件里——先读会话，
  //    旧 output 不再遮住末尾原因。读取有界（事件窗口 + 墙钟上限），失败/无内容才降级到下面各顺位；
  //    读取错误只进结构化 readFailed，**绝不覆盖**诊断/错误/输出里的原载荷。
  if (options.reader !== undefined && childSessionId !== undefined && options.signal?.aborted !== true) {
    try {
      const read = await withReadTimeout(
        options.reader.readSession(childSessionId, options.signal),
        options.readTimeoutMs ?? FAILURE_READ_TIMEOUT_MS,
      );
      const text = clean(extractLastVisibleText((read as any)?.events, options.windowEvents ?? FAILURE_EVENT_WINDOW));
      if (text !== undefined) return { text, source: "session", childSessionId };
    } catch (error) {
      readFailed = String((error as any)?.message ?? error);
      options.logger?.warn?.("[cohub failure] 子会话最后内容读取失败（保留原始错误，不覆盖）：" + readFailed);
    }
  }

  // ② 宿主诊断原文
  const fromDiagnostic = clean(typeof options.diagnostic === "string" ? options.diagnostic : undefined);
  if (fromDiagnostic !== undefined) {
    return attachReadFailed({ text: fromDiagnostic, source: "diagnostic", ...base });
  }

  // ③ 结算对象上的残留错误载荷（stopReason="error" 归一后的另一来源）
  const fromError = clean(unwrapRaw(options.error));
  if (fromError !== undefined) return attachReadFailed({ text: fromError, source: "error", ...base });

  // ④ 结算输出块（**最低优先的原文**：可能是过期/截断的旧 partial）
  const fromOutput = clean(contentText(options.output));
  if (fromOutput !== undefined) return attachReadFailed({ text: fromOutput, source: "output", ...base });

  // ⑤ 全无 → 兜底说明（读取失败只作结构化字段，不进正文）
  return {
    text: failureFallbackText(childSessionId),
    source: "fallback",
    ...base,
    ...(readFailed === undefined ? {} : { readFailed }),
  };
}
