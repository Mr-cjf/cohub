/**
 * Graphify 工具（OpenCode 侧，跨代中立形状）
 *
 * 三个工具，能力面刻意收窄：
 *   - `cohub_graph_query`  ：只读图查询。缺图（或正在建图）时**自动首建一次**，同一工具集内
 *                            共享同一个在途首建 promise，跨工具集由 core 的 single-flight 合并；
 *                            首查前判状态、await 首建后再查一次（复查），绝不返回半图结果。
 *                            因为 readonly 角色「不能手动刷新」却仍需要图能力；建图只写
 *                            graphify-out 派生索引，不改任何源码。
 *   - `cohub_graph_status` ：纯 stat，不建图、不 spawn，缺 CLI 时只报 unknown。
 *   - `cohub_graph_refresh`：显式建图/增量。**仅可信写角色 + 最终权限非 deny**；
 *                            身份必须来自宿主 context 的 `agent`，最终权限来自宿主合并后的
 *                            `permission.cohub_graph_refresh`（见 graphify/roles.ts），
 *                            无法核实就拒绝，绝不伪装成「已刷新」。
 *
 * 可信根：workspace 只来自宿主级根（v1 `PluginInput.directory/worktree`；v2 由
 * `ctx.location.directory` 映射，见 src/v2/compat.ts 的 `graphifyRoot`）。**v2 缺 location
 * 时没有可信根**：查询/建图/刷新一律拒绝执行，不回退 process.cwd()（那会把索引写进插件
 * cache 目录）。工具参数里根本没有 project_path 字段，避免模型把索引写到别处。
 *
 * 输出约束：文本经 `clampOutput` 硬裁到 `maxOutputChars`（默认 3000 字符），
 * 并只带一小行元信息；绝不回全图。
 */

import { z } from 'zod';
import type { PortableToolContext, PortableToolSet } from './portable';
import { clampOutput, NATIVE_FALLBACK_HINT } from '../graphify/core';
import {
  acquireGraphify,
  configureGraphify,
  graphifyConfigFrom,
} from '../graphify/manager';
import {
  getEffectiveRefreshPermission,
  refreshDecision,
  type GraphifyPermissionEffect,
} from '../graphify/roles';
import type { GraphifyConfig } from '../graphify/config';

/** refresh 结果的最小形状（工具层只消费这些字段） */
export interface GraphifyRefreshOutcome {
  ok: boolean;
  state: string;
  workspace: string;
  operation?: string;
  coalesced?: boolean;
  message: string;
  hint?: string;
}

/** 工具层实际用到的管理器能力（便于测试注入） */
export interface GraphifyToolManager {
  query(input: { workspace: string; query: string; budget?: number }): Promise<{
    ok: boolean;
    state: string;
    workspace: string;
    text: string;
    truncated?: boolean;
    fullChars?: number;
    cached?: boolean;
    budget: number;
    message: string;
    hint?: string;
    candidates?: string[];
  }>;
  status(workspace: string): Promise<{
    ok: boolean;
    state: string;
    workspace: string;
    graphPath: string;
    cli: string;
    cliAvailable: string;
    freshness: string;
    building: boolean;
    index?: { path: string; mtimeMs: number; size: number; ageMs: number };
    message: string;
    hint?: string;
  }>;
  refresh(input: { workspace: string; mode?: 'auto' | 'build' | 'incremental' }): Promise<GraphifyRefreshOutcome>;
}

export interface GraphifyToolHost {
  /** 宿主可信根（PluginInput.directory / v2 ctx.location.directory） */
  directory?: string;
  /** 宿主可信根回退（PluginInput.worktree） */
  worktree?: string;
  /** 宿主插件 options（含可选 graphify 段） */
  options?: unknown;
  /** 最终权限来源（宿主合并后的 permission.cohub_graph_refresh）；缺省读进程级登记表 */
  resolveRefreshPermission?: (agent: string) => GraphifyPermissionEffect | undefined;
  /** 测试注入：替换共享管理器工厂 */
  managerFactory?: (config: GraphifyConfig) => GraphifyToolManager;
}

export const GRAPHIFY_TOOL_NAMES = {
  query: 'cohub_graph_query',
  status: 'cohub_graph_status',
  refresh: 'cohub_graph_refresh',
} as const;

function resolveTrustedRoot(host: GraphifyToolHost): string {
  const raw =
    (typeof host.directory === 'string' && host.directory.trim()) ||
    (typeof host.worktree === 'string' && host.worktree.trim()) ||
    '';
  return raw.trim();
}

function wrap(text: string, cap: number): string {
  return clampOutput(text, cap).text;
}

/**
 * 构造 Graphify 工具集。
 *
 * 注意：这里**不**做任何 IO；`enabled=false` 时返回空集合，插件对宿主零影响。
 * 构造时执行一次权威配置设置（`configureGraphify`）：env / CLI 切换、禁用立即生效，
 * 旧工具闭包执行期只会拿到当前权威实例，不会把进程打回旧配置。
 */
export function createGraphifyTools(host: GraphifyToolHost): PortableToolSet {
  const config = graphifyConfigFrom(host.options);
  if (!config.enabled) {
    // 权威禁用：释放并丢弃当前实例，旧闭包无法重建
    configureGraphify(config);
    return {};
  }
  configureGraphify(config);

  const managerOf =
    host.managerFactory ??
    ((cfg: GraphifyConfig) => acquireGraphify(cfg) as unknown as GraphifyToolManager | undefined);
  const permissionOf = host.resolveRefreshPermission ?? ((agent: string) => getEffectiveRefreshPermission(agent));

  /**
   * 取当前权威管理器。
   *
   * 惰性：工具注册阶段不 spawn、不 stat。返回 undefined 表示 Graphify 已被权威配置禁用。
   */
  const manager = (): GraphifyToolManager | undefined => managerOf(config);

  const root = resolveTrustedRoot(host);
  const capabilityHint =
    'Graphify 只是加速器：可用原生 grep（按符号/字符串检索）与 read（读取命中文件）定位，不要等建图。';

  /**
   * 首建单飞：同一工具集内并发调用共享**同一个**在途首建 promise。
   *
   * 跨工具集（旧/新闭包、v1/v2 两个实例）由 core 的 refresh single-flight 合并，
   * 因此同一 workspace 最终只会跑一次 extract。
   */
  let bootstrap: { workspace: string; promise: Promise<GraphifyRefreshOutcome> } | undefined;
  const bootstrapOnce = (m: GraphifyToolManager, workspace: string): Promise<GraphifyRefreshOutcome> => {
    if (bootstrap && bootstrap.workspace === workspace) return bootstrap.promise;
    const entry = {
      workspace,
      // auto：无图 → extract（--code-only），有图 → update 增量
      promise: m.refresh({ workspace, mode: 'auto' }),
    };
    bootstrap = entry;
    const clear = () => {
      if (bootstrap === entry) bootstrap = undefined;
    };
    entry.promise.then(clear, clear);
    return entry.promise;
  };

  const queryTool = {
    description:
      'Query the local Graphify code graph (read-only): symbol definitions, references, callers, dependency/impact. ' +
      'Works on the trusted project root only; returns budgeted text (NODE/EDGE lines), never the whole graph. ' +
      'If the index is missing (or a build is in flight), it is built once automatically and shared with concurrent ' +
      'callers, then the query is retried. Fall back to grep/read whenever the graph is empty, stale, or contradicted by source.',
    args: {
      query: z
        .string()
        .describe('要查的符号 / 关系问题，如 "who calls parseCwd" 或 "FileIndex 的引用"。一次一问。'),
      budget: z
        .number()
        .optional()
        .describe('图遍历预算（节点/边，默认取插件配置的 300）；结果被 TRUNCATED 时可调大。'),
    },
    async execute(args: { query?: string; budget?: number }, context: PortableToolContext): Promise<string> {
      void context;
      const m = manager();
      if (!m) {
        return wrap(
          '[cohub_graph_query] Graphify 已被配置禁用（enabled=false）：本次查询未执行。\n' + capabilityHint,
          config.maxOutputChars,
        );
      }
      if (root.length === 0) {
        return wrap(
          '[cohub_graph_query] 缺少可信工程根：宿主没有提供 directory/worktree（v2 缺 location 时不回退 cwd），拒绝按模型给的路径查图。' +
            '\n' + capabilityHint,
          config.maxOutputChars,
        );
      }
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (query.length === 0) return '[cohub_graph_query] query 不能为空。';
      const budget = typeof args?.budget === 'number' ? args.budget : config.budget;

      let result = await m.query({ workspace: root, query, budget });
      let bootstrapNote = '';
      // 缺图 与 建图中 都要走首建：后者是并发场景——A 已进 extract，B 的首查拿到 building，
      // 这时不能直接失败，必须等同一在建任务完成后复查（首查前判状态 + await 后复查）。
      if (result.state === 'missing-index' || result.state === 'building') {
        const wasBuilding = result.state === 'building';
        const boot = await bootstrapOnce(m, root);
        if (!boot.ok) {
          if (wasBuilding) {
            return wrap(
              '[cohub_graph_query] 同 workspace 正在建图，等待后仍未成功：state=' + boot.state + '\n' + boot.message +
                (boot.hint ? '\n提示：' + boot.hint : '') + '\n' + capabilityHint,
              config.maxOutputChars,
            );
          }
          return wrap(
            '[cohub_graph_query] 缺图且自动首建失败：state=' + boot.state + '\n' + boot.message +
              (boot.hint ? '\n提示：' + boot.hint : '') + '\n' + capabilityHint,
            config.maxOutputChars,
          );
        }
        bootstrapNote = boot.coalesced
          ? (wasBuilding ? '（等待同 workspace 在途建图后重试）' : '（复用同 workspace 在途建图）')
          : (wasBuilding ? '（在途建图完成后重试）' : '（已自动首建索引）');
        // 复查：await 期间状态可能再次变化（另一代实例刷新 / 建图失败），只按新结果回答。
        result = await m.query({ workspace: root, query, budget });
        if (result.state === 'building') {
          return wrap(
            '[cohub_graph_query] 索引仍在建（building），本次查询未拿到结果；稍后重试即可，期间' + capabilityHint,
            config.maxOutputChars,
          );
        }
      }

      const head =
        '[cohub_graph_query] state=' + result.state +
        ' workspace=' + result.workspace +
        ' budget=' + result.budget +
        (result.cached ? ' cached=true' : '') +
        (result.truncated ? ' truncated=true(' + (result.fullChars ?? '?') + '字符→上限)' : '') +
        bootstrapNote;
      const body = [head, result.message, result.text ? '\n' + result.text : '']
        .concat(result.candidates && result.candidates.length > 0 ? ['\n候选：' + result.candidates.join(' / ')] : [])
        .concat(result.ok ? [] : ['\n' + capabilityHint])
        .concat(result.hint ? ['\n提示：' + result.hint] : [])
        .join('\n');
      return wrap(body, config.maxOutputChars);
    },
  };

  const statusTool = {
    description:
      'Report the Graphify index status for the trusted project root (stat only, read-only). ' +
      'Never builds the index. An existing index does NOT mean the content is up to date.',
    args: {},
    async execute(_args: unknown, context: PortableToolContext): Promise<string> {
      void context;
      const m = manager();
      if (!m) return '[cohub_graph_status] Graphify 已被配置禁用（enabled=false）。';
      if (root.length === 0) return '[cohub_graph_status] 缺少可信工程根（宿主未提供 directory/worktree）。';
      const s = await m.status(root);
      const lines = [
        '[cohub_graph_status] state=' + s.state,
        'workspace=' + s.workspace,
        'graph=' + (s.graphPath || '(无)'),
        'freshness=' + s.freshness + ' cli=' + s.cli + ' cliAvailable=' + s.cliAvailable,
        s.index ? 'index: mtime=' + new Date(s.index.mtimeMs).toISOString() + ' size=' + s.index.size : 'index: 不存在',
        'building=' + String(s.building),
        s.message,
      ];
      if (s.hint) lines.push('提示：' + s.hint);
      return wrap(lines.join('\n'), config.maxOutputChars);
    },
  };

  const refreshTool = {
    description:
      'Build or incrementally update the Graphify index for the trusted project root. ' +
      'Write capability: only co-fixer / co-designer (verified from host context) AND an effective ' +
      'permission that is not deny may call it. ' +
      'Default mode=auto (incremental if an index exists, code-only build otherwise). Use sparingly — only when you need fresh facts.',
    args: {
      mode: z
        .string()
        .optional()
        .describe('auto（默认）| build（强制首次代码建图）| incremental（强制增量更新）'),
    },
    async execute(args: { mode?: string }, context: PortableToolContext): Promise<string> {
      const agent = typeof context?.agent === 'string' ? context.agent : '';
      const decision = refreshDecision({ agent }, permissionOf(agent));
      if (!decision.allowed) {
        return wrap('[cohub_graph_refresh] 拒绝：' + decision.reason, config.maxOutputChars);
      }
      const m = manager();
      if (!m) {
        return wrap('[cohub_graph_refresh] Graphify 已被配置禁用（enabled=false），刷新未执行。', config.maxOutputChars);
      }
      if (root.length === 0) {
        return '[cohub_graph_refresh] 缺少可信工程根（宿主未提供 directory/worktree；v2 缺 location 时不回退 cwd）。';
      }
      const raw = typeof args?.mode === 'string' ? args.mode.trim() : '';
      const mode = raw === 'build' || raw === 'incremental' ? raw : 'auto';
      const r = await m.refresh({ workspace: root, mode });
      const lines = [
        '[cohub_graph_refresh] state=' + r.state + ' operation=' + (r.operation ?? '-') +
          (r.coalesced ? ' coalesced=true（复用同 workspace 在途刷新）' : ''),
        'workspace=' + r.workspace,
        r.message,
      ];
      if (r.hint) lines.push('提示：' + r.hint);
      return wrap(lines.join('\n'), config.maxOutputChars);
    },
  };

  return {
    [GRAPHIFY_TOOL_NAMES.query]: queryTool,
    [GRAPHIFY_TOOL_NAMES.status]: statusTool,
    [GRAPHIFY_TOOL_NAMES.refresh]: refreshTool,
  } as unknown as PortableToolSet;
}
