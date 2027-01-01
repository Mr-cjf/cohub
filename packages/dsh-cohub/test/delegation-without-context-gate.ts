// test/delegation-without-context-gate.ts —— 移除 250K 上下文容量门控后的回归（无 /compact 拦截）
//
// 覆盖：
//   ① 源码：delegation-context-budget.ts 已删除；delegate / delegate_batch / index 不再有准入闸门与 /compact 拦截；
//      手动 /compact、整理确认与测量、depth 守卫、结果预算与 token 告警保留
//   ② Config schema 不再声明 delegationContextBudget；旧配置键不阻止加载（未知键不参与门控）
//   ③ 模拟 400000 tokens（超过原 250K）：delegate 单发与 delegate_batch 单任务 / 多任务均派发成功
//   ④ 七个随包 preset：最小回归（不含旧 compaction 配置）；完整断言见 test/compaction-defaults.ts
//   ⑤ 0.31.1 起不再做自动压缩迁移：模块不再导出 enable/disable/migrate 系列，安装不改写 compaction 配置
// 用法：bun run build && node test/delegation-without-context-gate.ts
import assert from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDelegateTool } from "../src/delegate.ts";
import { createDelegateBatchTool } from "../src/delegate_batch.ts";
import { makeToolRunContext, makeSessionHeader, makeSessionId } from "./types/test-stubs.ts";
import { createBackgroundJobsFixture } from "./helpers/background-batch.ts";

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

const PKG_ROOT = fileURLToPath(new URL("../", import.meta.url));
const src = (name: string) => readFileSync(join(PKG_ROOT, "src", name), "utf8");
const PRESET_IDS = [
  "co-orchestrator",
  "cohub-cordis",
  "cohub-subagent-readonly",
  "cohub-subagent-readonly-net",
  "cohub-subagent-write",
  "cohub-subagent-write-shell",
  "cohub-cordis-executor",
];
const ROUTES = [{ name: "co-fixer", provider: "p1", model: "m1" }];

/** 假宿主：llm / subagents 桩；不触网络、不读盘。 */
function makeStubCtx() {
  const spawned: any[] = [];
  const ctx: any = {
    logger: { info() {}, warn() {} },
    llm: {
      listProviders: () => [{ id: "p1" }],
      async listModels() { return [{ id: "m1", name: "m1" }]; },
      async resolveModelInfo(provider: string, model: string) { return { provider, id: model, name: model }; },
    },
    subagents: {
      async startActivation(spec: any) {
        spawned.push(spec);
        const childId = "c" + spawned.length;
        return {
          childId,
          messageId: "m-" + childId,
          result: Promise.resolve({ output: [{ type: "text", text: "OK" }], stopReason: "completed" }),
          async dispose() {},
        };
      },
    },
    get() { return undefined; },
    on() { return () => {}; },
  };
  return { ctx, spawned };
}

/** 模拟超过原 250K 上限的父会话：tokenMeter 报告 400000。 */
function makeParent() {
  const sessionId = makeSessionId("p-no-gate");
  return {
    id: "p-no-gate",
    session: { id: sessionId, header: makeSessionHeader({ delegationDepth: 0, id: sessionId }) },
    ctx: {
      tokenMeter: { contextPressure: () => ({ pressureTokens: 400_000, projectedTokens: 400_000 }) },
      fiber: { assertActive() {} },
      on() {},
      effect() {},
    },
    inject() {},
  };
}

function makeExec(agent: any) {
  return makeToolRunContext({ agent, signal: new AbortController().signal });
}

async function main() {
  console.log("=== delegation-without-context-gate（超 250K 仍可单发 / 批量派发） ===");

  await check("① 源码：门控实现与引用已删除；手动 /compact、测量、depth 守卫与告警保留", () => {
    assert.equal(existsSync(join(PKG_ROOT, "src", "delegation-context-budget.ts")), false);
    for (const file of ["index.ts", "delegate.ts", "delegate_batch.ts"]) {
      const text = src(file);
      for (const banned of [
        "assertDelegationBudget",
        "budgetFromConfig",
        "delegationContextBudget",
        "context-gate",
        "DEFAULT_DELEGATION_CONTEXT_CAP",
        "capTokensFromConfig",
      ]) {
        assert.equal(text.includes(banned), false, file + " 不得再含 " + banned);
      }
    }
    const delegateSrc = src("delegate.ts");
    const batchSrc = src("delegate_batch.ts");
    for (const text of [delegateSrc, batchSrc]) {
      assert.ok(text.includes("guardDelegationDepth(parent, ctx.logger)"), "depth 守卫必须保留");
      assert.equal(text.includes("请手动执行 /compact"), false, "不得再有 /compact 拦截提示");
    }
    // 独立的手动整理 / 确认 / 测量与其他限制保留
    assert.ok(src("index.ts").includes("installCompactConfirmation(ctx,"), "手动上下文整理入口必须保留");
    assert.ok(src("compact-confirmation.ts").includes("export function readPressureTokens"), "压力测量必须保留");
    assert.ok(src("index.ts").includes("cb.messageTokens <= guard.warnMessageTokens"), "token 告警（仅告警不阻断）必须保留");
    assert.ok(src("result-budget.ts").includes("warnMessageTokens"), "结果预算必须保留");
    // 与上下文预算无关、但同在这些文件里的独立功能不得被顺手删掉
    assert.ok(src("index.ts").includes('(ctx as any).on("agent/pre-step", candidatePreStepHook)'),
      "后台步骤暂停的 agent/pre-step 钩子必须保留");
    assert.ok(src("index.ts").includes('"cohub: background-tasks"'), "后台任务服务接线必须保留");
  });

  await check("② Config 不再声明 delegationContextBudget；旧配置键不阻止加载", async () => {
    const lib: any = await import(pathToFileURL(join(PKG_ROOT, "lib", "index.js")).href);
    assert.equal(lib.Config.dict.delegationContextBudget, undefined, "Config schema 不得再声明 delegationContextBudget");
    const legacy = lib.Config({
      installPresets: false,
      delegationContextBudget: { enabled: true, capTokens: 200_000, autoCompact: true, maxModelRequests: 2 },
    });
    assert.equal(typeof legacy.delegationContextBudget?.get, "undefined", "旧键不再是 volatile 配置字段");
  });

  await check("③ 400000 tokens（>250K）：delegate 单发与 delegate_batch 单任务 / 多任务均派发成功", async () => {
    const stub = makeStubCtx();
    const jobs = createBackgroundJobsFixture();
    jobs.attachToContext(stub.ctx);
    const parent = makeParent();
    const routes = () => ROUTES as any;

    // 单发（delegate 内核，前台）
    const single: any = createDelegateTool(stub.ctx, routes, {});
    const singleText = String(await single.execute(
      { skill: "co-fixer", prompt: "超 250K 单发", background: false },
      makeExec(parent),
    ));
    assert.equal(stub.spawned.length, 1, "单发必须 spawn 一次");
    assert.equal(singleText.includes("context-gate"), false);
    assert.equal(singleText.includes("/compact"), false, "成功结果不得出现 /compact 拦截");

    // 批量单任务
    const batch: any = createDelegateBatchTool(stub.ctx, routes, {});
    const submitted1 = await jobs.submit(batch, {
      tasks: [{ id: "t1", skill: "co-fixer", prompt: "超 250K 单任务" }],
    }, makeExec(parent));
    const outcomes1 = await jobs.settleAll(submitted1);
    assert.equal(submitted1.jobs.length, 1, "单任务批量必须提交 1 个后台 job");
    assert.equal(outcomes1[0]?.status, "completed");
    assert.equal(String(outcomes1[0]?.result ?? "").includes("context-gate"), false);
    assert.equal(String(outcomes1[0]?.result ?? "").includes("/compact"), false);

    // 批量多任务
    const submitted2 = await jobs.submit(batch, {
      tasks: [
        { id: "t1", skill: "co-fixer", prompt: "超 250K 多任务甲" },
        { id: "t2", skill: "co-fixer", prompt: "超 250K 多任务乙" },
      ],
    }, makeExec(parent));
    const outcomes2 = await jobs.settleAll(submitted2);
    assert.equal(submitted2.jobs.length, 2, "多任务批量必须提交 2 个后台 job");
    assert.ok(outcomes2.every((outcome) => outcome.status === "completed"), "批量任务必须全部完成");
    assert.ok(outcomes2.every((outcome) => !String(outcome.result ?? "").includes("context-gate")));
    assert.equal(stub.spawned.length, 4, "单发 1 + 单任务 1 + 多任务 2 = 4 次 spawn");
  });

  await check("④ 七个随包 preset 不含旧 compaction 配置（完整断言见 test/compaction-defaults.ts）", () => {
    for (const id of PRESET_IDS) {
      const text = readFileSync(join(PKG_ROOT, "presets", id, "agent.cordis.yml"), "utf8");
      assert.ok(!/thresholdRatio/.test(text) && !/^\s*auto:/m.test(text), id + " 的 YAML 文本残留旧 compaction 配置");
    }
  });

  await check("⑤ 0.31.1 起不再迁移自动压缩：模块不再导出迁移函数，安装不改写 compaction 配置", async () => {
    const lib: any = await import(pathToFileURL(join(PKG_ROOT, "lib", "index.js")).href);
    for (const removed of [
      "enableAutoCompactionInText",
      "disableAutoCompactionInText",
      "migrateProfilePatchAutoCompaction",
      "migrateInstalledPresetAutoCompaction",
    ]) {
      assert.equal(lib[removed], undefined, "lib/index.js 不得再导出 " + removed);
    }
    for (const identifier of [
      "enableAutoCompactionInText",
      "disableAutoCompactionInText",
      "migrateProfilePatchAutoCompaction",
      "migrateInstalledPresetAutoCompaction",
      "OLD_AUTO_VALUE",
      "autoEnabled",
      "autoDisabled",
    ]) {
      assert.equal(src("preset-install.ts").includes(identifier), false, "preset-install.ts 不得再含 " + identifier);
      assert.equal(src("index.ts").includes(identifier), false, "index.ts 不得再含 " + identifier);
    }

    // 安装路径不改写任何 compaction 配置：带旧 auto: false / 旧阈值的组合原样落盘
    const sandbox = mkdtempSync(join(tmpdir(), "cohub-no-gate-migrate-"));
    try {
      const shipped = join(sandbox, "shipped");
      const userRoot = join(sandbox, "user", ".agent-presets");
      const shippedComposition = [
        "- id: compaction",
        "  name: cordis:group",
        "  group: true",
        "  config:",
        "    - id: compaction-basic",
        "      name: '@deepseek-ai/dsh-compaction-basic'",
        "      config:",
        "        auto: false",
        "        thresholdRatio: 0.5",
        "",
        "    - id: command-compact",
        "      name: '@deepseek-ai/dsh-command-compact'",
        "",
      ].join("\n");
      mkdirSync(join(shipped, "cohub-subagent-write"), { recursive: true });
      writeFileSync(join(shipped, "cohub-subagent-write", "agent.cordis.yml"), shippedComposition, "utf8");
      const first = lib.installShippedPresets(shipped, userRoot, "1.0.0");
      const installed = join(userRoot, "cohub-subagent-write", "agent.cordis.yml");
      assert.equal(first.installed.includes("cohub-subagent-write"), true, "首次安装必须复制 preset");
      assert.equal(readFileSync(installed, "utf8"), shippedComposition,
        "安装必须原样复制：不得把 auto: false 改成 true，也不得改写 thresholdRatio");
      assert.equal("autoEnabled" in first, false, "安装结果不得再有 autoEnabled 字段");
      assert.equal("autoDisabled" in first, false, "安装结果不得再有 autoDisabled 字段");
      // 用户本地改动（如保留 auto: false）在升级时被跳过，安装不会借升级改写 auto
      writeFileSync(installed, shippedComposition.replace("thresholdRatio: 0.5", "thresholdRatio: 0.25"), "utf8");
      const userEdited = readFileSync(installed, "utf8");
      const second = lib.installShippedPresets(shipped, userRoot, "1.1.0");
      assert.equal(second.updated.includes("cohub-subagent-write"), false, "用户改动过的组合不被升级覆盖");
      assert.equal(second.skipped.includes("cohub-subagent-write/agent.cordis.yml"), true);
      assert.equal(readFileSync(installed, "utf8"), userEdited, "升级不得改写用户本地的 auto / thresholdRatio");
      assert.equal(readFileSync(installed, "utf8").includes("auto: true"), false, "安装不得把 auto 打开成 true");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  console.log("");
  console.log("=== 汇总：PASS " + pass + " / FAIL " + fail + " ===");
  if (fail > 0) process.exit(1);
}

await main();
