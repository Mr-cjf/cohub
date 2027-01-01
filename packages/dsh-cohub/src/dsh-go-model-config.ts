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

type NewRoleRoute = { role: string; provider: string; model: string; reasoningEffort?: string };

function newRoleRouteDraft(value: any): NewRoleRoute {
  const values = value?.values;
  const pick = (field: string) => asText(
    values !== null && typeof values === "object" && !Array.isArray(values)
      ? values[`data.${field}`] : value?.[field],
  ).trim();
  return {
    role: pick("selectedRole"),
    provider: pick("newProvider"),
    model: pick("newModel"),
    reasoningEffort: effortFromForm(pick("newReasoningEffort")),
  };
}

export function addRoleRoute(skills: SkillRoute[], draft: Partial<NewRoleRoute> = {}): {
  status: "none" | "added" | "invalid"; skills: SkillRoute[]; message?: string;
} {
  const rawRole = asText(draft.role).trim();
  // 下拉里的哨兵值表示「不新增角色路由」，映射回空串。
  const role = rawRole === ROLE_ROUTE_NONE ? "" : rawRole;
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
  const route: SkillRoute = { name: role, provider, model };
  // 推理强度留空 = 不指定档位，不写入配置（保持与既有路由字段形状一致）。
  const reasoningEffort = effortFromForm(draft.reasoningEffort).trim();
  if (reasoningEffort) route.reasoningEffort = reasoningEffort;
  return { status: "added", skills: [...skills, route] };
}

function asMaxTokens(value: unknown, fallback: number | undefined): number | undefined {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string" && value.trim() === "") return fallback;
  if (typeof value !== "number" && typeof value !== "string") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : fallback;
}

const MAX_SELECT_OPTIONS = 24;
/** 路由未配 maxTokens 时没有固定默认值：缺省由角色决定（co-planner 为 4096，其余多数继承 provider 默认）。 */
const MAX_TOKENS_PLACEHOLDER = "留空使用默认";
const MAX_TOKENS_HINT = "单次回复最多生成的 token 数；留空用角色默认，默认值由角色决定（例如 co-planner 为 4096），越大回复越长、消耗越多。";
const EFFORT_DEFAULT_LABEL = "默认（不指定）";
/** 空字符串选项会被 App 跳过（kit 同样忽略空值），用哨兵值承载「不指定档位」，保存前再映射回 ""。 */
const EFFORT_DEFAULT_VALUE = "default";
/** 同理：「不新增角色路由」也用哨兵值承载，空串选项会被 App 跳过，保存前再映射回 ""。 */
const ROLE_ROUTE_NONE = "none";
const NEW_ROUTE_HINT = "Provider 与 Model 选项来自当前可用模型目录。";

type CatalogModel = { id: string; name?: string; efforts?: string[] };
type CatalogGroup = { id: string; models: CatalogModel[] };
type Catalog = { groups: CatalogGroup[] };
type SelectOption = { label: string; value: string };

/** 与 delegate.ts 的 normalizeReasoningEffort 同语义：trim 后非空才算显式档位，空串 = 未指定。 */
function normalizeEffort(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function catalogModel(raw: any): CatalogModel | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!id) return undefined;
  const name = typeof raw.name === "string" && raw.name.length > 0 ? raw.name : undefined;
  const efforts = Array.isArray(raw.reasoning?.efforts)
    ? raw.reasoning.efforts
      .map((effort: any) => (typeof effort === "string" ? effort : effort?.id))
      .filter((effort: unknown): effort is string => typeof effort === "string" && effort.length > 0)
    : [];
  return {
    id,
    ...(name === undefined ? {} : { name }),
    ...(efforts.length === 0 ? {} : { efforts }),
  };
}

function catalogFromGroups(rawGroups: unknown): Catalog {
  const groups: CatalogGroup[] = [];
  for (const group of Array.isArray(rawGroups) ? rawGroups : []) {
    if (group === null || typeof group !== "object") continue;
    const id = typeof (group as any).id === "string" ? (group as any).id : "";
    if (!id) continue;
    const models = (Array.isArray((group as any).models) ? (group as any).models : [])
      .map(catalogModel)
      .filter((model: CatalogModel | undefined): model is CatalogModel => model !== undefined);
    groups.push({ id, models });
  }
  return { groups };
}

/**
 * 读取当前可用模型目录（provider → models）。优先 ctx.llm（inject 已含 llm），
 * 其次 modelController.catalog()；都不可用、抛错或目录为空时返回空目录，由界面回退到手输。
 */
export async function loadModelCatalog(ctx: any): Promise<Catalog> {
  let llm: any;
  try {
    llm = ctx?.llm;
  } catch {
    llm = undefined;
  }
  if (llm && typeof llm.listProviders === "function") {
    try {
      const providers = llm.listProviders();
      if (Array.isArray(providers) && providers.length > 0) {
        const groups = await Promise.all(providers.map(async (provider: any) => {
          const id = typeof provider?.id === "string" ? provider.id : "";
          if (!id) return undefined;
          let models: CatalogModel[] = [];
          try {
            const list = typeof llm.listModels === "function" ? await llm.listModels(id) : [];
            models = (Array.isArray(list) ? list : [])
              .map(catalogModel)
              .filter((model: CatalogModel | undefined): model is CatalogModel => model !== undefined);
          } catch {
            models = [];
          }
          return { id, models } as CatalogGroup;
        }));
        const usable = groups.filter((group): group is CatalogGroup => group !== undefined);
        if (usable.length > 0) return { groups: usable };
      }
    } catch {
      // 落到 modelController 再试一次；都不可用时回退手输。
    }
  }
  let controller: any;
  try {
    controller = typeof ctx?.get === "function" ? ctx.get("modelController") : undefined;
  } catch {
    controller = undefined;
  }
  if (controller && typeof controller.catalog === "function") {
    try {
      const raw = await controller.catalog();
      const catalog = catalogFromGroups(raw?.groups);
      if (catalog.groups.length > 0) return catalog;
    } catch {
      // 目录不可用：回退手输。
    }
  }
  return { groups: [] };
}

/** 读取当前模型的合法推理强度档位；读取失败返回空数组。 */
async function loadModelEfforts(ctx: any, provider: string, model: string): Promise<string[]> {
  if (!provider || !model) return [];
  let llm: any;
  try {
    llm = ctx?.llm;
  } catch {
    return [];
  }
  if (!llm || typeof llm.resolveModelInfo !== "function") return [];
  try {
    const info = await llm.resolveModelInfo(provider, model);
    const efforts = info?.reasoning?.efforts;
    if (!Array.isArray(efforts)) return [];
    return efforts
      .map((effort: any) => (typeof effort === "string" ? effort : effort?.id))
      .filter((effort: unknown): effort is string => typeof effort === "string" && effort.length > 0);
  } catch {
    return [];
  }
}

function catalogEfforts(catalog: Catalog | null, provider: string, model: string): string[] {
  const group = catalog?.groups.find((candidate) => candidate.id === provider);
  const entry = group?.models.find((candidate) => candidate.id === model);
  return entry?.efforts ?? [];
}

function hasCatalog(catalog: Catalog | null): catalog is Catalog {
  return Boolean(catalog && catalog.groups.length > 0);
}

/** 表单里的推理强度：哨兵值（「默认（不指定）」）还原成空串 = 不指定档位。 */
function effortFromForm(value: unknown): string {
  const text = normalizeEffort(value);
  return text === EFFORT_DEFAULT_VALUE ? "" : text;
}

/** 有目录（下拉）时用哨兵值表示未指定，空串选项在 App 里选不中；没有目录走手输时保持空串。 */
function effortForForm(catalog: Catalog | null, value: unknown): string {
  const text = effortFromForm(value);
  return text.length > 0 ? text : (hasCatalog(catalog) ? EFFORT_DEFAULT_VALUE : "");
}

function catalogModelIds(catalog: Catalog, provider: string): string[] {
  return catalog.groups.find((candidate) => candidate.id === provider)?.models.map((model) => model.id) ?? [];
}

/** 当前模型仍在新 Provider 目录里就保留，否则取该 Provider 的第一个模型；无目录条目时保持原值。 */
function pickModel(catalog: Catalog, provider: string, current: string): string {
  const ids = catalogModelIds(catalog, provider);
  if (ids.length === 0) return current;
  return ids.includes(current) ? current : ids[0];
}

/** 优先用目录里的 efforts，缺失时再问 llm.resolveModelInfo；都拿不到返回空数组。 */
async function resolveEfforts(
  ctx: any,
  catalog: Catalog | null,
  provider: string,
  model: string,
  cache?: Map<string, string[]>,
): Promise<string[]> {
  const fromCatalog = catalogEfforts(catalog, provider, model);
  if (fromCatalog.length > 0) return fromCatalog;
  if (!provider || !model) return [];
  const key = `${provider}/${model}`;
  const cached = cache?.get(key);
  if (cached && cached.length > 0) return cached;
  const resolved = await loadModelEfforts(ctx, provider, model);
  if (resolved.length > 0) cache?.set(key, resolved);
  return resolved;
}

/** 同步取已解析过的档位：先目录，再缓存；都没有时返回空数组（调用方再决定是否异步补齐）。 */
function cachedEfforts(catalog: Catalog | null, provider: string, model: string, cache?: Map<string, string[]>): string[] {
  const fromCatalog = catalogEfforts(catalog, provider, model);
  if (fromCatalog.length > 0) return fromCatalog;
  if (!provider || !model) return [];
  return cache?.get(`${provider}/${model}`) ?? [];
}

/** 宿主是否提供模型目录来源；没有来源时同步输出手输视图，避免首屏空白。 */
function hasCatalogSource(ctx: any): boolean {
  try {
    if (ctx?.llm) return true;
  } catch {
    // 取不到 llm，看 modelController。
  }
  try {
    if (typeof ctx?.get === "function" && ctx.get("modelController")) return true;
  } catch {
    // 服务不存在或取用失败：视为没有目录来源。
  }
  return false;
}

/** 目录不可用（为空、抛错或宿主没有 llm）时返回 null，由调用方保留原值。 */
async function catalogFor(ctx: any): Promise<Catalog | null> {
  const catalog = await loadModelCatalog(ctx);
  return hasCatalog(catalog) ? catalog : null;
}

/** 截断到下拉上限，且当前值必须保留在选项里（用户已配置但不在目录中的值不能丢）。 */
function cappedValues(values: string[], current: string): string[] {
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || value.length === 0) continue;
    if (!result.includes(value)) result.push(value);
  }
  if (current && !result.includes(current)) result.push(current);
  if (result.length <= MAX_SELECT_OPTIONS) return result;
  const capped = result.slice(0, MAX_SELECT_OPTIONS);
  if (current && !capped.includes(current)) capped[capped.length - 1] = current;
  return capped;
}

function providerSelectOptions(catalog: Catalog, current: string): SelectOption[] {
  return cappedValues(catalog.groups.map((group) => group.id), current)
    .map((id) => ({ label: id, value: id }));
}

function modelSelectOptions(catalog: Catalog, provider: string, current: string): SelectOption[] {
  const models = catalog.groups.find((candidate) => candidate.id === provider)?.models ?? [];
  return cappedValues(models.map((model) => model.id), current).map((id) => {
    const name = models.find((model) => model.id === id)?.name;
    return { label: name && name !== id ? `${name} · ${id}` : id, value: id };
  });
}

function effortSelectOptions(efforts: string[], current: string): SelectOption[] {
  const trimmed = effortFromForm(current);
  const values: string[] = [];
  for (const effort of efforts) {
    // 哨兵值不是真实档位，避免与首项「默认（不指定）」重复。
    const value = effortFromForm(effort);
    if (value.length > 0 && !values.includes(value)) values.push(value);
  }
  if (trimmed.length > 0 && !values.includes(trimmed)) values.push(trimmed);
  const capped = values.slice(0, MAX_SELECT_OPTIONS - 1);
  if (trimmed.length > 0 && !capped.includes(trimmed)) {
    if (capped.length >= MAX_SELECT_OPTIONS - 1) capped.pop();
    capped.push(trimmed);
  }
  return [
    { label: EFFORT_DEFAULT_LABEL, value: EFFORT_DEFAULT_VALUE },
    ...capped.map((value) => ({ label: value, value })),
  ];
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

function routeControls(route: SkillRoute, catalog: Catalog | null, efforts: string[] = []): any {
  // 动态子树（stack.children = { $: "data.editControls" }）不会被 resolveBindings 二次解析，
  // 所以 select 的 options 必须直接携带解析好的数组，不能写 { $: "data.xxxOptions" } 绑定。
  const selectCatalog = hasCatalog(catalog) ? catalog : null;
  const provider = asText(route.provider);
  const model = asText(route.model);
  const effort = normalizeEffort(route.reasoningEffort);
  const providerOptions = selectCatalog ? providerSelectOptions(selectCatalog, provider) : [];
  const modelOptions = selectCatalog ? modelSelectOptions(selectCatalog, provider, model) : [];
  const effortOptions = effortSelectOptions(efforts, asText(route.reasoningEffort));
  return {
    type: "stack",
    children: [
      { type: "text", text: `技能：${asText(route.name, "当前路由")}`, tone: "muted" },
      ...(selectCatalog
        ? [
          // 只写 bind：App 2.3.3 对同时带 bind 与 value 的 select 构建失败（整块降级为「这部分无法显示」）。
          { type: "select", label: "Provider", bind: "data.edit.provider", options: providerOptions, onChange: "selectProvider" },
          { type: "select", label: "Model", bind: "data.edit.model", options: modelOptions, onChange: "selectModel" },
        ]
        : [
          { type: "textField", label: "Provider", bind: "data.edit.provider", value: provider },
          { type: "textField", label: "Model", bind: "data.edit.model", value: model },
        ]),
      {
        type: "number",
        label: "最大输出",
        bind: "data.edit.maxTokens",
        value: typeof route.maxTokens === "number" ? route.maxTokens : null,
        min: 1,
        step: 1,
        placeholder: MAX_TOKENS_PLACEHOLDER,
      },
      { type: "text", text: MAX_TOKENS_HINT, tone: "muted" },
      ...(selectCatalog
        ? [{ type: "select", label: "推理强度", bind: "data.edit.reasoningEffort", options: effortOptions }]
        : [{
          type: "textField",
          label: "推理强度",
          bind: "data.edit.reasoningEffort",
          value: effort,
          placeholder: "留空使用模型默认值",
        }]),
    ],
  };
}

type NewRouteSelectOptions = {
  providerOptions: SelectOption[];
  modelOptions: SelectOption[];
  effortOptions: SelectOption[];
};

function newRouteControls(catalog: Catalog | null, options: NewRouteSelectOptions): any[] {
  if (!hasCatalog(catalog)) {
    return [
      { type: "textField", label: "Provider", bind: "data.newProvider", value: "" },
      { type: "textField", label: "Model", bind: "data.newModel", value: "" },
    ];
  }
  return [
    { type: "select", label: "Provider", bind: "data.newProvider", options: options.providerOptions, onChange: "selectNewProvider" },
    { type: "select", label: "Model", bind: "data.newModel", options: options.modelOptions, onChange: "selectNewModel" },
    { type: "text", text: NEW_ROUTE_HINT, tone: "muted" },
    { type: "select", label: "推理强度", bind: "data.newReasoningEffort", options: options.effortOptions },
  ];
}

function routeEdit(route: SkillRoute | undefined): Record<string, unknown> {
  return {
    provider: asText(route?.provider),
    model: asText(route?.model),
    maxTokens: typeof route?.maxTokens === "number" ? route.maxTokens : null,
    reasoningEffort: asText(route?.reasoningEffort),
  };
}

/** 表单展示用的编辑草稿：有目录时推理强度用哨兵值，下拉才能选中「默认（不指定）」。 */
function routeEditForForm(route: SkillRoute | undefined, catalog: Catalog | null): Record<string, unknown> {
  return { ...routeEdit(route), reasoningEffort: effortForForm(catalog, route?.reasoningEffort) };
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

/** Provider / Model 下拉的 onChange 事件值（options 的 value）。 */
function selectedValueFromEvent(event: any): string {
  const value = event?.value;
  if (typeof value === "string") return value;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const candidate of [value.value, value.selected, value.provider, value.model]) {
      if (typeof candidate === "string") return candidate;
    }
  }
  return "";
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

/** onChange 事件里携带的整表单值（v2 形如 value.values["data.edit.model"]）。 */
function eventFormValues(event: any): Record<string, unknown> | undefined {
  const values = event?.value?.values;
  return values !== null && typeof values === "object" && !Array.isArray(values)
    ? values as Record<string, unknown>
    : undefined;
}

/** 编辑区当前草稿：优先取事件里的表单值，缺失时退回该路由的已存值。 */
function eventEditFrom(event: any, route: SkillRoute | undefined): Record<string, unknown> {
  const base = routeEdit(route);
  const values = eventFormValues(event);
  if (!values) return base;
  const pick = (field: string) => values[`data.edit.${field}`] ?? base[field];
  const storedMaxTokens = typeof base.maxTokens === "number" ? base.maxTokens : undefined;
  return {
    provider: asText(pick("provider")),
    model: asText(pick("model")),
    maxTokens: asMaxTokens(pick("maxTokens"), storedMaxTokens) ?? null,
    reasoningEffort: asText(pick("reasoningEffort")),
  };
}

function panelData(
  snapshot: ModelConfigSnapshot,
  catalog: Catalog | null = null,
  efforts: string[] = [],
): Record<string, unknown> {
  const first = snapshot.skills[0];
  const provider = asText(first?.provider);
  const model = asText(first?.model);
  const routeOptions = snapshot.skills.map((route, index) => ({
    label: `${asText(route.name, `路由 ${index + 1}`)} · ${asText(route.provider, "继承")}/${asText(route.model, "继承")}`,
    value: routeKey(index),
  }));
  const configured = new Set(snapshot.skills.map((route) => asText(route.name).trim()));
  const providerOptions = hasCatalog(catalog) ? providerSelectOptions(catalog, provider) : [];
  const modelOptions = hasCatalog(catalog) ? modelSelectOptions(catalog, provider, model) : [];
  const effortOptions = effortSelectOptions(efforts, asText(first?.reasoningEffort));
  const newProviderOptions = hasCatalog(catalog) ? providerSelectOptions(catalog, "") : [];
  const newModelOptions: SelectOption[] = [];
  const newEffortOptions = effortSelectOptions([], "");
  const data: Record<string, unknown> = {
    status: snapshot.status,
    tone: snapshot.status === "ready" ? "info" : snapshot.status === "unsupported" ? "warn" : "bad",
    message: snapshot.message,
    revision: snapshot.revision ?? -1,
    routeOptions,
    selectedRoute: routeOptions[0]?.value ?? "",
    editControls: routeControls(first ?? {}, catalog, efforts).children,
    edit: routeEditForForm(first, catalog),
    providerOptions,
    modelOptions,
    effortOptions,
    newControls: newRouteControls(catalog, {
      providerOptions: newProviderOptions,
      modelOptions: newModelOptions,
      effortOptions: newEffortOptions,
    }),
    newProviderOptions,
    newModelOptions,
    newEffortOptions,
    roleOptions: [
      { label: "不新增角色路由", value: ROLE_ROUTE_NONE },
      ...roleRouteCandidates().filter(({ value }) => !configured.has(value)),
    ],
    // 与 roleOptions 首项哨兵一致：空串不是合法选项，App 会跳过空值选项。
    selectedRole: ROLE_ROUTE_NONE,
    newProvider: "",
    newModel: "",
    newReasoningEffort: effortForForm(catalog, ""),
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
          { type: "stack", children: { $: "data.newControls" } },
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
      // 下拉里选「默认（不指定）」提交的是哨兵值，保存前映射回空串。
      reasoningEffort: typeof draft?.reasoningEffort === "string"
        ? effortFromForm(draft.reasoningEffort)
        : asText(route.reasoningEffort),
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
    // 目录服务可能挂在 inject 后的子 ctx 或父 ctx 上，逐个安全取用，取不到就回退手输。
    const catalogCtx = {
      get llm(): any {
        for (const source of [child, ctx]) {
          try {
            const llm = source?.llm;
            if (llm) return llm;
          } catch {
            // 该来源不可用，换下一个。
          }
        }
        return undefined;
      },
      get(name: string): any {
        for (const source of [child, ctx]) {
          try {
            if (typeof source?.get === "function") {
              const service = source.get(name);
              if (service) return service;
            }
          } catch {
            // 该来源不可用，换下一个。
          }
        }
        return undefined;
      },
    };
    // 最近一次加载的模型目录与已解析的推理强度档位：供同步 action（如 selectRoute）复用。
    let catalogCache: Catalog | null = null;
    const effortCache = new Map<string, string[]>();
    /** 解析并缓存该 provider/model 的推理强度档位；任何异常都退化为空数组。 */
    const resolveAndCache = async (catalog: Catalog | null, provider: string, model: string): Promise<string[]> => {
      try {
        const efforts = await resolveEfforts(catalogCtx, catalog, provider, model, effortCache);
        if (efforts.length > 0 && provider && model) effortCache.set(`${provider}/${model}`, efforts);
        return efforts;
      } catch {
        return [];
      }
    };
    dshGo.panel(MODEL_CONFIG_PANEL_ID, {
      view: modelConfigView,
      // 首次读取就把模型目录带给视图；目录为空/抛错时回退手输，绝不抛错。
      data: (_scope: any, emit: (data: Record<string, unknown>) => void) => {
        if (!hasCatalogSource(catalogCtx)) {
          catalogCache = null;
          effortCache.clear();
          emit(panelData(read()));
          return () => {};
        }
        let cancelled = false;
        void (async () => {
          const snapshot = read();
          let catalog: Catalog | null = null;
          try {
            catalog = await catalogFor(catalogCtx);
          } catch {
            catalog = null;
          }
          if (cancelled) return;
          catalogCache = catalog;
          effortCache.clear();
          // 预热所有路由的推理强度档位，切路由时同步 patch 也能拿到选项。
          const targets = new Map<string, { provider: string; model: string }>();
          for (const route of snapshot.skills) {
            const provider = asText(route.provider);
            const model = asText(route.model);
            if (provider && model) targets.set(`${provider}/${model}`, { provider, model });
          }
          await Promise.all([...targets.values()].map(({ provider, model }) => resolveAndCache(catalog, provider, model)));
          if (cancelled) return;
          const first = snapshot.skills[0];
          const efforts = cachedEfforts(catalog, asText(first?.provider), asText(first?.model), effortCache);
          emit(panelData(snapshot, catalog, efforts));
        })();
        return () => {
          cancelled = true;
        };
      },
      actions: {
        reload() {
          return { type: "refresh", id: MODEL_CONFIG_PANEL_ID };
        },
        // 切换路由只替换编辑对象与选项，不回写 revision，保存仍按打开表单时的版本做冲突检测。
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
          const provider = asText(route?.provider);
          const model = asText(route?.model);
          // 复用首屏加载的目录与档位缓存；目录不可用时自动退回手输控件。
          const catalog = catalogCache;
          const efforts = cachedEfforts(catalog, provider, model, effortCache);
          const newProviderOptions = hasCatalog(catalog) ? providerSelectOptions(catalog, "") : [];
          const newModelOptions: SelectOption[] = [];
          const newEffortOptions = effortSelectOptions([], "");
          return {
            type: "patch",
            id: MODEL_CONFIG_PANEL_ID,
            data: {
              selectedRoute: routeKey(index),
              editControls: routeControls(route ?? {}, catalog, efforts).children,
              edit: routeEditForForm(route, catalog),
              providerOptions: hasCatalog(catalog) ? providerSelectOptions(catalog, provider) : [],
              modelOptions: hasCatalog(catalog) ? modelSelectOptions(catalog, provider, model) : [],
              effortOptions: effortSelectOptions(efforts, asText(route?.reasoningEffort)),
              newControls: newRouteControls(catalog, {
                providerOptions: newProviderOptions,
                modelOptions: newModelOptions,
                effortOptions: newEffortOptions,
              }),
              newProviderOptions,
              newEffortOptions,
            },
          };
        },
        // Provider 变更：更新编辑区 provider，必要时收敛到该 Provider 的首个模型，并刷新选项。
        async selectProvider(_scope: any, event: any) {
          const snapshot = read();
          const selectedRoute = submittedSelectedRoute(event?.value);
          const selectedIndex = selectedRouteIndex(snapshot, selectedRoute);
          const route = selectedIndex >= 0 ? snapshot.skills[selectedIndex] : snapshot.skills[0];
          const edit = eventEditFrom(event, route);
          const provider = selectedValueFromEvent(event);
          const catalog = await catalogFor(catalogCtx);
          if (!catalog || !provider) return { type: "patch", id: MODEL_CONFIG_PANEL_ID, data: {} };
          const nextEdit: ReturnType<typeof eventEditFrom> = { ...edit, provider, model: pickModel(catalog, provider, asText(edit.model)) };
          catalogCache = catalog;
          const efforts = await resolveAndCache(catalog, provider, asText(nextEdit.model));
          return {
            type: "patch",
            id: MODEL_CONFIG_PANEL_ID,
            data: {
              edit: { ...nextEdit, reasoningEffort: effortForForm(catalog, nextEdit.reasoningEffort) },
              editControls: routeControls({ ...route, ...nextEdit }, catalog, efforts).children,
              providerOptions: providerSelectOptions(catalog, provider),
              modelOptions: modelSelectOptions(catalog, provider, asText(nextEdit.model)),
              effortOptions: effortSelectOptions(efforts, asText(nextEdit.reasoningEffort)),
            },
          };
        },
        // Model 变更：更新 edit.model，并按该模型 efforts 刷新推理强度选项。
        async selectModel(_scope: any, event: any) {
          const snapshot = read();
          const selectedRoute = submittedSelectedRoute(event?.value);
          const selectedIndex = selectedRouteIndex(snapshot, selectedRoute);
          const route = selectedIndex >= 0 ? snapshot.skills[selectedIndex] : snapshot.skills[0];
          const edit = eventEditFrom(event, route);
          const model = selectedValueFromEvent(event);
          const catalog = await catalogFor(catalogCtx);
          if (!catalog || !model) return { type: "patch", id: MODEL_CONFIG_PANEL_ID, data: {} };
          const nextEdit: ReturnType<typeof eventEditFrom> = { ...edit, model };
          const provider = asText(nextEdit.provider);
          catalogCache = catalog;
          const efforts = await resolveAndCache(catalog, provider, model);
          return {
            type: "patch",
            id: MODEL_CONFIG_PANEL_ID,
            data: {
              edit: { ...nextEdit, reasoningEffort: effortForForm(catalog, nextEdit.reasoningEffort) },
              editControls: routeControls({ ...route, ...nextEdit }, catalog, efforts).children,
              modelOptions: modelSelectOptions(catalog, provider, model),
              effortOptions: effortSelectOptions(efforts, asText(nextEdit.reasoningEffort)),
            },
          };
        },
        // 新增角色表单的 Provider 联动：同步 newProvider，并刷新 newModelOptions。
        async selectNewProvider(_scope: any, event: any) {
          const catalog = await catalogFor(catalogCtx);
          const provider = selectedValueFromEvent(event);
          if (!catalog || !provider) return { type: "patch", id: MODEL_CONFIG_PANEL_ID, data: {} };
          catalogCache = catalog;
          const values = eventFormValues(event);
          const currentModel = asText(values?.["data.newModel"]);
          const model = pickModel(catalog, provider, currentModel);
          const currentEffort = asText(values?.["data.newReasoningEffort"]);
          const efforts = await resolveAndCache(catalog, provider, model);
          const newProviderOptions = providerSelectOptions(catalog, provider);
          const newModelOptions = modelSelectOptions(catalog, provider, model);
          const newEffortOptions = effortSelectOptions(efforts, currentEffort);
          return {
            type: "patch",
            id: MODEL_CONFIG_PANEL_ID,
            data: {
              newProvider: provider,
              newModel: model,
              newControls: newRouteControls(catalog, {
                providerOptions: newProviderOptions,
                modelOptions: newModelOptions,
                effortOptions: newEffortOptions,
              }),
              newProviderOptions,
              newModelOptions,
              newEffortOptions,
            },
          };
        },
        // 新增角色表单的 Model 联动：同步 newModel，并按该模型刷新 newModelOptions。
        async selectNewModel(_scope: any, event: any) {
          const catalog = await catalogFor(catalogCtx);
          const model = selectedValueFromEvent(event);
          if (!catalog || !model) return { type: "patch", id: MODEL_CONFIG_PANEL_ID, data: {} };
          catalogCache = catalog;
          const values = eventFormValues(event);
          const provider = asText(values?.["data.newProvider"]);
          const currentEffort = asText(values?.["data.newReasoningEffort"]);
          const efforts = await resolveAndCache(catalog, provider, model);
          const newProviderOptions = hasCatalog(catalog) ? providerSelectOptions(catalog, "") : [];
          const newModelOptions = modelSelectOptions(catalog, provider, model);
          const newEffortOptions = effortSelectOptions(efforts, currentEffort);
          return {
            type: "patch",
            id: MODEL_CONFIG_PANEL_ID,
            data: {
              newModel: model,
              newControls: newRouteControls(catalog, {
                providerOptions: newProviderOptions,
                modelOptions: newModelOptions,
                effortOptions: newEffortOptions,
              }),
              newModelOptions,
              newEffortOptions,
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
