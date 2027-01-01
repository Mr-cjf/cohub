// dsh-cohub/test/compaction-defaults.ts —— 0.31.1 起的压缩默认语义回归（cohub 不写任何 compaction 配置）
//
// 覆盖：
//   ① 七个随包 preset：compaction-basic 无 config（无 auto / thresholdRatio），隔离组、
//      command-compact、tool-result-pruner 保留；YAML 文本残留旧配置即失败；
//   ② 团队注入组：compaction-basic 无 config，command-compact 与 tool-result-pruner
//      （8192/4096/1024）存在；options.compaction=false 省略、缺省注入；宿主门控判定保留；
//   ③ preset-install：不再导出 auto 迁移函数，安装原样复制（不改写 auto / thresholdRatio）。
//
// 用法：bun run build && node test/compaction-defaults.ts（node >= 24）
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as presetInstall from "../src/preset-install.ts";
import { COHUB_PRESETS_DIR, parseMiniYaml } from "../src/preset-runtime.ts";
import { buildTeamPresetDefs, hostHasCompactionService } from "../src/team-presets.ts";

const PRESET_IDS = [
  "co-orchestrator",
  "cohub-cordis",
  "cohub-subagent-readonly",
  "cohub-subagent-readonly-net",
  "cohub-subagent-write",
  "cohub-subagent-write-shell",
  "cohub-cordis-executor",
];

test("七个随包 preset：compaction-basic 不写 config（交 DSH 默认），隔离组 / command-compact / tool-result-pruner 保留", () => {
  for (const id of PRESET_IDS) {
    const text = readFileSync(join(COHUB_PRESETS_DIR, id, "agent.cordis.yml"), "utf8");
    const rows = parseMiniYaml(text) as any[];
    const group = rows.find((line: any) => line?.id === "compaction");
    assert.ok(group, id + " 缺 compaction 组");
    assert.equal(group.name, "cordis:group", id + " 的 compaction 组必须是 cordis:group");
    assert.equal(group.group, true, id + " 的 compaction 组必须 group: true");
    assert.equal(group.isolate?.compaction, true, id + " 必须保留 compaction 隔离域");
    assert.equal(group.isolate?.toolResultPruner, true, id + " 必须保留 toolResultPruner 隔离域");
    const children: any[] = Array.isArray(group.config) ? group.config : [];
    const basic = children.find((line: any) => line?.id === "compaction-basic");
    assert.ok(basic, id + " 缺 compaction-basic（压缩引擎必须保留）");
    assert.equal(basic.name, "@deepseek-ai/dsh-compaction-basic", id + " 的 compaction-basic name 不对");
    assert.equal("config" in basic, false, id + " 的 compaction-basic 不得写 config（cohub 不设置压缩参数）");
    assert.equal(basic.config, undefined, id + " 的 compaction-basic.config 必须为空");
    assert.equal(basic.auto, undefined, id + " 的 compaction-basic 不得写 auto");
    assert.equal(basic.thresholdRatio, undefined, id + " 的 compaction-basic 不得写 thresholdRatio");
    assert.ok(children.some((line: any) => line?.id === "command-compact" && line?.name === "@deepseek-ai/dsh-command-compact"),
      id + " 必须保留 command-compact");
    assert.ok(children.some((line: any) => line?.id === "tool-result-pruner"), id + " 必须保留 tool-result-pruner");
    assert.equal(/thresholdRatio/.test(text), false, id + " 的 YAML 文本不得含 thresholdRatio");
    assert.equal(/^\s*auto:/m.test(text), false, id + " 的 YAML 文本不得含 auto: 配置行");
  }
});

test("团队注入组：compaction-basic 无 config，command-compact 与 tool-result-pruner（8192/4096/1024）保留，门控逻辑保留", () => {
  const team = { id: "writing-user", name: "写作团队", members: ["co-orchestrator", "co-fixer", "co-editor"] };
  const defs = buildTeamPresetDefs({ teams: [team] }) as any[];
  const def = defs.find((item: any) => item.id === "cohub-team-writing-user");
  assert.ok(def, "缺团队预设定义");
  const group = def.plugins.find((line: any) => line.id === "compaction");
  assert.ok(group, "团队预设缺 compaction 组");
  assert.equal(group.name, "cordis:group");
  assert.equal(group.group, true);
  assert.deepEqual(group.isolate, { compaction: true, toolResultPruner: true });
  const children: any[] = group.config;
  const basic = children.find((line: any) => line.id === "compaction-basic");
  assert.ok(basic, "缺 compaction-basic");
  assert.equal(basic.name, "@deepseek-ai/dsh-compaction-basic");
  assert.equal("config" in basic, false, "团队注入的 compaction-basic 不得写 config");
  assert.equal(basic.config, undefined);
  const command = children.find((line: any) => line.id === "command-compact");
  assert.equal(command?.name, "@deepseek-ai/dsh-command-compact");
  const pruner = children.find((line: any) => line.id === "tool-result-pruner");
  assert.equal(pruner?.name, "@deepseek-ai/dsh-compaction-tool-result-pruner");
  assert.deepEqual(pruner?.config, { thresholdChars: 8192, headChars: 4096, tailChars: 1024 });
  const serialized = JSON.stringify(group);
  assert.equal(serialized.includes("thresholdRatio"), false, "团队注入组不得再写 thresholdRatio");
  assert.equal(serialized.includes("\"auto\""), false, "团队注入组不得再写 auto");

  // 门控：options.compaction === false 省略；缺省（未探测 / 离线组装）注入
  const without = buildTeamPresetDefs({ teams: [team] }, undefined, { compaction: false })
    .find((item: any) => item.id === "cohub-team-writing-user") as any;
  assert.equal(without.plugins.some((line: any) => line.id === "compaction"), false,
    "options.compaction=false 必须省略 compaction 组");
  assert.equal(JSON.stringify(without.plugins).includes("compaction-basic"), false, "子行也必须一并消失");
  const byDefault = buildTeamPresetDefs({ teams: [team] })
    .find((item: any) => item.id === "cohub-team-writing-user") as any;
  assert.ok(byDefault.plugins.some((line: any) => line.id === "compaction"), "options.compaction 缺省必须保留注入组");

  // 宿主门控判定（方向不变）：有 compaction 服务 → true（不注入）；没有 → false（注入）
  assert.equal(hostHasCompactionService({ reflect: { get: (name: string) => (name === "compaction" ? {} : undefined) } }), true);
  assert.equal(hostHasCompactionService({ reflect: { get: () => undefined } }), false);
  assert.equal(hostHasCompactionService({ compaction: {} }), true);
  assert.equal(hostHasCompactionService({}), false);
});

test("preset-install：不再导出自动压缩迁移函数，安装原样复制不改写 compaction 配置", (t) => {
  const removed = [
    "enableAutoCompactionInText",
    "disableAutoCompactionInText",
    "migrateProfilePatchAutoCompaction",
    "migrateInstalledPresetAutoCompaction",
  ];
  for (const name of removed) {
    assert.equal((presetInstall as any)[name], undefined, "preset-install 不得再导出 " + name);
  }
  // 声明文本（profile patch 用）来自 preset YAML：同样不得夹带旧的 auto / thresholdRatio
  for (const declaration of presetInstall.buildPresetPatchDeclarations(COHUB_PRESETS_DIR)) {
    assert.equal(/thresholdRatio/.test(declaration.text), false, declaration.id + " 的声明文本不得含 thresholdRatio");
    assert.equal(/^\s*auto:/m.test(declaration.text), false, declaration.id + " 的声明文本不得含 auto: 配置行");
  }

  const temp = mkdtempSync(join(tmpdir(), "cohub-compaction-defaults-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const shipped = join(temp, "shipped");
  const userRoot = join(temp, "user", ".agent-presets");
  const presetId = "cohub-subagent-write";
  const composition = [
    "- id: compaction",
    "  name: cordis:group",
    "  group: true",
    "  config:",
    "    - id: compaction-basic",
    "      name: '@deepseek-ai/dsh-compaction-basic'",
    "      config:",
    "        auto: false",
    "        thresholdRatio: 0.5",
    "",
    "    - id: command-compact",
    "      name: '@deepseek-ai/dsh-command-compact'",
    "",
  ].join("\n");
  mkdirSync(join(shipped, presetId), { recursive: true });
  writeFileSync(join(shipped, presetId, "agent.cordis.yml"), composition, "utf8");

  const result: any = presetInstall.installShippedPresets(shipped, userRoot, "1.0.0");
  assert.equal(result.installed.includes(presetId), true);
  assert.equal("autoEnabled" in result, false, "安装结果不得再有 autoEnabled 字段");
  assert.equal("autoDisabled" in result, false, "安装结果不得再有 autoDisabled 字段");
  assert.equal(readFileSync(join(userRoot, presetId, "agent.cordis.yml"), "utf8"), composition,
    "安装必须原样复制：不得把 auto: false 改成 true，也不得改写 thresholdRatio");
});
