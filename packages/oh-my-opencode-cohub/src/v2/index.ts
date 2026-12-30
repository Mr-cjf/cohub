/**
 * OpenCode 2.x 入口
 *
 * 这是 `oh-my-opencode-cohub` 在 OpenCode 2.x 上的服务器入口，通过
 * `package.json` 的 `exports["./server"]` 暴露（v2 优先解析该子路径，
 * 1.x 只读根导出，因此两代可以共存于同一个 npm 包）。
 *
 * 设计取向：**不重写编排逻辑**。`src/index.ts` 里那套上下文引擎、任务追踪、
 * 编排引擎、council 等业务模块都有完整的单元测试覆盖，把它们全部改写成 v2 风格会引入
 * 与"适配新宿主"无关的回归面。这里的做法是：
 *
 * 1. 用 `compat.ts` 把 v2 的 `ctx` 反向适配成 v1 的 `PluginInput`；
 * 2. 直接调用 v1 的插件工厂拿到它产出的 hooks 对象；
 * 3. 把 hooks 里的每个能力**翻译**成 v2 的 domain 注册。
 *
 * 代价是保留了 v1 的部分词汇（`path/body/query` 调用风格），收益是业务逻辑零分叉。
 */
import { CoHubPlugin } from '../index';
import { createV1Input } from './compat';
import { toV1Event, mapEventType } from './events';
import {
  applyAgentDefinition,
  resolveConfig,
  toV2Model,
  wrapToolInput,
  setZod,
  type V1AgentLike,
} from './adapt';
import { backfillVariants, type DeclaredVariant, type VariantBackfillCatalog } from './variant-backfill';
import { watchConfigFiles } from './hot-reload';
import { setEffectiveRefreshPermission } from '../graphify/roles';
import { applyCaptainGuardHook, isCaptainTool } from './captain-guard';
import { withResolvedCallerAgent } from './tool-caller';
import { CAPTAIN_ACP_SESSION_TOOLS, listTeamMembers, isCaptain } from '../orchestrator-task-scope';
import {
  USER_CONFIG_PATH,
  PROJECT_CONFIG_RELATIVE,
  type AgentOverride,
} from '../config/loader';
import type { PortableToolDefinition } from '../tools/portable';
import { z } from 'zod';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** v2 `Plugin.define` 的返回形状（不 import @opencode/plugin，保持零运行时依赖） */
export interface V2PluginDefinition {
  id: string;
  setup: (ctx: V2Context) => Promise<() => void> | (() => void);
}

interface ModelDomain {
  transform?: (fn: (editor: VariantBackfillCatalog) => void) => unknown;
  reload?: () => unknown;
}

/** 只声明我们真正用到的 v2 上下文能力，避免把宿主类型变成硬依赖 */
interface V2Context {
  location?: { directory?: string };
  options?: Record<string, unknown>;
  catalog?: ModelDomain;
  model?: ModelDomain & {
    list?: () => unknown;
    default?: (input?: unknown) => Promise<unknown> | unknown;
  };
  agent?: {
    transform: (fn: (editor: V2AgentEditor) => void) => Promise<unknown>;
    /** 重放已注册的 transform（不会重跑 setup），配置热重载依赖它 */
    reload?: () => Promise<unknown> | unknown;
  };
  tool?: {
    transform: (fn: (editor: V2ToolEditor) => void) => Promise<unknown>;
    hook: (name: 'execute.before' | 'execute.after', fn: (input: unknown) => unknown) => Promise<unknown>;
  };
  session?: {
    hook: (name: string, fn: (input: unknown) => unknown) => Promise<unknown>;
    /** 读取会话元数据（含绑定的 agent id），用于运行时队长守卫 */
    get?: (input: { sessionID: string }) => Promise<Record<string, unknown> | undefined>;
  };
  shell?: {
    hook: (name: 'create.before', fn: (input: unknown) => unknown) => Promise<unknown>;
  };
  event?: {
    subscribe: (options?: { types?: readonly string[] }) => AsyncIterable<{
      type?: string;
      id?: string;
      created?: number;
      location?: { directory?: string };
      data?: Record<string, unknown>;
    }>;
  };
  permission?: {
    hook: (name: 'evaluate', fn: (input: unknown) => unknown) => Promise<unknown>;
    /** 按会话的实际规则求值（deny 拒绝、ask 等待用户、allow 放行） */
    assert?: (input: {
      sessionID: string;
      agent?: string;
      action: string;
      resources: string[];
    }) => Promise<unknown>;
  };
}

interface V2AgentEditor {
  list: () => ReadonlyArray<{ id: string }>;
  get: (id: string) => Record<string, unknown> | undefined;
  update: (id: string, fn: (agent: Record<string, unknown>) => void) => void;
  default: (id: string | undefined) => void;
}

interface V2ToolEditor {
  list: () => ReadonlyArray<{ id: string }>;
  add: (tool: Record<string, unknown>) => void;
  update: (id: string, fn: (tool: Record<string, unknown>) => void) => void;
}

/** v1 插件工厂产出的 hooks（只取我们桥接的部分） */
interface V1Hooks {
  agent?: Record<string, V1AgentLike>;
  tool?: Record<string, V1ToolDefinition>;
  /** 中立形状的原始工具定义（v2 入口消费，不依赖宿主包） */
  portableTools?: Record<string, PortableToolDefinition>;
  config?: (cfg: Record<string, unknown>) => Promise<void>;
  event?: (input: { event: unknown }) => Promise<void>;
  'tool.execute.before'?: (input: V1ToolInput, output: { args: Record<string, unknown> }) => Promise<void>;
  'tool.execute.after'?: (input: V1ToolInput, output: Record<string, unknown>) => Promise<void>;
  'experimental.chat.messages.transform'?: (
    input: Record<string, unknown>,
    output: { messages: V1Message[] },
  ) => Promise<void>;
  'experimental.chat.system.transform'?: (
    input: Record<string, unknown>,
    output: { system: string[] },
  ) => Promise<void>;
  dispose?: () => Promise<void>;
  /**
   * 配置热重载钩子（**v2 入口专用**，v1 宿主不消费）。
   *
   * 重新读取配置文件、按与首次加载相同的规则重算覆盖项并写回 agents，
   * 返回本次生效的覆盖映射（诊断用）。调用后需要 `ctx.agent.reload()`
   * 让 transform 重放，改动才会落到宿主状态。
   */
  reloadConfig?: (projectDir?: string) => Record<string, AgentOverride>;
}

interface V1ToolInput {
  tool: string;
  sessionID: string;
  callID: string;
  args?: Record<string, unknown>;
}

interface V1ToolDefinition {
  description: string;
  args: unknown;
  execute: (args: unknown, context: unknown) => Promise<unknown>;
}

/** v1 的消息块（transform hook 里操作的对象） */
interface V1Message {
  info?: { role?: string; sessionID?: string; id?: unknown };
  parts?: Array<{ type?: string; text?: string }>;
}

/**
 * v2 的 `session.hook('context')` 给的是 `{ system: SystemPart[], messages: Message[] }`，
 * 而 v1 的 hook 分别操作 `system: string[]` 与 `{ info: { role }, parts: [] }` 形态的消息块。
 * 这里做双向搬移，让 v1 的业务逻辑（中文指令注入、Background Job Board）原样复用。
 */
function systemPartsToText(parts: unknown): string[] {
  if (!Array.isArray(parts)) return [];
  return parts
    .map((p) => (p && typeof p === 'object' ? (p as { text?: unknown }).text : undefined))
    .filter((t): t is string => typeof t === 'string');
}

function textToSystemParts(texts: string[]): Array<{ type: 'text'; text: string }> {
  return texts.map((text) => ({ type: 'text' as const, text }));
}

/** v2 Message（`{ id, role, content: [] }`）→ v1 消息块（`{ info, parts }`）；显式附带当前会话 sessionID */
function toV1Messages(messages: unknown[], sessionID?: string): V1Message[] {
  const out: V1Message[] = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const msg = m as { id?: unknown; role?: unknown; content?: unknown };
    const parts: Array<{ type?: string; text?: string }> = [];
    if (Array.isArray(msg.content)) {
      for (const c of msg.content) {
        if (!c || typeof c !== 'object') continue;
        const part = c as { type?: unknown; text?: unknown };
        // v2 的 "text" part 与 v1 的 text part 同名；其余（media/tool-call/tool-result）
        // v1 侧不处理，跳过即可（Board 只关心文本）
        if (part.type === 'text' && typeof part.text === 'string') {
          parts.push({ type: 'text', text: part.text });
        }
      }
    }
    out.push({
      info: {
        role: typeof msg.role === 'string' ? msg.role : undefined,
        sessionID: typeof sessionID === 'string' && sessionID.length > 0 ? sessionID : undefined,
        id: msg.id,
      },
      parts,
    });
  }
  return out;
}

/**
 * 把 v1 hook 改写后的文本回写到 v2 消息。
 *
 * 只回写 `text` part 的文本内容，不新增/删除 part，也不碰其他类型——
 * v1 的 Board 注入语义就是"在最后一条 user 消息末尾追加文本"。
 */
function applyV1Messages(target: unknown[], transformed: V1Message[]): void {
  for (let i = 0; i < target.length && i < transformed.length; i++) {
    const t = target[i] as { content?: unknown };
    const src = transformed[i];
    if (!t || typeof t !== 'object' || !Array.isArray(t.content) || !src?.parts) continue;
    // 位置对齐回写：把 v1 parts 里的 text 依次覆盖 v2 的 text parts
    const srcTexts = src.parts.filter((p) => p.type === 'text');
    let k = 0;
    for (const part of t.content) {
      if (!part || typeof part !== 'object') continue;
      const p = part as { type?: unknown; text?: unknown };
      if (p.type !== 'text') continue;
      const next = srcTexts[k++];
      if (next && typeof next.text === 'string') p.text = next.text;
    }
  }
}

export { buildVariantBody } from './variant-backfill';

/**
 * 构造 v2 插件定义。
 *
 * 注意 `setup` 里对 v1 工厂的调用是**一次性的**：v1 工厂在调用期间会启动
 * 两个定时器（过期任务清理 / 上下文清理），v2 没有对应的 dispose 时机，
 * 因此把清理函数交给 setup 返回的 cleanup，由宿主在卸载插件时调用。
 */
export function createV2Plugin(): V2PluginDefinition {
  return {
    id: 'oh-my-opencode-cohub',
    setup: async (ctx: V2Context) => {
      const v1Input = createV1Input(ctx);

      // v1 工厂的第二个参数是插件 options（来自 opencode.json 的 plugins 条目）
      const options = ctx.options ?? {};

      // 关键：v1 工厂是纯函数式的（返回 hooks 对象），不会自己注册任何东西
      const hooks = (await (CoHubPlugin as unknown as (
        input: unknown,
        options: unknown,
        nativeToolWrapping: false,
      ) => Promise<V1Hooks>)(v1Input, options, false)) ?? {};

      // ---------- 诊断 ----------
      // COHUB_V2_DIAG=1 时把注册结果写到文件，便于在真实宿主里核对（默认关闭）
      const diagFile = process.env.COHUB_V2_DIAG
        ? path.join(os.tmpdir(), 'cohub-v2-diag.log')
        : undefined;
      const diag = (m: string) => {
        if (!diagFile) return;
        try {
          fs.appendFileSync(diagFile, `[${new Date().toISOString()}] ${m}\n`);
        } catch {
          // 诊断失败不影响插件
        }
      };

      // ---------- 1. 代理注册 ----------
      // v2 的 AgentEditor 没有 add()，但 update() 对未知 id 会创建条目
      // （已用 OpenCode 2.2.5 真实二进制验证）。因此 13 个代理逐个 update 即可。
      //
      // ⚠️ 热重载关键：`agentDefs` 是 **可变引用**（const 数组、内容可改）。
      // host 的 `agent.reload()` 只重放 transform、**不重跑 setup**，所以配置变更
      // 必须写进这些对象，重放时才能读到新值（实测见 hot-reload 的探针结论）。
      const agentDefs = Object.values(hooks.agent ?? {});
      diag(`agentDefs=${agentDefs.length} names=${agentDefs.map((d) => d.name).join(',')}`);

      // 从宿主读一次真实上下文，用于把变更事实交给上游
      const projectDirectory = ctx.location?.directory;

      // 快照「配置只写了哪些字段」，用于判断某代理是否被用户覆盖（诊断/统计用）
      let activeOverrides: Record<string, AgentOverride> = {};

      // ---------- 补齐 agent 声明的 variant ----------
      const domain = ctx.model?.transform ? ctx.model : ctx.catalog;
      const collectDeclaredVariants = (): DeclaredVariant[] => {
        const declared: DeclaredVariant[] = [];
        for (const def of agentDefs) {
          const cfg = resolveConfig(def);
          const ref = toV2Model(cfg.model);
          if (!ref) continue;
          const variant = cfg.variant;
          if (typeof variant !== 'string' || variant.length === 0) continue;
          declared.push({ providerID: ref.providerID, modelID: ref.id, variant });
        }
        return declared;
      };

      // 2.3+ 的配置插件在 setup 批次末尾生成默认档位。先写入 max 会让它
      // 跳过六个默认档位，或被显式 reasoning 配置重置。首轮目录就绪后再追加。
      let disposed = false;
      let registered = false;
      let modelsReady = !(ctx.model?.transform && ctx.event && hooks.event);
      const registerVariants = async () => {
        if (!modelsReady || disposed || registered || !domain?.transform || !collectDeclaredVariants().length) return;
        registered = true; // 注册本身也会触发 model.updated，必须先标记。
        try {
          await domain.transform((editor) => backfillVariants(editor, collectDeclaredVariants(), diag));
        } catch (error) {
          registered = false;
          diag(`variant 注册失败: ${String(error)}`);
        }
      };
      if (modelsReady) await registerVariants();

      if (agentDefs.length > 0 && ctx.agent) {
        await ctx.agent.transform((editor) => {
          for (const def of agentDefs) {
            editor.update(def.name, (target) => {
              const t = target as Record<string, unknown>;
              applyAgentDefinition(t, def);
              // 最终权限：以宿主上合并后的规则数组为准（applyAgentDefinition 已并入插件默认，
              // 但 cohub_graph_refresh 上用户显式规则优先），登记给工具层做 refresh 判定。
              const rules = Array.isArray(t.permissions)
                ? (t.permissions as Array<{ action?: unknown; effect?: unknown }>)
                : [];
              const rule = rules.find((r) => r && r.action === 'cohub_graph_refresh');
              const effect = rule?.effect;
              setEffectiveRefreshPermission(
                def.name,
                effect === 'allow' || effect === 'deny' || effect === 'ask' ? effect : undefined,
              );
            });
          }
          // co-orchestrator 是 cohub 的默认主代理；v1 通过 config hook 写 default_agent，
          // v2 没有 config hook，改由 AgentEditor.default() 表达。
          if (agentDefs.some((d) => d.name === 'co-orchestrator')) {
            editor.default('co-orchestrator');
          }
        });
      }

      // ---------- 1.2 配置热重载 ----------
      // 宿主只把 `opencode.json(c)` 当配置输入（`config/discovery.ts` 的 names），
      // cohub 自有的 `oh-my-opencode-cohub.json` 不在任何监听目标内；插件本身又只在
      // setup 期读一次配置。于是"改完模型要 `opencode reload` 甚至重启"。
      //
      // 修改档位时先重放模型，再让代理引用新目录。首次新增档位也要注册。
      // 官方明确支持在 setup 之外调用（reload 只重放 transform、不重跑 setup），
      // 所以配置必须落在**可变引用**里，不能是闭包快照。
      let watcher: { close(): void; watchedDirectories(): string[] } | undefined;
      let reloadQueue = Promise.resolve();
      if (typeof hooks.reloadConfig === 'function') {
        const configFiles = [
          USER_CONFIG_PATH,
          ...(typeof projectDirectory === 'string'
            ? [path.join(projectDirectory, PROJECT_CONFIG_RELATIVE)]
            : []),
        ];
        try {
          watcher = watchConfigFiles({
            files: configFiles,
            onDiag: diag,
            onChange: (file) => {
              const before = JSON.stringify(collectDeclaredVariants());
              try {
                activeOverrides = hooks.reloadConfig?.(projectDirectory) ?? {};
                diag(`配置已重读: ${file} overrides=${Object.keys(activeOverrides).length}`);
              } catch (error) {
                // 配置写坏时保留上一份有效配置，绝不让插件因此不可用
                diag(
                  `配置重读失败，保留旧配置: ${error instanceof Error ? error.message : String(error)}`,
                );
                return;
              }
              const variantsChanged = before !== JSON.stringify(collectDeclaredVariants());
              reloadQueue = reloadQueue.then(async () => {
                if (disposed) return;
                if (variantsChanged) {
                  if (!registered) await registerVariants();
                  else await domain?.reload?.();
                }
                if (!disposed) await ctx.agent?.reload?.();
              }).catch((error: unknown) => {
                diag(`配置重放失败: ${String(error)}`);
              });
            },
          });
          diag(`热重载已启用，监听目录=${watcher.watchedDirectories().join(' | ')}`);
        } catch (error) {
          // 监听不可用不应阻断插件（例如受限容器里 fs.watch 被禁）
          diag(`热重载不可用: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      // ---------- 1.5 队长运行时守卫 ----------
      // 宿主的 last-match-wins 求值会把**用户** opencode.json 里的全局/agent 级
      // permission 追加在插件规则之后，使队长的文件操作和委派限制被覆盖
      // （真实宿主 2.3.2 实测）。agent.transform 无法压制随后追加的规则，
      // 因此这里再挂一层官方 permission.evaluate hook：规则求值之后、放行之前
      // 改写 effect。只对两位队长收紧，其他代理原样放行。
      //
      // fail-closed：受控动作拿不到调用身份
      // 时一律 deny，绝不把用户全局 allow 当默认放行（见 captain-guard.ts）。
      const teamMembers = listTeamMembers(agentDefs as never);
      const hasCaptain = agentDefs.some((d) => isCaptain(d.name));
      const canHookPermission = !!ctx.permission && typeof ctx.permission.hook === 'function';
      const canReadSessionAgent = !!ctx.session && typeof ctx.session.get === 'function';
      diag(
        `captainGuard members=${teamMembers.length} hasCaptain=${hasCaptain} permissionHook=${canHookPermission} sessionGet=${canReadSessionAgent}`,
      );
      if (hasCaptain && (!canHookPermission || !canReadSessionAgent)) {
        // 明确报错而非静默失效：缺少 evaluate hook 或会话身份读取时，用户的全局
        // allow 会直接打穿队长 deny，必须让宿主/用户看到具体缺失的能力。
        throw new Error(
          `[oh-my-opencode-cohub] 队长权限守卫不可用：需要 OpenCode V2.3+ 的 ctx.permission.hook('evaluate') 与 ctx.session.get()。` +
            `当前 permissionHook=${canHookPermission} sessionGet=${canReadSessionAgent}。` +
            `缺少这些能力时，用户 opencode.json 的全局 allow 会覆盖队长 deny，因此拒绝在不支持的宿主上静默运行。`,
        );
      }
      if (canHookPermission) {
        const permission = ctx.permission!;
        const session = ctx.session!;
        await permission.hook('evaluate', async (raw: unknown) => {
          // 判定与 effect 改写都在 applyCaptainGuardHook 内（同一份实现被测到）
          await applyCaptainGuardHook(raw, {
            members: teamMembers,
            getSessionAgent: async (sessionID) => {
              const record = await session.get!({ sessionID });
              return typeof record?.agent === 'string' ? record.agent : undefined;
            },
            onDiag: diag,
          });
          // 两种宿主取法都覆盖：原地已改写 input.effect，返回值也带回同一对象，
          // 免得宿主只读返回值时拿到 undefined 又把结果退回 allow。
          return raw;
        });
      }

      // ---------- 2. 工具注册 ----------
      const v1Tools = (hooks.portableTools ?? {}) as Record<string, PortableToolDefinition>;
      diag(`portableTools=${Object.keys(v1Tools).length} names=${Object.keys(v1Tools).join(',')} hasCtxTool=${!!ctx.tool}`);
      if (Object.keys(v1Tools).length > 0 && ctx.tool) {
        setZod(z as unknown as Parameters<typeof setZod>[0]);
        await ctx.tool.transform((editor) => {
          diag(`tool.transform fired existing=${editor.list().length}`);
          for (const [name, def] of Object.entries(v1Tools)) {
            // v2 的 tool 需要 name 与 input；input 是完整 schema（v1 的 args 是字段表）
            const v2Tool = {
              name,
              // 全局 allow 可能重新启用 Code Mode。调度工具始终直连，队长无需 execute。
              ...(isCaptainTool(name) ? { options: { codemode: false } } : {}),
              description: def.description,
              input: wrapToolInput(def.args),
              execute: async (input: unknown, toolCtx: unknown) => {
                // 2.x 的工具上下文形状与 1.x 不完全一致；`agent` 缺失时用会话记录补出
                // 调用身份，否则 council_session 的「必须明确是 co-council」会把真正的
                // co-council 一并拒掉。补不出来就保持缺失，由工具层 fail-closed 拒绝。
                const ctxArg = await withResolvedCallerAgent(toolCtx, {
                  getSessionAgent:
                    ctx.session && typeof ctx.session.get === 'function'
                      ? async (sessionID) => {
                          const record = await ctx.session!.get!({ sessionID });
                          return typeof record?.agent === 'string' ? record.agent : undefined;
                        }
                      : undefined,
                });
                const result = await def.execute(input, ctxArg as never);
                // v2 的 Result 用 content 承载文本
                if (typeof result === 'string') return { content: result };
                return { content: JSON.stringify(result) };
              },
            };
            // 已存在的同名工具用 update 就地替换，缺失的用 add
            if (editor.list().some((t) => t.id === name)) {
              editor.update(name, (target) => {
                Object.assign(target, v2Tool);
              });
            } else {
              editor.add(v2Tool);
            }
          }
          diag(`tool.transform done, has=${editor.list().filter((t) => Object.keys(v1Tools).includes(t.id)).map((t) => t.id).join(',')}`);
        });
      }

      // ---------- 3. 工具执行前后 hook ----------
      // v1 的 callID ↔ v2 的 id；v1 的 output.args ↔ v2 可变的 input
      if (hooks['tool.execute.before'] && ctx.tool) {
        const before = hooks['tool.execute.before'];
        const acpSessionTools = new Set<string>(CAPTAIN_ACP_SESSION_TOOLS);
        await ctx.tool.hook('execute.before', async (raw) => {
          const e = raw as { agent?: string; tool: string; sessionID: string; id: string; input: unknown };
          // 宿主在直接调用和 Code Mode 内部调用前都会给出本次调用的真实 agent。
          if (e.agent && isCaptain(e.agent) && !isCaptainTool(e.tool)) {
            throw new Error(`主代理不能直接使用 ${e.tool}。主代理仅可调度和管理当前会话，项目工作请通过 subagent 委派给对应队员。`);
          }
          // ACP 工具把宿主 action 写成字面量 `"allow"`，宿主快照只看 action，不会按工具名
          // 自动检查用户的 compress/acp_status 规则，ACP 执行器也不调用 permission.assert。
          // 这里按当前会话补做精确工具名的权限求值：allow 立即放行，deny 抛错，ask 进入宿主审批。
          if (acpSessionTools.has(e.tool)) {
            if (typeof ctx.permission?.assert !== 'function') {
              throw new Error(`无法确认用户是否允许主代理使用 ${e.tool}：当前 OpenCode 不提供 permission.assert。`);
            }
            await ctx.permission.assert({
              sessionID: e.sessionID,
              ...(e.agent ? { agent: e.agent } : {}),
              action: e.tool,
              resources: ['*'],
            });
          }
          const args = (e.input && typeof e.input === 'object' ? e.input : {}) as Record<string, unknown>;
          await before(
            { tool: e.tool, sessionID: e.sessionID, callID: e.id, args },
            { args },
          );
        });
      }

      if (hooks['tool.execute.after'] && ctx.tool) {
        const after = hooks['tool.execute.after'];
        await ctx.tool.hook('execute.after', async (raw) => {
          const e = raw as {
            tool: string;
            sessionID: string;
            id: string;
            input: unknown;
            status: 'completed' | 'error';
            result?: { content?: unknown; metadata?: unknown };
            error?: { message?: string };
          };
          const args = (e.input && typeof e.input === 'object' ? e.input : {}) as Record<string, unknown>;
          // v1 的 output 形状是 { title, output, metadata }；v2 拆成 result/error。
          // v2 content 可能是 string、string[]（原生 subagent 的 G.output）或 text part 数组。
          const rawResult = e.result as { content?: unknown; output?: unknown; metadata?: unknown; sessionID?: unknown } | undefined;
          const rawContent = rawResult?.content;
          const outputText = typeof rawContent === 'string'
            ? rawContent
            : Array.isArray(rawContent)
              ? rawContent
                  .map((p) => typeof p === 'string'
                    ? p
                    : (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string'
                      ? (p as { text: string }).text
                      : ''))
                  .filter((s) => s.length > 0)
                  .join('\n')
              : typeof rawResult?.output === 'string'
                ? rawResult.output
                : '';
          const metadata: Record<string, unknown> = rawResult?.metadata && typeof rawResult.metadata === 'object'
            ? { ...(rawResult.metadata as Record<string, unknown>) }
            : {};
          // 子会话 ID 只取子结果侧（result.metadata.sessionID / result.output.sessionID / result.sessionID），
          // 绝不能用父会话 e.sessionID 充当 childID；仅在 metadata 缺失时用 ses_ 前缀值兜底。
          if (typeof metadata.sessionID !== 'string') {
            const outSid = rawResult?.output && typeof rawResult.output === 'object'
              ? (rawResult.output as Record<string, unknown>).sessionID
              : undefined;
            const candidate = typeof outSid === 'string' ? outSid : rawResult?.sessionID;
            if (typeof candidate === 'string' && candidate.startsWith('ses_')) metadata.sessionID = candidate;
          }
          const output: Record<string, unknown> = {
            title: '',
            status: e.status,
            output: e.status === 'completed' ? outputText : '',
            metadata,
          };
          if (e.status === 'error') {
            output.error = e.error?.message ?? e.error ?? 'tool error';
          }
          await after({ tool: e.tool, sessionID: e.sessionID, callID: e.id, args }, output);
        });
      }

      // ---------- 4. 系统提示词与消息注入 ----------
      // v2 把它们统一收敛到 session.hook('context')：system 与 messages 在同一处
      const systemTransform = hooks['experimental.chat.system.transform'];
      const messagesTransform = hooks['experimental.chat.messages.transform'];
      if ((systemTransform || messagesTransform) && ctx.session) {
        await ctx.session.hook('context', async (raw) => {
          const e = raw as {
            sessionID?: string;
            agent?: string;
            tools?: Record<string, unknown>;
            model?: unknown;
            system?: unknown[];
            messages?: V1Message[];
          };
          diag(`session.context fired agent=${e.agent} systemParts=${Array.isArray(e.system) ? e.system.length : 'n/a'} msgs=${Array.isArray(e.messages) ? e.messages.length : 'n/a'}`);

          // 在宿主合并全局/项目权限后，再裁剪本次请求的工具表，不影响子会话。
          if (e.agent && isCaptain(e.agent) && e.tools) {
            for (const name of Object.keys(e.tools)) {
              if (!isCaptainTool(name)) delete e.tools[name];
            }
          }

          if (systemTransform && Array.isArray(e.system)) {
            const texts = systemPartsToText(e.system);
            const beforeLen = texts.length;
            await systemTransform(
              // v1 的 system.transform 入参不含 agent；这里补上，引导注入才能按角色分支
              { sessionID: e.sessionID, model: e.model, agent: e.agent },
              { system: texts },
            );
            e.system = textToSystemParts(texts);
            diag(`system.transform before=${beforeLen} after=${texts.length}`);
          }

          // messages.transform（Background Job Board 注入）在 v1 里操作
          // `{ info: { role }, parts: [] }`；v2 的 messages 是 `{ role, content }` 的类实例。
          // 走「转 v1 形状 → 调 hook → 文本回写」三步，Board 逻辑本身零改动。
          if (messagesTransform && Array.isArray(e.messages) && e.messages.length > 0) {
            // v2 context 消息对象本身不带 sessionID；把当前 hook 的 e.sessionID 显式传给
            // toV1Messages（写入 info.sessionID）与 messagesTransform 的 hook 上下文，
            // 使 Board 只按当前会话过滤，不跨会话猜测。
            const v1Messages = toV1Messages(e.messages, e.sessionID);
            await messagesTransform({ sessionID: e.sessionID }, { messages: v1Messages });
            applyV1Messages(e.messages, v1Messages);
            diag(`messages.transform applied msgs=${v1Messages.length}`);
          }
        });
      }

      // ---------- 5. 事件订阅 ----------
      // v2 **没有** `session.idle` 事件（实测 2.2.5 只有 session.execution.* /
      // session.step.* 等）；等价能力是 `session.hook('experimental.idle')`。
      // 这里两路都接：idle 走 hook（语义精确），其余生命周期事件走事件流。
      const backgroundBusySessions = new Set<string>();
      const markBackgroundBusy = (sessionID: string): void => {
        backgroundBusySessions.delete(sessionID);
        backgroundBusySessions.add(sessionID);
        while (backgroundBusySessions.size > 256) {
          const first = backgroundBusySessions.values().next();
          if (first.done) break;
          backgroundBusySessions.delete(first.value);
        }
      };
      if (hooks.event && ctx.event) {
        const handle = hooks.event;
        const stream = ctx.event.subscribe();
        // 事件流是长驻的：立刻启动消费循环，不让 setup 阻塞在 await 上
        void (async () => {
          try {
            for await (const ev of stream) {
              if (disposed) break;
              if (ev.type === 'model.updated' && !registered) {
                // 常驻服务广播所有项目的事件。只有本项目的更新能证明目录已就绪。
                const directory = ev.location?.directory;
                if (projectDirectory && (!directory || path.relative(projectDirectory, directory) !== '')) continue;
                modelsReady = true;
                await registerVariants();
              }
              const evSessionID = typeof ev.data?.sessionID === 'string' ? ev.data.sessionID : undefined;
              if (ev.type === 'session.deleted' && evSessionID) {
                backgroundBusySessions.delete(evSessionID);
              }
              if (ev.type === 'session.execution.succeeded' && evSessionID) {
                // idle hook 报告 background 非空（后代仍在跑）后，本轮 execution.succeeded
                // 仅代表当前轮结束，不能当作整个子任务完成；忽略其 idle 映射。
                // blocker 仅消费当前这个 succeeded（一次性），避免缺少下一次空 idle 时永久阻挡。
                const blocked = backgroundBusySessions.delete(evSessionID);
                const rawBg = ev.data?.background;
                const hasBackground = (Array.isArray(rawBg) && rawBg.length > 0) || rawBg === true;
                if (blocked || hasBackground) {
                  diag(`skip execution.succeeded with background session=${evSessionID}`);
                  continue;
                }
              }
              const mapped = mapEventType(ev.type ?? '');
              if (!mapped) continue;
              const v1Event = toV1Event({
                type: mapped,
                data: ev.data,
                created: ev.created,
              });
              // 类型被映射过时要让 v1 侧看到原始语义
              if (mapped !== ev.type) {
                if (ev.type === 'session.retry.scheduled') {
                  v1Event.properties = {
                    ...(v1Event.properties ?? {}),
                    status: { type: 'retry', ...(ev.data ?? {}) },
                  };
                }
              }
              await handle({ event: v1Event });
            }
          } catch {
            // 事件流中断不阻塞插件生命周期；宿主关闭时会自行结束
          }
        })();
      }

      // session.idle：v1 用事件，v2 用 hook
      if (hooks.event && ctx.session) {
        const handle = hooks.event;
        await ctx.session.hook('experimental.idle', async (raw) => {
          const e = raw as { sessionID?: string; background?: unknown };
          if (typeof e.sessionID !== 'string') return;
          const backgroundCount = Array.isArray(e.background) ? e.background.length : 0;
          diag(`idle hook session=${e.sessionID} background=${backgroundCount}`);
          // 非空 background 表示后代仍在运行：本轮尚未整体结束，不触发任务收尾；
          // 记录 busy 以防随后的 execution.succeeded 误结算。
          if (backgroundCount > 0 || e.background === true) {
            markBackgroundBusy(e.sessionID);
            return;
          }
          backgroundBusySessions.delete(e.sessionID);
          await handle({
            event: {
              type: 'session.idle',
              properties: { sessionID: e.sessionID },
            },
          });
        });
      }

      // ---------- 6. 卸载 ----------
      return () => {
        disposed = true;
        // 先停监听再释放业务资源：否则卸载过程中还能触发一次 reload
        try {
          watcher?.close();
        } catch {
          // 关闭失败不影响插件卸载
        }
        void hooks.dispose?.();
      };
    },
  };
}

export default createV2Plugin();
