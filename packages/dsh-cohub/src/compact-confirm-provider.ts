// src/compact-confirm-provider.ts —— 压缩方式（provider）动态解析
//
// 目的：压缩确认不能写死「只有原生 compaction」。真实宿主里可能有两套实现：
//   · native：宿主 @deepseek-ai/dsh-compaction-basic 的 compaction 服务，direct 调用
//     compaction.compactNow(agent, signal, commandId)；
//   · billion-context（外部插件，未安装时本文件零 import/require）：其 gate 在
//     dist/agent/dsh-compaction-gate.js 里 ctx.reflect.provide('biliBasicCompactionPolicy')
//     并**禁用**原生 basic / command 压缩行；是否真的接管只看运行时
//     globalThis.__BILI_DSH_COMPACTION_VERDICT__ === 'active'（kill-switch 未 active 时
//     原生照常可用）。它不提供可直接调用的 compact API——压缩只能由**模型**在下一轮请求里
//     调用 ACP 的 compress（content 由模型给出 mNNNN 范围 + 摘要），因此走 model-request。
//
// 硬约束（本文件即契约）：
// 1) 零外部依赖：只按**字符串键**探测 Cordis 服务与 globalThis 键，绝不 import/require
//    'billion-context'，也不检查包路径 / node_modules / package.json。「包存在」与
//    「env / 工具名撞名」都不构成启用证据。
// 2) 有效路由优先：原生可用性先看**目标 agent 自己的** ctx 视图（scope=agent），再看本插件
//    挂载行 ctx（scope=mount），最后才看根 ctx（scope=root）；根 ctx 可见不等于目标会话可用，
//    因此 root scope 一律降置信度，且绝不因为根上有服务就宣称所有 session 已启用。
// 3) 冲突 / 未知一律「清晰不可用」：verdict=active 说明外部已接管原生（此时若目标 agent 仍能
//    看到 compactNow，属于两实现冲突）；verdict 非 active 时**不劫持**、也不还原被禁原生。
// 4) 解析结果只描述「能不能、按哪种方式」，绝不在此发起模型请求或调用 compactNow。

/** 宿主原生压缩服务键（Cordis 服务名）。 */
export const NATIVE_COMPACTION_SERVICE = "compaction";
/** billion-context gate 发布的服务键（外部源码常量 BILI_COMPACTION_DISABLE_SERVICE）。 */
export const BILI_COMPACTION_POLICY_SERVICE = "biliBasicCompactionPolicy";
/** billion-context 运行时接管标记的 globalThis 键（DSH_COMPACTION_VERDICT_KEY）。 */
export const BILI_COMPACTION_VERDICT_KEY = "__BILI_DSH_COMPACTION_VERDICT__";
/** billion-context gate 遥测的 globalThis 键（DSH_COMPACTION_GATE_TELEMETRY_KEY）。 */
export const BILI_COMPACTION_GATE_TELEMETRY_KEY = "__BILI_DSH_COMPACTION_GATE_TELEMETRY__";
/** 唯一视为「已接管」的 verdict 取值。 */
export const BILI_COMPACTION_ACTIVE_VERDICT = "active";

/** 解析出的压缩方式。 */
export type CompactProviderId = "native" | "billion-context" | "unavailable";
/** direct=宿主直连真实服务；model-request=需模型在后续请求里调 ACP compress。 */
export type CompactProviderMode = "direct" | "model-request" | "unavailable";
/** 证据作用域：agent=目标 agent 自己的 ctx；mount=本插件挂载行；root=根 ctx；none=无。 */
export type CompactProviderScope = "agent" | "mount" | "root" | "none";

export interface CompactProviderEvidence {
  /** 命中的服务键（未命中 = null）。 */
  serviceName: string | null;
  /** 该服务的发现作用域。 */
  scope: CompactProviderScope;
  /** 外部运行时 verdict 原值（未设置 = null）。 */
  verdict?: string | null;
  /** gate 遥测：已覆盖条目数。 */
  coveredEntries?: number;
  /** gate 遥测：已覆盖配置行总数。 */
  coveredRows?: number;
  /** gate 遥测：是否见到 factory preset 条目。 */
  sawFactoryPreset?: boolean;
  /** gate 遥测：运行时 preset 是否已被包裹。 */
  runtimeWrapped?: boolean;
  /** gate 遥测：运行时覆盖条目数。 */
  runtimeEntries?: number;
  /** 遥测条目里是否点名了目标 preset（无法核实 = null）。 */
  presetCovered?: boolean | null;
  /** 原生服务在另一作用域可见（冲突判定用）。 */
  nativeScope?: CompactProviderScope;
}

export interface CompactProviderDescriptor {
  id: CompactProviderId;
  label: string;
  mode: CompactProviderMode;
  /** 是否可在本会话执行（unavailable 恒 false）。 */
  available: boolean;
  /** 中文说明：为什么可用 / 为什么不可用。 */
  reason: string;
  /** 置信度：high=目标 agent 作用域直接可见；low=仅根 ctx 或遥测缺失。 */
  confidence: "high" | "medium" | "low";
  scope: CompactProviderScope;
  /** 路由指纹：作用域 / verdict / 遥测计数，任何一项变化即视为切换。 */
  fingerprint: string;
  evidence: CompactProviderEvidence;
}

/** 服务探测入口；三个视图彼此独立，缺省即「该作用域看不到」。 */
export interface CompactProviderLookup {
  /** 目标 agent 自己的 Cordis 视图（最可信）。 */
  agent?(name: string): unknown;
  /** 本插件挂载行 ctx 视图。 */
  mount?(name: string): unknown;
  /** 根 ctx 视图（最后兜底，只降置信度）。 */
  root?(name: string): unknown;
  /** globals 覆盖（测试注入）；缺省读真实 globalThis。 */
  globals?: Record<string, any> | null;
  /** 目标 preset 的 entry 名（拿不到就 null；不猜）。 */
  presetEntry?: string | null;
}

interface Found {
  value: unknown;
  scope: CompactProviderScope;
}

function probe(fn: ((name: string) => unknown) | undefined, name: string): unknown {
  if (typeof fn !== "function") return undefined;
  try {
    const value = fn(name);
    return value === null ? undefined : value;
  } catch {
    // 作用域取服务失败 = 该作用域看不到，不抛。
    return undefined;
  }
}

function isUsable(value: unknown): boolean {
  return value !== undefined && value !== null && (typeof value === "object" || typeof value === "function");
}

function find(lookup: CompactProviderLookup, name: string): Found | null {
  const agent = probe(lookup.agent, name);
  if (isUsable(agent)) return { value: agent, scope: "agent" };
  const mount = probe(lookup.mount, name);
  if (isUsable(mount)) return { value: mount, scope: "mount" };
  const root = probe(lookup.root, name);
  if (isUsable(root)) return { value: root, scope: "root" };
  return null;
}

function globalsOf(lookup: CompactProviderLookup): Record<string, any> {
  if (lookup.globals !== undefined) return (lookup.globals ?? {}) as Record<string, any>;
  return globalThis as unknown as Record<string, any>;
}

function fingerprintOf(
  id: CompactProviderId,
  mode: CompactProviderMode,
  scope: CompactProviderScope,
  verdict: string | null,
  evidence: CompactProviderEvidence,
): string {
  return [
    id,
    mode,
    scope,
    verdict ?? "-",
    evidence.coveredEntries ?? 0,
    evidence.coveredRows ?? 0,
    evidence.sawFactoryPreset ? 1 : 0,
    evidence.runtimeWrapped ? 1 : 0,
    evidence.runtimeEntries ?? 0,
  ].join("|");
}

/** 不可用描述符（id 恒为 unavailable，available 恒 false）。 */
export function unavailableProvider(
  reason: string,
  options: { scope?: CompactProviderScope; evidence?: Partial<CompactProviderEvidence>; confidence?: "high" | "medium" | "low" } = {},
): CompactProviderDescriptor {
  const evidence: CompactProviderEvidence = {
    serviceName: null,
    scope: options.scope ?? "none",
    ...options.evidence,
  };
  return {
    id: "unavailable",
    label: "不可用",
    mode: "unavailable",
    available: false,
    reason,
    confidence: options.confidence ?? "low",
    scope: evidence.scope,
    fingerprint: fingerprintOf("unavailable", "unavailable", evidence.scope, evidence.verdict ?? null, evidence),
    evidence,
  };
}

/** billion-context 遥测计数（结构来自外部 gate：{ covered:[{entry,rows}], sawFactoryPreset, runtime:[...], runtimeWrapped }）。 */
function readGateTelemetry(globals: Record<string, any>): CompactProviderEvidence {
  const raw = globals?.[BILI_COMPACTION_GATE_TELEMETRY_KEY];
  const covered = raw && Array.isArray(raw.covered) ? raw.covered : [];
  const runtime = raw && Array.isArray(raw.runtime) ? raw.runtime : [];
  let rows = 0;
  for (const item of covered) {
    if (!item || typeof item !== "object") continue;
    const n = (item as any).rows;
    if (typeof n === "number" && Number.isFinite(n) && n > 0) rows += Math.floor(n);
  }
  return {
    serviceName: null,
    scope: "none",
    coveredEntries: covered.length,
    coveredRows: rows,
    sawFactoryPreset: raw?.sawFactoryPreset === true,
    runtimeWrapped: raw?.runtimeWrapped === true,
    runtimeEntries: runtime.length,
  };
}

function presetCoverage(telemetry: CompactProviderEvidence, presetEntry: string | null | undefined): boolean | null {
  if (typeof presetEntry !== "string" || presetEntry.length === 0) return null;
  // 遥测只存在于 covered 数组里时才有「是否点名」这一事实；否则如实返回 null（未知）。
  if ((telemetry.coveredEntries ?? 0) === 0) return null;
  const raw: any = telemetry as any;
  if (Array.isArray(raw.coveredNames)) return raw.coveredNames.includes(presetEntry);
  return null;
}

/**
 * 动态解析本会话的压缩方式。纯函数：只读服务与 globals，不调用 compactNow、不发模型请求。
 * 判定顺序（冲突/未知一律 unavailable，绝不随便选）：
 *   1. verdict=active（外部已接管）：
 *      a. 找不到 biliBasicCompactionPolicy → 不可用（声称接管但服务不可见，无法确认生效）；
 *      b. 目标 agent 仍能用原生 compactNow → 冲突 → 不可用（不强行还原被禁原生，也不同时用两套）；
 *      c. 否则 → billion-context / model-request（ACP compress 由模型提供 mNNNN 范围 + 摘要）；
 *   2. verdict ≠ active（含未安装、含 kill-switch）：
 *      a. 原生 compactNow 可用 → native / direct（不劫持）；
 *      b. 原生服务存在但缺 compactNow 能力 → 不可用（能力缺失，不猜测替代路径）；
 *      c. 仅有外部服务但未激活 → 不可用（存在 ≠ 启用；不还原被禁原生）；
 *      d. 什么都没有 → 不可用。
 */
export function resolveCompactProvider(lookup: CompactProviderLookup = {}): CompactProviderDescriptor {
  const globals = globalsOf(lookup);
  let verdictRaw: unknown = null;
  try {
    verdictRaw = globals?.[BILI_COMPACTION_VERDICT_KEY] ?? null;
  } catch {
    verdictRaw = null;
  }
  const verdict = typeof verdictRaw === "string" ? verdictRaw : verdictRaw == null ? null : String(verdictRaw);
  const active = verdict === BILI_COMPACTION_ACTIVE_VERDICT;

  const telemetry = (() => {
    try {
      return readGateTelemetry(globals);
    } catch {
      return { serviceName: null, scope: "none" } as CompactProviderEvidence;
    }
  })();

  const native = find(lookup, NATIVE_COMPACTION_SERVICE);
  const nativeUsable = !!native && typeof (native.value as any)?.compactNow === "function";
  const bili = find(lookup, BILI_COMPACTION_POLICY_SERVICE);

  if (active) {
    if (!bili) {
      return unavailableProvider(
        "外部策略声明已接管压缩（" + BILI_COMPACTION_VERDICT_KEY + "=active），但目标 agent 与本插件上下文都看不到 " +
          BILI_COMPACTION_POLICY_SERVICE +
          " 服务，无法确认接管真实生效，故不提供压缩",
        { evidence: { ...telemetry, verdict } },
      );
    }
    if (nativeUsable) {
      return unavailableProvider(
        "压缩实现冲突：外部策略 verdict=active（应已禁用原生压缩），但目标 agent 仍可调用 " +
          NATIVE_COMPACTION_SERVICE +
          ".compactNow（scope=" +
          native!.scope +
          "）。两套实现无法同时裁决，故不自动选择",
        {
          scope: bili.scope,
          evidence: { ...telemetry, serviceName: BILI_COMPACTION_POLICY_SERVICE, scope: bili.scope, verdict, nativeScope: native!.scope },
        },
      );
    }
    const evidence: CompactProviderEvidence = {
      ...telemetry,
      serviceName: BILI_COMPACTION_POLICY_SERVICE,
      scope: bili.scope,
      verdict,
      presetCovered: presetCoverage(telemetry, lookup.presetEntry),
    };
    const baseConfidence = (telemetry.coveredEntries ?? 0) > 0 && (telemetry.coveredRows ?? 0) > 0 ? "medium" : "low";
    const confidence: CompactProviderDescriptor["confidence"] =
      bili.scope === "agent" ? "high" : bili.scope === "mount" ? baseConfidence : "low";
    const coverageNote =
      (telemetry.coveredEntries ?? 0) > 0
        ? "gate 遥测已覆盖 " +
          telemetry.coveredEntries +
          " 个条目 / " +
          telemetry.coveredRows +
          " 行" +
          (telemetry.sawFactoryPreset ? "（含 factory preset）" : "") +
          (telemetry.runtimeWrapped ? "，运行时 preset 已包裹" : "")
        : "未观测到 gate 遥测，无法核实目标 preset 是否被覆盖（scope=" + bili.scope + "，置信 " + confidence + "）";
    const reason =
      "外部策略 verdict=active：原生 basic / command 压缩已被接管，本会话改用 ACP 模型请求压缩" +
      "（compress 的 content 由模型给出 mNNNN 消息范围 + 摘要）。" +
      coverageNote +
      "；该服务的作用域仅代表证据可信度，不代表所有会话都已启用。";
    return {
      id: "billion-context",
      label: "billion-context（ACP 模型请求压缩）",
      mode: "model-request",
      available: true,
      reason,
      confidence,
      scope: bili.scope,
      fingerprint: fingerprintOf("billion-context", "model-request", bili.scope, verdict, evidence),
      evidence,
    };
  }

  if (nativeUsable) {
    const evidence: CompactProviderEvidence = {
      serviceName: NATIVE_COMPACTION_SERVICE,
      scope: native!.scope,
      verdict,
    };
    return {
      id: "native",
      label: "原生压缩（" + NATIVE_COMPACTION_SERVICE + ".compactNow）",
      mode: "direct",
      available: true,
      reason:
        (verdict ? "外部策略 verdict=" + verdict + "（未激活），不劫持" : "未检测到外部压缩策略") +
        "；目标 agent 可经 " +
        native!.scope +
        " 作用域调用原生 " +
        NATIVE_COMPACTION_SERVICE +
        ".compactNow",
      confidence: native!.scope === "root" ? "low" : native!.scope === "agent" ? "high" : "medium",
      scope: native!.scope,
      fingerprint: fingerprintOf("native", "direct", native!.scope, verdict, evidence),
      evidence,
    };
  }

  if (native) {
    return unavailableProvider(
      "原生压缩服务存在但不提供 compactNow（缺能力），且无已激活的外部策略可替代",
      { scope: native.scope, evidence: { ...telemetry, serviceName: NATIVE_COMPACTION_SERVICE, scope: native.scope, verdict } },
    );
  }

  if (bili) {
    return unavailableProvider(
      "外部策略服务 " +
        BILI_COMPACTION_POLICY_SERVICE +
        " 存在，但运行时 verdict=" +
        String(verdict) +
        "（非 active）：按约定不接管压缩，且原生压缩不可用；服务存在不等于已启用",
      {
        scope: bili.scope,
        evidence: { ...telemetry, serviceName: BILI_COMPACTION_POLICY_SERVICE, scope: bili.scope, verdict },
      },
    );
  }

  return unavailableProvider(
    "未检测到原生压缩服务，也未检测到已生效的外部压缩策略",
    { evidence: { ...telemetry, verdict } },
  );
}

/**
 * billion-context 分支的压缩请求提示词（短文本，只描述「请模型自己决定范围与摘要」）。
 * 绝不在这里生成 mNNNN 范围或摘要：它们是 compress 的 content 参数，必须由模型提供。
 */
export function modelCompressionPrompt(provider: CompactProviderDescriptor): string {
  return [
    "请用 ACP 的 compress 工具整理本会话中较早的、已完成的内容。",
    "content 参数由你填写：要压缩的消息范围（mNNNN…mNNNN）与这些范围的中文摘要；需要时先调用 acp_status 确认可用。",
    "必须保留：当前任务目标、未完成待办、关键证据与文件路径。",
    "（压缩方式：" + provider.label + "；本条只是待你确认的请求，尚未执行任何压缩。）",
  ].join("");
}
