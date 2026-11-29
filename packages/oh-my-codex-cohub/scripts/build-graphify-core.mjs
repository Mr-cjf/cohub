#!/usr/bin/env node
/**
 * 生成 Codex 包的 Graphify MCP 核心：`mcp/graphify-core.mjs`。
 *
 * 单一真源是 `packages/dsh-cohub/src/graphify.ts`（DSH 版的 GraphifyManager）。
 * 本脚本用 bun 把它打包成**自包含 ESM**：
 *  - 只保留 Node 内置模块导入（node:child_process / node:fs / node:fs/promises / node:path）；
 *  - 不产出第三方依赖、不引用 monorepo 兄弟包、不引用 TS 源；
 *  - 安装者只需 Node ≥ 20，不需要 bun / 不需要 npm install。
 *
 * 生成文件必须入库（Codex marketplace 直接从仓库读取），并在文件头写入源文件 sha256，
 * 供 `scripts/validate.mjs` 做 **drift 检测**（源变了但没重新生成 → 构建失败）。
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync, execSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const repoRoot = resolve(packageRoot, "../..");
export const SOURCE_TS = resolve(repoRoot, "packages/dsh-cohub/src/graphify.ts");
export const CORE_OUT = resolve(packageRoot, "mcp/graphify-core.mjs");

/**
 * 源文件 sha256（drift 检测用）。
 *
 * **行尾规范化后再哈希**：本仓库 `core.autocrlf=true`，Windows 工作树 checkout 成 CRLF、
 * Linux CI 是 LF；直接哈希磁盘字节会让同一份源在 Windows runner 上算出不同哈希，
 * drift 门禁误报「源变了没重新生成」。规范化后两端一致。
 */
export function sourceHash() {
  const text = readFileSync(SOURCE_TS, "utf8").replaceAll("\r\n", "\n");
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function bannerFor(hash) {
  return [
    "// @cohub-graphify-core GENERATED FILE — do not edit.",
    "// source: packages/dsh-cohub/src/graphify.ts",
    "// source-sha256: " + hash,
    "// regenerate: node scripts/build-graphify-core.mjs (bun build --target=node --format=esm)",
  ].join("\n") + "\n";
}

/** 从已生成文件里读回源哈希（文件缺失 / 无 banner → undefined）。 */
export function generatedHash() {
  try {
    const head = readFileSync(CORE_OUT, "utf8").slice(0, 600);
    const match = head.match(/^\/\/ source-sha256: ([0-9a-f]{64})$/m);
    return match ? match[1] : undefined;
  } catch {
    return undefined;
  }
}

/** 校验生成物：只允许 node: 内置导入，且不含跨包路径。 */
export function assertSelfContained(text) {
  const imports = [...text.matchAll(/^\s*import\s+[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  const bad = imports.filter((spec) => !spec.startsWith("node:"));
  if (bad.length > 0) throw new Error("graphify-core.mjs 含非内置依赖：" + bad.join(", "));
  // 注释里出现源路径是允许的（bun 会写 `// packages/dsh-cohub/src/graphify.ts`）；
  // 这里只查**真正的模块引用**，确认安装者不需要兄弟包。
  const refs = [...text.matchAll(/(?:from\s*|import\(\s*|require\(\s*)["']([^"']+)["']/g)].map((m) => m[1]);
  const crossPackage = refs.filter((spec) =>
    spec.startsWith(".") || spec.startsWith("/") || spec.includes("packages/") || spec.startsWith("@deepseek-ai/"));
  if (crossPackage.length > 0) {
    throw new Error("graphify-core.mjs 引用了源码 / 兄弟包（必须自包含）：" + crossPackage.join(", "));
  }
  return imports;
}

function main() {
  const hash = sourceHash();
  const outdir = mkdtempSync(resolve(tmpdir(), "cohub-graphify-"));
  try {
    const entry = resolve(outdir, "graphify-core.mjs");
    // Windows 上 npm 装的 bun 是 .cmd shim（直接 execFileSync 会 EINVAL），故 exe 直连优先、
    // shell 后备；两种写法都用 argv 数组/带引号路径，避免路径含空格被拆开。
    const args = ["build", "--target=node", "--format=esm", SOURCE_TS, "--outfile", entry];
    const attempts = process.platform === "win32"
      ? [
          () => execFileSync("bun.exe", args, { cwd: repoRoot, stdio: "inherit" }),
          () => execSync("bun " + args.map((a) => (/[\s"]/.test(a) ? '"' + a.replace(/"/g, '""') + '"' : a)).join(" "), {
            cwd: repoRoot,
            stdio: "inherit",
          }),
        ]
      : [() => execFileSync("bun", args, { cwd: repoRoot, stdio: "inherit" })];
    let lastError;
    let built = false;
    for (const attempt of attempts) {
      try {
        attempt();
        built = true;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!built) {
      throw new Error(
        "无法运行 bun（需要它把 packages/dsh-cohub/src/graphify.ts 打包成自包含 mcp/graphify-core.mjs）："
        + String(lastError?.message || lastError),
      );
    }
    const body = readFileSync(entry, "utf8");
    assertSelfContained(body);
    writeFileSync(CORE_OUT, bannerFor(hash) + body, "utf8");
    console.log("Wrote " + CORE_OUT + " (" + body.length + " bytes, source-sha256=" + hash + ")");
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
