import type { Plugin } from '@opencode-ai/plugin';
import type { AgentConfig } from '@opencode-ai/sdk';
import { ORCHESTRATOR_PROMPT } from './prompts/orchestrator';
import { ORCHESTRATOR_GPT_PROMPT } from './prompts/orchestrator-gpt';
import { ORACLE_PROMPT } from './prompts/oracle';
import { LIBRARIAN_PROMPT } from './prompts/librarian';
import { EXPLORER_PROMPT } from './prompts/explorer';
import { DESIGNER_PROMPT } from './prompts/designer';
import { FIXER_PROMPT } from './prompts/fixer';
import { OBSERVER_PROMPT } from './prompts/observer';
import { COUNCIL_PROMPT } from './prompts/council';
import { RULE_USER_PROMPT } from './prompts/rule-user';
import { RULE_PROJECT_PROMPT } from './prompts/rule-project';
import { RULE_APP_PROMPT } from './prompts/rule-app';
import { PLANNER_PROMPT } from './prompts/planner';
import { CHINESE_LANGUAGE_INSTRUCTION, PARALLEL_TOOL_INSTRUCTION } from './instructions/chinese';
import { TaskTracker } from './task-manager/tracker';
import { acquireBuildLock, releaseBuildLock, isBuildCommand, BuildLockError } from './task-manager/build-lock';
import type { JobRecord } from './task-manager/types';
import { assessQuality, isQualityEnabled } from './task-manager/quality';
import { ContextEngine } from './context/engine';
import { resolveStrategy } from './context/strategy';
import type { ContextStrategy } from './context/types';
import {
  loadCoHubConfig,
  loadCoHubConfigStrict,
  resolveReuseBudget,
  type AgentOverride,
  type CoHubConfig,
} from './config/loader';
import { appendCtxDiag, appendTaskDiag, resolveCtxDiagSettings } from './context/diag-log';
import { createCouncilTool, CouncilManager } from './tools/council';
import { createCloseJobTool } from './tools/job-control';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { appendLog, appendSafeLog } from './utils/log.js';
import { writeFileAtomic } from './shared/fs-atomic';
import { COUNCIL_TIMEOUT_MS, STALE_TASK_MS } from './shared/constants';
import { createOrchestrationLayer } from './orchestration';
import { classifyRateLimit } from './orchestration/rate-limit';
import { stripExistingContracts } from './orchestration/contract';
import { enforcePromptBudget } from './context/extractor';
import type { PortableToolDefinition } from './tools/portable';
import { createGraphifyTools, GRAPHIFY_TOOL_NAMES } from './tools/graphify';
import {
  GRAPHIFY_WRITE_AGENTS,
  defaultRefreshPermissionFor,
  getEffectiveRefreshPermission,
  setEffectiveRefreshPermission,
} from './graphify/roles';
import { currentGraphifyGeneration, disposeGraphify } from './graphify/manager';
import { guidanceForAgent, GRAPHIFY_READONLY_GUIDANCE } from './graphify/guidance';
import { applyCaptainScope, buildCaptainTaskPermission, isCaptain } from './orchestrator-task-scope';

/** 默认 prompt 最大 token 数（超过此值的 CoHub 注入将被整体降级为裸用户 prompt） */
const DEFAULT_PROMPT_MAX_TOKENS = 12_000;

/** 中文提示词映射表 */
const CHINESE_PROMPTS: Record<string, string> = {
  'co-orchestrator': ORCHESTRATOR_PROMPT,
  'co-orchestrator-gpt': ORCHESTRATOR_GPT_PROMPT,
  'co-oracle': ORACLE_PROMPT,
  'co-librarian': LIBRARIAN_PROMPT,
  'co-explorer': EXPLORER_PROMPT,
  'co-designer': DESIGNER_PROMPT,
  'co-fixer': FIXER_PROMPT,
  'co-observer': OBSERVER_PROMPT,
  'co-council': COUNCIL_PROMPT,
  'co-rule-user': RULE_USER_PROMPT,
  'co-rule-project': RULE_PROJECT_PROMPT,
  'co-rule-app': RULE_APP_PROMPT,
  'co-planner': PLANNER_PROMPT,
};

/** 提示词覆盖映射 */
interface PromptOverrides {
  [agentName: string]: {
    replace?: string; // 完全替换
    append?: string;  // 追加
  };
}

/**
 * 从文件系统加载提示词覆盖
 * 优先级：项目级 > 用户级
 */
function loadFileOverrides(projectDir?: string): PromptOverrides {
  const overrides: PromptOverrides = {};
  const agentNames = [
    'co-orchestrator', 'co-orchestrator-gpt', 'co-oracle', 'co-librarian', 'co-explorer',
    'co-designer', 'co-fixer', 'co-observer', 'co-council',
    'co-rule-user', 'co-rule-project', 'co-rule-app', 'co-planner',
  ];

  const searchDirs: string[] = [];
  // 项目级优先
  if (projectDir) {
    searchDirs.push(path.join(projectDir, '.opencode', 'oh-my-opencode-cohub'));
  }
  // 用户级
  searchDirs.push(path.join(os.homedir(), '.config', 'opencode', 'oh-my-opencode-cohub'));

  for (const agent of agentNames) {
    for (const dir of searchDirs) {
      // 检查 {agent}.md（替换）
      const replacePath = path.join(dir, `${agent}.md`);
      if (!overrides[agent]?.replace && fs.existsSync(replacePath)) {
        try {
          overrides[agent] = { ...overrides[agent], replace: fs.readFileSync(replacePath, 'utf-8') };
        } catch (err) {
          appendLog('loadFileOverrides', '读取replace文件失败', err);
        }
      }
      // 检查 {agent}_append.md（追加）
      const appendPath = path.join(dir, `${agent}_append.md`);
      if (!overrides[agent]?.append && fs.existsSync(appendPath)) {
        try {
          overrides[agent] = { ...overrides[agent], append: fs.readFileSync(appendPath, 'utf-8') };
        } catch (err) {
          appendLog('loadFileOverrides', '读取append文件失败', err);
        }
      }
    }
  }

  return overrides;
}

/**
 * 合并提示词：base + replace + append
 */
function resolvePrompt(base: string, replace?: string, append?: string): string {
  if (replace) {
    return replace + (append ? `\n\n${append}` : '');
  }
  if (append) {
    return `${base}\n\n${append}`;
  }
  return base;
}

/**
 * v1 宿主在模型未声明该 variant 时会静默降级为默认档位（不报错），
 * 因此这里只能提示、无法校验。真正会硬失败的是 v2 宿主
 * （抛 VariantUnavailableError，导致子代理加载失败）。
 *
 * 输出格式便于 grep：`config.hook variant 注入: co-planner=guiyi/gpt-6.1-sol#max, ...`
 * 刻意不做 provider 探测：config hook 在 Plugin 构造期执行，此时调
 * client.config.providers() 会撞上 Provider.node ↔ Plugin.node 的循环等待。
 */
function logVariantInjection(agentConfigs: Record<string, unknown>): void {
  const entries = Object.entries(agentConfigs)
    .map(([name, cfg]) => {
      const c = cfg as Record<string, unknown>;
      const variant = typeof c.variant === 'string' ? c.variant : '';
      if (!variant) return '';
      const model = typeof c.model === 'string' ? c.model : '(default)';
      return `${name}=${model}#${variant}`;
    })
    .filter(entry => entry !== '');
  void appendLog(
    'config.hook',
    entries.length > 0
      ? `config.hook variant 注入: ${entries.join(', ')}`
      : 'config.hook variant 注入: (无代理配置 variant)',
  );
}

/** Agent 定义：name + description + config */
interface AgentDefinition {
  name: string;
  description?: string;
  config: AgentConfig;
}

/**
 * 中文语言指令 —— 可注入到 AGENTS.md 或 instructions
 */
const CHINESE_INSTRUCTION = CHINESE_LANGUAGE_INSTRUCTION;

/**
 * v1 工具包装器。
 *
 * 之所以延迟到调用时才 import：模块顶层的 `import { tool } from '@opencode-ai/plugin'`
 * 会让 **整个模块图** 在 2.x 宿主里解析失败——即使那段代码根本不会执行。
 * 2.x 没有这个包，静态导入就是硬失败，动态导入才允许 v2 入口共享同一份工厂。
 */
async function loadV1Tool(): Promise<((input: unknown) => unknown) | undefined> {
  try {
    const mod = (await import('@opencode-ai/plugin')) as { tool?: (input: unknown) => unknown };
    return mod.tool;
  } catch {
    return undefined;
  }
}

/**
 * Graphify 引导文本解析（集中注入，不在 prompts/*.md 里写静态图查询段）。
 *
 * 身份来源优先级：宿主直接给出的 `agent`（v2 会传）→ sessionID 记录（v1 的
 * `chat.message` / `chat.params` 提供 agent）→ 无法核实则**零注入**。
 * 写角色若最终权限是 deny（用户只读覆盖），降级为只读措辞，不暗示可以 refresh。
 */
function graphifyGuidanceFor(
  input: unknown,
  sessionAgents: Map<string, string>,
): string | undefined {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const direct = typeof raw.agent === 'string' ? raw.agent.trim() : '';
  const sid = typeof raw.sessionID === 'string' ? raw.sessionID : '';
  const name = direct || (sid.length > 0 ? sessionAgents.get(sid) ?? '' : '');
  if (name.length === 0) return undefined;
  const base = guidanceForAgent(name);
  if (!base) return undefined;
  if (!GRAPHIFY_WRITE_AGENTS.includes(name)) return base;
  return getEffectiveRefreshPermission(name) === 'deny' ? GRAPHIFY_READONLY_GUIDANCE : base;
}

// 1.x 会把根入口导出的每个不同函数都当作插件工厂。工具包装开关仅供 v2 内部
// 调用时传入，不能单独导出，也不能让一次 v2 初始化改变其他实例的包装行为。
const CoHubPlugin: Plugin = async (input, options, nativeToolWrapping = true) => {
  // 插件级 client 闭包：event hook 的参数（{ event: Event }）会遮蔽插件外层 input，
  // 后台终态证据验证（verifyChildTerminal）必须用本闭包引用，避免 undefined 导致读取失败。
  const pluginClient = input.client;

  // 方式一：从文件系统加载覆盖
  const projectDir = input.directory || process.cwd();
  const fileOverrides = loadFileOverrides(projectDir);

  // 方式二：从 plugin config 读取覆盖
  const configOverrides: PromptOverrides = {};
  if (options?.overrides && typeof options.overrides === 'object') {
    Object.assign(configOverrides, options.overrides as PromptOverrides);
  }

  // 合并（文件优先，config 补充）
  const promptOverrides = { ...configOverrides, ...fileOverrides };

  const tracker = new TaskTracker();
  const orchestrationLayer = createOrchestrationLayer(tracker, {});
  // 任务精确关联：before/after 均通过 hook input 的 (sessionID, callID) 精确配对（SDK 1.17.15），
  // 不再使用共享 _lastAlias —— 并发乱序 / 复用场景由 tracker callIndex 精确定位，绝不回退"最近"。

  // ===== TUI 状态同步 =====
  const STATE_DIR = path.join(os.homedir(), '.local', 'share', 'opencode', 'storage', 'oh-my-opencode-cohub');
  const STATE_FILE = path.join(STATE_DIR, 'tracker-state.json');

  // 定时写入 tracker 状态供 TUI 面板轮询
  function syncTrackerState(sessionId: string) {
    try {
      const state = {
        updatedAt: Date.now(),
        runningAgents: tracker.getRunningAgents(sessionId),
        runningCount: tracker.getRunningCount(sessionId),
      };
      writeFileAtomic(STATE_FILE, JSON.stringify(state));
    } catch { /* 静默失败 */ }
  }

  // ===== Agent 配置写入（供 TUI 面板读取） =====
  const AGENT_CONFIG_FILE = path.join(STATE_DIR, 'cohub-state.json');
  function syncAgentConfig() {
    try {
      const configs = agents.filter(a => (a.config as Record<string, unknown>).model).map(a => {
        const modelStr = (a.config as Record<string, unknown>).model as string;
        const parts = modelStr.split('/');
        const provider = parts.length > 1 ? parts[0] : 'default';
        const shortModel = parts.length > 1 ? parts.slice(1).join('/') : modelStr;
        return {
          name: a.name,
          description: a.description,
          model: shortModel,
          variant: (a.config as Record<string, unknown>).variant || null,
          provider,
        };
      });
      writeFileAtomic(AGENT_CONFIG_FILE, JSON.stringify({ updatedAt: Date.now(), agents: configs }));
      void appendLog('syncAgentConfig', `已同步 ${configs.length} 个 agent: ${JSON.stringify(
        configs.map(c => ({ name: c.name, model: c.model, variant: c.variant })),
      )}`);
    } catch { /* 静默失败 */ }
  }

  // ===== Agent 定义（co-orchestrator 双注册：opencode.json<TAB> + return<ACP>） =====
  // 每位队员都要提供 description，缺省时两代宿主都会提示模型仅在用户点名时调用。
  const agents = [
    {
      name: 'co-orchestrator',
      config: { mode: 'primary', prompt: ORCHESTRATOR_PROMPT },
    },
    {
      name: 'co-orchestrator-gpt',
      config: { mode: 'primary', prompt: ORCHESTRATOR_GPT_PROMPT },
    },
    {
      name: 'co-oracle',
      description: '战略顾问——架构审查、复杂调试',
      config: { mode: 'subagent', temperature: 0.1, prompt: ORACLE_PROMPT },
    },
    {
      name: 'co-librarian',
      description: '研究员——查文档、搜索、Web检索',
      config: { mode: 'subagent', prompt: LIBRARIAN_PROMPT },
    },
    {
      name: 'co-explorer',
      description: '代码探索者——项目结构、grep/glob搜索',
      config: { mode: 'subagent', prompt: EXPLORER_PROMPT },
    },
    {
      name: 'co-designer',
      description: '设计师——UI/UX设计实现、视觉润色',
      config: { mode: 'subagent', prompt: DESIGNER_PROMPT },
    },
    {
      name: 'co-fixer',
      mode: 'subagent',
      description: '执行者——代码修改、构建、测试',
      config: { mode: 'subagent', prompt: FIXER_PROMPT },
    },
    {
      name: 'co-observer',
      description: '观察者——图片/PDF/截图视觉分析',
      config: { mode: 'subagent', prompt: OBSERVER_PROMPT },
    },
    {
      name: 'co-council',
      description: '多模型共识——并行 LLM 综合',
      config: {
        mode: 'subagent',
        prompt: COUNCIL_PROMPT,
        permission: { council_session: 'allow' as const },
      },
    },
    {
      name: 'co-rule-user',
      description: '用户规范分析——~/.config/opencode/AGENTS.md',
      config: { mode: 'subagent', prompt: RULE_USER_PROMPT },
    },
    {
      name: 'co-rule-project',
      description: '项目规范分析——项目 AGENTS.md',
      config: { mode: 'subagent', prompt: RULE_PROJECT_PROMPT },
    },
    {
      name: 'co-rule-app',
      description: '应用规则分析——.opencode/rules/*.md',
      config: { mode: 'subagent', prompt: RULE_APP_PROMPT },
    },
    {
      name: 'co-planner',
      description: '方案制定——综合需求+信息+规范输出任务分解',
      config: { mode: 'subagent', prompt: PLANNER_PROMPT },
    },
  ];

  // ===== 加载用户配置覆盖 =====
  // 内置基线：记下「没有任何用户配置时」的样子，供热重载回滚。
  // 没有它的话，用户删掉某条覆盖后旧模型会一直残留到下次进程重启。
  const builtinAgentSettings = new Map<string, { model?: unknown; variant?: unknown; prompt?: unknown }>();
  for (const agent of agents) {
    const cfg = agent.config as Record<string, unknown>;
    builtinAgentSettings.set(agent.name, {
      model: cfg.model,
      variant: cfg.variant,
      prompt: cfg.prompt,
    });
  }

  /**
   * 把一份配置的 `agents` 覆盖应用到内置 agents 上（先回滚基线，再叠加覆盖）。
   * 首次加载与配置热重载共用这一条路径，保证两者的合并结果不会分叉。
   */
  const applyAgentOverrides = (config: CoHubConfig): Record<string, AgentOverride> => {
    const applied: Record<string, AgentOverride> = {};
    for (const agent of agents) {
      const cfg = agent.config as Record<string, unknown>;
      const builtin = builtinAgentSettings.get(agent.name);
      if (builtin) {
        if (builtin.model === undefined) delete cfg.model;
        else cfg.model = builtin.model;
        if (builtin.variant === undefined) delete cfg.variant;
        else cfg.variant = builtin.variant;
        if (builtin.prompt === undefined) delete cfg.prompt;
        else cfg.prompt = builtin.prompt;
      }
      const override = config.agents?.[agent.name];
      if (!override) continue;
      if (override.model) cfg.model = override.model;
      if (override.variant) cfg.variant = override.variant;
      if (override.prompt) cfg.prompt = override.prompt;
      applied[agent.name] = override;
    }
    return applied;
  };

  const userConfig = loadCoHubConfig(projectDir);
  applyAgentOverrides(userConfig);
  // 软复用预算（默认开启 200K；非法字段消费侧回退默认；关闭时不影响既有任务追踪）
  const reuseBudget = resolveReuseBudget(userConfig.reuseBudget);
  /**
   * 采样代次守卫：alias → 最近一次 idle 发起的采样序号。
   * 同 alias/callID/childID 的并发 capture 中，仅最新采样请求可提交（未知亦遵守）——
   * 旧请求迟到不得覆盖新结果。序号随采样发起递增；job 被 prune 后对应条目惰性清理
   * （见 idle 分支），避免映射无界增长；dispose 时整体清空（尊重插件生命周期）。
   */
  const samplingSeq = new Map<string, number>();
  /**
   * sessionID → 最近一次请求的 agent。v1 的 `experimental.chat.system.transform`
   * 入参不带 agent（SDK 1.17.15 只有 sessionID/model），只能从 chat.message /
   * chat.params 记录下来，再在注入引导时复用；核实不到就零注入。
   */
  const sessionGraphifyAgents = new Map<string, string>();
  const rememberSessionAgent = (sessionID: unknown, agent: unknown): void => {
    const sid = typeof sessionID === 'string' ? sessionID : '';
    const name = typeof agent === 'string' ? agent.trim() : '';
    if (sid.length === 0 || name.length === 0) return;
    sessionGraphifyAgents.set(sid, name);
    if (sessionGraphifyAgents.size > 512) {
      const oldest = sessionGraphifyAgents.keys().next();
      if (!oldest.done) sessionGraphifyAgents.delete(oldest.value);
    }
  };
  // 诊断开关（缺省关闭）：在初始化时求值一次，热路径只读常量
  const ctxDiag = resolveCtxDiagSettings(userConfig.diag);

  syncAgentConfig();  // 写入 agent 配置供 TUI 面板读取（覆盖完成后执行）

  // ===== 应用文件级覆盖（优先级：文件替换 > 文件追加 > JSON 配置 > 内置常量） =====
  //
  // 幂等前提：调用前 `agent.config.prompt` 必须是「内置基线 + JSON 覆盖」的样子
  // （即先跑 `applyAgentOverrides`），否则重复 reload 会把 append 片段叠加多次。
  const applyFileOverrides = (overrides: PromptOverrides): void => {
    for (const agent of agents) {
      const override = overrides[agent.name];
      if (!override) continue;
      agent.config.prompt = resolvePrompt(
        agent.config.prompt as string,
        override.replace,
        override.append,
      );
    }
  };
  applyFileOverrides(fileOverrides);

  // ===== Council 初始化（无配置时使用内置默认预设） =====
  const DEFAULT_COUNCIL_CONFIG = {
    default_preset: 'default',
    timeout: COUNCIL_TIMEOUT_MS,
    councillor_execution_mode: 'parallel' as const,
    councillor_retries: 3,
    presets: {
      default: {},  // 空预设，完全依赖 oh-my-opencode-cohub.json 配置
    },
  };
  // 初始化上下文引擎
  const contextConfig = userConfig.context ?? {};
  const contextEngine = new ContextEngine(input.client, contextConfig);

  const councilConfig = userConfig.council ?? DEFAULT_COUNCIL_CONFIG;
  const councilManager = new CouncilManager(input.client, input.directory, councilConfig);
  const councilTools = createCouncilTool(input, councilManager);
  // ===== 工具：Graphify（只读图查询 + 显式建图） =====
  // 可信根：v1 取宿主传入的 directory/worktree；v2 由 compat 暴露 `graphifyRoot`
  // （v2 缺 location 时为 null = 没有可信根：不回退 process.cwd()，直接零图操作）。
  // 不接受模型自报路径。
  const graphifyRootField = (input as unknown as { graphifyRoot?: string | null }).graphifyRoot;
  const graphifyRoot =
    graphifyRootField === null
      ? undefined
      : typeof graphifyRootField === 'string' && graphifyRootField.trim().length > 0
        ? graphifyRootField
        : input.directory;
  const graphifyTools = createGraphifyTools({
    directory: graphifyRoot,
    worktree: graphifyRootField === null ? undefined : input.worktree,
    options,
    // 最终权限来源：v1 config hook / v2 setup 合并后的 permission.cohub_graph_refresh
    resolveRefreshPermission: (agent) => getEffectiveRefreshPermission(agent),
  });
  const graphifyGeneration = currentGraphifyGeneration();
  // close_job 真实取消落地（底层保证第4回调仅首次真实取消时调用一次）：
  // alias → getJobByAlias → engine 镜像 cancelled + 按 job.parentSessionId 精确刷新（不用 currentParentSessionId 回退）
  const jobTools = createCloseJobTool(
    input,
    tracker,
    undefined, // onClosed 保留兼容位：不误刷其他 parent
    (alias) => {
      const job = tracker.getJobByAlias(alias);
      if (job && orchestrationLayer) {
        orchestrationLayer.engine.applyLifecycleEvent(alias, 'cancelled');
        syncTrackerState(job.parentSessionId);
      }
    },
  );
  // ===== 工具：中立定义 → v1 宿主包装 =====
  // 工具模块只产出 { description, args, execute } 这一跨代形状
  //（见 src/tools/portable.ts），由这里包装成 v1 的 tool()。
  const wrapPortableTools = async (
    defs: Record<string, PortableToolDefinition>,
  ): Promise<NonNullable<Awaited<ReturnType<Plugin>>['tool']>> => {
    const out: Record<string, NonNullable<Awaited<ReturnType<Plugin>>['tool']>[string]> = {};
    // v2 直接注册中立定义，避免加载 v1 宿主包
    if (!nativeToolWrapping) return out;
    const tool = await loadV1Tool();
    if (!tool) return out;
    for (const [name, def] of Object.entries(defs)) {
      out[name] = tool({
        description: def.description,
        args: def.args as Record<string, unknown>,
        async execute(args: unknown, context: unknown) {
          return def.execute(args, context as never);
        },
      }) as NonNullable<Awaited<ReturnType<Plugin>>['tool']>[string];
    }
    return out;
  };
  /**
   * 从 tool.execute.after 的 output 对象中提取子会话 session ID。
   * output 形态（SDK 1.17.15）：{ title, output, metadata }。
   * v2 原生 subagent 的 metadata 为 { sessionID, status }（大写 ID）。
   * 红线：非 ses_ 前缀的值绝不当作 childID（防止把任意文本/别名误绑定为子会话）。
   */
  function extractChildSessionId(output: unknown): string | undefined {
    if (!output || typeof output !== 'object') return undefined;
    const o = output as Record<string, unknown>;
    // metadata 中可能包含 sessionID（v2 subagent）/ sessionId / taskId（仅接受 ses_ 前缀的真实子会话 ID）
    const meta = o.metadata as Record<string, unknown> | undefined;
    if (meta && typeof meta === 'object') {
      for (const key of ['sessionID', 'sessionId', 'taskId', 'task_id', 'id']) {
        const v = meta[key];
        if (typeof v === 'string' && v.startsWith('ses_')) return v;
      }
    }
    // 输出文本中可能包含 session ID（如 "session id: ses_xxx"），同样要求 ses_ 前缀
    const text = typeof o.output === 'string' ? o.output : '';
    // 限定 ID 字符集，避免 "(sessionID: ses_xxx)" 把右括号等尾标点吞进 childID
    const m = text.match(/\b(?:session|task)[_\s]?id[:\s]+(ses_[A-Za-z0-9_-]+)/i);
    if (m) return m[1];
    return undefined;
  }

  // ===== 辅助：从 event 中安全提取 sessionId =====
  function extractSessionIdFromEvent(props: unknown): string | undefined {
    if (!props || typeof props !== 'object') return undefined;
    const p = props as Record<string, unknown>;
    // 尝试多个可能的路径
    const info = p.info as Record<string, unknown> | undefined;
    if (info?.id) return info.id as string;
    if (typeof p.sessionID === 'string') return p.sessionID;
    if (typeof p.sessionId === 'string') return p.sessionId;
    return undefined;
  }

  /**
   * 后台终态证据验证：session.idle 只能说明子会话暂时空闲，不是成功证据。
   * 通过一次有界 session.messages 读取（limit=10），验证最新 assistant 消息的明确结局：
   * - info.error 存在 → 'cancelled'（MessageAbortedError/中止）或 'errored'（其余最终错误）；
   * - 未闭合工具轮（tool state pending/running/缺失，未产生最终结果）→ 'unknown'（仍在执行）；
   *   —— 已 completed/error 的 tool parts 不阻止判定（completed tool parts + 最终 stop 合法）；
   * - finish 明确：tool-calls 中间轮 → 'unknown'；abort/cancel → 'cancelled'；
   *   length/content-filter → 'errored'（不成功结局）；已知成功值 → 'completed'；未知值 → 'unknown'（不臆测成功）；
   * - 无 finish：time.completed 无法单独证明成功 → 'unknown'（保守）。
   * 宿主重试不以非最终消息/retry part 判断：以 session.status(retry) 事件观测；最新消息缺终态信号即 'unknown'。
   * 新鲜度边界：最新 assistant 消息创建时间晚于调用开始（job.createdAt）——复用会话的旧完成消息
   * 不当作本轮完成证据，防止终态旧调用抢新调用。
   */
  async function verifyChildTerminal(
    client: typeof input.client,
    sessionId: string,
    jobCreatedAt: number,
  ): Promise<'completed' | 'errored' | 'cancelled' | 'unknown'> {
    try {
      const res = await client.session.messages({ path: { id: sessionId }, query: { limit: 10 } });
      if (res.error) return 'unknown'; // 读失败：保持未知，不假成功
      const msgs = res.data;
      if (!Array.isArray(msgs) || msgs.length === 0) return 'unknown'; // 空记录：保持未知
      // 挑最新 assistant 消息：优先 time.created 最大（明确时序）。
      // 兼容 v1（{ info:{ role, time, finish, error }, parts }）与
      // v2 ctx.session.context 返回的存储消息（{ type:'assistant', time, finish, error, content }）。
      let latest: { info: Record<string, unknown>; parts: Array<Record<string, unknown>> } | undefined;
      let latestCreated = -1;
      for (const item of msgs) {
        if (!item || typeof item !== 'object') continue;
        const raw = item as Record<string, unknown>;
        const info = (raw.info && typeof raw.info === 'object' ? raw.info : raw) as Record<string, unknown>;
        if ((info.role ?? info.type) !== 'assistant') continue;
        const t = info.time as Record<string, unknown> | undefined;
        const created = typeof t?.created === 'number' ? t.created : -1;
        if (created > latestCreated) {
          latestCreated = created;
          const rawParts = Array.isArray(raw.parts) ? raw.parts : Array.isArray(raw.content) ? raw.content : [];
          latest = { info, parts: rawParts as Array<Record<string, unknown>> };
        }
      }
      if (!latest) return 'unknown';

      const info = latest.info;
      const time = info.time as Record<string, unknown> | undefined;
      const created = typeof time?.created === 'number' ? time.created : undefined;
      // 新鲜度边界：最新 assistant 消息创建时间早于本轮调用开始 → 旧会话历史，不作为本轮证据
      if (created !== undefined && created < jobCreatedAt) return 'unknown';

      // 消息级最终错误：中止/取消 → cancelled；可重试错误可能由宿主重试，不假终态
      if (info.error) {
        if (isAbortLikeError(info.error)) return 'cancelled';
        if (isRetryableError(info.error)) return 'unknown';
        return 'errored';
      }

      const parts = latest.parts;
      // 未闭合工具轮：只认工具自身真实 status（state.status / 顶层 status）；
      // 非 completed/error（pending/running/streaming/缺失）→ 仍在执行，不终结
      const hasOpenTool = parts.some((p) => {
        if (p.type !== 'tool') return false;
        const st = p.state && typeof p.state === 'object' ? (p.state as Record<string, unknown>) : undefined;
        const status = typeof st?.status === 'string'
          ? st.status
          : typeof p.status === 'string'
            ? p.status
            : undefined;
        return status !== 'completed' && status !== 'error';
      });
      if (hasOpenTool) return 'unknown';

      // finish 值域判定：不成功结局 / 中间轮 / 未知值都不当作成功。
      // 已核实的已知值用【精确】映射（未知值如 'mystery-stop' 不因含 'stop' 子串误判成功，
      // 也不会把 'not-cancelled' 之类未知文本误判终态）；未核实值一律 unknown。
      const finish = info.finish;
      if (typeof finish === 'string' && finish !== '') {
        const f = finish.toLowerCase();
        if (f === 'tool-calls' || f === 'tool_calls') return 'unknown'; // 中间轮
        if (f === 'abort' || f === 'cancel' || f === 'cancelled') return 'cancelled';
        if (f === 'length' || f === 'content-filter' || f === 'content_filter') return 'errored';
        if (f === 'error') return 'errored'; // 可重试错误已在 info.error 分支判 unknown
        if (KNOWN_SUCCESS_FINISH.some((m) => m === f)) return 'completed';
        return 'unknown'; // 未知 finish：不臆测成功
      }
      // 无 finish：time.completed 无法单独证明成功（可能截断/异常结束），保守未知
      return 'unknown';
    } catch {
      return 'unknown'; // 网络异常：保持未知，不假成功
    }
  }

  /** SDK 已知成功 finish 值（小写【精确】匹配：未知值绝不因子串误判成功）；'end_turn' 为常见 LLM 停靠值 */
  const KNOWN_SUCCESS_FINISH = ['finish', 'stop', 'end_turn', 'end', 'success', 'done', 'completed'] as const;

  /** 识别中止/取消类错误（SDK 类型已枚举：仅 MessageAbortedError 精确匹配；未知 name 不臆测） */
  function isAbortLikeError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    return (err as Record<string, unknown>).name === 'MessageAbortedError';
  }

  /** 识别可重试错误（宿主可能重试同轮，不作为最终失败终态） */
  function isRetryableError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as Record<string, unknown>;
    if (e.isRetryable === true) return true;
    const data = e.data;
    return !!data && typeof data === 'object' && (data as Record<string, unknown>).isRetryable === true;
  }

  /** 原生 subagent job 终态映射（仅精确值）；running/未知状态一律返回 undefined（保守不结算） */
  function classifyNativeJobStatus(status: unknown): 'completed' | 'errored' | 'cancelled' | undefined {
    if (status === 'completed') return 'completed';
    if (status === 'error') return 'errored';
    if (status === 'cancelled') return 'cancelled';
    return undefined;
  }

  /** 仅诊断开启时追加任务生命周期记录（白名单字段由 appendTaskDiag 内部收紧/截断） */
  function taskDiag(record: Parameters<typeof appendTaskDiag>[0]): void {
    if (ctxDiag.enabled) appendTaskDiag(record, ctxDiag.filePath);
  }

  /**
   * 分类 task 工具 after 的显式结局。output 为 SDK 1.17.15 形态 { title, output, metadata }：
   * - metadata 显式 status='cancelled' 或 cancelled=true → cancelled；
   * - metadata 显式 status='failed'/'error'/'errored' 或 error 字段存在 → errored；
   * - metadata 显式 status='running'/'pending' → running（后台未完成）；
   * - 无显式标记 → unknown（正常工具返回，由入口按前台/后台语义处理）。
   * 绝不从任意 output 文本（如用户正文含 error 词）推断失败。
   */
  function classifyTaskAfter(output: unknown): { status: 'cancelled' | 'errored' | 'running' | 'unknown' } {
    if (output && typeof output === 'object') {
      // v2 桥接保留宿主 e.status（completed/error）并写入顶层 error：显式工具失败优先于一切 running 标记。
      // 注意：subagent 的 e.status='completed' 仅表示派发工具调用返回，绝不在此终结子代理。
      const o = output as Record<string, unknown>;
      if (o.status === 'error' || o.error !== undefined) return { status: 'errored' };
      if (o.status === 'cancelled') return { status: 'cancelled' };
      const meta = (output as Record<string, unknown>).metadata as Record<string, unknown> | undefined;
      if (meta && typeof meta === 'object') {
        if (meta.status === 'cancelled' || meta.cancelled === true) return { status: 'cancelled' };
        if (
          meta.status === 'failed' || meta.status === 'error' || meta.status === 'errored' ||
          meta.error !== undefined
        ) {
          return { status: 'errored' };
        }
        if (meta.status === 'running' || meta.status === 'pending') return { status: 'running' };
      }
    }
    return { status: 'unknown' };
  }

  type TerminalVerdict = 'completed' | 'errored' | 'cancelled';

  /**
   * 同步公共终态提交路径（session.idle / tool.execute.after 补核 / job.updated 共用）：
   * 竞态复核后复用 finalizeByCall / updateByChildSessionId、生命周期事件、诊断与侧栏同步。
   * 仅本次实际 running→completed 返回 true；已终态（重复事件）、竞态、非 completed 返回 false。
   */
  function commitJobTerminal(
    snapshot: {
      parentSessionId: string;
      callID: string | undefined;
      alias: string;
      childSessionId: string;
      createdAt: number;
    },
    verdict: TerminalVerdict,
  ): boolean {
    // 竞态复核：await 读取期间绑定对象可能已变更 / job 已被 cancel / 已新开调用
    const nowJob = snapshot.callID
      ? tracker.getJobByCall(snapshot.parentSessionId, snapshot.callID)
      : tracker.getJobBySessionId(snapshot.childSessionId);
    if (
      !nowJob || nowJob.alias !== snapshot.alias ||
      nowJob.sessionId !== snapshot.childSessionId || nowJob.createdAt !== snapshot.createdAt
    ) {
      appendSafeLog('event', `收尾竞态：候选已变更，不更新新调用 (session=${snapshot.childSessionId.slice(0, 20)})`);
      return false; // 未由本次收尾：候选已变更 / 已被其他调用者收尾为终态
    }
    // 已终态（含重复事件）：幂等零副作用，不重复刷新、不二次采样
    if (nowJob.status !== 'running') return false;

    const up = snapshot.callID
      ? tracker.finalizeByCall(snapshot.parentSessionId, snapshot.callID, snapshot.childSessionId, verdict)
      : tracker.updateByChildSessionId(snapshot.childSessionId, verdict);
    syncTrackerState(snapshot.parentSessionId);
    const alias = up.ok ? up.alias : snapshot.alias;
    if (up.ok && up.alias && orchestrationLayer) {
      orchestrationLayer.engine.applyLifecycleEvent(
        up.alias,
        verdict === 'completed' ? 'completed' : verdict === 'cancelled' ? 'cancelled' : 'failed',
      );
    }
    taskDiag({
      t: 'task',
      session: snapshot.childSessionId.slice(0, 20),
      alias,
      event: verdict === 'completed' ? 'task_completed' : verdict === 'cancelled' ? 'task_cancelled' : 'task_failed',
      status: verdict === 'completed' ? 'completed' : verdict === 'cancelled' ? 'cancelled' : 'failed',
      durationMs: Date.now() - snapshot.createdAt,
      lastActivityAt: Date.now(),
    });
    // 返回值契约：仅本次实际完成 running→completed 为 true（供调用方唯一捕获）；
    // finalize 失败 / 非 completed 终态 → false（不触发补捕获、不空耗采样代次）。
    return verdict === 'completed' && up.ok && up.reason !== 'idempotent';
  }

  /**
   * 共用收尾核验（session.idle 与 tool.execute.after 首次 child 绑定后补核验共用）：
   * 对候选 job 做一次有界终态证据验证（verifyChildTerminal），再走同步公共提交路径。
   * - 正常 after 时 child 尚未产生终态消息（messages=[]）→ 'unknown' → 保持 running，零副作用；
   * - await 读取期间绑定对象变更 / job 已被 cancel / 已新开调用 → 不更新新调用；
   * - 不新增轮询 timer、不缓存事件、不启动第二次 task。
   * 返回值：仅"本次实际完成 running→completed"返回 true（after 据此决定是否补捕获）。
   */
  async function reconcileJobTerminal(job: JobRecord): Promise<boolean> {
    const snapshot = {
      parentSessionId: job.parentSessionId,
      callID: job.callID,
      alias: job.alias,
      childSessionId: job.sessionId,
      createdAt: job.createdAt,
    };
    if (!snapshot.childSessionId) return false; // 未绑定 childID 无法做有界核验

    const verdict = await verifyChildTerminal(pluginClient, snapshot.childSessionId, snapshot.createdAt);
    if (verdict === 'unknown') {
      // 无终态证据（中间轮 / 未知 finish / 读失败）：保持 running + 诊断，绝不假成功
      appendSafeLog('event', `无终态证据，保持 running (session=${snapshot.childSessionId.slice(0, 20)})`);
      taskDiag({
        t: 'task',
        session: snapshot.childSessionId.slice(0, 20),
        alias: snapshot.alias,
        event: 'state_changed',
        status: 'running',
        lastActivityAt: Date.now(),
      });
      return false;
    }
    return commitJobTerminal(snapshot, verdict);
  }

  /**
   * 捕获子代理结果并写回质量/复用预算采样（session.idle 与 after 首次绑定补核验共用）。
   * 调用方须在第一个 await 前固定快照（alias/parent/call/child/createdAt/agent）并持有
   * 已分配的采样代次 seq；本函数内部沿用：
   * - 代次守卫：发起捕获后 samplingSeq 已被更新的采样请求推进 → 本请求过期，不写回
   *   （未知亦遵守，旧采样迟到不覆盖新结果）；
   * - 快照复核：捕获返回后候选 job 已变更（alias/sessionId 不匹配）→ 不写回新调用；
   * - 新鲜度边界：采样消息创建时间早于本轮调用开始（notBefore=createdAt）→ 标未知，
   *   不回填旧 low/high（与 captureResult 内 notBefore 写回层双保险）。
   * 不改变任务终态（终态由调用方 reconcile 决定，绝不凭猜测）；质量与复用预算开关独立
   * （captureResult 仍承载显式 dependencyPropagation，不受两开关影响）。
   */
  function captureAndWriteBack(opts: {
    alias: string;
    parentSessionId: string;
    callID: string | undefined;
    childSessionId: string;
    agent: string;
    createdAt: number;
    seq: number;
  }): void {
    void contextEngine
      .captureResult(opts.childSessionId, opts.alias, opts.agent, { notBefore: opts.createdAt, parentSessionId: opts.parentSessionId })
      .then((captured) => {
        // 代次守卫：已有更新的采样请求 → 本请求过期，不提交任何写回（未知亦遵守）
        if (samplingSeq.get(opts.alias) !== opts.seq) return;
        if (!captured) return;
        // 质量评分与复用预算开关独立：quality 关闭不阻止预算采样写回；
        // 两者皆关闭 → 不回写（captureResult 仍承载依赖传播，不受影响）。
        const wantQuality = isQualityEnabled(userConfig.quality);
        const wantReuse = reuseBudget.enabled;
        if (!wantQuality && !wantReuse) return;
        // 快照复核：仍同一 job（允许 terminal completed 后回写自己——不检查 status==='running'）
        const now = opts.callID ? tracker.getJobByCall(opts.parentSessionId, opts.callID) : tracker.getJobBySessionId(opts.childSessionId);
        if (!now || now.alias !== opts.alias || now.sessionId !== opts.childSessionId) {
          appendSafeLog('event', '质量回送竞态：候选已变更，不写回复用/新调用');
          return;
        }
        // 采样新鲜度边界（写回层双保险，与 captureResult 内 notBefore 一致）：
        // sampledAt 早于本轮调用边界（createdAt）→ 旧会话历史，标未知，不回填旧 low/high。
        const freshSample =
          wantReuse && captured.reuseInput && captured.reuseInput.sampledAt >= opts.createdAt
            ? captured.reuseInput
            : undefined;
        if (wantQuality) {
          const quality = assessQuality({
            output: captured.output,
            decisions: captured.decisions,
            latencyMs: Date.now() - opts.createdAt,
            tokens: captured.tokens,
          });
          tracker.updateQualityByAlias(opts.alias, {
            score: quality.score,
            ...(quality.failureCategory ? { failureCategory: quality.failureCategory } : {}),
            ...(quality.latencyMs !== undefined ? { latencyMs: quality.latencyMs } : {}),
            ...(quality.tokens ? { tokens: quality.tokens } : {}),
            // 复用预算采样：仅启用时写回（随既有 idle/quality 更新路径采样，
            // 不另建缓存；关闭策略时字段保持未采样 → Board 不显示建议）
            ...(freshSample ? { reuseInput: freshSample } : {}),
          });
        } else if (wantReuse) {
          // 质量评分关闭但预算开启：写回采样（fresh → 新样本；最新未知 → 提交清空
          // reuseInput，不保留旧样本、不虚构 score，其余既有质量字段保留）。
          const prev = tracker.getJobByAlias(opts.alias)?.quality;
          tracker.updateQualityByAlias(opts.alias, { ...(prev ?? {}), reuseInput: freshSample });
        }
        syncTrackerState(tracker.currentParentSessionId);
      })
      .catch((err) => appendSafeLog('event', '质量回送失败', err));
  }

  // ===== 兜底：定时清理过期背景任务（30 分钟超时，阈值来自共享层 STALE_TASK_MS） =====
  const cleanupTimer = setInterval(() => {
    try {
      const staleSessions = tracker.cleanupStaleJobs(STALE_TASK_MS);
      for (const sid of staleSessions) {
        // SDK 默认 ThrowOnError=false：HTTP 失败会 resolve 出 { data, error } 而非 reject，
        // 显式检查 res.error；catch 仅兜底网络层异常
        void (async () => {
          try {
            const res = await input.client.session.abort({ path: { id: sid } });
            if (res.error) {
              appendLog('cleanupStaleJobs', `abort stale session ${sid} 失败`, res.error);
            }
          } catch (err) {
            appendLog('cleanupStaleJobs', `abort stale session ${sid} 失败`, err);
          }
        })();
      }
    } catch (err) {
      appendLog('cleanupStaleJobs', '定时清理过期任务失败', err);
    }
  }, 30_000);
  // 定时器不应钉住宿主进程（dispose 不被调用时的兜底；Node 下 Timeout 才有 unref）
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

  const contextCleanupTimer = setInterval(() => {
    try {
      contextEngine.cleanupStaleDependencies();
      // registry 兜底回收：正常路径已在注入完成后释放（见下方 releaseContext），
      // 此处仅回收异常路径遗留的条目，防止长驻进程内存无限增长
      contextEngine.cleanupStaleContexts();
    } catch (err) {
      appendLog('contextCleanupTimer', '定时清理上下文失败', err);
    }
  }, 60_000);
  if (typeof contextCleanupTimer.unref === 'function') contextCleanupTimer.unref();

  // ===== 构建 agent 对象（供直接返回 + config hook 双重注册） =====
  const agentConfigs: Record<string, unknown> = {};
  const COUNCIL_ONLY_TOOLS = { council_session: 'deny' as const };
  // close_job 仅 co-orchestrator / co-orchestrator-gpt 可用；co-council 不可调用（co-council 用 council_session）
  const ORCHESTRATOR_ONLY_TOOLS = { close_job: 'deny' as const };
  // cohub 的队员名单与权限清单同源：都从上方 `agents` 派生，不另手维护
  // （新增代理只注册到 agents 即自动获得可委派资格，也不会漏掉队长限制）。
  const captainTaskPermission = buildCaptainTaskPermission(agents);
  for (const agent of agents) {
    const base = {
      ...agent.config,
      name: agent.name,
      description: agent.description,
    } as Record<string, unknown>;
    // 权限管控：
    // - council_session 仅 co-council 可用，非 co-council 显式 deny
    // - close_job 仅 co-orchestrator / co-orchestrator-gpt 可用，其余显式 deny
    // - task 委派：两位队长只能委派给已注册队员（* deny + 逐队员 allow，最后匹配优先）
    // 若 config 已有 permission 则合并（保留已有键）。
    const existingPermission = (base.permission as Record<string, unknown> | undefined) ?? {};
    if (agent.name !== 'co-council') {
      base.permission = { ...existingPermission, ...COUNCIL_ONLY_TOOLS };
    }
    if (!isCaptain(agent.name)) {
      base.permission = { ...(base.permission as Record<string, unknown>), ...ORCHESTRATOR_ONLY_TOOLS };
    } else {
      applyCaptainScope(base, captainTaskPermission);
    }
    // Graphify 手动刷新：仅写角色默认 allow，其余显式 deny（工具层另有身份 + 最终权限硬拦）
    base.permission = {
      ...(base.permission as Record<string, unknown>),
      [GRAPHIFY_TOOL_NAMES.refresh]: GRAPHIFY_WRITE_AGENTS.includes(agent.name) ? ('allow' as const) : ('deny' as const),
    };
    // 登记插件默认值：config hook 拿到宿主合并结果后会以**最终值**覆盖这里；
    // v2 入口在 agent.transform 之后同样回写最终值（见 src/v2/index.ts）。
    setEffectiveRefreshPermission(agent.name, defaultRefreshPermissionFor(agent.name));
    agentConfigs[agent.name] = base;
  }

  /**
   * 把「可热更新字段」从 `agent.config` 同步到对外快照 `agentConfigs`。
   *
   * 为什么必须同步：`agentConfigs[name]` 是 `{ ...agent.config, ... }` 的**浅拷贝**，
   * 装配时还叠加了 permission/tools 等由本插件强制的字段。v2 入口在 setup 期
   * 用 `Object.values(hooks.agent)` 抓到这批对象后，只靠 `ctx.agent.reload()`
   * 重放 transform 读它们（reload 不会重跑 setup）。若不同步，`agent.config`
   * 已经换成新模型，派发用的仍是旧快照 —— 表现为"面板显示新模型、实际仍旧模型"，
   * 必须新开主会话才生效。
   *
   * 只搬 model/variant/prompt 三个字段，**绝不整体替换**：整体替换会丢掉
   * 上面装配阶段加工出来的 permission/tools 约束（队长 bash/edit deny 等）。
   * 三个字段在快照里缺失时显式 delete，保证"用户删掉覆盖"能回到无键状态。
   */
  const syncAgentSnapshots = (): void => {
    for (const agent of agents) {
      const snapshot = agentConfigs[agent.name] as Record<string, unknown> | undefined;
      if (!snapshot) continue;
      const cfg = agent.config as Record<string, unknown>;
      for (const key of ['model', 'variant', 'prompt'] as const) {
        if (cfg[key] === undefined) delete snapshot[key];
        else snapshot[key] = cfg[key];
      }
    }
  };
  // 首次装配后即对齐一次，让 setup 期抓到的快照与 `agent.config` 同源
  syncAgentSnapshots();

  // 供 v2 入口做配置热重载：重新读取配置文件后按同一份规则重算覆盖项，
  // 并把结果写回 `agent.config` + 对外快照 `agentConfigs`（v2 的 transform
  // 重放时读的就是快照对象）。与首次加载共用 `applyAgentOverrides`，两者不会分叉。
  //
  // 用严格加载：配置写坏时抛错，调用方（v2 watcher）保留上一份有效配置；
  // 宽松加载会把坏 JSON 当成"空配置"，反而把已生效的 model/variant 回滚成内置值。
  const reloadUserConfig = (projectDirOverride?: string): Record<string, AgentOverride> => {
    const targetDir = projectDirOverride ?? projectDir;
    const fresh = loadCoHubConfigStrict(targetDir);
    const applied = applyAgentOverrides(fresh);
    // 文件级覆盖要跟着重算：否则 reload 会把上一次的 append 片段叠加进 prompt
    applyFileOverrides(loadFileOverrides(targetDir));
    syncAgentConfig();
    syncAgentSnapshots();
    return applied;
  };

  return {
    name: 'oh-my-opencode-cohub',

    // 方式一：直接返回 agent 字段（HTTP 服务器模式更可靠）
    agent: agentConfigs,

    // v2 入口用：配置热重载钩子（重新加载 JSON 并重算覆盖项）
    reloadConfig: reloadUserConfig,

    // 工具：council_session（多模型并行共识）+ close_job（中止卡住子任务）
    tool: await wrapPortableTools({ ...councilTools, ...jobTools, ...graphifyTools }),

    // v2 入口用：中立形状的原始定义（不依赖任何宿主包，见 src/tools/portable.ts）
    portableTools: { ...councilTools, ...jobTools, ...graphifyTools },

    // 方式二：config hook 再次写入（确保兼容所有模式）
    config: async (cfg: Record<string, unknown>) => {
      const c = cfg as { agent?: Record<string, unknown>; default_agent?: string };
      c.agent ??= {};

      // 兜底设置默认代理（与 opencode.json 的 default_agent 互补）
      if (!c.default_agent) {
        c.default_agent = 'co-orchestrator';
      }

      // 合并策略：
      // - opencode.json 优先（用户手动字段：mode/tools/temperature 等）
      // - hub config 的 model/variant 优先（oh-my-opencode-cohub.json 是配置源）
      // install 会将 hub config 同步写入 opencode.json，但用户可能只更新 hub config 未重装
      for (const [name, pluginConfig] of Object.entries(agentConfigs)) {
        const existing = c.agent[name] as Record<string, unknown> | undefined;
        const pc = pluginConfig as Record<string, unknown>;
        const merged: Record<string, unknown> = existing
          ? { ...pc, ...existing }
          : { ...pc };
        // hub config 的 model/variant 总是覆盖 opencode.json 中的值
        if (pc.model) merged.model = pc.model;
        if (pc.variant) merged.variant = pc.variant;
        // permission 键级合并：保留用户对具体工具（如 bash）的授权，
        // 但 council_session / close_job 按代理身份键级强制修正（防浅合并误覆盖）：
        // - co-orchestrator / co-orchestrator-gpt：council_session deny、close_job allow
        // - co-council：council_session allow、close_job deny
        // - 其余代理：双 deny
        const existingPerm0 = (merged.permission as Record<string, unknown>) ?? {};
        if (name === 'co-council') {
          merged.permission = { ...existingPerm0, council_session: 'allow' as const, ...ORCHESTRATOR_ONLY_TOOLS };
        } else if (isCaptain(name)) {
          // 在插件默认 allow 合入前读取用户的 permission 和旧版 tools。
          applyCaptainScope(merged, captainTaskPermission, existing);
        } else {
          merged.permission = { ...existingPerm0, ...COUNCIL_ONLY_TOOLS, ...ORCHESTRATOR_ONLY_TOOLS };
        }
        // Graphify 刷新权限：只读角色强制 deny（安全方向收紧）；写角色**保留用户显式值**
        // （deny / ask），仅在未设置时补插件默认 allow——绝不把用户的显式 deny 改写回 allow。
        {
          const refreshKey = GRAPHIFY_TOOL_NAMES.refresh;
          const declared = (merged.permission as Record<string, unknown>)[refreshKey];
          const declaredEffect =
            declared === 'allow' || declared === 'deny' || declared === 'ask' ? declared : undefined;
          const finalEffect =
            GRAPHIFY_WRITE_AGENTS.includes(name)
              ? (declaredEffect ?? defaultRefreshPermissionFor(name))
              : ('deny' as const);
          merged.permission = {
            ...(merged.permission as Record<string, unknown>),
            [refreshKey]: finalEffect,
          };
          // 登记最终值：工具层 refresh 判定 = 可信身份 + 最终权限（见 graphify/roles.ts）
          setEffectiveRefreshPermission(name, finalEffect);
        }
        c.agent[name] = merged;
      }

      try { writeFileAtomic(path.join(STATE_DIR, 'config-hook-ran.json'), JSON.stringify({ ran: true, count: agents.length })); } catch (err) {
        void appendLog('config', '双重注册写入文件失败', err);
      }
      void appendLog('config.hook', `config hook 注入完成: ${JSON.stringify(
        Object.entries(agentConfigs).map(([name, cfg]) => {
          const c = cfg as Record<string, unknown>;
          const prompt = typeof c.prompt === 'string' ? c.prompt : '';
          return {
            name,
            promptLen: prompt.length,
            promptPreview: prompt.slice(0, 120),
            hasModel: !!c.model,
            hasVariant: !!c.variant,
            model: c.model,
            variant: c.variant,
          };
        }),
      )}`);
      // v1 无法校验 variant 是否被 provider 声明（config hook 在构造期，探测会有循环等待），
      // 只能把 agent+model+variant 三元组写进日志供人工对照 provider 声明排查。
      logVariantInjection(agentConfigs);
    },

    'tool.execute.before': async (input, output) => {
      try {
        // 构建互斥：同一 worktree 上并发的构建命令在 before 抢占锁，
        // 冲突抛 BuildLockError（由下方 catch 上抛，不静默），防并行写坏 src/prompts/*.ts 与 dist/
        if (input.tool === 'bash') {
          const cmd = typeof output.args?.command === 'string' ? output.args.command : '';
          if (cmd && isBuildCommand(cmd)) {
            acquireBuildLock({
              stateDir: STATE_DIR,
              projectDir,
              sessionID: input.sessionID,
              callID: input.callID,
              command: cmd,
            });
          }
        }
        if (input.tool === 'task' || input.tool === 'subagent') {
          // 在一切注入前捕获原始用户 prompt（用于后续预算兜底降级）
          const rawPrompt = typeof output.args?.prompt === 'string' ? output.args.prompt : '';
          const rawDesc = typeof output.args?.description === 'string' ? output.args.description : '';
          const basePrompt = rawPrompt || rawDesc || '';
          const args = output.args ?? {};
          // v1 task 用 subagent_type；v2 原生 subagent 用 agent 指定队员
          const subagentType = input.tool === 'subagent'
            ? (typeof args.agent === 'string' ? args.agent : '')
            : (typeof args.subagent_type === 'string' ? args.subagent_type : '');
          const description = typeof args.description === 'string' ? args.description : '';

          // 现有：注册任务
          // 防御：拦截 task 非法 task_id（非 ses_ 前缀）并从 output.args 删除避免 v1 校验失败；
          // v2 subagent 的 sessionID 续作参数由宿主自行校验，不删除、不改写。
          if (input.tool === 'task' && typeof args.task_id === 'string' && args.task_id !== '' && !args.task_id.startsWith('ses_')) {
            delete output.args.task_id;
          }
          const reuseSessionId = input.tool === 'subagent' ? args.sessionID : output.args.task_id;
          const validReuseId = typeof reuseSessionId === 'string' && reuseSessionId.startsWith('ses_')
            ? reuseSessionId
            : undefined;
          // v2 subagent 对同一 running 子会话的 follow-up 会加入/继续当前子会话运行：
          // 复用并改绑已有 running job 的 callID（同一 alias），不新建第二个同 child running alias，
          // 避免多 running 共享 childID 导致 idle/finalize 歧义而永远无法收尾。
          // 绝不把 v1 的 background/subagent_type/task_id 写回 output.args（v2 e.input 保持原生字段）。
          const reboundAlias =
            input.tool === 'subagent' && validReuseId && input.callID && !tracker.getJobByCall(input.sessionID, input.callID)
              ? tracker.rebindRunningFollowUp(input.sessionID, validReuseId, input.callID)
              : undefined;
          const alias = reboundAlias ?? tracker.registerBeforeTask(input.sessionID, {
            description,
            subagent_type: subagentType,
            task_id: validReuseId,
            // OpenCode 2.x 原生 subagent 始终后台派发（即使误传 background:false 也强制后台），
            // after completed 仅表示派发成功：仅绑定 childID 保持 running，等终态证据收尾。
            background: input.tool === 'subagent'
              ? true
              : (typeof args.background === 'boolean' ? args.background : undefined),
          }, input.callID); // 按 (parentSessionID, callID) 精确关联，不再依赖共享 _lastAlias
          syncTrackerState(input.sessionID ?? '');
          tracker.pruneTerminalJobs(STALE_TASK_MS); // 清理超 30 分钟未更新的终态 job，防止 jobs Map 无限膨胀

          // 注册到 orchestration engine（诚实镜像原生 task，不自动派发/重试）
          if (orchestrationLayer && subagentType && description) {
            try {
              // 重复 before：tracker 按 (parent,callID) 幂等返回原 alias；engine 侧先查重避免
              // registerTask 的 duplicate 异常（不用 catch 当正常控制流）
              if (!orchestrationLayer.engine.getTask(alias)) {
                orchestrationLayer.engine.registerTask(
                  alias,
                  subagentType,
                  description,
                  [], // deps — 由 orchestrator 通过 prompt 指定
                );
              }
              // 注入契约上下文到 prompt：
              // 仅清理插件自生成的 goal-only 空壳契约块（含其他内容的契约块保守保留），
              // 新契约非空才追加，且文本中已保留契约块时不重复追加（简单保守去重）
              const targetField = output.args?.prompt ? 'prompt' : 'description';
              if (output.args?.[targetField] && typeof output.args[targetField] === 'string') {
                output.args[targetField] = stripExistingContracts(output.args[targetField]);
                const contractText = orchestrationLayer.contractMgr.buildPrompt({
                  goal: description,
                  prerequisites: [],
                  constraints: [],
                });
                if (contractText && !output.args[targetField].includes('<!-- CONTRACT_BEGIN -->')) {
                  output.args[targetField] += '\n' + contractText;
                }
              }
              // 原生 task 调用已被接受并启动：ready → running（异常情况结构化记录，不吞错、不假 started；
              // 未接线 DAG 依赖时 deps 为空正常 ready→running，pending 仅理论上存在）
              const lr = orchestrationLayer.engine.applyLifecycleEvent(alias, 'running');
              if (!lr.ok) {
                appendLog('orchestration', `before: applyLifecycleEvent(running) ${lr.reason} for ${alias}（状态来自实际原生生命周期，未接线 DAG 依赖不强制推进）`);
                taskDiag({
                  t: 'task',
                  callID: input.callID,
                  session: input.sessionID?.slice(0, 20),
                  alias,
                  event: 'state_changed',
                  status: orchestrationLayer.engine.getState(alias) ?? 'pending',
                  lastActivityAt: Date.now(),
                });
              } else {
                taskDiag({
                  t: 'task',
                  callID: input.callID,
                  session: input.sessionID?.slice(0, 20),
                  alias,
                  event: 'task_started',
                  status: 'running',
                  lastActivityAt: Date.now(),
                });
              }
            } catch (e) {
              appendSafeLog('orchestration', 'registerTask error', e);
            }
          }

          // 新增：构建上下文（默认不注入——所有代理默认策略均为 none，不注册/
          // 填充/读取父历史；仅显式 context_override 或用户配置 context.strategy
          // opt-in 后才会注册并注入历史详情）
          if (subagentType) {
            const strategy = typeof args.context_override === 'string'
              ? (args.context_override as ContextStrategy)
              : contextEngine.getStrategy(subagentType);
            if (strategy !== 'none') {
              const contextId = contextEngine.registerContext({ description });
              output.args ??= {};
              // prompt 是子代理实际看到的消息，description 只是 session 标题
              const targetField = typeof output.args.prompt === 'string' ? 'prompt' : 'description';

              // 填充上下文（同步等待完成，确保子代理启动前上下文已就绪）
              await contextEngine.fillContextAsync(contextId, input.sessionID, {
                strategy,
              });

              // 追加详细上下文（文件、决策、错误、依赖）；详情非空才附加——
              // 不再重复输出任务目标（目标已在本任务 prompt/契约中，避免重复膨胀）
              const details = contextEngine.formatContextDetails(contextId);
              if (details) {
                output.args[targetField] = ((targetField === 'prompt' ? output.args.prompt : description) ?? '') + details;
              }
              // 注入即消费完毕：显式释放 registry 条目（本 contextId 不会再被读取——
              // 标记消费路径 consumeMarkedContext 全仓库零调用，注入走的就是上面这次 formatContextDetails）
              contextEngine.releaseContext(contextId);

              // 诊断日志（opt-in，默认关闭）：开启后异步记录上下文注入结果，不阻塞事件循环。
              // 开启方式：COHUB_CTX_DIAG=1 或配置 diag.enabled=true；详见 context/diag-log.ts
              if (ctxDiag.enabled) {
                const finalPrompt = typeof output.args?.prompt === 'string' ? output.args.prompt : '';
                appendCtxDiag({
                  time: new Date().toISOString(),
                  session: input.sessionID?.slice(0, 20) ?? '?',
                  subagent: subagentType,
                  strategy,
                  targetField,
                  hasDetails: !!details,
                  detailsLen: details ? details.length : 0,
                  detailsPreview: details ? details.replace(/\n/g, '\\n').slice(0, 120) : '',
                  promptEnd: finalPrompt.slice(-80),
                }, ctxDiag.filePath);
              }

            }
          }
          // 全局预算兜底：超限时自动降级为裸用户 prompt，保证 JSON 永不超限
          const targetField = typeof output.args?.prompt === 'string' ? 'prompt' : 'description';
          if (output.args?.[targetField] && typeof output.args[targetField] === 'string') {
            output.args[targetField] = enforcePromptBudget(basePrompt, output.args[targetField], DEFAULT_PROMPT_MAX_TOKENS);
          }
        }
      } catch (err) {
        // 构建锁冲突：上抛让宿主/会话感知（提示等待或换 worktree），其余 hook 错误静默
        if (err instanceof BuildLockError) throw err;
        appendLog('tool.execute.before', 'hook 失败', err);
      }
    },

    // 🆕 拦截 task 工具执行后 — 更新任务状态
    'tool.execute.after': async (input, output) => {
      try {
        // 构建互斥释放：bash 构建命令执行结束后按 (sessionID, callID) 精确释放锁
        if (input.tool === 'bash') {
          const cmd = typeof input.args?.command === 'string' ? input.args.command : '';
          if (cmd && isBuildCommand(cmd)) {
            releaseBuildLock({ stateDir: STATE_DIR, projectDir, sessionID: input.sessionID, callID: input.callID });
          }
        }
        // cancel_task 集成：按 alias 或 sessionId 定位任务并中止（幂等守卫在 abortJob 内）
        if (input.tool === 'cancel_task') {
          const args = input.args as Record<string, unknown> | undefined;
          const taskId = args?.task_id;
          if (typeof taskId === 'string') {
            const aborted = tracker.abortJob(taskId);
            if (aborted && orchestrationLayer) {
              orchestrationLayer.engine.applyLifecycleEvent(aborted.job.alias, 'cancelled');
              taskDiag({
                t: 'task',
                session: input.sessionID?.slice(0, 20),
                alias: aborted.job.alias,
                event: 'task_cancelled',
                status: 'cancelled',
                lastActivityAt: Date.now(),
              });
            }
          }
          syncTrackerState(input.sessionID ?? '');
        }
        if (input.tool === 'task' || input.tool === 'subagent') {
          // after output 形态（SDK 1.17.15）：{ title, output, metadata }，
          // 从 metadata（含 v2 metadata.sessionID）/ 文本中提取子会话 session ID（仅接受 ses_ 前缀）。
          const childSessionId = extractChildSessionId(output);
          const job0 = tracker.getJobByCall(input.sessionID, input.callID);
          if (!job0) {
            // 未知 callID：不回退最近任务，仅诊断观测
            appendSafeLog('tool.execute.after', `after 未知 callID，no-op (parent=${input.sessionID?.slice(0, 20)})`);
            syncTrackerState(input.sessionID ?? '');
            return;
          }

          // P1-3 宿主 subtask 失败路径：result 可 undefined（v1.17.15 SessionPrompt.handleSubtask 失败）。
          // 没有有效工具结果不能当成功——保留 running/unknown 等原生精确终态，不访问 undefined 崩溃，
          // 后续由原生 task part error/abort 或 idle 证据精确收尾。
          if (output === undefined || output === null) {
            appendSafeLog('tool.execute.after', `after 无有效输出，不假成功 (parent=${input.sessionID?.slice(0, 20)})`);
            syncTrackerState(input.sessionID ?? '');
            return;
          }

          // P1-1 宿主 promotion：before 可能未标记 background，但 after 的原生 metadata 明确
          // background:true（宿主 shape {sessionId, background, jobId}）→ 先精确升级为后台。
          // 仅读 metadata 布尔值，绝不从 output 文本（如正文含 'background' 词）推断。
          const meta = (output as Record<string, unknown> | null)?.metadata as Record<string, unknown> | undefined;
          const metaBg = meta && typeof meta === 'object' ? meta.background : undefined;
          if (metaBg === true && !job0.background) {
            tracker.setBackgroundByCall(input.sessionID, input.callID, true);
            // job0 与 tracker 内为同一对象引用，background 已同步
          }

          // 显式结局分类：metadata 显式 status/error 优先；不从任意 output 文本推断失败
          const outcome = classifyTaskAfter(output);
          if (outcome.status === 'cancelled' || outcome.status === 'errored') {
            // task 工具调用明确失败/取消：按 (parent,callID) 精确落真实终态（前台/后台均适用），
            // 不经过后台"只绑定不终结"的 applyCallUpdate 路径
            const term = outcome.status === 'cancelled' ? 'cancelled' : 'errored';
            const up = tracker.finalizeByCall(input.sessionID, input.callID, (childSessionId ?? job0.sessionId) || undefined, term);
            syncTrackerState(input.sessionID ?? '');
            if (up.ok && up.alias && orchestrationLayer) {
              orchestrationLayer.engine.applyLifecycleEvent(up.alias, term === 'cancelled' ? 'cancelled' : 'failed');
            }
            taskDiag({
              t: 'task',
              callID: input.callID,
              session: input.sessionID?.slice(0, 20),
              alias: up.ok ? up.alias : job0.alias,
              event: term === 'cancelled' ? 'task_cancelled' : 'task_failed',
              status: term === 'cancelled' ? 'cancelled' : 'failed',
              durationMs: Date.now() - job0.createdAt,
              lastActivityAt: Date.now(),
            });
            return;
          }
          // 正常工具返回（或后台显式 running）：前台终结 / 后台仅绑定 childID 保持 running
          const up = tracker.updateAfterTaskByCall(input.sessionID, input.callID, 'completed', childSessionId);
          syncTrackerState(input.sessionID ?? '');
          if (up.ok && orchestrationLayer) {
            try {
              if (!job0.background) {
                // 前台：task 工具同步返回即明确完成 → 引擎镜像 completed（矛盾终态不覆盖）
                const lr = orchestrationLayer.engine.applyLifecycleEvent(job0.alias, 'completed');
                if (!lr.ok) appendLog('orchestration', `after: applyLifecycleEvent(completed) ${lr.reason} for ${job0.alias}`);
                // 从 output.output 文本提取契约（output 为对象，不假设 string）
                const text = typeof output === 'string'
                  ? output
                  : (typeof (output as Record<string, unknown> | null)?.output === 'string'
                    ? (output as Record<string, string>).output
                    : '');
                if (text) {
                  const contract = orchestrationLayer.contractMgr.extract(text);
                  if (contract) orchestrationLayer.engine.setResult(job0.alias, contract.keyResult, contract);
                }
                taskDiag({
                  t: 'task',
                  callID: input.callID,
                  session: input.sessionID?.slice(0, 20),
                  alias: job0.alias,
                  event: 'task_completed',
                  status: 'completed',
                  durationMs: Date.now() - job0.createdAt,
                  lastActivityAt: Date.now(),
                });
              } else {
                // 后台：after 只确认"调用已派发"，不证明子会话完成——先绑定 childID 保持 running，
                // 再补一次有界终态核验（P1-2：首次 child 绑定前 idle 可能已丢失，这里兜底收尾）。
                // 正常情况 child 尚无终态消息（messages=[]）→ reconcile 返回 'unknown' → 仍 running。
                // P2-2 早到 idle 结果捕获补回：快照（alias/parent/call/child/createdAt/agent）与
                // 本次调用身份（wasRunningAtAfter）须在第一个 await（reconcileJobTerminal）前固定，
                // 确认 completed 后补捕获（质量/token/复用预算/显式依赖传播随 idle 共用路径写回）。
                const snapAlias = job0.alias;
                const snapParent = job0.parentSessionId;
                const snapCall = job0.callID;
                const snapChild = childSessionId ?? job0.sessionId;
                const snapCreatedAt = job0.createdAt;
                const snapAgent = job0.agent;
                const wasRunningAtAfter = job0.status === 'running';
                taskDiag({
                  t: 'task',
                  callID: input.callID,
                  session: input.sessionID?.slice(0, 20),
                  alias: job0.alias,
                  event: 'state_changed',
                  status: 'running',
                  lastActivityAt: Date.now(),
                });
                // 第一个 await（reconcile）前仅观察当前采样代次、不递增：await 期间并发 idle
                // 若已收尾 completed 并分配新代次，本 after 不得借用其 completed 状态额外捕获
                // （递增代次会使 idle 有效采样失效，Board 变输入未知）。
                const seqAtAfter = samplingSeq.get(snapAlias) ?? 0;
                // reconcile 返回"本次实际完成 running→completed"才补捕获：
                // 由并发 idle 收尾（竞态复核拦截，本次未实际收尾）/ 无终态证据保持 running /
                // finalize 失败 / 非 completed 终态 → false → 不补捕获、不递增代次。
                const finalizedByThis = await reconcileJobTerminal(job0);
                // 仅本次 after 负责收尾（wasRunningAtAfter 防重复 after 重复捕获）且确认 completed、
                // 已绑定 childID 时才补捕获；failed/权限终态/仍 running 不捕获、不虚构质量数据。
                if (finalizedByThis && wasRunningAtAfter && snapChild) {
                  // 代次未变：await 期间无更新的采样请求 → 本捕获仍为最新；已变 → 过期不采样
                  // （首次 after 时 Map 尚无条目：左侧必须与 await 前初始化一致用 ??0，
                  // 否则 undefined !== seqAtAfter(0) 会让早到 idle 补捕获全部失效）
                  if ((samplingSeq.get(snapAlias) ?? 0) === seqAtAfter) {
                    const nowJob = snapCall
                      ? tracker.getJobByCall(snapParent, snapCall)
                      : tracker.getJobBySessionId(snapChild);
                    if (nowJob && nowJob.status === 'completed' && nowJob.alias === snapAlias && nowJob.sessionId === snapChild) {
                      // 代次在确认后分配：本捕获为最新采样请求（先于本 after 的并发 idle 捕获将被拦截），
                      // 与 idle 共用同一 samplingSeq 守卫——旧请求迟到不覆盖新结果。
                      const seq = seqAtAfter + 1;
                      samplingSeq.set(snapAlias, seq);
                      captureAndWriteBack({
                        alias: snapAlias,
                        parentSessionId: snapParent,
                        callID: snapCall,
                        childSessionId: snapChild,
                        agent: snapAgent,
                        createdAt: snapCreatedAt,
                        seq,
                      });
                    }
                  }
                }
              }
            } catch (e) {
              appendSafeLog('orchestration', 'afterTask engine 同步失败', e);
            }
          }
        }
      } catch (err) {
        appendSafeLog('tool.execute.after', 'hook 失败', err);
      }
    },

    // 🆕 监听 session 事件 — 背景任务完成时更新状态
    event: async (input) => {
      try {
        const e = input.event as { type: string; properties?: unknown };
        const props = e.properties as Record<string, unknown> | undefined;
        const sessionId = extractSessionIdFromEvent(props);

        if (e.type === 'experimental.job.updated') {
          // 2.7+ 原生 subagent job 结构化终态：只消费可信字段，不读消息、不依赖正文；
          // running 等非终态忽略，旧轮/迟到终态不得结算新轮，重复终态幂等零副作用。
          const info = props?.info as Record<string, unknown> | undefined;
          if (!info || info.kind !== 'subagent') return;
          const parentSessionId = typeof info.sessionID === 'string' && info.sessionID ? info.sessionID : undefined;
          const childSessionId = typeof info.childSessionID === 'string' && info.childSessionID ? info.childSessionID : undefined;
          if (!parentSessionId || !childSessionId) return;
          if (info.id != null && info.id !== '' && info.id !== childSessionId) {
            appendSafeLog('event', `job.updated child 标识冲突，不结算 (parent=${parentSessionId.slice(0, 20)})`);
            return;
          }
          const term = classifyNativeJobStatus(info.status);
          if (!term) return; // running 或未知状态：保持 running
          const time = info.time as Record<string, unknown> | undefined;
          const started = typeof time?.started === 'number' && Number.isFinite(time.started) ? time.started : undefined;
          if (started === undefined) {
            appendSafeLog('event', `job.updated 缺少 started，不结算 (child=${childSessionId.slice(0, 20)})`);
            return;
          }
          const active = tracker.findActiveByChildSessionId(childSessionId);
          if (!active.ok) {
            appendSafeLog('event', `job.updated ${active.reason} 不结算 (child=${childSessionId.slice(0, 20)})`);
            return;
          }
          const job = active.job;
          if (job.parentSessionId !== parentSessionId) {
            appendSafeLog('event', `job.updated owner 不一致不结算 (child=${childSessionId.slice(0, 20)})`);
            return;
          }
          // 首次注册时间下界：运行中 follow-up 保留原 started 仍可结算；结束后续作的新 started
          // 才会 >= 新轮 registeredAt，旧轮终态重放被拒绝。
          if (started < (job.registeredAt ?? job.createdAt)) {
            appendSafeLog('event', `job.updated 旧轮事件不结算新调用 (child=${childSessionId.slice(0, 20)})`);
            return;
          }
          const eventCreated = typeof props?.eventCreated === 'number' && Number.isFinite(props.eventCreated)
            ? props.eventCreated
            : undefined;
          const completedAt = typeof time?.completed === 'number' && Number.isFinite(time.completed)
            ? time.completed
            : undefined;
          if (
            (completedAt !== undefined && completedAt < job.createdAt) ||
            (eventCreated !== undefined && eventCreated < job.createdAt)
          ) {
            appendSafeLog('event', `job.updated 迟到终态不结算新调用 (child=${childSessionId.slice(0, 20)})`);
            return;
          }
          const snapshot = {
            parentSessionId,
            callID: job.callID,
            alias: job.alias,
            childSessionId,
            createdAt: job.createdAt,
          };
          const seqAt = samplingSeq.get(snapshot.alias) ?? 0;
          const finalizedByThis = commitJobTerminal(snapshot, term);
          // 成功仅由本次实际 running→completed 唯一触发一次捕获；与 idle/after 共用采样代次守卫
          if (finalizedByThis && (samplingSeq.get(snapshot.alias) ?? 0) === seqAt) {
            const nowJob = snapshot.callID
              ? tracker.getJobByCall(parentSessionId, snapshot.callID)
              : tracker.getJobBySessionId(childSessionId);
            if (
              nowJob && nowJob.status === 'completed' && nowJob.alias === snapshot.alias &&
              nowJob.sessionId === childSessionId && nowJob.createdAt === snapshot.createdAt
            ) {
              const seq = seqAt + 1;
              samplingSeq.set(snapshot.alias, seq);
              captureAndWriteBack({
                alias: snapshot.alias,
                parentSessionId,
                callID: snapshot.callID,
                childSessionId,
                agent: job.agent,
                createdAt: snapshot.createdAt,
                seq,
              });
            }
          }
          return;
        } else if (e.type === 'session.idle') {
          if (!sessionId) return;
          // 唯一活动归属定位：已结束历史不参与计数（修复复用场景新调用永不收尾）
          const active = tracker.findActiveByChildSessionId(sessionId);
          syncTrackerState(tracker.currentParentSessionId);
          if (!active.ok) {
            // no-match（无 running）或 ambiguous（多个 running 共享 childID）：保守不操作
            appendSafeLog('event', `session.idle ${active.reason} 不操作 (session=${sessionId.slice(0, 20)})`);
            return;
          }
          const job = active.job;
          const eventCreated = typeof props?.eventCreated === 'number' && Number.isFinite(props.eventCreated)
            ? props.eventCreated
            : undefined;
          // v2 事件重放守卫：早于本 alias 当前轮次边界的 idle/execution.succeeded 不得结算新调用
          if (eventCreated !== undefined && eventCreated < job.createdAt) {
            appendSafeLog('event', `session.idle 旧轮事件不结算新调用 (session=${sessionId.slice(0, 20)})`);
            return;
          }

          // 有界终态证据验证 + 竞态复核 + 落真实终态（与 after 绑定后补核验共用同一 reconcile）
          // 代次守卫：每 alias 采样序号递增，仅最新采样请求可提交（未知亦遵守），
          // 同 alias/callID/childID 并发 idle 的旧 capture 迟到不得覆盖新结果。
          // 先惰性清理已回收 job（被 prune）的序号条目，避免映射无界增长。
          for (const [a] of samplingSeq) {
            if (!tracker.getJobByAlias(a)) samplingSeq.delete(a);
          }
          // 快照与序号必须在第一个 await（reconcileJobTerminal）之前捕获分配：
          // 旧 idle verify 迟到若在 await 后才分配序号，会取得更大序号使新采样失效（旧采样反而写回）。
          const qAlias = job.alias;
          const qParent = job.parentSessionId;
          const qCall = job.callID;
          const qCreatedAt = job.createdAt;
          const qAgent = job.agent;
          const seq = (samplingSeq.get(qAlias) ?? 0) + 1;
          samplingSeq.set(qAlias, seq);

          await reconcileJobTerminal(job);

          // await 后立刻检查是否过期：期间已有更新的采样请求（新 idle 已注册）→ 本请求过期，
          // 不发起采样/写回——旧 verify 迟到不得采样，也不撤销最新 unknown 写回。
          if (samplingSeq.get(qAlias) !== seq) return;

          // 捕获子代理结果用于依赖传播 + 质量回送（P0-1 负反馈闭环）。
          // 必须持有 alias+parent+call+child+createdAt 快照，异步 then 回来复核仍同一 job 再写回
          // （两次同 child 复用输出不同 quality：旧记录不能被新结果覆盖，且不按 sessionId 首条匹配）。
          captureAndWriteBack({
            alias: qAlias,
            parentSessionId: qParent,
            callID: qCall,
            childSessionId: sessionId,
            agent: qAgent,
            createdAt: qCreatedAt,
            seq,
          });
        } else if (e.type === 'session.deleted') {
          if (!sessionId) return;
          // 明确结局（宿主删除/中断会话）：按真实结局收尾，不自动重试、不假成功。
          // 优先按唯一 active 的 (parent,callID) 精确终结；legacy 无 callID 走唯一关联兜底。
          const active = tracker.findActiveByChildSessionId(sessionId);
          const up = active.ok && active.job.callID
            ? tracker.finalizeByCall(active.job.parentSessionId, active.job.callID, sessionId, 'errored')
            : tracker.updateByChildSessionId(sessionId, 'errored');
          syncTrackerState(tracker.currentParentSessionId);
          if (up.ok && up.alias && orchestrationLayer) {
            orchestrationLayer.engine.applyLifecycleEvent(up.alias, 'failed');
          }
          taskDiag({
            t: 'task',
            session: sessionId.slice(0, 20),
            alias: up.alias,
            event: 'task_failed',
            status: 'failed',
            lastActivityAt: Date.now(),
          });
        } else if (e.type === 'message.part.updated') {
          // 原生 task part 明确失败/取消结局：按父 session + 调用精确映射。
          // 关联优先 (parent, part.callID)；兼容已登记 (parent, part.id)（宿主 subtask 失败路径
          // 用 part.id 作调用标识，后续错误 part.callID 可能不同）。两键分别命中不同 alias → 拒绝歧义不猜。
          // 仅对已登记的确切 part id 回退，不建立任意错误关联。
          // part.completed 不代表子会话完成（后台调用返回即 completed），交 idle+证据收尾。
          const part = props?.part as Record<string, unknown> | undefined;
          if (!part || part.type !== 'tool' || (part.tool !== 'task' && part.tool !== 'subagent')) return;
          const pstate = part.state as Record<string, unknown> | undefined;
          const pstatus = pstate?.status;
          if (pstatus !== 'error' && pstatus !== 'cancelled') return; // 仅明确失败/取消结局
          const parentSessionID = typeof part.sessionID === 'string' ? part.sessionID : undefined;
          if (!parentSessionID) return; // 缺 sessionID 不关联
          const partCallID = typeof part.callID === 'string' ? part.callID : undefined;
          const partID = typeof part.id === 'string' ? part.id : undefined;
          const byCall = partCallID ? tracker.getJobByCall(parentSessionID, partCallID) : undefined;
          const byId = partID ? tracker.getJobByCall(parentSessionID, partID) : undefined;
          if (byCall && byId && byCall.alias !== byId.alias) return; // 歧义：两键命中不同 alias，拒绝不猜
          const job = byCall ?? byId;
          if (!job || job.status !== 'running') return; // 未知关联不回退；已终态幂等
          const term = pstatus === 'cancelled' ? 'cancelled' : 'errored';
          const up = tracker.finalizeByCall(parentSessionID, job.callID!, job.sessionId || undefined, term);
          syncTrackerState(tracker.currentParentSessionId);
          if (up.ok && up.alias && orchestrationLayer) {
            orchestrationLayer.engine.applyLifecycleEvent(up.alias, term === 'cancelled' ? 'cancelled' : 'failed');
          }
          taskDiag({
            t: 'task',
            session: parentSessionID.slice(0, 20),
            alias: up.ok ? up.alias : job.alias,
            event: term === 'cancelled' ? 'task_cancelled' : 'task_failed',
            status: term === 'cancelled' ? 'cancelled' : 'failed',
            lastActivityAt: Date.now(),
          });
        } else if (e.type === 'session.status') {
          if (!sessionId) return;
          const status = props?.status as Record<string, unknown> | undefined;
          // 宿主 retry：仅观测 attempt/next，不终结（重试中的临时错误不是最终结局）
          if (status?.type === 'retry') {
            taskDiag({
              t: 'task',
              session: sessionId.slice(0, 20),
              event: 'retry_scheduled',
              status: 'running',
              retryAttempt: typeof status.attempt === 'number' ? status.attempt : undefined,
              retryNextMs: typeof status.next === 'number' ? status.next - Date.now() : undefined,
              lastActivityAt: Date.now(),
            });
            appendLog('event', `session.status retry 观测 (session=${sessionId.slice(0, 20)} attempt=${String(status.attempt)})`);
          }
        } else if (e.type === 'session.error') {
          // sessionID 缺失：不归给任何任务
          if (!sessionId) {
            appendSafeLog('event', 'session.error 缺少 sessionID，不关联任何任务', props?.error);
            return;
          }
          // 不凭 isRetryable 推断必成功：API 错误可能只是宿主重试中的临时错误，
          // 保守仅观测不终结；最终结局由 session.deleted / idle+终态证据确认。
          if (ctxDiag.enabled) {
            const info = classifyRateLimit(props?.error);
            taskDiag({
              t: 'task',
              session: sessionId.slice(0, 20),
              event: 'rate_limit_detected',
              status: 'running',
              rateLimitKind: info.kind,
              retryAfterMs: info.retryAfterMs,
              lastActivityAt: Date.now(),
            });
          }
          appendSafeLog('event', `session.error 仅观测不终结 (session=${sessionId.slice(0, 20)})`, props?.error);
        }
      } catch (err) {
        appendSafeLog('event', '事件处理失败', err);
      }
    },

    // 🆕 注入 Background Job Board
    'experimental.chat.messages.transform': async (input, output) => {
      try {
        if (!output.messages || !Array.isArray(output.messages)) return;

        // 诊断 + 修复：对所有 user 消息确保有 text part（防止 API 报 empty content）
        if (output.messages) {
          for (let d = 0; d < output.messages.length; d++) {
            const msg = output.messages[d];
            if (msg.info?.role !== 'user') continue; // 不碰 assistant/system 消息
            const parts = msg.parts;
            if (!parts || !Array.isArray(parts) || parts.length === 0) {
              msg.parts = [{ type: 'text', text: ' ' }] as any;
              void appendLog('messages.transform',
                `⚠️ 消息[${d}] role=user parts为空，已推入占位text part`);
            } else {
              const hasTextPart = parts.some(p => p.type === 'text');
              if (!hasTextPart) {
                (msg.parts as any[]).push({ type: 'text', text: ' ' });
                void appendLog('messages.transform',
                  `⚠️ 消息[${d}] role=user parts无text类型(types=[${parts.map(p => p.type).join(',')}])，已推入占位text part`);
              }
            }
          }
        }

        // 从最后一条 user 消息提取 sessionID
        let lastUserMsg: (typeof output.messages)[number] | undefined;
        let sessionID: string | undefined;
        for (let i = output.messages.length - 1; i >= 0; i--) {
          const m = output.messages[i];
          if (m.info?.role === 'user') {
            lastUserMsg = m;
            sessionID = m.info?.sessionID as string | undefined;
            break;
          }
        }

        // hook 上下文显式传入的当前 sessionID 优先（v2 session.hook('context') 的 e.sessionID
        // 不在 AI message 上，由桥接层同时放进 input.sessionID 与 info.sessionID）；
        // 缺失时回退最后一条 user 消息自带的 info.sessionID。绝不回退 tracker 全局最近会话，
        // 也不按 prompt 文本内容（含占位 prompt）过滤或猜测会话。
        const hookSessionID = (input as { sessionID?: unknown } | undefined)?.sessionID;
        if (typeof hookSessionID === 'string' && hookSessionID.length > 0) {
          sessionID = hookSessionID;
        }

        if (!lastUserMsg) return;

        // 防御：parts 不存在、非数组、或为空数组时，推入占位 text part
        if (!lastUserMsg.parts || !Array.isArray(lastUserMsg.parts) || lastUserMsg.parts.length === 0) {
          lastUserMsg.parts = [{ type: 'text', text: ' ' }] as any;
          void appendLog('messages.transform',
            `⚠️ lastUserMsg parts为空，已推入占位text part (session=${sessionID?.slice(0,20) ?? '?'})`);
        } else if (!lastUserMsg.parts.some(p => p.type === 'text')) {
          // parts 存在但没有任何 text 类型，推入一个空 text part
          lastUserMsg.parts.push({ type: 'text', text: ' ' } as any);
          void appendLog('messages.transform',
            `⚠️ lastUserMsg parts无text类型，已推入占位text part (session=${sessionID?.slice(0,20) ?? '?'})`);
        }

        // 1. 注入 Background Job Board（仅当 sessionID 为有效非空字符串时注入，
        //    否则跳过注入——避免 tracker 全局回退导致跨会话泄漏）
        if (typeof sessionID === 'string' && sessionID.length > 0) {
          // 复用建议：仅策略启用时传入预算（关闭/非法回退默认时不传 → Board 与旧版一致）
          const board = tracker.getBoardText(
            sessionID,
            reuseBudget.enabled ? { maxInputTokens: reuseBudget.maxInputTokens } : undefined,
          );
          if (board) {
            for (let j = lastUserMsg.parts.length - 1; j >= 0; j--) {
              const part = lastUserMsg.parts[j];
              if (part.type === 'text') {
                part.text = (part.text || '') + '\n\n' + board;
                break;
              }
            }
          }
        }


        // 兜底：注入完成后若 lastUserMsg content 仍为空，设非空占位
        {
          let userContent = '';
          for (const p of lastUserMsg.parts ?? []) {
            if (p.type === 'text') userContent += (p.text ?? '');
          }
          if (!userContent.trim()) {
            for (const p of lastUserMsg.parts ?? []) {
              if (p.type === 'text') { p.text = ' '; break; }
            }
            void appendLog('messages.transform',
              `⚠️ 注入后 content 为空，已设空格占位 (session=${sessionID?.slice(0,20) ?? '?'})`);
          }
        }

      } catch (err) {
        appendLog('messages.transform', 'hook 失败', err);
      }
    },

    'experimental.chat.system.transform': async (input, output) => {
      // 将中文语言指令、并行工具调用指令与 Graphify 角色引导注入到系统提示词中
      try {
        if (output?.system && Array.isArray(output.system)) {
          output.system.push(CHINESE_LANGUAGE_INSTRUCTION);
          output.system.push(PARALLEL_TOOL_INSTRUCTION);
          // Graphify 引导集中一处注入：只在能核实 agent 时注入（disabled 时工具集为空，
          // 这里也不会命中引导表；写角色被用户只读覆盖时降级为只读措辞）。
          const guide = graphifyGuidanceFor(input, sessionGraphifyAgents);
          if (guide) output.system.push(guide);
        }
      } catch (err) {
        appendLog('system.transform', 'hook 失败', err);
      }
    },

    // 记录 sessionID → agent：system.transform 拿不到 agent，只能在这里取
    // （v1 SDK 的 chat.message input 带可选 agent；v2 入口另有直接传参）。
    'chat.message': async (input) => {
      try {
        const raw = (input ?? {}) as Record<string, unknown>;
        rememberSessionAgent(raw.sessionID, raw.agent);
      } catch (err) {
        appendLog('chat.message', '记录 session/agent 失败', err);
      }
    },

    dispose: async () => {
      clearInterval(cleanupTimer);
      clearInterval(contextCleanupTimer);
      samplingSeq.clear(); // 采样代次守卫随插件生命周期释放
      // Graphify：kill 在途子进程 + 清空缓存（无 watch / 定时器 / LLM）。
      // 只释放自己那一代：旧插件实例的 dispose 不得杀掉新代次的共享实例。
      disposeGraphify(graphifyGeneration);
    },
  };
};

export const server = CoHubPlugin;
/** OpenCode 2.x 入口按名复用同一工厂，避免把插件逻辑复制成两份 */
export { CoHubPlugin };
export default CoHubPlugin;
