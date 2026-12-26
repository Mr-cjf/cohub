// fixture 数据；控制器执行真实源码，DOM 验证另由 Playwright fixture 完成。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../src/client/compact-confirmation.js', import.meta.url), 'utf8');
const { createCompactController, createCompactBridge, renderCompactConfirmation, installCompactConfirmation } = new Function('React', source + '\nreturn {createCompactController, createCompactBridge, renderCompactConfirmation, installCompactConfirmation};')({ createElement: (...args: any[]) => args });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
let count = 0;
async function test(name: string, fn: () => any) { await fn(); count++; console.log('PASS ' + name); }
function fixture(extra: any = {}) {
  let data: any = { sessionId: 'a', epoch: 'e1', nonce: 'n1', idle: true, offer: true, pressureTokens: 95000, thresholdTokens: 100000 };
  const calls: any[] = [], memory = new Map();
  let answer: any = { kind: 'ok' };
  const bridge: any = { read: async () => data, act: async (...args: any[]) => { calls.push(args); return answer; }, copy: async (text: string) => calls.push(['copy', text]), createDraft: async (...args: any[]) => calls.push(['create', ...args]), ...extra };
  const storage = { getItem: (key: string) => memory.get(key), setItem: (key: string, val: string) => memory.set(key, val) };
  const c = createCompactController(bridge, 'a', storage);
  return { c, bridge, calls, storage, get data() { return data; }, set data(v: any) { data = v; }, set answer(v: any) { answer = v; } };
}
await test('claim 自动一次，dismiss 持久去重，可手动重开', async () => {
  const f = fixture(); await f.c.refresh(); assert.equal(f.c.store.getSnapshot().open, true);
  await f.c.act('dismiss'); await f.c.refresh(); assert.equal(f.c.store.getSnapshot().open, false);
  const c2 = createCompactController(f.bridge, 'a', f.storage); await c2.refresh(); assert.equal(c2.store.getSnapshot().open, false);
  await f.c.open(); assert.equal(f.c.store.getSnapshot().open, true); assert.equal(f.calls.filter(x => x[2] === 'claim').length, 1);
});
await test('compact 真实动作、不发送普通聊天文本', async () => {
  const f = fixture(); await f.c.refresh(); await f.c.act('compact'); assert.deepEqual(f.calls.at(-1), ['a', 'n1', 'compact']); assert.equal(f.c.store.getSnapshot().open, false); assert(!source.includes('"/compact"'));
});
await test('busy、未知状态禁止执行，error 留当前并允许 retry', async () => {
  const f = fixture(); f.data = { ...f.data, idle: null, pressureTokens: null, thresholdTokens: null }; await f.c.refresh(); const before = f.calls.length; await f.c.act('compact'); assert.equal(f.calls.length, before);
  f.data = { ...f.data, idle: true }; await f.c.refresh(); f.answer = { kind: 'busy' }; await f.c.act('compact'); assert(f.c.store.getSnapshot().error); assert(f.c.store.getSnapshot().open);
  f.answer = { kind: 'error', message: '测试失败' }; await f.c.act('compact'); assert.equal(f.c.store.getSnapshot().error, '测试失败'); f.answer = { kind: 'ok' }; await f.c.act('compact'); assert(!f.c.store.getSnapshot().open);
});
await test('pending 防双击，切换会话不串操作', async () => {
  let release: any; const f = fixture(); await f.c.refresh(); f.bridge.act = (...args: any[]) => { f.calls.push(args); return new Promise(r => { release = r; }); };
  const pending = f.c.act('compact'); await f.c.act('handoff'); assert.equal(f.calls.filter(x => x[2] === 'compact').length, 1); assert(!f.calls.some(x => x[2] === 'handoff'));
  f.c.active(false); release({ kind: 'ok' }); await pending; assert.equal(f.c.store.getSnapshot().active, false); assert(f.calls.every(x => x[0] === 'a'));
});
await test('epoch 更新关闭过期建议，stale 不执行后续', async () => {
  const f = fixture(); await f.c.refresh(); f.data = { ...f.data, epoch: 'e2', nonce: 'n2', offer: false }; await f.c.refresh(); assert(!f.c.store.getSnapshot().open); await f.c.open(); f.answer = { kind: 'stale' }; await f.c.act('compact'); assert(!f.c.store.getSnapshot().open);
});
await test('交接未成功不开新会话，真实稿预览复制后第二次点击才创建', async () => {
  const f = fixture(); await f.c.refresh(); f.answer = { kind: 'error' }; await f.c.act('handoff'); await f.c.create(); assert(!f.calls.some(x => x[0] === 'create'));
  f.answer = { kind: 'ok', requiresGeneration: true }; await f.c.act('handoff'); await f.c.create(); assert(!f.calls.some(x => x[0] === 'create')); assert(f.c.store.getSnapshot().manual);
  f.answer = { kind: 'ok', text: '真实服务端交接稿（测试数据）' }; await f.c.act('handoff'); assert(!f.calls.some(x => x[0] === 'create')); await f.c.copy(); assert.equal(f.calls.at(-1)[0], 'copy'); await f.c.create(); assert.deepEqual(f.calls.at(-1), ['create', 'a', '真实服务端交接稿（测试数据）']);
});
await test('render 保留手动整理选项和压力数据，移除自动压缩说明', async () => {
  const h = { Fragment: 'fragment', createElement: (type: any, props: any, ...children: any[]) => ({ type, props: props || {}, children }) };
  const f = fixture(); await f.c.refresh(); const tree = renderCompactConfirmation(h, 'modal', f.c.store.getSnapshot(), f.c); const text = JSON.stringify(tree); assert(text.includes('95,000')); assert(text.includes('100,000 tokens')); assert(!text.includes('95%')); assert(text.includes('data-modal-autofocus')); assert(text.includes('缓存'));
  assert(text.includes('压缩并继续')); assert(text.includes('生成交接后新会话')); assert(!text.includes('自动压缩'));
  f.data = { ...f.data, pressureTokens: null, thresholdTokens: null }; await f.c.refresh(); const unknown = JSON.stringify(renderCompactConfirmation(h, 'modal', f.c.store.getSnapshot(), f.c)); assert(!unknown.includes('"className":"cohub-compact-meter"')); assert(!unknown.includes('272'));
});
await test('bridge 无草稿能力拒绝创建，绝不清空源会话草稿', async () => {
  let created = 0;
  const bridge = createCompactBridge({ sessions: { binding: () => ({ session: { getSnapshot: () => ({ cwd: 'C:/fixture' }) } }), create: () => { created++; } }, get: () => null });
  await assert.rejects(bridge.createDraft('a', '稿'), /安全填入草稿/); assert.equal(created, 0);
});
await test('缺少公开跨会话草稿能力时保留交接稿，绝不假创建或访问 conversation', async () => {
  let created = 0;
  const bridge = createCompactBridge({ sessions: { binding: () => ({}), create: () => { created++; } }, get: () => { throw Error('不存在的 client service'); } });
  await assert.rejects(bridge.createDraft('a', '已核对的交接稿'), /手动新建会话/); assert.equal(created, 0);
});
await test('服务器已 claim 时不再提示，未知状态允许关闭', async () => {
  const f = fixture(); f.data = { ...f.data, autoPrompt: false }; await f.c.refresh(); assert(!f.c.store.getSnapshot().open); assert.equal(f.calls.length, 0);
  const empty = createCompactController({ read: async () => { throw Error('offline'); } }, 'a', null); await empty.open(); assert(empty.store.getSnapshot().open); await empty.act('dismiss'); assert(!empty.store.getSnapshot().open);
});
const provider = (mode = 'model-request') => ({ id: mode === 'model-request' ? 'billion-context' : mode === 'direct' ? 'native' : 'unavailable', label: mode === 'model-request' ? 'Billion Context' : '原生压缩', mode, available: mode !== 'unavailable', reason: '测试不可用原因', confidence: 'high', scope: 'session', fingerprint: 'fp1' });
async function external(extra: any = {}) {
  const f = fixture(extra); f.data = { ...f.data, provider: provider() }; await f.c.refresh();
  f.answer = { kind: 'ok', operation: 'request-model-compression', requiresGeneration: true, providerId: 'billion-context', prompt: '请使用真实 compress 工具整理上下文。', status: 'pending', nonce: 'n1', epoch: 'e1' };
  return f;
}
const react = { Fragment: 'fragment', createElement: (type: any, props: any, ...children: any[]) => ({ type, props: props || {}, children }) };
const render = (f: any) => renderCompactConfirmation(react, 'modal', f.c.store.getSnapshot(), f.c);
function buttons(tree: any): any[] { return !tree || typeof tree !== 'object' ? [] : (tree.type === 'button' ? [tree] : []).concat((tree.children || []).flatMap(buttons)); }
await test('三 provider 分支：原生真实 compact，外部请求，不可用显示原因且仅禁压缩', async () => {
  const f = fixture(); f.data = { ...f.data, provider: provider('direct') }; await f.c.refresh(); assert(buttons(render(f)).some(b => b.children[0] === '压缩并继续' && !b.props.disabled));
  await f.c.act('compact'); assert.equal(f.calls.at(-1)[2], 'compact');
  f.data = { ...f.data, provider: provider('unavailable') }; await f.c.open(); const tree = render(f);
  assert(JSON.stringify(tree).includes('测试不可用原因')); assert(buttons(tree).find(b => b.children[0] === '压缩并继续').props.disabled);
  const before = f.calls.length; await f.c.act('compact'); assert.equal(f.calls.length, before);
  assert(!buttons(tree).find(b => b.children[0] === '生成交接后新会话').props.disabled);
  const e = await external(); assert(buttons(render(e)).some(b => b.children[0] === '请求 Billion Context 压缩'));
});
await test('外部第一次只准备请求，第二次确认才填稿，始终不假报已发送或已压缩', async () => {
  const f = await external({ fillCurrentDraft: async (...args: any[]) => f.calls.push(['fill', ...args]) }); await f.c.act('compact');
  assert.equal(f.c.store.getSnapshot().requestStatus, 'pending'); assert(f.c.store.getSnapshot().open); assert(!f.calls.some(x => x[0] === 'fill'));
  let text = JSON.stringify(render(f)); assert(text.includes('会增加一次模型调用，是否发送')); assert(text.includes('压缩请求预览')); assert(!text.includes('已压缩')); assert(!text.includes('请求已发送'));
  await f.c.confirmRequest(); assert.equal(f.calls.filter(x => x[0] === 'fill').length, 1); assert.equal(f.c.store.getSnapshot().requestStatus, 'drafted');
  text = JSON.stringify(render(f)); assert(text.includes('请求已填入当前会话草稿')); assert(!text.includes('请求已发送')); await f.c.confirmRequest(); assert.equal(f.calls.filter(x => x[0] === 'fill').length, 1);
});
await test('取消外部请求不调用模型、不填稿，可重新准备', async () => {
  const f = await external({ fillCurrentDraft: async () => { throw Error('不应执行'); } }); await f.c.act('compact'); f.c.cancelRequest(); await f.c.confirmRequest(); assert.equal(f.c.store.getSnapshot().request, null); assert(f.c.store.getSnapshot().open); await f.c.act('compact'); assert(f.c.store.getSnapshot().request); await f.c.act('dismiss'); assert.equal(f.c.store.getSnapshot().request, null);
});
await test('确认前重读拒绝 idle、nonce、epoch、session、provider 与指纹变化', async () => {
  for (const change of [ { idle: false }, { nonce: 'n2' }, { epoch: 'e2' }, { sessionId: 'b' }, { provider: { ...provider(), fingerprint: 'fp2' } }, { provider: provider('direct') }, { provider: { ...provider(), available: false } } ]) {
    let filled = 0; const f = await external({ fillCurrentDraft: async () => { filled++; } }); await f.c.act('compact'); f.data = { ...f.data, ...change }; await f.c.confirmRequest(); assert.equal(filled, 0); assert.equal(f.c.store.getSnapshot().request, null); assert(f.c.store.getSnapshot().error);
  }
});
await test('源会话切换或 provider 仅指纹更新使旧请求失效', async () => {
  const f = await external(); await f.c.act('compact'); f.c.active(false); f.c.active(true); await tick(); assert.equal(f.c.store.getSnapshot().request, null);
  await f.c.act('compact'); f.data = { ...f.data, provider: { ...provider(), fingerprint: 'fp2' } }; await f.c.refresh(); assert.equal(f.c.store.getSnapshot().request, null);
});
await test('外部二次确认锁双击、读取失败与填稿错误保留请求供重试', async () => {
  let release: any, filled = 0; const f = await external({ fillCurrentDraft: () => { filled++; return new Promise(r => { release = r; }); } }); await f.c.act('compact');
  const first = f.c.confirmRequest(); await tick(); await f.c.confirmRequest(); assert.equal(filled, 1); release(); await first;
  const e = await external({ fillCurrentDraft: async () => { throw Error('草稿错误'); } }); await e.c.act('compact'); await e.c.confirmRequest(); assert.equal(e.c.store.getSnapshot().error, '草稿错误'); assert.equal(e.c.store.getSnapshot().requestStatus, 'pending'); assert(e.c.store.getSnapshot().request);
  const read = e.bridge.read; e.bridge.read = async () => { throw Error('读取错误'); }; await e.c.confirmRequest(); assert.equal(e.c.store.getSnapshot().error, '读取错误'); assert(e.c.store.getSnapshot().request); e.bridge.read = read;
});
await test('切换发生在确认重读期间不填稿，旧响应不恢复请求', async () => {
  let release: any, filled = 0; const f = await external({ fillCurrentDraft: async () => { filled++; } }); await f.c.act('compact'); f.bridge.read = () => new Promise(r => { release = r; }); const pending = f.c.confirmRequest(); f.c.active(false); release(f.data); await pending; assert.equal(filled, 0); assert.equal(f.c.store.getSnapshot().request, null);
  const e = await external(); const answer = { kind: 'ok', operation: 'request-model-compression', requiresGeneration: true, providerId: 'billion-context', prompt: '请求', status: 'pending', nonce: 'n1', epoch: 'e1' }; e.bridge.act = () => new Promise(r => { release = r; }); const act = e.c.act('compact'); e.c.active(false); e.c.active(true); release(answer); await act; assert.equal(e.c.store.getSnapshot().request, null);
});
await test('外部错误或缺失 pending 契约绝不视为成功，provider 不影响 handoff', async () => {
  const f = await external(); f.answer = { kind: 'error', message: '外部错误' }; await f.c.act('compact'); assert(f.c.store.getSnapshot().open); assert.equal(f.c.store.getSnapshot().request, null);
  f.answer = { kind: 'ok', text: '模型称压缩完成' }; await f.c.act('compact'); assert(f.c.store.getSnapshot().open); assert(f.c.store.getSnapshot().error); assert.equal(f.c.store.getSnapshot().request, null);
  f.answer = { kind: 'ok', text: '真实交接稿' }; await f.c.act('handoff'); assert.equal(f.c.store.getSnapshot().draft, '真实交接稿');
});
await test('公开 inputActions 按 revision 填草稿，保留原稿附件且绝不 submit', async () => {
  const calls: any[] = []; const input: any = { draft: '', attachmentIds: [], phase: 'plain', draftRev: 3 }; let accepted = true;
  const b = createCompactBridge({ sessions: { binding: (id: string) => id === 'a' ? {} : null } }, () => ({ input, actions: { captureInsertion: () => ({ start: 0, end: 0, draftRev: 3 }), insertText: (...args: any[]) => { calls.push(args); return accepted; }, submit: () => { throw Error('不应调用 submit'); } } }));
  assert.deepEqual(b.fillCurrentDraft('a', '请求'), { status: 'drafted' }); assert.deepEqual(calls[0], ['请求', { start: 0, end: 0, draftRev: 3 }]);
  input.draft = '原稿'; assert.throws(() => b.fillCurrentDraft('a', '请求'), /已有草稿/); input.draft = ''; input.attachmentIds = ['attachment']; assert.throws(() => b.fillCurrentDraft('a', '请求'), /已有草稿/); input.attachmentIds = []; accepted = false;
  assert.throws(() => b.fillCurrentDraft('a', '请求'), /暂时无法填入/); assert.throws(() => b.fillCurrentDraft('b', '请求'), /安全填入/);
});
await test('installer 执行对象注册与标准 props.sessionId，不依赖 roster.retainedBy', async () => {
  let registration: any, component: any; const reads: string[] = [], disposers: any[] = [];
  const snapshot = { sessionId: 'a', epoch: 'e', nonce: 'n', idle: true, offer: false };
  const info = { getSnapshot: () => ({ retainedBy: { mainView: 1 } }), subscribe: () => () => {} };
  const ctx: any = { effect: (fn: any) => disposers.push(fn()), remote: { call: async (_: string, args: any) => { reads.push(args.sessionId); return { ok: true, value: { ...snapshot, sessionId: args.sessionId } }; } }, sessions: { binding: () => null, retainInfo: () => info, list: { getSnapshot: () => ({ byId: { a: {} } }) } }, slots: { inject: (name: string, fn: any) => { assert.equal(name, 'conversation.session.header.actions'); return fn(); }, register: (options: any, fn: any) => { assert.equal(typeof options, 'object'); registration = options; component = fn; return () => {}; } } };
  installCompactConfirmation(ctx, () => ({ Modal: 'modal' }));
  assert.equal(registration.name, 'conversation.session.header.actions'); assert.equal(registration.id, 'cohub-compact-confirm'); assert.equal(registration.order, 100);
  const injected = registration.inject('a'); await tick();
  component({ sessionId: 'a', useInput: (selector: any) => { assert.equal(typeof selector, 'function'); return selector({ draft: '', attachmentIds: [], phase: 'plain', draftRev: 0 }); }, inputActions: {}, useCompactConfirm: (selector: any) => selector(injected.hooks.compactConfirm.getSnapshot()) });
  assert(reads.includes('a')); assert.equal(injected.hooks.compactConfirm.getSnapshot().sessionId, 'a'); disposers.forEach(off => off());
});
await tick(); console.log(`${count} compact confirmation tests passed`);
