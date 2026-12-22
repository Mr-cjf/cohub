/* 拼入 ModuleLoader factory；组件只读 controller，禁止 React hooks。 */
function createCompactBridge(ctx, resolveInput) {
  // 自有 RPC 的传输集中在这里；不回退到聊天文本或宿主未公开的 RPC。
  async function call(method, args) {
    var remote = ctx.remote;
    // Typert Gateway 的唯一 wire 形状是 "namespace/method"：namespace 即宿主侧
    // CompactConfirmRemoteService 的服务键 cohub.compactConfirm，method 为 read / act。
    // 不再用点号路径，也不探测 ctx.remote.<service>.<method> 这类伪嵌套。
    if (!remote || typeof remote.call !== "function") {
      throw new Error("当前宿主尚未连接 CoHub 确认接口，请更新插件后重试。");
    }
    var result = await remote.call("cohub.compactConfirm/" + method, args);
    if (result && result.ok === false) throw new Error(result.error && result.error.message || "请求失败");
    if (!result || result.ok !== true) return result;
    var value = result.value;
    // Gateway 只包一层 RemoteResult（{ok:true,value}）：业务值里再出现 ok 字段说明宿主重复
    // 包封，取内层会把 sessionId / provider 全读成 undefined，必须显式失败而不是静默降级。
    if (!value || typeof value !== "object" || Object.prototype.hasOwnProperty.call(value, "ok")) {
      throw new Error("确认接口返回了非预期信封（可能重复包封），请更新插件后重试。");
    }
    return value;
  }
  return {
    read: function (sessionId) { return call("read", { sessionId: sessionId }); },
    act: function (sessionId, nonce, action) { return call("act", { sessionId: sessionId, nonce: nonce, action: action }); },
    copy: function (text) { return navigator.clipboard.writeText(text); },
    fillCurrentDraft: function (sessionId, text) {
      var face = typeof resolveInput === "function" ? resolveInput(sessionId) : null;
      var input = face && face.input, actions = face && face.actions;
      if (!ctx.sessions.binding(sessionId) || !input || !actions || typeof actions.captureInsertion !== "function" || typeof actions.insertText !== "function") throw new Error("宿主未提供安全填入当前会话草稿的能力，请复制请求后手动发送。");
      // requestDraftInitialization(binding,{prompt,whenDraftExists:'keep'}) 是内部 resolver，
      // 并非 client service。公开 InputActions 的 revision guard 保留原稿且从不 submit。
      if (input.draft || input.attachmentIds && input.attachmentIds.length) throw new Error("当前会话已有草稿，请先处理原草稿后再试；压缩请求仍保留在此处。");
      var span = actions.captureInsertion();
      if (input.phase !== "plain" || span.draftRev !== input.draftRev || !actions.insertText(text, span)) throw new Error("当前草稿暂时无法填入，请稍后重试；压缩请求仍保留在此处。");
      if (typeof actions.persistDraft === "function") actions.persistDraft();
      return { status: "drafted" };
    },
    createDraft: async function (sourceId, text) {
      // 标准 session slot 仅有当前会话的 InputActions；没有公开的跨会话初始化入口。
      // 在具备安全填稿能力前不创建空会话，不借用源会话 actions 写入目标。
      throw new Error("宿主未提供安全填入草稿能力。请复制交接稿，手动新建会话并粘贴。");
    }
  };
}

function createCompactController(bridge, sessionId, storage) {
  var listeners = new Set();
  var state = { sessionId: sessionId, data: null, open: false, active: true, pending: false, error: "", draft: "", manual: false, copied: false, request: null, requestStatus: "" };
  var disposed = false, reading = false, reread = false, revision = 0, activity = 0;
  var seen = new Set();
  function key(epoch) { return "cohub.compactConfirm:" + sessionId + ":" + String(epoch); }
  function remembered(epoch) { try { return seen.has(key(epoch)) || storage && storage.getItem(key(epoch)) === "1"; } catch (_) { return seen.has(key(epoch)); } }
  function remember(epoch) { seen.add(key(epoch)); try { if (storage) storage.setItem(key(epoch), "1"); } catch (_) {} }
  function publish(patch) { if (disposed) return; state = Object.assign({}, state, patch); listeners.forEach(function (fn) { fn(); }); }
  function valid(data) { return data && data.sessionId === sessionId && data.epoch != null && typeof data.nonce === "string"; }
  async function refresh() {
    if (disposed || state.pending) return;
    if (reading) { reread = true; return; }
    reading = true;
    var ticket = ++revision;
    try {
      var data = await bridge.read(sessionId);
      if (disposed || ticket !== revision) return;
      if (!valid(data)) throw new Error("确认信息不完整，请重试。");
      var changed = !state.data || state.data.epoch !== data.epoch || state.data.nonce !== data.nonce;
      var requestChanged = state.request && (changed || data.idle !== true || !data.provider || !data.provider.available || data.provider.mode !== "model-request" || data.provider.id !== state.request.providerId || data.provider.fingerprint !== state.request.fingerprint);
      publish({ data: data, open: changed ? false : state.open, draft: changed ? "" : state.draft, manual: changed ? false : state.manual, request: requestChanged ? null : state.request, requestStatus: requestChanged ? "" : state.requestStatus, error: requestChanged ? "会话或压缩配置已变化，旧请求已失效，请重新准备。" : state.error });
      if (data.offer && data.autoPrompt !== false && state.active && !remembered(data.epoch) && !state.pending) {
        // claim 由服务端持久化，同 epoch 的其他窗口不会重复自动提示。
        publish({ pending: true });
        var claim = await bridge.act(sessionId, data.nonce, "claim");
        if (!disposed && state.data === data && claim.kind === "ok") {
          remember(data.epoch);
          publish({ open: state.active, error: "" });
        }
        publish({ pending: false });
      }
    } catch (error) { publish({ error: error.message || String(error) }); }
    finally { reading = false; if (state.pending) publish({ pending: false }); if (reread) { reread = false; void refresh(); } }
  }
  async function act(action) {
    var data = state.data, activityAtStart = activity;
    if (action === "dismiss") publish({ request: null, requestStatus: "" });
    if (action === "dismiss" && (!data || state.pending)) { publish({ open: false }); return; }
    if (!data || state.pending || !state.active) return;
    if (action !== "dismiss" && data.idle !== true) { publish({ error: "会话仍在运行，请等待本轮结束后再试。" }); return; }
    if (action === "compact" && data.provider && (data.provider.available !== true || (data.provider.mode !== "direct" && data.provider.mode !== "model-request"))) { publish({ error: data.provider.reason || "当前没有可用的压缩方式。" }); return; }
    if (action === "compact" && state.request) return;
    publish({ pending: true, error: "" });
    try {
      var result = await bridge.act(sessionId, data.nonce, action);
      if (disposed || state.data !== data) return;
      if (result.kind !== "ok") {
        if (result.kind === "stale") { publish({ data: null, open: false, draft: "", manual: false }); }
        else publish({ error: result.message || result.text || (result.kind === "busy" ? "会话仍在运行，请稍后重试。" : "操作失败，请重试。") });
        return;
      }
      if (action === "compact" && (result.operation === "request-model-compression" || data.provider && data.provider.mode === "model-request")) {
        if (!state.active || activity !== activityAtStart) return;
        if (result.operation !== "request-model-compression" || result.requiresGeneration !== true || result.status !== "pending" || !data.provider || result.providerId !== data.provider.id || !data.provider.fingerprint || result.nonce !== data.nonce || result.epoch !== data.epoch || typeof result.prompt !== "string" || !result.prompt.trim()) throw new Error("压缩请求信息不完整，请重新读取状态。");
        publish({ request: { sessionId: sessionId, providerId: result.providerId, fingerprint: data.provider.fingerprint, nonce: result.nonce, epoch: result.epoch, prompt: result.prompt }, requestStatus: "pending", open: true });
      } else if (action === "handoff") {
        var text = typeof result.text === "string" ? result.text.trim() : "";
        publish({ draft: text, manual: !text, copied: false, error: !text ? "尚无已完成的交接稿。模型生成会消耗 tokens；当前接口无法关联源会话与成功轮次，请先在源会话明确请求生成，或在下方填写并复制手动交接稿。" : "" });
      } else { remember(data.epoch); publish({ open: false }); }
    } catch (error) { publish({ error: error.message || String(error) }); }
    finally { publish({ pending: false }); if (!state.data) void refresh(); }
  }
  return {
    store: { getSnapshot: function () { return state; }, subscribe: function (fn) { listeners.add(fn); return function () { listeners.delete(fn); }; } },
    refresh: refresh,
    active: function (active) { if (!active) activity++; publish({ active: active, open: active && state.open, request: active ? state.request : null, requestStatus: active ? state.requestStatus : "" }); if (active) void refresh(); },
    cancelRequest: function () { if (!state.pending) publish({ request: null, requestStatus: "", error: "" }); },
    confirmRequest: async function () {
      var request = state.request;
      if (!request || state.pending || !state.active || state.requestStatus !== "pending") return;
      publish({ pending: true, error: "" });
      try {
        var current = await bridge.read(sessionId);
        if (disposed || !state.active || state.request !== request) return;
        if (!valid(current) || request.sessionId !== sessionId || current.nonce !== request.nonce || current.epoch !== request.epoch || current.idle !== true || !current.provider || current.provider.available !== true || current.provider.mode !== "model-request" || current.provider.id !== request.providerId || current.provider.fingerprint !== request.fingerprint) {
          publish({ data: valid(current) ? current : null, request: null, requestStatus: "", error: "会话或压缩配置已变化，旧请求已失效，请重新准备。" });
          return;
        }
        if (typeof bridge.fillCurrentDraft !== "function") throw new Error("宿主未提供安全草稿能力，请复制请求后手动发送。");
        await bridge.fillCurrentDraft(sessionId, request.prompt);
        if (!disposed && state.active && state.request === request) publish({ requestStatus: "drafted" });
      } catch (error) { publish({ error: error.message || String(error) }); }
      finally { publish({ pending: false }); if (!state.data) void refresh(); }
    },
    open: async function () { if (state.pending) return; await refresh(); publish({ open: state.active }); },
    act: act,
    draft: function (text) { publish({ draft: text, copied: false }); },
    copy: async function () { try { await bridge.copy(state.draft); publish({ copied: true, error: "" }); } catch (_) { publish({ error: "复制失败，请在交接稿中全选复制。" }); } },
    create: async function () {
      if (state.pending || !state.draft.trim() || !state.active || !state.data || state.data.idle !== true) return;
      var text = state.draft;
      publish({ pending: true, error: "" });
      try {
        var current = await bridge.read(sessionId);
        if (!valid(current) || current.epoch !== state.data.epoch || current.nonce !== state.data.nonce) throw new Error("交接建议已变化，请重新读取后再试。");
        if (current.idle !== true) throw new Error("源会话仍在运行，请等待本轮结束后再创建。");
        if (!state.active || disposed) return;
        await bridge.createDraft(sessionId, text); publish({ open: false });
      }
      catch (error) { publish({ error: error.message || String(error) }); }
      finally { publish({ pending: false }); }
    },
    dispose: function () { disposed = true; revision++; listeners.clear(); }
  };
}

var COMPACT_CSS = '.cohub-compact-modal{width:calc(100vw - 32px)!important;max-width:480px!important;flex-shrink:0;max-height:calc(100dvh - 32px);overflow-y:auto!important}.cohub-compact-modal button{min-height:44px}.cohub-compact-modal *{box-sizing:border-box}.cohub-compact-content{padding:0!important}.cohub-compact-content>div{padding-left:24px;padding-right:24px}.cohub-compact-body{display:grid;gap:16px;font:inherit;color:var(--dsw-text-primary,inherit)}.cohub-compact-body p{margin:0;line-height:1.6}.cohub-compact-meter{padding:16px;border-radius:12px;background:var(--dsw-bg-tertiary,rgba(128,128,128,.08));border:1px solid var(--dsw-border-primary,rgba(128,128,128,.2))}.cohub-compact-number{font-size:28px;font-weight:650;font-variant-numeric:tabular-nums;letter-spacing:-.6px}.cohub-compact-sub{font-size:12px;opacity:.7}.cohub-compact-options{display:grid;gap:8px}.cohub-compact-options button{width:100%;text-align:left;padding:12px 16px;border:1px solid var(--dsw-border-primary,rgba(128,128,128,.25));border-radius:10px;background:transparent;color:inherit;font:inherit;cursor:pointer}.cohub-compact-options button.cohub-compact-primary{background:var(--dsw-color-brand,#4f6deb);color:white;border-color:transparent}.cohub-compact-options button:disabled{opacity:.45;cursor:default}.cohub-compact-options button:focus-visible{outline:2px solid var(--dsw-color-brand,#4f6deb);outline-offset:2px}.cohub-compact-error{font-size:13px;color:var(--dsw-text-danger,#b65343)}.cohub-compact-draft{box-sizing:border-box;width:100%;min-height:160px;resize:vertical;padding:12px;border-radius:8px;border:1px solid var(--dsw-border-primary,#999);background:transparent;color:inherit;font:inherit}.cohub-compact-entry{min-width:44px;min-height:44px;background:transparent;color:inherit;border:0;cursor:pointer}@media(max-width:520px){.cohub-compact-content>div{padding-left:16px;padding-right:16px}}';

function renderCompactConfirmation(React, Modal, state, controller) {
  var h = React.createElement;
  var data = state.data;
  var disabled = state.pending || !data || data.idle !== true;
  function button(label, onClick, off, extra) { return h("button", Object.assign({ type: "button", onClick: onClick, disabled: off }, extra || {}), label); }
  var pressure = data && typeof data.pressureTokens === "number" && Number.isFinite(data.pressureTokens) ? data.pressureTokens : null;
  var threshold = data && typeof data.thresholdTokens === "number" && Number.isFinite(data.thresholdTokens) && data.thresholdTokens > 0 ? data.thresholdTokens : null;
  var provider = data && data.provider;
  var unavailable = provider && (provider.available !== true || (provider.mode !== "direct" && provider.mode !== "model-request"));
  var modelRequest = provider && provider.mode === "model-request";
  var request = state.request;
  return h(React.Fragment, null,
    h("style", null, COMPACT_CSS),
    button("上下文整理", controller.open, false, { className: "cohub-compact-entry", "aria-label": "打开上下文整理" }),
    h(Modal, { open: state.open && state.active, title: "为接下来的工作留些空间", closeLabel: "暂不处理", onClose: function () { void controller.act("dismiss"); }, className: "cohub-compact-modal", contentClassName: "cohub-compact-content" },
      h("div", { className: "cohub-compact-body", "aria-busy": state.pending },
        h("p", null, "上下文压力包含缓存命中的 tokens。你可以整理当前会话，也可以先准备交接稿。"),
        pressure === null ? null : h("div", { className: "cohub-compact-meter" }, h("div", { className: "cohub-compact-sub" }, "最近一次请求 · 上下文压力"), h("div", { className: "cohub-compact-number" }, pressure.toLocaleString() + " tokens"), threshold === null ? null : h("div", { className: "cohub-compact-sub" }, "配置阈值 " + threshold.toLocaleString() + " tokens")),
        data && data.idle !== true ? h("p", { role: "status", className: "cohub-compact-sub" }, "会话正在运行，结束后即可处理。") : null,
        state.error ? h("p", { role: "alert", className: "cohub-compact-error" }, state.error) : null,
        provider ? h("p", { className: "cohub-compact-sub", role: unavailable ? "status" : undefined }, provider.label + (unavailable ? "：" + (provider.reason || "当前不可用") : "")) : null,
        request ? h("div", { className: "cohub-compact-options" },
          h("p", null, "压缩请求预览"),
          h("p", { className: "cohub-compact-meter", style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, request.prompt),
          h("p", { role: "status" }, state.requestStatus === "drafted" ? "请求已填入当前会话草稿，请自行发送；压缩结果待确认。" : "会增加一次模型调用，是否发送"),
          h("p", { className: "cohub-compact-sub" }, "当前入口仅填入草稿，由你点击发送后才会调用模型。模型文字回复不能作为压缩成功的依据。"),
          button("填入当前会话草稿", controller.confirmRequest, disabled || state.requestStatus !== "pending", { className: "cohub-compact-primary" }),
          button(state.requestStatus === "drafted" ? "返回" : "取消请求", controller.cancelRequest, state.pending)) : state.draft || state.manual ? h("div", { className: "cohub-compact-options" },
          h("label", null, "交接稿预览", h("textarea", { className: "cohub-compact-draft", value: state.draft, readOnly: !state.manual, onChange: function (event) { controller.draft(event.target.value); }, placeholder: "填写目标、已完成工作、关键文件与下一步；请自行核对事实。" })),
          button(state.copied ? "已复制交接稿" : "复制交接稿", controller.copy, !state.draft.trim() || state.pending),
          button("确认创建新会话并带入草稿", controller.create, disabled || !state.draft.trim(), { className: "cohub-compact-primary" }),
          h("p", { className: "cohub-compact-sub" }, "仅填入草稿，发送由你决定。源会话会保留。")) : h("div", { className: "cohub-compact-options" },
          button(state.pending ? "处理中…" : modelRequest ? "请求 Billion Context 压缩" : "压缩并继续", function () { void controller.act("compact"); }, disabled || unavailable, { className: "cohub-compact-primary" }),
          button("生成交接后新会话", function () { void controller.act("handoff"); }, disabled)),
        h("div", { className: "cohub-compact-options" }, button("暂不处理", function () { void controller.act("dismiss"); }, state.pending, { "data-modal-autofocus": true })),
        state.error ? button("重新读取状态", controller.refresh, state.pending) : null,
        h("p", { className: "cohub-compact-sub" }, "此提示独立于宿主的自动压缩策略。"))));
}

function installCompactConfirmation(ctx, require) {
  // 只依赖 sessions：宿主 0.2.2-rc.5 的 client 不提供 uiSession 服务，
  // 用它做守卫会让整个入口静默不安装（实测 GUI 无按钮、无 console 报错）。
  if (!ctx.sessions) return function () {};
  var Modal = require("@deepseek-ai/dsh-client-ui-primitives").Modal;
  var inputs = new Map(), controllers = new Map(), cleanups = [];
  var bridge = createCompactBridge(ctx, function (id) { return inputs.get(id); });
  var storage; try { storage = window.localStorage; } catch (_) {}
  function isMain(id) {
    var info = ctx.sessions.retainInfo(id).getSnapshot();
    return !!(info && info.retainedBy && info.retainedBy.mainView > 0);
  }
  function get(id) {
    if (controllers.has(id)) return controllers.get(id);
    var c = createCompactController(bridge, id, storage);
    controllers.set(id, c);
    var binding = ctx.sessions.binding(id);
    c.active(isMain(id));
    cleanups.push(ctx.sessions.retainInfo(id).subscribe(function () { var active = isMain(id); if (c.store.getSnapshot().active !== active) c.active(active); if (!active) inputs.delete(id); }));
    if (binding) {
      var running = binding.session.getSnapshot().running;
      cleanups.push(binding.session.subscribe(function () { var next = binding.session.getSnapshot().running; if (next !== running) { running = next; void c.refresh(); } }));
      var pressure = binding.session.projections && binding.session.projections.faceOf("contextPressure");
      if (pressure) cleanups.push(pressure.subscribe(function () { void c.refresh(); }));
    }
    return c;
  }
  var disposeLifecycle = ctx.effect(function () {
    return function () {
      cleanups.forEach(function (off) { off(); });
      cleanups.length = 0;
      controllers.forEach(function (c) { c.dispose(); });
      controllers.clear();
      inputs.clear();
    };
  }, "cohub: compact confirmation lifecycle");
  // SDK: actions 为 list/session；注册使用对象形状。Modal 由宿主 primitive portal。
  var disposeSlot;
  try {
    disposeSlot = ctx.slots.inject("conversation.session.header.actions", function () {
      return ctx.slots.register({ name: "conversation.session.header.actions", id: "cohub-compact-confirm", order: 100, inject: function (sessionId) { var c = get(sessionId); return { hooks: { compactConfirm: c.store } }; } }, function CompactConfirmation(props) {
        // 仅调用渲染器生成的标准 selector hooks，不在 controller/事件回调调用 hook。
        var input = props.useInput(function (value) { return value; }), state = props.useCompactConfirm(function (value) { return value; });
        var c = get(props.sessionId);
        inputs.set(props.sessionId, { input: input, actions: props.inputActions });
        return renderCompactConfirmation(React, Modal, state, c);
      });
    });
  } catch (error) {
    if (typeof disposeLifecycle === "function") disposeLifecycle();
    throw error;
  }
  // 批6 H1：返回幂等释放函数。nativeTakeover.compactConfirm 由真变假或插件卸载时，
  // 注销 slot 贡献并释放全部会话级订阅 / controller，之后开关再开可重新安装。
  var disposed = false;
  return function () {
    if (disposed) return;
    disposed = true;
    if (typeof disposeSlot === "function") disposeSlot();
    if (typeof disposeLifecycle === "function") disposeLifecycle();
  };
}
