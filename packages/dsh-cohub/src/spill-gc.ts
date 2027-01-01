// dsh-cohub/src/spill-gc.ts
// 中间文件（spill / partial）自动清理：按 TTL + 总量上限回收 OS 临时目录下的 spill 文件。
//
// 背景：dsh-cohub 的溢出原文（结果预算裁剪 / 后台任务全文）走宿主 spillStore
// （@deepseek-ai/dsh-spill-local），文件落在 `<tmpdir>/dsh-spill-XXXXXX/session-<hash>/<file>`。
// 宿主自己的 cleanupPeriodDays 只在进程启动时扫一次，长期不重启会持续累积（实测 576MB / 3395 文件）。
// 本模块在插件侧提供周期清理：TTL 过期删除 + 总量超限按最旧淘汰，删空目录。
//
// 安全边界（误删是首要风险，命名/信任判定与宿主 @@deepseek-ai/dsh-spill-local 对齐）：
//   - 只扫 `roots`（缺省 os.tmpdir()）下**名称严格匹配宿主 mkdtemp 形状**
//     `^dsh-spill-[A-Za-z0-9]{6}$` 的目录（前缀匹配会把无关 fixture 当成 spill 根），
//     外加宿主 spillStore 显式暴露的根目录（`rootDirs`，经 isSafeRootDir 校验）；
//   - 每个根**只处理 `<root>/session-[0-9a-f]{12}/<直接子文件>`**（深度 ≤ 2，不递归子目录）：
//     其它目录 / 文件一律跳过；
//   - 根与 session 目录做宿主同款信任判定（isTrustedDirectory：当前用户所有且组/其他人不可写，
//     win32 放行）；拒绝符号链接 root，只用 lstat 判定、不跟随链接，链接本身也不删；
//   - 只删普通文件（regular file）；空目录只在真的为空时 rmdir；
//   - 容量淘汰有**新鲜度地板**（mtime 早于 now - minAgeMinutes 分钟才淘汰），避免删掉正在用的 spill；
//   - `rootDirs` 必须是非空绝对路径、不能是 `/`、不能是 homedir / cwd 的祖先；
//   - 目录不存在 / 权限错误 / 并发竞态（ENOENT、ENOTEMPTY）全部吞掉并告警，绝不抛；
//   - `enabled: false` 时完全不触碰文件系统。
import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, rmdir, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, parse, resolve, sep } from "node:path";

/** 一天的毫秒数（TTL 换算） */
export const MS_PER_DAY = 86_400_000;
/** 宿主 spill-local 默认根目录前缀：mkdtempSync(join(tmpdir(), "dsh-spill-")) */
export const SPILL_DIR_PREFIX = "dsh-spill-";
/** 宿主 mkdtemp 生成的默认根名称：前缀 + 6 位 [A-Za-z0-9]（与宿主 cleanup.ts 的 DEFAULT_ROOT_RE 一致） */
export const SPILL_ROOT_RE = /^dsh-spill-[A-Za-z0-9]{6}$/;
/** 宿主 session 目录名称：`session-` + sha256(sessionId) 前 12 位小写 hex */
export const SESSION_DIR_RE = /^session-[0-9a-f]{12}$/;
/** 容量淘汰的新鲜度地板（分钟）：只淘汰 mtime 早于 now - N 分钟的文件 */
export const DEFAULT_MIN_AGE_MINUTES = 60;
/** 定时器间隔上限（小时）：596h = 2_145_600_000ms < 2^31-1，避免 Node TimeoutOverflowWarning */
export const MAX_INTERVAL_HOURS = 596;

/** fileRetention 配置默认值（与 Config schema 的默认值保持一致） */
export const FILE_RETENTION_DEFAULTS = {
  enabled: true,
  retentionDays: 7,
  maxTotalBytes: 512 * 1024 * 1024,
  intervalHours: 6,
} as const;

/** Config.fileRetention 的形状（运行时允许缺省/脏值，统一按默认值兜底） */
export interface FileRetentionConfig {
  enabled?: boolean;
  retentionDays?: number;
  maxTotalBytes?: number;
  intervalHours?: number;
}

/** 一次清理的结果 */
export interface SweepSpillResult {
  /** 删除的文件数 */
  removedFiles: number;
  /** 释放的字节数（仅统计成功 unlink 的普通文件） */
  freedBytes: number;
  /** 清理后仍保留在 spill 目录里的普通文件字节数 */
  keptBytes: number;
  /** 删掉的空目录数（含空 spill root 本身） */
  removedDirs: number;
}

/** sweepSpillStorage 入参（全部可省略；测试可注入 roots / now / minAgeMinutes） */
export interface SweepSpillOptions {
  /** false = 直接返回全零，不触碰文件系统；缺省 true */
  enabled?: boolean;
  /** 扫描基目录，找出其下符合宿主命名的 `dsh-spill-XXXXXX` 目录；缺省 [os.tmpdir()] */
  roots?: string[];
  /** 额外的显式 spill 根目录（宿主 spillStore 暴露的 root），经 isSafeRootDir 校验后清理 */
  rootDirs?: string[];
  /** 保留天数：lastUsed（max(mtime, atime)）早于 now - retentionDays 天的文件删除；0 = 不按 TTL 删除；缺省 7 */
  retentionDays?: number;
  /** 总量上限（字节）：TTL 删除后若剩余总量超出，按 mtime 最旧逐个删除到 ≤ 上限；0 = 不设上限；缺省 512MB */
  maxTotalBytes?: number;
  /** 容量淘汰的新鲜度地板（分钟）：只有 mtime 早于 now - N 分钟的文件才可被容量淘汰；缺省 60 */
  minAgeMinutes?: number;
  /** 当前时间（毫秒，测试注入）；缺省 Date.now() */
  now?: number;
  /** 取消检查：返回 true 时尽快停止删除并返回已完成的部分（插件卸载 / 重载用） */
  shouldStop?: () => boolean;
  /** 告警输出（清理失败但已忽略的错误）；缺省静默 */
  warn?: (message: string) => void;
}

type Warn = (message: string) => void;

interface SpillFile {
  path: string;
  size: number;
  mtimeMs: number;
  atimeMs: number;
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** 非负有限数才采纳，否则回退默认值（0 是合法值，表示关闭该维度） */
function nonNegativeOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** 包一层告警回调：告警自身的异常不得影响清理（本模块承诺不 reject） */
function safeWarn(sink: Warn | undefined): Warn {
  if (typeof sink !== "function") return () => {};
  return (message: string) => {
    try {
      sink(message);
    } catch {
      /* 告警回调是观察者，它抛错不该中断清理 */
    }
  };
}

/** isTrustedDirectory 需要的最小 stat 形状（便于单测传假对象） */
export interface DirectoryTrustStats {
  isDirectory(): boolean;
  uid?: number;
  mode?: number;
}

/**
 * 宿主同款目录信任判定：必须是目录、归当前用户所有、且组 / 其他人不可写（mode & 0o022 === 0）。
 * POSIX 生效；win32（无 POSIX 权限位）直接放行。纯函数，便于单测。
 */
export function isTrustedDirectory(stats: DirectoryTrustStats): boolean {
  if (!stats.isDirectory()) return false;
  if (process.platform === "win32") return true; // Windows 无 POSIX 权限位
  const geteuid = process.geteuid;
  if (typeof geteuid !== "function") return true;
  const { uid, mode } = stats;
  if (typeof uid !== "number" || typeof mode !== "number") return false;
  return uid === geteuid() && (mode & 0o022) === 0;
}

/** candidate 是否等于 target，或为 target 的祖先目录（同一路径族） */
function isSameOrAncestor(candidate: string, target: string): boolean {
  const rel = candidate.endsWith(sep) ? candidate : candidate + sep;
  return candidate === target || target.startsWith(rel);
}

function safeCwd(): string | undefined {
  try {
    return process.cwd();
  } catch {
    return undefined; // cwd 已被删除时 process.cwd() 会抛
  }
}

/**
 * 显式 spill 根（spillStore.root）的安全校验：非空绝对路径字符串、不是文件系统根
 * （`/` 或盘符根）、不能是 os.homedir() 或 process.cwd() 的祖先（否则会波及工作区 / 家目录）。
 */
export function isSafeRootDir(dir: unknown): dir is string {
  if (typeof dir !== "string") return false;
  const trimmed = dir.trim();
  if (trimmed.length === 0) return false;
  if (!isAbsolute(trimmed)) return false;
  const resolved = resolve(trimmed);
  if (resolved === parse(resolved).root) return false; // "/" 或 "C:\"
  for (const guarded of [homedir(), safeCwd()]) {
    if (typeof guarded !== "string" || guarded.length === 0) continue;
    if (isSameOrAncestor(resolved, resolve(guarded))) return false;
  }
  return true;
}

/** 扫描 base 下名称严格匹配宿主 mkdtemp 形状的真实、可信目录（不跟随符号链接）；读不到返回空表、不抛 */
async function discoverSpillRoots(base: string, warn: Warn): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") warn(`[cohub file-retention] 无法扫描 ${base}: ${String(error)}`);
    return [];
  }
  const roots: string[] = [];
  for (const entry of entries) {
    if (!SPILL_ROOT_RE.test(entry.name)) continue; // 只认宿主 mkdtemp 生成的根名，前缀匹配会误伤同前缀目录
    const full = join(base, entry.name);
    let stats: Stats;
    try {
      stats = await lstat(full);
    } catch {
      continue; // 并发消失 / 无权限：跳过该条目
    }
    if (stats.isSymbolicLink()) continue; // 拒绝符号链接 root（不跟随）
    if (!isTrustedDirectory(stats)) {
      warn(`[cohub file-retention] 跳过不可信的 spill root ${full}（需为当前用户所有的真实目录，且组/其他人不可写）`);
      continue;
    }
    roots.push(full);
  }
  return roots;
}

/**
 * 收集一个 spill 根下的普通文件：只认 `<root>/session-[0-9a-f]{12}/<直接子文件>`（深度 ≤ 2）。
 * 其它目录 / 文件一律跳过，不做任意深度递归；session 目录同样做信任判定；符号链接不跟随、也不删。
 */
async function collectSpillFiles(
  root: string,
  out: SpillFile[],
  warn: Warn,
  shouldStop: () => boolean,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") warn(`[cohub file-retention] 无法读取目录 ${root}: ${String(error)}`);
    return;
  }
  for (const entry of entries) {
    if (shouldStop()) return;
    if (!SESSION_DIR_RE.test(entry.name)) continue; // 非宿主 session 目录：跳过（不递归）
    const dir = join(root, entry.name);
    let dirStats: Stats;
    try {
      dirStats = await lstat(dir);
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") warn(`[cohub file-retention] 无法检查 ${dir}: ${String(error)}`);
      continue;
    }
    if (dirStats.isSymbolicLink()) continue; // session 目录是符号链接：不跟随
    if (!isTrustedDirectory(dirStats)) {
      warn(`[cohub file-retention] 跳过不可信的 session 目录 ${dir}（需为当前用户所有的真实目录，且组/其他人不可写）`);
      continue;
    }
    let children: Dirent[];
    try {
      children = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") warn(`[cohub file-retention] 无法读取目录 ${dir}: ${String(error)}`);
      continue;
    }
    for (const child of children) {
      if (shouldStop()) return;
      const full = join(dir, child.name);
      let stats: Stats;
      try {
        stats = await lstat(full);
      } catch (error) {
        if (errnoCode(error) !== "ENOENT") warn(`[cohub file-retention] 无法检查 ${full}: ${String(error)}`);
        continue;
      }
      if (stats.isSymbolicLink()) continue; // 不跟随、不删除符号链接本身
      if (!stats.isFile()) continue; // 只回收普通文件（目录 / socket / fifo 等一律不碰）
      out.push({ path: full, size: stats.size, mtimeMs: stats.mtimeMs, atimeMs: stats.atimeMs });
    }
  }
}

/** 删除单个文件：区分「真的删掉」「已不存在（并发）」「删除失败（仍保留）」 */
async function removeFile(path: string, warn: Warn): Promise<"removed" | "missing" | "failed"> {
  try {
    await unlink(path);
    return "removed";
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") return "missing";
    warn(`[cohub file-retention] 删除失败，保留 ${path}: ${String(error)}`);
    return "failed";
  }
}

/** 尝试 rmdir；非空 / 已消失视为正常保留，其他错误告警 */
async function tryRmdir(dir: string, warn: Warn): Promise<boolean> {
  try {
    await rmdir(dir);
    return true;
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST") return false;
    warn(`[cohub file-retention] 无法删除空目录 ${dir}: ${String(error)}`);
    return false;
  }
}

/**
 * 删空目录：只回收**空**的 `session-[0-9a-f]{12}` 子目录；`pruneRoot` 为真时再回收空 spill root。
 * 不递归（任意深度的子目录保留，非空目录 rmdir 自身保证失败）。返回删除的目录数。
 */
async function pruneEmptyDirs(root: string, pruneRoot: boolean, warn: Warn): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") warn(`[cohub file-retention] 无法读取目录 ${root}: ${String(error)}`);
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!SESSION_DIR_RE.test(entry.name)) continue;
    const dir = join(root, entry.name);
    let stats: Stats;
    try {
      stats = await lstat(dir);
    } catch {
      continue;
    }
    if (stats.isSymbolicLink() || !isTrustedDirectory(stats)) continue;
    let remaining: string[];
    try {
      remaining = await readdir(dir);
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") warn(`[cohub file-retention] 无法读取目录 ${dir}: ${String(error)}`);
      continue;
    }
    if (remaining.length > 0) continue; // 非空（含子目录 / 符号链接 / 其它条目）保留
    if (await tryRmdir(dir, warn)) removed += 1;
  }
  if (pruneRoot) {
    let rest: string[];
    try {
      rest = await readdir(root);
    } catch {
      return removed; // 读不到根目录就不删它
    }
    if (rest.length === 0 && (await tryRmdir(root, warn))) removed += 1;
  }
  return removed;
}

/**
 * 扫描 spill 目录并回收中间文件（纯函数式：结果只由入参与文件系统当前状态决定，不依赖模块状态）。
 *
 * 规则（按顺序）：
 *   1. 收集符合宿主命名的 spill 根（+ 经校验的显式 rootDirs）下 `<root>/session-<12hex>/<直接子文件>` 的普通文件；
 *   2. TTL：lastUsed = max(mtime, atime) 早于 now - retentionDays*86400_000 的文件删除；
 *   3. 容量：若剩余总量 > maxTotalBytes，只淘汰已过新鲜度地板（mtime < now - minAgeMinutes）
 *      的文件，按 mtime 最旧逐个删除直到 ≤ 上限；仍超限则保留并 warn（不删新鲜文件）；
 *   4. 回收空的 session 子目录，以及（仅对发现式根）空的 spill root 本身。
 *
 * 任何文件系统失败都被吞掉（可选 warn），本函数**不会 reject**。
 */
export async function sweepSpillStorage(options: SweepSpillOptions = {}): Promise<SweepSpillResult> {
  const result: SweepSpillResult = { removedFiles: 0, freedBytes: 0, keptBytes: 0, removedDirs: 0 };
  if (options.enabled === false) return result; // 关闭：完全不碰文件系统

  const warn = safeWarn(options.warn);
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const retentionDays = nonNegativeOr(options.retentionDays, FILE_RETENTION_DEFAULTS.retentionDays);
  const maxTotalBytes = nonNegativeOr(options.maxTotalBytes, FILE_RETENTION_DEFAULTS.maxTotalBytes);
  const minAgeMinutes = nonNegativeOr(options.minAgeMinutes, DEFAULT_MIN_AGE_MINUTES);
  const shouldStop = typeof options.shouldStop === "function" ? options.shouldStop : () => false;
  // 未传 roots 用 os.tmpdir()；显式传空数组 = 不扫描任何基目录（只有 rootDirs 生效）
  const bases = Array.isArray(options.roots) ? options.roots : [tmpdir()];
  const explicitRootDirs = Array.isArray(options.rootDirs) ? options.rootDirs : [];

  // ① 发现 spill 根（去重；同路径以「不可整根回收」优先：显式 root 属于活着的 spillStore）
  const discovered = new Map<string, { path: string; pruneWhenEmpty: boolean }>();
  const addRoot = (candidate: string, pruneWhenEmpty: boolean) => {
    const key = resolve(candidate);
    const previous = discovered.get(key);
    discovered.set(key, { path: key, pruneWhenEmpty: (previous?.pruneWhenEmpty ?? true) && pruneWhenEmpty });
  };
  for (const base of bases) {
    if (typeof base !== "string" || base.length === 0) continue;
    if (shouldStop()) break;
    for (const root of await discoverSpillRoots(base, warn)) addRoot(root, true);
  }
  for (const dir of explicitRootDirs) {
    if (!isSafeRootDir(dir)) {
      warn(`[cohub file-retention] 忽略不安全的 spill root ${String(dir)}（需为非空绝对路径，且不是 / 或 homedir / cwd 的祖先）`);
      continue;
    }
    let stats: Stats;
    try {
      stats = await lstat(dir);
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") warn(`[cohub file-retention] 无法检查 spill root ${dir}: ${String(error)}`);
      continue; // 不存在 / 无权限：忽略（非文件系统 store 也走这里）
    }
    if (stats.isSymbolicLink()) {
      warn(`[cohub file-retention] 跳过符号链接 spill root ${dir}`);
      continue;
    }
    if (!isTrustedDirectory(stats)) {
      warn(`[cohub file-retention] 跳过不可信的 spill root ${dir}（需为当前用户所有的真实目录，且组/其他人不可写）`);
      continue;
    }
    addRoot(dir, false); // 活着的 spillStore 根：只清其下空 session 子目录，不整根 rmdir
  }
  if (discovered.size === 0) return result;
  const roots = [...discovered.values()];

  // ② 收集普通文件（每根深度 ≤ 2：root/session-<12hex>/<直接子文件>）
  const files: SpillFile[] = [];
  for (const root of roots) {
    if (shouldStop()) break;
    await collectSpillFiles(root.path, files, warn, shouldStop);
  }

  // ③ TTL：lastUsed = max(mtime, atime) 早于 cut-off 的删除（刚被读过的文件不会被当成过期）
  const cutoff = retentionDays > 0 ? now - retentionDays * MS_PER_DAY : undefined;
  const remaining: SpillFile[] = [];
  for (const file of files) {
    if (shouldStop()) {
      remaining.push(file); // 取消：不删，仍计入保留量
      continue;
    }
    const lastUsed = Math.max(file.mtimeMs, file.atimeMs);
    if (cutoff !== undefined && lastUsed < cutoff) {
      const outcome = await removeFile(file.path, warn);
      if (outcome === "removed") {
        result.removedFiles += 1;
        result.freedBytes += file.size;
        continue;
      }
      if (outcome === "missing") continue; // 已被并发删除：不计删除数，也不再计入保留量
      // failed：文件仍在磁盘上 → 计入 kept，并参与后面的容量统计
    }
    remaining.push(file);
  }
  result.keptBytes = remaining.reduce((sum, file) => sum + file.size, 0);

  // ④ 容量超限：只淘汰已过新鲜度地板（mtime < now - minAgeMinutes）的文件，
  //    按 mtime 最旧先删，直到 ≤ maxTotalBytes（同一 mtime 按路径稳定排序）。
  if (maxTotalBytes > 0 && result.keptBytes > maxTotalBytes) {
    const floorCutoff = now - minAgeMinutes * 60_000;
    const eligible = remaining
      .filter((file) => file.mtimeMs < floorCutoff)
      .sort((a, b) => a.mtimeMs - b.mtimeMs || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    for (const file of eligible) {
      if (result.keptBytes <= maxTotalBytes) break;
      if (shouldStop()) break;
      const outcome = await removeFile(file.path, warn);
      if (outcome === "removed") {
        result.removedFiles += 1;
        result.freedBytes += file.size;
        result.keptBytes -= file.size;
      } else if (outcome === "missing") {
        result.keptBytes -= file.size;
      }
      // failed：仍在磁盘上，保留计数不变
    }
    if (result.keptBytes > maxTotalBytes) {
      // 剩下的文件都还没过新鲜度地板（或删除失败）：保留并只 warn 一行，等下一轮到点再淘汰
      warn(
        `[cohub file-retention] 容量仍超限：保留 ${result.keptBytes} 字节 > 上限 ${maxTotalBytes} 字节`
        + `（其余文件未满 ${minAgeMinutes} 分钟新鲜度地板，本轮保留）`,
      );
    }
  }

  // ⑤ 删空目录（空 session 子目录 → 空 spill root）
  if (!shouldStop()) {
    for (const root of roots) {
      if (shouldStop()) break;
      result.removedDirs += await pruneEmptyDirs(root.path, root.pruneWhenEmpty, warn);
    }
  }

  return result;
}

/** 取宿主 spillStore 暴露的根目录（非 inject 通道；未挂载 / 无 root 返回 []），绝不抛 */
export function activeSpillRoots(ctx: any): string[] {
  try {
    const store = typeof ctx?.get === "function" ? ctx.get("spillStore") : ctx?.reflect?.get?.("spillStore", false);
    const root = store?.root;
    return typeof root === "string" && root.length > 0 ? [root] : [];
  } catch {
    return [];
  }
}

export interface SpillGcLogger {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
}

export interface StartSpillGcOptions {
  /** 读取当前 fileRetention 配置（每次运行现读）；缺省用默认值（启用 + 7 天 + 512MB + 6h） */
  getConfig?: () => FileRetentionConfig | undefined;
  logger?: SpillGcLogger;
  /** 扫描基目录（其下 dsh-spill-XXXXXX 目录）；缺省 [os.tmpdir()]，但受 requireActiveRoot 门禁约束 */
  roots?: string[] | (() => string[]);
  /** 额外显式 spill 根（宿主 spillStore.root）；缺省无 */
  rootDirs?: () => string[];
  /**
   * 没有显式 `roots` 且 `rootDirs()` 为空时，是否跳过本轮清理（缺省 true）。
   * 为 true 时**绝不 fallback 扫 os.tmpdir()**——否则宿主没挂 spillStore 的场景
   * （测试 stub ctx / 插件只挂了部分能力）会误删本机 /tmp 里的其它 spill 文件。
   */
  requireActiveRoot?: boolean;
  /** 当前时间（测试注入） */
  now?: () => number;
  /** 容量淘汰的新鲜度地板（分钟）；缺省 60 */
  minAgeMinutes?: number;
}

export interface SpillGcHandle {
  /** 本次挂载是否实际启用（enabled=false 时为 false，且不注册定时器） */
  readonly enabled: boolean;
  /** 首次清理完成（未启用时立即 resolve） */
  readonly ready: Promise<void>;
  /** 卸载：停掉定时器 + 取消在飞清理 + 等它结束（幂等，可 await） */
  dispose(): Promise<void>;
}

/** 规范化配置：缺省 / 脏值回退默认值；enabled 仅严格 false 关闭 */
function normalizeRetention(input: unknown): {
  enabled: boolean;
  retentionDays: number;
  maxTotalBytes: number;
  intervalHours: number;
} {
  const src = (typeof input === "object" && input !== null ? input : {}) as FileRetentionConfig;
  return {
    enabled: src.enabled !== false,
    retentionDays: nonNegativeOr(src.retentionDays, FILE_RETENTION_DEFAULTS.retentionDays),
    maxTotalBytes: nonNegativeOr(src.maxTotalBytes, FILE_RETENTION_DEFAULTS.maxTotalBytes),
    intervalHours: nonNegativeOr(src.intervalHours, FILE_RETENTION_DEFAULTS.intervalHours),
  };
}

/**
 * 进程级清理串行锁：插件重载时新旧句柄的清理器不会叠加并发（旧句柄的 dispose 会先取消
 * 在飞清理，新句柄的这一轮排在它之后），避免两个清理器同时 unlink 同一批文件。
 */
let sweepQueue: Promise<unknown> = Promise.resolve();
function withSweepLock<T>(task: () => Promise<T>): Promise<T> {
  const run = sweepQueue.then(task, task);
  sweepQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * 挂载清理调度：启动时立即跑一次 + 每 intervalHours 小时一次（timer.unref 不阻止进程退出）。
 * 返回的 dispose() 清掉定时器并等待在飞清理结束；enabled=false 时完全不跑、不建定时器。
 * 没有活跃 spill root 时（宿主 spillStore 未挂载）跳过本轮并 warn 一次，**不 fallback 扫 os.tmpdir()**。
 * 单次运行不重叠（上一轮未结束时跳过本轮）；任何异常都被 catch，只告警不抛。
 */
export function startSpillGc(options: StartSpillGcOptions = {}): SpillGcHandle {
  const read = typeof options.getConfig === "function" ? options.getConfig : () => undefined;
  const initial = normalizeRetention(read());
  const logger = options.logger;
  if (!initial.enabled) {
    return { enabled: false, ready: Promise.resolve(), dispose: () => Promise.resolve() };
  }

  let disposed = false;
  let inFlight: Promise<void> | undefined;
  let warnedNoRoot = false;
  const shouldStop = () => disposed;
  const requireActiveRoot = options.requireActiveRoot !== false;

  const runOnce = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (inFlight) return inFlight; // 上一轮未结束 → 跳过本轮，避免重叠竞争
    const current = normalizeRetention(read()); // 每轮现读配置：运行期关掉后下一轮不再运行
    if (!current.enabled) return Promise.resolve();
    const startedAt = Date.now();
    let extraRoots: string[] = [];
    try {
      extraRoots = typeof options.rootDirs === "function" ? options.rootDirs() : [];
    } catch {
      extraRoots = [];
    }
    if (!Array.isArray(extraRoots)) extraRoots = [];
    const rootsOption = typeof options.roots === "function" ? options.roots() : options.roots;
    if (rootsOption === undefined && extraRoots.length === 0 && requireActiveRoot) {
      // 没有显式 roots、也没有宿主 spillStore 的活跃 root：跳过本轮并只 warn 一次，
      // 绝不 fallback 扫 os.tmpdir()（否则 stub ctx 的 apply() 会真删本机 /tmp 里的 spill 文件）。
      if (!warnedNoRoot) {
        warnedNoRoot = true;
        logger?.warn?.(
          "[cohub file-retention] 未发现活跃 spill root（spillStore 未挂载或缺 root），跳过清理；不会扫描 os.tmpdir()",
        );
      }
      return Promise.resolve();
    }
    const task = withSweepLock(() => sweepSpillStorage({
      enabled: true,
      roots: rootsOption,
      rootDirs: extraRoots,
      retentionDays: current.retentionDays,
      maxTotalBytes: current.maxTotalBytes,
      minAgeMinutes: options.minAgeMinutes,
      now: typeof options.now === "function" ? options.now() : undefined,
      shouldStop,
      warn: (message) => logger?.warn?.(message),
    }))
      .then((result) => {
        // 成功即记一条 info：删除数 / 释放字节 / 保留字节 / 目录数 / 耗时（排障与验收都以它为准）
        const elapsed = Date.now() - startedAt;
        logger?.info?.(
          `[cohub file-retention] 清理完成：删除 ${result.removedFiles} 个文件，释放 ${result.freedBytes} 字节，`
          + `保留 ${result.keptBytes} 字节，清理空目录 ${result.removedDirs} 个，耗时 ${elapsed}ms`,
        );
      })
      .catch((error: unknown) => {
        logger?.warn?.(`[cohub file-retention] 清理异常（已忽略）：${String(error)}`);
      })
      .finally(() => {
        if (inFlight === task) inFlight = undefined;
      });
    inFlight = task;
    return task;
  };

  const ready = runOnce();
  let timer: ReturnType<typeof setInterval> | undefined;
  if (initial.intervalHours > 0) {
    // 定时器延迟超过 2^31-1 ms 会被 Node 溢出成 1ms（TimeoutOverflowWarning 并疯狂重跑），
    // 因此钳到 596 小时（2_145_600_000ms）。
    const intervalMs = Math.min(initial.intervalHours, MAX_INTERVAL_HOURS) * 3_600_000;
    timer = setInterval(() => {
      if (!disposed) void runOnce();
    }, intervalMs);
    // 定时器不阻止宿主进程退出（与 delegate / review-collector 等处的约定一致）
    if (typeof (timer as { unref?: () => void })?.unref === "function") (timer as { unref: () => void }).unref();
  }
  return {
    enabled: true,
    ready,
    async dispose() {
      disposed = true; // 先置取消标志：在飞的删除循环会在下个检查点 break
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      const pending = inFlight;
      if (pending !== undefined) {
        try {
          await pending; // 等这一轮真正结束，插件重载不会出现两套清理器叠加
        } catch {
          /* sweep 自身已吞掉所有错误，这里只兜底 */
        }
      }
    },
  };
}
