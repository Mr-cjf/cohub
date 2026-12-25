// test/handoff-delivery.ts —— 任务 #1「交接框架与私有投递」离线测试。
//
// 覆盖：
//   A. 交接指令文本（五项 + 简短只要事实 + 不重跑）与 requestHandoff 下发、按任务/轮次复用不重发；
//   B. 收集：session/event 增量观察器（零 IO）优先、readSession 兜底（含 2s race 超时语义）、tool/result 用
//      data.message.toolCallId 关联、读到失败/为空不算无响应证据；
//   C. 摘要生成器：五项 + 现场字段、字节预算（默认 4096 / 终态 1800 / 小预算）逐项留位截断并标注；
//   D. 脱敏：凭据/密钥/环境变量赋值/内部推理不出现；文件只留相对路径与状态（推断）、命令只留名称/状态/退出码；
//   E. 去重：私有通知按 任务|轮次|交接号|阶段 去重、先存后发、失败保留待投仅已知未投递可重试、送达不明不重发；
//      观察器重复事件不延长窗口、不重复推送；
//   F. 无响应窗口：默认 10 秒，自 sendMessage 成功返回或最后一次有效进展起算；投递失败/送达不明/无 childId/
//      查询失败都不算无响应；
//   G. 挂起与关闭：interrupt（keepInbox:true、不 dispose）→ suspended；确认无响应才关闭；force 为最终停止；
//      挂起/关闭端口失败不冒充成功；resume → resuming → active；
//   H. 私有投递：handoffEventToNoticeInput → formatBackgroundHandoffNotice 字节受控 → deliverBackgroundHandoffNotice
//      按 owner 忙闲走 steer/followup，source.kind="cohub-handoff-notice"；宿主端口 createHostHandoffPorts 调
//      subagents.sendMessage / subagents.interrupt({kind:"ancestor"})。
// 用法：node test/handoff-delivery.ts（node >= 24 类型剥离；离线、不写盘）。

import assert from "node:assert";
import {
  COHUB_BACKGROUND_HANDOFF_NOTICES_SERVICE,
  createBackgroundHandoffNotifier,
  formatBackgroundHandoffNotice,
  utf8ByteLength,
} from "../src/background-notice.ts";
import {
  COHUB_BACKGROUND_HANDOFF_SERVICE,
  DEFAULT_HANDOFF_SUMMARY_BYTES,
  DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS,
  HANDOFF_EXCERPT_MAX_CHARS,
  HANDOFF_PHASE_TRANSITIONS,
  HANDOFF_SECTIONS,
  TERMINAL_HANDOFF_SUMMARY_BYTES,
  buildHandoffSummary,
  createBackgroundHandoffHub,
  createCohubBackgroundHandoffHub,
  createHostHandoffPorts,
  deliverBackgroundHandoffNotice,
  formatHandoffInstruction,
  handoffEventToNoticeInput,
  normalizeHandoffPath,
  parseHandoffReply,
  registerSuspendedRunRelease,
  releaseSuspendedRun,
  resolveHandoffSummaryBytes,
  sanitizeHandoffExcerpt,
  sanitizeHandoffField,
  sanitizeHandoffText,
} from "../src/background-handoff.ts";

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

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

const FIVE_REPLY = [
  "1. 已完成工作：解析器与单测已改完并通过",
  "2. 当前步骤：正在跑集成测试",
  "3. 剩余事项：修文档",
  "4. 文件与命令现场：src/parser.ts 已写入；npm test 运行中",
  "5. 后续建议：先看 test 日志再补文档",
].join("\n");

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ── A. 指令文本与下发 ────────────────────────────────────────────────────────────────────────

await check("A1 交接指令含交接号、五项结构、简短只要事实、不重跑不继续原工作", () => {
  const text = formatHandoffInstruction({ handoffId: "hof:task:t1|r1#1", reason: "timeout" });
  assert.ok(text.includes("hof:task:t1|r1#1"), "缺交接号");
  assert.ok(text.includes("timeout"), "缺原因");
  for (const label of ["已完成工作", "当前步骤", "剩余事项", "文件与命令现场", "后续建议"]) {
    assert.ok(text.includes(label), "缺项标题：" + label);
  }
  assert.ok(text.includes("不要重跑或继续原工作"), "缺不重跑要求");
  assert.ok(text.includes("只要事实"), "缺只要事实要求");
  assert.ok(text.includes("简短"), "缺简短要求");
  assert.ok(text.includes("凭据") && text.includes("内部推理"), "缺脱敏要求");
  assert.deepEqual([...HANDOFF_SECTIONS], ["done", "current", "remaining", "scene", "next"]);
});

await check("A2 requestHandoff 下发一次、记录先存、delivered 后启动窗口；重复回调复用不重发", async () => {
  let now = 1_000_000;
  const sent: any[] = [];
  const readCalls: string[] = [];
  const hub = createBackgroundHandoffHub({
    now: () => now,
    sendInstruction: (input) => { sent.push(input); return "inbox-msg-1"; },
    readSession: (id) => { readCalls.push(id); return { events: [] }; },
  });
  const events: any[] = [];
  hub.subscribe((event) => events.push(event));
  const first = await hub.requestHandoff({ taskId: "t1", ownerSessionId: "owner-1", childSessionId: "child-1", runId: "run-1", reason: "timeout" });
  assert.equal(first.ok, true, "下发应成功");
  assert.equal(first.reused, false);
  assert.equal(first.handoffId, "hof:task:t1|r1#1");
  assert.equal(sent.length, 1, "应只下发一次");
  assert.equal(sent[0].childSessionId, "child-1");
  assert.equal(sent[0].ownerSessionId, "owner-1");
  assert.ok(sent[0].text.includes(first.handoffId), "指令应带交接号");
  const rec = hub.getRecord(first.handoffId)!;
  assert.equal(rec.phase, "reporting");
  assert.equal(rec.delivery.status, "delivered");
  assert.equal(rec.delivery.messageId, "inbox-msg-1");
  assert.equal(rec.deliveredAt, now);
  assert.equal(rec.lastProgressAt, now);
  assert.equal(rec.deadlineAt, now + DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS);
  assert.equal(DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS, 10_000);
  assert.ok(events.some((e) => e.type === "handoff/requested"));
  assert.ok(events.some((e) => e.type === "handoff/delivered"));
  assert.ok(readCalls.length >= 1, "无观察缓存时应兜底 readSession");

  // 重复回调（同任务/轮次/所有中断源）：复用，不重发、不重置窗口
  now += 4_000;
  const again = await hub.requestHandoff({ taskId: "t1", ownerSessionId: "owner-1", childSessionId: "child-1", reason: "cancelled" });
  assert.equal(again.reused, true);
  assert.equal(again.handoffId, first.handoffId);
  assert.equal(sent.length, 1, "复用不得重发");
  assert.equal(hub.getRecord(first.handoffId)!.deadlineAt, 1_000_000 + 10_000, "重复回调不得顺延窗口");

  // 下一轮（attempt 2）是新交接号
  const second = await hub.requestHandoff({ taskId: "t1", ownerSessionId: "owner-1", childSessionId: "child-1", attempt: 2, reason: "timeout" });
  assert.equal(second.reused, false);
  assert.equal(second.handoffId, "hof:task:t1|r2#1");
  assert.equal(sent.length, 2);
});

// ── B. 收集：观察器优先、readSession 兜底 ─────────────────────────────────────────────────────

await check("B1 session/event 增量观察器：回复解析五项、重复事件去重不延长窗口", async () => {
  let now = 2_000_000;
  const hub = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m1", readSession: () => ({ events: [] }) });
  const req = await hub.requestHandoff({ taskId: "t2", ownerSessionId: "o2", childSessionId: "c2", reason: "timeout" });
  now += 3_000;
  const reply = "交接号 " + req.handoffId + "\n" + FIVE_REPLY;
  const before = hub.getRecord(req.handoffId)!;
  const updated = hub.observeSessionEvent("c2", { type: "assistant/message", seq: 10, data: { message: { content: [{ type: "text", text: reply }, { type: "reasoning", text: "内部推理不应出现" }] } } });
  assert.ok(updated !== undefined, "应更新交接记录");
  const after = hub.getRecord(req.handoffId)!;
  assert.equal(after.report?.complete, true, "五项齐全");
  assert.equal(after.reportMissing, false);
  assert.equal(after.report?.done, "解析器与单测已改完并通过");
  assert.equal(after.report?.next, "先看 test 日志再补文档");
  assert.equal(after.progressCount, 1);
  assert.equal(after.lastProgressAt, now);
  assert.equal(after.deadlineAt, now + 10_000, "有效进展顺延窗口");
  assert.ok(after.report?.source === "session-event");
  assert.ok(!JSON.stringify(after.report).includes("内部推理不应出现"), "reasoning 块不得进入交接");
  assert.equal(before.progressCount, 0);

  // 重复回调（同 seq）：不延长窗口、不重复推送
  const deadline = after.deadlineAt;
  now += 5_000;
  const dup = hub.observeSessionEvent("c2", { type: "assistant/message", seq: 10, data: { message: { content: [{ type: "text", text: reply }] } } });
  assert.equal(dup, undefined, "重复事件应被去重");
  const afterDup = hub.getRecord(req.handoffId)!;
  assert.equal(afterDup.deadlineAt, deadline, "重复回调不得延长窗口");
  assert.equal(afterDup.progressCount, 1);
});

await check("B2 部分回复先保存（缺项标注），随后补齐合并为完整", async () => {
  let now = 3_000_000;
  const hub = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m1", readSession: () => ({ events: [] }) });
  const req = await hub.requestHandoff({ taskId: "t3", ownerSessionId: "o3", childSessionId: "c3", reason: "timeout" });
  const partial = hub.reportHandoffReply(req.handoffId, "交接号 " + req.handoffId + "\n已完成工作：A 已完成\n剩余事项：B 未做", "explicit");
  assert.equal(partial.ok, true);
  assert.equal(partial.record!.report?.complete, false);
  assert.deepEqual([...partial.record!.report!.missing], ["current", "scene", "next"]);
  assert.equal(partial.record!.reportMissing, true, "缺项需标注");
  const completed = hub.reportHandoffReply(req.handoffId, "当前步骤：在做 B\n文件与命令现场：src/b.ts 已写入\n后续建议：继续 B", "explicit");
  assert.equal(completed.ok, true);
  assert.equal(completed.record!.report?.complete, true);
  assert.equal(completed.record!.reportMissing, false);
  assert.equal(completed.record!.report?.done, "A 已完成", "首报字段不得被后续覆盖丢失");
  assert.equal(completed.record!.report?.remaining, "B 未做");
  // 完整后不再被追问覆盖
  const afterComplete = hub.reportHandoffReply(req.handoffId, "已完成工作：被覆盖？", "explicit");
  assert.equal(afterComplete.ok, false);
  assert.equal(afterComplete.reason, "already-complete");
  assert.equal(hub.getRecord(req.handoffId)!.report?.done, "A 已完成");
});

await check("B3 观察器缓存优先（零 IO）；readSession 兜底解析 tool/call + tool/result（data.message.toolCallId）", async () => {
  let now = 4_000_000;
  const readCalls: string[] = [];
  const hub = createBackgroundHandoffHub({
    now: () => now,
    sendInstruction: () => "m1",
    readSession: (id) => {
      readCalls.push(id);
      return {
        events: [
          { type: "assistant/message", seq: 1, data: { message: { content: [{ type: "text", text: "开始改解析器" }] } } },
          { type: "tool/call", seq: 2, data: { callId: "call-1", name: "write", arguments: JSON.stringify({ file_path: "src/parser.ts", content: "SECRET_FILE_CONTENT" }), turn: 1, step: 1 } },
          { type: "tool/result", seq: 3, data: { message: { toolCallId: "call-1", content: [{ type: "text", text: "ok" }], isError: false } } },
          { type: "tool/call", seq: 4, data: { callId: "call-2", name: "bash", arguments: JSON.stringify({ command: "npm test -- --grep parser --token sk-abcdefghijklmnop" }) } },
          { type: "tool/result", seq: 5, data: { message: { toolCallId: "call-2", content: [{ type: "text", text: "failed\nexit code: 2" }], isError: true } } },
        ],
      };
    },
  });
  // 先喂一条观察事件，让观察器缓存非空
  hub.observeSessionEvent("c4", { type: "turn/end", seq: 99, data: { reason: { kind: "max-tokens", error: { code: "MAX_TOKENS", message: "length" } } } });
  const req = await hub.requestHandoff({ taskId: "t4", ownerSessionId: "o4", childSessionId: "c4", reason: "timeout" });
  const rec = hub.getRecord(req.handoffId)!;
  assert.equal(readCalls.length, 0, "有观察缓存时不得调用 readSession");
  assert.equal(rec.scene.source, "observer");
  assert.equal(rec.scene.turnEnd?.kind, "max-tokens");
  assert.equal(rec.scene.turnEnd?.errorCode, "MAX_TOKENS");
  assert.equal(rec.scene.readStatus, "ok");

  // 兜底 readSession：新 child 无缓存
  now += 1_000;
  const hub2 = createBackgroundHandoffHub({
    now: () => now,
    sendInstruction: () => "m2",
    readSession: (id) => {
      readCalls.push(id);
      return {
        events: [
          { type: "assistant/message", seq: 1, data: { message: { content: [{ type: "text", text: "开始改解析器" }] } } },
          { type: "tool/call", seq: 2, data: { callId: "call-1", name: "write", arguments: JSON.stringify({ file_path: "src/parser.ts", content: "SECRET_FILE_CONTENT" }) } },
          { type: "tool/result", seq: 3, data: { message: { toolCallId: "call-1", content: [{ type: "text", text: "ok" }], isError: false } } },
          { type: "tool/call", seq: 4, data: { callId: "call-2", name: "bash", arguments: JSON.stringify({ command: "npm test -- --grep parser --token sk-abcdefghijklmnop" }) } },
          { type: "tool/result", seq: 5, data: { message: { toolCallId: "call-2", content: [{ type: "text", text: "failed\nexit code: 2" }], isError: true } } },
        ],
      };
    },
  });
  const req2 = await hub2.requestHandoff({ taskId: "t5", ownerSessionId: "o5", childSessionId: "c5", reason: "timeout" });
  const rec2 = hub2.getRecord(req2.handoffId)!;
  assert.ok(readCalls.includes("c5"), "无缓存时应兜底 readSession");
  assert.equal(rec2.scene.source, "session-read");
  assert.equal(rec2.scene.readStatus, "ok");
  assert.deepEqual(rec2.scene.files.map((f) => [f.path, f.status, f.inferred]), [["src/parser.ts", "written", true]]);
  assert.deepEqual(rec2.scene.commands.map((c) => [c.name, c.status, c.exitCode]), [["npm", "failed", 2]]);
  assert.deepEqual(rec2.scene.recentTools.map((t) => t.name), ["bash", "write"]);
  assert.equal(rec2.scene.lastAssistantText, "开始改解析器", "最近公开正文");
  assert.equal(rec2.progressCount, 0, "发起时回读的既有事件是现场快照，不算新的交接进展");
  now += 1_000;
  hub2.observeSessionEvent("c5", { type: "tool/call", seq: 6, data: { callId: "c3", name: "read", arguments: "{}" } });
  assert.equal(hub2.getRecord(req2.handoffId)!.progressCount, 1, "之后的新事件计为有效进展并顺延窗口");
  assert.equal(hub2.getRecord(req2.handoffId)!.deadlineAt, now + 10_000);
});

await check("B4 readSession 失败/超时/为空都不算无响应证据（观察通道缺失时拒绝判无响应）", async () => {
  let now = 5_000_000;
  const hubFail = createBackgroundHandoffHub({
    now: () => now,
    sendInstruction: () => "m1",
    readSession: () => { throw new Error("permission denied"); },
  });
  const r1 = await hubFail.requestHandoff({ taskId: "t6", ownerSessionId: "o6", childSessionId: "c6", reason: "timeout" });
  assert.equal(hubFail.getRecord(r1.handoffId)!.scene.readStatus, "failed");
  assert.equal(hubFail.getRecord(r1.handoffId)!.scene.readError?.includes("permission denied"), true);
  now += 60_000;
  assert.equal(hubFail.isUnresponsive(r1.handoffId), false, "查询失败不得判无响应");
  assert.equal(hubFail.tick().length, 0, "查询失败不得产生无响应事件");
  const c1 = await hubFail.closeHandoff(r1.handoffId);
  assert.equal(c1.ok, false);
  assert.equal(c1.reason, "not-unresponsive");

  // 空读同样不算证据
  const hubEmpty = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m1", readSession: () => ({ events: [] }) });
  const r2 = await hubEmpty.requestHandoff({ taskId: "t7", ownerSessionId: "o7", childSessionId: "c7", reason: "timeout" });
  assert.equal(hubEmpty.getRecord(r2.handoffId)!.scene.readStatus, "empty");
  now += 60_000;
  assert.equal(hubEmpty.isUnresponsive(r2.handoffId), false, "空读不得判无响应");
  assert.equal((await hubEmpty.closeHandoff(r2.handoffId)).ok, false);

  // 读超时（race）：约 30ms 即放弃等待，按失败处理
  const slow = createBackgroundHandoffHub({
    now: () => now,
    sendInstruction: () => "m1",
    readTimeoutMs: 30,
    readSession: () => new Promise(() => {}),
  });
  const startedAt = Date.now();
  const r3 = await slow.requestHandoff({ taskId: "t8", ownerSessionId: "o8", childSessionId: "c8", reason: "timeout" });
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1_000, "读超时应及时返回，实际 " + elapsed + "ms");
  assert.equal(slow.getRecord(r3.handoffId)!.scene.readStatus, "failed");
  assert.equal(slow.isUnresponsive(r3.handoffId), false);

  // 无读取通道（unavailable）同样不判无响应
  const hubNone = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m1" });
  const r4 = await hubNone.requestHandoff({ taskId: "t9", ownerSessionId: "o9", childSessionId: "c9", reason: "timeout" });
  assert.equal(hubNone.getRecord(r4.handoffId)!.scene.readStatus, "unavailable");
  now += 60_000;
  assert.equal(hubNone.isUnresponsive(r4.handoffId), false);

  // 一旦观察器真的看到过事件（通道可用），窗口到期才可判无响应
  hubFail.observeSessionEvent("c6", { type: "assistant/message", seq: 1, data: { message: { content: [{ type: "text", text: "还在做" }] } } });
  now += 10_000;
  assert.equal(hubFail.isUnresponsive(r1.handoffId), true, "通道可用且窗口到期才可判无响应");
});

// ── C. 摘要生成器：字段、字节预算、逐项留位截断 ──────────────────────────────────────────────

await check("C1 摘要含全部字段、默认 4096、终态 1800、小预算逐项留位截断并标注", async () => {
  let now = 6_000_000;
  const hub = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m1", readSession: () => ({ events: [] }) });
  const req = await hub.requestHandoff({ taskId: "t10", ownerSessionId: "o10", childSessionId: "c10", runId: "run-10", reason: "timeout" });
  hub.observeSessionEvent("c10", { type: "assistant/message", seq: 1, data: { message: { content: [{ type: "text", text: "交接号 " + req.handoffId + "\n" + FIVE_REPLY }] } } });
  hub.observeSessionEvent("c10", { type: "tool/call", seq: 2, data: { callId: "w1", name: "edit", arguments: JSON.stringify({ file_path: "src/long-file-name.ts", old_string: "a", new_string: "b" }) } });
  hub.observeSessionEvent("c10", { type: "tool/result", seq: 3, data: { message: { toolCallId: "w1", content: [{ type: "text", text: "ok" }], isError: false } } });
  hub.observeSessionEvent("c10", { type: "tool/call", seq: 4, data: { callId: "b1", name: "pwsh", arguments: JSON.stringify({ command: "bun run test:all --reporter dot" }) } });
  hub.observeSessionEvent("c10", { type: "tool/result", seq: 5, data: { message: { toolCallId: "b1", content: [{ type: "text", text: "pass\nexit code: 0" }], isError: false } } });
  hub.observeSessionEvent("c10", { type: "turn/end", seq: 6, data: { reason: { kind: "aborted" } } });
  now += 10_000;
  // 完整五项回复已确认交接 → 不再判无响应（与 F2「完整回复后不判无响应」同口径）；tick 只标无响应、不写证据。
  assert.equal(hub.tick().length, 0, "完整回复后 tick 不得标无响应");
  const rec = hub.getRecord(req.handoffId)!;
  assert.equal(rec.unresponsive, false, "已收到完整回复");
  assert.equal(rec.evidence, undefined, "证据在关停前才固化，tick 不写");
  const summary = buildHandoffSummary(rec);
  assert.ok(utf8ByteLength(summary) <= DEFAULT_HANDOFF_SUMMARY_BYTES, "默认 ≤ 4096");
  assert.equal(DEFAULT_HANDOFF_SUMMARY_BYTES, 4096);
  for (const label of ["交接·已完成工作", "交接·当前步骤", "交接·剩余事项", "交接·文件与命令现场", "交接·后续建议", "交接·缺项", "现场·读取", "现场·轮次结束", "现场·最近工具", "现场·文件(推断)", "现场·命令"]) {
    assert.ok(summary.includes(label), "缺摘要字段：" + label);
  }
  assert.ok(summary.includes(req.handoffId));
  assert.ok(summary.includes("任务 t10"), "摘要应含任务标识");
  assert.ok(summary.includes("job -"), "摘要应含 job 槽位（未绑定用 -）");
  assert.ok(summary.includes("src/long-file-name.ts[written]"), "文件相对路径+状态（推断）");
  assert.ok(summary.includes("bun[ok, exit=0]"), "命令只留可执行名/状态/退出码");
  assert.ok(summary.includes("aborted"), "轮次结束原因");
  assert.ok(summary.includes("缺回复 否"), "摘要头部含缺回复标注");
  assert.ok(summary.includes("无响应 否"), "完整回复后摘要头部无响应=否");
  assert.ok(summary.includes("文件未落盘核验"), "推断标注");

  // 终态预算
  const terminal = buildHandoffSummary(rec, { maxBytes: TERMINAL_HANDOFF_SUMMARY_BYTES });
  assert.ok(utf8ByteLength(terminal) <= TERMINAL_HANDOFF_SUMMARY_BYTES, "终态 ≤ 1800 字节");
  assert.equal(TERMINAL_HANDOFF_SUMMARY_BYTES, 1800);

  // 小预算且能装下「固定头尾 + 留位项」：逐项留位截断，仍保留各项标签与截断标注
  for (const budget of [1024, 768, 640]) {
    const clipped = buildHandoffSummary(rec, { maxBytes: budget });
    assert.ok(utf8ByteLength(clipped) <= budget, "预算 " + budget + " 实际 " + utf8ByteLength(clipped));
    assert.ok(clipped.includes("交接·已完成工作"), "预算 " + budget + " 仍保留各项标签");
    assert.ok(clipped.includes("…（已截断）"), "预算 " + budget + " 截断需标注");
  }
  // 预算小于固定头尾开销（约 620 字节）时按设计退化为「预算不足，摘要省略」+ 整体截断兜底，仍保证 ≤ 预算
  for (const budget of [512, 320, 256]) {
    const clipped = buildHandoffSummary(rec, { maxBytes: budget });
    assert.ok(utf8ByteLength(clipped) <= budget, "预算 " + budget + " 实际 " + utf8ByteLength(clipped));
    assert.ok(clipped.startsWith("【cohub 交接摘要"), "预算 " + budget + " 仍保留摘要头");
    assert.ok(clipped.includes("…（已截断）") || clipped.includes("预算不足"), "预算 " + budget + " 截断/预算不足需标注");
  }
  // 大文本：用超长字段验证「逐项留位」——每项都被截断而不是整段只留前几项
  const longRec = { ...rec, report: { ...rec.report!, done: "甲".repeat(4000), current: "乙".repeat(4000), remaining: "丙".repeat(4000), scene: "丁".repeat(4000), next: "戊".repeat(4000) } };
  const even = buildHandoffSummary(longRec as any, { maxBytes: 1600 });
  assert.ok(utf8ByteLength(even) <= 1600);
  for (const label of ["交接·已完成工作", "交接·当前步骤", "交接·剩余事项", "交接·文件与命令现场", "交接·后续建议"]) {
    assert.ok(even.includes(label + ": "), "长文本下每项仍留位：" + label);
  }
  assert.ok(even.includes("甲") && even.includes("乙") && even.includes("丙") && even.includes("丁") && even.includes("戊"), "五项都应分到留位");
  assert.equal(resolveHandoffSummaryBytes(undefined), 4096);
  assert.equal(resolveHandoffSummaryBytes(1800), 1800);
  assert.equal(resolveHandoffSummaryBytes(10), 256, "下限 256");

  // 部分回复（缺「后续建议」）+ 到期无新进展 → tick 标无响应，摘要头部「无响应 是 · 缺回复 是」并列出缺项
  const partReq = await hub.requestHandoff({ taskId: "t10b", ownerSessionId: "o10", childSessionId: "c10b", reason: "timeout" });
  hub.observeSessionEvent("c10b", { type: "assistant/message", seq: 1, data: { message: { content: [{ type: "text", text: "交接号 " + partReq.handoffId + "\n已完成工作：甲\n当前步骤：乙\n剩余事项：无\n文件与命令现场：无" }] } } });
  assert.equal(hub.getRecord(partReq.handoffId)!.report?.complete, false, "缺后续建议不算完整回复");
  now += 10_000;
  const flagged = hub.tick();
  assert.deepEqual(flagged.map((r) => r.handoffId), [partReq.handoffId], "仅部分回复且到期的记录被标无响应");
  const partRec = hub.getRecord(partReq.handoffId)!;
  assert.equal(partRec.unresponsive, true);
  assert.equal(partRec.reportMissing, true);
  assert.equal(partRec.evidence, undefined, "tick 只标无响应，不写证据");
  const partSummary = buildHandoffSummary(partRec);
  assert.ok(partSummary.includes("无响应 是"), "摘要头部含无响应标注");
  assert.ok(partSummary.includes("缺回复 是"), "摘要头部含缺回复标注");
  assert.ok(partSummary.includes("交接·缺项: 后续建议"), "缺项列出缺哪一项");
});

// C2（S3）：终态摘要只留五项 + 缺项 + 证据（不含现场明细），五项均分预算并逐项标注；非终态（4096）保持原逻辑
await check("C2 终态摘要（1800）：只含五项+缺项+证据、不含现场明细；五项均分并逐项标注截断；非终态 4096 保持原逻辑", async () => {
  const longA = "甲".repeat(1500);
  const longB = "乙".repeat(1500);
  const longC = "丙".repeat(1500);
  const longD = "丁".repeat(1500);
  const longE = "戊".repeat(1500);
  let now = 15_000_000;
  const hub = createBackgroundHandoffHub({
    now: () => now,
    sendInstruction: () => "m1",
    readSession: () => ({ events: [] }),
    close: () => {},
  });
  const req = await hub.requestHandoff({ taskId: "t15", ownerSessionId: "o15", childSessionId: "c15", reason: "timeout" });
  hub.observeSessionEvent("c15", { type: "tool/call", seq: 1, data: { callId: "w1", name: "write", arguments: JSON.stringify({ file_path: "src/scene-file.ts", content: "x" }) } });
  hub.observeSessionEvent("c15", { type: "tool/result", seq: 2, data: { message: { toolCallId: "w1", content: [{ type: "text", text: "ok" }], isError: false } } });
  hub.observeSessionEvent("c15", { type: "tool/call", seq: 3, data: { callId: "b1", name: "bash", arguments: JSON.stringify({ command: "bun test" }) } });
  hub.observeSessionEvent("c15", { type: "tool/result", seq: 4, data: { message: { toolCallId: "b1", content: [{ type: "text", text: "ok\nexit code: 0" }], isError: false } } });
  hub.observeSessionEvent("c15", { type: "assistant/message", seq: 5, data: { message: { content: [{ type: "text", text: "现场公开正文 SCENE_ASSISTANT_TEXT 仍在继续" }] } } });
  hub.reportHandoffReply(req.handoffId, "交接号 " + req.handoffId + "\n1. 已完成工作：" + longA + "\n2. 当前步骤：" + longB + "\n3. 剩余事项：" + longC + "\n4. 文件与命令现场：" + longD + "\n5. 后续建议：" + longE, "explicit");
  const closed = await hub.closeHandoff(req.handoffId, { force: true, reason: "主代理裁决停止" });
  assert.equal(closed.ok, true);
  assert.equal(closed.basis, "forced");
  const rec = hub.getRecord(req.handoffId)!;
  assert.equal(rec.phase, "closed");
  assert.ok(rec.scene.files.length > 0 && rec.scene.commands.length > 0 && rec.scene.lastAssistantText !== undefined, "现场数据本身齐全（非终态需要显示）");
  assert.ok(rec.evidence !== undefined);

  // 终态：1800 字节预算 + closed
  const terminal = buildHandoffSummary(rec, { maxBytes: TERMINAL_HANDOFF_SUMMARY_BYTES, stage: "closed" });
  assert.ok(utf8ByteLength(terminal) <= TERMINAL_HANDOFF_SUMMARY_BYTES, "终态摘要必须 ≤ 1800 字节，实测 " + utf8ByteLength(terminal));
  assert.ok(terminal.startsWith("【cohub 交接摘要 · 已最终停止】"));
  const termLines = terminal.split("\n");
  const fiveLabels = ["已完成工作", "当前步骤", "剩余事项", "文件与命令现场", "后续建议"];
  const fiveLines = fiveLabels.map((label) => {
    const line = termLines.find((l) => l.startsWith("交接·" + label + ": "));
    assert.ok(line !== undefined, "终态摘要缺五项之一：" + label);
    return line!;
  });
  assert.ok(termLines.some((l) => l.startsWith("交接·缺项: ")), "终态摘要保留缺项行");
  assert.ok(termLines.some((l) => l.startsWith("证据: ")), "终态摘要保留证据行");
  for (const forbidden of ["现场·最近工具", "现场·文件", "现场·命令", "现场·最近公开正文", "现场·读取", "现场·轮次结束"]) {
    assert.ok(!terminal.includes(forbidden), "终态摘要不得含现场明细：" + forbidden);
  }
  assert.ok(!terminal.includes("SCENE_ASSISTANT_TEXT"), "终态摘要不得含现场公开正文");
  assert.ok(!terminal.includes("scene-file.ts") && !terminal.includes("bun[ok"), "终态摘要不得含现场文件/命令");
  // 五项均分预算：逐项等额配额（按内容部分计，前缀标签长度与截断标注不计入配额）；每项都带截断标注并含实质内容
  const marker = "…（已截断）";
  const contentBytes = fiveLines.map((line, index) => {
    const prefix = "交接·" + fiveLabels[index] + ": ";
    assert.ok(line.startsWith(prefix), "五项行格式应为 交接·<标签>: <内容>，实测：" + line.slice(0, 30));
    assert.ok(line.endsWith(marker), "长项必须带截断标注：" + line.slice(0, 24));
    const body = line.slice(prefix.length, -marker.length);
    assert.ok(body.length > 0, "截断后仍保留实质内容：" + fiveLabels[index]);
    return utf8ByteLength(body);
  });
  assert.equal(new Set(contentBytes).size, 1, "五项内容配额应逐项均分（完全相等）：" + JSON.stringify(contentBytes));
  assert.ok(contentBytes[0] >= 150 && contentBytes[0] <= 220, "每项配额应接近 1800 的五分之一（扣除头/尾/缺项/证据/标注后），实测 " + contentBytes[0] + " 字节");
  // 内容来自各自字段：五项各自是 甲/乙/丙/丁/戊 的重复，互不串项
  fiveLines.forEach((line, index) => {
    const ch = ["甲", "乙", "丙", "丁", "戊"][index];
    assert.ok(line.includes(ch), "第 " + (index + 1) + " 项内容来自对应字段 " + ch);
  });

  // 非终态（reporting + 默认 4096）：保持原逻辑——含现场明细；短五项不截断
  const short = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m1", readSession: () => ({ events: [] }) });
  const sreq = await short.requestHandoff({ taskId: "t15b", ownerSessionId: "o15", childSessionId: "c15b", reason: "timeout" });
  short.observeSessionEvent("c15b", { type: "tool/call", seq: 1, data: { callId: "w1", name: "write", arguments: JSON.stringify({ file_path: "src/non-terminal.ts", content: "x" }) } });
  short.observeSessionEvent("c15b", { type: "tool/result", seq: 2, data: { message: { toolCallId: "w1", content: [{ type: "text", text: "ok" }], isError: false } } });
  short.observeSessionEvent("c15b", { type: "tool/call", seq: 3, data: { callId: "b1", name: "bash", arguments: JSON.stringify({ command: "bun test" }) } });
  short.observeSessionEvent("c15b", { type: "tool/result", seq: 4, data: { message: { toolCallId: "b1", content: [{ type: "text", text: "ok\nexit code: 0" }], isError: false } } });
  short.observeSessionEvent("c15b", { type: "assistant/message", seq: 5, data: { message: { content: [{ type: "text", text: "非终态公开正文 NON_TERMINAL_TEXT" }] } } });
  short.reportHandoffReply(sreq.handoffId, "交接号 " + sreq.handoffId + "\n1. 已完成工作：完成 A\n2. 当前步骤：收尾\n3. 剩余事项：无\n4. 文件与命令现场：见上\n5. 后续建议：无需", "explicit");
  const live = buildHandoffSummary(short.getRecord(sreq.handoffId)!);
  assert.ok(utf8ByteLength(live) <= DEFAULT_HANDOFF_SUMMARY_BYTES);
  assert.ok(live.startsWith("【cohub 交接摘要 · 收尾中】"));
  assert.ok(live.includes("交接·已完成工作: 完成 A"), "非终态五项完整保留、不被截断");
  assert.ok(!live.includes("…（已截断）"), "非终态短内容不应出现截断标注");
  assert.ok(live.includes("现场·最近工具: "), "非终态保留现场·最近工具");
  assert.ok(live.includes("write[write/ok]"), "非终态保留最近工具明细");
  assert.ok(live.includes("现场·文件(推断): src/non-terminal.ts[written]"), "非终态保留文件明细");
  assert.ok(live.includes("现场·命令: bun[ok, exit=0]"), "非终态保留命令明细");
  assert.ok(live.includes("现场·最近公开正文: 非终态公开正文 NON_TERMINAL_TEXT"), "非终态保留最近公开正文");
  assert.ok(live.includes("现场·读取: "), "非终态保留现场读取行");
  // 非终态（4096 预算）即便记录已 closed 也不走终态压缩：仍输出完整五项 + 现场
  const wide = buildHandoffSummary(rec, { maxBytes: DEFAULT_HANDOFF_SUMMARY_BYTES, stage: "closed" });
  assert.ok(wide.includes("现场·最近公开正文: 现场公开正文 SCENE_ASSISTANT_TEXT 仍在继续"), "4096 预算不触发终态压缩");
  assert.ok(wide.includes("现场·文件(推断): src/scene-file.ts[written]"));
});

// ── D. 脱敏 ────────────────────────────────────────────────────────────────────────────────

await check("D1 脱敏：凭据/密钥/口令/内部推理被剔除，文件只留相对路径与状态、命令只留名称/状态/退出码", async () => {
  assert.ok(!sanitizeHandoffText("token sk-abcdefghijklmnopqrstuvwxyz012345").includes("sk-abcdefghijklmnopqrstuvwxyz012345"));
  assert.ok(!sanitizeHandoffText("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig").includes("eyJhbGciOiJIUzI1NiJ9"));
  assert.ok(!sanitizeHandoffText("password=hunter2secret").includes("hunter2secret"));
  assert.ok(!sanitizeHandoffText("api_key: my-secret-key-value").includes("my-secret-key-value"));
  assert.ok(!sanitizeHandoffText("OPENAI_API_KEY=sk-xyz123456789").includes("sk-xyz123456789"));
  assert.ok(!sanitizeHandoffText("https://user:pass123@example.com/repo").includes("pass123"));
  const withThink = sanitizeHandoffText("<think>我的内部推理步骤</think>公开结论");
  assert.ok(!withThink.includes("我的内部推理步骤"));
  assert.ok(withThink.includes("公开结论"));
  assert.ok(!sanitizeHandoffField("ghp_abcdefghijklmnopqrstuvwxyz0123", 100).includes("ghp_abcdefghijklmnopqrstuvwxyz0123"));

  assert.equal(normalizeHandoffPath("src/parser.ts"), "src/parser.ts");
  assert.equal(normalizeHandoffPath(".\\src\\parser.ts"), "src/parser.ts");
  assert.equal(normalizeHandoffPath("C:\\Users\\me\\proj\\src\\a.ts"), "…/a.ts");
  assert.equal(normalizeHandoffPath("/home/me/proj/a.ts"), "…/a.ts");
  assert.equal(normalizeHandoffPath("../../secrets/x.txt"), "…/x.txt");
  assert.equal(normalizeHandoffPath(""), undefined);

  let now = 7_000_000;
  const hub = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m1", readSession: () => ({ events: [] }) });
  const req = await hub.requestHandoff({ taskId: "t11", ownerSessionId: "o11", childSessionId: "c11", reason: "timeout" });
  hub.reportHandoffReply(req.handoffId, "已完成工作：用 curl --password hunter2secret 调了接口\n当前步骤：密码是 password=hunter2secret\n剩余事项：无\n文件与命令现场：C:\\Users\\me\\proj\\src\\secret.ts 已写入\n后续建议：用 sk-abcdefghijklmnopqrstuvwxyz012345 复核", "explicit");
  hub.observeSessionEvent("c11", { type: "tool/call", seq: 1, data: { callId: "w1", name: "write", arguments: JSON.stringify({ file_path: "C:\\Users\\me\\proj\\src\\a.ts", content: "SECRET_FILE_CONTENT_LINE" }) } });
  hub.observeSessionEvent("c11", { type: "tool/result", seq: 2, data: { message: { toolCallId: "w1", content: [{ type: "text", text: "ok" }], isError: false } } });
  hub.observeSessionEvent("c11", { type: "tool/call", seq: 3, data: { callId: "b1", name: "bash", arguments: JSON.stringify({ command: "curl https://user:pw@example.com/api --header 'Authorization: Bearer abcdef123456' --data 'SECRET_BODY'" }) } });
  hub.observeSessionEvent("c11", { type: "tool/result", seq: 4, data: { message: { toolCallId: "b1", content: [{ type: "text", text: "error\nexit code: 7" }], isError: true } } });
  hub.observeSessionEvent("c11", { type: "assistant/message", seq: 5, data: { message: { content: [{ type: "reasoning", text: "SECRET_REASONING_TRACE" }, { type: "image", text: "SECRET_IMAGE_PAYLOAD" }] } } });
  const rec = hub.getRecord(req.handoffId)!;
  const summary = buildHandoffSummary(rec, { maxBytes: 4096 });
  for (const secret of ["hunter2secret", "sk-abcdefghijklmnopqrstuvwxyz012345", "SECRET_FILE_CONTENT_LINE", "SECRET_BODY", "SECRET_REASONING_TRACE", "SECRET_IMAGE_PAYLOAD", "abcdef123456", "C:\\Users\\me", "example.com/api"]) {
    assert.ok(!summary.includes(secret), "摘要泄露敏感内容：" + secret);
  }
  assert.ok(summary.includes("…/a.ts[written]"), "文件只留相对路径（绝对路径降级）与状态");
  assert.ok(summary.includes("curl[failed, exit=7]"), "命令只留名称/状态/退出码");
  assert.ok(!summary.includes("--header") && !summary.includes("--data"), "不得输出完整参数");
  assert.deepEqual(rec.scene.files.map((f) => f.path), ["…/a.ts"]);
  assert.equal(rec.scene.files.every((f) => f.inferred === true), true, "文件清单恒标注为推断");
});

// D2（S2）：脱敏增强 + 最近公开正文摘录上限
await check("D2 脱敏增强（S2）：小写环境变量、JWT、≥40 位 base64、UNC 路径各自脱敏/降级；lastAssistantText 超 300 字符截断", async () => {
  // 小写环境变量：规则大小写不敏感
  const env1 = sanitizeHandoffText("export mytoken=s3cr3t-lower-value");
  assert.ok(!env1.includes("s3cr3t-lower-value"), "小写 export mytoken=… 必须脱敏，实测：" + env1);
  assert.ok(env1.includes("mytoken=[已脱敏]"), "保留变量名、替换取值，实测：" + env1);
  const env2 = sanitizeHandoffText("db_password=plain-lower-password");
  assert.ok(!env2.includes("plain-lower-password"), "小写 db_password=… 必须脱敏，实测：" + env2);
  const env3 = sanitizeHandoffText("export LOWER_api_key=another-lower-value");
  assert.ok(!env3.includes("another-lower-value"), "混合大小写 export LOWER_api_key=… 必须脱敏，实测：" + env3);

  // JWT（eyJ… 三段）
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
  const jwtOut = sanitizeHandoffText("凭据是 " + jwt + " 请勿泄露");
  assert.ok(!jwtOut.includes("eyJhbGciOiJIUzI1NiJ9"), "JWT 头不得泄露，实测：" + jwtOut);
  assert.ok(!jwtOut.includes("eyJzdWIiOiIxMjM0NTY3ODkwIn0"), "JWT 载荷不得泄露");
  assert.ok(!jwtOut.includes("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"), "JWT 签名不得泄露");
  assert.ok(jwtOut.includes("[已脱敏凭据]"), "JWT 替换为脱敏标记，实测：" + jwtOut);

  // ≥40 位 base64（含大写 + 数字）
  const b64 = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5";
  assert.equal(b64.length, 48);
  const b64Out = sanitizeHandoffText("blob: " + b64 + " end");
  assert.ok(!b64Out.includes(b64), "≥40 位 base64 必须脱敏，实测：" + b64Out);
  assert.ok(b64Out.includes("[已脱敏凭据]"), "base64 替换为脱敏标记，实测：" + b64Out);
  // 不误伤：短于 40 位或纯小写长串不触发 base64 规则
  const shortB64 = "QUJDREVGR0hJSktMTU5PUFFS";
  assert.ok(shortB64.length < 40);
  assert.ok(sanitizeHandoffText("id " + shortB64).includes(shortB64), "短标识符不应被 base64 规则误伤");
  const lowerLong = "abcdefghijklmnopqrstuvwxyzabcdefghijklmnop";
  assert.ok(lowerLong.length >= 40);
  assert.ok(sanitizeHandoffText("word " + lowerLong).includes(lowerLong), "纯小写长串不应被 base64 规则误伤");

  // UNC 路径降级为 …/末段
  const uncOut = sanitizeHandoffText("报告在 \\\\fileserver\\secretshare\\sub\\report.txt 里");
  assert.ok(!uncOut.includes("fileserver") && !uncOut.includes("secretshare"), "UNC 主机/共享名必须降级，实测：" + uncOut);
  assert.ok(uncOut.includes("…/report.txt"), "UNC 路径只留末段，实测：" + uncOut);

  // HANDOFF_EXCERPT_MAX_CHARS=300 与 sanitizeHandoffExcerpt 截断标注
  assert.equal(HANDOFF_EXCERPT_MAX_CHARS, 300);
  const marker = "…（已截断）";
  const longText = "长".repeat(HANDOFF_EXCERPT_MAX_CHARS + 120);
  const excerpt = sanitizeHandoffExcerpt(longText);
  assert.ok(excerpt.endsWith(marker), "超长摘录必须带截断标注");
  assert.equal(excerpt.slice(0, -marker.length), "长".repeat(HANDOFF_EXCERPT_MAX_CHARS), "截断后正文恰好保留上限 300 字符");
  assert.ok(excerpt.length <= HANDOFF_EXCERPT_MAX_CHARS + marker.length, "截断后长度 ≤ 上限 + 标注，实测 " + excerpt.length);
  assert.ok(utf8ByteLength(excerpt) <= HANDOFF_EXCERPT_MAX_CHARS * 3 + utf8ByteLength(marker), "截断后 UTF-8 字节受控");
  const exact = "短".repeat(HANDOFF_EXCERPT_MAX_CHARS);
  assert.equal(sanitizeHandoffExcerpt(exact), exact, "不超过上限的摘录不加标注");
  const secretExcerpt = sanitizeHandoffExcerpt("token sk-abcdefghijklmnopqrstuvwxyz012345 " + longText);
  assert.ok(!secretExcerpt.includes("sk-abcdefghijklmnopqrstuvwxyz012345"), "摘录先脱敏再截断");

  // 集成：hub 观察器收到超长 assistant/message → scene.lastAssistantText 已脱敏且截断到 ≤ 上限（+标注）
  let now = 8_000_000;
  const hub = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m1", readSession: () => ({ events: [] }) });
  const req = await hub.requestHandoff({ taskId: "t12", ownerSessionId: "o12", childSessionId: "c12", reason: "timeout" });
  const longPublic = "公开正文开头 " + "段".repeat(HANDOFF_EXCERPT_MAX_CHARS + 500) + " 末尾不应出现";
  hub.observeSessionEvent("c12", { type: "assistant/message", seq: 1, data: { message: { content: [{ type: "reasoning", text: "SECRET_REASONING" }, { type: "text", text: longPublic }] } } });
  const rec = hub.getRecord(req.handoffId)!;
  const last = rec.scene.lastAssistantText;
  assert.ok(typeof last === "string" && last.length > 0, "观察器应记录最近公开正文");
  assert.ok(last!.endsWith(marker), "lastAssistantText 超 300 字符需截断并标注，实测尾部：" + last!.slice(-12));
  assert.equal(last!.slice(0, -marker.length).length, HANDOFF_EXCERPT_MAX_CHARS, "截断后正文 ≤ HANDOFF_EXCERPT_MAX_CHARS");
  assert.ok(last!.length <= HANDOFF_EXCERPT_MAX_CHARS + marker.length, "含标注长度受控");
  assert.ok(last!.startsWith("公开正文开头 段"), "保留开头内容");
  assert.ok(!last!.includes("末尾不应出现"), "超出上限的尾部被截掉");
  assert.ok(!last!.includes("SECRET_REASONING"), "内部推理不进 lastAssistantText");
  const summary = buildHandoffSummary(rec, { maxBytes: DEFAULT_HANDOFF_SUMMARY_BYTES });
  assert.ok(!summary.includes("末尾不应出现"), "摘要里的最近公开正文也受 300 字符上限约束");
  assert.ok(summary.includes("现场·最近公开正文: 公开正文开头 段"), "摘要保留截断后的公开正文");
});

// ── E. 私有通知：去重、先存后发、待投重试 ────────────────────────────────────────────────────

await check("E1 通知格式与字节预算：formatBackgroundHandoffNotice ≤ summaryBytes（4096/1800）", async () => {
  let now = 8_000_000;
  const hub = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m1", readSession: () => ({ events: [] }) });
  const events: any[] = [];
  hub.subscribe((event) => events.push(event));
  const req = await hub.requestHandoff({ taskId: "t12", ownerSessionId: "o12", childSessionId: "c12", jobId: "job-12", reason: "timeout" });
  hub.observeSessionEvent("c12", { type: "assistant/message", seq: 1, data: { message: { content: [{ type: "text", text: "交接号 " + req.handoffId + "\n" + FIVE_REPLY }] } } });
  const requested = events.find((e) => e.type === "handoff/requested");
  const input = handoffEventToNoticeInput(requested)!;
  assert.ok(input !== undefined);
  assert.equal(input.stage, "reporting");
  assert.equal(input.ownerSessionId, "o12");
  assert.equal(input.taskId, "t12");
  assert.equal(input.jobId, "job-12");
  assert.equal(input.round, 1);
  assert.equal(input.handoffId, req.handoffId);
  assert.equal(input.summaryBytes, 4096);
  const delivered: any[] = [];
  const notifier = createBackgroundHandoffNotifier({ deliver: (notice) => { delivered.push(notice); } });
  assert.equal(notifier.notify(input), true);
  await flush();
  assert.equal(delivered.length, 1);
  const text = formatBackgroundHandoffNotice(delivered[0]);
  assert.ok(utf8ByteLength(text) <= 4096, "通知正文 ≤ 4096 字节，实际 " + utf8ByteLength(text));
  assert.ok(text.includes("[cohub 交接通知 · 收尾中]"));
  assert.ok(text.includes("交接号 " + req.handoffId));
  assert.ok(text.includes("taskId=t12") && text.includes("jobId=job-12") && text.includes("owner=o12"));
  assert.ok(text.includes("私有通知"), "尾注说明私有边界");
  // 1800 预算（终态通道）
  const small = handoffEventToNoticeInput(requested, { summaryBytes: TERMINAL_HANDOFF_SUMMARY_BYTES })!;
  const notifier2 = createBackgroundHandoffNotifier({ deliver: (notice) => { delivered.push(notice); } });
  notifier2.notify(small);
  await flush();
  const smallText = formatBackgroundHandoffNotice(delivered[delivered.length - 1]);
  assert.ok(utf8ByteLength(smallText) <= 1800, "1800 预算实际 " + utf8ByteLength(smallText));
  // 通知只对 requested/suspended/closed 产出；progress/reported 不产出；无 owner 不产出
  assert.equal(handoffEventToNoticeInput(events.find((e) => e.type === "handoff/reported")), undefined);
  assert.equal(handoffEventToNoticeInput({ ...requested, record: { ...requested.record, ownerSessionId: undefined } }), undefined);
  assert.equal(notifier.stats().recorded, 1);
  assert.equal(notifier.stats().delivered, 1);
});

await check("E2 去重：同 任务|轮次|交接号|阶段 只入账一次；不同阶段各自一条；先存后发", async () => {
  let now = 9_000_000;
  const seenDuringDeliver: boolean[] = [];
  let notifierRef: any;
  const delivered: any[] = [];
  const notifier = createBackgroundHandoffNotifier({
    deliver: (notice) => { seenDuringDeliver.push(notifierRef.hasNotified(notice.dedupeKey)); delivered.push(notice); },
  });
  notifierRef = notifier;
  const base = {
    ownerSessionId: "owner-x", handoffId: "hof:task:tx|r1#1", round: 1, taskId: "tx", reason: "timeout", phase: "reporting",
    reportMissing: true, summary: "摘要", summaryBytes: 4096, at: 1,
  };
  assert.equal(notifier.notify({ ...base, stage: "reporting" }), true);
  await flush();
  assert.equal(notifier.notify({ ...base, stage: "reporting" }), false, "同键重复应抑制");
  assert.equal(notifier.notify({ ...base, stage: "reporting" }), false);
  assert.equal(notifier.notify({ ...base, stage: "suspended" }), true, "不同阶段各自入账");
  assert.equal(notifier.notify({ ...base, stage: "closed" }), true);
  await flush();
  assert.equal(delivered.length, 3);
  assert.deepEqual(seenDuringDeliver, [true, true, true], "先存后发：deliver 被调用时记录已入账");
  assert.equal(notifier.stats().recorded, 3);
  assert.equal(notifier.stats().duplicates, 2);
  // 不同轮次/不同交接号/不同任务各自独立
  assert.equal(notifier.notify({ ...base, stage: "reporting", round: 2 }), true);
  assert.equal(notifier.notify({ ...base, stage: "reporting", handoffId: "hof:task:tx|r1#2" }), true);
  assert.equal(notifier.notify({ ...base, stage: "reporting", taskId: "ty" }), true);
  await flush();
  assert.equal(delivered.length, 6);
  // 无 taskId 时用前台 owner 代位去重
  const fg = { ...base, taskId: undefined, handoffId: "hof:fg:owner-x|child-x|r1#1" };
  assert.equal(notifier.notify({ ...fg, stage: "reporting" }), true);
  assert.equal(notifier.notify({ ...fg, stage: "reporting" }), false);
  // 非法入账字段被拒
  assert.equal(notifier.notify({ ...base, ownerSessionId: "", stage: "reporting", taskId: "tz" }), false);
  assert.equal(notifier.notify({ ...base, handoffId: "", stage: "reporting", taskId: "tz" }), false);
  await flush();
  assert.equal(notifier.stats().delivered, 7);
});

await check("E3 投递失败保留待投、仅已知未投递才重试；送达不明（在途）不重发", async () => {
  let attempts = 0;
  let shouldFail = true;
  const notifier = createBackgroundHandoffNotifier({
    deliver: async () => {
      attempts += 1;
      if (shouldFail) throw new Error("inbox unavailable");
    },
  });
  const base = {
    stage: "suspended" as const, ownerSessionId: "owner-y", handoffId: "hof:task:ty|r1#1", round: 1, taskId: "ty",
    reason: "timeout", phase: "suspended", reportMissing: true, summary: "摘要", summaryBytes: 4096,
  };
  notifier.notify(base);
  await flush();
  assert.equal(notifier.stats().failed, 1);
  assert.equal(notifier.stats().delivered, 0);
  assert.equal(notifier.listPending().length, 1);
  assert.equal(notifier.getRecord(notifier.getNotice("ty|r1|hof:task:ty|r1#1|suspended")!.dedupeKey)!.status, "failed");
  // 重试成功
  shouldFail = false;
  const deliveredNow = await notifier.retryPending();
  assert.equal(deliveredNow, 1);
  assert.equal(notifier.stats().delivered, 1);
  assert.equal(notifier.stats().failed, 0);
  assert.equal(attempts, 2);
  // 再次 retryPending 不重发已送达
  assert.equal(await notifier.retryPending(), 0);
  assert.equal(attempts, 2);

  // 送达不明（deliver 永不落定）：状态 delivering，绝不重发
  let unknownAttempts = 0;
  const stuck = deferred<void>();
  const notifier2 = createBackgroundHandoffNotifier({ deliver: () => { unknownAttempts += 1; return stuck.promise; } });
  notifier2.notify({ ...base, taskId: "tstuck" });
  await flush();
  assert.equal(notifier2.stats().delivering, 1);
  assert.equal(await notifier2.retryPending(), 0, "送达不明不重试");
  assert.equal(unknownAttempts, 1);
  stuck.resolve();
  await flush();
  assert.equal(notifier2.stats().delivered, 1);

  // 无 deliver 通道：保持 pending（notAttempted），retry 不做事
  const notifier3 = createBackgroundHandoffNotifier({});
  notifier3.notify({ ...base, taskId: "tnone" });
  await flush();
  assert.equal(notifier3.stats().notAttempted, 1);
  assert.equal(await notifier3.retryPending(), 0);
  assert.equal(notifier3.listPending().length, 1);
  // dispose 后不再接纳
  notifier3.dispose();
  assert.equal(notifier3.notify({ ...base, taskId: "tnone2" }), false);
});

// ── F. 无响应窗口判定 ───────────────────────────────────────────────────────────────────────

await check("F1 窗口 10 秒：到期前不判、到期才判；只判一次；进展重置并顺延；迟到进展撤回无响应", async () => {
  let now = 10_000_000;
  const hub = createBackgroundHandoffHub({
    now: () => now,
    sendInstruction: () => "m1",
    readSession: () => ({ events: [{ type: "turn/end", seq: 1, data: { reason: { kind: "completed" } } }] }),
  });
  const events: any[] = [];
  hub.subscribe((event) => events.push(event));
  const req = await hub.requestHandoff({ taskId: "t20", ownerSessionId: "o20", childSessionId: "c20", reason: "timeout" });
  const id = req.handoffId;
  assert.equal(hub.getRecord(id)!.deadlineAt, now + 10_000);
  now += 9_999;
  assert.equal(hub.isUnresponsive(id), false);
  assert.equal(hub.tick().length, 0);
  now += 1;
  assert.equal(hub.isUnresponsive(id), true);
  const flagged = hub.tick();
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].unresponsive, true);
  assert.equal(flagged[0].unresponsiveAt, now);
  assert.equal(hub.tick().length, 0, "同一交接只判一次");
  assert.equal(events.filter((e) => e.type === "handoff/unresponsive").length, 1);
  // 迟到进展：撤回无响应并顺延
  now += 1_000;
  hub.observeSessionEvent("c20", { type: "assistant/message", seq: 2, data: { message: { content: [{ type: "text", text: "还在继续处理" }] } } });
  const after = hub.getRecord(id)!;
  assert.equal(after.unresponsive, false, "仍在回应就撤回无响应标记");
  assert.equal(after.progressCount, 1);
  assert.equal(after.deadlineAt, now + 10_000);
  assert.equal(hub.isUnresponsive(id), false);

  // 进展到来重置窗口：t+5s 有进展 → 截止 t+15s
  now += 5_000;
  hub.observeSessionEvent("c20", { type: "tool/call", seq: 3, data: { callId: "c1", name: "read", arguments: "{}" } });
  const rec = hub.getRecord(id)!;
  assert.equal(rec.progressCount, 2);
  assert.equal(rec.deadlineAt, now + 10_000);
  now += 10_000;
  // M2：工具仍在进行中（running）视为在进展，不算无响应证据，窗口顺延
  assert.equal(hub.isUnresponsive(id), false, "在途工具期间不判无响应");
  assert.equal(hub.tick().length, 0, "在途工具期间 tick 不标无响应");
  assert.equal(hub.getRecord(id)!.deadlineAt, now + 10_000, "在途工具期间窗口顺延");
  hub.observeSessionEvent("c20", { type: "tool/result", seq: 4, data: { message: { toolCallId: "c1", content: [{ type: "text", text: "ok" }], isError: false } } });
  now += 10_000;
  assert.equal(hub.tick().length, 1);
  assert.equal(hub.isUnresponsive(id), true);
});

await check("F2 投递失败/未下发/送达不明/无 childId 都不算无响应（不启动窗口、拒绝关闭）", async () => {
  let now = 11_000_000;
  // 投递失败
  const hubFail = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => { throw new Error("inbox closed"); }, readSession: () => ({ events: [{ type: "turn/end", seq: 1, data: { reason: { kind: "completed" } } }] }) });
  const events: any[] = [];
  hubFail.subscribe((event) => events.push(event));
  const f1 = await hubFail.requestHandoff({ taskId: "t21", ownerSessionId: "o21", childSessionId: "c21", reason: "timeout" });
  assert.equal(f1.ok, false);
  const recF = hubFail.getRecord(f1.handoffId)!;
  assert.equal(recF.delivery.status, "failed");
  assert.equal(recF.deliveredAt, undefined);
  assert.equal(recF.deadlineAt, undefined);
  assert.equal(recF.phase, "reporting", "投递失败不挂起/不关闭");
  assert.ok(events.some((e) => e.type === "handoff/delivery-failed"));
  now += 600_000;
  assert.equal(hubFail.isUnresponsive(f1.handoffId), false, "投递失败不是无响应");
  assert.equal(hubFail.tick().length, 0);
  const closeF = await hubFail.closeHandoff(f1.handoffId);
  assert.equal(closeF.ok, false);
  assert.equal(closeF.reason, "not-unresponsive");
  const noticeF = handoffEventToNoticeInput(events.find((e) => e.type === "handoff/requested")!)!;
  assert.equal(noticeF.stage, "delivery-failed", "投递失败走交接受阻通知阶段");

  // 送达不明（下发等待超时）
  const hubUnknown = createBackgroundHandoffHub({
    now: () => now,
    deliveryTimeoutMs: 25,
    sendInstruction: () => new Promise(() => {}),
    readSession: () => ({ events: [{ type: "turn/end", seq: 1, data: { reason: { kind: "completed" } } }] }),
  });
  const u1 = await hubUnknown.requestHandoff({ taskId: "t22", ownerSessionId: "o22", childSessionId: "c22", reason: "timeout" });
  assert.equal(u1.ok, false);
  assert.equal(hubUnknown.getRecord(u1.handoffId)!.delivery.status, "unknown");
  now += 600_000;
  assert.equal(hubUnknown.isUnresponsive(u1.handoffId), false, "送达不明不是无响应");
  assert.equal((await hubUnknown.closeHandoff(u1.handoffId)).reason, "not-unresponsive");

  // 无 childId
  const hubNoChild = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m1", readSession: () => ({ events: [] }) });
  const n1 = await hubNoChild.requestHandoff({ taskId: "t23", ownerSessionId: "o23", reason: "timeout" });
  assert.equal(n1.ok, false);
  assert.equal(hubNoChild.getRecord(n1.handoffId)!.delivery.status, "not-attempted");
  now += 600_000;
  assert.equal(hubNoChild.isUnresponsive(n1.handoffId), false, "无 childId 不是无响应");
  assert.equal((await hubNoChild.closeHandoff(n1.handoffId)).reason, "not-unresponsive");

  // 已收到完整回复：不再判无响应
  const hubDone = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m1", readSession: () => ({ events: [{ type: "turn/end", seq: 1, data: { reason: { kind: "completed" } } }] }) });
  const d1 = await hubDone.requestHandoff({ taskId: "t24", ownerSessionId: "o24", childSessionId: "c24", reason: "timeout" });
  hubDone.reportHandoffReply(d1.handoffId, "交接号 " + d1.handoffId + "\n" + FIVE_REPLY, "explicit");
  now += 600_000;
  assert.equal(hubDone.isUnresponsive(d1.handoffId), false, "完整回复后不判无响应");
  assert.equal(hubDone.tick().length, 0);
});

// F3（M2）：running 工具 = 在途工作，不算无响应证据；窗口到期遇在途工具不判无响应且顺延 deadline；无任何在途工作才判
await check("F3 在途工具（M2）：running 工具期间不判无响应且顺延 deadlineAt；工具结束后窗口到期、无在途工作才判无响应", async () => {
  let now = 10_500_000;
  const hub = createBackgroundHandoffHub({
    now: () => now,
    sendInstruction: () => "m1",
    readSession: () => ({ events: [{ type: "turn/end", seq: 1, data: { reason: { kind: "completed" } } }] }),
  });
  const events: any[] = [];
  hub.subscribe((event) => events.push(event));
  const req = await hub.requestHandoff({ taskId: "t25", ownerSessionId: "o25", childSessionId: "c25", reason: "timeout" });
  const id = req.handoffId;
  const base = now;
  assert.equal(hub.getRecord(id)!.deadlineAt, base + 10_000);
  assert.equal(hub.hasInFlightWork(id), false, "尚无工具调用：无在途工作");

  // 长工具开始（只有 tool/call，没有 tool/result）→ running 工具算在途工作
  hub.observeSessionEvent("c25", { type: "tool/call", seq: 2, data: { callId: "long-call", name: "bash", arguments: JSON.stringify({ command: "bun run build" }) } });
  let rec = hub.getRecord(id)!;
  assert.equal(rec.scene.recentTools.find((t: any) => t.name === "bash")?.status, "running", "tool/call 后工具处于 running");
  assert.equal(hub.hasInFlightWork(id), true, "running 工具算在途工作");

  // 原窗口到期（base+10s）：有在途工具 → 不判无响应，deadlineAt 顺延到 now+10s
  now = base + 10_000;
  assert.equal(hub.isUnresponsive(id), false, "在途工具期间不得判无响应");
  assert.equal(hub.tick().length, 0, "在途工具期间 tick 不得标无响应");
  rec = hub.getRecord(id)!;
  assert.equal(rec.deadlineAt, now + 10_000, "在途工具使 deadlineAt 顺延一个窗口");
  assert.equal(rec.lastProgressAt, now, "顺延时同步刷新最近进展时刻");
  assert.equal(rec.unresponsive, false);
  assert.equal(events.filter((e) => e.type === "handoff/unresponsive").length, 0, "不得发 unresponsive 事件");

  // 远超原截止点但工具仍 running：每次检查都继续顺延，仍不判无响应
  now = base + 35_000;
  assert.equal(hub.hasInFlightWork(id), true);
  assert.equal(hub.isUnresponsive(id), false, "工具仍 running，过期 25s 也不判无响应");
  assert.equal(hub.getRecord(id)!.deadlineAt, now + 10_000, "再次顺延 deadlineAt");
  assert.equal(hub.tick().length, 0);
  assert.equal(events.filter((e) => e.type === "handoff/unresponsive").length, 0);

  // 工具结束（tool/result）：不再有在途工作；tool/result 计为有效进展并重置窗口
  hub.observeSessionEvent("c25", { type: "tool/result", seq: 3, data: { message: { toolCallId: "long-call", content: [{ type: "text", text: "ok" }], isError: false } } });
  assert.equal(hub.hasInFlightWork(id), false, "工具结束后无在途工作");
  rec = hub.getRecord(id)!;
  assert.equal(rec.scene.recentTools.find((t: any) => t.name === "bash")?.status, "ok", "tool/result 后状态落为 ok");
  const afterResult = now;
  assert.equal(rec.deadlineAt, afterResult + 10_000, "工具结果作为进展重置窗口");
  now = afterResult + 9_999;
  assert.equal(hub.isUnresponsive(id), false, "窗口未到期不判");
  assert.equal(hub.tick().length, 0);
  now = afterResult + 10_000;
  assert.equal(hub.isUnresponsive(id), true, "窗口到期且无任何在途工作才判无响应");
  const flagged = hub.tick();
  assert.equal(flagged.length, 1, "此时 tick 才标无响应");
  assert.equal(flagged[0].handoffId, id);
  assert.equal(hub.getRecord(id)!.unresponsive, true);
  assert.equal(events.filter((e) => e.type === "handoff/unresponsive").length, 1);

  // 对照：工具在窗口内就已结束（无在途工作）→ 窗口到期立即判无响应
  let now2 = 20_000_000;
  const hub2 = createBackgroundHandoffHub({
    now: () => now2,
    sendInstruction: () => "m1",
    readSession: () => ({ events: [{ type: "turn/end", seq: 1, data: { reason: { kind: "completed" } } }] }),
  });
  const req2 = await hub2.requestHandoff({ taskId: "t26", ownerSessionId: "o26", childSessionId: "c26", reason: "timeout" });
  hub2.observeSessionEvent("c26", { type: "tool/call", seq: 2, data: { callId: "quick-call", name: "read", arguments: "{}" } });
  hub2.observeSessionEvent("c26", { type: "tool/result", seq: 3, data: { message: { toolCallId: "quick-call", content: [{ type: "text", text: "ok" }], isError: false } } });
  assert.equal(hub2.hasInFlightWork(req2.handoffId), false);
  const d2 = hub2.getRecord(req2.handoffId)!.deadlineAt;
  assert.equal(d2, now2 + 10_000, "工具结果后以当时时刻重置窗口");
  now2 = d2! - 1;
  assert.equal(hub2.isUnresponsive(req2.handoffId), false);
  now2 = d2!;
  assert.equal(hub2.isUnresponsive(req2.handoffId), true, "无在途工作且窗口到期即判无响应");
  assert.equal(hub2.tick().length, 1);
});

// P2（fail-safe）：读不到缓存 / 没有观察通道 / 记录读不到（未知）时，hasInFlightWork 一律按「有在途」返回 true，
// 让上层走挂起交主代理裁决，而不是 fail-open 判成「无在途」落入 force close 强停。
await check("P2 未知/无观察通道按「有在途」处理（fail-safe）：空读、无读取通道、无 childId、未登记 handoffId 均为 true；isUnresponsive 不得据此判无响应也不得改写窗口", async () => {
  // 1) 有读取通道但读回空：没有可用观察通道 → 未知 → true，且窗口到期也不判无响应
  let now = 30_000_000;
  const hubEmpty = createBackgroundHandoffHub({
    now: () => now,
    sendInstruction: () => "m1",
    readSession: () => ({ events: [] }),
  });
  const reqEmpty = await hubEmpty.requestHandoff({ taskId: "t27", ownerSessionId: "o27", childSessionId: "c27", reason: "timeout" });
  assert.equal(reqEmpty.ok, true, "requestHandoff 应成功");
  assert.equal(reqEmpty.record.scene.readStatus, "empty", "空读的现场状态应为 empty");
  assert.equal(hubEmpty.hasInFlightWork(reqEmpty.handoffId), true, "空读没有观察通道：未知必须按有在途处理");
  const emptyDeadline = hubEmpty.getRecord(reqEmpty.handoffId)!.deadlineAt;
  assert.equal(emptyDeadline, now + 10_000, "送达后窗口截止点 = deliveredAt + windowMs");
  now += 10_000;
  assert.equal(hubEmpty.isUnresponsive(reqEmpty.handoffId), false, "无观察通道时窗口到期也不得判无响应");
  assert.equal(hubEmpty.tick().length, 0, "tick 不得标无响应");
  assert.equal(hubEmpty.getRecord(reqEmpty.handoffId)!.deadlineAt, emptyDeadline, "未知（非 running）不得改写 deadlineAt");
  assert.equal(hubEmpty.hasInFlightWork(reqEmpty.handoffId), true, "窗口到期后未知仍按有在途处理（交给挂起而不是强停）");

  // 2) 完全没有 readSession 通道 → 缓存不存在 → 未知 → true
  const hubNoReader = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m1" });
  const reqNoReader = await hubNoReader.requestHandoff({ taskId: "t28", ownerSessionId: "o28", childSessionId: "c28", reason: "timeout", readScene: false });
  assert.equal(hubNoReader.hasInFlightWork(reqNoReader.handoffId), true, "读不到观察缓存：未知必须按有在途处理");

  // 3) 没有 childSessionId（无观察对象）→ 未知 → true
  const hubNoChild = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m1", readSession: () => ({ events: [] }) });
  const reqNoChild = await hubNoChild.requestHandoff({ taskId: "t29", ownerSessionId: "o29", reason: "timeout" });
  assert.equal(hubNoChild.hasInFlightWork(reqNoChild.handoffId), true, "无 childId 无法观察：未知必须按有在途处理");

  // 4) 记录读不到（不存在 / 容量满合成回执 / 已回收）→ 未知 → true，不得 fail-open
  assert.equal(hubEmpty.hasInFlightWork("hof:not-registered"), true, "未登记的 handoffId 无法断言无在途：按有在途处理");
  assert.equal(hubEmpty.hasInFlightWork("hof:capacity-full"), true, "容量满合成回执未登记：按有在途处理");

  // 5) 对照：真正有观察通道（看到过事件）且无 running 工具 → idle → false；有 running 工具 → true
  hubEmpty.observeSessionEvent("c27", { type: "turn/end", seq: 1, data: { reason: { kind: "completed" } } });
  assert.equal(hubEmpty.hasInFlightWork(reqEmpty.handoffId), false, "有观察通道且无 running 工具才是 false");
  hubEmpty.observeSessionEvent("c27", { type: "tool/call", seq: 2, data: { callId: "p2-call", name: "bash", arguments: "{}" } });
  assert.equal(hubEmpty.hasInFlightWork(reqEmpty.handoffId), true, "确有 running 工具：true");
});

// F4（S1）：完整五项交接 → 非强制关闭以 basis="completed" 收口，evidence 注明非强制/非无响应；未完成交接仍是 forced；force 优先
await check("F4 已完成交接（S1）：完整回复后无 force 关闭 basis=completed、evidence 注明非强制非无响应；未完成交接只能 forced；force 覆盖 completed", async () => {
  let now = 11_500_000;
  const closeCalls: any[] = [];
  const hub = createBackgroundHandoffHub({
    now: () => now,
    sendInstruction: () => "m1",
    readSession: () => ({ events: [{ type: "turn/end", seq: 1, data: { reason: { kind: "completed" } } }] }),
    close: (input: any) => { closeCalls.push(input); },
  });
  const events: any[] = [];
  hub.subscribe((event) => events.push(event));

  // (a) 完整五项回复 + 非 force 关闭（窗口远未到期）→ completed
  const reqA = await hub.requestHandoff({ taskId: "t27", ownerSessionId: "o27", childSessionId: "c27", reason: "timeout" });
  const idA = reqA.handoffId;
  const repA = hub.reportHandoffReply(idA, "交接号 " + idA + "\n" + FIVE_REPLY, "explicit");
  assert.equal(repA.ok, true);
  assert.equal(repA.record?.report?.complete, true, "五项齐全");
  assert.equal(hub.isUnresponsive(idA), false, "完整回复后不判无响应");
  const closedA = await hub.closeHandoff(idA);
  assert.equal(closedA.ok, true, "完整交接后无需 force 即可关闭");
  assert.equal(closedA.reused, false);
  assert.equal(closedA.reason, "closed");
  assert.equal(closedA.basis, "completed", "完整交接的关闭依据是 completed");
  const recA = hub.getRecord(idA)!;
  assert.equal(recA.phase, "closed");
  assert.equal(recA.closedBy, "completed");
  assert.equal(recA.stopConfirmed, true);
  assert.equal(recA.reportMissing, false);
  assert.equal(recA.unresponsive, false, "已完成交接不得被标成无响应");
  assert.equal(recA.unresponsiveAt, undefined);
  assert.ok(recA.evidence !== undefined, "关闭前固化证据");
  const noteA = String(recA.evidence?.note ?? "");
  assert.ok(noteA.includes("已收到完整五项交接"), "证据注明已完成交接，实测：" + noteA);
  assert.ok(noteA.includes("非强制停止"), "证据注明非强制，实测：" + noteA);
  assert.ok(noteA.includes("非无响应判定"), "证据注明非无响应判定，实测：" + noteA);
  assert.ok(noteA.includes("缺回复=否"), "证据显示不缺回复，实测：" + noteA);
  assert.equal(closeCalls.length, 1);
  assert.equal(closeCalls[0].basis, "completed", "关闭端口收到的依据是 completed");
  assert.equal(closeCalls[0].reportMissing, false);
  assert.equal(closeCalls[0].childSessionId, "c27");
  assert.ok(events.some((e) => e.type === "handoff/closing"), "发 closing 事件");
  assert.ok(events.some((e) => e.type === "handoff/closed"), "发 closed 事件");
  assert.equal(events.filter((e) => e.type === "handoff/unresponsive").length, 0, "已完成交接不产生无响应事件");

  // (b) 未完成交接（只有部分回复）：非 force 仍被拒绝；force 关闭 basis=forced、证据注明强制
  const reqB = await hub.requestHandoff({ taskId: "t28", ownerSessionId: "o27", childSessionId: "c27", reason: "timeout" });
  const idB = reqB.handoffId;
  hub.reportHandoffReply(idB, "交接号 " + idB + "\n1. 已完成工作：只做了一半", "explicit");
  assert.equal(hub.getRecord(idB)!.report?.complete, false, "未完成交接");
  now += 1_000;
  const refusedB = await hub.closeHandoff(idB);
  assert.equal(refusedB.ok, false, "未完成交接且未判无响应、未 force：不得关闭");
  assert.equal(refusedB.reason, "not-unresponsive");
  assert.equal(closeCalls.length, 1, "被拒绝时不得调用关闭端口");
  const forcedB = await hub.closeHandoff(idB, { force: true, reason: "主代理裁决停止" });
  assert.equal(forcedB.ok, true);
  assert.equal(forcedB.basis, "forced", "未完成交接强制关闭依据是 forced");
  const recB = hub.getRecord(idB)!;
  assert.equal(recB.closedBy, "forced");
  assert.equal(recB.phase, "closed");
  assert.equal(recB.reportMissing, true, "未完成交接标注缺回复");
  assert.equal(recB.unresponsive, false, "force 不是无响应判定");
  const noteB = String(recB.evidence?.note ?? "");
  assert.ok(noteB.includes("主代理明确裁决最终停止（force）"), "强制关闭的证据注明 force，实测：" + noteB);
  assert.ok(noteB.includes("非无响应判定"));
  assert.ok(noteB.includes("缺回复=是"));
  assert.ok(!noteB.includes("已完成交接"), "强制关闭不冒充已完成交接");
  assert.equal(closeCalls.length, 2);
  assert.equal(closeCalls[1].basis, "forced");
  assert.equal(closeCalls[1].reportMissing, true);

  // (c) 完整回复 + force：force 优先，仍为 forced（不是 completed）
  const reqC = await hub.requestHandoff({ taskId: "t29", ownerSessionId: "o27", childSessionId: "c27", reason: "timeout" });
  const idC = reqC.handoffId;
  hub.reportHandoffReply(idC, "交接号 " + idC + "\n" + FIVE_REPLY, "explicit");
  assert.equal(hub.getRecord(idC)!.report?.complete, true);
  const forcedC = await hub.closeHandoff(idC, { force: true, reason: "user cancelled" });
  assert.equal(forcedC.ok, true);
  assert.equal(forcedC.basis, "forced", "force 优先于 completed");
  const recC = hub.getRecord(idC)!;
  assert.equal(recC.closedBy, "forced");
  assert.equal(recC.reportMissing, false);
  const noteC = String(recC.evidence?.note ?? "");
  assert.ok(noteC.includes("主代理明确裁决最终停止（force）"), "force 证据文案，实测：" + noteC);
  assert.ok(!noteC.includes("已完成交接"), "force 不使用 completed 文案");
  assert.equal(closeCalls.length, 3);
  assert.equal(closeCalls[2].basis, "forced");
  assert.equal(closeCalls[2].reportMissing, false);
});

// ── G. 挂起与关闭 ──────────────────────────────────────────────────────────────────────────

await check("G1 挂起：interrupt（keepInbox 由宿主端口保证）→ suspended；不 dispose；端口失败不冒充成功", async () => {
  let now = 12_000_000;
  const suspendCalls: any[] = [];
  const closeCalls: any[] = [];
  let suspendShouldFail = false;
  const hub = createBackgroundHandoffHub({
    now: () => now,
    sendInstruction: () => "m1",
    readSession: () => ({ events: [{ type: "tool/call", seq: 1, data: { callId: "c1", name: "read", arguments: "{}" } }] }),
    suspend: (input) => { suspendCalls.push(input); if (suspendShouldFail) throw new Error("interrupt rejected"); },
    close: (input) => { closeCalls.push(input); },
  });
  const events: any[] = [];
  hub.subscribe((event) => events.push(event));
  const req = await hub.requestHandoff({ taskId: "t30", ownerSessionId: "o30", childSessionId: "c30", reason: "timeout" });
  const id = req.handoffId;
  // 部分回复后挂起：缺项标注、保留可续接性
  hub.reportHandoffReply(id, "交接号 " + id + "\n已完成工作：已完成一半\n剩余事项：还剩一半", "explicit");

  suspendShouldFail = true;
  const failed = await hub.suspendHandoff(id);
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "suspend-failed");
  assert.equal(hub.getRecord(id)!.phase, "reporting", "interrupt 未确认时停在 reporting");
  assert.equal(hub.getRecord(id)!.suspendError?.includes("interrupt rejected"), true);
  assert.equal(suspendCalls.length, 1);

  suspendShouldFail = false;
  const suspended = await hub.suspendHandoff(id);
  assert.equal(suspended.ok, true);
  assert.equal(suspended.reason, "suspended");
  const rec = hub.getRecord(id)!;
  assert.equal(rec.phase, "suspended");
  assert.equal(rec.interrupted, true);
  assert.equal(rec.reportMissing, true, "缺项需标注");
  assert.equal(rec.report?.done, "已完成一半", "部分回复先保存");
  assert.equal(suspendCalls[suspendCalls.length - 1].childSessionId, "c30");
  assert.equal(suspendCalls[suspendCalls.length - 1].ownerSessionId, "o30");
  assert.equal(closeCalls.length, 0, "挂起不得调用关闭/强停");
  assert.ok(events.some((e) => e.type === "handoff/suspended"));
  // 幂等
  const again = await hub.suspendHandoff(id);
  assert.equal(again.reused, true);
  assert.equal(again.reason, "already-suspended");
  assert.equal(suspendCalls.length, 2, "已挂起不重复 interrupt");

  // 挂起后未到期/无 force 不能关闭
  const noForce = await hub.closeHandoff(id);
  assert.equal(noForce.ok, false);
  assert.equal(noForce.reason, "not-unresponsive");
  // 主代理裁决最终停止（force）：basis=forced，先固化证据再强停
  const forced = await hub.closeHandoff(id, { force: true, reason: "user cancelled" });
  assert.equal(forced.ok, true);
  assert.equal(forced.basis, "forced");
  const closed = hub.getRecord(id)!;
  assert.equal(closed.phase, "closed");
  assert.equal(closed.closedBy, "forced");
  assert.equal(closed.stopConfirmed, true);
  assert.equal(closed.reportMissing, true);
  assert.ok(closed.evidence !== undefined && closed.evidence.checkedAt === now, "强停前固化证据");
  assert.equal(closed.evidence?.note.includes("force"), true);
  assert.equal(closeCalls.length, 1);
  assert.equal(closeCalls[0].basis, "forced");
  assert.equal(closeCalls[0].reportMissing, true);
  assert.equal(closeCalls[0].childSessionId, "c30");
  assert.ok(events.some((e) => e.type === "handoff/closing"));
  assert.ok(events.some((e) => e.type === "handoff/closed"));
  // 已关闭幂等
  const againClose = await hub.closeHandoff(id);
  assert.equal(againClose.ok, true);
  assert.equal(againClose.reason, "already-closed");
  assert.equal(closeCalls.length, 1);

  // 子代理已自行结束本轮（naturalEnd）：挂起无需 interrupt
  const hub2 = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m2", readSession: () => ({ events: [] }), suspend: () => { throw new Error("不应调用 interrupt"); } });
  const r2 = await hub2.requestHandoff({ taskId: "t31", ownerSessionId: "o31", childSessionId: "c31", reason: "timeout" });
  hub2.observeSessionEvent("c31", { type: "turn/end", seq: 1, data: { reason: { kind: "aborted" } } });
  const s2 = await hub2.suspendHandoff(r2.handoffId);
  assert.equal(s2.ok, true);
  assert.equal(s2.record!.interrupted, false, "已自然结束本轮无需再中断");
  assert.equal(s2.record!.phase, "suspended");
});

await check("G2 关闭：仅确认持续无响应后强停；停止未确认停在 closing；先固化缺项/时间/证据/原因", async () => {
  let now = 13_000_000;
  const closeCalls: any[] = [];
  let closeShouldFail = true;
  const hub = createBackgroundHandoffHub({
    now: () => now,
    sendInstruction: () => "m1",
    readSession: () => ({ events: [
      { type: "tool/call", seq: 1, data: { callId: "c1", name: "bash", arguments: JSON.stringify({ command: "sleep 999" }) } },
      { type: "tool/result", seq: 2, data: { message: { toolCallId: "c1", content: [{ type: "text", text: "done" }], isError: false } } },
    ] }),
    suspend: () => {},
    close: (input) => { closeCalls.push(input); if (closeShouldFail) throw new Error("child still busy"); },
  });
  const events: any[] = [];
  hub.subscribe((event) => events.push(event));
  const req = await hub.requestHandoff({ taskId: "t32", ownerSessionId: "o32", childSessionId: "c32", reason: "timeout" });
  const id = req.handoffId;
  // 到期前拒绝关闭
  now += 9_000;
  const early = await hub.closeHandoff(id);
  assert.equal(early.ok, false);
  assert.equal(early.reason, "not-unresponsive");
  assert.equal(closeCalls.length, 0, "未到期不得强停");
  // 挂起（interrupt 已发），然后窗口到期确认无响应
  const susp = await hub.suspendHandoff(id);
  assert.equal(susp.ok, true);
  now += 1_000;
  // 挂起状态不是 reporting：isUnresponsive 仅对 reporting；但 force=false 的关闭应拒绝（无无响应判定）
  const noResp = await hub.closeHandoff(id);
  assert.equal(noResp.ok, false);
  assert.equal(noResp.reason, "not-unresponsive");

  // 另一条：保持 reporting，到期后走 unresponsive 关闭
  const req2 = await hub.requestHandoff({ taskId: "t33", ownerSessionId: "o33", childSessionId: "c33", reason: "timeout" });
  const id2 = req2.handoffId;
  now += 10_000;
  const ticked = hub.tick();
  assert.ok(ticked.some((r) => r.handoffId === id2));
  // 关闭端口失败：停在 closing，不冒充已关闭，不丢证据
  const failed = await hub.closeHandoff(id2);
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "close-failed");
  assert.equal(failed.basis, "unresponsive");
  const closing = hub.getRecord(id2)!;
  assert.equal(closing.phase, "closing");
  assert.equal(closing.stopConfirmed, false);
  assert.equal(closing.closedBy, "unresponsive");
  assert.equal(closing.reportMissing, true);
  assert.equal(closing.evidence?.deliveryStatus, "delivered");
  assert.equal(closing.evidence?.windowMs, 10_000);
  assert.ok(closing.evidence?.deadlineAt === 13_010_000 + 10_000, "证据里的窗口截止时间应与记录一致");
  assert.equal(closing.closeError?.includes("child still busy"), true);
  assert.equal(closeCalls.length, 1);
  assert.equal(closeCalls[0].basis, "unresponsive");
  assert.equal(closeCalls[0].reportMissing, true);
  assert.ok(events.some((e) => e.type === "handoff/closing"));
  assert.ok(!events.some((e) => e.type === "handoff/closed"), "停止未确认不得发 closed 事件");
  // 重试关闭（closing 可重试）→ 成功
  closeShouldFail = false;
  const retried = await hub.closeHandoff(id2);
  assert.equal(retried.ok, true);
  assert.equal(retried.reason, "closed");
  assert.equal(retried.basis, "unresponsive");
  const closed = hub.getRecord(id2)!;
  assert.equal(closed.phase, "closed");
  assert.equal(closed.stopConfirmed, true);
  assert.equal(closed.closedAt, now);
  assert.equal(closed.evidence?.progressCount, 0, "发起时回读的既有事件不算进展");
  assert.equal(closed.evidence?.note.includes("缺回复=是"), true);
  assert.equal(closed.evidence?.note.includes("投递=已送达"), true);
  const closedSummary = buildHandoffSummary(closed, { maxBytes: TERMINAL_HANDOFF_SUMMARY_BYTES });
  assert.ok(closedSummary.includes("证据"), "终态摘要含证据字段");
  assert.ok(closedSummary.includes("窗口 10000ms"), "证据字段含窗口时长");
  assert.ok(utf8ByteLength(closedSummary) <= TERMINAL_HANDOFF_SUMMARY_BYTES, "终态摘要 ≤ 1800 字节");
  assert.ok(events.some((e) => e.type === "handoff/closed"));
  // 关闭通知阶段为 closed
  const closedEvent = events.find((e) => e.type === "handoff/closed" && e.record.handoffId === id2)!;
  const notice = handoffEventToNoticeInput(closedEvent)!;
  assert.equal(notice.stage, "closed");
  assert.equal(notice.stopConfirmed, true);
  assert.equal(notice.reportMissing, true);
});

await check("G3 resume → resuming → active（新轮绑定）；非法阶段转移被拒绝；阶段表为私有", async () => {
  let now = 14_000_000;
  const hub = createBackgroundHandoffHub({ now: () => now, sendInstruction: () => "m1", readSession: () => ({ events: [] }), suspend: () => {} });
  const req = await hub.requestHandoff({ taskId: "t34", ownerSessionId: "o34", childSessionId: "c34", reason: "timeout" });
  const id = req.handoffId;
  assert.equal(hub.resumeHandoff(id).ok, false, "reporting 不能直接 resume");
  assert.equal(hub.resumeHandoff(id).reason, "invalid-phase");
  assert.equal(hub.activateHandoff(id).ok, true, "主代理裁决取消交接：reporting→active");
  assert.equal(hub.getRecord(id)!.phase, "active");
  // 再起一轮交接（新 scope 轮次）走 suspended → resuming → active
  const req2 = await hub.requestHandoff({ taskId: "t34", ownerSessionId: "o34", childSessionId: "c34", attempt: 2, reason: "timeout" });
  const id2 = req2.handoffId;
  assert.equal((await hub.suspendHandoff(id2)).ok, true);
  const resumed = hub.resumeHandoff(id2);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.reason, "resuming");
  assert.equal(hub.getRecord(id2)!.phase, "resuming");
  const activated = hub.activateHandoff(id2, { runId: "run-new-2" });
  assert.equal(activated.ok, true);
  assert.equal(activated.reason, "active");
  assert.equal(activated.record!.phase, "active");
  assert.equal(activated.record!.newRunId, "run-new-2");
  assert.equal(hub.getRecord(id2)!.resumedAt, now);
  // 阶段表：private，不触碰冻结 v1
  assert.deepEqual([...HANDOFF_PHASE_TRANSITIONS.closed], []);
  assert.deepEqual([...HANDOFF_PHASE_TRANSITIONS.active], ["reporting", "closing"]);
  assert.ok(!HANDOFF_PHASE_TRANSITIONS.reporting.includes("closed"), "reporting 不能直接 closed（必须先 closing）");
});

// ── H. 私有投递与宿主端口 ────────────────────────────────────────────────────────────────────

function makeHostCtx(options: { ownerStatus?: string; ownerMissing?: boolean; readSession?: (id: string) => unknown; whenIdle?: () => Promise<void> } = {}) {
  const calls: any = { sendMessage: [], interrupt: [], followup: [], steer: [], inject: [], cancel: [], readSession: [] };
  const owner = {
    status: options.ownerStatus ?? "idle",
    followup: (msg: any) => { calls.followup.push(msg); },
    steer: (msg: any) => { calls.steer.push(msg); },
    inject: (msg: any) => { calls.inject.push(msg); },
  };
  const child = {
    cancel: (cause: any, opts: any) => { calls.cancel.push([cause, opts]); },
    whenIdle: options.whenIdle ?? (() => Promise.resolve()),
  };
  const agents = {
    get: (id: string) => {
      if (id === "owner-1") return options.ownerMissing === true ? undefined : owner;
      if (id === "child-1") return child;
      return undefined;
    },
  };
  const subagents = {
    sendMessage: (sender: any, target: string, content: any, opts: any) => {
      calls.sendMessage.push({ sender, target, content, opts });
      return "inbox-msg-9";
    },
    interrupt: (target: string, authority: any) => { calls.interrupt.push({ target, authority }); },
  };
  const ctx = {
    get: (name: string) => {
      if (name === "agents") return agents;
      if (name === "subagents") return subagents;
      if (name === "sessionQuery") return options.readSession === undefined ? undefined : { readSession: options.readSession };
      return undefined;
    },
    logger: { warn: () => {} },
  };
  return { ctx, calls, owner, child };
}

// G4（S4）：宿主端口 stopChild 的 whenIdle 超时不得吞错——interrupt/cancel 已发但未确认停住即抛错；hub 不置为已挂起/已中断/已停
await check("G4 whenIdle 超时（S4）：未确认子会话停住 → suspend-failed 停在 reporting、interrupted 仍 false；close-failed 停在 closing、stopConfirmed false；确认停住后重试才成功", async () => {
  let now = 16_000_000;
  let idleGate: Promise<void> = new Promise<void>(() => {});
  const { ctx, calls, owner } = makeHostCtx({ ownerStatus: "running", whenIdle: () => idleGate });
  const ports = createHostHandoffPorts(ctx, { stopConfirmTimeoutMs: 20 });
  const hub = createBackgroundHandoffHub({
    now: () => now,
    stopConfirmTimeoutMs: 20,
    sendInstruction: ports.sendInstruction,
    suspend: ports.suspend,
    close: ports.close,
    readSession: ports.readSession,
  });
  const events: any[] = [];
  hub.subscribe((event) => events.push(event));
  const req = await hub.requestHandoff({ taskId: "t50", ownerSessionId: "owner-1", childSessionId: "child-1", reason: "timeout" });
  assert.equal(req.ok, true);
  const id = req.handoffId;
  assert.equal(calls.sendMessage.length, 1, "指令已经真实端口下发");
  assert.equal(hub.getRecord(id)!.phase, "reporting");

  // 挂起：interrupt 已发出，但 whenIdle 永不落定 → 20ms 后必须抛错，hub 不得冒充已挂起
  const t0 = Date.now();
  const failed = await hub.suspendHandoff(id);
  const elapsed = Date.now() - t0;
  assert.equal(failed.ok, false, "whenIdle 超时不得返回成功");
  assert.equal(failed.reason, "suspend-failed");
  const errText = String(failed.error ?? hub.getRecord(id)!.suspendError ?? "");
  assert.ok(errText.includes("已发出 interrupt/cancel 但未在 20ms 内确认子会话已停"), "错误需如实说明已发 interrupt 但未在 20ms 内确认停，实测：" + errText);
  assert.ok(elapsed >= 12, "必须真正等到 whenIdle 超时窗口，实测 " + elapsed + "ms");
  assert.ok(elapsed < 1_000, "超时窗口 20ms，不得拖成长等待，实测 " + elapsed + "ms");
  assert.equal(calls.interrupt.length, 1, "已发出一次 interrupt");
  assert.equal(calls.interrupt[0].target, "child-1");
  assert.equal(calls.interrupt[0].authority.kind, "ancestor");
  assert.equal(calls.interrupt[0].authority.agent, owner);
  assert.equal(calls.cancel.length, 0, "有 interrupt 通道时不得改用 cancel/dispose");
  const afterSuspend = hub.getRecord(id)!;
  assert.equal(afterSuspend.phase, "reporting", "未确认停住：不得置为已挂起");
  assert.equal(afterSuspend.interrupted, false, "未确认停住：不得置 interrupted=true");
  assert.equal(afterSuspend.suspendedAt, undefined);
  assert.equal(String(afterSuspend.suspendError ?? "").includes("未在 20ms 内确认子会话已停"), true, "如实记下 suspendError");
  assert.ok(!events.some((e) => e.type === "handoff/suspended"), "未确认停住不得发 suspended 事件");

  // 确认停住（whenIdle 落定）后重试挂起：这次才真正成功
  idleGate = Promise.resolve();
  const susp = await hub.suspendHandoff(id);
  assert.equal(susp.ok, true);
  assert.equal(susp.reason, "suspended");
  assert.equal(hub.getRecord(id)!.phase, "suspended");
  assert.equal(hub.getRecord(id)!.interrupted, true, "确认停住后才标 interrupted");
  assert.equal(hub.getRecord(id)!.suspendError, undefined, "确认停住后清掉 suspendError");
  assert.equal(calls.interrupt.length, 2);
  assert.ok(events.some((e) => e.type === "handoff/suspended"));

  // 关闭：whenIdle 再次超时 → close-failed，停在 closing，不冒充已停/已关闭
  idleGate = new Promise<void>(() => {});
  const forceClose = await hub.closeHandoff(id, { force: true, reason: "主代理裁决停止" });
  assert.equal(forceClose.ok, false, "whenIdle 超时不得返回关闭成功");
  assert.equal(forceClose.reason, "close-failed");
  assert.equal(forceClose.basis, "forced");
  const closeErrText = String(forceClose.error ?? "");
  assert.ok(closeErrText.includes("已发出 interrupt/cancel 但未在 20ms 内确认子会话已停"), "实测：" + closeErrText);
  const closingRec = hub.getRecord(id)!;
  assert.equal(closingRec.phase, "closing", "停止未确认：停在 closing");
  assert.equal(closingRec.stopConfirmed, false, "不得置为已停");
  assert.equal(closingRec.closedBy, "forced");
  assert.equal(closingRec.closedAt, undefined);
  assert.equal(String(closingRec.closeError ?? "").includes("未在 20ms 内确认子会话已停"), true);
  assert.equal(calls.interrupt.length, 3);
  assert.ok(!events.some((e) => e.type === "handoff/closed"), "未确认停住不得发 closed 事件");

  // 确认停住后重试关闭：才真正 closed
  idleGate = Promise.resolve();
  const retried = await hub.closeHandoff(id);
  assert.equal(retried.ok, true);
  assert.equal(retried.reason, "closed");
  assert.equal(retried.basis, "forced");
  const closedRec = hub.getRecord(id)!;
  assert.equal(closedRec.phase, "closed");
  assert.equal(closedRec.stopConfirmed, true);
  assert.equal(closedRec.closeError, undefined, "确认停住后清掉 closeError");
  assert.ok(events.some((e) => e.type === "handoff/closed"));

  // 无 interrupt 通道时的 cancel 兜底同样不吞错：whenIdle 超时抛错
  const fallback = makeHostCtx({ ownerStatus: "running", whenIdle: () => new Promise<void>(() => {}) });
  const ctx2 = { ...fallback.ctx, get: (name: string) => name === "subagents" ? {} : fallback.ctx.get(name) };
  const ports2 = createHostHandoffPorts(ctx2, { stopConfirmTimeoutMs: 15 });
  let rejected: any;
  try {
    await ports2.suspend!({ handoffId: "h", childSessionId: "child-1", ownerSessionId: "owner-1", reason: "timeout", waitMs: 15 });
  } catch (error) {
    rejected = error;
  }
  assert.ok(rejected instanceof Error, "cancel 兜底路径 whenIdle 超时也必须抛错");
  assert.ok(String(rejected?.message ?? "").includes("已发出 interrupt/cancel 但未在 15ms 内确认子会话已停"), "实测：" + String(rejected?.message ?? ""));
  assert.equal(fallback.calls.cancel.length, 1);
  assert.equal(fallback.calls.cancel[0][0].kind, "parent");
  assert.equal(fallback.calls.cancel[0][1].keepInbox, true, "cancel 兜底仍保留 inbox");
});

// G5（S5）：prune 只淘汰已关闭记录；容量满且没有 closed 可淘时明确报错且不登记（不静默删活跃记录）
await check("G5 容量满（S5）：活跃记录不被 prune；满且无 closed 时明确报错、不登记、不下发、不发事件；关闭后重试才淘汰最旧 closed 并登记", async () => {
  let now = 17_000_000;
  const sent: any[] = [];
  const hub = createBackgroundHandoffHub({
    now: () => now,
    maxRecords: 4,
    sendInstruction: (input: any) => { sent.push(input); return "m-" + sent.length; },
    readSession: () => ({ events: [] }),
  });
  const events: any[] = [];
  hub.subscribe((event) => events.push(event));
  const reqs: any[] = [];
  for (const taskId of ["t61", "t62", "t63", "t64"]) {
    const r = await hub.requestHandoff({ taskId, ownerSessionId: "o61", childSessionId: "c61", reason: "timeout" });
    assert.equal(r.ok, true, "前 4 条活跃交接应登记成功：" + taskId);
    reqs.push(r);
  }
  const a = reqs[0];
  const b = reqs[1];
  const c = reqs[2];
  const d = reqs[3];
  assert.equal(sent.length, 4);
  assert.equal(hub.listRecords().length, 4);
  assert.deepEqual(hub.listRecords().map((r: any) => r.taskId), ["t61", "t62", "t63", "t64"]);

  // 容量满且全部活跃：不删任何活跃记录，明确报错、不登记、不下发、不发事件
  const before = events.length;
  const refused = await hub.requestHandoff({ taskId: "t65", ownerSessionId: "o61", childSessionId: "c61", reason: "timeout" });
  assert.equal(refused.ok, false, "满且无 closed 可淘必须明确失败");
  assert.equal(refused.reused, false);
  assert.ok(refused.handoffId.startsWith("hof:capacity-full"), "合成交接号保留 hof:capacity-full 前缀，实测：" + refused.handoffId);
  assert.equal(refused.instruction, "");
  const refusedError = String(refused.error ?? "");
  assert.ok(refusedError.includes("容量已满") && refusedError.includes("没有可淘汰的已关闭记录"), "需明确报容量满原因，实测：" + refusedError);
  assert.ok(refusedError.includes("未创建新交接") && refusedError.includes("已达上限 4"), "实测：" + refusedError);
  assert.equal(refused.record?.phase, "active", "返回的是不落盘的快照，不是已登记记录");
  assert.ok(String(refused.record?.handoffId ?? "").startsWith("hof:capacity-full"), "拒建快照的交接号保留前缀，实测：" + refused.record?.handoffId);
  assert.equal(hub.listRecords().length, 4, "活跃记录一条都不得被删");
  assert.deepEqual(hub.listRecords().map((r: any) => r.taskId), ["t61", "t62", "t63", "t64"]);
  assert.ok(hub.listRecords().every((r: any) => r.phase === "reporting"), "全部活跃记录仍在 reporting");
  assert.equal(hub.getRecord(refused.handoffId), undefined, "拒绝的请求不得登记（合成快照不在表里）");
  assert.ok(hub.listRecords().every((r: any) => !String(r.handoffId).startsWith("hof:capacity-full")), "合成交接号不得进入登记表");
  assert.equal(hub.getRecord("hof:task:t65|r1#1"), undefined, "拒绝的请求不得占序号/登记");
  assert.equal(sent.length, 4, "拒绝时不得下发指令");
  assert.equal(events.length, before, "拒绝时不得发任何交接事件");
  assert.equal(hub.isUnresponsive(a.handoffId), false);

  // 关闭 A 后重试 t65：只淘汰已关闭的 A，其余活跃记录原样保留
  const closedA = await hub.closeHandoff(a.handoffId, { force: true, reason: "主代理裁决停止" });
  assert.equal(closedA.ok, true);
  assert.equal(closedA.basis, "forced");
  now += 1_000;
  const retry = await hub.requestHandoff({ taskId: "t65", ownerSessionId: "o61", childSessionId: "c61", reason: "timeout" });
  assert.equal(retry.ok, true, "有 closed 可淘时新交接应成功");
  assert.equal(retry.handoffId, "hof:task:t65|r1#1", "被拒的请求不占序号");
  assert.equal(sent.length, 5);
  assert.equal(hub.getRecord(a.handoffId), undefined, "最旧的已关闭记录被淘汰");
  const afterRetry = hub.listRecords();
  assert.equal(afterRetry.length, 4);
  assert.deepEqual(afterRetry.map((r: any) => r.taskId), ["t62", "t63", "t64", "t65"]);
  assert.ok(afterRetry.every((r: any) => r.phase === "reporting"), "其余活跃记录仍全部在且未被关闭");
  assert.equal(hub.getRecord(b.handoffId)!.phase, "reporting");
  assert.equal(hub.getRecord(d.handoffId)!.phase, "reporting");

  // 关闭 C（map 中排在活跃的 B 之后）→ 新请求淘汰 C，绝不跳过 B 去删活跃记录
  const closedC = await hub.closeHandoff(c.handoffId, { force: true, reason: "主代理裁决停止" });
  assert.equal(closedC.ok, true);
  now += 1_000;
  const next = await hub.requestHandoff({ taskId: "t66", ownerSessionId: "o61", childSessionId: "c61", reason: "timeout" });
  assert.equal(next.ok, true);
  assert.equal(next.handoffId, "hof:task:t66|r1#1");
  assert.equal(hub.getRecord(c.handoffId), undefined, "已关闭的 C 被淘汰");
  const afterNext = hub.listRecords();
  assert.equal(afterNext.length, 4);
  assert.deepEqual(afterNext.map((r: any) => r.taskId), ["t62", "t64", "t65", "t66"]);
  assert.equal(hub.getRecord(b.handoffId)!.phase, "reporting", "更靠前的活跃 B 不得被删");
  assert.equal(hub.getRecord(d.handoffId)!.phase, "reporting");
  assert.equal(hub.getRecord(retry.handoffId)!.phase, "reporting");
  assert.equal(hub.getRecord(next.handoffId)!.phase, "reporting");
  assert.equal(sent.length, 6);
});

// P5-c：容量满拒建时的降级路径——回执携带可读、有界的现场（partialSummary + scene），供上层交主代理裁决；S5 不变量不变
await check("P5-c 容量满拒建降级：回执 partialSummary ≤1800 字节且含拒建说明 + 观察缓存固化的现场 + 占用概览；不登记/不发事件/不删活跃记录/不做会话回读；无观察缓存时仍给可读摘要", async () => {
  let now = 18_000_000;
  const sent: any[] = [];
  let readCalls = 0;
  const hub = createBackgroundHandoffHub({
    now: () => now,
    maxRecords: 4,
    partialSummaryBytes: 1800,
    sendInstruction: (input: any) => { sent.push(input); return "m-" + sent.length; },
    readSession: () => { readCalls += 1; return { events: [] }; },
  });
  const events: any[] = [];
  hub.subscribe((event) => events.push(event));
  for (const taskId of ["p81", "p82", "p83", "p84"]) {
    const r = await hub.requestHandoff({ taskId, ownerSessionId: "op81", childSessionId: "cp81", reason: "timeout", readScene: false });
    assert.equal(r.ok, true, "前 4 条活跃交接应登记成功：" + taskId);
  }
  assert.equal(readCalls, 0);
  // 被拒请求 c81：先用观察缓存喂入现场（零 IO；拒建路径不得回读会话）
  hub.observeSessionEvent("c81", { type: "tool/call", seq: 1, data: { callId: "p5c-1", name: "bash", arguments: JSON.stringify({ command: "bun run test:all --reporter dot" }) } });
  hub.observeSessionEvent("c81", { type: "tool/result", seq: 2, data: { message: { toolCallId: "p5c-1", content: [{ type: "text", text: "ok\nexit code: 0" }], isError: false } } });
  hub.observeSessionEvent("c81", { type: "assistant/message", seq: 3, data: { message: { content: [{ type: "text", text: "P5C_SCENE_TEXT 已完成 A，正在跑收尾检查" }] } } });
  const before = events.length;
  now += 5_000;
  const refused = await hub.requestHandoff({ taskId: "p85", ownerSessionId: "op85", childSessionId: "c81", reason: "timeout" });
  assert.equal(refused.ok, false, "容量满且无 closed 可淘仍必须明确失败");
  assert.equal(refused.reused, false);
  assert.ok(refused.handoffId.startsWith("hof:capacity-full"), "合成交接号保留 hof:capacity-full 前缀，实测：" + refused.handoffId);
  assert.equal(refused.instruction, "", "降级不改变「拒建不下发指令」");
  const err = String(refused.error ?? "");
  assert.ok(err.includes("容量已满") && err.includes("没有可淘汰的已关闭记录") && err.includes("未创建新交接"), "原拒建原因与子串必须保留：" + err);
  assert.ok(err.includes("partialSummary") && err.includes("主代理裁决"), "error 应指明降级现场所在并交主代理裁决：" + err);
  const rec = refused.record as any;
  assert.equal(rec?.phase, "active");
  assert.ok(String(rec?.handoffId ?? "").startsWith("hof:capacity-full"), "拒建快照的交接号保留前缀，实测：" + rec?.handoffId);
  assert.equal(rec?.taskId, "p85", "降级回执保留被拒请求的 task 绑定");
  assert.equal(rec?.childSessionId, "c81", "降级回执保留被拒请求的 child 绑定");
  const summary = String(rec?.partialSummary ?? "");
  assert.ok(summary.length > 0, "拒建回执必须带可读现场摘要");
  assert.ok(utf8ByteLength(summary) <= 1800, "摘要必须有界 ≤1800 字节，实测 " + utf8ByteLength(summary));
  assert.ok(summary.includes("交接拒建") && summary.includes("容量已满") && summary.includes("未创建新交接"), "摘要需说明拒建原因与实际未创建：" + summary);
  assert.ok(summary.includes("主代理裁决") && summary.includes("不得据此直接强停"), "摘要需给出处置指引：" + summary);
  assert.ok(summary.includes("p85") && summary.includes("c81"), "摘要需标明被拒请求：" + summary);
  assert.ok(summary.includes("hof:task:p81|r1#1") && summary.includes("hof:task:p82|r1#1") && summary.includes("hof:task:p83|r1#1") && summary.includes("hof:task:p84|r1#1"), "占用概览需列出活跃记录：" + summary);
  assert.ok(summary.includes("bash") || summary.includes("P5C_SCENE_TEXT"), "摘要需带观察缓存固化的现场（最近工具或公开正文）：" + summary);
  assert.equal(rec?.scene?.source, "observer", "有观察缓存时 scene 取自缓存");
  assert.equal(rec?.scene?.readStatus, "ok");
  assert.equal(rec?.scene?.observedEvents > 0, true, "scene.observedEvents 应反映观察缓存");
  assert.ok(rec?.scene?.commands?.length > 0, "scene 应带观察缓存里的命令");
  // S5 不变量：不删活跃记录、不登记、不发事件、不下发、不回读会话
  assert.equal(hub.listRecords().length, 4, "活跃记录一条都不得被删");
  assert.deepEqual(hub.listRecords().map((r: any) => r.taskId), ["p81", "p82", "p83", "p84"]);
  assert.ok(hub.listRecords().every((r: any) => r.phase === "reporting"));
  assert.equal(hub.getRecord(refused.handoffId), undefined, "降级摘要只随回执返回，不登记");
  assert.ok(hub.listRecords().every((r: any) => !String(r.handoffId).startsWith("hof:capacity-full")), "合成交接号不得进入登记表");
  assert.equal(hub.getRecord("hof:task:p85|r1#1"), undefined, "被拒请求不占序号");
  assert.equal(events.length, before, "拒建降级不得发任何交接事件");
  assert.equal(sent.length, 4, "拒建降级不得下发指令");
  assert.equal(readCalls, 0, "拒建路径不得做会话回读（只允许零 IO 观察缓存）");
  // 对照：被拒 child 没有任何观察缓存 → 仍给出可读有界摘要（如实说明无观察缓存，不回读会话）
  now += 5_000;
  const refusedNoCache = await hub.requestHandoff({ taskId: "p86", ownerSessionId: "op86", childSessionId: "c84-never-observed", reason: "timeout" });
  assert.equal(refusedNoCache.ok, false);
  assert.ok(refusedNoCache.handoffId.startsWith("hof:capacity-full"), "合成交接号保留 hof:capacity-full 前缀，实测：" + refusedNoCache.handoffId);
  assert.notEqual(refusedNoCache.handoffId, refused.handoffId, "两次拒建的合成交接号必须唯一（并发不共用一个 key）");
  const rec2 = refusedNoCache.record as any;
  const summary2 = String(rec2?.partialSummary ?? "");
  assert.ok(summary2.length > 0 && utf8ByteLength(summary2) <= 1800, "无观察缓存时也必须有可读有界摘要，实测 " + utf8ByteLength(summary2));
  assert.ok(summary2.includes("没有可用的观察缓存") && summary2.includes("主代理裁决"), "无观察缓存须如实说明：" + summary2);
  assert.ok(summary2.includes("p86") && summary2.includes("c84-never-observed"), "摘要需标明被拒请求：" + summary2);
  assert.equal(rec2?.scene?.source, "none");
  assert.equal(rec2?.scene?.readStatus, "not-attempted");
  assert.ok(String(rec2?.scene?.readError ?? "").includes("容量已满"));
  assert.equal(hub.listRecords().length, 4, "无观察缓存时同样不得删活跃记录");
  assert.equal(hub.getRecord(refusedNoCache.handoffId), undefined);
  assert.ok(hub.listRecords().every((r: any) => !String(r.handoffId).startsWith("hof:capacity-full")), "合成交接号不得进入登记表");
  assert.equal(events.length, before);
  assert.equal(sent.length, 4);
  assert.equal(readCalls, 0, "无观察缓存时也不得回读会话");
});

// P5-c2（并发拒建唯一 key）：两个并发拒建各自拿到不同合成交接号；释放表按 handoffId 登记，
// 释放其一不得误释放另一个（旧缺陷：合成常量相同 → Map.set 覆盖，先到期的释放的是后者的 run）。
await check("P5-c2 并发拒建合成交接号唯一：释放表各登记一次，释放其一不误释放另一个、不漏、不双释放", async () => {
  const hub = createBackgroundHandoffHub({
    maxRecords: 4,
    sendInstruction: () => "m-q",
    readSession: () => ({ events: [] }),
  });
  for (const taskId of ["q81", "q82", "q83", "q84"]) {
    const r = await hub.requestHandoff({ taskId, ownerSessionId: "oq81", childSessionId: "cq81", reason: "timeout", readScene: false });
    assert.equal(r.ok, true, "前 4 条活跃交接应登记成功：" + taskId);
  }
  // 两个并发拒建：同一轮次、甚至同一 task，也必须拿到不同交接号
  const [r1, r2] = await Promise.all([
    hub.requestHandoff({ taskId: "q85", ownerSessionId: "oq85", childSessionId: "c-q1", reason: "timeout" }),
    hub.requestHandoff({ taskId: "q85", ownerSessionId: "oq85", childSessionId: "c-q2", reason: "timeout" }),
  ]);
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  assert.ok(r1.handoffId.startsWith("hof:capacity-full"), "实测：" + r1.handoffId);
  assert.ok(r2.handoffId.startsWith("hof:capacity-full"), "实测：" + r2.handoffId);
  assert.notEqual(r1.handoffId, r2.handoffId, "并发拒建必须各有唯一合成交接号（旧缺陷：都为 hof:capacity-full）");
  // 模拟两个并发 hold 各自登记自己的 run 释放
  const released: string[] = [];
  registerSuspendedRunRelease(r1.handoffId, () => { released.push("run-1"); });
  registerSuspendedRunRelease(r2.handoffId, () => { released.push("run-2"); });
  releaseSuspendedRun(r2.handoffId, "verdict-expired-unregistered");
  assert.deepEqual(released, ["run-2"], "释放第二个只释放它自己的 run（不误释放第一个）");
  releaseSuspendedRun(r2.handoffId, "verdict-expired-unregistered");
  assert.deepEqual(released, ["run-2"], "重复释放幂等（不双释放）");
  releaseSuspendedRun(r1.handoffId, "verdict-expired-unregistered");
  assert.deepEqual(released, ["run-2", "run-1"], "第一个的 run 仍被保留并可随后释放（不漏）");
  releaseSuspendedRun(r1.handoffId, "verdict-expired-unregistered");
  assert.deepEqual(released, ["run-2", "run-1"], "再次释放仍幂等");
  assert.equal(hub.listRecords().length, 4, "拒建不改动登记表");
});

await check("H1 deliverBackgroundHandoffNotice：owner 空闲走 followup、忙走 steer；source.kind=cohub-handoff-notice；owner 缺失抛错", async () => {
  const { ctx, calls } = makeHostCtx({ ownerStatus: "idle" });
  const notice: any = {
    noticeId: "bgh:tx|r1|hof:task:tx|r1#1|suspended",
    dedupeKey: "tx|r1|hof:task:tx|r1#1|suspended",
    stage: "suspended",
    taskId: "tx",
    jobId: "job-x",
    ownerSessionId: "owner-1",
    round: 1,
    handoffId: "hof:task:tx|r1#1",
    reason: "timeout",
    phase: "suspended",
    reportMissing: true,
    stopConfirmed: false,
    summary: "摘要正文",
    summaryBytes: 4096,
    at: 1,
  };
  const idleResult = deliverBackgroundHandoffNotice(ctx, notice);
  assert.equal(idleResult.mode, "followup");
  assert.equal(calls.followup.length, 1);
  assert.equal(calls.steer.length, 0);
  const msg = calls.followup[0];
  assert.equal(msg.source.kind, "cohub-handoff-notice");
  assert.equal(msg.source.noticeId, notice.noticeId);
  assert.equal(msg.content[0].type, "text");
  assert.ok(msg.content[0].text.includes("[cohub 交接通知 · 已挂起待裁决]"));
  assert.ok(utf8ByteLength(msg.content[0].text) <= 4096);

  const busy = makeHostCtx({ ownerStatus: "running" });
  const busyResult = deliverBackgroundHandoffNotice(busy.ctx, notice);
  assert.equal(busyResult.mode, "steer");
  assert.equal(busy.calls.steer.length, 1);
  assert.equal(busy.calls.followup.length, 0);

  const missing = makeHostCtx({ ownerMissing: true });
  assert.throws(() => deliverBackgroundHandoffNotice(missing.ctx, notice), /owner 会话不可用/);
});

await check("H2 createHostHandoffPorts：sendMessage(sender, child, content, {signal})；suspend/close 走 subagents.interrupt(kind:ancestor) 且不 dispose", async () => {
  const { ctx, calls, owner } = makeHostCtx({
    ownerStatus: "running",
    readSession: (id: string) => { calls.readSession.push(id); return { events: [{ type: "turn/end", seq: 1, data: { reason: { kind: "completed" } } }] }; },
  });
  const ports = createHostHandoffPorts(ctx);
  assert.equal(typeof ports.sendInstruction, "function");
  assert.equal(typeof ports.suspend, "function");
  assert.equal(typeof ports.close, "function");
  assert.equal(typeof ports.readSession, "function");
  const returned = await ports.sendInstruction!({ handoffId: "hof:task:tx|r1#1", childSessionId: "child-1", ownerSessionId: "owner-1", round: 1, reason: "timeout", text: "五项交接指令" });
  assert.equal(returned, "inbox-msg-9");
  assert.equal(calls.sendMessage.length, 1);
  assert.equal(calls.sendMessage[0].sender, owner, "sender 必须是精确 live owner Agent");
  assert.equal(calls.sendMessage[0].target, "child-1");
  assert.equal(calls.sendMessage[0].content[0].type, "text");
  assert.equal(calls.sendMessage[0].content[0].text, "五项交接指令");
  assert.ok(calls.sendMessage[0].opts.signal instanceof AbortSignal, "sendMessage 必须带 signal");
  assert.equal(typeof ports.readSession!("child-1"), "object");
  assert.deepEqual(calls.readSession, ["child-1"]);

  // suspend：interrupt(kind ancestor)，不 dispose、不 cancel
  await ports.suspend!({ handoffId: "hof:task:tx|r1#1", childSessionId: "child-1", ownerSessionId: "owner-1", reason: "timeout", waitMs: 50 });
  assert.equal(calls.interrupt.length, 1);
  assert.equal(calls.interrupt[0].target, "child-1");
  assert.equal(calls.interrupt[0].authority.kind, "ancestor");
  assert.equal(calls.interrupt[0].authority.agent, owner);
  assert.equal(calls.cancel.length, 0, "有 interrupt 通道时不走 agent.cancel 兜底");
  // close：同样只 interrupt，不 dispose、不 cancel({kind:"disposed"})
  await ports.close!({ handoffId: "hof:task:tx|r1#1", childSessionId: "child-1", ownerSessionId: "owner-1", reason: "timeout", reportMissing: true, basis: "unresponsive", waitMs: 50 });
  assert.equal(calls.interrupt.length, 2);
  assert.equal(calls.cancel.length, 0);
  assert.ok(!JSON.stringify(calls).includes("disposed"), "不得 dispose 子代理");

  // 无 interrupt 通道时退回 child.cancel({kind:"parent"}, {keepInbox:true})；仍不 dispose
  const fallback = makeHostCtx({ ownerStatus: "running" });
  const ctx2 = { ...fallback.ctx, get: (name: string) => name === "subagents" ? {} : fallback.ctx.get(name) };
  const ports2 = createHostHandoffPorts(ctx2);
  await ports2.suspend!({ handoffId: "h", childSessionId: "child-1", ownerSessionId: "owner-1", reason: "timeout", waitMs: 50 });
  assert.equal(fallback.calls.cancel.length, 1);
  assert.equal(fallback.calls.cancel[0][0].kind, "parent");
  assert.equal(fallback.calls.cancel[0][1].keepInbox, true, "挂起必须 keepInbox:true");

  // owner 不在线：sendInstruction 抛错（由协调器记为投递失败，不算无响应）
  const offline = makeHostCtx({ ownerMissing: true });
  const ports3 = createHostHandoffPorts(offline.ctx);
  await assert.rejects(async () => { await ports3.sendInstruction!({ handoffId: "h", childSessionId: "child-1", ownerSessionId: "owner-1", round: 1, reason: "timeout", text: "x" }); }, /owner 会话不在线/);
});

await check("H3 createCohubBackgroundHandoffHub：真实 ctx 构建，端到端 下发→回报→挂起→到期→关闭→通知投递 owner inbox", async () => {
  let now = 15_000_000;
  const { ctx, calls } = makeHostCtx({
    ownerStatus: "running",
    readSession: () => ({ events: [{ type: "tool/call", seq: 1, data: { callId: "c1", name: "bash", arguments: JSON.stringify({ command: "sleep 30" }) } }] }),
  });
  const hub = createCohubBackgroundHandoffHub(ctx, {
    now: () => now,
    resolveOwner: (taskId) => taskId === "t40" ? { ownerSessionId: "owner-1", jobId: "job-40", attempt: 1, dispatchId: "d-40", childSessionId: "child-1", runId: "run-40", skill: "co-fixer", title: "实现" } : undefined,
  });
  assert.equal(typeof COHUB_BACKGROUND_HANDOFF_SERVICE, "string");
  assert.equal(typeof COHUB_BACKGROUND_HANDOFF_NOTICES_SERVICE, "string");
  assert.equal(hub.unresponsiveWindowMs, 10_000);
  assert.equal(hub.summaryBytes, 4096);

  // lifecycle 风格事件先到：绑定真实 owner
  hub.observeBackgroundEvent({ type: "background/task-created", taskId: "t40", ownerSessionId: "owner-1", jobId: "job-40", attempt: 1, dispatchId: "d-40", skill: "co-fixer", title: "实现", childSessionId: "child-1", runId: "run-40" });
  // 通知器：先存后发，deliver 走真实 owner inbox
  const deliveredNotices: any[] = [];
  const notifier = createBackgroundHandoffNotifier({
    deliver: (notice) => {
      const result = deliverBackgroundHandoffNotice(ctx, notice);
      deliveredNotices.push({ notice, mode: result.mode });
    },
  });
  hub.subscribe((event) => {
    const input = handoffEventToNoticeInput(event);
    if (input !== undefined) notifier.notify(input);
  });

  const req = await hub.requestHandoff({ taskId: "t40", reason: "timeout" });
  assert.equal(req.ok, true);
  assert.equal(calls.sendMessage.length, 1, "真实端口下发交接指令");
  assert.equal(calls.sendMessage[0].target, "child-1");
  const rec = hub.getRecord(req.handoffId)!;
  assert.equal(rec.ownerSessionId, "owner-1", "真实 owner 来自 lifecycle 绑定");
  assert.equal(rec.jobId, "job-40");
  assert.equal(rec.childSessionId, "child-1");
  await flush();
  assert.equal(deliveredNotices.length, 1, "收尾中快照已投递");
  assert.equal(deliveredNotices[0].mode, "steer", "owner 忙 → steer");
  assert.equal(deliveredNotices[0].notice.stage, "reporting");

  // 子代理回应（观察器事件）→ 挂起 → 投递可裁决摘要
  hub.observeSessionEvent("child-1", { type: "assistant/message", seq: 5, data: { message: { content: [{ type: "text", text: "交接号 " + req.handoffId + "\n已完成工作：完成了 A\n当前步骤：在跑命令\n剩余事项：还剩 B\n文件与命令现场：src/a.ts 已写入；sleep 运行中\n后续建议：先看命令输出" }] } } });
  assert.equal(hub.getRecord(req.handoffId)!.report?.complete, true);
  now += 2_000;
  const susp = await hub.suspendHandoff(req.handoffId);
  assert.equal(susp.ok, true);
  assert.equal(calls.interrupt.length, 1, "挂起走 subagents.interrupt（keepInbox:true 由宿主保证）");
  assert.equal(calls.cancel.length, 0);
  await flush();
  assert.equal(deliveredNotices.length, 2);
  assert.equal(deliveredNotices[1].notice.stage, "suspended");
  assert.ok(formatBackgroundHandoffNotice(deliveredNotices[1].notice).includes("已挂起待裁决"));
  assert.equal(notifier.stats().recorded, 2);
  assert.equal(notifier.stats().delivered, 2);

  // 主代理裁决最终停止 → 关闭通知（第 3 条，按阶段去重）
  const closed = await hub.closeHandoff(req.handoffId, { force: true, reason: "主代理裁决停止" });
  assert.equal(closed.ok, true);
  assert.equal(calls.interrupt.length, 2, "关闭只再 interrupt，不 dispose");
  await flush();
  assert.equal(deliveredNotices.length, 3);
  assert.equal(deliveredNotices[2].notice.stage, "closed");
  const finalText = formatBackgroundHandoffNotice(deliveredNotices[2].notice);
  assert.ok(utf8ByteLength(finalText) <= 4096);
  assert.ok(finalText.includes("交接·已完成工作: 完成了 A"), "最终摘要应保留子代理自报内容");
  assert.equal(notifier.stats().recorded, 3);
  // 重复事件不产生新通知
  hub.observeSessionEvent("child-1", { type: "assistant/message", seq: 5, data: { message: { content: [{ type: "text", text: "重复" }] } } });
  await flush();
  assert.equal(deliveredNotices.length, 3);
  assert.equal(notifier.stats().duplicates, 0);
  hub.dispose();
  notifier.dispose();
});

await check("G-cancel 主动取消交接（reason=cancel）：closeHandoff 收口不挂起、closed 摘要标明取消收口与按 cancelled 结算", async () => {
  const suspendCalls: any[] = [];
  const closeCalls: any[] = [];
  const hub = createBackgroundHandoffHub({
    unresponsiveWindowMs: 10_000,
    verdictBudgetMs: 60_000,
    sendInstruction: () => "m-cancel-1",
    readSession: () => ({ events: [] }),
    suspend: (input) => { suspendCalls.push(input); },
    close: (input) => { closeCalls.push(input); },
  });
  const stages: string[] = [];
  let closedText = "";
  // 与生产一致：handoffEventToNoticeInput 产出私有通知入账输入，经 notifier 入账补齐 noticeId/dedupeKey 后再格式化。
  const notifier = createBackgroundHandoffNotifier({ autoRetry: false, deliver: () => {} });
  notifier.on((notice) => {
    if (notice.stage === "closed") closedText = formatBackgroundHandoffNotice(notice);
  });
  hub.subscribe((ev: any) => {
    const input = handoffEventToNoticeInput(ev, { summaryBytes: DEFAULT_HANDOFF_SUMMARY_BYTES });
    if (input !== undefined) {
      stages.push(input.stage);
      notifier.notify(input);
    }
  });
  assert.equal(DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS, 10_000, "默认无响应窗口保持 10 秒");
  const req = await hub.requestHandoff({
    taskId: "t-cancel-1",
    round: 1,
    ownerSessionId: "owner-c",
    childSessionId: "child-c",
    reason: "cancel",
  });
  assert.equal(req.ok, true);
  hub.observeSessionEvent("child-c", { type: "tool/call", seq: 1, data: { callId: "k1", name: "bash", arguments: JSON.stringify({ command: "ls -la" }) } });
  hub.observeSessionEvent("child-c", { type: "tool/result", seq: 2, data: { message: { toolCallId: "k1", content: [{ type: "text", text: "a.txt" }] } } });
  hub.observeSessionEvent("child-c", { type: "turn/end", seq: 3, data: { reason: { kind: "error", error: { code: "UPSTREAM_RESET", message: "连接被重置" } } } });

  // 主动取消不经过 suspend，直接 closeHandoff（force 收口通道，basis 仍是 closed 允许的枚举值）
  const closed: any = await hub.closeHandoff(req.handoffId, { force: true, reason: "主动取消后台任务" });
  assert.equal(closed.ok, true);
  assert.equal(closed.basis, "forced");
  assert.equal(closed.record.phase, "closed");
  assert.equal(suspendCalls.length, 0, "取消交接绝不调 suspend");
  assert.equal(closeCalls.length, 1);
  assert.ok(String(closed.record.evidence.note).includes("主动取消交接（cancel）"), "证据 note 准确说明主动取消而非无响应判定");
  assert.ok(String(closed.record.evidence.note).includes("不挂起待裁决"));
  assert.deepEqual(stages, ["reporting", "closed"], "取消交接只产 reporting 与 closed 通知，不产 suspended/closing 通知");
  assert.ok(closedText.includes("已最终停止"), "closed 通知用终态标题");
  assert.ok(closedText.includes("原因 cancel"), "摘要记录原因 cancel");
  assert.ok(closedText.includes("主动取消已收口"), "closed 摘要尾注标明主动取消收口");
  assert.ok(closedText.includes("任务按 cancelled 结算"), "closed 摘要尾注说明终态 cancelled");
  assert.ok(!closedText.includes("已挂起待裁决"), "取消摘要不得误导为挂起待裁决");
  notifier.dispose();
  hub.dispose();
});

console.log("\nhandoff-delivery: " + passed + " passed, " + failures.length + " failed");
if (failures.length > 0) {
  for (const failure of failures) console.log("  FAIL " + failure);
  process.exit(1);
}
