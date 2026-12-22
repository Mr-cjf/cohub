// src/delegation-context-budget.ts —— 250K 上下文预算控制器 + 委派前统一准入
//
// 目标（用户本轮明确授权）：主会话（父 agent）的**当前输入规模**接近/达到 250K 时，
//   ① 在 agent/pre-step 里自动检查并压缩（原生 provider）或**追加一次正常模型输入**
//      请模型用 ACP compress 整理（外部 provider）；② 无论哪个入口（delegate 单发 /
//      delegate_batch 批发 / 前台 / 后台），spawn 子代理前统一过一道准入闸门。
//
// 硬约束（逐条对应真机契约，违反即错）：
// 1) 测量只认「当前输入」：tokenMeter.contextPressure(session) 的真实字段是 `pressureTokens`
//    （最近一次真实 wire 输入，含 cached）与 `projectedTokens`（surface 变化后宿主给出的**当前**
//    输入投影）；有效值 = **projectedTokens 优先**，缺失才退回 pressureTokens。
//    **绝不把两者取 max**：本地压缩后 pressureTokens 会一直停在旧的 500K（它不是当前输入），
//    取 max 会让闸门在压缩生效后永久 blocked。**绝不累加 tokenUsage / last.buckets**。
//    兼容旧形状：contextPressure 缺失时退回 measure(session, header).totalTokens（混合估算，
//    来源如实标注），再退回 sessionProjections 的 contextPressure 投影。三者全无 → null。
// 2) native 分支只调**真实存在的** `agent.ctx.compaction.compactIfNeeded(agent, "pressure", signal)`
//    （宿主自己 pre-step 里压的就是它，不经 idle 门槛）；**绝不调 compactNow**——compactNow 要求
//    空闲，tool 执行期间调用会撞忙。压完必须**重测**，绝不拿压缩前的旧数值判定仍超。
// 3) 外部 provider（billion-context / ACP）没有可直调的 compress API：只**追加一条 UserMessage**
//    请模型正常发一次请求完成整理，状态记为 requested（不是 completed）。解除条件只有一个：
//    后续实测（actual/投影）降到 cap 以下。**模型口头说「压好了」不构成证据**。
//    同 session 同压力 epoch 只注入一次；注入次数有硬上限，防止无限 prompt 循环。
// 4) 阈值不能被假定：只有拿到真实 W（contextWindow）才能算 ratio 映射；拿不到 W 就如实说
//    「无法断言 250K 上限」，回落到宿主已配置阈值并明确标注 gap。**不伪造 W、不对所有模型
//    假设 1M、不写未知的 engine 私有键（如未证实的 modelPolicies）**。
// 5) 闸门 fail-closed 的边界：测量成功且 ≥ cap → 拒绝 spawn；测量失败（null）→ **保守放行**
//    并在 reason 里说明「输入未知」，绝不把 unknown 当 0，也不把所有请求都拒。
// 6) 子会话隔离：子代理会话（header.parentSession 非空）不自动压缩，避免每个子代理 step 都触发。
// 7) 完全不改变用户的 sandbox / approval：只是在 spawn 之前做准入判断，不改工具权限。

import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { readHostThreshold, readPressureTokens, readReservedCompletionTokens } from "./compact-confirmation.ts";
import {
  modelCompressionPrompt,
  resolveCompactProvider,
  type CompactProviderDescriptor,
  type CompactProviderLookup,
} from "./compact-confirm-provider.ts";

/** 默认预算上限：250000 tokens（用户本轮显式授权）。 */
export const DEFAULT_DELEGATION_CONTEXT_CAP = 250_000;
/** 默认原生压缩后允许的注入次数上限（防止无限 prompt 循环）。 */
export const DEFAULT_MAX_MODEL_REQUESTS = 2;
/** 注入消息的来源标记（不新增模块声明，消费方放行未知 kind）。 */
export const DELEGATION_BUDGET_SOURCE = "cohub-delegation-budget";

/**
 * 从插件 config 读取 cap（唯一入口，供 delegate / delegate_batch 共用）。
 * 兼容 volatile 包装（schemastery 的 .get()）与普通值；任何读取异常都退回默认 250000。
 */
export function capTokensFromConfig(config: any): number {
  return budgetFromConfig(config).capTokens;
}

/**
 * 从工具配置读**当前**预算（capTokensFromConfig 与 delegate / delegate_batch 准入共用这一处）。
 *
 * 兼容三形态：① 原始 volatile 引用（`.get()`——index.ts 透传的就是它，热改立即可见）；
 * ② 普通对象（直接 new 工具 / 旧 schemastery 降级）；③ undefined（缺省 250000）。
 * 每次 execute 重新读，所以 cap 热更新不需要重挂载工具。
 */
export function budgetFromConfig(config: any): ResolvedDelegationBudget {
  try {
    const holder = config?.delegationContextBudget;
    const raw = holder && typeof holder.get === "function" ? holder.get() : holder;
    return resolveDelegationContextBudget(raw);
  } catch {
    return resolveDelegationContextBudget(undefined);
  }
}

/** 解析后的预算配置。 */
export interface ResolvedDelegationBudget {
  enabled: boolean;
  capTokens: number;
  autoCompact: boolean;
  maxModelRequests: number;
}

/**
 * 配置解析（最小 config 项，见 index.ts 的 delegationContextBudget）。
 * 缺省即用户授权的 250000；非法值退回缺省，绝不因为配置错就让闸门失效。
 */
export function resolveDelegationContextBudget(raw: unknown): ResolvedDelegationBudget {
  const obj = raw !== null && typeof raw === "object" ? (raw as Record<string, any>) : {};
  const capRaw = Number(obj.capTokens);
  const capTokens = Number.isFinite(capRaw) && capRaw > 0 ? Math.floor(capRaw) : DEFAULT_DELEGATION_CONTEXT_CAP;
  const requestsRaw = Number(obj.maxModelRequests);
  const maxModelRequests =
    Number.isFinite(requestsRaw) && requestsRaw >= 0 ? Math.floor(requestsRaw) : DEFAULT_MAX_MODEL_REQUESTS;
  return {
    enabled: obj.enabled !== false,
    capTokens,
    autoCompact: obj.autoCompact !== false,
    maxModelRequests,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// 测量（唯一数据源在这里收口）
// ───────────────────────────────────────────────────────────────────────────

/** 一次测量的完整证据（全部字段都可以是 null —— null 表示「不知道该事实」）。 */
export interface ContextBudgetMeasure {
  sessionId: string | null;
  /** 有效当前输入：projectedTokens 优先（宿主当前估计），缺失才退回 pressureTokens。 */
  effectiveTokens: number | null;
  /** 有效值来自哪个字段：projected=当前投影；actual=pressureTokens 兜底；null=未知。 */
  effectiveBasis: "projected" | "actual" | null;
  /** 最近一次真实请求的输入规模（宿主**真实字段名是 pressureTokens**，含 cached）。 */
  actualPressureTokens: number | null;
  /** 当前输入的投影（宿主字段 projectedTokens，surface 变化后立即反映）。 */
  projectedTokens: number | null;
  /** 真实 contextWindow（W）；未知 = null，绝不假设。 */
  contextWindow: number | null;
  /** 当前模型键（供宿主阈值按模型解析）；未知 = null。 */
  modelKey: string | null;
  /** 宿主已配置的压缩阈值（readHostThreshold 的真实结果）；未知 = null。 */
  hostThresholdTokens: number | null;
  /** 数值来源说明（中文，直接进日志 / 拒绝原因）。 */
  source: string;
}

/** 真实字段名优先：宿主 contextPressure 给的是 pressureTokens（旧别名/兜底键随后）。 */
const PRESSURE_KEYS = [
  "pressureTokens",
  "actualInputTokens",
  "actualInputTokensIncludingCached",
  "actual",
  "latestInputTokens",
  "lastInputTokens",
];
const PROJECTED_KEYS = ["projectedTokens", "projectedInputTokens", "projected"];

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

/** 可选服务取值：先 reflect.get(name, false)，再退回属性访问（与 compact-confirmation 同口径）。 */
function reflectGet(target: any, name: string): any {
  try {
    const viaReflect = target?.reflect?.get?.(name, false);
    if (viaReflect !== undefined && viaReflect !== null) return viaReflect;
  } catch {
    // 该作用域无 reflect：继续属性探测
  }
  try {
    return target?.[name];
  } catch {
    return undefined;
  }
}

/** 目标 agent 自己的 ctx（最可信证据），拿不到就 null（不退根 ctx 去替别人测量）。 */
function agentCtxOf(agent: any): any {
  try {
    const own = agent?.ctx ?? agent?.context;
    if (own && typeof own === "object") return own;
  } catch {
    // 忽略
  }
  return undefined;
}

/**
 * 从 contextPressure 的返回对象里读 `pressureTokens` / `projectedTokens`：允许 val 嵌套
 * （v5 投影形状 `{val: {pressureTokens, projectedTokens, contextWindow}}`）与旧摊平形状。
 */
function pickPressure(raw: any): { pressure: number | null; projected: number | null } {
  const holders = [raw, raw?.val, raw?.contextPressure, raw?.contextPressure?.val, raw?.tokens, raw?.tokens?.val];
  for (const holder of holders) {
    if (!holder || typeof holder !== "object") continue;
    let pressure: number | null = null;
    let projected: number | null = null;
    for (const key of PRESSURE_KEYS) {
      const v = numOrNull((holder as any)[key]);
      if (v !== null) {
        pressure = v;
        break;
      }
    }
    for (const key of PROJECTED_KEYS) {
      const v = numOrNull((holder as any)[key]);
      if (v !== null) {
        projected = v;
        break;
      }
    }
    if (pressure !== null || projected !== null) return { pressure, projected };
  }
  return { pressure: null, projected: null };
}

/**
 * 测量当前会话的输入规模（纯读取，不发请求、不压缩、不抛）。
 * 来源优先级：tokenMeter.contextPressure → tokenMeter.measure → sessionProjections.contextPressure。
 */
export function measureContextBudget(ctx: any, agent: any, capTokens = DEFAULT_DELEGATION_CONTEXT_CAP): ContextBudgetMeasure {
  const session = (() => {
    try {
      return agent?.session ?? agent ?? null;
    } catch {
      return null;
    }
  })();
  const agentCtx = agentCtxOf(agent);
  const meter = reflectGet(agentCtx, "tokenMeter") ?? reflectGet(ctx, "tokenMeter");
  const header = (() => {
    try {
      return (agent as any)?.requestHeader ?? (agent as any)?.header ?? (session as any)?.requestHeader ?? undefined;
    } catch {
      return undefined;
    }
  })();

  let pressure: number | null = null;
  let projected: number | null = null;
  let source = "无来源（tokenMeter 与投影都不可用）";

  // ① contextPressure(session)：真实宿主上的 pressureTokens + projectedTokens
  const cpFn = (meter as any)?.contextPressure;
  if (typeof cpFn === "function" && session) {
    try {
      const picked = pickPressure(cpFn.call(meter, session));
      if (picked.pressure !== null || picked.projected !== null) {
        pressure = picked.pressure;
        projected = picked.projected;
        source = "tokenMeter.contextPressure(session)";
      }
    } catch {
      // 宿主版本差异：继续下一个来源
    }
  }

  // ② measure(session, header).totalTokens：混合估算，如实标注
  if (pressure === null && projected === null && session) {
    const measureFn = (meter as any)?.measure;
    if (typeof measureFn === "function") {
      const argSets: unknown[][] = header === undefined ? [[session]] : [[session, header], [session]];
      for (const args of argSets) {
        try {
          const result: any = measureFn.apply(meter, args);
          const total = numOrNull(result?.totalTokens ?? result?.tokens?.total ?? result?.total);
          if (total !== null) {
            pressure = total;
            source = "tokenMeter.measure(session, header).totalTokens（混合估算）";
            break;
          }
        } catch {
          // 形状不适配：继续
        }
      }
    }
  }

  // ③ 旧形状兜底（readPressureTokens 已覆盖 measure/contextPressure/tokenUsage 的多形状）
  if (pressure === null && projected === null) {
    const fallback = readPressureTokens(meter, session, header);
    if (fallback !== null) {
      pressure = fallback;
      source = "readPressureTokens（兼容形状）";
    }
  }

  // 投影（contextWindow 也在这里）
  let contextWindow: number | null = null;
  const projections = reflectGet(agentCtx, "sessionProjections") ?? reflectGet(ctx, "sessionProjections");
  if (projections && session) {
    try {
      const cp = (projections as any)?.snapshot?.(session)?.values?.contextPressure;
      const val = (cp as any)?.val ?? cp;
      const fromProjection = pickPressure(cp);
      if (pressure === null && projected === null && (fromProjection.pressure !== null || fromProjection.projected !== null)) {
        pressure = fromProjection.pressure;
        projected = fromProjection.projected;
        source = "sessionProjections.contextPressure";
      }
      contextWindow = numOrNull((val as any)?.contextWindow);
    } catch {
      // 投影不可用：contextWindow 保持 null
    }
  }
  if (contextWindow === null) contextWindow = numOrNull((header as any)?.contextWindow);

  const modelKey = (() => {
    const m = (agent as any)?.model ?? (header as any)?.model;
    return typeof m === "string" && m.length > 0 ? m : null;
  })();

  const compaction = compactionServiceOf(agent);
  // 真实 completion 保留量来自**当前请求 header**（config.maxTokens ?? modelInfo.defaultMaxTokens
  // ?? 0），不是压缩器 summarizer 的 maxTokens；header 拿不到 → null（阈值不给精确比率）。
  const reservedCompletionTokens = readReservedCompletionTokens(header);
  const hostThresholdTokens = readHostThreshold(compaction, modelKey, contextWindow, reservedCompletionTokens);

  // 当前输入 = projectedTokens 优先（宿主的当前估计）；缺失才用最近一次真实 pressureTokens。
  const effectiveTokens = projected ?? pressure;
  const effectiveBasis = projected !== null ? "projected" : pressure !== null ? "actual" : null;

  return {
    sessionId: (() => {
      const id = (session as any)?.id ?? (session as any)?.header?.id;
      return typeof id === "string" && id.length > 0 ? id : null;
    })(),
    effectiveTokens,
    effectiveBasis,
    actualPressureTokens: pressure,
    projectedTokens: projected,
    contextWindow,
    modelKey,
    hostThresholdTokens,
    source,
  };
}

/**
 * 压缩服务**只看目标 agent 自己的 ctx**：agent 作用域没有 compaction 就是「本会话没有可用的
 * 压缩服务」，绝不回退挂载行 ctx / 根 ctx 去替它压（resolver 与 execute 同口径）。
 */
function compactionServiceOf(agent: any): any {
  const agentCtx = agentCtxOf(agent);
  if (!agentCtx || typeof agentCtx !== "object") return undefined;
  return reflectGet(agentCtx, "compaction");
}

// ───────────────────────────────────────────────────────────────────────────
// 阈值映射（不伪造 W）
// ───────────────────────────────────────────────────────────────────────────

/** 原生阈值相对 250K cap 的适配结论。 */
export interface NativeThresholdPlan {
  /** 是否拿到真实 W；false 时下面所有比例字段为 null。 */
  known: boolean;
  contextWindow: number | null;
  capTokens: number;
  /** 宿主当前生效阈值（readHostThreshold）。 */
  thresholdTokens: number | null;
  /** 要让 native 阈值 ≤ cap，thresholdRatio 必须 ≤ 该值（W 已知时才有）。 */
  requiredRatio: number | null;
  /** 宿主当前阈值是否已 ≤ cap；null = 无法判断（W 或阈值未知）。 */
  satisfied: boolean | null;
  /** 中文结论 + 修复指引（直接进日志与拒绝原因）。 */
  note: string;
}

/**
 * 把「已声明的真实 W」换算成 native 阈值要求：thresholdTokens = min(W*ratio, W-headroom-reserved)，
 * 因此只要 W 已知，ratio ≤ cap/W 就能保证 ≤ cap。**W 未知时如实返回 unknown**：
 * 不对所有模型假设 1M，也不自称「绝对 cap 成功」。
 */
export function nativeThresholdPlan(
  measure: Pick<ContextBudgetMeasure, "contextWindow" | "hostThresholdTokens">,
  capTokens = DEFAULT_DELEGATION_CONTEXT_CAP,
): NativeThresholdPlan {
  const W = measure.contextWindow;
  const threshold = measure.hostThresholdTokens;
  if (W === null || !(W > 0)) {
    return {
      known: false,
      contextWindow: null,
      capTokens,
      thresholdTokens: threshold,
      requiredRatio: null,
      satisfied: threshold === null ? null : threshold <= capTokens,
      note:
        "未取到真实 contextWindow（W），无法把 250K 换算成 thresholdRatio；"
        + (threshold === null
          ? "宿主阈值也不可见，native 是否满足 250K 未知（如实标注为未知，不宣称达标）"
          : "只按宿主已生效阈值 " + threshold + " 与 cap " + capTokens + " 对比"),
    };
  }
  const requiredRatio = Math.floor((capTokens / W) * 1000) / 1000;
  const satisfied = threshold === null ? false : threshold <= capTokens;
  return {
    known: true,
    contextWindow: W,
    capTokens,
    thresholdTokens: threshold,
    requiredRatio,
    satisfied,
    note:
      "真实 W=" + W + "，cap=" + capTokens + " → native compaction-basic 的 thresholdRatio 必须 ≤ "
      + requiredRatio + "（当前宿主阈值 " + (threshold === null ? "不可见" : String(threshold)) + "）；"
      + (satisfied
        ? "宿主阈值已满足 ≤ cap"
        : "宿主阈值未满足 ≤ cap，需把对应 preset 的 compaction-basic.thresholdRatio 调到 ≤ " + requiredRatio),
  };
}

// ───────────────────────────────────────────────────────────────────────────
// 会话状态（同压力 epoch 去重 + 重试上限）
// ───────────────────────────────────────────────────────────────────────────

/** 闸门阶段：idle=无动作；requested=已注入压缩请求等实测；blocked=自动压缩无法完成（需人工）。 */
export type DelegationBudgetStage = "idle" | "requested" | "blocked";

export interface DelegationBudgetState {
  stage: DelegationBudgetStage;
  /** 触发时的压力 epoch（把输入规模按 cap/10 分桶，用于同压力去重）。 */
  epoch: number;
  /** 该结论是在哪个 cap 下得出的：cap 热改后 epoch 分桶基准变了，旧结论不得继续挡（防旧 250K 状态误挡）。 */
  capTokens: number;
  /** 已注入的模型压缩请求次数。 */
  modelRequests: number;
  /** 已尝试 native compactIfNeeded 的 epoch（同 epoch 不重复压）。 */
  nativeAttemptEpoch: number;
  /** 最近一次结论（中文）。 */
  reason: string;
  updatedAt: number;
}

const budgetStates = new WeakMap<object, DelegationBudgetState>();

function stateOf(session: object): DelegationBudgetState {
  let st = budgetStates.get(session);
  if (!st) {
    st = { stage: "idle", epoch: -1, capTokens: 0, modelRequests: 0, nativeAttemptEpoch: -1, reason: "", updatedAt: 0 };
    budgetStates.set(session, st);
  }
  return st;
}

/** 状态是否适用于「当前 cap 的当前压力阶段」：cap 变过 → 旧结论作废（同一压力阶段跨 cap 可能撞号）。 */
function stateMatches(st: DelegationBudgetState, capTokens: number, epoch: number): boolean {
  return st.capTokens === capTokens && st.epoch === epoch;
}

/** 压力 epoch：cap 的 1/10 粒度分桶（250K → 25K 一桶），同桶视为同一压力阶段。 */
export function pressureEpochOf(tokens: number, capTokens = DEFAULT_DELEGATION_CONTEXT_CAP): number {
  const bucket = Math.max(1, Math.floor(capTokens / 10));
  return Math.floor(tokens / bucket);
}

/** 清除闸门状态（实测已降到 cap 以下时调用）。 */
export function resetDelegationBudgetState(session: unknown): void {
  try {
    if (session && typeof session === "object") budgetStates.delete(session as object);
  } catch {
    // 忽略
  }
}

/** 读当前会话闸门状态（只读快照，测试与日志用）。 */
export function readDelegationBudgetState(session: unknown): DelegationBudgetState | null {
  try {
    if (!session || typeof session !== "object") return null;
    const st = budgetStates.get(session as object);
    return st ? { ...st } : null;
  } catch {
    return null;
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 委派准入（delegate / delegate_batch 共用唯一入口）
// ───────────────────────────────────────────────────────────────────────────

export type DelegationBudgetCode =
  | "under-cap"
  | "unknown-measure"
  | "no-session"
  | "over-cap-blocked"
  | "over-cap-requested"
  | "over-cap-native-gap";

export interface DelegationAdmission {
  allowed: boolean;
  code: DelegationBudgetCode;
  capTokens: number;
  measuredTokens: number | null;
  source: string;
  /** 中文结论（放行理由 / 拒绝理由 + 出口）。 */
  reason: string;
  measure: ContextBudgetMeasure;
}

export interface AdmissionOptions {
  capTokens?: number;
  /** 测试注入：跳过真实测量。 */
  measure?: ContextBudgetMeasure;
}

function sessionOf(agent: any): any {
  try {
    return agent?.session ?? agent ?? null;
  } catch {
    return null;
  }
}

function isChildSession(session: any): boolean {
  try {
    return Boolean((session as any)?.header?.parentSession);
  } catch {
    return false;
  }
}

/**
 * 统一准入：**在 startSubagentRun 之前、任何 job 创建之前**调用。
 *
 *   - 无会话 / 未知测量 → 放行（reason 写明「未知」，绝不把 unknown 当 0，也不一律拒绝）；
 *   - < cap 且非 blocked → 放行；
 *   - ≥ cap → 拒绝，并给出准确数字与出口（等自动压缩生效 / 手动弹窗压缩 / 关闭部分历史）。
 *
 * 这里**不做任何压缩动作**（不压 busy 父 agent），压缩只发生在 pre-step 的自动流程里。
 */
export function assertDelegationBudget(ctx: any, agent: any, options: AdmissionOptions = {}): DelegationAdmission {
  const capTokens = options.capTokens ?? DEFAULT_DELEGATION_CONTEXT_CAP;
  const session = sessionOf(agent);
  const measure = options.measure ?? measureContextBudget(ctx, agent, capTokens);
  const measured = measure.effectiveTokens;

  if (!session || typeof session !== "object") {
    return {
      allowed: true,
      code: "no-session",
      capTokens,
      measuredTokens: measured,
      source: measure.source,
      reason: "拿不到调用方 session，无法测量当前输入（" + measure.source + "）；保守放行，不误判为超限",
      measure,
    };
  }

  if (measured === null) {
    return {
      allowed: true,
      code: "unknown-measure",
      capTokens,
      measuredTokens: null,
      source: measure.source,
      reason:
        "当前输入规模未知（" + measure.source + "），不把 unknown 当 0 也不一律拒绝；保守放行，"
        + "同时请注意 cap=" + capTokens + " 的自动压缩仍会在 pre-step 生效",
      measure,
    };
  }

  if (measured < capTokens) {
    resetDelegationBudgetState(session);
    return {
      allowed: true,
      code: "under-cap",
      capTokens,
      measuredTokens: measured,
      source: measure.source,
      reason: "当前输入 " + measured + " < cap " + capTokens + "（" + measure.source + "），放行委派",
      measure,
    };
  }

  // ≥ cap：看闸门此前是否已「确认失败」
  const st = stateOf(session);
  const epoch = pressureEpochOf(measured, capTokens);
  const plan = nativeThresholdPlan(measure, capTokens);
  const overReason =
    "当前输入 " + measured + " ≥ cap " + capTokens + "（" + measure.source + "）；"
    + "不允许在未降下来的情况下 spawn 子代理。";

  if (st.stage === "blocked" && stateMatches(st, capTokens, epoch)) {
    return {
      allowed: false,
      code: "over-cap-native-gap",
      capTokens,
      measuredTokens: measured,
      source: measure.source,
      reason: overReason + "自动压缩已尝试但未达标：" + st.reason + "；" + plan.note,
      measure,
    };
  }
  if (st.stage === "requested" && stateMatches(st, capTokens, epoch)) {
    return {
      allowed: false,
      code: "over-cap-requested",
      capTokens,
      measuredTokens: measured,
      source: measure.source,
      reason:
        overReason + "已注入 " + st.modelRequests + " 次压缩请求，等待下一次实测（provider 真实 usage / 投影）"
        + "降到 cap 以下才解除；模型口头说「已压缩」不算完成。",
      measure,
    };
  }
  return {
    allowed: false,
    code: "over-cap-blocked",
    capTokens,
    measuredTokens: measured,
    source: measure.source,
    reason:
      overReason + "出口：① 等本会话 pre-step 自动压缩（native 分支会自动执行）生效后重试；"
      + "② 用上下文压缩确认弹窗手动压缩；③ 若宿主阈值高于 cap，按 " + plan.note + " 调整 preset。",
    measure,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// pre-step 自动检查（native 直压 / 外部 provider 追加一次模型输入）
// ───────────────────────────────────────────────────────────────────────────

export interface AutoBudgetOptions extends AdmissionOptions {
  autoCompact?: boolean;
  maxModelRequests?: number;
  /** **每次调用都重新读**的当前预算快照（index.ts 传 volatile 引用的解析结果）：
   *  enabled / capTokens / autoCompact / maxModelRequests 热改立即生效，绝不在挂载时固定。 */
  readBudget?: () => ResolvedDelegationBudget;
  /** 压缩后重测的最多轮数（有界等待投影更新，默认 3）。 */
  remeasureAttempts?: number;
  /** 每轮重测间隔毫秒（默认 25；测试传 0 不睡）。 */
  remeasureDelayMs?: number;
  /** 注入 provider 解析（测试用）；缺省用 resolveCompactProvider 走真实服务探测。 */
  provider?: (agent: any) => CompactProviderDescriptor;
}

/** 自动检查的结论（日志与测试用）。 */
export interface AutoBudgetOutcome {
  action: "none" | "under-cap" | "native-compacted" | "native-failed" | "requested" | "blocked" | "child-session";
  stage: DelegationBudgetStage;
  measure: ContextBudgetMeasure;
  /** 注入的 UserMessage（action=requested 时非空）。 */
  injected: boolean;
  reason: string;
}

/** 压缩方式解析：**只探测目标 agent 自己的 ctx**（不看 mount/root，否则会替没有服务的会话压）。 */
function providerOf(agent: any): CompactProviderDescriptor {
  const agentCtx = agentCtxOf(agent);
  const lookup: CompactProviderLookup = {
    agent: agentCtx && typeof agentCtx === "object" ? (name: string) => reflectGet(agentCtx, name) : undefined,
    globals: globalThis as unknown as Record<string, any>,
    presetEntry: null,
  };
  try {
    return resolveCompactProvider(lookup);
  } catch (error) {
    return {
      id: "unavailable",
      label: "不可用",
      mode: "unavailable",
      available: false,
      reason: "压缩方式解析失败：" + String((error as any)?.message ?? error),
      confidence: "low",
      scope: "none",
      fingerprint: "unavailable|unavailable|none|-|0|0|0|0|0",
      evidence: { serviceName: null, scope: "none" },
    };
  }
}

const PROMPT_TAIL =
  "本次是用户已授权的自动化动作（250K 自动预算），无需再次确认；"
  + "完成后请让上下文真实变小（下一轮请求的实测输入下降），只回复一条极简说明，不要伪造已压缩。";

/**
 * 压缩后的重测：宿主投影可能在下一次微任务 / 事件里才更新，所以允许**有界**等待（最多
 * remeasureAttempts 轮），一旦检测到投影/压力真实变化或已降到 cap 以下就立即返回新测量。
 * 绝不无界轮询、也绝不凭调用方口头/mock 把 usage 改小。
 */
async function reMeasureAfterCompaction(
  ctx: any,
  agent: any,
  capTokens: number,
  before: ContextBudgetMeasure,
  options: AutoBudgetOptions,
): Promise<ContextBudgetMeasure> {
  const attempts = Math.max(1, Math.floor(options.remeasureAttempts ?? 3));
  const delayMs = Math.max(0, Math.floor(options.remeasureDelayMs ?? 25));
  let last = measureContextBudget(ctx, agent, capTokens);
  for (let attempt = 1; attempt < attempts; attempt++) {
    const changed =
      last.projectedTokens !== before.projectedTokens || last.actualPressureTokens !== before.actualPressureTokens;
    if (changed) break;
    if (last.effectiveTokens !== null && last.effectiveTokens < capTokens) break;
    if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    last = measureContextBudget(ctx, agent, capTokens);
  }
  return last;
}

/**
 * 单次自动检查（pre-step 内部调用；也导出给测试直接驱动）。
 * 返回结论与（可选）要追加的 UserMessage；**绝不 throw**。
 */
export async function runAutoBudgetCheck(
  ctx: any,
  payload: any,
  options: AutoBudgetOptions = {},
): Promise<AutoBudgetOutcome & { message: any | null }> {
  const agent = payload?.agent;
  // 当前预算：显式 options 优先，其次 readBudget 的**当前**快照（volatile 热改立即生效）。
  const live = options.readBudget?.();
  const capTokens = options.capTokens ?? live?.capTokens ?? DEFAULT_DELEGATION_CONTEXT_CAP;
  const maxModelRequests = options.maxModelRequests ?? live?.maxModelRequests ?? DEFAULT_MAX_MODEL_REQUESTS;
  const session = sessionOf(agent);
  const measure = options.measure ?? measureContextBudget(ctx, agent, capTokens);

  if (isChildSession(session)) {
    return { action: "child-session", stage: "idle", measure, injected: false, reason: "子会话不自动压缩", message: null };
  }
  if (measure.effectiveTokens === null) {
    return {
      action: "none",
      stage: "idle",
      measure,
      injected: false,
      reason: "当前输入未知（" + measure.source + "），不触发自动压缩，也不据此拒绝委派",
      message: null,
    };
  }
  if (measure.effectiveTokens < capTokens) {
    resetDelegationBudgetState(session);
    return {
      action: "under-cap",
      stage: "idle",
      measure,
      injected: false,
      reason: "当前输入 " + measure.effectiveTokens + " < cap " + capTokens + "（" + measure.source + "）",
      message: null,
    };
  }
  if (!session || typeof session !== "object") {
    return { action: "none", stage: "idle", measure, injected: false, reason: "无 session，跳过自动压缩", message: null };
  }

  const st = stateOf(session);
  const epoch = pressureEpochOf(measure.effectiveTokens, capTokens);
  const provider = options.provider ? options.provider(agent) : providerOf(agent);
  const plan = nativeThresholdPlan(measure, capTokens);

  // ① native / direct：直接调用宿主自己的 compactIfNeeded（不要求 idle，也不调 compactNow）
  if (provider.mode === "direct") {
    const compaction = compactionServiceOf(agent);
    if (typeof compaction?.compactIfNeeded !== "function") {
      const reason =
        "provider=native 但目标 agent 作用域没有 compaction.compactIfNeeded，无法自动压缩；" + plan.note;
      budgetStates.set(session, {
        stage: "blocked",
        epoch,
        capTokens,
        modelRequests: st.modelRequests,
        nativeAttemptEpoch: epoch,
        reason,
        updatedAt: Date.now(),
      });
      return { action: "native-failed", stage: "blocked", measure, injected: false, reason, message: null };
    }
    if (st.capTokens === capTokens && st.nativeAttemptEpoch === epoch) {
      // 同一压力阶段只压一次：宿主自己不降说明阈值不够，继续压只会空转。
      return {
        action: "none",
        stage: st.stage,
        measure,
        injected: false,
        reason: "同压力阶段已执行过原生压缩，不重复触发（" + st.reason + "）",
        message: null,
      };
    }
    try {
      // 先占位再 await：同会话并发 pre-step（两条消息同时进 pre-step）只允许触发一次原生压缩。
      budgetStates.set(session, {
        stage: st.stage,
        epoch,
        capTokens,
        modelRequests: st.modelRequests,
        nativeAttemptEpoch: epoch,
        reason: "原生压缩进行中（同压力阶段已占位）",
        updatedAt: Date.now(),
      });
      await compaction.compactIfNeeded(agent, "pressure", payload?.signal);
    } catch (error) {
      const reason = "原生压缩调用失败（原文：)" + String((error as any)?.message ?? error) + "；" + plan.note;
      budgetStates.set(session, {
        stage: "blocked",
        epoch,
        capTokens,
        modelRequests: st.modelRequests,
        nativeAttemptEpoch: epoch,
        reason,
        updatedAt: Date.now(),
      });
      return { action: "native-failed", stage: "blocked", measure, injected: false, reason, message: null };
    }
    // 压完必须重测，并**有界**等待真实投影更新；绝不拿压缩前的旧数值判定仍超。
    const after = await reMeasureAfterCompaction(ctx, agent, capTokens, measure, options);
    if (after.effectiveTokens !== null && after.effectiveTokens < capTokens) {
      resetDelegationBudgetState(session);
      return {
        action: "native-compacted",
        stage: "idle",
        measure: after,
        injected: false,
        reason: "原生压缩后实测 " + after.effectiveTokens + " < cap " + capTokens + "（" + after.source + "，取 "
          + (after.effectiveBasis ?? "unknown") + "）",
        message: null,
      };
    }
    const measurementChanged =
      after.projectedTokens !== measure.projectedTokens || after.actualPressureTokens !== measure.actualPressureTokens;
    const reason =
      "原生压缩后实测 " + String(after.effectiveTokens) + " 仍 ≥ cap " + capTokens + "（" + after.source + "，取 "
      + String(after.effectiveBasis) + "；"
      + (measurementChanged ? "宿主已有新测量但仍超标" : "压缩返回后测量没有变化（压缩未生效或阈值不够）")
      + "）；" + plan.note;
    budgetStates.set(session, {
      stage: "blocked",
      epoch,
      capTokens,
      modelRequests: st.modelRequests,
      nativeAttemptEpoch: epoch,
      reason,
      updatedAt: Date.now(),
    });
    return { action: "native-failed", stage: "blocked", measure: after, injected: false, reason, message: null };
  }

  // ② model-request（外部 ACP）：追加**一次正常模型输入**请模型自己 compress
  if (provider.mode === "model-request") {
    if (st.stage === "requested" && stateMatches(st, capTokens, epoch)) {
      return {
        action: "none",
        stage: "requested",
        measure,
        injected: false,
        reason: "同压力阶段已注入过压缩请求（第 " + st.modelRequests + " 次），不重复注入",
        message: null,
      };
    }
    if (st.modelRequests >= maxModelRequests) {
      const reason =
        "已注入 " + st.modelRequests + " 次压缩请求，实测输入仍 ≥ cap " + capTokens + "；"
        + "停止继续注入（防止无限 prompt 循环），需人工处理：" + plan.note;
      budgetStates.set(session, {
        stage: "blocked",
        epoch,
        capTokens,
        modelRequests: st.modelRequests,
        nativeAttemptEpoch: st.nativeAttemptEpoch,
        reason,
        updatedAt: Date.now(),
      });
      return { action: "blocked", stage: "blocked", measure, injected: false, reason, message: null };
    }
    const text = modelCompressionPrompt(provider) + PROMPT_TAIL;
    let message: any;
    try {
      message = createUserMessage({
        content: [{ type: "text", text }],
        source: { kind: DELEGATION_BUDGET_SOURCE } as any,
      });
    } catch (error) {
      const reason = "构造压缩请求消息失败：" + String((error as any)?.message ?? error);
      return { action: "blocked", stage: st.stage, measure, injected: false, reason, message: null };
    }
    budgetStates.set(session, {
      stage: "requested",
      epoch,
      capTokens,
      modelRequests: st.modelRequests + 1,
      nativeAttemptEpoch: st.nativeAttemptEpoch,
      reason: "已注入压缩请求（第 " + (st.modelRequests + 1) + " 次），等待实测输入下降",
      updatedAt: Date.now(),
    });
    return {
      action: "requested",
      stage: "requested",
      measure,
      injected: true,
      reason:
        "已追加 1 次正常模型输入，请 " + provider.label + " 整理已完成内容并保留目标/待办/证据；"
        + "状态=requested（未完成），以下一次实测输入 < cap 为解除条件",
      message,
    };
  }

  // ③ unavailable：没有可用实现 → 明确错误，绝不启动子代理/不冒充完成
  const reason =
    "压缩方式不可用（provider=" + provider.id + "）：" + provider.reason + "；" + plan.note;
  budgetStates.set(session, {
    stage: "blocked",
    epoch,
    capTokens,
    modelRequests: st.modelRequests,
    nativeAttemptEpoch: st.nativeAttemptEpoch,
    reason,
    updatedAt: Date.now(),
  });
  return { action: "blocked", stage: "blocked", measure, injected: false, reason, message: null };
}

/**
 * 注册 pre-step 自动检查（waterfall）。**先 await next() 再检查**：
 * 宿主的 compaction-basic 自己也在 agent/pre-step 里压一次，等它跑完再测量，
 * 「已被原生压过」就不会被我们重复压第二次。
 *
 * 返回值：撤销函数（调用方放进 ctx.effect）。
 */
export function registerDelegationBudgetGate(
  ctx: any,
  options: AutoBudgetOptions & { logger?: { info?: (...a: unknown[]) => void; warn?: (...a: unknown[]) => void } } = {},
): () => void {
  if (typeof ctx?.on !== "function") return () => {};
  const logger = options.logger ?? (() => {
    try {
      return ctx?.logger;
    } catch {
      return undefined;
    }
  })();

  const handler = async (payload: any, next?: any) => {
    // 每次 pre-step 都读当前 volatile 快照（enabled / cap / autoCompact / maxModelRequests）：
    // 挂载时固定会让 hook 与 delegate 准入各持一份旧值——同一配置两个真值，热更新后互相矛盾。
    const live = options.readBudget?.();
    const capTokens = options.capTokens ?? live?.capTokens ?? DEFAULT_DELEGATION_CONTEXT_CAP;
    let decision: any;
    try {
      decision = typeof next === "function" ? await next() : undefined;
    } catch (error) {
      // 下游（原生压缩等）的错误原样上抛，绝不吞掉
      throw error;
    }
    // 明确关闭（enabled=false）或只保留准入闸门（autoCompact=false）→ 本步不 auto 也不 gate：
    // 先清掉本会话旧结论，绝不留下旧的 250K 状态继续挡委派。
    if (live && (!live.enabled || !live.autoCompact)) {
      try {
        resetDelegationBudgetState(sessionOf(payload?.agent));
      } catch {
        // 状态清理失败不影响本步
      }
      return decision;
    }
    try {
      const outcome = await runAutoBudgetCheck(ctx, payload, {
        ...options,
        capTokens,
        maxModelRequests: options.maxModelRequests ?? live?.maxModelRequests,
      });
      if (outcome.action !== "none" && outcome.action !== "under-cap" && outcome.action !== "child-session") {
        // **绝不解构 logger 的方法**：cordis 的 LoggerService 把 info/warn/error/debug 定义成
        // `function (...args) { return this()[type](...args) }`（cordis/lib/index.js:1227），
        // 靠 `this()` 取子 logger。一旦 `const log = logger.info` 把方法摘下来，
        // 调用时 this 就成了 undefined → `TypeError: this is not a function`，
        // 而这个 TypeError 会一路冒到宿主，把整轮对话打成「本轮运行失败」。
        const text = "[cohub context-budget] " + outcome.action + "：" + outcome.reason;
        if (outcome.stage === "blocked") logger?.warn?.(text);
        else logger?.info?.(text);
      }
      if (!outcome.injected || !outcome.message) return decision;
      // 无法确知消息列表时宁可不注入：宁可少做，也不能破坏上游决策结构。
      const base = Array.isArray(decision?.messages)
        ? decision.messages
        : decision?.kind === "enter" && Array.isArray(decision.messages)
          ? decision.messages
          : Array.isArray(payload?.messages)
            ? payload.messages
            : null;
      if (base === null) return decision;
      if (decision?.kind === "reject") return decision;
      return { ...(decision ?? {}), kind: "enter", messages: [...base, outcome.message] };
    } catch (error) {
      // **不吞异常**：自动检查失败时若无法证明「当前输入 < cap」，就必须让本步失败，
      // 绝不允许「悄悄忽略后照常放行超额委派」。只有实测明确低于 cap 才允许继续本步。
      let proven: number | null = null;
      try {
        proven = measureContextBudget(ctx, payload?.agent, capTokens).effectiveTokens;
      } catch {
        proven = null;
      }
      if (proven !== null && payload?.agent && proven >= capTokens) {
        try {
          const session = sessionOf(payload?.agent);
          if (session && typeof session === "object") {
            budgetStates.set(session, {
              stage: "blocked",
              epoch: pressureEpochOf(proven, capTokens),
              capTokens,
              modelRequests: 0,
              nativeAttemptEpoch: -1,
              reason: "自动预算检查异常（" + String((error as any)?.message ?? error) + "），已 fail-closed 拦住委派",
              updatedAt: Date.now(),
            });
          }
        } catch {
          // 状态写入失败也不能放过：下面照常上抛
        }
      }
      logger?.warn?.("[cohub context-budget] 自动检查异常：" + String((error as any)?.message ?? error));
      if (proven === null || proven >= capTokens) throw error;
      return decision;
    }
  };

  const off = ctx.on("agent/pre-step" as any, handler);
  return () => {
    try {
      if (typeof off === "function") off();
    } catch {
      // 卸载期异常不冒泡
    }
  };
}
