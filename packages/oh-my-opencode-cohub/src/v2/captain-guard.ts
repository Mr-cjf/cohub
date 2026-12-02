/**
 * 队长运行时守卫（OpenCode V2）
 *
 * 为什么需要：V2 宿主把用户 opencode.json 的全局 `permission`（以及 agent 级
 * `permission`）**追加**在每个 agent 的规则数组尾部，而权限求值是
 * last-match-wins。插件在 `agent.transform` 里写入的队长 deny 因此会被后追加的
 * 用户 allow 覆盖（真实宿主 2.3.2 实测：`shell:*:allow` / `edit:*:allow` /
 * `subagent:*:allow` 落在 `*:deny` 之后，全部翻成 allow）。
 *
 * 修复点：V2.3+ 宿主提供 `ctx.permission.hook('evaluate')`，在规则求值之后、
 * 真正放行之前给插件一次改写 `effect` 的机会。这里只对两位队长收紧，
 * 其他代理一律不干预（返回 undefined）。
 *
 * 身份语义（fail-closed）：调用身份来自宿主 session 记录。若受控动作
 * （shell / edit / subagent / council_session）拿不到身份——缺 sessionID、
 * 宿主不支持 session 读取、读取抛错、会话无 agent——一律拒绝，绝不能把
 * 用户全局 allow 当作默认放行。非受控动作保持宿主判定不变，避免误伤
 * close_job / read 等正常能力。
 */
import { isCaptain } from '../orchestrator-task-scope';

/** 队长被禁止的 action（V2 词汇：bash→shell、write/patch→edit、task→subagent） */
const CAPTAIN_BLOCKED_ACTIONS = new Set(['shell', 'edit']);

/**
 * 受控动作：调用身份无法确认时必须拒绝。
 *
 * `council_session` 也纳入：它的专属契约是"仅 co-council 可调用"，身份不明时
 * 同样不能交给用户 allow 兜底。身份**已确认**的非队员在这里不额外限制。
 */
export const CAPTAIN_CONTROLLED_ACTIONS: readonly string[] = [
  'shell',
  'edit',
  'subagent',
  'council_session',
];

/** 是否为身份不可确认时需要 fail-closed 的动作 */
export function isControlledAction(action: string): boolean {
  return CAPTAIN_CONTROLLED_ACTIONS.includes(action);
}

export interface CaptainGuardInput {
  /** 会话当前绑定的 agent id（来自宿主 session 记录） */
  agent: string | undefined;
  /** 权限 action，如 shell / edit / subagent */
  action: string;
  /** 本次求值的资源列表，如 ["*"] 或具体子代理名 */
  resources: readonly string[];
  /** 插件静态注册的队员名单（唯一可委派白名单） */
  members: readonly string[];
}

/**
 * 计算队长强制效果：返回 'deny' 表示必须拒绝，undefined 表示不干预。
 *
 * - shell / edit / council_session：无条件 deny（覆盖用户全局 allow）；
 * - subagent：只允许静态注册的队员；未知代理、build/general、队长自身与另一队长一律 deny；
 * - 其他 action：不干预（保留宿主原有判定，如 close_job）。
 */
export function captainGuardEffect(input: CaptainGuardInput): 'deny' | undefined {
  if (typeof input.agent !== 'string' || !isCaptain(input.agent)) return undefined;
  if (typeof input.action !== 'string') return undefined;
  if (CAPTAIN_BLOCKED_ACTIONS.has(input.action)) return 'deny';
  // 队长永不调用 council_session（专属工具，仅 co-council 可用）
  if (input.action === 'council_session') return 'deny';
  if (input.action !== 'subagent') return undefined;

  const targets = (input.resources ?? []).filter((r): r is string => typeof r === 'string' && r !== '*');
  // 通配求值无法确认目标合法 → fail-closed
  if (targets.length === 0) return 'deny';
  return targets.every((name) => input.members.includes(name)) ? undefined : 'deny';
}

/** permission.evaluate hook 收到的原始求值输入（宿主字段，按需窄化） */
export interface CaptainGuardRawInput {
  sessionID?: unknown;
  action?: unknown;
  resources?: unknown;
  effect?: unknown;
}

/** hook 判定所依赖的宿主能力（可注入，便于直接测边界分支） */
export interface CaptainGuardHookDeps {
  /** 插件静态注册的队员名单（唯一真源） */
  members: readonly string[];
  /** 宿主读取会话绑定 agent 的能力；undefined 表示宿主不具备该能力 */
  getSessionAgent?: (sessionID: string) => Promise<string | undefined>;
  /** 诊断输出（可选） */
  onDiag?: (message: string) => void;
}

/** hook 判定结果：deny 为 true 时调用方必须把 input.effect 改写为 'deny' */
export interface CaptainGuardDecision {
  deny: boolean;
  /** 已确认的调用身份（deny 原因里也可能出现） */
  agent?: string;
  /** deny 原因，便于诊断与测试断言 */
  reason?: string;
}

/**
 * 直接对应宿主 `ctx.permission.hook('evaluate')` 的判定逻辑。
 *
 * 分支顺序就是安全边界：
 * 1. 没有 action → 无法归类是否受控，不改写（宿主正常求值必带 action）；
 * 2. 受控动作且缺 sessionID → deny；
 * 3. 受控动作且宿主机不具备 session 读取 → deny；
 * 4. 受控动作且读取抛错 / 会话不存在 / 无 agent → deny；
 * 5. 身份已确认 → 队长按 captainGuardEffect 收紧，其余角色不干预。
 */
export async function guardPermissionEvaluation(
  raw: unknown,
  deps: CaptainGuardHookDeps,
): Promise<CaptainGuardDecision> {
  const input = (raw && typeof raw === 'object' ? raw : {}) as CaptainGuardRawInput;
  const action = typeof input.action === 'string' && input.action.length > 0 ? input.action : undefined;
  // 动作缺失时宿主求值输入异常，也无法判定是否受控；改写会误伤所有调用，故不干预
  if (!action) return { deny: false };

  const controlled = isControlledAction(action);
  const failClosed = (reason: string): CaptainGuardDecision => {
    if (!controlled) return { deny: false };
    deps.onDiag?.(`captainGuard fail-closed action=${action} reason=${reason}`);
    return { deny: true, reason };
  };

  // 空白 sessionID 与缺失同义：拿去查会话只会得到"查不到"，还可能被宿主
  // 当成"当前会话"兜底，等于用别人的身份求值。统一按缺失处理（fail-closed）。
  const sessionID =
    typeof input.sessionID === 'string' && input.sessionID.trim().length > 0
      ? input.sessionID.trim()
      : undefined;
  if (!sessionID) return failClosed('missing-session-id');
  if (typeof deps.getSessionAgent !== 'function') return failClosed('session-reader-unavailable');

  let agent: string | undefined;
  try {
    agent = await deps.getSessionAgent(sessionID);
  } catch (err) {
    return failClosed(`session-read-failed:${err instanceof Error ? err.message : String(err)}`);
  }
  // 纯空白与缺失同义：拿 '  ' 去比对队长名单只会得到"不是队长"，等于把未知
  // 身份当普通代理放行。统一归一化后再判，空白一律 fail-closed。
  const normalizedAgent = typeof agent === 'string' ? agent.trim() : '';
  if (normalizedAgent.length === 0) return failClosed('unknown-agent');
  agent = normalizedAgent;

  const resources = Array.isArray(input.resources)
    ? input.resources.filter((r): r is string => typeof r === 'string')
    : [];
  const verdict = captainGuardEffect({ agent, action, resources, members: deps.members });
  if (verdict === 'deny') {
    deps.onDiag?.(`captainGuard deny agent=${agent} action=${action} resources=${resources.join(',')}`);
    return { deny: true, agent, reason: 'captain-policy' };
  }
  return { deny: false, agent };
}

/**
 * 宿主 `ctx.permission.hook('evaluate')` 回调的完整实现：判定 + **原地**把
 * `input.effect` 改写为 `'deny'`。
 *
 * 抽出来是为了让测试打到真实 hook 回调体（含 effect 改写），而不是另写一份
 * 求值器——否则「初始 effect=allow 时是否真的被压成 deny」这条最关键的行为
 * 永远没有证据。宿主求值顺序：规则 last-match-wins 得到 `effect` → 触发
 * evaluate hook → 用 hook 返回对象的 `effect` 作为最终结果，因此就地改写有效。
 */
export async function applyCaptainGuardHook(
  raw: unknown,
  deps: CaptainGuardHookDeps,
): Promise<CaptainGuardDecision> {
  const decision = await guardPermissionEvaluation(raw, deps);
  if (!decision.deny) return decision;
  if (raw && typeof raw === 'object') {
    const input = raw as { effect?: unknown };
    // 已经是 deny 就不必重复写；ask/allow/undefined 一律压成 deny（fail-closed）
    if (input.effect !== 'deny') input.effect = 'deny';
  }
  return decision;
}
