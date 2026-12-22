// 办公室 store 的聚焦测试：并发不覆盖、终态幂等、会话隔离、保留上限与运行态不被淘汰。
import assert from "node:assert/strict";
import { OfficeStore } from "../../src/office-store.ts";

let failures = 0;
function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => { console.log("ok   " + name); })
    .catch((error) => { failures += 1; console.error("FAIL " + name + "\n" + (error?.stack ?? error)); });
}

await test("同角色并发：两条记录互不覆盖，各自独立终态", () => {
  const store = new OfficeStore({ now: () => 1000 });
  const a = store.start({ rootSessionId: "root-1", role: "co-fixer", task: "任务A" });
  const b = store.start({ rootSessionId: "root-1", role: "co-fixer", task: "任务B" });
  assert.notEqual(a, b);
  store.bind(a, "child-a");
  store.bind(b, "child-b");
  const snap = store.snapshot("root-1");
  assert.equal(snap.version, 1);
  assert.equal(snap.runs.length, 2);
  assert.deepEqual(snap.runs.map((r) => r.status), ["running", "running"]);
  store.finish(a, "completed");
  const after = store.snapshot("root-1");
  assert.equal(after.runs.find((r) => r.id === a)?.status, "completed");
  assert.equal(after.runs.find((r) => r.id === b)?.status, "running");
  assert.equal(after.runs.find((r) => r.id === b)?.endedAt, undefined);
});

await test("终态幂等：重复 finish 不覆盖首次结果", () => {
  const store = new OfficeStore({ now: () => 2000 });
  const id = store.start({ rootSessionId: "root-1", role: "co-oracle", task: "审查" });
  store.finish(id, "failed", "boom");
  store.finish(id, "completed");
  const run = store.snapshot("root-1").runs[0];
  assert.equal(run.status, "failed");
  assert.equal(run.error, "boom");
});

await test("取消/启动异常/超时三种终态都能落地", () => {
  const store = new OfficeStore({ now: () => 3000 });
  const abortedRun = store.start({ rootSessionId: "root-9", role: "co-writer", task: "写稿" });
  const timeoutRun = store.start({ rootSessionId: "root-9", role: "co-writer", task: "写稿2" });
  const failedRun = store.start({ rootSessionId: "root-9", role: "co-writer", task: "写稿3" });
  store.finish(abortedRun, "aborted", "aborted");
  store.finish(timeoutRun, "timeout", "aborted");
  store.finish(failedRun, "failed", "startActivation 失败：X");
  const byId = new Map(store.snapshot("root-9").runs.map((r) => [r.id, r]));
  assert.equal(byId.get(abortedRun)?.status, "aborted");
  assert.equal(byId.get(timeoutRun)?.status, "timeout");
  assert.equal(byId.get(failedRun)?.status, "failed");
});

await test("会话隔离：只返回请求的根会话；null 返回空 runs", () => {
  const store = new OfficeStore({ now: () => 4000 });
  store.start({ rootSessionId: "root-a", role: "co-fixer", task: "A" });
  store.start({ rootSessionId: "root-b", role: "co-fixer", task: "B" });
  assert.deepEqual(store.snapshot("root-a").runs.map((r) => r.task), ["A"]);
  assert.deepEqual(store.snapshot("root-b").runs.map((r) => r.task), ["B"]);
  const global = store.snapshot(null);
  assert.equal(global.scope.rootSessionId, null);
  assert.equal(global.runs.length, 0);
  assert.equal(store.snapshot("root-不存在").runs.length, 0);
});

await test("保留上限：运行中永不淘汰，只淘汰最旧终态", () => {
  let clock = 10_000;
  const store = new OfficeStore({ maxRuns: 3, now: () => clock, historyRetentionMs: 0 });
  const running = store.start({ rootSessionId: "root-c", role: "co-fixer", task: "长跑" });
  const finishedIds: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    clock += 10;
    const id = store.start({ rootSessionId: "root-c", role: "co-fixer", task: "短任务" + i });
    clock += 10;
    store.finish(id, "completed");
    finishedIds.push(id);
  }
  const runs = store.snapshot("root-c").runs;
  assert.ok(runs.length <= 3, "记录数不超过上限：" + runs.length);
  assert.ok(runs.some((r) => r.id === running), "运行中的记录必须保留");
  assert.equal(runs.find((r) => r.id === finishedIds[0]), undefined, "最旧终态被淘汰");
});

await test("运行中记录不受保留期影响", () => {
  let clock = 0;
  const store = new OfficeStore({ now: () => clock, historyRetentionMs: 5 * 60 * 1000 });
  const running = store.start({ rootSessionId: "root-d", role: "co-fixer", task: "长跑" });
  clock = 60 * 60 * 1000;
  const done = store.start({ rootSessionId: "root-d", role: "co-fixer", task: "已完成" });
  store.finish(done, "completed");
  clock += 10 * 60 * 1000;
  store.snapshot("root-d"); // 触发一次快照（prune 在写入时执行）
  const again = store.start({ rootSessionId: "root-d", role: "co-fixer", task: "新任务" });
  assert.ok(again !== "");
  assert.ok(store.snapshot("root-d").runs.some((r) => r.id === running), "运行中记录在 1 小时后仍在");
});

await test("纯轮询：只推进时钟并 snapshot 也会清理过期终态", () => {
  let clock = 0;
  const store = new OfficeStore({ now: () => clock, historyRetentionMs: 1000 });
  const id = store.start({ rootSessionId: "root-p", role: "co-fixer", task: "历史" });
  store.finish(id, "completed");
  clock = 5000;
  assert.equal(store.snapshot("root-p").runs.length, 0, "过期终态在 snapshot 时被清理");
});

await test("dispose 后拒绝新写入且快照为空", () => {
  const store = new OfficeStore({ now: () => 5000 });
  store.start({ rootSessionId: "root-e", role: "co-fixer", task: "A" });
  store.dispose();
  assert.equal(store.snapshot("root-e").runs.length, 0);
  assert.equal(store.start({ rootSessionId: "root-e", role: "co-fixer", task: "B" }), "");
});

await test("空根会话不接受记录（不虚构会话）", () => {
  const store = new OfficeStore({ now: () => 6000 });
  assert.equal(store.start({ rootSessionId: "", role: "co-fixer", task: "x" }), "");
  assert.equal(store.size(), 0);
});

// ── 全局聚合（snapshotAll）：白名单内聚合、白名单外一条都读不到 ──────────────
await test("全局聚合：两个授权根同角色并发各一条 → global 含 2 条且保留真实 root", () => {
  const store = new OfficeStore({ now: () => 7000 });
  const a = store.start({ rootSessionId: "root-x", role: "co-fixer", task: "X1", model: { source: "activation", id: "v4", inference: "unknown" } });
  const b = store.start({ rootSessionId: "root-y", role: "co-fixer", task: "Y1" });
  assert.notEqual(a, b);
  store.bind(a, "child-x");
  store.bind(b, "child-y");
  const all = store.snapshotAll(["root-x", "root-y"]);
  assert.equal(all.version, 1);
  assert.deepEqual(all.scope, { mode: "global", rootSessionId: null });
  assert.deepEqual(all.roots.map((root) => root.sessionId), ["root-x", "root-y"]);
  assert.equal(all.runs.length, 2);
  assert.deepEqual(all.runs.map((run) => run.rootSessionId).sort(), ["root-x", "root-y"]);
  assert.deepEqual(all.runs.map((run) => run.status), ["running", "running"]);
  // 旧单会话语义不变：root-x 仍只看自己那一条。
  const single = store.snapshot("root-x");
  assert.equal(single.runs.length, 1);
  assert.equal(single.scope.rootSessionId, "root-x");
});

await test("全局聚合：null / 空白名单 / 未授权根都不聚合（不当全部）", () => {
  const store = new OfficeStore({ now: () => 8000 });
  store.start({ rootSessionId: "root-1", role: "co-fixer", task: "A" });
  const secret = store.start({ rootSessionId: "root-secret", role: "co-fixer", task: "B" });
  store.bind(secret, "child-secret");
  assert.deepEqual(store.snapshotAll([]).runs, []);
  assert.deepEqual(store.snapshotAll([]).roots, []);
  assert.deepEqual(store.snapshotAll(null as never).runs, []);
  const only = store.snapshotAll(["root-1", "   ", "root-1", "root-empty-root"]);
  // roots 是**授权根列表**（可能还没有任何 run），runs 只回白名单内的记录。
  assert.deepEqual(only.roots.map((root) => root.sessionId), ["root-1", "root-empty-root"]);
  assert.deepEqual(only.runs.map((run) => run.rootSessionId), ["root-1"]);
  assert.ok(only.runs.every((run) => run.rootSessionId !== "root-secret"));
});

await test("全局聚合：model 深拷贝、终态与运行中都在、运行态不被 maxRuns 误删", () => {
  let clock = 20_000;
  const store = new OfficeStore({ maxRuns: 2, now: () => clock, historyRetentionMs: 5 * 60 * 1000 });
  const running = store.start({ rootSessionId: "root-a", role: "co-fixer", task: "长跑" });
  store.bind(running, "child-a");
  clock += 10;
  const done = store.start({
    rootSessionId: "root-b",
    role: "co-fixer",
    task: "完成",
    model: { source: "activation", id: "v4", inference: "unknown" },
  });
  store.finish(done, "completed");
  const all = store.snapshotAll(["root-a", "root-b"]);
  assert.equal(all.runs.length, 2);
  const doneRun = all.runs.find((run) => run.id === done)!;
  assert.equal(doneRun.status, "completed");
  assert.equal(doneRun.rootSessionId, "root-b");
  assert.ok(all.runs.some((run) => run.id === running && run.status === "running"));
  // model 深拷贝：改快照里的对象不污染 store 内的记录。
  doneRun.model!.id = "tampered";
  assert.equal(store.snapshotAll(["root-b"]).runs.find((run) => run.id === done)!.model!.id, "v4");
  // 运行中的记录不会被上限淘汰（沿用 prune 的既有语义）。
  assert.ok(store.snapshotAll(["root-a"]).runs.some((run) => run.id === running));
});

await test("全局聚合：dispose 后为空，不残留", () => {
  const store = new OfficeStore({ now: () => 9000 });
  store.start({ rootSessionId: "root-z", role: "co-fixer", task: "Z" });
  assert.equal(store.snapshotAll(["root-z"]).runs.length, 1);
  store.dispose();
  const after = store.snapshotAll(["root-z"]);
  assert.deepEqual(after.runs, []);
});

// ── attemptKey upsert：重复 start 复用既有记录，不制造第二条 starting 泄漏 ──────
await test("同 attemptKey 重复 start 幂等：返回同一 run id、保留首次记录、终态后也不新建", () => {
  let clock = 30_000;
  const store = new OfficeStore({ now: () => clock });
  const first = store.start({ rootSessionId: "root-1", role: "co-fixer", task: "原任务", attemptKey: "dispatch-1" });
  assert.notEqual(first, "");
  clock += 100;
  const again = store.start({ rootSessionId: "root-1", role: "co-fixer", task: "重复事件", attemptKey: "dispatch-1", startedAt: 999 });
  assert.equal(again, first, "重复 start 复用已有 run");
  assert.equal(store.size(), 1, "不新增第二条记录");
  assert.equal(store.runIdFor("dispatch-1"), first);
  const snap = store.snapshot("root-1");
  assert.equal(snap.runs.length, 1);
  assert.equal(snap.runs[0].id, first);
  assert.equal(snap.runs[0].task, "原任务", "不覆盖首次的 task");
  assert.equal(snap.runs[0].startedAt, 30_000, "不覆盖首次的 startedAt");
  store.bind(first, "child-1");
  store.finish(first, "completed");
  const afterEnd = store.start({ rootSessionId: "root-1", role: "co-fixer", task: "结束后重复", attemptKey: "dispatch-1" });
  assert.equal(afterEnd, first, "终态后同 attemptKey 仍复用原记录");
  assert.equal(store.size(), 1);
  const completed = store.snapshot("root-1").runs[0];
  assert.equal(completed.status, "completed", "不把终态记录重置为 starting");
  assert.equal(completed.childSessionId, "child-1");
});

await test("不同 attemptKey 各自独立；被淘汰后同 attemptKey 可重新建记录", () => {
  let clock = 40_000;
  const store = new OfficeStore({ maxRuns: 1, now: () => clock, historyRetentionMs: 0 });
  const a = store.start({ rootSessionId: "root-1", role: "co-fixer", task: "A", attemptKey: "k-a" });
  const b = store.start({ rootSessionId: "root-1", role: "co-fixer", task: "B", attemptKey: "k-b" });
  assert.notEqual(a, b);
  assert.equal(store.runIdFor("k-a"), a);
  assert.equal(store.runIdFor("k-b"), b);
  store.finish(a, "completed");
  clock += 10;
  // 超过 maxRuns=1：最旧终态 a 被淘汰
  const c = store.start({ rootSessionId: "root-1", role: "co-fixer", task: "C", attemptKey: "k-c" });
  assert.equal(store.runIdFor("k-a"), undefined, "旧终态被淘汰后映射清理");
  assert.notEqual(c, a);
  // 同一 key 的旧映射已随淘汰删除 → 可重新建一条新记录（不会复用不存在的 run）
  clock += 10;
  const a2 = store.start({ rootSessionId: "root-1", role: "co-fixer", task: "A2", attemptKey: "k-a" });
  assert.notEqual(a2, a);
  assert.equal(a2, store.runIdFor("k-a"));
});

if (failures > 0) {
  console.error("\noffice-store: " + failures + " 个测试失败");
  process.exit(1);
}
console.log("\noffice-store: all tests passed");
