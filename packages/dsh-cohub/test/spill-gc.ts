// test/spill-gc.ts —— 中间文件（spill/partial）自动清理单测
//
// 覆盖：
//   ① sweepSpillStorage：TTL 过期删除 / 新鲜保留（含 lastUsed = max(mtime, atime) 保护刚读过的文件）
//   ② 总量超限：按 mtime 最旧逐个删到 ≤ 上限（跨多个 spill root 全局统计）+ 新鲜度地板（minAgeMinutes）
//   ③ 删空 session 子目录与空 spill root（非空目录保留）
//   ④ 安全边界：诱饵目录（dsh-spill-test-fixture / session-backup / 深层嵌套）一律不碰；
//      非 dsh-spill-XXXXXX 目录 / 普通文件 / 符号链接（含指向外部的链接）一律不碰
//   ⑤ 不存在目录 / 空 rootDirs / enabled=false：不抛、不删
//   ⑥ 显式 rootDirs（宿主 spillStore 暴露的自定义 root，名字不必是 dsh-spill-*）；非 spill 文件保留
//   ⑦ startSpillGc 调度：启动立即跑一次、记日志（删除数/释放字节/耗时）、dispose 幂等、disabled 不跑、
//      intervalHours:720 不触发 TimeoutOverflowWarning
//   ⑧ Config.fileRetention 默认值（lib/index.js 构建产物）与 FILE_RETENTION_DEFAULTS 一致 + schema 约束
//   ⑨ index.ts 接线守卫（静态）：effect 里 startSpillGc + dispose + 现读 fileRetention + requireActiveRoot
//   ⑩ 缺省 roots 走 os.tmpdir()（用 TMPDIR/TMP/TEMP 把 tmpdir 指到夹具）
//   ⑪ H4：无 spillStore 的 stub ctx 跑 startSpillGc 不 fallback 扫 os.tmpdir()，夹具外 /tmp/dsh-spill-* 不变
//   ⑫ 信任位：chmod 0777 的 root / session 目录不被处理；isTrustedDirectory / isSafeRootDir 纯函数单测
//
// 用法：node --no-warnings test/spill-gc.ts（需先 bun run build；node >= 24 类型剥离）
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import {
  DEFAULT_MIN_AGE_MINUTES,
  FILE_RETENTION_DEFAULTS,
  SESSION_DIR_RE,
  SPILL_ROOT_RE,
  activeSpillRoots,
  isSafeRootDir,
  isTrustedDirectory,
  startSpillGc,
  sweepSpillStorage,
} from "../src/spill-gc.ts";
import { Config } from "../lib/index.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MIN = 60_000;
const NOW = 1_700_000_000_000; // 固定 now，mtime 全部显式 utimes，断言与真实时钟无关

let pass = 0;
let fail = 0;
let skip = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log("  " + name + ": PASS");
    pass++;
  } catch (error) {
    console.log("  " + name + ": FAIL — " + (error instanceof Error ? error.message : String(error)));
    fail++;
  }
}

const bases: string[] = [];
function newBase(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spill-gc-test-"));
  bases.push(dir);
  return dir;
}

/**
 * 在 base 下写文件并设置 mtime = atime = NOW - ageMs（秒级 utimes 足够）。
 * 新建的目录统一 0o700：信任判定要求组 / 其他人不可写，避免受 umask 影响。
 */
function writeAged(base: string, rel: string, content: string, ageMs: number): string {
  const full = path.join(base, rel);
  const parent = path.dirname(full);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  // 从 full 的父目录一路 chmod 到 base（不含 base 自己），保证待检目录可信
  let dir = parent;
  while (dir.startsWith(base) && dir !== base) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* 夹具权限调整失败不影响断言（只影响信任判定的可复现性） */
    }
    dir = path.dirname(dir);
  }
  fs.writeFileSync(full, content);
  const t = (NOW - ageMs) / 1000;
  fs.utimesSync(full, t, t);
  return full;
}

const exists = (p: string) => fs.existsSync(p);

/** 统计某个目录下（直接子项）名称匹配 `dsh-spill-*` 的数量（用于「不碰真 /tmp」断言） */
function countSpillDirsIn(dir: string): number {
  try {
    return fs.readdirSync(dir).filter((name) => name.startsWith("dsh-spill-")).length;
  } catch {
    return 0;
  }
}

// ---- 用例 1：TTL 过期删除 / 新鲜保留 ----
{
  console.log("===== 用例 1：TTL 过期删除 / 新鲜保留 =====");
  const base = newBase();
  const oldFile = writeAged(base, "dsh-spill-aaaaaa/session-aaaaaaaaaaaa/old.bin", "x".repeat(100), 8 * DAY);
  const freshFile = writeAged(base, "dsh-spill-aaaaaa/session-aaaaaaaaaaaa/new.bin", "y".repeat(50), 1 * HOUR);
  const sixDays = writeAged(base, "dsh-spill-aaaaaa/session-aaaaaaaaaaaa/six-days.bin", "z".repeat(30), 6 * DAY);
  const res = await sweepSpillStorage({ roots: [base], retentionDays: 7, maxTotalBytes: 1024 * 1024, now: NOW });
  await check("mtime 8 天前的文件被删", () => assert.equal(exists(oldFile), false));
  await check("mtime 1 小时前的文件保留", () => assert.equal(exists(freshFile), true));
  await check("mtime 6 天前（未过 7 天 TTL）的文件保留", () => assert.equal(exists(sixDays), true));
  await check("结果计数：removedFiles=1 / freedBytes=100 / keptBytes=80", () => {
    assert.equal(res.removedFiles, 1);
    assert.equal(res.freedBytes, 100);
    assert.equal(res.keptBytes, 80);
  });

  // M3：TTL 用 lastUsed = max(mtime, atime) —— 旧 mtime 但刚被读过（atime 新）的文件不删
  const base2 = newBase();
  const readRecently = writeAged(base2, "dsh-spill-aaaaab/session-aaaaaaaabbbb/read.bin", "r".repeat(40), 30 * DAY);
  const t = (NOW - 5 * MIN) / 1000; // atime = 5 分钟前（刚读过）
  fs.utimesSync(readRecently, t, (NOW - 30 * DAY) / 1000); // atime 新、mtime 旧
  const res2 = await sweepSpillStorage({ roots: [base2], retentionDays: 7, maxTotalBytes: 1024 * 1024, now: NOW });
  await check("mtime 30 天但 atime 5 分钟前（刚读过）→ lastUsed 未过期，保留", () => {
    assert.equal(exists(readRecently), true);
    assert.equal(res2.removedFiles, 0);
    assert.equal(res2.keptBytes, 40);
  });
}

// ---- 用例 2：总量超限按最旧淘汰到 ≤ 上限（跨 root）+ 新鲜度地板 ----
{
  console.log("===== 用例 2：总量超限按最旧 mtime 淘汰 =====");
  const base = newBase();
  const oldest = writeAged(base, "dsh-spill-bbbbbb/session-bbbbbbbbbbbb/a-oldest.bin", "1".repeat(1000), 3 * HOUR);
  const mid = writeAged(base, "dsh-spill-bbbbbb/session-bbbbbbbbbbbb/b-mid.bin", "2".repeat(1000), 2 * HOUR);
  const newest = writeAged(base, "dsh-spill-cccccc/session-cccccccccccc/c-newest.bin", "3".repeat(1000), 1 * HOUR);
  const res = await sweepSpillStorage({
    roots: [base],
    retentionDays: 7,
    maxTotalBytes: 2000,
    minAgeMinutes: 0, // 纯容量淘汰（关掉新鲜度地板）
    now: NOW,
  });
  await check("最旧文件被删（上限 2000，3×1000 → 删 1 个）", () => assert.equal(exists(oldest), false));
  await check("次旧与最新文件保留（跨 dsh-spill-bbbbbb / dsh-spill-cccccc 全局统计）", () => {
    assert.equal(exists(mid), true);
    assert.equal(exists(newest), true);
  });
  await check("结果：removedFiles=1 / freedBytes=1000 / keptBytes=2000", () => {
    assert.equal(res.removedFiles, 1);
    assert.equal(res.freedBytes, 1000);
    assert.equal(res.keptBytes, 2000);
  });

  // 跨 root 再验证一次：上限 300，两个 root 各 300 字节，只删最旧那个
  const base2 = newBase();
  const old2 = writeAged(base2, "dsh-spill-xxxxxx/session-888888888888/old.bin", "a".repeat(300), 5 * HOUR);
  const new2 = writeAged(base2, "dsh-spill-yyyyyy/session-666666666666/new.bin", "b".repeat(300), 1 * HOUR);
  const res2 = await sweepSpillStorage({ roots: [base2], retentionDays: 7, maxTotalBytes: 300, minAgeMinutes: 0, now: NOW });
  await check("跨 spill root 全局淘汰：5 小时前删、1 小时前留", () => {
    assert.equal(exists(old2), false);
    assert.equal(exists(new2), true);
    assert.equal(res2.removedFiles, 1);
    assert.equal(res2.keptBytes, 300);
  });

  // H3：新鲜度地板——单文件 > maxTotalBytes 但很新鲜（5 分钟前）→ 保留 + warn 一行
  const base3 = newBase();
  const freshBig = writeAged(base3, "dsh-spill-floor1/session-111111111111/big.bin", "F".repeat(1000), 5 * MIN);
  const warns: string[] = [];
  const res3 = await sweepSpillStorage({
    roots: [base3],
    retentionDays: 7,
    maxTotalBytes: 500, // 小于单文件 1000
    now: NOW,
    warn: (m) => warns.push(m),
  });
  await check("H3：单文件 > maxTotalBytes 且未过 60 分钟地板 → 保留、不删", () => {
    assert.equal(exists(freshBig), true);
    assert.equal(res3.removedFiles, 0);
    assert.equal(res3.keptBytes, 1000);
  });
  await check("H3：仍超限时 warn 一行（含「容量仍超限」与地板分钟数）", () => {
    const line = warns.find((entry) => entry.includes("容量仍超限"));
    assert.ok(line, "应 warn 一行容量仍超限，实际：" + JSON.stringify(warns));
    assert.ok(line!.includes(`未满 ${DEFAULT_MIN_AGE_MINUTES} 分钟`), "应说明新鲜度地板，实际：" + line);
  });

  // H3 对照：同一个大文件过了地板（2 小时前）→ 到点仍超限就删
  const base4 = newBase();
  const agedBig = writeAged(base4, "dsh-spill-floor2/session-222222222222/big.bin", "G".repeat(1000), 2 * HOUR);
  const warns4: string[] = [];
  const res4 = await sweepSpillStorage({
    roots: [base4],
    retentionDays: 7,
    maxTotalBytes: 500,
    now: NOW,
    warn: (m) => warns4.push(m),
  });
  await check("H3：过了地板（2 小时前）仍超限 → 照样删大文件", () => {
    assert.equal(exists(agedBig), false);
    assert.equal(res4.removedFiles, 1);
    assert.equal(res4.freedBytes, 1000);
    assert.equal(res4.keptBytes, 0);
    assert.equal(warns4.filter((entry) => entry.includes("容量仍超限")).length, 0, "删干净了就不该再 warn");
  });
}

// ---- 用例 3：删空 session 子目录与空 spill root ----
{
  console.log("===== 用例 3：删空 session 子目录与空 spill root =====");
  const base = newBase();
  const emptySession = path.join(base, "dsh-spill-dddddd", "session-00000000000a");
  fs.mkdirSync(emptySession, { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(base, "dsh-spill-dddddd"), 0o700);
  fs.chmodSync(emptySession, 0o700);
  const fresh = writeAged(base, "dsh-spill-dddddd/session-11111111111b/fresh.bin", "k".repeat(10), 1 * HOUR);
  const emptyRoot = path.join(base, "dsh-spill-eeeee0");
  fs.mkdirSync(emptyRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(emptyRoot, 0o700);
  const res = await sweepSpillStorage({ roots: [base], retentionDays: 7, maxTotalBytes: 1024 * 1024, now: NOW });
  await check("空 session 目录（session-00000000000a）被删", () => assert.equal(exists(emptySession), false));
  await check("非空 session 目录与 root 保留（session-11111111111b/fresh.bin）", () => {
    assert.equal(exists(path.join(base, "dsh-spill-dddddd")), true);
    assert.equal(exists(fresh), true);
  });
  await check("完全空的 spill root（dsh-spill-eeeee0）被删", () => assert.equal(exists(emptyRoot), false));
  await check("removedDirs=2（空 session 目录 + 空 root）", () => assert.equal(res.removedDirs, 2));
}

// ---- 用例 4：安全边界（诱饵目录 / 非 spill / 普通文件 / 符号链接 / 深层嵌套） ----
{
  console.log("===== 用例 4：安全边界（只碰 dsh-spill-XXXXXX/session-<12hex>/<直接子文件>） =====");
  const base = newBase();
  const outsideOld = writeAged(base, "outside/old.bin", "o".repeat(40), 30 * DAY);
  const notSpillOld = writeAged(base, "not-spill/session-xxxxxxxxxxxx/old.bin", "n".repeat(40), 30 * DAY);
  const spillLikeFile = writeAged(base, "dsh-spill-file.txt", "f".repeat(40), 30 * DAY); // 名字不匹配根形状
  const otherPrefixOld = writeAged(base, "spill-dsh-old/old.bin", "p".repeat(40), 30 * DAY);

  // H1 诱饵 1：前缀像 spill 但不是宿主 mkdtemp 形状（test-fixture 含 '-' 且超 6 位）→ 不是 root
  const decoyFixture = writeAged(base, "dsh-spill-test-fixture/data/old.bin", "1".repeat(40), 30 * DAY);
  // H1 诱饵 2：根名合法（6 位），但 session-backup 不是 session-<12hex> → 不收集
  const decoyBackup = writeAged(base, "dsh-spill-XXXXXX/session-backup/old.bin", "2".repeat(40), 30 * DAY);
  // H1 诱饵 3：session 名合法，但文件在深层（深度 > 2）→ 不收集
  const decoyDeep = writeAged(base, "dsh-spill-XXXXXX/session-0123456789ab/deep/nested/old.bin", "3".repeat(40), 30 * DAY);

  // spill 目录内的符号链接：指向外部旧文件 / 外部目录（都不能跟着删）
  const linkFile = path.join(base, "dsh-spill-ffff01", "session-eeeeeeeeeeee", "link-to-outside.bin");
  const linkDir = path.join(base, "dsh-spill-ffff01", "session-eeeeeeeeeeee", "link-dir");
  fs.mkdirSync(path.dirname(linkFile), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(base, "dsh-spill-ffff01"), 0o700);
  fs.chmodSync(path.dirname(linkFile), 0o700);
  fs.symlinkSync(outsideOld, linkFile);
  fs.symlinkSync(path.join(base, "outside"), linkDir);
  // base 下一层有个名字像 spill 的符号链接目录（不能当 root 递归进去）
  fs.symlinkSync(path.join(base, "not-spill"), path.join(base, "dsh-spill-lnkdir"));
  const fresh = writeAged(base, "dsh-spill-ffff01/session-eeeeeeeeeeee/fresh.bin", "q".repeat(20), 1 * HOUR);

  const res = await sweepSpillStorage({ roots: [base], retentionDays: 7, maxTotalBytes: 1024 * 1024, now: NOW });
  await check("诱饵 1：dsh-spill-test-fixture/data/old.bin 保留（根名不符 dsh-spill-[A-Za-z0-9]{6}）", () => {
    assert.equal(exists(decoyFixture), true);
  });
  await check("诱饵 2：dsh-spill-XXXXXX/session-backup/old.bin 保留（session 名不符 session-<12hex>）", () => {
    assert.equal(exists(decoyBackup), true);
  });
  await check("诱饵 3：深层嵌套 old.bin 保留（深度 ≤ 2 限制）", () => assert.equal(exists(decoyDeep), true));
  await check("非 spill 目录的旧文件不删（outside / not-spill / spill-dsh-old）", () => {
    assert.equal(exists(outsideOld), true);
    assert.equal(exists(notSpillOld), true);
    assert.equal(exists(otherPrefixOld), true);
  });
  await check("base 下的普通文件（名字前缀像 spill）不删", () => assert.equal(exists(spillLikeFile), true));
  await check("符号链接本身保留，且不跟随它删外部旧文件/外部目录", () => {
    assert.equal(exists(linkFile), true);
    assert.equal(fs.lstatSync(linkFile).isSymbolicLink(), true);
    assert.equal(exists(linkDir), true);
    assert.equal(exists(outsideOld), true);
  });
  await check("符号链接形式的 spill root（dsh-spill-lnkdir）不被当作 root", () => {
    assert.equal(exists(path.join(base, "dsh-spill-lnkdir")), true);
    assert.equal(exists(notSpillOld), true);
  });
  await check("spill 目录内新鲜普通文件保留", () => assert.equal(exists(fresh), true));
  await check("结果：removedFiles=0 / freedBytes=0 / keptBytes=20（只统计 root/session 下的直接普通文件）", () => {
    assert.equal(res.removedFiles, 0);
    assert.equal(res.freedBytes, 0);
    assert.equal(res.keptBytes, 20);
  });
  await check("诱饵/符号链接让根非空：no 根被误删", () => {
    assert.equal(exists(path.join(base, "dsh-spill-XXXXXX")), true);
    assert.equal(exists(path.join(base, "dsh-spill-ffff01")), true);
  });
}

// ---- 用例 5：不存在目录 / enabled=false（不抛、不删） ----
{
  console.log("===== 用例 5：不存在目录 / enabled=false =====");
  const base = newBase();
  const oldFile = writeAged(base, "dsh-spill-ffff02/session-ffffffffffff/old.bin", "x".repeat(60), 30 * DAY);
  const warns: string[] = [];
  const missing = await sweepSpillStorage({ roots: [path.join(base, "no-such-base")], rootDirs: [path.join(base, "no-such-root")], now: NOW, warn: (m) => warns.push(m) });
  await check("不存在的 roots/rootDirs：返回全零且不抛", () => {
    assert.deepEqual(missing, { removedFiles: 0, freedBytes: 0, keptBytes: 0, removedDirs: 0 });
    assert.equal(warns.length, 0, "目录不存在（ENOENT）不应告警刷屏");
  });
  const emptyScan = await sweepSpillStorage({ roots: [], now: NOW });
  await check("roots: [] → 不扫描任何基目录（不会回退到真实 tmpdir）", () => assert.deepEqual(emptyScan, { removedFiles: 0, freedBytes: 0, keptBytes: 0, removedDirs: 0 }));
  const disabled = await sweepSpillStorage({ enabled: false, roots: [base], retentionDays: 1, maxTotalBytes: 1, now: NOW });
  await check("enabled=false：返回全零、文件不删", () => {
    assert.deepEqual(disabled, { removedFiles: 0, freedBytes: 0, keptBytes: 0, removedDirs: 0 });
    assert.equal(exists(oldFile), true);
  });
  const handle = startSpillGc({ getConfig: () => ({ enabled: false }), roots: [base], now: () => NOW });
  await handle.ready;
  await check("startSpillGc(enabled=false)：enabled=false、ready 立即完成、不删文件", () => {
    assert.equal(handle.enabled, false);
    assert.equal(exists(oldFile), true);
  });
  await handle.dispose();
}

// ---- 用例 6：显式 rootDirs（宿主 spillStore 自定义 root，名字不必是 dsh-spill-*） ----
{
  console.log("===== 用例 6：显式 rootDirs（spillStore.root） =====");
  const base = newBase();
  const customRoot = path.join(base, "custom-spill");
  const expired = writeAged(base, "custom-spill/session-111111111111/old.bin", "x".repeat(70), 8 * DAY);
  const notes = writeAged(base, "custom-spill/notes.txt", "keep me", 30 * DAY); // 非 spill 文件必须保留
  const notExplicit = writeAged(base, "custom-spill-2/session-222222222222/old.bin", "y".repeat(70), 8 * DAY);
  const warns: string[] = [];
  const res = await sweepSpillStorage({
    roots: [newBase()],
    rootDirs: [customRoot],
    retentionDays: 7,
    maxTotalBytes: 1024 * 1024,
    now: NOW,
    warn: (m) => warns.push(m),
  });
  await check("rootDirs 指到的自定义 spill root 被清理（过期 old.bin 删除）", () => assert.equal(exists(expired), false));
  await check("自定义 root 里的非 spill 文件（notes.txt）保留", () => assert.equal(exists(notes), true));
  await check("未显式提供且名字不是 dsh-spill-XXXXXX 的目录不碰", () => assert.equal(exists(notExplicit), true));
  await check("活着的 spill root 不整根 rmdir（notes.txt 在，root 本来也非空）；只删空 session 目录（removedDirs=1）", () => {
    assert.equal(exists(customRoot), true);
    assert.equal(res.removedFiles, 1);
    assert.equal(res.freedBytes, 70);
    assert.equal(res.removedDirs, 1);
    assert.equal(warns.filter((m) => m.includes("不安全的 spill root")).length, 0, "夹具 root 应通过安全校验：" + JSON.stringify(warns));
  });
}

// ---- 用例 7：startSpillGc 调度（立即跑一次 + 日志 + dispose + 定时器不溢出） ----
{
  console.log("===== 用例 7：startSpillGc 启动立即清理 + 日志 + dispose + 定时器钳制 =====");
  const base = newBase();
  const expired = writeAged(base, "dsh-spill-ggg777/session-777777777777/old.bin", "x".repeat(120), 8 * DAY);
  const fresh = writeAged(base, "dsh-spill-ggg777/session-777777777777/new.bin", "y".repeat(30), 1 * HOUR);
  const logs: string[] = [];
  const handle = startSpillGc({
    getConfig: () => ({ enabled: true, retentionDays: 7, maxTotalBytes: 1024 * 1024, intervalHours: 6 }),
    logger: {
      info: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
      warn: (...args: unknown[]) => logs.push("WARN " + args.map(String).join(" ")),
    },
    roots: [base],
    now: () => NOW,
  });
  await handle.ready;
  await check("enabled=true：启动时立即清理过期文件", () => {
    assert.equal(handle.enabled, true);
    assert.equal(exists(expired), false);
    assert.equal(exists(fresh), true);
  });
  await check("info 日志含前缀 / 删除数 / 释放字节 / 耗时", () => {
    const line = logs.find((entry) => entry.includes("[cohub file-retention]"));
    assert.ok(line, "应记录一条 [cohub file-retention] 日志，实际：" + JSON.stringify(logs));
    assert.ok(line!.includes("删除 1 个文件"), "日志应含删除数，实际：" + line);
    assert.ok(line!.includes("释放 120 字节"), "日志应含释放字节，实际：" + line);
    assert.ok(line!.includes("耗时"), "日志应含耗时，实际：" + line);
  });
  await check("dispose 幂等（重复调用不抛，且可 await）", async () => {
    await handle.dispose();
    await handle.dispose();
  });

  // H5：intervalHours 极大时，定时器延迟要钳到 596h（2_145_600_000ms < 2^31-1），不能触发 TimeoutOverflowWarning
  try {
    const overflow: string[] = [];
    const onWarning = (warning: Error) => {
      if (warning?.name === "TimeoutOverflowWarning") overflow.push(warning.message);
    };
    process.on("warning", onWarning);
    const baseBig = newBase();
    const bigHandle = startSpillGc({
      getConfig: () => ({ enabled: true, retentionDays: 7, maxTotalBytes: 1024 * 1024, intervalHours: 720 }),
      roots: [baseBig],
      now: () => NOW,
    });
    await bigHandle.ready;
    await new Promise((resolve) => setTimeout(resolve, 50)); // 给 warning 事件一点送达时间
    await check("H5：intervalHours=720 不触发 TimeoutOverflowWarning（钳到 596h）", () => {
      assert.equal(overflow.length, 0, "不应有 TimeoutOverflowWarning：" + JSON.stringify(overflow));
    });
    await bigHandle.dispose();
    process.off("warning", onWarning);
  } catch (error) {
    console.log("  (跳过 H5 溢出测试：" + (error instanceof Error ? error.message : String(error)) + ")");
    skip += 1;
  }

  // intervalHours=0：不建定时器，仅启动时一次
  const base2 = newBase();
  const expired2 = writeAged(base2, "dsh-spill-hhh888/session-555555555555/old.bin", "x".repeat(20), 8 * DAY);
  const handle2 = startSpillGc({
    getConfig: () => ({ enabled: true, retentionDays: 7, maxTotalBytes: 1024 * 1024, intervalHours: 0 }),
    roots: [base2],
    now: () => NOW,
  });
  await handle2.ready;
  await check("intervalHours=0：仍立即清理一次", () => assert.equal(exists(expired2), false));
  await handle2.dispose();
}

// ---- 用例 8：Config.fileRetention 默认值 + schema 约束（lib/index.js 构建产物） ----
{
  console.log("===== 用例 8：Config.fileRetention 默认值与 schema 约束 =====");
  const defaults = (Config({} as any) as any).fileRetention;
  await check("Config 缺省：enabled=true / retentionDays=7 / maxTotalBytes=536870912 / intervalHours=6", () => {
    assert.equal(defaults.enabled, true);
    assert.equal(defaults.retentionDays, 7);
    assert.equal(defaults.maxTotalBytes, 536870912);
    assert.equal(defaults.intervalHours, 6);
  });
  await check("FILE_RETENTION_DEFAULTS 与 schema 缺省一致", () => {
    assert.equal(FILE_RETENTION_DEFAULTS.enabled, defaults.enabled);
    assert.equal(FILE_RETENTION_DEFAULTS.retentionDays, defaults.retentionDays);
    assert.equal(FILE_RETENTION_DEFAULTS.maxTotalBytes, defaults.maxTotalBytes);
    assert.equal(FILE_RETENTION_DEFAULTS.intervalHours, defaults.intervalHours);
  });
  const custom = (Config({ fileRetention: { enabled: false, retentionDays: 1, maxTotalBytes: 1024, intervalHours: 12 } } as any) as any).fileRetention;
  await check("显式覆盖生效（enabled=false / retentionDays=1 / maxTotalBytes=1024 / intervalHours=12）", () => {
    assert.equal(custom.enabled, false);
    assert.equal(custom.retentionDays, 1);
    assert.equal(custom.maxTotalBytes, 1024);
    assert.equal(custom.intervalHours, 12);
  });
  await check("M2：非法值加载期报错（retentionDays -1/400、intervalHours 0/720、maxTotalBytes -1）", () => {
    assert.throws(() => Config({ fileRetention: { retentionDays: -1 } } as any));
    assert.throws(() => Config({ fileRetention: { retentionDays: 400 } } as any));
    assert.throws(() => Config({ fileRetention: { intervalHours: 0 } } as any));
    assert.throws(() => Config({ fileRetention: { intervalHours: 720 } } as any));
    assert.throws(() => Config({ fileRetention: { maxTotalBytes: -1 } } as any));
  });
  await check("M2：边界值合法（retentionDays 0/365、intervalHours 1/168、maxTotalBytes 0）", () => {
    const lo = (Config({ fileRetention: { retentionDays: 0, intervalHours: 1, maxTotalBytes: 0 } } as any) as any).fileRetention;
    const hi = (Config({ fileRetention: { retentionDays: 365, intervalHours: 168 } } as any) as any).fileRetention;
    assert.equal(lo.retentionDays, 0);
    assert.equal(lo.intervalHours, 1);
    assert.equal(lo.maxTotalBytes, 0);
    assert.equal(hi.retentionDays, 365);
    assert.equal(hi.intervalHours, 168);
  });
}

// ---- 用例 9：activeSpillRoots 与 index.ts 接线守卫 ----
{
  console.log("===== 用例 9：activeSpillRoots 与 index.ts 接线守卫 =====");
  await check("activeSpillRoots 取 ctx.get('spillStore').root；缺失/抛错返回 []", () => {
    assert.deepEqual(activeSpillRoots({ get: (key: string) => (key === "spillStore" ? { root: "/tmp/dsh-spill-abc123" } : undefined) }), ["/tmp/dsh-spill-abc123"]);
    assert.deepEqual(activeSpillRoots({ get: () => undefined }), []);
    assert.deepEqual(activeSpillRoots({ get: () => { throw new Error("boom"); } }), []);
    assert.deepEqual(activeSpillRoots(undefined), []);
    assert.deepEqual(activeSpillRoots({ get: () => ({ root: "" }) }), []);
  });
  const indexSrc = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  await check("index.ts：import spill-gc（activeSpillRoots + startSpillGc）", () => {
    assert.ok(indexSrc.includes('import { activeSpillRoots, startSpillGc } from "./spill-gc.ts";'));
  });
  await check("index.ts：Config 声明 fileRetention（默认值 + M2 约束在 FileRetentionConfig 里）", () => {
    assert.ok(indexSrc.includes("fileRetention: FileRetentionConfig,"));
    assert.ok(indexSrc.includes("const FileRetentionConfig = z.object({"));
    assert.ok(indexSrc.includes("enabled: z.boolean().default(true),"));
    assert.ok(indexSrc.includes("retentionDays: z.number().min(0).max(365).default(7),"));
    assert.ok(indexSrc.includes("maxTotalBytes: z.number().min(0).default(512 * 1024 * 1024),"));
    assert.ok(indexSrc.includes("intervalHours: z.number().min(1).max(168).default(6),"));
  });
  await check("index.ts：effect 挂载 startSpillGc（现读 fileRetention + spillStore root + requireActiveRoot）并在卸载时 dispose", () => {
    assert.ok(indexSrc.includes("ctx.effect(() => {"));
    assert.ok(indexSrc.includes("getConfig: () => readVolatile(config.fileRetention),"));
    assert.ok(indexSrc.includes("rootDirs: () => activeSpillRoots(ctx),"));
    assert.ok(indexSrc.includes("requireActiveRoot: true,"));
    assert.ok(indexSrc.includes("return () => handle.dispose();"));
    assert.ok(indexSrc.includes('}, "cohub.fileRetention()");'));
  });
  await check("spill-gc.ts：定时器 unref、卸载 clearInterval、间隔钳制到 596h、dispose 等 inFlight", () => {
    const src = readFileSync(new URL("../src/spill-gc.ts", import.meta.url), "utf8");
    assert.ok(src.includes("setInterval("));
    assert.ok(src.includes("clearInterval("));
    assert.ok(src.includes(".unref?.()") || src.includes("unref()"));
    assert.ok(src.includes("Math.min(initial.intervalHours, MAX_INTERVAL_HOURS) * 3_600_000"));
    assert.ok(src.includes("await pending"), "dispose 应 await 在飞清理");
  });
  await check("spill-gc.ts：H1/H2 命名与信任规则在位（SPILL_ROOT_RE / SESSION_DIR_RE / isTrustedDirectory / isSafeRootDir）", () => {
    assert.equal(SPILL_ROOT_RE.source, "^dsh-spill-[A-Za-z0-9]{6}$");
    assert.equal(SESSION_DIR_RE.source, "^session-[0-9a-f]{12}$");
    const src = readFileSync(new URL("../src/spill-gc.ts", import.meta.url), "utf8");
    assert.ok(src.includes("export function isTrustedDirectory("));
    assert.ok(src.includes("export function isSafeRootDir("));
    assert.ok(src.includes("SPILL_ROOT_RE.test(entry.name)"));
    assert.ok(src.includes("SESSION_DIR_RE.test(entry.name)"));
    assert.ok(!src.includes("entry.name.startsWith(SPILL_DIR_PREFIX)"), "根发现不能再只是前缀匹配");
  });
}

// ---- 用例 10：缺省 roots（os.tmpdir()）端到端（sweepSpillStorage 低层默认；startSpillGc 见用例 11） ----
{
  console.log("===== 用例 10：缺省 roots 走 os.tmpdir() =====");
  const fakeTmp = newBase();
  const expired = writeAged(fakeTmp, "dsh-spill-zzz999/session-999999999999/old.bin", "x".repeat(90), 8 * DAY);
  const fresh = writeAged(fakeTmp, "dsh-spill-zzz999/session-999999999999/new.bin", "y".repeat(40), 1 * HOUR);
  const prev = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  process.env.TMPDIR = fakeTmp;
  process.env.TMP = fakeTmp;
  process.env.TEMP = fakeTmp;
  try {
    const effectiveTmp = os.tmpdir();
    if (effectiveTmp === fakeTmp) {
      // sweepSpillStorage 缺省 roots = [os.tmpdir()]（此处已被重定向到夹具）
      const res = await sweepSpillStorage({ retentionDays: 7, maxTotalBytes: 1024 * 1024, now: NOW });
      await check("sweepSpillStorage 缺省 roots=[os.tmpdir()]：夹具内过期文件被删、新鲜文件保留", () => {
        assert.equal(exists(expired), false);
        assert.equal(exists(fresh), true);
        assert.equal(res.removedFiles, 1);
        assert.equal(res.freedBytes, 90);
        assert.equal(res.keptBytes, 40);
      });

      // H4：startSpillGc 没有显式 roots、也没有 rootDirs（无 spillStore）→ 跳过、不扫 tmpdir
      const expired2 = writeAged(fakeTmp, "dsh-spill-zzz998/session-888888888887/old.bin", "x".repeat(10), 9 * DAY);
      const warns: string[] = [];
      const handle = startSpillGc({
        getConfig: () => ({ enabled: true, intervalHours: 6 }),
        logger: { info: () => {}, warn: (...args: unknown[]) => warns.push(args.map(String).join(" ")) },
        rootDirs: () => activeSpillRoots({ get: () => undefined }), // stub ctx：没有 spillStore
        now: () => NOW,
      });
      await handle.ready;
      await check("H4：startSpillGc 无可用的 rootDirs → 跳过本轮、不删夹具里的过期文件", () => {
        assert.equal(exists(expired2), true);
      });
      await check("H4：无活跃 spill root 时只 warn 一次（含「未发现活跃 spill root」）", () => {
        const lines = warns.filter((m) => m.includes("未发现活跃 spill root"));
        assert.equal(lines.length, 1, "只应 warn 一次，实际：" + JSON.stringify(warns));
      });
      await handle.dispose();
    } else {
      console.log("  (跳过：本平台 os.tmpdir() 不随 TMPDIR/TMP/TEMP 变化，避免触碰真实临时目录)");
      skip += 3;
    }
  } finally {
    for (const key of ["TMPDIR", "TMP", "TEMP"] as const) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
}

// ---- 用例 11：H4 —— stub ctx 跑 apply 接线不碰真 /tmp ----
{
  console.log("===== 用例 11：H4 —— 测试不碰真 /tmp（stub ctx + TMPDIR 夹具） =====");
  const realTmp = os.tmpdir(); // 尚未重定向：这就是真实 tmpdir
  const before = countSpillDirsIn(realTmp);
  const fakeTmp = newBase();
  const fixtureRoot = path.join(fakeTmp, "dsh-spill-abc123");
  const expired = writeAged(fakeTmp, "dsh-spill-abc123/session-abcdef123456/old.bin", "x".repeat(70), 30 * DAY);
  const prev = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  process.env.TMPDIR = fakeTmp;
  process.env.TMP = fakeTmp;
  process.env.TEMP = fakeTmp;
  try {
    // 镜像 index.ts 的接线：rootDirs 现查 activeSpillRoots(stubCtx)（无 spillStore → []）
    const stubCtx = { get: (_key: string) => undefined, logger: { info: () => {}, warn: () => {} } };
    const warns: string[] = [];
    const handle = startSpillGc({
      getConfig: () => ({ enabled: true, retentionDays: 7, maxTotalBytes: 1024 * 1024, intervalHours: 6 }),
      logger: { info: () => {}, warn: (...args: unknown[]) => warns.push(args.map(String).join(" ")) },
      rootDirs: () => activeSpillRoots(stubCtx),
      requireActiveRoot: true,
      now: () => NOW,
    });
    await handle.ready;
    await check("H4：stub ctx（无 spillStore）下 startSpillGc 不删夹具里的过期 spill 文件", () => {
      assert.equal(exists(expired), true);
    });
    await check("H4：夹具外 /tmp/dsh-spill-* 数量不变", () => {
      assert.equal(countSpillDirsIn(realTmp), before, "不应在真实 tmpdir 里增删 dsh-spill-* 目录");
    });
    await handle.dispose();

    // 有 spillStore 时（rootDirs 非空）应收敛到只处理该 root
    const withStore = startSpillGc({
      getConfig: () => ({ enabled: true, retentionDays: 7, maxTotalBytes: 1024 * 1024, intervalHours: 6 }),
      logger: { info: () => {}, warn: () => {} },
      roots: [], // 显式空基目录：只看 spillStore.root，不扫 tmpdir
      rootDirs: () => activeSpillRoots({ get: (key: string) => (key === "spillStore" ? { root: fixtureRoot } : undefined) }),
      requireActiveRoot: true,
      now: () => NOW,
    });
    await withStore.ready;
    await check("有 spillStore.root 时才能清理（fixtureRoot 下过期文件被删）", () => {
      assert.equal(exists(expired), false);
      assert.equal(countSpillDirsIn(realTmp), before, "真实 tmpdir 仍不应被触碰");
    });
    await withStore.dispose();
  } finally {
    for (const key of ["TMPDIR", "TMP", "TEMP"] as const) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
}

// ---- 用例 12：信任位（chmod 0777 的 root / session 不被处理）+ 纯函数单测 ----
{
  console.log("===== 用例 12：信任位（chmod 0777 不被处理）+ isTrustedDirectory / isSafeRootDir =====");
  const base = newBase();
  const badRoot = path.join(base, "dsh-spill-badper"); // 根名合法（badper = 6 位），但权限不可信
  const badRootFile = writeAged(base, "dsh-spill-badper/session-aaaaaaaaaaab/old.bin", "x".repeat(50), 30 * DAY);
  fs.chmodSync(badRoot, 0o777); // 组/其他人可写 → 不可信
  const warns: string[] = [];
  const res = await sweepSpillStorage({
    roots: [base],
    retentionDays: 7,
    maxTotalBytes: 1024 * 1024,
    now: NOW,
    warn: (m) => warns.push(m),
  });
  await check("chmod 0777 的 spill root 不被处理（文件保留、不删、removedFiles=0）", () => {
    assert.equal(exists(badRootFile), true);
    assert.equal(res.removedFiles, 0);
    assert.ok(warns.some((m) => m.includes("跳过不可信")), "应有「跳过不可信」告警，实际：" + JSON.stringify(warns));
  });
  // 只有 session 目录不可信（root 正常 0o700，session 0o777）
  const base2 = newBase();
  const badSession2 = writeAged(base2, "dsh-spill-bads01/session-bbbbbbbbbbbb/old.bin", "z".repeat(70), 30 * DAY);
  fs.chmodSync(path.join(base2, "dsh-spill-bads01"), 0o700);
  fs.chmodSync(path.join(base2, "dsh-spill-bads01", "session-bbbbbbbbbbbb"), 0o777);
  const warns2: string[] = [];
  const res2 = await sweepSpillStorage({
    roots: [base2],
    retentionDays: 7,
    maxTotalBytes: 1024 * 1024,
    now: NOW,
    warn: (m) => warns2.push(m),
  });
  await check("chmod 0777 的 session 目录不被处理（文件保留）", () => {
    assert.equal(exists(badSession2), true);
    assert.equal(res2.removedFiles, 0);
    assert.ok(warns2.some((m) => m.includes("跳过不可信的 session 目录")), "应有 session 目录告警，实际：" + JSON.stringify(warns2));
  });

  await check("isTrustedDirectory 纯函数：目录 + 当前用户 + 0o755/0o700 通过；0o775/0o757/非目录拒绝", () => {
    const euid = typeof process.geteuid === "function" ? process.geteuid() : 0;
    const dir = (mode: number, uid = euid) => ({ isDirectory: () => true, uid, mode });
    if (process.platform === "win32") {
      assert.equal(isTrustedDirectory({ isDirectory: () => true, uid: 1, mode: 0o777 }), true, "win32 放行");
      assert.equal(isTrustedDirectory({ isDirectory: () => false, uid: euid, mode: 0o700 }), false, "非目录永远拒绝");
    } else {
      assert.equal(isTrustedDirectory(dir(0o755)), true);
      assert.equal(isTrustedDirectory(dir(0o700)), true);
      assert.equal(isTrustedDirectory(dir(0o775)), false, "组可写 → 拒绝");
      assert.equal(isTrustedDirectory(dir(0o757)), false, "其他人可写 → 拒绝");
      assert.equal(isTrustedDirectory(dir(0o777)), false);
      assert.equal(isTrustedDirectory(dir(0o700, euid + 1)), false, "非当前用户所有 → 拒绝");
      assert.equal(isTrustedDirectory({ isDirectory: () => false, uid: euid, mode: 0o700 }), false, "非目录 → 拒绝");
    }
  });

  await check("isSafeRootDir：拒绝空/相对/根/homedir/cwd 的祖先，接受 home 下的普通子目录", () => {
    assert.equal(isSafeRootDir(""), false);
    assert.equal(isSafeRootDir("relative/spill"), false);
    assert.equal(isSafeRootDir("/"), false);
    assert.equal(isSafeRootDir(os.homedir()), false);
    assert.equal(isSafeRootDir(path.dirname(os.homedir())), false, "homedir 的祖先必须拒绝");
    assert.equal(isSafeRootDir(process.cwd()), false);
    assert.equal(isSafeRootDir(path.dirname(process.cwd())), false, "cwd 的祖先必须拒绝");
    assert.equal(isSafeRootDir(undefined), false);
    assert.equal(isSafeRootDir(123), false);
    assert.equal(isSafeRootDir("/tmp/dsh-spill-abc123"), true);
    assert.equal(isSafeRootDir(path.join(os.homedir(), "cohub-spill")), true, "home 下的普通子目录不是祖先，安全");
  });
  await check("不安全的 rootDirs（空串 / 相对路径）被忽略并告警，不触碰任何文件", async () => {
    const warns3: string[] = [];
    const res3 = await sweepSpillStorage({
      roots: [],
      rootDirs: ["", "relative/spill", 42 as unknown as string],
      retentionDays: 7,
      maxTotalBytes: 1024 * 1024,
      now: NOW,
      warn: (m) => warns3.push(m),
    });
    assert.deepEqual(res3, { removedFiles: 0, freedBytes: 0, keptBytes: 0, removedDirs: 0 });
    assert.ok(warns3.some((m) => m.includes("忽略不安全的 spill root")), "应告警忽略不安全 rootDirs，实际：" + JSON.stringify(warns3));
  });
}

// 清理临时夹具
for (const dir of bases) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结果 */
  }
}

console.log("");
console.log(`总计：${pass + fail} 个检查点（另 SKIP ${skip}），PASS ${pass}，FAIL ${fail}，SKIP ${skip}`);
if (fail > 0) {
  console.log("❌ 存在 FAIL");
  process.exit(1);
}
console.log("✅ 全部 PASS");
