/**
 * 真实 Codex 0.172.0 启动契约回归（证据来源：2026-11-29 隔离 CODEX_HOME 实测）。
 *
 * 实测事实（不要用模拟客户端“造”一个 roots 能力来冒充通过）：
 *  - `codex-mcp-client` 0.172.0 的 `initialize.params.capabilities` 只有
 *    `{ experimental: { "codex/auth-change": {} }, elicitation: { form, url } }`，**没有 `roots`**；
 *  - 服务器因此必须**不发** `roots/list`，并且仍要能靠启动 cwd 解析出当前项目根；
 *  - 子进程 cwd = 会话 workdir（项目根）；插件缓存目录（`plugins\cache\`）永远不是用户工程。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createGraphifyServer, isPluginCachePath } from "../mcp/graphify_server.mjs";

const packageRoot = resolve(fileURLToPath(import.meta.url), "../..");
const SERVER = join(packageRoot, "mcp/graphify_server.mjs");
const MCP_JSON = join(packageRoot, ".mcp.json");
// 真实 CLI 只用于「可用性探测」（缺失自动跳过）；路径从环境推导，不硬编码任何本机用户名。
const REAL_CLI =
  process.env.COHUB_GRAPHIFY_CLI ||
  (process.platform === "win32" && process.env.USERPROFILE
    ? join(process.env.USERPROFILE, ".dsh", "cohub", "graphify-runtime", "venv", "Scripts", "graphify.exe")
    : "graphify");
const native = (p) => realpathSync.native(p);

/** Codex 0.172.0 实测的 initialize capabilities（原样抄录，不是模拟理想客户端）。 */
const CODEX_0172_CAPABILITIES = {
  experimental: { "codex/auth-change": {} },
  elicitation: { form: {}, url: {} },
};

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** 非空 TS 工程（空 fixture 会让真实 graphify extract 以 exit 1 结束，不能用来断言“可用”）。 */
function tsProject(label) {
  const dir = mkdtempSync(join(tmpdir(), "cohub-codex-contract-" + label + "-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.ts"), "export function parseCwd() { return 1; }\nexport function caller() { return parseCwd(); }\n");
  for (let i = 0; i < 24; i += 1) {
    writeFileSync(join(dir, "src", "f" + i + ".ts"), ("export function fn" + i + "() { return " + i + "; }\n").repeat(20));
  }
  return dir;
}

/** 内联等价的句柄：用真实 server 对象，write 收集到数组（用来断言“有没有发 roots/list”）。 */
function inlineServer(workspace) {
  const messages = [];
  const server = createGraphifyServer({
    config: { graphify: {} },
    cwd: workspace,
    roots: [],
    envRoots: [],
    managerFactory: () => ({
      status: async (root) => ({
        ok: true, state: "ready", freshness: "fresh", workspace: root,
        graphPath: join(root, "graphify-out", "graph.json"), index: undefined,
        cli: "graphify", cliAvailable: true, message: "ok",
      }),
      query: async () => ({ ok: true, state: "ready", text: "", budget: 800, cached: false, truncated: false }),
      refresh: async () => ({ ok: true, state: "ready", message: "ok" }),
      dispose: () => {},
    }),
    write: (text) => messages.push(JSON.parse(text.trim())),
  });
  return { server, messages };
}

test("Codex 0.172.0 真实 capabilities（无 roots）：服务器不发 roots/list，仍按启动 cwd 解析工程根", async () => {
  const workspace = tsProject("noroots");
  const { server, messages } = inlineServer(workspace);
  try {
    await server.handleMessage({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: CODEX_0172_CAPABILITIES, clientInfo: { name: "codex-mcp-client", version: "0.172.0" } },
    });
    await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(messages.filter((m) => m.method === "roots/list").length, 0, "客户端未声明 roots 时不得发 roots/list");
    await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "cohub_graph_status", arguments: {} } });
    const status = messages.find((m) => m.id === 2);
    const text = status.result.content[0].text;
    assert.equal(status.result.isError, false, "有可信启动 cwd 时 status 必须成功：" + text.slice(0, 200));
    assert.match(text, new RegExp("project=" + native(workspace).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")));
    assert.match(text, /source=startup-cwd/);
  } finally {
    server.dispose();
  }
});

test("插件缓存目录永远不是用户工程：cwd 落在 plugins\\cache 时 fail closed 并点名宿主缺失", async () => {
  const fakeCache = join(tmpdir(), "cohub-codex-contract-cache", "plugins", "cache", "cohub", "oh-my-codex-cohub", "1.8.0");
  mkdirSync(fakeCache, { recursive: true });
  assert.equal(isPluginCachePath(fakeCache), true);
  const { server, messages } = inlineServer(fakeCache);
  try {
    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { capabilities: CODEX_0172_CAPABILITIES } });
    await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
    await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "cohub_graph_status", arguments: {} } });
    const status = messages.find((m) => m.id === 2);
    const text = status.result.content[0].text;
    assert.equal(status.result.isError, true, "插件目录必须 fail closed");
    assert.match(text, /无法确定可信工程根/);
    assert.match(text, /capabilities\.roots/, "错误信息要指名真实宿主缺失（0.172.0 无 roots 能力）");
    assert.match(text, /codex mcp add cohub-graphify/, "要给出已实测可用的注册方式");
  } finally {
    server.dispose();
  }
});

test(".mcp.json 契约：graphify 只读、无 workspace 参数、env 白名单保留 COHUB_GRAPHIFY_WORKSPACE", () => {
  const mcp = JSON.parse(readFileSync(MCP_JSON, "utf8"));
  const entry = mcp.mcpServers["cohub-graphify"];
  assert.ok(entry, "必须注册 cohub-graphify");
  assert.deepEqual(entry.args, ["./mcp/graphify_server.mjs"], "server 入口仍是包内相对路径");
  assert.ok(entry.env_vars.includes("COHUB_GRAPHIFY_WORKSPACE"), "所有者配置白名单必须保留工程根变量");
  assert.equal(entry.tool_timeout_sec, 600);
});

test("真实 graphify.exe：真实 server 进程在两个并发首查下都给出该项目根（非空 TS fixture）", async (t) => {
  if (!existsSync(REAL_CLI)) {
    t.skip("未找到稳定 CLI：" + REAL_CLI);
    return;
  }
  const workspace = tsProject("realcli");
  const cfgDir = mkdtempSync(join(tmpdir(), "cohub-codex-contract-cfg-"));
  tempDirs.push(cfgDir);
  const cfgPath = join(cfgDir, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ graphify: { cli: REAL_CLI } }));

  const child = spawn(process.execPath, [SERVER], {
    cwd: workspace,
    env: { ...process.env, COHUB_CONFIG: cfgPath, COHUB_GRAPHIFY_WORKSPACE: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const arrived = [];
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      try {
        arrived.push(JSON.parse(line));
      } catch {
        /* 忽略非 JSON 行 */
      }
    }
  });
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
  const waitFor = async (id, timeoutMs = 120_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = arrived.find((m) => m.id === id);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("超时未收到响应 id=" + id + "，已到达：" + arrived.map((m) => String(m.id ?? m.method)).join(","));
  };
  try {
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: CODEX_0172_CAPABILITIES } });
    await waitFor(1, 20_000);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "cohub_graph_query", arguments: { query: "parseCwd" } } });
    send({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "cohub_graph_query", arguments: { query: "parseCwd" } } });
    const [a, b] = [await waitFor(10), await waitFor(11)];
    for (const [label, res] of [["query#10", a], ["query#11", b]]) {
      const text = res.result.content[0].text;
      // 无论建图成功与否，工程根都必须来自启动 cwd（0.172.0 无 roots 通道）。
      assert.match(text, /source=startup-cwd/, label + " 工程根来自启动 cwd（0.172.0 无 roots）");
      assert.match(text, new RegExp("project=" + native(workspace).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")));
      if (res.result.isError) {
        // 本机环境事实：真实 `graphify extract` 可能因权限（mkdir graphify-out 被拒）或耗时不可用。
        // 必须是可诊断的失败（fail closed），绝不假成功。
        assert.match(text, /首建失败|command-error|exit \d|超时|timed out/, label + " 失败必须可诊断：" + text.slice(0, 200));
        t.diagnostic(label + " 真实图产物不可用（环境限制，如实上报）：" + text.slice(0, 200));
      } else {
        assert.equal(existsSync(join(workspace, "graphify-out", "graph.json")), true, "成功时图产物必须存在（两并发首查只建一次）");
      }
    }
  } finally {
    child.stdin.end();
    child.kill();
  }
});
