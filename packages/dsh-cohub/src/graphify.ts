// src/graphify.ts —— Graphify 适配器：与宿主工具层完全解耦的「只读图查询 + 显式建图」管理器
//
// 设计边界（本包只做这一件事，工具注册交给下一包）：
//   1. 本模块不引入 @deepseek-ai/* 任何依赖，也不碰 ctx / defineTool：只导出 typed 类与结果类型，
//      由下一包（index.ts / roles.ts 侧）把 status/query/refresh 包装成宿主工具。
//   2. 状态按**真实 workspace 目录**分隔：同一 workspace 共享一份（single-flight 刷新、查询缓存），
//      不同 workspace 完全隔离（各自 graphPath / 各自缓存 key）。
//   3. 查询路径**只读**：不刷新、不建目录、不装依赖、不启 git hooks、不 watch。图不存在就直接返回
//      missing-index，并提示原生 grep / read 回退。
//   4. 只返回受预算限制的文本 + 小元信息（状态 / 图路径 / 时间 / 指纹），**绝不返回全图**。
//   5. 索引存在 ≠ 内容最新：status.freshness 只有在本管理器**亲手完成过一次 refresh 且指纹未变**时
//      才报 verified-by-refresh，其余一律 index-only，避免把「有索引」谎称成「内容最新」。
//
// 官方契约（已核实 graphifyy 0.9.123 顶层 help + 源码，勿凭猜测改动参数）：
//   - npm 包名 graphifyy，CLI 名 graphify
//   - 首次代码建图：`graphify extract . --code-only --no-cluster --max-workers N`
//     （**必须**带 --code-only：不带就会把 docs/PDF 拉进语义提取、走 LLM；
//      --no-cluster 跳过 community 聚类 + 报告，低负载初建只产图本体）
//   - 增量更新：`graphify update . --no-cluster`（文件 SHA 缓存，无 LLM）
//     update **没有** --max-workers flag：cli.py 的 update 分支只认 --force / --no-cluster，
//     其他 "-" 开头参数直接 exit 2；worker 数也不进 graphify-out/.graphify_build.json
//     （该文件只持久化 excludes / gitignore / code_only）。增量阶段唯一的官方 worker 旋钮是
//     环境变量 GRAPHIFY_MAX_WORKERS（extract 的 --max-workers 同样只是写这个 env），
//     故本模块在 runner env 里钉住它，而**不给 update 加未知 flag**。
//   - 图产物：<workspace>/graphify-out/graph.json
//     （paths.py 的 GRAPHIFY_OUT 接受绝对路径 → runner 钉住它，防继承环境把产物写出 workspace）
//   - 查询：`graphify query "<q>" --budget N --graph <PATH>`，纯图遍历，
//     输出是 NODE / EDGE / TRUNCATED **纯文本，不是 JSON**
//   - 退出码：0 成功、3 歧义候选、4 无匹配
//   出处：https://docs.graphify.com/reference/overview
//         https://docs.graphify.com/open-source/features/incremental-updates
//
// 版本漂移纪律：main / v8 之间 flag 集合会漂移，故本模块**只**用上面确认过的参数；
// 遇到「不认识的参数」要诊断（unsupported-flag），**不得**自动去掉 --code-only 回退到语义提取，
// 也不自动加 --force 之类的下降保护。

import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";

// ---------------------------------------------------------------------------
// 常量：CLI 契约
// ---------------------------------------------------------------------------

/** 默认 CLI 名（npm 包 graphifyy 安装出的可执行文件）。 */
export const GRAPHIFY_CLI_DEFAULT = "graphify";
/** 图产物目录名（位于 workspace 内）。 */
export const GRAPH_DIR_DEFAULT = "graphify-out";
/** 图产物文件名。 */
export const GRAPH_FILE_DEFAULT = "graph.json";
/** query 的遍历预算默认值（节点/边预算，非字符预算）。 */
export const QUERY_BUDGET_DEFAULT = 800;
/** 回传给宿主的文本上限（字符）；超出即头尾保留 + 省略标记。 */
export const MAX_OUTPUT_CHARS_DEFAULT = 4_000;
/** 诊断片段上限（字符）：stderr 尾巴，用于让人能看懂为什么失败。 */
export const DIAGNOSTIC_CHARS_DEFAULT = 800;
/** 首次建图超时（毫秒）：全仓 AST 抽取是重活，给足时间。 */
export const REFRESH_TIMEOUT_MS_DEFAULT = 180_000;
/** 查询超时（毫秒）。 */
export const QUERY_TIMEOUT_MS_DEFAULT = 20_000;
/** 只读探测（--version / --help）超时。 */
export const PROBE_TIMEOUT_MS_DEFAULT = 8_000;
/** AST 最大 worker 数默认值：1（低负载——多子代理并发建图时绝不把机器打满）。 */
export const MAX_WORKERS_DEFAULT = 1;
/** AST 最大 worker 数硬上限：本适配器只允许 1–2。 */
export const MAX_WORKERS_LIMIT = 2;
/** 查询缓存条目上限（LRU，防内存无界增长）。 */
export const MAX_CACHE_ENTRIES_DEFAULT = 64;
/** 同机并发建图上限默认值（1 = 串行，避免多子代理同时建图）。 */
export const MAX_CONCURRENT_BUILDS_DEFAULT = 1;
/** 建图队列上限：超过即返回 busy，让调用方稍后再试而不是无限堆积。 */
export const MAX_QUEUED_REFRESHES_DEFAULT = 8;
/**
 * 全局并发查询进程上限默认值：**0 = 不限制**（用户明确要求：查询不固定限并发）。
 *
 * 这里刻意用 0 而不是 `Number.MAX_SAFE_INTEGER` 之类的「大魔数」：
 * 大魔数仍然要走「有界队列 + 等待超时 + busy 拒绝」那套代码路径，只是把天花板抬高一点，
 * 语义上是「很高」而不是「无限」——并发真超过假上限时，distinct 查询会被队列超时莫名拒绝。
 * 0 走的是直接授予分支：不排队、不占队列、不会被 maxQueuedQueries 拒绝。
 */
export const MAX_CONCURRENT_QUERIES_DEFAULT = 0;
/** 查询排队上限：满了立刻返回 busy，不无限堆积等待者。 */
export const MAX_QUEUED_QUERIES_DEFAULT = 8;
/** 查询等待并发槽位的默认上限（毫秒）：到点返回 busy，避免无限挂起。 */
export const QUERY_QUEUE_WAIT_MS_DEFAULT = 15_000;
/** kill 之后等待进程 close 的硬期限（毫秒）：后代进程持管道时也得有个头。 */
export const KILL_CLOSE_DEADLINE_MS_DEFAULT = 3_000;
/** 查询字符串长度上限（防止把巨串塞进 argv）。 */
export const MAX_QUERY_CHARS = 400;

/** 退出码常量（官方契约）。 */
export const EXIT_OK = 0;
export const EXIT_AMBIGUOUS = 3;
export const EXIT_NO_MATCH = 4;

/** 原生工具回退提示（所有失败态都带上，保证模型知道下一步怎么办）。 */
export const NATIVE_FALLBACK_HINT =
  "Graphify 只是加速器：请改用原生 grep（按符号/字符串检索）与 read（读取命中文件）定位，不要等建图。";

// ---------------------------------------------------------------------------
// Runner 抽象：本模块唯一的进程出入口（测试注入点）
// ---------------------------------------------------------------------------

/** 一次 CLI 调用的请求（参数数组，**绝不**拼 shell 字符串）。 */
export interface GraphifyRunnerRequest {
  /** 可执行文件（默认 graphify）。 */
  command: string;
  /** 参数数组（spawn 的 argv 形式，不经 shell）。 */
  args: string[];
  /** 固定工作目录（= 解析后的真实 workspace）。 */
  cwd: string;
  /** 超时（毫秒），超时由 runner 自己 kill。 */
  timeoutMs: number;
  /** 单次输出采集上限（字符）。 */
  maxOutputChars: number;
  /** 取消钩子注册：dispose / 超时时调用，默认 runner 用它 kill 子进程。 */
  onCancel: (cancel: () => void) => void;
}

/** 一次 CLI 调用的原始结果。 */
export interface GraphifyRunnerResult {
  /** 退出码；null = 没有拿到退出码（被杀死 / 启动失败）。 */
  code: number | null;
  /** 终止信号（有则记录，便于诊断）。 */
  signal?: string | null;
  stdout: string;
  stderr: string;
  /** 是否因超时被终止。 */
  timedOut: boolean;
  /** 耗时（毫秒）。 */
  durationMs: number;
  /** 启动失败的错误码（如 ENOENT = CLI 未安装）。 */
  errorCode?: string;
  /** 启动失败的原始错误消息。 */
  errorMessage?: string;
  /** stdout / stderr 在采集上限之外还丢了多少字符（诊断用）。 */
  droppedStdoutChars?: number;
  droppedStderrChars?: number;
}

/** 进程执行器（可注入；默认实现用 node:child_process.spawn）。 */
export type GraphifyRunner = (request: GraphifyRunnerRequest) => Promise<GraphifyRunnerResult>;

// ---------------------------------------------------------------------------
// 结果类型：小元信息 + 受预算限制的文本
// ---------------------------------------------------------------------------

/** 图产物的元信息（不含内容）。 */
export interface GraphifyGraphMeta {
  /** 绝对路径。 */
  path: string;
  mtimeMs: number;
  size: number;
  /** 距现在多久（毫秒）。 */
  ageMs: number;
  /** 失效指纹（mtime + size；不读文件内容，避免读全图）。 */
  fingerprint: string;
}

/** CLI 可用性的观测结论（status 本身不 spawn，只能报告历史观测）。 */
export type GraphifyCliAvailability = "unknown" | "yes" | "no";

/** 内容新鲜度：只有 refresh 亲手验证过才允许宣称接近最新。 */
export type GraphifyFreshness = "unknown" | "index-only" | "verified-by-refresh";

export type GraphifyStatusState = "ready" | "missing-index" | "error" | "disposed";

/** status 结果：纯 stat，不 spawn、不建图、不产生任何副作用。 */
export interface GraphifyStatusResult {
  ok: boolean;
  state: GraphifyStatusState;
  /** 解析后的真实 workspace 绝对路径（状态分区键）。 */
  workspace: string;
  graphPath: string;
  graphDir: string;
  cli: string;
  cliAvailable: GraphifyCliAvailability;
  index?: GraphifyGraphMeta;
  freshness: GraphifyFreshness;
  /** 上次本管理器成功 refresh 的时刻（毫秒时间戳）。 */
  verifiedAtMs?: number;
  /** 该 workspace 是否正在建图。 */
  building: boolean;
  /** 等在同一 workspace 后面的刷新请求数。 */
  pendingRefreshes: number;
  /** 查询缓存条目数。 */
  cacheEntries: number;
  message: string;
  hint?: string;
  elapsedMs: number;
}

export type GraphifyQueryState =
  | "ok"
  | "ambiguous"
  | "no-match"
  | "missing-cli"
  | "missing-index"
  | "building"
  | "timeout"
  | "command-error"
  | "invalid-input"
  | "busy"
  | "disposed";

/** 查询结果：text 已按预算裁剪，绝不返回全图。 */
export interface GraphifyQueryResult {
  ok: boolean;
  state: GraphifyQueryState;
  workspace: string;
  graphPath: string;
  query: string;
  /** 传给 CLI 的遍历预算。 */
  budget: number;
  /** 主载荷（NODE / EDGE 纯文本；错误态是诊断片段）。长度 ≤ maxOutputChars。 */
  text: string;
  /** 本机裁剪是否发生。 */
  truncated: boolean;
  /** CLI 原始输出字符数。 */
  fullChars: number;
  keptChars: number;
  /** CLI 自己打了 TRUNCATED 标记（图遍历预算不够，不是本机裁剪）。 */
  cliTruncated: boolean;
  /** 是否命中查询缓存（同一图指纹 + 同一 query + 同一 budget）。 */
  cached: boolean;
  /** 查询期间图被刷新/替换（结果不回灌缓存，建议重跑）。 */
  stale?: boolean;
  /** 结果的图代次（每次 refresh 开始递增，用于判断结果是否跨了刷新）。 */
  generation?: number;
  exitCode: number | null;
  elapsedMs: number;
  graph?: { mtimeMs: number; size: number; fingerprint: string };
  /** 退出码 3 时的候选列表（最多 5 条，每条 ≤ 120 字符）。 */
  candidates?: string[];
  message: string;
  hint?: string;
}

/** 刷新请求模式：auto = 有图走增量，无图走首次建图。 */
export type GraphifyRefreshMode = "auto" | "build" | "incremental";

export type GraphifyRefreshState =
  | "built"
  | "updated"
  | "missing-cli"
  | "unsupported-flag"
  | "timeout"
  | "command-error"
  | "no-index-created"
  | "invalid-input"
  | "busy"
  | "disposed";

export interface GraphifyRefreshResult {
  ok: boolean;
  state: GraphifyRefreshState;
  workspace: string;
  graphPath: string;
  /** 实际执行的操作（build = extract，incremental = update）。 */
  operation?: "build" | "incremental";
  requestedMode: GraphifyRefreshMode;
  /** 是否复用了同 workspace 的在途刷新（single-flight 合并）。 */
  coalesced: boolean;
  /** 排队等待建图槽位的时间（毫秒）。 */
  queuedMs: number;
  exitCode: number | null;
  elapsedMs: number;
  graph?: { mtimeMs: number; size: number; fingerprint: string };
  /** 诊断片段（stdout/stderr 尾巴，≤ diagnosticChars）。 */
  diagnostic?: string;
  message: string;
  hint?: string;
}

export type GraphifyProbeState = "ok" | "missing-cli" | "error" | "disposed";

/** 只读探测（--version / --help）：不写盘、不建图。 */
export interface GraphifyProbeResult {
  ok: boolean;
  state: GraphifyProbeState;
  workspace: string;
  cli: string;
  /** 探测用的参数（如 ["--version"]）。 */
  args: string[];
  /** 裁剪后的输出（≤ maxOutputChars）。 */
  text: string;
  truncated: boolean;
  exitCode: number | null;
  elapsedMs: number;
  message: string;
  hint?: string;
}

/** 查询入参。 */
export interface GraphifyQueryInput {
  /** 真实 workspace 目录（相对路径会被解析；同一目录共享状态）。 */
  workspace: string;
  query: string;
  /** CLI 遍历预算（默认 QUERY_BUDGET_DEFAULT）。 */
  budget?: number;
}

/** 刷新入参。 */
export interface GraphifyRefreshInput {
  workspace: string;
  mode?: GraphifyRefreshMode;
}

/** 只读探测入参。 */
export interface GraphifyProbeInput {
  workspace: string;
  kind?: "version" | "help";
}

// ---------------------------------------------------------------------------
// 管理器选项
// ---------------------------------------------------------------------------

/** 单文件 stat 结果（供注入替换，测试无需真实文件）。 */
export interface GraphifyStatInfo {
  mtimeMs: number;
  size: number;
}

export interface GraphifyManagerOptions {
  /** CLI 可执行名或绝对路径（默认 graphify）。 */
  cli?: string;
  /** 进程执行器（默认 spawn；测试注入）。 */
  runner?: GraphifyRunner;
  /** 图产物目录名（默认 graphify-out）。 */
  graphDirName?: string;
  /** 图产物文件名（默认 graph.json）。 */
  graphFileName?: string;
  /** AST 最大 worker 数（1–2，默认 1）。 */
  maxWorkers?: number;
  /** 查询文本上限（字符）。 */
  maxOutputChars?: number;
  /** 诊断片段上限（字符）。 */
  diagnosticChars?: number;
  /** 查询超时（毫秒）。 */
  queryTimeoutMs?: number;
  /** 建图超时（毫秒）。 */
  refreshTimeoutMs?: number;
  /** 只读探测超时（毫秒）。 */
  probeTimeoutMs?: number;
  /** 同机并发建图上限（默认 1）。 */
  maxConcurrentBuilds?: number;
  /** 建图排队上限（默认 8）。 */
  maxQueuedRefreshes?: number;
  /** 查询缓存条目上限（默认 64）。 */
  maxCacheEntries?: number;
  /** 全局并发查询进程上限（默认 0 = 不限制；>0 = 有界队列限流）。 */
  maxConcurrentQueries?: number;
  /** 查询排队上限（默认 8）。 */
  maxQueuedQueries?: number;
  /** 查询等待并发槽位的上限（毫秒，默认 15000）。 */
  queryQueueWaitMs?: number;
  /** refresh 等待本 workspace 活跃 query 退出的上限（毫秒，默认 queryTimeoutMs + 5000）。 */
  refreshDrainTimeoutMs?: number;
  /** 时钟（测试注入）。 */
  now?: () => number;
  /** 文件 stat（测试注入）。 */
  statFile?: (path: string) => Promise<GraphifyStatInfo | undefined>;
  /** workspace 真实路径解析（测试注入；默认 realpath，失败回退 resolve）。 */
  resolveWorkspace?: (workspace: string) => string;
}

// ---------------------------------------------------------------------------
// 纯函数：参数构造、输出裁剪、退出码分类（下一包可直接复用/单测）
// ---------------------------------------------------------------------------

/** 归一 AST worker 数到 [1, MAX_WORKERS_LIMIT]。 */
export function clampWorkers(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : MAX_WORKERS_DEFAULT;
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(MAX_WORKERS_LIMIT, Math.max(1, n));
}

/** 归一遍历预算（正整数）。 */
export function clampBudget(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : QUERY_BUDGET_DEFAULT;
  return n > 0 ? Math.min(100_000, n) : QUERY_BUDGET_DEFAULT;
}

/**
 * 归一「全局查询并发上限」：0 / 负数 / NaN / 非数字 / undefined → 0（= 不限制）。
 *
 * 语义（用户明确要求「查询不应固定限并发」）：
 *   - 未配置 / 0 / 负数 → 真正无限：distinct query 一律立即授予槽位，不进队列。
 *   - 正整数 N → 有界：最多 N 个查询进程并发，其余在 maxQueuedQueries 内排队并受
 *     queryQueueWaitMs 超时约束（显式限流的场景仍然可用）。
 * 绝不用大魔数冒充「无限」：那会把「很高」的上限变成会触发 busy 的真实拒绝。
 */
export function normalizeMaxConcurrentQueries(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return MAX_CONCURRENT_QUERIES_DEFAULT;
  const n = Math.trunc(value);
  return n > 0 ? n : 0;
}

/**
 * 首次建图参数（代码专用；**永远**带 --code-only + --no-cluster）。
 *
 * --no-cluster 已由 0.9.123 顶层 help（`extract ... --no-cluster`）与 cli.py 的 extract 分支确认，
 * 跳过 community 聚类与报告生成，初建只产图本体（低负载）。
 */
export function buildExtractArgs(maxWorkers?: number): string[] {
  return ["extract", ".", "--code-only", "--no-cluster", "--max-workers", String(clampWorkers(maxWorkers))];
}

/** 增量更新参数（无 LLM）。 */
export function buildUpdateArgs(): string[] {
  return ["update", ".", "--no-cluster"];
}

/** 查询参数（纯图遍历；--graph 用绝对路径固定到目标 workspace 的图）。 */
export function buildQueryArgs(query: string, budget: number, graphPath: string): string[] {
  return ["query", query, "--budget", String(clampBudget(budget)), "--graph", graphPath];
}

/** 图指纹（mtime + size，不读内容）。 */
export function fingerprintOf(info: GraphifyStatInfo): string {
  return String(Math.trunc(info.mtimeMs)) + ":" + String(info.size);
}

/**
 * 按字符预算裁剪文本：未超预算原样返回；超预算保留头 70% + 尾 30% 并插入省略标记。
 *
 * 返回文本长度保证 ≤ maxChars，且 fullChars 始终保留真实规模。
 */
export function clampOutput(text: string, maxChars: number): {
  text: string;
  truncated: boolean;
  fullChars: number;
  keptChars: number;
} {
  const raw = typeof text === "string" ? text : "";
  const cap = typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0
    ? Math.floor(maxChars)
    : MAX_OUTPUT_CHARS_DEFAULT;
  if (raw.length <= cap) {
    return { text: raw, truncated: false, fullChars: raw.length, keptChars: raw.length };
  }
  // 省略标记按「最多丢 fullChars 位」估算上界，保证最终长度不超 cap。
  const markerFor = (omitted: number): string =>
    "\n…[Graphify 输出超出预算，已省略 " + omitted + " 字符（共 " + raw.length + "，上限 " + cap + "）]…\n";
  const room = Math.max(0, cap - (markerFor(raw.length).length + 8));
  const headLen = Math.floor(room * 0.7);
  const tailLen = room - headLen;
  const head = headLen > 0 ? raw.slice(0, headLen) : "";
  const tail = tailLen > 0 ? raw.slice(raw.length - tailLen) : "";
  const kept = head.length + tail.length;
  const out = head + markerFor(Math.max(0, raw.length - kept)) + tail;
  return { text: out, truncated: true, fullChars: raw.length, keptChars: kept };
}

/**
 * 把 runner 层的截断事实并进裁剪结果。
 *
 * 默认 runner 采集时就已按 maxOutputChars 保留头尾，因此 `clampOutput()` 往往看不到超限；
 * 若不并入 dropped 计数，就会在真实截断时谎报 `truncated=false`、`fullChars=上限`。
 * 这里把 fullChars 还原成 CLI 真实输出长度，并如实标记 truncated。
 */
export function mergeRunnerTruncation(
  clamped: { text: string; truncated: boolean; fullChars: number; keptChars: number },
  droppedChars: number,
): { text: string; truncated: boolean; fullChars: number; keptChars: number } {
  const dropped = typeof droppedChars === "number" && Number.isFinite(droppedChars) && droppedChars > 0
    ? Math.floor(droppedChars)
    : 0;
  if (dropped === 0) return clamped;
  return {
    text: clamped.text,
    truncated: true,
    fullChars: clamped.fullChars + dropped,
    keptChars: clamped.keptChars,
  };
}

/** 从 CLI 输出里挑出退出码 3 的候选名（最多 5 条，每条 ≤ 120 字符）。 */
export function parseCandidates(stdout: string, stderr: string): string[] {
  const source = (stdout ?? "") + "\n" + (stderr ?? "");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (/^(NODE|EDGE|TRUNCATED)\b/.test(line)) continue;
    // 冒号结尾的是「Multiple matches:」这类表头，不是候选本身。
    if (/:$/.test(line)) continue;
    // 去掉列表符号 / 引号 / 结尾标点
    const cleaned = line
      .replace(/^[-*+>\d.)\s]+/, "")
      .replace(/^["'`]|["'`]$/g, "")
      .replace(/[.,;:]+$/, "")
      .trim();
    if (cleaned.length === 0 || cleaned.length > 120) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 5) break;
  }
  return out;
}

/** 「不认识的参数」诊断（版本漂移时不许静默回退）。 */
const UNKNOWN_FLAG_PATTERNS: readonly RegExp[] = [
  /unknown (option|argument|flag|command)/i,
  /unrecognized (option|argument|flag)/i,
  /unexpected argument/i,
  /no such option/i,
  /invalid option/i,
  /error: unknown/i,
];

/** 判断失败输出是否属于「该版本不支持这个参数」。 */
export function looksLikeUnsupportedFlag(stdout: string, stderr: string): boolean {
  const merged = (stdout ?? "") + "\n" + (stderr ?? "");
  return UNKNOWN_FLAG_PATTERNS.some((re) => re.test(merged));
}

/** 取尾部诊断片段（供人排查，不进模型上下文的主载荷）。 */
export function diagnosticTail(text: string, maxChars: number): string {
  const raw = typeof text === "string" ? text.trim() : "";
  const cap = typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : DIAGNOSTIC_CHARS_DEFAULT;
  if (raw.length <= cap) return raw;
  return "…" + raw.slice(raw.length - cap);
}

/** 默认 workspace 解析：realpath 优先（符号链接/相对路径归一到同一状态分区）。 */
function defaultResolveWorkspace(workspace: string): string {
  const raw = typeof workspace === "string" ? workspace.trim() : "";
  if (raw.length === 0) return "";
  const absolute = resolvePath(raw);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

/** 默认单文件 stat。 */
async function defaultStatFile(path: string): Promise<GraphifyStatInfo | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return undefined;
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// 默认 runner：spawn + argv 数组（不经 shell）+ 超时 / 输出上限 / 取消
// ---------------------------------------------------------------------------

/** 输出累加器：保留头 cap*0.6 + 尾 cap*0.4，并记录真实总长度。
 *
 * 保留尾部是为了不丢 CLI 自己的 TRUNCATED 标记（它总在输出末尾），
 * fullChars 始终是真实总长度，截断由 dropped 计数贯通到结果层。
 */
function makeCollector(cap: number): { push(chunk: string): void; value(): { text: string; fullChars: number } } {
  const headCap = Math.max(1, Math.floor(cap * 0.6));
  const tailCap = Math.max(1, cap - headCap);
  let head = "";
  let tail = "";
  let fullChars = 0;
  return {
    push(chunk: string): void {
      const s = typeof chunk === "string" ? chunk : String(chunk);
      if (s.length === 0) return;
      fullChars += s.length;
      let rest = s;
      if (head.length < headCap) {
        const take = Math.min(headCap - head.length, rest.length);
        head += rest.slice(0, take);
        rest = rest.slice(take);
      }
      if (rest.length > 0) {
        const merged = tail + rest;
        tail = merged.length > tailCap ? merged.slice(merged.length - tailCap) : merged;
      }
    },
    value(): { text: string; fullChars: number } {
      return { text: head + tail, fullChars };
    },
  };
}

/** runner 环境钉住项：只控制会改变产物位置 / AST 并发的两个官方 env。 */
export interface GraphifyRunnerEnvOptions {
  /** 产物目录名（GRAPHIFY_OUT；默认 graphify-out）。 */
  graphDirName?: string;
  /** AST worker 上限（GRAPHIFY_MAX_WORKERS；默认 MAX_WORKERS_DEFAULT，夹到 1–2）。 */
  maxWorkers?: number;
}

/**
 * 构造交给 CLI 子进程的环境变量：继承 process.env，钉住两个官方 env，并**删除**强制重建开关。
 *
 * 为什么必须钉（0.9.123 源码证据）：
 *   - GRAPHIFY_OUT（paths.py）：接受绝对路径或任意相对名。继承到就等于让 graph.json 落到
 *     workspace 之外，而本适配器的 graphPath 恒为 <workspace>/<graphDir>/graph.json。
 *   - GRAPHIFY_MAX_WORKERS（extract.py 的 _default_max_workers）：`graphify update` 没有
 *     --max-workers flag，也不持久化 worker 数，AST 抽取只读这个 env；extract 的
 *     --max-workers 也是写同一个 env。钉住它才能让 build 与 incremental 两阶段都受限。
 *
 * 为什么必须删 GRAPHIFY_FORCE（官方 0.9.123 的强制重建开关）：
 *   update / extract 会把这个环境变量当作「跳过 SHA 增量缓存、强制全量重建」的真值开关
 *   （只要存在且非空即视为开启）。父进程一旦带着它（用户手工 export、CI 模板、外层工具链），
 *   本适配器每次增量 update 都会退化成全量重建：既违背「只做低负载增量」的设计前提，
 *   又让 refresh 超时时间瞬间不够用。子进程不该被动继承这个意志，所以这里把键**彻底删掉**——
 *   删除在任何取值语义（"1" / "true" / "0"）下都等价于「不强制」，比置 "0"/"false" 更稳。
 */
export function buildRunnerEnv(options: GraphifyRunnerEnvOptions = {}): NodeJS.ProcessEnv {
  const graphDirName = typeof options.graphDirName === "string" && options.graphDirName.trim().length > 0
    ? options.graphDirName.trim()
    : GRAPH_DIR_DEFAULT;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GRAPHIFY_OUT: graphDirName,
    GRAPHIFY_MAX_WORKERS: String(clampWorkers(options.maxWorkers ?? MAX_WORKERS_DEFAULT)),
  };
  // 不继承父进程的强制重建意图：本适配器只在调用方显式 refresh 时建图，绝不隐式 force。
  delete env.GRAPHIFY_FORCE;
  return env;
}

/**
 * 默认执行器：`spawn(command, args, { cwd, env, shell: false, stdio: ["ignore","pipe","pipe"] })`。
 *
 * env 由 buildRunnerEnv 钉住 GRAPHIFY_OUT / GRAPHIFY_MAX_WORKERS 并删除 GRAPHIFY_FORCE
 * （其余原样继承，PATH 等不能丢）；理由见 buildRunnerEnv 的注释。
 * stdin 固定 ignore → 任何交互式提示都读不到输入，天然非交互（不会挂住）。
 * 终止：Windows 用 `taskkill /PID <pid> /T /F` 杀整棵进程树（父进程退出不代表 AST worker 退出），
 * 其他平台先 SIGTERM、2 秒后 SIGKILL；两种路径都在 kill 后设一个等待 close 的硬期限，
 * 避免后代进程继承管道拖住 close 让超时永远不返回。终止幂等，重复调用无副作用。
 */
export function createDefaultRunner(envOptions: GraphifyRunnerEnvOptions = {}): GraphifyRunner {
  const env = buildRunnerEnv(envOptions);
  return (request: GraphifyRunnerRequest): Promise<GraphifyRunnerResult> =>
    new Promise<GraphifyRunnerResult>((resolvePromise) => {
      const startedAt = Date.now();
      const cap = Math.max(200, Math.floor(request.maxOutputChars) || MAX_OUTPUT_CHARS_DEFAULT);
      const stdout = makeCollector(cap);
      const stderr = makeCollector(Math.max(100, Math.floor(cap / 2)));
      let settled = false;
      let timedOut = false;
      let cancelled = false;
      let terminateIssued = false;
      let forceIssued = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let hardTimer: ReturnType<typeof setTimeout> | undefined;
      let child: ChildProcess | undefined;

      const snapshot = (): {
        stdout: string;
        stderr: string;
        droppedStdoutChars: number;
        droppedStderrChars: number;
      } => {
        const out = stdout.value();
        const err = stderr.value();
        return {
          stdout: out.text,
          stderr: err.text,
          droppedStdoutChars: Math.max(0, out.fullChars - out.text.length),
          droppedStderrChars: Math.max(0, err.fullChars - err.text.length),
        };
      };

      const finish = (result: GraphifyRunnerResult): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (hardTimer !== undefined) clearTimeout(hardTimer);
        // 后代进程可能仍持有管道：显式销毁流，别让 close 被吊住。
        try {
          child?.stdout?.destroy();
          child?.stderr?.destroy();
        } catch {
          /* ignore */
        }
        resolvePromise(result);
      };

      const killTree = (force: boolean): void => {
        if (!child) return;
        if (process.platform === "win32") {
          const pid = child.pid;
          if (typeof pid !== "number" || pid <= 0) return;
          try {
            const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
              // 不经 shell：argv 直传；stdio ignore 保证不会因为管道拖住父进程。
              shell: false,
              windowsHide: true,
              stdio: "ignore",
            });
            killer.on("error", () => {
              /* taskkill 不可用或进程已退出：忽略（终止是幂等的） */
            });
            if (typeof killer.unref === "function") killer.unref();
          } catch {
            /* 进程已退出：忽略 */
          }
          return;
        }
        // 非 Windows：先按**进程组**终止。spawn 时 detached=true 让子进程自成一组，
        // 负 pid 一次性覆盖它派生的孙进程（AST worker）；只 kill 直接子进程时父进程退出、
        // 孙进程仍在跑——这条在 Linux CI 上真实发生过。
        const pid = child.pid;
        if (typeof pid === "number" && pid > 0) {
          try {
            process.kill(-pid, force ? "SIGKILL" : "SIGTERM");
            return;
          } catch {
            /* 组不存在或已退出：回退到单进程终止（幂等，不报错） */
          }
        }
        try {
          child.kill(force ? "SIGKILL" : "SIGTERM");
        } catch {
          /* 进程可能已退出 */
        }
      };

      const armCloseDeadline = (): void => {
        if (hardTimer !== undefined) return;
        hardTimer = setTimeout(() => {
          finish({
            code: null,
            signal: null,
            ...snapshot(),
            timedOut,
            durationMs: Date.now() - startedAt,
            errorMessage: timedOut
              ? "超时后强制结束（后代进程可能仍持有管道）"
              : cancelled
                ? "已取消（后代进程可能仍持有管道）"
                : "进程结束等待超过硬期限",
          });
        }, KILL_CLOSE_DEADLINE_MS_DEFAULT);
        if (typeof hardTimer.unref === "function") hardTimer.unref();
      };

      const kill = (): void => {
        cancelled = true;
        if (!child) return;
        if (!terminateIssued) {
          terminateIssued = true;
          killTree(false);
        }
        // Windows：taskkill /F 已是强杀，不需要二次升级；其他平台 2 秒后 SIGKILL。
        if (process.platform !== "win32" && !forceIssued) {
          killTimer = setTimeout(() => {
            if (forceIssued) return;
            forceIssued = true;
            killTree(true);
          }, 2_000);
          if (typeof killTimer.unref === "function") killTimer.unref();
        }
        armCloseDeadline();
      };

      request.onCancel(kill);

      try {
        child = spawn(request.command, request.args, {
          cwd: request.cwd,
          env,
          shell: false,
          windowsHide: true,
          // 非 Windows 建立独立进程组（setsid）：超时/取消时能整组终止派生出的孙进程，
          // 见 killTree 里的 `process.kill(-pid)`。Windows 走 taskkill /T，不需要 detached。
          detached: process.platform !== "win32",
          // 固定非交互：不给任何提示留 stdin。
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        finish({
          code: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          durationMs: Date.now() - startedAt,
          ...(typeof code === "string" ? { errorCode: code } : {}),
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return;
      }

      child.stdout?.on("data", (chunk: Buffer | string) => stdout.push(chunk.toString()));
      child.stderr?.on("data", (chunk: Buffer | string) => stderr.push(chunk.toString()));

      child.on("error", (error: NodeJS.ErrnoException) => {
        finish({
          code: null,
          ...snapshot(),
          timedOut: false,
          durationMs: Date.now() - startedAt,
          ...(typeof error?.code === "string" ? { errorCode: error.code } : {}),
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      });

      child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
        finish({
          code,
          signal: signal ?? null,
          ...snapshot(),
          timedOut,
          durationMs: Date.now() - startedAt,
          ...(cancelled && code === null && !timedOut ? { errorMessage: "已取消（dispose / 生命周期结束）" } : {}),
        });
      });

      timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, Math.max(1, Math.floor(request.timeoutMs)));
      if (typeof timer.unref === "function") timer.unref();
    });
}

// ---------------------------------------------------------------------------
// 内部状态
// ---------------------------------------------------------------------------

interface WorkspaceState {
  workspace: string;
  graphDir: string;
  graphPath: string;
  cliAvailable: GraphifyCliAvailability;
  /** 本管理器最后一次成功 refresh 的时刻。 */
  verifiedAtMs?: number;
  /** refresh 成功时的图指纹；指纹变了就说明被人改过，不能再宣称「已验证」。 */
  verifiedFingerprint?: string;
  inFlight?: Promise<GraphifyRefreshResult>;
  pending: number;
  /** 图代次：每次 refresh 开始即 +1，query 用它判断结果是否跨了一次刷新。 */
  generation: number;
  /** 该 workspace 是否有刷新占位（排队/等待活跃 query/执行中）：为真时拒绝新 query。 */
  refreshPending: boolean;
  /** 正在跑查询进程的数量（refresh 要等它清零）。 */
  activeQueries: number;
  /** 等活跃 query 结束的 waiters（refresh 用）。 */
  drainWaiters: Array<(reason: "ok" | "disposed" | "timeout") => void>;
}

interface QueryCacheEntry {
  fingerprint: string;
  result: GraphifyQueryResult;
}

// ---------------------------------------------------------------------------
// 管理器
// ---------------------------------------------------------------------------

/**
 * Graphify 管理器：按真实 workspace 目录分区，共享 single-flight 刷新与查询缓存。
 *
 * 生命周期：构造后即可用；`dispose()` 会 kill 在途子进程、清空缓存与队列，
 * 之后所有调用返回 disposed，不再 spawn 任何进程。
 */
export class GraphifyManager {
  private readonly cli: string;
  private readonly runner: GraphifyRunner;
  private readonly graphDirName: string;
  private readonly graphFileName: string;
  private readonly maxWorkers: number;
  private readonly maxOutputChars: number;
  private readonly diagnosticChars: number;
  private readonly queryTimeoutMs: number;
  private readonly refreshTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly maxConcurrentBuilds: number;
  private readonly maxQueuedRefreshes: number;
  private readonly maxCacheEntries: number;
  private readonly maxConcurrentQueries: number;
  private readonly maxQueuedQueries: number;
  private readonly queryQueueWaitMs: number;
  private readonly refreshDrainTimeoutMs: number;
  private readonly now: () => number;
  private readonly statFile: (path: string) => Promise<GraphifyStatInfo | undefined>;
  private readonly resolveWorkspace: (workspace: string) => string;

  private readonly states = new Map<string, WorkspaceState>();
  private readonly queryCache = new Map<string, QueryCacheEntry>();
  /** 在途查询合并表：workspace + query + budget + 图代次 + 指纹 → 同一个 promise。 */
  private readonly queryInFlight = new Map<string, Promise<GraphifyQueryResult>>();
  /** 等并发槽位的查询等待者（有界 + 有超时 + dispose 可唤醒）。 */
  private queryWaiters: Array<{
    resolve: (reason: "granted" | "timeout" | "disposed") => void;
    timer?: ReturnType<typeof setTimeout>;
  }> = [];
  private readonly activeCancels = new Set<() => void>();
  private activeBuilds = 0;
  private activeQuerySlots = 0;
  private buildWaiters: Array<() => void> = [];
  private disposed = false;

  constructor(options: GraphifyManagerOptions = {}) {
    this.cli = typeof options.cli === "string" && options.cli.trim().length > 0 ? options.cli.trim() : GRAPHIFY_CLI_DEFAULT;
    this.graphDirName = (options.graphDirName ?? GRAPH_DIR_DEFAULT).trim() || GRAPH_DIR_DEFAULT;
    this.graphFileName = (options.graphFileName ?? GRAPH_FILE_DEFAULT).trim() || GRAPH_FILE_DEFAULT;
    this.maxWorkers = clampWorkers(options.maxWorkers);
    this.maxOutputChars = Number.isFinite(options.maxOutputChars) && (options.maxOutputChars as number) > 0
      ? Math.floor(options.maxOutputChars as number)
      : MAX_OUTPUT_CHARS_DEFAULT;
    this.diagnosticChars = Number.isFinite(options.diagnosticChars) && (options.diagnosticChars as number) > 0
      ? Math.floor(options.diagnosticChars as number)
      : DIAGNOSTIC_CHARS_DEFAULT;
    this.queryTimeoutMs = Number.isFinite(options.queryTimeoutMs) && (options.queryTimeoutMs as number) > 0
      ? Math.floor(options.queryTimeoutMs as number)
      : QUERY_TIMEOUT_MS_DEFAULT;
    this.refreshTimeoutMs = Number.isFinite(options.refreshTimeoutMs) && (options.refreshTimeoutMs as number) > 0
      ? Math.floor(options.refreshTimeoutMs as number)
      : REFRESH_TIMEOUT_MS_DEFAULT;
    this.probeTimeoutMs = Number.isFinite(options.probeTimeoutMs) && (options.probeTimeoutMs as number) > 0
      ? Math.floor(options.probeTimeoutMs as number)
      : PROBE_TIMEOUT_MS_DEFAULT;
    this.maxConcurrentBuilds = Number.isFinite(options.maxConcurrentBuilds) && (options.maxConcurrentBuilds as number) > 0
      ? Math.floor(options.maxConcurrentBuilds as number)
      : MAX_CONCURRENT_BUILDS_DEFAULT;
    this.maxQueuedRefreshes = Number.isFinite(options.maxQueuedRefreshes) && (options.maxQueuedRefreshes as number) >= 0
      ? Math.floor(options.maxQueuedRefreshes as number)
      : MAX_QUEUED_REFRESHES_DEFAULT;
    this.maxCacheEntries = Number.isFinite(options.maxCacheEntries) && (options.maxCacheEntries as number) > 0
      ? Math.floor(options.maxCacheEntries as number)
      : MAX_CACHE_ENTRIES_DEFAULT;
    // 0 = 不限制（默认）：显式给正整数才启用有界队列限流。
    this.maxConcurrentQueries = normalizeMaxConcurrentQueries(options.maxConcurrentQueries);
    this.maxQueuedQueries = Number.isFinite(options.maxQueuedQueries) && (options.maxQueuedQueries as number) >= 0
      ? Math.floor(options.maxQueuedQueries as number)
      : MAX_QUEUED_QUERIES_DEFAULT;
    this.queryQueueWaitMs = Number.isFinite(options.queryQueueWaitMs) && (options.queryQueueWaitMs as number) > 0
      ? Math.floor(options.queryQueueWaitMs as number)
      : QUERY_QUEUE_WAIT_MS_DEFAULT;
    this.refreshDrainTimeoutMs = Number.isFinite(options.refreshDrainTimeoutMs) && (options.refreshDrainTimeoutMs as number) > 0
      ? Math.floor(options.refreshDrainTimeoutMs as number)
      : this.queryTimeoutMs + 5_000;
    this.now = options.now ?? (() => Date.now());
    this.statFile = options.statFile ?? defaultStatFile;
    this.resolveWorkspace = options.resolveWorkspace ?? defaultResolveWorkspace;
    // runner 放在最后构造：它要读已归一化的 graphDirName / maxWorkers，把这两项钉进
    // 子进程 env（GRAPHIFY_OUT / GRAPHIFY_MAX_WORKERS）；放前面会读到 undefined。
    this.runner = options.runner ?? createDefaultRunner({ graphDirName: this.graphDirName, maxWorkers: this.maxWorkers });
  }

  /** 是否已 dispose。 */
  isDisposed(): boolean {
    return this.disposed;
  }

  /** 已登记的 workspace 数（诊断用）。 */
  workspaceCount(): number {
    return this.states.size;
  }

  /** 查询缓存条目数。 */
  cacheSize(): number {
    return this.queryCache.size;
  }

  /** 取（或惰性创建）某真实 workspace 的状态分区。 */
  private stateFor(workspace: string): WorkspaceState {
    const existing = this.states.get(workspace);
    if (existing) return existing;
    const graphDir = join(workspace, this.graphDirName);
    const created: WorkspaceState = {
      workspace,
      graphDir,
      graphPath: join(graphDir, this.graphFileName),
      cliAvailable: "unknown",
      pending: 0,
      generation: 0,
      refreshPending: false,
      activeQueries: 0,
      drainWaiters: [],
    };
    this.states.set(workspace, created);
    return created;
  }

  private resolve(workspace: string): string {
    const raw = typeof workspace === "string" ? workspace.trim() : "";
    if (raw.length === 0) return "";
    try {
      return this.resolveWorkspace(raw);
    } catch {
      return resolvePath(raw);
    }
  }

  private async graphMeta(state: WorkspaceState): Promise<GraphifyGraphMeta | undefined> {
    const info = await this.statFile(state.graphPath);
    if (!info) return undefined;
    return {
      path: state.graphPath,
      mtimeMs: info.mtimeMs,
      size: info.size,
      ageMs: Math.max(0, this.now() - info.mtimeMs),
      fingerprint: fingerprintOf(info),
    };
  }

  /** 跑一次 CLI：登记取消钩子、记录 CLI 可用性。 */
  private async exec(
    state: WorkspaceState,
    args: string[],
    timeoutMs: number,
  ): Promise<GraphifyRunnerResult> {
    let cancel: (() => void) | undefined;
    const request: GraphifyRunnerRequest = {
      command: this.cli,
      args,
      cwd: state.workspace,
      timeoutMs,
      maxOutputChars: this.maxOutputChars,
      onCancel: (fn: () => void) => {
        cancel = fn;
        this.activeCancels.add(fn);
      },
    };
    try {
      const result = await this.runner(request);
      if (result.errorCode === "ENOENT") state.cliAvailable = "no";
      else if (result.errorCode === undefined) state.cliAvailable = "yes";
      return result;
    } catch (error) {
      return {
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 0,
        errorCode: "RUNNER_THREW",
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (cancel) this.activeCancels.delete(cancel);
    }
  }

  // -- status -------------------------------------------------------------

  /**
   * 只读状态：一次 stat，不 spawn、不建目录、不做任何写操作。
   *
   * 注意 freshness 语义：仅有索引只报 `index-only`，**不得**据此宣称内容最新。
   */
  async status(workspace: string): Promise<GraphifyStatusResult> {
    const startedAt = this.now();
    const resolved = this.resolve(workspace);
    if (this.disposed) {
      return {
        ok: false,
        state: "disposed",
        workspace: resolved,
        graphPath: "",
        graphDir: "",
        cli: this.cli,
        cliAvailable: "unknown",
        freshness: "unknown",
        building: false,
        pendingRefreshes: 0,
        cacheEntries: this.queryCache.size,
        message: "Graphify 管理器已 dispose，不再提供查询。",
        elapsedMs: this.now() - startedAt,
      };
    }
    if (resolved.length === 0) {
      return {
        ok: false,
        state: "error",
        workspace: "",
        graphPath: "",
        graphDir: "",
        cli: this.cli,
        cliAvailable: "unknown",
        freshness: "unknown",
        building: false,
        pendingRefreshes: 0,
        cacheEntries: this.queryCache.size,
        message: "缺少 workspace 目录参数。",
        elapsedMs: this.now() - startedAt,
      };
    }
    const state = this.stateFor(resolved);
    const meta = await this.graphMeta(state);
    const verifiedFingerprint = state.verifiedFingerprint;
    const freshness: GraphifyFreshness = !meta
      ? "unknown"
      : verifiedFingerprint !== undefined && verifiedFingerprint === meta.fingerprint
        ? "verified-by-refresh"
        : "index-only";
    const elapsedMs = this.now() - startedAt;
    if (!meta) {
      return {
        ok: false,
        state: "missing-index",
        workspace: resolved,
        graphPath: state.graphPath,
        graphDir: state.graphDir,
        cli: this.cli,
        cliAvailable: state.cliAvailable,
        freshness,
        building: state.inFlight !== undefined,
        pendingRefreshes: state.pending,
        cacheEntries: this.queryCache.size,
        message: "该 workspace 尚无 " + this.graphDirName + "/" + this.graphFileName + "（索引不存在）。查询不会自动建图。",
        hint: "需要图能力时显式 refresh（graphify extract . --code-only）；否则" + NATIVE_FALLBACK_HINT,
        elapsedMs,
      };
    }
    return {
      ok: true,
      state: "ready",
      workspace: resolved,
      graphPath: state.graphPath,
      graphDir: state.graphDir,
      cli: this.cli,
      cliAvailable: state.cliAvailable,
      index: meta,
      freshness,
      ...(state.verifiedAtMs === undefined ? {} : { verifiedAtMs: state.verifiedAtMs }),
      building: state.inFlight !== undefined,
      pendingRefreshes: state.pending,
      cacheEntries: this.queryCache.size,
      message:
        "索引存在（mtime " + new Date(meta.mtimeMs).toISOString() + "，size " + meta.size + "）"
        + (freshness === "verified-by-refresh"
          ? "，本进程最近一次 refresh 已确认该指纹。"
          : "，但**不保证内容最新**——索引存在 ≠ 内容最新，需要最新事实时请显式 refresh。"),
      elapsedMs,
    };
  }

  // -- query --------------------------------------------------------------

  /**
   * 只读查询：图不存在直接返回 missing-index，绝不自动建图 / 建目录 / 装依赖。
   *
   * @param input workspace + query + 可选遍历预算
   * @returns 受预算限制的文本 + 小元信息
   */
  async query(input: GraphifyQueryInput): Promise<GraphifyQueryResult> {
    const startedAt = this.now();
    const resolved = this.resolve(input?.workspace ?? "");
    const queryText = typeof input?.query === "string" ? input.query.trim() : "";
    const budget = clampBudget(input?.budget);
    const base = {
      workspace: resolved,
      graphPath: resolved.length > 0 ? join(resolved, this.graphDirName, this.graphFileName) : "",
      query: queryText.slice(0, MAX_QUERY_CHARS),
      budget,
      text: "",
      truncated: false,
      fullChars: 0,
      keptChars: 0,
      cliTruncated: false,
      cached: false,
      exitCode: null as number | null,
    };

    if (this.disposed) {
      return {
        ...base,
        ok: false,
        state: "disposed",
        elapsedMs: this.now() - startedAt,
        message: "Graphify 管理器已 dispose，查询被拒绝。",
        hint: NATIVE_FALLBACK_HINT,
      };
    }
    if (resolved.length === 0 || queryText.length === 0) {
      return {
        ...base,
        ok: false,
        state: "invalid-input",
        elapsedMs: this.now() - startedAt,
        message: "需要非空的 workspace 与 query。",
      };
    }

    const state = this.stateFor(resolved);
    // 刷新占位（排队 / 等活跃 query / 执行中）期间**不读图**：graph.json 不是原子替换，
    // 读到半图会产生错误结论。这里是同步判定：不排队，直接拒绝（刷新是秒级到分钟级，重试成本低）。
    if (state.refreshPending) {
      return {
        ...base,
        ok: false,
        state: "building",
        elapsedMs: this.now() - startedAt,
        message: "该工程正在刷新索引（图可能处于半写状态），本次查询已跳过。",
        hint: "索引刷新是秒级到分钟级操作：稍后重试即可；期间" + NATIVE_FALLBACK_HINT,
      };
    }

    // 登记活跃 query：refresh 必须等这些查询进程退出后才允许写入同一 graph.json。
    // 登记与上面的 refreshPending 判定在同一个同步片段里，不存在「检查通过后又插进刷新」的窗口。
    state.activeQueries += 1;
    try {
      const meta = await this.graphMeta(state);
      if (!meta) {
        return {
          ...base,
          ok: false,
          state: "missing-index",
          elapsedMs: this.now() - startedAt,
          message: "没有可用索引：" + state.graphPath + " 不存在。查询路径不会自动建图。",
          hint: "要让该 workspace 具备图查询，请先显式 refresh；在此之前" + NATIVE_FALLBACK_HINT,
        };
      }
      if (this.disposed) {
        return {
          ...base,
          ok: false,
          state: "disposed",
          elapsedMs: this.now() - startedAt,
          message: "Graphify 管理器已 dispose，查询被拒绝。",
          hint: NATIVE_FALLBACK_HINT,
        };
      }
      // stat 期间（await）刷新可能已经开始：再复核一次，别在半图上启动 CLI。
      if (state.refreshPending) {
        return {
          ...base,
          ok: false,
          state: "building",
          elapsedMs: this.now() - startedAt,
          message: "该工程正在刷新索引（图可能处于半写状态），本次查询已跳过。",
          hint: "索引刷新是秒级到分钟级操作：稍后重试即可；期间" + NATIVE_FALLBACK_HINT,
        };
      }

      const fingerprint = meta.fingerprint;
      const graphRef = { mtimeMs: meta.mtimeMs, size: meta.size, fingerprint };
      const generation = state.generation;
      const cacheKey = resolved + "\u0000" + base.query + "\u0000" + String(budget) + "\u0000" + String(generation);
      const hit = this.cacheGet(cacheKey, fingerprint);
      if (hit) {
        return { ...hit, cached: true, elapsedMs: this.now() - startedAt };
      }
      // 同 workspace + query + 预算 + 图代次 + 指纹的在途查询合并为一个进程。
      const existing = this.queryInFlight.get(cacheKey);
      if (existing) {
        const merged = await existing;
        return { ...merged, elapsedMs: this.now() - startedAt };
      }
      const task = this.runQuery(state, base, cacheKey, graphRef, fingerprint, generation, startedAt);
      this.queryInFlight.set(cacheKey, task);
      try {
        return await task;
      } finally {
        if (this.queryInFlight.get(cacheKey) === task) this.queryInFlight.delete(cacheKey);
      }
    } finally {
      this.releaseActiveQuery(state);
    }
  }

  /** 活跃 query 计数 -1；清零时唤醒等待中的 refresh（本 workspace 独立，互不影响）。 */
  private releaseActiveQuery(state: WorkspaceState): void {
    state.activeQueries = Math.max(0, state.activeQueries - 1);
    if (state.activeQueries > 0) return;
    const waiters = state.drainWaiters;
    state.drainWaiters = [];
    for (const waiter of waiters) {
      try {
        waiter("ok");
      } catch {
        /* 唤醒失败不影响计数 */
      }
    }
  }

  /** 等本 workspace 的活跃 query 全部退出；带超时与 dispose 兜底，避免死锁。 */
  private waitActiveQueries(state: WorkspaceState): Promise<"ok" | "disposed" | "timeout"> {
    if (state.activeQueries === 0) return Promise.resolve("ok");
    return new Promise<"ok" | "disposed" | "timeout">((resolveWait) => {
      let settled = false;
      const waiter = (reason: "ok" | "disposed" | "timeout"): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveWait(reason);
      };
      const timer = setTimeout(() => {
        const index = state.drainWaiters.indexOf(waiter);
        if (index >= 0) state.drainWaiters.splice(index, 1);
        waiter("timeout");
      }, this.refreshDrainTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      state.drainWaiters.push(waiter);
    });
  }

  /**
   * 申请全局查询并发槽位：0 = 不限制（直接授予，永不排队）；>0 = 有界队列 + 等待超时 +
   * dispose 唤醒（等待者一定有结果）。
   */
  private acquireQuerySlot(): Promise<"granted" | "timeout" | "disposed"> {
    if (this.disposed) return Promise.resolve("disposed");
    // 不限制：distinct query 一律立即启动。不递增等待者、不查 maxQueuedQueries，
    // 因此默认配置下不可能出现「并发已满 / 队列已满」的 busy 拒绝。
    if (this.maxConcurrentQueries <= 0) {
      this.activeQuerySlots += 1;
      return Promise.resolve("granted");
    }
    if (this.queryWaiters.length === 0 && this.activeQuerySlots < this.maxConcurrentQueries) {
      this.activeQuerySlots += 1;
      return Promise.resolve("granted");
    }
    if (this.queryWaiters.length >= this.maxQueuedQueries) return Promise.resolve("timeout");
    return new Promise<"granted" | "timeout" | "disposed">((resolveSlot) => {
      let settled = false;
      const entry: {
        resolve: (reason: "granted" | "timeout" | "disposed") => void;
        timer?: ReturnType<typeof setTimeout>;
      } = {
        resolve: (reason) => {
          if (settled) return;
          settled = true;
          if (entry.timer !== undefined) clearTimeout(entry.timer);
          resolveSlot(reason);
        },
      };
      const timer = setTimeout(() => {
        const index = this.queryWaiters.indexOf(entry);
        if (index >= 0) this.queryWaiters.splice(index, 1);
        entry.resolve("timeout");
      }, this.queryQueueWaitMs);
      if (typeof timer.unref === "function") timer.unref();
      entry.timer = timer;
      this.queryWaiters.push(entry);
    });
  }

  private releaseQuerySlot(): void {
    const next = this.queryWaiters.shift();
    if (next) {
      // 槽位直接移交，activeQuerySlots 保持不变。
      next.resolve("granted");
      return;
    }
    this.activeQuerySlots = Math.max(0, this.activeQuerySlots - 1);
  }

  /** 真正的查询执行（已合并 / 已限流之后）：持槽位跑 CLI，结束前复核图代次。 */
  private async runQuery(
    state: WorkspaceState,
    base: Omit<GraphifyQueryResult, "ok" | "state" | "elapsedMs" | "message">,
    cacheKey: string,
    graphRef: { mtimeMs: number; size: number; fingerprint: string },
    fingerprint: string,
    generation: number,
    startedAt: number,
  ): Promise<GraphifyQueryResult> {
    const budget = base.budget;
    const slot = await this.acquireQuerySlot();
    if (slot === "disposed") {
      return {
        ...base,
        ok: false,
        state: "disposed",
        elapsedMs: this.now() - startedAt,
        message: "Graphify 管理器已 dispose，查询被拒绝。",
        hint: NATIVE_FALLBACK_HINT,
      };
    }
    if (slot === "timeout") {
      return {
        ...base,
        ok: false,
        state: "busy",
        elapsedMs: this.now() - startedAt,
        message:
          "查询并发已满（上限 " + this.maxConcurrentQueries + "，排队上限 " + this.maxQueuedQueries + "），本次查询未启动。",
        hint: "稍后重试（并发峰值来自多子代理同时查询）；期间" + NATIVE_FALLBACK_HINT,
      };
    }
    try {
      if (this.disposed) {
        return {
          ...base,
          ok: false,
          state: "disposed",
          elapsedMs: this.now() - startedAt,
          message: "Graphify 管理器已 dispose，查询被拒绝。",
          hint: NATIVE_FALLBACK_HINT,
        };
      }
      // 拿到槽位期间刷新可能已开始：绝不在半图上跑 CLI。
      if (state.refreshPending) {
        return {
          ...base,
          ok: false,
          state: "building",
          elapsedMs: this.now() - startedAt,
          message: "该工程正在刷新索引（图可能处于半写状态），本次查询已跳过。",
          hint: "索引刷新是秒级到分钟级操作：稍后重试即可；期间" + NATIVE_FALLBACK_HINT,
        };
      }

    const result = await this.exec(state, buildQueryArgs(base.query, budget, state.graphPath), this.queryTimeoutMs);
    const elapsedMs = this.now() - startedAt;
    const cliTruncated = /(^|\n)\s*TRUNCATED\b/i.test(result.stdout) || /(^|\n)\s*TRUNCATED\b/i.test(result.stderr);

    if (result.timedOut) {
      return {
        ...base,
        ok: false,
        state: "timeout",
        exitCode: result.code,
        elapsedMs,
        graph: graphRef,
        text: clampOutput(diagnosticTail(result.stderr, this.diagnosticChars), this.maxOutputChars).text,
        message: "查询超时（" + this.queryTimeoutMs + "ms）已终止。",
        hint: "缩小问题范围（更具体的符号名）后重试；或" + NATIVE_FALLBACK_HINT,
      };
    }
    if (result.errorCode === "ENOENT") {
      return {
        ...base,
        ok: false,
        state: "missing-cli",
        exitCode: null,
        elapsedMs,
        graph: graphRef,
        message: "找不到 graphify 可执行文件（" + this.cli + "），未安装或不在 PATH。",
        hint: "需要图能力时安装 npm 包 graphifyy（本适配器不会自行下载）；当前" + NATIVE_FALLBACK_HINT,
      };
    }
    if (result.errorCode !== undefined) {
      return {
        ...base,
        ok: false,
        state: "command-error",
        exitCode: null,
        elapsedMs,
        graph: graphRef,
        text: clampOutput(diagnosticTail(result.errorMessage ?? result.stderr, this.diagnosticChars), this.maxOutputChars).text,
        message: "无法启动 graphify（" + result.errorCode + "）。",
        hint: NATIVE_FALLBACK_HINT,
      };
    }

    const code = result.code;
    if (code === EXIT_AMBIGUOUS) {
      const candidates = parseCandidates(result.stdout, result.stderr);
      const clamped = mergeRunnerTruncation(
        clampOutput(result.stdout.trim(), this.maxOutputChars),
        result.droppedStdoutChars ?? 0,
      );
      return {
        ...base,
        ok: false,
        state: "ambiguous",
        exitCode: code,
        elapsedMs,
        graph: graphRef,
        text: clamped.text,
        truncated: clamped.truncated,
        fullChars: clamped.fullChars,
        keptChars: clamped.keptChars,
        ...(candidates.length > 0 ? { candidates } : {}),
        message: "查询有歧义（exit 3），命中多个候选：" + (candidates.slice(0, 5).join(" / ") || "见输出"),
        hint: "用更完整的限定名（如 文件:符号 或 包/模块.符号）重问一次；或" + NATIVE_FALLBACK_HINT,
      };
    }
    if (code === EXIT_NO_MATCH) {
      const clamped = mergeRunnerTruncation(
        clampOutput(result.stdout.trim(), this.maxOutputChars),
        result.droppedStdoutChars ?? 0,
      );
      return {
        ...base,
        ok: false,
        state: "no-match",
        exitCode: code,
        elapsedMs,
        graph: graphRef,
        text: clamped.text,
        truncated: clamped.truncated,
        fullChars: clamped.fullChars,
        keptChars: clamped.keptChars,
        message: "图中没有匹配项（exit 4）。注意：可能是符号真的不存在，也可能是索引过期。",
        hint: "先确认是否索引过期（必要时显式 refresh）；也可以" + NATIVE_FALLBACK_HINT,
      };
    }
    if (code !== EXIT_OK) {
      const diagnostic = diagnosticTail(
        [result.stderr.trim(), result.stdout.trim()].filter((s) => s.length > 0).join("\n"),
        this.diagnosticChars,
      );
      return {
        ...base,
        ok: false,
        state: "command-error",
        exitCode: code,
        elapsedMs,
        graph: graphRef,
        text: clampOutput(diagnostic, this.maxOutputChars).text,
        message: "graphify query 失败（exit " + String(code) + "）。",
        hint: looksLikeUnsupportedFlag(result.stdout, result.stderr)
          ? "该版本可能不支持当前参数（--budget / --graph）；请用 graphify --help 核对后升级 CLI。"
          : NATIVE_FALLBACK_HINT,
      };
    }

    // 默认 runner 采集时已按 maxOutputChars 保留头尾：把 dropped 计数并进来，
    // 否则真实截断会谎报 truncated=false / fullChars=上限。
    const clamped = mergeRunnerTruncation(
      clampOutput(result.stdout.trim(), this.maxOutputChars),
      result.droppedStdoutChars ?? 0,
    );
    const success: GraphifyQueryResult = {
      ...base,
      ok: true,
      state: "ok",
      exitCode: code,
      elapsedMs,
      graph: graphRef,
      text: clamped.text,
      truncated: clamped.truncated,
      fullChars: clamped.fullChars,
      keptChars: clamped.keptChars,
      cliTruncated,
      generation,
      message:
        "图查询完成（" + clamped.fullChars + " 字符"
        + (clamped.truncated ? "，本机裁剪到 " + this.maxOutputChars : "")
        + (cliTruncated ? "，CLI 标了 TRUNCATED（遍历预算 " + budget + " 不够）" : "")
        + "）。结果为纯图遍历文本，非全图。",
      ...(cliTruncated ? { hint: "结果被 CLI 截断：可提高 --budget 或缩小问题；" + NATIVE_FALLBACK_HINT } : {}),
    };
    // 入 cache 前复核图代次 + 指纹：查询期间被刷新/替换的结果绝不能回灌缓存。
    const after = await this.graphMeta(state);
    const sameGraph = after !== undefined && after.fingerprint === fingerprint && state.generation === generation;
    if (!sameGraph) {
      return {
        ...success,
        stale: true,
        message: success.message + "（注意：查询期间图已被刷新或替换，结果可能对应旧图，未写入缓存。）",
        hint: "刷新后重跑一次以获得与当前图一致的结论；" + (success.hint ?? NATIVE_FALLBACK_HINT),
      };
    }
    this.cachePut(cacheKey, { fingerprint, result: success });
    return success;
    } finally {
      this.releaseQuerySlot();
    }
  }

  // -- refresh ------------------------------------------------------------

  /**
   * 显式刷新：auto 有图走增量（update . --no-cluster）、无图走首次代码建图
   * （extract . --code-only --max-workers N）。
   *
   * 同一 workspace 的并发刷新 single-flight 合并为一个在途任务（避免多子代理重复建图）；
   * 跨 workspace 受 maxConcurrentBuilds 限流，排队等待计入 queuedMs。
   */
  async refresh(input: GraphifyRefreshInput): Promise<GraphifyRefreshResult> {
    const startedAt = this.now();
    const requestedMode: GraphifyRefreshMode = input?.mode === "build" || input?.mode === "incremental" ? input.mode : "auto";
    const resolved = this.resolve(input?.workspace ?? "");
    const emptyBase = {
      workspace: resolved,
      graphPath: resolved.length > 0 ? join(resolved, this.graphDirName, this.graphFileName) : "",
      requestedMode,
      coalesced: false,
      queuedMs: 0,
      exitCode: null as number | null,
    };
    if (this.disposed) {
      return {
        ...emptyBase,
        ok: false,
        state: "disposed",
        elapsedMs: this.now() - startedAt,
        message: "Graphify 管理器已 dispose，刷新被拒绝。",
      };
    }
    if (resolved.length === 0) {
      return {
        ...emptyBase,
        ok: false,
        state: "invalid-input",
        elapsedMs: this.now() - startedAt,
        message: "缺少 workspace 目录参数。",
      };
    }

    const state = this.stateFor(resolved);
    // single-flight：同 workspace 已有在途刷新 → 合并等待，绝不重复建图。
    if (state.inFlight) {
      const merged = await state.inFlight;
      return {
        ...merged,
        coalesced: true,
        elapsedMs: merged.elapsedMs + (this.now() - startedAt),
      };
    }
    if (this.buildWaiters.length >= this.maxQueuedRefreshes) {
      return {
        ...emptyBase,
        ok: false,
        state: "busy",
        elapsedMs: this.now() - startedAt,
        message: "建图队列已满（" + this.maxQueuedRefreshes + " 个等待中），请稍后重试。",
        hint: "同一 workspace 的并发刷新会被合并；不同 workspace 的建图串行执行以避免互相抢 CPU。",
      };
    }

    const task = this.beginRefresh(state, requestedMode, startedAt);
    state.inFlight = task;
    state.pending += 1;
    try {
      return await task;
    } finally {
      state.pending = Math.max(0, state.pending - 1);
      if (state.inFlight === task) state.inFlight = undefined;
      state.refreshPending = false;
    }
  }

  /**
   * 刷新占位的同步部分：先把 refreshPending 立起来（同 tick 内即生效，后续 query 立刻被拒），
   * 立即清掉本 workspace 的查询缓存与旧 verification（刷新失败也不许继续宣称「已验证」），
   * 再等本 workspace 的活跃 query 退出后才真正启动 CLI。等不到（超时 / dispose）返回 busy / disposed，
   * 绝不死锁：等待有硬上限，dispose 也会唤醒。
   */
  private beginRefresh(
    state: WorkspaceState,
    requestedMode: GraphifyRefreshMode,
    startedAt: number,
  ): Promise<GraphifyRefreshResult> {
    state.refreshPending = true;
    state.generation += 1;
    state.verifiedAtMs = undefined;
    state.verifiedFingerprint = undefined;
    this.invalidateCache(state.workspace);
    return (async (): Promise<GraphifyRefreshResult> => {
      const drained = await this.waitActiveQueries(state);
      if (drained === "disposed" || this.disposed) {
        return {
          workspace: state.workspace,
          graphPath: state.graphPath,
          requestedMode,
          coalesced: false,
          queuedMs: 0,
          exitCode: null,
          ok: false,
          state: "disposed",
          elapsedMs: this.now() - startedAt,
          message: "刷新等待活跃查询退出期间管理器被 dispose，已中止。",
        };
      }
      if (drained === "timeout") {
        return {
          workspace: state.workspace,
          graphPath: state.graphPath,
          requestedMode,
          coalesced: false,
          queuedMs: 0,
          exitCode: null,
          ok: false,
          state: "busy",
          elapsedMs: this.now() - startedAt,
          message:
            "本 workspace 还有查询在跑（等待 " + this.refreshDrainTimeoutMs + "ms 仍未退出），本次刷新未启动。",
          hint: "稍后重试；为避免读到半图，同一 workspace 的刷新必须等查询退出。",
        };
      }
      return this.runRefresh(state, requestedMode, startedAt);
    })();
  }

  private async acquireBuildSlot(): Promise<void> {
    if (this.buildWaiters.length === 0 && this.activeBuilds < this.maxConcurrentBuilds) {
      this.activeBuilds += 1;
      return;
    }
    await new Promise<void>((resolveWaiter) => {
      this.buildWaiters.push(resolveWaiter);
    });
    // 槽位由 release 直接移交，activeBuilds 保持不变。
  }

  private releaseBuildSlot(): void {
    const next = this.buildWaiters.shift();
    if (next) {
      next();
      return;
    }
    this.activeBuilds = Math.max(0, this.activeBuilds - 1);
  }

  private async runRefresh(
    state: WorkspaceState,
    requestedMode: GraphifyRefreshMode,
    startedAt: number,
  ): Promise<GraphifyRefreshResult> {
    const queuedAt = this.now();
    await this.acquireBuildSlot();
    const queuedMs = this.now() - queuedAt;
    const base = {
      workspace: state.workspace,
      graphPath: state.graphPath,
      requestedMode,
      coalesced: false,
      queuedMs,
    };
    try {
      if (this.disposed) {
        return {
          ...base,
          ok: false,
          state: "disposed",
          exitCode: null,
          elapsedMs: this.now() - startedAt,
          message: "刷新过程中管理器被 dispose，已中止。",
        };
      }
      const existing = await this.graphMeta(state);
      const operation: "build" | "incremental" =
        requestedMode === "build" ? "build" : requestedMode === "incremental" ? "incremental" : existing ? "incremental" : "build";
      const args = operation === "build" ? buildExtractArgs(this.maxWorkers) : buildUpdateArgs();
      const result = await this.exec(state, args, this.refreshTimeoutMs);
      const elapsedMs = this.now() - startedAt;
      const diagnostic = diagnosticTail(
        [result.stdout.trim(), result.stderr.trim()].filter((s) => s.length > 0).join("\n"),
        this.diagnosticChars,
      );

      if (this.disposed) {
        return {
          ...base,
          operation,
          ok: false,
          state: "disposed",
          exitCode: result.code,
          elapsedMs,
          message: "刷新被 dispose 中止。",
        };
      }
      if (result.timedOut) {
        return {
          ...base,
          operation,
          ok: false,
          state: "timeout",
          exitCode: result.code,
          elapsedMs,
          ...(diagnostic.length > 0 ? { diagnostic } : {}),
          message: "建图超时（" + this.refreshTimeoutMs + "ms）已终止：" + args.join(" "),
        };
      }
      if (result.errorCode === "ENOENT") {
        return {
          ...base,
          operation,
          ok: false,
          state: "missing-cli",
          exitCode: null,
          elapsedMs,
          message: "找不到 graphify 可执行文件（" + this.cli + "）。本适配器不会自行下载或安装依赖。",
          hint: "安装 npm 包 graphifyy 后重试；在此之前" + NATIVE_FALLBACK_HINT,
        };
      }
      if (result.errorCode !== undefined) {
        return {
          ...base,
          operation,
          ok: false,
          state: "command-error",
          exitCode: null,
          elapsedMs,
          ...(diagnostic.length > 0 ? { diagnostic } : {}),
          message: "无法启动 graphify（" + result.errorCode + "）：" + (result.errorMessage ?? ""),
        };
      }
      if (result.code !== EXIT_OK) {
        const unsupported = looksLikeUnsupportedFlag(result.stdout, result.stderr);
        return {
          ...base,
          operation,
          ok: false,
          state: unsupported ? "unsupported-flag" : "command-error",
          exitCode: result.code,
          elapsedMs,
          ...(diagnostic.length > 0 ? { diagnostic } : {}),
          message: unsupported
            ? "该 graphify 版本不认识本次参数（" + args.join(" ") + "），exit " + String(result.code) + "。"
            : "graphify " + (operation === "build" ? "extract" : "update") + " 失败（exit " + String(result.code) + "）。",
          hint: unsupported
            ? "本适配器不会为了「跑通」自动去掉 --code-only 回退到含 LLM 的语义提取，也不会自动加 --force；"
              + "请用 graphify --help 核对该版本参数并升级 CLI（包 graphifyy）。"
            : "先看 diagnostic 尾巴定位；期间" + NATIVE_FALLBACK_HINT,
        };
      }

      const after = await this.graphMeta(state);
      if (!after) {
        return {
          ...base,
          operation,
          ok: false,
          state: "no-index-created",
          exitCode: result.code,
          elapsedMs,
          ...(diagnostic.length > 0 ? { diagnostic } : {}),
          message: "CLI 退出 0，但 " + state.graphPath + " 仍不存在（可能该版本把图写到别处，或工作区没有可抽取的代码）。",
          hint: "用 graphify --help 核对输出目录约定；在此期间" + NATIVE_FALLBACK_HINT,
        };
      }
      state.verifiedAtMs = this.now();
      state.verifiedFingerprint = after.fingerprint;
      // 图变了：旧查询缓存一律失效。
      this.invalidateCache(state.workspace);
      return {
        ...base,
        operation,
        ok: true,
        state: operation === "build" ? "built" : "updated",
        exitCode: result.code,
        elapsedMs,
        graph: { mtimeMs: after.mtimeMs, size: after.size, fingerprint: after.fingerprint },
        message:
          (operation === "build" ? "已完成首次代码建图" : "已完成增量更新")
          + "（" + args.join(" ") + "），图：" + state.graphPath
          + "（" + after.size + " 字节，mtime " + new Date(after.mtimeMs).toISOString() + "）。",
      };
    } finally {
      this.releaseBuildSlot();
    }
  }

  // -- probe（只读） -------------------------------------------------------

  /** 只读探测 CLI 版本 / 帮助（不写盘、不建图）。 */
  async probe(input: GraphifyProbeInput): Promise<GraphifyProbeResult> {
    const startedAt = this.now();
    const resolved = this.resolve(input?.workspace ?? "");
    const args = input?.kind === "help" ? ["--help"] : ["--version"];
    const base = { workspace: resolved, cli: this.cli, args, text: "", truncated: false, exitCode: null as number | null };
    if (this.disposed) {
      return {
        ...base,
        ok: false,
        state: "disposed",
        elapsedMs: this.now() - startedAt,
        message: "Graphify 管理器已 dispose。",
      };
    }
    if (resolved.length === 0) {
      return {
        ...base,
        ok: false,
        state: "error",
        elapsedMs: this.now() - startedAt,
        message: "缺少 workspace 目录参数（探测需要固定工作目录）。",
      };
    }
    const state = this.stateFor(resolved);
    const result = await this.exec(state, args, this.probeTimeoutMs);
    const elapsedMs = this.now() - startedAt;
    if (result.errorCode === "ENOENT") {
      return {
        ...base,
        ok: false,
        state: "missing-cli",
        elapsedMs,
        message: "找不到 graphify 可执行文件（" + this.cli + "）。",
        hint: "安装 npm 包 graphifyy 后重试；无需图能力时" + NATIVE_FALLBACK_HINT,
      };
    }
    const clamped = clampOutput((result.stdout || result.stderr).trim(), this.maxOutputChars);
    if (result.errorCode !== undefined || (result.code !== EXIT_OK && !result.timedOut)) {
      return {
        ...base,
        ok: false,
        state: "error",
        exitCode: result.code,
        elapsedMs,
        text: clampOutput(diagnosticTail(result.stderr || result.stdout, this.diagnosticChars), this.maxOutputChars).text,
        message: "graphify " + args.join(" ") + " 失败（" + (result.timedOut ? "超时" : "exit " + String(result.code)) + "）。",
      };
    }
    return {
      ...base,
      ok: true,
      state: "ok",
      exitCode: result.code,
      elapsedMs,
      text: clamped.text,
      truncated: clamped.truncated,
      message: "graphify " + args.join(" ") + " 正常返回。",
    };
  }

  // -- 缓存 ---------------------------------------------------------------

  private cacheGet(key: string, fingerprint: string): GraphifyQueryResult | undefined {
    const entry = this.queryCache.get(key);
    if (!entry) return undefined;
    if (entry.fingerprint !== fingerprint) {
      // 图指纹变了 → 旧结果一律视为失效。
      this.queryCache.delete(key);
      return undefined;
    }
    // 命中即刷新 LRU 顺序（Map 保序：删除后重插到末尾）。
    this.queryCache.delete(key);
    this.queryCache.set(key, entry);
    return entry.result;
  }

  private cachePut(key: string, entry: QueryCacheEntry): void {
    this.queryCache.delete(key);
    this.queryCache.set(key, entry);
    while (this.queryCache.size > this.maxCacheEntries) {
      const oldest = this.queryCache.keys().next();
      if (oldest.done) break;
      this.queryCache.delete(oldest.value);
    }
  }

  private invalidateCache(workspace: string): void {
    const prefix = workspace + "\u0000";
    for (const key of [...this.queryCache.keys()]) {
      if (key.startsWith(prefix)) this.queryCache.delete(key);
    }
  }

  // -- 生命周期 -----------------------------------------------------------

  /**
   * 释放：kill 在途子进程、唤醒排队者、清空缓存与状态。
   *
   * dispose 之后所有调用返回 disposed，不再 spawn；在途刷新会以 disposed 结束。
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const cancel of [...this.activeCancels]) {
      try {
        cancel();
      } catch {
        /* 取消钩子失败不影响 dispose */
      }
    }
    this.activeCancels.clear();
    const waiters = this.buildWaiters;
    this.buildWaiters = [];
    for (const waiter of waiters) {
      try {
        waiter();
      } catch {
        /* ignore */
      }
    }
    this.queryCache.clear();
    // 等槽位的查询：一律以 disposed 唤醒，绝不让等待者无限挂起。
    const queryWaiters = this.queryWaiters;
    this.queryWaiters = [];
    for (const waiter of queryWaiters) {
      try {
        waiter.resolve("disposed");
      } catch {
        /* ignore */
      }
    }
    this.activeQuerySlots = 0;
    this.queryInFlight.clear();
    for (const state of this.states.values()) {
      state.inFlight = undefined;
      state.pending = 0;
      state.verifiedAtMs = undefined;
      state.verifiedFingerprint = undefined;
      state.refreshPending = false;
      // 等活跃 query 的刷新也要有结果，不能被 dispose 吊住。
      const drainWaiters = state.drainWaiters;
      state.drainWaiters = [];
      for (const waiter of drainWaiters) {
        try {
          waiter("disposed");
        } catch {
          /* ignore */
        }
      }
    }
    this.states.clear();
  }
}

/** 便捷工厂（隔离状态用：每个 manager 一套缓存与 single-flight）。 */
export function createGraphifyManager(options: GraphifyManagerOptions = {}): GraphifyManager {
  return new GraphifyManager(options);
}
