import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { opencodeAdapter as adapter } from '../src/adapters/opencode.mjs';

const role = 'co-designer';
const config = (value) => ({ agents: { [role]: value } });
const field = (documents, key = 'model', scope = 'project') => adapter.preview({ documents, scope }).roles.find((r) => r.id === role).fields[key];

test('13 个真实角色，包括 GPT 编排者；字段不支持 null', () => {
  assert.equal(adapter.roleIds.length, 13);
  assert.ok(adapter.roleIds.includes('co-orchestrator-gpt'));
  assert.ok(!adapter.roleIds.includes('$defaults'));
  assert.deepEqual(adapter.fields.map((f) => f.key), ['model', 'variant']);
  assert.ok(adapter.fields.every((f) => f.nullable === false));
});

test('用户和项目路径按 loader 计算，不受无关环境变量影响', () => {
  const paths = adapter.paths({ homeDir: resolve('fixture-home'), projectDir: resolve('fixture-project'), env: { CODEX_HOME: 'ignored' } });
  assert.deepEqual(paths, { user: resolve('fixture-home', '.config', 'opencode', 'oh-my-opencode-cohub.json'), project: resolve('fixture-project', '.opencode', 'oh-my-opencode-cohub.json') });
});

test('项目角色整对象覆盖，不将缺失 variant 回退到用户；显示局部与最终值', () => {
  const documents = { user: config({ model: 'user-model', variant: 'max' }), project: config({ model: 'project-model' }) };
  assert.deepEqual(field(documents, 'model', 'user').local, { present: true, value: 'user-model' });
  assert.deepEqual(field(documents, 'model', 'user').effective, { value: 'project-model', source: 'project' });
  assert.deepEqual(field(documents, 'variant').effective, {});
  assert.match(field(documents, 'variant').note, /整对象遮蔽/);
});

test('项目没有同名角色才继承用户；空角色仍然遮蔽', () => {
  const user = config({ model: 'user-model' });
  assert.deepEqual(field({ user }).effective, { value: 'user-model', source: 'user' });
  assert.deepEqual(field({ user, project: config({}) }).effective, {});
  assert.deepEqual(field({ user, project: {} }).effective, { value: 'user-model', source: 'user' });
});

test('删除最后字段清理空角色恢复继承；保留其他角色、Council 和原文档', () => {
  const original = { agents: { [role]: { model: 'project' }, 'co-oracle': { model: 'other' } }, council: { api_key: 'secret' }, context: { keep: true } };
  const result = adapter.apply({ document: original, changes: [{ role, field: 'model', op: 'delete' }] });
  assert.ok(!Object.hasOwn(result.agents, role));
  assert.deepEqual(result.agents['co-oracle'], original.agents['co-oracle']);
  assert.deepEqual(result.council, original.council);
  assert.deepEqual(result.context, original.context);
  assert.equal(original.agents[role].model, 'project');
  assert.deepEqual(field({ user: config({ model: 'user' }), project: result }).effective, { value: 'user', source: 'user' });
});

for (const retained of [{ prompt: 'private prompt' }, { prompt: '' }, { custom: null }]) {
  test(`保留 prompt 或未知键的角色 ${JSON.stringify(retained)}`, () => {
    const result = adapter.apply({ document: config({ model: 'project', ...retained }), changes: [{ role, field: 'model', op: 'delete' }] });
    assert.deepEqual(result.agents[role], retained);
    assert.deepEqual(field({ user: config({ model: 'user' }), project: result }).effective, {});
  });
}

test('不回显 Council 密钥或 prompt，不枚举未知角色', () => {
  const document = { ...config({ model: 'provider/model', variant: 'custom', prompt: 'secret' }), council: { api_key: 'secret' } };
  const preview = adapter.preview({ documents: { user: document } });
  assert.ok(!JSON.stringify(preview).includes('secret'));
  assert.ok(preview.roles.every((r) => Object.keys(r.fields).join(',') === 'model,variant'));
  assert.match(preview.warnings.join(' '), /variant/);
});

test('缺文件可创建，无操作删除不会构造角色', () => {
  assert.deepEqual(adapter.apply({ document: undefined, changes: [{ role, field: 'variant', op: 'delete' }] }), {});
  assert.deepEqual(adapter.apply({ document: undefined, changes: [{ role, field: 'variant', op: 'set', value: 'max' }] }), config({ variant: 'max' }));
});

for (const document of [null, [], { agents: null }, { agents: [] }, { agents: { [role]: null } }, { agents: { [role]: [] } }]) {
  test(`严格拒绝无效编辑容器 ${JSON.stringify(document)}`, () => {
    for (const op of ['set', 'delete']) assert.throws(() => adapter.apply({ document, changes: [{ role, field: 'model', op, value: 'new' }] }), TypeError);
  });
}

test('拒绝空白、null、越界字段和未知角色', () => {
  for (const value of [null, '', '  ', 1, {}]) assert.throws(() => adapter.apply({ changes: [{ role, field: 'model', op: 'set', value }] }), TypeError);
  assert.throws(() => adapter.apply({ changes: [{ role, field: 'prompt', op: 'set', value: 'x' }] }), TypeError);
  assert.throws(() => adapter.apply({ changes: [{ role: '__proto__', field: 'model', op: 'set', value: 'x' }] }), TypeError);
});
