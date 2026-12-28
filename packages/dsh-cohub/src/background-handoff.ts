// dsh-cohub/src/background-handoff.ts
//
// 任务 #1「交接框架与私有投递」：超时、stall 致命档与**主动取消后台任务**（job_kill / delegate_control cancel）
// 在 hub 可用、已有 childId 且交接指令确认送达时，都**先向子代理要交接，保存后再停**：
//   - 超时 / stall：交接后走 suspendHandoff 挂起，保留可续接性等待主代理裁决；
//   - 主动取消（reason: "cancel"）：明确要停，交接窗口结束或收齐五项后走 closeHandoff 收口（**不挂起**），
//     推终态现场摘要后再 abort / dispose 子代理，任务终态仍为 cancelled（正常完成先赢除外）；
//   - 父轮 abort / owner 释放 / 启动失败清理等 teardown，以及 hub 不可用、无 childId、交接投递失败等异常路径，
//     仍保持**立即停止**，不进入交接等待。
//
// 一条停机流程（所有入口共用；本模块只提供框架，入口接入由后续任务完成）：
//   1. requestHandoff(input)   登记交接请求（先存）→ 向绑定的在跑子会话发一次带交接号的指令
//                              （五项：已完成工作、当前步骤、剩余事项、文件与命令现场、后续建议）；
//                              sendMessage 成功返回（deliveredAt）或最后一次有效交接进展起，开始无响应窗口计时；
//   2. observeSessionEvent / reportHandoffReply / collectScene
//                              优先用已挂载的 session/event 观察器增量缓存（零 IO）；缓存为空时兜底
//                              readSession 并套 2s 超时 race。**读失败/为空、投递失败、无权限、无 childId
//                              都不构成「无响应」证据**；
//   3. tick() / isUnresponsive 无响应窗口（默认 10 秒）到期判定；重复回调不延长窗口，仍在回应就重置；
//   4. suspendHandoff(id)     报告已保存后，调用宿主 interrupt（保留 keepInbox:true、不 dispose、不整任务 abort）
//                              确认本轮已停 → 进入挂起（保留 Activation 与可续接性）；已自行结束本轮的无需再中断；
//   5. closeHandoff(id)       仅当确认持续无响应（或主代理明确裁决最终停止 force:true）才强停；
//                              强停前先固化 reportMissing / 时间 / 证据 / 原因；停止未确认时停在 closing；
//   6. resumeHandoff(id) → activateHandoff(id)  主代理裁决继续后：suspended → resuming → active。
//
// 私有阶段标记（active → reporting → suspended → resuming → active；停止方向 closing → closed）只记在
// 本模块的包内台账里，**不改** native-capabilities.ts 的冻结 v1 状态机/事件/终态集合/拒绝码。
//
// 私有通知：hub.subscribe(listener) 收到事件；handoffEventToNoticeInput(event) 产出通知入账字段，
// 交给 background-notice.ts 的 createBackgroundHandoffNotifier（按任务|轮次|交接号|阶段去重、先存后发），
// 最终由 deliverBackgroundHandoffNotice(ctx, notice) 投递到任务真实 owner 的私有 inbox。
// 摘要生成器 buildHandoffSummary(record, { maxBytes }) 默认 4096 UTF-8 字节，逐项留位截断并标注；
// 终态通道用 TERMINAL_HANDOFF_SUMMARY_BYTES（1800，约 1.8KB）。

import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { resolveSessionReader } from "./delegate-failure.ts";
import {
  clipUtf8Bytes,
  formatBackgroundHandoffNotice,
  utf8ByteLength,
  type BackgroundHandoffNotice,
  type BackgroundHandoffNoticeInput,
  type BackgroundHandoffNoticeStage,
} from "./background-notice.ts";

/** 交接协调器的服务名（ctx.provide / ctx.inject 用）。 */
export const COHUB_BACKGROUND_HANDOFF_SERVICE = "cohubBackgroundHandoff";

/** 无响应窗口默认值：自 sendMessage 成功返回或最后一次有效交接进展起算 10 秒。 */
export const DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS = 10_000;
/** 摘要默认字节预算（UTF-8，含头尾的私有通知正文）。 */
export const DEFAULT_HANDOFF_SUMMARY_BYTES = 4096;
/** 终态通道（宿主 job 完成通知正文上限 2048 字节，含头）用的摘要预算：约 1.8KB。 */
export const TERMINAL_HANDOFF_SUMMARY_BYTES = 1800;
/** 兜底 readSession 的等待超时（仅放弃等待，不取消底层读取）。 */
export const HANDOFF_READ_TIMEOUT_MS = 2_000;
/** 下发交接指令的等待超时：超时按「送达不明（unknown）」处理，不重发。 */
export const HANDOFF_DELIVERY_TIMEOUT_MS = 3_000;
/** 包内交接台账容量上限（满时淘汰最旧的已关闭记录，其次最旧记录）。 */
export const DEFAULT_MAX_HANDOFF_RECORDS = 256;

/** 等待主代理裁决的墙钟预算默认值：取证（≤10s，含 3s 投递、2s 读取）与等待裁决合计一个原墙钟预算。 */
export const DEFAULT_VERDICT_BUDGET_MS = 600_000;
/** 主代理可给的四类裁决（走 delegate_control steer 现有动作的可选参数；不是新 action/state/终态）。 */
export const HANDOFF_VERDICTS = Object.freeze(["continue", "redirect", "guide", "stop"] as const);
export type HandoffVerdict = (typeof HANDOFF_VERDICTS)[number];
/** 裁决文本（redirect 的新目标及验收条件 / guide 的指导语）最大字符数。 */
export const HANDOFF_VERDICT_TEXT_MAX_CHARS = 2000;
/** 挂起时固化的有界现场摘要字节预算（脱敏；stop 后仍保留现场）。 */
export const HANDOFF_PARTIAL_SUMMARY_BYTES = 1800;

// ── 挂起 run 的释放登记（包内私有；不进任何事件 / 快照） ──────────────────────────────
// 挂起期间保留子会话（Activation / inbox）是设计意图（便于续接）；但到期收口 / stop 裁决 /
// 重派 bindTakeover 成功后必须释放对应 run（dispose），否则每次挂起泄漏一个 Activation / inbox。
// 触发点：scheduleVerdictExpiryGuard（到期）、background-tasks steerVerdictInner（stop 裁决）、
// delegate_batch 接手绑定成功（bindTakeover）。
const suspendedRunReleases = new Map<string, () => void | Promise<void>>();

export function registerSuspendedRunRelease(handoffId: string, release: () => void | Promise<void>): void {
  if (typeof handoffId !== "string" || handoffId.length === 0 || typeof release !== "function") return;
  suspendedRunReleases.set(handoffId, release);
}

export function releaseSuspendedRun(handoffId: string, _reason: string): void {
  const release = suspendedRunReleases.get(handoffId);
  if (release === undefined) return;
  suspendedRunReleases.delete(handoffId);
  try {
    void Promise.resolve(release()).catch(() => { /* 释放失败不产生无主拒绝 */ });
  } catch { /* 已释放 */ }
}

/**
 * park（S1 可复用窗口）：把挂起 run 的**释放句柄取走交给调用方保管**，本模块不再持有。
 *
 * 与 releaseSuspendedRun 的区别只有一点：**不调用** release（不 dispose 子代理句柄），只解除本模块的
 * 登记所有权，让任务层在可复用窗口（默认 10 分钟）内保留 Activation / inbox 供内部 resume 唤醒原会话；
 * 窗口到期 / 任务淘汰 / 会话释放 / dispose 时由保管方用这个句柄释放一次。
 *
 * 取不到句柄返回 undefined（该交接从未登记释放、或已被 releaseSuspendedRun 释放过）：
 * 此时现场已不可复用，调用方必须退回原语义（不 park，直接按已释放处理），不得假装可复用。
 * 取走之后 releaseSuspendedRun 对同一 handoffId 变成 no-op（幂等，不会二次 dispose）。
 */
export function detachSuspendedRunRelease(handoffId: string): (() => void | Promise<void>) | undefined {
  if (typeof handoffId !== "string" || handoffId.length === 0) return undefined;
  const release = suspendedRunReleases.get(handoffId);
  if (release === undefined) return undefined;
  suspendedRunReleases.delete(handoffId);
  return release;
}

/** 该交接是否仍持有未释放的 run 句柄（park 前置校验：没有句柄就没有可复用的现场）。 */
export function hasSuspendedRunRelease(handoffId: string): boolean {
  if (typeof handoffId !== "string" || handoffId.length === 0) return false;
  return suspendedRunReleases.has(handoffId);
}

export type HandoffVerdictNormalization =
  | { readonly ok: true; readonly verdict: HandoffVerdict; readonly verdictText?: string }
  | { readonly ok: false; readonly reason: string };

/**
 * 规范化裁决参数：continue/stop 必须省略 verdictText（空串/纯空白视作省略）；
 * redirect/guide 必须有非空 verdictText（脱敏后写入回执与记录）。纯函数，不写任何状态。
 */
export function normalizeHandoffVerdict(verdict: unknown, verdictText?: unknown): HandoffVerdictNormalization {
  if (typeof verdict !== "string" || !(HANDOFF_VERDICTS as readonly string[]).includes(verdict)) {
    return { ok: false, reason: "verdict 必须是 continue / redirect / guide / stop 之一" };
  }
  const kind = verdict as HandoffVerdict;
  let raw: string | undefined;
  if (verdictText !== undefined && verdictText !== null) {
    if (typeof verdictText !== "string") return { ok: false, reason: "verdictText 必须是字符串" };
    raw = verdictText.trim();
  }
  if (kind === "redirect" || kind === "guide") {
    if (raw === undefined || raw.length === 0) {
      return { ok: false, reason: kind + " 裁决必须提供非空 verdictText（" + (kind === "redirect" ? "明确新目标及验收条件" : "指导语") + "）" };
    }
    const clean = sanitizeHandoffField(raw, HANDOFF_VERDICT_TEXT_MAX_CHARS);
    if (clean.length === 0) return { ok: false, reason: kind + " 裁决的 verdictText 脱敏后为空" };
    return { ok: true, verdict: kind, verdictText: clean };
  }
  if (raw !== undefined && raw.length > 0) {
    return { ok: false, reason: kind + " 裁决不接受 verdictText，请省略该参数" };
  }
  return { ok: true, verdict: kind };
}

// ── 私有阶段（包内台账，不改冻结 v1 状态机） ────────────────────────────────────────────────

export const HANDOFF_PHASES = Object.freeze(["active", "reporting", "suspended", "resuming", "closing", "closed"] as const);
export type HandoffPhase = (typeof HANDOFF_PHASES)[number];

export const HANDOFF_PHASE_TRANSITIONS: Readonly<Record<HandoffPhase, readonly HandoffPhase[]>> = Object.freeze({
  active: Object.freeze(["reporting", "closing"] as const),
  reporting: Object.freeze(["suspended", "resuming", "active", "closing"] as const),
  suspended: Object.freeze(["resuming", "closing"] as const),
  resuming: Object.freeze(["active", "suspended", "closing"] as const),
  closing: Object.freeze(["closed"] as const),
  closed: Object.freeze([] as const),
});

// ── 交接指令文本与五项解析 ────────────────────────────────────────────────────────────────

export const HANDOFF_SECTIONS = Object.freeze(["done", "current", "remaining", "scene", "next"] as const);
export type HandoffSection = (typeof HANDOFF_SECTIONS)[number];

export const HANDOFF_SECTION_LABELS: Readonly<Record<HandoffSection, string>> = Object.freeze({
  done: "已完成工作",
  current: "当前步骤",
  remaining: "剩余事项",
  scene: "文件与命令现场",
  next: "后续建议",
});

/** 生成下发给子代理的交接指令（带交接号；要求简短、只要事实、不重跑、不继续原工作）。 */
export function formatHandoffInstruction(input: { handoffId: string; reason?: string; round?: number }): string {
  const handoffId = String(input.handoffId ?? "");
  const reason = typeof input.reason === "string" && input.reason.length > 0 ? input.reason : "unknown";
  return [
    "【cohub 交接请求】交接号：" + handoffId + "（原因：" + reason + "）。",
    "请立即停下新操作，不要重跑或继续原工作，也不要再修改文件；只依据已经发生的事实，用下面五项简短回报当前情况：",
    "1. 已完成工作：已经做完并核实的事（没有改动就明说“无改动”）。",
    "2. 当前步骤：最后停在哪一步、正在做什么。",
    "3. 剩余事项：还没做完的事（没有就写“无”）。",
    "4. 文件与命令现场：已写入/修改文件的相对路径与状态、已运行命令的名称/进度/退出码、未结束的命令（没有就写“无”，未知就写原因）。",
    "5. 后续建议：建议如何接手、下一步怎么走。",
    "要求：只要事实，简短直接；不要贴完整参数、文件内容、凭据或内部推理。请在回复首行原样带上交接号 " + handoffId + "，写完五项后停下等待主代理裁决。",
  ].join("\n");
}

const SECTION_ALIAS_TABLE: ReadonlyArray<{ readonly section: HandoffSection; readonly aliases: readonly string[] }> = (() => {
  const raw: Record<HandoffSection, readonly string[]> = {
    done: ["已完成工作", "已完成事项", "已完成", "完成情况", "已做工作"],
    current: ["当前步骤", "当前进度", "当前状态", "正在做", "当前"],
    remaining: ["剩余事项", "剩余工作", "剩余任务", "待办事项", "未完成事项", "未完成"],
    scene: ["文件与命令现场", "文件与命令", "文件现场", "命令现场", "现场"],
    next: ["后续建议", "接手建议", "后续步骤", "下一步建议", "下一步", "建议"],
  };
  const flat: Array<{ section: HandoffSection; alias: string }> = [];
  for (const section of HANDOFF_SECTIONS) {
    for (const alias of raw[section]) flat.push({ section, alias });
  }
  flat.sort((a, b) => b.alias.length - a.alias.length);
  const table: Array<{ section: HandoffSection; aliases: string[] }> = [];
  for (const item of flat) {
    let bucket = table.find((entry) => entry.section === item.section);
    if (bucket === undefined) {
      bucket = { section: item.section, aliases: [] };
      table.push(bucket);
    }
    bucket.aliases.push(item.alias);
  }
  return table;
})();

function matchSectionHeading(line: string): { section: HandoffSection; rest: string } | undefined {
  let s = line.trim();
  if (s.length === 0) return undefined;
  for (let i = 0; i < 5; i += 1) {
    const before = s;
    s = s.replace(/^(?:[-*+•·]|\d+[.、)）]|[（(]\d+[)）]|[一二三四五][、.．)）]|#{1,6})\s*/, "");
    s = s.replace(/^[*_`~【\[（(]+\s*/, "");
    if (s === before) break;
  }
  for (const { section, aliases } of SECTION_ALIAS_TABLE) {
    for (const alias of aliases) {
      if (!s.startsWith(alias)) continue;
      let rest = s.slice(alias.length);
      rest = rest.replace(/^[*_`~】\]）)]+/, "").trim();
      rest = rest.replace(/^[:：\-—]\s*/, "").trim();
      return { section, rest };
    }
  }
  return undefined;
}

export type HandoffReportSource = "session-event" | "read-session" | "explicit";

/** 子代理的公开交接回复（五项；缺项列在 missing，complete=五项齐全）。 */
export interface HandoffReport {
  readonly handoffId: string;
  readonly done?: string;
  readonly current?: string;
  readonly remaining?: string;
  readonly scene?: string;
  readonly next?: string;
  readonly missing: readonly HandoffSection[];
  readonly complete: boolean;
  readonly receivedAt: number;
  readonly source: HandoffReportSource;
  readonly textBytes: number;
}

/** 解析子代理的公开回复文本为五项交接（只读 `type==='text'` 的公开正文；各字段先脱敏再截断）。 */
export function parseHandoffReply(
  text: string,
  handoffId: string,
  receivedAt: number,
  source: HandoffReportSource = "explicit",
): HandoffReport {
  const clean = String(text ?? "").replace(/\r\n?/g, "\n");
  const buffers: Partial<Record<HandoffSection, string[]>> = {};
  let current: HandoffSection | undefined;
  for (const rawLine of clean.split("\n")) {
    const heading = matchSectionHeading(rawLine);
    if (heading !== undefined) {
      if (buffers[heading.section] === undefined) {
        buffers[heading.section] = heading.rest.length > 0 ? [heading.rest] : [];
        current = heading.section;
      } else {
        current = undefined; // 重复标题：忽略后续重复段，避免把追问内容叠进首报
      }
      continue;
    }
    if (current !== undefined) {
      const buf = buffers[current];
      if (buf !== undefined) buf.push(rawLine);
    }
  }
  const fields: Partial<Record<HandoffSection, string>> = {};
  for (const section of HANDOFF_SECTIONS) {
    const buf = buffers[section];
    if (buf === undefined) continue;
    const value = sanitizeHandoffField(buf.join("\n").trim(), HANDOFF_FIELD_MAX_CHARS);
    if (value.length > 0) fields[section] = value;
  }
  const missing = HANDOFF_SECTIONS.filter((section) => fields[section] === undefined);
  return Object.freeze({
    handoffId,
    ...fields,
    missing: Object.freeze(missing),
    complete: missing.length === 0,
    receivedAt,
    source,
    textBytes: utf8ByteLength(clean),
  });
}

// ── 脱敏与安全摘录 ────────────────────────────────────────────────────────────────────────

const HANDOFF_FIELD_MAX_CHARS = 700;

const SECRET_REDACTIONS: ReadonlyArray<{ readonly pattern: RegExp; readonly replacement: string }> = [
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: "[已脱敏私钥]" },
  { pattern: /\b(sk|pk|rk|ghp|gho|ghu|ghs|ghr|xox[baprs])[-_A-Za-z0-9]{8,}\b/g, replacement: "[已脱敏凭据]" },
  { pattern: /\b(AKIA|ASIA)[0-9A-Z]{12,}\b/g, replacement: "[已脱敏凭据]" },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, replacement: "Bearer [已脱敏]" },
  { pattern: /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, replacement: "$1[已脱敏]@" },
  { pattern: /\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|token|secret|password|passwd|pwd|authorization|cookie|private[_-]?key)\b\s*[:=：]\s*["']?[^\s"',;]{3,}["']?/gi, replacement: "$1=[已脱敏]" },
  { pattern: /(--?(?:password|passwd|pwd|token|secret|api[-_]?key|access[-_]?token|auth[-_]?token|authorization|cookie|credential)\s+)(?:"[^"]*"|'[^']*'|\S+)/gi, replacement: "$1[已脱敏]" },
  { pattern: /(\s-u\s+)([^\s:@]+):([^\s@]+)/g, replacement: "$1[已脱敏]" },
  // JWT（eyJ… 三段 base64url）：整段脱敏，先于通用 base64 长串规则
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replacement: "[已脱敏凭据]" },
  // 独立 base64 长串（≥40 字符且同时含大写与数字，避免误伤普通英文/路径）；宁可多脱敏也不外泄
  { pattern: /(?<![A-Za-z0-9+/=])(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[0-9])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])/g, replacement: "[已脱敏凭据]" },
  // 环境变量赋值：大小写标识符都认（export mytoken=… / MY_SECRET=… 均脱敏）
  { pattern: /\b(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*)\s*=\s*[^\s]+/gi, replacement: "$1=[已脱敏]" },
];

/** 脱敏：去掉凭据/密钥/URL 内嵌口令与带敏感名的环境变量赋值（摘要与通知的唯一出口）。 */
export function sanitizeHandoffText(text: string): string {
  let out = String(text ?? "");
  // 内部推理标签不属于公开正文：整段剔除
  out = out.replace(/<(think|thinking|reasoning|analysis)>[\s\S]*?<\/\1>/gi, "[内部推理已省略]");
  // 绝对路径降级为 `…/末段`：摘要只保留相对路径，不暴露宿主机目录结构
  out = out.replace(/\b[A-Za-z]:[\\/][^\s，；;、,）)"'<>|]+/g, (match) => {
    const base = match.replace(/\\/g, "/").split("/").filter((part) => part.length > 0).pop() ?? "";
    return base.length > 0 ? "…/" + base : "[路径已省略]";
  });
  // UNC 路径（\\host\share\…）：只留末段，不暴露主机名/共享名
  out = out.replace(/\\\\[^\s\\/，；;、,）)"'<>|]+\\[^\s，；;、,）)"'<>|]+/g, (match) => {
    const base = match.replace(/\\/g, "/").split("/").filter((part) => part.length > 0).pop() ?? "";
    return base.length > 0 ? "…/" + base : "[路径已省略]";
  });
  out = out.replace(/(^|[\s(（"'=：:])(\/(?:home|Users|root|tmp|var|etc|opt|mnt|private|workspace)\/[^\s，；;、,）)"'<>|]+)/g, (_match, lead: string, p: string) => {
    const base = p.split("/").filter((part) => part.length > 0).pop() ?? "";
    return lead + (base.length > 0 ? "…/" + base : "[路径已省略]");
  });
  for (const rule of SECRET_REDACTIONS) {
    out = out.replace(rule.pattern, rule.replacement);
  }
  return out;
}

/** 脱敏 + 压缩空行 + 截断（用于单个交接字段）；超长截断带标注。 */
export function sanitizeHandoffField(text: string, maxChars = HANDOFF_FIELD_MAX_CHARS): string {
  let out = sanitizeHandoffText(text);
  out = out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (out.length > maxChars) out = out.slice(0, Math.max(0, maxChars - 1)) + "…";
  return out;
}

/** 单段公开正文摘录上限（字符）：约 900 字节（中文 3B/字），只够最近结论，装不下文件正文片段。 */
export const HANDOFF_EXCERPT_MAX_CHARS = 300;

/**
 * 公开正文摘录：脱敏 → 压成单段 → 超过上限截断并**显式标注** `…（已截断）`。
 * 不试图识别/删除子代理贴出的文件内容（不可靠且会毁掉摘要可用性），只做长度上限。
 */
export function sanitizeHandoffExcerpt(text: string, maxChars = HANDOFF_EXCERPT_MAX_CHARS): string {
  let out = sanitizeHandoffText(text).replace(/\s+/g, " ").trim();
  if (out.length > maxChars) out = out.slice(0, Math.max(0, maxChars)) + "…（已截断）";
  return out;
}

function safeShort(text: string, maxChars: number): string {
  const clean = sanitizeHandoffText(text).replace(/\s+/g, " ").trim();
  return clean.length > maxChars ? clean.slice(0, Math.max(0, maxChars - 1)) + "…" : clean;
}

function sanitizeToolName(name: string): string {
  const clean = String(name ?? "").replace(/[^A-Za-z0-9._:/-]/g, "").slice(0, 48);
  return clean.length > 0 ? clean : "unknown";
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message.length > 0 ? error.message : error.name;
  if (typeof error === "string") return error;
  try { return JSON.stringify(error); } catch { return String(error); }
}

/** 文件路径归一化：只保留相对路径与末段（绝对路径/含 .. 降级为 `…/末段`，不暴露宿主机目录）。 */
export function normalizeHandoffPath(raw: string): string | undefined {
  let p = String(raw ?? "").trim().replace(/^["'`]+|["'`]+$/g, "").replace(/\\/g, "/");
  if (p.length === 0) return undefined;
  p = p.replace(/^file:\/\//i, "");
  if (/^[A-Za-z]:\//.test(p) || p.startsWith("/")) {
    const parts = p.split("/").filter((part) => part.length > 0 && !/^[A-Za-z]:$/.test(part));
    if (parts.length === 0) return undefined;
    const base = parts[parts.length - 1]!;
    return ("…/" + base).slice(-120);
  }
  p = p.replace(/^\.\//, "");
  const parts = p.split("/").filter((part) => part.length > 0 && part !== ".");
  if (parts.length === 0) return undefined;
  if (parts.includes("..")) return ("…/" + parts[parts.length - 1]!).slice(-120);
  const joined = parts.length > 4 ? "…/" + parts.slice(-3).join("/") : parts.join("/");
  return joined.length > 120 ? "…/" + joined.slice(-116) : joined;
}

function classifyTool(rawName: string): "write" | "command" | "other" {
  const lower = String(rawName ?? "").toLowerCase().trim();
  const last = lower.split(/[.:/]/).pop() ?? lower;
  const COMMANDS = new Set([
    "bash", "bash_command", "shell", "shell_command", "sh", "zsh", "exec", "execute", "execute_command",
    "run_command", "run_shell_command", "run", "command", "terminal", "pwsh", "powershell", "cmd",
    "process", "spawn", "start_process", "terminal_execute",
  ]);
  const WRITES = new Set([
    "write", "write_file", "writefile", "write_to_file", "create_file", "createfile", "file_write",
    "edit", "edit_file", "editfile", "multi_edit", "multiedit", "str_replace", "str_replace_editor",
    "replace", "replace_in_file", "apply_patch", "applypatch", "patch", "notebook_edit", "file_edit",
    "delete_file", "deletefile", "move_file", "rename_file", "fs_write",
  ]);
  if (COMMANDS.has(last) || COMMANDS.has(lower)) return "command";
  if (WRITES.has(last) || WRITES.has(lower)) return "write";
  return "other";
}

function parseToolArguments(raw: unknown): Record<string, unknown> | undefined {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  if (text.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* 非 JSON（如 apply_patch 文本）：交由文本路径提取 */ }
  return undefined;
}

function extractPatchPaths(raw: string): string[] {
  const out: string[] = [];
  const re = /^\*\*\*\s*(?:Add File|Update File|Delete File|Move to|Rename to):\s*(.+?)\s*$/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const value = match[1];
    if (typeof value === "string" && value.length > 0 && !out.includes(value)) out.push(value);
  }
  return out;
}

function extractLoosePath(raw: string): string | undefined {
  const match = /["']?(?:file_path|filePath|target_file|targetFile|path|filename|file)["']?\s*[:=]\s*["']([^"'\n]+)["']/.exec(raw);
  return match?.[1];
}

function extractWritePaths(rawArguments: unknown): string[] {
  const out: string[] = [];
  const pushPath = (value: unknown): void => {
    if (typeof value !== "string") return;
    const normalized = normalizeHandoffPath(value);
    if (normalized !== undefined && !out.includes(normalized)) out.push(normalized);
  };
  const args = parseToolArguments(rawArguments);
  if (args !== undefined) {
    for (const key of ["file_path", "filePath", "target_file", "targetFile", "path", "filename", "file", "notebook_path", "absolute_path"]) {
      pushPath(args[key]);
    }
    for (const key of ["edits", "files", "paths"]) {
      const value = args[key];
      if (!Array.isArray(value)) continue;
      for (const item of value) {
        if (typeof item === "string") pushPath(item);
        else if (item !== null && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          pushPath(rec.file_path ?? rec.filePath ?? rec.path ?? rec.filename);
        }
      }
    }
  }
  if (out.length === 0 && typeof rawArguments === "string") {
    for (const p of extractPatchPaths(rawArguments)) pushPath(p);
    if (out.length === 0) pushPath(extractLoosePath(rawArguments));
  }
  return out.slice(0, 8);
}

/** 命令名提取：只取首段可执行名（跳过 `VAR=1`、`cd … &&` 之类前缀）；绝不带参数。 */
function extractCommandName(rawArguments: unknown): string {
  const args = parseToolArguments(rawArguments);
  let candidate = "";
  if (args !== undefined) {
    for (const key of ["command", "cmd", "script", "code", "input"]) {
      const value = args[key];
      if (typeof value === "string" && value.trim().length > 0) { candidate = value; break; }
    }
  }
  if (candidate.length === 0 && typeof rawArguments === "string" && parseToolArguments(rawArguments) === undefined) {
    candidate = rawArguments;
  }
  const firstLine = candidate.split(/\r?\n/)[0]?.trim() ?? "";
  const segments = firstLine.split(/&&|;|\|\|/);
  let token = "";
  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i += 1;
    while (i < tokens.length && /^(sudo|env|nohup|time|nice|command)$/i.test(tokens[i]!)) i += 1;
    const head = tokens[i] ?? "";
    if (head.length === 0) continue;
    const base = head.replace(/^["'`]+|["'`]+$/g, "").replace(/\\/g, "/").split("/").pop() ?? "";
    const cleaned = base.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40);
    if (cleaned.length === 0) continue;
    if (/^(cd|pushd|popd|export|set|source|\.)$/i.test(cleaned)) continue; // 跳过目录切换/环境设置段
    token = cleaned;
    break;
  }
  return token.length > 0 ? token : "command";
}

function parseExitCode(text: string): number | undefined {
  const match = /(?:exit\s*code|exitcode|exit\s*status|退出码|退出状态)\s*[:：=]?\s*(-?\d{1,3})/i.exec(text);
  if (match === null) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const b = block as { type?: unknown; text?: unknown };
    // 只认公开文本块；忽略 reasoning / image / file / tool_* 等
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}

function stripPrivateReasoning(text: string): string {
  return text.replace(/<(think|thinking|reasoning|analysis)>[\s\S]*?<\/\1>/gi, "");
}

function hashString(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

function safeJson(value: unknown): string {
  try { return JSON.stringify(value) ?? ""; } catch { return ""; }
}

function eventKey(event: unknown): string {
  if (event === null || typeof event !== "object") return "raw:" + String(event);
  const e = event as Record<string, unknown>;
  for (const key of ["seq", "eventSeq", "id", "eventId"]) {
    const value = e[key];
    if (typeof value === "string" && value.length > 0) return key + ":" + value;
    if (typeof value === "number" && Number.isFinite(value)) return key + ":" + String(value);
  }
  const type = typeof e.type === "string" ? e.type : "unknown";
  const time = typeof e.time === "number" ? e.time : typeof e.at === "number" ? e.at : typeof e.timestamp === "number" ? e.timestamp : 0;
  return type + ":" + String(time) + ":" + hashString(safeJson(e.data));
}

function raceWithTimeout<T>(work: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, Math.max(1, timeoutMs));
    // 不 unref：超时兜底必须真正让等待方在 timeoutMs 后落定（unref 会在事件循环无其他句柄时让进程直接退出）。
    work.then((value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }, (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

// ── 现场摘要类型 ──────────────────────────────────────────────────────────────────────────

export type HandoffDeliveryStatus = "pending" | "delivered" | "failed" | "not-attempted" | "unknown";

export interface HandoffDeliveryState {
  readonly status: HandoffDeliveryStatus;
  readonly messageId?: string;
  readonly error?: string;
  readonly at?: number;
}

export interface HandoffFileScene {
  /** 相对路径（绝对路径降级为 `…/末段`）。 */
  readonly path: string;
  readonly status: "written" | "planned" | "failed" | "unknown";
  /** 恒为 true：由写入类工具调用的 arguments 推断，**非落盘核验**。 */
  readonly inferred: true;
}

export interface HandoffCommandScene {
  /** 仅命令名（不含参数）。 */
  readonly name: string;
  readonly status: "running" | "ok" | "failed" | "unknown";
  readonly exitCode?: number;
}

export interface HandoffToolScene {
  readonly name: string;
  readonly kind: "write" | "command" | "other";
  readonly status: "running" | "ok" | "failed" | "unknown";
  readonly exitCode?: number;
}

export interface HandoffTurnEnd {
  readonly kind: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export type HandoffSceneReadStatus = "ok" | "empty" | "failed" | "unavailable" | "not-attempted";

/** 现场摘要（观察推断；与子代理自报的 HandoffReport 分开）。 */
export interface HandoffScene {
  readonly childSessionId?: string;
  readonly source: "observer" | "session-read" | "none";
  readonly readStatus: HandoffSceneReadStatus;
  readonly readError?: string;
  readonly files: readonly HandoffFileScene[];
  readonly commands: readonly HandoffCommandScene[];
  readonly recentTools: readonly HandoffToolScene[];
  readonly turnEnd?: HandoffTurnEnd;
  /** 最近一条公开正文（已脱敏、截断；不含内部推理）。 */
  readonly lastAssistantText?: string;
  readonly observedEvents: number;
  readonly updatedAt: number;
}

export interface HandoffEvidence {
  readonly windowMs: number;
  readonly timerStartedAt?: number;
  readonly deadlineAt?: number;
  readonly checkedAt: number;
  readonly deliveryStatus: HandoffDeliveryStatus;
  readonly progressCount: number;
  readonly lastProgressAt?: number;
  readonly sceneReadStatus: HandoffSceneReadStatus;
  readonly note: string;
}

export type HandoffClosedBy = "unresponsive" | "forced" | "completed";

/** 首合法裁决的认领回执（同内容重试原样返回；不随重试改写）。 */
export interface HandoffVerdictReceipt {
  readonly controlId: string;
  readonly handoffId: string;
  readonly ownerSessionId: string;
  readonly taskId?: string;
  readonly verdict: HandoffVerdict;
  readonly verdictText?: string;
  readonly claimedAt: number;
}

export type HandoffTakeoverState = "reserved" | "bound" | "released";

/** 接手预占：reserved = 某新 taskId 获批接手；bound = 新任务已创建绑定；released = 明确未创建后释放。 */
export interface HandoffTakeover {
  readonly state: HandoffTakeoverState;
  readonly newTaskId: string;
  readonly reservedAt: number;
  readonly boundAt?: number;
  readonly releasedAt?: number;
  readonly releaseReason?: string;
}

export interface HandoffVerdictInput {
  readonly handoffId: string;
  /** 只取 exec 上下文的主代理会话 id（由控制入口传入，不由模型参数决定）。 */
  readonly ownerSessionId: string;
  readonly taskId: string;
  readonly runId?: string;
  readonly verdict: HandoffVerdict | string;
  readonly verdictText?: string;
  /** 首认领的控制回执 id（同内容重试沿用原回执；缺省用 handoffId 派生）。 */
  readonly controlId?: string;
  readonly now?: number;
}

export type HandoffVerdictStatus = "claimed" | "replayed" | "conflict" | "expired" | "not-found" | "invalid-phase" | "unauthorized" | "invalid-input";

export interface HandoffVerdictResult {
  readonly ok: boolean;
  readonly status: HandoffVerdictStatus;
  readonly verdict?: HandoffVerdict;
  readonly verdictText?: string;
  readonly receipt?: HandoffVerdictReceipt;
  /** unauthorized 不返回 record（不泄露现场摘要）。 */
  readonly record?: HandoffRecord;
  readonly reason?: string;
  readonly code?: "CAPABILITY_UNAVAILABLE" | "INVALID_STATE" | "TERMINAL" | "STALE_DIRECTION" | "UNAUTHORIZED" | "NOT_FOUND" | "CONFLICT";
}

export interface HandoffTakeoverInput {
  readonly handoffId: string;
  readonly ownerSessionId: string;
  readonly newTaskId: string;
  readonly now?: number;
}

export interface HandoffTakeoverReleaseInput extends HandoffTakeoverInput {
  /** 仅当调用方明确核实新任务未创建才允许释放（false/缺省一律拒绝，无副作用）。 */
  readonly explicitNotCreated?: boolean;
  readonly reason?: string;
}

export type HandoffTakeoverStatus = "reserved" | "bound" | "released" | "replayed" | "conflict" | "not-found" | "invalid-phase" | "unauthorized" | "invalid-input";

export interface HandoffTakeoverResult {
  readonly ok: boolean;
  readonly status: HandoffTakeoverStatus;
  readonly newTaskId?: string;
  readonly record?: HandoffRecord;
  readonly reason?: string;
  readonly code?: "INVALID_STATE" | "TERMINAL" | "UNAUTHORIZED" | "NOT_FOUND" | "CONFLICT";
}

/** 一次交接请求的完整台账记录（只读快照；每次读取都返回冻结副本）。 */
export interface HandoffRecord {
  readonly handoffId: string;
  /** 去重范围键：taskId|round 或前台 owner|child|round。 */
  readonly scopeKey: string;
  readonly taskId?: string;
  readonly jobId?: string;
  readonly attempt?: number;
  readonly dispatchId?: string;
  readonly round: number;
  readonly seq: number;
  readonly ownerSessionId?: string;
  readonly skill?: string;
  readonly title?: string;
  readonly childSessionId?: string;
  readonly runId?: string;
  readonly reason: string;
  readonly phase: HandoffPhase;
  readonly createdAt: number;
  readonly requestedAt: number;
  readonly instruction?: string;
  readonly delivery: HandoffDeliveryState;
  /** 指令确认送达（sendMessage 成功返回）的时刻：无响应窗口起点。 */
  readonly deliveredAt?: number;
  readonly lastProgressAt?: number;
  readonly progressCount: number;
  /** 当前无响应窗口截止点（= 起点 + unresponsiveWindowMs）。 */
  readonly deadlineAt?: number;
  readonly unresponsive: boolean;
  readonly unresponsiveAt?: number;
  readonly report?: HandoffReport;
  readonly reportMissing: boolean;
  readonly scene: HandoffScene;
  readonly suspendedAt?: number;
  /** 是否已调用宿主 interrupt/cancel（keepInbox:true、不 dispose）。 */
  readonly interrupted: boolean;
  readonly suspendError?: string;
  readonly naturalEnd?: HandoffTurnEnd;
  readonly resumedAt?: number;
  readonly newRunId?: string;
  readonly closingAt?: number;
  readonly closedAt?: number;
  readonly closedBy?: HandoffClosedBy;
  readonly closeReason?: string;
  readonly closeError?: string;
  readonly stopConfirmed: boolean;
  readonly evidence?: HandoffEvidence;
  /** 等待主代理裁决的绝对截止时间（= requestedAt + verdictBudgetMs；到期按原 timeout 收口）。 */
  readonly expiresAt?: number;
  /** 首合法裁决（生效后不再改写；同内容重试回原回执，冲突/过期无副作用）。 */
  readonly verdict?: HandoffVerdict;
  readonly verdictText?: string;
  readonly verdictAt?: number;
  readonly verdictBy?: string;
  readonly verdictControlId?: string;
  readonly verdictReceipt?: HandoffVerdictReceipt;
  /** 挂起时固化的有界现场摘要（脱敏、≤ partialSummaryBytes；stop 后仍保留现场）。 */
  readonly partialSummary?: string;
  /** 接手预占（delegate_batch fromHandoffId 关联）：reserved → bound；明确未创建才 released。 */
  readonly takeover?: HandoffTakeover;
  readonly updatedAt: number;
}

export interface HandoffRequestInput {
  readonly taskId?: string;
  readonly jobId?: string;
  readonly attempt?: number;
  readonly dispatchId?: string;
  readonly round?: number;
  /** 前台等非 taskId 场景的去重范围键（缺省按 taskId|round 或 owner|child|round 生成）。 */
  readonly scopeKey?: string;
  readonly ownerSessionId?: string;
  readonly skill?: string;
  readonly title?: string;
  readonly childSessionId?: string;
  readonly runId?: string;
  readonly reason: string;
  /** 是否允许发起时用 readSession 兜底取现场（默认 true；已有观察器缓存时直接用缓存）。 */
  readonly readScene?: boolean;
}

export interface HandoffRequestResult {
  readonly ok: boolean;
  readonly reused: boolean;
  readonly handoffId: string;
  readonly instruction: string;
  readonly record: HandoffRecord;
  readonly error?: string;
}

export interface HandoffSuspendOptions {
  readonly reason?: string;
  /** 传 false 表示不调用 interrupt（例如子代理已自行结束本轮）。 */
  readonly interrupt?: boolean;
}

export interface HandoffSuspendResult {
  readonly ok: boolean;
  readonly reused: boolean;
  readonly reason: "suspended" | "already-suspended" | "not-found" | "invalid-phase" | "suspend-failed";
  readonly record?: HandoffRecord;
  readonly error?: string;
}

export interface HandoffResumeResult {
  readonly ok: boolean;
  readonly reason: "resuming" | "active" | "not-found" | "invalid-phase";
  readonly record?: HandoffRecord;
}

export interface HandoffCloseOptions {
  /** 仅用于主代理明确裁决停止 / 二次上限等最终停止；不是无响应判定（默认 false）。 */
  readonly force?: boolean;
  readonly reason?: string;
}

export interface HandoffCloseResult {
  readonly ok: boolean;
  readonly reused: boolean;
  readonly reason: "closed" | "already-closed" | "not-found" | "not-unresponsive" | "invalid-phase" | "close-failed";
  readonly basis?: HandoffClosedBy;
  readonly record?: HandoffRecord;
  readonly error?: string;
}

export type HandoffEventType =
  | "handoff/requested"
  | "handoff/delivered"
  | "handoff/delivery-failed"
  | "handoff/progress"
  | "handoff/reported"
  | "handoff/unresponsive"
  | "handoff/suspended"
  | "handoff/resumed"
  | "handoff/activated"
  | "handoff/closing"
  | "handoff/closed"
  | "handoff/verdict"
  | "handoff/takeover";

/** 交接生命周期事件（包内私有；与冻结的 background/* 事件族无关）。 */
export interface HandoffEvent {
  readonly type: HandoffEventType;
  readonly handoffId: string;
  readonly record: HandoffRecord;
  readonly at: number;
  readonly note?: string;
}

/** 任务绑定（真实 owner 等；lifecycle.getBackgroundTask 的只读快照结构兼容）。 */
export interface HandoffOwnerBinding {
  readonly ownerSessionId?: string;
  readonly jobId?: string;
  readonly attempt?: number;
  readonly dispatchId?: string;
  readonly childSessionId?: string;
  readonly runId?: string;
  readonly skill?: string;
  readonly title?: string;
}

export interface HandoffSendInput {
  readonly handoffId: string;
  readonly childSessionId: string;
  readonly ownerSessionId?: string;
  readonly round: number;
  readonly reason: string;
  readonly text: string;
}

export interface HandoffSuspendInput {
  readonly handoffId: string;
  readonly childSessionId: string;
  readonly ownerSessionId?: string;
  readonly reason: string;
  readonly waitMs: number;
}

export interface HandoffCloseInput {
  readonly handoffId: string;
  readonly childSessionId: string;
  readonly ownerSessionId?: string;
  readonly reason: string;
  readonly reportMissing: boolean;
  readonly basis: HandoffClosedBy;
  readonly waitMs: number;
}

export interface HandoffPorts {
  /** 下发交接指令（宿主：subagents.sendMessage；返回 messageId 或可提取 id）。 */
  readonly sendInstruction?: (input: HandoffSendInput) => Promise<unknown> | unknown;
  /** 挂起：interrupt（keepInbox:true）+ 确认本轮已停，不 dispose、不清 inbox。 */
  readonly suspend?: (input: HandoffSuspendInput) => Promise<void> | void;
  /** 关闭：仅在确认无响应或显式 force 后调用；只强停当前轮，不 dispose。 */
  readonly close?: (input: HandoffCloseInput) => Promise<void> | void;
  /** 兜底读取子会话（宿主：sessionQuery.readSession）；内部套 readTimeoutMs 的 race。 */
  readonly readSession?: (childSessionId: string) => Promise<unknown> | unknown;
}

export interface HandoffHubLogger {
  warn?: (message: string, ...args: unknown[]) => void;
}

export interface CreateHandoffHubOptions extends HandoffPorts {
  readonly unresponsiveWindowMs?: number;
  readonly readTimeoutMs?: number;
  readonly deliveryTimeoutMs?: number;
  /** 摘要字节预算（默认 4096）。 */
  readonly summaryBytes?: number;
  readonly now?: () => number;
  readonly logger?: HandoffHubLogger;
  /** 按 taskId 解析真实绑定（宿主：lifecycle.getBackgroundTask）。 */
  readonly resolveOwner?: (taskId: string) => HandoffOwnerBinding | undefined;
  readonly maxRecords?: number;
  /** 挂起/关闭时确认本轮已停的有界等待（默认 1500ms）。 */
  readonly stopConfirmTimeoutMs?: number;
  /** 等待主代理裁决的墙钟预算（默认 600000ms；与取证合计一个原墙钟预算）。 */
  readonly verdictBudgetMs?: number;
  /** 挂起时固化的有界现场摘要字节预算（默认 1800）。 */
  readonly partialSummaryBytes?: number;
}

export interface BackgroundHandoffHub {
  readonly unresponsiveWindowMs: number;
  readonly summaryBytes: number;
  readonly verdictBudgetMs: number;
  readonly partialSummaryBytes: number;
  requestHandoff(input: HandoffRequestInput): Promise<HandoffRequestResult>;
  /** 经身份校验的显式回报（例如入口从子会话公开正文里提取并核对交接号后传入）。 */
  reportHandoffReply(handoffId: string, text: string, source?: HandoffReportSource): { ok: boolean; record?: HandoffRecord; reason?: string };
  /** 喂入一条 session/event（增量观察器缓存；零 IO）。返回被更新的交接记录（如有）。 */
  observeSessionEvent(sessionId: unknown, event: unknown): HandoffRecord | undefined;
  /** 喂入一条 background/* 事件（只读元数据：绑定真实 owner / child / run）。 */
  observeBackgroundEvent(event: unknown): void;
  /** 收集现场摘要（优先观察器缓存；缓存为空时兜底 readSession + 2s race）。 */
  collectScene(handoffId: string): Promise<HandoffScene | undefined>;
  isUnresponsive(handoffId: string, at?: number): boolean;
  /** 该交接绑定的子会话是否有正在进行中（status==="running"）的工具调用：在途工作不算无响应，也不得被当成强停依据。 */
  hasInFlightWork(handoffId: string): boolean;
  /** 推进无响应判定：返回本次新判定为无响应的记录（每个交接至多一次，进展到来会重置）。 */
  tick(at?: number): HandoffRecord[];
  suspendHandoff(handoffId: string, options?: HandoffSuspendOptions): Promise<HandoffSuspendResult>;
  resumeHandoff(handoffId: string): HandoffResumeResult;
  activateHandoff(handoffId: string, options?: { runId?: string; dispatchId?: string }): HandoffResumeResult;
  closeHandoff(handoffId: string, options?: HandoffCloseOptions): Promise<HandoffCloseResult>;
  /** 原子认领主代理裁决：按 owner + 原 taskId + 旧 runId + handoffId 核对；首合法裁决生效，同内容重放原回执。 */
  claimVerdict(input: HandoffVerdictInput): HandoffVerdictResult;
  /** 接手预占：仅已认领的 continue/redirect/guide 可预占（stop 永不重派）；重放返回既有绑定。 */
  reserveTakeover(input: HandoffTakeoverInput): HandoffTakeoverResult;
  /** 绑定新 taskId（预占 → 已创建接手任务）。 */
  bindTakeover(input: HandoffTakeoverInput): HandoffTakeoverResult;
  /** 释放预占：必须明确声明新任务未创建；已绑定的不得释放。 */
  releaseTakeover(input: HandoffTakeoverReleaseInput): HandoffTakeoverResult;
  getRecord(handoffId: string): HandoffRecord | undefined;
  listRecords(): readonly HandoffRecord[];
  findOpenByChild(childSessionId: string): HandoffRecord | undefined;
  findOpenByTask(taskId: string): HandoffRecord | undefined;
  subscribe(listener: (event: HandoffEvent) => void): () => void;
  dispose(): void;
}

// ── 观察器缓存（增量，零 IO） ──────────────────────────────────────────────────────────────

const MAX_CACHED_CHILDREN = 128;
const MAX_CACHED_EVENTS_PER_CHILD = 400;
const MAX_TOOLS_PER_CHILD = 24;
const MAX_ASSISTANT_TEXTS = 8;

interface ToolEntry {
  callId?: string;
  name: string;
  kind: "write" | "command" | "other";
  status: "running" | "ok" | "failed" | "unknown";
  paths: string[];
  commandName?: string;
  exitCode?: number;
  error?: string;
  at: number;
  seq: number;
}

interface ChildObservationCache {
  readonly events: Set<string>;
  readonly tools: ToolEntry[];
  readonly toolByCallId: Map<string, ToolEntry>;
  readonly assistantTexts: string[];
  lastAssistantText?: string;
  lastTurnEnd?: HandoffTurnEnd;
  lastEventAt?: number;
  observedCount: number;
}

function createChildCache(): ChildObservationCache {
  return { events: new Set<string>(), tools: [], toolByCallId: new Map<string, ToolEntry>(), assistantTexts: [], observedCount: 0 };
}

interface IngestResult {
  readonly isNew: boolean;
  readonly kind: "tool-call" | "tool-result" | "assistant" | "turn-end" | "other";
  readonly text?: string;
  readonly turnEnd?: HandoffTurnEnd;
}

function trimTools(cache: ChildObservationCache): void {
  while (cache.tools.length > MAX_TOOLS_PER_CHILD) {
    const dropped = cache.tools.shift();
    if (dropped?.callId !== undefined) cache.toolByCallId.delete(dropped.callId);
  }
}

function ingestEvent(cache: ChildObservationCache, event: unknown, at: number): IngestResult {
  if (event === null || typeof event !== "object") return { isNew: false, kind: "other" };
  const e = event as { type?: unknown; data?: unknown };
  const key = eventKey(event);
  if (cache.events.has(key)) return { isNew: false, kind: "other" };
  cache.events.add(key);
  if (cache.events.size > MAX_CACHED_EVENTS_PER_CHILD) {
    const oldest = cache.events.values().next();
    if (oldest.done !== true) cache.events.delete(oldest.value);
  }
  cache.observedCount += 1;
  cache.lastEventAt = at;
  const type = typeof e.type === "string" ? e.type : "";
  const data = e.data !== null && typeof e.data === "object" && !Array.isArray(e.data) ? e.data as Record<string, unknown> : {};

  if (type === "tool/call") {
    const rawName = typeof data.name === "string" ? data.name : "unknown";
    const kind = classifyTool(rawName);
    const callId = typeof data.callId === "string" && data.callId.length > 0 ? data.callId : undefined;
    const rawArguments = data.arguments;
    const entry: ToolEntry = {
      ...(callId === undefined ? {} : { callId }),
      name: sanitizeToolName(rawName),
      kind,
      status: "running",
      paths: kind === "write" ? extractWritePaths(rawArguments) : [],
      ...(kind === "command" ? { commandName: extractCommandName(rawArguments) } : {}),
      at,
      seq: cache.observedCount,
    };
    cache.tools.push(entry);
    if (callId !== undefined) cache.toolByCallId.set(callId, entry);
    trimTools(cache);
    return { isNew: true, kind: "tool-call" };
  }

  if (type === "tool/result") {
    const message = data.message !== null && typeof data.message === "object" && !Array.isArray(data.message) ? data.message as Record<string, unknown> : {};
    // 注意：result 的关联键是 data.message.toolCallId（不是 callId）；callId 仅作旧形状兜底。
    const toolCallId = typeof message.toolCallId === "string" && message.toolCallId.length > 0
      ? message.toolCallId
      : typeof data.toolCallId === "string" && data.toolCallId.length > 0
        ? data.toolCallId
        : typeof data.callId === "string" && data.callId.length > 0 ? data.callId : undefined;
    const error = data.error !== null && typeof data.error === "object" && !Array.isArray(data.error) ? data.error as Record<string, unknown> : undefined;
    const isError = message.isError === true || error !== undefined;
    const text = extractTextBlocks(message.content).slice(0, 4000);
    const entry = toolCallId === undefined ? undefined : cache.toolByCallId.get(toolCallId);
    if (entry !== undefined) {
      entry.status = isError ? "failed" : "ok";
      if (entry.kind === "command") {
        const exitCode = parseExitCode(text);
        if (exitCode !== undefined) entry.exitCode = exitCode;
      }
      if (error !== undefined) {
        const code = error.code ?? error.name ?? error.reason ?? "error";
        entry.error = sanitizeToolName(String(code));
      }
    }
    return { isNew: true, kind: "tool-result" };
  }

  if (type === "assistant/message") {
    const message = data.message !== null && typeof data.message === "object" && !Array.isArray(data.message) ? data.message as Record<string, unknown> : {};
    const text = stripPrivateReasoning(extractTextBlocks(message.content)).trim();
    if (text.length > 0) {
      cache.lastAssistantText = text.length > 2000 ? text.slice(0, 2000) : text;
      cache.assistantTexts.push(text.length > 8000 ? text.slice(0, 8000) : text);
      if (cache.assistantTexts.length > MAX_ASSISTANT_TEXTS) cache.assistantTexts.shift();
      return { isNew: true, kind: "assistant", text };
    }
    return { isNew: true, kind: "assistant", text: "" };
  }

  if (type === "turn/end") {
    const reason = data.reason !== null && typeof data.reason === "object" && !Array.isArray(data.reason) ? data.reason as Record<string, unknown> : {};
    const kind = typeof reason.kind === "string" ? reason.kind : "unknown";
    const err = reason.error !== null && typeof reason.error === "object" && !Array.isArray(reason.error) ? reason.error as Record<string, unknown> : undefined;
    const codeValue = err === undefined ? undefined : (err.code ?? err.status);
    const turnEnd: HandoffTurnEnd = {
      kind,
      ...(codeValue === undefined ? {} : { errorCode: sanitizeToolName(String(codeValue)) }),
      ...(err?.message === undefined ? {} : { errorMessage: safeShort(String(err.message), 160) }),
    };
    cache.lastTurnEnd = turnEnd;
    return { isNew: true, kind: "turn-end", turnEnd };
  }

  return { isNew: true, kind: "other" };
}

function emptyScene(at: number, readStatus: HandoffSceneReadStatus, readError?: string, childSessionId?: string): HandoffScene {
  return Object.freeze({
    ...(childSessionId === undefined ? {} : { childSessionId }),
    source: "none" as const,
    readStatus,
    ...(readError === undefined ? {} : { readError }),
    files: Object.freeze([] as HandoffFileScene[]),
    commands: Object.freeze([] as HandoffCommandScene[]),
    recentTools: Object.freeze([] as HandoffToolScene[]),
    observedEvents: 0,
    updatedAt: at,
  });
}

function sceneFromCache(
  childSessionId: string,
  cache: ChildObservationCache,
  source: "observer" | "session-read",
  at: number,
): HandoffScene {
  const files: HandoffFileScene[] = [];
  const seenFiles = new Set<string>();
  const commands: HandoffCommandScene[] = [];
  const recentTools: HandoffToolScene[] = [];
  for (let i = cache.tools.length - 1; i >= 0; i -= 1) {
    const tool = cache.tools[i];
    if (tool === undefined) continue;
    if (recentTools.length < 3) {
      recentTools.push(Object.freeze({
        name: tool.name,
        kind: tool.kind,
        status: tool.status,
        ...(tool.exitCode === undefined ? {} : { exitCode: tool.exitCode }),
      }));
    }
    if (tool.kind === "write") {
      const status: HandoffFileScene["status"] = tool.status === "ok"
        ? "written"
        : tool.status === "failed"
          ? "failed"
          : tool.status === "running" ? "planned" : "unknown";
      for (const path of tool.paths) {
        if (seenFiles.has(path)) continue;
        seenFiles.add(path);
        if (files.length < 8) files.push(Object.freeze({ path, status, inferred: true as const }));
      }
    } else if (tool.kind === "command") {
      if (commands.length < 6) {
        commands.push(Object.freeze({
          name: tool.commandName ?? tool.name,
          status: tool.status,
          ...(tool.exitCode === undefined ? {} : { exitCode: tool.exitCode }),
        }));
      }
    }
  }
  return Object.freeze({
    childSessionId,
    source,
    readStatus: "ok" as const,
    files: Object.freeze(files),
    commands: Object.freeze(commands),
    recentTools: Object.freeze(recentTools),
    ...(cache.lastTurnEnd === undefined ? {} : { turnEnd: Object.freeze({ ...cache.lastTurnEnd }) }),
    ...(cache.lastAssistantText === undefined ? {} : { lastAssistantText: sanitizeHandoffExcerpt(cache.lastAssistantText) }),
    observedEvents: cache.observedCount,
    updatedAt: at,
  });
}

function extractSessionEvents(read: unknown): unknown[] {
  if (Array.isArray(read)) return read;
  if (read !== null && typeof read === "object") {
    const events = (read as { events?: unknown }).events;
    if (Array.isArray(events)) return events;
    const session = (read as { session?: { events?: unknown } }).session;
    if (session !== undefined && session !== null && Array.isArray(session.events)) return session.events;
  }
  return [];
}

function extractMessageId(returned: unknown): string | undefined {
  if (typeof returned === "string" && returned.length > 0) return returned;
  if (returned !== null && typeof returned === "object") {
    const rec = returned as { id?: unknown; messageId?: unknown; inboxId?: unknown };
    for (const value of [rec.id, rec.messageId, rec.inboxId]) {
      if (typeof value === "string" && value.length > 0) return value;
    }
  }
  return undefined;
}

// ── 协调器 ────────────────────────────────────────────────────────────────────────────────

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type MutableHandoffRecord = Mutable<HandoffRecord>;

function resolvePositive(value: unknown, fallback: number, min = 1): number {
  return typeof value === "number" && Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
}

/**
 * 创建交接协调器（任务 #1 的核心 API；后续 #2/#3/#4 通过它发起/观察/挂起/关闭交接）。
 * 所有端口（sendInstruction / suspend / close / readSession）都可注入桩，便于离线测试。
 */
export function createBackgroundHandoffHub(options: CreateHandoffHubOptions = {}): BackgroundHandoffHub {
  const clock = typeof options.now === "function" ? options.now : () => Date.now();
  const logger = options.logger;
  const windowMs = resolvePositive(options.unresponsiveWindowMs, DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS, 1);
  const readTimeoutMs = resolvePositive(options.readTimeoutMs, HANDOFF_READ_TIMEOUT_MS, 1);
  const deliveryTimeoutMs = resolvePositive(options.deliveryTimeoutMs, HANDOFF_DELIVERY_TIMEOUT_MS, 1);
  const summaryBytes = resolvePositive(options.summaryBytes, DEFAULT_HANDOFF_SUMMARY_BYTES, 256);
  const maxRecords = resolvePositive(options.maxRecords, DEFAULT_MAX_HANDOFF_RECORDS, 4);
  const stopWaitMs = resolvePositive(options.stopConfirmTimeoutMs, 1_500, 1);
  const verdictBudgetMs = resolvePositive(options.verdictBudgetMs, DEFAULT_VERDICT_BUDGET_MS, 1);
  const partialSummaryBytes = resolvePositive(options.partialSummaryBytes, HANDOFF_PARTIAL_SUMMARY_BYTES, 256);
  const sendInstruction = typeof options.sendInstruction === "function" ? options.sendInstruction : undefined;
  const suspendPort = typeof options.suspend === "function" ? options.suspend : undefined;
  const closePort = typeof options.close === "function" ? options.close : undefined;
  const readSessionPort = typeof options.readSession === "function" ? options.readSession : undefined;
  const resolveOwner = typeof options.resolveOwner === "function" ? options.resolveOwner : undefined;

  const records = new Map<string, MutableHandoffRecord>();
  const seqByScope = new Map<string, number>();
  const caches = new Map<string, ChildObservationCache>();
  const taskBindings = new Map<string, HandoffOwnerBinding>();
  const listeners = new Set<(event: HandoffEvent) => void>();
  let disposed = false;
  // 容量满拒建回执的合成交接号自增序号：并发拒建各有唯一 key（释放表按 handoffId 登记，不能被后来者覆盖）。
  let refusalSeq = 0;

  const warn = (message: string, error?: unknown): void => {
    try {
      logger?.warn?.(message, error);
    } catch { /* 日志失败不影响交接 */ }
  };

  const touchCache = (sessionId: string): ChildObservationCache => {
    let cache = caches.get(sessionId);
    if (cache !== undefined) {
      caches.delete(sessionId);
      caches.set(sessionId, cache);
      return cache;
    }
    cache = createChildCache();
    caches.set(sessionId, cache);
    while (caches.size > MAX_CACHED_CHILDREN) {
      const oldest = caches.keys().next();
      if (oldest.done === true) break;
      caches.delete(oldest.value);
    }
    return cache;
  };

  const peekCache = (sessionId: string | undefined): ChildObservationCache | undefined => {
    if (sessionId === undefined) return undefined;
    return caches.get(sessionId);
  };

  const snapshotReport = (report: HandoffReport | undefined): HandoffReport | undefined => {
    if (report === undefined) return undefined;
    return Object.freeze({ ...report, missing: Object.freeze([...report.missing]) });
  };

  const snapshotScene = (scene: HandoffScene): HandoffScene => Object.freeze({
    ...scene,
    files: Object.freeze(scene.files.map((file) => Object.freeze({ ...file }))),
    commands: Object.freeze(scene.commands.map((command) => Object.freeze({ ...command }))),
    recentTools: Object.freeze(scene.recentTools.map((tool) => Object.freeze({ ...tool }))),
    ...(scene.turnEnd === undefined ? {} : { turnEnd: Object.freeze({ ...scene.turnEnd }) }),
  });

  const snapshot = (rec: MutableHandoffRecord): HandoffRecord => Object.freeze({
    ...rec,
    delivery: Object.freeze({ ...rec.delivery }),
    ...(rec.report === undefined ? {} : { report: snapshotReport(rec.report) }),
    scene: snapshotScene(rec.scene),
    ...(rec.naturalEnd === undefined ? {} : { naturalEnd: Object.freeze({ ...rec.naturalEnd }) }),
    ...(rec.evidence === undefined ? {} : { evidence: Object.freeze({ ...rec.evidence }) }),
    ...(rec.verdictReceipt === undefined ? {} : { verdictReceipt: Object.freeze({ ...rec.verdictReceipt }) }),
    ...(rec.takeover === undefined ? {} : { takeover: Object.freeze({ ...rec.takeover }) }),
  });

  const emit = (type: HandoffEventType, rec: MutableHandoffRecord, at: number, note?: string): void => {
    if (disposed) return;
    const event: HandoffEvent = Object.freeze({
      type,
      handoffId: rec.handoffId,
      record: snapshot(rec),
      at,
      ...(note === undefined ? {} : { note }),
    });
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (error) {
        warn("[cohub background-handoff] 交接事件订阅者抛错：", error);
      }
    }
  };

  const transition = (rec: MutableHandoffRecord, next: HandoffPhase): void => {
    const allowed = HANDOFF_PHASE_TRANSITIONS[rec.phase];
    if (!allowed.includes(next)) {
      throw new Error("非法交接阶段转移：" + rec.phase + " → " + next + "（" + rec.handoffId + "）");
    }
    rec.phase = next;
  };

  const pruneRecords = (reserve = 0): void => {
    while (records.size + reserve > maxRecords) {
      let victim: string | undefined;
      for (const [id, rec] of records) {
        if (rec.phase === "closed") { victim = id; break; }
      }
      // 只淘汰已关闭记录；仍有未完成交接（未 closed）的活跃记录绝不静默删除，容量不足由 requestHandoff 明确报错。
      if (victim === undefined) break;
      records.delete(victim);
    }
  };

  const resolveBinding = (input: HandoffRequestInput): HandoffOwnerBinding => {
    const fromTask = typeof input.taskId === "string" && input.taskId.length > 0
      ? (resolveOwner?.(input.taskId) ?? taskBindings.get(input.taskId))
      : undefined;
    const pick = <K extends keyof HandoffOwnerBinding>(key: K): HandoffOwnerBinding[K] | undefined => {
      const direct = input[key];
      if (direct !== undefined && direct !== "") return direct;
      const bound = fromTask?.[key];
      if (bound !== undefined && bound !== "") return bound;
      if (key === "ownerSessionId") return taskBindings.get(input.taskId ?? "")?.ownerSessionId as HandoffOwnerBinding[K] | undefined;
      return undefined;
    };
    return {
      ...(pick("ownerSessionId") === undefined ? {} : { ownerSessionId: pick("ownerSessionId") }),
      ...(pick("jobId") === undefined ? {} : { jobId: pick("jobId") }),
      ...(pick("attempt") === undefined ? {} : { attempt: pick("attempt") }),
      ...(pick("dispatchId") === undefined ? {} : { dispatchId: pick("dispatchId") }),
      ...(pick("childSessionId") === undefined ? {} : { childSessionId: pick("childSessionId") }),
      ...(pick("runId") === undefined ? {} : { runId: pick("runId") }),
      ...(pick("skill") === undefined ? {} : { skill: pick("skill") }),
      ...(pick("title") === undefined ? {} : { title: pick("title") }),
    };
  };

  const resolveScopeKey = (input: HandoffRequestInput, binding: HandoffOwnerBinding): string => {
    if (typeof input.scopeKey === "string" && input.scopeKey.length > 0) return input.scopeKey;
    const round = resolvePositive(input.round ?? binding.attempt, 1, 1);
    if (typeof input.taskId === "string" && input.taskId.length > 0) return "task:" + input.taskId + "|r" + round;
    const owner = binding.ownerSessionId ?? "unknown";
    const child = binding.childSessionId ?? binding.runId ?? "unbound";
    return "fg:" + owner + "|" + child + "|r" + round;
  };

  const openByScope = (scopeKey: string): MutableHandoffRecord | undefined => {
    for (const rec of records.values()) {
      if (rec.scopeKey === scopeKey && rec.phase !== "closed") return rec;
    }
    return undefined;
  };

  const findOpenByChildInternal = (childSessionId: string, phase?: HandoffPhase): MutableHandoffRecord | undefined => {
    let found: MutableHandoffRecord | undefined;
    for (const rec of records.values()) {
      if (rec.phase === "closed") continue;
      if (rec.childSessionId !== childSessionId) continue;
      if (phase !== undefined && rec.phase !== phase) continue;
      found = rec;
    }
    return found;
  };

  /** 有效交接进展：只有在指令确认送达后才计时；重复回调不会到这里（缓存按事件键去重）。 */
  const recordProgress = (rec: MutableHandoffRecord, at: number): void => {
    if (rec.phase !== "reporting") return;
    if (rec.delivery.status !== "delivered") return; // 未确认送达前不计时（投递失败/不明不构成无响应证据）
    rec.progressCount += 1;
    rec.lastProgressAt = at;
    rec.updatedAt = at;
    // 最后一次有效进展（含完整交接回复）都重置无响应窗口；已完整回复后 isUnresponsive 恒为 false。
    rec.deadlineAt = at + windowMs;
    if (rec.unresponsive) {
      // 仍在回应就不能按无响应强杀：撤回无响应标记并顺延窗口
      rec.unresponsive = false;
      rec.unresponsiveAt = undefined;
    }
  };

  const mergeReport = (
    existing: HandoffReport | undefined,
    incoming: HandoffReport,
    rawText: string,
    at: number,
    source: HandoffReportSource,
  ): HandoffReport => {
    const fields: Partial<Record<HandoffSection, string>> = {};
    for (const section of HANDOFF_SECTIONS) {
      const value = incoming[section] ?? existing?.[section];
      if (typeof value === "string" && value.length > 0) fields[section] = value;
    }
    const missing = HANDOFF_SECTIONS.filter((section) => fields[section] === undefined);
    return Object.freeze({
      handoffId: incoming.handoffId,
      ...fields,
      missing: Object.freeze(missing),
      complete: missing.length === 0,
      receivedAt: at,
      source,
      textBytes: Math.max(existing?.textBytes ?? 0, utf8ByteLength(rawText)),
    });
  };

  const applyCandidateText = (
    rec: MutableHandoffRecord,
    text: string,
    source: HandoffReportSource,
    at: number,
    requireMarker: boolean,
  ): boolean => {
    if (rec.phase !== "reporting") return false;
    if (rec.report?.complete === true) return false; // 已完整：不覆盖首报
    const parsed = parseHandoffReply(text, rec.handoffId, at, source);
    const filled = HANDOFF_SECTIONS.filter((section) => parsed[section] !== undefined);
    const mentions = text.includes(rec.handoffId);
    if (requireMarker && !mentions && filled.length < 2) return false;
    if (filled.length === 0) return false;
    const merged = mergeReport(rec.report, parsed, text, at, source);
    rec.report = merged;
    rec.reportMissing = !merged.complete;
    recordProgress(rec, at);
    emit("handoff/reported", rec, at, merged.complete ? "complete" : "partial");
    return true;
  };

  // ── 现场收集 ──

  const applyReadEvents = (
    rec: MutableHandoffRecord,
    events: readonly unknown[],
    countProgress: boolean,
  ): void => {
    const child = rec.childSessionId;
    if (child === undefined) return;
    const cache = touchCache(child);
    const now = clock();
    const newAssistantTexts: string[] = [];
    let sawNewProgressEvent = false;
    for (const event of events) {
      const key = eventKey(event);
      const already = cache.events.has(key);
      const result = ingestEvent(cache, event, now);
      if (already || !result.isNew) continue;
      if (result.kind === "assistant" && typeof result.text === "string" && result.text.length > 0) {
        newAssistantTexts.push(result.text);
      }
      if (result.kind === "tool-call" || result.kind === "tool-result" || result.kind === "turn-end") {
        sawNewProgressEvent = true;
        if (result.kind === "turn-end" && result.turnEnd !== undefined) rec.naturalEnd = result.turnEnd;
      }
    }
    // 回读发现的新公开正文：带交接号（或 ≥2 项）的按交接回复处理；其余按进展。
    for (const text of newAssistantTexts) {
      const applied = applyCandidateText(rec, text, "read-session", now, true);
      if (!applied && countProgress) {
        recordProgress(rec, now);
        emit("handoff/progress", rec, now, "read-session");
      }
    }
    if (sawNewProgressEvent && countProgress && newAssistantTexts.length === 0) {
      recordProgress(rec, now);
      emit("handoff/progress", rec, now, "read-session");
    }
  };

  const readSceneFallback = async (rec: MutableHandoffRecord, countProgress: boolean): Promise<HandoffScene> => {
    const child = rec.childSessionId;
    const at = clock();
    const cache = peekCache(child);
    const fromCache = child !== undefined && cache !== undefined && cache.observedCount > 0
      ? sceneFromCache(child, cache, "observer", at)
      : undefined;
    if (child === undefined) {
      return emptyScene(at, "unavailable", "缺少 childSessionId，无法回读现场", undefined);
    }
    if (readSessionPort === undefined) {
      return fromCache !== undefined
        ? Object.freeze({ ...fromCache, readStatus: "unavailable" as const, readError: "未提供会话读取通道" })
        : emptyScene(at, "unavailable", "未提供会话读取通道", child);
    }
    try {
      const read = await raceWithTimeout(
        Promise.resolve().then(() => readSessionPort(child)),
        readTimeoutMs,
        "子会话读取超时（" + readTimeoutMs + "ms）",
      );
      const events = extractSessionEvents(read);
      if (events.length === 0) {
        // 空读不算「无响应」证据：保留已有观察缓存（如有）
        if (fromCache !== undefined) return Object.freeze({ ...fromCache, readStatus: "empty" as const, readError: "会话回读为空" });
        return emptyScene(at, "empty", "会话回读为空", child);
      }
      applyReadEvents(rec, events, countProgress);
      const fresh = peekCache(child);
      if (fresh !== undefined) {
        const scene = sceneFromCache(child, fresh, "session-read", clock());
        return Object.freeze({ ...scene, readStatus: "ok" as const });
      }
      return emptyScene(at, "empty", "会话回读为空", child);
    } catch (error) {
      // 读失败/超时不算「无响应」证据：保留已有观察缓存（如有），错误只作说明
      const message = safeShort(describeError(error), 160);
      if (fromCache !== undefined) {
        return Object.freeze({ ...fromCache, readStatus: "failed" as const, readError: message });
      }
      return emptyScene(at, "failed", message, child);
    }
  };

  const collectSceneInternal = async (rec: MutableHandoffRecord, countProgress: boolean, allowRead: boolean): Promise<HandoffScene> => {
    const at = clock();
    const cache = peekCache(rec.childSessionId);
    if (cache !== undefined && cache.observedCount > 0) {
      const scene = sceneFromCache(rec.childSessionId!, cache, "observer", at);
      rec.scene = scene;
      rec.updatedAt = at;
      return scene;
    }
    if (!allowRead) {
      const scene = emptyScene(at, "not-attempted", undefined, rec.childSessionId);
      rec.scene = scene;
      rec.updatedAt = at;
      return scene;
    }
    const scene = await readSceneFallback(rec, countProgress);
    rec.scene = scene;
    rec.updatedAt = clock();
    return scene;
  };

  // ── 发起交接请求 ──

  const requestHandoff = async (input: HandoffRequestInput): Promise<HandoffRequestResult> => {
    if (disposed) {
      const now = clock();
      const rec: MutableHandoffRecord = {
        handoffId: "hof:disposed", scopeKey: "disposed", round: 1, seq: 0, reason: String(input.reason ?? "unknown"),
        phase: "closed", createdAt: now, requestedAt: now, delivery: { status: "failed", error: "协调器已释放" },
        progressCount: 0, unresponsive: false, reportMissing: true, scene: emptyScene(now, "not-attempted"),
        interrupted: false, stopConfirmed: false, updatedAt: now,
      };
      return { ok: false, reused: false, handoffId: rec.handoffId, instruction: "", record: snapshot(rec), error: "协调器已释放" };
    }
    const binding = resolveBinding(input);
    const scopeKey = resolveScopeKey(input, binding);
    const existing = openByScope(scopeKey);
    if (existing !== undefined) {
      // 所有中断源共用同一个进行中的请求：重复回调复用，不重复下发、不重置窗口。
      const delivered = existing.delivery.status === "delivered" || existing.phase !== "reporting";
      return {
        ok: delivered,
        reused: true,
        handoffId: existing.handoffId,
        instruction: existing.instruction ?? "",
        record: snapshot(existing),
        ...(existing.delivery.error === undefined ? {} : { error: existing.delivery.error }),
      };
    }
    // 容量已满：先为本条新记录预留 1 个位置，淘汰最旧的已关闭记录腾位；若全是未完成交接的活跃记录，绝不删除它们，明确拒绝新建。
    if (records.size >= maxRecords) pruneRecords(1);
    if (records.size >= maxRecords) {
      const now = clock();
      // P5-c（拒建不丢现场，降级路径）：容量满时仍然不登记、不淘汰任何未 closed 的活跃记录（S5 不变：prune 只删 closed）。
      // 但拒建不能只回一个空壳：把被拒请求所在子会话「已观察到的现场」（观察缓存零 IO，peekCache 不新建缓存、不做会话回读）
      // 与容量占用概览固化成有界可读摘要，放进拒建回执的 record.partialSummary / record.scene，并保留 owner/child/task 绑定：
      // 上层拿到的是可读、可续接判断的现场（交主代理裁决：继续 / 调整方向 / 引导 / 停止），而不是因为查不到记录只能直接强停。
      // 注意：这仍是一份不落盘的快照（getRecord("hof:capacity-full:…") 仍为 undefined），不占正式序号、不发事件、不下发指令。
      // 合成交接号保留 "hof:capacity-full" 前缀并带唯一后缀（scopeKey + 自增序号）：并发拒建各自可被独立释放，互不覆盖。
      const refusedChild = binding.childSessionId;
      const refusedCache = peekCache(refusedChild);
      const hasObservedScene = refusedChild !== undefined && refusedCache !== undefined && refusedCache.observedCount > 0;
      const refusedScene = hasObservedScene
        ? snapshotScene(sceneFromCache(refusedChild, refusedCache, "observer", now))
        : emptyScene(now, "not-attempted", "交接记录容量已满，未创建新交接；未做会话回读，仅能给出已观察缓存（当前无）", refusedChild);
      refusalSeq += 1;
      const full: MutableHandoffRecord = {
        handoffId: "hof:capacity-full:" + scopeKey + "#" + refusalSeq,
        scopeKey: "capacity-full",
        ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
        ...(binding.jobId === undefined ? {} : { jobId: binding.jobId }),
        ...(binding.attempt === undefined ? {} : { attempt: binding.attempt }),
        ...(binding.dispatchId === undefined ? {} : { dispatchId: binding.dispatchId }),
        round: 1,
        seq: 0,
        reason: "capacity-full",
        phase: "active",
        ...(binding.ownerSessionId === undefined ? {} : { ownerSessionId: binding.ownerSessionId }),
        ...(binding.skill === undefined ? {} : { skill: binding.skill }),
        ...(binding.title === undefined ? {} : { title: binding.title }),
        ...(refusedChild === undefined ? {} : { childSessionId: refusedChild }),
        ...(binding.runId === undefined ? {} : { runId: binding.runId }),
        createdAt: now,
        requestedAt: now,
        delivery: { status: "not-attempted", error: "交接记录容量已满" },
        progressCount: 0,
        unresponsive: false,
        reportMissing: true,
        scene: refusedScene,
        interrupted: false,
        stopConfirmed: false,
        updatedAt: now,
      };
      const occupants = [...records.values()].slice(0, 8).map((r) => r.handoffId + "[" + r.phase + "]").join("、");
      const refusedTaskText = input.taskId === undefined ? "未绑定" : safeShort(String(input.taskId), 80);
      const refusedChildText = refusedChild === undefined || refusedChild.length === 0 ? "未绑定" : safeShort(String(refusedChild), 80);
      const refusalNote = "【交接拒建 · 容量已满】活跃记录 " + records.size + " 条已达上限 " + maxRecords + "，没有可淘汰的已关闭记录：未创建新交接（未关闭的活跃记录一律保留、不删除）。"
        + "被拒请求：任务 " + refusedTaskText + " · 子会话 " + refusedChildText + "。"
        + (hasObservedScene ? "以下为按观察缓存零 IO 固化的有界现场。" : "当前没有可用的观察缓存，以下仅为拒建回执本身的有界记录。")
        + "处置：先关闭已完成的交接腾出容量后重试，或把本摘要交主代理裁决（继续 / 调整方向 / 引导 / 停止）；本回执未登记为交接记录，不得据此直接强停。"
        + "占用概览：" + (occupants.length > 0 ? occupants : "（无）") + "。";
      full.partialSummary = clipUtf8Bytes(
        refusalNote + "\n" + buildHandoffSummary(snapshot(full), { maxBytes: partialSummaryBytes, stage: "reporting" }),
        partialSummaryBytes,
        "…（已截断）",
      );
      return {
        ok: false,
        reused: false,
        handoffId: full.handoffId,
        instruction: "",
        record: snapshot(full),
        error: "交接记录容量已满（活跃记录 " + records.size + " 条已达上限 " + maxRecords + "，没有可淘汰的已关闭记录）：未创建新交接，请先关闭已完成的交接；拒建回执 record.partialSummary 附有界现场与占用概览，请交主代理裁决",
      };
    }
    const now = clock();
    const round = resolvePositive(input.round ?? binding.attempt, 1, 1);
    const seq = (seqByScope.get(scopeKey) ?? 0) + 1;
    seqByScope.set(scopeKey, seq);
    const handoffId = "hof:" + scopeKey + "#" + seq;
    const reason = typeof input.reason === "string" && input.reason.length > 0 ? safeShort(input.reason, 80) : "unknown";
    const instruction = formatHandoffInstruction({ handoffId, reason, round });
    const rec: MutableHandoffRecord = {
      handoffId,
      scopeKey,
      ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
      ...(binding.jobId === undefined ? {} : { jobId: binding.jobId }),
      ...(binding.attempt === undefined ? {} : { attempt: binding.attempt }),
      ...(binding.dispatchId === undefined ? {} : { dispatchId: binding.dispatchId }),
      round,
      seq,
      ...(binding.ownerSessionId === undefined ? {} : { ownerSessionId: binding.ownerSessionId }),
      ...(binding.skill === undefined ? {} : { skill: binding.skill }),
      ...(binding.title === undefined ? {} : { title: binding.title }),
      ...(binding.childSessionId === undefined ? {} : { childSessionId: binding.childSessionId }),
      ...(binding.runId === undefined ? {} : { runId: binding.runId }),
      reason,
      phase: "active",
      createdAt: now,
      requestedAt: now,
      instruction,
      delivery: { status: "pending", at: now },
      progressCount: 0,
      unresponsive: false,
      reportMissing: true,
      scene: emptyScene(now, "not-attempted", undefined, binding.childSessionId),
      interrupted: false,
      stopConfirmed: false,
      expiresAt: now + verdictBudgetMs,
      updatedAt: now,
    };
    records.set(handoffId, rec);
    pruneRecords();
    transition(rec, "reporting");

    const childSessionId = binding.childSessionId;
    const ownerSessionId = binding.ownerSessionId;
    // 发送与会话读取都不阻塞计时：计时从 sendMessage 成功返回（deliveredAt）起算。
    let deliveryPromise: Promise<{ status: HandoffDeliveryStatus; messageId?: string; error?: string }>;
    if (childSessionId === undefined || childSessionId.length === 0) {
      deliveryPromise = Promise.resolve({ status: "not-attempted" as const, error: "缺少 childSessionId，未下发交接指令" });
    } else if (sendInstruction === undefined) {
      deliveryPromise = Promise.resolve({ status: "failed" as const, error: "未配置交接指令下发通道" });
    } else {
      const payload: HandoffSendInput = {
        handoffId,
        childSessionId,
        ...(ownerSessionId === undefined ? {} : { ownerSessionId }),
        round,
        reason,
        text: instruction,
      };
      deliveryPromise = raceWithTimeout(
        Promise.resolve().then(() => sendInstruction(payload)),
        deliveryTimeoutMs,
        "交接指令下发等待超时（" + deliveryTimeoutMs + "ms，送达不明）",
      ).then(
        (returned) => ({ status: "delivered" as const, ...(extractMessageId(returned) === undefined ? {} : { messageId: extractMessageId(returned)! }) }),
        (error) => {
          const message = safeShort(describeError(error), 160);
          const unknown = message.includes("送达不明");
          return { status: unknown ? ("unknown" as const) : ("failed" as const), error: message };
        },
      );
    }
    const scenePromise = collectSceneInternal(rec, false, input.readScene !== false);

    const outcome = await deliveryPromise;
    const deliveredAt = clock();
    if (outcome.status === "delivered") {
      rec.delivery = Object.freeze({ status: "delivered", ...(outcome.messageId === undefined ? {} : { messageId: outcome.messageId }), at: deliveredAt });
      rec.deliveredAt = deliveredAt;
      rec.lastProgressAt = deliveredAt;
      rec.deadlineAt = deliveredAt + windowMs;
      rec.updatedAt = deliveredAt;
      emit("handoff/delivered", rec, deliveredAt);
    } else {
      // 投递失败 / 未下发 / 送达不明：保留待投，不启动无响应计时（通信故障 ≠ 无响应）
      rec.delivery = Object.freeze({ status: outcome.status, ...(outcome.error === undefined ? {} : { error: outcome.error }), at: deliveredAt });
      rec.updatedAt = deliveredAt;
    }

    await scenePromise;
    rec.updatedAt = clock();
    emit("handoff/requested", rec, rec.updatedAt);
    if (outcome.status !== "delivered") {
      emit("handoff/delivery-failed", rec, rec.updatedAt, outcome.error);
    }
    return {
      ok: outcome.status === "delivered",
      reused: false,
      handoffId,
      instruction,
      record: snapshot(rec),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    };
  };

  // ── 观察 session/event ──

  const observeSessionEvent = (sessionId: unknown, event: unknown): HandoffRecord | undefined => {
    if (disposed) return undefined;
    if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
    if (event === null || typeof event !== "object") return undefined;
    const now = clock();
    const cache = touchCache(sessionId);
    const result = ingestEvent(cache, event, now);
    if (!result.isNew) return undefined; // 重复回调：不延长窗口、不重复推送
    const rec = findOpenByChildInternal(sessionId, "reporting");
    if (rec === undefined) return undefined;
    // 现场随观察器增量刷新（D1）：tool/call → 文件（推断）/命令/最近工具，tool/result → 状态与退出码，
    // turn/end → 轮次结束，assistant → 最近公开正文。重复事件已在上面去重；场景只由 cache 的安全摘录重建。
    if (cache.observedCount > 0) rec.scene = sceneFromCache(sessionId, cache, "observer", now);
    if (result.kind === "assistant") {
      const text = result.text ?? "";
      if (text.length > 0) {
        const applied = applyCandidateText(rec, text, "session-event", now, true);
        if (applied) return snapshot(rec);
        recordProgress(rec, now);
        emit("handoff/progress", rec, now, "assistant");
        return snapshot(rec);
      }
      return undefined;
    }
    if (result.kind === "tool-call" || result.kind === "tool-result" || result.kind === "turn-end") {
      if (result.kind === "turn-end" && result.turnEnd !== undefined) {
        rec.naturalEnd = result.turnEnd;
        rec.updatedAt = now;
      }
      recordProgress(rec, now);
      emit("handoff/progress", rec, now, result.kind);
      return snapshot(rec);
    }
    return undefined;
  };

  const observeBackgroundEvent = (event: unknown): void => {
    if (disposed) return;
    if (event === null || typeof event !== "object") return;
    const e = event as Record<string, unknown>;
    const taskId = typeof e.taskId === "string" && e.taskId.length > 0 ? e.taskId : undefined;
    if (taskId === undefined) return;
    const prev = taskBindings.get(taskId) ?? {};
    const next: Record<string, unknown> = { ...prev };
    for (const key of ["ownerSessionId", "jobId", "attempt", "dispatchId", "childSessionId", "runId", "skill", "title"]) {
      const value = e[key];
      if (value !== undefined && value !== null && value !== "") next[key] = value;
    }
    taskBindings.set(taskId, Object.freeze(next as HandoffOwnerBinding));
    if (taskBindings.size > maxRecords * 2) {
      const oldest = taskBindings.keys().next();
      if (oldest.done !== true) taskBindings.delete(oldest.value);
    }
    // 已有进行中的交接记录：用新绑定补齐缺失字段（真实 owner / child / run 以宿主事件为准）
    for (const rec of records.values()) {
      if (rec.taskId !== taskId || rec.phase === "closed") continue;
      const binding = next as HandoffOwnerBinding;
      if (rec.ownerSessionId === undefined && binding.ownerSessionId !== undefined) rec.ownerSessionId = binding.ownerSessionId;
      if (rec.jobId === undefined && binding.jobId !== undefined) rec.jobId = binding.jobId;
      if (rec.childSessionId === undefined && binding.childSessionId !== undefined) rec.childSessionId = binding.childSessionId;
      if (rec.runId === undefined && binding.runId !== undefined) rec.runId = binding.runId;
      if (rec.dispatchId === undefined && binding.dispatchId !== undefined) rec.dispatchId = binding.dispatchId;
      rec.updatedAt = clock();
    }
  };

  // ── 无响应判定 ──

  /**
   * 是否存在可用的观察通道：增量观察器已看到过该子会话的事件，或最近一次会话回读成功。
   * 查询失败（readStatus=failed）/ 回读为空（empty）/ 无读取通道（unavailable）/ 尚未读取（not-attempted）
   * 且观察器一条事件都没见过时，无法区分「子代理没回应」与「我们没看到」——不能判无响应。
   */
  const hasObservationChannel = (rec: MutableHandoffRecord): boolean => {
    const child = rec.childSessionId;
    if (child === undefined || child.length === 0) return false;
    const cache = peekCache(child);
    if (cache !== undefined && cache.observedCount > 0) return true;
    return rec.scene.readStatus === "ok";
  };

  /**
   * 在途工具判别三态：
   * - "running"：观察缓存可用且确有 status==="running" 的工具；
   * - "idle"：观察缓存可用（至少观察到过事件）且没有任何 running 工具；
   * - "unknown"：没有 childSessionId / 读不到观察缓存 / 缓存从未见过事件 / 判别抛错。
   *
   * 取舍（P2，fail-safe 而非 fail-open）：调用方（delegate 超时链路）只有在 `hasInFlightWork` 判为
   * false 时才会落入 force close 强停。未知 ≠ 无在途工作：「读不到现场」当成「没在干活」是 fail-open，
   * 会强停可能仍在工作的子代理并丢掉现场；反过来把未知保守当成「有在途」只会让上层走挂起
   * （suspendHandoff）交主代理裁决——代价只是多一次挂起（主代理可继续 / 调整方向 / 引导 / 停止，
   * 或二次上限到期按原 timeout 收口并保留有界现场），不会误杀在途工作。故 unknown 一律按「有在途」处理。
   */
  const inFlightToolState = (rec: MutableHandoffRecord): "running" | "idle" | "unknown" => {
    const child = rec.childSessionId;
    if (child === undefined || child.length === 0) return "unknown";
    try {
      const cache = peekCache(child);
      if (cache === undefined) return "unknown";
      if (cache.observedCount === 0) return "unknown";
      return cache.tools.some((tool) => tool.status === "running") ? "running" : "idle";
    } catch {
      return "unknown";
    }
  };

  /** 正向证据：确有正在进行中（status==="running"）的工具调用。仅用于 isUnresponsive 的窗口顺延。 */
  const hasInFlightTool = (rec: MutableHandoffRecord): boolean => inFlightToolState(rec) === "running";

  const isUnresponsive = (handoffId: string, at?: number): boolean => {
    const rec = records.get(handoffId);
    if (rec === undefined) return false;
    if (rec.phase !== "reporting") return false;
    // 只有「已确认送达 + 有 childId + 存在可用观察通道 + 未收到完整回复 + 窗口到期」才可能判无响应；
    // 投递失败 / 未下发 / 送达不明 / 无 childId / 查询失败 / 空读 都不构成证据。
    if (rec.delivery.status !== "delivered") return false;
    if (rec.childSessionId === undefined || rec.childSessionId.length === 0) return false;
    if (!hasObservationChannel(rec)) return false;
    if (rec.report?.complete === true) return false;
    if (rec.deadlineAt === undefined) return false;
    const now = at ?? clock();
    const inFlight = inFlightToolState(rec);
    // 正在进行中的工具调用（长工具 > 窗口）视为仍在进展：不算无响应证据，并把窗口从现在起顺延。
    // 只在窗口到期（now >= deadlineAt）时顺延：未到期时轮询调用不应把初始截止点 deadlineAt 提前重算为
    // pollNow+窗口（否则 deliveredAt+窗口 的初始值会被第一次轮询按毫秒边界改写，截止点变得不确定）。
    // unknown（读不到观察缓存）同样不判无响应（P2 fail-safe），但不顺延截止点：没有在途证据就不改写窗口。
    if (inFlight !== "idle") {
      if (inFlight === "running" && now >= rec.deadlineAt) {
        rec.lastProgressAt = now;
        rec.deadlineAt = now + windowMs;
        rec.updatedAt = now;
      }
      if (rec.unresponsive) {
        rec.unresponsive = false;
        rec.unresponsiveAt = undefined;
      }
      return false;
    }
    if (rec.unresponsive) return true;
    return now >= rec.deadlineAt;
  };

  const hasInFlightWork = (handoffId: string): boolean => {
    const rec = records.get(handoffId);
    // P2（fail-safe）：记录还没读到（不存在 / 容量满的合成回执 / 已回收）时同样无法断言「无在途」，
    // 保守返回 true，让上层走挂起/交主代理裁决，而不是 force close 强停。
    if (rec === undefined) return true;
    return inFlightToolState(rec) !== "idle";
  };

  const tick = (at?: number): HandoffRecord[] => {
    const now = at ?? clock();
    const newly: HandoffRecord[] = [];
    for (const rec of records.values()) {
      if (rec.phase !== "reporting" || rec.unresponsive) continue;
      if (!isUnresponsive(rec.handoffId, now)) continue;
      rec.unresponsive = true;
      rec.unresponsiveAt = now;
      rec.updatedAt = now;
      const snap = snapshot(rec);
      newly.push(snap);
      emit("handoff/unresponsive", rec, now);
    }
    return newly;
  };

  // ── 挂起 / 恢复 / 关闭 ──

  const suspendHandoff = async (handoffId: string, options: HandoffSuspendOptions = {}): Promise<HandoffSuspendResult> => {
    const rec = records.get(handoffId);
    if (rec === undefined) return { ok: false, reused: false, reason: "not-found" };
    if (rec.phase === "suspended") return { ok: true, reused: true, reason: "already-suspended", record: snapshot(rec) };
    if (rec.phase !== "reporting") return { ok: false, reused: false, reason: "invalid-phase", record: snapshot(rec) };
    const now = clock();
    // 先保存：报告/现场已在记录里；未齐全则标注缺项（挂起不伪造自报）
    rec.reportMissing = rec.report === undefined || rec.report.complete !== true;
    const child = rec.childSessionId;
    const needInterrupt = options.interrupt !== false && rec.naturalEnd === undefined && child !== undefined && child.length > 0;
    if (needInterrupt) {
      if (suspendPort === undefined) {
        rec.suspendError = "未配置挂起通道（interrupt），无法确认本轮已停";
        rec.updatedAt = now;
        return { ok: false, reused: false, reason: "suspend-failed", record: snapshot(rec), error: rec.suspendError };
      }
      try {
        await suspendPort({
          handoffId,
          childSessionId: child,
          ...(rec.ownerSessionId === undefined ? {} : { ownerSessionId: rec.ownerSessionId }),
          reason: options.reason ?? rec.reason,
          waitMs: stopWaitMs,
        });
        rec.interrupted = true;
        rec.suspendError = undefined;
      } catch (error) {
        // interrupt 未确认：停在 reporting，不冒充已挂起
        rec.suspendError = safeShort(describeError(error), 160);
        rec.updatedAt = clock();
        return { ok: false, reused: false, reason: "suspend-failed", record: snapshot(rec), error: rec.suspendError };
      }
    } else if (rec.naturalEnd !== undefined) {
      rec.interrupted = false; // 已自行结束本轮：无需再中断
    }
    transition(rec, "suspended");
    rec.suspendedAt = clock();
    if (rec.expiresAt === undefined) rec.expiresAt = rec.suspendedAt + verdictBudgetMs;
    // 挂起时固化有界现场摘要（脱敏；stop 后仍保留现场，重派接手时交给新子代理）
    rec.partialSummary = buildHandoffSummary(rec, { maxBytes: partialSummaryBytes, stage: "suspended" });
    rec.updatedAt = rec.suspendedAt;
    emit("handoff/suspended", rec, rec.suspendedAt);
    return { ok: true, reused: false, reason: "suspended", record: snapshot(rec) };
  };

  const resumeHandoff = (handoffId: string): HandoffResumeResult => {
    const rec = records.get(handoffId);
    if (rec === undefined) return { ok: false, reason: "not-found" };
    if (rec.phase === "resuming") return { ok: true, reason: "resuming", record: snapshot(rec) };
    if (rec.phase !== "suspended") return { ok: false, reason: "invalid-phase", record: snapshot(rec) };
    const now = clock();
    transition(rec, "resuming");
    rec.resumedAt = now;
    rec.updatedAt = now;
    emit("handoff/resumed", rec, now);
    return { ok: true, reason: "resuming", record: snapshot(rec) };
  };

  const activateHandoff = (handoffId: string, options: { runId?: string; dispatchId?: string } = {}): HandoffResumeResult => {
    const rec = records.get(handoffId);
    if (rec === undefined) return { ok: false, reason: "not-found" };
    if (rec.phase === "active") return { ok: true, reason: "active", record: snapshot(rec) };
    // resuming → active（新轮绑定）；reporting → active（主代理裁决取消交接、恢复原工作）
    if (rec.phase !== "resuming" && rec.phase !== "reporting") return { ok: false, reason: "invalid-phase", record: snapshot(rec) };
    const now = clock();
    transition(rec, "active");
    if (typeof options.runId === "string" && options.runId.length > 0) rec.newRunId = options.runId;
    if (typeof options.dispatchId === "string" && options.dispatchId.length > 0) rec.dispatchId = options.dispatchId;
    rec.updatedAt = now;
    emit("handoff/activated", rec, now);
    return { ok: true, reason: "active", record: snapshot(rec) };
  };

  // ── 主代理裁决认领与接手预占（同步单线程内完成全部检查与写入 → 原子） ──

  const atOf = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : clock());

  const verdictExpiredAt = (rec: MutableHandoffRecord, at: number): boolean =>
    typeof rec.expiresAt === "number" && at >= rec.expiresAt;

  const claimVerdict = (input: HandoffVerdictInput): HandoffVerdictResult => {
    const rec = records.get(String(input?.handoffId ?? ""));
    if (rec === undefined) {
      return { ok: false, status: "not-found", code: "NOT_FOUND", reason: "未找到交接记录：" + String(input?.handoffId ?? "") };
    }
    const owner = typeof input?.ownerSessionId === "string" ? input.ownerSessionId : "";
    const taskId = typeof input?.taskId === "string" ? input.taskId : "";
    const runIn = typeof input?.runId === "string" && input.runId.length > 0 ? input.runId : undefined;
    const recRun = typeof rec.runId === "string" && rec.runId.length > 0 ? rec.runId : undefined;
    if (owner.length === 0 || owner !== rec.ownerSessionId || taskId.length === 0 || taskId !== rec.taskId || runIn !== recRun) {
      // 身份不匹配：不返回 record（不泄露现场摘要）；无副作用
      return { ok: false, status: "unauthorized", code: "UNAUTHORIZED", reason: "裁决认领身份不匹配（需 owner + 原 taskId + 旧 runId + handoffId 一致）" };
    }
    const normalized = normalizeHandoffVerdict(input?.verdict, input?.verdictText);
    if (normalized.ok !== true) {
      return { ok: false, status: "invalid-input", code: "CONFLICT", reason: normalized.reason, record: snapshot(rec) };
    }
    const at = atOf(input?.now);
    if (rec.verdict !== undefined) {
      if (rec.verdict === normalized.verdict && (rec.verdictText ?? undefined) === (normalized.verdictText ?? undefined)) {
        return {
          ok: true,
          status: "replayed",
          verdict: rec.verdict,
          ...(rec.verdictText === undefined ? {} : { verdictText: rec.verdictText }),
          ...(rec.verdictReceipt === undefined ? {} : { receipt: Object.freeze({ ...rec.verdictReceipt }) }),
          record: snapshot(rec),
          reason: "同内容重试：返回首合法裁决的回执（无副作用）",
        };
      }
      return {
        ok: false,
        status: "conflict",
        code: "CONFLICT",
        reason: "已有首合法裁决生效（" + rec.verdict + "）；不得改写，冲突裁决无副作用",
        record: snapshot(rec),
      };
    }
    if (rec.phase !== "suspended") {
      const terminalPhase = rec.phase === "closed" || rec.phase === "closing";
      return {
        ok: false,
        status: "invalid-phase",
        code: terminalPhase ? "TERMINAL" : "INVALID_STATE",
        reason: "当前交接阶段为 " + rec.phase + "，只有已挂起（suspended）的交接接受主代理裁决",
        record: snapshot(rec),
      };
    }
    if (verdictExpiredAt(rec, at)) {
      return {
        ok: false,
        status: "expired",
        code: "CONFLICT",
        reason: "等待裁决已到绝对截止时间（expiresAt=" + String(rec.expiresAt) + "），按原 timeout 收口；本次裁决无副作用",
        record: snapshot(rec),
      };
    }
    const controlId = typeof input?.controlId === "string" && input.controlId.length > 0 ? input.controlId : "verdict:" + rec.handoffId;
    const receipt: HandoffVerdictReceipt = Object.freeze({
      controlId,
      handoffId: rec.handoffId,
      ownerSessionId: owner,
      ...(rec.taskId === undefined ? {} : { taskId: rec.taskId }),
      verdict: normalized.verdict,
      ...(normalized.verdictText === undefined ? {} : { verdictText: normalized.verdictText }),
      claimedAt: at,
    });
    rec.verdict = normalized.verdict;
    if (normalized.verdictText !== undefined) rec.verdictText = normalized.verdictText;
    rec.verdictAt = at;
    rec.verdictBy = owner;
    rec.verdictControlId = controlId;
    rec.verdictReceipt = receipt;
    rec.updatedAt = at;
    emit("handoff/verdict", rec, at, normalized.verdict);
    return {
      ok: true,
      status: "claimed",
      verdict: normalized.verdict,
      ...(normalized.verdictText === undefined ? {} : { verdictText: normalized.verdictText }),
      receipt: Object.freeze({ ...receipt }),
      record: snapshot(rec),
    };
  };

  type TakeoverGate =
    | { readonly ok: true; readonly rec: MutableHandoffRecord; readonly at: number; readonly newTaskId: string }
    | { readonly ok: false; readonly result: HandoffTakeoverResult };

  const takeoverGate = (input: HandoffTakeoverInput): TakeoverGate => {
    const rec = records.get(String(input?.handoffId ?? ""));
    if (rec === undefined) {
      return { ok: false, result: { ok: false, status: "not-found", code: "NOT_FOUND", reason: "未找到交接记录：" + String(input?.handoffId ?? "") } };
    }
    const owner = typeof input?.ownerSessionId === "string" ? input.ownerSessionId : "";
    if (owner.length === 0 || owner !== rec.ownerSessionId) {
      // 非 owner：不返回 record（不泄露现场）
      return { ok: false, result: { ok: false, status: "unauthorized", code: "UNAUTHORIZED", reason: "接手预占只接受任务 owner 会话" } };
    }
    const newTaskId = typeof input?.newTaskId === "string" ? input.newTaskId.trim() : "";
    if (newTaskId.length === 0) {
      return { ok: false, result: { ok: false, status: "invalid-input", code: "CONFLICT", reason: "接手预占需要非空 newTaskId", record: snapshot(rec) } };
    }
    if (rec.verdict === undefined) {
      return { ok: false, result: { ok: false, status: "invalid-phase", code: "INVALID_STATE", reason: "尚未有主代理裁决生效，不能预占接手", record: snapshot(rec) } };
    }
    if (rec.verdict === "stop") {
      return { ok: false, result: { ok: false, status: "invalid-phase", code: "INVALID_STATE", reason: "已裁决 stop：永不重派，不能预占接手", record: snapshot(rec) } };
    }
    return { ok: true, rec, at: atOf(input?.now), newTaskId };
  };

  const reserveTakeover = (input: HandoffTakeoverInput): HandoffTakeoverResult => {
    const gate = takeoverGate(input);
    if (gate.ok !== true) return gate.result;
    const { rec, at, newTaskId } = gate;
    const current = rec.takeover;
    if (current !== undefined && current.state !== "released") {
      if (current.newTaskId === newTaskId) {
        return { ok: true, status: "replayed", newTaskId, record: snapshot(rec), reason: "重放：已有接手预占/绑定（" + current.state + "）返回既有绑定" };
      }
      return { ok: false, status: "conflict", code: "CONFLICT", reason: "接手已预占给 " + current.newTaskId + "（" + current.state + "）；不得并行接手", record: snapshot(rec) };
    }
    rec.takeover = Object.freeze({ state: "reserved" as const, newTaskId, reservedAt: at });
    rec.updatedAt = at;
    emit("handoff/takeover", rec, at, "reserved");
    return { ok: true, status: "reserved", newTaskId, record: snapshot(rec) };
  };

  const bindTakeover = (input: HandoffTakeoverInput): HandoffTakeoverResult => {
    const gate = takeoverGate(input);
    if (gate.ok !== true) return gate.result;
    const { rec, at, newTaskId } = gate;
    const current = rec.takeover;
    if (current === undefined) {
      return { ok: false, status: "invalid-phase", code: "INVALID_STATE", reason: "尚未预占接手（需先 reserveTakeover）", record: snapshot(rec) };
    }
    if (current.newTaskId !== newTaskId) {
      return { ok: false, status: "conflict", code: "CONFLICT", reason: "新 taskId 与已预占的接手不一致（" + current.newTaskId + " ≠ " + newTaskId + "）", record: snapshot(rec) };
    }
    if (current.state === "bound") {
      return { ok: true, status: "replayed", newTaskId, record: snapshot(rec), reason: "重放：该 newTaskId 已绑定" };
    }
    if (current.state !== "reserved") {
      return { ok: false, status: "invalid-phase", code: "INVALID_STATE", reason: "预占已释放（明确未创建），需重新预占后才能绑定", record: snapshot(rec) };
    }
    rec.takeover = Object.freeze({ ...current, state: "bound" as const, boundAt: at });
    rec.updatedAt = at;
    emit("handoff/takeover", rec, at, "bound");
    return { ok: true, status: "bound", newTaskId, record: snapshot(rec) };
  };

  const releaseTakeover = (input: HandoffTakeoverReleaseInput): HandoffTakeoverResult => {
    const gate = takeoverGate(input);
    if (gate.ok !== true) return gate.result;
    const { rec, at, newTaskId } = gate;
    if (input?.explicitNotCreated !== true) {
      return { ok: false, status: "invalid-input", code: "CONFLICT", reason: "只有明确核实新任务未创建（explicitNotCreated=true）才允许释放预占", record: snapshot(rec) };
    }
    const current = rec.takeover;
    if (current === undefined) {
      return { ok: false, status: "invalid-phase", code: "INVALID_STATE", reason: "没有可释放的接手预占", record: snapshot(rec) };
    }
    if (current.newTaskId !== newTaskId) {
      return { ok: false, status: "conflict", code: "CONFLICT", reason: "释放的 newTaskId 与预占不一致（" + current.newTaskId + " ≠ " + newTaskId + "）", record: snapshot(rec) };
    }
    if (current.state === "bound") {
      return { ok: false, status: "conflict", code: "CONFLICT", reason: "接手任务已创建绑定，不得释放预占", record: snapshot(rec) };
    }
    if (current.state === "released") {
      return { ok: true, status: "replayed", newTaskId, record: snapshot(rec), reason: "重放：预占已释放" };
    }
    const reason = typeof input?.reason === "string" && input.reason.length > 0 ? safeShort(input.reason, 120) : "明确未创建新任务";
    rec.takeover = Object.freeze({
      state: "released" as const,
      newTaskId,
      reservedAt: current.reservedAt,
      ...(current.boundAt === undefined ? {} : { boundAt: current.boundAt }),
      releasedAt: at,
      releaseReason: reason,
    });
    rec.updatedAt = at;
    emit("handoff/takeover", rec, at, "released");
    return { ok: true, status: "released", newTaskId, record: snapshot(rec) };
  };

  const closeHandoff = async (handoffId: string, options: HandoffCloseOptions = {}): Promise<HandoffCloseResult> => {
    const rec = records.get(handoffId);
    if (rec === undefined) return { ok: false, reused: false, reason: "not-found" };
    if (rec.phase === "closed") return { ok: true, reused: true, reason: "already-closed", record: snapshot(rec) };
    if (rec.phase === "closing" && rec.stopConfirmed) return { ok: true, reused: true, reason: "closed", record: snapshot(rec) };
    const now = clock();
    const force = options.force === true;
    const alreadyClosing = rec.phase === "closing";
    const unresponsive = isUnresponsive(handoffId, now);
    // 已收到五项齐全的交接回复：按「已完成交接」收口，不是无响应判定，也不是强制停止。
    const completed = rec.report?.complete === true;
    if (!force && !alreadyClosing && !unresponsive && !completed) {
      // 未确认持续无响应（或投递失败/送达不明/无 childId/无可用观察通道/尚未完整回复）：拒绝强停
      return { ok: false, reused: false, reason: "not-unresponsive", record: snapshot(rec) };
    }
    if (rec.phase === "active") {
      return { ok: false, reused: false, reason: "invalid-phase", record: snapshot(rec) };
    }
    const basis: HandoffClosedBy = force ? "forced" : completed ? "completed" : "unresponsive";
    // 裁决类型在收口时不能丢：主代理裁决 continue / redirect / guide（非 stop）后，旧轮收口可能是
    // 「已接手重派（takeover 已绑定）」或「裁决已写入但重派尚未绑定」；证据行按裁决区分。
    // 只有 verdict=stop（或无 verdict 的强制停止 / 无响应强停）才写「主代理明确裁决最终停止」。
    // closedBy 枚举本身不变（仍为 forced / completed / unresponsive）。
    const handedOff = isHandedOffClose(rec, basis);
    const verdictPendingTakeover = basis === "forced" && rec.verdict !== undefined && rec.verdict !== "stop" && !handedOff;
    if (rec.phase !== "closing") {
      if (basis === "unresponsive" && !rec.unresponsive) {
        rec.unresponsive = true;
        rec.unresponsiveAt = now;
      }
      // 先固化证据（reportMissing / 时间 / 证据 / 原因）再强停
      rec.reportMissing = rec.report === undefined || rec.report.complete !== true;
      const evidence: HandoffEvidence = Object.freeze({
        windowMs,
        ...(rec.deliveredAt === undefined ? {} : { timerStartedAt: rec.deliveredAt }),
        ...(rec.deadlineAt === undefined ? {} : { deadlineAt: rec.deadlineAt }),
        checkedAt: now,
        deliveryStatus: rec.delivery.status,
        progressCount: rec.progressCount,
        ...(rec.lastProgressAt === undefined ? {} : { lastProgressAt: rec.lastProgressAt }),
        sceneReadStatus: rec.scene.readStatus,
        note: basis === "forced"
          ? handedOff
            ? "主代理裁决 " + String(rec.verdict) + " 并已接手重派（新任务 " + String(rec.takeover?.newTaskId ?? "-") + "）；非无响应判定。缺回复=" + (rec.reportMissing ? "是" : "否")
            : verdictPendingTakeover
              ? "主代理已裁决 " + String(rec.verdict) + "，但接手重派尚未绑定；按最终停止收口（force）；非无响应判定。缺回复=" + (rec.reportMissing ? "是" : "否")
              : rec.reason === "cancel"
                ? "主动取消交接（cancel）：收齐五项或取消窗口到期即收口停止，不挂起待裁决（force 收口通道）；缺回复=" + (rec.reportMissing ? "是" : "否")
                : "主代理明确裁决最终停止（force）；非无响应判定。缺回复=" + (rec.reportMissing ? "是" : "否")
          : basis === "completed"
            ? "已收到完整五项交接（已完成交接）；非无响应判定、非强制停止。缺回复=" + (rec.reportMissing ? "是" : "否")
            : "无响应窗口 " + windowMs + "ms 到期：投递=已送达，进度=" + rec.progressCount + " 次，截止点=" + String(rec.deadlineAt ?? "-") + "，缺回复=" + (rec.reportMissing ? "是" : "否"),
      });
      rec.evidence = evidence;
      rec.closedBy = basis;
      rec.closeReason = safeShort(options.reason ?? rec.reason, 120);
      transition(rec, "closing");
      rec.closingAt = now;
      rec.updatedAt = now;
      emit("handoff/closing", rec, now, basis);
    }
    const child = rec.childSessionId;
    try {
      if (child !== undefined && child.length > 0 && closePort !== undefined) {
        await closePort({
          handoffId,
          childSessionId: child,
          ...(rec.ownerSessionId === undefined ? {} : { ownerSessionId: rec.ownerSessionId }),
          reason: rec.closeReason ?? rec.reason,
          reportMissing: rec.reportMissing,
          basis: rec.closedBy ?? basis,
          waitMs: stopWaitMs,
        });
      }
      rec.stopConfirmed = true;
      rec.closeError = undefined;
    } catch (error) {
      // 停止未确认：停在 closing（显示正在停止、禁止并发续跑），不冒充已关闭
      rec.stopConfirmed = false;
      rec.closeError = safeShort(describeError(error), 160);
      rec.updatedAt = clock();
      return { ok: false, reused: false, reason: "close-failed", basis: rec.closedBy ?? basis, record: snapshot(rec), error: rec.closeError };
    }
    transition(rec, "closed");
    rec.closedAt = clock();
    rec.updatedAt = rec.closedAt;
    emit("handoff/closed", rec, rec.closedAt);
    return { ok: true, reused: false, reason: "closed", basis: rec.closedBy ?? basis, record: snapshot(rec) };
  };

  const reportHandoffReply = (handoffId: string, text: string, source: HandoffReportSource = "explicit"): { ok: boolean; record?: HandoffRecord; reason?: string } => {
    const rec = records.get(handoffId);
    if (rec === undefined) return { ok: false, reason: "not-found" };
    if (rec.phase !== "reporting") return { ok: false, reason: "invalid-phase", record: snapshot(rec) };
    const now = clock();
    const applied = applyCandidateText(rec, String(text ?? ""), source, now, false);
    rec.updatedAt = now;
    if (!applied) return { ok: false, reason: rec.report?.complete === true ? "already-complete" : "empty-report", record: snapshot(rec) };
    return { ok: true, record: snapshot(rec) };
  };

  const collectScene = async (handoffId: string): Promise<HandoffScene | undefined> => {
    const rec = records.get(handoffId);
    if (rec === undefined) return undefined;
    const cache = peekCache(rec.childSessionId);
    const hadCache = cache !== undefined && cache.observedCount > 0;
    const scene = await collectSceneInternal(rec, hadCache, true);
    return scene;
  };

  const getRecord = (handoffId: string): HandoffRecord | undefined => {
    const rec = records.get(handoffId);
    return rec === undefined ? undefined : snapshot(rec);
  };

  const listRecords = (): readonly HandoffRecord[] => Object.freeze([...records.values()].map(snapshot));

  const findOpenByChild = (childSessionId: string): HandoffRecord | undefined => {
    const rec = findOpenByChildInternal(childSessionId);
    return rec === undefined ? undefined : snapshot(rec);
  };

  const findOpenByTask = (taskId: string): HandoffRecord | undefined => {
    let found: MutableHandoffRecord | undefined;
    for (const rec of records.values()) {
      if (rec.phase === "closed") continue;
      if (rec.taskId === taskId) found = rec;
    }
    return found === undefined ? undefined : snapshot(found);
  };

  const subscribe = (listener: (event: HandoffEvent) => void): (() => void) => {
    if (typeof listener !== "function") return () => {};
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    listeners.clear();
    records.clear();
    seqByScope.clear();
    caches.clear();
    taskBindings.clear();
  };

  return Object.freeze({
    unresponsiveWindowMs: windowMs,
    summaryBytes,
    verdictBudgetMs,
    partialSummaryBytes,
    requestHandoff,
    reportHandoffReply,
    observeSessionEvent,
    observeBackgroundEvent,
    collectScene,
    isUnresponsive,
    hasInFlightWork,
    tick,
    suspendHandoff,
    resumeHandoff,
    activateHandoff,
    closeHandoff,
    claimVerdict,
    reserveTakeover,
    bindTakeover,
    releaseTakeover,
    getRecord,
    listRecords,
    findOpenByChild,
    findOpenByTask,
    subscribe,
    dispose,
  });
}

// ── 摘要生成器（字节预算 + 逐项留位截断 + 脱敏） ─────────────────────────────────────────────

const HANDOFF_STAGE_HINTS: Readonly<Record<BackgroundHandoffNoticeStage, string>> = Object.freeze({
  reporting: "收尾中：已向子代理发出交接请求，等待其交代现场；本条为收尾中快照。",
  "delivery-failed": "交接受阻：交接指令未确认送达（投递失败/未下发/送达不明），不构成子代理无响应证据；保留现场与主代理控制权。",
  suspended: "已挂起等待裁决：子代理本轮已停、保留可续接性；请裁决 继续 / 调整方向 / 引导追问 / 决定停止。",
  closed: "已最终停止：强停前已固化证据；缺项以证据为准，不再补问。",
});

/** 「已交接给新任务（旧轮收口）」终态标签（仅用于裁决 continue/redirect/guide 且 takeover 已绑定的收口）。 */
const HANDOFF_HANDED_OFF_STAGE_LABEL = "已交接给新任务（旧轮收口）";

/**
 * 收口归类：主代理裁决 continue / redirect / guide（非 stop）且已接手重派（takeover 已绑定）→
 * 「已交接给新任务（旧轮收口）」，不是最终停止。closedBy 枚举本身不变（仍为 forced / completed / unresponsive）。
 */
function isHandedOffClose(rec: Pick<HandoffRecord, "verdict" | "takeover">, closedBy: HandoffClosedBy | undefined): boolean {
  return closedBy === "forced" && rec.verdict !== undefined && rec.verdict !== "stop" && rec.takeover?.state === "bound";
}

/** 「已交接给新任务（旧轮收口）」终态摘要的尾注（仅 handedOff 收口使用；其余收口沿用 HANDOFF_STAGE_HINTS）。 */
function handedOffHint(rec: Pick<HandoffRecord, "verdict" | "takeover">): string {
  return "主代理裁决 " + String(rec.verdict) + " 并已接手重派（新任务 " + String(rec.takeover?.newTaskId ?? "-") + "）：旧轮已收口，缺项以证据为准，不再补问。";
}

const DELIVERY_LABELS: Readonly<Record<HandoffDeliveryStatus, string>> = Object.freeze({
  pending: "待确认",
  delivered: "已送达",
  failed: "投递失败",
  "not-attempted": "未下发",
  unknown: "送达不明",
});

const READ_STATUS_LABELS: Readonly<Record<HandoffSceneReadStatus, string>> = Object.freeze({
  ok: "已读取",
  empty: "回读为空",
  failed: "回读失败",
  unavailable: "读取不可用",
  "not-attempted": "尚未读取",
});

function deliveryLine(delivery: HandoffDeliveryState): string {
  const label = DELIVERY_LABELS[delivery.status] ?? delivery.status;
  const parts = [label];
  if (delivery.messageId !== undefined) parts.push("messageId=" + delivery.messageId);
  if (delivery.error !== undefined) parts.push("原因：" + safeShort(delivery.error, 80));
  return parts.join(" · ");
}

function sceneReadLine(scene: HandoffScene): string {
  const source = scene.source === "observer" ? "观察器缓存" : scene.source === "session-read" ? "会话回读" : "无观察源";
  const status = READ_STATUS_LABELS[scene.readStatus] ?? scene.readStatus;
  const parts = [source + "（" + status + "）", "事件 " + scene.observedEvents + " 条"];
  if (scene.readError !== undefined) parts.push("说明：" + safeShort(scene.readError, 80));
  return parts.join(" · ");
}

function toolLine(tool: HandoffToolScene): string {
  const exit = tool.exitCode === undefined ? "" : ", exit=" + tool.exitCode;
  return tool.name + "[" + tool.kind + "/" + tool.status + exit + "]";
}

function fileLine(file: HandoffFileScene): string {
  return file.path + "[" + file.status + "]";
}

function commandLine(command: HandoffCommandScene): string {
  const exit = command.exitCode === undefined ? "" : ", exit=" + command.exitCode;
  return command.name + "[" + command.status + exit + "]";
}

export interface BuildHandoffSummaryOptions {
  /** UTF-8 字节预算（默认 4096；终态通道传 TERMINAL_HANDOFF_SUMMARY_BYTES=1800）。 */
  readonly maxBytes?: number;
  /** 通知阶段（决定尾注的裁决提示）。 */
  readonly stage?: BackgroundHandoffNoticeStage;
}

/** 解析摘要字节预算（缺省/非法回退 4096；有效数字低于下限时钳到 256）。 */
export function resolveHandoffSummaryBytes(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_HANDOFF_SUMMARY_BYTES;
  return Math.max(256, Math.floor(value));
}

/**
 * 生成私有交接摘要：字段清单 = 任务标识 / 投递与窗口状态 / 五项交接（自报）/ 缺项 / 现场读取 /
 * 轮次结束 / 最近三次工具 / 文件（推断）/ 命令 / 最近公开正文片段 / 证据 / 阶段提示。
 * 实现：先固定头尾，再把剩余字节按项均分留位（每项独立截断并标注 `…（已截断）`），
 * 最后把余量按顺序补给被截断的项；整体再兜底 clip，保证 UTF-8 字节数 ≤ maxBytes。
 */
export function buildHandoffSummary(record: HandoffRecord, options: BuildHandoffSummaryOptions = {}): string {
  const maxBytes = resolveHandoffSummaryBytes(options.maxBytes);
  const stage = options.stage ?? "reporting";
  const handedOff = stage === "closed" && isHandedOffClose(record, record.closedBy);
  const stageLabel = handedOff ? HANDOFF_HANDED_OFF_STAGE_LABEL : stage === "reporting" ? "收尾中" : stage === "delivery-failed" ? "交接受阻" : stage === "suspended" ? "已挂起待裁决" : "已最终停止";
  const rec = record;
  const scene = rec.scene;
  // 终态摘要（终态阶段 + 预算 ≤ 终态 1800 字节）：只保留交接五项 + 缺项标注 + 关键证据，去掉最近工具/文件/命令/正文等次要现场，把字节让给五项。
  // 非终态（收尾中/受阻/挂起，默认 4096）保持原样：五项 + 全部现场字段 + 证据。
  const terminalMode = maxBytes <= TERMINAL_HANDOFF_SUMMARY_BYTES && (stage === "closed" || rec.phase === "closed");

  const headerLines: string[] = [
    "【cohub 交接摘要 · " + stageLabel + "】交接号 " + rec.handoffId + " · 轮次 " + rec.round + " · 原因 " + safeShort(rec.reason, 60),
    "任务 " + (rec.taskId ?? "-") + " · job " + (rec.jobId ?? "-") + " · 子会话 " + (rec.childSessionId ?? "未绑定") + " · 运行 " + (rec.runId ?? "-"),
    "投递 " + deliveryLine(rec.delivery) + " · 进展 " + rec.progressCount + " 次 · 无响应 " + (rec.unresponsive ? "是" : "否") + " · 缺回复 " + (rec.reportMissing ? "是" : "否") + " · 阶段 " + rec.phase,
  ];
  const footerLines: string[] = [
    "—— 说明 ——",
    handedOff
      ? handedOffHint(record)
      : stage === "closed" && rec.reason === "cancel"
        ? "主动取消已收口：按取消请求先交接再停止（不挂起待裁决），任务按 cancelled 结算；缺项以已固化现场证据为准。"
        : HANDOFF_STAGE_HINTS[stage],
    "交接=子代理自报；现场=观察推断（文件未落盘核验，仅相对路径与状态）；摘要按 " + maxBytes + " 字节预算逐项留位截断。",
  ];

  const items: Array<{ label: string; text: string }> = [];
  for (const section of HANDOFF_SECTIONS) {
    const value = rec.report?.[section];
    items.push({ label: "交接·" + HANDOFF_SECTION_LABELS[section], text: value ?? "（未收到，缺项）" });
  }
  if (rec.report === undefined) {
    items.push({ label: "交接·缺项", text: "尚未收到任何交接回复；缺全部五项" });
  } else {
    items.push({
      label: "交接·缺项",
      text: rec.report.missing.length === 0 ? "无（五项齐全）" : rec.report.missing.map((section) => HANDOFF_SECTION_LABELS[section]).join("、"),
    });
  }
  if (!terminalMode) {
    items.push({ label: "现场·读取", text: sceneReadLine(scene) });
    if (scene.turnEnd !== undefined) {
      const parts = [scene.turnEnd.kind];
      if (scene.turnEnd.errorCode !== undefined) parts.push("code=" + scene.turnEnd.errorCode);
      if (scene.turnEnd.errorMessage !== undefined) parts.push("message=" + scene.turnEnd.errorMessage);
      items.push({ label: "现场·轮次结束", text: parts.join(" · ") });
    }
    items.push({
      label: "现场·最近工具",
      text: scene.recentTools.length === 0 ? "（暂无观察）" : scene.recentTools.map(toolLine).join(" · "),
    });
    items.push({
      label: "现场·文件(推断)",
      text: scene.files.length === 0 ? "（无写入类调用记录）" : scene.files.map(fileLine).join("；"),
    });
    items.push({
      label: "现场·命令",
      text: scene.commands.length === 0 ? "（无命令调用记录）" : scene.commands.map(commandLine).join("；"),
    });
    if (scene.lastAssistantText !== undefined && scene.lastAssistantText.length > 0) {
      items.push({ label: "现场·最近公开正文", text: scene.lastAssistantText });
    }
  }
  if (rec.evidence !== undefined) {
    items.push({
      label: "证据",
      text: "窗口 " + rec.evidence.windowMs + "ms · 截止 " + String(rec.evidence.deadlineAt ?? "-") + " · 检查 " + rec.evidence.checkedAt + " · 投递 " + (DELIVERY_LABELS[rec.evidence.deliveryStatus] ?? rec.evidence.deliveryStatus) + " · 进度 " + rec.evidence.progressCount + " 次 · " + rec.evidence.note,
    });
  }

  const headerText = headerLines.join("\n") + "\n";
  const footerText = "\n" + footerLines.join("\n");
  const overhead = utf8ByteLength(headerText) + utf8ByteLength(footerText);
  const available = maxBytes - overhead;
  if (available < 48) {
    return clipUtf8Bytes(headerText + "（预算不足，摘要省略）" + footerText, maxBytes, "…（已截断）");
  }

  const prefixes = items.map((item) => item.label + ": ");
  const fullLines = items.map((item, index) => prefixes[index]! + item.text);
  const fullBytes = fullLines.reduce((sum, line) => sum + utf8ByteLength(line) + 1, 0);
  let rendered: string[];
  if (fullBytes <= available) {
    rendered = fullLines;
  } else {
    // 逐项留位截断：先给每项算初始文本房间，再把余量按顺序补给被截断的项（绝不整项丢弃）。
    const fullTextBytes = items.map((item) => utf8ByteLength(item.text));
    let initialRooms: number[];
    if (terminalMode) {
      // 终态：五项均分主预算；缺项/证据只保底小份额，余量优先补给交接五项。
      const fiveCount = HANDOFF_SECTIONS.length;
      const rooms: number[] = new Array(items.length).fill(0);
      let fivePrefixCost = 0;
      for (let index = 0; index < fiveCount; index += 1) fivePrefixCost += utf8ByteLength(prefixes[index]!) + 1;
      const caps: number[] = new Array(items.length).fill(0);
      for (let index = fiveCount; index < items.length; index += 1) {
        caps[index] = index === fiveCount
          ? Math.max(24, Math.floor(available * 0.08))
          : Math.max(40, Math.floor(available * 0.18));
      }
      let reservedSecondary = 0;
      for (let index = fiveCount; index < items.length; index += 1) {
        rooms[index] = Math.min(fullTextBytes[index]!, caps[index]!);
        reservedSecondary += utf8ByteLength(prefixes[index]!) + 1 + rooms[index]!;
      }
      let remainingForFive = Math.max(0, available - fivePrefixCost - reservedSecondary);
      if (remainingForFive < fiveCount * 8) {
        // 预算极紧：次要项让到最低（仍保留标签），先保证五项都有留位。
        for (let index = fiveCount; index < items.length; index += 1) {
          rooms[index] = Math.min(fullTextBytes[index]!, 0);
          reservedSecondary = 0;
          for (let k = fiveCount; k < items.length; k += 1) reservedSecondary += utf8ByteLength(prefixes[k]!) + 1 + rooms[k]!;
        }
        remainingForFive = Math.max(0, available - fivePrefixCost - reservedSecondary);
      }
      const fiveBase = Math.max(0, Math.floor(remainingForFive / fiveCount));
      for (let index = 0; index < fiveCount; index += 1) rooms[index] = Math.min(fullTextBytes[index]!, fiveBase);
      initialRooms = rooms;
    } else {
      const perItem = Math.max(24, Math.floor(available / items.length));
      initialRooms = items.map((_item, index) => Math.max(8, perItem - utf8ByteLength(prefixes[index]!) - 1));
    }
    rendered = items.map((item, index) => prefixes[index]! + clipUtf8Bytes(item.text, initialRooms[index]!, "…（已截断）"));
    let used = rendered.reduce((sum, line) => sum + utf8ByteLength(line) + 1, 0);
    let leftover = available - used;
    // 二次分配：把余量按顺序补给被截断的项（终态顺序即：五项 → 缺项 → 证据）
    for (let index = 0; index < items.length && leftover > 16; index += 1) {
      const item = items[index]!;
      const prefix = prefixes[index]!;
      const currentRoom = initialRooms[index]!;
      const fullItemBytes = fullTextBytes[index]!;
      if (fullItemBytes <= currentRoom) continue;
      const grow = Math.min(leftover, fullItemBytes - currentRoom + 16);
      const line = prefix + clipUtf8Bytes(item.text, currentRoom + grow, "…（已截断）");
      const delta = utf8ByteLength(line) - utf8ByteLength(rendered[index]!);
      if (delta > 0 && delta <= leftover) {
        rendered[index] = line;
        leftover -= delta;
      }
    }
  }
  const body = headerText + rendered.join("\n") + footerText;
  return clipUtf8Bytes(body, maxBytes, "…（已截断）");
}

// ── 交接事件 → 私有通知入账字段 ─────────────────────────────────────────────────────────────

/** 通知正文头尾预留（头 2 行 + 尾注 + 换行）的保守估算；摘要预算里扣掉它，保证整条通知 ≤ summaryBytes。 */
const HANDOFF_NOTICE_RESERVE_BYTES = 320;

function stageForEvent(event: HandoffEvent): BackgroundHandoffNoticeStage | undefined {
  switch (event.type) {
    case "handoff/requested":
      return event.record.delivery.status === "delivered" ? "reporting" : "delivery-failed";
    case "handoff/suspended":
      return "suspended";
    case "handoff/closed":
      return "closed";
    default:
      return undefined;
  }
}

/**
 * 把一条交接事件映射为私有通知入账字段（只对 requested / suspended / closed 三类事件产出通知；
 * 无真实 ownerSessionId 时返回 undefined，绝不向未知对象投递）。
 */
export function handoffEventToNoticeInput(
  event: HandoffEvent,
  options: { readonly summaryBytes?: number } = {},
): BackgroundHandoffNoticeInput | undefined {
  if (event === null || typeof event !== "object") return undefined;
  const stage = stageForEvent(event);
  if (stage === undefined) return undefined;
  const rec = event.record;
  const ownerSessionId = rec.ownerSessionId;
  if (typeof ownerSessionId !== "string" || ownerSessionId.length === 0) return undefined;
  const budget = resolveHandoffSummaryBytes(options.summaryBytes);
  const bodyBudget = Math.max(256, budget - HANDOFF_NOTICE_RESERVE_BYTES);
  const summary = buildHandoffSummary(rec, { maxBytes: bodyBudget, stage });
  const handedOff = stage === "closed" && isHandedOffClose(rec, rec.closedBy);
  return {
    stage,
    ownerSessionId,
    handoffId: rec.handoffId,
    round: rec.round,
    ...(rec.taskId === undefined ? {} : { taskId: rec.taskId }),
    ...(rec.jobId === undefined ? {} : { jobId: rec.jobId }),
    ...(rec.attempt === undefined ? {} : { attempt: rec.attempt }),
    ...(rec.dispatchId === undefined ? {} : { dispatchId: rec.dispatchId }),
    ...(rec.childSessionId === undefined ? {} : { childSessionId: rec.childSessionId }),
    ...(rec.runId === undefined ? {} : { runId: rec.runId }),
    reason: rec.reason,
    phase: rec.phase,
    reportMissing: rec.reportMissing,
    stopConfirmed: rec.stopConfirmed,
    ...(handedOff ? { handedOff: true } : {}),
    summary,
    summaryBytes: budget,
    at: event.at,
  };
}

// ── 宿主接线（真实 owner 私有 inbox 投递 + 端口适配） ───────────────────────────────────────

function pickService(ctx: unknown, name: string): unknown {
  if (ctx === null || ctx === undefined) return undefined;
  const c = ctx as { get?: (serviceName: string, required?: boolean) => unknown; reflect?: { get?: (serviceName: string, required?: boolean) => unknown } };
  try {
    if (typeof c.get === "function") {
      const value = c.get(name);
      if (value !== undefined && value !== null) return value;
    }
  } catch { /* 继续 reflect */ }
  try {
    if (typeof c.reflect?.get === "function") {
      const value = c.reflect.get(name, false);
      if (value !== undefined && value !== null) return value;
    }
  } catch { /* 继续 */ }
  const direct = (ctx as Record<string, unknown>)[name];
  return direct ?? undefined;
}

function resolveAgentsService(ctx: unknown): { get?: (sessionId: string) => unknown } | undefined {
  const service = pickService(ctx, "agents");
  if (service !== undefined && service !== null && typeof (service as { get?: unknown }).get === "function") {
    return service as { get?: (sessionId: string) => unknown };
  }
  return undefined;
}

function resolveSubagentsService(ctx: unknown): Record<string, unknown> | undefined {
  const service = pickService(ctx, "subagents");
  return service !== undefined && service !== null && typeof service === "object" ? service as Record<string, unknown> : undefined;
}

/**
 * 宿主投递：把一条私有交接通知送进任务真实 owner 的私有 inbox（不走公开台账/广播）。
 *   · owner 空闲（status !== "running"）→ owner.followup(msg)（普通后续轮，自动唤醒）；
 *   · owner 忙 → owner.steer(msg)（下一步边界消费），退化用 owner.inject(msg)；
 *   · source.kind = "cohub-handoff-notice"（非 user，不重置 wake 预算；去重与长度由通知器/摘要器自管）。
 * 返回投递模式；owner 不存在或不支持任何投递方法时抛错（由通知器记为 failed 待投）。
 */
export function deliverBackgroundHandoffNotice(
  ctx: unknown,
  notice: BackgroundHandoffNotice,
): { delivered: true; mode: "followup" | "steer" | "inject"; messageId: string } {
  const agents = resolveAgentsService(ctx);
  const owner = agents?.get?.(notice.ownerSessionId) as
    | { status?: unknown; followup?: (message: unknown) => void; steer?: (message: unknown) => void; inject?: (message: unknown) => void }
    | undefined;
  if (owner === undefined || owner === null) {
    throw new Error("owner 会话不可用，无法投递私有交接通知：" + notice.ownerSessionId);
  }
  const text = formatBackgroundHandoffNotice(notice);
  const message = createUserMessage({
    content: [{ type: "text", text }],
    source: { kind: "cohub-handoff-notice", noticeId: notice.noticeId, handoffId: notice.handoffId, stage: notice.stage } as never,
  });
  const busy = owner.status === "running";
  if (busy) {
    if (typeof owner.steer === "function") { owner.steer(message); return { delivered: true, mode: "steer", messageId: notice.noticeId }; }
    if (typeof owner.inject === "function") { owner.inject(message); return { delivered: true, mode: "inject", messageId: notice.noticeId }; }
    if (typeof owner.followup === "function") { owner.followup(message); return { delivered: true, mode: "followup", messageId: notice.noticeId }; }
  } else {
    if (typeof owner.followup === "function") { owner.followup(message); return { delivered: true, mode: "followup", messageId: notice.noticeId }; }
    if (typeof owner.steer === "function") { owner.steer(message); return { delivered: true, mode: "steer", messageId: notice.noticeId }; }
    if (typeof owner.inject === "function") { owner.inject(message); return { delivered: true, mode: "inject", messageId: notice.noticeId }; }
  }
  throw new Error("owner 会话不支持 followup/steer/inject，无法投递私有交接通知：" + notice.ownerSessionId);
}

/** 宿主端口：真实实现（subagents.sendMessage / subagents.interrupt / sessionQuery.readSession）。 */
export function createHostHandoffPorts(ctx: unknown, options: { readonly stopConfirmTimeoutMs?: number } = {}): HandoffPorts {
  const waitMs = resolvePositive(options.stopConfirmTimeoutMs, 1_500, 1);
  const readSessionPort = (() => {
    try {
      const reader = resolveSessionReader(ctx as never);
      if (reader === undefined) return undefined;
      return (childSessionId: string): unknown => reader.readSession(childSessionId);
    } catch {
      return undefined;
    }
  })();

  const sendInstruction = async (input: HandoffSendInput): Promise<unknown> => {
    const agents = resolveAgentsService(ctx);
    const subagents = resolveSubagentsService(ctx);
    if (subagents === undefined || typeof subagents.sendMessage !== "function") {
      throw new Error("subagents.sendMessage 不可用，无法下发交接指令");
    }
    const sender = agents?.get?.(input.ownerSessionId ?? "");
    if (sender === undefined || sender === null) {
      throw new Error("owner 会话不在线，无法下发交接指令");
    }
    const signal = new AbortController().signal;
    const content = [{ type: "text", text: input.text }];
    const send = subagents.sendMessage as (this: unknown, sender: unknown, target: string, content: unknown, options: { signal: AbortSignal }) => Promise<unknown>;
    return await send.call(subagents, sender, input.childSessionId, content, { signal });
  };

  const stopChild = async (childSessionId: string, ownerSessionId: string | undefined, keepInbox: boolean, waitForIdleMs: number): Promise<void> => {
    const agents = resolveAgentsService(ctx);
    const subagents = resolveSubagentsService(ctx);
    const owner = agents?.get?.(ownerSessionId ?? "");
    const child = agents?.get?.(childSessionId) as
      | { cancel?: (cause: unknown, options?: { keepInbox?: boolean }) => void; whenIdle?: () => Promise<void> }
      | undefined;
    let stopped = false;
    if (subagents !== undefined && typeof subagents.interrupt === "function" && owner !== undefined && owner !== null) {
      // 宿主 interrupt：内部 agent.cancel({kind}, { keepInbox: true })，保留未认领 inbox / Activation / 子代；不 dispose。
      const interrupt = subagents.interrupt as (this: unknown, target: string, authority: unknown) => void;
      interrupt.call(subagents, childSessionId, { kind: "ancestor", agent: owner });
      stopped = true;
    } else if (child !== undefined && child !== null && typeof child.cancel === "function") {
      child.cancel({ kind: "parent" }, { keepInbox });
      stopped = true;
    }
    if (!stopped) throw new Error("子会话 interrupt/cancel 不可用，无法确认本轮已停");
    // 确认本轮已停：有界等待 whenIdle（不 dispose、不清 inbox）；超时只说明未确认，不重试
    if (child !== undefined && child !== null && typeof child.whenIdle === "function") {
      try {
        await raceWithTimeout(Promise.resolve().then(() => child.whenIdle!()), waitForIdleMs, "等待子会话 idle 超时");
      } catch (error) {
        // 已发出 interrupt/cancel，但未在窗口内确认本轮已停：不吞错，交给调用方如实记「待核实」（保持挂起中/停止中），不得冒充已挂起/已停。
        throw new Error("已发出 interrupt/cancel 但未在 " + waitForIdleMs + "ms 内确认子会话已停：" + safeShort(describeError(error), 160));
      }
    }
  };

  const suspend = async (input: HandoffSuspendInput): Promise<void> => {
    await stopChild(input.childSessionId, input.ownerSessionId, true, input.waitMs || waitMs);
  };

  const close = async (input: HandoffCloseInput): Promise<void> => {
    // 只强停当前轮，不 dispose；最终释放句柄由调用方在最终清理时做一次。
    await stopChild(input.childSessionId, input.ownerSessionId, false, input.waitMs || waitMs);
  };

  return Object.freeze({
    sendInstruction,
    suspend,
    close,
    ...(readSessionPort === undefined ? {} : { readSession: readSessionPort }),
  });
}

export interface CohubHandoffHubOptions {
  readonly logger?: HandoffHubLogger;
  readonly resolveOwner?: (taskId: string) => HandoffOwnerBinding | undefined;
  readonly unresponsiveWindowMs?: number;
  readonly readTimeoutMs?: number;
  readonly deliveryTimeoutMs?: number;
  readonly summaryBytes?: number;
  readonly stopConfirmTimeoutMs?: number;
  readonly verdictBudgetMs?: number;
  readonly partialSummaryBytes?: number;
  readonly now?: () => number;
}

/** 宿主接线：用真实 ctx 构建交接协调器（sendMessage / interrupt / readSession + lifecycle 绑定）。 */
export function createCohubBackgroundHandoffHub(ctx: unknown, options: CohubHandoffHubOptions = {}): BackgroundHandoffHub {
  const ctxLogger = (ctx as { logger?: HandoffHubLogger } | undefined)?.logger;
  const logger = options.logger ?? ctxLogger;
  const ports = createHostHandoffPorts(ctx, {
    ...(options.stopConfirmTimeoutMs === undefined ? {} : { stopConfirmTimeoutMs: options.stopConfirmTimeoutMs }),
  });
  return createBackgroundHandoffHub({
    ...ports,
    ...(options.unresponsiveWindowMs === undefined ? {} : { unresponsiveWindowMs: options.unresponsiveWindowMs }),
    ...(options.readTimeoutMs === undefined ? {} : { readTimeoutMs: options.readTimeoutMs }),
    ...(options.deliveryTimeoutMs === undefined ? {} : { deliveryTimeoutMs: options.deliveryTimeoutMs }),
    ...(options.summaryBytes === undefined ? {} : { summaryBytes: options.summaryBytes }),
    ...(options.verdictBudgetMs === undefined ? {} : { verdictBudgetMs: options.verdictBudgetMs }),
    ...(options.partialSummaryBytes === undefined ? {} : { partialSummaryBytes: options.partialSummaryBytes }),
    ...(options.resolveOwner === undefined ? {} : { resolveOwner: options.resolveOwner }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(logger === undefined ? {} : { logger }),
  });
}
