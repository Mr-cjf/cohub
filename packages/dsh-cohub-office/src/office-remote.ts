/**
 * 办公室只读通信桥（host 侧）——认证/授权按宿主真实入口重建。
 *
 * 目标：把 `OfficeStore.snapshot(rootSessionId)` 以**只读**方式送到 Web 客户端，
 * 且不写盘、不依赖 Typert 代码生成。
 *
 * ── 传输取证（安装态 DSH 0.2.2-rc.5，app.asar 内 JS 实读） ─────────────────────
 * 1. `dsh-host-webserver/lib/index.js:580-618`：exact 路由**先于** `/api` prefix 匹配，
 *    且执行 `resource` 时不做任何认证。因此把本桥注册成 exact 路由等于开一个匿名读取口
 *    （旧实现的缺陷）。
 * 2. 宿主认证在 `dsh-client-connection/lib/index.js:1044-1058`：`/api` prefix handler 先
 *    `connection.admit(req)`（`isTrusted` + 浏览器 cookie / API 凭据），拒绝时写
 *    401/403；通过后把 `peer` 交给共享 Fetch handler。
 * 3. `dsh-client-connection/lib/index.js:731-735` 公开
 *    `connection.fetch.register({ path, methods, requestBody, fetch })`；`:820-854`
 *    说明该路由由上述 `/api` handler 分发，且**非 owner peer 一律 403**，注册生命周期由
 *    `owner.effect` 托管并返回 disposer，重复注册抛错。
 * 4. `dsh-client-connection/lib/index.js:973-977` `assertFetchRoute`：path 必须是
 *    `/api/<segment>...`（segment 只允许 `[A-Za-z0-9_$.-]`），methods 非空且不重复。
 *
 * 结论：本桥只通过 `connection.fetch.register` 暴露 GET/HEAD；拿不到 `connection`
 * 服务时**不注册任何路由**（fail-closed），绝不回退成无认证的 exact 路由。
 *
 * ── 授权模型（V1：只服务已认证的 owner） ─────────────────────────────────────
 * - 传输层由宿主保证：匿名 → 401、不可信 Host → 403、非 owner peer → 403。
 * - 业务层由 `OfficeRootAuthorizer` 保证：调用者只能读取**自己可访问的合法根会话**。
 *   判定全部来自宿主真实元数据，**不使用** `sessions.has/get/list` 的存在性当授权，
 *   也不接受客户端字符串自称。
 *   1. peer 必须是 owner（防御性复检）；
 *   2. root 必须是 live session；
 *   3. root 必须是根会话（官方 `origin: "subagent"` / `delegationDepth` 分类，子代理会话拒绝）；
 *   4. 会话必须带可验证的 `header.cwd`；客户端若携带 `workspaceId`，必须能被
 *      `workspaceRegistry.get(id)` 解析且与 `header.cwd` 相等（未知工作区拒绝）；
 *   5. 任一判定来源不可用 → `office/auth-unavailable`（503），fail-closed。
 * - 部署 fallback 目录（`workingDirectory.defaultDirectory`）**不参与授权或过滤**：
 *   它只是部署级回退值，用户在 GUI 选择的工作区与它不同是常态。
 * - `roots` 端点返回通过同一规则的会话（附 `workspaceRegistry` 的可信工作区标签，
 *   不含绝对路径），客户端据此让用户选择，而不是猜"当前工作区"。
 * - `global-snapshot` 端点把**所有已授权根会话**聚合给"全局办公室"视图：
 *   授权白名单只来自 `authorizer.listRoots(ctx)`（owner / 根会话 / 工作区判定全在授权层），
 *   客户端传的 `rootSessionId` 一律忽略；授权不可用 → 503，零根 → 200 + 空 roots/runs。
 *   旧 `roots` / `snapshot?rootSessionId=` 的形状与授权行为**完全不变**，会话侧栏继续用它。
 */
import type { OfficeGlobalSnapshot, OfficeSnapshot } from "./office-store.ts";

/** 只读端点根路径（客户端同源 GET）。 */
export const OFFICE_ROUTE_BASE = "/api/cohub/office";
/** 授权根会话列表端点。 */
export const OFFICE_ROOTS_PATH = OFFICE_ROUTE_BASE + "/roots";
/** 快照端点（需 `?rootSessionId=`）。 */
export const OFFICE_SNAPSHOT_PATH = OFFICE_ROUTE_BASE + "/snapshot";
/**
 * 全局快照端点：**聚合所有已授权根会话**，没有"当前会话"参数。
 *
 * 授权输入只能来自服务端（`authorizer.listRoots(context)`），客户端传任何
 * `rootSessionId` / `workspaceId` 都不参与授权，未知根不会因参数而生效。
 */
export const OFFICE_GLOBAL_SNAPSHOT_PATH = OFFICE_ROUTE_BASE + "/global-snapshot";
/** 会话 → 已授权根的**精确**绑定端点（owner + 真实 sessions.get 父链，缺省不注册）。 */
export const OFFICE_SESSION_CONTEXT_PATH = OFFICE_ROUTE_BASE + "/session-context";

/** 可信工作区标签（来自宿主 `workspaceRegistry`，**不含绝对路径**）。 */
export interface OfficeWorkspaceLabel {
  id: string;
  title?: string;
}

/** 授权根会话描述（客户端据此选受信任 root，不再猜当前会话）。 */
export interface OfficeRootInfo {
  sessionId: string;
  title?: string;
  updatedAt?: number;
  /** 宿主认为是"当前/最近活动"的那一个（客户端优先选它）。 */
  current?: boolean;
  /** 该 root 在 `workspaceRegistry` 中的真实归属（供用户区分同名会话；不含路径）。 */
  workspace?: OfficeWorkspaceLabel;
}

/** 一次 HTTP 读取的调用者上下文（由宿主 `/api` handler 产出）。 */
export interface OfficeRequestContext {
  request: Request;
  /**
   * 已认证 peer。真实宿主 exact 路由的 `fetch(request)` **不传 peer**
   * （`dsh-client-connection/src/rpc.ts` 的 `ConnectionFetchRoute.fetch` 只有 request），
   * 因此经路由进入时它是 `undefined`，靠 `transportOwner` 表达"宿主已完成 owner 门禁"。
   */
  peer: unknown;
  /**
   * 宿主传输层已强制 owner：
   * `createSharedFetchHandler.fetch()` 在命中 exact 路由前对非 owner peer 直接 403
   * （`rpc-host.ts` "only the owner reaches them"），随后才 `route.fetch(request)`。
   */
  transportOwner?: boolean;
}

export type OfficeDenialStatus = 400 | 401 | 403 | 405 | 500 | 503;

/** 拒绝结果：状态码 + 稳定 code + 可展示信息。 */
export interface OfficeDenial {
  ok: false;
  status: OfficeDenialStatus;
  code: string;
  message: string;
  /** 机器可读的细因（例如 subagent-session / workspace-mismatch）。 */
  reason?: string;
}

export type OfficeDecision = { ok: true; rootSessionId: string } | OfficeDenial;

/**
 * 一次 `listRoots` 的聚合计数（**只有数字**：不含会话 id、路径、query）。
 * 用于证明"到底有没有候选、被什么规则拒了多少"——页面显示空列表时不能再靠猜。
 */
export interface OfficeRootsStats {
  /** `sessions.list()` 的**原始**记录数（含缺 id / 重复 id 的样本，不截断）。 */
  rawLive: number;
  /** 带可用 session id 的候选数（去重前；validCandidates = rejected - missing-id + output）。 */
  validCandidates: number;
  /** 被规则拒绝的样本总数（含缺 id / 重复 id / 未知会话 / 子会话 / 工作区不可验证）。 */
  rejected: number;
  /** 最终输出的 root 数（rawLive = rejected + output）。 */
  output: number;
  /** 分规则拒绝计数（固定 enum 键名，便于聚合；每类都计入 rejected）。 */
  reasons: Readonly<Record<OfficeRootsRejectReason, number>>;
}

/** 拒绝原因的固定 enum：缺 id / 重复 id / 未知会话 / 子会话 / 工作区不可验证 / 工作区不符。 */
export type OfficeRootsRejectReason =
  | "missing-id"
  | "duplicate-id"
  | "unknown-session"
  | "subagent-session"
  | "workspace-unknown"
  | "workspace-mismatch";

/** 拒绝原因的唯一顺序来源（诊断事件 `office.roots.rejected-<reason>` 按此枚举生成）。 */
export const OFFICE_ROOTS_REJECT_REASONS: readonly OfficeRootsRejectReason[] = [
  "missing-id",
  "duplicate-id",
  "unknown-session",
  "subagent-session",
  "workspace-unknown",
  "workspace-mismatch",
];

/** 授权服务自身状态；不可用时所有端点 fail-closed。 */
export interface OfficeAuthorizerStatus {
  available: boolean;
  /** 不可用原因（中文，可展示）。 */
  reason: string;
}

/**
 * 请求级授权器契约。
 *
 * 两个端点共用同一套规则：`authorize` 判单个 root，`listRoots` 只列出**通过同一规则**的 root。
 * 实现方不得用"会话存在"代替授权。
 */
export interface OfficeRootAuthorizer {
  status(): OfficeAuthorizerStatus;
  /**
   * `workspaceId` 由客户端可选携带：传了就必须能被宿主 `workspaceRegistry.get(id)` 解析，
   * 且 root 的 `header.cwd` 必须等于该工作区 path，否则拒绝。不传则按"owner 在本宿主
   * 可访问的合法根会话"授权（owner 在官方 session API 本就有这些工作区访问权）。
   */
  authorize(
    ctx: OfficeRequestContext,
    rootSessionId: string | null,
    workspaceId?: string | null,
  ): Promise<OfficeDecision>;
  listRoots(ctx: OfficeRequestContext, workspaceId?: string | null): Promise<OfficeRootInfo[]>;
  /** 最近一次 `listRoots` 的聚合计数（可选：实现方可提供，便于落盘证据）。 */
  stats?(): OfficeRootsStats | null;
}

/** `connection.fetch.register` 的真实形状（`dsh-client-connection/src/rpc.ts` 的 `ConnectionFetchRoute`）。 */
export interface ConnectionFetchRouteLike {
  path: string;
  methods: readonly string[];
  /** 真实取值只有 `buffered` | `streaming`（旧写法的 `stream` 不是合法值）。 */
  requestBody: "buffered" | "streaming";
  /** 真实签名只有 request：peer 由共享 handler 事先门禁，不传给 route。 */
  fetch: (request: Request) => Response | Promise<Response>;
}

export interface ConnectionLike {
  fetch?: {
    /** 真实返回 disposer（`owner.effect` 产物，可能是 Promise）。 */
    register?: (route: ConnectionFetchRouteLike) => (() => void | Promise<void>) | void;
  };
}

export interface OfficeRemoteOptions {
  /** 已授权的快照读函数（rootSessionId 已通过授权，桥自身不再放宽范围）。 */
  loadSnapshot: (rootSessionId: string, signal?: AbortSignal) => OfficeSnapshot | Promise<OfficeSnapshot>;
  /**
   * 全局快照读函数：入参是**已授权根白名单**（来自 `authorizer.listRoots` 的输出投影）。
   *
   * 缺失时全局端点**不注册**（fail-closed + 稳定码留证），绝不退化成"没有参数就返回全部"。
   */
  loadGlobalSnapshot?: (
    authorizedRootIds: readonly string[],
    signal?: AbortSignal,
  ) => OfficeGlobalSnapshot | Promise<OfficeGlobalSnapshot>;
  /** **必填**：请求级授权器；缺失时桥 fail-closed 且不注册路由。 */
  authorizer?: OfficeRootAuthorizer | null;
  /**
   * 调用方显式传入的 connection（由 `ctx.inject(['connection'], child => …)` 的**子作用域**给出）。
   * 缺省时才回落到安装时读一次 `ctx.reflect.get('connection', false)`（向后兼容旧调用方）。
   */
  connection?: ConnectionLike | null;
  /** 只注册到别的前缀（测试用）。 */
  routeBase?: string;
  /**
   * **可选**：`/session-context` 的绑定解析（缺省 → 该端点不注册，请求 503 fail-closed）。
   * 实现只能走官方 `sessions.get` + `SessionHeader`，不得读文件 / 聊天 / 认证。
   */
  resolveSessionContext?: (sessionId: string) => OfficeSessionContextResolution | Promise<OfficeSessionContextResolution>;
  /** 仅用于诊断消息；不参与认证。 */
  sessions?: unknown;
  webServer?: unknown;
  /** 诊断回调（持久 JSONL）：注册成功/失败、每次 HTTP 状态与稳定 errorCode。 */
  report?: ((event: OfficeRemoteReport) => void) | null;
}

/** 诊断事件里的逻辑端点名（固定 enum，与 `OFFICE_LOG_PATHS` 对齐）。 */
export type OfficeRemoteReportPath = "roots" | "snapshot" | "global-snapshot" | "session-context";

/** 诊断事件（只带逻辑端点名与稳定短码，不含 query/header/绝对路径）。 */
export interface OfficeRemoteReport {
  path: OfficeRemoteReportPath;
  stage: "register" | "register-failed" | "http";
  status: number | null;
  errorCode: string | null;
}

export interface OfficeRemoteBridge {
  /** 已注册的路径（注册失败的为空）。 */
  readonly paths: readonly string[];
  /** 是否真的接上了宿主 connection.fetch 注册入口。 */
  readonly registered: boolean;
  /** 端口/服务不可用时的原因（诊断用，不是异常）。 */
  readonly unavailableReason: string;
  /** 与各端点同语义的进程内调用（测试与宿主内读取共用）。 */
  snapshot(ctx: OfficeRequestContext, rootSessionId: string | null, workspaceId?: string | null): Promise<OfficeSnapshot>;
  /** 全局快照（与 `GET global-snapshot` 同语义：白名单来自同一次授权）。 */
  globalSnapshot(ctx: OfficeRequestContext): Promise<OfficeGlobalSnapshot>;
  /** 会话 → 已授权根绑定（与 `GET session-context` 同语义；缺省 resolver 时抛 503 码）。 */
  sessionContext(ctx: OfficeRequestContext, sessionId: string): Promise<OfficeSessionContext>;
  listRoots(ctx: OfficeRequestContext, workspaceId?: string | null): Promise<OfficeRootInfo[]>;
  /** 直接暴露授权器（宿主内其它只读视图可复用同一规则）。 */
  readonly authorizer: OfficeRootAuthorizer | null;
  dispose(): void;
}

/** 逐条回收 disposer：真实 disposer 可能返回 Promise（`owner.effect`），失败只记不抛。 */
function runDisposers(list: Array<() => void | Promise<void>>): void {
  for (const off of list) {
    try {
      const result = off();
      if (result !== null && typeof result === "object" && typeof (result as Promise<void>).catch === "function") {
        void (result as Promise<void>).catch(() => { /* 已移除或已卸载 */ });
      }
    } catch { /* 已移除 */ }
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function denialResponse(denial: OfficeDenial, body: unknown = null): Response {
  return jsonResponse(denial.status, {
    ok: false,
    error: { code: denial.code, message: denial.message, ...(denial.reason === undefined ? {} : { reason: denial.reason }) },
    ...(body === null ? {} : { value: body }),
  });
}

function normalizeRoot(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function clip(value: unknown, max: number): string {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length > max ? text.slice(0, max) + "…" : text;
}

function textOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** 取会话对象上的 header（真实 Session 实现把元数据放在 `header`，见 dsh-session 的 create/fork）。 */
function headerOf(session: unknown): Record<string, unknown> | null {
  if (session === null || typeof session !== "object") return null;
  const header = (session as Record<string, unknown>)["header"];
  if (header !== null && typeof header === "object") return header as Record<string, unknown>;
  return null;
}

/**
 * 根会话判定：以官方 `SessionHeader` 的分类字段为准（`dsh-session/src/types.ts`）。
 *
 * - `origin: "subagent"` 是官方子会话分类（`dsh-subagent` 的 `childSessionMeta` 写入）；
 * - `delegationDepth > 0` 是持久化委派深度，同样只用于子会话；
 * - `parentSession` 单独存在**不足以**判定子会话：官方明确说明历史普通 fork 也可能保留它，
 *   因此仅在完全没有 `origin` 的旧记录上作为兜底，避免误拒普通 fork。
 */
function isChildSession(session: unknown): boolean {
  const header = headerOf(session);
  // 没有 header 的 live 会话按"宿主没给分类元数据"处理：不因此把合法根会话判掉。
  if (header === null) return false;
  const origin = textOf(header["origin"]);
  if (origin !== null) return origin === "subagent";
  const depth = header["delegationDepth"];
  if (typeof depth === "number" && Number.isFinite(depth) && depth > 0) return true;
  // **绝不**用 `parentSession` 判子会话：官方 types.ts 明确写它"does not classify a
  // Session as a subagent; use origin for that distinction"。历史普通 fork 会继承
  // parentSession，旧兜底会把用户 fork 出来的根会话整批滤掉（roots=[] 的一条真因）。
  return false;
}

/** 会话工作区：真实 header 的 cwd（`SessionStore.fork` 会继承 `header.cwd`，见 dsh-session:2107）。 */
function cwdOf(session: unknown): string | null {
  const header = headerOf(session);
  if (header !== null) {
    const cwd = textOf(header["cwd"]) ?? textOf(header["workspacePath"]);
    if (cwd !== null) return cwd;
  }
  if (session !== null && typeof session === "object") {
    const raw = session as Record<string, unknown>;
    return textOf(raw["cwd"]) ?? textOf(raw["workspacePath"]);
  }
  return null;
}

/** 路径比较用的规范化（Windows 大小写不敏感、去尾部分隔符）。 */
export function normalizeWorkspacePath(value: unknown): string | null {
  const text = textOf(value);
  if (text === null) return null;
  let normalized = text.replace(/[\\/]+$/, "");
  if (normalized === "") normalized = text;
  normalized = normalized.replace(/\\/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** 宿主真实工作区记录（`workspaceRegistry.get/list` 实体的投影）。 */
export interface WorkspaceRecordLike {
  id: string;
  path?: string | null;
  title?: string | null;
}

/** 会话上下文解析结果：只有会话身份，不含其它 task / 私密路径。 */
export interface OfficeSessionContext {
  /** 请求方注入的会话 id（原样回显，供客户端校验响应归属）。 */
  sessionId: string;
  /** 经父链上溯并复核后的**已授权根**会话 id。 */
  rootSessionId: string;
  /** 根会话的官方 header 标题（可缺省；仅用于「本会话」标签）。 */
  title?: string;
}

/** 解析失败（稳定码 + reason；调用方不得据此回退 global）。 */
export interface OfficeSessionContextDenial {
  ok: false;
  status: 403 | 503;
  code: string;
  message: string;
  reason: string;
}

export type OfficeSessionContextResolution =
  | { ok: true; value: OfficeSessionContext }
  | OfficeSessionContextDenial;

/** 会话上下文父链上限：防止损坏/恶意 header 造成无界上溯。 */
export const OFFICE_SESSION_CONTEXT_MAX_DEPTH = 16;

function contextDenial(code: string, message: string, reason: string, status: 403 | 503 = 403): OfficeSessionContextDenial {
  return { ok: false, status, code, message, reason };
}

/**
 * 用真实 `sessions.get` 把请求会话**绑定**到已授权根（官方 `SessionHeader` 分类，不读文件/聊天/认证）。
 *
 * - 只有官方分类为子会话（`origin === "subagent"` 或 `delegationDepth > 0`）才沿 `parentSession` 上溯；
 *   普通 fork（仅有 `parentSession`）按**自身**作根，绝不把用户的根会话判成子会话；
 * - 父链缺失 → 403 `session-parent-missing`；成环 → 403 `session-chain-loop`；
 *   超过深度上限 → 403 `session-context-too-deep`；任一环不是 live 会话 → 403 `unknown-session`；
 * - 返回的只是**候选根**，最终仍由 `authorizer.authorize` 复核 owner 与根会话分类（跨 owner → 403）。
 */
export function resolveSessionContextFromSessions(
  sessions: unknown,
  requestedSessionId: string,
  maxDepth: number = OFFICE_SESSION_CONTEXT_MAX_DEPTH,
): OfficeSessionContextResolution {
  const requested = normalizeRoot(requestedSessionId);
  if (requested === null) return contextDenial("office/session-required", "缺少 sessionId", "session-required");
  const get = (sessions as { get?: unknown } | null | undefined)?.get;
  if (typeof get !== "function") {
    return contextDenial("office/auth-unavailable", "会话上下文解析不可用：宿主未提供 sessions.get", "auth-unavailable", 503);
  }
  const limit = typeof maxDepth === "number" && Number.isFinite(maxDepth) && maxDepth > 0
    ? Math.floor(maxDepth)
    : OFFICE_SESSION_CONTEXT_MAX_DEPTH;
  const read = get as (this: unknown, id: string) => unknown;
  const seen = new Set<string>();
  let current: string = requested;
  let title: string | undefined;
  for (let depth = 0; depth <= limit; depth += 1) {
    if (seen.has(current)) {
      return contextDenial("office/root-not-authorized", "会话父链成环，无法确定授权根", "session-chain-loop");
    }
    seen.add(current);
    let session: unknown;
    try { session = read.call(sessions, current); } catch { session = undefined; }
    if (session === null || session === undefined) {
      return current === requested
        ? contextDenial("office/root-not-authorized", "该会话不存在或已结束", "unknown-session")
        : contextDenial("office/root-not-authorized", "会话父链缺少可验证的父会话", "session-parent-missing");
    }
    const header = headerOf(session);
    if (!isChildSession(session)) {
      // 走到一个非子会话：它就是授权根；普通 fork 在此按自身分类，不再上溯。
      const rootTitle = clip(header?.["title"], 80);
      if (rootTitle !== "") title = rootTitle;
      const value: OfficeSessionContext = { sessionId: requested, rootSessionId: current };
      if (title !== undefined) value.title = title;
      return { ok: true, value };
    }
    const parent = normalizeRoot(header?.["parentSession"]);
    if (parent === null) {
      return contextDenial("office/root-not-authorized", "子会话缺少可验证的父会话，无法绑定授权根", "session-parent-missing");
    }
    current = parent;
  }
  return contextDenial("office/root-not-authorized", "会话父链超过深度上限，无法确定授权根", "session-context-too-deep");
}

/** 创建授权器所需的宿主真实元数据来源（全部可注入，便于契约测试）。 */
export interface SessionRootAuthorizerOptions {
  /** 真实 `sessions.get(id)`（返回 Session 实例或 undefined）。 */
  loadSession?: (sessionId: string) => unknown;
  /** 真实 `sessions.list()`（活动会话数组）。 */
  listSessions?: () => unknown[] | Promise<unknown[]>;
  /** 真实 `workspaceRegistry.get(id)`：客户端携带的 workspaceId 只能靠它验证。 */
  resolveWorkspace?: (workspaceId: string) => WorkspaceRecordLike | null | undefined;
  /** 真实 `workspaceRegistry.list()`：只用于给 roots 打可信工作区标签（不公开路径）。 */
  listWorkspaces?: () => WorkspaceRecordLike[] | Promise<WorkspaceRecordLike[]>;
  /**
   * 部署级回退目录（`workingDirectory.defaultDirectory`）。
   * **绝不参与授权**：它只是部署 fallback，不等于用户当前工作区；这里仅用于诊断文案，
   * 不参与 root 过滤（否则其他工作区的合法根会话会全部消失）。
   */
  deploymentFallbackDirectory?: () => string | null | undefined;
  /** 宿主当前根会话（仅用于给列表打 `current` 标记，不参与授权）。 */
  currentRootSessionId?: () => string | null | undefined;
  /** 覆盖 owner 判定（缺省读 `peer.principal.kind === 'owner'`）。 */
  isOwnerPeer?: (peer: unknown) => boolean;
  /** 覆盖根会话判定（缺省见 `isChildSession`）。 */
  isRootSession?: (session: unknown) => boolean;
}

function defaultOwnerPeer(peer: unknown): boolean {
  if (peer === null || typeof peer !== "object") return false;
  const principal = (peer as Record<string, unknown>)["principal"];
  if (principal === null || typeof principal !== "object") return false;
  return (principal as Record<string, unknown>)["kind"] === "owner";
}

/**
 * 真实授权的实现：owner peer + live session + 官方根会话分类 + 可选 workspaceId 校验。
 *
 * 认证（owner）由宿主 `/api` admission 保证；这里只做业务层"读哪个 root"的判定：
 * - root 必须是 live session 且不是子代理会话（`origin !== 'subagent'`）；
 * - 会话必须带 `header.cwd`（没有可验证工作区就拒绝）；
 * - 客户端若携带 `workspaceId`，必须由 `workspaceRegistry.get(id)` 解析出 path，
 *   且 root 的 `header.cwd` 与之相等，否则拒绝（未知 workspace → 403 workspace-unknown）；
 * - **不使用**部署 fallback 目录过滤：用户在 GUI 选的工作区与部署目录不同是常态。
 *
 * 任一来源缺失 → 授权服务不可用（fail-closed 503），绝不退化成"会话存在即允许"。
 */
export function createSessionRootAuthorizer(
  options: SessionRootAuthorizerOptions = {},
): OfficeRootAuthorizer {
  const isOwner = options.isOwnerPeer ?? defaultOwnerPeer;
  const isRoot = options.isRootSession ?? ((session: unknown) => !isChildSession(session));

  function unavailableReason(): string {
    if (typeof options.loadSession !== "function") return "宿主未提供会话读取（sessions.get）";
    if (typeof options.listSessions !== "function") return "宿主未提供会话枚举（sessions.list）";
    return "";
  }

  function status(): OfficeAuthorizerStatus {
    const reason = unavailableReason();
    if (reason !== "") return { available: false, reason };
    return { available: true, reason: "" };
  }

  function checkPeer(ctx: OfficeRequestContext): OfficeDenial | null {
    // 经宿主 exact 路由进入时 peer 不随 route 传递，owner 门禁已由共享 handler 执行。
    if (ctx.transportOwner === true) return null;
    if (isOwner(ctx.peer)) return null;
    return {
      ok: false,
      status: 403,
      code: "office/owner-required",
      message: "办公室只对已认证的本机所有者开放（远程受限访问不支持）",
      reason: "owner-required",
    };
  }

  /** 把 registry 记录解析成规范化 path（未知/不可读返回 null）。 */
  function resolveWorkspacePath(workspaceId: string): string | null {
    if (typeof options.resolveWorkspace !== "function") return null;
    try {
      const record = options.resolveWorkspace(workspaceId);
      if (record === null || record === undefined) return null;
      return normalizeWorkspacePath(record.path);
    } catch {
      return null;
    }
  }

  function checkRoot(sessionId: string, workspaceId: string | null = null): OfficeDecision {
    const state = status();
    if (!state.available) {
      return { ok: false, status: 503, code: "office/auth-unavailable", message: "办公室授权服务不可用：" + state.reason, reason: "auth-unavailable" };
    }
    const session = options.loadSession?.(sessionId);
    if (session === null || session === undefined) {
      return { ok: false, status: 403, code: "office/root-not-authorized", message: "该会话不存在或已结束", reason: "unknown-session" };
    }
    if (!isRoot(session)) {
      return { ok: false, status: 403, code: "office/root-not-authorized", message: "子代理会话不能作为办公室根", reason: "subagent-session" };
    }
    // 真实 `SessionHeader.cwd` 是**可选**字段（dsh-session types.ts:70；`meta.cwd` 缺省时
    // store 根本不写 cwd，见 dsh-session 1835 行）。桌面宿主由 workspace 服务持有工作区，
    // 会话 header 里没有 cwd 是合法形态：旧逻辑在这里一律 403 `workspace-unknown`，
    // 会把**所有**这类 live 根会话滤成空列表（真机 /roots 200 却 roots=[] 的直接原因之一）。
    // 因此：不传 workspaceId（owner 在本宿主选自己的会话）时，cwd 缺失只影响"能否标注工作区"，
    // 不构成拒绝；一旦客户端指定了 workspaceId，仍必须逐字校验 cwd（不可验证 → 拒绝）。
    const sessionCwd = normalizeWorkspacePath(cwdOf(session));
    if (sessionCwd === null && workspaceId !== null) {
      return { ok: false, status: 403, code: "office/root-not-authorized", message: "该会话没有可验证的工作区", reason: "workspace-unknown" };
    }
    if (workspaceId !== null) {
      if (typeof options.resolveWorkspace !== "function") {
        return { ok: false, status: 503, code: "office/auth-unavailable", message: "办公室授权服务不可用：宿主未提供工作区注册表（workspaceRegistry.get）", reason: "workspace-registry-unavailable" };
      }
      const workspacePath = resolveWorkspacePath(workspaceId);
      if (workspacePath === null) {
        return { ok: false, status: 403, code: "office/root-not-authorized", message: "请求的工作区不存在", reason: "workspace-unknown" };
      }
      if (sessionCwd !== workspacePath) {
        return { ok: false, status: 403, code: "office/root-not-authorized", message: "该会话不属于所选工作区", reason: "workspace-mismatch" };
      }
    }
    return { ok: true, rootSessionId: sessionId };
  }

  /** path(规范化) → registry 标签；用于让用户在 roots 列表里区分同名会话（不公开路径）。 */
  async function workspaceIndex(): Promise<Map<string, OfficeWorkspaceLabel>> {
    const index = new Map<string, OfficeWorkspaceLabel>();
    if (typeof options.listWorkspaces !== "function") return index;
    let records: WorkspaceRecordLike[];
    try {
      records = Array.from((await options.listWorkspaces()) ?? []);
    } catch {
      return index;
    }
    for (const record of records) {
      if (record === null || typeof record !== "object" || typeof record.id !== "string" || record.id.trim() === "") continue;
      const path = normalizeWorkspacePath(record.path);
      if (path === null) continue;
      const label: OfficeWorkspaceLabel = { id: record.id.trim() };
      const title = clip(record.title, 60);
      if (title !== "") label.title = title;
      index.set(path, label);
    }
    return index;
  }

  async function authorize(
    ctx: OfficeRequestContext,
    rootSessionId: string | null,
    workspaceId?: string | null,
  ): Promise<OfficeDecision> {
    const peerDenial = checkPeer(ctx);
    if (peerDenial !== null) return peerDenial;
    const root = normalizeRoot(rootSessionId);
    if (root === null) {
      return { ok: false, status: 400, code: "office/root-required", message: "缺少受信任的根会话", reason: "root-required" };
    }
    return checkRoot(root, textOf(workspaceId));
  }

  let lastStats: OfficeRootsStats | null = null;

  async function listRoots(ctx: OfficeRequestContext, workspaceId?: string | null): Promise<OfficeRootInfo[]> {
    lastStats = null;
    if (checkPeer(ctx) !== null) return [];
    if (!status().available) return [];
    const only = workspaceId === undefined ? null : textOf(workspaceId);
    let sessions: unknown[];
    try {
      sessions = Array.from((await options.listSessions?.()) ?? []);
    } catch {
      // 候选来源读取失败是**服务端暂不可用**，不是"没有会话"：退化成 [] 会让 handler 回
      // 200 + roots:[]，把故障伪装成真实空列表。只抛稳定业务码（不透出异常原文）。
      throw Object.assign(new Error("会话列表暂不可用"), { code: "office/roots-unavailable" });
    }
    // workspaceId 不可解析时不会有任何 root 通过 checkRoot（未知工作区一律拒绝）。
    const labels = await workspaceIndex();
    const currentRoot = (() => {
      try {
        return normalizeRoot(options.currentRootSessionId?.() ?? null);
      } catch {
        return null;
      }
    })();
    const out: OfficeRootInfo[] = [];
    const seen = new Set<string>();
    const reasons: Record<OfficeRootsRejectReason, number> = {
      "missing-id": 0,
      "duplicate-id": 0,
      "unknown-session": 0,
      "subagent-session": 0,
      "workspace-unknown": 0,
      "workspace-mismatch": 0,
    };
    // rawLive 用原始记录数：缺 id / 重复 id 的样本也算在内，才能和 rejected + output 相加对照。
    const rawLive = sessions.length;
    let validCandidates = 0;
    let rejected = 0;
    for (const session of sessions) {
      const header = headerOf(session);
      const id = normalizeRoot(header?.["id"]) ?? normalizeRoot((session as Record<string, unknown> | null)?.["id"]);
      if (id === null) {
        reasons["missing-id"] += 1;
        rejected += 1;
        continue;
      }
      validCandidates += 1;
      if (seen.has(id)) {
        reasons["duplicate-id"] += 1;
        rejected += 1;
        continue;
      }
      const decision = checkRoot(id, only);
      if (decision.ok !== true) {
        rejected += 1;
        const reason = decision.reason;
        if (reason === "unknown-session" || reason === "subagent-session"
          || reason === "workspace-unknown" || reason === "workspace-mismatch") {
          reasons[reason] += 1;
        }
        continue;
      }
      seen.add(id);
      const info: OfficeRootInfo = { sessionId: id };
      const title = clip(header?.["title"], 80);
      if (title !== "") info.title = title;
      const createdAt = header?.["createdAt"];
      if (typeof createdAt === "number" && Number.isFinite(createdAt)) info.updatedAt = createdAt;
      if (currentRoot !== null && currentRoot === id) info.current = true;
      const label = labels.get(normalizeWorkspacePath(cwdOf(session)) ?? "");
      if (label !== undefined) info.workspace = label;
      out.push(info);
    }
    out.sort((a, b) => Number(b.current === true) - Number(a.current === true)
      || (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
      || a.sessionId.localeCompare(b.sessionId));
    lastStats = { rawLive, validCandidates, rejected, output: out.length, reasons };
    return out;
  }

  return { status, authorize, listRoots, stats: () => lastStats };
}

/** 不可达授权器：所有请求 fail-closed（用于宿主服务缺失的真实降级）。 */
export function createUnavailableAuthorizer(reason: string): OfficeRootAuthorizer {
  const denial: OfficeDenial = {
    ok: false,
    status: 503,
    code: "office/auth-unavailable",
    message: "办公室授权服务不可用：" + reason,
    reason: "auth-unavailable",
  };
  return {
    status: () => ({ available: false, reason }),
    authorize: async () => denial,
    listRoots: async () => [],
  };
}

function toDenial(error: unknown, fallbackCode: string): OfficeDenial {
  const raw = error as { code?: unknown; message?: unknown; denial?: unknown } | null;
  // 授权拒绝的完整信息（含 reason）原样透出，客户端才能区分"会话不存在/子会话/工作区不符"。
  const carried = raw?.denial;
  if (carried !== null && typeof carried === "object"
    && (carried as OfficeDenial).ok === false
    && typeof (carried as OfficeDenial).status === "number") {
    return carried as OfficeDenial;
  }
  const code = typeof raw?.code === "string" && raw.code !== "" ? raw.code : fallbackCode;
  const message = typeof raw?.message === "string" && raw.message !== "" ? raw.message : String(error);
  const status: OfficeDenialStatus = code === "office/root-required"
    ? 400
    : code === "office/root-not-authorized"
      ? 403
      : code === "office/auth-unavailable" || code === "office/roots-unavailable"
        || code === "office/global-unavailable"
        ? 503
        : 500;
  return { ok: false, status, code, message };
}

/**
 * 安装办公室只读桥。
 *
 * 用法（由 `src/index.ts` 接一次）：
 * ```ts
 * const bridge = applyOfficeRemote(ctx, { loadSnapshot, authorizer });
 * ```
 * 认证来自宿主 `/api` admission（`connection.fetch.register`），本文件不再自建任何认证路径。
 */
export function applyOfficeRemote(ctx: any, options: OfficeRemoteOptions): OfficeRemoteBridge {
  const routeBase = options.routeBase ?? OFFICE_ROUTE_BASE;
  const rootsPath = routeBase + "/roots";
  const snapshotPath = routeBase + "/snapshot";
  const globalSnapshotPath = routeBase + "/global-snapshot";
  const sessionContextPath = routeBase + "/session-context";
  const disposers: Array<() => void | Promise<void>> = [];
  const authorizer = options.authorizer ?? null;
  const report = options.report ?? null;
  const loadGlobalSnapshot = typeof options.loadGlobalSnapshot === "function"
    ? options.loadGlobalSnapshot
    : null;
  /** 可选绑定解析：缺省时 `/session-context` 不注册（fail-closed，不伪造 global 兜底）。 */
  const resolveContext = typeof options.resolveSessionContext === "function"
    ? options.resolveSessionContext
    : null;
  /** 这一代期望注册的 exact 路由数：roots + snapshot 两条必选，global / session-context 各自可选。 */
  const expectedRoutes = 2 + (loadGlobalSnapshot === null ? 0 : 1) + (resolveContext === null ? 0 : 1);
  let disposed = false;
  /** 已成功注册的 exact 路由数（与 disposer 是否可收集无关）。 */
  let registeredRoutes = 0;
  /** 最近一次响应的稳定业务码（给诊断日志用；不参与任何响应构造）。 */
  let lastCode: string | null = null;

  // 服务发现点唯一：调用方（office-runtime 的 connection 子作用域）显式传入。
  // 只有旧调用方没传时才在安装时读一次。注意 `reflect.get(name, false)` 的语义是
  // 「允许返回提供者尚未 ACTIVE 的实现」，**不等待、也不会在服务后到时重跑**；
  // 生命周期就绪由 `ctx.inject(['connection'], …)` 负责，不是这里的反射读取。
  const reflect = typeof ctx?.reflect?.get === "function" ? ctx.reflect : null;
  const connection: ConnectionLike | null = options.connection !== undefined
    ? options.connection
    : (reflect ? reflect.get("connection", false) ?? null : null);

  async function snapshot(
    context: OfficeRequestContext,
    rootSessionId: string | null,
    workspaceId?: string | null,
  ): Promise<OfficeSnapshot> {
    if (authorizer === null) {
      throw Object.assign(new Error("办公室授权器未装配"), { code: "office/auth-unavailable" });
    }
    const decision = await authorizer.authorize(context, rootSessionId, workspaceId);
    if (decision.ok !== true) {
      throw Object.assign(new Error(decision.message), { code: decision.code, denial: decision });
    }
    const root = decision.rootSessionId;
    const value = await options.loadSnapshot(root, context.request.signal);
    const scopeRoot = value && value.scope ? normalizeRoot(value.scope.rootSessionId) : null;
    if (scopeRoot !== root) {
      throw Object.assign(new Error("快照的会话范围与请求不一致"), { code: "office/scope-mismatch" });
    }
    return value;
  }

  async function listRoots(context: OfficeRequestContext, workspaceId?: string | null): Promise<OfficeRootInfo[]> {
    if (authorizer === null) return [];
    return authorizer.listRoots(context, workspaceId);
  }

  /**
   * 全局快照：先取**请求级授权白名单**，再让 store 只在该白名单内聚合。
   *
   * 三条硬约束（缺一不可，任何一条失败都 fail-closed）：
   * 1. 白名单只能来自 `authorizer.listRoots(context)`——owner 门禁、根会话分类、工作区校验
   *    都在授权层完成；客户端传来的 `rootSessionId` / `workspaceId` 一概不参与；
   * 2. 授权服务不可用（`status().available === false`）→ 503，绝不 200 + 空数组假装 ready；
   * 3. 返回值的 scope 必须是 `global/null`，且每条 run 的 `rootSessionId` 都落在白名单内
   *    （store 写错或越权时宁可报错，也不把别人的会话送出去）。
   */
  async function globalSnapshot(context: OfficeRequestContext): Promise<OfficeGlobalSnapshot> {
    if (authorizer === null) {
      throw Object.assign(new Error("办公室授权器未装配"), { code: "office/auth-unavailable" });
    }
    if (loadGlobalSnapshot === null) {
      throw Object.assign(new Error("办公室全局快照来源未装配"), { code: "office/global-unavailable" });
    }
    const state = authorizer.status();
    if (!state.available) {
      throw Object.assign(new Error("办公室授权服务不可用：" + state.reason), { code: "office/auth-unavailable" });
    }
    let authorized: OfficeRootInfo[];
    try {
      authorized = await authorizer.listRoots(context);
    } catch (error) {
      // 会话枚举故障是**服务端暂不可用**，不是"你没有会话"：统一映射 503 受控信封，
      // 不透出异常正文（可能带路径/凭据），也不退化成 ready 空列表。
      const carried = (error as { code?: unknown } | null)?.code;
      const code = carried === "office/roots-unavailable" ? "office/roots-unavailable" : "office/auth-unavailable";
      throw Object.assign(
        new Error(code === "office/roots-unavailable" ? "会话列表暂不可用" : "办公室授权服务不可用"),
        { code },
      );
    }
    // 白名单归一：只保留有 id 的授权根（去重保序），标题只认官方 header 的 title。
    const ids: string[] = [];
    const allowed = new Set<string>();
    const titles = new Map<string, string>();
    for (const root of Array.isArray(authorized) ? authorized : []) {
      const id = normalizeRoot(root?.sessionId);
      if (id === null) continue;
      if (!allowed.has(id)) {
        allowed.add(id);
        ids.push(id);
      }
      const title = clip(root?.title, 80);
      if (title !== "" && !titles.has(id)) titles.set(id, title);
    }
    const value = await loadGlobalSnapshot(ids, context.request?.signal);
    const scope = value && typeof value === "object" ? (value as OfficeGlobalSnapshot).scope : null;
    if (value === null || typeof value !== "object" || value.version !== 1
      || scope === null || typeof scope !== "object"
      || scope.mode !== "global" || scope.rootSessionId !== null) {
      throw Object.assign(new Error("全局快照的范围与请求不一致"), { code: "office/scope-mismatch" });
    }
    if (!Array.isArray(value.runs)) {
      throw Object.assign(new Error("全局快照缺少运行记录列表"), { code: "office/scope-mismatch" });
    }
    for (const run of value.runs) {
      if (run === null || typeof run !== "object" || !allowed.has(run.rootSessionId)) {
        throw Object.assign(new Error("全局快照包含未授权的根会话"), { code: "office/scope-mismatch" });
      }
    }
    const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)
      ? value.updatedAt
      : Date.now();
    return {
      version: 1,
      updatedAt,
      scope: { mode: "global", rootSessionId: null },
      // roots 由**同一次授权**的输出盖章：只有 id/title，不采信 store 自拼的标签。
      roots: ids.map((sessionId) => {
        const title = titles.get(sessionId);
        return title === undefined ? { sessionId } : { sessionId, title };
      }),
      runs: value.runs,
    };
  }

  /**
   * 会话 → 已授权根绑定：**先 owner 复核，再解析，再复核候选根**。
   *
   * 1. 授权器必须可用（否则 503），owner 门禁由 `authorizer.authorize` 执行；
   * 2. 解析只认官方 `sessions.get` 父链，结果必须回显同一个 `sessionId`；
   * 3. 候选根必须再经 `authorizer.authorize`（owner + 根会话分类 + 可选 workspace 校验）——
   *    跨 owner / 仍是子会话 → 403，**绝不** fallback 到 global 白名单。
   */
  async function sessionContext(context: OfficeRequestContext, requestedSessionId: string): Promise<OfficeSessionContext> {
    if (authorizer === null) {
      throw Object.assign(new Error("办公室授权器未装配"), { code: "office/auth-unavailable" });
    }
    const state = authorizer.status();
    if (!state.available) {
      throw Object.assign(new Error("办公室授权服务不可用：" + state.reason), { code: "office/auth-unavailable" });
    }
    if (resolveContext === null) {
      const denial = contextDenial("office/auth-unavailable", "会话上下文解析未装配", "auth-unavailable", 503);
      throw Object.assign(new Error(denial.message), { code: denial.code, denial });
    }
    const resolved = await resolveContext(requestedSessionId);
    if (resolved === null || typeof resolved !== "object" || (resolved as OfficeSessionContextResolution).ok !== true) {
      const denial = (resolved as OfficeSessionContextDenial | null);
      const safe = contextDenial(
        typeof denial?.code === "string" && denial.code !== "" ? denial.code : "office/root-not-authorized",
        typeof denial?.message === "string" && denial.message !== "" ? denial.message : "无法绑定该会话的授权根",
        typeof denial?.reason === "string" && denial.reason !== "" ? denial.reason : "root-unknown",
        denial?.status === 503 ? 503 : 403,
      );
      throw Object.assign(new Error(safe.message), { code: safe.code, denial: safe });
    }
    const value = (resolved as { ok: true; value: OfficeSessionContext }).value;
    if (normalizeRoot(value?.sessionId) !== requestedSessionId) {
      throw Object.assign(new Error("会话绑定的响应与请求不一致"), { code: "office/scope-mismatch" });
    }
    const candidate = normalizeRoot(value?.rootSessionId);
    if (candidate === null) {
      throw Object.assign(new Error("会话绑定缺少授权根"), { code: "office/scope-mismatch" });
    }
    const decision = await authorizer.authorize(context, candidate);
    if (decision.ok !== true) {
      throw Object.assign(new Error(decision.message), { code: decision.code, denial: decision });
    }
    const authorized = normalizeRoot(decision.rootSessionId) ?? candidate;
    const title = clip(value?.title, 80);
    const out: OfficeSessionContext = { sessionId: requestedSessionId, rootSessionId: authorized };
    if (title !== "") out.title = title;
    return out;
  }

  /** 统一出口：顺带记下稳定业务码（供持久日志定位失败原因）。 */
  function respond(status: number, body: unknown): Response {
    const carried = (body as { error?: { code?: unknown } } | null | undefined)?.error?.code;
    lastCode = typeof carried === "string" ? carried : null;
    return jsonResponse(status, body);
  }

  function respondDenial(denial: OfficeDenial, body: unknown = null): Response {
    lastCode = denial.code;
    return denialResponse(denial, body);
  }

  async function handle(request: Request, kind: OfficeRemoteReportPath, transportOwner: boolean): Promise<Response> {
    // 真实 route.fetch 只拿到 request：peer 不随路由传入，owner 由宿主 transportOwner 表达。
    lastCode = null;
    const response = await handleInner(request, undefined, kind, transportOwner);
    // HTTP 状态与业务码都要落诊断日志（不再只压成"不可用"）。
    report?.({ path: kind, stage: "http", status: response.status, errorCode: lastCode });
    // HEAD 与 GET 同语义但不带 body（宿主 webServer 只限制 GET/HEAD，body 由 Fetch 语义决定）。
    if (request.method === "HEAD") return new Response(null, { status: response.status, headers: response.headers });
    return response;
  }

  async function handleInner(request: Request, peer: unknown, kind: OfficeRemoteReportPath, transportOwner: boolean): Promise<Response> {
    // 真实宿主按 route.methods 过滤：POST 不会进入本 handler（共享 handler 回 404），
    // 下面的 405 分支只在进程内直调（snapshot/listRoots 语义）时可达。
    if (request.method !== "GET" && request.method !== "HEAD") {
      return respond(405, { ok: false, error: { code: "office/method-not-allowed", message: "只支持 GET/HEAD" } });
    }
    const context: OfficeRequestContext = { request, peer, transportOwner };
    if (authorizer === null) {
      return respondDenial({
        ok: false,
        status: 503,
        code: "office/auth-unavailable",
        message: "办公室授权器未装配",
        reason: "auth-missing",
      });
    }
    try {
      const search = new URL(request.url).searchParams;
      // workspaceId 可选：客户端携带时由 registry 校验；不携带时按 owner 可访问的合法根会话授权。
      const workspaceId = textOf(search.get("workspaceId"));
      if (kind === "snapshot") {
        const root = normalizeRoot(search.get("rootSessionId"));
        const value = await snapshot(context, root, workspaceId);
        return respond(200, { ok: true, value });
      }
      if (kind === "session-context") {
        // 只吃一个固定 sessionId（sidebar slot 注入），不吃 workspace/root 覆盖参数。
        const requestedSession = normalizeRoot(search.get("sessionId"));
        if (requestedSession === null) {
          return respondDenial({
            ok: false,
            status: 400,
            code: "office/session-required",
            message: "缺少 sessionId",
            reason: "session-required",
          });
        }
        const value = await sessionContext(context, requestedSession);
        return respond(200, { ok: true, value });
      }
      if (kind === "global-snapshot") {
        // 全局端点**不吃任何客户端参数**：`rootSessionId` / `workspaceId` 一律忽略，
        // 白名单只由授权层产出（未知 root 不能靠 query 生效）。
        const value = await globalSnapshot(context);
        return respond(200, { ok: true, value });
      }
      const state = authorizer.status();
      // 授权来源缺失是**服务端故障**，不是"你没有会话"：必须 503，让客户端走
      // auth-unavailable 分支显示原因并可重试，绝不能 200 + roots:[] 假装 ready 空列表。
      if (!state.available) {
        return respondDenial({
          ok: false,
          status: 503,
          code: "office/auth-unavailable",
          message: "办公室授权服务不可用：" + state.reason,
          reason: "auth-unavailable",
        });
      }
      const roots = await listRoots(context, workspaceId);
      return respond(200, {
        ok: true,
        value: { roots, auth: { status: "ok", reason: "" } },
      });
    } catch (error) {
      const fallback = kind === "snapshot"
        ? "office/snapshot-failed"
        : kind === "global-snapshot"
          ? "office/global-snapshot-failed"
          : kind === "session-context" ? "office/session-context-failed" : "office/roots-failed";
      const denial = toDenial(error, fallback);
      return respondDenial(denial);
    }
  }

  // ── 注册：只走宿主 `/api` 的 exact Fetch 路由（认证 + owner 门禁由宿主执行） ──
  let unavailableReason = "";
  if (disposed) {
    unavailableReason = "bridge disposed before registration";
  } else if (authorizer === null) {
    unavailableReason = "authorizer is not configured (fail-closed: no route registered)";
    report?.({ path: "roots", stage: "register-failed", status: null, errorCode: "office/no-authorizer" });
    report?.({ path: "snapshot", stage: "register-failed", status: null, errorCode: "office/no-authorizer" });
    report?.({ path: "global-snapshot", stage: "register-failed", status: null, errorCode: "office/no-authorizer" });
  } else if (connection === null || typeof connection.fetch?.register !== "function") {
    unavailableReason = "connection.fetch service is unavailable (no caller-provided connection and no connection service); office routes stay unregistered instead of exposing an unauthenticated endpoint";
    report?.({ path: "roots", stage: "register-failed", status: null, errorCode: "office/no-connection" });
    report?.({ path: "snapshot", stage: "register-failed", status: null, errorCode: "office/no-connection" });
    report?.({ path: "global-snapshot", stage: "register-failed", status: null, errorCode: "office/no-connection" });
  } else {
    const register = connection.fetch.register.bind(connection.fetch);
    const keepDisposer = (off: unknown): void => {
      // 真实 register 返回 `owner.effect` 的 disposer；兼容同步 void（旧桩）。
      if (typeof off === "function") disposers.push(off as () => void | Promise<void>);
    };
    try {
      keepDisposer(register({
        path: rootsPath,
        methods: ["GET", "HEAD"],
        requestBody: "buffered",
        fetch: (request) => handle(request, "roots", true),
      }));
      registeredRoutes += 1;
      report?.({ path: "roots", stage: "register", status: null, errorCode: null });
      keepDisposer(register({
        path: snapshotPath,
        methods: ["GET", "HEAD"],
        requestBody: "buffered",
        fetch: (request) => handle(request, "snapshot", true),
      }));
      registeredRoutes += 1;
      report?.({ path: "snapshot", stage: "register", status: null, errorCode: null });
      if (loadGlobalSnapshot === null) {
        // 没给全局来源：**不注册**该端点（fail-closed），并留一条稳定码说明为什么缺它，
        // 绝不让客户端看到"注册成功但永远 500"的半成品。
        report?.({ path: "global-snapshot", stage: "register-failed", status: null, errorCode: "office/global-source-missing" });
      } else {
        keepDisposer(register({
          path: globalSnapshotPath,
          // 与旧 roots / snapshot 同风格：只声明 GET/HEAD（宿主按 methods 过滤 POST → 404）。
          methods: ["GET", "HEAD"],
          requestBody: "buffered",
          fetch: (request) => handle(request, "global-snapshot", true),
        }));
        registeredRoutes += 1;
        report?.({ path: "global-snapshot", stage: "register", status: null, errorCode: null });
      }
      if (resolveContext === null) {
        report?.({ path: "session-context", stage: "register-failed", status: null, errorCode: "office/session-context-source-missing" });
      } else {
        keepDisposer(register({
          path: sessionContextPath,
          methods: ["GET", "HEAD"],
          requestBody: "buffered",
          fetch: (request) => handle(request, "session-context", true),
        }));
        registeredRoutes += 1;
        report?.({ path: "session-context", stage: "register", status: null, errorCode: null });
      }
    } catch (error) {
      // 组内回滚：只回收本桥注册的这三条，绝不触碰素材 / client-log / 其它 bridge 的路由。
      runDisposers(disposers.splice(0));
      registeredRoutes = 0;
      unavailableReason = "connection.fetch.register failed: " + String((error as Error)?.message ?? error);
      report?.({ path: "roots", stage: "register-failed", status: null, errorCode: "office/route-register-failed" });
      report?.({ path: "snapshot", stage: "register-failed", status: null, errorCode: "office/route-register-failed" });
      if (loadGlobalSnapshot !== null) {
        report?.({ path: "global-snapshot", stage: "register-failed", status: null, errorCode: "office/route-register-failed" });
      }
    }
    if (registeredRoutes === expectedRoutes && typeof ctx?.effect === "function") {
      try {
        ctx.effect(() => () => bridge.dispose(), "cohub: office bridge");
      } catch { /* effect 不可用不影响注册结果 */ }
    }
  }

  const bridge: OfficeRemoteBridge = {
    get paths(): readonly string[] {
      if (unavailableReason !== "") return [];
      const base = [rootsPath, snapshotPath];
      if (loadGlobalSnapshot !== null) base.push(globalSnapshotPath);
      if (resolveContext !== null) base.push(sessionContextPath);
      return registeredRoutes === expectedRoutes ? base : [];
    },
    get registered() {
      return this.paths.length > 0;
    },
    get unavailableReason() {
      return unavailableReason;
    },
    snapshot,
    globalSnapshot,
    sessionContext,
    listRoots,
    authorizer,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      runDisposers(disposers.splice(0));
      registeredRoutes = 0;
    },
  };
  return bridge;
}

/**
 * 给客户端 `apply(ctx, integrations)` 的标准集成包。
 *
 * 端点不可达时（旧宿主 / 未装 connection），客户端会停在 `unavailable`，不伪造数据。
 */
export function officeIntegrations(routeBase: string = OFFICE_ROUTE_BASE): {
  base: string;
  rootsPath: string;
  snapshotPath: string;
  globalSnapshotPath: string;
  sessionContextPath: string;
} {
  return {
    base: routeBase,
    rootsPath: routeBase + "/roots",
    snapshotPath: routeBase + "/snapshot",
    globalSnapshotPath: routeBase + "/global-snapshot",
    sessionContextPath: routeBase + "/session-context",
  };
}
