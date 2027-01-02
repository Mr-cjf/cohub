// dsh-cohub/test/team-presets.ts —— Config.teams → Agent 预设 的运行时注册单测（mock ctx，无需 LLM）
//
// 覆盖（任务书要求的五条）：
//   ① 两个团队 → 注册两个预设，id 符合 `cohub-team-<id>` 约定；
//   ② 删除一个团队 → 注销对应的预设；
//   ③ 改成员 → 先 unregister 再 register（不是原地覆盖）；
//   ④ 无 agentPresets 服务 → 不抛（fail-soft）；
//   ⑤ presetId 缺省推导正确（显式 presetId 优先）。
// 另覆盖：指纹不变 → 完全跳过（轮询不产生多余注册调用）；dispose → 全部注销。
//
// 用法：bun run build && node test/team-presets.ts
import * as libBuild from "../lib/index.js";
// 运行时队长判定（roles.ts 的唯一判定源）：用于断言 preset persona 与运行时人格同源
import { resolveActiveTeam } from "../src/roles.ts";
const {
  syncTeamPresets,
  unregisterTeamPresets,
  buildTeamPresetDefs,
  buildTeamPersona,
  teamPresetId,
  BUILTIN_TEAM_ORDER_BASE,
  TEAM_PRESET_ORDER_BASE,
  listRegisteredTeamPresets,
}: any = libBuild;

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  console.log(`  ${name}: ${cond ? "PASS" : "FAIL"}`);
  if (cond) pass++;
  else fail++;
}

/** mock agentPresets 注册表：记录调用序列，可注入「注册抛错」 */
function makeRegistry(options: { failOn?: string[] } = {}) {
  const calls: string[] = [];
  const registered = new Map<string, { unregister: () => void }>();
  const failOn = new Set(options.failOn ?? []);
  return {
    calls,
    registered,
    get(id: string) {
      calls.push(`get:${id}`);
      return registered.get(id);
    },
    async register(def: any) {
      calls.push(`register:${def.id}`);
      if (failOn.has(def.id)) throw new Error(`mock register failure: ${def.id}`);
      const handle = () => {
        calls.push(`unregister:${def.id}`);
        registered.delete(def.id);
      };
      registered.set(def.id, { unregister: handle });
      return handle;
    },
  };
}

function makeCtx(registry: any) {
  return {
    // 走 reflect.get 的非强校验通道（插件 inject 里没有 agentPresets）
    reflect: { get: (name: string) => (name === "agentPresets" ? registry : undefined) },
  };
}

function makeLogger() {
  const warns: string[] = [];
  const infos: string[] = [];
  return {
    warns,
    infos,
    warn: (...args: any[]) => warns.push(String(args[0] ?? "")),
    info: (...args: any[]) => infos.push(String(args[0] ?? "")),
  };
}

const writing = { id: "writing-user", name: "写作团队", members: ["co-orchestrator", "co-fixer", "co-editor"] };
const review = { id: "review", name: "审查团队", members: ["co-oracle", "co-explorer"] };

// ── ① 两个团队 → 两个预设 + 参数样例 ───────────────────────────────────────
console.log("===== ① 两个团队 → 注册两个预设（id 按约定推导） =====");
const r1 = makeRegistry();
const logger1 = makeLogger();
const ctx1 = makeCtx(r1);
const s1 = await syncTeamPresets(ctx1, logger1, { teams: [writing, review] });
check("registered 共 4 个（2 内置 + 2 用户）", s1.registered.length === 4);
check("id = cohub-team-writing-user", s1.registered.includes("cohub-team-writing-user"));
check("id = cohub-team-review", s1.registered.includes("cohub-team-review"));
check("注册表里有 4 个", r1.registered.size === 4);
check("failed 为空", s1.failed.length === 0);
check("首轮无 unregister（无旧注册）", r1.calls.every((c) => !c.startsWith("unregister:")));
const defs1: any[] = buildTeamPresetDefs({ teams: [writing, review] });
const sample = defs1.find((def: any) => def.id === "cohub-team-writing-user")!;
const pluginIds = sample.plugins.map((line: any) => line.id);
/** 递归收集 id：delegation 是 cordis:group，subagent 行在它的 config 子序列里 */
function collectIds(lines: any[]): string[] {
  return lines.flatMap((line) => [line.id, ...(Array.isArray(line.config) ? collectIds(line.config) : [])]);
}
const allPluginIds = collectIds(sample.plugins);
const delegationGroup = sample.plugins.find((line: any) => line.id === "delegation-subagents");
console.log("  样例 register 参数：", JSON.stringify({
  id: sample.id,
  name: sample.name,
  description: sample.description,
  order: sample.order,
  plugins: sample.plugins.length,
  pluginIds,
  personaFirstLine: sample.plugins.find((l: any) => l.id === "persona").config.prefix.split("\n")[0],
}));
check("order 在档位 preset 之后（≥ " + TEAM_PRESET_ORDER_BASE + "）", sample.order >= TEAM_PRESET_ORDER_BASE);
check("团队预设委派组不再携带已退役的 workflowEngine isolation", delegationGroup?.isolate === undefined);
check("内置团队 order 40/41、用户团队 50/51", defs1[0]!.order === BUILTIN_TEAM_ORDER_BASE && defs1[1]!.order === BUILTIN_TEAM_ORDER_BASE + 1 && defs1[2]!.order === TEAM_PRESET_ORDER_BASE && defs1[3]!.order === TEAM_PRESET_ORDER_BASE + 1);
check("description 含队长与成员", sample.description.includes("队长 co-orchestrator") && sample.description.includes("co-fixer"));
check("persona 首行是团队身份", sample.plugins[0].id === "persona" && sample.plugins[0].config.prefix.startsWith("你是 cohub 团队「写作团队」的主代理"));
check("persona 列出成员名称 + 职责（共 3 人）",
  sample.plugins[0].config.prefix.includes("团队成员（共 3 人）：")
  && sample.plugins[0].config.prefix.includes("- co-fixer：代码修改 / 构建 / 测试执行（读写+Bash）"));
check("persona 取队长 brief（co-orchestrator 纯调度者）", sample.plugins[0].config.prefix.includes("纯调度"));
for (const team of [defs1[0], defs1[1], sample]) {
  const prefix = team.plugins.find((line: any) => line.id === "persona").config.prefix;
  check(`${team.id} 纯调度队长的任务面板文案委托原生 Timeline 指引，只保留主代理归属与旧版 Todo 回退`,
    prefix.includes("按系统提供的 Timeline 任务规划指引") && prefix.includes("多步任务由你维护面板")
    && prefix.includes("todo_write")
    && !["timeline_read({})", "timeline_tree({action:'start'", "timeline_pull({})"].some(recipe => prefix.includes(recipe)));
  const excluded = team.plugins.find((line: any) => line.id === "tool-skill").config.excludedSkills;
  check(`${team.id} 队长直接委派，队员不能被当作普通技能加载`,
    team.plugins.some((line: any) => line.name === "dsh-cohub/lead-tools")
    && prefix.includes("delegate_batch({tasks:")
    && ["co-fixer", "co-explorer", "co-writer"].every(name => excluded.includes(name))
    && !excluded.includes("co-orchestrator"));
}
const customTeam = buildTeamPresetDefs({
  teams: [{ id: "queue", name: "任务组", lead: "my-lead", members: ["my-lead", "my-helper"] }],
  customRoles: [
    { name: "my-lead", kind: "lead", prompt: "调度" },
    { name: "my-helper", kind: "member", prompt: "处理" },
    { name: "old_invalid", kind: "member", prompt: "旧配置" },
  ],
}).find((def: any) => def.id === "cohub-team-queue");
const excludedRoles = customTeam.plugins.find((line: any) => line.id === "tool-skill").config.excludedSkills;
check("自定义队长保留自己的技能，过滤其他角色，跳过旧版非法名称",
  excludedRoles.includes("my-helper") && excludedRoles.includes("co-orchestrator")
  && !excludedRoles.includes("my-lead") && !excludedRoles.includes("old_invalid"));
check("纯调度队长含只读文件 / 委派控制 / 待办 / 追问 / 目标 / 后台任务 / 定时任务 / 技能行",
  ["tool-fs-read", "tool-subagent-control", "tool-todo", "tool-ask-user", "tool-goal", "tool-jobs", "tool-schedule", "tool-skill"].every((id) => allPluginIds.includes(id)));
check("纯调度队长不挂写 / 搜索 / shell 行（只挂只读 tool-fs-read）",
  ["tool-fs", "tool-fs-search", "tool-bash", "tool-pwsh", "tool-terminal"].every((id) => !allPluginIds.includes(id)));
// 定时任务行必须紧跟 tool-jobs、在 tool-ask-user 之前：与
// presets/co-orchestrator/agent.cordis.yml 同序（官方 standard.patch.yml 亦如此）。
check("tool-schedule 排在 tool-jobs 之后、tool-ask-user 之前",
  allPluginIds.indexOf("tool-schedule") === allPluginIds.indexOf("tool-jobs") + 1
  && allPluginIds.indexOf("tool-ask-user") === allPluginIds.indexOf("tool-schedule") + 1);
// P1 门控：宿主没有 schedule 服务（0.2.2-rc.1 无 dsh-tool-schedule 包）时不输出该行，
// 否则宿主 mountPreset 因行导入失败 throw → 整份 preset broken（不是少 4 个工具）。
check("toolSchedule=false（旧宿主）→ 不输出 tool-schedule 行",
  !collectIds(buildTeamPresetDefs({ teams: [writing] }, undefined, { toolSchedule: false })
    .find((def: any) => def.id === "cohub-team-writing-user")!.plugins).includes("tool-schedule"));
check("toolSchedule=false 仍保留相邻行（tool-jobs / tool-ask-user 不丢）",
  ["tool-jobs", "tool-ask-user"].every((id) => collectIds(buildTeamPresetDefs({ teams: [writing] }, undefined, { toolSchedule: false })
    .find((def: any) => def.id === "cohub-team-writing-user")!.plugins).includes(id)));
check("toolSchedule 缺省（未探测 / 测试离线组装）→ 保留 tool-schedule 行",
  collectIds(buildTeamPresetDefs({ teams: [writing] })
    .find((def: any) => def.id === "cohub-team-writing-user")!.plugins).includes("tool-schedule"));
// sync 路径的探测：ctx 上没有 schedule 服务（0.2.2-rc.1 宿主形态）→ 注册的 def 不含该行；
// 有 schedule 服务（0.4.0-rc.2 宿主形态）→ 正常保留。
{
  const probeRegistry = makeRegistry();
  const probeCtx = makeCtx(probeRegistry);
  let captured: any;
  const origRegister = probeRegistry.register;
  probeRegistry.register = async (def: any) => { captured = def; return origRegister(def); };
  await syncTeamPresets(probeCtx, makeLogger(), { teams: [writing] });
  check("无 schedule 服务 → 注册的团队预设不含 tool-schedule",
    captured !== undefined && !collectIds(captured.plugins).includes("tool-schedule"));
  const withSchedule = makeRegistry();
  const withCtx = {
    reflect: { get: (name: string) => (name === "agentPresets" ? withSchedule : name === "schedule" ? { ok: true } : undefined) },
  };
  let captured2: any;
  const orig2 = withSchedule.register;
  withSchedule.register = async (def: any) => { captured2 = def; return orig2(def); };
  await syncTeamPresets(withCtx, makeLogger(), { teams: [writing] });
  check("有 schedule 服务 → 注册的团队预设含 tool-schedule",
    captured2 !== undefined && collectIds(captured2.plugins).includes("tool-schedule"));
}
// T3 包B：纯调度队长（lead=co-orchestrator）不注册宿主原生创建入口——宿主侧未启用
// agent_preset 模型参数，省略即继承纯调度父组合 → 空壳子代理；派活统一走 cohub delegate。
check("纯调度队长不挂原生 subagent / subagent_fork",
  !allPluginIds.includes("tool-subagent") && !allPluginIds.includes("tool-subagent-fork"));
// 执行型队长（review 团队回退到 co-oracle，kind=member）行为不变：原生创建入口保留
const execSample: any = defs1.find((def: any) => def.id === "cohub-team-review")!;
const execIds = collectIds(execSample.plugins);
check("执行型队长保留技能目录与执行工具",
  !execIds.includes("cohub-lead-tools") && !execSample.plugins.find((line: any) => line.id === "tool-skill").config?.excludedSkills);
check("执行型队长仍挂原生 subagent / subagent_fork",
  execIds.includes("tool-subagent") && execIds.includes("tool-subagent-fork")
  && execIds.includes("tool-subagent-control"));
check("不挂 tool-cordis（全进程单例）", !pluginIds.includes("tool-cordis"));

// 自定义队长 → persona 取 customRoles[].prompt
const customLead = buildTeamPersona(
  { id: "t", name: "自定义队", members: ["my-lead"] },
  ["my-lead"],
  "my-lead",
  [{ name: "my-lead", prompt: "我是自定义队长职责" }],
);
check("自定义队长 persona 取其 prompt", customLead.includes("我是自定义队长职责"));

// ── ② 删除一个团队 → 注销对应预设 ─────────────────────────────────────────
console.log("===== ② 删除一个团队 → 注销对应的预设 =====");
const s2 = await syncTeamPresets(ctx1, logger1, { teams: [writing] });
check("unchanged 含 cohub-team-writing-user（指纹未变，跳过）", s2.unchanged.includes("cohub-team-writing-user"));
check("removed = [cohub-team-review]", JSON.stringify(s2.removed) === JSON.stringify(["cohub-team-review"]));
check("注册表只剩 3 个（2 内置 + writing-user）", r1.registered.size === 3 && r1.registered.has("cohub-team-writing-user"));
check("review 的 unregister 被调用", r1.calls.includes("unregister:cohub-team-review"));
const registerCountBefore = r1.calls.filter((c) => c === "register:cohub-team-writing-user").length;
check("指纹未变不重复 register writing", registerCountBefore === 1);

// ── ③ 改成员 → 先 unregister 再 register ───────────────────────────────────
console.log("===== ③ 改成员 → 先 unregister 再 register =====");
const changed = { ...writing, members: ["co-orchestrator", "co-fixer", "co-designer"] };
const s3 = await syncTeamPresets(ctx1, logger1, { teams: [changed] });
check("updated = [cohub-team-writing-user]", JSON.stringify(s3.updated) === JSON.stringify(["cohub-team-writing-user"]));
check("unchanged 只含 2 个内置团队（用户团队已更新）", s3.unchanged.length === 2 && s3.unchanged.includes("co-orchestrator"));
const seq = r1.calls.filter((c) => c === "register:cohub-team-writing-user" || c === "unregister:cohub-team-writing-user");
check("序列 = unregister → register", JSON.stringify(seq.slice(-2)) === JSON.stringify(["unregister:cohub-team-writing-user", "register:cohub-team-writing-user"]));
check("注册表仍是 3 个（重建后含 2 内置）", r1.registered.size === 3);
const persona3 = buildTeamPresetDefs({ teams: [changed] })[0]!.plugins[0].config.prefix;
check("新 persona 反映新成员", persona3.includes("co-designer") && !persona3.includes("co-editor"));

// ── ④ 无 agentPresets 服务 → 不抛 ─────────────────────────────────────────
console.log("===== ④ 无 agentPresets 服务 → 不抛（fail-soft） =====");
const logger4 = makeLogger();
let threw = false;
let s4: any;
try {
  s4 = await syncTeamPresets({}, logger4, { teams: [writing] });
} catch {
  threw = true;
}
check("不抛", threw === false);
check("registered 为空", s4.registered.length === 0);
check("failed 为空（不算失败）", s4.failed.length === 0);
check("有 warn 提示服务不可用", logger4.warns.some((line) => line.includes("agentPresets")));

// 单个团队注册失败 → 其余继续 + warn
const r5 = makeRegistry({ failOn: ["cohub-team-review"] });
const logger5 = makeLogger();
const s5 = await syncTeamPresets(makeCtx(r5), logger5, { teams: [writing, review] });
check("单团队失败记入 failed", s5.failed.includes("cohub-team-review"));
check("其余团队仍注册", s5.registered.includes("cohub-team-writing-user") && r5.registered.has("cohub-team-writing-user"));
check("失败产生 warn", logger5.warns.some((line) => line.includes("cohub-team-review")));

// ── ⑤ presetId 缺省推导 / 显式优先 ────────────────────────────────────────
console.log("===== ⑤ presetId 缺省推导 =====");
check("缺省 = cohub-team-<id>", teamPresetId({ id: "writing-user", name: "w", members: ["a"] }) === "cohub-team-writing-user");
check("显式 presetId 优先", teamPresetId({ id: "writing-user", name: "w", members: ["a"], presetId: "team-w" }) === "team-w");
check("空白 presetId 视为未配置", teamPresetId({ id: "writing-user", name: "w", members: ["a"], presetId: "  " }) === "cohub-team-writing-user");
const explicit = buildTeamPresetDefs({ teams: [{ ...writing, presetId: "team-w" }] });
check("buildTeamPresetDefs 用显式 id", explicit.length === 3 && explicit.some((def: any) => def.id === "team-w"));
check("无 teams → 只有 2 个内置团队", buildTeamPresetDefs({}).length === 2);
check("teams 缺省 → 只有 2 个内置团队", buildTeamPresetDefs().length === 2);
// Volatile 形状（{ get() }）也能读
check("支持 Volatile 形状的 teams", buildTeamPresetDefs({ teams: { get: () => [writing] } as any }).length === 3);

// ── ⑥ dispose → 全部注销 ──────────────────────────────────────────────────
console.log("===== ⑥ 插件卸载 → 全部注销 =====");
check("台账里 3 个", listRegisteredTeamPresets(ctx1).length === 3);
const removed = unregisterTeamPresets(ctx1, logger1);
check("卸载 3 个（含内置团队）", removed.length === 3 && removed.includes("co-orchestrator") && removed.includes("cohub-team-writing") && removed.includes("cohub-team-writing-user"));
check("注册表回空", r1.registered.size === 0);
check("重复卸载幂等（第二次为空）", unregisterTeamPresets(ctx1, logger1).length === 0);

// ── ⑦ persona 动态列出成员（名称 + 职责）───────────────────────────────────
console.log("===== ⑦ persona 动态列出成员名称与职责 =====");
const pair = { id: "pair", name: "写作小组", members: ["co-writer", "co-editor"], lead: "co-team-lead" };
const pairDef = buildTeamPresetDefs({ teams: [pair] }).find((def: any) => def.id === "cohub-team-pair")!;
const pairPersona: string = pairDef.plugins.find((line: any) => line.id === "persona").config.prefix;
check("含「团队成员（共 2 人）：」", pairPersona.includes("团队成员（共 2 人）："));
check("成员行 - co-writer：中文成稿与改稿——按提纲落笔，保持口吻一致（读写）",
  pairPersona.includes("- co-writer：中文成稿与改稿——按提纲落笔，保持口吻一致（读写）"));
check("成员行 - co-editor：中文审校——事实/逻辑/标点/错别字，给建议（可写·默认不改项目文件）",
  pairPersona.includes("- co-editor：中文审校——事实/逻辑/标点/错别字，给建议（可写·默认不改项目文件）"));
check("成员行顺序同 team.members",
  pairPersona.indexOf("- co-writer：") < pairPersona.indexOf("- co-editor："));
// 队长自己在成员里 → 标「（你）」，不重复列一条
const selfLead = buildTeamPersona(
  { id: "self", name: "自带队", members: ["co-orchestrator", "co-fixer"] },
  ["co-orchestrator", "co-fixer"],
  "co-orchestrator",
  [],
);
check("队长自己标「（你）」且只出现一次",
  selfLead.includes("- co-orchestrator：纯调度——分析需求→委派→审核（仅只读 read，禁止写/执行）（你）")
  && selfLead.split("- co-orchestrator：").length === 2);
console.log("  样例 persona：\n" + pairPersona.split("\n").map((line) => "    " + line).join("\n"));

// ── ⑧ 成员职责（description）变化 → 指纹变化 → 触发重建 ────────────────────
console.log("===== ⑧ 成员职责变化 → 指纹变化（触发重建） =====");
const r8 = makeRegistry();
const ctx8 = makeCtx(r8);
const helperTeam = { id: "fp-team", name: "指纹组", members: ["my-helper"], lead: "my-helper" };
const helperOld = [{ name: "my-helper", description: "老职责", prompt: "你是帮手", kind: "member" }];
const helperNew = [{ ...helperOld[0], description: "新职责" }];
await syncTeamPresets(ctx8, makeLogger(), { teams: [helperTeam], customRoles: helperOld });
const s8a = await syncTeamPresets(ctx8, makeLogger(), { teams: [helperTeam], customRoles: helperNew });
check("职责变化 → updated（先注销再重建）", s8a.updated.includes("cohub-team-fp-team"));
const s8b = await syncTeamPresets(ctx8, makeLogger(), { teams: [helperTeam], customRoles: helperNew });
check("配置不变 → unchanged（指纹稳定，不重复重建）", s8b.unchanged.includes("cohub-team-fp-team"));
const helperPersona: string = buildTeamPresetDefs({ teams: [helperTeam], customRoles: helperNew })
  .find((def: any) => def.id === "cohub-team-fp-team")!.plugins.find((line: any) => line.id === "persona").config.prefix;
check("新 persona 用新职责", helperPersona.includes("- my-helper：新职责") && !helperPersona.includes("老职责"));
unregisterTeamPresets(ctx8, makeLogger());

// ── ⑨ lead 指向队员类型 → 与运行时同样的回退结果 ───────────────────────────
console.log("===== ⑨ lead 统一判定（preset persona 与运行时同源） =====");
const memberLeadTeam = { id: "lead-fallback", name: "回退组", members: ["co-writer", "co-editor"], lead: "co-editor" };
const runtimeLead = resolveActiveTeam({ teams: [memberLeadTeam], activeTeam: "lead-fallback" })?.lead;
const personaLead = buildTeamPresetDefs({ teams: [memberLeadTeam] })
  .find((def: any) => def.id === "cohub-team-lead-fallback")!.plugins.find((line: any) => line.id === "persona").config.prefix;
check("运行时把队员 lead 回退成 members[0]（co-writer）", runtimeLead === "co-writer");
check("preset persona 的队长与运行时一致",
  personaLead.startsWith("你是 cohub 团队「回退组」的主代理（团队 id lead-fallback；队长 co-writer）。"));
// 队长类型（kind=lead）→ 显式指定优先，两边都不回退
const kindLeadTeam = { id: "lead-ok", name: "正牌组", members: ["co-team-lead", "co-writer"], lead: "co-team-lead" };
check("kind=lead 的队长不被回退（运行时）", resolveActiveTeam({ teams: [kindLeadTeam], activeTeam: "lead-ok" })?.lead === "co-team-lead");
check("kind=lead 的队长不被回退（preset）",
  buildTeamPresetDefs({ teams: [kindLeadTeam] })
    .find((def: any) => def.id === "cohub-team-lead-ok")!.plugins.find((line: any) => line.id === "persona")
    .config.prefix.startsWith("你是 cohub 团队「正牌组」的主代理（团队 id lead-ok；队长 co-team-lead）。"));

// ── ⑩ 未知成员 → 跳过 + 打印日志，不抛错 ───────────────────────────────────
console.log("===== ⑩ 未知成员被跳过且不抛错 =====");
let ghostPersona = "";
let ghostThrew = false;
const ghostLogs: string[] = [];
const realLog = (console as any).log;
(console as any).log = (...args: any[]) => ghostLogs.push(args.join(" "));
try {
  ghostPersona = buildTeamPersona(
    { id: "ghost", name: "幽灵组", members: ["co-writer", "no-such-role", "co-editor"] },
    ["co-writer", "no-such-role", "co-editor"],
    "co-orchestrator",
    [],
  );
} catch {
  ghostThrew = true;
} finally {
  (console as any).log = realLog;
}
check("不抛错", ghostThrew === false);
check("跳过未知成员（共 2 人，无该名字）",
  ghostPersona.includes("团队成员（共 2 人）：") && !ghostPersona.includes("no-such-role"));
check("打印 skip 日志",
  ghostLogs.some((line) => line.includes("[cohub/team-preset] persona skip unknown member=no-such-role")));

// ── ⑪ 保留 ID `co-orchestrator` 被用户团队抢占：纯调度 vs 执行型 ───────────────
// 背景：`co-orchestrator` 是静态主预设 id，但**不是保留字**——用户团队可用 `presetId` 接管它
//       （team-presets.ts「id 冲突时用户优先」，内置 dev 团队该条整体跳过，见源码 ② 段）。
//       此时「纯不纯调度」必须按**用户团队的真实队长**判定，而不是按 id 静态认定：
//       否则用户挂一个 lead=co-fixer 的实施型团队到该 id，就会被误裁掉执行/联网工具。
// 两类都断言「确实用的是用户定义」：团队名（persona 首行 label）、队长、成员行、order 段位。
// 断言口径：preset 组装结果（buildTeamPresetDefs）里 tool-web 行是否存在——与 lead-guard 的
//       restricted 白名单同源（roles.isDispatchOnlyPresetId 是唯一判定入口）。
console.log("===== ⑪ 保留 ID co-orchestrator 被用户团队抢占：纯调度 / 执行型两类 =====");
{
  /** 递归收集插件行 id（delegation 是 cordis:group，子行在 config 里） */
  const collectRowIds = (lines: any[]): string[] =>
    lines.flatMap((line) => [line.id, ...(Array.isArray(line.config) ? collectRowIds(line.config) : [])]);
  const findDef = (teams: any[], id: string) => buildTeamPresetDefs({ teams }).find((def: any) => def.id === id)!;
  const personaOf = (def: any): string => def.plugins.find((line: any) => line.id === "persona").config.prefix;

  // ① 纯调度用户团队占用保留 id：队长 co-orchestrator（kind=lead）→ 仍判纯调度
  const pureTeam = {
    id: "hijack-pure",
    name: "接管纯调度组",
    members: ["co-orchestrator", "co-librarian"],
    lead: "co-orchestrator",
    presetId: "co-orchestrator",
  };
  const pureDef = findDef([pureTeam], "co-orchestrator");
  const pureIds = collectRowIds(pureDef.plugins);
  const purePersona = personaOf(pureDef);
  check("① 纯调度抢占：预设 id 就是保留 id co-orchestrator", pureDef.id === "co-orchestrator");
  check("① 纯调度抢占：确实用的是用户定义（persona 首行 label 报用户团队名与用户队长）",
    purePersona.startsWith("你是 cohub 团队「接管纯调度组」的主代理（团队 id hijack-pure；队长 co-orchestrator）。"));
  check("① 纯调度抢占：order 落在用户团队段位（非内置 40/41）",
    pureDef.order >= TEAM_PRESET_ORDER_BASE);
  check("① 纯调度抢占：不挂 tool-web（联网一律派 co-librarian）", !pureIds.includes("tool-web"));
  check("① 纯调度抢占：不挂原生 subagent / subagent_fork",
    !pureIds.includes("tool-subagent") && !pureIds.includes("tool-subagent-fork"));
  check("① 纯调度抢占：内置 dev 版本被用户版整体覆盖（同名只留 1 条，且是用户版）",
    buildTeamPresetDefs({ teams: [pureTeam] }).filter((def: any) => def.id === "co-orchestrator").length === 1);

  // ② 执行型用户团队占用保留 id：队长 co-fixer（kind=member，回退规则不触发）→ 不得判纯调度
  const execTeam = {
    id: "hijack-exec",
    name: "接管执行组",
    members: ["co-fixer", "co-oracle"],
    lead: "co-fixer",
    presetId: "co-orchestrator",
  };
  const execDef = findDef([execTeam], "co-orchestrator");
  const execIds = collectRowIds(execDef.plugins);
  const execPersona = personaOf(execDef);
  check("② 执行型抢占：预设 id 同样是保留 id co-orchestrator", execDef.id === "co-orchestrator");
  check("② 执行型抢占：确实用的是用户定义（persona 首行 label 报用户团队名与用户队长）",
    execPersona.startsWith("你是 cohub 团队「接管执行组」的主代理（团队 id hijack-exec；队长 co-fixer）。"));
  check("② 执行型抢占：队长未被回退（仍是 co-fixer，不是 members[0] 之外的角色）",
    resolveActiveTeam({ teams: [execTeam as any], activeTeam: "hijack-exec" })?.lead === "co-fixer");
  check("② 执行型抢占：挂 tool-web（执行型主代理自己可以联网）", execIds.includes("tool-web"));
  check("② 执行型抢占：挂原生 subagent / subagent_fork（与执行型队长一致）",
    execIds.includes("tool-subagent") && execIds.includes("tool-subagent-fork"));

  // ③ 两组同快照：重复 preset id 的既有语义（先到先得）不得影响单组语义正确性
  //    实测既有语义：同一快照里两个用户团队都用 presetId=co-orchestrator 时，按 config.teams 顺序
  //    **先到先得**——排前者占用保留 id，排后者**整条不产出**（不是降级成推导 id）。
  //    这是 buildTeamPresetDefs 的既有去重行为，不在本版变更；本版只保证「幸存的保留 id 仍按
  //    自己的真实队长判定」，两种排序各验一次。UI 侧拦截重复 presetId 属配置层职责，不在本断言范围。
  const bothPureFirst = buildTeamPresetDefs({ teams: [pureTeam, execTeam] });
  const bothExecFirst = buildTeamPresetDefs({ teams: [execTeam, pureTeam] });
  check("③ 二元快照里保留 id 只产出 1 条",
    bothPureFirst.filter((def: any) => def.id === "co-orchestrator").length === 1
    && bothExecFirst.filter((def: any) => def.id === "co-orchestrator").length === 1);
  check("③ 后位团队整条不产出（既有先到先得语义，不降级成推导 id）",
    !bothPureFirst.some((def: any) => def.id === "cohub-team-hijack-exec")
    && !bothExecFirst.some((def: any) => def.id === "cohub-team-hijack-pure"));
  const survivorPure = bothPureFirst.find((def: any) => def.id === "co-orchestrator")!;
  check("③ 纯调度组先到 → 幸存者是纯调度（不挂 tool-web，persona 报用户团队与用户队长）",
    !collectRowIds(survivorPure.plugins).includes("tool-web")
    && personaOf(survivorPure).startsWith("你是 cohub 团队「接管纯调度组」的主代理（团队 id hijack-pure；队长 co-orchestrator）。"));
  const survivorExec = bothExecFirst.find((def: any) => def.id === "co-orchestrator")!;
  check("③ 执行型组先到 → 幸存者是执行型（挂 tool-web，persona 报用户团队与用户队长）",
    collectRowIds(survivorExec.plugins).includes("tool-web")
    && personaOf(survivorExec).startsWith("你是 cohub 团队「接管执行组」的主代理（团队 id hijack-exec；队长 co-fixer）。"));
}

console.log("");
// ── ⑫ 团队预设自带 compaction 组（宿主缺 compaction 服务时才注入）───────────
console.log("===== ⑫ 团队预设 compaction 组（门控方向与 toolSchedule 相反） =====");
{
  /** 取顶层 compaction 组行 */
  const groupOf = (def: any): any => def?.plugins?.find((line: any) => line.id === "compaction");
  /** 递归收集 id（delegation 是 cordis:group，子行在 config 里） */
  const rowIds = (lines: any[]): string[] =>
    lines.flatMap((line) => [line.id, ...(Array.isArray(line.config) ? rowIds(line.config) : [])]);

  const leadOnlyGroup = groupOf(defs1[0]);
  check("纯调度队长（leadOnly）也注入 compaction 组", leadOnlyGroup !== undefined);
  check("compaction 组是 cordis:group + isolate {compaction,toolResultPruner}",
    leadOnlyGroup?.name === "cordis:group" && leadOnlyGroup?.group === true
    && JSON.stringify(leadOnlyGroup?.isolate) === JSON.stringify({ compaction: true, toolResultPruner: true }));
  const basic = leadOnlyGroup?.config?.find((line: any) => line.id === "compaction-basic");
  check("compaction-basic：不写 config（无 auto / thresholdRatio，交 DSH 默认）",
    basic?.name === "@deepseek-ai/dsh-compaction-basic"
    && basic?.config === undefined
    && !("config" in (basic ?? {}))
    && !JSON.stringify(leadOnlyGroup).includes("thresholdRatio"));
  const pruner = leadOnlyGroup?.config?.find((line: any) => line.id === "tool-result-pruner");
  check("compaction 组保留 command-compact 与 tool-result-pruner（8192/4096/1024）",
    leadOnlyGroup?.config?.some((line: any) => line.id === "command-compact" && line.name === "@deepseek-ai/dsh-command-compact") === true
    && pruner?.name === "@deepseek-ai/dsh-compaction-tool-result-pruner"
    && pruner?.config?.thresholdChars === 8192
    && pruner?.config?.headChars === 4096
    && pruner?.config?.tailChars === 1024);
  check("执行型队长 / 用户团队同样注入 compaction 组",
    groupOf(execSample) !== undefined && groupOf(sample) !== undefined);

  // options.compaction === false（宿主已有 compaction 服务）→ 省略该组
  const withoutGroup = buildTeamPresetDefs({ teams: [writing] }, undefined, { compaction: false })
    .find((def: any) => def.id === "cohub-team-writing-user")!;
  check("options.compaction === false → 省略 compaction 组（子行也一并消失）",
    groupOf(withoutGroup) === undefined && !rowIds(withoutGroup.plugins).includes("compaction-basic"));
  check("options.compaction 缺省（未探测 / 离线组装）→ 保留 compaction 组",
    groupOf(buildTeamPresetDefs({ teams: [writing] })
      .find((def: any) => def.id === "cohub-team-writing-user")) !== undefined);

  // sync 路径探测：ctx 上有 compaction 服务 → 省略；没有 → 注入
  const withCompactionReg = makeRegistry();
  const withCompactionCtx = {
    reflect: { get: (name: string) => (name === "agentPresets" ? withCompactionReg : name === "compaction" ? { ok: true } : undefined) },
  };
  let capturedWithCompaction: any;
  const origRegisterWith = withCompactionReg.register;
  withCompactionReg.register = async (def: any) => { capturedWithCompaction = def; return origRegisterWith(def); };
  await syncTeamPresets(withCompactionCtx, makeLogger(), { teams: [writing] });
  check("宿主已有 compaction 服务 → 注册的团队预设不含 compaction 组",
    capturedWithCompaction !== undefined && groupOf(capturedWithCompaction) === undefined);

  const withoutCompactionReg = makeRegistry();
  let capturedWithoutCompaction: any;
  const origRegisterWithout = withoutCompactionReg.register;
  withoutCompactionReg.register = async (def: any) => { capturedWithoutCompaction = def; return origRegisterWithout(def); };
  await syncTeamPresets(makeCtx(withoutCompactionReg), makeLogger(), { teams: [writing] });
  check("宿主没有 compaction 服务 → 注册的团队预设含 compaction 组（isolate.compaction=true）",
    capturedWithoutCompaction !== undefined && groupOf(capturedWithoutCompaction)?.isolate?.compaction === true);
}

console.log("");
console.log(`=== team-presets：PASS ${pass}，FAIL ${fail} ===`);
if (fail > 0) process.exit(1);
