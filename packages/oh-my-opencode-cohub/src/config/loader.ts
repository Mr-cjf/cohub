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
  return loadCoHubConfigInternal(projectDir, false);
}

/**
 * 严格版加载：文件**存在但内容不是合法 JSON**（或读取失败）时抛错，
 * 而不是当成"空配置"。
 *
 * 为什么需要：热重载把"读不到配置"等同于"用户删掉了全部覆盖"，会把已经生效的
 * model/variant 回滚成内置默认值——编辑到一半的半截 JSON 就会造成这种误回滚。
 * 热重载用本函数，出错时调用方保留上一份有效配置；首次加载仍用宽松版，
 * 保证坏配置不会让插件构造直接失败（宿主里插件加载失败比旧配置更糟）。
 */
export function loadCoHubConfigStrict(projectDir?: string): CoHubConfig {
  return loadCoHubConfigInternal(projectDir, true);
}

function loadCoHubConfigInternal(projectDir: string | undefined, strict: boolean): CoHubConfig {
  const base = readJSON(USER_CONFIG_PATH, strict) as CoHubConfig;
  if (!projectDir) return base;

  const projectPath = path.join(projectDir, PROJECT_CONFIG_RELATIVE);
  const project = readJSON(projectPath, strict) as CoHubConfig;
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

function readJSON(filePath: string, strict = false): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw) as Record<string, unknown>;
  } catch (error) {
    // 宽松模式（首次加载）保持原有"坏配置=无配置"行为，插件仍能起来；
    // 严格模式（热重载）必须把错误交回调用方，绝不能静默回滚用户已生效的覆盖。
    if (strict && fs.existsSync(filePath)) {
      throw new Error(
        `配置文件不是合法 JSON: ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return {};
  }
}

export { DEFAULT_CONTEXT_CONFIG, DEFAULT_REUSE_BUDGET_CONFIG };
