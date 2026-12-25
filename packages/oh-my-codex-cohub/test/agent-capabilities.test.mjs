import test from "node:test";
import assert from "node:assert/strict";
import {
  discoverCapabilities,
  normalizeCapabilities,
} from "../scripts/agent-capabilities.mjs";

const EMPTY_SUPPORTS = {
  model: false,
  reasoning_effort: false,
  fork_turns_none: false,
  fork_context_false: false,
  direct: false,
};

const MODEL_LIST_TEXT = `Available model overrides (optional; inherited parent model is preferred):
- \`gpt-6.3-astra\`: Our most capable and intuitive model. Reasoning efforts: low (default), medium, high, xhigh, max, persistent.
- \`ccs-minimax/MiniMax-M3.1-Flash\`: MiniMax-M3.1-Flash · 1M Reasoning efforts: low, medium, high (default), xhigh, max.
- \`ccs-copy/deepseek-v4.1-flash\`: deepseek-v4.1-flash · 1M Reasoning efforts: max (default).`;

const CURRENT_SPAWN_DESCRIPTION = `_spawn_agent(args: {
  // True forks the current thread history into the new agent; false or omitted starts with only the initial prompt.
  fork_context?: boolean;
  // Structured input items. Use this to pass explicit mentions (for example app:// connector paths).
  items?: Array<{
  // Audio data URL when type is audio.
  audio_url?: string;
  // Image URL when type is image.
  image_url?: string;
  // Display name when type is skill or mention.
  name?: string;
  // Path when type is local_image/local_audio/skill, or structured mention target such as app://<connector-id> or plugin://<plugin-name>@<marketplace-name> when type is mention.
  path?: string;
  // Text content when type is text.
  text?: string;
  // Input item type: text, image, local_image, audio, local_audio, skill, or mention.
  type?: string;
}>;
  // Initial plain-text task for the new agent. Use either message or items.
  message?: string;
  // Model override for the new agent. Omit unless an explicit override is needed.
  model?: string;
  // Reasoning effort override for the new agent. Omit to inherit the parent effort.
  reasoning_effort?: string;
}): Promise<{
  // Thread identifier for the spawned agent.
  agent_id: string;
  // User-facing nickname for the spawned agent when available.
  nickname: string | null;
}>; };\n\`\`\``;

test("preserves explicit legacy capability objects without inventing support", () => {
  const input = {
    models: [{ id: "gpt-6.1-sol", reasoning_efforts: ["low", "high"] }],
    inherited: { model: "gpt-6.1-sol", reasoning_effort: "medium" },
    supports: { model: true, reasoning_effort: true, fork_turns_none: true },
  };

  assert.deepEqual(normalizeCapabilities(input), {
    models: [{ id: "gpt-6.1-sol", reasoning_efforts: ["low", "high"] }],
    inherited: { model: "gpt-6.1-sol", reasoning_effort: "medium" },
    supports: {
      model: true,
      reasoning_effort: true,
      fork_turns_none: true,
      fork_context_false: false,
      direct: false,
    },
  });
  assert.deepEqual(normalizeCapabilities({
    models: [],
    inherited: {},
    supports: { model: true, reasoning_effort: true, fork_turns_none: false },
  }).supports, {
    model: true,
    reasoning_effort: true,
    fork_turns_none: false,
    fork_context_false: false,
    direct: false,
  });
});

test("preserves explicitly provided new capability booleans", () => {
  const result = normalizeCapabilities({
    models: [],
    inherited: { model: null, reasoning_effort: null },
    supports: {
      model: false,
      reasoning_effort: true,
      fork_turns_none: false,
      fork_context_false: true,
      direct: true,
    },
  });

  assert.deepEqual(result.inherited, { model: null, reasoning_effort: null });
  assert.deepEqual(result.supports, {
    model: false,
    reasoning_effort: true,
    fork_turns_none: false,
    fork_context_false: true,
    direct: true,
  });
});

test("parses raw model list text and preserves slashes, new model tiers, and efforts", () => {
  const result = normalizeCapabilities({ modelList: MODEL_LIST_TEXT });

  assert.deepEqual(result, {
    models: [
      {
        id: "gpt-6.3-astra",
        reasoning_efforts: ["low", "medium", "high", "xhigh", "max", "persistent"],
      },
      {
        id: "ccs-minimax/MiniMax-M3.1-Flash",
        reasoning_efforts: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "ccs-copy/deepseek-v4.1-flash",
        reasoning_efforts: ["max"],
      },
    ],
    inherited: {},
    supports: EMPTY_SUPPORTS,
  });
});

test("parses structured model lists and JSON-encoded structured output", () => {
  const structured = [
    { id: "gpt-6.3-astra", reasoning_efforts: ["low (default)", "persistent"] },
    { model: "ccs-minimax/MiniMax-M3.1-Flash", reasoningEfforts: ["medium", "max"] },
    "ccs-copy/deepseek-v4.1-flash",
  ];

  const direct = normalizeCapabilities({ modelList: structured });
  assert.deepEqual(direct.models, [
    { id: "gpt-6.3-astra", reasoning_efforts: ["low", "persistent"] },
    { id: "ccs-minimax/MiniMax-M3.1-Flash", reasoning_efforts: ["medium", "max"] },
    { id: "ccs-copy/deepseek-v4.1-flash", reasoning_efforts: [] },
  ]);

  const wrapped = normalizeCapabilities({
    modelList: JSON.stringify({ models: structured.slice(0, 1) }),
  });
  assert.deepEqual(wrapped.models, [
    { id: "gpt-6.3-astra", reasoning_efforts: ["low", "persistent"] },
  ]);
});

test("detects the current spawn tool signature only from top-level parameter fields", () => {
  const result = normalizeCapabilities({
    modelList: MODEL_LIST_TEXT,
    spawnTool: {
      name: "spawn_agent",
      description: CURRENT_SPAWN_DESCRIPTION,
    },
    inherited: { model: "gpt-6.3-astra", reasoning_effort: "xhigh" },
  });

  assert.deepEqual(result.inherited, { model: "gpt-6.3-astra", reasoning_effort: "xhigh" });
  assert.deepEqual(result.supports, {
    model: true,
    reasoning_effort: true,
    fork_turns_none: false,
    fork_context_false: true,
    direct: false,
  });
});

test("supports legacy fork_turns none signatures and JSON schemas", () => {
  const legacySignature = `spawn_agent(args: {
    // fork_context?: boolean;
    fork_turns?: "all" | "none";
    model?: string;
    reasoning_effort?: string;
  }): Promise<{
    fork_context?: boolean;
    fork_turns?: "none";
    model?: number;
  }>;`;
  const legacySchema = {
    type: "object",
    properties: {
      fork_turns: { type: "string", enum: ["all", "none"] },
      model: { type: "string" },
      reasoning_effort: { type: "string" },
    },
  };

  const expected = {
    model: true,
    reasoning_effort: true,
    fork_turns_none: true,
    fork_context_false: false,
    direct: false,
  };
  assert.deepEqual(normalizeCapabilities({
    spawnTool: { name: "spawn_agent", description: legacySignature },
  }).supports, expected);
  assert.deepEqual(normalizeCapabilities({
    spawnTool: { name: "spawn_agent", inputSchema: legacySchema },
  }).supports, expected);
});

test("prefers fork_turns none over fork_context false and recognizes direct schemas", () => {
  const bothSchema = {
    type: "object",
    properties: {
      fork_turns: { type: "string", enum: ["all", "none"] },
      fork_context: { type: "boolean" },
      model: { type: "string" },
      reasoning_effort: { type: "string" },
    },
  };
  assert.deepEqual(normalizeCapabilities({
    spawnTool: bothSchema,
  }).supports, {
    model: true,
    reasoning_effort: true,
    fork_turns_none: true,
    fork_context_false: false,
    direct: false,
  });

  const modernParameters = {
    type: "object",
    properties: {
      fork_context: { type: "boolean" },
      model: { type: "string" },
      reasoning_effort: { type: "string" },
    },
  };
  assert.deepEqual(normalizeCapabilities({
    spawnTool: { name: "spawn_agent", parameters: modernParameters },
  }).supports, {
    model: true,
    reasoning_effort: true,
    fork_turns_none: false,
    fork_context_false: true,
    direct: false,
  });

  const directSchema = {
    type: "object",
    properties: {
      model: { type: "string" },
      reasoning_effort: { type: "string" },
    },
  };
  assert.deepEqual(normalizeCapabilities({
    spawnTool: directSchema,
  }).supports, {
    model: true,
    reasoning_effort: true,
    fork_turns_none: false,
    fork_context_false: false,
    direct: true,
  });
});

test("ignores comments, prose, nested items, and return or output schemas", () => {
  const decoyDescription = `Documentation says model, reasoning_effort, and fork_turns="none" are supported.
_spawn_agent(args: {
  // fork_turns?: "none";
  // model?: string;
  /* fork_context?: boolean; */
  items?: Array<{
    model?: string;
    reasoning_effort?: string;
    fork_turns?: "none";
    fork_context?: boolean;
  }>;
}): Promise<{
  model?: string;
  reasoning_effort?: string;
  fork_turns?: "none";
  fork_context?: boolean;
}>;`;
  assert.deepEqual(normalizeCapabilities({
    spawnTool: { name: "spawn_agent", description: decoyDescription },
  }).supports, EMPTY_SUPPORTS);

  const decoySchema = {
    type: "object",
    description: "model and reasoning_effort are supported; fork_context can be false",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            model: { type: "string" },
            reasoning_effort: { type: "string" },
            fork_context: { type: "boolean" },
          },
        },
      },
    },
    outputSchema: {
      type: "object",
      properties: {
        model: { type: "string" },
        reasoning_effort: { type: "string" },
        fork_turns: { enum: ["none"] },
        fork_context: { type: "boolean" },
      },
    },
  };
  assert.deepEqual(normalizeCapabilities({ spawnTool: decoySchema }).supports, EMPTY_SUPPORTS);
});

test("returns conservative support when capability input is absent or malformed", () => {
  assert.deepEqual(normalizeCapabilities(), {
    models: [],
    inherited: {},
    supports: EMPTY_SUPPORTS,
  });
  assert.deepEqual(normalizeCapabilities({
    modelList: "no model data here",
    spawnTool: { name: "spawn_agent", description: "ordinary prose" },
    inherited: { model: "gpt-6.3-astra" },
  }), {
    models: [],
    inherited: { model: "gpt-6.3-astra" },
    supports: EMPTY_SUPPORTS,
  });
});

test("discoverCapabilities lists models on every call and safely rejects discovery errors", async () => {
  const responses = [
    MODEL_LIST_TEXT,
    "Available model overrides:\n- `ccs-copy/deepseek-v4.1-flash`: deepseek-v4.1-flash · 1M Reasoning efforts: max (default).",
  ];
  let calls = 0;
  const discover = () => discoverCapabilities({
    listAgentModels: async () => responses[calls++],
    spawnTool: { name: "spawn_agent", description: CURRENT_SPAWN_DESCRIPTION },
    inherited: { model: "gpt-6.3-astra", reasoning_effort: "xhigh" },
  });

  const first = await discover();
  const second = await discover();
  assert.equal(calls, 2);
  assert.equal(first.models.length, 3);
  assert.deepEqual(second.models, [{
    id: "ccs-copy/deepseek-v4.1-flash",
    reasoning_efforts: ["max"],
  }]);
  assert.deepEqual(second.supports, {
    model: true,
    reasoning_effort: true,
    fork_turns_none: false,
    fork_context_false: true,
    direct: false,
  });

  const inherited = { model: "gpt-6.3-astra" };
  const failed = await discoverCapabilities({
    listAgentModels: async () => { throw new Error("tool unavailable"); },
    spawnTool: { name: "spawn_agent", description: CURRENT_SPAWN_DESCRIPTION },
    inherited,
  });
  assert.deepEqual(failed, {
    models: [],
    inherited,
    supports: EMPTY_SUPPORTS,
  });
});

const STRICT_F = `model?: string; reasoning_effort?: string;`;
const CONSTRAINED_MODEL_LIST = `Available model overrides:
- \`a\`: Model A. Reasoning efforts: low (default), max.
- \`b\`: Model B. Reasoning efforts: low.`;

function spawnSignature(fields, name = "spawn_agent") {
  return `${name}(args: {\n${fields}\n}): void;`;
}

test("intersects model lists with concrete schema and TypeScript value constraints", () => {
  const spawnTools = [
    {
      name: "spawn_agent",
      inputSchema: {
        type: "object",
        properties: {
          model: { type: "string", enum: ["a"] },
          reasoning_effort: { type: "string", const: "low" },
        },
      },
    },
    {
      name: "spawn_agent",
      description: spawnSignature(`model?: "a";\nreasoning_effort?: "low";`),
    },
  ];
  const expectedSupports = {
    model: true,
    reasoning_effort: true,
    fork_turns_none: false,
    fork_context_false: false,
    direct: true,
  };

  for (const spawnTool of spawnTools) {
    const result = normalizeCapabilities({ modelList: CONSTRAINED_MODEL_LIST, spawnTool });
    assert.deepEqual(result.models, [{ id: "a", reasoning_efforts: ["low"] }]);
    assert.deepEqual(result.supports, expectedSupports);
  }

  const exclusive = normalizeCapabilities({
    modelList: CONSTRAINED_MODEL_LIST,
    spawnTool: {
      name: "spawn_agent",
      inputSchema: {
        type: "object",
        properties: {
          model: { oneOf: [{ type: "string" }, { const: "a" }] },
          reasoning_effort: { enum: ["low", "max"] },
        },
      },
    },
  });
  assert.deepEqual(exclusive.models, [{ id: "b", reasoning_efforts: ["low"] }]);
});

test("handles quoted TS field names and required fork constraints consistently with schemas", () => {
  const quotedAll = normalizeCapabilities({
    spawnTool: {
      name: "spawn_agent",
      description: spawnSignature(`${STRICT_F}\n"fork_turns"?: "all";`),
    },
  });
  assert.deepEqual(quotedAll.supports, {
    model: true,
    reasoning_effort: true,
    fork_turns_none: false,
    fork_context_false: false,
    direct: false,
  });

  const quotedNone = normalizeCapabilities({
    spawnTool: {
      name: "spawn_agent",
      description: spawnSignature(`${STRICT_F}\n'fork_turns'?: "none";`),
    },
  });
  assert.equal(quotedNone.supports.fork_turns_none, true);
  assert.equal(quotedNone.supports.direct, false);

  const quotedContext = normalizeCapabilities({
    spawnTool: {
      name: "spawn_agent",
      description: spawnSignature(`${STRICT_F}\n"fork_context"?: false;`),
    },
  });
  assert.equal(quotedContext.supports.fork_context_false, true);
  assert.equal(quotedContext.supports.direct, false);

  const requiredAllSchema = {
    name: "spawn_agent",
    inputSchema: {
      type: "object",
      required: ["fork_turns"],
      properties: {
        fork_turns: { type: "string", const: "all" },
        fork_context: { type: "boolean" },
        model: { type: "string" },
        reasoning_effort: { type: "string" },
      },
    },
  };
  const requiredAllTs = {
    name: "spawn_agent",
    description: spawnSignature(`model?: string;\nreasoning_effort?: string;\nfork_turns: "all";\nfork_context?: boolean;`),
  };
  const expected = {
    model: true,
    reasoning_effort: true,
    fork_turns_none: false,
    fork_context_false: false,
    direct: false,
  };
  for (const spawnTool of [requiredAllSchema, requiredAllTs]) {
    assert.deepEqual(normalizeCapabilities({ spawnTool }).supports, expected);
  }

  const requiredContext = normalizeCapabilities({
    spawnTool: {
      name: "spawn_agent",
      inputSchema: {
        type: "object",
        required: ["fork_context"],
        properties: {
          fork_turns: { enum: ["none"] },
          fork_context: { type: "boolean" },
          model: { type: "string" },
          reasoning_effort: { type: "string" },
        },
      },
    },
  });
  assert.deepEqual(requiredContext.supports, {
    model: true,
    reasoning_effort: true,
    fork_turns_none: false,
    fork_context_false: true,
    direct: false,
  });
});

test("requires exactly one matching oneOf branch for schema literals", () => {
  const overlapping = normalizeCapabilities({
    spawnTool: {
      name: "spawn_agent",
      inputSchema: {
        type: "object",
        properties: {
          fork_turns: { oneOf: [{ type: "string" }, { const: "none" }] },
          model: { type: "string" },
          reasoning_effort: { type: "string" },
        },
      },
    },
  });
  assert.deepEqual(overlapping.supports, {
    model: true,
    reasoning_effort: true,
    fork_turns_none: false,
    fork_context_false: false,
    direct: false,
  });

  const exclusive = normalizeCapabilities({
    spawnTool: {
      name: "spawn_agent",
      inputSchema: {
        type: "object",
        properties: {
          fork_turns: { oneOf: [{ const: "all" }, { const: "none" }] },
        },
      },
    },
  });
  assert.equal(exclusive.supports.fork_turns_none, true);
  assert.equal(exclusive.supports.direct, false);
});

test("accepts real spawn declarations and rejects decoys or invalid root types", () => {
  const valid = normalizeCapabilities({
    spawnTool: {
      name: "multi_agent_v1__spawn_agent",
      description: `Spawn one agent.
\`\`\`ts
multi_agent_v1__spawn_agent(args: {
  // Nested structured input stays isolated from top-level fields.
  items?: Array<{
    model?: string;
    reasoning_effort?: string;
  }>;
  model?: string;
  reasoning_effort?: string;
}): Promise<{ agent_id: string }>;
\`\`\``,
    },
  });
  assert.deepEqual(valid.supports, {
    model: true,
    reasoning_effort: true,
    fork_turns_none: false,
    fork_context_false: false,
    direct: true,
  });

  const decoys = [
    {
      name: "spawn_agent",
      description: spawnSignature(STRICT_F, "other"),
    },
    {
      name: "spawn_agent",
      description: spawnSignature(STRICT_F).replace(/^/gm, "// "),
    },
    {
      name: "spawn_agent",
      description: `/* ${spawnSignature(STRICT_F)} */`,
    },
    {
      name: "other",
      inputSchema: {
        type: "object",
        properties: {
          model: { type: "string" },
          reasoning_effort: { type: "string" },
        },
      },
    },
    {
      type: "array",
      properties: {
        model: { type: "string" },
        reasoning_effort: { type: "string" },
      },
    },
  ];
  for (const spawnTool of decoys) {
    assert.deepEqual(normalizeCapabilities({ spawnTool }).supports, EMPTY_SUPPORTS);
  }
  assert.deepEqual(normalizeCapabilities({
    spawnTool: spawnSignature(STRICT_F, "other"),
  }).supports, EMPTY_SUPPORTS);
});

test("tightens model line parsing and rejects conflicting structured duplicates", () => {
  assert.deepEqual(normalizeCapabilities({ modelList: "- warning: denied" }).models, []);
  assert.deepEqual(normalizeCapabilities({ modelList: "{\n- fake: Reasoning efforts: max." }).models, []);
  assert.deepEqual(normalizeCapabilities({ modelList: '{"models":"not-an-array"}' }).models, []);
  assert.deepEqual(normalizeCapabilities({
    modelList: [
      { id: "a", reasoning_efforts: ["low"] },
      { id: "a", reasoning_efforts: ["max"] },
      { id: "b", reasoning_efforts: ["high"] },
    ],
  }).models, [{ id: "b", reasoning_efforts: ["high"] }]);
  assert.deepEqual(normalizeCapabilities({
    modelList: [
      { id: "a", reasoning_efforts: ["low"] },
      { id: "a", reasoning_efforts: ["low (default)"] },
    ],
  }).models, [{ id: "a", reasoning_efforts: ["low"] }]);
});

test("recognizes fork_turns restricted to none from raw schema and signature", () => {
  const spawnTools = [
    {
      name: "multi_agent_v1__spawn_agent",
      inputSchema: {
        type: "object",
        properties: {
          fork_turns: { type: "string", const: "none" },
          model: { type: "string" },
          reasoning_effort: { type: "string" },
        },
      },
    },
    {
      name: "spawn_agent",
      description: spawnSignature(`fork_turns?: "none";\n${STRICT_F}`),
    },
  ];
  for (const spawnTool of spawnTools) {
    assert.deepEqual(normalizeCapabilities({ spawnTool }).supports, {
      model: true,
      reasoning_effort: true,
      fork_turns_none: true,
      fork_context_false: false,
      direct: false,
    });
  }
});