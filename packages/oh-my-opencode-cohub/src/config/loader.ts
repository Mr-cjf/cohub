import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { ContextConfig, ReuseBudgetConfig } from '../context/types';
import type { QualityConfig } from '../task-manager/quality';
import { DEFAULT_CONTEXT_CONFIG, DEFAULT_REUSE_BUDGET_CONFIG } from '../context/types';

// P2-4: Council 相关类型统一复用 council.ts 定义，消除双定义漂移
//（纯类型 import + re-export，运行时零依赖；council.ts 不 import loader.ts，无循环依赖）
import type { CouncilConfig, CouncilPreset, CouncillorConfig } from '../tools/council';
export type { CouncilConfig, CouncilPreset, CouncillorConfig };
import type { CtxDiagConfig } from '../context/diag-log';
export type { CtxDiagConfig };

/** 用户配置中单个代理的覆盖项 */
export interface AgentOverride {
  model?: string;
  variant?: string;
  prompt?: string;
}

export interface CoHubConfig {
  agents?: Record<string, AgentOverride>;
  council?: CouncilConfig;
  context?: Partial<ContextConfig>;  // 用户可覆盖部分字段
  /** 质量回送配置（P0-1 负反馈闭环，默认开启） */
  quality?: Partial<QualityConfig>;
  /** 软复用预算配置（默认开启，仅提示不建议复用；非法字段消费侧回退默认） */
  reuseBudget?: Partial<ReuseBudgetConfig>;
  /** 诊断日志配置（默认全部关闭：ctx-diag opt-in；新增字段，旧配置缺省即安全） */
  diag?: CtxDiagConfig;
}

/** 用户级配置文件路径（导出：v2 入口的配置热重载需要监听它） */
export const USER_CONFIG_PATH = path.join(os.homedir(), '.config', 'opencode', 'oh-my-opencode-cohub.json');

/** 项目级配置文件相对项目根的路径（导出原因同上） */
export const PROJECT_CONFIG_RELATIVE = path.join('.opencode', 'oh-my-opencode-cohub.json');

/** 加载用户配置（项目级优先覆盖用户级） */
export function loadCoHubConfig(projectDir?: string): CoHubConfig {
  const base = readJSON(USER_CONFIG_PATH) as CoHubConfig;
  if (!projectDir) return base;

  const projectPath = path.join(projectDir, PROJECT_CONFIG_RELATIVE);
  const project = readJSON(projectPath) as CoHubConfig;
  if (!project || Object.keys(project).length === 0) return base;

  // 项目级覆盖用户级（shallow merge per-agent）
  const merged: CoHubConfig = { ...base };
  if (project.agents) {
    merged.agents = { ...base.agents, ...project.agents };
  }
  if (project.council) {
    merged.council = project.council;
  }
  if (project.context) {
    merged.context = { ...base.context, ...project.context };
  }
  if (project.quality) {
    merged.quality = { ...base.quality, ...project.quality };
  }
  if (project.reuseBudget) {
    merged.reuseBudget = { ...base.reuseBudget, ...project.reuseBudget };
  }
  if (project.diag) {
    merged.diag = { ...base.diag, ...project.diag };
  }
  return merged;
}

/**
 * 解析复用预算配置（消费侧兜底，对齐 isQualityEnabled 的现有模式）：
 * - 配置缺失 → 默认 { enabled: true, maxInputTokens: 200_000 }；
 * - enabled 非 boolean / maxInputTokens 非正有限数 → 分别回退默认值；
 * - 非法字段不影响其余字段（可关可调，非法不报错不中断）。
 */
export function resolveReuseBudget(config?: Partial<ReuseBudgetConfig> | null): ReuseBudgetConfig {
  const enabled = typeof config?.enabled === 'boolean'
    ? config.enabled
    : DEFAULT_REUSE_BUDGET_CONFIG.enabled;
  const max = config?.maxInputTokens;
  const maxInputTokens = typeof max === 'number' && Number.isFinite(max) && max > 0
    ? max
    : DEFAULT_REUSE_BUDGET_CONFIG.maxInputTokens;
  return { enabled, maxInputTokens };
}

function readJSON(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export { DEFAULT_CONTEXT_CONFIG, DEFAULT_REUSE_BUDGET_CONFIG };
