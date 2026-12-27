/** dsh-go 原生模型路由面板：只读 SettingsForms 的 live cohub 描述，不维护 storage 草稿。 */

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

function routeControls(route: SkillRoute, index: number): any {
  const key = routeKey(index);
  const name = asText(route.name, `路由 ${index + 1}`);
  return {
    type: "collapsible",
    label: name,
    expanded: index === 0,
    children: [
      { type: "text", text: `技能：${name}`, tone: "muted" },
      { type: "textField", label: "Provider", bind: `data.${key}.provider`, value: asText(route.provider) },
      { type: "textField", label: "Model", bind: `data.${key}.model`, value: asText(route.model) },
      {
        type: "number",
        label: "最大输出",
        bind: `data.${key}.maxTokens`,
        value: typeof route.maxTokens === "number" ? route.maxTokens : null,
        min: 1,
        step: 1,
      },
      {
        type: "textField",
        label: "推理强度",
        bind: `data.${key}.reasoningEffort`,
        value: asText(route.reasoningEffort),
        placeholder: "留空使用模型默认值",
      },
    ],
  };
}

function panelData(snapshot: ModelConfigSnapshot): Record<string, unknown> {
  const controls = snapshot.skills.map(routeControls);
  const routeOptions = snapshot.skills.map((route, index) => ({
    label: `${asText(route.name, `路由 ${index + 1}`)} · ${asText(route.provider, "继承")}/${asText(route.model, "继承")}`,
    value: routeKey(index),
  }));
  const data: Record<string, unknown> = {
    status: snapshot.status,
    tone: snapshot.status === "ready" ? "info" : snapshot.status === "unsupported" ? "warn" : "bad",
    message: snapshot.message,
    revision: snapshot.revision ?? -1,
    controls,
    routeOptions,
    selectedRoute: routeOptions[0]?.value ?? "",
  };
  snapshot.skills.forEach((route, index) => {
    data[routeKey(index)] = {
      provider: asText(route.provider),
      model: asText(route.model),
      maxTokens: typeof route.maxTokens === "number" ? route.maxTokens : null,
      reasoningEffort: asText(route.reasoningEffort),
    };
  });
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
          { type: "select", label: "路由", bind: "data.selectedRoute", options: { $: "data.routeOptions" } },
          { type: "stack", children: { $: "data.controls" } },
        ],
        // 提交用户打开表单时的 revision，不能在保存时用最新 revision 替换它。
        submit: { id: "save", args: { revision: { $: "data.revision" } } },
        submitLabel: "保存",
      },
      { type: "actions", items: [{ label: "重新读取", action: "reload", icon: "refresh" }] },
    ],
  };
}

function draftRoute(value: any, index: number): any {
  const key = routeKey(index);
  const values = value?.values;
  if (values !== null && typeof values === "object" && !Array.isArray(values)) {
    const pick = (field: string) => values[`data.${key}.${field}`];
    return {
      provider: pick("provider"),
      model: pick("model"),
      maxTokens: pick("maxTokens"),
      reasoningEffort: pick("reasoningEffort"),
    };
  }
  return value?.[key] ?? value?.skills?.[index] ?? value?.data?.[key] ?? {};
}

function nextSkills(snapshot: ModelConfigSnapshot, value: any): SkillRoute[] {
  return snapshot.skills.map((route, index) => {
    const draft = draftRoute(value, index);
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
          try {
            await settings.mutate(
              "cohub",
              [{ op: "set", path: ["skills"], value: nextSkills(snapshot, event?.value) }],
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
