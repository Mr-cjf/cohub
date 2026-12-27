/** dsh-go 原生模型路由面板：只读 SettingsForms 的 live cohub 描述，不维护 storage 草稿。 */

import { COHUB_SKILLS } from "./skills.ts";

export const MODEL_CONFIG_PANEL_ID = "model-config";

type SkillRoute = {
  name?: string;
  provider?: string;
  model?: string;
  maxTokens?: number;
  reasoningEffort?: string;
  [key: string]: unknown;
};

type SettingsDescriptor = {
  ns?: string;
  value?: { skills?: unknown };
  revision?: number;
};

type ModelConfigSnapshot = {
  status: "ready" | "unsupported" | "error";
  message: string;
  revision?: number;
  writable: boolean;
  skills: SkillRoute[];
};

function asText(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** 与角色目录共用内置技能正源，不依赖客户端生成物，也不改变角色权限。 */
export function roleRouteCandidates(): Array<{ label: string; value: string }> {
  return COHUB_SKILLS.map(({ name, description }) => ({ label: `${name} · ${description}`, value: name }));
}

type NewRoleRoute = { role: string; provider: string; model: string };

function newRoleRouteDraft(value: any): NewRoleRoute {
  const values = value?.values;
  const pick = (field: string) => asText(
    values !== null && typeof values === "object" && !Array.isArray(values)
      ? values[`data.${field}`] : value?.[field],
  ).trim();
  return { role: pick("selectedRole"), provider: pick("newProvider"), model: pick("newModel") };
}

export function addRoleRoute(skills: SkillRoute[], draft: Partial<NewRoleRoute> = {}): {
  status: "none" | "added" | "invalid"; skills: SkillRoute[]; message?: string;
} {
  const role = asText(draft.role).trim();
  if (!role) return { status: "none", skills };
  if (!roleRouteCandidates().some(({ value }) => value === role)) {
    return { status: "invalid", skills, message: "请选择有效的内置角色，未保存。" };
  }
  if (skills.some((route) => asText(route.name).trim() === role)) {
    return { status: "invalid", skills, message: `角色 ${role} 已有路由，请直接编辑该路由。` };
  }
  const provider = asText(draft.provider).trim();
  const model = asText(draft.model).trim();
  if (!provider || !model) {
    return { status: "invalid", skills, message: "新增角色需要填写明确的 Provider 和 Model，未保存。" };
  }
  return { status: "added", skills: [...skills, { name: role, provider, model }] };
}

function asMaxTokens(value: unknown, fallback: number | undefined): number | undefined {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string" && value.trim() === "") return fallback;
  if (typeof value !== "number" && typeof value !== "string") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : fallback;
}

function descriptorFor(settings: any): SettingsDescriptor | undefined {
  if (typeof settings?.describe !== "function") return undefined;
  const rows = settings.describe();
  return Array.isArray(rows) ? rows.find((row) => row?.ns === "cohub") : undefined;
}

/** 只从 SettingsForms 的 live value 取当前配置；不会读取 dshGo.storage 或其它草稿。 */
export function readModelConfigSnapshot(settings: any): ModelConfigSnapshot {
  if (!settings || typeof settings.describe !== "function") {
    return { status: "unsupported", message: "当前宿主未提供可用的模型设置。", writable: false, skills: [] };
  }
  try {
    const descriptor = descriptorFor(settings);
    if (!descriptor) {
      return { status: "unsupported", message: "当前宿主未找到 cohub 设置入口。", writable: false, skills: [] };
    }
    if (typeof settings.mutate !== "function" || !Number.isSafeInteger(descriptor.revision) || descriptor.revision! < 0) {
      return { status: "unsupported", message: "当前宿主不支持带版本校验的模型设置保存。", writable: false, skills: [] };
    }
    const skills = Array.isArray(descriptor.value?.skills)
      ? descriptor.value.skills.filter((route): route is SkillRoute => route !== null && typeof route === "object" && !Array.isArray(route))
      : [];
    // writable 属于 SettingsForms 服务，而不是 describe() 返回的 descriptor。
    const writable = settings.writable !== false;
    return {
      status: writable ? "ready" : "error",
      message: writable ? "配置来自当前生效设置。" : "当前设置为只读，无法保存。",
      revision: typeof descriptor.revision === "number" ? descriptor.revision : undefined,
      writable,
      skills,
    };
  } catch (error) {
    return {
      status: "unsupported",
      message: `读取模型设置失败：${error instanceof Error ? error.message : String(error)}`,
      writable: false,
      skills: [],
    };
  }
}

function routeKey(index: number): string {
  return `route${index}`;
}

function routeControls(route: SkillRoute): any {
  return {
    type: "stack",
    children: [
      { type: "text", text: `技能：${asText(route.name, "当前路由")}`, tone: "muted" },
      { type: "textField", label: "Provider", bind: "data.edit.provider", value: asText(route.provider) },
      { type: "textField", label: "Model", bind: "data.edit.model", value: asText(route.model) },
      {
        type: "number",
        label: "最大输出",
        bind: "data.edit.maxTokens",
        value: typeof route.maxTokens === "number" ? route.maxTokens : null,
        min: 1,
        step: 1,
      },
      {
        type: "textField",
        label: "推理强度",
        bind: "data.edit.reasoningEffort",
        value: asText(route.reasoningEffort),
        placeholder: "留空使用模型默认值",
      },
    ],
  };
}

function routeEdit(route: SkillRoute | undefined): Record<string, unknown> {
  return {
    provider: asText(route?.provider),
    model: asText(route?.model),
    maxTokens: typeof route?.maxTokens === "number" ? route.maxTokens : null,
    reasoningEffort: asText(route?.reasoningEffort),
  };
}

function selectedRouteIndex(snapshot: ModelConfigSnapshot, selectedRoute: unknown): number {
  if (snapshot.skills.length === 0) return -1;
  // 旧版草稿不提交 selectedRoute，按第一条处理；其余值必须精确落在现有路由范围内。
  if (selectedRoute === undefined) return 0;
  if (typeof selectedRoute !== "string" || !/^route\d+$/.test(selectedRoute)) return -1;
  const index = Number(selectedRoute.slice(5));
  if (!Number.isSafeInteger(index) || index < 0 || index >= snapshot.skills.length) return -1;
  return selectedRoute === routeKey(index) ? index : -1;
}

function submittedSelectedRoute(value: any): unknown {
  const values = value?.values;
  return values !== null && typeof values === "object" && !Array.isArray(values)
    ? values["data.selectedRoute"]
    : value?.selectedRoute ?? value?.data?.selectedRoute;
}

function selectedRouteFromEvent(event: any): string {
  const value = event?.value;
  if (typeof value === "string") return value;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const candidate of [value.value, value.selectedRoute, value.data?.selectedRoute]) {
      if (typeof candidate === "string") return candidate;
    }
  }
  return "";
}

function panelData(snapshot: ModelConfigSnapshot): Record<string, unknown> {
  const routeOptions = snapshot.skills.map((route, index) => ({
    label: `${asText(route.name, `路由 ${index + 1}`)} · ${asText(route.provider, "继承")}/${asText(route.model, "继承")}`,
    value: routeKey(index),
  }));
  const configured = new Set(snapshot.skills.map((route) => asText(route.name).trim()));
  const data: Record<string, unknown> = {
    status: snapshot.status,
    tone: snapshot.status === "ready" ? "info" : snapshot.status === "unsupported" ? "warn" : "bad",
    message: snapshot.message,
    revision: snapshot.revision ?? -1,
    routeOptions,
    selectedRoute: routeOptions[0]?.value ?? "",
    editControls: routeControls(snapshot.skills[0] ?? {}).children,
    edit: routeEdit(snapshot.skills[0]),
    roleOptions: [
      { label: "不新增角色路由", value: "" },
      ...roleRouteCandidates().filter(({ value }) => !configured.has(value)),
    ],
    selectedRole: "",
    newProvider: "",
    newModel: "",
  };
  return data;
}

export function modelConfigView(): any {
  return {
    v: 2,
    type: "stack",
    title: "模型配置",
    children: [
      { type: "callout", text: { $: "data.message" }, tone: { $: "data.tone" } },
      { type: "text", text: "路由选项", style: { weight: "bold" } },
      {
        type: "form",
        label: "CoHub 技能路由",
        children: [
          { type: "select", label: "路由", bind: "data.selectedRoute", options: { $: "data.routeOptions" }, onChange: "selectRoute" },
          { type: "stack", children: { $: "data.editControls" } },
        ],
        // 提交用户打开表单时的 revision，不能在保存时用最新 revision 替换它。
        submit: { id: "save", args: { revision: { $: "data.revision" } } },
        submitLabel: "保存路由",
      },
      {
        type: "form",
        label: "新增角色路由",
        children: [
          { type: "select", label: "角色（可选）", bind: "data.selectedRole", options: { $: "data.roleOptions" } },
          { type: "textField", label: "Provider", bind: "data.newProvider", value: "" },
          { type: "textField", label: "Model", bind: "data.newModel", value: "" },
        ],
        // 提交用户打开表单时的 revision，不能在保存时用最新 revision 替换它。
        submit: { id: "save", args: { revision: { $: "data.revision" } } },
        submitLabel: "新增并保存",
      },
      { type: "actions", items: [{ label: "重新读取", action: "reload", icon: "refresh" }] },
    ],
  };
}

function draftRoute(value: any, index: number, selectedIndex: number): any {
  const key = routeKey(index);
  const values = value?.values;
  if (values !== null && typeof values === "object" && !Array.isArray(values)) {
    const prefix = index === selectedIndex ? "data.edit" : `data.${key}`;
    const pick = (field: string) => values[`${prefix}.${field}`];
    return {
      provider: pick("provider"),
      model: pick("model"),
      maxTokens: pick("maxTokens"),
      reasoningEffort: pick("reasoningEffort"),
    };
  }
  return index === selectedIndex
    ? value?.edit ?? value?.[key] ?? value?.skills?.[index] ?? value?.data?.edit ?? value?.data?.[key] ?? {}
    : value?.[key] ?? value?.skills?.[index] ?? value?.data?.[key] ?? {};
}

function nextSkills(snapshot: ModelConfigSnapshot, value: any): SkillRoute[] {
  const selectedRoute = submittedSelectedRoute(value);
  const selectedIndex = selectedRouteIndex(snapshot, selectedRoute);
  return snapshot.skills.map((route, index) => {
    if (index !== selectedIndex && !(value?.[routeKey(index)] || value?.skills?.[index] || value?.data?.[routeKey(index)])) {
      return route;
    }
    const draft = draftRoute(value, index, selectedIndex);
    // 独立新增表单不含编辑控件，原路由必须逐字段保持不变。
    if (!["provider", "model", "maxTokens", "reasoningEffort"].some((field) => draft?.[field] !== undefined)) {
      return route;
    }
    const next: SkillRoute = {
      ...route,
      provider: asText(draft?.provider, asText(route.provider)),
      model: asText(draft?.model, asText(route.model)),
      reasoningEffort: asText(draft?.reasoningEffort, asText(route.reasoningEffort)),
    };
    const maxTokens = asMaxTokens(draft?.maxTokens, typeof route.maxTokens === "number" ? route.maxTokens : undefined);
    if (maxTokens === undefined) delete next.maxTokens;
    else next.maxTokens = maxTokens;
    return next;
  });
}

function panelPatch(data: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "patch",
    id: MODEL_CONFIG_PANEL_ID,
    data: { ...data, tone: data.status === "unsupported" ? "warn" : "bad" },
  };
}

export function registerModelConfigPanel(ctx: any): void {
  if (typeof ctx?.inject !== "function") return;
  ctx.inject(["dshGo"], (child: any) => {
    const dshGo = child?.dshGo ?? (typeof child?.get === "function" ? child.get("dshGo") : undefined);
    if (!dshGo || typeof dshGo.panel !== "function") return;
    const settings = typeof ctx.get === "function"
      ? ctx.get("settings")
      : (typeof child?.get === "function" ? child.get("settings") : undefined);
    const read = () => readModelConfigSnapshot(settings);
    dshGo.panel(MODEL_CONFIG_PANEL_ID, {
      view: modelConfigView,
      data: (_scope: any, emit: (data: Record<string, unknown>) => void) => {
        emit(panelData(read()));
        return () => {};
      },
      actions: {
        reload() {
          return { type: "refresh", id: MODEL_CONFIG_PANEL_ID };
        },
        // 切换路由只替换编辑对象，不回写 revision，保存仍按打开表单时的版本做冲突检测。
        selectRoute(_scope: any, event: any) {
          const snapshot = read();
          if (snapshot.status === "unsupported") {
            return { type: "refresh", id: MODEL_CONFIG_PANEL_ID };
          }
          const selectedRoute = selectedRouteFromEvent(event);
          if (!/^route\d+$/.test(selectedRoute)) {
            return { type: "patch", id: MODEL_CONFIG_PANEL_ID, data: {} };
          }
          const index = selectedRouteIndex(snapshot, selectedRoute);
          // 越界路由（例如已失效的 route999）不能 clamp 到末项，保持面板原样。
          if (index < 0) {
            return { type: "patch", id: MODEL_CONFIG_PANEL_ID, data: {} };
          }
          const route = snapshot.skills[index];
          return {
            type: "patch",
            id: MODEL_CONFIG_PANEL_ID,
            data: {
              selectedRoute: routeKey(index),
              editControls: routeControls(route).children,
              edit: routeEdit(route),
            },
          };
        },
        async save(_scope: any, event: any) {
          const snapshot = read();
          if (snapshot.status === "unsupported") return panelPatch({ status: "unsupported", message: snapshot.message });
          if (!snapshot.writable || snapshot.revision === undefined || typeof settings?.mutate !== "function") {
            return panelPatch({ status: "error", message: "当前设置不可写，无法保存模型路由。" });
          }
          const revision = event?.value?.revision ?? event?.value?.data?.revision;
          if (!Number.isSafeInteger(revision) || revision < 0) {
            return panelPatch({ status: "error", message: "缺少表单版本，请重新读取后再保存。" });
          }
          if (revision !== snapshot.revision) {
            return panelPatch({ status: "conflict", message: "配置已被其它操作修改，未保存。请重新读取后再试。" });
          }
          const selectedRoute = submittedSelectedRoute(event?.value);
          if (typeof selectedRoute === "string" && /^route\d+$/.test(selectedRoute)
            && selectedRouteIndex(snapshot, selectedRoute) < 0) {
            return panelPatch({ status: "error", message: "所选路由不存在或已失效，未保存。请重新读取后再试。" });
          }
          const addition = addRoleRoute(nextSkills(snapshot, event?.value), newRoleRouteDraft(event?.value));
          if (addition.status === "invalid") {
            return panelPatch({ status: "error", message: addition.message });
          }
          try {
            await settings.mutate(
              "cohub",
              [{ op: "set", path: ["skills"], value: addition.skills }],
              revision,
            );
            return [
              { type: "refresh", id: MODEL_CONFIG_PANEL_ID },
              { type: "toast", text: "模型路由已保存。" },
            ];
          } catch (error) {
            if ((error as { code?: string } | null)?.code === "SETTINGS_CONFLICT") {
              return panelPatch({ status: "conflict", message: "配置已被其它操作修改，未保存。请重新读取后再试。" });
            }
            return panelPatch({
              status: "error",
              message: `保存失败：${error instanceof Error ? error.message : String(error)}。请重新读取后再试。`,
            });
          }
        },
      },
    });
  });
}
