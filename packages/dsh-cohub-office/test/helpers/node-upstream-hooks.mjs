/**
 * Node module hooks：让裸 node 能加载 Claude-Office vendor 的 TypeScript 源码。
 *
 * 上游用 bun/esbuild 的语义（无扩展名相对导入、type-only 名字不带 `type` 修饰、
 * 裸 JSON import）。Node 的 type stripping 只删注解，不会把「值位置」的类型名
 * 当类型删掉，所以这里补两步：
 *   1. resolve：相对 spec 缺扩展名时补 `.ts`；裸 `react` 指到仓库外已有 React；
 *   2. load：把 vendor .ts 的 import 名单里纯类型名剔除（从 `export interface/type`
 *      静态收集），再用 `module-typescript` 让 Node 继续做类型剥离。
 * 只服务测试，不参与打包（scripts/build-office-upstream.js 走 bun）。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const vendorSrc = process.env.COHUB_VENDOR_SRC ?? "";
const reactPath = process.env.COHUB_TEST_REACT ?? "";

function walkTs(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walkTs(full, out);
    else if (/\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}

let typeNames = null;
function collectTypeNames() {
  const names = new Set();
  if (!vendorSrc) return names;
  const re = /export\s+(?:declare\s+)?(?:interface|type)\s+([A-Za-z0-9_$]+)/g;
  for (const file of walkTs(vendorSrc)) {
    const text = readFileSync(file, "utf8");
    let match;
    while ((match = re.exec(text))) names.add(match[1]);
  }
  return names;
}

function stripTypeNames(source) {
  typeNames ??= collectTypeNames();
  return source.replace(/import\s*\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2\s*;?/g, (_all, names, quote, spec) => {
    const kept = names
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
      .filter((part) => {
        if (/^type\s+/.test(part)) return false;
        const bare = part.split(/\s+as\s+/)[0].trim();
        return !typeNames.has(bare);
      });
    if (kept.length === 0) return `import ${quote}${spec}${quote};`;
    return `import { ${kept.join(", ")} } from ${quote}${spec}${quote};`;
  });
}

export async function resolve(spec, context, next) {
  if (spec === "react" && reactPath) {
    return { url: pathToFileURL(reactPath).href, shortCircuit: true, format: "commonjs" };
  }
  if (spec.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(spec) && !spec.endsWith(".json")) {
    try {
      return await next(spec + ".ts", context);
    } catch {
      return next(spec, context);
    }
  }
  return next(spec, context);
}

export async function load(url, context, next) {
  if (url.endsWith(".json")) {
    const text = await readFile(new URL(url), "utf8");
    return { format: "module", source: `export default ${text};`, shortCircuit: true };
  }
  if (url.includes("/vendor/") && url.endsWith(".ts")) {
    const text = await readFile(new URL(url), "utf8");
    return { format: "module-typescript", source: stripTypeNames(text), shortCircuit: true };
  }
  return next(url, context);
}
