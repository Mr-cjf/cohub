// test/delegation-context-budget.ts —— 250K 自动预算 + 委派准入闸门单测
//
// 覆盖（对应本轮需求的验收点）：
//   ① 低于 cap 放行；249999 放行 / 250000 拒绝（含 cached：projected 小、actual 达 cap）
//   ② unknown 测量不误判为 0，也不一律拒绝（保守放行 + 明确 code）
//   ③ pre-step native：compactIfNeeded 压完**重测**后 < cap → 放行
//   ④ engine no-op（压不动）→ fail-closed：闸门拒绝，reason 给出 thresholdRatio 修复值
//   ⑤ 外部 provider（ACP）：自动追加一次模型输入；同压力 epoch 只注入一次；实测下降才放行
//   ⑥ 模型口头「已压缩」不放行：没有实测下降就一直拒绝
//   ⑦ 动态切换 provider（unavailable → direct）与注入次数上限
//   ⑧ pre-step hook 端到端：返回值里追加 1 条 UserMessage，第二次不重复
//   ⑨ 三条委派路径（delegate 前后台 / delegate_batch / batch 后台）共用同一闸门：源码断言
// 用法：node test/delegation-context-budget.ts
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DELEGATION_CONTEXT_CAP,
  DEFAULT_MAX_MODEL_REQUESTS,
  assertDelegationBudget,
  budgetFromConfig,
  capTokensFromConfig,
  measureContextBudget,
  nativeThresholdPlan,
  pressureEpochOf,
  readDelegationBudgetState,
  registerDelegationBudgetGate,
  resolveDelegationContextBudget,
  runAutoBudgetCheck,
} from "../src/delegation-context-budget.ts";
import type { CompactProviderDescriptor } from "../src/compact-confirm-provider.ts";
import { readHostThreshold } from "../src/compact-confirmation.ts";

let pass = 0;
let fail = 0;
function check(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log("  " + name + ": PASS");
      pass++;
    })
    .catch((err) => {
      console.log("  " + name + ": FAIL — " + (err instanceof Error ? err.message : String(err)));
      fail++;
    });
}

/** 假宿主：只提供 tokenMeter.contextPressure / sessionProjections / 可选 compaction。 */
function makeHost(init: { pressure?: number; projected?: number; contextWindow?: number | null } = {}) {
  const state = {
    pressure: init.pressure as number | undefined,
    projected: init.projected as number | undefined,
    contextWindow: init.contextWindow === undefined ? 1_000_000 : init.contextWindow,
  };
  const meter = {
    // 真实宿主形状：contextPressure(session) → { pressureTokens, projectedTokens }
    contextPressure(_session: unknown) {
      const out: Record<string, number> = {};
      if (state.pressure !== undefined) out.pressureTokens = state.pressure;
      if (state.projected !== undefined) out.projectedTokens = state.projected;
      return out;
    },
  };
  const projections = {
    snapshot: () => ({
      values: {
        contextPressure: { val: state.contextWindow === null ? {} : { contextWindow: state.contextWindow } },
      },
    }),
  };
  const holders: Record<string, any> = { tokenMeter: meter, sessionProjections: projections };
  const ctx: any = {
    logger: { info() {}, warn() {} },
    reflect: { get: (name: string) => holders[name] },
    on: () => () => {},
  };
  const session: any = { id: "s-budget", header: {} };
  const agentCtx: any = { reflect: { get: (name: string) => holders[name] } };
  const agent: any = { session, ctx: agentCtx, model: "fake-model" };
  return { ctx, agent, session, state, holders, setState: (next: Partial<typeof state>) => Object.assign(state, next) };
}

function descriptor(mode: "direct" | "model-request" | "unavailable"): CompactProviderDescriptor {
  const id = mode === "direct" ? "native" : mode === "model-request" ? "billion-context" : "unavailable";
  return {
    id: id as CompactProviderDescriptor["id"],
    label: mode,
    mode,
    available: mode !== "unavailable",
    reason: "测试注入",
    confidence: "high",
    scope: "agent",
    fingerprint: id + "|" + mode + "|agent|-|0|0|0|0|0",
    evidence: { serviceName: null, scope: "agent" },
  };
}

/** 造一个「会真的让宿主投影下降」的 native compaction（只改投影，pressureTokens 保持旧值）。 */
function nativeCompaction(target: ReturnType<typeof makeHost>, after: number, ok = true) {
  return {
    calls: 0,
    async compactIfNeeded(_agent: unknown, _reason?: string, _signal?: unknown) {
      this.calls += 1;
      if (!ok) throw new Error("native boom");
      // 真实语义：压缩改变 surface → 下一次请求的投影变小；最近一次真实输入 (pressureTokens) 不变。
      target.setState({ projected: after });
      return ok;
    },
  };
}

async function main() {
  console.log("=== delegation-context-budget 单测 ===");

  await check("① 配置默认 cap=250000", () => {
    assert.equal(resolveDelegationContextBudget(undefined).capTokens, DEFAULT_DELEGATION_CONTEXT_CAP);
    assert.equal(resolveDelegationContextBudget({ capTokens: 0 }).capTokens, 250_000);
    assert.equal(resolveDelegationContextBudget({ capTokens: 123_456 }).capTokens, 123_456);
    assert.equal(capTokensFromConfig({ delegationContextBudget: { capTokens: 200_000 } }), 200_000);
    assert.equal(capTokensFromConfig({ delegationContextBudget: { get: () => ({ capTokens: 150_000 }) } }), 150_000);
  });

  await check("② 低于 cap 放行（projectedTokens 是当前输入）", () => {
    const host = makeHost({ pressure: 249_999, projected: 240_000 });
    const m = measureContextBudget(host.ctx, host.agent);
    assert.equal(m.source, "tokenMeter.contextPressure(session)");
    assert.equal(m.actualPressureTokens, 249_999);
    assert.equal(m.effectiveTokens, 240_000); // 当前输入 = 投影，不是旧 pressureTokens
    assert.equal(m.effectiveBasis, "projected");
    const admission = assertDelegationBudget(host.ctx, host.agent);
    assert.equal(admission.allowed, true);
    assert.equal(admission.code, "under-cap");
  });

  await check("③ 边界：249999 放行 / 250000 拒绝（投影含 cached 的真实输入）", () => {
    const under = makeHost({ pressure: 260_000, projected: 249_999 });
    assert.equal(assertDelegationBudget(under.ctx, under.agent).allowed, true);

    const at = makeHost({ pressure: 250_000, projected: 250_000 });
    const denied = assertDelegationBudget(at.ctx, at.agent);
    assert.equal(denied.allowed, false);
    assert.equal(denied.code, "over-cap-blocked");
    assert.match(denied.reason, /250000/);
  });

  await check("③b 真实形状 {pressureTokens:500000, projectedTokens:100000}：压缩后放行，不取 max", () => {
    // 上一报告的 bug：projected 与 actual 取 max → 本地压缩后 pressureTokens 仍是旧的 500K，
    // 于是永远 blocked。正确语义：projected 是当前输入（100K）→ 放行。
    const host = makeHost({ pressure: 500_000, projected: 100_000 });
    const m = measureContextBudget(host.ctx, host.agent);
    assert.equal(m.actualPressureTokens, 500_000);
    assert.equal(m.projectedTokens, 100_000);
    assert.equal(m.effectiveTokens, 100_000);
    assert.equal(m.effectiveBasis, "projected");
    const admission = assertDelegationBudget(host.ctx, host.agent);
    assert.equal(admission.allowed, true);
    assert.equal(admission.code, "under-cap");
  });

  await check("④ unknown 测量：不误判为 0、也不一律拒绝", () => {
    const host = makeHost({}); // 两个字段都不存在 → null
    const m = measureContextBudget(host.ctx, host.agent);
    assert.equal(m.effectiveTokens, null);
    const admission = assertDelegationBudget(host.ctx, host.agent);
    assert.equal(admission.allowed, true);
    assert.equal(admission.code, "unknown-measure");
    assert.match(admission.reason, /未知/);
  });

  await check("⑤ native：压缩后投影降到 120K（pressureTokens 仍 300K）→ 放行", async () => {
    const host = makeHost({ pressure: 300_000, projected: 300_000 });
    const compaction = nativeCompaction(host, 120_000);
    host.holders.compaction = compaction;
    const outcome = await runAutoBudgetCheck(host.ctx, { agent: host.agent }, { provider: () => descriptor("direct") });
    assert.equal(outcome.action, "native-compacted");
    assert.equal(compaction.calls, 1);
    // 旧 pressureTokens 不参与判定（这正是上一版 max() 永久 blocked 的根因）
    assert.equal(outcome.measure.actualPressureTokens, 300_000);
    assert.equal(outcome.measure.effectiveTokens, 120_000);
    const admission = assertDelegationBudget(host.ctx, host.agent);
    assert.equal(admission.allowed, true);
  });

  await check("⑤b 投影在压缩返回后异步更新：有界等待后放行（不凭 mock 改 usage）", async () => {
    const host = makeHost({ pressure: 300_000, projected: 300_000 });
    host.holders.compaction = {
      calls: 0,
      async compactIfNeeded() {
        this.calls += 1;
        // 真实宿主的投影由事件/微任务刷新：这里延后 10ms 才变，验证重测有界等待。
        setTimeout(() => host.setState({ projected: 100_000 }), 10);
        return null;
      },
    };
    const outcome = await runAutoBudgetCheck(host.ctx, { agent: host.agent }, { provider: () => descriptor("direct") });
    assert.equal(outcome.action, "native-compacted");
    assert.equal(outcome.measure.effectiveTokens, 100_000);
  });

  await check("⑥ native no-op（压不动）→ fail-closed，reason 给出 thresholdRatio", async () => {
    const host = makeHost({ pressure: 400_000, projected: 400_000, contextWindow: 1_000_000 });
    host.holders.compaction = {
      calls: 0,
      async compactIfNeeded() {
        this.calls += 1;
        return null; // 引擎没动（阈值未配置到 250K）
      },
    };
    const outcome = await runAutoBudgetCheck(host.ctx, { agent: host.agent }, { provider: () => descriptor("direct") });
    assert.equal(outcome.action, "native-failed");
    assert.equal(outcome.stage, "blocked");
    assert.match(outcome.reason, /测量没有变化/); // 压缩返回了但没有真实测量变化 → 仍拦
    const admission = assertDelegationBudget(host.ctx, host.agent);
    assert.equal(admission.allowed, false);
    assert.equal(admission.code, "over-cap-native-gap");
    assert.match(admission.reason, /thresholdRatio/);
    // 同压力阶段不重复压
    await runAutoBudgetCheck(host.ctx, { agent: host.agent }, { provider: () => descriptor("direct") });
    assert.equal(host.holders.compaction.calls, 1);
  });

  await check("⑦ native 调用抛错：原文进 reason，不启动任何子代理", async () => {
    const host = makeHost({ pressure: 260_000, projected: 260_000 });
    host.holders.compaction = {
      async compactIfNeeded() {
        throw new Error("native boom");
      },
    };
    const outcome = await runAutoBudgetCheck(host.ctx, { agent: host.agent }, { provider: () => descriptor("direct") });
    assert.equal(outcome.action, "native-failed");
    assert.match(outcome.reason, /native boom/);
    assert.equal(assertDelegationBudget(host.ctx, host.agent).allowed, false);
  });

  await check("⑧ 外部 ACP：注入一次 + 同 epoch 去重 + 口头完成不放行", async () => {
    const host = makeHost({ pressure: 300_000, projected: 300_000 });
    const opts = { provider: () => descriptor("model-request") };
    const first = await runAutoBudgetCheck(host.ctx, { agent: host.agent }, opts);
    assert.equal(first.action, "requested");
    assert.equal(first.injected, true);
    assert.ok(first.message);

    const second = await runAutoBudgetCheck(host.ctx, { agent: host.agent }, opts);
    assert.equal(second.action, "none"); // 同压力 epoch 不重复注入
    assert.equal(second.injected, false);

    // 没有实测下降 → 委派继续被拒（模型自称成功不算证据）
    const denied = assertDelegationBudget(host.ctx, host.agent);
    assert.equal(denied.allowed, false);
    assert.equal(denied.code, "over-cap-requested");
    assert.equal(readDelegationBudgetState(host.session)?.modelRequests, 1);
  });

  await check("⑨ 实测投影/压力降下来 → 放行并清状态", async () => {
    const host = makeHost({ pressure: 300_000, projected: 300_000 });
    const opts = { provider: () => descriptor("model-request") };
    await runAutoBudgetCheck(host.ctx, { agent: host.agent }, opts);
    host.setState({ pressure: 200_000, projected: 210_000 });
    const admission = assertDelegationBudget(host.ctx, host.agent);
    assert.equal(admission.allowed, true);
    assert.equal(admission.code, "under-cap");
    assert.equal(readDelegationBudgetState(host.session), null);
  });

  await check("⑩ 注入次数上限：超限后 blocked，不再无限 prompt", async () => {
    const host = makeHost({ pressure: 300_000, projected: 300_000 });
    const opts = { provider: () => descriptor("model-request"), maxModelRequests: 1 };
    const first = await runAutoBudgetCheck(host.ctx, { agent: host.agent }, opts);
    assert.equal(first.action, "requested");
    // 压力上涨到新 epoch → 允许再次判定，但次数已达上限
    host.setState({ pressure: 400_000, projected: 400_000 });
    const second = await runAutoBudgetCheck(host.ctx, { agent: host.agent }, opts);
    assert.equal(second.action, "blocked");
    assert.match(second.reason, /无限 prompt/);
    assert.equal(assertDelegationBudget(host.ctx, host.agent).allowed, false);
  });

  await check("⑪ provider 动态切换：unavailable → blocked；direct 恢复可用", async () => {
    const host = makeHost({ pressure: 300_000, projected: 300_000 });
    const blocked = await runAutoBudgetCheck(host.ctx, { agent: host.agent }, { provider: () => descriptor("unavailable") });
    assert.equal(blocked.action, "blocked");
    assert.match(blocked.reason, /不可用/);

    // 切到 direct（宿主阈值补齐后）→ 同 epoch 不再重复压的旧结论不适用：换 new session 语义
    const host2 = makeHost({ pressure: 300_000, projected: 300_000 });
    const compaction = nativeCompaction(host2, 100_000);
    host2.holders.compaction = compaction;
    const switched = await runAutoBudgetCheck(host2.ctx, { agent: host2.agent }, { provider: () => descriptor("direct") });
    assert.equal(switched.action, "native-compacted");
  });

  await check("⑫ pre-step hook 端到端：追加 1 条 UserMessage，第二次不重复", async () => {
    const host = makeHost({ pressure: 300_000, projected: 300_000 });
    const hooks: Record<string, any> = {};
    const ctx: any = {
      logger: { info() {}, warn() {} },
      reflect: { get: (name: string) => host.holders[name] },
      on: (name: string, handler: any) => {
        hooks[name] = handler;
        return () => {};
      },
    };
    host.holders.tokenMeter = host.ctx.reflect.get("tokenMeter");
    const agent: any = { session: host.session, ctx: { reflect: { get: (n: string) => host.holders[n] } }, model: "m" };
    const off = registerDelegationBudgetGate(ctx, { provider: () => descriptor("model-request") });
    const handler = hooks["agent/pre-step"];
    assert.equal(typeof handler, "function");
    const next = async () => ({ kind: "enter", messages: [{ id: "m1" }] });
    const firstResult = await handler({ agent, messages: [{ id: "m1" }], turn: 1, step: 0 }, next);
    assert.equal(firstResult.kind, "enter");
    assert.equal(firstResult.messages.length, 2); // 上游 1 条 + 注入 1 条
    const secondResult = await handler({ agent, messages: [{ id: "m1" }], turn: 1, step: 1 }, next);
    assert.equal(secondResult.messages.length, 1); // 同 epoch 不重复注入
    off();
  });

  await check("⑬ 子会话不自动压缩（隔离）", async () => {
    const host = makeHost({ pressure: 400_000, projected: 400_000 });
    const childAgent: any = { session: { id: "c1", header: { parentSession: "s-budget" } }, ctx: host.agent.ctx };
    const outcome = await runAutoBudgetCheck(host.ctx, { agent: childAgent }, { provider: () => descriptor("direct") });
    assert.equal(outcome.action, "child-session");
  });

  await check("⑭ nativeThresholdPlan：W 已知给 ratio；W 未知如实 unknown", () => {
    const known = nativeThresholdPlan({ contextWindow: 1_000_000, hostThresholdTokens: 500_000 });
    assert.equal(known.known, true);
    assert.equal(known.requiredRatio, 0.25);
    assert.equal(known.satisfied, false);
    assert.match(known.note, /0\.25/);

    const unknown = nativeThresholdPlan({ contextWindow: null, hostThresholdTokens: null });
    assert.equal(unknown.known, false);
    assert.equal(unknown.requiredRatio, null);
    assert.match(unknown.note, /未取到真实 contextWindow/);
  });

  await check("⑮ pressureEpoch 分桶（1/10 cap）", () => {
    assert.equal(pressureEpochOf(260_000), pressureEpochOf(249_999) + 1);
    assert.equal(pressureEpochOf(0), 0);
  });

  await check("⑰ 同会话并发 pre-step 只触发一次原生压缩", async () => {
    const host = makeHost({ pressure: 500_000, projected: 500_000 });
    let calls = 0;
    host.holders.compaction = {
      async compactIfNeeded() {
        calls += 1;
        await new Promise<void>((resolve) => setTimeout(resolve, 20)); // 模拟压缩耗时，制造并发窗口
        return null;
      },
    };
    const opts = { provider: () => descriptor("direct"), remeasureDelayMs: 0 };
    const [first, second] = await Promise.all([
      runAutoBudgetCheck(host.ctx, { agent: host.agent }, opts),
      runAutoBudgetCheck(host.ctx, { agent: host.agent }, opts),
    ]);
    assert.equal(calls, 1, "同会话同压力阶段只能压一次");
    assert.equal([first.action, second.action].sort().join(","), "native-failed,none");
    assert.equal(assertDelegationBudget(host.ctx, host.agent).allowed, false);
  });

  await check("⑱ hook 异常不吞：over-cap 时上抛，委派仍被拒（不静默放行）", async () => {
    const host = makeHost({ pressure: 500_000, projected: 500_000 });
    const hooks: Record<string, any> = {};
    const ctx: any = {
      logger: { info() {}, warn() {} },
      reflect: { get: (name: string) => host.holders[name] },
      on: (name: string, handler: any) => {
        hooks[name] = handler;
        return () => {};
      },
    };
    const bomb: any = {};
    Object.defineProperty(bomb, "effectiveTokens", {
      get() {
        throw new Error("measure boom");
      },
    });
    registerDelegationBudgetGate(ctx, { provider: () => descriptor("direct"), measure: bomb });
    const handler = hooks["agent/pre-step"];
    let thrown: unknown = null;
    try {
      await handler({ agent: host.agent, messages: [] }, async () => ({ kind: "enter", messages: [] }));
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown, "自动检查异常必须上抛，不能吞掉后继续本步");
    assert.match(String((thrown as Error)?.message ?? thrown), /measure boom/);
    const denied = assertDelegationBudget(host.ctx, host.agent);
    assert.equal(denied.allowed, false);
    assert.equal(denied.code, "over-cap-native-gap");
  });

  await check("⑲ 阈值只用真实 reservation：无 header 保留量时不给精确阈值", async () => {
    // W=1M、ratio=0.25、reserved=512000、headroom=65536 → min(250000, 422464) = 250000
    assert.equal(readHostThreshold({ config: { thresholdRatio: 0.25 } }, "m", 1_000_000, 512_000), 250_000);
    // 拿不到真实 reservation → null（绝不用 summarizer 的 maxTokens 冒充上界）
    assert.equal(readHostThreshold({ config: { thresholdRatio: 0.25, maxTokens: 512_000 } }, "m", 1_000_000), null);
    assert.equal(readHostThreshold({ config: { thresholdRatio: 0.25, maxTokens: 512_000 } }, "m", 1_000_000, null), null);
  });

  await check("⑳ 配置两形态（普通对象 / volatile .get()）+ cap 热改后旧状态不误挡", async () => {
    // ① 两形态都由 budgetFromConfig 归一（delegate / batch 准入与 pre-step 共用这一处）
    assert.deepEqual(budgetFromConfig({ delegationContextBudget: { capTokens: 200_000 } }),
      { enabled: true, capTokens: 200_000, autoCompact: true, maxModelRequests: DEFAULT_MAX_MODEL_REQUESTS });
    assert.equal(budgetFromConfig({ delegationContextBudget: { get: () => ({ capTokens: 260_000 }) } }).capTokens, 260_000);
    assert.equal(budgetFromConfig({ delegationContextBudget: { get: () => ({ enabled: false }) } }).enabled, false);
    assert.equal(budgetFromConfig({}).capTokens, DEFAULT_DELEGATION_CONTEXT_CAP);
    assert.equal(budgetFromConfig({ delegationContextBudget: { get: () => { throw new Error("boom"); } } }).capTokens,
      DEFAULT_DELEGATION_CONTEXT_CAP);
    assert.equal(capTokensFromConfig({ delegationContextBudget: { capTokens: 200_000 } }), 200_000);

    // ② cap 热改：旧 cap 下的 blocked 结论不得继续挡（epoch 分桶跨 cap 可能撞号）
    const host = makeHost({ pressure: 500_000, projected: 500_000 });
    host.holders.compaction = {
      // provider 解析认 compactNow（native/direct），自动压缩调 compactIfNeeded → 压不动 = blocked
      compactNow() {},
      async compactIfNeeded() { return null; },
    };
    const first = await runAutoBudgetCheck(host.ctx, { agent: host.agent }, { capTokens: 250_000, remeasureDelayMs: 0 });
    assert.equal(first.action, "native-failed");
    assert.equal(readDelegationBudgetState(host.session)?.capTokens, 250_000);
    // 同 cap 同 epoch：旧结论继续生效（这是既有语义，不能被弱化）
    assert.equal(assertDelegationBudget(host.ctx, host.agent, { capTokens: 250_000 }).code, "over-cap-native-gap");
    // cap 249000 → 与 250000 同一 epoch 桶（500000/25000=20、500000/24900=20）：旧 blocked 必须不适用
    assert.equal(pressureEpochOf(500_000, 249_000), pressureEpochOf(500_000, 250_000), "前提：两 cap 撞同一 epoch 桶");
    assert.notEqual(assertDelegationBudget(host.ctx, host.agent, { capTokens: 249_000 }).code, "over-cap-native-gap");
  });

  await check("⑯ 三条委派路径共用同一闸门 + index 真实接线（源码断言）", () => {
    const root = fileURLToPath(new URL("../src/", import.meta.url));
    const delegateSrc = readFileSync(root + "delegate.ts", "utf8");
    const batchSrc = readFileSync(root + "delegate_batch.ts", "utf8");
    const indexSrc = readFileSync(root + "index.ts", "utf8");
    for (const [name, src] of [["delegate.ts", delegateSrc], ["delegate_batch.ts", batchSrc]] as const) {
      assert.ok(src.includes("assertDelegationBudget(ctx, parent"), name + " 缺统一闸门");
      const gateAt = src.indexOf("assertDelegationBudget(ctx, parent");
      const guardAt = src.indexOf("guardDelegationDepth(parent, ctx.logger)");
      // 唯一入口：深度守卫之后、本批任何 spawn 之前（delegate_batch 里 startSubagentRun 有多处调用点，
      // 闸门只要在唯一 execute 入口且早于它们即可）
      assert.ok(gateAt > guardAt && guardAt > 0, name + " 闸门必须在 depth 守卫之后");
      assert.equal(src.split("assertDelegationBudget(ctx, parent").length - 1, 1, name + " 只允许一个准入入口");
      // 准入 cap 必须来自 budgetFromConfig(config)（.get() / 普通对象同一真值源），
      // 直读 capTokensFromConfig(config) 会丢掉 enabled 语义。
      assert.ok(src.includes("budgetFromConfig(config)"), name + " 准入必须读 budgetFromConfig(config)");
      assert.ok(!src.includes("capTokensFromConfig(config)"), name + " 不得再直读 capTokensFromConfig");
    }
    assert.ok(indexSrc.includes("registerDelegationBudgetGate("), "index.ts 必须安装 pre-step 自动检查");
    assert.ok(indexSrc.includes("delegationContextBudget"), "index.ts 必须暴露 cap 配置项");
    // 工具配置对象必须**透传原始 volatile 引用**：漏传时 capTokensFromConfig 只能 fallback
    // 250000，而 pre-step 从完整 config 读 → 同一配置两个真值（本任务修的正是这条）。
    // 0.16.0：delegate 单发工具已移除，index.ts 只注册 delegate_batch，且不得再引用
    // createDelegateTool（工具面收敛，内核保留为内部实现）。
    const batchToolAt = indexSrc.indexOf("createDelegateBatchTool(");
    assert.ok(batchToolAt > 0, "index.ts 必须注册 delegate_batch");
    assert.ok(!indexSrc.includes("createDelegateTool"), "index.ts 不得再引用已移除的 createDelegateTool");
    {
      const block = indexSrc.slice(batchToolAt, indexSrc.indexOf("() => currentSettings()", batchToolAt));
      assert.ok(block.includes("delegationContextBudget: config.delegationContextBudget"),
        "delegate_batch 工具配置必须透传 config.delegationContextBudget（原始 volatile 引用，不是解析后的数值）");
    }
    // pre-step 必须每次读当前快照（enabled/cap/auto/maxRequests 热改立即生效），不能在挂载时固定
    assert.ok(indexSrc.includes("readBudget: () => resolveDelegationContextBudget(readVolatile(config.delegationContextBudget))"),
      "index.ts 的 pre-step 必须用 readBudget 每次读当前配置");
    assert.ok(!indexSrc.includes("capTokens: resolvedBudget.capTokens"),
      "index.ts 不得在挂载时把 cap 固定进 gate options");
  });

  console.log("");
  console.log("=== 汇总：PASS " + pass + " / FAIL " + fail + " ===");
  if (fail > 0) process.exit(1);
}

await main();
