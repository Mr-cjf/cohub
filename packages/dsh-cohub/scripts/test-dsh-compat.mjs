#!/usr/bin/env node
// dsh-cohub/scripts/test-dsh-compat.mjs —— 针对「安装态 DSH SDK」的长期兼容门禁（只读、离线、不读用户配置、不写文件）。
// 用法: npm run test:dsh-compat -- --sdk <安装态 node_modules 绝对路径> --version <预期完整 DSH 版本>
// 校验:
//   1) CLI(@deepseek-ai/dsh) 与 CoHub 用到的 @deepseek-ai/dsh-* 包：显式存在于传入 SDK 目录，真实安装版本严格等于 --version；
//   2) 从传入 SDK 解析并真实 import 各模块，解析到的真实包根（realpath，接受 SDK 内的合法 symlink/junction）
//      必须等于 SDK 显式包根，拒绝缺包后回退到祖先 node_modules；再检查 CoHub 依赖的运行时导出；
//   3) 调用该 SDK app-boot 的 getDshRuntimeVersion / evaluatePluginCompatibility，核验运行版本并检查
//      dsh-cohub 与 dsh-cohub-office 两个插件 engines.dsh 是否允许加载到该版本；
//   4) 两包所有直接 peerDependencies（含可选 peer、dsh-client-locale 与独立版本的 cordis/schemastery）单独核验：
//      读取 SDK 显式安装清单（核对 name）中的实际版本，用标准 npm semver.satisfies 的默认 prerelease 语义直接判定该条 peer 范围；
//      不依赖 engines.dsh 结果，不把 peer 伪装成 engines.dsh，不自行实现 semver。范围须显式允许所需预发布版本
//      （例如 ^4.1.0 不匹配 4.2.2-alpha.3，必须写出 4.2.2-alpha.3）。
// 输入缺失、路径错误、版本不匹配、缺模块/缺导出、解析来源不在 SDK、manifest/peer 不兼容一律退出码 1（绝不 SKIP）；全部通过退出码 0。
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import semver from "semver";

const here = dirname(fileURLToPath(import.meta.url));
const packagesDir = resolve(here, "..", "..");
const USAGE = "用法: npm run test:dsh-compat -- --sdk <安装态 node_modules 绝对路径> --version <预期完整 DSH 版本>";

function die(message) {
  console.error("FAIL(输入/环境): " + message);
  console.error(USAGE);
  process.exit(1);
}

// ── 0. 严格解析 --sdk / --version：缺失、未知参数、非绝对路径、无效目录都直接失败 ──
const opts = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const m = /^--(sdk|version)(?:=(.*))?$/.exec(argv[i]);
  if (!m) die("未知参数 " + argv[i]);
  const value = m[2] ?? argv[++i];
  if (value === undefined || value.startsWith("--")) die("参数 --" + m[1] + " 缺少取值");
  opts[m[1]] = value;
}
if (!opts.sdk) die("缺少 --sdk（安装态 node_modules 绝对路径）");
if (!opts.version) die("缺少 --version（预期完整 DSH 版本，如 0.3.0-rc.5）");
const sdkDir = opts.sdk;
const expected = opts.version;
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(expected)) die("--version 必须是完整版本号（不接受范围/前缀）: " + expected);
if (!isAbsolute(sdkDir)) die("--sdk 必须是绝对路径: " + sdkDir);
if (!existsSync(sdkDir) || !existsSync(join(sdkDir, "@deepseek-ai"))) die("--sdk 目录无效（需指向安装态 node_modules 且包含 @deepseek-ai）: " + sdkDir);

let passed = 0;
let failed = 0;
function check(label, ok, detail) {
  if (ok) { passed++; console.log("  [PASS] " + label); }
  else { failed++; console.log("  [FAIL] " + label + (detail ? " -> " + detail : "")); }
  return ok;
}
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

// 显式安装位置：只从传入 SDK 目录取包清单与版本，绝不通过 Node 向上查找。
const sdkPackage = (name) => join(sdkDir, ...name.split("/"));
const installed = new Map();
function sdkInstalled(name) {
  if (!installed.has(name)) {
    const root = sdkPackage(name);
    const manifestPath = join(root, "package.json");
    const manifest = readJson(manifestPath);
    if (manifest.name !== name) {
      throw new Error("安装清单 name 不匹配: 预期 " + name + "，实际 " + JSON.stringify(manifest.name) + "（" + manifestPath + "）");
    }
    installed.set(name, { root, version: manifest.version });
  }
  return installed.get(name);
}
const packageNameOf = (spec) => spec.split("/").slice(0, 2).join("/");

// ── 1. 版本：CLI 与 CoHub 实际依赖的每个 DSH 包都必须显式存在于 SDK，且严格等于 --version ──
console.log("== 1. 安装版本校验 (sdk=" + sdkDir + ", 预期=" + expected + ") ==");
const DSH_PACKAGES = [
  "dsh", "dsh-app-boot", "dsh-tools", "dsh-subagent", "dsh-llm", "dsh-session-projection",
  "dsh-skill", "dsh-system-prompt", "dsh-home-paths", "dsh-typert-protocol", "dsh-client-locale",
];
for (const name of DSH_PACKAGES) {
  const id = "@deepseek-ai/" + name;
  try {
    const { root, version } = sdkInstalled(id);
    check(id + " = " + version, version === expected, version === expected ? undefined : "版本不匹配，预期 " + expected + "（" + root + "）");
  } catch (error) {
    check(id + " 安装可读（传入 SDK 显式存在）", false, (error && error.message) || String(error));
  }
}

// ── 2. 真实导出：模块必须从传入 SDK 的显式包根解析并成功 import，且 CoHub 需要的运行时符号存在 ──
console.log("== 2. 运行时导出校验（从传入 SDK 解析，拒绝父目录回退）==");
const requireFromSdk = createRequire(join(sdkDir, "__cohub_compat__.cjs"));
const realpathOf = (path) => { try { return realpathSync(path); } catch { return undefined; } };
// 合法 SDK symlink/junction：显式位置与解析结果 realpath 相同即认可。
const samePath = (a, b) => {
  const ra = realpathOf(a);
  const rb = realpathOf(b);
  return ra !== undefined && rb !== undefined && (process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb);
};
function packageRootOf(file, name) {
  let dir = dirname(file);
  for (;;) {
    try {
      if (readJson(join(dir, "package.json")).name === name) return dir;
    } catch { /* 不是包清单，继续向上 */ }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
// symbols 为 CoHub 源码实际引用的运行时导出；空数组 = 只要求子路径可解析可加载
// （dsh-tools/pipeline 的 NativeToolRegistry 在 CoHub 中按存在性降级使用，不是硬依赖）。
const CONTRACTS = [
  ["@deepseek-ai/dsh-app-boot", ["evaluatePluginCompatibility", "getDshRuntimeVersion"]],
  ["@deepseek-ai/dsh-tools", ["defineTool"]],
  ["@deepseek-ai/dsh-tools/pipeline", []],
  ["@deepseek-ai/dsh-subagent", ["default", "SubagentRuntime"]],
  ["@deepseek-ai/dsh-llm", ["createUserMessage"]],
  ["@deepseek-ai/dsh-session-projection", ["default", "SessionProjectionRegistry"]],
  ["@deepseek-ai/dsh-system-prompt", ["default", "SystemPrompt"]],
  ["@deepseek-ai/dsh-skill", ["isSkillName"]],
  ["@deepseek-ai/dsh-home-paths", ["dshHomePath"]],
  ["@deepseek-ai/dsh-typert-protocol", ["Remote", "RemoteError", "TypertRemoteService", "principalOf"]],
  ["@deepseek-ai/cordis", ["Context"]],
  ["@deepseek-ai/schemastery", ["default"]],
];
const loaded = {};
for (const name of [...new Set(CONTRACTS.map(([spec]) => packageNameOf(spec)))]) {
  try {
    const { root, version } = sdkInstalled(name);
    check(name + "@" + version + " 显式存在于传入 SDK (" + root + ")", existsSync(join(root, "package.json")));
  } catch (error) {
    check(name + " 显式存在于传入 SDK", false, (error && error.message) || String(error));
  }
}
for (const [spec, symbols] of CONTRACTS) {
  const name = packageNameOf(spec);
  const declared = installed.get(name);
  if (!declared || !existsSync(join(declared.root, "package.json"))) {
    check(spec + " 可解析并加载", false, "传入 SDK 缺少显式包 " + name + "，拒绝从祖先 node_modules 回退解析");
    continue;
  }
  try {
    const file = requireFromSdk.resolve(spec);
    const resolvedRoot = packageRootOf(file, name);
    const fromSdk = resolvedRoot !== undefined && samePath(resolvedRoot, declared.root);
    if (!check(spec + " 解析来源为传入 SDK 的 " + name, fromSdk,
      fromSdk ? undefined : "实际解析 " + (resolvedRoot ?? file) + "，预期 SDK 内 " + declared.root + "（拒绝父目录/外部回退）")) continue;
    const mod = await import(pathToFileURL(file).href);
    loaded[spec] = mod;
    const missing = symbols.filter((s) => mod[s] === undefined || mod[s] === null);
    check(spec + (symbols.length ? " 导出完整 [" + symbols.join(", ") + "]" : " 子路径可加载"), missing.length === 0,
      missing.length ? "缺少导出: " + missing.join(", ") + "（" + file + "）" : undefined);
  } catch (error) {
    check(spec + " 可解析并加载", false, (error && error.message) || String(error));
  }
}

// ── 2b. 预设引用校验：预设（及运行时生成的团队预设源）提到的每个 @deepseek-ai/dsh-* 插件包都必须在 SDK 显式安装 ──
// 仅校验插件兼容版本还不够：DSH 0.3.0-rc.3 移除了 workflow / Ralph 系列包，旧 preset 仍引用它们时
// 会在挂载时留下 never started 行，导致整个 preset 加载失败。
console.log("== 2b. 预设引用插件显式存在校验 ==");
function collectFiles(path, out = []) {
  const entries = readdirSync(path, { withFileTypes: true });
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) collectFiles(child, out);
    else if (entry.isFile()) out.push(child);
  }
  return out;
}
// 只扫描真正声明插件的行：presets 下的 YAML 里 `name:` 行（SKILL.md 等文档
// 会举例引用可选 provider 包，不能当成预设依赖）与 team-presets.ts 的插件字面量。
const teamPresetsSource = join(packagesDir, "dsh-cohub", "src", "team-presets.ts");
const presetReferenceFiles = [
  ...collectFiles(join(packagesDir, "dsh-cohub", "presets")).filter((file) => /\.ya?ml$/i.test(file)),
  teamPresetsSource,
];
const presetReferences = new Map();
for (const file of presetReferenceFiles) {
  const text = readFileSync(file, "utf8");
  const pattern = file === teamPresetsSource
    ? /\bname:\s*["']?(@deepseek-ai\/dsh-[a-z0-9-]+)["']?/g
    : /^[ \t]*(?:-[ \t]+)?name:[ \t]*['"]?(@deepseek-ai\/dsh-[a-z0-9-]+)['"]?[ \t]*(?:#.*)?\r?$/gm;
  for (const match of text.matchAll(pattern)) {
    if (!presetReferences.has(match[1])) presetReferences.set(match[1], file);
  }
}
check("预设与团队预设源包含可校验的 DSH 插件引用", presetReferences.size > 0);
for (const [name, file] of [...presetReferences].sort(([a], [b]) => a.localeCompare(b))) {
  try {
    const pkg = sdkInstalled(name);
    check("预设引用的 " + name + " 显式存在于 SDK（" + file + "）", existsSync(join(pkg.root, "package.json")),
      existsSync(join(pkg.root, "package.json")) ? undefined : "SDK 内缺少该包；请从预设移除已退役引用或升级 CoHub");
  } catch (error) {
    check("预设引用的 " + name + " 显式存在于 SDK（" + file + "）", false,
      ((error && error.message) || String(error)) + "；请从预设移除已退役引用");
  }
}

// ── 3. 宿主兼容：engines.dsh 由传入 SDK 的 app-boot 校验，直接 peer 由 npm semver 默认 prerelease 语义独立校验 ──
console.log("== 3. app-boot 宿主兼容校验 ==");
const appBoot = loaded["@deepseek-ai/dsh-app-boot"];
if (!appBoot) {
  check("app-boot 可用于宿主兼容检查", false, "模块未能加载，无法校验 manifest");
} else {
  let runtime = expected;
  try {
    runtime = appBoot.getDshRuntimeVersion();
    check("app-boot 报告的运行版本 = " + runtime, runtime === expected, runtime === expected ? undefined : "预期 " + expected);
  } catch (error) {
    check("app-boot getDshRuntimeVersion()", false, (error && error.message) || String(error));
  }
  const canEvaluate = typeof appBoot.evaluatePluginCompatibility === "function";
  check("app-boot 提供 evaluatePluginCompatibility", canEvaluate, canEvaluate ? undefined : "该 SDK 未导出插件的宿主兼容判定函数");
  for (const dir of ["dsh-cohub", "dsh-cohub-office"]) {
    const manifestPath = join(packagesDir, dir, "package.json");
    let manifest;
    try {
      manifest = readJson(manifestPath);
    } catch (error) {
      check(dir + " manifest 可读", false, (error && error.message) || String(error));
      continue;
    }
    if (!check(dir + " manifest 可读 (" + manifest.name + "@" + manifest.version + ")", typeof manifest.name === "string" && typeof manifest.version === "string")) continue;
    if (!canEvaluate) {
      check(dir + " 宿主兼容检查", false, "SDK 未导出 evaluatePluginCompatibility");
      continue;
    }
    // 3a. engines.dsh 单独判定（SDK 自有的 engines 语义，预发布参与范围；exemptions 固定为空）
    try {
      const issue = appBoot.evaluatePluginCompatibility(manifest, {}, expected);
      check(dir + " engines.dsh 兼容 DSH " + expected, issue === undefined,
        issue === undefined ? undefined : "不满足: " + JSON.stringify(issue.requirements) + "；需更新 " + manifestPath + " 的 engines.dsh 或换用兼容的插件版本");
    } catch (error) {
      check(dir + " engines.dsh 兼容检查", false, (error && error.message) || String(error));
    }
    // 3b. 所有直接 peer（含 optional peer）逐条独立判定：直接用 npm semver.satisfies 的默认语义校验该条范围，
    // 不开启 includePrerelease，不把 peer 伪装成 engines.dsh；实际版本来自 SDK 显式安装清单（已核对包名）。
    const peers = manifest.peerDependencies && typeof manifest.peerDependencies === "object" && !Array.isArray(manifest.peerDependencies)
      ? Object.entries(manifest.peerDependencies) : [];
    if (peers.length === 0) check(dir + " 声明直接 peerDependencies", false, manifestPath + " 未声明任何直接 peer");
    for (const [peer, range] of peers) {
      const label = dir + " peer " + peer + " 满足 " + JSON.stringify(range);
      if (typeof range !== "string") { check(label, false, "peer 范围必须是字符串"); continue; }
      let actual;
      try {
        actual = sdkInstalled(peer).version;
      } catch (error) {
        check(label, false, "读取 SDK 实际安装版本失败: " + ((error && error.message) || String(error)));
        continue;
      }
      try {
        const ok = semver.satisfies(actual, range);
        check(label + "（实际 " + actual + "）", ok,
          ok ? undefined : "npm semver.satisfies 默认 prerelease 语义判定不满足（实际 " + actual + "）；范围需显式允许该版本");
      } catch (error) {
        check(label, false, (error && error.message) || String(error));
      }
    }
  }
}

console.log("== 汇总: " + passed + " 通过, " + failed + " 失败 ==");
if (failed > 0) {
  console.error("FAIL: DSH " + expected + " 兼容性门禁未通过（不是 SKIP）");
  process.exit(1);
}
console.log("PASS: CoHub 与 DSH " + expected + " 兼容（SDK " + sdkDir + "）");
