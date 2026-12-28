// test/verdict-handoff.ts —— 「超时挂起后主代理裁决通道」第 1–2 步离线测试（假时钟，无真实等待）。
//
// 覆盖：
//   V1 裁决常量与参数规范化（四裁决、guide/redirect 必填非空 verdictText、continue/stop 必须省略、脱敏截断）；
//   V2 交接台账：requestHandoff 即定 expiresAt（绝对截止 = requestedAt + verdictBudgetMs）；挂起成功固化有界
//      partialSummary（脱敏 ≤1800 字节）；挂起失败不固化、不冒充 suspended；
//   V3 claimVerdict：owner + 原 taskId + 旧 runId + handoffId 四元组匹配 → 首合法裁决生效，回执/字段/事件；
//   V4 UNAUTHORIZED：身份不匹配不返回 record（不泄现场摘要）、无副作用、无事件；
//   V5 首合法裁决生效：同内容重试 → replayed 带原回执（controlId/claimedAt 不变）；异内容 → conflict 无副作用；
//   V6 绝对截止时间：now >= expiresAt → expired 无副作用；截止前 1ms 仍可认领；已认领后重试不受到期影响；
//   V7 not-found / invalid-input / 非法阶段（reporting/resuming → INVALID_STATE；closing/closed → TERMINAL）；
//   V8 stop：认领后由既有 closeHandoff(force) 收口；close 端口未确认停在 closing，不冒充已停；
//   V9 接手预占：reserve → bind；重放返回既有绑定；冲突不并行接手；明确未创建（explicitNotCreated===true）才释放；
//      释放后可重新预占；stop 永不重派；预占字段全部冻结；
//   T  任务层裁决分流（background-tasks.ts）：私有挂起字段不进 snapshot / background/* 事件；裁决 steer 走既有
//      action="steer" 与既有拒绝码；普通 steer 语义不变；等待裁决期间拒普通 steer 与 resume；cancel 清挂起；
//      旧 result 不回填；settleTask first-wins 不变。
// 用法：node test/verdict-handoff.ts（node >= 24 类型剥离；离线、不写盘、无真实等待）。
import assert from "node:assert";
import {
  DEFAULT_VERDICT_BUDGET_MS,
  HANDOFF_PARTIAL_SUMMARY_BYTES,
  HANDOFF_PHASES,
  HANDOFF_VERDICTS,
  HANDOFF_VERDICT_TEXT_MAX_CHARS,
  COHUB_BACKGROUND_HANDOFF_SERVICE,
  normalizeHandoffVerdict,
  createBackgroundHandoffHub,
  registerSuspendedRunRelease,
  releaseSuspendedRun,
} from "../src/background-handoff.ts";
import type { BackgroundHandoffHub, HandoffEvent } from "../src/background-handoff.ts";
import { createBackgroundTaskRegistry } from "../src/background-tasks.ts";
import { validateBackgroundEvent } from "../src/native-capabilities.ts";

let passed = 0;
const failures: string[] = [];
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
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

// ── 假时钟：整个文件只用 now 变量驱动时间（绝不真 sleep） ──
let now = 1_000_000;
const clock = (): number => now;

interface HubBox {
  // 测试里刻意放宽为 any：hub 每次调用的回执都是可判别联合（成功/失败字段互斥），
  // 用 any 让 V/T 两组用例直接断言具体字段，避免为每个断言写类型收窄。
  readonly hub: any;
  readonly events: HandoffEvent[];
  readonly calls: { suspend: any[]; close: any[] };
}
function makeHub(opts: any = {}): HubBox {
  const events: HandoffEvent[] = [];
  const calls = { suspend: [] as any[], close: [] as any[] };
  const hub: BackgroundHandoffHub = createBackgroundHandoffHub({
    now: clock,
    sendInstruction: () => "m-1",
    readSession: async () => ({ events: [] }),
    suspend: async (input) => {
      calls.suspend.push(input);
      if (opts.suspendFails === true) throw new Error("interrupt 未确认");
    },
    close: async (input) => {
      calls.close.push(input);
      if (
        opts.closeFails === true ||
        (opts.closeFailsOnce === true && calls.close.length === 1) ||
        (typeof opts.closeFailsTimes === "number" && calls.close.length <= opts.closeFailsTimes)
      ) throw new Error("stop 未确认");
    },
    ...(opts.verdictBudgetMs === undefined ? {} : { verdictBudgetMs: opts.verdictBudgetMs }),
    ...(opts.partialSummaryBytes === undefined ? {} : { partialSummaryBytes: opts.partialSummaryBytes }),
  });
  hub.subscribe((event) => events.push(event));
  return { hub, events, calls };
}

async function seededHub(opts: any = {}): Promise<HubBox & { handoffId: string }> {
  const box = makeHub(opts);
  const req = await box.hub.requestHandoff({
    taskId: "task-1",
    ownerSessionId: "owner-1",
    childSessionId: "child-1",
    runId: "run-1",
    reason: "timeout",
    readScene: false,
  });
  assert.strictEqual(req.ok, true, "requestHandoff 应成功：" + (req.error ?? ""));
  const sus = await box.hub.suspendHandoff(req.handoffId);
  assert.strictEqual(sus.ok, true, "suspendHandoff 应成功：" + (sus.error ?? ""));
  return { ...box, handoffId: req.handoffId };
}

const who = { ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1" };

// ════════════════════════════════ 第 1 步：交接台账扩展 ════════════════════════════════

group("V1 裁决常量与参数规范化");
await check("V1.1 四裁决冻结、预算默认 600000ms、partial 预算 1800；私有阶段表仍为原六项", () => {
  assert.deepStrictEqual([...HANDOFF_VERDICTS], ["continue", "redirect", "guide", "stop"]);
  assert.strictEqual(Object.isFrozen(HANDOFF_VERDICTS), true);
  assert.strictEqual(DEFAULT_VERDICT_BUDGET_MS, 600_000);
  assert.strictEqual(HANDOFF_PARTIAL_SUMMARY_BYTES, 1800);
  assert.strictEqual(HANDOFF_VERDICT_TEXT_MAX_CHARS, 2000);
  assert.deepStrictEqual([...HANDOFF_PHASES], ["active", "reporting", "suspended", "resuming", "closing", "closed"]);
});
await check("V1.2 guide/redirect 必填非空 verdictText；continue/stop 必须省略；非法值拒绝", () => {
  assert.strictEqual(normalizeHandoffVerdict("guide").ok, false);
  assert.strictEqual(normalizeHandoffVerdict("guide", "   ").ok, false);
  assert.strictEqual(normalizeHandoffVerdict("guide", 123).ok, false);
  assert.deepStrictEqual(normalizeHandoffVerdict("guide", "先补测试再改"), { ok: true, verdict: "guide", verdictText: "先补测试再改" });
  assert.strictEqual(normalizeHandoffVerdict("redirect").ok, false);
  assert.strictEqual(normalizeHandoffVerdict("redirect", " \n ").ok, false);
  assert.deepStrictEqual(normalizeHandoffVerdict("redirect", "新目标：只修 A；验收：单测通过"), {
    ok: true,
    verdict: "redirect",
    verdictText: "新目标：只修 A；验收：单测通过",
  });
  assert.deepStrictEqual(normalizeHandoffVerdict("continue"), { ok: true, verdict: "continue" });
  assert.deepStrictEqual(normalizeHandoffVerdict("continue", undefined), { ok: true, verdict: "continue" });
  assert.deepStrictEqual(normalizeHandoffVerdict("continue", "  \n "), { ok: true, verdict: "continue" });
  assert.deepStrictEqual(normalizeHandoffVerdict("stop"), { ok: true, verdict: "stop" });
  assert.strictEqual(normalizeHandoffVerdict("continue", "多余的说明").ok, false);
  assert.strictEqual(normalizeHandoffVerdict("stop", "多余的说明").ok, false);
  assert.strictEqual(normalizeHandoffVerdict("resume").ok, false);
  assert.strictEqual(normalizeHandoffVerdict(undefined).ok, false);
  assert.strictEqual(normalizeHandoffVerdict("CONTINUE").ok, false);
});
await check("V1.3 verdictText 脱敏（绝对路径/凭据）并截断到 2000 字符", () => {
  const r = normalizeHandoffVerdict("guide", "先看 C:\\Users\\alice\\secret\\notes.txt 然后跑 --token abc123def");
  assert.strictEqual(r.ok, true);
  if (r.ok) {
    assert.strictEqual((r.verdictText ?? "").includes("alice"), false, "绝对路径不应原样保留");
    assert.strictEqual((r.verdictText ?? "").includes("abc123def"), false, "凭据应脱敏");
    assert.strictEqual((r.verdictText ?? "").includes("…/notes.txt"), true);
  }
  const long = normalizeHandoffVerdict("guide", "长".repeat(5000));
  assert.strictEqual(long.ok, true);
  if (long.ok) assert.ok((long.verdictText ?? "").length <= HANDOFF_VERDICT_TEXT_MAX_CHARS, "长度=" + (long.verdictText ?? "").length);
});

group("V2 交接台账：expiresAt 绝对截止 + 挂起固化 partialSummary");
await check("V2.1 requestHandoff 即定 expiresAt=requestedAt+600000；复用不重置窗口与截止时间", async () => {
  now = 1_000_000;
  const h = makeHub();
  const req = await h.hub.requestHandoff({ taskId: "task-1", ownerSessionId: "owner-1", childSessionId: "child-1", runId: "run-1", reason: "timeout", readScene: false });
  assert.strictEqual(req.ok, true);
  assert.strictEqual(req.record.requestedAt, 1_000_000);
  assert.strictEqual(req.record.expiresAt, 1_600_000);
  assert.strictEqual(req.record.phase, "reporting");
  assert.strictEqual(req.record.partialSummary, undefined);
  now += 12_345;
  const again = await h.hub.requestHandoff({ taskId: "task-1", ownerSessionId: "owner-1", childSessionId: "child-1", runId: "run-1", reason: "timeout", readScene: false });
  assert.strictEqual(again.reused, true);
  assert.strictEqual(again.handoffId, req.handoffId);
  assert.strictEqual(again.record.expiresAt, 1_600_000, "复用不重置 expiresAt");
  assert.strictEqual(again.record.requestedAt, 1_000_000, "复用不重置窗口起点");
  assert.strictEqual(again.record.deliveredAt, req.record.deliveredAt);
});
await check("V2.2 挂起成功后固化有界 partialSummary（脱敏、≤1800 字节、含交接号与阶段提示）；报告阶段不生成", async () => {
  now = 2_000_000;
  const h = makeHub();
  const req = await h.hub.requestHandoff({ taskId: "task-2", ownerSessionId: "owner-1", childSessionId: "child-2", runId: "run-2", reason: "无响应超时", readScene: false });
  assert.strictEqual(req.record.partialSummary, undefined);
  const sus = await h.hub.suspendHandoff(req.handoffId);
  assert.strictEqual(sus.ok, true);
  const rec = h.hub.getRecord(req.handoffId);
  assert.strictEqual(rec.phase, "suspended");
  assert.strictEqual(typeof rec.partialSummary, "string");
  const bytes = Buffer.byteLength(rec.partialSummary, "utf8");
  assert.ok(bytes > 0 && bytes <= 1800, "partialSummary 字节=" + bytes);
  assert.ok(rec.partialSummary.includes(req.handoffId));
  assert.ok(rec.partialSummary.includes("已挂起待裁决"));
  assert.ok(rec.partialSummary.includes("任务 task-2"));
  assert.strictEqual(rec.suspendedAt, 2_000_000);
  assert.strictEqual(Object.isFrozen(rec), true);
  assert.strictEqual("handoffWait" in rec, false, "hub record 不含任务层私有字段");
});
await check("V2.3 verdictBudgetMs 可覆盖；挂起失败（interrupt 未确认）不固化 partialSummary、不冒充 suspended", async () => {
  now = 3_000_000;
  const h = makeHub({ verdictBudgetMs: 5000, suspendFails: true });
  const req = await h.hub.requestHandoff({ taskId: "task-3", ownerSessionId: "owner-1", childSessionId: "child-3", runId: "run-3", reason: "timeout", readScene: false });
  assert.strictEqual(req.record.expiresAt, 3_005_000);
  const sus = await h.hub.suspendHandoff(req.handoffId);
  assert.strictEqual(sus.ok, false);
  assert.strictEqual(sus.reason, "suspend-failed");
  const rec = h.hub.getRecord(req.handoffId);
  assert.strictEqual(rec.phase, "reporting");
  assert.strictEqual(rec.partialSummary, undefined);
  assert.strictEqual(rec.interrupted, false);
  const late = h.hub.claimVerdict({ handoffId: req.handoffId, ...who, taskId: "task-3", runId: "run-3", verdict: "continue", controlId: "bgc-s" });
  assert.strictEqual(late.status, "invalid-phase");
  assert.strictEqual(late.code, "INVALID_STATE");
});

group("V3 claimVerdict：原子认领首合法裁决 + 事件");
await check("V3.1 四元组匹配 → claimed；写入 verdict/verdictText/verdictBy/时间/回执，phase 不变，emit handoff/verdict", async () => {
  now = 4_000_000;
  const { hub, events, handoffId } = await seededHub();
  const before = events.length;
  const res = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "guide", verdictText: "先补测试再改", controlId: "bgc-77", now: now + 42 });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.status, "claimed");
  assert.strictEqual(res.verdict, "guide");
  assert.strictEqual(res.verdictText, "先补测试再改");
  assert.ok(res.receipt);
  assert.strictEqual(res.receipt.controlId, "bgc-77");
  assert.strictEqual(res.receipt.handoffId, handoffId);
  assert.strictEqual(res.receipt.ownerSessionId, "owner-1");
  assert.strictEqual(res.receipt.taskId, "task-1");
  assert.strictEqual(res.receipt.verdict, "guide");
  assert.strictEqual(res.receipt.verdictText, "先补测试再改");
  assert.strictEqual(res.receipt.claimedAt, now + 42);
  const rec = hub.getRecord(handoffId);
  assert.strictEqual(rec.verdict, "guide");
  assert.strictEqual(rec.verdictText, "先补测试再改");
  assert.strictEqual(rec.verdictAt, now + 42);
  assert.strictEqual(rec.verdictBy, "owner-1");
  assert.strictEqual(rec.verdictControlId, "bgc-77");
  assert.deepStrictEqual(
    { ...rec.verdictReceipt },
    { controlId: "bgc-77", handoffId, ownerSessionId: "owner-1", taskId: "task-1", verdict: "guide", verdictText: "先补测试再改", claimedAt: now + 42 },
  );
  assert.strictEqual(rec.phase, "suspended", "认领只写裁决；阶段由后续步骤推进");
  assert.strictEqual(Object.isFrozen(rec.verdictReceipt), true);
  assert.strictEqual(events.length, before + 1);
  const ev = events[events.length - 1];
  assert.ok(ev !== undefined);
  assert.strictEqual(ev.type, "handoff/verdict");
  assert.strictEqual(ev.note, "guide");
  assert.strictEqual(ev.record.verdict, "guide");
  assert.strictEqual(ev.at, now + 42);
  assert.strictEqual(Object.isFrozen(ev), true);
  assert.strictEqual(Object.isFrozen(ev.record.verdictReceipt), true);
});
await check("V3.2 缺省 controlId 派生稳定回执 id；continue/stop 不带 verdictText 字段", async () => {
  now = 4_100_000;
  const { hub, handoffId } = await seededHub();
  const res = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "continue" });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.status, "claimed");
  assert.strictEqual(res.verdict, "continue");
  assert.strictEqual("verdictText" in res, false);
  assert.strictEqual("verdictText" in res.receipt, false);
  assert.strictEqual(res.receipt.controlId, "verdict:" + handoffId);
  const rec = hub.getRecord(handoffId);
  assert.strictEqual("verdictText" in rec, false);
  assert.strictEqual(rec.verdict, "continue");
  assert.strictEqual(rec.verdictReceipt.controlId, "verdict:" + handoffId);
});

group("V4 UNAUTHORIZED：身份不匹配不泄现场、无副作用");
await check("V4.1 非 owner / 错 taskId / 错 runId / 缺 runId / 空 owner 全部 unauthorized 且不返回 record（不泄 partialSummary）", async () => {
  now = 5_000_000;
  const { hub, events, handoffId } = await seededHub();
  assert.ok(typeof hub.getRecord(handoffId).partialSummary === "string");
  const before = events.length;
  const bad = [
    { ownerSessionId: "owner-x", taskId: "task-1", runId: "run-1" },
    { ownerSessionId: "owner-1", taskId: "task-x", runId: "run-1" },
    { ownerSessionId: "owner-1", taskId: "task-1", runId: "run-x" },
    { ownerSessionId: "owner-1", taskId: "task-1" },
    { ownerSessionId: "", taskId: "task-1", runId: "run-1" },
    { ownerSessionId: "owner-1", taskId: "", runId: "run-1" },
  ];
  for (const badWho of bad) {
    const res = hub.claimVerdict({ handoffId, ...badWho, verdict: "continue", controlId: "bgc-bad" });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.status, "unauthorized");
    assert.strictEqual(res.code, "UNAUTHORIZED");
    assert.strictEqual(res.record, undefined, "不得返回 record/现场摘要");
    assert.strictEqual(res.receipt, undefined);
    assert.strictEqual(res.verdict, undefined);
    assert.strictEqual(JSON.stringify(res).includes("已挂起待裁决"), false, "回执不得夹带现场摘要");
    // 即使裁决参数非法也先判身份（不因参数错误泄露记录存在性以外的信息）
    const badArg = hub.claimVerdict({ handoffId, ...badWho, verdict: "bogus", controlId: "bgc-bad" });
    assert.strictEqual(badArg.status, "unauthorized");
    assert.strictEqual(badArg.record, undefined);
  }
  assert.strictEqual(hub.getRecord(handoffId).verdict, undefined);
  assert.strictEqual(events.length, before, "非法认领不发事件");
});

group("V5 首合法裁决生效：同内容重放原回执，异内容冲突无副作用");
await check("V5.1 同内容重试 → replayed 带原回执（controlId/claimedAt 不变），无新事件、不改 verdictAt/updatedAt；异内容 conflict 无副作用", async () => {
  now = 6_000_000;
  const { hub, events, handoffId } = await seededHub();
  const first = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "redirect", verdictText: "新目标：只修 A；验收：单测通过", controlId: "bgc-1", now: now + 10 });
  assert.strictEqual(first.status, "claimed");
  const claimedAt = now + 10;
  const cnt = events.length;
  now += 500;
  const retry = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "redirect", verdictText: "  新目标：只修 A；验收：单测通过  ", controlId: "bgc-2", now: now + 20 });
  assert.strictEqual(retry.ok, true);
  assert.strictEqual(retry.status, "replayed");
  assert.strictEqual(retry.receipt.controlId, "bgc-1", "回原回执");
  assert.strictEqual(retry.receipt.claimedAt, claimedAt);
  assert.strictEqual(retry.verdict, "redirect");
  assert.strictEqual(events.length, cnt, "重放不发新事件");
  let rec = hub.getRecord(handoffId);
  assert.strictEqual(rec.verdictAt, claimedAt, "重放不改首裁决时间");
  assert.strictEqual(rec.updatedAt, claimedAt, "重放不改记录");
  assert.strictEqual(rec.verdictControlId, "bgc-1");
  const conflict = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "stop", controlId: "bgc-3", now: now + 30 });
  assert.strictEqual(conflict.ok, false);
  assert.strictEqual(conflict.status, "conflict");
  assert.strictEqual(conflict.code, "CONFLICT");
  rec = hub.getRecord(handoffId);
  assert.strictEqual(rec.verdict, "redirect");
  assert.strictEqual(rec.verdictText, "新目标：只修 A；验收：单测通过");
  assert.strictEqual(rec.verdictAt, claimedAt);
  assert.strictEqual(rec.verdictControlId, "bgc-1");
  assert.strictEqual(events.length, cnt, "冲突无事件");
});
await check("V5.2 同裁决类型但 verdictText 不同 → conflict；verdictText 归一化（trim）相同 → replayed", async () => {
  now = 6_100_000;
  const { hub, events, handoffId } = await seededHub();
  const first = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "guide", verdictText: "先跑 A 再跑 B", controlId: "bgc-g1" });
  assert.strictEqual(first.status, "claimed");
  const cnt = events.length;
  const other = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "guide", verdictText: "先跑 C", controlId: "bgc-g2" });
  assert.strictEqual(other.ok, false);
  assert.strictEqual(other.status, "conflict");
  assert.strictEqual(hub.getRecord(handoffId).verdictText, "先跑 A 再跑 B");
  assert.strictEqual(hub.getRecord(handoffId).verdictControlId, "bgc-g1");
  const same = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "guide", verdictText: "  先跑 A 再跑 B  ", controlId: "bgc-g3" });
  assert.strictEqual(same.ok, true);
  assert.strictEqual(same.status, "replayed");
  assert.strictEqual(same.receipt.controlId, "bgc-g1");
  assert.strictEqual(events.length, cnt);
});

group("V6 绝对截止时间：到期裁决 expired 无副作用");
await check("V6.1 now >= expiresAt → expired（CONFLICT）无副作用、无事件；到期后不能预占；截止前 1ms 仍可认领", async () => {
  now = 7_000_000;
  const { hub, events, handoffId } = await seededHub();
  const rec0 = hub.getRecord(handoffId);
  assert.strictEqual(rec0.expiresAt, 7_600_000);
  const late = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "continue", controlId: "bgc-late", now: 7_600_000 });
  assert.strictEqual(late.ok, false);
  assert.strictEqual(late.status, "expired");
  assert.strictEqual(late.code, "CONFLICT");
  assert.strictEqual(late.reason.includes("expiresAt=7600000"), true);
  assert.strictEqual(hub.getRecord(handoffId).verdict, undefined);
  assert.strictEqual(hub.getRecord(handoffId).phase, "suspended");
  assert.strictEqual(events.filter((e) => e.type === "handoff/verdict").length, 0);
  const take = hub.reserveTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-9" });
  assert.strictEqual(take.ok, false);
  assert.strictEqual(take.status, "invalid-phase");
  // 不用 now 参数、由假时钟推进同样到期
  now = 7_600_001;
  const late2 = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "stop", controlId: "bgc-late2" });
  assert.strictEqual(late2.status, "expired");
  assert.strictEqual(hub.getRecord(handoffId).verdict, undefined);
  // 截止前 1ms 仍可认领（另一条交接记录）
  const h2 = await seededHub();
  const okLast = h2.hub.claimVerdict({ handoffId: h2.handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "stop", controlId: "bgc-last", now: h2.hub.getRecord(h2.handoffId).expiresAt - 1 });
  assert.strictEqual(okLast.ok, true);
  assert.strictEqual(okLast.status, "claimed");
});
await check("V6.2 已认领裁决在过期后同内容重试仍回原回执；异内容仍 conflict", async () => {
  now = 7_700_000;
  const { hub, handoffId } = await seededHub();
  const first = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "continue", controlId: "bgc-first" });
  assert.strictEqual(first.status, "claimed");
  const after = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "continue", controlId: "bgc-first-2", now: now + 999_999 });
  assert.strictEqual(after.ok, true);
  assert.strictEqual(after.status, "replayed");
  assert.strictEqual(after.receipt.controlId, "bgc-first");
  const other = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "stop", controlId: "bgc-other", now: now + 999_999 });
  assert.strictEqual(other.status, "conflict");
});

group("V7 非法输入 / 非法阶段 / 找不到");
await check("V7.1 not-found → NOT_FOUND；非法 verdict/缺 verdictText/多余 verdictText → invalid-input（CONFLICT），无副作用", async () => {
  now = 8_000_000;
  const { hub, events, handoffId } = await seededHub();
  const nf = hub.claimVerdict({ handoffId: "hof:nope", ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "continue", controlId: "bgc-x" });
  assert.strictEqual(nf.ok, false);
  assert.strictEqual(nf.status, "not-found");
  assert.strictEqual(nf.code, "NOT_FOUND");
  const before = events.length;
  for (const bad of [{ verdict: "pause" }, { verdict: "guide" }, { verdict: "redirect", verdictText: "  " }, { verdict: "continue", verdictText: "多余" }, { verdict: "stop", verdictText: "多余" }]) {
    const res = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", controlId: "bgc-bad", ...bad });
    assert.strictEqual(res.ok, false, JSON.stringify(bad));
    assert.strictEqual(res.status, "invalid-input", JSON.stringify(bad));
    assert.strictEqual(res.code, "CONFLICT");
  }
  assert.strictEqual(hub.getRecord(handoffId).verdict, undefined);
  assert.strictEqual(events.length, before);
});
await check("V7.2 reporting/resuming → invalid-phase INVALID_STATE；closing/closed → TERMINAL", async () => {
  now = 8_100_000;
  const h = makeHub();
  const req = await h.hub.requestHandoff({ taskId: "task-7", ownerSessionId: "owner-1", childSessionId: "child-7", runId: "run-7", reason: "timeout", readScene: false });
  const claim = (verdict: string) => h.hub.claimVerdict({ handoffId: req.handoffId, ownerSessionId: "owner-1", taskId: "task-7", runId: "run-7", verdict, controlId: "bgc-p" });
  const reporting = claim("continue");
  assert.strictEqual(reporting.ok, false);
  assert.strictEqual(reporting.status, "invalid-phase");
  assert.strictEqual(reporting.code, "INVALID_STATE");
  assert.strictEqual(h.hub.getRecord(req.handoffId).verdict, undefined);
  await h.hub.suspendHandoff(req.handoffId);
  h.hub.resumeHandoff(req.handoffId);
  assert.strictEqual(h.hub.getRecord(req.handoffId).phase, "resuming");
  const resuming = claim("stop");
  assert.strictEqual(resuming.status, "invalid-phase");
  assert.strictEqual(resuming.code, "INVALID_STATE");
  await h.hub.closeHandoff(req.handoffId, { force: true });
  const closed = claim("continue");
  assert.strictEqual(closed.status, "invalid-phase");
  assert.strictEqual(closed.code, "TERMINAL");
  // closing（停止未确认）
  const h2 = makeHub({ closeFails: true });
  const req2 = await h2.hub.requestHandoff({ taskId: "task-8", ownerSessionId: "owner-1", childSessionId: "child-8", runId: "run-8", reason: "timeout", readScene: false });
  await h2.hub.suspendHandoff(req2.handoffId);
  const closingRes = await h2.hub.closeHandoff(req2.handoffId, { force: true });
  assert.strictEqual(closingRes.reason, "close-failed");
  const inClosing = h2.hub.claimVerdict({ handoffId: req2.handoffId, ownerSessionId: "owner-1", taskId: "task-8", runId: "run-8", verdict: "continue", controlId: "bgc-c" });
  assert.strictEqual(inClosing.status, "invalid-phase");
  assert.strictEqual(inClosing.code, "TERMINAL");
  assert.strictEqual(h2.hub.getRecord(req2.handoffId).verdict, undefined);
});

group("V8 stop：认领后由既有 closeHandoff(force) 收口；未确认不冒充已停");
await check("V8.1 认领 stop → closeHandoff({force:true}) 强停收口：basis forced、closedBy forced、保留 partialSummary 与裁决", async () => {
  now = 9_000_000;
  const { hub, events, calls, handoffId } = await seededHub();
  const claim = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "stop", controlId: "bgc-stop" });
  assert.strictEqual(claim.status, "claimed");
  const closed = await hub.closeHandoff(handoffId, { force: true, reason: "主代理裁决停止" });
  assert.strictEqual(closed.ok, true);
  assert.strictEqual(closed.reason, "closed");
  assert.strictEqual(closed.basis, "forced");
  const rec = hub.getRecord(handoffId);
  assert.strictEqual(rec.phase, "closed");
  assert.strictEqual(rec.stopConfirmed, true);
  assert.strictEqual(rec.closedBy, "forced");
  assert.strictEqual(rec.closeReason, "主代理裁决停止");
  assert.strictEqual(rec.verdict, "stop");
  assert.ok(typeof rec.partialSummary === "string" && rec.partialSummary.length > 0, "stop 后保留有界现场");
  assert.strictEqual(calls.close.length, 1);
  assert.strictEqual(calls.close[0].basis, "forced");
  assert.strictEqual(calls.close[0].childSessionId, "child-1");
  assert.strictEqual(events[events.length - 1].type, "handoff/closed");
});
await check("V8.2 close 端口未确认 → 停在 closing（stopConfirmed=false、closeError 有值），不冒充 closed；同内容重试仍回原回执", async () => {
  now = 9_100_000;
  const { hub, handoffId } = await seededHub({ closeFails: true });
  hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "stop", controlId: "bgc-stop" });
  const failed = await hub.closeHandoff(handoffId, { force: true, reason: "主代理裁决停止" });
  assert.strictEqual(failed.ok, false);
  assert.strictEqual(failed.reason, "close-failed");
  const rec = hub.getRecord(handoffId);
  assert.strictEqual(rec.phase, "closing");
  assert.strictEqual(rec.stopConfirmed, false);
  assert.notStrictEqual(rec.closeError, undefined);
  assert.strictEqual(rec.closedAt, undefined);
  assert.strictEqual(rec.verdict, "stop");
  const replay = hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "stop", controlId: "bgc-stop-2" });
  assert.strictEqual(replay.status, "replayed");
  assert.strictEqual(replay.receipt.controlId, "bgc-stop");
});

group("V9 接手预占：reserve → bind；明确未创建才 release；stop 永不重派");
await check("V9.1 未裁决不能预占；stop 永不重派；非 owner unauthorized 不泄现场；空 newTaskId invalid-input；not-found", async () => {
  now = 10_000_000;
  const { hub, handoffId } = await seededHub();
  const pre = hub.reserveTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-2" });
  assert.strictEqual(pre.ok, false);
  assert.strictEqual(pre.status, "invalid-phase");
  assert.strictEqual(pre.code, "INVALID_STATE");
  assert.strictEqual(hub.getRecord(handoffId).takeover, undefined);
  const una = hub.reserveTakeover({ handoffId, ownerSessionId: "owner-x", newTaskId: "task-2" });
  assert.strictEqual(una.ok, false);
  assert.strictEqual(una.status, "unauthorized");
  assert.strictEqual(una.code, "UNAUTHORIZED");
  assert.strictEqual(una.record, undefined);
  hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "stop", controlId: "bgc-stop" });
  const afterStop = hub.reserveTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-2" });
  assert.strictEqual(afterStop.ok, false);
  assert.strictEqual(afterStop.status, "invalid-phase");
  assert.strictEqual(afterStop.reason.includes("stop"), true);
  assert.strictEqual(afterStop.reason.includes("永不重派"), true);
  assert.strictEqual(hub.getRecord(handoffId).takeover, undefined);
  const h2 = await seededHub();
  h2.hub.claimVerdict({ handoffId: h2.handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "continue", controlId: "bgc-c" });
  const empty = h2.hub.reserveTakeover({ handoffId: h2.handoffId, ownerSessionId: "owner-1", newTaskId: "   " });
  assert.strictEqual(empty.ok, false);
  assert.strictEqual(empty.status, "invalid-input");
  assert.strictEqual(empty.code, "CONFLICT");
  const nf = h2.hub.reserveTakeover({ handoffId: "hof:nope", ownerSessionId: "owner-1", newTaskId: "task-2" });
  assert.strictEqual(nf.ok, false);
  assert.strictEqual(nf.status, "not-found");
  assert.strictEqual(nf.code, "NOT_FOUND");
  assert.strictEqual(h2.hub.getRecord(h2.handoffId).takeover, undefined);
});
await check("V9.2 reserve → 重放（无新事件）→ 冲突 → bind → 重放 → bound 后禁释放；冻结副本", async () => {
  now = 10_100_000;
  const { hub, events, handoffId } = await seededHub();
  hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "continue", controlId: "bgc-c" });
  const reserved = hub.reserveTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-2", now: now + 5 });
  assert.strictEqual(reserved.ok, true);
  assert.strictEqual(reserved.status, "reserved");
  assert.strictEqual(reserved.newTaskId, "task-2");
  let rec = hub.getRecord(handoffId);
  assert.deepStrictEqual({ ...rec.takeover }, { state: "reserved", newTaskId: "task-2", reservedAt: now + 5 });
  assert.strictEqual(Object.isFrozen(rec.takeover), true);
  assert.strictEqual(events[events.length - 1].type, "handoff/takeover");
  assert.strictEqual(events[events.length - 1].note, "reserved");
  const evCount = events.length;
  const replay = hub.reserveTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-2", now: now + 30 });
  assert.strictEqual(replay.ok, true);
  assert.strictEqual(replay.status, "replayed");
  assert.strictEqual(events.length, evCount, "重放不发事件");
  const conflict = hub.reserveTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-3", now: now + 35 });
  assert.strictEqual(conflict.ok, false);
  assert.strictEqual(conflict.status, "conflict");
  assert.strictEqual(conflict.code, "CONFLICT");
  assert.strictEqual(hub.getRecord(handoffId).takeover.newTaskId, "task-2");
  assert.strictEqual(hub.getRecord(handoffId).takeover.state, "reserved");
  assert.strictEqual(events.length, evCount, "冲突不发事件");
  const badBind = hub.bindTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-3", now: now + 40 });
  assert.strictEqual(badBind.ok, false);
  assert.strictEqual(badBind.status, "conflict");
  assert.strictEqual(hub.getRecord(handoffId).takeover.state, "reserved");
  assert.strictEqual(hub.getRecord(handoffId).takeover.boundAt, undefined);
  const bound = hub.bindTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-2", now: now + 60 });
  assert.strictEqual(bound.ok, true);
  assert.strictEqual(bound.status, "bound");
  rec = hub.getRecord(handoffId);
  assert.deepStrictEqual({ ...rec.takeover }, { state: "bound", newTaskId: "task-2", reservedAt: now + 5, boundAt: now + 60 });
  assert.strictEqual(Object.isFrozen(rec.takeover), true);
  assert.strictEqual(events[events.length - 1].type, "handoff/takeover");
  assert.strictEqual(events[events.length - 1].note, "bound");
  const bindReplay = hub.bindTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-2", now: now + 90 });
  assert.strictEqual(bindReplay.ok, true);
  assert.strictEqual(bindReplay.status, "replayed");
  assert.strictEqual(hub.getRecord(handoffId).takeover.boundAt, now + 60, "重放不改 boundAt");
  const rel = hub.releaseTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-2", explicitNotCreated: true, now: now + 100 });
  assert.strictEqual(rel.ok, false);
  assert.strictEqual(rel.status, "conflict");
  assert.strictEqual(rel.code, "CONFLICT");
  assert.strictEqual(hub.getRecord(handoffId).takeover.state, "bound", "已绑定不得释放");
});
await check("V9.3 release 必须 explicitNotCreated===true 且 taskId 匹配；释放后可重新预占；释放后 bind invalid-phase；重放", async () => {
  now = 10_200_000;
  const { hub, handoffId } = await seededHub();
  hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "guide", verdictText: "继续修测试", controlId: "bgc-g" });
  hub.reserveTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-4", now: now + 1 });
  for (const bad of [{}, { explicitNotCreated: false }]) {
    const res = hub.releaseTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-4", ...bad });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.status, "invalid-input");
    assert.strictEqual(res.code, "CONFLICT");
    assert.strictEqual(hub.getRecord(handoffId).takeover.state, "reserved");
  }
  const wrong = hub.releaseTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-5", explicitNotCreated: true });
  assert.strictEqual(wrong.ok, false);
  assert.strictEqual(wrong.status, "conflict");
  assert.strictEqual(hub.getRecord(handoffId).takeover.state, "reserved");
  const released = hub.releaseTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-4", explicitNotCreated: true, reason: "提交前失败，未创建", now: now + 20 });
  assert.strictEqual(released.ok, true);
  assert.strictEqual(released.status, "released");
  let tk = hub.getRecord(handoffId).takeover;
  assert.deepStrictEqual({ ...tk }, { state: "released", newTaskId: "task-4", reservedAt: now + 1, releasedAt: now + 20, releaseReason: "提交前失败，未创建" });
  assert.strictEqual(Object.isFrozen(tk), true);
  const releaseReplay = hub.releaseTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-4", explicitNotCreated: true, now: now + 25 });
  assert.strictEqual(releaseReplay.ok, true);
  assert.strictEqual(releaseReplay.status, "replayed");
  assert.strictEqual(hub.getRecord(handoffId).takeover.releasedAt, now + 20, "重放不改 releasedAt");
  const bindAfterRelease = hub.bindTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-4", now: now + 30 });
  assert.strictEqual(bindAfterRelease.ok, false);
  assert.strictEqual(bindAfterRelease.status, "invalid-phase");
  assert.strictEqual(bindAfterRelease.code, "INVALID_STATE");
  assert.strictEqual(hub.getRecord(handoffId).takeover.state, "released");
  const rereserve = hub.reserveTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-5", now: now + 40 });
  assert.strictEqual(rereserve.ok, true);
  assert.strictEqual(rereserve.status, "reserved");
  tk = hub.getRecord(handoffId).takeover;
  assert.deepStrictEqual({ ...tk }, { state: "reserved", newTaskId: "task-5", reservedAt: now + 40 });
});
await check("V9.4 未预占直接 bind → invalid-phase INVALID_STATE；release 无预占 → invalid-phase；非 owner 各操作 unauthorized 不泄现场", async () => {
  now = 10_300_000;
  const { hub, handoffId } = await seededHub();
  hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1", verdict: "redirect", verdictText: "新目标 X", controlId: "bgc-r" });
  const bind = hub.bindTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-6" });
  assert.strictEqual(bind.ok, false);
  assert.strictEqual(bind.status, "invalid-phase");
  assert.strictEqual(bind.code, "INVALID_STATE");
  const rel = hub.releaseTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-6", explicitNotCreated: true });
  assert.strictEqual(rel.ok, false);
  assert.strictEqual(rel.status, "invalid-phase");
  for (const res of [
    hub.bindTakeover({ handoffId, ownerSessionId: "owner-x", newTaskId: "task-6" }),
    hub.releaseTakeover({ handoffId, ownerSessionId: "owner-x", newTaskId: "task-6", explicitNotCreated: true }),
  ]) {
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.status, "unauthorized");
    assert.strictEqual(res.record, undefined);
  }
  assert.strictEqual(hub.getRecord(handoffId).takeover, undefined);
});

// ════════════════════════════════ 第 2 步：任务层裁决分流（background-tasks.ts） ════════════════════════════════

interface TaskBox {
  readonly reg: any;
  readonly events: any[];
  readonly warns: string[];
  readonly sent: any[];
  newTask(opts?: any): Promise<string>;
}

/** rc.4 形宿主：有 subagents.sendMessage / agents 注册表 / jobs.kill，无 park/resume 公开接口（pause·resume 被原生门控拒绝）。 */
function rc4TaskServices(): Record<string, any> {
  const tools = {
    get(name: string): unknown { return name === "cordis_inspect" || name === "todo_write" ? { name } : undefined; },
    getAll(): unknown[] { return [{ name: "cordis_inspect" }, { name: "todo_write" }]; },
  };
  const agents = {
    get(sessionId: string) {
      return typeof sessionId === "string" && sessionId.length > 0 ? { id: sessionId, session: { id: sessionId } } : undefined;
    },
    list() { return []; },
  };
  return {
    agents,
    subagents: {
      startActivation() {},
      sendMessage() { return "inbox-default"; },
      interrupt() {},
      waitForTreeWork() {},
      drainDescendants() {},
      list() {},
      get() {},
      selectModel() {},
    },
    jobs: { start() {}, list() {}, get() {}, kill() { return { ok: true }; }, wait() {} },
    agentPresets: { list() {} },
    tools,
    cordisInspect: {},
    timeline: {},
    settings: { describe() {} },
    compaction: { compactIfNeeded() {} },
  };
}

/**
 * 任务层盒子：ctx.get(COHUB_BACKGROUND_HANDOFF_SERVICE) 交给 hub（可缺省以验证「未接入协调器」），
 * 其余服务用 rc.4 形桩；options.sendMessage 用于拦截投递（记录 sent 并返回 msg-<n>）。
 */
function makeTasks(hub: BackgroundHandoffHub | undefined, opts: any = {}): TaskBox {
  const events: any[] = [];
  const warns: string[] = [];
  const sent: any[] = [];
  const services = rc4TaskServices();
  const ctx = { get: (name: string): unknown => (name === COHUB_BACKGROUND_HANDOFF_SERVICE ? hub : services[name]) };
  const reg: any = createBackgroundTaskRegistry({
    ctx,
    now: clock,
    logger: { warn: (...args: any[]) => { warns.push(args.map((value: any) => String(value)).join(" ")); } },
    publish: (event: any) => { events.push(event); },
    sendMessage: async (input: any) => {
      sent.push(input);
      if (typeof opts.send === "function") return await opts.send(input);
      return "msg-" + sent.length;
    },
    ...(opts.report === undefined ? {} : { report: opts.report }),
    ...(opts.handoffReclaimScheduler === undefined ? {} : { handoffReclaimScheduler: opts.handoffReclaimScheduler }),
  } as any);
  let seq = 0;
  return {
    reg, events, warns, sent,
    async newTask(o: any = {}): Promise<string> {
      seq += 1;
      const owner: string = typeof o.owner === "string" ? o.owner : "owner-1";
      const draft = reg.prepareTask({
        origin: "delegate_batch",
        ownerSessionId: owner,
        parentSessionId: owner,
        skill: "co-fixer",
        title: "handoff task " + seq,
        itemId: "t" + seq,
        batchId: "batch-" + seq,
      });
      const taskId: string = draft.taskId;
      const bound = await reg.bindJob(taskId, "job-" + seq);
      assert.ok(bound !== undefined, "bindJob 应返回快照");
      const okBind = await reg.bindAttempt(taskId, {
        attempt: 1,
        dispatchId: "disp-" + seq,
        childSessionId: typeof o.childId === "string" ? o.childId : "child-1",
        runId: typeof o.runId === "string" ? o.runId : "run-1",
      });
      assert.strictEqual(okBind, true, "bindAttempt 应成功");
      return taskId;
    },
  };
}

/**
 * 建一条「running 任务 + hub 交接记录（已挂起）」的联动盒子；
 * 任务层的私有挂起登记（suspendForHandoff）由各用例自行调用或省略，以覆盖两种真实顺序。
 */
async function linkedBox(hubOpts: any = {}, taskOpts: any = {}): Promise<{ hubBox: HubBox; tasks: TaskBox; taskId: string; handoffId: string }> {
  const hubBox = makeHub(hubOpts);
  const tasks = makeTasks(hubBox.hub, taskOpts);
  const taskId = await tasks.newTask();
  const req: any = await hubBox.hub.requestHandoff({
    taskId,
    ownerSessionId: "owner-1",
    childSessionId: "child-1",
    runId: "run-1",
    reason: "timeout",
    readScene: false,
  });
  assert.strictEqual(req.ok, true, "requestHandoff 应成功：" + (req.error ?? ""));
  const handoffId: string = req.handoffId;
  const sus: any = await hubBox.hub.suspendHandoff(handoffId);
  assert.strictEqual(sus.ok, true, "hub.suspendHandoff 应成功：" + (sus.error ?? ""));
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "suspended");
  return { hubBox, tasks, taskId, handoffId };
}

function assertValidTaskEvents(events: readonly any[]): void {
  for (const event of events) {
    const result: any = validateBackgroundEvent(event);
    assert.strictEqual(result.ok, true, "事件不符合 cohub.background/1：" + JSON.stringify(result.errors ?? result) + " → " + JSON.stringify(event));
  }
}
function assertNoTaskWarnings(tasks: TaskBox): void {
  const dropped = tasks.warns.filter((line) => line.includes("丢弃不符合 cohub.background/1 的事件"));
  assert.deepStrictEqual(dropped, [], "不应有事件校验丢弃告警：" + dropped.join(" | "));
}
function controlEventsOf(events: readonly any[], controlId: string): any[] {
  return events.filter((event) => event !== null && event.type === "background/control" && event.controlId === controlId);
}
/** 同一 controlId 必须恰为 accepted → rejected 两条（action / actor / code 相符）；返回这两条事件。 */
function assertDenied(events: readonly any[], result: any, code: string, action: string, actor: string): any[] {
  assert.strictEqual(result.ok, false, "应被拒绝");
  assert.strictEqual(result.action, action);
  assert.strictEqual(result.code, code, "拒绝码应为 " + code + "，实际 " + result.code + "（" + result.reason + "）");
  const list = controlEventsOf(events, result.controlId);
  assert.strictEqual(
    list.length, 2,
    "同一 controlId 应恰有 accepted + rejected 两条事件，实际 " + list.length + " 条：" + JSON.stringify(list.map((e) => e.stage + ":" + (e.code ?? ""))),
  );
  assert.strictEqual(list[0].stage, "accepted");
  assert.strictEqual(list[1].stage, "rejected");
  assert.strictEqual(list[0].action, action);
  assert.strictEqual(list[1].action, action);
  assert.strictEqual(list[0].actorSessionId, actor);
  assert.strictEqual(list[1].actorSessionId, actor);
  assert.strictEqual(list[1].code, code);
  assert.strictEqual(typeof list[1].message, "string");
  return list;
}
/** 成功控制：同一 controlId 恰为 accepted → applied 两条；返回这两条事件。 */
function assertAppliedControl(events: readonly any[], result: any, actor: string): any[] {
  assert.strictEqual(result.ok, true, "应成功：" + (result.reason ?? ""));
  const list = controlEventsOf(events, result.controlId);
  assert.strictEqual(
    list.length, 2,
    "同一 controlId 应恰有 accepted + applied 两条事件，实际 " + list.length + " 条：" + JSON.stringify(list.map((e) => e.stage + ":" + (e.code ?? ""))),
  );
  assert.strictEqual(list[0].stage, "accepted");
  assert.strictEqual(list[1].stage, "applied");
  assert.strictEqual(list[0].action, result.action);
  assert.strictEqual(list[1].action, result.action);
  assert.strictEqual(list[0].actorSessionId, actor);
  assert.strictEqual(list[1].actorSessionId, actor);
  return list;
}

// ── T1 私有挂起字段不进 snapshot / background/* 事件 ──

group("T1 任务层挂起登记：私有字段不进 snapshot / background/* 事件");
await check("T1.1 suspendForHandoff 只登记私有引用：snapshot/事件零变化，getHandoffWait 返回冻结且字节有界的副本", async () => {
  const { tasks, taskId, handoffId } = await linkedBox();
  const eventsBefore = tasks.events.length;
  const snapBefore: any = tasks.reg.get(taskId);
  assert.strictEqual(snapBefore.state, "running");
  assert.strictEqual(snapBefore.terminal, false);
  assert.strictEqual(snapBefore.directionVersion, 1);
  const big = "部分现场".repeat(1200);
  assert.ok(Buffer.byteLength(big, "utf8") > HANDOFF_PARTIAL_SUMMARY_BYTES);
  const expiresAt = now + DEFAULT_VERDICT_BUDGET_MS;
  const sus: any = await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId, runId: "run-1", expiresAt, partialSummary: big });
  assert.strictEqual(sus.ok, true);
  assert.strictEqual(sus.reason, "suspended");
  assert.strictEqual(sus.handoffId, handoffId);
  assert.strictEqual(sus.taskId, taskId);
  assert.strictEqual(tasks.events.length, eventsBefore, "suspendForHandoff 不得发任何 background/* 事件");
  const snapAfter: any = tasks.reg.get(taskId);
  assert.deepStrictEqual({ ...snapAfter }, { ...snapBefore }, "挂起登记不得改动公开快照");
  const FORBIDDEN = ["handoffWait", "handoffStage", "handoffPartialRef", "handoffPartial", "partialSummary", "partialSummaryBytes", "verdict", "verdictText", "verdictReceipt", "verdictControlId", "takeover", "takeoverState", "expiresAt"];
  for (const key of FORBIDDEN) {
    assert.strictEqual(key in snapAfter, false, "snapshot 不得含私有字段 " + key);
  }
  const listed: any[] = tasks.reg.list();
  const mine = listed.find((s) => s.taskId === taskId);
  assert.ok(mine !== undefined, "list 应包含该任务");
  for (const key of FORBIDDEN) {
    assert.strictEqual(key in mine, false, "list 快照不得含私有字段 " + key);
  }
  const wait: any = tasks.reg.getHandoffWait(taskId);
  assert.ok(wait !== undefined);
  assert.strictEqual(wait.taskId, taskId);
  assert.strictEqual(wait.handoffId, handoffId);
  assert.strictEqual(wait.ownerSessionId, "owner-1");
  assert.strictEqual(wait.runId, "run-1");
  assert.strictEqual(wait.expiresAt, expiresAt);
  assert.strictEqual(wait.stage, "suspended");
  assert.strictEqual(wait.verdict, undefined);
  assert.strictEqual(wait.controlId, undefined);
  assert.strictEqual(Object.isFrozen(wait), true, "getHandoffWait 视图应冻结");
  assert.ok(typeof wait.partialSummary === "string" && wait.partialSummary.length > 0);
  const bytes = Buffer.byteLength(wait.partialSummary, "utf8");
  assert.ok(bytes > 0 && bytes <= HANDOFF_PARTIAL_SUMMARY_BYTES, "partialSummary 应 ≤1800 字节，实际 " + bytes);
  assert.strictEqual(wait.partialSummaryBytes, bytes);
  assert.strictEqual(wait.partialSummary.startsWith("部分现场"), true);
  const again: any = tasks.reg.getHandoffWait(taskId);
  assert.notStrictEqual(again, wait, "每次返回新的冻结副本");
  assert.deepStrictEqual({ ...again }, { ...wait });
  assert.strictEqual("handoffWait" in wait, false);
  assert.strictEqual(tasks.reg.getHandoffWait("bgt-not-exist"), undefined);
  const dump = JSON.stringify(tasks.events);
  for (const key of FORBIDDEN) {
    assert.strictEqual(dump.includes(key), false, "background/* 事件 JSON 不得出现私有字段 " + key);
  }
  assert.strictEqual(tasks.sent.length, 0);
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});

// ── T2 等待裁决期间：拒普通 steer / 拒 resume / cancel 可用且清挂起 ──

group("T2 等待裁决期间的控制面：拒普通 steer、拒 resume，cancel 仍可用且清挂起");
await check("T2.1 等待裁决期间拒普通 steer：TERMINAL（先 accepted 后 rejected）、不投递、directionVersion 不变", async () => {
  const { tasks, taskId, handoffId } = await linkedBox();
  await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId });
  const n = tasks.events.length;
  const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "等待期普通 steer 应被拒" });
  assertDenied(tasks.events.slice(n), res, "TERMINAL", "steer", "owner-1");
  assert.strictEqual(res.reason, "任务已超时挂起，等待主代理裁决（handoffId=" + handoffId + "）；等待裁决期间不接受普通 steer，请带 handoffId + verdict 裁决");
  assert.strictEqual(res.state, "running");
  assert.strictEqual(res.directionVersion, 1);
  assert.strictEqual(tasks.sent.length, 0, "等待裁决期间普通 steer 不得投递");
  assert.strictEqual(tasks.reg.get(taskId).directionVersion, 1);
  assert.strictEqual(tasks.reg.get(taskId).state, "running");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).verdict, undefined);
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "suspended");
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});
await check("T2.2 等待裁决期间拒 resume：timeout 终态 → TERMINAL 挂起文案；非终态（rc.4 无 pause/resume）被原生门控拒绝且不动状态", async () => {
  // (a) 非终态：rc.4 门控拒绝（不进入恢复）
  const a = await linkedBox();
  await a.tasks.reg.suspendForHandoff({ taskId: a.taskId, actorSessionId: "owner-1", handoffId: a.handoffId });
  const na = a.tasks.events.length;
  const ra: any = await a.tasks.reg.resume({ taskId: a.taskId, actorSessionId: "owner-1" });
  assertDenied(a.tasks.events.slice(na), ra, "CAPABILITY_UNAVAILABLE", "resume", "owner-1");
  assert.strictEqual(ra.state, "running");
  assert.strictEqual(ra.directionVersion, 1);
  assert.strictEqual(a.tasks.reg.get(a.taskId).state, "running");
  assert.strictEqual(a.tasks.reg.get(a.taskId).directionVersion, 1);
  assert.strictEqual(a.tasks.reg.getHandoffWait(a.taskId).stage, "suspended");
  assert.strictEqual(a.tasks.reg.getHandoffWait(a.taskId).verdict, undefined);
  assertValidTaskEvents(a.tasks.events);
  // (b) 真实顺序：先登记等待、按 timeout 结算，再 resume → TERMINAL 挂起文案，不回滚终态、不清挂起
  const b = await linkedBox();
  await b.tasks.reg.suspendForHandoff({ taskId: b.taskId, actorSessionId: "owner-1", handoffId: b.handoffId });
  assert.strictEqual(await b.tasks.reg.settleTask(b.taskId, { state: "timeout", reason: "等待裁决超时", stopReason: "timeout" }), true);
  const nb = b.tasks.events.length;
  const rb: any = await b.tasks.reg.resume({ taskId: b.taskId, actorSessionId: "owner-1" });
  assertDenied(b.tasks.events.slice(nb), rb, "TERMINAL", "resume", "owner-1");
  assert.strictEqual(rb.reason, "任务已超时挂起（timeout），等待主代理裁决（handoffId=" + b.handoffId + "）；等待裁决期间不接受 resume，不回滚已结算结果");
  assert.strictEqual(rb.state, "timeout");
  assert.strictEqual(rb.directionVersion, 1);
  assert.strictEqual(b.tasks.reg.get(b.taskId).terminalState, "timeout");
  assert.strictEqual(b.tasks.reg.getHandoffWait(b.taskId).stage, "suspended");
  assert.strictEqual(b.tasks.reg.getHandoffWait(b.taskId).verdict, undefined);
  assert.strictEqual(b.tasks.sent.length, 0);
  assertValidTaskEvents(b.tasks.events);
  assertNoTaskWarnings(a.tasks);
  assertNoTaskWarnings(b.tasks);
});
await check("T2.3 等待裁决期间 cancel 仍可用：成功终态 cancelled 并清挂起（getHandoffWait undefined），不改动 hub 台账", async () => {
  const { hubBox, tasks, taskId, handoffId } = await linkedBox();
  await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId });
  const recBefore = JSON.stringify(hubBox.hub.getRecord(handoffId));
  const res: any = await tasks.reg.cancel({ taskId, actorSessionId: "owner-1", reason: "用户取消" });
  assert.strictEqual(res.ok, true, "cancel 应成功：" + (res.reason ?? ""));
  assert.strictEqual(res.action, "cancel");
  assert.strictEqual(res.state, "cancelled");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId), undefined, "cancel 成功应清挂起");
  const snap: any = tasks.reg.get(taskId);
  assert.strictEqual(snap.state, "cancelled");
  assert.strictEqual(snap.terminal, true);
  assert.strictEqual(snap.terminalState, "cancelled");
  assert.strictEqual(snap.directionVersion, 1);
  assert.strictEqual(tasks.sent.length, 0);
  assert.strictEqual(JSON.stringify(hubBox.hub.getRecord(handoffId)), recBefore, "任务层 cancel 不得改动 hub 台账（交接收口不由它负责）");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).verdict, undefined);
  // 清挂起后：普通 steer 回到「任务已终态」旧语义；裁决 steer 明确没有挂起交接（且不触达 hub）
  const s: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "终态后的普通消息" });
  assert.strictEqual(s.ok, false);
  assert.strictEqual(s.code, "TERMINAL");
  assert.strictEqual(s.reason, "任务已终态（cancelled），不回滚已结算结果");
  const v: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "continue" });
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.code, "TERMINAL");
  assert.strictEqual(v.reason, "任务已终态（cancelled），没有等待裁决的挂起交接，不回滚已结算结果");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).verdict, undefined);
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "suspended");
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});

// ── T3 裁决 steer：身份 / 归属校验与参数归一 ──

group("T3 裁决 steer：身份 / 归属校验与参数归一（action 仍是 steer，只用既有拒绝码）");
await check("T3.1 空 actor / 非 owner / 跨树 → UNAUTHORIZED 且无副作用（空 actor 不发事件）", async () => {
  const { hubBox, tasks, taskId, handoffId } = await linkedBox();
  await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId });
  const recBefore = JSON.stringify(hubBox.hub.getRecord(handoffId));
  // (a) 空 actor：直接拒绝，不发 accepted/rejected
  const n0 = tasks.events.length;
  const empty: any = await tasks.reg.steer({ taskId, actorSessionId: "", message: "", handoffId, verdict: "continue" });
  assert.strictEqual(empty.ok, false);
  assert.strictEqual(empty.action, "steer");
  assert.strictEqual(empty.code, "UNAUTHORIZED");
  assert.strictEqual(empty.reason, "缺少 actorSessionId");
  assert.strictEqual(tasks.events.length, n0, "空 actor 不应发控制事件");
  // (b) 非 owner（同树内另一会话）→ UNAUTHORIZED accepted+rejected
  const n1 = tasks.events.length;
  const stray: any = await tasks.reg.steer({ taskId, actorSessionId: "stranger-1", message: "", handoffId, verdict: "continue" });
  assertDenied(tasks.events.slice(n1), stray, "UNAUTHORIZED", "steer", "stranger-1");
  assert.strictEqual(stray.reason, "控制指令只能由任务 owner 会话发出");
  // (c) 跨树：owner-1 拿自己树里的 handoffId 去裁决 owner-2 的任务 → UNAUTHORIZED
  const other = await tasks.newTask({ owner: "owner-2", childId: "child-2", runId: "run-2" });
  const susOther: any = await tasks.reg.suspendForHandoff({ taskId: other, actorSessionId: "owner-2", handoffId });
  assert.strictEqual(susOther.ok, true);
  const n2 = tasks.events.length;
  const cross: any = await tasks.reg.steer({ taskId: other, actorSessionId: "owner-1", message: "", handoffId, verdict: "continue" });
  assertDenied(tasks.events.slice(n2), cross, "UNAUTHORIZED", "steer", "owner-1");
  assert.strictEqual(cross.reason, "控制指令只能由任务 owner 会话发出");
  // 反向：owner-2 去动 owner-1 的任务 → UNAUTHORIZED
  const n3 = tasks.events.length;
  const reverse: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-2", message: "", handoffId, verdict: "continue" });
  assertDenied(tasks.events.slice(n3), reverse, "UNAUTHORIZED", "steer", "owner-2");
  // 无副作用
  assert.strictEqual(tasks.sent.length, 0, "裁决被拒不得投递任何消息");
  assert.strictEqual(JSON.stringify(hubBox.hub.getRecord(handoffId)), recBefore, "身份拒绝不得改动 hub 台账");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).verdict, undefined);
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "suspended");
  assert.strictEqual(tasks.reg.getHandoffWait(other).verdict, undefined);
  assert.strictEqual(tasks.reg.get(taskId).directionVersion, 1);
  assert.strictEqual(tasks.reg.get(other).directionVersion, 1);
  assert.strictEqual(tasks.reg.get(taskId).state, "running");
  assert.strictEqual(tasks.reg.get(other).state, "running");
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});
await check("T3.2 参数归一失败 → CONFLICT（reason 即 normalizeHandoffVerdict 拒因）/ 空 handoffId → CONFLICT；不消费裁决机会", async () => {
  const { hubBox, tasks, taskId, handoffId } = await linkedBox();
  await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId });
  const recBefore = JSON.stringify(hubBox.hub.getRecord(handoffId));
  const cases: Array<{ label: string; input: any; expectedReason: string }> = [];
  const addNorm = (label: string, input: any): void => {
    const norm: any = normalizeHandoffVerdict(input.verdict, input.verdictText);
    assert.strictEqual(norm.ok, false, label + "：normalizeHandoffVerdict 本身应判非法");
    cases.push({ label, input, expectedReason: String(norm.reason) });
  };
  addNorm("verdict 缺失（只有 handoffId）", { handoffId, verdict: undefined });
  addNorm("guide 缺 verdictText", { handoffId, verdict: "guide" });
  addNorm("redirect 空白 verdictText", { handoffId, verdict: "redirect", verdictText: "   " });
  addNorm("continue 带 verdictText", { handoffId, verdict: "continue", verdictText: "多余文本" });
  addNorm("stop 带 verdictText", { handoffId, verdict: "stop", verdictText: "停" });
  addNorm("未知 verdict", { handoffId, verdict: "resume" });
  addNorm("大小写不符", { handoffId, verdict: "CONTINUE" });
  for (const c of cases) {
    const n = tasks.events.length;
    const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "（裁决通道不看 message）", ...c.input });
    assertDenied(tasks.events.slice(n), res, "CONFLICT", "steer", "owner-1");
    assert.strictEqual(res.reason, c.expectedReason, c.label + "：拒因应是参数归一的拒因");
    assert.strictEqual(res.state, "running", c.label);
    assert.strictEqual(res.directionVersion, 1, c.label);
  }
  // handoffId 被 trim 后为空 → CONFLICT
  for (const bad of ["", "   "]) {
    const n = tasks.events.length;
    const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId: bad, verdict: "continue" });
    assertDenied(tasks.events.slice(n), res, "CONFLICT", "steer", "owner-1");
    assert.strictEqual(res.reason, "裁决 steer 需要非空 handoffId");
  }
  // verdictText 任一出现即走裁决通道（不回落普通 steer 投递）
  {
    const n = tasks.events.length;
    const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "看似普通消息", verdictText: "只有文本" });
    assertDenied(tasks.events.slice(n), res, "CONFLICT", "steer", "owner-1");
  }
  // 以上全部拒绝均无副作用
  assert.strictEqual(tasks.sent.length, 0, "参数非法的裁决 steer 绝不得回落普通 steer 投递");
  assert.strictEqual(JSON.stringify(hubBox.hub.getRecord(handoffId)), recBefore, "参数非法不得改动 hub 台账");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).verdict, undefined);
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "suspended");
  assert.strictEqual(tasks.reg.get(taskId).directionVersion, 1);
  // 参数错不消费首裁决机会：随后合法 continue 仍可认领生效
  const ok: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "continue" });
  assert.strictEqual(ok.ok, true, "参数错后合法裁决仍应可认领：" + (ok.reason ?? ""));
  assert.strictEqual(ok.verdict, "continue");
  assert.strictEqual(ok.verdictStatus, "claimed");
  assert.strictEqual(ok.handoffStage, "resuming");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).verdict, "continue");
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});
await check("T3.3 归属由 hub 四元组复核：旧 runId 不符 / handoff 记录属别的任务 → UNAUTHORIZED，认领被拒无任何副作用", async () => {
  // (a) wait.runId 与 hub 记录的旧 runId 不匹配
  {
    const { hubBox, tasks, taskId, handoffId } = await linkedBox();
    await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId, runId: "run-stale" });
    const recBefore = JSON.stringify(hubBox.hub.getRecord(handoffId));
    const n = tasks.events.length;
    const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "guide", verdictText: "旧轮不该能认领" });
    assertDenied(tasks.events.slice(n), res, "UNAUTHORIZED", "steer", "owner-1");
    assert.strictEqual(res.reason, "裁决认领身份不匹配（需 owner + 原 taskId + 旧 runId + handoffId 一致）");
    assert.strictEqual(res.directionVersion, 1);
    assert.strictEqual(JSON.stringify(hubBox.hub.getRecord(handoffId)), recBefore, "认领被拒不得改动 hub 台账");
    assert.strictEqual(tasks.reg.getHandoffWait(taskId).verdict, undefined);
    assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "suspended");
    assert.strictEqual(tasks.reg.getHandoffWait(taskId).runId, "run-stale");
    assert.strictEqual(tasks.reg.get(taskId).directionVersion, 1);
    assert.strictEqual(tasks.sent.length, 0);
    assertValidTaskEvents(tasks.events);
    assertNoTaskWarnings(tasks);
  }
  // (b) handoff 记录属于另一个任务（同 owner，跨任务归属）→ hub 按 taskId 复核 → UNAUTHORIZED
  {
    const { hubBox, tasks, taskId, handoffId } = await linkedBox();
    await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId, runId: "run-1" });
    const otherId = await tasks.newTask({ runId: "run-1", childId: "child-9" });
    const susOther: any = await tasks.reg.suspendForHandoff({ taskId: otherId, actorSessionId: "owner-1", handoffId });
    assert.strictEqual(susOther.ok, true);
    const recBefore = JSON.stringify(hubBox.hub.getRecord(handoffId));
    const n = tasks.events.length;
    const res: any = await tasks.reg.steer({ taskId: otherId, actorSessionId: "owner-1", message: "", handoffId, verdict: "continue" });
    assertDenied(tasks.events.slice(n), res, "UNAUTHORIZED", "steer", "owner-1");
    assert.strictEqual(res.reason, "裁决认领身份不匹配（需 owner + 原 taskId + 旧 runId + handoffId 一致）");
    assert.strictEqual(JSON.stringify(hubBox.hub.getRecord(handoffId)), recBefore, "认领被拒不得改动 hub 台账");
    assert.strictEqual(hubBox.hub.getRecord(handoffId).verdict, undefined);
    assert.strictEqual(hubBox.hub.getRecord(handoffId).verdictReceipt, undefined);
    assert.strictEqual(tasks.reg.getHandoffWait(otherId).verdict, undefined);
    assert.strictEqual(tasks.reg.getHandoffWait(otherId).stage, "suspended");
    assert.strictEqual(tasks.reg.get(taskId).directionVersion, 1);
    assert.strictEqual(tasks.reg.get(otherId).directionVersion, 1);
    assert.strictEqual(tasks.sent.length, 0);
    assertValidTaskEvents(tasks.events);
    assertNoTaskWarnings(tasks);
  }
});
await check("T3.4 无挂起（未终态 INVALID_STATE / 已终态 TERMINAL）、handoffId 错配 CONFLICT、未接入 hub CONFLICT；均零副作用", async () => {
  // (a) 未终态、无挂起
  {
    const { tasks, taskId, handoffId } = await linkedBox();
    const n = tasks.events.length;
    const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "continue" });
    assertDenied(tasks.events.slice(n), res, "INVALID_STATE", "steer", "owner-1");
    assert.strictEqual(res.reason, "当前没有等待主代理裁决的挂起交接（需先由超时挂起登记）");
    assert.strictEqual(res.directionVersion, 1);
    assert.strictEqual(tasks.reg.get(taskId).directionVersion, 1);
    assert.strictEqual(tasks.sent.length, 0);
    assertValidTaskEvents(tasks.events);
    assertNoTaskWarnings(tasks);
  }
  // (b) 已按 timeout 结算但从未登记挂起
  {
    const { tasks, taskId, handoffId } = await linkedBox();
    assert.strictEqual(await tasks.reg.settleTask(taskId, { state: "timeout", stopReason: "timeout", reason: "超时" }), true);
    const n = tasks.events.length;
    const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "continue" });
    assertDenied(tasks.events.slice(n), res, "TERMINAL", "steer", "owner-1");
    assert.strictEqual(res.reason, "任务已终态（timeout），没有等待裁决的挂起交接，不回滚已结算结果");
    assert.strictEqual(tasks.reg.get(taskId).terminalState, "timeout");
    assert.strictEqual(tasks.reg.get(taskId).directionVersion, 1);
    assertValidTaskEvents(tasks.events);
    assertNoTaskWarnings(tasks);
  }
  // (c) handoffId 与当前挂起不一致
  {
    const { hubBox, tasks, taskId, handoffId } = await linkedBox();
    const wrongId = handoffId + "-other";
    await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId: wrongId });
    const n = tasks.events.length;
    const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "continue" });
    assertDenied(tasks.events.slice(n), res, "CONFLICT", "steer", "owner-1");
    assert.strictEqual(res.reason, "裁决 handoffId 与任务当前挂起的交接不一致（当前 handoffId=" + wrongId + "）");
    assert.strictEqual(hubBox.hub.getRecord(handoffId).verdict, undefined);
    assert.strictEqual(tasks.reg.getHandoffWait(taskId).handoffId, wrongId);
    assert.strictEqual(tasks.reg.getHandoffWait(taskId).verdict, undefined);
    assert.strictEqual(tasks.reg.get(taskId).directionVersion, 1);
    assert.strictEqual(tasks.sent.length, 0);
    assertValidTaskEvents(tasks.events);
    assertNoTaskWarnings(tasks);
  }
  // (d) 未接入交接协调器 → CONFLICT，不冒充认领（guide/stop 同拒）
  {
    const tasks = makeTasks(undefined);
    const taskId = await tasks.newTask();
    await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId: "handoff-x" });
    const n0 = tasks.events.length;
    const guideReq: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId: "handoff-x", verdict: "guide", verdictText: "指个方向" });
    assertDenied(tasks.events.slice(n0), guideReq, "CONFLICT", "steer", "owner-1");
    assert.strictEqual(guideReq.reason, "未接入交接协调器（" + COHUB_BACKGROUND_HANDOFF_SERVICE + "），无法认领主代理裁决");
    const n1 = tasks.events.length;
    const stopReq: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId: "handoff-x", verdict: "stop" });
    assertDenied(tasks.events.slice(n1), stopReq, "CONFLICT", "steer", "owner-1");
    assert.strictEqual(stopReq.reason, "未接入交接协调器（" + COHUB_BACKGROUND_HANDOFF_SERVICE + "），无法认领主代理裁决");
    assert.strictEqual(tasks.reg.getHandoffWait(taskId).verdict, undefined);
    assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "suspended");
    assert.strictEqual(tasks.reg.get(taskId).directionVersion, 1);
    assert.strictEqual(tasks.reg.get(taskId).state, "running");
    assert.strictEqual(tasks.sent.length, 0);
    assertValidTaskEvents(tasks.events);
    assertNoTaskWarnings(tasks);
  }
});

// ── T4 continue / redirect / guide：首合法裁决生效、重放、冲突、脱敏截断 ──

group("T4 非 stop 裁决（continue / redirect / guide）：认领即生效 → resuming；同内容重放原回执；异内容冲突");
await check("T4.1 continue/redirect/guide：action 仍为 steer、resuming、state 与 directionVersion 不变、零投递；hub 字段与事件一致", async () => {
  const variants: Array<{ verdict: string; text?: string; expectedText?: string }> = [
    { verdict: "continue" },
    { verdict: "redirect", text: "  改做新目标 B  ", expectedText: "改做新目标 B" },
    { verdict: "guide", text: "先补测试", expectedText: "先补测试" },
  ];
  for (const v of variants) {
    const { hubBox, tasks, taskId, handoffId } = await linkedBox();
    await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId, partialSummary: "部分现场 A" });
    const updatedBefore = tasks.reg.get(taskId).updatedAt;
    now += 7;
    const at = now;
    const hubEventsBefore = hubBox.events.length;
    const bgBefore = tasks.events.length;
    const res: any = await tasks.reg.steer({
      taskId, actorSessionId: "owner-1", message: "（裁决不是普通消息，不应投递）", handoffId, verdict: v.verdict,
      ...(v.text === undefined ? {} : { verdictText: v.text }),
    });
    assert.strictEqual(res.ok, true, v.verdict + " 应认领成功：" + (res.reason ?? ""));
    assert.strictEqual(res.action, "steer", "动作仍是 steer");
    assert.strictEqual(res.taskId, taskId);
    assert.strictEqual(res.handoffId, handoffId);
    assert.ok(typeof res.controlId === "string" && res.controlId.length > 0);
    assert.strictEqual(res.verdict, v.verdict);
    assert.strictEqual(res.verdictStatus, "claimed");
    assert.strictEqual(res.handoffStage, "resuming");
    assert.strictEqual(res.state, "running");
    assert.strictEqual(res.directionVersion, 1, "裁决不推进方向版本");
    assert.strictEqual(res.verdictText, v.expectedText, "verdictText 归一（trim）");
    if (v.verdict === "continue") assert.strictEqual("verdictText" in res, false, "continue 回执不带 verdictText");
    assert.strictEqual(tasks.sent.length, 0, "裁决不是普通消息，不得走 dispatchSend");
    // 公开快照：任务状态仍 running（裁决只改私有挂起阶段，不改任务 state/updatedAt/directionVersion）
    const snap: any = tasks.reg.get(taskId);
    assert.strictEqual(snap.state, "running");
    assert.strictEqual(snap.terminal, false);
    assert.strictEqual(snap.directionVersion, 1);
    assert.strictEqual(snap.updatedAt, updatedBefore, "裁决不改任务 updatedAt");
    // 挂起视图
    const wait: any = tasks.reg.getHandoffWait(taskId);
    assert.strictEqual(wait.stage, "resuming");
    assert.strictEqual(wait.verdict, v.verdict);
    assert.strictEqual(wait.controlId, res.controlId);
    assert.strictEqual(wait.verdictText, v.expectedText);
    assert.strictEqual(wait.handoffId, handoffId);
    // hub 台账
    const rec: any = hubBox.hub.getRecord(handoffId);
    assert.strictEqual(rec.phase, "resuming", "裁决生效后 hub 台账必须推进到 resuming（否则记录永停 suspended、容量满后拒建）");
    assert.strictEqual(rec.verdict, v.verdict);
    assert.strictEqual(rec.verdictText, v.expectedText);
    assert.strictEqual(rec.verdictAt, at);
    assert.strictEqual(rec.verdictBy, "owner-1");
    assert.strictEqual(rec.verdictControlId, res.controlId);
    assert.strictEqual(rec.verdictReceipt.controlId, res.controlId);
    assert.strictEqual(rec.verdictReceipt.handoffId, handoffId);
    assert.strictEqual(rec.verdictReceipt.ownerSessionId, "owner-1");
    assert.strictEqual(rec.verdictReceipt.taskId, taskId);
    assert.strictEqual(rec.verdictReceipt.verdict, v.verdict);
    assert.strictEqual(rec.verdictReceipt.claimedAt, at);
    assert.strictEqual(rec.verdictReceipt.verdictText, v.expectedText);
    // hub 恰发一条 handoff/verdict，随后 resumeHandoff 恰发一条 handoff/resumed（台账推进到 resuming）
    const newHub: any[] = hubBox.events.slice(hubEventsBefore);
    assert.strictEqual(newHub.length, 2, "hub 事件应为 handoff/verdict + handoff/resumed，实际 " + JSON.stringify(newHub.map((e) => e.type)));
    assert.strictEqual(newHub[0].type, "handoff/verdict");
    assert.strictEqual(newHub[0].handoffId, handoffId);
    assert.strictEqual(newHub[0].at, at);
    assert.strictEqual(newHub[0].note, v.verdict);
    assert.strictEqual(newHub[0].record.verdict, v.verdict);
    assert.strictEqual(newHub[1].type, "handoff/resumed");
    assert.strictEqual(newHub[1].handoffId, handoffId);
    assert.strictEqual(newHub[1].record.phase, "resuming");
    // 任务层控制事件：accepted → applied，同 controlId、同方向版本
    const list = assertAppliedControl(tasks.events.slice(bgBefore), res, "owner-1");
    assert.strictEqual(list[0].directionVersion, 1);
    assert.strictEqual(list[1].directionVersion, 1);
    assert.strictEqual(list[0].type, "background/control");
    // background/* 事件不带任何私有挂起字段
    const bgDump = JSON.stringify(tasks.events.slice(bgBefore));
    for (const key of ["handoffWait", "handoffStage", "handoffPartialRef", "partialSummary", "verdictReceipt", "takeover", "verdictControlId", "verdictText", "verdict"]) {
      assert.strictEqual(bgDump.includes(key), false, "background/* 事件不得携带私有字段 " + key);
    }
    assertValidTaskEvents(tasks.events);
    assertNoTaskWarnings(tasks);
  }
});
await check("T4.2 同内容重放 → 原回执（controlId 原值），零新事件、零新认领；异内容 → CONFLICT「首合法裁决已生效…不得改写」无副作用", async () => {
  const { hubBox, tasks, taskId, handoffId } = await linkedBox();
  await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId });
  const first: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "guide", verdictText: "先补测试" });
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.verdictStatus, "claimed");
  assert.strictEqual(first.handoffStage, "resuming");
  const firstControl = first.controlId;
  const recAtClaim = JSON.stringify(hubBox.hub.getRecord(handoffId));
  const bgN = tasks.events.length;
  const hubN = hubBox.events.length;
  now += 5;
  const replay: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "重放", handoffId, verdict: "guide", verdictText: "先补测试" });
  assert.deepStrictEqual({ ...replay }, { ...first }, "同内容重放应回原回执（同一 controlId、同一 verdictStatus）");
  assert.strictEqual(replay.controlId, firstControl);
  assert.strictEqual(tasks.events.length, bgN, "重放零新 background 事件");
  assert.strictEqual(hubBox.events.length, hubN, "重放零新 hub 事件");
  assert.strictEqual(JSON.stringify(hubBox.hub.getRecord(handoffId)), recAtClaim, "任务层重放不改 hub 台账");
  // 同步对照：hub 自身对同内容重试返回 replayed + 原回执（controlId/claimedAt 不变）
  const hubReplay: any = hubBox.hub.claimVerdict({ handoffId, ownerSessionId: "owner-1", taskId, runId: "run-1", verdict: "guide", verdictText: "先补测试", controlId: "bgc-other", now: now + 1 });
  assert.strictEqual(hubReplay.ok, true);
  assert.strictEqual(hubReplay.status, "replayed");
  assert.strictEqual(hubReplay.receipt.controlId, firstControl);
  assert.strictEqual(hubReplay.receipt.claimedAt, hubBox.hub.getRecord(handoffId).verdictAt);
  assert.strictEqual(hubBox.events.length, hubN, "hub 重放同样零新事件");
  // 异内容（不同 verdict / 同 verdict 不同文本）→ CONFLICT，零副作用
  for (const v of [{ verdict: "redirect", verdictText: "改做别的" }, { verdict: "guide", verdictText: "先补测试，再改" }]) {
    const n = tasks.events.length;
    const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, ...v });
    assertDenied(tasks.events.slice(n), res, "CONFLICT", "steer", "owner-1");
    assert.strictEqual(res.reason, "首合法裁决已生效（verdict=guide），不得改写为 " + v.verdict);
    assert.strictEqual(res.directionVersion, 1);
    assert.strictEqual(res.state, "running");
  }
  assert.strictEqual(tasks.sent.length, 0);
  const rec: any = hubBox.hub.getRecord(handoffId);
  assert.strictEqual(rec.verdict, "guide");
  assert.strictEqual(rec.verdictText, "先补测试");
  assert.strictEqual(rec.verdictControlId, firstControl);
  assert.strictEqual(rec.phase, "resuming");
  assert.strictEqual(rec.verdictAt, hubReplay.receipt.claimedAt);
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).verdict, "guide");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).verdictText, "先补测试");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "resuming");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).controlId, firstControl);
  assert.strictEqual(tasks.reg.get(taskId).directionVersion, 1);
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});
await check("T4.3 guide 文本超长 → 回执 / 挂起视图 / hub 台账一致截断到 HANDOFF_VERDICT_TEXT_MAX_CHARS 内；任务回执不含 hub 内部字段", async () => {
  const { hubBox, tasks, taskId, handoffId } = await linkedBox();
  await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId });
  const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "guide", verdictText: "长".repeat(5000) });
  assert.strictEqual(res.ok, true);
  assert.ok(typeof res.verdictText === "string" && res.verdictText.length > 0 && res.verdictText.length <= HANDOFF_VERDICT_TEXT_MAX_CHARS, "回执 verdictText 应被截断到 2000 字符内，实际 " + (res.verdictText ?? "").length);
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).verdictText, res.verdictText);
  assert.strictEqual(hubBox.hub.getRecord(handoffId).verdictText, res.verdictText);
  assert.strictEqual(hubBox.hub.getRecord(handoffId).verdictReceipt.verdictText, res.verdictText);
  for (const key of ["receipt", "verdictReceipt", "record", "takeover", "handoffWait"]) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(res, key), false, "任务控制回执不应暴露 hub 内部字段 " + key);
  }
  assertValidTaskEvents(tasks.events);
});

// ── 兜底回收假调度器（绝不真计时）：记录每次排程，测试手动触发并推进假时钟 ──
interface ReclaimJob { readonly callback: () => void; readonly delayMs: number; cancelled: boolean; done: boolean; }
function makeReclaimScheduler(): {
  readonly jobs: ReclaimJob[];
  readonly scheduler: (callback: () => void, delayMs: number) => { cancel(): void };
  pending(): ReclaimJob[];
  runNext(): Promise<boolean>;
} {
  const jobs: ReclaimJob[] = [];
  const pending = (): ReclaimJob[] => jobs.filter((job) => !job.cancelled && !job.done);
  return {
    jobs,
    scheduler: (callback, delayMs) => {
      const job: ReclaimJob = { callback, delayMs, cancelled: false, done: false };
      jobs.push(job);
      return { cancel: () => { job.cancelled = true; } };
    },
    pending,
    async runNext(): Promise<boolean> {
      const job = pending()[0];
      if (job === undefined) return false;
      job.done = true;
      job.callback();
      for (let i = 0; i < 30; i += 1) await Promise.resolve();
      return true;
    },
  };
}

// ── T5 stop：closeHandoff({force:true}) 与再次加锁结算；未确认停时停在 closing ──

group("T5 stop：认领后走既有 closeHandoff(force) 再次加锁结算；未确认停在 closing，不冒充已停");
await check("T5.1 stop 成功：close 端口收到强制收口（basis=forced、reason=主代理裁决停止）→ closed；回执 verdict=stop/claimed/closed；重放不重复调 close", async () => {
  const { hubBox, tasks, taskId, handoffId } = await linkedBox();
  await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId });
  const bgN = tasks.events.length;
  const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "停", handoffId, verdict: "stop" });
  assert.strictEqual(res.ok, true, "stop 应成功：" + (res.reason ?? ""));
  assert.strictEqual(res.action, "steer");
  assert.strictEqual(res.taskId, taskId);
  assert.strictEqual(res.handoffId, handoffId);
  assert.strictEqual(res.verdict, "stop");
  assert.strictEqual(res.verdictStatus, "claimed");
  assert.strictEqual(res.handoffStage, "closed");
  assert.strictEqual(res.state, "running", "任务层终态仍由 settleTask 原路径确认，裁决不越权写终态");
  assert.strictEqual(res.directionVersion, 1);
  assert.strictEqual("verdictText" in res, false);
  assert.strictEqual(tasks.sent.length, 0, "裁决 stop 不得走普通 steer 投递");
  assert.strictEqual(hubBox.calls.close.length, 1, "应经 hub.closeHandoff 收口一次");
  const call: any = hubBox.calls.close[0];
  assert.strictEqual(call.handoffId, handoffId);
  assert.strictEqual(call.childSessionId, "child-1");
  assert.strictEqual(call.ownerSessionId, "owner-1");
  assert.strictEqual(call.reason, "主代理裁决停止");
  assert.strictEqual(call.basis, "forced");
  const rec: any = hubBox.hub.getRecord(handoffId);
  assert.strictEqual(rec.phase, "closed");
  assert.strictEqual(rec.closedBy, "forced");
  assert.strictEqual(rec.stopConfirmed, true);
  assert.strictEqual(rec.closeReason, "主代理裁决停止");
  assert.strictEqual(rec.verdict, "stop");
  assert.strictEqual(rec.verdictBy, "owner-1");
  assert.ok(typeof rec.closedAt === "number");
  const wait: any = tasks.reg.getHandoffWait(taskId);
  assert.strictEqual(wait.stage, "closed");
  assert.strictEqual(wait.verdict, "stop");
  assert.strictEqual(wait.controlId, res.controlId);
  const snap: any = tasks.reg.get(taskId);
  assert.strictEqual(snap.state, "running");
  assert.strictEqual(snap.terminal, false);
  assert.strictEqual(snap.directionVersion, 1);
  const list = assertAppliedControl(tasks.events.slice(bgN), res, "owner-1");
  assert.strictEqual(list[0].directionVersion, 1);
  assert.strictEqual(list[1].directionVersion, 1);
  // 重放：原回执，不再调 close 端口、零新事件、零投递
  const hubN = hubBox.events.length;
  const bgN2 = tasks.events.length;
  const replay: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "stop" });
  assert.deepStrictEqual({ ...replay }, { ...res }, "同内容重放应回原成功回执");
  assert.strictEqual(replay.controlId, res.controlId);
  assert.strictEqual(hubBox.calls.close.length, 1, "已 closed 的重放不得再次调用 close 端口");
  assert.strictEqual(tasks.events.length, bgN2, "重放零新 background 事件");
  assert.strictEqual(hubBox.events.length, hubN, "重放零新 hub 事件");
  assert.strictEqual(tasks.sent.length, 0);
  // 收口后的任务按原路径结算：wait 保持 closed，供后续核对
  assert.strictEqual(await tasks.reg.settleTask(taskId, { state: "cancelled", reason: "stop 后作业确认取消", stopReason: "verdict-stop" }), true);
  assert.strictEqual(tasks.reg.get(taskId).terminalState, "cancelled");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "closed");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).verdict, "stop");
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});
await check("T5.2 stop 未被确认：停在 closing，不冒充已停（ok=false CONFLICT、closing、hub 停 closing、stopConfirmed=false、任务仍 running）；重试仍不冒充", async () => {
  const { hubBox, tasks, taskId, handoffId } = await linkedBox({ closeFails: true });
  await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId, partialSummary: "有界现场保留" });
  const bgN = tasks.events.length;
  const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "stop" });
  assertDenied(tasks.events.slice(bgN), res, "CONFLICT", "steer", "owner-1");
  assert.strictEqual(res.verdict, "stop");
  assert.strictEqual(res.verdictStatus, "claimed", "stop 已被认领（首裁已生效）");
  assert.strictEqual(res.handoffStage, "closing");
  assert.strictEqual(res.handoffId, handoffId);
  assert.strictEqual(res.state, "running", "任务层未被判已停");
  assert.strictEqual(res.directionVersion, 1);
  assert.strictEqual(res.reason, "主代理裁决 stop 已认领，但停止未确认（待核实）：close-failed；不冒充已停，有界现场保留");
  assert.strictEqual("verdictText" in res, false);
  assert.strictEqual(tasks.sent.length, 0);
  assert.strictEqual(hubBox.calls.close.length, 1);
  assert.strictEqual(hubBox.calls.close[0].basis, "forced");
  assert.strictEqual(hubBox.calls.close[0].reason, "主代理裁决停止");
  const rec: any = hubBox.hub.getRecord(handoffId);
  assert.strictEqual(rec.phase, "closing");
  assert.strictEqual(rec.stopConfirmed, false);
  assert.strictEqual(rec.closedBy, "forced");
  assert.strictEqual(rec.closedAt, undefined);
  assert.strictEqual(rec.verdict, "stop");
  assert.strictEqual(rec.verdictBy, "owner-1");
  assert.ok(typeof rec.closeError === "string" && rec.closeError.length > 0);
  const wait: any = tasks.reg.getHandoffWait(taskId);
  assert.strictEqual(wait.stage, "closing");
  assert.strictEqual(wait.verdict, "stop");
  assert.strictEqual(wait.controlId, res.controlId);
  assert.strictEqual(wait.partialSummary, "有界现场保留", "未确认停时保留有界现场");
  const snap: any = tasks.reg.get(taskId);
  assert.strictEqual(snap.state, "running");
  assert.strictEqual(snap.terminal, false);
  assert.strictEqual(snap.directionVersion, 1);
  // 同内容重试（未确认 → 再次向 hub 核实停止）：closeFails 恒败 → 仍 closing、仍 CONFLICT、仍不冒充已停；不再发新控制事件
  const bgN2 = tasks.events.length;
  const hubN = hubBox.events.length;
  const retry: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "stop" });
  assert.strictEqual(retry.ok, false);
  assert.strictEqual(retry.code, "CONFLICT");
  assert.strictEqual(retry.action, "steer");
  assert.strictEqual(retry.handoffStage, "closing");
  assert.strictEqual(retry.verdictStatus, "replayed", "重试回执标记 replayed（不是重新认领）");
  assert.strictEqual(retry.controlId, res.controlId);
  assert.strictEqual(retry.reason, res.reason);
  assert.strictEqual(retry.state, "running");
  assert.strictEqual(hubBox.calls.close.length, 2, "同内容重试应再次向 hub 核实停止");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "closing");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).stopConfirmed, false);
  assert.strictEqual(tasks.events.length, bgN2, "重试核实不追加控制事件（首发 accepted→rejected 保持唯一）");
  assert.strictEqual(hubBox.events.length, hubN, "已 closing 的重试不重复发 closing 事件");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "closing");
  // 异内容（改成 continue）在 stop 已认领但未确认时同样不可改写
  const n3 = tasks.events.length;
  const rewrite: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "continue" });
  assertDenied(tasks.events.slice(n3), rewrite, "CONFLICT", "steer", "owner-1");
  assert.strictEqual(rewrite.reason, "首合法裁决已生效（verdict=stop），不得改写为 continue");
  assert.strictEqual(rewrite.handoffStage, undefined);
  assert.strictEqual(hubBox.calls.close.length, 2);
  assert.strictEqual(hubBox.hub.getRecord(handoffId).verdict, "stop");
  assert.strictEqual(tasks.reg.get(taskId).state, "running");
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});
await check("T5.3 stop 首败停 closing；同内容重试核实成功 → closed（verdictStatus=replayed、不重复发控制事件）；其后重放零副作用", async () => {
  const { hubBox, tasks, taskId, handoffId } = await linkedBox({ closeFailsOnce: true });
  await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId });
  const first: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "stop" });
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.code, "CONFLICT");
  assert.strictEqual(first.handoffStage, "closing");
  assert.strictEqual(first.verdictStatus, "claimed");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "closing");
  assert.strictEqual(hubBox.calls.close.length, 1);
  // 未确认前普通 steer 仍被拒（旧轮不重开），且不投递
  const nMid = tasks.events.length;
  const mid: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "旧轮消息" });
  assertDenied(tasks.events.slice(nMid), mid, "TERMINAL", "steer", "owner-1");
  assert.strictEqual(mid.reason, "交接已进入裁决收口（handoffId=" + handoffId + "，verdict=stop，stage=closing）；旧轮不再接受普通 steer");
  assert.strictEqual(tasks.sent.length, 0);
  // 同内容重试核实停止
  const bgAfterMid = tasks.events.length;
  const second: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "stop" });
  assert.strictEqual(second.ok, true, "第二次核实应成功：" + (second.reason ?? ""));
  assert.strictEqual(second.action, "steer");
  assert.strictEqual(second.taskId, taskId);
  assert.strictEqual(second.verdict, "stop");
  assert.strictEqual(second.verdictStatus, "replayed");
  assert.strictEqual(second.handoffStage, "closed");
  assert.strictEqual(second.controlId, first.controlId);
  assert.strictEqual(second.handoffId, handoffId);
  assert.strictEqual(second.state, "running");
  assert.strictEqual(second.directionVersion, 1);
  assert.strictEqual("verdictText" in second, false);
  assert.strictEqual(hubBox.calls.close.length, 2, "第二次应再次调 close 端口核实");
  assert.strictEqual(hubBox.calls.close[1].basis, "forced");
  const rec: any = hubBox.hub.getRecord(handoffId);
  assert.strictEqual(rec.phase, "closed");
  assert.strictEqual(rec.stopConfirmed, true);
  assert.strictEqual(rec.closedBy, "forced");
  assert.strictEqual(rec.verdict, "stop");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "closed");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).verdict, "stop");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).controlId, first.controlId);
  assert.strictEqual(tasks.events.length, bgAfterMid, "重试核实成功不再追加控制事件（首请求的 accepted→rejected 为唯一）");
  // 第三次同内容 → 直接回已存成功回执，不再调用 close 端口
  const third: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "stop" });
  assert.deepStrictEqual({ ...third }, { ...second }, "已 closed 后重放应回存下的成功回执");
  assert.strictEqual(hubBox.calls.close.length, 2);
  assert.strictEqual(tasks.events.length, bgAfterMid);
  assert.strictEqual(tasks.sent.length, 0);
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});

// ── T5-R 兜底回收（P5-a closing / P5-b resuming；假时钟调度器，不真计时） ──

group("T5-R 裁决已认领但后续动作失败：兜底回收可重试、可被到期收口（假时钟，不真 sleep）");

await check("T5-R1 P5-a：stop 已认领但 close 失败 → 停在 closing 且已排兜底重试；重试成功 → closed 并 park、重放零新事件、TTL 到期释放挂起 run 恰一次", async () => {
  const rc = makeReclaimScheduler();
  const { hubBox, tasks, taskId, handoffId } = await linkedBox({ closeFailsTimes: 1 }, { handoffReclaimScheduler: rc.scheduler });
  const expiresAt = hubBox.hub.getRecord(handoffId).expiresAt;
  let released = 0;
  registerSuspendedRunRelease(handoffId, () => { released += 1; });
  const sus: any = await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId, expiresAt, partialSummary: "有界现场-兜底重试" });
  assert.strictEqual(sus.ok, true);
  const first: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "stop" });
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.code, "CONFLICT");
  assert.strictEqual(first.handoffStage, "closing");
  assert.strictEqual(hubBox.calls.close.length, 1);
  const bgAfterFirst = tasks.events.length;
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "closing", "未确认停止仍停在 closing");
  assert.strictEqual(tasks.reg.get(taskId).reusable, undefined, "未确认停止不得 park");
  assert.strictEqual(released, 0, "未确认停止前不得释放挂起 run");
  // 主代理不重试：兜底已排程（首次退避 1000ms）
  assert.strictEqual(rc.pending().length, 1, "close 失败后必须排兜底回收（不能只靠主代理重试）");
  assert.strictEqual(rc.pending()[0].delayMs, 1000);
  // 到期前：执行兜底重试 → close 端口第二次成功
  assert.strictEqual(await rc.runNext(), true);
  assert.strictEqual(hubBox.calls.close.length, 2, "兜底重试应再次调 close 端口");
  assert.strictEqual(hubBox.calls.close[1].basis, "forced");
  assert.strictEqual(hubBox.calls.close[1].reason, "主代理裁决停止");
  const rec: any = hubBox.hub.getRecord(handoffId);
  assert.strictEqual(rec.phase, "closed");
  assert.strictEqual(rec.stopConfirmed, true);
  assert.strictEqual(rec.closedBy, "forced");
  const wait: any = tasks.reg.getHandoffWait(taskId);
  assert.strictEqual(wait.stage, "closed");
  assert.strictEqual(wait.verdict, "stop");
  assert.strictEqual(wait.partialSummary, "有界现场-兜底重试", "有界现场保留");
  const reusable: any = tasks.reg.get(taskId).reusable;
  assert.ok(reusable, "兜底确认停止后应保留可复用窗口");
  assert.strictEqual(reusable.available, true);
  assert.strictEqual(reusable.handoffId, handoffId);
  assert.strictEqual(reusable.childSessionId, "child-1");
  assert.strictEqual(reusable.parkedAt, now);
  assert.strictEqual(reusable.expiresAt, now + 600_000);
  assert.strictEqual(released, 0, "兜底收口成功只 park，不立即 dispose 挂起 run");
  assert.strictEqual(tasks.events.length, bgAfterFirst, "兜底自愈不追加 background 控制事件（首发 accepted→rejected 保持唯一）");
  assert.strictEqual(rc.pending().length, 1, "收口后取消兜底重试，仅保留 park TTL 定时器");
  assert.strictEqual(rc.pending()[0].delayMs, 600_000);
  // 同内容重放：回成功回执（不再调 close 端口、零新事件）
  const bgN2 = tasks.events.length;
  const replay: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "stop" });
  assert.strictEqual(replay.ok, true, "兜底收口后同内容重放应回成功：" + (replay.reason ?? ""));
  assert.strictEqual(replay.handoffStage, "closed");
  assert.strictEqual(replay.verdict, "stop");
  assert.strictEqual(replay.verdictStatus, "claimed");
  assert.strictEqual(replay.controlId, first.controlId);
  assert.strictEqual(hubBox.calls.close.length, 2, "已 closed 的重放不得再调 close 端口");
  assert.strictEqual(tasks.events.length, bgN2, "重放零新 background 事件");
  assert.strictEqual(released, 0, "重放不得释放已 park 的现场");
  assert.deepStrictEqual(tasks.reg.get(taskId).reusable, reusable, "重放不重建或延长可复用窗口");
  releaseSuspendedRun(handoffId, "duplicate");
  assert.strictEqual(released, 0, "句柄已转交 park，旧释放路径不得提前 dispose");
  assert.strictEqual(rc.pending().length, 1, "重放不得增排 park 定时器");
  now = reusable.expiresAt - 1;
  assert.strictEqual(tasks.reg.get(taskId).reusable.available, true, "TTL 截止前仍可复用");
  assert.strictEqual(released, 0);
  now = reusable.expiresAt;
  assert.strictEqual(tasks.reg.get(taskId).reusable.available, false, "TTL 截止时不再可复用");
  assert.strictEqual(released, 0, "只读快照不触发释放");
  const ttlJob = rc.pending()[0];
  assert.strictEqual(await rc.runNext(), true);
  assert.strictEqual(tasks.reg.get(taskId).reusable.releasedReason, "ttl-expired");
  assert.strictEqual(released, 1, "TTL 到期释放挂起 run 恰一次");
  ttlJob.callback();
  releaseSuspendedRun(handoffId, "duplicate-after-ttl");
  tasks.reg.dispose();
  tasks.reg.dispose();
  assert.strictEqual(released, 1, "重复 TTL 回调、旧释放路径及 dispose 均不得二次释放");
  assert.strictEqual(hubBox.calls.close.length, 2, "TTL 释放不得再次调用 close 端口");
  assert.strictEqual(tasks.events.length, bgN2, "TTL 与 dispose 不追加控制事件");
  assert.strictEqual(rc.pending().length, 0);
  assert.strictEqual(await rc.runNext(), false);
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});

await check("T5-R2 P5-a：close 持续失败 → 兜底指数退避重试；到 expiresAt（二次上限）仍未成功 → 按原 timeout 收口：清任务侧等待、释放挂起 run 恰一次、hub 保留有界现场，不再排定时器", async () => {
  const rc = makeReclaimScheduler();
  const { hubBox, tasks, taskId, handoffId } = await linkedBox({ closeFails: true }, { handoffReclaimScheduler: rc.scheduler });
  const expiresAt = hubBox.hub.getRecord(handoffId).expiresAt;
  let released = 0;
  registerSuspendedRunRelease(handoffId, () => { released += 1; });
  assert.strictEqual((await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId, expiresAt, partialSummary: "有界现场-到期收口" })).ok, true);
  const first: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "stop" });
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.handoffStage, "closing");
  const bgAfterFirst = tasks.events.length;
  assert.strictEqual(rc.pending().length, 1);
  assert.strictEqual(rc.pending()[0].delayMs, 1000);
  assert.strictEqual(await rc.runNext(), true);
  assert.strictEqual(hubBox.calls.close.length, 2, "第一次兜底重试已调 close");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "closing", "仍失败：不冒充已停");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "closing");
  assert.strictEqual(released, 0, "未到期的重试失败不得释放挂起 run");
  assert.strictEqual(rc.pending().length, 1, "仍失败：退避后继续排程");
  assert.strictEqual(rc.pending()[0].delayMs, 2000, "退避延迟递增");
  assert.ok(now < expiresAt, "此刻仍在二次上限之内");
  // 推进假时钟到绝对截止：下一轮触发到期收口
  now = expiresAt;
  assert.strictEqual(await rc.runNext(), true);
  assert.strictEqual(hubBox.calls.close.length, 3, "到期收口再尝试一次 force close");
  // 记录已停在 closing 时 closeHandoff 会沿用已固化的 closeReason 调 closePort（到期收口仍走 force）。
  assert.strictEqual(hubBox.calls.close[2].basis, "forced");
  assert.strictEqual(hubBox.calls.close[2].reason, "主代理裁决停止");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId), undefined, "到期收口后任务侧挂起等待清理，不永久占住");
  assert.strictEqual(released, 1, "到期收口释放挂起 run 恰一次");
  assert.strictEqual(tasks.reg.get(taskId).state, "running");
  const rec: any = hubBox.hub.getRecord(handoffId);
  assert.strictEqual(rec.phase, "closing", "close 端口仍失败：不冒充已停（记录停 closing）");
  assert.strictEqual(rec.stopConfirmed, false);
  assert.ok(typeof rec.partialSummary === "string" && rec.partialSummary.length > 0, "hub 保留有界现场");
  assert.strictEqual(rc.pending().length, 0, "到期后不再排定时器");
  assert.strictEqual(await rc.runNext(), false);
  assert.strictEqual(tasks.events.length, bgAfterFirst, "兜底与到期收口不追加控制事件");
  assert.strictEqual(released, 1);
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});

await check("T5-R3 P5-b：verdict 已写入但 resumeHandoff 失败 → 仍 suspended+verdict；兜底重试 resume 成功后任务侧推进 resuming、台账 resuming（零新控制事件）", async () => {
  const rc = makeReclaimScheduler();
  const hubBox = makeHub();
  let resumeFails = true;
  const hubProxy: any = {
    ...hubBox.hub,
    resumeHandoff: (id: string) => (resumeFails ? { ok: false, reason: "invalid-phase" } : hubBox.hub.resumeHandoff(id)),
  };
  const tasks = makeTasks(hubProxy, { handoffReclaimScheduler: rc.scheduler });
  const taskId = await tasks.newTask();
  const req: any = await hubBox.hub.requestHandoff({ taskId, ownerSessionId: "owner-1", childSessionId: "child-1", runId: "run-1", reason: "timeout", readScene: false });
  assert.strictEqual(req.ok, true);
  const handoffId: string = req.handoffId;
  assert.strictEqual((await hubBox.hub.suspendHandoff(handoffId)).ok, true);
  const expiresAt = hubBox.hub.getRecord(handoffId).expiresAt;
  assert.strictEqual((await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId, expiresAt, partialSummary: "有界现场-续跑失败" })).ok, true);
  const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "continue" });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.code, "CONFLICT");
  const bgAfterFirst = tasks.events.length;
  assert.strictEqual(res.reason, "裁决已认领，但交接台账未能进入 resuming（invalid-phase）；不冒充可续跑");
  assert.strictEqual(res.verdict, "continue");
  assert.strictEqual(res.verdictStatus, "claimed");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "suspended", "台账仍 suspended");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).verdict, "continue", "verdict 已写入");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "suspended");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).verdict, "continue");
  assert.strictEqual(rc.pending().length, 1, "resume 失败必须排兜底回收");
  assert.strictEqual(rc.pending()[0].delayMs, 1000);
  assert.ok(now < expiresAt);
  // 仍失败一次：退避再排，仍不冒充 resuming
  assert.strictEqual(await rc.runNext(), true);
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "suspended");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "suspended");
  assert.strictEqual(rc.pending().length, 1);
  assert.strictEqual(rc.pending()[0].delayMs, 2000);
  // 恢复 resume：兜底成功 → resuming
  resumeFails = false;
  assert.strictEqual(await rc.runNext(), true);
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "resuming", "兜底重试 resume 成功推进台账");
  const wait: any = tasks.reg.getHandoffWait(taskId);
  assert.strictEqual(wait.stage, "resuming");
  assert.strictEqual(wait.verdict, "continue");
  assert.strictEqual(wait.partialSummary, "有界现场-续跑失败");
  assert.strictEqual(tasks.events.length, bgAfterFirst, "兜底自愈零新控制事件（首发 accepted→rejected 保持唯一）");
  assert.strictEqual(rc.pending().length, 0, "成功后不再排定时器");
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});

await check("T5-R4 P5-b：verdict 已写入但 resume 持续失败 → 到 expiresAt 由兜底按原 timeout 收口：force close 台账 → closed、清任务侧等待、释放挂起 run 恰一次", async () => {
  const rc = makeReclaimScheduler();
  const hubBox = makeHub();
  const hubProxy: any = { ...hubBox.hub, resumeHandoff: () => ({ ok: false, reason: "invalid-phase" }) };
  const tasks = makeTasks(hubProxy, { handoffReclaimScheduler: rc.scheduler });
  const taskId = await tasks.newTask();
  const req: any = await hubBox.hub.requestHandoff({ taskId, ownerSessionId: "owner-1", childSessionId: "child-1", runId: "run-1", reason: "timeout", readScene: false });
  assert.strictEqual(req.ok, true);
  const handoffId: string = req.handoffId;
  assert.strictEqual((await hubBox.hub.suspendHandoff(handoffId)).ok, true);
  const expiresAt = hubBox.hub.getRecord(handoffId).expiresAt;
  let released = 0;
  registerSuspendedRunRelease(handoffId, () => { released += 1; });
  assert.strictEqual((await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId, expiresAt, partialSummary: "有界现场-到期" })).ok, true);
  const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "redirect", verdictText: "改走另一条路" });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.verdict, "redirect");
  assert.strictEqual(res.verdictStatus, "claimed");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "suspended");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).verdict, "redirect");
  assert.strictEqual(rc.pending().length, 1);
  assert.strictEqual(released, 0);
  // 到期：兜底触发到期收口（force close → closed）
  now = expiresAt;
  assert.strictEqual(await rc.runNext(), true);
  assert.strictEqual(hubBox.calls.close.length, 1, "到期收口经 closeHandoff(force) 一次");
  assert.strictEqual(hubBox.calls.close[0].basis, "forced");
  assert.strictEqual(hubBox.calls.close[0].reason, "等待裁决到期（二次上限），按原 timeout 收口；保留有界现场");
  const rec: any = hubBox.hub.getRecord(handoffId);
  assert.strictEqual(rec.phase, "closed", "台账按原 timeout 收口，不再永停 suspended+verdict");
  assert.strictEqual(rec.stopConfirmed, true);
  assert.strictEqual(tasks.reg.getHandoffWait(taskId), undefined, "任务侧挂起等待清理");
  assert.strictEqual(released, 1, "到期收口释放挂起 run 恰一次");
  assert.strictEqual(rc.pending().length, 0, "到期后不再排定时器");
  assert.strictEqual(await rc.runNext(), false);
  releaseSuspendedRun(handoffId, "duplicate");
  assert.strictEqual(released, 1, "释放登记一次性幂等");
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});

// ── T6 到期：按原 timeout 收口、释放资源、保留有界现场 ──

group("T6 到期（默认预算 600000ms）：按原 timeout 收口、释放资源、保留有界现场");
await check("T6.1 到期裁决无副作用（CONFLICT）；任务按原 timeout 结算后不回填旧结果、有界现场保留；settleTask first-wins；purgeTerminal 释放", async () => {
  const start = now;
  const { hubBox, tasks, taskId, handoffId } = await linkedBox();
  assert.strictEqual(DEFAULT_VERDICT_BUDGET_MS, 600_000);
  assert.strictEqual(hubBox.hub.verdictBudgetMs, DEFAULT_VERDICT_BUDGET_MS, "hub 默认裁决预算应为 600000ms");
  assert.strictEqual(hubBox.hub.partialSummaryBytes, HANDOFF_PARTIAL_SUMMARY_BYTES);
  const expiresAt: number = hubBox.hub.getRecord(handoffId).expiresAt;
  assert.strictEqual(expiresAt, start + DEFAULT_VERDICT_BUDGET_MS, "requestHandoff 即定绝对截止（requestedAt + verdictBudgetMs）");
  const sus: any = await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId, runId: "run-1", expiresAt, partialSummary: "有界现场 " + "x".repeat(5000) });
  assert.strictEqual(sus.ok, true);
  assert.strictEqual(sus.wait.expiresAt, expiresAt);
  // 截止前 1ms 仍可认领 → 用独立盒子验证
  {
    const a = await linkedBox();
    const exp: number = a.hubBox.hub.getRecord(a.handoffId).expiresAt;
    await a.tasks.reg.suspendForHandoff({ taskId: a.taskId, actorSessionId: "owner-1", handoffId: a.handoffId, expiresAt: exp });
    now = exp - 1;
    const ok: any = await a.tasks.reg.steer({ taskId: a.taskId, actorSessionId: "owner-1", message: "", handoffId: a.handoffId, verdict: "continue" });
    assert.strictEqual(ok.ok, true, "截止前 1ms 仍可认领：" + (ok.reason ?? ""));
    assert.strictEqual(ok.verdictStatus, "claimed");
    assert.strictEqual(ok.handoffStage, "resuming");
    assert.strictEqual(a.hubBox.hub.getRecord(a.handoffId).verdict, "continue");
    now = start;
  }
  // 到期时刻（now >= expiresAt）：裁决 → CONFLICT，认领被拒、零副作用
  now = expiresAt;
  const recBefore = JSON.stringify(hubBox.hub.getRecord(handoffId));
  const n = tasks.events.length;
  const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "guide", verdictText: "到期后还想指导" });
  assertDenied(tasks.events.slice(n), res, "CONFLICT", "steer", "owner-1");
  assert.strictEqual(res.reason, "等待裁决已到绝对截止时间（expiresAt=" + expiresAt + "），按原 timeout 收口；本次裁决无副作用");
  assert.strictEqual(res.directionVersion, 1);
  assert.strictEqual(res.handoffStage, undefined);
  assert.strictEqual(JSON.stringify(hubBox.hub.getRecord(handoffId)), recBefore, "过期裁决不得改动 hub 台账（无 verdict / receipt）");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).verdict, undefined);
  assert.strictEqual(hubBox.hub.getRecord(handoffId).verdictReceipt, undefined);
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "suspended");
  const wait1: any = tasks.reg.getHandoffWait(taskId);
  assert.strictEqual(wait1.verdict, undefined);
  assert.strictEqual(wait1.stage, "suspended");
  assert.strictEqual(wait1.controlId, undefined);
  assert.strictEqual(tasks.reg.get(taskId).directionVersion, 1);
  assert.strictEqual(tasks.reg.get(taskId).state, "running");
  assert.strictEqual(tasks.sent.length, 0, "过期裁决不得投递任何消息");
  assertValidTaskEvents(tasks.events);
  // 按原 timeout 收口（第一次结算生效）—— 有界现场保留
  assert.strictEqual(await tasks.reg.settleTask(taskId, { state: "timeout", stopReason: "timeout", reason: "等待裁决到期，按原 timeout 收口" }), true);
  const snap: any = tasks.reg.get(taskId);
  assert.strictEqual(snap.state, "timeout");
  assert.strictEqual(snap.terminal, true);
  assert.strictEqual(snap.terminalState, "timeout");
  assert.strictEqual(snap.outcome, "timeout");
  assert.strictEqual(snap.directionVersion, 1);
  assert.strictEqual(await tasks.reg.readResult(taskId, 0, 64), undefined, "超时终态不得回填旧结果");
  const wait2: any = tasks.reg.getHandoffWait(taskId);
  assert.ok(wait2 !== undefined, "终态后仍保留有界现场供后续接手");
  assert.strictEqual(wait2.stage, "suspended");
  assert.strictEqual(wait2.verdict, undefined);
  const bytes = Buffer.byteLength(wait2.partialSummary, "utf8");
  assert.ok(bytes > 0 && bytes <= HANDOFF_PARTIAL_SUMMARY_BYTES, "有界现场字节应 ≤1800，实际 " + bytes);
  assert.strictEqual(wait2.partialSummaryBytes, bytes);
  assert.strictEqual(wait2.expiresAt, expiresAt);
  // 终态后再次裁决仍被拒且零副作用
  const n2 = tasks.events.length;
  const again: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "redirect", verdictText: "到期后改道" });
  assertDenied(tasks.events.slice(n2), again, "CONFLICT", "steer", "owner-1");
  assert.strictEqual(again.reason, res.reason);
  assert.strictEqual(hubBox.hub.getRecord(handoffId).verdict, undefined);
  assert.strictEqual(tasks.reg.get(taskId).terminalState, "timeout");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).verdict, undefined);
  // first-wins：超时终态后 completed 结算无效
  assert.strictEqual(await tasks.reg.settleTask(taskId, { state: "completed", outcome: "completed" }), false, "settleTask 仍 first-wins");
  assert.strictEqual(tasks.reg.get(taskId).terminalState, "timeout");
  assert.strictEqual(await tasks.reg.readResult(taskId, 0, 64), undefined, "first-wins 后仍无旧结果可读");
  // 到期后更晚时刻：裁决仍被拒且不翻案
  now = expiresAt + 1;
  const n3 = tasks.events.length;
  const late: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "continue" });
  assertDenied(tasks.events.slice(n3), late, "CONFLICT", "steer", "owner-1");
  assert.strictEqual(late.reason, res.reason);
  assert.strictEqual(hubBox.hub.getRecord(handoffId).verdict, undefined);
  // 释放会话（purgeTerminal）→ 资源释放：任务记录与挂起点均清掉
  const rel: any = await tasks.reg.releaseSession("owner-1", { purgeTerminal: true });
  assert.deepStrictEqual(rel, [], "已终态任务不再产生 cancel 结果");
  assert.strictEqual(tasks.reg.get(taskId), undefined, "purgeTerminal 后任务记录释放");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId), undefined, "purgeTerminal 后挂起现场释放");
  assert.strictEqual(tasks.reg.stats().active, 0);
  assert.strictEqual(tasks.reg.stats().terminal, 0);
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "suspended", "任务层释放不改动 hub 台账");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).verdict, undefined);
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});

// ── T7 普通 steer 终态语义不变 ──

group("T7 普通 steer（无 handoffId/verdict/verdictText）终态语义不变；裁决后旧轮不再接受普通 steer");
await check("T7.1 无挂起时普通 steer 原语义：ok、directionVersion+1、透出 messageId、投递给子代理会话；accepted→applied", async () => {
  const tasks = makeTasks(undefined);
  const taskId = await tasks.newTask();
  const bgN = tasks.events.length;
  const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "继续按原方向推进" });
  assert.strictEqual(res.ok, true, "普通 steer 应成功：" + (res.reason ?? ""));
  assert.strictEqual(res.action, "steer");
  assert.strictEqual(res.taskId, taskId);
  assert.strictEqual(res.state, "running");
  assert.strictEqual(res.directionVersion, 2, "普通 steer 成功后方向版本 +1");
  assert.strictEqual(res.messageId, "msg-1", "透出 inbox messageId");
  assert.strictEqual(res.verdict, undefined);
  assert.strictEqual("handoffStage" in res, false, "普通 steer 回执不带裁决字段");
  assert.strictEqual(tasks.sent.length, 1);
  assert.strictEqual(tasks.sent[0].sender, "owner-1");
  assert.strictEqual(tasks.sent[0].targetSessionId, "child-1");
  assert.strictEqual(tasks.sent[0].message, "继续按原方向推进");
  assert.deepStrictEqual(tasks.sent[0].content, [{ type: "text", text: "继续按原方向推进" }]);
  assert.strictEqual(typeof tasks.sent[0].signal, "object");
  const list = assertAppliedControl(tasks.events.slice(bgN), res, "owner-1");
  assert.strictEqual(list[0].directionVersion, 1);
  assert.strictEqual(list[1].directionVersion, 2);
  assert.strictEqual(list[1].message, "inbox messageId=msg-1");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId), undefined, "普通 steer 不产生挂起登记");
  assert.strictEqual(tasks.reg.get(taskId).directionVersion, 2);
  assert.strictEqual(tasks.reg.get(taskId).updatedAt, now);
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});
await check("T7.2 在途普通 steer 落定前任务已 timeout 终态 → TERMINAL：消息可能已送达、仅结果作废；不推进方向版本、不回滚终态", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered: () => void = () => {};
  const enteredP = new Promise<void>((resolve) => { entered = resolve; });
  const tasks = makeTasks(undefined, {
    send: async () => { entered(); await gate; return "msg-inflight"; },
  });
  const taskId = await tasks.newTask();
  const bgN = tasks.events.length;
  const pending = tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "在途消息" });
  await enteredP;
  assert.strictEqual(tasks.sent.length, 1, "消息已交给发送端口（在途）");
  assert.strictEqual(await tasks.reg.settleTask(taskId, { state: "timeout", stopReason: "timeout", reason: "子代理超时" }), true);
  release();
  const res: any = await pending;
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.action, "steer");
  assert.strictEqual(res.code, "TERMINAL");
  assert.strictEqual(res.reason, "steer 结果返回前任务已终态（timeout）；消息可能已送达子代理 inbox，仅结果作废（不回滚已结算终态）");
  assert.strictEqual(res.directionVersion, 1, "作废结果不推进方向版本");
  assert.strictEqual(res.state, "timeout");
  const snap: any = tasks.reg.get(taskId);
  assert.strictEqual(snap.terminalState, "timeout", "已结算终态不回滚");
  assert.strictEqual(snap.directionVersion, 1);
  assert.strictEqual(tasks.sent.length, 1, "消息确实已交给发送端口，不可撤回");
  const list = controlEventsOf(tasks.events.slice(bgN), res.controlId);
  assert.strictEqual(list.length, 2, "在途：accepted→rejected 同 controlId");
  assert.strictEqual(list[0].stage, "accepted");
  assert.strictEqual(list[0].directionVersion, 1);
  assert.strictEqual(list[1].stage, "rejected");
  assert.strictEqual(list[1].code, "TERMINAL");
  assert.strictEqual(list[1].directionVersion, 1);
  assert.ok(String(list[1].message).includes("仅结果作废"));
  assert.strictEqual(tasks.events.slice(bgN).filter((e) => e.type === "background/control" && e.stage === "applied").length, 0, "不得出现 applied");
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});
await check("T7.3 终态后普通 steer → 沿用旧 TERMINAL 文案不回滚；裁决认领后（resuming / stop closed）普通 steer → TERMINAL「交接已进入裁决收口…」，不投递", async () => {
  // (a) 纯终态（无挂起）
  {
    const tasks = makeTasks(undefined);
    const taskId = await tasks.newTask();
    assert.strictEqual(await tasks.reg.settleTask(taskId, { state: "timeout", stopReason: "timeout", reason: "超时" }), true);
    const n = tasks.events.length;
    const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "终态后消息" });
    assertDenied(tasks.events.slice(n), res, "TERMINAL", "steer", "owner-1");
    assert.strictEqual(res.reason, "任务已终态（timeout），不回滚已结算结果");
    assert.strictEqual(res.state, "timeout");
    assert.strictEqual(tasks.sent.length, 0);
    assert.strictEqual(tasks.reg.get(taskId).directionVersion, 1);
    assert.strictEqual(tasks.reg.get(taskId).terminalState, "timeout");
    assertValidTaskEvents(tasks.events);
    assertNoTaskWarnings(tasks);
  }
  // (b) 裁决已认领：continue → resuming；stop → closed
  for (const verdict of ["continue", "stop"] as const) {
    const { tasks, taskId, handoffId } = await linkedBox();
    await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId });
    const v: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict });
    assert.strictEqual(v.ok, true, verdict + " 应成功：" + (v.reason ?? ""));
    const stage = verdict === "stop" ? "closed" : "resuming";
    assert.strictEqual(v.handoffStage, stage);
    const n = tasks.events.length;
    const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "裁决后旧轮消息" });
    assertDenied(tasks.events.slice(n), res, "TERMINAL", "steer", "owner-1");
    assert.strictEqual(res.reason, "交接已进入裁决收口（handoffId=" + handoffId + "，verdict=" + verdict + "，stage=" + stage + "）；旧轮不再接受普通 steer");
    assert.strictEqual(res.directionVersion, 1);
    assert.strictEqual(res.state, "running");
    assert.strictEqual(tasks.sent.length, 0, "普通 steer 不得绕过裁决收口投递");
    assert.strictEqual(tasks.reg.get(taskId).directionVersion, 1);
    assertValidTaskEvents(tasks.events);
    assertNoTaskWarnings(tasks);
  }
});

// ── T8 挂起登记语义、first-wins 与旧结果隔离 ──

group("T8 挂起登记语义（suspendForHandoff）与旧结果隔离");
await check("T8.1 suspendForHandoff：not-found / 空 actor 与非 owner unauthorized / 同 handoffId 幂等 already-suspended / 他 handoffId conflict / 非 timeout 终态 invalid-state / timeout 终态允许", async () => {
  const tasks = makeTasks(undefined);
  const nf: any = await tasks.reg.suspendForHandoff({ taskId: "bgt-missing", actorSessionId: "owner-1", handoffId: "h-nf" });
  assert.strictEqual(nf.ok, false);
  assert.strictEqual(nf.reason, "not-found");
  assert.strictEqual(nf.handoffId, "h-nf");
  assert.strictEqual(nf.taskId, "bgt-missing");
  assert.strictEqual(nf.wait, undefined);
  const taskId = await tasks.newTask();
  // 空 actor / 非 owner / 跨树 owner：unauthorized，不返回 wait（不泄现场摘要）
  for (const bid of [
    { actorSessionId: "", label: "空 actor" },
    { actorSessionId: "stranger-1", label: "非 owner" },
    { actorSessionId: "owner-2", label: "跨树 owner" },
  ]) {
    const res: any = await tasks.reg.suspendForHandoff({ taskId, actorSessionId: bid.actorSessionId, handoffId: "h-1" });
    assert.strictEqual(res.ok, false, bid.label);
    assert.strictEqual(res.reason, "unauthorized", bid.label);
    assert.strictEqual(res.handoffId, "h-1", bid.label);
    assert.strictEqual(res.taskId, taskId, bid.label);
    assert.strictEqual(res.wait, undefined, bid.label + "：未授权不得返回视图");
  }
  // handoffId 仅空白 → unauthorized（视为无效 ID），不留下挂起
  const blank: any = await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId: "   " });
  assert.strictEqual(blank.ok, false);
  assert.strictEqual(blank.reason, "unauthorized");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId), undefined, "未授权/非法登记不得留下挂起");
  const nBefore = tasks.events.length;
  // 首次登记
  const first: any = await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId: "h-1", runId: "run-x", expiresAt: now + 600_000, partialSummary: "现场摘要 A" });
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.reason, "suspended");
  assert.strictEqual(first.handoffId, "h-1");
  assert.strictEqual(first.taskId, taskId);
  assert.strictEqual(first.wait.stage, "suspended");
  assert.strictEqual(first.wait.runId, "run-x");
  assert.strictEqual(first.wait.expiresAt, now + 600_000);
  assert.strictEqual(first.wait.partialSummary, "现场摘要 A");
  assert.strictEqual(first.wait.partialSummaryBytes, Buffer.byteLength("现场摘要 A", "utf8"));
  assert.strictEqual(tasks.events.length, nBefore, "登记挂起不发任何事件");
  // 同 handoffId 幂等：already-suspended，wait 为当前视图，不覆盖已有摘要/expiresAt/runId
  const again: any = await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId: "h-1", runId: "run-y", expiresAt: now + 1, partialSummary: "新摘要不应覆盖" });
  assert.strictEqual(again.ok, true);
  assert.strictEqual(again.reason, "already-suspended");
  assert.strictEqual(again.handoffId, "h-1");
  assert.strictEqual(again.wait.expiresAt, now + 600_000, "幂等登记不覆盖原 expiresAt");
  assert.strictEqual(again.wait.partialSummary, "现场摘要 A", "幂等登记不覆盖已固化摘要");
  assert.strictEqual(again.wait.runId, "run-x", "幂等登记不覆盖原 runId");
  assert.notStrictEqual(again.wait, first.wait, "每次返回新的冻结副本");
  assert.deepStrictEqual({ ...again.wait }, { ...first.wait });
  // 不同 handoffId → conflict，带当前 wait 视图且不改
  const conflict: any = await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId: "h-2" });
  assert.strictEqual(conflict.ok, false);
  assert.strictEqual(conflict.reason, "conflict");
  assert.strictEqual(conflict.handoffId, "h-2");
  assert.strictEqual(conflict.taskId, taskId);
  assert.strictEqual(conflict.wait.handoffId, "h-1");
  assert.strictEqual(conflict.wait.stage, "suspended");
  assert.strictEqual(tasks.events.length, nBefore, "幂等/冲突登记同样不发事件");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).handoffId, "h-1");
  // 非 timeout 终态拒绝登记：cancelled / completed
  const taskB = await tasks.newTask();
  assert.strictEqual(await tasks.reg.settleTask(taskB, { state: "cancelled", reason: "外部取消" }), true);
  const invalidCancelled: any = await tasks.reg.suspendForHandoff({ taskId: taskB, actorSessionId: "owner-1", handoffId: "h-b" });
  assert.strictEqual(invalidCancelled.ok, false);
  assert.strictEqual(invalidCancelled.reason, "invalid-state");
  assert.strictEqual(invalidCancelled.handoffId, "h-b");
  assert.strictEqual(tasks.reg.getHandoffWait(taskB), undefined, "cancelled 终态不得登记挂起");
  const taskC = await tasks.newTask();
  assert.strictEqual(await tasks.reg.settleTask(taskC, { state: "completed", outcome: "completed" }), true);
  const invalidCompleted: any = await tasks.reg.suspendForHandoff({ taskId: taskC, actorSessionId: "owner-1", handoffId: "h-c" });
  assert.strictEqual(invalidCompleted.ok, false);
  assert.strictEqual(invalidCompleted.reason, "invalid-state");
  assert.strictEqual(tasks.reg.getHandoffWait(taskC), undefined, "completed 终态不得登记挂起");
  assert.strictEqual(await tasks.reg.readResult(taskC, 0, 64), undefined, "未保留结果引用时 readResult 为 undefined（不回填）");
  // timeout 终态允许登记（真实顺序：先 timeout 结算、后登记等待）
  const taskD = await tasks.newTask();
  assert.strictEqual(await tasks.reg.settleTask(taskD, { state: "timeout", stopReason: "timeout", reason: "超时" }), true);
  const allowed: any = await tasks.reg.suspendForHandoff({ taskId: taskD, actorSessionId: "owner-1", handoffId: "h-d", partialSummary: "" });
  assert.strictEqual(allowed.ok, true);
  assert.strictEqual(allowed.reason, "suspended");
  assert.strictEqual(allowed.wait.stage, "suspended");
  assert.strictEqual(allowed.wait.partialSummary, "");
  assert.strictEqual(allowed.wait.partialSummaryBytes, 0);
  assert.strictEqual(allowed.wait.runId, "run-1", "runId 缺省取任务绑定 runId");
  assert.strictEqual("expiresAt" in allowed.wait, false, "无有限 expiresAt 时不伪造");
  assert.strictEqual(tasks.reg.getHandoffWait("bgt-missing"), undefined);
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});

// ── T-ARC 台账回收与挂起 run 释放（第 3、4 项修复回归） ──

group("T-ARC 台账回收与释放：continue 推进 resuming；bind 后收口 closed；stop closed 并 park 至 TTL/dispose；到期清任务侧 handoffWait");
await check("T-ARC1 stop 裁决：hub 与任务侧等待 closed、挂起 run 可复用且不立即 dispose、registry dispose 释放恰一次（幂等）", async () => {
  const rc = makeReclaimScheduler();
  const { hubBox, tasks, taskId, handoffId } = await linkedBox({}, { handoffReclaimScheduler: rc.scheduler });
  await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId, partialSummary: "部分现场 A" });
  let released = 0;
  registerSuspendedRunRelease(handoffId, () => { released += 1; });
  const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "stop" });
  assert.strictEqual(res.ok, true, "stop 应认领并收口：" + (res.reason ?? ""));
  assert.strictEqual(res.verdictStatus, "claimed");
  assert.strictEqual(res.handoffStage, "closed");
  const rec: any = hubBox.hub.getRecord(handoffId);
  assert.strictEqual(rec.phase, "closed", "stop 裁决后 hub 记录必须 closed（可被 prune 回收）");
  assert.strictEqual(rec.closeReason, "主代理裁决停止");
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "closed");
  const reusable: any = tasks.reg.get(taskId).reusable;
  assert.ok(reusable, "stop 收口成功后必须保留挂起 run 的可复用窗口");
  assert.strictEqual(reusable.available, true);
  assert.strictEqual(reusable.handoffId, handoffId);
  assert.strictEqual(reusable.childSessionId, "child-1");
  assert.strictEqual(reusable.parkedAt, now);
  assert.strictEqual(reusable.expiresAt, now + 600_000);
  assert.strictEqual(released, 0, "stop 收口成功只 park，不立即 dispose 挂起 run");
  assert.strictEqual(rc.pending().length, 1);
  assert.strictEqual(rc.pending()[0].delayMs, 600_000);
  releaseSuspendedRun(handoffId, "again");
  assert.strictEqual(released, 0, "旧释放登记表已 detach，不得误释放 park");
  const bgN = tasks.events.length;
  const replay: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "stop" });
  assert.deepStrictEqual(replay, res, "同内容重放仍回原成功回执");
  assert.deepStrictEqual(tasks.reg.get(taskId).reusable, reusable, "重放不得延长可复用窗口");
  assert.strictEqual(released, 0);
  assert.strictEqual(hubBox.calls.close.length, 1, "重放不得重复 close");
  assert.strictEqual(tasks.events.length, bgN, "重放零新事件");
  assert.strictEqual(rc.pending().length, 1);
  const ttlJob = rc.pending()[0];
  tasks.reg.dispose();
  assert.strictEqual(released, 1, "TTL 截止前 registry dispose 必须释放 park 恰一次");
  assert.strictEqual(rc.pending().length, 0, "dispose 必须取消 TTL 定时器");
  tasks.reg.dispose();
  ttlJob.callback();
  releaseSuspendedRun(handoffId, "again-after-dispose");
  assert.strictEqual(released, 1, "重复 dispose、迟到 TTL 回调和旧释放路径均幂等");
  assert.strictEqual(await rc.runNext(), false);
  assertValidTaskEvents(tasks.events);
  assertNoTaskWarnings(tasks);
});
await check("T-ARC2 continue：hub 推进 resuming → bindTakeover 成功 → closeHandoff(force) 收口 closed → 任务侧 closeHandoffWait 置 closed → release 释放恰一次", async () => {
  const { hubBox, tasks, taskId, handoffId } = await linkedBox();
  await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId });
  let released = 0;
  registerSuspendedRunRelease(handoffId, () => { released += 1; });
  const res: any = await tasks.reg.steer({ taskId, actorSessionId: "owner-1", message: "", handoffId, verdict: "continue" });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.handoffStage, "resuming");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "resuming", "非 stop 裁决生效后 hub 必须 resuming");
  const rv: any = hubBox.hub.reserveTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-new-1", now: now + 1 });
  assert.strictEqual(rv.ok, true);
  const bd: any = hubBox.hub.bindTakeover({ handoffId, ownerSessionId: "owner-1", newTaskId: "task-new-1", now: now + 2 });
  assert.strictEqual(bd.ok, true);
  assert.strictEqual(hubBox.hub.getRecord(handoffId).takeover.state, "bound");
  const closed: any = await hubBox.hub.closeHandoff(handoffId, { force: true, reason: "重派接手已绑定（bindTakeover），旧轮收口" });
  assert.strictEqual(closed.ok, true, "bind 后收口应成功：" + (closed.error ?? ""));
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "closed");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).takeover.state, "bound", "收口不改写接手绑定");
  assert.strictEqual(tasks.reg.closeHandoffWait(taskId, handoffId), true);
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "closed");
  assert.strictEqual(tasks.reg.closeHandoffWait(taskId, "h-other"), false, "handoffId 不匹配不得误关");
  releaseSuspendedRun(handoffId, "takeover-bound");
  releaseSuspendedRun(handoffId, "takeover-bound");
  assert.strictEqual(released, 1);
});
await check("T-ARC3 到期任务侧清理 expireHandoffWait：命中则整体清空 handoffWait（stage 不再 suspended）、handoffId 不匹配返回 false 且不清", async () => {
  const { hubBox, tasks, taskId, handoffId } = await linkedBox();
  await tasks.reg.suspendForHandoff({ taskId, actorSessionId: "owner-1", handoffId, partialSummary: "部分现场 A" });
  assert.strictEqual(tasks.reg.expireHandoffWait(taskId, "h-other"), false);
  assert.strictEqual(tasks.reg.getHandoffWait(taskId).stage, "suspended");
  assert.strictEqual(tasks.reg.expireHandoffWait(taskId, handoffId), true);
  assert.strictEqual(tasks.reg.getHandoffWait(taskId), undefined, "到期后任务侧 handoffWait 必须清空，不能只关 hub");
  assert.strictEqual(hubBox.hub.getRecord(handoffId).phase, "suspended", "任务侧清理不改写 hub 台账（hub 由 closeHandoff 收口）");
  assert.strictEqual(tasks.reg.expireHandoffWait(taskId, handoffId), false, "重复清理幂等");
});

console.log("\nverdict-handoff: " + passed + " passed, " + failures.length + " failed");
if (failures.length > 0) {
  console.error("FAILURES:\n" + failures.map((line) => "  - " + line).join("\n"));
  process.exit(1);
}
