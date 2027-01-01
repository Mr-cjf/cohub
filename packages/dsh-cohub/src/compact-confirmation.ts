// src/compact-confirmation.ts —— DSH 专用「上下文压缩确认」宿主侧状态机 + 桥接
//
// 设计边界（与 .rules/06、explorer 接口报告一致，勿擅自扩大）：
// 1) 不拦截原生 auto 压缩：BasicCompactionConfig 的 auto 路径在 compaction-basic 自己的
//    agent/pre-step 监听器内执行（waterfall 首注册者包裹后续），插件装载更晚，只能在压缩
//    发生**之后**观察（compaction/start|summary|end|prune 是 log-only 事件）。overflow
//    恢复路径（agent/request-error）更是直接绕过阈值。因此这里只提供「观测 + 建议 + 手动
//    执行」，绝不阻塞 agent loop 等 UI 确认。
// 2) 数据全部取真实来源：pressureTokens 取宿主 tokenMeter / sessionProjections 的
//    contextPressure（provider 报告的最近一次 prompt 规模），thresholdTokens 取宿主
//    compaction 已配置的阈值；两者任一未知 → null，offer 置空（只保留手动入口），
//    绝不写死 272K、绝不伪造 contextWindow，也不用累计 usage 冒充当前压力。
// 3) 不为每次读取创建 model request：read/act 只读投影与状态，不触碰 llm。
// 4) 鉴权跟随当前 websession 权限：resolveSession(sessionId) 由宿主侧提供（真实会话归属
//    校验），插件不接受模型自报 agent/session 作为授权依据；解析失败 → act 返回 error。
// 5) compact 执行时再验 nonce + idle + 单次锁，并调用真实的 compaction 服务
//    （ctx.compaction.compactNow(agent, signal, commandId)），不写日志伪装、不发模型消息。
// 6) RPC 命名：Typert Gateway 的 wire 是「命名空间/方法」两段式（client 侧唯一写法
//    ctx.remote.call("namespace/method")）。本服务命名空间与 Cordis 服务键同为
//    cohub.compactConfirm，wire 端点即 cohub.compactConfirm/read 与
//    cohub.compactConfirm/act。注册走 @deepseek-ai/dsh-typert-protocol 的**真实公开 API**：
//    TypertRemoteService 基类（把自己的服务键绑到 Gateway 命名空间）+ Remote 装饰器
//    marker（标记 direct 调用，见文件末尾 CompactConfirmRemoteService）；
//    client 侧不再用点号路径或 ctx.remote.<service>.<method>() 这类伪嵌套。

import type { Context } from "@deepseek-ai/cordis";
import { Remote, RemoteError, TypertRemoteService, type RemoteInvocation } from "@deepseek-ai/dsh-typert-protocol";
import {
  resolveCompactProvider,
  unavailableProvider,
  modelCompressionPrompt,
  type CompactProviderDescriptor,
} from "./compact-confirm-provider.ts";
import { probeHostCompactionVersion } from "./host-compaction-version.ts";

/** 服务 Cordis 键 = wire 命名空间。 */
export const COMPACT_CONFIRM_SERVICE_KEY = "cohub.compactConfirm";
/** wire 命名空间（Gateway 端点前缀）。 */
export const COMPACT_CONFIRM_NAMESPACE = COMPACT_CONFIRM_SERVICE_KEY;
/** 读快照 wire 端点（client → host）。 */
export const COMPACT_CONFIRM_READ_METHOD = COMPACT_CONFIRM_NAMESPACE + "/read";
/** 执行动作 wire 端点（client → host）。 */
export const COMPACT_CONFIRM_ACT_METHOD = COMPACT_CONFIRM_NAMESPACE + "/act";

/** 会话视图：由宿主适配层（真实 tokenMeter / 投影 / compaction 配置）提供。 */
export interface CompactConfirmView {
  /** 真实会话（宿主鉴权后解析），null/抛错 = 无权限或会话不存在。 */
  sessionId: string;
  /** agent 是否空闲（compactNow 准入条件）。 */
  idle: boolean;
  /** provider 报告的最近一次 prompt 规模；未知 = null。 */
  pressureTokens: number | null;
  /** 宿主已配置的压缩阈值（BasicCompactionConfig.thresholdTokens）；未知 = null。 */
  thresholdTokens: number | null;
  /** 模型预算（仅供展示，不参与阈值推导）；未知 = null。 */
  contextWindow?: number | null;
}

export type CompactConfirmAction = "claim" | "dismiss" | "compact" | "handoff";

export interface CompactConfirmOffer {
  /** 建议动作：有可信摘要来源时可直接 handoff，否则先压缩。 */
  recommended: "compact" | "handoff";
  pressureTokens: number;
  thresholdTokens: number;
  /** 已用预算占比（pressureTokens / thresholdTokens），仅供 UI 展示。 */
  ratio: number;
}

export interface CompactConfirmSnapshot {
  sessionId: string;
  epoch: number;
  nonce: string;
  /** 本会话真正可用的压缩方式（native / billion-context / unavailable），含指纹。 */
  provider: CompactProviderDescriptor;
  idle: boolean;
  offer: CompactConfirmOffer | null;
  pressureTokens: number | null;
  thresholdTokens: number | null;
  /** 附加：模型预算（如实透出；未提供 = null，绝不伪造）。 */
  contextWindow?: number | null;
  /** 附加（非契约必需）：本 epoch 是否应自动弹一次；null 数据时永远 false。 */
  autoPrompt?: boolean;
  /** 附加：offer 为空的原因，便于 client 决定是否渲染手动入口。 */
  reason?: "ok" | "no-pressure" | "threshold-unknown" | "pressure-unknown" | "busy" | "dismissed" | "auto-compacted";
  /** 附加：鉴权/数据失败时的中文说明（offer 仍为 null）。 */
  message?: string;
}

export interface CompactConfirmActionResult {
  kind: "ok" | "busy" | "stale" | "error";
  text?: string;
  message?: string;
  nonce?: string;
  epoch?: number;
  /** handoff 且宿主无可信摘要：需要前端追加一次正常 prompt 才能生成。 */
  requiresGeneration?: boolean;
  capability?: string;
  /** handoff 草稿的可信来源标注（如 "compaction-summary"）。 */
  source?: string;
  /**
   * 非 direct 压缩方式的操作类型。billion-context 分支返回
   * "request-model-compression"：**只是待前端显式确认的压缩请求**，未执行压缩。
   */
  operation?: "request-model-compression";
  /** 本动作所用的压缩方式 id（跨实现不 fallback）。 */
  providerId?: string;
  /** provider=mode=model-request 时给模型的短提示词（范围/摘要必须由模型提供）。 */
  prompt?: string;
  /** 未验证状态：pending=等前端确认后由下一包发送；绝不谎报完成。 */
  status?: "pending" | "unverified";
}

export interface CompactConfirmDeps {
  /** 读真实会话视图（含鉴权）；不可用/无权限时抛错。 */
  view(sessionId: string): CompactConfirmView;
  /** 真实压缩：必须落到 ctx.compaction.compactNow(agent, signal, commandId)。 */
  compact(sessionId: string, commandId: string, signal?: AbortSignal): Promise<{ ok: boolean; message?: string }>;
  /** 可信摘要/结构化历史草稿（可选）。返回 null 表示宿主没有可信素材。 */
  summarize?(sessionId: string): { text: string; source: string } | null;
  /**
   * 压缩方式解析（可选）。缺省视为 native/direct 以兼容旧调用方；真实安装总是注入
   * resolveCompactProvider 的结果。返回 unavailable 时 act(compact) 一律不落库、不调用。
   */
  provider?(sessionId: string): CompactProviderDescriptor;
}

interface SessionState {
  epoch: number;
  nonce: string;
  dismissedEpoch: number;
  autoCompactedEpoch: number;
  autoPromptedEpoch: number;
  inFlight: boolean;
  /** 原生 auto 压缩发生时的真实压力值：压力未变则持续抑制建议；null=不抑制。 */
  autoSuppressedAtPressure: number | null;
  lastView: CompactConfirmView | null;
  /** 最近一次解析到的压缩方式（每次 read/act 重新解析，不缓存）。 */
  provider: CompactProviderDescriptor | null;
  /** 路由指纹：与本次解析不一致 = 压缩方式切换 → 旧 nonce 立刻 stale。 */
  providerFingerprint: string;
}

export interface CompactConfirmServer {
  read(args: { sessionId: string }): CompactConfirmSnapshot;
  act(args: { sessionId: string; nonce: string; action: CompactConfirmAction }): Promise<CompactConfirmActionResult>;
  /** 宿主会话事件（compaction/*, request/header, llm/adapters-updated）。 */
  onSessionEvent(sessionId: string, event: { type: string; auto?: boolean }): void;
  /** 当前已有状态的 sessionId 列表（运维/测试用）。 */
  sessions(): string[];
  dispose(): void;
}

function isNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** 宿主压缩阈值公式分支：0.4.0 起压力预算不再扣 completion reservation。 */
export type CompactThresholdFormula = "0.4" | "legacy";

/**
 * BasicCompactionConfig 的**真实默认值**与兜底公式，按宿主版本分支（均取自宿主源码，不是猜）：
 *   · 0.4.0+：dsh-compaction-basic 0.4.0-rc.2 `lib/index.js:81` DEFAULT_THRESHOLD_RATIO=0.9、
 *     `:83` DEFAULT_HEADROOM_TOKENS=32768、`:87` DEFAULT_RETAIN_RATIO=0.16；阈值公式见
 *     `:248-250`：thresholdTokens = floor(min(W * thresholdRatio, W - headroomTokens))
 *     —— `reservedCompletionTokens` 只在 retainTail 的 retainTokens（`:256-262`）里参与，
 *     压力预算**不扣** completion reservation。
 *   · <0.4.0（engines 仍支持的 0.2.2-rc.1 / 0.3.0-rc.2 等旧宿主）：默认 0.8 / 65536，
 *     兜底公式从压力预算里扣 reservation：floor(min(W * ratio, W - reserved - headroom))。
 */
const HOST_FORMULA_DEFAULTS: Record<
  CompactThresholdFormula,
  { thresholdRatio: number; headroomTokens: number; deductReserved: boolean }
> = {
  "0.4": { thresholdRatio: 0.9, headroomTokens: 32768, deductReserved: false },
  legacy: { thresholdRatio: 0.8, headroomTokens: 65536, deductReserved: true },
};

/** retainRatio 默认值（宿主 0.4.0-rc.2 `lib/index.js:87`，记录备查，不参与阈值推导）。 */
const DEFAULT_RETAIN_RATIO = 0.16;

/** 版本号 → [major, minor, patch]；解析不了返回 null。 */
function parseVersionTuple(version: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(version.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), m[3] === undefined ? 0 : Number(m[3])];
}

/**
 * 宿主版本 → 阈值公式分支。
 * 口径：按 major.minor.patch 数值比较（**忽略 prerelease 后缀**），因此 0.4.0-alpha.1 /
 * 0.4.0-rc.1 / 0.4.0-rc.2 都算 0.4.0 新公式（0.4.0-rc.2 实测见 lib/index.js:248-250）；
 * < 0.4.0 走 legacy；读不到版本（null / 解析不了）默认按 0.4 新公式。
 */
export function compactThresholdFormulaFor(version: string | null | undefined): CompactThresholdFormula {
  if (typeof version !== "string" || version.length === 0) return "0.4";
  const tuple = parseVersionTuple(version);
  if (!tuple) return "0.4";
  const [major, minor] = tuple;
  if (major === 0 && minor < 4) return "legacy";
  return "0.4";
}

/** 当前宿主进程的公式分支（包版本是进程生命周期常量：首次探测后缓存）。 */
let hostFormulaCache: CompactThresholdFormula | null = null;
function hostFormula(): CompactThresholdFormula {
  if (hostFormulaCache === null) hostFormulaCache = compactThresholdFormulaFor(probeHostCompactionVersion());
  return hostFormulaCache;
}

/** 从基本配置里挑某个 model 的 thresholdRatio（modelPolicies 精确键优先，其次顶层，最后用本分支默认值）。 */
function pickThresholdRatio(cfg: any, modelKey: string | null, fallback: number): number | null {
  const policies: any[] = Array.isArray(cfg?.modelPolicies) ? cfg.modelPolicies : [];
  if (modelKey) {
    for (const p of policies) {
      if (!p || typeof p !== "object") continue;
      const exact = p.model === modelKey || p.provider + "/" + p.model === modelKey;
      if (exact && isNumber(p.thresholdRatio)) return p.thresholdRatio;
    }
  }
  if (isNumber(cfg?.thresholdRatio)) return cfg.thresholdRatio;
  // 顶层未声明 = 宿主源码默认（0.4.0+ 是 0.9、旧宿主是 0.8，见 HOST_FORMULA_DEFAULTS）。
  return fallback;
}

/** 同上，挑 headroomTokens（policy 覆盖 > 顶层 > 本分支源码默认：0.4.0+ 是 32768、旧宿主是 65536）。 */
function pickHeadroom(cfg: any, modelKey: string | null, fallback: number): number {
  const policies: any[] = Array.isArray(cfg?.modelPolicies) ? cfg.modelPolicies : [];
  if (modelKey) {
    for (const p of policies) {
      if (!p || typeof p !== "object") continue;
      const exact = p.model === modelKey || p.provider + "/" + p.model === modelKey;
      if (exact && isNumber(p.headroomTokens) && p.headroomTokens >= 0) return Math.floor(p.headroomTokens);
    }
  }
  if (isNumber(cfg?.headroomTokens) && cfg.headroomTokens >= 0) return Math.floor(cfg.headroomTokens);
  return fallback;
}

/** 已解析 spec 的现成阈值（宿主 resolveCompactSpec 的产物，最可信，不需要重算）。 */
function readResolvedThreshold(holder: any): number | null {
  const shapes = [holder, holder?.spec, holder?.resolvedSpec, holder?.resolved, holder?.target, holder?.current];
  for (const c of shapes) {
    if (!c || typeof c !== "object") continue;
    const t = (c as any).thresholdTokens;
    if (isNumber(t) && t > 0) return Math.floor(t);
  }
  return null;
}

/**
 * 真实 completion 保留量（reservedCompletionTokens）：取自**当前请求 header**，与宿主
 * resolveCompactSpec 同源：
 *   reserved = header.config.maxTokens ?? header.modelInfo.defaultMaxTokens ?? 0
 * header 拿不到（undefined/null）→ **null = 未知**，调用方不得据此给出精确阈值。
 * 绝不拿压缩器（summarizer）自己的 maxTokens 冒充上界 —— 那是摘要请求的输出预算。
 */
export function readReservedCompletionTokens(header: unknown): number | null {
  if (!header || typeof header !== "object") return null;
  const h = header as any;
  let config: any;
  let modelInfo: any;
  try {
    config = h.config;
    modelInfo = h.modelInfo ?? h.config?.modelInfo;
  } catch {
    return null;
  }
  if (isNumber(config?.maxTokens) && config.maxTokens >= 0) return Math.floor(config.maxTokens);
  if (isNumber(modelInfo?.defaultMaxTokens) && modelInfo.defaultMaxTokens >= 0) return Math.floor(modelInfo.defaultMaxTokens);
  // header 在、但两处都未声明：按契约取值 0（宿主公式同口径），不是猜测。
  return 0;
}

/**
 * 真实阈值读取（**不再猜**）：
 * 1) 优先取宿主 compaction 服务上**已解析 spec** 的 thresholdTokens（第一优先，路径不变）；
 * 2) 否则按宿主 dsh-compaction-basic 的真实公式重算，公式随宿主版本分支（见 HOST_FORMULA_DEFAULTS）：
 *      0.4.0+（lib/index.js:248-250）: floor(min(W * thresholdRatio, W - headroomTokens))
 *        —— 压力预算**不扣** completion reservation；
 *      < 0.4.0 旧宿主:             floor(min(W * thresholdRatio, W - reserved - headroomTokens))
 *    其中 W = 宿主已解析的 contextWindow。旧宿主公式的 reservedCompletionTokens **必须**来自当前
 *    请求 header（见 {@link readReservedCompletionTokens}），拿不到就返回 null —— 绝不用压缩器
 *    maxTokens 或任何错误字段给出「精确」阈值；0.4.0+ 与 reservation 无关，不因其缺失而放弃。
 *    版本探测见 {@link probeHostCompactionVersion}：读不到宿主版本时按 0.4 新公式兜底。
 */
export function readHostThreshold(
  compaction: unknown,
  modelKey?: string | null,
  contextWindow?: number | null,
  reservedCompletionTokens?: number | null,
  formula?: CompactThresholdFormula,
): number | null {
  const svc: any = compaction;
  if (!svc) return null;
  const candidates: unknown[] = [];
  try {
    if (svc.config !== undefined && typeof svc.config?.get === "function") candidates.push(svc.config.get());
    candidates.push(svc.config, svc.policy, svc.target, svc.spec, svc.resolvedSpec);
    const targets = svc.config?.targets ?? svc.targets;
    if (targets && typeof targets === "object") {
      if (modelKey && targets[modelKey]) candidates.push(targets[modelKey]);
      for (const k of Object.keys(targets)) candidates.push(targets[k]);
    }
  } catch {
    return null;
  }
  // 1) 宿主已经算好的阈值
  for (const c of candidates) {
    const resolved = readResolvedThreshold(c);
    if (resolved !== null) return resolved;
  }
  // 2) 用真实公式重算：W 必须已知；旧宿主公式还要真实 reservation
  const W = isNumber(contextWindow) && (contextWindow as number) > 0 ? Math.floor(contextWindow as number) : null;
  if (W === null) return null;
  const shape: CompactThresholdFormula = formula ?? hostFormula();
  const defaults = HOST_FORMULA_DEFAULTS[shape];
  const reserved =
    isNumber(reservedCompletionTokens) && (reservedCompletionTokens as number) >= 0
      ? Math.floor(reservedCompletionTokens as number)
      : null;
  // 旧宿主（<0.4.0）的压力预算扣 reservation：拿不到真实 reservation 就不给「精确」阈值；
  // 0.4.0+ 的压力预算 = W - headroom，与 reservation 无关（宿主源码同口径）。
  if (defaults.deductReserved && reserved === null) return null;
  for (const c of candidates) {
    if (!c || typeof c !== "object") continue;
    const cfg = c as any;
    const ratio = pickThresholdRatio(cfg, modelKey ?? null, defaults.thresholdRatio);
    if (ratio === null || ratio <= 0) continue;
    const headroom = pickHeadroom(cfg, modelKey ?? null, defaults.headroomTokens);
    const budgetBound = defaults.deductReserved ? W - (reserved ?? 0) - headroom : W - headroom;
    if (budgetBound <= 0) continue;
    const ratioBound = W * ratio;
    return Math.floor(Math.min(ratioBound, budgetBound));
  }
  return null;
}

/**
 * 从 tokenMeter / 投影里取压力：只认 provider 报告的真实值，绝不累加 usage。
 * 真实签名是 `measure(session, header)`（header 携带本次路由的模型与预算元数据）；
 * 也兼容旧形状 measure(session) 与 projections 结构
 * `values.contextPressure.val.pressureTokens`（session_projcache 里实测的 v5 形状）。
 */
export function readPressureTokens(tokenMeter: unknown, session: unknown, header?: unknown): number | null {
  const meter: any = tokenMeter;
  if (!meter) return null;
  const pick = (v: any): number | null => {
    if (!v || typeof v !== "object") return null;
    // v5 投影把真实值放在 val 里；旧版本直接摊平。
    const holders = [v.contextPressure?.val, v.contextPressure, v.val, v.tokens, v];
    for (const h of holders) {
      const p = h?.pressureTokens;
      if (isNumber(p) && p >= 0) return Math.floor(p);
    }
    return null;
  };
  const shapes = ["measure", "contextPressure", "tokenUsage"];
  for (const name of shapes) {
    const fn = meter[name];
    if (typeof fn !== "function") continue;
    const argSets: unknown[][] = header === undefined ? [[session]] : [[session, header], [session]];
    for (const args of argSets) {
      try {
        const p = pick(fn.apply(meter, args));
        if (p !== null) return p;
      } catch {
        // 该方法形状不适用于当前宿主版本：继续试下一个，不抛。
      }
    }
  }
  return null;
}

export function createCompactConfirmServer(deps: CompactConfirmDeps): CompactConfirmServer {
  const states = new Map<string, SessionState>();
  let disposed = false;

  // 旧调用方（未注入 provider）语义：按原生直连处理，不改变既有行为；真实安装总会注入。
  const LEGACY_NATIVE_PROVIDER = {
    id: "native",
    label: "原生压缩（未注入 provider 解析器）",
    mode: "direct",
    available: true,
    reason: "调用方未提供压缩方式解析器，按原生直连处理",
    confidence: "low",
    scope: "none",
    fingerprint: "native|direct|none|-|0|0|0|0|0",
    evidence: { serviceName: null, scope: "none" },
  } as CompactProviderDescriptor;

  function ensure(sessionId: string): SessionState {
    let st = states.get(sessionId);
    if (!st) {
      st = {
        epoch: 1,
        nonce: "",
        dismissedEpoch: 0,
        autoCompactedEpoch: 0,
        autoPromptedEpoch: 0,
        inFlight: false,
        autoSuppressedAtPressure: null,
        lastView: null,
        provider: null,
        providerFingerprint: "",
      };
      st.nonce = bump(st, 0);
      states.set(sessionId, st);
    }
    return st;
  }

  // nonce 同时绑定 epoch 与序号：entry 变化 → 旧 nonce 立刻 stale。
  function bump(st: SessionState, epochDelta: number): string {
    st.epoch += epochDelta;
    return "e" + st.epoch + "-" + Math.random().toString(36).slice(2, 10);
  }

  /** 每次 read/act 都重新解析：不缓存跨调用结果，避免点击时用到过期路由。 */
  function providerFor(sessionId: string): CompactProviderDescriptor {
    try {
      const resolved = deps.provider?.(sessionId);
      if (resolved) return resolved;
    } catch (error) {
      return unavailableProvider("压缩方式解析失败：" + String((error as any)?.message ?? error));
    }
    return LEGACY_NATIVE_PROVIDER;
  }

  /** 指纹变化 = 实现了切换：epoch 前进，旧 nonce 立刻失效。返回是否发生切换。 */
  function syncProvider(st: SessionState, provider: CompactProviderDescriptor): boolean {
    const switched = st.providerFingerprint !== provider.fingerprint;
    if (switched) {
      st.providerFingerprint = provider.fingerprint;
      st.nonce = bump(st, 1);
    }
    st.provider = provider;
    return switched;
  }

  function snapshot(
    sessionId: string,
    provider: CompactProviderDescriptor,
    view: CompactConfirmView | null,
    message?: string,
  ): CompactConfirmSnapshot {
    const st = ensure(sessionId);
    const pressureTokens = isNumber(view?.pressureTokens) ? view!.pressureTokens! : null;
    const thresholdTokens = isNumber(view?.thresholdTokens) && view!.thresholdTokens! > 0 ? view!.thresholdTokens! : null;
    const idle = view?.idle === true;
    const base: CompactConfirmSnapshot = {
      sessionId,
      epoch: st.epoch,
      nonce: st.nonce,
      provider,
      idle,
      offer: null,
      pressureTokens,
      thresholdTokens,
      contextWindow: isNumber(view?.contextWindow) ? (view!.contextWindow as number) : null,
    };
    if (message) base.message = message;
    if (!view) {
      base.reason = "pressure-unknown";
      base.autoPrompt = false;
      return base;
    }
    if (st.inFlight) {
      base.reason = "busy";
      base.autoPrompt = false;
      return base;
    }
    if (pressureTokens === null) {
      base.reason = "pressure-unknown";
      base.autoPrompt = false;
      return base;
    }
    if (thresholdTokens === null) {
      // 阈值未知：只保留手动入口，绝不猜预算。
      base.reason = "threshold-unknown";
      base.autoPrompt = false;
      return base;
    }
    if (pressureTokens < thresholdTokens) {
      base.reason = "no-pressure";
      base.autoPrompt = false;
      return base;
    }
    if (st.dismissedEpoch === st.epoch) {
      base.reason = "dismissed";
      base.autoPrompt = false;
      return base;
    }
    if (st.autoSuppressedAtPressure !== null && st.autoSuppressedAtPressure === pressureTokens) {
      // 原生 auto 已在本阶段压缩过：清掉旧建议，不再弹。
      base.reason = "auto-compacted";
      base.autoPrompt = false;
      return base;
    }
    base.reason = "ok";
    base.offer = {
      recommended: deps.summarize?.(sessionId) ? "handoff" : "compact",
      pressureTokens,
      thresholdTokens,
      ratio: Math.min(1, pressureTokens / thresholdTokens),
    };
    base.autoPrompt = idle && st.autoPromptedEpoch !== st.epoch;
    return base;
  }

  return {
    read(args) {
      const sessionId = String(args?.sessionId ?? "");
      const st = ensure(sessionId);
      const provider = providerFor(sessionId);
      if (disposed) {
        return {
          sessionId,
          epoch: st.epoch,
          nonce: st.nonce,
          provider: unavailableProvider("服务已卸载"),
          idle: false,
          offer: null,
          pressureTokens: null,
          thresholdTokens: null,
          reason: "busy",
          message: "服务已卸载",
        };
      }
      // 先同步路由：切换 → epoch 前进、旧 nonce 失效（快照与 nonce 永远同源）。
      syncProvider(st, provider);
      let view: CompactConfirmView | null = null;
      try {
        view = deps.view(sessionId);
      } catch (error) {
        return snapshot(sessionId, provider, null, "无权限或会话不可用：" + String((error as any)?.message ?? error));
      }
      st.lastView = view;
      return snapshot(sessionId, provider, view);
    },

    async act(args) {
      const sessionId = String(args?.sessionId ?? "");
      const st = ensure(sessionId);
      const action = args?.action;
      if (disposed) return { kind: "error", message: "服务已卸载", epoch: st.epoch };
      if (action !== "claim" && action !== "dismiss" && action !== "compact" && action !== "handoff") {
        return { kind: "error", message: "未知动作：" + String(action), epoch: st.epoch };
      }
      // 点击前重新解析压缩方式：provider 切换（含 verdict / 服务可见性变化）→ 旧 nonce 直接 stale，
      // 绝不用旧路由执行，也绝不跨 provider 回退。
      const provider = providerFor(sessionId);
      if (syncProvider(st, provider)) {
        return {
          kind: "stale",
          message: "压缩方式已变更（当前：" + provider.label + "），请重新读取后再操作",
          providerId: provider.id,
          nonce: st.nonce,
          epoch: st.epoch,
        };
      }
      // compact 也要验 nonce；claim/dismiss/handoff 同理（防跨 epoch 操作旧弹窗）。
      if (String(args?.nonce ?? "") !== st.nonce) {
        return { kind: "stale", message: "建议已失效（上下文或阶段已变化），请重新读取", nonce: st.nonce, epoch: st.epoch };
      }
      if (action === "compact" && st.inFlight) {
        return { kind: "busy", message: "已有压缩在进行中", nonce: st.nonce, epoch: st.epoch };
      }

      if (action === "claim") {
        st.autoPromptedEpoch = st.epoch;
        return { kind: "ok", text: "已接管该建议", nonce: st.nonce, epoch: st.epoch };
      }

      if (action === "dismiss") {
        st.dismissedEpoch = st.epoch;
        return { kind: "ok", text: "本轮不再提示", nonce: st.nonce, epoch: st.epoch };
      }

      if (action === "handoff") {
        let draft: { text: string; source: string } | null = null;
        try {
          draft = deps.summarize?.(sessionId) ?? null;
        } catch {
          draft = null;
        }
        if (draft && draft.text) {
          return { kind: "ok", text: draft.text, source: draft.source, nonce: st.nonce, epoch: st.epoch };
        }
        // 宿主没有可信摘要/结构化历史：明确要求生成，前端额外确认后走正常 prompt，
        // 绝不在这里伪造一份「已执行」的交接。
        return {
          kind: "ok",
          requiresGeneration: true,
          capability: "handoff-summary",
          message: "宿主没有可直接使用的可信摘要，需确认后生成交接",
          nonce: st.nonce,
          epoch: st.epoch,
        };
      }

      // action === "compact"：按本次解析到的压缩方式分流，失败不跨实现回退。
      if (!provider.available || provider.mode === "unavailable") {
        return {
          kind: "error",
          message: "当前没有可用的压缩方式：" + provider.reason,
          providerId: provider.id,
          capability: "compact-provider",
          nonce: st.nonce,
          epoch: st.epoch,
        };
      }
      if (provider.mode === "model-request") {
        // 外部策略接管（billion-context）：压缩只能由**模型**在后续请求里调 ACP compress。
        // 这里只「准备请求」：不调 compactNow、不发模型消息、不生成 mNNNN 范围与摘要，
        // 也不声称已压缩（status=pending，等前端另行明确确认，由下一包发送）。
        return {
          kind: "ok",
          operation: "request-model-compression",
          requiresGeneration: true,
          providerId: provider.id,
          prompt: modelCompressionPrompt(provider),
          status: "pending",
          message: "已准备压缩请求，需你在前端明确确认后才会发送；尚未执行压缩",
          nonce: st.nonce,
          epoch: st.epoch,
        };
      }

      // provider.mode === "direct"：执行前再读一次真实视图，非 idle 直接 busy（compactNow 准入要求）。
      let view: CompactConfirmView;
      try {
        view = deps.view(sessionId);
      } catch (error) {
        return { kind: "error", message: "无权限或会话不可用：" + String((error as any)?.message ?? error), providerId: provider.id, nonce: st.nonce, epoch: st.epoch };
      }
      st.lastView = view;
      if (view.idle !== true) {
        return { kind: "busy", message: "会话正在运行，压缩需要空闲", providerId: provider.id, nonce: st.nonce, epoch: st.epoch };
      }
      st.inFlight = true; // 单次锁：双击/并发第二发给 busy
      const commandId = "cohub-compact-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
      try {
        const result = await deps.compact(sessionId, commandId);
        if (!result?.ok) {
          return { kind: "error", message: result?.message ?? "压缩失败", providerId: provider.id, nonce: st.nonce, epoch: st.epoch };
        }
        // 压缩完成 = 阶段变化：epoch 前进，旧 nonce 一律失效，旧建议清空。
        st.nonce = bump(st, 1);
        st.autoCompactedEpoch = 0;
        st.autoSuppressedAtPressure = -1;
        return { kind: "ok", text: "已启动压缩", providerId: provider.id, nonce: st.nonce, epoch: st.epoch };
      } catch (error) {
        // 调用失败只报错，绝不换 provider 重试（跨实现回退会掩盖真实故障）。
        return { kind: "error", message: String((error as any)?.message ?? error), providerId: provider.id, nonce: st.nonce, epoch: st.epoch };
      } finally {
        st.inFlight = false;
      }
    },

    onSessionEvent(sessionId, event) {
      if (disposed || !sessionId) return;
      const type = String(event?.type ?? "");
      const st = states.get(String(sessionId));
      // 未建状态的 session 忽略：不同 session 的建议彻底隔离。
      if (!st) return;
      if (type.startsWith("compaction/")) {
        // 任何压缩阶段事件（含原生 auto 与手动）都终结旧建议。
        st.nonce = bump(st, 1);
        if (event.auto === true && type === "compaction/start") {
          st.autoCompactedEpoch = st.epoch;
          st.autoSuppressedAtPressure = isNumber(st.lastView?.pressureTokens) ? st.lastView!.pressureTokens! : -1;
        }
        return;
      }
      if (type === "request/header" || type === "llm/adapters-updated") {
        // 输入变化 / 模型预算变更：旧 nonce 失效（重新评估）。
        st.nonce = bump(st, 1);
      }
    },

    sessions() {
      return [...states.keys()];
    },

    dispose() {
      disposed = true;
      states.clear();
    },
  };
}

/**
 * 宿主桥接：把状态机接到真实宿主服务上（tokenMeter / sessionProjections / compaction）。
 * 只用可选通道取服务（ctx.reflect.get(..., false)），缺服务时退化到 null 数据（只手动入口），
 * 绝不因为宿主版本差异让插件挂载失败。尝试注册 Typert Remote 服务但 fail-soft；
 * 功能开关由调用方传入 enabled，每次 read/act 现读（缺省允许，仅用于直接构造的测试/内嵌场景）。
 */
export function installCompactConfirmation(ctx: any, options: {
  /** 每次 Remote read/act 调用时现读的开关；省略时始终允许（仅直接构造服务的测试 / 内嵌场景）。 */
  enabled?: () => boolean;
} = {}): {
  dispose(): void;
  server: CompactConfirmServer;
  /** 已注册的 Typert Remote 服务；ctx 不是真实 Cordis Context 时为 null（RPC 不可达）。 */
  service: CompactConfirmRemoteService | null;
} {
  // 单一取服务口径：先 reflect.get(name, false)（可选服务，缺失不抛），再退回属性访问。
  const reflectGet = (target: any, name: string): any => {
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
  };
  const get = (name: string): any => reflectGet(ctx, name);
  const tokenMeter = get("tokenMeter");
  const projections = get("sessionProjections");
  const agents = get("agents");

  // 目标 agent 自己的 ctx 是「有效路由」的最高一级证据；拿不到才退挂载行与根 ctx。
  const agentCtxOf = (sessionId: string): any => {
    if (typeof agents?.get !== "function") return undefined;
    try {
      const agent = agents.get(sessionId);
      return agent?.ctx ?? agent?.context ?? undefined;
    } catch {
      return undefined;
    }
  };
  const rootCtx = (() => {
    try {
      return ctx?.root ?? undefined;
    } catch {
      return undefined;
    }
  })();
  // preset entry 名只在确实拿到字符串时采用：不猜测、不从 env / 工具名推断启用状态。
  const presetEntryOf = (): string | null => {
    try {
      const name = ctx?.entry?.name ?? ctx?.entry?.id;
      return typeof name === "string" && name.length > 0 ? name : null;
    } catch {
      return null;
    }
  };
  // 压缩服务**只认目标 agent 自己的作用域**：agent 作用域没有 compaction 就是「本会话没有
  // 可用压缩服务」。mount（本插件挂载行）与 root（全局根）都不得替它压缩 —— resolver 与
  // execute 必须同口径，否则会出现「provider 说可用、执行时压的却是别人的会话」。
  const compactionServiceFor = (sessionId: string): any => {
    const agentCtx = agentCtxOf(sessionId);
    if (!agentCtx || typeof agentCtx !== "object") return undefined;
    return reflectGet(agentCtx, "compaction");
  };

  const deps: CompactConfirmDeps = {
    view(sessionId) {
      const agent = typeof agents?.get === "function" ? agents.get(sessionId) : undefined;
      const session = agent?.session ?? agent;
      // 鉴权：宿主 agents 注册表里查不到 → 不是本 websession 可见的会话，直接抛错。
      if (!agent && typeof agents?.get === "function") throw new Error("会话不存在或无权访问");
      const pressureProjection = (() => {
        try {
          const cp = projections?.snapshot?.(session)?.values?.contextPressure;
          // v5 投影把真实值放在 val 里；旧形状直接摊平 —— 两种都认。
          const val = (cp as any)?.val ?? cp;
          return {
            pressureTokens: isNumber((val as any)?.pressureTokens) ? Math.floor((val as any).pressureTokens) : null,
            contextWindow: isNumber((val as any)?.contextWindow) ? ((val as any).contextWindow as number) : null,
          };
        } catch {
          return { pressureTokens: null as number | null, contextWindow: null as number | null };
        }
      })();
      // request header 元数据（只读模型/预算字段，不含对话正文）：tokenMeter.measure 的真实第二参。
      const header = (() => {
        try {
          const a = agent as any;
          return a?.requestHeader ?? a?.session?.requestHeader ?? a?.header ?? undefined;
        } catch {
          return undefined;
        }
      })();
      const pressure = readPressureTokens(tokenMeter, session, header) ?? pressureProjection.pressureTokens;
      // W 只取真实来源：先投影（宿主已解析的 contextWindow），再 request header 元数据。
      const contextWindow =
        pressureProjection.contextWindow ??
        (isNumber((header as any)?.contextWindow) ? ((header as any).contextWindow as number) : null);
      // modelKey 供 modelPolicies 精确键匹配：真实 agent.model / header.model，取不到就是 null。
      const modelKey = (() => {
        const m = (agent as any)?.model ?? (header as any)?.model;
        return typeof m === "string" && m.length > 0 ? m : null;
      })();
      return {
        sessionId,
        idle: agent?.idle === true || agent?.status === "idle",
        pressureTokens: pressure,
        // reserved 只取当前请求 header（config.maxTokens ?? modelInfo.defaultMaxTokens ?? 0）；
        // 拿不到 header → null → readHostThreshold 不给精确阈值（只保留手动入口）。
        thresholdTokens: readHostThreshold(
          compactionServiceFor(sessionId),
          modelKey,
          contextWindow,
          readReservedCompletionTokens(header),
        ),
        contextWindow,
      };
    },
    // 动态解析压缩方式：**只探测目标 agent 自己的 ctx**，不回退挂载行 / 根 ctx
    // （有服务才叫可用；替没有服务的会话压缩是错的路由）。
    provider(sessionId) {
      const agentCtx = agentCtxOf(sessionId);
      return resolveCompactProvider({
        agent: agentCtx && typeof agentCtx === "object" ? (name: string) => reflectGet(agentCtx, name) : undefined,
        globals: globalThis as unknown as Record<string, any>,
        presetEntry: presetEntryOf(),
      });
    },
    async compact(sessionId, commandId, signal) {
      const agent = typeof agents?.get === "function" ? agents.get(sessionId) : undefined;
      if (!agent) throw new Error("会话不存在或无权访问");
      // 只压目标 agent：agent.ctx 解析失败即拒绝，绝不退回根 ctx / 挂载行去压别人的会话。
      const agentCtx = agentCtxOf(sessionId);
      if (!agentCtx || typeof agentCtx !== "object") {
        throw new Error("该会话没有可用的 agent 作用域（agent.ctx），拒绝在根 ctx 上代压其他会话");
      }
      const target = reflectGet(agentCtx, "compaction");
      if (typeof target?.compactNow !== "function") throw new Error("目标 agent 作用域未提供 compaction.compactNow");
      // 真实调用：与 /compact 人类命令同一个服务方法，不是字符串命令、不写假日志。
      const result = await target.compactNow(agent, signal, commandId);
      return { ok: true, message: result === null ? "没有可压缩的历史" : undefined };
    },
    summarize() {
      // 宿主没有对外暴露「可信结构化摘要」读取口（compaction/summary 是 log-only 事件），
      // 因此这里如实返回 null → act('handoff') 走 requiresGeneration 分支。
      return null;
    },
  };

  const server = createCompactConfirmServer(deps);

  // 真实 Remote 注册：TypertRemoteService 自带 typertRemote 绑定（命名空间 = 服务键
  // cohub.compactConfirm），Gateway 据此发现 cohub.compactConfirm/read 与 /act。
  // ctx 不是真实 Cordis Context（极简 stub / 嵌入式测试宿主）时构造会抛错：
  // fail-soft 只告警，状态机与既有 CLI 侧行为照常，绝不因 RPC 不可用拖垮插件挂载。
  let service: CompactConfirmRemoteService | null = null;
  try {
    // 与事件流共用同一个状态机；开关回调由调用方传入，在每次 read/act 时现读 volatile 配置。
    service = new CompactConfirmRemoteService(ctx, deps, {
      server,
      ...(typeof options?.enabled === "function" ? { enabled: options.enabled } : {}),
    });
  } catch (error) {
    try {
      ctx?.logger?.warn?.("cohub: 上下文压缩确认的 Remote 服务注册失败（RPC 不可达，仅保留状态机）", error);
    } catch {
      // 告警失败不影响插件挂载
    }
  }

  const off = typeof ctx?.on === "function"
    ? ctx.on("session/event", (session: any, event: any) => {
        try {
          server.onSessionEvent(String(session?.id ?? ""), { type: String(event?.type ?? ""), auto: event?.auto === true });
        } catch {
          // 观测失败绝不影响会话主流程
        }
      })
    : () => {};

  return {
    server,
    service,
    dispose() {
      try {
        off();
      } catch {
        // ignore
      }
      server.dispose();
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Typert Remote 服务（真实 Gateway 端点 cohub.compactConfirm/read|act）
// ───────────────────────────────────────────────────────────────────────────

// 源码模式（SRC）Remote 的 wire 契约 = **方法形参名**。真实 dsh-api-gateway
// （src/index.ts:1586 methodParameterNames + :919 srcDescriptor）从原型方法源码解析形参，
// 逐个生成 `{ name, wire: name, source: 'json', codec: { mode: 'src-json' } }`；dispatch
// 再按 descriptor 顺序把 wire 字段组装成**位置参数**调用方法（:837 / :858 / :438）。因此：
//   1) 形参名就是 wire 字段名，不能是 `args` 这类聚合对象 —— 否则 descriptor 只有一个叫
//      args 的字段，client 传 {sessionId} 直接被判 `unexpected "sessionId"`；
//   2) 返回信封由 Gateway 统一包成 RemoteResult（{ok:true,value} / {ok:false,error}），
//      服务方法只返回业务值；再手包一层就是双信封，client 取 result.value 只拿到内层对象。

/** Remote 调用者身份的最小结构（只需区分 owner / 非 owner）。 */
interface RemotePrincipalLike {
  readonly kind?: string;
}

/**
 * 读当前 Remote 调用的非 owner 调用者身份（owner → undefined；Remote 调用外 → undefined）。
 *
 * 宿主 `@deepseek-ai/dsh-typert-protocol` 自 0.2 起才导出 `principalOf`；profile 里若固化了
 * 更旧的版本（例如 0.1.5-rc.2），`import { principalOf }` 会在 ESM 链接期直接抛
 * `does not provide an export named 'principalOf'`，导致**整个插件**导入失败、预设全部消失。
 * 这里内联同一实现（语义与宿主 0.2 版一致），从而不依赖宿主协议版本。
 */
function principalOf(invocation: RemoteInvocation | undefined): RemotePrincipalLike | undefined {
  const principal = (invocation as { peer?: { principal?: RemotePrincipalLike } } | undefined)?.peer?.principal;
  return principal?.kind === "owner" ? undefined : principal;
}

/** 权限/参数拒绝：RemoteError 由 Gateway 编成 { ok:false, error } 信封（不会变成 ok:true）。 */
function remoteBadRequest(message: string): RemoteError<"gateway/bad-request"> {
  return new RemoteError("gateway/bad-request", message, {});
}

/** wire 上的 sessionId 必须是非空字符串：SRC 允许省略参数，缺省不能被 String() 变成 "undefined"。 */
function requireWireSessionId(value: unknown, method: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw remoteBadRequest("压缩确认需要非空 sessionId（" + method + "）");
  }
  return value;
}

/**
 * 按标准装饰器上下文形状调用**真实** {@link Remote} 导出，取回它登记的 marker initializer。
 *
 * 为什么不用 `@Remote` 语法：本包有 bun 转译与 node 原生类型剥离两条执行路径，标准装饰器
 * 转换的实现细节不同；而 Remote 的全部语义就是「initializer 里往原型写 direct marker」
 * （dsh-typert-protocol 的 addMarkerInitializer），所以这里显式构造同一个 context 形状、
 * 调用同一个公开导出，产物与 `@Remote read()` 逐字一致（测试用真实 remoteMethods() 校验）。
 */
function remoteMethodMarker(prototype: object, method: string): (this: object) => void {
  let initializer: ((this: object) => void) | undefined;
  const context = {
    kind: "method" as const,
    name: method,
    static: false,
    private: false,
    addInitializer(fn: (this: object) => void) {
      initializer = fn;
    },
  };
  Remote((prototype as Record<string, any>)[method], context as any);
  if (!initializer) throw new Error("typert-protocol: Remote 未登记 " + method + " 的 marker initializer");
  return initializer;
}

let compactConfirmMarkers: ReadonlyArray<(this: object) => void> | null = null;

/** read/act 的 marker initializer（同一原型只登记一次，mark 本身幂等）。 */
function compactConfirmMarkerInitializers(prototype: object): ReadonlyArray<(this: object) => void> {
  compactConfirmMarkers ??= [remoteMethodMarker(prototype, "read"), remoteMethodMarker(prototype, "act")];
  return compactConfirmMarkers;
}

function messageOf(error: unknown): string {
  return String((error as any)?.message ?? error);
}

/**
 * cohub.compactConfirm 的 Typert Remote 服务：
 *   · 服务键与 wire 命名空间同为 cohub.compactConfirm（TypertRemoteService 的 typertRemote
 *     绑定让 Gateway 直接发现 read/act 两个 direct 端点）；
 *   · wire 形状：SRC 参数按形参名登记（sessionId / nonce / action），方法只返回业务值；
 *   · 鉴权：只接受 **owner** 的 Remote 调用。invocation 由 Gateway 在 dispatch 期
 *     `receiverContext.extend({ invocation }).get(service)` 派生（dsh-api-gateway
 *     src/index.ts:858），Cordis 的 traceable proxy 把 `this.ctx` 重绑到该派生 Context。
 *     因此必须在**方法调用期**经 `this` 读，构造期闭包拿到的是挂载行 ctx（永远无
 *     invocation）。缺失 = 进程内直调（非 Remote），非 owner / 跨服务一律拒绝。
 */
export class CompactConfirmRemoteService extends TypertRemoteService {
  /** 状态机：read/act 的唯一数据源。 */
  readonly server: CompactConfirmServer;
  /** 测试注入的 invocation 读取器；生产路径**必须**读调用期 this.ctx。 */
  private readonly injectedInvocation?: () => RemoteInvocation | undefined;
  /** 每次 read/act 时现读的开关；省略 = 始终允许。 */
  private readonly enabled?: () => boolean;

  constructor(
    ctx: Context,
    deps: CompactConfirmDeps,
    options: {
      invocationSource?: () => RemoteInvocation | undefined;
      /** 每次 read/act 时现读；严格 === true 才允许（与客户端 / resolveNativeTakeover 同口径）。 */
      enabled?: () => boolean;
      /** 与 session/event 共用的状态机；省略时本服务自建。 */
      server?: CompactConfirmServer;
    } = {},
  ) {
    super(ctx, COMPACT_CONFIRM_SERVICE_KEY, { namespace: COMPACT_CONFIRM_NAMESPACE });
    this.server = options.server ?? createCompactConfirmServer(deps);
    this.injectedInvocation = options.invocationSource;
    this.enabled = options.enabled;
    // 真实 Remote marker（read/act 均为 direct 调用），每实例执行一次；mark 幂等。
    for (const initializer of compactConfirmMarkerInitializers(Object.getPrototypeOf(this))) {
      initializer.call(this);
    }
  }

  /**
   * 可信 invocation（只读 `this.ctx.invocation`，不接受任何客户端自报字段）：
   * 真实 Gateway 的调用接收者是绑定派生 Context 的服务视图，`this.ctx` 即该派生 Context，
   * 其 own 属性 `invocation` 携带 request/service/peer.principal/signal。
   */
  private currentInvocation(): RemoteInvocation | undefined {
    if (this.injectedInvocation) {
      try {
        return this.injectedInvocation();
      } catch {
        return undefined;
      }
    }
    try {
      return (this.ctx as any)?.invocation as RemoteInvocation | undefined;
    } catch {
      return undefined;
    }
  }

  /** 读快照（wire：cohub.compactConfirm/read，args = { sessionId }）。 */
  read(sessionId: string): CompactConfirmSnapshot {
    this.refuseNonOwner("read");
    this.refuseDisabled("read");
    return this.server.read({ sessionId: requireWireSessionId(sessionId, "read") });
  }

  /** 执行动作（wire：cohub.compactConfirm/act，args = { sessionId, nonce, action }）。 */
  async act(sessionId: string, nonce: string, action: CompactConfirmAction): Promise<CompactConfirmActionResult> {
    this.refuseNonOwner("act");
    this.refuseDisabled("act");
    const id = requireWireSessionId(sessionId, "act");
    if (typeof nonce !== "string" || nonce.length === 0) {
      throw remoteBadRequest("压缩确认需要非空 nonce（act）");
    }
    // nonce/action 的真实校验仍由状态机完成（stale / unknown action 都返回业务结果）。
    return this.server.act({ sessionId: id, nonce, action });
  }

  /** owner 门禁：缺 invocation / 非 owner / invocation 声明别的服务 → 拒绝（不写状态、不压缩）。 */
  private refuseNonOwner(method: "read" | "act"): void {
    const invocation = this.currentInvocation();
    if (!invocation) {
      throw remoteBadRequest("压缩确认只接受 Typert Gateway 的 owner 调用（缺少 invocation）：" + method);
    }
    // principalOf：owner 返回 undefined；非 owner 返回其身份；非 Remote 调用同样返回
    // undefined（已在上面的 invocation 缺失分支拦掉），因此这里只判「非 owner」。
    const principal = principalOf(invocation);
    if (principal !== undefined) {
      throw remoteBadRequest(
        "非 owner 调用者无权操作压缩确认（principal=" + String((principal as any)?.kind ?? "unknown") + "）：" + method,
      );
    }
    if (invocation.service !== COMPACT_CONFIRM_SERVICE_KEY) {
      throw remoteBadRequest(
        "invocation 声明的服务不是 " + COMPACT_CONFIRM_SERVICE_KEY + "：" + String(invocation.service),
      );
    }
  }

  /**
   * 功能开关门禁：服务常驻注册（避免客户端入口出现而命令不存在），但每次调用现读开关；
   * 未严格为 true 时拒绝，不触碰状态机、不发起压缩。鉴权（refuseNonOwner）先于本门禁。
   */
  private refuseDisabled(method: "read" | "act"): void {
    if (this.enabled === undefined) return;
    let enabled = false;
    try {
      enabled = this.enabled() === true;
    } catch {
      enabled = false;
    }
    if (enabled) return;
    throw remoteBadRequest(
      "CoHub 上下文整理入口未开启（nativeTakeover.compactConfirm 不为 true），拒绝 cohub.compactConfirm/" + method +
      "。请在当前会话手动运行宿主的 /compact。若刚修改配置，请重载 CoHub 插件行（必要时刷新页面）后重试",
    );
  }
}
