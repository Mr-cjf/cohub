import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createStore, SettingsError } from '../src/store.mjs';
import { codexAdapter } from '../src/adapters/codex.mjs';
import { opencodeAdapter } from '../src/adapters/opencode.mjs';
import { resolveAgent } from '../../oh-my-codex-cohub/scripts/resolve-agents.mjs';

const role = 'co-designer';
const config = model => ({ subagents: { defaults: { model } } });
const cell = view => view.roles.find(item => item.id === role).fields.model;
const capabilities = {
  models: ['legacy-model', 'user-model', 'env-model', 'project-model', 'saved-model'].map(id => ({ id, reasoning_efforts: ['low', 'high'] })),
  inherited: { model: 'user-model' },
  supports: { model: true, reasoning_effort: true, fork_turns_none: true }
};

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'cohub-settings-paths-'));
  const f = { root, homeDir: path.join(root, 'home'), codexHome: path.join(root, 'codex-home'), projectDir: path.join(root, 'project'), launchDir: path.join(root, 'launch') };
  await Promise.all([f.homeDir, f.codexHome, f.projectDir, f.launchDir].map(directory => mkdir(directory)));
  t.after(async () => { await f.close?.(); await rm(root, { recursive: true, force: true }); });
  return f;
}
async function save(filename, document) {
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, JSON.stringify(document));
}
function store(options) { return createStore({ adapters: { codex: codexAdapter }, ...options }); }
function compareHost(view, options) {
  const result = resolveAgent(role, { ...options, capabilities });
  assert.equal(cell(view).effective.value, result.model);
  assert.equal(cell(view).effective.source, result.fieldSources?.model?.source);
  return result;
}
const change = { changes: [{ role, field: 'model', op: 'set', value: 'saved-model' }] };

test('省略 homeDir 时 store 使用绝对 CODEX_HOME 的 legacy 和 user，PATCH 目标与宿主一致', async t => {
  const f = await fixture(t);
  const env = { CODEX_HOME: f.codexHome };
  const legacy = path.join(f.codexHome, '.config', 'oh-my-codex-cohub', 'config.json');
  const user = path.join(f.codexHome, 'oh-my-codex-cohub', 'config.json');
  const options = { projectDir: f.projectDir, env };
  const app = store(options);
  await save(legacy, config('legacy-model'));
  const inherited = await app.get('codex', 'user');
  assert.equal(inherited.path, user);
  compareHost(inherited, { cwd: f.projectDir, env });
  const document = { ...config('user-model'), council: { keep: true }, agents: { [role]: { prompt: '保留原提示词' } } };
  await save(user, document);
  const before = await app.get('codex', 'user');
  compareHost(before, { cwd: f.projectDir, env });
  const after = await app.patch('codex', 'user', before.revision, change);
  const resolved = compareHost(after, { cwd: f.projectDir, env });
  assert.equal(path.resolve(resolved.fieldSources.model.path), after.path);
  const written = JSON.parse(await readFile(user, 'utf8'));
  assert.deepEqual(written.council, document.council);
  assert.deepEqual(written.agents, document.agents);
  assert.deepEqual(JSON.parse(await readFile(legacy, 'utf8')), config('legacy-model'));
});

test('显式 homeDir 优先于 CODEX_HOME，legacy 和 user 均保持隔离', async t => {
  const f = await fixture(t);
  const env = { CODEX_HOME: f.codexHome };
  const legacy = path.join(f.homeDir, '.config', 'oh-my-codex-cohub', 'config.json');
  const user = path.join(f.homeDir, '.codex', 'oh-my-codex-cohub', 'config.json');
  await save(legacy, config('legacy-model'));
  await save(user, config('user-model'));
  const ignored = path.join(f.codexHome, 'oh-my-codex-cohub', 'config.json');
  await mkdir(path.dirname(ignored), { recursive: true });
  await writeFile(ignored, '{invalid JSON');
  const app = store({ homeDir: f.homeDir, projectDir: f.projectDir, env });
  const before = await app.get('codex', 'user');
  assert.equal(before.path, user);
  compareHost(before, { homeDir: f.homeDir, cwd: f.projectDir, env });
  const after = await app.patch('codex', 'user', before.revision, { changes: [{ role: '$defaults', field: 'model', op: 'delete' }] });
  assert.deepEqual(cell(after).effective, { value: 'legacy-model', source: 'legacy' });
  compareHost(after, { homeDir: f.homeDir, cwd: f.projectDir, env });
  assert.equal(await readFile(ignored, 'utf8'), '{invalid JSON');
});

test('相对 CODEX_HOME 使用进程 cwd，指定 projectDir 不会改变 user 或 legacy', async t => {
  const f = await fixture(t);
  const env = { CODEX_HOME: path.relative(process.cwd(), f.codexHome) };
  const legacy = path.join(f.codexHome, '.config', 'oh-my-codex-cohub', 'config.json');
  const user = path.join(f.codexHome, 'oh-my-codex-cohub', 'config.json');
  const app = store({ projectDir: f.projectDir, cwd: f.projectDir, env });
  await save(legacy, config('legacy-model'));
  const before = await app.get('codex', 'user');
  assert.equal(before.path, user);
  compareHost(before, { cwd: f.projectDir, env });
  await save(user, config('user-model'));
  compareHost(await app.get('codex', 'project'), { cwd: f.projectDir, env });
  assert.equal((await app.get('codex', 'project')).path, path.join(f.projectDir, '.codex', 'cohub.json'));
});

test('相对 COHUB_CONFIG 与宿主 resolve(globalPath) 一致，项目配置仍落在指定 projectDir', async t => {
  const f = await fixture(t);
  const filename = path.join(f.launchDir, 'override.json');
  await save(filename, config('env-model'));
  const env = { CODEX_HOME: f.codexHome, COHUB_CONFIG: path.relative(process.cwd(), filename) };
  assert.equal(codexAdapter.paths({ projectDir: f.projectDir, cwd: f.projectDir, env }).env, filename);
  const app = store({ projectDir: f.projectDir, cwd: f.projectDir, env });
  const before = await app.get('codex', 'project');
  assert.equal(before.path, path.join(f.projectDir, '.codex', 'cohub.json'));
  const resolved = compareHost(before, { cwd: f.projectDir, env });
  assert.equal(resolved.fieldSources.model.path, filename);
  const after = await app.patch('codex', 'project', before.revision, change);
  compareHost(after, { cwd: f.projectDir, env });
  assert.deepEqual(JSON.parse(await readFile(filename, 'utf8')), config('env-model'));
});

test('显式 COHUB_CONFIG 缺失时拒绝预览和写入，符合宿主不回退规则', async t => {
  const f = await fixture(t);
  const env = { CODEX_HOME: f.codexHome, COHUB_CONFIG: path.join(f.launchDir, 'missing.json') };
  await save(path.join(f.codexHome, 'oh-my-codex-cohub', 'config.json'), config('user-model'));
  assert.throws(() => resolveAgent(role, { cwd: f.projectDir, env, capabilities }), /COHUB_CONFIG file does not exist/);
  const app = store({ projectDir: f.projectDir, env });
  const missing = error => error instanceof SettingsError && error.status === 422 && error.message === '显式指定的配置文件不存在';
  await assert.rejects(app.get('codex', 'project'), missing);
  await assert.rejects(app.patch('codex', 'project', '0'.repeat(64), change), missing);
  await assert.rejects(readFile(path.join(f.projectDir, '.codex', 'cohub.json')), { code: 'ENOENT' });
});

test('Codex 缺失的 legacy、user、project 层均参与 revision，新增空层会使旧 PATCH 冲突', async t => {
  const f = await fixture(t);
  const env = { CODEX_HOME: f.codexHome };
  const paths = codexAdapter.paths({ projectDir: f.projectDir, env });
  const app = store({ projectDir: f.projectDir, env });
  const missing = await app.get('codex', 'project');
  assert.equal((await app.get('codex', 'project')).revision, missing.revision);
  for (const layer of ['legacy', 'user', 'project']) {
    await save(paths[layer], {});
    const present = await app.get('codex', 'project');
    assert.notEqual(present.revision, missing.revision, layer);
    await assert.rejects(app.patch('codex', 'project', missing.revision, change), error => error.status === 409);
    await rm(paths[layer]);
    assert.equal((await app.get('codex', 'project')).revision, missing.revision, layer);
  }
});

test('省略 homeDir 时 OpenCode 仍默认系统 home；只用虚拟缺失文件系统验证', async () => {
  const absent = async () => { throw Object.assign(new Error('fixture missing'), { code: 'ENOENT' }); };
  const app = createStore({ adapters: { opencode: opencodeAdapter }, env: {}, fs: { lstat: absent, open: absent } });
  const view = await app.get('opencode', 'user');
  assert.equal(view.path, path.join(homedir(), '.config', 'opencode', 'oh-my-opencode-cohub.json'));
});

for (const relativeHome of [false, true]) {
  test(`CLI --project 隔离 GET/PATCH：${relativeHome ? '相对' : '绝对'} CODEX_HOME 与相对 COHUB_CONFIG`, { timeout: 15000 }, async t => {
    const f = await fixture(t);
    const global = path.join(f.launchDir, 'override.json');
    const decoy = path.join(f.projectDir, 'override.json');
    const user = path.join(f.codexHome, 'oh-my-codex-cohub', 'config.json');
    await Promise.all([save(global, config('env-model')), save(decoy, config('project-model')), save(user, { ...config('user-model'), council: { keep: true } })]);
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.mjs', import.meta.url)), '--project', f.projectDir], {
      cwd: f.launchDir,
      env: { ...process.env, HOME: f.homeDir, USERPROFILE: f.homeDir, CODEX_HOME: relativeHome ? path.relative(f.launchDir, f.codexHome) : f.codexHome, COHUB_CONFIG: 'override.json' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const closed = once(child, 'close');
    f.close = async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; };
    let output = '', stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`CLI 启动超时：${stderr}`)), 5000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`CLI 提前退出 ${code}：${stderr}`)); });
      child.stdout.setEncoding('utf8').on('data', chunk => {
        output += chunk;
        const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/#token=[a-f0-9]+/);
        if (match) { clearTimeout(timer); resolve(new URL(match[0])); }
      });
    });
    const auth = { Authorization: `Bearer ${url.hash.slice('#token='.length)}` };
    for (const [scope, target] of [['user', user], ['project', path.join(f.projectDir, '.codex', 'cohub.json')]]) {
      const endpoint = `${url.origin}/api/config?platform=codex&scope=${scope}`;
      const response = await fetch(endpoint, { headers: auth, signal: AbortSignal.timeout(3000) });
      assert.equal(response.status, 200);
      const before = await response.json();
      assert.equal(before.path, target);
      assert.deepEqual(cell(before).effective, { value: 'env-model', source: 'env' });
      const patch = await fetch(endpoint, { method: 'PATCH', headers: { ...auth, Origin: url.origin, 'Content-Type': 'application/json', 'If-Match': before.revision }, body: JSON.stringify(change), signal: AbortSignal.timeout(3000) });
      assert.equal(patch.status, 200);
      assert.equal(cell(await patch.json()).local.value, 'saved-model');
      assert.equal(JSON.parse(await readFile(target, 'utf8')).subagents.roles[role].model, 'saved-model');
    }
    assert.deepEqual(JSON.parse(await readFile(global, 'utf8')), config('env-model'));
    assert.deepEqual(JSON.parse(await readFile(decoy, 'utf8')), config('project-model'));
    assert.deepEqual(JSON.parse(await readFile(user, 'utf8')).council, { keep: true });
  });
}
