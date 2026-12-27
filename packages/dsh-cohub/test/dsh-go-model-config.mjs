import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  modelConfigView,
  readModelConfigSnapshot,
  registerModelConfigPanel,
  roleRouteCandidates,
} from "../src/dsh-go-model-config.ts";

// 本机装有 dsh-go 官方 kit 时，用它的真实 panel budget 校验；没有 kit 时仍按同样的 120 节点 / 32 字段上限计数。
let checkView;
try {
  ({ checkView } = await import(pathToFileURL(join(homedir(), ".dsh", "skills", "dsh-go-plugin", "kit", "lib", "view-check.js")).href));
} catch {
  checkView = undefined;
}

let revision = 7;
let mutateError;
const writes = [];
const settings = {
  writable: true,
  describe() {
    return [{
      ns: "cohub",
      revision,
      value: {
        skills: [{
          name: "co-fixer",
          provider: "deepseek-official",
          model: "deepseek-v4",
          maxTokens: 2048,
          reasoningEffort: "high",
          outputContract: "strict",
        }],
      },
    }];
  },
  async mutate(...args) {
    if (mutateError) throw mutateError;
    writes.push(args);
  },
};

const snapshot = readModelConfigSnapshot(settings);
assert.equal(snapshot.status, "ready");
assert.equal(snapshot.revision, 7);
assert.equal(snapshot.skills[0].outputContract, "strict");

const view = modelConfigView();
assert.equal(view.type, "stack");
assert.equal(view.children[2].type, "form");
assert.deepEqual(view.children[2].submit, { id: "save", args: { revision: { $: "data.revision" } } });
assert.equal(view.children[3].type, "form");
assert.deepEqual(view.children[3].submit, { id: "save", args: { revision: { $: "data.revision" } } });

assert.equal(readModelConfigSnapshot(undefined).status, "unsupported");
assert.equal(readModelConfigSnapshot({ describe: () => [] }).status, "unsupported");
assert.equal(readModelConfigSnapshot({ describe: settings.describe }).status, "unsupported");
assert.equal(readModelConfigSnapshot({ ...settings, describe: () => { throw new Error("unavailable"); } }).status, "unsupported");
settings.writable = false;
assert.equal(readModelConfigSnapshot(settings).writable, false);
settings.writable = true;

let panel;
let currentSettings = settings;
let settingsReads = 0;
const ctx = {
  get(name) {
    assert.equal(name, "settings");
    settingsReads++;
    return currentSettings;
  },
  inject(names, callback) {
    assert.deepEqual(names, ["dshGo"]);
    callback({ dshGo: { panel(id, definition) {
      assert.equal(id, "model-config");
      panel = definition;
    } } });
  },
};
registerModelConfigPanel(ctx);
assert.equal(settingsReads, 1);
assert.equal(panel.view, modelConfigView);
let data;
const dispose = panel.data({}, (value) => { data = value; });
assert.equal(data.revision, 7);
assert.equal(data.edit.model, "deepseek-v4");
assert.equal(data.tone, "info");
dispose();

const draft = { revision: data.revision, route0: { provider: "other", model: "new-model", maxTokens: "4096", reasoningEffort: "low" } };
const saved = await panel.actions.save({}, { value: draft });
assert.deepEqual(saved, [{ type: "refresh", id: "model-config" }, { type: "toast", text: "模型路由已保存。" }]);
assert.deepEqual(writes, [["cohub", [{ op: "set", path: ["skills"], value: [{
  name: "co-fixer", provider: "other", model: "new-model", maxTokens: 4096,
  reasoningEffort: "low", outputContract: "strict",
}] }], 7]]);

// v2 编辑表单只提交当前选中路由的 data.edit.<field>。
const savedV2 = await panel.actions.save({}, { value: { revision: 7, values: {
  "data.selectedRoute": "route0",
  "data.edit.provider": "v2-provider",
  "data.edit.model": "v2-model",
  "data.edit.maxTokens": 3072,
  "data.edit.reasoningEffort": "medium",
} } });
assert.deepEqual(savedV2, [{ type: "refresh", id: "model-config" }, { type: "toast", text: "模型路由已保存。" }]);
assert.deepEqual(writes[1], ["cohub", [{ op: "set", path: ["skills"], value: [{
  name: "co-fixer", provider: "v2-provider", model: "v2-model", maxTokens: 3072,
  reasoningEffort: "medium", outputContract: "strict",
}] }], 7]);

// 未提交 maxTokens（空值）时保留原路由的 maxTokens，而不是清空。
const savedPreserve = await panel.actions.save({}, { value: { revision: 7, values: {
  "data.selectedRoute": "route0",
  "data.edit.provider": "v2-provider",
  "data.edit.model": "v2-model",
  "data.edit.maxTokens": "",
  "data.edit.reasoningEffort": "medium",
} } });
assert.deepEqual(savedPreserve, [{ type: "refresh", id: "model-config" }, { type: "toast", text: "模型路由已保存。" }]);
assert.equal(writes[2][1][0].value[0].maxTokens, 2048);

// 用户读取后发生的并发更新，必须在 mutate 前拒绝，不能借最新 revision 覆盖它。
revision = 8;
const stale = await panel.actions.save({}, { value: draft });
assert.equal(stale.type, "patch");
assert.equal(stale.data.status, "conflict");
assert.match(stale.data.message, /未保存/);
assert.equal(writes.length, 3);

// describe 与 mutate 之间发生的并发更新由 SettingsForms 的 CAS 拒绝。
mutateError = Object.assign(new Error("changed"), { code: "SETTINGS_CONFLICT" });
assert.equal((await panel.actions.save({}, { value: { ...draft, revision: 8 } })).data.status, "conflict");
mutateError = new Error("disk unavailable");
assert.match((await panel.actions.save({}, { value: { ...draft, revision: 8 } })).data.message, /保存失败/);
mutateError = undefined;
assert.match((await panel.actions.save({}, { value: { route0: draft.route0 } })).data.message, /缺少表单版本/);
settings.writable = false;
assert.equal((await panel.actions.save({}, { value: { ...draft, revision: 8 } })).data.status, "error");
assert.equal(writes.length, 3);
assert.deepEqual(panel.actions.reload(), { type: "refresh", id: "model-config" });

currentSettings = undefined;
registerModelConfigPanel(ctx);
panel.data({}, (value) => { data = value; });
assert.equal(data.status, "unsupported");
assert.equal((await panel.actions.save({}, { value: draft })).data.status, "unsupported");
assert.equal(writes.length, 3);
assert.doesNotThrow(() => registerModelConfigPanel({ inject() {} }));

// 空 skills 也能选择内置角色新增路由；此时没有既有路由可编辑。
const emptyWrites = [];
currentSettings = {
  writable: true,
  describe: () => [{ ns: "cohub", revision: 0, value: { skills: [] } }],
  mutate: async (...args) => { emptyWrites.push(args); },
};
registerModelConfigPanel(ctx);
panel.data({}, (value) => { data = value; });
assert.equal(data.status, "ready");
assert.deepEqual(data.routeOptions, []);
assert.equal(data.selectedRoute, "");
assert.equal(data.roleOptions[0].label, "不新增角色路由");
assert.equal(data.roleOptions.length, 1 + roleRouteCandidates().length);
assert.ok(data.roleOptions.some(({ value }) => value === "co-fixer"));
await panel.actions.save({}, { value: { revision: 0, values: {
  "data.selectedRole": "co-fixer", "data.newProvider": "deepseek-official", "data.newModel": "deepseek-v4",
} } });
assert.equal(emptyWrites.length, 1);
assert.deepEqual(emptyWrites[0], ["cohub", [{ op: "set", path: ["skills"], value: [{
  name: "co-fixer", provider: "deepseek-official", model: "deepseek-v4",
}] }], 0]);
// 空 skills 时编辑表单提交的 data.edit.* 不能凭空造出一条路由。
await panel.actions.save({}, { value: { revision: 0, values: {
  "data.selectedRoute": "",
  "data.edit.provider": "ghost-provider",
  "data.edit.model": "ghost-model",
  "data.edit.maxTokens": 512,
  "data.edit.reasoningEffort": "low",
} } });
assert.equal(emptyWrites.length, 2);
assert.deepEqual(emptyWrites[1][1][0].value, []);

const inputTypes = new Set(["textField", "number", "select"]);
function resolveView(value, viewData) {
  if (Array.isArray(value)) return value.map((item) => resolveView(item, viewData));
  if (!value || typeof value !== "object") return value;
  if (typeof value.$ === "string") {
    return resolveView(value.$.split(".").slice(1).reduce((item, key) => item?.[key], viewData), viewData);
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveView(item, viewData)]));
}
function measureModelConfigView(viewData) {
  const resolved = resolveView(modelConfigView(), viewData);
  const forms = [];
  let nodes = 0;
  function walk(node) {
    assert.ok(node && typeof node === "object" && typeof node.type === "string");
    nodes++;
    let inputs = inputTypes.has(node.type) ? 1 : 0;
    if (node.children !== undefined) {
      assert.ok(Array.isArray(node.children), `${node.type}.children 必须是数组`);
      for (const child of node.children) inputs += walk(child);
    }
    if (node.type === "form") forms.push(inputs);
    return inputs;
  }
  walk(resolved);
  let kitComponents;
  let kitBytes;
  if (checkView) {
    const result = checkView(modelConfigView(), { budget: "panel", data: viewData, lang: "zh" });
    assert.ok(result.ok, `kit panel check failed: ${JSON.stringify(result.issues)}`);
    assert.ok(result.components <= 120, `kit panel nodes: ${result.components}`);
    assert.ok(result.bytes <= 32768, `kit panel bytes: ${result.bytes}`);
    assert.deepEqual(result.issues.filter(({ kind }) => kind === "broken"), []);
    kitComponents = result.components;
    kitBytes = result.bytes;
  }
  return { forms, nodes, kitComponents, kitBytes };
}
function makeRoutes(count) {
  return Array.from({ length: count }, (_, index) => ({
    name: index === 0 ? "co-fixer" : `custom-role-${index}`,
    provider: `provider-${index}`, model: `model-${index}`,
    maxTokens: 1024 + index, reasoningEffort: index % 2 === 0 ? "high" : "low",
    outputContract: `contract-${index}`,
  }));
}
function assertOnlySelectedRouteChanged(before, after, selectedIndex, expected) {
  assert.equal(after.length, before.length);
  before.forEach((route, index) => {
    if (index === selectedIndex) {
      assert.deepEqual(after[index], { ...route, ...expected });
      assert.equal(after[index].outputContract, route.outputContract);
    } else {
      assert.deepEqual(after[index], route);
    }
  });
}

// 空路由时也只渲染一个编辑表单和一个新增表单，控件数不随路由数变化。
const emptyMeasured = measureModelConfigView(data);
assert.equal(emptyMeasured.forms.length, 2);
assert.deepEqual(emptyMeasured.forms, [5, 3]);
assert.ok(emptyMeasured.forms.every((count) => count <= 32));
assert.ok(emptyMeasured.nodes <= 120, `view nodes: ${emptyMeasured.nodes}`);
console.log(`routes=0 forms=${emptyMeasured.forms.join(",")} nodes=${emptyMeasured.nodes} kitComponents=${emptyMeasured.kitComponents} kitBytes=${emptyMeasured.kitBytes}`);

// 8 条和 18 条路由都只渲染一个编辑表单和一个新增表单，不能按路由数堆积控件。
for (const routeCount of [8, 18]) {
  const routes = makeRoutes(routeCount);
  const routeWrites = [];
  currentSettings = {
    writable: true,
    describe: () => [{ ns: "cohub", revision: routeCount, value: { skills: routes } }],
    mutate: async (...args) => { routeWrites.push(args); },
  };
  registerModelConfigPanel(ctx);
  panel.data({}, (value) => { data = value; });
  assert.equal(data.routeOptions.length, routeCount);
  assert.ok(!data.roleOptions.some(({ value }) => value === "co-fixer"), "已配置角色不应出现在新增候选里");
  const { forms, nodes, kitComponents, kitBytes } = measureModelConfigView(data);
  assert.equal(forms.length, 2);
  assert.deepEqual(forms, [5, 3]);
  assert.ok(forms.every((count) => count <= 32), `form input controls: ${forms}`);
  assert.ok(nodes <= 120, `view nodes: ${nodes}`);

  // 选中一条路由保存，只能改这一条；其余路由及 outputContract 必须原样保留。
  const selectedIndex = routeCount - 1;
  const savedSelected = await panel.actions.save({}, { value: { revision: routeCount, values: {
    "data.selectedRoute": `route${selectedIndex}`,
    "data.edit.provider": `selected-provider-${routeCount}`,
    "data.edit.model": `selected-model-${routeCount}`,
    "data.edit.maxTokens": 4096,
    "data.edit.reasoningEffort": "low",
  } } });
  assert.deepEqual(savedSelected, [{ type: "refresh", id: "model-config" }, { type: "toast", text: "模型路由已保存。" }]);
  assert.equal(routeWrites.length, 1);
  assert.equal(routeWrites[0][2], routeCount);
  assertOnlySelectedRouteChanged(routes, routeWrites[0][1][0].value, selectedIndex, {
    provider: `selected-provider-${routeCount}`,
    model: `selected-model-${routeCount}`,
    maxTokens: 4096,
    reasoningEffort: "low",
  });

  // 独立新增表单只追加一条路由，同样不能改动既有路由和 outputContract。
  await panel.actions.save({}, { value: { revision: routeCount, values: {
    "data.selectedRole": "co-writer", "data.newProvider": "new-provider", "data.newModel": "new-model",
  } } });
  assert.equal(routeWrites.length, 2);
  assert.equal(routeWrites[1][2], routeCount);
  const addedRoutes = routeWrites[1][1][0].value;
  assert.equal(addedRoutes.length, routeCount + 1);
  assert.deepEqual(addedRoutes.slice(0, routeCount), routes);
  assert.deepEqual(addedRoutes.at(-1), { name: "co-writer", provider: "new-provider", model: "new-model" });

  // 重复角色、无效角色与缺少模型信息都整次拒绝，不写回任何路由。
  for (const [label, values, pattern] of [
    ["重复角色", { "data.selectedRole": "co-fixer", "data.newProvider": "p", "data.newModel": "m" }, /已有路由/],
    ["无效角色", { "data.selectedRole": "not-a-role", "data.newProvider": "p", "data.newModel": "m" }, /有效的内置角色/],
    ["缺少模型信息", { "data.selectedRole": "co-editor", "data.newProvider": "", "data.newModel": "m" }, /Provider 和 Model/],
  ]) {
    const rejected = await panel.actions.save({}, { value: { revision: routeCount, values } });
    assert.equal(rejected.type, "patch", `${label} 应拒绝保存`);
    assert.equal(rejected.data.status, "error", `${label} 应报错`);
    assert.match(rejected.data.message, pattern);
  }
  assert.equal(routeWrites.length, 2, "被拒绝的提交不得调用 mutate");
  console.log(`routes=${routeCount} forms=${forms.join(",")} nodes=${nodes} kitComponents=${kitComponents} kitBytes=${kitBytes} kit=${Boolean(checkView)}`);
}
// 表单 select 的 onChange 必须真实刷新编辑对象：event.value.value -> actions.selectRoute -> patch。
// 若仍以第一条路由的 editControls/edit 保存，会把 A 的字段写进 B（A/B 错配）。
{
  const routes = [
    { name: "co-fixer", provider: "a-provider", model: "a-model", maxTokens: 1111, reasoningEffort: "high", outputContract: "strict" },
    { name: "custom-role-1", provider: "b-provider", model: "b-model", maxTokens: 2222, reasoningEffort: "low", outputContract: "b-contract" },
    { name: "custom-role-2", provider: "c-provider", model: "c-model", maxTokens: 3333, reasoningEffort: "medium", outputContract: "c-contract" },
  ];
  const live = { revision: 11, skills: structuredClone(routes) };
  const selectWrites = [];
  currentSettings = {
    writable: true,
    describe: () => [{ ns: "cohub", revision: live.revision, value: { skills: structuredClone(live.skills) } }],
    async mutate(ns, patches, revision) {
      assert.equal(ns, "cohub");
      assert.equal(revision, live.revision);
      assert.equal(patches.length, 1);
      assert.equal(patches[0].op, "set");
      assert.deepEqual(patches[0].path, ["skills"]);
      selectWrites.push({ ns, skills: structuredClone(patches[0].value), revision });
      live.skills = structuredClone(patches[0].value);
      live.revision += 1;
    },
  };
  registerModelConfigPanel(ctx);
  panel.data({}, (value) => { data = value; });
  assert.equal(data.revision, 11);
  assert.equal(data.selectedRoute, "route0");
  assert.equal(data.edit.provider, "a-provider");

  // schema 声明的 onChange 与注册 handler 必须同名；真实演练直接取注册 handler 的返回值。
  const routeSelect = view.children[2].children[0];
  assert.equal(routeSelect.type, "select");
  assert.equal(routeSelect.bind, "data.selectedRoute");
  assert.equal(routeSelect.onChange, "selectRoute");
  assert.equal(typeof panel.actions[routeSelect.onChange], "function");
  const patchB = panel.actions[routeSelect.onChange]({}, { value: { value: "route1" } });
  assert.equal(patchB.type, "patch");
  assert.equal(patchB.id, "model-config");
  assert.equal(patchB.data.selectedRoute, "route1");
  assert.deepEqual(patchB.data.edit, {
    provider: "b-provider", model: "b-model", maxTokens: 2222, reasoningEffort: "low",
  });
  assert.notEqual(patchB.data.edit.provider, data.edit.provider, "切换后不得沿用 A 的编辑值");
  const [routeLabel, providerField, modelField, maxTokensField, effortField] = patchB.data.editControls;
  assert.equal(routeLabel.text, "技能：custom-role-1");
  assert.deepEqual(providerField, { type: "textField", label: "Provider", bind: "data.edit.provider", value: "b-provider" });
  assert.deepEqual(modelField, { type: "textField", label: "Model", bind: "data.edit.model", value: "b-model" });
  assert.deepEqual(maxTokensField, { type: "number", label: "最大输出", bind: "data.edit.maxTokens", value: 2222, min: 1, step: 1 });
  assert.deepEqual(effortField, { type: "textField", label: "推理强度", bind: "data.edit.reasoningEffort", value: "low", placeholder: "留空使用模型默认值" });
  assert.equal(patchB.data.revision, undefined, "切换路由不得改写表单 revision");
  assert.equal(selectWrites.length, 0, "切换路由不得写回配置");
  // 未选择有效路由时只清空，不沿用旧值。
  assert.deepEqual(panel.actions.selectRoute({}, { value: { value: "bad" } }), { type: "patch", id: "model-config", data: {} });
  // 越界 route999 不能 clamp 到末项 C，也不得写回配置。
  const patchRoute999 = panel.actions.selectRoute({}, { value: { value: "route999" } });
  assert.deepEqual(patchRoute999, { type: "patch", id: "model-config", data: {} }, "越界 route999 不得生成指向末项 C 的 patch");
  assert.equal(selectWrites.length, 0, "越界选择不得调用 mutate");
  const rejectedRoute999 = await panel.actions.save({}, { value: { revision: data.revision, values: {
    "data.selectedRoute": "route999",
    "data.edit.provider": "route999-provider",
    "data.edit.model": "route999-model",
    "data.edit.maxTokens": 9999,
    "data.edit.reasoningEffort": "low",
  } } });
  assert.equal(rejectedRoute999.type, "patch");
  assert.equal(rejectedRoute999.data.status, "error");
  assert.match(rejectedRoute999.data.message, /路由/);
  assert.equal(selectWrites.length, 0, "越界 route999 保存不得调用 mutate");

  // 模拟宿主应用 patch 后提交表单：以 B 当前值保存，A / C 与 outputContract 原样不变。
  const formAfterSelect = { ...data, ...patchB.data };
  const savedB = await panel.actions.save({}, { value: { revision: formAfterSelect.revision, values: {
    "data.selectedRoute": formAfterSelect.selectedRoute,
    "data.edit.provider": formAfterSelect.edit.provider,
    "data.edit.model": formAfterSelect.edit.model,
    "data.edit.maxTokens": formAfterSelect.edit.maxTokens,
    "data.edit.reasoningEffort": formAfterSelect.edit.reasoningEffort,
  } } });
  assert.deepEqual(savedB, [{ type: "refresh", id: "model-config" }, { type: "toast", text: "模型路由已保存。" }]);
  assert.equal(selectWrites.length, 1);
  assert.equal(selectWrites[0].revision, 11);
  assert.deepEqual(selectWrites[0].skills, routes, "以 B 当前值保存不得改动 A/C 或 outputContract");
  assert.equal(selectWrites[0].skills[0].outputContract, "strict");
  assert.equal(selectWrites[0].skills[1].outputContract, "b-contract");

  // 保存后重新读取（revision=12）再次选中 B，只改 B.model：A / C 与其它字段都不变。
  panel.data({}, (value) => { data = value; });
  assert.equal(data.revision, 12);
  assert.equal(data.edit.provider, "a-provider", "重新读取后编辑对象仍从第一条路由初始化");
  const patchB2 = panel.actions.selectRoute({}, { value: { value: "route1" } });
  assert.equal(patchB2.data.selectedRoute, "route1");
  assert.equal(patchB2.data.edit.model, "b-model");
  const savedBModel = await panel.actions.save({}, { value: { revision: data.revision, values: {
    "data.selectedRoute": patchB2.data.selectedRoute,
    "data.edit.provider": patchB2.data.edit.provider,
    "data.edit.model": "b-model-updated",
    "data.edit.maxTokens": patchB2.data.edit.maxTokens,
    "data.edit.reasoningEffort": patchB2.data.edit.reasoningEffort,
  } } });
  assert.deepEqual(savedBModel, [{ type: "refresh", id: "model-config" }, { type: "toast", text: "模型路由已保存。" }]);
  assert.equal(selectWrites.length, 2);
  assert.equal(selectWrites[1].revision, 12);
  assertOnlySelectedRouteChanged(routes, selectWrites[1].skills, 1, { model: "b-model-updated" });
  assert.deepEqual(selectWrites[1].skills[1], { ...routes[1], model: "b-model-updated" });
  assert.equal(selectWrites[1].skills[0].outputContract, "strict");
  assert.equal(selectWrites[1].skills[1].outputContract, "b-contract");
  assert.equal(selectWrites[1].skills[2].outputContract, "c-contract");
  console.log("selectRoute onChange(event.value.value) -> patch B edit/editControls; save keeps A/C+outputContract; B.model-only edit leaves other routes untouched");
}
console.log("dsh-go model-config checks passed; empty-skills add, 8/18-route budgets, selected-route and add saves preserve other routes and outputContract");
