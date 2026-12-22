(() => {
  'use strict';
  let token = new URLSearchParams(location.hash.slice(1)).get('token') || '';
  if (location.hash) history.replaceState(null, '', location.pathname);
  const $ = (id) => document.getElementById(id);
  const state = { platform: 'codex', scope: 'user', data: null, drafts: new Map(), cells: [], busy: false, conflict: false, serial: 0, controller: null };
  let confirmAction = null;
  const roleNames = { '$defaults': '默认值', 'co-orchestrator': '编排', 'co-designer': '设计', 'co-fixer': '修复', 'co-planner': '规划', 'co-oracle': '审查', 'co-librarian': '研究', 'co-explorer': '探索', 'co-observer': '观察' };
  const fieldNames = { model: '模型', reasoning_effort: '推理强度', variant: '推理变体' };
  const node = (tag, className, text) => { const el = document.createElement(tag); if (className) el.className = className; if (text !== undefined) el.textContent = text; return el; };
  function message(text, kind = 'info') { $('status').textContent = text; $('status').dataset.kind = kind; }
  function url() { return `/api/config?platform=${state.platform}&scope=${state.scope}`; }
  function setBusy(busy) {
    state.busy = busy;
    document.querySelectorAll('input[name="platform"],input[name="scope"]').forEach((el) => { el.disabled = busy; });
    state.cells.forEach((cell) => { cell.mode.disabled = busy; cell.input.disabled = busy || cell.mode.value !== 'set'; });
    $('reload').disabled = busy || !token;
    $('conflict-reload').disabled = busy;
    $('roles').setAttribute('aria-busy', String(busy));
    updateSummary();
  }
  function updateSummary() {
    const count = state.drafts.size;
    const invalid = state.cells.some((cell) => cell.invalid);
    $('draft-count').textContent = count ? `${count} 项未保存更改${invalid ? ' · 请补全空值' : ''}` : '尚无更改';
    $('undo').disabled = !count || state.busy;
    $('save').disabled = !count || invalid || state.busy || state.conflict || !state.data;
    $('save').textContent = state.busy ? '处理中…' : '保存更改';
  }
  function protect(action, description) {
    if (!state.drafts.size) { action(); return; }
    confirmAction = action;
    $('dialog-description').textContent = description || '此操作会丢弃当前草稿。';
    $('confirm-dialog').showModal();
    $('dialog-cancel').focus();
  }
  $('dialog-cancel').addEventListener('click', () => { confirmAction = null; $('confirm-dialog').close(); });
  $('dialog-confirm').addEventListener('click', () => { const action = confirmAction; confirmAction = null; $('confirm-dialog').close(); if (action) action(); });
  $('confirm-dialog').addEventListener('cancel', () => { confirmAction = null; });
  function valueText(value) { return value === null ? '交给宿主继承（null）' : value === undefined || value === '' ? '未配置' : String(value); }
  function changeCell(cell) {
    const mode = cell.mode.value;
    cell.input.disabled = state.busy || mode !== 'set';
    cell.invalid = mode === 'set' && cell.input.value.trim() === '';
    cell.input.setAttribute('aria-invalid', String(cell.invalid));
    cell.error.hidden = !cell.invalid;
    const next = mode === 'delete' ? { role: cell.role, field: cell.field, op: 'delete' } : { role: cell.role, field: cell.field, op: 'set', value: mode === 'host' ? null : cell.input.value.trim() };
    const same = next.op === 'delete' ? !cell.local.present : cell.local.present && next.value === cell.local.value;
    if (same && !cell.invalid) state.drafts.delete(cell.key); else state.drafts.set(cell.key, next);
    cell.section.classList.toggle('dirty', state.cells.some((item) => item.section === cell.section && state.drafts.has(item.key)));
    updateSummary();
  }
  function render(data) {
    state.data = data;
    state.drafts.clear();
    state.cells = [];
    state.conflict = false;
    $('conflict').hidden = true;
    $('target-path').textContent = data.path;
    $('field-guide').textContent = state.platform === 'codex' ? '模型与 reasoning_effort · 默认值应用于没有单独设置的角色。移除覆盖与交给宿主继承分别保存。' : '模型与 variant · 项目角色对象可能整体遮蔽用户对象，请留意每项提示。';
    $('warnings').replaceChildren(...(data.warnings || []).map((text) => node('p', '', text)));
    $('warnings').hidden = !(data.warnings || []).length;
    const fragment = document.createDocumentFragment();
    data.roles.forEach((role, roleIndex) => {
      const section = node('article', `role${role.id === '$defaults' ? ' role-default' : ''}`);
      section.dataset.search = `${role.id} ${roleNames[role.id] || ''}`.toLowerCase();
      const head = node('div', 'role-head');
      const title = node('h3', '', role.id === '$defaults' ? '默认值' : role.id);
      head.append(title);
      if (roleNames[role.id] && role.id !== '$defaults') head.append(node('span', 'role-tag', roleNames[role.id]));
      if (role.id === '$defaults') head.append(node('span', 'role-tag', '基础配置'));
      section.append(head);
      data.fields.forEach((field, fieldIndex) => {
        const info = role.fields[field.key] || { local: { present: false }, effective: {} };
        const local = info.local || { present: false };
        const effective = info.effective || {};
        const row = node('div', 'field-row');
        const id = `field-${roleIndex}-${fieldIndex}`;
        const label = node('label', 'field-title', field.label || fieldNames[field.key] || field.key);
        label.htmlFor = id;
        const mode = node('select');
        mode.setAttribute('aria-label', `${role.id} ${field.label || field.key} 的覆盖方式`);
        [['delete', '移除本层覆盖'], ['set', '本层设置'], ...(field.nullable ? [['host', '交给宿主继承（null）']] : [])].forEach(([value, text]) => { const option = node('option', '', text); option.value = value; mode.append(option); });
        mode.value = local.present ? local.value === null && field.nullable ? 'host' : 'set' : 'delete';
        const valueWrap = node('div', 'field-value');
        const input = node('input'); input.type = 'text'; input.id = id; input.autocomplete = 'off'; input.spellcheck = false;
        input.value = typeof local.value === 'string' ? local.value : '';
        input.placeholder = field.key === 'model' ? '输入模型 ID，或选择建议' : '输入选项，或选择建议';
        input.disabled = mode.value !== 'set';
        valueWrap.append(input);
        if (field.options && field.options.length) { const list = node('datalist'); list.id = `${id}-options`; input.setAttribute('list', list.id); field.options.forEach((value) => { const option = node('option'); option.value = value; list.append(option); }); valueWrap.append(list); }
        const error = node('p', 'invalid-message', '空文本不能保存；请填写值，或选择移除本层覆盖。'); error.id = `${id}-error`; error.hidden = true; valueWrap.append(error);
        const merged = node('div', 'effective'); merged.id = `${id}-effective`;
        merged.append(node('small', '', '当前合并值'), node('strong', '', valueText(effective.value)), node('small', '', `来源：${effective.source || '宿主默认 / 未提供'}`));
        input.setAttribute('aria-describedby', `${error.id} ${merged.id}`);
        row.append(label, mode, valueWrap, merged);
        if (info.note) row.append(node('p', 'field-note', info.note));
        section.append(row);
        const cell = { key: JSON.stringify([role.id, field.key]), role: role.id, field: field.key, local, mode, input, error, section, invalid: false };
        state.cells.push(cell);
        mode.addEventListener('change', () => { changeCell(cell); if (mode.value === 'set') input.focus(); });
        input.addEventListener('input', () => changeCell(cell));
      });
      fragment.append(section);
    });
    if (!data.roles.length) fragment.append(node('p', 'empty', '当前配置没有可编辑角色。'));
    $('roles').replaceChildren(fragment);
    filterRoles();
    updateSummary();
  }
  function filterRoles() {
    const query = $('search').value.trim().toLowerCase();
    let visible = 0;
    document.querySelectorAll('.role').forEach((el) => { el.hidden = !el.dataset.search.includes(query); if (!el.hidden) visible++; });
    $('role-count').textContent = state.data ? `${visible} / ${state.data.roles.length}` : '—';
    $('empty-filter').hidden = !state.data || !state.data.roles.length || visible > 0;
  }
  async function responseData(response) {
    let data;
    try { data = await response.json(); } catch { throw new Error(response.status === 422 ? '422：配置 JSON 无法解析。请在终端修复目标文件后重新读取。' : '服务返回了无法解析的 JSON，请检查本地设置服务。'); }
    if (!response.ok) {
      if (response.status === 409) { const error = new Error('409：配置已发生变化。草稿已保留，请复制需要的值后显式重读最新配置。'); error.conflict = true; throw error; }
      if (response.status === 422) throw new Error('422：配置 JSON 或更改内容无效。请检查目标文件与字段值；草稿已保留。');
      if (response.status === 401 || response.status === 403) throw new Error('授权已失效。请从终端启动链接重新打开设置页。');
      throw new Error(`本地服务请求失败（${response.status}）。请检查终端后重试；草稿已保留。`);
    }
    return data;
  }
  function validate(data, platform, scope) {
    if (!data || data.platform !== platform || data.scope !== scope || typeof data.path !== 'string' || typeof data.revision !== 'string' || !Array.isArray(data.fields) || !Array.isArray(data.roles)) throw new Error('服务返回的配置结构或平台范围不匹配，未更新页面。');
    return data;
  }
  async function load(successText) {
    if (!token) { message('此页面没有启动凭据。请从终端的启动链接重新打开；刷新页面后也需要重新打开链接。', 'error'); $('roles').replaceChildren(node('p', 'empty', '等待终端启动链接授权')); setBusy(false); return; }
    const serial = ++state.serial;
    if (state.controller) state.controller.abort();
    state.controller = new AbortController();
    const { platform, scope } = state;
    setBusy(true);
    message('正在读取配置…');
    try {
      const response = await fetch(url(), { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: state.controller.signal });
      const data = validate(await responseData(response), platform, scope);
      if (serial !== state.serial) return;
      render(data);
      message(successText || '已读取配置。当前合并值来自已保存配置，保存后会重新读取。', successText ? 'success' : 'info');
    } catch (error) {
      if (serial !== state.serial || error.name === 'AbortError') return;
      message(error instanceof TypeError ? '无法连接本地设置服务。请确认终端服务仍在运行，再点击重新读取。' : error.message, 'error');
      if (!state.data) $('roles').replaceChildren(node('p', 'empty', '配置读取失败，请重新读取。'));
    } finally { if (serial === state.serial) setBusy(false); }
  }
  async function save(event) {
    event.preventDefault();
    if (state.busy || !state.data || !state.drafts.size || state.conflict || state.cells.some((cell) => cell.invalid)) return;
    setBusy(true);
    message('正在保存更改…');
    try {
      const response = await fetch(url(), { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'If-Match': state.data.revision }, body: JSON.stringify({ changes: [...state.drafts.values()] }), credentials: 'omit', cache: 'no-store', redirect: 'error' });
      await responseData(response);
      message('已写入配置，正在重新读取…');
      await load('已保存并重新读取配置。请在新会话或重启宿主后确认生效。');
    } catch (error) {
      if (error.conflict) { state.conflict = true; $('conflict').hidden = false; }
      message(error instanceof TypeError ? '保存结果尚未确认，请先重新读取核对。草稿已保留。' : error.message, 'error');
    } finally { setBusy(false); }
  }
  document.querySelectorAll('input[name="platform"],input[name="scope"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      const name = radio.name, value = radio.value;
      document.querySelector(`input[name="${name}"][value="${state[name]}"]`).checked = true;
      protect(() => {
        state[name] = value;
        radio.checked = true;
        state.data = null; state.drafts.clear(); state.cells = []; state.conflict = false;
        $('conflict').hidden = true; $('warnings').hidden = true; $('target-path').textContent = '正在读取目标路径…';
        $('roles').replaceChildren(node('p', 'empty', '正在读取角色…'));
        load();
      }, '切换平台或范围会丢弃当前草稿，并读取新的配置文件。');
    });
  });
  $('settings-form').addEventListener('submit', save);
  $('reload').addEventListener('click', () => protect(() => load(), '重新读取会丢弃当前草稿，载入文件中的最新配置。'));
  $('conflict-reload').addEventListener('click', () => protect(() => load(), '重读最新配置会丢弃当前草稿。请先复制需要保留的值。'));
  $('undo').addEventListener('click', () => { if (!state.busy && state.data) { render(state.data); message('已撤销未保存的更改。'); } });
  $('search').addEventListener('input', filterRoles);
  $('clear-search').addEventListener('click', () => { $('search').value = ''; filterRoles(); $('search').focus(); });
  document.addEventListener('keydown', (event) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); $('search').focus(); } if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); $('settings-form').requestSubmit(); } });
  window.addEventListener('beforeunload', (event) => { if (state.drafts.size) { event.preventDefault(); event.returnValue = ''; } });
  load();
})();
