// Bun 运行时全局注入 describe/test/expect（项目未安装 @types/bun）
declare function describe(name: string, fn: () => void): void;
declare function test(name: string, fn: () => void | Promise<void>): void;
interface ExpectResult {
  toBe(v: unknown): void;
  toEqual(v: unknown): void;
  toBeUndefined(): void;
  toBeNull(): void;
  toContain(v: string): void;
  toBeInstanceOf(v: unknown): void;
  toBeGreaterThan(v: number): void;
  toHaveLength(n: number): void;
}
declare function expect(actual: unknown): ExpectResult;

import { createV1Input } from './compat';

/** 记录调用的假 v2 session domain */
function makeSession(record: Array<{ method: string; input: unknown }>) {
  const capture = (method: string) => async (input: unknown) => {
    record.push({ method, input });
    if (method === 'context') return [{ id: 'm1', role: 'user', content: [] }];
    if (method === 'create') return { id: 'ses_new' };
    return {};
  };
  return {
    create: capture('create'),
    remove: capture('remove'),
    prompt: capture('prompt'),
    interrupt: capture('interrupt'),
    context: capture('context'),
  };
}

describe('createV1Input', () => {
  test('v1 的 path.id 折叠成 v2 的 sessionID', async () => {
    const calls: Array<{ method: string; input: unknown }> = [];
    const input = createV1Input({ session: makeSession(calls) });
    const client = input.client as { session: Record<string, (o?: unknown) => Promise<unknown>> };

    await client.session.abort({ path: { id: 'ses_1' } });
    expect(calls[0]).toEqual({ method: 'interrupt', input: { sessionID: 'ses_1' } });
  });

  test('query 与 body 摊平进同一个入参对象', async () => {
    const calls: Array<{ method: string; input: unknown }> = [];
    const input = createV1Input({ session: makeSession(calls) });
    const client = input.client as { session: Record<string, (o?: unknown) => Promise<unknown>> };

    await client.session.create({
      body: { parentID: 'p1', title: 't' },
      query: { directory: 'D:/x' },
    });
    expect(calls[0]).toEqual({
      method: 'create',
      input: { parentID: 'p1', title: 't', directory: 'D:/x' },
    });
  });

  test('v2 的 context 承接 v1 的 messages', async () => {
    const calls: Array<{ method: string; input: unknown }> = [];
    const input = createV1Input({ session: makeSession(calls) });
    const client = input.client as {
      session: { messages: (o?: unknown) => Promise<{ data?: unknown; error?: unknown }> };
    };

    const res = await client.session.messages({ path: { id: 'ses_2' }, query: { limit: 10 } });
    expect(calls[0]).toEqual({ method: 'context', input: { sessionID: 'ses_2', limit: 10 } });
    expect(res.error).toBeUndefined();
    expect(Array.isArray(res.data)).toBe(true);
  });

  test('v2 抛错被转成 v1 的 { error }（否则业务侧的错误分支会失效）', async () => {
    const input = createV1Input({
      session: {
        interrupt: async () => {
          throw new Error('boom');
        },
      },
    });
    const client = input.client as {
      session: { abort: (o?: unknown) => Promise<{ data?: unknown; error?: unknown }> };
    };
    const res = await client.session.abort({ path: { id: 'ses_3' } });
    expect(res.error).toBeInstanceOf(Error);
    expect(res.data).toBeUndefined();
  });

  test('directory 取自 location，缺失时回退 cwd', () => {
    expect(createV1Input({ location: { directory: 'D:/proj' } }).directory).toBe('D:/proj');
    expect(createV1Input({}).directory).toBe(process.cwd());
  });

  test('Graphify 可信根：缺 location 时为 null（不回退 cwd 去索引插件 cache）', () => {
    const withLocation = createV1Input({ location: { directory: 'D:/proj' } });
    expect(withLocation.graphifyRoot).toBe('D:/proj');
    const without = createV1Input({});
    expect(without.graphifyRoot).toBeNull();
    // 既有 cwd 回退语义保持不变（其它功能仍依赖 directory）
    expect(without.directory).toBe(process.cwd());
  });

  test('缺 location → Graphify 零查询零建图（不 spawn、不写图，只回缺根提示）', async () => {
    const { createGraphifyTools, GRAPHIFY_TOOL_NAMES } = await import('../tools/graphify');
    const input = createV1Input({});
    const tools = createGraphifyTools({
      directory: typeof input.graphifyRoot === 'string' ? input.graphifyRoot : undefined,
      worktree: undefined,
      options: {},
      resolveRefreshPermission: () => 'allow',
    });
    const out = await tools[GRAPHIFY_TOOL_NAMES.query].execute(
      { query: 'x' },
      { sessionID: 's', agent: 'co-explorer' },
    );
    expect(out).toContain('缺少可信工程根');
    const st = await tools[GRAPHIFY_TOOL_NAMES.status].execute({}, { sessionID: 's', agent: 'co-explorer' });
    expect(st).toContain('缺少可信工程根');
  });
});
