/**
 * 办公室立绘素材的只读传输（host 侧）——与 `office-remote.ts` 同一套认证模型。
 *
 * ── 契约（与 Web 客户端固定一致，客户端由 designer 独占） ─────────────────────
 *   GET /HEAD  /api/cohub/office/assets/deepseek.png
 *              /api/cohub/office/assets/gpt.png
 *              /api/cohub/office/assets/gemini.png
 *   200  → Content-Type: image/png，Cache-Control: private, no-store，
 *          X-Content-Type-Options: nosniff，body = 本地 PNG 原始字节
 *   缺图  → 404 {"ok":false,"error":{"code":"office/asset-unavailable","message":"暂无资源"}}
 *
 * ── 为什么不用 webServer.exact 路由 ──────────────────────────────────────────
 * 安装态 `dsh-host-webserver` 的 exact 路由**先于** `/api` prefix 匹配，且执行时不认证
 * （见 office-remote.ts 顶部取证：`dsh-host-webserver/lib/index.js:580-618`）。把图片挂成
 * exact 路由等于开一个匿名读取口。因此这里只走 `connection.fetch.register`：路由本身由宿主
 * 的 `/api` handler 分发，匿名 → 401、非 owner peer → 403 都由宿主 `connection.admit` +
 * 共享 Fetch handler 完成（`dsh-client-connection/lib/index.js:1044-1058` / `:820-854`），
 * 本模块**不读任何用户凭据、不做任何认证判断**。
 *
 * ── 为什么不存在遍历/任意文件读取 ────────────────────────────────────────────
 * 路径里没有任何客户端可控的字符串进入文件系统：每个路由在注册时就把 `id` 闭包进 handler，
 * 文件名来自模块内 `Object.freeze` 的 allowlist（`deepseek.png` / `gpt.png` / `gemini.png`），
 * 目录来自 `import.meta.url` 推导的包内固定目录。查询串（`?file=...`）与路径末段**一律不读**。
 * 另加一层防御：解析后的绝对路径必须仍位于素材目录内，否则当"无资源"处理。
 *
 * ── 素材来源与许可 ───────────────────────────────────────────────────────────
 * `assets/office-community/` 是**本地试用素材**（原图许可 unknown，见该目录 NOTICE.md）：
 * 它被包级 `.gitignore` 忽略、也不在 `package.json` 的 `files` 白名单内，因此不会被
 * `npm publish` 自动公开分发。缺图时三张图都返回 404「暂无资源」，办公室其余功能照常。
 *
 * ── 失败隔离 ────────────────────────────────────────────────────────────────
 * 注册失败只撤销**本模块自己**已注册的路由，绝不触碰 roots/snapshot 路由、store 或派发；
 * 反之 roots/snapshot 注册失败也不影响本模块。disposer 可能是 Promise（`owner.effect` 产物），
 * 重复 dispose 幂等。
 */
import { readFile } from "node:fs/promises";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { OFFICE_ROUTE_BASE, type ConnectionLike } from "./office-remote.ts";
import type { OfficeLogPath } from "./office-log.ts";
import { readOfficeLocalCommunityAsset } from "./office-local-assets.ts";

/** 素材端点根路径（与办公室其余端点同一 `/api/cohub/office` 前缀，认证语义一致）。 */
export const OFFICE_ASSETS_BASE = OFFICE_ROUTE_BASE + "/assets";

/** 固定 allowlist：id 顺序即注册顺序，也是客户端可见的三张图。 */
export const OFFICE_ASSET_IDS = ["deepseek", "gpt", "gemini"] as const;

export type OfficeAssetId = (typeof OFFICE_ASSET_IDS)[number];

/** id → 端点路径（客户端契约，固定精确路由）。 */
export const OFFICE_ASSET_PATHS: Readonly<Record<OfficeAssetId, string>> = Object.freeze({
  deepseek: OFFICE_ASSETS_BASE + "/deepseek.png",
  gpt: OFFICE_ASSETS_BASE + "/gpt.png",
  gemini: OFFICE_ASSETS_BASE + "/gemini.png",
});

/** id → 文件名（allowlist；任何客户端字符串都不参与） 。 */
const ASSET_FILES: Readonly<Record<OfficeAssetId, string>> = Object.freeze({
  deepseek: "deepseek.png",
  gpt: "gpt.png",
  gemini: "gemini.png",
});

/** PNG 魔数：`\x89PNG\r\n\x1a\n`。避免把非 PNG 字节以 image/png 谎报出去。 */
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** id → 日志白名单路径（固定逻辑名，不含绝对素材路径）。 */
const ASSET_LOG_PATHS: Readonly<Record<OfficeAssetId, OfficeLogPath>> = Object.freeze({
  deepseek: "assets/deepseek.png",
  gpt: "assets/gpt.png",
  gemini: "assets/gemini.png",
});

/**
 * 包内素材目录。`src/office-assets.ts` 与构建后的 `lib/index.js` 都在包根下一层，
 * 所以同一个 `../assets/office-community/` 在源码与产物里解析到同一目录。
 */
export function officeAssetsDirectory(): string {
  return fileURLToPath(new URL("../assets/office-community/", import.meta.url));
}

/**
 * 诊断事件（发给 `office-log` 的持久 JSONL）。
 *
 * 只带稳定短码：`errorCode` 是 `office/asset-enoent` 这类枚举值，
 * **绝不**是原始异常文字或绝对素材路径。
 */
export interface OfficeAssetReport {
  path: OfficeLogPath;
  stage: "register" | "register-failed" | "read";
  status: number | null;
  errorCode: string | null;
}

export interface OfficeAssetsOptions {
  /**
   * 调用方显式传入的 connection（由 `ctx.inject(['connection'], child => …)` 的**子作用域**给出）。
   * 缺省时才回落到安装时读一次 `ctx.reflect.get('connection', false)`（向后兼容旧调用方）。
   */
  connection?: ConnectionLike | null;
  /** 只注册到别的前缀（测试用）。 */
  routeBase?: string;
  /** 素材目录覆盖（仅测试/诊断；缺省见 {@link officeAssetsDirectory}）。 */
  directory?: string | null;
  /** 读取实现覆盖（仅测试）：返回 null / 非 PNG 字节都按"暂无资源"处理。 */
  loadAsset?: ((id: OfficeAssetId) => Promise<Uint8Array | null>) | null;
  /**
   * 是否在**包内素材读失败后**回落到 DSH_HOME 固定目录（`office-local-assets.ts`）。
   * 默认 true：升级/重装后包内目录消失时，用户自己保存的本地素材继续可用。
   * 优先级固定为「包内 → DSH_HOME → 404 原生回退」，见该模块顶部契约。
   */
  localFallback?: boolean;
  /** 诊断回调（可选；用于把「注册成功/失败、读失败原因、HTTP 状态」落到持久日志）。 */
  report?: ((event: OfficeAssetReport) => void) | null;
}

export interface OfficeAssetsBridge {
  /** 已注册的路由（注册未完成时为空）。 */
  readonly paths: readonly string[];
  /** 三条路由是否全部接上宿主 `connection.fetch.register`。 */
  readonly registered: boolean;
  /** 未注册/注册失败的原因（诊断用，不是异常）。 */
  readonly unavailableReason: string;
  /** 实际使用的素材目录（诊断用，例如报告里写明真实路径）。 */
  readonly directory: string;
  dispose(): void;
}

/** 逐条回收 disposer：真实 disposer 可能返回 Promise，失败只吞不抛。 */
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

function errorResponse(): Response {
  return new Response(JSON.stringify({ ok: false, error: { code: "office/asset-unavailable", message: "暂无资源" } }), {
    status: 404,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function methodResponse(): Response {
  return new Response(JSON.stringify({ ok: false, error: { code: "office/method-not-allowed", message: "只支持 GET/HEAD" } }), {
    status: 405,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function isPng(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.length) return false;
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false;
  }
  return true;
}

function asBytes(value: Uint8Array | null | undefined): Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (!(value instanceof Uint8Array)) return null;
  return value.byteLength > 0 && isPng(value) ? value : null;
}

/**
 * 安装素材路由。只注册三条固定精确路由，全部沿宿主 `/api` admission + owner 门禁。
 */
export function applyOfficeAssets(ctx: any, options: OfficeAssetsOptions = {}): OfficeAssetsBridge {
  const base = (options.routeBase ?? OFFICE_ROUTE_BASE).replace(/\/+$/, "") + "/assets";
  const directory = resolvePath(options.directory ?? officeAssetsDirectory());
  const disposers: Array<() => void | Promise<void>> = [];
  const loadAsset = options.loadAsset ?? null;
  const localFallback = options.localFallback !== false;
  const report = options.report ?? null;
  let disposed = false;
  let registeredRoutes = 0;
  let unavailableReason = "";

  // 服务发现点唯一：调用方（office-runtime 的 connection 子作用域）显式传入。
  // 只有旧调用方没传时才在安装时读一次；`reflect.get(name, false)` 的第二参数语义是
  // 「允许返回提供者尚未 ACTIVE 的实现」，**不是**「订阅服务就绪」——它不会等待、也不会
  // 在服务后到时重跑。所以生命周期就绪必须靠 `ctx.inject(['connection'], …)`，
  // 这也是本文件不再自己承担就绪检测的原因。
  const reflect = typeof ctx?.reflect?.get === "function" ? ctx.reflect : null;
  const connection: ConnectionLike | null = options.connection !== undefined
    ? options.connection
    : (reflect ? reflect.get("connection", false) ?? null : null);

  function pathOf(id: OfficeAssetId): string {
    return base + "/" + ASSET_FILES[id];
  }

  /**
   * 读取一张图：文件名与目录都来自闭包，客户端输入不参与。
   * 失败**不再压成 null**：ENOENT / EACCES·EPERM / 非 PNG / 其它读失败分别带稳定短码返回，
   * 供持久日志区分（`office/asset-enoent` 等），但对外仍是同一个 404「暂无资源」。
   */
  async function readAsset(id: OfficeAssetId): Promise<{ bytes: Uint8Array | null; errorCode: string | null }> {
    if (loadAsset !== null) {
      try {
        const bytes = asBytes(await loadAsset(id));
        return { bytes, errorCode: bytes === null ? "office/asset-invalid-png" : null };
      } catch {
        return { bytes: null, errorCode: "office/asset-read-failed" };
      }
    }
    const file = join(directory, ASSET_FILES[id]);
    // 防御层：即使 allowlist 被改坏，也不允许解析到素材目录之外。
    if (dirname(resolvePath(file)) === directory) {
      try {
        const bytes = asBytes(await readFile(file));
        if (bytes !== null) return { bytes, errorCode: null };
        // 包内字节损坏 → 与"缺失"同一处理：继续尝试 DSH_HOME（不把坏字节发出去）。
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        const errorCode = code === "ENOENT"
          ? "office/asset-enoent"
          : code === "EACCES" || code === "EPERM"
            ? "office/asset-eacces"
            : "office/asset-read-failed";
        // 包内读失败 → 记下稳定码，交给下面的本地回落决定是否改写。
        if (!localFallback) return { bytes: null, errorCode };
      }
    } else if (!localFallback) {
      return { bytes: null, errorCode: "office/asset-invalid-path" };
    }
    // 第二来源：DSH_HOME 固定目录（本地保存的社区图集）。ID 白名单与签名/manifest 校验
    // 都在 office-local-assets 内完成；这里拿到的要么是校验过的字节，要么 null。
    try {
      const local = asBytes(await readOfficeLocalCommunityAsset(id));
      if (local !== null) return { bytes: local, errorCode: null };
      return { bytes: null, errorCode: "office/asset-local-unavailable" };
    } catch {
      return { bytes: null, errorCode: "office/asset-local-read-failed" };
    }
  }

  async function handle(request: Request, id: OfficeAssetId): Promise<Response> {
    // 真实宿主按 route.methods 过滤；进程内直调时兜底保持同样语义。
    if (request.method !== "GET" && request.method !== "HEAD") return methodResponse();
    // 注意：request.url 的路径末段与查询串**完全不参与**文件定位。
    const read = await readAsset(id);
    const status = read.bytes === null ? 404 : 200;
    report?.({
      path: ASSET_LOG_PATHS[id],
      stage: "read",
      status,
      errorCode: status === 404 ? read.errorCode ?? "office/asset-unavailable" : null,
    });
    if (read.bytes === null) return errorResponse();
    const bytes = read.bytes;
    const headers: Record<string, string> = {
      "content-type": "image/png",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-length": String(bytes.byteLength),
    };
    const body = request.method === "HEAD" ? null : new Uint8Array(bytes);
    return new Response(body, { status: 200, headers });
  }

  // ── 注册：只走 connection.fetch.register（认证与 owner 门禁在宿主 /api handler） ──
  if (disposed) {
    unavailableReason = "bridge disposed before registration";
  } else if (connection === null || typeof connection.fetch?.register !== "function") {
    unavailableReason = "connection.fetch service is unavailable (no caller-provided connection and no connection service); asset routes stay unregistered instead of exposing an unauthenticated endpoint";
    for (const id of OFFICE_ASSET_IDS) {
      report?.({ path: ASSET_LOG_PATHS[id], stage: "register-failed", status: null, errorCode: "office/no-connection" });
    }
  } else {
    const register = connection.fetch.register.bind(connection.fetch);
    const keepDisposer = (off: unknown): void => {
      if (typeof off === "function") disposers.push(off as () => void | Promise<void>);
    };
    for (const id of OFFICE_ASSET_IDS) {
      try {
        keepDisposer(register({
          path: pathOf(id),
          methods: ["GET", "HEAD"],
          requestBody: "buffered",
          fetch: (request) => handle(request, id),
        }));
        registeredRoutes += 1;
        // 路由数来自真实 register 计数（不凭 paths 常量假报成功）。
        report?.({ path: ASSET_LOG_PATHS[id], stage: "register", status: null, errorCode: null });
      } catch (error) {
        // 只撤销本模块自己的路由：roots/snapshot、store、派发一律不受影响。
        runDisposers(disposers.splice(0));
        registeredRoutes = 0;
        report?.({ path: ASSET_LOG_PATHS[id], stage: "register-failed", status: null, errorCode: "office/route-register-failed" });
        unavailableReason = "connection.fetch.register failed for " + pathOf(id) + ": "
          + String((error as Error)?.message ?? error);
        break;
      }
    }
  }

  const bridge: OfficeAssetsBridge = {
    get paths(): readonly string[] {
      return unavailableReason === "" && registeredRoutes === OFFICE_ASSET_IDS.length
        ? OFFICE_ASSET_IDS.map(pathOf)
        : [];
    },
    get registered() {
      return this.paths.length > 0;
    },
    get unavailableReason() {
      return unavailableReason;
    },
    get directory() {
      return directory;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      runDisposers(disposers.splice(0));
      registeredRoutes = 0;
    },
  };

  if (bridge.registered && typeof ctx?.effect === "function") {
    try {
      ctx.effect(() => () => bridge.dispose(), "cohub: office assets");
    } catch { /* effect 不可用不影响注册结果 */ }
  }
  return bridge;
}
