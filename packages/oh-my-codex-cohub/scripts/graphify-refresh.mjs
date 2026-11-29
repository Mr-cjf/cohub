#!/usr/bin/env node
/**
 * Graphify 索引维护 CLI（**显式**建图 / 增量更新 / 看状态）。
 *
 * 为什么单独做成 CLI 而不是 MCP 工具：Codex 的 MCP 服务器不携带可信 agent 身份，
 * 无法「只给写权限角色」开建图工具。于是把写权限分层放到进程边界：
 *  - MCP（.mcp.json，所有会话可见）= 只读 cohub_graph_query / cohub_graph_status；
 *  - 本 CLI = 需要 shell 写权限的角色（co-fixer / 记录在案的维护者）手工执行。
 *
 * 用法：
 *   node scripts/graphify-refresh.mjs --status                    # 只看状态（不 spawn）
 *   node scripts/graphify-refresh.mjs --refresh                   # 有图增量、无图首建（复用 DSH 语义）
 *   node scripts/graphify-refresh.mjs --refresh --mode build      # 强制首次代码建图（--code-only --no-cluster）
 *   node scripts/graphify-refresh.mjs --refresh --workspace D:\repo
 *
 * 默认 workspace = 当前工作目录（人执行的 cwd 是可信来源；这里不是给模型传任意路径用的工具）。
 * 不跑全仓语义索引、不调 LLM、不开 watch。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createGraphifyManager } from "../mcp/graphify-core.mjs";

function configCandidates() {
  const paths = [];
  if (process.env.COHUB_CONFIG) paths.push(process.env.COHUB_CONFIG);
  paths.push(join(homedir(), ".codex", "oh-my-codex-cohub", "config.json"));
  paths.push(join(homedir(), ".config", "oh-my-codex-cohub", "config.json"));
  return paths;
}

function loadCli() {
  for (const path of configCandidates()) {
    if (!existsSync(path)) continue;
    try {
      const cfg = JSON.parse(readFileSync(path, "utf8"));
      const cli = cfg?.graphify?.cli;
      if (typeof cli === "string" && cli.trim().length > 0) return cli.trim();
    } catch {
      /* 尝试下一个 */
    }
  }
  return undefined;
}

function parseArgs(argv) {
  const out = { refresh: false, status: false, mode: "auto", workspace: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--refresh") out.refresh = true;
    else if (arg === "--status") out.status = true;
    else if (arg === "--mode") out.mode = argv[++i] ?? "auto";
    else if (arg === "--workspace") out.workspace = argv[++i];
    else if (arg === "--help" || arg === "-h") out.help = true;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("用法: node scripts/graphify-refresh.mjs (--status | --refresh [--mode auto|build|incremental]) [--workspace PATH]");
    return 0;
  }
  if (!args.refresh && !args.status) {
    console.error("需要 --status 或 --refresh（维护动作必须显式）。");
    return 2;
  }
  const workspace = args.workspace ? args.workspace : process.cwd();
  const cli = loadCli();
  const manager = createGraphifyManager({ ...(cli === undefined ? {} : { cli }) });
  try {
    if (args.status) {
      const status = await manager.status(workspace);
      console.log(JSON.stringify(status, null, 2));
    }
    if (args.refresh) {
      const refresh = await manager.refresh({ workspace, mode: args.mode });
      console.log(JSON.stringify(refresh, null, 2));
      if (!refresh.ok) return 1;
    }
    return 0;
  } finally {
    manager.dispose();
  }
}

main().then((code) => process.exit(code ?? 0), (error) => {
  console.error(String(error?.stack || error));
  process.exit(1);
});
