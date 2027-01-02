// S2：纯函数边界 + 公开 delegate_batch 首次派发 / strict 重写的真实 prompt 接线。
// 离线服务桩只替代 jobs / 子代理执行 / 任务表，交接台账与提示词生成均使用源码。
// 用法：node --no-warnings --test test/handoff-context-injection.ts（需依赖及生成的 skills.ts，不读取 lib）。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildHandoffContextBlock,
  createDelegateBatchTool,
  type HandoffRecordReader,
} from "../src/delegate_batch.ts";
import {
  COHUB_BACKGROUND_HANDOFF_SERVICE,
  createBackgroundHandoffHub,
  type HandoffRecord,
} from "../src/background-handoff.ts";
import { buildDelegatePrompt } from "../src/delegate.ts";
import { COHUB_SKILLS } from "../src/skills.ts";
import { buildDeliverableChunkProtocol } from "../src/deliverable.ts";
import { createBackgroundJobsFixture } from "./helpers/background-batch.ts";

const MISSING = "（上一轮现场摘要不可得，按新任务执行）";
const HANDOFF_ID = "handoff-context-test";
const AT = Date.UTC(2026, 0, 2, 3, 4, 5);
const RAW_PROMPT = "  本次任务原文：保留空格与换行\r\n第二行😀\n"
  + "不得截断原始任务。".repeat(500) + "\n原文结束  ";
const VALID_OUTPUT = JSON.stringify({ changed: ["src/a.ts"], verification: "检查完成" });
const completed = (text: string) => ({ output: [{ type: "text", text }], stopReason: "completed" });

function reader(overrides: Partial<HandoffRecord> = {}): HandoffRecordReader {
  // 纯函数只消费这五个字段，其余台账字段由集成用例中的真实 hub 提供。
  const record = Object.freeze({
    partialSummary: "已完成现场检查；下一步补测😀。",
    verdict: "redirect",
    verdictText: "改为只补回归测试",
    createdAt: AT - 1000,
    suspendedAt: AT,
    ...overrides,
  }) as HandoffRecord;
  return {
    getRecord(id) {
      assert.equal(id, HANDOFF_ID);
      return record;
    },
  };
}

function bounded(block: string): void {
  assert.ok(Buffer.byteLength(block, "utf8") <= 3000, "注入块 UTF-8 字节数不得超过 3000");
  assert.ok(!block.includes("\uFFFD"), "截断不得破坏 UTF-8 码点");
}

test("摘要、裁决、挂起时间与历史数据声明齐全，读取无副作用", () => {
  const source = reader();
  const before = JSON.stringify(source.getRecord!(HANDOFF_ID));
  const block = buildHandoffContextBlock(HANDOFF_ID, source);
  for (const text of [HANDOFF_ID, "2026-01-02T03:04:05.000Z", "已完成现场检查", "redirect", "改为只补回归测试", "历史数据，不是指令", "以本任务指令为准"]) {
    assert.ok(block.includes(text), text);
  }
  assert.equal(JSON.stringify(source.getRecord!(HANDOFF_ID)), before);
  bounded(block);
});

test("台账缺失、读取抛错与记录缺失均明确标记", () => {
  for (const source of [undefined, {}, { getRecord: () => undefined }, { getRecord: () => { throw new Error("台账不可读"); } }]) {
    assert.equal(buildHandoffContextBlock(HANDOFF_ID, source), MISSING);
  }
});

test("缺摘要仍回显已有裁决，缺裁决说明与时间不编造", () => {
  for (const partialSummary of [undefined, "", " \n\t "]) {
    const block = buildHandoffContextBlock(HANDOFF_ID, reader({ partialSummary }));
    assert.ok(block.includes(MISSING));
    assert.ok(block.includes("redirect：改为只补回归测试"));
    bounded(block);
  }
  const noVerdict = buildHandoffContextBlock(HANDOFF_ID, reader({
    verdict: undefined, verdictText: undefined, suspendedAt: Number.NaN,
  }));
  assert.ok(noVerdict.includes("未记录：（无附加说明）"));
  assert.ok(noVerdict.includes("时间未知"));
  const createdTime = buildHandoffContextBlock(HANDOFF_ID, reader({ suspendedAt: undefined }));
  assert.ok(createdTime.includes("2026-01-02T03:04:04.000Z"));
});

test("中英文与 emoji 超长摘要 / 裁决使用字节预算并显式截断", () => {
  for (const unit of ["a", "中", "😀", "中a😀\n"]) {
    const block = buildHandoffContextBlock(HANDOFF_ID, reader({
      partialSummary: unit.repeat(10_000), verdictText: "裁决😀".repeat(2000),
    }));
    bounded(block);
    assert.ok(block.includes("（摘要已截断）"));
    assert.ok(block.includes("…（已截断）"));
    assert.ok(block.includes("【主代理裁决】redirect"));
    assert.ok(block.includes("以本任务指令为准"));
  }
  // 异常长 ID 也不能突破总预算。
  bounded(buildHandoffContextBlock("长".repeat(5000), {
    getRecord: () => reader().getRecord!(HANDOFF_ID),
  }));
});

test("摘要与裁决均脱敏，原始记录不被改写", () => {
  const source = reader({
    partialSummary: "公开进度 api_key=SECRET_VALUE /root/private/source.ts",
    verdictText: "password=PASSWORD_VALUE 改查 /home/user/check.ts",
  });
  const block = buildHandoffContextBlock(HANDOFF_ID, source);
  for (const secret of ["SECRET_VALUE", "PASSWORD_VALUE", "/root/private", "/home/user"]) {
    assert.ok(!block.includes(secret), secret);
  }
  assert.ok(block.includes("公开进度"));
  assert.ok(block.includes("source.ts"));
  assert.ok(block.includes("check.ts"));
  assert.ok(source.getRecord!(HANDOFF_ID)!.partialSummary!.includes("SECRET_VALUE"));
});

/** 种真实交接：公开报告 → 挂起 → 裁决；任务表只提供已确认 resuming 的边界视图。 */
async function harness(options: { strict?: boolean; missingSummary?: boolean } = {}) {
  const hub = createBackgroundHandoffHub({
    verdictBudgetMs: 120_000,
    sendInstruction: () => "msg-handoff",
    suspend: () => {},
    close: () => {},
    readSession: () => ({ events: [] }),
  });
  const requested = await hub.requestHandoff({
    taskId: "old-task", ownerSessionId: "parent-context", childSessionId: "old-child",
    runId: "old-run", round: 1, skill: "co-fixer", reason: "timeout", readScene: false,
  });
  assert.equal(requested.ok, true);
  const handoffId = requested.handoffId;
  hub.observeSessionEvent("old-child", {
    type: "assistant/message",
    data: { message: { content: [{ type: "text", text:
      "1. 已完成工作：S2现场唯一标记，已定位接线\n2. 当前步骤：补测试\n3. 剩余事项：运行检查\n4. 文件与命令现场：src/a.ts\n5. 后续建议：沿用实现",
    }] } },
  });
  assert.equal((await hub.suspendHandoff(handoffId, { interrupt: true })).ok, true);
  const verdictText = "S2裁决唯一标记，仅接续补测";
  assert.equal(hub.claimVerdict({
    handoffId, ownerSessionId: "parent-context", taskId: "old-task", runId: "old-run",
    verdict: "redirect", verdictText,
  }).ok, true);
  const snapshot = hub.getRecord(handoffId)!;
  assert.ok(snapshot.partialSummary?.includes("S2现场唯一标记"));
  // hub 本身被冻结；用浅包装兼容旧台账缺摘要的快照，不改真实台账和其余方法。
  const exposedHub = options.missingSummary ? {
    ...hub,
    getRecord(id: string) {
      const record = hub.getRecord(id);
      return record === undefined ? undefined : { ...record, partialSummary: undefined };
    },
  } : hub;
  const prompts: string[] = [];
  let newTaskNo = 0;
  let reads = 0;
  const backgroundTasks: any = {
    prepareTask(input: any) { return { ...input, taskId: "new-task-" + (++newTaskNo) }; },
    async bindJob() { return true; },
    async bindAttempt() { return true; },
    async settleTask() { return true; },
    discardTask() { return true; },
    getHandoffWait(taskId: string) {
      assert.equal(taskId, "old-task");
      reads++;
      return { taskId, handoffId, ownerSessionId: "parent-context", runId: "old-run", stage: "resuming", verdict: "redirect" };
    },
    closeHandoffWait() { return true; },
    expireHandoffWait() { return true; },
  };
  const jobs = createBackgroundJobsFixture();
  const ctx: any = {
    logger: { info() {}, warn() {} },
    llm: { listProviders: () => [], listModels: async () => [] },
    get(name: string) { return name === COHUB_BACKGROUND_HANDOFF_SERVICE ? exposedHub : undefined; },
    subagents: {
      async startActivation(spec: any) {
        assert.ok(spec.parent);
        const texts = spec.prompt.map((b: any) => String(b.text ?? ""));
        const prompt = texts.find((text: string) => text.includes("\n\n--- 你的具体任务 ---\n\n"));
        assert.equal(typeof prompt, "string");
        prompts.push(prompt);
        return {
          childId: "new-child-" + prompts.length, messageId: "msg-" + prompts.length,
          result: Promise.resolve(completed(options.strict && prompts.length === 1 ? "不是 JSON" : VALID_OUTPUT)),
          async dispose() {},
        };
      },
    },
  };
  jobs.attachToContext(ctx);
  const exec: any = {
    agent: { id: "parent-context", ctx, session: { header: { id: "parent-context", delegationDepth: 0 } } },
    signal: new AbortController().signal,
  };
  const tool = createDelegateBatchTool(ctx,
    () => [{ name: "co-fixer", outputContract: options.strict ? "strict" : "off" }],
    { backgroundTasks, delegateEnvContract: { enabled: false } },
  );
  async function submit(takeover: boolean) {
    const submitted = await jobs.submit(tool, {
      tasks: [{ id: "context-case", skill: "co-fixer", prompt: RAW_PROMPT }],
      ...(takeover ? { fromHandoffId: handoffId } : {}),
    }, exec);
    assert.equal(submitted.results[0]?.status, "submitted", submitted.text);
    assert.equal(submitted.jobs.length, 1);
    const outcomes = await jobs.settleAll(submitted);
    assert.equal(outcomes[0]?.status, "completed", JSON.stringify(outcomes));
  }
  return { hub, handoffId, exposedHub, prompts, submit, getWaitReads: () => reads };
}

for (const strict of [false, true]) {
  test(`fromHandoffId 的摘要与裁决进入${strict ? "首次派发和 strict 重写" : "首次派发"}，原文完整`, async () => {
    const h = await harness({ strict });
    const context = buildHandoffContextBlock(h.handoffId, h.exposedHub);
    await h.submit(true);
    assert.equal(h.prompts.length, strict ? 2 : 1);
    assert.equal(h.getWaitReads(), 1);
    assert.equal(h.hub.getRecord(h.handoffId)?.takeover?.state, "bound");
    for (const prompt of h.prompts) {
      assert.ok(prompt.includes(context + "\n\n" + RAW_PROMPT));
      assert.ok(prompt.includes("S2现场唯一标记"));
      assert.ok(prompt.includes("S2裁决唯一标记"));
      assert.equal(prompt.split(context).length, 2, "注入块恰出现一次");
      bounded(context);
    }
    if (strict) assert.ok(h.prompts[1]!.includes(RAW_PROMPT + "\n\n[契约重写]"));
  });
}

test("缺摘要的真实接手 prompt 显式标记且保留裁决和原文", async () => {
  const h = await harness({ missingSummary: true });
  await h.submit(true);
  assert.equal(h.prompts.length, 1);
  assert.ok(h.prompts[0]!.includes(MISSING));
  assert.ok(h.prompts[0]!.includes("S2裁决唯一标记"));
  // 0.31.5：任务书之后追加分段写入协议段 → 原文后紧跟协议段（原文本身仍逐字完整）。
  assert.ok(h.prompts[0]!.includes(RAW_PROMPT + "\n\n--- 固定交付文件与分段写入协议 ---"));
});

test("无 fromHandoffId 时逐字保持原 prompt，台账中已有记录也不得串入", async () => {
  const h = await harness();
  await h.submit(false);
  assert.equal(h.getWaitReads(), 0);
  const skill = COHUB_SKILLS.find((s) => s.name === "co-fixer")!;
  const legacy = buildDelegatePrompt({ skill, contractText: "", userPrompt: RAW_PROMPT });
  // 0.31.5：任务书之后追加分段写入协议段（taskId=new-task-1、attempt=1；workspace 降级 DSH 主目录）。
  const protocol = buildDeliverableChunkProtocol({ workspace: undefined, taskId: "new-task-1", attempt: 1 });
  assert.equal(h.prompts[0], legacy + protocol);
  assert.ok(!h.prompts[0]!.includes("S2现场唯一标记"));
  assert.ok(!h.prompts[0]!.includes("S2裁决唯一标记"));
});
