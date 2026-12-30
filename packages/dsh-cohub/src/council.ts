// dsh-port/src/council.ts —— 多模型共识工具（M4）
// 移植自 OpenCode 版 src/tools/council.ts 的聚合逻辑；
// 多模型并行不再手动建 session：直接走 ctx.subagents seam + agentOptions 路由覆盖。
//
// T3 包B：councillors **一律显式独立只读档位**（tier "ro" → presetForTier），并带上父组合
// （parentComposition）。原因：council 是只读分析，如果省略 agentPreset，宿主会按
// `applyChildComposition` 复制父组合 —— 从纯调度父（co-orchestrator / lead-only 团队）派出的
// councillor 会继承一个**没有执行工具**的空壳组合（council 连只读代码库检查都做不了），
// 现场只会看到模型空谈。显式档位让每个 councillor 稳定拿到只读工具（read / grep / glob），
// 与模型并行、聚合、用户设置（councillors / 超时 / provider）互不影响。
// 只读档位在宿主侧缺失/被拒时由 startSubagentRun 按 parentComposition fail-closed 并报真实 id，
// 绝不静默退回继承父组合。
import { defineTool } from "@deepseek-ai/dsh-tools";
import { contentText } from "./text-utils.ts";
import { DEFAULT_SPAWN_TRANSPORT, resolveAgentPresetId, startSubagentRun } from "./delegate.ts";
import {
  classifyParentComposition,
  presetForTier,
  type DispatchOnlySnapshot,
} from "./roles.ts";
import { shortModelLabel } from "./shared/model.ts";
import { COUNCIL_TIMEOUT_MS } from "./shared/constants.ts";
import {
  type CouncillorResult,
  formatCouncillorPrompt,
  formatCouncillorResults,
} from "./shared/consensus.ts";
export { shortModelLabel };
export {
  type CouncillorResult,
  formatCouncillorPrompt,
  formatCouncillorResults,
} from "./shared/consensus.ts";

/** 单个 councillor 配置（来自 cordis.patch.yml 的 cohub 行 config） */
export interface CouncillorConfig {
  name: string;
  provider: string;
  model: string;
  /** 可选推理强度；缺省/空串 = 不覆盖模型默认。 */
  reasoningEffort?: string;
  prompt?: string;
}

/** council 工具运行时配置 */
export interface CouncilRuntimeConfig {
  /**
   * 每次调用时取当前 councillors 快照（来自 volatile Config，设置页保存后下一调用即生效）。
   * 不缓存数组引用；一次 execute 内只读取一次，保证本次会议的配置稳定。
   */
  getCouncillors: () => readonly CouncillorConfig[];
  councilTimeoutMs: number;
  councilProvider: string;
  /**
   * 父组合判定所需快照（teams / customRoles / roleOverrides，来自 settings）。
   *
   * 不提供时按空快照判定：团队型纯调度父可能被判成 "exec"，从而少拦一层；index.ts 注册时
   * 接入 currentSettings()，让 council 与 delegate 用**同一份**判定输入。
   */
  parentSnapshot?: () => DispatchOnlySnapshot;
}

/** 去空白并校验单次会议的 councillors 快照；不合法时在发起任何模型请求前失败。 */
function validateCouncillors(raw: readonly CouncillorConfig[]): CouncillorConfig[] {
  if (raw.length === 0) {
    throw new Error("council_session: 尚未配置 councillor。请到 设置 → CoHub 代理 → 多模型共识 添加至少两个模型后重试。");
  }
  const seen = new Set<string>();
  const normalized: CouncillorConfig[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i] ?? ({} as CouncillorConfig);
    const name = typeof c.name === "string" ? c.name.trim() : "";
    const provider = typeof c.provider === "string" ? c.provider.trim() : "";
    const model = typeof c.model === "string" ? c.model.trim() : "";
    const reasoningEffort = typeof c.reasoningEffort === "string" ? c.reasoningEffort.trim() : "";
    const row = `第 ${i + 1} 个 councillor`;
    if (!name || !provider || !model) {
      throw new Error(`council_session: ${row} 缺少名称、provider 或 model。请到 设置 → CoHub 代理 → 多模型共识 补全配置。`);
    }
    if (seen.has(name)) {
      throw new Error(`council_session: ${row} 的名称「${name}」重复。请到 设置 → CoHub 代理 → 多模型共识 使用唯一名称。`);
    }
    seen.add(name);
    normalized.push({
      name,
      provider,
      model,
      ...(reasoningEffort !== "" ? { reasoningEffort } : {}),
      ...(typeof c.prompt === "string" ? { prompt: c.prompt } : {}),
    });
  }
  return normalized;
}

/**
 * 创建 council_session 工具。
 * 并行调用 ctx.subagents.startActivation()（实际路径 startSubagentRun → startActivation），
 * 每个 councillor 通过 agentOptions 路由到自己的 provider/model，并**显式**指定只读档位
 * agentPreset（不继承父组合）；结果聚合为结构化文本返回给调用代理（co-council）综合。
 */
export function createCouncilTool(config: CouncilRuntimeConfig, ctx: any) {
  return defineTool({
    name: "council_session",
    description: "启动多模型共识会议：把同一 prompt 并行发送给所有已配置的 councillor 模型，返回带综合流程指引的格式化回复，供你逐一审查并综合。councillors 在「设置 → CoHub 代理 → 多模型共识」中配置；至少两个模型才形成多模型共识。",

    parameters: {
      prompt: {
        type: "string",
        required: true,
        description: "发送给所有 councillor 的提示。",
      },
    },

    output: {
      schema: { type: "string" as const },
      render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: String(value) }],
    },

    isConcurrencySafe: () => true,

    async execute(args: { prompt: string }, exec: any) {
      const parent = exec?.agent;
      if (!parent) throw new Error("council_session requires a calling agent (exec.agent was undefined)");

      const councillors = validateCouncillors(config.getCouncillors() ?? []);
      const provider = config.councilProvider ?? DEFAULT_SPAWN_TRANSPORT;
      const timeoutMs = config.councilTimeoutMs ?? COUNCIL_TIMEOUT_MS;

      // 父组合：与 delegate 同源判定。council 不继承父组合，这里只用它决定「档位被拒时是否允许
      // 继承重试」（只有可证明的执行型父才允许，见 startSubagentRun）。
      const parentPresetId = resolveAgentPresetId(ctx, parent);
      const parentComposition = classifyParentComposition(parentPresetId, config.parentSnapshot?.() ?? {});
      // councillor 的独立只读档位（tier "ro"）。co-council 的档位也是 ro，语义一致。
      const councillorPreset = presetForTier("ro");

      // 并行启动所有 councillor
      const starts = await Promise.allSettled(councillors.map(c =>
        startSubagentRun(ctx, provider, {
          label: `council:${c.name}`,
          prompt: [{ type: "text", text: formatCouncillorPrompt(String(args.prompt), c.prompt) }],
          parent,
          agentOptions: {
            provider: c.provider,
            model: c.model,
            ...(c.reasoningEffort ? { reasoningEffort: c.reasoningEffort } : {}),
          },
          // 显式独立只读档位 + 父组合：绝不从纯调度/只读父继承出空壳组合
          agentPreset: councillorPreset,
          parentComposition,
          // T3：council 的每个 councillor 都是只读任务（tier ro）——即使父组合可证明是执行型，
          // 也只允许用独立只读 preset，绝不降级继承父组合（否则 councillor 会拿到写盘 / shell）。
          taskTier: "ro",
          signal: exec.signal,
        }),
      ));

      const results: CouncillorResult[] = [];
      for (let i = 0; i < councillors.length; i++) {
        const c = councillors[i];
        const s = starts[i];
        if (s.status === "rejected") {
          results.push({
            name: c.name, model: c.model, status: "failed",
            error: s.reason instanceof Error ? s.reason.message : String(s.reason),
          });
          continue;
        }
        const run = s.value;
        run.result.catch(() => {}); // dispose 后的拒绝不产生 unhandledRejection
        // 超时定时器必须显式清理：race 输掉的那个分支不会被取消，若 councillor 正常早返回，
        // 定时器会一直挂在事件循环上直到超时才 fire（缺省 180s），把宿主执行单元多钉住最多
        // 180 秒。这里用 finally 保证「谁先返回」都会清理（正常返回 / 超时 / 抛错三条路径）。
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const outcome = await Promise.race([
            run.result,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
            }),
          ]);
          // diagnostic 按官方契约只随非 completed 结果出现；completed 时忽略，保持原样
          const diag = outcome.stopReason !== "completed" && typeof outcome.diagnostic === "string"
            ? outcome.diagnostic
            : undefined;
          results.push({
            name: c.name,
            model: c.model,
            status: outcome.stopReason === "completed" ? "completed" : outcome.stopReason,
            result: contentText(outcome.output) || undefined,
            ...(diag === undefined ? {} : { error: `diagnostic: ${diag}` }),
          });
        } catch (e) {
          results.push({
            name: c.name, model: c.model, status: "failed",
            error: e instanceof Error ? e.message : String(e),
          });
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          try { run.dispose(); } catch { /* 已释放 */ }
        }
      }

      const text = formatCouncillorResults(String(args.prompt), results);
      const completedCount = results.filter(r => r.status === "completed").length;
      const composition = results.map(r => `${r.name}: ${shortModelLabel(r.model)}`).join(", ");
      return `${text}\n\n---\n*Council: ${completedCount}/${results.length} councillors responded (${composition})*`;
    },
  });
}
