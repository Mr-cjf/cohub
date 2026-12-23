// src/background-result.ts —— 后台子代理「完整原文」的安全引用与分段读取
//
// 设计约束：
//   - 引用（BackgroundResultRef）只是不可伪造的能力凭证：对象被冻结，对外仅有 `total`
//     （UTF-8 字节数）；真正的读取闭包与落盘 locator 保存在模块私有 WeakMap 中，绝不导出。
//   - 读取只接受 ref + 字节偏移 + 上限，不接受任何路径；locator 只在创建时由本包传入，
//     且必须来自 DSH spillStore（spillFullText）的可信返回，绝不由模型输入或正文解析得到。
//   - 分段读取有界：单次最多 8KiB 正文，另加至多 4 字节的前瞻与覆盖窗口的 4KiB 对齐校验块
//     （有界窗口守卫）；不整文件读盘。偏移与 total 一律按 UTF-8 字节计，非法偏移直接拒绝，绝不切断字符。
//   - 与原文相符性：保存时按 4KiB 对齐块记录 SHA-256；读取时校验覆盖本次窗口的全部块，
//     并核对文件大小。原文缺失 / 过期 / 被篡改一律抛出 BackgroundResultError（明确失败），
//     错误消息不包含实际路径。
//   - 短结果（不超过 INLINE_MAX_BYTES，含空正文）可内联在内存中，不强制写盘；
//     未裁剪的大文本由调用方独立落盘后创建文件引用。

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";

/** 单次分段读取的正文上限（UTF-8 字节）。 */
export const BACKGROUND_RESULT_MAX_SEGMENT_BYTES = 8 * 1024;
/** 短结果内联上限（UTF-8 字节）；超过它且结果未裁剪时不内联，由调用方按需独立落盘。 */
export const BACKGROUND_RESULT_INLINE_MAX_BYTES = 8 * 1024;

/** 完整性校验块大小（UTF-8 字节）。 */
const BLOCK_BYTES = 4 * 1024;
/** 流式分块哈希时单次转码的字符串长度（字符），避免为超长原文复制整份 Buffer。 */
const HASH_CHUNK_CHARS = 64 * 1024;
/** 不支持 O_NOFOLLOW 的平台（如 Windows）退化为 0，由 lstatSync 预检拒绝符号链接。 */
const O_NOFOLLOW = (constants as unknown as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
/** 文件原文引用的默认有效期。 */
const RESULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 错误码（供调用方判别失败类型，而不是从消息文本猜测）。 */
export type BackgroundResultErrorCode =
  | "BACKGROUND_RESULT_INVALID_REF"
  | "BACKGROUND_RESULT_INVALID_OFFSET"
  | "BACKGROUND_RESULT_INVALID_LIMIT"
  | "BACKGROUND_RESULT_UNAVAILABLE"
  | "BACKGROUND_RESULT_EXPIRED"
  | "BACKGROUND_RESULT_INTEGRITY";

/** 后台结果读取错误：只带错误码与安全消息，绝不包含实际路径。 */
export class BackgroundResultError extends Error {
  readonly code: BackgroundResultErrorCode;

  constructor(code: BackgroundResultErrorCode, message: string) {
    super(message);
    this.name = "BackgroundResultError";
    this.code = code;
  }
}

/**
 * 完整原文的安全引用。
 * 对外只暴露 UTF-8 字节总数；读取闭包保存在模块私有 WeakMap 中，无法构造假引用。
 */
export interface BackgroundResultRef {
  /** 完整原文的 UTF-8 字节数 */
  readonly total: number;
}

/** 单次分段读取的返回。 */
export interface BackgroundResultSlice {
  /** 本段文本（完整字符，不截断码点） */
  text: string;
  /** 本段起始偏移（UTF-8 字节，等于请求的 offset） */
  offset: number;
  /** 下一段起始偏移（UTF-8 字节）；hasMore 为 false 时等于 total */
  nextOffset: number;
  /** 完整原文的 UTF-8 字节总数 */
  total: number;
  /** 是否还有剩余字节 */
  hasMore: boolean;
}

/** 可信落盘来源（仅由 spillFullText 的成功结果提供）。 */
export interface BackgroundResultSpillSource {
  /** spillStore 返回的可信本地 locator（私有保存，绝不对外返回） */
  readonly locator: string;
  /** 后端报告的写入字节数（可选；与原文不符时拒绝创建引用） */
  readonly bytes?: number;
}

type SliceReader = (offset: number, limit: number) => BackgroundResultSlice;

interface InlineEntry {
  kind: "inline";
  total: number;
  bytes: Buffer;
  read: SliceReader;
}

interface FileEntry {
  kind: "file";
  total: number;
  /** 仅私有保存，错误消息 / 返回值 / 日志都不输出 */
  locator: string;
  blockHashes: readonly string[];
  expiresAt: number;
  read: SliceReader;
}

type Entry = InlineEntry | FileEntry;

/** 私有能力表：只有本模块创建的冻结对象才在表中。 */
const registry = new WeakMap<object, Entry>();

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * 按 UTF-8 4KiB 对齐块流式计算 SHA-256。
 * 每次只处理一个有界字符串块与不足一个块的进位，不保留整份原文 Buffer。
 */
function hashBlocksFromText(text: string, totalBytes: number): string[] {
  const hashes: string[] = [];
  if (totalBytes === 0) return hashes;
  let carry = Buffer.alloc(0);
  const consume = (chunk: Buffer): void => {
    const combined = carry.length === 0 ? chunk : Buffer.concat([carry, chunk]);
    let offset = 0;
    while (combined.length - offset >= BLOCK_BYTES) {
      hashes.push(sha256(combined.subarray(offset, offset + BLOCK_BYTES)));
      offset += BLOCK_BYTES;
    }
    carry = offset === combined.length ? Buffer.alloc(0) : Buffer.from(combined.subarray(offset));
  };
  for (let pos = 0; pos < text.length;) {
    let end = Math.min(text.length, pos + HASH_CHUNK_CHARS);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      // 不在代理对中间切片，保证 UTF-8 字节与整串编码一致
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end <= pos) end = Math.min(text.length, pos + 1);
    consume(Buffer.from(text.slice(pos, end), "utf8"));
    pos = end;
  }
  if (carry.length > 0) hashes.push(sha256(carry));
  return hashes;
}

function fail(code: BackgroundResultErrorCode, message: string): never {
  throw new BackgroundResultError(code, message);
}

function readEntry(ref: unknown): Entry {
  if ((typeof ref !== "object" && typeof ref !== "function") || ref === null) {
    fail("BACKGROUND_RESULT_INVALID_REF", "无效的后台结果引用");
  }
  const entry = registry.get(ref as object);
  if (entry === undefined) fail("BACKGROUND_RESULT_INVALID_REF", "无效的后台结果引用");
  return entry;
}

function validateOffset(offset: unknown, total: number): asserts offset is number {
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > total) {
    fail("BACKGROUND_RESULT_INVALID_OFFSET", "非法偏移：必须为结果范围内的整数字节偏移");
  }
}

function normalizeLimit(limit: unknown): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    fail("BACKGROUND_RESULT_INVALID_LIMIT", "非法的分段上限");
  }
  const n = Math.floor(limit);
  if (n < 1) fail("BACKGROUND_RESULT_INVALID_LIMIT", "非法的分段上限");
  return Math.min(n, BACKGROUND_RESULT_MAX_SEGMENT_BYTES);
}

/** UTF-8 首字节对应的字符长度；非法首字节按 1 处理。 */
function leadCharLength(lead: number): number {
  if (lead < 0x80) return 1;
  if ((lead & 0xe0) === 0xc0) return 2;
  if ((lead & 0xf0) === 0xe0) return 3;
  if ((lead & 0xf8) === 0xf0) return 4;
  return 1;
}

/** 为判断「cap 处是否落在多字节字符内部」而额外读取的前瞻字节数（UTF-8 单字符最长 4 字节）。 */
const UTF8_LOOKAHEAD = 4;

/**
 * 从「offset 起、至多 cap+4 字节」的窗口中切出不下刀到字符中间的一段。
 * 多出的至多 4 字节只用于判断 cap 处是否落在多字节字符内部、并保证极小的 limit 也能取全首字符。
 */
function sliceUtf8(buf: Buffer, offset: number, total: number, cap: number): BackgroundResultSlice {
  if (buf.length === 0) {
    return { text: "", offset, nextOffset: offset, total, hasMore: offset < total };
  }
  // UTF-8 续字节（10xxxxxx）不能作为分段起点
  if ((buf[0] & 0xc0) === 0x80) {
    fail("BACKGROUND_RESULT_INVALID_OFFSET", "非法偏移：不在 UTF-8 字符边界");
  }

  let consumed: number;
  if (buf.length <= cap) {
    // 剩余原文不超过上限：整段返回（窗口已到 total）
    consumed = buf.length;
  } else {
    let i = cap;
    // 若 cap 位置是续字节，说明字符跨过上限：回退到该字符首字节
    while (i > 0 && (buf[i] & 0xc0) === 0x80) i -= 1;
    if (i === 0) {
      // limit 小于首字符字节数：仍返回完整首字符，保证 nextOffset 必前进
      consumed = Math.min(leadCharLength(buf[0]), buf.length);
    } else {
      consumed = i;
    }
  }

  const text = buf.subarray(0, consumed).toString("utf8");
  const nextOffset = offset + consumed;
  return { text, offset, nextOffset, total, hasMore: nextOffset < total };
}

function readFromBuffer(bytes: Buffer, offset: number, limit: number, total: number): BackgroundResultSlice {
  const cap = normalizeLimit(limit);
  if (offset === total) {
    return { text: "", offset, nextOffset: total, total, hasMore: false };
  }
  const end = Math.min(total, offset + cap + UTF8_LOOKAHEAD);
  return sliceUtf8(bytes.subarray(offset, end), offset, total, cap);
}

function readExactly(fd: number, buffer: Buffer, position: number): void {
  let filled = 0;
  while (filled < buffer.length) {
    const n = readSync(fd, buffer, filled, buffer.length - filled, position + filled);
    if (n <= 0) fail("BACKGROUND_RESULT_UNAVAILABLE", "后台结果原文不可用");
    filled += n;
  }
}

function readFromFile(entry: FileEntry, offset: number, limit: number): BackgroundResultSlice {
  if (Date.now() > entry.expiresAt) {
    fail("BACKGROUND_RESULT_EXPIRED", "后台结果原文已过期");
  }
  const total = entry.total;
  const cap = normalizeLimit(limit);
  if (offset === total) {
    return { text: "", offset, nextOffset: total, total, hasMore: false };
  }

  const requestEnd = Math.min(total, offset + cap + UTF8_LOOKAHEAD);
  const windowStart = Math.floor(offset / BLOCK_BYTES) * BLOCK_BYTES;
  const windowEnd = Math.min(total, Math.ceil(requestEnd / BLOCK_BYTES) * BLOCK_BYTES);
  const windowLength = windowEnd - windowStart;
  if (
    windowLength <= 0
    || windowLength > BACKGROUND_RESULT_MAX_SEGMENT_BYTES + UTF8_LOOKAHEAD + BLOCK_BYTES * 2
  ) {
    fail("BACKGROUND_RESULT_UNAVAILABLE", "后台结果原文不可用");
  }

  let fd: number | undefined;
  try {
    // 先 lstat 拒绝符号链接（Windows 无 O_NOFOLLOW 时也生效），再以 O_NOFOLLOW 打开缩小竞态窗口。
    const pathStat = lstatSync(entry.locator);
    if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
      fail("BACKGROUND_RESULT_UNAVAILABLE", "后台结果原文不可用");
    }
    if (pathStat.size !== total) {
      fail("BACKGROUND_RESULT_UNAVAILABLE", "后台结果原文不可用");
    }
    fd = openSync(entry.locator, constants.O_RDONLY | O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== total) {
      fail("BACKGROUND_RESULT_UNAVAILABLE", "后台结果原文不可用");
    }
    const window = Buffer.allocUnsafe(windowLength);
    readExactly(fd, window, windowStart);

    // 校验覆盖本次读取窗口的全部 4KiB 对齐块，确认与保存时原文逐字节相符
    const firstBlock = windowStart / BLOCK_BYTES;
    for (let b = windowStart, idx = firstBlock; b < windowEnd; b += BLOCK_BYTES, idx += 1) {
      const blockLength = Math.min(BLOCK_BYTES, total - b);
      const startInWindow = b - windowStart;
      const actual = sha256(window.subarray(startInWindow, startInWindow + blockLength));
      if (actual !== entry.blockHashes[idx]) {
        fail("BACKGROUND_RESULT_INTEGRITY", "后台结果原文校验失败");
      }
    }

    const slice = window.subarray(offset - windowStart, requestEnd - windowStart);
    return sliceUtf8(slice, offset, total, cap);
  } catch (error) {
    if (error instanceof BackgroundResultError) throw error;
    // 底层错误可能带绝对路径：统一改写成不含路径的明确失败
    return fail("BACKGROUND_RESULT_UNAVAILABLE", "后台结果原文不可用");
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* 关闭失败不覆盖主错误 */
      }
    }
  }
}

/**
 * 后台调用方接线入口：把 spillFullText 成功保存的原文登记为不可伪造引用。
 *
 * 仅供本包 budgetSubagentResult 在确认落盘成功后调用；locator 必须直接取自
 * spillStore / spillFullText 的可信返回值，绝不可来自模型输入、工具参数或正文解析。
 * 任何校验失败都抛错（由调用方让回调不触发）。
 */
export function createBackgroundResultRefFromSpill(
  text: string,
  spill: BackgroundResultSpillSource,
): BackgroundResultRef {
  if (typeof text !== "string") {
    fail("BACKGROUND_RESULT_UNAVAILABLE", "后台结果原文不可用");
  }
  const locator = spill?.locator;
  if (typeof locator !== "string" || locator.length === 0) {
    fail("BACKGROUND_RESULT_UNAVAILABLE", "后台结果原文不可用");
  }
  const total = Buffer.byteLength(text, "utf8");
  if (typeof spill.bytes === "number" && spill.bytes !== total) {
    fail("BACKGROUND_RESULT_INTEGRITY", "后台结果原文校验失败");
  }
  // 创建时只做一次有界探测：文件必须存在、为普通文件且大小与原文一致。不读整文件。
  try {
    const stat = lstatSync(locator);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      fail("BACKGROUND_RESULT_UNAVAILABLE", "后台结果原文不可用");
    }
    if (stat.size !== total) {
      fail("BACKGROUND_RESULT_INTEGRITY", "后台结果原文校验失败");
    }
  } catch (error) {
    if (error instanceof BackgroundResultError) throw error;
    fail("BACKGROUND_RESULT_UNAVAILABLE", "后台结果原文不可用");
  }
  const blockHashes = hashBlocksFromText(text, total);
  const ref: BackgroundResultRef = Object.freeze({ total });
  const entry: FileEntry = {
    kind: "file",
    total,
    locator,
    blockHashes,
    expiresAt: Date.now() + RESULT_TTL_MS,
    read: (offset, limit) => readFromFile(entry, offset, limit),
  };
  registry.set(ref, entry);
  return ref;
}

/**
 * 把未裁剪的短结果内联为内存引用（不写盘）。
 * 超过 BACKGROUND_RESULT_INLINE_MAX_BYTES 时返回 undefined（不创建引用，也不强制落盘）。
 */
export function createInlineBackgroundResultRef(text: string): BackgroundResultRef | undefined {
  if (typeof text !== "string") return undefined;
  // UTF-8 字节数 >= UTF-16 码元数：先用长度快速拒绝超长文本，避免无谓的整串扫描/复制。
  if (text.length > BACKGROUND_RESULT_INLINE_MAX_BYTES) return undefined;
  const total = Buffer.byteLength(text, "utf8");
  if (total > BACKGROUND_RESULT_INLINE_MAX_BYTES) return undefined;
  const bytes = Buffer.from(text, "utf8");
  const ref: BackgroundResultRef = Object.freeze({ total });
  const entry: InlineEntry = {
    kind: "inline",
    total,
    bytes,
    read: (offset, limit) => readFromBuffer(bytes, offset, limit, total),
  };
  registry.set(ref, entry);
  return ref;
}

/**
 * 安全分段读取后台完整原文。
 *
 * - 只接受本模块创建且仍有效的 BackgroundResultRef，不接受路径或伪造对象；
 * - offset / limit 以 UTF-8 字节计，单次正文上限 8KiB（超出会被压到 8KiB）；
 * - offset 必须是非负整数、不超过 total，且必须落在 UTF-8 字符边界；否则抛错；
 * - 不切断多字节字符；若 limit 小于当前首字符字节数，仍返回该完整字符以保证前进；
 * - 原文缺失 / 过期 / 与保存时不一致时抛出 BackgroundResultError，消息不含实际路径。
 */
export async function readBackgroundResult(
  ref: BackgroundResultRef,
  offset: number,
  limit: number,
): Promise<BackgroundResultSlice> {
  const entry = readEntry(ref);
  validateOffset(offset, entry.total);
  normalizeLimit(limit);
  return entry.read(offset, limit);
}
