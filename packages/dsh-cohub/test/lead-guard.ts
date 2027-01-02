// dsh-cohub/test/lead-guard.ts —— 主代理工具面兜底（src/lead-guard.ts）的验证
// 用法：node test/lead-guard.ts（node >= 24 类型剥离）；由 scripts/test-all.mjs 自动发现。
//
// 被测语义（五条，缺一不可）：
//   ① 身份判定：只有「纯调度主代理」（co-orchestrator + lead 型团队预设）才裁；
//      执行型队长团队、子代理档位 preset、presetId 取不到 → 一律不裁（不误伤）；
//      **普通 fork（只带 session.header.parentSession）不是子代理，必须照裁**。
//   ② 白名单：LEAD_SCHEDULER_TOOL_ALLOW 是精确名字集合，只含调度工具与只读 read，
//      不含任何写 / 搜索 / 执行工具、不含通配；
//      调度面（delegate / delegate_batch / todo_write / skill / job_* / ask_user_question /
//      目标 / 压缩 / 子代理控制 / present …）一个都不少；
//      **历史会话检索（session_search / session_event_* / session_trace）不在放行集**
//      ——只读排查派 co-explorer，确认要写入才派 co-fixer（拒绝文案必须写清这条分工）。
//   ③ 施加：`restrict({ allow })` 是唯一形态；被拒时按错误里的可裁清单求交集重试；
//      **交集为空也必须下发 `{ allow: [] }`**（白名单空集 = 继承层全裁，绝不放行）。
//   ④ fail-closed：restrict 实在施不上 → 抛 LeadToolGuardError（agent/created 是 serial，
//      抛错即让该主代理建不出来）；且**子代理零影响**（handler 对子代理直接返回，不调 restrict）。
//   ⑤ dispatch 守卫：own 层工具（restrict 裁不到 schema）由 tools.guard 在 dispatch 前拒绝；
//      白名单内工具放行。
//   ⑥ 传输通道：run_code 一律拒绝 —— PTC runtime 支持 await import，能直接加载 node:fs /
//      node:child_process，工具白名单与 dispatch 守卫都够不到传输内部；委派能力由原生
//      delegate / delegate_batch 保留（不能用「run_code 安全」当理由放行）。
//   ⑦ 生命周期：换 preset 的宿主事件是 session/event（agent-preset/selected 只是载荷类型）；
//      切进补裁、切出撤销、只注册一个监听（旧事件名不得再触发同步或残留限制）。
//
// 集成用例（用例 6）用**真实** @deepseek-ai/dsh-tools + dsh-scope 构造 ToolsService 与 agent
// scope（与宿主同一套 restrict/view/guard 实现），验证真实工具视图：只读 read 可见、写工具与
// 命令 / 动态 MCP / 浏览器工具不可见、todo_write 与委派保留、兄弟 agent 不受影响、own 层 schema 限制与守卫拦截。
import { Context } from "@deepseek-ai/cordis";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import ToolRuntime from "@deepseek-ai/dsh-tools";
import { ToolExecutionPipeline, executeToolBatch } from "@deepseek-ai/dsh-tools/pipeline";
import { createScope } from "@deepseek-ai/dsh-scope";
import {
  LEAD_DENIED_WEB_TOOL_NAMES,
  LEAD_DENIED_SESSION_TOOL_NAMES,
  LEAD_DENIED_TRANSPORT_TOOL_NAMES,
  LEAD_EXEC_TOOL_DENY,
  LEAD_SCHEDULER_TOOL_ALLOW,
  LeadToolGuardError,
  applyLeadToolRestriction,
  createLeadGuardHandler,
  installLeadToolGuard,
  isLeadPresetId,
  isLeadToolGuardError,
  isSchedulerToolName,
  leadDenyReason,
} from "../src/lead-guard.ts";

const panelTools = ["todo_write", "timeline_tree", "timeline_tasks", "timeline_read", "timeline_pull", "timeline_reply"];

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}
function group(title: string): void {
  console.log("===== " + title + " =====");
}

/** 构造一个「主代理 agent」桩；restrictImpl 记录收到的 filter，便于断言内容 */
function makeAgent(restrictImpl: (filter: any) => void = () => {}) {
  const calls: any[] = [];
  const guards: Array<(exec: any) => string | undefined> = [];
  const agent: any = {
    session: { header: { id: "s-1" } },
    ctx: {
      tools: {
        restrict(filter: any) {
          calls.push(filter);
          restrictImpl(filter);
        },
        guard(fn: (exec: any) => string | undefined) {
          guards.push(fn);
          return () => {};
        },
      },
    },
  };
  return { agent, calls, guards };
}

/** 构造一个「子代理 agent」桩：origin=subagent（isSubagentSession 的判据） */
function makeChildAgent(restrictImpl: (filter: any) => void = () => {}) {
  const calls: any[] = [];
  const agent: any = {
    session: { header: { id: "child-1", origin: "subagent", parentSession: "s-1" } },
    ctx: {
      tools: {
        restrict(filter: any) {
          calls.push(filter);
          restrictImpl(filter);
        },
        guard() {
          return () => {};
        },
      },
    },
  };
  return { agent, calls };
}

/** 插件 ctx 桩：readComposedPresetId 走 reflect.get("agentPresets") → composedPreset(agent.ctx) */
function makePluginCtx(presetId: string | undefined) {
  const warns: string[] = [];
  return {
    warns,
    reflect: {
      get(name: string) {
        if (name !== "agentPresets") return undefined;
        return {
          composedPreset: () => presetId,
          presetForSession: () => undefined,
        };
      },
    },
    logger: { warn: (...a: any[]) => warns.push(a.map(String).join(" ")), info: () => {} },
  };
}

// ── 用例 1：身份判定 —— 纯调度主代理 ─────────────────────────────────────────
{
  group("用例 1：isLeadPresetId —— 纯调度主代理才裁");
  const snapshot = {
    teams: [
      { id: "dev", name: "开发团队", presetId: "co-orchestrator", members: ["co-fixer"], lead: "co-orchestrator" },
      { id: "writing", name: "写作团队", members: ["co-writer"], lead: "co-orchestrator" },
      { id: "ops", name: "运维团队", members: ["co-fixer"], lead: "co-fixer" },
    ],
    customRoles: [],
    roleOverrides: [],
  };
  check("co-orchestrator → true（内置纯调度主代理）", isLeadPresetId("co-orchestrator", snapshot) === true);
  check("cohub-team-writing → true（lead=co-orchestrator 的团队预设）",
    isLeadPresetId("cohub-team-writing", snapshot) === true);
  check("内置 dev 团队（presetId=co-orchestrator）→ true", isLeadPresetId("co-orchestrator", {}) === true);
  check("不存在的 cohub-team-dev → false（该团队复用 co-orchestrator，不另建预设）",
    isLeadPresetId("cohub-team-dev", snapshot) === false);
  check("cohub-team-ops → false（执行型队长 co-fixer，队长自己要干活）",
    isLeadPresetId("cohub-team-ops", snapshot) === false);
  check("cohub-subagent-readonly → false（子代理档位）", isLeadPresetId("cohub-subagent-readonly", snapshot) === false);
  check("cohub-subagent-write-shell → false（子代理档位）",
    isLeadPresetId("cohub-subagent-write-shell", snapshot) === false);
  check("普通 code preset → false（通用编码代理不是纯调度角色）", isLeadPresetId("code", snapshot) === false);
  check("空 presetId → false（无法判定身份，不做猜测）", isLeadPresetId("", snapshot) === false);
  check("纯空白 presetId → false", isLeadPresetId("   ", snapshot) === false);
  check("team 配置缺失时 co-orchestrator 仍为 true", isLeadPresetId("co-orchestrator") === true);
  const customSnapshot = {
    teams: [{ id: "review", name: "评审团队", members: ["my-lead", "my-auditor"], lead: "my-lead" }],
    customRoles: [
      { name: "my-lead", kind: "lead" as const, tier: "ro" as const },
      { name: "my-auditor", kind: "member" as const, tier: "ro" as const },
    ],
    roleOverrides: [],
  };
  check("自定义 lead 型角色的团队预设 → true",
    isLeadPresetId("cohub-team-review", customSnapshot) === true);
  check("队长不在成员表里 → 回退执行型成员 → false",
    isLeadPresetId("cohub-team-review", {
      ...customSnapshot,
      teams: [{ id: "review", name: "评审团队", members: ["my-auditor"], lead: "my-lead" }],
    }) === false);
}

// ── 用例 2：白名单只含调度工具 + 只读 read ──────────────────────────────────
{
  group("用例 2：LEAD_SCHEDULER_TOOL_ALLOW 的内容边界");
  const allow = new Set(LEAD_SCHEDULER_TOOL_ALLOW);
  const deny = new Set(LEAD_EXEC_TOOL_DENY);
  // 0.31.x 起只读 read 放行给主代理（读子代理交付文件），仍不在执行黑名单；写 / 搜索 / 执行一律不放行
  check("只读 read 在白名单（读子代理交付文件）", allow.has("read"));
  check("只读 read 不在执行黑名单", !deny.has("read"));
  for (const name of ["write", "edit", "apply_patch", "str_replace_editor", "read_image", "glob", "grep", "bash", "pwsh",
    "terminal_open", "terminal_send", "terminal_read", "create_worktree", "office_render", "working_directory"]) {
    check("执行类工具不在白名单：" + name, !allow.has(name));
  }
  check("白名单与执行黑名单零交集", [...allow].every(name => !deny.has(name)));
  check("Timeline 只按精确名称放行", !isSchedulerToolName("timeline_delete") && !isSchedulerToolName("timeline_tasks_extra"));
  check("白名单无通配 / 无前缀许可（不含 * / mcp__ / cohub_）",
    [...allow].every(name => !name.includes("*") && !name.startsWith("mcp__") && !name.startsWith("cohub_")));
  for (const name of [
    "delegate_batch", "delegate_control", ...panelTools, "skill", "ask_user_question",
    "job_list", "job_output", "job_kill", "create_goal", "get_goal", "update_goal",
    // 定时任务（宿主 schedule 服务 + dsh-tool-schedule 注册）：写的是定时条目不是文件，
    // 与 todo_write / 团队任务板同属「记账类」能力，主代理必须放行才能排自己的后续回合。
    "schedule_create", "schedule_edit", "schedule_list", "schedule_view",
    "list_agents", "send_message", "wait_agent", "interrupt_agent", "list_subagent_models",
    "present",
    "compress", "decompress", "search_context", "acp_status", "acp_cache",
  ]) {
    check("调度类工具在白名单：" + name, allow.has(name));
  }
  // 联网检索：主代理**不得**亲自联网（查事实是 co-librarian 的本职）。三处必须同时成立：
  // ① 不在白名单（restrict 会把它裁掉）；② isSchedulerToolName 为 false（dispatch 守卫会拒）；
  // ③ 拒绝文案明确指向 delegate_batch → co-librarian（模型知道下一步该派谁）。
  for (const name of LEAD_DENIED_WEB_TOOL_NAMES) {
    check("联网工具不在白名单：" + name, !allow.has(name));
    check("isSchedulerToolName(" + name + ") → false", isSchedulerToolName(name) === false);
    check("isSchedulerToolName 对带空白的 " + name + " 也不放行", isSchedulerToolName(" " + name + " ") === false);
    const reason = leadDenyReason(name);
    check("拒绝文案指向 delegate → co-librarian：" + name,
      reason.includes("delegate_batch") && reason.includes("co-librarian") && reason.includes("联网"));
    check("拒绝文案不再退化为通用「不在调度白名单内」：" + name, !reason.includes("不在调度白名单内"));
  }
  check("联网拒绝名单恰好是 web_search / web_fetch",
    LEAD_DENIED_WEB_TOOL_NAMES.length === 2
    && LEAD_DENIED_WEB_TOOL_NAMES.includes("web_search") && LEAD_DENIED_WEB_TOOL_NAMES.includes("web_fetch"));
  check("联网拒绝名单与白名单零交集", LEAD_DENIED_WEB_TOOL_NAMES.every(name => !allow.has(name)));
  check("联网工具同时登记在执行黑名单（诊断日志能点出被裁掉的联网工具）",
    LEAD_DENIED_WEB_TOOL_NAMES.every(name => deny.has(name)));
  for (const name of ["workflow", "ralph"]) {
    check("已退役的编排工具不在白名单：" + name, !allow.has(name));
    check("isSchedulerToolName(" + name + ") → false", isSchedulerToolName(name) === false);
  }
  // 历史会话检索：主代理**不得**亲自查会话库（会话历史同样是证据源，不是调度能力）。
  // 三处必须同时成立：① 不在白名单（restrict 裁掉）；② isSchedulerToolName 为 false
  // （dispatch 守卫 / own 层 / 切换窗口一律拒）；③ 拒绝文案写清分工：只读排查 → co-explorer，
  // 确认要写入 → co-fixer。
  for (const name of LEAD_DENIED_SESSION_TOOL_NAMES) {
    check("会话检索工具不在白名单：" + name, !allow.has(name));
    check("isSchedulerToolName(" + name + ") → false", isSchedulerToolName(name) === false);
    check("isSchedulerToolName 对带空白的 " + name + " 也不放行", isSchedulerToolName(" " + name + " ") === false);
    const reason = leadDenyReason(name);
    check("拒绝文案指向 delegate → co-explorer / co-fixer：" + name,
      reason.includes("delegate_batch") && reason.includes("co-explorer") && reason.includes("co-fixer"));
    check("拒绝文案说明分工「只读排查 → 写入才升级」：" + name,
      reason.includes("只读排查") && reason.includes("写入"));
    check("拒绝文案不再退化为通用「不在调度白名单内」：" + name, !reason.includes("不在调度白名单内"));
    check("带空白的 " + name + " 也走会话专属文案（归一化口径一致）",
      leadDenyReason(" " + name + " ").includes("co-explorer")
      && !leadDenyReason(" " + name + " ").includes("不在调度白名单内"));
  }
  check("会话检索拒绝名单恰好是 5 个 session_* 工具",
    LEAD_DENIED_SESSION_TOOL_NAMES.length === 5
    && ["session_search", "session_event_search", "session_event_read", "session_event_trace", "session_trace"]
      .every(name => LEAD_DENIED_SESSION_TOOL_NAMES.includes(name)));
  check("会话检索拒绝名单与白名单零交集", LEAD_DENIED_SESSION_TOOL_NAMES.every(name => !allow.has(name)));
  check("会话检索工具同时登记在执行黑名单（诊断日志能点出被裁掉的 session_* 工具）",
    LEAD_DENIED_SESSION_TOOL_NAMES.every(name => deny.has(name)));
  check("委派 / 结果 / todo 等调度能力不受会话工具收窄影响",
    ["delegate_batch", "todo_write", "skill", "job_list", "job_output", "ask_user_question"]
      .every(name => allow.has(name) && isSchedulerToolName(name)));
  check("兄弟 / 子代理不因本清单被裁（清单只约束主代理白名单，不含 co-* 工具名）",
    LEAD_DENIED_SESSION_TOOL_NAMES.every(name => !name.startsWith("co-")));
  // T3 包B：宿主原生创建入口（subagent / subagent_fork）不得放行——本组合未启用
  // agent_preset 模型参数，省略即继承父组合；纯调度父没有执行工具 → 空壳子代理。
  for (const name of ["subagent", "subagent_fork"]) {
    check("原生创建入口不在白名单：" + name, !allow.has(name));
    check("isSchedulerToolName(" + name + ") → false（非通配，精确拒绝）", isSchedulerToolName(name) === false);
    check("拒绝文案引导 delegate_batch：" + name,
      leadDenyReason(name).includes("delegate_batch") && leadDenyReason(name).includes("纯调度"));
  }
  check("子代理管理控制仍在白名单（list_agents / interrupt_agent）",
    allow.has("list_agents") && allow.has("interrupt_agent") && allow.has("list_subagent_models"));
  check("run_code 不写进白名单（传输通道必须拒绝，不得声称安全）", !allow.has("run_code"));
  check("run_code 在显式拒绝的传输名单里，且与白名单零交集",
    LEAD_DENIED_TRANSPORT_TOOL_NAMES.includes("run_code")
    && LEAD_DENIED_TRANSPORT_TOOL_NAMES.every(name => !allow.has(name)));
  check("isSchedulerToolName(todo_write) → true", isSchedulerToolName("todo_write") === true);
  check("isSchedulerToolName(delegate) → false（0.16.0 移除的单发工具）", isSchedulerToolName("delegate") === false);
  check("isSchedulerToolName(run_code) → false（PTC 传输不是调度工具）",
    isSchedulerToolName("run_code") === false);
  check("isSchedulerToolName 对带空白的 run_code 也不放行", isSchedulerToolName(" run_code ") === false);
  check("isSchedulerToolName(read) → true（只读放行）", isSchedulerToolName("read") === true);
  check("isSchedulerToolName(mcp__x__y) → false", isSchedulerToolName("mcp__x__y") === false);
  check("isSchedulerToolName(browser_click) → false", isSchedulerToolName("browser_click") === false);
}

// ── 用例 3：applyLeadToolRestriction 的施加结果 ─────────────────────────────
{
  group("用例 3：applyLeadToolRestriction —— 白名单施加 / 自愈 / fail-closed");
  {
    const { agent, calls, guards } = makeAgent();
    applyLeadToolRestriction(agent);
    check("一次性施加成功：restrict 被调用一次", calls.length === 1);
    check("filter 是 allow 白名单（不再用 deny 减法）",
      Array.isArray(calls[0]?.allow) && calls[0]?.deny === undefined);
    check("白名单含只读 read，不含 write / grep / pwsh",
      (calls[0]?.allow ?? []).includes("read") && !(calls[0]?.allow ?? []).includes("write")
      && !(calls[0]?.allow ?? []).includes("grep") && !(calls[0]?.allow ?? []).includes("pwsh"));
    check("白名单含 delegate_batch / todo_write / skill",
      ["delegate_batch", "todo_write", "skill"].every(n => (calls[0]?.allow ?? []).includes(n)));
    check("施加成功后挂上 dispatch 守卫", guards.length === 1);
  }
  for (const scope of ["global", "inherited"]) {
    // 两代 DSH 首轮被拒（本 scope 只有部分名字）→ 求交集重试
    let round = 0;
    const seen: any[] = [];
    const { agent } = makeAgent((filter: any) => {
      round++;
      seen.push(filter);
      if (round === 1) {
        throw new Error(`tools.restrict() names unknown ${scope} tools "delegate_batch", "ralph"; known ${scope} tools: todo_write, skill, read`);
      }
    });
    applyLeadToolRestriction(agent);
    check(`${scope} 被拒后自愈重试成功（restrict 共调用 2 次）`, round === 2);
    check(`${scope} 重试的 allow 是与可裁清单的交集（read / todo_write / skill）`,
      JSON.stringify((seen[1]?.allow ?? []).slice().sort()) === JSON.stringify(["read", "skill", "todo_write"]));
  }
  for (const scope of ["global", "inherited"]) {
    // 交集为空 = 本 scope 没有任何白名单工具 → **仍须下发 { allow: [] }** 全裁继承层
    let round = 0;
    const seen: any[] = [];
    const { agent } = makeAgent((filter: any) => {
      round++;
      seen.push(filter);
      if (round === 1) {
        throw new Error(`tools.restrict() names unknown ${scope} tool "delegate_batch"; known ${scope} tools: (none)`);
      }
    });
    let thrown: any;
    try {
      applyLeadToolRestriction(agent);
    } catch (error) {
      thrown = error;
    }
    check(`${scope} 无可裁名字时仍二次下发空白名单（不抛错）`, thrown === undefined && round === 2);
    check(`${scope} 二次下发的 filter 是 { allow: [] }（继承层全裁）`,
      Array.isArray(seen[1]?.allow) && seen[1].allow.length === 0);
  }
  {
    // 被拒且无清单可学 → fail-closed
    const { agent } = makeAgent(() => {
      throw new Error("restrict exploded");
    });
    let thrown: any;
    try {
      applyLeadToolRestriction(agent);
    } catch (error) {
      thrown = error;
    }
    check("无法自愈时抛错（fail-closed）", thrown !== undefined);
    check("错误类型是 LeadToolGuardError", isLeadToolGuardError(thrown) && thrown instanceof LeadToolGuardError);
    check("文案点名 fail-closed 与「主代理工具面兜底」",
      String(thrown?.message ?? "").includes("fail-closed")
      && String(thrown?.message ?? "").includes("主代理工具面兜底"));
  }
  {
    // 拿不到 tools 服务 → fail-closed（不是静默跳过）
    let thrown: any;
    try {
      applyLeadToolRestriction({ session: { header: { id: "s-2" } } });
    } catch (error) {
      thrown = error;
    }
    check("agent.ctx 无 tools 服务时抛错（fail-closed）", isLeadToolGuardError(thrown));
  }
  {
    // dispatch 守卫行为：执行工具拒绝、调度工具放行
    const { agent, guards } = makeAgent();
    applyLeadToolRestriction(agent);
    const guard = guards[0];
    check("guard(read) 放行（只读白名单）", guard?.({ name: "read" }) === undefined);
    check("guard(write) 返回拒绝原因", typeof guard?.({ name: "write" }) === "string");
    check("guard(bash) 返回拒绝原因", typeof guard?.({ name: "bash" }) === "string");
    check("guard(mcp__x__y) 返回拒绝原因", typeof guard?.({ name: "mcp__x__y" }) === "string");
    check("guard(browser_click) 返回拒绝原因", typeof guard?.({ name: "browser_click" }) === "string");
    check("guard(todo_write) 放行", guard?.({ name: "todo_write" }) === undefined);
    check("guard(delegate_batch) 放行", guard?.({ name: "delegate_batch" }) === undefined);
    check("guard(delegate) 被拒（0.16.0 移除的单发工具不在白名单）", typeof guard?.({ name: "delegate" }) === "string");
    let runCodeExecuted = 0;
    const runCodeReason = guard?.({ name: "run_code" });
    if (runCodeReason === undefined) runCodeExecuted++;
    check("guard(run_code) 被拒（PTC 传输可用 await import，绕过白名单）",
      typeof runCodeReason === "string" && runCodeReason.includes("node:fs"));
    check("run_code 被拒后不会执行", runCodeExecuted === 0);
    check("重复施加不重复挂守卫（幂等）", (() => { applyLeadToolRestriction(agent); return guards.length === 1; })());
  }
}

// ── 用例 4：handler 只命中主代理，子代理零影响 ──────────────────────────────
{
  group("用例 4：createLeadGuardHandler —— 主代理裁、子代理不裁");
  {
    const ctx = makePluginCtx("co-orchestrator");
    const { agent, calls } = makeAgent();
    const onCreated = createLeadGuardHandler(ctx as any, () => ({ teams: [], customRoles: [], roleOverrides: [] }));
    onCreated({ agent, source: "startup" });
    check("主代理（co-orchestrator）触发 restrict", calls.length === 1);
  }
  {
    // 普通 fork：只带 parentSession 血缘，但 origin/delegationDepth 都没有 → 不是子代理，必须裁
    const ctx = makePluginCtx("co-orchestrator");
    const { agent, calls } = makeAgent();
    agent.session.header.parentSession = "root-session";
    const onCreated = createLeadGuardHandler(ctx as any, () => ({ teams: [], customRoles: [], roleOverrides: [] }));
    onCreated({ agent, source: "startup" });
    check("普通 fork（仅 header.parentSession）被裁（不再误判为子代理）", calls.length === 1);
  }
  {
    // 真子代理：origin=subagent，即使 presetId 判成 lead，也必须直接返回
    const ctx = makePluginCtx("co-orchestrator");
    const { agent, calls } = makeChildAgent();
    const onCreated = createLeadGuardHandler(ctx as any, () => ({ teams: [], customRoles: [], roleOverrides: [] }));
    onCreated({ agent, source: "startup" });
    check("子代理（origin=subagent）完全不触发 restrict", calls.length === 0);
  }
  {
    // 真子代理：delegationDepth=1（无 origin）
    const ctx = makePluginCtx("co-orchestrator");
    const { agent, calls } = makeAgent();
    agent.session.header.delegationDepth = 1;
    const onCreated = createLeadGuardHandler(ctx as any, () => ({ teams: [], customRoles: [], roleOverrides: [] }));
    onCreated({ agent, source: "startup" });
    check("子代理（delegationDepth=1）完全不触发 restrict", calls.length === 0);
  }
  {
    // 非 lead 型主代理（如普通 code preset / 执行型队长团队）→ 不裁
    const ctx = makePluginCtx("cohub-subagent-write-shell");
    const { agent, calls } = makeAgent();
    const onCreated = createLeadGuardHandler(ctx as any, () => ({ teams: [], customRoles: [], roleOverrides: [] }));
    onCreated({ agent, source: "startup" });
    check("非纯调度 preset 不触发 restrict（不误伤执行型代理）", calls.length === 0);
  }
  {
    // presetId 取不到 → 不裁
    const ctx = makePluginCtx(undefined);
    const { agent, calls } = makeAgent();
    const onCreated = createLeadGuardHandler(ctx as any, () => ({ teams: [], customRoles: [], roleOverrides: [] }));
    onCreated({ agent, source: "startup" });
    check("presetId 取不到时不裁（不做猜测）", calls.length === 0);
  }
  {
    // 团队预设 + 热改快照：同一 handler，快照变化后判定随之变化
    const ctx = makePluginCtx("cohub-team-review");
    const snapshotA = { teams: [{ id: "review", name: "评审", members: ["co-oracle"], lead: "co-oracle" }], customRoles: [], roleOverrides: [] };
    let snapshot: any = snapshotA;
    const onCreated = createLeadGuardHandler(ctx as any, () => snapshot);
    const first = makeAgent();
    onCreated({ agent: first.agent, source: "startup" });
    check("执行型队长团队（co-oracle 当 lead）→ 不裁", first.calls.length === 0);
    snapshot = { ...snapshotA, teams: [{ id: "review", name: "评审", members: ["co-oracle"], lead: "co-orchestrator" }] };
    const second = makeAgent();
    onCreated({ agent: second.agent, source: "startup" });
    check("快照热改为 lead 型队长后 → 下一次创建即裁", second.calls.length === 1);
  }
}

// ── 用例 5：installLeadToolGuard 的能力探测与卸载 ──────────────────────────
{
  group("用例 5：installLeadToolGuard —— 事件总线能力探测 + 卸载");
  {
    const warnLogs: string[] = [];
    const stubCtx: any = { logger: { warn: (m: string) => warnLogs.push(m), info: () => {} } };
    let off: any;
    let thrown: any;
    try {
      off = installLeadToolGuard(stubCtx, () => ({ teams: [], customRoles: [], roleOverrides: [] }));
    } catch (error) {
      thrown = error;
    }
    check("无 ctx.on 时不抛错（兜底是增强，不得拖垮插件挂载）", thrown === undefined);
    check("无 ctx.on 时打 warn 说明降级", warnLogs.some((l) => l.includes("主代理工具面兜底降级为关闭")));
    check("降级时返回可调用的卸载函数", typeof off === "function");
    off();
  }
  {
    const handlers: Array<{ name: string; fn: (p: any) => void }> = [];
    const state = { disposed: false };
    const ctx: any = {
      on(name: string, fn: (p: any) => void) {
        handlers.push({ name, fn });
        return () => { state.disposed = true; };
      },
      logger: { warn: () => {}, info: () => {} },
      reflect: { get: () => ({ composedPreset: () => "co-orchestrator", presetForSession: () => undefined }) },
    };
    const off = installLeadToolGuard(ctx, () => ({ teams: [], customRoles: [], roleOverrides: [] }));
    const subscribed = handlers.map((h) => h.name);
    check("只订阅 agent/created + session/event，不订阅载荷类型 agent-preset/selected",
      subscribed.includes("agent/created") && subscribed.includes("session/event")
      && !subscribed.includes("agent-preset/selected"));
    check("session/event 只注册一个监听（不重复注册）",
      subscribed.filter((name) => name === "session/event").length === 1);
    const { agent, calls } = makeAgent();
    handlers.find((h) => h.name === "agent/created")?.fn({ agent, source: "startup" });
    check("事件到达时主代理被裁", calls.length === 1);
    off();
    check("卸载函数调用后注销监听", state.disposed);
  }
}

// ── 用例 6：真实 ToolsService 集成（restrict/view/guard 真实现） ─────────────
{
  group("用例 6：真实 dsh-tools 视图 —— 执行工具消失、调度保留、迟到 MCP 不可见");
  const tick = () => new Promise<void>((done) => setImmediate(done));
  const mkTool = (name: string) => ({
    name,
    description: name,
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "object" }, render: () => ({ type: "text", text: "ok" }) },
    async execute() { return {}; },
  });
  const ctx = new Context();
  ctx.plugin(SystemPrompt);
  ctx.plugin(ToolRuntime);
  await tick();
  await tick();
  const globalToolNames = ["read", "write", "edit", "bash", "pwsh", "mcp__demo__search", "browser_click",
    "delegate_batch", "todo_write", "skill", "ask_user_question",
    // 宿主全局注册的会话检索工具：主代理视图必须被裁掉，兄弟 agent 不受影响
    "session_search", "session_event_search", "session_event_read", "session_event_trace", "session_trace"];
  for (const name of globalToolNames) (ctx as any).tools.register(mkTool(name));

  const lead: any = { id: "lead-int", session: { header: { id: "lead-int" } } };
  const sibling: any = { id: "sibling-int", session: { header: { id: "sibling-int" } } };
  let leadTools: any;
  let siblingTools: any;
  let applyError: unknown;
  (ctx as any).inject(["tools"], (loopCtx: any) => {
    const leadScope = createScope(loopCtx, lead);
    lead.ctx = leadScope.ctx;
    try {
      applyLeadToolRestriction(lead);
      leadTools = lead.ctx.tools;
    } catch (error) {
      applyError = error;
    }
    // 兄弟 agent（独立根 scope）：不施加，用于验证 zero 泄漏
    const siblingScope = createScope(loopCtx, sibling);
    sibling.ctx = siblingScope.ctx;
    siblingTools = sibling.ctx.tools;
  });
  await tick();

  check("真实 tools 服务下施加不抛错", applyError === undefined);
  const namesOf = (tools: any, agent: any): string[] => tools.schemas(agent).map((schema: any) => schema.name);
  const leadNames: string[] = leadTools === undefined ? [] : namesOf(leadTools, lead);
  check("只读 read 可见；写工具不可见：write / edit",
    leadNames.includes("read") && !leadNames.includes("write") && !leadNames.includes("edit"));
  check("命令工具不可见：bash / pwsh", !leadNames.includes("bash") && !leadNames.includes("pwsh"));
  check("动态 MCP 不可见：mcp__demo__search", !leadNames.includes("mcp__demo__search"));
  check("浏览器 / 侧栏工具不可见：browser_click", !leadNames.includes("browser_click"));
  check("会话检索工具不可见：session_search / session_event_* / session_trace（真实 restrict 生效）",
    LEAD_DENIED_SESSION_TOOL_NAMES.every(name => !leadNames.includes(name)));
  check("会话检索工具在兄弟 agent 视图里仍可见（restrict 只裁主代理 scope）",
    LEAD_DENIED_SESSION_TOOL_NAMES.every(name => namesOf(siblingTools, sibling).includes(name)));
  check("调度保留：delegate_batch / todo_write / skill / ask_user_question",
    ["delegate_batch", "todo_write", "skill", "ask_user_question"].every(n => leadNames.includes(n)));
  check("全局视图未被污染（read 仍在）", namesOf((ctx as any).tools, undefined).includes("read"));
  check("兄弟 agent 仍可见 read / bash（restrict 不跨 scope 泄漏）",
    namesOf(siblingTools, sibling).includes("read") && namesOf(siblingTools, sibling).includes("bash"));

  // 施加之**后**才注册的全局 MCP（迟到 MCP）：白名单天然覆盖
  (ctx as any).tools.register(mkTool("mcp__late__tool"));
  check("迟注册 MCP（restrict 之后注册）仍不可见", !namesOf(leadTools, lead).includes("mcp__late__tool"));

  // own 层工具：restrict 裁不到 schema（已知宿主限制），但 dispatch 守卫拒绝执行
  leadTools.register(mkTool("own_exec"));
  check("own 层工具 schema 仍可见（宿主限制，无法物理隐藏）", namesOf(leadTools, lead).includes("own_exec"));
  check("own 层工具被 dispatch 守卫拒绝", typeof leadTools.checkGuards({ name: "own_exec", agent: lead }) === "string");
  check("调度工具不被 dispatch 守卫拒绝", leadTools.checkGuards({ name: "todo_write", agent: lead }) === undefined);

  // 空白名单语义：合法且继承层全裁
  const empty: any = { id: "empty-int", session: { header: { id: "empty-int" } } };
  let emptyNames: string[] = [];
  (ctx as any).inject(["tools"], (loopCtx: any) => {
    const scope = createScope(loopCtx, empty);
    empty.ctx = scope.ctx;
    try {
      empty.ctx.tools.restrict({ allow: [] });
      emptyNames = namesOf(empty.ctx.tools, empty);
    } catch {
      emptyNames = ["<error>"];
    }
  });
  await tick();
  check("restrict({ allow: [] }) 合法且视图为空", emptyNames.length === 0);
}

// ── 用例 7：生命周期同步 —— 存量热挂 / 两向换 preset / 卸载撤销 / 插件级守卫 ──
{
  group("用例 7：生命周期 —— 存量热挂、两向换 preset、卸载撤销、插件级 guard");

  const presetOf = new Map<any, string>();
  const liveAgents: any[] = [];
  /** 事件桩：按事件名注册监听 + emit（模拟宿主总线，用于断言「注册了哪个事件名」） */
  const handlers = new Map<string, Array<(...args: any[]) => void>>();
  const subscribedNames: string[] = [];
  const offs: string[] = [];
  const disposers = { restrict: 0, guard: 0, plugin: 0 };
  const pluginGuards: Array<(exec: any) => string | undefined> = [];

  /** 可控 agent：ctx 同时是 preset 查表键；restrict/guard 返回可观测 disposer */
  const makeTracked = (id: string, preset: string, origin?: string) => {
    const calls: any[] = [];
    const agent: any = { id, session: { header: origin === undefined ? { id } : { id, origin } } };
    agent.ctx = {
      tools: {
        restrict(filter: any) {
          calls.push(filter);
          return () => { disposers.restrict++; };
        },
        guard() {
          return () => { disposers.guard++; };
        },
      },
    };
    presetOf.set(agent.ctx, preset);
    liveAgents.push(agent);
    return {
      agent,
      calls,
      setPreset: (next: string) => { presetOf.set(agent.ctx, next); },
    };
  };

  // 存量：一个已在运行的纯调度主代理（插件热挂补裁）+ 一个执行型会话（不得误裁）
  const existingLead = makeTracked("s-live-lead", "co-orchestrator");
  const existingExec = makeTracked("s-live-exec", "co-fixer");

  const emit = (name: string, ...args: any[]): void => {
    for (const fn of handlers.get(name) ?? []) fn(...args);
  };
  const created = (payload: any): void => emit("agent/created", payload);
  /** 宿主真实链路：session.append("agent-preset/selected") → Session 广播全局 session/event */
  const presetSelected = (sessionId: string): void =>
    emit("session/event", { id: sessionId }, { type: "agent-preset/selected", payload: { sessionId } });

  const pluginTools = {
    guard(fn: (exec: any) => string | undefined) {
      pluginGuards.push(fn);
      return () => { disposers.plugin++; };
    },
  };
  const ctx: any = {
    on(name: string, fn: (...args: any[]) => void) {
      subscribedNames.push(name);
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
      return () => {
        offs.push(name);
        handlers.set(name, (handlers.get(name) ?? []).filter((item) => item !== fn));
      };
    },
    reflect: {
      get(name: string) {
        if (name === "agentPresets") {
          return {
            composedPreset: (agentCtx: any) => presetOf.get(agentCtx) ?? "",
            presetForSession: () => undefined,
          };
        }
        if (name === "agents") return { list: () => liveAgents };
        if (name === "tools") return pluginTools;
        return undefined;
      },
    },
    logger: { warn: () => {}, info: () => {} },
  };

  const snapshot = { teams: [], customRoles: [], roleOverrides: [] };
  const off = installLeadToolGuard(ctx, () => snapshot as any);

  check("存量热挂：安装时扫描 agents.list，已开着的纯调度主代理被补裁", existingLead.calls.length === 1);
  check("存量热挂：执行型会话不被误裁", existingExec.calls.length === 0);
  check("订阅 agent/created 与 session/event，且不订阅载荷类型 agent-preset/selected",
    subscribedNames.includes("agent/created") && subscribedNames.includes("session/event")
    && !subscribedNames.includes("agent-preset/selected"));
  check("session/event 只注册一个监听（不重复注册）",
    subscribedNames.filter((name) => name === "session/event").length === 1);
  check("插件级 tools.guard 已安装", pluginGuards.length === 1);

  const pluginGuard = pluginGuards[0]!;

  // ① 执行型 → 纯调度（空白会话换预设：宿主只发 selected，不重发 created）
  const switchedUp = makeTracked("s-switch-up", "co-fixer");
  check("执行型新会话初始不裁", switchedUp.calls.length === 0);
  switchedUp.setPreset("co-orchestrator");
  presetSelected("s-switch-up");
  check("执行→纯调度：session/event 里的 agent-preset/selected 补裁（无需 created）", switchedUp.calls.length === 1);

  // ② 纯调度 → 执行型（切出必须撤销旧限制，否则执行型代理被误裁）
  const restrictBefore = disposers.restrict;
  const guardBefore = disposers.guard;
  switchedUp.setPreset("co-fixer");
  presetSelected("s-switch-up");
  check("纯调度→执行：撤销 restrict 限制", disposers.restrict === restrictBefore + 1);
  check("纯调度→执行：撤销 per-agent dispatch 守卫", disposers.guard === guardBefore + 1);
  check("撤销后不再重复施加（切出后视图已恢复）", switchedUp.calls.length === 1);

  // ③ 幂等：重复生命周期事件不叠加 layer / 守卫
  const idem = makeTracked("s-idem", "co-orchestrator");
  created({ agent: idem.agent, source: "startup" });
  created({ agent: idem.agent, source: "startup" });
  presetSelected("s-idem");
  check("重复生命周期事件只施加一次（幂等）", idem.calls.length === 1);

  // ④ 普通 fork 照裁；真实子代理不裁
  const forked = makeTracked("s-fork", "co-orchestrator");
  (forked.agent.session.header as any).parentSession = "s-root";
  created({ agent: forked.agent, source: "fork" });
  check("普通 fork（只带 parentSession）照裁", forked.calls.length === 1);
  const child = makeTracked("s-child", "co-orchestrator", "subagent");
  created({ agent: child.agent, source: "subagent" });
  check("真实子代理（origin=subagent）不裁", child.calls.length === 0);

  // ⑤ 旧事件名兼容：宿主只发 session/event，桩里同时模拟旧的 agent-preset/selected 事件名 ——
  //    实现若还在监听它，就会重复 sync / 撤销，这里断言完全无效（只注册 session/event）
  const legacy = makeTracked("s-legacy", "co-orchestrator");
  created({ agent: legacy.agent, source: "startup" });
  const legacyRestrict = disposers.restrict;
  legacy.setPreset("co-fixer");
  emit("agent-preset/selected", { sessionId: "s-legacy" }, { type: "agent-preset/selected" });
  check("旧事件名不再被订阅：不触发任何同步（无残留副作用）",
    legacy.calls.length === 1 && disposers.restrict === legacyRestrict);
  presetSelected("s-legacy");
  check("切出仍由 session/event 生效：撤销旧限制且不重复施加",
    disposers.restrict === legacyRestrict + 1 && legacy.calls.length === 1);

  // ⑥ 插件级守卫：own 层被拒且函数未执行；白名单 / 执行型 / 子代理放行
  let executed = 0;
  const dispatch = (exec: any) => {
    const reason = pluginGuard(exec);
    if (reason === undefined) executed++;
    return reason;
  };
  check("own 层工具在纯调度主代理上被拒（函数未执行）",
    typeof dispatch({ name: "own_exec", agent: existingLead.agent }) === "string" && executed === 0);
  check("todo_write 放行", dispatch({ name: "todo_write", agent: existingLead.agent }) === undefined);
  check("delegate_batch 放行",
    dispatch({ name: "delegate_batch", agent: existingLead.agent }) === undefined);
    // 0.16.0：delegate 单发工具已移除，只剩 delegate_batch 一个派发入口
  const runCodeExecuted = executed;
  check("run_code 传输被拒（await import 可触达 node:fs / node:child_process）",
    typeof dispatch({ name: "run_code", agent: existingLead.agent }) === "string");
  check("run_code 被拒后函数未执行", executed === runCodeExecuted);
  check("执行型会话的工具照常放行", dispatch({ name: "own_exec", agent: existingExec.agent }) === undefined);
  check("子代理工具照常放行", dispatch({ name: "own_exec", agent: child.agent }) === undefined);
  check("无 agent 的执行请求放行（不误裁）", pluginGuard({ name: "own_exec" }) === undefined);

  // ⑦ 卸载：监听、全局钩子、存量限制一起撤销（台账可遍历）
  const restrictTotal = disposers.restrict;
  const guardTotal = disposers.guard;
  off();
  check("卸载注销两个生命周期监听（agent/created + session/event）",
    offs.includes("agent/created") && offs.includes("session/event"));
  check("卸载撤销插件级 tools.guard", disposers.plugin === 1);
  check("卸载撤销所有存量 agent 的限制（遍历台账）",
    disposers.restrict === restrictTotal + 3 && disposers.guard === guardTotal + 3);
}

// ── 用例 8：全局守卫安装失败必须可见（不得静默无钩子） ──────────────────────
{
  group("用例 8：tools.guard 安装失败 → fail-closed");
  const failingCtx: any = {
    on: () => () => {},
    reflect: {
      get(name: string) {
        if (name === "tools") return { guard() { throw new Error("boom: guard install failed"); } };
        if (name === "agents") return { list: () => [] };
        return undefined;
      },
    },
    logger: { warn: () => {}, info: () => {} },
  };
  let thrown: any;
  try {
    installLeadToolGuard(failingCtx, () => ({ teams: [], customRoles: [], roleOverrides: [] }));
  } catch (error) {
    thrown = error;
  }
  check("guard 安装抛错 → 抛出 LeadToolGuardError（不静默降级）", isLeadToolGuardError(thrown));
}

// ── 用例 9：真实工具流水线 —— 插件 guard 安装 + executeToolBatch 真实派发 ──────
// 边界说明：本用例的 Context / SystemPrompt / ToolRuntime / createScope / ToolExecutionPipeline /
// executeToolBatch 与 restrict / view / checkGuards 全部是 @deepseek-ai/dsh-tools 0.2.2-rc.1 真实实现，
// 被调用工具的**工作体是桩**（只计数 + 返回常量），不涉及原生 executor、AgentLoop 或 GUI。
// run_code 只作为无害工具名断言（真实注册会抛 reserved，故只断言「视图没有 + 派发被拒」）。
{
  group("用例 9：真实 pipeline 派发 —— 白名单放行、越权拒绝、own 层工作体零执行");
  const tick = () => new Promise<void>((done) => setImmediate(done));
  const hits: Record<string, number> = {};
  const mkTool = (name: string) => ({
    name,
    description: name,
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "object" }, render: () => ({ type: "text", text: "ok" }) },
    async execute() {
      hits[name] = (hits[name] ?? 0) + 1;
      return {};
    },
  });

  const ctx = new Context();
  ctx.plugin(SystemPrompt);
  ctx.plugin(ToolRuntime);
  await tick();
  await tick();
  const scheduled = [...panelTools, "delegate_batch"];
  const globalNames = ["read", "bash", "mcp__demo__search", "subagent", "timeline_delete", ...scheduled,
    // 宿主全局注册的会话检索工具：同样必须被真实 restrict layer 裁出主代理视图
    "session_search", "session_trace"];
  for (const name of globalNames) (ctx as any).tools.register(mkTool(name));

  const lead: any = { id: "lead-pipe", session: { header: { id: "lead-pipe" } } };
  const sibling: any = { id: "sibling-pipe", session: { header: { id: "sibling-pipe" } } };
  let leadTools: any;
  let siblingTools: any;
  let pipeline: any;
  (ctx as any).inject(["tools"], (loopCtx: any) => {
    const leadScope = createScope(loopCtx, lead);
    lead.ctx = leadScope.ctx;
    leadTools = lead.ctx.tools;
    // 正对照：独立根 scope 的兄弟 agent，不裁
    const siblingScope = createScope(loopCtx, sibling);
    sibling.ctx = siblingScope.ctx;
    siblingTools = sibling.ctx.tools;
    pipeline = new ToolExecutionPipeline(loopCtx, {});
  });
  await tick();

  // 包装 ctx：cordis 的 ctx.reflect 是内建对象，赋值会破坏内部 tracker（实测 TypeError），
  // 故只提供 installLeadToolGuard 需要的读面（tools / agents / agentPresets）与 logger。
  const presetOf = new Map<any, string>([[lead.ctx, "co-orchestrator"], [sibling.ctx, "co-fixer"]]);
  const warnings: string[] = [];
  const guardCtx: any = {
    on: (...args: any[]) => (ctx as any).on(...args),
    reflect: {
      get(name: string) {
        if (name === "tools") return (ctx as any).tools;
        if (name === "agents") return { list: () => [lead, sibling] };
        if (name === "agentPresets") {
          return {
            composedPreset: (agentCtx: any) => presetOf.get(agentCtx) ?? "",
            presetForSession: () => undefined,
          };
        }
        return undefined;
      },
    },
    logger: { warn: (message: string) => warnings.push(message), info: () => {} },
  };
  const off = installLeadToolGuard(guardCtx, () => ({ teams: [], customRoles: [], roleOverrides: [] }));
  await tick();

  const namesOf = (tools: any, agent: any): string[] => tools.schemas(agent).map((schema: any) => schema.name);
  const leadNames: string[] = namesOf(leadTools, lead);
  const leadExpected = ["read", ...scheduled];
  check("真实视图：主代理只有面板工具、一种委派工具与只读 read",
    leadNames.length === leadExpected.length && leadExpected.every((name) => leadNames.includes(name)));
  check("真实视图：全局 read 在主代理视图（只读放行）", leadNames.includes("read"));
  check("真实视图：任意 MCP（mcp__demo__search）不在主代理视图", !leadNames.includes("mcp__demo__search"));
  check("真实视图：原生 subagent 不在主代理视图", !leadNames.includes("subagent"));
  check("真实视图：run_code 不在主代理视图", !leadNames.includes("run_code"));
  check("白名单收窄有且仅有一条告警（宿主未注册的名字被解析剔除，不静默放行）",
    warnings.length === 1 && (warnings[0] ?? "").includes(`收窄为 ${scheduled.length + 1} 项`));

  // own 层工具：restrict 裁不到 own 层 schema（宿主已知限制），只能靠 dispatch 守卫拦；这里走真实 pipeline
  leadTools.register(mkTool("own_exec"));
  siblingTools.register(mkTool("own_ok"));
  check("own 层工具真实存在于主代理视图（故必须由 dispatch 守卫兜底）", namesOf(leadTools, lead).includes("own_exec"));

  const signal = new AbortController().signal;
  const call = (id: string, name: string) => ({ type: "tool-call", id, name, arguments: "{}" });
  const run = async (agent: any, calls: any[]): Promise<Array<{ id: string; err: boolean; text: string }>> => {
    const batch = await executeToolBatch({ calls, signal, agent }, pipeline, () => 4);
    return batch.results.map((item: any) => ({
      id: item.callId,
      err: item.result.isError === true,
      text: String(item.result.content?.[0]?.text ?? ""),
    }));
  };

  const allowed = await run(lead, scheduled.map(name => call(`allowed-${name}`, name)));
  check("真实 pipeline 允许六种任务面板工具和一种委派工具",
    allowed.length === scheduled.length && allowed.every((item) => !item.err));
  check("白名单调用真实执行到工作体（计数各 1）",
    scheduled.every(name => hits[name] === 1));

  // 只读 read 自 0.31.x 起放行：主代理可直接读子代理交付文件
  const readRun = await run(lead, [call("read-ok", "read")]);
  check("真实 pipeline 放行只读 read（白名单内，工作体被执行）",
    readRun[0]?.err === false && hits["read"] === 1);

  const denied = await run(lead, [
    call("e", "mcp__demo__search"), call("f", "subagent"),
    call("g", "run_code"), call("h", "own_exec"), call("k", "session_search"), call("l", "session_trace"),
  ]);
  check("真实 pipeline 拒绝任意 MCP", denied[0]?.err === true && denied[0]?.text.includes("cohub:"));
  check("真实 pipeline 拒绝原生 subagent", denied[1]?.err === true && denied[1]?.text.includes("cohub:"));
  check("真实 pipeline 拒绝 run_code 传输通道", denied[2]?.err === true && denied[2]?.text.includes("传输通道"));
  check("真实 pipeline 拒绝 own 层越权入口（own_exec 已注册、schema 可见，仍被守卫拒绝）",
    denied[3]?.err === true && denied[3]?.text.includes("不在调度白名单内"));
  check("真实 pipeline 拒绝会话检索（session_search / session_trace），文案指向 co-explorer / co-fixer",
    denied[4]?.err === true && denied[5]?.err === true
    && denied[4]?.text.includes("co-explorer") && denied[4]?.text.includes("co-fixer")
    && denied[5]?.text.includes("co-explorer"));
  check("会话检索拒绝文案不退化为通用「不在调度白名单内」（说明走了专属分支）",
    !(denied[4]?.text ?? "").includes("不在调度白名单内") && (denied[4]?.text ?? "").includes("会话"));
  check("被拒调用一个都没进工作体（own_exec / subagent / session_search 计数均为 0）",
    (hits["own_exec"] ?? 0) === 0 && (hits["subagent"] ?? 0) === 0
    && (hits["session_search"] ?? 0) === 0 && (hits["session_trace"] ?? 0) === 0);

  // 正对照：同一真实 pipeline 上，兄弟 agent 的 own 层与执行类工具照常走到工作体
  const siblingRun = await run(sibling, [call("i", "own_ok"), call("j", "read"), call("k", "session_search")]);
  check("正对照：兄弟 agent 的 own 层工具通过真实 pipeline 执行",
    siblingRun[0]?.err === false && hits["own_ok"] === 1);
  check("正对照：兄弟 agent 的 read 通过真实 pipeline 执行（证明非所有调用都在 guard 前失败）",
    siblingRun[1]?.err === false && hits["read"] === 2);
  check("正对照：兄弟 agent（co-fixer）仍可按自己 scope 使用会话检索（收窄只作用于主代理）",
    siblingRun[2]?.err === false && hits["session_search"] === 1);

  off();
  await tick();
  const restored: string[] = namesOf(leadTools, lead);
  check("卸载后主代理视图恢复（read / bash / own_exec 回归，撤销真实 restrict layer）",
    restored.includes("read") && restored.includes("bash") && restored.includes("own_exec"));
}

console.log("");
console.log(`===== 汇总：PASS ${pass}，FAIL ${fail}（共 ${pass + fail} 个用例） =====`);
process.exit(fail === 0 ? 0 : 1);
