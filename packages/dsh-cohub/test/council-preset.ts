// dsh-cohub/test/council-preset.ts —— T3 包B：council 的 councillor 绝不继承父组合
// 用法：node test/council-preset.ts（node >= 24 类型剥离）；由 scripts/test-all.mjs 自动发现。
//
// 被测语义（src/council.ts + src/delegate.ts 的 startSubagentRun）：
//   ① council 的每个 councillor 都**显式**带独立只读档位（presetForTier("ro") =
//      "cohub-subagent-readonly"）与 parentComposition；纯调度父（co-orchestrator）下
//      不会派生出「继承父组合的空壳子代理」；
//   ② 只读父（cohub-subagent-readonly）同样显式档位；
//   ③ 普通执行父（分类为 "exec"）不被裁：仍然显式只读档位、模型并行与聚合保持；
//   ④ 档位在宿主侧缺失/被拒：councillor 逐个失败，且**只有可证明的执行型父**允许
//      「去掉档位继承重试一次」——纯调度 / 只读 / 未知父一律不重试；错误里带真实
//      preset id 与修复提示，绝不静默继承父组合。
import { createCouncilTool } from "../src/council.ts";
import { classifyParentComposition } from "../src/roles.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}
function group(title: string): void {
  console.log("===== " + title + " =====");
}

const RO_PRESET = "cohub-subagent-readonly";
const EMPTY_SNAPSHOT = { teams: [], customRoles: [], roleOverrides: [] };

/** 双形状桩：记录 startActivation 收到的 spec；rejectPreset 决定是否拒绝显式档位 */
function makeCtx(options: { presetId?: string; rejectPreset?: boolean } = {}) {
  const specs: any[] = [];
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    reflect: {
      get(name: string) {
        if (name !== "agentPresets") return undefined;
        const id = options.presetId ?? "";
        return { composedPreset: () => id, presetForSession: () => id };
      },
    },
    subagents: {
      async startActivation(spec: any) {
        specs.push(spec);
        if (options.rejectPreset === true) {
          throw new Error("Unknown agent preset: " + RO_PRESET);
        }
        const n = specs.length;
        return {
          childId: "council-child-" + n,
          messageId: "council-msg-" + n,
          result: Promise.resolve({
            output: [{ type: "text", text: "councillor 结论 #" + n }],
            stopReason: "completed",
          }),
          async dispose() {},
        };
      },
    },
    agents: {
      get: () => ({ ctx: { tools: { restrict: () => {} } } }),
    },
  };
  return { ctx, specs };
}

// 测试桩：只提供 council 实际读取的字段（id / ctx / session.header），不做 Agent 全量实现
function makeParent(): any {
  return { id: "council-parent", ctx: {}, session: { header: { delegationDepth: 0, id: "sess-council" } } };
}

const councillors = [
  { name: "expert1", provider: "p1", model: "m1" },
  { name: "expert2", provider: "p2", model: "m2" },
];

async function runCouncil(presetId: string, rejectPreset = false) {
  const made = makeCtx({ presetId, rejectPreset });
  const tool = createCouncilTool({
    getCouncillors: () => councillors,
    councilTimeoutMs: 5000,
    councilProvider: "spawn",
    // 纯调度父（co-orchestrator）的判定不依赖团队快照；团队型纯调度父由 index.ts 接入 settings
    parentSnapshot: () => ({ ...EMPTY_SNAPSHOT }),
  }, made.ctx);
  // 测试桩只提供 council 实际读取的字段（agent / signal）；ToolRunContext 其余成员不参与
  const runCtx: any = { agent: makeParent(), signal: new AbortController().signal };
  const out = await tool.execute({ prompt: "要不要重构？" }, runCtx);
  return { specs: made.specs, text: String(out) };
}

// ── ① 纯调度父：每个 councillor 显式独立只读档位 ────────────────────────────
group("① 纯调度父（co-orchestrator）→ councillor 显式只读档位，不继承父组合");
{
  check("父组合被判定为 dispatch-only", classifyParentComposition("co-orchestrator", EMPTY_SNAPSHOT) === "dispatch-only");
  const r = await runCouncil("co-orchestrator");
  check("启动了 2 个 councillor（模型并行保留）", r.specs.length === 2);
  check("每个 spec 顶层 agentPreset 都是 " + RO_PRESET, r.specs.every((s) => s?.agentPreset === RO_PRESET));
  check("每个 spec 的 request.agentPreset 同为显式档位（双写兼容）",
    r.specs.every((s) => s?.request?.agentPreset === RO_PRESET));
  check("模型路由仍按 councillor 配置（m1 / m2）",
    r.specs[0]?.agentOptions?.model === "m1" && r.specs[1]?.agentOptions?.model === "m2");
  check("聚合与计数保持（Council: 2/2）", r.text.includes("Council: 2/2 councillors responded"));

  // parentComposition 不透传到 startActivation（宿主契约里没有该字段），只能按**行为**证明：
  // 纯调度父 + 档位被拒 → 不得继承重试，每个 councillor 恰好 1 次尝试。
  const rejected = await runCouncil("co-orchestrator", true);
  check("dispatch-only 父：档位被拒时不继承重试（2 次尝试 = 2 councillor × 1）", rejected.specs.length === 2);
}

// ── ② 只读父：同样显式档位，且拒绝时不重试 ────────────────────────────────
group("② 只读父（" + RO_PRESET + "）→ 显式只读档位");
{
  check("父组合被判定为 readonly", classifyParentComposition(RO_PRESET, EMPTY_SNAPSHOT) === "readonly");
  const r = await runCouncil(RO_PRESET);
  check("每个 spec 显式带 " + RO_PRESET,
    r.specs.length === 2 && r.specs.every((s) => s?.agentPreset === RO_PRESET));
  check("聚合保持（Council: 2/2）", r.text.includes("Council: 2/2 councillors responded"));
  const rejected = await runCouncil(RO_PRESET, true);
  check("readonly 父：档位被拒时不继承重试（2 次尝试）", rejected.specs.length === 2);
}

// ── ③ 普通执行父：不被裁（显式档位 + 并行 + 聚合）；exec 才允许继承重试 ─────
group("③ 普通执行父（unknown / exec）→ 行为正常，不因本包被裁");
{
  check("取不到 preset 的父 → unknown（council 仍显式档位）", classifyParentComposition("", EMPTY_SNAPSHOT) === "unknown");
  const unknownParent = await runCouncil("");
  check("unknown 父：每个 spec 仍显式带 " + RO_PRESET,
    unknownParent.specs.length === 2 && unknownParent.specs.every((s) => s?.agentPreset === RO_PRESET));
  check("unknown 父：聚合保持（Council: 2/2）", unknownParent.text.includes("Council: 2/2 councillors responded"));
  const unknownRejected = await runCouncil("", true);
  check("unknown 父：档位被拒时不继承重试（2 次尝试）", unknownRejected.specs.length === 2);

  // 用真实已注册的可写档位 preset 当执行型父（旧 fixture 的 "dsh-default-exec" 不是本仓 preset）。
  const execParent = await runCouncil("cohub-subagent-write-shell");
  check("执行父（非调度/非只读）仍显式只读档位，不被换成继承",
    execParent.specs.length === 2 && execParent.specs.every((s) => s?.agentPreset === RO_PRESET));
  check("执行父：聚合保持（Council: 2/2）", execParent.text.includes("Council: 2/2 councillors responded"));
  // 关键回归：council 的 councillor 是只读任务（taskTier "ro"），即使父组合可证明是执行型，
  // 也只允许用独立只读 preset——被拒时每个 councillor 只尝试一次，绝不降级继承执行父的写权限。
  const execRejected = await runCouncil("cohub-subagent-write-shell", true);
  check("exec 父：只读任务被拒也不继承重试（2 次尝试 = 2 councillor × 1）", execRejected.specs.length === 2);
  check("exec 父：所有尝试都带显式只读档位（没有去 id 继承）",
    execRejected.specs.every((s) => s?.agentPreset === RO_PRESET));
}

// ── ④ 纯调度父 + 档位被拒：fail-closed，带真实 id 与修复提示 ──────────────
group("④ 显式档位被宿主拒绝 → councillor 失败且带真实 id / 修复提示");
{
  const r = await runCouncil("co-orchestrator", true);
  check("每个 councillor 只尝试一次（不继承重试）", r.specs.length === 2);
  check("聚合显示 0/2（全部失败）", r.text.includes("Council: 0/2 councillors responded"));
  check("错误里带真实 preset id", r.text.includes(RO_PRESET));
  check("错误里带修复提示（独立子预设 / 不要依赖继承）",
    r.text.includes("独立子预设") || r.text.includes("不要依赖继承"));
}

// ── ⑤ 动态快照与配置校验：设置页保存后下一次调用即生效 ────────────────────
group("⑤ councillor 快照 / 校验 / 每次调用实时读取");
{
  const run = async (getCouncillors: () => any[], presetId = "co-orchestrator") => {
    const made = makeCtx({ presetId });
    const tool = createCouncilTool({
      getCouncillors,
      councilTimeoutMs: 5000,
      councilProvider: "spawn",
    }, made.ctx);
    const runCtx: any = { agent: makeParent(), signal: new AbortController().signal };
    let error = "";
    let text = "";
    try {
      text = String(await tool.execute({ prompt: "要不要重构？" }, runCtx));
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    return { specs: made.specs, text, error };
  };

  const empty = await run(() => []);
  check("0 个 councillor：工具调用报错并指到设置页", empty.error.includes("设置 → CoHub 代理 → 多模型共识"));
  check("0 个 councillor：不发起任何子代理请求", empty.specs.length === 0);

  const one = await run(() => [{ name: "solo", provider: "p1", model: "m1" }]);
  check("1 个 councillor：旧配置仍可运行", one.error === "" && one.specs.length === 1);
  check("1 个 councillor：footer 如实显示 1/1", one.text.includes("Council: 1/1 councillors responded"));

  const missing = await run(() => [
    { name: "ok", provider: "p1", model: "m1" },
    { name: "bad", provider: " ", model: "m2" },
  ]);
  check("缺 provider：在请求前失败并指出第 2 行", missing.error.includes("第 2 个 councillor") && missing.error.includes("provider"));
  check("缺 provider：不会发起任何请求（先校验整组）", missing.specs.length === 0);

  const duplicate = await run(() => [
    { name: "same", provider: "p1", model: "m1" },
    { name: " same ", provider: "p2", model: "m2" },
  ]);
  check("去空白后重名：在请求前失败", duplicate.error.includes("名称") && duplicate.error.includes("重复") && duplicate.specs.length === 0);

  // 同一个工具实例，两次调用之间换配置：第二次必须使用新快照
  let live = [
    { name: "first-a", provider: "p1", model: "m1", reasoningEffort: " high " },
    { name: "first-b", provider: "p2", model: "m2" },
  ];
  const made = makeCtx({ presetId: "co-orchestrator" });
  const tool = createCouncilTool({
    getCouncillors: () => live,
    councilTimeoutMs: 5000,
    councilProvider: "spawn",
  }, made.ctx);
  const runCtx: any = { agent: makeParent(), signal: new AbortController().signal };
  await tool.execute({ prompt: "第一轮" }, runCtx);
  live = [
    { name: "second-a", provider: "p3", model: "m3", reasoningEffort: "low" },
    { name: "second-b", provider: "p4", model: "m4" },
  ];
  await tool.execute({ prompt: "第二轮" }, runCtx);
  check("首次调用使用初始 2 个模型（m1 / m2）",
    made.specs.length === 4
      && made.specs[0]?.agentOptions?.model === "m1"
      && made.specs[1]?.agentOptions?.model === "m2");
  check("同一工具实例第二次调用改用新快照（m3 / m4）",
    made.specs.length === 4
      && made.specs[2]?.agentOptions?.model === "m3"
      && made.specs[3]?.agentOptions?.model === "m4");
  check("councillor reasoningEffort trim 后透传到 agentOptions，留空不写该键",
    made.specs[0]?.agentOptions?.reasoningEffort === "high"
      && !Object.prototype.hasOwnProperty.call(made.specs[1]?.agentOptions ?? {}, "reasoningEffort"));
  check("同一工具实例第二次调用改用新 reasoningEffort 快照（low）",
    made.specs[2]?.agentOptions?.reasoningEffort === "low"
      && !Object.prototype.hasOwnProperty.call(made.specs[3]?.agentOptions ?? {}, "reasoningEffort"));
}

console.log("");
const allOk = fail === 0;
console.log(`结果: ${pass} PASS / ${fail} FAIL`);
console.log(allOk ? "✅ 全部 PASS" : "❌ 存在 FAIL");
process.exit(allOk ? 0 : 1);
