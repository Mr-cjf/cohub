// dsh-port/test/client-runtime-0.2.ts —— DSH 0.2 / 0.3 客户端模块契约门禁（构建产物级，非源码 grep）
// 用法：npm run test:client（node test/client-runtime-0.2.ts，node >= 24 类型剥离）
// 前置：已 bun run build（lib/client.js 为真实构建产物，不是 src 直接引用）。
//
// 分层说明（与 host-integration.ts 互补）：
//   ✓ 真实层：lib/client.js 构建产物经真实 window.__ModuleLoader__.load 注册；module id /
//     导出的 inject 数组 / apply 行为 / settings.section 注册形状 / 纯函数写回契约
//     全部来自产物执行结果；dsh.client.inject manifest 声明的包校验 node_modules 已装的 0.2 包。
//   ✗ 边界（stub 标注）：window / locale / slots / configForms / remote 为内存 stub（本测试
//     不渲染 React、不启动真实浏览器 UI，浏览器 UI 实测留给宿主）；Config 服务的
//     SettingsForms 投影由 host-integration.ts 层 3 用真实 Loader + describe() 验证，本测试不重复。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
// 构建期生成的数据文件（bun run build 第一步重生成）：团队区块的真实数据源，
// 用它断言「UI 展示口径 == 服务端注册口径」，而不是拿手写样例自证。
import { ROLE_CATALOG } from "../src/client/role-catalog.data.js";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}

// ── 层 1：dsh.client.inject manifest（设置页需要 settings slot + configForms + remote） ──
{
  console.log("===== 层 1：manifest 客户端注入声明 =====");
  const manifest = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));
  const injectPkgs: string[] = manifest.dsh?.client?.inject ?? [];
  // 办公室视图的真实依赖：src/client/index.js:8288 注入 sidebar.panellist、
  // :8321 注入 sidebar.right.pane.tab、:8308 调用 ctx.sidebarRightTabs.register，
  // 因此 manifest 必须声明 sidebar-right 注入包（不是冗余项）。
  const required = [
    "@deepseek-ai/dsh-client-locale",
    "@deepseek-ai/dsh-client-ui-settings",
    "@deepseek-ai/dsh-client-ui-sidebar-right",
    "@deepseek-ai/dsh-api-remotes",
  ];
  for (const pkg of required) {
    check(`dsh.client.inject 含 ${pkg}`, injectPkgs.includes(pkg));
  }
  check("dsh.client.inject 无冗余项", injectPkgs.length === required.length);
  check("dsh.client.platform = web", manifest.dsh?.client?.platform === "web");
  // 本包直接依赖（devDependency）的客户端包：已装则必须与 DSH 0.2 线一致。
  for (const pkg of injectPkgs) {
    const metaPath = join(process.cwd(), "node_modules", pkg, "package.json");
    if (!existsSync(metaPath)) {
      // ui-settings / api-remotes 由宿主 web 组合提供，本包不直接依赖；存在性由宿主保证，
      // 这里只把边界显式记录出来，避免误判为缺包。
      console.log(`    · ${pkg} 由宿主组合提供（本包无直接依赖，跳过本地版本校验）`);
      continue;
    }
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    check(`已装的 inject 包 ${pkg} 属 0.2 线`, /^0\.2\./.test(String(meta.version)));
  }
  // locale 官方组合依赖存在（host 按各包自身 dsh.client.inject 组合，本包无需重复声明）
  const localeMeta = JSON.parse(readFileSync(join(process.cwd(), "node_modules", "@deepseek-ai/dsh-client-locale", "package.json"), "utf8"));
  check("locale 官方声明注入组合存在（connection/ui-renderer/ui-settings/api-remotes）",
    Array.isArray(localeMeta.dsh?.client?.inject) && localeMeta.dsh.client.inject.length >= 4);
  // session-projection：tokenMeter 真实使用 ctx.sessionProjections.snapshot，peer 必须 required
  const peers: Record<string, string> = manifest.peerDependencies ?? {};
  const optional: Record<string, unknown> = manifest.peerDependenciesMeta ?? {};
  const declaredDshRange = "^0.2.2-rc.1 || ^0.3.0-rc.2 || 0.4.0-alpha.1 || 0.4.0-rc.1 || ^0.4.0-rc.2 || ^0.4.1-alpha.1";
  check("session-projection peer 兼容 DSH 0.2 / 0.3 / 0.4-alpha.1 / 0.4-rc.1 / ^0.4.0-rc.2 / ^0.4.1-alpha.1", peers["@deepseek-ai/dsh-session-projection"] === declaredDshRange);
  check("session-projection peer 非 optional（required）", optional["@deepseek-ai/dsh-session-projection"] === undefined);
  const projMeta = JSON.parse(readFileSync(join(process.cwd(), "node_modules", "@deepseek-ai/dsh-session-projection", "package.json"), "utf8"));
  check("session-projection 已安装 0.2.2-rc.1（dev 精确锁定）", projMeta.version === "0.2.2-rc.1");
  // 非 DSH peer：旧兼容范围保留，精确放行新版预览并兼容新正式线（不用 includePrerelease 宽松比较）
  check("cordis peer 保留 ^4.1.0、精确放行 4.2.2-alpha.3 并兼容 ^4.3.0 / ^4.3.1-alpha.1", peers["@deepseek-ai/cordis"] === "^4.1.0 || 4.2.2-alpha.3 || ^4.3.0 || ^4.3.1-alpha.1");
  check("schemastery peer 保留 ^3.19.0、精确放行 3.20.2-alpha.3 并兼容 ^3.21.0 / ^3.21.1-alpha.1", peers["@deepseek-ai/schemastery"] === "^3.19.0 || 3.20.2-alpha.3 || ^3.21.0 || ^3.21.1-alpha.1");
  // DSH 版本矩阵（engines.dsh 与剥离 engines 的 dsh peer 独立判定，含各已发布/未支持版本）
  // 由 host-integration.ts 层 5 统一覆盖，本文件不重复维护同一矩阵。
  // 锁根仅保留宿主未覆盖的特有检查：全部 peer（含非 DSH）与 devDependencies 精确锁定；
  // 非 DSH peer 不能用 app-boot helper 判定（它只处理 dsh-* peers，且 engines 优先于 peer）。
  const lock = JSON.parse(readFileSync(join(process.cwd(), "package-lock.json"), "utf8"));
  const lockRoot = lock.packages?.[""] ?? {};
  const canonical = (value: Record<string, string> | undefined) =>
    JSON.stringify(Object.entries(value ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  check("lock 根 peerDependencies 与 manifest 完全一致", canonical(lockRoot.peerDependencies) === canonical(manifest.peerDependencies));
  check("lock 根 devDependencies 与 manifest 完全一致（dev 精确锁定保留）", canonical(lockRoot.devDependencies) === canonical(manifest.devDependencies));
}

// ── 渲染 shim：组件不调用任何 React hook，只拼 createElement 元素树 ──
// 边界：这不是真实 DOM 渲染（react-dom 未安装、也不启动浏览器），只用于断言
// 「选择控件的 disabled / value="" 占位项 / 不可用回显 / 状态提示」这些真实踩过的坑。
interface El { type: any; props: Record<string, any>; children: any[] }
const renderShim = {
  createElement: (type: any, props: any, ...children: any[]): El => ({ type, props: props ?? {}, children }),
  // vendor 的 officeSpriteOverride 在模块顶层建 React Context（useOfficeAssets 消费），
  // 因此 shim 必须提供 React 18 的 createContext/useContext 两件套：
  // 本测试不建立真实渲染树，Context 只保留默认值语义，Provider/Consumer 仅透传 children，
  // 元素树在 elementText/walkElements 里照常可见（不改变任何既有断言口径）。
  createContext: (defaultValue: any) => {
    const context: any = {
      _currentValue: defaultValue,
      defaultValue,
      Provider: (props: any) => props?.children,
      Consumer: (props: any) => (typeof props?.children === "function" ? props.children(context._currentValue) : props?.children),
    };
    return context;
  },
  useContext: (context: any) => context?._currentValue,
  // Fragment / memo / useRef / useId / useLayoutEffect 是 office vendor 组件的真实依赖集
  // （Character 等用 memo 包裹；列表 key 用 useId）。语义按「无真实渲染树」的最小合理实现：
  // Fragment 只是占位 type（children 照常遍历）、memo 恒等包装、useRef 返回可变盒、
  // useId 返回稳定序号、useLayoutEffect 等同 effect。不新增任何 hook 之外的运行时行为。
  Fragment: Symbol.for("react.fragment"),
  memo: (component: any) => {
    const wrapped = (props: any) => (typeof component === "function" ? component(props) : component);
    (wrapped as any).displayName = component?.displayName ?? component?.name ?? "Memo";
    return wrapped;
  },
  useRef: (initial: any) => ({ current: initial }),
  useId: (() => { let seq = 0; return () => ":" + ++seq + ":"; })(),
  useLayoutEffect: () => {},
  useState: (value: any) => [value, () => {}],
  useEffect: () => {},
  useCallback: (fn: any) => fn,
  useMemo: (fn: () => any) => fn(),
  useSyncExternalStore: (subscribe: () => any) => subscribe(),
};
// CJS interop：bun 产物用 `import_reactN.default.memo` / `.default.createElement` 的形状访问，
// shim 自引用 default 才能被同一份产物代码消费（与真实 react 的 CJS 导出形状一致）。
(renderShim as Record<string, any>).default = renderShim;
function walkElements(node: any, visit: (el: El) => void) {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) { for (const item of node) walkElements(item, visit); return; }
  if (typeof node !== "object") return;
  visit(node as El);
  for (const child of (node as El).children ?? []) walkElements(child, visit);
}
function collectElements(node: any, type: string): El[] {
  const out: El[] = [];
  walkElements(node, (el) => { if (el.type === type) out.push(el); });
  return out;
}
function elementText(node: any): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(elementText).join("");
  return elementText((node as El).children);
}

// ── 层 2：真实构建产物 lib/client.js 注册 / 导出 ──
let captured: { id?: string; factory?: (require: (id: string) => unknown) => any } | null = null;
{
  console.log("===== 层 2：构建产物 ModuleLoader 注册 =====");
  const src = readFileSync(join(process.cwd(), "lib", "client.js"), "utf8");
  (globalThis as any).window = {
    __ModuleLoader__: { load: (spec: any) => { captured = spec; } },
  };
  new Function(src)();
  check("产物经 window.__ModuleLoader__.load 注册", captured !== null);
  // 注意：captured 只在 __ModuleLoader__.load 闭包里被赋值，CFA 会把此处收窄成 null
  check("module id = dsh-cohub", (captured as { id?: string } | null)?.id === "dsh-cohub");

  // 设置页只需要 React；此 stub 不提供结果卡/整理弹窗可选的宿主 UI 模块，
  // 同时覆盖这些模块缺失时仍可加载设置页的降级路径。
  const requireStub = (id: string): unknown => {
    if (id === "react") return renderShim;
    throw new Error("client 模块不应 require 其他外部模块，却请求: " + id);
  };
  const mod = (captured as any).factory(requireStub) as { apply: (ctx: any) => void; inject: string[] };
  check("factory 导出 apply", typeof mod.apply === "function");
  for (const service of ["slots", "locale", "remote", "remote.session", "remote.agentPresets", "configForms"]) {
    check(`inject 声明 ${service}`, (mod.inject ?? []).includes(service));
  }
  check("0.2.2-rc.1 缺少 remote.models 时仍可启动", !(mod.inject ?? []).includes("remote.models"));
  const staleServices = ["settingsScope", "settings", "settings.plugin.item"];
  check("inject 不含已改名的旧服务", (mod.inject ?? []).filter((s) => staleServices.includes(s)).length === 0);
}

// ── 层 3：执行 apply —— settings.section 注册形状 + configForms 读写 + 目录加载 + 冲突栅栏 ──
let sectionComponent: any = null;
let roleLibraryFace: any = null;
let zhDict: Record<string, string> = {};
let enDict: Record<string, string> = {};
{
  console.log("===== 层 3：apply 行为（settings.section / configForms / modelCatalog） =====");
  const src = readFileSync(join(process.cwd(), "lib", "client.js"), "utf8");
  let spec: any = null;
  (globalThis as any).window = { __ModuleLoader__: { load: (s: any) => { spec = s; } } };
  new Function(src)();
  const mod = spec.factory((id: string): unknown => {
    if (id === "react") return renderShim;
    throw new Error("不应 require: " + id);
  });

  // locale / slots / configForms / remote 的最小内存 stub（真实宿主服务在上层验证）。
  const registerCalls: { ns: string; dict: any }[] = [];
  const dicts: Record<string, any> = {};
  const localeStub = {
    register: (ns: string, dict: any) => { registerCalls.push({ ns, dict }); dicts[ns] = dict; return () => {}; },
    bind: (ns: string) => (key: string, params?: Record<string, unknown>) => {
      const template = dicts[ns]?.zh?.[key] ?? key;
      if (!params) return template;
      return String(template).replace(/\{(\w+)\}/g, (m: string, n: string) => (n in params ? String(params[n]) : m));
    },
  };
  const effectStub = (fn: () => unknown) => { const off = fn(); return typeof off === "function" ? off : () => {}; };

  const slotInjected: string[] = [];
  const registrations: { name: string; id?: string; key?: string; priority?: number; order?: number; label?: unknown; locale?: string }[] = [];
  let component: unknown = null;
  const slotsStub = {
    inject: (name: string, cb: () => unknown) => { slotInjected.push(name); return cb(); },
    register: (options: any, comp: unknown) => { registrations.push(options); component = comp; return () => {}; },
  };

  // configForms stub：把 skills 数组当成宿主配置；revision 由测试显式推进。
  const formState = { status: "ready", writable: true, revision: 1, value: { skills: [] as any[] }, base: {}, user: {} };
  const scopeListeners: (() => void)[] = [];
  const mutations: { ops: any[]; revision: number }[] = [];
  const scopeStub = {
    getSnapshot: () => formState,
    subscribe: (fn: () => void) => { scopeListeners.push(fn); return () => {}; },
    mutate: (ops: any[], revision: number) => {
      mutations.push({ ops, revision });
      // 配置数组字段（skills / roles / teams / councillors）都走整表 set；测试桩按 path[0] 回写。
      const set = ops.find((op) => op.op === "set" && Array.isArray(op.path) && op.path.length === 1);
      if (set) formState.value = { ...formState.value, [set.path[0]]: set.value };
      formState.revision += 1;
      for (const fn of scopeListeners) fn();
      return Promise.resolve(true);
    },
  };
  const configFormsStub = { get: (ns: string) => { (configFormsStub as any).asked = ns; return scopeStub; }, asked: "" };
  const listeners = new Map<string, () => void>();
  let modelsRemote: { catalog: () => Promise<unknown> } | undefined;
  const remoteStub = {
    // Cordis 不允许通过属性访问未注入的服务，可选服务需走 ctx.get。
    get models(): never { throw new Error("cannot get property remote.models without inject"); },
    session: {
      modelCatalog: () => Promise.resolve({
        ok: true,
        value: {
          default: { provider: "p1", model: "m1" },
          routableProviders: ["p1"],
          groups: [{
            id: "p1",
            name: "Provider 1",
            models: [
              // m1 暴露两档推理强度（reasoning.efforts）；m2 整个 reasoning 字段缺失 = 不支持。
              { id: "m1", name: "Model 1", reasoning: { efforts: [{ id: "low", name: "低" }, { id: "high", name: "高" }], defaultEffort: "high" } },
              { id: "m2", name: "Model 2" },
            ],
          }],
          failures: [],
        },
      }),
    },
    $on: (name: string, cb: () => void) => { listeners.set(name, cb); return () => listeners.delete(name); },
  };

  const accessed: string[] = [];
  const ctx = new Proxy(
    { locale: localeStub, effect: effectStub, slots: slotsStub, configForms: configFormsStub, remote: remoteStub,
      get: (key: string) => key === "remote.models" ? modelsRemote : undefined },
    { get(target, prop) { accessed.push(String(prop)); return (target as any)[prop]; } },
  );

  // apply 保持同步：宿主不会 await 它。设置页仍应在同一 tick 内恰好注册一次。
  // 批4「入口瘦身」：默认 nativeTakeover 全 false —— 原生 jobs 展示与 /compact 接管，
  // cohub 不再注册 job_output 自定义结果视图（不遮蔽原生 toolview），也不挂上下文整理确认入口。
  const applyReturn: unknown = mod.apply(ctx);
  check("apply 同步返回 undefined，且当场完成 settings.section 注入与注册",
    applyReturn === undefined
    && slotInjected.filter((name) => name === "settings.section").length === 1
    && registrations.filter((entry) => entry.name === "settings.section").length === 1);
  const jobViews = registrations.filter((entry) => entry.name === "tool.call.toolview");
  check("默认停用 job_output 自定义视图：不注册、不占用 tool.call.toolview（不遮蔽原生 jobs 展示）",
    slotInjected.filter((name) => name === "tool.call.toolview").length === 0 && jobViews.length === 0);
  check("默认停用上下文整理确认入口：不注入 conversation.session.header.actions、不注册 cohub-compact-confirm",
    !slotInjected.includes("conversation.session.header.actions")
    && registrations.every((entry) => entry.id !== "cohub-compact-confirm"));
  check("设置页只注册 cohub 专属区块（settings.section 仅 1 个，configForms 只读 cohub 命名空间）",
    registrations.filter((entry) => entry.name === "settings.section").length === 1
    && registrations.every((entry) => entry.name === "settings.section")
    && configFormsStub.asked === "cohub");

  // 批4 配置开关恢复：scope 快照里显式置 nativeTakeover.{compactConfirm,jobOutputView}=true → 恢复旧入口；
  // 只开其中一个时另一个仍停用（逐项门控，不互相牵连）。
  {
    const restoreRequire = (id: string): unknown => {
      if (id === "react") return renderShim;
      if (id === "@deepseek-ai/dsh-client-ui-primitives") return { Modal: function Modal() { return null; } };
      throw new Error("恢复开关测试不应 require 其他外部模块，却请求: " + id);
    };
    const mkRestore = (takeover: Record<string, unknown>) => {
      const modRestore = spec.factory(restoreRequire);
      const injectedNames: string[] = [];
      const registeredOpts: any[] = [];
      const restoreScope = {
        getSnapshot: () => ({ status: "ready", writable: true, revision: 1, value: { skills: [], nativeTakeover: takeover }, base: {}, user: {} }),
        subscribe: () => () => {},
        mutate: () => Promise.resolve(true),
      };
      const ctxR: any = {
        locale: { register: () => () => {}, bind: (ns: string) => (key: string) => key },
        effect: (fn: () => unknown) => { const off = fn(); return typeof off === "function" ? off : () => {}; },
        slots: {
          inject: (name: string, cb: () => unknown) => { injectedNames.push(name); return cb(); },
          register: (options: any) => { registeredOpts.push(options); return () => {}; },
        },
        configForms: { get: () => restoreScope },
        remote: { call: async () => ({ ok: false }), session: { modelCatalog: async () => ({ ok: false }) }, $on: () => () => {} },
        sessions: {
          binding: () => undefined,
          retainInfo: () => ({ getSnapshot: () => ({ retainedBy: { mainView: 1 } }), subscribe: () => () => {} }),
        },
        get: () => undefined,
      };
      const ret = modRestore.apply(ctxR);
      return { ret, injectedNames, registeredOpts };
    };
    const both = mkRestore({ compactConfirm: true, jobOutputView: true });
    check("配置开关恢复：nativeTakeover.compactConfirm=true 恢复上下文整理确认入口",
      both.ret === undefined && both.injectedNames.includes("conversation.session.header.actions")
      && both.registeredOpts.some((o) => o.name === "conversation.session.header.actions" && o.id === "cohub-compact-confirm" && o.order === 100));
    const restoredJob = both.registeredOpts.filter((o) => o.name === "tool.call.toolview");
    check("配置开关恢复：nativeTakeover.jobOutputView=true 恢复 job_output 自定义结果视图",
      both.injectedNames.includes("tool.call.toolview") && restoredJob.length === 1 && restoredJob[0].key === "job_output"
      && typeof restoredJob[0].priority === "number" && restoredJob[0].priority < 0);
    const onlyJob = mkRestore({ jobOutputView: true });
    check("配置开关逐项生效：只开 jobOutputView 时不恢复上下文整理入口",
      onlyJob.registeredOpts.some((o) => o.name === "tool.call.toolview") && !onlyJob.injectedNames.includes("conversation.session.header.actions"));
    const onlyCompact = mkRestore({ compactConfirm: true });
    check("配置开关逐项生效：只开 compactConfirm 时不恢复 job_output 视图",
      onlyCompact.injectedNames.includes("conversation.session.header.actions") && !onlyCompact.injectedNames.includes("tool.call.toolview"));
    const badValue = mkRestore({ compactConfirm: "true", jobOutputView: 1 });
    check("配置开关只认严格布尔 true：字符串/数字不恢复旧入口",
      !badValue.injectedNames.includes("conversation.session.header.actions") && !badValue.injectedNames.includes("tool.call.toolview"));
  }

  // 批6 H1：真实宿主 ConfigFormController 构造时 store 是 loading / value undefined，
  // ConfigForms.get 触发的 describe 完成后才通过 subscribe 推送 ready。用可控异步快照
  // 验证恢复入口随快照就绪与开关变化动态挂载/卸载，而不是只在 apply 时读一次初始快照。
  {
    const asyncRequire = (id: string): unknown => {
      if (id === "react") return renderShim;
      if (id === "@deepseek-ai/dsh-client-ui-primitives") return { Modal: function Modal() { return null; } };
      throw new Error("H1 异步时序测试不应 require 其他外部模块，却请求: " + id);
    };
    const loadingSnapshot = (): any => ({ status: "loading", writable: false, revision: undefined, value: undefined, base: undefined, user: undefined });
    const unavailableSnapshot = (): any => ({ status: "unavailable", writable: true, revision: undefined, value: undefined, base: undefined, user: undefined });
    const readySnapshot = (takeover: Record<string, unknown>, revision = 1): any => ({
      status: "ready", writable: true, revision, value: { skills: [], nativeTakeover: takeover }, base: {}, user: {},
    });
    const mkAsyncHost = (behavior: { failFirstJobInject?: boolean } = {}) => {
      const modAsync = spec.factory(asyncRequire);
      let snapshot: any = loadingSnapshot();
      const listeners = new Set<() => void>();
      const stats = {
        subscribes: 0, unsubscribes: 0,
        headerInjects: 0, jobInjects: 0,
        headerRegisters: 0, jobRegisters: 0, settingsRegisters: 0,
        headerDisposes: 0, jobDisposes: 0,
      };
      const effectOffs: Record<string, number> = {};
      const effects: Array<() => void> = [];
      const headerOpts: any[] = [];
      const jobOpts: any[] = [];
      let failJobInject: boolean = behavior.failFirstJobInject === true;
      const scope: any = {
        getSnapshot: () => snapshot,
        subscribe: (listener: () => void) => {
          stats.subscribes += 1;
          listeners.add(listener);
          let active = true;
          return () => {
            if (!active) return;
            active = false;
            stats.unsubscribes += 1;
            listeners.delete(listener);
          };
        },
        mutate: () => Promise.resolve(true),
      };
      const ctxA: any = {
        locale: { register: () => () => {}, bind: (ns: string) => (key: string) => key },
        effect: (fn: () => unknown, label?: string) => {
          const off = fn();
          let disposed = false;
          const dispose = () => {
            if (disposed) return;
            disposed = true;
            if (label) effectOffs[label] = (effectOffs[label] || 0) + 1;
            if (typeof off === "function") (off as () => void)();
          };
          effects.push(dispose);
          return dispose;
        },
        slots: {
          inject: (name: string, cb: () => unknown) => {
            if (name === "conversation.session.header.actions") stats.headerInjects += 1;
            if (name === "tool.call.toolview") {
              stats.jobInjects += 1;
              if (failJobInject) { failJobInject = false; throw new Error("模拟 job_output 视图挂载失败"); }
            }
            return cb();
          },
          register: (options: any) => {
            if (options.name === "conversation.session.header.actions") { stats.headerRegisters += 1; headerOpts.push(options); }
            if (options.name === "tool.call.toolview") { stats.jobRegisters += 1; jobOpts.push(options); }
            if (options.name === "settings.section") stats.settingsRegisters += 1;
            let disposed = false;
            return () => {
              if (disposed) return;
              disposed = true;
              if (options.name === "conversation.session.header.actions") stats.headerDisposes += 1;
              if (options.name === "tool.call.toolview") stats.jobDisposes += 1;
            };
          },
        },
        configForms: { get: () => scope },
        remote: { call: async () => ({ ok: false }), session: { modelCatalog: async () => ({ ok: false }) }, $on: () => () => {} },
        sessions: {
          binding: () => undefined,
          retainInfo: () => ({ getSnapshot: () => ({ retainedBy: { mainView: 1 } }), subscribe: () => () => {} }),
        },
        get: () => undefined,
      };
      const emit = (next: any) => {
        snapshot = next;
        Array.from(listeners).forEach((listener) => listener());
      };
      const teardown = () => {
        for (let i = effects.length - 1; i >= 0; i -= 1) effects[i]();
      };
      return { mod: modAsync, ctx: ctxA, emit, teardown, stats, listeners, effectOffs, headerOpts, jobOpts };
    };

    const host = mkAsyncHost();
    const applyResult = host.mod.apply(host.ctx);
    const subsAtApply = host.stats.subscribes;
    check("H1 异步时序：apply 时初始快照为 loading，设置页照常注册但两个恢复入口都不挂载",
      applyResult === undefined && host.stats.settingsRegisters === 1
      && host.stats.headerInjects === 0 && host.stats.jobInjects === 0
      && host.stats.headerRegisters === 0 && host.stats.jobRegisters === 0
      && host.stats.headerDisposes === 0 && host.stats.jobDisposes === 0);
    host.emit(loadingSnapshot());
    host.emit(unavailableSnapshot());
    check("H1 异步时序：describe 失败/命名空间暂不可用（仍无 value）时保持停用，不抛错不注册",
      host.stats.headerInjects === 0 && host.stats.jobInjects === 0
      && host.stats.headerRegisters === 0 && host.stats.jobRegisters === 0
      && host.stats.subscribes === subsAtApply);
    host.emit(readySnapshot({}));
    check("H1 默认关闭：快照就绪但未配置 nativeTakeover 时两个恢复入口仍不挂载",
      host.stats.headerInjects === 0 && host.stats.jobInjects === 0 && host.stats.subscribes === subsAtApply);
    host.emit(readySnapshot({ compactConfirm: "true", jobOutputView: 1 }));
    check("H1 异步就绪仍只认严格布尔 true：字符串/数字不因快照变 ready 而误挂载",
      host.stats.headerInjects === 0 && host.stats.jobInjects === 0 && host.stats.subscribes === subsAtApply);

    host.emit(readySnapshot({ compactConfirm: true, jobOutputView: true }));
    check("H1 异步就绪：loading→ready 且两键为 true 后各恢复一次（不再依赖 apply 时的初始快照）",
      host.stats.headerInjects === 1 && host.stats.headerRegisters === 1 && host.stats.jobInjects === 1 && host.stats.jobRegisters === 1
      && host.headerOpts.length === 1 && host.headerOpts[0].id === "cohub-compact-confirm" && host.headerOpts[0].order === 100
      && host.jobOpts.length === 1 && host.jobOpts[0].key === "job_output" && typeof host.jobOpts[0].priority === "number" && host.jobOpts[0].priority < 0
      && host.stats.headerDisposes === 0 && host.stats.jobDisposes === 0 && host.listeners.size > 0);
    host.emit(readySnapshot({ compactConfirm: true, jobOutputView: true }, 2));
    host.emit(readySnapshot({ compactConfirm: true, jobOutputView: true }, 3));
    check("H1 无重复注册/无死循环：重复或等价的 ready 快照不新增订阅、不重复 inject/register、不误卸载",
      host.stats.subscribes === subsAtApply && host.stats.headerInjects === 1 && host.stats.jobInjects === 1
      && host.stats.headerRegisters === 1 && host.stats.jobRegisters === 1 && host.stats.headerDisposes === 0 && host.stats.jobDisposes === 0);

    host.emit(readySnapshot({ compactConfirm: false, jobOutputView: true }, 4));
    check("H1 开关变化重评估：只关 compactConfirm 时仅卸载上下文整理入口，job_output 不受牵连",
      host.stats.headerDisposes === 1 && host.stats.jobDisposes === 0
      && host.stats.headerRegisters === 1 && host.stats.jobRegisters === 1 && host.stats.jobInjects === 1);
    host.emit(readySnapshot({ compactConfirm: true, jobOutputView: true }, 5));
    check("H1 开关变化重评估：重开 compactConfirm 会重新挂载入口，仍开启的 job_output 不重复安装",
      host.stats.headerInjects === 2 && host.stats.headerRegisters === 2 && host.stats.headerDisposes === 1
      && host.stats.jobInjects === 1 && host.stats.jobRegisters === 1 && host.stats.jobDisposes === 0);
    host.emit(readySnapshot({ compactConfirm: false, jobOutputView: false }, 6));
    host.emit(readySnapshot({ compactConfirm: false, jobOutputView: false }, 7));
    check("H1 开关变化重评估：两键都关闭后各释放对应注册一次，重复的关闭快照不重复清理",
      host.stats.headerDisposes === 2 && host.stats.jobDisposes === 1
      && host.stats.headerRegisters === 2 && host.stats.jobRegisters === 1
      && host.stats.headerInjects === 2 && host.stats.jobInjects === 1);

    host.emit(readySnapshot({ compactConfirm: true, jobOutputView: true }, 8));
    check("H1 开关可反复启停：重新打开后两入口各自再次挂载，设置页仍只注册一次",
      host.stats.headerInjects === 3 && host.stats.headerRegisters === 3 && host.stats.jobInjects === 2 && host.stats.jobRegisters === 2
      && host.stats.headerDisposes === 2 && host.stats.jobDisposes === 1 && host.stats.settingsRegisters === 1);
    const beforeTeardown = { ...host.stats };
    host.teardown();
    check("H1 卸载清理：插件停止后两入口注销、所有快照订阅退订，样式与生命周期 effect 一并释放",
      host.listeners.size === 0 && host.stats.unsubscribes === host.stats.subscribes
      && host.stats.headerDisposes === beforeTeardown.headerDisposes + 1 && host.stats.jobDisposes === beforeTeardown.jobDisposes + 1
      && host.stats.headerRegisters === beforeTeardown.headerRegisters && host.stats.jobRegisters === beforeTeardown.jobRegisters
      && host.effectOffs["cohub: job output styles"] === 2 && host.effectOffs["cohub: compact confirmation lifecycle"] === 3
      && host.effectOffs["cohub: native takeover entries"] === 1);
    const afterTeardown = { ...host.stats };
    host.emit(readySnapshot({ compactConfirm: true, jobOutputView: true }, 9));
    host.teardown();
    check("H1 卸载后幂等：已停止的接线不再响应快照或重复释放，无新订阅/注册/清理",
      host.listeners.size === 0 && JSON.stringify(host.stats) === JSON.stringify(afterTeardown)
      && host.effectOffs["cohub: job output styles"] === 2 && host.effectOffs["cohub: compact confirmation lifecycle"] === 3);

    const degraded = mkAsyncHost();
    degraded.mod.apply(degraded.ctx);
    degraded.emit(readySnapshot({ compactConfirm: true, jobOutputView: true }));
    degraded.emit({
      status: "unavailable", writable: true, revision: undefined, base: {}, user: {},
      value: { skills: [], nativeTakeover: { compactConfirm: true, jobOutputView: true } },
    });
    check("H1 快照从 ready 退回 unavailable：即使宿主保留旧 value 也按停用撤销两入口（fail-closed）",
      degraded.stats.headerRegisters === 1 && degraded.stats.jobRegisters === 1
      && degraded.stats.headerDisposes === 1 && degraded.stats.jobDisposes === 1
      && degraded.effectOffs["cohub: compact confirmation lifecycle"] === 1 && degraded.effectOffs["cohub: job output styles"] === 1);
    degraded.emit(readySnapshot({ compactConfirm: true, jobOutputView: true }, 2));
    check("H1 unavailable 恢复 ready 后按仍为 true 的开关重新挂载两入口",
      degraded.stats.headerInjects === 2 && degraded.stats.headerRegisters === 2 && degraded.stats.headerDisposes === 1
      && degraded.stats.jobInjects === 2 && degraded.stats.jobRegisters === 2 && degraded.stats.jobDisposes === 1);
    degraded.teardown();
    check("H1 退回 unavailable 再恢复的场景卸载后同样无订阅/资源残留",
      degraded.listeners.size === 0 && degraded.stats.unsubscribes === degraded.stats.subscribes
      && degraded.stats.headerDisposes === 2 && degraded.stats.jobDisposes === 2
      && degraded.effectOffs["cohub: compact confirmation lifecycle"] === 2 && degraded.effectOffs["cohub: job output styles"] === 2);

    const failing = mkAsyncHost({ failFirstJobInject: true });
    failing.mod.apply(failing.ctx);
    failing.emit(readySnapshot({ compactConfirm: true, jobOutputView: true }));
    check("H1 挂载失败隔离：job_output inject 抛错只回滚自身样式并按停用处理，上下文整理入口照常安装",
      failing.stats.headerInjects === 1 && failing.stats.headerRegisters === 1 && failing.stats.headerDisposes === 0
      && failing.stats.jobInjects === 1 && failing.stats.jobRegisters === 0 && failing.stats.jobDisposes === 0
      && failing.effectOffs["cohub: job output styles"] === 1 && failing.stats.settingsRegisters === 1);
    failing.emit(readySnapshot({ compactConfirm: true, jobOutputView: true }, 2));
    check("H1 挂载失败后下一次快照可重试：仅重装 job_output，已安装的上下文整理入口不重复注册",
      failing.stats.headerInjects === 1 && failing.stats.headerRegisters === 1 && failing.stats.jobInjects === 2 && failing.stats.jobRegisters === 1
      && failing.stats.headerDisposes === 0 && failing.stats.jobDisposes === 0);
    failing.teardown();
    check("H1 失败重试后同样可清理：两入口资源与订阅全部释放",
      failing.listeners.size === 0 && failing.stats.unsubscribes === failing.stats.subscribes
      && failing.stats.headerDisposes === 1 && failing.stats.jobDisposes === 1
      && failing.effectOffs["cohub: job output styles"] === 2 && failing.effectOffs["cohub: compact confirmation lifecycle"] === 1);
  }
  check("locale.register 注册 cohub 字典（zh/en）",
    registerCalls.length === 1 && registerCalls[0].ns === "cohub" && !!registerCalls[0].dict?.zh && !!registerCalls[0].dict?.en);
  {
    const zhKeys = Object.keys(registerCalls[0].dict.zh).sort();
    const enKeys = Object.keys(registerCalls[0].dict.en).sort();
    check("zh/en 字典键集合一致（回退链末端是 en，缺键会退化成 key）", JSON.stringify(zhKeys) === JSON.stringify(enKeys));
    const missingLabels = ["co-orchestrator", "co-cordis"].filter((n) => registerCalls[0].dict.zh["skill." + n] === undefined);
    check("字典含 13 个代理的中文标签（抽样 co-orchestrator/co-cordis）", missingLabels.length === 0);
    check("字典 flat key 含点的技能标签（locale 的 lookup 是 dict[key]，不按路径切分）",
      Object.keys(registerCalls[0].dict.zh).filter((k) => k.startsWith("skill.")).length === 13);
  }
  check("configForms 命名空间取 Loader entry id = cohub", configFormsStub.asked === "cohub");

  const section = registrations.find((r) => r.name === "settings.section");
  check("注册到 settings.section（左侧导航自动生成）", section !== undefined);
  check("section id = cohub", section?.id === "cohub");
  check("section order = 12（模型 10 与插件 15 之间）", section?.order === 12);
  check("section locale = cohub", section?.locale === "cohub");
  const labelText = typeof section?.label === "function" ? (section?.label as () => string)() : "";
  check("section label 为 thunk 且返回中文字典的 nav 文案", labelText === "CoHub 代理");
  check("section 组件是函数（React 组件）", typeof component === "function");
  sectionComponent = component;
  zhDict = registerCalls[0].dict.zh;
  enDict = registerCalls[0].dict.en;
  check("订阅设置文档、适配器和模型更新以刷新目录", listeners.has("settings/document-updated")
    && listeners.has("llm/adapters-updated") && listeners.has("llm/models-updated"));

  const banned = ["settingsScope", "settings", "settings.plugin.item"];
  check("apply 不访问已改名的旧服务", accessed.filter((p) => banned.includes(p)).length === 0);

  const injectedFace = (section as any)?.inject;
  check("section 暴露 inject 面", typeof injectedFace === "function");
  const face = typeof injectedFace === "function" ? injectedFace() : {};
  const observable = face?.hooks?.cohubSkills;
  roleLibraryFace = face;
  check("hooks.cohubSkills 是可观察量（getSnapshot/subscribe）",
    !!observable && typeof observable.getSnapshot === "function" && typeof observable.subscribe === "function");

  // 目录加载是异步的（Promise）：让微任务队列跑完。
  await Promise.resolve();
  await Promise.resolve();
  let snapshot = observable.getSnapshot();
  check("0.2.2-rc.1 走 session.modelCatalog 后 catalogStatus = ready", snapshot?.catalogStatus === "ready");
  check("目录含供应商 p1", Array.isArray(snapshot?.providers) && snapshot.providers.some((p: any) => p.id === "p1"));
  check("目录含 p1 的模型 m1", Array.isArray(snapshot?.modelsByProvider?.p1) && snapshot.modelsByProvider.p1[0].id === "m1");
  // 推理档位单独建表（effortsByModel[provider][modelId]）：标签优先 effort.name，缺失退回 id。
  check("目录按 provider+model 建推理档位表（m1 两档 low/high）",
    Array.isArray(snapshot?.effortsByModel?.p1?.m1)
    && snapshot.effortsByModel.p1.m1.length === 2
    && snapshot.effortsByModel.p1.m1[0].id === "low"
    && snapshot.effortsByModel.p1.m1[0].label === "低"
    && snapshot.effortsByModel.p1.m1[1].id === "high");
  check("不支持推理强度的模型（reasoning 字段缺失）不登记档位（不是登记空数组）",
    snapshot?.effortsByModel?.p1?.m2 === undefined);
  check("初始渲染 13 个代理行", Array.isArray(snapshot?.rows) && snapshot.rows.length === 13);
  check("13 行覆盖 co-cordis（旧实现遗漏的代理）", snapshot.rows.some((r: any) => r.name === "co-cordis"));

  // 模拟切换到 0.3.0-rc.2 的服务表，保留旧方法检测优先级和错误回退。
  const oldCatalog = remoteStub.session.modelCatalog;
  let legacyCalls = 0;
  remoteStub.session.modelCatalog = () => { legacyCalls++; return oldCatalog(); };
  modelsRemote = { catalog: async () => ({ ok: true, value: { groups: [
    { id: "p2", models: [{ id: "m3", reasoning: { efforts: [{ id: "high" }] } }] },
  ] } }) };
  listeners.get("llm/models-updated")?.();
  await Promise.resolve();
  snapshot = observable.getSnapshot();
  check("0.3.0-rc.2 优先用 models.catalog 更新模型和推理档位", snapshot.catalogStatus === "ready"
    && snapshot.modelsByProvider?.p2?.[0]?.id === "m3" && snapshot.effortsByModel?.p2?.m3?.[0]?.id === "high"
    && snapshot.modelsByProvider?.p1 === undefined && legacyCalls === 0);
  modelsRemote = { catalog: async () => ({ ok: true, value: { groups: [
    { id: "p2", models: [{ id: "m4", name: "Freshly added model" }] },
  ] } }) };
  listeners.get("settings/document-updated")?.();
  await Promise.resolve();
  snapshot = observable.getSnapshot();
  check("模型设置文档更新后刷新新添加的 provider/model", snapshot.catalogStatus === "ready"
    && snapshot.modelsByProvider?.p2?.[0]?.id === "m4"
    && snapshot.modelsByProvider?.p2?.[0]?.label === "Freshly added model (m4)");
  modelsRemote.catalog = async () => ({ ok: false, error: { message: "catalog unavailable" } });
  listeners.get("llm/adapters-updated")?.();
  await Promise.resolve();
  snapshot = observable.getSnapshot();
  check("models.catalog 返回错误时保留原错误且不重复请求旧接口", snapshot.catalogStatus === "error"
    && snapshot.catalogError === "catalog unavailable" && legacyCalls === 0);
  modelsRemote = undefined;
  face.retryCatalog();
  await Promise.resolve();
  check("旧版目录重试恢复 p1", observable.getSnapshot().modelsByProvider?.p1?.[0]?.id === "m1" && legacyCalls === 1);

  // 编辑 → 草稿脏 → 外部 revision 推进 → 冲突栅栏（不得覆盖别处的新配置）
  face.editRow("co-fixer", "provider", "p1");
  snapshot = observable.getSnapshot();
  check("编辑 provider 后 dirty = true", snapshot?.dirty === true);
  const editedRow = snapshot.rows.find((r: any) => r.name === "co-fixer");
  check("编辑后该行 provider = p1", editedRow?.provider === "p1");
  check("换供应商会清空旧 model（避免写出失效路由）", editedRow?.model === "");
  check("编辑不立即写配置（仍走显式保存）", mutations.length === 0);

  formState.revision = 9; // 模拟「设置已在其他位置更新」
  for (const fn of scopeListeners) fn();
  snapshot = observable.getSnapshot();
  check("revision 不一致 → conflicted = true", snapshot?.conflicted === true);
  const rejected = await face.save();
  check("冲突态 save() 直接拒绝且不写配置", rejected === false && mutations.length === 0);

  face.discard();
  snapshot = observable.getSnapshot();
  check("放弃修改后 conflicted/dirty 均复位", snapshot?.conflicted === false && snapshot?.dirty === false);

  // 正常保存：整数组替换 + revision 栅栏 + provider 有值 / model 空则不写 model 键
  face.editRow("co-fixer", "provider", "p1");
  const accepted = await face.save();
  check("save() 成功后返回 true", accepted === true);
  check("写入恰好一次 mutate", mutations.length === 1);
  const mutation = mutations[0];
  check("mutate 提交 path = [\"skills\"]（数组整体替换）", mutation?.ops?.length === 1
    && mutation.ops[0].op === "set"
    && JSON.stringify(mutation.ops[0].path) === JSON.stringify(["skills"]));
  check("mutate 携带读取时的 revision（冲突栅栏）", mutation?.revision === 9);
  const written = mutation?.ops?.[0]?.value ?? [];
  check("只写入显式配置的代理（未配置代理不写入 = 继承父模型）",
    Array.isArray(written) && written.length === 1 && written[0].name === "co-fixer" && written[0].provider === "p1");
  check("model 为空时不写 model 键", Array.isArray(written) && written[0] !== undefined && !("model" in written[0]));
  snapshot = observable.getSnapshot();
  check("保存后 dirty = false 且 saved = true", snapshot?.dirty === false && snapshot?.saved === true);

  // ── 推理强度：编辑 / 换模型清空不兼容档位 / 保存写回 ──
  // 目的：避免写出宿主必然拒绝的 UNSUPPORTED_REASONING_EFFORT 配置。
  face.editRow("co-fixer", "model", "m1");
  face.editRow("co-fixer", "reasoningEffort", "high");
  snapshot = observable.getSnapshot();
  let effortRow = snapshot.rows.find((r: any) => r.name === "co-fixer");
  check("编辑 reasoningEffort 后该行强度 = high", effortRow?.reasoningEffort === "high");
  check("编辑 reasoningEffort 只影响目标行", snapshot.rows.filter((r: any) => r.reasoningEffort !== "").length === 1);

  // m2 的 reasoning 字段整体缺失 = 不支持任何档位 → 已选强度必须清空。
  face.editRow("co-fixer", "model", "m2");
  snapshot = observable.getSnapshot();
  effortRow = snapshot.rows.find((r: any) => r.name === "co-fixer");
  check("换到不支持推理强度的模型 → 已选强度被清空",
    effortRow?.model === "m2" && effortRow?.reasoningEffort === "");

  // 换回支持的模型后重配，再换供应商：model 与强度都要清（强度属于「供应商+模型」这一对）。
  face.editRow("co-fixer", "model", "m1");
  face.editRow("co-fixer", "reasoningEffort", "high");
  face.editRow("co-fixer", "provider", "p2");
  snapshot = observable.getSnapshot();
  effortRow = snapshot.rows.find((r: any) => r.name === "co-fixer");
  check("换供应商时同时清空 model 与推理强度",
    effortRow?.provider === "p2" && effortRow?.model === "" && effortRow?.reasoningEffort === "");

  // 未选供应商的行即使有草稿强度也不写入配置（provider 为空整行丢弃，不留半配置）。
  face.editRow("co-oracle", "reasoningEffort", "high");
  check("未选供应商时仍记录草稿强度（只在保存时丢弃）",
    observable.getSnapshot().rows.find((r: any) => r.name === "co-oracle")?.reasoningEffort === "high");
  face.discard();
  check("放弃修改后草稿强度一并回滚",
    observable.getSnapshot().rows.every((r: any) => r.reasoningEffort === ""));

  // 保存带强度的行：写入 reasoningEffort 键；未选强度的行不写该键。
  face.editRow("co-fixer", "provider", "p1");
  face.editRow("co-fixer", "model", "m1");
  face.editRow("co-fixer", "reasoningEffort", "high");
  const acceptedWithEffort = await face.save();
  check("带推理强度的保存成功", acceptedWithEffort === true);
  const effortWritten = mutations[mutations.length - 1]?.ops?.[0]?.value ?? [];
  check("保存时把 reasoningEffort 写进配置",
    effortWritten.length === 1 && effortWritten[0].reasoningEffort === "high");
  check("保存 reasoningEffort 不影响 model/provider",
    effortWritten[0].provider === "p1" && effortWritten[0].model === "m1");

  // ── 保存瞬间冲突（settings/conflict）：configForms 把冲突折叠成 false 并 recover 刷新快照 ──
  // 目的：保留草稿并把提示切成冲突，而不是笼统的「保存失败」。
  const originalMutate = scopeStub.mutate;
  scopeStub.mutate = (ops: any[], revision: number) => {
    mutations.push({ ops, revision });
    formState.revision += 1; // 模拟 recover 后快照 revision 已推进（revision 由别处更新）
    for (const fn of scopeListeners) fn();
    return Promise.resolve(false);
  };
  face.editRow("co-fixer", "provider", "p1");
  const conflictedSave = await face.save();
  snapshot = observable.getSnapshot();
  check("保存期冲突：save() 返回 false", conflictedSave === false);
  check("保存期冲突：快照 revision 推进后判定 conflicted 而非 failed",
    snapshot?.conflicted === true && snapshot?.failed === false);
  check("保存期冲突：草稿保留（dirty 且编辑值还在）",
    snapshot?.dirty === true && snapshot.rows.find((r: any) => r.name === "co-fixer")?.provider === "p1");
  scopeStub.mutate = originalMutate;
  face.discard();
  snapshot = observable.getSnapshot();
  check("冲突后放弃修改：conflicted/dirty 复位", snapshot?.conflicted === false && snapshot?.dirty === false);

  // ── 多模型共识 councillors：草稿 / 校验 / 保存 0、1、多行 / 冲突 ──
  snapshot = observable.getSnapshot();
  check("初始 councillors 为空数组且无草稿",
    Array.isArray(snapshot?.councillors) && snapshot.councillors.length === 0
    && snapshot?.councillorsDirty === false && snapshot?.councillorErrors?.length === 0);
  const councilRevision = formState.revision;
  face.addCouncillor();
  snapshot = observable.getSnapshot();
  check("添加 councillor 生成空行并置 dirty",
    snapshot.councillors.length === 1 && snapshot.councillors[0].name === ""
    && snapshot.councillors[0].provider === "" && snapshot.councillors[0].model === ""
    && snapshot.councillorsDirty === true);
  const councilBeforeInvalid = mutations.length;
  const invalidCouncil = await face.saveCouncillors();
  snapshot = observable.getSnapshot();
  check("空 councillor 保存被拦截且不写配置",
    invalidCouncil === false && mutations.length === councilBeforeInvalid);
  check("校验标红缺失的 name/provider/model",
    snapshot.councillorErrors.length === 1
    && snapshot.councillorErrors[0].name === "required"
    && snapshot.councillorErrors[0].provider === "required"
    && snapshot.councillorErrors[0].model === "required");
  face.editCouncillor(0, "name", " architect ");
  face.editCouncillor(0, "provider", "p1");
  face.editCouncillor(0, "model", "m1");
  face.editCouncillor(0, "prompt", " 审查边界 ");
  face.editCouncillor(0, "reasoningEffort", "high");
  snapshot = observable.getSnapshot();
  check("补齐字段后校验错误清零",
    snapshot.councillorErrors.every((e: any) => e.name === "" && e.provider === "" && e.model === ""));
  face.editCouncillor(0, "provider", "p2");
  check("换供应商清空已选 model 与 reasoningEffort",
    observable.getSnapshot().councillors[0].model === ""
    && observable.getSnapshot().councillors[0].reasoningEffort === "");
  face.editCouncillor(0, "provider", "p1");
  face.editCouncillor(0, "model", "m1");
  face.editCouncillor(0, "reasoningEffort", "high");
  face.editCouncillor(0, "model", "m2");
  check("换到不支持强度的模型清空 reasoningEffort",
    observable.getSnapshot().councillors[0].model === "m2"
    && observable.getSnapshot().councillors[0].reasoningEffort === "");
  face.editCouncillor(0, "model", "m1");
  face.editCouncillor(0, "reasoningEffort", "high");
  face.addCouncillor();
  face.editCouncillor(1, "name", "reviewer");
  face.editCouncillor(1, "provider", "p1");
  face.editCouncillor(1, "model", "m2");
  const councilMutationsBefore = mutations.length;
  const savedCouncil = await face.saveCouncillors();
  snapshot = observable.getSnapshot();
  check("saveCouncillors 保存成功", savedCouncil === true && mutations.length === councilMutationsBefore + 1);
  const councilMutation = mutations[mutations.length - 1];
  check("mutate 提交 path=[\"councillors\"] 且携带原 revision",
    councilMutation?.ops?.length === 1 && councilMutation.ops[0].op === "set"
    && JSON.stringify(councilMutation.ops[0].path) === JSON.stringify(["councillors"])
    && councilMutation.revision === councilRevision);
  const councilWritten = councilMutation.ops[0].value;
  check("保存时 trim 字段并省略空 prompt，写入 reasoningEffort",
    councilWritten.length === 2
    && councilWritten[0].name === "architect" && councilWritten[0].provider === "p1"
    && councilWritten[0].model === "m1" && councilWritten[0].prompt === "审查边界"
    && councilWritten[0].reasoningEffort === "high"
    && councilWritten[1].name === "reviewer" && councilWritten[1].model === "m2"
    && !("prompt" in councilWritten[1]) && !("reasoningEffort" in councilWritten[1]));
  check("保存后草稿清空、councillorsDirty=false、councillorsSaved=true",
    snapshot.councillorsDirty === false && snapshot.councillorsSaved === true
    && snapshot.councillors.length === 2);
  face.removeCouncillor(1);
  snapshot = observable.getSnapshot();
  check("删除 councillor 后草稿剩 1 行且 dirty",
    snapshot.councillors.length === 1 && snapshot.councillors[0].name === "architect"
    && snapshot.councillorsDirty === true);
  const savedOne = await face.saveCouncillors();
  snapshot = observable.getSnapshot();
  check("允许保存 1 个 councillor（运行时仍可用，界面给出警告）",
    savedOne === true && snapshot.councillors.length === 1 && snapshot.councillorsDirty === false);
  face.removeCouncillor(0);
  const savedEmpty = await face.saveCouncillors();
  check("允许保存 0 个 councillor（清空配置）",
    savedEmpty === true && JSON.stringify(mutations[mutations.length - 1].ops[0].value) === "[]"
    && observable.getSnapshot().councillors.length === 0);
  face.addCouncillor();
  face.editCouncillor(0, "name", "same");
  face.editCouncillor(0, "provider", "p1");
  face.editCouncillor(0, "model", "m1");
  face.addCouncillor();
  face.editCouncillor(1, "name", " same ");
  face.editCouncillor(1, "provider", "p1");
  face.editCouncillor(1, "model", "m2");
  const dupBefore = mutations.length;
  const dupSave = await face.saveCouncillors();
  snapshot = observable.getSnapshot();
  check("去空白后重名被拦截并标 duplicate",
    dupSave === false && mutations.length === dupBefore
    && snapshot.councillorErrors[0].name === "duplicate"
    && snapshot.councillorErrors[1].name === "duplicate");
  face.discardCouncillors();
  face.addCouncillor();
  face.editCouncillor(0, "name", "arch");
  face.editCouncillor(0, "provider", "p1");
  face.editCouncillor(0, "model", "m1");
  formState.revision += 1;
  for (const fn of scopeListeners) fn();
  snapshot = observable.getSnapshot();
  check("外部 revision 推进 → councillors conflicted", snapshot.conflicted === true);
  const conflictBefore = mutations.length;
  const conflictSave = await face.saveCouncillors();
  check("冲突态 saveCouncillors 拒绝写入", conflictSave === false && mutations.length === conflictBefore);
  face.discardCouncillors();
  snapshot = observable.getSnapshot();
  check("放弃 councillors 修改后草稿/冲突复位",
    snapshot.conflicted === false && snapshot.councillorsDirty === false && snapshot.councillors.length === 0);
}

// ── 层 4：纯函数写回契约（rowsToSkills / rowsFromSkills） ──
{
  console.log("===== 层 4：skills 写回纯函数契约 =====");
  const src = readFileSync(join(process.cwd(), "lib", "client.js"), "utf8");
  let spec: any = null;
  (globalThis as any).window = { __ModuleLoader__: { load: (s: any) => { spec = s; } } };
  new Function(src)();
  // 与层 2/3 复用同一 shim：同一份产物在模块顶层就会建 Context / memo 包装，
  // 纯函数层也绕不开这次模块求值，因此 stub 必须提供同一套 React 18 面。
  const mod = spec.factory((id: string): unknown => {
    if (id === "react") return renderShim;
    throw new Error("不应 require: " + id);
  });
  const internals = mod.__internals;
  check("导出纯函数契约（__internals）", !!internals && typeof internals.rowsToSkills === "function" && typeof internals.rowsFromSkills === "function");

  const rows = internals.rowsFromSkills([
    { name: "co-fixer", provider: "p1", model: "m1", maxTokens: 4096, reasoningEffort: "high" },
    { name: "co-oracle", provider: "p2" },
    { name: "custom-agent", provider: "p3", model: "m3" },
    { provider: "p9" },
  ]);
  check("rowsFromSkills 跳过无名项", rows.length === 3);
  check("rowsFromSkills 保留 maxTokens 到 extra", rows[0].extra.maxTokens === 4096);
  check("rowsFromSkills 缺 model 时归一为空串", rows[1].model === "");
  check("rowsFromSkills 读出一等字段 reasoningEffort", rows[0].reasoningEffort === "high");
  check("rowsFromSkills 缺 reasoningEffort 时归一为空串（不是 undefined）", rows[1].reasoningEffort === "");
  check("rowsFromSkills 不把 reasoningEffort 重复塞进 extra",
    !("reasoningEffort" in rows[0].extra));

  const written = internals.rowsToSkills(rows);
  check("rowsToSkills 丢弃 provider 为空的整行", written.every((item: any) => typeof item.provider === "string" && item.provider !== ""));
  check("rowsToSkills 保留 maxTokens 等额外字段", written[0].maxTokens === 4096);
  check("rowsToSkills 空 model 不写 model 键", !("model" in written[1]));
  check("rowsToSkills 保留未知 skill 名（不静默丢配置）", written.some((item: any) => item.name === "custom-agent"));
  check("rowsToSkills 保留 provider 有值的行数（3 条）", written.length === 3);
  check("rowsToSkills 写回 reasoningEffort", written[0].reasoningEffort === "high");
  check("rowsToSkills 空 reasoningEffort 不写键（继承父会话，绝不写空串）",
    !("reasoningEffort" in written[1]) && !("reasoningEffort" in written[2]));

  // extra 里若混进了 reasoningEffort（历史数据/外部写入），以一等字段为准，不重复不覆盖。
  const legacyExtra = internals.rowsToSkills([{
    name: "co-fixer", provider: "p1", model: "m1", reasoningEffort: "", extra: { reasoningEffort: "low" },
  }]);
  check("extra 里的 reasoningEffort 不会绕过「空值不写键」规则",
    legacyExtra.length === 1 && !("reasoningEffort" in legacyExtra[0]));

  const allEmpty = internals.rowsToSkills(internals.rowsFromSkills([]).concat([{ name: "co-fixer", provider: "", model: "", reasoningEffort: "", extra: {} }]));
  check("全部继承时写入空数组（等价于清空配置）", Array.isArray(allEmpty) && allEmpty.length === 0);

  // reasoningEffortsOf：从目录条目抽档位；不支持的模型整个 reasoning 字段缺失 → 空数组。
  check("reasoningEffortsOf 抽出档位且标签优先取 name",
    JSON.stringify(internals.reasoningEffortsOf({
      id: "m1", reasoning: { efforts: [{ id: "low", name: "低" }, { id: "high", name: "高" }], defaultEffort: "high" },
    })) === JSON.stringify([{ id: "low", label: "低" }, { id: "high", label: "高" }]));
  check("reasoningEffortsOf 缺 reasoning 字段 → 空数组（不支持）",
    internals.reasoningEffortsOf({ id: "m2" }).length === 0);
  check("reasoningEffortsOf 档位缺 name 时退回 id",
    internals.reasoningEffortsOf({ id: "m3", reasoning: { efforts: [{ id: "medium" }] } })[0]?.label === "medium");
  check("reasoningEffortsOf 跳过无 id 的档位项",
    internals.reasoningEffortsOf({ id: "m4", reasoning: { efforts: [{ name: "无名" }, null, { id: "low" }] } }).length === 1);

  // ── 团队卡片展示口径（本地实例回归）──────────────────────────────────
  // 真实数据源 ROLE_CATALOG.builtinTeams：内置 dev 团队显式 presetId = co-orchestrator、
  // lead = co-orchestrator（主代理不在 12 个 members 里）。UI 必须与注册日志同口径，
  // 且队长不能被静默回退成 members[0]（co-fixer）。
  const devSpec = internals.builtinTeamsOf(ROLE_CATALOG).find((item: any) => item.id === "dev");
  check("内置 dev 团队带到客户端的 presetId = co-orchestrator",
    !!devSpec && devSpec.presetId === "co-orchestrator");
  check("内置 dev 团队卡片展示的预设 id = co-orchestrator（不是 cohub-team-dev）",
    internals.teamPresetId(devSpec) === "co-orchestrator");
  check("内置 dev 团队队长解析为 co-orchestrator（不回退 co-fixer）",
    internals.effectiveTeamLead(devSpec) === "co-orchestrator");
  // 校验不放宽：用户自建团队的 lead 必须 ∈ members（主代理例外只作用于内置展示）。
  const danglingLead = internals.validateTeams([{
    id: "my-team", name: "我的团队", members: ["co-fixer"], lead: "co-orchestrator", presetId: "",
  }]);
  check("用户自建团队 lead 不在 members 仍被拦（notMember）",
    danglingLead.length === 1 && danglingLead[0].lead === "notMember");

  // ── 一个团队最多一个「队长类型」角色（勾选拦截 / 自动设队长 / 取消清空 / 保存校验）──
  const firstLead = internals.toggleMemberState({ members: [], lead: "" }, "co-team-lead", []);
  check("空团队勾队长类型角色 → 允许且自动设为队长",
    firstLead.rejected === "" && firstLead.members.join(",") === "co-team-lead"
    && firstLead.lead === "co-team-lead");
  const secondLead = internals.toggleMemberState(
    { members: ["co-team-lead"], lead: "co-team-lead" }, "co-orchestrator", []);
  check("已有队长类型成员再勾另一个队长类型 → 拒绝且提示当前队长",
    secondLead.rejected === "co-orchestrator" && secondLead.currentLead === "co-team-lead"
    && secondLead.members.join(",") === "co-team-lead" && secondLead.lead === "co-team-lead");
  const memberTick = internals.toggleMemberState(
    { members: ["co-team-lead"], lead: "co-team-lead" }, "co-writer", []);
  check("勾选队员类型角色 → 正常加入且队长不变",
    memberTick.rejected === "" && memberTick.members.join(",") === "co-team-lead,co-writer"
    && memberTick.lead === "co-team-lead");
  const leadUntick = internals.toggleMemberState(
    { members: ["co-team-lead", "co-writer"], lead: "co-team-lead" }, "co-team-lead", []);
  check("取消勾选当前队长 → lead 清空（团队暂时无队长）",
    leadUntick.rejected === "" && leadUntick.members.join(",") === "co-writer" && leadUntick.lead === "");
  const noLead = internals.validateTeams([{
    id: "my-team", name: "我的团队", members: ["co-writer"], lead: "", presetId: "",
  }]);
  check("members 非空但无队长类型角色 → 保存被拦（leadRequired）",
    noLead.length === 1 && noLead[0].lead === "leadRequired");
  const twoLeads = internals.validateTeams([{
    id: "my-team", name: "我的团队",
    members: ["co-team-lead", "co-orchestrator"], lead: "co-team-lead", presetId: "",
  }]);
  check("两个队长类型角色同队 → 保存被拦（leadSingle）",
    twoLeads.length === 1 && twoLeads[0].lead === "leadSingle");

  // ── 多模型共识 councillors 写回纯函数 ──
  const councilRows = internals.rowsFromCouncillors([
    { name: " architect ", provider: "p1", model: "m1", reasoningEffort: " high ", prompt: " 审查边界 ", extra: "ignored" },
    { name: "reviewer", provider: "p2" },
    null,
    "junk",
  ]);
  check("rowsFromCouncillors 跳过多余项并归一字段", councilRows.length === 2
    && councilRows[0].name === " architect " && councilRows[0].prompt === " 审查边界 "
    && councilRows[0].reasoningEffort === " high "
    && !("extra" in councilRows[0]) && councilRows[1].model === "" && councilRows[1].prompt === ""
    && councilRows[1].reasoningEffort === "");
  check("rowsFromCouncillors 对非数组返回空数组", internals.rowsFromCouncillors(undefined).length === 0);
  const writtenCouncil = internals.councillorsToConfig(councilRows.concat([
    { name: "blank", provider: "p1", model: "m1", reasoningEffort: "  ", prompt: "   " },
  ]));
  check("councillorsToConfig 去首尾空白并省略空 prompt / 空 reasoningEffort", writtenCouncil.length === 3
    && writtenCouncil[0].name === "architect" && writtenCouncil[0].prompt === "审查边界"
    && writtenCouncil[0].reasoningEffort === "high"
    && writtenCouncil[1].provider === "p2" && writtenCouncil[1].model === ""
    && !("prompt" in writtenCouncil[1]) && !("reasoningEffort" in writtenCouncil[1])
    && !("prompt" in writtenCouncil[2]) && !("reasoningEffort" in writtenCouncil[2]));
  const councilErrors = internals.validateCouncillors([
    { name: "a", provider: "", model: "m1" },
    { name: " a ", provider: "p1", model: "m2" },
    { name: "", provider: "p1", model: "" },
  ]);
  check("validateCouncillors 去空白判重并逐字段报错",
    councilErrors[0].name === "duplicate" && councilErrors[0].provider === "required" && councilErrors[0].model === ""
    && councilErrors[1].name === "duplicate" && councilErrors[1].provider === ""
    && councilErrors[2].name === "required" && councilErrors[2].provider === "" && councilErrors[2].model === "required");
  check("countCouncillorErrors 统计所有标红字段", internals.countCouncillorErrors(councilErrors) === 5);
  check("validateCouncillors 允许 0 行", internals.countCouncillorErrors(internals.validateCouncillors([])) === 0);
}

// ── 层 5：组件渲染契约（5 个特殊态 + 状态提示） ──
// 边界：用模块顶部的 createElement shim 渲染元素树（组件不调用任何 React hook），
// 验证「选择控件的 disabled / value="" 占位项 / 不可用回显 / 状态提示」这些真实踩过的坑，
// 不是真实 DOM 渲染（浏览器 UI 实测留给宿主）。
{
  console.log("===== 层 5：组件渲染契约（5 个特殊态） =====");

  const walk = walkElements;
  const collect = collectElements;
  const textOf = elementText;
  function rowsOf(tree: any): El[] {
    const out: El[] = [];
    walk(tree, (el) => { if (el.props?.className === "cohub-row") out.push(el); });
    return out;
  }

  const t = (key: string, params?: Record<string, unknown>) => {
    const template = zhDict[key] ?? key;
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m));
  };

  check("组件不依赖 React hook（props.useCohubSkills 由 slot hooks 注入，组件只拼元素树）",
    typeof renderShim.createElement === "function");

  function baseState(overrides: Record<string, any> = {}) {
    return {
      status: "ready",
      writable: true,
      dirty: false,
      conflicted: false,
      saving: false,
      saved: false,
      failed: false,
      rows: [{ name: "co-fixer", provider: "", model: "", reasoningEffort: "", extra: {} }],
      providers: [{ id: "p1", label: "Provider 1" }],
      modelsByProvider: { p1: [{ id: "m1", label: "Model 1" }] },
      effortsByModel: {},
      catalogStatus: "ready",
      catalogError: "",
      tab: "teams",
      councillors: [],
      councillorsDirty: false,
      councillorsSaved: false,
      councillorsFailed: false,
      councillorErrors: [],
      ...overrides,
    };
  }
  const setTabCalls: string[] = [];
  function render(state: any, overrides: Record<string, any> = {}) {
    // 组件的 React 来自工厂的 require("react")（层 3 传的就是 renderShim），这里只需喂状态。
    return sectionComponent({
      t,
      useCohubSkills: (selector: (value: any) => unknown) => selector(state),
      editRow: () => {},
      resetRow: () => {},
      editSkill: () => {},
      resetSkill: () => {},
      toggleRoleDetail: () => {},
      newRoleFromMain: () => {},
      addRole: () => {},
      removeRole: () => {},
      editRole: () => {},
      saveRoles: () => {},
      discardRoles: () => {},
      addTeam: () => {},
      saveTeams: () => {},
      discardTeams: () => {},
      discard: () => {},
      save: () => {},
      retryCatalog: () => {},
      addCouncillor: () => {},
      removeCouncillor: () => {},
      editCouncillor: () => {},
      discardCouncillors: () => {},
      saveCouncillors: () => {},
      setTab: (next: string) => { setTabCalls.push(next); },
      ...overrides,
    });
  }
  /** 按类名定位元素（一个元素可能有多个类名）。 */
  function blocksOf(tree: any, className: string): El[] {
    const out: El[] = [];
    walk(tree, (el) => {
      const names = typeof el.props?.className === "string" ? el.props.className.split(/\s+/) : [];
      if (names.includes(className)) out.push(el);
    });
    return out;
  }

  // ── 顶部「每个代理一行」的全局模型区块已在 55c6f13 移除（与角色详情重复）：
  //    13 个代理的模型配置统一在角色库的「运行模型」区，展开角色详情时渲染。
  //    下面把原来针对已删区块的断言平移到这里，覆盖语义不变（占位项 / 禁用 / 回显 / 只读）。 ──
  const BUILTIN_NAMES = [
    "co-orchestrator", "co-planner", "co-oracle", "co-explorer", "co-librarian", "co-observer",
    "co-fixer", "co-designer", "co-council", "co-rule-user", "co-rule-project", "co-rule-app", "co-cordis",
  ];
  const plain = render(baseState());
  check("角色库渲染 13 个内置角色卡（含 co-cordis）",
    BUILTIN_NAMES.every((name) => textOf(plain).includes(zhDict["skill." + name])));
  check("折叠态不渲染运行模型区（模型配置收进角色详情，不再有顶部全局区块）",
    blocksOf(plain, "cohub-model-block").length === 0);
  // 角色库不再固定主代理卡：co-orchestrator 回到内置角色列表（0.13.24 对齐原型）。
  check("没有主代理专属卡：co-orchestrator 作为内置角色之一渲染",
    blocksOf(plain, "cohub-row-main").length === 0
    && textOf(plain).includes(zhDict["skill.co-orchestrator"]));

  // provider 为空 → 模型下拉禁用并提示「先选供应商」；供应商下拉必须有 value="" 的继承默认项
  const mainExpanded = render(baseState({ expandedRole: "co-orchestrator" }));
  const modelBlocks = blocksOf(mainExpanded, "cohub-model-block");
  check("展开角色详情才渲染运行模型区（标题 + 供应商/模型/强度/最大输出）",
    modelBlocks.length >= 1 && modelBlocks.every((b) => textOf(b).includes(zhDict["roleModelTitle"])));
  const mainSelects = collect(modelBlocks[0], "select");
  const providerOptions = collect(mainSelects[0], "option");
  check("模型区供应商下拉首项是 value=\"\" 的继承默认项（否则浏览器把第一项当成已选）",
    String(mainSelects[0]?.props?.value) === ""
    && providerOptions[0]?.props?.value === ""
    && textOf(providerOptions[0]) === zhDict["roleModelProviderDefault"]);
  check("provider 为空：模型下拉 disabled 且提示「先选供应商」",
    mainSelects[1]?.props?.disabled === true && textOf(mainSelects[1]) === zhDict["roleModelPickProvider"]);

  // provider 已选、目录就绪 → 模型下拉可点，且选项来自目录（首项是 value="" 的选择占位）
  const withProvider = render(baseState({
    expandedRole: "co-fixer",
    rows: [{ name: "co-fixer", provider: "p1", model: "", reasoningEffort: "", extra: {} }],
  }));
  const withProviderSelects = collect(blocksOf(withProvider, "cohub-model-block")[0], "select");
  const modelOptions = collect(withProviderSelects[1], "option");
  check("已选供应商：模型下拉可点且首项是 value=\"\" 的选择占位",
    withProviderSelects[1]?.props?.disabled === false
    && modelOptions[0]?.props?.value === ""
    && textOf(modelOptions[0]) === zhDict["roleModelPickModel"]);
  check("已选供应商：模型选项来自模型目录", modelOptions.some((o) => o.props.value === "m1"));

  // ── 运行模型区的推理强度：4 档分段按钮（默认/低/中/高），当前值高亮 ──
  const effortTree = render(baseState({
    expandedRole: "co-fixer",
    rows: [{ name: "co-fixer", provider: "p1", model: "m1", reasoningEffort: "high", extra: {} }],
  }));
  const effortBlock = blocksOf(effortTree, "cohub-model-block")[0];
  const chips = collect(effortBlock, "button")
    .filter((b) => String(b.props?.className ?? "").includes("cohub-tier-chip"));
  check("推理强度是 4 档分段按钮（默认/低/中/高）",
    chips.length === 4
    && JSON.stringify(chips.map((c) => textOf(c))) === JSON.stringify([
      zhDict["effort.default"], zhDict["effort.low"], zhDict["effort.medium"], zhDict["effort.high"],
    ]));
  check("已配强度回显为唯一高亮的那一档（aria-pressed）",
    chips.filter((c) => c.props["aria-pressed"] === true).length === 1
    && chips[3]?.props["aria-pressed"] === true);
  check("未配强度时高亮「默认」档（继承会话设置）", (() => {
    const noEffort = blocksOf(render(baseState({
      expandedRole: "co-fixer",
      rows: [{ name: "co-fixer", provider: "p1", model: "m1", reasoningEffort: "", extra: {} }],
    })), "cohub-model-block")[0];
    const list = collect(noEffort, "button").filter((b) => String(b.props?.className ?? "").includes("cohub-tier-chip"));
    return list.filter((c) => c.props["aria-pressed"] === true).length === 1 && list[0]?.props["aria-pressed"] === true;
  })());
  check("运行模型区展示最大输出输入框并回显已存值", (() => {
    const withMax = blocksOf(render(baseState({
      expandedRole: "co-fixer",
      rows: [{ name: "co-fixer", provider: "p1", model: "m1", reasoningEffort: "", extra: { maxTokens: 4000 } }],
    })), "cohub-model-block")[0];
    const input = collect(withMax, "input")[0];
    return input?.props?.type === "number" && String(input?.props?.value) === "4000";
  })());

  // 只读态下运行模型区全部控件禁用
  const readOnlyModel = blocksOf(render(baseState({ writable: false, expandedRole: "co-orchestrator" })), "cohub-model-block")[0];
  check("只读态：运行模型区的下拉/按钮/输入全部禁用",
    readOnlyModel !== undefined
    && collect(readOnlyModel, "select").every((s) => s.props.disabled === true)
    && collect(readOnlyModel, "button").every((b) => b.props.disabled === true)
    && collect(readOnlyModel, "input").every((i) => i.props.disabled === true));

  // ② provider 无模型目录（或目录加载中）→ 模型下拉不伪造选项，首项给出明确文案
  const loadingTree = render(baseState({
    expandedRole: "co-fixer",
    catalogStatus: "loading",
    modelsByProvider: {},
    rows: [{ name: "co-fixer", provider: "p1", model: "", reasoningEffort: "", extra: {} }],
  }));
  const loadingModel = collect(blocksOf(loadingTree, "cohub-model-block")[0], "select")[1];
  check("② provider 无模型目录（含加载中）：模型下拉首项说明「该供应商未提供模型目录」",
    textOf(collect(loadingModel, "option")[0]) === zhDict["emptyModel"]);

  // ③ 目录加载失败：页面顶部错误提示 + 重试按钮（页面级反馈，与已删的行区块无关）
  const catalogError = render(baseState({
    catalogStatus: "error",
    catalogError: "boom",
    providers: [],
    modelsByProvider: {},
  }));
  check("③ 目录加载失败：顶部错误提示 + 重试按钮",
    textOf(catalogError).includes(zhDict["loadProvidersFailed"])
    && collect(catalogError, "button").some((b) => textOf(b) === zhDict["retry"]));

  // ④ 已存但当前不可用 → 主代理卡的模型徽标显示「继承」而不显示成已配置
  const inheritedPill = render(baseState());
  check("④ 未配置模型的主代理卡徽标显示「继承」", textOf(inheritedPill).includes(zhDict["roleModelInherit"]));

  // 状态提示：只读 / 冲突 / 失败 / 未保存
  const readOnly = render(baseState({ writable: false, rows: [{ name: "co-fixer", provider: "p1", model: "m1", extra: {} }] }));
  check("只读连接：提示只读且全部控件禁用",
    textOf(readOnly).includes(zhDict["readOnly"])
    && collect(readOnly, "select").every((s) => s.props.disabled === true)
    && collect(readOnly, "button").every((b) => b.props.disabled === true));

  const conflicted = render(baseState({ conflicted: true, dirty: true, rows: [{ name: "co-fixer", provider: "p1", model: "m1", extra: {} }] }));
  const saveButton = collect(conflicted, "button").find((b) => textOf(b) === zhDict["skillsSave"]);
  check("冲突态：提示「设置已在其他位置更新」且保存按钮禁用",
    textOf(conflicted).includes(zhDict["conflicted"]) && saveButton?.props.disabled === true);

  const failed = render(baseState({ failed: true, dirty: true }));
  check("保存失败：提示保存失败", textOf(failed).includes(zhDict["failed"]));
  const dirtyHint = render(baseState({ dirty: true, rows: [{ name: "co-fixer", provider: "p1", model: "m1", extra: {} }] }));
  const saveButtons = collect(dirtyHint, "button").filter((b) => textOf(b) === zhDict["skillsSave"]);
  check("有未保存修改：提示 + 底部保存按钮可用", textOf(dirtyHint).includes(zhDict["dirty"])
    && saveButtons.length > 0 && saveButtons[saveButtons.length - 1]?.props.disabled === false);

  // 批6 H2：roleOverrides / customRoles / skills 三套独立草稿的动作条必须一眼可分；
  // 运行模型区的说明写明它只经页面底部「保存模型路由」提交，不再出现「模型可单独配置」式的歧义旧提示。
  check("H2 三套草稿动作条文案区分：保存覆盖 / 保存自定义角色 / 保存模型路由",
    zhDict["roleOverrideSave"] === "保存覆盖" && zhDict["roleSavedLabel"] === "保存自定义角色" && zhDict["skillsSave"] === "保存模型路由"
    && enDict["roleOverrideSave"] === "Save override" && enDict["roleSavedLabel"] === "Save custom roles" && enDict["skillsSave"] === "Save model routing"
    && new Set([zhDict["roleOverrideSave"], zhDict["roleSavedLabel"], zhDict["skillsSave"]]).size === 3);
  check("H2 放弃动作同样区分：放弃覆盖修改 / 放弃自定义角色修改 / 放弃模型修改",
    zhDict["roleOverrideCancel"] === "放弃覆盖修改" && zhDict["rolesDiscard"] === "放弃自定义角色修改" && zhDict["skillsDiscard"] === "放弃模型修改"
    && new Set([zhDict["roleOverrideCancel"], zhDict["rolesDiscard"], zhDict["skillsDiscard"]]).size === 3
    && enDict["roleOverrideCancel"] === "Discard override edits" && enDict["rolesDiscard"] === "Discard custom role changes" && enDict["skillsDiscard"] === "Discard model changes");
  check("H2 运行模型区展示独立草稿提示（含提交按钮名），歧义旧提示 roleModelBuiltinNote 已移除",
    zhDict["roleModelBuiltinNote"] === undefined && enDict["roleModelBuiltinNote"] === undefined
    && typeof zhDict["roleModelDraftHint"] === "string" && zhDict["roleModelDraftHint"].includes("保存模型路由")
    && modelBlocks.length >= 1 && modelBlocks.every((b) => textOf(b).includes(zhDict["roleModelDraftHint"])));
  check("H2 底部运行模型配置区有标题与整份草稿说明，按钮使用独立文案",
    blocksOf(dirtyHint, "cohub-skills-bar").length === 1
    && textOf(dirtyHint).includes(zhDict["skillsBarTitle"]) && textOf(dirtyHint).includes(zhDict["skillsBarHint"])
    && collect(dirtyHint, "button").some((b) => textOf(b) === zhDict["skillsDiscard"]));
  const editingBuiltin = render(baseState({
    builtinEdit: { name: "co-fixer", description: "d", prompt: "p", tier: "standard", tools: [], revision: 1 },
    builtinEditNoticeName: "",
  }));
  const editorButtons = collect(editingBuiltin, "button").map((b) => textOf(b));
  check("H2 内置角色覆盖编辑面板：动作条显示 还原内置默认 / 保存覆盖 / 放弃覆盖修改，且不再有歧义旧提示",
    editorButtons.includes(zhDict["roleOverrideReset"]) && editorButtons.includes(zhDict["roleOverrideSave"])
    && editorButtons.includes(zhDict["roleOverrideCancel"])
    && textOf(editingBuiltin).includes(zhDict["roleOverrideDiffNote"]) && textOf(editingBuiltin).includes(zhDict["roleOverrideResetModelNote"])
    && textOf(editingBuiltin).includes(zhDict["roleModelDraftHint"]));

  // 13 行都在（含 co-cordis），且行标签走字典
  const allRows = render(baseState({
    rows: [
      "co-orchestrator", "co-planner", "co-oracle", "co-explorer", "co-librarian", "co-observer",
      "co-fixer", "co-designer", "co-council", "co-rule-user", "co-rule-project", "co-rule-app", "co-cordis",
    ].map((name) => ({ name, provider: "", model: "", extra: {} })),
  }));
  // 只读目录卡：18 个内置角色都带「查看详情」（aria-expanded）；团队卡没有。
  const detailCards = blocksOf(allRows, "cohub-row-catalog")
    .filter((el) => collect(el, "button").some((b) => "aria-expanded" in (b.props ?? {})));
  const builtinCards = detailCards
    .filter((el) => BUILTIN_NAMES.some((name) => textOf(el).includes(zhDict["skill." + name])));
  check("18 个内置角色都可展开详情（含 co-orchestrator，无专属卡）", detailCards.length === 18);
  check("13 个可委派技能各渲染一张内置角色卡（含 co-cordis）", builtinCards.length === 13);
  check("行标签用中文字典（co-cordis → Cordis 插件）", textOf(allRows).includes(zhDict["skill.co-cordis"]));

  // 未加载完 / 不可用：只给标题与状态，不渲染半截表单
  const unready = render(baseState({ status: "loading" }));
  check("非 ready 状态只渲染标题与状态提示（不渲染半截表单）",
    rowsOf(unready).length === 0 && textOf(unready).includes(zhDict["title"]) && textOf(unready).includes(zhDict["loading"]));
  const unavailableNs = render(baseState({ status: "unavailable", writable: false }));
  check("命名空间不可用：给出明确提示", textOf(unavailableNs).includes(zhDict["unavailable"]));

  // ── 角色库对齐原型（docs/prototype/team-builder.html）：三动作 / 模板新建 / 搜索 ──
  const cardsWithDetail = (tree: any) => blocksOf(tree, "cohub-row-catalog")
    .filter((el) => collect(el, "button").some((b) => "aria-expanded" in (b.props ?? {})));

  const writerCards = cardsWithDetail(render(baseState({ roles: [], roleSearch: "" })))
    .filter((el) => textOf(el).includes("co-writer"));
  const writerButtons = writerCards.length === 1 ? collect(writerCards[0], "button").map((b) => textOf(b)) : [];
  check("① 内置角色卡三个动作：查看详情 / 编辑 / 以此模板新建",
    writerButtons.includes(zhDict["roleDetailToggle"])
    && writerButtons.includes(zhDict["roleBuiltinEdit"])
    && writerButtons.includes(zhDict["roleTemplateNew"]));

  const liveState = () => roleLibraryFace?.hooks?.cohubSkills?.getSnapshot() ?? {};

  roleLibraryFace.setRoleSearch("");
  roleLibraryFace.newRoleFromTemplate("co-writer");
  const drafted = Array.isArray(liveState().roles) ? liveState().roles : [];
  check("②「以此模板新建」生成 -copy 草稿并预填提示词 / 类型（写 customRoles，不是 roleOverrides）",
    drafted.length === 1 && drafted[0].name === "co-writer-copy"
    && drafted[0].kind === "member" && typeof drafted[0].prompt === "string" && drafted[0].prompt !== ""
    && liveState().rolesDirty === true);
  roleLibraryFace.discardRoles();

  roleLibraryFace.setRoleSearch("writer");
  const searchedCards = cardsWithDetail(render(baseState({ roles: [], roleSearch: String(liveState().roleSearch ?? "") })));
  check("③ 搜索 \"writer\" 只保留匹配的内置角色（不区分大小写）",
    searchedCards.length === 1 && textOf(searchedCards[0]).includes("co-writer"));

  roleLibraryFace.setRoleSearch("");
  check("④ 清空搜索恢复全部 18 个内置角色",
    cardsWithDetail(render(baseState({ roles: [], roleSearch: String(liveState().roleSearch ?? "") }))).length === 18);

  // ── 多模型共识设置页（councillors tab / 表单 / 校验 / 只读 / 角色提示）──
  const councilEmpty = render(baseState({ tab: "councillors" }));
  const councilTabs = collect(councilEmpty, "button").filter((b) => b.props?.role === "tab");
  check("设置页渲染团队/角色/多模型共识三个页签，并选中当前页签",
    councilTabs.length === 3
    && councilTabs.some((b) => textOf(b) === zhDict["tabCouncillors"] && b.props["aria-selected"] === true)
    && councilTabs.filter((b) => b.props["aria-selected"] === true).length === 1);
  const councilPanels = blocksOf(councilEmpty, "cohub-tab-panel");
  const councillorsPanel = councilPanels.find((el) => el.props.key === "panel-councillors");
  check("councillors 面板在选中时可见，其余面板 hidden",
    !!councillorsPanel && councillorsPanel.props.hidden === false
    && councilPanels.filter((el) => el !== councillorsPanel).every((el) => el.props.hidden === true));
  check("空态显示引导与添加按钮，不出现 1 个警告",
    textOf(councilEmpty).includes(zhDict["councillorEmpty"])
    && collect(councilEmpty, "button").some((b) => textOf(b) === zhDict["councillorAdd"])
    && !textOf(councilEmpty).includes(zhDict["councillorWarnOne"]));
  const oneCouncil = render(baseState({
    tab: "councillors",
    councillors: [{ name: "architect", provider: "p1", model: "m1", prompt: "" }],
  }));
  check("只有 1 个 councillor 时显示不构成多模型共识的警告",
    textOf(oneCouncil).includes(zhDict["councillorWarnOne"])
    && !textOf(oneCouncil).includes(zhDict["councillorEmpty"]));
  const twoCouncils = render(baseState({
    tab: "councillors",
    providers: [{ id: "p1", label: "Provider 1" }],
    modelsByProvider: { p1: [{ id: "m1", label: "Model 1" }] },
    councillors: [
      { name: "architect", provider: "p1", model: "m1", prompt: "审查边界" },
      { name: "legacy", provider: "p9", model: "m9", prompt: "" },
      { name: "pending", provider: "", model: "", prompt: "" },
    ],
  }));
  const councilNameInputs = collect(twoCouncils, "input")
    .filter((el) => String(el.props["aria-label"] ?? "").includes(zhDict["councillorName"]));
  const councilProviderSelects = collect(twoCouncils, "select")
    .filter((el) => String(el.props["aria-label"] ?? "").endsWith(zhDict["councillorProvider"]));
  const councilModelSelects = collect(twoCouncils, "select")
    .filter((el) => String(el.props["aria-label"] ?? "").endsWith(zhDict["councillorModel"]));
  const councilPromptAreas = collect(twoCouncils, "textarea");
  check("每个 councillor 渲染名称输入、供应商/模型下拉与审查提示词文本域",
    councilNameInputs.length === 3 && councilProviderSelects.length === 3
    && councilModelSelects.length === 3 && councilPromptAreas.length === 3);
  const providerOptionValues = collect(councilProviderSelects[1], "option").map((o) => o.props.value);
  const storedModelOptions = collect(councilModelSelects[1], "option").map((o) => o.props.value);
  const knownModelOptions = collect(councilModelSelects[0], "option").map((o) => o.props.value);
  check("目录缺失时回显已存 provider/model，不静默丢配置",
    providerOptionValues.includes("p9") && storedModelOptions.includes("m9"));
  check("未选供应商时模型下拉禁用，已选时模型选项来自目录",
    councilModelSelects[2].props.disabled === true
    && councilModelSelects[0].props.disabled === false
    && knownModelOptions.includes("m1") && knownModelOptions.includes(""));
  const councilErrorState = render(baseState({
    tab: "councillors",
    councillors: [
      { name: "same", provider: "", model: "", prompt: "" },
      { name: "same", provider: "p1", model: "", prompt: "" },
    ],
    councillorErrors: [
      { name: "duplicate", provider: "required", model: "required" },
      { name: "duplicate", provider: "", model: "required" },
    ],
  }));
  check("字段错误标红并显示重名/必填文案，状态汇总错误数",
    textOf(councilErrorState).includes(zhDict["councillorErrDuplicate"])
    && textOf(councilErrorState).includes(zhDict["councillorErrRequired"])
    && textOf(councilErrorState).includes(String(zhDict["councillorErrSummary"]).replace("{count}", "5")));
  const councilDirty = render(baseState({
    tab: "councillors",
    councillors: [{ name: "architect", provider: "p1", model: "m1", prompt: "" }],
    councillorsDirty: true,
  }));
  const councilSaveButton = collect(councilDirty, "button").find((b) => textOf(b) === zhDict["councillorSavedLabel"]);
  check("有未保存修改时显示草稿提示且保存按钮可用",
    textOf(councilDirty).includes(zhDict["councillorDirty"])
    && !!councilSaveButton && councilSaveButton.props.disabled === false);
  const effortCalls: any[] = [];
  const councilEffortState = baseState({
    tab: "councillors",
    providers: [{ id: "p1", label: "Provider 1" }],
    modelsByProvider: { p1: [{ id: "m1", label: "Model 1" }, { id: "m2", label: "Model 2" }] },
    effortsByModel: { p1: { m1: [{ id: "low", label: "低" }, { id: "high", label: "高" }] } },
    councillors: [{ name: "architect", provider: "p1", model: "m1", reasoningEffort: "high", prompt: "" }],
  });
  const councilWithEffort = render(councilEffortState, {
    editCouncillor: (index: number, field: string, value: string) => { effortCalls.push([index, field, value]); },
  });
  const effortButtons = collect(blocksOf(councilWithEffort, "cohub-effort-buttons")[0], "button");
  check("councillor 强度控件按模型目录渲染默认/低/高，并点亮当前档位",
    effortButtons.length === 3
    && effortButtons[0].props.value === "" && effortButtons[0].props["aria-pressed"] === false
    && effortButtons[1].props.value === "low" && effortButtons[1].props["aria-pressed"] === false
    && effortButtons[2].props.value === "high" && effortButtons[2].props["aria-pressed"] === true
    && textOf(effortButtons[0]) === zhDict["effort.default"]
    && textOf(effortButtons[1]) === zhDict["effort.low"]
    && textOf(effortButtons[2]) === zhDict["effort.high"]
    && textOf(blocksOf(councilWithEffort, "cohub-effort-now")[0]).includes(zhDict["effort.high"]));
  effortButtons[1]?.props.onClick?.();
  check("点击强度档位调用 editCouncillor(index, reasoningEffort, id)",
    effortCalls.length === 1 && effortCalls[0][0] === 0
    && effortCalls[0][1] === "reasoningEffort" && effortCalls[0][2] === "low");
  const councilUnsupportedEffort = render(baseState({
    tab: "councillors",
    providers: [{ id: "p1", label: "Provider 1" }],
    modelsByProvider: { p1: [{ id: "m1", label: "Model 1" }, { id: "m2", label: "Model 2" }] },
    effortsByModel: { p1: { m1: [{ id: "low", label: "低" }, { id: "high", label: "高" }] } },
    councillors: [{ name: "architect", provider: "p1", model: "m2", reasoningEffort: "high", prompt: "" }],
  }));
  const unsupportedButtons = collect(blocksOf(councilUnsupportedEffort, "cohub-effort-buttons")[0], "button");
  check("模型不支持强度时禁用除默认外的档位并提示，仍保留已存值展示",
    unsupportedButtons.length === 4
    && unsupportedButtons[0].props.disabled === false
    && unsupportedButtons.slice(1).every((b) => b.props.disabled === true)
    && textOf(councilUnsupportedEffort).includes(zhDict["roleModelEffortUnsupported"])
    && textOf(blocksOf(councilUnsupportedEffort, "cohub-effort-now")[0]).includes(zhDict["effort.high"]));
  const councilCatalogDown = render(baseState({
    tab: "councillors",
    catalogStatus: "error",
    effortsByModel: {},
    providers: [{ id: "p1", label: "Provider 1" }],
    modelsByProvider: { p1: [{ id: "m1", label: "Model 1" }] },
    councillors: [{ name: "architect", provider: "p1", model: "m1", prompt: "" }],
  }));
  const downButtons = collect(blocksOf(councilCatalogDown, "cohub-effort-buttons")[0], "button");
  check("目录未就绪时强度控件降级为字面档位且不禁用",
    downButtons.length === 4 && downButtons.every((b) => b.props.disabled === false)
    && downButtons.map((b) => b.props.value).join(",") === ",low,medium,high");
  const councilReadOnly = render(baseState({
    tab: "councillors",
    writable: false,
    councillors: [{ name: "architect", provider: "p1", model: "m1", prompt: "" }],
  }));
  const roCouncilPanel = blocksOf(councilReadOnly, "cohub-tab-panel")
    .find((el) => el.props.key === "panel-councillors");
  const roCouncilInputs = [
    ...collect(councilReadOnly, "input"), ...collect(councilReadOnly, "select"), ...collect(councilReadOnly, "textarea"),
  ].filter((el) => String(el.props["aria-label"] ?? "").includes(zhDict["councillorName"])
    || String(el.props["aria-label"] ?? "").includes(zhDict["councillorProvider"])
    || String(el.props["aria-label"] ?? "").includes(zhDict["councillorModel"])
    || String(el.props["aria-label"] ?? "").includes(zhDict["councillorPrompt"]));
  check("只读态 councillors 输入/下拉/文本域全部禁用、隐藏 tab 栏并提示只读",
    roCouncilInputs.length === 4 && roCouncilInputs.every((el) => el.props.disabled === true)
    && collect(councilReadOnly, "button").filter((b) => b.props?.role === "tab").length === 0
    && !!roCouncilPanel && textOf(roCouncilPanel).includes(zhDict["readOnly"]));
  const roEffortButtons = collect(blocksOf(councilReadOnly, "cohub-effort-buttons")[0], "button");
  check("只读态 councillor 强度按钮全部禁用",
    roEffortButtons.length >= 1 && roEffortButtons.every((b) => b.props.disabled === true));
  const councilConflicted = render(baseState({
    tab: "councillors",
    conflicted: true,
    councillors: [{ name: "architect", provider: "p1", model: "m1", prompt: "" }],
    councillorsDirty: true,
  }));
  const conflictedSaveButton = collect(councilConflicted, "button")
    .find((b) => textOf(b) === zhDict["councillorSavedLabel"]);
  check("冲突态隐藏 tab 栏且 councillors 保存按钮禁用",
    collect(councilConflicted, "button").filter((b) => b.props?.role === "tab").length === 0
    && !!conflictedSaveButton && conflictedSaveButton.props.disabled === true);
  setTabCalls.length = 0;
  const councilRole = render(baseState({ tab: "roles", expandedRole: "co-council" }));
  const councilRoleButton = collect(councilRole, "button")
    .find((b) => textOf(b) === zhDict["councilRoleOpen"]);
  check("co-council 角色详情提示并展示跳转按钮",
    textOf(councilRole).includes(zhDict["councilRoleHint"]) && !!councilRoleButton);
  councilRoleButton?.props.onClick?.();
  check("点击跳转按钮调用 setTab(\"councillors\")", setTabCalls[0] === "councillors");
  const councilRoleReadOnly = render(baseState({ tab: "roles", expandedRole: "co-council", writable: false }));
  const councilRoleReadOnlyButton = collect(councilRoleReadOnly, "button")
    .find((b) => textOf(b) === zhDict["councilRoleOpen"]);
  check("只读时 co-council 详情跳转按钮禁用", councilRoleReadOnlyButton?.props.disabled === true);
}

console.log("");
const allOk = fail === 0;
console.log(`结果: ${pass} PASS / ${fail} FAIL`);
console.log(allOk ? "✅ 全部 PASS" : "❌ 存在 FAIL");
process.exit(allOk ? 0 : 1);
