// test/deliverable.ts —— 固定交付文件（deliverable）与预算展示层裁剪单测
//
// 覆盖：
//   ① taskId 消毒：`../` `/` 空格 反斜杠 中文 连续点 空值 → 恒匹配 ^[A-Za-z0-9._-]+$，不越界、不为 . / ..
//   ② attempt 归一与文件名：`<safe>#<attempt>.md`，不含任何路径分隔符，不产生 `..`
//   ③ deliverablePathFor：有 workspace → `<ws>/.cohub/deliverables/...`；无 workspace → degraded:true
//      （路径落 DSH 主目录 `<dshHome>/cohub/deliverables/...`，用 DSH_HOME 夹具避免碰真实主目录）
//   ④ writeDeliverable 成功路径：文件存在、内容 = 固定头部（HTML 注释）+ 空行 + 原样正文、
//      bytes === Buffer.byteLength、不留 .tmp-*、路径不越界、成功不告警
//   ⑤ 缺省字段 / 覆盖写（同 taskId+attempt）/ 非法 attempt / Date writtenAt / 大正文不裁剪
//   ⑥ 写失败 fail-soft：workspace 指向普通文件 / `.cohub` 是普通文件 → 不抛异常，exists:false + error + onWarn
//   ⑦ buildDeliverableHeader（字段齐全 / oneLine 单行化打断 `-->`）、formatDeliverableReceiptLine
//      （成功 / 降级 / 失败 / 未传 / 不含换行）、deliverablePromptDigest（16 位 sha256 前缀）
//   ⑧ result-budget：applyResultBudget 传 deliverablePath → 含「展示层裁剪（非模型截断）」+ 交付文件路径；
//      不传仍含该说明 + 全文 locator；managed 路径不出现路径、改用 jobId / nextOffset / 不可读回文案；
//      未超预算逐字不变；planResultBudget；文本不超过 maxChars
//   ⑨ resolveDeliverableWorkspace：workingDirectory 服务优先 → header.cwd/workingDirectory/projectPath
//      → 无（只认绝对路径，服务抛错回落）
//   ⑩ 静态接线守卫：delegate / delegate_batch / index / background-notice 的交付文件接线在位
//   ⑪ background-notice：normalizeBackgroundDeliverable / formatDeliverableNoticeLine 宽松归一
//
// 用法：node --no-warnings test/deliverable.ts（node >= 24 类型剥离；不依赖 lib/ 构建产物）
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DELIVERABLE_HEADER_VERSION,
  buildDeliverableHeader,
  deliverableFileName,
  deliverablePathFor,
  deliverablePromptDigest,
  formatDeliverableReceiptLine,
  normalizeDeliverableAttempt,
  resolveDeliverableWorkspace,
  sanitizeDeliverableTaskId,
  writeDeliverable,
} from "../src/deliverable.ts";
import {
  RESULT_BUDGET_DISPLAY_NOTE,
  applyResultBudget,
  planResultBudget,
} from "../src/result-budget.ts";
import {
  formatDeliverableNoticeLine,
  normalizeBackgroundDeliverable,
} from "../src/background-notice.ts";

let pass = 0;
let fail = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log("  " + name + ": PASS");
    pass++;
  } catch (error) {
    console.log("  " + name + ": FAIL — " + (error instanceof Error ? error.message : String(error)));
    fail++;
  }
}

const bases: string[] = [];
function newBase(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deliverable-test-"));
  bases.push(dir);
  return dir;
}
const exists = (p: string) => fs.existsSync(p);
const SAFE_RE = /^[A-Za-z0-9._-]+$/;

/** 在给定 DSH_HOME 下执行（dshHomePath 每次调用现读 env）；finally 恢复原值 */
function withDshHome<T>(home: string, fn: () => T): T {
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
}

/** 目录里残留的 .tmp-* 文件（原子写必须清理干净） */
function tmpLeftovers(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((name) => name.includes(".tmp"));
  } catch {
    return [];
  }
}

// ---- 用例 1：taskId 消毒 ----
{
  console.log("===== 用例 1：taskId 消毒（不越界、不为 . / ..、不空） =====");
  await check("安全 taskId 原样保留（task-1 / abc_2.3 / A1）", () => {
    assert.equal(sanitizeDeliverableTaskId("task-1"), "task-1");
    assert.equal(sanitizeDeliverableTaskId("abc_2.3"), "abc_2.3");
    assert.equal(sanitizeDeliverableTaskId("A1"), "A1");
  });
  await check("`../etc/passwd` 消毒后不含 `/` 与 `..`，且保留主干信息（etc / passwd）", () => {
    const safe = sanitizeDeliverableTaskId("../etc/passwd");
    assert.equal(safe, "_etc_passwd");
    assert.ok(!safe.includes("/"), "不得含路径分隔符：" + safe);
    assert.ok(!safe.includes(".."), "不得含 ..：" + safe);
    assert.ok(safe.includes("etc") && safe.includes("passwd"), "主干信息不应丢：" + safe);
  });
  await check("`./ai` / `../../` 归一（输出不为 `.` / `..` / 空）", () => {
    assert.equal(sanitizeDeliverableTaskId("./ai"), "_ai");
    assert.equal(sanitizeDeliverableTaskId("../../"), "_");
    for (const input of ["./ai", "../../", ".", ".."]) {
      const safe = sanitizeDeliverableTaskId(input);
      assert.ok(safe !== "." && safe !== ".." && safe.length > 0, input + " → " + safe);
    }
  });
  await check("空格 / 反斜杠 / `#` 一律换成下划线（my task / a\\b / task#1）", () => {
    assert.equal(sanitizeDeliverableTaskId("my task"), "my_task");
    assert.equal(sanitizeDeliverableTaskId("a\\b"), "a_b");
    assert.equal(sanitizeDeliverableTaskId("task#1"), "task_1");
  });
  await check("连续点归一与首尾点归一（task.. / a..b / ... / .hidden）", () => {
    assert.equal(sanitizeDeliverableTaskId("task.."), "task_");
    assert.equal(sanitizeDeliverableTaskId("a..b"), "a_b");
    assert.equal(sanitizeDeliverableTaskId("..."), "_");
    assert.equal(sanitizeDeliverableTaskId(".hidden"), "_hidden");
  });
  await check("中文等非 ASCII 换下划线且不丢后缀（任务一/二 → `_`；任务-task 保留 -task）", () => {
    assert.equal(sanitizeDeliverableTaskId("任务一/二"), "_");
    const mixed = sanitizeDeliverableTaskId("任务-task");
    assert.ok(mixed.includes("-task"), "ASCII 主干不应丢：" + mixed);
    assert.ok(SAFE_RE.test(mixed), "只留安全字符：" + mixed);
  });
  await check("空 / undefined / null → `task`；数字宽松转字符串（123 → 123）", () => {
    assert.equal(sanitizeDeliverableTaskId(""), "task");
    assert.equal(sanitizeDeliverableTaskId(undefined), "task");
    assert.equal(sanitizeDeliverableTaskId(null), "task");
    assert.equal(sanitizeDeliverableTaskId(123), "123");
  });
  await check("任意输入恒匹配 ^[A-Za-z0-9._-]+$ 且不为 . / .. / 空", () => {
    const inputs: unknown[] = [
      "../..", "////", "C:\\Windows\\System32", "a/b/c", "  ..  ", "任务 #1/2", "..\\..",
      "%2e%2e%2f", "a\u0000b", "x".repeat(500), "...", ".", "\t\n", "{}", "[]",
    ];
    for (const input of inputs) {
      const safe = sanitizeDeliverableTaskId(input);
      assert.ok(SAFE_RE.test(safe), JSON.stringify(input) + " → " + safe + " 含非法字符");
      assert.ok(safe !== "." && safe !== ".." && safe.length > 0, JSON.stringify(input) + " → " + safe);
      assert.ok(!safe.includes(".."), JSON.stringify(input) + " → " + safe + " 含 ..");
    }
  });
}

// ---- 用例 2：attempt 归一与交付文件名 ----
{
  console.log("===== 用例 2：attempt 归一与交付文件名（<safe>#<attempt>.md） =====");
  await check("normalizeDeliverableAttempt：0 / 负数 / NaN / undefined → 1；2.9 → 2；\"3\" → 3", () => {
    assert.equal(normalizeDeliverableAttempt(0), 1);
    assert.equal(normalizeDeliverableAttempt(-5), 1);
    assert.equal(normalizeDeliverableAttempt(Number.NaN), 1);
    assert.equal(normalizeDeliverableAttempt(undefined), 1);
    assert.equal(normalizeDeliverableAttempt(null), 1);
    assert.equal(normalizeDeliverableAttempt(2.9), 2);
    assert.equal(normalizeDeliverableAttempt("3"), 3);
    assert.equal(normalizeDeliverableAttempt(1), 1);
  });
  await check("deliverableFileName：`<safe>#<attempt>.md`，attempt 后缀正确且不含路径分隔符", () => {
    assert.equal(deliverableFileName("task-1", 1), "task-1#1.md");
    assert.equal(deliverableFileName("task-1", 2), "task-1#2.md");
    assert.equal(deliverableFileName("任务 #1/2", 2), "_1_2#2.md");
    for (const [taskId, attempt] of [["../etc/passwd", 1], ["任务 #1/2", 2], ["a b", "3"], ["x", 0]] as Array<[string, unknown]>) {
      const name = deliverableFileName(taskId, attempt);
      assert.ok(name.endsWith("#" + normalizeDeliverableAttempt(attempt) + ".md"), name);
      assert.ok(!name.includes("/") && !name.includes("\\"), "不得含分隔符：" + name);
      assert.ok(!name.includes(".."), "不得含 ..：" + name);
      assert.equal(path.basename(name), name, "文件名本身不得是路径：" + name);
    }
  });
  await check("taskId 为 `..` / `../..` 时文件名仍不含 `..`（不可能穿越目录）", () => {
    for (const taskId of ["..", "../..", "a/../b"]) {
      const name = deliverableFileName(taskId, 1);
      assert.ok(!name.includes(".."), taskId + " → " + name);
      assert.ok(!name.includes("/"), taskId + " → " + name);
    }
  });
}

// ---- 用例 3：deliverablePathFor（workspace / 降级） ----
{
  console.log("===== 用例 3：deliverablePathFor（有 workspace / 无 workspace 降级） =====");
  await check("有 workspace → `<ws>/.cohub/deliverables/<file>`，degraded=false", () => {
    const ws = "/tmp/ws-deliverable-a";
    const loc = deliverablePathFor(ws, "task/1", 1);
    assert.equal(loc.degraded, false);
    assert.equal(loc.path, path.join(ws, ".cohub", "deliverables", "task_1#1.md"));
    assert.equal(path.basename(loc.path), deliverableFileName("task/1", 1));
  });
  await check("workspace 首尾空白被裁掉后仍按 workspace 口径落盘（degraded=false）", () => {
    const loc = deliverablePathFor("  /tmp/ws-deliverable-b  ", "t1", 2);
    assert.equal(loc.degraded, false);
    assert.equal(loc.path, path.join("/tmp/ws-deliverable-b", ".cohub", "deliverables", "t1#2.md"));
  });
  await check("无 workspace（null / undefined / 空串 / 空白）→ degraded=true 且路径落 DSH 主目录 cohub/deliverables", () => {
    const home = newBase();
    withDshHome(home, () => {
      for (const ws of [null, undefined, "", "   "] as Array<string | null | undefined>) {
        const loc = deliverablePathFor(ws, "t/1", 1);
        assert.equal(loc.degraded, true, JSON.stringify(ws) + " 应降级");
        assert.equal(loc.path, path.join(home, "cohub", "deliverables", "t_1#1.md"));
        assert.ok(loc.path.includes("deliverables") && loc.path.includes("cohub"), "降级路径应含 cohub/deliverables：" + loc.path);
      }
    });
  });
  await check("降级路径同样绝对、文件名与 attempt 后缀同口径，且不含 `..` 路径段", () => {
    const home = newBase();
    withDshHome(home, () => {
      const loc = deliverablePathFor(undefined, "../x", 3);
      assert.ok(path.isAbsolute(loc.path), "应为绝对路径：" + loc.path);
      assert.equal(path.basename(loc.path), deliverableFileName("../x", 3));
      assert.ok(!loc.path.split(path.sep).includes(".."), "不得含 .. 段：" + loc.path);
    });
  });
  await check("deliverablePathFor 不创建目录（纯计算，无副作用）", () => {
    const ws = newBase();
    const loc = deliverablePathFor(ws, "t1", 1);
    assert.equal(exists(path.join(ws, ".cohub")), false, "不应提前建目录");
    assert.equal(exists(loc.path), false);
  });
}

// ---- 用例 4：writeDeliverable 成功路径 ----
{
  console.log("===== 用例 4：writeDeliverable 成功路径（头部 + 正文 + 字节数 + 原子写） =====");
  const ws = newBase();
  const taskId = "子任务/../a b";
  const attempt = 2;
  const requestedAt = "2026-01-02T03:04:05.000Z";
  const content = "# 交付正文\n\n第一段：中文与 English 混排。\n\n【正文起点】...内容...【正文终点】\n";
  const warns: string[] = [];
  const info = writeDeliverable({
    workspace: ws,
    taskId,
    attempt,
    skill: "co-fixer",
    stopReason: "completed",
    truncated: true,
    status: "completed",
    content,
    promptDigest: "0123456789abcdef",
    writtenAt: requestedAt,
    onWarn: (message) => warns.push(message),
  });
  const expectPath = deliverablePathFor(ws, taskId, attempt).path;
  const fileText = exists(info.path) ? fs.readFileSync(info.path, "utf8") : "";

  await check("返回 exists:true / path 为 `<ws>/.cohub/deliverables/<safe>#2.md` / bytes === Buffer.byteLength", () => {
    assert.equal(info.exists, true);
    assert.equal(info.path, expectPath);
    assert.equal(path.basename(info.path), deliverableFileName(taskId, attempt));
    assert.equal(info.path, path.join(ws, ".cohub", "deliverables", "_a_b#2.md"));
    assert.equal(info.bytes, Buffer.byteLength(fileText, "utf8"));
    assert.ok(info.bytes > 0);
    assert.equal(info.stopReason, "completed");
    assert.equal(info.degraded, undefined, "有 workspace 不应标 degraded");
  });
  await check("文件真实存在，内容 = 固定头部（HTML 注释块）+ 空行 + 原样正文（正文逐字保留）", () => {
    assert.equal(exists(info.path), true);
    assert.ok(fileText.trimEnd().endsWith(content.trimEnd()), "正文应逐字保留（含头尾标记）");
    assert.ok(fileText.includes("【正文起点】") && fileText.includes("【正文终点】"), "正文起止标记都在");
    assert.ok(fileText.includes("\n-->\n\n"), "头部注释块后应有空行再进入正文");
    assert.ok(fileText.endsWith("\n\n" + content), "分隔应为单独一个空行");
    assert.ok(fileText.startsWith("<!-- cohub-deliverable " + DELIVERABLE_HEADER_VERSION + "\n"));
  });
  await check("头部字段齐全：taskId / skill / attempt / stopReason / truncated / status / writtenAt / promptDigest", () => {
    const head = fileText.slice(0, fileText.indexOf("-->") + 3);
    assert.ok(head.includes("\ntaskId: " + taskId + "\n"), "缺 taskId 行：" + head);
    assert.ok(head.includes("\nskill: co-fixer\n"), "缺 skill 行：" + head);
    assert.ok(head.includes("\nattempt: 2\n"), "缺 attempt 行：" + head);
    assert.ok(head.includes("\nstopReason: completed\n"), "缺 stopReason 行：" + head);
    assert.ok(head.includes("\ntruncated: true\n"), "缺 truncated 行：" + head);
    assert.ok(head.includes("\nstatus: completed\n"), "缺 status 行：" + head);
    assert.ok(head.includes("\nwrittenAt: " + requestedAt + "\n"), "缺 writtenAt 行：" + head);
    assert.ok(head.includes("\npromptDigest: 0123456789abcdef\n"), "缺 promptDigest 行：" + head);
    assert.ok(head.endsWith("\n-->"), "头部应以注释结束标记收尾：" + head);
  });
  await check("路径不越界：resolve(path) 严格位于 <ws>/.cohub/deliverables/ 之下", () => {
    const root = path.resolve(ws, ".cohub", "deliverables") + path.sep;
    assert.ok(path.resolve(info.path).startsWith(root), "路径越界：" + info.path);
    assert.ok(!info.path.split(path.sep).includes(".."), "不得含 .. 段：" + info.path);
  });
  await check("原子写无残留 .tmp 文件（目录只剩目标 .md）", () => {
    const dir = path.dirname(info.path);
    assert.deepEqual(fs.readdirSync(dir), [path.basename(info.path)]);
    assert.deepEqual(tmpLeftovers(dir), []);
  });
  await check("成功路径不告警（onWarn 未被调用）", () => {
    assert.deepEqual(warns, []);
  });
}

// ---- 用例 5：缺省字段 / 覆盖写 / 非法 attempt / Date writtenAt / 大正文不裁剪 ----
{
  console.log("===== 用例 5：缺省字段 / 覆盖写 / 非法 attempt / Date / 大正文 =====");
  const ws = newBase();
  const minimal = writeDeliverable({ workspace: ws, taskId: "mini", attempt: 1, content: "正文" });
  const minimalText = fs.readFileSync(minimal.path, "utf8");
  await check("缺省字段落成占位：skill/stopReason/status 为 `-`、truncated=false、不写 promptDigest 行", () => {
    assert.equal(minimal.exists, true);
    assert.ok(minimalText.includes("\nskill: -\n"));
    assert.ok(minimalText.includes("\nstopReason: -\n"));
    assert.ok(minimalText.includes("\nstatus: -\n"));
    assert.ok(minimalText.includes("\ntruncated: false\n"));
    assert.ok(!minimalText.includes("promptDigest:"), "未传 promptDigest 不写该行");
    assert.equal(minimal.stopReason, undefined, "未传 stopReason 不出现该字段");
    assert.equal(minimal.degraded, undefined);
    assert.ok(minimalText.includes("\nwrittenAt: "), "writtenAt 缺省取当前时间，行必须存在");
    assert.ok(!/^writtenAt: -\n/m.test(minimalText), "writtenAt 不应为占位符");
  });
  await check("同 taskId+attempt 覆盖写同一路径：内容与 bytes 更新、仍无 .tmp 残留", () => {
    const second = writeDeliverable({ workspace: ws, taskId: "mini", attempt: 1, content: "第二版正文".repeat(50), status: "completed" });
    assert.equal(second.path, minimal.path, "同 taskId+attempt 应写同一文件");
    const text = fs.readFileSync(second.path, "utf8");
    assert.ok(text.includes("第二版正文"), "新内容应覆盖旧内容");
    assert.equal(second.bytes, Buffer.byteLength(text, "utf8"));
    assert.notEqual(second.bytes, minimal.bytes, "bytes 应随内容更新");
    assert.deepEqual(fs.readdirSync(path.dirname(second.path)), [path.basename(second.path)]);
    assert.deepEqual(tmpLeftovers(path.dirname(second.path)), []);
  });
  await check("非法 attempt（0 / NaN）回退 1：落盘到 `#1.md`", () => {
    const a = writeDeliverable({ workspace: ws, taskId: "bad-attempt", attempt: 0, content: "x" });
    const b = writeDeliverable({ workspace: ws, taskId: "bad-attempt", attempt: Number.NaN, content: "y" });
    assert.equal(path.basename(a.path), "bad-attempt#1.md");
    assert.equal(path.basename(b.path), "bad-attempt#1.md");
    assert.equal(a.path, b.path, "两个非法值都归一到同一个 attempt=1 文件");
  });
  await check("writtenAt 传 Date 实例 → 头部写 ISO 字符串", () => {
    const when = new Date("2026-03-04T05:06:07.000Z");
    const info = writeDeliverable({ workspace: ws, taskId: "date-case", attempt: 1, content: "x", writtenAt: when });
    const text = fs.readFileSync(info.path, "utf8");
    assert.ok(text.includes("\nwrittenAt: 2026-03-04T05:06:07.000Z\n"), "Date 应转 ISO：" + text.slice(0, 300));
  });
  await check("大正文（60000 字符）原样写入、不裁剪，bytes 与文件大小一致", () => {
    const big = "长".repeat(60_000);
    const info = writeDeliverable({ workspace: ws, taskId: "big", attempt: 1, content: big });
    const text = fs.readFileSync(info.path, "utf8");
    assert.equal(info.exists, true);
    assert.ok(text.endsWith("\n\n" + big), "完整正文应原样落盘");
    assert.equal(info.bytes, Buffer.byteLength(text, "utf8"));
    assert.equal(info.bytes, fs.statSync(info.path).size, "bytes 应等于文件字节大小");
    assert.ok(info.bytes > Buffer.byteLength(big, "utf8"), "bytes 含头部开销");
  });
  await check("降级写（无 workspace）真实落盘到 DSH_HOME 夹具目录并标 degraded=true", () => {
    const home = newBase();
    withDshHome(home, () => {
      const info = writeDeliverable({ workspace: undefined, taskId: "degraded-1", attempt: 1, content: "降级正文" });
      assert.equal(info.exists, true);
      assert.equal(info.degraded, true);
      assert.equal(info.path, path.join(home, "cohub", "deliverables", "degraded-1#1.md"));
      assert.equal(exists(info.path), true);
      assert.ok(fs.readFileSync(info.path, "utf8").includes("降级正文"));
      assert.deepEqual(tmpLeftovers(path.dirname(info.path)), []);
    });
  });
}

// ---- 用例 6：写失败 fail-soft ----
{
  console.log("===== 用例 6：写失败 fail-soft（不抛异常，exists:false + error + onWarn） =====");
  const ws = newBase();
  const notADir = path.join(ws, "i-am-a-file");
  fs.writeFileSync(notADir, "x", "utf8");
  const warns: string[] = [];
  let info: ReturnType<typeof writeDeliverable> | undefined;
  let thrown: unknown;
  try {
    info = writeDeliverable({
      workspace: notADir, // workspace 指向已存在的普通文件 → mkdir 失败
      taskId: "fail-1",
      attempt: 1,
      content: "写不进去",
      onWarn: (message) => warns.push(message),
    });
  } catch (error) {
    thrown = error;
  }
  await check("workspace 是普通文件：不抛异常，返回 exists:false / bytes:0 / 非空 error 与预期路径", () => {
    assert.equal(thrown, undefined, "writeDeliverable 绝不抛错");
    assert.ok(info !== undefined, "应返回 DeliverableInfo");
    assert.equal(info!.exists, false);
    assert.equal(info!.bytes, 0);
    assert.ok(typeof info!.error === "string" && info!.error.length > 0, "应给出 error：" + String(info!.error));
    assert.equal(info!.path, path.join(notADir, ".cohub", "deliverables", "fail-1#1.md"));
    assert.ok(info!.path.includes(".cohub") && info!.path.includes("deliverables"));
  });
  await check("写失败时没有文件落地（父目录本来就是文件，目标路径不存在）", () => {
    assert.equal(exists(info!.path), false);
    assert.equal(exists(path.join(notADir, ".cohub")), false);
  });
  await check("写失败调 onWarn 一次，消息含 [cohub deliverable] 与失败路径与原因", () => {
    assert.equal(warns.length, 1, "应告警一次，实际：" + JSON.stringify(warns));
    assert.ok(warns[0].includes("[cohub deliverable]"), "应带模块前缀：" + warns[0]);
    assert.ok(warns[0].includes(info!.path), "应含失败路径：" + warns[0]);
    assert.ok(warns[0].includes("失败"), "应说明写入失败：" + warns[0]);
  });
  await check("onWarn 自身抛错也不影响返回（提示通道异常被吞掉）", () => {
    const info2 = writeDeliverable({
      workspace: notADir,
      taskId: "fail-2",
      attempt: 1,
      content: "x",
      onWarn: () => { throw new Error("warn-channel-boom"); },
    });
    assert.equal(info2.exists, false);
    assert.ok(typeof info2.error === "string" && info2.error.length > 0);
  });
  await check("`.cohub` 已是普通文件时同样 fail-soft（不抛、exists:false）", () => {
    const ws2 = newBase();
    fs.writeFileSync(path.join(ws2, ".cohub"), "blocker", "utf8");
    const warns2: string[] = [];
    const info3 = writeDeliverable({
      workspace: ws2,
      taskId: "fail-3",
      attempt: 2,
      content: "写不进去",
      onWarn: (m) => warns2.push(m),
    });
    assert.equal(info3.exists, false);
    assert.equal(info3.bytes, 0);
    assert.ok(typeof info3.error === "string" && info3.error.length > 0);
    assert.equal(info3.path, path.join(ws2, ".cohub", "deliverables", "fail-3#2.md"));
    assert.equal(exists(info3.path), false);
    assert.equal(warns2.length, 1);
    assert.ok(warns2[0].includes("交付文件写入失败"));
  });
  await check("失败回执行：`交付文件写入失败: <path>（<error>）` 且不含换行", () => {
    const line = formatDeliverableReceiptLine(info);
    assert.ok(line.startsWith("交付文件写入失败: " + info!.path), "回执行：" + line);
    assert.ok(line.includes("（") && line.includes("）"), "应带括号包裹的原因：" + line);
    assert.ok(!line.includes("\n"), "回执行必须是单行：" + JSON.stringify(line));
  });
}

// ---- 用例 7：头部 / 回执行 / promptDigest 纯函数 ----
{
  console.log("===== 用例 7：buildDeliverableHeader / formatDeliverableReceiptLine / deliverablePromptDigest =====");
  await check("buildDeliverableHeader 字段顺序固定且以注释结束标记收尾", () => {
    const head = buildDeliverableHeader({
      taskId: "t1",
      skill: "co-fixer",
      attempt: 2,
      stopReason: "completed",
      truncated: true,
      status: "completed",
      writtenAt: "2026-01-02T03:04:05.000Z",
      promptDigest: "0123456789abcdef",
    });
    const lines = head.split("\n");
    assert.equal(lines[0], "<!-- cohub-deliverable " + DELIVERABLE_HEADER_VERSION);
    assert.equal(lines[1], "taskId: t1");
    assert.equal(lines[2], "skill: co-fixer");
    assert.equal(lines[3], "attempt: 2");
    assert.equal(lines[4], "stopReason: completed");
    assert.equal(lines[5], "truncated: true");
    assert.equal(lines[6], "status: completed");
    assert.equal(lines[7], "writtenAt: 2026-01-02T03:04:05.000Z");
    assert.equal(lines[8], "promptDigest: 0123456789abcdef");
    assert.equal(lines[9], "-->");
    assert.equal(lines.length, 10);
  });
  await check("头部字段值单行化：换行压空格、`-->` 被打断、超长截断（不破坏注释块）", () => {
    const head = buildDeliverableHeader({
      taskId: "a\nb --> c",
      attempt: 1,
      writtenAt: "2026-01-02T03:04:05.000Z",
      promptDigest: "x".repeat(120),
    });
    assert.ok(head.includes("\ntaskId: a b -- > c\n"), "应压平并打断 -->：" + head);
    assert.ok(!head.slice(0, head.length - 3).includes("-->"), "头部中途不得出现 -->：" + head);
    assert.ok(head.endsWith("\n-->"), "只能以结束标记收尾");
    const digestLine = head.split("\n").find((line) => line.startsWith("promptDigest: "));
    assert.ok(digestLine! !== undefined, "promptDigest 行应存在");
    assert.ok(digestLine!.length <= "promptDigest: ".length + 65, "promptDigest 应截断：" + digestLine);
    assert.ok(digestLine!.endsWith("…"), "截断应带省略号：" + digestLine);
    assert.equal(head.split("\n").length, 10, "行数不因单行化而改变");
  });
  await check("formatDeliverableReceiptLine：未传 / 成功 / 降级三种文案", () => {
    assert.equal(formatDeliverableReceiptLine(undefined), "");
    assert.equal(formatDeliverableReceiptLine(null as unknown as undefined), "");
    assert.equal(
      formatDeliverableReceiptLine({ path: "/ws/.cohub/deliverables/t#1.md", bytes: 12, exists: true }),
      "交付文件: /ws/.cohub/deliverables/t#1.md（12 bytes，存在）",
    );
    const degraded = formatDeliverableReceiptLine({ path: "/home/.dsh/cohub/deliverables/t#1.md", bytes: 34, exists: true, degraded: true });
    assert.equal(degraded, "交付文件: /home/.dsh/cohub/deliverables/t#1.md（34 bytes，存在，降级到 DSH 主目录）");
    assert.ok(!degraded.includes("\n"));
  });
  await check("formatDeliverableReceiptLine：失败文案（有/无 error）+ 单行化", () => {
    const withError = formatDeliverableReceiptLine({ path: "/ws/.cohub/deliverables/t#1.md", bytes: 0, exists: false, error: "ENOTDIR: not a directory" });
    assert.equal(withError, "交付文件写入失败: /ws/.cohub/deliverables/t#1.md（ENOTDIR: not a directory）");
    const noError = formatDeliverableReceiptLine({ path: "/ws/x.md", bytes: 0, exists: false });
    assert.equal(noError, "交付文件写入失败: /ws/x.md");
    const multiline = formatDeliverableReceiptLine({ path: "/ws/x.md", bytes: 0, exists: false, error: "line1\nline2" });
    assert.ok(!multiline.includes("\n"), "失败回执也必须是单行：" + JSON.stringify(multiline));
  });
  await check("deliverablePromptDigest：16 位小写 sha256 前缀、确定性、空值返回 undefined", () => {
    const digest = deliverablePromptDigest("提示词内容");
    assert.ok(typeof digest === "string" && /^[0-9a-f]{16}$/.test(digest), "应为 16 位十六进制：" + String(digest));
    assert.equal(deliverablePromptDigest("提示词内容"), digest, "同输入同摘要");
    assert.notEqual(deliverablePromptDigest("另一段提示词"), digest, "不同输入不同摘要");
    assert.equal(deliverablePromptDigest(""), undefined);
    assert.equal(deliverablePromptDigest(undefined), undefined);
    assert.equal(deliverablePromptDigest(123 as unknown as string), undefined);
  });
}

// ---- 用例 8：result-budget 展示层裁剪文案（交付文件路径 / 受管路径 / 未超预算） ----
{
  console.log("===== 用例 8：applyResultBudget 的展示层裁剪说明与交付文件路径 =====");
  const raw = "# 报告\n\n" + "内容内容内容内容内容".repeat(400)
    + "\n\n## 结论\n\n关键结论在这里。\n\n" + "尾部".repeat(200);
  const locator = "/tmp/spill-full.txt";
  const deliverablePath = "/ws/.cohub/deliverables/t1#1.md";
  const NOTE = "展示层裁剪（非模型截断）";

  await check("常量文案：RESULT_BUDGET_DISPLAY_NOTE === 「展示层裁剪（非模型截断）」", () => {
    assert.equal(RESULT_BUDGET_DISPLAY_NOTE, NOTE);
  });

  const plain = applyResultBudget(raw, { maxChars: 1200, locator });
  await check("不传 deliverablePath：仍含「展示层裁剪（非模型截断）」+ 全文 locator（旧行为不变）", () => {
    assert.equal(plain.truncated, true);
    assert.ok(plain.text.includes(NOTE), "应含展示层裁剪说明");
    assert.ok(plain.text.includes("已省略"), "应含已省略标记");
    assert.ok(plain.text.includes("全文 locator：" + locator), "应含全文 locator：" + plain.text.slice(0, 200));
    assert.ok(plain.text.includes("派子代理按该 locator"), "应保留旧使用指引");
    assert.ok(!plain.text.includes("交付文件"), "未传交付文件时不应出现交付文件文案");
    assert.equal(plain.locator, locator);
    assert.equal(plain.fullChars, raw.length);
    assert.ok(plain.text.length <= 1200, "裁剪后不得超过 maxChars：" + plain.text.length);
  });

  const withDeliverable = applyResultBudget(raw, { maxChars: 1200, locator, deliverablePath });
  await check("传 deliverablePath：含「展示层裁剪（非模型截断）」+ 完整原文见交付文件 <路径> + 保留 locator 兜底", () => {
    assert.equal(withDeliverable.truncated, true);
    assert.ok(withDeliverable.text.includes(NOTE), "应含展示层裁剪说明");
    assert.ok(withDeliverable.text.includes("完整原文见交付文件 " + deliverablePath), "应写明交付文件路径：" + withDeliverable.text.slice(0, 400));
    assert.ok(withDeliverable.text.includes("或按全文 locator：" + locator), "仍保留全文 locator 兜底");
    assert.ok(withDeliverable.text.indexOf(NOTE) < withDeliverable.text.indexOf(deliverablePath), "说明与路径应在同一省略标记内");
    assert.ok(withDeliverable.text.includes("已省略"), "应含已省略标记");
    assert.ok(withDeliverable.text.length <= 1200, "裁剪后不得超过 maxChars：" + withDeliverable.text.length);
    assert.equal(withDeliverable.fullChars, raw.length);
    assert.equal(withDeliverable.omittedChars, withDeliverable.fullChars - withDeliverable.keptChars);
    assert.ok(withDeliverable.omittedChars > 0 && withDeliverable.keptChars > 0);
  });
  await check("传 deliverablePath 时头尾原文仍保留（契约段 ## 结论 + 尾部都在）", () => {
    assert.ok(withDeliverable.text.includes("## 结论"), "契约段应保留");
    assert.ok(withDeliverable.text.includes("关键结论在这里。"), "契约段正文应保留");
    assert.ok(withDeliverable.text.includes("尾部尾部尾部"), "尾部原文应保留");
    assert.ok(withDeliverable.text.includes("内容内容内容"), "头部原文应保留");
  });

  const managed = applyResultBudget(raw, { maxChars: 1200, locator, deliverablePath, managed: true });
  await check("managed + locator：仍含展示层裁剪说明，改用 jobId / nextOffset 文案，不出现交付文件路径与真实 locator", () => {
    assert.equal(managed.truncated, true);
    assert.ok(managed.text.includes(NOTE), "受管路径也应含展示层裁剪说明");
    assert.ok(managed.text.includes("jobId"), "应引导按回执 jobId 读取：" + managed.text.slice(-400));
    assert.ok(managed.text.includes("delegate_control"), "应写明 delegate_control 的 result");
    assert.ok(managed.text.includes("nextOffset"), "应写明按 nextOffset 续读");
    assert.ok(!managed.text.includes(deliverablePath), "受管文案不得出现交付文件路径");
    assert.ok(!managed.text.includes(locator), "受管文案不得出现真实 locator");
    assert.ok(!managed.text.includes("全文 locator"), "受管文案不写 locator 字样");
    assert.ok(!managed.text.includes("交付文件"), "受管文案不写交付文件");
    assert.ok(managed.text.length <= 1200, "裁剪后不得超过 maxChars：" + managed.text.length);
  });

  const managedNoLocator = applyResultBudget(raw, { maxChars: 1200, deliverablePath, managed: true });
  await check("managed 且落盘失败（无 locator）：说明不可读回，仍不泄露交付文件路径", () => {
    assert.ok(managedNoLocator.text.includes(NOTE), "应含展示层裁剪说明");
    assert.ok(managedNoLocator.text.includes("落盘失败"), "应明确落盘失败");
    assert.ok(managedNoLocator.text.includes("不可读回"), "应明确不可读回：" + managedNoLocator.text.slice(0, 400));
    assert.ok(managedNoLocator.text.includes("delegate_control"), "仍保留 result 通道说明");
    assert.ok(!managedNoLocator.text.includes("jobId"), "落盘失败不得承诺凭 jobId 可读回");
    assert.ok(!managedNoLocator.text.includes(deliverablePath), "不得出现交付文件路径");
    assert.ok(managedNoLocator.text.length <= 1200, "裁剪后不得超过 maxChars：" + managedNoLocator.text.length);
  });

  await check("未超预算：逐字不变、truncated=false、不出现裁剪说明（传不传 deliverablePath 都一样）", () => {
    for (const opts of [
      { maxChars: 12_000 },
      { maxChars: 12_000, locator },
      { maxChars: 12_000, locator, deliverablePath },
      { maxChars: 12_000, locator, deliverablePath, managed: true },
    ]) {
      const res = applyResultBudget("短正文", opts as any);
      assert.equal(res.text, "短正文", JSON.stringify(opts));
      assert.equal(res.truncated, false);
      assert.equal(res.omittedChars, 0);
      assert.equal(res.fullChars, "短正文".length);
      assert.ok(!res.text.includes(NOTE), "未裁剪时不应出现展示层裁剪说明");
      assert.ok(!res.text.includes("交付文件"), "未裁剪时不应出现交付文件文案");
    }
  });

  await check("planResultBudget：超预算 truncated=true（计数一致）、短文本 truncated=false", () => {
    const big = planResultBudget(raw, 1200);
    assert.equal(big.truncated, true);
    assert.equal(big.fullChars, raw.length);
    assert.equal(big.omittedChars, big.fullChars - big.keptChars);
    assert.ok(big.headChars > 0 && big.omittedChars > 0);
    assert.equal(planResultBudget("短正文", 12_000).truncated, false);
    assert.equal(planResultBudget("短正文", 12_000).keptChars, 3);
  });

  await check("回执头部行 + 预算文本拼接后仍可见交付文件路径（头部行不参与裁剪）", () => {
    const info = { path: deliverablePath, bytes: 1234, exists: true };
    const receipt = formatDeliverableReceiptLine(info);
    const composed = receipt + "\n" + withDeliverable.text;
    assert.ok(composed.startsWith("交付文件: " + deliverablePath + "（1234 bytes，存在）\n"), "回执行应在最前");
    assert.ok(composed.includes(NOTE), "裁剪说明仍在");
    assert.ok(composed.includes(deliverablePath), "路径在回执与省略标记中都可见");
  });
}

// ---- 用例 9：resolveDeliverableWorkspace（可信 workspace 解析） ----
{
  console.log("===== 用例 9：resolveDeliverableWorkspace（服务优先 → header 兜底 → 不猜） =====");
  await check("workingDirectory 服务返回绝对路径 → 采用（ctx.reflect.get 读法）", () => {
    const session = { header: { cwd: "/header/cwd" } };
    const ctx = { reflect: { get: (name: string, _strict?: boolean) => (name === "workingDirectory" ? { get: (_s: unknown) => "/service/ws" } : undefined) } };
    assert.equal(resolveDeliverableWorkspace(ctx, { session }), "/service/ws");
  });
  await check("ctx.get 读法同样可用（无 reflect 时）", () => {
    const session = { header: {} };
    const ctx = { get: (name: string) => (name === "workingDirectory" ? { get: () => "/service/ws2" } : undefined) };
    assert.equal(resolveDeliverableWorkspace(ctx, { session }), "/service/ws2");
  });
  await check("服务抛错 / 返回相对路径 → 回落到 header.cwd", () => {
    const throwing = { reflect: { get: () => ({ get: () => { throw new Error("boom"); } }) } };
    assert.equal(resolveDeliverableWorkspace(throwing, { session: { header: { cwd: "/header/ws" } } }), "/header/ws");
    const relative = { get: () => ({ get: () => "relative/dir" }) };
    assert.equal(resolveDeliverableWorkspace(relative, { session: { header: { cwd: "/header/ws" } } }), "/header/ws");
  });
  await check("header 的 cwd / workingDirectory / projectPath 依次兜底（只认绝对路径）", () => {
    assert.equal(resolveDeliverableWorkspace({}, { session: { header: { workingDirectory: "/h/wd" } } }), "/h/wd");
    assert.equal(resolveDeliverableWorkspace({}, { session: { header: { projectPath: "/h/pp" } } }), "/h/pp");
    assert.equal(resolveDeliverableWorkspace({}, { session: { header: { cwd: "rel/dir", projectPath: "/h/pp" } } }), "/h/pp");
    assert.equal(resolveDeliverableWorkspace({}, { session: { header: { cwd: "./rel" } } }), undefined);
    assert.equal(resolveDeliverableWorkspace({}, { session: { header: {} } }), undefined);
  });
  await check("拿不到可信 session / ctx → undefined（不拿进程 cwd 猜，触发降级路径）", () => {
    assert.equal(resolveDeliverableWorkspace(undefined, undefined), undefined);
    assert.equal(resolveDeliverableWorkspace({}, {}), undefined);
    assert.equal(resolveDeliverableWorkspace({ get: () => undefined }, { session: undefined }), undefined);
    // 与 deliverablePathFor 串联：undefined workspace → degraded=true
    const home = newBase();
    withDshHome(home, () => {
      const resolved = resolveDeliverableWorkspace({ get: () => undefined }, {});
      const loc = deliverablePathFor(resolved, "t1", 1);
      assert.equal(loc.degraded, true);
      assert.ok(loc.path.startsWith(home));
    });
  });
}

// ---- 用例 10：静态接线守卫（delegate / delegate_batch / index） ----
{
  console.log("===== 用例 10：静态接线守卫（回执头部行 / 预算 deliverablePath / 任务记录解析） =====");
  const delegateSrc = fs.readFileSync(new URL("../src/delegate.ts", import.meta.url), "utf8");
  const batchSrc = fs.readFileSync(new URL("../src/delegate_batch.ts", import.meta.url), "utf8");
  const indexSrc = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const budgetSrc = fs.readFileSync(new URL("../src/result-budget.ts", import.meta.url), "utf8");

  await check("delegate.ts：导入 writeDeliverable / formatDeliverableReceiptLine / resolveDeliverableWorkspace / deliverablePromptDigest", () => {
    assert.ok(delegateSrc.includes('from "./deliverable.ts";'));
    assert.ok(delegateSrc.includes("writeDeliverable,"));
    assert.ok(delegateSrc.includes("formatDeliverableReceiptLine,"));
    assert.ok(delegateSrc.includes("resolveDeliverableWorkspace,"));
    assert.ok(delegateSrc.includes("deliverablePromptDigest,"));
    assert.ok(delegateSrc.includes("type DeliverableInfo,"));
  });
  await check("delegate.ts：成功/失败出口写交付文件、预算传 deliverablePath、回执头部行与结构化 deliverable 字段在位", () => {
    assert.ok(delegateSrc.includes("lastDeliverable = writeDeliverable({"));
    assert.ok(delegateSrc.includes("deliverablePath: lastDeliverable.path"));
    assert.ok(delegateSrc.includes("const deliverableLine = formatDeliverableReceiptLine(lastDeliverable);"));
    assert.ok(delegateSrc.includes("deliverable: lastDeliverable"));
    assert.ok(delegateSrc.includes("const failureDeliverableLine = formatDeliverableReceiptLine(lastDeliverable);"));
  });
  await check("delegate_batch.ts：单项正文定稿后写交付文件、预算传 deliverablePath、回执头部行与 deliverable 字段在位", () => {
    assert.ok(batchSrc.includes('from "./deliverable.ts";'));
    assert.ok(batchSrc.includes("const deliverable: DeliverableInfo = writeDeliverable({"));
    assert.ok(batchSrc.includes("deliverablePath: deliverable.path"));
    assert.ok(batchSrc.includes("formatDeliverableReceiptLine(deliverable)"));
    assert.ok(batchSrc.includes("deliverable,"));
  });
  await check("index.ts：终态通知的 resolveDeliverable 从任务记录取 deliverable（不进事件正文）", () => {
    assert.ok(indexSrc.includes("resolveDeliverable: (taskId) =>"));
    assert.ok(indexSrc.includes("backgroundTasks.get(taskId)?.deliverable"));
  });
  await check("result-budget.ts：deliverablePath 只走非受管分支（受管分支保持 jobId 文案）", () => {
    assert.ok(budgetSrc.includes("deliverablePath?: string;"));
    assert.ok(budgetSrc.includes("完整原文见交付文件 "));
    assert.ok(budgetSrc.includes("const layout = managed"));
    assert.ok(budgetSrc.includes('"全文 locator：" + locatorText'));
  });
}

// ---- 用例 11：background-notice 交付文件短字段 ----
{
  console.log("===== 用例 11：normalizeBackgroundDeliverable / formatDeliverableNoticeLine =====");
  await check("合法 {path, bytes, exists} → 冻结短字段；正文行 `交付文件: <path>`（不含 bytes）", () => {
    const view = normalizeBackgroundDeliverable({ path: "/ws/.cohub/deliverables/t#1.md", bytes: 10, exists: true, stopReason: "completed", degraded: false });
    assert.ok(view !== undefined);
    assert.deepEqual({ ...view }, { path: "/ws/.cohub/deliverables/t#1.md", bytes: 10, exists: true });
    assert.equal(Object.isFrozen(view), true);
    assert.equal(formatDeliverableNoticeLine(view), "交付文件: /ws/.cohub/deliverables/t#1.md");
  });
  await check("非法值一律 undefined（不伪造路径 / 字节数）：空 path / 负 bytes / 非布尔 exists / 非对象", () => {
    assert.equal(normalizeBackgroundDeliverable(undefined), undefined);
    assert.equal(normalizeBackgroundDeliverable(null), undefined);
    assert.equal(normalizeBackgroundDeliverable("x"), undefined);
    assert.equal(normalizeBackgroundDeliverable({ path: "", bytes: 1, exists: true }), undefined);
    assert.equal(normalizeBackgroundDeliverable({ path: "/x.md", bytes: -1, exists: true }), undefined);
    assert.equal(normalizeBackgroundDeliverable({ path: "/x.md", bytes: Number.NaN, exists: true }), undefined);
    assert.equal(normalizeBackgroundDeliverable({ path: "/x.md", bytes: 1, exists: "yes" }), undefined);
    assert.equal(normalizeBackgroundDeliverable({ bytes: 1, exists: true }), undefined);
    assert.equal(formatDeliverableNoticeLine({ path: "", bytes: 1, exists: true }), undefined);
    assert.equal(formatDeliverableNoticeLine(undefined), undefined);
  });
  await check("写失败短字段（exists:false）仍可渲染正文行（路径可排查），不写 bytes", () => {
    const line = formatDeliverableNoticeLine({ path: "/ws/.cohub/deliverables/t#1.md", bytes: 0, exists: false });
    assert.equal(line, "交付文件: /ws/.cohub/deliverables/t#1.md");
    assert.ok(!line!.includes("bytes"), "正文行不写字节数");
    assert.ok(!line!.includes("\n"), "正文行必须是单行");
  });
}

// 清理临时夹具
for (const dir of bases) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结果 */
  }
}

console.log("");
console.log(`总计：${pass + fail} 个检查点，PASS ${pass}，FAIL ${fail}`);
if (fail > 0) {
  console.log("❌ 存在 FAIL");
  process.exit(1);
}
console.log("✅ 全部 PASS");
