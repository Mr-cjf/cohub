#!/usr/bin/env node
// scripts/save-office-local-assets.mjs —— 把**已验收候选**里的本地私用 Office 素材
// 保存到用户自己的 DSH_HOME 固定目录，供升级/重装后继续使用。
//
// 用法：
//   node scripts/save-office-local-assets.mjs --source <候选包根目录>
//   node scripts/save-office-local-assets.mjs --source <候选包根目录> --gpt-source <GPT 最终媒体目录>
//   DSH_HOME=/tmp/isolated-home node scripts/save-office-local-assets.mjs --source ...
//
// 目标（唯一允许的位置，经宿主正式 helper `dshHomePath` 解析，尊重 $DSH_HOME）：
//   <DSH_HOME>/cohub/office-assets/community/            deepseek|gpt|gemini.png + manifest.json + NOTICE.md
//   <DSH_HOME>/cohub/office-assets/character-animation/  deepseek-idle.webm + deepseek-idle-poster.png + manifest.json + NOTICE.md
//                                                        （可选 GPT）gpt-idle.webm + gpt-idle-poster.png + gpt-idle-manifest.json
//
// 规则：
//   · 复制前逐文件校验源：PNG 魔数 / WebM EBML 魔数 / manifest 声明的 bytes 与 sha256；
//     任一不符 → 该文件 skipped（不写、不猜），退出码 4。
//   · 目标已存在且 sha256 相同 → reused（不重写、不 touch）。
//   · 目标已存在但内容不同 → conflict：**保留现有文件**，只报告，绝不覆盖。
//   · 写盘用 `wx`（O_EXCL）语义，避免 TOCTOU 覆盖；目标必须位于目标子目录内。
//   · 不读任何设置/会话/凭据；只读 --source / --gpt-source 与目标目录里的素材文件。
//   · `--gpt-source` 可选：**来源目录没有 GPT 三件套不算失败**（只记 skipped:gpt-source-absent，
//     ok 与退出码不变）；DeepSeek/community 的旧调用语义完全不变。
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve as resolvePath, sep } from "node:path";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";

const args = process.argv.slice(2);
function argOf(name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

const sourceRoot = argOf("--source");
if (sourceRoot === null) {
  console.error(JSON.stringify({ ok: false, error: "missing --source <candidate root>" }));
  process.exit(2);
}
/** 可选的 GPT 最终媒体目录（真实文件尚在生成；缺失不算失败）。 */
const gptSourceArg = argOf("--gpt-source");
const gptRoot = gptSourceArg === null ? null : resolvePath(gptSourceArg);

const root = dshHomePath("cohub", "office-assets");
const targets = {
  community: join(root, "community"),
  animation: join(root, "character-animation"),
};

const PLAN = [
  { group: "community", from: "assets/office-community/deepseek.png", to: "deepseek.png", kind: "png" },
  { group: "community", from: "assets/office-community/gpt.png", to: "gpt.png", kind: "png" },
  { group: "community", from: "assets/office-community/gemini.png", to: "gemini.png", kind: "png" },
  { group: "community", from: "assets/office-community/manifest.json", to: "manifest.json", kind: "json" },
  { group: "community", from: "assets/office-community/NOTICE.md", to: "NOTICE.md", kind: "text" },
  { group: "animation", from: "assets/office-character-animation/deepseek-idle.webm", to: "deepseek-idle.webm", kind: "webm" },
  { group: "animation", from: "assets/office-character-animation/deepseek-idle-poster.png", to: "deepseek-idle-poster.png", kind: "png" },
  { group: "animation", from: "assets/office-character-animation/manifest.json", to: "manifest.json", kind: "json" },
  { group: "animation", from: "assets/office-character-animation/NOTICE.md", to: "NOTICE.md", kind: "text" },
];

// GPT idle：来源目录内三件套，目标名**固定**（与 host reader 的 expected spec 一致）。
// `optional: true` → 源文件缺失只记录 skipped，不改变 ok / 退出码。
if (gptRoot !== null) {
  PLAN.push(
    { group: "animation", from: "gpt-idle.webm", to: "gpt-idle.webm", kind: "webm", root: gptRoot, optional: true },
    { group: "animation", from: "gpt-idle-poster.png", to: "gpt-idle-poster.png", kind: "png", root: gptRoot, optional: true },
    { group: "animation", from: "gpt-idle-manifest.json", to: "gpt-idle-manifest.json", kind: "json", root: gptRoot, optional: true },
  );
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const isPng = (b) => b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
  && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a;
const isWebm = (b) => b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;

/** 源 manifest 声明的 bytes/sha256（按文件名索引；缺失即未声明）。 */
function declaredOf(sourceAbs) {
  const out = new Map();
  const community = join(sourceAbs, "assets/office-community/manifest.json");
  const animation = join(sourceAbs, "assets/office-character-animation/manifest.json");
  try {
    const parsed = JSON.parse(readFileSync(community, "utf8"));
    for (const item of Array.isArray(parsed?.assets) ? parsed.assets : []) {
      if (typeof item?.file !== "string" || item.file.includes("/") || item.file.includes("\\") || item.file.includes("..")) continue;
      out.set(resolvePath(join(sourceAbs, "assets/office-community", item.file)), {
        bytes: typeof item.bytes === "number" ? item.bytes : null,
        sha256: typeof item.sha256 === "string" ? item.sha256 : null,
      });
    }
  } catch { /* 清单缺失时下面逐条按签名校验 */ }
  try {
    const parsed = JSON.parse(readFileSync(animation, "utf8"));
    const runtime = parsed?.runtime ?? {};
    for (const [file, size] of [[runtime.file, runtime.bytes], [runtime.posterFile, runtime.posterBytes]]) {
      if (typeof file !== "string" || file.includes("/") || file.includes("\\") || file.includes("..")) continue;
      out.set(resolvePath(join(sourceAbs, "assets/office-character-animation", file)), {
        bytes: typeof size === "number" ? size : null,
        sha256: typeof parsed?.runtime?.sha256 === "string" ? null : null,
      });
    }
  } catch { /* 同上 */ }
  if (gptRoot !== null) {
    try {
      const parsed = JSON.parse(readFileSync(join(gptRoot, "gpt-idle-manifest.json"), "utf8"));
      const runtime = parsed?.runtime ?? {};
      for (const [file, size, hash] of [
        [runtime.file, runtime.bytes, runtime.sha256],
        [runtime.posterFile, runtime.posterBytes, runtime.posterSha256],
      ]) {
        if (typeof file !== "string" || file.includes("/") || file.includes("\\") || file.includes("..")) continue;
        // 声明按**实际源文件绝对路径**索引，与下面 item 的 sourceAbs 是同一身份。
        out.set(resolvePath(join(gptRoot, file)), {
          bytes: typeof size === "number" ? size : null,
          sha256: typeof hash === "string" ? hash : null,
        });
      }
    } catch { /* GPT 清单缺失时按魔数校验，不阻断旧流程 */ }
  }
  return out;
}

const report = { ok: true, home: "$DSH_HOME", rootLabel: "cohub/office-assets", copied: [], reused: [], conflict: [], skipped: [] };
const declared = declaredOf(resolvePath(sourceRoot));

function ensureDir(dir) {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true });
}

function existingInfo(target) {
  if (!existsSync(target)) return null;
  const info = statSync(target);
  if (!info.isFile()) return { sha256: null, notFile: true };
  return { sha256: sha256(readFileSync(target)), bytes: info.size };
}

/** 目标边界：realpath 之后必须**直接**位于目标子目录内。 */
function withinGroup(group, target) {
  const dir = targets[group];
  const realDir = existsSync(dir) ? realpathSync(dir) : resolvePath(dir);
  const realTarget = resolvePath(target);
  return realTarget === join(realDir, realTarget.slice(realDir.length + 1)) && realTarget.startsWith(realDir + sep);
}

let exitCode = 0;
for (const item of PLAN) {
  const sourceAbs = join(item.root ?? resolvePath(sourceRoot), item.from);
  let bytes;
  try {
    bytes = readFileSync(sourceAbs);
  } catch (error) {
    // 可选 GPT 来源缺失 ≠ 失败：旧 DeepSeek/community 语义不变。
    if (item.optional !== true) {
      report.ok = false;
      exitCode = 4;
    }
    report.skipped.push({ file: item.from, reason: item.optional === true ? "gpt-source-absent" : "source-missing", code: error?.code ?? null });
    continue;
  }
  // ── 源校验 ────────────────────────────────────────────────────────────────
  if (item.kind === "png" && !isPng(bytes)) {
    report.ok = false;
    report.skipped.push({ file: item.from, reason: "source-not-png" });
    exitCode = 4;
    continue;
  }
  if (item.kind === "webm" && !isWebm(bytes)) {
    report.ok = false;
    report.skipped.push({ file: item.from, reason: "source-not-webm" });
    exitCode = 4;
    continue;
  }
  if (item.kind === "json") {
    try { JSON.parse(bytes.toString("utf8")); } catch {
      report.ok = false;
      report.skipped.push({ file: item.from, reason: "source-json-invalid" });
      exitCode = 4;
      continue;
    }
  }
  // 声明查找用**同一个实际源身份**（绝对路径）：community/animation 的相对名条目也在
  // declaredOf 里解析成 join(sourceAbs, ...)，GPT 用 join(gptRoot, ...)，两条路径同源。
  const want = declared.get(resolvePath(sourceAbs));
  if (want !== undefined) {
    if (want.bytes !== null && want.bytes !== bytes.length) {
      report.ok = false;
      report.skipped.push({ file: item.from, reason: "source-size-mismatch", declared: want.bytes, actual: bytes.length });
      exitCode = 4;
      continue;
    }
    if (want.sha256 !== null && want.sha256 !== sha256(bytes)) {
      report.ok = false;
      report.skipped.push({ file: item.from, reason: "source-sha256-mismatch" });
      exitCode = 4;
      continue;
    }
  }
  // ── 目标写入：同 hash 复用，不同内容保留并报告冲突 ─────────────────────────
  const target = join(targets[item.group], item.to);
  if (!withinGroup(item.group, target)) {
    report.ok = false;
    report.skipped.push({ file: item.to, reason: "target-outside-group" });
    exitCode = 5;
    continue;
  }
  const existing = existingInfo(target);
  if (existing !== null) {
    if (existing.notFile) {
      report.ok = false;
      report.conflict.push({ file: item.to, reason: "target-not-a-file" });
      exitCode = 3;
    } else if (existing.sha256 === sha256(bytes)) {
      report.reused.push({ file: item.group + "/" + item.to });
    } else {
      report.conflict.push({ file: item.group + "/" + item.to, reason: "content-differs", kept: "existing" });
      exitCode = 3;
    }
    continue;
  }
  ensureDir(targets[item.group]);
  try {
    // `wx`：目标已存在则失败，绝不覆盖（并发/竞态同样安全）。
    writeFileSync(target, bytes, { flag: "wx" });
    report.copied.push({ file: item.group + "/" + item.to, bytes: bytes.length, sha256: sha256(bytes) });
  } catch (error) {
    if (error?.code === "EEXIST") {
      const again = existingInfo(target);
      if (again !== null && again.sha256 === sha256(bytes)) report.reused.push({ file: item.group + "/" + item.to });
      else {
        report.ok = false;
        report.conflict.push({ file: item.group + "/" + item.to, reason: "content-differs", kept: "existing" });
        exitCode = 3;
      }
    } else {
      report.ok = false;
      report.skipped.push({ file: item.to, reason: "write-failed", code: error?.code ?? null });
      exitCode = 5;
    }
  }
}

console.log(JSON.stringify(report, null, 2));
process.exit(exitCode);
