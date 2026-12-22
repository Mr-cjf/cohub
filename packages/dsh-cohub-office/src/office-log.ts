/**
 * 办公室持久诊断日志（host 侧 JSONL）+ 客户端上报端点。
 *
 * ── 为什么需要它（真机取证结论） ────────────────────────────────────────────────
 * desktop 宿主**不把默认 logger 落盘**：`~/.dsh/logs/` 下 6 个 `.log` 里与 cohub 相关的
 * 9 条全部无关，没有任何 `[cohub office]` 行（另一 fixer 的真机取证）。也就是说
 * `ctx.logger.warn(...)` 只到 stderr，重启后证据全丢——「办公室没有日志可分析」在架构上成立。
 * 因此这里自带一个文件 sink：默认 `dshHomePath("logs", "dsh-cohub", "office.jsonl")`
 * （与 `src/review-store.ts` / `src/env-signatures.ts` 同一套 `<dshHome>` 解析，
 * **不自己拼 `~/.dsh`，也绝不读 auth 文件**）。
 *
 * ── 记录什么（白名单，宁缺毋滥） ────────────────────────────────────────────────
 * 每行固定 8 个字段：`event / timeISO / subsystem / path / stage / status / errorCode /
 * correlationId`。
 * - `path` 只允许 {@link OFFICE_LOG_PATHS} 里的枚举值（客户端可读的逻辑端点名）；
 * - `stage` 只允许 {@link OFFICE_LOG_STAGES}；
 * - `status` 是 HTTP 状态码（无 HTTP 语义时为 null）；
 * - `errorCode` 只允许稳定短码（`^[A-Za-z0-9._-]{1,48}$`）——**原始异常文字、绝对路径、
 *   query、header、token、prompt、图片字节一律不进入这个字段**；
 * - `correlationId` 只接受 UUID（非法即由服务端生成）。
 *
 * ── 写入策略 ──────────────────────────────────────────────────────────────────
 * - 状态去重：同一 `(subsystem, path, stage, status, errorCode)` 只在**首次**与**变化**时落盘，
 *   客户端每 2 秒轮询也不会刷屏；生命周期用 `transition` 模式（只压连续重复），
 *   waiting → ready → removed → rebind 每一步都能定位。
 * - 轮转：单文件超过 {@link OFFICE_LOG_MAX_BYTES}（2MB）时把 `office.jsonl` 挪成
 *   `office.jsonl.1`，最多保留 2 份（总量上限 4MB）。
 * - 隔离：任何写入失败都**不得**影响插件——捕获后降级到 `console.warn("[cohub office] …")`，
 *   并且 `stats().failures` 可查。文件权限按普通用户（创建时 `0o600`，目录 `0o700`）。
 *
 * ── 客户端上报契约（与 `src/client/index.js` 固定一致） ────────────────────────
 * `POST /api/cohub/office/client-log`，`requestBody: "buffered"`：
 * - body 是 ≤2KiB 的 UTF-8 JSON，**只**接受 `event / path / stage / status / errorCode /
 *   correlationId` 六个键（`time` 由服务端盖章、`subsystem` 固定为 `client`，出现即 400）；
 * - 合法 → `204` 无 body；非法 → `400`；超过 2KiB → `413`；
 * - 认证沿宿主 `/api` admission（`connection.fetch.register`，匿名 401 / 非 owner 403），
 *   **支持不了 POST 就不注册**，绝不降级成裸 `webServer` 路由；
 * - 关联 ID 走 `X-Cohub-Office-Id`（合法 UUID 才采用，否则服务端生成），端点自身不写日志
 *   → 无递归上报。
 */
import { appendFileSync, mkdirSync, statSync, renameSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { OFFICE_ROUTE_BASE, type ConnectionLike } from "./office-remote.ts";

/** 客户端上报端点（与客户端 `fetch(..., {method:"POST"})` 固定一致）。 */
export const OFFICE_CLIENT_LOG_PATH = OFFICE_ROUTE_BASE + "/client-log";

/** body 上限（2KiB UTF-8，超过即 413）。 */
export const OFFICE_CLIENT_LOG_MAX_BYTES = 2048;

/** 单文件轮转阈值（2MB）。 */
export const OFFICE_LOG_MAX_BYTES = 2 * 1024 * 1024;

/** 保留的文件份数（`office.jsonl` + `office.jsonl.1`）。 */
export const OFFICE_LOG_MAX_FILES = 2;

/** 客户端可用的关联 ID 头。 */
export const OFFICE_OFFICE_ID_HEADER = "x-cohub-office-id";

/** `path` 白名单：逻辑端点名，不含任何客户端可控的文件系统字符串。 */
export const OFFICE_LOG_PATHS = [
  "assets/deepseek.png",
  "assets/gpt.png",
  "assets/gemini.png",
  // 角色 idle 动画的两条固定路由（与 `office-character-animation-assets.ts` 一一对应）：
  // 只这两个字面量，不是任意 URL/路径，也不含 query 或 token。
  "animations/deepseek-idle.webm",
  "animations/deepseek-idle-poster.png",
  "animations/gpt-idle.webm",
  "animations/gpt-idle-poster.png",
  "roots",
  "snapshot",
  // 全局办公室聚合端点（`GET /api/cohub/office/global-snapshot`）：
  // 客户端上报与 bridge 的服务端诊断共用这一个固定枚举值，避免合法请求被 400。
  "global-snapshot",
  // 会话 → 已授权根绑定端点（`GET /api/cohub/office/session-context`）：
  "session-context",
  "client-log",
  "lifecycle",
] as const;

export type OfficeLogPath = (typeof OFFICE_LOG_PATHS)[number];

/** `stage` 白名单：服务端 `register/read/authorize/snapshot/http` + 生命周期 + 客户端读阶段。 */
export const OFFICE_LOG_STAGES = [
  "waiting",
  // 启动路径三段可真定位：waiting（尚无 connection）→ connready（connection 就绪、路由开始注册）
  // → sessionsready（sessions 就绪，roots/snapshot 状态桥注册）。三者任一停住都能一眼看出卡在哪。
  "connready",
  "ready",
  "sessionsready",
  "removed",
  "rebind",
  "dispose",
  "register",
  "register-failed",
  "read",
  "http",
  "authorize",
  "snapshot",
  "request",
  "content-type",
  // 兼容旧客户端：3.1 之前的 `src/client/index.js` 用 "content" 表示同一阶段
  // （content-type 校验）。两个值都收，避免重载窗口内旧 bundle 的上报被整条丢掉。
  "content",
  "decode",
  "report",
  "invalid",
] as const;

export type OfficeLogStage = (typeof OFFICE_LOG_STAGES)[number];

export type OfficeLogSubsystem = "client" | "server";

/** 一条未盖章的记录（`timeISO` 由 logger 统一填服务端时间）。 */
export interface OfficeLogEntry {
  event: string;
  subsystem: OfficeLogSubsystem;
  path: OfficeLogPath;
  stage: OfficeLogStage;
  status: number | null;
  errorCode: string | null;
  correlationId: string | null;
}

/** 落盘记录（固定字段顺序）。 */
export interface OfficeLogRecord extends OfficeLogEntry {
  timeISO: string;
}

/**
 * 去重模式：
 * - `state`（默认）：同一 `(subsystem,path,stage,status,errorCode)` 只写首次与变化；
 * - `transition`：只压连续重复（生命周期阶段每一步都留痕）；
 * - `always`：不过滤（测试与人工诊断用）。
 */
export type OfficeLogRepeat = "state" | "transition" | "always";

export interface OfficeLoggerOptions {
  /** 覆盖文件路径（测试注入临时目录，避免污染生产日志）。 */
  filePath?: string;
  /** 单文件阈值（默认 {@link OFFICE_LOG_MAX_BYTES}）。 */
  maxBytes?: number;
  /** 保留份数（默认 {@link OFFICE_LOG_MAX_FILES}）。 */
  maxFiles?: number;
  /** 时间来源（测试可控）。 */
  now?: () => Date;
  /** console 兜底目标（默认 `console`，测试可关掉）。 */
  console?: Pick<Console, "warn"> | null;
}

export interface OfficeLoggerStats {
  written: number;
  suppressed: number;
  rotations: number;
  failures: number;
  /** 被丢弃的未知/非法字段个数（有界计数，绝不落原文）。 */
  dropped: number;
}

export interface OfficeLogger {
  /** 实际写入的绝对路径（真机可据此定位证据）。 */
  readonly filePath: string;
  record(entry: OfficeLogEntry, repeat?: OfficeLogRepeat): void;
  /** 累计被丢弃的未知字段数（只计数，绝不把原文写盘或打 console）。 */
  drop(count: number): void;
  stats(): OfficeLoggerStats;
  dispose(): void;
}

/** 缺省日志路径：`<dshHome>/logs/dsh-cohub/office.jsonl`（不读 auth 文件、不自拼 ~/.dsh）。 */
export function officeLogFilePath(): string {
  try {
    return dshHomePath("logs", "dsh-cohub", "office.jsonl");
  } catch {
    // dshHomePath 解析失败（极旧宿主）：退到同目录名的相对路径，绝不抛。
    return "dsh-cohub/office.jsonl";
  }
}

/**
 * 真实生效的日志路径：`COHUB_OFFICE_LOG` 环境变量优先（自动化测试/临时自测用它隔离，
 * 绝不污染生产 `<dshHome>/logs/dsh-cohub/office.jsonl`），否则走宿主 `<dshHome>`。
 */
export function resolveOfficeLogFilePath(): string {
  const override = typeof process !== "undefined" ? process.env?.COHUB_OFFICE_LOG : undefined;
  if (typeof override === "string" && override.trim() !== "") return override;
  return officeLogFilePath();
}

// 允许 `/` 是为了与宿主的稳定业务码（如 `office/asset-unavailable`）对齐；
// 仍拒绝空格 / 反斜杠 / 冒号 / 引号，因此绝对路径（`C:\…`）与原始异常文字进不来。
const CODE_PATTERN = /^[A-Za-z0-9._/-]{1,48}$/;
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const EVENT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,47}$/i;

/**
 * 客户端上报 **event 真值枚举**（= `src/client/index.js` 里 `officeClientLog("…")` 的全部调用点）。
 *
 * 之前只用 `EVENT_PATTERN`（字符集限制）放行，任何 48 字符内的短串都能原样落盘——
 * 那不是白名单，只是一个「别太长」的护栏。现在这里是**有限闭集**：不在表内的事件
 * 统一归一为 {@link OFFICE_CLIENT_LOG_UNKNOWN_EVENT}，**不整条拒绝**（拒绝会让真实诊断归零）。
 * 新增客户端事件时必须同步这里，并在 `test/office-log-contract.ts` 里加一条。
 */
export const OFFICE_CLIENT_LOG_EVENTS = [
  // 素材域（assets/deepseek.png · gpt.png · gemini.png）
  "asset-request",
  "asset-http",
  "asset-content",
  "asset-decoded",
  "asset-error",
  // roots（会话/工作区根）
  "roots-request",
  "roots-http",
  "roots-error",
  // snapshot（办公室状态）
  "snapshot-request",
  "snapshot-http",
  "snapshot-content",
  "snapshot-error",
  // 同源门禁
  "office-url-foreign-origin",
  // 服务端兜底事件名（客户端未声明 event 时使用）
  "office.client.report",
] as const;

/** 未知客户端事件的稳定归一码（不是原始串，长度固定、可聚合）。 */
export const OFFICE_CLIENT_LOG_UNKNOWN_EVENT = "office.client.unknown-event";

/**
 * 客户端上报 **errorCode 真值枚举**：客户端/服务端实际在用的稳定业务码。
 *
 * 覆盖已在用的 content-type / decode / roots / snapshot / asset / retry(`asset-backoff`)
 * 六个诊断域；`office/http-<status>` 是唯一动态族，由 {@link OFFICE_HTTP_CODE_PATTERN} 收口。
 */
export const OFFICE_CLIENT_LOG_ERROR_CODES = [
  // asset 域
  "office/asset-backoff", // retry/退避
  "office/asset-content-type",
  "office/asset-decode",
  "office/asset-eacces",
  "office/asset-enoent",
  "office/asset-forbidden",
  "office/asset-http",
  "office/asset-invalid-path",
  "office/asset-invalid-png",
  "office/asset-read-failed",
  "office/asset-unauthorized",
  "office/asset-unavailable",
  // roots / snapshot 域
  "office/roots-failed",
  "office/roots-timeout",
  // 会话枚举本身不可用（sessions.list 抛错）：roots handler 返回 503，客户端必须能保留真值。
  "office/roots-unavailable",
  "office/snapshot-decode",
  "office/snapshot-failed",
  "office/root-not-authorized",
  "office/root-required",
  // 会话/connection 生命周期
  "office/auth-unavailable",
  "office/connection-removed",
  "office/disposed",
  "office/no-authorizer",
  "office/no-connection",
  "office/no-ctx-inject",
  "office/waiting-connection",
  // 认证 / 路由门禁
  "office/endpoint-missing",
  "office/forbidden",
  "office/owner-required",
  "office/route-register-failed",
  "office/scope-mismatch",
  "office/unauthorized",
  "office/unavailable",
  "office/url-foreign-origin",
  // 上报端点自身的契约错误
  "office/log-invalid",
  "office/log-too-large",
  "office/method-not-allowed",
] as const;

/** 未知客户端业务码的稳定归一码（因此任何未知短串都不会原样落盘）。 */
export const OFFICE_CLIENT_LOG_UNKNOWN_CODE = "office/client-unknown";

/** `office/http-<status>` 动态族的有限形态（3 位状态码或 `unknown`，其余一律归一）。 */
const OFFICE_HTTP_CODE_PATTERN = /^office\/http-(?:[1-5]\d\d|unknown)$/;

/** 客户端 event 归一：未知（含非法字符、缺失）一律回落到固定诊断码。 */
export function normalizeClientEvent(value: unknown): { event: string; known: boolean } {
  if (typeof value === "string" && (OFFICE_CLIENT_LOG_EVENTS as readonly string[]).includes(value)) {
    return { event: value, known: true };
  }
  return { event: OFFICE_CLIENT_LOG_UNKNOWN_EVENT, known: false };
}

/**
 * 客户端 errorCode 归一：枚举内保留；`office/http-<status>` 族保留；其余（含非法字符、
 * 超长、疑似 token/异常原文）→ {@link OFFICE_CLIENT_LOG_UNKNOWN_CODE}，**绝不原样落盘**。
 */
export function normalizeClientErrorCode(value: unknown): { errorCode: string | null; known: boolean } {
  if (value === undefined || value === null || value === "") return { errorCode: null, known: true };
  if (typeof value === "string") {
    if ((OFFICE_CLIENT_LOG_ERROR_CODES as readonly string[]).includes(value)) return { errorCode: value, known: true };
    if (OFFICE_HTTP_CODE_PATTERN.test(value)) return { errorCode: value, known: true };
  }
  return { errorCode: OFFICE_CLIENT_LOG_UNKNOWN_CODE, known: false };
}

/** 校验/收敛 status：只接受 0..599 的整数，其余一律 null（不伪造状态码）。 */
export function normalizeStatus(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 599) return null;
  return value;
}

/** 校验 errorCode：稳定短码；原始异常文字/绝对路径（含 `\`、`:`、空格）一律拒绝。 */
export function normalizeErrorCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return CODE_PATTERN.test(value) ? value : null;
}

/** 校验关联 ID：只接受 UUID（短、无敏感信息）。 */
export function normalizeCorrelationId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return UUID_PATTERN.test(value) ? value.toLowerCase() : null;
}

export function isOfficeLogPath(value: unknown): value is OfficeLogPath {
  return typeof value === "string" && (OFFICE_LOG_PATHS as readonly string[]).includes(value);
}

export function isOfficeLogStage(value: unknown): value is OfficeLogStage {
  return typeof value === "string" && (OFFICE_LOG_STAGES as readonly string[]).includes(value);
}

/**
 * 创建持久 JSONL logger。**永不抛**：文件写失败降级到 console 并计入 `failures`。
 */
export function createOfficeLogger(options: OfficeLoggerOptions = {}): OfficeLogger {
  const filePath = options.filePath ?? resolveOfficeLogFilePath();
  const maxBytes = options.maxBytes ?? OFFICE_LOG_MAX_BYTES;
  const maxFiles = Math.max(2, options.maxFiles ?? OFFICE_LOG_MAX_FILES);
  const now = options.now ?? (() => new Date());
  const consoleSink = options.console === undefined ? console : options.console;

  // 只记「该端点已成功落盘的最近状态」。
  // 旧实现用永久 Map 记忆所有出现过的组合：失败→成功→同种失败 的第二次失败会被永久压掉，
  // 权限/磁盘恢复后同类事件再也不写盘。现在写成功才提交去重键，写失败不提交。
  const lastStateByPath = new Map<string, string>();
  const stats: OfficeLoggerStats = { written: 0, suppressed: 0, rotations: 0, failures: 0, dropped: 0 };
  let lastKey = "";
  let disposed = false;
  let size = -1;

  function currentSize(): number {
    if (size >= 0) return size;
    try {
      size = statSync(filePath).size;
    } catch {
      size = 0;
    }
    return size;
  }

  /** 轮转：office.jsonl → office.jsonl.1（旧的 .1 删除），最多 maxFiles 份。 */
  function rotate(): void {
    try {
      for (let index = maxFiles - 1; index >= 1; index -= 1) {
        const target = filePath + "." + index;
        try {
          if (index === maxFiles - 1) unlinkSync(target);
        } catch { /* 不存在 */ }
        try {
          renameSync(filePath + (index === 1 ? "" : "." + (index - 1)), target);
        } catch { /* 源不存在 */ }
      }
      stats.rotations += 1;
      size = 0;
    } catch (error) {
      // 轮转失败不阻塞写入，但绝不谎报成功：size 置 -1 让下次按真实文件大小重算，
      // 失败计入 stats 并限频提示（否则文件无限增长却没有任何痕迹）。
      size = -1;
      stats.failures += 1;
      warnRotateFailed(error);
    }
  }

  /** 只输出稳定 errno（EACCES / ENOSPC …）：原始 message 可能含用户名或绝对路径。 */
  function stableErrno(error: unknown): string {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(code) ? code : "EUNKNOWN";
  }

  let lastRotateWarnAt = 0;

  /** 轮转失败限频提示（60s 一次）：只给 errno，绝不含绝对路径。 */
  function warnRotateFailed(error: unknown): void {
    const stamp = now().getTime();
    if (stamp - lastRotateWarnAt < 60000) return;
    lastRotateWarnAt = stamp;
    try {
      consoleSink?.warn?.("[cohub office] 日志轮转失败，继续追加，errno=" + stableErrno(error));
    } catch { /* console 也不可用时放弃提示 */ }
  }

  function fallback(line: string, error: unknown): void {
    stats.failures += 1;
    try {
      consoleSink?.warn?.("[cohub office] 日志写入失败（已降级到 console），errno=" + stableErrno(error) + "：" + line);
    } catch { /* console 也不可用时彻底放弃 */ }
  }

  function record(entry: OfficeLogEntry, repeat: OfficeLogRepeat = "state"): void {
    if (disposed) return;
    // 白名单收敛：字段不合法就不写（宁缺毋滥，避免把敏感原文带进磁盘）。
    if (!isOfficeLogPath(entry?.path)) return;
    if (!isOfficeLogStage(entry?.stage)) return;
    const event = typeof entry.event === "string" && EVENT_PATTERN.test(entry.event) ? entry.event : "office.event";
    const subsystem: OfficeLogSubsystem = entry.subsystem === "client" ? "client" : "server";
    const status = normalizeStatus(entry.status);
    const errorCode = normalizeErrorCode(entry.errorCode);
    const correlationId = normalizeCorrelationId(entry.correlationId) ?? randomUUID();

    const dedupeKey = [entry.path, entry.stage, status === null ? "-" : String(status), errorCode ?? "-"].join("|");
    // 去重键必须带上 event：roots 诊断在同一 path/stage 下用多条计数事件（raw-live / valid /
    // rejected-<reason> / output）表达不同维度，若共用一个键会互相压制，只剩最后一条。
    const stateKey = entry.path + "|" + event;
    if (repeat !== "always") {
      if (repeat === "state") {
        if (lastStateByPath.get(stateKey) === dedupeKey) {
          stats.suppressed += 1;
          return;
        }
      } else if (dedupeKey === lastKey) {
        stats.suppressed += 1;
        return;
      }
    }
    lastKey = dedupeKey;

    const value: OfficeLogRecord = {
      event,
      timeISO: now().toISOString(),
      subsystem,
      path: entry.path,
      stage: entry.stage,
      status,
      errorCode,
      correlationId,
    };
    const line = JSON.stringify(value);
    try {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      if (currentSize() >= maxBytes) rotate();
      appendFileSync(filePath, line + "\n", { encoding: "utf8", mode: 0o600 });
      const added = Buffer.byteLength(line, "utf8") + 1;
      size = (size < 0 ? 0 : size) + added;
      stats.written += 1;
      // 只有真正落盘才提交去重键：写失败后同一事件下次还能再试。
      if (repeat === "state") lastStateByPath.set(stateKey, dedupeKey);
    } catch (error) {
      fallback(line, error);
    }
  }

  return {
    filePath,
    record,
    drop(count: number) {
      if (!Number.isFinite(count) || count <= 0) return;
      stats.dropped = Math.min(stats.dropped + Math.floor(count), 1000000);
    },
    stats: () => ({ ...stats }),
    dispose() {
      disposed = true;
    },
  };
}

/** 客户端上报的响应：204 无 body / 400 / 413 / 405。 */
function noContent(): Response {
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

function badRequest(message: string): Response {
  return new Response(JSON.stringify({ ok: false, error: { code: "office/log-invalid", message } }), {
    status: 400,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function tooLarge(): Response {
  return new Response(JSON.stringify({ ok: false, error: { code: "office/log-too-large", message: "上报体超过 2KiB" } }), {
    status: 413,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

const CLIENT_ALLOWED_KEYS = new Set(["event", "path", "stage", "status", "errorCode", "correlationId"]);

export interface OfficeClientLogOptions {
  logger: OfficeLogger;
  /** body 上限覆盖（测试用）。 */
  maxBodyBytes?: number;
}

export interface OfficeClientLogHandler {
  handle(request: Request): Promise<Response>;
}

/**
 * 客户端上报的校验器。**只**接受白名单字段与枚举；`time` 一律服务端盖章；
 * 非法路径（含绝对路径）、原始异常文字、未知字段都返回 400，不落盘正文。
 */
export function createOfficeClientLogHandler(options: OfficeClientLogOptions): OfficeClientLogHandler {
  const { logger } = options;
  const maxBody = options.maxBodyBytes ?? OFFICE_CLIENT_LOG_MAX_BYTES;

  return {
    async handle(request: Request): Promise<Response> {
      if (request.method !== "POST") {
        return new Response(JSON.stringify({ ok: false, error: { code: "office/method-not-allowed", message: "只支持 POST" } }), {
          status: 405,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        });
      }
      const declared = request.headers.get("content-length");
      if (declared !== null && Number(declared) > maxBody) {
        logger.record({
          event: "office.client.report",
          subsystem: "client",
          path: "client-log",
          stage: "invalid",
          status: 413,
          errorCode: "office/log-too-large",
          correlationId: null,
        }, "state");
        return tooLarge();
      }
      let text = "";
      try {
        text = await request.text();
      } catch {
        return badRequest("无法读取请求体");
      }
      if (new TextEncoder().encode(text).byteLength > maxBody) {
        logger.record({
          event: "office.client.report",
          subsystem: "client",
          path: "client-log",
          stage: "invalid",
          status: 413,
          errorCode: "office/log-too-large",
          correlationId: null,
        }, "state");
        return tooLarge();
      }
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        return badRequest("请求体不是合法 JSON");
      }
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
        return badRequest("请求体必须是 JSON 对象");
      }
      // 未知字段（time / metadata / extra / subsystem / prompt / query / token …）只丢弃不 400：
      // 整条 400 会让真实诊断再次归零（真机「一条日志都没有」的原始形态）。
      // 丢弃数只做有界计数，绝不把未知字段原文写盘或打 console。
      const record = payload as Record<string, unknown>;
      let ignoredFieldCount = 0;
      for (const key of Object.keys(record)) {
        if (!CLIENT_ALLOWED_KEYS.has(key)) ignoredFieldCount += 1;
      }
      if (ignoredFieldCount > 0) logger.drop(ignoredFieldCount);
      if (!isOfficeLogPath(record.path)) return badRequest("path 不在白名单内");
      if (!isOfficeLogStage(record.stage)) return badRequest("stage 不在白名单内");
      let status: number | null = null;
      if (record.status !== undefined && record.status !== null) {
        status = normalizeStatus(record.status);
        if (status === null) return badRequest("status 必须是 0..599 的整数");
      }
      // 空串 = 「本阶段没有错误码」，不是非法值：旧客户端对成功路径就发 `errorCode: ""`。
      // 若把它判 400，成功路径的诊断会整条丢失（真机「日志一条都没有」的直接原因之一）。
      // 非枚举值不再 400：归一成正面的稳定 unknown 诊断码（原样字符串绝不落盘），
      // 这样「未知码」本身仍是一条可聚合的证据，而不是把整条日志丢掉。
      const normalizedCode = normalizeClientErrorCode(record.errorCode);
      const errorCode = normalizedCode.errorCode;
      let correlationId: string | null = null;
      if (record.correlationId !== undefined && record.correlationId !== null && record.correlationId !== "") {
        correlationId = normalizeCorrelationId(record.correlationId);
        if (correlationId === null) return badRequest("correlationId 必须是 UUID");
      }
      // 客户端事件名只接受 {@link OFFICE_CLIENT_LOG_EVENTS} 闭集；未知事件归一为固定诊断码
      // （此前仅受字符集正则约束，任何短串都能原样落盘，不是真白名单）。
      const normalizedEvent = normalizeClientEvent(record.event);
      if (!normalizedEvent.known || !normalizedCode.known) {
        // 只做有界计数，绝不把未知原文写盘或打 console。
        logger.drop(1);
      }
      // 端点自身不写日志 → 无递归上报；time 用服务端时间。
      const headerId = normalizeCorrelationId(request.headers.get(OFFICE_OFFICE_ID_HEADER));
      logger.record({
        event: normalizedEvent.event,
        subsystem: "client",
        path: record.path,
        stage: record.stage,
        status,
        errorCode,
        correlationId: correlationId ?? headerId,
      }, "state");
      return noContent();
    },
  };
}

export interface OfficeClientLogOptionsBridgeOptions {
  /** 调用方显式传入的 connection（由 `ctx.inject(['connection'])` 子作用域给出）。 */
  connection?: ConnectionLike | null;
  logger: OfficeLogger;
  /** 只注册到别的前缀（测试用）。 */
  routeBase?: string;
  /** body 上限覆盖（测试用）。 */
  maxBodyBytes?: number;
}

export interface OfficeClientLogBridge {
  readonly paths: readonly string[];
  readonly registered: boolean;
  readonly unavailableReason: string;
  dispose(): void;
}

function runDisposers(list: Array<() => void | Promise<void>>): void {
  for (const off of list) {
    try {
      const result = off();
      if (result !== null && typeof result === "object" && typeof (result as Promise<void>).catch === "function") {
        void (result as Promise<void>).catch(() => { /* 已移除 */ });
      }
    } catch { /* 已移除 */ }
  }
}

/**
 * 注册 `POST /api/cohub/office/client-log`。
 *
 * 只在拿到宿主 `connection.fetch.register` 时注册（认证/owner 门禁由宿主 `/api` handler 执行）；
 * 拿不到就**不注册**——绝不降级成裸 `webServer` 路由。
 */
export function applyOfficeClientLog(ctx: any, options: OfficeClientLogOptionsBridgeOptions): OfficeClientLogBridge {
  const path = (options.routeBase ?? OFFICE_ROUTE_BASE).replace(/\/+$/, "") + "/client-log";
  const disposers: Array<() => void | Promise<void>> = [];
  const handler = createOfficeClientLogHandler({
    logger: options.logger,
    maxBodyBytes: options.maxBodyBytes,
  });
  let registered = false;
  let disposed = false;
  let unavailableReason = "";

  /**
   * 注册失败的**稳定错误码**：只取宿主 errno（`EACCES` / `ENOSPC` / `ERR_…`），
   * 绝不用 `error.message`（可能含绝对路径、用户名、插件目录），也绝不写原始异常。
   */
  function stableRegisterFailure(error: unknown): { errno: string; errorCode: string } {
    const carried = error as { code?: unknown } | null;
    const code = typeof carried?.code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(carried.code) ? carried.code : "";
    if (code === "") return { errno: "EUNKNOWN", errorCode: "office/route-register-failed" };
    return { errno: code, errorCode: "office/register-failed-" + code };
  }

  /**
   * 把「路由注册失败」写成 JSONL 行。**这就是原先的日志缺口**：以前只把原因存进
   * `bridge.unavailableReason`（内存字符串），进程一退出证据就消失，于是真机上只看到
   * 「图片/状态全不可用」而 office.jsonl 里查不到任何根因。
   */
  function recordRegisterFailed(errorCode: string): void {
    try {
      options.logger.record({
        event: "office.client-log.register-failed",
        subsystem: "server",
        path: "client-log",
        stage: "register-failed",
        status: null,
        errorCode,
        correlationId: null,
      }, "state");
    } catch { /* 日志失败的兜底在 logger 内部，这里不再抛 */ }
  }

  // 调用方显式传入 connection（office-runtime 的 connection 子作用域）；未传时按请求/安装时读取一次兜底。
  const connection: ConnectionLike | null = options.connection !== undefined
    ? options.connection
    : (typeof ctx?.reflect?.get === "function" ? ctx.reflect.get("connection", false) ?? null : null);

  if (connection === null || typeof connection.fetch?.register !== "function") {
    unavailableReason = "connection.fetch 不可用（client-log 端点不注册，也不降级成裸 webServer 路由）";
    recordRegisterFailed("office/no-connection");
  } else {
    try {
      const off = connection.fetch.register({
        path,
        methods: ["POST"],
        requestBody: "buffered",
        fetch: (request) => handler.handle(request),
      });
      if (typeof off === "function") disposers.push(off as () => void | Promise<void>);
      registered = true;
    } catch (error) {
      runDisposers(disposers.splice(0));
      registered = false;
      const failure = stableRegisterFailure(error);
      unavailableReason = "connection.fetch.register 失败（errno=" + failure.errno + "）";
      recordRegisterFailed(failure.errorCode);
    }
  }

  const bridge: OfficeClientLogBridge = {
    paths: registered ? [path] : [],
    get registered() {
      return registered;
    },
    get unavailableReason() {
      return unavailableReason;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      runDisposers(disposers.splice(0));
      registered = false;
    },
  };

  if (registered && typeof ctx?.effect === "function") {
    try {
      ctx.effect(() => () => bridge.dispose(), "cohub: office client log");
    } catch { /* effect 不可用不影响注册结果 */ }
  }
  return bridge;
}
