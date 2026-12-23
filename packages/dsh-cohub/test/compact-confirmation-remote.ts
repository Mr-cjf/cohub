// test/compact-confirmation-remote.ts —— 上下文压缩确认：真实 Typert Remote wire 契约
// 用法：node test/compact-confirmation-remote.ts（node >= 24 类型剥离）
// 范围：本测试不启动宿主进程，因此只断言 SDK 侧可证的事实（不伪造 Gateway）：
//   ① 服务以 Cordis 服务键注册，Remote marker 真实落在原型上（remoteMethods 两个 direct 端点）；
//   ② SRC wire 契约 = 方法形参名（与 dsh-api-gateway srcDescriptor 同一解析规则）：
//      read → [sessionId]、act → [sessionId, nonce, action]；
//   ③ 真实 Cordis dispatch 语义：ctx.extend({ invocation }).get(key) 后方法内 this.ctx.invocation
//      可见（owner 通过；缺 invocation / 非 owner / 跨服务一律拒绝）；
//   ④ 方法只返回业务值（{ok:true,value} 单层信封由 Gateway 负责），状态机 claim→dismiss→stale；
//   ⑤ client bridge 只解一层信封，能拿到 snapshot.sessionId/provider；双层信封直接报错。
// 真正的 wire 往返由 test/ 之外的真实 DSH 进程验证（见验证日志），此处不伪造。
import { readFileSync } from "node:fs";
import { Context } from "@deepseek-ai/cordis";
import { remoteMethods } from "@deepseek-ai/dsh-typert-protocol";
import {
  CompactConfirmRemoteService,
  createCompactConfirmServer,
  COMPACT_CONFIRM_ACT_METHOD,
  COMPACT_CONFIRM_NAMESPACE,
  COMPACT_CONFIRM_READ_METHOD,
  COMPACT_CONFIRM_SERVICE_KEY,
  type CompactConfirmDeps,
} from "../src/compact-confirmation.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}
function throwsRemote(fn: () => unknown, pattern: RegExp): boolean {
  try {
    fn();
    return false;
  } catch (error) {
    return /gateway\/bad-request/.test(String((error as any)?.code)) && pattern.test(String((error as any)?.message ?? ""));
  }
}
/** async 方法把拒绝放在 Promise 里：必须 await 才能判断「拒绝且没有副作用」。 */
async function rejectsRemote(fn: () => Promise<unknown>, pattern: RegExp): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (error) {
    return /gateway\/bad-request/.test(String((error as any)?.code)) && pattern.test(String((error as any)?.message ?? ""));
  }
}

// ── 假宿主 deps（内存视图 + 记账 compact） ────────────────────────────────
const views = new Map<string, { idle: boolean; pressureTokens: number | null; thresholdTokens: number | null }>();
views.set("s1", { idle: true, pressureTokens: 100, thresholdTokens: 50 });
const compactCalls: string[] = [];
const deps: CompactConfirmDeps = {
  view(sessionId) {
    const v = views.get(sessionId);
    if (!v) throw new Error("会话不存在或无权访问");
    return { sessionId, idle: v.idle, pressureTokens: v.pressureTokens, thresholdTokens: v.thresholdTokens };
  },
  async compact(sessionId, commandId) {
    compactCalls.push(sessionId + ":" + commandId);
    return { ok: true };
  },
};

type FakeInvocation = Record<string, any>;
function invocation(options: { service?: string; kind?: "owner" | "peer"; method?: string } = {}): FakeInvocation {
  return {
    request: { namespace: COMPACT_CONFIRM_NAMESPACE, method: options.method ?? "read", args: {} },
    service: options.service ?? COMPACT_CONFIRM_SERVICE_KEY,
    peer: { principal: { kind: options.kind ?? "owner" } },
    signal: new AbortController().signal,
  };
}

/** 复刻 dsh-api-gateway methodParameterNames 的 SRC 解析：方法源码括号内的形参名即 wire 字段。 */
function parameterNames(method: unknown): readonly string[] {
  const source = Function.prototype.toString.call(method as Function);
  const open = source.indexOf("(");
  const close = source.indexOf(")", open + 1);
  const body = source.slice(open + 1, close).trim();
  return body.length === 0 ? [] : body.split(",").map((part) => part.trim());
}

// ── ① wire 端点常量 ──────────────────────────────────────────────────────
check("服务键 = 命名空间 = cohub.compactConfirm", COMPACT_CONFIRM_SERVICE_KEY === "cohub.compactConfirm" && COMPACT_CONFIRM_NAMESPACE === COMPACT_CONFIRM_SERVICE_KEY);
check("read wire = cohub.compactConfirm/read", COMPACT_CONFIRM_READ_METHOD === "cohub.compactConfirm/read");
check("act wire = cohub.compactConfirm/act", COMPACT_CONFIRM_ACT_METHOD === "cohub.compactConfirm/act");

// ── ② 服务注册 + marker 可达 ──────────────────────────────────────────────
function newService(source?: () => FakeInvocation) {
  const ctx = new Context();
  const svc = new CompactConfirmRemoteService(ctx, deps, source ? { invocationSource: source as any } : {});
  return { ctx, svc };
}
const primary = newService(() => invocation());
const root = primary.ctx;
const service = primary.svc;
const reachable: any = (root as any).reflect.get(COMPACT_CONFIRM_SERVICE_KEY, false);
check(
  "服务以 Cordis 键注册（ctx 取到 read/act 可调用实例）",
  reachable !== undefined && typeof reachable.read === "function" && typeof reachable.act === "function" && remoteMethods(reachable).length === 2,
);
check("typertRemote 命名空间 = cohub.compactConfirm", service.typertRemote.namespace === COMPACT_CONFIRM_NAMESPACE);
check("typertRemote 服务键 = cohub.compactConfirm", service.typertRemote.serviceKey === COMPACT_CONFIRM_SERVICE_KEY);
const markers = remoteMethods(service);
check("真实 Remote marker：恰两个方法", markers.length === 2);
check("marker read 为 direct 调用", markers.some((m) => m.method === "read" && m.invocation.kind === "direct"));
check("marker act 为 direct 调用", markers.some((m) => m.method === "act" && m.invocation.kind === "direct"));
check("read/act 是实例方法（Gateway 可直接反射调用）", typeof (service as any).read === "function" && typeof (service as any).act === "function");

// ── ③ SRC wire 契约 = 方法形参名（不是聚合 args 对象） ────────────────────
const proto: any = CompactConfirmRemoteService.prototype;
check("wire read 参数 = [sessionId]", JSON.stringify(parameterNames(proto.read)) === JSON.stringify(["sessionId"]));
check("wire act 参数 = [sessionId, nonce, action]", JSON.stringify(parameterNames(proto.act)) === JSON.stringify(["sessionId", "nonce", "action"]));

// ── ④ 真实 Cordis dispatch：owner 通过、方法返回业务值 ───────────────────
// Gateway 的调用接收者 = receiverContext.extend({ invocation }).get(service)（dsh-api-gateway
// src/index.ts:858）；Cordis traceable proxy 把 this.ctx 重绑到该派生 Context。
const ownerView = (ctx: Context) => {
  const derived: any = (ctx as any).extend({ invocation: invocation() });
  return derived.get(COMPACT_CONFIRM_SERVICE_KEY);
};
const ownerService: any = ownerView(root);
const snapshot: any = ownerService.read("s1");
check("owner read 经派生 Context 取到真实 invocation（不是 unauthorized）", snapshot.sessionId === "s1" && typeof snapshot.nonce === "string");
check("read 返回业务值（单层信封，由 Gateway 包 ok:true）", snapshot.ok === undefined && snapshot.sessionId === "s1");
check("read 返回真实 provider 描述", snapshot.provider?.id === "native" && snapshot.provider?.available === true);
check("read 返回真实 offer（pressure 100 >= threshold 50）", snapshot.offer?.recommended === "compact" && snapshot.offer?.pressureTokens === 100);

const claimed: any = await ownerService.act("s1", snapshot.nonce, "claim");
check("owner act(claim) 到达状态机", claimed.kind === "ok" && claimed.epoch === snapshot.epoch);
const dismissed: any = await ownerService.act("s1", snapshot.nonce, "dismiss");
check("owner act(dismiss) 到达状态机", dismissed.kind === "ok");
const stale: any = await ownerService.act("s1", "e0-bogus", "compact");
check("旧 nonce 仍判 stale（门禁不绕过状态机）", stale.kind === "stale" && compactCalls.length === 0);

// ── ⑤ 缺 invocation / 非 owner / 跨服务：拒绝 ─────────────────────────────
const noInvocation = newService().svc;
check("缺 invocation：read 拒绝", throwsRemote(() => noInvocation.read("s1"), /缺少 invocation/));
check(
  "缺 invocation：act 拒绝且未触发压缩",
  (await rejectsRemote(() => noInvocation.act("s1", "x", "compact"), /缺少 invocation/)) && compactCalls.length === 0,
);
check("空 sessionId：拒绝（SRC 允许省略参数，但不能被 String() 吞成 'undefined'）", throwsRemote(() => ownerService.read(""), /非空 sessionId/));

const peerService = newService(() => invocation({ kind: "peer" })).svc;
check("非 owner：read 拒绝", throwsRemote(() => peerService.read("s1"), /非 owner/));
check("非 owner：act 拒绝且未触发压缩", (await rejectsRemote(() => peerService.act("s1", "x", "compact"), /非 owner/)) && compactCalls.length === 0);

const alienService = newService(() => invocation({ service: "other.service" })).svc;
check("invocation 指向别的服务：拒绝", throwsRemote(() => alienService.read("s1"), /invocation 声明的服务不是/));

// ── ⑤b 服务常驻 + 每次调用现读开关（与客户端动态挂载一致） ────────────────
let gateEnabled = false;
const sharedServer = createCompactConfirmServer(deps);
const gatedService = new CompactConfirmRemoteService(new Context(), deps, {
  invocationSource: (() => invocation({ method: "act" })) as any,
  enabled: () => gateEnabled,
  server: sharedServer,
});
check("Remote 服务可注入与事件流共用的状态机", gatedService.server === sharedServer);
const compactCallsBefore = compactCalls.length;
check("关闭时 read 拒绝并提示 nativeTakeover.compactConfirm", throwsRemote(() => gatedService.read("s1"), /未开启.*nativeTakeover\.compactConfirm/));
check(
  "关闭时 act 拒绝且不触碰状态机 / 不触发压缩",
  (await rejectsRemote(() => gatedService.act("s1", "e0-bogus", "compact"), /nativeTakeover\.compactConfirm/)) && compactCalls.length === compactCallsBefore,
);
gateEnabled = true;
const gatedSnap: any = gatedService.read("s1");
check("热开启后同一服务实例立即可读（无需重新注册）", gatedSnap.sessionId === "s1" && gatedSnap.offer?.recommended === "compact");
const gatedResult: any = await gatedService.act("s1", gatedSnap.nonce, "compact");
check("热开启后 act 走共用状态机并执行真实压缩回调", gatedResult.kind === "ok" && compactCalls.length === compactCallsBefore + 1 && compactCalls[compactCallsBefore]?.startsWith("s1:"));
gateEnabled = false;
check("再次关闭后同一服务实例 read 立即拒绝", throwsRemote(() => gatedService.read("s1"), /nativeTakeover\.compactConfirm/));
const gatedPeer = new CompactConfirmRemoteService(new Context(), deps, { invocationSource: (() => invocation({ kind: "peer" })) as any, enabled: () => false });
check("关闭时仍先做 owner 门禁（鉴权先于功能开关）", throwsRemote(() => gatedPeer.read("s1"), /非 owner/));

// ── ⑥ client bridge：只解 Gateway 单层信封 ───────────────────────────────
const source = readFileSync(new URL("../src/client/compact-confirmation.js", import.meta.url), "utf8");
const loaded = new Function(source + "\nreturn { createCompactBridge };")() as any;
const endpoints: string[] = [];
const wireSnapshot = { sessionId: "s1", epoch: 2, nonce: "e2-abc", provider: { id: "native", available: true, mode: "direct" }, idle: true, offer: null, pressureTokens: null, thresholdTokens: null };
const bridge = loaded.createCompactBridge({
  remote: {
    call(endpoint: string, args: any) {
      endpoints.push(endpoint + " " + JSON.stringify(args));
      return Promise.resolve(endpoint.endsWith("/act") ? { ok: true, value: { kind: "ok" } } : { ok: true, value: wireSnapshot });
    },
  },
});
const bridged: any = await bridge.read("s1");
await bridge.act("s1", "e2-abc", "dismiss");
check("bridge.read → cohub.compactConfirm/read", endpoints[0] === 'cohub.compactConfirm/read {"sessionId":"s1"}');
check("bridge.act → cohub.compactConfirm/act", endpoints[1] === 'cohub.compactConfirm/act {"sessionId":"s1","nonce":"e2-abc","action":"dismiss"}');
check("bridge 真正拿到 snapshot.sessionId", bridged?.sessionId === "s1");
check("bridge 真正拿到 snapshot.provider", bridged?.provider?.id === "native" && bridged?.provider?.available === true);

const doubled = loaded.createCompactBridge({
  remote: { call: () => Promise.resolve({ ok: true, value: { ok: true, value: wireSnapshot } }) },
});
let doubledThrew = false;
try {
  await doubled.read("s1");
} catch (error) {
  doubledThrew = /重复包封/.test(String((error as any)?.message ?? ""));
}
check("双层信封被显式拒绝（不把内层信封当快照）", doubledThrew);
check("源码不再出现点号 wire 路径", !source.includes('"cohub.compactConfirm."'));
check("源码不再出现伪嵌套远端调用", !source.includes("remote.cohub"));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
