// test/route-receipt-ledger.ts —— 批 3：路由回执的实际路由核验（含 modelSelection.lastUsed 投影兜底）与回执台账。
//
// 覆盖：
//   A. 证据来源：request/header（观察器快照 / 活会话 requestHeader）优先；缺失时读投影 modelSelection.lastUsed；
//      只认 lastUsed（pending / next 绝不当作实际路由）；半份直视证据不拿投影/预选补齐（S2 两通道统一）；
//      投影只走 getProjections，不再调用已弃用的 snapshot / stateOf（S1）；fork 继承前缀下投影 lastUsed
//      与活会话 requestHeader() 一律不采信（B1）；全无证据 → unconfirmed + 原因。
//   B. 关联键与渲染：taskId / dispatchId / attempt 进入回执与单行渲染；taskId 无合法 attempt 不产出 taskId（S4）；
//      旧形状渲染逐字不变（v1 兼容）。
//   C. RouteReceiptLedger：旧 attempt 回执 STALE_ATTEMPT 拒收不串绑、同 attempt 异 dispatchId CONFLICT、
//      完全重复 duplicate 不重复计数；attempts/accepted/... 累计只增不减（重试/恢复不重置）；dispose 只清表。
//   D. 批次审查修复：S3 只允许阶段升级（confirmed 后回放 unconfirmed 拒收为 PHASE_REGRESSION）；
//      S4 taskId 路径 attempt 必填（缺失 INVALID_ATTEMPT）；S5 dispose 后 DISPOSED 拒收 + maxTasks / maxReceipts 容量淘汰。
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
let projectionCallsA = 0;
const ctxA = makeCtx(
  { "child-1": { id: "child-1", requestHeader: () => undefined } },
  {
    getProjections(session: any, keys: any) {
      projectionCallsA += 1;
      if (!Array.isArray(keys) || !keys.includes("modelSelection")) return { asOfSeq: 3, values: {} };
      return { asOfSeq: 3, values: { modelSelection: { lastUsed, next: { provider: "pb", model: "m-pending" } } } };
    },
  },
);
const capA = captureRouteEpoch(ctxA, undefined, "child-1");
check(
  "投影兜底：子会话尚未记录 request/header 时读 modelSelection.lastUsed，并标 evidence",
  capA.evidence === "modelSelection.lastUsed" && capA.actual?.provider === "pa" && capA.actual?.model === "m-last"
    && capA.actual?.reasoningEffort === "high" && capA.detail === undefined && projectionCallsA === 1,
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
  { getProjections: () => ({ asOfSeq: 2, values: { modelSelection: { lastUsed: null, next: { provider: "pb", model: "m-pending" } } } }) },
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
  "S1：投影服务只有已弃用的 stateOf 时不再兜底采信（不调用、不报 confirmed）",
  stateOfCalls === 0 && capC.actual === undefined && capC.evidence === undefined
    && capC.detail === "子会话尚未记录 request/header，实际路由未确认"
    && receiptC?.phase === "unconfirmed" && receiptC.actual === undefined && !JSON.stringify(receiptC).includes("m-state"),
  { capC, receiptC, stateOfCalls },
);

let projectionCallsC2 = 0;
let stateOfCalls2 = 0;
let legacySnapshotCalls2 = 0;
const ctxC2 = makeCtx(
  { "child-3b": { id: "child-3b", requestHeader: () => undefined } },
  {
    getProjections(_session: any, keys: any) {
      projectionCallsC2 += 1;
      if (!Array.isArray(keys) || !keys.includes("modelSelection")) return { asOfSeq: 9, values: {} };
      return { asOfSeq: 9, values: { modelSelection: { lastUsed: { provider: "pa", model: "m-snap" } } } };
    },
    snapshot() { legacySnapshotCalls2 += 1; return { asOfSeq: 9, values: { modelSelection: { lastUsed: { provider: "pa", model: "m-old" } } } }; },
    stateOf() { stateOfCalls2 += 1; return { lastUsed: { provider: "pa", model: "m-wrong" } }; },
  },
);
const capC2 = captureRouteEpoch(ctxC2, undefined, "child-3b");
check(
  "S1：投影只走 getProjections(session, ['modelSelection'])，不调用已弃用的 snapshot / stateOf",
  projectionCallsC2 === 1 && stateOfCalls2 === 0 && legacySnapshotCalls2 === 0
    && capC2.evidence === "modelSelection.lastUsed" && capC2.actual?.model === "m-snap" && capC2.detail === undefined,
  { capC2, projectionCallsC2, stateOfCalls2, legacySnapshotCalls2 },
);

let legacySnapshotOnlyCalls = 0;
const ctxC3 = makeCtx(
  { "child-3c": { id: "child-3c", requestHeader: () => undefined } },
  {
    snapshot() {
      legacySnapshotOnlyCalls += 1;
      return { asOfSeq: 9, values: { modelSelection: { lastUsed: { provider: "pa", model: "m-legacy-snap" } } } };
    },
  },
);
const capC3 = captureRouteEpoch(ctxC3, undefined, "child-3c");
check(
  "S1：旧宿主服务只有已弃用的 snapshot 时也不回退采信（无 getProjections → 无投影证据）",
  legacySnapshotOnlyCalls === 0 && capC3.actual === undefined && capC3.evidence === undefined
    && capC3.detail === "子会话尚未记录 request/header，实际路由未确认",
  { capC3, legacySnapshotOnlyCalls },
);

let projectionErrorCalls = 0;
const ctxC4 = makeCtx(
  { "child-3d": { id: "child-3d", requestHeader: () => undefined } },
  {
    getProjections() {
      projectionErrorCalls += 1;
      return {
        asOfSeq: 9,
        values: { modelSelection: { lastUsed: { provider: "pa", model: "m-accepted-prefix" } } },
        meta: { modelSelection: { error: true } },
      };
    },
  },
);
const capC4 = captureRouteEpoch(ctxC4, undefined, "child-3d");
check(
  "投影单元报错（meta.modelSelection.error）时 values 只是可接受前缀 → 不采信为实际路由",
  projectionErrorCalls === 1 && capC4.actual === undefined && capC4.evidence === undefined
    && capC4.detail === "子会话尚未记录 request/header，实际路由未确认",
  { capC4, projectionErrorCalls },
);

const ctxD = makeCtx(
  { "child-4": { id: "child-4", requestHeader: () => ({ config: { provider: "ph", model: "mh", reasoningEffort: "low" } }) } },
  { getProjections: () => ({ asOfSeq: 4, values: { modelSelection: { lastUsed: { provider: "pa", model: "m-proj" } } } }) },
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

let projectionCallsE = 0;
const ctxE = makeCtx(
  { "child-5": { id: "child-5", requestHeader: () => ({ config: { model: "only-model" } }) } },
  {
    getProjections: () => {
      projectionCallsE += 1;
      return { asOfSeq: 5, values: { modelSelection: { lastUsed: { provider: "pa", model: "m-proj" } } } };
    },
  },
);
const capE = captureRouteEpoch(ctxE, undefined, "child-5");
check(
  "S2：活会话 requestHeader() 只有半份证据时保持 unconfirmed + 半份 actual + 原因，不让投影补全",
  capE.evidence === "request/header" && capE.actual?.model === "only-model" && capE.actual?.provider === undefined
    && capE.detail === "子会话 request/header 缺少 provider / model" && projectionCallsE === 0,
  { capE, projectionCallsE },
);
const receiptE = buildRouteReceipt({ selected: SELECTED, capture: capE, childId: "child-5" });
const lineE = renderRouteReceiptLine(receiptE);
check(
  "S2：半份 header 回执为 unconfirmed，来源仍是 子会话 request/header，不混入投影旧值",
  receiptE?.phase === "unconfirmed" && receiptE.actual?.model === "only-model" && receiptE.actual?.provider === undefined
    && receiptE.evidence === "request/header" && receiptE.detail === "子会话 request/header 缺少 provider / model"
    && lineE.includes("unconfirmed") && lineE.includes("来源 子会话 request/header") && lineE.includes("实际 （未指定）/only-model")
    && !lineE.includes("m-proj") && !lineE.includes("来源 modelSelection.lastUsed"),
  { receiptE, lineE },
);

let projectionCallsObsPartial = 0;
const partialObserver: any = {
  snapshotFor: () => ({
    actual: { model: "only-obs-model" },
    evidence: "request/header",
    detail: "子会话 request/header 缺少 provider / model",
  }),
};
const ctxObsPartial = makeCtx(
  { "child-obs-half": { id: "child-obs-half", requestHeader: () => ({ config: { provider: "pa", model: "m-live-other" } }) } },
  {
    getProjections: () => {
      projectionCallsObsPartial += 1;
      return { asOfSeq: 6, values: { modelSelection: { lastUsed: { provider: "pa", model: "m-proj" } } } };
    },
  },
);
const capObsHalf = captureRouteEpoch(ctxObsPartial, undefined, "child-obs-half", partialObserver);
check(
  "S2：观察器半份快照与活会话通道统一：保留半份 actual + unconfirmed + 原因，不读活会话/投影来补全",
  capObsHalf.evidence === "request/header" && capObsHalf.actual?.model === "only-obs-model" && capObsHalf.actual?.provider === undefined
    && capObsHalf.detail === "子会话 request/header 缺少 provider / model" && projectionCallsObsPartial === 0,
  { capObsHalf, projectionCallsObsPartial },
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

// B1：fork 子会话尚未发出自身请求时，活会话 requestHeader() 与投影 modelSelection.lastUsed 都可能是父会话最后一条路由。
let forkProjectionCalls = 0;
const parentRoute = { provider: "pp", model: "mp", reasoningEffort: "high" };
const ctxFork = makeCtx(
  {
    "child-fork": {
      id: "child-fork",
      inheritedEventCount: 4,
      requestHeader: () => ({ config: parentRoute }),
    },
  },
  {
    getProjections: () => {
      forkProjectionCalls += 1;
      return { asOfSeq: 4, values: { modelSelection: { lastUsed: parentRoute } } };
    },
  },
);
const capFork = captureRouteEpoch(ctxFork, undefined, "child-fork");
const receiptFork = buildRouteReceipt({ selected: SELECTED, capture: capFork, childId: "child-fork" });
const lineFork = renderRouteReceiptLine(receiptFork);
check(
  "B1：inheritedEventCount>0 且 lastUsed/requestHeader 为父路由 → actual undefined、phase unconfirmed、带 fork 原因",
  capFork.actual === undefined && capFork.evidence === undefined
    && capFork.detail === "子会话带 fork 继承前缀，modelSelection.lastUsed 不能证明是自身请求，实际路由未确认"
    && forkProjectionCalls === 1
    && receiptFork !== undefined && receiptFork.phase === "unconfirmed" && receiptFork.actual === undefined
    && receiptFork.evidence === undefined && receiptFork.detail === capFork.detail && receiptFork.mismatch === undefined
    && lineFork.includes("unconfirmed") && lineFork.includes("原因 子会话带 fork 继承前缀") && lineFork.includes("实际 未确认")
    && !lineFork.includes("pp/mp") && !lineFork.includes("来源"),
  { capFork, receiptFork, lineFork, forkProjectionCalls },
);

const ctxForkLive = makeCtx({
  "child-fork-live": {
    id: "child-fork-live",
    inheritedEventCount: 2,
    requestHeader: () => ({ config: { provider: "pp", model: "mp" } }),
  },
});
const capForkLive = captureRouteEpoch(ctxForkLive, undefined, "child-fork-live");
const receiptForkLive = buildRouteReceipt({ selected: SELECTED, capture: capForkLive, childId: "child-fork-live" });
check(
  "B1：无投影时 fork 子会话的活会话 requestHeader() 也不当作自身请求（不读继承头）→ unconfirmed",
  capForkLive.actual === undefined && capForkLive.evidence === undefined
    && capForkLive.detail === "子会话带 fork 继承前缀，requestHeader() 可能来自继承的父请求，实际路由未确认"
    && receiptForkLive?.phase === "unconfirmed" && receiptForkLive.actual === undefined,
  { capForkLive, receiptForkLive },
);

const capForkOwn = captureRouteEpoch(
  makeCtx({
    "child-fork-own": {
      id: "child-fork-own",
      inheritedEventCount: 0,
      requestHeader: () => ({ config: { provider: "pp", model: "mp" } }),
    },
  }),
  undefined,
  "child-fork-own",
);
check(
  "B1 边界：inheritedEventCount===0 的普通子会话仍按自身 request/header 确认",
  capForkOwn.evidence === "request/header" && capForkOwn.actual?.provider === "pp" && capForkOwn.actual?.model === "mp"
    && capForkOwn.detail === undefined,
  capForkOwn,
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

let forkBus: any;
const forkObserver = RouteEpochObserver.attach(
  { on(name: string, cb: any) { if (name === "session/event") forkBus = cb; return () => { forkBus = undefined; }; } },
  4,
);
let forkObserverOk = false;
if (forkObserver !== undefined && typeof forkBus === "function") {
  forkObserver.expect("child-fork-obs");
  // 继承前缀内（seq < inheritedEventCount）的 request/header 是父请求，观察器必须忽略。
  forkBus(
    { id: "child-fork-obs", inheritedEventCount: 5 },
    { type: "request/header", seq: 2, data: { header: { config: { provider: "pp", model: "mp" } } } },
  );
  const inheritedSnap = forkObserver.snapshotFor("child-fork-obs");
  forkBus(
    { id: "child-fork-obs", inheritedEventCount: 5 },
    { type: "request/header", seq: 5, data: { header: { config: { provider: "po", model: "mo" } } } },
  );
  const ownSnap = forkObserver.snapshotFor("child-fork-obs");
  forkObserverOk = inheritedSnap === undefined && ownSnap?.evidence === "request/header"
    && ownSnap.actual?.provider === "po" && ownSnap.actual?.model === "mo" && ownSnap.detail === undefined;
  forkObserver.close();
}
check("B1：观察器仍按 seq 护栏丢弃 fork 继承前缀内的 request/header，只采信自身 seq>=inheritedEventCount", forkObserverOk);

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
const taskNoAttempt = buildRouteReceipt({
  selected: SELECTED,
  capture: capI,
  childId: "c-noattempt",
  taskId: "t-noattempt",
  dispatchId: "d-noattempt",
});
const taskBadAttempt = buildRouteReceipt({ selected: SELECTED, capture: capI, childId: "c-badattempt", taskId: "t-badattempt", attempt: 0 });
check(
  "S4：带 taskId 但无合法 attempt（缺失 / 0）时构建器不产出 taskId 关联键（类型上 taskId 必带 attempt）",
  taskNoAttempt !== undefined && taskNoAttempt.taskId === undefined && taskNoAttempt.attempt === undefined && taskNoAttempt.dispatchId === "d-noattempt"
    && taskBadAttempt !== undefined && taskBadAttempt.taskId === undefined && taskBadAttempt.attempt === undefined,
  { taskNoAttempt, taskBadAttempt },
);
const pendingNoAttempt = buildRouteReceipt({ selected: SELECTED, pendingJobId: "job-na", taskId: "t-na" });
check(
  "S4：待派发 selected 回执同理：只给 taskId 不给 attempt 不产出 taskId",
  pendingNoAttempt?.phase === "selected" && pendingNoAttempt.taskId === undefined && pendingNoAttempt.attempt === undefined
    && pendingNoAttempt.jobId === "job-na",
  pendingNoAttempt,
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
  "S5：dispose 后 record 返回 DISPOSED 拒收（不再重建表），只计 rejected，其余计数不变",
  afterDispose.accepted === false && afterDispose.code === "DISPOSED"
    && ledger.stats().rejected === statsBeforeDispose.rejected + 1 && ledger.stats().accepted === statsBeforeDispose.accepted
    && ledger.stats().attempts === statsBeforeDispose.attempts && ledger.stats().confirmed === statsBeforeDispose.confirmed
    && ledger.latestFor("t-1") === undefined && ledger.get("d-3") === undefined,
  { afterDispose, stats: ledger.stats() },
);
ledger.dispose();
const afterDisposeAgain = ledger.record(r3);
check(
  "S5：dispose 幂等且保持终态（重复 dispose 后再 record 仍 DISPOSED、rejected 只再 +1）",
  afterDisposeAgain.accepted === false && afterDisposeAgain.code === "DISPOSED"
    && ledger.stats().rejected === statsBeforeDispose.rejected + 2 && ledger.stats().accepted === statsBeforeDispose.accepted,
  afterDisposeAgain,
);

group("D. 批次审查修复：S3 阶段只升不降、S4 attempt 必填、S5 容量上限");
const phaseLedger = new RouteReceiptLedger();
const weakReceipt = buildRouteReceipt({
  selected: SELECTED,
  capture: { actual: { model: "m-half" }, evidence: "request/header" },
  childId: "c-up",
  taskId: "t-up",
  dispatchId: "d-up",
  attempt: 1,
}) as RouteReceipt;
const strongReceipt = buildRouteReceipt({
  selected: SELECTED,
  capture: { actual: { provider: "pa", model: "m-full", reasoningEffort: "high" }, evidence: "request/header" },
  childId: "c-up",
  taskId: "t-up",
  dispatchId: "d-up",
  attempt: 1,
}) as RouteReceipt;
const upWeak = phaseLedger.record(weakReceipt);
const upStrong = phaseLedger.record(strongReceipt);
check(
  "S3：同 task/dispatch/attempt 允许 unconfirmed → confirmed 升级，attempts 不重复计，latest 取最高阶段",
  upWeak.accepted === true && upWeak.duplicate === false && upWeak.receipt.phase === "unconfirmed"
    && upStrong.accepted === true && upStrong.duplicate === false && upStrong.receipt.phase === "confirmed"
    && phaseLedger.stats().attempts === 1 && phaseLedger.stats().accepted === 2 && phaseLedger.stats().unconfirmed === 1
    && phaseLedger.stats().confirmed === 1 && phaseLedger.stats().duplicates === 0 && phaseLedger.stats().rejected === 0
    && phaseLedger.latestFor("t-up")?.phase === "confirmed" && phaseLedger.latestFor("t-up")?.actual?.model === "m-full"
    && phaseLedger.get("d-up")?.phase === "confirmed",
  { upWeak, upStrong, stats: phaseLedger.stats() },
);
const replayWeak = phaseLedger.record(weakReceipt);
check(
  "S3：confirmed 后回放迟到的 unconfirmed（同 key 同 attempt）→ PHASE_REGRESSION 拒收，latest/计数不被弱证据回退",
  replayWeak.accepted === false && replayWeak.code === "PHASE_REGRESSION"
    && phaseLedger.stats().stale === 1 && phaseLedger.stats().rejected === 1 && phaseLedger.stats().accepted === 2
    && phaseLedger.stats().attempts === 1 && phaseLedger.stats().unconfirmed === 1 && phaseLedger.stats().confirmed === 1
    && phaseLedger.stats().duplicates === 0
    && phaseLedger.latestFor("t-up")?.phase === "confirmed" && phaseLedger.latestFor("t-up")?.actual?.model === "m-full"
    && phaseLedger.get("d-up")?.phase === "confirmed" && phaseLedger.get("d-up")?.actual?.model === "m-full",
  { replayWeak, stats: phaseLedger.stats() },
);
const lateralConfirmed = buildRouteReceipt({
  selected: SELECTED,
  capture: { actual: { provider: "pa", model: "m-lateral", reasoningEffort: "high" }, evidence: "request/header" },
  childId: "c-up",
  taskId: "t-up",
  dispatchId: "d-up",
  attempt: 1,
}) as RouteReceipt;
const lateral = phaseLedger.record(lateralConfirmed);
check(
  "S3：confirmed 后同阶段横向替换（不同 actual）同样 PHASE_REGRESSION 拒收，latest 保持首份 confirmed",
  lateral.accepted === false && lateral.code === "PHASE_REGRESSION" && phaseLedger.stats().stale === 2
    && phaseLedger.stats().rejected === 2 && phaseLedger.stats().accepted === 2 && phaseLedger.stats().confirmed === 1
    && phaseLedger.latestFor("t-up")?.actual?.model === "m-full" && phaseLedger.get("d-up")?.actual?.model === "m-full",
  { lateral, stats: phaseLedger.stats() },
);

const flowLedger = new RouteReceiptLedger();
const flowSelected = buildRouteReceipt({ selected: SELECTED, pendingJobId: "job-flow", taskId: "t-flow", attempt: 1 }) as RouteReceipt;
const flowUnconfirmed = buildRouteReceipt({
  selected: SELECTED,
  capture: { actual: { model: "m-flow-half" }, evidence: "request/header" },
  childId: "c-flow",
  taskId: "t-flow",
  dispatchId: "d-flow",
  attempt: 1,
}) as RouteReceipt;
const flowConfirmed = buildRouteReceipt({
  selected: SELECTED,
  capture: { actual: { provider: "pa", model: "m-flow-full", reasoningEffort: "high" }, evidence: "request/header" },
  childId: "c-flow",
  taskId: "t-flow",
  dispatchId: "d-flow",
  attempt: 1,
}) as RouteReceipt;
const f1 = flowLedger.record(flowSelected);
const f2 = flowLedger.record(flowUnconfirmed);
const f3 = flowLedger.record(flowConfirmed);
const fBack = flowLedger.record(flowSelected);
check(
  "S3：task-key selected → dispatch-key unconfirmed → confirmed 逐级升级均接纳；再回放旧 selected 为 PHASE_REGRESSION",
  f1.accepted === true && f1.receipt.phase === "selected" && f2.accepted === true && f2.duplicate === false && f2.receipt.phase === "unconfirmed"
    && f3.accepted === true && f3.duplicate === false && f3.receipt.phase === "confirmed" && fBack.accepted === false && fBack.code === "PHASE_REGRESSION"
    && flowLedger.stats().attempts === 1 && flowLedger.stats().accepted === 3 && flowLedger.stats().selected === 1
    && flowLedger.stats().unconfirmed === 1 && flowLedger.stats().confirmed === 1 && flowLedger.stats().stale === 1
    && flowLedger.stats().rejected === 1 && flowLedger.latestFor("t-flow")?.phase === "confirmed"
    && flowLedger.latestFor("t-flow")?.dispatchId === "d-flow" && flowLedger.latestFor("t-flow")?.actual?.model === "m-flow-full"
    && flowLedger.get("d-flow")?.phase === "confirmed",
  { f1, f2, f3, fBack, stats: flowLedger.stats() },
);

const dispatchLedger = new RouteReceiptLedger();
const dStrong = dispatchLedger.record({
  phase: "confirmed",
  dispatchId: "d-only-phase",
  evidence: "request/header",
  actual: { provider: "pa", model: "m-only-strong" },
});
const dWeak = dispatchLedger.record({
  phase: "unconfirmed",
  dispatchId: "d-only-phase",
  evidence: "request/header",
  actual: { provider: "pa" },
  detail: "only provider",
});
check(
  "S3：仅 dispatchId 路径同样只升不降：confirmed 后迟到 unconfirmed → PHASE_REGRESSION 拒收，get 不回退",
  dStrong.accepted === true && dWeak.accepted === false && dWeak.code === "PHASE_REGRESSION"
    && dispatchLedger.stats().accepted === 1 && dispatchLedger.stats().confirmed === 1 && dispatchLedger.stats().unconfirmed === 0
    && dispatchLedger.stats().stale === 1 && dispatchLedger.stats().rejected === 1
    && dispatchLedger.get("d-only-phase")?.phase === "confirmed" && dispatchLedger.get("d-only-phase")?.actual?.model === "m-only-strong",
  { dStrong, dWeak, stats: dispatchLedger.stats() },
);

const s4Ledger = new RouteReceiptLedger();
const noAttemptTask = s4Ledger.record({
  phase: "confirmed",
  taskId: "t-noattempt",
  dispatchId: "d-noattempt",
  evidence: "request/header",
} as unknown as RouteReceipt);
const noAttemptTaskOnly = s4Ledger.record({
  phase: "confirmed",
  taskId: "t-noattempt-only",
  evidence: "request/header",
} as unknown as RouteReceipt);
check(
  "S4：带 taskId 但无 attempt 的回执一律 INVALID_ATTEMPT（不默认 1、不入库、不建任务）",
  noAttemptTask.accepted === false && noAttemptTask.code === "INVALID_ATTEMPT"
    && noAttemptTaskOnly.accepted === false && noAttemptTaskOnly.code === "INVALID_ATTEMPT"
    && s4Ledger.stats().rejected === 2 && s4Ledger.stats().accepted === 0 && s4Ledger.stats().attempts === 0
    && s4Ledger.latestFor("t-noattempt") === undefined && s4Ledger.get("d-noattempt") === undefined,
  { noAttemptTask, noAttemptTaskOnly, stats: s4Ledger.stats() },
);
const s4DispatchOnly = s4Ledger.record({ phase: "confirmed", dispatchId: "d-still-ok", evidence: "request/header" });
check(
  "S4：仅 dispatchId（无 taskId）的旧路径仍可省略 attempt：正常入账",
  s4DispatchOnly.accepted === true && s4DispatchOnly.duplicate === false && s4Ledger.stats().accepted === 1
    && s4Ledger.stats().confirmed === 1 && s4Ledger.get("d-still-ok")?.dispatchId === "d-still-ok",
  { s4DispatchOnly, stats: s4Ledger.stats() },
);

const s4Existing = new RouteReceiptLedger();
const s4Base = buildRouteReceipt({
  selected: SELECTED,
  capture: { actual: { provider: "pa", model: "m-s4" }, evidence: "request/header" },
  childId: "c-s4",
  taskId: "t-s4",
  dispatchId: "d-s4",
  attempt: 1,
}) as RouteReceipt;
const s4BaseAdm = s4Existing.record(s4Base);
const legacyNoAttempt = s4Existing.record({
  phase: "confirmed",
  childId: "c-s4",
  taskId: "t-s4",
  dispatchId: "d-s4",
  actual: { provider: "pa", model: "m-s4" },
  evidence: "request/header",
} as unknown as RouteReceipt);
check(
  "S4：已存在 attempt 1 的任务收到缺 attempt 的回执仍 INVALID_ATTEMPT（不再沿用 current.attempt 接受）",
  s4BaseAdm.accepted === true && legacyNoAttempt.accepted === false && legacyNoAttempt.code === "INVALID_ATTEMPT"
    && s4Existing.stats().accepted === 1 && s4Existing.stats().confirmed === 1 && s4Existing.stats().rejected === 1
    && s4Existing.latestFor("t-s4")?.attempt === 1 && s4Existing.latestFor("t-s4")?.actual?.model === "m-s4",
  { s4BaseAdm, legacyNoAttempt, stats: s4Existing.stats() },
);

function confirmedFor(taskId: string, dispatchId: string, childId: string): RouteReceipt {
  return buildRouteReceipt({
    selected: SELECTED,
    capture: { actual: { provider: "pa", model: "m-" + childId, reasoningEffort: "high" }, evidence: "request/header" },
    childId,
    taskId,
    dispatchId,
    attempt: 1,
  }) as RouteReceipt;
}

const capLedger = new RouteReceiptLedger({ maxTasks: 2, maxReceipts: 8 });
const capAdm1 = capLedger.record(confirmedFor("t-a", "d-a", "c-a"));
const capAdm2 = capLedger.record(confirmedFor("t-b", "d-b", "c-b"));
const capAdm3 = capLedger.record(confirmedFor("t-c", "d-c", "c-c"));
check(
  "S5：maxTasks=2 时新任务入账淘汰最旧任务（attempts/latest、task-key 指纹及归属它的 dispatch 历史同步清理）",
  capAdm1.accepted === true && capAdm2.accepted === true && capAdm3.accepted === true
    && capLedger.stats().attempts === 3 && capLedger.stats().accepted === 3 && capLedger.stats().confirmed === 3
    && capLedger.stats().duplicates === 0 && capLedger.stats().rejected === 0
    && capLedger.latestFor("t-a") === undefined && capLedger.get("d-a") === undefined
    && capLedger.latestFor("t-b")?.dispatchId === "d-b" && capLedger.latestFor("t-c")?.dispatchId === "d-c"
    && capLedger.get("d-b")?.childId === "c-b" && capLedger.get("d-c")?.childId === "c-c",
  capLedger.stats(),
);
const capA2 = capLedger.record(confirmedFor("t-a", "d-a", "c-a"));
check(
  "S5：被淘汰任务重新出现按新任务入账并再淘汰当前最旧任务，latest/get 保持上限内且计数只增",
  capA2.accepted === true && capA2.duplicate === false && capLedger.stats().attempts === 4
    && capLedger.stats().accepted === 4 && capLedger.stats().confirmed === 4
    && capLedger.latestFor("t-a")?.dispatchId === "d-a" && capLedger.latestFor("t-b") === undefined
    && capLedger.latestFor("t-c")?.dispatchId === "d-c" && capLedger.get("d-a")?.childId === "c-a"
    && capLedger.get("d-b") === undefined && capLedger.get("d-c")?.childId === "c-c",
  capLedger.stats(),
);

const histLedger = new RouteReceiptLedger({ maxTasks: 8, maxReceipts: 2 });
const hist1 = histLedger.record(confirmedFor("t-h1", "d-h1", "c-h1"));
const hist2 = histLedger.record(confirmedFor("t-h2", "d-h2", "c-h2"));
const hist3 = histLedger.record(confirmedFor("t-h3", "d-h3", "c-h3"));
check(
  "S5：maxReceipts=2 时 dispatchId 历史只留最近 2 条（最早 d-h1 淘汰），各任务 latest 不受影响",
  hist1.accepted === true && hist2.accepted === true && hist3.accepted === true
    && histLedger.stats().attempts === 3 && histLedger.stats().accepted === 3 && histLedger.stats().confirmed === 3
    && histLedger.get("d-h1") === undefined && histLedger.get("d-h2")?.childId === "c-h2" && histLedger.get("d-h3")?.childId === "c-h3"
    && histLedger.latestFor("t-h1")?.childId === "c-h1" && histLedger.latestFor("t-h2")?.dispatchId === "d-h2"
    && histLedger.latestFor("t-h3")?.dispatchId === "d-h3",
  histLedger.stats(),
);
const hist1Replay = histLedger.record(confirmedFor("t-h1", "d-h1", "c-h1"));
check(
  "S5：被淘汰 dispatch 历史的同证据回放按 duplicate 认回不重复计数，重新登记时仍淘汰最旧 d-h2（历史不超上限）",
  hist1Replay.accepted === true && hist1Replay.duplicate === true && histLedger.stats().accepted === 3
    && histLedger.stats().confirmed === 3 && histLedger.stats().attempts === 3 && histLedger.stats().duplicates === 1
    && histLedger.get("d-h1")?.childId === "c-h1" && histLedger.get("d-h3")?.childId === "c-h3"
    && histLedger.get("d-h2") === undefined && histLedger.latestFor("t-h1")?.childId === "c-h1",
  { hist1Replay, stats: histLedger.stats() },
);

const capAdmit = new RouteReceiptLedger({ maxReceipts: 2 });
const admit1 = capAdmit.record({ phase: "confirmed", dispatchId: "d-o1", evidence: "request/header", actual: { provider: "pa", model: "m-o1" } });
const admit2 = capAdmit.record({ phase: "confirmed", dispatchId: "d-o2", evidence: "request/header", actual: { provider: "pa", model: "m-o2" } });
const admit3 = capAdmit.record({ phase: "confirmed", dispatchId: "d-o3", evidence: "request/header", actual: { provider: "pa", model: "m-o3" } });
check(
  "S5：仅 dispatchId 路径同样受 maxReceipts 上限约束（最早入账历史淘汰，累计计数保留）",
  admit1.accepted === true && admit2.accepted === true && admit3.accepted === true
    && capAdmit.stats().accepted === 3 && capAdmit.stats().confirmed === 3
    && capAdmit.get("d-o1") === undefined && capAdmit.get("d-o2")?.actual?.model === "m-o2"
    && capAdmit.get("d-o3")?.actual?.model === "m-o3",
  { stats: capAdmit.stats(), o1: capAdmit.get("d-o1"), o2: capAdmit.get("d-o2"), o3: capAdmit.get("d-o3") },
);

const fallbackLedger = new RouteReceiptLedger({ maxTasks: 0, maxReceipts: Number.NaN });
const fallback1 = fallbackLedger.record(confirmedFor("t-f1", "d-f1", "c-f1"));
const fallback2 = fallbackLedger.record(confirmedFor("t-f2", "d-f2", "c-f2"));
const fallback3 = fallbackLedger.record(confirmedFor("t-f3", "d-f3", "c-f3"));
check(
  "S5：非法容量选项（maxTasks=0 / maxReceipts=NaN）回退默认值，不被当成 0 容量误淘汰",
  fallback1.accepted === true && fallback2.accepted === true && fallback3.accepted === true
    && fallbackLedger.stats().attempts === 3 && fallbackLedger.stats().accepted === 3
    && fallbackLedger.latestFor("t-f1")?.dispatchId === "d-f1" && fallbackLedger.latestFor("t-f2")?.dispatchId === "d-f2"
    && fallbackLedger.latestFor("t-f3")?.dispatchId === "d-f3" && fallbackLedger.get("d-f1") !== undefined
    && fallbackLedger.get("d-f2") !== undefined && fallbackLedger.get("d-f3") !== undefined,
  fallbackLedger.stats(),
);

console.log("\n结果: " + pass + " PASS / " + fail + " FAIL");
if (fail > 0) process.exitCode = 1;
