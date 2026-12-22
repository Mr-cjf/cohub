/**
 * 角色 idle 动画素材的**两条固定精确路由**（host 侧，社区生成素材，本地忽略目录）。
 *
 * ── 契约（与 Web 客户端 `model-skins.ts` 的 `idleClipFor` 固定一致） ─────────────
 *   GET/HEAD /api/cohub/office/assets/animations/deepseek-idle.webm
 *   GET/HEAD /api/cohub/office/assets/animations/deepseek-idle-poster.png
 *   200 → Content-Type = video/webm（**不**是 image/png）/ image/png，
 *         Cache-Control: private, no-store，X-Content-Type-Options: nosniff，
 *         Content-Length = 磁盘真实字节数，body = 本地原始字节（HEAD 无 body）
 *   缺文件/损坏/签名不符 → 404 同一份受控信封（`office/asset-unavailable`）
 *
 * ── 为什么只有两条、且是精确 path ────────────────────────────────────────────
 * 动画素材不进 `assets.generated.json`（那是 Claude-Office 位图公开清单，且随 npm 公开打包）；
 * 也不塞三张社区图集端点（那三个是 PNG，不能假返回 webm）。这里注册**两条写死的** path，
 * 文件名闭包进 handler，客户端的 pathname 只用于命中宿主路由表，**不参与文件定位**；
 * 不读 query、不做目录列举、不提供任意 path，因此不存在路径遍历面。
 *
 * ── 认证 ────────────────────────────────────────────────────────────────────
 * 只走 `connection.fetch.register`（宿主 `/api` admission + owner 门禁），
 * **禁止**降级到 `webServer.exact`（安装态 exact 路由先于 `/api` 前缀且不认证）。
 *
 * ── 素材来源 / 许可 / 分发边界 ──────────────────────────────────────────────
 * `assets/office-character-animation/` 是**本地试用素材**：被包级 `.gitignore` 忽略、
 * 也不在 `package.json` 的 `files` 白名单内 → 不会被 `npm publish` 分发。
 * 来源与算法见该目录 `NOTICE.md`（社区参考图 + 社区模型生成 + 本地 alpha 反解/闭环处理）。
 *
 * ── 失败隔离 ────────────────────────────────────────────────────────────────
 * 清单缺失 → 0 条路由 + 一条稳定码日志，办公室其余功能（roots/snapshot/三张图集/原生素材/
 * delegate）全部照常；第 N 条注册失败 → 只撤销本组已注册的路由；单条读失败只影响该请求。
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { OFFICE_ASSETS_BASE } from "./office-assets.ts";
import { readOfficeLocalAnimationAsset, readOfficeLocalAsset, loadOfficeLocalAnimationManifest, officeLocalAnimationDirectory } from "./office-local-assets.ts";
import type { ConnectionLike } from "./office-remote.ts";
import type { OfficeLogPath, OfficeLogStage } from "./office-log.ts";

/** 动画素材端点根路径（与三张社区图集同一前缀，认证语义一致）。 */
export const OFFICE_ANIMATION_ASSETS_BASE = OFFICE_ASSETS_BASE + "/animations";

/** 素材目录（`src/**` 与 `lib/index.js` 都在包根下一层，两者解析到同一个目录）。 */
export const OFFICE_ANIMATION_DIRECTORY_NAME = "assets/office-character-animation";

/** 目录内清单文件名（运行时几何/字节数的读来源）。 */
export const OFFICE_ANIMATION_MANIFEST_FILE = "manifest.json";
/** GPT idle 的独立清单名（与 DeepSeek 的 `manifest.json` 完全分开，互不覆盖）。 */
export const OFFICE_GPT_IDLE_MANIFEST_FILE = "gpt-idle-manifest.json";
/** GPT idle 固定媒体文件名（模块常量，不来自清单/请求）。 */
export const OFFICE_GPT_IDLE_LOOP_FILE = "gpt-idle.webm";
export const OFFICE_GPT_IDLE_POSTER_FILE = "gpt-idle-poster.png";

/** 单文件读取上限（当前 webm 37KB / poster 51KB；上限只防清单被篡改成巨型文件）。 */
export const OFFICE_ANIMATION_MAX_BYTES = 4 * 1024 * 1024;

/** 一条已审核的动画素材（文件名与路由都是模块内常量）。 */
export interface OfficeAnimationAssetEntry {
  /** 端点路径（精确，含 `/animations/` 前缀）。 */
  readonly route: string;
  /** 目录内文件名（**不**来自请求）。 */
  readonly file: string;
  /** 准确 MIME：webm / png，绝不按客户端期望改动。 */
  readonly mime: string;
  /** 磁盘真实字节数（Content-Length + 完整性校验）。 */
  readonly bytes: number;
  /** 日志 path 白名单值（固定两个，不含路径/query/token）。 */
  readonly logPath: OfficeLogPath;
  /** 角色/皮肤 id（仅诊断，不对外）。 */
  readonly id: string;
  /** 素材家族：DeepSeek 旧 `manifest.json` / GPT 独立 `gpt-idle-manifest.json`。 */
  readonly family?: "deepseek" | "gpt";
}

/** 两条固定路由（顺序即注册顺序）。 */
export function officeAnimationAssetEntries(base = OFFICE_ANIMATION_ASSETS_BASE): readonly OfficeAnimationAssetEntry[] {
  const prefix = base.replace(/\/+$/, "");
  return [
    {
      id: "deepseek-idle",
      file: "deepseek-idle.webm",
      route: prefix + "/deepseek-idle.webm",
      mime: "video/webm",
      bytes: 0,
      logPath: "animations/deepseek-idle.webm",
    },
    {
      id: "deepseek-idle-poster",
      file: "deepseek-idle-poster.png",
      route: prefix + "/deepseek-idle-poster.png",
      mime: "image/png",
      bytes: 0,
      logPath: "animations/deepseek-idle-poster.png",
    },
  ];
}

/** GPT idle 的两条固定路由（与 DeepSeek 同一前缀、同一认证，只是文件名/清单不同）。 */
export function officeGptIdleAnimationAssetEntries(base = OFFICE_ANIMATION_ASSETS_BASE): readonly OfficeAnimationAssetEntry[] {
  const prefix = base.replace(/\/+$/, "");
  return [
    {
      id: "gpt-idle",
      file: OFFICE_GPT_IDLE_LOOP_FILE,
      route: prefix + "/" + OFFICE_GPT_IDLE_LOOP_FILE,
      mime: "video/webm",
      bytes: 0,
      logPath: "animations/gpt-idle.webm",
      family: "gpt",
    },
    {
      id: "gpt-idle-poster",
      file: OFFICE_GPT_IDLE_POSTER_FILE,
      route: prefix + "/" + OFFICE_GPT_IDLE_POSTER_FILE,
      mime: "image/png",
      bytes: 0,
      logPath: "animations/gpt-idle-poster.png",
      family: "gpt",
    },
  ];
}

/** 素材目录绝对路径（`src/office-character-animation-assets.ts` → `../assets/...`）。 */
export function officeAnimationDirectory(): string {
  return fileURLToPath(new URL("../" + OFFICE_ANIMATION_DIRECTORY_NAME + "/", import.meta.url));
}

/** 清单文件绝对路径。 */
export function officeAnimationManifestPath(): string {
  return fileURLToPath(new URL("../" + OFFICE_ANIMATION_DIRECTORY_NAME + "/" + OFFICE_ANIMATION_MANIFEST_FILE, import.meta.url));
}

/** WebM/Matroska 的 EBML 魔数。 */
function isEbml(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
}

/**
 * 真实字节签名校验：谎报 MIME 的字节一律当「损坏」处理（404），绝不按扩展名放行。
 * webm → EBML；png → 8 字节 PNG 头。
 */
export function officeAnimationSignatureMatches(bytes: Uint8Array, mime: string): boolean {
  if (bytes.byteLength < 8) return false;
  if (mime === "video/webm") return isEbml(bytes);
  if (mime === "image/png") {
    return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  }
  return false;
}

/** 目录清单（`manifest.json`）的只读投影：字节数与 mime 必须与磁盘一致。 */
export interface OfficeAnimationManifestView {
  readonly ok: boolean;
  /** 稳定失败码（成功为 null）。 */
  readonly error: string | null;
  readonly bytes: Readonly<Record<string, number>>;
  readonly sha256: Readonly<Record<string, string>>;
}

/** 读取并审核目录清单（同步、只读一次、**永不抛**）。 */
export function loadOfficeAnimationManifest(directory = officeAnimationDirectory()): OfficeAnimationManifestView {
  try {
    const text = readFileSync(resolvePath(directory, OFFICE_ANIMATION_MANIFEST_FILE), "utf8");
    const parsed = JSON.parse(text) as { runtime?: { file?: unknown; bytes?: unknown; posterFile?: unknown; posterBytes?: unknown } };
    const runtime = parsed?.runtime ?? {};
    const bytes: Record<string, number> = {};
    const sha256: Record<string, string> = {};
    const pairs: Array<[unknown, unknown]> = [[runtime.file, runtime.bytes], [runtime.posterFile, runtime.posterBytes]];
    for (const [file, size] of pairs) {
      if (typeof file !== "string" || file === "" || file.includes("/") || file.includes("\\") || file.includes("..")) continue;
      if (typeof size !== "number" || !Number.isInteger(size) || size <= 0 || size > OFFICE_ANIMATION_MAX_BYTES) continue;
      bytes[file] = size;
    }
    return { ok: Object.keys(bytes).length === 2, error: Object.keys(bytes).length === 2 ? null : "office/animation-manifest-incomplete", bytes, sha256 };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return {
      ok: false,
      error: code === "ENOENT" ? "office/animation-manifest-missing" : "office/animation-manifest-invalid",
      bytes: {},
      sha256: {},
    };
  }
}

/**
 * 读取并审核 GPT idle 的**独立**清单（`gpt-idle-manifest.json`）。
 *
 * schema 与 DeepSeek 的 `manifest.json` 同形（`runtime.file/bytes/posterFile/posterBytes`，
 * 可选 `runtime.sha256` / `runtime.posterSha256`），但文件名必须是固定 expected spec
 * （`gpt-idle.webm` / `gpt-idle-poster.png`）；不一致 → 整份清单判无效（不采信任何字节数）。
 * 与 DeepSeek 清单完全独立：一方缺失/损坏不影响另一方。
 */
export function loadOfficeGptIdleAnimationManifest(directory: string): OfficeAnimationManifestView {
  try {
    const text = readFileSync(resolvePath(directory, OFFICE_GPT_IDLE_MANIFEST_FILE), "utf8");
    const parsed = JSON.parse(text) as {
      runtime?: { file?: unknown; bytes?: unknown; posterFile?: unknown; posterBytes?: unknown; sha256?: unknown; posterSha256?: unknown };
    };
    const runtime = parsed?.runtime ?? {};
    const matchesFixed = runtime.file === OFFICE_GPT_IDLE_LOOP_FILE && runtime.posterFile === OFFICE_GPT_IDLE_POSTER_FILE;
    if (!matchesFixed) {
      return { ok: false, error: "office/animation-manifest-invalid", bytes: {}, sha256: {} };
    }
    const bytes: Record<string, number> = {};
    const sha256: Record<string, string> = {};
    const pairs: Array<[string, unknown, unknown]> = [
      [OFFICE_GPT_IDLE_LOOP_FILE, runtime.bytes, runtime.sha256],
      [OFFICE_GPT_IDLE_POSTER_FILE, runtime.posterBytes, runtime.posterSha256],
    ];
    for (const [file, size, hash] of pairs) {
      if (typeof size !== "number" || !Number.isInteger(size) || size <= 0 || size > OFFICE_ANIMATION_MAX_BYTES) continue;
      bytes[file] = size;
      if (typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)) sha256[file] = hash;
    }
    const ok = Object.keys(bytes).length === 2;
    return { ok, error: ok ? null : "office/animation-manifest-incomplete", bytes, sha256 };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return {
      ok: false,
      error: code === "ENOENT" ? "office/animation-manifest-missing" : "office/animation-manifest-invalid",
      bytes: {},
      sha256: {},
    };
  }
}

/** 诊断事件（与其它素材 bridge 同形，runtime 复用同一个 report）。 */
export interface OfficeAnimationAssetsReport {
  readonly path: OfficeLogPath;
  readonly stage: OfficeLogStage;
  readonly status: number | null;
  readonly errorCode: string | null;
}

export interface OfficeAnimationAssetsOptions {
  /** 由 `ctx.inject(['connection'])` 子作用域显式传入；未传时不注册（绝不降级裸路由）。 */
  connection?: ConnectionLike | null;
  /** 端点前缀覆盖（仅测试）。 */
  prefix?: string;
  /** 素材目录覆盖（仅测试：临时目录里放假素材/坏素材）。 */
  directory?: string | null;
  /** 清单覆盖（仅测试：不读磁盘）。 */
  manifest?: OfficeAnimationManifestView | null;
  /** 读取实现覆盖（仅测试）：返回 null 表示「文件损坏/缺失」。 */
  loadBytes?: ((entry: OfficeAnimationAssetEntry) => Promise<Uint8Array | null>) | null;
  /**
   * 包内目录缺失/损坏时是否回落到 DSH_HOME 固定目录（`office-local-assets.ts` 的
   * `character-animation/`）。默认 true；优先级固定为「包内 → DSH_HOME → 404 原生回退」。
   * 回落来源的 manifest 同样要过字节数与签名校验，且 webm/poster 必须**成对**齐全。
   */
  localFallback?: boolean;
  /**
   * 是否启用 GPT idle 第二条固定 clip（默认 `auto`：包内或 DSH_HOME 存在合格的
   * `gpt-idle-manifest.json` 才启用；显式 `false` 完全不看 GPT，`true` 强制尝试）。
   * DeepSeek 旧两条路由、旧 `manifest.json`、旧 URL 与全部校验**不受影响**。
   */
  gptIdle?: boolean;
  /** 诊断回调（落到 runtime 的 8 字段 JSONL）。 */
  report?: ((event: OfficeAnimationAssetsReport) => void) | null;
}

export interface OfficeAnimationAssetsBridge {
  readonly paths: readonly string[];
  readonly registered: boolean;
  readonly count: number;
  readonly total: number;
  readonly directory: string;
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

/** 稳定 errno → 稳定业务码（绝不把异常原文/绝对路径带出去）。 */
function readFailureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ENOENT") return "office/asset-enoent";
  if (code === "EACCES" || code === "EPERM") return "office/asset-eacces";
  if (code === "EISDIR") return "office/asset-not-a-file";
  return "office/asset-read-failed";
}

/**
 * 装配两条固定动画路由。**只注册模块内写死的精确 path**，全部沿宿主 `/api` admission + owner 门禁。
 */
export function applyOfficeAnimationAssets(
  ctx: any,
  options: OfficeAnimationAssetsOptions = {},
): OfficeAnimationAssetsBridge {
  const prefix = (options.prefix ?? OFFICE_ANIMATION_ASSETS_BASE).replace(/\/+$/, "");
  const packageDirectory = resolvePath(options.directory ?? officeAnimationDirectory());
  const loadBytes = options.loadBytes ?? null;
  const localFallback = options.localFallback !== false;
  /**
   * 优先级：包内 manifest（旧行为）→ DSH_HOME 本地 manifest（升级后包内目录消失时接管）。
   * 只有包内 manifest **整体不可用**时才切换目录；单文件坏掉仍由下面的 handle 兜底回落。
   */
  // 本地来源目录与「包内目录」各自独立解析：包内目录可被测试/诊断覆盖，本地来源始终来自 DSH_HOME。
  const localDir = localFallback ? officeLocalAnimationDirectory() : null;
  /** DeepSeek 家族：旧 `manifest.json`，解析规则与优先级**一字不改**。 */
  const packageManifest = options.manifest ?? loadOfficeAnimationManifest(packageDirectory);
  const localManifest = options.manifest === undefined && localDir !== null && packageManifest.error !== null
    ? loadOfficeLocalAnimationManifest(localDir)
    : null;
  const usingLocalDirectory = localManifest !== null && localManifest.ok;
  const directory = usingLocalDirectory && localDir !== null ? localDir : packageDirectory;
  const manifest = options.manifest ?? (usingLocalDirectory && localManifest !== null
    ? {
      ok: true,
      error: null,
      bytes: {
        ...(localManifest.loop === null ? {} : { [localManifest.loop.file]: localManifest.loop.bytes ?? 0 }),
        ...(localManifest.poster === null ? {} : { [localManifest.poster.file]: localManifest.poster.bytes ?? 0 }),
      } as Readonly<Record<string, number>>,
      sha256: {} as Readonly<Record<string, string>>,
    }
    : packageManifest);
  /**
   * GPT 家族：独立 `gpt-idle-manifest.json` + 独立目录解析。
   * 只在**没有注入 `options.manifest`** 时启用（注入态是 DeepSeek 的测试通道，
   * 不能让两条测试路径互相污染）；清单缺失/损坏只关掉 GPT 两条路由。
   */
  const gptPackageManifest = options.manifest !== undefined || options.gptIdle === false
    ? null
    : loadOfficeGptIdleAnimationManifest(packageDirectory);
  const gptLocalManifest = gptPackageManifest !== null && gptPackageManifest.error !== null && localDir !== null
    ? loadOfficeGptIdleAnimationManifest(localDir)
    : null;
  const gptUsingLocal = gptLocalManifest !== null && gptLocalManifest.ok;
  const gptManifest = gptPackageManifest === null
    ? null
    : (gptUsingLocal && gptLocalManifest !== null ? gptLocalManifest : gptPackageManifest);
  const gptDirectory = gptManifest === null || !gptManifest.ok
    ? null
    : (gptUsingLocal && localDir !== null ? localDir : packageDirectory);
  const report = options.report ?? null;
  const disposers: Array<() => void | Promise<void>> = [];
  let disposed = false;
  let registeredCount = 0;
  let unavailableReason = manifest.error ?? "";

  const connection: ConnectionLike | null = options.connection !== undefined
    ? options.connection
    : (typeof ctx?.reflect?.get === "function" ? ctx.reflect.get("connection", false) ?? null : null);

  /** 文件名来自模块常量，但仍做一次「必须仍在**该家族**素材目录内」的第二道防御。 */
  function fileOf(dir: string, file: string): string | null {
    const target = resolvePath(dir, file);
    if (target === dir) return null;
    if (!target.startsWith(dir + sep)) return null;
    return target;
  }

  /** 每个家族的读来源（目录 + 清单）与条目；两个家族互不共享失败状态。 */
  const families: Record<"deepseek" | "gpt", {
    directory: string;
    manifest: OfficeAnimationManifestView;
    entries: OfficeAnimationAssetEntry[];
  }> = {
    deepseek: {
      directory,
      manifest,
      entries: officeAnimationAssetEntries(prefix).map((entry) => ({
        ...entry,
        family: "deepseek" as const,
        bytes: manifest.bytes[entry.file] ?? 0,
      })),
    },
    gpt: {
      directory: gptDirectory ?? packageDirectory,
      manifest: gptManifest ?? { ok: false, error: "office/animation-manifest-missing", bytes: {}, sha256: {} },
      entries: gptDirectory !== null && gptManifest !== null
        ? officeGptIdleAnimationAssetEntries(prefix).map((entry) => ({
          ...entry,
          bytes: gptManifest.bytes[entry.file] ?? 0,
        }))
        : [],
    },
  };
  const entries: OfficeAnimationAssetEntry[] = [...families.deepseek.entries, ...families.gpt.entries];
  const familyOf = (entry: OfficeAnimationAssetEntry) => families[entry.family === "gpt" ? "gpt" : "deepseek"];

  function record(entry: OfficeAnimationAssetEntry | null, stage: OfficeLogStage, status: number | null, errorCode: string | null): void {
    try {
      report?.({ path: entry?.logPath ?? "animations/deepseek-idle.webm", stage, status, errorCode });
    } catch { /* 诊断失败不影响分发 */ }
  }

  const headersOf = (bytes: number, mime: string): Record<string, string> => ({
    "content-type": mime,
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "content-length": String(bytes),
  });

  /**
   * 第一来源：包内目录。**与本地来源共用同一个窄 reader**（`readOfficeLocalAsset`）：
   * 固定文件名白名单 → 目录/文件 realpath 边界 → lstat 拒符号链接/junction →
   * 读取前 stat 门禁（nlink / regular-file / 4 MiB 上限 / manifest 声明字节数）→
   * 才 readFile → 长度复核 → manifest sha256（若声明）→ 魔数签名。
   * 任何一条不过 → null（交给第二来源），绝不把未校验的字节发出去。
   */
  async function readPackageAsset(entry: OfficeAnimationAssetEntry): Promise<Uint8Array | null> {
    const src = familyOf(entry);
    const read = await readOfficeLocalAsset(src.directory, {
      file: entry.file,
      mime: entry.mime as "image/png" | "video/webm",
      bytes: entry.bytes,
      sha256: src.manifest.sha256[entry.file] ?? null,
    });
    return read.bytes;
  }

  /**
   * 第二来源：本地保存的同一段动画（DSH_HOME/character-animation）。
   * 只在**包内该条读失败/损坏**时尝试；本地来源自己也会做 manifest+签名校验。
   */
  async function readLocalFallback(entry: OfficeAnimationAssetEntry): Promise<Uint8Array | null> {
    if (!localFallback) return null;
    const local = await readOfficeLocalAnimationAsset(entry.id as Parameters<typeof readOfficeLocalAnimationAsset>[0]);
    if (local === null) return null;
    if (!officeAnimationSignatureMatches(local, entry.mime)) return null;
    if (local.byteLength <= 0 || local.byteLength > OFFICE_ANIMATION_MAX_BYTES) return null;
    return local;
  }

  /**
   * 单条素材 handler：`entry` 来自闭包，**request 的 path/query 不参与文件定位**。
   * 任何失败都收敛成受控 404 + 稳定码，绝不抛到宿主 Fetch handler。
   *
   * **GET 与 HEAD 走同一条读取/校验路径**（HEAD 只是不返回 body），因此两者的状态码、
   * Content-Length 与失败码永远一致：不存在「HEAD 200 而 GET 404」这种探针差异。
   */
  async function handle(request: Request, entry: OfficeAnimationAssetEntry): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      record(entry, "request", 405, "office/method-not-allowed");
      return methodNotAllowed();
    }
    const file = fileOf(familyOf(entry).directory, entry.file);
    if (file === null) {
      record(entry, "request", 404, "office/asset-invalid-path");
      return unavailable();
    }
    /**
     * 包内清单**未声明**该固定文件名（`manifest.bytes[entry.file]` 缺失 → bytes=0）时：
     * 包内来源没有字节数基准，因此照旧不采信包内字节（包内校验一字不改），但**不再提前 404**
     * ——否则会连合法的本地第二来源一起挡掉。只有两个来源都拿不到才收敛成 invalid-size。
     */
    const undeclared = entry.bytes <= 0;
    try {
      // 来源标记：校验规则跟随**实际**来源，不再拿包内清单去卡本地字节。
      let bytes: Uint8Array | null = null;
      let origin: "package" | "local" | "injected" = "package";
      if (loadBytes !== null) {
        bytes = await loadBytes(entry);
        origin = "injected";
      } else if (!undeclared) {
        bytes = await readPackageAsset(entry);
      }
      if (bytes === null) {
        const local = await readLocalFallback(entry);
        if (local !== null) {
          bytes = local;
          origin = "local";
        }
      }
      if (bytes === null) {
        record(entry, "read", 404, undeclared ? "office/asset-invalid-size" : "office/asset-invalid-bytes");
        return unavailable();
      }
      if (bytes.byteLength <= 0 || bytes.byteLength > OFFICE_ANIMATION_MAX_BYTES) {
        record(entry, "read", 404, "office/asset-invalid-size");
        return unavailable();
      }
      // 包内来源必须与包内清单声明一致；本地来源已由本地 manifest（自己的 bytes/sha256）校验过。
      if (origin === "package" && bytes.byteLength !== entry.bytes) {
        record(entry, "read", 404, "office/asset-invalid-size");
        return unavailable();
      }
      if (!officeAnimationSignatureMatches(bytes, entry.mime)) {
        record(entry, "decode", 404, "office/asset-invalid-signature");
        return unavailable();
      }
      record(entry, request.method === "HEAD" ? "http" : "read", 200, null);
      // `new Uint8Array(bytes)` 保证底层 ArrayBuffer 具体化（readFile / 注入实现两种来源都成立）。
      return new Response(request.method === "HEAD" ? null : new Uint8Array(bytes), {
        status: 200,
        headers: headersOf(bytes.byteLength, entry.mime),
      });
    } catch (error) {
      record(entry, "read", 404, readFailureCode(error));
      return unavailable();
    }
  }

  /** 已成功注册的精确 path（按家族顺序；用于 paths() 与回滚）。 */
  const registeredPaths: string[] = [];
  if (connection === null || typeof connection.fetch?.register !== "function") {
    unavailableReason = "connection.fetch 不可用（动画素材不注册，也不降级成裸 webServer 路由）";
    record(entries[0] ?? null, "register-failed", null, "office/no-connection");
  } else {
    const register = connection.fetch.register.bind(connection.fetch);
    /**
     * 按家族注册：DeepSeek 两条与 GPT 两条**各自回滚**——一方清单缺失/注册失败
     * 只撤销自己那两条，绝不影响另一方的可用性。
     */
    for (const family of ["deepseek", "gpt"] as const) {
      const src = families[family];
      if (src.entries.length === 0) continue;
      if (src.manifest.error !== null) {
        record(src.entries[0] ?? null, "register-failed", null, src.manifest.error);
        if (unavailableReason === "") unavailableReason = src.manifest.error;
        continue;
      }
      const familyDisposers: Array<() => void | Promise<void>> = [];
      const pathMark = registeredPaths.length;
      let familyRegistered = 0;
      for (const entry of src.entries) {
        try {
          const off = register({
            path: entry.route,
            methods: ["GET", "HEAD"],
            requestBody: "buffered",
            fetch: (request: Request) => handle(request, entry),
          });
          if (typeof off === "function") familyDisposers.push(off as () => void | Promise<void>);
          registeredPaths.push(entry.route);
          familyRegistered += 1;
        } catch {
          // 家族内回滚：只撤销本家族已注册的路由，绝不触碰另一家族/其它素材 bridge。
          runDisposers(familyDisposers.splice(0));
          registeredPaths.length = pathMark;
          unavailableReason = "connection.fetch.register failed for one animation route; group rolled back";
          record(entry, "register-failed", null, "office/route-register-failed");
          familyRegistered = 0;
          break;
        }
      }
      registeredCount += familyRegistered;
      disposers.push(...familyDisposers);
      if (familyRegistered > 0) record(src.entries[0] ?? null, "register", null, "count-" + familyRegistered);
    }
  }

  const bridge: OfficeAnimationAssetsBridge = {
    get paths(): readonly string[] {
      return registeredPaths.slice();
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
      ctx.effect(() => () => bridge.dispose(), "cohub: office animation assets");
    } catch { /* effect 不可用不影响注册结果 */ }
  }
  return bridge;
}

/** 素材指纹（诊断用：两条路由 + 字节数；不含字节）。 */
export function officeAnimationFingerprint(base = OFFICE_ANIMATION_ASSETS_BASE): string {
  return createHash("sha256")
    .update(officeAnimationAssetEntries(base).map((entry) => entry.route + "\u0000" + entry.mime).join("\n"), "utf8")
    .digest("hex")
    .slice(0, 16);
}
