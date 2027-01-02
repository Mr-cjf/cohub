// test/helpers/deliverable.ts —— 交付文件回执行剥离工具（测试断言「正文 / 原文逐字」时用）
//
// 运行时在任务结束时把**固定交付文件**（`<workspace>/.cohub/deliverables/<taskId>#<attempt>.md`）
// 的回执头部行写进回执，且**不参与预算裁剪**（runs 在正文之外）：
//   · 成功（delegate / delegate_batch 的 job result）：结果**最前面**一行
//     `交付文件: <path>（<bytes> bytes，存在[，降级到 DSH 主目录]）\n`
//   · 失败（delegate_batch 的 job detail / error）：同样是最前面一行
//     （`交付文件: …` 或 `交付文件写入失败: …`）
//   · 失败（单发 delegate 的 err.message）：原文**之后**追加 `\n\n交付文件: …`
// 断言「正文 / 原文逐字等于预期」时先用本工具剥掉这些行：其余内容（含路由回执尾段）逐字保留。
//
// 与 src/deliverable.ts 的 formatDeliverableReceiptLine 文案同源（前缀两种：成功 / 写入失败）。

/** 单条交付文件回执行（两种前缀之一，匹配到行尾为止，不含换行） */
const RECEIPT = "交付文件(?:写入失败)?: [^\\n]*";
/** 原文之后追加的失败行（前面是 `\n\n`） */
const AFTER_TEXT = new RegExp("\\n\\n" + RECEIPT, "g");
/** 结果最前面的成功 / 批量失败行（以换行结束） */
const LEADING = new RegExp("^" + RECEIPT + "\\n");

/**
 * 剥掉交付文件回执行（前置成功行 / 后置失败行），其余文本逐字保留。
 * 非字符串（undefined / 非文本结果）返回空串，便于直接与预期字符串比较。
 */
export function stripDeliverableReceipts(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) return "";
  return value.replace(AFTER_TEXT, "").replace(LEADING, "");
}
