import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createStore, SettingsError } from './store.mjs';

const assets = new Map([['/', ['index.html', 'text/html; charset=utf-8']], ['/index.html', ['index.html', 'text/html; charset=utf-8']], ['/app.js', ['app.js', 'text/javascript; charset=utf-8']], ['/style.css', ['style.css', 'text/css; charset=utf-8']]]);
const defaultPublic = fileURLToPath(new URL('../public/', import.meta.url));
const error = (status, message) => { throw new SettingsError(status, message); };

export function createSettingsServer({ store, adapters, publicDir = defaultPublic, token = randomBytes(32).toString('hex'), ...context } = {}) {
  store ??= createStore({ adapters, ...context });
  let origin;
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
    try {
      if (!origin || req.headers.host !== new URL(origin).host || (req.headers.origin !== undefined && req.headers.origin !== origin)) error(403, '请求来源不被允许');
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) error(400, '无效的请求地址');
      const url = new URL(req.url, origin);
      if (url.pathname === '/api/config') {
        const supplied = Buffer.from(req.headers.authorization || '');
        const expected = Buffer.from(`Bearer ${token}`);
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) error(401, '需要本次启动的认证令牌');
        if (!['GET', 'PATCH'].includes(req.method)) error(400, '无效的请求方法');
        if ([...url.searchParams.keys()].some(key => !['platform', 'scope'].includes(key)) || url.searchParams.getAll('platform').length !== 1 || url.searchParams.getAll('scope').length !== 1) error(400, '无效的查询参数');
        const platform = url.searchParams.get('platform');
        const scope = url.searchParams.get('scope');
        if (!['codex', 'opencode'].includes(platform) || !['user', 'project'].includes(scope)) error(400, '无效的平台或作用域');
        if (req.method === 'GET') return json(200, await store.get(platform, scope));
        if (req.headers.origin !== origin) error(403, '保存需要同源 Origin');
        if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) error(400, '保存需要 application/json');
        if (req.headers['content-encoding']) error(400, '不接受压缩请求');
        let size = 0;
        const chunks = [];
        for await (const chunk of req) { size += chunk.length; if (size > 64 * 1024) error(400, '请求体过大'); chunks.push(chunk); }
        let payload;
        try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { error(422, '请求体不是有效的严格 JSON'); }
        return json(200, await store.patch(platform, scope, req.headers['if-match'], payload));
      }
      if (req.method !== 'GET' || url.search || !assets.has(url.pathname)) error(400, '无效的静态资源请求');
      const [filename, mime] = assets.get(url.pathname);
      let body;
      try { body = await readFile(path.join(publicDir, filename)); } catch { error(404, '前端资源尚未就绪'); }
      res.writeHead(200, { 'Content-Type': mime }); res.end(body);
    } catch (failure) {
      if (!res.headersSent) json(failure instanceof SettingsError ? failure.status : 500, { message: failure instanceof SettingsError ? failure.message : '设置服务无法完成请求' });
      else res.end();
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxHeadersCount = 40;
  return {
    server, token,
    async listen({ port = 0 } = {}) {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
      origin = `http://127.0.0.1:${server.address().port}`;
      return { origin, url: `${origin}/#token=${token}` };
    },
    async close() { await new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeIdleConnections?.(); }); }
  };
}
export const createServer = createSettingsServer;
