// dsh-port/test/schedule-p3.ts —— P3-3（N3 代价感知调度·小切片）单测
// 覆盖：
//   ① schedule Config 缺省与非法值（z.union 枚举拒绝）
//   ② 注入段（systemPrompt.section "cohub:schedule"）包含实际生效值
//   ③ 卡片 schema（CohubSettingsSchema）可读写 schedule / delegateRetry（含 N2 stall 子配置）
//   ④ delegate 读取 settings 优先、config 兜底（maxRetries 生效；settings 含 stall 子配置也生效）
// 用法：bun run test/schedule-p3.ts（或 node test/schedule-p3.ts，node >= 24 类型剥离）
import { Context } from "@deepseek-ai/cordis";
import systemPrompt from "@deepseek-ai/dsh-system-prompt";
import skills from "@deepseek-ai/dsh-skill";
import tools from "@deepseek-ai/dsh-tools";
import subagents from "@deepseek-ai/dsh-subagent";
import FileSystem from "@deepseek-ai/dsh-fs";
import WorkingDirectory from "@deepseek-ai/dsh-working-directory";
import AgentRegistry from "@deepseek-ai/dsh-agent";
import SessionProjectionRegistry from "@deepseek-ai/dsh-session-projection";
import { normalize, resolve as resolvePath } from "node:path";
import { Config, CohubSettingsSchema } from "../lib/index.js";
import * as cohub from "../lib/index.js";
import { createDelegateTool } from "../src/delegate.ts";
import { makeToolRunContext, makeSessionHeader, makeStubFs } from "./types/test-stubs.ts";
import { stripDeliverableReceipts } from "./helpers/deliverable.ts";

/**
 * 最小 fs 后端（测试边界，同 test/host-integration.ts:50-60）：dsh-fs 真实后端
 * （dsh-fs-local / fs-sandbox）不在本包 node_modules，这里只让
 * WorkingDirectoryService.ensure() 的 fs.resolve + fs.stat 走通，不读写真实文件。
 */
// C5：FileSystem 的 16 个抽象成员由 test/types/test-stubs.ts 的 StubFileSystem 统一实现
// （内存真实读写），未知路径的 stat 仍返回 directory（取 cwd 语义不变）。
class MemoryFs extends makeStubFs() {}

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ---- 用例 1：schedule Config 缺省与非法值 ----
{
  console.log("===== 用例 1：schedule Config 缺省与非法值 =====");
  // DSH 0.2：Config 的 skills/schedule/delegateRetry 是 .volatile() 字段，
  // 解析输出为 Volatile<T> 引用，需 .get() 取当前快照（见 runtime-0.2.ts）。
  const def = Config({});
  check("缺省 maxParallelBatch=Infinity（不限制）", def.schedule.get().maxParallelBatch === Number.POSITIVE_INFINITY);
  check("缺省 wallClockBudgetMs=600000", def.schedule.get().wallClockBudgetMs === 600_000);
  // useJobTracking / adaptiveBatch 已于 2026-09-03 从 ScheduleConfig 移除；以下反向断言验证不存在
  check("useJobTracking 已移除 → undefined", def.schedule.get().useJobTracking === undefined);
  check("adaptiveBatch 已移除 → undefined", def.schedule.get().adaptiveBatch === undefined);
  let ok1 = true; try { Config({ schedule: { useJobTracking: "bogus" } }); } catch { ok1 = false; }
  check("useJobTracking 已移除 → 传参不报错（schema 忽略未知 key）", ok1);
  let ok2 = true; try { Config({ schedule: { adaptiveBatch: "bogus" } }); } catch { ok2 = false; }
  check("adaptiveBatch 已移除 → 传参不报错（schema 忽略未知 key）", ok2);
  const over = Config({ schedule: { maxParallelBatch: 5 } });
  check("部分覆盖保留其他缺省", over.schedule.get().maxParallelBatch === 5 && over.schedule.get().wallClockBudgetMs === 600_000);
}

// ---- 用例 2：注入段（systemPrompt.section）包含实际生效值 ----
{
  console.log("===== 用例 2：注入段包含实际值 =====");
  const root = new Context();
  root.plugin(systemPrompt);
  root.plugin(tools);
  root.plugin(skills);
  // 0.2.2-rc.1 服务注入图（同 test/host-integration.ts:29-38）：缺 fs / workingDirectory /
  // agents 任一层 → SubagentRuntime fiber 停在 state=0 → ctx.subagents 恒 undefined →
  // apply() 在「delegate 需要 subagents 服务」处 fail loud。
  root.plugin(MemoryFs);
  root.plugin(WorkingDirectory, { defaultDirectory: process.cwd() });
  root.plugin(AgentRegistry);
  root.plugin(subagents);
  root.plugin(SessionProjectionRegistry);
  await new Promise(r => setImmediate(r));
  cohub.apply(root, {
    councillors: [],
    councilTimeoutMs: 180_000,
    installPresets: false,
    schedule: { maxParallelBatch: 7, wallClockBudgetMs: 234_567 },
  });
  // DSH 0.2.2-rc.1 起 tools 服务在 systemPrompt.tools() 里调用 selectExecutor()，
  // 未挂载 executor 时 assemble() 直接抛 ToolExecutorUnavailableError（0.2 的“跑 agent 前
  // 必须先装载 executor”契约，官方 native/PTC executor 不在本包 node_modules）。
  // 这里注册一个最小 executor 桩，只为让 assemble() 走通——被测语义是「注入段已移除」，
  // 与 executor 实现无关；不注册会让断言因环境缺层而非被测行为失败。
  root.tools.setExecutor({
    describe: () => ({ schemas: [], knownNames: [] }),
    execute: async () => ({ results: [], additionalContexts: [], concluded: false }),
  });
  const assembly: any = await root.systemPrompt.assemble({});
  const section = assembly.sections.find((s: any) => s.name === "cohub:schedule");
  // 2026-09-01 起：调度参数不再注入 systemPrompt，改为运行时读取 settings（见 src/index.ts ④b 注释）
  check("注入段已移除（name=cohub:schedule）", !section);
  check("不再注入批大小 7", !section || !section.text?.includes("7"));
  check("不再注入墙钟 234567", !section || !section.text?.includes("234567"));
  check("不再注入 useJobTracking=on", !section || !section.text?.includes("job 跟踪 on"));
  check("不再注入 adaptiveBatch=off", !section || !section.text?.includes("批间自适应 off"));
  await root.fiber.dispose();
}

// ---- 用例 3：卡片 schema（CohubSettingsSchema）可读写 schedule / delegateRetry ----
{
  console.log("===== 用例 3：CohubSettingsSchema 读写 schedule / delegateRetry =====");
  const parsed = CohubSettingsSchema({ schedule: { maxParallelBatch: 5, wallClockBudgetMs: 123_456 }, delegateRetry: { maxRetries: 2 } });
  check("settings.schedule.maxParallelBatch=5", parsed.schedule.maxParallelBatch === 5);
  check("settings.schedule.wallClockBudgetMs=123456", parsed.schedule.wallClockBudgetMs === 123_456);
  // useJobTracking 已从 CohubSettingsSchema 移除 → 反向断言
  check("settings.schedule.useJobTracking 已移除 → undefined", parsed.schedule.useJobTracking === undefined);
  check("settings.delegateRetry.maxRetries=2", parsed.delegateRetry.maxRetries === 2);
  check("settings.delegateRetry.stall 缺省 enabled=false", parsed.delegateRetry.stall.enabled === false);
  const empty = CohubSettingsSchema({});
  check("空 settings.schedule 缺省齐全（maxParallelBatch=Infinity 不限制）", empty.schedule.maxParallelBatch === Number.POSITIVE_INFINITY && empty.schedule.wallClockBudgetMs === 600_000);
  check("空 settings.delegateRetry 缺省 maxRetries=0", empty.delegateRetry.maxRetries === 0);
}

// ---- 用例 4：delegate 读取 settings 优先、config 兜底（maxRetries 生效；stall 子配置生效）----
{
  console.log("===== 用例 4a：settings 优先（maxRetries=2 生效） =====");
  let spawnCount = 0;
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [] },
    subagents: {
      async startActivation(_spec: any) {
        spawnCount++;
        return {
          childId: "r" + spawnCount,
          result: Promise.resolve({ output: [{ type: "text", text: "x" }], stopReason: "aborted" }),
          async dispose() {},
        };
      },
    },
  };
  // config.maxRetries=0，但 settings 给 2 → 应重试 2 次（spawn=3）
  const tool = createDelegateTool(ctx, () => [], { delegateRetry: { maxRetries: 0 } }, () => ({ delegateRetry: { maxRetries: 2, retryDelayMs: 1 } }));
  let err: any = null;
  try { await tool.execute({ skill: "co-fixer", prompt: "任务", background: false }, makeToolRunContext({ agent: { id: "p", session: { header: makeSessionHeader({ delegationDepth: 0 }) } }, signal: new AbortController().signal })); } catch (e) { err = e; }
  check("settings.maxRetries=2 → spawn=3", spawnCount === 3);
  check("cause.retries=2", err?.cause?.retries === 2);

  console.log("===== 用例 4b：config 兜底（无 getSettings → config.maxRetries=0） =====");
  spawnCount = 0;
  const tool2 = createDelegateTool(ctx, () => [], { delegateRetry: { maxRetries: 0 } });
  err = null;
  try { await tool2.execute({ skill: "co-fixer", prompt: "任务", background: false }, makeToolRunContext({ agent: { id: "p", session: { header: makeSessionHeader({ delegationDepth: 0 }) } }, signal: new AbortController().signal })); } catch (e) { err = e; }
  check("config.maxRetries=0 → spawn=1", spawnCount === 1);
  check("cause.retries=0", err?.cause?.retries === 0);

  console.log("===== 用例 4c：settings 含 N2 stall 子配置也生效 =====");
  // settings 给 stall.enabled=true + 连续 3 次同类错误 → 看门狗提前中止并重试（spawn=2 且重试 prompt 带停滞诊断）
  const listeners = new Set<(...a: any[]) => void>();
  const stallCtx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [] },
    subagents: {
      async startActivation(spec: any) {
        spawnCount++;
        const runId = "child-" + spawnCount;
        // 入参形状双版兼容：0.2.2-rc.3 从 spec 顶层读 prompt（宿主锚点 dsh-subagent/lib/index.js:3019-3025），
        // rc.1 只读 spec.request.*；顶层优先、request 兜底。
        // 防回归断言：真实宿主 rc.3 只读顶层，顶层缺 prompt 会让停滞探测拿到空 prompt → 用例假绿
        if (!spec?.prompt) {
          throw new Error("startActivation spec 必须双写顶层 prompt（0.2.2-rc.3 只读 spec.prompt）");
        }
        const req = { signal: spec?.signal ?? spec?.request?.signal, prompt: spec?.prompt ?? spec?.request?.prompt };
        if (spawnCount === 1) {
          for (let i = 0; i < 3; i++) {
            stallCtx._emit(runId, { type: "tool/call", data: { name: "run_code", arguments: "x" } });
            stallCtx._emit(runId, { type: "tool/result", data: { message: { isError: true, content: [{ type: "text", text: "Error: boom" }] } } });
          }
        }
        const run = spawnCount > 1
          ? { id: runId, result: Promise.resolve({ output: [{ type: "text", text: "OK" }], stopReason: "completed" }), dispose() {} }
          : (() => {
              const r: any = {
                id: runId,
                result: new Promise((resolve) => {
                  const timer = setTimeout(() => resolve({ output: [{ type: "text", text: "unused" }], stopReason: "completed" }), 800);
                  req.signal.addEventListener("abort", () => { clearTimeout(timer); resolve({ output: [{ type: "text", text: "partial-1" }], stopReason: "aborted" }); }, { once: true });
                }),
                dispose() {},
              };
              return r;
            })();
        return {
          childId: run.id,
          messageId: "msg-" + spawnCount,
          result: run.result,
          async dispose() { run.dispose(); },
        };
      },
    },
    on(type: string, h: (...a: any[]) => void) {
      if (type === "session/event") { listeners.add(h); return () => listeners.delete(h); }
      return () => {};
    },
    _emit(sessionId: string, event: any) {
      const session = { id: sessionId };
      for (const h of [...listeners]) h(session, event);
    },
  };
  spawnCount = 0;
  // config 无 stall；settings 提供 stall.enabled=true
  const tool3 = createDelegateTool(stallCtx, () => [], {}, () => ({
    delegateRetry: { maxRetries: 1, retryDelayMs: 1, stall: { enabled: true, consecutiveErrors: 3, checkIntervalMs: 50 } },
  }));
  const out = await tool3.execute({ skill: "co-fixer", prompt: "任务", background: false }, makeToolRunContext({ agent: { id: "p", session: { header: makeSessionHeader({ delegationDepth: 0 }) } }, signal: new AbortController().signal }));
  check("settings.stall 生效 → 提前中止后重试成功", stripDeliverableReceipts(out) === "OK" && spawnCount === 2);
}

console.log("");
const allOk = fail === 0;
console.log(`结果: ${pass} PASS / ${fail} FAIL`);
console.log(allOk ? "✅ 全部 PASS" : "❌ 存在 FAIL");
process.exit(allOk ? 0 : 1);
