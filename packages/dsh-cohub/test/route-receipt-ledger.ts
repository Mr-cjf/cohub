// test/route-receipt-ledger.ts —— 批 3：路由回执的实际路由核验（含 modelSelection.lastUsed 投影兜底）与回执台账。
//
// 覆盖：
//   A. 证据来源：request/header（观察器快照 / 活会话 requestHeader）优先；缺失时读投影 modelSelection.lastUsed；
//      只认 lastUsed（pending / next 绝不当作实际路由）；半份证据不拿预选补齐；全无证据 → unconfirmed + 原因。
//   B. 关联键与渲染：taskId / dispatchId / attempt 进入回执与单行渲染；旧形状渲染逐字不变（v1 兼容）。
//   C. RouteReceiptLedger：旧 attempt 回执 STALE_ATTEMPT 拒收不串绑、同 attempt 异 dispatchId CONFLICT、
//      完全重复 duplicate 不重复计数；attempts/accepted/... 累计只增不减（重试/恢复不重置）；dispose 只清表。
// 用法：node test/route-receipt-ledger.ts（node >= 24 类型剥离；离线、不写盘）。
import {
  RouteEpochObserver,
  RouteReceiptLedger,
  buildRouteReceipt,
  captureRouteEpoch,
  renderRouteReceiptLine,
} from "../src/route-receipt.ts";
import type { RouteCapture, RouteReceipt } from "../src/route-receipt.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: unknown): void {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (!cond && detail !== undefined) {
    let shown: string;
    try {
      shown = typeof detail === "string" ? detail : JSON.stringify(detail);
    } catch {
      shown = String(detail);
    }
    console.log("    ↳ " + shown);
  }
  if (cond) pass++;
  else fail++;
}
function group(title: string): void {
  console.log("===== " + title + " =====");
}

const SELECTED = { provider: "pa", model: "m1", reasoningEffort: "high" };

/** ctx 桩：sessions.get(childId) → session；可选 sessionProjections 服务。 */
function makeCtx(sessions: Record<string, any>, projections?: any): any {
  const services: Record<string, any> = { sessions: { get: (id: string) => sessions[id] } };
  if (projections !== undefined) services.sessionProjections = projections;
  return { get: (name: string) => services[name] };
}

group("A. 实际路由核验：证据来源与 unconfirmed");
const lastUsed = { provider: "pa", model: "m-last", reasoningEffort: "high" };
let snapshotCalls = 0;
const ctxA = makeCtx(
  { "child-1": { id: "child-1", requestHeader: () => undefined } },
  {
    snapshot(session: any, keys: any) {
      snapshotCalls += 1;
      if (!Array.isArray(keys) || !keys.includes("modelSelection")) return { asOfSeq: 3, values: {} };
      return { asOfSeq: 3, values: { modelSelection: { lastUsed, next: { provider: "pb", model: "m-pending" } } } };
    },
  },
);
const capA = captureRouteEpoch(ctxA, undefined, "child-1");
check(
  "投影兜底：子会话尚未记录 request/header 时读 modelSelection.lastUsed，并标 evidence",
  capA.evidence === "modelSelection.lastUsed" && capA.actual?.provider === "pa" && capA.actual?.model === "m-last"
    && capA.actual?.reasoningEffort === "high" && capA.detail === undefined && snapshotCalls === 1,
  capA,
);
const receiptA = buildRouteReceipt({ selected: SELECTED, capture: capA, childId: "child-1" });
check(
  "投影回执：confirmed + evidence=modelSelection.lastUsed + 实际≠预选 model",
  receiptA?.phase === "confirmed" && receiptA.evidence === "modelSelection.lastUsed" && receiptA.actual?.model === "m-last"
    && receiptA.mismatch?.join("/") === "model",
  receiptA,
);
const lineA = renderRouteReceiptLine(receiptA);
check(
  "投影回执渲染：来源标 modelSelection.lastUsed，不出现 next/pending 提案",
  lineA.includes("来源 modelSelection.lastUsed") && lineA.includes("child=child-1") && lineA.includes("confirmed")
    && !lineA.includes("m-pending") && !lineA.includes("pb/"),
  lineA,
);

const ctxB = makeCtx(
  { "child-2": { id: "child-2", requestHeader: () => undefined } },
  { snapshot: () => ({ asOfSeq: 2, values: { modelSelection: { lastUsed: null, next: { provider: "pb", model: "m-pending" } } } }) },
);
const capB = captureRouteEpoch(ctxB, undefined, "child-2");
const receiptB = buildRouteReceipt({ selected: SELECTED, capture: capB, childId: "child-2" });
const lineB = renderRouteReceiptLine(receiptB);
check(
  "只有 pending / next 不算证据：不猜实际值 → unconfirmed + 原因",
  capB.actual === undefined && capB.evidence === undefined && receiptB?.phase === "unconfirmed" && receiptB.actual === undefined
    && receiptB.evidence === undefined && !JSON.stringify(receiptB).includes("m-pending")
    && receiptB.detail === "子会话尚未记录 request/header，实际路由未确认"
    && lineB.includes("实际 未确认") && lineB.includes("原因 子会话尚未记录 request/header，实际路由未确认")
    && !lineB.includes("来源") && !lineB.includes("m-pending"),
  { capB, receiptB, lineB },
);

let stateOfCalls = 0;
const ctxC = makeCtx(
  { "child-3": { id: "child-3", requestHeader: () => undefined } },
  {
    stateOf(session: any, key: string) {
      stateOfCalls += 1;
      return key === "modelSelection" ? { lastUsed: { provider: "pa", model: "m-state" }, pending: { provider: "px", model: "m-x" } } : undefined;
    },
  },
);
const capC = captureRouteEpoch(ctxC, undefined, "child-3");
const receiptC = buildRouteReceipt({ selected: SELECTED, capture: capC, childId: "child-3" });
check(
  "投影 stateOf 兜底同样只取 lastUsed（不读 pending）",
  stateOfCalls >= 1 && capC.evidence === "modelSelection.lastUsed" && capC.actual?.provider === "pa" && capC.actual?.model === "m-state"
    && receiptC?.phase === "confirmed" && receiptC.actual?.model === "m-state" && !JSON.stringify(receiptC).includes("m-x")
    && !renderRouteReceiptLine(receiptC).includes("m-x"),
  { capC, receiptC, stateOfCalls },
);

let stateOfCalls2 = 0;
const ctxC2 = makeCtx(
  { "child-3b": { id: "child-3b", requestHeader: () => undefined } },
  {
    snapshot: () => ({ asOfSeq: 9, values: { modelSelection: { lastUsed: { provider: "pa", model: "m-snap" } } } }),
    stateOf() { stateOfCalls2 += 1; return { lastUsed: { provider: "pa", model: "m-wrong" } }; },
  },
);
const capC2 = captureRouteEpoch(ctxC2, undefined, "child-3b");
check(
  "投影快照（wire view）可用时不回退已弃用的 stateOf",
  capC2.evidence === "modelSelection.lastUsed" && capC2.actual?.model === "m-snap" && stateOfCalls2 === 0,
  { capC2, stateOfCalls2 },
);

const ctxD = makeCtx(
  { "child-4": { id: "child-4", requestHeader: () => ({ config: { provider: "ph", model: "mh", reasoningEffort: "low" } }) } },
  { snapshot: () => ({ asOfSeq: 4, values: { modelSelection: { lastUsed: { provider: "pa", model: "m-proj" } } } }) },
);
const capD = captureRouteEpoch(ctxD, undefined, "child-4");
const receiptD = buildRouteReceipt({ selected: { provider: "ph", model: "mh" }, capture: capD, childId: "child-4" });
const lineD = renderRouteReceiptLine(receiptD);
check(
  "request/header 完整证据优先于投影（来源 子会话 request/header）",
  capD.evidence === "request/header" && capD.actual?.model === "mh" && capD.actual?.reasoningEffort === "low"
    && receiptD?.evidence === "request/header" && receiptD.actual?.model === "mh"
    && lineD.includes("来源 子会话 request/header") && !lineD.includes("m-proj") && !lineD.includes("投影"),
  { capD, lineD },
);

const ctxE = makeCtx(
  { "child-5": { id: "child-5", requestHeader: () => ({ config: { model: "only-model" } }) } },
  { snapshot: () => ({ asOfSeq: 5, values: { modelSelection: { lastUsed: { provider: "pa", model: "m-proj" } } } }) },
);
const capE = captureRouteEpoch(ctxE, undefined, "child-5");
check(
  "header 只有半份证据时，投影里完整的 lastUsed 优先（字段来自投影，evidence 如实标 lastUsed）",
  capE.evidence === "modelSelection.lastUsed" && capE.actual?.provider === "pa" && capE.actual?.model === "m-proj" && capE.detail === undefined,
  capE,
);

const ctxF = makeCtx({ "child-6": { id: "child-6", requestHeader: () => ({ config: { model: "only-model" } }) } });
const capF = captureRouteEpoch(ctxF, undefined, "child-6");
const receiptF = buildRouteReceipt({ selected: SELECTED, capture: capF, childId: "child-6" });
check(
  "header 半份证据且无投影：unconfirmed；actual 半份如实保留，不拿预选补齐 provider",
  capF.evidence === "request/header" && capF.actual?.model === "only-model" && capF.actual?.provider === undefined
    && receiptF?.phase === "unconfirmed" && receiptF.actual?.provider === undefined && receiptF.actual?.model === "only-model"
    && receiptF.evidence === "request/header" && receiptF.detail === "子会话 request/header 缺少 provider / model",
  { capF, receiptF },
);

const ctxG = makeCtx({ "child-7": { id: "child-7", requestHeader: () => undefined } });
const capG = captureRouteEpoch(ctxG, undefined, "child-7");
const receiptG = buildRouteReceipt({ selected: SELECTED, capture: capG, childId: "child-7" });
const lineG = renderRouteReceiptLine(receiptG);
check(
  "完全无证据：unconfirmed + 原因，不把预选当实际值",
  capG.detail === "子会话尚未记录 request/header，实际路由未确认" && receiptG?.phase === "unconfirmed" && receiptG.actual === undefined
    && receiptG.evidence === undefined && receiptG.selected?.model === "m1" && lineG.includes("unconfirmed") && lineG.includes("实际 未确认")
    && lineG.includes("预选 pa/m1") && !lineG.includes("来源") && !lineG.includes("确认 ·"),
  { capG, receiptG, lineG },
);
check("无预选且无实际 → 不生成回执；无 childId 且无 jobId → 不生成回执", buildRouteReceipt({ capture: capG, childId: "child-7" }) === undefined && buildRouteReceipt({ capture: capG }) === undefined, capG);

const capH = captureRouteEpoch(makeCtx({}), undefined, "child-gone");
check(
  "子会话已释放且无观察器：保持既有 unconfirmed 原因原文",
  capH.actual === undefined && capH.evidence === undefined && capH.detail === "子会话已不在内存注册表（已释放），实际路由未确认",
  capH,
);
const fakeObserver: any = { snapshotFor: () => undefined };
const capH2 = captureRouteEpoch(makeCtx({}), undefined, "child-gone", fakeObserver);
check(
  "子会话已释放且观察器未捕获：保持既有 unconfirmed 原因原文",
  capH2.actual === undefined && capH2.detail === "子会话已释放且未捕获到自身 request/header，实际路由未确认",
  capH2,
);

let busHandler: any;
const observer = RouteEpochObserver.attach({ on(name: string, cb: any) { if (name === "session/event") busHandler = cb; return () => { busHandler = undefined; }; } }, 4);
let observerOk = false;
if (observer !== undefined && typeof busHandler === "function") {
  observer.expect("child-obs");
  busHandler(
    { id: "child-obs", inheritedEventCount: 0 },
    { type: "request/header", seq: 1, data: { header: { config: { provider: "po", model: "mo" } } } },
  );
  const snap = observer.snapshotFor("child-obs");
  const capObs = captureRouteEpoch({}, undefined, "child-obs", observer);
  observerOk = snap?.evidence === "request/header" && snap.actual?.provider === "po" && snap.actual?.model === "mo"
    && capObs.evidence === "request/header" && capObs.actual?.model === "mo" && capObs.detail === undefined;
  observer.close();
}
check("观察器快照带 evidence=request/header，capture 不依赖活会话即可确认", observerOk);

group("B. 关联键（taskId / dispatchId / attempt）与渲染兼容");
const capI: RouteCapture = { actual: { provider: "pa", model: "m2" }, evidence: "request/header" };
const rid = buildRouteReceipt({ selected: { provider: "pa", model: "m1" }, capture: capI, childId: "c-1", taskId: "bgt-1", dispatchId: "d-1", attempt: 2 });
check(
  "关联键进入回执：taskId / dispatchId / attempt",
  rid?.taskId === "bgt-1" && rid.dispatchId === "d-1" && rid.attempt === 2 && rid.phase === "confirmed" && rid.evidence === "request/header",
  rid,
);
const lineId = renderRouteReceiptLine(rid);
check(
  "渲染带 child / task / dispatch / attempt 且单行有界",
  lineId.includes("child=c-1") && lineId.includes("task=bgt-1") && lineId.includes("dispatch=d-1") && lineId.includes("attempt=2")
    && lineId.startsWith("[路由回执 ") && lineId.endsWith("]") && lineId.length <= 400,
  lineId,
);
const legacyLine = renderRouteReceiptLine({
  phase: "confirmed",
  childId: "s1",
  selected: { provider: "tokenproto", model: "m1" },
  actual: { provider: "tokenproto", model: "m2" },
  mismatch: ["model"],
  evidence: "request/header",
});
check(
  "旧形状（无关联键）渲染逐字保持既有格式",
  legacyLine === "[路由回执 child=s1：预选 tokenproto/m1 → 实际 tokenproto/m2（confirmed · 来源 子会话 request/header · 实际≠预选：model）]",
  legacyLine,
);
const legacyLineNoEvidence = renderRouteReceiptLine({
  phase: "confirmed",
  childId: "s1",
  selected: { provider: "tokenproto", model: "m1" },
  actual: { provider: "tokenproto", model: "m2" },
  mismatch: ["model"],
});
check("未带 evidence 的旧回执默认按 子会话 request/header 渲染（兼容手写/旧缓存回执）", legacyLineNoEvidence === legacyLine, legacyLineNoEvidence);

const pendingRec = buildRouteReceipt({ selected: SELECTED, pendingJobId: "job-9", taskId: "t-9", attempt: 1 });
const pendingLine = renderRouteReceiptLine(pendingRec);
check(
  "selected（后台待派发）同样带关联键，且不标来源/不出现 actual",
  pendingRec?.phase === "selected" && pendingRec.taskId === "t-9" && pendingRec.attempt === 1 && pendingRec.actual === undefined
    && pendingRec.evidence === undefined && pendingLine.includes("job=job-9") && pendingLine.includes("task=t-9") && pendingLine.includes("attempt=1")
    && !pendingLine.includes("来源"),
  pendingRec,
);
const odd = buildRouteReceipt({ selected: SELECTED, capture: capI, childId: "c-odd", taskId: "", dispatchId: "  ", attempt: 0 });
check(
  "非法关联键（空 taskId / 空白 dispatchId / attempt=0）被忽略而非写入回执",
  odd !== undefined && odd.taskId === undefined && odd.dispatchId === undefined && odd.attempt === undefined && odd.childId === "c-odd",
  odd,
);

group("C. RouteReceiptLedger：旧回执不串新尝试、重复不重计、重试不重置");
const ledger = new RouteReceiptLedger();
check("初始计数全 0", Object.values(ledger.stats()).every((v) => v === 0) && ledger.latestFor("t-1") === undefined, ledger.stats());
const adm0 = ledger.record(undefined);
check("无回执 → MISSING_ASSOCIATION 拒收", adm0.accepted === false && adm0.code === "MISSING_ASSOCIATION" && ledger.stats().rejected === 1, adm0);
const admNoAssoc = ledger.record({ phase: "confirmed", childId: "c" });
check("缺 taskId 且缺 dispatchId → MISSING_ASSOCIATION（无法关联）", admNoAssoc.accepted === false && admNoAssoc.code === "MISSING_ASSOCIATION" && ledger.stats().rejected === 2, admNoAssoc);
const admBad = ledger.record({ phase: "confirmed", taskId: "t-x", attempt: 0 });
check("attempt=0 → INVALID_ATTEMPT", admBad.accepted === false && admBad.code === "INVALID_ATTEMPT" && ledger.stats().rejected === 3, admBad);

const r1 = buildRouteReceipt({
  selected: SELECTED,
  capture: { actual: { provider: "pa", model: "m1", reasoningEffort: "high" }, evidence: "request/header" },
  childId: "c-1",
  taskId: "t-1",
  dispatchId: "d-1",
  attempt: 1,
}) as RouteReceipt;
const a1 = ledger.record(r1);
check(
  "attempt 1 回执入账：accepted、非重复、attempts+1、confirmed+1",
  a1.accepted === true && a1.duplicate === false && a1.receipt.phase === "confirmed"
    && ledger.stats().attempts === 1 && ledger.stats().accepted === 1 && ledger.stats().confirmed === 1,
  { a1, stats: ledger.stats() },
);
const a1d = ledger.record(buildRouteReceipt({
  selected: SELECTED,
  capture: { actual: { provider: "pa", model: "m1", reasoningEffort: "high" }, evidence: "request/header" },
  childId: "c-1",
  taskId: "t-1",
  dispatchId: "d-1",
  attempt: 1,
}) as RouteReceipt);
check(
  "同一回执重复投递：duplicate=true，不重复计 confirmed / accepted / attempts",
  a1d.accepted === true && a1d.duplicate === true && ledger.stats().duplicates === 1 && ledger.stats().accepted === 1
    && ledger.stats().confirmed === 1 && ledger.stats().attempts === 1,
  ledger.stats(),
);

const r2 = buildRouteReceipt({
  selected: SELECTED,
  capture: { actual: { provider: "pa", model: "m2", reasoningEffort: "high" }, evidence: "request/header" },
  childId: "c-2",
  taskId: "t-1",
  dispatchId: "d-2",
  attempt: 2,
}) as RouteReceipt;
const a2 = ledger.record(r2);
check(
  "attempt 2（重试）新回执入账：attempts=2、latest 指向 attempt 2、累计计数不重置",
  a2.accepted === true && a2.duplicate === false && ledger.stats().attempts === 2 && ledger.stats().accepted === 2 && ledger.stats().confirmed === 2
    && ledger.latestFor("t-1")?.attempt === 2 && ledger.latestFor("t-1")?.dispatchId === "d-2" && ledger.latestFor("t-1")?.childId === "c-2",
  { a2, stats: ledger.stats() },
);
check("旧 attempt 回执仍按 dispatchId 可查（历史留存，不参与最新）", ledger.get("d-1")?.attempt === 1 && ledger.get("d-1")?.childId === "c-1" && ledger.get("d-2")?.attempt === 2);

const r1late = buildRouteReceipt({
  selected: SELECTED,
  capture: { actual: { provider: "pa", model: "m-late" }, evidence: "request/header" },
  childId: "c-late",
  taskId: "t-1",
  dispatchId: "d-late",
  attempt: 1,
}) as RouteReceipt;
const lateAdm = ledger.record(r1late);
check(
  "旧 attempt 的迟到回执：STALE_ATTEMPT 拒收、不入库、不覆盖当前 attempt 2",
  lateAdm.accepted === false && lateAdm.code === "STALE_ATTEMPT" && ledger.stats().stale === 1 && ledger.stats().rejected === 4
    && ledger.stats().confirmed === 2 && ledger.stats().accepted === 2 && ledger.latestFor("t-1")?.dispatchId === "d-2"
    && ledger.latestFor("t-1")?.attempt === 2 && ledger.get("d-late") === undefined,
  { lateAdm, stats: ledger.stats() },
);
const replay = ledger.record(r1);
check(
  "旧 attempt 的原回执重放同样 STALE_ATTEMPT（不当 duplicate 接受、不刷新计数）",
  replay.accepted === false && replay.code === "STALE_ATTEMPT" && ledger.stats().stale === 2 && ledger.stats().duplicates === 1
    && ledger.latestFor("t-1")?.dispatchId === "d-2" && ledger.stats().accepted === 2,
  replay,
);
const r2x = buildRouteReceipt({
  selected: SELECTED,
  capture: { actual: { provider: "pa", model: "m2x" }, evidence: "request/header" },
  childId: "c-2x",
  taskId: "t-1",
  dispatchId: "d-2x",
  attempt: 2,
}) as RouteReceipt;
const conflict = ledger.record(r2x);
check(
  "同 attempt 却换了 dispatchId：ASSOCIATION_CONFLICT 拒收、不改绑、不覆盖 latest",
  conflict.accepted === false && conflict.code === "ASSOCIATION_CONFLICT" && ledger.stats().conflicts === 1 && ledger.stats().rejected === 6
    && ledger.latestFor("t-1")?.dispatchId === "d-2" && ledger.latestFor("t-1")?.childId === "c-2" && ledger.get("d-2x") === undefined,
  conflict,
);

const pending1 = buildRouteReceipt({ selected: SELECTED, pendingJobId: "job-9", taskId: "t-9", attempt: 1 }) as RouteReceipt;
const ap = ledger.record(pending1);
const apDup = ledger.record(buildRouteReceipt({ selected: SELECTED, pendingJobId: "job-9", taskId: "t-9", attempt: 1 }) as RouteReceipt);
check(
  "新任务 selected 回执入账并计 selected；重复不重计",
  ap.accepted === true && ap.duplicate === false && apDup.accepted === true && apDup.duplicate === true && ledger.stats().selected === 1
    && ledger.stats().attempts === 3 && ledger.stats().accepted === 3 && ledger.stats().duplicates === 2,
  ledger.stats(),
);
const only1 = ledger.record({ phase: "confirmed", dispatchId: "d-only", evidence: "request/header" });
const only2 = ledger.record({ phase: "confirmed", dispatchId: "d-only", evidence: "request/header" });
check(
  "仅 dispatchId（无 taskId）：按 dispatchId 指纹去重",
  only1.accepted === true && only1.duplicate === false && only2.accepted === true && only2.duplicate === true
    && ledger.stats().accepted === 4 && ledger.stats().confirmed === 3 && ledger.stats().duplicates === 3 && ledger.stats().attempts === 3
    && ledger.get("d-only")?.dispatchId === "d-only",
  ledger.stats(),
);

const before3 = ledger.stats();
const r3 = buildRouteReceipt({
  selected: SELECTED,
  capture: { actual: { provider: "pa", model: "m3" }, evidence: "request/header" },
  childId: "c-3",
  taskId: "t-1",
  dispatchId: "d-3",
  attempt: 3,
}) as RouteReceipt;
const a3 = ledger.record(r3);
const after3 = ledger.stats();
check(
  "重试 attempt 3：只累加，不重置任何既有计数（duplicates/stale/conflicts/rejected/selected 均保持）",
  a3.accepted === true && a3.duplicate === false && after3.attempts === before3.attempts + 1 && after3.accepted === before3.accepted + 1
    && after3.confirmed === before3.confirmed + 1 && after3.duplicates === before3.duplicates && after3.stale === before3.stale
    && after3.conflicts === before3.conflicts && after3.rejected === before3.rejected && after3.selected === before3.selected
    && ledger.latestFor("t-1")?.attempt === 3 && ledger.latestFor("t-1")?.dispatchId === "d-3" && ledger.get("d-2")?.attempt === 2,
  { before3, after3 },
);
const staleAfter = ledger.record(r2);
check(
  "推进到 attempt 3 后，attempt 2 的回执重放为 STALE_ATTEMPT（旧回执不能绑到新尝试）",
  staleAfter.accepted === false && staleAfter.code === "STALE_ATTEMPT" && ledger.stats().stale === before3.stale + 1
    && ledger.latestFor("t-1")?.dispatchId === "d-3" && ledger.stats().accepted === after3.accepted && ledger.stats().confirmed === after3.confirmed,
  staleAfter,
);
check("接纳的回执被冻结、stats 是快照", a3.accepted === true && Object.isFrozen(a3.receipt) && Object.isFrozen(ledger.stats()) && Object.isFrozen(ledger.latestFor("t-1")));

const protoMethods = Object.getOwnPropertyNames(RouteReceiptLedger.prototype).sort().join(",");
const publicMethods = ["dispose", "get", "latestFor", "record", "stats"];
check(
  "台账只记账：无 reset / ingest / on 等事件或清零入口（background/control 无从产生或重置路由回执）",
  typeof (ledger as any).reset === "undefined" && typeof (ledger as any).ingest === "undefined" && typeof (ledger as any).on === "undefined"
    && publicMethods.every((name) => typeof (ledger as any)[name] === "function")
    && protoMethods.split(",").every((name) => publicMethods.includes(name) || name === "constructor" || name === "admit" || name === "reject"),
  protoMethods,
);
const statsBeforeDispose = ledger.stats();
ledger.dispose();
check(
  "dispose 清表但不清零累计计数",
  ledger.latestFor("t-1") === undefined && ledger.get("d-3") === undefined && JSON.stringify(ledger.stats()) === JSON.stringify(statsBeforeDispose),
  ledger.stats(),
);
const afterDispose = ledger.record(r3);
check(
  "dispose 后仍可重新记账：计数在原有累计上继续增加",
  afterDispose.accepted === true && afterDispose.duplicate === false && ledger.stats().accepted === statsBeforeDispose.accepted + 1
    && ledger.stats().attempts === statsBeforeDispose.attempts + 1 && ledger.stats().confirmed === statsBeforeDispose.confirmed + 1
    && ledger.latestFor("t-1")?.attempt === 3,
  { afterDispose, stats: ledger.stats() },
);

console.log("\n结果: " + pass + " PASS / " + fail + " FAIL");
if (fail > 0) process.exitCode = 1;
