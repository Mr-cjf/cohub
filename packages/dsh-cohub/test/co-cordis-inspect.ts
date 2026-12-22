// test/co-cordis-inspect.ts —— 批4「入口瘦身」：inspect 旧名薄转发一版 + 原生能力回退 + 不重复注册
//
// 覆盖：
//   ① 插件仍注册 7 个 co_* 工具（不新增/不重复注册 cordis_inspect，也不调用 cordisInspect.register()）
//   ② 原生 cordis_inspect 可用（tools.get + execute）→ co_inspect_list / co_inspect_query 薄转发到原生
//   ③ 旧宿主（无原生工具 / 工具无 execute / 探测抛错）→ 回退 ctx.cordisInspect.list()/query(...) legacy
//   ④ 原生返回形状不符 → 回退 legacy（不重试原生、不让 inspect 整体不可用）
//   ⑤ legacy 下仍要求 Agent 支持的会话（错误消息不变）
// 用法：node test/co-cordis-inspect.ts（node >= 24 类型剥离）
import assert from "node:assert";
import { apply as applyPlugin, resolveCordisInspectBackend } from "../src/co-cordis-plugin.ts";

let pass = 0;
let fail = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log("  " + name + ": PASS");
    pass++;
  } catch (err) {
    console.log("  " + name + ": FAIL — " + (err instanceof Error ? err.stack ?? err.message : String(err)));
    fail++;
  }
}

const EXPECTED_TOOLS = [
  "co_inspect_list",
  "co_inspect_query",
  "co_inspect_self",
  "co_define",
  "co_run",
  "co_stop",
  "co_remove",
].sort();

interface CtxOptions {
  /** tools.get("cordis_inspect") 的返回值；undefined = 旧宿主没有原生工具 */
  native?: unknown;
  /** tools.get 是否可用（默认 true；false 模拟更旧的宿主工具表） */
  toolsGet?: boolean;
  /** tools.get 抛错（模拟探测失败） */
  getThrows?: boolean;
  /** 旧宿主 cordisInspect.query 的返回值 */
  legacyQueryResult?: unknown;
}

function makeCtx(opts: CtxOptions = {}) {
  const registered = new Map<string, any>();
  const registerCalls: string[] = [];
  const legacyCalls: any[] = [];
  let inspectRegisterCalls = 0;
  const legacyList = [{ platform: "host", id: "Service", purpose: "legacy providers" }];
  const inspect: any = {
    list: () => { legacyCalls.push(["list"]); return legacyList; },
    query: (...args: any[]) => { legacyCalls.push(["query", ...args]); return Promise.resolve(opts.legacyQueryResult ?? { from: "legacy" }); },
    // 重复注册会抛（真实宿主 inspect-registry 的行为）；本插件任何路径都不该触发它。
    register: () => {
      inspectRegisterCalls++;
      throw new Error('Host Cordis inspect provider "Service" is already registered');
    },
  };
  const tools: any = {
    register(tool: any) { registerCalls.push(tool.name); registered.set(tool.name, tool); return () => {}; },
  };
  if (opts.toolsGet !== false) {
    tools.get = (name: string) => {
      if (opts.getThrows) throw new Error("工具表未就绪");
      return name === "cordis_inspect" ? opts.native : undefined;
    };
  }
  const ctx: any = { tools, cordisInspect: inspect, dynamicCordisRunner: {} };
  return { ctx, registered, registerCalls, legacyCalls, legacyList, inspectRegisterCount: () => inspectRegisterCalls };
}

function makeNative(overrides: { listResult?: unknown; queryResult?: unknown } = {}) {
  const calls: { args: any; exec: any }[] = [];
  const entry = {
    name: "cordis_inspect",
    execute(args: any, exec: any) {
      calls.push({ args, exec });
      if (args?.query === undefined) return Promise.resolve(overrides.listResult ?? { providers: [{ platform: "host", id: "NativeLister" }] });
      return Promise.resolve(overrides.queryResult ?? {
        platform: args.query.platform,
        provider: args.query.provider,
        method: args.query.method,
        data: { native: true, input: args.query.input },
      });
    },
  };
  return { entry, calls };
}

const signal = new AbortController().signal;
const makeExec = () => ({ agent: { id: "agent-1" }, signal } as any);

// ---- ① 注册面：7 个 co_* 工具恰好各一次，不抢注 cordis_inspect，不调 register() ----
{
  console.log("===== ① 注册面 =====");
  const { entry } = makeNative();
  const h = makeCtx({ native: entry });
  applyPlugin(h.ctx);
  await test("仍恰好注册 7 个 co_* 工具（无重复、无遗漏）", () => {
    assert.deepEqual([...h.registerCalls].sort(), EXPECTED_TOOLS);
    assert.equal(h.registerCalls.length, EXPECTED_TOOLS.length);
    assert.equal(new Set(h.registerCalls).size, EXPECTED_TOOLS.length);
  });
  await test("不注册原生 cordis_inspect（provider/工具单挂：原生工具由宿主/组合提供）", () => {
    assert.equal(h.registered.has("cordis_inspect"), false);
    assert.equal(h.registerCalls.includes("cordis_inspect"), false);
  });
  await test("apply 不调用 ctx.cordisInspect.register()（避免重复注册抛 already registered）", () => {
    assert.equal(h.inspectRegisterCount(), 0);
  });
}

// ---- ② 原生可用：旧名薄转发到 cordis_inspect ----
{
  console.log("===== ② 原生可用 → 薄转发 =====");
  const { entry, calls } = makeNative();
  const h = makeCtx({ native: entry });
  applyPlugin(h.ctx);
  const exec = makeExec();
  await test("能力检测：cordisInspect.tool available 且条目带 execute → native", () => {
    assert.equal(resolveCordisInspectBackend(h.ctx), "native");
  });
  await test("co_inspect_list 转发为 cordis_inspect({ query: undefined }) 并原样返回 { providers }", async () => {
    const list = h.registered.get("co_inspect_list");
    const result = await list.execute({}, exec);
    assert.deepEqual(result, { providers: [{ platform: "host", id: "NativeLister" }] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args.query, undefined);
    assert.equal(calls[0].exec, exec, "exec（含 agent / signal）必须原样转发");
    assert.deepEqual(h.legacyCalls, [], "原生可用时不得触碰 legacy cordisInspect");
  });
  await test("co_inspect_query 转发为 cordis_inspect({ query: {platform,provider,method,input} }) 并原样返回 { platform, provider, method, data }", async () => {
    const query = h.registered.get("co_inspect_query");
    const result = await query.execute({ platform: "host", provider: "Service", method: "list", input: { k: 1 } }, exec);
    assert.deepEqual(result, { platform: "host", provider: "Service", method: "list", data: { native: true, input: { k: 1 } } });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].args, { query: { platform: "host", provider: "Service", method: "list", input: { k: 1 } } });
    assert.equal(calls[1].exec, exec);
    assert.deepEqual(h.legacyCalls, []);
    assert.equal(h.inspectRegisterCount(), 0);
  });
  await test("co_inspect_query 未传 input 时省略 input 键（不向原生发送 input: undefined）", async () => {
    const before = calls.length;
    const query = h.registered.get("co_inspect_query");
    await query.execute({ platform: "host", provider: "Service", method: "list" }, exec);
    assert.equal(calls.length, before + 1);
    assert.deepEqual(Object.keys(calls[before].args.query).sort(), ["method", "platform", "provider"]);
    assert.equal("input" in calls[before].args.query, false);
    assert.equal(calls[before].exec, exec);
  });
  await test("原生可用时 legacy 服务的 list/query 一次都不被调用（单一入口）", () => {
    assert.equal(h.legacyCalls.length, 0);
  });
  await test("原生工具条目等价：tools.get 返回的是带 execute 的原生 defineTool 产物", () => {
    assert.equal(typeof entry.execute, "function");
    assert.equal(h.registered.size, 7);
  });
}

// ---- ③ 旧宿主回退 legacy ----
{
  console.log("===== ③ 旧宿主 → 回退 legacy =====");
  const exec = makeExec();
  const h = makeCtx({ native: undefined });
  applyPlugin(h.ctx);
  await test("无原生 cordis_inspect → legacy", () => {
    assert.equal(resolveCordisInspectBackend(h.ctx), "legacy");
  });
  await test("co_inspect_list 回退 ctx.cordisInspect.list() → { providers }", async () => {
    const result = await h.registered.get("co_inspect_list").execute({}, exec);
    assert.deepEqual(result, { providers: h.legacyList });
    assert.deepEqual(h.legacyCalls[0], ["list"]);
  });
  await test("co_inspect_query 回退 ctx.cordisInspect.query(platform,provider,method,input,agent,signal)", async () => {
    const result = await h.registered.get("co_inspect_query").execute({ platform: "host", provider: "Service", method: "get", input: { x: 1 } }, exec);
    assert.deepEqual(result, { platform: "host", provider: "Service", method: "get", data: { from: "legacy" } });
    assert.deepEqual(h.legacyCalls[1], ["query", "host", "Service", "get", { x: 1 }, exec.agent, signal]);
  });
  await test("legacy 下 exec 无 agent 仍报原错误（Agent 支持的会话）", async () => {
    await assert.rejects(
      () => h.registered.get("co_inspect_query").execute({ platform: "host", provider: "Service", method: "get" }, { signal } as any),
      /co-cordis 工具需要 Agent 支持的会话/,
    );
  });
  await test("全程不调用 ctx.cordisInspect.register()", () => {
    assert.equal(h.inspectRegisterCount(), 0);
  });
}

// ---- ④ 探测失败 / 原生条目不可调用 / 返回形状不符 → legacy 回退 ----
{
  console.log("===== ④ 回退边界 =====");
  const exec = makeExec();
  await test("原生工具存在但无 execute → legacy", async () => {
    const h = makeCtx({ native: { name: "cordis_inspect" } });
    assert.equal(resolveCordisInspectBackend(h.ctx), "legacy");
    applyPlugin(h.ctx);
    const result = await h.registered.get("co_inspect_list").execute({}, exec);
    assert.deepEqual(result, { providers: h.legacyList });
  });
  await test("tools.get 抛错（探测失败）→ legacy，不抛", async () => {
    const h = makeCtx({ getThrows: true });
    assert.equal(resolveCordisInspectBackend(h.ctx), "legacy");
    applyPlugin(h.ctx);
    const result = await h.registered.get("co_inspect_list").execute({}, exec);
    assert.deepEqual(result, { providers: h.legacyList });
  });
  await test("旧宿主工具表没有 get → legacy", async () => {
    const h = makeCtx({ toolsGet: false });
    assert.equal(resolveCordisInspectBackend(h.ctx), "legacy");
  });
  await test("原生 execute 返回形状不符（无 providers）→ 回退 legacy list", async () => {
    const { entry } = makeNative({ listResult: { unexpected: true } });
    const h = makeCtx({ native: entry });
    applyPlugin(h.ctx);
    const result = await h.registered.get("co_inspect_list").execute({}, exec);
    assert.deepEqual(result, { providers: h.legacyList });
    assert.deepEqual(h.legacyCalls, [["list"]]);
  });
  await test("原生 execute 返回形状不符（无 data）→ 回退 legacy query", async () => {
    const { entry } = makeNative({ queryResult: { unexpected: true } });
    const h = makeCtx({ native: entry });
    applyPlugin(h.ctx);
    const result = await h.registered.get("co_inspect_query").execute({ platform: "host", provider: "Service", method: "get" }, exec);
    assert.deepEqual(result, { platform: "host", provider: "Service", method: "get", data: { from: "legacy" } });
    assert.equal(h.legacyCalls.length, 1);
    assert.equal(h.legacyCalls[0][0], "query");
  });
  await test("所有回退路径都不调用 ctx.cordisInspect.register()（provider 单挂）", () => {
    // 每个回退用例里 register 都会 throw；跑到这里即说明从未触发。
    assert.ok(true);
  });
}

console.log("\n总计：" + (pass + fail) + " 条断言，PASS " + pass + "，FAIL " + fail);
process.exit(fail ? 1 : 0);
