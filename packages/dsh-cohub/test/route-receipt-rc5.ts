// dsh-cohub/test/route-receipt-rc5.ts —— 真实 rc.5 离线宿主上的「路由回执」生命周期验收
//
// 为什么需要这个文件：rc.5 的 `finishDisposal` 在 `resolve(result)` **之前** `await dispose()`
// （dsh-subagent/src/manager.ts:1077-1114），所以 delegate 的 finally 里回读子会话时它已经释放。
// 桩测试（test/route-receipt.ts）能守接口，但守不住这条宿主生命周期；这里用安装态 rc.5 SDK
// 起一个**真宿主**（cordis + sessions + llm + tools + agent-loop + subagent + spawn 后端），
// 只把模型换成内存 scripted adapter（不发任何第三方请求），断言：
//   ① 快速完成的子任务在 `await run.result` 返回时子会话已不在 registry（bug 现场）；
//   ② 派发前安装的 RouteEpochObserver 仍能给出**该 child 自身**的 provider/model；
//   ③ 相同模型换 provider、并发多 child、retry 时归属各自独立，不错认。
//
// SDK 解析（不写死任何机器路径，也不依赖固定临时目录）：
//   ① 显式 env DSH_COHUB_RC5_SDK → 直接用它指向的 node_modules，版本必须正好是
//      DSH_COHUB_RC5_VERSION（默认 0.2.2-rc.5），否则 SKIP 并说明实际版本；
//   ② 未给 env → 从本文件所在包向上逐级探已安装的 node_modules，只有当其中
//      @deepseek-ai/dsh-subagent 的版本正好是 rc.5 才使用；
//   ③ 都找不到 → 打印 SKIP（含已探到的版本）并退出 0：CI 上没有 rc.5 时不算失败。
// 用法：$env:DSH_COHUB_RC5_SDK=<rc.5 node_modules>; node test/route-receipt-rc5.ts
// 离线：临时目录作 workspace，不读用户配置、不写仓内文件、不触网络。
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  RouteEpochObserver,
  buildRouteReceipt,
  captureRouteEpoch,
  formatRouteReceipt,
} from "../src/route-receipt.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log("  " + name + ": " + (cond ? "PASS" : "FAIL") + (cond || detail === undefined ? "" : " ← " + JSON.stringify(detail)));
  if (cond) pass++; else fail++;
}
function group(title: string) {
  console.log("===== " + title + " =====");
}

const REQUIRED_SDK_VERSION = (process.env.DSH_COHUB_RC5_VERSION ?? "").trim() || "0.2.2-rc.5";

/** 读某个 node_modules 里 @deepseek-ai/dsh-subagent 的版本；没有那一层 → undefined。 */
function sdkVersionAt(nodeModulesDir: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(nodeModulesDir, "@deepseek-ai", "dsh-subagent", "package.json"), "utf8"));
    return typeof pkg?.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

type SdkResolution =
  | { ok: true; dir: string; version: string; from: string }
  | { ok: false; reason: string };

/** 显式 env 优先；否则从本文件向上找「版本正好是 rc.5」的已安装副本；都没有 → SKIP。 */
function resolveSdk(): SdkResolution {
  const explicit = (process.env.DSH_COHUB_RC5_SDK ?? "").trim();
  if (explicit !== "") {
    const version = sdkVersionAt(explicit);
    if (version === undefined) {
      return { ok: false, reason: `DSH_COHUB_RC5_SDK 指向的目录里没有 @deepseek-ai/dsh-subagent：${explicit}` };
    }
    if (version !== REQUIRED_SDK_VERSION) {
      return { ok: false, reason: `DSH_COHUB_RC5_SDK 里 @deepseek-ai/dsh-subagent 是 ${version}，本用例要求 ${REQUIRED_SDK_VERSION}` };
    }
    return { ok: true, dir: explicit, version, from: "env DSH_COHUB_RC5_SDK" };
  }
  const probed: string[] = [];
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth++) {
    const candidate = join(dir, "node_modules");
    const version = sdkVersionAt(candidate);
    if (version !== undefined) {
      if (version === REQUIRED_SDK_VERSION) {
        return { ok: true, dir: candidate, version, from: "已安装版本（自动解析）" };
      }
      probed.push(`${candidate} → ${version}`);
    }
    dir = dirname(dir);
  }
  return {
    ok: false,
    reason: `未找到 @deepseek-ai/dsh-subagent ${REQUIRED_SDK_VERSION}；可用 DSH_COHUB_RC5_SDK 指向 rc.5 的 node_modules 后重跑。`
      + (probed.length === 0 ? "（向上未探到任何已安装副本）" : `已探到：${probed.join("；")}`),
  };
}

const resolution = resolveSdk();
const SDK: string | undefined = resolution.ok ? resolution.dir : undefined;

function loadSdk(name: string): Promise<any> {
  return import(pathToFileURL(join(SDK as string, "@deepseek-ai", name, "lib", "index.js")).href);
}

/** 内存脚本 adapter：只记录宿主实际请求的 provider/model，返回一段文本，不发任何网络请求。 */
function makeScriptedAdapter(LlmAdapter: any) {
  class ScriptedAdapter extends LlmAdapter {
    calls: Array<{ provider: string; model: string }> = [];
    reply: string;
    constructor(reply: string) { super(); this.reply = reply; }
    async *stream(options: any) {
      this.calls.push({ provider: options.provider, model: options.model });
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text: this.reply };
      yield { type: "block-end", index: 0, block: { type: "text", text: this.reply } };
      yield { type: "usage", usage: { inputTokens: 3, outputTokens: 2 } };
      yield { type: "finish", reason: { kind: "stop" } };
    }
  }
  return ScriptedAdapter;
}

interface Host {
  ctx: any;
  parent: any;
  workspace: string;
  adapters: Record<string, any>;
  dispose: () => Promise<void>;
}

/**
 * 起一个最小可用的 rc.5 宿主（顺序即依赖顺序；缺 tool executor 时 turn 会立刻 error 且不产
 * request/header，所以它是必需层）。
 */
async function bootHost(adapterNames: string[], withJobs = false): Promise<Host> {
  const { Context } = await loadSdk("cordis");
  const sessionMod = await loadSdk("dsh-session");
  const llmMod = await loadSdk("dsh-llm");
  const toolsMod = await loadSdk("dsh-tools");
  const promptMod = await loadSdk("dsh-system-prompt");
  const projMod = await loadSdk("dsh-session-projection");
  const agentMod = await loadSdk("dsh-agent");
  const loopMod = await loadSdk("dsh-agent-loop");
  const subMod = await loadSdk("dsh-subagent");
  const attachMod = await loadSdk("dsh-attachment");
  const fsMod = await loadSdk("dsh-fs-local");
  const wdMod = await loadSdk("dsh-working-directory");
  const spawnMod = await loadSdk("dsh-subagent-spawn-in-process");
  const execMod = await loadSdk("dsh-tool-executor-native");

  const ctx = new Context();
  await ctx.plugin(fsMod.LocalFileSystem);
  await ctx.plugin(attachMod.AttachmentStore);
  await ctx.plugin(projMod.SessionProjectionRegistry);
  await ctx.plugin(promptMod.SystemPrompt);
  await ctx.plugin(sessionMod.SessionStore);
  await ctx.plugin(llmMod.LlmRuntime);
  await ctx.plugin(toolsMod.ToolsService);
  await ctx.plugin(agentMod.AgentRegistry);
  await ctx.plugin(wdMod.WorkingDirectoryService);
  await ctx.plugin(loopMod.AgentLoop);
  await ctx.plugin(subMod.SubagentRuntime);
  await ctx.plugin({ name: execMod.name, inject: execMod.inject, apply: execMod.apply });
  await ctx.plugin({ name: spawnMod.name, inject: spawnMod.inject, Config: spawnMod.Config, apply: spawnMod.apply });

  // 后台 job 层（用例 6）：真 dsh-jobs-local 作 ctx.jobs，真 dsh-tool-jobs 注册 job_output
  // 并向全局层 attachController（unscoped 注册 → serves every owner，见 jobs-local servesOwner）。
  if (withJobs) {
    const jobsLocalMod = await loadSdk("dsh-jobs-local");
    const toolJobsMod = await loadSdk("dsh-tool-jobs");
    await ctx.plugin(jobsLocalMod.LocalJobRegistry);
    await ctx.plugin({ name: toolJobsMod.name, inject: toolJobsMod.inject, Config: toolJobsMod.Config, apply: toolJobsMod.apply });
  }

  const ScriptedAdapter = makeScriptedAdapter(llmMod.LlmAdapter);
  const adapters: Record<string, any> = {};
  for (const name of adapterNames) {
    const adapter = new ScriptedAdapter("子任务完成");
    ctx.llm.registerAdapter([name], adapter);
    adapters[name] = adapter;
  }

  const workspace = mkdtempSync(join(tmpdir(), "cohub-rc5-ws-"));
  const parentHandle = await ctx.agents.create({
    sessionId: sessionMod.SessionId("parent-" + Math.random().toString(36).slice(2)),
    meta: { cwd: workspace },
    agentOptions: { provider: adapterNames[0], model: "parent-model" },
  });

  return {
    ctx,
    parent: parentHandle.agent,
    workspace,
    adapters,
    dispose: async () => { await ctx.fiber.dispose(); },
  };
}

/** 派发一个 spawn 子任务；返回 activation（调用方自己决定何时 await result）。 */
async function startChild(host: Host, provider: string, model: string) {
  const controller = new AbortController();
  const receipt = await host.ctx.subagents.startActivation({
    provider: "spawn",
    label: "receipt-probe",
    prompt: [{ type: "text", text: "说一句完成" }],
    parent: host.parent,
    signal: controller.signal,
    delivery: "caller",
    agentOptions: { provider, model },
  });
  return { receipt, controller };
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => { setTimeout(resolve, ms); });
}

/** 等一条满足条件的事件（真宿主的事件总线，带超时）。 */
function waitForEvent(host: Host, predicate: (session: any, event: any) => boolean, timeoutMs = 20000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off?.(); reject(new Error("等待事件超时")); }, timeoutMs);
    const off = host.ctx.on("session/event", (session: any, event: any) => {
      if (!predicate(session, event)) return;
      clearTimeout(timer);
      off?.();
      resolve(event);
    });
  });
}

/** 让父 agent 真的跑完一轮（父会话因此拿到自己的 request/header + turn/end，可供 fork 继承）。 */
async function runParentTurn(host: Host) {
  const session = host.ctx.get("sessions").get(host.parent.id);
  const text = "父会话的一轮对话";
  const idle = waitForEvent(host, (s: any, e: any) => s?.id === host.parent.id && e?.type === "turn/end" && e?.data?.reason?.kind === "completed");
  host.parent.followup({ role: "user", content: [{ type: "text", text }], source: { kind: "user" }, id: "parent-user-" + Math.random().toString(36).slice(2) });
  await idle;
  return session;
}

async function main() {
  if (!resolution.ok) {
    group("rc.5 离线宿主验收");
    console.log("SKIP: " + resolution.reason);
    console.log("");
    console.log("汇总：SKIP（未运行，非失败）");
    return;
  }
  console.log(`rc.5 SDK：${resolution.dir}（@deepseek-ai/dsh-subagent ${resolution.version}，来源：${resolution.from}）`);

  // ── 用例 1：快速完成 + result 前自动释放 ───────────────────────────────────
  group("用例 1：rc.5 快速完成时子会话在 result 前已释放，回执仍能确认实际路由");
  {
    const host = await bootHost(["scripted"]);
    try {
      const observer = RouteEpochObserver.attach(host.ctx);
      check("观察器在真宿主上接入事件总线", observer !== undefined);
      const { receipt } = await startChild(host, "scripted", "child-model-a");
      observer?.bind(receipt.childId);
      const result = await receipt.result;
      check("子任务真的跑完了（stopReason=completed）", result.stopReason === "completed", result.stopReason);

      const live = host.ctx.get("sessions").get(receipt.childId);
      check("await run.result 返回时子会话已被宿主释放（本 bug 的现场）", live === undefined, String(live));

      // ① 没有观察器：复现修复前的失败路径 —— 结果是 unconfirmed，绝不会拿预选冒充实际。
      const blind = captureRouteEpoch(host.ctx, { ctx: host.ctx }, receipt.childId);
      check("无观察器时读不到实际路由（旧实现的失败点）", blind.actual === undefined, blind);
      check("无观察器时给出「已释放」原因", String(blind.detail ?? "").includes("已不在内存注册表"), blind.detail);

      // ② 有观察器：拿到的就是 child 自己提交过的 request/header。
      const capture = captureRouteEpoch(host.ctx, { ctx: host.ctx }, receipt.childId, observer);
      check("观察器快照给出 provider", capture.actual?.provider === "scripted", capture.actual);
      check("观察器快照给出 model", capture.actual?.model === "child-model-a", capture.actual);
      const built = buildRouteReceipt({
        selected: { provider: "scripted", model: "child-model-a" },
        capture,
        childId: receipt.childId,
      });
      check("回执判定为 confirmed", built?.phase === "confirmed", built?.phase);
      check("回执归属到本次 childId", built?.childId === receipt.childId);

      // ③ 有界 / 可释放。
      observer?.close();
      check("close() 之后快照表已清空", observer?.snapshotFor(receipt.childId) === undefined);
    } finally {
      await host.dispose();
    }
  }

  // ── 用例 2：相同模型换 provider ────────────────────────────────────────────
  group("用例 2：相同 model 换 provider 时，各自 child 的归属不串");
  {
    const host = await bootHost(["provider-a", "provider-b"]);
    try {
      const observerA = RouteEpochObserver.attach(host.ctx);
      const first = await startChild(host, "provider-a", "shared-model");
      observerA?.bind(first.receipt.childId);
      await first.receipt.result;
      const capA = captureRouteEpoch(host.ctx, { ctx: host.ctx }, first.receipt.childId, observerA);
      check("第一次激活：provider=provider-a", capA.actual?.provider === "provider-a", capA.actual);
      check("第一次激活：model=shared-model", capA.actual?.model === "shared-model", capA.actual);

      const observerB = RouteEpochObserver.attach(host.ctx);
      const second = await startChild(host, "provider-b", "shared-model");
      observerB?.bind(second.receipt.childId);
      await second.receipt.result;
      const capB = captureRouteEpoch(host.ctx, { ctx: host.ctx }, second.receipt.childId, observerB);
      check("第二次激活：provider=provider-b", capB.actual?.provider === "provider-b", capB.actual);
      check("第二次激活：model 仍是 shared-model", capB.actual?.model === "shared-model", capB.actual);
      check("A 观察器不认 B 的 child", observerA?.snapshotFor(second.receipt.childId) === undefined);
      check("B 观察器不认 A 的 child", observerB?.snapshotFor(first.receipt.childId) === undefined);
      check("两次 childId 不同", first.receipt.childId !== second.receipt.childId);
      observerA?.close();
      observerB?.close();
    } finally {
      await host.dispose();
    }
  }

  // ── 用例 3：子任务并发（绑定前的窗口 + 绑定后的裁剪）─────────────────────
  group("用例 3：并发子任务在绑定前就已提交 header 时，各自仍能确认");
  {
    const host = await bootHost(["scripted"]);
    try {
      // (a) 共享观察器：模拟「startActivation 还没返回就被派发多个 child」的窗口。
      const shared = RouteEpochObserver.attach(host.ctx);
      const [a, b] = await Promise.all([startChild(host, "scripted", "m-a"), startChild(host, "scripted", "m-b")]);
      const [ra, rb] = await Promise.all([a.receipt.result, b.receipt.result]);
      check("并发两 child 都完成", ra.stopReason === "completed" && rb.stopReason === "completed");
      shared?.bind(a.receipt.childId);
      const capA = captureRouteEpoch(host.ctx, { ctx: host.ctx }, a.receipt.childId, shared);
      check("共享观察器：绑定 child A 后仍能确认 A", capA.actual?.model === "m-a", capA.actual);
      check("共享观察器：绑定后裁掉 B 的快照", shared?.snapshotFor(b.receipt.childId) === undefined);

      // (b) 每 run 一个观察器（delegate 的真实接法）：各自 bind 各自的 child。
      const obsA = RouteEpochObserver.attach(host.ctx);
      const obsB = RouteEpochObserver.attach(host.ctx);
      const [c, d] = await Promise.all([startChild(host, "scripted", "m-c"), startChild(host, "scripted", "m-d")]);
      obsA?.bind(c.receipt.childId);
      obsB?.bind(d.receipt.childId);
      await Promise.all([c.receipt.result, d.receipt.result]);
      const capC = captureRouteEpoch(host.ctx, { ctx: host.ctx }, c.receipt.childId, obsA);
      const capD = captureRouteEpoch(host.ctx, { ctx: host.ctx }, d.receipt.childId, obsB);
      check("per-run 观察器：C 归 C", capC.actual?.model === "m-c", capC.actual);
      check("per-run 观察器：D 归 D", capD.actual?.model === "m-d", capD.actual);
      shared?.close();
      obsA?.close();
      obsB?.close();
    } finally {
      await host.dispose();
    }
  }

  // ── 用例 4：retry（同 provider/model 连续两次派发）───────────────────────
  group("用例 4：retry 时第二次派发仍能确认，且不复用上一次的快照");
  {
    const host = await bootHost(["scripted"]);
    try {
      const firstObs = RouteEpochObserver.attach(host.ctx);
      const first = await startChild(host, "scripted", "retry-model");
      firstObs?.bind(first.receipt.childId);
      const firstResult = await first.receipt.result;
      check("首次派发完成", firstResult.stopReason === "completed");
      const capFirst = captureRouteEpoch(host.ctx, { ctx: host.ctx }, first.receipt.childId, firstObs);
      firstObs?.close();

      const secondObs = RouteEpochObserver.attach(host.ctx);
      const second = await startChild(host, "scripted", "retry-model");
      secondObs?.bind(second.receipt.childId);
      const secondResult = await second.receipt.result;
      check("重试派发完成", secondResult.stopReason === "completed");
      const capSecond = captureRouteEpoch(host.ctx, { ctx: host.ctx }, second.receipt.childId, secondObs);
      check("重试后仍确认 provider", capSecond.actual?.provider === "scripted", capSecond.actual);
      check("重试后仍确认 model", capSecond.actual?.model === "retry-model", capSecond.actual);
      check("新观察器不持有上一次 child 的快照", secondObs?.snapshotFor(first.receipt.childId) === undefined);
      secondObs?.close();
    } finally {
      await host.dispose();
    }
  }

  // ── 用例 5：fork 父历史（child 继承前缀已含父 request/header，只认 child 自己提交的那条）──
  group("用例 5：fork 后继承认父路由时，回执只记 child 自己提交的 resume header，并与宿主真实请求交叉验证");
  {
    let forkMod: any;
    try {
      forkMod = await loadSdk("dsh-subagent-fork-in-process");
    } catch {
      forkMod = undefined;
    }
    if (forkMod === undefined) {
      console.log("  SKIP: 本地 rc.5 SDK 不含 dsh-subagent-fork-in-process，fork 用例跳过（不伪造证据）");
    } else {
      const host = await bootHost(["scripted"]);
      try {
        await host.ctx.plugin({ name: forkMod.name, inject: forkMod.inject, Config: forkMod.Config, apply: forkMod.apply });
        // 父会话先真跑一轮：父自己提交 request/header，并在 turn/end 处形成可被 fork 继承的前缀。
        const parentSession = await runParentTurn(host);
        const parentHeader = typeof parentSession.requestHeader === "function" ? parentSession.requestHeader() : undefined;
        check("父会话已有自己的 request/header（可被继承的前缀）", parentHeader !== undefined, parentHeader);
        check("父 header 记录的是父 agent 的模型", parentHeader?.config?.model === "parent-model", parentHeader?.config);

        const observer = RouteEpochObserver.attach(host.ctx);
        if (process.env.RC5_DEBUG !== undefined) {
          host.ctx.on("session/event", (s: any, e: any) => {
            if (e?.type !== "request/header") return;
            console.log("  [debug] session=" + s?.id + " seq=" + e.seq + " inherited=" + s?.inheritedEventCount
              + " header=" + JSON.stringify(e?.data?.header?.config) + " reason=" + e?.data?.reason);
          });
        }
        const controller = new AbortController();
        const receipt = await host.ctx.subagents.startActivation({
          provider: "fork",
          label: "fork-probe",
          prompt: [{ type: "text", text: "继承父历史后说一句完成" }],
          parent: host.parent,
          signal: controller.signal,
          delivery: "caller",
          agentOptions: { provider: "scripted", model: "fork-model" },
        });
        // fork child 的会话此刻仍 live（宿主还没结算）：确认它确实继承了父前缀。
        const childSession = host.ctx.get("sessions").get(receipt.childId);
        const inherited = childSession?.inheritedEventCount;
        check("fork child 继承了父前缀（inheritedEventCount > 0）", typeof inherited === "number" && inherited > 0, inherited);
        observer?.bind(receipt.childId);
        check("绑定后裁掉父会话快照（只留本次 owned child）", observer?.snapshotFor(host.parent.id) === undefined);
        const result = await receipt.result;
        check("fork 子任务完成", result.stopReason === "completed", result.stopReason);
        const cap = captureRouteEpoch(host.ctx, { ctx: host.ctx }, receipt.childId, observer);
        // 交叉验证：回执里的「实际路由」必须等于宿主真正向 adapter 发出的路由。
        const childCall = host.adapters.scripted.calls[host.adapters.scripted.calls.length - 1];
        check("回执实际路由 = 宿主真实请求的路由（交叉验证）",
          childCall?.provider === cap.actual?.provider && childCall?.model === cap.actual?.model,
          { childCall, cap });
        // fork 子会话沿用父路由（宿主语义：agentOptions merged over the parent route），
        // 回执必须如实写它、而不是把预选的 fork-model 冒充成实际值。
        const built = buildRouteReceipt({
          selected: { provider: "scripted", model: "fork-model" },
          capture: cap,
          childId: receipt.childId,
        });
        check("fork child 沿用父路由也被判定为 confirmed（有证据就说确认）", built?.phase === "confirmed", built?.phase);
        check("mismatch 如实标出 model 与预选不同", (built?.mismatch ?? []).includes("model"), built?.mismatch);
        observer?.close();
      } finally {
        await host.dispose();
      }
    }
  }

  // ── 用例 6：后台 job 层贯通（真 dsh-jobs-local + 真 dsh-tool-jobs）──
  group("用例 6：后台 delegate 的 job_output 读到 cohub 写进 job 的真实路由回执（同 model 换 provider）");
  {
    let jobsOk = true;
    try {
      await loadSdk("dsh-jobs-local");
      await loadSdk("dsh-tool-jobs");
    } catch {
      jobsOk = false;
    }
    if (!jobsOk) {
      console.log("  SKIP: 本地 rc.5 SDK 不含 dsh-jobs-local / dsh-tool-jobs，后台 job 用例跳过（不伪造证据）");
    } else {
      const host = await bootHost(["provider-a", "provider-b"], true);
      try {
        const jobs = host.ctx.get("jobs") as any;
        check("真宿主 ctx.jobs 由 LocalJobRegistry 提供", typeof jobs?.start === "function");
        const toolDef = host.ctx.get("tools").get("job_output") as any;
        check("dsh-tool-jobs 注册了真实 job_output 工具", toolDef !== undefined && typeof toolDef.execute === "function");

        // 与 cohub 后台 delegate 同形状：selected 是预选，producer 内真实起 child 换 provider。
        const selected = { provider: "provider-a", model: "shared-model" };
        let storedResult: string | undefined;
        const jobId = jobs.start({
          kind: "delegate",
          label: "rc5: 同 model 换 provider",
          owner: host.parent.id,
          outputLimitBytes: 65536,
          run: () => {
            const done = (async () => {
              const observer = RouteEpochObserver.attach(host.ctx);
              const { receipt } = await startChild(host, "provider-b", "shared-model");
              observer?.bind(receipt.childId);
              const result = await receipt.result;
              const cap = captureRouteEpoch(host.ctx, { ctx: host.ctx }, receipt.childId, observer);
              const built = buildRouteReceipt({ selected, capture: cap, childId: receipt.childId });
              observer?.close();
              storedResult = "子任务完成" + formatRouteReceipt(built);
              return { status: "completed", result: storedResult };
            })();
            return { cancel: () => {}, done };
          },
        });
        check("后台提交返回真实 jobId", typeof jobId === "string" && jobId.startsWith("delegate-"), jobId);
        await jobs.wait(jobId, 20000, host.parent.id);
        const job = jobs.get(jobId, host.parent.id);
        check("job 结算为 completed", job?.status === "completed", job?.status);

        const exec = { agent: host.parent, signal: new AbortController().signal };
        const value = await toolDef.execute({ job_id: jobId, wait: false }, exec);
        // 工具 render 返回的是内容块数组（宿主再落成模型可见文本），这里如实展开成文本再断言。
        const renderText = (part: any): string => {
          if (typeof part === "string") return part;
          if (Array.isArray(part)) return part.map(renderText).join("\n");
          if (typeof part?.text === "string") return part.text;
          return JSON.stringify(part);
        };
        const rendered = renderText(toolDef.output.render({ job_id: jobId, wait: false }, value));
        check("job_output 解析出的就是 producer 存入的那份 cohub 结果（真实读取贯通）",
          value.text.includes(storedResult ?? "<none>"), value.text.slice(0, 120));
        check("job_output 输出含路由回执行", rendered.includes("[路由回执"), rendered);
        check("回执为 confirmed（有子会话 request/header 证据）", rendered.includes("confirmed"), rendered);
        check("回执实际路由 = provider-b/shared-model（同 model 换 provider 被如实记录）",
          rendered.includes("provider-b/shared-model"), rendered);
        check("回执写明实际≠预选：provider", rendered.includes("实际≠预选：provider"), rendered);
        check("job_output 输出带真实终态 status 行", rendered.includes("[status: completed"), rendered);
        const childCall = host.adapters["provider-b"].calls[host.adapters["provider-b"].calls.length - 1];
        check("交叉验证：宿主真实请求落到 provider-b/shared-model",
          childCall?.provider === "provider-b" && childCall?.model === "shared-model", childCall);
      } finally {
        await host.dispose();
      }
    }
  }

  console.log("");
  console.log(fail === 0 ? "✅ 全部 PASS（共 " + pass + " 个断言）" : "❌ FAIL " + fail + " / " + (pass + fail));
  if (fail !== 0) process.exitCode = 1;
}

await main();
