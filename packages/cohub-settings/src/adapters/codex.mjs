import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// 与 resolve-agents.mjs 的白名单保持一致；Council 使用独立 loader。
const roles = ['co-orchestrator', 'co-planner', 'co-oracle', 'co-librarian', 'co-explorer', 'co-designer', 'co-fixer', 'co-observer', 'co-council', 'co-rule-user', 'co-rule-project', 'co-rule-app'];
const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const fields = [{ key: 'model', label: '模型', nullable: true }, { key: 'reasoning_effort', label: '推理强度', options: efforts, nullable: true }];
const own = (value, key) => Object.hasOwn(value, key);
function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new TypeError(`${label} must be a JSON object`);
  return value;
}
function child(parent, key, label) {
  return own(parent, key) ? object(parent[key], label) : undefined;
}
function settings(document, role, label) {
  if (document === undefined) return undefined;
  const subagents = child(object(document, label), 'subagents', `${label}.subagents`);
  if (!subagents) return undefined;
  if (role === '$defaults') return child(subagents, 'defaults', `${label}.subagents.defaults`);
  const entries = child(subagents, 'roles', `${label}.subagents.roles`);
  return entries && child(entries, role, `${label}.subagents.roles.${role}`);
}
function fieldValue(entry, key, label) {
  if (!entry || !own(entry, key)) return { present: false };
  const value = entry[key];
  if (value !== null && (typeof value !== 'string' || !value.trim() || (key === 'reasoning_effort' && !efforts.includes(value)))) throw new TypeError(`${label}.${key} must be a supported non-empty string or null`);
  return { present: true, value };
}
function scopeName(scope) {
  if (scope !== 'user' && scope !== 'project') throw new TypeError('scope must be user or project');
  return scope;
}

export const codexAdapter = {
  fields,
  roleIds: ['$defaults', ...roles],
  requiredLayers: ['env'],
  paths({ homeDir, projectDir, env = {}, cwd = process.cwd() } = {}) {
    // 显式 homeDir 与宿主的隔离测试入口一致，优先于 CODEX_HOME。
    const userRoot = homeDir !== undefined ? join(homeDir, '.codex') : (env.CODEX_HOME || join(homedir(), '.codex'));
    const legacyRoot = homeDir !== undefined ? join(homeDir, '.config') : (env.CODEX_HOME ? join(env.CODEX_HOME, '.config') : join(homedir(), '.config'));
    const paths = { user: resolve(userRoot, 'oh-my-codex-cohub', 'config.json'), project: resolve(projectDir ?? cwd, '.codex', 'cohub.json'), legacy: resolve(legacyRoot, 'oh-my-codex-cohub', 'config.json') };
    // 宿主的 COHUB_CONFIG 使用进程 cwd；选择其他项目不会改变其相对路径基准。
    if (env.COHUB_CONFIG) paths.env = resolve(env.COHUB_CONFIG);
    return paths;
  },
  preview({ documents = {}, scope = 'project' } = {}) {
    scopeName(scope);
    const layers = ['legacy', 'user', 'env', 'project'];
    const warnings = ['预览仅合并持久配置；不包含单次 CLI / task overrides，也不验证运行时 capabilities、模型可用性或 fork_turns 支持。', 'null 表示显式恢复运行时继承；删除字段表示继续继承较低配置层。Council 由独立 loader 解析。'];
    for (const layer of layers) {
      if (documents[layer] !== undefined && own(object(documents[layer], layer), 'agents')) warnings.push(`${layer}: legacy agents 模型设置被忽略，请使用 subagents。`);
    }
    return {
      roles: codexAdapter.roleIds.map((id) => ({ id, fields: Object.fromEntries(fields.map(({ key }) => {
        const local = fieldValue(settings(documents[scope], id, scope), key, scope);
        let effective = {};
        let origin;
        for (const layer of layers) {
          const defaults = fieldValue(settings(documents[layer], '$defaults', layer), key, layer);
          if (defaults.present) { effective = { value: defaults.value, source: layer }; origin = '$defaults'; }
          if (id !== '$defaults') {
            const role = fieldValue(settings(documents[layer], id, layer), key, layer);
            if (role.present) { effective = { value: role.value, source: layer }; origin = id; }
          }
        }
        return [key, { local, effective, ...(origin ? { note: `工作区逐字段合并，来源 ${effective.source} / ${origin}。` } : {}) }];
      })) })),
      warnings,
    };
  },
  apply({ document, changes, scope = 'project' }) {
    scopeName(scope);
    const result = document === undefined ? {} : structuredClone(object(document, 'document'));
    for (const change of changes) {
      const { role, field, op, value } = change;
      if (!codexAdapter.roleIds.includes(role) || !fields.some(({ key }) => key === field) || !['set', 'delete'].includes(op)) throw new TypeError('Unsupported Codex change');
      if (op === 'set') fieldValue({ [field]: value }, field, role);
      // 先验证目标路径；不能把 null、数组或标量悄悄替换为对象。
      const existing = settings(result, role, 'document');
      if (op === 'delete') {
        if (existing) delete existing[field];
        continue;
      }
      result.subagents ??= {};
      if (role === '$defaults') result.subagents.defaults ??= {};
      else { result.subagents.roles ??= {}; result.subagents.roles[role] ??= {}; }
      settings(result, role, 'document')[field] = value;
    }
    return result;
  },
};
