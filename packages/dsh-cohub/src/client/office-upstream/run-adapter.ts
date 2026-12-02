/**
 * DSH run 快照 → 上游原生 `agent_working` / `agent_completed` / `roster_idle`
 * 的唯一投影。原则：
 *  - 只有「本组件亲眼见过 active」的 run 收到**显式 terminal** 才算完成；
 *  - 首次历史终态不补播完成；
 *  - 同一 role 多个 active 时，只有最后一个已观察 active 结束才 done；
 *  - run 消失 / mode unknown 只清工作意图，绝不 fake complete；
 *  - 重复 snapshot 无副作用（内容键相同直接返回空动作）。
 *  - 全局（跨会话）作用域下 run id 只在**同一 root 内**唯一，ledger 键必须是
 *    `(rootSessionId, id)`：否则两个会话里同 id 的 run 会互相顶掉，出现假完成。
 */
export type OfficeRunStatusLike = "starting" | "running" | "completed" | "failed" | "timeout" | "aborted" | string;

export interface OfficeRunLike {
  id: string;
  role: string;
  task?: string;
  status: OfficeRunStatusLike;
  /** 全局作用域下的来源会话（缺省 = 单会话/未标注）。 */
  rootSessionId?: string;
  startedAt?: number;
}

export interface RunLedgerEntry {
  role: string;
  status: string;
  /** 上次真正投影给原生 reducer 的 status 文案（同 status 换任务文案也要更新） */
  statusText: string;
  /** 该 run 曾是 active（本组件观察到的） */
  observedActive: boolean;
  /** 显式 terminal 已消费 */
  completed: boolean;
  /**
   * 观察过 active、却**没等到显式终态**就从快照消失（记录被裁剪 / 授权根消失）。
   * 这不是完成：它让该 role 的整岗完成判定保持 unresolved，只允许 roster_idle。
   */
  unresolved?: boolean;
}

export interface RunLedger {
  runs: Map<string, RunLedgerEntry>;
  /** 上一次投影的快照内容键：相同则整轮无副作用 */
  snapshotKey: string | null;
  /** 上一轮的 mode */
  mode: string | null;
}

export type ProjectedAction =
  | { type: "agent_working"; agentId: string; status: string }
  | { type: "agent_completed"; agentId: string; result: string }
  | { type: "roster_idle"; agentId: string };

export interface ReconcileResult {
  actions: ProjectedAction[];
  activeRoles: Set<string>;
  /** 结局未知的 role（只被交还工作意图，未被宣告完成），供 trace / 测试核对。 */
  unknownRoles?: Set<string>;
  changed: boolean;
}

const TERMINAL = new Set(["completed", "failed", "timeout", "aborted"]);
const WORKING = new Set(["starting", "running"]);

/**
 * ledger 键：全局作用域下不同 root 可以有相同 run id，必须带来源会话。
 * 没有 rootSessionId 的老快照键保持原样（= id），向后兼容。
 */
export function runLedgerKey(run: { id: string; rootSessionId?: string }): string {
  const root = typeof run.rootSessionId === "string" ? run.rootSessionId : "";
  return root === "" ? run.id : root + "\u0000" + run.id;
}

/** 角色短标签：空 task 时用中性文案 + 短标签，任务不丢也不编造内容。 */
export const ROLE_LABELS: Record<string, string> = {
  orchestrator: "编排",
  "team-lead": "队长",
  "co-designer": "设计",
  "co-fixer": "实现",
  "co-explorer": "检索",
  "co-oracle": "审查",
  "co-planner": "规划",
  "co-editor": "审校",
  "co-writer": "成稿",
  "co-librarian": "资料",
  "co-observer": "视觉",
};

export function roleShortLabel(role: string): string {
  const label = ROLE_LABELS[role];
  if (label) return label;
  return role.length > 12 ? role.slice(0, 12) + "…" : role;
}

/** 上游 status 文案：显式 task 优先，空 task 用短标签补全，不伪造任务名。 */
export function runStatusText(run: OfficeRunLike): string {
  const task = (run.task ?? "").trim();
  if (task) return task.length > 80 ? task.slice(0, 79) + "…" : task;
  return run.status === "starting" ? `准备任务 · ${roleShortLabel(run.role)}` : `任务进行中 · ${roleShortLabel(run.role)}`;
}

export function createRunLedger(): RunLedger {
  return { runs: new Map(), snapshotKey: null, mode: null };
}

function snapshotKeyOf(runs: ReadonlyArray<OfficeRunLike>): string {
  return runs
    .map((run) => [run.rootSessionId ?? "", run.id, run.role, run.status, (run.task ?? "").trim()].join("\u0000"))
    .sort()
    .join("\u0001");
}

export function reconcileRuns(
  ledger: RunLedger,
  runs: ReadonlyArray<OfficeRunLike>,
  mode: string,
  roster: ReadonlySet<string>,
): ReconcileResult {
  const actions: ProjectedAction[] = [];

  // 非 ready（unknown / ambient）：清工作意图，保常驻名册，不造任务、不报完成。
  if (mode !== "ready") {
    const key = `${mode}\u0002${snapshotKeyOf(runs)}`;
    if (ledger.snapshotKey === key) return { actions, activeRoles: new Set(), changed: false };
    const idle = new Set<string>();
    for (const entry of ledger.runs.values()) {
      if (entry.observedActive && !entry.completed) idle.add(entry.role);
      entry.observedActive = false;
    }
    for (const role of idle) if (roster.has(role)) actions.push({ type: "roster_idle", agentId: role });
    ledger.snapshotKey = key;
    ledger.mode = mode;
    return { actions, activeRoles: new Set(), changed: actions.length > 0 };
  }

  const key = `ready\u0002${snapshotKeyOf(runs)}`;
  if (ledger.snapshotKey === key) {
    return { actions, activeRoles: activeRolesFrom(ledger, runs), changed: false };
  }
  ledger.snapshotKey = key;
  ledger.mode = mode;

  const present = new Set(runs.map(runLedgerKey));
  // run 从快照消失（记录被裁剪）：**不算完成**，但必须交还工作意图——
  // 只退役观察位会让 native 永久停在 working，因此这里记下角色，
  // 等本轮 activeRoles 算完后补一次 roster_idle。
  const disappeared = new Set<string>();
  // 结局未知的 role：同岗还有个体「观察过 active 却未见显式终态就消失」。
  // 这种角色只能被交还工作意图（roster_idle），绝不能被宣告整岗 completed。
  const unknownRoles = new Set<string>();
  for (const [ledgerKey, entry] of ledger.runs) {
    if (present.has(ledgerKey)) continue;
    if (entry.observedActive && !entry.completed) {
      // 消失 ≠ 完成：保留 unresolved 痕迹，抑制本 role 的完成判定。
      entry.observedActive = false;
      entry.unresolved = true;
      disappeared.add(entry.role);
      continue;
    }
    entry.observedActive = false;
  }

  for (const run of runs) {
    if (!roster.has(run.role)) continue;
    const ledgerKey = runLedgerKey(run);
    const before = ledger.runs.get(ledgerKey);
    const working = WORKING.has(run.status);
    const terminal = TERMINAL.has(run.status);

    if (working) {
      // 已观察 terminal 的 run 不复活；同 role 另一 run 接管时按新任务重发。
      if (before?.completed) {
        ledger.runs.set(ledgerKey, { ...before, observedActive: false });
        continue;
      }
      const statusText = runStatusText(run);
      // 文案也是状态的一部分：same status 但任务文案换了（starting 空 task → 填充，
      // running 同 id 改 task）必须重发 agent_working 更新状态行；由于原生在
      // working 态只改 statusText 不重走工位，这不会造成二次入场。
      const changedStatus =
        !before || before.status !== run.status || before.role !== run.role || before.statusText !== statusText;
      const firstActive = !before?.observedActive;
      ledger.runs.set(ledgerKey, { role: run.role, status: run.status, statusText, observedActive: true, completed: false });
      if (firstActive || changedStatus) actions.push({ type: "agent_working", agentId: run.role, status: statusText });
      continue;
    }

    if (!terminal) continue;

    // 显式 terminal：仅「见过的 active」+「该 role 最后一个已观察 active」+「该 role
    // 没有任何 unresolved 缺失」才 done。A 消失、B 显式结束不能合成一次整岗完成。
    const wasActive = before?.observedActive === true && before?.completed !== true;
    ledger.runs.set(ledgerKey, {
      role: run.role,
      status: run.status,
      statusText: before?.statusText ?? "",
      observedActive: false,
      completed: true,
      unresolved: false,
    });
    if (!wasActive) {
      // 错过终态的个体补回真实终态：解除 unresolved（不重复派发完成事件）。
      continue;
    }
    const stillActive = [...ledger.runs.entries()].some(
      ([otherKey, entry]) => otherKey !== ledgerKey && entry.role === run.role && entry.observedActive,
    );
    const unresolvedSiblings = [...ledger.runs.entries()].some(
      ([otherKey, entry]) => otherKey !== ledgerKey && entry.role === run.role && entry.unresolved === true,
    );
    if (unresolvedSiblings) {
      // 同岗还有个体结局未知：不宣告整岗完成，只交还工作意图（native 保持 idle，不伪 busy）。
      unknownRoles.add(run.role);
      continue;
    }
    if (stillActive) continue;
    if (actions.some((action) => action.type === "agent_completed" && action.agentId === run.role)) continue;
    actions.push({
      type: "agent_completed",
      agentId: run.role,
      result: run.status === "completed" ? "任务完成" : `任务结束 · ${run.status}`,
    });
  }

  const activeRoles = activeRolesFrom(ledger, runs);
  // 同一 role 多个 active run 只有一条状态行（后到的本次投影胜出），否则原生
  // 会被同轮多条 agent_working 反复刷状态。
  const lastWorking = new Map<string, number>();
  actions.forEach((action, index) => {
    if (action.type === "agent_working") lastWorking.set(action.agentId, index);
  });
  for (let index = actions.length - 1; index >= 0; index -= 1) {
    const action = actions[index];
    if (action.type === "agent_working" && lastWorking.get(action.agentId) !== index) actions.splice(index, 1);
  }
  // 消失 / 结局未知的角色补一次 roster_idle：native 只在「不在 activeRoles」时接受该动作。
  // 没有可确证工作的角色落回 idle，而不是用 completed 假装它们结束过。
  for (const role of [...disappeared, ...unknownRoles]) {
    if (!roster.has(role) || activeRoles.has(role)) continue;
    if (actions.some((action) => action.type === "roster_idle" && action.agentId === role)) continue;
    actions.push({ type: "roster_idle", agentId: role });
  }
  // 完成动作与同一轮仍 active 的 role 冲突时以 active 为准（后到 status 不能被旧终态清掉）。
  const filtered = actions.filter(
    (action) => action.type !== "agent_completed" || !activeRoles.has(action.agentId),
  );
  return { actions: filtered, activeRoles, unknownRoles, changed: filtered.length > 0 };
}

function activeRolesFrom(ledger: RunLedger, runs: ReadonlyArray<OfficeRunLike>): Set<string> {
  const roles = new Set<string>();
  for (const run of runs) {
    const entry = ledger.runs.get(runLedgerKey(run));
    if (entry?.observedActive && entry.role === run.role) roles.add(run.role);
  }
  return roles;
}

/**
 * 会话作用域（旧契约）：受信任 root 必须与响应 `scope.rootSessionId` 一致，
 * runs 只收本 root 的。`mode` 一旦不是 ready 就交还工作意图。
 */
export function selectScopedRuns(
  state: { rootSessionId?: string; status?: string; snapshot?: { scope?: { rootSessionId?: string }; updatedAt?: number; runs?: any[] } },
  teamId: string,
  roles: string[],
  now = Date.now(),
) {
  const s = state.snapshot;
  const ready =
    !!state.rootSessionId &&
    state.status === "ready" &&
    s?.scope?.rootSessionId === state.rootSessionId &&
    typeof s.updatedAt === "number" &&
    now - s.updatedAt <= 15000 &&
    s.updatedAt <= now + 5000;
  const mode = !state.rootSessionId ? "ambient" : ready ? "ready" : "unknown";
  return {
    mode,
    runs:
      ready && teamId
        ? (s?.runs ?? []).filter(
            (r) => r.rootSessionId === state.rootSessionId && r.teamId === teamId && roles.includes(r.role),
          )
        : [],
  };
}

/**
 * 全局作用域：不做 root 过滤，只按团队/角色收本团队的 runs；
 * 空 runs 是**合法 ready**（办公室就绪、只是当前没人接任务）→ 原生 mode 用 ambient
 * 保常驻名册 idle，不显示「没有会话」也不 fake complete。
 */
export function selectGlobalRuns(
  state: { status?: string; snapshot?: { scope?: { mode?: string }; updatedAt?: number; runs?: any[] } },
  teamId: string,
  roles: string[],
  now = Date.now(),
) {
  const s = state.snapshot;
  const trusted =
    !!s &&
    s.scope?.mode === "global" &&
    typeof s.updatedAt === "number" &&
    now - s.updatedAt <= 15000 &&
    s.updatedAt <= now + 5000 &&
    (state.status === "ready" || state.status === "stale");
  const runs =
    trusted && teamId
      ? (s?.runs ?? []).filter((r) => (!r.teamId || r.teamId === teamId) && roles.includes(r.role))
      : [];
  const mode = !trusted ? "unknown" : runs.length > 0 ? "ready" : "ambient";
  return { mode, runs };
}

/**
 * 同一 role 在多个会话里同时 active 时，选「身份」必须稳定：
 * 最早 startedAt 优先，其次 rootSessionId / id 字典序。轮询顺序变化不会让人物换身份/瞬移。
 */
export function pickPrimaryRun<T extends { status?: string; startedAt?: number; id?: string; rootSessionId?: string }>(
  runs: ReadonlyArray<T>,
): T | undefined {
  let best: T | undefined;
  for (const run of runs) {
    if (run.status !== "running" && run.status !== "starting") continue;
    if (best === undefined || compareRunIdentity(run, best) < 0) best = run;
  }
  return best;
}

function compareRunIdentity(
  a: { startedAt?: number; id?: string; rootSessionId?: string },
  b: { startedAt?: number; id?: string; rootSessionId?: string },
): number {
  const sa = typeof a.startedAt === "number" ? a.startedAt : Number.MAX_SAFE_INTEGER;
  const sb = typeof b.startedAt === "number" ? b.startedAt : Number.MAX_SAFE_INTEGER;
  if (sa !== sb) return sa < sb ? -1 : 1;
  const ra = a.rootSessionId ?? "";
  const rb = b.rootSessionId ?? "";
  if (ra !== rb) return ra < rb ? -1 : 1;
  const ia = a.id ?? "";
  const ib = b.id ?? "";
  if (ia !== ib) return ia < ib ? -1 : 1;
  return 0;
}

// 模型决定身份：每个模型家族映射到已随包的社区原画皮肤（deepseek / gpt / gemini）。
// 职责绝不参与选皮肤；未知家族回退上游中性默认 Claude-1，并在界面上明说未提供该皮肤。
const MODEL_SKINS: Record<string, string> = { tide: "deepseek", orbit: "gpt", gpt: "gpt", prism: "gemini" };
export function nativeSkinForModelFamily(family: string) {
  return MODEL_SKINS[family] ?? "Claude-1";
}
