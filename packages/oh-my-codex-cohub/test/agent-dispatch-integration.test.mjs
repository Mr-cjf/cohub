import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dispatchAgent } from "../scripts/dispatch-agent.mjs";
import { createAgentsServer } from "../mcp/agents_server.mjs";

const MODEL_LIST = `Available model overrides:
- \`fixture/model-alpha\`: fixture. Reasoning efforts: low (default), medium, high.
- \`fixture/model-beta\`: fixture. Reasoning efforts: low, high (default), max.
- \`fixture/model-decoy\`: fixture. Reasoning efforts: low.`;
const SPAWN_TOOL = {
  name: "multi_agent_v1__spawn_agent",
  description: `_spawn_agent(args: { fork_context?: boolean; message?: string; model?: string; reasoning_effort?: string }): Promise<{ agent_id: string; nickname: string | null }>;`,
};
const mcp = (payload, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, isError });
function writeConfig(path, model, effort, mtime) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ subagents: { roles: { "co-fixer": { model, reasoning_effort: effort } } } }));
  if (mtime) utimesSync(path, mtime, mtime);
}
function makeHarness(t) {
  const root = mkdtempSync(join(tmpdir(), "cohub-dispatch-e2e-"));
  const codexHome = join(root, "codex-home");
  const configPath = join(codexHome, "oh-my-codex-cohub", "config.json");
  mkdirSync(join(root, "project", ".codex"), { recursive: true });
  writeFileSync(join(root, "project", ".codex", "cohub.json"), JSON.stringify({
    subagents: { roles: { "co-fixer": { model: "fixture/model-decoy", reasoning_effort: "low" } } },
  }));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let rpcId = 0;
  let lastResponse;
  const server = createAgentsServer({
    env: { CODEX_HOME: codexHome, COHUB_CONFIG: "" }, homeDir: root,
    write: (line) => { lastResponse = JSON.parse(line); },
  });
  async function callMcp(name, args) {
    await server.handleMessage({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } });
    return lastResponse.result;
  }
  let agentSerial = 0;
  const calls = { list: 0, spawn: [], read: [] };
  const state = { capacity: false, override: null, actualByAgent: new Map() };
  const tools = {
    list_agent_models: async () => { calls.list += 1; return MODEL_LIST; },
    multi_agent_v1__spawn_agent: async (args) => {
      calls.spawn.push(args);
      if (state.capacity) {
        state.capacity = false;
        throw new Error("Agent capacity reached for fixture-tenant");
      }
      const agentId = `fixture-agent-${++agentSerial}`;
      const actual = state.override ?? { model: args.model, reasoning_effort: args.reasoning_effort };
      state.override = null;
      state.actualByAgent.set(agentId, actual);
      return {
        agent_id: agentId,
        ...(actual.model ? { model: actual.model } : {}),
        ...(actual.reasoning_effort ? { reasoning_effort: actual.reasoning_effort } : {}),
      };
    },
    mcp__codex_app__read_thread: async ({ threadId }) => {
      calls.read.push(threadId);
      const actual = state.actualByAgent.get(threadId);
      const thread = actual?.model && actual?.reasoning_effort
        ? { thread: { id: threadId, model: actual.model, reasoningEffort: actual.reasoning_effort } } : {};
      return mcp(thread);
    },
  };
  for (const tool of server.tools) tools[`mcp__cohub_agents__${tool.name}`] = (args) => callMcp(tool.name, args);
  const ALL_TOOLS = [
    SPAWN_TOOL,
    { name: "list_agent_models", description: "fixture model list" },
    ...server.tools.map(({ name, description }) => ({ name: `mcp__cohub_agents__${name}`, description })),
  ];
  return { configPath, tools, ALL_TOOLS, calls, state, lastMcp: () => lastResponse.result };
}
test("integration: real dispatch re-reads config, retries capacity, blocks bad config, and audits evidence", async (t) => {
  const { configPath, tools, ALL_TOOLS, calls, state, lastMcp } = makeHarness(t);
  const fixed = new Date("2004-05-06T07:08:09.000Z");
  const task = (taskId) => ({ taskId, role: "co-fixer", message: "fixture task" });

  writeConfig(configPath, "fixture/model-alpha", "high", fixed);
  const fixedMtime = statSync(configPath).mtimeMs;
  const first = await dispatchAgent(task("fixture-1"), { tools, ALL_TOOLS });
  assert.equal(first.agentId, "fixture-agent-1");
  assert.deepEqual(calls.spawn[0], {
    message: "fixture task", model: "fixture/model-alpha", reasoning_effort: "high", fork_context: false,
  });
  assert.equal(first.audit.fieldSources.model.path, configPath);
  assert.equal(first.audit.status, "confirmed");
  assert.equal(first.audit.evidence.hostThread, "matched");

  writeConfig(configPath, "fixture/model-beta", "max", fixed);
  assert.equal(statSync(configPath).mtimeMs, fixedMtime);
  state.capacity = true;
  const blocked = await dispatchAgent(task("fixture-2"), { tools, ALL_TOOLS });
  assert.equal(blocked.retryable, true);
  assert.equal(blocked.error.code, "capacity_unavailable");
  assert.deepEqual(calls.spawn[1], {
    message: "fixture task", model: "fixture/model-beta", reasoning_effort: "max", fork_context: false,
  });
  assert.equal(calls.spawn.length, 2);
  assert.equal(calls.read.length, 1);

  writeConfig(configPath, "fixture/model-alpha", "low", fixed);
  assert.equal(statSync(configPath).mtimeMs, fixedMtime);
  const retried = await dispatchAgent(task("fixture-2"), { tools, ALL_TOOLS });
  assert.equal(retried.agentId, "fixture-agent-2");
  assert.equal(calls.list, 3);
  assert.deepEqual(calls.spawn[2], {
    message: "fixture task", model: "fixture/model-alpha", reasoning_effort: "low", fork_context: false,
  });
  assert.equal(retried.audit.status, "confirmed");

  writeFileSync(configPath, '{"subagents":');
  const spawnsBeforeErrors = calls.spawn.length;
  const badJson = await dispatchAgent(task("fixture-bad-json"), { tools, ALL_TOOLS });
  assert.equal(badJson.error.stage, "prepare");
  assert.equal(badJson.error.code, "prepare_failed");
  assert.equal(calls.spawn.length, spawnsBeforeErrors);
  assert.equal(lastMcp().isError, true);
  assert.match(lastMcp().structuredContent.error.message, /JSON/);

  writeConfig(configPath, "fixture/model-alpha", "turbo");
  const badEffort = await dispatchAgent(task("fixture-bad-effort"), { tools, ALL_TOOLS });
  assert.equal(badEffort.error.code, "prepare_failed");
  assert.equal(calls.spawn.length, spawnsBeforeErrors);
  assert.equal(lastMcp().isError, true);
  assert.match(lastMcp().structuredContent.error.message, /reasoning|effort|档位/i);
  assert.equal(lastMcp().structuredContent.error.fieldPath, "subagents.roles.co-fixer.reasoning_effort");

  writeConfig(configPath, "fixture/model-alpha", "high");
  const recovered = await dispatchAgent(task("fixture-recovered"), { tools, ALL_TOOLS });
  assert.equal(recovered.audit.status, "confirmed");
  assert.equal(calls.spawn.length, spawnsBeforeErrors + 1);
  state.override = { model: "fixture/model-beta", reasoning_effort: "low" };
  const mismatched = await dispatchAgent(task("fixture-mismatch"), { tools, ALL_TOOLS });
  assert.equal(mismatched.audit.status, "mismatch");
  assert.deepEqual(mismatched.audit.actual, { model: "fixture/model-beta", reasoning_effort: "low" });
  assert.equal(mismatched.audit.evidence.hostThread, "matched");
  assert.equal(calls.read.at(-1), mismatched.agentId);

  state.override = { model: null, reasoning_effort: null };
  const unknown = await dispatchAgent(task("fixture-unknown"), { tools, ALL_TOOLS });
  assert.equal(unknown.audit.status, "unverified");
  assert.deepEqual(unknown.audit.actual, { model: null, reasoning_effort: null });
  assert.equal(calls.read.at(-1), unknown.agentId);
  assert.ok(unknown.warnings.some((warning) => /thread metadata unavailable/i.test(warning)));
});
