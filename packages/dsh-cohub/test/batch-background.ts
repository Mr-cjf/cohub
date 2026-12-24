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
  /**
   * 观测 / 装饰每个子代理句柄。
   * 用例 14 用它把 job cancel 精确排进「receipt 回调已执行、raceInterrupt 续体尚未恢复」的微任务间隙。
   */
  onHandle?: (handle: any, spawnNo: number) => void;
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
    get(name: string) { return name === "spillStore" ? options.spillStore : undefined; },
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
        if (options.delayMs !== undefined) await new Promise(r => setTimeout(r, options.delayMs));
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
        } else if (options.rejectResultOnDispose === true) {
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
      return name === "jobs" && jobs !== null ? jobs.service : undefined;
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
    check("parameters 仅含 tasks（无 background）",
      JSON.stringify(Object.keys(props)) === JSON.stringify(["tasks"]));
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

  check("全程无 unhandledRejection（取消/超时/孤儿清理都不留无主拒绝）", unhandled.length === 0);
  console.log("\n总计：" + (pass + fail) + " 条断言，PASS " + pass + "，FAIL " + fail);
  process.exit(fail ? 1 : 0);
}

await main();
