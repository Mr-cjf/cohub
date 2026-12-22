// Graphify 适配器的行为测试：
//   同 workspace 合并刷新 / 不同 workspace 隔离 / query 不触发建图 / 缓存失效与输出上限 /
//   CLI 缺失·超时·exit3·exit4 / dispose 清理。
// 全部使用注入 runner 与内存 stat 夹具：不建真图、不跑外部 LLM、不依赖本机是否装了 graphify。
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import {
  GraphifyManager,
  MAX_CONCURRENT_QUERIES_DEFAULT,
  buildExtractArgs,
  buildQueryArgs,
  buildRunnerEnv,
  buildUpdateArgs,
  clampOutput,
  createDefaultRunner,
  createGraphifyManager,
  mergeRunnerTruncation,
  normalizeMaxConcurrentQueries,
  parseCandidates,
  type GraphifyRunner,
  type GraphifyRunnerRequest,
  type GraphifyRunnerResult,
  type GraphifyStatInfo,
} from "../src/graphify.ts";

let failures = 0;
function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => { console.log("ok   " + name); })
    .catch((error) => { failures += 1; console.error("FAIL " + name + "\n" + (error?.stack ?? error)); });
}

const delay = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms); });

/** 内存文件系统：只记录图产物的 stat。 */
function memoryStat(initial: Record<string, GraphifyStatInfo> = {}) {
  const files = new Map<string, GraphifyStatInfo>(Object.entries(initial));
  return {
    files,
    statFile: async (path: string): Promise<GraphifyStatInfo | undefined> => files.get(path),
  };
}

function res(partial: Partial<GraphifyRunnerResult> = {}): GraphifyRunnerResult {
  return { code: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1, ...partial };
}

function fakeRunner(script: (request: GraphifyRunnerRequest) => GraphifyRunnerResult | Promise<GraphifyRunnerResult>) {
  const calls: GraphifyRunnerRequest[] = [];
  const runner: GraphifyRunner = async (request) => {
    calls.push(request);
    return script(request);
  };
  return { runner, calls };
}

/** 测试一律用纯 resolve（不 realpath，避免 tmp 目录在 Windows 上的短名差异）。 */
const pureResolve = (workspace: string): string => resolvePath(workspace);
const WS_A = resolvePath("/tmp/cohub-graphify-a");
const WS_B = resolvePath("/tmp/cohub-graphify-b");
const graphPathOf = (workspace: string): string => resolvePath(workspace, "graphify-out", "graph.json");

/** 构造一个「已装 CLI」的管理器：图存在与否由 memoryStat 决定。 */
function makeManager(options: {
  runner: GraphifyRunner;
  statFile: (path: string) => Promise<GraphifyStatInfo | undefined>;
  extra?: Record<string, unknown>;
}): GraphifyManager {
  return new GraphifyManager({
    runner: options.runner,
    statFile: options.statFile,
    resolveWorkspace: pureResolve,
    now: () => 10_000,
    ...(options.extra ?? {}),
  });
}

await test("CLI 参数是 argv 数组、固定 workspace，且首次建图永远带 --code-only + --no-cluster", () => {
  assert.deepEqual(
    buildExtractArgs(2),
    ["extract", ".", "--code-only", "--no-cluster", "--max-workers", "2"],
  );
  assert.deepEqual(
    buildExtractArgs(9),
    ["extract", ".", "--code-only", "--no-cluster", "--max-workers", "2"],
    "worker 数夹到上限 2",
  );
  assert.deepEqual(
    buildExtractArgs(0),
    ["extract", ".", "--code-only", "--no-cluster", "--max-workers", "1"],
    "worker 数夹到下限 1",
  );
  assert.deepEqual(
    buildExtractArgs(),
    ["extract", ".", "--code-only", "--no-cluster", "--max-workers", "1"],
    "默认只给 1 个 AST worker（低负载），并固定跳过聚类",
  );
  // update 官方没有 --max-workers（cli.py 的 update 分支只认 --force/--no-cluster，其余参数 exit 2）。
  assert.deepEqual(buildUpdateArgs(), ["update", ".", "--no-cluster"]);
  assert.ok(!buildUpdateArgs().includes("--max-workers"), "不得给 update 加未知 worker flag");
  assert.deepEqual(
    buildQueryArgs("who calls foo", 500, "/ws/graphify-out/graph.json"),
    ["query", "who calls foo", "--budget", "500", "--graph", "/ws/graphify-out/graph.json"],
  );
});

await test("同 workspace 并发刷新：single-flight 合并为一次建图", async () => {
  const stat = memoryStat();
  const { runner, calls } = fakeRunner(async (request) => {
    await delay(15);
    if (request.args[0] === "extract") stat.files.set(graphPathOf(WS_A), { mtimeMs: 9_000, size: 42 });
    return res({ stdout: "built" });
  });
  const manager = makeManager({ runner, statFile: stat.statFile });
  const [first, second] = await Promise.all([
    manager.refresh({ workspace: WS_A }),
    manager.refresh({ workspace: WS_A }),
  ]);
  assert.equal(calls.length, 1, "同一 workspace 只允许跑一次 CLI");
  assert.equal(calls[0].cwd, WS_A, "工作区固定为解析后的真实目录");
  assert.deepEqual(calls[0].args, ["extract", ".", "--code-only", "--no-cluster", "--max-workers", "1"]);
  assert.equal(first.state, "built");
  assert.equal(first.ok, true);
  assert.equal(first.coalesced, false);
  assert.equal(second.coalesced, true, "第二个请求复用在途刷新");
  assert.equal(second.state, "built");
  assert.equal(second.graph?.size, 42);
  manager.dispose();
});

await test("不同 workspace 完全隔离：各建各的图、各报各的路径", async () => {
  const stat = memoryStat();
  const { runner, calls } = fakeRunner(async (request) => {
    await delay(5);
    const target = request.cwd === WS_A ? WS_A : WS_B;
    stat.files.set(graphPathOf(target), { mtimeMs: 8_000, size: target === WS_A ? 11 : 22 });
    return res({ stdout: "ok" });
  });
  const manager = makeManager({ runner, statFile: stat.statFile, extra: { maxConcurrentBuilds: 2 } });
  const [a, b] = await Promise.all([
    manager.refresh({ workspace: WS_A }),
    manager.refresh({ workspace: WS_B }),
  ]);
  assert.equal(calls.length, 2, "不同 workspace 不合并");
  assert.deepEqual(calls.map((c) => c.cwd).sort(), [WS_A, WS_B].sort());
  assert.equal(a.coalesced, false);
  assert.equal(b.coalesced, false);
  assert.equal(a.graphPath, graphPathOf(WS_A));
  assert.equal(b.graphPath, graphPathOf(WS_B));
  const statusA = await manager.status(WS_A);
  const statusB = await manager.status(WS_B);
  assert.equal(statusA.index?.size, 11);
  assert.equal(statusB.index?.size, 22);
  assert.equal(manager.workspaceCount(), 2, "每个真实 workspace 一个状态分区");
  manager.dispose();
});

await test("query 只读：没有索引时直接返回 missing-index，绝不触发建图", async () => {
  const stat = memoryStat();
  const { runner, calls } = fakeRunner(() => res({ stdout: "NODE foo" }));
  const manager = makeManager({ runner, statFile: stat.statFile });
  const result = await manager.query({ workspace: WS_A, query: "foo" });
  assert.equal(calls.length, 0, "查询路径不得 spawn 任何建图命令");
  assert.equal(result.ok, false);
  assert.equal(result.state, "missing-index");
  assert.equal(result.text, "");
  assert.match(result.message, /不存在/);
  assert.match(result.hint ?? "", /grep/);
  assert.match(result.hint ?? "", /read/);
  assert.equal(result.graphPath, graphPathOf(WS_A));
  manager.dispose();
});

await test("缓存：同图指纹命中、图变化后失效；输出受字符预算限制", async () => {
  const longText = Array.from({ length: 300 }, (_, i) => "NODE n" + i + " -> file-" + i + ".ts").join("\n");
  const stat = memoryStat({ [graphPathOf(WS_A)]: { mtimeMs: 5_000, size: 100 } });
  const { runner, calls } = fakeRunner(() => res({ stdout: longText }));
  const manager = makeManager({ runner, statFile: stat.statFile, extra: { maxOutputChars: 400 } });

  const first = await manager.query({ workspace: WS_A, query: "n1" });
  assert.equal(first.state, "ok");
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  assert.equal(first.cliTruncated, false);
  assert.ok(first.text.length <= 400, "回传文本必须受预算限制：" + first.text.length);
  assert.equal(first.truncated, true);
  assert.ok(first.keptChars < first.fullChars, "裁剪后保留字符应少于原始输出");
  assert.match(first.text, /已省略/);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ["query", "n1", "--budget", "800", "--graph", graphPathOf(WS_A)]);

  const second = await manager.query({ workspace: WS_A, query: "n1" });
  assert.equal(second.cached, true, "同 query + 同指纹命中缓存");
  assert.equal(calls.length, 1, "命中缓存不得再跑 CLI");

  // 图被重新生成（mtime/size 变化）→ 旧结果必须失效。
  stat.files.set(graphPathOf(WS_A), { mtimeMs: 6_000, size: 120 });
  const third = await manager.query({ workspace: WS_A, query: "n1" });
  assert.equal(third.cached, false, "图指纹变化后缓存失效");
  assert.equal(calls.length, 2);
  manager.dispose();
});

await test("缓存条目上限：超过 maxCacheEntries 淘汰最旧，不无界增长", async () => {
  const stat = memoryStat({ [graphPathOf(WS_A)]: { mtimeMs: 5_000, size: 100 } });
  const { runner } = fakeRunner((request) => res({ stdout: "NODE " + (request.args[1] ?? "") }));
  const manager = makeManager({ runner, statFile: stat.statFile, extra: { maxCacheEntries: 2 } });
  for (const q of ["q1", "q2", "q3"]) {
    await manager.query({ workspace: WS_A, query: q });
  }
  assert.ok(manager.cacheSize() <= 2, "缓存条目不超过上限：" + manager.cacheSize());
  manager.dispose();
});

await test("CLI 缺失：missing-cli + 安装提示 + 原生回退，不自行下载", async () => {
  const stat = memoryStat({ [graphPathOf(WS_A)]: { mtimeMs: 5_000, size: 100 } });
  const { runner } = fakeRunner(() => res({ code: null, errorCode: "ENOENT", errorMessage: "spawn graphify ENOENT" }));
  const manager = makeManager({ runner, statFile: stat.statFile });

  const queried = await manager.query({ workspace: WS_A, query: "foo" });
  assert.equal(queried.state, "missing-cli");
  assert.match(queried.hint ?? "", /grep/);
  assert.match(queried.hint ?? "", /graphifyy/);

  const refreshed = await manager.refresh({ workspace: WS_A });
  assert.equal(refreshed.state, "missing-cli");
  assert.match(refreshed.message, /不会自行下载/);

  const status = await manager.status(WS_A);
  assert.equal(status.cliAvailable, "no", "status 如实报告已观测到的 CLI 缺失");
  manager.dispose();
});

await test("超时：query / refresh 都返回 timeout 并保留诊断入口", async () => {
  const stat = memoryStat({ [graphPathOf(WS_A)]: { mtimeMs: 5_000, size: 100 } });
  const { runner } = fakeRunner(() => res({ code: null, timedOut: true, stderr: "still running..." }));
  const manager = makeManager({ runner, statFile: stat.statFile, extra: { queryTimeoutMs: 5, refreshTimeoutMs: 5 } });

  const queried = await manager.query({ workspace: WS_A, query: "foo" });
  assert.equal(queried.state, "timeout");
  assert.match(queried.message, /超时/);

  const refreshed = await manager.refresh({ workspace: WS_A, mode: "incremental" });
  assert.equal(refreshed.state, "timeout");
  assert.deepEqual(refreshed.operation, "incremental");
  manager.dispose();
});

await test("退出码：3 歧义（列出候选）/ 4 无匹配 / 其他非零记 command-error", async () => {
  const stat = memoryStat({ [graphPathOf(WS_A)]: { mtimeMs: 5_000, size: 100 } });
  let mode: "ambiguous" | "no-match" | "boom" = "ambiguous";
  const { runner } = fakeRunner(() => {
    if (mode === "ambiguous") return res({ code: 3, stdout: "Multiple matches:\n- src/a.ts:Foo\n- src/b.ts:Foo\n" });
    if (mode === "no-match") return res({ code: 4, stdout: "" });
    return res({ code: 2, stderr: "error: unknown option '--graph'" });
  });
  const manager = makeManager({ runner, statFile: stat.statFile });

  const ambiguous = await manager.query({ workspace: WS_A, query: "Foo" });
  assert.equal(ambiguous.state, "ambiguous");
  assert.equal(ambiguous.ok, false);
  assert.deepEqual(ambiguous.candidates, ["src/a.ts:Foo", "src/b.ts:Foo"], "表头行被丢弃，只留候选");
  assert.match(ambiguous.hint ?? "", /限定名/);

  mode = "no-match";
  const noMatch = await manager.query({ workspace: WS_A, query: "Nope" });
  assert.equal(noMatch.state, "no-match");
  assert.match(noMatch.hint ?? "", /索引过期/);

  mode = "boom";
  const broken = await manager.query({ workspace: WS_A, query: "Foo" });
  assert.equal(broken.state, "command-error");
  assert.equal(broken.exitCode, 2);
  assert.match(broken.text, /unknown option/);
  assert.match(broken.hint ?? "", /--help/);
  manager.dispose();
});

await test("候选解析与文本裁剪是纯函数，行为可预期", () => {
  assert.deepEqual(parseCandidates("", ""), []);
  assert.deepEqual(
    parseCandidates("1) a.ts:foo\n2) b.ts:foo\nNODE x\nEDGE y\n", ""),
    ["a.ts:foo", "b.ts:foo"],
  );
  const short = clampOutput("abc", 100);
  assert.equal(short.truncated, false);
  assert.equal(short.text, "abc");
  const clamped = clampOutput("x".repeat(1000), 100);
  assert.ok(clamped.text.length <= 100);
  assert.equal(clamped.truncated, true);
  assert.equal(clamped.fullChars, 1000);
  assert.ok(clamped.keptChars < 1000);
});

await test("status：索引存在也只报 index-only，refresh 成功后才允许宣称已验证", async () => {
  const stat = memoryStat({ [graphPathOf(WS_A)]: { mtimeMs: 9_000, size: 64 } });
  const { runner } = fakeRunner(() => res({ stdout: "ok" }));
  const manager = makeManager({ runner, statFile: stat.statFile });

  const before = await manager.status(WS_A);
  assert.equal(before.state, "ready");
  assert.equal(before.freshness, "index-only", "有索引 ≠ 内容最新");
  assert.match(before.message, /不保证内容最新/);
  assert.equal(before.index?.size, 64);
  assert.equal(before.index?.ageMs, 1_000);

  const refreshed = await manager.refresh({ workspace: WS_A });
  assert.equal(refreshed.state, "updated", "已有图时 auto 走增量：update . --no-cluster");
  const after = await manager.status(WS_A);
  assert.equal(after.freshness, "verified-by-refresh");
  assert.equal(after.verifiedAtMs, 10_000);

  // 图指纹变了 → 不能再宣称已验证。
  stat.files.set(graphPathOf(WS_A), { mtimeMs: 9_500, size: 80 });
  const drifted = await manager.status(WS_A);
  assert.equal(drifted.freshness, "index-only");
  manager.dispose();
});

await test("dispose：中止在途刷新、清空缓存、之后调用一律 disposed", async () => {
  const stat = memoryStat({ [graphPathOf(WS_A)]: { mtimeMs: 5_000, size: 100 } });
  let cancelled = false;
  const { runner } = fakeRunner((request) => {
    if (request.args[0] === "query") return res({ stdout: "NODE foo" });
    return new Promise<GraphifyRunnerResult>((done) => {
      request.onCancel(() => {
        cancelled = true;
        done(res({ code: null, errorMessage: "已取消" }));
      });
    });
  });
  const manager = makeManager({ runner, statFile: stat.statFile });
  await manager.query({ workspace: WS_A, query: "foo" }); // 先填一条缓存（会被 dispose 清掉）

  const inFlight = manager.refresh({ workspace: WS_A, mode: "build" });
  await delay(10);
  manager.dispose();
  const aborted = await inFlight;
  assert.equal(cancelled, true, "dispose 必须调用 runner 的取消钩子");
  assert.equal(aborted.state, "disposed");
  assert.equal(aborted.ok, false);
  assert.equal(manager.cacheSize(), 0);
  assert.equal(manager.workspaceCount(), 0);
  assert.equal(manager.isDisposed(), true);

  assert.equal((await manager.query({ workspace: WS_A, query: "foo" })).state, "disposed");
  assert.equal((await manager.refresh({ workspace: WS_A })).state, "disposed");
  assert.equal((await manager.status(WS_A)).state, "disposed");
  assert.equal((await manager.probe({ workspace: WS_A })).state, "disposed");
});

await test("工厂函数与只读探测：--version 成功、缺失 CLI 时 missing-cli", async () => {
  const stat = memoryStat();
  let installed = true;
  const { runner, calls } = fakeRunner(() =>
    installed ? res({ stdout: "graphify 8.0.1" }) : res({ code: null, errorCode: "ENOENT", errorMessage: "ENOENT" }));
  const manager = createGraphifyManager({ runner, statFile: stat.statFile, resolveWorkspace: pureResolve });
  const ok = await manager.probe({ workspace: WS_A });
  assert.equal(ok.state, "ok");
  assert.equal(ok.text, "graphify 8.0.1");
  assert.deepEqual(calls[0].args, ["--version"]);
  assert.equal(calls[0].cwd, WS_A);

  installed = false;
  const missing = await manager.probe({ workspace: WS_A, kind: "help" });
  assert.equal(missing.state, "missing-cli");
  assert.deepEqual(calls[1].args, ["--help"]);
  manager.dispose();
});

// ---------------------------------------------------------------------------
// 并发 / 生命周期 / 真实进程边界（审查 P2 的回归测试）
// ---------------------------------------------------------------------------

await test("交错时序：query 在跑时 refresh 等它退出，期间新 query 返回 building", async () => {
  const stat = memoryStat({ [graphPathOf(WS_A)]: { mtimeMs: 5_000, size: 100 } });
  const events: string[] = [];
  let releaseQuery: (() => void) | undefined;
  let hanging = false;
  const { runner } = fakeRunner(async (request) => {
    if (request.args[0] === "query" && request.args[1] === "hang") {
      hanging = true;
      events.push("query:start");
      await new Promise<void>((done) => { releaseQuery = done; });
      events.push("query:end");
      return res({ stdout: "NODE a" });
    }
    if (request.args[0] === "query") return res({ stdout: "NODE seed" });
    events.push("refresh:start");
    await delay(5);
    stat.files.set(graphPathOf(WS_A), { mtimeMs: 6_000, size: 120 });
    events.push("refresh:end");
    return res({ stdout: "updated" });
  });
  const manager = makeManager({ runner, statFile: stat.statFile });

  // 先落一条缓存：刷新开始必须立即失效，避免用旧图冒充刷新后的事实。
  const seeded = await manager.query({ workspace: WS_A, query: "seed" });
  assert.equal(seeded.state, "ok");
  assert.ok(manager.cacheSize() >= 1);

  const pending = manager.query({ workspace: WS_A, query: "hang" });
  await delay(10);
  assert.equal(hanging, true, "查询进程必须先跑起来");

  const refreshStarted = manager.refresh({ workspace: WS_A });
  // beginRefresh 的同步段：占位 + 清缓存，都在同一个 tick 完成。
  assert.equal(manager.cacheSize(), 0, "刷新开始即清本 workspace 缓存");
  await delay(15);
  assert.deepEqual(events, ["query:start"], "refresh 不得在活跃查询结束前启动：" + events.join(","));

  const blocked = await manager.query({ workspace: WS_A, query: "later" });
  assert.equal(blocked.state, "building", "刷新占位期间拒绝新查询");

  releaseQuery?.();
  const [queried, refreshed] = await Promise.all([pending, refreshStarted]);
  assert.equal(queried.state, "ok");
  assert.equal(refreshed.ok, true);
  assert.deepEqual(events, ["query:start", "query:end", "refresh:start", "refresh:end"], "写必须发生在读结束之后");
  manager.dispose();
});

await test("并发不限制也不破读写协调：同 workspace 的 refresh 等全部活跃 query 退出后才写", async () => {
  const stat = memoryStat({ [graphPathOf(WS_A)]: { mtimeMs: 5_000, size: 100 } });
  const events: string[] = [];
  const releases: Array<() => void> = [];
  const { runner } = fakeRunner(async (request) => {
    if (request.args[0] === "query") {
      const name = request.args[1] ?? "?";
      events.push("query:" + name);
      await new Promise<void>((done) => { releases.push(done); });
      events.push("query-end:" + name);
      return res({ stdout: "NODE " + name });
    }
    events.push("refresh:start");
    stat.files.set(graphPathOf(WS_A), { mtimeMs: 7_000, size: 130 });
    events.push("refresh:end");
    return res({ stdout: "updated" });
  });
  const manager = makeManager({ runner, statFile: stat.statFile });
  const queries = ["a", "b", "c"].map((q) => manager.query({ workspace: WS_A, query: q }));
  await delay(15);
  assert.equal(releases.length, 3, "三个 distinct query 必须同时跑起来（默认不限制）：" + releases.length);

  const refreshStarted = manager.refresh({ workspace: WS_A });
  await delay(10);
  assert.ok(!events.includes("refresh:start"), "有活跃 query 时 refresh 不得开始写：" + events.join(","));
  const blocked = await manager.query({ workspace: WS_A, query: "d" });
  assert.equal(blocked.state, "building", "刷新占位期间新查询必须被拒，避免读到半图");

  for (const release of releases) release();
  const [queryResults, refreshed] = await Promise.all([Promise.all(queries), refreshStarted]);
  assert.deepEqual(queryResults.map((r) => r.state), ["ok", "ok", "ok"]);
  assert.equal(refreshed.ok, true);
  const refreshIndex = events.indexOf("refresh:start");
  assert.equal(refreshIndex, events.length - 2, "写必须发生在全部读结束之后：" + events.join(","));
  assert.ok(
    events.slice(0, refreshIndex).every((event) => event.startsWith("query")),
    "refresh 之前只允许 query 事件：" + events.join(","),
  );
  manager.dispose();
});

await test("不同 workspace 的刷新互不阻塞（等 query 只限本 workspace）", async () => {
  const stat = memoryStat({
    [graphPathOf(WS_A)]: { mtimeMs: 5_000, size: 100 },
    [graphPathOf(WS_B)]: { mtimeMs: 5_000, size: 200 },
  });
  const events: string[] = [];
  let releaseA: (() => void) | undefined;
  const { runner } = fakeRunner(async (request) => {
    if (request.args[0] === "query") {
      events.push("queryA:start");
      await new Promise<void>((done) => { releaseA = done; });
      events.push("queryA:end");
      return res({ stdout: "NODE a" });
    }
    events.push("refresh:" + (request.cwd === WS_A ? "A" : "B"));
    return res({ stdout: "ok" });
  });
  const manager = makeManager({ runner, statFile: stat.statFile, extra: { maxConcurrentBuilds: 2 } });
  const pendingQuery = manager.query({ workspace: WS_A, query: "a" });
  await delay(10);
  const refreshB = await manager.refresh({ workspace: WS_B });
  assert.equal(refreshB.ok, true, "B 的刷新不该被 A 的查询拖住");
  assert.ok(events.includes("refresh:B"));
  releaseA?.();
  await pendingQuery;
  manager.dispose();
});

await test("在途合并：并发相同 query 只跑一次 CLI", async () => {
  const stat = memoryStat({ [graphPathOf(WS_A)]: { mtimeMs: 5_000, size: 100 } });
  let running = 0;
  let peak = 0;
  const { runner, calls } = fakeRunner(async () => {
    running += 1;
    peak = Math.max(peak, running);
    await delay(20);
    running -= 1;
    return res({ stdout: "NODE x" });
  });
  const manager = makeManager({ runner, statFile: stat.statFile });
  const results = await Promise.all(
    Array.from({ length: 3 }, () => manager.query({ workspace: WS_A, query: "same" })),
  );
  assert.equal(calls.length, 1, "同 workspace + query + 预算 + 图代次只允许一个进程");
  assert.equal(peak, 1, "在途合并后不应有并行进程");
  assert.ok(results.every((r) => r.state === "ok"));
  manager.dispose();
});

await test("默认查询并发不限制：MAX_CONCURRENT_QUERIES_DEFAULT=0（无上限），distinct query 全部并发且不排队", async () => {
  // 纯函数层：0 / undefined / 负数 / NaN 一律归一为「不限制」，绝不用大魔数冒充无限。
  assert.equal(MAX_CONCURRENT_QUERIES_DEFAULT, 0, "默认值必须是 0，不能是 MAX_SAFE_INTEGER 之类的大魔数");
  assert.equal(normalizeMaxConcurrentQueries(undefined), 0, "未配置 = 不限制");
  assert.equal(normalizeMaxConcurrentQueries(0), 0, "0 = 不限制");
  assert.equal(normalizeMaxConcurrentQueries(-3), 0, "负数 = 不限制");
  assert.equal(normalizeMaxConcurrentQueries(Number.NaN), 0, "NaN = 不限制");
  assert.equal(normalizeMaxConcurrentQueries(2), 2, "显式正整数仍然可以限流");
  assert.equal(normalizeMaxConcurrentQueries(1.9), 1, "小数向下取整");

  // 行为层：默认管理器 + 12 个 distinct query 必须同时跑，且没有一次 busy。
  const stat = memoryStat({ [graphPathOf(WS_A)]: { mtimeMs: 5_000, size: 100 } });
  let running = 0;
  let peak = 0;
  const { runner, calls } = fakeRunner(async () => {
    running += 1;
    peak = Math.max(peak, running);
    await delay(20);
    running -= 1;
    return res({ stdout: "NODE" });
  });
  // 故意把队列上限压到 0、等待超时压到 1ms：若实现真的经过有界队列，这些 query 必然被 busy 拒绝。
  const manager = makeManager({
    runner,
    statFile: stat.statFile,
    extra: { maxQueuedQueries: 0, queryQueueWaitMs: 1 },
  });
  const total = 12;
  const results = await Promise.all(
    Array.from({ length: total }, (_, i) => manager.query({ workspace: WS_A, query: "distinct-" + i })),
  );
  assert.equal(calls.length, total, "每个 distinct query 都必须真的 spawn：" + calls.length);
  assert.equal(peak, total, "默认必须允许全部查询同时进行（实测峰值 " + peak + "）");
  assert.deepEqual(
    results.map((r) => r.state),
    Array.from({ length: total }, () => "ok"),
    "不得出现 busy：队列上限 0 也不该影响「默认不限制」",
  );
  manager.dispose();
});

await test("并发上限：不同 query 的活跃进程数不超过 maxConcurrentQueries", async () => {
  const stat = memoryStat({ [graphPathOf(WS_A)]: { mtimeMs: 5_000, size: 100 } });
  let running = 0;
  let peak = 0;
  const { runner, calls } = fakeRunner(async () => {
    running += 1;
    peak = Math.max(peak, running);
    await delay(15);
    running -= 1;
    return res({ stdout: "NODE" });
  });
  const manager = makeManager({
    runner,
    statFile: stat.statFile,
    extra: { maxConcurrentQueries: 2, maxQueuedQueries: 8, queryQueueWaitMs: 2_000 },
  });
  const results = await Promise.all(
    ["q1", "q2", "q3", "q4", "q5"].map((q) => manager.query({ workspace: WS_A, query: q })),
  );
  assert.equal(calls.length, 5);
  assert.equal(peak, 2, "峰值必须是上限 2，实测 " + peak);
  assert.ok(results.every((r) => r.state === "ok"));
  manager.dispose();
});

await test("队列有界：排满返回 busy；dispose 唤醒等待者不挂起", async () => {
  const stat = memoryStat({ [graphPathOf(WS_A)]: { mtimeMs: 5_000, size: 100 } });
  const { runner, calls } = fakeRunner(
    (request) =>
      new Promise<GraphifyRunnerResult>((done) => {
        request.onCancel(() => done(res({ code: null, errorMessage: "已取消" })));
      }),
  );
  const manager = makeManager({
    runner,
    statFile: stat.statFile,
    extra: { maxConcurrentQueries: 1, maxQueuedQueries: 1, queryQueueWaitMs: 60_000 },
  });
  const first = manager.query({ workspace: WS_A, query: "a" });
  await delay(5);
  const queued = manager.query({ workspace: WS_A, query: "b" });
  await delay(5);
  const overflow = await manager.query({ workspace: WS_A, query: "c" });
  assert.equal(overflow.state, "busy", "队列满必须立刻 busy，不无限堆积");
  assert.equal(calls.length, 1, "只有第一个查询真的启动");

  manager.dispose();
  const [firstResult, queuedResult] = await Promise.all([first, queued]);
  assert.equal(queuedResult.state, "disposed", "等槽位的查询必须被 dispose 唤醒");
  assert.notEqual(queuedResult.ok, true);
  assert.ok(firstResult !== undefined);
});

await test("刷新失败不得继续宣称已验证：freshness 回落 index-only", async () => {
  const stat = memoryStat({ [graphPathOf(WS_A)]: { mtimeMs: 9_000, size: 64 } });
  let failing = false;
  const { runner } = fakeRunner(() =>
    failing ? res({ code: 1, stderr: "boom" }) : res({ stdout: "ok" }));
  const manager = makeManager({ runner, statFile: stat.statFile });
  const good = await manager.refresh({ workspace: WS_A });
  assert.equal(good.ok, true);
  assert.equal((await manager.status(WS_A)).freshness, "verified-by-refresh");

  failing = true;
  const bad = await manager.refresh({ workspace: WS_A });
  assert.equal(bad.ok, false);
  assert.equal(bad.state, "command-error");
  const after = await manager.status(WS_A);
  assert.equal(after.freshness, "index-only", "失败的刷新必须清掉上一次的验证状态");
  assert.equal(after.verifiedAtMs, undefined);
  manager.dispose();
});

await test("default runner 钉住 GRAPHIFY_OUT / GRAPHIFY_MAX_WORKERS 并删除父进程 GRAPHIFY_FORCE", async () => {
  // 纯函数层：默认钉住 graphify-out + 1 个 AST worker；显式上调仍夹到上限 2。
  const base = buildRunnerEnv();
  assert.equal(base.GRAPHIFY_OUT, "graphify-out", "继承的绝对路径 GRAPHIFY_OUT 会把图写到 workspace 之外");
  assert.equal(base.GRAPHIFY_MAX_WORKERS, "1", "update 阶段没有 --max-workers flag，只能靠这个 env 限制");
  const widened = buildRunnerEnv({ graphDirName: "custom-out", maxWorkers: 9 });
  assert.equal(widened.GRAPHIFY_OUT, "custom-out");
  assert.equal(widened.GRAPHIFY_MAX_WORKERS, "2", "显式上调仍夹到上限 2");
  assert.ok(Object.keys(widened).length > 1, "其余 env 必须原样继承，不能清空环境");

  // 真实 spawn：父进程 env 被污染时，子进程仍必须看到钉住值，且看不到 GRAPHIFY_FORCE。
  const prevOut = process.env.GRAPHIFY_OUT;
  const prevWorkers = process.env.GRAPHIFY_MAX_WORKERS;
  const prevForce = process.env.GRAPHIFY_FORCE;
  process.env.GRAPHIFY_OUT = "/elsewhere/graphify-out";
  process.env.GRAPHIFY_MAX_WORKERS = "8";
  // 官方 0.9.123：GRAPHIFY_FORCE 是「跳过 SHA 增量缓存、强制全量重建」的真值开关（非空即开）。
  process.env.GRAPHIFY_FORCE = "1";
  try {
    assert.ok(!("GRAPHIFY_FORCE" in buildRunnerEnv()), "父进程的 GRAPHIFY_FORCE 必须被删除（而非置空/置 0）");
    const script = "process.stdout.write(JSON.stringify({out:process.env.GRAPHIFY_OUT,workers:process.env.GRAPHIFY_MAX_WORKERS,force:process.env.GRAPHIFY_FORCE===undefined?null:process.env.GRAPHIFY_FORCE,keys:Object.keys(process.env).length}))";
    const result = await createDefaultRunner()({
      command: process.execPath,
      args: ["-e", script],
      cwd: process.cwd(),
      timeoutMs: 20_000,
      maxOutputChars: 4_000,
      onCancel: () => {},
    });
    assert.equal(result.code, 0, result.stderr);
    const reported = JSON.parse(result.stdout) as { out: string; workers: string; force: string | null; keys: number };
    assert.equal(reported.out, "graphify-out", "子进程不得继承父进程的 GRAPHIFY_OUT");
    assert.equal(reported.workers, "1", "子进程不得继承父进程的 GRAPHIFY_MAX_WORKERS");
    assert.equal(
      reported.force,
      null,
      "子进程绝不能继承 GRAPHIFY_FORCE：否则每次增量 update 都退化成全量重建",
    );
    assert.ok(reported.keys > 1, "其余 env（PATH 等）必须继续继承：" + reported.keys);
  } finally {
    if (prevOut === undefined) delete process.env.GRAPHIFY_OUT;
    else process.env.GRAPHIFY_OUT = prevOut;
    if (prevWorkers === undefined) delete process.env.GRAPHIFY_MAX_WORKERS;
    else process.env.GRAPHIFY_MAX_WORKERS = prevWorkers;
    if (prevForce === undefined) delete process.env.GRAPHIFY_FORCE;
    else process.env.GRAPHIFY_FORCE = prevForce;
  }
});

await test("真实 default runner：输出超上限时如实报截断，尾部 TRUNCATED 不丢", async () => {
  const runner = createDefaultRunner();
  const script = "process.stdout.write('N'.repeat(5000)); process.stdout.write('\\nTRUNCATED\\n');";
  const result = await runner({
    command: process.execPath,
    args: ["-e", script],
    cwd: process.cwd(),
    timeoutMs: 20_000,
    maxOutputChars: 600,
    onCancel: () => {},
  });
  assert.equal(result.code, 0);
  assert.equal(result.timedOut, false);
  assert.ok((result.droppedStdoutChars ?? 0) > 0, "真实溢出必须记录 dropped：" + result.droppedStdoutChars);
  assert.ok(result.stdout.length <= 600, "采集长度受上限限制：" + result.stdout.length);
  assert.match(result.stdout, /TRUNCATED/, "尾部标记必须保留（不能只留头）");

  const clamped = mergeRunnerTruncation(clampOutput(result.stdout, 600), result.droppedStdoutChars ?? 0);
  assert.equal(clamped.truncated, true, "不得在真实截断时谎报 truncated=false");
  assert.equal(clamped.fullChars, 5000 + "\nTRUNCATED\n".length, "fullChars 必须是 CLI 真实输出长度");
  assert.equal(mergeRunnerTruncation(clampOutput("abc", 100), 0).truncated, false, "未截断时不得虚报");
});

await test("真实 default runner：timeout 终止整棵进程树（含派生的孙进程）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cohub-graphify-tree-"));
  const grandPath = join(dir, "grand.cjs");
  const parentPath = join(dir, "parent.cjs");
  await writeFile(grandPath, "setInterval(() => {}, 1000);\n", "utf8");
  await writeFile(
    parentPath,
    [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const grand = spawn(process.execPath, [path.join(__dirname, 'grand.cjs')], { stdio: 'ignore' });",
      "fs.writeFileSync(path.join(process.argv[2], 'grand.pid'), String(grand.pid));",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
    "utf8",
  );

  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  try {
    const runner = createDefaultRunner();
    const started = Date.now();
    const result = await runner({
      command: process.execPath,
      args: [parentPath, dir],
      cwd: dir,
      timeoutMs: 800,
      maxOutputChars: 1_000,
      onCancel: () => {},
    });
    const elapsed = Date.now() - started;
    assert.equal(result.timedOut, true, "必须报超时");
    // Windows 上 taskkill /T /F 强杀后 Node 可能上报非 0 退出码（而不是 null），
    // 关键语义是「没有正常退出」，不是恰好为 null。
    assert.ok(result.code === null || result.code !== 0, "被强杀的进程不应报成功退出码：" + result.code);
    assert.ok(elapsed < 10_000, "超时必须及时返回，不能被后代管道吊住：" + elapsed);

    const fsPromises = await import("node:fs/promises");
    const rawPid = await fsPromises.readFile(join(dir, "grand.pid"), "utf8").catch(() => "");
    const grandPid = Number(rawPid.trim());
    assert.ok(Number.isInteger(grandPid) && grandPid > 0, "夹具必须写回孙进程 pid，实际：" + rawPid);
    // taskkill /T 是异步派生的：给它一点时间落地，再轮询确认孙进程确实退出。
    let alive = true;
    for (let i = 0; i < 20; i += 1) {
      await delay(100);
      alive = isAlive(grandPid);
      if (!alive) break;
    }
    assert.equal(alive, false, "父进程退出不代表孙进程退出：孙进程 " + grandPid + " 仍存活");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

if (failures > 0) {
  console.error("\ngraphify: " + failures + " 个测试失败");
  process.exit(1);
}
console.log("\ngraphify: all tests passed");
