/**
 * 内核级「一次派发的模型身份」只读元数据（run.model 形状 + 白名单清洗）。
 *
 * 背景：delegate.ts 过去从办公室模块 office-store.ts 导入 OfficeRunModel / cleanModelToken，
 * 形成内核 → 可选功能的反向依赖（T2）。把这两个通用定义迁回内核模块，派发层与生命周期服务
 * 只依赖本文件；office-store.ts 继续 re-export 保持对既有调用方（含办公室测试）兼容。
 *
 * 字段纪律（与 office-store 的 run.model 契约一致，五个字段封顶）：
 * - `source`：`activation`（本次派发真实交给 startActivation 的模型）/ `inherited-unresolved`
 *   （继承父会话、具体 id 未解析）/ `configuration`（仅 UI 配置态，不得进入运行态）；
 * - `inference` 恒为 `"unknown"`：宿主最终是否再降级 / 别名转接，本包无从证实；
 * - `fallback: "catalog"` 只在确实发生「目录首选模型回退」时才标。
 */
export type OfficeModelSource = "activation" | "inherited-unresolved" | "configuration";

/**
 * `run.model` 的唯一形状（严格白名单，五个字段封顶）。
 */
export interface OfficeRunModel {
  provider?: string;
  id?: string;
  source: OfficeModelSource;
  fallback?: "catalog";
  inference: "unknown";
}

const MODEL_FIELD_MAX = 120;

/**
 * 单个模型身份字段的可接受形态：单行、非空、无 URL / endpoint 痕迹。
 * 不合格时该字段整体省略（绝不把可疑字符串塞进快照）。
 */
export function cleanModelToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text === "" || text.length > MODEL_FIELD_MAX) return undefined;
  if (/[\r\n\t]/.test(text)) return undefined;
  if (text.includes("://") || text.includes("=")) return undefined;
  return text;
}
