// dsh-cohub/src/team-presets.ts —— 把 Config.teams 的每个团队**运行时注册为一个 Agent 预设**
//
// 目标：团队不再只是「派发过滤」配置，而是直接出现在 DSH 原生「Agent 预设」选择器里——
//   用户在新建会话时选团队即等于选主代理人格 + 可派角色池，无需再去设置页切 activeTeam。
//
// 与 preset-runtime.ts 的分工：
//   · preset-runtime.ts = 包内 `presets/<id>/` 的**静态档位**预设（事实源是文件），一次性注册；
//   · 本文件          = 用户用 `Config.teams` 编组的**动态团队**预设（事实源是配置），需轮询对账。
//   两者共用同一个 `agentPresets` 注册表，id 命名空间不同（`cohub-team-<id>`），互不干扰。
//
// 幂等策略（核心）：每个 registry 各存一份 `id → { fingerprint, handle }` 台账。
//   · 新增团队 → register；
//   · 团队被删除 → 用台账里的 handle unregister；
//   · 改名 / 改成员 / 改 presetId → 指纹变化 → 先 unregister 再 register；
//   · 指纹不变 → 完全跳过（不 get、不 unregister、不 register），避免每次 1s 轮询都重建预设
//     （register 内部会 activate() → mountPreset()，无谓重建会让运行中的会话失配）。
//
// fail-soft：没有 agentPresets 服务、单个团队注册失败 → 只 warn，绝不抛（不阻断插件启动）。

import { isSkillName } from "@deepseek-ai/dsh-skill";
import { BUILTIN_TEAMS } from "./builtin-teams.ts";
import { isDispatchOnlyPresetId, resolveRoleKind, resolveSkillSnapshot, resolveTeamLead } from "./roles.ts";
import type { RoleOverride, RoleSpec, SkillSnapshot } from "./roles.ts";
import type { CohubPresetDef } from "./preset-runtime";

/** 最小日志接口（cordis logger 与测试 mock 都能满足） */
interface Logger {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
}

/** 团队预设的排序起点：排在包内档位预设（order < 50）之后 */
export const TEAM_PRESET_ORDER_BASE = 50;

/** 内置团队的排序起点：排在包内档位预设之后、用户团队（50 起）之前 */
export const BUILTIN_TEAM_ORDER_BASE = 40;

/** 团队配置的最小结构（与 index.ts 的 Team schema、roles.ts 的 TeamConfig 同形） */
export interface TeamPresetSource {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly members: readonly string[];
  readonly lead?: string;
  readonly presetId?: string;
}

/**
 * 自定义角色（preset 组装用到的字段；与 roles.ts 的 `CustomRoleConfig` 同源）。
 *
 * 三个字段各有分工：`prompt` = 队长 persona 来源（快照把 prompt 同时写进 brief / content）；
 * `description` = 成员清单里的职责文案；`kind` = 能否被团队指定为 lead——队员当 lead 时必须
 * 与运行时一样回退，否则 preset persona 与运行时人格会各说各话（见 {@link resolveTeamLead}）。
 */
export interface TeamPresetCustomRole extends RoleSpec {
  /** 一句话职责（进 persona 成员清单；缺省渲染为「（未填写职责）」） */
  readonly description?: string;
  /** 该角色的任务指令（同时是队长 persona 的 brief 来源） */
  readonly prompt?: string;
}

/** buildTeamPresetDefs / syncTeamPresets 的输入（字段可能是 Volatile，内部降级读取） */
export interface TeamPresetConfig {
  /** Config.teams（可能被 schemastery 包成 Volatile 引用） */
  readonly teams?: readonly TeamPresetSource[] | { get(): readonly TeamPresetSource[] };
  /** Config.customRoles（用于取自定义队长的 persona 文本） */
  readonly customRoles?: readonly TeamPresetCustomRole[] | { get(): readonly TeamPresetCustomRole[] };
  /**
   * Config.roleOverrides（内置角色的字段级覆盖）：必须一起传进来，否则 preset persona 里的
   * 「队长职责 / 成员职责」与运行时快照各说各话——override 改了 description，preset 仍是旧文案。
   */
  readonly roleOverrides?: readonly RoleOverride[] | { get(): readonly RoleOverride[] };
}

/** 同步结果（供日志与测试断言） */
export interface TeamPresetSyncResult {
  /** 本次新增注册的 id */
  registered: string[];
  /** 本次先 unregister 再 register 的 id（改名 / 改成员 / 改 presetId） */
  updated: string[];
  /** 本次因团队被删除而 unregister 的 id */
  removed: string[];
  /** 指纹未变、完全跳过的 id */
  unchanged: string[];
  /** 注册失败的 id（fail-soft，已 warn） */
  failed: string[];
}

const emptyResult = (): TeamPresetSyncResult => ({
  registered: [],
  updated: [],
  removed: [],
  unchanged: [],
  failed: [],
});

/** Volatile / 普通数组统一读法（旧 schemastery 降级为普通值） */
function readList<T>(value: T[] | { get(): T[] } | undefined): T[] {
  if (value === undefined || value === null) return [];
  const holder = value as { get?: () => T[] };
  const raw = typeof holder.get === "function" ? holder.get() : (value as T[]);
  return Array.isArray(raw) ? raw : [];
}

/**
 * 团队 → 预设 id：`team.presetId` 优先，缺省按 `cohub-team-<id>` 推导。
 *
 * 空串 / 纯空白视为「未配置」（与 schema 里「省略即推导」的语义一致）。
 */
export function teamPresetId(team: TeamPresetSource): string {
  const declared = typeof team?.presetId === "string" ? team.presetId.trim() : "";
  if (declared.length > 0) return declared;
  return `cohub-team-${(team?.id ?? "").trim()}`;
}

// 队长判定**不再就地实现**：一律复用 roles.ts 的 {@link resolveTeamLead}（唯一判定源）。
// 上一版这里有一份副本，漏了「角色类型（kind）」那一步：把队员写成 team.lead 时运行时回退成
// 别的角色，preset persona 却照单接受——同一份配置长出两套人格。副本已删除，preset 与运行时同源。

/** 干净成员名单（去空白 / 去空项 / 去重，保留原顺序） */
function cleanMembers(team: TeamPresetSource): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of team?.members ?? []) {
    const name = typeof raw === "string" ? raw.trim() : "";
    if (name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** 成员职责缺失时的兜底文案（空 description 不能让清单出现空冒号） */
const EMPTY_DUTY = "（未填写职责）";

/**
 * 组装团队主代理的 persona 文本（三段式）：
 *
 *   ① 团队身份行：团队名 / id / 队长；
 *   ② 队长职责全文（内置取 brief、自定义取 prompt，两者都由 {@link resolveSkillSnapshot} 统一成
 *     `role.skill.brief`）。取 brief 而非全文 content，理由与 roles.ts 的队长人格注入一致：
 *     preset persona 每轮都在系统提示词里，全文太贵；
 *   ③ 成员清单：逐条「- 名称：职责」（职责取角色 `description`），顺序同 `team.members`；
 *     队长自己标「（你）」而不是重复列一条。
 *
 * 为什么职责要写进 persona：主代理靠它选人派发。旧版只给「本团队可派角色：a、b、c」——光有名字，
 * 它并不知道每个角色干什么，还得回头查技能目录。
 *
 * 查不到的成员（配置残留 / 未注册角色）跳过并打印
 * `[cohub/team-preset] persona skip unknown member=<name>`，不抛错——脏配置不该阻断注册。
 */
export function buildTeamPersona(team: TeamPresetSource, members: readonly string[], lead: string, customRoles: readonly TeamPresetCustomRole[], roleOverrides: readonly RoleOverride[] = []): string {
  return renderTeamPersona(team, members, lead, resolveSkillSnapshot({ customRoles, roleOverrides }));
}

// 队长说明、成员职责和角色技能排除名单共用派发层的角色快照。
function renderTeamPersona(team: TeamPresetSource, members: readonly string[], lead: string, snapshot: SkillSnapshot): string {
  const lookup = snapshot.resolve(lead);
  const brief = (lookup.ok ? (lookup.role.skill.brief ?? "") : "").trim();

  const head = `你是 cohub 团队「${team.name}」的主代理（团队 id ${team.id}；队长 ${lead || "（未指定）"}）。`;
  const body = brief.length > 0
    ? brief
    : `你的职责：分析需求 → 委派给本团队的专职子代理 → 审核并汇总结果；不亲自写文件、不改代码、不跑命令（读交付文件可用 read；除非你本身是执行型角色）。`;

  const lines: string[] = [];
  for (const name of members) {
    const found = snapshot.resolve(name);
    if (!found.ok) {
      log(`persona skip unknown member=${name}`);
      continue;
    }
    const duty = (found.role.skill.description ?? "").trim();
    lines.push(`- ${name}：${duty.length > 0 ? duty : EMPTY_DUTY}${name === lead ? "（你）" : ""}`);
  }
  const rosterHead = `团队成员（共 ${lines.length} 人）：`;
  const roster = lines.length > 0
    ? [rosterHead, ...lines].join("\n")
    : `${rosterHead}\n- （本团队没有可列出的成员）`;
  return [head, body, roster].join("\n\n");
}

/** {@link buildTeamPresetPlugins} 的分流开关（缺省 = 旧行为，向后兼容） */
export interface BuildTeamPresetPluginsOptions {
  /**
   * true = 纯调度队长（`kind: "lead"`，即 co-orchestrator / co-team-lead）的预设：
   * **只挂只读文件读取行**（{@link LEAD_READ_FS_LINE}：`read:true` / `write:false` /
   * `edit:false` / `readImage:false`，读子代理交付文件），**不挂**写、文件搜索与 Shell
   * 执行工具行。缺省 false（执行型队长的行为一字不变）。
   */
  readonly leadOnly?: boolean;
  /** 纯调度角色不能用 skill 加载队员指令。保留自己的手册及非角色技能。 */
  readonly excludedSkills?: readonly string[];
  /**
   * true = 纯调度队长：**不挂** tool-web（外部检索一律派 co-librarian，走 cohub-subagent-readonly-net，
   * 该档位独立挂 tool-web 且 fetch:true）。缺省 false（保留，向后兼容）。
   */
  readonly dispatchOnly?: boolean;
  /**
   * 宿主是否提供 `schedule` 服务（`@deepseek-ai/dsh-schedule`）：只有它可用时才挂 tool-schedule 行。
   *
   * 为什么必须门控（缺包会让**整份 preset** broken）：宿主 `mountPreset` 在任一行导入失败时
   * 直接 `throw`（dsh-agent-preset-registry/mount.ts：`if (audit.failed.length > 0) throw`），
   * 于是 preset 进入 `record.broken` 整个不可用，而不是「少几个工具」。`@deepseek-ai/dsh-tool-schedule`
   * 自 `0.3.0-rc.2` 才随宿主发布，而本包 engines 仍允许 `^0.2.2-rc.1`（该宿主没有这个包）。
   *
   * 判定依据为什么是「服务」而不是「包能不能解析」：`dsh-tool-schedule` 本身是
   * `ctx.inject(['schedule'], registerScheduleTools)`（其 src/index.ts），没有 schedule 服务时
   * 它不注册任何 `schedule_*` 工具——两者同生共死。而包解析只能从本包 node_modules 出发
   * （本包 dev 依赖是 0.2.2-rc.1，解析不到），**无法反映宿主安装**，会把新宿主也误判成缺包。
   *
   * 缺省 undefined = 未探测（测试 / 无 ctx 的离线组装）→ 保留该行，行为与改动前一致；
   * 运行时的探测结果由 {@link syncTeamPresets} 显式传入。
   */
  readonly toolSchedule?: boolean;
  /**
   * 是否在团队预设里**自带 compaction 组**（`compaction-basic` + `command-compact` +
   * `tool-result-pruner`）。缺省 undefined = 未探测（测试 / 无 ctx 的离线组装）→ 注入该组；
   * 仅显式 `false` 才省略。
   *
   * cohub 不设置任何压缩参数：`compaction-basic` 行不写 config，采用 DSH 默认
   * （auto true、阈值 0.9 由插件决定），压缩策略留给系统自己处理。
   *
   * 为什么需要注入：DSH 0.4.0-rc.2 Web 部署把 host 层的 `compaction-basic` / `command-compact` /
   * `tool-result-pruner` 全部 disabled（dsh-web-app/cordis.patch.yml），改由**每个 agent preset
   * 的 plugins** 提供 —— preset 是唯一来源。宿主那层没有 compaction 服务时，团队主代理如果不
   * 自带这一组，长会话会顶满 context 而不压缩。
   *
   * 何时传 false：宿主**已有** `compaction` 服务（CLI / base 0.4 或旧宿主 host 层仍在生效）→
   * 再注入一份会变成两个压缩引擎 + 两次 `/compact` 命令注册。判定见
   * {@link hostHasCompactionService}，由 {@link syncTeamPresets} 探测后显式传入。
   *
   * ⚠️ 语义方向与 {@link toolSchedule} **相反**：`toolSchedule` 是「宿主提供该服务 → 挂行」，
   * 本字段是「宿主**缺**该服务 → 才挂组」，故调用点写作 `!hostHasCompactionService(ctx)`。
   */
  readonly compaction?: boolean;
}

/** 执行工具行（文件 / 文件搜索 / Shell）：只有**执行型**队长才挂；纯调度队长只挂只读 read 行 */
const EXEC_TOOL_LINES: readonly unknown[] = [
  { id: "tool-bash", name: "@deepseek-ai/dsh-tool-bash", disabled: process.platform === "win32" },
  { id: "tool-pwsh", name: "@deepseek-ai/dsh-tool-pwsh", disabled: process.platform !== "win32" },
  { id: "tool-fs", name: "@deepseek-ai/dsh-tool-fs" },
  { id: "tool-fs-search", name: "@deepseek-ai/dsh-tool-fs-search", config: { sampleOverCapGlobResults: false } },
];

/**
 * 纯调度队长的**只读文件**行（读子代理交付文件 `<workspace>/.cohub/deliverables/*.md`）。
 *
 * 宿主 `@deepseek-ai/dsh-tool-fs` 的 Config 默认全 true，所以只读挂法**必须显式**
 * `{ read: true, readImage: false, write: false, edit: false }`：
 *   · `write` / `edit` 关闭 → 主代理拿不到写文件能力；
 *   · `readImage` 关闭 → 图片解析同样不是纯调度要做的事（要视觉分析派 co-observer）；
 *   · 只有 `read` 保留 → 父代理能自己读交付文件，不必为取正文再派 co-explorer。
 *
 * 为什么不复用 {@link EXEC_TOOL_LINES}：那组还会带进 `tool-bash` / `tool-pwsh` /
 * `tool-fs-search`（shell 与 glob/grep 搜索），与「只读、不执行、不搜索」的边界冲突。
 */
export const LEAD_READ_FS_LINE: Readonly<Record<string, unknown>> = {
  id: "tool-fs-read",
  name: "@deepseek-ai/dsh-tool-fs",
  config: { read: true, readImage: false, write: false, edit: false },
};

/**
 * 团队预设的 plugins 行。
 *
 * 与 `presets/co-orchestrator/agent.cordis.yml` 的主代理工具面同源：
 *   persona / 委派（subagent + fork + control）/ 待办 / 后台任务 / 追问用户 / 目标 / 技能，
 *   外加外网、**只读 read 行**（{@link LEAD_READ_FS_LINE}）与文件系统技能行。
 *
 * **执行工具行按队长类型分流**（`options.leadOnly`）：宿主 preset 的 Config 只有
 * `id / name / description / order / plugins` 五个键，**没有** tools / allow / deny / permissions——
 * 工具面 100% 由 plugins 里挂了哪些行决定。因此「只挂只读 fs 行（只 `read`）」就是真的没有
 * write / edit，**不挂** dsh-tool-fs-search / dsh-tool-bash / dsh-tool-pwsh 就是真的没有
 * glob / grep / shell，而不是靠 persona 软约束：纯调度队长在长会话里再也无法绕过委派自己改代码 /
 * 跑测试 / 发版；主代理只多拿到读交付文件的能力（`read`）。
 *   · 队长是纯调度角色（`resolveRoleKind(lead) === "lead"`）→ 只返回调度工具行 +
 *     {@link LEAD_READ_FS_LINE}（`read:true` / `write:false` / `edit:false` / `readImage:false`）；
 *   · 队长是执行型队员（成员回退 / 用户显式写 `lead: co-fixer` 之类）→ 保留执行工具行，
 *     否则这个「队长」自己就干不了活。
 *
 * **为什么不再为「子代理继承」保留执行行**：那条理由基于旧宿主行为（rc.6 的子代理继承父 preset
 * 工具表、per-child toolFilter 只能收窄）。现网 0.2.2+ 的 `applyChildComposition` 先看
 * `composition.agentPreset`：显式给了子代理 preset 就走 `presets.mount(childCtx, id)` **独立组合**，
 * 只有省略 preset 时才复制父组合。cohub 的派发层默认开启独立子代理 preset（按档位挂
 * `cohub-subagent-*`，见 delegate.ts 的 resolveSkillAgentPreset），所以裁掉主代理的执行行
 * 不会伤到任何正常派出的子代理。
 *
 * **不挂 tool-cordis**：它是全进程单例（改 Cordis 组合本身），团队主代理不该持有。
 */
export function buildTeamPresetPlugins(persona: string, options: BuildTeamPresetPluginsOptions = {}): unknown[] {
  const leadOnly = options.leadOnly === true;
  const dispatchOnly = options.dispatchOnly === true;
  // 团队通常只加载队长 brief，入口和参数约束不能只写在完整技能里。
  const prefix = leadOnly
    ? persona + "\n\n需要查看附件、查证、修改或验证时，直接把任务派给上面列出的队员。"
      + "单项任务也用 delegate_batch：tasks 只放一个元素，如 delegate_batch({tasks:[{skill:队员名,prompt:自包含任务书}]})；"
      + "多项独立任务一次调用放多个元素（需要时加 id 便于对账，如 {id,skill,prompt}）。"
      + "不要用 skill 加载队员指令，它不会启动子代理。验收每项回执，失败项单独处理，不重复派发已完成项。"
      + "\n多步任务由你维护面板，队员只汇报。Timeline 可用时，按系统提供的 Timeline 任务规划指引使用原生 timeline_* 工具并按其要求收尾，本处不重复其用法；"
      + "仅在 Timeline 不可用且有 todo_write 时用它整表更新。面板参数有误时不要重复同一调用，继续派发或验收。只使用当前可见工具。"
    : persona;
  const plugins: unknown[] = [
    { id: "persona", name: "@deepseek-ai/dsh-persona", config: { prefix } },
    {
      id: "delegation-subagents",
      name: "cordis:group",
      group: true,
      config: [
        // 子代理**管理**控制（list_agents / send_message / wait_agent / interrupt_agent）：
        // 纯调度队长同样需要，故无条件保留。
        { id: "tool-subagent-control", name: "@deepseek-ai/dsh-tool-subagent-control" },
        // T3 包B：原生创建入口（subagent / subagent_fork）只给执行型队长。
        // 宿主 dsh-tool-subagent 的模型参数 agent_preset 仅在 preset 行配置 allowedAgentPresets
        // 时启用；纯调度队长的组合里没有它，模型省略 → 宿主按「Omit to inherit the parent
        // agent's current preset」复制父组合，而纯调度父没有执行工具 → 空壳子代理。
        // 因此纯调度队长不注册这两个精确入口，派活统一走 cohub 的 delegate_batch（单任务同样如此）。
        ...(leadOnly
          ? []
          : [
              { id: "tool-subagent", name: "@deepseek-ai/dsh-tool-subagent", config: { provider: "spawn", toolName: "subagent" } },
              { id: "tool-subagent-fork", name: "@deepseek-ai/dsh-tool-subagent", config: { provider: "fork", toolName: "subagent_fork" } },
            ]),
      ],
    },
    { id: "tool-todo", name: "@deepseek-ai/dsh-tool-todo", config: { allowParallelInProgress: true } },
    { id: "tool-jobs", name: "@deepseek-ai/dsh-tool-jobs" },
    // 定时任务（schedule_create / schedule_list / schedule_view / schedule_edit）：
    // 与 `presets/co-orchestrator/agent.cordis.yml` 同位置（紧跟 tool-jobs，官方
    // standard.patch.yml 亦如此）。工具由宿主 `schedule` 服务（@deepseek-ai/dsh-schedule）
    // 驱动——dsh-tool-schedule 是 `ctx.inject(['schedule'], registerScheduleTools)`。
    //
    // **门控（P1）**：只有宿主提供 schedule 服务时才挂这一行。`@deepseek-ai/dsh-tool-schedule`
    // 自 0.3.0-rc.2 才随宿主发布，而本包 engines 仍允许 0.2.2-rc.1；缺包时该行导入失败会让
    // 宿主 `mountPreset` 直接 throw（`audit.failed.length > 0`）→ **整份 preset broken**，
    // 不是「少 4 个工具」。缺省 undefined（离线组装 / 未探测）保留该行，行为不变。
    ...(options.toolSchedule === false
      ? []
      : [{ id: "tool-schedule", name: "@deepseek-ai/dsh-tool-schedule" }]),
    { id: "tool-ask-user", name: "@deepseek-ai/dsh-tool-ask-user" },
    { id: "tool-goal", name: "@deepseek-ai/dsh-tool-goal" },
    { id: "tool-skill", name: "@deepseek-ai/dsh-tool-skill",
      ...(leadOnly && options.excludedSkills ? { config: { excludedSkills: options.excludedSkills } } : {}) },
  ];
  if (leadOnly) plugins.push({ id: "cohub-lead-tools", name: "dsh-cohub/lead-tools" });
  // ── 文件 / 执行工具行按队长类型分流 ──────────────────────────────────────
  // 纯调度队长：只挂只读 read 行（能读子代理交付文件；写 / 搜索 / shell 一律拿不到）。
  // 执行型队长：挂全套执行行（tool-bash / tool-pwsh / tool-fs / tool-fs-search）。
  if (leadOnly) plugins.push(LEAD_READ_FS_LINE);
  else plugins.push(...EXEC_TOOL_LINES);
  // 纯调度队长不挂 tool-web：外部检索一律派 co-librarian（联网档位 cohub-subagent-readonly-net
  // 独立挂 tool-web 且 fetch:true），主代理自己不需要联网工具；执行型队长仍保留。
  if (!dispatchOnly) plugins.push({ id: "tool-web", name: "@deepseek-ai/dsh-tool-web", config: { fetch: false } });
  // ── 上下文压缩组（宿主没有 compaction 服务时由团队预设自带）─────────────────
  // 结构与 `presets/co-orchestrator/agent.cordis.yml` 的 compaction 组对齐
  // （`cordis:group` 的 config 必须是**插件行数组**，见 dsh-agent-preset-registry 的
  //  entryListProblem：`group === true` 时 config 得是 list of plugin rows，不能是映射）。
  //   · compaction-basic：不写 config，采用 DSH 默认（auto true、阈值 0.9 由插件决定）——
  //     cohub 不设置任何压缩参数，压缩策略留给系统自己处理；
  //   · command-compact：手动 `/compact`（该插件无 Config schema，故不写 config）；
  //   · tool-result-pruner：每轮工具结果节流（该插件 CONFIG_KEYS 仅 thresholdChars / headChars / tailChars）。
  // 只 isolate compaction / toolResultPruner 两个服务，**不隔离 tools**：host 层若已挂
  // spill-local / spill-policy，这里只换压缩引擎的隔离域，不会形成双层裁剪。
  // 门控方向：宿主**缺** compaction 服务才注入（0.4.0-rc.2 Web 部署把 host 层三个压缩插件
  // 全部 disabled，改由每个 preset 的 plugins 提供）；宿主已有服务时不重复注入。
  if (options.compaction !== false) {
    plugins.push({
      id: "compaction",
      name: "cordis:group",
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        {
          id: "compaction-basic",
          name: "@deepseek-ai/dsh-compaction-basic",
        },
        { id: "command-compact", name: "@deepseek-ai/dsh-command-compact" },
        {
          id: "tool-result-pruner",
          name: "@deepseek-ai/dsh-compaction-tool-result-pruner",
          config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
        },
      ],
    });
  }
  plugins.push({ id: "skill-filesystem", name: "@deepseek-ai/dsh-skill-filesystem" });
  return plugins;
}

/** 单个团队 → 预设定义（内置团队与用户团队共用同一组装逻辑，避免两套分支漂移） */
/**
 * 单个团队 → 预设定义（内置团队与用户团队共用同一组装逻辑，避免两套分支漂移）。
 *
 * @param allTeams 全量团队快照（用户团队 ∪ 内置团队）：纯调度判定要能按 preset id 反查团队，
 *   只传当前团队会漏掉「用户用 presetId 接管内置团队」的场景。
 */
function buildTeamDef(
  team: TeamPresetSource,
  order: number,
  customRoles: readonly TeamPresetCustomRole[],
  roleOverrides: readonly RoleOverride[] = [],
  allTeams: readonly TeamPresetSource[] = [],
  toolSchedule?: boolean,
  compaction?: boolean,
): CohubPresetDef {
  const teamId = typeof team.id === "string" ? team.id.trim() : "";
  const members = cleanMembers(team);
  // 队长判定与运行时同源（roles.ts 的 resolveTeamLead）：lead 指向队员类型时同样回退
  const lead = resolveTeamLead(team, members, customRoles);
  // 是否纯调度队长：与 lead-guard 共用 roles.ts 的同一判定（团队占用 preset id 时以真实 lead 为准），
  // 避免「运行时拦、preset 放」两套标准。
  const dispatchOnly = isDispatchOnlyPresetId(teamPresetId(team), {
    teams: allTeams.length > 0 ? allTeams : [team],
    customRoles,
    roleOverrides,
  });
  // 纯调度队长（co-orchestrator / co-team-lead，kind=lead）→ 只挂只读 read 行、不挂执行工具行；
  // 执行型队长（回退到成员，如 co-fixer 当 lead）→ 保留执行行，否则队长自己干不了活。
  const leadOnly = resolveRoleKind(lead, customRoles, roleOverrides) === "lead";
  const snapshot = resolveSkillSnapshot({ customRoles, roleOverrides });
  const name = (typeof team.name === "string" && team.name.trim().length > 0 ? team.name.trim() : teamId);
  const description =
    `cohub 团队「${name}」：队长 ${lead || "（未指定）"}，成员 ${members.length > 0 ? members.join(", ") : "（无）"}`;
  return {
    id: teamPresetId(team),
    name,
    description,
    order,
    plugins: buildTeamPresetPlugins(renderTeamPersona(team, members, lead, snapshot), {
      leadOnly, dispatchOnly, toolSchedule, compaction,
      // dsh-tool-skill 会拒绝包含无效名称的配置，不能让旧角色名阻断整个预设。
      excludedSkills: leadOnly ? snapshot.names.filter(name => name !== lead && isSkillName(name)) : undefined,
    }),
  };
}

/**
 * 生成可注册的预设定义：**内置团队 ∪ config.teams**（内置在前）。
 *
 * 合并规则：
 *   · 内置团队先产出，order = `BUILTIN_TEAM_ORDER_BASE + 序号`（40 / 41）；
 *   · 用户团队在后，order = `TEAM_PRESET_ORDER_BASE + 序号`（50 起）；
 *   · **id 冲突时用户优先**：用户团队的预设 id 一旦与内置团队相同（如用户自建 id=dev），
 *     内置该条整体跳过——用户可用同名 id 覆盖内置团队（成员 / 名称 / presetId 全按用户版）；
 *   · 用户团队之间的 id 重复仍按「保留第一个」处理（与改动前一致）。
 *
 * 跳过规则（fail-soft，只 warn 不抛）：团队 id 为空 → 无法推断预设 id。
 * 内置团队不读配置，故「Config.teams 清空」不会让它们消失，只有插件 dispose 才统一卸载。
 */
export function buildTeamPresetDefs(
  config?: TeamPresetConfig,
  logger?: Logger,
  options: { readonly toolSchedule?: boolean; readonly compaction?: boolean } = {},
): CohubPresetDef[] {
  const teams = readList<TeamPresetSource>(config?.teams as never);
  const customRoles = readList<TeamPresetCustomRole>(config?.customRoles as never);
  const roleOverrides = readList<RoleOverride>(config?.roleOverrides as never);
  // 纯调度判定的全量团队快照（用户 ∪ 内置）：判定要按 preset id 反查团队，缺一条就会误判
  const allTeams: readonly TeamPresetSource[] = [...teams, ...BUILTIN_TEAMS];
  const toolSchedule = options.toolSchedule;
  const compaction = options.compaction;

  // ① 用户团队（先算出 id 集合，供 ② 判冲突）
  const userDefs: CohubPresetDef[] = [];
  const used = new Set<string>();
  for (const [index, team] of teams.entries()) {
    const teamId = typeof team?.id === "string" ? team.id.trim() : "";
    if (teamId === "") {
      logger?.warn?.("cohub: teams 中存在缺少 id 的条目，已跳过该团队的预设注册");
      continue;
    }
    const id = teamPresetId(team);
    if (used.has(id)) {
      logger?.warn?.(`cohub: 团队预设 id 重复（${id}），保留第一个团队，跳过团队 ${teamId}`);
      continue;
    }
    used.add(id);
    userDefs.push(buildTeamDef(team, TEAM_PRESET_ORDER_BASE + index, customRoles, roleOverrides, allTeams, toolSchedule, compaction));
  }

  // ② 内置团队（用户优先：id 已被用户占用 → 跳过该条内置团队）
  const builtinDefs: CohubPresetDef[] = [];
  for (const [index, team] of BUILTIN_TEAMS.entries()) {
    const id = teamPresetId(team);
    if (used.has(id)) {
      logger?.info?.(`cohub: 团队 ${team.id} 已被用户配置的同名团队覆盖（预设 id ${id}），跳过内置版本`);
      continue;
    }
    builtinDefs.push(buildTeamDef(team, BUILTIN_TEAM_ORDER_BASE + index, customRoles, roleOverrides, allTeams, toolSchedule, compaction));
  }

  return [...builtinDefs, ...userDefs];
}

// ─────────────────────────────────────────────────────────────────────────────
// 注册表台账与幂等同步
// ─────────────────────────────────────────────────────────────────────────────

/** 单个 id 的台账：指纹 + 宿主 register() 的原始返回值（释放时才用 handleOf 解析形态） */
interface TeamPresetEntry {
  fingerprint: string;
  handle?: unknown;
}

/** 台账挂载键：优先挂在 registry 本体上（跨插件重载 / 包装对象存活），WeakMap 只做只读对象的备份 */
const LEDGER_KEY = Symbol.for("cohub.team-presets.ledger.v1");

/** 每个 agentPresets 注册表各自一份台账（按 registry 隔离，避免多实例串味） */
const stateByRegistry = new WeakMap<object, Map<string, TeamPresetEntry>>();

/** 已经 warn 过「服务不可用」的注册表（1s 轮询下避免刷屏） */
const warnedRegistries = new WeakSet<object>();

/**
 * 取 agentPresets 注册表：走 `reflect.get('agentPresets', false)` 非强校验通道
 * （本插件 inject 里没有该服务，直接读 ctx.agentPresets 在 cordis proxy 下会抛），缺失返回 undefined。
 */
function resolveRegistry(ctx: any): any {
  try {
    const fromReflect = ctx?.reflect?.get?.("agentPresets", false);
    if (fromReflect) return fromReflect;
  } catch {
    /* 老宿主无 reflect：继续走属性直读 */
  }
  try {
    return ctx?.agentPresets;
  } catch {
    return undefined;
  }
}

/**
 * 宿主是否提供 `schedule` 服务（`@deepseek-ai/dsh-schedule`）→ 能否安全挂 tool-schedule 行。
 *
 * 为什么以「服务」为准（而不是「包能否被 require.resolve」）：
 *   · `@deepseek-ai/dsh-tool-schedule` 自身是 `ctx.inject(['schedule'], registerScheduleTools)`，
 *     没有 schedule 服务它一个 `schedule_*` 工具都不会注册 —— 服务在不在与该行有没有用完全等价；
 *   · 包可解析性从**本包**的 node_modules 出发（本包 dev 依赖是 0.2.2-rc.1，没有这个包），
 *     测出来永远是「缺包」，会把 0.4.0-rc.2 的新宿主也误判成旧宿主。
 *
 * 走 `reflect.get(name, false)` 非强校验通道（与 resolveRegistry 同一策略）：本插件 inject 里
 * 没有 schedule，直接读 ctx.schedule 在 cordis proxy 下会抛；拿不到就返回 false（保守不挂行）。
 */
function hostHasScheduleService(ctx: any): boolean {
  try {
    const viaReflect = ctx?.reflect?.get?.("schedule", false);
    if (viaReflect !== undefined && viaReflect !== null) return true;
  } catch {
    /* 老宿主无 reflect：继续走属性直读 */
  }
  try {
    const direct = ctx?.schedule;
    return direct !== undefined && direct !== null;
  } catch {
    return false;
  }
}

/**
 * 宿主是否**已有** `compaction` 服务（`@deepseek-ai/dsh-compaction-basic` 等提供）。
 *
 * 用途：团队预设要不要自带 compaction 组（见 {@link BuildTeamPresetPluginsOptions.compaction}）。
 *   · false（宿主没有该服务，如 0.4.0-rc.2 Web 部署把 host 层压缩插件全部 disabled）
 *     → 团队预设必须自带这一组，否则长会话不压缩；
 *   · true（CLI / base 0.4 或旧宿主 host 层仍生效）→ 不注入，避免两个压缩引擎 + 两次 `/compact`。
 *
 * 判定以**服务存在**为准（不是 `require.resolve`），与 {@link hostHasScheduleService} 同一策略：
 * 服务在不在与「这一组有没有用」等价，而包可解析性从**本包** node_modules 出发，反映不了宿主安装。
 * 走 `reflect.get(name, false)` 非强校验通道：本插件 inject 里没有 compaction，直接读
 * ctx.compaction 在 cordis proxy 下会抛；拿不到就返回 false。
 */
export function hostHasCompactionService(ctx: any): boolean {
  try {
    const viaReflect = ctx?.reflect?.get?.("compaction", false);
    if (viaReflect !== undefined && viaReflect !== null) return true;
  } catch {
    /* 老宿主无 reflect：继续走属性直读 */
  }
  try {
    const direct = ctx?.compaction;
    return direct !== undefined && direct !== null;
  } catch {
    return false;
  }
}

/**
 * 取该 registry 的台账。
 *
 * 先读 registry 本体上的 Symbol 槽（宿主若每次 reflect.get 都返回新包装对象，
 * 或插件被热重载导致模块计时器重建，台账都不会丢），再回退 WeakMap（只读 / 冷冻对象）。
 */
function stateOf(registry: object): Map<string, TeamPresetEntry> {
  const holder = registry as unknown as Record<symbol, unknown>;
  try {
    const attached = holder[LEDGER_KEY];
    if (attached instanceof Map) return attached as Map<string, TeamPresetEntry>;
  } catch {
    /* 只读 proxy：落到 WeakMap */
  }
  let map = stateByRegistry.get(registry);
  if (map === undefined) {
    map = new Map<string, TeamPresetEntry>();
    stateByRegistry.set(registry, map);
    try {
      holder[LEDGER_KEY] = map;
    } catch {
      /* 不可写：只靠本进程 WeakMap */
    }
  }
  return map;
}

/** 团队预设的 id 命名空间前缀（孤儿对账时只清自己这一族，绝不误伤别人的预设） */
const TEAM_PRESET_PREFIX = "cohub-team-";

/**
 * 观测日志（**必须走 console.log**）。
 *
 * 为什么不走 `ctx.logger.info`：宿主在 info 级别默认不把插件日志下发到实例日志文件，
 * 上一版只有 logger.info/warn → 真机「完全没有任何团队对账痕迹」，删不删、
 * 改不改名都无从判断。console.log 直落 stdout，任何宿主版本都看得见。
 */
function log(message: string, ...rest: unknown[]): void {
  try {
    console.log(`[cohub/team-preset] ${message}`, ...rest);
  } catch {
    /* stdout 被关：忽略 */
  }
}

/** 指纹的显式输入（任一字段变化都必须重建；显式列全，防止靠间接字段漏判） */
interface FingerprintMeta {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly members: readonly string[];
  readonly lead: string;
  readonly presetId: string;
}

/**
 * 从预设定义里取 persona 文本（即 `plugins` 里 persona 行的 prefix）。
 *
 * 指纹必须**显式**含它：成员职责（角色 description）变了，def 的 id / name / members 全不变，
 * 只有 persona 里那几行「- 成员：职责」不同。不显式列出就只能靠 `def.plugins` 的深度比较兜住，
 * 一旦 persona 的承载方式调整（例如换行/前缀），指纹就会漏判「职责改了但没重建」。
 */
function presetPersonaOf(def: CohubPresetDef): string {
  for (const line of (def.plugins ?? []) as { id?: unknown; config?: { prefix?: unknown } }[]) {
    if (line?.id === "persona" && typeof line.config?.prefix === "string") return line.config.prefix;
  }
  return "";
}

/**
 * 预设指纹：**id / name / description / members / lead / presetId / persona** + order / plugins 全量参与。
 *
 * 上一版只哈希 `[name, description, order, plugins]`——改名能命中，但 members / lead /
 * presetId 靠 description / persona 间接体现，一旦组装逻辑调整就可能同哈希不同语义；
 * 这里显式列出，改名 / 换队长 / 改成员 / 改 presetId / **改成员职责**一律触发「先 unregister 再 register」。
 */
function fingerprintOf(def: CohubPresetDef, meta?: FingerprintMeta): string {
  return JSON.stringify([
    meta?.id ?? def.id,
    meta?.name ?? def.name,
    meta?.description ?? def.description ?? "",
    meta?.members ?? [],
    meta?.lead ?? "",
    meta?.presetId ?? "",
    presetPersonaOf(def),
    def.order ?? null,
    def.plugins,
  ]);
}

/**
 * 把 `register()` 的返回值统一成「可调用的释放函数」。
 *
 * 宿主版本间返回值不一致：函数式 unregister 句柄 / `{ unregister() }` / `{ dispose() }` / void。
 * 上一版只认 `typeof handle === "function"`，非函数形态就**什么都没存**，
 * 于是删除团队时无句柄可调、改名时旧注册也释放不掉。
 */
function handleOf(value: unknown): (() => unknown) | undefined {
  if (typeof value === "function") return value as () => unknown;
  const obj = value as { unregister?: unknown; dispose?: unknown } | null | undefined;
  if (obj && typeof obj.unregister === "function") return () => (obj.unregister as () => unknown)();
  if (obj && typeof obj.dispose === "function") return () => (obj.dispose as () => unknown)();
  return undefined;
}

/** 枚举注册表里现有的预设 id（宿主 API 未知，尽力而为；拿不到就返回空） */
function enumeratePresetIds(registry: any): string[] {
  const out = new Set<string>();
  const push = (value: unknown) => {
    if (typeof value === "string" && value.length > 0) out.add(value);
    else if (value && typeof (value as { id?: unknown }).id === "string") out.add((value as { id: string }).id);
  };
  try {
    if (registry instanceof Map) for (const key of registry.keys()) push(key);
  } catch {
    /* 忽略 */
  }
  for (const method of ["ids", "list", "keys", "values", "entries"]) {
    try {
      const fn = registry?.[method];
      if (typeof fn !== "function") continue;
      const returned = fn.call(registry);
      if (returned && typeof returned[Symbol.iterator] === "function") {
        for (const item of returned) {
          if (Array.isArray(item)) push(item[0]);
          else push(item);
        }
      }
    } catch {
      /* 宿主该方法签名不同：换下一个 */
    }
  }
  try {
    const presets = registry?.presets;
    if (presets instanceof Map) for (const key of presets.keys()) push(key);
    else if (Array.isArray(presets)) for (const item of presets) push(item);
    else if (presets && typeof presets === "object") for (const key of Object.keys(presets)) push(key);
  } catch {
    /* 忽略 */
  }
  return [...out];
}

/** 是否是「id 重复」错误（宿主文案：Duplicate agent preset） */
function isDuplicateError(error: unknown): boolean {
  return /duplicate/i.test(String((error as { message?: unknown })?.message ?? error ?? ""));
}

/**
 * 释放该 id 的既有注册：优先用台账句柄，其次 registry.get(id).unregister，最后 registry.delete。
 * @returns 是否真的释放了某个东西
 */
function releaseExisting(registry: any, id: string, entry?: TeamPresetEntry): boolean {
  // ① 台账里的原始返回值（函数 / {unregister} / {dispose} 三种形态统一解析）
  const fromLedger = handleOf(entry?.handle);
  if (typeof fromLedger === "function") {
    try {
      fromLedger();
      return true;
    } catch {
      /* 句柄失效：继续走宿主接口 */
    }
  }
  // ② registry.get(id) 返回的条目
  let existing: any;
  try {
    existing = typeof registry?.get === "function" ? registry.get(id) : undefined;
  } catch {
    existing = undefined;
  }
  const fromEntry = handleOf(existing);
  if (typeof fromEntry === "function") {
    try {
      fromEntry();
      return true;
    } catch {
      /* 继续走 ③ */
    }
  }
  // ③ 宿主注册表自身的顶层卸载入口（版本间命名不一：unregister / remove / delete）
  for (const method of ["unregister", "remove", "delete"]) {
    try {
      const fn = registry?.[method];
      if (typeof fn === "function") {
        fn.call(registry, id);
        return true;
      }
    } catch {
      /* 换下一个 */
    }
  }
  return false;
}

/**
 * 团队预设的**幂等同步**（设置页热改配置后由轮询对账调用）。
 *
 * 语义：
 *   · 无 agentPresets 服务 → 同一个 registry 只 warn 一次并返回（不抛）；
 *   · 台账里已注册但本次配置中不存在的 id → unregister（removed）；
 *   · 指纹未变 → 完全跳过（unchanged，不产生任何注册表调用）；
 *   · 新增 → register；指纹变化 → 先 unregister 再 register（updated）；
 *   · 单个团队失败只 warn 并把 id 记到 failed（其余团队继续，且失败不会伪造台账）。
 */
export async function syncTeamPresets(ctx: any, logger: Logger | undefined, config?: TeamPresetConfig): Promise<TeamPresetSyncResult> {
  const result = emptyResult();
  const registry = resolveRegistry(ctx);
  if (!registry || typeof registry.register !== "function") {
    const notice = "cohub: agentPresets 服务不可用，团队预设暂不注册（不影响插件其余能力）";
    if (registry && typeof registry === "object") {
      // 1s 轮询下同一 registry 只提一次，避免刷屏
      if (!warnedRegistries.has(registry)) {
        warnedRegistries.add(registry);
        logger?.info?.(notice);
      }
    } else {
      logger?.warn?.(notice);
    }
    return result;
  }

  const state = stateOf(registry);
  // 定时任务行的门控：只有宿主真的提供 `schedule` 服务才挂 tool-schedule（见 hostHasScheduleService）。
  // 缺包时该行会让宿主 mountPreset 直接 throw → 整份团队 preset broken（不是少 4 个工具）。
  // 探测结果进 def.plugins，也就进指纹：宿主升级 / 换机后插件行变化会自动重建预设。
  const toolSchedule = hostHasScheduleService(ctx);
  // compaction 组的门控（方向与 toolSchedule 相反）：宿主**没有** compaction 服务时必须由团队
  // 预设自带这一组（0.4.0-rc.2 Web 部署把 host 层压缩插件全部 disabled，改由每个 preset 的
  // plugins 提供）；宿主已有服务（CLI / base 0.4 或旧宿主 host 层）则不重复注入。
  // 探测结果同样进 def.plugins → 进指纹：宿主换部署 / 升级后压缩组有无变化会自动重建预设。
  const compaction = !hostHasCompactionService(ctx);
  const defs = buildTeamPresetDefs(config, logger, { toolSchedule, compaction });
  const wanted = new Set(defs.map((def) => def.id));
  // 自定义角色表：指纹里的 lead 判定要与 buildTeamDef 用同一份（含 kind）
  const customRoles = readList<TeamPresetCustomRole>(config?.customRoles as never);
  const sources = new Map<string, TeamPresetSource>();
  for (const team of readList<TeamPresetSource>(config?.teams as never)) {
    if (typeof team?.id !== "string" || team.id.trim().length === 0) continue;
    sources.set(teamPresetId(team), team);
  }
  // 内置团队没有配置来源：成员数从内置表取（日志用）；用户同名覆盖时以 sources 为准。
  const builtinById = new Map<string, TeamPresetSource>(BUILTIN_TEAMS.map((team) => [teamPresetId(team), team]));
  const membersOf = (id: string) => {
    const team = sources.get(id) ?? builtinById.get(id);
    return team === undefined ? 0 : cleanMembers(team).length;
  };

  // ① 团队被删除 → 必须真的调 unregister（优先台账句柄，其次宿主接口）
  for (const [id, entry] of [...state.entries()]) {
    if (wanted.has(id)) continue;
    state.delete(id);
    const released = releaseExisting(registry, id, entry);
    result.removed.push(id);
    log(`unregistered id=${id} reason=removed${released ? "" : " released=false"}`);
  }
  // ①b 台账丢失兜底：注册表里本命名空间内、本次配置里已不存在的孤儿预设也要清掉
  for (const id of enumeratePresetIds(registry)) {
    if (wanted.has(id) || state.has(id) || result.removed.includes(id)) continue;
    if (!id.startsWith(TEAM_PRESET_PREFIX)) continue;
    if (releaseExisting(registry, id)) {
      result.removed.push(id);
      log(`unregistered id=${id} reason=removed(orphan)`);
    }
  }

  // ② 新增 / 更新（改名 / 改成员 / 换队长 / 改 presetId → 先 unregister 再 register）
  for (const def of defs) {
    const meta = sources.get(def.id);
    const fingerprint = fingerprintOf(
      def,
      meta === undefined
        ? undefined
        : {
            id: def.id,
            name: def.name,
            description: def.description ?? "",
            members: cleanMembers(meta),
            lead: resolveTeamLead(meta, cleanMembers(meta), customRoles),
            presetId: teamPresetId(meta),
          },
    );
    const prev = state.get(def.id);
    if (prev !== undefined && prev.fingerprint === fingerprint) {
      result.unchanged.push(def.id);
      continue;
    }
    const updating = prev !== undefined;
    if (updating) {
      state.delete(def.id);
      if (releaseExisting(registry, def.id, prev)) log(`unregistered id=${def.id} reason=renamed`);
    } else {
      // 非本模块登记的旧注册（如上一次 apply）也要先清掉，避免 Duplicate
      releaseExisting(registry, def.id);
    }
    try {
      let registered: unknown;
      try {
        registered = await registry.register(def);
      } catch (error) {
        if (!isDuplicateError(error)) throw error;
        // Duplicate 且释放不掉：说明宿主另有登记，无法保证新 def 生效 → 记 failed，不伪造台账
        if (!releaseExisting(registry, def.id)) throw error;
        registered = await registry.register(def);
      }
      // 存原始返回值（形态解析留到释放时），保证删除 / 改名时一定有东西可调
      state.set(def.id, { fingerprint, handle: registered });
      (updating ? result.updated : result.registered).push(def.id);
      log(`registered id=${def.id} name=${def.name} members=${membersOf(def.id)}`);
    } catch (error) {
      result.failed.push(def.id);
      logger?.warn?.(`cohub: 注册团队预设 ${def.id} 失败（其余团队继续）`, error);
      log(`failed id=${def.id} reason=register-error`);
    }
  }

  if (result.registered.length > 0 || result.updated.length > 0 || result.removed.length > 0) {
    log(`sync changed added=${result.registered.length} removed=${result.removed.length} updated=${result.updated.length}`);
    logger?.info?.(
      `cohub: 团队预设同步 — 新增 ${result.registered.length}（${result.registered.join(", ") || "-"}）` +
        `，更新 ${result.updated.length}（${result.updated.join(", ") || "-"}）` +
        `，注销 ${result.removed.length}（${result.removed.join(", ") || "-"}）`,
    );
  }
  return result;
}

/**
 * 注销本模块注册的全部团队预设（插件 dispose 时调用）。幂等：没有台账直接返回。
 * @returns 实际被 unregister 的 id
 */
export function unregisterTeamPresets(ctx: any, logger?: Logger): string[] {
  const registry = resolveRegistry(ctx);
  if (!registry || typeof registry !== "object") return [];
  const state = stateByRegistry.get(registry);
  if (state === undefined || state.size === 0) return [];
  const removed: string[] = [];
  for (const [id, entry] of [...state.entries()]) {
    state.delete(id);
    try {
      releaseExisting(registry, id, entry);
      removed.push(id);
      log(`unregistered id=${id} reason=disposed`);
    } catch (error) {
      logger?.warn?.(`cohub: 注销团队预设 ${id} 失败（忽略）`, error);
    }
  }
  if (removed.length > 0) logger?.info?.(`cohub: 已注销 ${removed.length} 个团队预设（${removed.join(", ")}）`);
  return removed;
}

/** 当前已登记的团队预设 id（运维排查 / 测试用） */
export function listRegisteredTeamPresets(ctx: any): string[] {
  const registry = resolveRegistry(ctx);
  if (!registry || typeof registry !== "object") return [];
  return [...(stateByRegistry.get(registry)?.keys() ?? [])];
}
