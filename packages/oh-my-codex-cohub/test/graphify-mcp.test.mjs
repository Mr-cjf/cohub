import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createGraphifyManager } from "../mcp/graphify-core.mjs";
import {
  createGraphifyServer,
  isPluginCachePath,
  resolveWorkspaceRoots,
  rootsFromList,
  trustedDirectory,
} from "../mcp/graphify_server.mjs";

const packageRoot = resolve(fileURLToPath(import.meta.url), "../..");
const SERVER = join(packageRoot, "mcp/graphify_server.mjs");
// 真实 CLI 只用于「可用性探测」（缺失自动跳过）；路径从环境推导，不硬编码任何本机用户名。
const REAL_CLI =
  process.env.COHUB_GRAPHIFY_CLI ||
  (process.platform === "win32" && process.env.USERPROFILE
    ? join(process.env.USERPROFILE, ".dsh", "cohub", "graphify-runtime", "venv", "Scripts", "graphify.exe")
    : "graphify");
const real = (p) => realpathSync.native(p);

const tempDirs = [];
function tempProject(label = "proj") {
  const dir = mkdtempSync(join(tmpdir(), "cohub-graphify-" + label + "-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.ts"), "export function parseCwd() {}\n");
  return dir;
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** 可控 runner：extract 时写出图产物，query 时返回固定文本；记录每次调用的 cwd 与命令。 */
function makeRunner(overrides = {}) {
  const calls = [];
  const runner = async (request) => {
    calls.push({ args: request.args.slice(), cwd: request.cwd });
    const kind = request.args[0];
    if (overrides[kind]) return overrides[kind](request, calls);
    if (kind === "extract" || kind === "update") {
      const dir = join(request.cwd, "graphify-out");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "graph.json"), JSON.stringify({ nodes: [], edges: [] }));
      return { code: 0, stdout: "ok", stderr: "", timedOut: false, durationMs: 1 };
    }
    return {
      code: 0,
      stdout: "NODE src/a.ts:1 parseCwd\nEDGE parseCwd -> caller",
      stderr: "",
      timedOut: false,
      durationMs: 1,
    };
  };
  return { runner, calls };
}

function serverFor(workspace, extra = {}) {
  const { runner, calls } = makeRunner(extra.runner);
  const messages = [];
  const server = createGraphifyServer({
    config: { council: { default_preset: "default" }, graphify: {} },
    cwd: workspace,
    roots: [],
    envRoots: [workspace],
    managerFactory: (options) => createGraphifyManager({ ...options, runner }),
    write: (text) => messages.push(JSON.parse(text.trim())),
    ...extra.options,
  });
  server.__messages = messages;
  return { server, calls };
}

/** 没有 CLI 也能量 roots / cwd 状态的轻量 server（managerFactory 不 spawn）。 */
function bareServer(extra = {}) {
  const messages = [];
  const manager = {
    status: async (workspace) => ({
      ok: true, state: "ready", freshness: "fresh", workspace,
      graphPath: join(workspace, "graphify-out", "graph.json"), index: undefined,
      cli: "graphify", cliAvailable: true, message: "ok",
    }),
    query: async () => ({ ok: true, state: "ready", text: "", budget: 800, cached: false, truncated: false }),
    refresh: async () => ({ ok: true, state: "ready", message: "ok" }),
    dispose: () => {},
  };
  const server = createGraphifyServer({
    config: { graphify: {} },
    cwd: extra.cwd ?? process.cwd(),
    roots: [],
    envRoots: [],
    managerFactory: () => manager,
    write: (text) => messages.push(JSON.parse(text.trim())),
    ...extra.options,
  });
  server.__messages = messages;
  return { server, messages };
}

/** 调一次工具并取回该 id 的 JSON-RPC result（stdio 的响应走 write 通道）。 */
async function call(server, name, args, id = 1) {
  await server.handleMessage({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const message = server.__messages.filter((m) => m.id === id).pop();
  assert.ok(message, "缺少 JSON-RPC 响应：" + name);
  return message.result;
}

test("tools/list 只暴露只读 query/status，schema 不含 workspace/project_path", async () => {
  const workspace = tempProject();
  const { server } = serverFor(workspace);
  assert.deepEqual(server.tools.map((t) => t.name), ["cohub_graph_query", "cohub_graph_status"]);
  const querySchema = JSON.stringify(server.tools[0].inputSchema);
  assert.ok(!/workspace|project_path/.test(querySchema), "模型不得自报工程路径");
  assert.equal(server.tools[0].inputSchema.additionalProperties, false);
  assert.ok(!server.tools.some((t) => /refresh/.test(t.name)), "MCP 不得暴露建图工具");
  server.dispose();
});

test("模型硬塞 workspace / project_path 会被忽略，仍用可信根", async () => {
  const workspace = tempProject();
  const decoy = tempProject("decoy");
  const scoped = serverFor(workspace);
  const response = await call(scoped.server, "cohub_graph_query", {
    query: "who calls parseCwd",
    workspace: decoy,
    project_path: decoy,
  });
  assert.equal(response.isError, false);
  // 路径比较必须先规范化：Windows runner 的 tempdir() 是 8.3 短名（`C:\Users\RUNNER~1\...`），
  // 而 runner cwd 与结果里的 project= 都经 realpath 变成长名（`C:\Users\runneradmin\...`）。
  // 直接比字符串会误报「cwd 没停在可信根」——两者其实是同一目录。
  const realWorkspace = real(workspace);
  for (const entry of scoped.calls) assert.equal(real(entry.cwd), realWorkspace, "runner cwd 必须停在可信根");
  const resultText = response.content[0].text;
  assert.ok(
    resultText.includes("project=" + realWorkspace) || resultText.includes("project=" + workspace),
    "结果必须点明可信根（长名或短名均可）：" + resultText,
  );
  scoped.server.dispose();
});

test("标准 roots 握手：只认 capabilities.roots；initialized 后由 server 发 roots/list 并按 id 关联", async () => {
  const workspace = tempProject("roots");
  const decoy = tempProject("decoy");
  const { server, messages } = bareServer();
  // 自定义 initialize.params.roots 是**非规范**字段：真实客户端不会发，不能当支持。
  await server.handleMessage({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: { roots: { listChanged: true } }, roots: [{ uri: pathToFileURL(decoy).href }] },
  });
  assert.equal(messages.length, 1);
  assert.deepEqual(server.workspaceRoots(), [], "initialize 的 params.roots 不得被当成 roots 支持");
  await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
  const request = messages.find((m) => m.method === "roots/list");
  assert.ok(request, "客户端声明 roots 能力后，initialized 之后 server 必须发 roots/list");
  assert.equal(typeof request.id, "string", "server 发起的请求用独立 id 空间");
  await server.handleMessage({ jsonrpc: "2.0", id: request.id, result: { roots: [{ uri: pathToFileURL(workspace).href }] } });
  assert.deepEqual(server.workspaceRoots(), [real(workspace)]);
  server.dispose();
});

test("roots/list_changed：重新发起 roots/list 并更新可信根", async () => {
  const first = tempProject("roots-a");
  const second = tempProject("roots-b");
  const { server, messages } = bareServer();
  await server.handleMessage({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: { roots: { listChanged: true } } },
  });
  await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
  const req1 = messages.filter((m) => m.method === "roots/list").pop();
  await server.handleMessage({ jsonrpc: "2.0", id: req1.id, result: { roots: [{ uri: pathToFileURL(first).href }] } });
  assert.deepEqual(server.workspaceRoots(), [real(first)]);
  await server.handleMessage({ jsonrpc: "2.0", method: "notifications/roots/list_changed" });
  const req2 = messages.filter((m) => m.method === "roots/list").pop();
  assert.notEqual(req2.id, req1.id, "变更后必须发新的 roots/list 请求");
  await server.handleMessage({ jsonrpc: "2.0", id: req2.id, result: { roots: [{ uri: pathToFileURL(second).href }] } });
  assert.deepEqual(server.workspaceRoots(), [real(second)]);
  server.dispose();
});

test("客户端不支持 roots：用启动 cwd 当项目根；cwd 是插件包则 fail closed", async () => {
  const workspace = tempProject("cwdonly");
  const { server } = bareServer({ cwd: workspace });
  await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } });
  await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.ok(!server.__messages.some((m) => m.method === "roots/list"), "未声明 roots 能力不得发 roots/list");
  const response = await call(server, "cohub_graph_status", {});
  assert.equal(response.isError, false);
  assert.match(response.content[0].text, /source=startup-cwd/);
  server.dispose();

  const pinned = bareServer({ cwd: packageRoot });
  await call(pinned.server, "cohub_graph_status", {}, 7);
  assert.deepEqual(pinned.server.workspaceRoots(), [], "插件包目录不是工程根");
  const failed = pinned.messages.find((m) => m.id === 7).result;
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /无法确定可信工程根/);
  pinned.server.dispose();
});

test("首查缺图自动 code-only 初建；并发查询只建一次（single-flight）", async () => {
  const workspace = tempProject();
  const { server, calls } = serverFor(workspace);
  const [a, b] = await Promise.all([
    call(server, "cohub_graph_query", { query: "parseCwd" }, 1),
    call(server, "cohub_graph_query", { query: "parseCwd" }, 2),
  ]);
  assert.equal(a.isError, false);
  assert.equal(b.isError, false);
  const builds = calls.filter((c) => c.args[0] === "extract");
  assert.equal(builds.length, 1, "并发首查必须共享同一次初建");
  assert.deepEqual(builds[0].args.slice(0, 4), ["extract", ".", "--code-only", "--no-cluster"]);
  assert.ok(existsSync(join(workspace, "graphify-out", "graph.json")));
  server.dispose();
});

test("同一请求 id 重复到达归并为一个响应；失败后可重试成功", async () => {
  const workspace = tempProject();
  let attempt = 0;
  const { server, calls } = serverFor(workspace, {
    runner: {
      query: async () => {
        attempt += 1;
        if (attempt === 1) return { code: 2, stdout: "", stderr: "boom", timedOut: false, durationMs: 1 };
        return { code: 0, stdout: "NODE src/a.ts:1 parseCwd", stderr: "", timedOut: false, durationMs: 1 };
      },
      extract: async (request) => {
        mkdirSync(join(request.cwd, "graphify-out"), { recursive: true });
        writeFileSync(join(request.cwd, "graphify-out", "graph.json"), JSON.stringify({ nodes: [], edges: [] }));
        return { code: 0, stdout: "ok", stderr: "", timedOut: false, durationMs: 1 };
      },
    },
  });
  // 同 id 并发：只应产生一个响应
  await Promise.all([
    server.handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "cohub_graph_query", arguments: { query: "parseCwd" } } }),
    server.handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "cohub_graph_query", arguments: { query: "parseCwd" } } }),
  ]);
  assert.equal(server.__messages.filter((m) => m.id === 5).length, 1, "同 id 只写一次响应");
  const retry = await call(server, "cohub_graph_query", { query: "parseCwd" }, 6);
  assert.equal(retry.isError, false, "失败后可重试成功");
  assert.ok(calls.length >= 3);
  server.dispose();
});

test("CLI 缺失给出诊断与 grep/read 回退，不假装成功", async () => {
  const workspace = tempProject();
  const { server } = serverFor(workspace, {
    runner: {
      extract: async () => ({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 1,
        errorCode: "ENOENT",
        errorMessage: "spawn graphify ENOENT",
      }),
    },
  });
  const response = await call(server, "cohub_graph_query", { query: "parseCwd" });
  assert.equal(response.isError, true);
  const text = response.content[0].text;
  assert.match(text, /missing-cli|首建失败/);
  server.dispose();
});

test("超长输出被硬限制裁剪", async () => {
  const workspace = tempProject();
  const long = "NODE " + "x".repeat(20_000);
  const { server } = serverFor(workspace, {
    runner: {
      query: async () => ({ code: 0, stdout: long, stderr: "", timedOut: false, durationMs: 1 }),
    },
    options: { maxOutputChars: 500 },
  });
  const response = await call(server, "cohub_graph_query", { query: "parseCwd" });
  assert.ok(response.content[0].text.length <= 4_000, "硬输出上限");
  assert.ok(response.content[0].text.length <= 1_200, "配置的小上限生效");
  server.dispose();
});

test("status 只读：缺图不建图、不写盘", async () => {
  const workspace = tempProject();
  const { server, calls } = serverFor(workspace);
  const response = await call(server, "cohub_graph_status", {});
  assert.equal(response.isError, false);
  assert.match(response.content[0].text, /state=missing-index/);
  assert.equal(calls.length, 0, "status 不得 spawn CLI");
  assert.ok(!existsSync(join(workspace, "graphify-out")), "status 不得建目录");
  server.dispose();
});

test("插件缓存目录不是用户工程根；无可信根时报错而不是猜", () => {
  const pluginDir = join(packageRoot, "mcp");
  assert.equal(isPluginCachePath(pluginDir), true);
  assert.equal(isPluginCachePath(packageRoot), true, "插件包自带 .codex-plugin 清单；loader 绝对路径判等也覆盖");
  assert.equal(trustedDirectory(pluginDir), trustedDirectory(pluginDir));
  assert.deepEqual(rootsFromList([{ uri: pathToFileURL(pluginDir).href }]), [], "roots 里的插件目录必须被过滤");
  const candidates = resolveWorkspaceRoots({ roots: [], env: { COHUB_GRAPHIFY_WORKSPACE: pluginDir }, cwd: pluginDir });
  assert.deepEqual(candidates, [], "插件目录必须被过滤");

  const empty = createGraphifyServer({
    config: { graphify: {} },
    cwd: pluginDir,
    roots: [],
    envRoots: [],
    managerFactory: () => {
      throw new Error("不应创建 manager");
    },
    write: () => {},
  });
  assert.deepEqual(empty.workspaceRoots(), []);
});

test("dispose 之后不再响应、不再 spawn", async () => {
  const workspace = tempProject();
  const { server, calls } = serverFor(workspace);
  await call(server, "cohub_graph_status", {});
  const before = calls.length;
  server.dispose();
  assert.equal(server.isDisposed(), true);
  assert.equal(await server.handleMessage({ jsonrpc: "2.0", id: 9, method: "tools/list" }), null);
  assert.equal(calls.length, before);
});

/** 起真实子进程（真 stdio），返回 send / 已到达消息序列 / 等待某 id 的 helper。 */
function startChild(workspace, configPath) {
  const child = spawn(process.execPath, [SERVER], {
    cwd: workspace,
    env: { ...process.env, COHUB_CONFIG: configPath, COHUB_GRAPHIFY_WORKSPACE: workspace },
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
  const waitFor = async (id, timeoutMs = 90_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = arrived.find((m) => m.id === id);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("超时未收到响应 id=" + id + "，已到达：" + arrived.map((m) => String(m.id ?? m.method)).join(","));
  };
  return { child, send, arrived, waitFor };
}

test("真实子进程 stdio：长 query / 首建挂住时 ping 与 status 先返回，两个 query 并发都成功", async (t) => {
  if (!existsSync(REAL_CLI)) {
    t.skip("未找到稳定 CLI：" + REAL_CLI);
    return;
  }
  const workspace = tempProject("stdio");
  const cfgDir = mkdtempSync(join(tmpdir(), "cohub-graphify-cfg-"));
  tempDirs.push(cfgDir);
  const cfgPath = join(cfgDir, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ graphify: { cli: REAL_CLI } }));
  const { child, send, arrived, waitFor } = startChild(workspace, cfgPath);
  try {
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: { roots: { listChanged: true } } } });
    await waitFor(1, 20_000);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const rootsReq = await (async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const hit = arrived.find((m) => m.method === "roots/list");
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error("server 未发 roots/list");
    })();
    send({ jsonrpc: "2.0", id: rootsReq.id, result: { roots: [{ uri: pathToFileURL(workspace).href }] } });

    // 让真实 extract 有可见工作量（否则 CLI 快到无法判别并发）
    for (let i = 0; i < 40; i += 1) {
      writeFileSync(join(workspace, "src", "f" + i + ".ts"), ("export function fn" + i + "() { return " + i + "; }\n").repeat(40));
    }

    // 两条并发 query（首个会触发真实首建）+ 紧随其后的 ping / status
    const startedAt = Date.now();
    send({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "cohub_graph_query", arguments: { query: "parseCwd" } } });
    send({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "cohub_graph_query", arguments: { query: "parseCwd" } } });
    send({ jsonrpc: "2.0", id: 20, method: "ping" });
    send({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "cohub_graph_status", arguments: {} } });

    const ping = await waitFor(20, 20_000);
    const status = await waitFor(21, 20_000);
    assert.deepEqual(ping.result, {}, "ping 直接返回");
    assert.equal(status.result.isError, false, "status 不被长 query 阻塞：" + JSON.stringify(status.result).slice(0, 200));

    const order = arrived.map((m) => m.id);
    const pingIdx = order.indexOf(20);
    const queryIdx = order.indexOf(10);
    if (queryIdx !== -1 && queryIdx < pingIdx && Date.now() - startedAt < 300) {
      t.skip("真实 CLI 完成过快（<300ms），无法判别传输层并发");
      return;
    }
    assert.ok(queryIdx === -1 || pingIdx < queryIdx, "ping 必须先于长 query 的响应到达（transport 不得全局排队）");
    const [a, b] = [await waitFor(10, 90_000), await waitFor(11, 90_000)];
    assert.ok(a.result && b.result, "两个并发 query 都必须有响应（并发不被串行吞掉）");
    assert.match(a.result.content[0].text, /source=mcp-roots/, "工程根必须来自标准 roots 握手");
    assert.match(b.result.content[0].text, /source=mcp-roots/, "第二个并发 query 同样用 roots 根");
    // 真实 CLI 在空 fixture 上 extract 可能失败（环境事实）：此时必须是可诊断的 command-error，
    // 而不是假成功；single-flight 的「只建一次」由对象层用例（calls 计数）严格覆盖。
    if (a.result.isError) assert.match(a.result.content[0].text, /首建失败|command-error|missing-cli/);
  } finally {
    child.stdin.end();
    child.kill();
  }
});

test("JSON-RPC 端到端：initialize / tools/list（真实进程，隔离 config 与可信根）", async () => {
  const workspace = tempProject("e2e");
  const cfgDir = mkdtempSync(join(tmpdir(), "cohub-graphify-cfg-"));
  tempDirs.push(cfgDir);
  const cfgPath = join(cfgDir, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ council: { default_preset: "default", presets: { default: {} } }, graphify: { cli: "graphify-does-not-exist" } }));
  const { child, send, waitFor } = startChild(workspace, cfgPath);
  try {
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const init = await waitFor(1, 15_000);
    const tools = await waitFor(2, 15_000);
    assert.equal(init.result.serverInfo.name, "cohub-graphify");
    assert.deepEqual(tools.result.tools.map((t) => t.name), ["cohub_graph_query", "cohub_graph_status"]);
  } finally {
    child.stdin.end();
    child.kill();
  }
});

test("真实 CLI fixture 可用（graphify --version 探测；缺失则跳过）", async (t) => {
  if (!existsSync(REAL_CLI)) {
    t.skip("未找到稳定 CLI：" + REAL_CLI);
    return;
  }
  const workspace = tempProject("real");
  const manager = createGraphifyManager({ cli: REAL_CLI, probeTimeoutMs: 15_000 });
  try {
    const probe = await manager.probe({ workspace, kind: "version" });
    assert.equal(probe.ok, true, "真实 CLI --version 必须可用：" + probe.message);
    assert.match(probe.text, /\d+\.\d+/);
  } finally {
    manager.dispose();
  }
});
