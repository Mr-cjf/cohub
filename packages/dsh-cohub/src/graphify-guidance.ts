// src/graphify-guidance.ts —— 「查代码优先用 Graphify」的集中短提示（唯一拼接源）
//
// 目的：让子代理在**需要代码事实**时先拿小结果（符号 / 引用 / 调用依赖 / 变更影响），
// 而不是从头 grep 全仓；同时把「优先」的纪律写死，避免被误读成「每次先查图 / 先手工建图」：
//   1. 已知文件的精确行内容直接 read，不必先查图；图命中 ≠ 源码最新或完整；
//   2. 缺图由**插件自动初建**（同 workspace 共享并等待），不让每个子代理先手工建图；
//   3. 初建失败 / 过期 / 无结果 → grep/read 回退，不要卡在图上；
//   4. 写类角色仅在源码确实变化、需要新事实时才显式 refresh；不每次查询先刷新；
//   5. 只读角色不手动 refresh（缺图初建由插件侧授权完成，等它即可）。
//
// 边界：
//   - 纯文本助手：不 spawn 子进程、不读盘、不建图、不探测真实索引状态（那是 graphify.ts 的事），
//     因此接进 prompt 拼接路径不会引入 I/O 或生命周期耦合；
//   - 只有 `Config.graphify.enabled === true` 且该角色**确实有图工具**（已知内置档位）才产出文本；
//   - 条件不成立时返回空串 —— 调用方的拼接结果与未接入本文件时**逐字节一致**。
//
// 权限口径与 graphify-tools.ts 的 QUERY_TIERS / REFRESH_TIERS 保持同源（都来自 roles.ts 的档位表）：
// 这里只用「档位是否有 refresh 能力」决定写哪句尾巴，不复制任何 manager / 权限判定逻辑。
//
// 档位来源（修正上一包的遗留）：优先使用**委派实际最终档位** —— 即 delegate 侧
// `resolveSkillSnapshot(...)` 解析出的 `ResolvedRole.tier`（已合并 customRoles / roleOverrides），
// 经 `options.tier` 传入。否则调用方通过 `customRoles` / `roleOverrides` 交给本文件用同一个
// `resolveTier` 解析。**绝不**按角色名硬猜权限（否则把 co-fixer 覆盖成 ro 后仍会提示 refresh）。
import { resolveTier, type CustomRoleConfig, type RoleOverride, type Tier } from "./roles.ts";

/**
 * 优先使用 Graphify 查代码的角色（其余角色默认不注入）。
 *
 * - 主调度 `co-orchestrator` / `co-team-lead`：纯调度，不查图；
 * - `co-rule-*`：读规则文件，不查代码图；
 * - `co-librarian`：纯外部研究；`co-observer`：看图片/PDF；
 * - `co-planner`：需要代码证据时同样适用，故与优先用户共用同一段短提示。
 */
export const GRAPHIFY_GUIDANCE_ROLES: readonly string[] = [
  "co-explorer",
  "co-fixer",
  "co-oracle",
  "co-designer",
  "co-cordis",
  "co-planner",
];

/** 可 refresh 的档位（与 graphify-tools.ts 的 REFRESH_TIERS 同口径：ro / ro-net 只有 query）。 */
const REFRESH_TIERS: readonly Tier[] = ["rw", "rw-shell", "cordis"];

/** 提示前缀（测试与去重都认这个标记；全仓库只有这一处产生它）。 */
export const GRAPHIFY_GUIDANCE_MARK = "【Graphify 查码】";

/** 所有适用角色共用的一段（约 163 字符）：优先拿小结果 + 自动初建共享 + 直接 read + 回退纪律。 */
const GUIDANCE_BASE = GRAPHIFY_GUIDANCE_MARK
  + "查本仓符号、引用、调用/依赖与改动影响范围，优先 cohub_graph_query 拿小结果"
  + "（默认预算够用，不读整图）。缺图由插件自动初建，同 workspace 共享并等待，"
  + "不必每个子代理先手工建图。已知文件直接 read；图不保证最新或完整，"
  + "初建失败/过期/无结果再 grep/read 回退。";

/** 只读角色尾巴：明确「无刷新权限」，并说明缺图初建由插件侧授权完成（不重复 BASE 的规则）。 */
const GUIDANCE_READONLY_TAIL = "只读角色不手动 refresh；缺图初建由插件侧授权完成，query 仍可用（可触发已授权派生索引初始化），等它即可。";

/** 写类角色尾巴：只在源码确实变化 / 需要新事实时刷新，不每次查询先刷新（不重复 BASE 的规则）。 */
const GUIDANCE_WRITE_TAIL = "仅源码确实变化、需要新事实时才显式 cohub_graph_refresh，不每次查询刷新。";

/** {@link getGraphifyGuidance} 的入参。 */
export interface GraphifyGuidanceOptions {
  /** `Config.graphify.enabled` 的当前值；只有 `true` 才产出提示（缺省 false = 行为完全不变）。 */
  enabled?: boolean;
  /**
   * 委派实际最终档位（`ResolvedRole.tier`；已合并 customRoles / roleOverrides）。
   * - `undefined`：回退到下面两张覆盖表（`customRoles` / `roleOverrides`）用 resolveTier 解析；
   * - `null`：明确「未知档位」→ 不提示（宁可不提示，也不猜权限）。
   */
  tier?: Tier | null;
  /** 显式覆盖「是否可 refresh」；缺省按最终档位推断（rw / rw-shell / cordis 可 refresh）。 */
  canRefresh?: boolean;
  /** 自定义角色表（同名角色可覆盖档位）；缺省仅内置档位。 */
  customRoles?: readonly CustomRoleConfig[];
  /** 内置角色的显式覆盖（Config.roleOverrides）：可把只读角色改写成写类档位，反之亦然。 */
  roleOverrides?: readonly RoleOverride[];
}

/**
 * 解析该角色**最终生效**的档位：显式 `tier` 优先（含 null），否则用 customRoles / roleOverrides
 * 覆盖内置表（优先级与 roles.ts 的 resolveTier 一致：customRoles > roleOverrides > 内置）。
 */
function resolveEffectiveTier(key: string, options: GraphifyGuidanceOptions): Tier | null {
  if (options.tier !== undefined) return options.tier;
  return resolveTier(key, options.customRoles, options.roleOverrides);
}

/**
 * 纯函数：给定角色与开关，返回该角色应注入的 Graphify 短提示（不适用时返回 `""`）。
 *
 * 判定顺序（任一不成立即空串）：
 *   ① `enabled === true`；② 角色在 {@link GRAPHIFY_GUIDANCE_ROLES} 内；
 *   ③ 档位可解析（未知档位＝不确定有没有图工具，宁可不提示）。
 *
 * @param role - 角色名（skill 名）；undefined / 空串视为不适用。
 * @param options - 开关、最终档位与覆盖表。
 * @returns 短提示；`""` 表示不注入（调用方不得拼接任何字符）。
 */
export function getGraphifyGuidance(
  role: string | undefined,
  options: GraphifyGuidanceOptions = {},
): string {
  if (options.enabled !== true) return "";
  const key = (role ?? "").trim();
  if (key.length === 0 || !GRAPHIFY_GUIDANCE_ROLES.includes(key)) return "";
  const tier = resolveEffectiveTier(key, options);
  if (tier === null) return "";
  const canRefresh = options.canRefresh ?? REFRESH_TIERS.includes(tier);
  return GUIDANCE_BASE + (canRefresh ? GUIDANCE_WRITE_TAIL : GUIDANCE_READONLY_TAIL);
}

// ── 进程内开关来源（单发 delegate 与批发 delegate_batch 共用同一条拼接路径） ──────────────
//
// buildDelegatePrompt 是单发（delegate.ts）与批发（delegate_batch.ts 两处调用）唯一的 prompt
// 拼接点，但它本身是纯函数、拿不到 Config。插件装配时（src/index.ts 的 ④d）
// 用 setGraphifyGuidanceEnabledSource 注册一个**只读** getter（`config.graphify.enabled`），
// 于是两条派发路径自动获得同一判定，不需要在 delegate_batch 里再写一份。
//
// fail-closed：未注册 / getter 抛错 → 视为关闭（默认关闭时行为与接入前完全一致）。

let enabledSource: (() => boolean) | undefined;

/** 注册 `Config.graphify.enabled` 的读取器（插件装配时调用；传 undefined = 取消注册）。 */
export function setGraphifyGuidanceEnabledSource(source: (() => boolean) | undefined): void {
  enabledSource = source;
}

/** 取消注册（插件卸载 / 测试隔离）。 */
export function resetGraphifyGuidanceEnabledSource(): void {
  enabledSource = undefined;
}

/** 当前是否启用（未注册或 getter 抛错一律 false）。 */
export function isGraphifyGuidanceEnabled(): boolean {
  try {
    return enabledSource?.() === true;
  } catch {
    return false;
  }
}

/**
 * 拼接到子代理 prompt 的整段（含前导 `\n\n`；不适用时返回 `""`）。
 *
 * `options.enabled` 显式给出时优先（测试 / 程序化调用）；否则用进程内 getter。
 */
export function buildGraphifyGuidanceBlock(
  role: string | undefined,
  options: Omit<GraphifyGuidanceOptions, "enabled"> & { enabled?: boolean } = {},
): string {
  const enabled = options.enabled ?? isGraphifyGuidanceEnabled();
  const text = getGraphifyGuidance(role, { ...options, enabled });
  return text.length > 0 ? "\n\n" + text : "";
}
