// Bun 运行时全局注入 describe/test/expect（项目未安装 @types/bun）
declare function describe(name: string, fn: () => void): void;
declare function test(name: string, fn: () => void | Promise<void>): void;
interface ExpectResult {
  toBe(v: unknown): void;
  toEqual(v: unknown): void;
  toBeUndefined(): void;
}
declare function expect(actual: unknown): ExpectResult;

import { captainGuardEffect } from './captain-guard';
import { listTeamMembers } from '../orchestrator-task-scope';

const MEMBERS = [
  'co-oracle',
  'co-librarian',
  'co-explorer',
  'co-designer',
  'co-fixer',
  'co-observer',
  'co-council',
  'co-rule-user',
  'co-rule-project',
  'co-rule-app',
  'co-planner',
];

/** 与 src/index.ts 注册真源同形的 13 个 agent */
const AGENTS = [
  { name: 'co-orchestrator', config: { mode: 'primary' as const } },
  { name: 'co-orchestrator-gpt', config: { mode: 'primary' as const } },
  ...MEMBERS.map((name) => ({ name, config: { mode: 'subagent' as const } })),
];

const team = listTeamMembers(AGENTS);

function guard(agent: string | undefined, action: string, resources: string[]) {
  return captainGuardEffect({ agent, action, resources, members: team });
}

describe('captainGuardEffect：运行时守卫（宿主追加用户权限后的兜底）', () => {
  test('队员名单来自注册真源，仅 11 位 subagent', () => {
    expect(team).toEqual(MEMBERS);
  });

  test('两位队长 shell/edit 一律 deny（无论宿主判定为何）', () => {
    for (const captain of ['co-orchestrator', 'co-orchestrator-gpt']) {
      expect(guard(captain, 'shell', ['*'])).toBe('deny');
      expect(guard(captain, 'edit', ['*'])).toBe('deny');
      expect(guard(captain, 'edit', ['src/x.ts'])).toBe('deny');
    }
  });

  test('队长 subagent：仅已注册队员放行，其余 deny', () => {
    for (const member of MEMBERS) expect(guard('co-orchestrator', 'subagent', [member])).toBeUndefined();
    for (const bad of ['build', 'general', 'ghost-agent', 'co-orchestrator', 'co-orchestrator-gpt']) {
      expect(guard('co-orchestrator', 'subagent', [bad])).toBe('deny');
    }
  });

  test('队长 subagent 通配/空资源 fail-closed，多个目标有一个非法即 deny', () => {
    expect(guard('co-orchestrator', 'subagent', ['*'])).toBe('deny');
    expect(guard('co-orchestrator', 'subagent', [])).toBe('deny');
    expect(guard('co-orchestrator', 'subagent', ['co-fixer', 'build'])).toBe('deny');
    expect(guard('co-orchestrator', 'subagent', ['co-fixer', 'co-oracle'])).toBeUndefined();
  });

  test('队长其他 action 不干预（close_job 等保留宿主判定）', () => {
    expect(guard('co-orchestrator', 'close_job', ['*'])).toBeUndefined();
    expect(guard('co-orchestrator', 'todowrite', ['*'])).toBeUndefined();
  });

  test('两位队长的文件读取和搜索被拒绝，队员保留原权限', () => {
    for (const action of ['read', 'grep', 'glob', 'list', 'lsp', 'execute', 'webfetch', 'websearch']) {
      for (const captain of ['co-orchestrator', 'co-orchestrator-gpt']) {
        expect(guard(captain, action, ['src/x.ts'])).toBe('deny');
      }
      expect(guard('co-explorer', action, ['src/x.ts'])).toBeUndefined();
    }
  });

  test('非队长代理完全不受影响（不误伤队员与宿主内建 agent）', () => {
    for (const agent of [...MEMBERS, 'build', 'general', 'plan', 'explore']) {
      expect(guard(agent, 'shell', ['*'])).toBeUndefined();
      expect(guard(agent, 'edit', ['src/x.ts'])).toBeUndefined();
      expect(guard(agent, 'subagent', ['ghost-agent'])).toBeUndefined();
    }
  });

  test('会话 agent 未知（undefined）时不拦截', () => {
    expect(guard(undefined, 'shell', ['*'])).toBeUndefined();
  });
});
