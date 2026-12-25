import test from "node:test";
import assert from "node:assert/strict";
import { auditAgent } from "../scripts/agent-audit.mjs";

const fieldSources = {
  model: { source: "project", path: "C:/project/.codex/cohub.json" },
  reasoning_effort: { source: "task" },
};

function explicitPlan(overrides = {}) {
  return {
    role: "co-fixer",
    source: "project",
    fieldSources,
    model: "gpt-6.1-sol",
    reasoning_effort: "high",
    spawnArgs: {
      model: "gpt-6.1-sol",
      reasoning_effort: "high",
      fork_turns: "none",
    },
    ...overrides,
  };
}

test("confirms matching observed host metadata and drops sensitive extras", async () => {
  const secret = "sk-live-secret-audit-fixture";
  const calls = [];
  const result = await auditAgent({
    taskId: "task-real",
    configPath: "C:/project/.codex/cohub.json",
    plan: explicitPlan({
      spawnArgs: {
        model: "gpt-6.1-sol",
        reasoning_effort: "high",
        fork_turns: "none",
        prompt: `private prompt ${secret}`,
      },
    }),
    receipt: { agent_id: "agent-1", nickname: `private nickname ${secret}`, token: secret },
    readThread: async (request) => {
      calls.push(request);
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            schemaVersion: 1,
            thread: {
              id: "agent-1",
              model: "gpt-6.1-sol",
              reasoningEffort: "high",
              preview: `private preview ${secret}`,
              prompt: `private prompt ${secret}`,
              token: secret,
            },
          }),
        }],
      };
    },
  });

  assert.deepEqual(calls, [{ threadId: "agent-1", includeTurns: false, includeOutputs: false }]);
  assert.deepEqual(result, {
    taskId: "task-real",
    role: "co-fixer",
    agentId: "agent-1",
    configPath: "C:/project/.codex/cohub.json",
    fieldSources,
    requested: { model: "gpt-6.1-sol", reasoning_effort: "high" },
    actual: { model: "gpt-6.1-sol", reasoning_effort: "high" },
    evidence: {
      request: "explicit",
      receipt: "valid",
      hostThread: "matched",
      model: "host-thread",
      reasoning_effort: "host-thread",
    },
    status: "confirmed",
    note: null,
  });
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /sk-live-secret|private preview|private prompt|private nickname/i);
});

test("accepts structuredContent host metadata with a matching id", async () => {
  const result = await auditAgent({
    taskId: "task-structured",
    plan: explicitPlan(),
    receipt: { agent_id: "agent-2" },
    readThread: async () => ({
      structuredContent: {
        schemaVersion: 1,
        thread: { id: "agent-2", model: "gpt-6.1-sol", reasoningEffort: "high" },
      },
    }),
  });

  assert.deepEqual(result.actual, { model: "gpt-6.1-sol", reasoning_effort: "high" });
  assert.equal(result.evidence.hostThread, "matched");
  assert.equal(result.status, "confirmed");
});

test("accepts direct thread host metadata with a matching id", async () => {
  const result = await auditAgent({
    taskId: "task-direct",
    plan: explicitPlan(),
    receipt: { agent_id: "agent-3" },
    readThread: async () => ({
      thread: { id: "agent-3", model: "gpt-6.1-sol", reasoningEffort: "high" },
    }),
  });

  assert.deepEqual(result.actual, { model: "gpt-6.1-sol", reasoning_effort: "high" });
  assert.equal(result.evidence.hostThread, "matched");
  assert.equal(result.status, "confirmed");
});

test("confirms explicit native receipt values without a reader", async () => {
  const result = await auditAgent({
    taskId: "task-receipt",
    plan: explicitPlan(),
    receipt: {
      agent_id: "agent-4",
      model: "gpt-6.1-sol",
      reasoning_effort: "high",
    },
  });

  assert.deepEqual(result.actual, { model: "gpt-6.1-sol", reasoning_effort: "high" });
  assert.deepEqual(result.evidence, {
    request: "explicit",
    receipt: "valid",
    hostThread: "not-read",
    model: "receipt",
    reasoning_effort: "receipt",
  });
  assert.equal(result.status, "confirmed");
  assert.equal(result.note, null);
});

test("marks unknown or malformed host metadata as unverified rather than failed", async () => {
  const responses = [
    null,
    { unexpected: true },
    { content: [{ type: "text", text: "not-json" }] },
    { structuredContent: { schemaVersion: 1 } },
  ];

  for (const response of responses) {
    const result = await auditAgent({
      taskId: "task-unknown",
      plan: explicitPlan(),
      receipt: { agent_id: "agent-5" },
      readThread: async () => response,
    });

    assert.deepEqual(result.actual, { model: null, reasoning_effort: null });
    assert.equal(result.evidence.hostThread, "unavailable");
    assert.equal(result.status, "unverified");
    assert.equal(result.note, "host thread metadata unavailable");
  }
});

test("ignores host metadata whose thread id does not match the receipt", async () => {
  const result = await auditAgent({
    taskId: "task-wrong-id",
    plan: explicitPlan(),
    receipt: { agent_id: "agent-6" },
    readThread: async () => ({
      thread: { id: "another-agent", model: "gpt-6.1-sol", reasoningEffort: "high" },
    }),
  });

  assert.deepEqual(result.actual, { model: null, reasoning_effort: null });
  assert.equal(result.evidence.hostThread, "id-mismatch");
  assert.equal(result.evidence.model, null);
  assert.equal(result.evidence.reasoning_effort, null);
  assert.equal(result.status, "unverified");
  assert.equal(result.note, "host thread id did not match receipt");
});

test("marks conflicting host metadata and native receipt as a mismatch", async () => {
  const result = await auditAgent({
    taskId: "task-conflict",
    plan: explicitPlan(),
    receipt: {
      agent_id: "agent-7",
      model: "gpt-6.1-sol",
      reasoning_effort: "low",
    },
    readThread: async () => ({
      thread: { id: "agent-7", model: "gpt-6.1-sol", reasoningEffort: "high" },
    }),
  });

  assert.deepEqual(result.actual, { model: "gpt-6.1-sol", reasoning_effort: null });
  assert.deepEqual(result.evidence, {
    request: "explicit",
    receipt: "valid",
    hostThread: "matched",
    model: "host-thread+receipt",
    reasoning_effort: "conflict",
  });
  assert.equal(result.status, "mismatch");
  assert.equal(result.note, "metadata conflict for reasoning_effort");
});

test("marks a known model mismatch before partial observability", async () => {
  const result = await auditAgent({
    taskId: "task-model-mismatch",
    plan: explicitPlan(),
    receipt: { agent_id: "agent-8" },
    readThread: async () => ({
      thread: { id: "agent-8", model: "other-model" },
    }),
  });

  assert.deepEqual(result.requested, { model: "gpt-6.1-sol", reasoning_effort: "high" });
  assert.deepEqual(result.actual, { model: "other-model", reasoning_effort: null });
  assert.equal(result.evidence.model, "host-thread");
  assert.equal(result.evidence.reasoning_effort, null);
  assert.equal(result.status, "mismatch");
  assert.equal(result.note, "requested mismatch for model");
});

test("marks a reasoning effort mismatch when the model matches", async () => {
  const result = await auditAgent({
    taskId: "task-effort-mismatch",
    plan: explicitPlan(),
    receipt: { agent_id: "agent-9" },
    readThread: async () => ({
      thread: { id: "agent-9", model: "gpt-6.1-sol", reasoningEffort: "low" },
    }),
  });

  assert.deepEqual(result.actual, { model: "gpt-6.1-sol", reasoning_effort: "low" });
  assert.equal(result.status, "mismatch");
  assert.equal(result.note, "requested mismatch for reasoning_effort");
});

test("marks inconsistent plan and spawn args as a request mismatch", async () => {
  const plan = explicitPlan({
    model: "gpt-6.1-sol",
    spawnArgs: { model: "other-model", reasoning_effort: "high" },
  });
  const result = await auditAgent({
    taskId: "task-plan-conflict",
    plan,
    receipt: { agent_id: "agent-10" },
    readThread: async () => ({
      thread: { id: "agent-10", model: "other-model", reasoningEffort: "high" },
    }),
  });

  assert.deepEqual(result.requested, { model: "other-model", reasoning_effort: "high" });
  assert.deepEqual(result.actual, { model: "other-model", reasoning_effort: "high" });
  assert.equal(result.evidence.request, "conflict");
  assert.equal(result.status, "mismatch");
  assert.equal(result.note, "plan request conflict for model");
});

test("keeps a started agent unverified when reading fails without retrying or leaking errors", async () => {
  const secret = "Bearer sk-read-failure-secret";
  let calls = 0;
  const result = await auditAgent({
    taskId: "task-read-fail",
    plan: explicitPlan(),
    receipt: { agent_id: "agent-11", nickname: secret },
    readThread: async () => {
      calls += 1;
      throw new Error(secret);
    },
  });

  assert.equal(calls, 1);
  assert.deepEqual(result.actual, { model: null, reasoning_effort: null });
  assert.equal(result.evidence.hostThread, "read-failed");
  assert.equal(result.status, "unverified");
  assert.equal(result.note, "host thread read failed");
  assert.doesNotMatch(JSON.stringify(result), /sk-read-failure|Bearer|stack/i);
});

test("returns partial observability as null and unverified", async () => {
  const result = await auditAgent({
    taskId: "task-partial",
    plan: explicitPlan(),
    receipt: { agent_id: "agent-12" },
    readThread: async () => ({
      thread: { id: "agent-12", model: "gpt-6.1-sol" },
    }),
  });

  assert.deepEqual(result.actual, { model: "gpt-6.1-sol", reasoning_effort: null });
  assert.equal(result.evidence.model, "host-thread");
  assert.equal(result.evidence.reasoning_effort, null);
  assert.equal(result.status, "unverified");
  assert.equal(result.note, "partial metadata");
});

test("confirms an explicit field when the other field is left to inheritance", async () => {
  const result = await auditAgent({
    taskId: "task-partial-request",
    plan: {
      role: "co-fixer",
      source: "user",
      model: "gpt-6.1-sol",
      spawnArgs: { model: "gpt-6.1-sol", fork_turns: "all" },
    },
    receipt: { agent_id: "agent-13" },
    readThread: async () => ({
      thread: { id: "agent-13", model: "gpt-6.1-sol" },
    }),
  });

  assert.deepEqual(result.requested, { model: "gpt-6.1-sol", reasoning_effort: null });
  assert.deepEqual(result.actual, { model: "gpt-6.1-sol", reasoning_effort: null });
  assert.equal(result.evidence.request, "partial");
  assert.equal(result.status, "confirmed");
  assert.equal(result.note, null);
});

test("confirms pure inheritance against a matching trusted baseline without filling requested values", async () => {
  const result = await auditAgent({
    taskId: "task-inherit",
    plan: { role: "co-fixer", source: "default", spawnArgs: { fork_turns: "all" } },
    inherited: { model: "host-default-model", reasoning_effort: "medium" },
    receipt: { agent_id: "agent-14" },
    readThread: async () => ({
      thread: { id: "agent-14", model: "host-default-model", reasoningEffort: "medium" },
    }),
  });

  assert.deepEqual(result.requested, { model: null, reasoning_effort: null });
  assert.deepEqual(result.actual, { model: "host-default-model", reasoning_effort: "medium" });
  assert.equal(result.fieldSources, null);
  assert.equal(result.configPath, null);
  assert.equal(result.evidence.request, "inherit");
  assert.equal(result.status, "confirmed");
  assert.equal(result.note, "native inheritance confirmed");
});

test("keeps pure inheritance unverified without a trusted baseline even when metadata is observed", async () => {
  const inheritedValues = [undefined, {}, { model: 123 }];
  for (const [index, inherited] of inheritedValues.entries()) {
    const result = await auditAgent({
      taskId: `task-inherit-no-baseline-${index}`,
      plan: { role: "co-fixer", source: "default", spawnArgs: {} },
      inherited,
      receipt: { agent_id: `agent-inherit-${index}` },
      readThread: async () => ({
        thread: {
          id: `agent-inherit-${index}`,
          model: "host-default-model",
          reasoningEffort: "medium",
        },
      }),
    });

    assert.deepEqual(result.requested, { model: null, reasoning_effort: null });
    assert.deepEqual(result.actual, { model: "host-default-model", reasoning_effort: "medium" });
    assert.equal(result.evidence.request, "inherit");
    assert.equal(result.status, "unverified", `inherited ${index}`);
    assert.equal(result.note, "native inheritance unverified");
  }
});

test("confirms pure inheritance when every provided trusted baseline field matches", async () => {
  const result = await auditAgent({
    taskId: "task-inherit-partial-baseline",
    plan: { role: "co-fixer", source: "default", spawnArgs: {} },
    inherited: { model: "host-default-model" },
    receipt: { agent_id: "agent-inherit-partial" },
    readThread: async () => ({
      thread: {
        id: "agent-inherit-partial",
        model: "host-default-model",
        reasoningEffort: "medium",
      },
    }),
  });

  assert.deepEqual(result.requested, { model: null, reasoning_effort: null });
  assert.equal(result.status, "confirmed");
  assert.equal(result.note, "native inheritance confirmed");
});

test("marks pure inheritance mismatch when observed metadata differs from a trusted baseline", async () => {
  const result = await auditAgent({
    taskId: "task-inherit-mismatch",
    plan: { role: "co-fixer", source: "default", spawnArgs: {} },
    inherited: { model: "baseline-model", reasoning_effort: "medium" },
    receipt: { agent_id: "agent-16" },
    readThread: async () => ({
      thread: { id: "agent-16", model: "other-model", reasoningEffort: "medium" },
    }),
  });

  assert.deepEqual(result.requested, { model: null, reasoning_effort: null });
  assert.deepEqual(result.actual, { model: "other-model", reasoning_effort: "medium" });
  assert.equal(result.evidence.request, "inherit");
  assert.equal(result.status, "mismatch");
  assert.equal(result.note, "inherited baseline mismatch for model");
});

test("keeps pure inheritance unverified when effective values are unobserved", async () => {
  const result = await auditAgent({
    taskId: "task-inherit-unverified",
    plan: { role: "co-fixer", source: "default", spawnArgs: { fork_turns: "all" } },
    inherited: { model: "host-default-model", reasoning_effort: "medium" },
    receipt: { agent_id: "agent-15" },
  });

  assert.deepEqual(result.requested, { model: null, reasoning_effort: null });
  assert.deepEqual(result.actual, { model: null, reasoning_effort: null });
  assert.equal(result.evidence.request, "inherit");
  assert.equal(result.status, "unverified");
  assert.equal(result.note, "native inheritance unverified");
});

test("does not require confirming the unrequested field of a partial explicit request", async () => {
  const result = await auditAgent({
    taskId: "task-partial-explicit-baseline",
    plan: {
      role: "co-fixer",
      source: "user",
      model: "gpt-6.1-sol",
      spawnArgs: { model: "gpt-6.1-sol" },
    },
    inherited: { reasoning_effort: "medium" },
    receipt: { agent_id: "agent-partial-explicit" },
    readThread: async () => ({
      thread: { id: "agent-partial-explicit", model: "gpt-6.1-sol", reasoningEffort: "low" },
    }),
  });

  assert.deepEqual(result.requested, { model: "gpt-6.1-sol", reasoning_effort: null });
  assert.deepEqual(result.actual, { model: "gpt-6.1-sol", reasoning_effort: "low" });
  assert.equal(result.status, "confirmed");
  assert.equal(result.note, null);
});

test("never confirms an empty plan or one without a non-empty role and spawnArgs object", async () => {
  const plans = [
    {},
    { spawnArgs: { model: "gpt-6.1-sol", reasoning_effort: "high" } },
    { role: "", spawnArgs: { model: "gpt-6.1-sol", reasoning_effort: "high" } },
    { role: "   ", spawnArgs: { model: "gpt-6.1-sol", reasoning_effort: "high" } },
    { role: 42, spawnArgs: { model: "gpt-6.1-sol", reasoning_effort: "high" } },
    { role: "co-fixer", model: "gpt-6.1-sol", reasoning_effort: "high" },
    {
      role: "co-fixer",
      model: "gpt-6.1-sol",
      reasoning_effort: "high",
      spawnArgs: null,
    },
    {
      role: "co-fixer",
      model: "gpt-6.1-sol",
      reasoning_effort: "high",
      spawnArgs: [],
    },
  ];

  for (const [index, plan] of plans.entries()) {
    const agentId = `agent-invalid-plan-${index}`;
    const result = await auditAgent({
      taskId: `task-invalid-plan-${index}`,
      plan,
      receipt: { agent_id: agentId },
      readThread: async () => ({
        thread: { id: agentId, model: "gpt-6.1-sol", reasoningEffort: "high" },
      }),
    });

    assert.equal(result.status, "unverified", `plan ${index}`);
    assert.equal(result.note, "invalid plan metadata", `plan ${index}`);
  }
});

test("never confirms plans with non-string or empty request values", async () => {
  const plans = [
    {
      role: "co-fixer",
      model: 42,
      reasoning_effort: "high",
      spawnArgs: { reasoning_effort: "high" },
    },
    {
      role: "co-fixer",
      model: "gpt-6.1-sol",
      reasoning_effort: true,
      spawnArgs: { model: "gpt-6.1-sol" },
    },
    { role: "co-fixer", spawnArgs: { model: null } },
    {
      role: "co-fixer",
      model: "gpt-6.1-sol",
      spawnArgs: { model: "gpt-6.1-sol", reasoning_effort: 7 },
    },
    {
      role: "co-fixer",
      model: "",
      reasoning_effort: "high",
      spawnArgs: { reasoning_effort: "high" },
    },
  ];

  for (const [index, plan] of plans.entries()) {
    const agentId = `agent-invalid-value-${index}`;
    const result = await auditAgent({
      taskId: `task-invalid-value-${index}`,
      plan,
      receipt: { agent_id: agentId },
      readThread: async () => ({
        thread: { id: agentId, model: "gpt-6.1-sol", reasoningEffort: "high" },
      }),
    });

    assert.equal(result.status, "unverified", `plan ${index}`);
    assert.equal(result.note, "invalid plan metadata", `plan ${index}`);
  }
});

test("copies only model and reasoning_effort source and path from fieldSources", async () => {
  const sources = {
    model: {
      source: "project",
      path: "C:/project/.codex/cohub.json",
      token: "secret-model-extra",
      nested: { secret: "secret-nested" },
    },
    reasoning_effort: {
      source: { secret: "secret-source-object" },
      path: "C:/project/task.json",
      note: "secret-effort-extra",
    },
    unrelated: {
      source: "user",
      path: "C:/private/config.json",
      token: "secret-unrelated",
    },
  };
  const result = await auditAgent({
    taskId: "task-field-sources",
    plan: explicitPlan({ fieldSources: sources }),
    receipt: { agent_id: "agent-field-sources" },
    readThread: async () => ({
      thread: {
        id: "agent-field-sources",
        model: "gpt-6.1-sol",
        reasoningEffort: "high",
      },
    }),
  });

  assert.deepEqual(result.fieldSources, {
    model: { source: "project", path: "C:/project/.codex/cohub.json" },
    reasoning_effort: { path: "C:/project/task.json" },
  });
  assert.notEqual(result.fieldSources, sources);
  assert.doesNotMatch(
    JSON.stringify(result),
    /secret-model-extra|secret-nested|secret-source-object|secret-effort-extra|secret-unrelated|unrelated/i,
  );
});

test("does not use isError thread results as evidence", async () => {
  for (let index = 0; index < 3; index += 1) {
    const agentId = `agent-error-${index}`;
    const thread = {
      id: agentId,
      model: "gpt-6.1-sol",
      reasoningEffort: "high",
    };
    const responses = [
      { isError: true, thread },
      { isError: true, structuredContent: { thread } },
      { isError: true, content: [{ type: "text", text: JSON.stringify({ thread }) }] },
    ];
    const result = await auditAgent({
      taskId: `task-thread-error-${index}`,
      plan: explicitPlan(),
      receipt: { agent_id: agentId },
      readThread: async () => responses[index],
    });

    assert.deepEqual(result.actual, { model: null, reasoning_effort: null }, `response ${index}`);
    assert.equal(result.evidence.hostThread, "read-failed");
    assert.equal(result.evidence.model, null);
    assert.equal(result.evidence.reasoning_effort, null);
    assert.equal(result.status, "unverified");
    assert.equal(result.note, "host thread read failed");
  }
});

test("marks invalid spawn receipts as failed without calling the reader or leaking errors", async () => {
  const secret = "sk-spawn-failure-secret";
  let calls = 0;
  const result = await auditAgent({
    taskId: "task-failed",
    configPath: "C:/project/.codex/cohub.json",
    plan: explicitPlan(),
    receipt: { agent_id: "" },
    error: new Error(secret),
    readThread: async () => {
      calls += 1;
      return {};
    },
  });

  assert.equal(calls, 0);
  assert.equal(result.agentId, null);
  assert.deepEqual(result.actual, { model: null, reasoning_effort: null });
  assert.deepEqual(result.evidence, {
    request: "explicit",
    receipt: "invalid",
    hostThread: "not-read",
    model: null,
    reasoning_effort: null,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.note, "spawn failed without a valid agent id");
  assert.doesNotMatch(JSON.stringify(result), /sk-spawn-failure|Error|stack/i);
});

test("returns null for missing fields and a failed status when no receipt exists", async () => {
  const result = await auditAgent({});

  assert.deepEqual(result, {
    taskId: null,
    role: null,
    agentId: null,
    configPath: null,
    fieldSources: null,
    requested: { model: null, reasoning_effort: null },
    actual: { model: null, reasoning_effort: null },
    evidence: {
      request: "missing",
      receipt: "missing",
      hostThread: "not-read",
      model: null,
      reasoning_effort: null,
    },
    status: "failed",
    note: "receipt missing a valid agent id",
  });
});

test("handles null input safely with the legacy missing result", async () => {
  const expected = await auditAgent({});
  const result = await auditAgent(null);

  assert.deepEqual(result, expected);
});
