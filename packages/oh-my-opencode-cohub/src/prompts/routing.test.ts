// @ts-nocheck — Bun 测试在运行时执行，类型由 bun:test 全局提供
// src/prompts/routing.test.ts
// 提示词契约测试：两层并行（单元内工具并行 / 单元间代理并行）与委派粒度优化。
// 只断言提示词文本中的路由/委派契约，不逐字锁长段；不声称文本测试能证明
// 真实模型策略遵循或省 token（那需要运行期观测，非文本断言可证）。
// 直接读取 src/prompts/*.md 源文件，不依赖构建产物（src/prompts/*.ts 是 gitignore 的生成物）。

import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROMPTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)));

function readPrompt(name: string): string {
  return fs.readFileSync(path.join(PROMPTS_DIR, `${name}.md`), 'utf-8');
}

const orchestrator = readPrompt('orchestrator');
const orchestratorGpt = readPrompt('orchestrator-gpt');
const planner = readPrompt('planner');
const explorer = readPrompt('explorer');
const fixer = readPrompt('fixer');

describe('主代理纯调度禁止条款（完整保留）', () => {
  test('两位主代理都能管理本会话，文件和代码工作仍须委派', () => {
    for (const prompt of [orchestrator, orchestratorGpt]) {
      expect(prompt).toContain('绝不亲自使用任何文件/代码操作工具');
      for (const tool of ['question', 'todowrite', 'close_job', 'acp_status', 'compress']) {
        expect(prompt).toContain('`' + tool + '`');
      }
      expect(prompt).toContain('仅当用户明确请求压缩本会话且工具可用时，主代理才可直接调用 `compress`');
      expect(prompt).not.toContain('所有工具操作必须委派');
      expect(prompt).toContain('OpenCode 2.x 调用 `subagent`，用 `agent`');
      expect(prompt).toContain('OpenCode 1.x 调用 `task`，用 `subagent_type`');
    }
  });

  test('规则 2 不允许主代理自行处理轻量只读操作', () => {
    expect(orchestrator).toContain('文件和代码操作必须委派');
    expect(orchestrator).toContain('Orchestrator 禁止使用任何文件/代码操作工具');
    // 已撤回的"主代理轻量只读直达"不得残留为例外
    expect(orchestrator).not.toContain('轻量只读');
    expect(orchestrator).not.toContain('可直接 read');
  });
});

describe('单元内工具并行：细粒度操作聚合到同一子代理', () => {
  test('同目标多文件只读：单个 explorer 内部并行 read/grep/glob，不逐文件拆代理', () => {
    expect(explorer).toContain('需要时并行发起多个搜索');
    expect(explorer).toContain('同一条消息内一次性并行 read');
    expect(orchestrator).toContain('工作单元');
    // 旧"不同文件即拆代理"的依据不得残留
    expect(orchestrator).not.toContain('涉及不同文件且无依赖');
  });

  test('同缺陷多搜索：聚合到单个 explorer 内部并行并汇总结论', () => {
    expect(explorer).toContain('首轮宽泛并行'); // glob+grep+ast 同轮
    expect(orchestrator).toContain('同缺陷多搜索');
  });

  test('紧耦合多文件修改：单个 fixer 单元内并行 read 后批量 edit', () => {
    expect(fixer).toContain('同一条消息内一次性并行 read 所有目标文件');
    expect(fixer).toContain('批量 edit/write');
    expect(orchestrator).toContain('紧耦合多文件修改');
  });
});

describe('单元间代理并行：可独立执行与验收的工作才拆代理', () => {
  test('可独立执行与验收的工作单元：并行派发多个 fixer，不按文件数拆', () => {
    expect(orchestrator).toContain('可独立执行与验收');
    expect(orchestrator).toContain('无实际依赖');
    expect(orchestrator).toContain('不按文件数/操作数拆代理');
  });

  test('同文件写冲突串行，但其他无关任务不陪等', () => {
    expect(orchestrator).toContain('其他任务不陪等');
    expect(planner).toContain('其他任务不陪等');
  });
});

describe('并行粒度契约：独立执行/验收为界，无文件数/复杂度/四项独立硬门槛', () => {
  test('负向：旧"修改不同文件的任务放同一 Wave"重排规则不得残留', () => {
    expect(orchestrator).not.toContain('修改不同文件的任务放同一 Wave');
  });

  test('负向：复杂度或"目标/上下文/判断/交付四项独立"硬门槛不得残留', () => {
    expect(orchestrator).not.toContain('真正独立的复杂工作');
    expect(orchestrator).not.toContain('目标/上下文/判断/交付真正独立');
    expect(planner).not.toContain('目标/上下文/判断/交付真正独立');
  });

  test('正向：共享总目标/基础上下文不自动要求合并，可独立验收的小任务可多代理并行', () => {
    expect(orchestrator).toContain('共享总目标');
    expect(orchestrator).toContain('不自动要求合并');
    expect(planner).toContain('共享总目标');
  });
});

describe('专责与独立审查不可因聚合绕开', () => {
  test('规则专责分析与 librarian 官方核验仍必要', () => {
    expect(orchestrator).toContain('规则专责分析');
    expect(orchestrator).toContain('librarian 官方核验');
  });

  test('验证阶段独立审查由 oracle/designer 承担，不与实现者合并', () => {
    expect(orchestrator).toContain('编译通过后');
    expect(orchestrator).toContain('@co-oracle 代码审查');
    expect(orchestrator).toContain('独立审查');
  });
});

describe('1.18.5 预算与会话隔离保留', () => {
  test('200K 软预算保留（默认 200000，非硬上限）', () => {
    expect(orchestrator).toContain('默认 200000');
  });

  test('跨任务新会话 + 交接简报，不清空历史', () => {
    expect(orchestrator).toContain('优先新会话 + 交接简报');
    expect(orchestrator).toContain('不强制换 session');
    expect(orchestrator).toContain('不清空历史');
  });
});

describe('Planner 两层计划', () => {
  test('方案须同时说明单元内工具并行与单元间代理并行', () => {
    expect(planner).toContain('单元内工具并行');
    expect(planner).toContain('单元间代理并行');
    expect(planner).toContain('不按文件数拆');
  });
});

describe('1.18.8 测试决策契约：验证范围与扩大条件', () => {
  test('orchestrator 在委派指令中明确指定验证范围，fixer 只执行指定范围不自行扩大', () => {
    expect(orchestrator).toContain('验证范围由 orchestrator 在委派指令中明确指定');
    expect(orchestrator).toContain('fixer 只执行指定范围');
    expect(orchestrator).toContain('不自行扩大全量');
    expect(fixer).toContain('执行指定验证范围，不自行扩大全量');
    expect(fixer).toContain('验证范围以 orchestrator 委派指令为准');
  });

  test('默认策略：已知失败先集中归因并修复，定向收敛后再按影响扩大', () => {
    expect(orchestrator).toContain('集中归因');
    expect(orchestrator).toContain('定向收敛');
    expect(orchestrator).toContain('按影响范围扩大');
  });

  test('状态相同无新理由不重复验证：报告/复用已知结果（orchestrator 与 fixer 一致）', () => {
    expect(orchestrator).toContain('没有新理由时不重复验证');
    expect(orchestrator).toContain('报告/复用已知结果');
    expect(fixer).toContain('无新理由时不重复验证');
  });

  test('状态相同判定不以 git diff 文件名为准，不自动忽略配置/docs', () => {
    expect(orchestrator).toContain('git diff 文件名');
    expect(orchestrator).toContain('不自动忽略配置/文档');
  });

  test('合理例外需说明目的与范围（复验/TDD/竞态/合并跨模块/诊断扩大）', () => {
    expect(orchestrator).toContain('合理例外');
    expect(orchestrator).toContain('说明目的与范围');
    expect(orchestrator).toContain('明确诊断目的');
    expect(planner).toContain('合理例外');
  });

  test('边界：不设全量一次上限、不把测试总次数当浪费、文本约束不承诺强制模型行为', () => {
    expect(orchestrator).toContain('不设置"全量永远只跑一次"上限');
    expect(orchestrator).toContain('不把测试总次数当浪费');
    expect(orchestrator).toContain('不承诺能强制模型行为');
  });

  test('fixer 报告失败与复验理由：失败不截断、保留位置、回传归因', () => {
    expect(fixer).toContain('报告失败与复验理由');
    expect(fixer).toContain('不截断错误');
    expect(fixer).toContain('失败归因');
  });

  test('planner 方案须写明验证范围（定向/全量）与扩大条件', () => {
    expect(planner).toContain('验证范围与扩大条件（必须在方案中写明）');
    expect(planner).toContain('定向测试集/全量');
    expect(planner).toContain('扩大条件');
  });

  test('planner 验证任务放最后 Wave 时须注明范围，fixer 不自行扩大', () => {
    expect(planner).toContain('验证任务须注明执行范围（定向/全量）与扩大条件');
    expect(planner).toContain('fixer 只执行委派指定范围，不自行扩大');
  });
});

describe('聚合上界契约：单包硬上限与对称违规', () => {
  test('正向：聚合适用条件与单包硬上限必须可检索', () => {
    expect(orchestrator).toContain('聚合适用的条件');
    expect(orchestrator).toContain('单包硬上限');
    expect(orchestrator).toContain('诉求 ≤3');
    expect(orchestrator).toContain('模块域 ≤2');
    expect(orchestrator).toContain('跨模块交叉比对');
    expect(orchestrator).toContain('合成判定');
  });

  test('正向：派发前强制自检行与拆分优先级存在', () => {
    expect(orchestrator).toContain('粒度自检');
    expect(orchestrator).toContain('拆分维度优先级');
    expect(orchestrator).toContain('禁止按文件数拆分');
  });

  test('正向：汇总归属与对称违规声明存在', () => {
    expect(orchestrator).toContain('汇总归属');
    expect(orchestrator).toContain('禁止让某个证据包');
    expect(orchestrator).toContain('同属违规');
  });

  test('正向：自检清单含包体量自检项', () => {
    expect(orchestrator).toContain('包体量自检');
  });

  test('负向：反向压力"单个 task 调用是最后手段"不得残留', () => {
    expect(orchestrator).not.toContain('单个 task 调用是最后手段');
    expect(orchestrator).toContain('多派是正常形态');
  });

  test('planner：大小/复杂度是聚合上限而非拆分门槛', () => {
    expect(planner).toContain('不是拆分门槛');
    expect(planner).toContain('是聚合上限');
    expect(planner).toContain('单包硬上限');
  });
});

describe('并行委派条款：七条措辞级契约', () => {
  for (const [role, prompt] of [
    ['orchestrator', orchestrator],
    ['orchestrator-gpt', orchestratorGpt],
    ['planner', planner],
  ] as const) {
    test(`${role}：并行委派七条款锚串`, () => {
      for (const phrase of [
        '排程估算', '不排批次',        // ① 并行前置
        '保护目的', '已知可行手段',     // ② 目的与手段
        '按职责分文件', '调整写入归属', // ③ 文件归属与串行
        '移出关键路径', '隔离共享资源', // ④ 瓶颈反推
        '预计失效数', '最小改动推演',   // ⑤ 量化否决
        '一个写入目标', '一个只读结论', '回评估能否再拆', // ⑥ 任务粒度：单写入 / 单结论 / 回评估再拆
        '预估耗时', '15 分钟', '串行波次', // ⑦ 任务时长
      ]) {
        expect(prompt, `${role} 缺少短语：${phrase}`).toContain(phrase);
      }
    });
  }
});

describe('GPT 专用 orchestrator 变体（co-orchestrator-gpt）', () => {
  test('分诊交给 co-planner：方案须输出任务级别/阶段划分/验证级别/Wave 分组', () => {
    expect(orchestratorGpt).toContain('分诊交给 @co-planner');
    expect(orchestratorGpt).toContain('co-planner');
    expect(orchestratorGpt).toContain('[trivial]');
    expect(orchestratorGpt).toContain('[standard]');
    expect(orchestratorGpt).toContain('[complex]');
    expect(orchestratorGpt).toContain('Wave 分组');
  });

  test('orchestrator 不自行判定或修改任务级别/阶段/验证级别', () => {
    expect(orchestratorGpt).toContain('不自行判定');
  });

  test('阶段性修复：按阶段验收，失败归因定向重验', () => {
    expect(orchestratorGpt).toContain('阶段性修复');
    expect(orchestratorGpt).toContain('该阶段验收标准');
    expect(orchestratorGpt).toContain('定向修正最小范围');
  });

  test('批准语义：获批后不再逐波等待批准，trivial 直接派发', () => {
    expect(orchestratorGpt).toContain('不再逐波');
    expect(orchestratorGpt).toContain('直接派发');
  });

  test('验证分级：定向/扩大/全面', () => {
    expect(orchestratorGpt).toContain('定向');
    expect(orchestratorGpt).toContain('扩大');
    expect(orchestratorGpt).toContain('全面');
  });

  test('GPT 主代理把查文件交给队员，直接管理当前会话', () => {
    expect(orchestratorGpt).toContain('绝不亲自使用任何文件/代码操作工具');
    expect(orchestratorGpt).toContain('@co-explorer 查文件');
    expect(orchestratorGpt).toContain('主代理直接管理当前会话');
  });

  test('原 DS orchestrator 不含 GPT 专属短语（分诊交给 co-planner）', () => {
    expect(orchestrator).not.toContain('分诊交给 co-planner');
  });
});
