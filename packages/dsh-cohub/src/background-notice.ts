// dsh-cohub/src/background-notice.ts
//
// 后台 job 的**回包文案契约**（单发 delegate / 批量 delegate_batch 共用）。
//
// 只做提示，不改任务语义：job 仍由宿主在完成时推送事件；是否在 owner 空闲时自动开新一轮
// （空闲唤醒）由宿主及其配置决定 —— 这里不承诺次数，也不承诺无限续跑。job_output /
// job_list / job_kill 全部保留。这里统一的默认策略是「等完成通知」而不是「模型反复轮询」：
//   · 推荐路径 = 先做独立工作 → 只剩等待就正常结束本轮 → 完成事件缺正文才非阻塞读一次；
//   · wait: true 只在「有显式阻塞依赖」时使用，不再是推荐默认示例；
//   · 通知已带完整正文时不得重复读取；
//   · 通知缺失（长时间无回包）时可以手动查一次状态恢复，不是无限等待。
// 测试：test/background-notice.ts（文案契约）+ test/batch-background.ts（真实回包）。

/** 单发 delegate 后台提交后的回包文案（含手工查询 / 取消的边界说明）。 */
export function formatBackgroundSubmittedNotice(skillName: string, jobId: string): string {
  return "已在后台启动：" + skillName + "（job: " + jobId + "）。"
    + "默认等完成通知：先做别的独立工作；只剩等待就正常结束当前轮，"
    + "完成通知与空闲唤醒由宿主及其配置决定（不保证次数，也不承诺无限续跑）。"
    + "收到完成事件时若没有完整正文，再对 job_output({ job_id: \"" + jobId + "\" }) 非阻塞读一次；"
    + "不要反复 job_output / job_list、睡眠或空转。"
    + "用户要求看进度、通知缺失（可手动查一次恢复）或显式阻塞依赖时才用 job_output({ job_id: \"" + jobId + "\", wait: true })；取消用 job_kill。"
    + "等待期间可以继续派发别的任务或推进其他工作（后台任务不计入当前批次耗时）。";
}

/** delegate_batch 后台汇总的回包尾段（jobId 列表由调用方在前面逐项渲染）。 */
export function formatBackgroundBatchNotice(): string {
  return "\n默认等完成通知：先做其它独立工作，只剩等待就正常结束当前轮"
    + "（完成通知与空闲唤醒由宿主及其配置决定，不保证次数，也不承诺无限续跑）。\n"
    + "收到完成事件时若没有完整正文，再按 jobId 用 job_output({ job_id: \"<jobId>\" }) 非阻塞读一次，"
    + "一次续步收齐已完成且相关的结果；禁止反复 job_output / job_list、睡眠或空转。\n"
    + "只有用户明确要看进度、通知缺失（可手动查一次恢复）或显式阻塞依赖时才手查（必要时 wait: true）；通知已带完整正文时不要重复读。"
    + "取消单项：job_kill({ job_id: \"<jobId>\" })。\n"
    + "这些任务在后台继续运行，本轮正常结束不会中止它们；同一批里某一项失败不会取消其它已提交的 job。\n\n";
}
