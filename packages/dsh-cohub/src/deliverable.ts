// src/deliverable.ts —— 子代理「固定交付文件」（由运行时保证写出，不依赖提示词）
//
// 目标：每个子代理任务结束时，运行时代码自动把**未裁剪的完整正文**写到确定路径：
//   <workspace>/.cohub/deliverables/<taskId 消毒>#<attempt>.md
// 父代理不必「找文件」：回执（delegate / delegate_batch / 控制表 settle）里带结构化字段
// `deliverable { path, bytes, exists }`，直接按路径 read 即可。
//
// 纪律（与 review-index.ts / result-budget.ts 同风格）：
//   · fail-soft：写失败绝不抛错、绝不改任务终态 —— 返回 exists:false + error，并调 onWarn；
//   · 原子写：mkdir -p → <path>.tmp-<pid>-<ts> → rename（不留半写文件）；
//   · 路径安全：taskId 严格消毒（非 [A-Za-z0-9._-] 一律换 `_`，禁止 `..`，空则 `task`），
//     文件名不含分隔符 → 不可能穿越目录；
//   · 无 workspace（拿不到可信 cwd）→ 降级到 <dshHome>/cohub/deliverables/ 并标 degraded:true；
//   · 头部是 HTML 注释块（人读可见、Markdown 渲染不显示），带 taskId / skill / attempt /
//     stopReason / truncated / status / writtenAt / promptDigest。
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";

/** 交付文件名里的 taskId 允许字符（其余一律替换为下划线） */
const SAFE_TASK_ID = /[^A-Za-z0-9._-]/g;

/** 头部版本标记（HTML 注释首行） */
export const DELIVERABLE_HEADER_VERSION = "v1";

/** 交付文件的元信息（结构化回执字段；绝不参与文本预算裁剪） */
export interface DeliverableInfo {
  /** 交付文件绝对路径（写失败时也给出「本应写入」的路径，便于排查） */
  path: string;
  /** 实际写入的字节数（UTF-8，含头部）；写失败为 0 */
  bytes: number;
  /** 文件是否真的写成功（false = 写了但失败，见 error） */
  exists: boolean;
  /** 任务终态 stopReason（completed / max-tokens / failed / timeout / aborted …） */
  stopReason?: string;
  /** true = 没有可信 workspace，已降级写入 DSH 主目录 */
  degraded?: boolean;
  /** 写失败原因（exists=false 时给出；不抛错） */
  error?: string;
}

/** 交付路径解析结果（deliverablePathFor 的返回值） */
export interface DeliverableLocation {
  /** 绝对路径 */
  path: string;
  /** true = 降级到 DSH 主目录（workspace 缺失/不可用） */
  degraded: boolean;
}

/** taskId 消毒：非 [A-Za-z0-9._-] 换 `_`；禁止 `..`；首尾点/下划线归一；空则 `task` */
export function sanitizeDeliverableTaskId(taskId: unknown): string {
  const raw = typeof taskId === "string"
    ? taskId
    : (taskId === undefined || taskId === null ? "" : String(taskId));
  let safe = raw.replace(SAFE_TASK_ID, "_");
  // 防路径穿越：连续点归一（".." / "..." → "_"）。
  safe = safe.replace(/\.{2,}/g, "_");
  // 首尾的点/下划线归一到单个下划线（避免生成为隐藏文件或 "." / ".."）。
  safe = safe.replace(/^[._]+/, "_").replace(/[._]+$/, "_");
  if (safe.length === 0) safe = "task";
  return safe;
}

/** attempt 归一：恒为 ≥ 1 的整数（非法值回退 1） */
export function normalizeDeliverableAttempt(attempt: unknown): number {
  const n = typeof attempt === "number" ? attempt : Number(attempt);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.trunc(n);
}

/** 交付文件名：`<消毒 taskId>#<attempt>.md`（不含任何路径分隔符） */
export function deliverableFileName(taskId: unknown, attempt: unknown): string {
  return sanitizeDeliverableTaskId(taskId) + "#" + normalizeDeliverableAttempt(attempt) + ".md";
}

/**
 * 交付文件路径：
 *   · 有 workspace → `<workspace>/.cohub/deliverables/<file>`
 *   · 无 workspace → 降级 `<dshHome>/cohub/deliverables/<file>`（degraded:true）
 */
export function deliverablePathFor(
  workspace: string | null | undefined,
  taskId: unknown,
  attempt: unknown,
): DeliverableLocation {
  const fileName = deliverableFileName(taskId, attempt);
  const ws = typeof workspace === "string" ? workspace.trim() : "";
  if (ws.length > 0) {
    return { path: join(ws, ".cohub", "deliverables", fileName), degraded: false };
  }
  return { path: join(dshHomePath("cohub", "deliverables"), fileName), degraded: true };
}

/** 单行化（头部字段值安全：压空白、打断注释结束标记、截断到合理长度） */
function oneLine(value: unknown, max = 200): string {
  const text = typeof value === "string"
    ? value
    : (value === undefined || value === null ? "" : String(value));
  const flat = text.replace(/\s+/g, " ").replace(/-->/g, "-- >").trim();
  return flat.length > max ? flat.slice(0, max) + "…" : flat;
}

/** 头部输入 */
export interface DeliverableHeaderInput {
  taskId: unknown;
  skill?: string;
  attempt: unknown;
  stopReason?: string;
  truncated?: boolean;
  status?: string;
  /** ISO 时间（已经格式化） */
  writtenAt: string;
  promptDigest?: string;
}

/** 固定头部（HTML 注释块）：人读可见、Markdown 渲染隐藏 */
export function buildDeliverableHeader(input: DeliverableHeaderInput): string {
  const lines: string[] = ["<!-- cohub-deliverable " + DELIVERABLE_HEADER_VERSION];
  lines.push("taskId: " + oneLine(input.taskId));
  lines.push("skill: " + oneLine(input.skill ?? "-"));
  lines.push("attempt: " + normalizeDeliverableAttempt(input.attempt));
  lines.push("stopReason: " + oneLine(input.stopReason ?? "-"));
  lines.push("truncated: " + (input.truncated === true ? "true" : "false"));
  lines.push("status: " + oneLine(input.status ?? "-"));
  lines.push("writtenAt: " + oneLine(input.writtenAt, 64));
  if (typeof input.promptDigest === "string" && input.promptDigest.length > 0) {
    lines.push("promptDigest: " + oneLine(input.promptDigest, 64));
  }
  lines.push("-->");
  return lines.join("\n");
}

/** 写交付文件的入参 */
export interface WriteDeliverableOptions {
  /** 可信 workspace（缺失 → 降级 DSH 主目录并标 degraded） */
  workspace?: string | null;
  taskId: unknown;
  /** 1-based attempt */
  attempt: unknown;
  skill?: string;
  stopReason?: string;
  /** 是否因输出上限（max-tokens）被截断（正文是 partial） */
  truncated?: boolean;
  /** 终态类别（completed / failed / cancelled / timeout / aborted …） */
  status?: string;
  /** 未裁剪的完整正文（原样写入，不做预算裁剪） */
  content: string;
  /** 提示词摘要（如 sha256 前 16 位） */
  promptDigest?: string;
  /** 可注入的写入时刻（默认 now；测试用） */
  writtenAt?: string | Date;
  /** 写失败提示通道（不传则静默；绝不抛错） */
  onWarn?: (message: string) => void;
}

/**
 * 写固定交付文件（原子写 + fail-soft）。
 * @returns 结构化元信息（写失败也返回，exists:false + error；绝不抛错）
 */
export function writeDeliverable(opts: WriteDeliverableOptions): DeliverableInfo {
  const attempt = normalizeDeliverableAttempt(opts.attempt);
  const location = deliverablePathFor(opts.workspace, opts.taskId, attempt);
  const stopReason = typeof opts.stopReason === "string" && opts.stopReason.length > 0
    ? opts.stopReason
    : undefined;
  const base: DeliverableInfo = {
    path: location.path,
    bytes: 0,
    exists: false,
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(location.degraded ? { degraded: true } : {}),
  };
  try {
    const writtenAt = opts.writtenAt instanceof Date
      ? opts.writtenAt.toISOString()
      : (typeof opts.writtenAt === "string" && opts.writtenAt.length > 0 ? opts.writtenAt : new Date().toISOString());
    const header = buildDeliverableHeader({
      taskId: opts.taskId,
      attempt,
      writtenAt,
      ...(opts.skill === undefined ? {} : { skill: opts.skill }),
      ...(stopReason === undefined ? {} : { stopReason }),
      ...(opts.truncated === true ? { truncated: true } : {}),
      ...(opts.status === undefined ? {} : { status: opts.status }),
      ...(opts.promptDigest === undefined ? {} : { promptDigest: opts.promptDigest }),
    });
    const text = header + "\n\n" + (typeof opts.content === "string" ? opts.content : String(opts.content ?? ""));
    // 原子写：mkdir -p → 临时文件 → rename 替换同一路径（同 taskId+attempt 的补写覆盖同一文件）。
    const tmp = location.path + ".tmp-" + process.pid + "-" + Date.now() + "-"
      + Math.random().toString(36).slice(2, 8);
    mkdirSync(dirname(location.path), { recursive: true });
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, location.path);
    return { ...base, bytes: Buffer.byteLength(text, "utf8"), exists: true };
  } catch (error) {
    const message = String((error as any)?.message ?? error);
    try {
      opts.onWarn?.("[cohub deliverable] 交付文件写入失败（不阻断任务）：" + location.path + "：" + message);
    } catch { /* 提示通道异常不影响主流程 */ }
    return { ...base, bytes: 0, exists: false, error: String(error) };
  }
}

/** 提示词摘要：sha256 前 16 位（空/未传 → undefined，不写该行） */
export function deliverablePromptDigest(content: unknown): string | undefined {
  if (typeof content !== "string" || content.length === 0) return undefined;
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

/**
 * 回执里的固定头部行（**不参与文本预算裁剪**，由调用方拼在 budgeted 文本之外；行尾不带换行）。
 *   · 写成功：`交付文件: <path>（<bytes> bytes，存在）`
 *   · 写失败：`交付文件写入失败: <path>（<error>）`
 * 未传信息时返回空串（逐字节兼容）。
 */
export function formatDeliverableReceiptLine(info: DeliverableInfo | undefined): string {
  if (info === undefined || info === null) return "";
  if (info.exists) {
    const degraded = info.degraded === true ? "，降级到 DSH 主目录" : "";
    return "交付文件: " + info.path + "（" + info.bytes + " bytes，存在" + degraded + "）";
  }
  const reason = typeof info.error === "string" && info.error.length > 0
    ? "（" + oneLine(info.error, 120) + "）"
    : "";
  return "交付文件写入失败: " + info.path + reason;
}

/**
 * 可信 workspace 解析（交付文件用）：与 graphify 的 resolveTrustedCwd 同一口径，
 * 但不做 realpath（写盘路径保持调用方看到的样子）：
 *   1. `workingDirectory.get(session)`（官方读法，零 IO）—— 必须绝对路径；
 *   2. 会话 header 的 cwd / workingDirectory / projectPath —— 必须绝对路径；
 *   3. 都没有 → undefined（由 writeDeliverable 降级到 DSH 主目录并标 degraded）。
 * 注意：**不接收模型自报路径**，也不拿进程 cwd 猜工作目录。
 */
export function resolveDeliverableWorkspace(ctx: any, agent: any): string | undefined {
  const session = agent?.session;
  try {
    const service = ctx?.reflect?.get?.("workingDirectory", false)
      ?? (typeof ctx?.get === "function" ? ctx.get("workingDirectory") : undefined);
    if (service && typeof service.get === "function" && session !== undefined) {
      const value = service.get(session);
      if (typeof value === "string" && value.trim().length > 0 && isAbsolute(value.trim())) {
        return value.trim();
      }
    }
  } catch { /* 服务不可用 / session 形状不符：落下一档 */ }
  const header = session?.header;
  for (const key of ["cwd", "workingDirectory", "projectPath"]) {
    const value = header?.[key];
    if (typeof value === "string" && value.trim().length > 0 && isAbsolute(value.trim())) {
      return value.trim();
    }
  }
  return undefined;
}
