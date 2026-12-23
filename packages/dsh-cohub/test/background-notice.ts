// dsh-cohub/test/background-notice.ts —— 后台 job 回包文案契约门禁
//
// 覆盖（后台提交回执：DSH 完成通知优先，不推荐轮询 / wait:true / 前台切换 / 每轮 list）：
//   ① 单发 delegate 回包：回显 skill/jobId、DSH 完成通知优先、通知已内联完整正文直接使用、
//      缺正文才按 jobId 非阻塞读一次、按需核实任务状态/进度、被裁剪的受管任务用 delegate_control result 按 nextOffset 分页续读、取消保留；
//   ② 批量 delegate_batch 尾段：同口径 + 一次续步收齐 + 失败隔离；
//   ③ 反向断言：不得再出现 wait:true、前台切换、每轮 list、重复派发或唤醒次数承诺。
// 真实回包与 job 生命周期由 test/batch-background.ts 覆盖；本文件零依赖、不触宿主。
// 用法：node test/background-notice.ts（node >= 24 类型剥离）
import * as backgroundNotice from "../src/background-notice.ts";
import {
  formatBackgroundBatchNotice,
  formatBackgroundSubmittedNotice,
} from "../src/background-notice.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL"));
  if (cond) pass++; else fail++;
}
function group(title: string) {
  console.log("===== " + title + " =====");
}

async function main() {
  group("契约常量：不再对外声明唤醒次数（宿主及其配置决定，不是硬保证）");
  check("不再导出 BACKGROUND_MAX_WAKEUPS",
    !Object.prototype.hasOwnProperty.call(backgroundNotice, "BACKGROUND_MAX_WAKEUPS"));

  group("用例 1：单发 delegate 后台回包 —— DSH 完成通知优先");
  const single = formatBackgroundSubmittedNotice("co-fixer", "job-abc123");
  check("回显 skill 与 jobId", single.includes("已在后台启动：co-fixer（job: job-abc123）"));
  check("DSH 完成通知优先 + 默认等完成通知",
    single.includes("DSH 完成通知优先") && single.includes("默认等完成通知"));
  check("禁止反复 job_output / job_list、睡眠或空转、重复派发",
    single.includes("不要反复 job_output / job_list、睡眠或空转，也不要重复派发"));
  check("通知已内联完整正文时直接使用，不重复读",
    single.includes("通知已内联完整正文时直接使用，不要重复读"));
  check("缺正文时按 jobId 用 job_output 非阻塞读一次",
    single.includes("缺正文时，再按 jobId 用 job_output({ job_id: \"job-abc123\" }) 非阻塞读一次"));
  check("按需核实任务状态/进度",
    single.includes("按需核实任务状态/进度用 delegate_control({ action: \"status\", jobId: \"job-abc123\" })"));
  check("被裁剪的受管任务凭 jobId 用 delegate_control result 并按 nextOffset 分页续读",
    single.includes("被裁剪的受管任务凭 jobId 用 delegate_control({ action: \"result\", jobId: \"job-abc123\" }) 按 nextOffset 分页续读（仅已完成任务）"));
  check("取消用 job_kill", single.includes("取消用 job_kill({ job_id: \"job-abc123\" })"));
  check("不含 wait:true", !/wait\s*:\s*true/.test(single));
  check("不含前台切换 / 回退前台", !single.includes("前台切换") && !single.includes("回退前台"));
  check("不含每轮 list", !single.includes("每轮") && !single.includes("逐轮"));
  check("不含已移除的显式阻塞 / 只剩等待 / 空闲唤醒 / 无限续跑指令",
    !single.includes("显式阻塞依赖") && !single.includes("只剩等待")
    && !single.includes("正常结束当前轮") && !single.includes("空闲唤醒") && !single.includes("无限续跑"));

  group("用例 2：批量 delegate_batch 回包尾段 —— 同口径 + 一次续步收齐 + 失败隔离");
  const batch = formatBackgroundBatchNotice();
  check("含 jobId 占位 <jobId>", batch.includes("<jobId>"));
  check("DSH 完成通知优先 + 默认等完成通知",
    batch.includes("DSH 完成通知优先") && batch.includes("默认等完成通知"));
  check("禁止反复 job_output / job_list、睡眠或空转、重复派发",
    batch.includes("不要反复 job_output / job_list、睡眠或空转，也不要重复派发"));
  check("通知已内联完整正文时直接使用，不重复读",
    batch.includes("通知已内联完整正文时直接使用，不要重复读"));
  check("缺正文时按 jobId 用 job_output 非阻塞读一次 + 一次续步收齐",
    batch.includes("缺正文时，再按 jobId 用 job_output({ job_id: \"<jobId>\" }) 非阻塞读一次，一次续步收齐已完成且相关的结果"));
  check("按需核实任务状态/进度",
    batch.includes("按需核实任务状态/进度用 delegate_control({ action: \"status\", jobId: \"<jobId>\" })"));
  check("被裁剪的受管任务凭 jobId 用 delegate_control result 并按 nextOffset 分页续读",
    batch.includes("被裁剪的受管任务凭 jobId 用 delegate_control({ action: \"result\", jobId: \"<jobId>\" }) 按 nextOffset 分页续读（仅已完成任务）"));
  check("取消单项保留 job_kill", batch.includes("取消单项：job_kill({ job_id: \"<jobId>\" })"));
  check("失败隔离与后台继续运行",
    batch.includes("这些任务在后台继续运行，本轮正常结束不会中止它们；同一批里某一项失败不会取消其它已提交的 job。"));
  check("不含 wait:true", !/wait\s*:\s*true/.test(batch));
  check("不含前台切换 / 回退前台", !batch.includes("前台切换") && !batch.includes("回退前台"));
  check("不含每轮 list", !batch.includes("每轮") && !batch.includes("逐轮"));
  check("不含已移除的显式阻塞 / 只剩等待 / 空闲唤醒 / 无限续跑指令",
    !batch.includes("显式阻塞依赖") && !batch.includes("只剩等待")
    && !batch.includes("正常结束当前轮") && !batch.includes("空闲唤醒") && !batch.includes("无限续跑"));

  group("用例 3：两条回包的反向门禁 —— 不再保留旧等待机制与重复派发指令");
  check("都不出现 wait:true",
    !/wait\s*:\s*true/.test(single) && !/wait\s*:\s*true/.test(batch));
  check("都不出现前台切换",
    !single.includes("前台切换") && !batch.includes("前台切换"));
  check("都不出现每轮 list / 逐轮 list",
    !single.includes("每轮") && !single.includes("逐轮") && !batch.includes("每轮") && !batch.includes("逐轮"));
  check("都不承诺唤醒次数或无限续跑",
    !/空闲唤醒|无限续跑|最多连续\s*\d+\s*次/.test(single + batch));
  check("两者都声明已内联完整正文直接使用，只在缺正文时读一次，且不重复派发",
    single.includes("通知已内联完整正文时直接使用") && batch.includes("通知已内联完整正文时直接使用")
    && single.includes("缺正文时") && batch.includes("缺正文时")
    && single.includes("非阻塞读一次") && batch.includes("非阻塞读一次")
    && single.includes("也不要重复派发") && batch.includes("也不要重复派发"));
  check("两者都指向被裁剪的受管任务用 delegate_control result 按 nextOffset 分页，不引导传路径",
    single.includes("被裁剪的受管任务") && batch.includes("被裁剪的受管任务")
    && single.includes("按 nextOffset 分页续读") && batch.includes("按 nextOffset 分页续读")
    && !/locator|filePath|path\s*[:=]/i.test(single + batch));

  console.log("\n结果: " + pass + " passed, " + fail + " failed");
  if (fail > 0) process.exitCode = 1;
}

await main();
