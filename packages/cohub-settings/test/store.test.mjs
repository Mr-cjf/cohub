import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore, SettingsError } from '../src/store.mjs';

const adapter = {
  fields: [{ key: 'model', nullable: true }, { key: 'effort', options: ['low', 'high'] }],
  roleIds: ['worker'],
  paths: ({ homeDir, projectDir }) => ({ user: path.join(homeDir, 'user.json'), project: path.join(projectDir, 'project.json') }),
  preview: ({ documents, scope }) => ({ roles: [{ id: 'worker', fields: Object.fromEntries(['model', 'effort'].map(key => {
    const local = documents[scope]?.worker?.[key];
    const inherited = documents.user?.worker?.[key];
    return [key, { local: local === undefined ? { present: false } : { present: true, value: local }, effective: inherited === undefined ? {} : { value: inherited, source: 'user' } }];
  })) }], warnings: [] }),
  apply: ({ document, changes }) => {
    const result = structuredClone(document);
    for (const change of changes) {
      if (change.op === 'delete') { if (result.worker) delete result.worker[change.field]; }
      else { result.worker ??= {}; result.worker[change.field] = change.value; }
    }
    return result;
  }
};

async function fixture(options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cohub-settings-'));
  const homeDir = path.join(root, 'home');
  const projectDir = path.join(root, 'project');
  await Promise.all([mkdir(homeDir), mkdir(projectDir)]);
  const store = createStore({ adapters: { codex: adapter }, homeDir, projectDir, cwd: projectDir, ...options });
  return { root, homeDir, projectDir, store, dispose: () => rm(root, { recursive: true, force: true }) };
}

test('GET uses only injected scope targets and first PATCH creates a missing document', async t => {
  const f = await fixture(); t.after(f.dispose);
  const before = await f.store.get('codex', 'project');
  assert.equal(before.path, path.join(f.projectDir, 'project.json'));
  assert.equal(before.roles[0].fields.model.local.present, false);
  const after = await f.store.patch('codex', 'project', before.revision, { changes: [{ role: 'worker', field: 'effort', op: 'set', value: 'high' }] });
  assert.deepEqual(JSON.parse(await readFile(before.path, 'utf8')), { worker: { effort: 'high' } });
  assert.notEqual(after.revision, before.revision);
  assert.equal((await f.store.get('codex', 'user')).path, path.join(f.homeDir, 'user.json'));
});

test('rejects invalid scope and unsafe field, role, value, and entry shapes', async t => {
  const f = await fixture(); t.after(f.dispose);
  await assert.rejects(f.store.get('codex', '../outside'), e => e instanceof SettingsError && e.status === 400);
  const revision = (await f.store.get('codex', 'project')).revision;
  for (const change of [
    { role: 'constructor', field: 'model', op: 'set', value: 'x' },
    { role: 'worker', field: '../file', op: 'set', value: 'x' },
    { role: 'worker', field: 'effort', op: 'set', value: 'unlisted' },
    { role: 'worker', field: 'model', op: 'delete', value: 'x' },
    { role: 'worker', field: 'model', op: 'set', value: 'x'.repeat(513) },
    { role: 'worker', field: 'model', op: 'set', value: null, extra: true }
  ]) await assert.rejects(f.store.patch('codex', 'project', revision, { changes: [change] }), e => e instanceof SettingsError && e.status === 422);
});

test('strictly rejects malformed JSON documents without exposing their content', async t => {
  const f = await fixture(); t.after(f.dispose);
  const target = path.join(f.projectDir, 'project.json');
  await import('node:fs/promises').then(fs => fs.writeFile(target, '{"secret":"DO-NOT-ECHO",}', 'utf8'));
  await assert.rejects(f.store.get('codex', 'project'), e => e instanceof SettingsError && e.status === 422 && !e.message.includes('DO-NOT-ECHO'));
});

test('serializes competing writes and returns 409 for stale revision', async t => {
  const f = await fixture(); t.after(f.dispose);
  const revision = (await f.store.get('codex', 'project')).revision;
  const writes = await Promise.allSettled([
    f.store.patch('codex', 'project', revision, { changes: [{ role: 'worker', field: 'model', op: 'set', value: 'first' }] }),
    f.store.patch('codex', 'project', revision, { changes: [{ role: 'worker', field: 'model', op: 'set', value: 'second' }] })
  ]);
  assert.equal(writes.filter(x => x.status === 'fulfilled').length, 1);
  const rejected = writes.find(x => x.status === 'rejected');
  assert.equal(rejected.reason.status, 409);
  assert.ok(['first', 'second'].includes(JSON.parse(await readFile(path.join(f.projectDir, 'project.json'), 'utf8')).worker.model));
});

test('failed atomic replacement preserves original target and removes temporary file', async t => {
  const base = await fixture(); t.after(base.dispose);
  const target = path.join(base.projectDir, 'project.json');
  await import('node:fs/promises').then(fs => fs.writeFile(target, '{"worker":{"model":"original"}}\n', 'utf8'));
  const native = await import('node:fs/promises');
  const fs = { ...native, rename: async () => { throw new Error('injected rename failure'); } };
  const store = createStore({ adapters: { codex: adapter }, homeDir: base.homeDir, projectDir: base.projectDir, cwd: base.projectDir, fs });
  const before = await store.get('codex', 'project');
  await assert.rejects(store.patch('codex', 'project', before.revision, { changes: [{ role: 'worker', field: 'model', op: 'set', value: 'replacement' }] }), e => e instanceof SettingsError && e.status === 500);
  assert.equal(await readFile(target, 'utf8'), '{"worker":{"model":"original"}}\n');
  assert.deepEqual((await (await import('node:fs/promises')).readdir(base.projectDir)).filter(name => name.endsWith('.tmp')), []);
});

test('does not follow symlink targets', async t => {
  const f = await fixture(); t.after(f.dispose);
  await import('node:fs/promises').then(fs => fs.symlink(path.join(f.root, 'outside.json'), path.join(f.projectDir, 'project.json')));
  await assert.rejects(f.store.get('codex', 'project'), e => e instanceof SettingsError && e.status === 422);
});

test('revision covers inherited file changes and missing versus existing empty documents', async t => {
  const f = await fixture(); t.after(f.dispose);
  const { writeFile } = await import('node:fs/promises');
  const missing = await f.store.get('codex', 'project');
  await writeFile(path.join(f.homeDir, 'user.json'), '{}');
  const exists = await f.store.get('codex', 'project');
  assert.notEqual(exists.revision, missing.revision);
  await writeFile(path.join(f.homeDir, 'user.json'), '{ }\n');
  const reformatted = await f.store.get('codex', 'project');
  assert.notEqual(reformatted.revision, exists.revision);
  await assert.rejects(f.store.patch('codex', 'project', exists.revision, { changes: [{ role: 'worker', field: 'model', op: 'set', value: 'x' }] }), e => e.status === 409);
});
