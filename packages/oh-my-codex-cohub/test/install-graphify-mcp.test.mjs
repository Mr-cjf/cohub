/**
 * 安装器 Graphify MCP 注册 helper 的单测（不调用真实 codex：注入 run）。
 *
 * 断言的是**真实 CLI 语义**（2026-11-29 隔离 CODEX_HOME 实测）：
 *  - `codex mcp get <name> --json` 无该条目时退出码 1、输出含 `No MCP server named`；
 *  - `codex mcp add <name> -- node <abs>` 写 `<CODEX_HOME>/config.toml` 的 `[mcp_servers.<name>]`；
 *  - 安装缓存在 `<CODEX_HOME>/plugins/cache/<marketplace>/<plugin>/<version>/`。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  GraphifyInstallError,
  findInstalledPluginRoot,
  installGraphifyMcp,
  isOwnGraphifyServer,
  planRegistration,
  resolveCodexHome,
  samePath,
} from "../scripts/install-graphify-mcp.mjs";

const packageRoot = resolve(fileURLToPath(import.meta.url), "../..");
/** 版本从包清单读，避免测试写死版本号（升级时不需要改测试）。 */
const VERSION = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version;

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(label) {
  const dir = mkdtempSync(join(tmpdir(), "cohub-install-" + label + "-"));
  tempDirs.push(dir);
  return dir;
}

/** 造一个符合 Codex 缓存布局的已装插件副本（含清单、MCP 入口、自包含核心）。 */
function fakeCache(codexHome, version, options = {}) {
  const root = join(codexHome, "plugins", "cache", options.marketplace ?? "cohub", "oh-my-codex-cohub", version);
  mkdirSync(join(root, ".codex-plugin"), { recursive: true });
  mkdirSync(join(root, "mcp"), { recursive: true });
  writeFileSync(join(root, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "oh-my-codex-cohub", version }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "oh-my-codex-cohub", version }));
  if (options.server !== false) {
    writeFileSync(join(root, "mcp", "graphify_server.mjs"), "// stub server\n");
    writeFileSync(join(root, "mcp", "graphify-core.mjs"), "// stub core\n");
  }
  return root;
}

/** 模拟 codex CLI：get / add / remove + 记录调用，其它命令一律记录并成功。 */
function fakeCodex(state) {
  return (args) => {
    state.calls.push(args);
    const [group, verb] = args;
    if (group !== "mcp") return { status: 0, stdout: "", stderr: "" };
    if (verb === "get") {
      if (!state.entry) {
        return { status: 1, stdout: "", stderr: "Error: No MCP server named '" + args[2] + "' found." };
      }
      return { status: 0, stdout: JSON.stringify(state.entry), stderr: "" };
    }
    if (verb === "remove") {
      if (!state.entry) return { status: 0, stdout: "No MCP server named '" + args[2] + "' found.", stderr: "" };
      state.entry = undefined;
      return { status: 0, stdout: "Removed global MCP server '" + args[2] + "'.", stderr: "" };
    }
    if (verb === "add") {
      const split = args.indexOf("--");
      const command = args[split + 1];
      const commandArgs = args.slice(split + 2);
      const envPairs = {};
      for (let index = 0; index < split; index += 1) {
        if (args[index] !== "--env") continue;
        const raw = String(args[index + 1]);
        const eq = raw.indexOf("=");
        envPairs[raw.slice(0, eq)] = raw.slice(eq + 1);
      }
      state.entry = {
        name: args[2],
        enabled: true,
        transport: {
          type: "stdio", command, args: commandArgs, env: Object.keys(envPairs).length > 0 ? envPairs : null,
          env_vars: [], cwd: null,
        },
      };
      state.mutations.push({ verb, name: args[2], command, args: commandArgs, env: envPairs });
      return { status: 0, stdout: "Added global MCP server '" + args[2] + "'.", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
}

function newState() {
  return { entry: undefined, calls: [], mutations: [] };
}

const silent = () => {};

test("resolveCodexHome 尊重 CODEX_HOME，缺省 ~/.codex", () => {
  assert.equal(resolveCodexHome({ CODEX_HOME: "C:\\Users\\x\\cdx-probe" }), resolve("C:\\Users\\x\\cdx-probe"));
  assert.match(resolveCodexHome({}), /\.codex$/);
});

test("findInstalledPluginRoot：按清单版本选中缓存版本，忽略版本不符与缺 server 的目录", () => {
  const codexHome = tempDir("find");
  const old = fakeCache(codexHome, "1.7.0");
  const current = fakeCache(codexHome, VERSION);
  const broken = join(codexHome, "plugins", "cache", "cohub", "oh-my-codex-cohub", VERSION + "-broken");
  mkdirSync(join(broken, ".codex-plugin"), { recursive: true });
  writeFileSync(join(broken, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "oh-my-codex-cohub", version: VERSION }));
  const located = findInstalledPluginRoot({ codexHome, version: VERSION });
  assert.equal(located.ok, true, located.reason);
  assert.ok(samePath(located.root, current), "必须选中当前版本：" + located.root);
  assert.equal(located.version, VERSION);
  assert.ok(located.rejected.some((item) => samePath(item.path, old)), "旧版本要被记录为不可用候选");
  assert.ok(located.rejected.some((item) => samePath(item.path, broken)), "缺 server 的目录要被拒绝");
});

test("findInstalledPluginRoot：缓存里没有当前版本时给出明确诊断，不猜路径", () => {
  const codexHome = tempDir("missing");
  fakeCache(codexHome, "1.7.0");
  const located = findInstalledPluginRoot({ codexHome, version: VERSION });
  assert.equal(located.ok, false);
  assert.match(located.reason, new RegExp("没有找到版本 " + VERSION.replaceAll(".", "\\.")));
  assert.match(located.reason, /1\.7\.0/);
  assert.match(located.reason, /install:local/);
});

test("planRegistration：未注册→add，指向当前版本且无 cwd→skip，旧绝对路径→readd", () => {
  const target = "C:\\Users\\x\\.codex\\plugins\\cache\\cohub\\oh-my-codex-cohub\\1.8.0\\mcp\\graphify_server.mjs";
  assert.equal(planRegistration({ existing: undefined, serverPath: target }).action, "add");
  const same = { transport: { type: "stdio", command: "node", args: [target], cwd: null } };
  assert.equal(planRegistration({ existing: same, serverPath: target }).action, "skip");
  const stale = {
    transport: { type: "stdio", command: "node", args: [target.replace("1.8.0", "1.7.0")], cwd: null },
  };
  const plan = planRegistration({ existing: stale, serverPath: target });
  assert.equal(plan.action, "readd");
  assert.match(plan.reason, /旧版本绝对路径/);
  const withCwd = { transport: { type: "stdio", command: "node", args: [target], cwd: "." } };
  const cwdPlan = planRegistration({ existing: withCwd, serverPath: target });
  assert.equal(cwdPlan.action, "readd");
  assert.match(cwdPlan.reason, /cwd/);
});

test("planRegistration：同名但用户自定义的条目一律 refuse（不误删）", () => {
  const target = "C:\\c\\graphify_server.mjs";
  for (const entry of [
    { transport: { type: "stdio", command: "python", args: ["C:\\x\\graphify_server.mjs"] } },
    { transport: { type: "stdio", command: "node", args: ["C:\\x\\other-server.mjs"] } },
    { transport: { type: "http", command: "node", args: ["C:\\x\\graphify_server.mjs"] } },
  ]) {
    const plan = planRegistration({ existing: entry, serverPath: target });
    assert.equal(plan.action, "refuse", JSON.stringify(entry));
    assert.match(plan.reason, /用户自定义/);
    assert.equal(isOwnGraphifyServer(entry), false);
  }
  assert.equal(isOwnGraphifyServer({ transport: { type: "stdio", command: "node.exe", args: [target] } }), true);
});

test("插件声明形态（相对 args + cwd 在缓存）判为 add，不发 remove（那是插件声明，不是用户配置）", () => {
  const cacheRoot = join("C:", "Users", "x", ".codex", "plugins", "cache");
  const target = "C:\\Users\\x\\.codex\\plugins\\cache\\cohub\\oh-my-codex-cohub\\1.8.0\\mcp\\graphify_server.mjs";
  const declared = {
    transport: {
      type: "stdio", command: "node", args: ["./mcp/graphify_server.mjs"], env_vars: [],
      cwd: "C:\\Users\\x\\.codex\\plugins\\cache\\cohub\\oh-my-codex-cohub\\1.8.0\\.",
    },
  };
  const plan = planRegistration({ existing: declared, serverPath: target, cacheRoot });
  assert.equal(plan.action, "add", plan.reason);
  assert.match(plan.reason, /插件声明/);
  // 无 cacheRoot 时仍按「相对 args 不是用户配置」处理。
  assert.equal(planRegistration({ existing: declared, serverPath: target }).action, "add");
});

test("真实安装缓存：首次注册 → 重复调用幂等 → 只发一次 add，且不设 cwd", () => {
  const codexHome = tempDir("idem");
  const root = fakeCache(codexHome, VERSION);
  const state = newState();
  const run = fakeCodex(state);
  const first = installGraphifyMcp({ run, codexHome, version: VERSION, logger: silent, env: {}, home: codexHome });
  assert.equal(first.action, "add");
  assert.equal(state.mutations.length, 1);
  assert.equal(state.mutations[0].command, "node");
  assert.ok(samePath(state.mutations[0].args[0], join(root, "mcp", "graphify_server.mjs")));
  assert.equal(state.entry.transport.cwd, null, "不得设置 cwd（会话要继承项目根）");
  assert.deepEqual(state.entry.transport.env, null, "没有配置时不设任何 env");
  assert.equal(state.entry.transport.env_vars.length, 0, "不得设置静态 workspace 环境");

  const second = installGraphifyMcp({ run, codexHome, version: VERSION, logger: silent, env: {}, home: codexHome });
  assert.equal(second.action, "skip");
  assert.equal(state.mutations.length, 1, "幂等：第二次不得再 add");
});

test("配置存在时用 --env 转发 COHUB_CONFIG（只转配置路径，不设 workspace）", () => {
  const codexHome = tempDir("env");
  fakeCache(codexHome, VERSION);
  const cfgDir = join(codexHome, "oh-my-codex-cohub");
  mkdirSync(cfgDir, { recursive: true });
  const cfgPath = join(cfgDir, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ graphify: { enabled: true } }));
  const state = newState();
  const first = installGraphifyMcp({ run: fakeCodex(state), codexHome, version: VERSION, logger: silent, env: {}, home: codexHome });
  assert.equal(first.action, "add");
  assert.equal(state.mutations[0].env.COHUB_CONFIG, cfgPath, "必须转发配置文件绝对路径");
  assert.equal(state.mutations[0].env.COHUB_GRAPHIFY_WORKSPACE, undefined, "不得设静态 workspace");
  // env 变化（换配置路径）→ 重新注册，而不是误判已就绪
  const moved = join(codexHome, "moved-config.json");
  writeFileSync(moved, JSON.stringify({ graphify: { enabled: true } }));
  const plan = planRegistration({ existing: state.entry, serverPath: join(join(codexHome, "plugins", "cache", "cohub", "oh-my-codex-cohub", VERSION), "mcp", "graphify_server.mjs"), expectedEnv: { COHUB_CONFIG: moved } });
  assert.equal(plan.action, "readd");
  assert.match(plan.reason, /env/);
});

test("真实安装缓存：已有旧版本绝对路径时重加指向新版本，且只动本插件的条目", () => {
  const codexHome = tempDir("upgrade");
  const oldRoot = fakeCache(codexHome, "1.7.0");
  const newRoot = fakeCache(codexHome, VERSION);
  const state = newState();
  state.entry = {
    name: "cohub-graphify",
    transport: { type: "stdio", command: "node", args: [join(oldRoot, "mcp", "graphify_server.mjs")], env_vars: [], cwd: null },
  };
  const run = fakeCodex(state);
  const result = installGraphifyMcp({ run, codexHome, version: VERSION, logger: silent });
  assert.equal(result.action, "readd");
  assert.ok(samePath(state.entry.transport.args[0], join(newRoot, "mcp", "graphify_server.mjs")));
  const removed = state.calls.filter((args) => args[1] === "remove");
  assert.equal(removed.length, 1);
  assert.deepEqual(removed[0].slice(0, 3), ["mcp", "remove", "cohub-graphify"], "只移除自有同名条目");
});

test("用户自定义同名条目：抛明确诊断，一个 remove/add 都不发", () => {
  const codexHome = tempDir("foreign");
  fakeCache(codexHome, VERSION);
  const state = newState();
  state.entry = { name: "cohub-graphify", transport: { type: "stdio", command: "python", args: ["C:\\my\\own.mjs"] } };
  const run = fakeCodex(state);
  assert.throws(() => installGraphifyMcp({ run, codexHome, version: VERSION, logger: silent, env: {}, home: codexHome }), (error) => {
    assert.ok(error instanceof GraphifyInstallError);
    assert.match(error.message, /用户自定义/);
    return true;
  });
  assert.equal(state.mutations.length, 0, "不得覆盖用户配置");
  assert.equal(state.calls.filter((args) => args[1] === "remove").length, 0, "不得移除用户配置");
});

test("缓存缺当前版本 / 指定源码目录：失败必须可诊断，且不注册", () => {
  const codexHome = tempDir("diag");
  fakeCache(codexHome, "1.7.0");
  const state = newState();
  const run = fakeCodex(state);
  assert.throws(() => installGraphifyMcp({ run, codexHome, version: VERSION, logger: silent }), (error) => {
    assert.match(error.message, /没有找到版本/);
    return true;
  });
  assert.equal(state.mutations.length, 0);

  const otherHome = tempDir("diag2");
  const cacheRoot = fakeCache(otherHome, VERSION);
  const sourceDir = tempDir("srconly");
  const state2 = newState();
  assert.throws(
    () => installGraphifyMcp({ run: fakeCodex(state2), codexHome: otherHome, version: VERSION, pluginRoot: sourceDir, logger: silent }),
    (error) => {
      assert.match(error.message, /拒绝注册指向非安装缓存的服务器/);
      return true;
    },
  );
  assert.equal(state2.mutations.length, 0);
  assert.ok(cacheRoot.length > 0);
});

test("--check 只诊断不写；add 失败时报未注册成功", () => {
  const codexHome = tempDir("check");
  fakeCache(codexHome, VERSION);
  const state = newState();
  const result = installGraphifyMcp({ run: fakeCodex(state), codexHome, version: VERSION, check: true, logger: silent });
  assert.equal(result.dryRun, true);
  assert.equal(state.mutations.length, 0, "--check 不得写入");

  const failing = (args) => (args[1] === "add" ? { status: 1, stdout: "", stderr: "Permission denied" } : { status: 1, stdout: "", stderr: "Error: No MCP server named 'cohub-graphify' found." });
  assert.throws(() => installGraphifyMcp({ run: failing, codexHome, version: VERSION, logger: silent }), (error) => {
    assert.match(error.message, /失败/);
    assert.match(error.message, /未注册成功/);
    return true;
  });
});

test("helper 不硬编码用户绝对路径：只从 CODEX_HOME 派生缓存路径", () => {
  const source = String(process.env.COHUB_TEST_SOURCE ?? "");
  assert.equal(source, "");
  const codexHome = tempDir("derive");
  const located = findInstalledPluginRoot({ codexHome, version: VERSION });
  assert.equal(located.ok, false);
  assert.ok(located.cacheRoot.startsWith(codexHome));
  assert.ok(located.reason.includes(located.cacheRoot));
  assert.ok(packageRoot.length > 0);
});
