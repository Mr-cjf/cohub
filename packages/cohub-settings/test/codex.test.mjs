import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { codexAdapter as adapter } from '../src/adapters/codex.mjs';
import { COHUB_ROLES, resolveAgentConfig } from '../../oh-my-codex-cohub/scripts/resolve-agents.mjs';

const role = 'co-designer';
const config = (defaults = {}, value = {}) => ({ subagents: { defaults, roles: { [role]: value } } });
const field = (documents, key = 'model', scope = 'project', id = role) => adapter.preview({ documents, scope }).roles.find((r) => r.id === id).fields[key];

test('适配器函数可作为独立表单回调使用', () => {
  const { preview, apply } = adapter;
  assert.equal(preview({ documents: {} }).roles.length, 13);
  assert.deepEqual(apply({ changes: [{ role, field: 'model', op: 'set', value: 'new' }] }), { subagents: { roles: { [role]: { model: 'new' } } } });
});

test('角色、档位及 null 元数据与 Codex 对齐', () => {
  assert.deepEqual(adapter.roleIds, ['$defaults', ...COHUB_ROLES]);
  assert.deepEqual(adapter.fields.find((f) => f.key === 'reasoning_effort').options, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.ok(adapter.fields.every((f) => f.nullable));
});

test('纯路径计算包含 legacy、CODEX_HOME、环境和项目继承层', () => {
  const cwd = resolve('fixture-workspace');
  const codexHome = resolve('fixture-codex-home');
  const paths = adapter.paths({ cwd, env: { CODEX_HOME: codexHome, COHUB_CONFIG: './override.json' } });
  assert.equal(paths.user, join(codexHome, 'oh-my-codex-cohub', 'config.json'));
  assert.equal(paths.legacy, join(codexHome, '.config', 'oh-my-codex-cohub', 'config.json'));
  assert.equal(paths.env, resolve('override.json'));
  assert.equal(paths.project, join(cwd, '.codex', 'cohub.json'));
  const isolated = adapter.paths({ homeDir: resolve('fixture-home'), cwd, env: { CODEX_HOME: codexHome } });
  assert.equal(isolated.user, resolve('fixture-home', '.codex', 'oh-my-codex-cohub', 'config.json'));
  assert.equal(isolated.legacy, resolve('fixture-home', '.config', 'oh-my-codex-cohub', 'config.json'));
});

test('层内默认后角色、层间逐字段覆盖，局部值与工作区来源分开', () => {
  const documents = {
    legacy: config({ model: 'legacy', reasoning_effort: 'low' }),
    user: config({}, { model: 'user-role' }),
    env: config({ model: 'env-default' }),
    project: config({}, { reasoning_effort: 'max' }),
  };
  assert.deepEqual(field(documents, 'model', 'user').local, { present: true, value: 'user-role' });
  assert.deepEqual(field(documents).local, { present: false });
  assert.deepEqual(field(documents).effective, { value: 'env-default', source: 'env' });
  assert.deepEqual(field(documents, 'reasoning_effort').effective, { value: 'max', source: 'project' });
  assert.deepEqual(field(documents, 'model', 'project', '$defaults').effective, { value: 'env-default', source: 'env' });
  const resolved = resolveAgentConfig(role, Object.entries(documents).map(([source, config]) => ({ source, config })), {
    capabilities: { models: [{ id: 'env-default', reasoning_efforts: ['max'] }], inherited: {}, supports: { model: true, reasoning_effort: true, fork_turns_none: true } },
  });
  assert.equal(resolved.model, field(documents).effective.value);
  assert.equal(resolved.reasoning_effort, field(documents, 'reasoning_effort').effective.value);
});

test('null 是显式继承运行时；delete 恢复下层配置，且不改原文档', () => {
  const user = config({ model: 'user-model' });
  const original = { council: { api_key: 'secret' }, title: 'keep' };
  const project = adapter.apply({ document: original, changes: [{ role, field: 'model', op: 'set', value: null }] });
  assert.deepEqual(field({ user, project }).effective, { value: null, source: 'project' });
  const removed = adapter.apply({ document: project, changes: [{ role, field: 'model', op: 'delete' }] });
  assert.deepEqual(field({ user, project: removed }).effective, { value: 'user-model', source: 'user' });
  assert.deepEqual(original, { council: { api_key: 'secret' }, title: 'keep' });
  assert.deepEqual(project.council, original.council);
});

test('legacy agents 被忽略，预览只输出允许字段且提示能力限制', () => {
  const preview = adapter.preview({ documents: { legacy: { agents: { [role]: { model: 'ignored', api_key: 'secret' } }, council: { api_key: 'secret' } } } });
  assert.deepEqual(field({ legacy: { agents: { [role]: { model: 'ignored' } } } }).effective, {});
  assert.match(preview.warnings.join(' '), /legacy agents/);
  assert.match(preview.warnings.join(' '), /capabilities/);
  assert.ok(!JSON.stringify(preview).includes('secret'));
  assert.ok(preview.roles.every((r) => Object.keys(r.fields).join(',') === 'model,reasoning_effort'));
});

test('缺文件可创建；修改默认值时保留未知内容和 Council', () => {
  assert.deepEqual(adapter.apply({ document: undefined, changes: [{ role, field: 'model', op: 'delete' }] }), {});
  const original = { agents: { keep: true }, council: { keep: true }, subagents: { defaults: { model: 'old', prompt: 'keep' }, roles: { other: { keep: true } } } };
  const result = adapter.apply({ document: original, changes: [{ role: '$defaults', field: 'model', op: 'set', value: 'new' }] });
  assert.equal(result.subagents.defaults.prompt, 'keep');
  assert.deepEqual(result.subagents.roles, original.subagents.roles);
  assert.equal(original.subagents.defaults.model, 'old');
});

for (const document of [null, [], { subagents: null }, { subagents: [] }, { subagents: { roles: 'bad' } }, { subagents: { roles: { [role]: null } } }]) {
  test(`拒绝无效的编辑容器 ${JSON.stringify(document)}`, () => {
    for (const op of ['set', 'delete']) assert.throws(() => adapter.apply({ document, changes: [{ role, field: 'model', op, value: 'new' }] }), TypeError);
  });
}

test('默认容器无效时拒绝编辑，拒绝越界字段', () => {
  assert.throws(() => adapter.apply({ document: { subagents: { defaults: [] } }, changes: [{ role: '$defaults', field: 'model', op: 'delete' }] }), TypeError);
  assert.throws(() => adapter.apply({ changes: [{ role: '__proto__', field: 'model', op: 'set', value: 'x' }] }), TypeError);
  assert.throws(() => adapter.apply({ changes: [{ role, field: 'prompt', op: 'set', value: 'x' }] }), TypeError);
});
