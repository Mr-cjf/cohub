/**
 * 构建阶段拼接办公室插件的客户端 bundle：
 *
 *   src/client/index.js（源码，`// BEGIN/END ROLE_CATALOG` 之间只有空结构占位）
 * + src/client/role-catalog.data.js（角色目录快照：内置团队/角色档位投影用）
 *   → lib/client.js（产物，标记块被替换为真实 `const ROLE_CATALOG = {...};`）
 *
 * 再在 factory 内 `var React = require("react");` 之后内联 lib/office-upstream.js
 * （Claude-Office 上游原生闭包；只有一份 React，不新增全局）。
 *
 * 数据缺失或标记块缺失都直接构建失败：绝不静默产出空数据/空目录。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = resolve(root, "src/client/index.js");
/** 本包自带的目录快照；单仓开发时优先用内核刚生成的同源文件，避免两份数据漂移。 */
const localDataPath = resolve(root, "src/client/role-catalog.data.js");
const kernelDataPath = resolve(root, "../dsh-cohub/src/client/role-catalog.data.js");
const dataPath = existsSync(kernelDataPath) ? kernelDataPath : localDataPath;
const output = resolve(root, "lib/client.js");

/** 标记块整行匹配（BEGIN 行允许后缀说明，END 行允许尾随空白） */
const BEGIN_RE = /^[ \t]*\/\/ BEGIN ROLE_CATALOG.*$/m;
const END_RE = /^[ \t]*\/\/ END ROLE_CATALOG[ \t]*$/m;
/** data 文件里目录数据的开头 */
const DATA_HEAD = "export const ROLE_CATALOG = ";

if (!existsSync(sourcePath)) {
  throw new Error(`构建失败：缺少客户端源文件 ${sourcePath}`);
}
if (!existsSync(dataPath)) {
  throw new Error(
    `构建失败：缺少角色目录数据 ${dataPath}\n` +
      `请先在 packages/dsh-cohub 运行 \`bun run scripts/generate-role-catalog.ts\`，或确认本包自带副本存在`,
  );
}

// ── 1. 从 data 文件取出 ROLE_CATALOG 的 JSON 文本与 generatedAt ──────────────
const dataText = readFileSync(dataPath, "utf8");
const headAt = dataText.indexOf(DATA_HEAD);
if (headAt < 0) {
  throw new Error(`构建失败：${dataPath} 里找不到 \`${DATA_HEAD}\` 导出`);
}
const rawJson = dataText.slice(headAt + DATA_HEAD.length).trim();
if (!rawJson.endsWith(";")) {
  throw new Error(`构建失败：${dataPath} 的 ROLE_CATALOG 赋值未以分号结尾`);
}
const jsonText = rawJson.slice(0, -1).trimEnd();
if (jsonText.length === 0 || !jsonText.startsWith("{")) {
  throw new Error(`构建失败：${dataPath} 的 ROLE_CATALOG 不是对象字面量`);
}

let catalog;
try {
  catalog = JSON.parse(jsonText);
} catch (error) {
  throw new Error(`构建失败：${dataPath} 的 ROLE_CATALOG 不是合法 JSON —— ${error.message}`);
}
const generatedAt = typeof catalog?.generatedAt === "string" ? catalog.generatedAt : "";
if (generatedAt === "") {
  throw new Error(`构建失败：${dataPath} 的 ROLE_CATALOG 缺少 generatedAt`);
}
const roleNames = Object.keys(catalog?.roles ?? {});
if (roleNames.length === 0) {
  throw new Error(`构建失败：${dataPath} 的目录为空`);
}

// ── 2. 把 index.js 的标记块替换成真实数据 ────────────────────────────────────
const source = readFileSync(sourcePath, "utf8");
if (!source.includes("window.__ModuleLoader__.load")) {
  throw new Error(`Invalid client bundle source: ${sourcePath} must emit window.__ModuleLoader__.load`);
}

const beginMatch = BEGIN_RE.exec(source);
if (beginMatch === null) {
  throw new Error(`构建失败：${sourcePath} 缺少 \`// BEGIN ROLE_CATALOG\` 标记行`);
}
const endMatch = END_RE.exec(source);
if (endMatch === null) {
  throw new Error(`构建失败：${sourcePath} 缺少 \`// END ROLE_CATALOG\` 标记行`);
}
if (endMatch.index < beginMatch.index) {
  throw new Error(`构建失败：${sourcePath} 的 ROLE_CATALOG 标记顺序反了（END 在 BEGIN 之前）`);
}

const block = `    const ROLE_CATALOG = ${jsonText};`;
let outputText =
  `${source.slice(0, beginMatch.index + beginMatch[0].length)}\n${block}\n    ${source.slice(endMatch.index)}`;
if (outputText.includes("const ROLE_CATALOG = { tiers: {}, roles: {}, builtinTeams: [] };")) {
  throw new Error("构建失败：占位块未被替换，产物会呈现空目录");
}

// ── 3. 内联上游办公室闭包（OfficeUpstream）─────────────────────────────────
// 拼接点：factory 内 `var React = require("react");` 之后。这样 IIFE 里的
// require("react") 落到宿主 require 上，只有一份 React，生产无新全局。
const officeBundlePath = resolve(root, "lib/office-upstream.js");
let finalText = outputText;
const reactAnchor = '    var React = require("react");';
const anchorAt = finalText.indexOf(reactAnchor);
if (anchorAt < 0) {
  throw new Error(`构建失败：客户端源缺少 \`${reactAnchor}\`，无法内联 OfficeUpstream`);
}
if (!existsSync(officeBundlePath)) throw new Error("构建失败：缺少原生闭包，请先 bun run build:office");
const officeBundle = readFileSync(officeBundlePath, "utf8");
if (!officeBundle.includes("var OfficeUpstream = (function () {")) {
  throw new Error("构建失败：lib/office-upstream.js 不是预期的 CJS 包装（请重跑 bun run build:office）");
}
if (!/require\(["']react["']\)/.test(officeBundle)) {
  throw new Error("构建失败：办公室闭包没有 require('react')，疑似打进了第二份 React");
}
if (/^\s*(?:import|export)\s/m.test(officeBundle)) {
  throw new Error("构建失败：办公室闭包含 ESM 语法，无法内联进 factory");
}
const insertAt = anchorAt + reactAnchor.length;
finalText = `${finalText.slice(0, insertAt)}\n${officeBundle}${finalText.slice(insertAt)}`;

mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, finalText, "utf8");

console.log(
  `✅ built ${output}（${Buffer.byteLength(finalText, "utf8")} 字节；` +
    `${roleNames.length} 角色；generatedAt=${generatedAt}；目录源=${dataPath}；` +
    `已内联 OfficeUpstream 上游原生闭包）`,
);
