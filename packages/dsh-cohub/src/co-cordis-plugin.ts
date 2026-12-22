// dsh-port/src/co-cordis-plugin.ts —— Cordis 运行时工具插件（零冲突：只消费，不注册）
//
// 提供 7 个 co_* 工具。自批4「入口瘦身」起，inspect 的两个旧名只做**薄转发一版**：
//   · co_inspect_list / co_inspect_query → 宿主已提供原生 `cordis_inspect` 工具
//     （native-capabilities 的 `cordisInspect.tool` 可用，且工具条目带可调用 execute）时直接转发给它：
//     list = `cordis_inspect({})`（query 缺省），query = `cordis_inspect({ query: {platform,provider,method,input} })`；
//   · 旧宿主（原生工具缺失 / 不可调用）→ 回退 cohub legacy 实现（直接调 ctx.cordisInspect.list()/query(...)）。
//   新代码一律直接用原生 `cordis_inspect`；旧名只保留这一版兼容，避免同一能力出现两套入口。
// 其余 5 个 co_inspect_self / co_define / co_run / co_stop / co_remove 是 cohub 自有动态插件工具，保持不变。
//
// 两条路都**不调用 ctx.cordisInspect.register()**：DSH rc.4 起 Host 级 inspect provider 由宿主
// dsh-cordis-host-runner 在进程级单挂（`Host Cordis inspect provider "Service" is already registered`
// 即重复注册的报错，会让整棵 preset 树挂载失败）。本插件只消费 cordisInspect 服务，provider 全局单挂。
//
// 只挂在 cohub-cordis preset 里；co-orchestrator preset 不挂。
// co-cordis 子代理（delegate 委派）继承父 preset 的工具面，因此在 cohub-cordis
// 会话里的子代理也能看到并调用这些工具；在 co-orchestrator 会话里的子代理则不能。

import { defineTool, type ToolRunContext } from "@deepseek-ai/dsh-tools";
import { hasNativeCapability } from "./native-capabilities.ts";

export const name = "co-cordis-plugin";
export const inject = ["tools", "cordisInspect", "dynamicCordisRunner"];

/** 批4：inspect 旧名的后端 —— "native" = 薄转发原生 cordis_inspect；"legacy" = 旧宿主回退。 */
export type CordisInspectBackend = "native" | "legacy";

/** 原生 cordis_inspect 工具条目（只依赖 execute 这一形状；rc.4 defineTool 的返回即含 execute）。 */
type InspectToolEntry = { execute?: (args: any, exec: ToolRunContext) => unknown };

/** 取宿主已注册的原生 cordis_inspect 工具条目；缺失 / 不可查询 / 无 execute 一律返回 undefined。 */
function nativeInspectTool(ctx: any): InspectToolEntry | undefined {
  try {
    const get = ctx?.tools?.get;
    if (typeof get !== "function") return undefined;
    const entry = get.call(ctx.tools, "cordis_inspect");
    if (entry === null || typeof entry !== "object") return undefined;
    return typeof (entry as InspectToolEntry).execute === "function" ? (entry as InspectToolEntry) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 能力检测：用 native-capabilities 的 `cordisInspect.tool` 判断原生 cordis_inspect 是否可用。
 * 可用且条目带 execute → "native"（薄转发）；否则（旧宿主 / 工具缺失 / 探测失败）→ "legacy" 回退。
 */
export function resolveCordisInspectBackend(ctx: any): CordisInspectBackend {
  try {
    if (hasNativeCapability(ctx, "cordisInspect.tool") && nativeInspectTool(ctx) !== undefined) return "native";
  } catch {
    // 探测失败一律按旧宿主处理（fail-safe 回退 legacy，不让 inspect 整体不可用）
  }
  return "legacy";
}

function requireAgent(exec: ToolRunContext) {
  if (exec.agent === void 0) throw new Error("co-cordis 工具需要 Agent 支持的会话");
  return exec.agent;
}

/**
 * 注意：`cordisInspect` 与 `dynamicCordisRunner` 由宿主运行时提供，本地
 * `@deepseek-ai/dsh-*` 依赖中**没有**这两个服务的类型声明（无对应包）。
 * 因此这里只能显式标注 `ctx: any`——显式 any 比隐式 any 更诚实：它记录了
 * 「此处类型未知」这一事实，而不是靠 noImplicitAny 报错来假装检查过。
 * 若将来这两个服务有了 .d.ts，应改为 `Context` 强类型。
 */
export function apply(ctx: any) {
  // ── co_inspect_list（旧名·薄转发一版：原生 cordis_inspect 优先，旧宿主回退 legacy）─────
  ctx.tools.register(defineTool({
    name: "co_inspect_list",
    description: "【旧名·兼容一版，新代码请直接用原生 cordis_inspect】列出 Host 端所有已知的 Cordis Inspect Provider，包含它们的平台、目的、方法名与输入/输出 schema。原生 cordis_inspect 可用时本工具直接转发它（等价于 cordis_inspect 不传 query）；旧宿主回退 cohub legacy 实现。",
    parameters: {},
    output: { schema: { type: "json" }, render: (_a, v) => [{ type: "text", text: JSON.stringify(v, null, 2) }] },
    execute(_args, exec) {
      const native = resolveCordisInspectBackend(ctx) === "native" ? nativeInspectTool(ctx) : undefined;
      if (native?.execute !== undefined) {
        // 转发形态与原生 rc.4 cordis_inspect 一致：query 缺省 → { providers }
        return Promise.resolve(native.execute({ query: void 0 }, exec)).then((result: any) => {
          if (result !== null && typeof result === "object" && result.providers !== undefined) return result;
          // 原生返回形状不符 → 不重试原生，回退 legacy（兼容旧版工具面）
          return { providers: ctx.cordisInspect.list() };
        });
      }
      return Promise.resolve({ providers: ctx.cordisInspect.list() });
    },
  }));

  // ── co_inspect_query（旧名·薄转发一版：原生 cordis_inspect 优先，旧宿主回退 legacy）───
  ctx.tools.register(defineTool({
    name: "co_inspect_query",
    description: "【旧名·兼容一版，新代码请直接用原生 cordis_inspect】按 platform + provider + method 查一个 Inspect Provider 的具体结构化定义。原生 cordis_inspect 可用时本工具把参数包成它的 query 形态（query:{platform,provider,method,input}）转发；旧宿主回退 cohub legacy 实现。platform 和 provider 必须来自 providers 列表（原生 cordis_inspect 或本插件的旧名列表）。输入格式必须满足该 method 的 inputSchema。只读，不能调用业务 Service 方法或修改运行时。",
    parameters: {
      platform: { type: "string", required: true, enum: ["host", "client"], description: "Provider 所属运行时平台" },
      provider: { type: "string", required: true, description: "Provider ID（来自 providers 列表）" },
      method: { type: "string", required: true, description: "方法名（来自 providers 列表）" },
      input: { type: "json", description: "查询输入（可选）；必须满足该方法的 inputSchema" },
    },
    output: { schema: { type: "json" }, render: (_a, v) => [{ type: "text", text: JSON.stringify(v, null, 2) }] },
    async execute(args, exec) {
      const native = resolveCordisInspectBackend(ctx) === "native" ? nativeInspectTool(ctx) : undefined;
      if (native?.execute !== undefined) {
        // N7：input 未传时省略该键（不传 input: undefined），避免对 query.input 做严格校验的原生实现拒收。
        const query: Record<string, unknown> = { platform: args.platform, provider: args.provider, method: args.method };
        if (args.input !== undefined) query.input = args.input;
        const result: any = await native.execute({ query }, exec);
        if (result !== null && typeof result === "object" && "data" in result) return result;
        // 原生返回形状不符 → 不重试原生，直接回退 legacy（兼容旧版工具面）；legacy 是独立回退，不是第二次原生查询。
      }
      // legacy 回退：旧宿主无原生 cordis_inspect 工具，直接调 cohub 一直消费的 cordisInspect 服务。
      const agent = requireAgent(exec);
      const data = await ctx.cordisInspect.query(args.platform, args.provider, args.method, args.input, agent, exec.signal);
      return { platform: args.platform, provider: args.provider, method: args.method, data };
    },
  }));

  // ── co_inspect_self ─────────────────────────────────────────────────
  ctx.tools.register(defineTool({
    name: "co_inspect_self",
    description: "查当前会话通过 co_define / co_run 管理的动态 Cordis 插件清单。无参数时列出所有插件摘要；传入 pluginId 时返回该插件的简要状态与包列表；同时传入 pluginId + packageId 时返回该不可变包的具体源码与运行时诊断。",
    parameters: {
      pluginId: { type: "string", description: "插件 ID（省略时列出全部）；必须与 packageId 同时传入才能查具体包" },
      packageId: { type: "string", description: "包的不可变 ID；需要 pluginId 一起传入" },
    },
    output: { schema: { type: "json" }, render: (_a, v) => [{ type: "text", text: JSON.stringify(v, null, 2) }] },
    execute(args, exec) {
      const agent = requireAgent(exec);
      if (args.packageId !== void 0 && args.pluginId === void 0) throw new Error("co_inspect_self: packageId 需要 pluginId 一起传入");
      if (args.pluginId === void 0) {
        return Promise.resolve({
          mode: "plugins",
          plugins: ctx.dynamicCordisRunner.listPlugins(agent).map((ref: any) => ({
            pluginId: String(ref.pluginId),
            name: ref.name,
            purpose: ref.purpose,
            status: ref.status,
            currentPackageId: String(ref.currentPackageId),
            nextPackageId: ref.nextPackageId !== void 0 ? String(ref.nextPackageId) : void 0,
          })),
        });
      }
      const plugin = ctx.dynamicCordisRunner.inspectPlugin(agent, args.pluginId);
      if (args.packageId === void 0) {
        return Promise.resolve({
          mode: "plugin",
          pluginId: String(plugin.pluginId),
          name: plugin.name,
          purpose: plugin.purpose,
          status: plugin.status,
          packages: plugin.packages.map((pkg: any) => ({
            packageId: String(pkg.packageId),
            isCurrent: pkg.packageId === plugin.currentPackageId,
            isNext: pkg.packageId === plugin.nextPackageId,
          })),
        });
      }
      const pkg = ctx.dynamicCordisRunner.inspectPackage(agent, args.pluginId, args.packageId);
      return Promise.resolve({
        mode: "package",
        packageId: String(pkg.packageId),
        name: pkg.name,
        purpose: pkg.purpose,
        source: pkg.source,
        diagnostics: pkg.diagnostics,
      });
    },
  }));

  // ── co_define ────────────────────────────────────────────────────────
  ctx.tools.register(defineTool({
    name: "co_define",
    description: "定义一个不可变的 Cordis Package。新建 Plugin 用 kind:'new'（提供 3-6 个小写字母前缀）；给已有 Plugin 追加用 kind:'existing'。至少提供 code.host 和 code.client 其中之一。每个 value 是一个返回 Cordis Plugin 的纯 JavaScript 函数体；无 TypeScript/JSX。定义完成后再用 co_run 激活。",
    parameters: {
      plugin: {
        required: true,
        oneOf: [{
          type: "object", additionalProperties: false,
          properties: { kind: { type: "string", const: "new", required: true }, idPrefix: { type: "string", required: true, description: "3-6 个小写字母语义前缀" } },
        }, {
          type: "object", additionalProperties: false,
          properties: { kind: { type: "string", const: "existing", required: true }, pluginId: { type: "string", required: true, description: "已有 Plugin 的精确 ID" } },
        }],
      },
      name: { type: "string", required: true, description: "简短可读的包名" },
      purpose: { type: "string", required: true, description: "一句话用途说明" },
      code: {
        type: "object", additionalProperties: false, required: true,
        properties: {
          host: { type: "string", description: "返回 Host 端 Cordis Plugin 的 JS 函数体" },
          client: { type: "string", description: "返回 Client（浏览器）端 Cordis Plugin 的 JS 函数体" },
        },
      },
    },
    output: {
      schema: { type: "object", properties: { pluginId: { type: "string", required: true }, packageId: { type: "string", required: true }, name: { type: "string", required: true }, purpose: { type: "string", required: true }, hasHostHalf: { type: "boolean" }, hasClientHalf: { type: "boolean" } }, additionalProperties: false },
      render: (_a, v) => [{ type: "text", text: `已定义 ${v.pluginId}/${v.packageId} (${v.name})；尚未运行，用 co_run 激活。` }],
    },
    execute(args, _exec) {
      const plugin = args.plugin.kind === "new"
        ? { kind: "new", idPrefix: args.plugin.idPrefix }
        : { kind: "existing", pluginId: args.plugin.pluginId };
      const receipt = ctx.dynamicCordisRunner.define({
        sessionId: requireAgent(_exec).id,
        plugin,
        name: args.name,
        purpose: args.purpose,
        code: {
          ...args.code.host === void 0 ? {} : { host: args.code.host },
          ...args.code.client === void 0 ? {} : { client: args.code.client },
        },
      });
      return Promise.resolve({
        pluginId: String(receipt.pluginId),
        packageId: String(receipt.packageId),
        name: receipt.name,
        purpose: receipt.purpose,
        hasHostHalf: receipt.hasHostHalf,
        hasClientHalf: receipt.hasClientHalf,
      });
    },
  }));

  // ── co_run ───────────────────────────────────────────────────────────
  ctx.tools.register(defineTool({
    name: "co_run",
    description: "激活一个动态插件。首次激活或重启用 mode:'run'；切换到同一 Plugin 下的另一个已定义 Package 用 mode:'update'。Client 端激活可能需要用户审批（返回 awaiting-approval）；Host 端激活成功后返回 running。",
    parameters: {
      pluginId: { type: "string", required: true, description: "Plugin ID（来自 co_define 的返回）" },
      packageId: { type: "string", required: true, description: "Package ID（来自 co_define 的返回）" },
      mode: { type: "string", required: true, enum: ["run", "update"], description: "run=首次/重启/回滚；update=切换到同一 Plugin 不同版本" },
    },
    output: { schema: { type: "json" }, render: (_a, v) => [{ type: "text", text: JSON.stringify(v, null, 2) }] },
    async execute(args, exec) {
      const agent = requireAgent(exec);
      const receipt = await ctx.dynamicCordisRunner.run(agent, args.pluginId, args.packageId, args.mode, exec.signal);
      if (!receipt.ok) throw new Error(receipt.message);
      return {
        status: receipt.status,
        pluginId: args.pluginId,
        packageId: args.packageId,
        pluginRunId: String(receipt.pluginRunId),
        mode: receipt.mode,
        ...receipt.currentPackageId === void 0 ? {} : { currentPackageId: String(receipt.currentPackageId) },
        nextPackageId: String(receipt.nextPackageId),
        ...receipt.hostStatus === void 0 ? {} : { hostStatus: receipt.hostStatus },
      };
    },
  }));

  // ── co_stop ──────────────────────────────────────────────────────────
  ctx.tools.register(defineTool({
    name: "co_stop",
    description: "停止一个正在运行的动态 Plugin。保留其定义、版本指针与审批记录，可以后续用 co_run 重新激活或回滚。要彻底删除用 co_remove。",
    parameters: { pluginId: { type: "string", required: true, description: "要停止的 Plugin ID" } },
    output: {
      schema: { type: "object", properties: { stopped: { type: "boolean" } }, additionalProperties: false },
      render: (_a, v) => [{ type: "text", text: JSON.stringify(v) }],
    },
    async execute(args, exec) {
      await ctx.dynamicCordisRunner.stop(requireAgent(exec), args.pluginId);
      return { stopped: true };
    },
  }));

  // ── co_remove ────────────────────────────────────────────────────────
  ctx.tools.register(defineTool({
    name: "co_remove",
    description: "彻底删除一个动态 Plugin：先停止运行、取消审批请求，然后删除所有版本与授权。执行后其 pluginId、packageId 和 @ 引用全部失效。要保留版本以便重新激活用 co_stop。",
    parameters: { pluginId: { type: "string", required: true, description: "要彻底删除的 Plugin ID" } },
    output: {
      schema: { type: "object", properties: { removed: { type: "boolean" } }, additionalProperties: false },
      render: (_a, v) => [{ type: "text", text: JSON.stringify(v) }],
    },
    async execute(args, exec) {
      await ctx.dynamicCordisRunner.undefine(requireAgent(exec), args.pluginId);
      return { removed: true };
    },
  }));
}
