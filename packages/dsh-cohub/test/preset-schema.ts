// dsh-port/test/preset-schema.ts —— 内置 preset 的结构断言（无需 LLM、无需 YAML 依赖）
//
// 背景：v0.4.9 之前，两个 preset 的 persona 行用的是旧字段 `text:`，而
// @deepseek-ai/dsh-persona 的 schema 要求 `prefix`（required）。结果是整行挂载失败：
//   [preset-tree] Error: failed to apply loader entry persona: invalid config:
//     - $.prefix missing required value (at prefix)
// preset 不可用 → 以它为默认 preset 时新会话无法创建。属于"文件里看不出来、只有挂载时才炸"
// 的错误，因此在这里做静态断言，把这类字段级不兼容挡在发布之前。
//
// 用法：node test/preset-schema.ts（node >= 24）
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  console.log(`  ${name}: ${cond ? "PASS" : "FAIL"}`);
  if (cond) pass++; else fail++;
}

const presetsDir = join(import.meta.dirname, "..", "presets");

/**
 * 「纯调度型」preset：只负责分析需求 / 拆分 / 派发 / 审核，**按设计不挂任何执行类工具行**。
 *
 * 判据（任一成立即是）：
 *   ① 内置主调度者 `co-orchestrator`；
 *   ② `cohub-team-<id>` 团队预设 —— 它们的队长若为 lead 型，team-presets.ts 的
 *      `buildTeamPresetPlugins` 会跳过 EXEC_TOOL_LINES（不挂 tool-fs / tool-fs-search /
 *      tool-bash / tool-pwsh / tool-terminal）；但这些是**运行时注册**的预设（不在 presets/
 *      目录），本测试的循环遍历不到它们，保留在集合里只为语义完整。
 *
 * 之所以要显式列白名单、而不是「没挂 shell 就算纯调度」：那会把漏挂插件的坏 preset 也当成
 * 纯调度放过，正好丢掉这条断言的兜底价值。
 */
const SCHEDULER_PRESETS = new Set<string>(["co-orchestrator"]);
const CORDIS_EXECUTOR_PRESET = "cohub-cordis-executor";

/** 按 `- id:` 行把组合文本切成顶层条目块 */
function rowsOf(text: string): { id: string; block: string }[] {
  const lines = text.split(/\r?\n/);
  const rows: { id: string; block: string }[] = [];
  let current: { id: string; lines: string[] } | null = null;
  for (const line of lines) {
    const m = /^-\s+id:\s*(\S+)\s*$/.exec(line);
    if (m) {
      if (current) rows.push({ id: current.id, block: current.lines.join("\n") });
      current = { id: m[1].replace(/^['"]|['"]$/g, ""), lines: [] };
      continue;
    }
    if (current && /^\s/.test(line)) current.lines.push(line);
  }
  if (current) rows.push({ id: current.id, block: current.lines.join("\n") });
  return rows;
}

/** 取一份 YAML 块标量的文本内容（用于判断 prefix 是否为空） */
function blockScalarText(block: string, field: string): string | null {
  const lines = block.split("\n");
  const idx = lines.findIndex((l) => new RegExp(`^\\s*${field}:\\s*[|>]`).test(l));
  if (idx < 0) {
    const single = lines.find((l) => new RegExp(`^\\s*${field}:\\s*\\S`).test(l));
    return single ? single.replace(new RegExp(`^\\s*${field}:\\s*`), "") : null;
  }
  const body: string[] = [];
  for (let i = idx + 1; i < lines.length; i++) {
    if (!/^\s{6,}/.test(lines[i]) && lines[i].trim() !== "") break;
    body.push(lines[i]);
  }
  return body.join("\n");
}

const presetNames = readdirSync(presetsDir, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name);

console.log("===== 内置 preset 清单 =====");
check("至少存在 co-orchestrator 与 cohub-cordis", ["co-orchestrator", "cohub-cordis"].every((n) => presetNames.includes(n)));
check("cohub-standard 已被移除", !presetNames.includes("cohub-standard"));

for (const name of presetNames) {
  const dir = join(presetsDir, name);
  console.log(`===== ${name} =====`);
  const presetYml = join(dir, "preset.yml");
  const agentYml = join(dir, "agent.cordis.yml");
  check("存在 preset.yml", existsSync(presetYml));
  check("存在 agent.cordis.yml", existsSync(agentYml));
  if (!existsSync(agentYml)) continue;

  const text = readFileSync(agentYml, "utf8");
  const rows = rowsOf(text);
  check("能解析出顶层条目", rows.length > 0);
  check("不含制表符缩进（YAML 非法）", !/^\t/m.test(text));
  check("不引用 DSH 0.3.0-rc.3 已退役的 workflow / ralph 插件包",
    !/@deepseek-ai\/dsh-(?:workflow-ptc|tool-workflow|tool-ralph|client-ui-workflow-run)\b/.test(text));
  check("不声明已退役的 workflowEngine 隔离", !/^\s*workflowEngine\s*:/m.test(text));

  const byId = new Map(rows.map((r) => [r.id, r.block]));

  // ① persona 行：必须是 prefix/suffix，且 prefix 非空（本次故障的直接原因）
  const persona = byId.get("persona");
  check("存在 persona 行", persona !== undefined);
  if (persona) {
    check("persona 不再使用旧字段 text:", !/^\s*text:\s*[|>]?/m.test(persona));
    check("persona 配置 prefix 字段", /^\s*prefix:\s*/m.test(persona));
    const body = blockScalarText(persona, "prefix");
    check("prefix 内容非空", typeof body === "string" && body.trim().length > 20);
  }

  // ② 关键工具行必须在（缺行会让 preset 功能静默缺失）
  //
  // **纯调度主代理是例外**（co-orchestrator 与 cohub-team-*）：它按设计**只挂**只读 fs 行
  // `tool-fs-read`（read:true / readImage:false / write:false / edit:false），**不挂** tool-fs /
  // tool-fs-search / shell / terminal —— 见 presets/co-orchestrator/agent.cordis.yml 顶部
  // 「工具面 = 本文件 plugins 里挂了哪些行，这就是真隔离」与 team-presets.ts 的 LEAD_READ_FS_LINE
  // 分流（leadOnly 时只挂只读行）。对它们改做**反向断言**（见下方 ②b），否则这条断言会把
  // 正确的纯调度设计判成缺陷。
  const isSchedulerPreset = SCHEDULER_PRESETS.has(name);
  if (!isSchedulerPreset) {
    for (const id of ["tool-fs", "tool-skill", "tool-todo"]) {
      check(`含 ${id} 行`, byId.has(id));
    }
  } else {
    check("纯调度主代理不挂 tool-fs（拿不到 write/edit）", !byId.has("tool-fs"));
    check("纯调度主代理挂只读 fs 行 tool-fs-read（只拿到 read）", byId.has("tool-fs-read"));
    const readFs = byId.get("tool-fs-read") ?? "";
    check("纯调度主代理的只读 fs 行显式 read:true / readImage:false / write:false / edit:false",
      /read:\s*true/.test(readFs) && /readImage:\s*false/.test(readFs)
      && /write:\s*false/.test(readFs) && /edit:\s*false/.test(readFs));
  }
  // ②b 纯调度主代理的**反向**硬断言：执行类插件行一个都不许挂。
  //    persona 只能软约束，真正的边界是「不挂插件行」——工具表里就没有 read / write / shell。
  if (isSchedulerPreset) {
    for (const id of ["tool-fs", "tool-fs-search", "tool-bash", "tool-pwsh", "tool-terminal", "tool-cordis"]) {
      check(`纯调度主代理不挂 ${id}`, !byId.has(id));
    }
    // T3 包B：原生创建入口（subagent / subagent_fork）也不许注册。宿主工具省略
    // agent_preset 时继承父组合，纯调度父没有执行工具 → 空壳子代理；派活走 delegate。
    // 只关这两个精确入口，不用通配（宿主若给创建入口改别名，另开一包同步）。
    for (const id of ["tool-subagent", "tool-subagent-fork"]) {
      check(`纯调度主代理不注册原生创建入口 ${id}`, !byId.has(id));
    }
    // 调度面必须齐：少了这些，主代理连「拆分 + 派发 + 记账」都做不了
    for (const id of ["tool-skill", "tool-todo", "tool-jobs", "delegation-subagents"]) {
      check(`纯调度主代理仍挂 ${id}`, byId.has(id));
    }
  }
  // ③ shell 工具行（平台门控）：实施类 preset 必须有；窄权限子代理 preset 按设计
  //    **不得**挂 shell（硬边界 = 无 Shell；0.31.0 起 write/edit 已放开，用于结论落盘，
  //    见 delegate.ts 的 resolveSkillAgentPreset）；**纯调度主代理同样不得挂**
  //    （它连 read 都不该有，更没有跑命令的理由）。
  // 用 includes 而非 endsWith：档位后缀可能是 -readonly / -readonly-net /
  // -write / -write-shell（见 presets/ 下的子代理档位），按「名字里含 readonly」
  // 判定只读族，避免 -readonly-net 被误判成实施类而要求挂 shell。
  const isReadonlyFamily = name.includes("-readonly");
  const wantsShell = !isReadonlyFamily && !isSchedulerPreset;
  check(
    wantsShell
      ? "含 shell 工具行（tool-bash 或 tool-pwsh）"
      : isSchedulerPreset
        ? "纯调度主代理不挂 shell 工具行"
        : "窄权限 preset 不挂 shell 工具行（硬边界是无 Shell）",
    wantsShell
      ? byId.has("tool-bash") || byId.has("tool-pwsh")
      : !(byId.has("tool-bash") || byId.has("tool-pwsh")),
  );
  // ③b 子代理 preset 的硬隔离断言：窄权限版也开 write/edit（可写文件落盘），两个版本都不挂委派类工具行
  if (name.startsWith("cohub-subagent-")) {
    if (isReadonlyFamily) {
      const fs = byId.get("tool-fs") ?? "";
      check("窄权限 preset 的 tool-fs 开启 write/edit（子代理可写文件落盘）",
        /write:\s*true/.test(fs) && /edit:\s*true/.test(fs));
    }
    for (const id of ["delegation", "delegation-subagents", "tool-subagent", "tool-subagent-fork"]) {
      check(`子代理 preset 不挂 ${id}`, !byId.has(id));
    }
  }

  if (name === CORDIS_EXECUTOR_PRESET) {
    for (const id of ["delegation", "delegation-subagents", "tool-subagent", "tool-subagent-fork", "tool-goal", "command-goal", "tool-ask-user"]) {
      check(`Cordis 执行 preset 不挂递归调度行 ${id}`, !byId.has(id));
    }
    check("Cordis 执行 preset 保留 co-cordis-plugin", byId.has("co-cordis-plugin"));
    check("Cordis 执行 preset 保留两项技能行", byId.has("skill-filesystem") && byId.has("tool-skill"));
  }

  // ④ 禁止挂载 tool-cordis：它在 Host 进程级 inspect 注册表（CordisInspectRegistryService）
  //    里按 id 占位，而官方 `cordis`（创造模式）preset 也挂同一行；两个 preset 在同一进程
  //    里各自挂载必然撞名 —— 报 `Host Cordis inspect provider "Service" is already registered`，
  //    使整个 preset 树挂载失败、以它为默认 preset 时新会话无法创建。
  //    需要 Cordis 自指能力（cordis_define/cordis_run/cordis_mount/cordis_inspect_*）时，
  //    改用官方创造模式 preset。
  check("不挂 tool-cordis（否则与官方创造模式撞 inspect provider）", !byId.has("tool-cordis"));
}

console.log("");
const allOk = fail === 0;
console.log(`结果: ${pass} PASS / ${fail} FAIL`);
console.log(allOk ? "✅ 全部 PASS" : "❌ 存在 FAIL");
process.exit(allOk ? 0 : 1);
