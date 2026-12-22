import { homedir } from 'node:os';
import { resolve } from 'node:path';

// src/index.ts 实际注册角色，包括 OpenCode 专有 GPT 编排者。
const roles = ['co-orchestrator', 'co-orchestrator-gpt', 'co-oracle', 'co-librarian', 'co-explorer', 'co-designer', 'co-fixer', 'co-observer', 'co-council', 'co-rule-user', 'co-rule-project', 'co-rule-app', 'co-planner'];
const fields = [{ key: 'model', label: '模型', nullable: false }, { key: 'variant', label: '推理档位', nullable: false }];
const own = (value, key) => Object.hasOwn(value, key);
function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new TypeError(`${label} must be a JSON object`);
  return value;
}
function agents(document, label) {
  if (document === undefined) return undefined;
  object(document, label);
  return own(document, 'agents') ? object(document.agents, `${label}.agents`) : undefined;
}
function entry(document, role, label) {
  const entries = agents(document, label);
  return entries && own(entries, role) ? object(entries[role], `${label}.agents.${role}`) : undefined;
}
function fieldValue(settings, key, label) {
  if (!settings || !own(settings, key)) return { present: false };
  const value = settings[key];
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label}.${key} must be a non-empty string`);
  return { present: true, value };
}
function scopeName(scope) {
  if (scope !== 'user' && scope !== 'project') throw new TypeError('scope must be user or project');
  return scope;
}

export const opencodeAdapter = {
  fields,
  roleIds: roles,
  paths({ homeDir = homedir(), projectDir, cwd = process.cwd() } = {}) {
    return { user: resolve(homeDir, '.config', 'opencode', 'oh-my-opencode-cohub.json'), project: resolve(projectDir ?? cwd, '.opencode', 'oh-my-opencode-cohub.json') };
  },
  preview({ documents = {}, scope = 'project' } = {}) {
    scopeName(scope);
    const warnings = ['项目角色以整个对象遮蔽用户角色，不逐字段合并。删除字段后，只有完全空的角色对象会被清理以恢复用户继承；prompt 或未知键会保留遮蔽。', '预览仅包含 CoHub 持久配置；variant 是否可用由宿主和模型决定，宿主其他配置也可能覆盖此结果。'];
    return {
      roles: roles.map((id) => {
        const localEntry = entry(documents[scope], id, scope);
        const user = entry(documents.user, id, 'user');
        const project = entry(documents.project, id, 'project');
        const source = project !== undefined ? 'project' : user !== undefined ? 'user' : undefined;
        const merged = project !== undefined ? project : user;
        return { id, fields: Object.fromEntries(fields.map(({ key }) => {
          const local = fieldValue(localEntry, key, scope);
          const value = fieldValue(merged, key, source ?? 'default');
          const effective = value.present ? { value: value.value, source } : {};
          const hidden = project !== undefined && user !== undefined && own(user, key);
          return [key, { local, effective, ...(hidden ? { note: '项目角色整对象遮蔽用户角色；缺失字段使用宿主默认，不回退用户同名字段。' } : {}) }];
        })) };
      }),
      warnings,
    };
  },
  apply({ document, changes, scope = 'project' }) {
    scopeName(scope);
    const result = document === undefined ? {} : structuredClone(object(document, 'document'));
    for (const { role, field, op, value } of changes) {
      if (!roles.includes(role) || !fields.some(({ key }) => key === field) || !['set', 'delete'].includes(op)) throw new TypeError('Unsupported OpenCode change');
      if (op === 'set') fieldValue({ [field]: value }, field, role);
      const existing = entry(result, role, 'document');
      if (op === 'delete') {
        if (existing) {
          delete existing[field];
          // prompt / 未知键即使值为空也必须保留。
          if (Object.keys(existing).length === 0) delete result.agents[role];
        }
        continue;
      }
      result.agents ??= {};
      result.agents[role] ??= {};
      result.agents[role][field] = value;
    }
    return result;
  },
};
