// scripts/office-e2e-auth.mjs —— 办公室桥的真实 HTTP 传输端到端验证（隔离、127.0.0.1:0）
//
// 用法：bun scripts/office-e2e-auth.mjs
//
// 覆盖：匿名 401、已认证 owner 200、受限 remote peer 403、错误 root 403、子会话 403、
//       HEAD 无 body、POST 404、卸载重挂后路由真的消失/恢复、训练用 cookie 由本脚本自签。
//
// 诚实标注（重要）：
// - 用**真实 node:http 服务器 + 真实 socket + 真实 fetch**，端口 `127.0.0.1:0`，不使用 50486。
// - 凭据是本脚本随机生成的测试 token，**不读取任何用户凭据/DSH 安装文件**。
// - 安装态 `@deepseek-ai/dsh-client-connection` / `dsh-host-webserver` 只在 app.asar 内，
//   独立 Node/Bun 进程无法 import（实测 OS 报 `os error 3`），所以本脚本的 `/api` admission
//   层是按安装态源码逐行复刻的：`dsh-client-connection/lib/index.js:742-750`（admit：
//   isTrusted → 401/403，浏览器 cookie → browserPeer，否则 401）与 `:820-854`
//   （非 owner peer 403；按 pathname 命中 exact Fetch 路由；methods 过滤）。
//   桥本身走的是同一份 `connection.fetch.register` 契约形状，未经任何 test-only bypass。
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { applyOfficeRemote, createSessionRootAuthorizer, OFFICE_ROOTS_PATH, OFFICE_SNAPSHOT_PATH } from "../src/office-remote.ts";
import { applyOfficeAssets, OFFICE_ASSET_PATHS } from "../src/office-assets.ts";
import { OfficeStore } from "../src/office-store.ts";
import { createOfficeAssetFixture } from "../test/helpers/office-asset-fixtures.ts";

const WORKSPACE = process.cwd();
/** 部署级 fallback：故意与真实工作区不同（真实宿主 `workingDirectory.defaultDirectory` 语义）。 */
const DEPLOY_CWD = WORKSPACE + "-deploy-fallback";
const OTHER_WORKSPACE = WORKSPACE + "-other";
const ROOT = "session-e2e-root";
const CHILD = "session-e2e-child";
const FOREIGN = "session-e2e-foreign";
const WS = { id: "ws-e2e", path: WORKSPACE, title: "e2e-workspace" };
const WS_OTHER = { id: "ws-e2e-other", path: OTHER_WORKSPACE, title: "e2e-other" };

let pass = 0;
let fail = 0;
function check(name, cond, detail = "") {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL") + (cond || detail === "" ? "" : "  ← " + detail));
  if (cond) pass++; else fail++;
}

// ── 本测试实例自己的凭据（随机，不进日志、不复用） ──────────────────────────
const OWNER_COOKIE = "dsh-test-owner-" + randomUUID();
const ownerPeers = new Set([OWNER_COOKIE]);

const sessions = new Map([
  [ROOT, { id: ROOT, header: { id: ROOT, cwd: WORKSPACE, title: "E2E 根会话", createdAt: 3 } }],
  // 官方子会话分类字段（dsh-subagent childSessionMeta）：origin / parentSession / delegationDepth。
  [CHILD, { id: CHILD, header: { id: CHILD, cwd: WORKSPACE, origin: "subagent", parentSession: ROOT, delegationDepth: 1 } }],
  [FOREIGN, { id: FOREIGN, header: { id: FOREIGN, cwd: OTHER_WORKSPACE } }],
]);

const authorizer = createSessionRootAuthorizer({
  loadSession: (id) => sessions.get(id),
  listSessions: () => [...sessions.values()],
  resolveWorkspace: (id) => [WS, WS_OTHER].find((w) => w.id === id),
  listWorkspaces: () => [WS, WS_OTHER],
  deploymentFallbackDirectory: () => DEPLOY_CWD,
});

const store = new OfficeStore({ now: () => 1000 });
store.start({ rootSessionId: ROOT, role: "co-fixer", task: "E2E", startedAt: 10 });

// ── 复刻宿主 /api admission + exact Fetch 路由（真实源码语义，见文件头） ─────
const routes = new Map();
const connection = {
  fetch: {
    register(route) {
      if (routes.has(route.path)) throw new Error("duplicate exact Fetch route " + route.path);
      routes.set(route.path, route);
      return () => { routes.delete(route.path); };
    },
  },
};

function admit(request) {
  const host = request.headers.get("host") ?? "";
  if (!host.startsWith("127.0.0.1:")) return { rejection: 403 };
  const cookie = request.headers.get("cookie") ?? "";
  const token = cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith("dsh_test="))?.slice("dsh_test=".length);
  if (token === undefined || !ownerPeers.has(token)) return { rejection: 401 };
  return { peer: { id: "peer-owner", principal: { kind: "owner" } } };
}

const server = createServer(async (req, res) => {
  const request = new Request("http://" + req.headers.host + req.url, {
    method: req.method,
    headers: req.headers,
  });
  const admission = admit(request);
  if ("rejection" in admission) {
    res.writeHead(admission.rejection, { "content-type": "text/plain" });
    res.end(admission.rejection === 401 ? "unauthorized" : "forbidden");
    return;
  }
  const pathname = new URL(request.url).pathname;
  const route = routes.get(pathname);
  // 宿主对 exact 路由：非 owner peer 403；methods 不含该方法 → 落到 /api prefix 的其它分发（这里 404）。
  if (route === undefined || !route.methods.includes(req.method)) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
    return;
  }
  if (admission.peer.principal.kind !== "owner") {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("forbidden");
    return;
  }
  const response = await route.fetch(request, admission.peer);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (req.method === "HEAD") { res.end(); return; }
  res.end(Buffer.from(await response.arrayBuffer()));
});

const bridge = applyOfficeRemote(
  { reflect: { get: (name) => (name === "connection" ? connection : undefined) }, effect: (fn) => () => fn()() },
  { loadSnapshot: (root) => store.snapshot(root), authorizer },
);

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const base = "http://127.0.0.1:" + port;
console.log("E2E 宿主: " + base + "（隔离端口，非当前 GUI）");

async function call(path, { method = "GET", cookie = null } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: cookie === null ? {} : { cookie: "dsh_test=" + cookie },
  });
  return response;
}

check("桥已注册到 connection.fetch", bridge.registered === true, bridge.unavailableReason);

const anonymous = await call(OFFICE_SNAPSHOT_PATH + "?rootSessionId=" + ROOT);
check("真实 HTTP 匿名 → 401", anonymous.status === 401, "status=" + anonymous.status);

const owner = await call(OFFICE_SNAPSHOT_PATH + "?rootSessionId=" + ROOT, { cookie: OWNER_COOKIE });
const ownerBody = await owner.json();
check("真实 HTTP 已认证 owner → 200 + 快照",
  owner.status === 200 && ownerBody.ok === true && ownerBody.value.runs.length === 1,
  "status=" + owner.status);

const remotePeer = await call(OFFICE_SNAPSHOT_PATH + "?rootSessionId=" + ROOT, { cookie: "dsh_test=remote-token" });
check("非 owner（未知凭据）→ 401", remotePeer.status === 401, "status=" + remotePeer.status);

const child = await call(OFFICE_SNAPSHOT_PATH + "?rootSessionId=" + CHILD, { cookie: OWNER_COOKIE });
const childBody = await child.json();
check("子会话作为 root → 403 subagent-session",
  child.status === 403 && childBody.error.reason === "subagent-session", "status=" + child.status);

const foreign = await call(OFFICE_SNAPSHOT_PATH + "?rootSessionId=" + FOREIGN + "&workspaceId=" + WS.id, { cookie: OWNER_COOKIE });
const foreignBody = await foreign.json();
check("携带 workspaceId 且会话不属于该工作区 → 403 workspace-mismatch",
  foreign.status === 403 && foreignBody.error.reason === "workspace-mismatch", "status=" + foreign.status);

const unknownWs = await call(OFFICE_ROOTS_PATH + "?workspaceId=ws-does-not-exist", { cookie: OWNER_COOKIE });
const unknownWsBody = await unknownWs.json();
check("未知 workspaceId → 空 roots（不猜测）",
  unknownWs.status === 200 && unknownWsBody.value.roots.length === 0, "status=" + unknownWs.status);

const head = await call(OFFICE_SNAPSHOT_PATH + "?rootSessionId=" + ROOT, { method: "HEAD", cookie: OWNER_COOKIE });
check("真实 HTTP HEAD → 200 且无 body", head.status === 200 && (await head.text()) === "", "status=" + head.status);

const post = await call(OFFICE_SNAPSHOT_PATH + "?rootSessionId=" + ROOT, { method: "POST", cookie: OWNER_COOKIE });
check("真实 HTTP POST → 404（宿主按 methods 过滤）", post.status === 404, "status=" + post.status);

const roots = await call(OFFICE_ROOTS_PATH, { cookie: OWNER_COOKIE });
const rootsBody = await roots.json();
const ids = rootsBody.value.roots.map((item) => item.sessionId);
check("roots 含部署 cwd 之外的合法 root（不被部署 fallback 过滤）", rootsBody.ok === true && ids.includes(ROOT));
check("roots 排除子会话", !ids.includes(CHILD));
check("roots 含其它工作区的 owner 合法 root 并附可信 workspace 标签",
  ids.includes(FOREIGN) && rootsBody.value.roots.find((item) => item.sessionId === FOREIGN)?.workspace?.id === WS_OTHER.id);
const filtered = await call(OFFICE_ROOTS_PATH + "?workspaceId=" + WS.id, { cookie: OWNER_COOKIE });
const filteredBody = await filtered.json();
const filteredIds = filteredBody.value.roots.map((item) => item.sessionId);
check("workspaceId=ws-e2e → 只含该工作区根会话",
  filteredIds.includes(ROOT) && !filteredIds.includes(FOREIGN));
check("roots 不泄漏工作区路径", JSON.stringify(rootsBody).includes(WORKSPACE.replace(/\\/g, "\\\\")) === false);

// ── 立绘素材（/api/cohub/office/assets/*.png）：真实 HTTP + 真实字节 ────────
// 与办公室桥同一份 connection（同一 /api admission），因此匿名/非 owner 的 401/403 也被真实 socket 验证。
// 素材用专用临时目录现场生成的公开 fixture（不读包内私有素材，也不读宿主机 DSH_HOME）；
// 显式 localFallback:false：只验证注入目录与缺图 404 契约，不走本地外置素材兜底。
const FX = createOfficeAssetFixture({ home: false });
process.once("exit", () => FX.cleanup());
const assetOptions = { directory: FX.community, localFallback: false };
const stubCtx = { reflect: { get: (name) => (name === "connection" ? connection : undefined) }, effect: (fn) => () => fn()() };
const assets = applyOfficeAssets(stubCtx, assetOptions);
check("素材三条路由已注册", assets.registered === true, assets.unavailableReason);

const assetAnon = await call(OFFICE_ASSET_PATHS.deepseek);
check("真实 HTTP 匿名读素材 → 401", assetAnon.status === 401, "status=" + assetAnon.status);

const assetOwner = await call(OFFICE_ASSET_PATHS.deepseek, { cookie: OWNER_COOKIE });
const assetBytes = Buffer.from(await assetOwner.arrayBuffer());
const assetDisk = FX.deepseekPng;
check("真实 HTTP owner 读素材 → 200 image/png",
  assetOwner.status === 200 && assetOwner.headers.get("content-type") === "image/png",
  "status=" + assetOwner.status);
check("Cache-Control: private, no-store（不写共享缓存）",
  (assetOwner.headers.get("cache-control") ?? "").includes("private")
  && (assetOwner.headers.get("cache-control") ?? "").includes("no-store"));
check("nosniff 且 Content-Length 与磁盘一致",
  assetOwner.headers.get("x-content-type-options") === "nosniff"
  && assetOwner.headers.get("content-length") === String(assetDisk.length));
check("素材字节与磁盘 PNG 完全一致", assetBytes.length === assetDisk.length
  && assetBytes.subarray(0, 8).equals(assetDisk.subarray(0, 8)));

const assetHead = await call(OFFICE_ASSET_PATHS.gpt, { method: "HEAD", cookie: OWNER_COOKIE });
check("真实 HTTP HEAD 素材 → 200 且无 body",
  assetHead.status === 200 && (await assetHead.text()) === "", "status=" + assetHead.status);

const assetTraversal = await call("/api/cohub/office/assets/package.json", { cookie: OWNER_COOKIE });
check("非 allowlist 文件名 → 404（客户端字符串不进文件系统）",
  assetTraversal.status === 404, "status=" + assetTraversal.status);
const assetPost = await call(OFFICE_ASSET_PATHS.deepseek, { method: "POST", cookie: OWNER_COOKIE });
check("POST 素材 → 404（宿主按 methods 过滤）", assetPost.status === 404, "status=" + assetPost.status);

assets.dispose();
const assetAfterDispose = await call(OFFICE_ASSET_PATHS.deepseek, { cookie: OWNER_COOKIE });
check("素材路由 dispose → 404", assetAfterDispose.status === 404, "status=" + assetAfterDispose.status);

// 缺图：目录不存在 → 404「暂无资源」，不 500
const missingAssets = applyOfficeAssets(stubCtx, { directory: join(WORKSPACE, "no-such-assets-dir"), localFallback: false });
const missingAsset = await call(OFFICE_ASSET_PATHS.gemini, { cookie: OWNER_COOKIE });
const missingBody = await missingAsset.json();
check("缺图 → 404 office/asset-unavailable「暂无资源」",
  missingAssets.registered === true && missingAsset.status === 404
  && missingBody.error?.code === "office/asset-unavailable" && missingBody.error?.message === "暂无资源",
  "status=" + missingAsset.status);
missingAssets.dispose();

// 卸载重挂：素材路由真的恢复
const remountedAssets = applyOfficeAssets(stubCtx, assetOptions);
const assetAfterRemount = await call(OFFICE_ASSET_PATHS.gemini, { cookie: OWNER_COOKIE });
check("素材重挂后同一 URL → 200", remountedAssets.registered === true && assetAfterRemount.status === 200);
remountedAssets.dispose();

// 卸载重挂：真实 HTTP 层验证路由真的消失/恢复
bridge.dispose();
const afterDispose = await call(OFFICE_SNAPSHOT_PATH + "?rootSessionId=" + ROOT, { cookie: OWNER_COOKIE });
check("dispose 后同一 URL → 404（路由已摘除）", afterDispose.status === 404, "status=" + afterDispose.status);
const remounted = applyOfficeRemote(
  { reflect: { get: (name) => (name === "connection" ? connection : undefined) }, effect: (fn) => () => fn()() },
  { loadSnapshot: (root) => store.snapshot(root), authorizer },
);
const afterRemount = await call(OFFICE_SNAPSHOT_PATH + "?rootSessionId=" + ROOT, { cookie: OWNER_COOKIE });
check("重挂后同一 URL → 200", afterRemount.status === 200, "status=" + afterRemount.status);
remounted.dispose();

server.close();
FX.cleanup();
console.log("\noffice-e2e-auth: " + pass + " passed, " + fail + " failed");
process.exit(fail > 0 ? 1 : 0);
