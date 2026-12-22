/**
 * dsh-cohub-office —— CoHub 办公室独立插件（服务端入口）。
 *
 * 装配内容（全部办公室职责都在本包，内核 dsh-cohub 不反向依赖本包）：
 *   1. 运行状态 store（内存，随插件 dispose 清空）；
 *   2. 只读运行面路由（office-runtime）：社区图集 / Claude-Office 原生素材 / 角色 idle 动画 /
 *      客户端上报端点 / roots · snapshot · global-snapshot 状态桥（经 connection.fetch.register 注册）；
 *   3. 委派事件订阅：**首期仅支持 CoHub 委派事件**——通过内核公开的版本化服务
 *      `cohubLifecycle`（协议 cohub.lifecycle/1）的 delegate/start · delegate/bind · delegate/end
 *      驱动 store.start / bind / finish，绝不改变委派语义，内核/本包互不反向依赖。
 *
 * 与内核的关系：本包不 import dsh-cohub 的任何源码，仅按服务名在运行时订阅；未安装内核
 * 或内核版本不提供 cohubLifecycle 时，素材 / 日志 / 状态桥照常注册（快照为空），
 * 只是没有委派事件流入。
 */

import { OfficeStore } from "./office-store.ts";
import { createOfficeObserver } from "./office-observer.ts";
import { installOfficeRuntime } from "./office-runtime.ts";

/** Cordis 插件名（cordis.patch.yml 的 name 与之一致）。 */
export const name = "cohub-office";

/**
 * 根作用域无硬依赖：delegate 事件靠 `ctx.inject(["cohubLifecycle"], …)` 可选等待，
 * 素材/状态桥路由由 office-runtime 自己等 `connection` / `sessions`。
 * 未安装 dsh-cohub 内核时插件照常加载（headless 无 connection 时只留诊断日志）。
 */
export const inject: string[] = [];

/** 本包理解的 cohubLifecycle 协议版本（cohub.lifecycle/1）。 */
const SUPPORTED_LIFECYCLE_VERSION = 1;

/** 插件 ctx → 办公室 store：只读快照入口，不接管 store 生命周期。 */
const officeStores = new WeakMap<object, OfficeStore>();
export function officeStoreOf(ctx: any): OfficeStore | undefined {
  return officeStores.get(ctx);
}

/**
 * 读宿主真实工作区（只读探测，拿不到返回 null）。
 *
 * 只在真实服务上尝试公开形状：字符串服务本身、`defaultDirectory/path/cwd/current/root` 等只读字段，
 * 以及 `get()/getPath()/currentPath()` 等无参读法。不读会话/客户端自报的值，
 * 也不用 process.cwd() 冒充（用户在 GUI 里切换工作区后它不再等于当前工作区）。
 */
function readHostWorkspaceRoot(ctx: any): string | null {
  for (const serviceName of ["workingDirectory", "workspace", "launchEnvironment"]) {
    let service: any;
    try {
      service = ctx?.reflect?.get?.(serviceName, false);
    } catch {
      continue;
    }
    if (service === null || service === undefined) continue;
    if (typeof service === "string") {
      if (service.trim() !== "") return service.trim();
      continue;
    }
    if (typeof service !== "object") continue;
    for (const key of ["defaultDirectory", "path", "cwd", "current", "root", "workspacePath", "directory"]) {
      const value = (service as Record<string, unknown>)[key];
      if (typeof value === "string" && value.trim() !== "") return value.trim();
    }
    for (const method of ["get", "getPath", "currentPath"]) {
      const fn = (service as Record<string, unknown>)[method];
      if (typeof fn !== "function") continue;
      try {
        const value = (fn as () => unknown).call(service);
        if (typeof value === "string" && value.trim() !== "") return value.trim();
      } catch {
        /* 探测失败继续 */
      }
    }
  }
  return null;
}

/** 授权来源缺失时的可诊断原因（fail-closed，不影响任何委派）。 */
function describeMissingOfficeAuth(state: {
  hasSessions: boolean;
  hasReadSession: boolean;
  hasListSessions: boolean;
}): string {
  const missing: string[] = [];
  if (!state.hasSessions) missing.push("sessions 服务");
  if (!state.hasReadSession) missing.push("sessions.get");
  if (!state.hasListSessions) missing.push("sessions.list");
  return "缺少 " + missing.join("、");
}

export function apply(ctx: any, _config: any = {}): void {
  // ① 运行状态 store：真实 delegate 生命周期事件（经 cohubLifecycle）→ 内存 store。
  const officeStore = new OfficeStore();
  ctx.effect(() => () => officeStore.dispose(), "cohub-office: office store");
  officeStores.set(ctx, officeStore);

  // ② 只读运行面 + 素材 + 持久诊断日志。installOfficeRuntime 自己等 connection / sessions，
  //    路由全部只走 connection.fetch.register（匿名 401 / 非 owner 403 由宿主 admission 完成）。
  const officeRuntime = installOfficeRuntime(ctx, {
    store: officeStore,
    readHostWorkspaceRoot: () => readHostWorkspaceRoot(ctx),
    describeMissingAuth: describeMissingOfficeAuth,
  });
  try {
    ctx.logger?.info?.("[cohub office] 诊断日志：" + officeRuntime.logFilePath);
  } catch {
    /* logger 不可用不影响运行 */
  }
  ctx.effect(() => () => officeRuntime.dispose(), "cohub-office: office runtime");

  // ③ 委派事件订阅：内核 dsh-cohub 提供的版本化服务 cohubLifecycle（协议 cohub.lifecycle/1）。
  //    - 只搬运 start → store.start / bind → store.bind / end → store.finish；
  //    - 服务未提供时本 fiber 等待，不阻塞 store 与路由装配；服务热重载时 cordis 重跑回调，
  //      旧订阅由 effect disposer（幂等退订）释放，不会重复记账。
  const observer = createOfficeObserver(officeStore);
  ctx.effect(() => () => observer.dispose(), "cohub-office: office observer");

  if (typeof ctx?.inject !== "function") {
    try {
      ctx?.logger?.warn?.("[cohub office] 当前 ctx 没有 inject()，无法订阅 cohubLifecycle 委派事件（素材/状态桥照常）");
    } catch {
      /* logger 不可用 */
    }
    return;
  }

  ctx.inject(["cohubLifecycle"], (child: any) => {
    const lifecycle = child?.cohubLifecycle;
    if (!lifecycle || typeof lifecycle.on !== "function") {
      try {
        child?.logger?.warn?.("[cohub office] cohubLifecycle 服务不可用，跳过委派事件订阅");
      } catch {
        /* logger 不可用 */
      }
      return;
    }
    const version = lifecycle.version;
    // 协议版本必须显式匹配：缺 version（undefined）同样视为不兼容并拒绝订阅，
    // 绝不把「没说版本」当成「版本一致」而盲目接收未知形状的事件。
    if (version !== SUPPORTED_LIFECYCLE_VERSION) {
      try {
        child?.logger?.warn?.(
          "[cohub office] cohubLifecycle 版本不兼容（期望 " + SUPPORTED_LIFECYCLE_VERSION + "，实际 " + String(version) + "），跳过委派事件订阅",
        );
      } catch {
        /* logger 不可用 */
      }
      return;
    }
    child.effect(() => observer.attach(lifecycle), "cohub-office: delegate lifecycle subscription");
  });
}
