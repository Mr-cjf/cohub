// @ts-nocheck — Bun 测试运行时执行，类型由 bun:test 全局提供
/**
 * Graphify 共享管理器生命周期测试
 *
 * 审查结论（P2）：旧工具闭包固化了构造时的 CLI/config，旧 A 能 dispose 新 B 并把
 * 配置打回 A。这里验证三条真实行为：
 *   1. 权威代次：新配置生效后，旧闭包 acquire 拿到的是**当前实例**（不 rollback）；
 *   2. 旧代次 dispose 是空操作，不杀新实例；
 *   3. enabled=false 后旧闭包不得复活实例。
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import {
  acquireGraphify,
  configureGraphify,
  currentGraphifyGeneration,
  currentGraphifyKey,
  disposeGraphify,
  hasSharedGraphify,
  resetSharedGraphifyForTest,
} from './manager';
import { DEFAULT_BUDGET, DEFAULT_MAX_OUTPUT_CHARS } from './config';

const cfg = (cli, enabled = true) => ({
  enabled,
  cli,
  budget: DEFAULT_BUDGET,
  maxOutputChars: DEFAULT_MAX_OUTPUT_CHARS,
});

beforeEach(() => resetSharedGraphifyForTest());

describe('权威代次：旧闭包不回滚新配置', () => {
  it('配置变化 → 新实例 + 代次递增；旧配置 acquire 返回新实例', () => {
    const a = configureGraphify(cfg('cli-a'));
    const genA = currentGraphifyGeneration();
    expect(a).toBeDefined();
    expect(currentGraphifyKey()).toContain('cli-a');

    const b = configureGraphify(cfg('cli-b'));
    expect(b).not.toBe(a);
    expect(currentGraphifyGeneration()).toBeGreaterThan(genA);
    expect(currentGraphifyKey()).toContain('cli-b');

    // 旧闭包（携带 cli-a 配置）执行期取用：必须是当前权威实例
    const fromOldClosure = acquireGraphify(cfg('cli-a'));
    expect(fromOldClosure).toBe(b);
    expect(currentGraphifyKey()).toContain('cli-b');
    expect(currentGraphifyGeneration()).toBeGreaterThan(genA);
  });

  it('同一配置重复 configure 是幂等的（不重建、不推进代次）', () => {
    const a = configureGraphify(cfg('cli-a'));
    const gen = currentGraphifyGeneration();
    const again = configureGraphify(cfg('cli-a'));
    expect(again).toBe(a);
    expect(currentGraphifyGeneration()).toBe(gen);
  });
});

describe('dispose 代次隔离', () => {
  it('旧代次 dispose 不杀新实例', async () => {
    const a = configureGraphify(cfg('cli-a'));
    const genA = currentGraphifyGeneration();
    const b = configureGraphify(cfg('cli-b'));

    // 旧插件实例卸载：只带自己的代次
    disposeGraphify(genA);

    expect(hasSharedGraphify()).toBe(true);
    expect(acquireGraphify(cfg('cli-a'))).toBe(b);
    // 新实例仍然可用（disposed 之前不会返回 disposed）
    const status = await b.status('C:/tmp/cohub-graphify-nonexistent');
    expect(status.state).not.toBe('disposed');
    expect(a).not.toBe(b);
  });

  it('当前代次 dispose 真正释放', () => {
    configureGraphify(cfg('cli-a'));
    disposeGraphify(currentGraphifyGeneration());
    expect(hasSharedGraphify()).toBe(false);
  });
});

describe('enabled=false：释放并禁用，旧闭包不复活', () => {
  it('禁用后旧闭包 acquire 返回 undefined 而不是重建旧实例', () => {
    configureGraphify(cfg('cli-a'));
    configureGraphify(cfg('cli-a', false));
    expect(hasSharedGraphify()).toBe(false);
    expect(acquireGraphify(cfg('cli-a'))).toBeUndefined();
    expect(hasSharedGraphify()).toBe(false);
  });

  it('禁用后再启用 → 新实例可用', () => {
    configureGraphify(cfg('cli-a'));
    configureGraphify(cfg('cli-a', false));
    const revived = configureGraphify(cfg('cli-a'));
    expect(revived).toBeDefined();
    expect(acquireGraphify(cfg('cli-a'))).toBe(revived);
  });
});
