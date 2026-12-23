// dsh-cohub/test/helpers/background-batch.ts —— 公开 delegate_batch 固定后台后的通用测试夹具
//
// 边界：jobs 服务用契约桩（与 test/batch-background.ts 的 makeJobsService 同一模式）：
//   jobs.start(spec) 立刻执行 spec.run()（jobs-local producer 的启动语义）；
//   spec.run() 返回 { cancel, done }，record.done 就是真实后台运行体的结算 Promise。
// 本夹具只捕获 / 驱动边界，不构造结果、不伪造成功，也绝不在 submit 阶段等待 done。
//
// 用法（提交与结算分开断言）：
//   const jobs = createBackgroundJobsFixture();
//   jobs.attachToHost(root);              // 真实 cordis 宿主：root.provide("jobs", service)
//   // 纯桩 ctx（如 runtime-0.2）：jobs.attachToContext(ctx)  // ctx.get("jobs") → service
//   // 纯对象 agent（如 batch-background 风格）：jobs.attachToAgent(agent)  // agent.ctx.get("jobs") → service
//   const submitted = await jobs.submit(tool, { tasks: [...] }, exec);
//   // ① 提交阶段：submitted.text 是回执（含 jobId，不含任务正文）；
//   //    submitted.jobs 是本次注册的 job（spec / cancel / done）；submitted.results/envelope 来自 onBatchEvents。
//   // ② 结算阶段（需要结果时）：const outcomes = await jobs.settleAll(submitted); // 真实 job.done
//   //    或直接 await submitted.jobs[0].done；不要用前台旧断言检查 submit 的返回文本。
//
// 可选 options 与 batch-background.ts 的 makeJobsService 对齐：
//   failWith / skipId / throwAfterRun 用于提交失败隔离场景。

export interface BackgroundJobOutcome {
  status: "completed" | "failed" | "killed" | string;
  result?: string;
  detail?: string;
}

export interface BackgroundJobRecord {
  /** jobs.start 返回给工具的 jobId；skipId / throwAfterRun 场景为 undefined */
  jobId: string | undefined;
  /** 传给 jobs.start 的原始 spec（kind / label / owner / outputLimitBytes / run） */
  spec: any;
  /** 经 record.cancel 触发的取消次数 */
  cancelCalls: number;
  cancel: () => void;
  /** 真实后台运行体（delegate_batch 的 run()）的结算 Promise，形状同 job_output 结果 */
  done: Promise<BackgroundJobOutcome>;
}

export interface BackgroundJobsStubOptions {
  failWith?: string;
  skipId?: boolean;
  throwAfterRun?: string;
}

export interface SubmittedBackgroundBatch {
  /** 公开工具本次 execute 的返回文本（固定后台提交回执） */
  text: string;
  /** 最后一次 onBatchEvents 收到的 envelope（若工具未发射则为 undefined） */
  envelope: any;
  /** envelope.results（逐任务 status="submitted" / "error" 等提交态） */
  results: any[];
  /** 本次 execute 期间新注册的后台 job（按注册顺序） */
  jobs: BackgroundJobRecord[];
}

export interface BackgroundJobsFixture {
  /** 挂到 ctx.get("jobs") / root.provide("jobs") 的契约桩 */
  service: { start(spec: any): string | undefined };
  /** 全部已注册 job（跨多次 submit；不清空，便于按全局顺序断言） */
  started: BackgroundJobRecord[];
  /** 纯桩 ctx 兜底通道：包装 ctx.get("jobs")，保留原有 get（如 spillStore 等） */
  attachToContext(ctx: any): void;
  /** 纯对象 agent 的 owner 优先通道：包装 agent.ctx.get("jobs")；真实 cordis agent 请用 attachToHost */
  attachToAgent(agent: any): void;
  /** 真实 cordis root：root.provide("jobs", service)，插件 ctx.get("jobs") 即可解析（root.fiber.dispose 时自动释放） */
  attachToHost(root: any): void;
  /**
   * 调用公开工具执行「提交」：捕获 onBatchEvents envelope 与本次新注册的 job。
   * 只 await tool.execute（提交回执），绝不等待任何 job.done。
   */
  submit(tool: any, args: any, exec: any): Promise<SubmittedBackgroundBatch>;
  /** 「结算」阶段：等待本次提交的全部 job.done，按 jobs 顺序返回真实终态 */
  settleAll(submitted: SubmittedBackgroundBatch): Promise<BackgroundJobOutcome[]>;
}

function overrideJobsGetter(holder: any, service: any): void {
  const originalGet = typeof holder.get === "function" ? holder.get.bind(holder) : undefined;
  holder.get = (name: string) => (name === "jobs" ? service : originalGet?.(name));
}

export function createBackgroundJobsFixture(options: BackgroundJobsStubOptions = {}): BackgroundJobsFixture {
  const started: BackgroundJobRecord[] = [];
  const service = {
    start(spec: any): string | undefined {
      if (options.failWith !== undefined) throw new Error(options.failWith);
      const index = started.length + 1;
      const handle = spec.run();
      const record: BackgroundJobRecord = {
        jobId: undefined,
        spec,
        cancelCalls: 0,
        done: handle.done,
        cancel: () => { record.cancelCalls += 1; handle.cancel(); },
      };
      started.push(record);
      // 「run() 已被执行、start 仍失败」的最坏形状：无 jobId → 由工具自己清理，记录仍留在 started 供断言
      if (options.throwAfterRun !== undefined) throw new Error(options.throwAfterRun);
      if (options.skipId === true) return undefined;
      record.jobId = "job-" + index;
      return record.jobId;
    },
  };

  return {
    service,
    started,
    attachToContext(ctx: any) {
      if (!ctx) throw new Error("attachToContext 需要插件 / 桩 ctx 对象");
      overrideJobsGetter(ctx, service);
    },
    attachToAgent(agent: any) {
      if (!agent) throw new Error("attachToAgent 需要 agent 对象");
      if (!agent.ctx) agent.ctx = {};
      overrideJobsGetter(agent.ctx, service);
    },
    attachToHost(root: any) {
      if (!root || typeof root.provide !== "function") throw new Error("attachToHost 需要真实 cordis root（Context.provide）");
      root.provide("jobs", service);
    },
    async submit(tool: any, args: any, exec: any): Promise<SubmittedBackgroundBatch> {
      if (!tool || typeof tool.execute !== "function") throw new Error("submit 需要公开 delegate_batch 工具（execute 方法）");
      const before = started.length;
      const envelopes: any[] = [];
      const originalOnBatchEvents = typeof exec?.onBatchEvents === "function" ? exec.onBatchEvents : undefined;
      const wrappedExec = {
        ...exec,
        onBatchEvents: (envelope: any) => {
          envelopes.push(envelope);
          originalOnBatchEvents?.(envelope);
        },
      };
      const text = await tool.execute(args, wrappedExec);
      const envelope = envelopes.length > 0 ? envelopes[envelopes.length - 1] : undefined;
      return {
        text: String(text),
        envelope,
        results: Array.isArray(envelope?.results) ? envelope.results : [],
        jobs: started.slice(before),
      };
    },
    async settleAll(submitted: SubmittedBackgroundBatch): Promise<BackgroundJobOutcome[]> {
      return Promise.all(submitted.jobs.map((job) => job.done));
    },
  };
}
