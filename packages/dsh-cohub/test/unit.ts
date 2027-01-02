// dsh-port/test/unit.ts —— 运行时单元验证（无需 LLM）
// 用法：node test/unit.ts（node >= 24，默认类型剥离）
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { Context } from "@deepseek-ai/cordis";
import systemPrompt from "@deepseek-ai/dsh-system-prompt";
import skills from "@deepseek-ai/dsh-skill";
import tools from "@deepseek-ai/dsh-tools";
import subagents from "@deepseek-ai/dsh-subagent";
import FileSystem from "@deepseek-ai/dsh-fs";
import WorkingDirectory from "@deepseek-ai/dsh-working-directory";
import AgentRegistry from "@deepseek-ai/dsh-agent";
import SessionProjectionRegistry from "@deepseek-ai/dsh-session-projection";
import { Session } from "@deepseek-ai/dsh-session";
import { normalize, resolve as resolvePath } from "node:path";
import * as cohub from "../lib/index.js";
import { makeToolRunContext, makeSessionHeader, makeSessionId, makeSubagentRun, makeStubFs } from "./types/test-stubs.ts";

// 0.2.2-rc.1 服务注入图（同 test/host-integration.ts:29-38）：
//   SubagentRuntime.inject = ["workingDirectory","sessionProjections"]，
//   WorkingDirectoryService.inject = ["fs","sessionProjections","systemPrompt"]，
//   且 SubagentRuntime 的 manager 由 `ctx.inject(["agents"], …)` 建立。
// 缺任一层 → SubagentRuntime fiber 停在 state=0 → ctx.subagents 恒 undefined →
// apply() 在「delegate 需要 subagents 服务」处 fail loud。故顺序必须是
// fs → workingDirectory → agents → subagents → sessionProjections。
// MemoryFs 是测试边界（同 host-integration.ts）：dsh-fs 真实后端不在本包 node_modules，
// 只需 fs.resolve + fs.stat 让 WorkingDirectoryService.ensure() 返回 cwd。
// C5：FileSystem 的 16 个抽象成员由 test/types/test-stubs.ts 的 StubFileSystem 统一实现
// （内存真实读写），未知路径的 stat 仍返回 directory（取 cwd 语义不变）。
class MemoryFs extends makeStubFs() {}

const root = new Context();
root.plugin(systemPrompt);
root.plugin(tools);
root.plugin(skills);
root.plugin(MemoryFs);
root.plugin(WorkingDirectory, { defaultDirectory: process.cwd() });
root.plugin(AgentRegistry);
root.plugin(subagents);
root.plugin(SessionProjectionRegistry);
await new Promise(r => setImmediate(r)); // cordis 插件挂载为异步微任务，需一个 tick

/**
 * 注册一个「精确活父」Agent：0.2.2-rc.1 的 startActivation 用
 * `ctx.agents.get(parent.id) === parent` 授权建子代理，传临时对象会被 UNAUTHORIZED 拒绝。
 * 用官方 Session.create 造 header，agent 本体是测试桩（同 test/host-integration.ts:147-159）。
 */
async function registerParentAgent(ctx: any, id: string) {
  const agent: any = {
    id,
    session: Session.create(makeSessionId(id)),
    ctx: { fiber: { assertActive() {} }, on() {}, effect() {} },
    inject() {},
  };
  ctx.get("agents").register(agent);
  await new Promise(r => setImmediate(r));
  return agent;
}

// 模拟 loader 包装：apply(ctx, config)
// installPresets=false：测试不触碰用户 preset root（~/.dsh/.agent-presets）
cohub.apply(root, { councillors: [], councilTimeoutMs: 180_000, installPresets: false });

// ① systemPrompt 服务存在且可调用
console.log('systemPrompt 服务:', typeof root.systemPrompt?.section === 'function' ? 'OK' : 'MISSING');

// ② skills 快照：应含全部内置技能
const snap: any = await root.skills.snapshot({});
const names = snap.skills.map((s: any) => s.name).sort();
console.log('技能数:', names.length);
console.log('技能清单:', names.join(', '));

const EXPECTED = [
  'co-cordis','co-council','co-designer','co-editor','co-explorer','co-fixer','co-librarian',
  'co-observer','co-oracle','co-orchestrator','co-outliner','co-planner','co-rule-app','co-rule-project',
  'co-rule-user','co-writer','co-team-lead','co-team-member',
].sort();
const okSkills = JSON.stringify(names) === JSON.stringify(EXPECTED);
console.log('技能清单校验:', okSkills ? 'PASS' : 'FAIL');

// ③ 每个技能内容非空且含中文
const loaded = await Promise.all(names.map(async (n: string) => {
  const s = await root.skills.get(n, {});
  return { n, len: s?.content?.length ?? 0, hasCn: /[\u4e00-\u9fff]/.test(s?.content ?? '') };
}));
for (const { n, len, hasCn } of loaded) {
  console.log(`  ${n}: ${len} 字符, 含中文=${hasCn}`);
}
const okContent = loaded.every(x => x.len > 50 && x.hasCn);
console.log('内容校验:', okContent ? 'PASS' : 'FAIL');

// ③b brief 校验：每个内置 skill 均有 brief 且含中文
const { COHUB_SKILLS } = await import('../src/skills.ts');
const okBrief = COHUB_SKILLS.length === EXPECTED.length && COHUB_SKILLS.every((s: any) => !!s.brief?.trim() && /[\u4e00-\u9fff]/.test(s.brief));
for (const s of COHUB_SKILLS) {
  console.log(`  brief ${s.name}: ${s.brief?.length ?? 0} 字, 含中文=${/[\u4e00-\u9fff]/.test(s.brief ?? '')}`);
}
console.log('brief 校验:', okBrief ? 'PASS' : 'FAIL');

// ③c delegate 注入 brief：委派 co-fixer 应注入 fixer.brief 而非完整 content
const { createDelegateTool } = await import('../src/delegate.ts');
const fixer = COHUB_SKILLS.find((s: any) => s.name === 'co-fixer')!;
let capturedPrompt = '';
const fakeCtx = {
  llm: { listProviders: () => [] },
  logger: { warn: () => {} },
  subagents: {
    // 0.2.1 契约：startActivation(spec)（无 start）；prompt 首块为 persona 前置，任务块紧随其后
    async startActivation(spec: any) {
      // 入参形状双版兼容：0.2.2-rc.3 从 spec 顶层读 prompt（宿主锚点 dsh-subagent/lib/index.js:3019-3025），
      // rc.1 只读 spec.request.*；顶层优先、request 兜底。
      // 防回归断言：本桩走 delegate 生产通道（src/delegate.ts 顶层双写），顶层缺 prompt 说明宿主契约又变了
      if (!spec?.prompt) {
        throw new Error('startActivation spec 必须双写顶层 prompt（0.2.2-rc.3 只读 spec.prompt）');
      }
      const req = spec?.request ?? spec;
      const blocks: any[] = Array.isArray(spec?.prompt) ? spec.prompt : Array.isArray(req?.prompt) ? req.prompt : [];
      // 跳过前置的 persona 块，取任务 prompt
      const taskBlock = blocks.length > 1 && String(blocks[0]?.text ?? '').includes('你是被委派的专职代理')
        ? blocks[1]
        : blocks[0];
      capturedPrompt = taskBlock?.text ?? '';
      return {
        childId: 'child-1',
        messageId: 'msg-1',
        result: Promise.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }),
        async dispose() {},
      };
    },
  },
};
const delegateTool = createDelegateTool(fakeCtx, () => []);
await delegateTool.execute(
  { skill: 'co-fixer', prompt: '请修改 src/foo.ts 的拼写错误' },
  makeToolRunContext({ agent: { id: 'parent', session: { header: makeSessionHeader({ delegationDepth: 0 }) } }, signal: new AbortController().signal }),
);
const okDelegate = capturedPrompt.includes(fixer.brief)
  && capturedPrompt.includes('--- 你的具体任务 ---')
  && capturedPrompt.includes('请修改 src/foo.ts 的拼写错误')
  && !capturedPrompt.includes('破坏性或大范围的 shell 操作前');
console.log('delegate 注入 brief:', okDelegate ? 'PASS' : 'FAIL');

// ③d 编排契约保留：orchestrator 技能关键规则原样存在（纯调度禁止 / schema / 批规模口径 / 失败处理 / 专责审查）
const orchContent = COHUB_SKILLS.find((s: any) => s.name === 'co-orchestrator')!.content;
const ORCH_KEYS: [string, string][] = [
  ['纯调度写/执行禁令', '禁止写 / 执行类工具'],
  ['只读 read 放行', '只允许用 `read` 读取子代理交付文件'],
  ['仅允许调度工具', '仅允许调度工具'],
  ['delegate schema 必填 skill', 'invalid arguments: missing required property "skill"'],
  ['delegate schema 必填 prompt', 'prompt'],
  ['批规模由依赖拓扑与写冲突决定', '每批规模由依赖拓扑与写冲突决定'],
  ['单批并行数量不设上限', '单批并行数量不设上限'],
  ['墙钟预算参数', 'wallClockBudgetMs'],
  ['批量并行(工具层 allSettled)', 'Promise.allSettled'],
  ['消息层多 tool_use 并发', 'tool_use'],
  ['写冲突串行', '写冲突'],
  // 固定后台后旧的完成态枚举 completed/failed/error 不再是公开提交口径：
  // 提交态 submitted + 逐项 error 隔离（终态枚举由运行时测试覆盖）。
  ['失败处理状态枚举', 'status: "submitted"'],
  ['失败逐项隔离(无效项只 error 自身)', '该 task 单独返回 error'],
  // 新任务接手与 stop 后原会话续作都只推进未完成段，不能再用旧「从中断处继续」混指两条路径。
  ['中止断点续跑', '两条路径都只推进未完成的小段，不整单重跑'],
  ['交接接手另带 fromHandoffId', '新任务接手带 `fromHandoffId`'],
  ['stop 后原会话显式续作', 'delegate_control({ action: "resume", jobId, message, idempotencyKey })'],
  ['独立续作结果入口', 'delegate_control({ action: "result", continuationId, offset: 0, limit: 4096 })'],
  // 「代码审查/UI 审查必须由专责代理执行」的措辞已迁到 planner.md（:69），
  // 由 test/skills-contract.ts 用例 2 断言，此处不再重复。
  ['planner 审批选项', 'ask_user_question'],
  // 规则1 方案先行：T2/T3 必须先经 co-planner 出方案再执行（两步都断言，防退化成只留其一）
  ['规则1 方案先行', '必须重新走方案流程'],
  ['规则1 方案经 co-planner', '委派 co-planner 制定方案'],
  ['规则1 禁拉全套', '禁止拉全套方案'],
  ['规则4 三问不新增', '低频吗'],
];
let failKeys = 0;
for (const [k, v] of ORCH_KEYS) {
  const ok = orchContent.includes(v);
  console.log(`  契约[${k}]: ${ok ? 'PASS' : 'FAIL'}`);
  if (!ok) failKeys++;
}
const okOrch = failKeys === 0;
console.log('编排契约保留:', okOrch ? 'PASS' : 'FAIL');

// ③e 两层并行语义：第一层子代理内部原生工具并行；第二层代理间独立验收并行
const okLayer1 = orchContent.includes('子代理内部')
  && orchContent.includes('原生工具')
  && orchContent.includes('不按文件数')
  && orchContent.includes('不自动合并');
const okLayer2 = orchContent.includes('可独立执行验收')
  && orchContent.includes('单批并行数量不设上限')
  && orchContent.includes('每批规模由依赖拓扑与写冲突决定')
  && orchContent.includes('delegate_batch')
  && orchContent.includes('tool_use');
const okWriteConflict = orchContent.includes('写冲突')
  && orchContent.includes('独立只读同文件可并行')
  && orchContent.includes('同文件多写先视为冲突')
  && orchContent.includes('按职责分文件或调整写入归属');
console.log('第一层(子代理内部工具并行):', okLayer1 ? 'PASS' : 'FAIL');
console.log('第二层(代理间独立验收并行):', okLayer2 ? 'PASS' : 'FAIL');
console.log('写冲突精确限定(非一律同文件串行):', okWriteConflict ? 'PASS' : 'FAIL');
const okLayers = okLayer1 && okLayer2 && okWriteConflict;

// ③f brief 预算：orchestrator / planner brief ≤300 字且含中文
const okBriefBudget = ['co-orchestrator', 'co-planner'].every((n) => {
  const s = COHUB_SKILLS.find((x: any) => x.name === n)!;
  return s.brief.length <= 300 && /[\u4e00-\u9fff]/.test(s.brief);
});
const plannerBrief = COHUB_SKILLS.find((x: any) => x.name === 'co-planner')!.brief;
// planner brief 必须给出完整并行判据（与 skills/planner.md:62-67 一致）：
// 可独立验收 → 并行；不按文件数拆任务；同文件多写先视为冲突，先查能否按职责分文件或调整写入归属，量化后选择。
const okPlannerBrief = plannerBrief.includes('可独立验收')
  && plannerBrief.includes('无依赖/写冲突')
  && plannerBrief.includes('同问题多文件/多搜索交单代理内部并行')
  && plannerBrief.includes('不按文件数')
  && plannerBrief.includes('同文件多写先视为冲突')
  && plannerBrief.includes('先查能否按职责分文件或调整写入归属');
console.log('brief 预算(≤300/含中文):', okBriefBudget ? 'PASS' : 'FAIL');
console.log('planner brief 并行判据(独立验收/非文件数/同文件多写先视为冲突/按职责分文件或调整写入归属):', okPlannerBrief ? 'PASS' : 'FAIL');

// ③f2 orchestrator brief 并行/专责语义：brief 受 ≤300 字硬约束，只承载高层契约；
// 正文 orchestrator.md 的细粒度并行语义由 ③e 断言（子代理内部聚合 / 独立验收并行 / 写冲突精确限定）。
const orchBrief = COHUB_SKILLS.find((x: any) => x.name === 'co-orchestrator')!.brief;
// brief ≤300 字只承载高层后台委派契约；旧语义中放不进 brief 的细则改在正文 orchContent 断言。
const okOrchBrief = orchBrief.includes('delegate_batch/ask_user_question/job_*') // 仅调度工具保留
  && orchBrief.includes('delegate_batch 公开只支持 tasks（单任务也用它）') // 固定后台、单任务同入口
  && orchBrief.includes('通知已含结果不重复读')                           // 后台结果回收：通知优先
  && orchBrief.includes('缺正文才按 jobId 非阻塞读一次')                   // 缺正文才读一次
  && orchBrief.includes('不轮询')                                        // 禁止轮询
  && orchBrief.includes('暂停到下一 step 前才停')                          // 暂停语义保留
  && orchBrief.includes('沿用墙钟上限')                                   // 暂停不改预算
  && orchBrief.includes('resume 恢复原任务')                             // 恢复原任务（不重派）
  && orchBrief.includes('缺能力明确拒绝')                                 // 宿主缺能力明确拒绝
  && orchBrief.includes('纯调度')                                       // 纯调度禁止保留
  && orchBrief.includes('ask_user_question')                            // 审批工具保留
  && orchBrief.includes('co-fixer')                                     // 执行专责保留
  && orchBrief.includes('T0') && orchBrief.includes('T3')               // 任务分档保留
  && orchBrief.includes('无依赖且无写冲突同批并行，有依赖才串行')            // 并行判据保留（新口径：无依赖且无写冲突）
  && orchBrief.includes('同文件多写先视为冲突')                            // 同文件多写先视为冲突保留
  && orchBrief.includes('先查能否按职责分文件或调整写入归属')              // 按职责分文件/调整写入归属保留
  && orchBrief.includes('单包≤3诉求/≤2模块域')                           // 粒度硬上限保留
  && !orchBrief.includes('同文件/依赖串行');                             // 负断言：旧笼统"同文件一律串行"语义已删除
// 正文细则保留（brief 受 ≤300 字硬约束承载不了的部分，不在 brief 中，但不得在正文丢失）：
const okOrchDetail = orchContent.includes('并行是为省墙钟，不是为凑数')      // 并行省墙钟而非凑数
  && orchContent.includes('没有第二个独立任务时')                         // 反向：无独立任务不强行凑批
  && orchContent.includes('单批并行数量不设上限，每批规模由依赖拓扑与写冲突决定') // 批规模口径完整：不设上限，由依赖拓扑与写冲突决定
  && orchContent.includes('只有 UI 改动的 T1/T2 才需 co-designer')        // 专责保留：UI/视觉类才派 co-designer
  && orchContent.includes('已核实的事实')                                // 增量边界（不重跑探索）保留
  && orchContent.includes('缺省 600000ms = 10 分钟');                    // 单执行墙钟预算保留
console.log('orchestrator brief 语义(后台通知/暂停恢复/纯调度/并行/档位):', okOrchBrief ? 'PASS' : 'FAIL');
console.log('orchestrator 正文细则(并行省墙钟/不强行凑批/批规模口径/专责co-designer/增量边界/≤10分钟):', okOrchDetail ? 'PASS' : 'FAIL');

// ③g 生成源一致：COHUB_SKILLS.content 与磁盘 skills/*.md 完全一致（需先 bun run build 重新生成）
// 磁盘文件按 checkout 可能为 CRLF/CR，而模板字面量运行时恒为 LF：比较前仅规范化换行，其余字符/空格/内容严格相等
const normalizeEol = (t: string) => t.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
const okNorm = normalizeEol('a\r\nb\rc\nd') === 'a\nb\nc\nd' && normalizeEol('a\r\nb') !== normalizeEol('a\r\nx');
console.log('换行规范化(CRLF/CR→LF 等价, 实质字符变化仍区分):', okNorm ? 'PASS' : 'FAIL');
const SKILLS_DIR = path.join(import.meta.dirname, '..', 'skills');
let genMismatch = 0;
for (const s of COHUB_SKILLS) {
  // 源文件名两种形态都接受：co-<x>.md（写作组新增的 3 个用这个）与 <x>.md（早期 13 个的历史命名）
  let disk = '';
  try {
    disk = readFileSync(path.join(SKILLS_DIR, `${s.name}.md`), 'utf-8');
  } catch {
    disk = readFileSync(path.join(SKILLS_DIR, `${s.name.replace('co-', '')}.md`), 'utf-8');
  }
  if (normalizeEol(disk) !== s.content) { genMismatch++; console.log(`  源不一致: ${s.name}（请先 bun run build）`); }
}
const okGen = genMismatch === 0 && okNorm;
console.log('生成源一致(需 build 后验证):', okGen ? 'PASS' : 'FAIL');

// ============ M4：council 工具 ============
console.log('');
console.log('===== M4 council 测试 =====');

// ④ 纯函数：shortModelLabel / formatCouncillorPrompt / formatCouncillorResults
const lib = await import('../src/council.ts');
console.log('shortModelLabel(openai/gpt-4):', lib.shortModelLabel('openai/gpt-4') === 'gpt-4' ? 'PASS' : 'FAIL');
const fmt = lib.formatCouncillorPrompt('任务', '你是专家');
console.log('formatCouncillorPrompt 前缀:', fmt.startsWith('你是专家\n\n---\n\n任务') ? 'PASS' : 'FAIL');

const mixed = lib.formatCouncillorResults('原题', [
  { name: 'a', model: 'p1/m1', status: 'completed', result: '答案A' },
  { name: 'b', model: 'p2/m2', status: 'failed', error: '超时' },
]);
console.log('聚合含成功结果:', mixed.includes('**a** (m1):') && mixed.includes('**Failed/Timed-out Councillors**') ? 'PASS' : 'FAIL');

const allFailed = lib.formatCouncillorResults('原题', [
  { name: 'a', model: 'p1/m1', status: 'failed', error: 'x' },
]);
console.log('全失败兜底:', allFailed.includes('All councillors failed') && allFailed.includes('original prompt alone') ? 'PASS' : 'FAIL');

// ⑤ 集成：fake provider 并行分发 + agentOptions 模型路由
// 0.2 真实 SubagentRuntime 在 start 前 assertCapabilities：请求带 agentOptions 时
// provider 必须声明 capabilities.agentOptions=true，否则拒绝（fail loud，不静默忽略）。
// 另：startActivation 用 `ctx.agents.get(parent.id) === parent` 做「精确活父」授权
// （dsh-subagent lib/index.js:3060），传临时对象会被 UNAUTHORIZED 拒绝，故先注册真实父 Agent。
const councilParent = await registerParentAgent(root, 'council-parent');
const started: any[] = [];
root.subagents.registerProvider({
  name: 'fake-council',
  capabilities: { agentOptions: true, outputSchema: true, depthLimit: true, agentPreset: true },
  // 宿主 SubagentProvider.inheritsParentContext 是必填 boolean；原先未写=undefined 等价 false，补上不改变行为
  inheritsParentContext: false,
  async start(request: any) {
    started.push({ model: request.agentOptions, prompt: request.prompt[0].text, parentId: request.parent.id });
    return makeSubagentRun('child-' + request.agentOptions.model, Promise.resolve({
      output: [{ type: 'text', text: `councillor 回复：同意（${request.agentOptions.model}）` }],
      stopReason: 'completed',
    }));
  },
});

const tool = lib.createCouncilTool({
  getCouncillors: () => [
    { name: 'expert1', provider: 'p1', model: 'm1' },
    { name: 'expert2', provider: 'p2', model: 'm2' },
  ],
  councilTimeoutMs: 5000,
  councilProvider: 'fake-council',
}, root);

const out = await tool.execute({ prompt: '要不要重构？' }, makeToolRunContext({ agent: councilParent, signal: new AbortController().signal }));
const okRouting = started.length === 2
  && started[0].model.provider === 'p1' && started[0].model.model === 'm1'
  && started[1].model.provider === 'p2' && started[1].model.model === 'm2'
  && started.every(s => s.parentId === 'council-parent' && s.prompt.includes('要不要重构？'));
console.log('模型路由（agentOptions 覆盖）:', okRouting ? 'PASS' : 'FAIL');

const okAgg = String(out).includes('**expert1** (m1):')
  && String(out).includes('**expert2** (m2):')
  && String(out).includes('Council: 2/2 councillors responded');
console.log('聚合输出:', okAgg ? 'PASS' : 'FAIL');
console.log('输出预览:', String(out).split('\n').slice(0, 6).join(' / '));

// ⑤b 集成：0.2.1 契约（仅 startActivation，无 start）下 council 仍可用
// 这是防回归关键：若 council 仍直接调 ctx.subagents.start(...)，此处会像生产环境一样抛错。
const cSpecs: any[] = [];
const cCtx: any = {
  llm: { listProviders: () => [], listModels: async () => [] },
  logger: { info: () => {}, warn: () => {} },
  subagents: {
    async startActivation(spec: any) {
      // 刻意模拟 0.2.1 老宿主形状：仅 startActivation、无 start，请求体挂在 spec.request.*。
      // 这里只做双形状兼容读取（顶层优先、request 兜底），不加顶层硬断言——
      // 本用例测的正是“旧契约兼容路径”仍可用，不应因宿主再演进就误报。
      const req = spec?.request ?? spec;
      const route = spec?.agentOptions ?? req?.agentOptions;
      cSpecs.push(spec);
      return {
        childId: 'c-' + cSpecs.length,
        messageId: 'cm-' + cSpecs.length,
        result: Promise.resolve({
          output: [{ type: 'text', text: `0.2.1 councillor：同意（${route?.model}）` }],
          stopReason: 'completed',
        }),
        async dispose() {},
      };
    },
  },
};
const tool21 = lib.createCouncilTool({
  getCouncillors: () => [
    { name: 'expert1', provider: 'p1', model: 'm1' },
    { name: 'expert2', provider: 'p2', model: 'm2' },
  ],
  councilTimeoutMs: 5000,
  councilProvider: 'spawn',
}, cCtx);
const out21 = await tool21.execute({ prompt: '要不要重构？' }, makeToolRunContext({ agent: { id: 'council-parent' }, signal: new AbortController().signal }));
const okCouncil21 = cSpecs.length === 2
  && cSpecs.every(s => s?.delivery === 'caller')
  && cSpecs.every(s => s?.provider === 'spawn')
  && cSpecs.every(s => s?.request?.persona === undefined)
  && (cSpecs[0]?.agentOptions ?? cSpecs[0]?.request?.agentOptions)?.model === 'm1'
  && (cSpecs[1]?.agentOptions ?? cSpecs[1]?.request?.agentOptions)?.model === 'm2'
  && String(out21).includes('Council: 2/2 councillors responded');
console.log('council 走 0.2.1 startActivation（delivery=caller / 无 persona 字段 / 模型路由）:', okCouncil21 ? 'PASS' : 'FAIL');

const allOk = okSkills && okContent && okBrief && okDelegate && okOrch && okLayers && okBriefBudget && okPlannerBrief && okOrchBrief && okOrchDetail && okGen && okRouting && okAgg && okCouncil21;
console.log('');
console.log(allOk ? '✅ 全部 PASS' : '❌ 存在 FAIL');
process.exit(allOk ? 0 : 1);
