// Bun 运行时全局注入 describe/test/expect（项目未安装 @types/bun）
declare function describe(name: string, fn: () => void): void;
declare function test(name: string, fn: () => void | Promise<void>): void;
interface ExpectResult {
  toBe(v: unknown): void;
  toEqual(v: unknown): void;
  toBeUndefined(): void;
  toBeInstanceOf(v: unknown): void;
  toBeGreaterThan(v: number): void;
  toHaveLength(n: number): void;
}
declare function expect(actual: unknown): ExpectResult;

import { applyAgentDefinition } from './adapt';
import { applyCaptainScope, buildCaptainTaskPermission } from '../orchestrator-task-scope';

/** OpenCode V2 权限规则（与 adapt.ts 的 V2PermissionRule 同形） */
interface Rule {
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
}

/**
 * 本地权限求值器：按 OpenCode 官方「last matching rule wins」语义，
 * 从前往后扫描，最后一条 action/resource 都匹配的规则生效。
 *
 * 注意：这是对官方文档语义的最小复刻，不是 OpenCode 宿主执行器；
 * 宿主端实测仍需真实 OpenCode 进程（本测试只提供配置/规则层证据）。
 */
function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function evaluate(rules: Rule[], action: string, resource: string): Rule['effect'] | undefined {
  let result: Rule['effect'] | undefined;
  for (const rule of rules) {
    if (globToRegExp(rule.action).test(action) && globToRegExp(rule.resource).test(resource)) {
      result = rule.effect;
    }
  }
  return result;
}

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

/** 与 src/index.ts 注册真源同形的 13 个 agent（2 队长 + 11 队员） */
const AGENTS = [
  { name: 'co-orchestrator', config: { mode: 'primary' as const } },
  { name: 'co-orchestrator-gpt', config: { mode: 'primary' as const } },
  ...MEMBERS.map((name) => ({ name, config: { mode: 'subagent' as const } })),
];

function makeDraft(): Record<string, unknown> {
  return {};
}

function applyCaptain(draft: Record<string, unknown>): void {
  const config = { mode: 'primary', prompt: 'p' };
  applyCaptainScope(config, buildCaptainTaskPermission(AGENTS));
  applyAgentDefinition(draft, { name: 'co-orchestrator', config });
}

function perms(draft: Record<string, unknown>): Rule[] {
  return (draft.permissions ?? []) as Rule[];
}

describe('applyAgentDefinition 权限合并（队长委派边界）', () => {
  test('宿主既有 subagent allow 在前、插件通配 deny 在后：build 最终 deny（最后匹配优先）', () => {
    const draft = {
      permissions: [{ action: 'subagent', resource: 'build', effect: 'allow' }],
    };
    applyCaptain(draft);
    // 既有具体 allow 不得绕过稍后的插件通配 deny
    expect(evaluate(perms(draft), 'subagent', 'build')).toBe('deny');
    expect(evaluate(perms(draft), 'subagent', 'co-fixer')).toBe('allow');
  });

  test('预配置队员 allow；build/general/ghost-agent/自身/另一队长 deny', () => {
    const draft = { permissions: [{ action: '*', resource: '*', effect: 'allow' }] };
    applyCaptain(draft);
    for (const member of MEMBERS) {
      expect(evaluate(perms(draft), 'subagent', member)).toBe('allow');
    }
    for (const bad of ['build', 'general', 'ghost-agent', 'co-orchestrator', 'co-orchestrator-gpt']) {
      expect(evaluate(perms(draft), 'subagent', bad)).toBe('deny');
    }
  });

  test('既有具体 allow 与 deny 都不能改写插件的最终判定', () => {
    const draft = {
      permissions: [
        { action: 'subagent', resource: 'build', effect: 'allow' },
        { action: 'subagent', resource: 'co-fixer', effect: 'deny' },
        { action: 'subagent', resource: 'co-oracle', effect: 'ask' },
      ],
    };
    applyCaptain(draft);
    expect(evaluate(perms(draft), 'subagent', 'build')).toBe('deny');
    expect(evaluate(perms(draft), 'subagent', 'co-fixer')).toBe('allow');
    expect(evaluate(perms(draft), 'subagent', 'co-oracle')).toBe('allow');
  });

  test('bash → shell、edit 统一映射：宿主原 allow 仍被队长限制为 deny', () => {
    const draft = {
      permissions: [
        { action: 'shell', resource: '*', effect: 'allow' },
        { action: 'edit', resource: '*', effect: 'allow' },
      ],
    };
    applyCaptain(draft);
    const rules = perms(draft);
    expect(rules.some((r) => r.action === 'bash')).toBe(false);
    expect(evaluate(rules, 'shell', 'git status')).toBe('deny');
    expect(evaluate(rules, 'edit', 'src/x.ts')).toBe('deny');
  });

  test('去掉旧的路径授权，拒绝工作工具和未列出的 MCP，保留调度', () => {
    const draft = {
      permissions: [
        { action: '*', resource: '*', effect: 'allow' },
        { action: 'read', resource: 'src/*', effect: 'allow' },
      ],
    };
    applyCaptain(draft);
    const rules = perms(draft);
    expect(rules.some((r) => r.action === 'read' && r.resource === 'src/*')).toBe(false);
    for (const name of ['read', 'grep', 'glob', 'execute', 'mcp_search', 'compress_file', 'acp_other']) {
      expect(evaluate(rules, name, 'src/x.ts')).toBe('deny');
    }
    for (const name of ['close_job', 'question', 'todowrite', 'acp_status', 'compress']) {
      expect(evaluate(rules, name, '*')).toBe('allow');
    }
  });

  test('ACP 宿主权限 action "allow" 可达，其他 action 仍拒绝', () => {
    const draft = makeDraft();
    applyCaptain(draft);
    const rules = perms(draft);
    // ACP 在 OpenCode V2 注册工具时把 options.permission 写成字面量 "allow"。
    // 宿主快照会在 CoHub context 钩子之前按这个 action 过滤，因此它必须可达；
    // 可见性仍由 CAPTAIN_SUPPORT_TOOLS 的精确工具名白名单控制，不能放开任意 action。
    expect(evaluate(rules, 'allow', '*')).toBe('allow');
    for (const action of ['read', 'grep', 'execute', 'acp_other', 'mcp_search']) {
      expect(evaluate(rules, action, '*')).toBe('deny');
    }
    for (const name of ['acp_status', 'compress']) {
      expect(evaluate(rules, name, '*')).toBe('allow');
    }
  });

  test('队员原权限不变：bash/edit 的 allow 不会被队长限制波及', () => {
    const draft: Record<string, unknown> = {};
    applyAgentDefinition(draft, {
      name: 'co-fixer',
      config: {
        mode: 'subagent',
        prompt: 'p',
        permission: { bash: 'allow', edit: 'allow', council_session: 'deny' },
      },
    });
    const rules = perms(draft);
    expect(evaluate(rules, 'shell', 'bun test')).toBe('allow');
    expect(evaluate(rules, 'edit', 'src/x.ts')).toBe('allow');
    expect(evaluate(rules, 'council_session', '*')).toBe('deny');
  });

  test('无权限声明时不产生 permissions 字段（不误建空数组）', () => {
    const draft = makeDraft();
    applyAgentDefinition(draft, { name: 'co-fixer', config: { mode: 'subagent', prompt: 'p' } });
    expect(draft.permissions).toBeUndefined();
  });
});
