// test/native-takeover.ts —— 批4「入口瘦身」恢复开关真值源 + Config 默认值 + 接线守卫
//
// 覆盖：
//   ① resolveNativeTakeover / nativeTakeoverEnabled：缺失、残缺、非布尔、holder 抛错一律按停用（严格 === true 才算恢复）
//   ② Config schema：nativeTakeover 三键默认 false（volatile holder 可 get），显式置 true 才恢复
//   ③ index.ts 接线：todoGate 每次事件现读；compactConfirm 服务端常驻、调用期现读开关；预算守卫与 tokenMeter 告警保留
// 用法：node test/native-takeover.ts（需先 build；node >= 24 类型剥离）
import assert from "node:assert";
import { readFileSync } from "node:fs";
import {
  NATIVE_TAKEOVER_DEFAULTS,
  nativeTakeoverEnabled,
  resolveNativeTakeover,
} from "../src/native-takeover.ts";
import { Config } from "../lib/index.js";

let pass = 0;
let fail = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    console.log("  " + name + ": PASS");
    pass++;
  } catch (err) {
    console.log("  " + name + ": FAIL — " + (err instanceof Error ? err.message : String(err)));
    fail++;
  }
}

console.log("===== ① 开关真值源 =====");
check("默认全 false（原生接管）", () => {
  assert.deepEqual({ ...NATIVE_TAKEOVER_DEFAULTS }, { todoReminder: false, compactConfirm: false, jobOutputView: false });
  assert.deepEqual(resolveNativeTakeover(undefined), { todoReminder: false, compactConfirm: false, jobOutputView: false });
});
check("缺失 / null / 非对象 / 数组 / 字符串 / 数字 一律停用", () => {
  for (const bad of [undefined, null, 0, 1, "", "true", true, [], [true]]) {
    assert.deepEqual(resolveNativeTakeover(bad), { todoReminder: false, compactConfirm: false, jobOutputView: false });
  }
});
check("只认严格布尔 true（'true' / 1 / {} 不恢复）", () => {
  assert.deepEqual(resolveNativeTakeover({ todoReminder: "true", compactConfirm: 1, jobOutputView: {} }), { todoReminder: false, compactConfirm: false, jobOutputView: false });
  assert.deepEqual(resolveNativeTakeover({ todoReminder: true, compactConfirm: true, jobOutputView: true }), { todoReminder: true, compactConfirm: true, jobOutputView: true });
});
check("逐键独立：只开一个不影响其他两个", () => {
  assert.deepEqual(resolveNativeTakeover({ jobOutputView: true }), { todoReminder: false, compactConfirm: false, jobOutputView: true });
  assert.deepEqual(resolveNativeTakeover({ compactConfirm: true }), { todoReminder: false, compactConfirm: true, jobOutputView: false });
  assert.deepEqual(resolveNativeTakeover({ todoReminder: true }), { todoReminder: true, compactConfirm: false, jobOutputView: false });
});
check("volatile holder { get() } 解包；get 抛错 → 全部停用（不抛）", () => {
  assert.equal(resolveNativeTakeover({ get: () => ({ todoReminder: true }) }).todoReminder, true);
  assert.deepEqual(resolveNativeTakeover({ get: () => { throw new Error("ref 失效"); } }), { todoReminder: false, compactConfirm: false, jobOutputView: false });
});
check("nativeTakeoverEnabled 单键读取", () => {
  const v = { compactConfirm: true };
  assert.equal(nativeTakeoverEnabled(v, "compactConfirm"), true);
  assert.equal(nativeTakeoverEnabled(v, "todoReminder"), false);
  assert.equal(nativeTakeoverEnabled(undefined, "jobOutputView"), false);
});

console.log("===== ② Config schema 默认值（volatile） =====");
const BASE = { councillors: [], councilTimeoutMs: 180000, installPresets: false };
function takeoverOf(parsed: any): any {
  const holder = parsed.nativeTakeover;
  return typeof holder?.get === "function" ? holder.get() : holder;
}
check("旧调用方不传 nativeTakeover → 三键默认 false", () => {
  const parsed: any = Config(BASE as any);
  assert.deepEqual({ ...takeoverOf(parsed) }, { todoReminder: false, compactConfirm: false, jobOutputView: false });
});
check("Config 输出的 nativeTakeover 是 volatile holder（.get() 可读，热更新同一引用）", () => {
  const parsed: any = Config(BASE as any);
  assert.equal(typeof parsed.nativeTakeover?.get, "function");
});
check("显式 nativeTakeover.{todoReminder|compactConfirm|jobOutputView}=true 逐项恢复", () => {
  assert.deepEqual({ ...takeoverOf(Config({ ...BASE, nativeTakeover: { todoReminder: true } } as any)) }, { todoReminder: true, compactConfirm: false, jobOutputView: false });
  assert.deepEqual({ ...takeoverOf(Config({ ...BASE, nativeTakeover: { compactConfirm: true } } as any)) }, { todoReminder: false, compactConfirm: true, jobOutputView: false });
  assert.deepEqual({ ...takeoverOf(Config({ ...BASE, nativeTakeover: { jobOutputView: true } } as any)) }, { todoReminder: false, compactConfirm: false, jobOutputView: true });
});
check("显式三键全开", () => {
  const v = takeoverOf(Config({ ...BASE, nativeTakeover: { todoReminder: true, compactConfirm: true, jobOutputView: true } } as any));
  assert.deepEqual({ ...v }, { todoReminder: true, compactConfirm: true, jobOutputView: true });
});

console.log("===== ③ index.ts 接线守卫（静态） =====");
const indexSrc = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
check("nativeTakeover 字段是 volatileSchema（设置页可读可写）", () => {
  assert.ok(indexSrc.includes("nativeTakeover: volatileSchema(NativeTakeoverSettingsSchema)"));
  assert.ok(indexSrc.includes('import { resolveNativeTakeover } from "./native-takeover.ts";'));
});
check("todoGate：enabled 回调读 nativeTakeover.todoReminder（默认 false → 不催办）", () => {
  // 容忍多行排版：把空白折叠后再匹配。
  const flat = indexSrc.replace(/\s+/g, " ");
  assert.ok(flat.includes("registerTodoGate(ctx, { enabled: () => resolveNativeTakeover(config.nativeTakeover).todoReminder, })"), "registerTodoGate 必须传入读 nativeTakeover.todoReminder 的 enabled 回调");
});
check("compactConfirm：服务端始终安装，enabled 回调在每次调用现读 nativeTakeover.compactConfirm", () => {
  const flat = indexSrc.replace(/\s+/g, " ");
  assert.ok(
    flat.includes('ctx.effect(() => { const installed = installCompactConfirmation(ctx, { enabled: () => resolveNativeTakeover(config.nativeTakeover).compactConfirm, }); return () => installed.dispose(); }, "cohub.compactConfirm()");'),
    "compactConfirm effect 必须无条件安装并传入现读配置的 enabled 回调",
  );
  assert.equal(/if \(resolveNativeTakeover\(config\.nativeTakeover\)\.compactConfirm\)\s*\{\s*ctx\.effect/.test(indexSrc), false, "不得再按挂载时快照包裹整段安装");
});
check("currentSettings 透传 nativeTakeover 给 delegate / delegate_batch", () => {
  assert.ok(indexSrc.includes("nativeTakeover: resolveNativeTakeover(config.nativeTakeover),"));
});
check("上下文预算守卫保留：tokenMeter 仅告警不阻断；自动压缩链已移除（不再挂 pre-step 预算闸门）", () => {
  assert.ok(indexSrc.includes("cb.messageTokens <= guard.warnMessageTokens"));
  assert.ok(indexSrc.includes("[cohub budget] 上下文告警"));
  assert.equal(indexSrc.includes("registerDelegationBudgetGate"), false, "自动压缩 pre-step 闸门必须已移除");
  assert.equal(indexSrc.includes('"cohub.contextBudget()"'), false, "contextBudget effect 必须已移除");
});
check("原生自动压缩不被阻碍：index 代码不订阅 compaction 事件 / 不挂钩 preCompact 做确认", () => {
  const codeOnly = indexSrc.split("\n").filter((line) => !/^\s*\/\//.test(line)).join("\n");
  assert.equal(codeOnly.includes("preCompactHook"), false);
  assert.equal(codeOnly.includes('"compaction/'), false);
  assert.equal(codeOnly.includes("'compaction/"), false);
  assert.equal(codeOnly.includes("ctx.compaction"), false);
});
check("批2 的背景任务服务接线保持不变（cohubBackgroundTasks 仍 provide）", () => {
  assert.ok(indexSrc.includes("COHUB_BACKGROUND_TASKS_SERVICE"));
  assert.ok(indexSrc.includes("cohubBackgroundTasks"));
  assert.ok(indexSrc.includes('"cohub: background-tasks"'));
});

console.log("\n总计：" + (pass + fail) + " 条断言，PASS " + pass + "，FAIL " + fail);
process.exit(fail ? 1 : 0);
