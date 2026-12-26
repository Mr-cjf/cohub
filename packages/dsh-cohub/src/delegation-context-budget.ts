// src/delegation-context-budget.ts —— 委派前统一准入（上下文预算上限）
//
// 目标：主会话（父 agent）的**当前输入规模**达到 cap 时，无论从哪个入口
//   （delegate 单发 / delegate_batch 批发 / 前台 / 后台），spawn 子代理前统一过一道准入闸门。
//
// 超限时拒绝委派，并提供手动整理、会话交接和配置选项。
//
// 硬约束（逐条对应真机契约，违反即错）：
// 1) 测量只认「当前输入」：tokenMeter.contextPressure(session) 的真实字段是 `pressureTokens`
//    （最近一次真实 wire 输入，含 cached）与 `projectedTokens`（surface 变化后宿主给出的**当前**
//    输入投影）；有效值 = **projectedTokens 优先**，缺失才退回 pressureTokens。
//    **绝不把两者取 max**：本地压缩后 pressureTokens 会一直停在旧的 500K（它不是当前输入），
//    取 max 会让闸门在压缩生效后永久 blocked。**绝不累加 tokenUsage / last.buckets**。
//    兼容旧形状：contextPressure 缺失时退回 measure(session, header).totalTokens（混合估算，
//    来源如实标注），再退回 sessionProjections 的 contextPressure 投影。三者全无 → null。
// 2) 闸门 fail-closed 的边界：测量成功且 ≥ cap → 拒绝 spawn；测量失败（null）→ **保守放行**
//    并在 reason 里说明「输入未知」，绝不把 unknown 当 0，也不把所有请求都拒。
// 3) 完全不改变用户的 sandbox / approval：只是在 spawn 之前做准入判断，不改工具权限。

import { readPressureTokens } from "./compact-confirmation.ts";

/** 默认预算上限：250000 tokens。 */
export const DEFAULT_DELEGATION_CONTEXT_CAP = 250_000;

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
 *
 * 旧配置里遗留的 `autoCompact` / `maxModelRequests` 键被**忽略**（自动压缩已移除）。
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
}

/**
 * 配置解析（最小 config 项，见 index.ts 的 delegationContextBudget）。
 * 缺省即 250000；非法值退回缺省，绝不因为配置错就让闸门失效。
 */
export function resolveDelegationContextBudget(raw: unknown): ResolvedDelegationBudget {
  const obj = raw !== null && typeof raw === "object" ? (raw as Record<string, any>) : {};
  const capRaw = Number(obj.capTokens);
  const capTokens = Number.isFinite(capRaw) && capRaw > 0 ? Math.floor(capRaw) : DEFAULT_DELEGATION_CONTEXT_CAP;
  return {
    enabled: obj.enabled !== false,
    capTokens,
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

/** 目标 agent 自己的 ctx（最可信证据），拿不到就 undefined（不退根 ctx 去替别人测量）。 */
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
export function measureContextBudget(ctx: any, agent: any): ContextBudgetMeasure {
  const session = sessionOf(agent);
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
    source,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// 委派准入（delegate / delegate_batch 共用唯一入口）
// ───────────────────────────────────────────────────────────────────────────

export type DelegationBudgetCode = "under-cap" | "unknown-measure" | "no-session" | "over-cap-blocked";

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

/**
 * 统一准入：**在 startSubagentRun 之前、任何 job 创建之前**调用。
 *
 *   - 无会话 / 未知测量 → 放行（reason 写明「未知」，绝不把 unknown 当 0，也不一律拒绝）；
 *   - < cap → 放行；
 *   - ≥ cap → 拒绝，并给出准确数字与**手动**出口（/compact、新建会话交接、调高 cap 或关闭闸门）。
 *
 * 这里**不做任何压缩动作**，也不依赖任何自动压缩状态。
 */
export function assertDelegationBudget(ctx: any, agent: any, options: AdmissionOptions = {}): DelegationAdmission {
  const capTokens = options.capTokens ?? DEFAULT_DELEGATION_CONTEXT_CAP;
  const session = sessionOf(agent);
  const measure = options.measure ?? measureContextBudget(ctx, agent);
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
      reason: "当前输入规模未知（" + measure.source + "），放行委派。",
      measure,
    };
  }

  if (measured < capTokens) {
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

  return {
    allowed: false,
    code: "over-cap-blocked",
    capTokens,
    measuredTokens: measured,
    source: measure.source,
    reason:
      "当前输入 " + measured + " tokens 达到委派上限 " + capTokens + " tokens（" + measure.source + "）。"
      + "请手动执行 /compact 后重试，或新建会话并交接。"
      + "也可调高 delegationContextBudget.capTokens，或将 delegationContextBudget.enabled 设为 false 关闭准入检查。",
    measure,
  };
}
