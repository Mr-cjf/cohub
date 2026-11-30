import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const source = readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8');
function load(markdown = function MarkdownText() {}) {
  let api;
  const React = { createElement: (type, props, ...children) => ({ type, props: props || {}, children }), memo: x => x };
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load: m => { api = m.factory(name => {
    if (name === 'react') return React;
    if (name === '@deepseek-ai/dsh-client-ui-primitives') { if (!markdown) throw new Error('unavailable'); return { MarkdownText: markdown }; }
    throw new Error(name);
  }); } } }, console, URL, Set, Map, WeakMap, TextEncoder, TextDecoder });
  return api.__internals;
}
const api = load();
const result = (text, extra = {}) => ({ phase: 'result', callId: 'fixture', block: { content: [{ type: 'text', text }], ...extra } });
function flatten(node) { if (!node || typeof node !== 'object') return [node]; return [node, ...node.children.flatMap(flatten)]; }
// 传给 MarkdownText 的正文里不得残留裸契约标签：omitHtml 会整段丢弃 raw HTML，标签内的正文随之消失。
const BARE_CONTRACT = /<\/?(summary|changes|verification)>/;
function markdownTextOf(props) {
  const md = flatten(api.JobOutputView(props)).find(x => x?.type?.name === 'MarkdownText');
  assert.ok(md, '应把正文交给 MarkdownText');
  return md.props.text;
}

test('完整契约转标题、代码围栏和行内标签保持不变', () => {
  const input = '<summary>\n**成功**\n</summary>\n<changes>\n- a\n</changes>\n<verification>\n通过\n</verification>';
  const out = api.jobResultMarkdown(input);
  for (const heading of ['摘要', '变更', '验证']) assert.ok(out.includes('## ' + heading));
  for (const body of ['**成功**', '- a', '通过']) assert.ok(out.includes(body));
  for (const fence of ['```xml', '~~~~xml', '````xml']) {
    const close = fence.startsWith('~') ? '~~~~' : fence.startsWith('````') ? '````' : '```';
    const code = `${fence}\n<summary>\n原样\n</summary>\n${close}`;
    assert.equal(api.jobResultMarkdown(code), code);
  }
});

test('同行契约转标题+正文（不丢内容、不留裸标签）', () => {
  for (const [tag, heading] of [['summary', '摘要'], ['changes', '变更'], ['verification', '验证']]) {
    const out = api.jobResultMarkdown(`<${tag}>结论-${tag}</${tag}>`);
    assert.ok(out.includes('## ' + heading), `同行契约应转标题：${tag}`);
    assert.ok(out.includes(`结论-${tag}`), `正文必须保留：${tag}`);
    assert.ok(!BARE_CONTRACT.test(out), `不得留裸契约标签：${tag}`);
  }
  const mixed = api.jobResultMarkdown('前缀 <summary>结论</summary> 后缀');
  assert.ok(mixed.includes('结论') && mixed.includes('前缀') && mixed.includes('后缀'));
  assert.ok(!BARE_CONTRACT.test(mixed));
});

test('未配对 / 错配 / 嵌套混合：标签转义为可见文本，正文全部可见', () => {
  const cases = [
    ['<summary>\n未完成', '未完成'],
    ['<summary>\na\n</changes>', 'a'],
    ['<summary>\n<changes>\na\n</changes>\n</summary>', 'a'],
    ['前 <summary>\nx\n</summary>', 'x'],
    ['</summary>\n悬空闭标签', '悬空闭标签'],
  ];
  for (const [raw, body] of cases) {
    const out = api.jobResultMarkdown(raw);
    assert.ok(out.includes(body), `正文必须保留：${JSON.stringify(raw)}`);
    assert.ok(!BARE_CONTRACT.test(out), `不得留裸契约标签：${JSON.stringify(raw)}`);
    assert.ok(out.includes('&lt;') || out.includes('## '), '标签应转义为可见文本或升级为标题');
    // 真正送进渲染器的文本同样不得含裸标签，否则 omitHtml 会吞掉正文。
    assert.ok(!BARE_CONTRACT.test(markdownTextOf(result(raw))), `renderer 文本不得含裸标签：${JSON.stringify(raw)}`);
  }
});

test('围栏与行内代码里的 XML 原文保留', () => {
  const raw = '用 `<summary>` 标记：<summary>\n结论\n</summary>';
  const out = api.jobResultMarkdown(raw);
  assert.ok(out.includes('`<summary>`'), '行内代码原文必须保留');
  assert.ok(out.includes('结论'));
  assert.ok(!BARE_CONTRACT.test(out.replace('`<summary>`', '')), '仅代码中的裸标签允许保留');
  const inline = '``<summary>包含 ` 字符</summary>`` 与 `<img onerror=evil>`';
  assert.equal(api.jobResultMarkdown(inline), inline, '不同长度的反引号不能提前关闭代码');
  assert.equal(markdownTextOf(result(inline)), inline);
  const unclosed = '```\n<summary>\nx\n</summary>';
  assert.equal(api.jobResultMarkdown(unclosed), unclosed);
  assert.equal(markdownTextOf(result(unclosed)), unclosed);
});

test('普通文本、链接与空结果不会丢失', () => {
  const raw = 'ordinary job\nStatus: running\n[1/2]\n';
  assert.equal(api.jobResultModel(result(raw)).raw, raw);
  assert.equal(api.jobResultModel(result(raw)).markdown, raw);
  const linked = '见 [文档](https://example.com/a) 与 `code`';
  assert.equal(api.jobResultMarkdown(linked), linked);
  assert.ok(api.JobOutputView(result('')));
});

test('空白 / 空字符串结果默认可见「（空结果）」，不藏在隐藏 raw 区', () => {
  for (const empty of ['', '   \n\t ', '\n\n']) {
    const tree = flatten(api.JobOutputView(result(empty)));
    assert.ok(!tree.some(x => x?.type?.name === 'MarkdownText'), '空正文不应启用 Markdown');
    const pre = tree.find(x => x?.type === 'pre' && x.props.className === 'job-original');
    assert.ok(pre, '必须有原文区');
    assert.equal(pre.children[0], '（空结果）');
    assert.equal(pre.props.style.display, 'block', '空结果必须默认可见');
    assert.ok(tree.some(x => x?.type === 'p' && x.children[0] === '暂无正文，已显示完整原文。'));
  }
  const running = flatten(api.JobOutputView({ ...result(''), phase: 'start' }));
  assert.ok(running.every(x => x !== '（空结果）'), '运行中不显示空结果');
});

test('只允许明确文本结果使用Markdown，非文本完整保底', () => {
  const props = result(''); props.block.content = [{ type: 'image', mimeType: 'image/png', data: 'abc' }, { type: 'text', text: 'extra' }];
  const model = api.jobResultModel(props);
  assert.equal(model.textual, false); assert.ok(model.raw.includes('abc')); assert.ok(model.raw.includes('extra'));
  assert.equal(flatten(api.JobOutputView(props)).filter(x => x?.type?.name === 'MarkdownText').length, 0);
});

test('准备/运行/错误/返回状态及原文随props变化，无模型数据修改', () => {
  for (const [phase, status] of [['preparing', '准备中'], ['start', '运行中'], ['result', '已返回']]) {
    const props = result('正文'); props.phase = phase; const before = JSON.stringify(props);
    const model = api.jobResultModel(props); assert.equal(model.status, status); assert.equal(JSON.stringify(props), before);
  }
  const props = result('失败详情', { isError: true, error: { message: '错误原因' }, call: { argsRaw: '{"job_id":"a"}' } });
  const model = api.jobResultModel(props); assert.equal(model.status, '错误'); assert.ok(model.errorText.includes('错误原因')); assert.equal(model.raw, '失败详情');
});

test('危险内容交给公共安全组件、禁HTML；原文只用React文本节点', () => {
  const raw = '<script>alert(1)</script>\n[x](javascript:alert(1))\n![x](data:text/html,evil)\n```html\n<img onerror=evil>\n```';
  const tree = flatten(api.JobOutputView(result(raw)));
  const md = tree.find(x => x?.type?.name === 'MarkdownText');
  assert.equal(md.props.omitHtml, true);
  assert.ok(md.props.text.includes('&lt;script>alert(1)&lt;/script>'), '脚本标签与正文必须显示为可见文本');
  assert.ok(md.props.text.includes('```html\n<img onerror=evil>\n```'), '围栏中的 HTML 必须原样保留');
  assert.ok(tree.includes(raw)); assert.ok(tree.every(x => !x?.props?.dangerouslySetInnerHTML));
  assert.ok(tree.every(x => !['script', 'img', 'iframe'].includes(x?.type)), '视图不能创建危险 HTML 元素');
  for (const html of ['<div>安全正文</div>', '<script>安全正文</script>', '<!--安全正文-->', '<custom attr="x">安全正文', '<summary><img onerror=evil>安全正文</summary>']) {
    const text = markdownTextOf(result(html));
    assert.ok(text.includes('安全正文'), 'HTML 标签中的正文不得丢失');
    assert.ok(!text.includes('<'), '代码外不能留下会被 omitHtml 吞掉的 HTML');
    assert.ok(text.includes('&lt;'), '标签应作为可见文本显示');
  }
  assert.ok(tree.some(x => x?.type === 'input' && x.props.type === 'checkbox'));
  assert.ok(api.JOB_OUTPUT_CSS.includes(':checked~.job-original'));
  assert.ok(api.JOB_OUTPUT_CSS.includes('overflow-x:auto'));
});

test('宿主状态尾行与正文分离，统计信息与原文完整保留', () => {
  const raw = '# 结果\n正文\n[status: running, 3 chunks]';
  const model = api.jobResultModel(result(raw));
  assert.equal(model.status, 'running'); assert.equal(model.trailer, '[status: running, 3 chunks]');
  assert.equal(model.markdown, '# 结果\n正文'); assert.equal(model.raw, raw);
  assert.equal(api.jobResultModel(result('失败\n[status: failed]')).error, true);
});

test('SDK缺失明确降级为完整原文', () => {
  const missing = load(null); const tree = flatten(missing.JobOutputView(result('# raw')));
  assert.ok(tree.includes('# raw')); assert.ok(tree.includes('安全 Markdown 组件不可用，已显示完整原文。'));
});

test('使用不同于默认0的低优先级；inject返回disposer并清理样式', () => {
  let callback, options, component, disposed = false;
  const ctx = { effect: fn => fn(), slots: { inject: (name, fn) => { assert.equal(name, 'tool.call.toolview'); callback = fn; }, register: (o, c) => { options = o; component = c; return () => { disposed = true; }; } } };
  api.registerJobOutputView(ctx); const stop = callback();
  assert.equal(options.key, 'job_output'); assert.equal(options.priority, -10); assert.equal(component, api.JobOutputView); stop(); assert.equal(disposed, true);
});
