/**
 * 办公室只读运行面——**Cordis 生命周期就绪**（替代「安装时反射读一次服务」）。
 *
 * ── 已实证的 P1 缺陷（真机 + 安装态源码双证据） ────────────────────────────────
 * 旧实现（`src/index.ts` 的 `ctx.effect(() => …, "cohub.officeRemote()")`）在挂载那一刻
 * 同步求值一次 `ctx.reflect.get('connection', false)`，结果缓存进闭包，之后既不订阅也不重试。
 * 而宿主 `connection` 服务在自己的 `apply` 里 `await BrowserAuth.create(...)` **之后**才
 * `provide`（`dsh-client-connection/lib/index.js:1027-1035`），因此启动时序一变：
 *
 * - 三条立绘路由 + roots/snapshot **永久不注册**（客户端拿 404/不可用，页面显示
 *   「原画资源不可用」「活动状态读取未接通」）；
 * - authorizer 被固化成 `createUnavailableAuthorizer(...)`，即使 sessions 随后就绪也不会恢复；
 * - 全程没有任何落盘日志（desktop 宿主不落默认 exporter），错误证据丢失。
 *
 * `reflect.get(name, false)` 的第二参数语义是「允许返回提供者尚未 ACTIVE 的实现」，
 * **不是**「订阅服务就绪」：服务尚未 provide 时它就返回 `undefined`，之后也不会重跑。
 *
 * ── 正解（与同宿主官方插件 `dsh-rewind-plugin` 一致） ──────────────────────────
 * ```
 * ctx.inject(['connection'], child => {          // 等 connection 就绪（子作用域）
 *   child.inject(['sessions'], sessionChild => { // 再等 sessions 就绪
 *     // roots / snapshot
 *   })
 * })
 * ```
 * Cordis 4.1.0 实测语义（本包 `test/office-runtime.ts` 用真实 Context 覆盖）：
 * - 依赖未提供 → 回调不执行（effect 也不跑，因此「首次等待」必须由入口先记一条日志）；
 * - 依赖 provide → 回调执行；
 * - 依赖 dispose → 子 fiber unload，回调里 `ctx.effect` / 嵌套 fiber 一并释放
 *   → 旧路由被 dispose，重新 provide 时重跑回调重新注册，**不会**重复注册冲突。
 *
 * ── 谁负责什么 ────────────────────────────────────────────────────────────────
 * | 作用域 | 内容 | 就绪条件 |
 * |---|---|---|
 * | 根 | `OfficeStore`、delegate / delegate_batch | 无（headless 也能用） |
 * | connection 子作用域 | 立绘 3 条 + `POST /api/cohub/office/client-log` | `connection` |
 * | sessions 子作用域 | `roots` / `snapshot` / `global-snapshot`（状态桥，显式继承 connection） | `connection` + `sessions` |
 *
 * 路由数一律取**真实注册结果**（`register` 的返回值计数，见各 bridge 的 `paths`），
 * 绝不凭常量假报成功。
 */
import {
  applyOfficeRemote,
  createSessionRootAuthorizer,
  resolveSessionContextFromSessions,
  createUnavailableAuthorizer,
  OFFICE_ROOTS_REJECT_REASONS,
  type ConnectionLike,
  type OfficeRemoteReport,
  type OfficeRootAuthorizer,
  type WorkspaceRecordLike,
} from "./office-remote.ts";
import type { OfficeGlobalSnapshot, OfficeSnapshot } from "./office-store.ts";
import { applyOfficeAssets, type OfficeAssetReport } from "./office-assets.ts";
import {
  applyOfficeUpstreamAssets,
  type OfficeUpstreamAssetsReport,
} from "./office-upstream-assets.ts";
import {
  applyOfficeAnimationAssets,
  type OfficeAnimationAssetsReport,
} from "./office-character-animation-assets.ts";
import {
  applyOfficeClientLog,
  createOfficeLogger,
  type OfficeLogStage,
  type OfficeLogger,
} from "./office-log.ts";

/** 只读 store 的最小契约（真实 `OfficeStore` 或其快照投影）。 */
export interface OfficeSnapshotSource {
  snapshot(rootSessionId: string): OfficeSnapshot;
  /**
   * 全局聚合（可选）：入参是**已授权根白名单**，返回白名单内的聚合快照。
   *
   * 缺省时（旧调用方 / 只做素材的测试替身）`global-snapshot` 端点**不注册**并留
   * `office/global-source-missing` 证据；绝不用 `snapshot(null)` 之类的空范围假装全局。
   */
  snapshotAll?(authorizedRootIds: ReadonlyArray<string>): OfficeGlobalSnapshot;
}

export interface OfficeRuntimeOptions {
  /** 真实宿主事件 store（`OfficeStore`）。 */
  store: OfficeSnapshotSource;
  /** 从根作用域读宿主部署级工作区（只进诊断文案，**不参与授权**）。 */
  readHostWorkspaceRoot?: () => string | null;
  /** 日志文件覆盖（测试注入临时目录，避免污染生产日志断言）。 */
  logFilePath?: string;
  /** 直接注入 logger（测试/诊断复用）。 */
  logger?: OfficeLogger;
  /** 授权来源缺失时的中文原因（入口提供，保持既有文案）。 */
  describeMissingAuth?: (state: {
    hasSessions: boolean;
    hasReadSession: boolean;
    hasListSessions: boolean;
  }) => string;
}

/** 原生素材（Claude-Office 清单）的装配结果投影——只读诊断视图，不含字节与绝对 rel URL。 */
export interface OfficeRuntimeUpstreamAssets {
  /** 真实注册成功的端点数（来自 register 计数）。 */
  readonly count: number;
  /** 清单审核通过的条目数。 */
  readonly total: number;
  /** 清单里被拒（MIME 不在闭集 / rel 不安全）的条目数。 */
  readonly skipped: number;
  /** allowlist 指纹（清单条目集变更即变化；空清单为空串）。 */
  readonly sourceSha256: string;
  /** 实际使用的 vendor public 目录（诊断用；**不写日志**）。 */
  readonly directory: string;
}

export interface OfficeRuntime {
  readonly logger: OfficeLogger;
  /** 真实日志文件的绝对路径（真机取证据此定位）。 */
  readonly logFilePath: string;
  /**
   * 当前真实已注册的路由（随生命周期变化）：
   * 社区图集 3 + 原生素材「清单条数」+ client-log 1 + 状态 3（roots / snapshot / global-snapshot）。
   * store 没有 `snapshotAll` 时状态桥只有 2 条（全局端点不注册，不假装成功）。
   */
  readonly routes: readonly string[];
  /** 原生素材装配视图（注册条数 / 清单指纹 / 目录）。 */
  readonly upstreamAssets: OfficeRuntimeUpstreamAssets;
  /** 角色 idle 动画两条固定路由的装配视图（真实注册条数 / 目录 / 未接通原因）。 */
  readonly animationAssets: {
    readonly count: number;
    readonly total: number;
    readonly directory: string;
    readonly unavailableReason: string;
  };
  dispose(): void;
}

/** 读一个可选服务（`ctx.reflect.get(name, false)`：缺失返回 null，不抛、不等待）。 */
function readOptionalService(ctx: any, name: string): any {
  try {
    if (typeof ctx?.reflect?.get !== "function") return null;
    const value = ctx.reflect.get(name, false);
    return value === undefined ? null : value;
  } catch {
    return null;
  }
}

/** workspaceRegistry 记录的规范化投影（只在请求发生时读）。 */
function toWorkspaceRecord(record: any, fallbackId: string): WorkspaceRecordLike | null {
  if (record === null || typeof record !== "object") return null;
  return {
    id: typeof record.id === "string" && record.id !== "" ? record.id : fallbackId,
    path: typeof record.path === "string" ? record.path : null,
    title: typeof record.title === "string" ? record.title : null,
  };
}

function defaultDescribeMissingAuth(state: {
  hasSessions: boolean;
  hasReadSession: boolean;
  hasListSessions: boolean;
}): string {
  const missing: string[] = [];
  if (!state.hasSessions) missing.push("sessions 服务");
  if (!state.hasReadSession) missing.push("sessions.get");
  if (!state.hasListSessions) missing.push("sessions.list");
  return "缺少 " + missing.join("、");
}

/**
 * 装配办公室运行面。**Runs at root scope**：只创建日志与两个等待链，不做任何服务反射读取。
 */
export function installOfficeRuntime(ctx: any, options: OfficeRuntimeOptions): OfficeRuntime {
  const logger = options.logger ?? createOfficeLogger({ filePath: options.logFilePath });
  const describeMissingAuth = options.describeMissingAuth ?? defaultDescribeMissingAuth;
  const readHostWorkspaceRoot = options.readHostWorkspaceRoot ?? (() => null);
  const store = options.store;

  let generation = 0;
  let disposed = false;
  /** 当前这一代的 bridge（routes 由它们的真实注册状态派生，不缓存常量）。 */
  let bridges: {
    assets?: { readonly paths: readonly string[] };
    upstream?: {
      readonly paths: readonly string[];
      readonly count: number;
      readonly total: number;
      readonly skipped: number;
      readonly sourceSha256: string;
      readonly directory: string;
    };
    clientLog?: { readonly paths: readonly string[] };
    animation?: {
      readonly paths: readonly string[];
      readonly directory: string;
      readonly unavailableReason: string;
      dispose(): void;
    };
    status?: { readonly paths: readonly string[] };
  } = {};

  /** 服务端诊断事件 → 持久 JSONL（`path/stage/status/errorCode` 全部是白名单值）。 */
  const report = (event: OfficeAssetReport | OfficeRemoteReport): void => {
    logger.record({
      event: "office.server",
      subsystem: "server",
      path: event.path,
      stage: event.stage,
      status: event.status,
      errorCode: event.errorCode,
      correlationId: null,
    }, "state");
  };

  /**
   * 原生素材（Claude-Office 清单）的诊断适配。
   *
   * 素材是 127 条精确路由，逐条落盘会刷屏且不提供额外信息，因此上游模块只发**汇总**事件：
   * - `register` + `count-<真实注册条数>`：一次说明这组路由接上了多少条；
   * - `register-failed` + `count-<清单驳回条数>` / `office/upstream-manifest-*` / `office/no-connection`；
   * - `read` + 200/404 + 稳定码：单条素材读失败（缺图/损坏/签名不符）。
   * `path` 统一收敛到既有白名单值 `lifecycle`，因此 8 字段日志 schema 不变，
   * **绝不**把 rel URL、query、本地绝对路径、字节数或 token 写进日志。
   */
  const reportUpstream = (event: OfficeUpstreamAssetsReport): void => {
    const stage: OfficeAssetReport["stage"] = event.stage === "read"
      ? "read"
      : event.stage === "register" ? "register" : "register-failed";
    report({ path: event.path, stage, status: event.status, errorCode: event.errorCode });
  };

  /**
   * idle 动画素材的诊断适配：`path` 只可能是两个固定白名单值
   * （`animations/deepseek-idle.webm` / `...-poster.png`），事件固定为
   * request / http / read / decode / register / register-failed，错误码是稳定短码。
   * **绝不**把 URL、query、绝对路径、字节数或 token 写进日志。
   */
  const reportAnimation = (event: OfficeAnimationAssetsReport): void => {
    // 只收敛到素材诊断已有的四个 stage（request 归到 read，其余原样），8 字段 schema 不变。
    const stage: OfficeAssetReport["stage"] = event.stage === "register"
      ? "register"
      : event.stage === "register-failed" ? "register-failed" : "read";
    report({ path: event.path, stage, status: event.status, errorCode: event.errorCode });
  };

  const lifecycle = (stage: OfficeLogStage, errorCode: string | null): void => {    logger.record({
      event: "office.lifecycle",
      subsystem: "server",
      path: "lifecycle",
      stage,
      status: null,
      errorCode,
      correlationId: null,
    }, "transition");
  };

  /**
   * 状态桥的授权器：sessions 来自就绪的会话服务，workspaceRegistry **按请求**读取。
   *
   * `scope` 是**已就绪的会话子作用域**：宿主把 `workspaceRegistry` 注册在自己的作用域里，
   * 从根 ctx 反射常常读不到（服务不在根 scope），旧实现因此永远拿不到工作区注册表。
   * 这里按 `scope → 根 ctx` 两级读取，两者都没有时只影响 workspaceId 校验与工作区标签。
   */
  function buildAuthorizer(sessions: any, scope: any): OfficeRootAuthorizer {
    const readSession = typeof sessions?.get === "function"
      ? (id: string): unknown => {
        try { return sessions.get(id); } catch { return undefined; }
      }
      : undefined;
    const listSessions = typeof sessions?.list === "function"
      ? (): unknown[] => {
        let value: unknown;
        try {
          value = sessions.list();
        } catch {
          // `sessions.list` 是 roots 候选集的**唯一**来源：吞成 [] 会让 /roots 返回 200 + roots:[]，
          // 把"会话枚举故障"伪装成"宿主确实没有会话"（客户端显示当前没有可观测会话）。
          // 抛出稳定可分类错误，由 office-remote 的 handler 统一映射 503 受控信封。
          throw Object.assign(new Error("会话列表暂不可用"), { code: "office/roots-unavailable" });
        }
        if (!Array.isArray(value)) {
          // 非数组同样是"枚举结果不可信"，不当作真为空。
          throw Object.assign(new Error("会话列表暂不可用"), { code: "office/roots-unavailable" });
        }
        return value;
      }
      : undefined;
    if (readSession === undefined || listSessions === undefined) {
      return createUnavailableAuthorizer(describeMissingAuth({
        hasSessions: sessions !== null && sessions !== undefined,
        hasReadSession: readSession !== undefined,
        hasListSessions: listSessions !== undefined,
      }));
    }
    return createSessionRootAuthorizer({
      loadSession: readSession,
      listSessions,
      // 每次请求都重新读注册表：注册表晚到也能生效；缺失时只影响 workspaceId 校验，
      // 不会把 roots/snapshot 整体判成 unavailable（不传 workspaceId 仍按会话 cwd 授权）。
      resolveWorkspace: (workspaceId: string) => {
        const registry = readOptionalService(scope, "workspaceRegistry")
          ?? readOptionalService(ctx, "workspaceRegistry");
        if (typeof registry?.get !== "function") return null;
        try { return toWorkspaceRecord(registry.get(workspaceId), workspaceId); } catch { return null; }
      },
      listWorkspaces: () => {
        const registry = readOptionalService(scope, "workspaceRegistry")
          ?? readOptionalService(ctx, "workspaceRegistry");
        if (typeof registry?.list !== "function") return [];
        try {
          const records = registry.list();
          if (!Array.isArray(records)) return [];
          return records
            .map((record: any, index: number) => toWorkspaceRecord(record, String(index)))
            .filter((record): record is WorkspaceRecordLike => record !== null);
        } catch { return []; }
      },
      deploymentFallbackDirectory: () => readHostWorkspaceRoot(),
    });
  }

  /**
   * roots 聚合计数落盘：**只有数字**（候选/被拒/输出），没有任何会话 id、路径或 query。
   * 页面显示"当前没有可观测会话"时，靠这三条就能分辨"宿主确实没有 live 根会话"
   * 与"有候选但被过滤"，不必再靠猜。
   */
  function withRootsDiagnostics(authorizer: OfficeRootAuthorizer): OfficeRootAuthorizer {
    return {
      status: () => authorizer.status(),
      authorize: (requestCtx, rootSessionId, workspaceId) =>
        authorizer.authorize(requestCtx, rootSessionId, workspaceId),
      async listRoots(requestCtx, workspaceId) {
        let roots;
        try {
          roots = await authorizer.listRoots(requestCtx, workspaceId);
        } catch (error) {
          // 会话枚举故障：固定 errorCode 留证（不落异常正文），原样上抛由 handler 映射 503。
          const code = (error as { code?: unknown } | null)?.code === "office/roots-unavailable"
            ? "office/roots-unavailable"
            : "office/roots-failed";
          logger.record({
            event: "office.roots.unavailable",
            subsystem: "server",
            path: "roots",
            stage: "report",
            status: null,
            errorCode: code,
            correlationId: null,
          }, "state");
          throw error;
        }
        const stats = typeof authorizer.stats === "function" ? authorizer.stats() : null;
        if (stats !== null) {
          // 计数走 errorCode（`count-<真实非负整数>`），**绝不**塞进 HTTP status：
          // status 只接受 0..599，旧实现 Math.min(599,count) 会把 1200 条裁剪成 599，
          // 既语义错误又丢证据。每条 event 独立去重，计数变化才落盘（不截断、不刷屏）。
          const counts: Array<readonly [string, number]> = [
            ["office.roots.raw-live", stats.rawLive],
            ["office.roots.valid", stats.validCandidates],
          ];
          for (const reason of OFFICE_ROOTS_REJECT_REASONS) {
            counts.push(["office.roots.rejected-" + reason, stats.reasons[reason]]);
          }
          counts.push(["office.roots.output", stats.output]);
          for (const [event, value] of counts) {
            const count = Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
            logger.record({
              event,
              subsystem: "server",
              path: "roots",
              stage: "report",
              status: null,
              errorCode: "count-" + count,
              correlationId: null,
            }, "state");
          }
        }
        return roots;
      },
    };
  }

  // 「首次等待」也要留痕：connection 一直不来时，这条是唯一能证明"在等"的证据。
  lifecycle("waiting", "office/waiting-connection");

  // 兼容降级（真机 P0）：极少数加载路径（`cordis:include` 包装、单测替身）给出的 ctx 没有
  // `inject`。**绝不能抛**——抛错会让整个插件 apply 失败，连 delegate / delegate_batch 一起挂掉，
  // 用户侧表现就是"办公室和派发都不能用"。这里退化为"只读路由不注册 + 日志留证"。
  if (typeof ctx?.inject !== "function") {
    // 降级必须**可见**：不能把「所有只读路由都没注册」静默当成 headless 成功。
    // 先试宿主 logger，再退 console（desktop 宿主不落默认 exporter，文件 sink 才是主证据）。
    const warn = "当前 ctx 没有 inject()，办公室只读路由全部未注册（routes=0，仅日志留证）";
    try { ctx?.logger?.warn?.("[cohub office] " + warn); } catch { /* logger 不可用 */ }
    logger.record({
      event: "office.lifecycle",
      subsystem: "server",
      path: "lifecycle",
      stage: "invalid",
      status: null,
      errorCode: "office/no-ctx-inject",
      correlationId: null,
    }, "transition");
    return {
      logger,
      logFilePath: logger.filePath,
      routes: [] as readonly string[],
      upstreamAssets: { count: 0, total: 0, skipped: 0, sourceSha256: "", directory: "" },
      animationAssets: { count: 0, total: 0, directory: "", unavailableReason: "office/no-ctx-inject" },
      dispose(): void {
        if (disposed) return;
        disposed = true;
        logger.dispose();
      },
    };
  }

  const connectionFiber = ctx.inject(["connection"], (child: any) => {
    if (disposed) return;
    generation += 1;
    bridges = {};
    // connection 真的就绪了才记 connready：与 waiting 配对，能区分「一直没等到 connection」
    // 与「connection 到了但 sessions 没到」两种真机形态。
    lifecycle("connready", null);
    lifecycle(generation === 1 ? "ready" : "rebind", null);
    // 显式取子作用域的 connection（`inject` 保证它已就绪）；不用安装时的旧缓存。
    const connection: ConnectionLike | null = child?.connection
      ?? readOptionalService(child, "connection");

    // ① 立绘素材（3 条固定 allowlist 路由）——只依赖 connection（社区图集，不进 MIT 公开清单）。
    const assets = applyOfficeAssets(child, { connection, report, localFallback: true });
    // ①′ Claude-Office 原生素材：清单 allowlist 的**精确**路由（当前 127 条），同样只依赖 connection。
    //     与 ① 完全隔离：本组注册失败只在组内回滚，绝不触碰社区图集 / client-log / 状态桥。
    const upstream = applyOfficeUpstreamAssets(child, { connection, report: reportUpstream });
    // ①″ 角色 idle 动画：两条**写死的**精确路由（webm + poster）。与 ①/①′ 完全隔离，
    //     本组注册失败只在组内回滚；素材目录缺失时 0 条路由 + 稳定码日志，其余功能照常。
    const animation = applyOfficeAnimationAssets(child, { connection, report: reportAnimation, localFallback: true });
    // ② 客户端上报端点（POST /api/cohub/office/client-log）——只依赖 connection。
    const clientLog = applyOfficeClientLog(child, { connection, logger });
    bridges = { assets, upstream, clientLog, animation };

    // ③ 状态桥（roots / snapshot / global-snapshot）——显式继承 connection，等 sessions 就绪。
    child.inject(["sessions"], (sessionChild: any) => {
      if (disposed) return;
      const sessions = sessionChild?.sessions ?? readOptionalService(sessionChild, "sessions");
      // 全局聚合闭包：store 只按**授权白名单**搬运（白名单由 bridge 用同一次 listRoots 产出）。
      // 旧 store / 素材测试替身没有 snapshotAll → 不传，bridge 会拒绝注册该端点并留稳定码。
      // 显式 bind：闭包在 applyOfficeRemote 内被调用时不再持有 store 的 this。
      const snapshotAll = typeof store.snapshotAll === "function" ? store.snapshotAll.bind(store) : null;
      const bridge = applyOfficeRemote(sessionChild, {
        connection,
        authorizer: withRootsDiagnostics(buildAuthorizer(sessions, sessionChild ?? child)),
        // 会话 → 授权根绑定：**唯一**来源是真实 `sessions.get` 的官方 header（父链 + 分类）。
        // 缺 sessions.get 时传 undefined → 该端点不注册（503 fail-closed），不伪造 global 兜底。
        ...(typeof (sessions as any)?.get === "function" ? {
          resolveSessionContext: (sessionId: string) => resolveSessionContextFromSessions(sessions, sessionId),
        } : {}),
        loadSnapshot: (rootSessionId: string) => store.snapshot(rootSessionId),
        ...(snapshotAll === null ? {} : {
          loadGlobalSnapshot: (authorizedRootIds: readonly string[]) => snapshotAll(authorizedRootIds),
        }),
        report,
      });
      bridges = {
        assets: bridges.assets,
        upstream: bridges.upstream,
        clientLog: bridges.clientLog,
        animation: bridges.animation,
        status: bridge,
      };
      // sessions 真正注入成功才记 sessionsready：routes() 从 4 条变 6 条的时点有独立日志证据。
      lifecycle("sessionsready", null);
    });

    return () => {
      bridges = {};
      // connection 卸载（宿主关停 / 桌面窗口关闭）时，旧路由已由各自 bridge 的 effect dispose。
      lifecycle("removed", "office/connection-removed");
    };
  });

  return {
    logger,
    logFilePath: logger.filePath,
    get routes(): readonly string[] {
      return [
        ...(bridges.assets?.paths ?? []),
        ...(bridges.upstream?.paths ?? []),
        ...(bridges.animation?.paths ?? []),
        ...(bridges.clientLog?.paths ?? []),
        ...(bridges.status?.paths ?? []),
      ];
    },
    get animationAssets(): { readonly count: number; readonly total: number; readonly directory: string; readonly unavailableReason: string } {
      return {
        count: bridges.animation?.paths.length ?? 0,
        total: bridges.animation === undefined ? 0 : 2,
        directory: bridges.animation === undefined ? "" : bridges.animation.directory,
        unavailableReason: bridges.animation === undefined ? "office/animation-not-installed" : bridges.animation.unavailableReason,
      };
    },
    get upstreamAssets(): OfficeRuntimeUpstreamAssets {
      return {
        count: bridges.upstream?.count ?? 0,
        total: bridges.upstream?.total ?? 0,
        skipped: bridges.upstream?.skipped ?? 0,
        sourceSha256: bridges.upstream?.sourceSha256 ?? "",
        directory: bridges.upstream?.directory ?? "",
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      try { bridges.animation?.dispose(); } catch { /* 已卸载 */ }
      bridges = {};
      try {
        const disposer = connectionFiber as unknown as { dispose?: () => unknown } | undefined;
        disposer?.dispose?.();
      } catch { /* 已卸载 */ }
      logger.record({
        event: "office.lifecycle",
        subsystem: "server",
        path: "lifecycle",
        stage: "dispose",
        status: null,
        errorCode: null,
        correlationId: null,
      }, "transition");
      logger.dispose();
    },
  };
}
