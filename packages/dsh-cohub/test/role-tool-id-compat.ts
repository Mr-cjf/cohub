// dsh-cohub/test/role-tool-id-compat.ts
// 用法：node test/role-tool-id-compat.ts（node >= 24 类型剥离）；由 scripts/test-all.mjs 自动发现。
// roleOverrides.tools 兼容旧配置中的插件 id，同时保持未知工具与显式低权限 fail-closed。
import {
  SHELL_TOOL,
  TIER_TOOLS,
  resolveRolePolicy,
  resolveSkillSnapshot,
} from "../src/roles.ts";
import { resolveSkillToolFilter } from "../src/delegate.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}

const fixerPluginIds = [
  "tool-fs",
  "tool-fs-search",
  "tool-web",
  "tool-bash",
  "tool-pwsh",
  "tool-skill",
  "tool-todo",
  "mcp-github",
];
const fixerOverride = [{ name: "co-fixer", tools: fixerPluginIds }];
const fixerPolicy = resolveRolePolicy("co-fixer", { roleOverrides: fixerOverride });
const fixerFilter = resolveSkillToolFilter("co-fixer", true, undefined, undefined, fixerOverride, fixerPolicy);

console.log("===== 插件 id 与旧工具名兼容 =====");
check("co-fixer 的原始插件 id 列表解析为 rw-shell", fixerPolicy.tier === "rw-shell");
check("原始工具 id 列表不被改写", JSON.stringify(fixerPolicy.tools) === JSON.stringify(fixerPluginIds));
check("rw-shell 实际过滤不拒绝 bash / edit / write",
  fixerFilter !== undefined
    && !fixerFilter.deny.includes("bash")
    && !fixerFilter.deny.includes("edit")
    && !fixerFilter.deny.includes("write"));

const legacyNames = resolveRolePolicy("co-fixer", {
  roleOverrides: [{ name: "co-fixer", tools: ["read", "write", "edit", "bash"] }],
});
check("旧格式全局工具名仍解析为 rw-shell", legacyNames.tier === "rw-shell");

const readOnlyIds = resolveRolePolicy("co-fixer", {
  roleOverrides: [{ name: "co-fixer", tools: ["tool-fs-search", "tool-web", "tool-skill", "mcp-github"] }],
});
check("仅搜索 / 网络 / skill / MCP 插件 id 收紧为 ro", readOnlyIds.tier === "ro" && readOnlyIds.readOnly);

const opaqueIds = resolveRolePolicy("co-fixer", {
  roleOverrides: [{ name: "co-fixer", tools: ["tool-future-unknown"] }],
});
check("未知插件 id 不推断读写能力", opaqueIds.tier === "ro" && opaqueIds.readOnly);

const lowTierSnapshot = resolveSkillSnapshot({
  roleOverrides: [{ name: "co-fixer", tier: "ro", tools: fixerPluginIds }],
});
const lowTierRole = lowTierSnapshot.resolve("co-fixer");
const lowTierPolicy = resolveRolePolicy("co-fixer", {
  roleOverrides: [{ name: "co-fixer", tier: "ro", tools: fixerPluginIds }],
});
check("显式 ro 档位不会被含写能力的插件 id 提升", lowTierPolicy.tier === "ro" && lowTierPolicy.readOnly);
check("窄权限裁剪仍拒绝当前平台 shell、不再裁 write / edit（子代理可写文件落盘）",
  TIER_TOOLS.ro.deny.includes(SHELL_TOOL)
  && !TIER_TOOLS.ro.deny.includes("write") && !TIER_TOOLS.ro.deny.includes("edit"));
check("快照保留原始 tools，后续解析使用相同来源",
  lowTierRole.ok && JSON.stringify(lowTierRole.role.tools) === JSON.stringify(fixerPluginIds));

console.log("");
console.log(`===== 汇总：PASS ${pass}，FAIL ${fail}（共 ${pass + fail} 个用例） =====`);
process.exit(fail === 0 ? 0 : 1);
