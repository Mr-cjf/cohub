// test/delegation-context-budget.ts —— 委派准入闸门单测（自动压缩已整体移除）
//
// 覆盖（对应本轮需求的验收点）：
//   ① 配置解析：默认 cap=250000；旧配置的 autoCompact / maxModelRequests 键被忽略
//   ② 低于 cap 放行；249999 放行 / 250000 拒绝（projectedTokens 优先，不取 max）
//   ③ unknown 测量不误判为 0，也不一律拒绝（保守放行 + 明确 code）
//   ④ 超限引导手动整理、会话交接和预算配置
//   ⑤ 源码断言：两条自动链（runAutoBudgetCheck / registerDelegationBudgetGate）与自动状态已删除；
//      delegate / delegate_batch 仍共用唯一准入入口；后台步骤暂停 pre-step 钩子不受影响
//   ⑥ 七个随包 preset：compaction-basic.auto === false，隔离组与 command-compact 仍在
//   ⑦ 遗留自动预算键不阻止 Loader 加载（真实 Config schema）
//   ⑧ 旧安装迁移：已安装 preset 目录与 profile patch 声明都被就地关掉自动压缩，且不动无关插件
// 用法：bun run build && node test/delegation-context-budget.ts
import assert from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DELEGATION_CONTEXT_CAP,
  assertDelegationBudget,
  budgetFromConfig,
  capTokensFromConfig,
  measureContextBudget,
  resolveDelegationContextBudget,
} from "../src/delegation-context-budget.ts";
import { parseMiniYaml } from "../src/preset-runtime.ts";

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

/** 假宿主：只提供 tokenMeter.contextPressure / sessionProjections。 */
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

const PKG_ROOT = fileURLToPath(new URL("../", import.meta.url));
const PRESET_IDS = [
  "co-orchestrator",
  "cohub-cordis",
  "cohub-subagent-readonly",
  "cohub-subagent-readonly-net",
  "cohub-subagent-write",
  "cohub-subagent-write-shell",
  "cohub-cordis-executor",
];

/** 读某个随包 preset 的 compaction 组（YAML → 对象）。 */
function compactionGroupOf(id: string): any {
  const rows: any[] = parseMiniYaml(readFileSync(join(PKG_ROOT, "presets", id, "agent.cordis.yml"), "utf8")) as any[];
  const group = rows.find((line) => line?.id === "compaction");
  assert.ok(group, id + " 缺 compaction 组");
  assert.equal(group.name, "cordis:group");
  assert.equal(group.isolate?.compaction, true, id + " 必须保留 compaction 隔离域");
  assert.equal(group.isolate?.toolResultPruner, true, id + " 必须保留 toolResultPruner 隔离域");
  return group;
}

async function main() {
  console.log("=== delegation-context-budget 单测（仅委派准入，无自动压缩） ===");

  await check("① 配置：默认 cap=250000；旧自动键被忽略", () => {
    assert.equal(resolveDelegationContextBudget(undefined).capTokens, DEFAULT_DELEGATION_CONTEXT_CAP);
    assert.equal(resolveDelegationContextBudget({ capTokens: 0 }).capTokens, 250_000);
    assert.equal(resolveDelegationContextBudget({ capTokens: 123_456 }).capTokens, 123_456);
    assert.equal(capTokensFromConfig({ delegationContextBudget: { capTokens: 200_000 } }), 200_000);
    assert.equal(capTokensFromConfig({ delegationContextBudget: { get: () => ({ capTokens: 150_000 }) } }), 150_000);
    // 遗留键：不再出现在解析结果里，也不影响 cap / enabled
    const legacy = resolveDelegationContextBudget({ enabled: true, capTokens: 200_000, autoCompact: true, maxModelRequests: 2 });
    assert.deepEqual(legacy, { enabled: true, capTokens: 200_000 });
    assert.equal("autoCompact" in legacy, false);
    assert.equal("maxModelRequests" in legacy, false);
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

  await check("③ 边界：249999 放行 / 250000 拒绝；不取 max", () => {
    const under = makeHost({ pressure: 260_000, projected: 249_999 });
    assert.equal(assertDelegationBudget(under.ctx, under.agent).allowed, true);

    const at = makeHost({ pressure: 250_000, projected: 250_000 });
    const denied = assertDelegationBudget(at.ctx, at.agent);
    assert.equal(denied.allowed, false);
    assert.equal(denied.code, "over-cap-blocked");
    assert.match(denied.reason, /250000/);

    // 本地压缩后 pressureTokens 仍是旧的 500K、投影已降到 100K → 放行（不取 max）
    const host = makeHost({ pressure: 500_000, projected: 100_000 });
    assert.equal(assertDelegationBudget(host.ctx, host.agent).code, "under-cap");

    // 非默认 cap 由调用方传入（delegate / delegate_batch 用 budgetFromConfig 的值）
    const hot = makeHost({ pressure: 260_000, projected: 260_000 });
    assert.equal(assertDelegationBudget(hot.ctx, hot.agent, { capTokens: 300_000 }).allowed, true);
    assert.equal(assertDelegationBudget(hot.ctx, hot.agent, { capTokens: 250_000 }).allowed, false);
  });

  await check("④ unknown 测量 / 无 session：不误判为 0、也不一律拒绝", () => {
    const host = makeHost({}); // 两个字段都不存在 → null
    const m = measureContextBudget(host.ctx, host.agent);
    assert.equal(m.effectiveTokens, null);
    const admission = assertDelegationBudget(host.ctx, host.agent);
    assert.equal(admission.allowed, true);
    assert.equal(admission.code, "unknown-measure");
    assert.match(admission.reason, /未知/);

    const noSession = assertDelegationBudget(host.ctx, null);
    assert.equal(noSession.allowed, true);
    assert.equal(noSession.code, "no-session");
  });

  await check("⑤ 超限给出手动整理、会话交接和预算配置", () => {
    const host = makeHost({ pressure: 400_000, projected: 400_000 });
    const denied = assertDelegationBudget(host.ctx, host.agent);
    assert.equal(denied.allowed, false);
    assert.match(denied.reason, /手动执行 \/compact/);
    assert.match(denied.reason, /新建会话并交接/);
    assert.match(denied.reason, /delegationContextBudget\.capTokens/);
    assert.match(denied.reason, /delegationContextBudget\.enabled/);
    assert.doesNotMatch(denied.reason, /pre-step|compactIfNeeded|自动压缩/);
    // 重复判定无状态：同一会话再判一次结论一致（不再有 blocked / requested 阶段）
    const again = assertDelegationBudget(host.ctx, host.agent);
    assert.equal(again.code, "over-cap-blocked");
  });

  await check("⑥ 配置两形态（普通对象 / volatile .get()）+ enabled=false", () => {
    assert.deepEqual(budgetFromConfig({ delegationContextBudget: { capTokens: 200_000 } }), { enabled: true, capTokens: 200_000 });
    assert.equal(budgetFromConfig({ delegationContextBudget: { get: () => ({ capTokens: 260_000 }) } }).capTokens, 260_000);
    assert.equal(budgetFromConfig({ delegationContextBudget: { get: () => ({ enabled: false }) } }).enabled, false);
    assert.equal(budgetFromConfig({}).capTokens, DEFAULT_DELEGATION_CONTEXT_CAP);
    assert.equal(budgetFromConfig({ delegationContextBudget: { get: () => { throw new Error("boom"); } } }).capTokens,
      DEFAULT_DELEGATION_CONTEXT_CAP);
    assert.equal(capTokensFromConfig({ delegationContextBudget: { capTokens: 200_000 } }), 200_000);
  });

  await check("⑦ 源码：自动链与自动状态已删除，准入与后台暂停未回归", () => {
    const src = (name: string) => readFileSync(join(PKG_ROOT, "src", name), "utf8");
    const budgetSrc = src("delegation-context-budget.ts");
    const indexSrc = src("index.ts");
    const delegateSrc = src("delegate.ts");
    const batchSrc = src("delegate_batch.ts");

    // 两条自动链与自动状态：代码（剥掉注释）里都不允许再出现
    const codeOnly = (text: string) =>
      text.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter((line) => !/^\s*\/\//.test(line)).join("\n");
    const budgetCode = codeOnly(budgetSrc);
    for (const banned of [
      "runAutoBudgetCheck",
      "registerDelegationBudgetGate",
      "compactIfNeeded",
      "createUserMessage",
      "agent/pre-step",
      "modelCompressionPrompt",
      "DELEGATION_BUDGET_SOURCE",
      "pressureEpochOf",
      "readDelegationBudgetState",
      "resetDelegationBudgetState",
      "DEFAULT_MAX_MODEL_REQUESTS",
      "nativeThresholdPlan",
    ]) {
      assert.equal(budgetCode.includes(banned), false, "delegation-context-budget.ts 代码不得再含 " + banned);
    }
    for (const banned of ["registerDelegationBudgetGate", "runAutoBudgetCheck", '"cohub.contextBudget()"']) {
      assert.equal(indexSrc.includes(banned), false, "index.ts 不得再含 " + banned);
    }
    // index 的**代码**（剥掉注释）里不得再有自动预算键
    const indexCode = codeOnly(indexSrc);
    for (const banned of ["autoCompact", "maxModelRequests"]) {
      assert.equal(indexCode.includes(banned), false, "index.ts 代码不得再含 " + banned);
    }
    // 委派准入：唯一入口，位置在深度守卫之后
    for (const [name, text] of [["delegate.ts", delegateSrc], ["delegate_batch.ts", batchSrc]] as const) {
      assert.ok(text.includes("assertDelegationBudget(ctx, parent"), name + " 缺统一闸门");
      const gateAt = text.indexOf("assertDelegationBudget(ctx, parent");
      const guardAt = text.indexOf("guardDelegationDepth(parent, ctx.logger)");
      assert.ok(gateAt > guardAt && guardAt > 0, name + " 闸门必须在 depth 守卫之后");
      assert.equal(text.split("assertDelegationBudget(ctx, parent").length - 1, 1, name + " 只允许一个准入入口");
      assert.ok(text.includes("budgetFromConfig(config)"), name + " 准入必须读 budgetFromConfig(config)");
      assert.ok(!text.includes("capTokensFromConfig(config)"), name + " 不得再直读 capTokensFromConfig");
    }
    // 工具配置必须透传原始 volatile 引用（cap 热改立即生效）
    const batchToolAt = indexSrc.indexOf("createDelegateBatchTool(");
    assert.ok(batchToolAt > 0, "index.ts 必须注册 delegate_batch");
    const block = indexSrc.slice(batchToolAt, indexSrc.indexOf("() => currentSettings()", batchToolAt));
    assert.ok(block.includes("delegationContextBudget: config.delegationContextBudget"),
      "delegate_batch 工具配置必须透传 config.delegationContextBudget（原始 volatile 引用）");
    // 独立的后台步骤暂停 pre-step 钩子必须原样保留（与预算无关）
    assert.ok(indexSrc.includes('(ctx as any).on("agent/pre-step", candidatePreStepHook)'),
      "后台步骤暂停的 agent/pre-step 钩子必须保留");
    assert.ok(indexSrc.includes('"cohub: background-tasks"'), "后台任务服务接线必须保留");
    // 手动压缩入口（compactConfirm）与压缩引擎接线不动
    assert.ok(indexSrc.includes("installCompactConfirmation(ctx,"), "手动上下文整理入口必须保留");
  });

  await check("⑧ 七个随包 preset：auto=false，隔离组与 command-compact 仍在", () => {
    for (const id of PRESET_IDS) {
      const group = compactionGroupOf(id);
      const rows: any[] = group.config;
      const basic = rows.find((line) => line?.id === "compaction-basic");
      assert.ok(basic, id + " 缺 compaction-basic（手动压缩引擎必须保留）");
      assert.equal(basic.name, "@deepseek-ai/dsh-compaction-basic");
      assert.equal(basic.config?.auto, false, id + " 的 compaction-basic.auto 必须是 false");
      assert.ok(rows.some((line) => line?.id === "command-compact" && line?.name === "@deepseek-ai/dsh-command-compact"),
        id + " 必须保留手动 /compact 命令行");
      assert.ok(rows.some((line) => line?.id === "tool-result-pruner"), id + " 必须保留 tool-result-pruner");
      // 解析回文本后 auto 仍是布尔 false（宿主 YAML 读到的也是 false）
      const text = readFileSync(join(PKG_ROOT, "presets", id, "agent.cordis.yml"), "utf8");
      assert.match(text, /- id: compaction-basic[\s\S]*?\n\s*auto: false/);
    }
  });

  await check("⑨ 配置 schema 仅声明 enabled 和 capTokens，接受遗留自动预算键", async () => {
    const lib: any = await import("../lib/index.js");
    assert.equal(typeof lib.Config, "function");
    const schema = lib.Config.dict.delegationContextBudget;
    assert.deepEqual(Object.keys(schema.dict).sort(), ["capTokens", "enabled"]);
    assert.deepEqual(budgetFromConfig(lib.Config({ installPresets: false })), { enabled: true, capTokens: 250_000 });

    const legacy = lib.Config({
      installPresets: false,
      delegationContextBudget: { enabled: false, capTokens: 200_000, autoCompact: true, maxModelRequests: 2 },
    });
    assert.deepEqual(budgetFromConfig(legacy), { enabled: false, capTokens: 200_000 });
  });

  await check("⑩ 旧安装迁移：preset 目录与 profile 声明都被关掉自动压缩，不动无关插件", async () => {
    const lib: any = await import("../lib/index.js");
    const { disableAutoCompactionInText, migrateProfilePatchAutoCompaction } = lib;
    assert.equal(typeof disableAutoCompactionInText, "function");
    assert.equal(typeof migrateProfilePatchAutoCompaction, "function");

    const legacyComposition = [
      "- id: compaction",
      "  name: cordis:group",
      "  group: true",
      "  config:",
      "    - id: compaction-basic",
      "      name: '@deepseek-ai/dsh-compaction-basic'",
      "      config:",
      "        thresholdRatio: 0.5",
      "",
      "    - id: command-compact",
      "      name: '@deepseek-ai/dsh-command-compact'",
      "",
    ].join("\n");
    const patched = disableAutoCompactionInText(legacyComposition);
    assert.equal(patched.changed, true);
    assert.match(patched.text, /auto: false\n\s*thresholdRatio: 0\.5/);
    assert.match(patched.text, /command-compact/, "不得动其它行");
    // auto: true → false，且幂等
    const compositionWithAuto = legacyComposition.replace("thresholdRatio: 0.5", "thresholdRatio: 0.5\n        auto: true");
    const withTrue = disableAutoCompactionInText(compositionWithAuto);
    assert.equal(withTrue.changed, true);
    assert.equal(/auto: true/.test(withTrue.text), false);
    assert.equal(disableAutoCompactionInText(patched.text).changed, false, "幂等");
    // 名字对不上的行一律不动
    assert.equal(disableAutoCompactionInText(legacyComposition.replace("dsh-compaction-basic", "some-other-plugin")).changed, false);

    const sandbox = mkdtempSync(join(tmpdir(), "cohub-auto-migrate-"));
    try {
      const shipped = join(sandbox, "shipped");
      mkdirSync(join(shipped, "cohub-subagent-write"), { recursive: true });
      writeFileSync(join(shipped, "cohub-subagent-write", "agent.cordis.yml"), legacyComposition, "utf8");
      const profile = join(sandbox, "profiles", "web");
      mkdirSync(profile, { recursive: true });
      const patchPath = join(profile, "cordis.patch.yml");
      const foreign = [
        "- insert:",
        "    - id: preset-user-own",
        "      name: '@deepseek-ai/dsh-agent-preset'",
        "      config:",
        "        id: user-own",
        "        plugins:",
        ...compositionWithAuto.trimEnd().split("\n").map((line) => line ? "          " + line : line),
      ].join("\n");
      const own = [
        "- insert:",
        "    - id: preset-cohub-subagent-write",
        "      name: '@deepseek-ai/dsh-agent-preset'",
        "      config:",
        "        id: cohub-subagent-write",
        "        plugins:",
        ...legacyComposition.trimEnd().split("\n").map((line) => line ? "          " + line : line),
      ].join("\n");
      writeFileSync(patchPath, foreign + "\n\n" + own + "\n", "utf8");

      const first = migrateProfilePatchAutoCompaction(patchPath, shipped, { warn() {}, info() {} });
      assert.deepEqual(first.changed, ["cohub-subagent-write"]);
      assert.equal(typeof first.backup, "string");
      const after = readFileSync(patchPath, "utf8");
      assert.match(after, /id: cohub-subagent-write[\s\S]*?auto: false/);
      assert.ok(after.startsWith(foreign + "\n\n"), "非 CoHub 的 preset 声明块必须原样保留");
      // 幂等：第二次不写盘、不产生备份
      const second = migrateProfilePatchAutoCompaction(patchPath, shipped, { warn() {}, info() {} });
      assert.deepEqual(second.changed, []);
      assert.equal(second.backup, undefined);
      assert.equal(readFileSync(patchPath, "utf8"), after);
      // 文件不存在 → 降级，不抛
      const missing = migrateProfilePatchAutoCompaction(join(sandbox, "nope.yml"), shipped, { warn() {}, info() {} });
      assert.equal(missing.degraded, "patch missing");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  console.log("");
  console.log("=== 汇总：PASS " + pass + " / FAIL " + fail + " ===");
  if (fail > 0) process.exit(1);
}

await main();
