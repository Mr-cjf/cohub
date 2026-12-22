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
  const captured = { evaluate: null, tools: [], hooks: [], asserts: [] };
  const ctx = {
    location: { directory: os.tmpdir() },
    agent: { transform: async (fn) => { fn({ list: () => [], get: () => undefined, update: () => {}, default: () => {} }); } },
    tool: {
      transform: async (fn) => { fn({ list: () => [], add: (t) => captured.tools.push(t), update: () => {} }); },
      hook: async (name, fn) => { captured.tools.push({ name: 'hook:' + name, execute: fn }); },
    },
    session: {
      hook: async (name, fn) => { captured.hooks.push(name); if (name === 'context') captured.context = fn; },
      get: opts.get,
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
    ]) {
      expect(names).toContain(key);
    }
  });
});
