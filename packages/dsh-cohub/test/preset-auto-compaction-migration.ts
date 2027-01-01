import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import {
  buildPresetPatchDeclarations,
  disableAutoCompactionInText,
  enableAutoCompactionInText,
  installShippedPresets,
  migrateProfilePatchAutoCompaction,
} from "../src/preset-install.ts";
import { COHUB_PRESETS_DIR } from "../src/preset-runtime.ts";

const presetId = "cohub-subagent-write";
const composition = "agent.cordis.yml";
const shippedComposition = readFileSync(join(COHUB_PRESETS_DIR, presetId, composition), "utf8");
// 旧安装有两种形态：0.13 之前没有 auto 键；0.30.3 及之前被就地写成 auto: false。
const legacyComposition = shippedComposition.replace(/^ +auto: true\r?\n/m, "");

test("无台账与已有同版本台账的旧目录都迁移，自定义内容和未认领目录保留", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "cohub-preset-upgrade-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const userRoot = join(temp, ".agent-presets");
  const installedDir = join(userRoot, presetId);
  const installed = join(installedDir, composition);
  cpSync(join(COHUB_PRESETS_DIR, presetId), installedDir, { recursive: true });
  const custom = "\n# 此处保留用户的阈值和自定义插件\n- id: custom\n  name: custom-plugin\n";
  writeFileSync(installed, legacyComposition.replace("thresholdRatio: 0.35", "thresholdRatio: 0.25") + custom);

  const ownDir = join(userRoot, "my-own");
  const collidingDir = join(userRoot, "cohub-subagent-readonly");
  const foreign = join(collidingDir, composition);
  mkdirSync(ownDir, { recursive: true });
  mkdirSync(collidingDir, { recursive: true });
  writeFileSync(join(ownDir, composition), shippedComposition);
  writeFileSync(foreign, shippedComposition);

  const version = "2.0.0";
  const first = installShippedPresets(COHUB_PRESETS_DIR, userRoot, version);
  const expected = legacyComposition
    .replace("thresholdRatio: 0.35", "thresholdRatio: 0.25")
    .replace(/^(      config:\r?\n)(        # 自动压缩已启用)/m, (_, header: string, comment: string) => {
      const eol = header.includes("\r\n") ? "\r\n" : "\n";
      return `${header}        auto: true${eol}${comment}`;
    }) + custom;
  assert.deepEqual(first.autoEnabled, [presetId]);
  assert.deepEqual(first.autoDisabled, [presetId], "旧字段名保留兼容（与 autoEnabled 同值）");
  assert.equal(readFileSync(installed, "utf8"), expected);
  assert.equal(readFileSync(foreign, "utf8"), shippedComposition);
  assert.equal(readFileSync(join(ownDir, composition), "utf8"), shippedComposition);

  // 本地已被写成 auto: false（带注释）→ 迁移重新打开并保留注释
  writeFileSync(installed, expected.replace(/^( +)auto: true$/m, "$1auto: false # 保留本地注释"));
  assert.deepEqual(installShippedPresets(COHUB_PRESETS_DIR, userRoot, version).autoEnabled, [presetId]);
  assert.equal(readFileSync(installed, "utf8"), expected.replace(/^( +)auto: true$/m, "$1auto: true # 保留本地注释"));
  assert.deepEqual(installShippedPresets(COHUB_PRESETS_DIR, userRoot, version).autoEnabled, []);
  assert.ok(installShippedPresets(COHUB_PRESETS_DIR, userRoot, "2.1.0").skipped.includes(`${presetId}/${composition}`));
  assert.ok(readFileSync(installed, "utf8").endsWith(custom));
});

test("迁移未自定义的目录时同步台账，后续版本仍可正常升级组合", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "cohub-preset-ledger-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const userRoot = join(temp, ".agent-presets");
  const shipped = join(temp, "shipped");
  const sourceDir = join(shipped, presetId);
  cpSync(join(COHUB_PRESETS_DIR, presetId), sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, composition), legacyComposition);
  assert.deepEqual(installShippedPresets(shipped, userRoot, "1.0.0").autoEnabled, [presetId]);
  const result = installShippedPresets(COHUB_PRESETS_DIR, userRoot, "2.0.0");
  assert.ok(result.updated.includes(presetId));
  assert.deepEqual(result.skipped, []);
  assert.equal(readFileSync(join(userRoot, presetId, composition), "utf8"), shippedComposition);
});

test("profile 只迁移 CoHub 声明，保留同一 insert 的其他行和混合换行", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "cohub-preset-profile-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const patchPath = join(temp, "cordis.patch.yml");
  const declarations = buildPresetPatchDeclarations(COHUB_PRESETS_DIR);
  const write = declarations.find(({ id }) => id === presetId)!.text;
  const cordis = declarations.find(({ id }) => id === "cohub-cordis")!.text;
  // 旧 profile：CoHub 随包声明被写成 auto: false（或整行没有 auto），可能带本地注释 / CRLF。
  const writeLegacy = write.replace(/^( +)auto: true$/m, "$1auto: false # 保留注释");
  const cordisLegacy = cordis.replace(/^ +auto: true\r?\n/m, "").replace(/\n/g, "\r\n");
  const foreign = writeLegacy.replaceAll(presetId, "my-own").split("\n").slice(1).join("\n");
  const wrongPlugin = writeLegacy.replace("@deepseek-ai/dsh-agent-preset", "my-own-plugin").split("\n").slice(1).join("\n");
  const unrelated = "- insert:\n    - id: compaction-basic\n      name: '@deepseek-ai/dsh-compaction-basic'\n      config: { auto: false }\n";
  const original = `# 本地组合\n${writeLegacy}\n${foreign}\n${wrongPlugin}\n${cordisLegacy}\r\n${unrelated}`;
  writeFileSync(patchPath, original);

  const result = migrateProfilePatchAutoCompaction(patchPath, COHUB_PRESETS_DIR);
  assert.deepEqual(result.changed, [presetId, "cohub-cordis"]);
  assert.equal(readFileSync(result.backup!, "utf8"), original);
  // 无 auto 行时插入到 `config:` 头之后（在注释之前），缩进与首个子项一致。
  const expectedCordis = cordisLegacy.replace(
    /(name: '@deepseek-ai\/dsh-compaction-basic'\r\n)( *)config:\r\n/,
    (_match: string, head: string, indent: string) => `${head}${indent}config:\r\n${indent}  auto: true\r\n`,
  );
  const expected = original
    .replace("auto: false # 保留注释", "auto: true # 保留注释")
    .replace(cordisLegacy, expectedCordis);
  assert.equal(readFileSync(patchPath, "utf8"), expected);
  assert.deepEqual(migrateProfilePatchAutoCompaction(patchPath, COHUB_PRESETS_DIR), { patchPath, changed: [] });
});

test("只写压缩引擎自身的 auto，保留嵌套字段、块标量和手动命令", () => {
  const rows = [
    "- id: persona",
    "  config:",
    "    prefix: |-",
    "      - id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "        config: { auto: true }",
    "- id: compaction",
    "  name: cordis:group",
    "  isolate: { compaction: true }",
    "  group: true",
    "  config:",
    "    - name: '@deepseek-ai/dsh-compaction-basic'",
    "      id: compaction-basic",
    "      config:",
    "        modelPolicies:",
    "          - auto: false",
    "    - id: command-compact",
    "      name: '@deepseek-ai/dsh-command-compact'",
    "",
  ].join("\n");
  assert.deepEqual(enableAutoCompactionInText(rows), {
    text: rows.replace("      config:\n        modelPolicies:", "      config:\n        auto: true\n        modelPolicies:"),
    changed: true,
  });
  const inline = rows.replace(/      config:\n {8}modelPolicies:\n {10}- auto: false/,
    `      config: {summarizationModel: "includes auto: false, text", auto: false, thresholdRatio: 0.5} # keep`);
  const expected = inline.replace(", auto: false, thresholdRatio", ", auto: true, thresholdRatio");
  assert.deepEqual(enableAutoCompactionInText(inline), { text: expected, changed: true });
  assert.deepEqual(enableAutoCompactionInText(expected), { text: expected, changed: false });

  const flowArray = rows.replace(/      config:\n {8}modelPolicies:\n {10}- auto: false/,
    `      config: { auto: false, modelPolicies: [] }`);
  assert.deepEqual(enableAutoCompactionInText(flowArray), {
    text: flowArray.replace("config: { auto: false, modelPolicies: [] }", "config: { auto: true, modelPolicies: [] }"),
    changed: true,
  });
  const nestedFlowArray = rows.replace(/      config:\n {8}modelPolicies:\n {10}- auto: false/,
    `      config: { auto: false, modelPolicies: [{ model: "x", auto: false }] }`);
  assert.deepEqual(enableAutoCompactionInText(nestedFlowArray), {
    text: nestedFlowArray.replace(
      `config: { auto: false, modelPolicies: [{ model: "x", auto: false }] }`,
      `config: { auto: true, modelPolicies: [{ model: "x", auto: false }] }`,
    ),
    changed: true,
  });
});

test("disableAutoCompactionInText 兼容导出仍写 auto: false（安装/迁移路径不再调用）", () => {
  const rows = [
    "- id: compaction",
    "  name: cordis:group",
    "  group: true",
    "  config:",
    "    - id: compaction-basic",
    "      name: '@deepseek-ai/dsh-compaction-basic'",
    "      config:",
    "        auto: true",
    "        thresholdRatio: 0.35",
    "",
  ].join("\n");
  const expected = rows.replace("auto: true", "auto: false");
  assert.deepEqual(disableAutoCompactionInText(rows), { text: expected, changed: true });
  assert.deepEqual(disableAutoCompactionInText(expected), { text: expected, changed: false });
});

test("message 块标量里的缩进 # 字面量保持语义，且迁移幂等", () => {
  const rows = [
    "- id: compaction",
    "  name: cordis:group",
    "  group: true",
    "  config:",
    "    - id: compaction-basic",
    "      name: '@deepseek-ai/dsh-compaction-basic'",
    "      config:",
    "        message: |",
    "          # 字面量里的井号不是注释",
    "          auto: true",
    "        thresholdRatio: 0.5",
    "",
  ].join("\n");
  const migrated = enableAutoCompactionInText(rows);
  assert.equal(migrated.changed, true);
  assert.equal(
    migrated.text,
    rows.replace(
      "      config:\n        message: |",
      "      config:\n        auto: true\n        message: |",
    ),
  );
  const before = YAML.parse(rows);
  const after = YAML.parse(migrated.text);
  assert.equal(after[0].config[0].config.message, "# 字面量里的井号不是注释\nauto: true\n");
  assert.equal(after[0].config[0].config.auto, true);
  delete after[0].config[0].config.auto;
  assert.deepEqual(after, before);
  assert.deepEqual(enableAutoCompactionInText(migrated.text), { text: migrated.text, changed: false });
});
