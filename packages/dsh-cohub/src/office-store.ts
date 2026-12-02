/**
 * 办公室运行状态（OfficeSnapshot V1）的轻量内存 store。
 *
 * 职责单一：把 delegate / delegate_batch 生命周期里真实的「开始 / 绑定子会话 / 终态」
 * 聚合成一份按根会话隔离的只读快照，供客户端办公室界面轮询。
 *
 * 约束（来自 OfficeSnapshot 契约与任务书）：
 * - 不收集 prompt / output，`task` 只放调用方给的短标题（调用方负责截断）。
 * - 同一角色的并发运行必须是不同记录：id 由单调序号 + 时间戳生成，绝不按角色做 key。
 * - `starting` / `running` 永不因保留期或上限被淘汰；只有终态记录参与淘汰。
 * - 快照只返回请求的根会话（null = 没有可观测会话，返回空 runs，不泄漏别的会话）。
 * - 全局聚合（`snapshotAll`）只搬运**授权白名单内**的记录：null / 空白名单聚合 0 条，
 *   绝不把"没有参数"解释成"全部会话"。
 * - dispose 后 store 拒绝新写入，且快照为空，内存不残留。
 * - `model` 只承载本包能证实的模型身份（provider / id + 来源），经白名单收敛后
 *   才落库；prompt / 凭据 / 整份配置永远不会经由这个字段进入客户端。
 */

export type OfficeRunStatus =
  | "starting"
  | "running"
  | "completed"
  | "failed"
  | "timeout"
  | "aborted";

export type OfficeTerminalStatus = "completed" | "failed" | "timeout" | "aborted";

/**
 * 模型身份来源（run.model.source 的共享枚举，UI 侧复用同一形状）：
 * - `activation`：本次派发的 startActivation spec.agentOptions 里真实生效的模型；
 * - `inherited-unresolved`：本次没有给出可用模型 id，模型继承父会话且具体 id 未解析；
 * - `configuration`：**仅 UI 侧**表示「配置里写的是这个模型」——不得进入 run.model。
 */
export type OfficeModelSource = "activation" | "inherited-unresolved" | "configuration";

/**
 * `run.model` 的唯一形状（严格白名单，五个字段封顶）。
 *
 * `inference` 恒为 `"unknown"`：插件只能证实「交给 startActivation 的是什么」，
 * 宿主最终是否再降级 / 别名转接到别的模型，本包无从证实，绝不写成实证。
 * `fallback: "catalog"` 只有在确实发生了「目录首选模型回退」时才标，绝不无依据猜测。
 */
export interface OfficeRunModel {
  provider?: string;
  id?: string;
  source: OfficeModelSource;
  fallback?: "catalog";
  inference: "unknown";
}

/** 只有这两种来源允许进 run.model（configuration 属于 UI 配置态，不进运行态）。 */
const RUN_MODEL_SOURCES = new Set<string>(["activation", "inherited-unresolved"]);

const MODEL_FIELD_MAX = 120;

/**
 * 单个模型身份字段的可接受形态：单行、非空、无 URL / endpoint 痕迹。
 * 不合格时该字段整体省略（绝不把可疑字符串塞进快照）。
 */
export function cleanModelToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text === "" || text.length > MODEL_FIELD_MAX) return undefined;
  if (/[\r\n\t]/.test(text)) return undefined;
  if (text.includes("://") || text.includes("=")) return undefined;
  return text;
}

/**
 * `run.model` 的只读白名单校验：只保留 provider / id / source / fallback / inference。
 *
 * - `source` 非 activation / inherited-unresolved → 整条丢弃（configuration 不得混进 run）；
 * - `fallback` 仅当 source=activation 且确有 id 时才接受 `"catalog"`；
 * - `inference` 无论输入什么都归一成 `"unknown"`；
 * - 其余键（prompt / 凭据 / 完整配置 / endpoint）一律丢弃。
 */
export function sanitizeRunModel(input: unknown): OfficeRunModel | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const raw = input as Record<string, unknown>;
  if (typeof raw.source !== "string" || !RUN_MODEL_SOURCES.has(raw.source)) return undefined;
  const source = raw.source as OfficeRunModel["source"];
  const model: OfficeRunModel = { source, inference: "unknown" };
  const provider = cleanModelToken(raw.provider);
  const id = cleanModelToken(raw.id);
  if (provider !== undefined) model.provider = provider;
  if (id !== undefined) model.id = id;
  if (source === "activation" && id !== undefined && raw.fallback === "catalog") {
    model.fallback = "catalog";
  }
  return model;
}

export interface OfficeRun {
  id: string;
  rootSessionId: string;
  teamId?: string;
  /** co-* 角色 id（delegate 的 skill 名 / batch 的 skillName）。 */
  role: string;
  /** 已有任务短标题或 skill 概述；不承载完整 prompt。 */
  task: string;
  status: OfficeRunStatus;
  startedAt: number;
  endedAt?: number;
  childSessionId?: string;
  error?: string;
  /** 本次派发的模型身份（只读元数据；缺省 = 旧记录 / 未观测到，UI 按 neutral 处理）。 */
  model?: OfficeRunModel;
}

export interface OfficeSnapshot {
  version: 1;
  updatedAt: number;
  scope: { rootSessionId: string | null };
  runs: OfficeRun[];
}

/**
 * 全局快照里的一条根会话：**只有官方 session header 的 id/title**。
 *
 * store 自己不持有标题（标题在宿主会话 header 里），因此 store 只回 `sessionId`；
 * 标题由 bridge 用**同一次授权**（`authorizer.listRoots`）的输出盖章补齐，
 * 绝不接受客户端传来的 root 名、路径或工作区。
 */
export interface OfficeGlobalRoot {
  sessionId: string;
  title?: string;
}

/**
 * 全局办公室快照（`GET /api/cohub/office/global-snapshot` 的 `value`，与客户端共享契约）。
 *
 * - `scope.mode` 恒为 `global`、`rootSessionId` 恒为 `null`（没有"当前会话"的语义）；
 * - `roots` 只有授权根会话的 id/title（不含路径 / 工作区 / 私密元数据）；
 * - `runs` 每条保留**真实** `rootSessionId`（终态、teamId / role / model 原样），
 *   不使用 `__global__` 之类的假 id，也不把子树代理会话当成根。
 */
export interface OfficeGlobalSnapshot {
  version: 1;
  updatedAt: number;
  scope: { mode: "global"; rootSessionId: null };
  roots: OfficeGlobalRoot[];
  runs: OfficeRun[];
}

export interface OfficeStoreOptions {
  /** 记录总数上限；超出时只淘汰最旧的终态记录。 */
  maxRuns?: number;
  /** 终态记录的保留期；超期只在终态记录上生效。 */
  historyRetentionMs?: number;
  /** 测试注入时钟。 */
  now?: () => number;
}

export interface OfficeRunStartInput {
  rootSessionId: string;
  teamId?: string;
  role: string;
  task: string;
  /** 调用方已有的 attempt 标识（便于把同一 attempt 的 start/bind/finish 对齐）。 */
  attemptKey?: string;
  startedAt?: number;
  /** 本次派发的模型身份；非法形状会被白名单丢弃（不影响记录本身）。 */
  model?: OfficeRunModel;
}

const DEFAULT_MAX_RUNS = 200;
const DEFAULT_HISTORY_RETENTION_MS = 5 * 60 * 1000;
const TASK_MAX_CHARS = 120;

function clip(value: unknown, max: number): string {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length > max ? text.slice(0, max) + "…" : text;
}

export class OfficeStore {
  private readonly runs = new Map<string, OfficeRun>();
  /** attemptKey → run.id：同一 attempt 的 bind / finish 才能定位到同一条记录。 */
  private readonly byAttempt = new Map<string, string>();
  private readonly maxRuns: number;
  private readonly historyRetentionMs: number;
  private readonly now: () => number;
  private seq = 0;
  private disposed = false;

  constructor(options: OfficeStoreOptions = {}) {
    this.maxRuns = Number.isInteger(options.maxRuns) && (options.maxRuns as number) > 0
      ? (options.maxRuns as number)
      : DEFAULT_MAX_RUNS;
    this.historyRetentionMs = typeof options.historyRetentionMs === "number"
      && Number.isFinite(options.historyRetentionMs) && options.historyRetentionMs >= 0
      ? options.historyRetentionMs
      : DEFAULT_HISTORY_RETENTION_MS;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
  }

  /** 记录一次派发的开始；返回 run id（同一角色并发各自独立）。 */
  start(input: OfficeRunStartInput): string {
    if (this.disposed) return "";
    const rootSessionId = clip(input.rootSessionId, 200);
    if (rootSessionId === "") return "";
    this.seq += 1;
    const startedAt = typeof input.startedAt === "number" && Number.isFinite(input.startedAt)
      ? input.startedAt
      : this.now();
    const id = "run-" + startedAt.toString(36) + "-" + this.seq.toString(36);
    // 模型元数据先过白名单：非法形状 = 该字段缺省，绝不因它拒收整条记录。
    const model = sanitizeRunModel(input.model);
    const run: OfficeRun = {
      id,
      rootSessionId,
      role: clip(input.role, 80) || "co-unknown",
      task: clip(input.task, TASK_MAX_CHARS),
      status: "starting",
      startedAt,
      ...(input.teamId === undefined || clip(input.teamId, 200) === ""
        ? {}
        : { teamId: clip(input.teamId, 200) }),
      ...(model === undefined ? {} : { model }),
    };
    this.runs.set(id, run);
    if (input.attemptKey !== undefined && input.attemptKey !== "") {
      this.byAttempt.set(input.attemptKey, id);
    }
    this.prune();
    return id;
  }

  /** 绑定真实子会话 id，同时把 starting 推进到 running（只在拿到 id 后调用）。 */
  bind(runId: string, childSessionId: unknown): void {
    if (this.disposed) return;
    const run = this.runs.get(runId);
    const child = clip(childSessionId, 200);
    if (!run || child === "") return;
    run.childSessionId = child;
    if (run.status === "starting") run.status = "running";
  }

  /** 终态；幂等（重复调用保持首次终态，避免乱序覆盖）。 */
  finish(runId: string, status: OfficeTerminalStatus, error?: unknown): void {
    if (this.disposed) return;
    const run = this.runs.get(runId);
    if (!run || run.status === "completed" || run.status === "failed"
      || run.status === "timeout" || run.status === "aborted") return;
    run.status = status;
    run.endedAt = this.now();
    const message = clip(typeof error === "string" ? error : (error as any)?.message, 240);
    if (message !== "") run.error = message;
    this.prune();
  }

  /** 由 attemptKey 解析 run id（batch / delegate 的钩子可能只持有 attempt 标识）。 */
  runIdFor(attemptKey: string): string | undefined {
    return this.byAttempt.get(attemptKey);
  }

  /** 只读快照：严格按根会话隔离；rootSessionId=null 返回空 runs。 */
  snapshot(rootSessionId: string | null): OfficeSnapshot {
    const scopeRoot = typeof rootSessionId === "string" && rootSessionId.trim() !== ""
      ? rootSessionId
      : null;
    const runs: OfficeRun[] = [];
    // 纯轮询（不再有新派发）时也要兑现保留期：快照前清理一次终态，而不是只等后续写入触发。
    if (!this.disposed) this.prune();
    if (!this.disposed && scopeRoot !== null) {
      for (const run of this.runs.values()) {
        if (run.rootSessionId !== scopeRoot) continue;
        // model 必须深拷贝：轮询方修改自己拿到的对象不得污染 store 内的记录。
        runs.push(run.model === undefined
          ? { ...run }
          : { ...run, model: { ...run.model } });
      }
    }
    runs.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
    return { version: 1, updatedAt: this.now(), scope: { rootSessionId: scopeRoot }, runs };
  }

  /**
   * 全局聚合快照：**只**在调用方给出的授权根白名单内聚合，绝不把 `null` 当"全部"。
   *
   * 契约（与客户端 `global-snapshot` 固定一致）：
   * - 白名单的**唯一**来源是宿主真实授权链（`authorizer.listRoots(ctx)` 的输出）；
   *   `null` / 非数组 / 空数组一律聚合 0 条——不给"省略参数 = 看所有人的办公室"留后门，
   *   owner 与子会话过滤仍由授权层负责，store 只做白名单内的搬运；
   * - 白名单之外的记录（未授权 root、子树代理会话、客户端自称的 root）即使库里存在也**读不到**；
   * - `runs` 每条保留真实 `rootSessionId`，`model` 深拷贝（轮询方改自己拿到的对象不污染 store）；
   * - 运行中记录不受上限 / 保留期误删（沿用 `prune` 的既有语义），同角色并发各自独立；
   * - `dispose` 之后聚合为空，不残留。
   */
  snapshotAll(authorizedRootIds: ReadonlyArray<string>): OfficeGlobalSnapshot {
    const allow: string[] = [];
    const seen = new Set<string>();
    const list = Array.isArray(authorizedRootIds) ? authorizedRootIds : [];
    for (const value of list) {
      const id = clip(value, 200);
      if (id === "" || seen.has(id)) continue;
      seen.add(id);
      allow.push(id);
    }
    const runs: OfficeRun[] = [];
    // 纯轮询也要兑现保留期：聚合前清理一次终态（运行中的记录不会被清）。
    if (!this.disposed) this.prune();
    if (!this.disposed && allow.length > 0) {
      for (const run of this.runs.values()) {
        if (!seen.has(run.rootSessionId)) continue;
        runs.push(run.model === undefined
          ? { ...run }
          : { ...run, model: { ...run.model } });
      }
    }
    runs.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
    return {
      version: 1,
      updatedAt: this.now(),
      scope: { mode: "global", rootSessionId: null },
      roots: allow.map((sessionId) => ({ sessionId })),
      runs,
    };
  }

  /** 当前记录数（测试与上限断言用）。 */
  size(): number {
    return this.runs.size;
  }

  dispose(): void {
    this.disposed = true;
    this.runs.clear();
    this.byAttempt.clear();
    this.seq = 0;
  }

  /**
   * 淘汰：运行中的记录永不淘汰；终态记录先按保留期清理，再按上限从最旧的终态开始删。
   * 若终态记录已删至只剩运行中记录，运行中记录仍全部保留（可能短暂超过 maxRuns）。
   */
  private prune(): void {
    const now = this.now();
    if (this.historyRetentionMs > 0) {
      for (const [id, run] of this.runs) {
        if (run.endedAt === undefined) continue;
        if (now - run.endedAt > this.historyRetentionMs) this.drop(id);
      }
    }
    if (this.runs.size <= this.maxRuns) return;
    const finished: OfficeRun[] = [];
    for (const run of this.runs.values()) {
      if (run.endedAt !== undefined) finished.push(run);
    }
    finished.sort((a, b) => (a.endedAt as number) - (b.endedAt as number));
    for (const run of finished) {
      if (this.runs.size <= this.maxRuns) break;
      this.drop(run.id);
    }
  }

  private drop(id: string): void {
    this.runs.delete(id);
    for (const [key, value] of this.byAttempt) {
      if (value === id) this.byAttempt.delete(key);
    }
  }
}
