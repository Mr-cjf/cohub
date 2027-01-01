// src/stop-reason.ts —— 宿主 stopReason 的「输出上限截断」口径（delegate / delegate_batch / 测试共用）
//
// 背景：宿主在「输出达到 maxTokens 上限」时返回 stopReason="max-tokens"（不是错误，
// 只是没写完）。旧实现只把 stopReason === "completed" 当成功，max-tokens 直接落失败路径：
// 已产出的 partial 被丢弃、父代理也看不出这是截断。这里收一份**纯函数**口径，
// 避免各处各写一套字符串比较，也便于单测直接覆盖。

/** 宿主输出上限中断的 stopReason（宿主固定返回 kebab-case，大小写敏感）。 */
export const MAX_TOKENS_STOP_REASON = "max-tokens" as const;

/** 是否为「输出上限截断」的 stopReason（只认 max-tokens；未知 reason 一律不认，保守）。 */
export function isTruncatedStopReason(reason: unknown): boolean {
  return reason === MAX_TOKENS_STOP_REASON;
}

/** 截断结果的头部标记（放在 partial 正文之前，供父代理一眼看出「这是截断后的部分产出」）。 */
export const TRUNCATED_RESULT_HEADER =
  "[输出上限截断 · truncated: true · stopReason: \"max-tokens\"]\n"
  + "子代理输出达到上限被截断，以下为已产出部分；可 resume 继续或拆分任务重试。";

/** 结果回执头部：标记 + 提示 + 空行（接在 partial 正文之前）。 */
export function formatTruncatedResultHeader(): string {
  return TRUNCATED_RESULT_HEADER + "\n\n";
}

/** 失败出口的尾部标注（单发 delegate 抛错 / 后台 job detail：partial 原文已在前面）。 */
export function formatTruncatedFailureFooter(): string {
  return "\n\n[输出上限截断 · stopReason: \"max-tokens\"]\n"
    + "子代理输出达到上限被截断，上方为已产出部分；可 resume 继续或拆分任务重试。";
}
