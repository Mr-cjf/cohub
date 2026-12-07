import test from 'node:test';
import assert from 'node:assert/strict';
import { createSettingsServer } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { codexAdapter } from '../src/adapters/codex.mjs';
import { opencodeAdapter } from '../src/adapters/opencode.mjs';

const adapter = {
  fields: [{ key: 'model', nullable: false }], roleIds: ['worker'],
  paths: ({ projectDir, homeDir }) => ({ project: path.join(projectDir, 'project.json'), user: path.join(homeDir, 'user.json') }),
  preview: () => ({ roles: [{ id: 'worker', fields: { model: { local: { present: false }, effective: {} } } }], warnings: [] }),
  apply: ({ document, changes }) => ({ ...document, value: changes[0].value })
};

test('local server enforces bearer token, exact Host, same Origin and PATCH Origin', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cohub-settings-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home'), projectDir = path.join(root, 'project');
  await Promise.all([mkdir(homeDir), mkdir(projectDir)]);
  const store = createStore({ adapters: { codex: adapter }, homeDir, projectDir, cwd: projectDir });
  const app = createSettingsServer({ store, token: 'unit-test-token' });
  const { origin } = await app.listen();
  t.after(() => app.close());
  const endpoint = `${origin}/api/config?platform=codex&scope=project`;
  const noToken = await fetch(endpoint);
  assert.equal(noToken.status, 401);
  assert.deepEqual(await noToken.json(), { message: '需要本次启动的认证令牌' });
  const auth = { Authorization: 'Bearer unit-test-token' };
  const badHost = await new Promise((resolve, reject) => {
    http.get(endpoint, { headers: { ...auth, Host: '127.0.0.1:1' } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)); }).on('error', reject);
  });
  assert.equal(badHost, 403);
  const foreign = await fetch(endpoint, { headers: { ...auth, Origin: 'https://attacker.example' } });
  assert.equal(foreign.status, 403);
  const get = await fetch(endpoint, { headers: auth });
  assert.equal(get.status, 200);
  const { revision } = await get.json();
  const noOrigin = await fetch(endpoint, { method: 'PATCH', headers: { ...auth, 'Content-Type': 'application/json', 'If-Match': revision }, body: JSON.stringify({ changes: [{ role: 'worker', field: 'model', op: 'set', value: 'safe' }] }) });
  assert.equal(noOrigin.status, 403);
  const headers = { ...auth, Origin: origin, 'Content-Type': 'application/json', 'If-Match': revision };
  assert.equal((await fetch(endpoint, { method: 'PATCH', headers, body: '{broken' })).status, 422);
  assert.equal((await fetch(endpoint, { method: 'PATCH', headers, body: JSON.stringify({ changes: [{ role: 'worker', field: 'secret', op: 'set', value: 'x' }] }) })).status, 422);
  assert.equal((await fetch(`${endpoint}&path=outside`, { headers: auth })).status, 400);
  const saved = await fetch(endpoint, { method: 'PATCH', headers: { ...headers, 'If-Match': `"${revision}"` }, body: JSON.stringify({ changes: [{ role: 'worker', field: 'model', op: 'set', value: 'safe' }] }) });
  assert.equal(saved.status, 200);
  assert.notEqual((await saved.json()).revision, revision);
  assert.equal((await fetch(endpoint, { method: 'PATCH', headers, body: JSON.stringify({ changes: [{ role: 'worker', field: 'model', op: 'set', value: 'stale' }] }) })).status, 409);
  assert.equal(app.server.address().address, '127.0.0.1');
});

test('serves only whitelisted static assets with safe headers', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cohub-settings-static-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = createSettingsServer({ store: {}, publicDir: root, token: 'local' });
  const { origin } = await app.listen(); t.after(() => app.close());
  const response = await fetch(origin);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
});

test('real adapter integration opens public assets and saves both platforms in isolated directories', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cohub-settings-integration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home'), projectDir = path.join(root, 'project');
  await Promise.all([mkdir(homeDir), mkdir(projectDir)]);
  const store = createStore({ adapters: { codex: codexAdapter, opencode: opencodeAdapter }, homeDir, projectDir, cwd: projectDir, env: {} });
  const app = createSettingsServer({ store, publicDir: fileURLToPath(new URL('../public/', import.meta.url)), token: 'integration-only' });
  const { origin } = await app.listen(); t.after(() => app.close());
  for (const [asset, mime] of [['/', 'text/html'], ['/app.js', 'text/javascript'], ['/style.css', 'text/css']]) {
    const response = await fetch(origin + asset);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('content-type').startsWith(mime));
  }
  for (const platform of ['codex', 'opencode']) for (const scope of ['user', 'project']) {
    const endpoint = `${origin}/api/config?platform=${platform}&scope=${scope}`;
    const auth = { Authorization: 'Bearer integration-only' };
    const before = await (await fetch(endpoint, { headers: auth })).json();
    assert.ok(before.path.startsWith(root));
    assert.ok(before.roles.some(role => role.id === 'co-designer'));
    const response = await fetch(endpoint, { method: 'PATCH', headers: { ...auth, Origin: origin, 'Content-Type': 'application/json', 'If-Match': before.revision }, body: JSON.stringify({ changes: [{ role: 'co-designer', field: 'model', op: 'set', value: 'isolated-test-model' }] }) });
    assert.equal(response.status, 200);
    const after = await response.json();
    assert.equal(after.roles.find(role => role.id === 'co-designer').fields.model.local.value, 'isolated-test-model');
  }
});
