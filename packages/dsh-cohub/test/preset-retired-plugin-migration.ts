import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { installShippedPresets, removeRetiredPluginReferencesInText } from "../src/preset-install.ts";
import { COHUB_PRESETS_DIR } from "../src/preset-runtime.ts";

const COMPOSITION = "agent.cordis.yml";
const legacyComposition = [
  "# 用户自定义注释保留",
  "- id: persona",
  "  name: '@deepseek-ai/dsh-persona'",
  "  config:",
  "    prefix: |-",
  "      workflowEngine: true",
  "- id: legacy-only",
  "  name: cordis:group",
  "  group: true",
  "  isolate:",
  "    workflowEngine: true",
  "  config:",
  "    - id: workflow-ptc",
  "      name: '@deepseek-ai/dsh-workflow-ptc'",
  "      config:",
  "        provider: spawn",
  "    - id: tool-workflow",
  "      name: '@deepseek-ai/dsh-tool-workflow'",
  "- id: mixed",
  "  name: cordis:group",
  "  group: true",
  "  isolate: { workflowEngine: true, compaction: true }",
  "  config:",
  "    - id: keep-me",
  "      name: '@deepseek-ai/dsh-tool-todo'",
  "    - id: tool-ralph",
  "      name: '@deepseek-ai/dsh-tool-ralph'",
  "      config:",
  "        maxRounds: 64",
  "- id: custom",
  "  name: custom-plugin",
  "",
].join("\n");

interface CompositionRow {
  id: string;
  name?: string;
  isolate?: Record<string, unknown>;
  config?: unknown;
}

test("只移除退役插件行、空群组与 workflowEngine，保留块标量和其它本地内容", () => {
  const first = removeRetiredPluginReferencesInText(legacyComposition);
  assert.equal(first.changed, true);
  assert.ok(!first.text.includes("@deepseek-ai/dsh-workflow-ptc"));
  assert.ok(!first.text.includes("@deepseek-ai/dsh-tool-workflow"));
  assert.ok(!first.text.includes("@deepseek-ai/dsh-tool-ralph"));

  const parsed = YAML.parse(first.text) as CompositionRow[];
  assert.deepEqual(parsed.map((row) => row.id), ["persona", "mixed", "custom"]);
  const persona = parsed.find((row) => row.id === "persona")!;
  assert.equal((persona.config as { prefix: string }).prefix, "workflowEngine: true");
  const mixed = parsed.find((row) => row.id === "mixed")!;
  assert.deepEqual(mixed.isolate, { compaction: true });
  const mixedPlugins = mixed.config as CompositionRow[];
  assert.deepEqual(mixedPlugins.map((row) => row.id), ["keep-me"]);
  assert.ok(first.text.startsWith("# 用户自定义注释保留"));

  const second = removeRetiredPluginReferencesInText(first.text);
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);

  const crlf = removeRetiredPluginReferencesInText(legacyComposition.replace(/\n/g, "\r\n"));
  assert.equal(crlf.changed, true);
  assert.equal(crlf.text, first.text.replace(/\n/g, "\r\n"), "迁移保留 CRLF 换行");
});

test("删除 isolate 行时保留行尾注释并保持 CRLF", () => {
  const input = [
    "- id: flow",
    "  name: cordis:group",
    "  group: true",
    "  isolate: { workflowEngine: true } # keep flow note",
    "  config:",
    "    - id: keep-flow",
    "      name: '@deepseek-ai/dsh-tool-todo'",
    "- id: block",
    "  name: cordis:group",
    "  group: true",
    "  isolate: # keep block note",
    "    workflowEngine: true",
    "  config:",
    "    - id: keep-block",
    "      name: '@deepseek-ai/dsh-tool-todo'",
    "",
  ].join("\r\n");
  const result = removeRetiredPluginReferencesInText(input);
  assert.equal(result.changed, true);
  assert.ok(result.text.includes("# keep flow note"));
  assert.ok(result.text.includes("# keep block note"));
  assert.ok(!result.text.includes("workflowEngine"));
  assert.ok(!/(^|[^\r])\n/.test(result.text), "无裸 LF");
  assert.ok(!/\r(?!\n)/.test(result.text), "无裸 CR");
  const parsed = YAML.parse(result.text) as CompositionRow[];
  assert.deepEqual(parsed.map((row) => row.id), ["flow", "block"]);
  assert.ok(parsed.every((row) => row.isolate === undefined));
});

test("升级时迁移用户改过的已安装组合，保留其它自定义内容且不碰未纳管目录", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "cohub-retired-preset-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const shipped = join(temp, "shipped");
  const userRoot = join(temp, ".agent-presets");
  cpSync(COHUB_PRESETS_DIR, shipped, { recursive: true });
  const presetId = "cohub-cordis";
  const installed = join(userRoot, presetId, COMPOSITION);

  assert.deepEqual(installShippedPresets(shipped, userRoot, "0.25.0").installed.includes(presetId), true);
  writeFileSync(installed, legacyComposition);

  const foreignDir = join(userRoot, "my-own");
  mkdirSync(foreignDir, { recursive: true });
  writeFileSync(join(foreignDir, COMPOSITION), legacyComposition);

  const upgraded = installShippedPresets(shipped, userRoot, "0.26.1");
  assert.ok(upgraded.skipped.includes(`${presetId}/${COMPOSITION}`));
  assert.deepEqual(upgraded.retiredReferencesRemoved, [presetId]);

  const migrated = readFileSync(installed, "utf8");
  assert.ok(!migrated.includes("@deepseek-ai/dsh-workflow-ptc"));
  assert.ok(!migrated.includes("@deepseek-ai/dsh-tool-workflow"));
  assert.ok(!migrated.includes("@deepseek-ai/dsh-tool-ralph"));
  const parsed = YAML.parse(migrated) as CompositionRow[];
  assert.deepEqual(parsed.map((row) => row.id), ["persona", "mixed", "custom"]);
  assert.equal((parsed.find((row) => row.id === "persona")!.config as { prefix: string }).prefix,
    "workflowEngine: true");
  assert.deepEqual(parsed.find((row) => row.id === "mixed")!.isolate, { compaction: true });
  assert.ok(migrated.startsWith("# 用户自定义注释保留"));
  assert.equal(readFileSync(join(foreignDir, COMPOSITION), "utf8"), legacyComposition);

  const again = installShippedPresets(shipped, userRoot, "0.26.1");
  assert.deepEqual(again.retiredReferencesRemoved, []);
  assert.equal(readFileSync(installed, "utf8"), migrated);
});
