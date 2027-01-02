// src/result-budget.ts —— 子代理结果的「契约保留 + 预算裁剪 + 落盘定位」
//
// 背景：父会话把子代理结果全文回传并永久驻留历史（delegate.ts 成功路径、delegate_batch.ts
// 把 N 份全文拼进一个 tool_result），一个子代理动辄 3–8k 字符，父侧每一轮都要重发。
//
// 落盘复用平台既有 spill 能力（不另造一套）：
//   - 本机 host 层已挂载 @deepseek-ai/dsh-spill-local + @deepseek-ai/dsh-spill-policy
//     （~/.dsh/profiles/node_modules/@deepseek-ai/dsh-base/cordis.patch.yml，maxInlineBytes: 50000）；
//   - 后端通过 ctx.get("spillStore") 取得（与官方消费方 @deepseek-ai/dsh-spill-policy
//     lib/index.js:119 完全相同的取法）；
//   - saveText({ owner, source, suggestedName, content }) 返回 { locator, bytes, retrievalHint }；
//     对 dsh-spill-local 而言 locator 就是绝对文件路径（lib/index.js:564 SpillLocator(saved.path)），
//     retrievalHint 是 "Use read with offset/limit, or grep this path to search within it."，
//     因此模型侧用现有 read / grep 工具即可读回，**不新增任何工具**；
//   - 落盘失败（无后端 / 无会话归属 / 磁盘或权限错误）一律 fail-soft：绝不因为写盘失败而丢掉结果。
//
// 同步约束：裁剪核心 planResultBudget / applyResultBudget 是纯同步函数（无 I/O、无 await、
// 无外部依赖）；落盘必须 await（平台 SpillStore.saveText 是 async，见 dsh-spill-local
// lib/index.js:556），因此只有 spillFullText / budgetResultWithSpill 两个适配函数是 async。

/** 每 token 折算字符数（保守口径：宁可早裁；中英混排实测约 2.5–4 字符/token）。 */
export const CHARS_PER_TOKEN = 3;

/** delegate 单次子代理结果上限（字符）：12000 ≈ 4000 tokens。 */
// 依据（真实会话实测）：子代理典型输出 6–11k 字符（6,247 / 11,049），阈值过低会导致父代理拿到
// locator 却无权读取（orchestrator 无 read 工具，需再派子代理按 locator 读），只能重新委派补信息——
// 省下的传输开销被重复委派吃回去。12000 可覆盖绝大多数输出，避免走到「截断 → 再派一次才能读」那条路径。
export const DEFAULT_DELEGATE_RESULT_CHARS = 12_000;
/** 失败路径 partial 的预算上限（字符）。 */
export const DEFAULT_PARTIAL_BUDGET_CHARS = 3_000;
/** delegate_batch 单个任务结果上限（字符）。 */
export const DEFAULT_BATCH_TASK_CHARS = 2_500;
/** delegate_batch 拼装后总串上限（字符）。 */
export const DEFAULT_BATCH_TOTAL_CHARS = 6_000;
/** 预算守卫告警阈值（消息体量 tokens）。 */
export const DEFAULT_CONTEXT_WARN_TOKENS = 60_000;
/** 回包尾部「诊断 / 运行摘要」段的默认字符上限（字符）：4000 ≈ 1333 tokens，覆盖现有正常最坏值。 */
export const DEFAULT_DIAGNOSTIC_TRAILER_CHARS = 4_000;

/** 预算配置（来自插件 Config 的 resultBudget 段；全部可选，缺省即用上面的默认值）。 */
export interface ResultBudgetConfig {
  /** 是否启用结果预算裁剪；false = 完全回到「全文回传」的旧行为 */
  enabled?: boolean;
  /** delegate 单次结果上限（字符） */
  maxChars?: number;
  /** 失败路径 partial 上限（字符） */
  partialMaxChars?: number;
  /** delegate_batch 单任务上限（字符） */
  batchTaskMaxChars?: number;
  /** delegate_batch 总串上限（字符） */
  batchTotalMaxChars?: number;
  /** 预算守卫告警阈值（tokens）；超过只 warn，绝不阻断 */
  warnMessageTokens?: number;
  /** 回包尾部「诊断 / 运行摘要」段的字符上限（见 clipDiagnosticTrailer） */
  diagnosticTrailerMaxChars?: number;
}

/** 归一后的预算配置（所有字段已带默认值，可直接使用）。 */
export interface ResolvedResultBudget {
  enabled: boolean;
  maxChars: number;
  partialMaxChars: number;
  batchTaskMaxChars: number;
  batchTotalMaxChars: number;
  warnMessageTokens: number;
  diagnosticTrailerMaxChars: number;
}

/** 单个字符数配置的最小可用值：低于它会产生「越裁越长」的畸形输出。 */
const MIN_BUDGET_CHARS = 200;

// 注意：这里**没有**「按 skill 分档的自身结果上限」查表（曾经有一张，现在已删除）。
//
// 历史方案曾把 co-planner 的输出硬压到 1500 字符，理由是「超长子任务清单改落文件」。该理由
// 在当日不成立：co-planner 当时跑在只读 preset（无 `write` / `edit` 工具），它自己落不了盘；本模块
// 的 spill 落盘是父侧插件代写，但回读 locator 需要再派一个子代理（orchestrator 无 read 工具，
// 见 skills/orchestrator.md）——于是「压到 1500 + 落盘」的实际效果只是把方案正文中段截断，
// 信息既补不回、也读不到，下游只能重新委派。
// 注：0.31.0 起 co-planner 可写文件（长计划先写入 `.plan-mode/plan.md` 再回摘要），但分档表不恢复。
//
// 故结果上限**一律由全局档 `config.resultBudget.maxChars` 决定**（默认 12_000 字符
// ≈ 4000 tokens，见 DEFAULT_DELEGATE_RESULT_CHARS 的依据注释），少数角色不再设特例。
// 若将来确要按 skill 分档，先确认该角色有把超长内容送出去且被读回的通道，再启用。

/**
 * 解析某 skill 的生效结果上限（字符）。
 *
 * 分档表已移除（原因见上方说明）：所有 skill 一律返回全局档 `budget.maxChars`，
 * 即与「未命中查表」的历史路径逐字一致，行为零变化。
 *
 * @param budget 已归一的预算配置（resolveResultBudget 的输出）
 * @param _skillName skill 名（保留参数以兼容既有调用点；当前不影响返回值）
 * @returns 该 skill 本次结果的字符上限
 */
export function resolveSkillResultMaxChars(budget: ResolvedResultBudget, _skillName?: string): number {
  return budget.maxChars;
}

/** 契约段识别：XML 风格标签（大小写不敏感） */
const XML_TAGS: readonly string[] = ["summary", "results", "answer", "changes", "verification", "risk"];
/** 命中这两个就优先采用（任务书：取到 results / answer 优先用它） */
const PRIMARY_XML_TAGS: readonly string[] = ["results", "answer"];
/** 无 XML 命中时退回的 Markdown 标题前缀（## 结论 / ## 摘要） */
const MD_TITLE_PREFIXES: readonly string[] = ["结论", "摘要"];

/** 头部保留比例（占可用于正文的预算） */
const HEAD_RATIO = 0.55;
/** 尾部保留比例（占可用于正文的预算）；0.55 + 0.35 = 0.9，余量留给标记与间距 */
const TAIL_RATIO = 0.35;

const SEP = "\n\n";
/** 无 locator 时的占位文案（落盘失败/未尝试写盘） */
const LOCATOR_FALLBACK = "落盘失败";
/**
 * 展示层裁剪说明：预算裁剪只发生在**展示层**（回传给父会话的文本），
 * 不是模型/子代理的输出被截断；完整原文由交付文件或受管 result 承载。
 * 该说明固定出现在所有中段省略标记与使用指引里，不得只写「已省略」。
 */
export const RESULT_BUDGET_DISPLAY_NOTE = "展示层裁剪（非模型截断）";
/** 固定开销预留（分隔符 + 数字长度抖动的最坏情况） */
const OVERHEAD_RESERVE = 24;

/** 尾部使用指引（中文；只在确实裁剪过时才出现） */
const USAGE_HINT = "（全文已完整保存在该文件；主代理需要明细时派子代理按该 locator 读指定行段（同一 locator 最多 2 次）；子代理无需为控字数删减内容）";
/**
 * 受管后台输出的取回指引：省略标记与尾部都不展示真实 locator（路径 / 文件名），
 * 也不引导另派子代理读文件，而是明确按本次委派回执中的 jobId 调用 delegate_control
 * 的 result、按返回的 nextOffset 续读。具体 jobId 值稍后才绑定，此处只描述用法。
 */
// 文案长度刻意与旧 USAGE_HINT（75 字符）相当，避免受管文案变长挤压正文预算。
const MANAGED_FETCH_CLAUSE = "完整原文由控制表托管：按本次回执中的 jobId 调用 delegate_control 的 result 读取，按 nextOffset 续读";
const MANAGED_FETCH_HINT = "（完整原文已托管：按回执 jobId 调 delegate_control 的 result，按 nextOffset 续读；无需另派子代理）";
/** 受管输出落盘失败：明确不可读回，不得暗示凭 jobId 就能读到原文。 */
const MANAGED_UNAVAILABLE_CLAUSE = "落盘失败，被省略的完整原文不可读回";
const MANAGED_UNAVAILABLE_HINT = "（完整原文落盘失败，被省略的内容无法通过 delegate_control 的 result 读回；无需按文件路径另派子代理，需要完整内容请重新委派。子代理无需为控字数删减内容）";

/** 契约段自身的收缩标记（仅当契约段自己就把预算吃穿时出现） */
const CONTRACT_CLIP_MARK = "\n…（展示层裁剪，非模型截断；契约段自身超预算，已中段省略）…\n";

/** 字符数 → 估算 token 数（向上取整，保守）。 */
export function approxTokens(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/**
 * 归一预算配置：未配置或非法值一律落到默认值，因此「用户不改也能生效」。
 *
 * @param config 插件 Config 的 resultBudget 段（可能为 undefined / 空对象）
 * @returns 全部字段已就绪的预算配置
 */
export function resolveResultBudget(config?: ResultBudgetConfig | null): ResolvedResultBudget {
  const pick = (value: unknown, fallback: number): number => {
    const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
    return n >= MIN_BUDGET_CHARS ? n : fallback;
  };
  const pickTokens = (value: unknown, fallback: number): number => {
    const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
    return n > 0 ? n : fallback;
  };
  return {
    enabled: config?.enabled !== false,
    maxChars: pick(config?.maxChars, DEFAULT_DELEGATE_RESULT_CHARS),
    partialMaxChars: pick(config?.partialMaxChars, DEFAULT_PARTIAL_BUDGET_CHARS),
    batchTaskMaxChars: pick(config?.batchTaskMaxChars, DEFAULT_BATCH_TASK_CHARS),
    batchTotalMaxChars: pick(config?.batchTotalMaxChars, DEFAULT_BATCH_TOTAL_CHARS),
    warnMessageTokens: pickTokens(config?.warnMessageTokens, DEFAULT_CONTEXT_WARN_TOKENS),
    diagnosticTrailerMaxChars: pick(config?.diagnosticTrailerMaxChars, DEFAULT_DIAGNOSTIC_TRAILER_CHARS),
  };
}

/** 预算裁剪的可选参数 */
export interface ResultBudgetOptions {
  /** 本段文本的字符上限 */
  maxChars: number;
  /** 语义范围（"delegate" / "delegate:partial" / "batch:task" / "batch:total"，仅用于日志与落盘命名） */
  scope?: string;
  /** 段标识（skill 名 / taskId，仅用于日志与落盘命名） */
  label?: string;
  /** 全文 locator（已落盘时由调用方传入） */
  locator?: string;
  /** 无 locator 时展示的占位文案，缺省「落盘失败」 */
  locatorFallback?: string;
  /**
   * 受管后台输出（后台委派已传 onFullResult）：省略标记与尾部都不展示真实 locator，
   * 改为引导按本次委派回执中的 jobId 调 delegate_control 的 result、按 nextOffset 续读；
   * 没有 locator（落盘失败）时明确不可读回，不承诺可读。非受管调用保持原行为。
   */
  managed?: boolean;
  /**
   * 固定交付文件绝对路径（`.cohub/deliverables/<taskId>#<attempt>.md`，由运行时在任务结束时自动写出）。
   * 仅非受管路径使用：省略标记里写明「完整原文见交付文件 <路径>」，并保留全文 locator 作为兜底；
   * 受管路径继续用 jobId / nextOffset 文案（不把路径写进受管文本）。
   */
  deliverablePath?: string;
}

/** 预算裁剪结果 */
export interface ResultBudgetResult {
  /** 最终回传给父代理的文本（未超预算时与输入完全相同） */
  text: string;
  /** 原始字符数（始终保留，告知父代理原文多大） */
  fullChars: number;
  /** 本次保留的字符数 */
  keptChars: number;
  /** 被省略的字符数 */
  omittedChars: number;
  /** 是否发生了裁剪 */
  truncated: boolean;
  /** 全文 locator（仅当调用方传入时存在） */
  locator?: string;
}

/** 预算计划的快速判定结果（不构造输出文本，供调用方决定是否需要落盘） */
export interface BudgetPlan {
  truncated: boolean;
  fullChars: number;
  keptChars: number;
  omittedChars: number;
  headChars: number;
  tailChars: number;
}

/** 一段文本在原文中的区间 */
interface TextRange {
  start: number;
  end: number;
}

/** XML 风格契约段命中 */
interface XmlHit extends TextRange {
  tag: string;
  /** 原文切片（含标签），保证契约段可辨识 */
  raw: string;
}

/** 契约段选取结果 */
interface ContractPick {
  /** 选中块拼起来的文本（原样，保持原顺序） */
  text: string;
  /** 这些块在原文中的区间（用于从「剩余正文」中扣除） */
  ranges: TextRange[];
}

/** 布局计算结果 */
interface Layout extends BudgetPlan {
  text: string;
}

/** 归一字符上限：非法值回到默认，低于最小值抬到最小值。 */
function normalizeMaxChars(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : NaN;
  if (!Number.isFinite(n)) return DEFAULT_DELEGATE_RESULT_CHARS;
  return Math.max(MIN_BUDGET_CHARS, n);
}

/** 收集所有 XML 风格契约段（大小写不敏感，按出现顺序）。 */
function collectXmlHits(raw: string): XmlHit[] {
  const hits: XmlHit[] = [];
  for (const tag of XML_TAGS) {
    const re = new RegExp("<" + tag + "\\b[^>]*>([\\s\\S]*?)</" + tag + ">", "gi");
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      hits.push({ tag, raw: m[0], start: m.index, end: m.index + m[0].length });
    }
  }
  hits.sort((a, b) => a.start - b.start);
  return hits;
}

/** 找第一个 `## 结论` / `## 摘要` 标题块（到下一个同级或更高级标题，或文末）。 */
function firstHeadingBlock(raw: string): { text: string; start: number; end: number } | undefined {
  const re = /^(#{1,3})[ \t]*([^\n]*)$/gm;
  const headings: Array<{ level: number; title: string; start: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    headings.push({ level: m[1].length, title: m[2].trim(), start: m.index });
  }
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i];
    if (!MD_TITLE_PREFIXES.some(prefix => h.title.startsWith(prefix))) continue;
    let end = raw.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j].level <= h.level) {
        end = headings[j].start;
        break;
      }
    }
    return { text: raw.slice(h.start, end).trim(), start: h.start, end };
  }
  return undefined;
}

/**
 * 选取契约段（永不裁剪、置顶）。优先级：
 *   ① `<results>` / `<answer>`（结论载荷，最完整）
 *   ② `## 结论` / `## 摘要`
 *   ③ 其余 XML 块（`<summary>` / `<changes>` / `<verification>` / `<risk>`）
 */
function pickContractSegments(raw: string): ContractPick {
  const xml = collectXmlHits(raw);
  const primary = xml.filter(hit => PRIMARY_XML_TAGS.includes(hit.tag));
  if (primary.length > 0) {
    return { text: primary.map(hit => hit.raw).join(SEP), ranges: primary.map(hit => ({ start: hit.start, end: hit.end })) };
  }
  const heading = firstHeadingBlock(raw);
  if (heading) {
    return { text: heading.text, ranges: [{ start: heading.start, end: heading.end }] };
  }
  if (xml.length > 0) {
    return { text: xml.map(hit => hit.raw).join(SEP), ranges: xml.map(hit => ({ start: hit.start, end: hit.end })) };
  }
  return { text: "", ranges: [] };
}

/** 从原文中剔除若干区间（保持剩余内容的原有顺序）。 */
function stripRanges(raw: string, ranges: TextRange[]): string {
  if (ranges.length === 0) return raw;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const range of sorted) {
    if (range.start > cursor) out += raw.slice(cursor, range.start);
    cursor = Math.max(cursor, range.end);
  }
  out += raw.slice(cursor);
  return out.trim();
}

/** 契约段自身超预算时的中段收缩（头 70% + 尾 30%）。 */
function clipContract(text: string, budget: number): string {
  if (budget <= 0) return "";
  if (text.length <= budget) return text;
  const room = Math.max(0, budget - CONTRACT_CLIP_MARK.length);
  const headLen = Math.floor(room * 0.7);
  const tailLen = room - headLen;
  const head = text.slice(0, headLen);
  const tail = tailLen > 0 ? text.slice(text.length - tailLen) : "";
  return head + CONTRACT_CLIP_MARK + tail;
}

/** 标记行 + 元信息行 + 指引行的保守长度上界（用于给正文留出预算）。 */
function measureOverhead(fullChars: number, fullTextClause: string, usageHint: string): number {
  const tokenText = String(approxTokens(fullChars));
  const charsText = String(fullChars);
  const marker = "…[已省略 " + charsText + " 字符 ≈ " + tokenText + " tokens；"
    + RESULT_BUDGET_DISPLAY_NOTE + "；" + fullTextClause + "]";
  const meta = "--- 原文共 " + charsText + " 字符 ≈ " + tokenText + " tokens；本次保留 " + charsText + " 字符 ---";
  return marker.length + meta.length + usageHint.length + SEP.length * 4 + OVERHEAD_RESERVE;
}

/**
 * 计算裁剪布局（纯函数，无副作用）。
 *
 * @param raw 原始结果文本
 * @param maxChars 本段字符上限（调用方已归一）
 * @param fullTextClause 省略标记中「已省略 N 字符 ≈ M tokens；展示层裁剪（非模型截断）；」之后、方括号之前的整句
 * @param usageHint 尾部使用指引（非受管 / 受管可读 / 受管不可读各不相同）
 * @returns 布局结果（含最终文本）
 */
function computeLayout(raw: string, maxChars: number, fullTextClause: string, usageHint: string): Layout {
  const fullChars = raw.length;
  if (fullChars <= maxChars) {
    return {
      text: raw,
      truncated: false,
      fullChars,
      keptChars: fullChars,
      omittedChars: 0,
      headChars: fullChars,
      tailChars: 0,
    };
  }

  const picked = pickContractSegments(raw);
  const rest = stripRanges(raw, picked.ranges);
  const overhead = measureOverhead(fullChars, fullTextClause, usageHint);

  // 契约段优先保留；只有它自己就把预算吃穿时才在契约段内部收缩（否则会「越裁越长」）。
  const contractBudget = Math.max(0, maxChars - overhead);
  const contractText = clipContract(picked.text, contractBudget);

  const bodyBudget = Math.max(0, maxChars - overhead - contractText.length);
  const headChars = Math.floor(bodyBudget * HEAD_RATIO);
  const tailChars = Math.floor(bodyBudget * TAIL_RATIO);
  const head = headChars > 0 ? rest.slice(0, headChars) : "";
  const tail = tailChars > 0 ? rest.slice(Math.max(headChars, rest.length - tailChars)) : "";

  const keptChars = contractText.length + head.length + tail.length;
  const omittedChars = Math.max(0, fullChars - keptChars);
  const omittedText = String(omittedChars);

  const marker = "…[已省略 " + omittedText + " 字符 ≈ " + approxTokens(omittedChars) + " tokens；"
    + RESULT_BUDGET_DISPLAY_NOTE + "；" + fullTextClause + "]";
  const meta = "--- 原文共 " + fullChars + " 字符 ≈ " + approxTokens(fullChars) + " tokens；本次保留 "
    + keptChars + " 字符 ---";

  const parts: string[] = [];
  if (contractText.length > 0) parts.push(contractText);
  if (head.length > 0) parts.push(head);
  parts.push(marker);
  if (tail.length > 0) parts.push(tail);
  parts.push(meta);
  parts.push(usageHint);

  return {
    text: parts.join(SEP),
    truncated: true,
    fullChars,
    keptChars,
    omittedChars,
    headChars: head.length,
    tailChars: tail.length,
  };
}

/**
 * 快速判定是否需要裁剪（纯同步，不构造输出文本）。
 *
 * 调用方用它决定「是否值得付一次落盘 I/O」，避免对短结果空写盘。
 *
 * @param raw 原始结果文本
 * @param maxChars 本段字符上限
 * @returns 预算计划
 */
export function planResultBudget(raw: string, maxChars: number): BudgetPlan {
  const source = typeof raw === "string" ? raw : "";
  const cap = normalizeMaxChars(maxChars);
  const layout = computeLayout(source, cap, "全文 locator：" + LOCATOR_FALLBACK, USAGE_HINT);
  return {
    truncated: layout.truncated,
    fullChars: layout.fullChars,
    keptChars: layout.keptChars,
    omittedChars: layout.omittedChars,
    headChars: layout.headChars,
    tailChars: layout.tailChars,
  };
}

/**
 * 按预算裁剪子代理结果（纯同步，单一裁剪入口）。
 *
 * 行为：
 *   - 未超预算 → **原样返回**（零行为变化，不误伤短结果）；
 *   - 超预算 → 契约段（`## 结论` / `## 摘要` / `<results>` / `<answer>` / `<summary>` /
 *     `<changes>` / `<verification>` / `<risk>`）优先保留并置顶，剩余正文保留头 55% + 尾 35%，
 *     中间插入「已省略 N 字符 ≈ M tokens；展示层裁剪（非模型截断）；全文 locator / 交付文件 …」标记
 *     （这是展示层裁剪，不是模型或子代理的输出被截断），尾部追加中文使用指引；
 *   - `fullChars` 始终保留（告知父代理原文多大）。
 *
 * 全程同步、无 I/O、无外部依赖 → 可安全用于失败路径。
 *
 * @param raw 原始结果文本
 * @param options 预算参数（上限 / 语义范围 / 标识 / locator）
 * @returns 裁剪结果
 */
export function applyResultBudget(raw: string, options: ResultBudgetOptions): ResultBudgetResult {
  const source = typeof raw === "string" ? raw : "";
  const cap = normalizeMaxChars(options?.maxChars);
  const locator = typeof options?.locator === "string" && options.locator.length > 0 ? options.locator : undefined;
  const managed = options?.managed === true;
  const locatorText = locator
    ?? (typeof options?.locatorFallback === "string" && options.locatorFallback.length > 0
      ? options.locatorFallback
      : LOCATOR_FALLBACK);
  const deliverablePath = typeof options?.deliverablePath === "string" && options.deliverablePath.length > 0
    ? options.deliverablePath
    : undefined;
  const layout = managed
    ? computeLayout(
      source,
      cap,
      locator === undefined ? MANAGED_UNAVAILABLE_CLAUSE : MANAGED_FETCH_CLAUSE,
      locator === undefined ? MANAGED_UNAVAILABLE_HINT : MANAGED_FETCH_HINT,
    )
    : computeLayout(
      source,
      cap,
      deliverablePath === undefined
        ? "全文 locator：" + locatorText
        : "完整原文见交付文件 " + deliverablePath + "（或按全文 locator：" + locatorText + " 读取）",
      USAGE_HINT,
    );
  return {
    text: layout.text,
    fullChars: layout.fullChars,
    keptChars: layout.keptChars,
    omittedChars: layout.omittedChars,
    truncated: layout.truncated,
    ...(locator === undefined ? {} : { locator }),
  };
}

/** 落盘请求 */
export interface SpillRequest {
  /** 归属会话 id（`exec.agent.session.header.id`；缺失时拒绝落盘） */
  sessionId?: string;
  /** 要落盘的完整原文 */
  text: string;
  /** 来源工具名（`delegate` / `delegate_batch`），用于 suggestedName 与来源描述 */
  toolName?: string;
  /** 段标识（skill 名 / taskId），用于 suggestedName 与来源描述 */
  label?: string;
  /** 建议文件名（后端会清洗成单个安全路径段，绝不会当作可信路径） */
  suggestedName?: string;
}

/** 落盘结果（fail-soft：失败时只有 reason，不抛错） */
export interface SpillOutcome {
  /** 平台后端给出的不透明 locator（本地后端即绝对路径） */
  locator?: string;
  /** 后端给出的取回指引 */
  retrievalHint?: string;
  /** 实际写入字节数 */
  bytes?: number;
  /** 是否失败（失败时调用方继续用裁剪后文本，绝不丢结果） */
  failed: boolean;
  /** 失败原因（仅日志用） */
  reason?: string;
}

/** 取 spillStore 后端（非 inject 强校验通道，未挂载时返回 undefined）。 */
function getSpillStore(ctx: any): any {
  try {
    if (typeof ctx?.get === "function") return ctx.get("spillStore");
    return ctx?.reflect?.get?.("spillStore", false);
  } catch {
    return undefined;
  }
}

/**
 * 把完整原文交给平台 spill 后端落盘，取回 locator。
 *
 * 复用平台既有能力（`ctx.get("spillStore")` + `saveText`），因此模型侧用现有 read / grep
 * 即可读回，不新增工具、不引入第二套落盘格式。
 *
 * **fail-soft**：无后端 / 无会话归属 / 后端拒绝（权限、ENOSPC、路径异常）一律返回
 * `{ failed: true }`，绝不抛错——落盘失败不得让成功的委派变成失败，也不得丢掉结果。
 *
 * @param ctx 插件上下文（只用于取 spillStore）
 * @param request 落盘请求
 * @returns 落盘结果
 */
export async function spillFullText(ctx: any, request: SpillRequest): Promise<SpillOutcome> {
  try {
    const store = getSpillStore(ctx);
    if (!store || typeof store.saveText !== "function") {
      return { failed: true, reason: "spillStore 未挂载（缺少 @deepseek-ai/dsh-spill-local 后端）" };
    }
    const sessionId = typeof request.sessionId === "string" && request.sessionId.length > 0
      ? request.sessionId
      : undefined;
    if (!sessionId) {
      return { failed: true, reason: "缺少会话归属（无法确定 spill 命名空间）" };
    }
    const toolName = request.toolName ?? "delegate";
    const label = request.label ?? "result";
    const ref = await store.saveText({
      owner: { sessionId },
      source: { kind: "tool", toolName, callId: label, label },
      suggestedName: request.suggestedName ?? toolName + "-" + label + ".txt",
      content: typeof request.text === "string" ? request.text : String(request.text ?? ""),
    });
    const locator = typeof ref?.locator === "string" && ref.locator.length > 0 ? ref.locator : undefined;
    if (!locator) return { failed: true, reason: "后端未返回 locator" };
    return {
      locator,
      failed: false,
      ...(typeof ref?.retrievalHint === "string" ? { retrievalHint: ref.retrievalHint } : {}),
      ...(typeof ref?.bytes === "number" ? { bytes: ref.bytes } : {}),
    };
  } catch (error) {
    // 底层错误消息可能包含绝对路径（ENOSPC/EACCES 等）：只保留安全的错误类型名。
    const name = error instanceof Error && typeof error.name === "string" ? error.name : "Error";
    return {
      failed: true,
      reason: "spillStore 保存失败（" + (/^[A-Za-z][A-Za-z0-9_]*$/.test(name) ? name : "Error") + "）",
    };
  }
}

/** 裁剪 + 落盘的单一入口参数 */
export interface BudgetWithSpillOptions extends ResultBudgetOptions {
  /** 归属会话 id（缺失时跳过落盘，仍裁剪） */
  sessionId?: string;
  /** 来源工具名（用于落盘命名） */
  toolName?: string;
  /** 建议文件名（缺省由 toolName + label 拼） */
  suggestedName?: string;
}

/** 裁剪 + 落盘的结果（`spillFailed` 便于调用方打日志） */
export interface BudgetWithSpillResult extends ResultBudgetResult {
  spillFailed: boolean;
  spillReason?: string;
}

/**
 * 子代理结果的单一处理入口：判定 → （仅超预算时）落盘取 locator → 裁剪。
 *
 * 未超预算时**不写盘**（避免为短结果付 I/O 与磁盘占用），直接原样返回。
 *
 * @param ctx 插件上下文（用于取 spillStore）
 * @param raw 原始结果文本
 * @param options 预算与落盘参数
 * @returns 裁剪结果 + 落盘状态
 */
export async function budgetResultWithSpill(
  ctx: any,
  raw: string,
  options: BudgetWithSpillOptions,
): Promise<BudgetWithSpillResult> {
  const source = typeof raw === "string" ? raw : "";
  const cap = normalizeMaxChars(options?.maxChars);

  if (source.length <= cap) {
    return {
      text: source,
      fullChars: source.length,
      keptChars: source.length,
      omittedChars: 0,
      truncated: false,
      spillFailed: false,
    };
  }

  const spill = await spillFullText(ctx, {
    sessionId: options?.sessionId,
    text: source,
    toolName: options?.toolName,
    label: options?.label,
    suggestedName: options?.suggestedName,
  });

  const budgeted = applyResultBudget(source, {
    maxChars: cap,
    scope: options?.scope,
    label: options?.label,
    managed: options?.managed === true,
    ...(spill.locator === undefined ? {} : { locator: spill.locator }),
    ...(options?.locatorFallback === undefined ? {} : { locatorFallback: options.locatorFallback }),
    ...(options?.deliverablePath === undefined ? {} : { deliverablePath: options.deliverablePath }),
  });

  return {
    ...budgeted,
    spillFailed: spill.failed,
    ...(spill.reason === undefined ? {} : { spillReason: spill.reason }),
  };
}


// ─────────────────────────────────────────────────────────────────────────────
// 回包尾部「诊断 / 运行摘要」段的有界裁剪
//
// 定位：delegate / delegate_batch 的返回文本 = 正文（已由 applyResultBudget 裁剪）
//       + 尾部诊断段（降级提示 / task 时间线）。尾段**必须在正文裁剪之后拼接**
//       （否则会被从尾部切掉 → 标记静默），代价是它此前没有任何长度上界。
//
// 与 applyResultBudget 的分工（不要混用）：
//   - applyResultBudget：面向**子代理正文**，会挑选契约段置顶、可能落盘拿 locator；
//   - clipDiagnosticTrailer：只面向**插件自己生成的诊断文本**，不落盘、不加 locator/使用
//     指引（尾段没有「全文落盘」这回事），不动契约段与失败原文。
// ─────────────────────────────────────────────────────────────────────────────

/** 尾部诊断段保留头部比例：其余留给尾部（末次失败 / 收尾事件信息量更高）。 */
const TRAILER_HEAD_RATIO = 0.6;

/**
 * 尾部诊断段的省略标记（单行、**不含 locator**：本段不经过 spill 通道，不能承诺读回位置）。
 * 同样标明「展示层裁剪（非模型截断）」——这只是展示层收缩，不是模型输出被截断。
 */
function renderTrailerMark(omittedChars: number): string {
  return "\n…[运行摘要已省略 " + omittedChars + " 字符 ≈ " + approxTokens(omittedChars)
    + " tokens；" + RESULT_BUDGET_DISPLAY_NOTE + "；尾部保留最后事件]…\n";
}

/** 尾部诊断段裁剪结果 */
export interface DiagnosticTrailerResult {
  /** 最终文本（未超限时与输入完全相同） */
  text: string;
  /** 原始字符数 */
  fullChars: number;
  /** 保留的字符数（不含省略标记） */
  keptChars: number;
  /** 被省略的字符数 */
  omittedChars: number;
  /** 是否发生了裁剪 */
  truncated: boolean;
}

/** 归一尾段字符上限：非法值回到默认，低于最小值抬到最小值（与正文预算同一口径）。 */
function normalizeTrailerMaxChars(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : NaN;
  if (!Number.isFinite(n)) return DEFAULT_DIAGNOSTIC_TRAILER_CHARS;
  return Math.max(MIN_BUDGET_CHARS, n);
}

/**
 * 有界裁剪回包尾部的诊断 / 运行摘要段（纯同步，无 I/O）。
 *
 * 行为：
 *   - 未超上限 → **逐字原样返回**（零行为变化；短内容与正常长度完全不动）；
 *   - 超上限 → 头部 60% + 省略标记 + 尾部 40%，输出长度 **不超过** 上限；
 *     尾部保留最后事件 / 末次失败信息，便于续跑判断。
 *
 * @param raw 诊断文本（降级提示 / task 时间线等；**不含**子代理正文与契约标记）
 * @param maxChars 本段字符上限（缺省 DEFAULT_DIAGNOSTIC_TRAILER_CHARS；非法值同样回落默认）
 */
export function clipDiagnosticTrailer(raw: string, maxChars?: number): DiagnosticTrailerResult {
  const source = typeof raw === "string" ? raw : "";
  const cap = normalizeTrailerMaxChars(maxChars);
  const fullChars = source.length;
  if (fullChars <= cap) {
    return { text: source, fullChars, keptChars: fullChars, omittedChars: 0, truncated: false };
  }

  // 先按「上限 - 标记长度」估出可用字数，再迭代修正：标记里省略数的位数变化会让标记长度抖动。
  let keptHead = 0;
  let keptTail = 0;
  let omitted = fullChars;
  for (let round = 0; round < 3; round += 1) {
    const room = Math.max(0, cap - renderTrailerMark(omitted).length);
    keptHead = Math.ceil(room * TRAILER_HEAD_RATIO);
    keptTail = Math.max(0, room - keptHead);
    const nextOmitted = fullChars - keptHead - keptTail;
    if (nextOmitted === omitted) break;
    omitted = nextOmitted;
  }

  const render = (): string => source.slice(0, keptHead)
    + renderTrailerMark(omitted)
    + (keptTail > 0 ? source.slice(fullChars - keptTail) : "");
  let text = render();

  // 硬保证不超上限：优先从头部让位（尾部是最后事件，信息量更高），最多修 4 轮。
  for (let guard = 0; text.length > cap && guard < 4; guard += 1) {
    const overflow = text.length - cap;
    if (keptHead > overflow) keptHead -= overflow;
    else if (keptTail > 0) keptTail = Math.max(0, keptTail - overflow);
    omitted = fullChars - keptHead - keptTail;
    text = render();
  }
  if (text.length > cap) text = text.slice(0, cap);

  return {
    text,
    fullChars,
    keptChars: keptHead + keptTail,
    omittedChars: Math.max(0, omitted),
    truncated: true,
  };
}
