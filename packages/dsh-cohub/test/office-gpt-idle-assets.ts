// test/office-gpt-idle-assets.ts —— GPT idle 第二 clip 的**增量**契约（不动 DeepSeek 旧行为）
// 用法：node --no-warnings test/office-gpt-idle-assets.ts
//
// 诚实标注：
// - fixture 是**tiny 合规魔数**（8 字节 EBML / PNG 头），只证明路由/清单/校验/回滚契约，
//   **不**代表真实可播放的 WebM/PNG；真实媒体仍待 GPT 生成管线产出后做 Web 验收。
// - 保存脚本在**全新隔离 DSH_HOME** 下用真实进程跑（不读生产配置/凭据）。
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  applyOfficeAnimationAssets,
  officeAnimationAssetEntries,
  officeGptIdleAnimationAssetEntries,
  loadOfficeGptIdleAnimationManifest,
  OFFICE_ANIMATION_ASSETS_BASE,
} from "../src/office-character-animation-assets.ts";
import {
  loadOfficeLocalGptIdleAnimationManifest,
  readOfficeLocalAnimationAsset,
} from "../src/office-local-assets.ts";
import { OFFICE_LOG_PATHS } from "../src/office-log.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = "") {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL") + (cond || detail === "" ? "" : "  ← " + detail));
  if (cond) pass++; else fail++;
}

const WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x86, 0x81, 0x01]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function fakeConnection() {
  const routes = new Map<string, any>();
  return {
    routes,
    fetch: {
      register(route: any) {
        if (routes.has(route.path)) throw new Error("duplicate " + route.path);
        routes.set(route.path, route);
        return () => { routes.delete(route.path); };
      },
    },
    async dispatch(request: Request, credential: "browser" | null = "browser", principalKind: "owner" | null = "owner") {
      if (credential === null) return new Response("unauthorized", { status: 401 });
      if (principalKind !== "owner") return new Response("forbidden", { status: 403 });
      const route = routes.get(new URL(request.url).pathname);
      if (route === undefined || !route.methods.includes(request.method)) return new Response("not found", { status: 404 });
      return route.fetch(request);
    },
  };
}
const req = (path: string, method = "GET") => new Request("http://127.0.0.1:60649" + path, { method });
const BASE = OFFICE_ANIMATION_ASSETS_BASE;

function writeGptFixture(dir: string, webm = WEBM, png = PNG, opts: { wrongBytes?: boolean } = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "gpt-idle.webm"), webm);
  writeFileSync(join(dir, "gpt-idle-poster.png"), png);
  writeFileSync(join(dir, "gpt-idle-manifest.json"), JSON.stringify({
    runtime: {
      file: "gpt-idle.webm",
      bytes: opts.wrongBytes ? webm.byteLength + 1 : webm.byteLength,
      posterFile: "gpt-idle-poster.png",
      posterBytes: png.byteLength,
      sha256: sha(webm),
      posterSha256: sha(png),
    },
  }));
}
function writeDeepseekFixture(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "deepseek-idle.webm"), WEBM);
  writeFileSync(join(dir, "deepseek-idle-poster.png"), PNG);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    runtime: { file: "deepseek-idle.webm", bytes: WEBM.byteLength, posterFile: "deepseek-idle-poster.png", posterBytes: PNG.byteLength },
  }));
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), "cohub-gpt-idle-"));

  // ── 1. 纯 GPT：只有 gpt 清单也能独立供给 ──────────────────────────────────
  console.log("[1] 纯 GPT 正向（无 DeepSeek 清单）");
  const onlyGpt = join(root, "only-gpt");
  writeGptFixture(onlyGpt);
  const conn1 = fakeConnection();
  const b1 = applyOfficeAnimationAssets({}, { connection: conn1 as never, directory: onlyGpt, localFallback: false });
  check("只注册 GPT 两条", b1.count === 2 && b1.paths.length === 2 && b1.total === 4, "count=" + b1.count + " total=" + b1.total);
  check("GPT 两条 URL 正确", b1.paths.includes(BASE + "/gpt-idle.webm") && b1.paths.includes(BASE + "/gpt-idle-poster.png"), b1.paths.join(","));
  const g1 = await conn1.dispatch(req(BASE + "/gpt-idle.webm"));
  check("GET gpt-idle.webm → 200 video/webm", g1.status === 200 && g1.headers.get("content-type") === "video/webm", "status=" + g1.status);
  const gp = await conn1.dispatch(req(BASE + "/gpt-idle-poster.png"));
  check("GET gpt-idle-poster.png → 200 image/png", gp.status === 200 && gp.headers.get("content-type") === "image/png");
  const gh = await conn1.dispatch(req(BASE + "/gpt-idle.webm", "HEAD"));
  check("HEAD 同路 → 200 无 body", gh.status === 200 && gh.body === null && gh.headers.get("content-length") === String(WEBM.byteLength));
  const ds404 = await conn1.dispatch(req(BASE + "/deepseek-idle.webm"));
  check("DeepSeek 清单缺失 → 那条不注册（404）", ds404.status === 404);
  check("GPT 日志 path 在白名单", officeGptIdleAnimationAssetEntries().every((e) => (OFFICE_LOG_PATHS as readonly string[]).includes(e.logPath)));
  check("默认 entries 仍是 DeepSeek 两条（API 兼容）", officeAnimationAssetEntries().length === 2);
  check("GPT manifest loader 合格", loadOfficeGptIdleAnimationManifest(onlyGpt).ok);
  b1.dispose();

  // ── 2. 两家族同时存在：各 2 条，互不影响 ────────────────────────────────
  console.log("[2] 两家独立共存");
  const both = join(root, "both");
  writeDeepseekFixture(both);
  writeGptFixture(both);
  const conn2 = fakeConnection();
  const b2 = applyOfficeAnimationAssets({}, { connection: conn2 as never, directory: both, localFallback: false });
  check("四条路由全注册", b2.count === 4 && b2.total === 4, "count=" + b2.count);
  check("四条 URL 都在", [BASE + "/deepseek-idle.webm", BASE + "/deepseek-idle-poster.png", BASE + "/gpt-idle.webm", BASE + "/gpt-idle-poster.png"].every((u) => b2.paths.includes(u)));
  const allOk = await Promise.all([BASE + "/deepseek-idle.webm", BASE + "/deepseek-idle-poster.png", BASE + "/gpt-idle.webm", BASE + "/gpt-idle-poster.png"].map((u) => conn2.dispatch(req(u))));
  check("四条都 200", allOk.every((r) => r.status === 200), allOk.map((r) => r.status).join(","));
  b2.dispose();

  // ── 3. 缺损隔离：GPT 字节数错 → 只 GPT 两条 404，DeepSeek 继续 200 ──────
  console.log("[3] 缺损隔离（GPT 清单 bytes 不符 / 坏签名）");
  const broken = join(root, "broken-gpt");
  writeDeepseekFixture(broken);
  writeGptFixture(broken, WEBM, PNG, { wrongBytes: true });
  const conn3 = fakeConnection();
  const b3 = applyOfficeAnimationAssets({}, { connection: conn3 as never, directory: broken, localFallback: false });
  check("DeepSeek 两条仍注册（与 GPT 并存）", b3.count === 4 && b3.paths.includes(BASE + "/deepseek-idle.webm"));
  const dsOk = await conn3.dispatch(req(BASE + "/deepseek-idle.webm"));
  check("DeepSeek 仍 200（缺一个不影响另一个）", dsOk.status === 200);
  const gptSizeBad = await conn3.dispatch(req(BASE + "/gpt-idle.webm"));
  check("GPT bytes 与磁盘不符 → 404 受控信封", gptSizeBad.status === 404 && (await gptSizeBad.json() as any).error?.code === "office/asset-unavailable");
  b3.dispose();
  // 真·清单不合格（固定文件名被改写）→ GPT 家族整体不注册。
  const badManifest = join(root, "bad-manifest");
  writeDeepseekFixture(badManifest);
  writeGptFixture(badManifest);
  writeFileSync(join(badManifest, "gpt-idle-manifest.json"), JSON.stringify({
    runtime: { file: "other.webm", bytes: WEBM.byteLength, posterFile: "gpt-idle-poster.png", posterBytes: PNG.byteLength },
  }));
  const conn3b = fakeConnection();
  const b3b = applyOfficeAnimationAssets({}, { connection: conn3b as never, directory: badManifest, localFallback: false });
  check("GPT 清单固定名不符 → GPT 不注册，DeepSeek 仍是 2", b3b.count === 2 && !b3b.paths.includes(BASE + "/gpt-idle.webm"), "count=" + b3b.count);
  b3b.dispose();

  // ── 4. 签名不符：PNG 冒充 webm → GPT 那条 404，不吐未校验字节 ────────────
  console.log("[4] GPT 签名校验");
  const badSig = join(root, "bad-sig");
  writeGptFixture(badSig, PNG, PNG);
  const conn4 = fakeConnection();
  const b4 = applyOfficeAnimationAssets({}, { connection: conn4 as never, directory: badSig, localFallback: false });
  const badWebm = await conn4.dispatch(req(BASE + "/gpt-idle.webm"));
  check("PNG 冒充 webm → 404", badWebm.status === 404, "status=" + badWebm.status);
  b4.dispose();

  // ── 5. 本地来源：gpt manifest 固定文件名规范 + 读字节 ───────────────────
  console.log("[5] DSH_HOME 本地 GPT 清单（隔离目录）");
  const home = join(root, "home");
  const localAnim = join(home, "cohub", "office-assets", "character-animation");
  writeGptFixture(localAnim);
  check("本地 gpt manifest 合格", loadOfficeLocalGptIdleAnimationManifest(localAnim).ok);
  check("本地 manifest 声明名必须固定", (() => {
    const bad = join(root, "home-bad", "cohub", "office-assets", "character-animation");
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, "gpt-idle-manifest.json"), JSON.stringify({ runtime: { file: "other.webm", bytes: 8, posterFile: "gpt-idle-poster.png", posterBytes: 8 } }));
    return loadOfficeLocalGptIdleAnimationManifest(bad).ok === false;
  })());

  // ── 6. 保存脚本：可选 GPT 来源 + 同 hash 复用 + 冲突不覆盖 ──────────────
  console.log("[6] save-office-local-assets.mjs（全新隔离 DSH_HOME）");
  // 与第 5 节的 home 分开：保存脚本必须在**空**目标目录上跑首次复制。
  const saveHome = join(root, "home-save");
  const candidate = join(root, "candidate");
  const community = join(candidate, "assets", "office-community");
  const anim = join(candidate, "assets", "office-character-animation");
  mkdirSync(community, { recursive: true });
  mkdirSync(anim, { recursive: true });
  for (const name of ["deepseek", "gpt", "gemini"]) writeFileSync(join(community, name + ".png"), PNG);
  writeFileSync(join(community, "manifest.json"), JSON.stringify({ assets: ["deepseek", "gpt", "gemini"].map((id) => ({ id, file: id + ".png", bytes: PNG.byteLength, sha256: sha(PNG) })) }));
  writeFileSync(join(community, "NOTICE.md"), "# fixture\n");
  writeFileSync(join(anim, "deepseek-idle.webm"), WEBM);
  writeFileSync(join(anim, "deepseek-idle-poster.png"), PNG);
  writeFileSync(join(anim, "manifest.json"), JSON.stringify({ runtime: { file: "deepseek-idle.webm", bytes: WEBM.byteLength, posterFile: "deepseek-idle-poster.png", posterBytes: PNG.byteLength } }));
  writeFileSync(join(anim, "NOTICE.md"), "# fixture\n");
  const gptSrc = join(root, "gpt-final");
  writeGptFixture(gptSrc);

  const script = resolve(import.meta.dirname, "..", "scripts", "save-office-local-assets.mjs");
  const run = (gptDir: string | null) => {
    const args = [script, "--source", candidate];
    if (gptDir !== null) args.push("--gpt-source", gptDir);
    const result = spawnSync(process.execPath, ["--no-warnings", ...args], {
      encoding: "utf8",
      env: { ...process.env, DSH_HOME: saveHome },
    });
    return JSON.parse(result.stdout);
  };
  const first = run(gptSrc);
  const targetAnim = join(saveHome, "cohub", "office-assets", "character-animation");
  check("首次复制含 GPT 三件套", first.copied.some((x: any) => x.file === "animation/gpt-idle.webm")
    && first.copied.some((x: any) => x.file === "animation/gpt-idle-poster.png")
    && first.copied.some((x: any) => x.file === "animation/gpt-idle-manifest.json"));
  check("GPT 目标名固定", existsSync(join(targetAnim, "gpt-idle.webm")) && existsSync(join(targetAnim, "gpt-idle-manifest.json")));
  const second = run(gptSrc);
  check("同 hash → 全部 reused", second.reused.some((x: any) => x.file === "animation/gpt-idle.webm") && second.conflict.length === 0);
  // 换成不同内容：必须 conflict 且保留旧文件。
  const changedDir = join(root, "gpt-changed");
  const changed = new Uint8Array([...WEBM]);
  changed[7] = 0x7f;
  writeGptFixture(changedDir, changed);
  const third = run(changedDir);
  check("异内容 → conflict(content-differs)", third.conflict.some((x: any) => x.file === "animation/gpt-idle.webm" && x.reason === "content-differs"));
  check("冲突不覆盖：目标仍是旧字节", readFileSync(join(targetAnim, "gpt-idle.webm")).equals(Buffer.from(WEBM)));
  // 不带 --gpt-source：GPT 缺失不算失败（旧调用兼容）。
  const home2 = join(root, "home2");
  const legacy = JSON.parse(spawnSync(process.execPath, ["--no-warnings", script, "--source", candidate], {
    encoding: "utf8",
    env: { ...process.env, DSH_HOME: home2 },
  }).stdout);
  check("旧调用（无 --gpt-source）ok 且不写 GPT", legacy.ok === true && legacy.copied.every((x: any) => !x.file.includes("gpt-idle")));
  // 来源目录存在但没有 GPT 文件 → 只 skipped，不失败。
  const home3 = join(root, "home3");
  const emptyGpt = join(root, "empty-gpt");
  mkdirSync(emptyGpt, { recursive: true });
  const absent = JSON.parse(spawnSync(process.execPath, ["--no-warnings", script, "--source", candidate, "--gpt-source", emptyGpt], {
    encoding: "utf8",
    env: { ...process.env, DSH_HOME: home3 },
  }).stdout);
  check("来源无 GPT 不算失败", absent.ok === true && absent.skipped.some((x: any) => x.reason === "gpt-source-absent"));

  // ── 6b. 真实保存反例：GPT 声明必须真的生效（不是「有清单但没查」）────────
  // 保存脚本必须用**实际源文件身份**匹配 manifest 声明；否则坏媒体会被当成 saved。
  const runFull = (gptDir: string, home: string) => {
    const result = spawnSync(process.execPath, ["--no-warnings", script, "--source", candidate, "--gpt-source", gptDir], {
      encoding: "utf8",
      env: { ...process.env, DSH_HOME: home },
    });
    return { report: JSON.parse(result.stdout), status: result.status };
  };
  // 反例 A：魔数合法（真 EBML/PNG 头）但 manifest 声明长度不符 → 拒写 + 整体失败。
  const badLenDir = join(root, "gpt-badlen");
  writeGptFixture(badLenDir, WEBM, PNG, { wrongBytes: true });
  const badLenHome = join(root, "home-badlen");
  const badLen = runFull(badLenDir, badLenHome);
  check("错长度：skipped source-size-mismatch（声明 9 / 实际 8）",
    badLen.report.skipped.some((x: any) => x.file === "gpt-idle.webm" && x.reason === "source-size-mismatch"
      && x.declared === WEBM.byteLength + 1 && x.actual === WEBM.byteLength),
    JSON.stringify(badLen.report.skipped));
  check("错长度：整体失败 ok=false / exit 4", badLen.report.ok === false && badLen.status === 4, "ok=" + badLen.report.ok + " status=" + badLen.status);
  check("错长度：不写损坏 webm 到目标",
    !existsSync(join(badLenHome, "cohub", "office-assets", "character-animation", "gpt-idle.webm")));
  check("错长度：不上报 copied gpt-idle.webm",
    badLen.report.copied.every((x: any) => x.file !== "animation/gpt-idle.webm") && badLen.report.reused.every((x: any) => x.file !== "animation/gpt-idle.webm"));

  // 反例 B：长度与魔数都合法，但字节被改 → 声明 sha256 不符 → 拒写 + 整体失败。
  const badShaDir = join(root, "gpt-badsha");
  writeGptFixture(badShaDir, changed); // 同长度、同魔数、内容已改
  writeFileSync(join(badShaDir, "gpt-idle-manifest.json"), JSON.stringify({
    runtime: {
      file: "gpt-idle.webm",
      bytes: WEBM.byteLength,
      posterFile: "gpt-idle-poster.png",
      posterBytes: PNG.byteLength,
      sha256: sha(WEBM), // 声明原始内容的 hash
      posterSha256: sha(PNG),
    },
  }));
  const badShaHome = join(root, "home-badsha");
  const badSha = runFull(badShaDir, badShaHome);
  check("错 sha：skipped source-sha256-mismatch",
    badSha.report.skipped.some((x: any) => x.file === "gpt-idle.webm" && x.reason === "source-sha256-mismatch"),
    JSON.stringify(badSha.report.skipped));
  check("错 sha：整体失败 ok=false / exit 4", badSha.report.ok === false && badSha.status === 4, "ok=" + badSha.report.ok + " status=" + badSha.status);
  check("错 sha：不写损坏 webm 到目标",
    !existsSync(join(badShaHome, "cohub", "office-assets", "character-animation", "gpt-idle.webm")));
  // 对照组：同一份文件配合正确声明 → 仍然正常 copied（声明生效不是「一律拒绝」）。
  const goodHome = join(root, "home-good");
  const good = runFull(gptSrc, goodHome);
  check("对照：声明正确的 GPT webm 仍 copied", good.report.ok === true && good.status === 0
    && good.report.copied.some((x: any) => x.file === "animation/gpt-idle.webm"));

  rmSync(root, { recursive: true, force: true });
  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  if (fail > 0) process.exit(1);
}

main().catch((error) => {
  console.error("FAIL 未捕获异常：", error);
  process.exit(1);
});
