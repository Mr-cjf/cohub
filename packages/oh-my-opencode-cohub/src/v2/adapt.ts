/**
 * OpenCode 2.x 定义转换
 *
 * cohub 内部用 v1 的配置词汇描述代理与权限（`mode` / `prompt` / `permission: { tool: 'deny' }`），
 * 而 v2 换成了另一套：
 *
 * | v1                          | v2                                        |
 * |-----------------------------|-------------------------------------------|
 * | `prompt: string`            | `system?: string`                         |
 * | `model: 'prov/variant'`     | `model: { providerID, id, variant }`      |
 * | `permission: { t: 'deny' }` | `permissions: [{ action, resource, effect }]` |
 * | `temperature: 0.1`          | `request.body.temperature`                |
 *
 * 这里只做单向转换（v1 → v2），保留 cohub 既有的配置表达能力，不引入第二套配置格式。
 */

import { CAPTAIN_WORK_TOOLS } from '../orchestrator-task-scope';

/**
 * v1 的权限映射：工具名 → 效果。
 *
 * 值也可以是「有序子映射」（OpenCode 的 `permission.task` 形态）：
 * `{ '*': 'deny', 'co-fixer': 'allow' }`——最后匹配优先。
 */
export type V1PermissionValue = 'allow' | 'deny' | 'ask' | Record<string, 'allow' | 'deny' | 'ask'>;
export type V1Permission = Record<string, V1PermissionValue>;

/**
 * v1 工具名 → v2 action 的词汇映射。
 *
 * v1 的委派权限键是 `task`，v2 同一动作叫 `subagent`；
 * v1 的命令执行 `bash` 在 v2 叫 `shell`；v1 的 `write` / `patch`
 * 在 v2 统一归入 `edit`（V1 的 `edit` 权限本身即覆盖 write/patch）。
 * 未映射的旧 action 名在 v2 永不匹配，会把 deny 变成事实上的放行。
 */
const V1_TO_V2_ACTION: Record<string, string> = {
  task: 'subagent',
  bash: 'shell',
  write: 'edit',
  patch: 'edit',
};

/** 插件声明通配 deny 时需要清空宿主同 action 旧规则的边界动作 */
const GUARDED_ACTIONS = new Set(['subagent', 'shell', 'edit', ...CAPTAIN_WORK_TOOLS]);

/** v2 的权限条目 */
export interface V2PermissionRule {
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
}

/** v2 的模型引用 */
export interface V2ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

/**
 * 把 v1 的 `'provider/model'` 字符串解析成 v2 的模型引用。
 *
 * v1 里模型有两种写法：`'provider/model'` 和单独的 `'model'`（继承默认 provider）。
 * 后者在 v2 无法表达 provider，返回 undefined 让调用方保留 v2 已有的默认值。
 */
export function toV2Model(model: unknown): V2ModelRef | undefined {
  if (typeof model !== 'string' || model.length === 0) return undefined;
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) return undefined;
  return {
    providerID: model.slice(0, slash),
    id: model.slice(slash + 1),
  };
}

/**
 * v1 的 `permission: { tool: 'deny' }` → v2 的规则数组。
 *
 * v2 用 `action` 表达被判定的动作类别，用 `resource` 表达具体资源。
 * - 扁平值（`{ bash: 'deny' }`）：action 取映射后的动作（`task` → `subagent`、
 *   `bash` → `shell`、`write`/`patch` → `edit`），resource 取 `'*'`；
 * - 嵌套值（`{ task: { '*': 'deny', 'co-fixer': 'allow' } }`）：按子映射的**插入顺序**
 *   逐条展开，resource 取代理名。顺序是语义的一部分（最后匹配优先），因此不重排、不打乱。
 * `'ask'` 在 v2 里仍是合法效果（交给宿主的交互门），原样保留。
 *
 * V1 的 `edit` 是 write/patch 的统一权限键：一旦显式出现，就必须压过 legacy
 * `write`/`patch` 键，否则 legacy 的 allow 可能排在统一 deny 之后重新打开编辑能力。
 */
export function toV2Permissions(permission: unknown): V2PermissionRule[] {
  if (!permission || typeof permission !== 'object') return [];
  const entries = Object.entries(permission as V1Permission);
  const isEffect = (v: unknown): v is 'allow' | 'deny' | 'ask' =>
    v === 'allow' || v === 'deny' || v === 'ask';
  const hasUnifiedEdit = entries.some(([tool, value]) => tool === 'edit' && isEffect(value));
  const hasUnifiedBash = entries.some(([tool, value]) => tool === 'bash' && isEffect(value));
  const out: V2PermissionRule[] = [];
  for (const [tool, value] of entries) {
    // 统一键优先：legacy write/patch 不得绕过显式 edit，V2 词汇 shell 不得绕过显式 bash。
    if (hasUnifiedEdit && (tool === 'write' || tool === 'patch')) continue;
    if (hasUnifiedBash && tool === 'shell') continue;
    const action = V1_TO_V2_ACTION[tool] ?? tool;
    if (typeof value === 'string') {
      if (!isEffect(value)) continue;
      out.push({ action, resource: '*', effect: value });
      continue;
    }
    if (!value || typeof value !== 'object') continue;
    for (const [resource, effect] of Object.entries(value as Record<string, unknown>)) {
      if (!isEffect(effect)) continue;
      out.push({ action, resource, effect });
    }
  }
  return out;
}

/** cohub 代理定义在转换时需要保留的字段 */
export interface V1AgentLike {
  name: string;
  description?: string;
  /** 嵌套形态（工厂内部的 agents 数组用这个） */
  config?: Record<string, unknown>;
  /** 扁平形态（工厂返回的 `agent` 记录把 config 直接摊平在顶层） */
  [key: string]: unknown;
}

/**
 * 取出代理定义里的配置字段。
 *
 * 工厂内部两种形态并存，必须都支持：
 * - `agents` 数组：`{ name, config: { mode, prompt, ... } }`
 * - `hooks.agent` 记录：`{ name, mode, prompt, permission, ... }`（config 已摊平）
 */
export function resolveConfig(agent: V1AgentLike): Record<string, unknown> {
  if (agent.config && typeof agent.config === 'object') return agent.config;
  return agent as Record<string, unknown>;
}

/**
 * 把 cohub 的 v1 代理定义套用到 v2 的 `Agent.Info` 上。
 *
 * 采用"修改现有对象"的写法而不是返回新对象，因为 v2 的 `AgentEditor.update`
 * 给的是一个可变代理对象，语义就是就地改写。
 *
 * 注意：**不写 `id`**。v2 的 `update(id, fn)` 已经按 id 定位，
 * 而 id 是带 brand 的类型，覆写会破坏宿主内部一致性。
 *
 * variant 原样下发：若宿主目录里没有该 variant，由入口层提前把它补进 catalog，
 * 而不是在这里剔除（见 `v2/index.ts` 的补齐逻辑）。
 */
export function applyAgentDefinition(
  target: Record<string, unknown>,
  agent: V1AgentLike,
): void {
  const config = resolveConfig(agent);

  const mode = config.mode;
  if (mode === 'primary' || mode === 'subagent' || mode === 'all') {
    target.mode = mode;
  } else {
    target.mode = 'subagent';
  }

  if (config.prompt !== undefined) {
    // v1 用 prompt，v2 改名 system；两者语义都是"代理的常驻系统提示词"
    target.system = config.prompt;
  }
  if (agent.description !== undefined) {
    target.description = agent.description;
  }

  const model = toV2Model(config.model);
  if (model) {
    // 保留已有的变体（若 v1 侧未显式给出 variant）
    const existing = target.model as Record<string, unknown> | undefined;
    const merged: Record<string, unknown> = { ...model };
    if (config.variant !== undefined) {
      merged.variant = config.variant;
    } else if (existing && typeof existing.variant === 'string') {
      merged.variant = existing.variant;
    }
    target.model = merged;
  } else if (config.variant !== undefined) {
    // 模型字符串解析不出 provider 时，仍把 variant 合并进宿主已有的 model
    const existing = target.model as Record<string, unknown> | undefined;
    if (existing) target.model = { ...existing, variant: config.variant };
  }

  // temperature 之类的采样参数在 v2 归入 request.body
  const temperature = config.temperature;
  if (typeof temperature === 'number') {
    const request = (target.request as Record<string, unknown> | undefined) ?? {};
    const body = (request.body as Record<string, unknown> | undefined) ?? {};
    target.request = { ...request, body: { ...body, temperature } };
  }

  const permissions = toV2Permissions(config.permission);
  if (permissions.length > 0) {
    // v2 的 permissions 是规则数组，按官方「last matching rule wins」求值：
    // 宿主既有项在前、插件项在后，因此插件规则拥有最终判定权。合并细则：
    // - `cohub_graph_refresh`：**宿主既有规则优先**（用户的显式 deny / 只读覆盖必须保留，
    //   否则插件默认会把用户的拒绝改写回 allow）；
    // - 其它 action：同 action/resource 以插件声明为准（插件表达的是 cohub 的强制约束）。
    const existing = Array.isArray(target.permissions)
      ? (target.permissions as V2PermissionRule[])
      : [];
    const key = (r: V2PermissionRule) => `${r.action}\u0000${r.resource}`;
    const existingRefresh = existing.some((r) => r?.action === 'cohub_graph_refresh');
    const incomingRules = existingRefresh
      ? permissions.filter((r) => r.action !== 'cohub_graph_refresh')
      : permissions;
    const incoming = new Map(incomingRules.map((r) => [key(r), r]));
    // 插件对受控动作声明通配 deny 时，清掉宿主同 action 的所有旧规则：
    // 既覆盖同 key 的 allow，也避免宿主更宽的 allow 残留在规则链里。
    // 队员通常没有这些 action 的插件规则，因此他们的既有权限不受影响。
    const guarded = new Set(
      incomingRules
        .filter((r) => GUARDED_ACTIONS.has(r.action) && r.resource === '*' && r.effect === 'deny')
        .map((r) => r.action),
    );
    const kept = existing.filter((r) => {
      if (incoming.has(key(r))) return false;
      if (guarded.has(r.action)) return false;
      return true;
    });
    target.permissions = [...kept, ...incomingRules];
  }
}

/** zod 兼容层：只需要 `object()`，由调用方注入（见 `v2/index.ts` 的 `tool.schema`） */
export interface ZodLike {
  object: (shape: Record<string, unknown>) => unknown;
}

let zodRef: ZodLike | undefined;

/** 注入 zod 实现；不注入时工具参数原样下传（仅在无工具的纯代理场景安全） */
export function setZod(zod: ZodLike): void {
  zodRef = zod;
}

/**
 * 把 zod 的 `ZodRawShape` 包成 v2 `Tool.Info.input` 需要的单值 schema。
 *
 * v1 的 `tool({ args: shape })` 收的是字段表，v2 的 `tool.add({ input })` 要的是
 * 完整 schema。zod 4 的实例满足 StandardSchemaV1，包一层 `object()` 即可直接交给 v2，
 * 无需再转 JSON Schema。
 */
export function wrapToolInput(shape: unknown): unknown {
  if (!zodRef) return shape;
  try {
    return zodRef.object(shape as Record<string, unknown>);
  } catch {
    return shape;
  }
}
