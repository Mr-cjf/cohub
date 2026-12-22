// @ts-nocheck — Bun 测试运行时执行，类型由 bun:test 全局提供
/**
 * Graphify 权限判定测试：可信身份 + **最终生效权限**双条件
 *
 * 覆盖审查结论里的四类回归：
 *   1. 同名只读覆盖（co-fixer 最终权限被设为 deny）；
 *   2. 自定义角色（名字 + allow 都不够，白名单之外一律只读）；
 *   3. 用户显式 deny（最终值必须被保留，不能被插件默认改回 allow）；
 *   4. 无法核实最终权限（保守拒绝，不伪装成已授权）。
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import {
  GRAPHIFY_WRITE_AGENTS,
  defaultRefreshPermissionFor,
  getEffectiveRefreshPermission,
  refreshDecision,
  refreshDenialReason,
  resetEffectiveRefreshPermissions,
  setEffectiveRefreshPermission,
} from './roles';

beforeEach(() => resetEffectiveRefreshPermissions());

describe('refresh 判定：身份 + 最终权限', () => {
  it('宿主未提供身份 → 拒绝', () => {
    expect(refreshDecision({ agent: '' }, 'allow').allowed).toBe(false);
    expect(refreshDecision(undefined, 'allow').allowed).toBe(false);
    expect(refreshDenialReason({ agent: '' }, 'allow')).toContain('无法核实调用方身份');
  });

  it('只读角色即使最终权限 allow 也拒绝', () => {
    const d = refreshDecision({ agent: 'co-explorer' }, 'allow');
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain('只读角色');
  });

  it('自定义角色即使最终权限 allow 也拒绝（不看名字猜）', () => {
    expect(refreshDecision({ agent: 'my-custom-fixer' }, 'allow').allowed).toBe(false);
  });

  it('写角色 + 默认（插件 allow）→ 允许', () => {
    expect(defaultRefreshPermissionFor('co-fixer')).toBe('allow');
    expect(defaultRefreshPermissionFor('co-explorer')).toBe('deny');
    expect(refreshDecision({ agent: 'co-fixer' }, 'allow').allowed).toBe(true);
    expect(refreshDecision({ agent: 'co-designer' }, 'allow').allowed).toBe(true);
  });

  it('同名只读覆盖（co-fixer 最终权限 deny）→ 拒绝', () => {
    const d = refreshDecision({ agent: 'co-fixer' }, 'deny');
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain('deny');
    // 反向：写角色白名单与最终权限相互独立，deny 是用户的显式决定
    expect(GRAPHIFY_WRITE_AGENTS).toContain('co-fixer');
  });

  it('ask 交由宿主审批门 → 允许（审批已在工具调用前发生）', () => {
    expect(refreshDecision({ agent: 'co-fixer' }, 'ask').allowed).toBe(true);
  });

  it('无法核实最终权限 → 保守拒绝，不伪装成功', () => {
    const d = refreshDecision({ agent: 'co-fixer' }, undefined);
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain('无法核实');
  });
});

describe('最终权限登记表', () => {
  it('读写一致，undefined 表示无法核实', () => {
    setEffectiveRefreshPermission('co-fixer', 'deny');
    expect(getEffectiveRefreshPermission('co-fixer')).toBe('deny');
    setEffectiveRefreshPermission('co-fixer', undefined);
    expect(getEffectiveRefreshPermission('co-fixer')).toBeUndefined();
  });

  it('空 agent 名不登记', () => {
    setEffectiveRefreshPermission('  ', 'allow');
    expect(getEffectiveRefreshPermission('')).toBeUndefined();
  });
});
