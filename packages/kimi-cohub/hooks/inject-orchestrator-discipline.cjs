#!/usr/bin/env node
/**
 * Kimi Code 宿主编排纪律 hook（零运行时依赖，仅 Node 内置模块）。
 *
 * 为什么需要它：Skill 工具虽在 co-orchestrator 白名单里，但模型不保证会主动调用；
 * 提示词里的“必须调 Skill / 必须先声明档位”对模型没有强制力。本 hook 在宿主层
 * 每条用户消息都把纪律作为 additionalContext 重新注入，模型每次都能看到。
 *
 * 注册方式（~/.kimi-code/config.toml）：
 *   [[hooks]]
 *   event = "UserPromptSubmit"
 *   command = '"C:/Program Files/nodejs/node.exe" ".../hooks/inject-orchestrator-discipline.cjs"'
 *   timeout = 10
 *
 *   [[hooks]]
 *   event = "SessionStart"   # 仅写诊断日志，用于空会话验证“hook 被宿主调用”
 *   command = 同上
 *   timeout = 10
 *
 * 契约（Kimi Code 1.7.2 / KAP host 2.10.2，controller bundle 实测）：
 * - stdin 为 JSON：{hook_event_name, session_id, cwd, client_type, ...}。顶层键 snake_case。
 * - UserPromptSubmit 的 payload 没有 profile 字段；profile 只保存在
 *   ~/.kimi-code/sessions/<ws>/<session_id>/agents/main/wire.jsonl 的
 *   {"type":"profile.bind","agentId":"main","profileName":"co-orchestrator"} 记录里。
 * - stdout 退出码 0 输出
 *   {"hookSpecificOutput":{"additionalContext":"..."}}
 *   宿主会包成 <hook_result hook_event="UserPromptSubmit">…</hook_result> 注入本轮上下文。
 * - SessionStart 的 payload 也没有会话最终 profile 可依赖（它的 profile 是全局
 *   defaultProfileName），所以 SessionStart 只写日志，不注入。
 *
 * 日志：~/.kimi-code/hook-logs/inject-orchestrator-discipline.jsonl（每行一个 JSON，不记 prompt 内容）。
 * 环境变量 COHUB_DISCIPLINE_LOG 可覆盖日志路径（仅本地探针用）。
 * 任何异常静默放行，退出码始终 0：hook 不能成为对话的单点故障。
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const KIMI_HOME = path.join(os.homedir(), ".kimi-code");
const SESSIONS_ROOT = path.join(KIMI_HOME, "sessions");
const LOG_FILE =
  process.env.COHUB_DISCIPLINE_LOG ||
  path.join(KIMI_HOME, "hook-logs", "inject-orchestrator-discipline.jsonl");

const DISCIPLINE = [
  "【co-orchestrator 纪律 · 宿主 UserPromptSubmit hook 注入】",
  "本次回复第一行必须先声明任务档位（T1/T2/T3 以及 T0 都必须显式写出，如「分档：T1，委派 1 个 co-fixer」）。",
  "凡派发子代理（Agent / AgentSwarm）必须显式带 model 键，取值按两档映射表逐字传：",
  "- 重活档 guiyi/gpt-6.3-astra：co-fixer、co-cordis、co-designer、co-oracle、co-planner、co-council、co-team-member（需读大量代码并产出精确改动、需强推理）。",
  "- 轻活档+兜底 guiyi/gpt-6.1-sol：co-explorer、co-librarian、co-observer、co-rule-user、co-rule-project、co-rule-app、co-writer、co-editor、co-outliner、co-team-lead（检索/读文档/看图/规则扫描/文本创作）。",
  "co-orchestrator 不派发自己；resume / resume_agent_ids 续跑不得带 model。按本会话正文纪律执行，不需要先调用 Skill。权威表见 packages/kimi-cohub/docs/model-mapping.md §2。",
].join("\n");

function pick(obj, snake, camel) {
  if (obj == null) return undefined;
  if (obj[snake] !== undefined) return obj[snake];
  return obj[camel];
}

function appendLog(entry) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(
      LOG_FILE,
      JSON.stringify(Object.assign({ ts: new Date().toISOString(), hook: "inject-orchestrator-discipline" }, entry)) + "\n",
      "utf8"
    );
  } catch (_) {
    // 日志失败不影响宿主对话
  }
}

// 从 wire.jsonl 找 main agent 最后一次 profile.bind 的 profileName。
function profileFromWire(sessionId) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9._-]+$/.test(sessionId)) return null;
  let wsDirs;
  try {
    wsDirs = fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (_) {
    return null;
  }
  for (const ws of wsDirs) {
    const wire = path.join(SESSIONS_ROOT, ws, sessionId, "agents", "main", "wire.jsonl");
    let text;
    try {
      text = fs.readFileSync(wire, "utf8");
    } catch (_) {
      continue;
    }
    let profile = null;
    for (const line of text.split("\n")) {
      if (!line.includes('"profile.bind"')) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch (_) {
        continue;
      }
      if (rec && rec.type === "profile.bind" && rec.agentId === "main" && typeof rec.profileName === "string") {
        profile = rec.profileName;
      }
    }
    return profile;
  }
  return null;
}

function run(payload) {
  if (!payload || typeof payload !== "object") return;
  const event = pick(payload, "hook_event_name", "hookEventName");
  const sessionId = pick(payload, "session_id", "sessionId") || "";

  if (event === "SessionStart") {
    // 诊断日志：验证宿主确实调用了本 hook（空会话创建即可触发）。
    appendLog({
      event,
      session_id: sessionId,
      payload_profile: pick(payload, "profile", "profile") || null,
      source: pick(payload, "source", "source") || null,
      mode: "diagnostic_only",
    });
    return;
  }

  if (event !== "UserPromptSubmit") return;

  let profile = pick(payload, "profile", "profile");
  let source = "payload";
  if (typeof profile !== "string" || profile.length === 0) {
    profile = profileFromWire(sessionId);
    source = "wire";
  }
  const inject = profile === "co-orchestrator";
  appendLog({
    event,
    session_id: sessionId,
    profile: profile || null,
    source,
    injected: inject,
    reason: inject ? "orchestrator_profile" : "not_orchestrator",
  });
  if (!inject) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: DISCIPLINE } }));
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
    if (process.env.COHUB_HOOK_DEBUG === "1") process.stderr.write(`[inject-orchestrator-discipline] skip: ${err}\n`);
  }
});
