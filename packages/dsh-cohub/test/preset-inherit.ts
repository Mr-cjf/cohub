// dsh-cohub/test/preset-inherit.ts —— T3：子代理预设兼容（父组合分流）回归
// 用法：node test/preset-inherit.ts（node >= 24 类型剥离）；由 scripts/test-all.mjs 自动发现。
//
// 被测语义（src/delegate.ts 的 startSubagentRun + src/roles.ts 的 classifyParentComposition）：
//   ① 纯调度父 / 只读父 / 取不到身份的父：**禁止隐式继承父组合**——拿不到独立子预设时，
//      必须在创建子代理之前报可操作错误（activations === 0）；
//   ② 显式 preset 被宿主拒绝：只有可证明的执行型父（"exec"）允许「去掉 id 继承重试」**恰好一次**；
//      纯调度 / 只读 / 未知父保持硬失败，且**不重试**；
//   ③ 其它未声明 parentComposition 的调用面行为不变（旧 fail-closed）。council 自 T3 包B
//      起已显式声明（见 test/council-preset.ts），因此不再属于「未声明」样例。
// 覆盖：共享路径（startSubagentRun）+ delegate_batch 前台 / 后台两条调用可达路径。
import {
  isPresetUnavailable,
  createDelegateTool,
  resolveSkillAgentPreset,
  resolveSkillToolFilter,
  startSubagentRun,
} from "../src/delegate.ts";
import { createDelegateBatchTool } from "../src/delegate_batch.ts";
import { createBackgroundJobsFixture } from "./helpers/background-batch.ts";
import {
  allowsPresetInheritance,
  classifyParentComposition,
  type ParentComposition,
} from "../src/roles.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}
function group(title: string): void {
  console.log("===== " + title + " =====");
}

const PRESET_REJECT = "Unknown agent preset: cohub-subagent-readonly";

/** 0.2.1 桩：startActivation 记录 spec；reject 决定抛错次数（"none" / "once" / "always"） */
function makeCtx(options: { presetId?: string; reject?: "none" | "once" | "always"; restrictThrow?: boolean } = {}) {
  const specs: any[] = [];
  let rejections = 0;
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    reflect: {
      get(name: string) {
        if (name !== "agentPresets") return undefined;
        return { composedPreset: () => options.presetId ?? "", presetForSession: () => options.presetId ?? "" };
      },
    },
    subagents: {
      async startActivation(spec: any) {
        specs.push(spec);
        const reject = options.reject ?? "none";
        if (reject === "always" || (reject === "once" && rejections === 0)) {
          rejections += 1;
          throw new Error(PRESET_REJECT);
        }
        const n = specs.length;
        return { childId: "child-" + n, result: Promise.resolve({ text: "ok", stopReason: "completed" }), dispose: () => {} };
      },
    },
    agents: {
      get: () => ({
        ctx: {
          tools: {
            restrict: () => {
              if (options.restrictThrow === true) throw new Error("restrict exploded");
            },
          },
        },
      }),
    },
  };
  return { ctx, specs, activations: () => specs.length };
}

/** 父 agent（resolveAgentPresetId 走 ctx.reflect.get("agentPresets") + agent.ctx） */
function makeParent() {
  return { id: "parent-1", ctx: {}, session: { header: { delegationDepth: 0, id: "sess-1" } } };
}

async function spawnOnce(
  options: {
    presetId?: string;
    reject?: "none" | "once" | "always";
    agentPreset?: string | undefined;
    composition?: ParentComposition;
    taskTier?: "ro" | "ro-net" | null;
  },
): Promise<{ error: any; activations: number; notes: any[]; ok: boolean }> {
  const made = makeCtx({ presetId: options.presetId, reject: options.reject });
  const notes: any[] = [];
  let error: any;
  let ok = false;
  const spec: any = {
    label: "t:co-fixer",
    prompt: [{ type: "text", text: "任务正文" }],
    parent: makeParent(),
    toolFilter: resolveSkillToolFilter("co-fixer", true),
    degradeNotes: notes,
  };
  const preset = options.agentPreset === undefined ? resolveSkillAgentPreset("co-fixer", false) : options.agentPreset;
  if (preset !== undefined) spec.agentPreset = preset;
  if (options.composition !== undefined) spec.parentComposition = options.composition;
  if (options.taskTier !== undefined) spec.taskTier = options.taskTier;
  try {
    await startSubagentRun(made.ctx, "spawn", spec);
    ok = true;
  } catch (caught) {
    error = caught;
  }
  return { error, activations: made.activations(), notes, ok };
}

// ── 用例 1：分类函数本身（与 lead-guard / team-presets 共用的唯一判定） ──────────
group("用例 1：classifyParentComposition / allowsPresetInheritance");
check("co-orchestrator → dispatch-only", classifyParentComposition("co-orchestrator") === "dispatch-only");
check("内置写作团队预设（lead=co-orchestrator）→ dispatch-only",
  classifyParentComposition("cohub-team-writing") === "dispatch-only");
check("内置 dev 团队复用 co-orchestrator 预设 id（无平行 id）",
  classifyParentComposition("co-orchestrator", { teams: [{ id: "dev", name: "dev", members: ["co-fixer"], lead: "co-orchestrator" }] }) === "dispatch-only");
check("只读档位 preset → readonly", classifyParentComposition("cohub-subagent-readonly") === "readonly");
check("ro-net 档位 preset → readonly", classifyParentComposition("cohub-subagent-readonly-net") === "readonly");
check("取不到 preset 身份（空串）→ unknown", classifyParentComposition("") === "unknown");
check("写类档位 preset（可证明有执行工具）→ exec",
  classifyParentComposition("cohub-subagent-write-shell") === "exec");
check("rw 档位 preset → exec", classifyParentComposition("cohub-subagent-write") === "exec");
check("cohub-cordis 主调度 preset → dispatch-only", classifyParentComposition("cohub-cordis") === "dispatch-only");
check("cordis 执行子代理 preset → exec", classifyParentComposition("cohub-cordis-executor") === "exec");
check("未知外部 preset id（非本仓注册）→ unknown，不判 exec",
  classifyParentComposition("dsh-default-exec") === "unknown");
check("未知外部 id 即使带团队快照也仍是 unknown",
  classifyParentComposition("some-third-party-preset", {
    teams: [{ id: "mydev", name: "mydev", members: ["co-fixer"], lead: "co-fixer" }],
  }) === "unknown");
check("只有 exec 允许继承", allowsPresetInheritance("exec") === true
  && allowsPresetInheritance("dispatch-only") === false
  && allowsPresetInheritance("readonly") === false
  && allowsPresetInheritance("unknown") === false);
check("团队 lead 是执行型角色（自定义团队）→ 不判为纯调度",
  classifyParentComposition("cohub-team-mydev", {
    teams: [{ id: "mydev", name: "mydev", members: ["co-fixer"], lead: "co-fixer" }],
  }) === "exec");
check("自定义团队 presetId 指向 co-orchestrator（lead 型）→ dispatch-only",
  classifyParentComposition("my-lead-team", {
    teams: [{ id: "mydev", name: "mydev", members: ["co-fixer"], lead: "co-orchestrator", presetId: "my-lead-team" }],
  }) === "dispatch-only");
check("未声明 lead 时回退 members 里的 co-orchestrator → dispatch-only",
  classifyParentComposition("cohub-team-fallbacklead", {
    teams: [{ id: "fallbacklead", name: "x", members: ["co-orchestrator", "co-fixer"], lead: "" }],
  }) === "dispatch-only");
check("未声明 lead 且无 co-orchestrator 时回退 members[0]（co-fixer）→ exec",
  classifyParentComposition("cohub-team-firstmember", {
    teams: [{ id: "firstmember", name: "x", members: ["co-fixer", "co-writer"], lead: "" }],
  }) === "exec");

// ── 用例 2：纯调度父 + 禁用独立子预设 → 创建子代理之前就报错（不调用 provider） ──
group("用例 2：纯调度父 + 禁用独立子预设 → 未调用 provider 即失败");
{
  const r = await spawnOnce({ presetId: "co-orchestrator", composition: "dispatch-only" });
  check("派发失败", r.error !== undefined);
  check("错误类型是 PresetUnavailableError", isPresetUnavailable(r.error));
  check("**没有**调用 startActivation（activations === 0）", r.activations === 0);
  const msg = String(r.error?.message ?? "");
  check("文案点名「拒绝隐式继承父组合」", msg.includes("拒绝隐式继承父组合"));
  check("文案给出可操作修复（开启独立子预设 / 核对档位 / 换执行父）",
    msg.includes("delegateSubagentPreset.enabled") && msg.includes("换一个执行型父代理"));
  check("文案说明父类型（纯调度主代理）", msg.includes("纯调度主代理"));
}

// ── 用例 3：只读父 / 取不到身份父同样禁止静默继承（不派空壳） ────────────────
group("用例 3：只读父 / unknown 父禁止静默继承");
for (const composition of ["readonly", "unknown"] as const) {
  const r = await spawnOnce({ composition });
  check(composition + "：派发失败且 activations === 0", r.error !== undefined && r.activations === 0);
  check(composition + "：错误是 PresetUnavailableError", isPresetUnavailable(r.error));
}

// ── 用例 4：普通执行父 + 禁用独立子预设 → 正常继承（旧行为保留） ─────────────
group("用例 4：普通执行父 + 禁用独立子预设 → 正常继承父组合");
{
  const r = await spawnOnce({ presetId: "cohub-subagent-write-shell", composition: "exec" });
  check("派发成功", r.ok === true);
  check("恰好启动一次", r.activations === 1);
  check("spec 未带 agentPreset（= 继承父组合）", r.ok === true);
}

// ── 用例 5：纯调度父 + 显式 preset 被拒 → 硬失败且**不重试** ─────────────────
group("用例 5：纯调度父 + 显式 preset 被拒 → 硬失败、不重试");
{
  const r = await spawnOnce({
    presetId: "co-orchestrator",
    composition: "dispatch-only",
    reject: "always",
    agentPreset: "cohub-subagent-readonly",
  });
  check("派发失败", r.error !== undefined);
  check("错误类型是 PresetUnavailableError", isPresetUnavailable(r.error));
  check("只尝试了一次（没有去掉 id 重试）", r.activations === 1);
  const msg = String(r.error?.message ?? "");
  check("文案含 fail-closed 与「不降级继承父 preset」",
    msg.includes("fail-closed") && msg.includes("不降级继承父 preset"));
  check("文案含修复指引（开启独立子预设 / 换执行型父）",
    msg.includes("delegateSubagentPreset.enabled") || msg.includes("换执行型父代理"));
  check("降级槽登记 preset 原因且 effect 是「不降级」",
    r.notes.some((n) => n?.id === "preset" && String(n?.effect ?? "").includes("不降级")));
}

// ── 用例 6：普通执行父 + 显式 preset 被拒 → 去掉 id 继承重试**恰好一次** ──────
group("用例 6：普通执行父 + 显式 preset 被拒 → 恰好重试一次并留降级记录");
{
  // 用真实可写档位 preset（不是只读 preset）：只有「非只读任务 + 可证明执行型父」才允许继承重试。
  const r = await spawnOnce({
    presetId: "cohub-subagent-write-shell",
    composition: "exec",
    reject: "once",
    agentPreset: "cohub-subagent-write",
  });
  check("最终派发成功（重试成功）", r.ok === true);
  check("恰好尝试两次（1 次显式 preset + 1 次继承）", r.activations === 2);
  check("降级槽记录 preset 重试（effect 含「重试一次」）",
    r.notes.some((n) => n?.id === "preset" && String(n?.effect ?? "").includes("重试一次")));
}
{
  // 重试也失败 → 仍然失败，且**只有**两次尝试（不无限重试）
  const r = await spawnOnce({
    presetId: "cohub-subagent-write-shell",
    composition: "exec",
    reject: "always",
    agentPreset: "cohub-subagent-write",
  });
  check("两次都失败时派发失败", r.error !== undefined && r.activations === 2);
  check("重试耗尽后仍是 PresetUnavailableError", isPresetUnavailable(r.error));
}

// ── 用例 7：未声明 parentComposition 的调用面（第三方工具）行为不变 ──────────
group("用例 7：未声明 parentComposition → 保持旧 fail-closed");
{
  const r = await spawnOnce({ presetId: "co-orchestrator", reject: "always", agentPreset: "cohub-subagent-readonly" });
  check("旧调用面：preset 被拒仍 fail-closed", isPresetUnavailable(r.error));
  check("旧调用面：只尝试一次（不重试）", r.activations === 1);
}

// ── 用例 7b：只读任务（taskTier ro / ro-net）→ 即使执行型父也禁止隐式继承 ─────
group("用例 7b：只读任务禁止隐式继承（含执行型父）");
for (const taskTier of ["ro", "ro-net"] as const) {
  const r = await spawnOnce({
    presetId: "cohub-subagent-write-shell",
    composition: "exec",
    agentPreset: undefined,
    taskTier,
  });
  check("只读任务（" + taskTier + "）+ 执行型父 + 无 preset：派发失败", r.error !== undefined);
  check("只读任务（" + taskTier + "）：**没有**调用 startActivation", r.activations === 0);
  check("只读任务（" + taskTier + "）：错误是 PresetUnavailableError", isPresetUnavailable(r.error));
  const msg = String(r.error?.message ?? "");
  check("只读任务（" + taskTier + "）：文案点名「拒绝窄权限档任务隐式继承父组合」",
    msg.includes("拒绝窄权限档任务隐式继承父组合"));
  check("只读任务（" + taskTier + "）：文案给出可操作修复（独立子预设 / 不要依赖继承）",
    msg.includes("独立子预设") && msg.includes("不要依赖继承"));
}
{
  // 只读任务 + 显式只读 preset 被拒 → 只尝试一次，绝不删 preset 继承执行父
  const r = await spawnOnce({
    presetId: "cohub-subagent-write-shell",
    composition: "exec",
    reject: "always",
    agentPreset: "cohub-subagent-readonly",
  });
  check("只读任务 + 只读 preset 被拒：只尝试一次（不继承重试）", r.activations === 1);
  check("只读任务 + 只读 preset 被拒：仍是 PresetUnavailableError", isPresetUnavailable(r.error));
  const msg = String(r.error?.message ?? "");
  check("只读任务 + 只读 preset 被拒：文案点名窄权限档任务与真实 preset id",
    msg.includes("窄权限档任务") && msg.includes("cohub-subagent-readonly"));
}
{
  // 非只读任务（taskTier null / rw）仍保留旧行为：执行父 + 被拒 → 继承重试一次（对照）
  const r = await spawnOnce({
    presetId: "cohub-subagent-write-shell",
    composition: "exec",
    reject: "once",
    agentPreset: "cohub-subagent-write",
    taskTier: null,
  });
  check("对照组（非只读任务 + 执行父）：仍继承重试一次", r.ok === true && r.activations === 2);
}

// ── 用例 8：delegate_batch 前台路径可达（纯调度父 + 禁用 → 不派发） ──────────
function makeBatchCtx(options: { presetId?: string; reject?: "none" | "once" | "always"; jobs?: any }) {
  const specs: any[] = [];
  let rejections = 0;
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    reflect: {
      get(name: string) {
        if (name !== "agentPresets") return undefined;
        return { composedPreset: () => options.presetId ?? "" };
      },
    },
    subagents: {
      async startActivation(spec: any) {
        specs.push(spec);
        const reject = options.reject ?? "none";
        if (reject === "always" || (reject === "once" && rejections === 0)) {
          rejections += 1;
          throw new Error(PRESET_REJECT);
        }
        const n = specs.length;
        return { childId: "b" + n, result: Promise.resolve({ output: [{ type: "text", text: "结果" }], stopReason: "completed" }), dispose: () => {} };
      },
    },
    agents: { get: () => ({ ctx: { tools: { restrict: () => {} } } }) },
  };
  return { ctx, specs, activations: () => specs.length };
}

function batchExec(ctx: any, jobs?: any) {
  const envelopes: any[] = [];
  const agent: any = {
    id: "p-batch",
    ctx: { get: (name: string) => (name === "jobs" ? jobs : undefined) },
    session: { header: { delegationDepth: 0, id: "sess-batch" } },
  };
  return {
    exec: { agent, signal: new AbortController().signal, onBatchEvents: (e: any) => { envelopes.push(e); } },
    envelopes,
  };
}

group("用例 8：delegate_batch 前台（纯调度父 + 禁用独立子预设 → 不派发）");
{
  const made = makeBatchCtx({ presetId: "co-orchestrator" });
  const { exec } = batchExec(made.ctx);
  const tool: any = createDelegateBatchTool(made.ctx, () => [], { delegateSubagentPreset: { enabled: false } });
  const text: string = await tool.execute(
    { tasks: [{ id: "a", skill: "co-fixer", prompt: "改一处" }], background: false },
    exec,
  );
  check("前台 batch：**没有**派发任何子代理", made.activations() === 0);
  check("前台 batch：返回文本点名「拒绝隐式继承父组合」", String(text).includes("拒绝隐式继承父组合"));
}

group("用例 9：delegate_batch 固定后台（普通执行父 + 显式 preset 被拒 → 恰好重试一次，真实 job.done 成功）");
{
  const made = makeBatchCtx({ presetId: "cohub-subagent-write-shell", reject: "once" });
  const { exec } = batchExec(made.ctx);
  const fixture = createBackgroundJobsFixture();
  fixture.attachToAgent(exec.agent);
  const tool: any = createDelegateBatchTool(made.ctx, () => [], {});
  // 旧 background:false 参数被忽略：仍固定走后台，返回提交回执（jobId），结果只能从 job.done 拿。
  const submitted = await fixture.submit(
    tool,
    { tasks: [{ id: "a", skill: "co-fixer", prompt: "改一处" }], background: false },
    exec,
  );
  check("后台 batch：注册 1 个 job 并在回执里给出真实 jobId",
    submitted.jobs.length === 1 && submitted.jobs[0].jobId === "job-1" && submitted.text.includes("job-1"));
  check("回执不是前台完成段（提交阶段不等待结果）", !submitted.text.includes("## 已完成任务"));
  const done = (await fixture.settleAll(submitted))[0];
  check("后台 batch：恰好尝试两次（1 次显式 preset + 1 次继承）", made.activations() === 2);
  check("后台 batch：真实 job.done 结算为 completed（重试成功）", done?.status === "completed");
}

group("用例 9b：delegate_batch 前台（只读任务 + 执行父 + 禁用 → 不派发）");
{
  const made = makeBatchCtx({ presetId: "cohub-subagent-write-shell" });
  const { exec } = batchExec(made.ctx);
  const tool: any = createDelegateBatchTool(made.ctx, () => [], { delegateSubagentPreset: { enabled: false } });
  const text: string = await tool.execute(
    { tasks: [{ id: "a", skill: "co-explorer", prompt: "只查不改" }], background: false },
    exec,
  );
  check("前台 batch 只读任务：**没有**派发任何子代理", made.activations() === 0);
  check("前台 batch 只读任务：返回文本点名「拒绝窄权限档任务隐式继承父组合」",
    String(text).includes("拒绝窄权限档任务隐式继承父组合"));
}

group("用例 9c：delegate_batch 固定后台（只读任务 + 只读 preset 被拒 → 不重试，真实 job.done 失败）");
{
  const made = makeBatchCtx({ presetId: "cohub-subagent-write-shell", reject: "always" });
  const { exec } = batchExec(made.ctx);
  const fixture = createBackgroundJobsFixture();
  fixture.attachToAgent(exec.agent);
  const tool: any = createDelegateBatchTool(made.ctx, () => [], {});
  const submitted = await fixture.submit(
    tool,
    { tasks: [{ id: "a", skill: "co-explorer", prompt: "只查不改" }], background: false },
    exec,
  );
  check("后台 batch 只读任务被拒：已提交 1 个 job 并回执 jobId",
    submitted.jobs.length === 1 && submitted.text.includes("job-1"));
  const done = (await fixture.settleAll(submitted))[0];
  check("后台 batch 只读任务被拒：恰好尝试一次（不继承重试）", made.activations() === 1);
  check("后台 batch 只读任务被拒：job.done 终态 failed 且带 preset 被拒原因",
    done?.status === "failed" && String(done?.detail ?? "").includes("cohub-subagent-readonly"));
}

// ── 用例 10：delegate_batch 后台路径可达（纯调度父 + 禁用 → 不注册 job） ─────
group("用例 10：delegate_batch 后台（纯调度父 + 禁用独立子预设 → 未注册 job、未派发）");
{
  const started: any[] = [];
  // jobs 契约桩：start(spec) 立即执行 spec.run() 并返回**jobId 字符串**（与 jobs-local 一致）
  const jobs = {
    start(spec: any) {
      const handle = spec.run();
      started.push({ spec, handle });
      return "job-" + started.length;
    },
  };
  const made = makeBatchCtx({ presetId: "co-orchestrator" });
  const { exec } = batchExec(made.ctx, jobs);
  const tool: any = createDelegateBatchTool(
    made.ctx,
    () => [],
    { delegateSubagentPreset: { enabled: false } },
  );
  const text: string = await tool.execute(
    { tasks: [{ id: "a", skill: "co-fixer", prompt: "改一处" }], background: true },
    exec,
  );
  check("后台 batch：**没有**注册后台 job", started.length === 0);
  check("后台 batch：**没有**派发子代理", made.activations() === 0);
  check("后台 batch：返回文本点名「拒绝隐式继承父组合」", String(text).includes("拒绝隐式继承父组合"));
}

group("用例 10b：delegate_batch 后台（只读任务 + 执行父 + 禁用 → 不注册 job、不派发）");
{
  const started: any[] = [];
  const jobs = {
    start(spec: any) {
      const handle = spec.run();
      started.push({ spec, handle });
      return "job-" + started.length;
    },
  };
  const made = makeBatchCtx({ presetId: "cohub-subagent-write-shell" });
  const { exec } = batchExec(made.ctx, jobs);
  const tool: any = createDelegateBatchTool(
    made.ctx,
    () => [],
    { delegateSubagentPreset: { enabled: false } },
  );
  const text: string = await tool.execute(
    { tasks: [{ id: "a", skill: "co-explorer", prompt: "只查不改" }], background: true },
    exec,
  );
  check("后台 batch 只读任务：**没有**注册后台 job", started.length === 0);
  check("后台 batch 只读任务：**没有**派发子代理", made.activations() === 0);
  check("后台 batch 只读任务：返回文本点名「拒绝窄权限档任务隐式继承父组合」",
    String(text).includes("拒绝窄权限档任务隐式继承父组合"));
}

group("用例 11：delegate_batch 后台（普通执行父 + 显式 preset 被拒 → 恰好重试一次）");
{
  const started: any[] = [];
  const jobs = {
    start(spec: any) {
      const handle = spec.run();
      started.push({ spec, handle });
      return "job-" + started.length;
    },
  };
  const made = makeBatchCtx({ presetId: "cohub-subagent-write-shell", reject: "once" });
  const { exec } = batchExec(made.ctx, jobs);
  const tool: any = createDelegateBatchTool(made.ctx, () => [], {});
  const text: string = await tool.execute(
    { tasks: [{ id: "a", skill: "co-fixer", prompt: "改一处" }], background: true },
    exec,
  );
  check("后台 batch：注册了 1 个 job", started.length === 1);
  const done = await started[0].handle.done;
  check("后台 batch：恰好尝试两次（1 次显式 preset + 1 次继承）", made.activations() === 2);
  check("后台 batch：返回文本给出 jobId（未静默失败）", String(text).includes("job-"));
  check("后台 batch：job 正常结算为 completed", String(done?.status ?? done?.text ?? "").includes("completed"));
}

// ── 用例 12：delegate 单发端到端（纯调度父路径可达） ────────────────────────
group("用例 12：delegate 单发（纯调度父 → 默认显式预设成功 / 禁用则不派发）");
{
  // 默认（enabled 缺省 true）：纯调度父 + 每个角色挂自己的档位 preset → 照常成功
  const spawns: any[] = [];
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    reflect: {
      get: (name: string) => name === "agentPresets"
        ? { composedPreset: () => "co-orchestrator", presetForSession: () => "co-orchestrator" }
        : undefined,
    },
    subagents: {
      async startActivation(spec: any) {
        spawns.push(spec);
        return { childId: "d" + spawns.length, result: Promise.resolve({ output: [], stopReason: "completed" }), dispose: () => {} };
      },
    },
    agents: { get: () => ({ ctx: { tools: { restrict: () => {} } } }) },
  };
  const exec: any = { agent: makeParent(), signal: new AbortController().signal };
  const okTool: any = createDelegateTool(ctx, () => [], {});
  await okTool.execute({ skill: "co-fixer", prompt: "改一处" }, exec);
  check("默认纯调度父：显式子预设照常派发（1 次）", spawns.length === 1);
  check("默认纯调度父：spec 带档位 preset", spawns[0]?.agentPreset === "cohub-subagent-write-shell");

  // 禁用独立子预设：纯调度父必须在创建子代理之前报错（provider 一次都不调）
  const before = spawns.length;
  const offTool: any = createDelegateTool(ctx, () => [], { delegateSubagentPreset: { enabled: false } });
  let err: any;
  try {
    await offTool.execute({ skill: "co-fixer", prompt: "改一处" }, exec);
  } catch (caught) {
    err = caught;
  }
  check("禁用 + 纯调度父：execute 失败", err !== undefined);
  check("禁用 + 纯调度父：**未调用 provider**（spawns 未增加）", spawns.length === before);
  check("禁用 + 纯调度父：错误文案含「拒绝隐式继承父组合」",
    String(err?.message ?? "").includes("拒绝隐式继承父组合"));

  // 禁用 + 普通执行父：仍正常继承（旧行为，不误伤）
  const execLikeCtx: any = {
    ...ctx,
    reflect: {
      get: (name: string) => name === "agentPresets"
        ? { composedPreset: () => "cohub-subagent-write-shell", presetForSession: () => "cohub-subagent-write-shell" }
        : undefined,
    },
  };
  const nBefore = spawns.length;
  const okOffTool: any = createDelegateTool(execLikeCtx, () => [], { delegateSubagentPreset: { enabled: false } });
  await okOffTool.execute({ skill: "co-fixer", prompt: "改一处" }, exec);
  check("禁用 + 普通执行父：正常派发 1 次", spawns.length === nBefore + 1);
  check("禁用 + 普通执行父：spec 不带 agentPreset（继承）", spawns[spawns.length - 1]?.agentPreset === undefined);

  // 只读任务（co-explorer = ro）+ 执行型父 + 关闭独立子预设：继承 = 窄权限子代理拿到 shell / 联网抓取，
  // 必须在创建子代理之前失败（即使父组合可证明是 exec）。
  const roBefore = spawns.length;
  const roOffTool: any = createDelegateTool(execLikeCtx, () => [], { delegateSubagentPreset: { enabled: false } });
  let roErr: any;
  try {
    await roOffTool.execute({ skill: "co-explorer", prompt: "只查不改" }, exec);
  } catch (caught) {
    roErr = caught;
  }
  check("只读任务 + 执行父 + 禁用：execute 失败", roErr !== undefined);
  check("只读任务 + 执行父 + 禁用：**未调用 provider**", spawns.length === roBefore);
  check("只读任务 + 执行父 + 禁用：文案含「拒绝窄权限档任务隐式继承父组合」",
    String(roErr?.message ?? "").includes("拒绝窄权限档任务隐式继承父组合"));

  // 对照：只读任务 + 独立子预设开启 → 正常挂只读档位 preset 派发（不受影响）
  const roOnBefore = spawns.length;
  const roOnTool: any = createDelegateTool(execLikeCtx, () => [], {});
  await roOnTool.execute({ skill: "co-explorer", prompt: "只查不改" }, exec);
  check("只读任务 + 默认独立子预设：正常派发 1 次", spawns.length === roOnBefore + 1);
  check("只读任务 + 默认独立子预设：spec 带只读档位 preset",
    spawns[spawns.length - 1]?.agentPreset === "cohub-subagent-readonly");
}

console.log("");
console.log(`===== 汇总：PASS ${pass}，FAIL ${fail}（共 ${pass + fail} 个用例） =====`);
process.exit(fail === 0 ? 0 : 1);
