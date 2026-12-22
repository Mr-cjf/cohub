#!/usr/bin/env node
/**
 * CoHub Graphify MCP 服务器（零运行时依赖，仅 Node 内置模块）。
 *
 * 核心实现**不是**本文件：`mcp/graphify-core.mjs` 由 `npm run build:graphify`
 * 用 bun 从 `packages/dsh-cohub/src/graphify.ts` 打包生成（单一真源，无手改 TS 副本）。
 * 安装者只需要 Node ≥ 20：不需要 bun、不需要 monorepo 兄弟包、不需要 npm install。
 *
 * 暴露的工具（**只读**）：
 *  - cohub_graph_query(query, budget?)  查符号 / 引用 / 调用 / 影响范围（缺图自动本地 AST 初建一次）
 *  - cohub_graph_status()               只看索引状态，不建图、不查询
 *
 * 为什么没有 refresh 工具：Codex MCP 不提供可信的 agent 身份（同一次会话里主代理与子代理
 * 共用一套 MCP 工具），因此无法「按角色」只给写权限角色开建图。于是权限分层放在**进程边界**
 * 上：MCP 只读（query/status），维护动作交给有 shell 写权限的角色显式执行
 * `node scripts/graphify-refresh.mjs --refresh`（见 README「Graphify 权限差异」）。
 *
 * 可信 workspace（**不接受模型自报路径**），按 MCP 标准优先级：
 *  1. **标准 roots 握手**：`initialize` 只读客户端的 `capabilities.roots`（能力声明）；
 *     `notifications/initialized` 之后由**服务器**发 `roots/list` 请求，用服务器自己的
 *     请求 id 关联响应；`notifications/roots/list_changed` 到达时重新 `roots/list`。
 *     （不存在「客户端在 initialize.params.roots 里塞自定义字段」这条路径——那不是规范行为，
 *     真实客户端不会发，把它当支持等于自欺。）
 *  2. 环境变量 `COHUB_GRAPHIFY_WORKSPACE`（可信配置；可含多个，按 path.delimiter 分隔）；
 *  3. 宿主启动 cwd（`process.cwd()`）——**仅当它是用户工程而不是插件包本身**时可用。
 * 三条候选都必须：绝对路径 + 真实目录 + realpath 成功；并且**不能**落在插件安装缓存目录里
 * （`cwd:"."` 会把进程钉在插件包根，那不是用户项目根，命中即过滤）。参数里没有
 * workspace / project_path，模型即使硬塞也会被忽略（有测试覆盖）。全部不可用时 **fail closed**：
 * 明确报错并给出配置方式，绝不乱扫、绝不把插件目录当工程。
 *
 * 传输层并发（stdio）：
 *  - 每条入站消息**独立异步**分派：长 query / 首建挂住时 ping、status 与其他 query 立即返回，
 *    没有任何全局排队；
 *  - 同一请求 id 重复到达时**归并**为同一个在途任务，只写一次响应；
 *  - `initialize` 与 roots 通知属于控制状态，单独串行（只影响 roots 请求的发出顺序）；
 *  - 同工程首建仍由核心层 single-flight 协调（并发首查只建一次，失败可重试）。
 *
 * 配置读取顺序（与 council_server 一致，同一份 config.json）：
 *  1. $COHUB_CONFIG
 *  2. ~/.codex/oh-my-codex-cohub/config.json
 *  3. ~/.config/oh-my-codex-cohub/config.json
 * graphify 段：{ "enabled": true, "cli": "C:\\path\\to\\graphify.exe" }（cli 缺省 = PATH 里的 graphify）
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
import {
  MAX_OUTPUT_CHARS_DEFAULT,
  NATIVE_FALLBACK_HINT,
  clampBudget,
  clampOutput,
  createGraphifyManager,
} from "./graphify-core.mjs";

const SERVER_NAME = "cohub-graphify";
const PROTOCOL_VERSION = "2024-11-05";
const MAX_META_CHARS = 600;

const TOOLS = [
  {
    name: "cohub_graph_query",
    description:
      "查询 Graphify 代码图：符号定义、引用、调用关系、改动影响范围。只读；工程根由宿主可信配置决定（无 workspace 参数）。"
      + "首次查询若缺图会自动做一次本地 AST 初建（--code-only，无 LLM），同一工程并发查询共享这一次建图。"
      + "图旧 / 失败 / 无命中时改用 grep 与 read，不要等待重建。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "自然语言或符号名，例如 who calls parseCwd" },
        budget: { type: "number", description: "图遍历预算（节点/边，默认 800，上限 100000）" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "cohub_graph_status",
    description: "只读返回 Graphify 索引状态（图是否存在、大小、mtime、CLI 可用性）。不建图、不查询、不写盘。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

/* ---------------- 配置 ---------------- */

export function configCandidates() {
  const paths = [];
  if (process.env.COHUB_CONFIG) paths.push(process.env.COHUB_CONFIG);
  paths.push(join(homedir(), ".codex", "oh-my-codex-cohub", "config.json"));
  paths.push(join(homedir(), ".config", "oh-my-codex-cohub", "config.json"));
  return paths;
}

/** 读同一份 CoHub 配置（保留 council 段；本服务器只关心 graphify 段）。 */
export function loadConfig() {
  for (const path of configCandidates()) {
    if (!existsSync(path)) continue;
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      /* 尝试下一个候选 */
    }
  }
  return null;
}

/** 归一 graphify 配置：enabled 缺省 true（本服务器本身就是显式启用的 Graphify 通道），cli 去空白。 */
export function readGraphifyConfig(config) {
  const section = config?.graphify ?? {};
  const cli = typeof section.cli === "string" && section.cli.trim().length > 0 ? section.cli.trim() : undefined;
  return { enabled: section.enabled !== false, cli };
}

/* ---------------- 可信 workspace ---------------- */

const PLUGIN_CACHE_PATTERN = /[\\/]\.codex[\\/]plugins[\\/]|[\\/]plugins[\\/]cache[\\/]|[\\/]oh-my-codex-cohub[\\/](mcp|skills|scripts)([\\/]|$)/i;

/**
 * 插件包根：从 **loader 绝对路径**（`import.meta.url`，即 node 实际加载的本文件位置）反推，
 * 零猜测——不依赖任何环境变量，也不依赖启动 cwd。用于精确识别「Codex 用 `cwd:"."` 把
 * 进程钉在插件包根」这种情形：那时 cwd 不是用户工程，不能当工程根。
 */
export const PLUGIN_ROOT = (() => {
  try {
    return realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));
  } catch {
    return undefined;
  }
})();

/** 是插件自身/安装缓存目录吗（`cwd:"."` 会让 cwd 落到这里，它不是用户项目根）。 */
export function isPluginCachePath(path) {
  if (typeof path !== "string" || path.length === 0) return false;
  if (PLUGIN_CACHE_PATTERN.test(path)) return true;
  try {
    const real = realpathSync.native(path);
    // loader 绝对路径给出的插件根：启动 cwd 等于它就是插件包本身。
    if (PLUGIN_ROOT !== undefined && real === PLUGIN_ROOT) return true;
    // 插件包本身带 .codex-plugin 清单：任何指向插件包的路径都不是用户工程。
    return existsSync(join(real, ".codex-plugin", "plugin.json"));
  } catch {
    return false;
  }
}

/** 绝对 + 真目录 + realpath；任何失败返回 undefined。 */
export function trustedDirectory(value) {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const raw = value.trim();
  if (!isAbsolute(raw)) return undefined;
  try {
    if (!statSync(raw).isDirectory()) return undefined;
    return realpathSync.native(raw);
  } catch {
    return undefined;
  }
}

/**
 * 标准 `roots/list` 结果 → 可信目录列表。
 *
 * MCP 规范里 roots 每个条目是 `{ uri, name? }`，uri 为 `file://` URI（也可容忍裸路径）；
 * 过滤顺序：URI 可解析 → 绝对真实目录 → 不是插件安装缓存。
 */
export function rootsFromList(list) {
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const uri = typeof entry === "string" ? entry : entry?.uri;
    if (typeof uri !== "string" || uri.length === 0) continue;
    let path = uri;
    if (/^file:\/\//i.test(uri)) {
      try {
        path = fileURLToPath(uri);
      } catch {
        continue;
      }
    }
    const dir = trustedDirectory(path);
    if (dir && !isPluginCachePath(dir)) out.push({ root: dir, source: "mcp-roots" });
  }
  return out;
}

/**
 * 解析可信 workspace 候选（按优先级）：MCP roots → COHUB_GRAPHIFY_WORKSPACE → 启动 cwd。
 *
 * 模型自报的 project_path / workspace **不在**输入里：解析函数只接收这些宿主侧来源。
 * `roots` 必须是**标准 roots/list 握手**得到的目录（不是 initialize 自定义参数）。
 */
export function resolveWorkspaceRoots({ roots = [], env = process.env, cwd = process.cwd() } = {}) {
  const candidates = [];
  for (const entry of roots) {
    const dir = trustedDirectory(entry?.root ?? entry);
    if (dir && !isPluginCachePath(dir)) candidates.push({ root: dir, source: "mcp-roots" });
  }
  const fromEnv = typeof env.COHUB_GRAPHIFY_WORKSPACE === "string" ? env.COHUB_GRAPHIFY_WORKSPACE : "";
  for (const part of fromEnv.split(delimiter)) {
    const dir = trustedDirectory(part);
    if (dir && !isPluginCachePath(dir)) candidates.push({ root: dir, source: "config-env" });
  }
  if (cwd) {
    const dir = trustedDirectory(cwd);
    if (dir && !isPluginCachePath(dir)) candidates.push({ root: dir, source: "startup-cwd" });
  }
  const seen = new Set();
  return candidates.filter((entry) => (seen.has(entry.root) ? false : (seen.add(entry.root), true)));
}

/* ---------------- 渲染 ---------------- */

function renderStatus(payload) {
  const lines = [
    "[Graphify 状态] project=" + payload.workspace + " source=" + payload.source,
    "state=" + payload.state + " ok=" + String(payload.ok) + " freshness=" + payload.freshness,
  ];
  if (payload.index) {
    lines.push(
      "index=" + payload.graphPath + " size=" + payload.index.size
      + " mtime=" + new Date(payload.index.mtimeMs).toISOString() + " ageMs=" + payload.index.ageMs,
    );
  } else {
    lines.push("index=缺失（" + (payload.graphPath || "?") + "）");
  }
  lines.push("cli=" + payload.cli + " cliAvailable=" + payload.cliAvailable);
  lines.push(payload.message);
  if (payload.hint) lines.push("提示：" + payload.hint);
  return lines.slice(0, 40).join("\n");
}

function renderQuery(result, ctx) {
  const lines = [
    "[Graphify 查询] project=" + ctx.workspace + " source=" + ctx.source
      + " state=" + result.state + " budget=" + result.budget
      + " cached=" + String(result.cached) + " truncated=" + String(result.truncated)
      + (result.cliTruncated ? " cliTruncated=true" : ""),
  ];
  if (result.text) lines.push(result.text);
  if (result.message) lines.push("说明：" + result.message);
  if (result.hint) lines.push("提示：" + result.hint);
  const text = clampOutput(lines.join("\n"), Math.min(ctx.maxOutputChars, MAX_OUTPUT_CHARS_DEFAULT));
  return text.truncated ? text.text + "\n…[已按输出上限裁剪]" : text.text;
}

/* ---------------- 服务器 ---------------- */

/**
 * 创建可测试的 MCP 服务器实例。
 *
 * @param {object} options
 * @param {object} [options.config] 已加载的配置（缺省按候选路径读取）
 * @param {string[]} [options.envRoots] 覆盖 COHUB_GRAPHIFY_WORKSPACE 的候选根
 * @param {string} [options.cwd] 启动目录（缺省 process.cwd()）
 * @param {string[]} [options.roots] 预置的 MCP roots（等价于已完成一次 roots/list：测试注入用）
 * @param {Function} [options.managerFactory] 注入 manager 工厂（测试用可控 runner）
 * @param {(text: string) => void} [options.write] stdout 写入器
 */
export function createGraphifyServer(options = {}) {
  const config = options.config !== undefined ? options.config : loadConfig();
  const graphify = readGraphifyConfig(config);
  const cwd = options.cwd ?? process.cwd();
  const write = options.write ?? ((text) => process.stdout.write(text));
  const managerFactory = options.managerFactory ?? createGraphifyManager;
  const maxOutputChars = Number.isFinite(options.maxOutputChars) && options.maxOutputChars > 0
    ? Math.floor(options.maxOutputChars)
    : MAX_OUTPUT_CHARS_DEFAULT;
  const env = options.envRoots === undefined
    ? process.env
    : { ...process.env, COHUB_GRAPHIFY_WORKSPACE: options.envRoots.join(delimiter) };

  /** 标准 roots/list 得到的目录（唯一的 mcp-roots 来源）。 */
  let clientRoots = Array.isArray(options.roots) ? options.roots.slice() : [];
  let clientSupportsRoots = false;
  let manager;
  let disposed = false;

  // 服务器发起的请求：id → 说明（响应按 id 归并，绝不与客户端请求 id 空间混用）。
  const pendingRootRequests = new Map();
  let nextRootRequestId = 1;
  // 同一客户端请求 id 的在途任务（重复到达时归并，只写一次响应）。
  const inFlightById = new Map();
  // 控制面（initialize / roots 通知）单独串行；工具请求不经过这条链。
  let controlChain = Promise.resolve();

  const enqueueControl = (task) => {
    const run = controlChain.then(task, task);
    controlChain = run.then(() => undefined, () => undefined);
    return run;
  };

  const ensureManager = () => {
    if (manager !== undefined) return manager;
    manager = managerFactory({
      ...(graphify.cli === undefined ? {} : { cli: graphify.cli }),
      maxOutputChars,
      // 只做 AST（--code-only）+ 单 worker + 无 watch / 无 LLM 的默认值由核心提供。
    });
    return manager;
  };

  /** 当前可信候选（roots 变化后立即生效，不需重启进程）。 */
  const currentRoots = () => resolveWorkspaceRoots({ roots: clientRoots, env, cwd });

  /** 取该项目根：只认可信候选；一个都没有就报错（绝不用模型给的路径）。 */
  const pickWorkspace = () => {
    const candidates = currentRoots();
    if (candidates.length === 0) {
      return {
        error:
          "无法确定可信工程根（宿主侧缺失，非配置错误）：本仓库实测 Codex CLI 0.172.0 的 `initialize` 只带"
          + "{ experimental: codex/auth-change, elicitation }，**不含 capabilities.roots**，所以服务器按规范从不发 "
          + "`roots/list`；同时 COHUB_GRAPHIFY_WORKSPACE 未配置，且启动 cwd 是插件安装目录而不是用户工程根。"
          + "已实测可用（cwd 继承会话项目根，随项目自动切换）：把本 server 注册到宿主配置——"
          + "`codex mcp add cohub-graphify -- node <插件目录>/mcp/graphify_server.mjs`；"
          + "或显式设置 COHUB_GRAPHIFY_WORKSPACE=<工程绝对路径>。在此之前" + NATIVE_FALLBACK_HINT,
      };
    }
    return candidates[0];
  };

  const toolStatus = async () => {
    const picked = pickWorkspace();
    if (picked.error) return { content: [{ type: "text", text: picked.error }], isError: true };
    const status = await ensureManager().status(picked.root);
    return {
      content: [{ type: "text", text: renderStatus({ ...status, source: picked.source }) }],
      isError: false,
    };
  };

  const toolQuery = async (args) => {
    const query = typeof args?.query === "string" ? args.query.trim() : "";
    if (query.length === 0) {
      return { content: [{ type: "text", text: "错误：缺少 query 参数。" }], isError: true };
    }
    const picked = pickWorkspace();
    if (picked.error) return { content: [{ type: "text", text: picked.error }], isError: true };
    const m = ensureManager();
    const budget = clampBudget(args?.budget);
    const ctx = { workspace: picked.root, source: picked.source, maxOutputChars };

    let result = await m.query({ workspace: picked.root, query, budget });
    let note = "";
    // 缺图自动首建：用户已授权只读 query 触发**派生索引**创建（本地 AST，无 LLM，只写 graphify-out/）。
    // 并发查询在核心层是 single-flight（同 workspace 在途 refresh 合并），这里只等同一个 promise。
    if (result.state === "missing-index") {
      const refresh = await m.refresh({ workspace: picked.root, mode: "build" });
      if (refresh.ok) {
        note = "（本次查询缺图，已自动完成一次本地 AST 初建）";
        result = await m.query({ workspace: picked.root, query, budget });
      } else {
        return {
          content: [{
            type: "text",
            text: renderQuery(
              { ...result, ok: false, state: refresh.state, message: "缺图自动首建失败：" + refresh.message },
              ctx,
            ),
          }],
          isError: true,
        };
      }
    }
    const text = renderQuery(result, ctx) + (note ? "\n" + note : "");
    return { content: [{ type: "text", text }], isError: result.ok !== true };
  };

  const respond = (id, result) => write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  const respondError = (id, code, message) => write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");

  /** 服务器 → 客户端：标准 roots/list 请求（id 由服务器生成，响应按 id 关联）。 */
  function requestRoots() {
    const id = "srv-roots-" + nextRootRequestId++;
    pendingRootRequests.set(id, true);
    write(JSON.stringify({ jsonrpc: "2.0", id, method: "roots/list" }) + "\n");
    return id;
  }

  /** 应用 roots/list 结果：全不可信时清空（fail closed，由 env/cwd 兜底而不是乱猜）。 */
  function applyRoots(list) {
    clientRoots = rootsFromList(list).map((entry) => entry.root);
    return clientRoots;
  }

  /** 处理客户端对我们 roots/list 的响应；是别人的响应返回 false。 */
  function handleResponse(msg) {
    const key = String(msg.id);
    if (!pendingRootRequests.has(key)) return false;
    pendingRootRequests.delete(key);
    if (!msg.error) applyRoots(msg.result?.roots);
    return true;
  }

  /** 一条工具请求：独立异步执行，同 id 归并为一次响应。 */
  function runToolCall(msg) {
    const key = msg.id === undefined || msg.id === null ? undefined : String(msg.id);
    if (key !== undefined) {
      const existing = inFlightById.get(key);
      if (existing !== undefined) return existing;
    }
    const task = (async () => {
      const params = msg.params || {};
      const name = params.name;
      const args = params.arguments || {};
      try {
        if (graphify.enabled === false) {
          respond(msg.id, {
            content: [{ type: "text", text: "Graphify 未启用（config.graphify.enabled=false）。请改用 grep/read 定位代码。" }],
            isError: true,
          });
        } else if (name === "cohub_graph_status") respond(msg.id, await toolStatus());
        else if (name === "cohub_graph_query") respond(msg.id, await toolQuery(args));
        else respond(msg.id, { content: [{ type: "text", text: "未知工具：" + String(name) }], isError: true });
      } catch (error) {
        respond(msg.id, {
          content: [{ type: "text", text: String(error?.message || error) }],
          isError: true,
        });
      }
      return null;
    })();
    if (key !== undefined) {
      inFlightById.set(key, task);
      const cleanup = () => {
        if (inFlightById.get(key) === task) inFlightById.delete(key);
      };
      task.then(cleanup, cleanup);
    }
    return task;
  }

  /** 处理一条 JSON-RPC 消息；返回 null 表示无需响应（通知）。调用方**不必**等待上一条。 */
  async function handleMessage(msg) {
    if (disposed) return null;
    if (!msg || typeof msg !== "object") return null;
    if (typeof msg.method !== "string") {
      // 客户端对我们 roots/list 的响应（也可能是别的响应的迟到结果）。
      handleResponse(msg);
      return null;
    }
    const method = msg.method;
    if (method === "notifications/initialized" || method === "notifications/roots/list_changed") {
      // 标准流程：initialized 之后 server 才发 roots/list；list_changed 时重发。
      // 客户端没声明 roots 能力就**不发**（发了也是噪音，且不能假装它支持）。
      await enqueueControl(() => {
        if (clientSupportsRoots && !disposed) requestRoots();
        return null;
      });
      return null;
    }
    if (method === "initialize") {
      return enqueueControl(() => {
        const capabilities = msg.params?.capabilities ?? {};
        // 只认标准能力声明：capabilities.roots。**不读** params.roots 这类自定义字段。
        clientSupportsRoots = capabilities?.roots !== undefined && capabilities?.roots !== null;
        respond(msg.id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: readVersion() },
        });
        return null;
      });
    }
    if (method === "ping") {
      respond(msg.id, {});
      return null;
    }
    if (method === "tools/list") {
      respond(msg.id, { tools: TOOLS });
      return null;
    }
    if (method === "tools/call") return runToolCall(msg);
    respondError(msg.id, -32601, "未知方法：" + String(method));
    return null;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    try {
      manager?.dispose();
    } catch {
      /* 已释放 */
    }
    manager = undefined;
    clientRoots = [];
    pendingRootRequests.clear();
    inFlightById.clear();
  }

  return {
    name: SERVER_NAME,
    tools: TOOLS,
    handleMessage,
    dispose,
    isDisposed: () => disposed,
    workspaceRoots: () => currentRoots().map((entry) => entry.root),
    manager: () => manager,
  };
}

function readVersion() {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  } catch {
    return "0.0.0";
  }
}

/**
 * 作为主模块运行时：接 stdin 上的 JSON-RPC 行循环，退出时 dispose。
 *
 * **每条消息独立异步分派**，没有全局队列：长 query / 首建在跑的时候，ping、status、
 * 其他 query 照常立刻处理（这正是 stdio 传输层必须提供的并发语义）。
 */
export function startStdioServer(options = {}) {
  const server = createGraphifyServer(options);
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    void Promise.resolve()
      .then(() => server.handleMessage(msg))
      .catch(() => {});
  });
  const shutdown = () => {
    server.dispose();
    process.exit(0);
  };
  rl.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return server;
}

const invokedDirectly = process.argv[1] !== undefined
  && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) startStdioServer();
