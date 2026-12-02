// test/office-log.ts —— 办公室持久诊断日志（JSONL）+ 客户端上报端点的契约
// 用法：node --no-warnings test/office-log.ts（test:all 自动收集）
//
// 诚实标注：本文件用的是**真实 fs 写入**（临时目录，注入 `filePath`，不动生产日志）与
// **真实 node:http 服务器 + 真实 socket + 真实 fetch**（127.0.0.1:0，单进程，finally 关闭）。
// 不与"真实 Cordis 生命周期"混为本文件；那部分见 test/office-runtime.ts。
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOfficeLogger,
  createOfficeClientLogHandler,
  applyOfficeClientLog,
  OFFICE_CLIENT_LOG_MAX_BYTES,
  OFFICE_CLIENT_LOG_ERROR_CODES,
  OFFICE_CLIENT_LOG_EVENTS,
  OFFICE_CLIENT_LOG_UNKNOWN_CODE,
  OFFICE_CLIENT_LOG_UNKNOWN_EVENT,
  OFFICE_LOG_PATHS,
  OFFICE_LOG_STAGES,
  officeLogFilePath,
  normalizeClientErrorCode,
  normalizeClientEvent,
  normalizeErrorCode,
  normalizeCorrelationId,
} from "../../src/office-log.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = "") {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL") + (cond || detail === "" ? "" : "  ← " + detail));
  if (cond) pass++; else fail++;
}

const dir = mkdtempSync(join(tmpdir(), "cohub-office-log-"));
const logFile = join(dir, "office.jsonl");
const lines = (file = logFile): Array<Record<string, unknown>> => {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
};
const base = { event: "office.server", subsystem: "server" as const, status: null, errorCode: null, correlationId: null };

try {
  // ── 1. 白名单字段与去重 / 变化留痕 ─────────────────────────────────────────
  console.log("[1] 字段白名单 + 状态去重");
  const logger = createOfficeLogger({ filePath: logFile });
  logger.record({ ...base, path: "roots", stage: "register" });
  logger.record({ ...base, path: "roots", stage: "register" }); // 重复 → 压掉
  logger.record({ ...base, path: "roots", stage: "register", status: 503 });
  const first = lines();
  check("首次写入 1 条（重复被压）", first.length === 2, "actual=" + first.length);
  check("status 变化另记一条", first[1]?.status === 503, JSON.stringify(first[1]));
  check("stats.written=2 且 suppressed=1", logger.stats().written === 2 && logger.stats().suppressed === 1, JSON.stringify(logger.stats()));
  const keys = Object.keys(first[0]!).sort().join(",");
  check("只有 8 个白名单字段", keys === "correlationId,errorCode,event,path,stage,status,subsystem,timeISO", keys);
  check("timeISO 是服务端 ISO 时间", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(String(first[0]!.timeISO)));
  check("correlationId 是合法 UUID", normalizeCorrelationId(first[0]!.correlationId) === first[0]!.correlationId);

  // ── 2. 生命周期 transition 模式：每一步都留痕 ───────────────────────────────
  console.log("[2] 生命周期 transition（只压连续重复）");
  const lifeFile = join(dir, "life.jsonl");
  const life = createOfficeLogger({ filePath: lifeFile });
  for (const stage of ["waiting", "ready", "removed", "rebind"] as const) {
    life.record({ ...base, path: "lifecycle", stage }, "transition");
  }
  life.record({ ...base, path: "lifecycle", stage: "rebind" }, "transition"); // 连续重复 → 压掉
  const lifeLines = lines(lifeFile);
  check("waiting/ready/removed/rebind 各一条",
    lifeLines.map((line) => line.stage).join(",") === "waiting,ready,removed,rebind",
    lifeLines.map((line) => line.stage).join(","));

  // ── 3. 敏感字段过滤：绝对路径 / 原始异常文字 / 非法枚举 ─────────────────────
  console.log("[3] 敏感字段过滤");
  const dirtyFile = join(dir, "dirty.jsonl");
  const dirty = createOfficeLogger({ filePath: dirtyFile });
  const secret = "C:\\Users\\14023\\secret-project\\token.txt";
  dirty.record({ ...base, path: "snapshot", stage: "http", status: 500, errorCode: "ENOENT: no such file or directory, open '" + secret + "'" });
  dirty.record({ ...base, path: secret as never, stage: "http", status: 500 });
  dirty.record({ ...base, path: "snapshot", stage: ("Bearer abcdef" as never), status: 500 });
  const dirtyRaw = existsSync(dirtyFile) ? readFileSync(dirtyFile, "utf8") : "";
  check("原始异常文字未落盘", !dirtyRaw.includes("no such file") && !dirtyRaw.includes("secret-project"));
  check("非法 errorCode 归一成 null", lines(dirtyFile)[0]?.errorCode === null, String(lines(dirtyFile)[0]?.errorCode));
  check("非法 path/stage 整条丢弃（只留 1 行）", lines(dirtyFile).length === 1, "actual=" + lines(dirtyFile).length);
  check("合法短码保留", normalizeErrorCode("office/asset-enoent") === "office/asset-enoent");
  check("带空格的原始文本被拒", normalizeErrorCode("ENOENT: open C:\\x") === null);

  // ── 4. 轮转（小阈值注入） ──────────────────────────────────────────────────
  console.log("[4] 轮转上限");
  const rotFile = join(dir, "rotate.jsonl");
  const rot = createOfficeLogger({ filePath: rotFile, maxBytes: 600 });
  for (let index = 0; index < 40; index += 1) {
    rot.record({ ...base, path: "roots", stage: "http", status: index }, "always");
  }
  const files = readdirSync(dir).filter((name) => name.startsWith("rotate.jsonl"));
  check("发生轮转（office.jsonl.1 存在）", files.includes("rotate.jsonl.1"), files.join(","));
  check("只保留 2 份", files.length === 2, files.join(","));
  check("stats.rotations >= 1", rot.stats().rotations >= 1, JSON.stringify(rot.stats()));

  // ── 5. 写失败不影响插件（console 兜底） ────────────────────────────────────
  console.log("[5] 写失败隔离");
  const warnings: string[] = [];
  const broken = createOfficeLogger({
    filePath: join(dir, "no-such-dir-as-file", "x", "office.jsonl"),
    console: { warn: (message: string) => { warnings.push(String(message)); } } as never,
  });
  // 用一个普通文件当父目录 → mkdir 必失败。
  const blocker = join(dir, "blocker");
  createOfficeLogger({ filePath: blocker }).record({ ...base, path: "roots", stage: "register" });
  const failing = createOfficeLogger({
    filePath: join(blocker, "office.jsonl"),
    console: { warn: (message: string) => { warnings.push(String(message)); } } as never,
  });
  failing.record({ ...base, path: "roots", stage: "register" });
  check("失败计数可查", failing.stats().failures === 1, JSON.stringify(failing.stats()));
  check("降级到 console 前缀", warnings.some((line) => line.startsWith("[cohub office]")), warnings.join("|"));
  check("坏 logger 不抛异常", broken.stats().written === 0);

  // ── 6. 客户端上报端点（进程内 Request） ────────────────────────────────────
  console.log("[6] client-log 校验（进程内）");
  const postFile = join(dir, "client.jsonl");
  const postLogger = createOfficeLogger({ filePath: postFile });
  const handler = createOfficeClientLogHandler({ logger: postLogger });
  const post = (body: unknown, headers: Record<string, string> = {}) => handler.handle(new Request("http://127.0.0.1/api/cohub/office/client-log", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));

  const okResponse = await post({ path: "assets/gpt.png", stage: "request", status: 200, errorCode: "office/asset-enoent" });
  check("合法上报 → 204", okResponse.status === 204, "status=" + okResponse.status);
  const okLines = lines(postFile);
  check("落盘 subsystem=client", okLines[0]?.subsystem === "client", JSON.stringify(okLines[0]));
  check("timeISO 服务端盖章", /^\d{4}-\d{2}-\d{2}T/.test(String(okLines[0]?.timeISO)));
  // 客户端夹带的 time/timeISO 等未知字段：**只丢字段、不丢整条**（旧实现 400 会让真实诊断归零）。
  const strayTime = await post({ path: "roots", stage: "http", timeISO: "1999-01-01T00:00:00.000Z" });
  check("客户端 time 字段被丢弃但整条仍 204", strayTime.status === 204, "status=" + strayTime.status);
  check("丢弃的 time 不会覆盖服务端 timeISO", lines(postFile).slice(-1)[0]?.timeISO !== "1999-01-01T00:00:00.000Z");
  const absPath = await post({ path: "C:\\Windows\\System32\\config\\SAM", stage: "http" });
  check("绝对路径 path → 400", absPath.status === 400, "status=" + absPath.status);
  check("非法 stage → 400", (await post({ path: "roots", stage: "Bearer xxx" })).status === 400);
  // 未知 event/errorCode 不再整条 400：收敛成固定外诊断码，仍 204（否则真实诊断又归零）。
  check("未知 event/errorCode → 204 且落稳定诊断码",
    (await post({ path: "snapshot", stage: "http", status: 503, event: "operatorSecretValue", errorCode: "sk-live-SECRETVALUE" })).status === 204);
  const unknownLine = lines(postFile).slice(-1)[0]!;
  check("未知 errorCode 归一 office/client-unknown", unknownLine.errorCode === OFFICE_CLIENT_LOG_UNKNOWN_CODE, String(unknownLine.errorCode));
  check("未知 event 归一 office.client.unknown-event", unknownLine.event === OFFICE_CLIENT_LOG_UNKNOWN_EVENT, String(unknownLine.event));
  check("未知敏感短串不原样落盘",
    !readFileSync(postFile, "utf8").includes("sk-live-SECRETVALUE") && !readFileSync(postFile, "utf8").includes("operatorSecretValue"));
  check("office/http-503 动态族保留",
    (await post({ path: "snapshot", stage: "http", status: 200, event: "snapshot-http", errorCode: "office/http-503" })).status === 204
    && lines(postFile).slice(-1)[0]!.errorCode === "office/http-503");
  check("非法 status → 400", (await post({ path: "roots", stage: "http", status: 9999 })).status === 400);
  check("GET → 405", (await handler.handle(new Request("http://127.0.0.1/api/cohub/office/client-log"))).status === 405);
  const tooLarge = await post(JSON.stringify({ path: "roots", stage: "http", pad: "x".repeat(OFFICE_CLIENT_LOG_MAX_BYTES) }));
  check("超 2KiB → 413", tooLarge.status === 413, "status=" + tooLarge.status);
  check("非法 JSON → 400", (await post("{oops")).status === 400);
  const withId = await post({ path: "snapshot", stage: "decode", correlationId: "3f1c8a8e-0000-4000-8000-00000000abcd" });
  check("合法 correlationId 采用", withId.status === 204 && lines(postFile).some((line) => line.correlationId === "3f1c8a8e-0000-4000-8000-00000000abcd"));
  const withHeader = await post({ path: "roots", stage: "request" }, { "x-cohub-office-id": "3f1c8a8e-1111-4000-8000-00000000beef" });
  check("X-Cohub-Office-Id 关联", withHeader.status === 204 && lines(postFile).some((line) => line.correlationId === "3f1c8a8e-1111-4000-8000-00000000beef"));
  check("上报体不会被回显/落盘原文",
    !readFileSync(postFile, "utf8").includes("x".repeat(64)));
  // 全局端点上报：path 是新增固定枚举，必须 204（客户端"global-snapshot"请求阶段的上报不能被 400）。
  const globalReport = await post({ path: "global-snapshot", stage: "request", event: "global-snapshot-request" });
  check("path=global-snapshot 上报 → 204", globalReport.status === 204, "status=" + globalReport.status);
  check("global-snapshot 上报落盘 path 原样",
    lines(postFile).slice(-1)[0]?.path === "global-snapshot", String(lines(postFile).slice(-1)[0]?.path));

  // ── 7. 真实 socket（node:http）上的同一端点 ────────────────────────────────
  console.log("[7] client-log 真实 HTTP");
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const hasBody = req.method === "POST" || req.method === "PUT" || req.method === "PATCH";
    const request = new Request("http://127.0.0.1" + req.url, {
      method: req.method,
      headers: req.headers as Record<string, string>,
      body: hasBody ? Buffer.concat(chunks) : undefined,
    });
    try {
      const response = await handler.handle(request);
      const payload = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, Object.fromEntries(response.headers as never));
      res.end(payload);
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  try {
    const url = "http://127.0.0.1:" + address.port + "/api/cohub/office/client-log";
    const good = await fetch(url, { method: "POST", body: JSON.stringify({ path: "roots", stage: "http", status: 200 }) });
    check("真实 socket POST → 204", good.status === 204, "status=" + good.status);
    const bad = await fetch(url, { method: "POST", body: JSON.stringify({ path: "roots", stage: "nope" }) });
    check("真实 socket 非法 stage → 400", bad.status === 400, "status=" + bad.status);
    const big = await fetch(url, { method: "POST", body: "x".repeat(OFFICE_CLIENT_LOG_MAX_BYTES + 10) });
    check("真实 socket 超大 → 413", big.status === 413, "status=" + big.status);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // ── 8. 枚举与默认路径 ─────────────────────────────────────────────────────
  console.log("[8] 枚举/默认路径");
  // 3 张社区图集 + 4 条 idle 动画固定路由（deepseek / gpt 各 webm + poster）
  // + roots / snapshot / global-snapshot / session-context / client-log / lifecycle = 13。
  check("path 枚举固定 13 项", OFFICE_LOG_PATHS.length === 13, OFFICE_LOG_PATHS.join(","));
  check("全局端点有固定 path 枚举（客户端上报不会 400）", (OFFICE_LOG_PATHS as readonly string[]).includes("global-snapshot"));
  check("会话绑定端点有固定 path 枚举", (OFFICE_LOG_PATHS as readonly string[]).includes("session-context"));
  check("deepseek 动画 path 是两个字面量", OFFICE_LOG_PATHS.includes("animations/deepseek-idle.webm")
    && OFFICE_LOG_PATHS.includes("animations/deepseek-idle-poster.png"));
  check("gpt 动画 path 是两个字面量", OFFICE_LOG_PATHS.includes("animations/gpt-idle.webm")
    && OFFICE_LOG_PATHS.includes("animations/gpt-idle-poster.png"));
  check("path 无绝对路径/通配", OFFICE_LOG_PATHS.every((value) => !value.includes(":") && !value.includes("*") && !value.includes("..")));
  check("stage 枚举包含生命周期与 http", ["waiting", "ready", "removed", "rebind", "register", "http", "decode"].every((value) => OFFICE_LOG_STAGES.includes(value as never)));
  const defaultPath = officeLogFilePath();
  check("默认路径在 <dshHome>/logs/dsh-cohub/office.jsonl",
    defaultPath.replace(/\\/g, "/").endsWith("/logs/dsh-cohub/office.jsonl"), defaultPath);

  // ── 9. 客户端事件/业务码是真值枚举（不是字符集护栏） ──────────────────────
  console.log("[9] client event/errorCode 真值枚举");
  check("事件枚举含全部在用事件", ["asset-request", "asset-error", "roots-error", "snapshot-error", "office-url-foreign-origin"].every((value) => (OFFICE_CLIENT_LOG_EVENTS as readonly string[]).includes(value)));
  check("业务码枚举覆盖 content-type/decode/roots/snapshot/asset/retry",
    ["office/asset-content-type", "office/asset-decode", "office/roots-failed", "office/roots-timeout", "office/snapshot-failed", "office/snapshot-decode", "office/asset-unavailable", "office/asset-backoff"].every((value) => (OFFICE_CLIENT_LOG_ERROR_CODES as readonly string[]).includes(value)));
  check("未知事件归一", normalizeClientEvent("whatever").event === OFFICE_CLIENT_LOG_UNKNOWN_EVENT && normalizeClientEvent("whatever").known === false);
  check("已知事件保真", normalizeClientEvent("roots-error").event === "roots-error");
  check("未知码归一（含字符集合法但不在表内的短串）",
    normalizeClientErrorCode("BearerSecretshort").errorCode === OFFICE_CLIENT_LOG_UNKNOWN_CODE);
  check("http 动态族有限收口", normalizeClientErrorCode("office/http-401").errorCode === "office/http-401"
    && normalizeClientErrorCode("office/http-evil").errorCode === OFFICE_CLIENT_LOG_UNKNOWN_CODE);
  check("空码仍视作 null（成功路径不记错）", normalizeClientErrorCode("").errorCode === null);

  // ── 10. 注册失败必须落 JSONL（原日志缺口） ────────────────────────────────
  console.log("[10] register-failed 落盘");
  const regFile = join(dir, "register-failed.jsonl");
  const regLogger = createOfficeLogger({ filePath: regFile });
  const throwingConnection = {
    fetch: {
      register() {
        const error = new Error("open failed at C:\\Users\\14023\\.dsh\\plugin.ts");
        (error as { code?: string }).code = "EACCES";
        throw error;
      },
    },
  };
  const failedBridge = applyOfficeClientLog({}, { logger: regLogger, connection: throwingConnection as never });
  const regLines = lines(regFile);
  check("注册失败 → registered=false 且原因含 errno", failedBridge.registered === false && failedBridge.unavailableReason.includes("EACCES"), failedBridge.unavailableReason);
  check("落盘 stage=register-failed / path=client-log / subsystem=server",
    regLines[0]?.stage === "register-failed" && regLines[0]?.path === "client-log" && regLines[0]?.subsystem === "server",
    JSON.stringify(regLines[0]));
  check("errorCode 只含稳定 errno，无原始异常/绝对路径",
    regLines[0]?.errorCode === "office/register-failed-EACCES" && !readFileSync(regFile, "utf8").includes("plugin.ts") && !readFileSync(regFile, "utf8").includes("open failed"),
    JSON.stringify(regLines[0]));
  check("status=null 且 correlationId 是服务端 UUID", regLines[0]?.status === null && normalizeCorrelationId(regLines[0]?.correlationId) === regLines[0]?.correlationId);
  const noConnFile = join(dir, "no-connection.jsonl");
  const noConnBridge = applyOfficeClientLog({}, { logger: createOfficeLogger({ filePath: noConnFile }), connection: null });
  check("无 connection 也留 register-failed 痕迹",
    noConnBridge.registered === false && lines(noConnFile)[0]?.errorCode === "office/no-connection",
    JSON.stringify(lines(noConnFile)[0]));
  failedBridge.dispose();
  noConnBridge.dispose();
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败忽略 */ }
}

console.log("");
console.log("=== " + (fail === 0 ? "PASS" : "FAIL") + "：通过 " + pass + "，失败 " + fail + " ===");
if (fail > 0) process.exit(1);
