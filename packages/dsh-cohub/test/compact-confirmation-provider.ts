// test/compact-confirmation-provider.ts —— 压缩方式动态解析 + 确认动作契约
// 用法：node test/compact-confirmation-provider.ts（node >= 24 类型剥离）
// 边界（真实行为，不 mock 被测逻辑）：
//   · 未安装外部插件：零 external import/require，只按 Cordis 服务键与 globalThis 键探测；
//   · 外部服务存在但 verdict 非 active → 不劫持原生，也不还原被禁原生；
//   · verdict=active 且原生仍可用 → 冲突 → 清晰不可用（不随便选）；
//   · active 且无原生 → billion-context / model-request：act 只「准备请求」，
//     零 compactNow、零模型调用、不生成 mNNNN 范围与摘要；
//   · provider 切换 → 旧 nonce stale；失败不跨 provider 回退。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  BILI_COMPACTION_GATE_TELEMETRY_KEY,
  BILI_COMPACTION_POLICY_SERVICE,
  BILI_COMPACTION_VERDICT_KEY,
  NATIVE_COMPACTION_SERVICE,
  modelCompressionPrompt,
  resolveCompactProvider,
  type CompactProviderDescriptor,
} from "../src/compact-confirm-provider.ts";
import { createCompactConfirmServer } from "../src/compact-confirmation.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}

// ── 假宿主素材（形状复制真实源码，不是被测逻辑） ──────────────────────────
const nativeOk = { compactNow: async () => null };
const nativeNoCapability = { notACompactionService: true };
const biliPolicy = Object.freeze({ owner: "billion-context", issue: "#3354" });

type Ctx = (name: string) => unknown;
function viewOf(services: Record<string, unknown>): Ctx {
  return (name: string) => services[name];
}

function lookup(options: {
  services: Record<string, unknown>;
  scope?: "agent" | "mount" | "root";
  globals?: Record<string, any>;
  presetEntry?: string | null;
}) {
  const fn = viewOf(options.services);
  const scope = options.scope ?? "mount";
  return {
    agent: scope === "agent" ? fn : undefined,
    mount: scope === "mount" ? fn : undefined,
    root: scope === "root" ? fn : undefined,
    globals: options.globals ?? {},
    presetEntry: options.presetEntry ?? null,
  };
}

// ── [1] 未安装外部插件 ────────────────────────────────────────────────────
console.log("[1] 未安装外部插件：原生优先，普通 direct");
let p = resolveCompactProvider(lookup({ services: { [NATIVE_COMPACTION_SERVICE]: nativeOk } }));
check("未安装 + 原生可用 → id=native", p.id === "native");
check("未安装 + 原生可用 → mode=direct", p.mode === "direct");
check("未安装 + 原生可用 → available=true", p.available === true);
check("未安装 + 原生可用 → scope=mount 且置信 medium", p.scope === "mount" && p.confidence === "medium");

p = resolveCompactProvider(lookup({ services: {} }));
check("未安装且无原生 → id=unavailable", p.id === "unavailable");
check("未安装且无原生 → mode=unavailable 且 available=false", p.mode === "unavailable" && p.available === false);
check("未安装且无原生 → reason 明说未检测到", p.reason.includes("未检测到"));

// ── [2] 服务存在但未激活：不劫持 ─────────────────────────────────────────
console.log("[2] 外部服务存在但 verdict 非 active：不劫持原生");
p = resolveCompactProvider(
  lookup({
    services: { [BILI_COMPACTION_POLICY_SERVICE]: biliPolicy, [NATIVE_COMPACTION_SERVICE]: nativeOk },
    globals: { [BILI_COMPACTION_VERDICT_KEY]: "inactive" },
  }),
);
check("verdict=inactive + 原生可用 → 仍是 native/direct", p.id === "native" && p.mode === "direct");
check("verdict=inactive → 不劫持（reason 说明未激活）", p.reason.includes("未激活") || p.reason.includes("不劫持"));

p = resolveCompactProvider(
  lookup({
    services: { [BILI_COMPACTION_POLICY_SERVICE]: biliPolicy },
    globals: { [BILI_COMPACTION_VERDICT_KEY]: "kill-switched" },
  }),
);
check("仅有外部服务且非 active + 无原生 → unavailable", p.id === "unavailable" && p.available === false);
check("存在 ≠ 启用（reason 明说）", p.reason.includes("存在"));

p = resolveCompactProvider(lookup({ services: { [BILI_COMPACTION_POLICY_SERVICE]: biliPolicy } }));
check("verdict 缺失（未知）→ 不猜、直接不可用", p.id === "unavailable" && p.evidence.verdict === null);

// ── [3] verdict=active：model-request 分支 ───────────────────────────────
console.log("[3] verdict=active + 无原生：billion-context / model-request");
p = resolveCompactProvider(
  lookup({
    services: { [BILI_COMPACTION_POLICY_SERVICE]: biliPolicy },
    globals: { [BILI_COMPACTION_VERDICT_KEY]: "active" },
  }),
);
check("active + 服务可见 + 无原生 → id=billion-context", p.id === "billion-context");
check("active 分支 → mode=model-request 且 available", p.mode === "model-request" && p.available === true);
check("active 分支绝不谎称 direct", p.mode !== "direct");
check("无遥测 → 置信降为 low 且明说无法核实", p.confidence === "low" && p.reason.includes("未观测到 gate 遥测"));
check("reason 说明原生已被接管", p.reason.includes("接管"));
check("指纹含 verdict", p.fingerprint.includes("active"));

// ── [4] 两实现冲突：清晰不可用 ───────────────────────────────────────────
console.log("[4] verdict=active 却仍能看到原生 compactNow → 冲突");
p = resolveCompactProvider(
  lookup({
    services: { [BILI_COMPACTION_POLICY_SERVICE]: biliPolicy, [NATIVE_COMPACTION_SERVICE]: nativeOk },
    globals: { [BILI_COMPACTION_VERDICT_KEY]: "active" },
  }),
);
check("冲突 → id=unavailable", p.id === "unavailable");
check("冲突 → available=false（不随便选原生）", p.available === false);
check("冲突 → reason 明说冲突", p.reason.includes("冲突"));
check("冲突 → 记录 nativeScope 证据", p.evidence.nativeScope === "mount");

p = resolveCompactProvider(
  lookup({ services: {}, globals: { [BILI_COMPACTION_VERDICT_KEY]: "active" } }),
);
check("active 但服务不可见 → 不可用（不猜）", p.id === "unavailable" && p.reason.includes("看不到"));

// ── [5] 遥测覆盖与作用域 ─────────────────────────────────────────────────
console.log("[5] 遥测覆盖 / 作用域：不当成全会话启用");
const telemetry = {
  covered: [
    { entry: "@deepseek-ai/dsh-agent-preset", rows: 3 },
    { entry: "@deepseek-ai/dsh-web-app", rows: 1 },
  ],
  sawFactoryPreset: true,
  runtime: [{ entry: "preset-standard", rows: 2 }],
  runtimeWrapped: true,
};
p = resolveCompactProvider(
  lookup({
    services: { [BILI_COMPACTION_POLICY_SERVICE]: biliPolicy },
    scope: "agent",
    globals: { [BILI_COMPACTION_VERDICT_KEY]: "active", [BILI_COMPACTION_GATE_TELEMETRY_KEY]: telemetry },
  }),
);
check("agent 作用域 + 遥测 → 置信 high", p.confidence === "high");
check("遥测条目数透出", p.evidence.coveredEntries === 2);
check("遥测行数求和透出", p.evidence.coveredRows === 4);
check("factory preset / runtimeWrapped 透出", p.evidence.sawFactoryPreset === true && p.evidence.runtimeWrapped === true);
check("runtime 条目数透出", p.evidence.runtimeEntries === 1);
check("reason 带覆盖说明", p.reason.includes("遥测已覆盖"));

p = resolveCompactProvider(
  lookup({
    services: { [BILI_COMPACTION_POLICY_SERVICE]: biliPolicy },
    scope: "root",
    globals: { [BILI_COMPACTION_VERDICT_KEY]: "active", [BILI_COMPACTION_GATE_TELEMETRY_KEY]: telemetry },
  }),
);
check("仅根 ctx 可见 → scope=root", p.scope === "root");
check("仅根 ctx 可见 → 置信降为 low（≠ 全会话启用）", p.confidence === "low");
check("reason 明说作用域不代表所有会话", p.reason.includes("不代表所有会话") || p.reason.includes("scope=root"));

// ── [6] 缺能力 ───────────────────────────────────────────────────────────
console.log("[6] 原生服务存在但缺 compactNow");
p = resolveCompactProvider(lookup({ services: { [NATIVE_COMPACTION_SERVICE]: nativeNoCapability } }));
check("缺 compactNow → unavailable", p.id === "unavailable" && p.available === false);
check("缺能力 reason 明说", p.reason.includes("compactNow"));

// ── [7] 指纹稳定性与切换 ─────────────────────────────────────────────────
console.log("[7] 指纹：稳定 / 切换可辨");
const base = lookup({
  services: { [BILI_COMPACTION_POLICY_SERVICE]: biliPolicy },
  globals: { [BILI_COMPACTION_VERDICT_KEY]: "active" },
});
const f1 = resolveCompactProvider(base).fingerprint;
const f2 = resolveCompactProvider(base).fingerprint;
check("同一环境两次解析指纹一致", f1 === f2);
const f3 = resolveCompactProvider({
  ...base,
  globals: { [BILI_COMPACTION_VERDICT_KEY]: "inactive" },
}).fingerprint;
check("verdict 变化 → 指纹变化", f1 !== f3);

// ── [8] 未安装时零外部依赖 ───────────────────────────────────────────────
console.log("[8] 零外部 import/require、零包路径检查");
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
}
for (const rel of ["../src/compact-confirm-provider.ts", "../src/compact-confirmation.ts"]) {
  const code = stripComments(readFileSync(new URL(rel, import.meta.url), "utf8"));
  // 只判「模块说明符」：from 'billion-context' / import('billion-context') / require('billion-context')。
  // 字符串常量与类型字面量（"billion-context"）是服务 id，不是依赖。
  check(
    rel + " 无 billion-context 的 import/require",
    !/from\s*["']billion-context/.test(code) &&
      !/import\(\s*["']billion-context/.test(code) &&
      !/require\(\s*["']billion-context/.test(code),
  );
  check(rel + " 不检查包路径（node_modules / package.json）", !/node_modules/.test(code) && !/package\.json/.test(code));
}

// ── [9] 模型提示词不越权 ─────────────────────────────────────────────────
console.log("[9] model-request 提示词：范围与摘要交给模型");
p = resolveCompactProvider(base);
const prompt = modelCompressionPrompt(p);
check("提示词点名 compress 工具", prompt.includes("compress"));
check("提示词要求模型自己给 mNNNN 范围", prompt.includes("mNNNN"));
check("提示词允许按需 acp_status", prompt.includes("acp_status"));
check("提示词声明尚未执行压缩", prompt.includes("尚未执行"));
check("提示词不含伪造范围实例", !/m\d{3,}/.test(prompt));

// ── [10] 状态机：provider 切换 / model-request / 无 provider 不调用 ────────
console.log("[10] 状态机契约");
type Fake = { idle: boolean; pressureTokens: number | null; thresholdTokens: number | null };
const views = new Map<string, Fake>([
  ["s", { idle: true, pressureTokens: 9000, thresholdTokens: 8000 }],
]);
const compactCalls: string[] = [];
let compactImpl: () => Promise<{ ok: boolean; message?: string }> = async () => ({ ok: true });
let viewCalls = 0;
let summarizeCalls = 0;
let current: CompactProviderDescriptor = {
  id: "native",
  label: "原生压缩",
  mode: "direct",
  available: true,
  reason: "测试：原生可用",
  confidence: "high",
  scope: "agent",
  fingerprint: "native|direct|agent|-|0|0|0|0|0",
  evidence: { serviceName: NATIVE_COMPACTION_SERVICE, scope: "agent" },
};
const modelProvider: CompactProviderDescriptor = {
  id: "billion-context",
  label: "billion-context（ACP 模型请求压缩）",
  mode: "model-request",
  available: true,
  reason: "测试：外部接管",
  confidence: "high",
  scope: "agent",
  fingerprint: "billion-context|model-request|agent|active|2|4|1|1|1",
  evidence: { serviceName: BILI_COMPACTION_POLICY_SERVICE, scope: "agent", verdict: "active" },
};
const unavailable: CompactProviderDescriptor = {
  id: "unavailable",
  label: "不可用",
  mode: "unavailable",
  available: false,
  reason: "测试：两实现冲突",
  confidence: "low",
  scope: "none",
  fingerprint: "unavailable|unavailable|none|active|0|0|0|0|0",
  evidence: { serviceName: null, scope: "none" },
};

const server = createCompactConfirmServer({
  view(sessionId) {
    viewCalls++;
    const v = views.get(sessionId);
    if (!v) throw new Error("会话不存在或无权访问");
    return { sessionId, idle: v.idle, pressureTokens: v.pressureTokens, thresholdTokens: v.thresholdTokens };
  },
  async compact(sessionId, commandId) {
    compactCalls.push(sessionId + ":" + commandId);
    return compactImpl();
  },
  summarize() {
    summarizeCalls++;
    return null;
  },
  provider() {
    return current;
  },
});

// [10.1] 快照含 provider，稳定 provider 不消耗 nonce
let snap = server.read({ sessionId: "s" });
check("read 快照含 provider", snap.provider.id === "native" && snap.provider.mode === "direct");
const stableNonce = snap.nonce;
snap = server.read({ sessionId: "s" });
check("provider 未变 → nonce 稳定", snap.nonce === stableNonce);

// [10.2] provider 切换 → 旧 nonce stale，且不执行
const staleNonce = snap.nonce;
current = modelProvider;
let r = await server.act({ sessionId: "s", nonce: staleNonce, action: "compact" });
check("切换 provider → 旧 nonce stale", r.kind === "stale");
check("stale 回传新 providerId", r.providerId === "billion-context");
check("切换后未调用 compactNow", compactCalls.length === 0);

// [10.3] model-request：只准备请求
snap = server.read({ sessionId: "s" });
check("切换后快照 provider=model-request", snap.provider.mode === "model-request");
const beforeView = viewCalls;
const beforeSummary = summarizeCalls;
const prepared = await server.act({ sessionId: "s", nonce: snap.nonce, action: "compact" });
check("model-request → kind=ok", prepared.kind === "ok");
check("model-request → operation=request-model-compression", prepared.operation === "request-model-compression");
check("model-request → requiresGeneration=true", prepared.requiresGeneration === true);
check("model-request → providerId 明确", prepared.providerId === "billion-context");
check("model-request → 有短提示词", typeof prepared.prompt === "string" && prepared.prompt.length > 0 && prepared.prompt.length < 600);
check("model-request → status=pending（无验证不谎报）", prepared.status === "pending");
check("model-request → 无 text（未压缩）", prepared.text === undefined);
check("model-request → 未调 compactNow", compactCalls.length === 0);
check("model-request → 未读视图 / 未取摘要（零 LLM 准备）", viewCalls === beforeView && summarizeCalls === beforeSummary);
check("model-request → 旧 nonce 仍有效（请求未消耗阶段）", server.read({ sessionId: "s" }).nonce === snap.nonce);

// [10.4] unavailable：不调用任何实现
current = unavailable;
snap = server.read({ sessionId: "s" });
check("unavailable 快照透出", snap.provider.available === false && snap.provider.id === "unavailable");
r = await server.act({ sessionId: "s", nonce: snap.nonce, action: "compact" });
check("unavailable → error", r.kind === "error");
check("unavailable → 说明不可用原因", String(r.message).includes("不可用") || String(r.message).includes("冲突"));
check("unavailable → 未调用 compactNow", compactCalls.length === 0);

// [10.5] native 抛错：报错，不跨 provider 回退
current = { ...modelProvider, id: "native", mode: "direct", available: true, fingerprint: "native|direct|agent|-|0|0|0|0|1" };
snap = server.read({ sessionId: "s" });
compactImpl = async () => { throw new Error("compaction engine exploded"); };
r = await server.act({ sessionId: "s", nonce: snap.nonce, action: "compact" });
check("原生抛错 → error 且带原始消息", r.kind === "error" && String(r.message).includes("exploded"));
check("原生抛错 → 不回退成 model-request", r.operation === undefined && r.prompt === undefined);
check("原生抛错 → compactNow 恰好调用一次", compactCalls.length === 1);

// [10.6] 旧调用方未注入 provider：保持原生语义
const legacy = createCompactConfirmServer({
  view: () => ({ sessionId: "l", idle: true, pressureTokens: 1, thresholdTokens: 1 }),
  compact: async () => ({ ok: true }),
});
check("未注入 provider → 快照仍是 native/direct（兼容旧调用方）", legacy.read({ sessionId: "l" }).provider.id === "native");
legacy.dispose();
server.dispose();

console.log("\nPASS " + pass + " / FAIL " + fail);
assert.equal(fail, 0, "有失败用例");
process.exit(fail === 0 ? 0 : 1);
