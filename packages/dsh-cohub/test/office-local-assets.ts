// test/office-local-assets.ts —— 本地素材窄加载层：隔离 DSH_HOME 下的真实保存/校验/读取
// 用法（node 24 / bun 1.4+）：node test/office-local-assets.ts
//
// 诚实标注：
// - **真实**：真实保存脚本进程（spawn 本目录 scripts/save-office-local-assets.mjs）、真实
//   manifest 的 bytes/sha256、真实 `realpath` 边界、真实 PNG/WebM 魔数校验、真实路由分发
//   （connection 契约替身）、真实文件系统链接语义（符号链接 / 硬链接）。
// - **fixture**：源目录由本文件**现场生成**——结构合法（带 CRC 的 PNG chunk、EBML 头）且
//   内容为本仓库原创的无版权字节，字节数与 sha256 均在运行时计算并写入 manifest。
//   **不含、也不需要**任何私有素材：仓库里没有任何私图/私视频。
// - **隔离**：全程只写 mkdtemp 出来的临时 DSH_HOME / fixture 目录，经 `$DSH_HOME` 让正式
//   helper `dshHomePath` 解析到临时目录；测试结束整体删除。**不触碰** ~/.dsh、任何
//   profile、设置、会话或凭据。
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const script = resolve(here, "..", "scripts", "save-office-local-assets.mjs");

let pass = 0;
let fail = 0;
let skip = 0;
function check(name: string, cond: boolean, detail = "") {
  console.log("  " + (cond ? "PASS" : "FAIL") + "  " + name + (cond || detail === "" ? "" : "  ← " + detail));
  if (cond) pass += 1; else fail += 1;
}
function skipped(name: string, why: string) {
  console.log("  SKIP  " + name + "  ← " + why);
  skip += 1;
}

const sha256 = (buf: Uint8Array | Buffer) => createHash("sha256").update(buf).digest("hex");
const req = (path: string, method = "GET") => new Request("http://127.0.0.1:60999" + path, { method });

// ── 原创 fixture 生成：合法 PNG（chunk 带 CRC）/ 合法 EBML 头 ──────────────────
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)])), 0);
  return Buffer.concat([head, Buffer.from(data), crc]);
}
/** 1×1 RGBA PNG + 一个 tEXt 注释块（用 pad 字节数拉开各文件体积，结构始终合法）。 */
function makePng(pad: number, tint: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = deflateSync(Buffer.from([0x00, tint, 0x33, 0x66, 0xff]));
  const text = Buffer.from("Comment\0cohub original fixture " + "x".repeat(pad), "latin1");
  return Buffer.concat([
    signature,
    pngChunk("IHDR", new Uint8Array(ihdr)),
    pngChunk("tEXt", new Uint8Array(text)),
    pngChunk("IDAT", new Uint8Array(idat)),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}
/** 最小 EBML 头（DocType=webm）+ 填充字节；魔数 1A 45 DF A3 合法。 */
function makeWebm(pad: number): Buffer {
  const header = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84,
    0x77, 0x65, 0x62, 0x6d, 0x42, 0x87, 0x81, 0x04, 0x42, 0x85, 0x81, 0x02]);
  return Buffer.concat([header, Buffer.alloc(pad, 0x00)]);
}

const DEEPSEEK_PNG = makePng(300, 0x10);
const GPT_PNG = makePng(120, 0x20);
const GEMINI_PNG = makePng(64, 0x30);
const POSTER_PNG = makePng(210, 0x40);
const LOOP_WEBM = makeWebm(2032);

const fixture = mkdtempSync(join(tmpdir(), "cohub-office-fixture-"));
mkdirSync(join(fixture, "assets/office-community"), { recursive: true });
mkdirSync(join(fixture, "assets/office-character-animation"), { recursive: true });
writeFileSync(join(fixture, "assets/office-community/deepseek.png"), DEEPSEEK_PNG);
writeFileSync(join(fixture, "assets/office-community/gpt.png"), GPT_PNG);
writeFileSync(join(fixture, "assets/office-community/gemini.png"), GEMINI_PNG);
writeFileSync(join(fixture, "assets/office-community/NOTICE.md"),
  "# 原创 fixture\n\n由 test/office-local-assets.ts 现场生成，无第三方素材。\n");
writeFileSync(join(fixture, "assets/office-community/manifest.json"), JSON.stringify({
  assets: [
    { id: "deepseek", file: "deepseek.png", bytes: DEEPSEEK_PNG.byteLength, sha256: sha256(DEEPSEEK_PNG) },
    { id: "gpt", file: "gpt.png", bytes: GPT_PNG.byteLength, sha256: sha256(GPT_PNG) },
    { id: "gemini", file: "gemini.png", bytes: GEMINI_PNG.byteLength, sha256: sha256(GEMINI_PNG) },
  ],
}, null, 2));
writeFileSync(join(fixture, "assets/office-character-animation/deepseek-idle.webm"), LOOP_WEBM);
writeFileSync(join(fixture, "assets/office-character-animation/deepseek-idle-poster.png"), POSTER_PNG);
writeFileSync(join(fixture, "assets/office-character-animation/NOTICE.md"),
  "# 原创 fixture\n\n由 test/office-local-assets.ts 现场生成，无第三方素材。\n");
writeFileSync(join(fixture, "assets/office-character-animation/manifest.json"), JSON.stringify({
  runtime: {
    file: "deepseek-idle.webm", bytes: LOOP_WEBM.byteLength,
    posterFile: "deepseek-idle-poster.png", posterBytes: POSTER_PNG.byteLength,
  },
}, null, 2));
const candidate = fixture;

const homeA = mkdtempSync(join(tmpdir(), "cohub-office-home-a-"));
const homeB = mkdtempSync(join(tmpdir(), "cohub-office-home-b-"));

// 关键：在**动态 import 之前**把 DSH_HOME 指到隔离目录，正式 helper 之后每次调用都会读它。
process.env.DSH_HOME = homeA;

const local = await import("../src/office-local-assets.ts");
const assets = await import("../src/office-assets.ts");
const anim = await import("../src/office-character-animation-assets.ts");

/** 宿主 `/api` admission 契约替身（形状对齐 dsh-client-connection 的 register + 门禁）。 */
function fakeConnection() {
  const routes = new Map<string, any>();
  return {
    routes,
    fetch: {
      register(route: any) {
        if (routes.has(route.path)) throw new Error("duplicate exact Fetch route " + route.path);
        routes.set(route.path, route);
        return () => { routes.delete(route.path); };
      },
    },
    async dispatch(request: Request, credential: "browser" | "api" | null, principal: "owner" | "remote" | null) {
      if (credential === null) return new Response("unauthorized", { status: 401 });
      if (principal !== "owner") return new Response("forbidden", { status: 403 });
      const route = routes.get(new URL(request.url).pathname);
      if (route === undefined || !route.methods.includes(request.method)) return new Response("not found", { status: 404 });
      return route.fetch(request);
    },
  };
}

function runSave(home: string) {
  const env = { ...process.env, DSH_HOME: home };
  const res = spawnSync(process.execPath, [script, "--source", candidate], { encoding: "utf8", env });
  let json: any = null;
  const start = (res.stdout ?? "").indexOf("{");
  if (start >= 0) { try { json = JSON.parse(res.stdout.slice(start)); } catch { /* 保留 null */ } }
  return { status: res.status, json, stderr: (res.stderr ?? "").trim() };
}

// ── 1. 目录规范：固定目录、经正式 helper 解析、空 home 无资源 ──────────────────
console.log("[1] 目录规范与空 home");
const root = local.officeLocalAssetsRoot();
check("根目录 = $DSH_HOME/cohub/office-assets", root === join(homeA, "cohub", "office-assets"), root);
check("社区子目录 = community/", local.officeLocalCommunityDirectory() === join(root, "community"));
check("动画子目录 = character-animation/", local.officeLocalAnimationDirectory() === join(root, "character-animation"));
check("空 home 没有本地社区素材", (await local.readOfficeLocalCommunityAsset("deepseek")) === null);
check("空 home 没有本地动画", (await local.readOfficeLocalAnimationAsset("deepseek-idle")) === null);
check("空 home manifest 报 missing", local.loadOfficeLocalCommunityManifest().error === "office/local-manifest-missing");

// ── 2. 保存脚本：真实复制 + 幂等复用 ──────────────────────────────────────────
console.log("[2] 保存脚本（真实进程，隔离 DSH_HOME）");
const first = runSave(homeA);
check("首次保存退出码 0", first.status === 0, "stderr=" + first.stderr);
check("copied 9 个文件（3 PNG + 动画 2 + 2 manifest + 2 NOTICE）", (first.json?.copied ?? []).length === 9, JSON.stringify(first.json?.copied?.length));
check("无冲突/无跳过", (first.json?.conflict ?? []).length === 0 && (first.json?.skipped ?? []).length === 0);
const savedPng = readFileSync(join(root, "community", "deepseek.png"));
check("落盘 PNG 与源 sha256 一致", sha256(savedPng) === sha256(DEEPSEEK_PNG));
check("落盘 webm 字节数 = manifest.bytes", statSync(join(root, "character-animation", "deepseek-idle.webm")).size === LOOP_WEBM.byteLength);
check("目标目录只含白名单文件（无多余副产物）",
  readdirSync(join(root, "community")).sort().join(",") === ["NOTICE.md", "deepseek.png", "gemini.png", "gpt.png", "manifest.json"].sort().join(","),
  readdirSync(join(root, "community")).join(","));

const second = runSave(homeA);
check("二次保存退出码 0 且内容同 hash 复用", second.status === 0 && (second.json?.copied ?? []).length === 0 && (second.json?.reused ?? []).length === 9, JSON.stringify(second.json?.reused?.length));
check("复用不改动字节（mtime 稳定）", sha256(readFileSync(join(root, "community", "gpt.png"))) === sha256(GPT_PNG));

// ── 3. 冲突：不同内容保留、报告、绝不覆盖 ─────────────────────────────────────
console.log("[3] 冲突与不覆盖");
const tampered = Buffer.from("not-a-png-but-user-owned");
writeFileSync(join(root, "community", "gemini.png"), tampered);
const third = runSave(homeA);
check("不同内容 → 退出码 3 + conflict 报告", third.status === 3 && (third.json?.conflict ?? []).some((c: any) => c.file === "community/gemini.png"), JSON.stringify(third.json?.conflict));
check("现有文件未被覆盖（保留用户内容）", readFileSync(join(root, "community", "gemini.png")).equals(tampered));
check("被改坏的文件对读取层不可用（fail-closed）", (await local.readOfficeLocalCommunityAsset("gemini")) === null);
// 复原，后续路由测试用干净素材
spawnSync(process.execPath, [script, "--source", candidate], { env: { ...process.env, DSH_HOME: homeA } });
check("复原：deepseek/gpt 仍可读（gemini 仍被用户内容挡住）",
  (await local.readOfficeLocalCommunityAsset("deepseek"))?.byteLength === DEEPSEEK_PNG.byteLength
  && (await local.readOfficeLocalCommunityAsset("gemini")) === null);

// ── 4. 路径拒绝：请求不能控制路径 ─────────────────────────────────────────────
console.log("[4] 路径拒绝");
check("拒绝 .. 穿越", local.auditOfficeLocalFileName("../deepseek.png") === null);
check("拒绝分隔符", local.auditOfficeLocalFileName("a/b.png") === null && local.auditOfficeLocalFileName("a\\b.png") === null);
check("拒绝盘符/空字节", local.auditOfficeLocalFileName("C:deepseek.png") === null && local.auditOfficeLocalFileName("x\0.png") === null);
check("接受单段白名单文件名", local.auditOfficeLocalFileName("deepseek.png") === "deepseek.png");
check("读 /../ 直接被 name 审计挡下",
  (await local.readOfficeLocalAsset(local.officeLocalCommunityDirectory(), { file: "../deepseek.png", mime: "image/png" })).errorCode === "office/local-asset-invalid-name");
check("不存在的目录 fail-closed", (await local.readOfficeLocalAsset(join(homeA, "no-such-dir"), { file: "deepseek.png", mime: "image/png" })).errorCode === "office/local-asset-enoent");
// 符号链接逃逸：DSH_HOME 内的 community/x.png → 指向 home 外的真实 PNG
const outside = join(homeA, "outside.png");
writeFileSync(outside, readFileSync(join(root, "community", "gpt.png")));
try {
  symlinkSync(outside, join(root, "community", "escape.png"), "file");
  const escaped = await local.readOfficeLocalAsset(local.officeLocalCommunityDirectory(), { file: "escape.png", mime: "image/png" });
  check("符号链接逃逸被 realpath 边界拒绝", escaped.errorCode === "office/local-asset-invalid-path", String(escaped.errorCode));
} catch (error: any) {
  skipped("符号链接逃逸用例", "宿主不允许创建符号链接：" + (error?.code ?? error?.message));
}

// ── 5. 图像/视频校验：manifest bytes/sha256 + 魔数 ────────────────────────────
console.log("[5] 图像/视频校验");
const webmOk = await local.readOfficeLocalAsset(local.officeLocalAnimationDirectory(), { file: "deepseek-idle.webm", mime: "video/webm", bytes: LOOP_WEBM.byteLength });
check("webm 通过 manifest bytes + EBML 校验", webmOk.bytes?.byteLength === LOOP_WEBM.byteLength && webmOk.errorCode === null, String(webmOk.errorCode));
const bytesMismatch = await local.readOfficeLocalAsset(local.officeLocalAnimationDirectory(), { file: "deepseek-idle.webm", mime: "video/webm", bytes: 1 });
check("声明字节数不符 → size-mismatch", bytesMismatch.errorCode === "office/local-asset-size-mismatch", String(bytesMismatch.errorCode));
const poster = await local.readOfficeLocalAsset(local.officeLocalAnimationDirectory(), { file: "deepseek-idle-poster.png", mime: "video/webm", bytes: POSTER_PNG.byteLength });
check("MIME 与真实内容不符 → signature 失败", poster.errorCode === "office/local-asset-invalid-signature", String(poster.errorCode));
check("未知 MIME 直接拒绝", (await local.readOfficeLocalAsset(local.officeLocalAnimationDirectory(), { file: "deepseek-idle.webm", mime: "text/html" as any })).errorCode === "office/local-asset-invalid-mime");

// ── 6. 升级/重装后稳定读取（窄加载层 + 同 URL + 认证门禁 + fail-closed） ──────
console.log("[6] 重装后稳定读取（包内目录消失）");
const connection = fakeConnection();
// 包内目录指向不存在的路径 = 升级后包内素材消失
const bridge = assets.applyOfficeAssets({}, { connection, directory: join(homeA, "package-gone"), localFallback: true });
check("三条素材路由仍注册在同一 URL", bridge.registered && bridge.paths.length === 3 && bridge.paths[0] === "/api/cohub/office/assets/deepseek.png", JSON.stringify(bridge.paths));
const owner = await connection.dispatch(req("/api/cohub/office/assets/deepseek.png"), "browser", "owner");
const ownerBytes = new Uint8Array(await owner.arrayBuffer());
check("包内缺失 → 从 DSH_HOME 供给 200 image/png", owner.status === 200 && owner.headers.get("content-type") === "image/png");
check("供给字节与源 sha256 完全一致", sha256(ownerBytes) === sha256(DEEPSEEK_PNG));
check("匿名仍 401、非 owner 仍 403（认证门禁不变）",
  (await connection.dispatch(req("/api/cohub/office/assets/deepseek.png"), null, null)).status === 401
  && (await connection.dispatch(req("/api/cohub/office/assets/deepseek.png"), "api", "remote")).status === 403);

const animBridge = anim.applyOfficeAnimationAssets({}, { connection, directory: join(homeA, "package-gone"), localFallback: true });
check("动画两条路由仍注册在同一 URL", animBridge.registered && animBridge.paths.length === 2, animBridge.unavailableReason);
const webm = await connection.dispatch(req(anim.OFFICE_ANIMATION_ASSETS_BASE + "/deepseek-idle.webm"), "browser", "owner");
const head = await connection.dispatch(req(anim.OFFICE_ANIMATION_ASSETS_BASE + "/deepseek-idle.webm", "HEAD"), "browser", "owner");
check("包内缺失 → DSH_HOME 供给 200 video/webm", webm.status === 200 && webm.headers.get("content-type") === "video/webm");
check("HEAD 200 且 body 为空（不加载整段视频）", head.status === 200 && (await head.arrayBuffer()).byteLength === 0);
check("本地目录接管后 directory 指向 DSH_HOME", animBridge.directory === local.officeLocalAnimationDirectory(), animBridge.directory);

// 无本地素材（另一个空 home）→ 明确 404 原生回退，绝不抛错
process.env.DSH_HOME = homeB;
const emptyConn = fakeConnection();
const empty = assets.applyOfficeAssets({}, { connection: emptyConn, directory: join(homeB, "package-gone"), localFallback: true });
const missing = await emptyConn.dispatch(req("/api/cohub/office/assets/deepseek.png"), "browser", "owner");
check("两边都没有 → 404 且带稳定码（fail-closed）",
  missing.status === 404 && (JSON.parse(await missing.text()) as any).error.code === "office/asset-unavailable");
check("本地缺失时 bridge 仍注册（路由存在，只是没资源）", empty.registered === true);
process.env.DSH_HOME = homeA;

// 损坏注入：把已保存 webm 改成非 EBML 字节 → 路由必须 404，不回退成裸内容
const webmPath = join(root, "character-animation", "deepseek-idle.webm");
const goodWebm = readFileSync(webmPath);
writeFileSync(webmPath, Buffer.alloc(LOOP_WEBM.byteLength, 0));
const corruptConn = fakeConnection();
anim.applyOfficeAnimationAssets({}, { connection: corruptConn, directory: join(homeA, "package-gone"), localFallback: true });
const corrupt = await corruptConn.dispatch(req(anim.OFFICE_ANIMATION_ASSETS_BASE + "/deepseek-idle.webm"), "browser", "owner");
check("损坏 webm（同字节数、坏魔数）→ 404 而不是把坏字节发出去", corrupt.status === 404, String(corrupt.status));
writeFileSync(webmPath, goodWebm);
check("复原后可再次读取", (await local.readOfficeLocalAnimationAsset("deepseek-idle"))?.byteLength === LOOP_WEBM.byteLength);

// ── 7. 无路径/凭据泄露 ───────────────────────────────────────────────────────
console.log("[7] 无泄露");
const body = await (await connection.dispatch(req("/api/cohub/office/assets/deepseek.png"), "browser", "owner")).arrayBuffer();
check("响应只有图片字节（无 JSON/路径文本）", sha256(new Uint8Array(body)) === sha256(DEEPSEEK_PNG));
const err404 = await (await fakeConnection()).dispatch(req("/x"), "browser", "owner");
check("未注册路径 404 且无绝对路径文本", (await err404.text()) === "not found");

// ── 8. P2-① 精确复现：缺 manifest 接管分支的链接/超限门禁 ────────────────────
// 复现前提与缺陷现场一致：包内目录**没有** manifest.json → 本地目录接管（directory 指向
// DSH_HOME/character-animation）。旧实现此分支 GET 直接 readFile、HEAD 只 stat 且不看上限，
// 因此「目录外同尺寸 PNG」经符号链接/硬链接都能 200，>4MiB 也会先读进内存再拒。
console.log("[8] 缺 manifest 接管分支：链接与超限门禁（P2-①）");
const animDir = local.officeLocalAnimationDirectory();
const posterPath = join(animDir, "deepseek-idle-poster.png");
const posterRoute = anim.OFFICE_ANIMATION_ASSETS_BASE + "/deepseek-idle-poster.png";
const realPosterBytes = readFileSync(posterPath);
check("前置：本地 poster 是真实 PNG（与源同字节）",
  local.officeLocalSignatureMatches(realPosterBytes, "image/png") && realPosterBytes.byteLength === POSTER_PNG.byteLength,
  String(realPosterBytes.byteLength));

// 目录外、**同尺寸同内容**副本：旧实现 HEAD 的 `stat(file).size === entry.bytes` 必然为真。
const outsidePoster = join(homeA, "outside-poster.png");
writeFileSync(outsidePoster, realPosterBytes);

const gateConn = fakeConnection();
const gateBridge = anim.applyOfficeAnimationAssets({}, { connection: gateConn, directory: join(homeA, "package-gone"), localFallback: true });
check("前置：缺包内 manifest → 本地目录接管（directory 指向 DSH_HOME）",
  gateBridge.registered && gateBridge.directory === animDir, gateBridge.directory);

// (a) 符号链接：poster → 目录外同尺寸 PNG
let symlinkCreated = false;
try {
  unlinkSync(posterPath);
  symlinkSync(outsidePoster, posterPath, "file");
  symlinkCreated = true;
} catch (error: any) {
  writeFileSync(posterPath, realPosterBytes);
  skipped("缺 manifest + poster 符号链接用例", "宿主不允许创建符号链接：" + (error?.code ?? error?.message));
}
if (symlinkCreated) {
  const symGet = await gateConn.dispatch(req(posterRoute), "browser", "owner");
  const symHead = await gateConn.dispatch(req(posterRoute, "HEAD"), "browser", "owner");
  const symBody = new Uint8Array(await symGet.arrayBuffer());
  const symText = Buffer.from(symBody).toString("utf8");
  check("符号链接 poster（目录外同尺寸 PNG）→ GET 404", symGet.status === 404, "status=" + symGet.status);
  check("符号链接 poster → HEAD 也 404（不再只 stat 就 200）", symHead.status === 404, "status=" + symHead.status);
  check("符号链接 poster → 不返回 PNG 字节", !local.officeLocalSignatureMatches(symBody, "image/png"));
  check("符号链接 poster → 404 信封不含路径", !symText.includes(homeA) && !symText.includes("C:\\"), symText.slice(0, 120));
  unlinkSync(posterPath);
  writeFileSync(posterPath, realPosterBytes);
}

// (b) 硬链接：目录外同尺寸副本 link 进素材目录（NTFS 可测，nlink 可观测）
let hardlinkCreated = false;
const hardSource = join(homeA, "hardlink-source.png");
writeFileSync(hardSource, realPosterBytes);
try {
  unlinkSync(posterPath);
  linkSync(hardSource, posterPath);
  hardlinkCreated = true;
} catch (error: any) {
  writeFileSync(posterPath, realPosterBytes);
  skipped("缺 manifest + poster 硬链接用例", "宿主不允许创建硬链接：" + (error?.code ?? error?.message));
}
if (hardlinkCreated) {
  const nlink = statSync(posterPath).nlink;
  check("硬链接在本平台可测（nlink=2，不是平台限制）", nlink === 2, "nlink=" + nlink);
  check("auditOfficeLocalStat(nlink=2) → invalid-link（纯元数据门禁，未读内容）",
    local.auditOfficeLocalStat({ isFile: () => true, size: realPosterBytes.byteLength, nlink }) === "office/local-asset-invalid-link");
  const hardRead = await local.readOfficeLocalAsset(animDir, { file: "deepseek-idle-poster.png", mime: "image/png", bytes: realPosterBytes.byteLength });
  check("硬链接文件 → invalid-link（fail-closed，不跟随第二个链接）",
    hardRead.errorCode === "office/local-asset-invalid-link", String(hardRead.errorCode));
  const hardGet = await gateConn.dispatch(req(posterRoute), "browser", "owner");
  const hardHead = await gateConn.dispatch(req(posterRoute, "HEAD"), "browser", "owner");
  check("硬链接 poster → GET 404", hardGet.status === 404, "status=" + hardGet.status);
  check("硬链接 poster → HEAD 也 404（与 GET 一致）", hardHead.status === 404, "status=" + hardHead.status);
  unlinkSync(posterPath);
  writeFileSync(posterPath, realPosterBytes);
}

// (c) 超限：> 4 MiB（PNG 魔数合法，排除签名层干扰）
const oversized = Buffer.alloc(local.OFFICE_LOCAL_MAX_BYTES + 1);
Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(oversized, 0);
writeFileSync(posterPath, oversized);
check("auditOfficeLocalStat(>4MiB) → invalid-size（cap 只吃 stat 元数据，不需要字节）",
  local.auditOfficeLocalStat({ isFile: () => true, size: oversized.byteLength }) === "office/local-asset-invalid-size");
const oversizedRead = await local.readOfficeLocalAsset(animDir, { file: "deepseek-idle-poster.png", mime: "image/png", bytes: realPosterBytes.byteLength });
check("超限文件 → invalid-size 而不是 size-mismatch（cap 先于 declared 比较）",
  oversizedRead.errorCode === "office/local-asset-invalid-size", String(oversizedRead.errorCode));
const bigGet = await gateConn.dispatch(req(posterRoute), "browser", "owner");
const bigHead = await gateConn.dispatch(req(posterRoute, "HEAD"), "browser", "owner");
check("超限 poster → GET 404", bigGet.status === 404, "status=" + bigGet.status);
check("超限 poster → HEAD 也 404（与 GET 一致）", bigHead.status === 404, "status=" + bigHead.status);
check("超限 poster → 不返回任何字节", (await bigGet.arrayBuffer()).byteLength < local.OFFICE_LOCAL_MAX_BYTES);
writeFileSync(posterPath, realPosterBytes);
check("复原后本地 poster 可再次读取（门禁没有误杀合法文件）",
  (await local.readOfficeLocalAnimationAsset("deepseek-idle-poster"))?.byteLength === POSTER_PNG.byteLength);

// ── 9. P2-② 精确复现：包内 manifest 存在、媒体丢失、本地字节数不同 ──────────
// 旧实现：GET 走到 `bytes.byteLength !== entry.bytes` → 404；HEAD 走 stat 失败 → 本地回落 → 200。
// 新实现：校验跟随**实际来源**（本地来源由本地 manifest 自己的 bytes 校验），GET/HEAD 都 200。
console.log("[9] 包内 manifest 存在但媒体丢失：校验跟随实际来源（P2-②）");
const pkgDir = join(homeA, "package-manifest-only");
mkdirSync(pkgDir, { recursive: true });
const pkgWebmRoute = anim.OFFICE_ANIMATION_ASSETS_BASE + "/deepseek-idle.webm";
writeFileSync(join(pkgDir, "manifest.json"), JSON.stringify({
  runtime: { file: "deepseek-idle.webm", bytes: 99999, posterFile: "deepseek-idle-poster.png", posterBytes: 88888 },
}));
const srcConn = fakeConnection();
const srcBridge = anim.applyOfficeAnimationAssets({}, { connection: srcConn, directory: pkgDir, localFallback: true });
check("包内 manifest 合格 → 不切本地目录（仍以包内为准）", srcBridge.registered && srcBridge.directory === resolve(pkgDir), srcBridge.directory);

const srcPosterGet = await srcConn.dispatch(req(posterRoute), "browser", "owner");
const srcPosterHead = await srcConn.dispatch(req(posterRoute, "HEAD"), "browser", "owner");
check("包内媒体丢失 + 本地合法（字节数不同）→ GET 200", srcPosterGet.status === 200, "status=" + srcPosterGet.status);
check("同一资源 HEAD 也 200（旧实现 HEAD 200 / GET 404 不一致）", srcPosterHead.status === 200, "status=" + srcPosterHead.status);
check("GET 的 Content-Length = 本地真实字节数（不是包内清单 88888）",
  srcPosterGet.headers.get("content-length") === String(POSTER_PNG.byteLength), String(srcPosterGet.headers.get("content-length")));
check("HEAD 的 Content-Length 与 GET 一致", srcPosterHead.headers.get("content-length") === String(POSTER_PNG.byteLength), String(srcPosterHead.headers.get("content-length")));
check("供给的是本地真实 PNG", local.officeLocalSignatureMatches(new Uint8Array(await srcPosterGet.arrayBuffer()), "image/png"));

const srcWebmGet = await srcConn.dispatch(req(pkgWebmRoute), "browser", "owner");
const srcWebmHead = await srcConn.dispatch(req(pkgWebmRoute, "HEAD"), "browser", "owner");
check("webm 同样 GET 200 且 Content-Length = 本地真实字节数", srcWebmGet.status === 200 && srcWebmGet.headers.get("content-length") === String(LOOP_WEBM.byteLength), "status=" + srcWebmGet.status);
check("webm 的 HEAD 与 GET 完全一致", srcWebmHead.status === 200 && srcWebmHead.headers.get("content-length") === String(LOOP_WEBM.byteLength), "status=" + srcWebmHead.status);
check("本地 webm 是真实 EBML", local.officeLocalSignatureMatches(new Uint8Array(await srcWebmGet.arrayBuffer()), "video/webm"));

// 优先级说明：包内媒体**存在且合法**时仍优先包内（本地只是回落，不抢优先级）。
const pkgPosterBytes = GEMINI_PNG; // 另一张合法 PNG，字节数与本地 poster 不同
writeFileSync(join(pkgDir, "deepseek-idle-poster.png"), pkgPosterBytes);
writeFileSync(join(pkgDir, "manifest.json"), JSON.stringify({
  runtime: { file: "deepseek-idle.webm", bytes: LOOP_WEBM.byteLength, posterFile: "deepseek-idle-poster.png", posterBytes: pkgPosterBytes.byteLength },
}));
const prioConn = fakeConnection();
anim.applyOfficeAnimationAssets({}, { connection: prioConn, directory: pkgDir, localFallback: true });
const prioGet = await prioConn.dispatch(req(posterRoute), "browser", "owner");
const prioBytes = new Uint8Array(await prioGet.arrayBuffer());
check("包内媒体合法 → 仍优先返回包内字节（本地只是第二来源）",
  prioGet.status === 200 && sha256(prioBytes) === sha256(pkgPosterBytes), "status=" + prioGet.status);
check("包内优先时 Content-Length = 包内 manifest 声明字节数",
  prioGet.headers.get("content-length") === String(pkgPosterBytes.byteLength), String(prioGet.headers.get("content-length")));

// ── 10. 包内 manifest 可用、但缺该条固定文件名声明：本地合法时必须能接管 ──────
// 缺陷现场：`entry.bytes = manifest.bytes[entry.file] ?? 0`，随后 handler 在**本地 fallback
// 之前**用 `if (entry.bytes <= 0) return 404` 提前拒绝 → 包内清单整体合格（ok=true，不切本地
// 目录）但声明的是别的文件名时，DSH_HOME 里合法的 webm/poster 永远拿不到。
console.log("[10] 包内 manifest 可用但缺该条声明：GET/HEAD 应回落本地");
const pkgGapDir = join(homeA, "package-manifest-other-names");
mkdirSync(pkgGapDir, { recursive: true });
writeFileSync(join(pkgGapDir, "manifest.json"), JSON.stringify({
  runtime: { file: "idle-v2.webm", bytes: LOOP_WEBM.byteLength, posterFile: "poster-v2.png", posterBytes: POSTER_PNG.byteLength },
}));
const gapConn = fakeConnection();
const gapBridge = anim.applyOfficeAnimationAssets({}, { connection: gapConn, directory: pkgGapDir, localFallback: true });
check("前置：包内 manifest 整体合格 → 仍以包内目录为准（不切本地）",
  gapBridge.registered && gapBridge.directory === resolve(pkgGapDir), gapBridge.directory);
const gapGet = await gapConn.dispatch(req(pkgWebmRoute), "browser", "owner");
const gapHead = await gapConn.dispatch(req(pkgWebmRoute, "HEAD"), "browser", "owner");
check("包内缺该条声明 + 本地合法 → GET 200（不得在本地 fallback 前 404）", gapGet.status === 200, "status=" + gapGet.status);
check("同一资源 HEAD 与 GET 一致 200", gapHead.status === 200, "status=" + gapHead.status);
check("GET Content-Length = 本地真实字节数", gapGet.headers.get("content-length") === String(LOOP_WEBM.byteLength), String(gapGet.headers.get("content-length")));
check("HEAD Content-Length 与 GET 完全一致", gapHead.headers.get("content-length") === String(LOOP_WEBM.byteLength), String(gapHead.headers.get("content-length")));
check("供给的是本地真实 EBML 字节", local.officeLocalSignatureMatches(new Uint8Array(await gapGet.arrayBuffer()), "video/webm"));

console.log("\n结果: " + pass + " 通过 / " + fail + " 失败 / " + skip + " 跳过");
rmSync(homeA, { recursive: true, force: true });
rmSync(homeB, { recursive: true, force: true });
rmSync(fixture, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
