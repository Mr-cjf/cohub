/**
 * Claude-Office **原生素材**的真实分发（host 侧，MIT 公开清单）。
 *
 * ── 契约（与 Web 客户端 `OfficeRoot` 的 `assetUrl` prop 固定一致） ─────────────
 *   GET/HEAD /api/cohub/office/assets/claude-office/<rel>
 *   例如 `rooms/office-day.png`、`sprites/characters/Claude-1-front-left-walk1.webp`
 *
 *   200 → Content-Type = 清单里的**准确** MIME（image/png · image/webp），
 *         Cache-Control: private, max-age=600，X-Content-Type-Options: nosniff，
 *         Content-Length = 清单记录字节数，body = 本地原始字节（HEAD 无 body）
 *   缺图/损坏 → 404 同一份受控信封（`office/asset-unavailable`）
 *
 * ── 为什么是「逐条精确 allowlist」而不是前缀通配 ──────────────────────────────
 * 清单 `assets.generated.json`（由 `scripts/gen-office-assets.mjs` 从
 * `vendor/claude-office/public/` 生成，127 条，含 path/mime/bytes/sha256/source）是**唯一**
 * 的事实来源。注册时为每条 rel 建一条**精确 path** 路由，`rel` 被闭包进 handler：
 *   - 客户端的 pathname 只用来命中宿主路由表，**不参与文件定位**；
 *   - query（`?file=../../etc/passwd`）完全不读；
 *   - `%2e%2e%2f` 之类的编码遍历在 register 阶段就不存在对应路由（404），即使命中也不会被
 *     拼进路径（rel 来自模块内审核结果，不是 request.url）；
 *   - 再叠一层防御：`resolve(publicDir, rel)` 必须仍位于 public 目录内，否则按「无资源」处理。
 * 因此**不开目录列举、不提供服务任意文件**。
 *
 * ── MIME 门禁 ────────────────────────────────────────────────────────────────
 * 只分发位图（png/webp/jpeg/gif/avif）。清单里若出现 `text/html` / JS / CSS / JSON /
 * `image/svg+xml`（可内联脚本）一律 **skip 不注册**，并把跳过数记成一条汇总诊断——
 * 不因为清单被污染就对外提供可执行内容。当前清单实测只有 59 PNG + 68 WebP。
 *
 * ── 认证 ────────────────────────────────────────────────────────────────────
 * 只走 `connection.fetch.register`：路由由宿主 `/api` handler 分发，匿名 401 / 非 owner 403
 * 由宿主 `connection.admit` + 共享 Fetch handler 完成（`src/office-assets.ts` 顶部同一份取证）。
 * **禁止**降级到 `webServer.exact`（安装态 exact 路由先于 `/api` 前缀匹配且不认证）。
 *
 * ── 失败隔离 ────────────────────────────────────────────────────────────────
 * - 清单缺失/不可解析 → 0 条路由 + 一条稳定码日志，办公室其余功能（roots/snapshot/client-log/
 *   三张社区图集/delegate）全部照常；
 * - 第 N 条注册失败 → 只撤销**本组**已注册的路由（组内回滚），绝不触碰其它 bridge 的路由；
 * - 单条素材读失败（ENOENT/EACCES/字节数不符/签名不符）→ 该请求 404，不影响其它素材与其它路由。
 */
import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { OFFICE_ASSETS_BASE } from "./office-assets.ts";
import type { ConnectionLike } from "./office-remote.ts";
import type { OfficeLogPath, OfficeLogStage } from "./office-log.ts";

/** 原生素材端点根路径（**不含**尾斜杠；客户端 `assetUrl` prop 用同一个值）。 */
export const OFFICE_UPSTREAM_ASSETS_BASE = OFFICE_ASSETS_BASE + "/claude-office";

/** 清单文件名（包根，与 `lib/index.js` 同层，因此 src 与构建产物解析到同一份文件）。 */
export const OFFICE_UPSTREAM_MANIFEST_FILE = "assets.generated.json";

/** 允许对外分发的 MIME 闭集（位图；**不含** svg / html / js / css / json）。 */
export const OFFICE_UPSTREAM_MIME_ALLOW: readonly string[] = Object.freeze([
  "image/png",
  "image/webp",
  "image/jpeg",
  "image/gif",
  "image/avif",
]);

/** 单条 rel 的长度上限（清单里最长的一条 54 字符，留足余量）。 */
const REL_MAX_LENGTH = 200;

/** 单段允许的字符集（上游美术文件名只用字母数字/点/下划线/连字符/空格）。 */
const SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/;

/** 缓存控制：vendor 素材按版本固定，但路径不含内容 hash，故不给 immutable。 */
const CACHE_CONTROL = "private, max-age=600";

/** 一条已审核通过的素材。 */
export interface OfficeUpstreamAssetEntry {
  /** 相对 `vendor/claude-office/public/` 的 posix 路径（已审核）。 */
  readonly rel: string;
  /** 精确端点路径（`/api/cohub/office/assets/claude-office/<rel>`）。 */
  readonly route: string;
  /** 清单记录的 MIME（位图闭集内）。 */
  readonly mime: string;
  /** 清单记录的字节数（用于 Content-Length 与完整性校验）。 */
  readonly bytes: number;
  /** 清单记录的 sha256（仅用于 allowlist 指纹，不逐请求校验）。 */
  readonly sha256: string;
}

/** 清单加载结果（**永不抛**）。 */
export interface OfficeUpstreamManifest {
  readonly entries: readonly OfficeUpstreamAssetEntry[];
  /** 清单里未通过审核（MIME 不在闭集 / rel 不安全 / 字段不全）的条目数。 */
  readonly skipped: number;
  /** 清单原始条目数（entries.length + skipped）。 */
  readonly total: number;
  /** allowlist 指纹：规范化条目集的 sha256（变更即指纹变化，供报告/排查用）。 */
  readonly sourceSha256: string;
  /** 加载失败时的稳定短码（`office/upstream-manifest-missing` 等），成功为 null。 */
  readonly error: string | null;
}

/** 审核一条 rel：拒绝绝对路径、反斜杠、`..`、隐藏段、`?`/`#`/`%`（编码遍历）、非法字符。 */
export function auditOfficeUpstreamRel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const rel = value;
  if (rel === "" || rel.length > REL_MAX_LENGTH) return null;
  if (rel.startsWith("/")) return null;
  if (rel.includes("\\") || rel.includes("//")) return null;
  if (rel.includes("?") || rel.includes("#") || rel.includes("%")) return null;
  if (/[\u0000-\u001f\u007f]/.test(rel)) return null;
  for (const segment of rel.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return null;
    if (!SEGMENT_PATTERN.test(segment)) return null;
  }
  return rel;
}

/** 包内 public 目录：`src/office-upstream-assets.ts` 与 `lib/index.js` 都在包根下一层。 */
export function officeUpstreamPublicDirectory(): string {
  return fileURLToPath(new URL("../vendor/claude-office/public/", import.meta.url));
}

/** 包根清单文件：与 {@link officeUpstreamPublicDirectory} 同一层推导。 */
export function officeUpstreamManifestPath(): string {
  return fileURLToPath(new URL("../" + OFFICE_UPSTREAM_MANIFEST_FILE, import.meta.url));
}

/** 规范化条目集 → 稳定指纹（空清单为空串，不伪造 hash）。 */
function fingerprint(entries: readonly OfficeUpstreamAssetEntry[]): string {
  if (entries.length === 0) return "";
  const canonical = entries
    .map((entry) => [entry.rel, entry.mime, String(entry.bytes), entry.sha256].join("\u0000"))
    .sort()
    .join("\n");
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** 把一条清单记录审核成 {@link OfficeUpstreamAssetEntry}（不通过返回 null）。 */
function auditEntry(
  record: unknown,
  base: string,
): OfficeUpstreamAssetEntry | null {
  if (record === null || typeof record !== "object") return null;
  const raw = record as Record<string, unknown>;
  const rel = auditOfficeUpstreamRel(raw.path);
  if (rel === null) return null;
  const mime = typeof raw.mime === "string" ? raw.mime.trim().toLowerCase() : "";
  if (!OFFICE_UPSTREAM_MIME_ALLOW.includes(mime)) return null;
  const bytes = typeof raw.bytes === "number" && Number.isInteger(raw.bytes) && raw.bytes > 0 ? raw.bytes : 0;
  if (bytes === 0) return null;
  const sha256 = typeof raw.sha256 === "string" && /^[0-9a-f]{64}$/.test(raw.sha256) ? raw.sha256 : "";
  if (sha256 === "") return null;
  return { rel, route: base + "/" + rel, mime, bytes, sha256 };
}

/**
 * 从包根清单构造审核后的 allowlist。纯函数（不做 IO），便于测试注入。
 *
 * @param parsed 已经 `JSON.parse` 过的清单值（期望数组）
 * @param base   端点前缀（不带尾斜杠）
 */
export function buildOfficeUpstreamManifest(parsed: unknown, base = OFFICE_UPSTREAM_ASSETS_BASE): OfficeUpstreamManifest {
  const prefix = base.replace(/\/+$/, "");
  if (!Array.isArray(parsed)) {
    return { entries: [], skipped: 0, total: 0, sourceSha256: "", error: "office/upstream-manifest-invalid" };
  }
  const entries: OfficeUpstreamAssetEntry[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const record of parsed) {
    const entry = auditEntry(record, prefix);
    // 重复 rel 只保留第一条（避免同一 path 注册两次导致整组回滚）。
    if (entry === null || seen.has(entry.route)) {
      skipped += 1;
      continue;
    }
    seen.add(entry.route);
    entries.push(entry);
  }
  // 注册顺序按 rel 排序：与文件系统遍历顺序解耦，可复现、可断言。
  entries.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
  return {
    entries,
    skipped,
    total: parsed.length,
    sourceSha256: fingerprint(entries),
    error: null,
  };
}

let cachedManifest: OfficeUpstreamManifest | null = null;

/** 清空清单缓存（测试用：验证不同清单/缺失清单的装配行为）。 */
export function resetOfficeUpstreamManifestCache(): void {
  cachedManifest = null;
}

/** 读取并审核包根清单（同步、只读一次、**永不抛**）。 */
export function loadOfficeUpstreamManifest(base = OFFICE_UPSTREAM_ASSETS_BASE): OfficeUpstreamManifest {
  if (cachedManifest !== null) return cachedManifest;
  let manifest: OfficeUpstreamManifest;
  try {
    const text = readFileSync(officeUpstreamManifestPath(), "utf8");
    manifest = buildOfficeUpstreamManifest(JSON.parse(text), base);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    manifest = {
      entries: [],
      skipped: 0,
      total: 0,
      sourceSha256: "",
      error: code === "ENOENT"
        ? "office/upstream-manifest-missing"
        : "office/upstream-manifest-invalid",
    };
  }
  cachedManifest = manifest;
  return manifest;
}

/** 诊断事件（与 `office-assets.ts` 的 `OfficeAssetReport` 同形，便于 runtime 复用同一个 report）。 */
export interface OfficeUpstreamAssetsReport {
  path: OfficeLogPath;
  stage: OfficeLogStage;
  status: number | null;
  errorCode: string | null;
}

export interface OfficeUpstreamAssetsOptions {
  /** 由 `ctx.inject(['connection'])` 子作用域显式传入；未传时不注册（绝不降级裸路由）。 */
  connection?: ConnectionLike | null;
  /** 端点前缀覆盖（仅测试）。 */
  prefix?: string;
  /** public 目录覆盖（仅测试/诊断）。 */
  publicDirectory?: string | null;
  /** 清单覆盖（仅测试：注入构造好的 allowlist，不读磁盘）。 */
  manifest?: OfficeUpstreamManifest | null;
  /** 读取实现覆盖（仅测试）：返回 null 表示“文件损坏/缺失”。 */
  loadBytes?: ((entry: OfficeUpstreamAssetEntry) => Promise<Uint8Array | null>) | null;
  /** 诊断回调（落到 runtime 的 8 字段 JSONL）。 */
  report?: ((event: OfficeUpstreamAssetsReport) => void) | null;
}

export interface OfficeUpstreamAssetsBridge {
  /** 真实注册成功的端点（组内全部成功才返回，部分失败已回滚为空）。 */
  readonly paths: readonly string[];
  readonly registered: boolean;
  /** 真实注册条数（来自 register 计数，不凭常量假报）。 */
  readonly count: number;
  /** 清单审核通过的条目数（含注册失败的）。 */
  readonly total: number;
  /** 清单里被拒（MIME 不在闭集 / rel 不安全）的条目数。 */
  readonly skipped: number;
  /** allowlist 指纹（空清单为空串）。 */
  readonly sourceSha256: string;
  /** 实际使用的 public 目录（诊断用，不写日志）。 */
  readonly directory: string;
  readonly unavailableReason: string;
  dispose(): void;
}

/** 逐条回收 disposer：真实 disposer 可能是 Promise（`owner.effect` 产物），失败只吞不抛。 */
function runDisposers(list: Array<() => void | Promise<void>>): void {
  for (const off of list) {
    try {
      const result = off();
      if (result !== null && typeof result === "object" && typeof (result as Promise<void>).catch === "function") {
        void (result as Promise<void>).catch(() => { /* 已移除或已卸载 */ });
      }
    } catch { /* 已移除 */ }
  }
}

/** 受控 404（与三张社区图集的错误信封完全一致，客户端只需要一种形态）。 */
function unavailable(): Response {
  return new Response(JSON.stringify({ ok: false, error: { code: "office/asset-unavailable", message: "暂无资源" } }), {
    status: 404,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ ok: false, error: { code: "office/method-not-allowed", message: "只支持 GET/HEAD" } }), {
    status: 405,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** ASCII 比较（魔数校验用，避免 string 解码开销）。 */
function ascii(bytes: Uint8Array, start: number, end: number): string {
  let out = "";
  for (let index = start; index < end; index += 1) out += String.fromCharCode(bytes[index]);
  return out;
}

/** 按清单 MIME 校验真实字节签名：谎报 MIME 的字节一律当“损坏”处理。 */
export function officeUpstreamSignatureMatches(bytes: Uint8Array, mime: string): boolean {
  if (bytes.byteLength < 8) return false;
  switch (mime) {
    case "image/png":
      return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
        && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
    case "image/webp":
      return bytes.byteLength >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP";
    case "image/jpeg":
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/gif":
      return ascii(bytes, 0, 3) === "GIF";
    case "image/avif":
      return bytes.byteLength >= 12 && ascii(bytes, 4, 8) === "ftyp";
    default:
      return false;
  }
}

/** 稳定 errno → 稳定业务码（绝不把异常原文/绝对路径带出去）。 */
function readFailureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ENOENT") return "office/asset-enoent";
  if (code === "EACCES" || code === "EPERM") return "office/asset-eacces";
  if (code === "EISDIR") return "office/asset-not-a-file";
  return "office/asset-read-failed";
}

/**
 * 装配原生素材路由。**只注册清单内的精确 path**，全部沿宿主 `/api` admission + owner 门禁。
 */
export function applyOfficeUpstreamAssets(
  ctx: any,
  options: OfficeUpstreamAssetsOptions = {},
): OfficeUpstreamAssetsBridge {
  const prefix = (options.prefix ?? OFFICE_UPSTREAM_ASSETS_BASE).replace(/\/+$/, "");
  const directory = resolvePath(options.publicDirectory ?? officeUpstreamPublicDirectory());
  const manifest = options.manifest ?? loadOfficeUpstreamManifest(prefix);
  const loadBytes = options.loadBytes ?? null;
  const report = options.report ?? null;
  const entries = manifest.entries;
  const disposers: Array<() => void | Promise<void>> = [];
  let disposed = false;
  let registeredCount = 0;
  let unavailableReason = manifest.error ?? "";

  const connection: ConnectionLike | null = options.connection !== undefined
    ? options.connection
    : (typeof ctx?.reflect?.get === "function" ? ctx.reflect.get("connection", false) ?? null : null);

  /** 解析并确认目标仍在 public 目录内（第二道防御；rel 本身已审核）。 */
  function fileOf(rel: string): string | null {
    const target = resolvePath(directory, rel);
    if (target === directory) return null;
    if (!target.startsWith(directory + sep)) return null;
    return target;
  }

  function record(stage: OfficeLogStage, status: number | null, errorCode: string | null): void {
    try {
      report?.({ path: "lifecycle", stage, status, errorCode });
    } catch { /* 诊断失败不影响分发 */ }
  }

  /**
   * 单条素材的 handler：`entry` 来自闭包（审核过的清单条目），**request 的 path/query 不参与**。
   * 任何失败都收敛成受控 404 + 稳定码，绝不抛到宿主的 Fetch handler。
   */
  async function handle(request: Request, entry: OfficeUpstreamAssetEntry): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed();
    const file = fileOf(entry.rel);
    if (file === null) {
      record("read", 404, "office/asset-invalid-path");
      return unavailable();
    }
    const headers: Record<string, string> = {
      "content-type": entry.mime,
      "cache-control": CACHE_CONTROL,
      "x-content-type-options": "nosniff",
      "content-length": String(entry.bytes),
    };
    try {
      if (loadBytes !== null) {
        const bytes = await loadBytes(entry);
        if (bytes === null || bytes.byteLength !== entry.bytes || !officeUpstreamSignatureMatches(bytes, entry.mime)) {
          record("read", 404, "office/asset-invalid-bytes");
          return unavailable();
        }
        record("read", 200, null);
        return new Response(request.method === "HEAD" ? null : new Uint8Array(bytes), { status: 200, headers });
      }
      if (request.method === "HEAD") {
        // HEAD 只做 stat：不为了一张 2MB 房间图把整幅字节读进内存。
        const info = await stat(file);
        if (!info.isFile() || info.size !== entry.bytes) {
          record("read", 404, "office/asset-invalid-size");
          return unavailable();
        }
        record("read", 200, null);
        return new Response(null, { status: 200, headers });
      }
      const buffer = await readFile(file);
      const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      if (bytes.byteLength !== entry.bytes) {
        record("read", 404, "office/asset-invalid-size");
        return unavailable();
      }
      if (!officeUpstreamSignatureMatches(bytes, entry.mime)) {
        record("read", 404, "office/asset-invalid-signature");
        return unavailable();
      }
      record("read", 200, null);
      return new Response(bytes, { status: 200, headers });
    } catch (error) {
      record("read", 404, readFailureCode(error));
      return unavailable();
    }
  }

  // ── 注册：逐条精确 allowlist，全部走 connection.fetch.register ──────────────
  if (manifest.error !== null) {
    record("register-failed", null, manifest.error);
    if (unavailableReason === "") unavailableReason = manifest.error;
  } else if (entries.length === 0) {
    record("register-failed", null, "office/upstream-manifest-empty");
    unavailableReason = "office/upstream-manifest-empty";
  } else if (connection === null || typeof connection.fetch?.register !== "function") {
    unavailableReason = "connection.fetch 不可用（原生素材不注册，也不降级成裸 webServer 路由）";
    record("register-failed", null, "office/no-connection");
  } else {
    const register = connection.fetch.register.bind(connection.fetch);
    for (const entry of entries) {
      try {
        const off = register({
          path: entry.route,
          methods: ["GET", "HEAD"],
          requestBody: "buffered",
          fetch: (request: Request) => handle(request, entry),
        });
        if (typeof off === "function") disposers.push(off as () => void | Promise<void>);
        registeredCount += 1;
      } catch {
        // 组内回滚：只撤销本组已注册的素材路由，绝不触碰 roots/snapshot/client-log/社区图集。
        runDisposers(disposers.splice(0));
        registeredCount = 0;
        unavailableReason = "connection.fetch.register failed for one upstream asset route; group rolled back";
        record("register-failed", null, "office/route-register-failed");
        break;
      }
    }
  }

  // 汇总（**一条**，不逐条刷盘）：注册条数 + 清单驳回数，都是 `count-<n>` 稳定码。
  if (registeredCount > 0) record("register", null, "count-" + registeredCount);
  if (manifest.skipped > 0) record("register-failed", null, "count-" + manifest.skipped);

  const bridge: OfficeUpstreamAssetsBridge = {
    get paths(): readonly string[] {
      return registeredCount === entries.length && entries.length > 0 ? entries.map((entry) => entry.route) : [];
    },
    get registered() {
      return this.paths.length > 0;
    },
    get count() {
      return registeredCount;
    },
    get total() {
      return entries.length;
    },
    get skipped() {
      return manifest.skipped;
    },
    get sourceSha256() {
      return manifest.sourceSha256;
    },
    get directory() {
      return directory;
    },
    get unavailableReason() {
      return unavailableReason;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      runDisposers(disposers.splice(0));
      registeredCount = 0;
    },
  };

  if (bridge.registered && typeof ctx?.effect === "function") {
    try {
      ctx.effect(() => () => bridge.dispose(), "cohub: office upstream assets");
    } catch { /* effect 不可用不影响注册结果 */ }
  }
  return bridge;
}
