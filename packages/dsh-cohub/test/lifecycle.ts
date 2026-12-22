// test/lifecycle.ts —— 内核生命周期服务 cohubLifecycle（T2）回归测试：独立运行，不连真宿主。
//
// 覆盖：版本化服务契约 / start→bind→end 事件与 dispatchId 关联 / 重复终态与迟到 start 幂等 /
//       无 dispatchId 的 legacy 关联 / 订阅者抛错隔离 / 只读配置快照与 revision / 取消订阅与 dispose。
// 用法：node test/lifecycle.ts（node >= 24 类型剥离）
import assert from "node:assert";
import {
  COHUB_LIFECYCLE_PROTOCOL,
  COHUB_LIFECYCLE_SERVICE,
  COHUB_LIFECYCLE_VERSION,
  createLifecycleService,
  nextDispatchId,
  nextOfficeDispatchId,
} from "../src/lifecycle.ts";
import type {
  CohubLifecycleEvent,
  DelegateBindEvent,
  DelegateEndEvent,
  DelegateStartEvent,
  LifecycleConfigSource,
} from "../src/lifecycle.ts";

let passed = 0;
function check(label: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log("  " + label + ": PASS");
}

const MODEL = { id: "m", provider: "p", source: "activation" as const, inference: "unknown" as const };
const warns: string[] = [];
let config: LifecycleConfigSource = {
  skills: [{ name: "alpha", provider: "p", model: "m", maxTokens: 100, reasoningEffort: "high" }],
  customRoles: [],
  roleOverrides: [],
  teams: [{ id: "custom-team", name: "自定义团队", members: ["co-oracle"], lead: "co-oracle" }],
  activeTeam: "custom-team",
};
// pollIntervalMs 给一个很长的值：本测试不依赖轮询，配置变更全由 getConfig() 触发。
const service = createLifecycleService({
  readConfig: () => config,
  logger: { warn: (...args: unknown[]) => { warns.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" ")); } },
  pollIntervalMs: 600_000,
});
const events: CohubLifecycleEvent[] = [];
const offAll = service.subscribe((e) => events.push(e));
const typedEnds: string[] = [];
const offEnd = service.on("delegate/end", (e) => typedEnds.push(e.dispatchId + ":" + e.outcome));
let throwingCalls = 0;
const offThrow = service.on("delegate/start", () => {
  throwingCalls += 1;
  throw new Error("订阅者炸了");
});
// 注册在抛错订阅者之后：仍必须收到事件（逐个隔离）。
const startsAfterThrow: string[] = [];
service.on("delegate/start", (e) => startsAfterThrow.push(e.dispatchId));
const obs = service.observer;

const ofDispatch = <T extends CohubLifecycleEvent>(id: string, type: T["type"]) =>
  events.filter((e): e is T => e.dispatchId === id && e.type === type);

check("服务对象版本化契约（name/version/protocol）", () => {
  assert.strictEqual(service.name, COHUB_LIFECYCLE_SERVICE);
  assert.strictEqual(service.name, "cohubLifecycle");
  assert.strictEqual(service.version, COHUB_LIFECYCLE_VERSION);
  assert.strictEqual(service.version, 1);
  assert.strictEqual(service.protocol, COHUB_LIFECYCLE_PROTOCOL);
  assert.strictEqual(service.protocol, "cohub.lifecycle/1");
  assert.ok(Object.isFrozen(service));
});

check("dispatchId 生成器：单调唯一、保留前缀、旧名兼容", () => {
  const a = nextDispatchId("delegate");
  const b = nextDispatchId("delegate");
  assert.ok(a.startsWith("delegate-"));
  assert.notStrictEqual(a, b);
  const c = nextOfficeDispatchId("batch");
  assert.ok(c.startsWith("batch-"));
});

obs.onAttemptStart!({ skill: "alpha", attempt: 1, rootSessionId: "root1", parentSessionId: "root1", task: "alpha", startedAt: 1000, dispatchId: "d-1", teamId: "t1", model: MODEL });
obs.onAttemptBind!({ skill: "alpha", attempt: 1, childSessionId: "child-1", dispatchId: "d-1" });
obs.onAttempt!({ skill: "alpha", attempt: 1, childSessionId: "child-1", startedAt: 1000, endedAt: 1500, outcome: "completed", dispatchId: "d-1", rootSessionId: "root1", teamId: "t1" });

check("d-1：start → bind → end 按 dispatchId 关联，字段齐全且冻结", () => {
  const mine = events.filter((e) => e.dispatchId === "d-1");
  assert.deepStrictEqual(mine.map((e) => e.type), ["delegate/start", "delegate/bind", "delegate/end"]);
  for (const e of mine) {
    assert.strictEqual(e.version, 1);
    assert.ok(Object.isFrozen(e));
  }
  const start = ofDispatch<DelegateStartEvent>("d-1", "delegate/start")[0];
  if (!start || start.type !== "delegate/start") throw new Error("缺 delegate/start");
  assert.strictEqual(start.skill, "alpha");
  assert.strictEqual(start.attempt, 1);
  assert.strictEqual(start.rootSessionId, "root1");
  assert.strictEqual(start.parentSessionId, "root1");
  assert.strictEqual(start.task, "alpha");
  assert.strictEqual(start.teamId, "t1");
  assert.strictEqual(start.startedAt, 1000);
  assert.deepStrictEqual(start.model, MODEL);
  assert.ok(Object.isFrozen(start.model));
  const bind = ofDispatch<DelegateBindEvent>("d-1", "delegate/bind")[0];
  if (!bind || bind.type !== "delegate/bind") throw new Error("缺 delegate/bind");
  assert.strictEqual(bind.childSessionId, "child-1");
  assert.strictEqual(typeof bind.boundAt, "number");
  const end = ofDispatch<DelegateEndEvent>("d-1", "delegate/end")[0];
  if (!end || end.type !== "delegate/end") throw new Error("缺 delegate/end");
  assert.strictEqual(end.childSessionId, "child-1");
  assert.strictEqual(end.startedAt, 1000);
  assert.strictEqual(end.endedAt, 1500);
  assert.strictEqual(end.outcome, "completed");
  assert.strictEqual(end.rootSessionId, "root1");
  assert.strictEqual(end.teamId, "t1");
  assert.ok(typedEnds.includes("d-1:completed"));
});

check("订阅者抛错不影响主流程与其它订阅者（含后注册者）", () => {
  assert.strictEqual(throwingCalls, 1);
  assert.ok(startsAfterThrow.includes("d-1"));
  assert.ok(warns.some((w) => w.includes("委托") || w.includes("订阅者抛出异常")));
  // 迟到/重复的钩子调用也绝不能抛。
  assert.doesNotThrow(() => obs.onAttemptStart!({ skill: "alpha", attempt: 1, rootSessionId: "root1", parentSessionId: "root1", task: "alpha", startedAt: 1800, dispatchId: "d-1" }));
});

obs.onAttempt!({ skill: "alpha", attempt: 1, childSessionId: "child-1", startedAt: 1000, endedAt: 1700, outcome: "failed", dispatchId: "d-1" });
obs.onAttemptBind!({ skill: "alpha", attempt: 1, childSessionId: "child-x", dispatchId: "d-1" });
obs.onAttemptStart!({ skill: "alpha", attempt: 1, rootSessionId: "root1", parentSessionId: "root1", task: "alpha", startedAt: 1800, dispatchId: "d-1" });

check("重复终态 / 迟到 bind / 迟到 start 对同一 dispatchId 幂等（不覆盖首个终态）", () => {
  assert.strictEqual(events.filter((e) => e.dispatchId === "d-1").length, 3);
  assert.strictEqual(typedEnds.filter((x) => x.startsWith("d-1:")).length, 1);
  const snap = service.getDispatch("d-1");
  assert.ok(snap);
  assert.strictEqual(snap.ended, true);
  assert.strictEqual(snap.outcome, "completed");
  assert.strictEqual(snap.endedAt, 1500);
  assert.strictEqual(snap.childSessionId, "child-1");
  assert.ok(Object.isFrozen(snap));
});

obs.onAttemptStart!({ skill: "alpha", attempt: 2, rootSessionId: "root1", parentSessionId: "root1", task: "alpha", startedAt: 2000, dispatchId: "d-2" });
obs.onAttemptBind!({ skill: "alpha", attempt: 2, childSessionId: "child-2", dispatchId: "d-2" });
obs.onAttempt!({ skill: "alpha", attempt: 2, childSessionId: "child-2", startedAt: 2000, endedAt: 2100, outcome: "timeout", stopReason: "stall", dispatchId: "d-2" });

check("d-2 与 d-1 互不干扰（同 skill 同 attempt 不同 dispatchId；stopReason 透传）", () => {
  const s1 = service.getDispatch("d-1");
  const s2 = service.getDispatch("d-2");
  assert.ok(s1 && s2);
  assert.strictEqual(s1.outcome, "completed");
  assert.strictEqual(s2.outcome, "timeout");
  assert.strictEqual(s2.stopReason, "stall");
  assert.strictEqual(s2.teamId, undefined);
  assert.strictEqual(service.getDispatch("nope"), undefined);
});

obs.onAttemptStart!({ skill: "alpha", attempt: 3, rootSessionId: "root3", parentSessionId: "root3", task: "alpha", startedAt: 3000 });
obs.onAttemptBind!({ skill: "alpha", attempt: 3, childSessionId: "child-3" });
obs.onAttempt!({ skill: "alpha", attempt: 3, childSessionId: "child-3", startedAt: 3000, outcome: "aborted", endedAt: 3100, rootSessionId: "root3" });

check("无 dispatchId 的 legacy 调用方：start/bind/end 仍关联到同一生成的 dispatchId", () => {
  const legacy = events.filter((e) => e.skill === "alpha" && e.attempt === 3);
  assert.deepStrictEqual(legacy.map((e) => e.type), ["delegate/start", "delegate/bind", "delegate/end"]);
  const id = legacy[0].dispatchId;
  assert.ok(id.startsWith("attempt-"));
  assert.ok(legacy.every((e) => e.dispatchId === id));
  const end = legacy[2];
  if (end.type !== "delegate/end") throw new Error("第三条应为 delegate/end");
  assert.strictEqual(end.childSessionId, "child-3");
  assert.strictEqual(end.outcome, "aborted");
  const snap = service.getDispatch(id);
  assert.ok(snap && snap.childSessionId === "child-3" && snap.outcome === "aborted");
});

check("未知 dispatchId 的终态仍发布（不丢事件）", () => {
  const before = events.length;
  obs.onAttempt!({ skill: "ghost", attempt: 7, childSessionId: "child-ghost", startedAt: 800, outcome: "failed", endedAt: 900, dispatchId: "ghost-id" });
  const last = events[events.length - 1];
  assert.strictEqual(events.length, before + 1);
  assert.strictEqual(last.dispatchId, "ghost-id");
  assert.strictEqual(last.type, "delegate/end");
  assert.strictEqual(service.getDispatch("ghost-id")?.ended, true);
});

let configNotices: number[] = [];
const offConfig = service.subscribeConfig((snapshot) => configNotices.push(snapshot.revision));

check("只读配置快照：版本化、深冻结、包含角色/团队/模型/activeTeam", () => {
  const c1 = service.getConfig();
  assert.strictEqual(c1.version, 1);
  assert.strictEqual(c1.revision, 1);
  assert.strictEqual(c1.activeTeam, "custom-team");
  assert.ok(c1.roles.length > 0);
  assert.ok(c1.roles.some((r) => r.name === "co-oracle" && r.builtin === true));
  assert.ok(Object.isFrozen(c1) && Object.isFrozen(c1.roles) && Object.isFrozen(c1.teams) && Object.isFrozen(c1.models));
  for (const r of c1.roles) assert.ok(Object.isFrozen(r));
  const builtinTeam = c1.teams.find((t) => t.builtin === true);
  assert.ok(builtinTeam && Object.isFrozen(builtinTeam) && Object.isFrozen(builtinTeam.members));
  const custom = c1.teams.find((t) => t.id === "custom-team");
  assert.ok(custom && custom.builtin === false && custom.name === "自定义团队");
  assert.deepStrictEqual(custom.members, ["co-oracle"]);
  assert.strictEqual(custom.lead, "co-oracle");
  assert.deepStrictEqual(c1.models, [{ name: "alpha", provider: "p", model: "m", maxTokens: 100, reasoningEffort: "high" }]);
  assert.ok(Object.isFrozen(c1.models[0]));
  // 只读：调用方拿到的快照不可改。
  assert.throws(() => { (c1 as unknown as { activeTeam: string | null }).activeTeam = "hacked"; });
  assert.throws(() => { (c1.models as unknown as unknown[]).push({}); });
  // 内容未变：revision 不变，不重复通知。
  const c2 = service.getConfig();
  assert.strictEqual(c2.revision, 1);
  assert.deepStrictEqual(configNotices, [1]);
});

check("配置变化：revision 递增并通知 subscribeConfig；旧快照不被后续变更污染", () => {
  const c1 = service.getConfig();
  config = { ...config, activeTeam: "custom-team-2" };
  const c3 = service.getConfig();
  assert.strictEqual(c3.revision, c1.revision + 1);
  assert.strictEqual(c3.activeTeam, "custom-team-2");
  assert.strictEqual(c1.activeTeam, "custom-team");
  assert.deepStrictEqual(configNotices, [1, 2]);
  // 无变化再次读取不重复通知。
  assert.strictEqual(service.getConfig().revision, 2);
  assert.deepStrictEqual(configNotices, [1, 2]);
  // 模型路由变化同样递增 revision。
  config = { ...config, skills: [{ name: "beta", provider: "q", model: "m2" }] };
  const c4 = service.getConfig();
  assert.strictEqual(c4.revision, 3);
  assert.deepStrictEqual(c4.models, [{ name: "beta", provider: "q", model: "m2" }]);
  // 配置源里自定义团队被移除：快照里只剩内置团队。
  config = { ...config, teams: [], activeTeam: "" };
  const c5 = service.getConfig();
  assert.strictEqual(c5.revision, 4);
  assert.strictEqual(c5.activeTeam, null);
  assert.ok(c5.teams.every((t) => t.builtin === true));
  assert.ok(c5.teams.length >= 1);
});

check("配置订阅者抛错隔离：坏订阅者不阻断其它订阅者", () => {
  const seen: number[] = [];
  const bad = service.subscribeConfig(() => { throw new Error("配置订阅者炸了"); });
  const good = service.subscribeConfig((s) => seen.push(s.revision));
  config = { ...config, activeTeam: "custom-team-3" };
  const c6 = service.getConfig();
  assert.strictEqual(c6.revision, 5);
  assert.deepStrictEqual(seen, [5]);
  assert.ok(warns.some((w) => w.includes("配置订阅者炸了")));
  bad();
  good();
  offConfig();
  config = { ...config, activeTeam: "custom-team-4" };
  assert.strictEqual(service.getConfig().revision, 6);
  assert.deepStrictEqual(seen, [5]);
});

check("取消订阅幂等；dispose 后不再发布、不再通知、清空记录", () => {
  offEnd();
  offEnd();
  offAll();
  offThrow();
  const before = events.length;
  obs.onAttemptStart!({ skill: "alpha", attempt: 10, rootSessionId: "r", parentSessionId: "r", task: "alpha", startedAt: 5000, dispatchId: "d-10" });
  obs.onAttemptBind!({ skill: "alpha", attempt: 10, childSessionId: "c-10", dispatchId: "d-10" });
  obs.onAttempt!({ skill: "alpha", attempt: 10, childSessionId: "c-10", startedAt: 5000, outcome: "completed", endedAt: 5100, dispatchId: "d-10" });
  assert.strictEqual(events.length, before);
  assert.ok(startsAfterThrow.includes("d-10"));
  assert.ok(typedEnds.every((x) => !x.startsWith("d-10:")));
  const lastRev = service.getConfig().revision;
  assert.doesNotThrow(() => service.dispose());
  assert.doesNotThrow(() => service.dispose());
  const seenAfter: number[] = [];
  service.subscribeConfig((s) => seenAfter.push(s.revision));
  const beforeDispose = startsAfterThrow.length;
  obs.onAttemptStart!({ skill: "alpha", attempt: 20, rootSessionId: "r", parentSessionId: "r", task: "alpha", startedAt: 6000, dispatchId: "d-20" });
  assert.strictEqual(startsAfterThrow.length, beforeDispose);
  assert.strictEqual(service.getDispatch("d-10"), undefined);
  const empty = service.getConfig();
  assert.strictEqual(empty.revision, lastRev);
  assert.strictEqual(empty.activeTeam, null);
  assert.deepStrictEqual(empty.roles, []);
  assert.deepStrictEqual(empty.teams, []);
  assert.deepStrictEqual(empty.models, []);
  assert.ok(Object.isFrozen(empty));
  assert.deepStrictEqual(seenAfter, []);
});

console.log(`\n全部通过：${passed} 项（内核生命周期服务 cohubLifecycle）`);
