#!/usr/bin/env node
/**
 * CoHub Graphify MCP 注册 helper（安装器后置步骤，独立可复用）。
 *
 * 真实通道（Codex CLI 0.172.0 实测，2026-11-29）：把 `cohub-graphify` 注册成**用户级标准 MCP**，
 * 命令是 `node <已安装插件根>/mcp/graphify_server.mjs`，**不设 cwd**、**不设静态 workspace**。
 * 会话启动时宿主以项目根为 cwd 拉起子进程，服务器据此得到 `source=startup-cwd` 的正确工程根
 * （两个不同项目各自解析出各自的根，已实测）。
 *
 * 为什么不设 cwd / 不设静态 workspace：
 *  - 静态 workspace 会把所有会话钉死在一个工程；cwd 继承才能让每个会话自然对应当前项目。
 *  - 插件内置 `.mcp.json` 在本机 0.172.0 的 exec 会话里未被加载（实测 `mcp_server_count=0`），
 *    且它用 `cwd:"."` + 相对 args，cwd 会落到插件缓存目录，服务器会 fail closed。
 *    所以本机验证通道统一走这条注册，并且刻意用**同名** `cohub-graphify`：只有一份有效条目，
 *    不会为了「怕内置通道没加载」而开两条都会建图的 server（那会给同一工程开出两份首建）。
 *    插件 `.mcp.json` 声明保留给未来客户端；即便将来被加载，那条 entry 的 cwd 落在插件缓存，
 *    仍会被 `isPluginCachePath` 判为「非用户工程」而 fail closed，不会双建索引。
 *
 * 幂等 / 归属（不误删用户自定义）：
 *  - 尚未注册 → `mcp add`；
 *  - 已注册且指向当前版本的同一 server、无 cwd → `skip`，一条命令都不发；
 *  - 已注册但仍指向**旧版本**插件目录（args 里是本插件的 `graphify_server.mjs`）→ 判为本包自有，
 *    先 `mcp remove` 再 `mcp add`，把绝对路径更新到当前版本（也纠正残留的 `cwd`）；
 *  - 已存在同名但不像本 server（命令不是 node，或 args 里没有 `graphify_server.mjs`）→ 判为用户自定义，
 *    **拒绝覆盖**并非零退出，只给诊断；
 *  - 其它 MCP 条目（含 `cohub-council`）一律不动。
 *
 * 用法：
 *   node scripts/install-graphify-mcp.mjs            # 注册 / 更新（`npm run install:local` 已自动调用）
 *   node scripts/install-graphify-mcp.mjs --check    # 只诊断，不写配置
 *   node scripts/install-graphify-mcp.mjs --plugin-root <已装插件根> --codex-home <CODEX_HOME>
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export const SERVER_NAME = "cohub-graphify";
export const PLUGIN_NAME = "oh-my-codex-cohub";
export const SERVER_ENTRY = "graphify_server.mjs";
export const CORE_ENTRY = "graphify-core.mjs";
export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 安装器可识别的失败：一律带可执行的下一步，不谎称已安装。 */
export class GraphifyInstallError extends Error {
  constructor(message) {
    super(message);
    this.name = "GraphifyInstallError";
  }
}

export function readPackageMeta(root = packageRoot) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return { name: pkg.name, version: pkg.version };
}

/** CODEX_HOME 优先（与官方 CLI 一致），缺省 `~/.codex`。 */
export function resolveCodexHome(env = process.env) {
  const raw = typeof env.CODEX_HOME === "string" ? env.CODEX_HOME.trim() : "";
  return raw.length > 0 ? resolve(raw) : join(homedir(), ".codex");
}

const lower = (value) => String(value ?? "").toLowerCase();

/**
 * CoHub 配置文件候选（与 server 读取顺序一致）：
 * `$COHUB_CONFIG` → `<CODEX_HOME>/oh-my-codex-cohub/config.json` → `~/.config/oh-my-codex-cohub/config.json`。
 *
 * 为什么要显式转发：Codex 拉起 MCP 子进程时环境是裁剪过的（实测：把 config.json 放 `$CODEX_HOME/oh-my-codex-cohub/`
 * 也不会被 server 读到），所以注册时用 `--env COHUB_CONFIG=<绝对路径>` 把**配置文件位置**交给 server。
 * 这不是 workspace 设置：工程根仍由会话 cwd 决定，每个项目各自继承。
 */
export function resolveCohubConfigPath(options = {}) {
  const codexHome = options.codexHome ?? resolveCodexHome();
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const candidates = [];
  if (typeof env.COHUB_CONFIG === "string" && env.COHUB_CONFIG.trim().length > 0) candidates.push(env.COHUB_CONFIG.trim());
  candidates.push(join(codexHome, "oh-my-codex-cohub", "config.json"));
  candidates.push(join(home, ".config", "oh-my-codex-cohub", "config.json"));
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return undefined;
}

/** expectedEnv 里期望但现有条目缺失/不同的键（用于幂等判定）。 */
function envDiff(actual, expected) {
  const want = expected ?? {};
  const have = actual && typeof actual === "object" ? actual : {};
  return Object.keys(want).filter((key) => have[key] !== want[key]);
}


/** 两个路径指向同一文件（realpath 可用时按 realpath 比，Windows 不区分大小写）。 */
export function samePath(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const norm = (value) => {
    try {
      return realpathSync.native(value);
    } catch {
      return resolve(value);
    }
  };
  return lower(norm(left)) === lower(norm(right));
}

function isInside(root, target) {
  const rel = resolve(target).toLowerCase();
  const base = resolve(root).toLowerCase().replace(/[\\/]+$/, "") + sep;
  return rel.startsWith(base);
}

/** 校验一个候选安装目录是不是「当前版本的完整插件缓存」。 */
export function verifyInstalledPlugin(root, expectedVersion) {
  if (!existsSync(root) || !statSync(root).isDirectory()) return { ok: false, reason: "目录不存在：" + root };
  const manifestPath = join(root, ".codex-plugin", "plugin.json");
  if (!existsSync(manifestPath)) return { ok: false, reason: "缺少插件清单：" + manifestPath };
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    return { ok: false, reason: "清单不可解析：" + manifestPath + "（" + error.message + "）" };
  }
  if (manifest.name !== PLUGIN_NAME) return { ok: false, reason: "清单插件名不是 " + PLUGIN_NAME + "：" + String(manifest.name) };
  if (manifest.version !== expectedVersion) {
    return { ok: false, reason: "清单版本 " + String(manifest.version) + " ≠ 当前包版本 " + expectedVersion, version: manifest.version };
  }
  const server = join(root, "mcp", SERVER_ENTRY);
  if (!existsSync(server)) return { ok: false, reason: "缺少 MCP 入口：" + server };
  const core = join(root, "mcp", CORE_ENTRY);
  if (!existsSync(core)) return { ok: false, reason: "缺少自包含核心：" + core };
  let real;
  try {
    real = realpathSync.native(root);
  } catch (error) {
    return { ok: false, reason: "realpath 失败：" + root + "（" + error.message + "）" };
  }
  return { ok: true, root: real, version: manifest.version, serverPath: join(real, "mcp", SERVER_ENTRY) };
}

/**
 * 定位**实际安装缓存**里的本版本插件根。
 *
 * 官方布局（0.172.0 实测）：`<CODEX_HOME>/plugins/cache/<marketplace>/<plugin>/<version>/`，
 * 例如 `.../plugins/cache/cohub/oh-my-codex-cohub/1.7.0/`。目录名来自插件清单版本，但这里
 * **以清单版本为准**（并额外校验 MCP 入口与核心都存在），不硬编码任何用户绝对路径。
 */
export function findInstalledPluginRoot(options = {}) {
  const codexHome = options.codexHome ?? resolveCodexHome();
  const expectedVersion = options.version ?? readPackageMeta().version;
  const cacheRoot = options.cacheRoot ?? join(codexHome, "plugins", "cache");
  const pluginName = options.pluginName ?? PLUGIN_NAME;
  const rejected = [];
  if (!existsSync(cacheRoot)) {
    return {
      ok: false, codexHome, cacheRoot, expectedVersion, rejected,
      reason: "未找到插件安装缓存目录：" + cacheRoot
        + "。请先运行 `codex plugin marketplace add <仓库根>` 与 `codex plugin add " + pluginName + "@cohub`"
        + "（或 `npm run install:local`，它会先装插件再注册本 MCP）。",
    };
  }
  const candidates = [];
  for (const marketplace of readdirSync(cacheRoot, { withFileTypes: true })) {
    if (!marketplace.isDirectory()) continue;
    const owner = join(cacheRoot, marketplace.name, pluginName);
    if (!existsSync(owner)) continue;
    for (const entry of readdirSync(owner, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const root = join(owner, entry.name);
      const verified = verifyInstalledPlugin(root, expectedVersion);
      if (!verified.ok) {
        rejected.push({ path: root, reason: verified.reason });
        continue;
      }
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(verified.serverPath).mtimeMs;
      } catch {
        /* 排序仅为择新 */
      }
      candidates.push({ ...verified, dirName: entry.name, marketplace: marketplace.name, mtimeMs });
    }
  }
  if (candidates.length === 0) {
    const seen = rejected.length > 0
      ? "发现但不可用的缓存：" + rejected.map((item) => item.path + "（" + item.reason + "）").join("；")
      : "缓存目录下没有 " + pluginName + " 的任何版本目录";
    return {
      ok: false, codexHome, cacheRoot, expectedVersion, rejected,
      reason: "没有找到版本 " + expectedVersion + " 的已安装插件根（" + cacheRoot + "）：" + seen
        + "。请重新运行 `npm run install:local`（或 `codex plugin add " + pluginName + "@cohub`）把 "
        + expectedVersion + " 写入安装缓存；本次不会注册指向源码/TEMP 目录的服务器。",
    };
  }
  candidates.sort((left, right) => {
    const exact = (item) => (item.dirName === expectedVersion ? 0 : 1);
    return exact(left) - exact(right) || right.mtimeMs - left.mtimeMs;
  });
  const chosen = candidates[0];
  return { ok: true, codexHome, cacheRoot, expectedVersion, rejected, candidates, ...chosen };
}

/** `codex mcp get --json` 的条目 → 归一形态（真实 CLI 与测试注入共用）。 */
export function describeExisting(entry) {
  if (!entry || typeof entry !== "object") return undefined;
  const transport = entry.transport && typeof entry.transport === "object" ? entry.transport : entry;
  const args = Array.isArray(transport.args) ? transport.args.map(String) : [];
  return {
    type: typeof transport.type === "string" ? transport.type : "stdio",
    command: typeof transport.command === "string" ? transport.command : undefined,
    args,
    cwd: typeof transport.cwd === "string" && transport.cwd.length > 0 ? transport.cwd : undefined,
    env: transport.env && typeof transport.env === "object" && !Array.isArray(transport.env) ? transport.env : undefined,
    envVars: Array.isArray(transport.env_vars) ? transport.env_vars : [],
  };
}

/**
 * 与平台无关的文件名：POSIX 主机上必须也能识别 Windows 反斜杠路径。
 *
 * 用 `node:path` 的 `basename` 直接比会在 Linux 上把 `C:\...\graphify_server.mjs`
 * 当成一整个文件名（反斜杠不是 POSIX 分隔符），于是本插件自己的条目被误判成
 * 用户自定义配置而 refuse（Linux CI 实测）。这里先统一分隔符再取 basename。
 */
function baseNameOf(value) {
  const text = String(value ?? "");
  return basename(text.includes("\\") ? text.replaceAll("\\", "/") : text);
}

/**
 * 与平台无关的「绝对路径」判定：POSIX 主机上也要认 Windows 盘符路径。
 *
 * 只判 `isAbsolute` 时，Linux 上 `C:\...\graphify_server.mjs` 被当作相对路径，
 * planRegistration 会把它误判成「插件声明的相对 args」而走 add（Linux CI 实证：
 * `'add' !== 'skip'`）。两套语义任一成立即视为绝对路径，不改变各自平台上的原判定。
 */
function isAbsolutePathOf(value) {
  const text = String(value ?? "");
  if (text.length === 0) return false;
  return isAbsolute(text) || win32.isAbsolute(text);
}

/** 是不是本插件的 Graphify server（命令 node + args 里有 graphify_server.mjs）。 */
export function isOwnGraphifyServer(existing) {
  const described = describeExisting(existing);
  if (!described || described.type !== "stdio") return false;
  if (lower(baseNameOf(described.command)) !== "node" && lower(baseNameOf(described.command)) !== "node.exe") return false;
  return described.args.some((arg) => lower(baseNameOf(arg)) === lower(SERVER_ENTRY));
}

/**
 * 决定动作：add / readd / skip / refuse（refuse = 用户自定义同名条目，绝不覆盖）。
 *
 * 注意 `codex mcp get --json` 是**合并视图**：用户级 `[mcp_servers.*]` 与插件 `.mcp.json` 声明同名时，
 * 0.172.0 实测返回的是**用户级那条**；用户级不存在时返回插件声明那条（相对 args `./mcp/graphify_server.mjs`
 * + cwd 被绝对化到安装缓存、tool_timeout_sec 来自插件声明）。后者不是用户配置，不能 `remove`（也删不掉），
 * 只需补一条用户级标准注册——同名的用户级条目优先。
 */
export function planRegistration({ existing, serverPath, cacheRoot, expectedEnv }) {
  const target = resolve(serverPath);
  if (!existing) return { action: "add", reason: "尚未注册 Graphify MCP" };
  const described = describeExisting(existing);
  if (!isOwnGraphifyServer(existing)) {
    return {
      action: "refuse",
      reason: "已存在同名 MCP `" + SERVER_NAME + "`，但它不是本插件的 Graphify server（command="
        + String(described.command) + " args=" + JSON.stringify(described.args)
        + "）。判定为用户自定义配置，保持不动；如需本插件通道，请与用户确认后改名或先自行移除该条目。",
    };
  }
  const ownArg = described.args.find((arg) => lower(baseNameOf(arg)) === lower(SERVER_ENTRY));
  const cwdInCache = described.cwd !== undefined && typeof cacheRoot === "string" && isInside(cacheRoot, described.cwd);
  if (!isAbsolutePathOf(ownArg) || cwdInCache) {
    return {
      action: "add",
      reason: "CLI 当前视图里的同名条目来自**插件声明**（args=" + String(ownArg)
        + (described.cwd === undefined ? "" : "，cwd=" + described.cwd)
        + "）：exec 会话不加载它，且该 cwd 落在安装缓存会被 fail closed。补一条用户级标准注册（同名用户级优先，不会双开）。",
    };
  }
  const sameTarget = samePath(ownArg, target);
  const missingEnv = envDiff(described.env, expectedEnv);
  if (sameTarget && described.cwd === undefined && missingEnv.length === 0) {
    return { action: "skip", reason: "已注册且指向当前版本：" + target };
  }
  const parts = [];
  if (!sameTarget) parts.push("已注册旧版本绝对路径 " + String(ownArg) + "，更新为当前版本：" + target);
  if (described.cwd !== undefined) parts.push("残留 cwd=" + described.cwd + "（会覆盖项目根）");
  if (missingEnv.length > 0) {
    parts.push("env 未转发 " + missingEnv.join(",") + "（Codex 的 MCP 子进程环境被裁剪，需显式传配置路径）");
  }
  return { action: "readd", reason: "已注册同一 server，但" + parts.join("；") };
}

/** 解析可能夹带宿主噪音的 JSON 输出（powershell 包装会多打前缀行）。 */
export function parseJsonLoose(text) {
  if (typeof text !== "string") return undefined;
  const start = text.search(/[[{]/);
  if (start < 0) return undefined;
  try {
    return JSON.parse(text.slice(start));
  } catch {
    return undefined;
  }
}

/** Codex CLI 调用形态：Windows 上 `codex` 是 .cmd/.ps1 shim，经 powershell 调用（与安装器一致）。 */
export function codexInvocation(args) {
  if (process.platform !== "win32") return { command: "codex", args };
  const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
  return {
    command: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-Command", `& codex ${args.map(quote).join(" ")}; exit $LASTEXITCODE`],
  };
}

export function defaultRunner(args, options = {}) {
  const invocation = codexInvocation(args);
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: options.cwd ?? packageRoot,
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** 读现有条目：无该名字返回 undefined；其它失败抛明确诊断（不把读失败当「没装」）。 */
export function readExistingServer(run) {
  const result = run(["mcp", "get", SERVER_NAME, "--json"], { capture: true });
  if (result.status === 0) {
    const parsed = parseJsonLoose(result.stdout);
    if (!parsed) {
      throw new GraphifyInstallError("`codex mcp get " + SERVER_NAME + " --json` 输出不可解析，无法安全判断现有配置（拒绝盲目覆盖）："
        + (result.stdout || "").trim().slice(0, 300));
    }
    return parsed;
  }
  const combined = (result.stderr || "") + (result.stdout || "");
  if (/No MCP server named/i.test(combined)) return undefined;
  throw new GraphifyInstallError("读取现有 MCP 配置失败（退出码 " + result.status + "）：" + combined.trim().slice(0, 300)
    + "。请确认 `codex mcp list` 可用后再重试，本次未修改任何配置。");
}

/**
 * 注册 / 更新 / 只检查。
 *
 * @param {object} [options]
 * @param {Function} [options.run] 注入 CLI 执行器（测试用；默认 spawnSync）
 * @param {string} [options.codexHome] 覆盖 CODEX_HOME（测试用）
 * @param {string} [options.pluginRoot] 显式指定已安装插件根（必须位于 <CODEX_HOME>/plugins/cache 下）
 * @param {string} [options.version] 期望版本（缺省读本包 package.json）
 * @param {boolean} [options.check] 只诊断不写
 * @param {Function} [options.logger] 日志出口
 */
export function installGraphifyMcp(options = {}) {
  const log = options.logger ?? ((line) => console.log(line));
  const run = options.run ?? defaultRunner;
  const meta = readPackageMeta();
  const expectedVersion = options.version ?? meta.version;
  const codexHome = options.codexHome ?? resolveCodexHome();
  const cacheRoot = join(codexHome, "plugins", "cache");
  const env = options.env ?? process.env;
  const configPath = resolveCohubConfigPath({ codexHome, env, home: options.home });
  const expectedEnv = configPath === undefined ? {} : { COHUB_CONFIG: configPath };

  let located;
  if (options.pluginRoot !== undefined) {
    const explicit = resolve(options.pluginRoot);
    if (isAbsolute(explicit) === false) {
      throw new GraphifyInstallError("--plugin-root 必须是绝对路径：" + options.pluginRoot);
    }
    if (!isInside(cacheRoot, explicit)) {
      throw new GraphifyInstallError("拒绝注册指向非安装缓存的服务器：" + explicit
        + " 不在 " + cacheRoot + " 下。请让 Codex 先把插件装进缓存（`codex plugin add " + PLUGIN_NAME
        + "@cohub`），或省略 --plugin-root 让脚本自行定位。");
    }
    const verified = verifyInstalledPlugin(explicit, expectedVersion);
    if (!verified.ok) {
      throw new GraphifyInstallError("指定的插件根不可用：" + verified.reason);
    }
    located = { ok: true, codexHome, cacheRoot, expectedVersion, rejected: [], candidates: [verified], ...verified };
  } else {
    located = findInstalledPluginRoot({ codexHome, version: expectedVersion, cacheRoot });
  }
  if (!located.ok) throw new GraphifyInstallError(located.reason);

  const serverPath = located.serverPath;
  const existing = readExistingServer(run);
  const plan = planRegistration({ existing, serverPath, cacheRoot, expectedEnv });

  log("[graphify] CODEX_HOME=" + codexHome);
  log("[graphify] 已装插件根=" + located.root + "（清单版本 " + expectedVersion + "，server=" + serverPath + "）");
  log("[graphify] 配置转发=" + (configPath === undefined
    ? "无 CoHub 配置文件（graphify.cli 缺省走 PATH 里的 graphify）"
    : "COHUB_CONFIG=" + configPath));

  if (plan.action === "refuse") throw new GraphifyInstallError(plan.reason);
  if (plan.action === "skip") {
    log("[graphify] " + plan.reason + " —— 无需变更（幂等）。新会话直接可用。");
    return { action: "skip", codexHome, pluginRoot: located.root, serverPath, reason: plan.reason };
  }
  if (options.check) {
    log("[graphify] 需要动作：" + plan.action + "（" + plan.reason + "）；--check 模式未写入配置。");
    return { action: plan.action, dryRun: true, codexHome, pluginRoot: located.root, serverPath, reason: plan.reason };
  }

  if (plan.action === "readd") {
    const removed = run(["mcp", "remove", SERVER_NAME]);
    if (removed.status !== 0) {
      throw new GraphifyInstallError("移除旧的本插件 MCP 条目失败（退出码 " + removed.status + "）："
        + ((removed.stderr || removed.stdout || "").trim().slice(0, 300)) + "。配置未更新。");
    }
    log("[graphify] 已移除旧的自有条目（" + SERVER_NAME + "），准备按当前版本重加。");
  }

  const addArgs = ["mcp", "add", SERVER_NAME];
  for (const [key, value] of Object.entries(expectedEnv)) addArgs.push("--env", key + "=" + value);
  addArgs.push("--", "node", serverPath);
  const added = run(addArgs);
  if (added.status !== 0) {
    throw new GraphifyInstallError("`codex mcp add " + SERVER_NAME + "` 失败（退出码 " + added.status + "）："
      + ((added.stderr || added.stdout || "").trim().slice(0, 300))
      + "。常见原因：CODEX_HOME 不可写（沙箱只读 / TEMP 目录被 LowIL 拒绝）、config.toml 被占用。"
      + "本次未注册成功，请不要当作已可用。");
  }

  const verified = readExistingServer(run);
  if (!verified) {
    throw new GraphifyInstallError("`codex mcp add` 返回成功，但复核时读不到 " + SERVER_NAME
      + "（配置可能未落盘）。请检查 " + join(codexHome, "config.toml") + " 是否可写，不要当作已可用。");
  }
  const described = describeExisting(verified);
  const actual = described?.args.find((arg) => lower(baseNameOf(arg)) === lower(SERVER_ENTRY));
  const envMissing = envDiff(described?.env, expectedEnv);
  if (!samePath(actual, serverPath) || described?.cwd !== undefined || envMissing.length > 0) {
    throw new GraphifyInstallError("注册后复核失败：期望 node " + serverPath + "、无 cwd、env 含 "
      + JSON.stringify(expectedEnv) + "，实际 " + JSON.stringify(described) + "。配置未达预期，不要当作已可用。");
  }
  log("[graphify] 已注册标准 MCP " + SERVER_NAME + " → node " + serverPath);
  log("[graphify] 不设 cwd、不设静态 workspace：每个会话继承当前项目根（source=startup-cwd）。新会话生效。");
  return { action: plan.action === "readd" ? "readd" : "add", codexHome, pluginRoot: located.root, serverPath, reason: plan.reason };
}

function parseArgs(argv) {
  const out = { check: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check") out.check = true;
    else if (arg === "--plugin-root") out.pluginRoot = argv[++index];
    else if (arg === "--codex-home") out.codexHome = argv[++index];
    else if (arg === "--help" || arg === "-h") out.help = true;
    else throw new GraphifyInstallError("未知参数：" + arg + "（支持 --check / --plugin-root <dir> / --codex-home <dir>）");
  }
  return out;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log("用法：node scripts/install-graphify-mcp.mjs [--check] [--plugin-root <已装插件根>] [--codex-home <CODEX_HOME>]");
    } else {
      installGraphifyMcp(options);
    }
  } catch (error) {
    console.error("[graphify] " + (error instanceof GraphifyInstallError ? error.message : "注册失败：" + (error?.stack || error)));
    process.exit(1);
  }
}
