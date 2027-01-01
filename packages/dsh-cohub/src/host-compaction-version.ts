// src/host-compaction-version.ts —— 宿主 dsh-compaction-basic 版本探测（只服务于阈值兜底公式分支）
//
// 为什么单列一个模块：src/compact-confirmation.ts 与 src/compact-confirm-provider.ts 有契约测试
// 要求「零外部 import/require、零包路径检查」——那是针对**可选第三方插件**（billion-context）
// 的探测口径：按 Cordis 服务键与 globalThis 键探测，绝不靠检查安装路径猜。宿主自己的压缩策略包
// （@deepseek-ai/dsh-compaction-basic）是宿主发布物，不是可选第三方插件，且只在「已解析 spec
// 拿不到 thresholdTokens、需要按宿主源码公式重算」时用于区分新旧公式；把版本探测收进本模块，
// 状态机只问「当前宿主是哪个公式分支」，两套探测口径互不混淆。
//
// 边界：只读包清单里的 name/version，不 import 宿主代码、不执行宿主逻辑；
// 任何失败都退化为 null（调用方按 0.4.0 新公式兜底），绝不拖垮插件挂载。

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** 宿主压缩策略包名（版本探针目标）。 */
export const HOST_COMPACTION_PACKAGE = "@deepseek-ai/dsh-compaction-basic";

const hostRequire = createRequire(import.meta.url);

/** 读包清单里的 version（仅当 name 匹配宿主包，避免向上找时认错包）。 */
function readPackageVersionAt(file: string): string | null {
  if (!existsSync(file)) return null;
  try {
    const pkg = JSON.parse(readFileSync(file, "utf8")) as { name?: string; version?: string };
    if (pkg?.name !== HOST_COMPACTION_PACKAGE) return null;
    return typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : null;
  } catch {
    return null;
  }
}

/**
 * 从一个目录向上（含自己）逐级找 node_modules/<宿主包>/package.json，最多 8 层。
 * 为什么按「目录 + node_modules」而不是裸向上找 package.json：宿主包常常与调用方不在同一棵树
 * （本机实测：插件在 /root/.dsh/profiles/web/node_modules/dsh-cohub，宿主包在
 * /opt/dsh/node_modules/@deepseek-ai/dsh-compaction-basic），只有沿着入口逐级检查各层的
 * node_modules 才能命中；8 层覆盖 /opt/dsh/node_modules/@deepseek-ai/dsh/lib → /opt/dsh。
 */
function probeUpwardFromDir(startDir: string): string | null {
  let dir = startDir;
  for (let i = 0; i < 8; i++) {
    const version = readPackageVersionAt(join(dir, "node_modules", HOST_COMPACTION_PACKAGE, "package.json"));
    if (version) return version;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * 从一组候选入口路径探测宿主版本（导出以便测试注入；生产传 process.argv）。
 * 只处理看起来像路径的字符串：node 选项（以 - 开头）与空值一律跳过；单个入口失败不影响其余。
 */
export function probeHostCompactionVersionFromEntries(entries: readonly string[]): string | null {
  for (const entry of entries) {
    if (typeof entry !== "string" || entry.length === 0 || entry.startsWith("-")) continue;
    try {
      const version = probeUpwardFromDir(dirname(entry));
      if (version) return version;
    } catch {
      // 该入口不可用：继续下一个
    }
  }
  return null;
}

/**
 * 尽力探测宿主 dsh-compaction-basic 的版本；读不到返回 null（调用方按 0.4 新公式兜底）。
 * 四条路径按可信度递减，全程不抛错、不写死版本号：
 *   ① 直接 require 包清单（0.4.0-rc.2 的 exports 含 "./package.json"）；
 *   ② 解析入口文件后逐级向上找宿主包自己的包清单；
 *   ③ 按 require.resolve.paths 扫各层 node_modules 目录；
 *   ④ 从宿主主程序入口（process.argv）逐级向上找 —— ①–③ 全部以**插件自身位置**为基准，
 *      插件与宿主不在同一棵树时永远读不到，只有这一条能命中宿主安装目录。
 */
export function probeHostCompactionVersion(): string | null {
  try {
    const pkg = hostRequire(HOST_COMPACTION_PACKAGE + "/package.json") as
      | { name?: string; version?: string }
      | undefined;
    if (pkg?.name === HOST_COMPACTION_PACKAGE && typeof pkg.version === "string" && pkg.version.length > 0) {
      return pkg.version;
    }
  } catch {
    // 包未安装 / 未导出包清单：继续向下探测
  }
  try {
    let dir = dirname(hostRequire.resolve(HOST_COMPACTION_PACKAGE));
    for (let i = 0; i < 6; i++) {
      const version = readPackageVersionAt(join(dir, "package.json"));
      if (version) return version;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // 入口不可解析：继续按 node_modules 路径扫
  }
  try {
    for (const base of hostRequire.resolve.paths(HOST_COMPACTION_PACKAGE) ?? []) {
      const version = readPackageVersionAt(join(base, HOST_COMPACTION_PACKAGE, "package.json"));
      if (version) return version;
    }
  } catch {
    // 路径枚举失败：视为读不到
  }
  try {
    const version = probeHostCompactionVersionFromEntries(process.argv);
    if (version) return version;
  } catch {
    // argv 不可用：视为读不到
  }
  return null;
}
