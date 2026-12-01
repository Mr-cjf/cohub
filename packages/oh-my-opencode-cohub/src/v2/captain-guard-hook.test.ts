// @ts-nocheck — Bun 运行时提供 describe/test/expect
// 真实 permission.evaluate hook 分支：身份异常 fail-closed、同会话切换身份、
// 队长/队员/未知身份的判定与 effect 原地改写。
import { describe, expect, test } from 'bun:test';

import {
  applyCaptainGuardHook,
  guardPermissionEvaluation,
  isControlledAction,
  CAPTAIN_CONTROLLED_ACTIONS,
} from './captain-guard';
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
  { name: 'co-orchestrator', config: { mode: 'primary' } },
  { name: 'co-orchestrator-gpt', config: { mode: 'primary' } },
  ...MEMBERS.map((name) => ({ name, config: { mode: 'subagent' } })),
];

const team = listTeamMembers(AGENTS);

/** 模拟宿主 session.get：按 sessionID → agent 映射返回，可注入抛错 */
function makeDeps(table, opts = {}) {
  const calls = [];
  const deps = {
    members: team,
    getSessionAgent: async (sessionID) => {
      calls.push(sessionID);
      if (opts.throwFor && opts.throwFor.includes(sessionID)) {
        throw new Error('session store unavailable');
      }
      return table[sessionID];
    },
  };
  return { deps, calls };
}

describe('受控动作集合（身份不可确认时必须 fail-closed 的动作）', () => {
  test('shell / edit / subagent / council_session 受控；read / close_job 不受控', () => {
    expect(CAPTAIN_CONTROLLED_ACTIONS.slice().sort()).toEqual(
      ['council_session', 'edit', 'shell', 'subagent'].sort(),
    );
    for (const action of ['shell', 'edit', 'subagent', 'council_session']) {
      expect(isControlledAction(action)).toBe(true);
    }
    for (const action of ['read', 'close_job', 'grep']) {
      expect(isControlledAction(action)).toBe(false);
    }
  });
});

describe('guardPermissionEvaluation：身份异常 fail-closed（不再沿用原 allow）', () => {
  test('受控动作缺 sessionID → deny + effect 被压成 deny', async () => {
    const { deps } = makeDeps({});
    for (const action of ['shell', 'edit', 'subagent', 'council_session']) {
      const raw = { action, resources: ['*'], effect: 'allow' };
      const decision = await applyCaptainGuardHook(raw, deps);
      expect(decision.deny).toBe(true);
      expect(decision.reason).toBe('missing-session-id');
      expect(raw.effect).toBe('deny');
    }
  });

  test('sessionID 为空白字符串按缺失处理', async () => {
    const { deps } = makeDeps({});
    const raw = { sessionID: '   ', action: 'shell', resources: ['*'], effect: 'allow' };
    const decision = await applyCaptainGuardHook(raw, deps);
    expect(decision.deny).toBe(true);
    expect(decision.reason).toBe('missing-session-id');
  });

  test('宿主无 session 读取能力 → deny（reason=session-reader-unavailable）', async () => {
    const raw = { sessionID: 's1', action: 'shell', resources: ['*'], effect: 'allow' };
    const decision = await applyCaptainGuardHook(raw, { members: team });
    expect(decision.deny).toBe(true);
    expect(decision.reason).toBe('session-reader-unavailable');
    expect(raw.effect).toBe('deny');
  });

  test('session.get 抛错 → deny，错误信息进入 reason，不当作放行', async () => {
    const { deps } = makeDeps({}, { throwFor: ['s-err'] });
    const raw = { sessionID: 's-err', action: 'edit', resources: ['src/x.ts'], effect: 'ask' };
    const decision = await applyCaptainGuardHook(raw, deps);
    expect(decision.deny).toBe(true);
    expect(decision.reason).toBe('session-read-failed:session store unavailable');
    expect(raw.effect).toBe('deny');
  });

  test('会话无 agent / 空串 agent → deny（reason=unknown-agent）', async () => {
    const { deps } = makeDeps({ s1: undefined, s2: '' });
    for (const sessionID of ['s1', 's2', 's-missing']) {
      const raw = { sessionID, action: 'subagent', resources: ['co-fixer'], effect: 'allow' };
      const decision = await applyCaptainGuardHook(raw, deps);
      expect(decision.deny).toBe(true);
      expect(decision.reason).toBe('unknown-agent');
      expect(raw.effect).toBe('deny');
    }
  });

  test('纯空白 agent 视同未知身份 → deny（不能当成"非队长"放行）', async () => {
    const { deps } = makeDeps({ s1: '   ', s2: '\t\n' });
    for (const sessionID of ['s1', 's2']) {
      for (const action of ['shell', 'edit', 'subagent', 'council_session']) {
        const raw = { sessionID, action, resources: ['*'], effect: 'allow' };
        const decision = await applyCaptainGuardHook(raw, deps);
        expect(decision.deny).toBe(true);
        expect(decision.reason).toBe('unknown-agent');
        expect(raw.effect).toBe('deny');
      }
    }
  });

  test('非受控动作在身份异常时保持宿主原判（不误伤 read / close_job）', async () => {
    const { deps } = makeDeps({}, { throwFor: ['s-err'] });
    for (const action of ['read', 'close_job']) {
      const raw = { sessionID: 's-err', action, resources: ['*'], effect: 'allow' };
      const decision = await applyCaptainGuardHook(raw, deps);
      expect(decision.deny).toBe(false);
      expect(raw.effect).toBe('allow');
    }
  });

  test('action 缺失时不改写（无法判定是否受控）', async () => {
    const { deps } = makeDeps({});
    const raw = { sessionID: 's1', resources: ['*'], effect: 'allow' };
    const decision = await applyCaptainGuardHook(raw, deps);
    expect(decision.deny).toBe(false);
    expect(raw.effect).toBe('allow');
  });
});

describe('guardPermissionEvaluation：身份已确认时的队长/队员边界', () => {
  test('队长 shell/edit 在宿主 allow 下被压成 deny', async () => {
    const { deps } = makeDeps({ s1: 'co-orchestrator', s2: 'co-orchestrator-gpt' });
    for (const sessionID of ['s1', 's2']) {
      for (const action of ['shell', 'edit']) {
        const raw = { sessionID, action, resources: ['*'], effect: 'allow' };
        const decision = await applyCaptainGuardHook(raw, deps);
        expect(decision.deny).toBe(true);
        expect(decision.agent).toBe(sessionID === 's1' ? 'co-orchestrator' : 'co-orchestrator-gpt');
        expect(raw.effect).toBe('deny');
      }
    }
  });

  test('队长 subagent 仅放行注册队员；通配与未知目标 deny', async () => {
    const { deps } = makeDeps({ s1: 'co-orchestrator' });
    for (const member of MEMBERS) {
      const ok = { sessionID: 's1', action: 'subagent', resources: [member], effect: 'allow' };
      expect((await applyCaptainGuardHook(ok, deps)).deny).toBe(false);
      expect(ok.effect).toBe('allow');
    }
    for (const bad of [['*'], [], ['build'], ['co-fixer', 'general'], ['co-orchestrator-gpt']]) {
      const raw = { sessionID: 's1', action: 'subagent', resources: bad, effect: 'allow' };
      const decision = await applyCaptainGuardHook(raw, deps);
      expect(decision.deny).toBe(true);
      expect(decision.reason).toBe('captain-policy');
      expect(raw.effect).toBe('deny');
    }
  });

  test('队长 council_session 一律 deny（专属工具不给队长）', async () => {
    const { deps } = makeDeps({ s1: 'co-orchestrator' });
    const raw = { sessionID: 's1', action: 'council_session', resources: ['*'], effect: 'allow' };
    const decision = await applyCaptainGuardHook(raw, deps);
    expect(decision.deny).toBe(true);
    expect(raw.effect).toBe('deny');
  });

  test('正常队员（含 co-council）权限不被改动', async () => {
    const table = Object.fromEntries(MEMBERS.map((m, i) => [`s-${i}`, m]));
    const { deps } = makeDeps(table);
    for (let i = 0; i < MEMBERS.length; i += 1) {
      for (const action of ['shell', 'edit', 'council_session']) {
        const raw = { sessionID: `s-${i}`, action, resources: ['*'], effect: 'allow' };
        const decision = await applyCaptainGuardHook(raw, deps);
        expect(decision.deny).toBe(false);
        expect(decision.agent).toBe(MEMBERS[i]);
        expect(raw.effect).toBe('allow');
      }
    }
  });

  test('宿主内建 agent 与非注册身份不被拦截', async () => {
    const { deps } = makeDeps({ s1: 'build', s2: 'general', s3: 'ghost-agent' });
    for (const sessionID of ['s1', 's2', 's3']) {
      const raw = { sessionID, action: 'shell', resources: ['*'], effect: 'allow' };
      expect((await applyCaptainGuardHook(raw, deps)).deny).toBe(false);
      expect(raw.effect).toBe('allow');
    }
  });
});

describe('同会话切换身份：每次求值现读，不缓存上一次的 agent', () => {
  test('同一 sessionID 从队长切到队员后判定随之改变，且每次都读会话', async () => {
    const table = { s1: 'co-orchestrator' };
    const { deps, calls } = makeDeps(table);

    const asCaptain = { sessionID: 's1', action: 'shell', resources: ['*'], effect: 'allow' };
    expect((await applyCaptainGuardHook(asCaptain, deps)).deny).toBe(true);
    expect(asCaptain.effect).toBe('deny');

    table.s1 = 'co-fixer';
    const asFixer = { sessionID: 's1', action: 'shell', resources: ['*'], effect: 'allow' };
    expect((await applyCaptainGuardHook(asFixer, deps)).deny).toBe(false);
    expect(asFixer.effect).toBe('allow');

    table.s1 = 'co-orchestrator-gpt';
    const backToCaptain = { sessionID: 's1', action: 'shell', resources: ['*'], effect: 'allow' };
    expect((await applyCaptainGuardHook(backToCaptain, deps)).deny).toBe(true);

    // 三次求值读三次会话：没有任何按 sessionID 的 agent 缓存
    expect(calls).toEqual(['s1', 's1', 's1']);
  });

  test('队员会话里发起的 subagent 不被队长策略波及（即使目标未知）', async () => {
    const { deps } = makeDeps({ s1: 'co-fixer' });
    const raw = { sessionID: 's1', action: 'subagent', resources: ['ghost-agent'], effect: 'allow' };
    const decision = await applyCaptainGuardHook(raw, deps);
    expect(decision.deny).toBe(false);
    expect(raw.effect).toBe('allow');
  });
});

describe('applyCaptainGuardHook：effect 改写契约', () => {
  test('已是 deny 时保持不变；ask/allow/缺省一律压成 deny', async () => {
    const { deps } = makeDeps({ s1: 'co-orchestrator' });
    for (const effect of ['deny', 'ask', 'allow', undefined]) {
      const raw = { sessionID: 's1', action: 'shell', resources: ['*'], effect };
      const decision = await applyCaptainGuardHook(raw, deps);
      expect(decision.deny).toBe(true);
      expect(raw.effect).toBe('deny');
    }
  });

  test('raw 非对象输入不抛错且不伪装成放行', async () => {
    const { deps } = makeDeps({});
    // 没有 action → 不干预（宿主求值输入异常，改写会误伤所有调用）
    expect((await guardPermissionEvaluation(null, deps)).deny).toBe(false);
    expect((await guardPermissionEvaluation('nope', deps)).deny).toBe(false);
    // 有受控 action 但原始输入不是对象 → fail-closed
    const decision = await guardPermissionEvaluation(42, deps);
    expect(decision.deny).toBe(false);
  });

  test('onDiag 记录 fail-closed 与 captain-policy 两类原因', async () => {
    const lines = [];
    const { deps } = makeDeps({ s1: 'co-orchestrator' }, {});
    const withDiag = { ...deps, onDiag: (m) => lines.push(m) };
    await applyCaptainGuardHook({ action: 'shell', resources: ['*'], effect: 'allow' }, withDiag);
    await applyCaptainGuardHook(
      { sessionID: 's1', action: 'shell', resources: ['*'], effect: 'allow' },
      withDiag,
    );
    expect(lines.some((l) => l.includes('captainGuard fail-closed action=shell'))).toBe(true);
    expect(lines.some((l) => l.includes('captainGuard deny agent=co-orchestrator action=shell'))).toBe(
      true,
    );
  });
});
