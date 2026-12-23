// test/background-result.ts —— 后台长结果引用：真实落盘原文的分页读取、边界与安全失败。
// 用法：node test/background-result.ts（node >= 24 类型剥离；离线，临时目录用完即删）。
import assert from "node:assert";
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKGROUND_RESULT_INLINE_MAX_BYTES,
  BACKGROUND_RESULT_MAX_SEGMENT_BYTES,
  BackgroundResultError,
  createBackgroundResultRefFromSpill,
  createInlineBackgroundResultRef,
  readBackgroundResult,
  type BackgroundResultRef,
  type BackgroundResultSlice,
} from "../src/background-result.ts";
import { budgetSubagentResult } from "../src/delegate.ts";

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log("  ok " + name);
  } catch (error) {
    failures.push(name);
    console.error("  FAIL " + name + " — " + (error instanceof Error ? (error.stack ?? error.message) : String(error)));
  }
}

function makeExec(sessionId: string): any {
  return { agent: { session: { header: { id: sessionId } } } };
}

function makeCtx(store: any): { ctx: any; warnings: string[] } {
  const warnings: string[] = [];
  const ctx: any = {
    logger: {
      warn: (message: string) => {
        warnings.push(String(message));
      },
    },
    get(name: string) {
      return name === "spillStore" ? store : undefined;
    },
  };
  return { ctx, warnings };
}

/** 真实 spillStore 桩：saveText 把完整原文写进临时目录并回报 locator / bytes。 */
function makeRealStore(dir: string, fileName: string): { store: any; calls: any[]; locator: string } {
  const calls: any[] = [];
  const locator = join(dir, fileName);
  const store = {
    async saveText(request: any) {
      calls.push(request);
      const content = String(request?.content ?? "");
      writeFileSync(locator, content, "utf8");
      return { locator, bytes: Buffer.byteLength(content, "utf8") };
    },
  };
  return { store, calls, locator };
}

async function longRefFromBudget(dir: string, fileName: string, raw: string, label: string) {
  const real = makeRealStore(dir, fileName);
  const { ctx, warnings } = makeCtx(real.store);
  const refs: BackgroundResultRef[] = [];
  const returned = await budgetSubagentResult(ctx, makeExec("sess-bg-result"), raw, {
    enabled: true,
    maxChars: 240,
    scope: "test",
    label,
    toolName: "delegate",
    onFullResult: (ref) => refs.push(ref),
  });
  return { ...real, warnings, refs, returned };
}

async function expectReadCode(promise: Promise<unknown>, code: string): Promise<BackgroundResultError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof BackgroundResultError, "应抛 BackgroundResultError，实际：" + String(caught));
  assert.equal(caught.code, code);
  return caught;
}

function expectThrowCode(fn: () => unknown, code: string): BackgroundResultError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof BackgroundResultError, "应抛 BackgroundResultError，实际：" + String(caught));
  assert.equal(caught.code, code);
  return caught;
}

/** 逐页读取到 hasMore=false，并校验每页元数据与 UTF-8 完整性。 */
async function readPages(ref: BackgroundResultRef, limit: number): Promise<BackgroundResultSlice[]> {
  const slices: BackgroundResultSlice[] = [];
  let offset = 0;
  for (let guard = 0; guard < 20000; guard += 1) {
    const slice = await readBackgroundResult(ref, offset, limit);
    slices.push(slice);
    assert.equal(slice.offset, offset);
    assert.equal(slice.total, ref.total);
    assert.equal(typeof slice.hasMore, "boolean");
    assert.deepEqual(Object.keys(slice).sort(), ["hasMore", "nextOffset", "offset", "text", "total"]);
    assert.equal(slice.nextOffset, slice.offset + Buffer.byteLength(slice.text, "utf8"));
    assert.ok(!slice.text.includes("\uFFFD"), "分段不得切坏 UTF-8 字符");
    if (!slice.hasMore) {
      assert.equal(slice.nextOffset, ref.total);
      assert.equal(slice.offset + Buffer.byteLength(slice.text, "utf8"), ref.total);
      return slices;
    }
    assert.ok(slice.nextOffset > slice.offset, "hasMore=true 时 nextOffset 必须前进");
    assert.ok(slice.nextOffset < ref.total, "hasMore=true 时 nextOffset 必须小于 total");
    offset = slice.nextOffset;
  }
  throw new Error("分页读取未在页数上限内结束");
}

/** 构造含中文（3 字节）、4 字节 emoji、ZWJ 序列、组合音标与 ASCII 的超预算长原文。 */
const RAW =
  "后台长结果原文开头（中文冒号：，标点；）\n"
  + Array.from(
    { length: 220 },
    (_, i) => `${String(i).padStart(3, "0")}｜中文汉字与标点，页边界🚀🧪👨‍👩‍👧‍👦𠀀é`,
  ).join("\n")
  + "\n结尾标识🏁 END";

const dir = mkdtempSync(join(tmpdir(), "cohub-bg-result-"));
let longRef: BackgroundResultRef | undefined;
let longLocator = "";
let longRaw = "";

try {
  await check("超预算长结果：先落盘后回调，ref 仅暴露 total、不泄露 locator", async () => {
    const built = await longRefFromBudget(dir, "secret-long-result.txt", RAW, "long");
    assert.notEqual(built.returned, RAW, "超预算结果应被裁剪");
    assert.ok(built.returned.length < RAW.length, "返回文本应短于原文");
    assert.ok(built.returned.includes("已省略"), "裁剪结果应带省略标记");
    assert.equal(built.calls.length, 1, "超预算应调用 spillStore.saveText 一次");
    assert.equal(built.calls[0].content, RAW, "落盘内容必须为完整原文");
    assert.equal(built.calls[0].owner?.sessionId, "sess-bg-result");
    assert.equal(built.refs.length, 1, "onFullResult 应触发一次");
    const ref = built.refs[0];
    assert.equal(ref.total, Buffer.byteLength(RAW, "utf8"));
    assert.ok(ref.total > BACKGROUND_RESULT_INLINE_MAX_BYTES, "长结果应超过内联阈值");
    assert.ok(Object.isFrozen(ref), "引用必须冻结");
    assert.deepEqual(Object.keys(ref), ["total"], "引用不得暴露 locator 等私有字段");
    const refJson = JSON.stringify(ref);
    assert.ok(!refJson.includes(dir) && !refJson.includes(built.locator) && !refJson.includes("secret-long-result"), "引用不得泄露文件或路径");
    const onDisk = readFileSync(built.locator);
    assert.ok(onDisk.equals(Buffer.from(RAW, "utf8")), "真实文件必须为完整原文逐字节副本");
    longRef = ref;
    longLocator = built.locator;
    longRaw = RAW;
  });

  await check("超预算长结果（limit=4096）：多页拼回中文/emoji 原文逐字节一致", async () => {
    const ref = longRef;
    assert.ok(ref, "缺少前置长结果引用");
    const slices = await readPages(ref, 4096);
    assert.ok(slices.length >= 3, "长原文应按 4096 字节读出多页，实际页数 " + slices.length);
    assert.ok(slices.some((s) => /[\u4e00-\u9fff]/.test(s.text)), "应包含中文字符");
    assert.ok(slices.some((s) => /\p{Extended_Pictographic}/u.test(s.text)), "应包含 emoji");
    assert.ok(slices.some((s) => s.text.includes("🚀")), "应包含 4 字节 emoji");
    assert.ok(slices.some((s) => s.text.includes("𠀀")), "应包含非 BMP 生僻字");
    const text = slices.map((s) => s.text).join("");
    const bytes = Buffer.concat(slices.map((s) => Buffer.from(s.text, "utf8")));
    assert.equal(text, longRaw, "按页拼接文本必须等于原文");
    assert.ok(bytes.equals(Buffer.from(longRaw, "utf8")), "按页拼接 UTF-8 字节必须逐字节等于原文");
    assert.ok(text.includes("👨‍👩‍👧‍👦"), "ZWJ 家族序列在整篇拼接后必须完整");
    assert.ok(!text.includes("\uFFFD"), "全文不得出现替换字符");
  });

  await check("超预算长结果（小页 limit=23）：穿过中文/emoji 边界仍逐字节拼回原文", async () => {
    const ref = longRef;
    assert.ok(ref, "缺少前置长结果引用");
    const slices = await readPages(ref, 23);
    assert.ok(slices.length > 100, "小页应产生多页，实际页数 " + slices.length);
    for (const slice of slices) {
      assert.ok(Buffer.byteLength(slice.text, "utf8") <= 23, "每页 UTF-8 字节数不得超过 limit");
    }
    const text = slices.map((s) => s.text).join("");
    const bytes = Buffer.concat(slices.map((s) => Buffer.from(s.text, "utf8")));
    assert.equal(text, longRaw);
    assert.ok(bytes.equals(Buffer.from(longRaw, "utf8")), "小页切分后逐字节拼回必须一致");
    assert.ok(slices.filter((s) => /\p{Extended_Pictographic}/u.test(s.text)).length >= 10, "多页应实际切过 emoji 内容");
    assert.ok(!text.includes("\uFFFD"), "小页切分不得损坏多字节字符");
  });

  await check("页边界：offset=total 返回空尾页，越界/负数/非整数/非数值一律 INVALID_OFFSET", async () => {
    const ref = longRef;
    assert.ok(ref, "缺少前置长结果引用");
    const tail = await readBackgroundResult(ref, ref.total, 4096);
    assert.deepEqual(tail, { text: "", offset: ref.total, nextOffset: ref.total, total: ref.total, hasMore: false });
    const badOffsets: any[] = [ref.total + 1, ref.total + 4096, -1, -4096, 1.5, NaN, Infinity, -Infinity, "0", null, undefined];
    for (const offset of badOffsets) {
      await expectReadCode(readBackgroundResult(ref, offset, 4096), "BACKGROUND_RESULT_INVALID_OFFSET");
    }
  });

  await check("字符边界：续字节偏移拒绝，首字节偏移可读；小 limit 仍返回完整首字符并前进", async () => {
    const raw = "中🚀文";
    const bytes = Buffer.from(raw, "utf8");
    const ref = createInlineBackgroundResultRef(raw);
    assert.ok(ref, "短中文/emoji 应创建内联引用");
    assert.equal(ref.total, bytes.length);
    // 中(0..2) 🚀(3..6) 文(7..9)
    for (const offset of [1, 2, 4, 5, 6, 8, 9]) {
      const err = await expectReadCode(readBackgroundResult(ref, offset, 16), "BACKGROUND_RESULT_INVALID_OFFSET");
      assert.ok(err.message.includes("UTF-8"), "续字节错误应说明 UTF-8 字符边界");
    }
    const first = await readBackgroundResult(ref, 0, 3);
    assert.deepEqual(first, { text: "中", offset: 0, nextOffset: 3, total: 10, hasMore: true });
    const emoji = await readBackgroundResult(ref, 3, 4);
    assert.deepEqual(emoji, { text: "🚀", offset: 3, nextOffset: 7, total: 10, hasMore: true });
    const tailChar = await readBackgroundResult(ref, 7, 4);
    assert.deepEqual(tailChar, { text: "文", offset: 7, nextOffset: 10, total: 10, hasMore: false });
    // 底层保证：limit 小于首字符字节数时仍返回完整字符，nextOffset 必前进
    const tiny = await readBackgroundResult(ref, 3, 2);
    assert.equal(tiny.text, "🚀");
    assert.equal(tiny.offset, 3);
    assert.equal(tiny.nextOffset, 7);
    assert.equal(tiny.hasMore, true);
  });

  await check("limit 越界：非法值拒绝；大于 8192 夹到 8192；恰好 4/8192 可用", async () => {
    const ref = longRef;
    assert.ok(ref, "缺少前置长结果引用");
    for (const limit of [0, -1, NaN, Infinity, -Infinity, "4096", null, undefined]) {
      await expectReadCode(readBackgroundResult(ref, 0, limit as any), "BACKGROUND_RESULT_INVALID_LIMIT");
    }
    const over = await readBackgroundResult(ref, 0, 100000);
    assert.ok(Buffer.byteLength(over.text, "utf8") <= BACKGROUND_RESULT_MAX_SEGMENT_BYTES, "limit>8192 单页字节数不得超过 8192");
    assert.ok(over.nextOffset > 0 && over.nextOffset <= BACKGROUND_RESULT_MAX_SEGMENT_BYTES, "limit>8192 时 nextOffset 应在首段内");
    assert.equal(over.hasMore, true);
    assert.equal(over.total, ref.total);
    assert.ok(!over.text.includes("\uFFFD"), "夹到 8192 后仍不得切坏字符");
    const exactMax = await readBackgroundResult(ref, 0, BACKGROUND_RESULT_MAX_SEGMENT_BYTES);
    assert.equal(exactMax.nextOffset, over.nextOffset);
    assert.equal(exactMax.text, over.text);
    const min = await readBackgroundResult(ref, 0, 4);
    assert.ok(Buffer.byteLength(min.text, "utf8") <= 4 && min.nextOffset > 0 && min.hasMore === true, "limit=4 应返回完整前缀且前进");
    assert.equal(min.offset, 0);
  });

  await check("短结果：不写盘、原样返回，内联引用按页可完整拼回", async () => {
    const saveCalls: any[] = [];
    const store = {
      async saveText(request: any) {
        saveCalls.push(request);
        throw new Error("短结果不应触发写盘");
      },
    };
    const { ctx, warnings } = makeCtx(store);
    const raw = "短结果 ✅：中文和 emoji 🚀 𠀀 必须原样返回。";
    const refs: BackgroundResultRef[] = [];
    const out = await budgetSubagentResult(ctx, makeExec("sess-short"), raw, {
      enabled: true,
      maxChars: 200,
      scope: "test",
      label: "short",
      onFullResult: (ref) => refs.push(ref),
    });
    assert.equal(out, raw, "短结果必须原样返回");
    assert.equal(saveCalls.length, 0, "短结果不应写盘");
    assert.equal(warnings.length, 0, "短结果不应产生裁剪告警");
    assert.equal(refs.length, 1, "短结果应触发一次内联引用回调");
    const ref = refs[0];
    assert.equal(ref.total, Buffer.byteLength(raw, "utf8"));
    assert.ok(Object.isFrozen(ref));
    assert.deepEqual(Object.keys(ref), ["total"]);
    const whole = await readBackgroundResult(ref, 0, BACKGROUND_RESULT_MAX_SEGMENT_BYTES);
    assert.deepEqual(whole, { text: raw, offset: 0, nextOffset: ref.total, total: ref.total, hasMore: false });
    const slices = await readPages(ref, 4);
    assert.ok(slices.length > 1, "小页读取短结果也应多页");
    assert.equal(slices.map((s) => s.text).join(""), raw);
    assert.ok(Buffer.concat(slices.map((s) => Buffer.from(s.text, "utf8"))).equals(Buffer.from(raw, "utf8")));
  });

  await check("空正文成功任务（预算开/关）：不写盘，产生 total=0 的内联引用且可读空尾页", async () => {
    for (const enabled of [true, false]) {
      const saveCalls: any[] = [];
      const store = {
        async saveText(request: any) {
          saveCalls.push(request);
          throw new Error("空正文不应写盘");
        },
      };
      const { ctx, warnings } = makeCtx(store);
      const refs: BackgroundResultRef[] = [];
      const out = await budgetSubagentResult(ctx, makeExec("sess-empty"), "", {
        enabled,
        maxChars: 240,
        scope: "test",
        label: "empty-" + String(enabled),
        onFullResult: (ref) => refs.push(ref),
      });
      assert.equal(out, "", "空正文必须原样返回");
      assert.equal(saveCalls.length, 0, "空正文不应写盘");
      assert.equal(warnings.length, 0, "空正文不应产生告警");
      assert.equal(refs.length, 1, "空正文应触发一次内联引用回调（enabled=" + enabled + "）");
      const ref = refs[0];
      assert.equal(ref.total, 0);
      assert.deepEqual(Object.keys(ref), ["total"]);
      assert.ok(Object.isFrozen(ref));
      const whole = await readBackgroundResult(ref, 0, BACKGROUND_RESULT_MAX_SEGMENT_BYTES);
      assert.deepEqual(whole, { text: "", offset: 0, nextOffset: 0, total: 0, hasMore: false });
      await expectReadCode(readBackgroundResult(ref, 1, 4096), "BACKGROUND_RESULT_INVALID_OFFSET");
    }
  });

  await check("budget.enabled=false：短结果内联原样返回；大文本独立走同一原生 spill 且只写一次", async () => {
    const shortReal = makeRealStore(dir, "disabled-short.txt");
    const shortCtx = makeCtx(shortReal.store);
    const shortRefs: BackgroundResultRef[] = [];
    const shortRaw = "禁用预算短结果 🚀";
    const shortOut = await budgetSubagentResult(shortCtx.ctx, makeExec("sess-disabled-short"), shortRaw, {
      enabled: false,
      maxChars: 200,
      scope: "test",
      label: "disabled-short",
      onFullResult: (ref) => shortRefs.push(ref),
    });
    assert.equal(shortOut, shortRaw, "关闭预算短结果必须原样返回");
    assert.equal(shortReal.calls.length, 0, "短结果不应写盘");
    assert.equal(shortCtx.warnings.length, 0, "关闭预算短结果不应告警");
    assert.equal(shortRefs.length, 1, "关闭预算短结果仍应产生内联引用");
    assert.equal(shortRefs[0].total, Buffer.byteLength(shortRaw, "utf8"));
    const shortRead = await readBackgroundResult(shortRefs[0], 0, 4096);
    assert.equal(shortRead.text, shortRaw);
    assert.equal(shortRead.hasMore, false);

    const longReal = makeRealStore(dir, "disabled-long.txt");
    const longCtx = makeCtx(longReal.store);
    const longRefs: BackgroundResultRef[] = [];
    const longRaw = "🚀".repeat(2049);
    assert.ok(longRaw.length < 5000 && Buffer.byteLength(longRaw, "utf8") > BACKGROUND_RESULT_INLINE_MAX_BYTES);
    const longOut = await budgetSubagentResult(longCtx.ctx, makeExec("sess-disabled-long"), longRaw, {
      enabled: false,
      maxChars: 5000,
      scope: "test",
      label: "disabled-long",
      onFullResult: (ref) => longRefs.push(ref),
    });
    assert.equal(longOut, longRaw, "关闭预算长结果必须原样返回");
    assert.equal(longReal.calls.length, 1, "未裁剪大文本应独立调用 spillStore.saveText 一次");
    assert.equal(longReal.calls[0].content, longRaw, "独立落盘内容必须为完整原文");
    assert.equal(longReal.calls[0].owner?.sessionId, "sess-disabled-long");
    assert.equal(longCtx.warnings.length, 0, "独立落盘成功不应告警");
    assert.equal(longRefs.length, 1, "独立落盘成功应产生文件引用");
    assert.equal(longRefs[0].total, Buffer.byteLength(longRaw, "utf8"));
    const slices = await readPages(longRefs[0], 4096);
    assert.equal(slices.map((s) => s.text).join(""), longRaw);
    assert.equal(createInlineBackgroundResultRef(longRaw), undefined, "超过内联字节上限不得内联");
  });

  await check("未超预算但 UTF-8 字节超过 8192：原样返回，独立落盘一次并产生可读引用（不内联）", async () => {
    const real = makeRealStore(dir, "untruncated-over-inline.txt");
    const { ctx, warnings } = makeCtx(real.store);
    const exact = "🚀".repeat(2048);
    assert.equal(Buffer.byteLength(exact, "utf8"), BACKGROUND_RESULT_INLINE_MAX_BYTES);
    const inlineExact = createInlineBackgroundResultRef(exact);
    assert.ok(inlineExact && inlineExact.total === BACKGROUND_RESULT_INLINE_MAX_BYTES, "恰好 8192 字节应创建内联引用");
    const raw = "🚀".repeat(2049);
    assert.ok(raw.length < 5000 && Buffer.byteLength(raw, "utf8") > BACKGROUND_RESULT_INLINE_MAX_BYTES);
    const refs: BackgroundResultRef[] = [];
    const out = await budgetSubagentResult(ctx, makeExec("sess-inline-over"), raw, {
      enabled: true,
      maxChars: 5000,
      scope: "test",
      label: "inline-over",
      onFullResult: (ref) => refs.push(ref),
    });
    assert.equal(out, raw, "未超字符预算必须原样返回");
    assert.equal(real.calls.length, 1, "未裁剪但超出内联上限应独立落盘一次");
    assert.equal(real.calls[0].content, raw);
    assert.equal(real.calls[0].owner?.sessionId, "sess-inline-over");
    assert.equal(warnings.length, 0, "未超字符预算不应产生裁剪告警");
    assert.equal(refs.length, 1, "未裁剪大文本应产生文件引用");
    assert.equal(refs[0].total, Buffer.byteLength(raw, "utf8"));
    const slices = await readPages(refs[0], 4096);
    assert.equal(slices.map((s) => s.text).join(""), raw);
    assert.equal(createInlineBackgroundResultRef(raw), undefined);
    assert.equal(createInlineBackgroundResultRef(123 as any), undefined);
  });

  await check("未裁剪大文本独立落盘失败：原结果原样返回、无可信引用、返回/告警不泄露路径", async () => {
    const secretPath = join(dir, "secret-independent-failure.txt");
    let calls = 0;
    const store = {
      async saveText() {
        calls += 1;
        throw new Error("EACCES: permission denied, open '" + secretPath + "'");
      },
    };
    const { ctx, warnings } = makeCtx(store);
    const raw = "🚀".repeat(2049);
    const refs: BackgroundResultRef[] = [];
    const out = await budgetSubagentResult(ctx, makeExec("sess-independent-fail"), raw, {
      enabled: false,
      maxChars: 5000,
      scope: "test",
      label: "independent-fail",
      onFullResult: (ref) => refs.push(ref),
    });
    assert.equal(calls, 1, "应尝试独立落盘一次");
    assert.equal(out, raw, "保存失败不得影响任务原结果");
    assert.equal(refs.length, 0, "保存失败必须明确无引用");
    const exposed = warnings.join("\n");
    for (const leak of [secretPath, dir, "secret-independent-failure", "EACCES", "permission denied", "open '"]) {
      assert.ok(!out.includes(leak) && !exposed.includes(leak), "保存失败不得泄露：" + leak + " → " + exposed);
    }
  });

  await check("onFullResult 回调抛错：不影响原结果返回，告警不泄露原始错误消息", async () => {
    const { ctx, warnings } = makeCtx(makeRealStore(dir, "callback-throw.txt").store);
    const raw = "回调抛错的短结果";
    const out = await budgetSubagentResult(ctx, makeExec("sess-callback-throw"), raw, {
      enabled: true,
      maxChars: 200,
      scope: "test",
      label: "callback-throw",
      onFullResult: () => {
        throw new Error("open 'C:\\secret\\callback-path.txt' failed");
      },
    });
    assert.equal(out, raw, "回调抛错不得影响返回文本");
    assert.equal(warnings.length, 1);
    assert.ok(!warnings[0].includes("secret") && !warnings[0].includes("callback-path") && !warnings[0].includes("open '"),
      "回调告警不得泄露原始错误消息：" + warnings[0]);
  });

  await check("伪造引用：普通对象/复制/继承/路径/代理等一律 INVALID_REF，不泄露路径", async () => {
    const inline = createInlineBackgroundResultRef("可信短结果");
    assert.ok(inline, "应创建内联引用");
    const fakeRefs: any[] = [
      null,
      undefined,
      0,
      "ref",
      [],
      {},
      { total: inline.total },
      Object.assign({}, inline),
      Object.freeze({ total: inline.total }),
      Object.create(inline),
      { total: inline.total, locator: longLocator, path: longLocator },
      longLocator,
      new Proxy(inline, {}),
    ];
    for (const fake of fakeRefs) {
      const err = await expectReadCode(readBackgroundResult(fake, 0, 16), "BACKGROUND_RESULT_INVALID_REF");
      assert.equal(err.message, "无效的后台结果引用");
      for (const leak of [longLocator, dir, "secret-long-result"]) {
        assert.ok(!String(err.message).includes(leak), "INVALID_REF 错误不得泄露路径");
      }
    }
  });

  await check("落盘引用创建：空 locator/不存在/bytes 不符/文件尺寸不符均安全失败且不泄露路径", async () => {
    const raw = "可信原文🚀";
    let err = expectThrowCode(() => createBackgroundResultRefFromSpill(raw, { locator: "" }), "BACKGROUND_RESULT_UNAVAILABLE");
    assert.equal(err.message, "后台结果原文不可用");

    const missing = join(dir, "secret-missing-result.txt");
    err = expectThrowCode(() => createBackgroundResultRefFromSpill(raw, { locator: missing }), "BACKGROUND_RESULT_UNAVAILABLE");
    assert.equal(err.message, "后台结果原文不可用");
    for (const leak of [missing, dir, "secret-missing-result"]) {
      assert.ok(!String(err.message).includes(leak), "缺失文件错误不得泄露路径");
    }

    const mismatch = join(dir, "secret-bytes-mismatch.txt");
    writeFileSync(mismatch, raw, "utf8");
    err = expectThrowCode(
      () => createBackgroundResultRefFromSpill(raw, { locator: mismatch, bytes: Buffer.byteLength(raw, "utf8") + 1 }),
      "BACKGROUND_RESULT_INTEGRITY",
    );
    assert.equal(err.message, "后台结果原文校验失败");
    for (const leak of [mismatch, dir, "secret-bytes-mismatch"]) {
      assert.ok(!String(err.message).includes(leak), "bytes 不符错误不得泄露路径");
    }

    const wrongSize = join(dir, "secret-wrong-size.txt");
    writeFileSync(wrongSize, "x", "utf8");
    err = expectThrowCode(() => createBackgroundResultRefFromSpill(raw, { locator: wrongSize }), "BACKGROUND_RESULT_INTEGRITY");
    assert.equal(err.message, "后台结果原文校验失败");
    for (const leak of [wrongSize, dir, "secret-wrong-size"]) {
      assert.ok(!String(err.message).includes(leak), "文件尺寸不符错误不得泄露路径");
    }
  });

  await check("存储失败：saveText 抛错（错误含敏感路径）→ 不触发回调、不泄露路径到返回文本", async () => {
    const secretPath = join(dir, "secret-write-failure.txt");
    let calls = 0;
    const store = {
      async saveText(_request: any) {
        calls += 1;
        throw new Error("ENOSPC: no space left on device, open '" + secretPath + "'");
      },
    };
    const { ctx, warnings } = makeCtx(store);
    const refs: BackgroundResultRef[] = [];
    const out = await budgetSubagentResult(ctx, makeExec("sess-spill-fail"), RAW, {
      enabled: true,
      maxChars: 240,
      scope: "test",
      label: "spill-fail",
      onFullResult: (ref) => refs.push(ref),
    });
    assert.equal(calls, 1, "超预算应尝试落盘一次");
    assert.equal(refs.length, 0, "落盘失败不得触发引用回调");
    assert.equal(typeof out, "string");
    assert.notEqual(out, RAW);
    assert.ok(out.includes("已省略"), "落盘失败仍应返回裁剪结果");
    assert.ok(out.includes("落盘失败"), "裁剪标记应使用安全回退文案");
    const exposed = warnings.join("\n");
    for (const leak of [secretPath, dir, "secret-write-failure", "ENOSPC", "no space left", "open '"]) {
      assert.ok(!out.includes(leak) && !exposed.includes(leak), "存储失败返回文本/告警不得泄露：" + leak + " → " + exposed);
    }
  });

  await check("文件被删除：读取抛出 UNAVAILABLE，错误不含路径/文件名/ENOENT", async () => {
    const built = await longRefFromBudget(dir, "secret-deleted-result.txt", RAW, "deleted");
    assert.equal(built.refs.length, 1);
    const ref = built.refs[0];
    assert.ok(readFileSync(built.locator).equals(Buffer.from(RAW, "utf8")));
    unlinkSync(built.locator);
    const err = await expectReadCode(readBackgroundResult(ref, 0, 16), "BACKGROUND_RESULT_UNAVAILABLE");
    assert.equal(err.message, "后台结果原文不可用");
    const exposed = [err.name, err.message, err.code, String(err)].join("\n");
    for (const leak of [built.locator, dir, "secret-deleted-result", "ENOENT", "no such file", "open"]) {
      assert.ok(!exposed.includes(leak), "删除后的错误不得泄露：" + leak + " → " + exposed);
    }
  });

  await check("文件被同长度内容替换：读取抛出 INTEGRITY，错误不泄露新旧文件或路径", async () => {
    const built = await longRefFromBudget(dir, "secret-replaced-result.txt", RAW, "replaced");
    assert.equal(built.refs.length, 1);
    const ref = built.refs[0];
    const source = join(dir, "secret-replacement-source.txt");
    writeFileSync(source, Buffer.alloc(ref.total, 0x41));
    assert.equal(Buffer.byteLength(readFileSync(source)), ref.total, "替换文件必须与原文件等长");
    renameSync(source, built.locator);
    const err = await expectReadCode(readBackgroundResult(ref, 0, 16), "BACKGROUND_RESULT_INTEGRITY");
    assert.equal(err.message, "后台结果原文校验失败");
    const exposed = [err.name, err.message, err.code, String(err)].join("\n");
    for (const leak of [built.locator, source, dir, "secret-replaced-result", "secret-replacement-source", "ENOENT"]) {
      assert.ok(!exposed.includes(leak), "替换后的错误不得泄露：" + leak + " → " + exposed);
    }
    // 再替换为不同长度：仍须安全失败，不透出路径
    writeFileSync(built.locator, "short", "utf8");
    const errSize = await expectReadCode(readBackgroundResult(ref, 0, 16), "BACKGROUND_RESULT_UNAVAILABLE");
    assert.equal(errSize.message, "后台结果原文不可用");
    const exposedSize = [errSize.name, errSize.message, errSize.code, String(errSize)].join("\n");
    for (const leak of [built.locator, dir, "secret-replaced-result"]) {
      assert.ok(!exposedSize.includes(leak), "变长替换后的错误不得泄露：" + leak);
    }
  });

  await check("落盘引用创建拒绝符号链接 locator，错误不泄露目标路径", () => {
    const raw = "符号链接拒绝原文🚀";
    const target = join(dir, "secret-symlink-target.txt");
    writeFileSync(target, raw, "utf8");
    const link = join(dir, "secret-symlink-locator.txt");
    try {
      symlinkSync(target, link, "file");
    } catch (error) {
      console.log("  (跳过符号链接创建用例：当前环境不允许创建符号链接："
        + (error instanceof Error ? error.name : String(error)) + ")");
      return;
    }
    const err = expectThrowCode(
      () => createBackgroundResultRefFromSpill(raw, { locator: link }),
      "BACKGROUND_RESULT_UNAVAILABLE",
    );
    const exposed = [err.name, err.message, err.code, String(err)].join("\n");
    for (const leak of [link, target, dir, "secret-symlink"]) {
      assert.ok(!exposed.includes(leak), "符号链接拒绝错误不得泄露路径：" + leak);
    }
  });

  await check("引用读取不跟随符号链接替换：安全失败且不泄露路径", async () => {
    const built = await longRefFromBudget(dir, "secret-symlink-swap.txt", RAW, "symlink-swap");
    assert.equal(built.refs.length, 1);
    const target = join(dir, "secret-symlink-swap-target.txt");
    writeFileSync(target, RAW, "utf8");
    const link = join(dir, "secret-symlink-replacement.txt");
    try {
      symlinkSync(target, link, "file");
    } catch (error) {
      console.log("  (跳过符号链接读取用例：当前环境不允许创建符号链接："
        + (error instanceof Error ? error.name : String(error)) + ")");
      return;
    }
    unlinkSync(built.locator);
    renameSync(link, built.locator);
    const err = await expectReadCode(readBackgroundResult(built.refs[0], 0, 64), "BACKGROUND_RESULT_UNAVAILABLE");
    const exposed = [err.name, err.message, err.code, String(err)].join("\n");
    for (const leak of [built.locator, target, dir, "secret-symlink"]) {
      assert.ok(!exposed.includes(leak), "符号链接读取错误不得泄露路径：" + leak);
    }
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error("\nFAIL background-result: " + failures.length + " failed / " + (passed + failures.length) + " checks");
  process.exit(1);
}
console.log("\nPASS background-result: " + passed + " checks");
