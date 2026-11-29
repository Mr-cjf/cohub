/**
 * 构建辅助脚本：把 DSH 侧已验证的 Graphify 核心生成到本包 src/graphify/core.ts
 *
 * 为什么是「生成」而不是「复制一份手改」：
 *   - 核心（GraphifyManager + 纯函数）有 25/24 个单测在 dsh-cohub 侧跑通，
 *     两份手写副本必然漂移；
 *   - 但 npm 包**不能**在运行时 import 兄弟包路径（发布产物里没有 ../dsh-cohub），
 *     也不能让 d.ts 泄漏未发布的 sibling 类型。
 * 因此：build 时把 `../dsh-cohub/src/graphify.ts` 原样搬进本包，加生成头 + 剥掉
 * 任何 sibling 相对 import（核心只 import node: 内置模块，剥离后为空操作）。
 * 产物 `src/graphify/core.ts` 被 .gitignore 排除，禁止手改。
 *
 * 用法：bun run scripts/sync-graphify-core.ts
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const PKG_DIR = path.resolve(__dirname, '..');
const SOURCE = path.resolve(PKG_DIR, '..', 'dsh-cohub', 'src', 'graphify.ts');
const TARGET = path.resolve(PKG_DIR, 'src', 'graphify', 'core.ts');

if (!fs.existsSync(SOURCE)) {
  console.error(`❌ 找不到 Graphify 核心源: ${SOURCE}`);
  process.exit(1);
}

const raw = fs.readFileSync(SOURCE, 'utf-8');

// 自包含闸门：核心只允许 import node: 内置模块（版本敏感契约，见 core 头注释）。
const siblingImports = [...raw.matchAll(/^\s*import[^'"]*from\s+['"]([^'"]+)['"]/gm)]
  .map((m) => m[1])
  .filter((spec) => !spec.startsWith('node:'));

const header = [
  '// 自动生成，请勿手动编辑。',
  '// 源文件：packages/dsh-cohub/src/graphify.ts（GraphifyManager + 纯函数，DSH 侧单测已覆盖）',
  '// 重新生成：bun run scripts/sync-graphify-core.ts（build 第一步）',
  '// 生成策略：原样搬运 + 自包含校验（只许 node: 内置 import），保证发布产物无兄弟包依赖。',
  '',
].join('\n');

fs.mkdirSync(path.dirname(TARGET), { recursive: true });

if (siblingImports.length > 0) {
  console.error(
    `❌ Graphify 核心引入了非 node: 依赖: ${siblingImports.join(', ')}\n` +
      '   该核心必须自包含，否则本包发布产物会在运行时缺依赖。',
  );
  process.exit(1);
}

fs.writeFileSync(TARGET, header + raw, 'utf-8');
const lines = raw.split('\n').length;
console.log(`✅ 已生成 src/graphify/core.ts（${lines} 行，源: dsh-cohub/src/graphify.ts）`);
