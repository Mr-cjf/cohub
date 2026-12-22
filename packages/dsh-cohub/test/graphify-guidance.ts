// Graphify 子代理提示（接线层）的行为测试：
//   ① 6 个适用角色在 enabled 时各收到**恰好一段**短提示；其余角色 / 关闭时**零字符**；
//   ② 只读角色不指示 refresh、写类角色不要求每次刷新且强调同仓共享一份图；
//   ③ 单发（delegate.ts）与批发（delegate_batch.ts 两处调用）都经 buildDelegatePrompt 同一路径，
//      不存在第二份模板（源码契约断言）；
//   ④ Graphify 缺失/过期时明确 grep/read 回退；未注册开关来源（默认关闭）时提示为空；
//   ⑤ 关闭时 buildDelegatePrompt 输出与接入前的旧拼接**逐字节**一致。
// 全部纯内存：不 spawn graphify、不建图、不读写真实索引。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { COHUB_SKILLS } from "../src/skills.ts";
import { buildDelegatePrompt } from "../src/delegate.ts";
import {
  GRAPHIFY_GUIDANCE_MARK,
  GRAPHIFY_GUIDANCE_ROLES,
  buildGraphifyGuidanceBlock,
  getGraphifyGuidance,
  isGraphifyGuidanceEnabled,
  resetGraphifyGuidanceEnabledSource,
  setGraphifyGuidanceEnabledSource,
} from "../src/graphify-guidance.ts";

let failures = 0;
function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => { console.log("ok   " + name); })
    .catch((error) => { failures += 1; console.error("FAIL " + name + "\n" + (error?.stack ?? error)); });
}

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
const SKILLS = new Map(COHUB_SKILLS.map((s) => [s.name, s]));
function skillOf(name: string) {
  const skill = SKILLS.get(name);
  assert.ok(skill !== undefined, "缺少内置技能 " + name);
  return skill;
}

/** 不在优先列表里的角色（含主调度 / 队长 / rule-* / 纯外部研究 / 观察 / 其它写类）。 */
const NON_GUIDED = [
  "co-orchestrator",
  "co-team-lead",
  "co-team-member",
  "co-rule-user",
  "co-rule-project",
  "co-rule-app",
  "co-librarian",
  "co-observer",
  "co-writer",
  "co-editor",
  "co-council",
  "co-outliner",
  "not-a-role",
  "",
];

const WRITE_ROLES = ["co-fixer", "co-designer", "co-cordis"];
const READONLY_ROLES = ["co-explorer", "co-oracle", "co-planner"];

await test("角色清单恰好 6 个优先用户（含 co-planner）", () => {
  assert.equal(GRAPHIFY_GUIDANCE_ROLES.length, 6);
  for (const name of ["co-explorer", "co-fixer", "co-oracle", "co-designer", "co-cordis", "co-planner"]) {
    assert.ok(GRAPHIFY_GUIDANCE_ROLES.includes(name), "缺少角色 " + name);
  }
});

await test("enabled 时 6 个角色各拿到非空短提示（前缀唯一）", () => {
  for (const name of GRAPHIFY_GUIDANCE_ROLES) {
    const text = getGraphifyGuidance(name, { enabled: true });
    assert.ok(text.length > 0, name + " 应拿到提示");
    assert.equal(text.startsWith(GRAPHIFY_GUIDANCE_MARK), true, name + " 前缀不对");
    assert.equal(count(text, GRAPHIFY_GUIDANCE_MARK), 1, name + " 提示内不应重复标记");
  }
});

await test("其它角色 / 关闭 / 空角色名一律零提示", () => {
  for (const name of NON_GUIDED) {
    assert.equal(getGraphifyGuidance(name, { enabled: true }), "", name + " enabled 时也不应注入");
  }
  for (const name of GRAPHIFY_GUIDANCE_ROLES) {
    assert.equal(getGraphifyGuidance(name, { enabled: false }), "", name + " 关闭时必须为空");
    assert.equal(getGraphifyGuidance(name), "", name + " 缺省（未给 enabled）必须为空");
  }
});

await test("只读角色不指示手动 refresh，但明确 query 仍可用、可触发已授权初始化", () => {
  for (const name of READONLY_ROLES) {
    const text = getGraphifyGuidance(name, { enabled: true });
    assert.equal(text.includes("cohub_graph_refresh"), false, name + " 不应出现 refresh 工具名");
    assert.equal(text.includes("不手动 refresh"), true, name + " 应明确不手动 refresh");
    assert.equal(text.includes("query 仍可用"), true, name + " 应说明 query 仍可用");
    assert.equal(text.includes("可触发已授权"), true, name + " 应说明可触发已授权初始化");
    assert.equal(text.includes("grep/read 回退"), true, name + " 应明确 grep/read 回退");
  }
});

await test("写类角色：仅源码确实变化时显式 refresh，不每次查询刷新、不各建一份图", () => {
  for (const name of WRITE_ROLES) {
    const text = getGraphifyGuidance(name, { enabled: true });
    assert.equal(text.includes("cohub_graph_refresh"), true, name + " 应给出 refresh 工具名");
    assert.equal(text.includes("仅源码确实变化"), true, name + " 应限定刷新时机");
    assert.equal(text.includes("不每次查询刷新"), true, name + " 应禁止每次先刷新");
    assert.equal(text.includes("缺图由插件自动初建"), true, name + " 应说明缺图自动初建");
    assert.equal(text.includes("同 workspace 共享并等待"), true, name + " 应禁止每代理重复建图");
    assert.equal(text.includes("只读角色"), false, name + " 写类不应说「只读角色」");
  }
});

await test("提示长度受控：写类与只读都落在 180–260 字口径", () => {
  const write = getGraphifyGuidance("co-fixer", { enabled: true });
  const readonly = getGraphifyGuidance("co-explorer", { enabled: true });
  assert.ok(write.length >= 180 && write.length <= 260, "写类提示长度越界：" + write.length);
  assert.ok(readonly.length >= 180 && readonly.length <= 260, "只读提示长度越界：" + readonly.length);
});

// 遗留修复（delegate-2bc18b9e36414d0e）：权限口径必须用**委派实际最终档位**
// （ResolvedRole.tier，已合并 customRoles / roleOverrides），不能按角色名硬猜——
// 否则把 co-fixer 覆盖成 ro 后仍会提示 refresh，提示与真实权限不一致。
await test("覆盖表按最终档位出提示：写类改只读 → 无 refresh；只读改写类 → 有 refresh", () => {
  const writeToRead = getGraphifyGuidance("co-fixer", {
    enabled: true,
    roleOverrides: [{ name: "co-fixer", tier: "ro" }],
  });
  assert.equal(writeToRead.includes("cohub_graph_refresh"), false, "co-fixer 覆盖成 ro 后不应提示 refresh");
  assert.equal(writeToRead.includes("不手动 refresh"), true, "应给只读口径");
  const readToWrite = getGraphifyGuidance("co-explorer", {
    enabled: true,
    roleOverrides: [{ name: "co-explorer", tier: "rw-shell" }],
  });
  assert.equal(readToWrite.includes("cohub_graph_refresh"), true, "co-explorer 覆盖成 rw-shell 后应提示 refresh");
  const customRole = getGraphifyGuidance("co-fixer", {
    enabled: true,
    customRoles: [{ name: "co-fixer", tier: "ro-net" }],
  });
  assert.equal(customRole.includes("cohub_graph_refresh"), false, "customRoles 覆盖同样生效（优先于 roleOverrides）");
  // delegate / delegate_batch 透传的正是这个显式最终档位：它优先于覆盖表
  const explicit = getGraphifyGuidance("co-fixer", {
    enabled: true,
    tier: "ro",
    roleOverrides: [{ name: "co-fixer", tier: "rw" }],
  });
  assert.equal(explicit.includes("cohub_graph_refresh"), false, "显式最终档位应优先于覆盖表");
  assert.equal(getGraphifyGuidance("co-fixer", { enabled: true, tier: null }), "", "未知档位宁可不提示");
});

await test("单发路径：buildDelegatePrompt 恰好注入一次，且位于任务分隔之前", () => {
  setGraphifyGuidanceEnabledSource(() => true);
  try {
    for (const name of ["co-explorer", "co-fixer"]) {
      const prompt = buildDelegatePrompt({
        skill: skillOf(name),
        contractText: "",
        userPrompt: "把 A 改成 B",
      });
      assert.equal(count(prompt, GRAPHIFY_GUIDANCE_MARK), 1, name + " 提示应恰好一次");
      const at = prompt.indexOf(GRAPHIFY_GUIDANCE_MARK);
      const divider = prompt.indexOf("--- 你的具体任务 ---");
      assert.ok(at > 0 && divider > at, name + " 提示应在任务分隔之前");
      assert.equal(prompt.endsWith("把 A 改成 B"), true, name + " 任务正文不应被改写");
    }
  } finally {
    resetGraphifyGuidanceEnabledSource();
  }
});

await test("不适用角色在 buildDelegatePrompt 里零注入（批发同路径不串角色）", () => {
  setGraphifyGuidanceEnabledSource(() => true);
  try {
    for (const name of ["co-orchestrator", "co-librarian", "co-writer"]) {
      const prompt = buildDelegatePrompt({
        skill: skillOf(name),
        contractText: "",
        userPrompt: "任务",
      });
      assert.equal(prompt.includes(GRAPHIFY_GUIDANCE_MARK), false, name + " 不应被注入");
    }
  } finally {
    resetGraphifyGuidanceEnabledSource();
  }
});

await test("关闭时拼接与旧实现逐字节一致（零行为变化）", () => {
  for (const name of GRAPHIFY_GUIDANCE_ROLES) {
    const skill = skillOf(name);
    const actual = buildDelegatePrompt({ skill, contractText: "", userPrompt: "任务正文" });
    const legacy = (skill.brief || skill.content) + "" + "\n\n--- 你的具体任务 ---\n\n" + "任务正文";
    assert.equal(actual, legacy, name + " 关闭时输出应逐字节相同");
  }
});

await test("批发路径复用同一拼接点（无双份模板 / 不重复注入）", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const batchSource = readFileSync(resolvePath(here, "..", "src", "delegate_batch.ts"), "utf8");
  assert.equal(batchSource.includes("buildDelegatePrompt("), true, "批发应调用 buildDelegatePrompt");
  assert.equal(batchSource.includes(GRAPHIFY_GUIDANCE_MARK), false, "批发不应内嵌第二份模板");
  const delegateSource = readFileSync(resolvePath(here, "..", "src", "delegate.ts"), "utf8");
  assert.equal(count(delegateSource, "buildGraphifyGuidanceBlock("), 1, "拼接点应只有一处");
});

await test("开关来源：未注册 / 抛错 → 关闭；注册 true → 注入；reset 后回到关闭", () => {
  resetGraphifyGuidanceEnabledSource();
  assert.equal(isGraphifyGuidanceEnabled(), false);
  assert.equal(buildGraphifyGuidanceBlock("co-fixer"), "", "未注册时必须为空");
  setGraphifyGuidanceEnabledSource(() => { throw new Error("boom"); });
  assert.equal(isGraphifyGuidanceEnabled(), false, "getter 抛错应 fail-closed");
  assert.equal(buildGraphifyGuidanceBlock("co-fixer"), "", "抛错时必须为空");
  setGraphifyGuidanceEnabledSource(() => true);
  assert.equal(isGraphifyGuidanceEnabled(), true);
  const block = buildGraphifyGuidanceBlock("co-fixer");
  assert.equal(block.startsWith("\n\n" + GRAPHIFY_GUIDANCE_MARK), true, "块应以前导空行 + 标记开头");
  resetGraphifyGuidanceEnabledSource();
  assert.equal(buildGraphifyGuidanceBlock("co-fixer"), "");
});

await test("显式 enabled 参数优先于进程内开关", () => {
  setGraphifyGuidanceEnabledSource(() => true);
  try {
    assert.equal(buildGraphifyGuidanceBlock("co-fixer", { enabled: false }), "");
  } finally {
    resetGraphifyGuidanceEnabledSource();
  }
});

if (failures > 0) {
  console.error("\n" + failures + " 个用例失败");
  process.exitCode = 1;
} else {
  console.log("\n全部通过：" + "graphify-guidance");
}
