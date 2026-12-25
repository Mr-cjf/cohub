// dsh-cohub/test/batch-background.ts —— delegate_batch 固定后台提交门禁（schema 无 background 参数）
//
// 覆盖（对应 src/delegate_batch.ts 的 submitBackgroundBatch / DelegateBatchResult.status="submitted"）：
//   ① 固定后台：schema 仅接受 tasks（无 background 参数）；缺省、绕过 schema 显式传 background:false / true
//      → 一律忽略旧参数并走后台提交：每个合法 task 各注册 1 个独立 job，**立即返回**（返回时 job 均未结算）；
//      返回文本/结构体只写「已提交」，并给出 job_output / job_kill 用法；
//   ③ 逐项独立：部分无效（skill 写错 / 粒度超限）不启动 job；部分 jobs.start 失败（容量满）
//      只让该项 error，其它已提交 job 不被取消、不被重启；
//   ④ jobs 服务缺失 / owner 无法解析 → 逐项 error，**绝不回退前台**（spawn 次数恒为 0），
//      即使绕过 schema 传 background:false 也一样；
//   ⑤ 生命周期：job 正常完成（done → completed，结果可读）、单项超时（done → failed 含「超时」，
//      dispose 已调用、无遗留 timer）、job_kill（done → killed）、父轮 abort（done → killed）、
//      「提交返回不结束后台任务」（返回后 cancel 从未被调用，done 仍能完成）；
//   ⑥ 事件：envelope 只到 submitted / job-error，绝不把提交当 completed。
//
// 定位：jobs 服务用契约桩（start(spec) → jobId，spec.run() 返回 {cancel, done}），
//       子代理用 ctx.subagents.startActivation 桩。离线、不触网络、不触用户配置、不写盘。
// 用法：node test/batch-background.ts（node >= 24 类型剥离）
import { createDelegateBatchTool } from "../src/delegate_batch.ts";
import { createDelegateControlTool } from "../src/delegate-control.ts";
import {
  createBackgroundHandoffHub,
  createHostHandoffPorts,
  registerSuspendedRunRelease,
  COHUB_BACKGROUND_HANDOFF_SERVICE,
  TERMINAL_HANDOFF_SUMMARY_BYTES,
  DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS,
  handoffEventToNoticeInput,
} from "../src/background-handoff.ts";
import { formatBackgroundHandoffNotice, createBackgroundHandoffNotifier } from "../src/background-notice.ts";
import { scheduleVerdictExpiryGuard } from "../src/delegate.ts";
import { createBackgroundTaskRegistry } from "../src/background-tasks.ts";

/** 收集无主拒绝：取消 / 超时 / 孤儿清理都必须有主 */
const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => { unhandled.push(reason); });

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}
function group(title: string) {
  console.log("===== " + title + " =====");
}

/** 子代理桩的返回形状（只复刻 src 真正读取的字段） */
type StubOutcome = { output: Array<{ type: string; text: string }>; stopReason: string; diagnostic?: string };
const COMPLETED = (text: string): StubOutcome => ({ output: [{ type: "text", text }], stopReason: "completed" });

/** jobs 服务契约桩：start(spec) 立刻执行 spec.run()（与 jobs-local 的 producer 启动语义一致） */
function makeJobsService(
  options: { failWith?: string; skipId?: boolean; throwAfterRun?: string } = {},
) {
  const started: any[] = [];
  const service = {
    start(spec: any) {
      if (options.failWith !== undefined) throw new Error(options.failWith);
      const record: any = { spec, cancelCalls: 0 };
      const handle = spec.run();
      record.done = handle.done;
      record.cancel = () => { record.cancelCalls += 1; handle.cancel(); };
      started.push(record);
      // 「run() 已被执行、start 仍失败」的最坏形状：没有 jobId → 没人能 cancel → 必须由本工具自己清理
      if (options.throwAfterRun !== undefined) throw new Error(options.throwAfterRun);
      return options.skipId === true ? undefined : "job-" + started.length;
    },
  };
  return { service, started };
}

/** 有界等待：轮询直到条件成立，超时返回 false（绝不做长 sleep，全部 ≤timeoutMs） */
async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(r => setTimeout(r, 2));
  }
  return predicate();
}

/** 有界竞速：promise 在 ms 内结算返回其值，否则返回 "TIMEOUT" 哨兵（用于「及时结算」断言） */
async function settleWithin(promise: Promise<any>, ms = 200): Promise<any> {
  return await Promise.race([
    promise,
    new Promise<"TIMEOUT">(resolve => setTimeout(() => resolve("TIMEOUT"), ms)),
  ]);
}

/**
 * 造一套可驱动的 harness：
 *  - `exec.agent.ctx.get("jobs")` 返回 jobs 桩（src 走 owner.ctx 优先解析，绝不直读 ctx.jobs）；
 *  - startActivation 桩按 `respond(spawnNo)` 决定结果；`settleOnAbort` 时响应 signal.abort；
 *  - `routes` 可注入（用来构造「第 2 项 getRoutes 抛错」的隔离回归）；
 *  - `exec.signal` 的 abort 监听器**真实计数**（add/remove 各自计量）——用于替换原来
 *    「listener 已 detach」那种只看 result 的假断言。
 */
function makeHarness(options: {
  respond?: (spawnNo: number) => StubOutcome | Promise<StubOutcome>;
  jobs?: { service: any; started: any[] } | null;
  config?: any;
  settings?: any;
  delayMs?: number;
  /** 按 spawn 序号决定启动回执延迟（覆盖 delayMs；返回 undefined = 不延迟）——M1 迟到 receipt 用例 */
  delayMsFor?: (spawnNo: number) => number | undefined;
  settleOnAbort?: boolean;
  agent?: any;
  routes?: () => any;
  /** 覆盖 ctx.llm（用来构造「路由解析（listModels）永不结算」的场景） */
  llm?: any;
  /** startActivation 永不返回（挂死在「启动」阶段的 job） */
  startHangs?: boolean;
  /** spillStore 桩：超预算时 budgetSubagentResult 会经它调 saveText 落盘（可返回永不结算的 promise） */
  spillStore?: any;
  /** abort 时子代理 result **同步 reject**（而不是 resolve aborted）——归因优先级回归用 */
  rejectOnAbort?: boolean;
  /** dispose 时**同步** reject 自己的 result——「迟到句柄先挂消费再释放」回归用 */
  rejectResultOnDispose?: boolean;
  /** 只对指定 spawn 序号启用 rejectResultOnDispose（其余句柄按正常 respond 结算） */
  rejectResultOnDisposeFor?: (spawnNo: number) => boolean;
  /**
   * 观测 / 装饰每个子代理句柄。
   * 用例 14 用它把 job cancel 精确排进「receipt 回调已执行、raceInterrupt 续体尚未恢复」的微任务间隙。
   */
  onHandle?: (handle: any, spawnNo: number) => void;
  /** M1：交接协调器桩（真 hub）——同时经 ctx.get 与 agent.ctx.get 的 COHUB_BACKGROUND_HANDOFF_SERVICE 通道暴露 */
  hub?: any;
} = {}) {
  const spawns: number[] = [];
  const disposals: number[] = [];
  const prompts: string[] = [];
  const envelopes: any[] = [];
  const nudgeCalls: any[] = [];
  const ctx: any = {
    logger: { info: () => {}, warn: () => {} },
    llm: options.llm ?? { listProviders: () => [], models: () => [], listModels: async () => [] },
    // 插件 ctx 的 get 通道：result-budget 用它取 spillStore（未注入桩时返回 undefined）
    get(name: string) {
      if (name === "spillStore") return options.spillStore;
      if (name === COHUB_BACKGROUND_HANDOFF_SERVICE) return options.hub;
      return undefined;
    },
    subagents: {
      async startActivation(spec: any) {
        if (!spec?.parent || !spec?.prompt) {
          throw new Error("startActivation spec 必须双写顶层 parent/prompt");
        }
        spawns.push(spawns.length + 1);
        const blocks: any[] = Array.isArray(spec.prompt) ? spec.prompt : [];
        prompts.push(blocks.map((b: any) => String(b?.text ?? "")).join("\n"));
        if (options.startHangs === true) {
          // 永不返回的「启动」：调用方必须在整项墙钟截止处收口，绝不能被它挂死
          return await new Promise<any>(() => { /* 永不结算 */ });
        }
        const no = spawns.length;
        const waitMs = options.delayMsFor !== undefined ? options.delayMsFor(no) : options.delayMs;
        if (waitMs !== undefined) await new Promise(r => setTimeout(r, waitMs));
        const signal: AbortSignal | undefined = spec?.signal;
        let result: Promise<any>;
        let rejectSelf: ((error: unknown) => void) | undefined;
        const produced = options.respond ? options.respond(no) : COMPLETED("STUB-OUT-" + no);
        if (options.settleOnAbort === true && signal !== undefined) {
          result = new Promise((resolve, reject) => {
            const onAbort = () => {
              if (options.rejectOnAbort === true) {
                // **同步** reject：race 的工作分支会先于 interrupt 分支结算，归因必须仍按中断原因
                const aborted = new Error("AbortError: 子代理被 signal 中止");
                aborted.name = "AbortError";
                reject(aborted);
                return;
              }
              resolve({ output: [], stopReason: "aborted" });
            };
            if (signal.aborted) { onAbort(); return; }
            signal.addEventListener("abort", onAbort, { once: true });
            void Promise.resolve(produced).then(resolve, reject);
          });
        } else if (options.rejectResultOnDisposeFor !== undefined ? options.rejectResultOnDisposeFor(no) === true : options.rejectResultOnDispose === true) {
          result = new Promise((_, reject) => { rejectSelf = reject; });
        } else {
          result = Promise.resolve(produced);
        }
        const handle: any = {
          childId: "bg" + no,
          messageId: "msg-bg" + no,
          result,
          async dispose() {
            disposals.push(no);
            // dispose **同步** reject 自己的 result：调用方必须先挂好拒绝消费，否则就是无主拒绝
            rejectSelf?.(new Error("AbortError: dispose 后子代理结果被丢弃"));
          },
        };
        options.onHandle?.(handle, no);
        return handle;
      },
    },
  };
  const jobs = options.jobs === undefined ? makeJobsService() : options.jobs;
  const agentCtx: any = {
    get(name: string) {
      if (name === "jobs" && jobs !== null) return jobs.service;
      if (name === COHUB_BACKGROUND_HANDOFF_SERVICE) return options.hub;
      return undefined;
    },
  };
  const agent = options.agent ?? {
    id: "p-bg",
    ctx: agentCtx,
    // header.id 是 spill 落盘的会话归属（resolveOwnerSessionId 只认它）
    session: { header: { delegationDepth: 0, id: "sess-bg" } },
  };
  const controller = new AbortController();
  // 真实监听器计量：src 会 addEventListener("abort", …) 并承诺 job 结算后 removeEventListener
  const listenerCounts = { add: 0, remove: 0 };
  const rawAdd = controller.signal.addEventListener.bind(controller.signal);
  const rawRemove = controller.signal.removeEventListener.bind(controller.signal);
  (controller.signal as any).addEventListener = (...args: any[]) => {
    if (args[0] === "abort") listenerCounts.add += 1;
    return (rawAdd as any)(...args);
  };
  (controller.signal as any).removeEventListener = (...args: any[]) => {
    if (args[0] === "abort") listenerCounts.remove += 1;
    return (rawRemove as any)(...args);
  };
  const exec: any = {
    agent,
    signal: controller.signal,
    onBatchEvents: (envelope: any) => { envelopes.push(envelope); },
    deferContext: (m: any) => { nudgeCalls.push(m); },
  };
  const tool: any = createDelegateBatchTool(
    ctx,
    options.routes ?? (() => []),
    options.config ?? {},
    options.settings === undefined ? undefined : () => options.settings,
  );
  return {
    tool, exec, ctx, controller, jobs: jobs === null ? null : jobs,
    spawned: spawns, disposals, prompts, envelopes, nudgeCalls, listenerCounts,
  };
}

/** 让已注册的 job 结果链推进（等 done 结算） */
async function settle(record: any): Promise<any> {
  return await record.done;
}

/** 映射 results：id → 条目 */
function byId(results: any[]): Record<string, any> {
  const out: Record<string, any> = {};
  for (const r of results) out[String(r.id)] = r;
  return out;
}

async function main() {
  // ── 用例 0：schema 门禁 —— 公开 delegate_batch 只有后台，parameters 不再暴露 background ──
  {
    group("用例 0：schema 无 background 参数，仅 tasks");
    const h = makeHarness();
    check("工具名 delegate_batch", h.tool.name === "delegate_batch");
    const props = h.tool.parameters?.properties ?? {};
    // M1：顶层新增可选 fromHandoffId（裁决后接手重派）；仍无 background、tasks 仍是唯一必填。
    check("parameters 仅含 tasks 与可选 fromHandoffId（无 background）",
      JSON.stringify(Object.keys(props)) === JSON.stringify(["tasks", "fromHandoffId"]));
    check("background 不在 parameters.properties", !Object.prototype.hasOwnProperty.call(props, "background"));
    check("tasks 为必填数组（根级 required 数组含 tasks）",
      props.tasks?.type === "array" && Array.isArray(h.tool.parameters?.required)
      && h.tool.parameters.required.length === 1 && h.tool.parameters.required[0] === "tasks");
    check("任务项 properties 仍只有 id/skill/prompt/scope",
      JSON.stringify(Object.keys(props.tasks?.items?.properties ?? {})) === JSON.stringify(["id", "skill", "prompt", "scope"]));
    check("任务项 additionalProperties:false（多余字段仍被参数校验拒绝）",
      props.tasks?.items?.additionalProperties === false);
    const skillDesc = String(props.tasks?.items?.properties?.skill?.description ?? "");
    check("skill 说明不把静态内置名单写死为唯一合法值（无「选 1」/「合法值」措辞）",
      skillDesc.includes("常用内置角色") && skillDesc.includes("静态名称提示")
      && !/选\s*1/.test(skillDesc) && !skillDesc.includes("唯一合法值")
      && !/其余\s*\d+\s*个/.test(skillDesc));
    check("skill 说明以运行时快照与当前团队为准并允许已注册自定义角色",
      skillDesc.includes("运行时角色快照") && skillDesc.includes("当前团队名单")
      && skillDesc.includes("config.customRoles") && skillDesc.includes("config.disabledSkills")
      && skillDesc.includes("activeTeam") && skillDesc.includes("co-orchestrator"));
    check("skill 说明保留内置名称提示（含 co-oracle / co-fixer / co-team-member）",
      skillDesc.includes("co-oracle") && skillDesc.includes("co-fixer") && skillDesc.includes("co-team-member"));
    const desc = String(h.tool.description ?? "");
    check("描述声明固定后台且不提供前台内联", desc.includes("固定后台") && desc.includes("不提供前台内联"));
    check("描述回执以完成通知为主、禁定时轮询且不推荐 wait:true",
      desc.includes("完成通知") && desc.includes("禁止定时轮询")
      && !/wait\s*:\s*true/.test(desc));
    check("描述统一取回口径：已内联完整正文直接使用 / 缺正文 job_output 一次 / 被裁剪受管任务 delegate_control result 按 nextOffset 分页",
      desc.includes("通知已内联完整正文时直接使用") && desc.includes("缺正文时再按该任务返回的 jobId 用 job_output({ job_id }) 非阻塞读一次")
      && desc.includes("被裁剪的受管任务凭 jobId 用 delegate_control({ action: \"result\", jobId })")
      && desc.includes("按 nextOffset 分页续读"));
    const control = createDelegateControlTool({}, { backgroundTasks: {} as any });
    const controlDesc = String(control?.description ?? "");
    check("delegate_control 描述同口径：已内联完整正文直接使用 / 缺正文 job_output 一次 / 被裁剪受管任务 result 按 nextOffset 分页",
      controlDesc.includes("通知已内联完整正文时直接使用，不重复读") && controlDesc.includes("缺正文时才按 jobId 用 job_output 非阻塞读一次")
      && controlDesc.includes("result 只对被裁剪的受管任务按需调用") && controlDesc.includes("按 nextOffset 分页续读")
      && controlDesc.includes("不重复读已取到的段"));
  }

  // ── 用例 1：缺省即后台；绕过 schema 的 legacy background 参数一律忽略并固定后台 ──
  {
    group("用例 1：省略 background → 默认后台提交（返 jobId，不等结果）");
    const h = makeHarness({ delayMs: 1 });
    const text: string = await h.tool.execute(
      { tasks: [{ id: "a", skill: "co-fixer", prompt: "改一处" }] },
      h.exec,
    );
    check("缺省走后台：jobs.start 被调用 1 次", h.jobs!.started.length === 1);
    check("立即返回后台提交回执并含 jobId", text.includes("后台提交结果") && text.includes("job-1"));
    check("返回文本不含前台完成段（未等待结果）", !text.includes("## 已完成任务") && !text.includes("STUB-OUT-1"));
    check("仍按每任务 1 次启动子代理", h.spawned.length === 1);
    const done = await settle(h.jobs!.started[0]);
    check("后台 job 结算 completed 且结果带正文", done.status === "completed" && String(done.result).includes("STUB-OUT-1"));

    group("用例 1b：绕过 schema 显式 background:false → 仍固定后台（忽略旧参数，绝不回退前台）");
    const h2 = makeHarness({ delayMs: 1 });
    const text2: string = await h2.tool.execute(
      { background: false, tasks: [{ id: "a", skill: "co-fixer", prompt: "改一处" }] },
      h2.exec,
    );
    check("legacy false 仍走后台：jobs.start 被调用 1 次", h2.jobs!.started.length === 1);
    check("返回后台提交回执并含 jobId", text2.includes("后台提交结果") && text2.includes("job-1"));
    check("返回文本不含前台完成段（未前台等待）", !text2.includes("## 已完成任务") && !text2.includes("STUB-OUT-1"));
    check("仍按每任务 1 次启动子代理", h2.spawned.length === 1);
    const done2 = await settle(h2.jobs!.started[0]);
    check("后台 job 结算 completed 且结果带正文", done2.status === "completed" && String(done2.result).includes("STUB-OUT-1"));

    group("用例 1c：legacy background:true → 同样固定后台（不再做模式判定）");
    const h3 = makeHarness({ delayMs: 1 });
    const text3: string = await h3.tool.execute(
      { background: true, tasks: [{ id: "b", skill: "co-fixer", prompt: "改一处" }] },
      h3.exec,
    );
    check("jobs.start 被调用 1 次", h3.jobs!.started.length === 1);
    check("返回后台提交回执并含 jobId", text3.includes("后台提交结果") && text3.includes("job-1"));
    await settle(h3.jobs!.started[0]);
  }

  // ── 用例 2：background:true → 每项独立 job + 立即返回 ──
  {
    group("用例 2：background:true 两任务 → 两个独立 job，立即返回");
    const h = makeHarness({ delayMs: 5 });
    let settled = false;
    const text: string = await h.tool.execute(
      {
        background: true,
        tasks: [
          { id: "t1", skill: "co-fixer", prompt: "任务一" },
          { id: "t2", skill: "co-explorer", prompt: "任务二" },
        ],
      },
      h.exec,
    );
    check("jobs.start 被调用 2 次（每项一个 job，不整批一个）", h.jobs!.started.length === 2);
    const rec1 = h.jobs!.started[0];
    const rec2 = h.jobs!.started[1];
    void rec1.done.then(() => { settled = true; });
    check("工具已立即返回（未等待结果）", text.includes("后台提交结果") && text.includes("不等待结果"));
    check("返回文本含两个 jobId", text.includes("job-1") && text.includes("job-2"));
    check("回包给出非阻塞读取用法（jobId 占位回显）", text.includes("job_output({ job_id: \"<jobId>\" })"));
    check("回包默认等完成通知、声明已内联完整正文直接使用，不把 wait:true 当默认取法",
      text.includes("默认等完成通知") && text.includes("通知已内联完整正文时直接使用，不要重复读"));
    check("回包以 DSH 通知优先：缺正文时按 jobId 非阻塞读一次，被裁剪受管任务 result 按 nextOffset 分页，取消与逐项失败隔离说明保留",
      text.includes("DSH 完成通知优先") && text.includes("缺正文时，再按 jobId 用 job_output({ job_id: \"<jobId>\" }) 非阻塞读一次")
      && text.includes("被裁剪的受管任务凭 jobId 用 delegate_control({ action: \"result\", jobId: \"<jobId>\" }) 按 nextOffset 分页续读")
      && text.includes("job_kill({ job_id: \"<jobId>\" })")
      && text.includes("同一批里某一项失败不会取消其它已提交的 job"));
    check("回包不诱导反复轮询：正向给出真实禁令（不要反复 job_output / job_list、睡眠或空转、重复派发）",
      text.includes("不要反复 job_output / job_list、睡眠或空转，也不要重复派发"));
    check("回包无积极引导阻塞轮询的写法（无 wait:true / 定时轮询 / 每轮轮询 / 循环或睡眠等待指令）",
      !/wait\s*:\s*true/i.test(text)
      && !/定时|轮询|每轮|逐轮|循环|setInterval|setTimeout|\bsleep\b|\bwhile\s*\(|反复\s+(调用|读取|轮询)/i.test(text));
    check("返回文本给出 job_kill 用法", text.includes("job_kill({ job_id:"));
    check("返回文本不含子代理正文（仅提交，不是完成）", !text.includes("STUB-OUT"));
    check("两个 job label 各自带 taskId", String(rec1.spec.label).includes("t1")
      && String(rec2.spec.label).includes("t2"));
    check("job spec.owner 是 session id 字符串（0.2.x 契约）", rec1.spec.owner === "p-bg");
    check("job spec.kind 标记来源", rec1.spec.kind === "delegate_batch");
    check("返回时两个 job 都还没结算", settled === false);
    check("后台模式不注入 todo nudge（任务尚未完成）", h.nudgeCalls.length === 0);

    group("用例 2b：两个 job 各自完成，结果可读（job_output 的数据源）");
    const done1 = await settle(rec1);
    const done2 = await settle(rec2);
    check("job-1 结算 completed 且 result 带正文", done1.status === "completed" && String(done1.result).includes("STUB-OUT-1"));
    check("job-2 结算 completed 且 result 带正文", done2.status === "completed" && String(done2.result).includes("STUB-OUT-2"));
    check("两个 job 互不取消", rec1.cancelCalls === 0 && rec2.cancelCalls === 0);
    // 真实监听器计量（替换原来「只看 result 就断言 listener 已 detach」的假断言）：
    // 每个 job 提交时在父轮 signal 上挂 1 个 abort 监听，结算时必须摘掉 —— add/remove 计数相等。
    check("两个 job 各挂 1 个父轮 abort 监听", h.listenerCounts.add === 2);
    check("job 结算后父轮 abort 监听全部摘除（无残留）",
      h.listenerCounts.remove === h.listenerCounts.add);
    check("没有重复 spawn（仍是每任务 1 次）", h.spawned.length === 2);
  }

  // ── 用例 3：部分无效 / 部分 jobs.start 失败 ──
  {
    group("用例 3：部分无效 → 无效项不启动 job，合法项照常提交");
    const h = makeHarness({ delayMs: 5 });
    const text: string = await h.tool.execute(
      {
        background: true,
        tasks: [
          { id: "ok", skill: "co-fixer", prompt: "任务" },
          { id: "bad", skill: "co-not-a-role", prompt: "任务" },
        ],
      },
      h.exec,
    );
    check("只注册 1 个 job（无效项未启动）", h.jobs!.started.length === 1);
    check("返回文本含未提交段", text.includes("## 未提交"));
    check("无效项错误可读（含合法名单）", text.includes("co-not-a-role") && text.includes("不存在"));
    check("合法项仍提交成功", text.includes("job-1"));
    check("已提交项未被取消", h.jobs!.started[0].cancelCalls === 0);

    group("用例 3b：粒度超限 → 不启动 job");
    const h2 = makeHarness({ delayMs: 5 });
    const text2: string = await h2.tool.execute(
      {
        background: true,
        tasks: [{ id: "g", skill: "co-fixer", prompt: "任务", scope: { demands: 9 } }],
      },
      h2.exec,
    );
    check("粒度超限不注册 job", h2.jobs!.started.length === 0);
    check("返回未提交 + 拆分建议", text2.includes("## 未提交") && text2.includes("拆分"));

    group("用例 3c：jobs.start 抛错（容量满）→ 该项 error，不回退前台");
    const h3 = makeHarness({ delayMs: 1, jobs: makeJobsService({ failWith: "job capacity 10 exceeded" }) });
    const text3: string = await h3.tool.execute(
      { background: true, tasks: [{ id: "cap", skill: "co-fixer", prompt: "任务" }] },
      h3.exec,
    );
    check("未回退前台执行（spawn 0 次）", h3.spawned.length === 0);
    check("返回文本明确失败原因", text3.includes("后台 job 启动失败") && text3.includes("capacity"));
    check("未提交段存在", text3.includes("## 未提交"));

    group("用例 3d：jobs.start 未返回 jobId → 该项 error");
    const h4 = makeHarness({ delayMs: 1, jobs: makeJobsService({ skipId: true }) });
    const text4: string = await h4.tool.execute(
      { background: true, tasks: [{ id: "noid", skill: "co-fixer", prompt: "任务" }] },
      h4.exec,
    );
    check("未返回 jobId 记未提交", text4.includes("未返回 jobId"));
    // 注意：spec.run() 已由 jobs 服务启动（producer 不在本工具控制内），所以这里不能断言 spawn=0；
    // 「不回退前台」的判据是本工具**没有**转去前台等待并把结果当成本次返回。
    check("未回退前台（返回文本无前台结果段）",
      !text4.includes("## 已完成任务") && !text4.includes("STUB-OUT"));
    check("该项在未提交段列出", text4.includes("## 未提交") && text4.includes("noid"));
  }

  // ── 用例 4：jobs 缺失 / owner 无法解析 ──
  {
    group("用例 4：jobs 服务缺失 → 逐项 error，绝不回退前台");
    const h = makeHarness({ jobs: null });
    const text: string = await h.tool.execute(
      { background: true, tasks: [{ id: "x", skill: "co-fixer", prompt: "任务" }] },
      h.exec,
    );
    check("未 spawn（不回退前台）", h.spawned.length === 0);
    check("错误指明 jobs 服务不可用", text.includes("jobs 服务不可用"));

    group("用例 4b：owner 无法解析 → 逐项 error");
    const h2 = makeHarness({ agent: { session: { header: { delegationDepth: 0 } } } });
    const text2: string = await h2.tool.execute(
      { background: true, tasks: [{ id: "y", skill: "co-fixer", prompt: "任务" }] },
      h2.exec,
    );
    check("未 spawn", h2.spawned.length === 0);
    check("错误指明 session id 契约", text2.includes("session id"));

    group("用例 4c：宿主无 jobs + 绕过 schema 传 background:false → 该项 error，绝不前台");
    const h3 = makeHarness({ jobs: null });
    const text3: string = await h3.tool.execute(
      { background: false, tasks: [{ id: "z", skill: "co-fixer", prompt: "任务" }] },
      h3.exec,
    );
    check("未 spawn（无前台兜底）", h3.spawned.length === 0);
    check("错误指明 jobs 服务不可用", text3.includes("jobs 服务不可用"));
    check("返回无前台完成段", !text3.includes("## 已完成任务"));
  }

  // ── 用例 5：生命周期（完成 / 超时 / kill / 父轮 abort / 提交返回不杀）──
  {
    group("用例 5：单项超时 → job failed 且 dispose/timer 收口");
    const h = makeHarness({
      jobs: makeJobsService(),
      settings: { schedule: { wallClockBudgetMs: 20 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不结算 */ }),
    });
    await h.tool.execute({ background: true, tasks: [{ id: "to", skill: "co-fixer", prompt: "任务" }] }, h.exec);
    const rec = h.jobs!.started[0];
    const done = await settle(rec);
    check("超时 job 终态为 failed", done.status === "failed");
    check("detail 含超时原因", String(done.detail).includes("超时"));
    check("子代理句柄已 dispose（无泄漏）", h.disposals.length === 1);

    group("用例 5b：job_kill → done 结算 killed（不等子代理让步）");
    const h2 = makeHarness({ jobs: makeJobsService(), delayMs: 5, settleOnAbort: true });
    await h2.tool.execute({ background: true, tasks: [{ id: "kill", skill: "co-fixer", prompt: "任务" }] }, h2.exec);
    const rec2 = h2.jobs!.started[0];
    rec2.cancel();
    const done2 = await settle(rec2);
    check("kill 后终态为 killed", done2.status === "killed");
    // cancel 命中时启动可能还在路上（delayMs 5）：done 必须立刻结算，句柄靠「迟到 receipt」清理
    const lateDisposed = await waitFor(() => h2.disposals.length === 1, 300);
    check("cancel 被传到子代理（迟到句柄也已 dispose）", lateDisposed);

    group("用例 5c：父轮 abort → 后台 job 按既有取消契约硬杀");
    const h3 = makeHarness({ jobs: makeJobsService(), delayMs: 5, settleOnAbort: true });
    await h3.tool.execute({ background: true, tasks: [{ id: "pab", skill: "co-fixer", prompt: "任务" }] }, h3.exec);
    const rec3 = h3.jobs!.started[0];
    h3.controller.abort();
    const done3 = await settle(rec3);
    check("父轮 abort 后终态为 killed", done3.status === "killed");

    group("用例 5d：提交返回不结束后台任务（正常完成仍可读）");
    const h4 = makeHarness({ jobs: makeJobsService(), delayMs: 10 });
    await h4.tool.execute({ background: true, tasks: [{ id: "n", skill: "co-fixer", prompt: "任务" }] }, h4.exec);
    const rec4 = h4.jobs!.started[0];
    check("提交返回后未触发 cancel", rec4.cancelCalls === 0);
    const done4 = await settle(rec4);
    check("返回后 job 仍能正常完成", done4.status === "completed" && String(done4.result).includes("STUB-OUT-1"));
  }

  // ── 用例 6：逐项独立（一项失败不取消另一项）──
  {
    group("用例 6：一项失败不误取消/重启另一项");
    const h = makeHarness({
      jobs: makeJobsService(),
      delayMs: 5,
      respond: (no: number) => (no === 1
        ? { output: [], stopReason: "error", diagnostic: "provider 502" }
        : COMPLETED("OK-OUT")),
    });
    const text: string = await h.tool.execute(
      {
        background: true,
        tasks: [
          { id: "bad", skill: "co-fixer", prompt: "任务一" },
          { id: "good", skill: "co-fixer", prompt: "任务二" },
        ],
      },
      h.exec,
    );
    check("两项都已提交", text.includes("job-1") && text.includes("job-2"));
    const rec1 = h.jobs!.started[0];
    const rec2 = h.jobs!.started[1];
    const done1 = await settle(rec1);
    const done2 = await settle(rec2);
    check("失败项 job 终态 failed 并带 provider 原因", done1.status === "failed" && String(done1.detail).includes("502"));
    check("另一项不受影响 completed", done2.status === "completed" && String(done2.result).includes("OK-OUT"));
    check("两项都没有被 cancel", rec1.cancelCalls === 0 && rec2.cancelCalls === 0);
    check("没有重新注册 job（不重启）", h.jobs!.started.length === 2);
  }

  // ── 用例 7：事件与结构化返回只到 submitted ──
  {
    group("用例 7：events/envelope 只记 submitted，不冒充 completed");
    const h = makeHarness({ delayMs: 5 });
    await h.tool.execute({ background: true, tasks: [{ id: "e1", skill: "co-fixer", prompt: "任务" }] }, h.exec);
    check("发射了 1 个 envelope", h.envelopes.length === 1);
    const envelope = h.envelopes[0];
    const statuses = (envelope?.results ?? []).map((r: any) => String(r.status));
    check("结果集只有 submitted", statuses.length === 1 && statuses[0] === "submitted");
    check("结果条目带 jobId", envelope?.results?.[0]?.jobId === "job-1");
    const phases = (envelope?.events ?? []).map((e: any) => String(e.phase));
    check("事件流含 queued → submitted", phases.includes("queued") && phases.includes("submitted"));
    check("事件流不含 completed", !phases.includes("completed"));
    check("envelope.text 是同一份汇总文本", typeof envelope?.text === "string" && envelope.text.includes("job-1"));
  }

  // ── 用例 8：A 生命周期边界（整项墙钟截止 / 独立取消竞速 / 迟到 receipt / 无孤儿）──
  {
    group("用例 8a：已受理但 run.result 永不 settle → cancel 及时 killed + dispose");
    const h = makeHarness({
      jobs: makeJobsService(),
      settings: { schedule: { wallClockBudgetMs: 60_000 } }, // 预算够长：本用例只测 cancel 通道
      respond: () => new Promise<StubOutcome>(() => { /* 永不结算 */ }),
    });
    await h.tool.execute({ background: true, tasks: [{ id: "hang", skill: "co-fixer", prompt: "任务" }] }, h.exec);
    const rec = h.jobs!.started[0];
    check("job 已受理且子代理已启动", await waitFor(() => h.spawned.length === 1, 300));
    rec.cancel();
    const done = await settleWithin(rec.done, 300);
    check("cancel 后 done 在 300ms 内结算（不依赖 run.result 服从 signal）", done !== "TIMEOUT");
    check("终态 killed", done !== "TIMEOUT" && done.status === "killed");
    check("挂起句柄已 dispose（无泄漏）", h.disposals.length === 1);
    check("父轮 abort 监听已摘除", h.listenerCounts.remove === h.listenerCounts.add);

    group("用例 8b：父轮 abort + run.result 永不 settle → 同样及时 killed");
    const h2 = makeHarness({
      jobs: makeJobsService(),
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不结算 */ }),
    });
    await h2.tool.execute({ background: true, tasks: [{ id: "pab2", skill: "co-fixer", prompt: "任务" }] }, h2.exec);
    const rec2 = h2.jobs!.started[0];
    check("子代理已启动（挂住不结算）", await waitFor(() => h2.spawned.length === 1, 300));
    h2.controller.abort();
    const done2 = await settleWithin(rec2.done, 300);
    check("父轮 abort 后 300ms 内结算", done2 !== "TIMEOUT");
    check("终态 killed", done2 !== "TIMEOUT" && done2.status === "killed");
    check("句柄已 dispose", h2.disposals.length === 1);

    group("用例 8c：启动（startActivation）永不 settle → 整项仍按时超时 failed");
    const h3 = makeHarness({
      jobs: makeJobsService(),
      settings: { schedule: { wallClockBudgetMs: 20 } },
      startHangs: true,
    });
    await h3.tool.execute({ background: true, tasks: [{ id: "stuck", skill: "co-fixer", prompt: "任务" }] }, h3.exec);
    const rec3 = h3.jobs!.started[0];
    const done3 = await settleWithin(rec3.done, 400);
    check("挂死的启动不阻塞 done（截止定时器在 run() 第一刻就生效）", done3 !== "TIMEOUT");
    check("终态 failed 且原因是超时",
      done3 !== "TIMEOUT" && done3.status === "failed" && String(done3.detail).includes("超时"));

    group("用例 8d：路由解析（listModels）永不 settle → 整项仍按时超时 failed");
    const h4 = makeHarness({
      jobs: makeJobsService(),
      settings: { schedule: { wallClockBudgetMs: 20 } },
      routes: () => ([{ name: "co-fixer", provider: "p1" }] as any),
      llm: {
        listProviders: () => [{ id: "p1" }],
        models: () => [],
        listModels: () => new Promise(() => { /* 永不结算 */ }),
      },
    });
    await h4.tool.execute({ background: true, tasks: [{ id: "route-stuck", skill: "co-fixer", prompt: "任务" }] }, h4.exec);
    const rec4 = h4.jobs!.started[0];
    const done4 = await settleWithin(rec4.done, 400);
    check("路由挂死不阻塞 done", done4 !== "TIMEOUT");
    check("终态 failed 且原因是超时",
      done4 !== "TIMEOUT" && done4.status === "failed" && String(done4.detail).includes("超时"));
    check("准备阶段挂死时从未 spawn 子代理", h4.spawned.length === 0);

    group("用例 8e：启动迟到 receipt（超时先到、句柄后到）→ 得到即 dispose");
    const h5 = makeHarness({
      jobs: makeJobsService(),
      settings: { schedule: { wallClockBudgetMs: 10 } },
      delayMs: 40,
      respond: () => new Promise<StubOutcome>(() => { /* 永不结算 */ }),
    });
    await h5.tool.execute({ background: true, tasks: [{ id: "late", skill: "co-fixer", prompt: "任务" }] }, h5.exec);
    const rec5 = h5.jobs!.started[0];
    const done5 = await settleWithin(rec5.done, 300);
    check("超时先结算（不等迟到的启动）",
      done5 !== "TIMEOUT" && done5.status === "failed" && String(done5.detail).includes("超时"));
    const lateDisposed = await waitFor(() => h5.disposals.length === 1, 400);
    check("迟到句柄在到达后被 dispose（无孤儿）", lateDisposed);

    group("用例 8f：jobs.start 执行 run 后抛错 → 清理本项已启动任务，不重试启动");
    const h6 = makeHarness({
      jobs: makeJobsService({ throwAfterRun: "owner released during start" }),
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不结算 */ }),
    });
    const text6: string = await h6.tool.execute(
      { background: true, tasks: [{ id: "orphan", skill: "co-fixer", prompt: "任务" }] },
      h6.exec,
    );
    check("返回明确失败原因（未提交段）", text6.includes("## 未提交") && text6.includes("后台 job 启动失败"));
    check("没有重试启动（jobs.start 只被调用 1 次）", h6.jobs!.started.length === 1);
    const orphanDone = await settleWithin(h6.jobs!.started[0].done, 300);
    check("已启动的运行体被中止并按 killed 结算", orphanDone !== "TIMEOUT" && orphanDone.status === "killed");
    const orphanConsistent = await waitFor(() => h6.disposals.length === h6.spawned.length, 300);
    check("已启动的子代理句柄全部 dispose（不遗留孤儿）", orphanConsistent);
  }

  // ── 用例 9：B 每项全预检异常隔离 ──
  {
    group("用例 9：第 2 项 getRoutes 抛错 → 1/3 照常提交，jobIds 完整");
    let routeCalls = 0;
    const h = makeHarness({
      jobs: makeJobsService(),
      routes: () => {
        routeCalls += 1;
        if (routeCalls === 2) throw new Error("route source exploded");
        return [];
      },
    });
    const text: string = await h.tool.execute(
      {
        background: true,
        tasks: [
          { id: "a", skill: "co-fixer", prompt: "任务一" },
          { id: "b", skill: "co-fixer", prompt: "任务二" },
          { id: "c", skill: "co-fixer", prompt: "任务三" },
        ],
      },
      h.exec,
    );
    const envelope = h.envelopes[0];
    const got = byId(envelope?.results ?? []);
    check("整次调用没有被拒绝（返回了汇总文本）", typeof text === "string" && text.includes("后台提交结果"));
    check("结果条目 3 条（每项恰好一条）", (envelope?.results ?? []).length === 3);
    check("第 1 项仍提交成功", got.a?.status === "submitted" && typeof got.a?.jobId === "string");
    check("第 3 项仍提交成功", got.c?.status === "submitted" && typeof got.c?.jobId === "string");
    check("第 2 项落 error 且带原始原因",
      got.b?.status === "error" && String(got.b?.error).includes("route source exploded"));
    check("两个成功 jobId 都出现在返回文本里",
      text.includes(String(got.a?.jobId)) && text.includes(String(got.c?.jobId)));
    check("只注册了 2 个 job（失败项不启动）", h.jobs!.started.length === 2);
    const doneA = await settle(h.jobs!.started[0]);
    const doneC = await settle(h.jobs!.started[1]);
    check("第 1 项只执行 1 次且完成", doneA.status === "completed" && String(doneA.result).includes("STUB-OUT-1"));
    check("第 3 项只执行 1 次且完成", doneC.status === "completed" && String(doneC.result).includes("STUB-OUT-2"));
    check("整批只 spawn 2 次（失败项零派发、成功项不重复）", h.spawned.length === 2);
    check("失败项发出了 job-error 事件",
      (envelope?.events ?? []).some((e: any) => e.taskId === "b" && e.phase === "job-error"));
  }

  // ── 用例 10：C 后台 strict 契约语义（同一 job 内允许的一次重写）──
  {
    const LEGAL = JSON.stringify({ files: ["src/a.ts"], answer: "见 src/a.ts" });
    const GARBAGE = "这就是一段普通说明文字，没有任何 JSON。";
    const strictRoutes = () => ([{ name: "co-explorer", outputContract: "strict" }] as any);

    group("用例 10a：strict 首次合规 → 不重试（spawn=1）");
    const h = makeHarness({ jobs: makeJobsService(), routes: strictRoutes, respond: () => COMPLETED(LEGAL) });
    await h.tool.execute({ background: true, tasks: [{ id: "s1", skill: "co-explorer", prompt: "任务" }] }, h.exec);
    const done = await settle(h.jobs!.started[0]);
    check("只派发 1 次", h.spawned.length === 1);
    check("job completed 且结果为合法 JSON", done.status === "completed" && String(done.result).includes(LEGAL));
    check("首次合规不带 [契约] 标记", !String(done.result).includes("[契约]"));
    check("prompt 已注入输出契约段", String(h.prompts[0] ?? "").includes("输出契约"));

    group("用例 10b：strict 首次违约 → 同一 job 内重写一次（合规）");
    const h2 = makeHarness({
      jobs: makeJobsService(),
      routes: strictRoutes,
      respond: (no: number) => COMPLETED(no === 1 ? GARBAGE : LEGAL),
    });
    await h2.tool.execute({ background: true, tasks: [{ id: "s2", skill: "co-explorer", prompt: "任务" }] }, h2.exec);
    const done2 = await settle(h2.jobs!.started[0]);
    check("重写派发 1 次（spawn=2，未新增 job）", h2.spawned.length === 2 && h2.jobs!.started.length === 1);
    check("重写 prompt 带 [契约重写] 说明", String(h2.prompts[1] ?? "").includes("[契约重写]"));
    check("返回重写后的合法结果且无标记",
      done2.status === "completed" && String(done2.result).includes(LEGAL)
      && !String(done2.result).includes("[契约]"));
    check("首版句柄已释放", h2.disposals.length >= 1);

    group("用例 10c：strict 两次违约 → 仍只 spawn=2（绝不第三次），保留首版并标记");
    const h3 = makeHarness({ jobs: makeJobsService(), routes: strictRoutes, respond: () => COMPLETED(GARBAGE) });
    await h3.tool.execute({ background: true, tasks: [{ id: "s3", skill: "co-explorer", prompt: "任务" }] }, h3.exec);
    const done3 = await settle(h3.jobs!.started[0]);
    check("最多两次派发", h3.spawned.length === 2);
    check("job 仍 completed（契约违约不是失败）", done3.status === "completed");
    check("结果保留正文并追加 [契约] 标记",
      String(done3.result).includes(GARBAGE) && String(done3.result).includes("[契约]"));

    group("用例 10d：strict 重写期间 cancel → killed，无多余调用");
    const h4 = makeHarness({
      jobs: makeJobsService(),
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      routes: strictRoutes,
      respond: (no: number) => (no === 1 ? COMPLETED(GARBAGE) : new Promise<StubOutcome>(() => { /* 永不结算 */ })),
    });
    await h4.tool.execute({ background: true, tasks: [{ id: "s4", skill: "co-explorer", prompt: "任务" }] }, h4.exec);
    const rec4 = h4.jobs!.started[0];
    check("已进入重写 attempt", await waitFor(() => h4.spawned.length === 2, 300));
    rec4.cancel();
    const done4 = await settleWithin(rec4.done, 300);
    check("cancel 后及时 killed", done4 !== "TIMEOUT" && done4.status === "killed");
    check("两次 attempt 的句柄都已 dispose", h4.disposals.length === 2);
    check("取消不触发额外派发（仍是 2 次）", h4.spawned.length === 2);
  }

  // ── 用例 11：D 预算落盘阶段的中断（review P1：裸 await saveText 曾让 kill/超时挂死）──
  {
    // batchTaskMaxChars 有下限 200（MIN_BUDGET_CHARS），正文必须真正超过它才会走落盘分支
    const LONG_OUT = ("这是一段明显超出预算的长结果正文，用来把 budgetSubagentResult 推到 spillStore.saveText 落盘路径。").repeat(10);
    const hangingSpill = (onCall: () => void) => ({
      saveText: () => { onCall(); return new Promise(() => { /* 落盘挂起：真实后端远端 I/O 的极端情形 */ }); },
    });

    group("用例 11a：saveText 挂起 → cancel 仍及时 killed，绝不 return completed");
    let saveCalls = 0;
    const h = makeHarness({
      jobs: makeJobsService(),
      settings: { schedule: { wallClockBudgetMs: 60_000 }, resultBudget: { enabled: true, batchTaskMaxChars: 200 } },
      respond: () => COMPLETED(LONG_OUT),
      spillStore: hangingSpill(() => { saveCalls += 1; }),
    });
    await h.tool.execute({ background: true, tasks: [{ id: "spill", skill: "co-fixer", prompt: "任务" }] }, h.exec);
    const rec = h.jobs!.started[0];
    check("子代理已启动", await waitFor(() => h.spawned.length === 1, 300));
    check("已进入预算落盘阶段（saveText 被调用）", await waitFor(() => saveCalls === 1, 300));
    rec.cancel();
    const done = await settleWithin(rec.done, 300);
    check("落盘挂起时 cancel 仍及时结算（不挂在 saveText 上）", done !== "TIMEOUT");
    check("终态 killed（绝不把已完成首版当 completed）", done !== "TIMEOUT" && done.status === "killed");
    check("挂起句柄已 dispose", h.disposals.length === 1);
    check("父轮 abort 监听已摘除", h.listenerCounts.remove === h.listenerCounts.add);

    group("用例 11b：saveText 挂起 + 整项 deadline → failed 且含「超时」");
    const h2 = makeHarness({
      jobs: makeJobsService(),
      settings: { schedule: { wallClockBudgetMs: 25 }, resultBudget: { enabled: true, batchTaskMaxChars: 200 } },
      respond: () => COMPLETED(LONG_OUT),
      spillStore: hangingSpill(() => {}),
    });
    await h2.tool.execute({ background: true, tasks: [{ id: "spill-to", skill: "co-fixer", prompt: "任务" }] }, h2.exec);
    const rec2 = h2.jobs!.started[0];
    const done2 = await settleWithin(rec2.done, 400);
    check("落盘挂起时 deadline 仍及时结算", done2 !== "TIMEOUT");
    check("终态 failed 且原因是超时（不是 completed）",
      done2 !== "TIMEOUT" && done2.status === "failed" && String(done2.detail).includes("超时"));
    check("句柄已 dispose（不留 timer / 句柄）", h2.disposals.length === 1);
    check("父轮 abort 监听已摘除", h2.listenerCounts.remove === h2.listenerCounts.add);
  }

  // ── 用例 12：E 迟到句柄的 result 拒绝必须先被消费（review P1：dispose 同步 reject → unhandled）──
  {
    group("用例 12：迟到 receipt 在 dispose 时同步 reject → 无 unhandled，dispose 恰一次");
    const before = unhandled.length;
    const h = makeHarness({
      jobs: makeJobsService(),
      settings: { schedule: { wallClockBudgetMs: 10 } },
      delayMs: 40,                                  // 启动晚于 deadline：句柄必然迟到
      respond: () => new Promise<StubOutcome>(() => { /* 永不结算 */ }),
      rejectResultOnDispose: true,                  // dispose 里同步 reject(result)
    });
    await h.tool.execute({ background: true, tasks: [{ id: "late-reject", skill: "co-fixer", prompt: "任务" }] }, h.exec);
    const rec = h.jobs!.started[0];
    const done = await settleWithin(rec.done, 300);
    check("超时先结算（不等迟到的启动）", done !== "TIMEOUT" && done.status === "failed");
    check("迟到句柄被 dispose", await waitFor(() => h.disposals.length === 1, 400));
    // 给微任务 / 拒绝回流留一拍，再断言「无主拒绝」
    await new Promise(r => setTimeout(r, 20));
    check("dispose 触发的 result 拒绝已被消费（无 unhandledRejection）", unhandled.length === before);
    check("同一句柄只 dispose 一次（幂等）", h.disposals.length === 1);
  }

  // ── 用例 13：F 中断归因优先于 AbortError（review P2：超时不得被普通 failed 覆盖）──
  {
    group("用例 13a：abort 同步 reject（AbortError）时，超时仍归因 timeout");
    const h = makeHarness({
      jobs: makeJobsService(),
      settings: { schedule: { wallClockBudgetMs: 20 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不结算 */ }),
      settleOnAbort: true,
      rejectOnAbort: true,                          // signal abort 时**同步** reject run.result
    });
    await h.tool.execute({ background: true, tasks: [{ id: "to-race", skill: "co-fixer", prompt: "任务" }] }, h.exec);
    const rec = h.jobs!.started[0];
    const done = await settleWithin(rec.done, 400);
    check("终态 failed", done !== "TIMEOUT" && done.status === "failed");
    check("detail 含「超时」（原超时说明未被 AbortError 覆盖）",
      done !== "TIMEOUT" && String(done.detail).includes("超时"));
    check("detail 不写成 AbortError 归因",
      done !== "TIMEOUT" && !String(done.detail).includes("AbortError"));

    group("用例 13b：abort 同步 reject 时，取消仍归因 killed");
    const h2 = makeHarness({
      jobs: makeJobsService(),
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不结算 */ }),
      settleOnAbort: true,
      rejectOnAbort: true,
    });
    await h2.tool.execute({ background: true, tasks: [{ id: "kill-race", skill: "co-fixer", prompt: "任务" }] }, h2.exec);
    const rec2 = h2.jobs!.started[0];
    check("子代理已启动", await waitFor(() => h2.spawned.length === 1, 300));
    rec2.cancel();
    const done2 = await settleWithin(rec2.done, 300);
    check("取消仍及时 killed（不被 AbortError 降级成 failed）", done2 !== "TIMEOUT" && done2.status === "killed");
    check("detail 为取消归因", done2 !== "TIMEOUT" && String(done2.detail).includes("取消"));
  }

  // ── 用例 14：G receipt 回调 → raceInterrupt 续体之间的交接窄窗（P1 微任务调度回归）──
  //
  // 生产实现外部唯一能安排微任务的时机是「handle 刚构造出来」（onHandle 桩钩子）。从那一刻起，
  // startSubagentRun 的 async 链要走 L 跳才 resolve startPromise；src 随后在**同一同步片**里注册
  // 「receipt 回调」与「race 的 work 分支」，两者同批入队。因此 handle 构造后第 L+1 跳入队的 cancel
  // 恰好排在两者之后、raceInterrupt 续体之前 = 窄窗（旧实现此处 return 后句柄无人持有）。
  // L 不可直读，所以这里**扫描 k=1..8 的排队跳数**，覆盖「cancel 早于 receipt 回调（late 分支）」、
  // 「落在窄窗」、「晚于续体」三类注入点；奇偶交替切换底层行为：
  //   奇数 k → 底层完全忽略 abort（result 永不结算）；偶数 k → dispose 时同步 reject result。
  // 三类位置都不允许出现「done 已结算但句柄没 dispose」或「无主拒绝」。
  {
    /** 从「handle 构造」起排 hops 跳微任务后触发 job cancel（纯调度，不用 sleep / 随机时序） */
    const armInjectedCancel = (hops: number, onCancel: () => void): void => {
      const step = (left: number): void => {
        if (left <= 0) { onCancel(); return; }
        queueMicrotask(() => step(left - 1));
      };
      step(hops);
    };
    group("用例 14：cancel 注入点扫描（receipt 回调前 / 窄窗 / 续体后）→ 恒 killed + dispose 恰一次 + 无 unhandled");
    const scan: Array<{ k: number; status: string; disposals: number; orphanReject: number }> = [];
    for (const hops of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const before = unhandled.length;
      const h = makeHarness({
        jobs: makeJobsService(),
        settings: { schedule: { wallClockBudgetMs: 60_000 } }, // 只测 cancel 通道，绝不让 deadline 抢跑
        respond: () => new Promise<StubOutcome>(() => { /* 永不结算：只由 cancel 结算 */ }),
        rejectResultOnDispose: hops % 2 === 0,                 // 偶：dispose 同步 reject；奇：完全忽略 abort
        onHandle: () => armInjectedCancel(hops, () => h.jobs!.started[0].cancel()),
      });
      await h.tool.execute({ background: true, tasks: [{ id: "win" + hops, skill: "co-fixer", prompt: "任务" }] }, h.exec);
      const rec = h.jobs!.started[0];
      const done = await settleWithin(rec.done, 400);
      await waitFor(() => h.disposals.length >= 1, 300);
      await new Promise(r => setTimeout(r, 5));
      scan.push({
        k: hops,
        status: done === "TIMEOUT" ? "TIMEOUT" : String((done as any).status),
        disposals: h.disposals.length,
        orphanReject: unhandled.length - before,
      });
    }
    console.log("  注入点扫描：" + scan.map(r => "k=" + r.k + "→" + r.status + "/dispose=" + r.disposals).join("  "));
    check("每个注入跳数都及时结算（无 TIMEOUT 挂死）", scan.every(r => r.status !== "TIMEOUT"));
    check("每个注入跳数都按取消结算 killed", scan.every(r => r.status === "killed"));
    check("每个注入跳数都 dispose 恰一次（窄窗内无孤儿、无重复销毁）", scan.every(r => r.disposals === 1));
    check("所有注入跳数都不留无主拒绝（含 dispose 同步 reject result 的分支）", scan.every(r => r.orphanReject === 0));
  }

  // ── 用例 15：办公室终态失败原因（固定后台 spawn 抛错 → onAttempt.stopReason 带净化后的简短原因）──
  {
    group("用例 15a：后台 spawn 抛错 → 办公室 onAttempt 只发一次 failed，stopReason 带脱敏后的简短原因");
    const attempts: any[] = [];
    const starts: any[] = [];
    const observer = {
      onAttemptStart: (r: any) => { starts.push(r); },
      onAttempt: (r: any) => { attempts.push(r); },
    };
    const h = makeHarness({
      jobs: makeJobsService(),
      config: { observer },
      respond: () => {
        throw new Error("startActivation 失败：api_key=supersecret123456\n    at startActivation (/secret/path.ts:1:1)\n" + "x".repeat(300));
      },
    });
    await h.tool.execute({ tasks: [{ id: "office-err", skill: "co-fixer", prompt: "任务" }] }, h.exec);
    const rec = h.jobs!.started[0];
    const done = await settleWithin(rec.done, 400);
    check("后台 job 结算 failed 且 detail 含失败原文",
      done !== "TIMEOUT" && done.status === "failed" && String(done.detail).includes("startActivation 失败"));
    check("办公室 start 记录恰一次", starts.length === 1);
    check("办公室终态 onAttempt 恰一次且为 failed", attempts.length === 1 && attempts[0].outcome === "failed");
    const reason = String(attempts[0]?.stopReason ?? "");
    check("stopReason 带失败原因（不再缺失）", reason.includes("startActivation 失败"));
    check("stopReason 已脱敏（不含原始密钥）", !reason.includes("supersecret123456") && reason.includes("api_key=***"));
    check("stopReason 单行且 ≤200 字符（不传堆栈 / 超长文本）",
      !reason.includes("\n") && !reason.includes("at startActivation") && reason.length > 0 && reason.length <= 200);
    check("启动失败摘要带启动阶段前缀（不与执行阶段混淆）",
      reason.startsWith("后台任务启动失败：") && !reason.includes("执行失败"));
    check("start 与 end 归属同一 dispatchId", starts[0]?.dispatchId === attempts[0]?.dispatchId);
  }
  {
    group("用例 15b：正常 completed → 办公室终态仍为 completed（finally 的失败收口不覆盖已有终态、不重发事件）");
    const attempts: any[] = [];
    const observer = { onAttempt: (r: any) => { attempts.push(r); } };
    const h = makeHarness({ jobs: makeJobsService(), config: { observer }, delayMs: 1 });
    await h.tool.execute({ tasks: [{ id: "office-ok", skill: "co-fixer", prompt: "任务" }] }, h.exec);
    const rec = h.jobs!.started[0];
    const done = await settleWithin(rec.done, 400);
    check("后台 job 结算 completed", done !== "TIMEOUT" && done.status === "completed");
    check("办公室终态只发一次且保持 completed / stopReason=completed",
      attempts.length === 1 && attempts[0].outcome === "completed" && attempts[0].stopReason === "completed");
  }
  {
    group("用例 15c：started.result 拒绝 → 办公室终态只发一次 failed，stopReason 为执行阶段脱敏摘要，job detail 仍保留原文");
    const attempts: any[] = [];
    const starts: any[] = [];
    const observer = {
      onAttemptStart: (r: any) => { starts.push(r); },
      onAttempt: (r: any) => { attempts.push(r); },
    };
    const raw = "子代理 result 拒绝：api_key=resultsecret987654\n    at runResult (/secret/runner.ts:9:9)\n" + "y".repeat(400);
    const h = makeHarness({
      jobs: makeJobsService(),
      config: { observer },
      respond: () => Promise.reject(new Error(raw)),
    });
    await h.tool.execute({ tasks: [{ id: "office-result-reject", skill: "co-fixer", prompt: "任务" }] }, h.exec);
    const rec = h.jobs!.started[0];
    const done = await settleWithin(rec.done, 400);
    await new Promise(r => setTimeout(r, 5));
    check("后台 job 结算 failed，detail 保留多行失败原文（未被办公室摘要的单行 / ≤200 截断改写）",
      done !== "TIMEOUT" && done.status === "failed"
      && String(done.detail).includes("子代理 result 拒绝：api_key=***")
      && String(done.detail).includes("at runResult")
      && String(done.detail).includes("y".repeat(400)));
    check("办公室 start 记录恰一次", starts.length === 1);
    check("办公室终态 onAttempt 只发一次且为 failed", attempts.length === 1 && attempts[0].outcome === "failed");
    const reason = String(attempts[0]?.stopReason ?? "");
    check("result 拒绝摘要分辨为执行阶段（不是启动阶段）",
      reason.startsWith("后台任务执行失败：") && !reason.includes("启动失败"));
    check("result 拒绝摘要已脱敏（不含原始密钥，保留脱敏占位）",
      !reason.includes("resultsecret987654") && reason.includes("api_key=***"));
    check("result 拒绝摘要单行且 ≤200 字符（不传堆栈 / 超长文本）",
      !reason.includes("\n") && !reason.includes("at runResult") && reason.length > 0 && reason.length <= 200);
    check("start 与 end 归属同一 dispatchId", starts[0]?.dispatchId === attempts[0]?.dispatchId);
  }
  {
    group("用例 15d：started.result 拒绝含 JSON 密钥 / Authorization Basic → 摘要只给执行阶段概括，不泄原文 / 凭据 / 堆栈");
    const leaks = [
      "执行失败：{\"api_key\":\"JSONSECRET_A1B2C3\",\"nested\":{\"token\":\"TOKEN-XYZ-987\"}}\n    at run (/secret/stack.ts:1:1)",
      "执行失败：Authorization: Basic dXNlcjpwYXNzd29yZA==\n    at run (/secret/stack.ts:2:2)",
    ];
    for (let i = 0; i < leaks.length; i += 1) {
      const attempts: any[] = [];
      const observer = { onAttempt: (r: any) => { attempts.push(r); } };
      const h = makeHarness({
        jobs: makeJobsService(),
        config: { observer },
        respond: () => Promise.reject(new Error(leaks[i])),
      });
      await h.tool.execute({ tasks: [{ id: "office-sensitive-" + i, skill: "co-fixer", prompt: "任务" }] }, h.exec);
      const rec = h.jobs!.started[0];
      const done = await settleWithin(rec.done, 400);
      await new Promise(r => setTimeout(r, 5));
      const reason = String(attempts[0]?.stopReason ?? "");
      check("敏感形态 " + i + "：job 仍 failed 且办公室终态只发一次 failed",
        done !== "TIMEOUT" && done.status === "failed" && attempts.length === 1 && attempts[0].outcome === "failed");
      check("敏感形态 " + i + "：只给执行阶段概括（无原文 / 凭据 / 堆栈，≤200）",
        reason === "后台任务执行失败"
        && !reason.includes("JSONSECRET_A1B2C3") && !reason.includes("TOKEN-XYZ-987")
        && !reason.includes("dXNlcjpwYXNzd29yZA") && !reason.includes("Authorization")
        && !reason.includes("at run") && reason.length <= 200);
    }
  }
  {
    group("用例 15e：result 拒绝与取消 / 超时竞速 → 办公室终态与 stopReason 仍按中断归因且只发一次");
    const timeoutAttempts: any[] = [];
    const h = makeHarness({
      jobs: makeJobsService(),
      config: { observer: { onAttempt: (r: any) => { timeoutAttempts.push(r); } } },
      settings: { schedule: { wallClockBudgetMs: 20 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不结算：只由超时结算 */ }),
      settleOnAbort: true,
      rejectOnAbort: true,                          // abort 时同步 reject result（进入 result 拒绝出口）
    });
    await h.tool.execute({ tasks: [{ id: "office-timeout", skill: "co-fixer", prompt: "任务" }] }, h.exec);
    const done = await settleWithin(h.jobs!.started[0].done, 400);
    await new Promise(r => setTimeout(r, 5));
    check("超时 job 仍 failed 且 detail 含超时",
      done !== "TIMEOUT" && done.status === "failed" && String(done.detail).includes("超时"));
    check("超时办公室终态只发一次 timeout / stopReason=超时（未被 result 拒绝改成 failed）",
      timeoutAttempts.length === 1 && timeoutAttempts[0].outcome === "timeout" && timeoutAttempts[0].stopReason === "超时");

    const cancelAttempts: any[] = [];
    const h2 = makeHarness({
      jobs: makeJobsService(),
      config: { observer: { onAttempt: (r: any) => { cancelAttempts.push(r); } } },
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不结算：只由 cancel 结算 */ }),
      settleOnAbort: true,
      rejectOnAbort: true,
    });
    await h2.tool.execute({ tasks: [{ id: "office-cancel", skill: "co-fixer", prompt: "任务" }] }, h2.exec);
    const rec2 = h2.jobs!.started[0];
    check("取消前子代理已启动", await waitFor(() => h2.spawned.length === 1, 300));
    rec2.cancel();
    const done2 = await settleWithin(rec2.done, 300);
    await new Promise(r => setTimeout(r, 5));
    check("取消 job 仍 killed", done2 !== "TIMEOUT" && done2.status === "killed");
    check("取消办公室终态只发一次 aborted / stopReason=已取消（job_kill / owner 释放）",
      cancelAttempts.length === 1 && cancelAttempts[0].outcome === "aborted"
      && cancelAttempts[0].stopReason === "已取消（job_kill / owner 释放）");
  }

  // ══════════════════════════════════════════════════════════════════════════
  group("16. M1：批量超时链路——先交接再挂起 / 未确认停住回落强停 / 正常完成先赢 / fromHandoffId 接手");
  const m1Utf8 = (text: string): number => new TextEncoder().encode(text).length;
  const makeM1Registry = () => {
    const bgEvents: any[] = [];
    const reg: any = createBackgroundTaskRegistry({ publish: (event: any) => { bgEvents.push(event); } });
    return { reg, bgEvents };
  };
  const makeM1Hub = (portOptions: any = {}, hubOptions: any = {}) => {
    const suspendCalls: any[] = [];
    const closeCalls: any[] = [];
    const sendCalls: any[] = [];
    const hub: any = createBackgroundHandoffHub({
      unresponsiveWindowMs: 80,
      verdictBudgetMs: 60_000,
      sendInstruction: (input: any) => { sendCalls.push(input); return "msg-m1-" + sendCalls.length; },
      readSession: () => ({ events: [] }),
      suspend: (input: any) => { suspendCalls.push(input); },
      close: (input: any) => { closeCalls.push(input); },
      ...portOptions,
      ...hubOptions,
    });
    return { hub, suspendCalls, closeCalls, sendCalls };
  };

  // 16a：超时后先交接再挂起；完整五项交代 → 确认停住 → suspend 成功 → 不 abort / 不 dispose；任务表记 handoffWait
  {
    const { reg, bgEvents } = makeM1Registry();
    const { hub, suspendCalls, closeCalls } = makeM1Hub();
    const h = makeHarness({
      hub,
      jobs: makeJobsService(),
      config: { backgroundTasks: reg },
      settings: { schedule: { wallClockBudgetMs: 30 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不自行结算：只由挂起/中断收口 */ }),
    });
    await h.tool.execute({ tasks: [{ id: "bg1", skill: "co-fixer", prompt: "任务" }] }, h.exec);
    const reporting = await waitFor(() => hub.listRecords().some((r: any) => r.phase === "reporting"), 800);
    check("16a 墙钟超时后先发起交接（record 进入 reporting）", reporting);
    hub.observeSessionEvent("bg1", {
      type: "assistant/message",
      data: {
        message: {
          content: [{
            type: "text",
            text: "1. 已完成工作：超时前完成了现场核对并保留中间产物\n2. 当前步骤：正在整理交接说明\n3. 剩余事项：没有必须继续的事项\n4. 文件与命令现场：无\n5. 后续建议：由新轮接手继续收尾",
          }],
        },
      },
    });
    const done: any = h.jobs!.started[0] === undefined ? "NO-JOB" : await settleWithin(h.jobs!.started[0].done, 2000);
    check("16a 挂起成功时 done.status=timeout（按原 timeout 收口）", done !== "TIMEOUT" && done.status === "timeout");
    const detail = String(done?.detail ?? "");
    check("16a detail 写明投递已送达 + 无响应否（已完成交接）", detail.includes("投递已送达") && detail.includes("无响应否（已完成交接）"));
    check("16a detail 写明已挂起待主代理裁决（保留现场，不直接强停）", detail.includes("已挂起待主代理裁决（保留现场，不直接强停）"));
    const summary = String(done?.result ?? "");
    check("16a result 是「已挂起待裁决」摘要且 ≤1800 字节", summary.startsWith("【cohub 交接摘要 · 已挂起待裁决】") && m1Utf8(summary) <= TERMINAL_HANDOFF_SUMMARY_BYTES);
    check("16a 摘要含子代理交代的已完成工作", summary.includes("交接·已完成工作"));
    const recAfter = hub.listRecords()[0];
    check("16a hub 记录 phase=suspended 且 partialSummary 非空", recAfter?.phase === "suspended" && typeof recAfter?.partialSummary === "string" && recAfter.partialSummary.length > 0);
    check("16a 挂起端口恰调用一次、close 端口 0 次（走挂起而非强停）", suspendCalls.length === 1 && closeCalls.length === 0);
    check("16a 挂起成功不 dispose 子会话句柄", h.disposals.length === 0);
    check("16a 挂起成功不 abort：exec.signal 未被中止", h.controller.signal.aborted === false);
    const taskId = String((reg.list()[0] as any)?.taskId ?? "");
    const waitView: any = reg.getHandoffWait(taskId);
    check("16a 任务表记下 handoffWait（handoffId/stage/ownerSessionId/runId 对齐）",
      waitView !== undefined && waitView.handoffId === recAfter?.handoffId && waitView.stage === "suspended"
      && waitView.ownerSessionId === "p-bg" && waitView.runId === "bg1");
    const snapText = JSON.stringify(reg.get(taskId));
    const evText = JSON.stringify(bgEvents);
    check("16a handoffWait 私有字段不进 snapshot", !snapText.includes("handoffWait") && !snapText.includes("handoffStage") && !snapText.includes("handoffPartialRef"));
    check("16a handoffWait 私有字段不进 background 事件", !evText.includes("handoffWait") && !evText.includes("handoffStage") && !evText.includes("handoffPartialRef"));
    const settledTimeout = await waitFor(() => reg.get(taskId)?.state === "timeout", 300);
    check("16a 任务表终态仍按 timeout 收口（state=timeout）", settledTimeout);
    check("16a 收口后 handoffWait 仍保留（待裁决现场不丢）", reg.getHandoffWait(taskId) !== undefined);
  }

  // 16b：窗口内无完整回复但确认无响应 → 同样挂起（成功路径）；不 abort / 不 dispose
  {
    const { reg } = makeM1Registry();
    // 观察通道可用（回读能看到子会话有活动），但子代理始终没有交出完整五项：只能靠无响应窗口确认停住
    const { hub, suspendCalls, closeCalls } = makeM1Hub({
      readSession: () => ({
        events: [{
          seq: 1,
          type: "assistant/message",
          data: { message: { content: [{ type: "text", text: "仍在处理中，尚未交出交接说明" }] } },
        }],
      }),
    }, { unresponsiveWindowMs: 60 });
    const h = makeHarness({
      hub,
      jobs: makeJobsService(),
      config: { backgroundTasks: reg },
      settings: { schedule: { wallClockBudgetMs: 20 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不结算、也从不交回完整交代：只能靠无响应窗口确认 */ }),
    });
    await h.tool.execute({ tasks: [{ id: "b-unresp", skill: "co-fixer", prompt: "任务" }] }, h.exec);
    const done: any = h.jobs!.started[0] === undefined ? "NO-JOB" : await settleWithin(h.jobs!.started[0].done, 2000);
    const detail = String(done?.detail ?? "");
    check("16b 确认无响应 → 挂起成功（done.status=timeout，无响应是 + 已挂起待主代理裁决）",
      done !== "TIMEOUT" && done.status === "timeout" && detail.includes("无响应是") && detail.includes("已挂起待主代理裁决（保留现场，不直接强停）"));
    check("16b 挂起端口一次、close 端口 0 次", suspendCalls.length === 1 && closeCalls.length === 0);
    check("16b 子会话句柄未 dispose、signal 未 abort", h.disposals.length === 0 && h.controller.signal.aborted === false);
    const rec = hub.listRecords()[0];
    check("16b hub 记录 phase=suspended", rec?.phase === "suspended");
    const waitView: any = reg.getHandoffWait(String((reg.list()[0] as any)?.taskId ?? ""));
    check("16b 任务表 handoffWait.stage=suspended 且无 verdict", waitView?.stage === "suspended" && waitView?.verdict === undefined);
  }

  // 16c（P0 端到端实测竞态）：超时已触发且交接已发起后，子代理回完交接、结束本轮（turn/end completed）——
  // 旧缺陷：claimNormalCompletion 抢先归 normal → closeHandoff(force) 取消交接 → onWallClockTimeout 见非 none 直接返回 →
  // 挂起根本没发生，任务标 completed，主代理只收到「已最终停止」。
  // 新语义：「正常完成先赢」的前提是超时未触发或交接尚未发起；此刻必须走挂起（保留现场，待主代理裁决）。
  {
    const { reg } = makeM1Registry();
    const { hub, suspendCalls, closeCalls } = makeM1Hub({}, { unresponsiveWindowMs: 300 });
    const resolves: Array<(value: StubOutcome) => void> = [];
    const h = makeHarness({
      hub,
      jobs: makeJobsService(),
      config: { backgroundTasks: reg },
      settings: { schedule: { wallClockBudgetMs: 25 } },
      respond: () => new Promise<StubOutcome>((resolve) => { resolves.push(resolve); }),
    });
    await h.tool.execute({ tasks: [{ id: "b-normal", skill: "co-fixer", prompt: "任务" }] }, h.exec);
    const reporting = await waitFor(() => hub.listRecords().some((r: any) => r.phase === "reporting"), 800);
    check("16c 超时已发起交接（reporting）后再由子代理正常完成", reporting && resolves.length === 1);
    resolves[0](COMPLETED("正常完成正文"));
    const done: any = h.jobs!.started[0] === undefined ? "NO-JOB" : await settleWithin(h.jobs!.started[0].done, 3000);
    const detailC = String(done?.detail ?? "");
    check("16c 正常完成不得抢先吞掉挂起：done.status=timeout 且写明已挂起待主代理裁决",
      done !== "TIMEOUT" && done.status === "timeout" && detailC.includes("已挂起待主代理裁决（保留现场，不直接强停）"));
    check("16c 迟到完成正文不得冒充成功产出（result 不回填「正常完成正文」）", !String(done?.result ?? "").includes("正常完成正文"));
    const hid = String(hub.listRecords()[0]?.handoffId ?? "");
    check("16c 走挂起而非取消：record phase=suspended、suspend 端口恰 1 次、close 端口 0 次",
      hub.getRecord(hid)?.phase === "suspended" && suspendCalls.length === 1 && closeCalls.length === 0);
    const taskId = String((reg.list()[0] as any)?.taskId ?? "");
    const waitView: any = reg.getHandoffWait(taskId);
    check("16c 任务表登记 handoffWait(stage=suspended) 且终态按 timeout 收口（不是 completed）",
      waitView?.stage === "suspended" && waitView?.handoffId === hid && (await waitFor(() => reg.get(taskId)?.state === "timeout", 300)));
    check("16c 挂起保留子会话：不 dispose、不 abort", h.disposals.length === 0 && h.controller.signal.aborted === false);
  }

  // 16c2：超时**未触发**（交接尚未发起）时，正常完成先赢照旧：归 completed，不发起交接、不挂起。
  {
    const { reg } = makeM1Registry();
    const { hub, suspendCalls, closeCalls } = makeM1Hub({}, { unresponsiveWindowMs: 300 });
    const h = makeHarness({
      hub,
      jobs: makeJobsService(),
      config: { backgroundTasks: reg },
      settings: { schedule: { wallClockBudgetMs: 3000 } },
      respond: () => new Promise<StubOutcome>((resolve) => { setTimeout(() => resolve(COMPLETED("正常完成正文")), 10); }),
    });
    await h.tool.execute({ tasks: [{ id: "b-normal2", skill: "co-fixer", prompt: "任务" }] }, h.exec);
    const done: any = h.jobs!.started[0] === undefined ? "NO-JOB" : await settleWithin(h.jobs!.started[0].done, 2000);
    check("16c2 超时未触发：正常完成先赢 → done.status=completed 且 result 含正文", done !== "TIMEOUT" && done.status === "completed" && String(done?.result ?? "").includes("正常完成正文"));
    check("16c2 不发起交接、不挂起（hub 无记录、suspend/close 端口 0 次）", hub.listRecords().length === 0 && suspendCalls.length === 0 && closeCalls.length === 0);
    const taskId = String((reg.list()[0] as any)?.taskId ?? "");
    check("16c2 任务表终态为 completed", await waitFor(() => reg.get(taskId)?.state === "completed", 300));
  }

  // 16d：fromHandoffId 接手 —— 预占 → 校验 → 绑定；重放不重复创建不释放；校验失败/jobs.start 失败释放预占；并行冲突拒绝
  {
    const { hub, suspendCalls, closeCalls } = makeM1Hub({}, { unresponsiveWindowMs: 120_000, verdictBudgetMs: 120_000 });
    const seed: any = async (taskId: string, runId: string, childId: string, verdict: string | null) => {
      const req: any = await hub.requestHandoff({
        taskId, ownerSessionId: "p-bg", childSessionId: childId, runId, round: 1, skill: "co-fixer", reason: "timeout", readScene: false,
      });
      const hId = String(req.handoffId);
      const sus: any = await hub.suspendHandoff(hId, { reason: "timeout", interrupt: true });
      let claim: any = undefined;
      if (verdict !== null) {
        claim = hub.claimVerdict({ handoffId: hId, ownerSessionId: "p-bg", taskId, runId, verdict, controlId: "bgc-" + taskId });
      }
      return { hId, req, sus, claim };
    };
    const s1: any = await seed("T-OLD", "r-old", "c-old", "continue");
    const hidBind = s1.hId;
    const s2: any = await seed("T-OLD2", "r-old2", "c-old2", "continue");
    const hidBad = s2.hId;
    const s3: any = await seed("T-OLD3", "r-old3", "c-old3", "continue");
    const hidStartFail = s3.hId;
    const s4: any = await seed("T-OLD4", "r-old4", "c-old4", "continue");
    const hidConflict = s4.hId;
    check("16d 预置：旧轮挂起成功且 claimVerdict 认领裁决（continue）",
      s1.sus?.ok === true && s1.claim?.ok === true && s1.claim?.status === "claimed"
      && s2.claim?.status === "claimed" && s3.claim?.status === "claimed" && s4.claim?.status === "claimed");
    const views: Record<string, any> = {
      "T-OLD": { taskId: "T-OLD", handoffId: hidBind, ownerSessionId: "p-bg", runId: "r-old", stage: "resuming", verdict: "continue" },
      "T-OLD2": { taskId: "T-OLD2", handoffId: hidBad, ownerSessionId: "p-bg", runId: "r-old2", stage: "suspended", verdict: "continue" },
      "T-OLD3": { taskId: "T-OLD3", handoffId: hidStartFail, ownerSessionId: "p-bg", runId: "r-old3", stage: "resuming", verdict: "continue" },
      "T-OLD4": { taskId: "T-OLD4", handoffId: hidConflict, ownerSessionId: "p-bg", runId: "r-old4", stage: "resuming", verdict: "continue" },
    };
    const makeM1BgFake = (taskIds: string[]) => {
      const calls: any = { prepared: [], jobBound: [], attemptBound: [], settled: [], discarded: [], suspended: [], waitQueries: [], waitClosed: [], waitExpired: [] };
      let auto = 0;
      const service: any = {
        prepareTask(input: any) {
          const taskId = taskIds.length > 0 ? taskIds.shift() : "new-" + (++auto);
          const draft = { taskId, ...input };
          calls.prepared.push(draft);
          return draft;
        },
        bindJob(taskId: string, jobId: string) { calls.jobBound.push({ taskId, jobId }); return true; },
        bindAttempt(taskId: string, binding: any) { calls.attemptBound.push({ taskId, binding }); return true; },
        settleTask(taskId: string, settlement: any) { calls.settled.push({ taskId, settlement }); return true; },
        discardTask(taskId: string, reason: string) { calls.discarded.push({ taskId, reason }); return true; },
        async suspendForHandoff(input: any) { calls.suspended.push(input); return { ok: true }; },
        getHandoffWait(taskId: string) { calls.waitQueries.push(taskId); return views[taskId]; },
        closeHandoffWait(taskId: string, handoffId: string) { calls.waitClosed.push({ taskId, handoffId }); return true; },
        expireHandoffWait(taskId: string, handoffId: string) { calls.waitExpired.push({ taskId, handoffId }); return true; },
      };
      return { service, calls };
    };
    const bgFake = makeM1BgFake(["new-1", "new-1", "new-2", "new-3", "new-4"]);
    const jobs = makeJobsService();
    const h = makeHarness({ hub, jobs, config: { backgroundTasks: bgFake.service }, settings: { schedule: { wallClockBudgetMs: 60_000 } } });
    const suspendBeforeTakeover = suspendCalls.length;

    // ① 预占 → 校验（任务表 stage=resuming）→ jobs.start 成功 → 绑定
    await h.tool.execute({ tasks: [{ id: "take-1", skill: "co-fixer", prompt: "接手任务" }], fromHandoffId: hidBind }, h.exec);
    const recBound = hub.getRecord(hidBind);
    check("16d 接手成功：takeover state=bound、newTaskId=new-1（绑定后不释放）",
      recBound?.takeover?.state === "bound" && recBound?.takeover?.newTaskId === "new-1" && recBound?.takeover?.releasedAt === undefined && recBound?.takeover?.releaseReason === undefined);
    check("16d 接手成功：按任务表 stage=resuming 校验后 bindJob 且恰启动 1 个新 job",
      bgFake.calls.waitQueries.includes("T-OLD") && bgFake.calls.jobBound.some((b: any) => b.taskId === "new-1" && b.jobId === "job-1") && jobs.started.length === 1);
    const env1 = h.envelopes[h.envelopes.length - 1];
    check("16d 接手成功：结果项为 submitted 并带 jobId=job-1",
      env1 !== undefined && env1.results?.[0]?.status === "submitted" && env1.results?.[0]?.jobId === "job-1");

    // ② 重放：返回既有绑定（同一 newTaskId）——不重复创建、不释放
    const text2: any = await h.tool.execute({ tasks: [{ id: "take-2", skill: "co-fixer", prompt: "接手任务重放" }], fromHandoffId: hidBind }, h.exec);
    const recReplay = hub.getRecord(hidBind);
    check("16d 重放文本：「接手绑定已存在（重放返回既有绑定」「不重复创建」", String(text2).includes("接手绑定已存在（重放返回既有绑定") && String(text2).includes("不重复创建"));
    check("16d 重放不重复创建 job（jobs.started 仍为 1）", jobs.started.length === 1);
    check("16d 重放不释放既有绑定：takeover 仍 bound/new-1 且无 releasedAt/releaseReason",
      recReplay?.takeover?.state === "bound" && recReplay?.takeover?.newTaskId === "new-1" && recReplay?.takeover?.releasedAt === undefined && recReplay?.takeover?.releaseReason === undefined
      && bgFake.calls.discarded.some((d: any) => d.taskId === "new-1" && d.reason === "takeover-replayed"));

    // ③ 校验失败：裁决已认领，但任务表未进入 resuming（stage=suspended）→ 释放预占（明确未创建）
    const text3: any = await h.tool.execute({ tasks: [{ id: "take-3", skill: "co-fixer", prompt: "接手任务3" }], fromHandoffId: hidBad }, h.exec);
    const recBad = hub.getRecord(hidBad);
    check("16d 校验失败 → releaseTakeover(explicitNotCreated)：takeover released/new-2 且 releaseReason 非空",
      recBad?.takeover?.state === "released" && recBad?.takeover?.newTaskId === "new-2" && typeof recBad?.takeover?.releaseReason === "string" && recBad.takeover.releaseReason.length > 0);
    check("16d 校验失败文本含「不能接手」与「任务表未进入 resuming」且未新建 job（仍 1 个）",
      String(text3).includes("不能接手") && String(text3).includes("任务表未进入 resuming") && jobs.started.length === 1);
    check("16d 校验失败走 discardTask(new-2, takeover-wait-invalid)", bgFake.calls.discarded.some((d: any) => d.taskId === "new-2" && d.reason === "takeover-wait-invalid"));

    // ④ jobs.start 失败且确认 runBodyStarted=false → 释放预占并丢弃新任务
    const jobsFail = makeJobsService({ failWith: "容量已满，无法创建 job" });
    const hFail = makeHarness({ hub, jobs: jobsFail, config: { backgroundTasks: bgFake.service }, settings: { schedule: { wallClockBudgetMs: 60_000 } } });
    const text4: any = await hFail.tool.execute({ tasks: [{ id: "take-4", skill: "co-fixer", prompt: "接手任务4" }], fromHandoffId: hidStartFail }, hFail.exec);
    const recStartFail = hub.getRecord(hidStartFail);
    check("16d jobs.start 失败 → 释放预占：takeover released/new-3 且 releaseReason 指明 jobs.start 未创建",
      recStartFail?.takeover?.state === "released" && recStartFail?.takeover?.newTaskId === "new-3" && String(recStartFail?.takeover?.releaseReason ?? "").includes("jobs.start"));
    check("16d jobs.start 失败：无新 job 启动（started=0）且文本含「后台 job 启动失败」", jobsFail.started.length === 0 && String(text4).includes("后台 job 启动失败"));
    check("16d jobs.start 失败走 discardTask(new-3, start-failed) 且任务表曾进入 resuming 校验（T-OLD3）",
      bgFake.calls.discarded.some((d: any) => d.taskId === "new-3" && d.reason === "start-failed") && bgFake.calls.waitQueries.includes("T-OLD3"));

    // ⑤ 并行冲突：该交接已被 other-task 预占 → 拒绝并行接手，既有预占保持不动
    const pre: any = hub.reserveTakeover({ handoffId: hidConflict, ownerSessionId: "p-bg", newTaskId: "other-task" });
    check("16d 预置：other-task 已预占 hid4（reserved）", pre?.ok === true && pre?.status === "reserved");
    const text5: any = await h.tool.execute({ tasks: [{ id: "take-5", skill: "co-fixer", prompt: "接手任务5" }], fromHandoffId: hidConflict }, h.exec);
    const recConflict = hub.getRecord(hidConflict);
    check("16d 并行冲突被拒：文本含「不得并行接手」，既有预占仍 reserved/other-task",
      String(text5).includes("不得并行接手") && recConflict?.takeover?.state === "reserved" && recConflict?.takeover?.newTaskId === "other-task" && recConflict?.takeover?.releasedAt === undefined);
    check("16d 并行冲突不新建 job（仍 1 个）且走 discardTask(new-4, takeover-conflict)",
      jobs.started.length === 1 && bgFake.calls.discarded.some((d: any) => d.taskId === "new-4" && d.reason === "takeover-conflict"));
    check("16d 接手链路未额外触发挂起端口（suspend 仅预置 4 次）", suspendCalls.length === suspendBeforeTakeover && suspendCalls.length === 4);
    check("16d 重派成功 bindTakeover 后收口：hub 记录 closed（close 端口恰 1 次、reason 指明重派接手已绑定）",
      recBound?.phase === "closed" && closeCalls.length === 1 && String(closeCalls[0]?.reason ?? "").includes("重派接手已绑定")
      && closeCalls[0]?.childSessionId === "c-old" && closeCalls[0]?.basis === "forced");
    check("16d bindTakeover 成功后旧任务等待记录关闭：closeHandoffWait(T-OLD, hidBind) 恰一次",
      bgFake.calls.waitClosed.length === 1 && bgFake.calls.waitClosed[0]?.taskId === "T-OLD" && bgFake.calls.waitClosed[0]?.handoffId === hidBind);
  }

  // 16e：旧句柄每 epoch 只消费一次——strict 重写后的第 2 个句柄 receipt 迟到（超时先到）：拿到即先消费 result 再 dispose
  {
    const GARBAGE_16E = "这就是一段普通说明文字，没有任何 JSON。";
    const strictRoutes16e = () => ([{ name: "co-explorer", outputContract: "strict" }] as any);
    const { hub } = makeM1Hub();
    const unhandledBefore = unhandled.length;
    let handlesSeen = 0;
    const h = makeHarness({
      hub,
      jobs: makeJobsService(),
      routes: strictRoutes16e,
      // 第 1 次派发立即完成但违约 → strict 重写；第 2 次派发的 receipt 晚到（> 墙钟预算），且 dispose 会同步 reject 自己的 result
      respond: (no) => (no === 1 ? COMPLETED(GARBAGE_16E) : COMPLETED("不应到达的第二次正文")),
      delayMsFor: (no) => (no === 2 ? 90 : undefined),
      rejectResultOnDisposeFor: (no) => no === 2,
      settings: { schedule: { wallClockBudgetMs: 40 } },
      onHandle: () => { handlesSeen += 1; },
    });
    await h.tool.execute({ tasks: [{ id: "b-epoch", skill: "co-explorer", prompt: "旧句柄一次性" }] }, h.exec);
    const done: any = await settleWithin(h.jobs!.started[0].done, 2000);
    check("16e 第 2 次派发 receipt 迟到：done 仍按墙钟超时收口（failed 含「超时」）",
      done !== "TIMEOUT" && done?.status === "failed" && String(done?.detail ?? "").includes("超时"));
    const drained = await waitFor(() => h.disposals.includes(2), 600);
    await new Promise(r => setTimeout(r, 15));
    check("16e 第 1 个句柄（重写前）已释放恰一次", h.disposals.filter((n: number) => n === 1).length === 1);
    check("16e 迟到的旧句柄：先消费 result 再 dispose（dispose 恰一次、同步 reject 不留无主拒绝）",
      drained === true && h.disposals.filter((n: number) => n === 2).length === 1 && h.disposals.length === 2 && unhandled.length === unhandledBefore);
    check("16e 每个 epoch 只消费一次旧句柄：不重复释放、不发起第 3 次派发",
      h.spawned.length === 2 && handlesSeen === 2 && h.disposals.length === 2);
    check("16e 无在途句柄时墙钟超时直接旧语义中断（不发起交接：hub 零记录）", hub.listRecords().length === 0);
  }

  // 16f：墙钟超时交接期间在途工具一直 running → hardCap（窗口+5s）到期绝不下发中断，改走挂起（假时钟拨快，不真等 5 秒）
  {
    const { reg } = makeM1Registry();
    const { hub, suspendCalls, closeCalls } = makeM1Hub({}, { verdictBudgetMs: 120_000 });
    const h = makeHarness({
      hub,
      jobs: makeJobsService(),
      config: { backgroundTasks: reg },
      settings: { schedule: { wallClockBudgetMs: 30 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不自行结算：在途工具一直 running */ }),
    });
    await h.tool.execute({ tasks: [{ id: "b-inflight", skill: "co-fixer", prompt: "在途工具不结束" }] }, h.exec);
    const reporting = await waitFor(() => hub.listRecords().some((r: any) => r.phase === "reporting"), 1200);
    const recBefore = hub.listRecords()[0];
    const hid = String(recBefore?.handoffId ?? "");
    const childKey = String(recBefore?.childSessionId ?? "b-inflight");
    hub.observeSessionEvent(childKey, { type: "tool/call", data: { name: "bash", callId: "call-bg-inflight", arguments: JSON.stringify({ command: "sleep 100" }) } });
    check("16f 前置：墙钟超时先发起交接（reporting）且确有在途工具", reporting && hid.length > 0 && hub.hasInFlightWork(hid) === true);
    const realNow16f = Date.now;
    const untilReal = async (cond: () => boolean, ms: number): Promise<boolean> => {
      const end = realNow16f() + ms;
      while (realNow16f() < end) { if (cond()) return true; await new Promise((r) => setTimeout(r, 10)); }
      return cond();
    };
    let suspendedObserved = false;
    try {
      Date.now = () => realNow16f() + 6000;
      suspendedObserved = await untilReal(() => hub.getRecord(hid)?.phase === "suspended", 1500);
    } finally {
      Date.now = realNow16f;
    }
    const done: any = h.jobs!.started[0] === undefined ? "NO-JOB" : await settleWithin(h.jobs!.started[0].done, 2000);
    const taskId = String((reg.list()[0] as any)?.taskId ?? "");
    const waitView: any = reg.getHandoffWait(taskId);
    const detail16f = String(done?.detail ?? "");
    check("16f hardCap 到点仍有在途工具 → 挂起而非强停：record phase=suspended、suspend 端口恰一次、close 端口 0 次", suspendedObserved && hub.getRecord(hid)?.phase === "suspended" && suspendCalls.length === 1 && closeCalls.length === 0);
    check("16f 绝不落下强停：job 终态按 timeout 收口且 detail 写「已挂起待主代理裁决」+在途工具原因",
      done !== "TIMEOUT" && done !== "NO-JOB" && done?.status === "timeout" && detail16f.includes("已挂起待主代理裁决（保留现场，不直接强停）") && detail16f.includes("仍有在途工具"));
    check("16f 终态摘要保留有界现场（已挂起待裁决头、≤1800 字节）",
      String(done?.result ?? "").startsWith("【cohub 交接摘要 · 已挂起待裁决】") && m1Utf8(String(done?.result ?? "")) <= TERMINAL_HANDOFF_SUMMARY_BYTES);
    check("16f 挂起期间不 abort 不 dispose（子会话保留待裁决）", h.controller.signal.aborted === false && h.disposals.length === 0);
    check("16f 任务表登记 handoffWait(stage=suspended)、终态按 timeout 收口且记录仍保留", waitView?.handoffId === hid && waitView?.stage === "suspended" && reg.get(taskId)?.state === "timeout" && reg.getHandoffWait(taskId) !== undefined);
  }

  // 16g（P4）：fromHandoffId 接手绑定成功后的旧轮收口——closeHandoff 失败（close 端口抛错）时
  // 不得 closeHandoffWait、不得 releaseSuspendedRun；hub 记录停在 closing（stopConfirmed=false），
  // 由可重试的到期守卫回收：close 成功后才 onExpired + releaseSuspendedRun（幂等恰一次）。
  {
    const closeCalls16g: any[] = [];
    const { hub, suspendCalls } = makeM1Hub({
      close: (input: any) => {
        closeCalls16g.push(input);
        if (closeCalls16g.length === 1) throw new Error("已发出 interrupt/cancel 但未在 50ms 内确认子会话已停：等待子会话 idle 超时");
      },
    }, { unresponsiveWindowMs: 120_000, verdictBudgetMs: 120_000 });
    const req16g: any = await hub.requestHandoff({
      taskId: "T-OLD-G", ownerSessionId: "p-bg", childSessionId: "c-old-g", runId: "r-old-g", round: 1, skill: "co-fixer", reason: "timeout", readScene: false,
    });
    const hid16g = String(req16g.handoffId);
    const sus16g: any = await hub.suspendHandoff(hid16g, { reason: "timeout", interrupt: true });
    const claim16g: any = hub.claimVerdict({ handoffId: hid16g, ownerSessionId: "p-bg", taskId: "T-OLD-G", runId: "r-old-g", verdict: "continue", controlId: "bgc-T-OLD-G" });
    let released16g = 0;
    registerSuspendedRunRelease(hid16g, () => { released16g += 1; });
    check("16g 前置：旧轮挂起成功且裁决已认领（continue）",
      sus16g?.ok === true && claim16g?.ok === true && claim16g?.status === "claimed" && suspendCalls.length === 1 && hub.getRecord(hid16g)?.phase === "suspended");
    const waitClosed16g: any[] = [];
    const bgService16g: any = {
      prepareTask(input: any) { return { taskId: "new-g1", ...input }; },
      bindJob() { return true; },
      bindAttempt() { return true; },
      settleTask() { return true; },
      discardTask() { return true; },
      async suspendForHandoff() { return { ok: true }; },
      getHandoffWait(taskId: string) {
        return taskId === "T-OLD-G"
          ? { taskId: "T-OLD-G", handoffId: hid16g, ownerSessionId: "p-bg", runId: "r-old-g", stage: "resuming", verdict: "continue" }
          : undefined;
      },
      closeHandoffWait(taskId: string, handoffId: string) { waitClosed16g.push({ taskId, handoffId }); return true; },
      expireHandoffWait() { return true; },
    };
    const h = makeHarness({ hub, jobs: makeJobsService(), config: { backgroundTasks: bgService16g }, settings: { schedule: { wallClockBudgetMs: 60_000 } } });
    await h.tool.execute({ tasks: [{ id: "g-take", skill: "co-fixer", prompt: "接手任务" }], fromHandoffId: hid16g }, h.exec);
    const rec16g: any = hub.getRecord(hid16g);
    const env16g = h.envelopes[h.envelopes.length - 1];
    check("16g bindTakeover 成功（takeover bound/new-g1）且新任务仍提交成功（close 失败不影响已提交的新任务）",
      rec16g?.takeover?.state === "bound" && rec16g?.takeover?.newTaskId === "new-g1"
      && env16g?.results?.[0]?.status === "submitted" && env16g?.results?.[0]?.jobId === "job-1");
    check("16g closeHandoff 失败（close 端口抛错）：hub 记录停在 closing、stopConfirmed=false、closeError 非空（close 端口恰 1 次）",
      rec16g?.phase === "closing" && rec16g?.stopConfirmed === false
      && typeof rec16g?.closeError === "string" && rec16g.closeError.length > 0 && closeCalls16g.length === 1);
    check("16g 收口未确认：不 closeHandoffWait（任务侧等待登记保留，0 次）", waitClosed16g.length === 0);
    check("16g 收口未确认：不 releaseSuspendedRun（旧 run 仍保留，未释放）", released16g === 0);
    // 真实路径在挂起成功时就已按冻结的 expiresAt 布防；这里用短退避守卫在到期点驱动重试（closing && stopConfirmed!==true 可回收）
    let expired16g = 0;
    scheduleVerdictExpiryGuard(hub, hid16g, Date.now() - 1, () => { expired16g += 1; },
      { retryMs: 5, maxRetryMs: 10, retryWindowMs: 3000, takeoverGraceMs: 40 });
    const closed16g = await waitFor(() => hub.getRecord(hid16g)?.phase === "closed", 1500);
    check("16g 到期守卫重试能回收：close 端口第二次成功 → 记录 closed、stopConfirmed=true（close 端口共 2 次）",
      closed16g && closeCalls16g.length === 2 && hub.getRecord(hid16g)?.stopConfirmed === true);
    check("16g 收口确认后才 onExpired + releaseSuspendedRun（各恰一次）", expired16g === 1 && released16g === 1);
  }

  // 16h（batch 侧 P1-hold 定向用例 + 到期清理）：挂起未确认（suspend 端口抛错）但确有在途工具 →
  // holdWithInFlight：不 abort / 不 dispose / 不 close，保留子会话与现场；按原 timeout 交出有界摘要。
  // 到期守卫（二次上限 verdictBudgetMs）到点按原 timeout 收口：closeHandoff(force) → onExpired(expireHandoffWait) → releaseSuspendedRun（dispose 恰一次）。
  {
    const { reg } = makeM1Registry();
    const expireCalls16h: any[] = [];
    const tasks16h: any = new Proxy({} as any, {
      get(_target: any, prop: string | symbol) {
        if (prop === "expireHandoffWait") {
          return (taskId: string, handoffId: string) => { expireCalls16h.push({ taskId, handoffId }); return reg.expireHandoffWait(taskId, handoffId); };
        }
        const value = (reg as any)[prop];
        return typeof value === "function" ? value.bind(reg) : value;
      },
    });
    const { hub, suspendCalls, closeCalls } = makeM1Hub({
      suspend: (input: any) => { suspendCalls.push(input); throw new Error("已发出 interrupt/cancel 但未在 50ms 内确认子会话已停：等待子会话 idle 超时"); },
    }, { unresponsiveWindowMs: 60, verdictBudgetMs: 400 });
    const h = makeHarness({
      hub,
      jobs: makeJobsService(),
      config: { backgroundTasks: tasks16h },
      settings: { schedule: { wallClockBudgetMs: 30 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不自行结算：在途工具一直 running */ }),
    });
    await h.tool.execute({ tasks: [{ id: "b-hold", skill: "co-fixer", prompt: "在途工具下挂起未确认" }] }, h.exec);
    const reporting = await waitFor(() => hub.listRecords().some((r: any) => r.phase === "reporting"), 1200);
    const recBefore = hub.listRecords()[0];
    const hid = String(recBefore?.handoffId ?? "");
    const childKey = String(recBefore?.childSessionId ?? "b-hold");
    hub.observeSessionEvent(childKey, { type: "tool/call", data: { name: "bash", callId: "call-bg-hold", arguments: JSON.stringify({ command: "sleep 100" }) } });
    // 交出完整五项交代（不靠假时钟）：等待循环因 report.complete 退出，而 hasInFlightWork 仍为 true → inFlightRisk 真实成立
    hub.observeSessionEvent(childKey, {
      type: "assistant/message",
      data: {
        message: {
          content: [{
            type: "text",
            text: "1. 已完成工作：保留了在途工具前的中间产物\n2. 当前步骤：正在做长时间构建\n3. 剩余事项：等待构建结束并核对产物\n4. 文件与命令现场：bash sleep 100 仍在运行\n5. 后续建议：保留现场，待主代理裁决",
          }],
        },
      },
    });
    check("16h 前置：墙钟超时先发起交接（reporting）且确有在途工具", reporting && hid.length > 0 && hub.hasInFlightWork(hid) === true);
    const done: any = h.jobs!.started[0] === undefined ? "NO-JOB" : await settleWithin(h.jobs!.started[0].done, 2000);
    const taskId = String((reg.list()[0] as any)?.taskId ?? "");
    const detail16h = String(done?.detail ?? "");
    const recHold: any = hub.getRecord(hid);
    check("16h 在途工具 + 挂起端口抛错 → 仍尝试挂起（suspend 恰 1 次）且记录停在 reporting、suspendError 非空",
      suspendCalls.length === 1 && recHold?.phase === "reporting" && typeof recHold?.suspendError === "string" && recHold.suspendError.length > 0);
    check("16h holdWithInFlight：不强停（close 端口 0 次、不 abort、不 dispose），done.status=timeout",
      closeCalls.length === 0 && h.controller.signal.aborted === false && h.disposals.length === 0
      && done !== "TIMEOUT" && done !== "NO-JOB" && done?.status === "timeout");
    check("16h holdWithInFlight detail：投递已送达，有在途工具 + 挂起未确认 + 未强停：保留子会话与现场",
      detail16h.includes("投递已送达，有在途工具") && detail16h.includes("挂起未确认") && detail16h.includes("未强停：保留子会话与现场"));
    check("16h holdWithInFlight 交出有界现场摘要（已挂起待裁决头、≤1800 字节）",
      String(done?.result ?? "").startsWith("【cohub 交接摘要 · 已挂起待裁决】") && m1Utf8(String(done?.result ?? "")) <= TERMINAL_HANDOFF_SUMMARY_BYTES);
    // 到期（二次上限，verdictBudgetMs=400ms，真实时钟）：守卫按原 timeout 收口 → onExpired（expireHandoffWait）→ releaseSuspendedRun（dispose 一次）
    const closed16h = await waitFor(() => hub.getRecord(hid)?.phase === "closed", 2500);
    await new Promise((r) => setTimeout(r, 30));
    check("16h 到期守卫收口：reporting → closed、close 端口恰 1 次、stopConfirmed=true",
      closed16h && closeCalls.length === 1 && hub.getRecord(hid)?.stopConfirmed === true);
    check("16h 到期 onExpired → expireHandoffWait 被调用恰一次（handoffId/taskId 对齐）",
      expireCalls16h.length === 1 && expireCalls16h[0]?.handoffId === hid && expireCalls16h[0]?.taskId === taskId);
    check("16h 到期收口成功后才释放挂起的 run：dispose 恰一次（保留期结束）、任务表无残留 handoffWait",
      h.disposals.length === 1 && h.disposals[0] === 1 && reg.getHandoffWait(taskId) === undefined);
  }

  // 16h2（到期清理 · 任务侧真实生效）：挂起成功路径登记 handoffWait(stage=suspended) → 二次上限到期（verdictBudgetMs 短窗口）→
  // 守卫收口 → onExpired → expireHandoffWait 真正清掉任务侧 handoffWait/handoffStage/handoffPartialRef → releaseSuspendedRun（dispose 恰一次）。
  {
    const { reg } = makeM1Registry();
    const { hub, suspendCalls, closeCalls } = makeM1Hub({
      readSession: () => ({
        events: [{
          seq: 1,
          type: "assistant/message",
          data: { message: { content: [{ type: "text", text: "仍在处理中，尚未交出交接说明" }] } },
        }],
      }),
    }, { unresponsiveWindowMs: 40, verdictBudgetMs: 450 });
    const h = makeHarness({
      hub,
      jobs: makeJobsService(),
      config: { backgroundTasks: reg },
      settings: { schedule: { wallClockBudgetMs: 25 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不结算、也不交完整五项：靠无响应窗口确认停住 */ }),
    });
    await h.tool.execute({ tasks: [{ id: "b-expire", skill: "co-fixer", prompt: "挂起到期清理" }] }, h.exec);
    const done: any = h.jobs!.started[0] === undefined ? "NO-JOB" : await settleWithin(h.jobs!.started[0].done, 2000);
    const taskId = String((reg.list()[0] as any)?.taskId ?? "");
    const waitBefore: any = reg.getHandoffWait(taskId);
    const hid = String(hub.listRecords()[0]?.handoffId ?? "");
    check("16h2 前置：无响应窗口确认停住 → 挂起成功（done.status=timeout），任务表登记 handoffWait(stage=suspended)",
      done !== "TIMEOUT" && done !== "NO-JOB" && done?.status === "timeout" && suspendCalls.length === 1 && closeCalls.length === 0
      && waitBefore?.handoffId === hid && waitBefore?.stage === "suspended" && hub.getRecord(hid)?.phase === "suspended");
    check("16h2 到期前保留 run（不 dispose、不 close）", h.disposals.length === 0 && h.controller.signal.aborted === false && reg.get(taskId)?.state === "timeout");
    const expired16h2 = await waitFor(() => hub.getRecord(hid)?.phase === "closed" && reg.getHandoffWait(taskId) === undefined, 3000);
    await new Promise((r) => setTimeout(r, 30));
    check("16h2 二次上限到期：守卫 closeHandoff(force) 收口成功（close 端口恰 1 次、stopConfirmed=true）",
      expired16h2 && closeCalls.length === 1 && hub.getRecord(hid)?.stopConfirmed === true);
    check("16h2 onExpired → expireHandoffWait 真正清理任务侧：handoffWait/handoffStage/handoffPartialRef 均清空（getHandoffWait 为 undefined）",
      reg.getHandoffWait(taskId) === undefined && JSON.stringify(reg.get(taskId)).includes("handoffWait") === false);
    check("16h2 收口成功后才 releaseSuspendedRun：挂起期间保留的 run 恰 dispose 一次", h.disposals.length === 1 && h.disposals[0] === 1);
  }

  // 16i（P6 真实宿主端口）：当 batch 墙钟超时挂起走 createHostHandoffPorts 的真实实现（不是 stub）——
  // 在途工具仍在跑时：真实端口优先走 subagents.interrupt（ancestor=owner），不落 cancel；有界等待 whenIdle；
  // 全程不 dispose、不 abort 父信号、不杀整个 run（保留 Activation / inbox / 可续接子会话），记录挂起成功且仍可裁决。
  {
    const { reg } = makeM1Registry();
    const interruptCalls: any[] = [];
    const cancelCalls: any[] = [];
    const sendMessageCalls: any[] = [];
    let childDisposed = 0;
    // batch 发交接时 hub 记录的 ownerSessionId 取自 resolveOwnerSessionId(exec) = exec.agent.session.header.id
    // （makeHarness 默认 "sess-bg"；真实宿主里 agent.id 与 session.header.id 是同一个 SessionId）
    let ownerId16i = "";
    const ownerHost: any = { id: "", status: "idle", followup: () => {}, steer: () => {}, inject: () => {} };
    const childHost: any = {
      id: "bg1",
      cancel: (cause: any, opts: any) => { cancelCalls.push({ cause, opts }); },
      whenIdle: () => Promise.resolve(),
      dispose: () => { childDisposed += 1; },
    };
    const agentsHost: any = { get: (id: string) => (id === ownerId16i || id === "p-bg" ? ownerHost : id === "bg1" ? childHost : undefined) };
    const subagentsHost: any = {
      sendMessage: (sender: any, target: string, content: any, opts: any) => {
        sendMessageCalls.push({ sender, target, content, opts });
        return "inbox-msg-16i";
      },
      interrupt: (target: string, authority: any) => { interruptCalls.push({ target, authority }); },
    };
    const hostCtx: any = {
      logger: { info: () => {}, warn: () => {} },
      get(name: string) {
        if (name === "agents") return agentsHost;
        if (name === "subagents") return subagentsHost;
        if (name === "sessionQuery") return { readSession: () => ({ events: [] }) };
        return undefined;
      },
    };
    const ports: any = createHostHandoffPorts(hostCtx, { stopConfirmTimeoutMs: 80 });
    const hub: any = createBackgroundHandoffHub({ ...ports, unresponsiveWindowMs: 60, verdictBudgetMs: 120_000 });
    const h = makeHarness({
      hub,
      jobs: makeJobsService(),
      config: { backgroundTasks: reg },
      settings: { schedule: { wallClockBudgetMs: 30 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不自行结算：在途工具一直 running */ }),
    });
    ownerId16i = String(h.exec.agent.session.header.id);
    ownerHost.id = ownerId16i;
    await h.tool.execute({ tasks: [{ id: "b-real", skill: "co-fixer", prompt: "真实端口挂起" }] }, h.exec);
    const reporting16i = await waitFor(() => hub.listRecords().some((r: any) => r.phase === "reporting"), 1200);
    const rec16i = hub.listRecords()[0];
    const hid16i = String(rec16i?.handoffId ?? "");
    const child16i = String(rec16i?.childSessionId ?? "");
    hub.observeSessionEvent(child16i, { type: "tool/call", data: { name: "bash", callId: "call-bg-real", arguments: JSON.stringify({ command: "sleep 100" }) } });
    check("16i 前置：真实端口 hub 发起交接（reporting）、真实 sendMessage 已投递到 bg1、确有在途工具",
      reporting16i && hid16i.length > 0 && child16i === "bg1" && hub.hasInFlightWork(hid16i) === true
      && sendMessageCalls.length >= 1 && sendMessageCalls[0]?.target === "bg1" && sendMessageCalls[0]?.sender === ownerHost);
    const realNow16i = Date.now;
    const untilReal16i = async (cond: () => boolean, ms: number): Promise<boolean> => {
      const end = realNow16i() + ms;
      while (realNow16i() < end) { if (cond()) return true; await new Promise((r) => setTimeout(r, 10)); }
      return cond();
    };
    let suspendedObserved = false;
    try {
      Date.now = () => realNow16i() + 6000;
      suspendedObserved = await untilReal16i(() => hub.getRecord(hid16i)?.phase === "suspended", 1500);
    } finally {
      Date.now = realNow16i;
    }
    const done: any = h.jobs!.started[0] === undefined ? "NO-JOB" : await settleWithin(h.jobs!.started[0].done, 2000);
    const detail16i = String(done?.detail ?? "");
    const recAfter16i: any = hub.getRecord(hid16i);
    check("16i 真实端口挂起成功：record phase=suspended、done.status=timeout 且写明保留现场不直接强停 + 仍有在途工具",
      suspendedObserved && recAfter16i?.phase === "suspended" && done !== "TIMEOUT" && done !== "NO-JOB" && done?.status === "timeout"
      && detail16i.includes("已挂起待主代理裁决（保留现场，不直接强停）") && detail16i.includes("仍有在途工具"));
    check("16i 真实端口打断当前轮：subagents.interrupt 恰 1 次（target=bg1、authority={kind:ancestor, agent:owner}），不落 cancel",
      interruptCalls.length === 1 && interruptCalls[0]?.target === "bg1" && interruptCalls[0]?.authority?.kind === "ancestor"
      && interruptCalls[0]?.authority?.agent === ownerHost && cancelCalls.length === 0);
    check("16i 真实端口不 dispose 子会话、不 dispose run 句柄、不 abort 父信号（保留 Activation / 可续接子会话）",
      childDisposed === 0 && h.disposals.length === 0 && h.controller.signal.aborted === false && h.spawned.length === 1);
    const taskId16i = String(recAfter16i?.taskId ?? "");
    const waitView16i: any = reg.getHandoffWait(taskId16i);
    check("16i 挂起后任务表登记 handoffWait(stage=suspended) 且终态按 timeout 收口（不是 completed）",
      waitView16i?.handoffId === hid16i && waitView16i?.stage === "suspended" && reg.get(taskId16i)?.state === "timeout");
    const claim16i: any = hub.claimVerdict({ handoffId: hid16i, ownerSessionId: ownerId16i, taskId: taskId16i, runId: "bg1", verdict: "continue", controlId: "bgc-16i" });
    check("16i 现场仍可裁决（claimVerdict(continue) 认领成功，保留的子会话可续接）", claim16i?.ok === true && claim16i?.status === "claimed");
  }

  // 16j（修 1 + 修 4 · batch 容量满拒建 hold）：hub 已满 → requestHandoff 返回带现场快照的合成回执（不登记 hub）→
  // holdWithInFlight 必须用拒建回执补现场：终态摘要非空且含现场 + expiresAt + 「不可裁决」明示；
  // 到期走 scheduleUnregisteredHoldExpiry：清任务侧 wait → fireInterrupt("timeout") 收口 run → releaseSuspendedRun（dispose 恰一次）。
  {
    const { reg } = makeM1Registry();
    const expireCalls16j: any[] = [];
    const tasks16j: any = new Proxy({} as any, {
      get(_target: any, prop: string | symbol) {
        if (prop === "expireHandoffWait") {
          return (taskId: string, handoffId: string) => { expireCalls16j.push({ taskId, handoffId }); return reg.expireHandoffWait(taskId, handoffId); };
        }
        const value = (reg as any)[prop];
        return typeof value === "function" ? value.bind(reg) : value;
      },
    });
    const { hub, suspendCalls, closeCalls } = makeM1Hub({}, { maxRecords: 4, unresponsiveWindowMs: 60, verdictBudgetMs: 350 });
    const fills16j: any[] = [];
    for (let i = 0; i < 4; i += 1) {
      fills16j.push(await hub.requestHandoff({ taskId: "T-FILL-" + i, ownerSessionId: "owner-fill-" + i, childSessionId: "c-fill-" + i, runId: "r-fill-" + i, round: 1, skill: "co-fixer", reason: "timeout", readScene: false }));
    }
    // 被拒子会话 bg1 的现场：只写入观察缓存（零 IO）；拒建回执据此固化有界现场与 partialSummary。
    hub.observeSessionEvent("bg1", { type: "tool/call", data: { name: "bash", callId: "call-bg-refuse", arguments: JSON.stringify({ command: "sleep 100" }) } });
    const h = makeHarness({
      hub,
      jobs: makeJobsService(),
      config: { backgroundTasks: tasks16j },
      settings: { schedule: { wallClockBudgetMs: 30 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不自行结算：在途工具一直 running */ }),
    });
    await h.tool.execute({ tasks: [{ id: "b-refuse", skill: "co-fixer", prompt: "容量满拒建 hold" }] }, h.exec);
    const done: any = h.jobs!.started[0] === undefined ? "NO-JOB" : await settleWithin(h.jobs!.started[0].done, 2000);
    const taskId = String((reg.list()[0] as any)?.taskId ?? "");
    const detail16j = String(done?.detail ?? "");
    const result16j = String(done?.result ?? "");
    check("16j 前置：hub 4 条活跃记录已满（全部真实登记），被拒的合成交接号不占位",
      fills16j.length === 4 && fills16j.every((r: any) => r?.ok === true) && fills16j.every((r: any) => hub.getRecord(r.handoffId) !== undefined)
      && hub.listRecords().length === 4 && hub.listRecords().every((r: any) => !String(r.handoffId).startsWith("hof:capacity-full")));
    check("16j 容量满拒建 → 进 hold：不挂起、不强停、不早释（suspend/close 端口 0 次、未 abort、未 dispose、done.status=timeout）",
      suspendCalls.length === 0 && closeCalls.length === 0 && h.controller.signal.aborted === false && h.disposals.length === 0
      && done !== "TIMEOUT" && done !== "NO-JOB" && done?.status === "timeout");
    check("16j 拒建 hold 后 hub 仍不登记合成交接号（listRecords 仍 4 条、无 hof:capacity-full 前缀）",
      hub.listRecords().length === 4 && hub.listRecords().every((r: any) => !String(r.handoffId).startsWith("hof:capacity-full")));
    check("16j 拒建 hold 的终态摘要非空且保留现场（已挂起待裁决头 / 现场·最近工具 bash / 缺回复标注 / ≤1800 字节）",
      result16j.startsWith("【cohub 交接摘要 · 已挂起待裁决】") && result16j.includes("现场·最近工具") && result16j.includes("bash[command/running]")
      && result16j.includes("尚未收到任何交接回复") && m1Utf8(result16j) <= TERMINAL_HANDOFF_SUMMARY_BYTES);
    check("16j hold 摘要与 detail 明示「本次未挂起、不可裁决」+ expiresAt + 预算（主代理可据此重派）",
      result16j.includes("【不可裁决】本次未挂起、不可裁决") && result16j.includes("如需继续请重派")
      && detail16j.includes("【不可裁决】本次未挂起、不可裁决") && detail16j.includes("预算 350ms")
      && /expiresAt=\d+/.test(detail16j) && result16j.length > 0 && detail16j.includes(result16j));
    check("16j detail 如实写明交接拒建（不冒充投递已送达）且指出有在途工具、挂起未确认、未强停",
      detail16j.includes("交接拒建") && detail16j.includes("有在途工具") && detail16j.includes("挂起未确认") && detail16j.includes("未强停：保留子会话与现场"));
    // 主代理在 hold 期间发裁决：仍被拒（不新增拒绝码），拒绝原因可理解
    await waitFor(() => reg.get(taskId)?.state === "timeout", 300);
    const actor16j = String((reg.list()[0] as any)?.ownerSessionId ?? "p-bg");
    const holdIdMatch = /【交接】(hof:capacity-full:[^\s：]+)/.exec(detail16j);
    const syntheticId16j = holdIdMatch === null ? "" : holdIdMatch[1]!;
    const steer16j: any = await reg.steer({ taskId, actorSessionId: actor16j, message: "", handoffId: syntheticId16j, verdict: "continue" });
    check("16j hold 期间主代理裁决仍被拒（既有 TERMINAL 码，原因写明没有等待裁决的挂起交接）",
      syntheticId16j.length > 0 && steer16j?.ok === false && steer16j?.code === "TERMINAL" && String(steer16j?.reason ?? "").includes("没有等待裁决的挂起交接"));
    // 到期（二次上限 350ms，真实时钟）：scheduleUnregisteredHoldExpiry → onExpired 清任务侧 → fireInterrupt 收口 → releaseSuspendedRun 释放 run
    const released16j = await waitFor(() => h.disposals.length === 1 && expireCalls16j.length === 1, 2500);
    await new Promise((r) => setTimeout(r, 80));
    check("16j 到期按 timeout 收口：run 恰 dispose 一次（disposals=[1]）、任务侧 expireHandoffWait 恰一次（合成 handoffId + taskId 对齐）",
      released16j && h.disposals.length === 1 && h.disposals[0] === 1 && expireCalls16j.length === 1
      && expireCalls16j[0]?.taskId === taskId && expireCalls16j[0]?.handoffId === syntheticId16j);
    check("16j 幂等：再等 80ms 不双释放（dispose/expire 仍各 1 次）、hub 不登记合成号、任务侧无残留 handoffWait",
      h.disposals.length === 1 && expireCalls16j.length === 1 && reg.getHandoffWait(taskId) === undefined
      && hub.listRecords().length === 4 && hub.listRecords().every((r: any) => !String(r.handoffId).startsWith("hof:capacity-full")));
  }

  // 16k（修 5 · 回落分支 close 失败挂守卫）：已确认无响应、suspend 端口抛错、观察缓存 idle（无在途工作）→
  // 非挂起回落：closeHandoff(force:false) 首次失败（记录停在 closing、stopConfirmed=false）→ fireInterrupt 收口 run（dispose 一次）→
  // 必须挂到期守卫；到期后守卫 force close 成功（close 端口第 2 次）→ onExpired → 记录 closed、不重复 dispose。
  {
    const { reg } = makeM1Registry();
    const expireCalls16k: any[] = [];
    const tasks16k: any = new Proxy({} as any, {
      get(_target: any, prop: string | symbol) {
        if (prop === "expireHandoffWait") {
          return (taskId: string, handoffId: string) => { expireCalls16k.push({ taskId, handoffId }); return reg.expireHandoffWait(taskId, handoffId); };
        }
        const value = (reg as any)[prop];
        return typeof value === "function" ? value.bind(reg) : value;
      },
    });
    const { hub, suspendCalls, closeCalls } = makeM1Hub({
      suspend: (input: any) => { suspendCalls.push(input); throw new Error("已发出 interrupt/cancel 但未在 50ms 内确认子会话已停：等待子会话 idle 超时"); },
      close: (input: any) => {
        closeCalls.push(input);
        if (closeCalls.length === 1) throw new Error("已发出 interrupt/cancel 但未在 1500ms 内确认子会话已停：等待子会话 idle 超时");
      },
    }, { unresponsiveWindowMs: 60, verdictBudgetMs: 350 });
    const h = makeHarness({
      hub,
      jobs: makeJobsService(),
      config: { backgroundTasks: tasks16k },
      settings: { schedule: { wallClockBudgetMs: 30 } },
      respond: () => new Promise<StubOutcome>(() => { /* 永不自行结算：靠无响应窗口 + idle 观察缓存走回落 */ }),
    });
    await h.tool.execute({ tasks: [{ id: "b-fallback", skill: "co-fixer", prompt: "回落分支 close 失败" }] }, h.exec);
    const reporting16k = await waitFor(() => hub.listRecords().some((r: any) => r.phase === "reporting"), 1200);
    const rec16k = hub.listRecords()[0];
    const hid = String(rec16k?.handoffId ?? "");
    const childKey = String(rec16k?.childSessionId ?? "");
    hub.observeSessionEvent(childKey, { type: "tool/call", data: { name: "bash", callId: "call-bg-fb", arguments: JSON.stringify({ command: "sleep 1" }) } });
    hub.observeSessionEvent(childKey, { type: "tool/result", data: { message: { toolCallId: "call-bg-fb", content: [{ type: "text", text: "ok" }] } } });
    check("16k 前置：墙钟超时先发起交接（reporting），工具已结束 → 观察缓存 idle（hasInFlightWork=false）",
      reporting16k && hid.length > 0 && childKey === "bg1" && hub.hasInFlightWork(hid) === false);
    const done: any = h.jobs!.started[0] === undefined ? "NO-JOB" : await settleWithin(h.jobs!.started[0].done, 2000);
    const taskId = String((reg.list()[0] as any)?.taskId ?? "");
    const recClosing: any = hub.getRecord(hid);
    check("16k 前置：无在途工作 + suspend 端口抛错 → 回落强停收口（done.status=failed 且 detail 含超时、run dispose 恰一次、不 abort 父信号）",
      done !== "TIMEOUT" && done !== "NO-JOB" && done?.status === "failed" && String(done?.detail ?? "").includes("超时") && suspendCalls.length === 1
      && h.disposals.length === 1 && h.disposals[0] === 1 && h.controller.signal.aborted === false);
    check("16k 首次 close 失败（非强制：basis=unresponsive）→ 记录停在 closing 且 stopConfirmed=false（不冒充已停）",
      closeCalls.length === 1 && closeCalls[0]?.basis === "unresponsive" && recClosing?.phase === "closing"
      && recClosing?.stopConfirmed === false && typeof recClosing?.closeError === "string" && recClosing.closeError.length > 0);
    // 到期（verdictBudgetMs=350ms，真实时钟）：close 失败留下的 closing 记录不得只进不出 —— 守卫重试 force close 成功收口
    const closed16k = await waitFor(() => hub.getRecord(hid)?.phase === "closed" && closeCalls.length === 2, 2500);
    await new Promise((r) => setTimeout(r, 40));
    check("16k 回落分支 close 失败已挂到期守卫：到期后 close 重试成功（close 端口恰 2 次）→ 记录 closed、stopConfirmed=true",
      closed16k && closeCalls.length === 2 && hub.getRecord(hid)?.phase === "closed" && hub.getRecord(hid)?.stopConfirmed === true);
    check("16k 到期守卫 onExpired → expireHandoffWait 恰一次且不重复 dispose（run 仅 dispose 一次）",
      expireCalls16k.length === 1 && expireCalls16k[0]?.taskId === taskId && expireCalls16k[0]?.handoffId === hid
      && h.disposals.length === 1);
  }

  // ══════════════════════════════════════════════════════════════════════════
  group("17. 主动取消先交接再停（批量：delegate_control / job_kill / 重入 / 完成竞态 / teardown）");
  const FIVE_REPLY_17 = [
    "1. 已完成工作：C1-五项完成（已核对现场并写好草稿）",
    "2. 当前步骤：C1-五项步骤（正在整理收尾说明）",
    "3. 剩余事项：C1-五项剩余（仅剩回归测试未跑）",
    "4. 文件与命令现场：C1-五项现场（改了 a.ts，跑过 ls）",
    "5. 后续建议：C1-五项建议（接手后先跑测试）",
  ].join("\n");
  const FIVE_LABELS_17 = ["交接·已完成工作", "交接·当前步骤", "交接·剩余事项", "交接·文件与命令现场", "交接·后续建议"];

  /** 带宿主 kill 语义的 jobs 桩：kill 同步调 producer.cancel(reason)，终态后返回 already-finished */
  const makeCancelJobs17 = () => {
    const started: any[] = [];
    const service = {
      start(spec: any) {
        const record: any = { spec, cancelCalls: 0, producerCancelCalls: 0, doneSettled: undefined };
        const handle = spec.run();
        record.handle = handle;
        record.done = handle.done.then((o: any) => { record.doneSettled = o; return o; });
        void record.done.catch(() => { /* 防无主拒绝 */ });
        record.producerCancel = (reason?: unknown) => {
          record.producerCancelCalls += 1;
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

  const makeCancelHub17 = (opts: {
    windowMs?: number;
    sendError?: Error;
    autoReply?: string;
    autoReplyDelayMs?: number;
    fallbackChildId?: string;
    readEvents?: () => any[];
    hangClose?: boolean;
    onEvent?: (ev: any) => void;
  } = {}) => {
    const suspendCalls: any[] = [];
    const closeCalls: any[] = [];
    const sendCalls: any[] = [];
    const stages: string[] = [];
    const closedTexts: string[] = [];
    const closedNotices: any[] = [];
    let hubRef: any;
    const hub: any = createBackgroundHandoffHub({
      unresponsiveWindowMs: opts.windowMs ?? 200,
      verdictBudgetMs: 60_000,
      sendInstruction: (input: any) => {
        sendCalls.push(input);
        if (opts.sendError !== undefined) throw opts.sendError;
        if (opts.autoReply !== undefined) {
          const childId = String(input?.childSessionId ?? input?.childId ?? "") || (opts.fallbackChildId ?? "bg1");
          const text = opts.autoReply;
          setTimeout(() => {
            hubRef.observeSessionEvent(childId, {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text }] } },
            });
          }, opts.autoReplyDelayMs ?? 20);
        }
        return "m-cancel-" + sendCalls.length;
      },
      readSession: () => ({ events: opts.readEvents !== undefined ? opts.readEvents() : [] }),
      suspend: (input: any) => { suspendCalls.push(input); },
      close: (input: any) => {
        closeCalls.push(input);
        if (opts.hangClose === true) return new Promise<void>(() => { /* 模拟强停确认端口挂起 */ });
      },
    });
    hubRef = hub;
    // 与生产一致：input 入账 notifier 补齐 noticeId/dedupeKey 后用 formatBackgroundHandoffNotice 渲染
    const notifier = createBackgroundHandoffNotifier({ autoRetry: false, deliver: () => {} });
    notifier.on((notice: any) => {
      if (notice.stage === "closed") {
        closedNotices.push(notice);
        closedTexts.push(formatBackgroundHandoffNotice(notice));
      }
    });
    const unsub = hub.subscribe((ev: any) => {
      if (opts.onEvent !== undefined) opts.onEvent(ev);
      const input = handoffEventToNoticeInput(ev, { summaryBytes: 4096 });
      if (input !== undefined) {
        stages.push(input.stage);
        notifier.notify(input);
      }
    });
    return {
      hub, suspendCalls, closeCalls, sendCalls, stages, closedTexts, closedNotices,
      dispose() { try { unsub(); } catch { /* ignore */ } notifier.dispose(); hub.dispose(); },
    };
  };
  const ownerExec17 = (h: any) => ({ agent: h.exec.agent, signal: undefined });

  // 17a（B1 + B5 delegate_control）：批量取消 + 五项回复 → 摘要含五项、cohub cancelled（非 timeout）、closed、不挂起、只交接一次
  {
    const reg: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobs = makeCancelJobs17();
    const hc = makeCancelHub17({ windowMs: 5000, autoReply: FIVE_REPLY_17 });
    const h = makeHarness({
      hub: hc.hub, jobs, config: { backgroundTasks: reg },
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      settleOnAbort: true, respond: () => new Promise<StubOutcome>(() => { /* 不自行完成 */ }),
    });
    await h.tool.execute({ tasks: [{ id: "c1", skill: "co-fixer", prompt: "任务 17a" }] }, h.exec);
    await waitFor(() => h.spawned.length === 1 && reg.list().length === 1, 500);
    const taskId = String(reg.list()[0]?.taskId ?? "");
    const control: any = createDelegateControlTool({}, { backgroundTasks: reg });
    const t0 = Date.now();
    const cancelRes: any = await settleWithin(control.execute({ action: "cancel", taskId }, ownerExec17(h)), 2000);
    const done: any = await settleWithin(jobs.started[0].done, 3000);
    const elapsed = Date.now() - t0;
    const rec: any = hc.hub.listRecords().find((r: any) => r.reason === "cancel");
    const snap: any = reg.get(taskId);
    check("17a delegate_control cancel 成功返回 ok:true（未被拒）", cancelRes !== "TIMEOUT" && cancelRes?.ok === true);
    check("17a 子代理五项提前收口 → done 及时 killed（远小于 5s 窗口）且非 timeout/completed",
      done !== "TIMEOUT" && done?.status === "killed" && elapsed < 3000);
    check("17a cohub 控制表终态为 cancelled（不是 timeout）", snap?.state === "cancelled");
    check("17a 非 completed 终态不留可读 resultRef（readResult 返回 undefined）", (await reg.readResult(taskId, 0, 64)) === undefined);
    check("17a hub 阶段 closed、stopConfirmed=true，suspend 从未调用",
      rec?.phase === "closed" && rec?.stopConfirmed === true && hc.suspendCalls.length === 0);
    check("17a 只交接一次（send=1, close=1），阶段序列恰为 [reporting, closed]",
      hc.sendCalls.length === 1 && hc.closeCalls.length === 1 && hc.stages.join(",") === "reporting,closed");
    const text17a = hc.closedTexts[hc.closedTexts.length - 1] ?? "";
    check("17a closed 摘要含子代理回复的五项具体内容与全部五项标签",
      FIVE_LABELS_17.every((l) => text17a.includes(l)) && ["C1-五项完成", "C1-五项步骤", "C1-五项剩余", "C1-五项现场", "C1-五项建议"].every((v) => text17a.includes(v)));
    check("17a closed 摘要尾注标明主动取消收口按 cancelled 结算且不冒充挂起",
      text17a.includes("主动取消已收口") && text17a.includes("任务按 cancelled 结算") && !text17a.includes("已挂起待裁决"));
    check("17a 取消交接窗口未把子代理正文冒充 completed 正文（job done 无成功正文 result）",
      done === "TIMEOUT" || done.result === undefined || !String(done.result).includes("C1-五项完成"));
    hc.dispose();
  }

  // 17b（B2）：批量取消 + 子代理不回复 → 短窗口到期强停，仍推出现场摘要（工具/命令/轮次 + 缺项标注），终态 cancelled
  {
    const sceneEvents = [
      { type: "tool/call", seq: 1, data: { name: "bash", callId: "call-17b", arguments: JSON.stringify({ command: "git status --short" }) } },
      { type: "tool/result", seq: 2, data: { message: { toolCallId: "call-17b", content: [{ type: "text", text: "M src/a.ts" }], isError: false } } },
      { type: "turn/end", seq: 3, data: { reason: { kind: "error", error: { code: "UPSTREAM_RESET", message: "连接被重置" } } } },
    ];
    const reg: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobs = makeCancelJobs17();
    const hc = makeCancelHub17({ windowMs: 120, readEvents: () => sceneEvents });
    const h = makeHarness({
      hub: hc.hub, jobs, config: { backgroundTasks: reg },
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      settleOnAbort: true, respond: () => new Promise<StubOutcome>(() => { /* 子代理永不回复 */ }),
    });
    await h.tool.execute({ tasks: [{ id: "c2", skill: "co-fixer", prompt: "任务 17b" }] }, h.exec);
    await waitFor(() => h.spawned.length === 1 && reg.list().length === 1, 500);
    // 子代理取消前已在干活的现场（observer 实时观察 + collectScene 回读双通道同源事件）
    for (const ev of sceneEvents) hc.hub.observeSessionEvent("bg1", ev);
    const taskId = String(reg.list()[0]?.taskId ?? "");
    const t0 = Date.now();
    await reg.cancel({ taskId, actorSessionId: "p-bg", reason: "用户取消-不回复" });
    const done: any = await settleWithin(jobs.started[0].done, 2000);
    const elapsed = Date.now() - t0;
    const rec: any = hc.hub.listRecords().find((r: any) => r.reason === "cancel");
    const text17b = hc.closedTexts[hc.closedTexts.length - 1] ?? "";
    check("17b 子代理不回复 → 等满短窗口后强停（elapsed ≥100ms 且 <2000ms，不等 10s 默认窗口）",
      done !== "TIMEOUT" && done?.status === "killed" && elapsed >= 100 && elapsed < 2000);
    check("17b cohub 终态 cancelled（不是 timeout）", reg.get(taskId)?.state === "cancelled");
    check("17b hub closed、缺回复标记 reportMissing=true、suspend 0 次",
      rec?.phase === "closed" && rec?.reportMissing === true && hc.suspendCalls.length === 0);
    check("17b 未收到回复仍推出 closed 现场摘要且含缺项标注",
      text17b.includes("主动取消已收口") && text17b.includes("（未收到，缺项）") && text17b.includes("尚未收到任何交接回复"));
    check("17b 现场摘要含观察推断的现场工具 bash、命令 git 及轮次结束信息",
      text17b.includes("现场·最近工具") && text17b.includes("bash")
      && text17b.includes("现场·命令") && text17b.includes("git")
      && text17b.includes("现场·轮次结束"));
    hc.dispose();
  }

  // 17c（B3）：hub 不可用 / 无 childId / requestHandoff 返回 ok:false → 立即停，不卡住、不等满窗口
  {
    // 17c-1 hub 不可用（无交接服务）
    const reg1: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobs1 = makeCancelJobs17();
    const h1 = makeHarness({
      jobs: jobs1, config: { backgroundTasks: reg1 },
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      settleOnAbort: true, respond: () => new Promise<StubOutcome>(() => {}),
    });
    await h1.tool.execute({ tasks: [{ id: "c3a", skill: "co-fixer", prompt: "无 hub" }] }, h1.exec);
    await waitFor(() => h1.spawned.length === 1 && reg1.list().length === 1, 500);
    const taskId1 = String(reg1.list()[0]?.taskId ?? "");
    const t1 = Date.now();
    await reg1.cancel({ taskId: taskId1, actorSessionId: "p-bg", reason: "无 hub 取消" });
    const done1: any = await settleWithin(jobs1.started[0].done, 600);
    check("17c-1 无 hub → 立即强停（<500ms 结算 killed），终态 cancelled 非 timeout",
      done1 !== "TIMEOUT" && done1?.status === "killed" && (Date.now() - t1) < 500 && reg1.get(taskId1)?.state === "cancelled");

    // 17c-2 无 childId（startActivation 回执 childId 为空串）
    const reg2: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobs2 = makeCancelJobs17();
    const hc2 = makeCancelHub17({ windowMs: 5000 });
    const h2 = makeHarness({
      hub: hc2.hub, jobs: jobs2, config: { backgroundTasks: reg2 },
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      settleOnAbort: true, respond: () => new Promise<StubOutcome>(() => {}),
      onHandle: (handle: any) => { handle.childId = ""; },
    });
    await h2.tool.execute({ tasks: [{ id: "c3b", skill: "co-fixer", prompt: "无 childId" }] }, h2.exec);
    await waitFor(() => h2.spawned.length === 1 && reg2.list().length === 1, 500);
    await new Promise((r) => setTimeout(r, 20)); // 等 attempt 绑定完成（childId 仍为空）
    const taskId2 = String(reg2.list()[0]?.taskId ?? "");
    const t2 = Date.now();
    await reg2.cancel({ taskId: taskId2, actorSessionId: "p-bg", reason: "无 childId 取消" });
    const done2: any = await settleWithin(jobs2.started[0].done, 600);
    check("17c-2 无 childId → 立即强停（<500ms 结算 killed），不发交接指令、终态 cancelled",
      done2 !== "TIMEOUT" && done2?.status === "killed" && (Date.now() - t2) < 500
      && hc2.sendCalls.length === 0 && reg2.get(taskId2)?.state === "cancelled");
    hc2.dispose();

    // 17c-3 requestHandoff 返回 ok:false（sendInstruction 抛错 → delivery failed）
    const reg3: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobs3 = makeCancelJobs17();
    const hc3 = makeCancelHub17({ windowMs: 5000, sendError: new Error("inbox closed") });
    const h3 = makeHarness({
      hub: hc3.hub, jobs: jobs3, config: { backgroundTasks: reg3 },
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      settleOnAbort: true, respond: () => new Promise<StubOutcome>(() => {}),
    });
    await h3.tool.execute({ tasks: [{ id: "c3c", skill: "co-fixer", prompt: "投递失败" }] }, h3.exec);
    await waitFor(() => h3.spawned.length === 1 && reg3.list().length === 1, 500);
    const taskId3 = String(reg3.list()[0]?.taskId ?? "");
    const t3 = Date.now();
    await reg3.cancel({ taskId: taskId3, actorSessionId: "p-bg", reason: "投递失败取消" });
    const done3: any = await settleWithin(jobs3.started[0].done, 800);
    check("17c-3 requestHandoff ok:false → 立即停（<800ms，不等 5s 窗口）结算 killed，终态 cancelled",
      done3 !== "TIMEOUT" && done3?.status === "killed" && (Date.now() - t3) < 800
      && hc3.sendCalls.length === 1 && reg3.get(taskId3)?.state === "cancelled");
    await waitFor(() => hc3.closeCalls.length === 1, 500);
    check("17c-3 未送达交接后台清理 close 已发出、suspend 从未调用", hc3.closeCalls.length === 1 && hc3.suspendCalls.length === 0);
    hc3.dispose();
  }

  // 17d（B4）：已完成按 completed 不抢占；区分「子代理 result completed 但 body 未完成（saveText 挂起）」
  {
    // 17d-1 整项 body 已 completed → 即使直调 producer.cancel（job_kill）也不抢占、不发起交接
    const regA: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobsA = makeCancelJobs17();
    const hcA = makeCancelHub17({ windowMs: 5000 });
    const hA = makeHarness({
      hub: hcA.hub, jobs: jobsA, config: { backgroundTasks: regA },
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      respond: () => COMPLETED("17d1-最终成功正文-COMPLETED-OK"),
    });
    await hA.tool.execute({ tasks: [{ id: "c4a", skill: "co-fixer", prompt: "已完成任务" }] }, hA.exec);
    const doneA: any = await settleWithin(jobsA.started[0].done, 2000);
    await waitFor(() => regA.get(String(regA.list({ includeTerminal: true })[0]?.taskId ?? ""))?.state === "completed", 500);
    const taskIdA = String(regA.list({ includeTerminal: true })[0]?.taskId ?? "");
    jobsA.started[0].producerCancel(); // 任务已完成后再到达的取消（job_kill 直调 producer.cancel）
    await new Promise((r) => setTimeout(r, 60)); // 跨过 onCancelRequest 的 20ms grace 与微任务
    await regA.cancel({ taskId: taskIdA, actorSessionId: "p-bg", reason: "迟到取消" });
    check("17d-1 body 已 completed：迟到取消（job_kill 直调 + service.cancel）均不抢占，仍 completed",
      doneA?.status === "completed" && regA.get(taskIdA)?.state === "completed");
    check("17d-1 交接未发起（无 handoff 记录、send=0），completed 正文仍可读",
      hcA.hub.listRecords().length === 0 && hcA.sendCalls.length === 0
      && String(doneA?.result ?? "").includes("17d1-最终成功正文-COMPLETED-OK")
      && (await regA.readResult(taskIdA, 0, 200)) !== undefined);
    hcA.dispose();

    // 17d-2 子代理 result 已 completed，但整项 body 卡在 saveText 落盘 → 取消仍赢（cancelled），迟到 saveText 不复活终态
    const LONG_17 = "17d2-超长正文触发落盘".repeat(40);
    let saveCalls = 0;
    let releaseSave: (v: any) => void = () => {};
    const savePromise = new Promise<any>((resolve) => { releaseSave = resolve; });
    const regB: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobsB = makeCancelJobs17();
    const hcB = makeCancelHub17({ windowMs: 5000, autoReply: FIVE_REPLY_17, autoReplyDelayMs: 15 });
    const hB = makeHarness({
      hub: hcB.hub, jobs: jobsB, config: { backgroundTasks: regB },
      settings: { schedule: { wallClockBudgetMs: 60_000 }, resultBudget: { enabled: true, batchTaskMaxChars: 200 } },
      respond: () => COMPLETED(LONG_17),
      spillStore: { saveText: () => { saveCalls += 1; return savePromise; } },
    });
    await hB.tool.execute({ tasks: [{ id: "c4b", skill: "co-fixer", prompt: "saveText 挂起任务" }] }, hB.exec);
    const saveEntered = await waitFor(() => saveCalls === 1, 500);
    check("17d-2 前置区分成立：子代理 result 已 completed 并已进 saveText 落盘，但整项 body 尚未结算",
      saveEntered && jobsB.started[0].doneSettled === undefined && hB.disposals.length === 0);
    const taskIdB = String(regB.list()[0]?.taskId ?? "");
    await regB.cancel({ taskId: taskIdB, actorSessionId: "p-bg", reason: "saveText 挂起时取消" });
    const doneB: any = await settleWithin(jobsB.started[0].done, 2500);
    check("17d-2 result completed 但 body 未完成 → 不误判为已完成：先交接（send=1, close=1）再停为 killed/cancelled",
      doneB !== "TIMEOUT" && doneB?.status === "killed" && regB.get(taskIdB)?.state === "cancelled"
      && hcB.sendCalls.length === 1 && hcB.closeCalls.length === 1 && hcB.suspendCalls.length === 0);
    // 现在才让迟到 saveText 完成：迟到结算必须被丢弃，终态与 resultRef 均不复活
    releaseSave({ locator: "spill://late-17d2", bytes: 4096, retrievalHint: "late" });
    await new Promise((r) => setTimeout(r, 50));
    check("17d-2 迟到 saveText 完成后终态仍 cancelled、仍无可读 resultRef（迟到结算隔离未破坏）",
      regB.get(taskIdB)?.state === "cancelled" && jobsB.started[0].doneSettled?.status === "killed"
      && (await regB.readResult(taskIdB, 0, 64)) === undefined);
    hcB.dispose();
  }

  // 17e（B5）：job_kill 单独入口走交接；job_kill 与 delegate_control 双入口并发重入只交接一次
  {
    // 17e-1 仅 job_kill（jobs.kill → producer.cancel）触发交接，控制表由 settleTask 自己写成 cancelled
    const regA: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobsA = makeCancelJobs17();
    const hcA = makeCancelHub17({ windowMs: 5000, autoReply: FIVE_REPLY_17 });
    const hA = makeHarness({
      hub: hcA.hub, jobs: jobsA, config: { backgroundTasks: regA },
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      settleOnAbort: true, respond: () => new Promise<StubOutcome>(() => {}),
    });
    await hA.tool.execute({ tasks: [{ id: "c5a", skill: "co-fixer", prompt: "job_kill 取消" }] }, hA.exec);
    await waitFor(() => hA.spawned.length === 1 && regA.list().length === 1, 500);
    const taskIdA = String(regA.list()[0]?.taskId ?? "");
    const killRes = jobsA.service.kill("job-1", "sess-bg");
    const doneA: any = await settleWithin(jobsA.started[0].done, 3000);
    check("17e-1 宿主 job_kill（jobs.kill → producer.cancel）单独触发交接并收口为 killed",
      killRes === "requested" && doneA !== "TIMEOUT" && doneA?.status === "killed");
    check("17e-1 无 control cancel 兜底时 settleTask 自己把控制表写为 cancelled，摘要五项齐全",
      regA.get(taskIdA)?.state === "cancelled" && hcA.closeCalls.length === 1 && hcA.sendCalls.length === 1
      && (hcA.closedTexts[hcA.closedTexts.length - 1] ?? "").includes("C1-五项完成")
      && hcA.suspendCalls.length === 0);
    hcA.dispose();

    // 17e-2 job_kill 与 delegate_control cancel 同时到达 → 重入去重只交接一次
    const regB: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobsB = makeCancelJobs17();
    const hcB = makeCancelHub17({ windowMs: 5000, autoReply: FIVE_REPLY_17, autoReplyDelayMs: 60 });
    const hB = makeHarness({
      hub: hcB.hub, jobs: jobsB, config: { backgroundTasks: regB },
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      settleOnAbort: true, respond: () => new Promise<StubOutcome>(() => {}),
    });
    await hB.tool.execute({ tasks: [{ id: "c5b", skill: "co-fixer", prompt: "双入口重入" }] }, hB.exec);
    await waitFor(() => hB.spawned.length === 1 && regB.list().length === 1, 500);
    const taskIdB = String(regB.list()[0]?.taskId ?? "");
    const controlB: any = createDelegateControlTool({}, { backgroundTasks: regB });
    const killP = Promise.resolve(jobsB.service.kill("job-1", "sess-bg"));
    const ctlP = controlB.execute({ action: "cancel", taskId: taskIdB }, ownerExec17(hB));
    const producerAgainP = Promise.resolve(jobsB.started[0].producerCancel());
    const [killResB] = await Promise.all([killP, ctlP, producerAgainP]);
    const doneB: any = await settleWithin(jobsB.started[0].done, 3000);
    check("17e-2 job_kill + delegate_control cancel + 重复 producer.cancel 并发重入：只交接一次、只 close 一次",
      killResB === "requested" && doneB?.status === "killed" && regB.get(taskIdB)?.state === "cancelled"
      && hcB.sendCalls.length === 1 && hcB.closeCalls.length === 1 && hcB.suspendCalls.length === 0);
    hcB.dispose();
  }

  // 17f（B7）：teardown / owner 释放立即停不走 10s 窗口；user 取消在途遇 teardown 立即强停（不被挂起的 close 拖住）
  {
    // 17f-1 owner 释放（releaseSession → reason="owner-released"）：默认 10s 窗口下 <500ms 结算
    check("17f-0 默认无响应窗口常量保持 10 秒（用于证明 teardown 不等它）", DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS === 10_000);
    const regA: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobsA = makeCancelJobs17();
    const hcA = makeCancelHub17({ windowMs: DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS, hangClose: true });
    const hA = makeHarness({
      hub: hcA.hub, jobs: jobsA, config: { backgroundTasks: regA },
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      settleOnAbort: true, respond: () => new Promise<StubOutcome>(() => {}),
    });
    await hA.tool.execute({ tasks: [{ id: "c7a", skill: "co-fixer", prompt: "owner 释放" }] }, hA.exec);
    await waitFor(() => hA.spawned.length === 1 && regA.list()[0]?.jobId !== undefined, 500);
    const taskIdA = String(regA.list()[0]?.taskId ?? "");
    const ownerIdA = String(regA.list()[0]?.ownerSessionId ?? "sess-bg");
    const tA = Date.now();
    const relP = regA.releaseSession(ownerIdA).catch(() => undefined);
    const doneA: any = await settleWithin(jobsA.started[0].done, 1500);
    const elapsedA = Date.now() - tA;
    await relP;
    check("17f-1 owner 释放 → 立即停（<500ms 结算 killed，不等 10s 窗口），suspend 0 次且未进入交接窗口等待",
      doneA !== "TIMEOUT" && doneA?.status === "killed" && elapsedA < 500 && hcA.suspendCalls.length === 0 && hcA.sendCalls.length === 0);
    check("17f-1 owner 释放后控制表终态非 timeout 且无可读 resultRef",
      regA.get(taskIdA)?.state !== "timeout" && regA.get(taskIdA)?.state !== "completed"
      && (await regA.readResult(taskIdA, 0, 64)) === undefined);

    // 17f-2 user 取消已进入交接轮询（窗口 10s）→ teardown（父轮 abort）打断交接立即强停，不等窗口也不等挂起的 closePort
    const regB: any = createBackgroundTaskRegistry({ publish: () => {} });
    const jobsB = makeCancelJobs17();
    const hcB = makeCancelHub17({ windowMs: DEFAULT_HANDOFF_UNRESPONSIVE_WINDOW_MS, hangClose: true });
    const hB = makeHarness({
      hub: hcB.hub, jobs: jobsB, config: { backgroundTasks: regB },
      settings: { schedule: { wallClockBudgetMs: 60_000 } },
      settleOnAbort: true, respond: () => new Promise<StubOutcome>(() => {}),
    });
    await hB.tool.execute({ tasks: [{ id: "c7b", skill: "co-fixer", prompt: "取消在途遇 teardown" }] }, hB.exec);
    await waitFor(() => hB.spawned.length === 1 && regB.list()[0]?.jobId !== undefined, 500);
    const taskIdB = String(regB.list()[0]?.taskId ?? "");
    const ctlB: any = createDelegateControlTool({}, { backgroundTasks: regB });
    const cancelPB = ctlB.execute({ action: "cancel", taskId: taskIdB }, ownerExec17(hB));
    const reportingB = await waitFor(() => hcB.hub.listRecords().some((r: any) => r.reason === "cancel" && r.phase === "reporting"), 1000);
    const tB = Date.now();
    hB.controller.abort(); // teardown：父轮 abort
    const doneB: any = await settleWithin(jobsB.started[0].done, 1500);
    const elapsedB = Date.now() - tB;
    await cancelPB;
    check("17f-2 前置：user 取消已进入 reporting（窗口 10s，子代理未回复）", reportingB);
    check("17f-2 交接在途收到 teardown（父轮 abort）→ <500ms 立即结算 killed，不等 10s 窗口也不等挂起的 close 端口",
      doneB !== "TIMEOUT" && doneB?.status === "killed" && elapsedB < 500);
    check("17f-2 teardown 打断交接时不调 suspend、控制表终态非 timeout",
      hcB.suspendCalls.length === 0 && regB.get(taskIdB)?.state !== "timeout");
    hcB.dispose();
    hcA.dispose();
  }

  check("全程无 unhandledRejection（取消/超时/孤儿清理都不留无主拒绝）", unhandled.length === 0);
  console.log("\n总计：" + (pass + fail) + " 条断言，PASS " + pass + "，FAIL " + fail);
  process.exit(fail ? 1 : 0);
}

await main();
