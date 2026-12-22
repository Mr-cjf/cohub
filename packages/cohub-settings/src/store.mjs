import * as nativeFs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export class SettingsError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new SettingsError(status, message); };
const queues = new Map();
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeKey = value => typeof value === 'string' && value.length > 0 && value.length <= 100 && !['__proto__', 'prototype', 'constructor'].includes(value);
const text = value => typeof value === 'string' && value.length <= 512 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value);

async function serial(key, action) {
  const previous = queues.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(action);
  queues.set(key, current);
  try { return await current; } finally { if (queues.get(key) === current) queues.delete(key); }
}

export function createStore({ adapters = {}, homeDir, projectDir = process.cwd(), cwd = process.cwd(), env = process.env, fs = nativeFs } = {}) {
  const context = { homeDir: homeDir === undefined ? undefined : path.resolve(homeDir), projectDir: path.resolve(projectDir), cwd: path.resolve(cwd), env };
  function binding(platform, scope) {
    if (!['codex', 'opencode'].includes(platform) || !['user', 'project'].includes(scope)) fail(400, '无效的平台或作用域');
    const adapter = adapters[platform];
    if (!adapter) fail(422, '平台适配器尚未就绪');
    let paths;
    try { paths = adapter.paths(context); } catch { fail(422, '无法解析平台配置位置'); }
    if (!plain(paths) || typeof paths[scope] !== 'string') fail(422, '平台未提供该作用域');
    const layers = Object.entries(paths).filter(([, value]) => typeof value === 'string').map(([key, value]) => [key, path.resolve(context.cwd, value)]).sort(([a], [b]) => a.localeCompare(b));
    return { adapter, layers, target: path.resolve(context.cwd, paths[scope]) };
  }
  async function noLinks(filename) {
    const root = path.parse(filename).root;
    let cursor = root;
    for (const part of filename.slice(root.length).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part);
      try { if ((await fs.lstat(cursor)).isSymbolicLink()) fail(422, '配置路径不允许符号链接或目录联接'); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
    }
  }
  async function snapshot(bound) {
    const documents = Object.create(null);
    const hash = createHash('sha256');
    for (const [layer, filename] of bound.layers) {
      await noLinks(filename);
      let bytes;
      let handle;
      try {
        handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 1024 * 1024) fail(422, '配置必须是小于 1 MiB 的普通文件');
        bytes = await handle.readFile();
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      } finally { await handle?.close(); }
      hash.update(JSON.stringify([layer, filename, bytes !== undefined]));
      if (bytes === undefined) {
        if (bound.adapter.requiredLayers?.includes(layer)) fail(422, '显式指定的配置文件不存在');
        documents[layer] = undefined;
        continue;
      }
      hash.update(bytes);
      try {
        const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        if (!plain(parsed)) throw new TypeError();
        documents[layer] = parsed;
      } catch { fail(422, '配置不是有效的严格 JSON 对象'); }
    }
    return { documents, revision: hash.digest('hex') };
  }
  function metadata(adapter) {
    if (!Array.isArray(adapter.fields) || !Array.isArray(adapter.roleIds) || !adapter.roleIds.every(safeKey)) fail(422, '适配器元数据无效');
    return adapter.fields.map(field => {
      if (!plain(field) || !safeKey(field.key) || (field.options !== undefined && (!Array.isArray(field.options) || !field.options.every(text)))) fail(422, '适配器字段无效');
      return { key: field.key, ...(text(field.label) ? { label: field.label } : {}), ...(field.options ? { options: field.options } : {}), ...(field.nullable === true ? { nullable: true } : {}) };
    });
  }
  function view(platform, scope, bound, state) {
    const fields = metadata(bound.adapter);
    let preview;
    try { preview = bound.adapter.preview({ documents: state.documents, scope }); }
    catch { fail(422, '适配器无法解析配置字段'); }
    if (!plain(preview) || !Array.isArray(preview.roles) || !Array.isArray(preview.warnings)) fail(422, '适配器预览无效');
    const roles = preview.roles.filter(role => bound.adapter.roleIds.includes(role.id)).map(role => {
      const result = { id: role.id, fields: Object.create(null) };
      for (const field of fields) {
        const cell = role.fields?.[field.key];
        if (!cell) continue;
        const valid = value => value === null || text(value);
        const local = { present: cell.local?.present === true };
        if (local.present && valid(cell.local.value)) local.value = cell.local.value;
        const effective = {};
        if (valid(cell.effective?.value)) effective.value = cell.effective.value;
        if (text(cell.effective?.source)) effective.source = cell.effective.source;
        result.fields[field.key] = { local, effective, ...(text(cell.note) ? { note: cell.note } : {}) };
      }
      return result;
    });
    return { platform, scope, path: bound.target, revision: state.revision, fields, roles, warnings: preview.warnings.filter(text) };
  }
  function changesFor(adapter, payload) {
    if (!plain(payload) || Object.keys(payload).length !== 1 || !Array.isArray(payload.changes) || payload.changes.length < 1 || payload.changes.length > 100) fail(422, 'changes 必须包含 1 至 100 个字段变更');
    const fields = metadata(adapter);
    const seen = new Set();
    return payload.changes.map(change => {
      if (!plain(change) || !Object.keys(change).every(key => ['role', 'field', 'op', 'value'].includes(key)) || !Object.hasOwn(change, 'role') || !Object.hasOwn(change, 'field') || !Object.hasOwn(change, 'op')) fail(422, '变更条目形状无效');
      const field = fields.find(item => item.key === change.field);
      if (!safeKey(change.role) || !adapter.roleIds.includes(change.role) || !field || !['set', 'delete'].includes(change.op)) fail(422, '角色、字段或操作无效');
      const key = `${change.role}/${change.field}`;
      if (seen.has(key)) fail(422, '同一字段不能重复变更');
      seen.add(key);
      if (change.op === 'delete') {
        if (Object.hasOwn(change, 'value')) fail(422, 'delete 不接受 value');
      } else if (!Object.hasOwn(change, 'value') || (change.value === null ? !field.nullable : !text(change.value) || !change.value.trim() || (field.options && !field.options.includes(change.value)))) fail(422, '字段值、长度或档位无效');
      return { role: change.role, field: change.field, op: change.op, ...(change.op === 'set' ? { value: change.value } : {}) };
    });
  }
  async function guarded(action) {
    try { return await action(); } catch (error) {
      if (error instanceof SettingsError) throw error;
      if (error instanceof TypeError) fail(422, '适配器拒绝了配置字段');
      fail(500, '配置读写失败，原始错误未向浏览器披露');
    }
  }
  return {
    get(platform, scope) { return guarded(async () => { const bound = binding(platform, scope); return view(platform, scope, bound, await snapshot(bound)); }); },
    patch(platform, scope, revision, payload) {
      return guarded(async () => {
        const bound = binding(platform, scope);
        const changes = changesFor(bound.adapter, payload);
        if (typeof revision !== 'string' || !/^(?:[a-f0-9]{64}|"[a-f0-9]{64}")$/.test(revision)) fail(400, '需要有效的 If-Match revision');
        const expected = revision.replace(/^"|"$/g, '');
        const lockKey = process.platform === 'win32' ? bound.target.toLowerCase() : bound.target;
        return serial(lockKey, async () => {
          const state = await snapshot(bound);
          if (state.revision !== expected) fail(409, '配置已更改，请重新载入后再保存');
          const document = bound.adapter.apply({ document: state.documents[scope] ?? {}, changes, scope });
          if (!plain(document)) fail(422, '适配器返回了无效配置');
          view(platform, scope, bound, { documents: { ...state.documents, [scope]: document }, revision: state.revision });
          const content = JSON.stringify(document, null, 2) + '\n';
          if (Buffer.byteLength(content) > 1024 * 1024) fail(422, '配置超过大小限制');
          await noLinks(bound.target);
          await fs.mkdir(path.dirname(bound.target), { recursive: true });
          await noLinks(bound.target);
          const temporary = path.join(path.dirname(bound.target), `.cohub-settings-${randomBytes(16).toString('hex')}.tmp`);
          let handle, owned = false;
          try {
            handle = await fs.open(temporary, 'wx', 0o600);
            owned = true;
            await handle.writeFile(content, 'utf8');
            await handle.sync();
            await handle.close(); handle = undefined;
            if ((await snapshot(bound)).revision !== expected) fail(409, '配置已更改，请重新载入后再保存');
            await noLinks(bound.target);
            await fs.rename(temporary, bound.target);
          } finally {
            await handle?.close();
            if (owned) { try { await fs.unlink(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
          }
          return view(platform, scope, bound, await snapshot(bound));
        });
      });
    }
  };
}
