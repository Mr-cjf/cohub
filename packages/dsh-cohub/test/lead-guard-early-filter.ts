/**
 * 首步窗口修复的针对性测试（delegate 的 per-child toolFilter）。
 *
 * 被测语义（rc.1 / rc.3 / rc.5 同构的宿主时序）：
 *   startLocalNamed: materialize(→ agents.create → register → announce "agent/created")
 *                    → submitMaterialized(首条 prompt) → return receipt
 *   故「拿到 receipt 再 restrict」必然晚于子代理首步。修法是预绑 childId + 在 agent/created 里
 *   立刻施加（armEarlyChildToolFilter），receipt 之后只在「早鸟没成」时补裁。
 *
 * 本测试用假 subagents 服务复刻这条时序，覆盖：
 *   ① 宿主尊重预绑 childId → restrict 落在 submit 之前，且返回后不重复施加；
 *   ② 宿主忽略 childId（外部 backend / 旧版）→ 退回收 receipt 后补裁，正好一次；
 *   ③ 早鸟施加失败 → fail-closed（ToolFilterEnforcedError，不放行）；
 *   ④ 宿主不支持 reserved child id（UNSUPPORTED_CAPABILITY）→ 去掉 childId 重试一次，仍裁剪。
 *
 * 运行时：node test/lead-guard-early-filter.ts（与 test/lead-guard.ts 同一套 node 类型剥离直跑）
 */

import { armEarlyChildToolFilter, isToolFilterEnforced, startSubagentRun } from "../src/delegate.ts";

let pass = 0;
let fail = 0;
const check = (label: string, ok: boolean, extra?: unknown): void => {
  if (ok) {
    pass += 1;
    console.log("PASS  " + label);
  } else {
    fail += 1;
    console.log("FAIL  " + label + (extra === undefined ? "" : "  → " + String(extra)));
  }
};
const group = (title: string): void => {
  console.log("");
  console.log("===== " + title + " =====");
};

type Mode = "respect" | "ignore" | "boom" | "unsupported";

interface Harness {
  ctx: any;
  events: string[];
  restrictCalls: Array<{ owner: string; filter: any }>;
  declaredIds: string[];
}

/** 复刻宿主 startLocalNamed 的时序：announce → submit → return */
function makeHarness(mode: Mode): Harness {
  const events: string[] = [];
  const restrictCalls: Array<{ owner: string; filter: any }> = [];
  const declaredIds: string[] = [];
  const listeners = new Map<string, Array<(payload: any) => void>>();
  const children = new Map<string, any>();
  let attempts = 0;

  const emit = (name: string, payload: any): void => {
    for (const fn of [...(listeners.get(name) ?? [])]) fn(payload);
  };

  const makeChild = (childId: string): any => ({
    id: childId,
    ctx: {
      tools: {
        restrict(filter: any) {
          events.push("restrict:" + childId);
          restrictCalls.push({ owner: childId, filter });
          if (mode === "boom") throw new Error("boom: restrict exploded");
        },
      },
    },
  });

  const ctx: any = {
    logger: { warn: () => {}, info: () => {} },
    on(name: string, fn: (payload: any) => void) {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
      return () => {
        listeners.set(name, (listeners.get(name) ?? []).filter((item) => item !== fn));
      };
    },
    agents: { get: (id: string) => children.get(id) },
    subagents: {
      async startActivation(spec: any) {
        attempts += 1;
        events.push("startActivation:" + attempts);
        const declared = typeof spec.childId === "string" ? spec.childId : undefined;
        declaredIds.push(declared ?? "");
        if (mode === "unsupported" && declared !== undefined) {
          throw new Error("reserved child ids require a local backend (UNSUPPORTED_CAPABILITY)");
        }
        const childId = mode === "respect" || mode === "boom"
          ? (declared ?? "host-chosen-child")
          : "host-chosen-child";
        children.set(childId, makeChild(childId));
        if (declared !== undefined && childId === declared) {
          events.push("announce:agent/created");
          emit("agent/created", { agent: { id: childId } });
        }
        events.push("submit:first-prompt");
        events.push("startActivation:return");
        return { childId, result: { text: "done" }, dispose: async () => {} };
      },
    },
  };
  return { ctx, events, restrictCalls, declaredIds };
}

const spec = (extra: Record<string, unknown> = {}): any => ({
  label: "测试角色",
  prompt: [{ type: "text", text: "任务" }],
  parent: { id: "parent-session" },
  agentPreset: "cohub-subagent-readonly",
  toolFilter: { deny: ["read", "bash"] },
  degradeNotes: [],
  ...extra,
});

const indexOf = (events: string[], needle: string): number => events.findIndex((item) => item.startsWith(needle));

async function main(): Promise<void> {
  group("用例 1：宿主尊重预绑 childId —— restrict 落在首条 prompt 之前");
  {
    const { ctx, events, restrictCalls, declaredIds } = makeHarness("respect");
    const handle = await startSubagentRun(ctx, "test-provider", spec());
    check("startActivation 收到了非空预绑 childId",
      declaredIds.length === 1 && typeof declaredIds[0] === "string" && declaredIds[0].length > 0, JSON.stringify(declaredIds));
    check("restrict 只施加一次（返回后不重复叠加）", restrictCalls.length === 1, JSON.stringify(restrictCalls.map((c) => c.owner)));
    check("restrict 的 filter 就是请求的 deny 集合",
      Array.isArray(restrictCalls[0]?.filter?.deny) && restrictCalls[0].filter.deny.join(",") === "read,bash",
      JSON.stringify(restrictCalls[0]?.filter));
    check("restrict 发生在宿主提交首条 prompt 之前（首步窗口已消除）",
      indexOf(events, "restrict:") >= 0 && indexOf(events, "restrict:") < indexOf(events, "submit:first-prompt"),
      events.join(" | "));
    check("宿主、句柄、restrict 三方的 childId 完全一致",
      handle.id === declaredIds[0] && restrictCalls[0]?.owner === declaredIds[0],
      JSON.stringify({ handle: handle.id, declared: declaredIds[0], owner: restrictCalls[0]?.owner }));
    check("早鸟监听已退订（没有再挂在 agent/created 上）", events.filter((item) => item === "announce:agent/created").length === 1);
  }

  group("用例 2：宿主忽略 childId —— 退回收 receipt 后补裁，正好一次");
  {
    const { ctx, events, restrictCalls } = makeHarness("ignore");
    const handle = await startSubagentRun(ctx, "test-provider", spec());
    check("restrict 只施加一次", restrictCalls.length === 1, JSON.stringify(restrictCalls.map((c) => c.owner)));
    check("补裁用的是 receipt.childId", restrictCalls[0]?.owner === handle.id, restrictCalls[0]?.owner + " vs " + handle.id);
    check("补裁发生在 startActivation 返回之后（旧路径兜底仍在）",
      indexOf(events, "restrict:") > indexOf(events, "startActivation:return"), events.join(" | "));
    check("宿主未 announce 时早鸟不误施（没有 restrict 早于 return）",
      indexOf(events, "restrict:") > 0);
  }

  group("用例 3：早鸟施加失败 —— fail-closed，绝不放行未裁剪的子代理");
  {
    const { ctx, events, restrictCalls } = makeHarness("boom");
    let thrown: unknown;
    try {
      await startSubagentRun(ctx, "test-provider", spec());
    } catch (error) {
      thrown = error;
    }
    check("派发失败（未返回句柄）", thrown !== undefined, String(thrown));
    check("错误是 ToolFilterEnforcedError（可用 code 判定）", isToolFilterEnforced(thrown), String((thrown as any)?.code));
    check("失败点就在首步之前（restrict 已尝试，prompt 未提交）",
      restrictCalls.length === 1 && !events.includes("submit:first-prompt"), events.join(" | "));
  }

  group("用例 4：宿主不支持 reserved child id —— 去掉 childId 重试一次，仍然裁剪");
  {
    const { ctx, events, restrictCalls } = makeHarness("unsupported");
    const handle = await startSubagentRun(ctx, "test-provider", spec());
    check("第一次带 childId 被拒后重试成功", events.includes("startActivation:1") && events.includes("startActivation:2"), events.join(" | "));
    check("重试后仍施加了裁剪（fail-soft 回退不放弃权限边界）", restrictCalls.length === 1, JSON.stringify(restrictCalls));
    check("回退路径的 childId 来自宿主", restrictCalls[0]?.owner === handle.id);
  }

  group("用例 5：armEarlyChildToolFilter 单元语义");
  {
    const created: Array<(payload: any) => void> = [];
    const calls: any[] = [];
    const ctx: any = {
      on: (_name: string, fn: (payload: any) => void) => { created.push(fn); return () => { created.splice(created.indexOf(fn), 1); }; },
      agents: { get: (id: string) => ({ id, ctx: { tools: { restrict: (filter: any) => calls.push({ id, filter }) } } }) },
    };
    const handle = armEarlyChildToolFilter(ctx, { deny: ["read"] }, undefined, "pinned-1");
    check("句柄暴露预绑 childId", handle.childId === "pinned-1");
    created.forEach((fn) => fn({ agent: { id: "other-agent" } }));
    check("非目标 agent 不触发裁剪", calls.length === 0 && handle.applied() === false);
    created.forEach((fn) => fn({ agent: { id: "pinned-1" } }));
    check("目标 agent 触发裁剪且标记 applied", calls.length === 1 && handle.applied() === true, JSON.stringify(calls));
    created.forEach((fn) => fn({ agent: { id: "pinned-1" } }));
    check("重复事件不重复施加（幂等）", calls.length === 1);
    handle.dispose();
    check("dispose 后监听器已摘除", created.length === 0);
  }

  console.log("");
  console.log(`===== 汇总：PASS ${pass}，FAIL ${fail}（共 ${pass + fail} 个用例） =====`);
  process.exit(fail === 0 ? 0 : 1);
}

await main();
