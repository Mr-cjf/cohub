// dsh-cohub/test/background-notice.ts —— 后台 job 回包文案契约门禁
//
// 覆盖（诉求 2/3：默认等完成通知，而不是模型反复轮询）：
//   ① 单发 delegate 回包：默认等通知、只剩等待就结束本轮、唤醒由宿主及其配置决定（不承诺次数）、
//      通知缺正文才非阻塞读一次、显式阻塞依赖才 wait:true、通知缺失可手查恢复、取消能力保留；
//   ② 批量 delegate_batch 尾段：同口径 + 「一次续步收齐」+「通知带正文不重复读」；
//   ③ 反向断言：不得把 wait:true 写成默认/必需取法，不得把唤醒次数写成宿主硬保证。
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

  group("用例 1：单发 delegate 后台回包 —— 默认等完成通知");
  const single = formatBackgroundSubmittedNotice("co-fixer", "job-abc123");
  check("回显 skill 与 jobId", single.includes("co-fixer") && single.includes("job-abc123"));
  check("明确「默认等完成通知」", single.includes("默认等完成通知"));
  check("只剩等待 → 正常结束当前轮", single.includes("只剩等待就正常结束当前轮"));
  check("唤醒由宿主及其配置决定 + 不承诺次数",
    single.includes("由宿主及其配置决定") && single.includes("不保证次数"));
  check("不出现「最多连续 3 次」这类硬次数承诺",
    !/最多连续\s*\d+\s*次/.test(single));
  check("通知缺完整正文 → 非阻塞读一次",
    single.includes("若没有完整正文") && single.includes("非阻塞读一次"));
  check("禁止反复 job_output / job_list、睡眠或空转",
    single.includes("不要反复 job_output / job_list") && single.includes("睡眠或空转"));
  check("手工查询三种边界齐全（用户要求看进度 / 通知缺失 / 显式阻塞依赖）",
    single.includes("用户要求看进度") && single.includes("通知缺失") && single.includes("显式阻塞依赖"));
  check("通知缺失可手动查一次恢复", single.includes("手动查一次恢复"));
  check("显式阻塞依赖时才用 wait:true", single.includes("显式阻塞依赖时才用")
    && single.includes("wait: true"));
  check("取消能力保留（job_kill）", single.includes("job_kill"));
  // 反向断言：旧文案把 wait:true 写成「取结果」的首选，正是本次要消除的诱导
  check("不把 wait:true 说成取结果的默认做法",
    !single.includes("取结果：job_output") && !single.includes("结果必须 `job_output"));
  check("不声称无限推送（唯一出现处是否定句）", single.split("无限").length === 2
    && single.includes("不承诺无限续跑"));

  group("用例 2：批量 delegate_batch 回包尾段 —— 同口径 + 一次续步收齐");
  const batch = formatBackgroundBatchNotice();
  check("含 jobId 占位 <jobId>", batch.includes("<jobId>"));
  check("明确「默认等完成通知」", batch.includes("默认等完成通知"));
  check("只剩等待 → 正常结束当前轮", batch.includes("只剩等待就正常结束当前轮"));
  check("唤醒由宿主及其配置决定 + 不承诺次数",
    batch.includes("由宿主及其配置决定") && batch.includes("不保证次数"));
  check("不出现「最多连续 3 次」这类硬次数承诺",
    !/最多连续\s*\d+\s*次/.test(batch));
  check("一次续步收齐已完成且相关的结果", batch.includes("一次续步收齐已完成且相关的结果"));
  check("禁止反复 job_output / job_list", batch.includes("禁止反复 job_output / job_list"));
  check("通知已带完整正文 → 不重复读", batch.includes("通知已带完整正文时不要重复读"));
  check("通知缺失可手动查一次恢复", batch.includes("手动查一次恢复"));
  check("显式阻塞依赖时才手查 wait:true", batch.includes("显式阻塞依赖时才手查") && batch.includes("wait: true"));
  check("取消单项保留 job_kill", batch.includes('job_kill({ job_id: "<jobId>"})') || batch.includes("job_kill({ job_id: \"<jobId>\" })"));
  // 反向断言：旧回包以「取单项结果：job_output({job_id, wait:true})」开头推荐轮询式取值
  check("不把 wait:true 说成取单项结果的默认做法", !batch.includes("取单项结果：job_output"));

  group("用例 3：两条回包都不伪造宿主能力（人数/次数/推送面）");
  check("单发不承诺「无限」续跑", single.includes("不承诺无限续跑"));
  check("批量不承诺「无限」续跑", batch.includes("不承诺无限续跑"));
  check("两者都要求只在缺正文时读取（不重复读同一正文）",
    single.includes("若没有完整正文") && batch.includes("若没有完整正文"));

  console.log("\n结果: " + pass + " passed, " + fail + " failed");
  if (fail > 0) process.exitCode = 1;
}

await main();
