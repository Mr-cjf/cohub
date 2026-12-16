// @ts-nocheck — Bun 测试在运行时执行，类型由 bun:test 全局提供（对齐 index.test.ts 写法）
// src/orchestrator-task-scope.test.ts
// 队长委派边界回归：OpenCode 的队长（co-orchestrator / co-orchestrator-gpt）不能创建智能体，
// 只能把 task 委派给插件静态注册的队员。
//
// 两层证据：
// 1) 纯函数层：名单/权限从注册定义派生（队长排除、未知不纳入、顺序 deny→allow）；
// 2) 注册链路层：在隔离 HOME 子进程中导入真实插件入口，调用真实工厂 + config hook，
//    断言 hooks.agent 上两位队长的 permission.task、队员原权限未被改动、提示词约束存在。
//    与 index.test.ts 同一隔离策略：所有 config/state/log 路径锚定 os.homedir()，
//    子进程把 HOME/USERPROFILE/XDG_* 全部重定向到临时目录，主进程不加载生产模块。

import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CAPTAIN_AGENTS,
  CAPTAIN_SUPPORT_TOOLS,
  applyCaptainScope,
  buildCaptainTaskPermission,
  isCaptain,
  listTeamMembers,
  type AgentDefinitionLike,
} from './orchestrator-task-scope';

const INDEX_TS_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.ts');

/** 真实注册真源：2 队长 + 11 队员 = 13 个 agent（与 AGENTS.md 一致） */
const EXPECTED_MEMBERS = [
  'co-oracle',
  'co-librarian',
  'co-explorer',
  'co-designer',
  'co-fixer',
  'co-observer',
  'co-council',
  'co-rule-user',
  'co-rule-project',
  'co-rule-app',
  'co-planner',
];

describe('listTeamMembers（从注册定义派生队员名单）', () => {
  test('只收 subagent 注册项，队长与任意外部名都不纳入', () => {
    const agents: AgentDefinitionLike[] = [
      { name: 'co-orchestrator', config: { mode: 'primary' } },
      { name: 'co-orchestrator-gpt', config: { mode: 'primary' } },
      { name: 'co-fixer', config: { mode: 'subagent' } },
      { name: 'co-oracle', config: { mode: 'subagent' } },
      { name: 'general', config: { mode: 'all' } },
      { name: 'ghost-agent' },
    ];
    expect(listTeamMembers(agents)).toEqual(['co-fixer', 'co-oracle']);
  });

  test('保持注册顺序并去重（同名重复注册不产生重复 allow）', () => {
    const agents: AgentDefinitionLike[] = [
      { name: 'co-planner', config: { mode: 'subagent' } },
      { name: 'co-fixer', config: { mode: 'subagent' } },
      { name: 'co-planner', config: { mode: 'subagent' } },
    ];
    expect(listTeamMembers(agents)).toEqual(['co-planner', 'co-fixer']);
  });

  test('支持扁平形态（config 摊平在顶层）', () => {
    const agents: AgentDefinitionLike[] = [
      { name: 'co-fixer', mode: 'subagent' },
      { name: 'co-orchestrator', mode: 'primary' },
    ];
    expect(listTeamMembers(agents)).toEqual(['co-fixer']);
  });

  test('isCaptain 覆盖两个同角色变体，且不误伤前缀相似的队员名', () => {
    expect(CAPTAIN_AGENTS).toEqual(['co-orchestrator', 'co-orchestrator-gpt']);
    expect(isCaptain('co-orchestrator')).toBe(true);
    expect(isCaptain('co-orchestrator-gpt')).toBe(true);
    expect(isCaptain('co-orchestrator-x')).toBe(false);
    expect(isCaptain('co-fixer')).toBe(false);
  });
});

describe('队长可选工具遵循用户配置', () => {
  test('完整辅助工具清单与开发规范一致', () => {
    expect([...CAPTAIN_SUPPORT_TOOLS].sort()).toEqual(['question', 'todowrite', 'acp_status', 'compress', 'close_job'].sort());
  });

  test('通配 deny 和 ask 不会被默认 allow 覆盖', () => {
    for (const effect of ['deny', 'ask']) {
      const config = { permission: { '*': effect } };
      applyCaptainScope(config, { '*': 'deny' });
      for (const name of ['question', 'todowrite', 'acp_status', 'compress']) {
        expect(config.permission[name]).toBe(effect);
        expect(config.tools[name]).toBe(effect !== 'deny');
      }
      expect(config.permission.close_job).toBe('allow');
    }
  });

  test('最后匹配优先，permission 优先于 legacy tools，工作工具仍关闭', () => {
    const config = { permission: { '*': 'deny', 'q?e*': 'ask', todowrite: 'allow', 'todo*': 'deny', read: 'allow' }, tools: { question: false } };
    applyCaptainScope(config, { '*': 'deny' });
    expect(config.permission.question).toBe('ask');
    expect(config.permission.todowrite).toBe('deny');
    expect(config.permission.read).toBe('deny');
  });
});

describe('buildCaptainTaskPermission（V1 有序映射）', () => {
  const agents: AgentDefinitionLike[] = [
    { name: 'co-orchestrator', config: { mode: 'primary' } },
    { name: 'co-orchestrator-gpt', config: { mode: 'primary' } },
    { name: 'co-fixer', config: { mode: 'subagent' } },
    { name: 'co-oracle', config: { mode: 'subagent' } },
  ];

  test('先 * deny，再逐个队员 allow（最后匹配优先）', () => {
    const perm = buildCaptainTaskPermission(agents);
    expect(perm['*']).toBe('deny');
    expect(perm['co-fixer']).toBe('allow');
    expect(perm['co-oracle']).toBe('allow');
    // 顺序即语义：通配 deny 必须在前
    expect(Object.keys(perm)).toEqual(['*', 'co-fixer', 'co-oracle']);
  });

  test('队长自身与他人代理名都不在 allow 名单（另一队长被 * deny 拦住）', () => {
    const perm = buildCaptainTaskPermission(agents);
    expect(perm['co-orchestrator']).toBeUndefined();
    expect(perm['co-orchestrator-gpt']).toBeUndefined();
    expect(perm['general']).toBeUndefined();
  });

  test('无队员时仍保留通配 deny（不放开委派）', () => {
    expect(buildCaptainTaskPermission([{ name: 'co-orchestrator', config: { mode: 'primary' } }])).toEqual({
      '*': 'deny',
    });
  });
});

/**
 * 子进程 runner：导入真实插件入口，经真实工厂 + config hook 断言注册链路。
 * 输出单行 JSON：`[{ ok, message }]`。字符串内不使用反引号与 ${} 插值。
 */
const RUNNER_SRC = `// @ts-nocheck
import CoHubPlugin, * as entry from __INDEX_TS_PATH__;
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const expectedHome = process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME;
assert.ok(expectedHome && os.homedir() === expectedHome, '隔离守卫失败：os.homedir() 未指向临时 HOME');
assert.deepEqual([...new Set(Object.values(entry))], [CoHubPlugin], '1.x 会枚举并调用根入口的所有导出');

const client = {
  session: {
    abort: async () => ({ data: {}, error: undefined }),
    messages: async () => ({ data: [], error: undefined }),
    prompt: async () => ({ data: {}, error: undefined }),
    message: async () => ({ data: {}, error: undefined }),
  },
};
const projectDir = fs.mkdtempSync(path.join(os.homedir(), 'cohub-proj-'));
const hooks = await CoHubPlugin({
  client,
  project: { id: 'cohub-scope-test', directories: [projectDir] },
  directory: projectDir,
  worktree: projectDir,
  serverUrl: new URL('http://127.0.0.1:1'),
  $: () => {},
});

const CAPTAINS = ['co-orchestrator', 'co-orchestrator-gpt'];
const EXPECTED = __EXPECTED_MEMBERS__;

function assertDispatchOnly(cfg, captain) {
  const { permission, tools } = cfg;
  assert.equal(Object.keys(permission)[0], '*');
  assert.equal(Object.keys(tools)[0], '*');
  for (const name of ['*', 'read', 'grep', 'glob', 'list', 'lsp', 'execute', 'webfetch', 'websearch']) {
    assert.equal(permission[name], 'deny', captain + ' 不应授权 ' + name);
    assert.equal(tools[name], false, captain + ' 不应打开旧开关 ' + name);
  }
  for (const name of ['todowrite', 'acp_status', 'compress', 'close_job']) {
    assert.equal(permission[name], 'allow', captain + ' 缺少调度能力 ' + name);
    assert.equal(tools[name], true);
  }
  assert.equal(tools.task, true);
  assert.equal(permission['mcp_*'], undefined);
  assert.equal(tools.mcp_search, undefined);
}

function run() {
  const agents = hooks.agent || {};
  const names = Object.keys(agents);
  assert.equal(names.length, EXPECTED.length + 2, '注册总数应为 11 队员 + 2 队长，实际 ' + names.length);

  // 1) 队员名单与真源一致：除两位队长外全部为 subagent
  const members = [];
  for (const name of names) {
    if (CAPTAINS.includes(name)) continue;
    const cfg = agents[name];
    assert.equal(cfg.mode, 'subagent', name + ' 应为 subagent');
    assert.ok(cfg.description?.trim(), name + ' 缺少描述时宿主会提示仅限用户点名调用');
    members.push(name);
  }
  assert.deepEqual(members.slice().sort(), EXPECTED.slice().sort(), '队员名单与注册真源不一致');

  // 2) 两位队长的 permission.task：* deny + 逐队员 allow，顺序固定
  for (const captain of CAPTAINS) {
    const cfg = agents[captain];
    assert.ok(cfg, captain + ' 未注册');
    assertDispatchOnly(cfg, captain);
    const task = cfg.permission && cfg.permission.task;
    assert.ok(task && typeof task === 'object', captain + ' 缺少 permission.task');
    assert.equal(task['*'], 'deny', captain + ' 必须默认拒绝委派');
    assert.deepEqual(Object.keys(task), ['*'].concat(members), captain + ' 的 task 名单/顺序不正确');
    for (const m of members) assert.equal(task[m], 'allow', captain + ' 应允许委派给 ' + m);
    for (const bad of ['co-orchestrator', 'co-orchestrator-gpt', 'general', 'build', 'ghost-agent']) {
      assert.equal(task[bad], undefined, captain + ' 不应把 ' + bad + ' 纳入 allow 名单');
    }
    // 既是队长又保留自身既有权限（task/close_job 不变），但命令执行与编辑强制 deny
    assert.equal(cfg.permission.close_job, 'allow', captain + ' 的 close_job 应保持 allow');
    assert.equal(cfg.permission.council_session, 'deny', captain + ' 的 council_session 应保持 deny');
    assert.equal(cfg.permission.bash, 'deny', captain + ' 的命令执行必须强制 deny');
    assert.equal(cfg.permission.edit, 'deny', captain + ' 的编辑能力必须强制 deny');
    assert.equal(cfg.tools && cfg.tools.bash, false, captain + ' 的 legacy tools.bash 必须关闭');
    assert.equal(cfg.tools && cfg.tools.edit, false, captain + ' 的 legacy tools.edit 必须关闭');
    assert.equal(cfg.tools && cfg.tools.write, false, captain + ' 的 legacy tools.write 必须关闭');
    assert.equal(cfg.tools && cfg.tools.patch, false, captain + ' 的 legacy tools.patch 必须关闭');
  }

  // 3) 队员自身权限不被改动：无 task 键，原 council_session/close_job deny 保留
  for (const m of members) {
    const perm = agents[m].permission || {};
    assert.equal(perm['*'], undefined, m + ' 不应被队长的通配限制影响');
    assert.equal(perm.read, undefined);
    assert.equal(perm.task, undefined, m + ' 不应被注入 task 委派限制');
    assert.equal(perm.close_job, 'deny', m + ' 的 close_job 应保持 deny');
  }
  assert.equal((agents['co-council'].permission || {}).council_session, 'allow', 'co-council 应保持 council_session allow');
  assert.equal((agents['co-fixer'].permission || {}).council_session, 'deny', 'co-fixer 应保持 council_session deny');

  // 4) 提示词约束：两位队长都写明不能创建/虚构智能体，task 只能填已配置名称
  for (const captain of CAPTAINS) {
    const prompt = String(agents[captain].prompt || '');
    assert.ok(prompt.includes('队长不是代理工厂'), captain + ' 提示词缺少“不能创建智能体”约束');
    assert.ok(prompt.includes('permission.task'), captain + ' 提示词缺少权限层说明');
    assert.ok(prompt.includes('subagent_type'), captain + ' 提示词缺少 task 只能填已配置名称的约束');
    assert.ok(prompt.includes('.opencode/'), captain + ' 提示词应禁止借工作区配置加入新人');
    assert.ok(prompt.includes('~/.config/opencode/'), captain + ' 提示词应禁止借全局配置加入新人');
  }

  return { ok: true, members };
}

async function runConfigHook() {
  // 模拟用户 opencode.json：队长被放宽为任意委派，队员自带 bash 授权
  const cfg = {
    default_agent: 'co-orchestrator',
    agent: {
      'co-orchestrator': { mode: 'primary', permission: { task: { '*': 'allow', 'ghost-agent': 'allow' }, read: 'allow', 'mcp_*': 'allow', '*': 'allow' } },
      'co-orchestrator-gpt': { mode: 'primary', permission: { bash: 'allow', edit: 'allow', grep: 'allow', glob: 'allow', question: 'deny' }, tools: { read: true, mcp_search: true, '*': true } },
      'co-explorer': { mode: 'subagent', permission: { read: 'allow', grep: 'ask' } },
      'co-fixer': { mode: 'subagent', permission: { bash: 'allow', edit: 'allow' } },
    },
  };
  await hooks.config(cfg);

  for (const captain of CAPTAINS) {
    assertDispatchOnly(cfg.agent[captain], captain);
    const perm = cfg.agent[captain].permission;
    assert.equal(perm.task['*'], 'deny', 'config hook 必须强制覆盖 ' + captain + ' 的 task 通配为 deny');
    assert.equal(perm.task['ghost-agent'], undefined, 'config hook 不得保留未注册代理 allow');
    assert.deepEqual(Object.keys(perm.task), ['*'].concat(EXPECTED), 'config hook 的 task 名单应来自注册真源');
  }
  for (const captain of CAPTAINS) {
    const perm = cfg.agent[captain].permission;
    assert.equal(perm.bash, 'deny', 'config hook 必须把 ' + captain + ' 的 bash 压成 deny');
    assert.equal(perm.edit, 'deny', 'config hook 必须把 ' + captain + ' 的 edit 压成 deny');
    const tools = cfg.agent[captain].tools || {};
    assert.equal(tools.bash, false, captain + ' 的 legacy tools.bash 必须关闭');
    assert.equal(tools.edit, false, captain + ' 的 legacy tools.edit 必须关闭');
    assert.equal(tools.write, false, captain + ' 的 legacy tools.write 必须关闭');
    assert.equal(tools.patch, false, captain + ' 的 legacy tools.patch 必须关闭');
  }
  assert.equal(cfg.agent['co-orchestrator-gpt'].permission.question, 'deny');
  assert.equal(cfg.agent['co-explorer'].permission.read, 'allow');
  assert.equal(cfg.agent['co-explorer'].permission.grep, 'ask');
  assert.equal(cfg.agent['co-fixer'].permission.bash, 'allow', '队员既有 bash 授权应保留');
  assert.equal(cfg.agent['co-fixer'].permission.edit, 'allow', '队员既有 edit 授权应保留');
  assert.equal(cfg.agent['co-fixer'].permission.task, undefined, '队员不应被注入 task 限制');

  const restricted = { agent: {
    'co-orchestrator': { tools: { compress: false, acp_status: false } },
    'co-orchestrator-gpt': { permission: { 'acp_*': 'deny', compress: 'ask' } },
  } };
  await hooks.config(restricted);
  await hooks.config(restricted);
  for (const captain of CAPTAINS) {
    const { permission, tools } = restricted.agent[captain];
    assert.equal(permission.acp_status, 'deny');
    assert.equal(tools.acp_status, false);
    assert.equal(permission.compress, captain === 'co-orchestrator' ? 'deny' : 'ask');
    assert.equal(tools.compress, captain !== 'co-orchestrator');
  }

  const legacy = { agent: {
    'co-orchestrator': { tools: { question: false, todowrite: false } },
    'co-orchestrator-gpt': { tools: { '*': false }, permission: { 'q*': 'ask' } },
  } };
  await hooks.config(legacy);
  assert.equal(legacy.agent['co-orchestrator'].permission.question, 'deny');
  assert.equal(legacy.agent['co-orchestrator-gpt'].permission.question, 'ask');
  for (const captain of CAPTAINS) {
    assert.equal(legacy.agent[captain].permission.todowrite, 'deny');
    assert.equal(legacy.agent[captain].tools.todowrite, false);
    assert.equal(legacy.agent[captain].permission.task['co-fixer'], 'allow');
  }
}

await runConfigHook();
console.log(JSON.stringify([run()]));
await hooks.dispose();
`;

function runIsolated(): { ok: boolean; message?: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cohub-scope-home-'));
  let result: { ok: boolean; message?: string } | undefined;
  try {
    const runnerPath = path.join(home, 'runner.ts');
    fs.writeFileSync(
      runnerPath,
      RUNNER_SRC
        .replace('__INDEX_TS_PATH__', JSON.stringify(INDEX_TS_PATH))
        .replace('__EXPECTED_MEMBERS__', JSON.stringify(EXPECTED_MEMBERS)),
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
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    if (res.error) {
      result = { ok: false, message: 'spawn 失败: ' + (res.error.message ?? String(res.error)) };
    } else if (res.status !== 0) {
      const tail = ((res.stderr ?? '') + (res.stdout ?? '')).trim().split('\n').slice(-6).join('\n');
      result = { ok: false, message: 'runner 退出码 ' + res.status + ': ' + tail };
    } else {
      const lastLine = (res.stdout ?? '').trim().split('\n').filter(l => l.trim()).pop();
      if (!lastLine) result = { ok: false, message: 'runner 无输出' };
      else {
        const parsed = JSON.parse(lastLine);
        result = parsed && parsed[0] && typeof parsed[0].ok === 'boolean'
          ? { ok: parsed[0].ok, message: parsed[0].message }
          : { ok: false, message: 'runner 输出异常: ' + lastLine.slice(0, 200) };
      }
    }
  } finally {
    try {
      fs.rmSync(home, { recursive: true, force: true });
    } catch (err) {
      const cleanMsg = '临时 HOME 清理失败（残留: ' + home + '）: ' + (err instanceof Error ? err.message : String(err));
      result = result && result.ok === false
        ? { ok: false, message: result.message + '\n---\n' + cleanMsg }
        : { ok: false, message: cleanMsg };
    }
  }
  return result ?? { ok: false, message: '未执行' };
}

describe('注册链路：两位队长的 permission.task（真实插件工厂）', () => {
  test('队长 * deny + 逐队员 allow；另一队长/未知被拒；队员原权限与提示词不变式成立', () => {
    const r = runIsolated();
    if (!r.ok) throw new Error(r.message ?? '子进程用例失败');
  }, 90_000);
});
