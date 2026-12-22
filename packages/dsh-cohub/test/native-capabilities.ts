// test/native-capabilities.ts —— 批 1「rc.4 原生能力探针 + 后台控制事件契约冻结」回归测试。
//
// 覆盖：能力目录完整性 / rc.4 能力表（available / partial / missing）/ 后台控制门控与降级结果 /
//       旧宿主与畸形 ctx 不抛异常 / 前向 park-resume 探测 / 状态机与常量冻结 / 事件契约校验器 /
//       与 lifecycle v1 共存且不改变默认行为。
// 用法：node test/native-capabilities.ts（node >= 24 类型剥离）
import assert from "node:assert";
import * as native from "../src/native-capabilities.ts";
import {
  BACKGROUND_CONTROL_ACTIONS,
  BACKGROUND_CONTROL_REJECT_CODES,
  BACKGROUND_CONTROL_REQUIREMENTS,
  BACKGROUND_CONTROL_STAGES,
  BACKGROUND_EVENT_CONTROL,
  BACKGROUND_EVENT_REQUIRED_FIELDS,
  BACKGROUND_EVENT_STATE,
  BACKGROUND_EVENT_TASK_CREATED,
  BACKGROUND_EVENT_TYPES,
  BACKGROUND_STATE_TRANSITIONS,
  BACKGROUND_SUBMIT_REQUIREMENTS,
  BACKGROUND_TASK_STATES,
  BACKGROUND_TERMINAL_STATES,
  COHUB_BACKGROUND_CONTRACT_VERSION,
  COHUB_BACKGROUND_PROTOCOL,
  COHUB_NATIVE_CAPABILITIES_PROTOCOL,
  COHUB_NATIVE_CAPABILITIES_VERSION,
  NATIVE_CAPABILITY_CATALOG,
  NATIVE_CAPABILITY_IDS,
  backgroundControlDenial,
  detectNativeCapabilities,
  hasNativeCapability,
  isBackgroundStateTransition,
  isBackgroundTerminalState,
  requireNativeCapability,
  validateBackgroundEvent,
} from "../src/native-capabilities.ts";
import type {
  BackgroundControlAction,
  BackgroundTaskState,
  NativeCapabilityEntry,
  NativeCapabilityId,
  NativeCapabilityReport,
} from "../src/native-capabilities.ts";
import {
  COHUB_LIFECYCLE_PROTOCOL,
  COHUB_LIFECYCLE_VERSION,
  LIFECYCLE_EVENT_BIND,
  LIFECYCLE_EVENT_END,
  LIFECYCLE_EVENT_START,
  createLifecycleService,
} from "../src/lifecycle.ts";
import type { DelegateEndEvent } from "../src/lifecycle.ts";

let passed = 0;
const failures: string[] = [];

function check(label: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log("  " + label + ": PASS");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(label + ": " + message);
    console.log("  " + label + ": FAIL —— " + message);
  }
}

function group(title: string): void {
  console.log("\n── " + title);
}

// ── rc.4 模拟宿主：只给出 0.3.0-rc.4 实际公开的方法（无 parkActivation / resumeActivation） ──
function makeRc4Ctx(overrides: Record<string, unknown> = {}, omit: string[] = []): { get(name: string): unknown; services: Record<string, unknown> } {
  const tools = {
    get(name: string): unknown {
      return name === "cordis_inspect" || name === "todo_write" ? { name } : undefined;
    },
    getAll(): unknown[] {
      return [{ name: "cordis_inspect" }, { name: "todo_write" }];
    },
  };
  const services: Record<string, unknown> = {
    subagents: {
      startActivation() {},
      sendMessage() {},
      interrupt() {},
      waitForTreeWork() {},
      drainDescendants() {},
      list() {},
      get() {},
      selectModel() {},
    },
    jobs: { start() {}, list() {}, get() {}, kill() {}, wait() {} },
    agentPresets: { list() {} },
    tools,
    cordisInspect: {},
    timeline: {},
    settings: { describe() {} },
    compaction: { compactIfNeeded() {} },
    ...overrides,
  };
  for (const name of omit) delete services[name];
  return { get: (name: string) => services[name], services };
}

const rc4 = makeRc4Ctx();
const rc4Report = detectNativeCapabilities(rc4);

const RC4_AVAILABLE: readonly NativeCapabilityId[] = [
  "subagents.service",
  "subagents.startActivation",
  "subagents.sendMessage",
  "subagents.interrupt",
  "subagents.waitForTreeWork",
  "subagents.drainDescendants",
  "jobs.service",
  "jobs.start",
  "jobs.list",
  "jobs.kill",
  "agentPresets.service",
  "tools.service",
  "cordisInspect.service",
  "cordisInspect.tool",
  "timeline.service",
  "todo.tool",
  "settings.service",
  "compaction.service",
];

const RC4_MISSING: readonly NativeCapabilityId[] = [
  "subagents.pauseResume",
  "subagents.pauseKeepAlive",
  "compaction.preCompactHook",
];
const RC4_PARTIAL: readonly NativeCapabilityId[] = ["subagents.resumeSameChannel"];

// ── 事件样本（校验器 + 必填字段一致性复用） ──────────────────────────────────
const base = {
  version: 1,
  protocol: COHUB_BACKGROUND_PROTOCOL,
  eventId: "evt-1",
  at: 1000,
  taskId: "task-1",
  ownerSessionId: "owner-1",
  jobId: "job-1",
};
const sampleCreated = {
  ...base,
  type: BACKGROUND_EVENT_TASK_CREATED,
  origin: "delegate",
  skill: "co-fixer",
  title: "短标题",
  parentSessionId: "owner-1",
  attempt: 1,
  dispatchId: "d-1",
  directionVersion: 1,
};
const sampleControlAccepted = {
  ...base,
  eventId: "evt-2",
  type: BACKGROUND_EVENT_CONTROL,
  controlId: "ctl-1",
  action: "pause",
  stage: "accepted",
  actorSessionId: "owner-1",
  attempt: 1,
  dispatchId: "d-1",
  itemId: "item-1",
};
const sampleControlRejected = {
  ...sampleControlAccepted,
  stage: "rejected",
  code: "CAPABILITY_UNAVAILABLE",
  message: "rc.4 无 park/resume",
};
const sampleStatePaused = {
  ...base,
  eventId: "evt-3",
  type: BACKGROUND_EVENT_STATE,
  state: "paused",
  previous: "interrupting",
  attempt: 1,
  dispatchId: "d-1",
  directionVersion: 1,
  childSessionId: "child-1",
  runId: "run-1",
  reason: "pause-requested",
};
const sampleStateCompleted = {
  ...sampleStatePaused,
  eventId: "evt-4",
  state: "completed",
  previous: "running",
  outcome: "completed",
  stopReason: "end_turn",
  reason: undefined,
};

function withoutField(sample: Record<string, unknown>, field: string): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...sample };
  delete copy[field];
  return copy;
}

function errorsOf(value: unknown): readonly string[] {
  const result = validateBackgroundEvent(value);
  assert.strictEqual(result.ok, false, "期望校验失败：" + JSON.stringify(value));
  return result.ok ? [] : result.errors;
}

// ═══════════════════════════════════════════════════════════════════════════
group("A. 版本与目录冻结");

check("版本/协议常量：探针 v1、后台契约与 lifecycle v1 同值同源", () => {
  assert.strictEqual(COHUB_NATIVE_CAPABILITIES_VERSION, 1);
  assert.strictEqual(COHUB_NATIVE_CAPABILITIES_PROTOCOL, "cohub.native-capabilities/1");
  assert.strictEqual(COHUB_BACKGROUND_PROTOCOL, "cohub.background/1");
  assert.strictEqual(COHUB_BACKGROUND_CONTRACT_VERSION, COHUB_LIFECYCLE_VERSION);
  assert.strictEqual(COHUB_BACKGROUND_CONTRACT_VERSION, 1);
  assert.strictEqual(COHUB_LIFECYCLE_VERSION, 1);
  assert.strictEqual(COHUB_LIFECYCLE_PROTOCOL, "cohub.lifecycle/1");
});

check("能力目录：与 id 表一一对应、无重复、每条冻结且证据/降级建议齐全", () => {
  assert.strictEqual(NATIVE_CAPABILITY_CATALOG.length, NATIVE_CAPABILITY_IDS.length);
  assert.strictEqual(new Set(NATIVE_CAPABILITY_IDS).size, NATIVE_CAPABILITY_IDS.length);
  assert.deepStrictEqual(
    NATIVE_CAPABILITY_CATALOG.map((spec) => spec.id),
    [...NATIVE_CAPABILITY_IDS],
  );
  assert.ok(Object.isFrozen(NATIVE_CAPABILITY_CATALOG));
  const kinds = ["service", "method", "tool", "semantic"];
  const groups = ["subagents", "jobs", "registry", "inspection", "planning", "settings", "compaction"];
  for (const spec of NATIVE_CAPABILITY_CATALOG) {
    assert.ok(Object.isFrozen(spec), spec.id + " 必须冻结");
    assert.ok(kinds.includes(spec.kind), spec.id + " kind 非法");
    assert.ok(groups.includes(spec.group), spec.id + " group 非法");
    for (const key of ["probe", "evidence", "detail", "fallback"] as const) {
      assert.ok(typeof spec[key] === "string" && spec[key].length > 0, spec.id + "." + key + " 必须非空");
    }
    assert.ok(Array.isArray(spec.limits) && Object.isFrozen(spec.limits), spec.id + ".limits 必须冻结");
  }
});

check("模块只导出纯常量/函数：不是 Cordis 插件（无 apply / inject / Config）", () => {
  assert.strictEqual("apply" in native, false);
  assert.strictEqual("inject" in native, false);
  assert.strictEqual("Config" in native, false);
  assert.strictEqual("name" in native, false);
});

check("rc.4 能力表：available / partial / missing 精确分布", () => {
  assert.strictEqual(rc4Report.version, COHUB_NATIVE_CAPABILITIES_VERSION);
  assert.strictEqual(rc4Report.protocol, COHUB_NATIVE_CAPABILITIES_PROTOCOL);
  assert.strictEqual(rc4Report.entries.length, NATIVE_CAPABILITY_IDS.length);
  assert.ok(Object.isFrozen(rc4Report));
  assert.ok(Object.isFrozen(rc4Report.entries));
  assert.ok(Object.isFrozen(rc4Report.byId));
  for (const entry of rc4Report.entries) {
    assert.ok(Object.isFrozen(entry));
    assert.ok(Object.isFrozen(entry.limits));
  }
  for (const id of RC4_AVAILABLE) {
    const entry = rc4Report.byId[id];
    assert.strictEqual(entry.status, "available", id + " 应为 available");
    assert.strictEqual(entry.usable, true, id + " 应 usable");
  }
  for (const id of RC4_MISSING) {
    const entry = rc4Report.byId[id];
    assert.strictEqual(entry.status, "missing", id + " 应为 missing");
    assert.strictEqual(entry.usable, false, id + " 不可用");
  }
  for (const id of RC4_PARTIAL) {
    const entry = rc4Report.byId[id];
    assert.strictEqual(entry.status, "partial", id + " 应为 partial");
    assert.strictEqual(entry.usable, false, id + " partial 不算可用");
  }
  assert.deepStrictEqual([...rc4Report.missing].sort(), [...RC4_MISSING].sort());
  assert.deepStrictEqual([...rc4Report.partial].sort(), [...RC4_PARTIAL].sort());
  assert.strictEqual(rc4Report.complete, false);
  assert.strictEqual(rc4Report.degraded, true);
  // 目录覆盖性：available + partial + missing = 全量 id
  assert.strictEqual(RC4_AVAILABLE.length + RC4_PARTIAL.length + RC4_MISSING.length, NATIVE_CAPABILITY_IDS.length);
});

check("rc.4 暂停/恢复三项结论有源码依据：park/resume 与 idle 保活 missing，同通道仅 partial", () => {
  const pauseResume = rc4Report.byId["subagents.pauseResume"];
  assert.strictEqual(pauseResume.status, "missing");
  assert.ok(pauseResume.evidence.includes("无 park/resume"), "pauseResume 证据应指出 rc.4 方法表无 park/resume");
  assert.ok(pauseResume.evidence.includes("index.ts"), "pauseResume 证据应含宿主源码位置");
  assert.ok(pauseResume.fallback.includes("CAPABILITY_UNAVAILABLE"));
  const keepAlive = rc4Report.byId["subagents.pauseKeepAlive"];
  assert.strictEqual(keepAlive.status, "missing");
  assert.ok(keepAlive.evidence.includes("manager.ts"), "pauseKeepAlive 证据应指向 manager.ts 自动结算");
  assert.ok(keepAlive.detail.includes("保活"));
  const sameChannel = rc4Report.byId["subagents.resumeSameChannel"];
  assert.strictEqual(sameChannel.status, "partial");
  assert.ok(sameChannel.evidence.includes("types.ts") && sameChannel.evidence.includes("manager.ts"));
  const interrupt = rc4Report.byId["subagents.interrupt"];
  assert.strictEqual(interrupt.status, "available");
  assert.ok(interrupt.detail.includes("fire-and-return"), "interrupt 必须注明 fire-and-return 语义，不能冒充暂停");
  assert.ok(interrupt.limits.some((item) => item.includes("准入")));
});

check("rc.4 后台控制门控：可提交/可 steer/可 cancel；pause/resume 必须降级", () => {
  const gate = rc4Report.background;
  assert.ok(Object.isFrozen(gate));
  assert.ok(Object.isFrozen(gate.actions));
  assert.ok(Object.isFrozen(gate.actions.pause));
  assert.strictEqual(gate.version, COHUB_BACKGROUND_CONTRACT_VERSION);
  assert.strictEqual(gate.canSubmitBackground, true);
  assert.deepStrictEqual([...gate.submitMissing], []);
  assert.strictEqual(gate.canSteer, true);
  assert.strictEqual(gate.canCancel, true);
  assert.strictEqual(gate.canPause, false);
  assert.strictEqual(gate.canResume, false);
  assert.strictEqual(gate.pauseResumeSupported, false);
  assert.deepStrictEqual([...gate.actions.steer.missing], []);
  assert.deepStrictEqual([...gate.actions.cancel.missing], []);
  assert.deepStrictEqual([...gate.actions.pause.missing], ["subagents.pauseResume", "subagents.pauseKeepAlive"]);
  assert.deepStrictEqual([...gate.actions.resume.missing], ["subagents.pauseResume", "subagents.resumeSameChannel"]);
  assert.ok(gate.note.includes("CAPABILITY_UNAVAILABLE"), "note 应明确 pause/resume 的降级码");
  assert.ok(gate.note.includes("不得默认启用"));
  assert.deepStrictEqual([...BACKGROUND_CONTROL_ACTIONS], ["steer", "pause", "resume", "cancel"]);
  assert.deepStrictEqual([...BACKGROUND_SUBMIT_REQUIREMENTS], ["jobs.service", "jobs.start"]);
  assert.ok(Object.isFrozen(BACKGROUND_CONTROL_REQUIREMENTS));
  assert.ok(BACKGROUND_CONTROL_REQUIREMENTS.cancel.includes("jobs.kill"));
  assert.ok(BACKGROUND_CONTROL_REQUIREMENTS.pause.includes("subagents.interrupt"));
  assert.ok(BACKGROUND_CONTROL_REQUIREMENTS.resume.includes("subagents.sendMessage"));
});

// ═══════════════════════════════════════════════════════════════════════════
group("B. 降级结果（不抛异常、明确返回）");

check("requireNativeCapability：rc.4 可用能力放行，缺失能力返回 CAPABILITY_UNAVAILABLE 降级", () => {
  const ok = requireNativeCapability(rc4Report, "subagents.interrupt");
  assert.strictEqual(ok.ok, true);
  assert.ok(Object.isFrozen(ok));
  if (ok.ok) assert.strictEqual(ok.status, "available");

  const denied = requireNativeCapability(rc4Report, "subagents.pauseResume");
  assert.strictEqual(denied.ok, false);
  assert.ok(Object.isFrozen(denied));
  if (!denied.ok) {
    assert.strictEqual(denied.code, "CAPABILITY_UNAVAILABLE");
    assert.strictEqual(denied.capability, "subagents.pauseResume");
    assert.strictEqual(denied.status, "missing");
    assert.ok(denied.reason.includes("subagents.pauseResume"));
    assert.ok(denied.reason.includes("rc.4") || denied.reason.includes("index.ts"));
    assert.ok(denied.fallback.length > 0);
  }
});

check("requireNativeCapability：partial 默认拒绝，allowPartial 才放行", () => {
  const denied = requireNativeCapability(rc4Report, "subagents.resumeSameChannel");
  assert.strictEqual(denied.ok, false);
  if (!denied.ok) {
    assert.strictEqual(denied.status, "partial");
    assert.strictEqual(denied.code, "CAPABILITY_UNAVAILABLE");
  }
  const allowed = requireNativeCapability(rc4Report, "subagents.resumeSameChannel", { allowPartial: true });
  assert.strictEqual(allowed.ok, true);
  if (allowed.ok) assert.strictEqual(allowed.status, "partial");
});

check("backgroundControlDenial：rc.4 上 steer/cancel 放行，pause/resume 降级（主因 pauseResume）", () => {
  assert.strictEqual(backgroundControlDenial(rc4Report, "steer"), undefined);
  assert.strictEqual(backgroundControlDenial(rc4Report, "cancel"), undefined);
  for (const action of ["pause", "resume"] as const) {
    const denial = backgroundControlDenial(rc4Report, action);
    assert.ok(denial !== undefined, action + " 必须被降级拒绝");
    assert.strictEqual(denial.ok, false);
    assert.strictEqual(denial.code, "CAPABILITY_UNAVAILABLE");
    assert.strictEqual(denial.capability, "subagents.pauseResume");
    assert.strictEqual(denial.status, "missing");
    assert.ok(denial.reason.includes(action), "reason 应包含被拒指令名");
    assert.ok(denial.fallback.length > 0);
    assert.ok(Object.isFrozen(denial));
  }
});

check("旧宿主/空 ctx：全部能力 missing，门控全关，不抛异常", () => {
  const hosts: unknown[] = [
    undefined,
    null,
    {},
    42,
    "ctx",
    () => {},
    { get() { throw new Error("旧宿主 get 抛错"); } },
    { get: 5 },
  ];
  for (const host of hosts) {
    const report = detectNativeCapabilities(host);
    assert.strictEqual(report.version, COHUB_NATIVE_CAPABILITIES_VERSION);
    assert.strictEqual(report.entries.length, NATIVE_CAPABILITY_IDS.length);
    assert.strictEqual(report.missing.length, NATIVE_CAPABILITY_IDS.length);
    assert.strictEqual(report.partial.length, 0);
    assert.strictEqual(report.complete, false);
    assert.strictEqual(report.degraded, true);
    for (const entry of report.entries) {
      assert.strictEqual(entry.status, "missing", entry.id + " 在旧宿主上应为 missing");
      assert.strictEqual(entry.usable, false);
    }
    const gate = report.background;
    assert.strictEqual(gate.canSubmitBackground, false);
    assert.strictEqual(gate.canSteer, false);
    assert.strictEqual(gate.canPause, false);
    assert.strictEqual(gate.canResume, false);
    assert.strictEqual(gate.canCancel, false);
    assert.strictEqual(gate.pauseResumeSupported, false);
    assert.deepStrictEqual([...gate.submitMissing], ["jobs.service", "jobs.start"]);
    assert.deepStrictEqual([...gate.actions.pause.missing], [...BACKGROUND_CONTROL_REQUIREMENTS.pause]);
    assert.ok(gate.note.includes("后台提交不可用"));
    const denial = backgroundControlDenial(report, "cancel");
    assert.ok(denial !== undefined);
    if (denial !== undefined) {
      assert.strictEqual(denial.code, "CAPABILITY_UNAVAILABLE");
      assert.strictEqual(denial.capability, "jobs.service");
    }
  }
  assert.strictEqual(hasNativeCapability(null, "jobs.kill"), false);
  assert.strictEqual(hasNativeCapability(undefined, "subagents.service"), false);
  assert.strictEqual(hasNativeCapability(rc4, "jobs.kill"), true);
  assert.strictEqual(hasNativeCapability(rc4, "subagents.pauseResume"), false);
});

check("畸形服务/抛错代理：不抛异常，仅把受影响能力记为 missing", () => {
  const throwing = new Proxy({}, { get() { throw new Error("trap"); } });
  const hostile = {
    get(name: string): unknown {
      if (name === "subagents") return new Proxy({}, { get() { throw new Error("subagents trap"); } });
      if (name === "jobs") return { get start() { throw new Error("start getter"); }, kill: 42 };
      if (name === "tools") return new Proxy({}, { get() { throw new Error("tools trap"); } });
      if (name === "timeline") return throwing;
      if (name === "settings") return 0;
      if (name === "compaction") return "";
      return undefined;
    },
  };
  const report = detectNativeCapabilities(hostile);
  assert.strictEqual(report.byId["subagents.service"].status, "available");
  assert.strictEqual(report.byId["subagents.interrupt"].status, "missing");
  assert.strictEqual(report.byId["subagents.sendMessage"].status, "missing");
  assert.strictEqual(report.byId["subagents.resumeSameChannel"].status, "missing");
  assert.strictEqual(report.byId["jobs.service"].status, "available");
  assert.strictEqual(report.byId["jobs.start"].status, "missing");
  assert.strictEqual(report.byId["jobs.kill"].status, "missing");
  assert.strictEqual(report.byId["tools.service"].status, "available");
  assert.strictEqual(report.byId["cordisInspect.tool"].status, "missing");
  assert.strictEqual(report.byId["todo.tool"].status, "missing");
  assert.strictEqual(report.byId["timeline.service"].status, "available");
  assert.strictEqual(report.byId["settings.service"].status, "missing");
  assert.strictEqual(report.byId["compaction.service"].status, "missing");
  assert.strictEqual(report.background.canSubmitBackground, false);
  assert.deepStrictEqual([...report.background.submitMissing], ["jobs.start"]);
  assert.strictEqual(report.background.canSteer, false);
  assert.strictEqual(report.background.canCancel, false);
  assert.strictEqual(hasNativeCapability(hostile, "jobs.start"), false);
});

check("无 ctx.get 的普通对象：回退直接属性读取", () => {
  const report = detectNativeCapabilities({ subagents: { sendMessage() {}, interrupt: "not-a-function" } });
  assert.strictEqual(report.byId["subagents.service"].status, "available");
  assert.strictEqual(report.byId["subagents.sendMessage"].status, "available");
  assert.strictEqual(report.byId["subagents.interrupt"].status, "missing");
  assert.strictEqual(report.byId["jobs.service"].status, "missing");
  // steer 只依赖 subagents（无 jobs 时本无后台任务可 steer，门控语义仍按能力判）
  assert.strictEqual(report.background.canSteer, true);
  assert.deepStrictEqual([...report.background.actions.steer.missing], []);
  assert.strictEqual(report.background.canCancel, false);
  assert.deepStrictEqual([...report.background.actions.cancel.missing], ["jobs.service", "jobs.kill"]);
});

check("ctx.get 存在但返回 null/0/空串：归一为缺失，不误判为可用服务", () => {
  const report = detectNativeCapabilities({ get: () => null });
  assert.strictEqual(report.missing.length, NATIVE_CAPABILITY_IDS.length);
});

check("垃圾报告传入 requireNativeCapability / backgroundControlDenial：返回降级对象而不抛异常", () => {
  const garbage: unknown[] = [undefined, null, {}, 42, "report", { byId: null }, { background: null }];
  for (const report of garbage) {
    const decision = requireNativeCapability(report as NativeCapabilityReport, "jobs.kill");
    assert.strictEqual(decision.ok, false);
    if (!decision.ok) {
      assert.strictEqual(decision.code, "CAPABILITY_UNAVAILABLE");
      assert.strictEqual(decision.capability, "jobs.kill");
      assert.strictEqual(decision.status, "missing");
    }
  }
  for (const report of garbage) {
    const denial = backgroundControlDenial(report as NativeCapabilityReport, "cancel");
    assert.ok(denial !== undefined);
    if (denial !== undefined) {
      assert.strictEqual(denial.code, "CAPABILITY_UNAVAILABLE");
      assert.ok(denial.reason.includes("cancel"));
    }
  }
});

check("未知/非法探针输入不会让 hasNativeCapability 抛异常", () => {
  const weird = { get() { throw new Error("x"); } };
  assert.strictEqual(hasNativeCapability(weird, "jobs.kill"), false);
  assert.strictEqual(hasNativeCapability(weird, "not-a-capability" as NativeCapabilityId), false);
  const report = detectNativeCapabilities(weird);
  assert.ok(Object.isFrozen(report.entries));
});

check("N4：恶意 ctx（Proxy 陷阱 / getter 抛错 / get 返回抛错代理）绝不抛异常，返回完整全缺失报告", () => {
  const traps: unknown[] = [
    new Proxy({}, { get() { throw new Error("trap"); } }),
    { get get() { throw new Error("getter"); } },
    { get() { throw new Error("get throws"); } },
    { get() { return new Proxy({}, { get() { throw new Error("nested"); } }); } },
  ];
  for (const ctx of traps) {
    let report: NativeCapabilityReport | undefined;
    assert.doesNotThrow(() => { report = detectNativeCapabilities(ctx); });
    assert.ok(report !== undefined);
    assert.strictEqual(report!.entries.length, NATIVE_CAPABILITY_CATALOG.length, "必须返回与目录等长的完整报告");
    assert.strictEqual(report!.background.canSubmitBackground, false);
    assert.strictEqual(report!.background.actions.pause.available, false);
    assert.ok(report!.missing.length > 0);
    assert.strictEqual(report!.complete, false);
    assert.strictEqual(report!.degraded, true);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
group("C. 前向探测（仅当宿主未来真的发布前向预留/推测接口才放行；park/resume 与 idle 保活独立判据）");

check("模拟未来宿主 parkActivation+resumeActivation+retainActivationWhileIdle：pause/resume 门控自动转可用", () => {
  const future = makeRc4Ctx({
    subagents: {
      startActivation() {},
      sendMessage() {},
      interrupt() {},
      parkActivation() {},
      resumeActivation() {},
      retainActivationWhileIdle() {},
    },
  });
  const report = detectNativeCapabilities(future);
  for (const id of ["subagents.pauseResume", "subagents.pauseKeepAlive", "subagents.resumeSameChannel"] as const) {
    assert.strictEqual(report.byId[id].status, "available", id + " 应可用");
  }
  assert.strictEqual(report.background.canPause, true);
  assert.strictEqual(report.background.canResume, true);
  assert.strictEqual(report.background.pauseResumeSupported, true);
  assert.ok(report.background.note.includes("可按契约启用"));
  assert.strictEqual(backgroundControlDenial(report, "pause"), undefined);
  assert.strictEqual(backgroundControlDenial(report, "resume"), undefined);
  assert.strictEqual(requireNativeCapability(report, "subagents.pauseResume").ok, true);
});

check("S4：pauseKeepAlive 独立探测——只有 parkActivation+resumeActivation 时 pauseResume 可用但 idle 保活仍 missing", () => {
  const pairOnly = makeRc4Ctx({
    subagents: {
      startActivation() {},
      sendMessage() {},
      interrupt() {},
      parkActivation() {},
      resumeActivation() {},
    },
  });
  const report = detectNativeCapabilities(pairOnly);
  assert.strictEqual(report.byId["subagents.pauseResume"].status, "available");
  assert.strictEqual(report.byId["subagents.resumeSameChannel"].status, "available");
  assert.strictEqual(report.byId["subagents.pauseKeepAlive"].status, "missing", "未提供 retainActivationWhileIdle 不得宣称 idle 保活");
  assert.strictEqual(report.background.canPause, false, "pause 门控同时要求 pauseKeepAlive，缺保活必须拒绝");
  assert.strictEqual(report.background.pauseResumeSupported, false);
  assert.deepStrictEqual([...report.background.actions.pause.missing], ["subagents.pauseKeepAlive"]);
  const denied = backgroundControlDenial(report, "pause");
  assert.ok(denied !== undefined);
  if (denied !== undefined) {
    assert.strictEqual(denied.capability, "subagents.pauseKeepAlive");
    assert.ok(denied.reason.includes("pauseKeepAlive"));
  }
  assert.ok(report.background.note.includes("idle 保活"));
  assert.ok(report.background.note.includes("必须以 CAPABILITY_UNAVAILABLE 降级拒绝"));
  // rc.4：note 精确陈述具体缺失项，而不是笼统的「park/resume 与 idle 保活不可用」；探测名标注为预留/推测
  assert.ok(rc4Report.background.note.includes("park/resume 原子对"));
  assert.ok(rc4Report.background.note.includes("idle 保活（独立探测）"));
  assert.ok(rc4Report.byId["subagents.pauseKeepAlive"].probe.includes("retainActivationWhileIdle"));
  assert.ok(rc4Report.byId["subagents.pauseKeepAlive"].probe.includes("预留/推测"));
  assert.ok(rc4Report.byId["subagents.pauseResume"].probe.includes("预留/推测"));
});

check("仅有 parkActivation 半套接口：仍视为不支持（必须原子成对）", () => {
  const half = makeRc4Ctx({ subagents: { startActivation() {}, sendMessage() {}, interrupt() {}, parkActivation() {} } });
  const report = detectNativeCapabilities(half);
  assert.strictEqual(report.byId["subagents.pauseResume"].status, "missing");
  assert.strictEqual(report.byId["subagents.pauseKeepAlive"].status, "missing");
  assert.strictEqual(report.byId["subagents.resumeSameChannel"].status, "partial");
  assert.strictEqual(report.background.pauseResumeSupported, false);
});

// ═══════════════════════════════════════════════════════════════════════════
group("D. 后台控制契约：事件名、状态机、常量冻结");

check("事件名冻结：background/* 与既有 delegate/* 不冲突，版本同源", () => {
  assert.strictEqual(BACKGROUND_EVENT_TASK_CREATED, "background/task-created");
  assert.strictEqual(BACKGROUND_EVENT_CONTROL, "background/control");
  assert.strictEqual(BACKGROUND_EVENT_STATE, "background/state");
  assert.deepStrictEqual([...BACKGROUND_EVENT_TYPES], ["background/task-created", "background/control", "background/state"]);
  const legacy = [LIFECYCLE_EVENT_START, LIFECYCLE_EVENT_BIND, LIFECYCLE_EVENT_END];
  assert.deepStrictEqual(legacy, ["delegate/start", "delegate/bind", "delegate/end"]);
  for (const type of BACKGROUND_EVENT_TYPES) {
    assert.ok(!(legacy as readonly string[]).includes(type), type + " 不得复用 delegate/* 事件名");
  }
  assert.ok(Object.isFrozen(BACKGROUND_EVENT_TYPES));
  assert.ok(Object.isFrozen(BACKGROUND_CONTROL_STAGES));
  assert.deepStrictEqual([...BACKGROUND_CONTROL_STAGES], ["accepted", "applied", "rejected"]);
  assert.ok(Object.isFrozen(BACKGROUND_CONTROL_REJECT_CODES));
  assert.ok(BACKGROUND_CONTROL_REJECT_CODES.includes("CAPABILITY_UNAVAILABLE"));
  assert.ok(BACKGROUND_CONTROL_REJECT_CODES.includes("TERMINAL"));
  assert.ok(BACKGROUND_CONTROL_REJECT_CODES.includes("STALE_DIRECTION"));
});

check("状态机冻结：转移表合法、终态无出边、暂停恢复路径唯一", () => {
  assert.ok(Object.isFrozen(BACKGROUND_TASK_STATES));
  assert.ok(Object.isFrozen(BACKGROUND_TERMINAL_STATES));
  assert.ok(Object.isFrozen(BACKGROUND_STATE_TRANSITIONS));
  assert.deepStrictEqual(
    [...BACKGROUND_TASK_STATES],
    ["queued", "running", "interrupting", "paused", "completed", "failed", "cancelled", "timeout", "aborted"],
  );
  assert.deepStrictEqual([...BACKGROUND_TERMINAL_STATES], ["completed", "failed", "cancelled", "timeout", "aborted"]);
  for (const state of BACKGROUND_TASK_STATES) {
    const allowed = BACKGROUND_STATE_TRANSITIONS[state];
    assert.ok(Object.isFrozen(allowed), state + " 的转移列表必须冻结");
    for (const target of allowed) {
      assert.ok((BACKGROUND_TASK_STATES as readonly string[]).includes(target), state + " → " + target + " 目标非法");
    }
    assert.strictEqual(isBackgroundTerminalState(state), (BACKGROUND_TERMINAL_STATES as readonly string[]).includes(state));
    if (isBackgroundTerminalState(state)) assert.strictEqual(allowed.length, 0, state + " 为终态不得有出边");
  }
  assert.strictEqual(isBackgroundStateTransition("queued", "running"), true);
  assert.strictEqual(isBackgroundStateTransition("queued", "cancelled"), true);
  assert.strictEqual(isBackgroundStateTransition("queued", "paused"), false);
  assert.strictEqual(isBackgroundStateTransition("running", "interrupting"), true);
  assert.strictEqual(isBackgroundStateTransition("running", "paused"), false, "暂停必须经 interrupting，不得跳步");
  assert.strictEqual(isBackgroundStateTransition("interrupting", "paused"), true);
  // B1：pause 执行器失败的回滚路径 interrupting → running 必须在冻结状态机内合法
  assert.strictEqual(isBackgroundStateTransition("interrupting", "running"), true, "pause 失败回滚 interrupting → running 必须合法");
  assert.strictEqual(isBackgroundStateTransition("interrupting", "cancelled"), true);
  assert.strictEqual(isBackgroundStateTransition("paused", "running"), true);
  assert.strictEqual(isBackgroundStateTransition("paused", "interrupting"), false);
  assert.strictEqual(isBackgroundStateTransition("paused", "cancelled"), true);
  assert.strictEqual(isBackgroundStateTransition("completed", "running"), false);
  assert.strictEqual(isBackgroundStateTransition("paused", "completed"), false);
  assert.strictEqual(isBackgroundStateTransition("nope" as BackgroundTaskState, "running"), false);
  assert.strictEqual(isBackgroundStateTransition("running", "nope" as BackgroundTaskState), false);
  assert.strictEqual(isBackgroundTerminalState("nope" as BackgroundTaskState), false);
});

check("必填字段元数据冻结且与样本一致（事件名/字段清单可机读）", () => {
  assert.ok(Object.isFrozen(BACKGROUND_EVENT_REQUIRED_FIELDS));
  for (const type of BACKGROUND_EVENT_TYPES) {
    const fields = BACKGROUND_EVENT_REQUIRED_FIELDS[type];
    assert.ok(Array.isArray(fields) && fields.length > 0 && Object.isFrozen(fields), type + " 必填字段必须冻结非空");
    for (const common of ["version", "protocol", "type", "eventId", "at", "taskId", "ownerSessionId", "jobId"]) {
      assert.ok(fields.includes(common), type + " 必须包含公共字段 " + common);
    }
  }
  assert.ok(BACKGROUND_EVENT_REQUIRED_FIELDS["background/task-created"].includes("dispatchId"));
  assert.ok(BACKGROUND_EVENT_REQUIRED_FIELDS["background/task-created"].includes("directionVersion"));
  assert.ok(BACKGROUND_EVENT_REQUIRED_FIELDS["background/control"].includes("controlId"));
  assert.ok(BACKGROUND_EVENT_REQUIRED_FIELDS["background/state"].includes("state"));
  for (const [type, sample] of [
    [BACKGROUND_EVENT_TASK_CREATED, sampleCreated],
    [BACKGROUND_EVENT_CONTROL, sampleControlAccepted],
    [BACKGROUND_EVENT_STATE, sampleStatePaused],
  ] as const) {
    for (const field of BACKGROUND_EVENT_REQUIRED_FIELDS[type]) {
      assert.ok(field in sample, "样本缺少必填字段 " + field);
    }
  }
});

// ═══════════════════════════════════════════════════════════════════════════
group("E. 事件契约校验器");

check("合法样本全部通过（task-created / control accepted / control rejected / state paused / state completed）", () => {
  for (const sample of [sampleCreated, sampleControlAccepted, sampleControlRejected, sampleStatePaused, sampleStateCompleted]) {
    const result = validateBackgroundEvent(sample);
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    if (result.ok) assert.deepStrictEqual(result.event, sample);
    assert.ok(Object.isFrozen(result));
  }
});

check("每类事件逐个删除必填字段都必须校验失败并点名该字段", () => {
  for (const [type, sample] of [
    [BACKGROUND_EVENT_TASK_CREATED, sampleCreated],
    [BACKGROUND_EVENT_CONTROL, sampleControlAccepted],
    [BACKGROUND_EVENT_STATE, sampleStatePaused],
  ] as const) {
    for (const field of BACKGROUND_EVENT_REQUIRED_FIELDS[type]) {
      const errors = errorsOf(withoutField(sample, field));
      assert.ok(errors.length > 0);
      if (!errors.some((line) => line.includes(field))) {
        assert.fail(type + " 删除 " + field + " 后错误未点名该字段：" + errors.join(" | "));
      }
    }
  }
});

check("非对象/畸形输入返回 ok:false，不抛异常", () => {
  for (const value of [null, undefined, 42, "event", true, [], () => {}]) {
    const result = validateBackgroundEvent(value);
    assert.strictEqual(result.ok, false);
    assert.ok(Object.isFrozen(result));
  }
  const throwingProxy = new Proxy({}, { get() { throw new Error("trap"); } });
  assert.strictEqual(validateBackgroundEvent(throwingProxy).ok, false);
  const throwingGetter = { get type(): string { throw new Error("boom"); } };
  const getterResult = validateBackgroundEvent(throwingGetter);
  assert.strictEqual(getterResult.ok, false);
  if (!getterResult.ok) assert.ok(getterResult.errors.length > 0);
});

check("task-created：版本/协议/origin/数值/可选字段类型全部受检", () => {
  assert.ok(errorsOf({ ...sampleCreated, version: 2 }).some((line) => line.includes("version")));
  assert.ok(errorsOf({ ...sampleCreated, protocol: "cohub.background/2" }).some((line) => line.includes("protocol")));
  assert.ok(errorsOf({ ...sampleCreated, type: "background/legacy" }).some((line) => line.includes("type")));
  assert.ok(errorsOf({ ...sampleCreated, origin: "tool" }).some((line) => line.includes("origin")));
  assert.ok(errorsOf({ ...sampleCreated, attempt: 0 }).some((line) => line.includes("attempt")));
  assert.ok(errorsOf({ ...sampleCreated, attempt: 1.5 }).some((line) => line.includes("attempt")));
  assert.ok(errorsOf({ ...sampleCreated, directionVersion: 0 }).some((line) => line.includes("directionVersion")));
  assert.ok(errorsOf({ ...sampleCreated, skill: "" }).some((line) => line.includes("skill")));
  assert.ok(errorsOf({ ...sampleCreated, title: "" }).some((line) => line.includes("title")));
  assert.ok(errorsOf({ ...sampleCreated, parentSessionId: 7 }).some((line) => line.includes("parentSessionId")));
  assert.ok(errorsOf({ ...sampleCreated, rootSessionId: 5 }).some((line) => line.includes("rootSessionId")));
  assert.ok(errorsOf({ ...sampleCreated, itemId: "" }).some((line) => line.includes("itemId")));
  assert.ok(errorsOf({ ...sampleCreated, at: Number.NaN }).some((line) => line.includes("at")));
  assert.ok(errorsOf({ ...sampleCreated, at: Number.POSITIVE_INFINITY }).some((line) => line.includes("at")));
  assert.ok(errorsOf({ ...sampleCreated, taskId: "" }).some((line) => line.includes("taskId")));
  // 合法的可选字段可通过
  assert.strictEqual(validateBackgroundEvent({ ...sampleCreated, origin: "delegate_batch", itemId: "item-1", rootSessionId: "root-1" }).ok, true);
});

check("control：action/stage 枚举受检；rejected 必须带合法 code，非 rejected 不得带 code", () => {
  assert.ok(errorsOf({ ...sampleControlAccepted, action: "status" }).some((line) => line.includes("action")));
  assert.ok(errorsOf({ ...sampleControlAccepted, stage: "done" }).some((line) => line.includes("stage")));
  assert.ok(errorsOf({ ...sampleControlAccepted, controlId: "" }).some((line) => line.includes("controlId")));
  assert.ok(errorsOf({ ...sampleControlAccepted, actorSessionId: "" }).some((line) => line.includes("actorSessionId")));
  // rejected 缺 code / code 非法
  const rejectedNoCode = { ...sampleControlRejected };
  delete (rejectedNoCode as Record<string, unknown>).code;
  assert.ok(errorsOf(rejectedNoCode).some((line) => line.includes("rejected") && line.includes("code")));
  assert.ok(errorsOf({ ...sampleControlRejected, code: "NOT_A_CODE" }).some((line) => line.includes("code")));
  // accepted / applied 带 code 非法
  assert.ok(errorsOf({ ...sampleControlAccepted, code: "TERMINAL" }).some((line) => line.includes("code")));
  assert.ok(errorsOf({ ...sampleControlAccepted, stage: "applied", code: "TERMINAL" }).some((line) => line.includes("code")));
  // 合法 applied 无 code 通过
  assert.strictEqual(validateBackgroundEvent({ ...sampleControlAccepted, stage: "applied", directionVersion: 2 }).ok, true);
  for (const action of BACKGROUND_CONTROL_ACTIONS) {
    for (const stage of BACKGROUND_CONTROL_STAGES) {
      const event: Record<string, unknown> = { ...sampleControlAccepted, action, stage };
      if (stage === "rejected") event.code = "INVALID_STATE";
      assert.strictEqual(validateBackgroundEvent(event).ok, true, action + "/" + stage + " 应合法");
    }
  }
  for (const code of BACKGROUND_CONTROL_REJECT_CODES) {
    assert.strictEqual(validateBackgroundEvent({ ...sampleControlRejected, code }).ok, true, "code " + code + " 应合法");
  }
  assert.ok(errorsOf({ ...sampleControlAccepted, attempt: 0 }).some((line) => line.includes("attempt")));
  assert.ok(errorsOf({ ...sampleControlAccepted, message: 5 }).some((line) => line.includes("message")));
});

check("state：枚举/状态转移/终态 outcome 一致性全部受检", () => {
  assert.ok(errorsOf({ ...sampleStatePaused, state: "done" }).some((line) => line.includes("state")));
  assert.ok(errorsOf({ ...sampleStatePaused, previous: "bogus" }).some((line) => line.includes("previous")));
  // 非法转移：running → paused（跳步）/ queued → completed / paused → interrupting
  assert.ok(errorsOf({ ...sampleStatePaused, previous: "running" }).some((line) => line.includes("非法状态转移")));
  assert.ok(errorsOf({ ...sampleStateCompleted, state: "completed", previous: "queued" }).some((line) => line.includes("非法状态转移")));
  assert.ok(errorsOf({ ...sampleStatePaused, state: "interrupting", previous: "paused" }).some((line) => line.includes("非法状态转移")));
  // 终态必须带匹配 outcome
  const completedNoOutcome = { ...sampleStateCompleted };
  delete (completedNoOutcome as Record<string, unknown>).outcome;
  assert.ok(errorsOf(completedNoOutcome).some((line) => line.includes("outcome")));
  assert.ok(errorsOf({ ...sampleStateCompleted, outcome: "failed" }).some((line) => line.includes("outcome")));
  // 非终态/取消态不得带 outcome
  assert.ok(errorsOf({ ...sampleStatePaused, outcome: "completed" }).some((line) => line.includes("outcome")));
  assert.ok(errorsOf({ ...sampleStateCompleted, state: "cancelled", outcome: "cancelled" }).some((line) => line.includes("outcome")));
  // 取消终态（无 outcome）合法
  assert.strictEqual(validateBackgroundEvent({ ...sampleStatePaused, state: "cancelled", previous: "paused", reason: "control-cancel" }).ok, true);
  // S7：未绑定 dispatchId 的 cancelled 终态事件（以 taskId 关联）合法；其它状态缺 dispatchId 仍非法
  const cancelledNoDispatch: Record<string, unknown> = { ...sampleStatePaused, state: "cancelled", previous: "running", reason: "control-cancel" };
  delete cancelledNoDispatch.dispatchId;
  assert.strictEqual(validateBackgroundEvent(cancelledNoDispatch).ok, true, "cancelled 终态可省略 dispatchId");
  const pausedNoDispatch: Record<string, unknown> = { ...sampleStatePaused };
  delete pausedNoDispatch.dispatchId;
  assert.ok(errorsOf(pausedNoDispatch).some((line) => line.includes("dispatchId")), "非终态缺 dispatchId 仍报错");
  const completedNoDispatch: Record<string, unknown> = { ...sampleStateCompleted };
  delete completedNoDispatch.dispatchId;
  assert.ok(errorsOf(completedNoDispatch).some((line) => line.includes("dispatchId")), "completed 缺 dispatchId 仍报错");
  // B1：interrupting → running（pause 失败回滚）事件合法
  assert.strictEqual(validateBackgroundEvent({ ...sampleStatePaused, state: "running", previous: "interrupting", reason: "pause-failed" }).ok, true);
  // 全部终态 outcome=state 合法（cancelled 除外）
  for (const terminal of ["completed", "failed", "timeout", "aborted"] as const) {
    const ok = validateBackgroundEvent({ ...sampleStateCompleted, state: terminal, previous: "running", outcome: terminal });
    assert.strictEqual(ok.ok, true, terminal + " 应合法");
  }
  // 数值/字符串字段
  assert.ok(errorsOf({ ...sampleStatePaused, attempt: 0 }).some((line) => line.includes("attempt")));
  assert.ok(errorsOf({ ...sampleStatePaused, dispatchId: "" }).some((line) => line.includes("dispatchId")));
  assert.ok(errorsOf({ ...sampleStatePaused, directionVersion: 0 }).some((line) => line.includes("directionVersion")));
  assert.ok(errorsOf({ ...sampleStatePaused, runId: 9 }).some((line) => line.includes("runId")));
  assert.ok(errorsOf({ ...sampleStatePaused, reason: 9 }).some((line) => line.includes("reason")));
  // 合法路径：queued→running→interrupting→paused→running→completed
  const chain: BackgroundTaskState[] = ["queued", "running", "interrupting", "paused", "running", "completed"];
  for (let index = 1; index < chain.length; index += 1) {
    assert.strictEqual(isBackgroundStateTransition(chain[index - 1], chain[index]), true, chain[index - 1] + " → " + chain[index]);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
group("F. 与 lifecycle v1 兼容 / 不改默认行为");

check("lifecycle v1 服务照常工作：既有 delegate/end 语义与协议未受新契约影响", () => {
  const service = createLifecycleService({ readConfig: () => ({}), pollIntervalMs: 600_000 });
  assert.strictEqual(service.version, 1);
  assert.strictEqual(service.protocol, "cohub.lifecycle/1");
  const ends: DelegateEndEvent[] = [];
  const off = service.on("delegate/end", (event) => ends.push(event));
  service.observer.onAttempt?.({ skill: "co-fixer", attempt: 1, childSessionId: "child-1", startedAt: 10, endedAt: 20, outcome: "completed", dispatchId: "d-1" });
  service.observer.onAttempt?.({ skill: "co-fixer", attempt: 1, childSessionId: "child-1", startedAt: 10, endedAt: 20, outcome: "completed", dispatchId: "d-1" });
  assert.strictEqual(ends.length, 1, "终态幂等保持不变");
  assert.strictEqual(ends[0].version, COHUB_BACKGROUND_CONTRACT_VERSION);
  assert.strictEqual(ends[0].outcome, "completed");
  assert.ok(Object.isFrozen(ends[0]));
  off();
  service.dispose();
});

check("后台事件不并入旧 delegate 事件族：旧类型常量集合与新事件族交集为空", () => {
  const legacy = new Set<string>([LIFECYCLE_EVENT_START, LIFECYCLE_EVENT_BIND, LIFECYCLE_EVENT_END]);
  for (const type of BACKGROUND_EVENT_TYPES) assert.strictEqual(legacy.has(type), false);
  // 新事件族只以 background/ 为前缀；delegate/ 前缀保留给既有生命周期事件
  for (const type of BACKGROUND_EVENT_TYPES) assert.ok(type.startsWith("background/"));
  for (const type of legacy) assert.ok(type.startsWith("delegate/"));
});

// ═══════════════════════════════════════════════════════════════════════════
const failed = failures.length;
console.log("\n结果: " + passed + " PASS / " + failed + " FAIL");
if (failed > 0) {
  for (const line of failures) console.log("  ✗ " + line);
  process.exit(1);
}
process.exit(0);
