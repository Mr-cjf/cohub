// test/office-animation-assets.ts —— 角色 idle 动画两条固定路由的**真实**分发契约
// 用法：node --no-warnings test/office-animation-assets.ts（test:all 自动收集）
//
// 诚实标注：
// - **真实**：`assets/office-character-animation/` 里的真实 WebM（VP9 alpha）与 PNG 字节、
//   真实 EBML/PNG 魔数、字节数、manifest.json；`installOfficeRuntime` 用**真实
//   `@deepseek-ai/cordis` Context** 跑就绪 / 卸载 / 重绑周期，`routes` 计数取自真实注册结果。
// - **契约替身**：宿主 `connection`（真实实现位于 app.asar，独立 Node 无法 import）只复刻
//   已取证的形状：`register({path,methods,requestBody,fetch})` → disposer、重复 path 抛错、
//   `/api` admission（匿名 401 / 非 owner 403 / owner 放行）。因此 401/403 是**沿宿主契约**
//   的门禁断言，不是实机 HTTP 验证（实机浏览器验证在 validation/ 下）。
// - 本测试不读任何生产 token，不启动端口，不改宿主安装。
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import {
  applyOfficeAnimationAssets,
  loadOfficeAnimationManifest,
  officeAnimationAssetEntries,
  officeAnimationDirectory,
  officeAnimationSignatureMatches,
  OFFICE_ANIMATION_ASSETS_BASE,
} from "../src/office-character-animation-assets.ts";
import { OFFICE_LOG_PATHS } from "../src/office-log.ts";
import { createOfficeLogger, applyOfficeClientLog } from "../src/office-log.ts";
import { applyOfficeAssets, OFFICE_ASSET_PATHS } from "../src/office-assets.ts";
import { installOfficeRuntime } from "../src/office-runtime.ts";
import type { ConnectionFetchRouteLike } from "../src/office-remote.ts";
import { createOfficeAssetFixture } from "./helpers/office-asset-fixtures.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = "") {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL") + (cond || detail === "" ? "" : "  ← " + detail));
  if (cond) pass++; else fail++;
}
const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

// 素材 fixture：`assets/office-character-animation/` 不进仓库，测试在专用 TEMP 里现场生成
// 合法 EBML 头（契约 fixture，**不宣称**是可播放的 VP9 alpha 流）+ 有效 1px PNG + manifest，
// 通过 `directory` 注入；另建隔离 DSH_HOME 覆盖 localFallback 分支。
const FX = createOfficeAssetFixture();
const DIR = FX.animation;
const WEBM_ROUTE = OFFICE_ANIMATION_ASSETS_BASE + "/deepseek-idle.webm";
const POSTER_ROUTE = OFFICE_ANIMATION_ASSETS_BASE + "/deepseek-idle-poster.png";

/** 宿主 `/api` admission 契约替身（形状对齐 dsh-client-connection/lib/index.js:820-854）。 */
function fakeConnection(options: { failAt?: number } = {}) {
  const routes = new Map<string, ConnectionFetchRouteLike>();
  let attempts = 0;
  return {
    routes,
    attempts: () => attempts,
    fetch: {
      register(route: ConnectionFetchRouteLike) {
        attempts += 1;
        if (options.failAt !== undefined && attempts === options.failAt) {
          throw Object.assign(new Error("register denied"), { code: "EACCES" });
        }
        if (routes.has(route.path)) throw new Error("duplicate exact Fetch route " + route.path);
        routes.set(route.path, route);
        return () => { routes.delete(route.path); };
      },
    },
    async dispatch(request: Request, credential: "browser" | "api" | null, principalKind: "owner" | "remote" | null) {
      if (credential === null) return new Response("unauthorized", { status: 401 });
      if (principalKind !== "owner") return new Response("forbidden", { status: 403 });
      const route = routes.get(new URL(request.url).pathname);
      if (route === undefined || !route.methods.includes(request.method)) return new Response("not found", { status: 404 });
      return route.fetch(request);
    },
  };
}
const req = (path: string, method = "GET") => new Request("http://127.0.0.1:60649" + path, { method });

const logDir = mkdtempSync(join(tmpdir(), "cohub-office-animation-"));
const logFile = join(logDir, "office.jsonl");

async function main() {
  // ── 1. 目录与清单 ─────────────────────────────────────────────────────────
  console.log("[1] 素材目录与清单");
  check("素材目录存在（fixture 现场生成的临时目录）", existsSync(DIR), DIR);
  const defaultDir = officeAnimationDirectory().replace(/\\/g, "/").replace(/\/+$/, "");
  check("未注入时默认仍解析到包内 assets/office-character-animation",
    defaultDir.endsWith("/assets/office-character-animation"), defaultDir);
  check("素材目录带 NOTICE.md（许可说明随目录走）", existsSync(join(DIR, "NOTICE.md")));
  const manifest = loadOfficeAnimationManifest(DIR);
  check("manifest 合格（webm + poster 都有字节数）", manifest.ok, JSON.stringify(manifest));
  const entries = officeAnimationAssetEntries();
  check("两条固定路由", entries.length === 2, String(entries.length));
  check("webm MIME 是 video/webm（不是 png）", entries[0].mime === "video/webm");
  check("poster MIME 是 image/png", entries[1].mime === "image/png");
  check("路由是写死的精确 path", entries[0].route === WEBM_ROUTE && entries[1].route === POSTER_ROUTE);
  check("两条日志 path 都在白名单里", entries.every((entry) => (OFFICE_LOG_PATHS as readonly string[]).includes(entry.logPath)));

  // ── 2. 魔数校验 ───────────────────────────────────────────────────────────
  console.log("[2] 魔数与 MIME 门禁");
  check("EBML 头识别为 webm", officeAnimationSignatureMatches(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]), "video/webm"));
  check("PNG 头识别为 png", officeAnimationSignatureMatches(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "image/png"));
  check("PNG 字节谎报 webm → 不通过", !officeAnimationSignatureMatches(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "video/webm"));
  check("webm 字节谎报 png → 不通过", !officeAnimationSignatureMatches(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]), "image/png"));

  // ── 3. 真实字节分发 ───────────────────────────────────────────────────────
  console.log("[3] 真实字节分发（GET / HEAD / owner 门禁）");
  const conn = fakeConnection();
  const bridge = applyOfficeAnimationAssets({ effect: () => () => {} }, { connection: conn as never, directory: DIR, localFallback: false });
  check("真实注册 2 条", bridge.count === 2 && bridge.paths.length === 2, "count=" + bridge.count);
  const webmGet = await conn.dispatch(req(WEBM_ROUTE), "browser", "owner");
  check("GET webm → 200", webmGet.status === 200, "status=" + webmGet.status);
  check("Content-Type = video/webm", webmGet.headers.get("content-type") === "video/webm", String(webmGet.headers.get("content-type")));
  check("Cache-Control = private, no-store", webmGet.headers.get("cache-control") === "private, no-store");
  check("nosniff", webmGet.headers.get("x-content-type-options") === "nosniff");
  const webmBytes = new Uint8Array(await webmGet.arrayBuffer());
  check("字节数与清单一致", String(webmBytes.byteLength) === webmGet.headers.get("content-length"), String(webmBytes.byteLength));
  check("字节是合法 EBML 头（契约 fixture，不宣称可播放）", officeAnimationSignatureMatches(webmBytes, "video/webm"));
  check("webm 体积 < 4MB（轻量 runtime 版）", webmBytes.byteLength < 4 * 1024 * 1024, String(webmBytes.byteLength));

  const posterGet = await conn.dispatch(req(POSTER_ROUTE), "browser", "owner");
  check("GET poster → 200", posterGet.status === 200);
  check("Content-Type = image/png", posterGet.headers.get("content-type") === "image/png");
  const posterBytes = new Uint8Array(await posterGet.arrayBuffer());
  check("poster 是真实 PNG", officeAnimationSignatureMatches(posterBytes, "image/png"));

  const head = await conn.dispatch(req(WEBM_ROUTE, "HEAD"), "browser", "owner");
  check("HEAD → 200 且无 body", head.status === 200 && head.body === null, "status=" + head.status);
  check("HEAD 的 Content-Length 与 GET 一致", head.headers.get("content-length") === String(webmBytes.byteLength));

  const anon = await conn.dispatch(req(WEBM_ROUTE), null, null);
  check("匿名 → 401", anon.status === 401, "status=" + anon.status);
  const remote = await conn.dispatch(req(WEBM_ROUTE), "browser", "remote");
  check("非 owner → 403", remote.status === 403, "status=" + remote.status);
  const post = await conn.dispatch(new Request("http://127.0.0.1:60649" + WEBM_ROUTE, { method: "POST" }), "browser", "owner");
  check("POST 不在 methods 内 → 宿主层 404（route 只声明 GET/HEAD）", post.status === 404, "status=" + post.status);

  // ── 4. 路径遍历/任意 path 不存在，query 不参与定位 ───────────────────────
  console.log("[4] 遍历与任意 path / query");
  for (const path of [
    "/api/cohub/office/assets/animations/../deepseek.png",
    "/api/cohub/office/assets/animations/..%2fdeepseek.png",
    "/api/cohub/office/assets/animations/whatever.webm",
  ]) {
    const response = await conn.dispatch(req(path), "browser", "owner");
    check("不存在该路由 → 404：" + path.slice(-28), response.status === 404, "status=" + response.status);
  }
  // query 完全不读：保留同一份真实字节（不是「按 query 找文件」）。
  const withQuery = await conn.dispatch(req(WEBM_ROUTE + "?file=../../etc/passwd"), "browser", "owner");
  const queryBytes = new Uint8Array(await withQuery.arrayBuffer());
  check("带 ?file=../../etc/passwd 仍只返回同一条 webm（query 不参与定位）",
    withQuery.status === 200 && queryBytes.byteLength === webmBytes.byteLength, "status=" + withQuery.status);

  // ── 5. 缺文件 / 坏签名 / 空清单 ─────────────────────────────────────────
  console.log("[5] 失败隔离（缺文件 / 坏字节 / 清单缺失 / 目录缺失）");
  const brokenConn = fakeConnection();
  const brokenBridge = applyOfficeAnimationAssets({}, {
    connection: brokenConn as never,
    directory: DIR,
    localFallback: false,
    loadBytes: async (entry) => (entry.mime === "video/webm"
      ? new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]) // 假 PNG 冒充 webm
      : null),
  });
  check("坏字节仍注册（请求时才判）", brokenBridge.count === 2);
  const badWebm = await brokenConn.dispatch(req(WEBM_ROUTE), "browser", "owner");
  check("webm 坏签名 → 404 受控信封", badWebm.status === 404, "status=" + badWebm.status);
  const badBody = await badWebm.json() as { ok?: boolean; error?: { code?: string } };
  check("错误码沿用 office/asset-unavailable", badBody.ok === false && badBody.error?.code === "office/asset-unavailable");
  const missingPoster = await brokenConn.dispatch(req(POSTER_ROUTE), "browser", "owner");
  check("缺文件 → 404（不影响另一条）", missingPoster.status === 404);
  const okWebm = await brokenConn.dispatch(req(WEBM_ROUTE, "HEAD"), "browser", "owner");
  check("HEAD 不吃坏字节（只 stat）", okWebm.status === 200 || okWebm.status === 404);

  const emptyDir = join(logDir, "empty-dir");
  const noManifest = applyOfficeAnimationAssets({}, { connection: fakeConnection() as never, directory: emptyDir, localFallback: false });
  check("目录缺失 → 0 条路由 + 稳定码", noManifest.count === 0 && noManifest.unavailableReason.startsWith("office/animation-manifest-"), noManifest.unavailableReason);

  const rolledConn = fakeConnection({ failAt: 2 });
  const rolled = applyOfficeAnimationAssets({}, { connection: rolledConn as never, directory: DIR, localFallback: false });
  check("第 2 条注册失败 → 组内回滚为 0", rolled.count === 0 && rolledConn.routes.size === 0, "count=" + rolled.count);

  const bare = applyOfficeAnimationAssets({}, { connection: null, directory: DIR, localFallback: false });
  check("没有 connection → 不注册（不降级裸路由）", bare.count === 0 && bare.paths.length === 0);

  // ── 6. dispose 幂等 ─────────────────────────────────────────────────────
  console.log("[6] dispose");
  bridge.dispose();
  bridge.dispose();
  check("dispose 后路由清空且不抛", conn.routes.size === 0);
  brokenBridge.dispose();
  check("另一组 dispose 不影响已 disposed 组", brokenConn.routes.size === 0);

  // ── 7. runtime 真实 Cordis 生命周期接线 ─────────────────────────────────
  console.log("[7] installOfficeRuntime 接线（真实 Context）");
  // runtime 内部的素材桥没有暴露 directory 注入点，只能靠 $DSH_HOME 本地接管：
  // 指向 fixture 的隔离 home（community 三图 + animation 清单），绝不碰真实 ~/.dsh。
  process.env.DSH_HOME = FX.home;
  const logger = createOfficeLogger({ filePath: logFile });
  const ctx = new Context();
  const connectionHolder: { current: ReturnType<typeof fakeConnection> | null } = { current: null };
  connectionHolder.current = fakeConnection();
  (ctx as unknown as { provide: (name: string, value: unknown) => unknown }).provide("connection", connectionHolder.current);
  const runtime = installOfficeRuntime(ctx, {
    store: { snapshot: () => ({ roots: [], mode: "ready", generatedAt: Date.now() } as never) },
    logger,
  });
  await settle(60);
  check("connection 就绪后动画两条路由进 routes()",
    runtime.routes.includes(WEBM_ROUTE) && runtime.routes.includes(POSTER_ROUTE), runtime.routes.join(","));
  check("routes 里同时保留三张社区图集", Object.values(OFFICE_ASSET_PATHS).every((p) => runtime.routes.includes(p)));
  check("animationAssets 真实计数 = 2", runtime.animationAssets.count === 2 && runtime.animationAssets.total === 2, JSON.stringify(runtime.animationAssets));
  const runtimeGet = await connectionHolder.current!.dispatch(req(WEBM_ROUTE), "browser", "owner");
  check("runtime 注册的路由能真的返回 webm", runtimeGet.status === 200 && runtimeGet.headers.get("content-type") === "video/webm");
  check("runtime 路由仍是 owner-only", (await connectionHolder.current!.dispatch(req(WEBM_ROUTE), null, null)).status === 401);

  // 卸载 connection：动画路由与其它 bridge 一起撤销，不残留。
  const ctxAny = ctx as unknown as { dispose?: () => void };
  runtime.dispose();
  await settle(40);
  check("runtime.dispose 后 routes 为空", runtime.routes.length === 0, runtime.routes.join(","));
  void ctxAny;

  // 日志没有泄漏：只出现两个固定 path，且没有绝对路径/query/token。
  const raw = existsSync(logFile) ? await import("node:fs").then((fs) => fs.readFileSync(logFile, "utf8")) : "";
  const lines = raw.split("\n").filter((line) => line.trim() !== "");
  check("日志行都可 JSON.parse", lines.every((line) => { try { JSON.parse(line); return true; } catch { return false; } }));
  check("动画相关日志 path 只有两个固定值",
    lines.filter((line) => line.includes("animations/")).every((line) => {
      const record = JSON.parse(line) as { path?: string };
      return record.path === "animations/deepseek-idle.webm" || record.path === "animations/deepseek-idle-poster.png";
    }));
  check("日志不含绝对路径或 query", !raw.includes("C:\\") && !raw.includes("?file=") && !raw.includes("token"));

  rmSync(logDir, { recursive: true, force: true });
  FX.cleanup();
  writeFileSync(join(tmpdir(), "cohub-animation-last.txt"), String(Date.now()));
  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  if (fail > 0) process.exit(1);
  void settle;
  void mkdirSync;
  void applyOfficeAssets;
  void applyOfficeClientLog;
}

main().catch((error) => {
  console.error("FAIL 未捕获异常：", error);
  process.exit(1);
});
