/**
 * 构建辅助脚本：生成「角色目录」静态数据（内置提示词 + 完整正文 + 绑定工具）。
 *
 * 数据来源（全部构建期可读，运行期零 IO）：
 *   1. src/skills.ts 的 COHUB_SKILLS：name / description / **brief** / **content 全文**
 *      （brief 用于卡片摘要与委派注入，content 用于详情面板的「完整正文」折叠区）；
 *   2. src/roles.ts：BUILTIN_ROLE_TIERS（角色→档位）、TIER_TO_PRESET（档位→preset）、
 *      TIER_TOOLS（派发层 deny 表）、ALL_TIERS；
 *   3. presets/<preset>/agent.cordis.yml：真实挂载的 `- id: / name: '@deepseek-ai/dsh-tool-*'`
 *      行 + config 开关（write / edit / fetch）+ `disabled: !!js ...` 平台门控；
 *   4. src/builtin-teams.ts 的 BUILTIN_TEAMS：内置团队（客户端「团队」区块只读展示 + 复制模板）。
 *
 * 产物（**只有一份**数据落盘，真实数据不进源码）：
 *   · src/client/role-catalog.data.js —— 纯 ESM（无 import / 无 Node API），`export const ROLE_CATALOG = {...}`；
 *   · src/client/index.js —— 只保留 `// BEGIN/END ROLE_CATALOG` 之间的空结构占位，本脚本只读校验、不改写；
 *   · lib/client.js —— 由 scripts/build-client.js 把 data 文件拼进标记块后产出。
 *
 * 幂等：generatedAt 只在结构真的变化时才更新；结构不变则整份文件不重写（build 不抖动）。
 *
 * 用法：bun run scripts/generate-role-catalog.ts
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { COHUB_SKILLS } from "../src/skills.ts";
import {
  ALL_TIERS,
  BUILTIN_ROLE_KINDS,
  BUILTIN_ROLE_TIERS,
  SHELL_TOOL,
  TIER_TOOLS,
  TIER_TO_PRESET,
} from "../src/roles.ts";
import { BUILTIN_TEAMS } from "../src/builtin-teams.ts";
import type { RoleKind, Tier } from "../src/roles.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRESETS_DIR = path.join(ROOT, "presets");
const DATA_OUT = path.join(ROOT, "src", "client", "role-catalog.data.js");
const CLIENT_IN = path.join(ROOT, "src", "client", "index.js");

/** 标记块整行匹配（BEGIN 行允许后缀说明，END 行允许尾随空白；与 build-client.js 同口径） */
const BEGIN_MARK = /^[ \t]*\/\/ BEGIN ROLE_CATALOG.*$/m;
const END_MARK = /^[ \t]*\/\/ END ROLE_CATALOG[ \t]*$/m;
const STAMP_SENTINEL = "__GENERATED_AT_SENTINEL__";

/** 生成物体积上限（含 content 全文后约 110–140KB，留一倍余量） */
const MAX_DATA_BYTES = 200_000;
/** 单个角色正文的最小长度：低于它就说明没取到全文（只拿到 brief） */
const MIN_CONTENT_CHARS = 200;

/** 工具中文名映射表；未知插件回落插件短名（见 {@link labelFor}） */
const LABEL_BY_PLUGIN: Readonly<Record<string, string>> = {
  "dsh-tool-fs": "文件读写",
  "dsh-tool-fs-search": "文件搜索",
  "dsh-tool-web": "联网抓取",
  "dsh-tool-bash": "Shell",
  "dsh-tool-pwsh": "Shell",
  "dsh-tool-skill": "技能",
  "dsh-tool-todo": "待办",
  "dsh-tool-jobs": "后台任务",
  "dsh-tool-goal": "目标",
  "dsh-tool-ask-user": "追问用户",
  "dsh-tool-delegation": "委派",
  "mcp-github": "GitHub",
};

/** 映射表顺序即展示优先序；未知插件排在已知之后、保持 yml 出现顺序 */
const LABEL_ORDER: readonly string[] = Object.keys(LABEL_BY_PLUGIN);

/** 参与 note 的 config 开关白名单（其余开关如 sampleOverCapGlobResults 不进 note，避免噪音） */
const SWITCH_KEYS: readonly string[] = ["write", "edit", "read", "readImage", "fetch"];

/** 一个工具项 */
interface ToolItem {
  plugin: string;
  label: string;
  note: string;
}

/** 一个档位 */
interface TierEntry {
  preset: string;
  tools: ToolItem[];
  /** 派发层 deny 表（平台相关的 shell 工具名归一化成 "shell"，保证生成物跨平台一致） */
  deny: string[];
}

/** 内置团队（客户端展示用；结构与 BuiltinTeam 一致，builtin 恒为 true） */
interface BuiltinTeamEntry {
  id: string;
  name: string;
  description: string;
  members: string[];
  lead: string;
  /** 预设 id 覆盖（与 src/builtin-teams.ts 同源；缺省按 cohub-team-<id> 推导） */
  presetId?: string;
  builtin: true;
}

/** 角色目录整体 */
interface RoleCatalog {
  generatedAt: string;
  tiers: Record<string, TierEntry>;
  roles: Record<
    string,
    { tier: Tier | null; kind: RoleKind; description: string; brief: string; content: string }
  >;
  builtinTeams: BuiltinTeamEntry[];
}

/** 内置团队条数下限（两套：dev / writing；客户端「团队」区块先渲染它们） */
const MIN_BUILTIN_TEAMS = 2;

/** 去掉 `@deepseek-ai/` 前缀，得到插件短名（dsh-tool-fs / mcp-github …） */
function shortName(raw: string): string {
  return raw.trim().replace(/^@deepseek-ai\//, "");
}

/** 是否是会注册模型可见工具的插件行（persona / compaction / skill-filesystem 等不算） */
function isToolPlugin(plugin: string): boolean {
  return plugin.startsWith("dsh-tool-") || plugin.startsWith("mcp-") || plugin === "dsh-cohub/co-cordis-plugin";
}

/** 插件 → 中文名；未知回落短名 */
function labelFor(plugin: string): string {
  return LABEL_BY_PLUGIN[plugin] ?? plugin;
}

/** disabled: !!js 表达式 → 中文门控文案 */
function gateText(expr: string): string {
  const code = expr.trim();
  if (/process\.platform\s*!==\s*['"]win32['"]/.test(code)) return "仅 Windows";
  if (/process\.platform\s*===\s*['"]win32['"]/.test(code)) return "仅非 Windows";
  return "平台门控";
}

/**
 * 解析一个 preset 的 agent.cordis.yml。
 *
 * 只做「顶层 `- id:` 分段 + 段内 name/disabled/config 拾取」，不是通用 YAML 解析器：
 * preset 里需要的信息只有这三类，为 300 行写 YAML 依赖不值得。
 */
function parsePreset(presetFile: string): ToolItem[] {
  if (!fs.existsSync(presetFile)) {
    throw new Error(`❌ 缺少 preset 文件：${presetFile}`);
  }
  const lines = fs.readFileSync(presetFile, "utf-8").split(/\r?\n/);

  // 顶层分段：`- id:` 缩进为 0 的行开始新段
  const sections: string[][] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (/^- id:\s*\S+/.test(line)) {
      current = [line];
      sections.push(current);
    } else if (current !== null) {
      current.push(line);
    }
  }

  const tools: ToolItem[] = [];
  const seen = new Set<string>();

  for (const section of sections) {
    const names: string[] = [];
    const gates: string[] = [];
    const switches: Record<string, string> = {};

    for (const line of section) {
      const nameMatch = /^\s+name:\s*'([^']+)'\s*$/.exec(line) ?? /^\s+name:\s*([^\s'#]+)\s*$/.exec(line);
      if (nameMatch !== null) {
        const plugin = shortName(nameMatch[1]!);
        if (isToolPlugin(plugin) && !names.includes(plugin)) names.push(plugin);
        continue;
      }
      const gateMatch = /^\s+disabled:\s*!!js\s+(.+)$/.exec(line);
      if (gateMatch !== null) {
        gates.push(gateText(gateMatch[1]!));
        continue;
      }
      const switchMatch = /^\s+([A-Za-z][A-Za-z0-9]*):\s*(true|false)\s*$/.exec(line);
      if (switchMatch !== null && SWITCH_KEYS.includes(switchMatch[1]!)) {
        switches[switchMatch[1]!] = switchMatch[2]!;
      }
    }

    // 段内恰好一个工具时，段内的开关 / 门控归属它；多工具（group 段）不猜归属
    const owner = names.length === 1 ? names[0]! : null;
    for (const plugin of names) {
      if (seen.has(plugin)) continue;
      seen.add(plugin);
      tools.push({
        plugin,
        label: labelFor(plugin),
        note: owner === null ? "" : noteFor(plugin, switches, gates),
      });
    }
  }

  // 排序：映射表顺序优先，未知插件按 yml 出现顺序排在后面
  const rank = (tool: ToolItem): number => {
    const at = LABEL_ORDER.indexOf(tool.plugin);
    return at >= 0 ? at : LABEL_ORDER.length + tools.findIndex((t) => t.plugin === tool.plugin);
  };
  return tools.sort((a, b) => rank(a) - rank(b));
}

/** 由 config 开关 + 平台门控拼出 note（空串表示无特别开关） */
function noteFor(plugin: string, switches: Record<string, string>, gates: readonly string[]): string {
  const bits: string[] = [];
  const isFs = plugin === "dsh-tool-fs";
  const isWeb = plugin === "dsh-tool-web";

  if (isFs) {
    // 0.31.0 起 ro / ro-net 档也开了 write / edit（子代理可写文件落盘），note 会显示「可写」；
    // 仍保留「只读」分支，以便将来出现真正关写的 preset 时能如实标注。
    if (switches.write === "false" && switches.edit === "false") bits.push("只读");
    else if (switches.write === "true" || switches.edit === "true") bits.push("可写");
  }
  if (isWeb) {
    if (switches.fetch === "false") bits.push("不联网");
    else if (switches.fetch === "true") bits.push("可联网");
  }
  for (const key of SWITCH_KEYS) {
    const value = switches[key];
    if (value === undefined) continue;
    if (isFs && (key === "write" || key === "edit")) continue;
    if (isWeb && key === "fetch") continue;
    bits.push(`${key}: ${value}`);
  }
  for (const gate of gates) {
    if (!bits.includes(gate)) bits.push(gate);
  }
  return bits.join("、");
}

/** 构造完整目录数据 */
function buildCatalog(generatedAt: string): RoleCatalog {
  const tiers: Record<string, TierEntry> = {};
  for (const tier of ALL_TIERS) {
    const preset = TIER_TO_PRESET[tier];
    const deny = TIER_TOOLS[tier].deny.map((name) => (name === SHELL_TOOL || name === "bash" || name === "pwsh" ? "shell" : name));
    tiers[tier] = {
      preset,
      tools: parsePreset(path.join(PRESETS_DIR, preset, "agent.cordis.yml")),
      deny,
    };
  }

  const roles: RoleCatalog["roles"] = {};
  for (const skill of COHUB_SKILLS) {
    roles[skill.name] = {
      tier: BUILTIN_ROLE_TIERS[skill.name] ?? null,
      // 角色类型（队长 / 队员）：客户端据此只把 lead 型角色列进「队长」下拉、并给卡片打类型徽标。
      // 未知回落 member，与运行时 resolveRoleKind 的兜底逐字一致。
      kind: BUILTIN_ROLE_KINDS[skill.name] ?? "member",
      description: skill.description,
      brief: skill.brief,
      content: skill.content,
    };
  }

  const builtinTeams: BuiltinTeamEntry[] = BUILTIN_TEAMS.map((team) => ({
    id: team.id,
    name: team.name,
    description: team.description,
    members: team.members.slice(),
    lead: team.lead,
    // 显式 presetId 必须带给客户端：UI 展示要和服务端注册的 id 同口径（dev 覆盖成 co-orchestrator）
    ...(team.presetId ? { presetId: team.presetId } : {}),
    builtin: true as const,
  }));

  return { generatedAt, tiers, roles, builtinTeams };
}

const HEADER_DATA = [
  "// 自动生成，请勿手动编辑。源：scripts/generate-role-catalog.ts",
  "// 数据来源：src/skills.ts（name/description/brief/content）、src/roles.ts（档位映射与 deny 表）、",
  "//          presets/<preset>/agent.cordis.yml（真实挂载的插件行 + config 开关 + 平台门控）、",
  "//          src/builtin-teams.ts（内置团队：只读展示 + 复制模板）",
  "// 浏览器消费：纯 ESM，无 import、无 Node API；由 scripts/build-client.js 拼进 lib/client.js。",
].join("\n");

/** JSON 文本 → 可直接内嵌进 JS 源码的文本（U+2028/U+2029 在旧解析器里会断行） */
function toJsJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function renderDataFile(catalog: RoleCatalog): string {
  return `${HEADER_DATA}\nexport const ROLE_CATALOG = ${toJsJson(catalog)};\n`;
}

/** 已存在产物里的 generatedAt（用于幂等：结构未变时保留旧时间戳） */
function readExistingStamp(file: string): string | null {
  if (!fs.existsSync(file)) return null;
  const match = /"generatedAt":\s*"([^"]*)"/.exec(fs.readFileSync(file, "utf-8"));
  return match === null ? null : match[1]!;
}

/** 把文本里的 generatedAt 值抹成哨兵，用于「结构是否变化」的比较 */
function normalizeStamp(text: string): string {
  return text.replace(/"generatedAt":\s*"[^"]*"/, `"generatedAt": "${STAMP_SENTINEL}"`);
}

function writeDataFile(catalog: RoleCatalog): { text: string; bytes: number; changed: boolean } {
  const text = renderDataFile(catalog);
  const previous = fs.existsSync(DATA_OUT) ? fs.readFileSync(DATA_OUT, "utf-8") : null;
  if (previous === text) return { text, bytes: Buffer.byteLength(text, "utf-8"), changed: false };
  fs.writeFileSync(DATA_OUT, text, "utf-8");
  return { text, bytes: Buffer.byteLength(text, "utf-8"), changed: true };
}

/** index.js 必须留着空结构占位块（本脚本不改写它，只保证 build-client.js 有处可拼） */
function assertPlaceholder(): void {
  if (!fs.existsSync(CLIENT_IN)) throw new Error(`❌ 缺少客户端源文件：${CLIENT_IN}`);
  const source = fs.readFileSync(CLIENT_IN, "utf-8");
  const beginAt = BEGIN_MARK.exec(source);
  const endAt = END_MARK.exec(source);
  if (beginAt === null || endAt === null || endAt.index < beginAt.index) {
    throw new Error(`❌ ${CLIENT_IN} 缺少 BEGIN/END ROLE_CATALOG 标记块（build-client.js 依赖它拼接）`);
  }
}

// ── 主流程 ─────────────────────────────────────────────────────────────────

function main(): void {
  const previousStamp = readExistingStamp(DATA_OUT);
  const probe = renderDataFile(buildCatalog(STAMP_SENTINEL));
  const stable = previousStamp !== null && normalizeStamp(
    fs.existsSync(DATA_OUT) ? fs.readFileSync(DATA_OUT, "utf-8") : "",
  ) === normalizeStamp(probe);
  const stamp = stable ? previousStamp : new Date().toISOString();
  const catalog = buildCatalog(stamp);

  // ── 自验（数据形状不成立就让构建失败，不产出坏目录）──────────────────────
  const roleNames = Object.keys(catalog.roles);
  const tierNames = Object.keys(catalog.tiers);
  if (roleNames.length !== COHUB_SKILLS.length || roleNames.length < 16) {
    throw new Error(`❌ 角色数不符：${roleNames.length}（COHUB_SKILLS ${COHUB_SKILLS.length}）`);
  }
  if (tierNames.length !== 5) throw new Error(`❌ 档位数不符：${tierNames.length}（应为 5）`);
  for (const [tier, entry] of Object.entries(catalog.tiers)) {
    if (entry.preset.length === 0) throw new Error(`❌ 档位 ${tier} 缺 preset`);
    if (entry.tools.length < 3) throw new Error(`❌ 档位 ${tier} 工具项不足 3（当前 ${entry.tools.length}）`);
  }
  // ro / ro-net 档（历史名）自 0.31.0 起子代理可写文件落盘：不再要求「只读」标注，改为必须标「可写」；
  // 硬边界只剩「不含 Shell」。
  const roTools = catalog.tiers["ro"]!.tools;
  if (roTools.some((tool) => tool.label === "Shell")) throw new Error("❌ ro 档不应含 Shell");
  if (roTools.some((tool) => tool.note.includes("只读"))) {
    throw new Error("❌ ro 档不应标「只读」（子代理可写文件落盘）");
  }
  if (!roTools.some((tool) => tool.note.includes("可写"))) throw new Error("❌ ro 档缺少「可写」标注");
  const roNetTools = catalog.tiers["ro-net"]!.tools;
  if (roNetTools.some((tool) => tool.label === "Shell")) throw new Error("❌ ro-net 档不应含 Shell");
  const writeTools = catalog.tiers["rw"]!.tools;
  if (!writeTools.some((tool) => tool.label === "Shell")) throw new Error("❌ rw 档应含 Shell");

  // 内置团队自验：两套随包发布的团队必须齐、成员不能空（客户端「团队」区块直接渲染它们）。
  if (catalog.builtinTeams.length !== MIN_BUILTIN_TEAMS) {
    throw new Error(`❌ 内置团队数不符：${catalog.builtinTeams.length}（应为 ${MIN_BUILTIN_TEAMS}）`);
  }
  const teamIds = new Set<string>();
  for (const team of catalog.builtinTeams) {
    if (team.id.trim() === "") throw new Error("❌ 内置团队缺 id");
    if (teamIds.has(team.id)) throw new Error(`❌ 内置团队 id 重复：${team.id}`);
    teamIds.add(team.id);
    if (team.name.trim() === "") throw new Error(`❌ 内置团队 ${team.id} 缺名称`);
    if (team.members.length === 0) throw new Error(`❌ 内置团队 ${team.id} 成员为空`);
    if (team.members.some((name) => typeof name !== "string" || name.trim() === "")) {
      throw new Error(`❌ 内置团队 ${team.id} 含空成员名`);
    }
    if (team.builtin !== true) throw new Error(`❌ 内置团队 ${team.id} 缺少 builtin 标记`);
  }

  // content 全文自验：16 个角色都必须带正文，且明显长于 brief（不是被截断的摘要）
  for (const [name, entry] of Object.entries(catalog.roles)) {
    if (typeof entry.content !== "string" || entry.content.trim().length === 0) {
      throw new Error(`❌ 角色 ${name} 缺少 content 正文`);
    }
    if (entry.content.length <= MIN_CONTENT_CHARS) {
      throw new Error(`❌ 角色 ${name} 的 content 过短（${entry.content.length} ≤ ${MIN_CONTENT_CHARS}），疑似只取了 brief`);
    }
    if (entry.brief.trim().length === 0) throw new Error(`❌ 角色 ${name} 缺少 brief`);
  }

  // 角色类型自验：每个角色都必须带 kind，且队长类型必须是「真的能当队长」的那几个
  // （客户端「队长下拉只列 lead」依赖这份数据，漏一个 lead 就让该角色无法被指定为队长）。
  const leadRoles: string[] = [];
  for (const [name, entry] of Object.entries(catalog.roles)) {
    if (entry.kind !== "lead" && entry.kind !== "member") {
      throw new Error(`❌ 角色 ${name} 的 kind 非法：${String(entry.kind)}`);
    }
    if (entry.kind === "lead") leadRoles.push(name);
  }
  if (!leadRoles.includes("co-orchestrator") || !leadRoles.includes("co-team-lead")) {
    throw new Error(`❌ 队长类型角色缺失：${leadRoles.join(", ") || "（空）"}`);
  }

  assertPlaceholder();

  const data = writeDataFile(catalog);
  if (data.bytes > MAX_DATA_BYTES) throw new Error(`❌ 生成物体积异常：${data.bytes} 字节（上限 ${MAX_DATA_BYTES}）`);

  const contentChars = Object.values(catalog.roles).reduce((sum, entry) => sum + entry.content.length, 0);
  console.log(
    `✅ 已生成角色目录：${roleNames.length} 角色 / ${tierNames.length} 档位 / ` +
      `${catalog.builtinTeams.length} 内置团队 → ` +
      `src/client/role-catalog.data.js（${data.bytes} 字节${data.changed ? "" : "，未变化"}；` +
      `content 合计 ${contentChars} 字）；lib/client.js 由 build-client.js 拼接`,
  );
}

main();
