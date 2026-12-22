// @cohub-graphify-core GENERATED FILE — do not edit.
// source: packages/dsh-cohub/src/graphify.ts
// source-sha256: 9fa94574546925023025f9c6c1e02ca74ad52bff834403b0ac435aec0aac891f
// regenerate: node scripts/build-graphify-core.mjs (bun build --target=node --format=esm)
// packages/dsh-cohub/src/graphify.ts
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
var GRAPHIFY_CLI_DEFAULT = "graphify";
var GRAPH_DIR_DEFAULT = "graphify-out";
var GRAPH_FILE_DEFAULT = "graph.json";
var QUERY_BUDGET_DEFAULT = 800;
var MAX_OUTPUT_CHARS_DEFAULT = 4000;
var DIAGNOSTIC_CHARS_DEFAULT = 800;
var REFRESH_TIMEOUT_MS_DEFAULT = 180000;
var QUERY_TIMEOUT_MS_DEFAULT = 20000;
var PROBE_TIMEOUT_MS_DEFAULT = 8000;
var MAX_WORKERS_DEFAULT = 1;
var MAX_WORKERS_LIMIT = 2;
var MAX_CACHE_ENTRIES_DEFAULT = 64;
var MAX_CONCURRENT_BUILDS_DEFAULT = 1;
var MAX_QUEUED_REFRESHES_DEFAULT = 8;
var MAX_CONCURRENT_QUERIES_DEFAULT = 0;
var MAX_QUEUED_QUERIES_DEFAULT = 8;
var QUERY_QUEUE_WAIT_MS_DEFAULT = 15000;
var KILL_CLOSE_DEADLINE_MS_DEFAULT = 3000;
var MAX_QUERY_CHARS = 400;
var EXIT_OK = 0;
var EXIT_AMBIGUOUS = 3;
var EXIT_NO_MATCH = 4;
var NATIVE_FALLBACK_HINT = "Graphify 只是加速器：请改用原生 grep（按符号/字符串检索）与 read（读取命中文件）定位，不要等建图。";
function clampWorkers(value) {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : MAX_WORKERS_DEFAULT;
  if (!Number.isFinite(n) || n <= 0)
    return 1;
  return Math.min(MAX_WORKERS_LIMIT, Math.max(1, n));
}
function clampBudget(value) {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : QUERY_BUDGET_DEFAULT;
  return n > 0 ? Math.min(1e5, n) : QUERY_BUDGET_DEFAULT;
}
function normalizeMaxConcurrentQueries(value) {
  if (typeof value !== "number" || !Number.isFinite(value))
    return MAX_CONCURRENT_QUERIES_DEFAULT;
  const n = Math.trunc(value);
  return n > 0 ? n : 0;
}
function buildExtractArgs(maxWorkers) {
  return ["extract", ".", "--code-only", "--no-cluster", "--max-workers", String(clampWorkers(maxWorkers))];
}
function buildUpdateArgs() {
  return ["update", ".", "--no-cluster"];
}
function buildQueryArgs(query, budget, graphPath) {
  return ["query", query, "--budget", String(clampBudget(budget)), "--graph", graphPath];
}
function fingerprintOf(info) {
  return String(Math.trunc(info.mtimeMs)) + ":" + String(info.size);
}
function clampOutput(text, maxChars) {
  const raw = typeof text === "string" ? text : "";
  const cap = typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : MAX_OUTPUT_CHARS_DEFAULT;
  if (raw.length <= cap) {
    return { text: raw, truncated: false, fullChars: raw.length, keptChars: raw.length };
  }
  const markerFor = (omitted) => `
…[Graphify 输出超出预算，已省略 ` + omitted + " 字符（共 " + raw.length + "，上限 " + cap + `）]…
`;
  const room = Math.max(0, cap - (markerFor(raw.length).length + 8));
  const headLen = Math.floor(room * 0.7);
  const tailLen = room - headLen;
  const head = headLen > 0 ? raw.slice(0, headLen) : "";
  const tail = tailLen > 0 ? raw.slice(raw.length - tailLen) : "";
  const kept = head.length + tail.length;
  const out = head + markerFor(Math.max(0, raw.length - kept)) + tail;
  return { text: out, truncated: true, fullChars: raw.length, keptChars: kept };
}
function mergeRunnerTruncation(clamped, droppedChars) {
  const dropped = typeof droppedChars === "number" && Number.isFinite(droppedChars) && droppedChars > 0 ? Math.floor(droppedChars) : 0;
  if (dropped === 0)
    return clamped;
  return {
    text: clamped.text,
    truncated: true,
    fullChars: clamped.fullChars + dropped,
    keptChars: clamped.keptChars
  };
}
function parseCandidates(stdout, stderr) {
  const source = (stdout ?? "") + `
` + (stderr ?? "");
  const out = [];
  const seen = new Set;
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0)
      continue;
    if (/^(NODE|EDGE|TRUNCATED)\b/.test(line))
      continue;
    if (/:$/.test(line))
      continue;
    const cleaned = line.replace(/^[-*+>\d.)\s]+/, "").replace(/^["'`]|["'`]$/g, "").replace(/[.,;:]+$/, "").trim();
    if (cleaned.length === 0 || cleaned.length > 120)
      continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key))
      continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 5)
      break;
  }
  return out;
}
var UNKNOWN_FLAG_PATTERNS = [
  /unknown (option|argument|flag|command)/i,
  /unrecognized (option|argument|flag)/i,
  /unexpected argument/i,
  /no such option/i,
  /invalid option/i,
  /error: unknown/i
];
function looksLikeUnsupportedFlag(stdout, stderr) {
  const merged = (stdout ?? "") + `
` + (stderr ?? "");
  return UNKNOWN_FLAG_PATTERNS.some((re) => re.test(merged));
}
function diagnosticTail(text, maxChars) {
  const raw = typeof text === "string" ? text.trim() : "";
  const cap = typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : DIAGNOSTIC_CHARS_DEFAULT;
  if (raw.length <= cap)
    return raw;
  return "…" + raw.slice(raw.length - cap);
}
function defaultResolveWorkspace(workspace) {
  const raw = typeof workspace === "string" ? workspace.trim() : "";
  if (raw.length === 0)
    return "";
  const absolute = resolvePath(raw);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}
async function defaultStatFile(path) {
  try {
    const info = await stat(path);
    if (!info.isFile())
      return;
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return;
  }
}
function makeCollector(cap) {
  const headCap = Math.max(1, Math.floor(cap * 0.6));
  const tailCap = Math.max(1, cap - headCap);
  let head = "";
  let tail = "";
  let fullChars = 0;
  return {
    push(chunk) {
      const s = typeof chunk === "string" ? chunk : String(chunk);
      if (s.length === 0)
        return;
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
    value() {
      return { text: head + tail, fullChars };
    }
  };
}
function buildRunnerEnv(options = {}) {
  const graphDirName = typeof options.graphDirName === "string" && options.graphDirName.trim().length > 0 ? options.graphDirName.trim() : GRAPH_DIR_DEFAULT;
  const env = {
    ...process.env,
    GRAPHIFY_OUT: graphDirName,
    GRAPHIFY_MAX_WORKERS: String(clampWorkers(options.maxWorkers ?? MAX_WORKERS_DEFAULT))
  };
  delete env.GRAPHIFY_FORCE;
  return env;
}
function createDefaultRunner(envOptions = {}) {
  const env = buildRunnerEnv(envOptions);
  return (request) => new Promise((resolvePromise) => {
    const startedAt = Date.now();
    const cap = Math.max(200, Math.floor(request.maxOutputChars) || MAX_OUTPUT_CHARS_DEFAULT);
    const stdout = makeCollector(cap);
    const stderr = makeCollector(Math.max(100, Math.floor(cap / 2)));
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let terminateIssued = false;
    let forceIssued = false;
    let timer;
    let killTimer;
    let hardTimer;
    let child;
    const snapshot = () => {
      const out = stdout.value();
      const err = stderr.value();
      return {
        stdout: out.text,
        stderr: err.text,
        droppedStdoutChars: Math.max(0, out.fullChars - out.text.length),
        droppedStderrChars: Math.max(0, err.fullChars - err.text.length)
      };
    };
    const finish = (result) => {
      if (settled)
        return;
      settled = true;
      if (timer !== undefined)
        clearTimeout(timer);
      if (killTimer !== undefined)
        clearTimeout(killTimer);
      if (hardTimer !== undefined)
        clearTimeout(hardTimer);
      try {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      } catch {}
      resolvePromise(result);
    };
    const killTree = (force) => {
      if (!child)
        return;
      if (process.platform === "win32") {
        const pid = child.pid;
        if (typeof pid !== "number" || pid <= 0)
          return;
        try {
          const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
            shell: false,
            windowsHide: true,
            stdio: "ignore"
          });
          killer.on("error", () => {});
          if (typeof killer.unref === "function")
            killer.unref();
        } catch {}
        return;
      }
      const pid = child.pid;
      if (typeof pid === "number" && pid > 0) {
        try {
          process.kill(-pid, force ? "SIGKILL" : "SIGTERM");
          return;
        } catch {}
      }
      try {
        child.kill(force ? "SIGKILL" : "SIGTERM");
      } catch {}
    };
    const armCloseDeadline = () => {
      if (hardTimer !== undefined)
        return;
      hardTimer = setTimeout(() => {
        finish({
          code: null,
          signal: null,
          ...snapshot(),
          timedOut,
          durationMs: Date.now() - startedAt,
          errorMessage: timedOut ? "超时后强制结束（后代进程可能仍持有管道）" : cancelled ? "已取消（后代进程可能仍持有管道）" : "进程结束等待超过硬期限"
        });
      }, KILL_CLOSE_DEADLINE_MS_DEFAULT);
      if (typeof hardTimer.unref === "function")
        hardTimer.unref();
    };
    const kill = () => {
      cancelled = true;
      if (!child)
        return;
      if (!terminateIssued) {
        terminateIssued = true;
        killTree(false);
      }
      if (process.platform !== "win32" && !forceIssued) {
        killTimer = setTimeout(() => {
          if (forceIssued)
            return;
          forceIssued = true;
          killTree(true);
        }, 2000);
        if (typeof killTimer.unref === "function")
          killTimer.unref();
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
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      const code = error?.code;
      finish({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: Date.now() - startedAt,
        ...typeof code === "string" ? { errorCode: code } : {},
        errorMessage: error instanceof Error ? error.message : String(error)
      });
      return;
    }
    child.stdout?.on("data", (chunk) => stdout.push(chunk.toString()));
    child.stderr?.on("data", (chunk) => stderr.push(chunk.toString()));
    child.on("error", (error) => {
      finish({
        code: null,
        ...snapshot(),
        timedOut: false,
        durationMs: Date.now() - startedAt,
        ...typeof error?.code === "string" ? { errorCode: error.code } : {},
        errorMessage: error instanceof Error ? error.message : String(error)
      });
    });
    child.on("close", (code, signal) => {
      finish({
        code,
        signal: signal ?? null,
        ...snapshot(),
        timedOut,
        durationMs: Date.now() - startedAt,
        ...cancelled && code === null && !timedOut ? { errorMessage: "已取消（dispose / 生命周期结束）" } : {}
      });
    });
    timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, Math.max(1, Math.floor(request.timeoutMs)));
    if (typeof timer.unref === "function")
      timer.unref();
  });
}

class GraphifyManager {
  cli;
  runner;
  graphDirName;
  graphFileName;
  maxWorkers;
  maxOutputChars;
  diagnosticChars;
  queryTimeoutMs;
  refreshTimeoutMs;
  probeTimeoutMs;
  maxConcurrentBuilds;
  maxQueuedRefreshes;
  maxCacheEntries;
  maxConcurrentQueries;
  maxQueuedQueries;
  queryQueueWaitMs;
  refreshDrainTimeoutMs;
  now;
  statFile;
  resolveWorkspace;
  states = new Map;
  queryCache = new Map;
  queryInFlight = new Map;
  queryWaiters = [];
  activeCancels = new Set;
  activeBuilds = 0;
  activeQuerySlots = 0;
  buildWaiters = [];
  disposed = false;
  constructor(options = {}) {
    this.cli = typeof options.cli === "string" && options.cli.trim().length > 0 ? options.cli.trim() : GRAPHIFY_CLI_DEFAULT;
    this.graphDirName = (options.graphDirName ?? GRAPH_DIR_DEFAULT).trim() || GRAPH_DIR_DEFAULT;
    this.graphFileName = (options.graphFileName ?? GRAPH_FILE_DEFAULT).trim() || GRAPH_FILE_DEFAULT;
    this.maxWorkers = clampWorkers(options.maxWorkers);
    this.maxOutputChars = Number.isFinite(options.maxOutputChars) && options.maxOutputChars > 0 ? Math.floor(options.maxOutputChars) : MAX_OUTPUT_CHARS_DEFAULT;
    this.diagnosticChars = Number.isFinite(options.diagnosticChars) && options.diagnosticChars > 0 ? Math.floor(options.diagnosticChars) : DIAGNOSTIC_CHARS_DEFAULT;
    this.queryTimeoutMs = Number.isFinite(options.queryTimeoutMs) && options.queryTimeoutMs > 0 ? Math.floor(options.queryTimeoutMs) : QUERY_TIMEOUT_MS_DEFAULT;
    this.refreshTimeoutMs = Number.isFinite(options.refreshTimeoutMs) && options.refreshTimeoutMs > 0 ? Math.floor(options.refreshTimeoutMs) : REFRESH_TIMEOUT_MS_DEFAULT;
    this.probeTimeoutMs = Number.isFinite(options.probeTimeoutMs) && options.probeTimeoutMs > 0 ? Math.floor(options.probeTimeoutMs) : PROBE_TIMEOUT_MS_DEFAULT;
    this.maxConcurrentBuilds = Number.isFinite(options.maxConcurrentBuilds) && options.maxConcurrentBuilds > 0 ? Math.floor(options.maxConcurrentBuilds) : MAX_CONCURRENT_BUILDS_DEFAULT;
    this.maxQueuedRefreshes = Number.isFinite(options.maxQueuedRefreshes) && options.maxQueuedRefreshes >= 0 ? Math.floor(options.maxQueuedRefreshes) : MAX_QUEUED_REFRESHES_DEFAULT;
    this.maxCacheEntries = Number.isFinite(options.maxCacheEntries) && options.maxCacheEntries > 0 ? Math.floor(options.maxCacheEntries) : MAX_CACHE_ENTRIES_DEFAULT;
    this.maxConcurrentQueries = normalizeMaxConcurrentQueries(options.maxConcurrentQueries);
    this.maxQueuedQueries = Number.isFinite(options.maxQueuedQueries) && options.maxQueuedQueries >= 0 ? Math.floor(options.maxQueuedQueries) : MAX_QUEUED_QUERIES_DEFAULT;
    this.queryQueueWaitMs = Number.isFinite(options.queryQueueWaitMs) && options.queryQueueWaitMs > 0 ? Math.floor(options.queryQueueWaitMs) : QUERY_QUEUE_WAIT_MS_DEFAULT;
    this.refreshDrainTimeoutMs = Number.isFinite(options.refreshDrainTimeoutMs) && options.refreshDrainTimeoutMs > 0 ? Math.floor(options.refreshDrainTimeoutMs) : this.queryTimeoutMs + 5000;
    this.now = options.now ?? (() => Date.now());
    this.statFile = options.statFile ?? defaultStatFile;
    this.resolveWorkspace = options.resolveWorkspace ?? defaultResolveWorkspace;
    this.runner = options.runner ?? createDefaultRunner({ graphDirName: this.graphDirName, maxWorkers: this.maxWorkers });
  }
  isDisposed() {
    return this.disposed;
  }
  workspaceCount() {
    return this.states.size;
  }
  cacheSize() {
    return this.queryCache.size;
  }
  stateFor(workspace) {
    const existing = this.states.get(workspace);
    if (existing)
      return existing;
    const graphDir = join(workspace, this.graphDirName);
    const created = {
      workspace,
      graphDir,
      graphPath: join(graphDir, this.graphFileName),
      cliAvailable: "unknown",
      pending: 0,
      generation: 0,
      refreshPending: false,
      activeQueries: 0,
      drainWaiters: []
    };
    this.states.set(workspace, created);
    return created;
  }
  resolve(workspace) {
    const raw = typeof workspace === "string" ? workspace.trim() : "";
    if (raw.length === 0)
      return "";
    try {
      return this.resolveWorkspace(raw);
    } catch {
      return resolvePath(raw);
    }
  }
  async graphMeta(state) {
    const info = await this.statFile(state.graphPath);
    if (!info)
      return;
    return {
      path: state.graphPath,
      mtimeMs: info.mtimeMs,
      size: info.size,
      ageMs: Math.max(0, this.now() - info.mtimeMs),
      fingerprint: fingerprintOf(info)
    };
  }
  async exec(state, args, timeoutMs) {
    let cancel;
    const request = {
      command: this.cli,
      args,
      cwd: state.workspace,
      timeoutMs,
      maxOutputChars: this.maxOutputChars,
      onCancel: (fn) => {
        cancel = fn;
        this.activeCancels.add(fn);
      }
    };
    try {
      const result = await this.runner(request);
      if (result.errorCode === "ENOENT")
        state.cliAvailable = "no";
      else if (result.errorCode === undefined)
        state.cliAvailable = "yes";
      return result;
    } catch (error) {
      return {
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 0,
        errorCode: "RUNNER_THREW",
        errorMessage: error instanceof Error ? error.message : String(error)
      };
    } finally {
      if (cancel)
        this.activeCancels.delete(cancel);
    }
  }
  async status(workspace) {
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
        elapsedMs: this.now() - startedAt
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
        elapsedMs: this.now() - startedAt
      };
    }
    const state = this.stateFor(resolved);
    const meta = await this.graphMeta(state);
    const verifiedFingerprint = state.verifiedFingerprint;
    const freshness = !meta ? "unknown" : verifiedFingerprint !== undefined && verifiedFingerprint === meta.fingerprint ? "verified-by-refresh" : "index-only";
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
        elapsedMs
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
      ...state.verifiedAtMs === undefined ? {} : { verifiedAtMs: state.verifiedAtMs },
      building: state.inFlight !== undefined,
      pendingRefreshes: state.pending,
      cacheEntries: this.queryCache.size,
      message: "索引存在（mtime " + new Date(meta.mtimeMs).toISOString() + "，size " + meta.size + "）" + (freshness === "verified-by-refresh" ? "，本进程最近一次 refresh 已确认该指纹。" : "，但**不保证内容最新**——索引存在 ≠ 内容最新，需要最新事实时请显式 refresh。"),
      elapsedMs
    };
  }
  async query(input) {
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
      exitCode: null
    };
    if (this.disposed) {
      return {
        ...base,
        ok: false,
        state: "disposed",
        elapsedMs: this.now() - startedAt,
        message: "Graphify 管理器已 dispose，查询被拒绝。",
        hint: NATIVE_FALLBACK_HINT
      };
    }
    if (resolved.length === 0 || queryText.length === 0) {
      return {
        ...base,
        ok: false,
        state: "invalid-input",
        elapsedMs: this.now() - startedAt,
        message: "需要非空的 workspace 与 query。"
      };
    }
    const state = this.stateFor(resolved);
    if (state.refreshPending) {
      return {
        ...base,
        ok: false,
        state: "building",
        elapsedMs: this.now() - startedAt,
        message: "该工程正在刷新索引（图可能处于半写状态），本次查询已跳过。",
        hint: "索引刷新是秒级到分钟级操作：稍后重试即可；期间" + NATIVE_FALLBACK_HINT
      };
    }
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
          hint: "要让该 workspace 具备图查询，请先显式 refresh；在此之前" + NATIVE_FALLBACK_HINT
        };
      }
      if (this.disposed) {
        return {
          ...base,
          ok: false,
          state: "disposed",
          elapsedMs: this.now() - startedAt,
          message: "Graphify 管理器已 dispose，查询被拒绝。",
          hint: NATIVE_FALLBACK_HINT
        };
      }
      if (state.refreshPending) {
        return {
          ...base,
          ok: false,
          state: "building",
          elapsedMs: this.now() - startedAt,
          message: "该工程正在刷新索引（图可能处于半写状态），本次查询已跳过。",
          hint: "索引刷新是秒级到分钟级操作：稍后重试即可；期间" + NATIVE_FALLBACK_HINT
        };
      }
      const fingerprint = meta.fingerprint;
      const graphRef = { mtimeMs: meta.mtimeMs, size: meta.size, fingerprint };
      const generation = state.generation;
      const cacheKey = resolved + "\x00" + base.query + "\x00" + String(budget) + "\x00" + String(generation);
      const hit = this.cacheGet(cacheKey, fingerprint);
      if (hit) {
        return { ...hit, cached: true, elapsedMs: this.now() - startedAt };
      }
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
        if (this.queryInFlight.get(cacheKey) === task)
          this.queryInFlight.delete(cacheKey);
      }
    } finally {
      this.releaseActiveQuery(state);
    }
  }
  releaseActiveQuery(state) {
    state.activeQueries = Math.max(0, state.activeQueries - 1);
    if (state.activeQueries > 0)
      return;
    const waiters = state.drainWaiters;
    state.drainWaiters = [];
    for (const waiter of waiters) {
      try {
        waiter("ok");
      } catch {}
    }
  }
  waitActiveQueries(state) {
    if (state.activeQueries === 0)
      return Promise.resolve("ok");
    return new Promise((resolveWait) => {
      let settled = false;
      const waiter = (reason) => {
        if (settled)
          return;
        settled = true;
        clearTimeout(timer);
        resolveWait(reason);
      };
      const timer = setTimeout(() => {
        const index = state.drainWaiters.indexOf(waiter);
        if (index >= 0)
          state.drainWaiters.splice(index, 1);
        waiter("timeout");
      }, this.refreshDrainTimeoutMs);
      if (typeof timer.unref === "function")
        timer.unref();
      state.drainWaiters.push(waiter);
    });
  }
  acquireQuerySlot() {
    if (this.disposed)
      return Promise.resolve("disposed");
    if (this.maxConcurrentQueries <= 0) {
      this.activeQuerySlots += 1;
      return Promise.resolve("granted");
    }
    if (this.queryWaiters.length === 0 && this.activeQuerySlots < this.maxConcurrentQueries) {
      this.activeQuerySlots += 1;
      return Promise.resolve("granted");
    }
    if (this.queryWaiters.length >= this.maxQueuedQueries)
      return Promise.resolve("timeout");
    return new Promise((resolveSlot) => {
      let settled = false;
      const entry = {
        resolve: (reason) => {
          if (settled)
            return;
          settled = true;
          if (entry.timer !== undefined)
            clearTimeout(entry.timer);
          resolveSlot(reason);
        }
      };
      const timer = setTimeout(() => {
        const index = this.queryWaiters.indexOf(entry);
        if (index >= 0)
          this.queryWaiters.splice(index, 1);
        entry.resolve("timeout");
      }, this.queryQueueWaitMs);
      if (typeof timer.unref === "function")
        timer.unref();
      entry.timer = timer;
      this.queryWaiters.push(entry);
    });
  }
  releaseQuerySlot() {
    const next = this.queryWaiters.shift();
    if (next) {
      next.resolve("granted");
      return;
    }
    this.activeQuerySlots = Math.max(0, this.activeQuerySlots - 1);
  }
  async runQuery(state, base, cacheKey, graphRef, fingerprint, generation, startedAt) {
    const budget = base.budget;
    const slot = await this.acquireQuerySlot();
    if (slot === "disposed") {
      return {
        ...base,
        ok: false,
        state: "disposed",
        elapsedMs: this.now() - startedAt,
        message: "Graphify 管理器已 dispose，查询被拒绝。",
        hint: NATIVE_FALLBACK_HINT
      };
    }
    if (slot === "timeout") {
      return {
        ...base,
        ok: false,
        state: "busy",
        elapsedMs: this.now() - startedAt,
        message: "查询并发已满（上限 " + this.maxConcurrentQueries + "，排队上限 " + this.maxQueuedQueries + "），本次查询未启动。",
        hint: "稍后重试（并发峰值来自多子代理同时查询）；期间" + NATIVE_FALLBACK_HINT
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
          hint: NATIVE_FALLBACK_HINT
        };
      }
      if (state.refreshPending) {
        return {
          ...base,
          ok: false,
          state: "building",
          elapsedMs: this.now() - startedAt,
          message: "该工程正在刷新索引（图可能处于半写状态），本次查询已跳过。",
          hint: "索引刷新是秒级到分钟级操作：稍后重试即可；期间" + NATIVE_FALLBACK_HINT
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
          hint: "缩小问题范围（更具体的符号名）后重试；或" + NATIVE_FALLBACK_HINT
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
          hint: "需要图能力时安装 npm 包 graphifyy（本适配器不会自行下载）；当前" + NATIVE_FALLBACK_HINT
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
          hint: NATIVE_FALLBACK_HINT
        };
      }
      const code = result.code;
      if (code === EXIT_AMBIGUOUS) {
        const candidates = parseCandidates(result.stdout, result.stderr);
        const clamped = mergeRunnerTruncation(clampOutput(result.stdout.trim(), this.maxOutputChars), result.droppedStdoutChars ?? 0);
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
          ...candidates.length > 0 ? { candidates } : {},
          message: "查询有歧义（exit 3），命中多个候选：" + (candidates.slice(0, 5).join(" / ") || "见输出"),
          hint: "用更完整的限定名（如 文件:符号 或 包/模块.符号）重问一次；或" + NATIVE_FALLBACK_HINT
        };
      }
      if (code === EXIT_NO_MATCH) {
        const clamped = mergeRunnerTruncation(clampOutput(result.stdout.trim(), this.maxOutputChars), result.droppedStdoutChars ?? 0);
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
          hint: "先确认是否索引过期（必要时显式 refresh）；也可以" + NATIVE_FALLBACK_HINT
        };
      }
      if (code !== EXIT_OK) {
        const diagnostic = diagnosticTail([result.stderr.trim(), result.stdout.trim()].filter((s) => s.length > 0).join(`
`), this.diagnosticChars);
        return {
          ...base,
          ok: false,
          state: "command-error",
          exitCode: code,
          elapsedMs,
          graph: graphRef,
          text: clampOutput(diagnostic, this.maxOutputChars).text,
          message: "graphify query 失败（exit " + String(code) + "）。",
          hint: looksLikeUnsupportedFlag(result.stdout, result.stderr) ? "该版本可能不支持当前参数（--budget / --graph）；请用 graphify --help 核对后升级 CLI。" : NATIVE_FALLBACK_HINT
        };
      }
      const clamped = mergeRunnerTruncation(clampOutput(result.stdout.trim(), this.maxOutputChars), result.droppedStdoutChars ?? 0);
      const success = {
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
        message: "图查询完成（" + clamped.fullChars + " 字符" + (clamped.truncated ? "，本机裁剪到 " + this.maxOutputChars : "") + (cliTruncated ? "，CLI 标了 TRUNCATED（遍历预算 " + budget + " 不够）" : "") + "）。结果为纯图遍历文本，非全图。",
        ...cliTruncated ? { hint: "结果被 CLI 截断：可提高 --budget 或缩小问题；" + NATIVE_FALLBACK_HINT } : {}
      };
      const after = await this.graphMeta(state);
      const sameGraph = after !== undefined && after.fingerprint === fingerprint && state.generation === generation;
      if (!sameGraph) {
        return {
          ...success,
          stale: true,
          message: success.message + "（注意：查询期间图已被刷新或替换，结果可能对应旧图，未写入缓存。）",
          hint: "刷新后重跑一次以获得与当前图一致的结论；" + (success.hint ?? NATIVE_FALLBACK_HINT)
        };
      }
      this.cachePut(cacheKey, { fingerprint, result: success });
      return success;
    } finally {
      this.releaseQuerySlot();
    }
  }
  async refresh(input) {
    const startedAt = this.now();
    const requestedMode = input?.mode === "build" || input?.mode === "incremental" ? input.mode : "auto";
    const resolved = this.resolve(input?.workspace ?? "");
    const emptyBase = {
      workspace: resolved,
      graphPath: resolved.length > 0 ? join(resolved, this.graphDirName, this.graphFileName) : "",
      requestedMode,
      coalesced: false,
      queuedMs: 0,
      exitCode: null
    };
    if (this.disposed) {
      return {
        ...emptyBase,
        ok: false,
        state: "disposed",
        elapsedMs: this.now() - startedAt,
        message: "Graphify 管理器已 dispose，刷新被拒绝。"
      };
    }
    if (resolved.length === 0) {
      return {
        ...emptyBase,
        ok: false,
        state: "invalid-input",
        elapsedMs: this.now() - startedAt,
        message: "缺少 workspace 目录参数。"
      };
    }
    const state = this.stateFor(resolved);
    if (state.inFlight) {
      const merged = await state.inFlight;
      return {
        ...merged,
        coalesced: true,
        elapsedMs: merged.elapsedMs + (this.now() - startedAt)
      };
    }
    if (this.buildWaiters.length >= this.maxQueuedRefreshes) {
      return {
        ...emptyBase,
        ok: false,
        state: "busy",
        elapsedMs: this.now() - startedAt,
        message: "建图队列已满（" + this.maxQueuedRefreshes + " 个等待中），请稍后重试。",
        hint: "同一 workspace 的并发刷新会被合并；不同 workspace 的建图串行执行以避免互相抢 CPU。"
      };
    }
    const task = this.beginRefresh(state, requestedMode, startedAt);
    state.inFlight = task;
    state.pending += 1;
    try {
      return await task;
    } finally {
      state.pending = Math.max(0, state.pending - 1);
      if (state.inFlight === task)
        state.inFlight = undefined;
      state.refreshPending = false;
    }
  }
  beginRefresh(state, requestedMode, startedAt) {
    state.refreshPending = true;
    state.generation += 1;
    state.verifiedAtMs = undefined;
    state.verifiedFingerprint = undefined;
    this.invalidateCache(state.workspace);
    return (async () => {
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
          message: "刷新等待活跃查询退出期间管理器被 dispose，已中止。"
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
          message: "本 workspace 还有查询在跑（等待 " + this.refreshDrainTimeoutMs + "ms 仍未退出），本次刷新未启动。",
          hint: "稍后重试；为避免读到半图，同一 workspace 的刷新必须等查询退出。"
        };
      }
      return this.runRefresh(state, requestedMode, startedAt);
    })();
  }
  async acquireBuildSlot() {
    if (this.buildWaiters.length === 0 && this.activeBuilds < this.maxConcurrentBuilds) {
      this.activeBuilds += 1;
      return;
    }
    await new Promise((resolveWaiter) => {
      this.buildWaiters.push(resolveWaiter);
    });
  }
  releaseBuildSlot() {
    const next = this.buildWaiters.shift();
    if (next) {
      next();
      return;
    }
    this.activeBuilds = Math.max(0, this.activeBuilds - 1);
  }
  async runRefresh(state, requestedMode, startedAt) {
    const queuedAt = this.now();
    await this.acquireBuildSlot();
    const queuedMs = this.now() - queuedAt;
    const base = {
      workspace: state.workspace,
      graphPath: state.graphPath,
      requestedMode,
      coalesced: false,
      queuedMs
    };
    try {
      if (this.disposed) {
        return {
          ...base,
          ok: false,
          state: "disposed",
          exitCode: null,
          elapsedMs: this.now() - startedAt,
          message: "刷新过程中管理器被 dispose，已中止。"
        };
      }
      const existing = await this.graphMeta(state);
      const operation = requestedMode === "build" ? "build" : requestedMode === "incremental" ? "incremental" : existing ? "incremental" : "build";
      const args = operation === "build" ? buildExtractArgs(this.maxWorkers) : buildUpdateArgs();
      const result = await this.exec(state, args, this.refreshTimeoutMs);
      const elapsedMs = this.now() - startedAt;
      const diagnostic = diagnosticTail([result.stdout.trim(), result.stderr.trim()].filter((s) => s.length > 0).join(`
`), this.diagnosticChars);
      if (this.disposed) {
        return {
          ...base,
          operation,
          ok: false,
          state: "disposed",
          exitCode: result.code,
          elapsedMs,
          message: "刷新被 dispose 中止。"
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
          ...diagnostic.length > 0 ? { diagnostic } : {},
          message: "建图超时（" + this.refreshTimeoutMs + "ms）已终止：" + args.join(" ")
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
          hint: "安装 npm 包 graphifyy 后重试；在此之前" + NATIVE_FALLBACK_HINT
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
          ...diagnostic.length > 0 ? { diagnostic } : {},
          message: "无法启动 graphify（" + result.errorCode + "）：" + (result.errorMessage ?? "")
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
          ...diagnostic.length > 0 ? { diagnostic } : {},
          message: unsupported ? "该 graphify 版本不认识本次参数（" + args.join(" ") + "），exit " + String(result.code) + "。" : "graphify " + (operation === "build" ? "extract" : "update") + " 失败（exit " + String(result.code) + "）。",
          hint: unsupported ? "本适配器不会为了「跑通」自动去掉 --code-only 回退到含 LLM 的语义提取，也不会自动加 --force；" + "请用 graphify --help 核对该版本参数并升级 CLI（包 graphifyy）。" : "先看 diagnostic 尾巴定位；期间" + NATIVE_FALLBACK_HINT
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
          ...diagnostic.length > 0 ? { diagnostic } : {},
          message: "CLI 退出 0，但 " + state.graphPath + " 仍不存在（可能该版本把图写到别处，或工作区没有可抽取的代码）。",
          hint: "用 graphify --help 核对输出目录约定；在此期间" + NATIVE_FALLBACK_HINT
        };
      }
      state.verifiedAtMs = this.now();
      state.verifiedFingerprint = after.fingerprint;
      this.invalidateCache(state.workspace);
      return {
        ...base,
        operation,
        ok: true,
        state: operation === "build" ? "built" : "updated",
        exitCode: result.code,
        elapsedMs,
        graph: { mtimeMs: after.mtimeMs, size: after.size, fingerprint: after.fingerprint },
        message: (operation === "build" ? "已完成首次代码建图" : "已完成增量更新") + "（" + args.join(" ") + "），图：" + state.graphPath + "（" + after.size + " 字节，mtime " + new Date(after.mtimeMs).toISOString() + "）。"
      };
    } finally {
      this.releaseBuildSlot();
    }
  }
  async probe(input) {
    const startedAt = this.now();
    const resolved = this.resolve(input?.workspace ?? "");
    const args = input?.kind === "help" ? ["--help"] : ["--version"];
    const base = { workspace: resolved, cli: this.cli, args, text: "", truncated: false, exitCode: null };
    if (this.disposed) {
      return {
        ...base,
        ok: false,
        state: "disposed",
        elapsedMs: this.now() - startedAt,
        message: "Graphify 管理器已 dispose。"
      };
    }
    if (resolved.length === 0) {
      return {
        ...base,
        ok: false,
        state: "error",
        elapsedMs: this.now() - startedAt,
        message: "缺少 workspace 目录参数（探测需要固定工作目录）。"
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
        hint: "安装 npm 包 graphifyy 后重试；无需图能力时" + NATIVE_FALLBACK_HINT
      };
    }
    const clamped = clampOutput((result.stdout || result.stderr).trim(), this.maxOutputChars);
    if (result.errorCode !== undefined || result.code !== EXIT_OK && !result.timedOut) {
      return {
        ...base,
        ok: false,
        state: "error",
        exitCode: result.code,
        elapsedMs,
        text: clampOutput(diagnosticTail(result.stderr || result.stdout, this.diagnosticChars), this.maxOutputChars).text,
        message: "graphify " + args.join(" ") + " 失败（" + (result.timedOut ? "超时" : "exit " + String(result.code)) + "）。"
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
      message: "graphify " + args.join(" ") + " 正常返回。"
    };
  }
  cacheGet(key, fingerprint) {
    const entry = this.queryCache.get(key);
    if (!entry)
      return;
    if (entry.fingerprint !== fingerprint) {
      this.queryCache.delete(key);
      return;
    }
    this.queryCache.delete(key);
    this.queryCache.set(key, entry);
    return entry.result;
  }
  cachePut(key, entry) {
    this.queryCache.delete(key);
    this.queryCache.set(key, entry);
    while (this.queryCache.size > this.maxCacheEntries) {
      const oldest = this.queryCache.keys().next();
      if (oldest.done)
        break;
      this.queryCache.delete(oldest.value);
    }
  }
  invalidateCache(workspace) {
    const prefix = workspace + "\x00";
    for (const key of [...this.queryCache.keys()]) {
      if (key.startsWith(prefix))
        this.queryCache.delete(key);
    }
  }
  dispose() {
    if (this.disposed)
      return;
    this.disposed = true;
    for (const cancel of [...this.activeCancels]) {
      try {
        cancel();
      } catch {}
    }
    this.activeCancels.clear();
    const waiters = this.buildWaiters;
    this.buildWaiters = [];
    for (const waiter of waiters) {
      try {
        waiter();
      } catch {}
    }
    this.queryCache.clear();
    const queryWaiters = this.queryWaiters;
    this.queryWaiters = [];
    for (const waiter of queryWaiters) {
      try {
        waiter.resolve("disposed");
      } catch {}
    }
    this.activeQuerySlots = 0;
    this.queryInFlight.clear();
    for (const state of this.states.values()) {
      state.inFlight = undefined;
      state.pending = 0;
      state.verifiedAtMs = undefined;
      state.verifiedFingerprint = undefined;
      state.refreshPending = false;
      const drainWaiters = state.drainWaiters;
      state.drainWaiters = [];
      for (const waiter of drainWaiters) {
        try {
          waiter("disposed");
        } catch {}
      }
    }
    this.states.clear();
  }
}
function createGraphifyManager(options = {}) {
  return new GraphifyManager(options);
}
export {
  DIAGNOSTIC_CHARS_DEFAULT,
  EXIT_AMBIGUOUS,
  EXIT_NO_MATCH,
  EXIT_OK,
  GRAPHIFY_CLI_DEFAULT,
  GRAPH_DIR_DEFAULT,
  GRAPH_FILE_DEFAULT,
  GraphifyManager,
  KILL_CLOSE_DEADLINE_MS_DEFAULT,
  MAX_CACHE_ENTRIES_DEFAULT,
  MAX_CONCURRENT_BUILDS_DEFAULT,
  MAX_CONCURRENT_QUERIES_DEFAULT,
  MAX_OUTPUT_CHARS_DEFAULT,
  MAX_QUERY_CHARS,
  MAX_QUEUED_QUERIES_DEFAULT,
  MAX_QUEUED_REFRESHES_DEFAULT,
  MAX_WORKERS_DEFAULT,
  MAX_WORKERS_LIMIT,
  NATIVE_FALLBACK_HINT,
  PROBE_TIMEOUT_MS_DEFAULT,
  QUERY_BUDGET_DEFAULT,
  QUERY_QUEUE_WAIT_MS_DEFAULT,
  QUERY_TIMEOUT_MS_DEFAULT,
  REFRESH_TIMEOUT_MS_DEFAULT,
  buildExtractArgs,
  buildQueryArgs,
  buildRunnerEnv,
  buildUpdateArgs,
  clampBudget,
  clampOutput,
  clampWorkers,
  createDefaultRunner,
  createGraphifyManager,
  diagnosticTail,
  fingerprintOf,
  looksLikeUnsupportedFlag,
  mergeRunnerTruncation,
  normalizeMaxConcurrentQueries,
  parseCandidates
};
