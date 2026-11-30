// dsh-cohub/test/preset-persona-prompt.ts —— preset persona 模板的真实插值回归（无需 LLM）
//
// 故障背景（0.13.29 首步 unknown {{cwd}}）：
//   cohub-cordis 的 persona 曾写 `suffix: Your working directory is {{cwd}}.`，prefix 里也带
//   「工作目录 {{cwd}}」。宿主 @deepseek-ai/dsh-system-prompt 的 strict 插值遇到**未注册**的
//   变量会直接抛 `unknown prompt variable "{{cwd}}"`，于是会话首步组装系统提示词即失败。
//   而 cwd 从来不是提示词变量：它由 dsh-working-directory 注册的 **required runtime context**
//   每步按 agent/session 提供，且 `interpolate: false`（字面量不参与插值）。
//
// 本测的做法（不是字符串搜索自证）：
//   ① 从真实 preset 文件读出 persona 的 prefix / suffix（parseMiniYaml，即注册参数的同一来源）；
//   ② 把它们喂给**真实的** @deepseek-ai/dsh-system-prompt，只注册 provider / model 两个变量，
//      真实跑 assemble() + renderPrompt()：
//        - 修复前的模板 → 必须抛 unknown prompt variable "{{cwd}}"（回归锚点）；
//        - 修复后的模板 → 必须成功，且 {{model}} 被真实替换；
//   ③ 再注册一条 required + interpolate:false 的 runtime context（正文故意含字面 {{cwd}}，
//      等价 dsh-working-directory 的行为），并**在真实 assembly 上调用渲染管线**的
//      renderContextSections() / renderContextSnapshot()：不抛错、字面 {{cwd}} 原样保留，
//      证明工作目录本来就由宿主 runtime context 承载、无需 persona 占位符。
//
// 依赖边界：本测**只读仓库内包源** presets/<id>/（preset-runtime 运行时注册的唯一事实源），
//   不读 ~/.dsh/.agent-presets/ 下的兼容副本——那份目录既不参与实际加载，也不该决定 CI 结论。
//
// 用法：bun run build && node test/preset-persona-prompt.ts（node >= 24 类型剥离）
import { Context } from "@deepseek-ai/cordis";
import SystemPrompt, { renderContextSections, renderContextSnapshot, renderPrompt } from "@deepseek-ai/dsh-system-prompt";
import { COHUB_PRESETS_DIR, loadCohubPresetDefs } from "../lib/index.js";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  console.log(`  ${name}: ${cond ? "PASS" : "FAIL"}`);
  if (cond) pass++;
  else fail++;
}

/** 修复前的模板（0.13.29 及更早）：留着当回归锚点，证明旧写法确实会炸。 */
const LEGACY_PREFIX = "你是 cohub 中文智能体编排体系的主调度者（Orchestrator），运行在 DeepSeek Harness 上（{{model}} 模型，工作目录 {{cwd}}）。";
const LEGACY_SUFFIX = "Your working directory is {{cwd}}.";

const MODEL = "deepseek-v4";
const PROVIDER = "deepseek";

/** 用真实 SystemPrompt 装配一次；只注册 provider / model（与宿主事实一致：cwd 从不注册）。 */
async function assembleWith(prefix: string, suffix: string) {
  const root = new Context();
  root.plugin(SystemPrompt, { personaPrefix: prefix, personaSuffix: suffix });
  await new Promise((resolve) => setImmediate(resolve));
  root.systemPrompt.variable("provider", () => PROVIDER);
  root.systemPrompt.variable("model", () => MODEL);
  // 真实宿主行为：dsh-working-directory 注册 required + interpolate:false 的 runtime context，
  // 其正文本身就是工作目录路径（即使含 {{…}} 也按字面保留，不参与插值）。
  root.systemPrompt.context({
    name: "working-directory",
    order: root.systemPrompt.getContextOrder("WORKING_DIRECTORY"),
    required: true,
    interpolate: false,
    text: () => `Working directory: C:\\work\\demo（字面 {{cwd}} 不插值）`,
  });
  try {
    const assembly = await root.systemPrompt.assemble({});
    return { ok: true as const, prompt: renderPrompt(assembly), assembly };
  } catch (error) {
    return { ok: false as const, error: (error as Error).message };
  } finally {
    await root.fiber.dispose();
  }
}

// ── ① 从真实 preset 源读出 persona 模板 ─────────────────────────────────────
console.log("===== ① 真实 preset 的 persona 模板 =====");
const defs: any[] = loadCohubPresetDefs(COHUB_PRESETS_DIR);
const cordis: any = defs.find((def) => def.id === "cohub-cordis");
const persona: any = cordis?.plugins?.find((line: any) => line.id === "persona");
check("cohub-cordis 有 persona 行", persona !== undefined);
const presetPrefix: string = String(persona?.config?.prefix ?? "");
const presetSuffix: string = String(persona?.config?.suffix ?? "");
console.log("  prefix 首行：", JSON.stringify(presetPrefix.split("\n")[0]));

// 白名单：宿主真实注册过的提示词变量只有 provider / model 这一对
// （dsh-system-prompt 的 `unknown prompt variable` 报错会列出 known 变量）。
const referenced = new Set<string>();
for (const text of [presetPrefix, presetSuffix]) {
  for (const match of text.matchAll(/\{\{([a-z][a-z0-9_]*)\}\}/g)) referenced.add(match[1]!);
}
console.log("  persona 模板引用的变量：", JSON.stringify([...referenced]));
check("prefix 不再引用 {{cwd}}", !presetPrefix.includes("{{cwd}}"));
check("suffix 不再引用 {{cwd}}（或已整段删除）", !presetSuffix.includes("{{cwd}}"));
check("prefix 只引用宿主已注册的变量（provider / model）",
  [...referenced].every((name) => name === "provider" || name === "model"));
check("prefix 仍保留 {{model}}（模型注入未被误删）", presetPrefix.includes("{{model}}"));
check("prefix 不再残留工作目录短语", !/工作目录/.test(presetPrefix));
check("suffix 不含工作目录英文短语", !/working directory/i.test(presetSuffix));

// ── ② 真实 SDK 插值：修复前必须抛 unknown，修复后必须成功 ──────────────────
console.log("===== ② 真实 dsh-system-prompt 插值 =====");
const legacy = await assembleWith(LEGACY_PREFIX, LEGACY_SUFFIX);
check("修复前的模板 → assembly 抛错", legacy.ok === false);
check(
  "抛出的正是 unknown prompt variable \"{{cwd}}\"",
  legacy.ok === false && /unknown prompt variable "\{\{cwd\}\}"/.test(legacy.error),
);
console.log("  修复前错误原文：", legacy.ok === false ? legacy.error : "(未抛错)");

const fixed = await assembleWith(presetPrefix, presetSuffix);
check("修复后的模板 → assembly 成功", fixed.ok === true);
if (fixed.ok) {
  check("{{model}} 被真实替换成当前 model", fixed.prompt.includes(MODEL) && !fixed.prompt.includes("{{model}}"));
  check("渲染结果里没有未解析的 {{…}} 占位符", !fixed.prompt.includes("{{"));
  check("persona 前缀正文已被注入", fixed.prompt.includes("主调度者") || fixed.prompt.includes("Orchestrator"));
} else {
  console.log("  修复后错误原文：", fixed.error);
  check("{{model}} 被真实替换成当前 model", false);
  check("渲染结果里没有未解析的 {{…}} 占位符", false);
  check("persona 前缀正文已被注入", false);
}

// ── ③ 工作目录由 required runtime context 承担（persona 不应重复占位） ──────
console.log("===== ③ 工作目录由 runtime context 提供 =====");
const withRuntimeContext = await assembleWith(presetPrefix, presetSuffix);
check("含 required runtime context 时仍能装配（不因字面 {{cwd}} 抛错）", withRuntimeContext.ok === true);
if (withRuntimeContext.ok) {
  // 用 SDK 真实导出的渲染管线（不是自己拼字符串）：宿主就是这样把 contexts 交给模型的。
  let sections: { name: string; text: string }[] = [];
  let snapshot = "";
  let renderError: string | null = null;
  try {
    sections = renderContextSections(withRuntimeContext.assembly);
    snapshot = renderContextSnapshot(withRuntimeContext.assembly);
  } catch (error) {
    renderError = (error as Error).message;
  }
  check("renderContextSections / renderContextSnapshot 不抛错（interpolate:false 不做变量解析）", renderError === null);
  if (renderError !== null) console.log("  渲染错误原文：", renderError);

  const workingSection = sections.find((entry) => entry.name === "working-directory");
  check("渲染结果里含 working-directory 这一条 context", workingSection !== undefined);
  check("该条 context 的字面 {{cwd}} 原样保留（interpolate:false，未被当变量解析）",
    (workingSection?.text ?? "").includes("{{cwd}}"));
  check("该条 context 带真实工作目录路径", /Working directory: C:\\work\\demo/.test(workingSection?.text ?? ""));
  check("快照正文同样保留字面 {{cwd}}", snapshot.includes("{{cwd}}"));
  check("快照带 Current runtime context 抬头", snapshot.includes("Current runtime context"));
} else {
  console.log("  装配错误原文：", withRuntimeContext.error);
  for (const name of [
    "renderContextSections / renderContextSnapshot 不抛错（interpolate:false 不做变量解析）",
    "渲染结果里含 working-directory 这一条 context",
    "该条 context 的字面 {{cwd}} 原样保留（interpolate:false，未被当变量解析）",
    "该条 context 带真实工作目录路径",
    "快照正文同样保留字面 {{cwd}}",
    "快照带 Current runtime context 抬头",
  ]) check(name, false);
}

// ④ 组已按审查意见删除：生产真实加载只读**包内** presets/（preset-runtime 运行时注册），
//    ~/.dsh/.agent-presets/<id>/ 只是兼容外部工具的目录副本，不参与加载。把它写进断言会让
//    回归依赖本机遗留文件（CI 上不存在，本机残留旧模板则误报），因此本测只认仓库内包源。

console.log("");
console.log(`=== preset-persona-prompt：PASS ${pass}，FAIL ${fail} ===`);
if (fail > 0) process.exit(1);
