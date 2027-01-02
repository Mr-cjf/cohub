// dsh-cohub/test/delegate-handoff.ts —— 单发 delegate 交接（handoff）接入门禁
//
// 覆盖（对应 src/delegate.ts 的「致命档先交接再停」「后台超时终态」「无 record 超时摘要」）：
//   第 1 批：启动提示含五项交接格式且既有/批量提示逐字节不变；缺陷1（无 hub / 无交接 record 的普通超时，
//           终态摘要含最后阶段与最后工具结果或明确的「无」，不得是恒定占位串）；缺陷2（交接轮询期间
//           进程不被提前退出：轮询定时器保持 ref，子进程真实退出码验证）。
//   第 2 批：致命档先交接再 forwardAbort、无 hub 保持旧行为立即 abort；「什么算无响应」——
//           投递失败 / 查询失败 / 无读取通道（无权限）/ 无 childId 都不算无响应证据。
//   第 3 批：后台超时 state/outcome/stopReason 全为 timeout、detail 含最后阶段与最后工具结果、
//           明示「部分产出，非最终结论」、摘要 ≤1.8KB 且只在超时路径加 result；迟到 resolve / reject /
//           空输出 / 永不结算被隔离、不把交接文本当成功正文。
//
// 定位：全部离线桩（ctx.subagents.startActivation / jobs / backgroundTasks / handoff hub / sessionQuery），
//       不触网络、不触用户配置、不写盘。用法：node --no-warnings test/delegate-handoff.ts（cwd=packages/dsh-cohub）
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createDelegateTool,
  buildDelegatePrompt,
  buildDelegateTimeoutDetail,
  buildDelegateTerminalSummary,
  formatSceneToolDigest,
  formatSessionToolDigest,
  DELEGATE_HANDOFF_GUIDE,
  scheduleVerdictExpiryGuard,
} from "../src/delegate.ts";
import { createDelegateBatchTool } from "../src/delegate_batch.ts";
import { COHUB_SKILLS } from "../src/skills.ts";
import {
  COHUB_BACKGROUND_HANDOFF_SERVICE,
  TERMINAL_HANDOFF_SUMMARY_BYTES,
  DEFAULT_VERDICT_BUDGET_MS,
  DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS,
  createBackgroundHandoffHub,
  registerSuspendedRunRelease,
  handoffEventToNoticeInput,
} from "../src/background-handoff.ts";
import { formatBackgroundHandoffNotice, createBackgroundHandoffNotifier } from "../src/background-notice.ts";
import { createBackgroundTaskRegistry } from "../src/background-tasks.ts";
import { createDelegateControlTool } from "../src/delegate-control.ts";
import { makeToolRunContext, makeSessionHeader } from "./types/test-stubs.ts";

// ── 断言/工具 ──────────────────────────────────────────────────────────────
let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL") + (!cond && detail !== undefined ? "  → " + detail : ""));
  if (cond) pass++; else fail++;
}
function group(title: string) {
  console.log("===== " + title + " =====");
}
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(2);
  }
  return predicate();
}
function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
function deepEqual(a: any, b: any): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
/**
 * 控制表 settle 负载的核心三态（去掉结构化 `deliverable` 字段）：
 * 交付文件字段（path/bytes/exists）由交付文件用例单独断言；三态断言仍按
 * { state, outcome, stopReason, reason } 逐字段比对，避免新增结构化字段把旧断言撑爆。
 */
function settleCore(settlement: any): any {
  if (settlement === null || typeof settlement !== "object") return settlement;
  const { deliverable: _deliverable, ...rest } = settlement;
  return rest;
}

const FIVE_HEADINGS = [
  "1. 已完成工作：",
  "2. 当前步骤：",
  "3. 剩余事项：",
  "4. 文件与命令现场：",
  "5. 后续建议：",
];

// ── 桩 ────────────────────────────────────────────────────────────────────
const SKILL = COHUB_SKILLS.find((s: any) => s.name === "co-fixer")!;

/** 最小 stall 配置：S1（连续错误）致命，checkIntervalMs 会被夹到 50ms */
function STALL_CFG(over: any = {}) {
  return {
    delegateRetry: {
      maxRetries: 0,
      retryDelayMs: 1,
      stall: {
        enabled: true,
        consecutiveErrors: 3,
        checkIntervalMs: 20,
        idleMs: 60,
        graceMs: 0,
        advisorySignals: [],
        reasoningWithoutAction: 3,
        ...over,
      },
    },
  };
}

function makeExec(options: { agentCtx?: any; signal?: AbortSignal } = {}) {
  const agent: any = {
    id: "parent-handoff",
    session: { header: makeSessionHeader({ delegationDepth: 0 }) },
    ...(options.agentCtx === undefined ? {} : { ctx: options.agentCtx }),
  };
  return makeToolRunContext({ agent, signal: options.signal ?? new AbortController().signal });
}

/**
 * 造一套可驱动的 delegate 桩：
 *  - ctx.get(name) 提供 sessionQuery / jobs / hub（COHUB_BACKGROUND_HANDOFF_SERVICE）；
 *  - ctx.on("session/event") 登记监听器，_emit 同时喂看门狗与 hub.observeSessionEvent；
 *  - ctx.subagents.startActivation 捕获 spec 并用 options.start 产出的 run 组装回执。
 */
function makeHarness(options: {
  hub?: any;
  sessionQuery?: any;
  jobs?: any;
  spillStore?: any;
  start?: (norm: any, ctx: any) => any;
} = {}) {
  const spawns: any[] = [];
  const listeners = new Set<(...args: any[]) => void>();
  const hub = options.hub;
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    get(name: string) {
      if (name === "sessionQuery") return options.sessionQuery;
      if (name === "jobs") return options.jobs;
      if (name === "spillStore") return options.spillStore;
      if (name === COHUB_BACKGROUND_HANDOFF_SERVICE) return hub;
      return undefined;
    },
    subagents: {
      async startActivation(spec: any) {
        if (!spec?.parent || !spec?.prompt) throw new Error("startActivation spec 必须双写顶层 parent/prompt");
        const req = spec?.request ?? spec;
        const blocks: any[] = Array.isArray(spec?.prompt) ? spec.prompt : [];
        const texts = blocks.map((b: any) => String(b?.text ?? ""));
        // 注意：persona 块正文里也会提到 `--- 你的具体任务 ---` 分隔符（带反引号），
        // 必须匹配真正带换行的任务分隔行才能取到任务书块本身。
        const taskText = texts.find((t: string) => t.includes("\n\n--- 你的具体任务 ---\n\n")) ?? texts[texts.length - 1] ?? "";
        const norm: any = {
          label: spec?.label,
          blocks,
          promptText: taskText,
          allText: texts.join("\n"),
          parent: spec?.parent ?? req?.parent,
          agentOptions: spec?.agentOptions ?? req?.agentOptions,
          signal: spec?.signal ?? req?.signal,
          delivery: spec?.delivery ?? req?.delivery,
          provider: spec?.provider ?? req?.provider,
        };
        const run = options.start !== undefined
          ? await options.start(norm, ctx)
          : { id: "child-1", result: Promise.resolve({ output: [{ type: "text", text: "STUB-OUT" }], stopReason: "completed" }) };
        spawns.push({ norm, run });
        return {
          childId: run?.childId ?? run?.id ?? "child-1",
          messageId: "msg-" + spawns.length,
          result: run?.result ?? Promise.resolve({ output: [], stopReason: "completed" }),
          async dispose() { if (typeof run?.dispose === "function") await run.dispose(); },
        };
      },
    },
    on(type: string, handler: (...args: any[]) => void) {
      if (type === "session/event") {
        listeners.add(handler);
        return () => { listeners.delete(handler); };
      }
      return () => {};
    },
    listenerCount: () => listeners.size,
    _emit(sessionId: string, event: any) {
      const session = { id: sessionId };
      for (const handler of [...listeners]) {
        try { handler(session, event); } catch { /* 桩隔离 */ }
      }
      if (hub !== undefined && typeof hub.observeSessionEvent === "function") {
        try { hub.observeSessionEvent(sessionId, event); } catch { /* 桩隔离 */ }
      }
    },
  };
  return { ctx, spawns };
}

function makeJobsStub() {
  const started: any[] = [];
  const service = {
    start(spec: any) {
      const record: any = { spec, cancelCalls: 0 };
      const handle = spec.run();
      record.done = handle.done;
      record.cancel = () => { record.cancelCalls += 1; handle.cancel(); };
      started.push(record);
      return "job-" + started.length;
    },
  };
  return { service, started };
}

function makeBgTasksStub(options: { suspendResult?: any; suspendThrows?: boolean } = {}) {
  const prepared: any[] = [];
  const bound: any[] = [];
  const settled: any[] = [];
  const discarded: any[] = [];
  const suspended: any[] = [];
  const expired: any[] = [];
  const waitClosed: any[] = [];
  const handoffWaits = new Map<string, any>();
  let seq = 0;
  // 测试桩只实现 delegate 用到的方法；与真实 BackgroundTasksService 的其余成员不对齐，
  // 故用 any 放宽（同 makeExec/makeHarness 的桩风格），仅用于把桩传入 createDelegateTool。
  const service: any = {
    prepareTask(input: any) {
      const draft = { taskId: "task-" + (++seq), ...input };
      prepared.push(draft);
      return draft;
    },
    async bindJob(taskId: string, jobId: string) {
      bound.push({ taskId, jobId });
      return true;
    },
    async bindAttempt(taskId: string, binding: any) {
      bound.push({ taskId, binding });
      return true;
    },
    async settleTask(taskId: string, settlement: any) {
      settled.push({ taskId, settlement });
      return true;
    },
    discardTask(taskId: string, reason?: string) {
      discarded.push({ taskId, reason });
      return true;
    },
    // M1：挂起登记（actorSessionId 必须与任务表 owner 对齐，否则真实实现返回 unauthorized）
    async suspendForHandoff(input: any) {
      suspended.push(input);
      if (options.suspendThrows === true) throw new Error("任务表挂起登记通道不可用");
      const result = options.suspendResult ?? { ok: true, reason: "suspended" };
      if (result?.ok === true) {
        handoffWaits.set(input.taskId, {
          taskId: input.taskId,
          handoffId: input.handoffId,
          ownerSessionId: input.actorSessionId,
          runId: input.runId,
          stage: "suspended",
          verdict: undefined,
          ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
          ...(input.partialSummary === undefined ? {} : { partialSummary: input.partialSummary }),
        });
      }
      return result;
    },
    getHandoffWait(taskId: string) {
      return handoffWaits.get(taskId);
    },
    // 第 4 项：到期收口 / stop / 重派绑定成功时任务侧清理等待记录（与真实 BackgroundTasksService 同名同义）
    expireHandoffWait(taskId: string, handoffId: string) {
      const wait = handoffWaits.get(taskId);
      if (wait === undefined || wait.handoffId !== handoffId) return false;
      handoffWaits.delete(taskId);
      expired.push({ taskId, handoffId });
      return true;
    },
    closeHandoffWait(taskId: string, handoffId: string) {
      const wait = handoffWaits.get(taskId);
      if (wait === undefined || wait.handoffId !== handoffId) return false;
      wait.stage = "closed";
      waitClosed.push({ taskId, handoffId });
      return true;
    },
  };
  return { service, prepared, bound, settled, discarded, suspended, expired, waitClosed, handoffWaits, getHandoffWait: (taskId: string) => service.getHandoffWait(taskId) };
}

/** 触发 S1 致命档：连续 3 次错误工具结果（同时喂给看门狗与 hub，事件形状对齐真实宿主） */
function triggerS1(ctx: any, childId: string) {
  for (let i = 0; i < 3; i++) {
    const callId = "call-s1-" + i;
    ctx._emit(childId, {
      type: "tool/call",
      data: { name: "bash", callId, arguments: JSON.stringify({ command: "bun test" }) },
    });
    ctx._emit(childId, {
      type: "tool/result",
      data: {
        message: {
          toolCallId: callId,
          isError: true,
          content: [{ type: "text", text: "exit code: 2\nError: boom" }],
        },
      },
    });
  }
}

/** 只解析首个 run 的 id（保持与 startActivation 返回值一致） */
function childIdOf(spawn: any): string {
  return spawn?.run?.childId ?? spawn?.run?.id ?? "child-1";
}

// ── 缺陷2 子进程模式：交接轮询期间进程不被提前退出 ─────────────────────────────
// 子进程里除交接轮询定时器外不持有任何 ref 句柄：startActivation 的 result 永不结算（无 timer），
// 看门狗 setInterval 自身 unref。若轮询 sleep 被 unref，顶层 await 永不落定 → node 以 exit 13 退出。
// 修复后轮询定时器保持 ref，进程活到窗口走完、交接关闭、forwardAbort 后才退出 0。
if (process.env.COHUB_HANDOFF_CHILD === "1") {
  const sleepMs = 150;
  const hub = createBackgroundHandoffHub({
    unresponsiveWindowMs: sleepMs,
    sendInstruction: () => {
      process.stdout.write("CHILD_SENT\n");
      return "msg-child";
    },
    readSession: () => ({ events: [] }),
  });
  const h = makeHarness({
    hub,
    start: (norm: any) => {
      const result = new Promise<any>((resolve) => {
        norm.signal.addEventListener("abort", () => {
          resolve({ output: [{ type: "text", text: "子代理最后可见产出片段" }], stopReason: "aborted" });
        }, { once: true });
      });
      // 在 start 返回前就把 S1 事件喂进去（看门狗 bind 后会重放缓冲）；之后子进程不再自建任何 timer
      triggerS1(h.ctx, "child-keepalive");
      return { id: "child-keepalive", result, dispose() {} };
    },
  });
  const tool: any = createDelegateTool(h.ctx, () => [], STALL_CFG());
  const startedAt = Date.now();
  let err: any;
  try {
    await tool.execute({ skill: "co-fixer", prompt: "子进程保活测试", background: false }, makeExec());
  } catch (e) {
    err = e;
  }
  const elapsed = Date.now() - startedAt;
  const handoff = err?.cause?.handoff;
  if (handoff?.requested === true && handoff?.delivered === true && handoff?.unresponsive === true
    && handoff?.closed === true && handoff?.basis === "unresponsive" && elapsed >= sleepMs - 10) {
    process.stdout.write("CHILD_OK\nCHILD_ELAPSED=" + elapsed + "\n");
    process.exit(0);
  }
  process.stdout.write("CHILD_BAD " + JSON.stringify({ handoff, elapsed, causeKeys: err?.cause ? Object.keys(err.cause) : null }) + "\n");
  process.exit(1);
}

// ════════════════════════════════════════════════════════════════════════════
// 第 1 批：启动提示 / 缺陷1 / 缺陷2
// ════════════════════════════════════════════════════════════════════════════

// ── 1.1 启动提示：五项交接格式 + 既有/批量逐字节不变 ────────────────────────
{
  group("1.1 启动提示：交接约定含五项格式，既有调用逐字节不变");
  const legacy = SKILL.brief + "\n\n--- 你的具体任务 ---\n\n改一个文件";
  check("DELEGATE_HANDOFF_GUIDE 含「交接约定」标题", DELEGATE_HANDOFF_GUIDE.includes("--- 交接约定（收到【cohub 交接请求】时按此回报） ---"));
  check("DELEGATE_HANDOFF_GUIDE 含五项交接格式", FIVE_HEADINGS.every((h) => DELEGATE_HANDOFF_GUIDE.includes(h)),
    JSON.stringify(FIVE_HEADINGS.filter((h) => !DELEGATE_HANDOFF_GUIDE.includes(h))));
  check("DELEGATE_HANDOFF_GUIDE 明示「不是停机指令」", DELEGATE_HANDOFF_GUIDE.includes("不是停机指令"));
  check("DELEGATE_HANDOFF_GUIDE 明示回复首行带交接号并停下等裁决",
    DELEGATE_HANDOFF_GUIDE.includes("交接号") && DELEGATE_HANDOFF_GUIDE.includes("等待主代理裁决"));

  const builtLegacy = buildDelegatePrompt({ skill: SKILL as any, contractText: "", userPrompt: "改一个文件" });
  check("既有调用（不传 handoffGuide）逐字节等于旧拼接", builtLegacy === legacy, JSON.stringify(builtLegacy.slice(-120)));
  const builtFalse = buildDelegatePrompt({ skill: SKILL as any, contractText: "", userPrompt: "改一个文件", handoffGuide: false });
  check("显式 handoffGuide:false 与既有调用逐字节相同", builtFalse === legacy);
  const builtTrue = buildDelegatePrompt({ skill: SKILL as any, contractText: "", userPrompt: "改一个文件", handoffGuide: true });
  const expectedTrue = SKILL.brief + DELEGATE_HANDOFF_GUIDE + "\n\n--- 你的具体任务 ---\n\n改一个文件";
  check("handoffGuide:true 在角色指令与任务分隔之间插入交接约定", builtTrue === expectedTrue);
  check("handoffGuide:true 含五项格式", FIVE_HEADINGS.every((h) => builtTrue.includes(h)));
  check("交接约定插在「--- 你的具体任务 ---」之前",
    builtTrue.indexOf(DELEGATE_HANDOFF_GUIDE) > 0
    && builtTrue.indexOf(DELEGATE_HANDOFF_GUIDE) < builtTrue.indexOf("\n\n--- 你的具体任务 ---\n\n"));
}

{
  group("1.2 单发 delegate 启动提示含交接约定；批量 delegate 提示不含（逐字节为旧拼接）");
  // 单发
  const hSingle = makeHarness();
  const toolSingle: any = createDelegateTool(hSingle.ctx, () => [], {});
  const textSingle: any = await toolSingle.execute({ skill: "co-fixer", prompt: "交接测试任务", background: false }, makeExec());
  const singlePrompt = hSingle.spawns[0]?.norm?.promptText ?? "";
  check("单发 execute 成功返回", typeof textSingle === "string" && textSingle.includes("STUB-OUT"));
  check("单发启动提示包含交接约定", singlePrompt.includes(DELEGATE_HANDOFF_GUIDE));
  check("单发启动提示含五项交接格式", FIVE_HEADINGS.every((h) => singlePrompt.includes(h)));
  check("单发启动提示含任务正文", singlePrompt.includes("交接测试任务"));

  // 批量（固定后台，jobs 桩立即可用）
  const jobs = makeJobsStub();
  const hBatch = makeHarness({ jobs: jobs.service });
  const toolBatch: any = createDelegateBatchTool(hBatch.ctx, () => [], {}, undefined);
  const batchAgentCtx = { get(name: string) { return name === "jobs" ? jobs.service : undefined; } };
  const batchExec: any = {
    agent: { id: "p-bg", ctx: batchAgentCtx, session: { header: { delegationDepth: 0, id: "sess-bg" } } },
    signal: new AbortController().signal,
    onBatchEvents: () => {},
    deferContext: () => {},
  };
  const batchText: any = await toolBatch.execute({ tasks: [{ id: "a", skill: "co-fixer", prompt: "交接测试任务" }] }, batchExec);
  check("批量 execute 立即返回后台提交回执", typeof batchText === "string" && batchText.includes("job-1"));
  const spawned = await waitUntil(() => hBatch.spawns.length >= 1, 3000);
  check("批量已派发 1 个子代理", spawned && hBatch.spawns.length === 1);
  if (jobs.started.length > 0) await jobs.started[0].done;
  const batchPrompt = hBatch.spawns[0]?.norm?.promptText ?? "";
  check("批量启动提示不含交接约定（「交接约定」「【cohub 交接请求】」「不是停机指令」全无）",
    !batchPrompt.includes("交接约定") && !batchPrompt.includes("【cohub 交接请求】") && !batchPrompt.includes("不是停机指令"));
  // 批量路径带环境契约段（contractText）：拆出契约段后逐字节核对「与旧拼接一致」，
  // 且必须等于 buildDelegatePrompt 不传 handoffGuide 的结果（批量路径不追加交接约定）。
  const batchTail = batchPrompt.slice(batchPrompt.indexOf(SKILL.brief) + SKILL.brief.length);
  const batchSepIdx = batchTail.indexOf("\n\n--- 你的具体任务 ---\n\n交接测试任务");
  const batchContract = batchSepIdx >= 0 ? batchTail.slice(0, batchSepIdx) : "<无分隔>";
  const batchLegacyExpected = SKILL.brief + batchContract + "\n\n--- 你的具体任务 ---\n\n交接测试任务";
  // 0.31.5：任务书末尾追加「固定交付文件与分段写入协议」段（含交付路径与分片前缀）；
  // 剥掉协议段后，旧拼接逐字节保持不变（单发 = 批量在任务分隔前原位插入 DELEGATE_HANDOFF_GUIDE）。
  const CHUNK_MARK = "\n\n--- 固定交付文件与分段写入协议 ---\n\n";
  const splitChunk = (text: string): { core: string; chunk: string } => {
    const idx = text.indexOf(CHUNK_MARK);
    return idx < 0 ? { core: text, chunk: "" } : { core: text.slice(0, idx), chunk: text.slice(idx) };
  };
  const batchSplit = splitChunk(batchPrompt);
  const singleSplit = splitChunk(singlePrompt);
  check("批量启动提示逐字节等于旧拼接（skill.brief + 契约段 + 任务分隔 + 正文，无交接约定；协议段另算）",
    batchSepIdx >= 0 && batchSplit.core === batchLegacyExpected
    && batchSplit.core === buildDelegatePrompt({ skill: SKILL as any, contractText: batchContract, userPrompt: "交接测试任务" }),
    JSON.stringify({ hasSep: batchSepIdx >= 0, contractLen: batchContract.length, tail: batchPrompt.slice(-160) }));
  check("单发提示 === 批量提示在任务分隔前原位插入 DELEGATE_HANDOFF_GUIDE（协议段之外逐字节一致）",
    singleSplit.core === batchSplit.core.replace("\n\n--- 你的具体任务 ---\n\n", DELEGATE_HANDOFF_GUIDE + "\n\n--- 你的具体任务 ---\n\n"),
    JSON.stringify({ singleTail: singlePrompt.slice(-200), batchTail: batchPrompt.slice(-200) }));
  check("单发与批量启动提示都注入分段写入协议（含交付路径与分片前缀 #1.part-01.md）",
    singleSplit.chunk.includes("--- 固定交付文件与分段写入协议 ---")
    && singleSplit.chunk.includes("deliverables")
    && singleSplit.chunk.includes("固定交付文件（本次任务")
    && singleSplit.chunk.includes("#1.part-01.md")
    && batchSplit.chunk.includes("--- 固定交付文件与分段写入协议 ---")
    && batchSplit.chunk.includes("deliverables")
    && batchSplit.chunk.includes("固定交付文件（本次任务")
    && batchSplit.chunk.includes("#1.part-01.md"),
    JSON.stringify({ singleChunk: singleSplit.chunk.slice(0, 200), batchChunk: batchSplit.chunk.slice(0, 200) }));
}

// ── 1.3 摘要辅助函数单测 ────────────────────────────────────────────────────
{
  group("1.3 无交接 record 的摘要辅助：最后阶段 / 最后工具结果 / 非最终结论");
  check("formatSceneToolDigest(undefined) 明写「无」", formatSceneToolDigest(undefined) === "无");
  const sceneRecord: any = {
    scene: {
      readStatus: "ok",
      recentTools: [
        { name: "bash", status: "failed", exitCode: 2 },
        { name: "read", status: "ok" },
      ],
      commands: [],
    },
  };
  check("formatSceneToolDigest 有现场 → name[status, exit=N] 以 · 连接",
    formatSceneToolDigest(sceneRecord) === "bash[failed, exit=2] · read[ok]", formatSceneToolDigest(sceneRecord));
  check("formatSceneToolDigest 现场为空且 readStatus=ok → 明写无工具调用记录",
    formatSceneToolDigest({ scene: { readStatus: "ok", recentTools: [], commands: [] } } as any) === "（现场无工具调用记录）");
  check("formatSceneToolDigest 现场未读到 → 明写 readStatus",
    formatSceneToolDigest({ scene: { readStatus: "failed", recentTools: [], commands: [] } } as any) === "（现场未读到：failed）");

  check("formatSessionToolDigest 空事件 → undefined（调用方写「无」）", formatSessionToolDigest([]) === undefined && formatSessionToolDigest(undefined) === undefined);
  const toolEvents = [
    { type: "tool/call", seq: 1, data: { callId: "c1", name: "bash", arguments: "{\"command\":\"bun test\"}" } },
    { type: "tool/result", seq: 2, data: { message: { toolCallId: "c1", isError: true, content: [{ type: "text", text: "exit code: 2\n失败" }] } } },
    { type: "tool/call", seq: 3, data: { callId: "c2", name: "read", arguments: "{}" } },
    { type: "tool/result", seq: 4, data: { message: { toolCallId: "c2", isError: false, content: [{ type: "text", text: "文件内容" }] } } },
    { type: "assistant/message", seq: 5, data: { message: { content: [{ type: "text", text: "最后可见：还差文档没改" }] } } },
  ];
  const digestEvents = formatSessionToolDigest(toolEvents);
  check("formatSessionToolDigest 按 callId 关联 → bash[failed, exit=2] · read[ok]",
    digestEvents === "bash[failed, exit=2] · read[ok]", String(digestEvents));
  check("formatSessionToolDigest 接受 read.events / read.session.events / 裸数组三种形状",
    formatSessionToolDigest({ events: toolEvents }) === digestEvents
    && formatSessionToolDigest({ session: { events: toolEvents } }) === digestEvents);
  const nonCommandEvents = [
    { type: "tool/call", seq: 1, data: { callId: "r1", name: "run_code", arguments: "x" } },
    { type: "tool/result", seq: 2, data: { message: { toolCallId: "r1", isError: true, content: [{ type: "text", text: "exit code: 9" }] } } },
  ];
  check("formatSessionToolDigest 非命令类工具不解析退出码 → run_code[failed]",
    formatSessionToolDigest(nonCommandEvents) === "run_code[failed]", String(formatSessionToolDigest(nonCommandEvents)));
  const fourEvents = [
    ...nonCommandEvents,
    { type: "tool/call", seq: 3, data: { callId: "c3", name: "read", arguments: "{}" } },
    { type: "tool/result", seq: 4, data: { message: { toolCallId: "c3", isError: false, content: [] } } },
    { type: "tool/call", seq: 5, data: { callId: "c4", name: "bash", arguments: "{}" } },
  ];
  check("formatSessionToolDigest 最多保留最近 3 个且未结算显示 running",
    formatSessionToolDigest(fourEvents) === "run_code[failed] · read[ok] · bash[running]", String(formatSessionToolDigest(fourEvents)));
  const threeCalls = [
    { type: "tool/call", seq: 1, data: { callId: "x1", name: "tool_a", arguments: "{}" } },
    { type: "tool/call", seq: 2, data: { callId: "x2", name: "tool_b", arguments: "{}" } },
    { type: "tool/call", seq: 3, data: { callId: "x3", name: "tool_c", arguments: "{}" } },
  ];
  check("formatSessionToolDigest 窗口参数生效（只看最后 windowEvents 条事件）",
    formatSessionToolDigest(threeCalls) === "tool_a[running] · tool_b[running] · tool_c[running]"
    && formatSessionToolDigest(threeCalls, 2) === "tool_b[running] · tool_c[running]",
    String(formatSessionToolDigest(threeCalls, 2)));
  check("formatSessionToolDigest 窗口内被截掉的工具调用不再出现",
    formatSessionToolDigest([...fourEvents, { type: "noop", seq: 6 }, { type: "noop", seq: 7 }], 5) === "read[ok] · bash[running]",
    String(formatSessionToolDigest([...fourEvents, { type: "noop", seq: 6 }, { type: "noop", seq: 7 }], 5)));

  const detail = buildDelegateTimeoutDetail({
    base: "ERR-ORIGIN",
    attempts: 1,
    stopReason: "timeout",
    stall: null,
    toolDigest: "bash[failed, exit=2] · read[ok]",
  });
  check("buildDelegateTimeoutDetail 首行是原文", detail.startsWith("ERR-ORIGIN\n"));
  check("buildDelegateTimeoutDetail 含【最后阶段】尝试 1 次 · stopReason=timeout · 交接未发起",
    detail.includes("【最后阶段】尝试 1 次 · stopReason=timeout · 交接未发起"), detail);
  check("buildDelegateTimeoutDetail 含【最后工具结果摘要】真实摘录", detail.includes("【最后工具结果摘要】bash[failed, exit=2] · read[ok]"));
  check("buildDelegateTimeoutDetail 明示部分产出、非最终结论", detail.includes("【说明】以上为部分产出，非最终结论（不得当作任务成功产出）。"));
  const detailNone = buildDelegateTimeoutDetail({ base: "ERR", attempts: 2, stopReason: "timeout", stall: null });
  check("buildDelegateTimeoutDetail 无摘要来源时明写「无」", detailNone.includes("【最后工具结果摘要】无"));
  check("buildDelegateTimeoutDetail 尝试次数如实呈现", detailNone.includes("【最后阶段】尝试 2 次 · stopReason=timeout · 交接未发起"));

  const summaryA = buildDelegateTerminalSummary({
    skill: "co-fixer",
    stopReason: "timeout",
    attempts: 1,
    stall: null,
    partial: "已经改完两处文件，还剩文档没动",
    toolDigest: "bash[failed, exit=2] · read[ok]",
  });
  check("buildDelegateTerminalSummary 标题含 skill / 尝试次数 / stopReason",
    summaryA.startsWith("【cohub 终态摘要 · 超时】skill=co-fixer · 尝试 1 次 · stopReason=timeout"), summaryA.split("\n")[0]);
  check("buildDelegateTerminalSummary「最后阶段:」行准确", summaryA.includes("最后阶段: 尝试 1 次 · stopReason=timeout"));
  check("buildDelegateTerminalSummary「最后工具结果摘要:」行含真实摘录", summaryA.includes("最后工具结果摘要: bash[failed, exit=2] · read[ok]"));
  check("buildDelegateTerminalSummary 含真实部分产出", summaryA.includes("已经改完两处文件，还剩文档没动"));
  check("buildDelegateTerminalSummary 明示部分产出非最终结论", summaryA.includes("注意: 部分产出，非最终结论。"));
  check("buildDelegateTerminalSummary 明示已脱敏仅供参考", summaryA.includes("部分产出（已脱敏，仅供参考）:"));

  const summaryEmpty = buildDelegateTerminalSummary({ skill: "co-fixer", stopReason: "timeout", attempts: 1, stall: null, partial: "" });
  check("buildDelegateTerminalSummary 无摘要来源 → 最后工具结果摘要: 无", summaryEmpty.includes("最后工具结果摘要: 无"));
  check("buildDelegateTerminalSummary 空部分产出 → （无可见部分产出）", summaryEmpty.includes("（无可见部分产出）"));
  check("空摘要与有内容摘要不同（不是恒定占位串）", summaryA !== summaryEmpty && summaryA.includes("bash[failed") && summaryEmpty.includes("无"));

  const hugePartial = "这是一段很长的部分产出文本。".repeat(300);
  const summaryHuge = buildDelegateTerminalSummary({
    skill: "co-fixer", stopReason: "timeout", attempts: 1, stall: null, partial: hugePartial, toolDigest: "bash[running]",
  });
  check("buildDelegateTerminalSummary 超长输入仍 ≤ TERMINAL_HANDOFF_SUMMARY_BYTES(1800)",
    utf8Bytes(summaryHuge) <= TERMINAL_HANDOFF_SUMMARY_BYTES && TERMINAL_HANDOFF_SUMMARY_BYTES === 1800, "bytes=" + utf8Bytes(summaryHuge));
  check("buildDelegateTerminalSummary 截断后仍保留抬头与最后阶段",
    summaryHuge.startsWith("【cohub 终态摘要 · 超时】skill=co-fixer") && summaryHuge.includes("最后阶段: 尝试 1 次 · stopReason=timeout"));
  const summaryMasked = buildDelegateTerminalSummary({
    skill: "co-fixer", stopReason: "timeout", attempts: 1, stall: null, partial: "凭据 sk-abcdefghijklmnopqrstuvwx 泄漏测试",
  });
  check("buildDelegateTerminalSummary 脱敏凭据（sk- 密钥被掩码，不落明文）",
    !summaryMasked.includes("abcdefghijklmnopqrstuvwx") && summaryMasked.includes("sk-***"), summaryMasked.split("\n").slice(-3).join(" | "));
}

// ── 1.4 缺陷1 专测：无 hub / 无交接 record 的普通超时 ────────────────────────
{
  group("1.4 缺陷1：无 hub 普通超时（无 record）→ 终态摘要含最后阶段与真实最后工具结果");
  const query = {
    calls: [] as string[],
    service: {
      async readSession(id: string) {
        query.calls.push(id);
        return {
          session: { id },
          events: [
            { seq: 1, type: "tool/call", data: { callId: "c1", name: "bash", arguments: "{\"command\":\"bun test\"}" } },
            { seq: 2, type: "tool/result", data: { message: { toolCallId: "c1", isError: true, content: [{ type: "text", text: "exit code: 2\n测试失败" }] } } },
            { seq: 3, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "最后可见：还差文档没改" }] } } },
          ],
        };
      },
    },
  };
  const h = makeHarness({
    sessionQuery: query.service,
    start: () => ({
      id: "child-timeout-1",
      result: Promise.resolve({
        output: [{ type: "text", text: "已完成一半改动，上游超时中断" }],
        stopReason: "timeout",
        diagnostic: "upstream deadline exceeded",
      }),
    }),
  });
  const tool: any = createDelegateTool(h.ctx, () => [], { delegateRetry: { maxRetries: 0 } });
  let err: any;
  try {
    await tool.execute({ skill: "co-fixer", prompt: "普通超时任务", background: false }, makeExec());
  } catch (e) {
    err = e;
  }
  const cause = err?.cause;
  const summary = cause?.terminalSummary;
  const detail = cause?.timeoutDetail;
  check("普通超时抛出错误（不是成功返回）", err instanceof Error && cause !== undefined);
  check("cause.stopReason === timeout", cause?.stopReason === "timeout");
  check("无交接发生 → cause.handoff 缺省", cause?.handoff === undefined);
  check("cause.terminalSummary 存在", typeof summary === "string" && summary.length > 0);
  check("摘要含最后阶段（尝试 1 次 · stopReason=timeout）", typeof summary === "string" && summary.includes("最后阶段: 尝试 1 次 · stopReason=timeout"), summary);
  check("摘要含真实最后工具结果 bash[failed, exit=2]（来自 sessionQuery 安全摘录）", typeof summary === "string" && summary.includes("最后工具结果摘要: bash[failed, exit=2]"), summary);
  check("摘要含真实部分产出（已完成一半改动…）", typeof summary === "string" && summary.includes("已完成一半改动，上游超时中断"));
  check("摘要明示「部分产出，非最终结论」", typeof summary === "string" && summary.includes("部分产出，非最终结论"));
  check("摘要不是恒定占位串（含具体工具名与部分产出）", typeof summary === "string" && summary.length > 120 && !summary.includes("（无交接记录）"));
  check("摘要 ≤ 1800 字节", typeof summary === "string" && utf8Bytes(summary) <= TERMINAL_HANDOFF_SUMMARY_BYTES);
  check("cause.timeoutDetail 含最后阶段与交接未发起", typeof detail === "string" && detail.includes("【最后阶段】尝试 1 次 · stopReason=timeout · 交接未发起"), detail);
  check("cause.timeoutDetail 含最后工具结果摘要 bash[failed, exit=2]", typeof detail === "string" && detail.includes("【最后工具结果摘要】bash[failed, exit=2]"), detail);
  check("cause.timeoutDetail 明示部分产出、非最终结论", typeof detail === "string" && detail.includes("【说明】以上为部分产出，非最终结论"));
  check("摘要与 detail 不是同一串（终态摘要独立成文）", typeof summary === "string" && typeof detail === "string" && summary !== detail);
  check("sessionQuery.readSession 以子会话 id 调用了（最后工具摘要来源）", query.calls.includes("child-timeout-1"));
}

{
  group("1.4b 缺陷1：普通超时但无会话读取通道、无输出 → 摘要明确写「无」而不是恒定占位");
  const h = makeHarness({
    start: () => ({
      id: "child-timeout-2",
      result: Promise.resolve({ output: [], stopReason: "timeout", diagnostic: "上游超时（无产出）" }),
    }),
  });
  const tool: any = createDelegateTool(h.ctx, () => [], { delegateRetry: { maxRetries: 0 } });
  let err: any;
  try {
    await tool.execute({ skill: "co-fixer", prompt: "普通超时无产出", background: false }, makeExec());
  } catch (e) {
    err = e;
  }
  const cause = err?.cause;
  const summary = cause?.terminalSummary;
  const detail = cause?.timeoutDetail;
  check("cause.stopReason === timeout 且无 handoff", cause?.stopReason === "timeout" && cause?.handoff === undefined);
  check("摘要含最后阶段（尝试 1 次 · stopReason=timeout）", typeof summary === "string" && summary.includes("最后阶段: 尝试 1 次 · stopReason=timeout"), summary);
  check("无来源时最后工具结果摘要明写「无」", typeof summary === "string" && summary.includes("最后工具结果摘要: 无"), summary);
  check("空部分产出明写「（无可见部分产出）」", typeof summary === "string" && summary.includes("（无可见部分产出）"), summary);
  check("摘要仍明示部分产出、非最终结论", typeof summary === "string" && summary.includes("部分产出，非最终结论"));
  check("cause.timeoutDetail 最后工具结果摘要明写「无」", typeof detail === "string" && detail.includes("【最后工具结果摘要】无"), detail);
  check("cause.timeoutDetail 最后阶段含 stopReason=timeout 与交接未发起", typeof detail === "string" && detail.includes("【最后阶段】尝试 1 次 · stopReason=timeout · 交接未发起"), detail);
}

// ── 1.5 缺陷2 专测：交接轮询期间进程不被提前退出 ─────────────────────────────
{
  group("1.5 缺陷2：交接轮询 sleep 不 unref（保持进程存活）");
  // 1.5a 进程内探针：捕获 src/delegate.ts 发起的 setTimeout，确认其 unref 从未被调用
  const realSetTimeout = globalThis.setTimeout;
  const captured: Array<{ unrefCalls: number; ms: number }> = [];
  let recording = false;
  (globalThis as any).setTimeout = (fn: any, ms?: any, ...args: any[]) => {
    const timer: any = (realSetTimeout as any)(fn, ms, ...args);
    if (recording) {
      const stack = String(new Error().stack ?? "");
      if (/src[\\/]delegate\.ts/.test(stack)) {
        const record = { unrefCalls: 0, ms: Number(ms) };
        captured.push(record);
        if (timer !== null && typeof timer === "object" && typeof timer.unref === "function") {
          const realUnref = timer.unref.bind(timer);
          timer.unref = () => {
            record.unrefCalls += 1;
            return realUnref();
          };
        }
      }
    }
    return timer;
  };
  let h: ReturnType<typeof makeHarness> | undefined;
  let cause: any;
  try {
    let requestedAt = 0;
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 140,
      sendInstruction: () => {
        recording = true;
        requestedAt = Date.now();
        return "inbox-keepalive";
      },
      readSession: () => ({ events: [] }),
    });
    h = makeHarness({
      hub,
      start: (norm: any) => {
        const result = new Promise<any>((resolve) => {
          norm.signal.addEventListener("abort", () => {
            resolve({ output: [{ type: "text", text: "保活探针的部分产出" }], stopReason: "aborted" });
          }, { once: true });
        });
        return { id: "child-keepalive-probe", result, dispose() {} };
      },
    });
    const tool: any = createDelegateTool(h.ctx, () => [], STALL_CFG());
    const p = tool.execute({ skill: "co-fixer", prompt: "保活探针", background: false }, makeExec());
    await waitUntil(() => h!.spawns.length === 1, 2000);
    const childId = childIdOf(h.spawns[0]);
    triggerS1(h.ctx, childId);
    let err: any;
    try {
      await p;
    } catch (e) {
      err = e;
    } finally {
      recording = false;
    }
    cause = err?.cause;
    check("交接等待确实发生（请求到 abort 至少跨越无响应窗口 140ms）", cause?.handoff?.requested === true && Date.now() - requestedAt >= 120,
      "elapsed=" + (Date.now() - requestedAt) + " handoff=" + JSON.stringify(cause?.handoff));
    check("接续完成：无响应确认 + 关闭 + 强制停止已落定",
      cause?.handoff?.delivered === true && cause?.handoff?.unresponsive === true && cause?.handoff?.basis === "unresponsive" && cause?.handoff?.closed === true,
      JSON.stringify(cause?.handoff));
  } finally {
    (globalThis as any).setTimeout = realSetTimeout;
  }
  check("交接轮询期间 src/delegate.ts 至少创建了 1 个 setTimeout（轮询 sleep）", captured.length >= 1, "count=" + captured.length);
  check("这些轮询定时器全部保持 ref（unref 调用次数为 0）",
    captured.length >= 1 && captured.every((c) => c.unrefCalls === 0),
    JSON.stringify(captured));

  // 1.5b 子进程真实退出码：唯一 ref 句柄就是交接轮询定时器；若它被 unref，node 以 exit 13 提前退出
  group("1.5b 缺陷2：子进程真实退出码验证（轮询期间进程不提前退出）");
  const selfPath = fileURLToPath(import.meta.url);
  const child = spawnSync(process.execPath, ["--no-warnings", selfPath], {
    env: { ...process.env, COHUB_HANDOFF_CHILD: "1" },
    encoding: "utf8",
    timeout: 15_000,
  });
  const out = String(child.stdout ?? "");
  const errOut = String(child.stderr ?? "");
  check("子进程正常退出（exit 0，非 13/超时）", child.status === 0 && child.signal === null,
    "status=" + String(child.status) + " signal=" + String(child.signal) + " stderr=" + errOut.slice(0, 300));
  check("子进程实际进入交接等待（stdout 含 CHILD_SENT）", out.includes("CHILD_SENT"));
  check("子进程跨过无响应窗口后完成交接（stdout 含 CHILD_OK，且 elapsed ≥ 140ms）",
    out.includes("CHILD_OK") && Number(/CHILD_ELAPSED=(\d+)/.exec(out)?.[1] ?? "0") >= 140,
    JSON.stringify(out.slice(0, 400)));
  check("子进程没有 top-level await 未落定告警（stderr 无 unsettled / 退出非 13）", !errOut.includes("unsettled") && child.status !== 13);
}

// ══ 第 2 批：致命档先交接再 abort / 无 hub 旧行为 / 什么算无响应 ═══════════════
{
  group("2.1 有 hub 致命档：先走交接（请求→送达→无响应判定→关闭）再 forwardAbort");
  const order: string[] = [];
  const sent: any[] = [];
  const closeInputs: any[] = [];
  let childSignal: any;
  const hub = createBackgroundHandoffHub({
    unresponsiveWindowMs: 120,
    sendInstruction: (input: any) => { order.push("request-sent"); sent.push(input); return "msg-2-1"; },
    readSession: () => ({ events: [] }),
    close: async (input: any) => { order.push("close-start"); closeInputs.push(input); await sleep(30); order.push("close-end"); },
  });
  const h = makeHarness({
    hub,
    start: (norm: any) => {
      childSignal = norm.signal;
      const result = new Promise<any>((resolve) => {
        norm.signal.addEventListener("abort", () => {
          order.push("abort");
          resolve({ output: [{ type: "text", text: "被交接停止前的部分产出" }], stopReason: "aborted" });
        }, { once: true });
      });
      return { id: "child-handoff-order", result, dispose() { order.push("dispose"); } };
    },
  });
  const tool: any = createDelegateTool(h.ctx, () => [], STALL_CFG());
  let err: any;
  const p = tool.execute({ skill: "co-fixer", prompt: "交接顺序", background: false }, makeExec()).catch((e: any) => { err = e; return undefined; });
  await waitUntil(() => h.spawns.length === 1, 2000);
  check("子代理已启动且尚未被中止", childSignal !== undefined && childSignal.aborted === false);
  triggerS1(h.ctx, "child-handoff-order");
  const reachedHandoff = await waitUntil(() => order.includes("request-sent"), 2000);
  check("致命档触发交接请求（【cohub 交接请求】下发）", reachedHandoff && sent.length === 1);
  const reachedClose = await waitUntil(() => order.includes("close-start"), 3000);
  check("关闭流程开始（交接轮询已等到无响应窗口走完）时子代理信号仍未中止",
    reachedClose && childSignal.aborted === false && !order.includes("abort"), "order=" + order.join(","));
  await p;
  check("最终仍抛出原始错误（不是成功正文）", err instanceof Error && typeof err.message === "string");
  const handoff = err?.cause?.handoff;
  check("cause.handoff：requested/delivered/unresponsive/closed 全 true，basis=unresponsive",
    handoff?.requested === true && handoff?.delivered === true && handoff?.unresponsive === true && handoff?.closed === true && handoff?.basis === "unresponsive",
    JSON.stringify(handoff));
  const iReq = order.indexOf("request-sent"), iCloseStart = order.indexOf("close-start"), iCloseEnd = order.indexOf("close-end"), iAbort = order.indexOf("abort");
  check("顺序：交接请求 → 关闭开始 → 关闭完成 → forwardAbort（子代理 signal.abort）",
    iReq >= 0 && iCloseStart > iReq && iCloseEnd > iCloseStart && iAbort > iCloseEnd,
    "order=" + order.join(","));
  check("转发 abort 仅一次（进入收尾后没有重复中止）", order.filter((x) => x === "abort").length === 1, "order=" + order.join(","));
  check("下发指令带 childSessionId=子运行 id、reason=stall、含五项交接格式",
    sent[0]?.childSessionId === "child-handoff-order" && sent[0]?.reason === "stall"
    && String(sent[0]?.text ?? "").includes("【cohub 交接请求】") && FIVE_HEADINGS.every((x) => String(sent[0]?.text ?? "").includes(x)),
    JSON.stringify({ childSessionId: sent[0]?.childSessionId, reason: sent[0]?.reason }));
  check("关闭端口收到 basis=unresponsive、waitMs、reason 含 stall 信号",
    closeInputs.length === 1 && closeInputs[0]?.basis === "unresponsive" && closeInputs[0]?.childSessionId === "child-handoff-order"
    && typeof closeInputs[0]?.waitMs === "number" && String(closeInputs[0]?.reason ?? "").includes("stall"),
    JSON.stringify(closeInputs[0]));
  const detailText = String(err?.cause?.timeoutDetail ?? "");
  check("cause.stall 记录致命档 S1；timeoutDetail 写交接已送达/无响应是/确认无响应",
    Array.isArray(err?.cause?.stall?.signals) && err.cause.stall.signals.some((x: any) => String(x).startsWith("S1"))
    && detailText.includes("投递已送达") && detailText.includes("无响应是") && detailText.includes("确认无响应"),
    detailText.slice(0, 400));
  check("terminalSummary 非空且 ≤1800 字节",
    typeof err?.cause?.terminalSummary === "string" && err.cause.terminalSummary.length > 0 && utf8Bytes(err.cause.terminalSummary) <= 1800,
    "bytes=" + utf8Bytes(err?.cause?.terminalSummary ?? ""));
}

{
  group("2.2 无 hub 致命档：保持旧行为，立即 forwardAbort，不发起交接");
  const order: string[] = [];
  let childSignal: any;
  const h = makeHarness({
    start: (norm: any) => {
      childSignal = norm.signal;
      const result = new Promise<any>((resolve) => {
        norm.signal.addEventListener("abort", () => {
          order.push("abort");
          resolve({ output: [{ type: "text", text: "无 hub 停止前的部分产出" }], stopReason: "aborted" });
        }, { once: true });
      });
      return { id: "child-nohub", result, dispose() {} };
    },
  });
  const tool: any = createDelegateTool(h.ctx, () => [], STALL_CFG());
  let err: any;
  const p = tool.execute({ skill: "co-fixer", prompt: "无 hub 交接", background: false }, makeExec()).catch((e: any) => { err = e; return undefined; });
  await waitUntil(() => h.spawns.length === 1, 2000);
  check("ctx 没有挂载交接 hub 服务（确为无 hub 路径）", h.ctx.get(COHUB_BACKGROUND_HANDOFF_SERVICE) === undefined && h.ctx[COHUB_BACKGROUND_HANDOFF_SERVICE] === undefined);
  const t0 = Date.now();
  triggerS1(h.ctx, "child-nohub");
  const aborted = await waitUntil(() => childSignal?.aborted === true, 2000);
  const abortDelay = Date.now() - t0;
  check("无 hub 时致命档立即 abort 子代理（<1000ms，无交接等待窗口）", aborted && abortDelay < 1000, "abortDelay=" + abortDelay);
  await p;
  check("最终抛出错误且 cause.handoff 缺省（交接未发起）", err instanceof Error && (err as any)?.cause?.handoff === undefined, JSON.stringify((err as any)?.cause?.handoff));
  check("cause.stall 含 S1；stopReason=aborted",
    err?.cause?.stopReason === "aborted" && (err?.cause?.stall?.signals ?? []).some((x: any) => String(x).startsWith("S1")),
    JSON.stringify({ sr: err?.cause?.stopReason, stall: err?.cause?.stall }));
  const noHubDetail = String(err?.cause?.timeoutDetail ?? "");
  check("timeoutDetail 写「交接未发起」且含【最后阶段】与【最后工具结果摘要】",
    noHubDetail.includes("交接未发起") && noHubDetail.includes("【最后阶段】") && noHubDetail.includes("【最后工具结果摘要】"),
    noHubDetail.slice(0, 300));
  check("terminalSummary 含最后阶段 停滞致命档[S1..] 且明示部分产出非最终结论",
    /最后阶段: 尝试 1 次 · 停滞致命档 ?\[S1:连续同类错误x3/.test(String(err?.cause?.terminalSummary ?? ""))
    && String(err?.cause?.terminalSummary ?? "").includes("部分产出，非最终结论")
    && String(err?.cause?.terminalSummary ?? "").includes("无 hub 停止前的部分产出"),
    String(err?.cause?.terminalSummary ?? "").slice(0, 400));
  check("abort 只发生一次", order.filter((x) => x === "abort").length === 1, order.join(","));
}

{
  group("2.3 什么算无响应：投递失败 / 查询失败 / 无权限无通道 / 无 childId 都不是无响应证据");
  // 2.3a 投递失败（sendInstruction 抛错）
  {
    let now = 1_000_000;
    const sendCalls: any[] = [];
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 10_000,
      now: () => now,
      sendInstruction: (input: any) => { sendCalls.push(input); throw new Error("send failed: mailbox closed"); },
      readSession: () => ({ events: [] }),
    });
    const r = await hub.requestHandoff({ taskId: "t-deliv", ownerSessionId: "owner-1", childSessionId: "child-deliv", runId: "run-deliv", reason: "stall", readScene: true });
    check("投递失败：ok=false、delivery.status=failed、sendInstruction 被调用过 1 次",
      r.ok === false && r.record?.delivery?.status === "failed" && sendCalls.length === 1,
      JSON.stringify({ ok: r.ok, delivery: r.record?.delivery }));
    check("投递失败：不设 deadlineAt（不启动无响应计时）", r.record?.deadlineAt === undefined, String(r.record?.deadlineAt));
    now += 10_000_000;
    check("投递失败：远超窗口后 isUnresponsive=false", hub.isUnresponsive(r.handoffId) === false);
    check("投递失败：tick 不判定无响应（返回空）", hub.tick().length === 0);
    const plainClose = await hub.closeHandoff(r.handoffId);
    check("投递失败：无 force 关闭被拒（not-unresponsive）", plainClose.ok === false && plainClose.reason === "not-unresponsive",
      JSON.stringify({ ok: plainClose.ok, reason: plainClose.reason }));
    const forced = await hub.closeHandoff(r.handoffId, { force: true });
    check("投递失败：force 关闭成功且 basis=forced（不是 unresponsive）", forced.ok === true && forced.basis === "forced",
      JSON.stringify({ ok: forced.ok, basis: forced.basis }));
  }
  // 2.3b 投递「送达不明」也不算无响应
  {
    let now = 2_000_000;
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 10_000, now: () => now,
      sendInstruction: () => { throw new Error("等待超时：送达不明"); },
      readSession: () => ({ events: [] }),
    });
    const r = await hub.requestHandoff({ taskId: "t-unknown", ownerSessionId: "owner-1", childSessionId: "child-unknown", runId: "run-unknown", reason: "stall", readScene: true });
    check("送达不明：ok=false、delivery.status=unknown、不设 deadlineAt",
      r.ok === false && r.record?.delivery?.status === "unknown" && r.record?.deadlineAt === undefined,
      JSON.stringify(r.record?.delivery));
    now += 10_000_000;
    check("送达不明：到期后 isUnresponsive=false 且 tick 空", hub.isUnresponsive(r.handoffId) === false && hub.tick().length === 0);
    const plainClose = await hub.closeHandoff(r.handoffId);
    check("送达不明：无 force 关闭被拒（not-unresponsive）→ 不等于确认无响应", plainClose.ok === false && plainClose.reason === "not-unresponsive");
  }
  // 2.3c 查询失败（readSession 抛错）
  {
    let now = 3_000_000;
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 10_000, now: () => now,
      sendInstruction: () => "m-q",
      readSession: () => { throw new Error("session store offline"); },
    });
    const r = await hub.requestHandoff({ taskId: "t-readfail", ownerSessionId: "owner-1", childSessionId: "child-readfail", runId: "run-readfail", reason: "stall", readScene: true });
    check("查询失败：投递成功且现场 readStatus=failed（不是 ok）",
      r.ok === true && r.record?.delivery?.status === "delivered" && r.record?.scene?.readStatus === "failed",
      JSON.stringify({ ok: r.ok, delivery: r.record?.delivery?.status, readStatus: r.record?.scene?.readStatus, readError: r.record?.scene?.readError }));
    now += 10_000_000;
    check("查询失败：窗口到期后 isUnresponsive=false（无观察通道，查询失败≠无响应）", hub.isUnresponsive(r.handoffId) === false);
    check("查询失败：tick 不判定无响应", hub.tick().length === 0);
    const plainClose = await hub.closeHandoff(r.handoffId);
    check("查询失败：无 force 关闭被拒（not-unresponsive）", plainClose.ok === false && plainClose.reason === "not-unresponsive");
    const forced = await hub.closeHandoff(r.handoffId, { force: true });
    check("查询失败：force 关闭成功且 basis=forced", forced.ok === true && forced.basis === "forced");
  }
  // 2.3d 无读取权限 / 无读取通道
  {
    let now = 4_000_000;
    const hubNoPort = createBackgroundHandoffHub({ unresponsiveWindowMs: 10_000, now: () => now, sendInstruction: () => "m-noperm" });
    const r1 = await hubNoPort.requestHandoff({ taskId: "t-noperm", ownerSessionId: "owner-1", childSessionId: "child-noperm", runId: "run-noperm", reason: "stall", readScene: true });
    check("无读取通道：投递成功但 scene.readStatus=unavailable",
      r1.ok === true && r1.record?.scene?.readStatus === "unavailable",
      JSON.stringify({ ok: r1.ok, readStatus: r1.record?.scene?.readStatus, readError: r1.record?.scene?.readError }));
    now += 10_000_000;
    check("无读取通道：isUnresponsive=false 且 tick 空", hubNoPort.isUnresponsive(r1.handoffId) === false && hubNoPort.tick().length === 0);
    const plain1 = await hubNoPort.closeHandoff(r1.handoffId);
    check("无读取通道：无 force 关闭被拒（not-unresponsive）", plain1.ok === false && plain1.reason === "not-unresponsive");
    const forced1 = await hubNoPort.closeHandoff(r1.handoffId, { force: true });
    check("无读取通道：force 关闭 basis=forced", forced1.ok === true && forced1.basis === "forced");

    let now2 = 4_500_000;
    const hubDenied = createBackgroundHandoffHub({
      unresponsiveWindowMs: 10_000, now: () => now2,
      sendInstruction: () => "m-denied",
      readSession: () => { throw new Error("permission denied: 无权限读取子会话"); },
    });
    const r2 = await hubDenied.requestHandoff({ taskId: "t-denied", ownerSessionId: "owner-1", childSessionId: "child-denied", runId: "run-denied", reason: "stall", readScene: true });
    check("无权限（readSession 拒绝）：readStatus=failed 且带原因",
      r2.ok === true && r2.record?.scene?.readStatus === "failed" && typeof r2.record?.scene?.readError === "string",
      JSON.stringify({ readStatus: r2.record?.scene?.readStatus, readError: r2.record?.scene?.readError }));
    now2 += 10_000_000;
    const deniedPlain = await hubDenied.closeHandoff(r2.handoffId);
    check("无权限：到期后 isUnresponsive=false、tick 空、无 force 关闭被拒",
      hubDenied.isUnresponsive(r2.handoffId) === false && hubDenied.tick().length === 0 && deniedPlain.ok === false && deniedPlain.reason === "not-unresponsive",
      JSON.stringify({ unresponsive: hubDenied.isUnresponsive(r2.handoffId), close: deniedPlain.reason }));
  }
  // 2.3e 无 childId
  {
    let now = 5_000_000;
    let sendCalls = 0;
    const hub = createBackgroundHandoffHub({ unresponsiveWindowMs: 10_000, now: () => now, sendInstruction: () => { sendCalls += 1; return "m-noid"; } });
    const r = await hub.requestHandoff({ taskId: "t-noid", ownerSessionId: "owner-1", childSessionId: "", runId: "", reason: "stall", readScene: true });
    check("无 childId：ok=false、delivery.status=not-attempted、不下发指令、提示缺少 childSessionId",
      r.ok === false && r.record?.delivery?.status === "not-attempted" && sendCalls === 0
      && String(r.error ?? r.record?.delivery?.error ?? "").includes("缺少 childSessionId"),
      JSON.stringify({ ok: r.ok, delivery: r.record?.delivery, error: r.error }));
    check("无 childId：不设 deadlineAt", r.record?.deadlineAt === undefined);
    now += 10_000_000;
    check("无 childId：到期后 isUnresponsive=false 且 tick 空", hub.isUnresponsive(r.handoffId) === false && hub.tick().length === 0);
    const plainClose = await hub.closeHandoff(r.handoffId);
    check("无 childId：无 force 关闭被拒（not-unresponsive）", plainClose.ok === false && plainClose.reason === "not-unresponsive");
    const forced = await hub.closeHandoff(r.handoffId, { force: true });
    check("无 childId：force 关闭 basis=forced", forced.ok === true && forced.basis === "forced");
  }
  // 正向对照：投递成功 + 可观察现场（readStatus=ok）+ 到期未回报 → 才判无响应
  {
    let now = 6_000_000;
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 10_000, now: () => now,
      sendInstruction: () => "m-pos",
      readSession: () => ({ events: [
        { type: "tool/call", seq: 1, data: { callId: "c-pos", name: "bash", arguments: "{\"command\":\"echo hi\"}" } },
        { type: "tool/result", seq: 2, data: { message: { toolCallId: "c-pos", isError: false, content: [{ type: "text", text: "hi" }] } } },
      ] }),
    });
    const r = await hub.requestHandoff({ taskId: "t-pos", ownerSessionId: "owner-1", childSessionId: "child-pos", runId: "run-pos", reason: "stall", readScene: true });
    check("对照：投递成功 + 现场 readStatus=ok → 设 deadlineAt=now+窗口",
      r.ok === true && r.record?.scene?.readStatus === "ok" && r.record?.deadlineAt === now + 10_000,
      JSON.stringify({ readStatus: r.record?.scene?.readStatus, deadlineAt: r.record?.deadlineAt }));
    check("对照：到期前不判无响应", hub.isUnresponsive(r.handoffId) === false);
    now += 10_001;
    check("对照：到期后 isUnresponsive=true（这才是无响应证据）", hub.isUnresponsive(r.handoffId) === true);
    const ticked = hub.tick();
    check("对照：tick 推进并返回该记录", ticked.length === 1 && ticked[0]?.handoffId === r.handoffId, String(ticked.length));
    const closed = await hub.closeHandoff(r.handoffId);
    check("对照：无 force 关闭成功且 basis=unresponsive", closed.ok === true && closed.basis === "unresponsive",
      JSON.stringify({ ok: closed.ok, basis: closed.basis, reason: closed.reason }));
  }
}

{
  group("2.4 致命档遇投递失败：delegate 不判无响应（forced 关闭）后再 abort");
  const order: string[] = [];
  const closePorts: any[] = [];
  let childSignal: any;
  const hub = createBackgroundHandoffHub({
    unresponsiveWindowMs: 120,
    sendInstruction: () => { order.push("send"); throw new Error("mailbox closed（投递失败）"); },
    readSession: () => ({ events: [] }),
    close: async (input: any) => { order.push("close-start"); closePorts.push(input); await sleep(20); order.push("close-end"); },
  });
  const h = makeHarness({
    hub,
    start: (norm: any) => {
      childSignal = norm.signal;
      const result = new Promise<any>((resolve) => {
        norm.signal.addEventListener("abort", () => {
          order.push("abort");
          resolve({ output: [{ type: "text", text: "投递失败下的部分产出" }], stopReason: "aborted" });
        }, { once: true });
      });
      return { id: "child-delivery-fail", result, dispose() {} };
    },
  });
  const tool: any = createDelegateTool(h.ctx, () => [], STALL_CFG());
  let err: any;
  const p = tool.execute({ skill: "co-fixer", prompt: "投递失败", background: false }, makeExec()).catch((e: any) => { err = e; return undefined; });
  await waitUntil(() => h.spawns.length === 1, 2000);
  triggerS1(h.ctx, "child-delivery-fail");
  await p;
  check("投递失败：最终仍抛出错误（不是成功正文）", err instanceof Error);
  const handoff = err?.cause?.handoff;
  check("投递失败：cause.handoff delivered=false、unresponsive=false、basis=forced、closed=true、requested=true",
    handoff?.requested === true && handoff?.delivered === false && handoff?.unresponsive === false
    && handoff?.basis === "forced" && handoff?.closed === true && typeof handoff?.handoffId === "string",
    JSON.stringify(handoff));
  check("投递失败：未判无响应 → 关闭端口收到 basis=forced，且 close-end 先于 abort",
    closePorts.length === 1 && closePorts[0]?.basis === "forced"
    && order.indexOf("close-end") >= 0 && order.indexOf("abort") > order.indexOf("close-end"),
    "order=" + order.join(",") + " basis=" + String(closePorts[0]?.basis));
  const failDetail = String(err?.cause?.timeoutDetail ?? "");
  check("投递失败：timeoutDetail 写投递未送达/无响应否/强制停止",
    failDetail.includes("投递未送达") && failDetail.includes("无响应否") && failDetail.includes("强制停止"),
    failDetail.slice(0, 400));
  check("投递失败：子代理 signal 最终被 abort", childSignal?.aborted === true);
}

{
  group("2.5 M2：在途工具不判无响应并顺延 deadline；轮询重读新 deadline，close 时 force 符合表达式");
  const sent: any[] = [];
  const closePorts: any[] = [];
  let childSignal: any;
  const windowMs = 180;
  const hub = createBackgroundHandoffHub({
    unresponsiveWindowMs: windowMs,
    sendInstruction: (input: any) => { sent.push(input); return "msg-m2-inflight"; },
    readSession: () => ({ events: [] }),
    close: async (input: any) => { closePorts.push(input); await sleep(10); },
  });
  const h = makeHarness({
    hub,
    start: (norm: any) => {
      childSignal = norm.signal;
      const result = new Promise<any>((resolve) => {
        norm.signal.addEventListener("abort", () => {
          resolve({ output: [{ type: "text", text: "M2 在途工具下的部分产出" }], stopReason: "aborted" });
        }, { once: true });
      });
      return { id: "child-m2-inflight", result, dispose() {} };
    },
  });
  const tool: any = createDelegateTool(h.ctx, () => [], STALL_CFG());
  let err: any;
  const p = tool.execute({ skill: "co-fixer", prompt: "在途工具顺延", background: false }, makeExec()).catch((e: any) => { err = e; return undefined; });
  await waitUntil(() => h.spawns.length === 1, 2000);
  const childId = childIdOf(h.spawns[0]);
  // 长工具：只有 tool/call，没有 tool/result → 观察缓存里该工具 status=running
  h.ctx._emit(childId, { type: "tool/call", data: { name: "bash", callId: "call-m2-long", arguments: JSON.stringify({ command: "bun run build" }) } });
  triggerS1(h.ctx, childId);
  const gotSent = await waitUntil(() => sent.length === 1 && typeof sent[0]?.handoffId === "string", 2000);
  const handoffId = String(sent[0]?.handoffId ?? "");
  check("M2：致命档已发起交接并送达（拿到 handoffId）", gotSent && handoffId.length > 0, JSON.stringify(sent[0]));
  const rec0 = hub.getRecord(handoffId);
  const originalDeadline = typeof rec0?.deadlineAt === "number" ? rec0.deadlineAt : 0;
  check("M2：发起时现场含 running 工具（hasInFlightWork=true），deadlineAt=送达时刻+窗口",
    rec0?.delivery?.status === "delivered" && originalDeadline > 0 && originalDeadline === (rec0?.deliveredAt ?? -1) + windowMs
    && hub.hasInFlightWork(handoffId) === true,
    JSON.stringify({ deadlineAt: originalDeadline, deliveredAt: rec0?.deliveredAt, deliveryAt: rec0?.delivery?.at, inFlight: hub.hasInFlightWork(handoffId) }));
  // 等原定窗口过去：轮询此刻读到原 deadline，isUnresponsive 因工具在途应顺延并返回 false
  const extended = await waitUntil(() => {
    const r = hub.getRecord(handoffId);
    return typeof r?.deadlineAt === "number" && (r.deadlineAt as number) > originalDeadline;
  }, 2000);
  const rec1 = hub.getRecord(handoffId);
  const extendedDeadline = typeof rec1?.deadlineAt === "number" ? rec1.deadlineAt : 0;
  check("M2：原窗口到期时工具仍在途 → 子代理未被 abort、close 端口未被调用、交接仍 reporting",
    extended && err === undefined && childSignal?.aborted === false && closePorts.length === 0 && rec1?.phase === "reporting" && hub.hasInFlightWork(handoffId) === true,
    "aborted=" + String(childSignal?.aborted) + " closeCalls=" + closePorts.length + " phase=" + String(rec1?.phase) + " err=" + String(err?.message ?? ""));
  check("M2：在途工具让 isUnresponsive 返回 false 并把 deadlineAt 顺延到 now+窗口（> 原 deadline），未标无响应、无进展计数",
    extendedDeadline > originalDeadline && rec1?.unresponsive !== true && rec1?.progressCount === rec0?.progressCount && Date.now() - originalDeadline < windowMs + 400,
    JSON.stringify({ originalDeadline, extendedDeadline, unresponsive: rec1?.unresponsive, progressBefore: rec0?.progressCount, progressAfter: rec1?.progressCount, now: Date.now() }));
  // 工具完成：结果事件喂给观察器 → 在途清零，同时 recordProgress 再次刷新 deadline
  const resultAt = Date.now();
  h.ctx._emit(childId, { type: "tool/result", data: { message: { toolCallId: "call-m2-long", isError: false, content: [{ type: "text", text: "build ok" }] } } });
  const rec2 = hub.getRecord(handoffId);
  const refreshedDeadline = typeof rec2?.deadlineAt === "number" ? rec2.deadlineAt : 0;
  check("M2：工具结果到达后在途工作清零，deadline 刷新为结果时刻+窗口（不早于顺延后的 deadline），进展 +1",
    hub.hasInFlightWork(handoffId) === false && refreshedDeadline >= extendedDeadline && Math.abs(refreshedDeadline - (resultAt + windowMs)) <= 80
    && (rec2?.progressCount ?? 0) === (rec1?.progressCount ?? 0) + 1,
    JSON.stringify({ inFlight: hub.hasInFlightWork(handoffId), extendedDeadline, refreshedDeadline, expect: resultAt + windowMs, progress: rec2?.progressCount }));
  const reachedClose = await waitUntil(() => closePorts.length === 1, 2500);
  check("M2：轮询持续重读新 deadline，等顺延后的窗口到期才进入 close（close 端口 1 次，basis=unresponsive）",
    reachedClose && closePorts.length === 1 && closePorts[0]?.basis === "unresponsive",
    "closeCalls=" + closePorts.length + " basis=" + String(closePorts[0]?.basis));
  await p;
  const handoff = err?.cause?.handoff;
  check("M2：最终仍抛出原始错误；cause.handoff requested/delivered/unresponsive/closed 全 true，basis=unresponsive（force=false）",
    err instanceof Error && handoff?.requested === true && handoff?.delivered === true && handoff?.unresponsive === true && handoff?.closed === true && handoff?.basis === "unresponsive",
    JSON.stringify({ requested: handoff?.requested, delivered: handoff?.delivered, unresponsive: handoff?.unresponsive, closed: handoff?.closed, basis: handoff?.basis }));
  // err.cause.handoff 是 compact 版（不带 record）；证据与记录字段从 hub 取
  const m2Record = hub.getRecord(handoffId);
  const m2Note = String(m2Record?.evidence?.note ?? "");
  check("M2：close 端口收到 basis=unresponsive；证据写窗口到期与缺回复，不是强制停止/已完成交接",
    closePorts.length === 1 && closePorts[0]?.basis === "unresponsive" && m2Record?.closedBy === "unresponsive" && m2Note.includes("无响应窗口") && m2Note.includes("缺回复=是") && !m2Note.includes("非无响应判定") && !m2Note.includes("强制停止"),
    JSON.stringify({ closeBasis: closePorts[0]?.basis, closedBy: m2Record?.closedBy, note: m2Note }));
  const m2Detail = String(err?.cause?.timeoutDetail ?? "");
  check("M2：timeoutDetail 写投递已送达/无响应是/关闭（确认无响应）",
    m2Detail.includes("投递已送达") && m2Detail.includes("无响应是") && m2Detail.includes("关闭（确认无响应）") && m2Detail.includes("交接 " + handoffId + "："),
    m2Detail.slice(-400));
  check("M2：子代理 signal 最终被 abort", childSignal?.aborted === true);
}

{
  group("2.5b M2：在途工具一直不结束 → hardCap 到期改走挂起（不 abort / 不 dispose / 绝不强停）");
  const suspendCalls: any[] = [];
  const closePorts: any[] = [];
  let sentAt = 0;
  let childSignal: any;
  let disposeCalls = 0;
  const windowMs = 120;
  const hub = createBackgroundHandoffHub({
    unresponsiveWindowMs: windowMs,
    verdictBudgetMs: 60_000,
    sendInstruction: () => { sentAt = Date.now(); return "msg-m2-stuck"; },
    readSession: () => ({ events: [] }),
    suspend: (input: any) => { suspendCalls.push(input); },
    close: async (input: any) => { closePorts.push(input); await sleep(5); },
  });
  const h = makeHarness({
    hub,
    start: (norm: any) => {
      childSignal = norm.signal;
      const result = new Promise<any>((resolve) => {
        norm.signal.addEventListener("abort", () => {
          resolve({ output: [{ type: "text", text: "在途永不结束时的部分产出" }], stopReason: "aborted" });
        }, { once: true });
      });
      return { id: "child-m2-stuck", result, dispose() { disposeCalls += 1; } };
    },
  });
  const tool: any = createDelegateTool(h.ctx, () => [], STALL_CFG());
  let err: any;
  const p = tool.execute({ skill: "co-fixer", prompt: "在途永不结束", background: false }, makeExec()).catch((e: any) => { err = e; return undefined; });
  await waitUntil(() => h.spawns.length === 1, 2000);
  h.ctx._emit("child-m2-stuck", { type: "tool/call", data: { name: "bash", callId: "call-m2-stuck", arguments: JSON.stringify({ command: "bun run build" }) } });
  triggerS1(h.ctx, "child-m2-stuck");
  await p;
  const elapsed = Date.now() - sentAt;
  const handoff = err?.cause?.handoff;
  const stuckId = String(handoff?.handoffId ?? "");
  const rec = stuckId.length > 0 ? hub.getRecord(stuckId) : undefined;
  check("M2b：轮询一直等到 hardCap（窗口+5s）才放手，期间工具一直在途",
    err instanceof Error && sentAt > 0 && elapsed >= windowMs + 4900 && stuckId.length > 0 && hub.hasInFlightWork(stuckId) === true,
    "elapsed=" + elapsed + " inFlight=" + String(hub.hasInFlightWork(stuckId)) + " handoffId=" + stuckId);
  check("M2b：hardCap 到点仍有在途工具 → 走挂起而非强停：cause.handoff.suspended=true、closed=false、unresponsive=false、无 basis",
    err instanceof Error && handoff?.requested === true && handoff?.delivered === true && handoff?.suspended === true
    && handoff?.unresponsive === false && handoff?.closed === false && handoff?.basis === undefined,
    JSON.stringify(handoff));
  check("M2b：suspend 端口恰一次（带 handoffId/childSessionId），close 端口零调用（绝不强停），记录 phase=suspended 保留现场",
    suspendCalls.length === 1 && suspendCalls[0]?.handoffId === stuckId && suspendCalls[0]?.childSessionId === "child-m2-stuck"
    && closePorts.length === 0 && rec?.phase === "suspended" && rec?.closedBy === undefined && rec?.unresponsive !== true
    && typeof rec?.partialSummary === "string",
    JSON.stringify({ suspendCalls: suspendCalls.length, closeCalls: closePorts.length, phase: rec?.phase, closedBy: rec?.closedBy, child: suspendCalls[0]?.childSessionId, partial: typeof rec?.partialSummary }));
  check("M2b：终态摘要走「已挂起待裁决」头（有界现场），不是「已最终停止」",
    String(err?.cause?.terminalSummary ?? "").startsWith("【cohub 交接摘要 · 已挂起待裁决】"),
    String(err?.cause?.terminalSummary ?? "").slice(0, 80));
  const m2bDetail = String(err?.cause?.timeoutDetail ?? "");
  check("M2b：timeoutDetail 写投递已送达/无响应否/已挂起待主代理裁决（保留现场，不直接强停），不写关闭/强制停止",
    m2bDetail.includes("投递已送达") && m2bDetail.includes("无响应否") && m2bDetail.includes("已挂起待主代理裁决（保留现场，不直接强停）")
    && !m2bDetail.includes("关闭（强制停止）") && !m2bDetail.includes("关闭（确认无响应）"),
    m2bDetail.slice(-400));
  check("M2b：子代理 signal 未被 abort、run 未被 dispose（挂起期间保留以便续接）",
    childSignal?.aborted === false && disposeCalls === 0, JSON.stringify({ aborted: childSignal?.aborted, disposeCalls }));
}

{
  group("2.6 S1：完整五项交接 → basis=completed 关闭（非强制、非无响应），三态文案齐备");
  const sent: any[] = [];
  const closePorts: any[] = [];
  let childSignal: any;
  let deliveredAt = 0;
  const windowMs = 900;
  const hub = createBackgroundHandoffHub({
    unresponsiveWindowMs: windowMs,
    sendInstruction: (input: any) => { sent.push(input); deliveredAt = Date.now(); return "msg-s1-complete"; },
    readSession: () => ({ events: [] }),
    close: async (input: any) => { closePorts.push(input); await sleep(10); },
  });
  const h = makeHarness({
    hub,
    start: (norm: any) => {
      childSignal = norm.signal;
      const result = new Promise<any>((resolve) => {
        norm.signal.addEventListener("abort", () => {
          resolve({ output: [{ type: "text", text: "完整交接后的部分产出" }], stopReason: "aborted" });
        }, { once: true });
      });
      return { id: "child-s1-complete", result, dispose() {} };
    },
  });
  const tool: any = createDelegateTool(h.ctx, () => [], STALL_CFG());
  let err: any;
  const p = tool.execute({ skill: "co-fixer", prompt: "完整交接关闭", background: false }, makeExec()).catch((e: any) => { err = e; return undefined; });
  await waitUntil(() => h.spawns.length === 1, 2000);
  triggerS1(h.ctx, "child-s1-complete");
  const gotSent = await waitUntil(() => sent.length === 1 && typeof sent[0]?.handoffId === "string", 2000);
  const handoffId = String(sent[0]?.handoffId ?? "");
  const rec0 = hub.getRecord(handoffId);
  check("S1：交接已发起并送达，无响应窗口尚未到期",
    gotSent && rec0?.delivery?.status === "delivered" && typeof rec0?.deadlineAt === "number" && (rec0.deadlineAt as number) > Date.now(),
    JSON.stringify({ handoffId, deliveredAt, deadlineAt: rec0?.deadlineAt, now: Date.now() }));
  const reply = [
    "【cohub 交接回复】交接号：" + handoffId,
    "1. 已完成工作：S1-COMPLETE-MARKER 已完成实现",
    "2. 当前步骤：收尾",
    "3. 剩余事项：无",
    "4. 文件与命令现场：src/delegate.ts 已修改",
    "5. 后续建议：等待主代理裁决",
  ].join("\n");
  h.ctx._emit("child-s1-complete", { type: "assistant/message", data: { message: { content: [{ type: "text", text: reply }] } } });
  const recAfterReply = hub.getRecord(handoffId);
  check("S1：公开回复经观察器解析为完整五项交接（report.complete=true、source=session-event、reportMissing=false）",
    recAfterReply?.report?.complete === true && recAfterReply?.report?.source === "session-event" && recAfterReply?.reportMissing === false,
    JSON.stringify({ complete: recAfterReply?.report?.complete, source: recAfterReply?.report?.source, reportMissing: recAfterReply?.reportMissing }));
  const reachedClose = await waitUntil(() => closePorts.length === 1, 2000);
  check("S1：完整回复后轮询提前结束，close 端口收到 basis=completed、reportMissing=false",
    reachedClose && closePorts[0]?.basis === "completed" && closePorts[0]?.reportMissing === false,
    "closeCalls=" + closePorts.length + " basis=" + String(closePorts[0]?.basis) + " reportMissing=" + String(closePorts[0]?.reportMissing));
  await p;
  const handoff = err?.cause?.handoff;
  check("S1：最终仍抛出原始错误；cause.handoff requested/delivered/closed=true、unresponsive=false、basis=completed",
    err instanceof Error && handoff?.requested === true && handoff?.delivered === true && handoff?.unresponsive === false && handoff?.closed === true
    && handoff?.basis === "completed" && handoff?.handoffId === handoffId,
    JSON.stringify({ requested: handoff?.requested, delivered: handoff?.delivered, unresponsive: handoff?.unresponsive, closed: handoff?.closed, basis: handoff?.basis, closeError: handoff?.closeError }));
  // err.cause.handoff 是 compact 版（不带 record）；最终记录从 hub 取
  const finalRec = hub.getRecord(handoffId);
  const note = String(finalRec?.evidence?.note ?? "");
  check("S1：记录以 closedBy=completed 关闭，evidence 注明非强制、非无响应判定、缺回复=否",
    finalRec?.phase === "closed" && finalRec?.closedBy === "completed" && note.includes("已收到完整五项交接") && note.includes("非强制停止")
    && note.includes("非无响应判定") && note.includes("缺回复=否") && !note.includes("主代理明确裁决最终停止"),
    JSON.stringify({ phase: finalRec?.phase, closedBy: finalRec?.closedBy, note }));
  const checkedAt = typeof finalRec?.evidence?.checkedAt === "number" ? finalRec.evidence.checkedAt : 0;
  const finalClosedAt = typeof finalRec?.closedAt === "number" ? finalRec.closedAt : 0;
  check("S1：close 发生在无响应窗口到期之前（completed 不是到期判出来的）",
    deliveredAt > 0 && checkedAt > 0 && checkedAt - deliveredAt < windowMs && finalClosedAt > 0 && finalClosedAt - deliveredAt < windowMs,
    JSON.stringify({ deliveredAt, checkedAt, closedAt: finalClosedAt, windowMs }));
  const s1Detail = String(err?.cause?.timeoutDetail ?? "");
  check("S1：timeoutDetail 写投递已送达/无响应否/关闭（已完成交接），不含强制停止或确认无响应",
    s1Detail.includes("投递已送达") && s1Detail.includes("无响应否") && s1Detail.includes("关闭（已完成交接）")
    && !s1Detail.includes("强制停止") && !s1Detail.includes("确认无响应") && !s1Detail.includes("关闭未确认"),
    s1Detail.slice(-400));
  const s1Summary = String(err?.cause?.terminalSummary ?? "");
  check("S1：终态摘要为已最终停止，带交接号且 ≤1800 字节",
    s1Summary.startsWith("【cohub 交接摘要 · 已最终停止】") && s1Summary.includes("交接号 " + handoffId) && utf8Bytes(s1Summary) <= TERMINAL_HANDOFF_SUMMARY_BYTES,
    s1Summary.slice(0, 200));
  check("S1：子代理 signal 最终被 abort", childSignal?.aborted === true);

  // delegate.ts:2609 三态文案（buildDelegateTimeoutDetail 纯函数）：unresponsive / completed / forced 各一例
  const threeStates: Array<{ basis: "unresponsive" | "completed" | "forced"; unresponsive: boolean; label: string }> = [
    { basis: "unresponsive", unresponsive: true, label: "关闭（确认无响应）" },
    { basis: "completed", unresponsive: false, label: "关闭（已完成交接）" },
    { basis: "forced", unresponsive: false, label: "关闭（强制停止）" },
  ];
  for (const state of threeStates) {
    const d = buildDelegateTimeoutDetail({
      base: "ERR-S1",
      attempts: 1,
      stopReason: "timeout",
      stall: null,
      handoff: { requested: true, delivered: true, unresponsive: state.unresponsive, closed: true, basis: state.basis, handoffId: "hof:s1-three-state" },
    });
    const expected = "交接 hof:s1-three-state：投递已送达，无响应" + (state.unresponsive ? "是" : "否") + "，" + state.label;
    check("S1 三态文案 " + state.basis + " → " + expected, d.includes(expected), d.slice(-400));
  }
}

// ════════════════════════════════════════════════════════════════════════════
// 第 3 批：后台超时终态（timeout 三态同语义 / detail / 终态摘要 ≤1.8KB / 只在超时路径加 result）
//         与迟到 resolve / reject / 空输出 / 永不结算的隔离
// ════════════════════════════════════════════════════════════════════════════

const HANDOFF_REPLY_TEXT = [
  "【cohub 交接回复】交接号：hof:late-reply",
  "1. 已完成工作：HANDOFF-REPLY-MARKER 五项回复（子代理自报）",
  "2. 当前步骤：收尾中",
  "3. 剩余事项：无",
  "4. 文件与命令现场：src/delegate.ts 已修改",
  "5. 后续建议：等待主代理裁决",
].join("\n");

function makeFastHub(options: { windowMs?: number; sendInstruction?: any; readSession?: any } = {}) {
  return createBackgroundHandoffHub({
    unresponsiveWindowMs: options.windowMs ?? 150,
    sendInstruction: options.sendInstruction ?? (() => "msg-late-1"),
    readSession: options.readSession ?? (() => ({ events: [] })),
  });
}

function deferred() {
  let resolveFn: (v: any) => void = () => {};
  let rejectFn: (e: any) => void = () => {};
  const promise = new Promise<any>((res, rej) => { resolveFn = res; rejectFn = rej; });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function withTimeout(promise: Promise<any>, ms: number, sentinel: any): Promise<any> {
  return Promise.race([promise, sleep(ms).then(() => sentinel)]);
}

{
  group("3.1 后台 delegate 致命档：state/outcome/stopReason 全 timeout，detail 带最后阶段/最后工具结果，result ≤1.8KB");
  const hub = createBackgroundHandoffHub({
    unresponsiveWindowMs: 120,
    sendInstruction: () => "msg-bg-stall",
    readSession: () => ({ events: [] }),
  });
  const jobs = makeJobsStub();
  const bg = makeBgTasksStub();
  let childSignal: any;
  const h = makeHarness({
    hub,
    jobs: jobs.service,
    start: (norm: any) => {
      childSignal = norm.signal;
      const result = new Promise<any>((resolve) => {
        norm.signal.addEventListener("abort", () => {
          resolve({ output: [{ type: "text", text: "后台部分产出：已完成 2/3 文件修改，未跑测试" }], stopReason: "aborted" });
        }, { once: true });
      });
      return { id: "child-bg-stall", result, dispose() {} };
    },
  });
  const tool: any = createDelegateTool(h.ctx, () => [], { ...STALL_CFG(), backgroundTasks: bg.service });
  const submitText: any = await tool.execute({ skill: "co-fixer", prompt: "后台交接超时", background: true }, makeExec());
  check("后台提交成功：返回含 jobId 的提交回执，jobs.start 被调用一次",
    typeof submitText === "string" && submitText.includes("job-1") && jobs.started.length === 1,
    String(submitText).slice(0, 200));
  await waitUntil(() => h.spawns.length === 1, 2000);
  triggerS1(h.ctx, "child-bg-stall");
  const settled: any = await withTimeout(jobs.started[0].done, 5000, "TIMEOUT");
  check("后台超时：done 结算为 {status:'timeout'}（不是 completed）",
    settled !== "TIMEOUT" && settled?.status === "timeout", JSON.stringify(settled).slice(0, 300));
  const detail = String(settled?.detail ?? "");
  check("后台超时：detail 含【最后阶段】且写明停滞致命档 S1",
    detail.includes("【最后阶段】") && /停滞致命档 ?\[S1:连续同类错误x3/.test(detail), detail.slice(0, 600));
  check("后台超时：detail 含【最后工具结果摘要】与真实最后工具结果 bash[failed, exit=2]",
    detail.includes("【最后工具结果摘要】bash[failed, exit=2]"), detail.slice(0, 900));
  check("后台超时：detail 明示「部分产出，非最终结论」",
    detail.includes("【说明】以上为部分产出，非最终结论（不得当作任务成功产出）。"), detail.slice(-200));
  check("后台超时：detail 写入交接投递已送达 / 无响应是 / 关闭（确认无响应）",
    detail.includes("投递已送达") && detail.includes("无响应是") && detail.includes("关闭（确认无响应）"), detail.slice(0, 500));
  const result = String(settled?.result ?? "");
  check("后台超时：result 字段存在且是交接终态摘要（【cohub 交接摘要 · 已最终停止】）",
    typeof settled?.result === "string" && result.startsWith("【cohub 交接摘要 · 已最终停止】"), result.slice(0, 160));
  check("后台超时：result ≤1.8KB（UTF-8 字节）", utf8Bytes(result) <= TERMINAL_HANDOFF_SUMMARY_BYTES, String(utf8Bytes(result)));
  check("后台超时：result 是精简终态摘要——只留交接五项 + 缺项标注 + 关键证据，不带现场工具列表/文件/命令/正文",
    ["交接·已完成工作", "交接·当前步骤", "交接·剩余事项", "交接·文件与命令现场", "交接·后续建议"].every((label) => result.includes(label + ": "))
    && result.includes("交接·缺项: ") && result.includes("证据: ")
    && result.includes("交接·已完成工作: （未收到，缺项）")
    && !result.includes("现场·最近工具") && !result.includes("现场·文件") && !result.includes("现场·命令") && !result.includes("现场·最近公开正文"),
    result.slice(0, 800));
  const settlement = bg.settled[0]?.settlement;
  check("后台超时：settleTask 收到 state/outcome/stopReason 全为 timeout，reason=detail",
    bg.settled.length === 1 && deepEqual(settleCore(settlement), { state: "timeout", outcome: "timeout", stopReason: "timeout", reason: settled?.detail }),
    JSON.stringify(settlement).slice(0, 400));
  check("后台超时：settleTask 负载里没有 result（result 只回传宿主 jobs，不进控制表）",
    settlement !== undefined && !("result" in settlement));
  check("后台超时：控制表 prepareTask(origin=delegate) 且 bindJob(taskId, job-1)",
    bg.prepared.length === 1 && bg.prepared[0]?.origin === "delegate"
    && bg.bound.some((b: any) => b.jobId === "job-1" && b.taskId === bg.prepared[0]?.taskId),
    JSON.stringify({ prepared: bg.prepared[0]?.origin, bound: bg.bound }).slice(0, 300));
  check("后台超时：子代理 signal 最终被 abort", childSignal?.aborted === true);
}

{
  group("3.2 后台普通超时（stopReason=timeout，无 hub/无 stall）：三态全 timeout、终态摘要明示非最终结论、≤1.8KB");
  const jobs = makeJobsStub();
  const bg = makeBgTasksStub();
  const h = makeHarness({
    jobs: jobs.service,
    start: () => ({
      id: "child-bg-plain-timeout",
      result: (async () => {
        await sleep(15);
        return { output: [{ type: "text", text: "普通超时的部分产出：刚写完解析器，测试尚未运行" }], stopReason: "timeout" };
      })(),
      dispose() {},
    }),
  });
  const tool: any = createDelegateTool(h.ctx, () => [], { ...STALL_CFG(), backgroundTasks: bg.service });
  const submitText: any = await tool.execute({ skill: "co-fixer", prompt: "后台普通超时", background: true }, makeExec());
  check("后台普通超时：提交回执含 job-1", typeof submitText === "string" && submitText.includes("job-1"), String(submitText).slice(0, 120));
  const settled: any = await withTimeout(jobs.started[0].done, 5000, "TIMEOUT");
  check("后台普通超时：done 结算为 {status:'timeout'}（不是 failed/completed）",
    settled !== "TIMEOUT" && settled?.status === "timeout", JSON.stringify(settled).slice(0, 300));
  const settlement = bg.settled[0]?.settlement;
  check("后台普通超时：settleTask state/outcome/stopReason 全为 timeout，reason=detail",
    bg.settled.length === 1 && deepEqual(settleCore(settlement), { state: "timeout", outcome: "timeout", stopReason: "timeout", reason: settled?.detail }),
    JSON.stringify(settlement).slice(0, 400));
  const detail = String(settled?.detail ?? "");
  check("后台普通超时：detail 含【最后阶段】尝试 1 次 · stopReason=timeout 与【最后工具结果摘要】无",
    detail.includes("【最后阶段】尝试 1 次 · stopReason=timeout") && detail.includes("【最后工具结果摘要】无"), detail);
  check("后台普通超时：detail 明示「部分产出，非最终结论」",
    detail.includes("【说明】以上为部分产出，非最终结论（不得当作任务成功产出）。"), detail.slice(-160));
  const result = String(settled?.result ?? "");
  check("后台普通超时：result 是终态摘要（【cohub 终态摘要 · 超时】）且 ≤1.8KB",
    result.startsWith("【cohub 终态摘要 · 超时】") && utf8Bytes(result) <= TERMINAL_HANDOFF_SUMMARY_BYTES,
    String(utf8Bytes(result)) + " | " + result.slice(0, 140));
  check("后台普通超时：终态摘要含 最后阶段 / 最后工具结果摘要: 无 / 脱敏部分产出 / 非最终结论",
    result.includes("最后阶段: 尝试 1 次 · stopReason=timeout")
    && result.includes("最后工具结果摘要: 无")
    && result.includes("普通超时的部分产出：刚写完解析器，测试尚未运行")
    && result.includes("注意: 部分产出，非最终结论。"), result.slice(0, 700));
  check("后台普通超时：result 与 detail 独立成文（不是同一串）", typeof settled?.result === "string" && settled.result !== settled.detail);
}

{
  group("3.3 后台非超时失败：{status:'failed', detail} 不带 result（只在超时路径加 result）");
  const jobs = makeJobsStub();
  const bg = makeBgTasksStub();
  const h = makeHarness({
    jobs: jobs.service,
    start: () => ({
      id: "child-bg-error",
      result: (async () => {
        await sleep(10);
        return { output: [{ type: "text", text: "失败前的部分输出：解析器改了一半" }], stopReason: "error" };
      })(),
      dispose() {},
    }),
  });
  const tool: any = createDelegateTool(h.ctx, () => [], { ...STALL_CFG(), backgroundTasks: bg.service });
  await tool.execute({ skill: "co-fixer", prompt: "后台普通失败", background: true }, makeExec());
  const settled: any = await withTimeout(jobs.started[0].done, 5000, "TIMEOUT");
  check("后台非超时失败：done 结算为 {status:'failed'}，不是 timeout/completed",
    settled !== "TIMEOUT" && settled?.status === "failed", JSON.stringify(settled).slice(0, 300));
  check("后台非超时失败：返回对象只有 detail/status，没有 result 字段",
    settled !== null && typeof settled === "object" && !("result" in settled)
    && deepEqual(Object.keys(settled).sort(), ["detail", "status"]),
    JSON.stringify(Object.keys(settled ?? {})).slice(0, 200));
  const detail = String(settled?.detail ?? "");
  check("后台非超时失败：detail 是错误原文，不含超时专用【最后阶段】/非最终结论说明",
    detail.length > 0 && !detail.includes("【最后阶段】") && !detail.includes("非最终结论"), detail.slice(0, 300));
  const settlement = bg.settled[0]?.settlement;
  check("后台非超时失败：settleTask state/outcome/stopReason 全为 failed，reason=detail，且无 result",
    bg.settled.length === 1
    && deepEqual(settleCore(settlement), { state: "failed", outcome: "failed", stopReason: "failed", reason: settled?.detail })
    && !("result" in (settlement ?? {})),
    JSON.stringify(settlement).slice(0, 300));
}

{
  group("3.4 迟到 resolve（交接窗口内 completed）：隔离为非成功，交接文本不得当成功正文");
  const hub = makeFastHub({ windowMs: 150 });
  const d = deferred();
  let childSignal: any;
  const h = makeHarness({
    hub,
    start: (norm: any) => {
      childSignal = norm.signal;
      return { id: "child-late-resolve", result: d.promise, dispose() {} };
    },
  });
  const tool: any = createDelegateTool(h.ctx, () => [], STALL_CFG());
  let err: any;
  let value: any;
  const p = tool.execute({ skill: "co-fixer", prompt: "迟到 resolve", background: false }, makeExec())
    .then((t: any) => { value = t; return t; }, (e: any) => { err = e; return undefined; });
  await waitUntil(() => h.spawns.length === 1, 2000);
  triggerS1(h.ctx, "child-late-resolve");
  await sleep(25);
  d.resolve({ output: [{ type: "text", text: HANDOFF_REPLY_TEXT }], stopReason: "completed" });
  await withTimeout(p, 4000, "TIMEOUT");
  check("迟到 completed 结算（交接文本）最终抛出错误，不返回成功正文",
    err instanceof Error && value === undefined, JSON.stringify({ value: typeof value, errHead: String(err?.message ?? "").slice(0, 120) }));
  check("迟到 resolve：cause.stopReason=aborted（不是 completed）", err?.cause?.stopReason === "aborted", String(err?.cause?.stopReason));
  check("迟到 resolve：cause.diagnostic 写明「交接后迟到结算，result 不作为成功正文」",
    String(err?.cause?.diagnostic ?? "").includes("raced abort（交接后迟到结算，result 不作为成功正文）"), String(err?.cause?.diagnostic));
  check("迟到 resolve：error.message 不含交接回复正文（不把交接文本当成功正文）",
    !String(err?.message ?? "").includes("HANDOFF-REPLY-MARKER") && !String(err?.message ?? "").includes("已完成工作：HANDOFF"),
    String(err?.message ?? "").slice(0, 200));
  check("迟到 resolve：迟到文本只以脱敏部分产出留在 cause.partial，timeoutDetail 明示非最终结论",
    String(err?.cause?.partial ?? "").includes("HANDOFF-REPLY-MARKER")
    && String(err?.cause?.timeoutDetail ?? "").includes("【说明】以上为部分产出，非最终结论（不得当作任务成功产出）。"),
    String(err?.cause?.partial ?? "").slice(0, 160));
  const summary = String(err?.cause?.terminalSummary ?? "");
  check("迟到 resolve：terminalSummary 是交接摘要（已最终停止）且 ≤1.8KB",
    summary.startsWith("【cohub 交接摘要 · 已最终停止】") && utf8Bytes(summary) <= TERMINAL_HANDOFF_SUMMARY_BYTES, summary.slice(0, 200));
  check("迟到 resolve：交接终态 requested/delivered/unresponsive/closed 全 true",
    err?.cause?.handoff?.requested === true && err?.cause?.handoff?.delivered === true
    && err?.cause?.handoff?.closed === true, JSON.stringify(err?.cause?.handoff));
  check("迟到 resolve：子代理 signal 最终被 abort", childSignal?.aborted === true);
}

{
  group("3.5 迟到 reject（交接窗口内拒绝）：隔离为非成功，拒绝文本不进 error.message");
  const hub = makeFastHub({ windowMs: 150 });
  const d = deferred();
  let childSignal: any;
  const h = makeHarness({
    hub,
    start: (norm: any) => {
      childSignal = norm.signal;
      return { id: "child-late-reject", result: d.promise, dispose() {} };
    },
  });
  const tool: any = createDelegateTool(h.ctx, () => [], STALL_CFG());
  let err: any;
  let value: any;
  const p = tool.execute({ skill: "co-fixer", prompt: "迟到 reject", background: false }, makeExec())
    .then((t: any) => { value = t; return t; }, (e: any) => { err = e; return undefined; });
  await waitUntil(() => h.spawns.length === 1, 2000);
  triggerS1(h.ctx, "child-late-reject");
  await sleep(25);
  d.reject(new Error("HANDOFF-LATE-REJECT-MARKER 子代理迟到拒绝"));
  await withTimeout(p, 4000, "TIMEOUT");
  check("迟到 reject：最终抛错（结构化出口），不是成功", err instanceof Error && value === undefined,
    JSON.stringify({ value: typeof value, errHead: String(err?.message ?? "").slice(0, 120) }));
  check("迟到 reject：cause.stopReason=aborted，diagnostic 写明「交接后迟到拒绝，result 被隔离」并保留拒绝摘要",
    err?.cause?.stopReason === "aborted"
    && String(err?.cause?.diagnostic ?? "").includes("raced abort（交接后迟到拒绝，result 被隔离）")
    && String(err?.cause?.diagnostic ?? "").includes("HANDOFF-LATE-REJECT-MARKER"),
    String(err?.cause?.diagnostic ?? ""));
  check("迟到 reject：error.message 不含迟到拒绝文本", !String(err?.message ?? "").includes("HANDOFF-LATE-REJECT-MARKER"),
    String(err?.message ?? "").slice(0, 200));
  const summary = String(err?.cause?.terminalSummary ?? "");
  check("迟到 reject：output 为空 → partial 为空；terminalSummary 是交接摘要且 ≤1.8KB",
    err?.cause?.partial === "" && summary.startsWith("【cohub 交接摘要 · 已最终停止】") && utf8Bytes(summary) <= TERMINAL_HANDOFF_SUMMARY_BYTES,
    JSON.stringify({ partial: err?.cause?.partial, head: summary.slice(0, 80) }));
  check("迟到 reject：子代理 signal 最终被 abort", childSignal?.aborted === true);
}

{
  group("3.6 空输出（completed 但 output=[]）被隔离为非成功，不产出任何成功正文");
  const hub = makeFastHub({ windowMs: 150 });
  const d = deferred();
  const h = makeHarness({
    hub,
    start: () => ({ id: "child-empty-output", result: d.promise, dispose() {} }),
  });
  const tool: any = createDelegateTool(h.ctx, () => [], STALL_CFG());
  let err: any;
  let value: any;
  const p = tool.execute({ skill: "co-fixer", prompt: "空输出", background: false }, makeExec())
    .then((t: any) => { value = t; return t; }, (e: any) => { err = e; return undefined; });
  await waitUntil(() => h.spawns.length === 1, 2000);
  triggerS1(h.ctx, "child-empty-output");
  await sleep(25);
  d.resolve({ output: [], stopReason: "completed" });
  await withTimeout(p, 4000, "TIMEOUT");
  check("空输出：completed+空 output 最终抛错，不返回空成功正文", err instanceof Error && value === undefined,
    JSON.stringify({ value: typeof value, errHead: String(err?.message ?? "").slice(0, 120) }));
  check("空输出：cause.stopReason=aborted，diagnostic=「raced abort（交接后迟到结算，result 不作为成功正文）」",
    err?.cause?.stopReason === "aborted"
    && err?.cause?.diagnostic === "raced abort（交接后迟到结算，result 不作为成功正文）",
    String(err?.cause?.diagnostic ?? ""));
  const summary = String(err?.cause?.terminalSummary ?? "");
  check("空输出：partial 为空，terminalSummary 是交接摘要且 ≤1.8KB",
    err?.cause?.partial === "" && summary.startsWith("【cohub 交接摘要 · 已最终停止】") && utf8Bytes(summary) <= TERMINAL_HANDOFF_SUMMARY_BYTES,
    JSON.stringify({ partial: err?.cause?.partial, head: summary.slice(0, 80) }));
}

{
  group("3.7 交接后空结算对象（无 stopReason / 无 output）：诊断「交接后空输出，result 未结算」");
  const hub = makeFastHub({ windowMs: 150 });
  const d = deferred();
  const h = makeHarness({
    hub,
    start: () => ({ id: "child-empty-object", result: d.promise, dispose() {} }),
  });
  const tool: any = createDelegateTool(h.ctx, () => [], STALL_CFG());
  let err: any;
  let value: any;
  const p = tool.execute({ skill: "co-fixer", prompt: "空结算对象", background: false }, makeExec())
    .then((t: any) => { value = t; return t; }, (e: any) => { err = e; return undefined; });
  await waitUntil(() => h.spawns.length === 1, 2000);
  triggerS1(h.ctx, "child-empty-object");
  await sleep(25);
  d.resolve({});
  await withTimeout(p, 4000, "TIMEOUT");
  check("空结算对象：最终抛错，不当作完成", err instanceof Error && value === undefined,
    JSON.stringify({ value: typeof value, errHead: String(err?.message ?? "").slice(0, 120) }));
  check("空结算对象：cause.stopReason=aborted，diagnostic=「raced abort（交接后空输出，result 未结算）」",
    err?.cause?.stopReason === "aborted" && err?.cause?.diagnostic === "raced abort（交接后空输出，result 未结算）",
    String(err?.cause?.diagnostic ?? ""));
  check("空结算对象：partial 为空且 terminalSummary ≤1.8KB 是交接摘要",
    err?.cause?.partial === "" && String(err?.cause?.terminalSummary ?? "").startsWith("【cohub 交接摘要 · 已最终停止】")
    && utf8Bytes(String(err?.cause?.terminalSummary ?? "")) <= TERMINAL_HANDOFF_SUMMARY_BYTES,
    JSON.stringify({ partial: err?.cause?.partial }));
}

{
  group("3.8 永不结算（子代理不理 signal、run.result 永不落定）：交接窗口走完即隔离为 raced abort，不挂死");
  const hub = makeFastHub({ windowMs: 150 });
  let childSignal: any;
  let disposeCalls = 0;
  const h = makeHarness({
    hub,
    start: (norm: any) => {
      childSignal = norm.signal;
      return { id: "child-never-settles", result: new Promise<any>(() => {}), dispose() { disposeCalls += 1; } };
    },
  });
  const tool: any = createDelegateTool(h.ctx, () => [], STALL_CFG());
  let err: any;
  let value: any;
  const p = tool.execute({ skill: "co-fixer", prompt: "永不结算", background: false }, makeExec())
    .then((t: any) => { value = t; return t; }, (e: any) => { err = e; return undefined; });
  await waitUntil(() => h.spawns.length === 1, 2000);
  const t0 = Date.now();
  triggerS1(h.ctx, "child-never-settles");
  const raced: any = await withTimeout(p, 4000, "TIMEOUT");
  const elapsed = Date.now() - t0;
  check("永不结算：交接窗口走完后收尾（不挂死），最终抛错不返回成功",
    raced !== "TIMEOUT" && err instanceof Error && value === undefined && elapsed < 4000, "elapsed=" + elapsed);
  check("永不结算：窗口走完才收尾（elapsed ≥ 窗口 150ms 的九成）", elapsed >= 135, "elapsed=" + elapsed);
  check("永不结算：cause.stopReason=aborted，diagnostic=「raced abort（result 未结算）」",
    err?.cause?.stopReason === "aborted" && err?.cause?.diagnostic === "raced abort（result 未结算）",
    String(err?.cause?.diagnostic ?? ""));
  check("永不结算：run.dispose() 被调用（安全释放），partial 为空",
    disposeCalls >= 1 && err?.cause?.partial === "", JSON.stringify({ disposeCalls, partial: err?.cause?.partial }));
  const summary = String(err?.cause?.terminalSummary ?? "");
  check("永不结算：terminalSummary 是交接摘要且 ≤1.8KB，timeoutDetail 明示部分产出非最终结论",
    summary.startsWith("【cohub 交接摘要 · 已最终停止】") && utf8Bytes(summary) <= TERMINAL_HANDOFF_SUMMARY_BYTES
    && String(err?.cause?.timeoutDetail ?? "").includes("【说明】以上为部分产出，非最终结论（不得当作任务成功产出）。"),
    summary.slice(0, 120));
  check("永不结算：子代理 signal 被 abort", childSignal?.aborted === true);
}

{
  group("3.9 后台迟到 resolve（交接文本）与永不结算：仍落 timeout 终态，不把交接文本当成功正文");
  {
    // 3.9a 后台迟到 completed（交接文本）
    const hub = makeFastHub({ windowMs: 140 });
    const jobs = makeJobsStub();
    const bg = makeBgTasksStub();
    const d = deferred();
    const h = makeHarness({
      hub,
      jobs: jobs.service,
      start: () => ({ id: "child-bg-late-resolve", result: d.promise, dispose() {} }),
    });
    const tool: any = createDelegateTool(h.ctx, () => [], { ...STALL_CFG(), backgroundTasks: bg.service });
    await tool.execute({ skill: "co-fixer", prompt: "后台迟到 resolve", background: true }, makeExec());
    await waitUntil(() => h.spawns.length === 1, 2000);
    triggerS1(h.ctx, "child-bg-late-resolve");
    await sleep(25);
    d.resolve({ output: [{ type: "text", text: HANDOFF_REPLY_TEXT }], stopReason: "completed" });
    const settled: any = await withTimeout(jobs.started[0].done, 5000, "TIMEOUT");
    check("后台迟到 resolve：done 结算 timeout（不是 completed）", settled !== "TIMEOUT" && settled?.status === "timeout",
      JSON.stringify(settled).slice(0, 300));
    const result = String(settled?.result ?? "");
    check("后台迟到 resolve：result 是交接摘要且 ≤1.8KB，不含交接回复正文标记（不把交接文本当成功正文）",
      result.startsWith("【cohub 交接摘要 · 已最终停止】") && utf8Bytes(result) <= TERMINAL_HANDOFF_SUMMARY_BYTES
      && !result.includes("HANDOFF-REPLY-MARKER") && !result.includes("已完成工作：HANDOFF"), result.slice(0, 300));
    const detail = String(settled?.detail ?? "");
    check("后台迟到 resolve：detail 含【最后阶段】/【最后工具结果摘要】/【说明】非最终结论",
      detail.includes("【最后阶段】") && detail.includes("【最后工具结果摘要】")
      && detail.includes("【说明】以上为部分产出，非最终结论（不得当作任务成功产出）。"), detail.slice(0, 400));
    const settlement = bg.settled[0]?.settlement;
    check("后台迟到 resolve：settleTask 收到 timeout 三态，reason=detail",
      bg.settled.length === 1 && deepEqual(settleCore(settlement), { state: "timeout", outcome: "timeout", stopReason: "timeout", reason: settled?.detail }),
      JSON.stringify(settlement).slice(0, 300));
  }
  {
    // 3.9b 后台永不结算
    const hub = makeFastHub({ windowMs: 140 });
    const jobs = makeJobsStub();
    const bg = makeBgTasksStub();
    let disposeCalls = 0;
    const h = makeHarness({
      hub,
      jobs: jobs.service,
      start: () => ({ id: "child-bg-never", result: new Promise<any>(() => {}), dispose() { disposeCalls += 1; } }),
    });
    const tool: any = createDelegateTool(h.ctx, () => [], { ...STALL_CFG(), backgroundTasks: bg.service });
    await tool.execute({ skill: "co-fixer", prompt: "后台永不结算", background: true }, makeExec());
    await waitUntil(() => h.spawns.length === 1, 2000);
    triggerS1(h.ctx, "child-bg-never");
    const settled: any = await withTimeout(jobs.started[0].done, 5000, "TIMEOUT");
    check("后台永不结算：done 仍结算 timeout（不挂死、不是 completed）",
      settled !== "TIMEOUT" && settled?.status === "timeout", JSON.stringify(settled).slice(0, 200));
    check("后台永不结算：result 是交接摘要 ≤1.8KB，detail 明示非最终结论，dispose 被调用",
      typeof settled?.result === "string" && settled.result.startsWith("【cohub 交接摘要 · 已最终停止】")
      && utf8Bytes(settled.result) <= TERMINAL_HANDOFF_SUMMARY_BYTES
      && String(settled.detail).includes("【说明】以上为部分产出，非最终结论（不得当作任务成功产出）。")
      && disposeCalls >= 1,
      JSON.stringify({ disposeCalls, head: String(settled?.result ?? "").slice(0, 80) }));
    check("后台永不结算：settleTask 收到 timeout 三态",
      bg.settled.length === 1 && bg.settled[0].settlement?.state === "timeout"
      && bg.settled[0].settlement?.outcome === "timeout" && bg.settled[0].settlement?.stopReason === "timeout",
      JSON.stringify(bg.settled[0]?.settlement).slice(0, 200));
  }
}

// ── 4. M1 挂起主链路（单发后台）────────────────────────────────────────────
{
  group("4. M1 挂起主链路：致命档先交接再挂起（不 abort/不 dispose）；挂起失败或未确认停住回落旧路径强停；二次上限到期收口");
  const B1_REPORT = "1. 已完成工作：定位超时回落根因并保留现场\n2. 当前步骤：交接说明已写完，等待主代理裁决\n3. 剩余事项：接手后补跑 typecheck 与用例\n4. 文件与命令现场：已改 src/delegate.ts；未跑命令\n5. 后续建议：由接手任务复跑验证";
  const emitReport = (h: any, childId: string) => {
    h.ctx._emit(childId, { type: "assistant/message", data: { message: { content: [{ type: "text", text: B1_REPORT }] } } });
  };

  // 4.1 (B1) 挂起成功：先交接再挂起，不 abort、不 dispose 子会话
  {
    const suspendCalls: any[] = [];
    const closeCalls: any[] = [];
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 80,
      verdictBudgetMs: 60_000,
      sendInstruction: () => "msg-m1-b1",
      readSession: () => ({ events: [] }),
      suspend: (input: any) => { suspendCalls.push(input); },
      close: (input: any) => { closeCalls.push(input); },
    });
    const jobs = makeJobsStub();
    const bg = makeBgTasksStub();
    let disposeCalls = 0;
    let childSignal: AbortSignal | undefined;
    const h = makeHarness({
      hub,
      jobs: jobs.service,
      start: (norm: any) => {
        childSignal = norm.signal;
        return { id: "child-susp", result: new Promise<any>(() => { /* 永不结算：挂起后现场必须保留 */ }), dispose() { disposeCalls += 1; } };
      },
    });
    const tool: any = createDelegateTool(h.ctx, () => [], { ...STALL_CFG(), backgroundTasks: bg.service });
    const exec: any = makeExec();
    // 真实宿主 agent.id === session.header.id：任务表 owner 取 agent.id，挂起登记 actor 取 header.id，必须对齐
    exec.agent.session.header.id = "parent-handoff";
    const submit: any = await tool.execute({ skill: "co-fixer", prompt: "后台挂起主链路", background: true }, exec);
    check("B1 后台提交回执含 job-1", typeof submit === "string" && submit.includes("job-1"), String(submit).slice(0, 120));
    await waitUntil(() => h.spawns.length === 1, 2000);
    triggerS1(h.ctx, "child-susp");
    await waitUntil(() => hub.listRecords().some((r: any) => r.phase === "reporting"), 2000);
    emitReport(h, "child-susp");
    const done: any = await withTimeout(jobs.started[0].done, 5000, "TIMEOUT");
    check("B1 挂起成功：后台 done 仍结算为 timeout（不是 completed / failed）",
      done !== "TIMEOUT" && done?.status === "timeout", JSON.stringify(done).slice(0, 200));
    const detail = String(done?.detail ?? "");
    check("B1 detail：投递已送达 + 无响应否 + 已挂起待主代理裁决（保留现场，不直接强停）",
      detail.includes("投递已送达") && detail.includes("无响应否") && detail.includes("已挂起待主代理裁决（保留现场，不直接强停）"), detail.slice(0, 700));
    const result = String(done?.result ?? "");
    check("B1 result：交接摘要头「已挂起待裁决」、含五项且 ≤1800 字节",
      result.startsWith("【cohub 交接摘要 · 已挂起待裁决】") && utf8Bytes(result) <= TERMINAL_HANDOFF_SUMMARY_BYTES && result.includes("交接·已完成工作"),
      String(utf8Bytes(result)) + " | " + result.slice(0, 160));
    const hid = suspendCalls[0]?.handoffId;
    const rec: any = hid === undefined ? undefined : hub.getRecord(hid);
    check("B1 交接记录 phase=suspended，partialSummary 已固化", rec?.phase === "suspended" && typeof rec?.partialSummary === "string" && rec.partialSummary.length > 0, String(rec?.phase));
    check("B1 hub.suspendHandoff 恰一次（interrupt:true），closeHandoff 零次",
      suspendCalls.length === 1 && closeCalls.length === 0, JSON.stringify({ s: suspendCalls.length, c: closeCalls.length }));
    check("B1 挂起成功：子代理 Activation 未被 abort（childSignal.aborted===false）", childSignal !== undefined && childSignal.aborted === false);
    check("B1 挂起成功：不 dispose 子会话（disposeCalls===0）", disposeCalls === 0, String(disposeCalls));
    const sus = bg.suspended[0];
    check("B1 任务表 suspendForHandoff 恰一次，handoffId/taskId/actorSessionId/runId 正确",
      bg.suspended.length === 1 && sus?.handoffId === hid && sus?.taskId === bg.prepared[0]?.taskId
      && sus?.actorSessionId === "parent-handoff" && sus?.runId === "child-susp",
      JSON.stringify(sus).slice(0, 300));
    const waitView: any = bg.getHandoffWait(bg.prepared[0]?.taskId);
    check("B1 任务表已记下挂起等待：stage=suspended、handoffId/ownerSessionId/runId 对齐、尚无裁决",
      waitView?.stage === "suspended" && waitView?.handoffId === hid && waitView?.ownerSessionId === "parent-handoff"
      && waitView?.runId === "child-susp" && waitView?.verdict === undefined,
      JSON.stringify(waitView).slice(0, 300));
    check("B1 任务表终态：settleTask 恰一次 timeout 三态，reason=detail",
      bg.settled.length === 1 && deepEqual(settleCore(bg.settled[0]?.settlement), { state: "timeout", outcome: "timeout", stopReason: "timeout", reason: done?.detail }),
      JSON.stringify(bg.settled[0]?.settlement).slice(0, 240));
  }

  // 4.2a (B2) 挂起端口抛错 → 回落旧路径强停，不得标为已挂起
  {
    const suspendCalls: any[] = [];
    const closeCalls: any[] = [];
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 80,
      verdictBudgetMs: 60_000,
      sendInstruction: () => "msg-m1-b2",
      readSession: () => ({ events: [] }),
      suspend: (input: any) => { suspendCalls.push(input); throw new Error("interrupt 未确认"); },
      close: (input: any) => { closeCalls.push(input); },
    });
    const jobs = makeJobsStub();
    const bg = makeBgTasksStub();
    let disposeCalls = 0;
    let childSignal: AbortSignal | undefined;
    const h = makeHarness({
      hub,
      jobs: jobs.service,
      start: (norm: any) => {
        childSignal = norm.signal;
        return { id: "child-suspend-fail", result: new Promise<any>(() => {}), dispose() { disposeCalls += 1; } };
      },
    });
    const tool: any = createDelegateTool(h.ctx, () => [], { ...STALL_CFG(), backgroundTasks: bg.service });
    const exec: any = makeExec();
    exec.agent.session.header.id = "parent-handoff";
    await tool.execute({ skill: "co-fixer", prompt: "挂起失败回落", background: true }, exec);
    await waitUntil(() => h.spawns.length === 1, 2000);
    triggerS1(h.ctx, "child-suspend-fail");
    await waitUntil(() => hub.listRecords().some((r: any) => r.phase === "reporting"), 2000);
    emitReport(h, "child-suspend-fail");
    const done: any = await withTimeout(jobs.started[0].done, 5000, "TIMEOUT");
    check("B2 挂起失败：done 仍结算 timeout", done !== "TIMEOUT" && done?.status === "timeout", JSON.stringify(done).slice(0, 200));
    const detail = String(done?.detail ?? "");
    check("B2 回落旧路径：detail 写「关闭（已完成交接）」且绝不写「已挂起待主代理裁决」",
      detail.includes("关闭（已完成交接）") && !detail.includes("已挂起待主代理裁决"), detail.slice(0, 600));
    const result = String(done?.result ?? "");
    check("B2 回落旧路径：result 头为「已最终停止」且 ≤1800 字节",
      result.startsWith("【cohub 交接摘要 · 已最终停止】") && utf8Bytes(result) <= TERMINAL_HANDOFF_SUMMARY_BYTES, result.slice(0, 120));
    const hid = suspendCalls[0]?.handoffId;
    const rec: any = hid === undefined ? undefined : hub.getRecord(hid);
    check("B2 记录 phase=closed、不得标为已挂起（无 suspendedAt / partialSummary / verdict）",
      rec?.phase === "closed" && rec?.suspendedAt === undefined && rec?.partialSummary === undefined && rec?.verdict === undefined,
      JSON.stringify({ phase: rec?.phase, suspendedAt: rec?.suspendedAt, hasPartial: rec?.partialSummary !== undefined }));
    check("B2 回落：close 端口被调用（basis=completed，子会话 child-suspend-fail）且 suspend 端口确实抛过",
      suspendCalls.length === 1 && closeCalls.length === 1 && closeCalls[0]?.basis === "completed" && closeCalls[0]?.childSessionId === "child-suspend-fail",
      JSON.stringify(closeCalls[0] ?? null).slice(0, 240));
    check("B2 回落强停：子代理被 abort 且被 dispose",
      childSignal?.aborted === true && disposeCalls >= 1, JSON.stringify({ aborted: childSignal?.aborted, disposeCalls }));
    const taskId = bg.prepared[0]?.taskId;
    check("B2 回落：任务表未登记挂起（suspendForHandoff 未调、getHandoffWait 无记录）",
      bg.suspended.length === 0 && taskId !== undefined && bg.getHandoffWait(taskId) === undefined, JSON.stringify({ suspended: bg.suspended.length }));
    check("B2 任务表终态仍为 timeout 三态，reason=detail",
      bg.settled.length === 1 && deepEqual(settleCore(bg.settled[0]?.settlement), { state: "timeout", outcome: "timeout", stopReason: "timeout", reason: done?.detail }),
      JSON.stringify(bg.settled[0]?.settlement).slice(0, 200));
  }

  // 4.2b (B2b) 无法确认是否停住（无完整交接、无观察通道、窗口内无证据；P2 三态判别把「未知」按有在途处理）
  // → 保守方向：仍进入挂起，绝不在未确认停住时回落强停（旧语义「回落强制停止」已废弃）。
  // 注：wait 窗口内 report.complete 为 false 且无人喂 hub 「无响应」证据，进 suspend 的依据只能是 P2 的「未知按有在途」。
  {
    const suspendCalls: any[] = [];
    const closeCalls: any[] = [];
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 80,
      verdictBudgetMs: 60_000,
      sendInstruction: () => "msg-m1-b2b",
      readSession: () => ({ events: [] }),
      suspend: (input: any) => { suspendCalls.push(input); },
      close: (input: any) => { closeCalls.push(input); },
    });
    // 只给看门狗喂事件、不让 hub 观察到子会话（overlay 的 observeSessionEvent 不暴露）：
    // hub 对「没有观察缓存」的在途判别为未知 → hasInFlightWork 返回 true（未知按有在途）
    const { observeSessionEvent: _omitObserve, ...hubRest } = hub as any;
    const blindHub: any = { ...hubRest };
    const jobs = makeJobsStub();
    const bg = makeBgTasksStub();
    let disposeCalls = 0;
    let childSignal: AbortSignal | undefined;
    const h = makeHarness({
      hub: blindHub,
      jobs: jobs.service,
      start: (norm: any) => {
        childSignal = norm.signal;
        return { id: "child-unconfirmed", result: new Promise<any>(() => {}), dispose() { disposeCalls += 1; } };
      },
    });
    const tool: any = createDelegateTool(h.ctx, () => [], { ...STALL_CFG(), backgroundTasks: bg.service });
    const exec: any = makeExec();
    exec.agent.session.header.id = "parent-handoff";
    await tool.execute({ skill: "co-fixer", prompt: "未确认停住回落", background: true }, exec);
    await waitUntil(() => h.spawns.length === 1, 2000);
    triggerS1(h.ctx, "child-unconfirmed");
    const done: any = await withTimeout(jobs.started[0].done, 5000, "TIMEOUT");
    const detail = String(done?.detail ?? "");
    const records = hub.listRecords();
    const rec: any = records[0];
    check("B2b 未知是否停住（P2 按有在途）：done timeout，detail 写「已挂起待主代理裁决（保留现场，不直接强停）」且不写「关闭」",
      done !== "TIMEOUT" && done?.status === "timeout" && detail.includes("已挂起待主代理裁决（保留现场，不直接强停）") && !detail.includes("关闭（"), detail.slice(0, 600));
    check("B2b 未知是否停住：走 suspendHandoff（挂起端口恰 1 次、target=该子会话），不调 close 端口（零强停）",
      suspendCalls.length === 1 && suspendCalls[0]?.childSessionId === "child-unconfirmed" && closeCalls.length === 0 && rec?.phase === "suspended" && rec?.interrupted === true,
      JSON.stringify({ suspendCalls: suspendCalls.length, closes: closeCalls.length, phase: rec?.phase, interrupted: rec?.interrupted }));
    check("B2b 挂起记录带 suspendedAt / 有界 partialSummary，尚未裁决（无 verdict）",
      typeof rec?.suspendedAt === "number" && typeof rec?.partialSummary === "string" && utf8Bytes(rec.partialSummary) <= TERMINAL_HANDOFF_SUMMARY_BYTES && rec?.verdict === undefined,
      JSON.stringify({ suspendedAt: rec?.suspendedAt, hasPartial: rec?.partialSummary !== undefined, verdict: rec?.verdict }));
    check("B2b 不回落强停：子代理未被 abort、未被 dispose、result 头为「已挂起待裁决」",
      childSignal?.aborted === false && disposeCalls === 0 && String(done?.result ?? "").startsWith("【cohub 交接摘要 · 已挂起待裁决】"),
      JSON.stringify({ aborted: childSignal?.aborted, disposeCalls, head: String(done?.result ?? "").slice(0, 60) }));
    const taskId = bg.prepared[0]?.taskId;
    check("B2b 任务表登记挂起（suspendForHandoff 1 次、getHandoffWait stage=suspended），终态 timeout 三态且 reason=detail",
      bg.suspended.length === 1 && taskId !== undefined && bg.getHandoffWait(taskId)?.stage === "suspended" && bg.getHandoffWait(taskId)?.handoffId === rec?.handoffId && bg.settled.length === 1
      && deepEqual(settleCore(bg.settled[0]?.settlement), { state: "timeout", outcome: "timeout", stopReason: "timeout", reason: done?.detail }),
      JSON.stringify(bg.settled[0]?.settlement).slice(0, 200));
  }

  // 4.3 (B3) 二次上限（DEFAULT_VERDICT_BUDGET_MS）：默认预算写进记录；到期按原 timeout 收口、释放端口、保留有界现场
  {
    const suspendCalls: any[] = [];
    const closeCalls: any[] = [];
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 40,
      sendInstruction: () => "msg-m1-b3",
      readSession: () => ({ events: [] }),
      suspend: (input: any) => { suspendCalls.push(input); },
      close: (input: any) => { closeCalls.push(input); },
    });
    const jobs = makeJobsStub();
    const bg = makeBgTasksStub();
    let disposeCalls = 0;
    let childSignal: AbortSignal | undefined;
    const h = makeHarness({
      hub,
      jobs: jobs.service,
      start: (norm: any) => {
        childSignal = norm.signal;
        return { id: "child-susp", result: new Promise<any>(() => {}), dispose() { disposeCalls += 1; } };
      },
    });
    const tool: any = createDelegateTool(h.ctx, () => [], { ...STALL_CFG(), backgroundTasks: bg.service });
    const exec: any = makeExec();
    exec.agent.session.header.id = "parent-handoff";
    await tool.execute({ skill: "co-fixer", prompt: "二次上限到期", background: true }, exec);
    await waitUntil(() => h.spawns.length === 1, 2000);
    triggerS1(h.ctx, "child-susp");
    await waitUntil(() => hub.listRecords().some((r: any) => r.phase === "reporting"), 2000);
    emitReport(h, "child-susp");
    const done: any = await withTimeout(jobs.started[0].done, 5000, "TIMEOUT");
    const hid = suspendCalls[0]?.handoffId;
    const rec: any = hid === undefined ? undefined : hub.getRecord(hid);
    check("B3 前置：先成功挂起（timeout + suspended + 尚无裁决）", done?.status === "timeout" && rec?.phase === "suspended" && rec?.verdict === undefined, String(rec?.phase));
    check("B3 二次预算 = DEFAULT_VERDICT_BUDGET_MS（expiresAt - requestedAt 恒等）",
      typeof rec?.expiresAt === "number" && typeof rec?.requestedAt === "number" && rec.expiresAt - rec.requestedAt === DEFAULT_VERDICT_BUDGET_MS,
      JSON.stringify({ requestedAt: rec?.requestedAt, expiresAt: rec?.expiresAt, budget: DEFAULT_VERDICT_BUDGET_MS }));
    // 不真等 10 分钟：把「到期时刻」压到 30ms 后，驱动同一个 guard 的到期分支
    const closeBefore = closeCalls.length;
    if (hid !== undefined) scheduleVerdictExpiryGuard(hub, hid, Date.now() + 30);
    const closedOk = await waitUntil(() => hid !== undefined && hub.getRecord(hid)?.phase === "closed", 800);
    const closedRec: any = hid === undefined ? undefined : hub.getRecord(hid);
    check("B3 到期（二次上限）→ 按原 timeout 收口：record 进入 closed", closedOk && closedRec?.phase === "closed", String(closedRec?.phase));
    check("B3 到期收口：close 端口释放子会话（basis=forced，childSessionId=child-susp）",
      closeCalls.length === closeBefore + 1 && closeCalls[closeCalls.length - 1]?.basis === "forced" && closeCalls[closeCalls.length - 1]?.childSessionId === "child-susp",
      JSON.stringify(closeCalls[closeCalls.length - 1] ?? null).slice(0, 240));
    check("B3 到期收口：closeReason 标明「等待裁决到期（二次上限）」", String(closedRec?.closeReason ?? "").includes("二次上限"), String(closedRec?.closeReason));
    const partial = String(closedRec?.partialSummary ?? "");
    check("B3 到期收口：保留有界现场（partialSummary 非空且 ≤1800 字节）、无裁决",
      partial.length > 0 && utf8Bytes(partial) <= 1800 && closedRec?.verdict === undefined, String(utf8Bytes(partial)));
    check("B3 到期收口不改写 job 终态：done 仍 timeout；到期释放挂起 run（dispose 恰一次、不二次 abort）",
      done?.status === "timeout" && childSignal?.aborted === false && disposeCalls === 1, JSON.stringify({ disposeCalls, aborted: childSignal?.aborted }));
  }

  // 4.3b 已 claimVerdict 的记录：guard 到期也不得关闭（裁决优先）
  {
    const closeCalls2: any[] = [];
    const hub2 = createBackgroundHandoffHub({
      unresponsiveWindowMs: 60_000,
      verdictBudgetMs: 60_000,
      sendInstruction: () => "msg-m1-b3b",
      readSession: () => ({ events: [] }),
      suspend: () => {},
      close: (input: any) => { closeCalls2.push(input); },
    });
    const req2: any = await hub2.requestHandoff({ taskId: "T-BUDGET", ownerSessionId: "p-bg", childSessionId: "c-budget", runId: "r-budget", round: 1, skill: "co-fixer", reason: "timeout", readScene: false });
    const hid2 = req2?.handoffId;
    const sus2: any = await hub2.suspendHandoff(hid2, { reason: "timeout", interrupt: true });
    const claim2: any = hub2.claimVerdict({ handoffId: hid2, ownerSessionId: "p-bg", taskId: "T-BUDGET", runId: "r-budget", verdict: "continue", controlId: "bgc-budget" });
    if (hid2 !== undefined) scheduleVerdictExpiryGuard(hub2, hid2, Date.now() - 5);
    await sleep(80);
    const rec2: any = hid2 === undefined ? undefined : hub2.getRecord(hid2);
    check("B3 已 claimVerdict 的记录：guard 到期后仍为 suspended（不关闭、裁决保留）",
      sus2?.ok === true && claim2?.status === "claimed" && rec2?.phase === "suspended" && rec2?.verdict === "continue" && closeCalls2.length === 0,
      JSON.stringify({ phase: rec2?.phase, verdict: rec2?.verdict, closes: closeCalls2.length, claim: claim2?.status }));
  }

  // 4.3c (B4) 二次上限真实到期（短 verdictBudgetMs，不用真等 10 分钟）：hub 收口 closed；任务侧 handoffWait 同步清空；挂起 run 被释放
  {
    const suspendCalls: any[] = [];
    const closeCalls: any[] = [];
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 40,
      verdictBudgetMs: 250,
      sendInstruction: () => "msg-b4",
      readSession: () => ({ events: [] }),
      suspend: (input: any) => { suspendCalls.push(input); },
      close: (input: any) => { closeCalls.push(input); },
    });
    const jobs = makeJobsStub();
    const bg = makeBgTasksStub();
    let disposeCalls = 0;
    let childSignal: AbortSignal | undefined;
    const h = makeHarness({
      hub,
      jobs: jobs.service,
      start: (norm: any) => {
        childSignal = norm.signal;
        return { id: "child-expiry", result: new Promise<any>(() => {}), dispose() { disposeCalls += 1; } };
      },
    });
    const tool: any = createDelegateTool(h.ctx, () => [], { ...STALL_CFG(), backgroundTasks: bg.service });
    const exec: any = makeExec();
    exec.agent.session.header.id = "parent-handoff";
    await tool.execute({ skill: "co-fixer", prompt: "二次上限自动到期", background: true }, exec);
    await waitUntil(() => h.spawns.length === 1, 2000);
    triggerS1(h.ctx, "child-expiry");
    await waitUntil(() => hub.listRecords().some((r: any) => r.phase === "reporting"), 2000);
    emitReport(h, "child-expiry");
    const done: any = await withTimeout(jobs.started[0].done, 5000, "TIMEOUT");
    const hid = suspendCalls[0]?.handoffId;
    const taskId = bg.prepared[0]?.taskId;
    check("B4 前置：先成功挂起（timeout + hub suspended + 任务侧 handoffWait=suspended）",
      done?.status === "timeout" && typeof hid === "string" && hub.getRecord(hid)?.phase === "suspended"
      && taskId !== undefined && bg.getHandoffWait(taskId)?.stage === "suspended" && disposeCalls === 0,
      JSON.stringify({ status: done?.status, phase: typeof hid === "string" ? hub.getRecord(hid)?.phase : null, wait: taskId === undefined ? null : bg.getHandoffWait(taskId)?.stage }));
    const autoClosed = await waitUntil(() => typeof hid === "string" && hub.getRecord(hid)?.phase === "closed", 1500);
    await sleep(20);
    check("B4 二次上限到期自动收口：hub 记录 closed、closeReason 含「二次上限」、保留有界现场（不冒充有裁决）",
      autoClosed && String(hub.getRecord(hid)?.closeReason ?? "").includes("二次上限") && typeof hub.getRecord(hid)?.partialSummary === "string"
      && hub.getRecord(hid)?.verdict === undefined && closeCalls.length === 1,
      JSON.stringify({ phase: typeof hid === "string" ? hub.getRecord(hid)?.phase : null, reason: typeof hid === "string" ? hub.getRecord(hid)?.closeReason : null, closes: closeCalls.length }));
    check("B4 到期任务侧同步清理：expireHandoffWait(taskId, handoffId) 恰一次、handoffWait 被清空（不再残留 suspended）",
      bg.expired.length === 1 && bg.expired[0]?.taskId === taskId && bg.expired[0]?.handoffId === hid && taskId !== undefined && bg.getHandoffWait(taskId) === undefined,
      JSON.stringify({ expired: bg.expired, wait: taskId === undefined ? null : bg.getHandoffWait(taskId) ?? null }));
    check("B4 到期释放挂起 run：dispose 恰一次、不二次 abort、job 终态仍 timeout 且任务表已按 timeout 结算",
      disposeCalls === 1 && childSignal?.aborted === false && done?.status === "timeout"
      && bg.settled.length === 1 && bg.settled[0]?.settlement?.state === "timeout",
      JSON.stringify({ disposeCalls, aborted: childSignal?.aborted, settled: bg.settled.length }));
  }

  // 4.4 (D1) 挂起成功后不得进入重试：delegateRetry.maxRetries>0 也不得重派第二个子代理跑同一任务
  {
    const suspendCalls: any[] = [];
    const closeCalls: any[] = [];
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 60_000,
      verdictBudgetMs: 60_000,
      sendInstruction: () => "msg-d1",
      readSession: () => ({ events: [] }),
      suspend: (input: any) => { suspendCalls.push(input); },
      close: (input: any) => { closeCalls.push(input); },
    });
    const jobs = makeJobsStub();
    const bg = makeBgTasksStub();
    let disposeCalls = 0;
    let childSignal: AbortSignal | undefined;
    const h = makeHarness({
      hub,
      jobs: jobs.service,
      start: (norm: any) => {
        childSignal = norm.signal;
        return { id: "child-no-retry", result: new Promise<any>(() => {}), dispose() { disposeCalls += 1; } };
      },
    });
    const cfg: any = STALL_CFG();
    cfg.delegateRetry.maxRetries = 3;
    cfg.delegateRetry.retryDelayMs = 5;
    const tool: any = createDelegateTool(h.ctx, () => [], { ...cfg, backgroundTasks: bg.service });
    const exec: any = makeExec();
    exec.agent.session.header.id = "parent-handoff";
    await tool.execute({ skill: "co-fixer", prompt: "挂起后不得重试", background: true }, exec);
    await waitUntil(() => h.spawns.length === 1, 2000);
    triggerS1(h.ctx, "child-no-retry");
    await waitUntil(() => hub.listRecords().some((r: any) => r.phase === "reporting"), 2000);
    emitReport(h, "child-no-retry");
    const done: any = await withTimeout(jobs.started[0].done, 5000, "TIMEOUT");
    // 给旧实现（retryDelayMs=5、maxRetries=3）足够时间暴露「挂起后又重派」的缺陷
    await sleep(150);
    const rec: any = hub.listRecords()[0];
    check("D1 挂起成功：done=timeout、hub 记录 suspended、任务表登记挂起",
      done !== "TIMEOUT" && done?.status === "timeout" && rec?.phase === "suspended" && bg.suspended.length === 1,
      JSON.stringify({ status: done?.status, phase: rec?.phase, suspended: bg.suspended.length }));
    check("D1 挂起后不重试：即使 delegateRetry.maxRetries=3 且 stall.recoverable 默认 true，也只派发 1 个子代理（不新建第二个跑同一任务）",
      h.spawns.length === 1 && hub.listRecords().length === 1, JSON.stringify({ spawns: h.spawns.length, records: hub.listRecords().length }));
    check("D1 挂起后不重试：挂起端口仅 1 次、close 端口 0 次、挂起期间不 abort 不 dispose",
      suspendCalls.length === 1 && closeCalls.length === 0 && childSignal?.aborted === false && disposeCalls === 0,
      JSON.stringify({ suspend: suspendCalls.length, close: closeCalls.length, aborted: childSignal?.aborted, disposeCalls }));
  }

  // 4.5a (P1-S1)：挂起端口抛错 + 在途工具 running → 回落路径不得强停（不 abort / 不 dispose / 不 close）
  // 旧缺陷：else 分支 force=false 的 closeHandoff 被 hub 以 not-unresponsive 拒绝后仍 forwardAbort() + safeDispose()。
  // 新语义：延后收口（保留 run 与现场），按二次上限到期（短 verdictBudgetMs）收口并释放。
  {
    const suspendCalls: any[] = [];
    const closeCalls: any[] = [];
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 80,
      verdictBudgetMs: 250,
      sendInstruction: () => "msg-p1-s1",
      readSession: () => ({ events: [] }),
      suspend: (input: any) => { suspendCalls.push(input); throw new Error("interrupt 未确认（whenIdle 超时）"); },
      close: (input: any) => { closeCalls.push(input); },
    });
    const jobs = makeJobsStub();
    const bg = makeBgTasksStub();
    // 延后收口路径没有登记任务侧 suspended（suspendForHandoff 0 次），expireHandoffWait 会被守卫直接调用：
    // 用计数器验证守卫确实在收口成功后调了一次任务侧清理（stub 的 expired 只记录命中 wait 的调用）。
    let expireCalls = 0;
    const origExpire = bg.service.expireHandoffWait;
    bg.service.expireHandoffWait = (taskId: string, handoffId: string) => { expireCalls += 1; return origExpire(taskId, handoffId); };
    let disposeCalls = 0;
    let childSignal: AbortSignal | undefined;
    const h = makeHarness({
      hub,
      jobs: jobs.service,
      start: (norm: any) => {
        childSignal = norm.signal;
        return { id: "child-p1-inflight", result: new Promise<any>(() => {}), dispose() { disposeCalls += 1; } };
      },
    });
    const tool: any = createDelegateTool(h.ctx, () => [], { ...STALL_CFG(), backgroundTasks: bg.service });
    const exec: any = makeExec();
    exec.agent.session.header.id = "parent-handoff";
    await tool.execute({ skill: "co-fixer", prompt: "有在途工具且挂起失败", background: true }, exec);
    await waitUntil(() => h.spawns.length === 1, 2000);
    triggerS1(h.ctx, "child-p1-inflight");
    await waitUntil(() => hub.listRecords().some((r: any) => r.phase === "reporting"), 2000);
    // 在途工具：发起一次长工具调用（tool/call running，没有对应 tool/result）
    h.ctx._emit("child-p1-inflight", { type: "tool/call", data: { name: "bash", callId: "call-long-p1", arguments: JSON.stringify({ command: "bun run typecheck:src" }) } });
    emitReport(h, "child-p1-inflight");
    const done: any = await withTimeout(jobs.started[0].done, 5000, "TIMEOUT");
    const detail = String(done?.detail ?? "");
    check("P1-S1 挂起失败 + 在途工具：done=timeout 且 detail 写明「有在途工具：未强停（挂起未确认…按二次上限到期收口）」",
      done !== "TIMEOUT" && done?.status === "timeout"
      && detail.includes("投递已送达") && detail.includes("有在途工具：未强停（挂起未确认，保留子会话与现场，按二次上限到期收口）")
      && !detail.includes("已挂起待主代理裁决（保留现场，不直接强停）"),
      detail.slice(0, 700));
    const result = String(done?.result ?? "");
    check("P1-S1 回落也保留有界现场摘要（≤1800 字节、含五项）",
      result.startsWith("【cohub 交接摘要") && utf8Bytes(result) <= TERMINAL_HANDOFF_SUMMARY_BYTES && result.includes("交接·已完成工作"),
      String(utf8Bytes(result)) + " | " + result.slice(0, 120));
    const hid = String(hub.listRecords()[0]?.handoffId ?? "");
    check("P1-S1 回落不强停：signal 未 abort、不 dispose、未 closeHandoff（close 端口 0 次）、未标为 suspended",
      childSignal !== undefined && childSignal.aborted === false && disposeCalls === 0 && closeCalls.length === 0
      && suspendCalls.length === 1 && hub.getRecord(hid)?.phase === "reporting",
      JSON.stringify({ aborted: childSignal?.aborted, disposeCalls, close: closeCalls.length, suspend: suspendCalls.length, phase: hid === "" ? null : hub.getRecord(hid)?.phase }));
    check("P1-S1 任务表不登记挂起（suspendForHandoff 0 次），仍按 timeout 收口",
      bg.suspended.length === 0 && bg.settled.length === 1 && bg.settled[0]?.settlement?.state === "timeout");
    // 二次上限到期（verdictBudgetMs=250）：守卫按原 timeout 收口并释放保留的 run
    const closedLater = await waitUntil(() => hid !== "" && hub.getRecord(hid)?.phase === "closed", 1500);
    await sleep(30);
    check("P1-S1 到期守卫收口：记录 closed（basis=forced、reason 含「二次上限」）、释放 run 恰一次、不二次 abort、任务侧 expireHandoffWait 恰一次",
      closedLater && hub.getRecord(hid)?.closedBy === "forced" && String(hub.getRecord(hid)?.closeReason ?? "").includes("二次上限")
      && closeCalls.length === 1 && disposeCalls === 1 && childSignal?.aborted === false
      && expireCalls === 1,
      JSON.stringify({ closedLater, phase: hid === "" ? null : hub.getRecord(hid)?.phase, close: closeCalls.length, disposeCalls, expireCalls, expired: bg.expired.length }));
  }

  // 4.5b (P1-S2)：是否有在途「未知」（hub 没有 hasInFlightWork）且挂起返回非 ok（无 suspend 端口 → suspend-failed）
  // → 同样延后收口（保守视为有风险），绝不回落强停；手动到期守卫驱动收口验证释放链路。
  {
    const closeCalls: any[] = [];
    const baseHub: any = createBackgroundHandoffHub({
      unresponsiveWindowMs: 80,
      verdictBudgetMs: 60_000,
      sendInstruction: () => "msg-p1-s2",
      readSession: () => ({ events: [] }),
      close: (input: any) => { closeCalls.push(input); },
    });
    const { hasInFlightWork: omittedInFlight, ...hubRest } = baseHub;
    void omittedInFlight;
    const hub: any = { ...hubRest };
    let disposeCalls = 0;
    let childSignal: AbortSignal | undefined;
    const jobs = makeJobsStub();
    const bg = makeBgTasksStub();
    const h = makeHarness({
      hub,
      jobs: jobs.service,
      start: (norm: any) => {
        childSignal = norm.signal;
        return { id: "child-p1-unknown", result: new Promise<any>(() => {}), dispose() { disposeCalls += 1; } };
      },
    });
    const tool: any = createDelegateTool(h.ctx, () => [], { ...STALL_CFG(), backgroundTasks: bg.service });
    const exec: any = makeExec();
    exec.agent.session.header.id = "parent-handoff";
    await tool.execute({ skill: "co-fixer", prompt: "在途未知且挂起未确认", background: true }, exec);
    await waitUntil(() => h.spawns.length === 1, 2000);
    triggerS1(h.ctx, "child-p1-unknown");
    await waitUntil(() => hub.listRecords().some((r: any) => r.phase === "reporting"), 2000);
    emitReport(h, "child-p1-unknown");
    const done: any = await withTimeout(jobs.started[0].done, 5000, "TIMEOUT");
    const detail = String(done?.detail ?? "");
    const hid = String(hub.listRecords()[0]?.handoffId ?? "");
    check("P1-S2 在途未知 + 挂起返回非 ok：延后收口（detail 含「有在途工具：未强停」），不 abort、不 dispose、不 close",
      done !== "TIMEOUT" && done?.status === "timeout"
      && detail.includes("有在途工具：未强停（挂起未确认，保留子会话与现场，按二次上限到期收口）")
      && childSignal !== undefined && childSignal.aborted === false && disposeCalls === 0
      && closeCalls.length === 0 && hub.getRecord(hid)?.phase === "reporting" && typeof hub.hasInFlightWork !== "function",
      JSON.stringify({ status: done?.status, aborted: childSignal?.aborted, disposeCalls, close: closeCalls.length, phase: hid === "" ? null : hub.getRecord(hid)?.phase }));
    let expired = 0;
    scheduleVerdictExpiryGuard(hub, hid, Date.now() + 10, () => { expired += 1; }, { retryMs: 5, maxRetryMs: 10, retryWindowMs: 2000 });
    const closedLater = await waitUntil(() => hid !== "" && hub.getRecord(hid)?.phase === "closed", 1000);
    await sleep(20);
    check("P1-S2 到期守卫可回收 reporting（延后收口）记录：closed、close 端口 1 次、释放 run 1 次、onExpired 1 次",
      closedLater && closeCalls.length === 1 && closeCalls[0]?.basis === "forced" && disposeCalls === 1 && expired === 1 && childSignal?.aborted === false,
      JSON.stringify({ closedLater, close: closeCalls.length, disposeCalls, expired }));
  }

  // 4.6a (P3-G1)：到期 guard 回收 reserved 孤儿（run() 已执行但 jobs.start 抛错 / 无 jobId → 预占永不 bind）并释放挂起 run
  {
    const closeCalls: any[] = [];
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 60_000,
      verdictBudgetMs: 120_000,
      sendInstruction: () => "msg-g1",
      readSession: () => ({ events: [] }),
      suspend: () => {},
      close: (input: any) => { closeCalls.push(input); },
    });
    const req: any = await hub.requestHandoff({ taskId: "T-G1", ownerSessionId: "owner-g1", childSessionId: "c-g1", runId: "r-g1", round: 1, skill: "co-fixer", reason: "timeout", readScene: false });
    const hid = String(req?.handoffId ?? "");
    const sus: any = await hub.suspendHandoff(hid, { reason: "timeout", interrupt: true });
    const claim: any = hub.claimVerdict({ handoffId: hid, ownerSessionId: "owner-g1", taskId: "T-G1", runId: "r-g1", verdict: "continue", controlId: "g1-ctl" });
    const resumed: any = hub.resumeHandoff(hid);
    const res: any = hub.reserveTakeover({ handoffId: hid, ownerSessionId: "owner-g1", newTaskId: "T-G1-NEW" });
    // 随后新任务已创建（jobs.start 让 run() 执行了）但 jobs.start 抛错 / 无 jobId → 永不 bind：预占永远停在 reserved
    let released = 0;
    let expired = 0;
    registerSuspendedRunRelease(hid, () => { released += 1; });
    check("P3-G1 预置：已挂起 → 已认领 continue → 预占 reserved（永不 bind 的孤儿形态）",
      sus?.ok === true && claim?.status === "claimed" && resumed?.ok === true && res?.ok === true && hub.getRecord(hid)?.phase === "resuming" && hub.getRecord(hid)?.takeover?.state === "reserved",
      JSON.stringify({ sus: sus?.ok, claim: claim?.status, resumed: resumed?.ok, res: res?.ok, phase: hub.getRecord(hid)?.phase, takeover: hub.getRecord(hid)?.takeover?.state }));
    scheduleVerdictExpiryGuard(hub, hid, Date.now() - 1, () => { expired += 1; }, { retryMs: 5, maxRetryMs: 10, retryWindowMs: 3000, takeoverGraceMs: 40 });
    const closed = await waitUntil(() => hub.getRecord(hid)?.phase === "closed", 1500);
    await sleep(30);
    check("P3-G1 reserved 孤儿到期被回收：记录 closed（forced + 二次上限）、close 端口 1 次、onExpired 1 次、释放挂起 run 1 次（一次性不重复）",
      closed && hub.getRecord(hid)?.closedBy === "forced" && String(hub.getRecord(hid)?.closeReason ?? "").includes("二次上限")
      && closeCalls.length === 1 && expired === 1 && released === 1,
      JSON.stringify({ closed, phase: hub.getRecord(hid)?.phase, close: closeCalls.length, expired, released }));
  }

  // 4.6b (P3-G2)：bound 孤儿（已绑定接手但旧轮收口从未完成 / 未释放）同样被到期 guard 回收
  {
    const closeCalls: any[] = [];
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 60_000,
      verdictBudgetMs: 120_000,
      sendInstruction: () => "msg-g2",
      readSession: () => ({ events: [] }),
      suspend: () => {},
      close: (input: any) => { closeCalls.push(input); },
    });
    const req: any = await hub.requestHandoff({ taskId: "T-G2", ownerSessionId: "owner-g2", childSessionId: "c-g2", runId: "r-g2", round: 1, skill: "co-fixer", reason: "timeout", readScene: false });
    const hid = String(req?.handoffId ?? "");
    const sus: any = await hub.suspendHandoff(hid, { reason: "timeout", interrupt: true });
    hub.claimVerdict({ handoffId: hid, ownerSessionId: "owner-g2", taskId: "T-G2", runId: "r-g2", verdict: "continue", controlId: "g2-ctl" });
    hub.resumeHandoff(hid);
    hub.reserveTakeover({ handoffId: hid, ownerSessionId: "owner-g2", newTaskId: "T-G2-NEW" });
    const bound: any = hub.bindTakeover({ handoffId: hid, ownerSessionId: "owner-g2", newTaskId: "T-G2-NEW" });
    let released = 0;
    let expired = 0;
    registerSuspendedRunRelease(hid, () => { released += 1; });
    check("P3-G2 预置：takeover=bound 且记录仍 resuming（未收口）", sus?.ok === true && bound?.ok === true && hub.getRecord(hid)?.takeover?.state === "bound" && hub.getRecord(hid)?.phase === "resuming");
    scheduleVerdictExpiryGuard(hub, hid, Date.now() - 1, () => { expired += 1; }, { retryMs: 5, maxRetryMs: 10, retryWindowMs: 3000, takeoverGraceMs: 40 });
    const closed = await waitUntil(() => hub.getRecord(hid)?.phase === "closed", 1500);
    await sleep(30);
    check("P3-G2 bound 孤儿到期被回收：closed + close 端口 1 次 + onExpired 1 次 + 释放挂起 run 1 次",
      closed && closeCalls.length === 1 && expired === 1 && released === 1,
      JSON.stringify({ closed, phase: hub.getRecord(hid)?.phase, close: closeCalls.length, expired, released }));
  }

  // 4.6c (P4-G3)：close 失败（端口抛错停在 closing / stopConfirmed=false）→ 记录不释放、不 onExpired；到期 guard 重试收口成功后才释放
  {
    const closeCalls: any[] = [];
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 60_000,
      verdictBudgetMs: 120_000,
      sendInstruction: () => "msg-g3",
      readSession: () => ({ events: [] }),
      suspend: () => {},
      close: (input: any) => {
        closeCalls.push(input);
        if (closeCalls.length === 1) throw new Error("已发出 interrupt/cancel 但未在 1500ms 内确认子会话已停");
      },
    });
    const req: any = await hub.requestHandoff({ taskId: "T-G3", ownerSessionId: "owner-g3", childSessionId: "c-g3", runId: "r-g3", round: 1, skill: "co-fixer", reason: "timeout", readScene: false });
    const hid = String(req?.handoffId ?? "");
    await hub.suspendHandoff(hid, { reason: "timeout", interrupt: true });
    hub.claimVerdict({ handoffId: hid, ownerSessionId: "owner-g3", taskId: "T-G3", runId: "r-g3", verdict: "continue", controlId: "g3-ctl" });
    hub.reserveTakeover({ handoffId: hid, ownerSessionId: "owner-g3", newTaskId: "T-G3-NEW" });
    hub.bindTakeover({ handoffId: hid, ownerSessionId: "owner-g3", newTaskId: "T-G3-NEW" });
    let released = 0;
    let expired = 0;
    registerSuspendedRunRelease(hid, () => { released += 1; });
    const first: any = await hub.closeHandoff(hid, { force: true, reason: "重派接手已绑定（bindTakeover），旧轮收口" });
    check("P4-G3 预置：bind 后首次 close 端口抛错 → close-failed 停在 closing / stopConfirmed=false；未释放 run、未 onExpired",
      first?.ok === false && first?.reason === "close-failed" && hub.getRecord(hid)?.phase === "closing"
      && hub.getRecord(hid)?.stopConfirmed === false && released === 0 && expired === 0,
      JSON.stringify({ ok: first?.ok, reason: first?.reason, phase: hub.getRecord(hid)?.phase, stopConfirmed: hub.getRecord(hid)?.stopConfirmed }));
    scheduleVerdictExpiryGuard(hub, hid, Date.now() - 1, () => { expired += 1; }, { retryMs: 5, maxRetryMs: 10, retryWindowMs: 3000, takeoverGraceMs: 5000 });
    const closed = await waitUntil(() => hub.getRecord(hid)?.phase === "closed", 1500);
    await sleep(30);
    check("P4-G3 closing（close 失败）被到期 guard 重试回收：close 端口共 2 次 → 记录 closed、stopConfirmed=true、onExpired 1 次、释放 run 恰 1 次",
      closed && hub.getRecord(hid)?.stopConfirmed === true && closeCalls.length === 2 && expired === 1 && released === 1,
      JSON.stringify({ closed, phase: hub.getRecord(hid)?.phase, close: closeCalls.length, expired, released }));
  }

  // 4.6d (P4-G4)：close 端口持续失败到 giveUpAt → 放弃重试也必须「出清」：任务侧 wait 被清 + 保留的 run 被释放；
  // 但 hub 记录保持 closing / stopConfirmed=false（不写 closed、不冒充已停）。
  // 旧缺陷：放弃分支只 stop() → onExpired 不调、releaseSuspendedRun 不调 → 任务侧死等待 + run 无限泄漏。
  {
    const closeCalls: any[] = [];
    const hub = createBackgroundHandoffHub({
      unresponsiveWindowMs: 60_000,
      verdictBudgetMs: 120_000,
      sendInstruction: () => "msg-g4",
      readSession: () => ({ events: [] }),
      suspend: () => {},
      close: (input: any) => {
        closeCalls.push(input);
        throw new Error("已发出 interrupt/cancel 但未在 1500ms 内确认子会话已停");
      },
    });
    const req: any = await hub.requestHandoff({ taskId: "T-G4", ownerSessionId: "owner-g4", childSessionId: "c-g4", runId: "r-g4", round: 1, skill: "co-fixer", reason: "timeout", readScene: false });
    const hid = String(req?.handoffId ?? "");
    await hub.suspendHandoff(hid, { reason: "timeout", interrupt: true });
    const bg = makeBgTasksStub();
    const susReg: any = await bg.service.suspendForHandoff({ taskId: "T-G4", handoffId: hid, actorSessionId: "owner-g4", runId: "r-g4" });
    let released = 0;
    let expired = 0;
    registerSuspendedRunRelease(hid, () => { released += 1; });
    // 先让记录停在 closing（close 端口持续失败、stopConfirmed=false）
    const first: any = await hub.closeHandoff(hid, { force: true, reason: "超时强停" });
    check("P4-G4 预置：close 端口持续失败 → 记录停在 closing / stopConfirmed=false；未释放 run、未 onExpired、任务侧 wait 仍在",
      susReg?.ok === true && first?.ok === false && hub.getRecord(hid)?.phase === "closing" && hub.getRecord(hid)?.stopConfirmed === false
      && released === 0 && expired === 0 && bg.getHandoffWait("T-G4")?.handoffId === hid,
      JSON.stringify({ ok: first?.ok, phase: hub.getRecord(hid)?.phase, stopConfirmed: hub.getRecord(hid)?.stopConfirmed, released, expired }));
    const closeAttemptsBeforeGuard = closeCalls.length;
    scheduleVerdictExpiryGuard(hub, hid, Date.now() - 1, () => {
      expired += 1;
      bg.service.expireHandoffWait("T-G4", hid);
    }, { retryMs: 5, maxRetryMs: 10, retryWindowMs: 80, takeoverGraceMs: 5000 });
    const gaveUp = await waitUntil(() => expired === 1 && released === 1, 1500);
    await sleep(80); // 超过退避周期：确认放弃后不再重试、不双释放
    const triesAfterGiveUp = closeCalls.length - closeAttemptsBeforeGuard;
    check("P4-G4 放弃重试仍出清：onExpired 恰 1 次（任务侧 wait 被清空）+ 释放 run 恰 1 次（不泄漏、不双释放），且放弃后不再重试 close",
      gaveUp && expired === 1 && released === 1 && bg.expired.length === 1 && bg.getHandoffWait("T-G4") === undefined
      && triesAfterGiveUp >= 1 && triesAfterGiveUp <= 12,
      JSON.stringify({ gaveUp, expired, released, expiredCalls: bg.expired.length, wait: bg.getHandoffWait("T-G4"), triesAfterGiveUp }));
    const recAfter: any = hub.getRecord(hid);
    check("P4-G4 放弃不冒充已停：hub 记录仍保留且 phase=closing、stopConfirmed=false（不写 closed、不写 stopConfirmed=true）",
      !gaveUp || (recAfter !== undefined && recAfter.phase === "closing" && recAfter.stopConfirmed === false),
      JSON.stringify({ phase: recAfter?.phase, stopConfirmed: recAfter?.stopConfirmed }));
  }

  // 4.7 (P5-c 接线) 容量满拒建（handoffId 以 "hof:capacity-full" 为前缀、每份回执唯一，未登记）：不丢现场、不强停，窄到期路径收口并释放 run
  // 旧缺口：beginHandoffStop 不读 request.record → terminal.record/summary 为空；通用的到期守卫 getRecord 恒 undefined → 永不释放。
  {
    const suspendCalls: any[] = [];
    const closeCalls: any[] = [];
    const hub: any = createBackgroundHandoffHub({
      unresponsiveWindowMs: 80,
      verdictBudgetMs: 250,
      maxRecords: 4, // resolvePositive 的下限：刚好占满 4 个活跃槽位
      sendInstruction: () => "msg-p5c",
      readSession: () => ({ events: [] }),
      suspend: (input: any) => { suspendCalls.push(input); },
      close: (input: any) => { closeCalls.push(input); },
    });
    // 先把容量占满（4 条活跃未 closed 记录 → pruneRecords 无可淘汰 → 拒建）
    const fills: any[] = [];
    for (let i = 0; i < 4; i++) {
      fills.push(await hub.requestHandoff({ taskId: "T-FILL-" + i, ownerSessionId: "owner-fill-" + i, childSessionId: "c-fill-" + i, runId: "r-fill-" + i, round: 1, skill: "co-fixer", reason: "timeout", readScene: false }));
    }
    const jobs = makeJobsStub();
    const bg = makeBgTasksStub();
    const expireCalls: Array<{ taskId: string; handoffId: string }> = [];
    const origExpire = bg.service.expireHandoffWait;
    bg.service.expireHandoffWait = (taskId: string, handoffId: string) => { expireCalls.push({ taskId, handoffId }); return origExpire(taskId, handoffId); };
    let disposeCalls = 0;
    let childSignal: AbortSignal | undefined;
    const h = makeHarness({
      hub,
      jobs: jobs.service,
      start: (norm: any) => {
        childSignal = norm.signal;
        return { id: "child-cap", result: new Promise<any>(() => {}), dispose() { disposeCalls += 1; } };
      },
    });
    const tool: any = createDelegateTool(h.ctx, () => [], { ...STALL_CFG(), backgroundTasks: bg.service });
    const exec: any = makeExec();
    exec.agent.session.header.id = "parent-handoff";
    await tool.execute({ skill: "co-fixer", prompt: "容量满拒建", background: true }, exec);
    await waitUntil(() => h.spawns.length === 1, 2000);
    triggerS1(h.ctx, "child-cap");
    const done: any = await withTimeout(jobs.started[0].done, 5000, "TIMEOUT");
    const detail = String(done?.detail ?? "");
    const result = String(done?.result ?? "");
    check("P5-c 预置：容量已占满（4/4 活跃记录）→ 本次拒建（合成交接号 hof:capacity-full… 前缀）未登记",
      fills.every((f) => f?.ok === true) && hub.getRecord("hof:capacity-full") === undefined
        && hub.listRecords().every((r: any) => !String(r.handoffId).startsWith("hof:capacity-full")) && hub.listRecords().length === 4,
      JSON.stringify({ fills: fills.map((f) => f?.ok), records: hub.listRecords().length }));
    check("P5-c 容量满拒建：done=timeout，detail 写明未强停（延后收口）+ 交接号 hof:capacity-full，不写「已挂起待主代理裁决」",
      done !== "TIMEOUT" && done?.status === "timeout" && detail.includes("hof:capacity-full") && detail.includes("有在途工具：未强停（挂起未确认，保留子会话与现场，按二次上限到期收口）") && !detail.includes("已挂起待主代理裁决（保留现场，不直接强停）"), detail.slice(0, 700));
    check("P5-c 拒建回执现场带入终态摘要：result 是 ≤1800B 的交接摘要（非空壳），含现场工具摘要，主代理可裁决",
      result.startsWith("【cohub 交接摘要") && utf8Bytes(result) <= TERMINAL_HANDOFF_SUMMARY_BYTES && result.includes("bash"), String(utf8Bytes(result)) + " | " + result.slice(0, 200));
    check("P5-c 拒建不丢现场也不强停：未调 suspend/close 端口、signal 未 abort、不 dispose、既有活跃记录原样保留（不挤占/不删除）",
      suspendCalls.length === 0 && closeCalls.length === 0 && childSignal?.aborted === false && disposeCalls === 0 && hub.listRecords().length === 4,
      JSON.stringify({ suspend: suspendCalls.length, close: closeCalls.length, aborted: childSignal?.aborted, disposeCalls, records: hub.listRecords().length }));
    // 窄到期路径：二次上限（250ms）到期后才中止整个 run 并释放保留的 run
    const stoppedLater = await waitUntil(() => childSignal?.aborted === true && disposeCalls === 1, 1500);
    await sleep(40);
    check("P5-c 未登记拒建的窄到期路径：到期收口（abort run + dispose 恰 1 次 + expireHandoffWait 恰 1 次），不登记合成回执、不二次释放",
      stoppedLater && disposeCalls === 1 && expireCalls.length === 1 && String(expireCalls[0]?.handoffId ?? "").startsWith("hof:capacity-full") && expireCalls[0]?.taskId === bg.prepared[0]?.taskId && hub.getRecord(String(expireCalls[0]?.handoffId ?? "")) === undefined && hub.getRecord("hof:capacity-full") === undefined && hub.listRecords().length === 4,
      JSON.stringify({ stoppedLater, disposeCalls, expireCalls, records: hub.listRecords().length }));
  }
}

{
  group("C6. 单发 delegate 主动取消先交接再停（后台：delegate_control / job_kill / 完成竞态 / teardown / 前台取消边界）");
  const FIVE_REPLY_DH = [
    "1. 已完成工作：D1-五项完成（单发已完成现场核对）",
    "2. 当前步骤：D1-五项步骤（单发正在整理收尾）",
    "3. 剩余事项：D1-五项剩余（单发仅剩测试）",
    "4. 文件与命令现场：D1-五项现场（单发改了 b.ts）",
    "5. 后续建议：D1-五项建议（单发先跑测试）",
  ].join("\n");
  const NO_STALL_CFG = { delegateRetry: { maxRetries: 0, retryDelayMs: 1, stall: { enabled: false } } };

  const makeJobsCancelDH = () => {
    const started: any[] = [];
    const service = {
      start(spec: any) {
        const record: any = { spec, doneSettled: undefined, cancelCalls: 0 };
        const handle = spec.run();
        record.handle = handle;
        record.done = handle.done.then((o: any) => { record.doneSettled = o; return o; });
        void record.done.catch(() => { /* 防无主拒绝 */ });
        record.producerCancel = (reason?: unknown) => {
          record.cancelCalls += 1;
          return handle.cancel(reason);
        };
        record.cancel = (reason?: unknown) => record.producerCancel(reason);
        started.push(record);
        record.jobId = "job-" + started.length;
        return record.jobId;
      },
      kill(id: any, _caller?: any, reason?: any) {
        const rec = started.find((r) => r.jobId === id);
        if (rec === undefined || rec.doneSettled !== undefined) return "already-finished";
        rec.producerCancel(reason);
        return "requested";
      },
    };
    return { service, started };
  };

  const makeHubCancelDH = (opts: {
    windowMs?: number;
    autoReply?: string;
    autoReplyChildId?: string;
    autoReplyDelayMs?: number;
    sendError?: Error;
    hangClose?: boolean;
  } = {}) => {
    const suspendCalls: any[] = [];
    const closeCalls: any[] = [];
    const sendCalls: any[] = [];
    const stages: string[] = [];
    const closedTexts: string[] = [];
    let hubRef: any;
    const hub: any = createBackgroundHandoffHub({
      unresponsiveWindowMs: opts.windowMs ?? 200,
      verdictBudgetMs: 60_000,
      sendInstruction: (input: any) => {
        sendCalls.push(input);
        if (opts.sendError !== undefined) throw opts.sendError;
        if (opts.autoReply !== undefined) {
          const childId = String(input?.childSessionId ?? input?.childId ?? "") || (opts.autoReplyChildId ?? "child-c1");
          const text = opts.autoReply;
          setTimeout(() => {
            hubRef.observeSessionEvent(childId, {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text }] } },
            });
          }, opts.autoReplyDelayMs ?? 20);
        }
        return "m-dh-" + sendCalls.length;
      },
      readSession: () => ({ events: [] }),
      suspend: (input: any) => { suspendCalls.push(input); },
      close: (input: any) => {
        closeCalls.push(input);
        if (opts.hangClose === true) return new Promise<void>(() => { /* 强停确认挂起 */ });
      },
    });
    hubRef = hub;
    const notifier = createBackgroundHandoffNotifier({ autoRetry: false, deliver: () => {} });
    notifier.on((notice: any) => {
      if (notice.stage === "closed") closedTexts.push(formatBackgroundHandoffNotice(notice));
    });
    const unsub = hub.subscribe((ev: any) => {
      const input = handoffEventToNoticeInput(ev, { summaryBytes: 4096 });
      if (input !== undefined) {
        stages.push(input.stage);
        notifier.notify(input);
      }
    });
    return {
      hub, suspendCalls, closeCalls, sendCalls, stages, closedTexts,
      dispose() { try { unsub(); } catch { /* ignore */ } notifier.dispose(); hub.dispose(); },
    };
  };

  const pendingRunDH = (childId: string, normSignal?: AbortSignal) => {
    const d = deferred();
    const run: any = {
      id: childId,
      result: d.promise,
      disposeCalls: 0,
      dispose() { run.disposeCalls += 1; d.resolve({ output: [{ type: "text", text: "ABORTED-FRAGMENT" }], stopReason: "aborted" }); },
    };
    normSignal?.addEventListener("abort", () => {
      d.resolve({ output: [{ type: "text", text: "ABORTED-FRAGMENT" }], stopReason: "aborted" });
    }, { once: true });
    return run;
  };

  const ownerAgentDH = (ctx: any) => ({
    id: "parent-handoff",
    session: { header: { ...makeSessionHeader({ delegationDepth: 0 }), id: "parent-handoff" } },
    ctx,
  });
  const execForDH = (agent: any, signal?: AbortSignal) =>
    makeToolRunContext({ agent, signal: signal ?? new AbortController().signal });

  // S1：B6 主用例 —— 单发后台取消（delegate_control cancel）+ 五项回复 → cancelled、closed、五项摘要、close 调/suspend 不调
  {
    const reg: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobs = makeJobsCancelDH();
    const hc = makeHubCancelDH({ windowMs: 5000, autoReply: FIVE_REPLY_DH, autoReplyChildId: "child-dh-s1" });
    const h = makeHarness({
      hub: hc.hub, jobs: jobs.service,
      start: (norm: any) => pendingRunDH("child-dh-s1", norm.signal),
    });
    const agent = ownerAgentDH(h.ctx);
    const tool: any = createDelegateTool(h.ctx, () => [], { ...NO_STALL_CFG, backgroundTasks: reg });
    const submit: any = await tool.execute({ skill: "co-fixer", prompt: "单发后台取消", background: true }, execForDH(agent));
    const spawned = await waitUntil(() => h.spawns.length === 1 && reg.list().length === 1, 1000);
    check("S1 前置：单发后台提交成功并 spawn 子代理", typeof submit === "string" && submit.includes("job-1") && spawned);
    const taskId = String(reg.list()[0]?.taskId ?? "");
    const control: any = createDelegateControlTool({}, { backgroundTasks: reg });
    const t0 = Date.now();
    const ctlRes: any = await withTimeout(control.execute({ action: "cancel", taskId }, execForDH(agent)), 2000, { ok: false, code: "TIMEOUT" });
    const done: any = await withTimeout(jobs.started[0].done, 3000, "TIMEOUT");
    const elapsed = Date.now() - t0;
    const rec: any = hc.hub.listRecords().find((r: any) => r.reason === "cancel");
    const textS1 = hc.closedTexts[hc.closedTexts.length - 1] ?? "";
    check("S1 delegate_control cancel 返回 ok:true，单发 done 结算 killed（远小于 5s 窗口）",
      ctlRes?.ok === true && done !== "TIMEOUT" && done?.status === "killed" && elapsed < 3000,
      JSON.stringify({ ctl: ctlRes, status: done?.status, elapsed }));
    check("S1 控制表终态为 cancelled（不是 timeout），非 completed 无可读 resultRef",
      reg.get(taskId)?.state === "cancelled" && (await reg.readResult(taskId, 0, 64)) === undefined);
    check("S1 交接记录 closed、closeHandoff 端口恰调 1 次、suspendHandoff 端口 0 次、子代理 signal 被中止",
      rec?.phase === "closed" && rec?.stopConfirmed === true && hc.closeCalls.length === 1
      && hc.suspendCalls.length === 0 && hc.sendCalls.length === 1 && h.spawns[0]?.norm.signal?.aborted === true);
    check("S1 closed 摘要含五项标签与五项具体内容，尾注标明按 cancelled 结算",
      ["交接·已完成工作", "交接·当前步骤", "交接·剩余事项", "交接·文件与命令现场", "交接·后续建议"].every((l) => textS1.includes(l))
      && ["D1-五项完成", "D1-五项步骤", "D1-五项剩余", "D1-五项现场", "D1-五项建议"].every((v) => textS1.includes(v))
      && textS1.includes("主动取消已收口") && textS1.includes("任务按 cancelled 结算"));
    check("S1 交接文本未被当作成功正文返回（done 无含五项的 result）",
      done === "TIMEOUT" || done.result === undefined || !String(done.result).includes("D1-五项完成"));
    hc.dispose();
  }

  // S2：单发取消 + 子代理不回复 → 短窗口到期强停仍推出现场/缺项摘要，终态 cancelled
  {
    const reg: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobs = makeJobsCancelDH();
    const hc = makeHubCancelDH({ windowMs: 120 });
    const h = makeHarness({
      hub: hc.hub, jobs: jobs.service,
      start: (norm: any) => pendingRunDH("child-dh-s2", norm.signal),
    });
    const agent = ownerAgentDH(h.ctx);
    const tool: any = createDelegateTool(h.ctx, () => [], { ...NO_STALL_CFG, backgroundTasks: reg });
    await tool.execute({ skill: "co-fixer", prompt: "单发不回复取消", background: true }, execForDH(agent));
    await waitUntil(() => h.spawns.length === 1 && reg.list().length === 1, 1000);
    await waitUntil(() => String(reg.list()[0]?.childSessionId ?? "") === "child-dh-s2", 500);
    const taskId = String(reg.list()[0]?.taskId ?? "");
    const t0 = Date.now();
    await reg.cancel({ taskId, actorSessionId: "parent-handoff", reason: "单发不回复取消" });
    const done: any = await withTimeout(jobs.started[0].done, 2000, "TIMEOUT");
    const elapsed = Date.now() - t0;
    const rec: any = hc.hub.listRecords().find((r: any) => r.reason === "cancel");
    const textS2 = hc.closedTexts[hc.closedTexts.length - 1] ?? "";
    check("S2 不回复时等短窗口到期强停（≥100ms 且 <2000ms）→ done killed / 控制表 cancelled",
      done !== "TIMEOUT" && done?.status === "killed" && elapsed >= 100 && elapsed < 2000 && reg.get(taskId)?.state === "cancelled",
      JSON.stringify({ status: done?.status, state: reg.get(taskId)?.state, elapsed }));
    check("S2 窗口到期后仍推出现场摘要（含缺项标注 + cancelled 尾注），hub closed 不挂起",
      rec?.phase === "closed" && rec?.reportMissing === true && hc.suspendCalls.length === 0
      && textS2.includes("（未收到，缺项）") && textS2.includes("主动取消已收口"));
    hc.dispose();
  }

  // S3：单发两条取消入口 —— job_kill 单独走交接；job_kill + delegate_control 并发只交接一次
  {
    const regA: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobsA = makeJobsCancelDH();
    const hcA = makeHubCancelDH({ windowMs: 5000, autoReply: FIVE_REPLY_DH, autoReplyChildId: "child-dh-s3a" });
    const hA = makeHarness({ hub: hcA.hub, jobs: jobsA.service, start: (norm: any) => pendingRunDH("child-dh-s3a", norm.signal) });
    const agentA = ownerAgentDH(hA.ctx);
    const toolA: any = createDelegateTool(hA.ctx, () => [], { ...NO_STALL_CFG, backgroundTasks: regA });
    await toolA.execute({ skill: "co-fixer", prompt: "job_kill 取消", background: true }, execForDH(agentA));
    await waitUntil(() => hA.spawns.length === 1 && regA.list().length === 1, 1000);
    await waitUntil(() => String(regA.list()[0]?.childSessionId ?? "") === "child-dh-s3a", 500);
    const taskIdA = String(regA.list()[0]?.taskId ?? "");
    const killRes = jobsA.service.kill("job-1", "parent-handoff");
    const doneA: any = await withTimeout(jobsA.started[0].done, 3000, "TIMEOUT");
    check("S3-1 宿主 job_kill（jobs.kill → producer.cancel）单独触发交接并结算 killed/cancelled",
      killRes === "requested" && doneA?.status === "killed" && regA.get(taskIdA)?.state === "cancelled"
      && hcA.sendCalls.length === 1 && hcA.closeCalls.length === 1 && hcA.suspendCalls.length === 0
      && (hcA.closedTexts[hcA.closedTexts.length - 1] ?? "").includes("D1-五项完成"));
    hcA.dispose();

    const regB: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobsB = makeJobsCancelDH();
    const hcB = makeHubCancelDH({ windowMs: 5000, autoReply: FIVE_REPLY_DH, autoReplyChildId: "child-dh-s3b", autoReplyDelayMs: 60 });
    const hB = makeHarness({ hub: hcB.hub, jobs: jobsB.service, start: (norm: any) => pendingRunDH("child-dh-s3b", norm.signal) });
    const agentB = ownerAgentDH(hB.ctx);
    const toolB: any = createDelegateTool(hB.ctx, () => [], { ...NO_STALL_CFG, backgroundTasks: regB });
    await toolB.execute({ skill: "co-fixer", prompt: "双入口重入", background: true }, execForDH(agentB));
    await waitUntil(() => hB.spawns.length === 1 && regB.list().length === 1, 1000);
    await waitUntil(() => String(regB.list()[0]?.childSessionId ?? "") === "child-dh-s3b", 500);
    const taskIdB = String(regB.list()[0]?.taskId ?? "");
    const controlB: any = createDelegateControlTool({}, { backgroundTasks: regB });
    const [killB] = await Promise.all([
      Promise.resolve(jobsB.service.kill("job-1", "parent-handoff")),
      controlB.execute({ action: "cancel", taskId: taskIdB }, execForDH(agentB)),
      Promise.resolve(jobsB.started[0].producerCancel()),
    ]);
    const doneB: any = await withTimeout(jobsB.started[0].done, 3000, "TIMEOUT");
    check("S3-2 job_kill 与 delegate_control cancel 重入只交接一次（send=1, close=1），终态 cancelled",
      killB === "requested" && doneB?.status === "killed" && regB.get(taskIdB)?.state === "cancelled"
      && hcB.sendCalls.length === 1 && hcB.closeCalls.length === 1 && hcB.suspendCalls.length === 0);
    hcB.dispose();
  }

  // S4：单发已完成按 completed 不抢占；result completed 但 body 未完成（saveText 挂起）→ 取消赢
  {
    // S4-1 body 已 completed 后再取消 → completed 不变、不发起交接
    const regA: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobsA = makeJobsCancelDH();
    const hcA = makeHubCancelDH({ windowMs: 5000 });
    const hA = makeHarness({
      hub: hcA.hub, jobs: jobsA.service,
      start: () => ({ id: "child-dh-s4a", result: Promise.resolve({ output: [{ type: "text", text: "S4-1-正常成功正文" }], stopReason: "completed" }), dispose() {} }),
    });
    const agentA = ownerAgentDH(hA.ctx);
    const toolA: any = createDelegateTool(hA.ctx, () => [], { ...NO_STALL_CFG, backgroundTasks: regA });
    await toolA.execute({ skill: "co-fixer", prompt: "已完成单发", background: true }, execForDH(agentA));
    await withTimeout(jobsA.started[0].done, 2000, "TIMEOUT");
    const taskIdA = String(regA.list({ includeTerminal: true })[0]?.taskId ?? "");
    await waitUntil(() => regA.get(taskIdA)?.state === "completed", 1000);
    jobsA.started[0].producerCancel();
    await sleep(30);
    await regA.cancel({ taskId: taskIdA, actorSessionId: "parent-handoff", reason: "迟到取消" });
    check("S4-1 单发已完成后再取消（job_kill + service.cancel）：completed 不被抢占、不发起交接",
      regA.get(taskIdA)?.state === "completed" && jobsA.started[0].doneSettled?.status === "completed"
      && hcA.hub.listRecords().length === 0 && hcA.sendCalls.length === 0
      && String(jobsA.started[0].doneSettled?.result ?? "").includes("S4-1-正常成功正文"));
    hcA.dispose();

    // S4-2 子代理 result 已 completed 但预算落盘 saveText 挂起（body 未完成）→ 取消交接后按 cancelled 结算
    const LONG_S4 = "S4-2-超长正文触发预算落盘".repeat(40);
    let saveCalls = 0;
    let releaseSave: (v: any) => void = () => {};
    const saveP = new Promise<any>((resolve) => { releaseSave = resolve; });
    const regB: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobsB = makeJobsCancelDH();
    const hcB = makeHubCancelDH({ windowMs: 5000, autoReply: FIVE_REPLY_DH, autoReplyChildId: "child-dh-s4b", autoReplyDelayMs: 15 });
    const hB = makeHarness({
      hub: hcB.hub, jobs: jobsB.service,
      spillStore: { saveText: () => { saveCalls += 1; return saveP; } },
      start: (norm: any) => {
        norm.signal?.addEventListener("abort", () => {}, { once: true });
        return { id: "child-dh-s4b", result: Promise.resolve({ output: [{ type: "text", text: LONG_S4 }], stopReason: "completed" }), dispose() {} };
      },
    });
    const agentB = ownerAgentDH(hB.ctx);
    const toolB: any = createDelegateTool(hB.ctx, () => [], {
      ...NO_STALL_CFG, backgroundTasks: regB, resultBudget: { enabled: true, maxChars: 200 },
    });
    await toolB.execute({ skill: "co-fixer", prompt: "saveText 挂起单发", background: true }, execForDH(agentB));
    const saveEntered = await waitUntil(() => saveCalls === 1, 1000);
    check("S4-2 前置区分成立：子代理 result 已 completed 且进入 saveText，整项 body 尚未结算",
      saveEntered && jobsB.started[0].doneSettled === undefined);
    const taskIdB = String(regB.list()[0]?.taskId ?? "");
    await regB.cancel({ taskId: taskIdB, actorSessionId: "parent-handoff", reason: "saveText 挂起取消" });
    const doneB: any = await withTimeout(jobsB.started[0].done, 2500, "TIMEOUT");
    check("S4-2 result completed 但 body 未完成 → 取消先交接再停（send=1, close=1）结算 killed/cancelled",
      doneB !== "TIMEOUT" && doneB?.status === "killed" && regB.get(taskIdB)?.state === "cancelled"
      && hcB.sendCalls.length === 1 && hcB.closeCalls.length === 1 && hcB.suspendCalls.length === 0,
      JSON.stringify({ status: doneB?.status, state: regB.get(taskIdB)?.state, send: hcB.sendCalls.length }));
    releaseSave({ locator: "spill://dh-late-s4", bytes: 4096, retrievalHint: "late" });
    await sleep(50);
    check("S4-2 迟到 saveText 完成后终态仍 cancelled、无可读 resultRef",
      regB.get(taskIdB)?.state === "cancelled" && jobsB.started[0].doneSettled?.status === "killed"
      && (await regB.readResult(taskIdB, 0, 64)) === undefined);
    hcB.dispose();
  }

  // S5：teardown / owner 释放立即停（不等 10s 窗口；user 取消在途遇 teardown 也不被挂起的 close 拖住）
  {
    check("S5-0 默认无响应窗口常量为 10 秒", DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS === 10_000);
    // S5-1 producer.cancel("owner disposed")（宿主 owner 释放直调 job.cancel）→ 立即停、不发交接
    const regA: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobsA = makeJobsCancelDH();
    const hcA = makeHubCancelDH({ windowMs: DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS, hangClose: true });
    const hA = makeHarness({ hub: hcA.hub, jobs: jobsA.service, start: (norm: any) => pendingRunDH("child-dh-s5a", norm.signal) });
    const agentA = ownerAgentDH(hA.ctx);
    const toolA: any = createDelegateTool(hA.ctx, () => [], { ...NO_STALL_CFG, backgroundTasks: regA });
    await toolA.execute({ skill: "co-fixer", prompt: "owner 释放单发", background: true }, execForDH(agentA));
    await waitUntil(() => hA.spawns.length === 1, 1000);
    const tA = Date.now();
    jobsA.started[0].producerCancel("owner disposed");
    const doneA: any = await withTimeout(jobsA.started[0].done, 1500, "TIMEOUT");
    const elapsedA = Date.now() - tA;
    check("S5-1 单发 job.cancel('owner disposed') teardown → <500ms 立即结算 killed、不发 10s 窗口交接、不挂起",
      doneA !== "TIMEOUT" && doneA?.status === "killed" && elapsedA < 500 && hcA.sendCalls.length === 0 && hcA.suspendCalls.length === 0,
      JSON.stringify({ status: doneA?.status, elapsed: elapsedA, send: hcA.sendCalls.length }));
    hcA.dispose();

    // S5-2 releaseSession（owner-released）→ 立即停
    const regB: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobsB = makeJobsCancelDH();
    const hcB = makeHubCancelDH({ windowMs: DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS });
    const hB = makeHarness({ hub: hcB.hub, jobs: jobsB.service, start: (norm: any) => pendingRunDH("child-dh-s5b", norm.signal) });
    const agentB = ownerAgentDH(hB.ctx);
    const toolB: any = createDelegateTool(hB.ctx, () => [], { ...NO_STALL_CFG, backgroundTasks: regB });
    await toolB.execute({ skill: "co-fixer", prompt: "releaseSession 单发", background: true }, execForDH(agentB));
    await waitUntil(() => hB.spawns.length === 1 && regB.list()[0]?.jobId !== undefined, 1000);
    const tB = Date.now();
    await regB.releaseSession(String(regB.list()[0]?.ownerSessionId ?? "parent-handoff")).catch(() => undefined);
    const doneB: any = await withTimeout(jobsB.started[0].done, 1500, "TIMEOUT");
    const elapsedB = Date.now() - tB;
    check("S5-2 单发 releaseSession（owner-released）→ <800ms 立即停（不等 10s 窗口）、不挂起",
      doneB !== "TIMEOUT" && doneB?.status === "killed" && elapsedB < 800 && hcB.suspendCalls.length === 0,
      JSON.stringify({ status: doneB?.status, elapsed: elapsedB }));
    hcB.dispose();

    // S5-3 user 取消交接在途（窗口 10s、close 端口挂起）→ 父轮 teardown（abort）→ <500ms killed
    const regC: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobsC = makeJobsCancelDH();
    const hcC = makeHubCancelDH({ windowMs: DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS, hangClose: true });
    const hC = makeHarness({ hub: hcC.hub, jobs: jobsC.service, start: (norm: any) => pendingRunDH("child-dh-s5c", norm.signal) });
    const agentC = ownerAgentDH(hC.ctx);
    const parentAc = new AbortController();
    const toolC: any = createDelegateTool(hC.ctx, () => [], { ...NO_STALL_CFG, backgroundTasks: regC });
    await toolC.execute({ skill: "co-fixer", prompt: "单发在途遇 teardown", background: true }, execForDH(agentC, parentAc.signal));
    await waitUntil(() => hC.spawns.length === 1 && String(regC.list()[0]?.childSessionId ?? "") === "child-dh-s5c", 1000);
    const taskIdC = String(regC.list()[0]?.taskId ?? "");
    const cancelPC = regC.cancel({ taskId: taskIdC, actorSessionId: "parent-handoff", reason: "先 user 取消" }).catch(() => undefined);
    const reportingC = await waitUntil(() => hcC.hub.listRecords().some((r: any) => r.reason === "cancel" && r.phase === "reporting"), 1000);
    const tC = Date.now();
    parentAc.abort();
    const doneC: any = await withTimeout(jobsC.started[0].done, 1500, "TIMEOUT");
    const elapsedC = Date.now() - tC;
    await cancelPC;
    check("S5-3 单发 user 取消在途遇父轮 teardown → <500ms 立即结算 killed（不等 10s 窗口、不等挂起 close、不 suspend）",
      reportingC && doneC !== "TIMEOUT" && doneC?.status === "killed" && elapsedC < 500 && hcC.suspendCalls.length === 0,
      JSON.stringify({ reportingC, status: doneC?.status, elapsed: elapsedC }));
    hcC.dispose();
  }

  // S6：A2 前台（background:false）取消边界 —— 非后台 job，不走 cancel 交接，父轮 abort 立即停止且不当成功正文
  {
    const hub = makeHubCancelDH({ windowMs: 5000 });
    const jobs = makeJobsCancelDH();
    let fgChildSignal: any;
    const h = makeHarness({
      hub: hub.hub, jobs: jobs.service,
      start: (norm: any) => {
        fgChildSignal = norm.signal;
        return pendingRunDH("child-dh-fg", norm.signal);
      },
    });
    const agent = ownerAgentDH(h.ctx);
    const fgAc = new AbortController();
    const tool: any = createDelegateTool(h.ctx, () => [], { ...NO_STALL_CFG, backgroundTasks: undefined });
    const p = tool.execute({ skill: "co-fixer", prompt: "前台 delegate 取消边界", background: false }, execForDH(agent, fgAc.signal))
      .then((v: any) => ({ kind: "resolved", v }), (e: any) => ({ kind: "rejected", e: String(e?.message ?? e) }));
    const startedOk = await waitUntil(() => h.spawns.length === 1, 1000);
    fgAc.abort();
    const out: any = await withTimeout(p, 1500, { kind: "timeout" });
    check("S6 前置：前台 delegate 子代理已 spawn 且未创建后台 job", startedOk && fgAc.signal.aborted && jobs.started.length === 0);
    check("S6 前台取消（exec.signal abort）立即停子代理并在 1.5s 内落定（不把取消当 completed 正文、不走后台交接）",
      fgChildSignal?.aborted === true && out.kind !== "timeout"
      && !JSON.stringify(out).includes("D1-五项完成") && !JSON.stringify(out).includes("S1 已完成"),
      JSON.stringify(out).slice(0, 200));
    check("S6 前台取消未调用 suspend、未产生 reason=cancel 的后台取消交接",
      hub.suspendCalls.length === 0 && hub.hub.listRecords().every((r: any) => r.reason !== "cancel"));
    hub.dispose();
  }
}

console.log("");
const allOk = fail === 0;
console.log("结果: " + pass + " PASS / " + fail + " FAIL");
console.log(allOk ? "✅ 全部 PASS" : "❌ 存在 FAIL");
process.exit(allOk ? 0 : 1);
