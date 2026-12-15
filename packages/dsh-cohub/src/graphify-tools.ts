// src/graphify-tools.ts —— Graphify 的宿主工具面（只做「接线」：不建图策略、不解析图）
//
// 分工：
//   - src/graphify.ts（第一包）：CLI 契约 + workspace 分区状态 + single-flight 刷新 + 预算裁剪，
//     与 cordis / defineTool 完全解耦；
//   - 本文件（第二包）：把 manager 的 status / query / refresh 包成宿主工具，
//     并施加**可信身份 + 可信工作目录**两道闸门。
//
// 三条硬边界（违反即安全漏洞或编排退化）：
//   1. **功能默认关闭**：Config.graphify.enabled 缺省 false。关闭时两个工具仍在无作用域的
//      目录中，供宿主校验静态 deny 等引用，但对所有代理隐藏。
//   2. **绝不接收模型自报的工程路径**：workspace 一律由本体服务解析——
//      `workingDirectory.get(session)` → 会话 header 的可信 cwd → 都没有就拒绝并提示 grep/read 回退。
//      工具参数里**没有** project_path / workspace 字段。
//   3. **身份用预设反查，不用 role.kind**：`agentPresets.composedPreset(agent.ctx)` 得到 preset id，
//      经 roles.ts 的 TIER_TO_PRESET 反查档位；只有**已知子代理 preset** 才可能获得能力：
//        · 主代理（含 co-orchestrator / cohub-cordis 创造模式）→ 一律不暴露（纯调度不查图）；
//        · lead / 未知 preset → 不暴露；
//        · ro / ro-net → 只 query；
//        · rw / rw-shell / cordis → query + refresh。
//      role.kind 只表达「能否被团队指定为队长」，**不能**当作写权限判据。
//
// 不做的事：不开 watch / 不装依赖 / 不启 git hooks / 不调语义 LLM / 不做 UI / 不建全仓图。
// 唯一的写盘动作是**缺图自动首建**：仅在 query 分支、图确实不存在时，由宿主自动跑一次
// `extract . --code-only`（本地 AST，不含语义 LLM），只写该工程自己的 <workspace>/graphify-out。
// 这是派生产物，不是源码——因此只读档位也享有该初建（用户已明确授权），但 cohub_graph_refresh
// 的源码可见性/可执行权限一点没放宽；status / 可见性检查 / 普通 delegate 都不预建。
//
// 唯一的额外进程是**只读** `git rev-parse --show-toplevel`（同 worktree 归一到同一项目根，
// 不同 worktree 各自成根，绝不合并），失败保守回退可信 cwd 并缓存结论。

import { execFile } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";
import {
  MAX_OUTPUT_CHARS_DEFAULT,
  NATIVE_FALLBACK_HINT,
  QUERY_BUDGET_DEFAULT,
  clampBudget,
  clampOutput,
  createGraphifyManager,
  type GraphifyManager,
  type GraphifyManagerOptions,
  type GraphifyRefreshMode,
  type GraphifyStatusResult,
} from "./graphify.ts";
import { TIER_TO_PRESET, type Tier } from "./roles.ts";

/** 工具名（统一 cohub_graph_ 前缀，便于 TIER_TOOLS deny 精确引用）。 */
export const GRAPH_QUERY_TOOL = "cohub_graph_query";
export const GRAPH_REFRESH_TOOL = "cohub_graph_refresh";

/** 工具层配置（Config.graphify 的运行时视图；schema 在 index.ts）。 */
export interface GraphifyToolConfig {
  /** 总开关；缺省 / 非 true 一律视为关闭（fail-closed）。 */
  enabled?: boolean;
  /** CLI 名或绝对路径；缺省 graphify（npm 包 graphifyy 装出的可执行文件）。 */
  cli?: string;
}

/** 一次调用的权限结论（可见性与 execute 共用同一判定，执行期再验一次）。 */
export interface GraphifyAccess {
  allowed: boolean;
  canQuery: boolean;
  canRefresh: boolean;
  /** 反查到的 preset id（"" = 取不到）。 */
  presetId: string;
  /** 反查到的档位；null = 未知 preset。 */
  tier: Tier | null;
  /** 拒绝原因（给人看；allowed=true 时为空）。 */
  reason: string;
}

/** 档位 → 是否可用的能力表（唯一映射源是 roles.ts 的 TIER_TO_PRESET）。 */
const QUERY_TIERS: readonly Tier[] = ["ro", "ro-net", "rw", "rw-shell", "cordis"];
const REFRESH_TIERS: readonly Tier[] = ["rw", "rw-shell", "cordis"];

/** preset id → 档位（由 TIER_TO_PRESET 反转，避免两处硬编码漂移）。 */
const PRESET_TO_TIER: Readonly<Record<string, Tier>> = (() => {
  const out: Record<string, Tier> = {};
  for (const [tier, preset] of Object.entries(TIER_TO_PRESET) as Array<[Tier, string]>) {
    if (typeof preset === "string" && preset.length > 0) out[preset] = tier;
  }
  return out;
})();

/** 只读探测注入点（测试用；缺省走真实 git / fs）。 */
export interface GraphifyToolDeps {
  /** 可信 cwd 解析（缺省 {@link resolveTrustedCwd}）。 */
  resolveCwd?: (ctx: any, agent: any) => string | undefined;
  /** 项目根解析（缺省 git rev-parse，失败回退入参 cwd）。 */
  resolveProjectRoot?: (cwd: string) => Promise<string | undefined>;
  /** 复用外部 manager（测试注入；缺省懒创建，注入时其生命周期由调用方掌握）。 */
  manager?: GraphifyManager;
  /** 构造 manager 的工厂（测试用于捕获 options；缺省 createGraphifyManager）。 */
  createManager?: (options: GraphifyManagerOptions) => GraphifyManager;
  /** 缺图自动首建的等待上限（毫秒；缺省 {@link AUTO_BUILD_WAIT_MS_DEFAULT}，测试用于验证超时收敛）。 */
  autoBuildWaitMs?: number;
}

/** 取当前 agent 的 preset id：`agentPresets.composedPreset(agent.ctx)`，兜底 `presetForSession`。 */
export function readComposedPresetId(ctx: any, agent: any): string {
  const readService = (): any => {
    try {
      const viaReflect = ctx?.reflect?.get?.("agentPresets", false);
      if (viaReflect) return viaReflect;
    } catch {
      /* 非 cordis 上下文（测试 stub）：继续走下面的 get */
    }
    try {
      const viaGet = typeof ctx?.get === "function" ? ctx.get("agentPresets") : undefined;
      if (viaGet) return viaGet;
    } catch {
      /* 服务缺失：视为不可用 */
    }
    try {
      const viaAgent = typeof agent?.ctx?.get === "function" ? agent.ctx.get("agentPresets") : undefined;
      if (viaAgent) return viaAgent;
    } catch {
      /* 同上 */
    }
    return undefined;
  };
  const presets = readService();
  if (!presets) return "";
  try {
    if (agent?.ctx !== undefined && typeof presets.composedPreset === "function") {
      const composed = presets.composedPreset(agent.ctx);
      if (typeof composed === "string" && composed.trim().length > 0) return composed.trim();
    }
  } catch {
    /* 取不到就落下一档 */
  }
  try {
    if (agent?.session !== undefined && typeof presets.presetForSession === "function") {
      const stored = presets.presetForSession(agent.session);
      if (typeof stored === "string" && stored.trim().length > 0) return stored.trim();
    }
  } catch {
    /* 兜底失败 → 空串，调用方按未知处理 */
  }
  return "";
}

/**
 * 是否是**子代理**会话（主代理一律不暴露图工具）。
 *
 * 判据与 delegate.ts 的深度守卫同源：header.origin === "subagent"，或任一深度候选 ≥ 1。
 * 读不到就返回 false（= 当主代理处理，fail-closed：宁可少给能力，也不给主代理开图查询）。
 */
export function isSubagentSession(agent: any): boolean {
  const header = agent?.session?.header;
  if (header?.origin === "subagent") return true;
  const candidates = [header?.delegationDepth, agent?.options?.subagentDepth, agent?.session?.delegationDepth];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) return true;
  }
  return false;
}

/**
 * 判定一次调用的权限（永远是纯读、不 spawn、不写盘）。
 *
 * @param ctx 插件上下文（只用 reflect.get / get）
 * @param agent 调用方 agent（工具作用域、旧版 when 的 context.agent 或 exec.agent）
 * @returns 能力结论；任何异常都收敛为「不允许」
 */
export function resolveGraphifyAccess(ctx: any, agent: any): GraphifyAccess {
  const deny = (reason: string, presetId = "", tier: Tier | null = null): GraphifyAccess =>
    ({ allowed: false, canQuery: false, canRefresh: false, presetId, tier, reason });
  try {
    if (!agent) return deny("缺少调用方 agent 身份");
    if (!isSubagentSession(agent)) {
      return deny("主代理不加载图查询（纯调度；需要图事实请委派子代理）");
    }
    const presetId = readComposedPresetId(ctx, agent);
    if (presetId.length === 0) return deny("取不到当前 Agent 预设，无法确认身份");
    const tier = PRESET_TO_TIER[presetId] ?? null;
    if (tier === null) {
      return deny('预设 "' + presetId + '" 不是已知子代理档位（lead / 未知预设不暴露图能力）', presetId);
    }
    const canQuery = QUERY_TIERS.includes(tier);
    const canRefresh = REFRESH_TIERS.includes(tier);
    if (!canQuery && !canRefresh) {
      return deny('档位 "' + tier + '" 不允许图操作', presetId, tier);
    }
    return { allowed: true, canQuery, canRefresh, presetId, tier, reason: "" };
  } catch (error) {
    return deny("权限判定异常：" + (error instanceof Error ? error.message : String(error)));
  }
}

/** 判断一个字符串是否是可用的绝对目录（stat + 目录检查，任何失败即否）。 */
function isTrustedDirectory(value: unknown): value is string {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  const raw = value.trim();
  if (!isAbsolute(raw)) return false;
  try {
    return statSync(raw).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 解析**可信工作目录**：只认宿主本体服务与会话 header，绝不接受模型自报路径。
 *
 * 顺序：`workingDirectory.get(session)`（无文件 IO，官方读法）→ header 的 cwd / workingDirectory /
 * projectPath（仍要求绝对路径 + 真实目录 + realpath）。
 */
export function resolveTrustedCwd(ctx: any, agent: any): string | undefined {
  const session = agent?.session;
  try {
    const service = ctx?.reflect?.get?.("workingDirectory", false)
      ?? (typeof ctx?.get === "function" ? ctx.get("workingDirectory") : undefined);
    if (service && typeof service.get === "function" && session !== undefined) {
      const value = service.get(session);
      if (typeof value === "string" && value.trim().length > 0) {
        const candidate = value.trim();
        if (isTrustedDirectory(candidate)) {
          try {
            return realpathSync.native(candidate);
          } catch {
            return candidate;
          }
        }
      }
    }
  } catch {
    /* 服务不可用 / session 形状不符：落下一档 */
  }
  const header = session?.header;
  for (const key of ["cwd", "workingDirectory", "projectPath"]) {
    const value = header?.[key];
    if (!isTrustedDirectory(value)) continue;
    try {
      return realpathSync.native(value);
    } catch {
      return value;
    }
  }
  return undefined;
}

/**
 * 只读探测 git 项目根（`git rev-parse --show-toplevel`）。
 *
 * 目的：把**同一 worktree 内的不同子目录**归一到同一 workspace 分区（共享缓存与 single-flight），
 * 而不同 worktree 各自返回自己的根 → **不会**被错误合并。
 * 任何失败（未装 git / 非仓库 / 超时）返回 undefined，由调用方保守回退可信 cwd。
 */
export function probeGitRoot(cwd: string): Promise<string | undefined> {
  return new Promise<string | undefined>((done) => {
    try {
      execFile(
        "git",
        ["rev-parse", "--show-toplevel"],
        { cwd, timeout: 3_000, windowsHide: true, maxBuffer: 64 * 1024 },
        (error, stdout) => {
          if (error) return done(undefined);
          const line = String(stdout ?? "").trim().split(/\r?\n/)[0]?.trim() ?? "";
          if (line.length === 0 || !isAbsolute(line)) return done(undefined);
          try {
            return done(realpathSync.native(line));
          } catch {
            return done(line);
          }
        },
      );
    } catch {
      done(undefined);
    }
  });
}

/** 带缓存的项目根解析器（一次会话内的重复 query 不再 spawn git）。 */
export function createProjectRootResolver(
  probe: (cwd: string) => Promise<string | undefined> = probeGitRoot,
): (cwd: string) => Promise<string> {
  const cache = new Map<string, string | undefined>();
  return async (cwd: string): Promise<string> => {
    if (cache.has(cwd)) return cache.get(cwd) ?? cwd;
    let root: string | undefined;
    try {
      root = await probe(cwd);
    } catch {
      root = undefined;
    }
    cache.set(cwd, root);
    return root ?? cwd;
  };
}

/** 把 status 渲染成一段短文本（不含图内容）。 */
function renderStatus(status: GraphifyStatusResult, root: string, cwd: string, fromCwd: boolean): string {
  const lines: string[] = [];
  lines.push("[Graphify 状态] project=" + root + (fromCwd ? "（cwd=" + cwd + "）" : ""));
  lines.push("state=" + status.state + " ok=" + String(status.ok) + " freshness=" + status.freshness);
  if (status.index) {
    lines.push("index=" + status.graphPath + " size=" + status.index.size
      + " mtime=" + new Date(status.index.mtimeMs).toISOString()
      + " ageMs=" + status.index.ageMs);
  } else {
    lines.push("index=缺失（" + status.graphPath + "）");
  }
  lines.push("cli=" + status.cli + " cliAvailable=" + status.cliAvailable);
  lines.push(status.message);
  if (status.hint) lines.push("提示：" + status.hint);
  return lines.join("\n");
}

/** 归一 CLI 配置：去空白；缺省 / 空串 → undefined（= 用 graphify 默认可执行文件）。 */
function normalizeCli(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 一次调用内使用的配置快照：enabled 与 cli 必须来自**同一次**读取，避免两次读之间漂移。 */
interface GraphifyConfigSnapshot {
  enabled: boolean;
  cli: string | undefined;
}

const DISABLED_MESSAGE = "Graphify 工具未启用（Config.graphify.enabled=false）。请改用 grep/read 定位代码。";

/**
 * 缺图自动首建的等待上限（保险丝）。
 *
 * manager 自己的 refreshTimeoutMs（默认 180s）会先给出精确超时；本层上限只防止
 * 「manager 已 dispose 但 runner 不响应 kill」这类情况把调用方无限吊住。
 */
export const AUTO_BUILD_WAIT_MS_DEFAULT = 190_000;

/** 一次「缺图自动初建」的结果：ok=true 表示图已经可查询；失败一律给可读诊断。 */
interface AutoBuildOutcome {
  ok: boolean;
  /** manager 的 refresh 状态，或本层打断标记（auto-build-timeout / auto-build-released / auto-build-disposed）。 */
  state: string;
  message: string;
  diagnostic?: string;
  hint?: string;
  elapsedMs: number;
  /** true = 复用了同 workspace 的在途初建（single-flight 合并）。 */
  coalesced: boolean;
}

/**
 * 挂载两个图工具（返回句柄，便于测试与上层诊断）。
 *
 * 定义始终在册，按调用方筛选可见工具，兼容旧版宿主的 when。
 *
 * @param ctx 插件上下文
 * @param config Config.graphify（可传 getter，热改后可见性与执行权限立刻生效）
 * @param deps 测试注入点（cwd / 项目根 / manager / manager 工厂）
 */
export function installGraphifyTools(
  ctx: any,
  config: GraphifyToolConfig | (() => GraphifyToolConfig) = {},
  deps: GraphifyToolDeps = {},
) {
  const readConfig = (): GraphifyToolConfig =>
    (typeof config === "function" ? config() : (config ?? {}));
  /** 一次调用只读一次配置：enabled 与 cli 取自同一时刻，不会「用 A 的开关配 B 的可执行文件」。 */
  const readSnapshot = (): GraphifyConfigSnapshot => {
    const cfg = readConfig() ?? {};
    return { enabled: cfg.enabled === true, cli: normalizeCli(cfg?.cli) };
  };
  const resolveCwd = deps.resolveCwd ?? resolveTrustedCwd;
  const resolveRoot = deps.resolveProjectRoot
    ? (cwd: string) => Promise.resolve(deps.resolveProjectRoot!(cwd)).then((root) => root ?? cwd)
    : createProjectRootResolver();

  // ---- 配置生命周期 -------------------------------------------------------
  // 旧实现的缺陷：cli 只在 manager **首次创建**时读一次，之后设置页把 A 改成 B（甚至关掉再打开）
  // 仍然执行 A。三条规则：
  //   1. cli 归一后变化 → 释放旧 manager，下次访问按新值惰性重建（工具定义始终在册，不重注册）；
  //   2. enabled=false → 释放资源（kill 在途子进程、清缓存），隐藏工具；重新打开惰性重建；
  //   3. 插件卸载（显式 dispose）→ terminal：不再重建，后续调用明确得到 state=disposed。
  const buildManager = deps.createManager ?? createGraphifyManager;
  const ownsManager = deps.manager === undefined; // 注入的 manager 由调用方掌握生命周期
  let manager: GraphifyManager | undefined = deps.manager;
  let builtCli: string | undefined; // 当前 manager 建出时用的归一 CLI（未建 = undefined）
  let terminal = false; // 显式 dispose 之后不再重建

  // ---- 缺图自动首建：状态与打断 -------------------------------------------
  // 用户已明确授权「某个工作区第一次被查询时，若还没有图就由宿主自动建立」，**包括只读档位**。
  // 写的是 <workspace>/graphify-out 里的派生产物，不是源码：源码写权限（cohub_graph_refresh）
  // 仍然只给 rw / rw-shell / cordis，本功能不经过 canRefresh 判定，也不放宽任何身份闸门。
  // 触发条件严格限定在：enabled=true + 已授权 query 档位 + query 分支（mode=status 不建）。
  const autoBuildWaitMs = Number.isFinite(deps.autoBuildWaitMs) && (deps.autoBuildWaitMs as number) > 0
    ? Math.floor(deps.autoBuildWaitMs as number)
    : AUTO_BUILD_WAIT_MS_DEFAULT;
  /**
   * 同 manager 同 workspace 的在途初建（single-flight：多个子代理等同一次，而不是各自去建）。
   *
   * 值里必须带发起它的 manager：配置切换会释放旧实例并清表，但旧任务可能仍处于收敛窗口内，
   * 只有「同一个 manager 实例」的任务才允许被共享——绝不拿旧 manager（或别人 workspace）的 promise。
   */
  const autoBuilds = new Map<string, { mgr: GraphifyManager; task: Promise<AutoBuildOutcome> }>();
  /** 等待者的打断钩子（dispose / 配置切换 / 保险丝超时都要能唤醒它们）。 */
  const autoBuildCancels = new Set<(reason: "disposed" | "released" | "timeout") => void>();

  /** 唤醒所有等待者并清表：生命周期终止时绝不让调用方挂在一次永远不会返回的初建上。 */
  const interruptAutoBuilds = (reason: "disposed" | "released" | "timeout"): void => {
    const waiters = [...autoBuildCancels];
    autoBuildCancels.clear();
    autoBuilds.clear();
    for (const cancel of waiters) {
      try {
        cancel(reason);
      } catch {
        /* 唤醒失败不影响生命周期收敛 */
      }
    }
  };

  const optionsFor = (cli: string | undefined): GraphifyManagerOptions =>
    (cli === undefined ? {} : { cli });

  /** 释放当前 manager（幂等）并清引用；下次访问按最新配置重建。 */
  const releaseManager = (): void => {
    // 配置切换 / 关闭：依赖旧 manager 的在途初建必须先唤醒等待者，不能挂到超时。
    interruptAutoBuilds("released");
    const current = manager;
    manager = undefined;
    builtCli = undefined;
    if (!current) return;
    try {
      current.dispose();
    } catch {
      /* dispose 失败不得阻断配置切换 */
    }
  };

  /** 按配置快照同步生命周期，只做释放，不 spawn、不改注册。 */
  const syncLifecycle = (snapshot: GraphifyConfigSnapshot): void => {
    if (!ownsManager || terminal) return;
    if (!snapshot.enabled) {
      releaseManager();
      return;
    }
    if (manager && builtCli !== snapshot.cli) releaseManager();
  };

  const managerOf = (snapshot: GraphifyConfigSnapshot): GraphifyManager => {
    if (!ownsManager) return manager as GraphifyManager;
    if (terminal) {
      // terminal 且尚无实例：建一个已 dispose 的实例（不 spawn），让调用方看到 state=disposed，
      // 而不是悄悄新建 manager 继续干活（半释放比不释放更危险）。
      if (!manager) {
        const dead = buildManager(optionsFor(snapshot.cli));
        builtCli = snapshot.cli;
        try {
          dead.dispose();
        } catch {
          /* ignore */
        }
        manager = dead;
      }
      return manager;
    }
    syncLifecycle(snapshot);
    if (!manager) {
      if (!snapshot.enabled) throw new Error(DISABLED_MESSAGE);
      manager = buildManager(optionsFor(snapshot.cli));
      builtCli = snapshot.cli;
    }
    return manager;
  };

  // 生命周期：插件卸载 / 重载时释放 manager（kill 在途子进程、清缓存）。
  // **terminal 但不置空引用**：dispose 后仍保留已释放的 manager，使后续调用明确得到 state=disposed。
  if (typeof ctx?.effect === "function") {
    ctx.effect(() => () => {
      terminal = true;
      // 先唤醒等初建的调用方（它们的 manager 即将被 dispose），再释放资源。
      interruptAutoBuilds("disposed");
      try {
        manager?.dispose();
      } catch {
        /* dispose 不得影响卸载流程 */
      }
    }, "cohub.graphify()");
  }

  /** 每次可见性检查只读一份快照。异常时仅隐藏本插件的图工具，避免中断宿主枚举。 */
  const visibleAccess = (agent: unknown): GraphifyAccess | undefined => {
    try {
      const snapshot = readSnapshot();
      syncLifecycle(snapshot);
      return snapshot.enabled ? resolveGraphifyAccess(ctx, agent) : undefined;
    } catch {
      return undefined;
    }
  };

  /** 执行期使用调用方的配置快照重新授权，包括直接调用无作用域目录中的工具。 */
  const requireAccess = (
    snapshot: GraphifyConfigSnapshot,
    agent: any,
    kind: "query" | "refresh",
  ): GraphifyAccess => {
    if (!snapshot.enabled) throw new Error(DISABLED_MESSAGE);
    const access = resolveGraphifyAccess(ctx, agent);
    const ok = kind === "query" ? access.canQuery : access.canRefresh;
    if (!ok) {
      throw new Error("拒绝 " + kind + "："
        + (access.reason || "当前身份无图能力")
        + "（preset=" + (access.presetId || "未知") + "，tier=" + (access.tier ?? "未知") + "）。"
        + "需要图事实请让有权限的子代理执行；否则用 grep/read 回退。");
    }
    return access;
  };

  const resolveWorkspace = async (agent: any): Promise<{ root: string; cwd: string; fromCwd: boolean }> => {
    const cwd = resolveCwd(ctx, agent);
    if (!cwd) {
      throw new Error("无法确定可信工作目录（workingDirectory 服务与会话 header 均无可用绝对路径）。"
        + NATIVE_FALLBACK_HINT);
    }
    const root = await resolveRoot(cwd);
    return { root, cwd, fromCwd: root !== cwd };
  };

  // ---- 缺图自动首建：执行 ---------------------------------------------------

  /**
   * 跑一次首建（内部已按 workspace 做 single-flight，本层再加一道有界等待 + 生命周期打断）。
   *
   * 用 `mode=auto`：确认缺图后 manager 会走 `extract . --code-only`（本地 AST，不含语义 LLM）；
   * 若并发窗口里图已被别人建出来，auto 会转成增量 update 而不是再全量重建。
   */
  const raceAutoBuild = (mgr: GraphifyManager, root: string): Promise<AutoBuildOutcome> => {
    let release = (): void => { /* 由 interrupted 的构造器替换 */ };
    const interrupted = new Promise<AutoBuildOutcome>((settle) => {
      const cancel = (reason: "disposed" | "released" | "timeout"): void => {
        settle({
          ok: false,
          state: reason === "timeout"
            ? "auto-build-timeout"
            : reason === "released" ? "auto-build-released" : "auto-build-disposed",
          message: reason === "timeout"
            ? "首次建图等待超过 " + autoBuildWaitMs + "ms，本次查询已放弃（建图可能仍在后台）。"
            : reason === "released"
              ? "首次建图尚未完成，Graphify 管理器已因配置变化被释放（CLI/开关改动）。"
              : "首次建图尚未完成，插件已卸载（管理器已 dispose）。",
          elapsedMs: 0,
          coalesced: false,
        });
      };
      autoBuildCancels.add(cancel);
      // 故意**不** unref：这次等待就是调用方唯一的进展来源，计时器必须能把事件循环撑住。
      const timer = setTimeout(() => cancel("timeout"), autoBuildWaitMs);
      release = () => {
        autoBuildCancels.delete(cancel);
        clearTimeout(timer);
      };
    });
    const task = (async (): Promise<AutoBuildOutcome> => {
      try {
        const result = await mgr.refresh({ workspace: root, mode: "auto" });
        return {
          ok: result.ok,
          state: result.state,
          message: result.message,
          ...(result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic }),
          ...(result.hint === undefined ? {} : { hint: result.hint }),
          elapsedMs: result.elapsedMs,
          coalesced: result.coalesced,
        };
      } catch (error) {
        return {
          ok: false,
          state: "auto-build-error",
          message: "首次建图异常：" + (error instanceof Error ? error.message : String(error)),
          elapsedMs: 0,
          coalesced: false,
        };
      }
    })();
    return Promise.race([task, interrupted]).finally(release);
  };

  /** 取同一 manager 已登记的在途初建；manager 不同一律视为没有（旧实例的任务不可复用）。 */
  const pendingAutoBuild = (mgr: GraphifyManager, root: string): Promise<AutoBuildOutcome> | undefined => {
    const entry = autoBuilds.get(root);
    return entry !== undefined && entry.mgr === mgr ? entry.task : undefined;
  };

  /** 拿到（或发起）某个 workspace 的首建：多个调用方共享同一个 promise，不会各建一次。 */
  const ensureDerivedGraph = (mgr: GraphifyManager, root: string): Promise<AutoBuildOutcome> => {
    const existing = pendingAutoBuild(mgr, root);
    if (existing) return existing;
    const task: Promise<AutoBuildOutcome> = raceAutoBuild(mgr, root).finally(() => {
      // 失败也把表项清掉：下一次调用可以重试一次（但同一次调用绝不循环重试）。
      if (autoBuilds.get(root)?.task === task) autoBuilds.delete(root);
    });
    autoBuilds.set(root, { mgr, task });
    return task;
  };

  /**
   * query 分支的前置：缺图才建，别的情况一概不碰。
   *
   * 返回 undefined = 可以继续原 query；返回值 = 首建失败，调用方必须给出诊断并**停止查询**。
   * - 图已存在 → 直接查（绝不因为「可能过期」自动刷新：索引存在 ≠ 代码最新是显式 refresh 的事）；
   * - 已有刷新在途（比如别的子代理刚调 refresh）→ 交给 manager 的 building 语义，不盲目再建；
   * - manager 已 dispose / workspace 无效 → 交给 query 自己返回 disposed / invalid-input。
   */
  const autoBuildIfMissing = async (
    mgr: GraphifyManager,
    root: string,
  ): Promise<AutoBuildOutcome | undefined> => {
    const first = pendingAutoBuild(mgr, root);
    if (first) return await first;
    let status: GraphifyStatusResult;
    try {
      status = await mgr.status(root);
    } catch {
      return undefined; // 状态探测失败不阻断查询，让 query 给出自己的诊断
    }
    // status 本身也是 await：这段等待里另一个调用可能已经发起并登记了同一次初建。
    // 必须先复核**同一 manager** 的任务并等它，再判 building——否则后到者会把前者的首建
    // 当成「别人在刷新」，直接去 query 拿到 building，而且永远不会在建成后完成自己的查询。
    const raced = pendingAutoBuild(mgr, root);
    if (raced) return await raced;
    if (status.state !== "missing-index") return undefined;
    if (status.building) return undefined; // 人工 refresh 占位（不是本层首建）：按既有 building 处理
    return await ensureDerivedGraph(mgr, root);
  };

  /** 首建失败时给一段短诊断（不宣称图可用，明确退回 grep/read）。 */
  const renderAutoBuildFailure = (
    outcome: AutoBuildOutcome,
    root: string,
    cwd: string,
    fromCwd: boolean,
  ): string => {
    const lines: string[] = [
      "[Graphify 首次建图失败] project=" + root + (fromCwd ? "（cwd=" + cwd + "）" : "")
        + " state=" + outcome.state + " elapsedMs=" + outcome.elapsedMs
        + (outcome.coalesced ? " coalesced=true" : ""),
      outcome.message,
    ];
    if (outcome.diagnostic) lines.push("诊断：" + outcome.diagnostic);
    if (outcome.hint) lines.push("提示：" + outcome.hint);
    lines.push("本次查询未继续（没有可用图）。请先用 grep/read 定位代码；修好后下一次查询会自动再试一次首建。");
    return clampOutput(lines.join("\n"), MAX_OUTPUT_CHARS_DEFAULT + 400).text;
  };

  const queryTool = defineTool({
    name: GRAPH_QUERY_TOOL,
    description: "查询 Graphify 代码图（符号/关系问题）。图已存在时只读查询、绝不刷新；"
      + "该工作区第一次被查询且还没有图时，宿主自动建一次本地 AST 派生索引（--code-only，不含语义 LLM）再继续本次查询。"
      + "mode=status 只报索引状态（不建图）。CLI 缺失 / 首建失败 / 首建超时时返回短诊断并提示 grep/read 回退。"
      + "不接收工程路径（由宿主会话目录决定）。",

    parameters: {
      query: {
        type: "string",
        description: "要查的符号 / 关系问题（如 \"who calls parseCwd\"）。mode=status 时忽略。",
      },
      mode: {
        type: "string",
        description: "query（默认，跑图查询）或 status（只看索引状态与新鲜度，不跑 CLI）",
      },
      budget: {
        type: "number",
        description: "图遍历预算（节点/边，默认 " + QUERY_BUDGET_DEFAULT + "）；过小会出现 TRUNCATED",
      },
    },

    output: {
      schema: { type: "string" as const },
      render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: String(value) }],
    },

    isConcurrencySafe: () => true,

    async execute(args: { query?: string; mode?: string; budget?: number }, exec: any) {
      // 配置快照必须在**唯一的可挂起步骤（项目根解析）之后**读取，且读取与 managerOf 之间不插 await：
      // 否则旧快照会在恢复时把「配置已切到新 CLI 并建好的 manager」释放掉、再按旧值重建（回滚新配置）。
      // 权限判定同样落在这里——任何写（首建 / 刷新）之前一定已经按当前配置校验过。
      const { root, cwd, fromCwd } = await resolveWorkspace(exec?.agent);
      const snapshot = readSnapshot(); // 单次调用一份快照：权限判定与 manager 取值同源
      requireAccess(snapshot, exec?.agent, "query");
      const mgr = managerOf(snapshot);
      const mode = typeof args?.mode === "string" ? args.mode.trim().toLowerCase() : "query";
      if (mode === "status") {
        const status = await mgr.status(root);
        return clampOutput(renderStatus(status, root, cwd, fromCwd), MAX_OUTPUT_CHARS_DEFAULT + 400).text;
      }
      const queryText = typeof args?.query === "string" ? args.query.trim() : "";
      if (queryText.length === 0) {
        throw new Error("cohub_graph_query 需要非空 query（或先用 mode=status 看索引状态）。");
      }
      const budget = clampBudget(args?.budget);
      // 缺图自动首建：只在「确实要跑一次图查询」时发生。status / 空 query / 无权限都在上面拦住了，
      // 普通 delegate 更不会走到这里（工具没被调用）。
      const autoBuild = await autoBuildIfMissing(mgr, root);
      if (autoBuild && !autoBuild.ok) return renderAutoBuildFailure(autoBuild, root, cwd, fromCwd);
      const result = await mgr.query({ workspace: root, query: queryText, budget });
      const head = "[Graphify 查询] project=" + root + (fromCwd ? "（cwd=" + cwd + "）" : "")
        + (autoBuild ? " autoBuild=" + autoBuild.state : "")
        + " state=" + result.state + " ok=" + String(result.ok)
        + (result.graph ? " indexMtime=" + new Date(result.graph.mtimeMs).toISOString() : "")
        + (result.cached ? " cached=true" : "");
      const tail: string[] = [result.message];
      if (result.state === "ok" || result.state === "ambiguous") tail.push("索引存在 ≠ 代码最新：需要最新事实请先 cohub_graph_refresh。");
      if (result.hint) tail.push(result.hint);
      if (result.candidates && result.candidates.length > 0) tail.push("候选：" + result.candidates.join(" / "));
      const body = result.text.length > 0 ? result.text : "（无图文本）";
      return clampOutput([head, "", body, "", tail.filter((line) => line.length > 0).join("\n")].join("\n"),
        MAX_OUTPUT_CHARS_DEFAULT + 600).text;
    },
  });

  const refreshTool = defineTool({
    name: GRAPH_REFRESH_TOOL,
    description: "显式刷新 Graphify 索引：auto=有图走增量（update --no-cluster）、无图走首次代码建图"
      + "（extract --code-only，不含语义 LLM）。同一工程并发刷新会被合并；不同工程串行。"
      + "仅写类/ Cordis 子代理可用，主代理与只读代理无权调用。",

    parameters: {
      mode: {
        type: "string",
        description: "auto（默认）/ build（强制首次代码建图）/ incremental（强制增量更新）",
      },
    },

    output: {
      schema: { type: "string" as const },
      render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: String(value) }],
    },

    isConcurrencySafe: () => true,

    async execute(args: { mode?: string }, exec: any) {
      // 同 query：先解析项目根（可能 await git），再唯一读取配置并立刻取 manager，
      // 避免「旧配置快照挂在根解析上，恢复后把新配置的 manager 释放掉再按旧 CLI 重建」。
      const { root, cwd, fromCwd } = await resolveWorkspace(exec?.agent);
      const snapshot = readSnapshot(); // 权限与 manager 共用同一份当前配置
      requireAccess(snapshot, exec?.agent, "refresh");
      const raw = typeof args?.mode === "string" ? args.mode.trim().toLowerCase() : "auto";
      const mode: GraphifyRefreshMode = raw === "build" || raw === "incremental" ? raw : "auto";
      const result = await managerOf(snapshot).refresh({ workspace: root, mode });
      const lines: string[] = [
        "[Graphify 刷新] project=" + root + (fromCwd ? "（cwd=" + cwd + "）" : "")
          + " state=" + result.state + " ok=" + String(result.ok)
          + (result.operation ? " operation=" + result.operation : "")
          + (result.coalesced ? " coalesced=true（复用同工程在途刷新）" : "")
          + " queuedMs=" + result.queuedMs + " elapsedMs=" + result.elapsedMs,
      ];
      if (result.graph) {
        lines.push("index=" + result.graphPath + " size=" + result.graph.size
          + " mtime=" + new Date(result.graph.mtimeMs).toISOString());
      }
      lines.push(result.message);
      if (result.diagnostic) lines.push("诊断：" + result.diagnostic);
      if (result.hint) lines.push("提示：" + result.hint);
      return clampOutput(lines.join("\n"), MAX_OUTPUT_CHARS_DEFAULT).text;
    },
  });

  if (typeof ctx.tools.include === "function") {
    // DSH 0.3 的 include 保留宿主的继承与限制。只提供自己的定义，避免回读根工具集。
    const getAll = (scope?: unknown) => {
      const tools = [queryTool, refreshTool];
      if (scope === undefined) return tools; // 无作用域目录供工具名校验使用
      const access = visibleAccess(scope);
      return tools.filter(tool => tool === queryTool ? access?.canQuery : access?.canRefresh);
    };
    ctx.tools.include({
      getAll,
      get(name: string, scope?: unknown) {
        if (name !== GRAPH_QUERY_TOOL && name !== GRAPH_REFRESH_TOOL) return undefined;
        return getAll(scope).find(tool => tool.name === name);
      },
    });
  } else {
    // DSH 0.2.2 在每步准备时传入当前 agent。
    ctx.tools.register(queryTool, { when: (activation: any) => visibleAccess(activation?.agent)?.canQuery ?? false });
    ctx.tools.register(refreshTool, { when: (activation: any) => visibleAccess(activation?.agent)?.canRefresh ?? false });
  }

  return {
    isEnabled: (): boolean => readSnapshot().enabled,
    /** 已创建的 manager（诊断 / 测试用；未创建或已因关闭释放时 undefined）。 */
    getManager: (): GraphifyManager | undefined => manager,
    /** 当前 manager 建出时使用的归一 CLI（诊断 / 测试；未建 = undefined）。 */
    getManagerCli: (): string | undefined => builtCli,
    /** 显式释放（幂等；terminal：之后不再重建，后续调用得到 state=disposed）。 */
    dispose: (): void => {
      terminal = true;
      interruptAutoBuilds("disposed");
      try {
        manager?.dispose();
      } catch {
        /* ignore */
      }
    },
    /** 兼容绝对路径解析（诊断用）。 */
    resolveProjectRoot: (cwd: string): Promise<string> => resolveRoot(resolvePath(cwd)),
  };
}
