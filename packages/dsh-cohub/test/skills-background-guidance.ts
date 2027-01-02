// dsh-cohub/test/skills-background-guidance.ts —— 调度提示契约：受管任务结果读取口径
// 覆盖：orchestrator / co-team-lead 两个纯调度技能的 result 读取契约（旧 locator 再委派读法替换）、
//       受托角色 explorer / fixer / planner 的完整输出与旧 locator 再委派指引清除、
//       orchestrator 白名单文案与运行时角色快照/团队名单的一致性、
//       README / CHANGELOG [0.18.0] 同步说明；并校验生成物 src/skills.ts 与 src/client/role-catalog.data.js。
// 定位：只读 skills/*.md、包根文档与两份生成物；不触宿主、不联网、与 cwd 无关。
// 用法：node test/skills-background-guidance.ts（node >= 24 类型剥离）
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const PKG_DIR = fileURLToPath(new URL("../", import.meta.url));
const normalize = (text: string): string => text.replace(/\r\n/g, "\n");
const readSkill = (name: string): string => normalize(readFileSync(PKG_DIR + "skills/" + name + ".md", "utf-8"));
const readDoc = (name: string): string => normalize(readFileSync(PKG_DIR + name, "utf-8"));

const orchestrator = readSkill("orchestrator");
const teamLead = readSkill("co-team-lead");
const readme = readDoc("README.md");
const changelog = readDoc("CHANGELOG.md");
const explorer = readSkill("explorer");
const fixer = readSkill("fixer");
const planner = readSkill("planner");
const generatedRaw = readDoc("src/skills.ts");
const catalogRaw = readDoc("src/client/role-catalog.data.js");
const { COHUB_SKILLS } = await import(pathToFileURL(PKG_DIR + "src/skills.ts").href);
const { ROLE_CATALOG } = await import(pathToFileURL(PKG_DIR + "src/client/role-catalog.data.js").href);
const generated = (name: string): string => normalize(COHUB_SKILLS.find((s: { name: string; content: string }) => s.name === name)?.content ?? "");
const generatedBrief = (name: string): string => COHUB_SKILLS.find((s: { name: string; brief: string }) => s.name === name)?.brief ?? "";
const catalogRole = (name: string): { content?: string; brief?: string } => ROLE_CATALOG.roles[name] ?? {};

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
  console.log(`  ${name}: ${cond ? "PASS" : "FAIL"}`);
  if (cond) pass++; else fail++;
}
function group(title: string): void {
  console.log(`===== ${title} =====`);
}
function between(text: string, start: string, end: string): string {
  const i = text.indexOf(start);
  if (i < 0) return "";
  const j = text.indexOf(end, i + start.length);
  return j < 0 ? text.slice(i) : text.slice(i, j);
}

const RESULT_CALL = 'delegate_control({ action: "result", jobId, offset: 0, limit: 4096 })';

const orchResultSection = between(orchestrator, "**受管任务结果读取", "### 规则 3");
const leadResultSection = between(teamLead, "### 结果读取", "## 禁止事项");
const readmeResultSection = between(readme, "**被裁剪的受管任务结果**", "\n\n");
const changelog018 = between(changelog, "## [0.18.0]", "## [0.17.0]");

/** 纯调度角色与用户文档共同的受管结果读取契约。 */
function checkResultContract(prefix: string, section: string): void {
  check(`${prefix}·段落存在且非空`, section.length > 200);
  check(`${prefix}·按原 taskId 或 jobId 调 result`, section.includes(RESULT_CALL) && section.includes("taskId"));
  check(`${prefix}·offset/limit 按 UTF-8 字节，limit 4..8192（默认 4096）`, section.includes("UTF-8 字节") && section.includes("4..8192") && section.includes("4096"));
  check(`${prefix}·按 nextOffset 与 hasMore 按需续读`, section.includes("nextOffset") && section.includes("hasMore") && (section.includes("按需续读") || section.includes("按需继续")));
  check(`${prefix}·通知优先，缺正文才非阻塞 job_output 一次`, section.includes("不重复读") && section.includes("job_output({ job_id })") && section.includes("非阻塞读一次"));
  check(`${prefix}·仅 completed 可读，未完成 INVALID_STATE 不轮询`, section.includes("state=completed") && section.includes("INVALID_STATE"));
  check(`${prefix}·原文过期或不可用如实说明`, section.includes("原文过期或不可用") && section.includes("如实说明"));
  check(`${prefix}·不得凭 locator/路径读取任务`, section.includes("不得凭 locator/路径读取任务") && section.includes("path"));
  check(`${prefix}·仅适用受管任务，非任务来源仍走委派`, section.includes("仅适用于受管任务") && section.includes("非任务来源"));
}

// ---- 用例 1：orchestrator 受管任务结果读取契约 ----
group("用例 1：orchestrator 受管任务结果读取契约");
checkResultContract("orchestrator", orchResultSection);
check("orchestrator·明示不再为读任务结果派子代理", orchResultSection.includes("不再为读任务结果派子代理") && orchResultSection.includes("也不再派 co-explorer 按 locator 路径读行段"));
check("orchestrator·输出契约改走 result（不再派子代理按 locator 读行段）", orchestrator.includes("不再派子代理按 locator 读行段"));

// ---- 用例 2：orchestrator 旧再委派读法已清除，非任务来源纪律保留 ----
group("用例 2：orchestrator 旧读法清除与规则 2 边界");
check("规则 2 写 / 执行禁令未被放宽（只读 read 仅限交付文件/任务书指定文件）",
  orchestrator.includes("禁止写 / 执行类工具") && orchestrator.includes("只允许用 `read` 读取子代理交付文件"));
check("工作区只读排查仍走 co-explorer", orchestrator.includes("读取文件（非交付文件）/搜索代码/查看 git diff → co-explorer"));
check("非任务来源 locator 仍按原委派纪律（同一 locator 最多派 2 次）", orchestrator.includes("同一 locator 最多派 2 次"));
check("输出契约仍不设字数上限、不要求子代理自行压缩", orchestrator.includes("不给子代理设字数上限") && orchestrator.includes("不要要求子代理自行压缩"));
check("旧短语「locator 读取走委派」已清除", !orchestrator.includes("locator 读取走委派"));
check("旧短语「一律派 co-explorer 按行段读」已清除", !orchestrator.includes("一律派 co-explorer 按行段读"));
check("旧短语「再派一个子代理按该 locator 读行段」已清除", !orchestrator.includes("再派一个子代理按该 locator 读行段"));
check("旧短语「locator 例外」已清除", !orchestrator.includes("locator 例外"));
check("旧「需要明细时派子代理按 locator 读行段」已清除", !orchestrator.includes("需要明细时派子代理按 locator 读行段") && !orchestrator.includes("需要明细时**再派一个子代理"));
check("「如何取结果」同步 result 契约", orchestrator.includes(RESULT_CALL) && orchestrator.includes("不能凭 locator/路径读取任务"));
check("自检清单包含受管任务结果读取项", orchestrator.includes("**本轮要读被裁剪的任务结果吗？**"));

// ---- 用例 3：co-team-lead 结果读取契约 ----
group("用例 3：co-team-lead 受管任务结果读取契约");
checkResultContract("co-team-lead", leadResultSection);
check("co-team-lead·小节标题明示不按 locator 再委派", teamLead.includes("### 结果读取（受管任务不按 locator 再委派）"));
check("co-team-lead·规则 7 指向 result 结果读取", teamLead.includes('改用下方「结果读取」的 `delegate_control({ action: "result" })` 按需续读，不再派子代理按 locator 读行段'));
check("co-team-lead·说明 result 属调度工具、不违反禁令", leadResultSection.includes("不违反"));
check("co-team-lead·明示不要再为读任务结果派子代理按落盘 locator 读行段", leadResultSection.includes("不要为读取受管任务结果再派子代理按落盘 locator 读行段"));

// ---- 用例 4：co-team-lead 禁止事项保留、旧读法清除 ----
group("用例 4：co-team-lead 边界保留");
check("保留纯调度文件禁令", teamLead.includes("禁止亲自写代码、改文件、跑构建"));
check("通知优先口径保留", teamLead.includes("通知已含结果/正文时直接采用，不重复读"));
check("旧短语已清除", !teamLead.includes("再派一个子代理按该 locator 读行段") && !teamLead.includes("locator 读取走委派"));

// ---- 用例 5：README 同步 ----
group("用例 5：README 同步");
checkResultContract("README", readmeResultSection);
check("README·新增「被裁剪的受管任务结果」说明", readme.includes("**被裁剪的受管任务结果**"));
check("README·delegate_control 动作列表含 result", readme.includes("`list` / `status` / `result` / `steer` / `pause` / `resume` / `cancel`"));
check("README·result 按 taskId/jobId 仍只读已完成受管任务最终文本", readme.includes("`result` 按 `taskId` / `jobId` 读已完成受管任务的最终文本") && readmeResultSection.includes("仅 `state=completed` 的任务可读"));
check("README·独立续作按 continuationId 读正文，不放宽旧任务结果限制", readme.includes("或按 `continuationId` 读独立续作正文") && readme.includes("原 job / task 的终态及旧 `result` 均不改写"));
check("README·保留等待与按需查询说明", readme.includes("通知已带结果或完整正文时直接使用，不重复读") && readme.includes('delegate_control({ action: "status" })'));

// ---- 用例 6：CHANGELOG [0.18.0] 同步 ----
group("用例 6：CHANGELOG [0.18.0] 同步");
check("0.18.0 段存在", changelog018.length > 200);
check("保留委派提示词与文档口径更正条目", changelog018.includes("简化回执与提示词口径") && changelog018.includes("委派技能源文档、brief、README、配置注释"));
check("记录受管任务结果读取口径", changelog018.includes("完成通知与受管结果分页") && changelog018.includes("结果优先采用 DSH 完成通知"));
check("记录不再按 locator 读取受管结果，改按 taskId/jobId 直接读取",
  /不得凭 locator\s*\/\s*路径读取任务/.test(changelog018)
  && changelog018.includes('可按 `taskId` / `jobId` 调用 `delegate_control({ action: "result", offset, limit })` 读取原文'));
check("记录 result 调用形状与 UTF-8 字节 / limit 范围（默认 4096）",
  changelog018.includes('delegate_control({ action: "result", offset, limit })')
  && changelog018.includes("`taskId` / `jobId`") && changelog018.includes("UTF-8 字节")
  && changelog018.includes("4..8192") && changelog018.includes("默认 4096"));
check("记录 nextOffset / hasMore 续读", changelog018.includes("nextOffset") && changelog018.includes("hasMore") && changelog018.includes("续读"));
check("记录仅 completed 可读、过期或不可用如实说明", changelog018.includes("state=completed") && changelog018.includes("原文过期或不可用") && changelog018.includes("如实说明"));
check("记录不得凭 locator/路径读取任务、非任务来源纪律不变",
  /不得凭 locator\s*\/\s*路径读取任务/.test(changelog018)
  && changelog018.includes("非任务来源的 locator 纪律不变"));

// ---- 用例 7：受托角色（explorer / fixer / planner）源与生成物 ----
group("用例 7：受托角色完整输出保留、旧 locator 再委派指引清除（源 + 生成物）");
const roleCases: Array<[string, string, string, string]> = [
  ["co-explorer", "explorer", explorer, "不要为卡字数删掉结论、证据或行号"],
  ["co-fixer", "fixer", fixer, "不要为卡字数删掉关键 diff 片段或行号"],
  ["co-planner", "planner", planner, "需要更多篇幅就完整写出"],
];
for (const [name, file, src, keep] of roleCases) {
  check(`${file}·源不再要求再派子代理按 locator 读行段`, !src.includes("再派一个子代理按 locator") && !src.includes("主代理没有 read 工具") && !src.includes("它会再派一个子代理"));
  check(`${file}·源保留完整输出（不设字数上限/完整写出）`, src.includes(keep) && (file === "planner" || src.includes("不设字数上限")));
  check(`${file}·源改为调度者按原 jobId/taskId 用 result 取回`, src.includes("受管任务") && src.includes("调度者") && src.includes('delegate_control({ action: "result" })') && src.includes("jobId") && src.includes("taskId"));
  check(`${name}·生成物 src/skills.ts 与源一致`, generated(name) === src);
  check(`${name}·生成物 role-catalog 与源一致`, normalize(catalogRole(name).content ?? "") === src);
}
check("src/skills.ts 全文已清除旧再委派指引", !generatedRaw.includes("再派一个子代理按 locator") && !generatedRaw.includes("主代理没有 read 工具"));
check("role-catalog.data.js 全文已清除旧再委派指引", !catalogRaw.includes("再派一个子代理按 locator") && !catalogRaw.includes("主代理没有 read 工具"));
for (const name of ["co-explorer", "co-fixer"]) {
  const brief = generatedBrief(name);
  check(`${name}·brief 不再要求 ≤3000 字/超长写文件`, !brief.includes("超长写文件") && !brief.includes("≤3000 字") && brief.includes("不设字数上限") && brief.includes("不自行压缩") && brief.includes("delegate_control"));
  check(`${name}·brief 长度 ≤300 字（不触发生成脚本告警）`, brief.length > 0 && brief.length <= 300);
  check(`${name}·role-catalog brief 同步`, catalogRole(name).brief === brief);
}
check("role-catalog.data.js 已清除旧 brief「超长写文件」", !catalogRaw.includes("超长写文件") && !generatedRaw.includes("超长写文件"));

// ---- 用例 8：纯调度技能白名单文案与运行时规则一致（源 + 生成物） ----
group("用例 8：纯调度白名单文案对齐运行时规则（源 + 生成物）");
const skillHintSection = between(orchestrator, "- `skill` 的**内置角色名称提示**", "填了运行时不可用");
check("orchestrator·源不再写死角色总数或唯一合法值", !orchestrator.includes("13 个") && !orchestrator.includes("12 个") && !orchestrator.includes("13 选 1") && !orchestrator.includes("内置默认角色名单"));
check("orchestrator·源明示以下为部分常用角色示例（静态提示、非唯一合法名单）", skillHintSection.includes("以下为部分常用角色示例") && skillHintSection.includes("非唯一合法名单") && skillHintSection.includes("静态名称提示"));
check("orchestrator·角色示例含写作组与通用团队角色（与运行时内置名单一致）", ["co-oracle", "co-explorer", "co-librarian", "co-designer", "co-fixer", "co-observer", "co-council", "co-rule-user", "co-rule-project", "co-rule-app", "co-planner", "co-cordis", "co-orchestrator", "co-outliner", "co-writer", "co-editor", "co-team-lead", "co-team-member"].every((n) => skillHintSection.includes(n)));
check("orchestrator·源以运行时角色快照及当前团队名单为准（自定义角色/禁用/限员含 activeTeam 不绕过）", orchestrator.includes("运行时角色快照及当前团队名单为准") && orchestrator.includes("config.customRoles") && orchestrator.includes("config.disabledSkills") && orchestrator.includes("按当前团队限员") && skillHintSection.includes("activeTeam") && skillHintSection.includes("不得绕过"));
check("orchestrator·自检清单不再写死角色总数并同步运行时口径", orchestrator.includes("skill 在运行时角色快照与当前团队名单内") && orchestrator.includes("常用内置角色示例见委派契约") && orchestrator.includes("必须命中运行时角色快照") && orchestrator.includes("并受当前团队名单与 `config.disabledSkills` 约束"));
check("co-orchestrator·生成物与源一致（skills.ts + role-catalog）", generated("co-orchestrator") === orchestrator && normalize(catalogRole("co-orchestrator").content ?? "") === orchestrator);
check("co-orchestrator·生成物保留运行时白名单口径且无旧文案", generated("co-orchestrator").includes("以下为部分常用角色示例") && generated("co-orchestrator").includes("config.customRoles") && generated("co-orchestrator").includes("常用内置角色示例见委派契约") && !generatedRaw.includes("13 个合法值") && !catalogRaw.includes("13 个合法值") && !generatedRaw.includes("内置默认角色名单") && !catalogRaw.includes("内置默认角色名单"));
check("co-team-lead·生成物与源一致（skills.ts + role-catalog）", generated("co-team-lead") === teamLead && normalize(catalogRole("co-team-lead").content ?? "") === teamLead);
check("co-team-lead·生成物保留受管任务 result 读取与不按 locator 再委派", generated("co-team-lead").includes("受管任务不按 locator 再委派") && generated("co-team-lead").includes('delegate_control({ action: "result" })') && normalize(catalogRole("co-team-lead").content ?? "").includes("受管任务不按 locator 再委派"));
check("co-orchestrator·role-catalog brief 含后台通知口径", (catalogRole("co-orchestrator").brief ?? "") === generatedBrief("co-orchestrator") && generatedBrief("co-orchestrator").includes("通知已含结果不重复读"));

// ---- 用例 9：非受管场景的合理规则保留 ----
group("用例 9：非受管场景合理规则保留（源 + 生成物）");
check("orchestrator·源保留非任务来源 locator 委派纪律（同一 locator 最多派 2 次）", orchestrator.includes("非任务来源") && orchestrator.includes("同一 locator 最多派 2 次"));
check("orchestrator·源保留只读排查走 co-explorer 与写 / 执行禁令", orchestrator.includes("读取文件（非交付文件）/搜索代码/查看 git diff → co-explorer") && orchestrator.includes("禁止写 / 执行类工具"));
check("co-orchestrator·生成物保留非任务来源与写 / 执行禁令", generated("co-orchestrator").includes("同一 locator 最多派 2 次") && generated("co-orchestrator").includes("非任务来源") && generated("co-orchestrator").includes("禁止写 / 执行类工具"));
check("co-explorer·源与生成物保留可写但默认不改项目文件边界", explorer.includes("可写（默认不改项目文件）：检查并报告，不修改项目文件") && generated("co-explorer").includes("可写（默认不改项目文件）：检查并报告，不修改项目文件"));
check("co-fixer·源与生成物保留不研究/不委派/可写边界", fixer.includes("不进行外部研究") && fixer.includes("不委派或启动子代理") && fixer.includes("edit/write 用于目标源码修改") && generated("co-fixer").includes("不进行外部研究") && generated("co-fixer").includes("edit/write 用于目标源码修改"));
check("co-planner·源与生成物保留禁止再委派与可写落盘边界", planner.includes("禁止调用 `delegate_batch`") && planner.includes("可写（默认不改项目文件）") && planner.includes("长计划先写") && generated("co-planner").includes("禁止调用 `delegate_batch`") && generated("co-planner").includes("可写（默认不改项目文件）"));

// ---- 用例 10：小任务 / 分段交付不削弱既有粒度、并行与验证纪律 ----
group("用例 10：小任务与分段交付纪律");
check("orchestrator·默认单一可验收交付物，上限不是默认塞满", orchestrator.includes("单一交付物 + 一个可独立验收的问题 + 明确输入/范围/完成标准") && orchestrator.includes("是上限、不是默认塞满") && orchestrator.includes("不按文件数硬拆"));
check("orchestrator·超预算事前拆分，连续两次超时仍强制拆包", orchestrator.includes("预计超出单轮预算就事前先拆") && orchestrator.includes("同一个子代理任务连续超时两次 → 必须拆任务，不得原样重试"));
check("orchestrator·分段回执有四项，未完成或未验证不报 completed", orchestrator.includes("已完成 / 证据 / 未决 / 下一步") && orchestrator.includes("未完成或未验证的段/任务不得标 `completed`"));
check("orchestrator·复用已确认阶段，整合只解决依赖冲突不重跑探索", orchestrator.includes("已确认的阶段结果直接复用") && orchestrator.includes("整合段只解决段间依赖 / 冲突") && orchestrator.includes("不重新全量探索"));
check("orchestrator·保留并行前提与写冲突边界", orchestrator.includes("可独立执行验收且无实依赖/写冲突的**所有小任务**同批并行") && orchestrator.includes("未解除写冲突的任务不入同一批"));
check("orchestrator·分段不绕过必要重验与落盘副作用核验", orchestrator.includes("证据不足就必要重验") && orchestrator.includes("保留用户要求、TDD、竞态/稳定性计划性重复与相关变更后的复验") && orchestrator.includes("必须用 `git status` / `git diff` 核对落盘副作用"));

// ---- 用例 11：stop 后续作与旧暂停恢复、原任务结果严格分流 ----
group("用例 11：stop 后显式续作契约");
const orchHandoff = between(orchestrator, "**stop 后原会话续作", "<自检清单>");
const readmeHandoff = between(readme, "### 超时交接与裁决通道", "### 设置页");
check("orchestrator / README·stop 不自动重派或启动续作", [orchestrator, readmeHandoff].every((text) => text.includes("不自动重派或启动续作")));
check("orchestrator / README·确认 stop 且窗口内复用原会话，不新建", [orchHandoff, readmeHandoff].every((text) => text.includes("`stop` 成功") && text.includes("600000ms") && text.includes("schedule.handoffReuseTtlMs") && text.includes("`childSessionId`") && text.includes("不新建会话")));
check("orchestrator / README·显式 resume 提供 message 和幂等键，只受理不报完成", [orchHandoff, readmeHandoff].every((text) => text.includes('delegate_control({ action: "resume", jobId, message, idempotencyKey })') && text.includes("continuationId") && text.includes("pending") && (text.includes("不能报完成") || text.includes("不是完成")) && (text.includes("不换键重复启动") || text.includes("不得换键重复启动"))));
check("orchestrator / README·旧无 message 的 resume 仍是暂停恢复", orchestrator.includes("不带 `message` 的旧 resume 仍只用于暂停恢复，保留原宿主能力门控") && readme.includes("不带 `message` 的 `resume` 释放暂停") && readme.includes("不能与暂停恢复混用"));
check("orchestrator / README·续作完成按独立 id 分页，不改原终态或结果", [orchHandoff, readmeHandoff].every((text) => text.includes('delegate_control({ action: "result", continuationId, offset: 0, limit: 4096 })') && text.includes("UTF-8 字节") && text.includes("终态") && text.includes("不改写")));
check("orchestrator / README·失效如实拒绝，不承诺跨重启或权限恢复安全", [orchHandoff, readmeHandoff].every((text) => text.includes("窗口超期、进程重启或记录不可得") && text.includes("不静默改建新会话") && text.includes("toolFilter") && text.includes("最终实现与验收为准")));
// README 的 JSON 示例是公开工具参数，而非成功回执；限定键可防止混用旧任务与续作结果入口。
const handoffExamples = [...readmeHandoff.matchAll(/```json\s*\n([^`]+)```/g)].map((match) => JSON.parse(match[1]));
check("README·status / resume / result 示例参数与两条结果入口分流", handoffExamples.length === 3
  && JSON.stringify(Object.keys(handoffExamples[0]).sort()) === JSON.stringify(["action", "jobId"])
  && handoffExamples[0].action === "status" && handoffExamples[0].jobId.length > 0
  && JSON.stringify(Object.keys(handoffExamples[1]).sort()) === JSON.stringify(["action", "idempotencyKey", "jobId", "message"])
  && handoffExamples[1].action === "resume" && handoffExamples[1].jobId === handoffExamples[0].jobId
  && handoffExamples[1].message.length > 0 && handoffExamples[1].idempotencyKey.length > 0
  && JSON.stringify(Object.keys(handoffExamples[2]).sort()) === JSON.stringify(["action", "continuationId", "limit", "offset"])
  && handoffExamples[2].action === "result" && handoffExamples[2].continuationId.length > 0
  && handoffExamples[2].offset === 0 && handoffExamples[2].limit === 4096);

console.log("");
const allOk = fail === 0;
console.log(`结果: ${pass} PASS / ${fail} FAIL`);
console.log(allOk ? "✅ 全部 PASS" : "❌ 存在 FAIL");
process.exit(allOk ? 0 : 1);
