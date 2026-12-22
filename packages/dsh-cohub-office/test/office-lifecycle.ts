// cohubLifecycle 协议版本门禁 × 插件装配 / observer 重复 start 去重的回归测试。
//
// 覆盖：
//   ① version=1 → 订阅 delegate/start|bind|end，dispose 时退订；
//   ② version=2 / 缺 version / version 非数字 → 不订阅且只 warn；
//   ③ 同 dispatchId 的重复 start（bind 前后各一次）不新建第二条 run，旧 run 不会停在 starting；
//   ④ 重复 start 不重置已 bind 的 running 状态；end 后同 key 的迟到 start 不把终态重置为 starting；
//   ⑤ 不同 dispatchId 仍各自独立记录（去重不误伤正常并发）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TMP_HOME = mkdtempSync(join(tmpdir(), "cohub-office-lifecycle-"));
process.env.COHUB_OFFICE_LOG = join(TMP_HOME, "office.jsonl");

const { apply, officeStoreOf } = await import("../src/index.ts");

let failures = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log("ok   " + name);
  } catch (error) {
    failures += 1;
    console.error("FAIL " + name + "\n" + ((error as any)?.stack ?? error));
  }
}

interface FakeLifecycleOptions {
  version?: unknown;
  /** false 时对象上完全不声明 version 字段（验证「缺 version」）。 */
  withVersion?: boolean;
}

function makeLifecycle(options: FakeLifecycleOptions = {}) {
  const listeners = new Map<string, Set<(event: any) => void>>();
  const onCalls: string[] = [];
  const offCalls: string[] = [];
  const lifecycle: any = {
    on(type: string, listener: (event: any) => void) {
      onCalls.push(type);
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
      return () => {
        set!.delete(listener);
        offCalls.push(type);
      };
    },
    emit(type: string, event: any) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
    },
  };
  if (options.withVersion !== false) lifecycle.version = options.version;
  return { lifecycle, onCalls, offCalls };
}

function mountPlugin(lifecycle: any) {
  const effects: Array<() => unknown> = [];
  const injects: Array<{ deps: string[]; cb: any }> = [];
  const warns: string[] = [];
  const logger = {
    info: () => {},
    debug: () => {},
    error: () => {},
    warn: (...args: unknown[]) => { warns.push(args.map((arg) => String(arg)).join(" ")); },
  };
  const ctx: any = {
    logger,
    reflect: { get: () => undefined },
    effect(fn: () => unknown, _label?: string) {
      const off = fn();
      if (typeof off === "function") effects.push(off as () => unknown);
      return () => {};
    },
    inject(deps: string[], cb: any) {
      injects.push({ deps, cb });
      return () => {};
    },
  };
  apply(ctx);
  const store = officeStoreOf(ctx);
  assert.ok(store, "apply 后应登记 officeStore");
  const childEffects: Array<() => unknown> = [];
  const lifecycleInjects = injects.filter((item) => item.deps.includes("cohubLifecycle"));
  function runLifecycleInject() {
    for (const { cb } of lifecycleInjects) {
      cb({
        cohubLifecycle: lifecycle,
        logger,
        effect(fn: () => unknown, _label?: string) {
          const off = fn();
          if (typeof off === "function") childEffects.push(off as () => unknown);
          return () => {};
        },
      });
    }
  }
  async function dispose() {
    for (const off of [...childEffects.splice(0).reverse(), ...effects.splice(0).reverse()]) {
      try {
        await off();
      } catch {
        /* 清理失败不影响断言 */
      }
    }
  }
  return { ctx, store, warns, lifecycleInjects, childEffects, runLifecycleInject, dispose };
}

function startEvent(dispatchId: string, overrides: Record<string, unknown> = {}) {
  return {
    type: "delegate/start",
    version: 1,
    dispatchId,
    skill: "co-fixer",
    attempt: 1,
    rootSessionId: "root-1",
    task: "任务-" + dispatchId,
    startedAt: 100,
    ...overrides,
  };
}

await test("version=1：装配后订阅三类事件，dispose 时全部退订", async () => {
  const { lifecycle, onCalls, offCalls } = makeLifecycle({ version: 1 });
  const mounted = mountPlugin(lifecycle);
  try {
    assert.equal(mounted.lifecycleInjects.length, 1, "apply 应等待注入 cohubLifecycle 一次");
    assert.equal(onCalls.length, 0, "注入回调执行前不应订阅");
    mounted.runLifecycleInject();
    assert.deepEqual(onCalls, ["delegate/start", "delegate/bind", "delegate/end"]);
    assert.equal(mounted.childEffects.length, 1, "订阅 effect 应被登记");
    assert.equal(mounted.warns.some((line) => line.includes("版本不兼容")), false);
    lifecycle.emit("delegate/start", startEvent("d-1"));
    const runs = mounted.store.snapshot("root-1").runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, "starting");
    assert.equal(runs[0].task, "任务-d-1");
  } finally {
    await mounted.dispose();
  }
  assert.deepEqual(offCalls, ["delegate/start", "delegate/bind", "delegate/end"]);
  assert.equal(mounted.store.snapshot("root-1").runs.length, 0, "插件释放后 store 已清空");
});

await test("version=2：版本不兼容拒绝订阅（不调 on、不挂 effect、只 warn）", async () => {
  const { lifecycle, onCalls } = makeLifecycle({ version: 2 });
  const mounted = mountPlugin(lifecycle);
  try {
    mounted.runLifecycleInject();
    assert.equal(onCalls.length, 0);
    assert.equal(mounted.childEffects.length, 0);
    assert.ok(mounted.warns.some((line) => line.includes("版本不兼容") && line.includes("实际 2")));
  } finally {
    await mounted.dispose();
  }
});

await test("缺 version：不再放行，严格拒绝订阅并 warn 实际 undefined", async () => {
  const { lifecycle, onCalls } = makeLifecycle({ withVersion: false });
  const mounted = mountPlugin(lifecycle);
  try {
    mounted.runLifecycleInject();
    assert.equal(onCalls.length, 0, "缺 version 必须拒绝订阅");
    assert.equal(mounted.childEffects.length, 0);
    assert.ok(mounted.warns.some((line) => line.includes("版本不兼容") && line.includes("实际 undefined")));
    // 即使之后有人硬塞事件，也因为没有订阅而不产生任何记录
    lifecycle.emit("delegate/start", startEvent("d-missing"));
    assert.equal(mounted.store.snapshot("root-1").runs.length, 0);
  } finally {
    await mounted.dispose();
  }
});

await test("version 显式为 undefined / 字符串 \"1\"：同样拒绝", async () => {
  for (const version of [undefined, "1", null]) {
    const { lifecycle, onCalls } = makeLifecycle({ version });
    const mounted = mountPlugin(lifecycle);
    try {
      mounted.runLifecycleInject();
      assert.equal(onCalls.length, 0, "非数字 1 的 version 必须拒绝: " + String(version));
      assert.equal(mounted.childEffects.length, 0);
      assert.ok(mounted.warns.some((line) => line.includes("版本不兼容")));
    } finally {
      await mounted.dispose();
    }
  }
});

await test("重复 start 去重：两次 start 只有一条 run，bind/end 后无 starting 泄漏", async () => {
  const { lifecycle } = makeLifecycle({ version: 1 });
  const mounted = mountPlugin(lifecycle);
  try {
    mounted.runLifecycleInject();
    lifecycle.emit("delegate/start", startEvent("d-dup"));
    let runs = mounted.store.snapshot("root-1").runs;
    assert.equal(runs.length, 1);
    const firstRunId = runs[0].id;

    // 重复 start（不同 task / startedAt，仍是同一 dispatchId）→ 复用原 run，不新建
    lifecycle.emit("delegate/start", startEvent("d-dup", { task: "重复事件", startedAt: 999 }));
    runs = mounted.store.snapshot("root-1").runs;
    assert.equal(runs.length, 1, "重复 start 不应制造第二条 run");
    assert.equal(runs[0].id, firstRunId);
    assert.equal(runs[0].status, "starting");
    assert.equal(runs[0].task, "任务-d-dup", "不覆盖首次记录");

    // bind 之后再来一次重复 start：不重置 running、不丢 childSessionId、不新建
    lifecycle.emit("delegate/bind", {
      type: "delegate/bind", version: 1, dispatchId: "d-dup", skill: "co-fixer", attempt: 1, childSessionId: "child-dup",
    });
    runs = mounted.store.snapshot("root-1").runs;
    assert.equal(runs[0].status, "running");
    assert.equal(runs[0].childSessionId, "child-dup");
    lifecycle.emit("delegate/start", startEvent("d-dup", { startedAt: 12345 }));
    runs = mounted.store.snapshot("root-1").runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].id, firstRunId);
    assert.equal(runs[0].status, "running", "重复 start 不重置已推进的状态");
    assert.equal(runs[0].childSessionId, "child-dup");

    lifecycle.emit("delegate/end", {
      type: "delegate/end", version: 1, dispatchId: "d-dup", skill: "co-fixer", attempt: 1, outcome: "completed",
    });
    runs = mounted.store.snapshot("root-1").runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].id, firstRunId);
    assert.equal(runs[0].status, "completed", "首条 run 必须被 end 正确结算，不停在 starting");
    assert.equal(runs.filter((run) => run.status === "starting").length, 0);

    // end 之后迟到的重复 start：store 按 attemptKey upsert 复用终态记录，不新建、不重置为 starting
    lifecycle.emit("delegate/start", startEvent("d-dup", { task: "迟到重复" }));
    runs = mounted.store.snapshot("root-1").runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].id, firstRunId);
    assert.equal(runs[0].status, "completed", "迟到 start 不把终态记录复活成 starting");
  } finally {
    await mounted.dispose();
  }
});

await test("去重不误伤：不同 dispatchId 仍各自独立记录、各自 bind/end", async () => {
  const { lifecycle } = makeLifecycle({ version: 1 });
  const mounted = mountPlugin(lifecycle);
  try {
    mounted.runLifecycleInject();
    lifecycle.emit("delegate/start", startEvent("d-a", { task: "任务A" }));
    lifecycle.emit("delegate/start", startEvent("d-b", { task: "任务B" }));
    let runs = mounted.store.snapshot("root-1").runs;
    assert.equal(runs.length, 2);
    const runA = runs.find((run) => run.task === "任务A");
    const runB = runs.find((run) => run.task === "任务B");
    assert.ok(runA && runB && runA.id !== runB.id);
    lifecycle.emit("delegate/bind", {
      type: "delegate/bind", version: 1, dispatchId: "d-b", skill: "co-fixer", attempt: 1, childSessionId: "child-b",
    });
    lifecycle.emit("delegate/end", {
      type: "delegate/end", version: 1, dispatchId: "d-a", skill: "co-fixer", attempt: 1, outcome: "failed", stopReason: "boom",
    });
    runs = mounted.store.snapshot("root-1").runs;
    const afterA = runs.find((run) => run.id === runA.id)!;
    const afterB = runs.find((run) => run.id === runB.id)!;
    assert.equal(afterA.status, "failed");
    assert.equal(afterB.status, "running");
    assert.equal(afterB.childSessionId, "child-b");
    lifecycle.emit("delegate/end", {
      type: "delegate/end", version: 1, dispatchId: "d-b", skill: "co-fixer", attempt: 1, outcome: "completed",
    });
    runs = mounted.store.snapshot("root-1").runs;
    assert.equal(runs.find((run) => run.id === runB.id)!.status, "completed");
  } finally {
    await mounted.dispose();
  }
});

rmSync(TMP_HOME, { recursive: true, force: true });
console.log("");
if (failures > 0) {
  console.error(failures + " failure(s)");
  process.exit(1);
}
console.log("office-lifecycle: all passed");
