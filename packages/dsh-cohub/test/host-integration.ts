// dsh-port/test/host-integration.ts —— DSH 0.2 宿主集成门禁（真实 Loader / SettingsForms / subagents / app-boot preflight）
// 用法：node test/host-integration.ts（node >= 24 类型剥离）
// 前置：已 bun run build（lib/ 为 0.2 语义产物），node_modules 对齐宿主 cordis 4.1.0 / schemastery 3.19.0。
//
// 分层说明（真实组件 + stub 边界标注，不冒称完整宿主）：
//   ✓ 真实层：cordis-plugin-loader 真实 Loader + 真实 Include 树（mountRootInclude 官方 API）；
//     cohub 插件行真实挂载（entry.fiber.runtime.Config = 本包 Config）；真实 entry.update({config})
//     → Loader 私有 _commitVolatile 提交 volatile 引用 → get() 见新值；真实已注册 delegate_batch 工具
//     （tools.get("delegate_batch")）下一 execute 见新值；真实 dsh-settings SettingsForms.describe()
//     投影真实 volatile 表单（schema/value 可读）；真实 dsh-subagent SubagentRuntime + 注册
//     可控 in-memory provider（capabilities 真实校验，start/result/dispose 真实链路）；
//     mid-flight 取消：start 已发布后由真实 signal abort 驱动受控 result settle（stopReason=
//     aborted 传播，非仅断言 signal.aborted），并验证 dispose 资源清理；delegate 内核 execution
//     的取消链（父 exec.signal → run.result 停止 → 结构化 cause）；
//     app-boot evaluatePluginCompatibility 官方 helper 真实执行 peer 核验。
//   ✗ 边界（stub / 未覆盖，注释标注）：profileContext/configEditor 为内存最小边界（指向临时目录，
//     不加载真实 HOME，不触发旧 settings.yaml 迁移；configEditor 用官方 ConfigEditor 服务但 profile
//     patch 文件为临时空档）；subagent 模型 transport 用 in-memory provider stub（不启动真实进程
//     /LLM provider）；preset composition 用 app-boot composeEntries 静态组合（不真实挂载——
//     dsh-persona/dsh-tool-fs 等宿主包不在本包 node_modules，无法离线真实挂载）。
import { Context } from "@deepseek-ai/cordis";
import Loader from "@deepseek-ai/cordis-plugin-loader";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import SkillRegistry from "@deepseek-ai/dsh-skill";
import ToolRuntime from "@deepseek-ai/dsh-tools";
import SubagentRuntime from "@deepseek-ai/dsh-subagent";
// 0.16.0：delegate 单发工具已从工具面移除；取消链用例改为直接驱动内部 createDelegateTool（测试夹具）。
import { createDelegateTool } from "../src/delegate.ts";
import SessionProjectionRegistry from "@deepseek-ai/dsh-session-projection";
import LlmRuntime from "@deepseek-ai/dsh-llm";
// 0.2.2-rc.1 服务注入图：SubagentRuntime.inject = ["workingDirectory","sessionProjections"]，
// 而 WorkingDirectoryService.inject = ["fs","sessionProjections","systemPrompt"]。
// 宿主真实栈必须显式挂 fs / workingDirectory，否则 SubagentRuntime fiber 停在 state=0，
// ctx.subagents 永远 undefined（本文件此前 buildHost 缺这两层）。
import FileSystem from "@deepseek-ai/dsh-fs";
import WorkingDirectory from "@deepseek-ai/dsh-working-directory";
// 0.2.2-rc.1：SubagentRuntime 的 manager 由 `ctx.inject(["agents"], ...)` 建立，
// startActivation 共用 `ctx.agents.get(parent.id) === parent` 做「精确活父」授权，
// WorkingDirectoryService.ensure() 又要 `ctx.fs.resolve/stat` 与真实 Session。
// 故宿主栈必须再有 agents 服务与一个可用的 fs 后端，否则 delegate 工具无法真正 spawn。
import AgentRegistry from "@deepseek-ai/dsh-agent";
import { Session } from "@deepseek-ai/dsh-session";
import { normalize, resolve as resolvePath } from "node:path";
import { makeToolRunContext, makeSessionId, makeSubagentRun, makeStubFs } from "./types/test-stubs.ts";
import { failureAbortedText } from "../src/delegate-failure.ts";
import { stripDeliverableReceipts } from "./helpers/deliverable.ts";
import { buildPresetPatchDeclarations } from "../src/preset-install.ts";
import { createBackgroundJobsFixture } from "./helpers/background-batch.ts";

/**
 * 最小 fs 后端（测试边界，明确标注）：dsh-fs 的 FileSystem 是抽象 seam，
 * resolve/stat/processPath 由具体后端（dsh-fs-local / fs-sandbox）实现，二者不在本包
 * node_modules。这里给一个「永远把路径当已存在目录」的内存实现，只为让
 * WorkingDirectoryService.ensure() 走通（它要 fs.resolve + fs.stat 才能返回 cwd）。
 * 不读写真实文件、不触达沙箱策略——与「真实 fs 后端」的差别仅此三点。
 */
// C5：FileSystem 的 16 个抽象成员由 test/types/test-stubs.ts 的 StubFileSystem 统一实现
// （内存真实读写）。未知路径的 stat 仍返回 directory，故 WorkingDirectoryService.ensure()
// 取 cwd 的语义与改造前逐字段一致。
class MemoryFs extends makeStubFs() {}
import ConfigEditor from "@deepseek-ai/dsh-config-editor";
import SettingsForms from "@deepseek-ai/dsh-settings";
import { mountRootInclude, evaluatePluginCompatibility, getDshRuntimeVersion } from "@deepseek-ai/dsh-app-boot";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}

// 临时隔离环境：TestPath 父 + 测试自身 cleanup；不读真实 HOME / 用户 profile
const tmp = mkdtempSync(join(tmpdir(), "cohub-host-"));
const home = join(tmp, "home");
const profileDir = join(home, "profiles", "host-fixture");
mkdirSync(profileDir, { recursive: true });
writeFileSync(join(profileDir, "package.json"), JSON.stringify({ name: "host-fixture-profile" }));
const patchPath = join(profileDir, "cordis.patch.yml");
if (!existsSync(patchPath)) writeFileSync(patchPath, "[]\n");
const cordisPath = join(tmp, "cordis.yml");
writeFileSync(cordisPath, [
  "- id: cohub",
  `  name: '${pathToFileURL(join(process.cwd(), "lib", "index.js")).href}'`,
  "  config:",
  "    installPresets: false",
  "    councillors: []",
  "    skills: [{ name: co-fixer, provider: p1, model: m1 }]",
  "    schedule: { maxParallelBatch: 5, wallClockBudgetMs: 600000 }",
].join("\n"));
// DSH_HOME 隔离：env-signatures 等宿主路径能力全部指向临时 home
process.env.DSH_HOME = home;
process.env.DSH_PROFILE = "host-fixture";

// 内存 profileContext（app-boot 宿主事实的测试最小边界；dir/patchPath/home 均在临时目录）
const profileContext = {
  name: "host-fixture",
  dir: profileDir,
  patchPath,
  installAnchor: "host-fixture",
  cwd: process.cwd(),
  home,
  startedBundles: [],
  overlays: [],
  telemetryDisabledEnv: undefined,
};

async function buildHost() {
  const root = new Context();
  const baseUrl = pathToFileURL(join(process.cwd(), "test")).href + "/";
  root.provide("profileContext", profileContext);
  root.plugin(Loader, { baseUrl });
  root.plugin(SystemPrompt);
  root.plugin(ToolRuntime);
  root.plugin(SkillRegistry);
  // 0.2.2-rc.1 服务注入图（实测）：
  //   WorkingDirectoryService.inject = ["fs","sessionProjections","systemPrompt"]
  //   SubagentRuntime.inject        = ["workingDirectory","sessionProjections"]，
  //   且其 manager 由 ctx.inject(["agents"], …) 建立（dsh-subagent lib/index.js:3009-3022），
  //   startActivation 用 ctx.agents.get(parent.id) === parent 做「精确活父」授权。
  // 缺 fs / workingDirectory → SubagentRuntime fiber 停在 state=0，root.subagents 恒 undefined；
  // 缺 agents → manager 为空，delegate 的 spawn 抛 CONTINUATION_UNAVAILABLE。
  // 故顺序必须是 fs → workingDirectory → agents → subagents。
  root.plugin(MemoryFs);
  root.plugin(WorkingDirectory, { defaultDirectory: process.cwd() });
  root.plugin(AgentRegistry);
  root.plugin(SubagentRuntime);
  root.plugin(SessionProjectionRegistry);
  root.plugin(LlmRuntime);
  await new Promise(r => setImmediate(r));
  await root.loader.await?.();
  new ConfigEditor(root);
  new SettingsForms(root);
  await new Promise(r => setImmediate(r));
  return root;
}

/**
 * 注册一个「精确活父」Agent（delegate 的 exec.agent 必须能在 ctx.agents 里按 id 找回同一对象，
 * 否则 dsh-subagent 段会以 UNAUTHORIZED 拒绝建子代理）。
 * 用官方 Session.create 造 header（version/id/cwd/isSeeded 由它校验并冻结），
 * agent 本体是测试桩：只需要 id / session / ctx.fiber.assertActive / inject。
 */
async function registerParentAgent(root: any, id: string) {
  const agents = root.get("agents");
  const session = Session.create(makeSessionId(id));
  const agent: any = {
    id,
    session,
    ctx: { fiber: { assertActive() {} }, on() {}, effect() {} },
    inject() {},
  };
  agents.register(agent);
  await new Promise(r => setImmediate(r));
  return agent;
}

// ── 层 1：真实 Loader 挂载 cohub 行 + entry.update({config}) volatile 提交 → get() 见新值 ──
{
  console.log("===== 层 1：真实 Loader entry.update volatile 提交 =====");
  const root = await buildHost();
  const includeEntry = await mountRootInclude(root, cordisPath, [], undefined, "host");
  check("官方 mountRootInclude 创建 include 行", !!includeEntry && includeEntry.options?.id === "include");
  await root.loader.await();
  const entry = [...root.loader.entries()].find(e => e.options.id === "cohub");
  check("cohub 行真实挂载（fiber active）", entry?.fiber?.state === 2);
  check("entry.fiber.runtime.Config = 本包 Config", !!(entry?.fiber?.runtime?.Config));
  // C7：entries().find 的结果需显式收窄；C8：effectiveConfig 是 unknown，桩内按 any 读字段
  if (!entry) throw new Error("host 层 1：cohub entry 未挂载（loader.entries() 无 id=cohub）");
  const cfg: any = entry.fiber?.effectiveConfig;
  // cordis 4.1.0 双观测点（都真实，互不替代）：
  //   entry.fiber.config          —— 本次已解析的普通值（cfg.skills 是普通 Array）；
  //   entry.fiber.effectiveConfig —— apply() 实际收到的**那一份**已解析 config
  //     （cordis lib/index.js:359-360 `const config = this.resolveConfig(this.config); this._effectiveConfig = config;`
  //      → 随后 `new runtime.callback(this.ctx, config)` 即传入插件）。
  // volatile 提交走 loader `_commitVolatile`：`volatileEntries(fiber.effectiveConfig)` 取 ref，
  // `updateVolatile(ref, source)` 原地写值（loader lib/index.js:528/546）。因此断言读
  // effectiveConfig.<field>.get() 就是读「插件 apply 侧持有的同一引用」，语义与 3.18 时代
  // entry.fiber.config.<field>.get() 完全一致，且此处不等价于放宽。
  const rawCfg = entry?.fiber?.config;
  check("初始 skills = cordis.yml 配置的 1 条路由",
    Array.isArray(cfg?.skills?.get?.()) && cfg.skills.get().length === 1 && cfg.skills.get()[0].name === "co-fixer"
    // 同时确认 cordis 4.1.0 的 config 语义：普通入口拿到的是已解析数组（不是 .get() 引用）
    && Array.isArray(rawCfg?.skills) && typeof (rawCfg?.skills as any)?.get === "undefined"
    && rawCfg.skills.length === 1 && rawCfg.skills[0].name === "co-fixer");
  // 缺省 maxParallelBatch 已改为 Number.POSITIVE_INFINITY；此处读的是 cordis.yml 显式写的 5，不是缺省值。
  check("初始 schedule 显式配置 batch=5（来自 cordis.yml，非缺省值）", cfg?.schedule?.get?.()?.maxParallelBatch === 5);
  check("初始 councillors 为空数组（来自 cordis.yml）",
    Array.isArray(cfg?.councillors?.get?.()) && cfg.councillors.get().length === 0);

  // 真实 entry.update({config})：Loader._commitVolatile 提交 volatile-only 变更（官方实际 API）
  await entry.update({ config: {
    installPresets: false,
    councillors: [{ name: "expert1", provider: "p1", model: "m1", reasoningEffort: "high" }],
    skills: [{ name: "co-fixer", provider: "p1", model: "m1" }, { name: "co-explorer", provider: "p2" }],
    schedule: { maxParallelBatch: 5, wallClockBudgetMs: 111_000 },
    delegateRetry: { maxRetries: 1, retryDelayMs: 1 },
  } });
  check("volatile 提交后 skills.get() 见 2 条路由", cfg?.skills?.get?.()?.length === 2 && cfg.skills.get()[1].name === "co-explorer");
  check("volatile 提交后 councillors.get() 见 1 个 councillor",
    cfg?.councillors?.get?.()?.length === 1 && cfg.councillors.get()[0].name === "expert1"
    && cfg.councillors.get()[0].provider === "p1" && cfg.councillors.get()[0].model === "m1"
    && cfg.councillors.get()[0].reasoningEffort === "high");
  check("volatile 提交后 schedule.get() batch=5", cfg?.schedule?.get?.()?.maxParallelBatch === 5);
  check("volatile 提交后 schedule.get() wall=111000", cfg?.schedule?.get?.()?.wallClockBudgetMs === 111_000);
  check("volatile 提交后 delegateRetry.get() maxRetries=1", cfg?.delegateRetry?.get?.()?.maxRetries === 1);
  await root.fiber.dispose();
}

// ── 层 2：真实已注册 delegate 工具，entry.update 后下一 execute 见新值 ──
{
  console.log("===== 层 2：真实 delegate 工具下一 execute 见 volatile 新值 =====");
  const root = await buildHost();
  // 公开工具固定后台：jobs 用契约桩经真实 cordis root.provide 注入（插件 ctx.get("jobs") 可解析）
  const backgroundJobs = createBackgroundJobsFixture();
  backgroundJobs.attachToHost(root);
  const calls: any[] = [];
  // logger spy：捕获 delegate 每次 execute 打印的生效调度参数（验证下次 execute 读取的是新值）
  const logs: string[] = [];
  (root.logger as any).info = (...a: any[]) => logs.push(a.map(String).join(" "));
  // 注册可控 in-memory subagent provider（真实 SubagentRuntime 服务；capabilities 真实校验；
  // 模型 transport 为 stub——不启动真实进程/LLM，仅验证 delegate→start 的转发与结果链路）
  root.subagents.registerProvider({
    name: "spawn",
    // agentPreset: true 是必需的——0.2.2-rc.1 的 assertCapabilities 对「请求带 agentPreset 但
    // provider 未声明该能力」会直接拒绝（dsh-subagent lib/index.js:3327），测试 provider 必须
    // 如实声明，否则 delegate 会走 preset fail-soft 降级（那是环境缺陷，不是被测语义）。
    capabilities: { agentOptions: true, outputSchema: true, depthLimit: true, agentPreset: true },
    inheritsParentContext: false,
    async start(request: any) {
      calls.push({ label: request.label, agentOptions: request.agentOptions, promptHead: String(request.prompt?.[0]?.text ?? "").slice(0, 30), aborted: request.signal?.aborted === true });
      return makeSubagentRun("child-" + calls.length, Promise.resolve({ output: [{ type: "text", text: "ok-child" }], stopReason: "completed" }));
    },
  });
  await mountRootInclude(root, cordisPath, [], undefined, "host");
  await root.loader.await();
  // delegate_batch 的 exec.agent 必须是 ctx.agents 里的「精确活父」：0.2.2-rc.1 的
  // SubagentRuntime.startActivation 用 `ctx.agents.get(parent.id) === parent` 授权建子代理
  // （dsh-subagent lib/index.js:3060），传一个临时对象会被 UNAUTHORIZED 拒绝。
  const parentAgent = await registerParentAgent(root, "parent-1");
  const entry = [...root.loader.entries()].find(e => e.options.id === "cohub");
  if (!entry) throw new Error("host 层 2：cohub entry 未挂载");
  const batch = root.tools.get("delegate_batch");
  check("delegate_batch 工具已注册（tools.get）", !!batch);
  check("delegate 单发工具未注册（0.16.0 移除）", root.tools.get("delegate") === undefined);
  if (!batch) throw new Error("delegate_batch 工具未注册（tools.get 返回 undefined）");

  const submitted1 = await backgroundJobs.submit(
    batch,
    { tasks: [{ id: "t1", skill: "co-fixer", prompt: "任务甲" }] },
    makeToolRunContext({ agent: parentAgent, signal: new AbortController().signal }),
  );
  // 公开工具固定后台：execute 只返回提交回执 + jobId，任务正文只能从真实 job.done 的结算里取。
  check("真实 execute 只返回后台提交回执（jobId，不含子代理结果）",
    submitted1.jobs.length === 1 && typeof submitted1.jobs[0].jobId === "string"
    && submitted1.text.includes(String(submitted1.jobs[0].jobId)) && submitted1.text.includes("后台提交结果")
    && submitted1.results.length === 1 && submitted1.results[0]?.status === "submitted"
    && !submitted1.text.includes("ok-child"));
  const [job1] = await backgroundJobs.settleAll(submitted1);
  // 子代理真实输出必须原样进入后台 job 的结算结果；其后的 `[...]` 降级提示是本测试 provider 的既有边界：
  // in-memory provider（external、无 prepareContinuable）不会在 ctx.agents 里留下子 Agent，
  // 故 toolFilter 施加路径如实登记「裁剪未生效」（src/delegate.ts:734-739）。
  // 这是被测代码的 fail-soft 语义，不是环境红；关键是结算正文里必须出现子代理输出，
  // 且提交回执与结算正文都**不得**出现 preset 降级（provider 已如实声明 agentPreset 能力）。
  check("后台 job 结算返回真实子代理结果",
    job1?.status === "completed" && String(job1?.result ?? "").includes("ok-child")
    && !submitted1.text.includes("preset 未生效") && !String(job1?.result ?? "").includes("preset 未生效"));
  check("子代理 start 收到委派 label", String(calls[0]?.label ?? "").startsWith("delegate_batch:t1:"));

  // volatile 更新：schedule batch 5→9（模拟设置卡片提交）
  await entry.update({ config: {
    installPresets: false, councillors: [],
    skills: [{ name: "co-fixer", provider: "p1", model: "m1" }],
    schedule: { maxParallelBatch: 9, wallClockBudgetMs: 123 },
  } });
  check("提交后 schedule.get().batch=9", (entry.fiber?.effectiveConfig as any)?.schedule?.get?.()?.maxParallelBatch === 9);
  const submitted2 = await backgroundJobs.submit(
    batch,
    { tasks: [{ id: "t2", skill: "co-fixer", prompt: "任务乙" }] },
    makeToolRunContext({ agent: parentAgent, signal: new AbortController().signal }),
  );
  const [job2] = await backgroundJobs.settleAll(submitted2);
  check("更新后下一 execute 仍正常（后台 job 结算并 spawn 第二次）",
    job2?.status === "completed" && calls.length === 2);
  // 0.16.0：delegate 单发工具已移除，原「[cohub schedule] batch=9」日志打点随工具面消失。
  // volatile 生效证据由两条注册面断言承担：上一条 effectiveConfig 现读（schedule.get().batch=9）
  // 与下一条 reasoningEffort 转发（同一 volatile 提交链路、同一 execute 读法）。

  // reasoningEffort 路由：只配强度（不配 provider/model）→ 真实 SubagentRuntime 把
  // 部分 agentOptions 转发到 provider start（provider/model 由 DSH 继承父会话）
  await entry.update({ config: {
    installPresets: false, councillors: [],
    skills: [{ name: "co-fixer", reasoningEffort: "low" }],
  } });
  const submitted3 = await backgroundJobs.submit(
    batch,
    { tasks: [{ id: "t3", skill: "co-fixer", prompt: "任务丙" }] },
    makeToolRunContext({ agent: parentAgent, signal: new AbortController().signal }),
  );
  const [job3] = await backgroundJobs.settleAll(submitted3);
  check("提交 reasoningEffort 后下一 execute 转发 agentOptions.reasoningEffort",
    job3?.status === "completed" && calls[2]?.agentOptions?.reasoningEffort === "low");
  check("转发时不含 provider/model 键（保持继承）",
    !("provider" in (calls[2]?.agentOptions ?? {})) && !("model" in (calls[2]?.agentOptions ?? {})));
  await root.fiber.dispose();
}

// ── 层 3：真实 SettingsForms.describe() 投影 volatile 表单 schema/value 可读 ──
{
  console.log("===== 层 3：SettingsForms.describe() 真实 volatile 表单 =====");
  const root = await buildHost();
  await mountRootInclude(root, cordisPath, [], undefined, "host");
  await root.loader.await();
  const entry = [...root.loader.entries()].find(e => e.options.id === "cohub");
  if (!entry) throw new Error("host 层 3：cohub entry 未挂载");
  const forms = root.settings.describe();
  check("describe() 返回非空", forms.length >= 1);
  const row = forms.find(f => f.ns === "cohub");
  // C8 同类：settings.describe() 的 value 投影是 {} 类型，桩内按 any 读字段
  const rowValue: any = row?.value;
  check("描述行 ns=cohub", row?.ns === "cohub");
  check("applies=live", row?.applies === "live");
  check("表单 value 含 volatile 字段（skills）", Object.keys(row?.value ?? {}).includes("skills"));
  check("表单 value 含 volatile 字段（schedule）", Object.keys(row?.value ?? {}).includes("schedule"));
  check("表单 value 含 volatile 字段（delegateRetry）", Object.keys(row?.value ?? {}).includes("delegateRetry"));
  check("表单 value 含 volatile 字段（councillors）", Object.keys(row?.value ?? {}).includes("councillors"));
  check("schema 可读（schemastery 序列化节点）", !!row?.schema && typeof row.schema === "object");
  // value 投影真实 fiber 的 volatile 引用（apply 侧持有的那一份）：读 effectiveConfig。<field>.get()
  check("value.skills 与 config.skills.get() 一致", JSON.stringify(rowValue?.skills) === JSON.stringify((entry.fiber?.effectiveConfig as any)?.skills?.get?.()));
  check("value.schedule 与 config.schedule.get() 一致", JSON.stringify(rowValue?.schedule) === JSON.stringify((entry.fiber?.effectiveConfig as any)?.schedule?.get?.()));
  // 旧 settings.yaml 迁移不触发：临时 home 无 settings.yaml，importLegacyDocument 直接 return
  check("未触发旧 settings.yaml 迁移（home 无该文件且未被创建）", !existsSync(join(home, "settings.yaml")));
  // 官方设置页按序列化 schema 生成控件：schema 里必须有 reasoningEffort 才会出现可编辑字段
  check("表单 schema 含 skills[].reasoningEffort（官方表单据此渲染该字段）",
    JSON.stringify(row?.schema ?? {}).includes("reasoningEffort"));
  check("表单 schema 含 councillors（官方表单据此渲染该字段）",
    JSON.stringify(row?.schema ?? {}).includes("councillors"));
  check("表单 schema 含 councillors[].reasoningEffort 描述（官方表单据此渲染字段提示）",
    JSON.stringify(row?.schema ?? {}).includes("推理强度：合法值由该 provider+model 的模型目录决定"));
  // volatile 提交带 reasoningEffort 的路由 → describe 的 value 出现该字段（用户保存即生效）
  await entry.update({ config: {
    installPresets: false,
    councillors: [{ name: "expert2", provider: "p2", model: "m2", reasoningEffort: "low" }],
    skills: [{ name: "co-oracle", provider: "p1", model: "m1", reasoningEffort: "high" }],
  } });
  const rowAfter = root.settings.describe().find(f => f.ns === "cohub");
  check("提交后 describe() 的 value 带 reasoningEffort", (rowAfter?.value as any)?.skills?.[0]?.reasoningEffort === "high");
  check("提交后 config.skills.get() 也带 reasoningEffort（同一引用）",
    (entry.fiber?.effectiveConfig as any)?.skills?.get?.()[0]?.reasoningEffort === "high");
  check("提交后 describe() 的 value 带 councillors",
    (rowAfter?.value as any)?.councillors?.[0]?.name === "expert2"
    && (rowAfter?.value as any)?.councillors?.[0]?.provider === "p2"
    && (rowAfter?.value as any)?.councillors?.[0]?.model === "m2"
    && (rowAfter?.value as any)?.councillors?.[0]?.reasoningEffort === "low");
  check("提交后 config.councillors.get() 与 describe 一致（同一引用）",
    JSON.stringify((entry.fiber?.effectiveConfig as any)?.councillors?.get?.()) === JSON.stringify((rowAfter?.value as any)?.councillors));
  await root.fiber.dispose();
}

// ── 层 4：真实 subagents 服务传输（正常 / 失败 / AbortSignal / result / dispose）──
{
  console.log("===== 层 4：真实 SubagentRuntime + in-memory provider 传输 =====");
  const root = new Context();
  const baseUrl = pathToFileURL(join(process.cwd(), "test")).href + "/";
  root.plugin(Loader, { baseUrl });
  // 同 buildHost：0.2.2-rc.1 下 SubagentRuntime 需要 fs → workingDirectory → agents 三级前置
  // （WorkingDirectory.inject 还含 systemPrompt，故 SystemPrompt 也必须挂）
  root.plugin(SystemPrompt);
  root.plugin(MemoryFs);
  root.plugin(WorkingDirectory, { defaultDirectory: process.cwd() });
  root.plugin(AgentRegistry);
  root.plugin(SubagentRuntime);
  root.plugin(SessionProjectionRegistry);
  root.plugin(LlmRuntime);
  await new Promise(r => setImmediate(r));
  await root.loader.await?.();
  await new Promise(r => setImmediate(r));
  const parent = await registerParentAgent(root, "parent-ctrl");

  const events: string[] = [];
  const eventRunIds: string[] = [];
  root.on("subagent/start", (info: any) => { events.push("start:" + info.runId); eventRunIds.push(info.runId); });
  root.on("subagent/end", (info: any) => events.push("end:" + info.runId + ":" + info.stopReason));

  // 可控 provider：capabilities 全开；start 返回可控 result/dispose；记录 dispose 次数
  let disposed = 0;
  root.subagents.registerProvider({
    name: "ctrl",
    capabilities: { agentOptions: true, outputSchema: true, depthLimit: true, agentPreset: true },
    inheritsParentContext: false,
    async start() {
      return makeSubagentRun("ctrl-child", Promise.resolve({ output: [{ type: "text", text: "ctrl-ok" }], stopReason: "completed" }), {
        dispose: async () => { disposed++; },
      });
    },
  });
  await new Promise(r => setImmediate(r));

  // ① 正常路径（0.2.2-rc.1 唯一真实入口是 startActivation；返回 { childId, result, dispose }）
  // 本层桩模拟 0.2.2-rc.3 的扁平 spec 契约：parent/prompt 在 spec 顶层（宿主锚点
  // dsh-subagent/lib/index.js:3019-3025 读 spec.parent.id），同时双写 request.* 兼容 rc.1。
  const startActivationSpec = (input: {
    provider: string; label: string; prompt: any[]; parent: any; persona?: string; signal?: AbortSignal;
  }) => {
    const { signal, ...flat } = input;
    const spec: any = { ...flat, signal: signal ?? new AbortController().signal, delivery: "caller", request: flat };
    // 防回归断言：rc.3 宿主只读顶层，缺顶层 parent/prompt 会在 spawn 前 TypeError
    if (!spec.parent || !spec.prompt) {
      throw new Error("startActivation spec 必须双写顶层 parent/prompt（0.2.2-rc.3 只读 spec.parent）");
    }
    return spec;
  };
  const receipt = await root.subagents.startActivation(startActivationSpec({
    provider: "ctrl",
    label: "t-normal",
    prompt: [{ type: "text", text: "正常任务" }],
    parent,
  }));
  check("startActivation 返回子运行（childId）", !!receipt?.childId);
  const result = await receipt.result;
  check("result.stopReason=completed", result?.stopReason === "completed");
  check("result.output 内容正确", String((result?.output?.[0] as any)?.text) === "ctrl-ok");
  check("dispose 可调用", typeof receipt.dispose === "function");
  await receipt.dispose();
  check("dispose 已执行", disposed === 1);

  // ② 失败路径：provider.start 抛错 → startActivation reject（无子运行可 dispose）
  const failedProvider: any = {
    name: "failing",
    capabilities: { agentOptions: true, outputSchema: true, depthLimit: true, persona: true },
    inheritsParentContext: false,
    start() { throw new Error("ctrl-start-failed"); },
  };
  root.subagents.registerProvider(failedProvider);
  await new Promise(r => setImmediate(r));
  let startErr: any = null;
  try {
    await root.subagents.startActivation(startActivationSpec({
      provider: "failing",
      label: "t-fail",
      prompt: [{ type: "text", text: "x" }],
      parent,
    }));
  } catch (e) { startErr = e; }
  check("start 失败抛错（无 run）", startErr !== null && String(startErr?.message ?? startErr).includes("ctrl-start-failed"));

  // ③ 能力不足拒绝：请求 persona 但 provider 缺 persona capability → assertCapabilities 拒绝
  const noPersona: any = {
    name: "no-cap",
    capabilities: { agentOptions: true, outputSchema: true, depthLimit: true, persona: false },
    inheritsParentContext: false,
    start() { throw new Error("should-not-reach"); },
  };
  root.subagents.registerProvider(noPersona);
  await new Promise(r => setImmediate(r));
  let capErr: any = null;
  try {
    await root.subagents.startActivation(startActivationSpec({
      provider: "no-cap",
      label: "t-cap",
      prompt: [{ type: "text", text: "x" }],
      parent,
      persona: "p",
    }));
  } catch (e) { capErr = e; }
  check("缺失 capability 被真实拒绝（fail loud）", capErr !== null && String(capErr?.code ?? capErr?.message ?? "").length > 0);

  // ④ pre-aborted signal：0.2.2-rc.1 的 startActivation 在发布前 throwIfAborted（materializeTracked
  // 首行 inputs.signal.throwIfAborted()），故**拒绝建立子运行**，而非 0.2.0 start() 的「照常发布、
  // 由 provider 自行决定」。这是宿主 API 语义变化，断言随之改为验证「拒绝 + 未产生副作用」。
  let preStarted = 0;
  root.subagents.registerProvider({
    name: "ctrl2",
    capabilities: { agentOptions: true, outputSchema: true, depthLimit: true, agentPreset: true },
    inheritsParentContext: false,
    async start() { preStarted++; return makeSubagentRun("ctrl2-child", Promise.resolve({ output: [], stopReason: "completed" })); },
  });
  await new Promise(r => setImmediate(r));
  const ac = new AbortController();
  ac.abort();
  let abortErr: any = null;
  try {
    await root.subagents.startActivation(startActivationSpec({
      provider: "ctrl2",
      label: "t-abort",
      prompt: [{ type: "text", text: "x" }],
      parent,
      signal: ac.signal,
    }));
  } catch (e) { abortErr = e; }
  check("pre-aborted signal 下拒绝建立子运行（provider 未被调用、无 run）",
    abortErr !== null && preStarted === 0 && (abortErr?.name === "AbortError" || abortErr?.code === 20 || /abort/i.test(String(abortErr?.message ?? ""))));

  // ⑤ mid-flight 取消：startActivation 已发布子运行（childId 存在）、result 受控 pending 时，
  // 走 0.2.2-rc.1 的真实取消通道 `subagents.interrupt(childId, {kind:"user", parentSessionId})`
  // → manager 对激活 controller.abort() → provider 由真实 signal 事件驱动 result settle
  // （stopReason='aborted'），再验证 result 停止传播与 dispose 资源清理；不以 signal.aborted
  // 为唯一结论，也不自行模拟 result 常量冒充宿主返回。
  let midStarted = 0;
  let midDisposed = 0;
  let midSettled = false;
  let midSignalAborted = false;
  root.subagents.registerProvider({
    name: "mid",
    capabilities: { agentOptions: true, outputSchema: true, depthLimit: true, agentPreset: true },
    inheritsParentContext: false,
    async start(request: any) {
      midStarted++;
      let resolveResult: (r: any) => void = () => {};
      const result = new Promise<any>(r => { resolveResult = r; });
      const onAbort = () => {
        midSignalAborted = true;
        if (midSettled) return;
        midSettled = true;
        resolveResult({ output: [], stopReason: "aborted" });
      };
      request.signal.addEventListener("abort", onAbort, { once: true });
      return makeSubagentRun("mid-child", result, {
        dispose: async () => { midDisposed++; request.signal.removeEventListener("abort", onAbort); },
      });
    },
  });
  await new Promise(r => setImmediate(r));
  // 清空此前 ctrl 正常路径产生的生命周期边，只保留本条 mid 激活的 start/end
  events.length = 0;
  eventRunIds.length = 0;
  const midReceipt = await root.subagents.startActivation(startActivationSpec({
    provider: "mid",
    label: "t-mid-abort",
    prompt: [{ type: "text", text: "长任务" }],
    parent,
    signal: new AbortController().signal,
  }));
  check("mid-flight: 已发布子运行（provider.start 已发生）", !!midReceipt?.childId && midStarted === 1);
  check("mid-flight: interrupt 前 result 仍 pending（模型可控等待中）", !midSettled);
  root.subagents.interrupt(midReceipt.childId, { kind: "user", parentSessionId: parent.id });
  const midOutcome = await midReceipt.result;
  check("mid-flight: 取消后 result 传播 stopReason=aborted（真实 signal 驱动 settle）",
    midOutcome?.stopReason === "aborted" && midSettled && midSignalAborted);
  await midReceipt.dispose();
  check("mid-flight: dispose 已调用（资源清理）", midDisposed === 1);
  check("mid-flight: 真实生命周期事件（start → end:aborted，runId 来自宿主 observer）",
    // 注意：subagent/start|end 的 info.runId 是宿主为每次激活新铸的 SubagentRunId（不是 provider 的 id），
    // 故按「计数 + stopReason」核对，而不是拼接 receipt.childId。
    eventRunIds.length === 1 && events.includes("start:" + eventRunIds[0])
    && events.includes("end:" + eventRunIds[0] + ":aborted"));
  await root.fiber.dispose();
}

// ── 层 5：appboot preflight 实际执行官方 compatibility helper（peer 核验，无 allowversion）──
{
  console.log("===== 层 5：app-boot evaluatePluginCompatibility 真实执行 =====");
  const runtime = getDshRuntimeVersion();
  check("getDshRuntimeVersion() = 0.2.2-rc.1", runtime === "0.2.2-rc.1");
  // 开发 SDK 基线仍为 0.2.2-rc.1；兼容声明以两个实际发布包的 manifest / lock 为准。
  // 从测试文件定位仓库包目录，不依赖执行命令时的 cwd（包内 / 仓库根 / CI 路径一致）。
  const packagesDir = fileURLToPath(new URL("../..", import.meta.url));
  const declaredDshRange = "^0.2.2-rc.1 || ^0.3.0-rc.2 || 0.4.0-alpha.1 || 0.4.0-rc.1 || ^0.4.0-rc.2 || ^0.4.1-alpha.1";
  // ^0.4.0-rc.2 与 0.4.0 同 tuple：接受 0.4.0 整条线（含 rc.3 与正式版 0.4.0 / 0.4.x），
  // 但 0.5.0 起仍必须被拒绝（helper 以 includePrerelease 语义核验）。
  const accepted = [
    "0.2.2-rc.1", "0.2.2-rc.3", "0.2.2",
    "0.3.0-rc.2", "0.3.0-rc.4", "0.3.0-rc.5", "0.3.0",
    "0.4.0-alpha.1",
    "0.4.0-rc.1",
    "0.4.0-rc.2",
    "0.4.0-rc.3",
    "0.4.0",
    "0.4.1-alpha.1",
    "0.4.1",
  ];
  const rejected = ["0.2.1", "0.3.0-rc.1", "0.4.0-alpha.2", "0.5.0"];
  // 与宿主 peer 核验口径一致：只看直接 @deepseek-ai/dsh 及 @deepseek-ai/dsh-*。
  const dshPeersOf = (dependencies: Record<string, string> | undefined): [string, string][] => {
    const direct = dependencies ?? {};
    return Object.entries(direct).filter(([name]) =>
      name === "@deepseek-ai/dsh" || name.startsWith("@deepseek-ai/dsh-"));
  };
  const plugins = ["dsh-cohub", "dsh-cohub-office"].map(name => {
    const dir = join(packagesDir, name);
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
    const { engines, ...peerOnly } = manifest;
    return {
      name,
      manifest,
      engines,
      peerOnly,
      peers: dshPeersOf(manifest.peerDependencies),
      lockRoot: lock.packages?.[""],
    };
  });
  for (const plugin of plugins) {
    const { name, engines, peerOnly, peers, lockRoot } = plugin;
    check(`${name}: engines.dsh 为约定的宿主范围`, engines?.dsh === declaredDshRange);
    check(`${name}: 声明了直接 DSH peers`, peers.length > 0);
    for (const [peer, range] of peers) {
      check(`${name}: ${peer} 与 engines.dsh 范围不漂移`, range === engines?.dsh);
    }
    check(`${name}: lock 根 engines.dsh 不漂移`, lockRoot?.engines?.dsh === engines?.dsh);
    const lockedPeers = dshPeersOf(lockRoot?.peerDependencies);
    const lockPeersMatch = lockedPeers.length === peers.length
      && peers.every(([peer, range]) =>
        lockedPeers.some(([lockedPeer, lockedRange]) => lockedPeer === peer && lockedRange === range));
    check(`${name}: lock 根直接 DSH peers 与 manifest 不漂移`, lockPeersMatch);
    // 独立校验 engines 与全部直接 peers，避免 engines 掩盖安装时的 peer 冲突。
    for (const version of accepted) {
      check(`${name}: DSH ${version} 允许加载（engines.dsh）`,
        evaluatePluginCompatibility(plugin.manifest, {}, version) === undefined);
      check(`${name}: DSH ${version} 满足所有直接 DSH peers`,
        evaluatePluginCompatibility(peerOnly, {}, version) === undefined);
    }
    for (const version of rejected) {
      const issue = evaluatePluginCompatibility(plugin.manifest, {}, version);
      check(`${name}: DSH ${version} 由 engines.dsh 拒绝`,
        issue?.requirements["engines.dsh"] === engines?.dsh && issue?.exempted === false);
      const peerIssue = evaluatePluginCompatibility(peerOnly, {}, version);
      const unmet = (peerIssue?.requirements ?? {}) as Record<string, string>;
      check(`${name}: DSH ${version} 被所有直接 DSH peers 拒绝`,
        peers.length > 0 && Object.keys(unmet).length === peers.length
        && peers.every(([peer, range]) => unmet[peer] === range)
        && peerIssue?.exempted === false);
    }
  }
  // 不兼容 pack → 官方 helper 返回结构化 issue（证明 helper 真实校验，不是文件存在即放行）
  const bad = {
    name: "fake-bad-pack", version: "1.0.0",
    peerDependencies: { "@deepseek-ai/dsh-tools": "^0.1.0-rc.1", "@deepseek-ai/cordis": "^3.0.0" },
  };
  const issue2 = evaluatePluginCompatibility(bad, {}, runtime);
  // 0.2.2-rc.1 的 helper 把明细放在 issue.requirements（不是旧版的 issue.peers）；
  // 且只收录命名空间受管的 @deepseek-ai/dsh-* peer（@deepseek-ai/cordis 不参与核验）。
  check("不兼容 pack 返回 requirements 明细", issue2 !== undefined && Object.keys(issue2?.requirements ?? {}).includes("@deepseek-ai/dsh-tools"));
  check("不兼容 pack 未被豁免", issue2?.exempted === false);
  // 无 peerDependencies 的 pack → undefined（合法）
  check("无 peer 的 pack 通过", evaluatePluginCompatibility({ name: "x", version: "1.0.0" }, {}, runtime) === undefined);
}

// ── 层 6：preset agent.cordis.yml 组合检查（文本行级断言，不引入额外 YAML 依赖）──
{
  console.log("===== 层 6：preset agent.cordis.yml 组合检查 =====");
  // 说明：preset 引用的 @deepseek-ai/dsh-persona / dsh-tool-fs 等为宿主 bundle 包，
  // 不在本包 node_modules（离线测试环境无法真实挂载整棵 preset 树）。此处用行文本
  // 结构断言替代真实挂载，真实挂载留给宿主集成（dsh 重启后选 preset 实测）。
  for (const preset of ["co-orchestrator", "cohub-cordis"]) {
    const file = join(process.cwd(), "presets", preset, "agent.cordis.yml");
    const text = readFileSync(file, "utf8");
    // 行尾兼容：core.autocrlf=true 的 checkout 会把 preset 文件转成 CRLF，
    // 正则里 persona 行后的换行须兼容 \r\n（否则 CRLF worktree 下误判为缺失 prefix）。
    const hasPersonaPrefix = /\n\s*- id: persona\r?\n[\s\S]*?\r?\n(\s*config:)?\s*prefix:/.test(text);
    const hasPersonaTextField = /\n\s*- id: persona\r?\n[\s\S]*?^\s*text:/m.test(text);
    const hasToolCordis = /name:\s*['"]?@deepseek-ai\/dsh-tool-cordis/.test(text);
    check(`${preset}: 组合非空且含 persona 行`, text.includes("- id: persona"));
    check(`${preset}: persona 用 prefix（无 text: 字段）`, hasPersonaPrefix && !hasPersonaTextField);
    check(`${preset}: 不挂 tool-cordis（进程单例 realm 由官方创造模式独占）`, !hasToolCordis);
  }

  const shipped = buildPresetPatchDeclarations(join(process.cwd(), "presets"))[0]!.text;
  const unrelated = "\n- insert:\n    - id: user-compaction\n      name: '@deepseek-ai/dsh-compaction-basic'\n      config: { auto: true }\n";
  // 0.31.1 起 cohub 不再改写 profile patch 里的 compaction 配置（启动迁移块已删除），
  // 随包声明本身也不得夹带 auto / thresholdRatio；宿主启动必须原样保留 profile 内容。
  check("随包 preset 声明不含 compaction 配置（无 thresholdRatio / auto: 行）",
    !/thresholdRatio/.test(shipped) && !/^\s*auto:/m.test(shipped));
  // 负对照：0.30.7 及更早的 CoHub 声明会在 compaction-basic 下带 config（auto: false / thresholdRatio: 0.35）。
  // 在声明里恢复这种旧形态，验证启动后 profile patch 的字节与 sha256 完全不变（不再被迁移改写）。
  const legacyShipped = shipped.replace(
    /^([ \t]*- id: compaction-basic[ \t]*\r?\n)([ \t]+)(name: '@deepseek-ai\/dsh-compaction-basic'[ \t]*\r?\n)/m,
    (_match, idLine, indent, nameLine) => `${idLine}${indent}${nameLine}${indent}config:\n${indent}  auto: false\n${indent}  thresholdRatio: 0.35\n`,
  );
  const legacyPatch = legacyShipped + unrelated;
  check("负对照夹具含旧 CoHub 声明（auto: false / thresholdRatio: 0.35）",
    legacyShipped !== shipped && /auto: false/.test(legacyPatch) && /thresholdRatio: 0\.35/.test(legacyPatch));
  const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  writeFileSync(patchPath, legacyPatch);
  const beforePatch = sha256(patchPath);
  const otherProfileDir = join(home, "profiles", "other-fixture");
  mkdirSync(otherProfileDir);
  const otherPatchPath = join(otherProfileDir, "cordis.patch.yml");
  writeFileSync(otherPatchPath, legacyPatch);
  const beforeOther = sha256(otherPatchPath);
  const root = await buildHost();
  try {
    process.env.DSH_PROFILE = "other-fixture";
    await mountRootInclude(root, cordisPath, [], undefined, "host");
    await root.loader.await();
    check("宿主启动不改写带旧 CoHub 声明的 profile patch（sha256/字节不变），installPresets:false 仍生效",
      sha256(patchPath) === beforePatch && readFileSync(patchPath, "utf8") === legacyPatch
      && !existsSync(join(home, ".agent-presets")));
    check("环境变量指向的其他 profile 同样保持旧声明原样（sha256/字节不变）",
      sha256(otherPatchPath) === beforeOther && readFileSync(otherPatchPath, "utf8") === legacyPatch);
  } finally {
    process.env.DSH_PROFILE = "host-fixture";
    await root.fiber.dispose();
    writeFileSync(patchPath, "[]\n");
  }
}

// ── 层 7：delegate 工具 execution 运行中取消链（父 exec.signal → run.result 停止 → 结构化 cause）──
{
  console.log("===== 层 7：delegate 工具运行中取消链 =====");
  const root = await buildHost();
  let delStarted = 0;
  let delDisposed = 0;
  let delSettled = false;
  // 受控 spawn provider：start 发布 run 后 result 保持 pending（模型可控等待），
  // 父 signal abort 时由真实 signal 事件驱动 settle 为 stopReason=aborted。
  root.subagents.registerProvider({
    name: "spawn",
    capabilities: { agentOptions: true, outputSchema: true, depthLimit: true, agentPreset: true },
    inheritsParentContext: false,
    async start(request: any) {
      delStarted++;
      let resolveResult: (r: any) => void = () => {};
      const result = new Promise<any>(r => { resolveResult = r; });
      const onAbort = () => {
        if (delSettled) return;
        delSettled = true;
        resolveResult({ output: [], stopReason: "aborted" });
      };
      request.signal.addEventListener("abort", onAbort, { once: true });
      return makeSubagentRun("delegate-mid", result, {
        dispose: async () => { delDisposed++; request.signal.removeEventListener("abort", onAbort); },
      });
    },
  });
  await mountRootInclude(root, cordisPath, [], undefined, "host");
  await root.loader.await();
  // 同层 2：exec.agent 必须是 ctx.agents 里的精确活父，否则 startActivation 在
  // `ctx.agents.get(parent.id) === parent` 处就以 UNAUTHORIZED 拒绝，provider 根本收不到 spawn
  const parentAgent = await registerParentAgent(root, "parent-delegate");
  check("delegate 单发工具未注册（0.16.0 移除；取消链改驱动内部 createDelegateTool）",
    root.tools.get("delegate") === undefined);
  // 0.16.0：工具面只剩 delegate_batch（前台批量语义是「逐项返回文本、不整体抛错」，
  // 与本用例要验的「父 abort → 子代理停止 → 结构化 cause」抛错取消链不同构）。
  // 取消链是 delegate 内核语义：直接驱动内部 createDelegateTool（真实 root 的
  // subagents / agents 服务），原有真实取消链覆盖保持不变。
  // ctx 必须取**插件 ctx**（entry.fiber.ctx = index.ts apply 收到的那个 ctx）：路由回执的
  // RouteEpochObserver 订阅的是插件作用域上的 session/event，用 root 订阅收不到子作用域
  // 的 request/header。
  // 路由源也按 fixture 配置（cordis.yml 的 `skills: [{ name: co-fixer, provider: p1, model: m1 }]`）
  // 传入：回执的「预选」视图来自本次 dispatch 的 skill 路由，缺了它回执退化为 undefined，
  // 就验不到「按本 run 的 childId 归属」。
  const ownerEntry = [...root.loader.entries()].find(e => e.options.id === "cohub");
  if (!ownerEntry) throw new Error("host 层 7：cohub entry 未挂载");
  const pluginCtx: any = (ownerEntry as any).fiber?.ctx;
  if (!pluginCtx) throw new Error("host 层 7：插件 ctx 不可取");
  const delegate = createDelegateTool(
    pluginCtx,
    () => [{ name: "co-fixer", provider: "p1", model: "m1" }],
    {} as any,
  );

  const parentAc = new AbortController();
  const execPromise = delegate.execute(
    { skill: "co-fixer", prompt: "长任务", background: false },
    makeToolRunContext({ agent: parentAgent, signal: parentAc.signal }),
  ).then(
    (v: any) => ({ ok: true, value: v }),
    (e: any) => ({ ok: false, error: e }),
  );
  // 确保 start 已发生（delegate 已把 exec.signal 传给 subagents.start 并发布 run）
  const t0 = Date.now();
  while (delStarted === 0 && Date.now() - t0 < 2000) await new Promise(r => setTimeout(r, 5));
  check("delegate 取消链: start 已发生（provider 收到 spawn）", delStarted === 1);
  check("delegate 取消链: result 仍在等待（未 settle）", !delSettled);
  parentAc.abort();
  const execOutcome: any = await execPromise;
  check("delegate 取消链: 父 abort 停止子代理（execute 失败而非返回）", execOutcome?.ok === false);
  check("delegate 取消链: 结构化 cause.stopReason=aborted", execOutcome?.ok === false && execOutcome?.error?.cause?.stopReason === "aborted");
  // 失败原文必须是**准确原文**：真实出口在 aborted 且无子会话原文时给中止文案
  // （不是旧兜底「子会话异常结束」，也不是 generic `stopped with reason` 模板）；
  // 失败语义仍是 throw（execOutcome.ok === false），不把异常改成 success。
  // 新契约（路由回执）：无预选路由也必须在真实子会话上展示实际路由，因此原文尾部允许
  // 恰好追加一段 `\n\n[路由回执 child=…]`——原文本身仍逐字保留在最前面，断言改为
  // 「以中止文案开头 + 其后只可能是回执尾段」，语义（准确原文）不变，只放开尾部附加。
  const abortText = failureAbortedText("delegate-mid");
  const delegateMessage = execOutcome?.ok === false ? String(execOutcome?.error?.message ?? "") : "";
  check("delegate 取消链: 错误原文以中止文案开头（含 aborted 与子会话 ID）",
    delegateMessage.startsWith(abortText));
  check("delegate 取消链: 中止文案本身含 aborted 与子会话 ID",
    abortText.includes("aborted") && abortText.includes("delegate-mid"));
  // 交付文件回执行（失败出口在原文之后追加 `\n\n交付文件: …`）不参与本断言：先剥掉，
  // 再按「原文 + 路由回执尾段」判定，语义（准确原文、尾部只允许回执）不变。
  const delegateMessageCore = stripDeliverableReceipts(delegateMessage);
  check("delegate 取消链: 原文之后只允许路由回执尾段（不夹带其他内容）",
    delegateMessageCore === abortText || delegateMessageCore.slice(abortText.length).startsWith("\n\n[路由回执 "));
  check("delegate 取消链: 路由回执按本 run 的 childId 归属",
    typeof execOutcome?.error?.cause?.routeReceipt === "object"
      && execOutcome?.error?.cause?.routeReceipt !== null
      && String(execOutcome?.error?.cause?.routeReceipt?.childId) === "delegate-mid");
  check("delegate 取消链: cause.failureSource=diagnostic（内部 raced-abort 诊断）",
    execOutcome?.ok === false && execOutcome?.error?.cause?.failureSource === "diagnostic");
  // 内部合成诊断不进人话原文，但必须留在结构化 cause 里（调试可见，不丢证据）
  check("delegate 取消链: 内部 raced-abort 诊断保留在 cause.diagnostic",
    execOutcome?.ok === false && String(execOutcome?.error?.cause?.diagnostic ?? "").startsWith("raced abort"));
  check("delegate 取消链: run.dispose 已调用（资源清理）", delDisposed === 1);
  await root.fiber.dispose();
}

// ── 层 8：无上下文容量门控（原 250K 准入已移除；超 250K 仍可单次 / 批量派发）──
{
  console.log("===== 层 8：无上下文容量门控（超 250K 仍派发 + pre-step 不压缩 + 旧配置键不生效）=====");
  const root = await buildHost();
  const backgroundJobs = createBackgroundJobsFixture();
  backgroundJobs.attachToHost(root);
  const spawnCalls: any[] = [];
  root.subagents.registerProvider({
    name: "spawn",
    capabilities: { agentOptions: true, outputSchema: true, depthLimit: true, agentPreset: true },
    inheritsParentContext: false,
    async start(request: any) {
      spawnCalls.push({ label: request.label });
      return makeSubagentRun("nogate-child-" + spawnCalls.length,
        Promise.resolve({ output: [{ type: "text", text: "ok-child" }], stopReason: "completed" }));
    },
  });
  // 旧配置键（delegationContextBudget）仍留在 profile 里：不阻止加载，也不再是 Config 字段。
  const noGatePath = join(tmp, "cordis-no-context-gate.yml");
  writeFileSync(noGatePath, [
    "- id: cohub",
    `  name: '${pathToFileURL(join(process.cwd(), "lib", "index.js")).href}'`,
    "  config:",
    "    installPresets: false",
    "    councillors: []",
    "    skills: [{ name: co-fixer, provider: p1, model: m1 }]",
    "    delegationContextBudget: { enabled: true, capTokens: 200000 }",
  ].join("\n"));
  await mountRootInclude(root, noGatePath, [], undefined, "host");
  await root.loader.await();
  const entry = [...root.loader.entries()].find(e => e.options.id === "cohub");
  if (!entry) throw new Error("host 层 8：cohub entry 未挂载");
  const pluginCtx: any = entry.fiber?.ctx;
  check("插件 ctx 可取（pre-step hook 挂在这里）", !!pluginCtx && typeof pluginCtx.waterfall === "function");
  const lib: any = await import(pathToFileURL(join(process.cwd(), "lib", "index.js")).href);
  check("Config schema 不再声明 delegationContextBudget", lib.Config.dict?.delegationContextBudget === undefined);

  const agent = await registerParentAgent(root, "parent-no-gate");
  // 模拟超过原 250K 上限的输入：tokenMeter 仍提供 400000，但不应再拦截派发
  const pressure = { projected: 400_000, pressure: 400_000 };
  let compactions = 0;
  (agent.ctx as any).tokenMeter = {
    contextPressure: () => ({ pressureTokens: pressure.pressure, projectedTokens: pressure.projected }),
  };
  // 压缩引擎 stub：CoHub 不自动调用任何压缩方法（全程应为 0）；compactNow 是手动 `/compact` 的入口。
  (agent.ctx as any).compaction = {
    compactNow() {
      compactions += 1;
      pressure.projected = 100_000;
      return null;
    },
    async compactIfNeeded() {
      compactions += 1;
      pressure.projected = 100_000;
      return null;
    },
  };
  const batch = root.tools.get("delegate_batch");
  check("delegate_batch 真实注册（0.16.0 起唯一派发工具）", !!batch);
  check("delegate 单发工具未注册（0.16.0 移除）", root.tools.get("delegate") === undefined);
  if (!batch) throw new Error("host 层 8：delegate_batch 未注册");
  const runCtx = () => makeToolRunContext({ agent, signal: new AbortController().signal });
  const nextDecision = async () => ({ kind: "enter", messages: [] });
  const runHook = (step: number) => pluginCtx.waterfall("agent/pre-step", { agent, messages: [], step }, nextDecision);

  // ① pre-step 不压缩、不注入（自动压缩链已整体移除）
  const hookOut = await runHook(0);
  check("pre-step 不触发任何自动压缩（compactions=0）", compactions === 0);
  check("pre-step 不拦、不注入（原样返回上游决策）",
    hookOut?.kind === "enter" && Array.isArray(hookOut.messages) && hookOut.messages.length === 0);

  // ② 输入 400000（超过原 250K 上限）：delegate_batch 单任务仍提交并完成（无 context-gate / /compact 拦截）
  const submitted1 = await backgroundJobs.submit(batch, { tasks: [{ id: "t1", skill: "co-fixer", prompt: "超 250K 单任务" }] }, runCtx());
  const [job1] = await backgroundJobs.settleAll(submitted1);
  check("400000 tokens：delegate_batch 单任务仍派发成功（spawn 1 次）",
    submitted1.jobs.length === 1 && job1?.status === "completed" && spawnCalls.length === 1);
  check("单任务结果不含 context-gate / /compact 拦截",
    !String(job1?.result ?? "").includes("context-gate") && !String(job1?.result ?? "").includes("/compact"));

  // ③ 输入 400000：delegate_batch 多任务仍全部派发成功（整批不因上下文规模被拒绝）
  const submitted2 = await backgroundJobs.submit(batch, { tasks: [
    { id: "t1", skill: "co-fixer", prompt: "超 250K 多任务甲" },
    { id: "t2", skill: "co-fixer", prompt: "超 250K 多任务乙" },
  ] }, runCtx());
  const outcomes2 = await backgroundJobs.settleAll(submitted2);
  check("400000 tokens：delegate_batch 多任务全部完成（spawn 2 次）",
    submitted2.jobs.length === 2 && outcomes2.every((outcome) => outcome.status === "completed") && spawnCalls.length === 3);
  check("多任务结果不含 context-gate / /compact 拦截",
    outcomes2.every((outcome) => !String(outcome.result ?? "").includes("context-gate")
      && !String(outcome.result ?? "").includes("/compact")));

  // ④ 旧配置键（enabled=true, capTokens=200000）不再是配置字段，也不生效
  check("旧配置键不再是 volatile 字段",
    typeof (entry.fiber?.effectiveConfig as any)?.delegationContextBudget?.get !== "function");
  check("旧配置键下 400000 仍放行（不因残留配置恢复门控）", spawnCalls.length === 3);

  // ⑤ 全程无自动压缩
  const hookOut2 = await runHook(1);
  check("超 250K 派发后 pre-step 仍不压缩、不注入",
    compactions === 0 && hookOut2?.kind === "enter" && hookOut2.messages.length === 0);
  await root.fiber.dispose();
}

console.log("");
const allOk = fail === 0;
console.log(`结果: ${pass} PASS / ${fail} FAIL`);
console.log(allOk ? "✅ 全部 PASS" : "❌ 存在 FAIL");
rmSync(tmp, { recursive: true, force: true });
process.exit(allOk ? 0 : 1);
