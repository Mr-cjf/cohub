// @ts-nocheck — Bun 运行时提供 describe/test/expect
// 真实 v2 setup 注册链路的守卫测试：
// 用临时 HOME 子进程加载 `src/v2/index.ts` 的真实 `createV2Plugin().setup()`，
// 捕获宿主侧 permission.evaluate hook 与 tool.transform 回调，直接打真实分支。
//
// 与 `captain-guard-hook.test.ts` 的区别：那边直接调 hook 实现体，这边证明
// 「setup 真的把它挂上去了、返回值不是 undefined、缺能力时会明确报错」。
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const V2_INDEX_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.ts');

const RUNNER_SRC = `// @ts-nocheck
import { createV2Plugin } from __V2_INDEX_PATH__;
import { strict as assert } from 'node:assert';
import * as os from 'node:os';

const expectedHome = process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME;
assert.ok(expectedHome && os.homedir() === expectedHome, '隔离守卫失败：os.homedir() 未指向临时 HOME');

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, message: (err && err.message) || String(err) });
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, message: (err && err.message) || String(err) });
  }
}

/** 构造最小 v2 上下文，捕获宿主侧注册的回调 */
function makeCtx(opts = {}) {
  const captured = { evaluate: null, tools: [], hooks: [], asserts: [], idle: null, context: null };
  const ctx = {
    location: { directory: os.tmpdir() },
    agent: { transform: async (fn) => { fn({ list: () => [], get: () => undefined, update: () => {}, default: () => {} }); } },
    tool: {
      transform: async (fn) => { fn({ list: () => [], add: (t) => captured.tools.push(t), update: () => {} }); },
      hook: async (name, fn) => { captured.tools.push({ name: 'hook:' + name, execute: fn }); },
    },
    session: {
      hook: async (name, fn) => {
        captured.hooks.push(name);
        if (name === 'context') captured.context = fn;
        if (name === 'experimental.idle') captured.idle = fn;
      },
      get: opts.get,
      context: opts.context,
      interrupt: opts.interrupt,
    },
    permission: opts.noPermission ? undefined : {
      hook: async (name, fn) => { if (name === 'evaluate') captured.evaluate = fn; },
      assert: async (input) => {
        captured.asserts.push(input);
        if (opts.assert) return opts.assert(input);
      },
    },
  };
  return { ctx, captured };
}

async function boot(opts) {
  const { ctx, captured } = makeCtx(opts);
  const cleanup = await createV2Plugin().setup(ctx);
  return { captured, cleanup };
}

await checkAsync('仅在当前项目模型就绪后注册一次档位补齐', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { ctx } = makeCtx({ get: async () => undefined });
  const directory = path.join(expectedHome, 'current');
  const configDir = path.join(directory, '.opencode');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'oh-my-opencode-cohub.json'), JSON.stringify({
    agents: { 'co-planner': { model: 'fixture/astra', variant: 'max' } },
  }));
  ctx.location = { directory };
  const model = { package: '@opencode/ai/providers/openai', variants: [] };
  const registrations = [];
  let stage = 'setup';
  ctx.model = { transform(fn) {
    registrations.push(stage);
    fn({ get: () => model, update: (_p, _id, update) => update(model) });
  } };
  ctx.event = { async *subscribe() {
    stage = 'other';
    yield { type: 'model.updated', location: { directory: path.join(expectedHome, 'other') } };
    stage = 'unscoped';
    yield { type: 'model.updated' };
    stage = 'current';
    model.variants = [{ id: 'high' }];
    yield { type: 'model.updated', location: { directory } };
    stage = 'repeat';
    yield { type: 'model.updated', location: { directory } };
  } };
  const cleanup = await createV2Plugin().setup(ctx);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(registrations, ['current']);
    assert.deepEqual(model.variants.map(v => v.id), ['high', 'max']);
  } finally {
    cleanup();
  }
});

// ---------- 1) 缺能力时明确失败，不静默降级 ----------
await checkAsync('缺 permission.hook → setup 抛错且信息含缺失能力', async () => {
  let err;
  try {
    await boot({ noPermission: true, get: async () => 'co-orchestrator' });
  } catch (e) { err = e; }
  assert.ok(err, '缺少 permission.hook 时必须抛错');
  assert.match(String(err.message), /队长权限守卫不可用/);
  assert.match(String(err.message), /permissionHook=false/);
});

await checkAsync('缺 session.get → setup 抛错', async () => {
  let err;
  try { await boot({ get: undefined }); } catch (e) { err = e; }
  assert.ok(err, '缺少 session.get 时必须抛错');
  assert.match(String(err.message), /sessionGet=false/);
});

// ---------- 2) 真实 hook：返回值与 effect 改写 ----------
// 宿主 session.get 返回会话记录对象（含 agent 字段），不是裸字符串
const table = { s1: 'co-orchestrator', s2: 'co-fixer', s3: undefined, s4: '   ' };
const { captured } = await boot({
  get: async (input) => {
    const agent = table[input.sessionID];
    return agent === undefined ? undefined : { agent };
  },
});

check('permission.evaluate hook 已注册', () => {
  assert.equal(typeof captured.evaluate, 'function');
});

await checkAsync('队长 shell 在宿主 allow 下：返回值带回同一对象且 effect=deny', async () => {
  const raw = { sessionID: 's1', action: 'shell', resources: ['*'], effect: 'allow' };
  const ret = await captured.evaluate(raw);
  assert.ok(ret, 'hook 必须返回对象（返回 undefined 可能被宿主当成放行）');
  assert.equal(ret.effect, 'deny');
  assert.equal(raw.effect, 'deny');
});

await checkAsync('队长 subagent 目标为注册队员 → 保持 allow', async () => {
  const raw = { sessionID: 's1', action: 'subagent', resources: ['co-fixer'], effect: 'allow' };
  const ret = await captured.evaluate(raw);
  assert.equal(ret.effect, 'allow');
});

await checkAsync('队长 subagent 目标为未知代理 → deny', async () => {
  const raw = { sessionID: 's1', action: 'subagent', resources: ['ghost-agent'], effect: 'allow' };
  const ret = await captured.evaluate(raw);
  assert.equal(ret.effect, 'deny');
});

await checkAsync('正常队员 shell → 原权限不变', async () => {
  const raw = { sessionID: 's2', action: 'shell', resources: ['*'], effect: 'allow' };
  const ret = await captured.evaluate(raw);
  assert.equal(ret.effect, 'allow');
});

await checkAsync('身份缺失（会话无 agent / 空白）→ deny', async () => {
  for (const sessionID of ['s3', 's4', 's-missing']) {
    const raw = { sessionID, action: 'shell', resources: ['*'], effect: 'allow' };
    const ret = await captured.evaluate(raw);
    assert.equal(ret.effect, 'deny', sessionID + ' 身份异常时必须 deny');
  }
});

await checkAsync('session.get 抛错 → deny', async () => {
  const { captured: c2 } = await boot({ get: async () => { throw new Error('store down'); } });
  const raw = { sessionID: 's1', action: 'edit', resources: ['x'], effect: 'allow' };
  const ret = await c2.evaluate(raw);
  assert.equal(ret.effect, 'deny');
});
await checkAsync('sessionID 缺失 → 受控动作 deny', async () => {
  const raw = { action: 'edit', resources: ['x'], effect: 'allow' };
  const ret = await captured.evaluate(raw);
  assert.equal(ret.effect, 'deny');
});

await checkAsync('文件读取仅队员保留原权限', async () => {
  for (const [sessionID, expected] of [['s1', 'deny'], ['s2', 'allow'], ['s3', 'deny']]) {
    const raw = { sessionID, action: 'read', resources: ['src/x.ts'], effect: 'allow' };
    const ret = await captured.evaluate(raw);
    assert.equal(ret.effect, expected);
  }
});

await checkAsync('请求工具表仅队长收窄，直接调用也会被拒绝', async () => {
  const before = captured.tools.find(t => t.name === 'hook:execute.before').execute;
  const work = ['read', 'grep', 'glob', 'shell', 'edit', 'execute', 'webfetch', 'mcp_search', 'cohub_graph_query',
    'compress_file', 'acp_other', 'mcp__bili__compress', 'decompress', 'council_session'];
  const dispatch = ['question', 'todowrite', 'subagent', 'close_job', 'acp_status', 'compress'];
  for (const agent of ['co-orchestrator', 'co-orchestrator-gpt', 'co-explorer', 'build']) {
    const captain = agent.startsWith('co-orchestrator');
    const names = [...dispatch, ...work];
    const tools = Object.fromEntries(names.map(name => [name, { description: name }]));
    const original = { ...tools };
    await captured.context({ agent, tools });
    assert.deepEqual(Object.keys(tools), captain ? dispatch : names);
    for (const tool of dispatch) {
      assert.equal(tools[tool], original[tool]);
      const input = tool === 'subagent' ? { agent: 'co-explorer' } : tool === 'compress' ? { content: 'm00001–m00003 摘要' } : {};
      await before({ agent, tool, sessionID: 's-' + agent, input });
    }
    const withoutACP = { subagent: original.subagent };
    await captured.context({ agent, tools: withoutACP });
    assert.deepEqual(Object.keys(withoutACP), ['subagent']);
    for (const tool of work) {
      const call = () => before({ agent, tool, input: {} });
      if (captain) await assert.rejects(call, /主代理不能直接使用/);
      else await call();
    }
  }
  assert.equal(captured.tools.find(t => t.name === 'close_job').options.codemode, false);
  assert.deepEqual(
    captured.asserts.filter(a => a.action === 'acp_status' || a.action === 'compress')
      .map(a => a.agent + ':' + a.action).sort(),
    [
      'build:acp_status', 'build:compress',
      'co-explorer:acp_status', 'co-explorer:compress',
      'co-orchestrator-gpt:acp_status', 'co-orchestrator-gpt:compress',
      'co-orchestrator:acp_status', 'co-orchestrator:compress',
    ],
  );
  for (const call of captured.asserts) {
    assert.deepEqual(call.resources, ['*']);
    assert.equal(typeof call.sessionID, 'string');
  }
});

await checkAsync('ACP 会话工具执行前按精确工具名求值：用户拒绝直接阻断', async () => {
  const { captured: c3 } = await boot({
    get: async () => ({ agent: 'co-orchestrator' }),
    assert: async (input) => {
      if (input.action === 'compress') throw new Error('Permission compress denied by user');
    },
  });
  const before = c3.tools.find(t => t.name === 'hook:execute.before').execute;
  for (const agent of ['co-orchestrator', 'co-fixer']) {
    await assert.rejects(
      () => before({ agent, tool: 'compress', sessionID: 's1', input: { content: 'm00001–m00002 摘要' } }),
      /denied by user/,
    );
  }
  assert.deepEqual(
    c3.asserts.filter(a => a.action === 'compress').map(a => a.agent),
    ['co-orchestrator', 'co-fixer'],
  );
});

// ---------- 3) tool.transform：council_session 的包装存在且身份缺失仍被拒 ----------
const councilTool = captured.tools.find((t) => t.name === 'council_session');
check('council_session 已注册到 v2 工具编辑器', () => {
  assert.ok(councilTool, 'council_session 未注册');
  assert.equal(typeof councilTool.execute, 'function');
});

await checkAsync('工具上下文无身份 → 专属契约拒绝（不是放行）', async () => {
  let err;
  try { await councilTool.execute({ prompt: 'p' }, { sessionID: 'unknown-session' }); } catch (e) { err = e; }
  assert.ok(err, '身份缺失必须拒绝');
  assert.match(String(err.message), /identity is missing from the tool context/);
});

await checkAsync('工具上下文身份为队长 → 拒绝并报出当前身份', async () => {
  let err;
  try { await councilTool.execute({ prompt: 'p' }, { sessionID: 's1', agent: 'co-orchestrator' }); } catch (e) { err = e; }
  assert.ok(err);
  assert.match(String(err.message), /Current agent: co-orchestrator/);
});

await checkAsync('原生 subagent 经 v2 桥接全链路：sessionID 透传隔离、非 text part 不改写、idle 与 error 精确收尾', async () => {
  const storedBySession = {};
  const { ctx, captured } = makeCtx({
    get: async () => ({ agent: 'co-orchestrator' }),
    context: async (input) => storedBySession[input.sessionID] || [],
  });
  const cleanup = await createV2Plugin().setup(ctx);
  try {
    const before = captured.tools.find((t) => t.name === 'hook:execute.before').execute;
    const after = captured.tools.find((t) => t.name === 'hook:execute.after').execute;
    assert.equal(typeof captured.context, 'function');
    assert.equal(typeof captured.idle, 'function');

    // 1) 队长经原生 subagent 委派：权限不被误拦，v2 agent/sessionID 参数进入追踪
    await before({
      tool: 'subagent', sessionID: 'ses_v2A', id: 'call-A', agent: 'co-orchestrator',
      input: { agent: 'co-explorer', description: '探索A', prompt: '查目录' },
    });
    // 原生 subagent 返回 running 结果：content 是 string[]，metadata 是 { sessionID, status }
    await after({
      tool: 'subagent', sessionID: 'ses_v2A', id: 'call-A', agent: 'co-orchestrator',
      input: { agent: 'co-explorer' }, status: 'completed',
      result: {
        content: ['The subagent is working in the background'],
        output: { sessionID: 'ses_v2ChildA', status: 'running', output: ['The subagent is working in the background'] },
        metadata: { sessionID: 'ses_v2ChildA', status: 'running' },
      },
    });

    // 2) context hook：e.sessionID 显式传入转换与 hook 上下文，Board 按会话隔离
    const mediaPart = { type: 'media', mediaType: 'image/png', data: 'AAAA' };
    const toolCallPart = { type: 'tool-call', id: 'tc-1', name: 'subagent', input: { agent: 'co-explorer' } };
    const msgA = {
      sessionID: 'ses_v2A', agent: 'co-orchestrator', system: [], tools: { subagent: {} },
      messages: [
        { id: 'u1', role: 'user', content: [{ type: 'text', text: '请查一下' }, mediaPart] },
        { id: 'a1', role: 'assistant', content: [toolCallPart, { type: 'text', text: '已在后台启动' }] },
        { id: 'u2', role: 'user', content: [{ type: 'text', text: '下一步' }] },
      ],
    };
    await captured.context(msgA);
    const lastUserText = msgA.messages[2].content.filter((p) => p.type === 'text').map((p) => p.text).join('');
    assert.ok(lastUserText.includes('Background Job Board'), 'v2 context 注入应包含 Board，实际: ' + lastUserText);
    assert.ok(lastUserText.includes('ses_v2ChildA') && lastUserText.includes('co-explorer'), 'Board 应含绑定的子会话 ID 与 agent');
    assert.ok(lastUserText.includes('running'), 'after 后台派发后子代理仍应保持 running');

    // 非 text part 原样保留（对象引用与位置均不变），assistant 文本不被 Board 改写
    assert.equal(msgA.messages[0].content.length, 2);
    assert.equal(msgA.messages[0].content[1], mediaPart, '非 text part 不应被替换或删除');
    assert.deepEqual(mediaPart, { type: 'media', mediaType: 'image/png', data: 'AAAA' });
    assert.equal(msgA.messages[1].content[0], toolCallPart, 'assistant tool-call part 不应被改动');
    assert.equal(msgA.messages[1].content[1].text, '已在后台启动', '非最后一条 user 消息文本不应被改写');

    // 其他会话 / 缺 sessionID 会话不泄漏 ses_v2A 的 Board
    const msgB = { sessionID: 'ses_v2B', agent: 'build', system: [], messages: [{ id: 'ub', role: 'user', content: [{ type: 'text', text: 'B' }] }] };
    await captured.context(msgB);
    assert.ok(!msgB.messages[0].content[0].text.includes('ses_v2ChildA'), '不得跨会话泄漏子会话 ID');
    const msgNoSid = { agent: 'build', system: [], messages: [{ id: 'un', role: 'user', content: [{ type: 'text', text: '无会话' }] }] };
    await captured.context(msgNoSid);
    assert.ok(!msgNoSid.messages[0].content[0].text.includes('Background Job Board'), '缺 e.sessionID 时不得猜测注入 Board');

    // 3) v2 idle hook + ctx.session.context（存储消息 { type, content, finish, time }）核验完成收尾
    storedBySession['ses_v2ChildA'] = [{
      type: 'assistant',
      time: { created: Date.now(), completed: Date.now() },
      finish: 'stop',
      content: [{ type: 'text', text: '探索完成' }],
    }];
    await captured.idle({ sessionID: 'ses_v2ChildA' });
    const msgAfterIdle = { sessionID: 'ses_v2A', agent: 'build', system: [], messages: [{ id: 'u3', role: 'user', content: [{ type: 'text', text: '查进度' }] }] };
    await captured.context(msgAfterIdle);
    const afterIdleText = msgAfterIdle.messages[0].content[0].text;
    assert.ok(!afterIdleText.includes('Active / Unreconciled'), '有终态证据的 idle 后活动列表应收尾');
    assert.ok(afterIdleText.includes('ses_v2ChildA'), '完成后的子会话应作为可复用 session 展示');

    // 4) 执行失败（v2 status='error'）不假成功：精确落 errored，不进活动也不进可复用
    await before({
      tool: 'subagent', sessionID: 'ses_v2B', id: 'call-err', agent: 'build',
      input: { agent: 'co-explorer', description: '将失败', prompt: '会失败' },
    });
    await after({
      tool: 'subagent', sessionID: 'ses_v2B', id: 'call-err', agent: 'build',
      input: { agent: 'co-explorer' }, status: 'error',
      error: { message: 'Subagent denied: co-explorer' },
    });
    const msgBAfterErr = { sessionID: 'ses_v2B', agent: 'build', system: [], messages: [{ id: 'ub2', role: 'user', content: [{ type: 'text', text: '再看' }] }] };
    await captured.context(msgBAfterErr);
    const errText = msgBAfterErr.messages[0].content[0].text;
    assert.ok(!errText.includes('Active / Unreconciled') && !errText.includes('ses_v2Child'), 'error 收尾后 B 无活动/可复用子任务，实际: ' + errText);
  } finally {
    cleanup();
  }
});

await checkAsync('审查阻断回归：input 无污染/result 不变、父子 sessionID 区分、follow-up 单 alias、close_job interrupt 失败不取消', async () => {
  let interruptMode = 'false';
  const { ctx, captured } = makeCtx({
    get: async () => ({ agent: 'co-orchestrator' }),
    interrupt: async (input) => {
      if (interruptMode === 'reject') throw new Error('interrupt network down for ' + input.sessionID);
      return { interrupted: interruptMode === 'true' };
    },
  });
  const cleanup = await createV2Plugin().setup(ctx);
  const deepFreeze = (v) => {
    if (v && typeof v === 'object' && !Object.isFrozen(v)) {
      Object.freeze(v);
      for (const k of Object.keys(v)) deepFreeze(v[k]);
    }
    return v;
  };
  try {
    const before = captured.tools.find((t) => t.name === 'hook:execute.before').execute;
    const after = captured.tools.find((t) => t.name === 'hook:execute.after').execute;
    const closeTool = captured.tools.find((t) => t.name === 'close_job');
    assert.equal(typeof closeTool.execute, 'function');
    const boardOf = async (sessionID) => {
      const m = { sessionID, agent: 'build', system: [], messages: [{ id: 'm-' + sessionID, role: 'user', content: [{ type: 'text', text: '看板' }] }] };
      await captured.context(m);
      return m.messages[0].content.map((p) => p.text || '').join('');
    };

    // 1) before 不写 v1 background/subagent_type/task_id 到 v2 e.input
    const inputObj = { agent: 'co-explorer', description: '探索', prompt: '原始目标' };
    await before({ tool: 'subagent', sessionID: 'ses_rev_p', id: 'rev-c1', agent: 'co-orchestrator', input: inputObj });
    assert.equal(inputObj.agent, 'co-explorer');
    assert.ok(!('subagent_type' in inputObj), '不得写入 subagent_type');
    assert.ok(!('task_id' in inputObj), '不得写入 task_id');
    assert.ok(!('background' in inputObj), '不得写入 background');

    // 2) after completed 仅派发成功保持 running；冻结 e.result 证明桥接不修改原 result
    const frozenResult = deepFreeze({
      content: ['started'],
      output: { sessionID: 'ses_rev_child1', status: 'running', output: ['started'] },
      metadata: { sessionID: 'ses_rev_child1', status: 'running' },
    });
    const eAfter = { tool: 'subagent', sessionID: 'ses_rev_p', id: 'rev-c1', input: inputObj, status: 'completed', result: frozenResult };
    await after(eAfter);
    assert.equal(eAfter.result, frozenResult, '桥接不得替换 e.result');
    assert.deepEqual(frozenResult.metadata, { sessionID: 'ses_rev_child1', status: 'running' });
    const b1 = await boardOf('ses_rev_p');
    assert.ok(b1.includes('Active / Unreconciled') && b1.includes('ses_rev_child1'), 'after completed 仅派发成功，子代理仍 running 出现在看板');

    // 3) 缺子 metadata.sessionID 时绝不拿父 input.sessionID 充当 childID；result.sessionID 可作子侧兜底
    await before({ tool: 'subagent', sessionID: 'ses_rev_nochild', id: 'rev-nc', agent: 'build', input: { agent: 'co-explorer', description: 'x', prompt: 'y' } });
    await after({ tool: 'subagent', sessionID: 'ses_rev_nochild', id: 'rev-nc', input: { agent: 'co-explorer' }, status: 'completed', result: { content: ['ok'] } });
    const bnc = await boardOf('ses_rev_nochild');
    assert.ok(bnc.includes('/ pending /'), '无子 sessionID 时应保持 pending: ' + bnc);
    assert.ok(!bnc.includes('ses_rev_nochild'), '子 sessionId 位置绝不能填父 input.sessionID');

    // 4) 同 child follow-up 经真实桥接保持单 running alias，可正常 idle 收尾
    await before({ tool: 'subagent', sessionID: 'ses_rev_fu', id: 'fu-1', agent: 'build', input: { agent: 'co-explorer', description: '首轮', prompt: 'p1' } });
    await after({ tool: 'subagent', sessionID: 'ses_rev_fu', id: 'fu-1', agent: 'build', input: { agent: 'co-explorer' }, status: 'completed', result: { metadata: { sessionID: 'ses_fu_x', status: 'running' }, content: ['ok'] } });
    await before({ tool: 'subagent', sessionID: 'ses_rev_fu', id: 'fu-2', agent: 'build', input: { agent: 'co-explorer', description: '追问', prompt: 'p2', sessionID: 'ses_fu_x' } });
    const bfu = await boardOf('ses_rev_fu');
    const fuLines = bfu.split('\\n').filter((l) => l.includes('ses_fu_x') && l.includes('alias='));
    assert.equal(fuLines.length, 1, '同 child follow-up 不得产生第二个 running 条目: ' + bfu);

    // 5) close_job 真实走 compat → ctx.session.interrupt：interrupted=false / 抛错均不落 cancelled，interrupted=true 才落
    interruptMode = 'false';
    const rFalse = JSON.parse((await closeTool.execute({ task_id: 'ses_fu_x' }, { sessionID: 'ses_rev_fu', agent: 'co-orchestrator' })).content);
    assert.equal(rFalse.ok, false);
    assert.equal(rFalse.reason, 'abort_failed');
    assert.equal(rFalse.session_aborted, false);
    assert.ok((await boardOf('ses_rev_fu')).includes('ses_fu_x'), 'interrupt 失败后任务应保持 running 仍在活动看板');

    interruptMode = 'reject';
    const rReject = JSON.parse((await closeTool.execute({ task_id: 'ses_fu_x' }, { sessionID: 'ses_rev_fu', agent: 'co-orchestrator' })).content);
    assert.equal(rReject.ok, false);
    assert.equal(rReject.session_aborted, false);
    assert.ok((await boardOf('ses_rev_fu')).includes('ses_fu_x'), 'interrupt 抛错后任务不得落 cancelled');

    interruptMode = 'true';
    const rTrue = JSON.parse((await closeTool.execute({ task_id: 'ses_fu_x' }, { sessionID: 'ses_rev_fu', agent: 'co-orchestrator' })).content);
    assert.equal(rTrue.ok, true);
    assert.equal(rTrue.session_aborted, true);
    assert.equal(rTrue.status, 'cancelled');
    const bAfterClose = await boardOf('ses_rev_fu');
    assert.ok(!bAfterClose.includes('ses_fu_x'), '真实中断成功后 cancelled 任务不再出现在活动或可复用看板');
  } finally {
    cleanup();
  }
});

console.log(JSON.stringify(results));
process.exit(0);
`;

interface CaseResult {
  name: string;
  ok: boolean;
  message?: string;
}

function runIsolated(): { results: CaseResult[]; raw?: string; failure?: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cohub-v2-setup-home-'));
  try {
    const runnerPath = path.join(home, 'runner.ts');
    fs.writeFileSync(
      runnerPath,
      RUNNER_SRC.replace('__V2_INDEX_PATH__', JSON.stringify(V2_INDEX_PATH)),
    );
    const res = spawnSync(process.execPath, [runnerPath], {
      cwd: home,
      env: {
        ...process.env,
        USERPROFILE: home,
        HOME: home,
        HOMEDRIVE: home.slice(0, 2),
        HOMEPATH: home.slice(2),
        TEMP: path.join(home, 'tmp'),
        TMP: path.join(home, 'tmp'),
        XDG_DATA_HOME: path.join(home, '.local', 'share'),
        XDG_CONFIG_HOME: path.join(home, '.config'),
        XDG_CACHE_HOME: path.join(home, '.cache'),
        XDG_STATE_HOME: path.join(home, '.local', 'state'),
        COHUB_V2_DIAG: '',
      },
      encoding: 'utf-8',
      timeout: 90_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    const out = (res.stdout ?? '').trim();
    if (res.error) return { results: [], failure: 'spawn 失败: ' + (res.error.message ?? String(res.error)) };
    if (res.status !== 0) {
      const tail = ((res.stderr ?? '') + out).trim().split('\n').slice(-8).join('\n');
      return { results: [], failure: 'runner 退出码 ' + res.status + ': ' + tail };
    }
    const lastLine = out.split('\n').filter((l) => l.trim()).pop();
    if (!lastLine) return { results: [], failure: 'runner 无输出' };
    try {
      return { results: JSON.parse(lastLine) as CaseResult[], raw: lastLine };
    } catch {
      return { results: [], failure: 'runner 输出非 JSON: ' + lastLine.slice(0, 300) };
    }
  } finally {
    try {
      fs.rmSync(home, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不影响断言结果
    }
  }
}

const run = runIsolated();

describe('v2 setup 真实注册链路：队长守卫与工具身份边界', () => {
  test('runner 成功返回用例结果', () => {
    expect(run.failure).toBeUndefined();
    expect(Array.isArray(run.results)).toBe(true);
    expect(run.results.length).toBeGreaterThan(0);
  });

  const names = run.results.map((r) => r.name);
  test(`runner 覆盖全部 ${names.length} 个分支且全部通过`, () => {
    for (const r of run.results) {
      if (!r.ok) throw new Error(`${r.name} 失败: ${r.message ?? ''}`);
    }
    expect(run.results.every((r) => r.ok)).toBe(true);
  });

  test('关键分支确实被执行（防 runner 早退）', () => {
    for (const key of [
      '仅在当前项目模型就绪后注册一次档位补齐',
      'permission.evaluate hook 已注册',
      '缺 permission.hook → setup 抛错且信息含缺失能力',
      '队长 shell 在宿主 allow 下：返回值带回同一对象且 effect=deny',
      '身份缺失（会话无 agent / 空白）→ deny',
      '正常队员 shell → 原权限不变',
      '请求工具表仅队长收窄，直接调用也会被拒绝',
      '工具上下文无身份 → 专属契约拒绝（不是放行）',
      '原生 subagent 经 v2 桥接全链路：sessionID 透传隔离、非 text part 不改写、idle 与 error 精确收尾',
      '审查阻断回归：input 无污染/result 不变、父子 sessionID 区分、follow-up 单 alias、close_job interrupt 失败不取消',
    ]) {
      expect(names).toContain(key);
    }
  });
});
