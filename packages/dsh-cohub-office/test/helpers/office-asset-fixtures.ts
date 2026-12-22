// test/helpers/office-asset-fixtures.ts —— 办公室素材测试的**唯一** fixture 来源
//
// 为什么需要它：`assets/office-community/` 与 `assets/office-character-animation/` 是
// 本地试用素材（.gitignore 忽略、不在 `files` 白名单），干净检出里**根本不存在**。
// 旧测试直接读包内目录，所以在没有任何私素材的机器上必然红（缺图 / manifest 缺失）。
//
// 本 helper 在**专用临时目录**现场生成结构合法的素材：
// - PNG：1×1 RGBA + 带 CRC 的 IHDR/tEXt/IDAT/IEND，字节全部本仓库原创（无第三方素材）；
//   用 tEXt 注释长度拉开各文件体积，因此每个文件都 > 101 字节（旧断言会取 bytes[100]）。
// - WebM：只有合法 EBML 头（DocType=webm）+ 填充字节 —— 这是**路由/清单/校验契约 fixture**，
//   **不宣称**是可播放的 VP9 alpha 流。
// - `manifest.json` 的 bytes / sha256 均由运行时真实计算并写入，与磁盘字节一致。
// - 另建一个隔离的 `DSH_HOME`（`<root>/home`），让 `localFallback` 分支（包内缺失 → 本地接管）
//   在不碰真实 `~/.dsh` 的前提下可测。**不写** `assets/`，不复制任何私人家目录内容。
//
// 只导出 `createOfficeAssetFixture()`；调用方负责在结束前 `fixture.cleanup()`。
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)])), 0);
  return Buffer.concat([head, Buffer.from(data), crc]);
}

/** 1×1 RGBA PNG（自造、结构合法）；`pad` 只改 tEXt 注释长度，用来拉开文件体积。 */
export function makePngFixture(pad: number, tint: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = deflateSync(Buffer.from([0x00, tint, 0x33, 0x66, 0xff]));
  const text = Buffer.from("Comment\0cohub original fixture " + "x".repeat(pad), "latin1");
  return Buffer.concat([
    signature,
    pngChunk("IHDR", new Uint8Array(ihdr)),
    pngChunk("tEXt", new Uint8Array(text)),
    pngChunk("IDAT", new Uint8Array(idat)),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

/** 最小 EBML 头（DocType=webm）+ 填充；**契约 fixture，不宣称可播放**。 */
export function makeWebmFixture(pad: number): Buffer {
  const header = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84,
    0x77, 0x65, 0x62, 0x6d, 0x42, 0x87, 0x81, 0x04, 0x42, 0x85, 0x81, 0x02]);
  return Buffer.concat([header, Buffer.alloc(pad, 0x00)]);
}

export interface OfficeAssetFixtureOptions {
  /** 额外生成 GPT idle 两件套 + `gpt-idle-manifest.json`（缺省 false：保持 animationAssets.total=2）。 */
  gpt?: boolean;
  /** 是否建隔离 `DSH_HOME`（缺省 true；`localFallback` 分支需要）。 */
  home?: boolean;
}

export interface OfficeAssetFixture {
  /** 临时根目录（package 形状：`<root>/assets/...`、`<root>/home`）。 */
  readonly root: string;
  /** `<root>/assets/office-community` —— 可直接当 `applyOfficeAssets({directory})` 注入。 */
  readonly community: string;
  /** `<root>/assets/office-character-animation` —— 可直接当 `applyOfficeAnimationAssets({directory})` 注入。 */
  readonly animation: string;
  /** 隔离 DSH_HOME（`<root>/home`），内容同 community/animation（无 GPT，除非 `gpt:true`）。 */
  readonly home: string;
  readonly deepseekPng: Buffer;
  readonly gptPng: Buffer;
  readonly geminiPng: Buffer;
  readonly posterPng: Buffer;
  readonly loopWebm: Buffer;
  cleanup(): void;
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** 在专用 TEMP 里生成一套完整素材 fixture。 */
export function createOfficeAssetFixture(options: OfficeAssetFixtureOptions = {}): OfficeAssetFixture {
  const wantGpt = options.gpt === true;
  const wantHome = options.home !== false;

  const deepseekPng = makePngFixture(300, 0x10);
  const gptPng = makePngFixture(120, 0x20);
  const geminiPng = makePngFixture(64, 0x30);
  const posterPng = makePngFixture(210, 0x40);
  const loopWebm = makeWebmFixture(2032);

  const root = mkdtempSync(join(tmpdir(), "cohub-office-asset-fixture-"));
  const community = join(root, "assets", "office-community");
  const animation = join(root, "assets", "office-character-animation");

  function writeCommunity(dir: string): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "deepseek.png"), deepseekPng);
    writeFileSync(join(dir, "gpt.png"), gptPng);
    writeFileSync(join(dir, "gemini.png"), geminiPng);
    writeFileSync(join(dir, "NOTICE.md"), "# 原创 fixture\n\n由 test/helpers/office-asset-fixtures.ts 现场生成，无第三方素材。\n");
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({
      assets: [
        { id: "deepseek", file: "deepseek.png", bytes: deepseekPng.byteLength, sha256: sha256(deepseekPng) },
        { id: "gpt", file: "gpt.png", bytes: gptPng.byteLength, sha256: sha256(gptPng) },
        { id: "gemini", file: "gemini.png", bytes: geminiPng.byteLength, sha256: sha256(geminiPng) },
      ],
    }, null, 2));
  }

  function writeAnimation(dir: string): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "deepseek-idle.webm"), loopWebm);
    writeFileSync(join(dir, "deepseek-idle-poster.png"), posterPng);
    writeFileSync(join(dir, "NOTICE.md"), "# 原创 fixture\n\nEBML 头契约 fixture（不宣称可播放）；无第三方素材。\n");
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({
      runtime: {
        file: "deepseek-idle.webm",
        bytes: loopWebm.byteLength,
        posterFile: "deepseek-idle-poster.png",
        posterBytes: posterPng.byteLength,
      },
    }, null, 2));
    if (!wantGpt) return;
    writeFileSync(join(dir, "gpt-idle.webm"), loopWebm);
    writeFileSync(join(dir, "gpt-idle-poster.png"), posterPng);
    writeFileSync(join(dir, "gpt-idle-manifest.json"), JSON.stringify({
      runtime: {
        file: "gpt-idle.webm",
        bytes: loopWebm.byteLength,
        posterFile: "gpt-idle-poster.png",
        posterBytes: posterPng.byteLength,
        sha256: sha256(loopWebm),
        posterSha256: sha256(posterPng),
      },
    }, null, 2));
  }

  writeCommunity(community);
  writeAnimation(animation);

  const home = join(root, "home");
  if (wantHome) {
    writeCommunity(join(home, "cohub", "office-assets", "community"));
    writeAnimation(join(home, "cohub", "office-assets", "character-animation"));
  }

  return {
    root,
    community,
    animation,
    home,
    deepseekPng,
    gptPng,
    geminiPng,
    posterPng,
    loopWebm,
    cleanup(): void {
      rmSync(root, { recursive: true, force: true });
    },
  };
}