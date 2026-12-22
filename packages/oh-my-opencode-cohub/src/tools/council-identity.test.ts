// @ts-nocheck — Bun 运行时提供 describe/test/expect
// council_session 专属工具的身份边界：身份缺失不再放行，且只放行 co-council。
import { describe, expect, test } from 'bun:test';

import { createCouncilTool } from './council';

/** 只实现身份检查之后才会被调用的一次：记录是否真的跑到 council 执行 */
function makeTool() {
  const calls = [];
  const fakeManager = {
    async runCouncil(prompt, preset, parentSessionId) {
      calls.push({ prompt, preset, parentSessionId });
      return {
        success: true,
        result: 'councillor output',
        councillorResults: [
          { status: 'completed', model: 'm1', text: 'a', summary: 'a' },
          { status: 'completed', model: 'm2', text: 'b', summary: 'b' },
        ],
        agreement: 1,
        consensus: true,
      };
    },
  };
  const tools = createCouncilTool({} as never, fakeManager as never);
  return { tool: tools.council_session, calls };
}

describe('council_session 专属契约：调用身份必须明确是 co-council', () => {
  test('身份缺失（无 agent 字段）→ 抛错拒绝，且不进入 council 执行', async () => {
    const { tool, calls } = makeTool();
    await expect(tool.execute({ prompt: 'p' }, { sessionID: 's1' })).rejects.toThrow(
      /identity is missing from the tool context/,
    );
    expect(calls).toHaveLength(0);
  });

  test('agent 为空串 / 纯空白 → 同样拒绝（不能当成"无限制"）', async () => {
    const { tool, calls } = makeTool();
    for (const agent of ['', '   ', '\t\n']) {
      await expect(tool.execute({ prompt: 'p' }, { sessionID: 's1', agent })).rejects.toThrow(
        /identity is missing from the tool context/,
      );
    }
    expect(calls).toHaveLength(0);
  });

  test('agent 非字符串（事件形状变化）→ 拒绝', async () => {
    const { tool, calls } = makeTool();
    await expect(tool.execute({ prompt: 'p' }, { sessionID: 's1', agent: 42 })).rejects.toThrow(
      /identity is missing from the tool context/,
    );
    expect(calls).toHaveLength(0);
  });

  test('其他代理（含两位队长与内建 agent）→ 拒绝并报出当前身份', async () => {
    const { tool, calls } = makeTool();
    for (const agent of ['co-orchestrator', 'co-orchestrator-gpt', 'co-fixer', 'build', 'general']) {
      await expect(tool.execute({ prompt: 'p' }, { sessionID: 's1', agent })).rejects.toThrow(
        new RegExp(`Current agent: ${agent}`),
      );
    }
    expect(calls).toHaveLength(0);
  });

  test('正常 co-council → 放行并进入 council 执行', async () => {
    const { tool, calls } = makeTool();
    const out = await tool.execute({ prompt: '分析一下', preset: 'default' }, {
      sessionID: 's1',
      agent: 'co-council',
    });
    expect(calls).toEqual([{ prompt: '分析一下', preset: 'default', parentSessionId: 's1' }]);
    expect(out).toContain('councillor output');
  });

  test('co-council 前后带空白 → 归一化后放行（不因宿主格式差异误拒）', async () => {
    const { tool, calls } = makeTool();
    await tool.execute({ prompt: 'p' }, { sessionID: 's1', agent: '  co-council  ' });
    expect(calls).toHaveLength(1);
  });

  test('council 执行失败时返回失败文本（不放宽身份前提）', async () => {
    const fakeManager = {
      async runCouncil() {
        return { success: false, error: 'no model', councillorResults: [] };
      },
    };
    const tool = createCouncilTool({} as never, fakeManager).council_session;
    const out = await tool.execute({ prompt: 'p' }, { sessionID: 's1', agent: 'co-council' });
    expect(out).toBe('Council session failed: no model');
  });
});
