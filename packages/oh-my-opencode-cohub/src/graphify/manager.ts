/**
 * 进程级共享的 Graphify 管理器（OpenCode 侧）
 *
 * 同一 workspace 共享一份状态：single-flight 刷新合并、查询缓存、并发闸门都在
 * `GraphifyManager` 内部按真实 workspace 目录分区（见 core.ts 头注释）。
 * 本模块负责「一个宿主进程一个权威实例 + 权威代次」，解决两类生命周期事故：
 *
 *   1. **旧工具闭包不能回滚新配置**：工具闭包捕获的是「插件构造时的配置」，插件热重载
 *      / env 或 CLI 切换后会存在新旧两代闭包。旧闭包若按自己的配置重新 acquire，
 *      就会 dispose 掉新实例并复活旧实例（进程被打回旧配置）。因此这里区分：
 *        - `configureGraphify(config)`：**权威**设置，只在插件构造时调用，代次 +1；
 *        - `acquireGraphify(config)`：执行期取用，**永远返回当前权威实例**，不推进代次、
 *          不按请求参数重建。
 *   2. **旧实例 dispose 不能杀新实例**：`disposeGraphify(ownerGeneration)` 只在自己仍是
 *      当前代次时才释放；旧代次的 dispose 是无害的空操作。
 *
 * 卸载纪律：插件 `dispose` hook 调 `disposeGraphify(代次)`，kill 在途子进程并清空缓存，
 * 不挂 watch / 定时器 / LLM。
 */

import { GraphifyManager } from './core';
import { resolveGraphifyConfig, type GraphifyConfig } from './config';

interface SharedEntry {
  key: string;
  manager: GraphifyManager;
  generation: number;
}

let shared: SharedEntry | undefined;
/** 单调递增的代次：每次权威配置变化 +1（含禁用） */
let generation = 0;
/** 最新权威配置是否为 enabled=false（禁用后旧闭包不得重建实例） */
let authorityDisabled = false;

function keyOf(config: GraphifyConfig): string {
  return [config.cli, String(config.budget), String(config.maxOutputChars)].join('|');
}

function createManager(config: GraphifyConfig): GraphifyManager {
  return new GraphifyManager({
    cli: config.cli,
    maxOutputChars: config.maxOutputChars,
    // 低负载：AST worker 固定 1（core 内部再夹到 1–2）
    maxWorkers: 1,
    // 同机并发建图串行：多子代理同时查图时不把机器打满
    maxConcurrentBuilds: 1,
    // 查询默认不限并发（core 的 0 = 无界）；同 workspace 的自动首建仍由 single-flight 合并
    maxConcurrentQueries: 0,
  });
}

/**
 * 权威设置（插件构造时调用一次）。
 *
 * - enabled=false：代次 +1、释放并丢弃当前实例，标记禁用（旧闭包不会再重建）；
 * - 配置 key 变化：代次 +1、释放旧实例、创建新实例；
 * - 配置未变：复用当前实例（幂等）。
 */
export function configureGraphify(config: GraphifyConfig): GraphifyManager | undefined {
  if (!config.enabled) {
    authorityDisabled = true;
    generation += 1;
    if (shared) {
      try {
        shared.manager.dispose();
      } catch {
        /* 旧实例已在 dispose 中 */
      }
    }
    shared = undefined;
    return undefined;
  }
  const key = keyOf(config);
  if (shared && shared.key === key) {
    authorityDisabled = false;
    return shared.manager;
  }
  if (shared) {
    try {
      shared.manager.dispose();
    } catch {
      /* 旧实例已在 dispose 中 */
    }
  }
  authorityDisabled = false;
  const manager = createManager(config);
  shared = { key, manager, generation: ++generation };
  return manager;
}

/**
 * 执行期取用（工具闭包调用）。
 *
 * 永远是「当前权威实例」：忽略请求里携带的旧配置，绝不回滚；权威配置已禁用时返回
 * undefined，让调用方回「已禁用」而不是偷偷复活旧实例。
 */
export function acquireGraphify(config: GraphifyConfig): GraphifyManager | undefined {
  if (shared) return shared.manager;
  if (authorityDisabled) return undefined;
  return configureGraphify(config);
}

/** 当前权威代次（插件构造后记录，dispose 时回传） */
export function currentGraphifyGeneration(): number {
  return shared?.generation ?? generation;
}

/**
 * 释放共享管理器（插件 dispose 时调用；幂等）。
 *
 * 传入 `ownerGeneration` 时只有「仍是当前代次」才真正释放——旧插件实例的 dispose
 * 不得杀掉新实例。不传则强制释放（测试/诊断用）。
 */
export function disposeGraphify(ownerGeneration?: number): void {
  if (typeof ownerGeneration === 'number' && shared && shared.generation !== ownerGeneration) {
    return;
  }
  if (shared) {
    try {
      shared.manager.dispose();
    } catch {
      /* 幂等 */
    }
    shared = undefined;
  }
  authorityDisabled = false;
}

/** 测试/诊断：当前是否已有共享实例 */
export function hasSharedGraphify(): boolean {
  return shared !== undefined;
}

/** 测试/诊断：当前权威实例的配置 key（无实例返回 undefined） */
export function currentGraphifyKey(): string | undefined {
  return shared?.key;
}

/** 测试用：彻底重置模块级状态（代次、禁用标记、实例） */
export function resetSharedGraphifyForTest(): void {
  if (shared) {
    try {
      shared.manager.dispose();
    } catch {
      /* ignore */
    }
  }
  shared = undefined;
  authorityDisabled = false;
  generation = 0;
}

/** 从宿主 options 解析出的配置（供测试与接线共用） */
export function graphifyConfigFrom(options?: unknown): GraphifyConfig {
  return resolveGraphifyConfig(options);
}
