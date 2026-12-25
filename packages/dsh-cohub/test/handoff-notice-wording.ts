// test/handoff-notice-wording.ts —— 交接关闭通知文案按裁决类型区分（离线、假时钟、无真实等待）。
//
// 缺陷回归：主代理对挂起任务裁决 continue / redirect / guide 并用 fromHandoffId 接手重派（takeover 已绑定）后，
// 旧轮收口通知曾一律写「已最终停止」+「主代理明确裁决最终停止（force）」，与实际裁决矛盾。
// 修复后（closedBy 枚举不变，仍为 forced / completed / unresponsive；stage 枚举不变，仍为 "closed"）：
//   W0 常量护栏：BACKGROUND_HANDOFF_NOTICE_STAGES 四值与 HANDOFF_PHASES 六项未被修改；
//   W1 continue / redirect / guide + takeover 已绑定 → 通知标题与摘要头为「已交接给新任务（旧轮收口）」，证据行与尾注写
//      「主代理裁决 <verdict> 并已接手重派（新任务 <id>）；非无响应判定」，不再出现「已最终停止」/「主代理明确裁决最终停止」；
//   W2 verdict=stop → 文案保持「已最终停止」+「主代理明确裁决最终停止（force）」；
//   W3 无 verdict 的 forced（强停）→ 文案逐字不变；无 verdict 的 unresponsive（窗口到期）→ 文案逐字不变；
//   W4 closedBy="completed"（完整五项交接）→ 文案逐字不变（「已最终停止」+ 已完成交接证据，非强制停止）；
//   W5 中间态：verdict 已写入（continue/redirect/guide）但 takeover 尚未绑定（未预占 / reserved / released）→
//      标题保持「已最终停止」，证据行写明「主代理已裁决 <verdict>，但接手重派尚未绑定；按最终停止收口（force）」，
//      不冒充裁决 stop、不冒充已重派；
//   W6 终态 1800 字节通知通道：handedOff 通知 ≤1800 字节、标题可辨、裁决类型与接手重派仍可见，stage 仍为 "closed"。
// 用法：node test/handoff-notice-wording.ts（node >= 24 类型剥离；离线、不写盘、无真实等待）。
import assert from "node:assert";
import {
  HANDOFF_PHASES,
  createBackgroundHandoffHub,
  handoffEventToNoticeInput,
} from "../src/background-handoff.ts";
import type { HandoffEvent } from "../src/background-handoff.ts";
import {
  BACKGROUND_HANDOFF_NOTICE_STAGES,
  createBackgroundHandoffNotifier,
  formatBackgroundHandoffNotice,
  utf8ByteLength,
} from "../src/background-notice.ts";
import type { BackgroundHandoffNotice, BackgroundHandoffNoticeInput } from "../src/background-notice.ts";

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
let now = 5_000_000;
const clock = (): number => now;
const WHO = { ownerSessionId: "owner-1", taskId: "task-1", runId: "run-1" };

const HANDED_OFF_LABEL = "已交接给新任务（旧轮收口）";
const STOPPED_LABEL = "已最终停止";
const FORCE_NOTE = "主代理明确裁决最终停止（force）；非无响应判定。";
const OLD_CLOSED_HINT = "已最终停止：强停前已固化证据；缺项以证据为准，不再补问。";

interface Box {
  readonly hub: any;
  readonly events: HandoffEvent[];
  readonly handoffId: string;
}

async function newHub(): Promise<{ hub: any; events: HandoffEvent[] }> {
  const events: HandoffEvent[] = [];
  const hub: any = createBackgroundHandoffHub({
    now: clock,
    sendInstruction: () => "m-1",
    readSession: async () => ({ events: [] }),
    suspend: async () => {},
    close: async () => {},
  });
  hub.subscribe((event: HandoffEvent) => events.push(event));
  return { hub, events };
}

async function requested(tag: string): Promise<Box> {
  const { hub, events } = await newHub();
  const req: any = await hub.requestHandoff({
    taskId: "task-1",
    ownerSessionId: "owner-1",
    childSessionId: "child-1",
    runId: "run-1",
    reason: "timeout",
    readScene: false,
  });
  assert.strictEqual(req.ok, true, tag + "：requestHandoff 应成功：" + String(req.error ?? ""));
  return { hub, events, handoffId: req.handoffId };
}

async function suspended(tag: string): Promise<Box> {
  const box = await requested(tag);
  const sus: any = await box.hub.suspendHandoff(box.handoffId);
  assert.strictEqual(sus.ok, true, tag + "：suspendHandoff 应成功：" + String(sus.error ?? ""));
  assert.strictEqual(box.hub.getRecord(box.handoffId).phase, "suspended", tag + "：挂起成功应停在 suspended");
  return box;
}

async function claim(box: Box, tag: string, verdict: string, verdictText?: string): Promise<void> {
  const res: any = box.hub.claimVerdict({
    handoffId: box.handoffId,
    ...WHO,
    verdict,
    ...(verdictText === undefined ? {} : { verdictText }),
    controlId: "bgc-" + tag,
  });
  assert.strictEqual(res.ok, true, tag + "：claimVerdict 应成功：" + String(res.reason ?? ""));
  assert.strictEqual(box.hub.getRecord(box.handoffId).verdict, verdict, tag + "：裁决类型应写入记录");
}

function closedEvent(box: Box, tag: string): HandoffEvent {
  const closed = box.events.filter((event) => event.type === "handoff/closed");
  assert.strictEqual(closed.length, 1, tag + "：应恰有一条 handoff/closed 事件");
  return closed[0]!;
}

interface Rendered {
  readonly input: BackgroundHandoffNoticeInput;
  readonly notice: BackgroundHandoffNotice;
  readonly text: string;
}

/** closed 事件 → 通知输入 → 通知入账（拿到冻结的 notice）→ 渲染完整通知正文。 */
function render(event: HandoffEvent, tag: string, summaryBytes?: number): Rendered {
  const maybeInput = handoffEventToNoticeInput(event, summaryBytes === undefined ? {} : { summaryBytes });
  if (maybeInput === undefined) throw new Error(tag + "：handoff/closed 应产出通知输入");
  const input: BackgroundHandoffNoticeInput = maybeInput;
  const notifier = createBackgroundHandoffNotifier({ now: clock, autoRetry: false });
  const received: BackgroundHandoffNotice[] = [];
  notifier.on((notice: BackgroundHandoffNotice) => { received.push(notice); });
  assert.strictEqual(notifier.notify(input), true, tag + "：通知应入账");
  notifier.dispose();
  assert.strictEqual(received.length, 1, tag + "：应恰收到一条通知");
  const notice = received[0]!;
  return { input, notice, text: formatBackgroundHandoffNotice(notice) };
}

async function reserveAndBind(box: Box, tag: string, newTaskId: string): Promise<void> {
  const rv: any = box.hub.reserveTakeover({ handoffId: box.handoffId, ownerSessionId: "owner-1", newTaskId });
  assert.strictEqual(rv.ok, true, tag + "：reserveTakeover 应成功：" + String(rv.reason ?? ""));
  const bd: any = box.hub.bindTakeover({ handoffId: box.handoffId, ownerSessionId: "owner-1", newTaskId });
  assert.strictEqual(bd.ok, true, tag + "：bindTakeover 应成功：" + String(bd.reason ?? ""));
}

function expectHandedOffText(r: Rendered, verdict: string, tag: string): void {
  assert.strictEqual(r.input.stage, "closed", tag + "：通知输入 stage 仍为 closed（不新增枚举值）");
  assert.strictEqual(r.input.handedOff, true, tag + "：通知输入应带 handedOff 标记");
  assert.strictEqual(r.notice.handedOff, true, tag + "：通知对象应带 handedOff 标记");
  assert.strictEqual(r.notice.stage, "closed", tag + "：通知 stage 仍为 closed（不新增枚举值）");
  assert.ok(r.notice.dedupeKey.endsWith("|closed"), tag + "：去重键仍以 closed 结尾");
  assert.ok(r.text.startsWith("[cohub 交接通知 · " + HANDED_OFF_LABEL + "]"), tag + "：通知标题应为「已交接给新任务（旧轮收口）」，实测：" + r.text.slice(0, 120));
  assert.ok(r.text.includes("【cohub 交接摘要 · " + HANDED_OFF_LABEL + "】"), tag + "：摘要头应为「已交接给新任务（旧轮收口）」");
  assert.ok(!r.text.includes(STOPPED_LABEL), tag + "：已接手重派的收口不得出现「已最终停止」");
  assert.ok(!r.text.includes("主代理明确裁决最终停止"), tag + "：不得冒充裁决 stop（force）");
  assert.ok(!r.text.includes("强停前已固化证据"), tag + "：不得出现旧的已最终停止尾注");
  assert.ok(
    r.text.includes("主代理裁决 " + verdict + " 并已接手重派（新任务 task-new-1）；非无响应判定。"),
    tag + "：证据行应写明裁决类型与接手重派、非无响应判定，实测：" + r.text,
  );
  assert.ok(
    r.text.includes("主代理裁决 " + verdict + " 并已接手重派（新任务 task-new-1）：旧轮已收口，缺项以证据为准，不再补问。"),
    tag + "：尾注应写明裁决类型、接手重派与旧轮收口，实测：" + r.text,
  );
  assert.ok(utf8ByteLength(r.text) <= r.notice.summaryBytes, tag + "：通知正文 ≤ 字节预算");
}

// ════════════════════════════════ W0 常量护栏 ════════════════════════════════

group("W0 常量护栏：通知阶段枚举与交接阶段表未被修改");
await check("W0 BACKGROUND_HANDOFF_NOTICE_STAGES 仍为 reporting/delivery-failed/suspended/closed 四项且冻结；HANDOFF_PHASES 仍为六项", () => {
  assert.deepStrictEqual([...BACKGROUND_HANDOFF_NOTICE_STAGES], ["reporting", "delivery-failed", "suspended", "closed"]);
  assert.strictEqual(Object.isFrozen(BACKGROUND_HANDOFF_NOTICE_STAGES), true);
  assert.deepStrictEqual([...HANDOFF_PHASES], ["active", "reporting", "suspended", "resuming", "closing", "closed"]);
});

// ════════════════════════════════ W1 已接手重派（handedOff） ════════════════════════════════

group("W1 verdict=continue/redirect/guide 且 takeover 已绑定：标题「已交接给新任务（旧轮收口）」，证据写裁决类型与接手重派");
const HANDED_OFF_CASES: ReadonlyArray<{ readonly verdict: string; readonly verdictText?: string }> = [
  { verdict: "continue" },
  { verdict: "redirect", verdictText: "新目标：只修 A；验收：单测通过" },
  { verdict: "guide", verdictText: "先补测试再改" },
];
for (const item of HANDED_OFF_CASES) {
  await check("W1 verdict=" + item.verdict + " + takeover 已绑定 → 通知标题不是「已最终停止」，证据含裁决类型（" + item.verdict + "）与「接手重派」语义", async () => {
    const tag = item.verdict;
    const box = await suspended(tag);
    await claim(box, tag, item.verdict, item.verdictText);
    await reserveAndBind(box, tag, "task-new-1");
    const closed: any = await box.hub.closeHandoff(box.handoffId, { force: true, reason: "重派接手已绑定（bindTakeover），旧轮收口" });
    assert.strictEqual(closed.ok, true, tag + "：closeHandoff(force) 应收口：" + String(closed.error ?? ""));
    const rec: any = box.hub.getRecord(box.handoffId);
    assert.strictEqual(rec.phase, "closed", tag + "：旧轮应已收口");
    assert.strictEqual(rec.takeover.state, "bound", tag + "：接手绑定保持不变");
    assert.strictEqual(rec.closedBy, "forced", tag + "：closedBy 基础分类仍为 forced（枚举不改）");
    assert.strictEqual(rec.verdict, item.verdict, tag + "：记录保留裁决类型");
    assert.strictEqual(rec.evidence.note, "主代理裁决 " + item.verdict + " 并已接手重派（新任务 task-new-1）；非无响应判定。缺回复=是", tag + "：固化证据应写明裁决类型与接手重派，实测：" + rec.evidence.note);
    const r = render(closedEvent(box, tag), tag);
    expectHandedOffText(r, item.verdict, tag);
  });
}

// ════════════════════════════════ W2 verdict=stop 回归保护 ════════════════════════════════

group("W2 verdict=stop：文案保持「已最终停止」+ force 证据");
await check("W2 verdict=stop → 标题与摘要头仍为「已最终停止」，证据逐字为「主代理明确裁决最终停止（force）；非无响应判定。」", async () => {
  const tag = "stop";
  const box = await suspended(tag);
  await claim(box, tag, "stop");
  const closed: any = await box.hub.closeHandoff(box.handoffId, { force: true, reason: "主代理裁决停止" });
  assert.strictEqual(closed.ok, true, tag + "：closeHandoff 应收口：" + String(closed.error ?? ""));
  const rec: any = box.hub.getRecord(box.handoffId);
  assert.strictEqual(rec.closedBy, "forced");
  assert.strictEqual(rec.verdict, "stop");
  assert.strictEqual(rec.evidence.note, FORCE_NOTE + "缺回复=是", tag + "：stop 证据原文案逐字不变");
  const r = render(closedEvent(box, tag), tag);
  assert.strictEqual(r.input.handedOff, undefined, tag + "：stop 不带 handedOff 标记");
  assert.strictEqual(r.notice.handedOff, undefined, tag + "：通知对象不带 handedOff 字段");
  assert.ok(r.text.startsWith("[cohub 交接通知 · " + STOPPED_LABEL + "]"), tag + "：标题仍为「已最终停止」，实测：" + r.text.slice(0, 120));
  assert.ok(r.text.includes("【cohub 交接摘要 · " + STOPPED_LABEL + "】"), tag + "：摘要头仍为「已最终停止」");
  assert.ok(r.text.includes(FORCE_NOTE), tag + "：仍写「主代理明确裁决最终停止（force）；非无响应判定。」");
  assert.ok(r.text.includes(OLD_CLOSED_HINT), tag + "：尾注原文案不变");
  assert.ok(!r.text.includes(HANDED_OFF_LABEL), tag + "：不得出现「已交接给新任务（旧轮收口）」");
  assert.ok(!r.text.includes("并已接手重派"), tag + "：不得出现接手重派字样");
});

// ════════════════════════════════ W3 无 verdict 的 forced / unresponsive ════════════════════════════════

group("W3 无 verdict：forced（强停）与 unresponsive（窗口到期）文案逐字不变");
await check("W3a 无 verdict 的 forced → 标题「已最终停止」+ 证据逐字「主代理明确裁决最终停止（force）；非无响应判定。」", async () => {
  const tag = "forced-no-verdict";
  const box = await suspended(tag);
  const closed: any = await box.hub.closeHandoff(box.handoffId, { force: true, reason: "窗口到期前强停" });
  assert.strictEqual(closed.ok, true, tag + "：closeHandoff(force) 应收口：" + String(closed.error ?? ""));
  const rec: any = box.hub.getRecord(box.handoffId);
  assert.strictEqual(rec.closedBy, "forced");
  assert.strictEqual(rec.verdict, undefined, tag + "：无裁决写入");
  assert.strictEqual(rec.evidence.note, FORCE_NOTE + "缺回复=是", tag + "：无 verdict 的 forced 证据原文案逐字不变");
  const r = render(closedEvent(box, tag), tag);
  assert.strictEqual(r.input.handedOff, undefined, tag + "：不带 handedOff 标记");
  assert.strictEqual(r.notice.handedOff, undefined, tag + "：通知对象不带 handedOff 字段");
  assert.ok(r.text.startsWith("[cohub 交接通知 · " + STOPPED_LABEL + "]"), tag + "：标题仍为「已最终停止」，实测：" + r.text.slice(0, 120));
  assert.ok(r.text.includes("【cohub 交接摘要 · " + STOPPED_LABEL + "】"), tag + "：摘要头仍为「已最终停止」");
  assert.ok(r.text.includes(FORCE_NOTE), tag + "：force 证据原文案不变");
  assert.ok(r.text.includes(OLD_CLOSED_HINT), tag + "：尾注原文案不变");
  assert.ok(!r.text.includes(HANDED_OFF_LABEL), tag + "：不得出现「已交接给新任务（旧轮收口）」");
  assert.ok(!r.text.includes("并已接手重派"), tag + "：不得出现接手重派字样");
});

await check("W3b 无 verdict 的 unresponsive（无响应窗口到期）→ 标题「已最终停止」+ 证据为「无响应窗口 … 到期」原文案，不写主代理裁决", async () => {
  const tag = "unresponsive";
  // 无响应判定只对 reporting 阶段生效：投递成功 + 可观察现场（readStatus=ok，在途工具为空闲）+ 窗口到期未回报。
  // 因此这里不用 suspended 的盒子，而是 requestHandoff 后（仍在 reporting）让假时钟越过截止点。
  const events: HandoffEvent[] = [];
  const hub: any = createBackgroundHandoffHub({
    now: clock,
    unresponsiveWindowMs: 10_000,
    sendInstruction: () => "m-u",
    readSession: () => ({ events: [
      { type: "tool/call", seq: 1, data: { callId: "c-u", name: "bash", arguments: "{\"command\":\"echo hi\"}" } },
      { type: "tool/result", seq: 2, data: { message: { toolCallId: "c-u", isError: false, content: [{ type: "text", text: "hi" }] } } },
    ] }),
    close: async () => {},
  });
  hub.subscribe((event: HandoffEvent) => events.push(event));
  const req: any = await hub.requestHandoff({ taskId: "task-1", ownerSessionId: "owner-1", childSessionId: "child-1", runId: "run-1", reason: "stall", readScene: true });
  assert.strictEqual(req.ok, true, tag + "：requestHandoff 应成功：" + String(req.reason ?? ""));
  const handoffId: string = req.handoffId;
  assert.strictEqual(req.record.scene?.readStatus, "ok", tag + "：送达成功且现场可读");
  assert.strictEqual(req.record.deadlineAt, now + 10_000, tag + "：截止点=送达时刻+窗口");
  assert.strictEqual(req.record.phase, "reporting", tag + "：无响应判定面向 reporting 阶段");
  assert.strictEqual(hub.isUnresponsive(handoffId), false, tag + "：到期前不判无响应");
  now += 10_001;
  assert.strictEqual(hub.isUnresponsive(handoffId), true, tag + "：到期后 isUnresponsive=true（确认无响应）");
  assert.strictEqual(hub.tick().length, 1, tag + "：tick 应推进一条无响应记录");
  const closed: any = await hub.closeHandoff(handoffId);
  assert.strictEqual(closed.ok, true, tag + "：确认无响应后非 force 收口应成功：" + String(closed.reason ?? ""));
  assert.strictEqual(closed.basis, "unresponsive", tag + "：basis 仍为 unresponsive");
  const rec: any = hub.getRecord(handoffId);
  assert.strictEqual(rec.phase, "closed");
  assert.strictEqual(rec.closedBy, "unresponsive", tag + "：closedBy 仍为 unresponsive");
  assert.strictEqual(rec.verdict, undefined, tag + "：无裁决写入");
  assert.ok(rec.evidence.note.startsWith("无响应窗口 10000ms 到期：投递=已送达，进度=0 次，截止点=" + String(rec.deadlineAt) + "，缺回复=是"), tag + "：unresponsive 证据原文案不变，实测：" + rec.evidence.note);
  assert.ok(!rec.evidence.note.includes("非无响应判定"), tag + "：unresponsive 证据不得被改成「非无响应判定」");
  const r = render(closedEvent({ hub, events, handoffId }, tag), tag);
  assert.strictEqual(r.input.handedOff, undefined, tag + "：不带 handedOff 标记");
  assert.strictEqual(r.notice.handedOff, undefined, tag + "：通知对象不带 handedOff 字段");
  assert.ok(r.text.startsWith("[cohub 交接通知 · " + STOPPED_LABEL + "]"), tag + "：标题仍为「已最终停止」，实测：" + r.text.slice(0, 120));
  assert.ok(r.text.includes("【cohub 交接摘要 · " + STOPPED_LABEL + "】"), tag + "：摘要头仍为「已最终停止」");
  assert.ok(r.text.includes("无响应窗口 10000ms 到期：投递=已送达，进度=0 次"), tag + "：unresponsive 证据原文案不变");
  assert.ok(r.text.includes(OLD_CLOSED_HINT), tag + "：尾注原文案不变");
  assert.ok(!r.text.includes(FORCE_NOTE), tag + "：unresponsive 不写主代理明确裁决最终停止");
  assert.ok(!r.text.includes(HANDED_OFF_LABEL), tag + "：不得出现「已交接给新任务（旧轮收口）」");
});

// ════════════════════════════════ W4 closedBy="completed" 文案不变 ════════════════════════════════

group("W4 closedBy=\"completed\"（完整五项交接）：文案逐字不变");
await check("W4 completed → 标题仍「已最终停止」，证据仍「已收到完整五项交接（已完成交接）；非无响应判定、非强制停止。缺回复=否」", async () => {
  const tag = "completed";
  const box = await requested(tag);
  const reply = [
    "【cohub 交接回复】交接号：" + box.handoffId,
    "1. 已完成工作：W4 完成",
    "2. 当前步骤：收尾",
    "3. 剩余事项：无",
    "4. 文件与命令现场：无",
    "5. 后续建议：无",
  ].join("\n");
  const rep: any = box.hub.reportHandoffReply(box.handoffId, reply, "explicit");
  assert.strictEqual(rep.ok, true, tag + "：reportHandoffReply 应成功：" + String(rep.reason ?? ""));
  assert.strictEqual(box.hub.getRecord(box.handoffId).report?.complete, true, tag + "：五项应齐全");
  const closed: any = await box.hub.closeHandoff(box.handoffId);
  assert.strictEqual(closed.ok, true, tag + "：完整交接后无需 force 即可收口：" + String(closed.reason ?? ""));
  const rec: any = box.hub.getRecord(box.handoffId);
  assert.strictEqual(rec.closedBy, "completed");
  assert.strictEqual(rec.verdict, undefined);
  assert.strictEqual(rec.evidence.note, "已收到完整五项交接（已完成交接）；非无响应判定、非强制停止。缺回复=否", tag + "：completed 证据原文案逐字不变");
  const r = render(closedEvent(box, tag), tag);
  assert.strictEqual(r.input.handedOff, undefined, tag + "：不带 handedOff 标记");
  assert.strictEqual(r.notice.handedOff, undefined, tag + "：通知对象不带 handedOff 字段");
  assert.ok(r.text.startsWith("[cohub 交接通知 · " + STOPPED_LABEL + "]"), tag + "：标题保持「已最终停止」，实测：" + r.text.slice(0, 120));
  assert.ok(r.text.includes("【cohub 交接摘要 · " + STOPPED_LABEL + "】"), tag + "：摘要头保持「已最终停止」");
  assert.ok(r.text.includes("已收到完整五项交接（已完成交接）；非无响应判定、非强制停止。缺回复=否"), tag + "：completed 证据原文案不变");
  assert.ok(r.text.includes(OLD_CLOSED_HINT), tag + "：尾注原文案不变");
  assert.ok(!r.text.includes(FORCE_NOTE), tag + "：completed 不写主代理明确裁决最终停止");
  assert.ok(!r.text.includes(HANDED_OFF_LABEL), tag + "：不得出现「已交接给新任务（旧轮收口）」");
  assert.ok(!r.text.includes("并已接手重派"), tag + "：不得出现接手重派字样");
});

// ════════════════════════════════ W5 中间态：verdict 已写入但 takeover 未绑定 ════════════════════════════════

group("W5 中间态（verdict 已写入但 takeover 尚未绑定）：不冒充 stop、不冒充已重派");
const PENDING_CASES: ReadonlyArray<{ readonly takeover: "none" | "reserved" | "released"; readonly verdict: string; readonly verdictText?: string }> = [
  { takeover: "none", verdict: "continue" },
  { takeover: "reserved", verdict: "redirect", verdictText: "新目标：只修 A" },
  { takeover: "released", verdict: "guide", verdictText: "先补测试再改" },
];
for (const item of PENDING_CASES) {
  await check("W5 中间态（takeover=" + item.takeover + "，verdict=" + item.verdict + "）→ 标题保持「已最终停止」，证据写「主代理已裁决 " + item.verdict + "，但接手重派尚未绑定；按最终停止收口（force）；非无响应判定。」", async () => {
    const tag = "pending-" + item.takeover;
    const box = await suspended(tag);
    await claim(box, tag, item.verdict, item.verdictText);
    if (item.takeover === "reserved" || item.takeover === "released") {
      const rv: any = box.hub.reserveTakeover({ handoffId: box.handoffId, ownerSessionId: "owner-1", newTaskId: "task-new-9" });
      assert.strictEqual(rv.ok, true, tag + "：reserveTakeover 应成功：" + String(rv.reason ?? ""));
    }
    if (item.takeover === "released") {
      const rel: any = box.hub.releaseTakeover({ handoffId: box.handoffId, ownerSessionId: "owner-1", newTaskId: "task-new-9", explicitNotCreated: true });
      assert.strictEqual(rel.ok, true, tag + "：releaseTakeover 应成功：" + String(rel.reason ?? ""));
    }
    const closed: any = await box.hub.closeHandoff(box.handoffId, { force: true, reason: "裁决已写入但重派未绑定，按最终停止收口" });
    assert.strictEqual(closed.ok, true, tag + "：closeHandoff(force) 应收口：" + String(closed.error ?? ""));
    const rec: any = box.hub.getRecord(box.handoffId);
    assert.strictEqual(rec.closedBy, "forced");
    assert.notStrictEqual(rec.takeover?.state, "bound", tag + "：takeover 尚未绑定");
    const expectedNote = "主代理已裁决 " + item.verdict + "，但接手重派尚未绑定；按最终停止收口（force）；非无响应判定。缺回复=是";
    assert.strictEqual(rec.evidence.note, expectedNote, tag + "：固化证据应写明裁决类型与未绑定，实测：" + rec.evidence.note);
    const r = render(closedEvent(box, tag), tag);
    assert.strictEqual(r.input.handedOff, undefined, tag + "：未绑定不得带 handedOff 标记");
    assert.strictEqual(r.notice.handedOff, undefined, tag + "：通知对象不得带 handedOff 字段");
    assert.ok(r.text.startsWith("[cohub 交接通知 · " + STOPPED_LABEL + "]"), tag + "：标题保持「已最终停止」，实测：" + r.text.slice(0, 120));
    assert.ok(r.text.includes("【cohub 交接摘要 · " + STOPPED_LABEL + "】"), tag + "：摘要头保持「已最终停止」");
    assert.ok(r.text.includes(expectedNote), tag + "：证据行写明裁决类型与未绑定，实测：" + r.text);
    assert.ok(r.text.includes(OLD_CLOSED_HINT), tag + "：尾注仍是「已最终停止」原文案");
    assert.ok(!r.text.includes("主代理明确裁决最终停止"), tag + "：不得冒充裁决 stop");
    assert.ok(!r.text.includes("并已接手重派"), tag + "：不得冒充已接手重派");
    assert.ok(!r.text.includes(HANDED_OFF_LABEL), tag + "：不得出现「已交接给新任务（旧轮收口）」");
  });
}

// ════════════════════════════════ W6 终态 1800 字节通道 ════════════════════════════════

group("W6 终态 1800 字节通知通道：handedOff 通知 ≤1800 字节、标题与裁决类型可辨");
await check("W6 summaryBytes=1800 时 handedOff 通知 ≤1800 字节，标题「已交接给新任务（旧轮收口）」，证据含「主代理裁决 continue 并已接手重派（新任务 task-new-1）」", async () => {
  const tag = "budget-1800";
  const box = await suspended(tag);
  await claim(box, tag, "continue");
  await reserveAndBind(box, tag, "task-new-1");
  const closed: any = await box.hub.closeHandoff(box.handoffId, { force: true, reason: "重派接手已绑定（bindTakeover），旧轮收口" });
  assert.strictEqual(closed.ok, true, tag + "：closeHandoff(force) 应收口：" + String(closed.error ?? ""));
  const r = render(closedEvent(box, tag), tag, 1800);
  assert.strictEqual(r.notice.summaryBytes, 1800, tag + "：通知预算应为 1800");
  assert.strictEqual(r.input.handedOff, true, tag + "：通知输入带 handedOff 标记");
  assert.strictEqual(r.notice.stage, "closed", tag + "：stage 仍为 closed");
  assert.ok(r.text.startsWith("[cohub 交接通知 · " + HANDED_OFF_LABEL + "]"), tag + "：标题仍为「已交接给新任务（旧轮收口）」，实测：" + r.text.slice(0, 120));
  assert.ok(utf8ByteLength(r.text) <= 1800, tag + "：终态通知 ≤1800 字节，实测 " + utf8ByteLength(r.text));
  assert.ok(!r.text.includes(STOPPED_LABEL), tag + "：不得出现「已最终停止」");
  assert.ok(
    r.text.includes("主代理裁决 continue 并已接手重派（新任务 task-new-1）"),
    tag + "：终态预算下裁决类型与接手重派仍可辨，实测：" + r.text,
  );
});

console.log("\nhandoff-notice-wording: " + passed + " passed, " + failures.length + " failed");
if (failures.length > 0) {
  console.error("FAILURES:\n" + failures.map((line) => "  - " + line).join("\n"));
  process.exit(1);
}
