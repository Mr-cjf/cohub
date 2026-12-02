/**
 * v2 工具调用身份补全的边界测试。
 *
 * 这里测的是「补不补身份」这条**真实分支**（`src/v2/index.ts` 的工具 execute
 * 包装走同一份 `withResolvedCallerAgent`），不是宿主行为：
 * - 已有身份 → 原样透传（不覆盖、不改写）；
 * - 缺身份 → 只有宿主能读会话且读到非空 agent 时才补；
 * - 读不到 / 宿主无能力 / session.get 抛错 → 保持缺失（工具层据此 fail-closed）；
 * - 绝不把任何缺失情况默认成 co-council 或任何放行身份。
 *
 * 与 `src/tools/council-identity.test.ts` 合起来覆盖「工具层拒绝 + 适配层不误补」。
 */
declare function test(name: string, fn: () => void | Promise<void>): void;
declare function expect(actual: unknown): any;

import { resolveCallerAgent, withResolvedCallerAgent } from './tool-caller';
import { createCouncilTool } from '../tools/council';

function makeCouncilTool() {
  // 只实现身份检查之后才会被调用的一次：跑不到这里说明被身份拒绝了
  const fakeManager = {
    async runCouncil() {
      throw new Error('COUNCIL_EXECUTED');
    },
  };
  return (createCouncilTool({} as never, fakeManager as never) as any).council_session;
}

const COUNCIL = makeCouncilTool();

async function rejectReason(ctx: unknown, deps = {}): Promise<string> {
  const arg = await withResolvedCallerAgent(ctx, deps as never);
  try {
    await COUNCIL.execute({ prompt: 'p' }, arg);
    return 'NO_ERROR';
  } catch (err) {
    return (err as Error).message;
  }
}

test('上下文已有 agent → 原样返回，不去读会话', async () => {
  let reads = 0;
  const got = await resolveCallerAgent(
    { agent: 'co-council', sessionID: 's1' },
    {
      getSessionAgent: async () => {
        reads++;
        return 'co-orchestrator';
      },
    },
  );
  expect(got).toBe('co-council');
  expect(reads).toBe(0);
});

test('缺 agent + 宿主能读会话 → 用会话绑定身份补出', async () => {
  const got = await resolveCallerAgent(
    { sessionID: 's1' },
    { getSessionAgent: async (id) => (id === 's1' ? 'co-council' : undefined) },
  );
  expect(got).toBe('co-council');
});

test('缺 sessionID → 不补，保持缺失', async () => {
  let reads = 0;
  const got = await resolveCallerAgent(
    {},
    {
      getSessionAgent: async () => {
        reads++;
        return 'co-council';
      },
    },
  );
  expect(got).toBeUndefined();
  expect(reads).toBe(0);
});

test('sessionID 为空白串 → 不补（不拿空白去查会话）', async () => {
  let reads = 0;
  const got = await resolveCallerAgent(
    { sessionID: '   ' },
    {
      getSessionAgent: async () => {
        reads++;
        return 'co-council';
      },
    },
  );
  expect(got).toBeUndefined();
  expect(reads).toBe(0);
});

test('宿主无会话读取能力 → 不补', async () => {
  expect(await resolveCallerAgent({ sessionID: 's1' }, {})).toBeUndefined();
});

test('session.get 抛错 → 不补，也不冒泡', async () => {
  const got = await resolveCallerAgent(
    { sessionID: 's1' },
    {
      getSessionAgent: async () => {
        throw new Error('boom');
      },
    },
  );
  expect(got).toBeUndefined();
});

test('会话读到的 agent 为空/非字符串 → 不补', async () => {
  expect(
    await resolveCallerAgent({ sessionID: 's1' }, { getSessionAgent: async () => '' }),
  ).toBeUndefined();
  expect(
    await resolveCallerAgent({ sessionID: 's1' }, { getSessionAgent: async () => '  ' }),
  ).toBeUndefined();
});

test('不修改宿主传入的上下文对象（浅拷贝写回）', async () => {
  const original: Record<string, unknown> = { sessionID: 's1' };
  const out = await withResolvedCallerAgent(original, {
    getSessionAgent: async () => 'co-council',
  });
  expect(out.agent).toBe('co-council');
  expect(original.agent).toBeUndefined();
  expect(out).not.toBe(original);
});

test('非对象上下文 → 补不出身份（不抛错、不伪装成放行）', async () => {
  for (const bad of [undefined, null, 42, 'ctx', [], true]) {
    const out = await withResolvedCallerAgent(bad, { getSessionAgent: async () => 'co-council' });
    expect(typeof out).toBe('object');
    expect(out.agent).toBeUndefined();
  }
});

// ---------- 与工具层组合：补出身份后仍要过专属契约 ----------

test('补出 co-council → 通过身份检查进入 council 执行', async () => {
  const reason = await rejectReason({ sessionID: 's1' }, { getSessionAgent: async () => 'co-council' });
  expect(reason).toBe('COUNCIL_EXECUTED');
});

test('补出队长/其他代理 → 仍被专属契约拒绝（补身份不放宽权限）', async () => {
  for (const agent of ['co-orchestrator', 'co-orchestrator-gpt', 'co-fixer', 'build']) {
    const reason = await rejectReason({ sessionID: 's1' }, { getSessionAgent: async () => agent });
    expect(reason).toContain(`Current agent: ${agent}`);
  }
});

test('补不出身份 → 工具层按「身份缺失」拒绝，不是放行', async () => {
  const reason = await rejectReason({ sessionID: 's1' }, {});
  expect(reason).toContain('identity is missing');
});

test('已有身份不被会话记录覆盖（同会话切换后仍以调用上下文为准）', async () => {
  const reason = await rejectReason(
    { agent: 'co-fixer', sessionID: 's1' },
    { getSessionAgent: async () => 'co-council' },
  );
  expect(reason).toContain('Current agent: co-fixer');
});
