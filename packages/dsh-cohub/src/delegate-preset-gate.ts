/**
 * 派发继承闸门（0.13.31 隔离后端增量，移植自主树 packages/dsh-cohub/src/delegate.ts:791-885
 * 与 src/roles.ts:656-749 的判定，保持同一条件，不整文件覆盖归档副本）。
 *
 * 规则（与主树一致）：
 *   ① 无 preset + 父组合可证明非 exec（dispatch-only / readonly / unknown）→ 创建前拒绝；
 *   ② 无 preset + 只读任务（ro / ro-net）→ 拒绝，即使父为 exec；
 *   ③ 无 preset + 父组合未声明（旧内部调用面）→ 保持旧路径，允许继承（主树兼容例外）；
 *   ④ 带 preset + 宿主 preset 类错误：仅 exec 父 && 非只读任务 → 去 preset 重试一次；
 *   ⑤ 裁剪未能施加（toolfilter-enforced）或中止 → 绝不重试。
 */

export type ParentComposition = "dispatch-only" | "readonly" | "unknown" | "exec";

const TIER_TO_PRESET: Readonly<Record<string, string>> = {
  ro: "cohub-subagent-readonly",
  "ro-net": "cohub-subagent-readonly-net",
  rw: "cohub-subagent-write",
  "rw-shell": "cohub-subagent-write-shell",
  cordis: "cohub-cordis-executor",
};

const EXECUTABLE_TIER_PRESETS: readonly string[] = [
  TIER_TO_PRESET.rw,
  TIER_TO_PRESET["rw-shell"],
  TIER_TO_PRESET.cordis,
];

/** 纯调度主代理 preset（继承 = 空壳子代理） */
const DISPATCH_ONLY_PRESETS: readonly string[] = ["co-orchestrator", "cohub-cordis", "co-team-lead"];

export const PRESET_REJECTED =
  /PRESET_UNAVAILABLE|agent-preset\/(not-found|invalid)|Unknown agent preset|agent preset|preset revision|preset.*unavailable/i;

export const TOOL_FILTER_ENFORCED_CODE = "cohub/toolfilter-enforced";

export function isReadOnlyTier(tier: string | null | undefined): boolean {
  return tier === "ro" || tier === "ro-net";
}

export function isReadOnlyTierPresetId(presetId: string): boolean {
  const id = (presetId ?? "").trim();
  return id === TIER_TO_PRESET.ro || id === TIER_TO_PRESET["ro-net"];
}

export function allowsPresetInheritance(composition: ParentComposition): boolean {
  return composition === "exec";
}

/**
 * 父 preset id → 父组合分类。只有可证明的执行型档位 preset 返回 exec；
 * 第三方未知 id 一律 unknown（不得按 exec 处理）。
 */
export function classifyParentComposition(
  presetId: string,
  opts: { dispatchOnlyIds?: readonly string[] } = {},
): ParentComposition {
  const id = (presetId ?? "").trim();
  if (id.length === 0) return "unknown";
  if (DISPATCH_ONLY_PRESETS.includes(id) || (opts.dispatchOnlyIds ?? []).includes(id)) {
    return "dispatch-only";
  }
  if (isReadOnlyTierPresetId(id)) return "readonly";
  if (EXECUTABLE_TIER_PRESETS.includes(id)) return "exec";
  return "unknown";
}

export function isToolFilterEnforced(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === TOOL_FILTER_ENFORCED_CODE;
}

export class PresetUnavailableError extends Error {
  readonly code = "cohub/preset-unavailable";
  constructor(message: string) {
    super(message);
    this.name = "PresetUnavailableError";
  }
}

export interface GateTarget {
  label: string;
  agentPreset?: string;
  taskTier?: string | null;
}

export function describePresetInheritanceBlocked(composition: ParentComposition, label: string): string {
  const who = composition === "dispatch-only"
    ? "当前父代理是纯调度主代理（co-orchestrator / lead 型团队预设）"
    : composition === "readonly"
      ? "当前父代理是只读档位组合（read / grep 系，没有写盘与执行工具）"
      : "取不到当前父代理的 preset 身份（旧宿主 / preset-free 组合）";
  return "cohub: " + label + " 拒绝隐式继承父组合（" + who + "）——继承只会让子代理拿到一份"
    + "没有 read/write/edit/shell 的空壳，任务一条都执行不了。修复：① 开启独立子预设"
    + "（config.delegateSubagentPreset.enabled = true）；② 或核对该角色档位 / 团队 lead 配置；"
    + "③ 或换一个执行型父代理再派发。";
}

export function describeReadOnlyTaskBlocked(target: GateTarget): string {
  const tier = target.taskTier === "ro-net" ? "ro-net" : target.taskTier === "ro" ? "ro" : "";
  const preset = String(target.agentPreset ?? "");
  const what = tier.length > 0 && preset.length > 0
    ? "目标档位 " + tier + " / preset \"" + preset + "\""
    : preset.length > 0 ? "只读 preset \"" + preset + "\""
      : tier.length > 0 ? "目标档位 " + tier : "只读子任务";
  return "cohub: " + target.label + " 拒绝只读任务隐式继承父组合（" + what
    + "）——去掉独立只读预设去继承父组合会让只读任务拿到父代理的写盘 / shell 权限。"
    + "修复：① 开启独立子预设；② 或确认该角色档位为 ro / ro-net 且 preset 已注册；"
    + "③ 不要依赖继承父组合绕过只读限制。";
}

export interface SpawnGateInput extends GateTarget {
  composition?: ParentComposition | undefined;
}

export type GateResult = { ok: true } | { ok: false; error: PresetUnavailableError };

/** 调用前可判定的硬拒绝（必须在任何 observer start / job 注册之前调用） */
export function evaluateInheritanceGate(input: SpawnGateInput): GateResult {
  const readOnlyTarget = isReadOnlyTier(input.taskTier)
    || isReadOnlyTierPresetId(String(input.agentPreset ?? ""));
  if (input.agentPreset === undefined) {
    if (input.composition !== undefined && !allowsPresetInheritance(input.composition)) {
      return { ok: false, error: new PresetUnavailableError(
        describePresetInheritanceBlocked(input.composition, input.label)) };
    }
    if (readOnlyTarget) {
      return { ok: false, error: new PresetUnavailableError(describeReadOnlyTaskBlocked(input)) };
    }
  }
  return { ok: true };
}

/** 宿主拒绝 preset 后是否允许「去 preset 继承父组合」重试恰好一次 */
export function shouldRetryWithoutPreset(input: SpawnGateInput, error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (input.agentPreset === undefined) return false;
  if (isToolFilterEnforced(error)) return false;
  if (/abort/i.test(message)) return false;
  if (!PRESET_REJECTED.test(message)) return false;
  const readOnlyTarget = isReadOnlyTier(input.taskTier)
    || isReadOnlyTierPresetId(String(input.agentPreset ?? ""));
  return input.composition === "exec" && !readOnlyTarget;
}

export function readOnlyTargetOf(input: SpawnGateInput): boolean {
  return isReadOnlyTier(input.taskTier) || isReadOnlyTierPresetId(String(input.agentPreset ?? ""));
}
