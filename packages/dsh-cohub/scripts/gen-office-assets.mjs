/**
 * 从 vendor/claude-office/public 生成 assets.generated.json（构建产物，勿手改）。
 *
 * schema（数组，路径均为相对 `public/` 的 posix 路径）：
 *   [{ "path": "sprites/characters/Claude-1-front-left.png",
 *      "mime": "image/png", "bytes": 12345, "sha256": "…", "source": "upstream" }]
 *
 * 后端据此注册 `GET/HEAD /api/cohub/office/assets/claude-office/<rel>` 的逐条 allowlist：
 * 只有本清单里的 rel 才允许读取，其余一律 404。
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = resolve(root, "vendor/claude-office/public");
const outFile = resolve(root, "assets.generated.json");

const MIME = {
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

if (!existsSync(publicDir)) {
  throw new Error(`缺少 vendor 资源目录：${publicDir}`);
}

const files = walk(publicDir)
  .map((full) => {
    const rel = relative(publicDir, full).split(sep).join("/");
    const ext = rel.slice(rel.lastIndexOf(".")).toLowerCase();
    const mime = MIME[ext];
    if (mime === undefined) throw new Error(`未知资源类型：${rel}（需登记 mime）`);
    const bytes = statSync(full).size;
    const sha256 = createHash("sha256").update(readFileSync(full)).digest("hex");
    return { path: rel, mime, bytes, sha256, source: "upstream" };
  })
  .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

if (files.length === 0) throw new Error("资源清单为空");

writeFileSync(outFile, `${JSON.stringify(files, null, 2)}\n`, "utf8");
const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
console.log(
  `✅ assets.generated.json：${files.length} 项，${(totalBytes / 1024 / 1024).toFixed(2)} MB → ${outFile}`,
);
