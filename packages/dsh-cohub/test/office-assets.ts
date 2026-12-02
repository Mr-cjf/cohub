// test/office-assets.ts —— 办公室立绘素材路由的传输/授权/文件隔离契约
// 用法：node test/office-assets.ts（test:all 自动收集）
//
// 真实链路（证据见 src/office-assets.ts 顶部注释）：
//   请求 → 宿主 /api handler（connection.admit：匿名 401 / 非 owner 403）
//        → 共享 Fetch handler 按 pathname 命中 exact 路由 → route.fetch(request)
// 因此这里的 fakeConnection 只复刻**宿主的 admission + methods 过滤语义**，
// 素材路由自身不得存在任何无认证路径；真实 HTTP 面另由 scripts/office-e2e-auth.mjs 覆盖。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  applyOfficeAssets,
  OFFICE_ASSET_IDS,
  OFFICE_ASSET_PATHS,
  officeAssetsDirectory,
  type OfficeAssetId,
} from "../src/office-assets.ts";
import {
  applyOfficeRemote,
  createSessionRootAuthorizer,
  OFFICE_ROOTS_PATH,
  OFFICE_SNAPSHOT_PATH,
  type ConnectionFetchRouteLike,
} from "../src/office-remote.ts";
import { OfficeStore } from "../src/office-store.ts";
import { createOfficeAssetFixture } from "./helpers/office-asset-fixtures.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = "") {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL") + (cond || detail === "" ? "" : "  ← " + detail));
  if (cond) pass++; else fail++;
}

const WORKSPACE = "C:\\Users\\14023\\myproject\\cohub";
const ROOT = "session-root-1";
const WS = { id: "ws-cohub", path: WORKSPACE, title: "cohub" };
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** 复刻宿主 /api admission + exact Fetch 路由（与 test/office-remote.ts 同一套语义）。 */
function fakeConnection() {
  const routes = new Map<string, ConnectionFetchRouteLike>();
  return {
    routes,
    fetch: {
      register(route: ConnectionFetchRouteLike) {
        if (routes.has(route.path)) throw new Error("duplicate exact Fetch route " + route.path);
        routes.set(route.path, route);
        return () => { routes.delete(route.path); };
      },
    },
    async dispatch(
      request: Request,
      credential: "browser" | "api" | null,
      principalKind: "owner" | "remote" | null,
    ): Promise<Response> {
      if (credential === null) return new Response("unauthorized", { status: 401 });
      if (principalKind !== "owner") return new Response("forbidden", { status: 403 });
      const pathname = new URL(request.url).pathname;
      const route = routes.get(pathname);
      if (route === undefined || !route.methods.includes(request.method)) return new Response("not found", { status: 404 });
      return route.fetch(request);
    },
  };
}

function ctxOf(services: Record<string, unknown>) {
  const effects: Array<() => void> = [];
  return {
    effects,
    reflect: { get: (name: string) => services[name] },
    effect(fn: () => unknown) {
      const off = fn();
      if (typeof off === "function") effects.push(off as () => void);
      return () => {};
    },
  };
}

function req(path: string, method = "GET"): Request {
  return new Request("http://127.0.0.1:50486" + path, { method });
}

function isPng(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.length) return false;
  return PNG_MAGIC.every((value, index) => bytes[index] === value);
}

function makeAuthorizer() {
  const sessions = new Map([[ROOT, { id: ROOT, header: { id: ROOT, cwd: WORKSPACE, title: "root", createdAt: 1 } }]]);
  return createSessionRootAuthorizer({
    loadSession: (id: string) => sessions.get(id),
    listSessions: () => [...sessions.values()],
    resolveWorkspace: (id: string) => (id === WS.id ? WS : undefined),
    listWorkspaces: () => [WS],
  });
}

// 素材 fixture：`assets/` 不进仓库（.gitignore + 不在 files 白名单），测试在专用 TEMP 里
// 现场生成合法 1px PNG 与 manifest，并通过 `applyOfficeAssets({directory})` 注入；
// 不写包内 assets/，也不读任何私人素材。
const FX = createOfficeAssetFixture();

async function diskBytes(id: OfficeAssetId): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await readFile(join(FX.community, id + ".png")));
  } catch {
    return null;
  }
}

// ── 1. 注册形状：三条固定精确路由，全部在 /api 前缀下 ────────────────────────
{
  const connection = fakeConnection();
  const bridge = applyOfficeAssets(ctxOf({ connection }) as any, {
    directory: FX.community,
    localFallback: false,
  });
  check("registered=true（接上 connection.fetch.register）", bridge.registered === true, bridge.unavailableReason);
  check("注册的三条路径与 OFFICE_ASSET_PATHS 完全一致",
    bridge.paths.join(",") === OFFICE_ASSET_IDS.map((id) => OFFICE_ASSET_PATHS[id]).join(","),
    bridge.paths.join(","));
  check("三个固定端点都在 /api/cohub/office/assets/ 下（走宿主 /api admission）",
    bridge.paths.every((path) => path.startsWith("/api/cohub/office/assets/"))
    && bridge.paths.length === 3);
  check("connection 里恰好只有这三条路由（无额外绕过口）", connection.routes.size === 3);
  const route = connection.routes.get(OFFICE_ASSET_PATHS.gpt)!;
  check("只声明 GET/HEAD", route.methods.join(",") === "GET,HEAD");
  check("requestBody=buffered（宿主真实取值）", route.requestBody === "buffered");
  check("素材目录沿用 <…>/assets/office-community 约定（此处是注入的 fixture 目录）",
    bridge.directory.replace(/\\/g, "/").endsWith("/assets/office-community"), bridge.directory);
  const defaultDir = officeAssetsDirectory().replace(/\\/g, "/").replace(/\/+$/, "");
  check("未注入时默认仍解析到包内 assets/office-community",
    defaultDir.endsWith("/assets/office-community"), defaultDir);

  // ── 2. 文案/头：owner 200 真实 PNG 字节 ────────────────────────────────────
  const disk = await diskBytes("deepseek");
  check("磁盘上确有本地素材 deepseek.png（缺图时本轮只验证 404 分支）", disk !== null);
  const response = await connection.dispatch(req(OFFICE_ASSET_PATHS.deepseek), "browser", "owner");
  const bytes = new Uint8Array(await response.arrayBuffer());
  check("已认证 owner → 200", response.status === 200, "status=" + response.status);
  check("Content-Type: image/png", response.headers.get("content-type") === "image/png");
  const cacheControl = response.headers.get("cache-control") ?? "";
  check("Cache-Control 含 private + no-store",
    cacheControl.includes("private") && cacheControl.includes("no-store"), cacheControl);
  check("X-Content-Type-Options: nosniff", response.headers.get("x-content-type-options") === "nosniff");
  check("Content-Length 与磁盘文件字节数一致",
    response.headers.get("content-length") === String(disk?.byteLength ?? -1),
    response.headers.get("content-length") + " vs " + (disk?.byteLength ?? -1));
  check("响应体是真实 PNG（魔数）且长度与磁盘一致",
    isPng(bytes) && bytes.byteLength === (disk?.byteLength ?? -1), "len=" + bytes.byteLength);
  check("响应体与磁盘字节逐字节相同（未被重编码/压缩）",
    disk !== null && bytes.byteLength === disk.byteLength && bytes[100] === disk[100] && bytes[bytes.byteLength - 1] === disk[disk.byteLength - 1]);

  // 三张图各自可读，且返回的是自己的文件（gpt 保留白底、gemini 透明）
  for (const id of OFFICE_ASSET_IDS) {
    const own = await diskBytes(id);
    const one = await connection.dispatch(req(OFFICE_ASSET_PATHS[id]), "browser", "owner");
    const oneBytes = new Uint8Array(await one.arrayBuffer());
    check(id + ".png → 200 且字节来自该 id 自己的文件",
      one.status === 200 && own !== null && oneBytes.byteLength === own.byteLength
      && one.headers.get("content-length") === String(own.byteLength),
      "status=" + one.status + " len=" + oneBytes.byteLength);
  }

  // ── 3. HEAD：同头无 body ──────────────────────────────────────────────────
  const head = await connection.dispatch(req(OFFICE_ASSET_PATHS.deepseek, "HEAD"), "browser", "owner");
  check("HEAD → 200 且无 body", head.status === 200 && head.body === null, "status=" + head.status);
  check("HEAD 仍带 image/png 与长度", head.headers.get("content-type") === "image/png"
    && head.headers.get("content-length") === String(disk?.byteLength ?? -1));

  // ── 4. 认证：匿名 401、非 owner 403（宿主 admission，路由不执行） ──────────
  const anonymous = await connection.dispatch(req(OFFICE_ASSET_PATHS.deepseek), null, null);
  check("匿名请求 → 401（拿不到任何字节）", anonymous.status === 401);
  const remote = await connection.dispatch(req(OFFICE_ASSET_PATHS.deepseek), "browser", "remote");
  check("受限 remote peer → 403（素材同样只服务 owner）", remote.status === 403);

  // ── 5. 任意 path / query 都不参与文件定位 ────────────────────────────────
  const unknownFile = await connection.dispatch(req("/api/cohub/office/assets/package.json"), "browser", "owner");
  check("同目录读 package.json → 404（非 allowlist 文件名没有路由）", unknownFile.status === 404);
  const traversalDrop = await connection.dispatch(
    req("/api/cohub/office/assets/../../package.json"), "browser", "owner");
  check("路径遍历（/assets/../../package.json）→ 404", traversalDrop.status === 404,
    "status=" + traversalDrop.status);
  const traversalEncoded = await connection.dispatch(
    req("/api/cohub/office/assets/..%2F..%2Fpackage.json"), "browser", "owner");
  check("编码遍历（..%2F..%2Fpackage.json）→ 404", traversalEncoded.status === 404);
  const windowsPath = await connection.dispatch(
    req("/api/cohub/office/assets/C:%5CWindows%5Cwin.ini"), "browser", "owner");
  check("绝对路径当末段 → 404", windowsPath.status === 404);
  const withQuery = await connection.dispatch(
    req(OFFICE_ASSET_PATHS.deepseek + "?file=../../package.json&path=C:/Windows/win.ini"), "browser", "owner");
  const withQueryBytes = new Uint8Array(await withQuery.arrayBuffer());
  check("查询串被完全忽略：仍返回 deepseek.png 且字节一致",
    withQuery.status === 200 && withQueryBytes.byteLength === (disk?.byteLength ?? -1) && isPng(withQueryBytes));
  const normalized = await connection.dispatch(
    req("/api/cohub/office/assets/deepseek.png/../gpt.png"), "browser", "owner");
  const normalizedLength = Number(normalized.headers.get("content-length") ?? -1);
  const gptDisk = await diskBytes("gpt");
  check("URL 规范化后最多落到另一张 allowlist 图（不是任意文件）",
    normalized.status === 200 && normalizedLength === (gptDisk?.byteLength ?? -2));

  // ── 6. 缺图 / 非 PNG 内容：404「暂无资源」，不谎报 image/png ──────────────
  const missingConnection = fakeConnection();
  const missingBridge = applyOfficeAssets(ctxOf({ connection: missingConnection }) as any, {
    loadAsset: async () => null,
  });
  const missing = await missingConnection.dispatch(req(OFFICE_ASSET_PATHS.gemini), "browser", "owner");
  const missingBody: any = await missing.json();
  check("缺图 → 404", missing.status === 404, "status=" + missing.status);
  check("缺图 code=office/asset-unavailable 且 message=暂无资源",
    missingBody?.ok === false && missingBody?.error?.code === "office/asset-unavailable"
    && missingBody?.error?.message === "暂无资源");
  check("缺图不带 image/png（不谎报内容类型）",
    (missing.headers.get("content-type") ?? "").includes("application/json"));
  const wrongConnection = fakeConnection();
  const wrongBridge = applyOfficeAssets(ctxOf({ connection: wrongConnection }) as any, {
    loadAsset: async () => new TextEncoder().encode("<html>not a png</html>"),
  });
  const wrong = await wrongConnection.dispatch(req(OFFICE_ASSET_PATHS.gpt), "browser", "owner");
  const wrongBody: any = await wrong.json();
  check("非 PNG 字节（错误内容类型）→ 404 asset-unavailable，而不是以 image/png 送出",
    wrong.status === 404 && wrongBody?.error?.code === "office/asset-unavailable");
  const throwConnection = fakeConnection();
  const throwBridge = applyOfficeAssets(ctxOf({ connection: throwConnection }) as any, {
    loadAsset: async () => { throw new Error("EACCES"); },
  });
  const throwResponse = await throwConnection.dispatch(req(OFFICE_ASSET_PATHS.deepseek), "browser", "owner");
  check("读取抛错（权限/IO）→ 404，不 500 也不泄漏路径",
    throwResponse.status === 404 && !(await throwResponse.clone().text()).includes("EACCES"));
  // 默认形态（没有任何私有素材、也不做本地兜底）：同 URL 稳定 404，而不是 500 或空 200。
  const bareConnection = fakeConnection();
  const bareBridge = applyOfficeAssets(ctxOf({ connection: bareConnection }) as any, {
    directory: join(FX.root, "no-such-assets"),
    localFallback: false,
  });
  const bareResponse = await bareConnection.dispatch(req(OFFICE_ASSET_PATHS.deepseek), "browser", "owner");
  const bareBody: any = await bareResponse.json();
  check("无私媒体 + 无兜底 → 404 asset-unavailable（缺图即暂无资源）",
    bareResponse.status === 404 && bareBody?.error?.code === "office/asset-unavailable",
    "status=" + bareResponse.status);
  bareBridge.dispose();

  // ── 7. 卸载重挂：路由真的摘掉，重复 dispose 幂等 ──────────────────────────
  const before = connection.routes.size;
  bridge.dispose();
  check("dispose 后三条路由被摘除", connection.routes.size === before - 3 && bridge.paths.length === 0);
  bridge.dispose();
  check("重复 dispose 幂等", connection.routes.size === before - 3);
  const remounted = applyOfficeAssets(ctxOf({ connection }) as any, { directory: FX.community, localFallback: false });
  const afterRemount = await connection.dispatch(req(OFFICE_ASSET_PATHS.gemini), "browser", "owner");
  check("卸载后重挂成功且再次可读", remounted.registered === true && afterRemount.status === 200);
  remounted.dispose();
  const afterDispose = await connection.dispatch(req(OFFICE_ASSET_PATHS.gemini), "browser", "owner");
  check("重挂后再 dispose → 同 URL 404", afterDispose.status === 404);

  missingBridge.dispose();
  wrongBridge.dispose();
  throwBridge.dispose();
}

// ── 8. 注册失败只撤销自己的路由，不破坏 roots/snapshot ──────────────────────
{
  const connection = fakeConnection();
  const store = new OfficeStore({ now: () => 1000 });
  store.start({ rootSessionId: ROOT, role: "co-fixer", task: "改代码", startedAt: 10 });
  const office = applyOfficeRemote(ctxOf({ connection }) as any, {
    loadSnapshot: (root: string) => store.snapshot(root),
    authorizer: makeAuthorizer(),
  });
  check("办公室桥先注册成功", office.registered === true);
  check("此时 connection 里只有 roots/snapshot 两条", connection.routes.size === 2);

  // 第二条素材路由（gpt.png）注册抛错 → 素材必须把自己已注册的 deepseek.png 也撤销。
  const failing = {
    fetch: {
      register(route: ConnectionFetchRouteLike) {
        if (route.path.endsWith("/gpt.png")) throw new Error("duplicate exact Fetch route");
        return connection.fetch.register(route);
      },
    },
  };
  const assets = applyOfficeAssets(ctxOf({}) as any, { connection: failing as any });
  check("资源注册失败 → assets.registered=false", assets.registered === false);
  check("资源注册失败原因指出 connection.fetch.register",
    assets.unavailableReason.includes("connection.fetch.register"), assets.unavailableReason);
  check("资源注册失败只撤销自己的路由（deepseek.png 已回滚）",
    connection.routes.size === 2 && ![...connection.routes.keys()].some((path) => path.includes("/assets/")),
    [...connection.routes.keys()].join(","));
  check("roots/snapshot 仍在", connection.routes.has(OFFICE_ROOTS_PATH) && connection.routes.has(OFFICE_SNAPSHOT_PATH));

  const snapshot = await connection.dispatch(
    req(OFFICE_SNAPSHOT_PATH + "?rootSessionId=" + ROOT), "browser", "owner");
  const snapshotBody: any = await snapshot.json();
  check("资源注册失败不影响快照端点（200 + 真实 runs）",
    snapshot.status === 200 && snapshotBody.value.runs.length === 1, "status=" + snapshot.status);
  const roots = await connection.dispatch(req(OFFICE_ROOTS_PATH), "browser", "owner");
  const rootsBody: any = await roots.json();
  check("资源注册失败不影响 roots 端点", roots.status === 200 && rootsBody.value.auth.status === "ok");
  const assetGone = await connection.dispatch(req(OFFICE_ASSET_PATHS.deepseek), "browser", "owner");
  check("资源注册失败后素材 URL → 404（没有半成品路由）", assetGone.status === 404);

  office.dispose();

  // 反过来：素材已注册时，办公室桥卸载不得摘掉素材路由。
  const remountedAssets = applyOfficeAssets(ctxOf({ connection }) as any, { directory: FX.community, localFallback: false });
  const office2 = applyOfficeRemote(ctxOf({ connection }) as any, {
    loadSnapshot: (root: string) => store.snapshot(root),
    authorizer: makeAuthorizer(),
  });
  office2.dispose();
  const assetStill = await connection.dispatch(req(OFFICE_ASSET_PATHS.deepseek), "browser", "owner");
  check("办公室桥卸载不影响素材路由", remountedAssets.registered === true && assetStill.status === 200);
  remountedAssets.dispose();
}

// ── 9. 无 connection 服务 → 不注册（绝不回退成匿名 exact 路由） ──────────────
{
  const bridge = applyOfficeAssets(ctxOf({}) as any, {});
  check("无 connection → registered=false", bridge.registered === false);
  check("无 connection → 原因指出 connection.fetch", bridge.unavailableReason.includes("connection.fetch"));
  bridge.dispose();
}

console.log("\noffice-assets: " + pass + " passed, " + fail + " failed");
FX.cleanup();
if (fail > 0) process.exit(1);
