import test from "node:test";
import assert from "node:assert/strict";
import { dispatchAgent } from "../scripts/dispatch-agent.mjs";

const MODEL_LIST_ONE = `Available model overrides (optional; inherited parent model is preferred):
- \`gpt-6.3-astra\`: flagship. Reasoning efforts: low (default), medium, high, xhigh, max, persistent.
- \`ccs-minimax/MiniMax-M3\`: fast. Reasoning efforts: low, medium, high (default), max.`;

const MODEL_LIST_TWO = `Available model overrides:
- \`ccs-copy/deepseek-v4.1-flash\`: fast. Reasoning efforts: medium, high, max (default).`;

const SPAWN_DESCRIPTION = `_spawn_agent(args: {
  fork_turns?: "all" | "none";
  fork_context?: boolean;
  message?: string;
  model?: string;
  reasoning_effort?: string;
}): Promise<{ agent_id: string; nickname: string | null }>;`;

const SPAWN_DESCRIPTION_WITHOUT_TURNS = `_spawn_agent(args: {
  fork_context?: boolean;
  message?: string;
  model?: string;
  reasoning_effort?: string;
}): Promise<{ agent_id: string; nickname: string | null }>;`;

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function mcp(payload, { isError = false } = {}) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError,
  };
}

function makePlan({ model, reasoning_effort, forkKey = "fork_turns", forkValue = "none" } = {}) {
  const spawnArgs = {};
  if (model !== undefined) spawnArgs.model = model;
  if (reasoning_effort !== undefined) spawnArgs.reasoning_effort = reasoning_effort;
  spawnArgs[forkKey] = forkValue;
  const plan = { role: "co-fixer", source: "user", spawnArgs };
  if (model !== undefined) plan.model = model;
  if (reasoning_effort !== undefined) plan.reasoning_effort = reasoning_effort;
  plan.fieldSources = {
    model: { source: "user", path: "C:/fake/home/.codex/oh-my-codex-cohub/config.json" },
    reasoning_effort: { source: "user", path: "C:/fake/home/.codex/oh-my-codex-cohub/config.json" },
  };
  return plan;
}

function auditPayload(args, overrides = {}) {
  const requested = {
    model: args.plan?.model ?? args.plan?.spawnArgs?.model ?? null,
    reasoning_effort: args.plan?.reasoning_effort ?? args.plan?.spawnArgs?.reasoning_effort ?? null,
  };
  const receiptModel = args.receipt?.model ?? null;
  const receiptEffort = args.receipt?.reasoning_effort ?? null;
  const threadModel = args.thread?.model ?? null;
  const threadEffort = args.thread?.reasoningEffort ?? null;
  const model = threadModel ?? receiptModel;
  const effort = threadEffort ?? receiptEffort;
  const modelSources = [threadModel && "host-thread", receiptModel && "receipt"].filter(Boolean);
  const effortSources = [threadEffort && "host-thread", receiptEffort && "receipt"].filter(Boolean);
  const modelObserved = model !== null;
  const effortObserved = effort !== null;
  const status = args.failed
    ? "failed"
    : (requested.model !== null && (!modelObserved || model !== requested.model))
      || (requested.reasoning_effort !== null && (!effortObserved || effort !== requested.reasoning_effort))
      ? "unverified"
      : "confirmed";
  return {
    taskId: args.taskId,
    role: args.plan?.role ?? null,
    agentId: args.failed ? null : args.receipt?.agent_id ?? null,
    configPath: args.configPath ?? null,
    fieldSources: args.plan?.fieldSources ? copy(args.plan.fieldSources) : null,
    requested,
    actual: { model, reasoning_effort: effort },
    evidence: {
      request: requested.model !== null && requested.reasoning_effort !== null
        ? "explicit"
        : requested.model !== null || requested.reasoning_effort !== null
          ? "partial"
          : "inherit",
      receipt: args.failed ? "missing" : "valid",
      hostThread: args.thread ? "matched" : "not-read",
      model: modelSources.length > 0 ? modelSources.join("+") : null,
      reasoning_effort: effortSources.length > 0 ? effortSources.join("+") : null,
    },
    status,
    note: status === "confirmed" ? null : status === "failed" ? "spawn failed without a valid agent id" : "partial metadata",
    ...overrides,
  };
}
function makeHost(options = {}) {
  const calls = { list: [], prepare: [], spawn: [], read: [], audit: [] };
  const state = {
    modelList: options.modelList ?? MODEL_LIST_ONE,
    modelListResponse: options.modelListResponse,
    plan: options.plan ?? makePlan({ model: "gpt-6.3-astra", reasoning_effort: "xhigh" }),
    configPath: options.configPath ?? "C:/fake/home/.codex/oh-my-codex-cohub/config.json",
    warnings: options.warnings ?? ["configured explicit model"],
    prepare: options.prepare,
    spawn: options.spawn ?? ((args) => ({
      agent_id: "agent-1",
      model: args.model,
      reasoning_effort: args.reasoning_effort,
      nickname: "hidden-nickname",
    })),
    read: options.read ?? (() => mcp({
      thread: {
        id: "agent-1",
        model: "gpt-6.3-astra",
        reasoningEffort: "xhigh",
        preview: "must not be forwarded",
      },
    })),
    audit: options.audit ?? ((args) => mcp(auditPayload(args))),
  };

  const spawnName = options.spawnName ?? "multi_agent_v1__spawn_agent";
  const spawnDescription = options.spawnDescription ?? SPAWN_DESCRIPTION;
  const tools = {
    async list_agent_models(...args) {
      calls.list.push(args);
      if (state.modelListResponse !== undefined) return state.modelListResponse;
      return state.modelList;
    },
    async mcp__cohub_agents__cohub_prepare_agent(args) {
      calls.prepare.push(copy(args));
      if (state.prepare) return state.prepare(args);
      return mcp({
        plan: state.plan,
        configPath: state.configPath,
        configPresent: true,
        warnings: state.warnings,
      });
    },
    async mcp__cohub_agents__cohub_audit_agent(args) {
      calls.audit.push(copy(args));
      return state.audit(args);
    },
    async mcp__codex_app__read_thread(args) {
      calls.read.push(copy(args));
      return state.read(args);
    },
  };
  tools[spawnName] = async (args) => {
    calls.spawn.push(copy(args));
    return state.spawn(args);
  };

  const ALL_TOOLS = [
    { name: spawnName, description: spawnDescription },
    { name: "list_agent_models", description: "List available agent models." },
    { name: "mcp__codex_app__read_thread", description: "Read one thread." },
    { name: "mcp__cohub_agents__cohub_prepare_agent", description: "Prepare one agent." },
    { name: "mcp__cohub_agents__cohub_audit_agent", description: "Audit one agent." },
  ];
  return { tools, ALL_TOOLS, calls, state };
}

test("discovers live capabilities, validates spawn args, filters metadata, and audits", async () => {
  const host = makeHost();

  const result = await dispatchAgent(
    { taskId: "task-1", role: "co-fixer", message: "Fix the targeted failing test." },
    {
      tools: host.tools,
      ALL_TOOLS: host.ALL_TOOLS,
      inherited: { model: "gpt-6.3-astra", reasoning_effort: "high" },
    },
  );

  assert.deepEqual(result, {
    agentId: "agent-1",
    audit: {
      taskId: "task-1",
      role: "co-fixer",
      agentId: "agent-1",
      configPath: "C:/fake/home/.codex/oh-my-codex-cohub/config.json",
      fieldSources: {
        model: { source: "user", path: "C:/fake/home/.codex/oh-my-codex-cohub/config.json" },
        reasoning_effort: { source: "user", path: "C:/fake/home/.codex/oh-my-codex-cohub/config.json" },
      },
      requested: { model: "gpt-6.3-astra", reasoning_effort: "xhigh" },
      actual: { model: "gpt-6.3-astra", reasoning_effort: "xhigh" },
      evidence: {
        request: "explicit",
        receipt: "valid",
        hostThread: "matched",
        model: "host-thread+receipt",
        reasoning_effort: "host-thread+receipt",
      },
      status: "confirmed",
      note: null,
    },
    warnings: ["configured explicit model"],
  });
  assert.deepEqual(host.calls.list, [[{}]]);
  assert.deepEqual(host.calls.prepare[0], {
    role: "co-fixer",
    modelList: MODEL_LIST_ONE,
    spawnTool: { name: "multi_agent_v1__spawn_agent", description: SPAWN_DESCRIPTION },
    inherited: { model: "gpt-6.3-astra", reasoning_effort: "high" },
  });
  assert.deepEqual(host.calls.spawn, [{
    message: "Fix the targeted failing test.",
    model: "gpt-6.3-astra",
    reasoning_effort: "xhigh",
    fork_turns: "none",
  }]);
  assert.deepEqual(host.calls.read, [{
    threadId: "agent-1",
    includeTurns: false,
    includeOutputs: false,
  }]);
  assert.deepEqual(host.calls.audit[0], {
    taskId: "task-1",
    plan: makePlan({ model: "gpt-6.3-astra", reasoning_effort: "xhigh" }),
    configPath: "C:/fake/home/.codex/oh-my-codex-cohub/config.json",
    receipt: {
      agent_id: "agent-1",
      model: "gpt-6.3-astra",
      reasoning_effort: "xhigh",
    },
    thread: {
      id: "agent-1",
      model: "gpt-6.3-astra",
      reasoningEffort: "xhigh",
    },
    inherited: {
      model: "gpt-6.3-astra",
      reasoning_effort: "high",
    },
  });
  assert.doesNotMatch(JSON.stringify(host.calls.audit[0]), /preview|nickname|must not be forwarded/);
});

test("capacity failure is explicitly retryable and queued re-dispatch re-probes and re-prepares", async () => {
  let spawnAttempt = 0;
  const firstPlan = makePlan({ model: "gpt-6.3-astra", reasoning_effort: "xhigh" });
  const host = makeHost({
    plan: firstPlan,
    spawn: (args) => {
      spawnAttempt += 1;
      if (spawnAttempt === 1) throw new Error("Agent capacity reached for secret-tenant");
      return {
        agent_id: "agent-2",
        model: args.model,
        reasoning_effort: args.reasoning_effort,
      };
    },
  });

  const request = { taskId: "task-2", role: "co-fixer", message: "Apply the fix." };
  const blocked = await dispatchAgent(request, { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS });

  assert.equal(blocked.agentId, null);
  assert.equal(blocked.retryable, true);
  assert.equal(blocked.error.stage, "spawn");
  assert.equal(blocked.error.code, "capacity_unavailable");
  assert.equal(blocked.error.retryable, true);
  assert.equal(host.calls.list.length, 1);
  assert.equal(host.calls.prepare.length, 1);
  assert.equal(host.calls.spawn.length, 1);
  assert.equal(host.calls.read.length, 0);
  assert.equal(host.calls.audit.length, 1);
  assert.equal(host.calls.audit[0].failed, true);
  assert.doesNotMatch(JSON.stringify(blocked), /secret-tenant|Error|stack/);

  host.state.modelList = MODEL_LIST_TWO;
  host.state.plan = makePlan({ model: "ccs-minimax/MiniMax-M3", reasoning_effort: "medium" });
  const accepted = await dispatchAgent(request, { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS });

  assert.equal(accepted.agentId, "agent-2");
  assert.equal(host.calls.list.length, 2);
  assert.equal(host.calls.prepare.length, 2);
  assert.equal(host.calls.prepare[1].modelList, MODEL_LIST_TWO);
  assert.deepEqual(host.calls.spawn[1], {
    message: "Apply the fix.",
    model: "ccs-minimax/MiniMax-M3",
    reasoning_effort: "medium",
    fork_turns: "none",
  });
  assert.equal(host.calls.read.length, 1);
  assert.equal(host.calls.read[0].threadId, "agent-2");
});

test("prepare failures, mismatched plans, and unsafe spawn args block spawn without leaking errors", async (t) => {
  await t.test("MCP error payload is sanitized", async () => {
    const host = makeHost({
      prepare: () => mcp({ error: "Bearer top-secret" }, { isError: true }),
    });
    const result = await dispatchAgent(
      { taskId: "task-3", role: "co-fixer", message: "Fix." },
      { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
    );

    assert.equal(result.agentId, null);
    assert.equal(result.audit, null);
    assert.equal(result.retryable, false);
    assert.equal(result.error.stage, "prepare");
    assert.equal(result.error.code, "prepare_failed");
    assert.equal(host.calls.spawn.length, 0);
    assert.doesNotMatch(JSON.stringify(result), /top-secret|Bearer|Error|stack/);
  });

  await t.test("role mismatch blocks spawn", async () => {
    const plan = makePlan({ model: "gpt-6.3-astra", reasoning_effort: "xhigh" });
    plan.role = "co-oracle";
    const host = makeHost({ plan });
    const result = await dispatchAgent(
      { taskId: "task-3b", role: "co-fixer", message: "Fix." },
      { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
    );

    assert.equal(result.agentId, null);
    assert.equal(result.error.code, "plan_rejected");
    assert.equal(host.calls.spawn.length, 0);
  });

  await t.test("unknown prompt field in spawnArgs blocks spawn", async () => {
    const plan = makePlan({ model: "gpt-6.3-astra", reasoning_effort: "xhigh" });
    plan.spawnArgs.prompt = "override";
    const host = makeHost({ plan });
    const result = await dispatchAgent(
      { taskId: "task-3c", role: "co-fixer", message: "Fix." },
      { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
    );

    assert.equal(result.agentId, null);
    assert.equal(result.error.code, "plan_rejected");
    assert.equal(host.calls.spawn.length, 0);
  });

  await t.test("omitted explicit model in spawnArgs blocks spawn", async () => {
    const plan = makePlan({ model: "gpt-6.3-astra", reasoning_effort: "xhigh" });
    delete plan.spawnArgs.model;
    const host = makeHost({ plan });
    const result = await dispatchAgent(
      { taskId: "task-3d", role: "co-fixer", message: "Fix." },
      { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
    );

    assert.equal(result.agentId, null);
    assert.equal(result.error.code, "plan_rejected");
    assert.equal(host.calls.spawn.length, 0);
  });

  await t.test("ordinary spawn failure is not retried automatically", async () => {
    const host = makeHost({
      spawn: () => { throw new Error("native failure with private text"); },
    });
    const result = await dispatchAgent(
      { taskId: "task-3e", role: "co-fixer", message: "Fix." },
      { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
    );

    assert.equal(result.agentId, null);
    assert.equal(result.retryable, false);
    assert.equal(result.error.code, "spawn_failed");
    assert.equal(host.calls.spawn.length, 1);
    assert.equal(host.calls.audit.length, 1);
    assert.equal(host.calls.audit[0].failed, true);
    assert.doesNotMatch(JSON.stringify(result), /private text|Error|stack/);
  });
});

test("post-spawn audit failure keeps the agent id and marks verification unverified", async () => {
  const host = makeHost({
    spawn: () => ({ agent_id: "agent-42" }),
    audit: () => { throw new Error("audit transport failed with Bearer secret-token"); },
  });

  const result = await dispatchAgent(
    { taskId: "task-4", role: "co-fixer", message: "Fix." },
    { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
  );

  assert.equal(result.agentId, "agent-42");
  assert.equal(result.audit.agentId, "agent-42");
  assert.equal(result.audit.status, "unverified");
  assert.equal(result.verification, "unverified");
  assert.equal(result.error.stage, "audit");
  assert.equal(result.error.code, "audit_failed");
  assert.equal(result.retryable, false);
  assert.equal(host.calls.spawn.length, 1);
  assert.equal(host.calls.read.length, 1);
  assert.ok(result.warnings.some((warning) => /audit/i.test(warning)));
  assert.doesNotMatch(JSON.stringify(result), /secret-token|Bearer|Error|stack/);
});

test("supports bare spawn_agent and raw MCP-wrapped model-list text", async () => {
  const host = makeHost({
    spawnName: "spawn_agent",
    spawnDescription: SPAWN_DESCRIPTION_WITHOUT_TURNS,
    plan: makePlan({
      model: "ccs-copy/deepseek-v4.1-flash",
      reasoning_effort: "max",
      forkKey: "fork_context",
      forkValue: false,
    }),
    modelListResponse: {
      content: [{ type: "text", text: MODEL_LIST_TWO }],
      isError: false,
    },
    warnings: [],
  });

  const result = await dispatchAgent(
    { taskId: "task-5", role: "co-fixer", message: "Fix." },
    { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
  );

  assert.equal(result.agentId, "agent-1");
  assert.deepEqual(host.calls.prepare[0].spawnTool, {
    name: "spawn_agent",
    description: SPAWN_DESCRIPTION_WITHOUT_TURNS,
  });
  assert.equal(host.calls.prepare[0].modelList, MODEL_LIST_TWO);
  assert.deepEqual(host.calls.spawn[0], {
    message: "Fix.",
    model: "ccs-copy/deepseek-v4.1-flash",
    reasoning_effort: "max",
    fork_context: false,
  });
});
test("accepts an inputSchema spawn descriptor and audits even when thread metadata read fails", async () => {
  const host = makeHost({
    plan: makePlan({
      model: "gpt-6.3-astra",
      reasoning_effort: "xhigh",
      forkKey: "fork_context",
      forkValue: false,
    }),
    read: () => { throw new Error("thread read failed with private text"); },
  });
  const inputSchema = {
    type: "object",
    properties: {
      message: { type: "string" },
      model: { type: "string" },
      reasoning_effort: { type: "string" },
      fork_context: { type: "boolean" },
    },
  };
  host.ALL_TOOLS[0] = { name: "multi_agent_v1__spawn_agent", inputSchema };

  const result = await dispatchAgent(
    { taskId: "task-6", role: "co-fixer", message: "Fix." },
    { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
  );

  assert.equal(result.agentId, "agent-1");
  assert.deepEqual(host.calls.prepare[0].spawnTool, {
    name: "multi_agent_v1__spawn_agent",
    inputSchema,
  });
  assert.equal(host.calls.audit.length, 1);
  assert.equal(host.calls.audit[0].receipt.agent_id, "agent-1");
  assert.equal(Object.hasOwn(host.calls.audit[0], "thread"), false);
  assert.ok(result.warnings.some((warning) => /thread metadata read failed/.test(warning)));
  assert.doesNotMatch(JSON.stringify(result), /private text|Error|stack/);
});
test("prefers valid inputSchema and structured model data, calls list_agent_models({}), and locates safe errors", async (t) => {
  const inputSchema = {
    type: "object",
    properties: {
      message: { type: "string" },
      model: { type: "string" },
      reasoning_effort: { type: "string" },
      fork_context: { type: "boolean" },
    },
  };
  const structuredModels = {
    models: [{ id: "gpt-6.3-astra", reasoning_efforts: ["xhigh"] }],
  };
  const host = makeHost({
    plan: makePlan({
      model: "gpt-6.3-astra",
      reasoning_effort: "xhigh",
      forkKey: "fork_context",
      forkValue: false,
    }),
    modelListResponse: {
      content: [{ type: "text", text: MODEL_LIST_TWO }],
      structuredContent: structuredModels,
      isError: false,
    },
  });
  host.ALL_TOOLS[0] = {
    name: "multi_agent_v1__spawn_agent",
    description: "ordinary description should not override schema",
    inputSchema,
  };

  const result = await dispatchAgent(
    { taskId: "task-schema", role: "co-fixer", message: "Fix." },
    { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
  );

  assert.equal(result.agentId, "agent-1");
  assert.deepEqual(host.calls.list, [[{}]]);
  assert.deepEqual(host.calls.prepare[0].spawnTool, {
    name: "multi_agent_v1__spawn_agent",
    inputSchema,
  });
  assert.deepEqual(host.calls.prepare[0].modelList, structuredModels);

  await t.test("prepare errors keep role and path locators and never echo credentials", async () => {
    const safePath = "C:/fake/home/.codex/oh-my-codex-cohub/config.json";
    const failed = makeHost({
      prepare: () => mcp({ error: `全局配置文件 JSON 格式无效：${safePath}` }, { isError: true }),
    });
    const located = await dispatchAgent(
      { taskId: "task-error-locator", role: "co-fixer", message: "Fix." },
      { tools: failed.tools, ALL_TOOLS: failed.ALL_TOOLS },
    );
    assert.equal(located.error.code, "prepare_failed");
    assert.match(located.error.message, /co-fixer/);
    assert.ok(located.error.message.includes(safePath));
    assert.equal(failed.calls.spawn.length, 0);

    const secretHost = makeHost({
      prepare: () => mcp({ error: "Bearer top-secret-token" }, { isError: true }),
    });
    const sanitized = await dispatchAgent(
      { taskId: "task-error-secret", role: "co-fixer", message: "Fix." },
      { tools: secretHost.tools, ALL_TOOLS: secretHost.ALL_TOOLS },
    );
    assert.match(sanitized.error.message, /co-fixer/);
    assert.doesNotMatch(JSON.stringify(sanitized), /top-secret|Bearer|Error|stack/);
  });
});

test("validates audit identity and evidence, filters matching thread fields, and never confirms conflicts", async (t) => {
  await t.test("conflicting thread observations are filtered and cannot confirm", async () => {
    const host = makeHost({
      spawn: () => ({ agent_id: "agent-1" }),
      read: () => ({
        content: [{
          type: "text",
          text: JSON.stringify({ thread: { id: "agent-1", model: "gpt-6.3-astra", reasoningEffort: "xhigh" } }),
        }],
        structuredContent: {
          thread: { id: "agent-1", model: "other-model", reasoningEffort: "low", preview: "private-preview" },
        },
        isError: false,
      }),
    });
    const result = await dispatchAgent(
      { taskId: "task-conflict", role: "co-fixer", message: "Fix." },
      { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
    );
    assert.equal(result.agentId, "agent-1");
    assert.equal(result.audit.status, "mismatch");
    assert.equal(host.calls.spawn.length, 1);
    assert.doesNotMatch(JSON.stringify(host.calls.audit[0]), /private-preview|preview/);
  });

  await t.test("wrong thread ids are not forwarded and invalid audit confirmations stay unverified", async () => {
    const wrongThread = makeHost({
      spawn: () => ({ agent_id: "agent-1" }),
      read: () => mcp({
        thread: { id: "another-agent", model: "gpt-6.3-astra", reasoningEffort: "xhigh", preview: "hidden" },
      }),
    });
    const ignored = await dispatchAgent(
      { taskId: "task-wrong-thread", role: "co-fixer", message: "Fix." },
      { tools: wrongThread.tools, ALL_TOOLS: wrongThread.ALL_TOOLS },
    );
    assert.equal(ignored.agentId, "agent-1");
    assert.equal(Object.hasOwn(wrongThread.calls.audit[0], "thread"), false);
    assert.equal(ignored.audit.status, "unverified");
    assert.ok(ignored.warnings.some((warning) => /thread/i.test(warning)));

    const forgedCases = [
      (args) => mcp(auditPayload(args, {
        status: "confirmed",
        actual: { model: "gpt-6.3-astra", reasoning_effort: "xhigh" },
        evidence: {
          request: "explicit",
          receipt: "receipt",
          hostThread: "not-read",
          model: "receipt",
          reasoning_effort: "receipt",
        },
      })),
      (args) => mcp(auditPayload(args, { taskId: "other-task" })),
      (args) => mcp(auditPayload(args, { agentId: "other-agent" })),
      () => mcp({}),
    ];
    for (let index = 0; index < forgedCases.length; index += 1) {
      const host = makeHost({
        spawn: () => ({ agent_id: "agent-1" }),
        read: () => { throw new Error("thread read failed"); },
        audit: forgedCases[index],
      });
      const result = await dispatchAgent(
        { taskId: `task-forged-${index}`, role: "co-fixer", message: "Fix." },
        { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
      );
      assert.equal(result.agentId, "agent-1");
      assert.equal(result.audit.status, "unverified");
      assert.equal(result.verification, "unverified");
      assert.equal(result.error.stage, "audit");
      assert.equal(result.error.code, "audit_failed");
      assert.equal(host.calls.spawn.length, 1);
      assert.match(result.error.message, /co-fixer|audit\./);
    }
  });

  await t.test("fieldSources only forwards whitelisted model and reasoning_effort fields", async () => {
    const plan = makePlan({ model: "gpt-6.3-astra", reasoning_effort: "xhigh" });
    plan.fieldSources.model.extra = { nested: "secret-provenance" };
    plan.fieldSources.reasoning_effort.token = "secret-token";
    const host = makeHost({ plan });
    const result = await dispatchAgent(
      { taskId: "task-field-sources", role: "co-fixer", message: "Fix." },
      { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
    );
    assert.equal(result.agentId, "agent-1");
    assert.deepEqual(host.calls.audit[0].plan.fieldSources, {
      model: { source: "user", path: "C:/fake/home/.codex/oh-my-codex-cohub/config.json" },
      reasoning_effort: { source: "user", path: "C:/fake/home/.codex/oh-my-codex-cohub/config.json" },
    });
    assert.doesNotMatch(JSON.stringify(host.calls.audit[0]), /secret-provenance|secret-token|nested/);
  });
});

test("deduplicates concurrent and re-entrant dispatches per host-scoped taskId and retries only capacity", async (t) => {
  await t.test("concurrent calls share one in-flight spawn", async () => {
    const host = makeHost({
      spawn: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { agent_id: "agent-1" };
      },
    });
    const request = { taskId: "task-concurrent", role: "co-fixer", message: "Fix." };
    const [first, second] = await Promise.all([
      dispatchAgent(request, { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS }),
      dispatchAgent(request, { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS }),
    ]);
    assert.equal(first.agentId, "agent-1");
    assert.equal(second.agentId, "agent-1");
    assert.equal(host.calls.spawn.length, 1);
    assert.equal(host.calls.prepare.length, 1);
  });

  await t.test("unverified re-entry audits the existing id without respawning after config changes", async () => {
    let readCount = 0;
    const host = makeHost({
      spawn: () => ({ agent_id: "agent-1" }),
      read: () => {
        readCount += 1;
        if (readCount === 1) throw new Error("temporary read failure");
        return mcp({ thread: { id: "agent-1", model: "gpt-6.3-astra", reasoningEffort: "xhigh" } });
      },
    });
    const request = { taskId: "task-resume", role: "co-fixer", message: "Fix." };
    const first = await dispatchAgent(request, { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS });
    assert.equal(first.agentId, "agent-1");
    assert.equal(first.audit.status, "unverified");

    host.state.plan = makePlan({ model: "ccs-minimax/MiniMax-M3", reasoning_effort: "medium" });
    const second = await dispatchAgent(request, { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS });
    assert.equal(second.agentId, "agent-1");
    assert.equal(second.audit.status, "confirmed");
    assert.equal(host.calls.spawn.length, 1);
    assert.equal(host.calls.prepare.length, 1);
    assert.equal(host.calls.read.length, 2);
    assert.equal(host.calls.audit.length, 2);
  });

  await t.test("exact native capacity literal is retryable and re-probes on re-dispatch", async () => {
    let attempts = 0;
    const host = makeHost({
      plan: makePlan({ model: "gpt-6.3-astra", reasoning_effort: "xhigh" }),
      spawn: (args) => {
        attempts += 1;
        if (attempts === 1) throw new Error("collab spawn failed: agent thread limit reached");
        return { agent_id: "agent-2", model: args.model, reasoning_effort: args.reasoning_effort };
      },
      read: () => mcp({ thread: { id: "agent-2", model: "ccs-minimax/MiniMax-M3", reasoningEffort: "medium" } }),
    });
    const request = { taskId: "task-capacity-literal", role: "co-fixer", message: "Fix." };
    const blocked = await dispatchAgent(request, { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS });
    assert.equal(blocked.agentId, null);
    assert.equal(blocked.retryable, true);
    assert.equal(blocked.error.code, "capacity_unavailable");
    assert.doesNotMatch(JSON.stringify(blocked), /thread limit reached|Error/);

    host.state.plan = makePlan({ model: "ccs-minimax/MiniMax-M3", reasoning_effort: "medium" });
    const accepted = await dispatchAgent(request, { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS });
    assert.equal(accepted.agentId, "agent-2");
    assert.equal(host.calls.list.length, 2);
    assert.equal(host.calls.prepare.length, 2);
    assert.equal(host.calls.spawn.length, 2);
  });

  await t.test("plain-text spawn capacity rejection is retryable while other text stays invalid", async () => {
    let attempts = 0;
    const host = makeHost({
      spawn: (args) => {
        attempts += 1;
        if (attempts === 1) return "collab spawn failed: agent thread limit reached";
        return { agent_id: "agent-plain", model: args.model, reasoning_effort: args.reasoning_effort };
      },
      read: () => mcp({ thread: { id: "agent-plain", model: "gpt-6.3-astra", reasoningEffort: "xhigh" } }),
    });
    const request = { taskId: "task-plain-capacity", role: "co-fixer", message: "Fix." };
    const blocked = await dispatchAgent(request, { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS });
    assert.equal(blocked.agentId, null);
    assert.equal(blocked.retryable, true);
    assert.equal(blocked.error.code, "capacity_unavailable");
    assert.doesNotMatch(JSON.stringify(blocked), /thread limit reached/);
    assert.equal(host.calls.list.length, 1);
    assert.equal(host.calls.prepare.length, 1);
    assert.equal(host.calls.spawn.length, 1);

    const accepted = await dispatchAgent(request, { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS });
    assert.equal(accepted.agentId, "agent-plain");
    assert.equal(host.calls.list.length, 2);
    assert.equal(host.calls.prepare.length, 2);
    assert.equal(host.calls.spawn.length, 2);

    const invalidHost = makeHost({ spawn: () => "collab spawn failed: invalid request" });
    const invalid = await dispatchAgent(
      { taskId: "task-plain-invalid", role: "co-fixer", message: "Fix." },
      { tools: invalidHost.tools, ALL_TOOLS: invalidHost.ALL_TOOLS },
    );
    assert.equal(invalid.retryable, false);
    assert.equal(invalid.error.code, "spawn_receipt_invalid");
    assert.equal(invalidHost.calls.spawn.length, 1);
  });

  await t.test("new attempt taskId re-probes config while the original taskId keeps its id", async () => {
    let serial = 0;
    const host = makeHost({
      spawn: (args) => ({
        agent_id: "agent-write-" + (++serial),
        model: args.model,
        reasoning_effort: args.reasoning_effort,
      }),
      read: (args) => mcp({
        thread: {
          id: args.threadId,
          model: args.threadId === "agent-write-1" ? "gpt-6.3-astra" : "ccs-minimax/MiniMax-M3",
          reasoningEffort: args.threadId === "agent-write-1" ? "xhigh" : "medium",
        },
      }),
    });
    const original = { taskId: "fix-1", role: "co-fixer", message: "Fix." };
    const first = await dispatchAgent(original, { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS });
    assert.equal(first.agentId, "agent-write-1");

    host.state.plan = makePlan({ model: "ccs-minimax/MiniMax-M3", reasoning_effort: "medium" });
    const second = await dispatchAgent(
      { ...original, taskId: "fix-1#2" },
      { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
    );
    assert.equal(second.agentId, "agent-write-2");
    assert.equal(second.audit.status, "confirmed");
    assert.equal(host.calls.list.length, 2);
    assert.equal(host.calls.prepare.length, 2);
    assert.equal(host.calls.spawn.length, 2);
    assert.deepEqual(host.calls.spawn[1], {
      message: "Fix.",
      model: "ccs-minimax/MiniMax-M3",
      reasoning_effort: "medium",
      fork_turns: "none",
    });

    const recheck = await dispatchAgent(original, { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS });
    assert.equal(recheck.agentId, "agent-write-1");
    assert.equal(host.calls.list.length, 2);
    assert.equal(host.calls.prepare.length, 2);
    assert.equal(host.calls.spawn.length, 2);
    assert.equal(host.calls.read.at(-1).threadId, "agent-write-1");
  });

  await t.test("same task id on different hosts does not mix", async () => {
    const firstHost = makeHost({ spawn: () => ({ agent_id: "agent-a" }) });
    firstHost.state.read = () => mcp({ thread: { id: "agent-a", model: "gpt-6.3-astra", reasoningEffort: "xhigh" } });
    const secondHost = makeHost({ spawn: () => ({ agent_id: "agent-b" }) });
    secondHost.state.read = () => mcp({ thread: { id: "agent-b", model: "gpt-6.3-astra", reasoningEffort: "xhigh" } });
    const request = { taskId: "task-shared", role: "co-fixer", message: "Fix." };
    const first = await dispatchAgent(request, { tools: firstHost.tools, ALL_TOOLS: firstHost.ALL_TOOLS });
    const second = await dispatchAgent(request, { tools: secondHost.tools, ALL_TOOLS: secondHost.ALL_TOOLS });
    assert.equal(first.agentId, "agent-a");
    assert.equal(second.agentId, "agent-b");
    assert.equal(firstHost.calls.spawn.length, 1);
    assert.equal(secondHost.calls.spawn.length, 1);
  });
});

test("rejects mutually exclusive or unsupported fork arguments and unknown overrides", async (t) => {
  await t.test("fork_turns and fork_context cannot be mixed", async () => {
    const plan = makePlan({ model: "gpt-6.3-astra", reasoning_effort: "xhigh" });
    plan.spawnArgs.fork_context = false;
    const host = makeHost({ plan });
    const result = await dispatchAgent(
      { taskId: "task-fork-mix", role: "co-fixer", message: "Fix." },
      { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
    );
    assert.equal(result.agentId, null);
    assert.equal(result.error.code, "plan_rejected");
    assert.match(result.error.message, /co-fixer/);
    assert.match(result.error.message, /fork_(turns|context)/);
    assert.equal(host.calls.spawn.length, 0);
  });

  await t.test("fork_turns is rejected when the host only declares fork_context", async () => {
    for (const forkValue of ["none", "all"]) {
      const plan = makePlan({
        model: "gpt-6.3-astra",
        reasoning_effort: "xhigh",
        forkKey: "fork_turns",
        forkValue,
      });
      const host = makeHost({ plan, spawnDescription: SPAWN_DESCRIPTION_WITHOUT_TURNS });
      const result = await dispatchAgent(
        { taskId: `task-unsupported-${forkValue}`, role: "co-fixer", message: "Fix." },
        { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
      );
      assert.equal(result.agentId, null);
      assert.equal(result.error.code, "plan_rejected");
      assert.match(result.error.message, /fork_turns/);
      assert.equal(host.calls.spawn.length, 0);
    }
  });

  await t.test("fork_context true cannot carry explicit overrides and unknown args are located", async () => {
    const explicitFork = makeHost({
      plan: makePlan({
        model: "gpt-6.3-astra",
        reasoning_effort: "xhigh",
        forkKey: "fork_context",
        forkValue: true,
      }),
      spawnDescription: SPAWN_DESCRIPTION_WITHOUT_TURNS,
    });
    const rejectedOverride = await dispatchAgent(
      { taskId: "task-fork-true", role: "co-fixer", message: "Fix." },
      { tools: explicitFork.tools, ALL_TOOLS: explicitFork.ALL_TOOLS },
    );
    assert.equal(rejectedOverride.error.code, "plan_rejected");
    assert.match(rejectedOverride.error.message, /fork_context/);
    assert.equal(explicitFork.calls.spawn.length, 0);

    const unknownPlan = makePlan({ model: "gpt-6.3-astra", reasoning_effort: "xhigh" });
    unknownPlan.spawnArgs.team = "alpha";
    const unknownHost = makeHost({ plan: unknownPlan });
    const rejectedUnknown = await dispatchAgent(
      { taskId: "task-unknown-arg", role: "co-fixer", message: "Fix." },
      { tools: unknownHost.tools, ALL_TOOLS: unknownHost.ALL_TOOLS },
    );
    assert.equal(rejectedUnknown.error.code, "plan_rejected");
    assert.match(rejectedUnknown.error.message, /plan\.spawnArgs\.team/);
    assert.equal(unknownHost.calls.spawn.length, 0);
  });
});

test("invalid inputs and non-capacity or cyclic errors return safe results", async () => {
  for (const result of [
    await dispatchAgent(null),
    await dispatchAgent(),
    await dispatchAgent({}, null),
  ]) {
    assert.equal(result.agentId, null);
    assert.equal(result.error.stage, "input");
    assert.equal(result.error.code, "invalid_input");
  }

  for (const spawnError of [
    Object.assign(new Error("MAX_AGENT_DEPTH"), { code: "MAX_AGENT_DEPTH" }),
    Object.assign(new Error("TOO_MANY_REQUESTS"), { code: "TOO_MANY_REQUESTS" }),
    new Error("operation capacity timeout"),
  ]) {
    const host = makeHost({ spawn: () => { throw spawnError; } });
    const result = await dispatchAgent(
      { taskId: `task-non-capacity-${Math.random()}`, role: "co-fixer", message: "Fix." },
      { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
    );
    assert.equal(result.retryable, false);
    assert.equal(result.error.code, "spawn_failed");
  }

  const cyclic = { code: "E_CYCLIC", message: "private-cycle" };
  cyclic.self = cyclic;
  const cyclicHost = makeHost({ spawn: () => { throw cyclic; } });
  const result = await dispatchAgent(
    { taskId: "task-cyclic", role: "co-fixer", message: "Fix." },
    { tools: cyclicHost.tools, ALL_TOOLS: cyclicHost.ALL_TOOLS },
  );
  assert.equal(result.error.code, "spawn_failed");
  assert.doesNotMatch(JSON.stringify(result), /private-cycle|E_CYCLIC/);
});

test("accepts confirmed partial explicit and partial inheritance observations", async () => {
  const explicitHost = makeHost({
    plan: makePlan({ model: "gpt-6.3-astra" }),
    spawn: (args) => ({ agent_id: "agent-1", model: args.model }),
    read: () => { throw new Error("thread metadata unavailable"); },
  });
  const explicit = await dispatchAgent(
    { taskId: "task-partial-explicit", role: "co-fixer", message: "Fix." },
    { tools: explicitHost.tools, ALL_TOOLS: explicitHost.ALL_TOOLS },
  );
  assert.equal(explicit.agentId, "agent-1");
  assert.equal(explicit.audit.status, "confirmed");
  assert.deepEqual(explicit.audit.actual, { model: "gpt-6.3-astra", reasoning_effort: null });
  assert.equal(Object.hasOwn(explicit, "error"), false);

  const inheritedHost = makeHost({
    plan: makePlan(),
    spawn: () => ({ agent_id: "agent-1" }),
    read: () => mcp({
      thread: { id: "agent-1", model: "gpt-6.3-astra", reasoningEffort: "xhigh" },
    }),
  });
  const inherited = await dispatchAgent(
    { taskId: "task-partial-inherited", role: "co-fixer", message: "Fix." },
    {
      tools: inheritedHost.tools,
      ALL_TOOLS: inheritedHost.ALL_TOOLS,
      inherited: { model: "gpt-6.3-astra" },
    },
  );
  assert.equal(inherited.agentId, "agent-1");
  assert.equal(inherited.audit.status, "confirmed");
  assert.equal(inherited.audit.actual.model, "gpt-6.3-astra");
  assert.equal(Object.hasOwn(inherited, "error"), false);
});

test("preserves whitelisted structured prepare fieldPath without echoing unsafe diagnostics", async () => {
  const safePath = "C:/fake/home/.codex/oh-my-codex-cohub/config.json";
  const fieldPath = "subagents.roles.co-oracle.reasoning_effort";
  const host = makeHost({
    prepare: () => mcp({
      error: { message: `全局配置中的推理档位不受当前模型支持：${safePath}`, fieldPath },
    }, { isError: true }),
  });
  const result = await dispatchAgent(
    { taskId: "task-structured-field-path", role: "co-fixer", message: "Fix." },
    { tools: host.tools, ALL_TOOLS: host.ALL_TOOLS },
  );
  assert.equal(result.error.code, "prepare_failed");
  assert.match(result.error.message, /co-fixer/);
  assert.ok(result.error.message.includes(fieldPath));
  assert.ok(result.error.message.includes(safePath));
  assert.doesNotMatch(result.error.message, /[{}"]/);

  const unsafeHost = makeHost({
    prepare: () => mcp({
      error: { message: "全局配置中的模型不受支持", fieldPath: "subagents.roles.co-oracle.model; Bearer secret" },
    }, { isError: true }),
  });
  const unsafe = await dispatchAgent(
    { taskId: "task-unsafe-field-path", role: "co-fixer", message: "Fix." },
    { tools: unsafeHost.tools, ALL_TOOLS: unsafeHost.ALL_TOOLS },
  );
  assert.match(unsafe.error.message, /模型不受支持/);
  assert.doesNotMatch(JSON.stringify(unsafe), /Bearer|secret|subagents\.roles/);
});
