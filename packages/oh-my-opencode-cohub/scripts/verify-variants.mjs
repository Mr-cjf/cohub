// 先执行 npm run build，再执行 node scripts/verify-variants.mjs [opencode 可执行文件] [插件目录]。
// 真实 OpenCode 进程，所有模型请求都由本地模拟服务处理。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = process.argv[2] || 'opencode';
const plugin = resolve(process.argv[3] || join(dirname(fileURLToPath(import.meta.url)), '..'));
const home = mkdtempSync(join(tmpdir(), 'cohub-variants-'));
const cwd = join(home, 'project');
const config = join(home, '.config', 'opencode');
const observer = join(home, 'observer');
const roles = ['co-planner', 'co-council'];
const requests = [];
let delegated = 0;
let sequence = 0;

// 首次请求记录原始结果。两次委派完成后，在同一进程中验证新增、切换和删除覆盖。
async function observe(ctx) {
  const { readFileSync, writeFileSync } = await import('node:fs');
  const output = process.env.COHUB_TEST_MODELS;
  const config = process.env.COHUB_TEST_CONFIG;
  const readModels = async () => {
    const models = (await ctx.model.list()).data.filter(m => m.providerID === 'fixture');
    return Object.fromEntries(models.map(m => [m.id, m.variants]));
  };
  let councilStarted = false;
  let checked = false;
  await ctx.session.hook('context', async ({ agent }) => {
    if (agent === 'co-council') councilStarted = true;
    if (agent !== 'co-orchestrator' || checked) return;
    if (!councilStarted) {
      writeFileSync(output, JSON.stringify(await readModels()));
      return;
    }
    checked = true;
    const original = JSON.parse(readFileSync(config, 'utf8'));
    const states = [];
    for (const variant of ['max', 'high', undefined]) {
      const agents = { ...original.agents };
      if (variant) agents['co-oracle'] = { model: 'fixture/reload', variant };
      const events = ctx.event.subscribe({ types: ['agent.updated'] });
      const changed = (async () => {
        for await (const event of events) {
          if (event.type !== 'agent.updated') continue;
          const oracle = (await ctx.agent.list()).data.find(a => a.id === 'co-oracle');
          if (!oracle || oracle.model?.variant !== variant) continue;
          const models = await readModels();
          states.push({ variant: oracle.model?.variant, ids: models.reload.map(v => v.id) });
          return;
        }
      })();
      writeFileSync(config, JSON.stringify({ agents }));
      let timer;
      try {
        await Promise.race([changed, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`等待重载超时 ${variant}`)), 8000);
        })]);
      } finally {
        clearTimeout(timer);
      }
      writeFileSync(output + '.reload', JSON.stringify(states));
    }
  });
}

function chat(res, body, id) {
  const tool = body.tools?.find(t => t.function?.name === 'subagent');
  let call;
  if (tool && delegated < roles.length) {
    const agent = roles[delegated++];
    const args = { agent, description: '测试模型档位', prompt: `只回复 OK ${agent}` };
    call = { index: 0, id: `call_${id}`, type: 'function', function: { name: 'subagent', arguments: JSON.stringify(args) } };
  }
  const chunk = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
    id: `chatcmpl-${id}`, object: 'chat.completion.chunk', model: body.model, created: Math.floor(Date.now() / 1000),
    choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n');
  chunk({ role: 'assistant' });
  chunk(call ? { tool_calls: [call] } : { content: 'OK' });
  chunk({}, call ? 'tool_calls' : 'stop');
  res.end('data: [DONE]\n\n');
}

function responses(res, body, id) {
  requests.push({ agent: roles.find(role => JSON.stringify(body.input).includes(`OK ${role}`)), effort: body.reasoning?.effort });
  const response = { id: `resp_${id}`, object: 'response', model: body.model, status: 'in_progress', output: [], created_at: Math.floor(Date.now() / 1000) };
  const item = { type: 'message', id: `msg_${id}`, role: 'assistant', content: [], status: 'in_progress' };
  const part = { type: 'output_text', text: 'OK', annotations: [] };
  const ref = { item_id: item.id, output_index: 0, content_index: 0 };
  let n = 0;
  const event = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: n++, ...fields })}\n\n`);
  event('response.created', { response });
  event('response.output_item.added', { output_index: 0, item });
  event('response.content_part.added', { ...ref, part: { ...part, text: '' } });
  event('response.output_text.delta', { ...ref, delta: 'OK' });
  event('response.output_text.done', { ...ref, text: 'OK' });
  event('response.content_part.done', { ...ref, part });
  item.status = 'completed';
  item.content.push(part);
  event('response.output_item.done', { output_index: 0, item });
  event('response.completed', { response: { ...response, status: 'completed', output: [item], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } });
  res.end();
}

const server = createServer(async (req, res) => {
  let text = '';
  for await (const data of req) text += data;
  const body = JSON.parse(text);
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  if (req.url === '/v1/responses') responses(res, body, ++sequence);
  else chat(res, body, ++sequence);
});

try {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  for (const dir of [cwd, config, observer]) mkdirSync(dir, { recursive: true });
  const save = (dir, name, data) => writeFileSync(join(dir, name), JSON.stringify(data));
  save(observer, 'package.json', { name: 'variant-observer', type: 'module', exports: { './server': './index.js' } });
  writeFileSync(join(observer, 'index.js'), `export default { id: 'variant-observer', setup: ${observe.toString()} }`);
  const options = { apiKey: 'fixture', baseURL: `http://127.0.0.1:${server.address().port}/v1` };
  const model = { tool_call: true, limit: { context: 128000, output: 4000 } };
  save(config, 'opencode.json', {
    plugins: [plugin, observer].map(p => pathToFileURL(p).href),
    model: 'root/test', small_model: 'root/test', default_agent: 'co-orchestrator',
    provider: {
      root: { npm: '@ai-sdk/openai-compatible', options, models: { test: { ...model, name: 'test' } } },
      fixture: { npm: '@ai-sdk/openai', options, models: {
        'gpt-6.3-astra': { ...model, name: 'gpt-6.3-astra', reasoning: true },
        custom: { ...model, name: 'custom', variants: { max: { reasoningEffort: 'high' } } },
        reload: { ...model, name: 'reload', variants: { low: { reasoningEffort: 'low' } } },
      } },
    },
  });
  const target = { model: 'fixture/gpt-6.3-astra', variant: 'max' };
  save(config, 'oh-my-opencode-cohub.json', { agents: {
    'co-planner': target, 'co-council': target, 'co-fixer': { model: 'fixture/custom', variant: 'max' },
  } });
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENCODE_|COHUB_)/i.test(key))),
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, 'cache'),
    XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'), TMP: home, TEMP: home,
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', COHUB_TEST_MODELS: join(home, 'models.json'),
    COHUB_TEST_CONFIG: join(config, 'oh-my-opencode-cohub.json'),
  };
  const child = spawn(cli, ['run', '--standalone', '--agent', 'co-orchestrator', '--format', 'json', '-m', 'root/test', '测试两个子代理的推理档位'],
    { cwd, env, windowsHide: true, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log += data; });
  const code = await new Promise((r, reject) => { child.on('error', reject); child.on('close', r); });
  assert.equal(code, 0, log.slice(-1800));
  assert.doesNotMatch(log, /Variant unavailable|VariantUnavailableError/i);
  assert.deepEqual(requests, roles.map(agent => ({ agent, effort: 'max' })), JSON.stringify(requests) + log.slice(-1200));
  const models = JSON.parse(readFileSync(env.COHUB_TEST_MODELS, 'utf8'));
  const variants = models['gpt-6.3-astra'].map(v => v.id);
  assert.deepEqual(variants, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(models.custom.find(v => v.id === 'max')?.settings?.reasoningEffort, 'high');
  const reloaded = JSON.parse(readFileSync(env.COHUB_TEST_MODELS + '.reload', 'utf8'));
  assert.deepEqual(reloaded, [
    { variant: 'max', ids: ['low', 'max'] },
    { variant: 'high', ids: ['low', 'high'] },
    { ids: ['low'] },
  ]);
  console.log(JSON.stringify({ requests, variants, custom: 'high', reloaded }));
} finally {
  server.close();
  server.closeAllConnections();
  if (dirname(home) === resolve(tmpdir()) && home.startsWith(join(tmpdir(), 'cohub-variants-'))) rmSync(home, { recursive: true, force: true, maxRetries: 4 });
}
