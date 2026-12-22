// src/native-takeover.ts —— 批4「入口瘦身」的恢复开关真值源（服务端 + 客户端共用语义）。
//
// 原生整合后，cohub 自有的 3 个入口默认停用，交给 DSH 原生能力接管：
//   - todoReminder    → 原生任务/待办提醒（cohub 的 todo-gate 收尾闸门 + todo-nudge 委派后提醒停用，避免双提醒）
//   - compactConfirm  → 原生 /compact 与自动压缩（cohub 的确认按钮 / 压力建议 / 交接草稿入口停用）
//   - jobOutputView   → 原生 jobs 展示与完成通知（cohub 的 job_output 自定义结果卡停用，不遮蔽原生视图）
//
// 三个开关都是「恢复 cohub 旧入口」的兜底旋钮，默认 false；只有显式置 true 才恢复。
// 读取容错：volatile holder（{ get() }）、普通对象、undefined / 残缺结构一律不抛（旧宿主 / 测试桩
// 传进来的 config 可能根本没有 nativeTakeover 字段）。

export interface NativeTakeoverConfig {
  /** true = 恢复 cohub 旧提醒（todo-gate + todo-nudge）；默认 false = 由原生提醒接管 */
  todoReminder: boolean;
  /** true = 恢复 cohub 上下文整理入口（确认按钮 / 压力建议 / 交接稿）；默认 false = 原生 /compact 接管 */
  compactConfirm: boolean;
  /** true = 恢复 cohub job_output 自定义结果视图；默认 false = 原生 jobs 视图接管 */
  jobOutputView: boolean;
}

export const NATIVE_TAKEOVER_DEFAULTS: Readonly<NativeTakeoverConfig> = Object.freeze({
  todoReminder: false,
  compactConfirm: false,
  jobOutputView: false,
});

/** 把 volatile holder / 普通对象 / 缺失值归一成「缺失即 false」的三键布尔对象。 */
export function resolveNativeTakeover(value: unknown): NativeTakeoverConfig {
  let raw: unknown = value;
  try {
    const holder = value as { get?: () => unknown } | null | undefined;
    if (holder !== null && typeof holder === "object" && typeof holder.get === "function") {
      raw = holder.get();
    }
  } catch {
    raw = undefined;
  }
  const obj = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    todoReminder: obj.todoReminder === true,
    compactConfirm: obj.compactConfirm === true,
    jobOutputView: obj.jobOutputView === true,
  };
}

/** 单键读取：只有严格 === true 才算恢复（'true' / 1 / 缺失一律按默认停用）。 */
export function nativeTakeoverEnabled(value: unknown, key: keyof NativeTakeoverConfig): boolean {
  return resolveNativeTakeover(value)[key] === true;
}
