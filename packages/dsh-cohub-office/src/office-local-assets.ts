/**
 * 本地私用 Office 素材的**窄加载层**（host 侧，DSH_HOME 固定目录）。
 *
 * ── 解决的问题 ────────────────────────────────────────────────────────────────
 * 社区三张图集与角色 idle 动画曾放在**包内** `assets/office-community/`、
 * `assets/office-character-animation/`。这些目录不进 npm（许可 unknown / 本地试用），
 * 升级或重装插件后包内目录被替换/消失，用户已有的本地素材随之"失效"。
 * 本模块把这些本地试用素材固定到用户自己的 DSH_HOME，使升级后仍可继续供给（不再依赖包内目录；
 * 公开 npm 包只带 vendor/claude-office/public 的 MIT 原生素材）。
 *
 * ── 目录规范（唯一允许的位置，均由宿主正式 helper 解析） ───────────────────────
 *   dshHomePath("cohub", "office-assets")            ← 根（respects $DSH_HOME）
 *     ├─ community/                                  ← 3 张社区图集 + manifest.json + NOTICE.md
 *     │    deepseek.png / gpt.png / gemini.png / manifest.json / NOTICE.md
 *     └─ character-animation/                        ← 鲸鱼娘 idle 动画
 *          deepseek-idle.webm / deepseek-idle-poster.png / manifest.json / NOTICE.md
 * 路径一律经 `@deepseek-ai/dsh-home-paths` 的 `dshHomePath` 解析（与 env-signatures.ts:84、
 * review-store.ts:51 同一用法），**不自己拼 `~/.dsh`**，也不读任何设置/会话/凭据。
 *
 * ── 安全边界（逐条对齐任务约束） ──────────────────────────────────────────────
 * | 风险 | 处置 |
 * |---|---|
 * | 请求控制路径 | 文件名来自模块内常量白名单，请求的 pathname/query **不参与**文件定位 |
 * | 符号链接逃逸 | `realpath(目录)` 与 `realpath(文件)` 都解析后，文件必须**直接**位于该真实目录下 |
 * | 谎报 MIME / 损坏字节 | PNG 8 字节头 / WebM EBML 头校验，不符一律当「无资源」 |
 * | 内容被替换 | 与 `manifest.json` 记录的 `bytes`（+ 有 sha256 时）逐字节比对 |
 * | 泄露路径/凭据 | 只返回稳定短码；本模块**不读**任何 token / 会话 / 设置文件 |
 *
 * ── 供给方式（与既有路由完全一致） ────────────────────────────────────────────
 * 本模块**不注册任何路由**。它只提供"读一字节数组"的纯函数，由
 * `office-assets.ts`（3 条 PNG 路由）与 `office-character-animation-assets.ts`
 * （webm/poster 两条路由）作为**第二来源**调用，因此仍然走
 * `connection.fetch.register` + 宿主 `/api` admission + owner 门禁，
 * URL 与 MIME 完全不变。缺文件/损坏 → 上层照旧 404 `office/asset-unavailable`，
 * 前端按既有原生回退渲染。
 *
 * ── 优先级（明确、可预测） ────────────────────────────────────────────────────
 *   包内素材目录（旧行为，字节校验通过即用）
 *     → DSH_HOME 固定目录（本模块；升级后包内缺失时接管）
 *       → 404 原生回退（fail-closed）
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { basename, join, resolve as resolvePath, sep } from "node:path";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";

/** DSH_HOME 下述固定目录的段（根 = dshHomePath("cohub", "office-assets")）。 */
export const OFFICE_LOCAL_ASSETS_SEGMENTS = ["cohub", "office-assets"] as const;
/** 社区图集子目录名（3 张 PNG）。 */
export const OFFICE_LOCAL_COMMUNITY_DIR = "community";
/** 角色 idle 动画子目录名（webm + poster）。 */
export const OFFICE_LOCAL_ANIMATION_DIR = "character-animation";
/** 单文件上限（4 MiB：最大图集 2.9 MB，webm 37 KB）。 */
export const OFFICE_LOCAL_MAX_BYTES = 4 * 1024 * 1024;
/** GPT idle 的**独立**清单名（与 DeepSeek 的 `manifest.json` 完全分开，互不覆盖）。 */
export const OFFICE_LOCAL_GPT_IDLE_MANIFEST_FILE = "gpt-idle-manifest.json";
/** GPT idle 固定媒体文件名（模块常量，**不**来自 manifest 声明，也**不**来自请求）。 */
export const OFFICE_LOCAL_GPT_IDLE_LOOP_FILE = "gpt-idle.webm";
export const OFFICE_LOCAL_GPT_IDLE_POSTER_FILE = "gpt-idle-poster.png";

/** 角色动画的固定 id 白名单（两个家族各两条，同目录、不同 manifest）。 */
export type OfficeLocalAnimationAssetId =
  | "deepseek-idle"
  | "deepseek-idle-poster"
  | "gpt-idle"
  | "gpt-idle-poster";

/** 本地素材根的绝对路径（每次调用重新解析，尊重运行期 $DSH_HOME）。 */
export function officeLocalAssetsRoot(): string {
  return dshHomePath(...OFFICE_LOCAL_ASSETS_SEGMENTS);
}

/** 社区图集目录绝对路径。 */
export function officeLocalCommunityDirectory(): string {
  return join(officeLocalAssetsRoot(), OFFICE_LOCAL_COMMUNITY_DIR);
}

/** 角色动画目录绝对路径。 */
export function officeLocalAnimationDirectory(): string {
  return join(officeLocalAssetsRoot(), OFFICE_LOCAL_ANIMATION_DIR);
}

/** 一个待校验的本地文件期望值（文件名来自模块常量，bytes/sha256 来自同目录 manifest）。 */
export interface OfficeLocalExpectedFile {
  /** 目录内文件名（**不**来自请求；含 `/`、`\`、`..` 直接判非法）。 */
  readonly file: string;
  /** 准确 MIME：只支持 png / webm。 */
  readonly mime: "image/png" | "video/webm";
  /** manifest 记录的字节数（<=0 表示未声明，跳过该层校验）。 */
  readonly bytes?: number | null;
  /** manifest 记录的 sha256（小写 64 hex；缺省/格式不符表示未声明）。 */
  readonly sha256?: string | null;
}

/** 读取结果：要么真实字节，要么一个稳定短码（**绝不**抛给宿主）。 */
export interface OfficeLocalReadResult {
  readonly bytes: Uint8Array | null;
  readonly errorCode: string | null;
}

/** 文件名审计：只允许单段普通文件名。 */
export function auditOfficeLocalFileName(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  if (value.length > 128) return null;
  if (value.includes("/") || value.includes("\\") || value.includes("..")) return null;
  if (value.includes(":") || value.includes("\0")) return null;
  if (value !== basename(value)) return null;
  return value;
}

/** PNG 魔数。 */
function isPng(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 8) return false;
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < magic.length; i += 1) if (bytes[i] !== magic[i]) return false;
  return true;
}

/** WebM / Matroska 的 EBML 魔数。 */
function isEbml(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
}

/** 签名校验：MIME 只支持两种，其余一律 false。 */
export function officeLocalSignatureMatches(bytes: Uint8Array, mime: string): boolean {
  if (bytes.byteLength < 8) return false;
  if (mime === "video/webm") return isEbml(bytes);
  if (mime === "image/png") return isPng(bytes);
  return false;
}

/** errno → 稳定业务码。 */
function failureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ENOENT") return "office/local-asset-enoent";
  if (code === "EACCES" || code === "EPERM") return "office/local-asset-eacces";
  if (code === "EISDIR") return "office/local-asset-not-a-file";
  return "office/local-asset-read-failed";
}

/** `stat` 的元数据投影（只读元数据，不含内容）。 */
export interface OfficeLocalStatInfo {
  isFile(): boolean;
  size: number;
  /** 硬链接数（NTFS/APFS/ext4 都提供；取不到时跳过该门禁）。 */
  nlink?: number;
}

/**
 * **读取前**门禁：只吃 `stat` 元数据，**绝不读内容**。返回 null = 允许读取，否则稳定短码。
 *
 * 顺序即优先级：硬链接 → regular-file → 大小上限 → manifest 声明字节数。
 * 纯函数，可被直接断言（这是「cap 在 read 之前」的可复现证据：读之前只有这些输入）。
 */
export function auditOfficeLocalStat(info: OfficeLocalStatInfo, declared = 0): string | null {
  // 链接控制（二）：素材目录只接受**唯一链接**的文件；nlink>1 说明同一 inode 还有目录外入口，
  // 无法保证「目录内这份字节 = 被审过的那份」，一律 fail-closed（不尝试跟随/比对第二个链接）。
  if (typeof info.nlink === "number" && Number.isInteger(info.nlink) && info.nlink > 1) {
    return "office/local-asset-invalid-link";
  }
  if (!info.isFile()) return "office/local-asset-not-a-file";
  if (!Number.isInteger(info.size) || info.size <= 0 || info.size > OFFICE_LOCAL_MAX_BYTES) {
    return "office/local-asset-invalid-size";
  }
  if (declared > 0 && info.size !== declared) return "office/local-asset-size-mismatch";
  return null;
}

/**
 * 读取并校验一个本地素材文件。**永不抛**：任何异常都收敛成稳定短码。
 *
 * 校验顺序（任一不过即 fail-closed）：
 *   文件名审计 → 目录 realpath → lstat（符号链接/junction 直接拒）→ 文件 realpath 必须落在该
 *   真实目录内 → **stat 门禁（nlink / regular-file / 大小上限 / manifest bytes）→ 才 readFile** →
 *   读取后复核长度 → sha256（若声明）→ 魔数签名。
 */
export async function readOfficeLocalAsset(
  directory: string,
  expected: OfficeLocalExpectedFile,
): Promise<OfficeLocalReadResult> {
  const name = auditOfficeLocalFileName(expected.file);
  if (name === null) return { bytes: null, errorCode: "office/local-asset-invalid-name" };
  if (expected.mime !== "image/png" && expected.mime !== "video/webm") {
    return { bytes: null, errorCode: "office/local-asset-invalid-mime" };
  }
  let realDir: string;
  try {
    realDir = await realpath(resolvePath(directory));
  } catch (error) {
    return { bytes: null, errorCode: failureCode(error) };
  }
  const declared = typeof expected.bytes === "number" && Number.isInteger(expected.bytes) && expected.bytes > 0
    ? expected.bytes
    : 0;
  if (declared > OFFICE_LOCAL_MAX_BYTES) return { bytes: null, errorCode: "office/local-asset-invalid-size" };
  const target = join(realDir, name);
  try {
    // 链接控制（一）：**不跟随**目录内条目。符号链接 / junction / 目录一律拒绝，
    // 不做「跟随后再看落在哪」——Windows 没有 O_NOFOLLOW，realpath 之前必须先 lstat。
    const link = await lstat(target);
    if (link.isSymbolicLink()) return { bytes: null, errorCode: "office/local-asset-invalid-path" };
    // 边界校验：realpath 之后文件仍必须**直接**位于真实目录下（第二道防御，覆盖父目录链接）。
    const realFile = await realpath(target);
    if (!realFile.startsWith(realDir + sep)) return { bytes: null, errorCode: "office/local-asset-invalid-path" };
    if (basename(realFile) !== name) return { bytes: null, errorCode: "office/local-asset-invalid-path" };
    // 读取前门禁：只有 stat 元数据参与判断（nlink / regular-file / 上限 / 声明字节数）。
    const info = await stat(realFile);
    const denied = auditOfficeLocalStat(info, declared);
    if (denied !== null) return { bytes: null, errorCode: denied };
    const bytes = new Uint8Array(await readFile(realFile));
    // 读取后复核：stat 与 read 之间文件可能被换掉；长度必须仍在 cap 内且等于已审过的 size。
    if (bytes.byteLength !== info.size) return { bytes: null, errorCode: "office/local-asset-size-mismatch" };
    const wantSha = typeof expected.sha256 === "string" && /^[0-9a-f]{64}$/.test(expected.sha256)
      ? expected.sha256
      : "";
    if (wantSha !== "") {
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (actual !== wantSha) return { bytes: null, errorCode: "office/local-asset-sha256-mismatch" };
    }
    if (!officeLocalSignatureMatches(bytes, expected.mime)) {
      return { bytes: null, errorCode: "office/local-asset-invalid-signature" };
    }
    return { bytes, errorCode: null };
  } catch (error) {
    return { bytes: null, errorCode: failureCode(error) };
  }
}

/** 社区图集 manifest 的审核投影：id → 期望文件（只保留通过审计的条目）。 */
export interface OfficeLocalCommunityManifest {
  readonly ok: boolean;
  readonly error: string | null;
  readonly entries: Readonly<Record<string, OfficeLocalExpectedFile>>;
}

/**
 * 解析 `community/manifest.json`（同步、只读一次、**永不抛**）。
 * 只采信 `assets[]` 里字段齐全、文件名合法、bytes/sha256 格式正确的条目。
 */
export function loadOfficeLocalCommunityManifest(
  directory = officeLocalCommunityDirectory(),
): OfficeLocalCommunityManifest {
  let text: string;
  try {
    text = readFileSync(join(directory, "manifest.json"), "utf8");
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return {
      ok: false,
      error: code === "ENOENT" ? "office/local-manifest-missing" : "office/local-manifest-read-failed",
      entries: {},
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "office/local-manifest-invalid", entries: {} };
  }
  const list = (parsed as { assets?: unknown } | null)?.assets;
  if (!Array.isArray(list)) return { ok: false, error: "office/local-manifest-invalid", entries: {} };
  const entries: Record<string, OfficeLocalExpectedFile> = {};
  for (const raw of list) {
    const item = raw as { id?: unknown; file?: unknown; bytes?: unknown; sha256?: unknown } | null;
    const id = typeof item?.id === "string" ? item.id : "";
    const file = auditOfficeLocalFileName(item?.file);
    const sha256 = typeof item?.sha256 === "string" && /^[0-9a-f]{64}$/.test(item.sha256) ? item.sha256 : "";
    const bytes = typeof item?.bytes === "number" && Number.isInteger(item.bytes) && item.bytes > 0 ? item.bytes : 0;
    if (id === "" || file === null || sha256 === "" || bytes <= 0) continue;
    entries[id] = { file, mime: "image/png", bytes, sha256 };
  }
  const ok = Object.keys(entries).length === 3;
  return { ok, error: ok ? null : "office/local-manifest-incomplete", entries };
}

/** 角色动画 manifest 的审核投影（`runtime.file` / `runtime.posterFile`）。 */
export interface OfficeLocalAnimationManifest {
  readonly ok: boolean;
  readonly error: string | null;
  readonly loop: OfficeLocalExpectedFile | null;
  readonly poster: OfficeLocalExpectedFile | null;
}

/** 解析 `character-animation/manifest.json`（同步，**永不抛**）。 */
export function loadOfficeLocalAnimationManifest(
  directory = officeLocalAnimationDirectory(),
): OfficeLocalAnimationManifest {
  let text: string;
  try {
    text = readFileSync(join(directory, "manifest.json"), "utf8");
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return {
      ok: false,
      error: code === "ENOENT" ? "office/local-manifest-missing" : "office/local-manifest-read-failed",
      loop: null,
      poster: null,
    };
  }
  try {
    const parsed = JSON.parse(text) as { runtime?: { file?: unknown; bytes?: unknown; posterFile?: unknown; posterBytes?: unknown } };
    const runtime = parsed?.runtime ?? {};
    const loopFile = auditOfficeLocalFileName(runtime.file);
    const posterFile = auditOfficeLocalFileName(runtime.posterFile);
    const loopBytes = typeof runtime.bytes === "number" && Number.isInteger(runtime.bytes) ? runtime.bytes : 0;
    const posterBytes = typeof runtime.posterBytes === "number" && Number.isInteger(runtime.posterBytes) ? runtime.posterBytes : 0;
    const loop = loopFile !== null && loopBytes > 0
      ? { file: loopFile, mime: "video/webm" as const, bytes: loopBytes, sha256: null }
      : null;
    const poster = posterFile !== null && posterBytes > 0
      ? { file: posterFile, mime: "image/png" as const, bytes: posterBytes, sha256: null }
      : null;
    const ok = loop !== null && poster !== null;
    return { ok, error: ok ? null : "office/local-manifest-incomplete", loop, poster };
  } catch {
    return { ok: false, error: "office/local-manifest-invalid", loop: null, poster: null };
  }
}

/**
 * 按固定 ID 读社区图集（3 张 PNG）——供 `office-assets.ts` 作为**第二来源**调用。
 * ID 白名单是模块常量；manifest 缺失/条目不全 → null（上层继续 404 原生回退）。
 */
export async function readOfficeLocalCommunityAsset(id: string): Promise<Uint8Array | null> {
  const directory = officeLocalCommunityDirectory();
  const manifest = loadOfficeLocalCommunityManifest(directory);
  const expected = manifest.entries[id];
  if (expected === undefined) return null;
  const read = await readOfficeLocalAsset(directory, expected);
  return read.bytes;
}

/**
 * GPT idle manifest 的审核投影（`runtime.file` / `runtime.posterFile`）。
 * 与 DeepSeek 的 `manifest.json` 同 schema 形状，但**文件名必须是固定常量**
 * （`gpt-idle.webm` / `gpt-idle-poster.png`），否则整份清单判为无效——
 * 避免有人用清单把 reader 指向目录里别的文件。
 */
export interface OfficeLocalGptIdleManifest {
  readonly ok: boolean;
  readonly error: string | null;
  readonly loop: OfficeLocalExpectedFile | null;
  readonly poster: OfficeLocalExpectedFile | null;
}

/** 解析 `character-animation/gpt-idle-manifest.json`（同步，**永不抛**）。 */
export function loadOfficeLocalGptIdleAnimationManifest(
  directory = officeLocalAnimationDirectory(),
): OfficeLocalGptIdleManifest {
  let text: string;
  try {
    text = readFileSync(join(directory, OFFICE_LOCAL_GPT_IDLE_MANIFEST_FILE), "utf8");
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return {
      ok: false,
      error: code === "ENOENT" ? "office/local-manifest-missing" : "office/local-manifest-read-failed",
      loop: null,
      poster: null,
    };
  }
  try {
    const parsed = JSON.parse(text) as {
      runtime?: { file?: unknown; bytes?: unknown; posterFile?: unknown; posterBytes?: unknown; sha256?: unknown; posterSha256?: unknown };
    };
    const runtime = parsed?.runtime ?? {};
    const loopFile = auditOfficeLocalFileName(runtime.file);
    const posterFile = auditOfficeLocalFileName(runtime.posterFile);
    // 固定 expected spec：声明名与模块常量不一致 → 整份清单不可信。
    if (loopFile !== OFFICE_LOCAL_GPT_IDLE_LOOP_FILE || posterFile !== OFFICE_LOCAL_GPT_IDLE_POSTER_FILE) {
      return { ok: false, error: "office/local-manifest-invalid", loop: null, poster: null };
    }
    const loopBytes = typeof runtime.bytes === "number" && Number.isInteger(runtime.bytes) ? runtime.bytes : 0;
    const posterBytes = typeof runtime.posterBytes === "number" && Number.isInteger(runtime.posterBytes) ? runtime.posterBytes : 0;
    const loopSha = typeof runtime.sha256 === "string" && /^[0-9a-f]{64}$/.test(runtime.sha256) ? runtime.sha256 : null;
    const posterSha = typeof runtime.posterSha256 === "string" && /^[0-9a-f]{64}$/.test(runtime.posterSha256) ? runtime.posterSha256 : null;
    const loop = loopBytes > 0 ? { file: loopFile, mime: "video/webm" as const, bytes: loopBytes, sha256: loopSha } : null;
    const poster = posterBytes > 0 ? { file: posterFile, mime: "image/png" as const, bytes: posterBytes, sha256: posterSha } : null;
    const ok = loop !== null && poster !== null;
    return { ok, error: ok ? null : "office/local-manifest-incomplete", loop, poster };
  } catch {
    return { ok: false, error: "office/local-manifest-invalid", loop: null, poster: null };
  }
}

/** 按固定 ID 读角色动画（两个家族各 webm / poster）——供动画 bridge 作为第二来源调用。 */
export async function readOfficeLocalAnimationAsset(id: OfficeLocalAnimationAssetId): Promise<Uint8Array | null> {
  const directory = officeLocalAnimationDirectory();
  const gpt = id === "gpt-idle" || id === "gpt-idle-poster";
  const manifest = gpt ? loadOfficeLocalGptIdleAnimationManifest(directory) : loadOfficeLocalAnimationManifest(directory);
  const expected = id === "deepseek-idle" || id === "gpt-idle" ? manifest.loop : manifest.poster;
  const fixed = id === "deepseek-idle" ? "deepseek-idle.webm"
    : id === "deepseek-idle-poster" ? "deepseek-idle-poster.png"
      : id === "gpt-idle" ? OFFICE_LOCAL_GPT_IDLE_LOOP_FILE
        : OFFICE_LOCAL_GPT_IDLE_POSTER_FILE;
  if (expected === null || expected.file !== fixed) return null;
  const read = await readOfficeLocalAsset(directory, expected);
  return read.bytes;
}
