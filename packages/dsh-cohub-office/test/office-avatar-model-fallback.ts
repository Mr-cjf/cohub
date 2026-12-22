// test/office-avatar-model-fallback.ts —— 「Gemini 工位没有形象」原失败输入的回归测试
// 用法：node --no-warnings test/office-avatar-model-fallback.ts（test:all 自动收集）
//
// 现场：角色 `co-fixer` 保存的配置是 guiyi / gemini-3.1-pro，但该工位跑过一次之后，
// run.model 只有 inherited-unresolved（provider 有、id 没有：路由 provider 未注册或本次未交出 model），
// 旧实现 `model = primary ? primary.model : 配置` 让「本次未解析」直接覆盖了「用户明确保存的角色模型」，
// 于是 officeModelFamily 拿到无 id 的 inherited-unresolved → neutral，Gemini 猫娘被画成 ◇。
//
// 本测试把同一条链路跑在**真实 OfficeView / 真实 OfficeAvatar** 上（不只看静态正则）：
//   ① OfficeView 工位：inherited-unresolved + 配置 gemini-3.1-pro → img src = /assets/gemini.png，family=prism；
//   ② 同一工位的模型文本仍然诚实（“模型未知”），不把未解析谎报成已解析；
//   ③ 没有 run（纯配置预览）/ 没有 source 的旧记录 / 大小写与空白 / 常用 Gemini 别名都能出图；
//   ④ 运行态 activation 的确定 id 优先于配置；两侧都无 id 或家族冲突时仍 neutral；
//   ⑤ 原画加载失败给出带家族名的文本提示（不默默 neutral）。
import { readFileSync } from "node:fs";
import { join } from "node:path";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) { pass++; console.log("  PASS " + name); }
  else { fail++; console.error("  FAIL " + name + (detail ? " · " + detail : "")); }
}

type VNode = { type: any; props: Record<string, any>; children: any[] };
function makeReact(capture?: { sets: string[] }) {
  return {
    createElement: (type: any, props: any, ...children: any[]): VNode => ({ type, props: props ?? {}, children }),
    useState: (init: any) => {
      const set = (next: any) => { if (capture) capture.sets.push(String(typeof next === "function" ? next(init) : next)); };
      return [init, set];
    },
    useEffect: (fn: any) => { try { const cleanup = fn(); return typeof cleanup === "function" ? cleanup : undefined; } catch { return undefined; } },
    useRef: (value: any) => ({ current: value }),
    useMemo: (fn: any) => { try { return fn(); } catch { return undefined; } },
    useCallback: (fn: any) => fn,
  };
}

// ── 加载真实客户端源（与 test/office-client-bridge.ts 同一套加载方式）──
const src = readFileSync(join(process.cwd(), "src", "client", "index.js"), "utf8");
let captured: { factory?: (req: (id: string) => unknown) => any } | null = null;
(globalThis as any).window = {
  __ModuleLoader__: { load: (spec: any) => { captured = spec; } },
  addEventListener() {}, removeEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};
(globalThis as any).document = { hidden: false, addEventListener() {}, removeEventListener() {} };
new Function(src)();
const factory = (captured as any).factory as (req: (id: string) => unknown) => any;

const mod = factory((id: string) => {
  if (id === "react") return makeReact();
  throw new Error("client 模块不应 require 其它模块：" + id);
});
const internals = mod.__internals;
const OfficeView = internals.OfficeView as (props: any) => VNode;
const OfficeAvatar = internals.OfficeAvatar as (props: any) => VNode;
const officeModelFamily = internals.officeModelFamily as (model: any) => string;
const officeAvatarModel = internals.officeAvatarModel as (run: any, configured: any) => any;
const officeConfiguredModel = internals.officeConfiguredModel as (skills: any, role: string) => any;

const ROOT = "root-1";
const TEAM = "t-gemini";
const ROLE = "co-fixer";
// 用户现场配置：guiyi / gemini-3.1-pro（provider 是聚合网关，模型 id 才是身份）
const savedModelRows = [{ name: ROLE, provider: "guiyi", model: "gemini-3.1-pro" }];
const skills = {
  savedTeams: [{ id: TEAM, name: "Gemini 团队", lead: ROLE, members: [ROLE] }],
  savedRoles: [], savedOverrides: [], savedModelRows,
};

function walk(node: any, visit: (n: any) => void): void {
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return; }
  if (!node || typeof node !== "object") return;
  visit(node);
  // stub 的 createElement 不渲染函数组件：这里手动展开，才能断言到真实的 OfficeAvatar 子树。
  if (typeof node.type === "function") {
    let rendered: any = null;
    try { rendered = node.type(node.props); } catch { rendered = null; }
    walk(rendered, visit);
  }
  for (const child of Array.isArray(node.children) ? node.children : []) walk(child, visit);
}
function renderView(state: Record<string, unknown>, rows: any[] = savedModelRows): VNode {
  return OfficeView({
    t: (k: string) => k,
    state: Object.assign({
      status: "ready", rootSessionId: ROOT, snapshot: null, selectedTeamId: TEAM,
      selectedRole: ROLE, refreshing: false, roots: [], error: "",
    }, state),
    skills: Object.assign({}, skills, { savedModelRows: rows }),
    closeOffice() {}, refresh() {}, selectTeam() {}, selectRole() {}, selectRoot() {},
  });
}
function snapshot(runs: any[]) {
  return { version: 1, updatedAt: 1, scope: { rootSessionId: ROOT }, runs };
}
function officeRun(model: any, extra: Record<string, unknown> = {}) {
  return Object.assign({
    id: "run-1", rootSessionId: ROOT, teamId: TEAM, role: ROLE,
    task: "修 Gemini 形象", status: "running", startedAt: 1, model,
  }, extra);
}
/** 工位（data-office-art=角色名）里的原画 <img> 与 slot 节点。 */
function seatSlot(tree: VNode, seatKey = ROLE): any {
  // C阶段原画只留在详情；模型来源/路由/neutral断言原样保留。
  if (!seatKey.startsWith("detail-")) seatKey = "detail-" + seatKey;
  let found: any = null;
  walk(tree, (n) => {
    if (found === null && n.props && n.props["data-office-art"] === seatKey && n.props["data-layer"] === "model-base") found = n;
  });
  return found;
}
function firstText(node: any): string {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  const kids = Array.isArray(node.children) ? node.children : [];
  return kids.map(firstText).join("");
}
function modelTexts(tree: VNode): string[] {
  const out: string[] = [];
  walk(tree, (n) => {
    if (n.props && (n.props.className === "cohub-office-person-model" || n.props.className === "cohub-office-run-model")) out.push(firstText(n));
    // 等距工位使用紧凑标签，模型来源保留在人物/工位的原生 tooltip 与详情中。
    if (n.props && typeof n.props.title === "string" && n.props.title.includes("模型：")) out.push(n.props.title);
  });
  return out;
}

// ── ① 原失败输入：工位跑过、run.model 继承未解析、配置是 gemini ────────────
console.log("[1] 原失败输入：inherited-unresolved 运行时 + 已保存 Gemini 配置");
{
  const tree = renderView({ snapshot: snapshot([officeRun({ source: "inherited-unresolved", inference: "unknown", provider: "guiyi" })]) });
  const slot = seatSlot(tree);
  check("工位有原画 slot（不是整块中性）", !!slot);
  check("data-family = prism", !!slot && slot.props["data-family"] === "prism", String(slot && slot.props["data-family"]));
  const img = slot && slot.children[0].children[0];
  check("工位 <img> 指向正式 Gemini 原画路由", !!img && img.type === "img" && img.props.src === "/api/cohub/office/assets/gemini.png",
    String(img && img.props && img.props.src));
  check("原画 alt 写明 Gemini 猫娘", !!img && String(img.props.alt).indexOf("Gemini 猫娘") >= 0, String(img && img.props && img.props.alt));
  check("模型文本仍诚实标注未解析（不谎报已解析）", modelTexts(tree).some((text) => /模型(?:：)?未知/.test(text) && text.includes("继承未解析")), JSON.stringify(modelTexts(tree)));
}

// ── ② 纯配置预览（没有任何 run）────────────────────────────────────────
console.log("[2] 没有 run：配置预览也出图");
{
  const tree = renderView({ snapshot: null });
  const slot = seatSlot(tree);
  check("配置 gemini-3.1-pro → prism 原画", !!slot && slot.props["data-family"] === "prism" && slot.children[0].children[0].props.src === "/api/cohub/office/assets/gemini.png");
}

// ── ③ 旧记录 / 大写 / 空白 / 常用 Gemini 别名 ────────────────────────────
console.log("[3] 来源缺失与常用别名");
{
  const noSource = renderView({ snapshot: snapshot([officeRun({ provider: "guiyi", id: "gemini-3.1-pro" })]) });
  check("无 source 的旧记录 + gemini id → prism", !!seatSlot(noSource) && seatSlot(noSource).props["data-family"] === "prism");
  const aliases: Array<[string, string]> = [
    ["gemini-3.1-pro", "prism"], ["gemini-3-pro", "prism"], ["gemini-3.1-pro-preview", "prism"],
    ["google/gemini-3-pro", "prism"], ["gu yi/gemini-3.1-pro", "prism"], ["gemini3.1-pro", "prism"],
    ["GEMINI-3-PRO", "prism"], ["gemini 3.1 pro", "prism"],
    ["deepseek-v4.1-flash", "tide"], ["gpt-6.1-sol", "orbit"], ["glm-5.3-flash", "jade"],
    ["", "neutral"], ["mystery-model", "neutral"], ["deepseek-gpt", "neutral"], ["geminifoo", "neutral"],
  ];
  for (const [id, want] of aliases) {
    check("family(" + (id || "空") + ") = " + want,
      officeModelFamily({ source: "activation", inference: "unknown", provider: "guiyi", id }) === want,
      officeModelFamily({ source: "activation", inference: "unknown", provider: "guiyi", id }));
  }
  // configuration 来源（配置预览）同样识别别名
  check("configuration + gemini3.1-pro → prism", officeModelFamily({ source: "configuration", id: "gemini3.1-pro" }) === "prism");
}

// ── ④ 证据优先级：运行态确定 id 优先，两侧都无 id 才 neutral ────────────────
console.log("[4] officeAvatarModel 证据优先级");
{
  const runGemini = { source: "activation", inference: "unknown", id: "gemini-3-pro" };
  check("activation 确定 id 直接用运行时证据", officeAvatarModel(runGemini, { source: "configuration", id: "deepseek-v4.1-flash" }) === runGemini);
  check("inherited 未解析时回落配置 id", officeAvatarModel({ source: "inherited-unresolved", inference: "unknown" }, { source: "configuration", id: "gemini-3.1-pro" }).id === "gemini-3.1-pro");
  check("两侧都无 id → 仍是未解析（neutral 由 officeModelFamily 兜住）",
    officeModelFamily(officeAvatarModel({ source: "inherited-unresolved", inference: "unknown" }, { source: "configuration" })) === "neutral");
  check("配置名带空白/大写仍命中",
    officeConfiguredModel({ savedModelRows: [{ name: "  CO-FIXER ", provider: " guiyi ", model: " gemini-3.1-pro " }] }, "co-fixer").id === "gemini-3.1-pro");
  check("配置无 model 字段时不编造 id", officeConfiguredModel({ savedModelRows: [{ name: ROLE, provider: "guiyi" }] }, ROLE).id === undefined);
  const neutralView = renderView({ snapshot: snapshot([officeRun({ source: "inherited-unresolved", inference: "unknown" })]) }, []);
  check("未解析 + 完全没有配置 → 中性占位（不借用已知形象）", !!seatSlot(neutralView) && seatSlot(neutralView).props["data-family"] === "neutral"
    && String(seatSlot(neutralView).children[0].props.className).indexOf("cohub-office-neutral") >= 0);
}

// ── ⑤ 详情面板同样出图 ────────────────────────────────────────────────
console.log("[5] 详情面板");
{
  const tree = renderView({ snapshot: null, selectedRole: ROLE });
  const slot = seatSlot(tree, "detail-" + ROLE);
  check("详情原画 = Gemini", !!slot && slot.children[0].children[0].props.src === "/api/cohub/office/assets/gemini.png", String(slot && slot.children[0] && slot.children[0].children[0].props.src));
}

// ── ⑥ 资源加载失败：带家族名的文本提示（不默默 neutral）─────────────────────
console.log("[6] 原画加载失败提示");
{
  const capture = { sets: [] as string[] };
  const modCapture = factory((id: string) => {
    if (id === "react") return makeReact(capture);
    throw new Error("client 模块不应 require 其它模块：" + id);
  });
  const avatar = modCapture.__internals.OfficeAvatar({ family: "prism", outfit: "artist", action: "idle" }) as VNode;
  const img = avatar.children[0].children[0].children[0];
  check("prism 原画 img 的 src 是正式路由", img.props.src === "/api/cohub/office/assets/gemini.png");
  img.props.onError();
  check("加载失败提示写明 Gemini 猫娘（不是空白）", capture.sets.some((text) => text === "Gemini 猫娘原画资源不可用"), JSON.stringify(capture.sets));
  img.props.onLoad({ currentTarget: { naturalWidth: 0 } });
  check("解码失败提示写明 Gemini 猫娘", capture.sets.some((text) => text === "Gemini 猫娘原画解码失败"), JSON.stringify(capture.sets));
  const unknown = modCapture.__internals.OfficeAvatar({ family: "neutral", outfit: "artist", action: "idle" }) as VNode;
  check("无原画家族仍给中性说明", firstText(unknown).indexOf("暂无对应原画") >= 0, firstText(unknown));
  const duty = avatar.children[1];
  check("职责配件仍是独立外层（不抢原画层）", duty.props["data-layer"] === "duty-tool");
}

console.log((fail === 0 ? "\nOK" : "\nFAILED") + " office-avatar-model-fallback: " + pass + " pass, " + fail + " fail");
if (fail > 0) process.exit(1);
