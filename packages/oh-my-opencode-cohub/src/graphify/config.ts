/**
 * Graphify 配置解析（OpenCode 侧）
 *
 * 字段保持最小：enabled / cli / budget / maxOutputChars。
 * 读取顺序（后者覆盖前者）：
 *   1. 内置默认（enabled=true、cli=graphify、budget=300、输出 3000 字符）
 *   2. 环境变量（COHUB_GRAPHIFY_*，便于 CI / 临时排查）
 *   3. 宿主插件 options 的 `graphify` 段（用户在 opencode.json 里配置）
 *
 * 「默认 enabled」是包风格选择：装好即可用查询，但图不存在时查询会自动首建一次
 * （见 tools/graphify.ts 的 bootstrap），用户可显式 `graphify.enabled = false` 关成零影响。
 */

import { clampBudget, MAX_OUTPUT_CHARS_DEFAULT } from './core';

/** 默认查询遍历预算：小预算，避免一次查询把大图整块拉进上下文 */
export const DEFAULT_BUDGET = 300;
/** 默认回传字符上限（硬上限，超出即头尾裁剪） */
export const DEFAULT_MAX_OUTPUT_CHARS = 3_000;
/** 默认 CLI 名（npm 包 graphifyy 安装出的可执行文件；可配绝对路径） */
export const DEFAULT_CLI = 'graphify';

export interface GraphifyConfig {
  enabled: boolean;
  cli: string;
  budget: number;
  maxOutputChars: number;
}

function parseBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on', 'enabled'].includes(v)) return true;
    if (['0', 'false', 'no', 'off', 'disabled'].includes(v)) return false;
  }
  return fallback;
}

function parsePositiveInt(value: unknown, fallback: number, cap: number): number {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(cap, Math.floor(n));
}

/**
 * 解析配置。`options` 是宿主插件 options（`Record<string, unknown>`），
 * 其中 `options.graphify` 是可选对象段。
 */
export function resolveGraphifyConfig(
  options?: unknown,
  env: NodeJS.ProcessEnv = process.env,
): GraphifyConfig {
  const source =
    options && typeof options === 'object'
      ? ((options as Record<string, unknown>).graphify as Record<string, unknown> | undefined)
      : undefined;
  const section = source && typeof source === 'object' ? source : {};

  const enabled = parseBool(
    section.enabled ?? env.COHUB_GRAPHIFY_ENABLED,
    true,
  );
  const rawCli = section.cli ?? env.COHUB_GRAPHIFY_CLI;
  const cli = typeof rawCli === 'string' && rawCli.trim().length > 0 ? rawCli.trim() : DEFAULT_CLI;
  const budget = clampBudget(
    parsePositiveInt(section.budget ?? env.COHUB_GRAPHIFY_BUDGET, DEFAULT_BUDGET, 5_000),
  );
  const maxOutputChars = parsePositiveInt(
    section.maxOutputChars ?? env.COHUB_GRAPHIFY_MAX_OUTPUT,
    DEFAULT_MAX_OUTPUT_CHARS,
    MAX_OUTPUT_CHARS_DEFAULT * 4,
  );

  return { enabled, cli, budget, maxOutputChars };
}
