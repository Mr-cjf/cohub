// @ts-nocheck — Bun 测试运行时执行，类型由 bun:test 全局提供
/**
 * Graphify 工具层测试：权限边界 / 自动首建 / 配置 / 缺 CLI / 输出上限 / 生命周期
 */
import { describe, it, expect } from 'bun:test';
import { createGraphifyTools, GRAPHIFY_TOOL_NAMES } from './graphify';
import { GraphifyManager, clampOutput } from '../graphify/core';

const WS = 'C:/tmp/cohub-graphify-ws';

interface QueryResult {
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
}

function fakeManager(plan: {
  query?: QueryResult[];
  refresh?: Array<{ ok: boolean; state: string; workspace: string; message: string; coalesced?: boolean; operation?: string }>;
  statusState?: string;
}) {
  const calls = { query: 0, status: 0, refresh: 0 };
  const queries = plan.query ?? [];
  const refreshes = plan.refresh ?? [];
  return {
    calls,
    manager: {
      calls,
      async query() {
        const r = queries[Math.min(calls.query, queries.length - 1)] ?? queries[0];
        calls.query += 1;
        return r;
      },
      async status() {
        calls.status += 1;
        return {
          ok: plan.statusState === 'ready',
          state: plan.statusState ?? 'missing-index',
          workspace: WS,
          graphPath: WS + '/graphify-out/graph.json',
          cli: 'graphify',
          cliAvailable: 'unknown',
          freshness: 'unknown',
          building: false,
          message: 'stat only',
        };
      },
      async refresh() {
        const r = refreshes[Math.min(calls.refresh, refreshes.length - 1)] ?? refreshes[0];
        calls.refresh += 1;
        return r ?? { ok: true, state: 'built', workspace: WS, message: 'ok', operation: 'build' };
      },
    },
  };
}

const okQuery = (text: string): QueryResult => ({
  ok: true,
  state: 'ok',
  workspace: WS,
  text,
  budget: 300,
  message: 'ok',
});

const missingQuery = (): QueryResult => ({
  ok: false,
  state: 'missing-index',
  workspace: WS,
  text: '',
  budget: 300,
  message: '没有可用索引',
});

const builtRefresh = { ok: true, state: 'built' as const, workspace: WS, message: '已建图', operation: 'build' as const };

function toolsWith(
  fake: ReturnType<typeof fakeManager>,
  graphify?: Record<string, unknown>,
  resolveRefreshPermission: (agent: string) => 'allow' | 'deny' | 'ask' | undefined = (agent) =>
    ['co-fixer', 'co-designer'].includes(agent) ? 'allow' : 'deny',
) {
  return createGraphifyTools({
    directory: WS,
    options: { graphify: graphify ?? {} },
    managerFactory: () => fake.manager as never,
    resolveRefreshPermission,
  });
}

describe('Graphify 工具注册与配置', () => {
  it('默认启用三个工具；enabled=false 时零注册', () => {
    const fake = fakeManager({ query: [okQuery('NODE a')] });
    expect(Object.keys(toolsWith(fake))).toEqual([
      GRAPHIFY_TOOL_NAMES.query,
      GRAPHIFY_TOOL_NAMES.status,
      GRAPHIFY_TOOL_NAMES.refresh,
    ]);
    const disabled = createGraphifyTools({ directory: WS, options: { graphify: { enabled: false } } });
    expect(Object.keys(disabled)).toEqual([]);
  });
});

describe('查询：缺图自动首建（readonly 可触发派生索引）', () => {
  it('缺图 → refresh 一次 → 重试查询并标注自动首建', async () => {
    const fake = fakeManager({ query: [missingQuery(), okQuery('NODE parseCwd\nEDGE a->b')], refresh: [builtRefresh] });
    const out = await toolsWith(fake)[GRAPHIFY_TOOL_NAMES.query].execute(
      { query: 'who calls parseCwd' },
      { sessionID: 'ses_1', agent: 'co-explorer' },
    );
    expect(fake.calls.refresh).toBe(1);
    expect(fake.calls.query).toBe(2);
    expect(out).toContain('已自动首建索引');
    expect(out).toContain('parseCwd');
  });

  it('首建失败 → 短失败信息 + 原生回退提示，不伪装成功', async () => {
    const fake = fakeManager({
      query: [missingQuery()],
      refresh: [{ ok: false, state: 'missing-cli', workspace: WS, message: '找不到 graphify' }],
    });
    const out = await toolsWith(fake)[GRAPHIFY_TOOL_NAMES.query].execute(
      { query: 'x' },
      { sessionID: 'ses_1', agent: 'co-explorer' },
    );
    expect(out).toContain('自动首建失败');
    expect(out).toContain('grep');
  });
});

describe('权限边界：手动 refresh 只认可信写角色', () => {
  it('只读角色被拒且不触达管理器', async () => {
    const fake = fakeManager({ query: [okQuery('x')] });
    const out = await toolsWith(fake)[GRAPHIFY_TOOL_NAMES.refresh].execute({}, { sessionID: 's', agent: 'co-explorer' });
    expect(out).toContain('拒绝');
    expect(fake.calls.refresh).toBe(0);
  });

  it('宿主未提供 agent 身份 → 拒绝（不按默认放行）', async () => {
    const fake = fakeManager({ query: [okQuery('x')] });
    const out = await toolsWith(fake)[GRAPHIFY_TOOL_NAMES.refresh].execute({}, { sessionID: 's', agent: '' });
    expect(out).toContain('无法核实调用方身份');
    expect(fake.calls.refresh).toBe(0);
  });

  it('co-fixer 可手动刷新，mode 只接受白名单值', async () => {
    const fake = fakeManager({ query: [okQuery('x')], refresh: [builtRefresh] });
    const out = await toolsWith(fake)[GRAPHIFY_TOOL_NAMES.refresh].execute(
      { mode: 'rm -rf' },
      { sessionID: 's', agent: 'co-fixer' },
    );
    expect(fake.calls.refresh).toBe(1);
    expect(out).toContain('state=built');
  });

  it('status 不建图：只 stat', async () => {
    const fake = fakeManager({ query: [okQuery('x')], statusState: 'missing-index' });
    const out = await toolsWith(fake)[GRAPHIFY_TOOL_NAMES.status].execute({}, { sessionID: 's', agent: 'co-oracle' });
    expect(fake.calls.refresh).toBe(0);
    expect(out).toContain('freshness=unknown');
  });
});

describe('输出硬上限与缺 CLI', () => {
  it('超长查询文本被裁到 maxOutputChars 以内', async () => {
    const long = 'NODE ' + 'x'.repeat(9000);
    const fake = fakeManager({ query: [okQuery(long)] });
    const tools = toolsWith(fake, { maxOutputChars: 400 });
    const out = await tools[GRAPHIFY_TOOL_NAMES.query].execute({ query: 'q' }, { sessionID: 's', agent: 'co-explorer' });
    expect(out.length).toBeLessThanOrEqual(400);
    expect(clampOutput(long, 400).truncated).toBe(true);
  });

  it('缺 CLI 时给出短 fallback 而不是堆栈', async () => {
    const fake = fakeManager({
      query: [{ ok: false, state: 'missing-cli', workspace: WS, text: '', budget: 300, message: '找不到 graphify 可执行文件' }],
    });
    const out = await toolsWith(fake)[GRAPHIFY_TOOL_NAMES.query].execute({ query: 'q' }, { sessionID: 's', agent: 'co-fixer' });
    expect(out).toContain('missing-cli');
    expect(out).toContain('grep');
  });
});

describe('最终权限：用户显式 deny / 只读覆盖 / 自定义角色（P1）', () => {
  it('co-fixer 最终权限 deny（只读覆盖）→ 拒绝且不触达管理器', async () => {
    const fake = fakeManager({ query: [okQuery('x')], refresh: [builtRefresh] });
    const tools = toolsWith(fake, {}, (agent) => (agent === 'co-fixer' ? 'deny' : 'allow'));
    const out = await tools[GRAPHIFY_TOOL_NAMES.refresh].execute({}, { sessionID: 's', agent: 'co-fixer' });
    expect(out).toContain('拒绝');
    expect(out).toContain('deny');
    expect(fake.calls.refresh).toBe(0);
  });

  it('自定义角色即使最终权限 allow 也拒绝（身份白名单优先）', async () => {
    const fake = fakeManager({ query: [okQuery('x')], refresh: [builtRefresh] });
    const tools = toolsWith(fake, {}, () => 'allow');
    const out = await tools[GRAPHIFY_TOOL_NAMES.refresh].execute({}, { sessionID: 's', agent: 'my-custom-writer' });
    expect(out).toContain('拒绝');
    expect(fake.calls.refresh).toBe(0);
  });

  it('无法核实最终权限 → 保守拒绝，不伪装刷新成功', async () => {
    const fake = fakeManager({ query: [okQuery('x')], refresh: [builtRefresh] });
    const tools = toolsWith(fake, {}, () => undefined);
    const out = await tools[GRAPHIFY_TOOL_NAMES.refresh].execute({}, { sessionID: 's', agent: 'co-fixer' });
    expect(out).toContain('无法核实');
    expect(fake.calls.refresh).toBe(0);
  });
});

describe('并发首建：B 收到 building 时等待同一在途建图并复查（P2）', () => {
  it('同一工具集两路并发：只 refresh 一次，两个查询最终都成功', async () => {
    let built = false;
    let refreshCalls = 0;
    const manager = {
      async query() {
        if (!built) {
          return {
            ok: false,
            state: refreshCalls > 0 ? 'building' : 'missing-index',
            workspace: WS,
            text: '',
            budget: 300,
            message: refreshCalls > 0 ? '正在刷新索引' : '没有可用索引',
          };
        }
        return okQuery('NODE parseCwd');
      },
      async status() {
        return {
          ok: true,
          state: 'ready',
          workspace: WS,
          graphPath: WS + '/graphify-out/graph.json',
          cli: 'graphify',
          cliAvailable: 'yes',
          freshness: 'unknown',
          building: !built,
          message: 'stat only',
        };
      },
      async refresh() {
        refreshCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        built = true;
        return { ok: true, state: 'built', workspace: WS, message: '已建图', operation: 'build' };
      },
    };
    const tools = createGraphifyTools({
      directory: WS,
      options: {},
      managerFactory: () => manager as never,
      resolveRefreshPermission: () => 'allow',
    });
    const [a, b] = await Promise.all([
      tools[GRAPHIFY_TOOL_NAMES.query].execute({ query: 'who calls parseCwd' }, { sessionID: 's1', agent: 'co-explorer' }),
      tools[GRAPHIFY_TOOL_NAMES.query].execute({ query: 'who calls parseCwd' }, { sessionID: 's2', agent: 'co-oracle' }),
    ]);
    // 一次 extract：两路并发只触发一次 refresh（共享同一在途 promise）
    expect(refreshCalls).toBe(1);
    expect(a).toContain('parseCwd');
    expect(b).toContain('parseCwd');
    expect(a).not.toContain('building');
    expect(b).not.toContain('building');
  });

  it('await 首建后仍是 building → 如实报告未拿到结果，不伪装成功', async () => {
    let refreshCalls = 0;
    const manager = {
      async query() {
        return {
          ok: false,
          state: 'building',
          workspace: WS,
          text: '',
          budget: 300,
          message: '正在刷新索引',
        };
      },
      async status() {
        return {
          ok: false,
          state: 'missing-index',
          workspace: WS,
          graphPath: '',
          cli: 'graphify',
          cliAvailable: 'yes',
          freshness: 'unknown',
          building: true,
          message: 'stat only',
        };
      },
      async refresh() {
        refreshCalls += 1;
        return { ok: true, state: 'built', workspace: WS, message: '已建图', coalesced: true };
      },
    };
    const tools = createGraphifyTools({
      directory: WS,
      options: {},
      managerFactory: () => manager as never,
      resolveRefreshPermission: () => 'allow',
    });
    const out = await tools[GRAPHIFY_TOOL_NAMES.query].execute({ query: 'x' }, { sessionID: 's', agent: 'co-explorer' });
    expect(refreshCalls).toBe(1);
    expect(out).toContain('building');
    expect(out).toContain('grep');
  });
});

describe('核心复用：single-flight 与 dispose（真实 manager + 注入 runner）', () => {
  it('并发查询缺图时只建一次图（同 workspace 共享在途刷新）', async () => {
    let extractRuns = 0;
    let graphExists = false;
    const runner = async (req: { args: string[] }) => {
      if (req.args[0] === 'extract') {
        extractRuns += 1;
        await new Promise((r) => setTimeout(r, 20));
        graphExists = true;
        return { code: 0, stdout: 'built', stderr: '', timedOut: false, durationMs: 20 };
      }
      return { code: 0, stdout: 'NODE x', stderr: '', timedOut: false, durationMs: 5 };
    };
    const mgr = new GraphifyManager({
      runner: runner as never,
      statFile: async () => (graphExists ? { mtimeMs: 1000, size: 10 } : undefined),
    });
    const [a, b] = await Promise.all([
      mgr.refresh({ workspace: WS, mode: 'auto' }),
      mgr.refresh({ workspace: WS, mode: 'auto' }),
    ]);
    expect(extractRuns).toBe(1);
    expect(a.ok).toBe(true);
    expect(b.coalesced).toBe(true);
    mgr.dispose();
    const after = await mgr.query({ workspace: WS, query: 'x' });
    expect(after.state).toBe('disposed');
  });
});
