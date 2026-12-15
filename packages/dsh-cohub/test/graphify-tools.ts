// Graphify 工具层（第二包）的行为测试：
//   默认关闭 / 权限矩阵（ro·rw·lead·未知）/ 直接 execute 也拦 / 同工程复用一 manager /
//   子目录与 worktree 隔离 / 输出预算 / 缺 CLI·缺索引的诊断与 grep 回退 / dispose / when 异常不炸。
// 全部注入 runner + 内存 stat + 假 ctx：不建真图、不 spawn graphify、不依赖本机安装情况。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import {
  GraphifyManager,
  type GraphifyRunner,
  type GraphifyRunnerRequest,
  type GraphifyRunnerResult,
  type GraphifyStatInfo,
} from "../src/graphify.ts";
import {
  GRAPH_QUERY_TOOL,
  GRAPH_REFRESH_TOOL,
  createProjectRootResolver,
  installGraphifyTools,
  isSubagentSession,
  readComposedPresetId,
  resolveGraphifyAccess,
  resolveTrustedCwd,
} from "../src/graphify-tools.ts";
import { TIER_TO_PRESET, TIER_TOOLS } from "../src/roles.ts";

let failures = 0;
function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => { console.log("ok   " + name); })
    .catch((error) => { failures += 1; console.error("FAIL " + name + "\n" + (error?.stack ?? error)); });
}

const pureResolve = (workspace: string): string => resolvePath(workspace);
const RO = TIER_TO_PRESET.ro;
const RO_NET = TIER_TO_PRESET["ro-net"];
const RW = TIER_TO_PRESET.rw;
const RW_SHELL = TIER_TO_PRESET["rw-shell"];
const CORDIS = TIER_TO_PRESET.cordis;
const graphPathOf = (workspace: string): string => resolvePath(workspace, "graphify-out", "graph.json");

/** 假插件上下文：记录注册、执行 effect、按名返回服务。 */
function makeCtx(services: Record<string, any>) {
  const registry = new Map<string, { def: any; options: any }>();
  const disposers: Array<() => void> = [];
  const ctx = {
    tools: {
      register(def: any, options?: any) {
        registry.set(def.name, { def, options });
        return () => registry.delete(def.name);
      },
    },
    effect(fn: () => any) {
      const disposer = fn();
      if (typeof disposer === "function") disposers.push(disposer);
      return disposer;
    },
    reflect: { get: (name: string) => services[name] },
    get: (name: string) => services[name],
    logger: { info() {}, warn() {} },
  };
  return { ctx, registry, disposeAll: () => { for (const d of disposers) d(); } };
}

/** 假调用方 agent：默认为子代理（origin=subagent, depth=1）。 */
function makeAgent(options: {
  cwd?: string;
  depth?: number;
  origin?: string;
  preset?: string;
  session?: any;
} = {}) {
  const session = options.session ?? {
    header: {
      id: "s1",
      origin: options.origin ?? "subagent",
      delegationDepth: options.depth ?? 1,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    },
  };
  const agent: any = { session, ctx: { id: "agent-ctx", preset: options.preset }, options: {} };
  Object.defineProperty(agent, "__preset", { value: options.preset ?? "", enumerable: false });
  return agent;
}

function res(partial: Partial<GraphifyRunnerResult> = {}): GraphifyRunnerResult {
  return { code: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1, ...partial };
}

/** 构造一套 manager + runner/stat 夹具（不建真图，也不碰文件系统）。 */
function makeRig(
  initialFiles: Record<string, GraphifyStatInfo> = {},
  hooks: { statFile?: (path: string) => Promise<GraphifyStatInfo | undefined> } = {},
) {
  const files = new Map<string, GraphifyStatInfo>(Object.entries(initialFiles));
  const calls: GraphifyRunnerRequest[] = [];
  let script: (request: GraphifyRunnerRequest) => GraphifyRunnerResult | Promise<GraphifyRunnerResult> =
    () => res({ stdout: "NODE foo -> src/a.ts" });
  const runner: GraphifyRunner = async (request) => {
    calls.push(request);
    return script(request);
  };
  const manager = new GraphifyManager({
    runner,
    statFile: hooks.statFile ?? (async (path: string) => files.get(path)),
    resolveWorkspace: pureResolve,
    now: () => 10_000,
  });
  return { files, calls, manager, setScript: (fn: typeof script) => { script = fn; } };
}

/** 组装 enabled=true 的工具层（默认注入确定的工程根）。 */
function install(options: {
  rig: ReturnType<typeof makeRig>;
  preset: string;
  cwd?: string;
  rootOf?: (cwd: string) => Promise<string | undefined>;
  enabled?: boolean;
  autoBuildWaitMs?: number;
}) {
  let preset = options.preset;
  const agent = makeAgent({ cwd: options.cwd ?? "/repo", preset });
  const services: Record<string, any> = {
    agentPresets: { composedPreset: () => preset },
    workingDirectory: { get: (session: any) => session?.header?.cwd },
  };
  const { ctx, registry, disposeAll } = makeCtx(services);
  const handle = installGraphifyTools(
    ctx,
    () => ({ enabled: options.enabled ?? true }),
    {
      manager: options.rig.manager,
      resolveCwd: () => options.cwd ?? "/repo",
      resolveProjectRoot: options.rootOf ?? (async (cwd: string) => cwd),
      ...(options.autoBuildWaitMs === undefined ? {} : { autoBuildWaitMs: options.autoBuildWaitMs }),
    },
  );
  return {
    agent,
    registry,
    handle,
    disposeAll,
    setPreset: (next: string) => { preset = next; },
    when: (tool: string) => registry.get(tool)?.options?.when?.({ agent, modelSelection: {}, signal: new AbortController().signal }),
    run: (tool: string, args: any, target?: any) =>
      registry.get(tool)!.def.execute(args, { agent: target ?? agent }),
  };
}

/**
 * 配置可热改 + 可控 manager 工厂的夹具：**不注入 manager**，让工具层自己按配置建 / 释放 / 重建。
 * factory 捕获每次建 manager 时的 options（cli），并复用内存 runner / stat，全程不碰真实文件系统。
 */
function makeLifecycleRig(
  initial: { enabled?: boolean; cli?: string } = {},
  hooks: { resolveProjectRoot?: (cwd: string) => Promise<string> } = {},
) {
  let config: { enabled?: boolean; cli?: string } = { enabled: true, cli: "graphify-a", ...initial };
  const created: Array<{ cli: string | undefined; manager: GraphifyManager }> = [];
  const calls: GraphifyRunnerRequest[] = [];
  const files = new Map<string, GraphifyStatInfo>([[graphPathOf("/repo"), { mtimeMs: 5_000, size: 100 }]]);
  let script: (request: GraphifyRunnerRequest) => GraphifyRunnerResult | Promise<GraphifyRunnerResult> =
    () => res({ stdout: "NODE foo -> src/a.ts" });
  const runner: GraphifyRunner = async (request) => {
    calls.push(request);
    return script(request);
  };
  const { ctx, registry, disposeAll } = makeCtx({
    agentPresets: { composedPreset: () => RW_SHELL },
    workingDirectory: { get: () => "/repo" },
  });
  const agent = makeAgent({ cwd: "/repo", preset: RW_SHELL });
  const handle = installGraphifyTools(ctx, () => config, {
    resolveCwd: () => "/repo",
    resolveProjectRoot: hooks.resolveProjectRoot ?? (async (cwd: string) => cwd),
    createManager: (options) => {
      const manager = new GraphifyManager({
        ...options,
        runner,
        statFile: async (path: string) => files.get(path),
        resolveWorkspace: pureResolve,
        now: () => 10_000,
      });
      created.push({ cli: options.cli, manager });
      return manager;
    },
  });
  return {
    created,
    calls,
    files,
    handle,
    agent,
    /** 改写 volatile 配置（模拟设置页热改）。 */
    setConfig: (next: { enabled?: boolean; cli?: string }) => {
      config = { enabled: true, cli: "graphify-a", ...next };
    },
    setScript: (fn: typeof script) => { script = fn; },
    when: (tool: string) => registry.get(tool)!.options.when({ agent, modelSelection: {}, signal: new AbortController().signal }),
    run: (tool: string, args: any) => registry.get(tool)!.def.execute(args, { agent }),
    disposeAll,
  };
}

await test("默认关闭：两个工具定义仍在册，但 when 恒 false；直接 execute 也被拒", async () => {
  const rig = makeRig({ [graphPathOf("/repo")]: { mtimeMs: 5_000, size: 100 } });
  const installed = install({ rig, preset: RW_SHELL, enabled: false });
  assert.equal(installed.registry.size, 2, "定义必须始终注册，避免静态 deny 引用未注册名字");
  assert.ok(installed.registry.has(GRAPH_QUERY_TOOL));
  assert.ok(installed.registry.has(GRAPH_REFRESH_TOOL));
  assert.equal(await installed.when(GRAPH_QUERY_TOOL), false);
  assert.equal(await installed.when(GRAPH_REFRESH_TOOL), false);
  await assert.rejects(() => installed.run(GRAPH_QUERY_TOOL, { query: "foo" }), /未启用/);
  await assert.rejects(() => installed.run(GRAPH_REFRESH_TOOL, { mode: "auto" }), /未启用/);
  assert.equal(rig.calls.length, 0, "关闭时不得 spawn 任何东西");
  installed.disposeAll();
});

const accessCases: Array<[string, boolean, boolean]> = [
  [RO, true, false],
  [RO_NET, true, false],
  [RW, true, true],
  [RW_SHELL, true, true],
  [CORDIS, true, true],
  ["cohub-team-dev", false, false],
  ["standard", false, false],
  ["", false, false],
];

await test("权限矩阵：ro/ro-net 只 query，rw/rw-shell/cordis 可刷新，lead/未知不暴露", async () => {
  for (const [preset, expectQuery, expectRefresh] of accessCases) {
    const rig = makeRig({ [graphPathOf("/repo")]: { mtimeMs: 5_000, size: 100 } });
    const installed = install({ rig, preset });
    assert.equal(await installed.when(GRAPH_QUERY_TOOL), expectQuery, "query when（preset=" + preset + "）");
    assert.equal(await installed.when(GRAPH_REFRESH_TOOL), expectRefresh, "refresh when（preset=" + preset + "）");
    installed.disposeAll();
  }
});

await test("DSH 0.3 include 保留目录，get 与 getAll 按代理和实时配置筛选图工具", async () => {
  type Source = {
    get(name: string, scope?: unknown): ToolDefinition | undefined;
    getAll(scope?: unknown): readonly ToolDefinition[];
  };
  const sources: Source[] = [];
  const { ctx, registry, disposeAll } = makeCtx({
    agentPresets: { composedPreset: (agentCtx: any) => agentCtx.preset },
  });
  const tools = {
    ...ctx.tools,
    include(source: Source) {
      sources.push(source);
      return ctx.effect(() => () => sources.splice(sources.indexOf(source), 1));
    },
    getAll() { assert.fail("不能递归读取宿主根工具集"); },
  };
  let enabled = false;
  let reads = 0;
  let failConfig = false;
  const rig = makeRig();
  installGraphifyTools({ ...ctx, tools }, () => {
    reads++;
    if (failConfig) throw new Error("配置暂不可用");
    return { enabled };
  }, { manager: rig.manager, resolveCwd: () => "/repo", resolveProjectRoot: async cwd => cwd });

  assert.equal(registry.size, 0, "新版不能再 register 带 when 的定义");
  assert.equal(sources.length, 1);
  const [source] = sources;
  const [query, refresh] = source.getAll();
  assert.deepEqual(source.getAll().map(tool => tool.name), [GRAPH_QUERY_TOOL, GRAPH_REFRESH_TOOL]);
  assert.equal(source.get(GRAPH_QUERY_TOOL), query);
  assert.equal(source.get(GRAPH_REFRESH_TOOL), refresh);
  const writer = makeAgent({ preset: RW });
  assert.equal(source.get("read", writer), undefined);
  assert.equal(reads, 0, "目录或其他工具查询不能触发图工具配置读取");

  const check = (scope: unknown, expected: ToolDefinition[]) => {
    const before = reads;
    assert.deepEqual(source.getAll(scope), expected);
    assert.equal(reads, before + 1, "枚举只读一次配置");
    for (const tool of [query, refresh]) {
      assert.equal(source.get(tool.name, scope), expected.includes(tool) ? tool : undefined);
    }
  };
  check(writer, []);
  enabled = true;
  for (const [preset, canQuery, canRefresh] of accessCases) {
    check(makeAgent({ preset }), canRefresh ? [query, refresh] : canQuery ? [query] : []);
  }
  check(makeAgent({ preset: CORDIS, origin: "root", depth: 0 }), []);
  check({}, []);
  await assert.rejects(() => refresh.execute({ mode: "auto" }, { agent: makeAgent({ preset: RO }) } as any), /拒绝 refresh/);
  await assert.rejects(() => query.execute({ query: "foo" }, {} as any), /拒绝 query/);
  failConfig = true;
  check(writer, []);
  failConfig = false;
  check(writer, [query, refresh]);
  enabled = false;
  check(writer, []);
  await assert.rejects(() => query.execute({ query: "foo" }, { agent: writer } as any), /未启用/);
  assert.equal(rig.calls.length, 0);
  disposeAll();
  assert.equal(sources.length, 0);
});

await test("主代理（非子代理会话）一律不暴露图工具，即使 preset 是 cohub-cordis", async () => {
  const rig = makeRig({ [graphPathOf("/repo")]: { mtimeMs: 5_000, size: 100 } });
  const installed = install({ rig, preset: CORDIS });
  const mainAgent = makeAgent({ cwd: "/repo", origin: "root", depth: 0 });
  const services = { agentPresets: { composedPreset: () => CORDIS }, workingDirectory: { get: () => "/repo" } };
  const access = resolveGraphifyAccess({ reflect: { get: (n: string) => services[n as keyof typeof services] } }, mainAgent);
  assert.equal(access.allowed, false);
  assert.match(access.reason, /主代理/);
  assert.equal(isSubagentSession(mainAgent), false);
  assert.equal(await installed.when(GRAPH_QUERY_TOOL), true, "子代理身份（默认夹具）仍可见");
  installed.disposeAll();
});

await test("直接 execute 绕过 when 列表：只读 / 未知 preset 的 refresh 仍在执行期被拒", async () => {
  const stat = { [graphPathOf("/repo")]: { mtimeMs: 5_000, size: 100 } };
  // ro：query 可跑（只读），refresh 必须被拒。
  const roRig = makeRig(stat);
  const roInstalled = install({ rig: roRig, preset: RO });
  roInstalled.setPreset(RO);
  await assert.rejects(() => roInstalled.run(GRAPH_REFRESH_TOOL, { mode: "auto" }), /拒绝 refresh/);
  assert.equal(roRig.calls.filter((c) => c.args[0] !== "query").length, 0, "只读代理不得触发建图");
  roInstalled.disposeAll();

  // 未知 preset：query 也被拒。
  const unknownRig = makeRig(stat);
  const unknownInstalled = install({ rig: unknownRig, preset: "standard" });
  await assert.rejects(() => unknownInstalled.run(GRAPH_QUERY_TOOL, { query: "foo" }), /拒绝 query/);
  assert.equal(unknownRig.calls.length, 0);
  unknownInstalled.disposeAll();
});

await test("query 只读：不触发 refresh，且同一 manager 被两个子代理复用", async () => {
  const rig = makeRig({ [graphPathOf("/repo")]: { mtimeMs: 5_000, size: 100 } });
  const installed = install({ rig, preset: RO });
  const first = await installed.run(GRAPH_QUERY_TOOL, { query: "foo" });
  const second = await installed.run(GRAPH_QUERY_TOOL, { query: "foo" }, makeAgent({ cwd: "/repo", preset: RO }));
  assert.match(String(first), /\[Graphify 查询\]/);
  assert.match(String(second), /state=ok/);
  assert.equal(rig.calls.length, 1, "同查询命中缓存，只跑一次 CLI");
  assert.deepEqual(rig.calls[0].args, ["query", "foo", "--budget", "800", "--graph", graphPathOf("/repo")]);
  assert.equal(installed.handle.getManager(), rig.manager, "两个子代理共用同一个 manager");
  assert.equal(rig.manager.workspaceCount(), 1);
  installed.disposeAll();
});

await test("子目录归一到同一工程根、不同工程/ worktree 各成一根（不合并）", async () => {
  const rig = makeRig();
  const roots: Record<string, string> = {
    "/repo/packages/a": "/repo",
    "/repo/packages/b": "/repo",
    "/worktree-x": "/worktree-x",
  };
  let cwd = "/repo/packages/a";
  const services = { agentPresets: { composedPreset: () => RW_SHELL }, workingDirectory: { get: () => cwd } };
  const { ctx, registry } = makeCtx(services);
  const handle = installGraphifyTools(ctx, { enabled: true }, {
    manager: rig.manager,
    resolveCwd: () => cwd,
    resolveProjectRoot: async (value: string) => roots[value] ?? value,
  });
  rig.files.set(graphPathOf("/repo"), { mtimeMs: 5_000, size: 100 });
  rig.files.set(graphPathOf("/worktree-x"), { mtimeMs: 5_000, size: 100 });
  const agent = makeAgent({ cwd });
  const query = registry.get(GRAPH_QUERY_TOOL)!.def;
  await query.execute({ query: "a" }, { agent });
  cwd = "/repo/packages/b";
  await query.execute({ query: "b" }, { agent });
  assert.equal(rig.calls.filter((c) => c.cwd === pureResolve("/repo")).length, 2, "同一 worktree 的两个子目录共用一个根");
  cwd = "/worktree-x";
  await query.execute({ query: "c" }, { agent });
  assert.equal(rig.calls.filter((c) => c.cwd === pureResolve("/worktree-x")).length, 1, "另一 worktree 单独成根");
  assert.equal(rig.manager.workspaceCount(), 2, "不同工程各自一个状态分区");
  handle.dispose();
});

await test("结果受预算限制：长图文本被裁剪且带省略标记", async () => {
  const rig = makeRig({ [graphPathOf("/repo")]: { mtimeMs: 5_000, size: 100 } });
  rig.setScript(() => res({ stdout: Array.from({ length: 400 }, (_, i) => "NODE n" + i + " -> f" + i + ".ts").join("\n") }));
  const installed = install({ rig, preset: RO });
  const text = String(await installed.run(GRAPH_QUERY_TOOL, { query: "n1" }));
  assert.ok(text.length <= 4_600, "总文本必须受上限约束：" + text.length);
  assert.match(text, /已省略|state=ok/);
  installed.disposeAll();
});

await test("缺索引 / 缺 CLI：缺图只自动首建一次，失败后短诊断 + grep/read 回退，不继续查询", async () => {
  // 无索引，且首建没有产出（本机无源码可抽取 / CLI 写到别处）：一次 extract 后放弃
  const noIndex = makeRig();
  const noIndexInstalled = install({ rig: noIndex, preset: RW_SHELL });
  const missing = String(await noIndexInstalled.run(GRAPH_QUERY_TOOL, { query: "foo" }));
  assert.match(missing, /\[Graphify 首次建图失败\]/);
  assert.match(missing, /state=no-index-created/);
  assert.match(missing, /grep/);
  assert.match(missing, /read/);
  assert.equal(noIndex.calls.length, 1, "同一次调用只试一次首建，不循环重试");
  const extractArgs = noIndex.calls[0].args;
  assert.equal(extractArgs[0], "extract", "缺图首建走 extract");
  assert.ok(extractArgs.includes("--code-only"), "必须是本地 AST 建图：" + extractArgs.join(" "));
  assert.ok(!extractArgs.includes("--semantic"), "不得启用语义 LLM 提取");
  assert.equal(noIndex.calls.filter((c) => c.args[0] === "query").length, 0, "首建失败不得继续查询");
  noIndexInstalled.disposeAll();

  // CLI 缺失（图在，只是跑不起来）
  const noCli = makeRig({ [graphPathOf("/repo")]: { mtimeMs: 5_000, size: 100 } });
  noCli.setScript(() => res({ code: null, errorCode: "ENOENT", errorMessage: "spawn graphify ENOENT" }));
  const noCliInstalled = install({ rig: noCli, preset: RO });
  const text = String(await noCliInstalled.run(GRAPH_QUERY_TOOL, { query: "foo" }));
  assert.match(text, /state=missing-cli/);
  assert.match(text, /graphifyy/);
  noCliInstalled.disposeAll();
});

await test("status 入口：只报索引状态与新鲜度，不宣称代码最新", async () => {
  const rig = makeRig({ [graphPathOf("/repo")]: { mtimeMs: 5_000, size: 100 } });
  const installed = install({ rig, preset: RO });
  const text = String(await installed.run(GRAPH_QUERY_TOOL, { mode: "status" }));
  assert.match(text, /\[Graphify 状态\]/);
  assert.match(text, /freshness=index-only/);
  assert.match(text, /不保证内容最新|索引存在/);
  assert.equal(rig.calls.length, 0, "status 不得 spawn CLI");
  installed.disposeAll();
});

await test("刷新在途时 query 不读半图：返回 building 并提示回退，不 spawn 查询命令", async () => {
  const rig = makeRig({ [graphPathOf("/repo")]: { mtimeMs: 5_000, size: 100 } });
  rig.setScript((request) => {
    if (request.args[0] === "query") return res({ stdout: "NODE stale" });
    // extract / update 挂起：模拟刷新在途（图可能处于半写状态）
    return new Promise<GraphifyRunnerResult>((done) => {
      request.onCancel(() => done(res({ code: null, errorMessage: "已取消" })));
    });
  });
  const installed = install({ rig, preset: RW_SHELL });
  const refreshing = installed.run(GRAPH_REFRESH_TOOL, { mode: "incremental" });
  await new Promise((resolveDone) => setTimeout(resolveDone, 20));
  const text = String(await installed.run(GRAPH_QUERY_TOOL, { query: "foo" }));
  assert.match(text, /state=building/);
  assert.match(text, /grep/);
  assert.equal(rig.calls.filter((c) => c.args[0] === "query").length, 0, "刷新在途时不得跑查询命令读半图");
  installed.disposeAll();
  const settled = String(await refreshing);
  assert.match(settled, /state=disposed|state=updated/);
});

await test("dispose：插件 effect 释放后 manager 已被 dispose，后续工具不再 spawn", async () => {
  const rig = makeRig({ [graphPathOf("/repo")]: { mtimeMs: 5_000, size: 100 } });
  const installed = install({ rig, preset: RO });
  await installed.run(GRAPH_QUERY_TOOL, { query: "foo" });
  assert.equal(rig.manager.isDisposed(), false);
  installed.disposeAll();
  assert.equal(rig.manager.isDisposed(), true, "dispose 必须释放 manager");
  const after = String(await installed.run(GRAPH_QUERY_TOOL, { query: "foo" }));
  assert.match(after, /state=disposed/);
});

await test("when 内部异常（服务抛错）返回 false，不把委派打炸", async () => {
  const rig = makeRig({ [graphPathOf("/repo")]: { mtimeMs: 5_000, size: 100 } });
  const { ctx, registry } = makeCtx({
    agentPresets: { composedPreset: () => { throw new Error("宿主服务内部错误"); } },
    workingDirectory: { get: () => "/repo" },
  });
  installGraphifyTools(ctx, { enabled: true }, {
    manager: rig.manager,
    resolveCwd: () => "/repo",
    resolveProjectRoot: async (cwd: string) => cwd,
  });
  const agent = makeAgent({ cwd: "/repo" });
  const when = registry.get(GRAPH_QUERY_TOOL)!.options.when;
  assert.equal(when({ agent, modelSelection: {}, signal: new AbortController().signal }), false);
  // 兜底 presetForSession 也没有 → 判定为未知，execute 拒绝但不崩
  await assert.rejects(
    () => registry.get(GRAPH_QUERY_TOOL)!.def.execute({ query: "x" }, { agent }),
    /拒绝 query|取不到当前 Agent 预设/,
  );
});

await test("可信 cwd / 工程根解析：只认绝对真实目录，git 失败回退 cwd", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cohub-graphify-"));
  try {
    const sub = join(dir, "sub");
    mkdirSync(sub, { recursive: true });
    const withService = {
      reflect: { get: (name: string) => (name === "workingDirectory" ? { get: () => sub } : undefined) },
    };
    const agent = makeAgent({ cwd: sub });
    const viaService = resolveTrustedCwd(withService, agent);
    assert.equal(viaService, pureResolve(sub), "workingDirectory.get 优先");

    const relative = { reflect: { get: () => ({ get: () => "相对路径" }) } };
    assert.equal(resolveTrustedCwd(relative, makeAgent({ cwd: join(dir, "不存在") })), undefined, "相对/不存在的路径一律拒绝");
    assert.equal(resolveTrustedCwd({ reflect: { get: () => undefined } }, makeAgent({ cwd: dir })), pureResolve(dir), "回退可信 header.cwd");

    let probed = 0;
    const resolved = createProjectRootResolver(async (cwd: string) => { probed += 1; return cwd === sub ? dir : undefined; });
    assert.equal(await resolved(sub), pureResolve(dir));
    assert.equal(await resolved(sub), pureResolve(dir), "第二次命中缓存");
    assert.equal(probed, 1, "同一 cwd 只探测一次");
    assert.equal(await resolved(join(dir, "no-git")), pureResolve(join(dir, "no-git")), "探测失败保守回退 cwd");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("既有委派不退化：TIER_TOOLS 的 deny 未引用图工具名，注册表不影响 delegate 名单", () => {
  for (const tier of Object.keys(TIER_TOOLS) as Array<keyof typeof TIER_TOOLS>) {
    for (const denied of TIER_TOOLS[tier].deny) {
      assert.ok(!String(denied).startsWith("cohub_graph"), "deny 不应引用未保证注册的工具：" + denied);
    }
  }
  // 预设映射仍完整（权限矩阵的映射源）
  assert.equal(Object.keys(TIER_TO_PRESET).length, 5);
  assert.equal(GRAPH_QUERY_TOOL, "cohub_graph_query");
  assert.equal(GRAPH_REFRESH_TOOL, "cohub_graph_refresh");
});

await test("readComposedPresetId：composedPreset 优先，presetForSession 兜底，缺失返回空串", () => {
  const agent = makeAgent({ cwd: "/repo" });
  const withComposed = { reflect: { get: () => ({ composedPreset: () => " cohub-subagent-readonly " }) } };
  assert.equal(readComposedPresetId(withComposed, agent), "cohub-subagent-readonly");
  const fallback = { reflect: { get: () => ({ presetForSession: () => "cohub-subagent-write" }) } };
  assert.equal(readComposedPresetId(fallback, agent), "cohub-subagent-write");
  assert.equal(readComposedPresetId({ reflect: { get: () => undefined } }, agent), "");
});

// ---------------------------------------------------------------------------
// 配置生命周期回归（review 第 4 项）：cli / enabled 的 volatile 读取必须贯穿 manager
// ---------------------------------------------------------------------------

await test("CLI 热更新 A→B：旧 manager 被释放，后续命令真的换到 B（when 不建实例）", async () => {
  const rig = makeLifecycleRig({ enabled: true, cli: "graphify-a" });
  const textA = String(await rig.run(GRAPH_QUERY_TOOL, { query: "q1" }));
  assert.match(textA, /state=ok/);
  assert.equal(rig.created.length, 1);
  assert.equal(rig.created[0].cli, "graphify-a");
  assert.equal(rig.calls[0].command, "graphify-a");
  assert.equal(rig.handle.getManagerCli(), "graphify-a");

  rig.setConfig({ enabled: true, cli: "graphify-b" });
  // when 是宿主每步都会跑的轻量钩子：只释放旧实例，绝不创建新 manager、绝不 spawn
  assert.equal(await rig.when(GRAPH_QUERY_TOOL), true);
  assert.equal(rig.created.length, 1, "when 内不得创建 manager");
  assert.equal(rig.created[0].manager.isDisposed(), true, "旧实例必须被释放");

  const textB = String(await rig.run(GRAPH_QUERY_TOOL, { query: "q2" }));
  assert.match(textB, /state=ok/);
  assert.equal(rig.created.length, 2, "CLI 变化后按新值惰性重建");
  assert.equal(rig.created[1].cli, "graphify-b");
  assert.equal(rig.calls.at(-1)!.command, "graphify-b", "后续调用必须用新 CLI");
  assert.equal(rig.handle.getManagerCli(), "graphify-b");
  assert.equal(rig.handle.getManager(), rig.created[1].manager);
  rig.disposeAll();
});

await test("enabled 开→关→开：关闭即释放资源且 when=false，重新打开可重建（可顺带换 CLI）", async () => {
  const rig = makeLifecycleRig({ enabled: false, cli: "graphify-a" });
  assert.equal(await rig.when(GRAPH_QUERY_TOOL), false);
  await assert.rejects(() => rig.run(GRAPH_QUERY_TOOL, { query: "q" }), /未启用/);
  assert.equal(rig.created.length, 0, "关闭时不得创建 manager");

  rig.setConfig({ enabled: true, cli: "graphify-a" });
  assert.match(String(await rig.run(GRAPH_QUERY_TOOL, { query: "q1" })), /state=ok/);
  const first = rig.created[0].manager;
  assert.equal(first.isDisposed(), false);
  assert.equal(rig.handle.isEnabled(), true);

  rig.setConfig({ enabled: false, cli: "graphify-a" });
  assert.equal(rig.handle.isEnabled(), false);
  assert.equal(await rig.when(GRAPH_REFRESH_TOOL), false);
  assert.equal(first.isDisposed(), true, "关闭必须释放资源（kill 在途子进程、清缓存）");
  assert.equal(rig.handle.getManager(), undefined, "关闭后不再持有 manager");
  await assert.rejects(() => rig.run(GRAPH_REFRESH_TOOL, { mode: "auto" }), /未启用/);
  assert.equal(rig.calls.filter((c) => c.args[0] !== "query").length, 0, "关闭期间不得碰建图");

  rig.setConfig({ enabled: true, cli: "graphify-b" });
  const text = String(await rig.run(GRAPH_QUERY_TOOL, { query: "q2" }));
  assert.match(text, /state=ok/);
  assert.equal(rig.created.length, 2, "重新打开必须重建");
  assert.equal(rig.created[1].cli, "graphify-b");
  assert.equal(rig.calls.at(-1)!.command, "graphify-b");
  rig.disposeAll();
});

await test("dispose 幂等：重复调用 / 卸载 effect 都不抛，terminal 后不再重建并读到 disposed", async () => {
  const rig = makeLifecycleRig({ enabled: true, cli: "graphify-a" });
  await rig.run(GRAPH_QUERY_TOOL, { query: "q1" });
  const first = rig.created[0].manager;
  rig.handle.dispose();
  rig.handle.dispose(); // 幂等
  rig.disposeAll(); // 插件卸载的 effect 再释放一次
  assert.equal(first.isDisposed(), true);
  assert.equal(rig.created.length, 1, "terminal 之后不得重建");

  const text = String(await rig.run(GRAPH_QUERY_TOOL, { query: "q2" }));
  assert.match(text, /state=disposed/);
  assert.equal(rig.created.length, 1, "terminal 之后仍不得重建");
  assert.equal(rig.calls.length, 1, "terminal 之后不得再 spawn");
});

await test("单次调用只读一次配置：query / refresh 都不会把 enabled 与 cli 拆成两次读", async () => {
  let reads = 0;
  const built: string[] = [];
  const files = new Map<string, GraphifyStatInfo>([[graphPathOf("/repo"), { mtimeMs: 5_000, size: 100 }]]);
  const { ctx, registry } = makeCtx({
    agentPresets: { composedPreset: () => RW_SHELL },
    workingDirectory: { get: () => "/repo" },
  });
  const agent = makeAgent({ cwd: "/repo" });
  installGraphifyTools(ctx, () => {
    reads += 1;
    return { enabled: true, cli: "graphify-a" };
  }, {
    resolveCwd: () => "/repo",
    resolveProjectRoot: async (cwd: string) => cwd,
    createManager: (options) => {
      built.push(options.cli ?? "");
      return new GraphifyManager({
        ...options,
        runner: async () => res({ stdout: "NODE foo -> src/a.ts" }),
        statFile: async (path: string) => files.get(path),
        resolveWorkspace: pureResolve,
        now: () => 10_000,
      });
    },
  });
  const query = registry.get(GRAPH_QUERY_TOOL)!.def;
  const refresh = registry.get(GRAPH_REFRESH_TOOL)!.def;
  const text = String(await query.execute({ query: "q1" }, { agent }));
  assert.match(text, /state=ok/);
  assert.equal(reads, 1, "一次 query 只读一次配置");
  assert.deepEqual(built, ["graphify-a"], "manager 必须按快照里的 CLI 建");

  const refreshed = String(await refresh.execute({ mode: "incremental" }, { agent }));
  assert.match(refreshed, /\[Graphify 刷新\]/);
  assert.equal(reads, 2, "一次 refresh 也只读一次配置");
});

await test("在途 query 用旧快照跑完，不中途换 CLI；下一次调用才用新值", async () => {
  const rig = makeLifecycleRig({ enabled: true, cli: "graphify-a" });
  let release: (() => void) | undefined;
  rig.setScript(() => new Promise<GraphifyRunnerResult>((done) => {
    release = () => done(res({ stdout: "NODE slow -> src/slow.ts" }));
  }));
  const pending = rig.run(GRAPH_QUERY_TOOL, { query: "slow" });
  await new Promise((done) => setTimeout(done, 10));
  rig.setConfig({ enabled: true, cli: "graphify-b" });
  release!();
  const text = String(await pending);
  assert.match(text, /state=ok/);
  assert.equal(rig.calls[0].command, "graphify-a", "在途调用不得中途换 CLI");

  rig.setScript(() => res({ stdout: "NODE next -> src/next.ts" }));
  await rig.run(GRAPH_QUERY_TOOL, { query: "next" });
  assert.equal(rig.calls.at(-1)!.command, "graphify-b", "下一次调用才换到 B");
  rig.disposeAll();
});

await test("旧配置调用不回滚新 manager：A 挂在根解析、切 B 后 A 恢复仍复用 B（不释放、不建 A）", async () => {
  // 评审 P2 复现：A 取到 CLI=A 快照后挂在项目根解析上；B 已按新配置建 manager 并查询在途。
  // 修复前 A 恢复会用旧快照 managerOf() → dispose 正在工作的 B，再按 A 重建（回滚 + 掐断 B 的查询）。
  let releaseRoot: (() => void) | undefined;
  const rootHeld = new Promise<void>((done) => { releaseRoot = done; });
  let releaseQuery: (() => void) | undefined;
  const queryHeld = new Promise<void>((done) => { releaseQuery = done; });
  let holdRoot = true;
  let holdQuery = true;
  const rig = makeLifecycleRig({ enabled: true, cli: "graphify-a" }, {
    resolveProjectRoot: async (cwd: string) => {
      if (holdRoot) {
        holdRoot = false;
        await rootHeld; // A 挂在项目根解析上（此时尚未读配置、尚未取 manager）
      }
      return cwd;
    },
  });
  rig.setScript((request) => {
    if (request.args[0] === "query" && holdQuery) {
      holdQuery = false;
      return queryHeld.then(() => res({ stdout: "NODE slow -> src/slow.ts" }));
    }
    return res({ stdout: "NODE fast -> src/fast.ts" });
  });
  const pendingA = rig.run(GRAPH_QUERY_TOOL, { query: "qa" });
  await new Promise((done) => setTimeout(done, 10)); // A 已停在根解析
  rig.setConfig({ enabled: true, cli: "graphify-b" });
  const pendingB = rig.run(GRAPH_QUERY_TOOL, { query: "qb" });
  await new Promise((done) => setTimeout(done, 20)); // B 已建 B manager 且查询在途
  assert.equal(rig.created.length, 1, "B 先按新配置建 manager");
  assert.equal(rig.created[0].cli, "graphify-b");
  const managerB = rig.created[0].manager;

  releaseRoot!(); // A 恢复
  const textA = String(await pendingA);
  assert.match(textA, /state=ok/);
  assert.equal(rig.created.length, 1, "A 不得按旧快照重建自己的 manager");
  assert.equal(managerB.isDisposed(), false, "A 不得释放正在工作的 B manager");
  assert.equal(rig.handle.getManagerCli(), "graphify-b");
  assert.equal(rig.calls.at(-1)!.command, "graphify-b", "A 恢复后的命令也走当前配置");

  releaseQuery!(); // B 的查询恢复
  const textB = String(await pendingB);
  assert.match(textB, /state=ok/, "B 的查询不得被旧调用掐断：" + textB);
  await rig.run(GRAPH_QUERY_TOOL, { query: "qc" });
  assert.equal(rig.calls.at(-1)!.command, "graphify-b", "后续调用不再回到 A");
  assert.equal(rig.created.length, 1, "全程只有 B 一个 manager");
  rig.disposeAll();
});

await test("预算与截断标识仍然贯通：--budget 透传、输出受限、本机裁剪与 CLI TRUNCATED 都可见", async () => {
  const rig = makeLifecycleRig({ enabled: true, cli: "graphify-a" });
  const lines = Array.from({ length: 1_200 }, (_, i) => "NODE n" + i + " -> f" + i + ".ts");
  rig.setScript(() => res({ stdout: lines.join("\n") + "\nTRUNCATED" }));
  const text = String(await rig.run(GRAPH_QUERY_TOOL, { query: "n1", budget: 123 }));
  const last = rig.calls.at(-1)!;
  const budgetIndex = last.args.indexOf("--budget");
  assert.ok(budgetIndex >= 0, "必须透传 --budget");
  assert.equal(last.args[budgetIndex + 1], "123", "预算按调用方给的值下发");
  assert.ok(text.length <= 4_600, "工具层输出上限仍然生效：" + text.length);
  assert.match(text, /已省略|本机裁剪/, "本机裁剪必须在返回文本里可见");
  assert.match(text, /TRUNCATED|遍历预算/i, "CLI 截断标识不得被吞掉");
  assert.match(text, /NODE n0 -> f0\.ts/, "保留图文本，不退化成空");
  rig.disposeAll();
});

await test("缺图回退仍然简洁：首建失败只给短诊断 + grep/read 指引，不循环重建", async () => {
  const rig = makeLifecycleRig({ enabled: true, cli: "graphify-a" });
  rig.files.delete(graphPathOf("/repo"));
  const text = String(await rig.run(GRAPH_QUERY_TOOL, { query: "foo" }));
  assert.match(text, /\[Graphify 首次建图失败\]/);
  assert.match(text, /state=no-index-created/);
  assert.match(text, /grep/);
  assert.match(text, /read/);
  assert.ok(text.length < 900, "缺图回退必须简洁：" + text.length);
  assert.equal(rig.calls.filter((c) => c.args[0] === "extract").length, 1, "缺图只建一次，不在同一调用里循环");
  assert.equal(rig.calls.filter((c) => c.args[0] === "query").length, 0, "首建失败不得继续查询");
  rig.disposeAll();
});

// ---------------------------------------------------------------------------
// 首次缺图自动初始化（用户授权：query 分支自动建派生索引，含只读档位）
// ---------------------------------------------------------------------------

await test("只读档位首查缺图：自动建一次派生索引后继续原 query；已有图绝不刷新；refresh 仍拒", async () => {
  const rig = makeRig();
  rig.setScript((request) => {
    if (request.args[0] === "extract") {
      rig.files.set(graphPathOf("/repo"), { mtimeMs: 9_000, size: 200 });
      return res({ stdout: "extract done" });
    }
    return res({ stdout: "NODE foo -> src/a.ts" });
  });
  const installed = install({ rig, preset: RO });
  assert.equal(await installed.when(GRAPH_REFRESH_TOOL), false, "ro 的 refresh 仍然不可见");

  const text = String(await installed.run(GRAPH_QUERY_TOOL, { query: "foo" }));
  assert.match(text, /\[Graphify 查询\]/);
  assert.match(text, /state=ok/);
  assert.match(text, /autoBuild=built/);
  const extracts = rig.calls.filter((c) => c.args[0] === "extract");
  assert.equal(extracts.length, 1, "首次缺图只建一次");
  assert.equal(extracts[0].args[0], "extract", "首建走 extract");
  assert.ok(extracts[0].args.includes("--code-only"), "本地 AST 建图：" + extracts[0].args.join(" "));
  assert.ok(!extracts[0].args.includes("--semantic"), "不得启用语义 LLM 提取");
  assert.equal(rig.calls.filter((c) => c.args[0] === "query").length, 1, "首建成功后继续原 query");

  const second = String(await installed.run(GRAPH_QUERY_TOOL, { query: "bar" }));
  assert.match(second, /state=ok/);
  assert.ok(!/autoBuild=/.test(second), "已有图不得再首建");
  assert.equal(rig.calls.filter((c) => c.args[0] === "extract").length, 1, "已有图绝不重复建");
  assert.equal(rig.calls.filter((c) => c.args[0] === "update").length, 0, "查询路径不得自动增量刷新");

  await assert.rejects(() => installed.run(GRAPH_REFRESH_TOOL, { mode: "auto" }), /拒绝 refresh/);
  installed.disposeAll();
});

await test("同 root 两个子代理并发首查：只跑一次 extract，两边都拿到图结果", async () => {
  const rig = makeRig();
  let release: (() => void) | undefined;
  rig.setScript((request) => {
    if (request.args[0] !== "extract") return res({ stdout: "NODE " + request.args[1] + " -> src/a.ts" });
    return new Promise<GraphifyRunnerResult>((done) => {
      release = () => {
        rig.files.set(graphPathOf("/repo"), { mtimeMs: 9_000, size: 200 });
        done(res({ stdout: "built" }));
      };
    });
  });
  const installed = install({ rig, preset: RW_SHELL });
  const first = installed.run(GRAPH_QUERY_TOOL, { query: "foo" });
  const second = installed.run(GRAPH_QUERY_TOOL, { query: "bar" }, makeAgent({ cwd: "/repo", preset: RW_SHELL }));
  await new Promise((done) => setTimeout(done, 20));
  release!();
  const [textA, textB] = await Promise.all([first, second]);
  assert.equal(rig.calls.filter((c) => c.args[0] === "extract").length, 1, "single-flight：两个 agent 共享同一次首建");
  assert.match(String(textA), /state=ok/);
  assert.match(String(textB), /state=ok/);
  assert.equal(installed.handle.getManager(), rig.manager, "同一 manager 同 workspace 共享初建");
  installed.disposeAll();
});

await test("同 root 交错首查：B 在 status 等待期间 A 才登记首建 → B 等同一次 extract，不把 building 当结果", async () => {
  // 评审 P2 复现：B 首查时 autoBuilds 为空，等 status 的这段窗口里 A 才发起并登记 promise。
  // 修复前 B 看到 status.building=true 就直接 query（得到 building），永远不会在建成后完成自己的查询。
  let statBarrier: Promise<void> | undefined;
  let releaseStat: (() => void) | undefined;
  let releaseExtract: (() => void) | undefined;
  let enteredExtract: (() => void) | undefined;
  const extractStarted = new Promise<void>((done) => { enteredExtract = done; });
  let holdNextStat = true; // 只挂第一个 status（后到者 B），A 的状态探测直通
  const files = new Map<string, GraphifyStatInfo>();
  const rig = makeRig({}, {
    statFile: async (path: string) => {
      if (holdNextStat) {
        holdNextStat = false;
        await statBarrier;
      }
      return files.get(path);
    },
  });
  rig.setScript((request) => {
    if (request.args[0] !== "extract") return res({ stdout: "NODE " + request.args[1] + " -> src/a.ts" });
    enteredExtract!();
    return new Promise<GraphifyRunnerResult>((done) => {
      releaseExtract = () => {
        files.set(graphPathOf("/repo"), { mtimeMs: 9_000, size: 200 });
        done(res({ stdout: "built" }));
      };
    });
  });
  const installed = install({ rig, preset: RO });
  // B 先到：检查 autoBuilds 为空，然后停在 status 的 stat 上（此时还没有任何首建登记）
  statBarrier = new Promise<void>((done) => { releaseStat = done; });
  const second = installed.run(GRAPH_QUERY_TOOL, { query: "bar" });
  await new Promise((done) => setTimeout(done, 20));
  // A 后到：状态直通 → 发起首建并登记 promise → 进入 extract
  const first = installed.run(GRAPH_QUERY_TOOL, { query: "foo" }, makeAgent({ cwd: "/repo", preset: RO }));
  await extractStarted;
  releaseStat!(); // B 的 status 这时才返回 missing-index + building（A 正在首建）
  await new Promise((done) => setTimeout(done, 20)); // 让 B 复核 autoBuilds 并挂到同一任务上
  releaseExtract!(); // 首建完成
  const [textA, textB] = await Promise.all([first, second]);
  assert.equal(rig.calls.filter((c) => c.args[0] === "extract").length, 1, "仍然是同一次首建");
  assert.match(String(textA), /state=ok/);
  assert.match(String(textB), /state=ok/, "后到者必须等共享首建完成，而不是把 building 当结论：" + String(textB));
  assert.equal(rig.calls.filter((c) => c.args[0] === "query").length, 2, "两人各自查询一次");
  installed.disposeAll();
});

await test("不同 workspace 各自首建一次（隔离）：不共享 single-flight，也不合并结果", async () => {
  const rig = makeRig();
  rig.setScript((request) => {
    if (request.args[0] === "extract") {
      rig.files.set(graphPathOf(request.cwd), { mtimeMs: 9_000, size: 200 });
      return res({ stdout: "built" });
    }
    return res({ stdout: "NODE x -> y" });
  });
  let cwd = "/repo-a";
  const { ctx, registry, disposeAll } = makeCtx({
    agentPresets: { composedPreset: () => RW_SHELL },
    workingDirectory: { get: () => cwd },
  });
  const handle = installGraphifyTools(ctx, { enabled: true }, {
    manager: rig.manager,
    resolveCwd: () => cwd,
    resolveProjectRoot: async (value: string) => value,
  });
  const query = registry.get(GRAPH_QUERY_TOOL)!.def;
  const agent = makeAgent({ cwd: "/repo-a" });
  await query.execute({ query: "q1" }, { agent });
  cwd = "/repo-b";
  await query.execute({ query: "q2" }, { agent });
  const extractCwds = rig.calls.filter((c) => c.args[0] === "extract").map((c) => c.cwd).sort();
  assert.deepEqual(extractCwds, [pureResolve("/repo-a"), pureResolve("/repo-b")].sort(), "每个 workspace 各自建一次");
  assert.equal(rig.manager.workspaceCount(), 2, "两个工程各自一个状态分区");
  handle.dispose();
  disposeAll();
});

await test("status 不预建：缺图只报状态，不 spawn 任何建图命令", async () => {
  const rig = makeRig();
  const installed = install({ rig, preset: RO });
  const text = String(await installed.run(GRAPH_QUERY_TOOL, { mode: "status" }));
  assert.match(text, /state=missing-index/);
  assert.equal(rig.calls.length, 0, "status 不得建图");
  installed.disposeAll();
});

await test("首建失败：不继续 query，清掉 promise；下一次调用可重试并成功", async () => {
  const rig = makeRig();
  let broken = true;
  rig.setScript((request) => {
    if (request.args[0] !== "extract") return res({ stdout: "NODE foo -> src/a.ts" });
    if (broken) return res({ code: 1, stderr: "boom: parse error" });
    rig.files.set(graphPathOf("/repo"), { mtimeMs: 9_000, size: 200 });
    return res({ stdout: "built" });
  });
  const installed = install({ rig, preset: RO });
  const first = String(await installed.run(GRAPH_QUERY_TOOL, { query: "foo" }));
  assert.match(first, /\[Graphify 首次建图失败\]/);
  assert.match(first, /state=command-error/);
  assert.match(first, /诊断：/);
  assert.equal(rig.calls.filter((c) => c.args[0] === "query").length, 0, "首建失败不得继续查询");
  assert.equal(rig.calls.filter((c) => c.args[0] === "extract").length, 1, "同一次调用只试一次");

  broken = false;
  const second = String(await installed.run(GRAPH_QUERY_TOOL, { query: "foo" }));
  assert.match(second, /state=ok/);
  assert.match(second, /autoBuild=built/);
  assert.equal(rig.calls.filter((c) => c.args[0] === "extract").length, 2, "下一次调用重试一次，不无限重试");
  installed.disposeAll();
});

await test("首建时缺 CLI：不继续 query，诊断指向 graphifyy", async () => {
  const rig = makeRig();
  rig.setScript((request) => (request.args[0] === "extract"
    ? res({ code: null, errorCode: "ENOENT", errorMessage: "spawn graphify ENOENT" })
    : res({ stdout: "NODE foo" })));
  const installed = install({ rig, preset: RO });
  const text = String(await installed.run(GRAPH_QUERY_TOOL, { query: "foo" }));
  assert.match(text, /\[Graphify 首次建图失败\]/);
  assert.match(text, /state=missing-cli/);
  assert.match(text, /graphifyy/);
  assert.equal(rig.calls.filter((c) => c.args[0] === "query").length, 0);
  installed.disposeAll();
});

await test("首建超时：有界等待后给短诊断，不继续 query（不挂死）", async () => {
  const rig = makeRig();
  rig.setScript((request) => (request.args[0] === "extract"
    ? new Promise<GraphifyRunnerResult>(() => { /* 永不返回 */ })
    : res({ stdout: "NODE foo" })));
  const installed = install({ rig, preset: RO, autoBuildWaitMs: 40 });
  const text = String(await installed.run(GRAPH_QUERY_TOOL, { query: "foo" }));
  assert.match(text, /\[Graphify 首次建图失败\]/);
  assert.match(text, /state=auto-build-timeout/);
  assert.match(text, /grep/);
  assert.equal(rig.calls.filter((c) => c.args[0] === "query").length, 0);
  installed.disposeAll();
});

await test("dispose 打断在途首建：等待者立刻拿到诊断，不挂、也不 spawn query", async () => {
  const rig = makeRig();
  rig.setScript((request) => (request.args[0] === "extract"
    ? new Promise<GraphifyRunnerResult>(() => { /* 忽略 cancel */ })
    : res({ stdout: "NODE foo" })));
  const installed = install({ rig, preset: RO });
  const pending = installed.run(GRAPH_QUERY_TOOL, { query: "foo" });
  await new Promise((done) => setTimeout(done, 20));
  installed.disposeAll();
  const text = String(await pending);
  assert.match(text, /\[Graphify 首次建图失败\]/);
  assert.match(text, /state=auto-build-disposed/);
  assert.equal(rig.calls.filter((c) => c.args[0] === "query").length, 0);
});

await test("CLI 热切换打断在途首建：等待者不挂，给出可重试诊断", async () => {
  const rig = makeLifecycleRig({ enabled: true, cli: "graphify-a" });
  rig.files.delete(graphPathOf("/repo"));
  rig.setScript((request) => (request.args[0] === "extract"
    ? new Promise<GraphifyRunnerResult>(() => { /* 忽略 cancel */ })
    : res({ stdout: "NODE foo" })));
  const pending = rig.run(GRAPH_QUERY_TOOL, { query: "foo" });
  await new Promise((done) => setTimeout(done, 20));
  rig.setConfig({ enabled: true, cli: "graphify-b" });
  assert.equal(await rig.when(GRAPH_QUERY_TOOL), true, "when 只释放旧实例，不建新图");
  const text = String(await pending);
  assert.match(text, /\[Graphify 首次建图失败\]/);
  assert.match(text, /state=auto-build-released/);
  assert.equal(rig.calls.filter((c) => c.args[0] === "query").length, 0);
  rig.disposeAll();
});

if (failures > 0) {
  console.error("\ngraphify-tools: " + failures + " 个测试失败");
  process.exit(1);
}
console.log("\ngraphify-tools: all tests passed");
