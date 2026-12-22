/**
 * 测试专用的「真实内核生命周期 → 办公室 observer」桥。
 *
 * T3 之后办公室插件不再直接吃 DelegateObserver，而是订阅内核公开服务 `cohubLifecycle`
 * （协议 cohub.lifecycle/1）。这里在测试里搭同一条链路：
 *
 *   createDelegateTool(ctx, …, { observer: lifecycle.observer })   ← 内核自己的观察者桥
 *     → delegate/start · delegate/bind · delegate/end
 *       → createOfficeObserver(store).attach(lifecycle)            ← 办公室插件做的事
 *
 * 这样 port 测试仍然跑真实派发路径，只是中间换成内核真实的事件服务（而不是办公室直接
 * 拿 DelegateObserver）。内核服务本身的行为由 packages/dsh-cohub/test/lifecycle.ts 覆盖。
 */
import { createLifecycleService } from "../../../dsh-cohub/src/lifecycle.ts";
import type { OfficeStore } from "../../src/office-store.ts";
import { createOfficeObserver } from "../../src/office-observer.ts";

export interface OfficeLifecycleHarness {
  /** 内核版本化服务（等价于宿主 ctx.cohubLifecycle）。 */
  lifecycle: ReturnType<typeof createLifecycleService>;
  /** 交给 createDelegateTool / createDelegateBatchTool 的观察者（内核 index.ts 同款）。 */
  observer: ReturnType<typeof createLifecycleService>["observer"];
  /** 退订 + 停轮询（幂等）。 */
  dispose(): void;
}

export function officeLifecycle(store: OfficeStore): OfficeLifecycleHarness {
  // readConfig 是必填项：测试不需要配置快照，给一个空配置源即可（服务自身降级为空快照）。
  const lifecycle = createLifecycleService({ readConfig: () => ({}) as any });
  const officeObserver = createOfficeObserver(store);
  officeObserver.attach(lifecycle);
  let disposed = false;
  return {
    lifecycle,
    observer: lifecycle.observer,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      officeObserver.dispose();
      lifecycle.dispose();
    },
  };
}
