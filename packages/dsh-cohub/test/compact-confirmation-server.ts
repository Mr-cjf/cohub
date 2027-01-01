// test/compact-confirmation-server.ts —— 上下文压缩确认：宿主侧状态机 + 桥接门禁
// 用法：node test/compact-confirmation-server.ts（node >= 24 类型剥离）
// 边界：可控假宿主（内存 view / 假 compactNow），不启动真实 DSH、不建 model request、
// 不读写用户 profile。真实链路（ctx.compaction.compactNow）只在 installCompactConfirmation
// 里调用，本测试用 deps.compact 注入点验证「真实调用一次」而不是字符串命令。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compactThresholdFormulaFor,
  createCompactConfirmServer,
  readHostThreshold,
  readPressureTokens,
  COMPACT_CONFIRM_ACT_METHOD,
  COMPACT_CONFIRM_READ_METHOD,
} from "../src/compact-confirmation.ts";
import { probeHostCompactionVersionFromEntries } from "../src/host-compaction-version.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}
async function checkThrows(name: string, fn: () => Promise<unknown>) {
  let threw = false;
  try { await fn(); } catch { threw = true; }
  check(name, threw);
}

// 可控宿主：一个 session → 一份可变视图
type Fake = {
  idle: boolean;
  pressureTokens: number | null;
  thresholdTokens: number | null;
  contextWindow?: number | null;
};
const views = new Map<string, Fake>();
const compactCalls: { sessionId: string; commandId: string }[] = [];
let compactImpl: (sessionId: string) => Promise<{ ok: boolean; message?: string }> = async () => ({ ok: true });

const server = createCompactConfirmServer({
  view(sessionId) {
    const v = views.get(sessionId);
    if (!v) throw new Error("会话不存在或无权访问");
    return { sessionId, idle: v.idle, pressureTokens: v.pressureTokens, thresholdTokens: v.thresholdTokens, contextWindow: v.contextWindow ?? null };
  },
  async compact(sessionId, commandId) {
    compactCalls.push({ sessionId, commandId });
    return compactImpl(sessionId);
  },
  summarize(sessionId) {
    return sessionId === "with-summary" ? { text: "## 交接草稿\n- 已完成 A", source: "compaction-summary" } : null;
  },
});

console.log("[1] 压力 / 阈值 / 未知数据");
views.set("low", { idle: true, pressureTokens: 1000, thresholdTokens: 8000 });
let s = server.read({ sessionId: "low" });
check("低于阈值 → offer 为空", s.offer === null);
check("低于阈值 → reason=no-pressure", s.reason === "no-pressure");
check("pressureTokens 真实透出", s.pressureTokens === 1000 && s.thresholdTokens === 8000);
check("不伪造 contextWindow（未提供 → undefined/null）", s.contextWindow === undefined || s.contextWindow === null);

views.set("high", { idle: true, pressureTokens: 9000, thresholdTokens: 8000, contextWindow: 128000 });
s = server.read({ sessionId: "high" });
check("达到阈值 → offer 非空", s.offer !== null);
check("offer 用真实压力/阈值", s.offer!.pressureTokens === 9000 && s.offer!.thresholdTokens === 8000);
check("ratio 为真实占比", Math.abs(s.offer!.ratio - 9000 / 8000) < 1e-9 || s.offer!.ratio === 1);
check("idle + 首读 → autoPrompt=true（同阶段自动弹一次）", s.autoPrompt === true);
check("epoch/nonce 已分配", s.epoch >= 1 && typeof s.nonce === "string" && s.nonce.length > 0);

views.set("unknown-threshold", { idle: true, pressureTokens: 9000, thresholdTokens: null });
s = server.read({ sessionId: "unknown-threshold" });
check("阈值未知 → offer 为空（只手动入口）", s.offer === null && s.reason === "threshold-unknown");
check("阈值未知 → thresholdTokens=null（不写死 272K）", s.thresholdTokens === null);
check("阈值未知 → 不自动弹", s.autoPrompt === false);

views.set("unknown-pressure", { idle: true, pressureTokens: null, thresholdTokens: 8000 });
s = server.read({ sessionId: "unknown-pressure" });
check("压力未知 → offer 为空", s.offer === null && s.reason === "pressure-unknown");

// 阈值/压力的真实来源适配
console.log("[2] 真实来源适配（宿主形状）");
check("BasicCompactionConfig.thresholdTokens 可读", readHostThreshold({ config: { thresholdTokens: 72000 } }) === 72000);
check("policy.target 无阈值 → null", readHostThreshold({ policy: { thresholdRatio: 0.9 } }) === null);
check("无 compaction 服务 → null", readHostThreshold(undefined) === null);
check("contextPressure.pressureTokens 优先", readPressureTokens({ contextPressure: () => ({ pressureTokens: 4321 }) }, {}) === 4321);
check("累计 usage 不冒充压力", readPressureTokens({ tokenUsage: () => ({ totalTokens: 999999 }) }, {}) === null);
check("无 tokenMeter → null", readPressureTokens(undefined, {}) === null);

console.log("[2b] 阈值兜底公式（0.4 新式 vs 旧宿主）");
// 宿主 0.4.0-rc.2 lib/index.js:248-250：thresholdTokens = floor(min(W*ratio, W - headroom))，
// 压力预算不扣 reservedCompletionTokens；旧宿主（<0.4.0）按 W - reserved - headroom 扣。
check(
  "公式分支：0.4.0-rc.2 / alpha.1 / rc.1 → 0.4（忽略 prerelease 后缀）",
  compactThresholdFormulaFor("0.4.0-rc.2") === "0.4" &&
    compactThresholdFormulaFor("0.4.0-alpha.1") === "0.4" &&
    compactThresholdFormulaFor("0.4.0-rc.1") === "0.4",
);
check(
  "公式分支：0.3.0-rc.2 / 0.2.2-rc.1 → legacy",
  compactThresholdFormulaFor("0.3.0-rc.2") === "legacy" && compactThresholdFormulaFor("0.2.2-rc.1") === "legacy",
);
check(
  "公式分支：读不到版本（null / 不可解析）→ 默认 0.4 新式",
  compactThresholdFormulaFor(null) === "0.4" &&
    compactThresholdFormulaFor(undefined) === "0.4" &&
    compactThresholdFormulaFor("unknown") === "0.4",
);
// W=200000，显式 ratio=0.9 / headroom=32768：ratioBound=180000
//   0.4：budget = 200000 - 32768 = 167232（reserved=8192 不参与）
//   legacy：budget = 200000 - 8192 - 32768 = 159040
check(
  "0.4 公式不扣 reserved（W-headroom）",
  readHostThreshold({ config: { thresholdRatio: 0.9, headroomTokens: 32768 } }, null, 200000, 8192, "0.4") === 167232,
);
check(
  "旧宿主公式扣 reserved（W-reserved-headroom）",
  readHostThreshold({ config: { thresholdRatio: 0.9, headroomTokens: 32768 } }, null, 200000, 8192, "legacy") === 159040,
);
// 配置未声明 → 按分支取宿主源码默认：0.4 用 0.9/32768；legacy 用 0.8/65536
check(
  "0.4 源码默认 0.9 / 32768",
  readHostThreshold({ config: {} }, null, 200000, 0, "0.4") === 167232,
);
check(
  "旧宿主源码默认 0.8 / 65536",
  readHostThreshold({ config: {} }, null, 200000, 0, "legacy") === 134464,
);
check("旧宿主 reserved 未知 → null（不给精确阈值）", readHostThreshold({ config: {} }, null, 200000, null, "legacy") === null);
check("0.4 公式不依赖 reserved（未知也能给）", readHostThreshold({ config: {} }, null, 200000, null, "0.4") === 167232);
check(
  "已解析 spec.thresholdTokens 仍最优先（不再重算）",
  readHostThreshold({ spec: { thresholdTokens: 150000 } }, null, 200000, 8192, "0.4") === 150000,
);

console.log("[2c] 宿主版本探测：从入口向上找 node_modules/<宿主包>");
// 真实部署里插件在 ~/.dsh/profiles/*/node_modules/dsh-cohub，宿主包在 /opt/dsh/node_modules/...
// 两者不在同一棵树：只能从宿主主程序入口（process.argv）向上扫各层 node_modules。
const probeRoot = mkdtempSync(join(tmpdir(), "cohub-host-version-"));
try {
  const probePkg = join(probeRoot, "node_modules", "@deepseek-ai", "dsh-compaction-basic");
  mkdirSync(probePkg, { recursive: true });
  writeFileSync(
    join(probePkg, "package.json"),
    JSON.stringify({ name: "@deepseek-ai/dsh-compaction-basic", version: "0.3.0-rc.2" }),
  );
  const probeEntry = join(probeRoot, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  const found = probeHostCompactionVersionFromEntries([probeEntry]);
  check("入口向上能读到宿主包版本", found === "0.3.0-rc.2");
  check("读到的旧版本 → legacy 分支", compactThresholdFormulaFor(found) === "legacy");
  check(
    "node 选项（以 - 开头）被跳过",
    probeHostCompactionVersionFromEntries(["--import=/x/local-web.mjs", probeEntry]) === "0.3.0-rc.2",
  );
  check("无宿主包时返回 null", probeHostCompactionVersionFromEntries(["/nonexistent/bin.js"]) === null);
  check("包名不匹配的同名清单不被采信", (() => {
    const otherRoot = mkdtempSync(join(tmpdir(), "cohub-other-version-"));
    try {
      const otherPkg = join(otherRoot, "node_modules", "@deepseek-ai", "dsh-compaction-basic");
      mkdirSync(otherPkg, { recursive: true });
      writeFileSync(join(otherPkg, "package.json"), JSON.stringify({ name: "not-the-host-package", version: "9.9.9" }));
      return probeHostCompactionVersionFromEntries([join(otherRoot, "bin.js")]) === null;
    } finally {
      rmSync(otherRoot, { recursive: true, force: true });
    }
  })());
} finally {
  rmSync(probeRoot, { recursive: true, force: true });
}

console.log("[3] claim / dismiss 去重与抑制");
s = server.read({ sessionId: "high" });
let r = await server.act({ sessionId: "high", nonce: s.nonce, action: "claim" });
check("claim → ok", r.kind === "ok");
check("claim 后同阶段不再自动弹", server.read({ sessionId: "high" }).autoPrompt === false);
r = await server.act({ sessionId: "high", nonce: s.nonce, action: "dismiss" });
check("dismiss → ok", r.kind === "ok");
s = server.read({ sessionId: "high" });
check("dismiss 后本 epoch 无建议", s.offer === null && s.reason === "dismissed");
r = await server.act({ sessionId: "high", nonce: s.nonce, action: "dismiss" });
check("重复 dismiss 幂等 ok（去重）", r.kind === "ok");

console.log("[4] stale nonce 与输入变化");
s = server.read({ sessionId: "high" });
const oldNonce = s.nonce;
server.onSessionEvent("high", { type: "request/header" });
r = await server.act({ sessionId: "high", nonce: oldNonce, action: "dismiss" });
check("输入变化 → 旧 nonce stale", r.kind === "stale");
check("stale 返回新 nonce", r.nonce !== oldNonce && typeof r.nonce === "string");
r = await server.act({ sessionId: "high", nonce: "bogus", action: "compact" });
check("伪造 nonce → stale", r.kind === "stale");

console.log("[5] 双击 / busy / 单次真实调用");
views.set("dbl", { idle: true, pressureTokens: 12000, thresholdTokens: 8000 });
s = server.read({ sessionId: "dbl" });
let release: (v: { ok: boolean }) => void = () => {};
compactImpl = () => new Promise((resolve) => { release = resolve; });
const p1 = server.act({ sessionId: "dbl", nonce: s.nonce, action: "compact" });
const p2 = await server.act({ sessionId: "dbl", nonce: s.nonce, action: "compact" });
check("并发第二发 → busy", p2.kind === "busy");
check("读快照期间 reason=busy", server.read({ sessionId: "dbl" }).reason === "busy");
release({ ok: true });
const r1 = await p1;
check("第一发 → ok", r1.kind === "ok");
check("真实 compact 只调用一次", compactCalls.filter((c) => c.sessionId === "dbl").length === 1);
check("compact 传入非空 commandId（真实服务参数）", compactCalls.filter((c) => c.sessionId === "dbl")[0].commandId.length > 0);
check("压缩完成 → epoch 前进且旧 nonce 失效", r1.epoch! > s.epoch && r1.nonce !== s.nonce);
r = await server.act({ sessionId: "dbl", nonce: s.nonce, action: "compact" });
check("压缩后旧 nonce → stale", r.kind === "stale");

console.log("[6] 非 idle → busy（compactNow 准入）");
views.set("running", { idle: false, pressureTokens: 12000, thresholdTokens: 8000 });
s = server.read({ sessionId: "running" });
check("运行中 → 不自动弹", s.autoPrompt === false);
r = await server.act({ sessionId: "running", nonce: s.nonce, action: "compact" });
check("运行中压缩 → busy", r.kind === "busy");
check("运行中未调用 compactNow", compactCalls.filter((c) => c.sessionId === "running").length === 0);

console.log("[7] 自动压缩边界与失效");
views.set("auto", { idle: true, pressureTokens: 12000, thresholdTokens: 8000 });
s = server.read({ sessionId: "auto" });
check("自动压缩前 offer 存在", s.offer !== null);
server.onSessionEvent("auto", { type: "compaction/start", auto: true });
s = server.read({ sessionId: "auto" });
check("原生 auto 压缩后 → 清旧建议", s.offer === null && s.reason === "auto-compacted");
check("auto 压缩后旧 nonce 失效", s.nonce !== oldNonce);
r = await server.act({ sessionId: "auto", nonce: "stale-auto", action: "claim" });
check("auto 压缩后旧弹窗操作 → stale", r.kind === "stale");
server.onSessionEvent("auto", { type: "compaction/end" });
check("手动 compaction 事件同样清建议", server.read({ sessionId: "auto" }).offer === null);

console.log("[8] 跨 session 隔离");
const before = server.read({ sessionId: "high" }).nonce;
server.onSessionEvent("other-session", { type: "request/header" });
server.onSessionEvent("low", { type: "compaction/start", auto: true });
check("其他 session 事件不影响本 session nonce", server.read({ sessionId: "high" }).nonce === before);
check("状态按 session 独立登记", server.sessions().includes("high") && server.sessions().includes("low"));
check("未知 session 事件不建状态", !server.sessions().includes("never-seen"));

console.log("[9] 鉴权 / 错误恢复");
s = server.read({ sessionId: "ghost" });
check("无权限会话 → offer 为空且有说明", s.offer === null && typeof s.message === "string" && s.message!.includes("无权限"));
r = await server.act({ sessionId: "ghost", nonce: s.nonce, action: "compact" });
check("无权限会话压缩 → error", r.kind === "error");
check("无权限未触发 compactNow", compactCalls.every((c) => c.sessionId !== "ghost"));

views.set("err", { idle: true, pressureTokens: 12000, thresholdTokens: 8000 });
s = server.read({ sessionId: "err" });
compactImpl = async () => { throw new Error("compaction engine exploded"); };
r = await server.act({ sessionId: "err", nonce: s.nonce, action: "compact" });
check("压缩抛错 → error 且带原始消息", r.kind === "error" && String(r.message).includes("exploded"));
compactImpl = async () => ({ ok: true });
r = await server.act({ sessionId: "err", nonce: s.nonce, action: "compact" });
check("失败后锁已释放，可重试成功", r.kind === "ok");

console.log("[10] handoff：可信来源 vs 需生成");
views.set("with-summary", { idle: true, pressureTokens: 9000, thresholdTokens: 8000 });
s = server.read({ sessionId: "with-summary" });
check("有可信摘要 → recommended=handoff", s.offer?.recommended === "handoff");
r = await server.act({ sessionId: "with-summary", nonce: s.nonce, action: "handoff" });
check("有可信摘要 → 直接返回草稿 + 来源", r.kind === "ok" && typeof r.text === "string" && r.source === "compaction-summary");
views.set("no-summary", { idle: true, pressureTokens: 9000, thresholdTokens: 8000 });
s = server.read({ sessionId: "no-summary" });
check("无摘要 → recommended=compact", s.offer?.recommended === "compact");
r = await server.act({ sessionId: "no-summary", nonce: s.nonce, action: "handoff" });
check("无摘要 → requiresGeneration 明确", r.kind === "ok" && r.requiresGeneration === true && r.capability === "handoff-summary");
check("无摘要 → 不伪造已执行交接（无 text）", r.text === undefined);

console.log("[11] 契约常量与未知动作");
check("read wire 端点", COMPACT_CONFIRM_READ_METHOD === "cohub.compactConfirm/read");
check("act wire 端点", COMPACT_CONFIRM_ACT_METHOD === "cohub.compactConfirm/act");
s = server.read({ sessionId: "high" });
r = await server.act({ sessionId: "high", nonce: s.nonce, action: "nuke" as any });
check("未知动作 → error", r.kind === "error");
let leaked = false;
try { server.read({ sessionId: "ghost" }); } catch { leaked = true; }
check("view 抛错被 read 兜住不外泄", leaked === false);

console.log("[12] dispose");
server.dispose();
check("dispose 后状态清空", server.sessions().length === 0);

console.log("\nPASS " + pass + " / FAIL " + fail);
assert.equal(fail, 0, "有失败用例");
process.exit(fail === 0 ? 0 : 1);
