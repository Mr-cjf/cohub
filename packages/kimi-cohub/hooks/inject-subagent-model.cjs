#!/usr/bin/env node
/**
 * Kimi Code PreToolUse hook：给 Agent / AgentSwarm 调用按 subagent_type 强制注入 model。
 *
 * 接线方式（~/.kimi-code/config.toml）：
 *   [[hooks]]
 *   event = "PreToolUse"
 *   matcher = "^(Agent|AgentSwarm)$"
 *   command = '"C:/Program Files/nodejs/node.exe" "C:/Users/14023/myproject/cohub/packages/kimi-cohub/hooks/inject-subagent-model.cjs"'
 *   timeout = 10
 *
 * 契约（app.asar out/controller-*.cjs）：stdin 收到 snake_case 的
 * {hook_event_name, session_id, cwd, tool_name, tool_input, tool_call_id}；
 * 退出码 0 且 stdout 输出 {"hookSpecificOutput":{"updatedInput":<整份参数对象>}}
 * 就会整体替换工具参数，随后重新 zod 校验再执行。
 *
 * 映射表的权威版本：packages/kimi-cohub/docs/model-mapping.md §2。
 * 改这里必须同步该文档（以及 config.toml 的 [secondary_model.models] 键）。
 */
"use strict";

/**
 * 两档映射（池 [secondary_model.models] 里只有这两个键）：
 *   重活档 = guiyi/gpt-6.3-astra（需读大量代码并产出精确改动、需强推理）
 *   轻活档 + 兜底 = guiyi/gpt-6.1-sol（检索/读文档/看图/规则扫描/文本创作）
 *
 * 关于 kimi-code：本机订阅对 provider managed:kimi-code 全部 403（会话日志：
 * `WARN llm request failed model=kimi-code/k3.2-flash errorName=auth statusCode=403
 *  errorMessage="Your current subscription does not have access to Kimi Code right now."`），
 * kimi-code/* 订阅不可用，故未入池：池里没有 k3.1-pro / k3.2-flash 这两个键。
 * 调用方把 model 写成 kimi-code/* 时，宿主在调用阶段直接报 Invalid model；
 * 已知角色无论漏传还是传什么，本 hook 只注入下面两档之一的池内键。
 */
const HEAVY_MODEL = "guiyi/gpt-6.3-astra";
const LIGHT_MODEL = "guiyi/gpt-6.1-sol";

// 18 个角色中，co-orchestrator 是调用方/会话自身模型，不在此表（不派发自己）。
// 其余 17 个：重活 7（astra） + 轻活 10（sol）。
const ROLE_MODEL = {
  // ── 重活档：guiyi/gpt-6.3-astra ───────────────────────────────────────
  "co-fixer": HEAVY_MODEL, // 读大量源码 + 精确改动 + 构建测试
  "co-cordis": HEAVY_MODEL, // 插件/preset 跨文件排障与精确修复
  "co-designer": HEAVY_MODEL, // 读图 + 产出视觉精确的 UI 代码
  "co-oracle": HEAVY_MODEL, // 架构/代码审查、复杂调试，强推理
  "co-planner": HEAVY_MODEL, // 综合需求/证据/规范，产出精确任务分解
  "co-council": HEAVY_MODEL, // 不可逆决策的并行共识，强推理
  "co-team-member": HEAVY_MODEL, // 写类通用队员，可能直接改代码/配置并交付
  // ── 轻活档 + 兜底：guiyi/gpt-6.1-sol ─────────────────────────────────
  "co-explorer": LIGHT_MODEL, // 高频检索/定位
  "co-librarian": LIGHT_MODEL, // 读官方文档/API/GitHub
  "co-observer": LIGHT_MODEL, // 看图/PDF/截图分析
  "co-rule-user": LIGHT_MODEL, // 规则扫描与摘要
  "co-rule-project": LIGHT_MODEL, // 规则扫描与摘要
  "co-rule-app": LIGHT_MODEL, // 规则扫描与摘要
  "co-writer": LIGHT_MODEL, // 中文文本创作/改稿
  "co-editor": LIGHT_MODEL, // 中文审校
  "co-outliner": LIGHT_MODEL, // 中文选题与提纲
  "co-team-lead": LIGHT_MODEL, // 纯调度/验收汇总，不产代码
};

function pick(obj, snake, camel) {
  if (obj == null) return undefined;
  if (obj[snake] !== undefined) return obj[snake];
  return obj[camel];
}

function run(payload) {
  const event = pick(payload, "hook_event_name", "hookEventName");
  if (event !== "PreToolUse") return;

  const tool = pick(payload, "tool_name", "toolName");
  if (tool !== "Agent" && tool !== "AgentSwarm") return;

  const input = pick(payload, "tool_input", "toolInput");
  if (!input || typeof input !== "object" || Array.isArray(input)) return;

  // 续跑：Agent(resume) / AgentSwarm(resume_agent_ids) 保留原子代理模型，禁止传 model
  if (input.resume !== undefined || input.resume_agent_ids !== undefined) return;

  const role = pick(input, "subagent_type", "subagentType");
  const model = typeof role === "string" ? ROLE_MODEL[role] : undefined;
  if (model === undefined) return; // 未知角色（coder/Explore 等）不碰
  if (input.model === model) return; // 已经是目标值，无需改写

  const updated = Object.assign({}, input, { model });
  const out = JSON.stringify({ hookSpecificOutput: { updatedInput: updated } });
  if (process.env.COHUB_HOOK_DEBUG === "1") {
    process.stderr.write(`[inject-subagent-model] ${role} -> ${model}\n`);
  }
  process.stdout.write(out);
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  raw += chunk;
});
process.stdin.on("end", () => {
  try {
    run(JSON.parse(raw));
  } catch (err) {
    // 任何异常都静默放行：hook 不能成为工具调用的单点故障
    if (process.env.COHUB_HOOK_DEBUG === "1") process.stderr.write(`[inject-subagent-model] skip: ${err}\n`);
  }
});
