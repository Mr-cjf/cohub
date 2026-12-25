import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { COHUB_ROLES, parseAgentConfig, resolveAgents } from "./resolve-agents.mjs";
import { assertSelfContained, generatedHash, sourceHash } from "./build-graphify-core.mjs";

export const COHUB_WORKFLOWS = Object.freeze([
  "co-git-commit", "co-git-commit-release", "co-branch-summary",
]);
export const COHUB_SKILLS = Object.freeze(["cohub", ...COHUB_ROLES, ...COHUB_WORKFLOWS]);

export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const repoRoot = resolve(packageRoot, "../..");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));

/**
 * 验收模式：仓库内验收 vs 安装包验收。
 *
 * 安装后的插件副本只有本包自己的文件——没有 monorepo 兄弟包、没有仓库级
 * `.agents/plugins/marketplace.json`。所以：
 *  - **安装包验收**（任何副本都必须过）：清单一致、技能结构/链接、config、MCP 注册、
 *    Graphify 核心自包含 + 只读断言。不得触碰包外路径。
 *  - **仓库验收**（源码在时才做）：marketplace 入口校验 + `graphify-core.mjs` 与
 *    `packages/dsh-cohub/src/graphify.ts` 的 drift 检测。源码不在就明确跳过并打印原因，
 *    而不是 ENOENT 崩掉安装者的 `npm run build`。
 */
export function acceptanceMode() {
  const marketplace = resolve(repoRoot, ".agents/plugins/marketplace.json");
  const dshSource = resolve(repoRoot, "packages/dsh-cohub/src/graphify.ts");
  const hasMarketplace = existsSync(marketplace);
  const hasDshSource = existsSync(dshSource);
  return {
    marketplace,
    dshSource,
    hasMarketplace,
    hasDshSource,
    repo: hasMarketplace && hasDshSource,
  };
}

function localPath(root, path) {
  assert.ok(path.startsWith("./"), `Expected a relative plugin path: ${path}`);
  const target = resolve(root, path);
  const rel = relative(root, target);
  assert.ok(!rel.startsWith("..") && !isAbsolute(rel), `Path escapes root: ${path}`);
  statSync(target);
  return target;
}

function validateSkillLinks(skillPath, source) {
  const links = source.matchAll(/\[[^\]]*\]\(([^)]+)\)/g);
  for (const [, rawTarget] of links) {
    const target = rawTarget.trim().match(/^<([^>]+)>|^(\S+)/);
    if (!target) continue;
    const link = target[1] ?? target[2];
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(link)) continue;
    const path = link.split(/[?#]/, 1)[0];
    if (!path) continue;
    const resolved = resolve(dirname(skillPath), path);
    const rel = relative(packageRoot, resolved);
    assert.ok(!rel.startsWith("..") && !isAbsolute(rel), `Skill link escapes package: ${link}`);
    statSync(resolved);
  }
}

function validateSkillFrontmatter(name, source) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(match, `Invalid skill frontmatter: ${name}`);
  assert.match(match[1], new RegExp(`^name: ${name}\\r?$`, "m"));
  assert.match(match[1], /^description:\s*.+$/m);
}

export function validate() {
  const pkg = json(resolve(packageRoot, "package.json"));
  const manifest = json(resolve(packageRoot, ".codex-plugin/plugin.json"));
  assert.equal(manifest.name, pkg.name);
  assert.equal(manifest.version, pkg.version);
  const mode = acceptanceMode();

  // ---------- 安装包验收（自包含：只用本包内的文件）----------
  for (const key of ["logo", "composerIcon"]) localPath(packageRoot, manifest.interface[key]);
  const skillsRoot = localPath(packageRoot, manifest.skills);
  localPath(packageRoot, "./skills/cohub/references/efficiency.md");
  localPath(packageRoot, "./scripts/check-evidence.mjs");
  localPath(packageRoot, "./scripts/summarize-log.mjs");
  localPath(packageRoot, "./scripts/orchestrator-policy.mjs");
  const roles = [...COHUB_ROLES];
  const expected = COHUB_SKILLS;
  assert.equal(COHUB_SKILLS.length, 1 + COHUB_ROLES.length + COHUB_WORKFLOWS.length,
    "skill set = 1 entry + 12 roles + 3 workflows");
  assert.ok(COHUB_WORKFLOWS.every((name) => !roles.includes(name) && name !== "cohub"),
    "workflow skills must not be agent roles");
  assert.deepEqual(readdirSync(skillsRoot).sort(), [...expected].sort());
  for (const name of expected) {
    const skillPath = resolve(skillsRoot, name, "SKILL.md");
    const source = readFileSync(skillPath, "utf8");
    validateSkillFrontmatter(name, source);
    validateSkillLinks(skillPath, source);
  }
  statSync(resolve(skillsRoot, "cohub/references/context-guard.md"));
  statSync(resolve(skillsRoot, "cohub/references/batch-execution.md"));
  const mcp = json(localPath(packageRoot, manifest.mcpServers));
  const server = mcp.mcpServers["cohub-council"];
  assert.equal(server.command, "node");
  assert.equal(server.cwd, ".");
  localPath(packageRoot, server.args[0]);
  const example = json(resolve(packageRoot, "config/cohub.example.json"));
  const schema = json(resolve(packageRoot, "config/cohub.schema.json"));
  const subagentExample = json(resolve(packageRoot, "config/subagents.example.json"));
  parseAgentConfig(JSON.stringify(example), "cohub.example.json");
  parseAgentConfig(JSON.stringify(subagentExample), "subagents.example.json");
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.deepEqual(Object.keys(schema.properties.subagents.properties.roles.properties).sort(), roles.sort());
  assert.equal(schema.properties.subagents.additionalProperties, false);
  for (const role of roles) {
    assert.equal(schema.properties.subagents.properties.roles.properties[role].$ref, "#/$defs/subagentSettings");
  }
  // 示例解析显式提供单一层，确保 validate 不读取宿主的 user/legacy/project 配置。
  const exampleLayers = [{ source: "example", config: example }];
  assert.deepEqual(resolveAgents(["co-explorer", "co-oracle"], { layers: exampleLayers }).map(({ role }) => role), ["co-explorer", "co-oracle"]);
  assert.ok(example.council.presets[example.council.default_preset]);
  for (const provider of Object.values(example.council.providers)) {
    assert.ok(server.env_vars.includes(provider.api_key_env), `MCP must forward ${provider.api_key_env}`);
  }
  assert.ok(server.env_vars.includes("COHUB_CONFIG"));
  assert.ok(server.env_vars.includes("COHUB_API_KEY"));
  // ---- Graphify MCP（只读查询通道；核心由 bun 从 DSH 源打包，自包含 + drift 检测）----
  const graph = mcp.mcpServers["cohub-graphify"];
  assert.ok(graph, ".mcp.json 必须注册 cohub-graphify");
  assert.equal(graph.command, "node");
  assert.equal(graph.cwd, ".");
  localPath(packageRoot, graph.args[0]);
  for (const key of ["COHUB_CONFIG", "COHUB_GRAPHIFY_WORKSPACE"]) {
    assert.ok(graph.env_vars.includes(key), "Graphify MCP 必须白名单 " + key);
  }
  localPath(packageRoot, "./scripts/graphify-refresh.mjs");
  // 安装器后置步骤：标准用户级 MCP 注册 helper 必须随包分发（安装者不需要手工抄命令）。
  localPath(packageRoot, "./scripts/install-graphify-mcp.mjs");
  const installLocal = readFileSync(resolve(packageRoot, "scripts/install-local.mjs"), "utf8");
  assert.match(installLocal, /installGraphifyMcp\(\)/, "install:local 必须在插件安装后自动补 Graphify MCP 注册");
  statSync(resolve(skillsRoot, "cohub/references/graphify.md"));
  const core = readFileSync(resolve(packageRoot, "mcp/graphify-core.mjs"), "utf8");
  assertSelfContained(core);
  // 安装者**不需要 bun**：生成物已入库，只要求 banner 里的源哈希存在（可追溯）。
  assert.match(generatedHash() ?? "", /^[0-9a-f]{64}$/, "mcp/graphify-core.mjs 缺 source-sha256 banner");
  // 权限分层是进程边界：MCP 不得暴露建图工具（否则等于给只读角色开写路径）。
  const graphServer = readFileSync(resolve(packageRoot, "mcp/graphify_server.mjs"), "utf8");
  assert.ok(!/cohub_graph_refresh/.test(graphServer), "Graphify MCP 只能是只读 query/status");
  // ---- Agents MCP（子代理准备/审计通道 + JS 宿主派发 helper）----
  const agents = mcp.mcpServers["cohub-agents"];
  assert.ok(agents, ".mcp.json 必须注册 cohub-agents");
  assert.equal(agents.command, "node");
  assert.equal(agents.cwd, ".");
  assert.deepEqual(agents.args, ["./mcp/agents_server.mjs"]);
  localPath(packageRoot, agents.args[0]);
  for (const key of ["COHUB_CONFIG", "CODEX_HOME"]) {
    assert.ok(agents.env_vars.includes(key), "Agents MCP 必须白名单 " + key);
  }
  for (const script of ["agent-capabilities.mjs", "agent-audit.mjs", "dispatch-agent.mjs"]) {
    localPath(packageRoot, "./scripts/" + script);
  }
  for (const role of ["co-explorer", "co-fixer", "co-oracle", "co-designer", "co-planner", "co-council"]) {
    const source = readFileSync(resolve(skillsRoot, role, "SKILL.md"), "utf8");
    assert.match(source, /references\/graphify\.md/, role + " 必须引用 Graphify 公共短规则");
  }
  const entrySkill = readFileSync(resolve(skillsRoot, "cohub/SKILL.md"), "utf8");
  assert.match(entrySkill, /references\/graphify\.md/, "入口技能必须能发现 Graphify 规则");

  // ---------- 仓库验收（源码在才做：marketplace 入口 + drift 门禁）----------
  if (mode.hasMarketplace) {
    const marketplace = json(mode.marketplace);
    assert.equal(marketplace.name, "cohub");
    const entry = marketplace.plugins.find((item) => item.name === pkg.name);
    assert.ok(entry, "marketplace 必须登记 " + pkg.name);
    assert.equal(entry.source.source, "local");
    assert.equal(localPath(repoRoot, entry.source.path), packageRoot);
    assert.equal(entry.policy.installation, "AVAILABLE");
  } else {
    console.log("[skip] 仓库 marketplace 验收：未找到 " + mode.marketplace + "（安装包副本）");
  }
  if (mode.hasDshSource) {
    assert.equal(generatedHash(), sourceHash(),
      "mcp/graphify-core.mjs 与 packages/dsh-cohub/src/graphify.ts 不同步：请运行 npm run build:graphify");
  } else {
    console.log("[skip] Graphify drift 检测：未找到源文件 " + mode.dshSource
      + "（安装包副本无需 bun，生成物已入库并通过自包含校验）");
  }

  const scope = mode.repo ? "repo acceptance" : "standalone package acceptance";
  console.log(`Validated ${pkg.name}@${pkg.version} (${scope}): ${COHUB_SKILLS.length} skills (1 entry + ${COHUB_ROLES.length} roles + ${COHUB_WORKFLOWS.length} workflows) and Agents MCP + Council MCP + Graphify MCP`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) validate();
