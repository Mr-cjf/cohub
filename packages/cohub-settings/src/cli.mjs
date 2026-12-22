import path from 'node:path';
import { createSettingsServer } from './server.mjs';

async function loadAdapter(filename, name) {
  const url = new URL(`./adapters/${filename}.mjs`, import.meta.url);
  try {
    const { access } = await import('node:fs/promises');
    await access(url);
  } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  return (await import(url.href))[name];
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) { console.log('用法：npm run config:web -- [--project <目录>]'); return; }
  if (args.length && (args.length !== 2 || args[0] !== '--project' || !args[1] || args[1].startsWith('--'))) throw new Error('参数无效');
  const projectDir = path.resolve(args[1] || process.cwd());
  const { stat } = await import('node:fs/promises');
  if (!(await stat(projectDir)).isDirectory()) throw new Error('项目目录无效');
  const [codexAdapter, opencodeAdapter] = await Promise.all([loadAdapter('codex', 'codexAdapter'), loadAdapter('opencode', 'opencodeAdapter')]);
  const app = createSettingsServer({ adapters: { codex: codexAdapter, opencode: opencodeAdapter }, projectDir });
  const { url } = await app.listen();
  console.log(`共用浏览器设置：${url}`);
  console.log('令牌仅供本机操作者；重启后请使用新入口。按 Ctrl+C 关闭。');
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { app.close().then(() => process.exit(0), () => process.exit(1)); });
}
main().catch(() => { console.error('设置预览无法启动，请检查参数、项目目录与适配器。'); process.exitCode = 1; });
