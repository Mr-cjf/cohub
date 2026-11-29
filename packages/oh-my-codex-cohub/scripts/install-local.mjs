import { spawnSync } from "node:child_process";
import { validate, repoRoot } from "./validate.mjs";
import { installGraphifyMcp } from "./install-graphify-mcp.mjs";

validate();
const commands = [
  ["plugin", "marketplace", "add", repoRoot],
  ["plugin", "add", "oh-my-codex-cohub@cohub"],
];
for (const args of commands) {
  const windows = process.platform === "win32";
  const command = windows ? "powershell.exe" : "codex";
  const commandArgs = windows
    ? ["-NoProfile", "-NonInteractive", "-Command", `& codex ${args.map((arg) => `'${arg.replaceAll("'", "''")}'`).join(" ")}; exit $LASTEXITCODE`]
    : args;
  const result = spawnSync(command, commandArgs, {
    cwd: repoRoot,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log("Installed from the CoHub repository. Start a new Codex session to load changes.");

// Graphify 的可用通道是**标准用户级 MCP 注册**（Codex 0.172.0 实测：插件内置 `.mcp.json` 未被 exec 会话加载，
// 且它以 `cwd:"."` 把进程钉在安装缓存里，服务器会 fail closed）。插件装好后立刻按真实缓存路径补这一步：
// 不设 cwd、不设静态 workspace，让每个会话继承自己的项目根。失败就明确报错，不谎称已安装。
try {
  installGraphifyMcp();
} catch (error) {
  console.error("");
  console.error("[graphify] 插件已安装，但 Graphify 标准 MCP 注册失败——图查询在本机不可用：");
  console.error("  " + String(error?.message || error).replaceAll("\n", "\n  "));
  console.error("  修复后可单独重跑：node packages/oh-my-codex-cohub/scripts/install-graphify-mcp.mjs");
  process.exit(1);
}
