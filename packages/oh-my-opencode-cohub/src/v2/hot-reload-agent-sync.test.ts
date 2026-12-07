// @ts-nocheck — Bun 运行时提供 describe/test/expect
// 配置热重载断链回归（真实 v1 工厂 + 真实 adapt 适配）：
//
// 缺陷：`src/index.ts` 用 `{ ...agent.config, name, description }` 生成对外快照
// `agentConfigs`（= 工厂返回的 `hooks.agent`）。v2 入口在 setup 期用
// `Object.values(hooks.agent)` 抓住这批对象，之后只靠 `ctx.agent.reload()`
// 重放 transform 读它们（reload 不重跑 setup）。旧实现里 `reloadConfig` 只更新
// `agent.config`、没有回写快照，于是「面板显示新模型、实际派发仍旧模型」，
// 必须新开主会话才生效。
//
// 本测试在隔离 HOME 子进程里跑真实工厂，覆盖：
//   1. 同一插件实例 reload 后 hooks.agent['co-fixer'].model/variant 与内部配置一致；
//   2. transform 适配层读到新 provider/model（用真实 applyAgentDefinition）；
//   3. 装配期加工出的 permission 字段在 reload 后仍保留（不被整体替换）；
//   4. 用户删掉覆盖后，快照里旧的 model/variant 键被删除；
//   5. 坏 JSON 不静默回滚：reload 抛错且上一份有效配置与权限仍在。
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

// 本文件位于 src/v2/：v1 工厂入口在 src/index.ts（上一级），adapt 在同级
const dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_TS_PATH = path.join(dirname, '..', 'index.ts');
const ADAPT_TS_PATH = path.join(dirname, 'adapt.ts');

const RUNNER_SRC = `// @ts-nocheck
import CoHubPlugin from __INDEX_TS_PATH__;
import { applyAgentDefinition } from __ADAPT_TS_PATH__;
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { strict as assert } from 'node:assert';

// ===== 隔离守卫 =====
const expectedHome = process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME;
assert.ok(expectedHome && os.homedir() === expectedHome, '隔离守卫失败：os.homedir() 未指向临时 HOME');

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, message: (err && err.stack) || String(err) });
  }
}

function configPath() {
  return path.join(os.homedir(), '.config', 'opencode', 'oh-my-opencode-cohub.json');
}
function writeConfigText(text) {
  const p = configPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}
function writeConfig(cfg) {
  writeConfigText(JSON.stringify(cfg));
}

// v1 工厂只需要一个持有引用的 client；默认策略全为 none，不读父历史
function makeClient() {
  const calls = { prompt: 0, message: 0 };
  const client = {
    session: {
      abort: async () => ({ data: {}, error: undefined }),
      messages: async () => ({ data: [], error: undefined }),
      prompt: async () => { calls.prompt++; return { data: {}, error: undefined }; },
      message: async () => { calls.message++; return { data: {}, error: undefined }; },
    },
  };
  return { client, calls };
}

function makeInput(projectDir, client) {
  return {
    client,
    project: { id: 'cohub-hot-reload-sync', directories: [projectDir] },
    directory: projectDir,
    worktree: projectDir,
    experimental_workspace: { register: () => {} },
    serverUrl: new URL('http://127.0.0.1:1'),
    $: () => {},
  };
}

const projectDir = fs.mkdtempSync(path.join(os.homedir(), 'cohub-proj-'));
const stub = makeClient();

writeConfig({ agents: { 'co-fixer': { model: 'guiyi/gpt-6.1-sol', variant: 'max' } } });
const hooks = await CoHubPlugin(makeInput(projectDir, stub.client));
const snapshot = () => hooks.agent['co-fixer'];

// ---------- 0) 初始：快照与配置同源，权限已由装配期加工 ----------
await check('初始快照与首次配置一致，且权限字段已就位', async () => {
  assert.equal(snapshot().model, 'guiyi/gpt-6.1-sol');
  assert.equal(snapshot().variant, 'max');
  assert.equal(snapshot().name, 'co-fixer');
  assert.equal(snapshot().mode, 'subagent');
  assert.equal(typeof snapshot().description, 'string');
  assert.ok(snapshot().permission, '装配期必须写入 permission');
  assert.equal(snapshot().permission.council_session, 'deny');
  assert.equal(snapshot().permission.close_job, 'deny');
});

// ---------- 1) reload 后快照跟上（本 bug 的核心断言） ----------
await check('reload 后 hooks.agent[co-fixer].model/variant/prompt 与内部配置一致', async () => {
  writeConfig({ agents: { 'co-fixer': { model: 'anthropic/claude-opus-4', variant: 'high', prompt: '自定义 fixer 提示词' } } });
  const applied = hooks.reloadConfig(projectDir);
  assert.equal(snapshot().model, 'anthropic/claude-opus-4');
  assert.equal(snapshot().variant, 'high');
  assert.equal(snapshot().prompt, '自定义 fixer 提示词');
  assert.ok(applied['co-fixer'], 'reload 必须返回生效的覆盖项');
  assert.equal(applied['co-fixer'].model, 'anthropic/claude-opus-4');
});

// ---------- 2) transform 适配层读到新 provider/model ----------
await check('transform 重放读取新 provider/model/variant', async () => {
  const target = {
    mode: 'subagent',
    system: '',
    description: '',
    permissions: [{ action: '*', resource: '*', effect: 'allow' }],
    request: { settings: {}, headers: {}, body: {} },
  };
  applyAgentDefinition(target, snapshot());
  assert.equal(target.model.providerID, 'anthropic');
  assert.equal(target.model.id, 'claude-opus-4');
  assert.equal(target.model.variant, 'high');
  assert.equal(target.system, '自定义 fixer 提示词');
});

// ---------- 3) reload 不得整体替换快照：权限/工具约束必须保留 ----------
await check('reload 后权限字段仍保留（不被整体替换）', async () => {
  assert.ok(snapshot().permission, 'reload 后 permission 不能丢');
  assert.equal(snapshot().permission.council_session, 'deny');
  assert.equal(snapshot().permission.close_job, 'deny');
  assert.equal(snapshot().name, 'co-fixer', 'name 等装配字段不能被覆盖');
  assert.equal(snapshot().mode, 'subagent');
});

await check('reload 只影响目标代理，其他代理快照不串味', async () => {
  const explorer = hooks.agent['co-explorer'];
  assert.ok(explorer, 'co-explorer 必须存在');
  assert.ok(!('model' in explorer), 'co-explorer 未被覆盖，不应凭空出现 model');
});

// ---------- 4) 用户删掉覆盖：旧快照字段必须被删除（不能残留） ----------
await check('无覆盖时删除快照中已不存在的 model/variant', async () => {
  writeConfig({});
  hooks.reloadConfig(projectDir);
  assert.ok(!('model' in snapshot()), 'model 覆盖被删除后快照不能残留旧值');
  assert.ok(!('variant' in snapshot()), 'variant 覆盖被删除后快照不能残留旧值');
  assert.equal(typeof snapshot().prompt, 'string', 'prompt 应回落到内置基线而不是被删空');
  assert.ok(snapshot().prompt !== '自定义 fixer 提示词', 'prompt 必须回落到内置提示词');
  assert.equal(snapshot().permission.council_session, 'deny', '权限不随覆盖删除而消失');
});

// ---------- 5) 坏 JSON：抛错且保留上一份有效配置 ----------
await check('坏 JSON 不静默回滚：reload 抛错且上一份有效配置仍在', async () => {
  writeConfig({ agents: { 'co-fixer': { model: 'guiyi/gpt-6.1-sol', variant: 'max' } } });
  hooks.reloadConfig(projectDir);
  assert.equal(snapshot().model, 'guiyi/gpt-6.1-sol');

  writeConfigText('{ "agents": ');
  let threw = false;
  let message = '';
  try {
    hooks.reloadConfig(projectDir);
  } catch (err) {
    threw = true;
    message = (err && err.message) || String(err);
  }
  assert.ok(threw, '坏 JSON 必须抛错，不能当成空配置静默回滚');
  assert.match(message, /不是合法 JSON/);
  assert.equal(snapshot().model, 'guiyi/gpt-6.1-sol', '坏配置不得破坏上一份有效配置');
  assert.equal(snapshot().variant, 'max');
  assert.equal(snapshot().permission.council_session, 'deny');
});

await check('坏配置修好后 reload 恢复正常', async () => {
  writeConfig({ agents: { 'co-fixer': { model: 'openai/gpt-5', variant: 'minimal' } } });
  hooks.reloadConfig(projectDir);
  assert.equal(snapshot().model, 'openai/gpt-5');
  assert.equal(snapshot().variant, 'minimal');
});

// ---------- 6) V1 路径不破坏：config hook 读到的是同一份新值 ----------
await check('V1 config hook 使用同步后的快照值', async () => {
  const cfg = {};
  await hooks.config(cfg);
  assert.ok(cfg.agent && cfg.agent['co-fixer'], 'config hook 必须写入 co-fixer');
  assert.equal(cfg.agent['co-fixer'].model, 'openai/gpt-5');
  assert.equal(cfg.agent['co-fixer'].variant, 'minimal');
  assert.equal(cfg.agent['co-fixer'].permission.council_session, 'deny');
});

await hooks.dispose?.();
fs.rmSync(projectDir, { recursive: true, force: true });

console.log(JSON.stringify(results));
process.exit(0);
`;

interface CaseResult {
  name: string;
  ok: boolean;
  message?: string;
}

function runIsolated(): { results: CaseResult[]; failure?: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cohub-hot-reload-sync-home-'));
  try {
    const runnerPath = path.join(home, 'runner.ts');
    fs.writeFileSync(
      runnerPath,
      RUNNER_SRC.replace('__INDEX_TS_PATH__', JSON.stringify(INDEX_TS_PATH)).replace(
        '__ADAPT_TS_PATH__',
        JSON.stringify(ADAPT_TS_PATH),
      ),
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
        COHUB_CTX_DIAG: '0',
      },
      encoding: 'utf-8',
      timeout: 90_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    const out = (res.stdout ?? '').trim();
    if (res.error) return { results: [], failure: 'spawn 失败: ' + (res.error.message ?? String(res.error)) };
    if (res.status !== 0) {
      const tail = ((res.stderr ?? '') + '\n' + out).trim().split('\n').slice(-12).join('\n');
      return { results: [], failure: 'runner 退出码 ' + res.status + ': ' + tail };
    }
    const lastLine = out.split('\n').filter((l) => l.trim()).pop();
    if (!lastLine) return { results: [], failure: 'runner 无输出' };
    try {
      return { results: JSON.parse(lastLine) as CaseResult[] };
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

describe('配置热重载：agent 快照同步（真实工厂 + 真实 adapt）', () => {
  test('runner 成功返回用例结果', () => {
    expect(run.failure).toBeUndefined();
    expect(Array.isArray(run.results)).toBe(true);
    expect(run.results.length).toBeGreaterThan(0);
  });

  test('全部用例通过', () => {
    for (const r of run.results) {
      if (!r.ok) throw new Error(`${r.name} 失败: ${r.message ?? ''}`);
    }
    expect(run.results.every((r) => r.ok)).toBe(true);
  });

  test('关键分支确实被执行（防 runner 早退）', () => {
    const names = run.results.map((r) => r.name);
    for (const key of [
      'reload 后 hooks.agent[co-fixer].model/variant/prompt 与内部配置一致',
      'transform 重放读取新 provider/model/variant',
      'reload 后权限字段仍保留（不被整体替换）',
      '无覆盖时删除快照中已不存在的 model/variant',
      '坏 JSON 不静默回滚：reload 抛错且上一份有效配置仍在',
    ]) {
      expect(names).toContain(key);
    }
  });
});
