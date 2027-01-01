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
// 模型目录来源：默认 undefined = 宿主没有 llm，视图回退手输（既有用例都依赖该行为）。
let currentLlm;
let currentModelController;
let settingsReads = 0;
const ctx = {
  // registerModelConfigPanel 会从 inject 子 ctx 或父 ctx 上取 llm / modelController。
  get llm() {
    return currentLlm;
  },
  get(name) {
    if (name === "settings") {
      settingsReads++;
      return currentSettings;
    }
    if (name === "modelController") return currentModelController;
    assert.fail(`未预期的服务：${name}`);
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
  assert.equal(data.roleOptions[0].value, "none", "空串选项会被 App 跳过，「不新增角色」需用哨兵值");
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
  // 角色下拉的哨兵值保存时映射回空串：不新增路由，也不能被当成无效角色拒绝。
  {
    const savedNone = await panel.actions.save({}, { value: { revision: 0, values: {
      "data.selectedRole": data.roleOptions[0].value, "data.newProvider": "p1", "data.newModel": "m1",
    } } });
    assert.deepEqual(savedNone, [{ type: "refresh", id: "model-config" }, { type: "toast", text: "模型路由已保存。" }]);
    assert.equal(emptyWrites.length, 3);
    assert.deepEqual(emptyWrites[2][1][0].value, []);
  }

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
  const [routeLabel, providerField, modelField, maxTokensField, maxTokensHint, effortField] = patchB.data.editControls;
  assert.equal(routeLabel.text, "技能：custom-role-1");
  assert.deepEqual(providerField, { type: "textField", label: "Provider", bind: "data.edit.provider", value: "b-provider" });
  assert.deepEqual(modelField, { type: "textField", label: "Model", bind: "data.edit.model", value: "b-model" });
  assert.deepEqual(maxTokensField, { type: "number", label: "最大输出", bind: "data.edit.maxTokens", value: 2222, min: 1, step: 1, placeholder: "留空使用默认" });
  assert.match(maxTokensHint.text, /token/);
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
// ===== 模型目录联动：ctx.llm 提供 provider / model / 推理强度目录 =====
async function readPanelData() {
  let value;
  let resolve;
  const emitted = new Promise((settle) => { resolve = settle; });
  const off = panel.data({ scope: {} }, (next) => {
    value = next;
    resolve();
  });
  // data 回调允许异步（kit 的 feed.settled 会 await 它），这里两者都等。
  await Promise.race([emitted, new Promise((settle) => setTimeout(settle, 50))]);
  if (typeof off === "function") off();
  assert.ok(value, "panel.data 未输出数据");
  return value;
}

// 视图是否真的切成 select 取决于 data 回调是否把目录带给 panelData。
// 这类断言单独收集，以免源码 data 未接目录时中断后面的 actions 断言。
const catalogViewFailures = [];
function softCatalogAssert(label, run) {
  try {
    run();
  } catch (error) {
    catalogViewFailures.push({ label, message: error instanceof Error ? error.message : String(error) });
  }
}

{
  const providers = [{ id: "p1", name: "Provider One" }, { id: "p2", name: "Provider Two" }];
  const modelsByProvider = {
    p1: [
      { id: "m1", name: "Model One", reasoning: { efforts: ["low", "high"] } },
      { id: "m2" },
    ],
    p2: [{ id: "m3", name: "Model Three", reasoning: { efforts: ["low", "medium", "high"] } }],
  };
  const resolvedInfo = [];
  currentLlm = {
    listProviders: () => providers,
    async listModels(provider) { return modelsByProvider[provider] ?? []; },
    async resolveModelInfo(provider, model) {
      resolvedInfo.push(`${provider}/${model}`);
      return provider === "p1" && model === "m2" ? { reasoning: { efforts: ["minimal", "low"] } } : {};
    },
  };
  const route = { name: "co-fixer", provider: "p2", model: "m3", maxTokens: 2048, reasoningEffort: "high", outputContract: "strict" };
  const live = { revision: 21, skills: [structuredClone(route)] };
  const catalogWrites = [];
  currentSettings = {
    writable: true,
    describe: () => [{ ns: "cohub", revision: live.revision, value: { skills: structuredClone(live.skills) } }],
    async mutate(ns, patches, revision) {
      catalogWrites.push({ ns, revision, skills: structuredClone(patches[0].value) });
      live.skills = structuredClone(patches[0].value);
      live.revision += 1;
    },
  };
  registerModelConfigPanel(ctx);
  const catalogData = await readPanelData();
  assert.equal(catalogData.status, "ready");
  assert.equal(catalogData.revision, 21);
  assert.equal(catalogData.edit.provider, "p2");
  assert.equal(catalogData.edit.model, "m3");

  softCatalogAssert("data 视图 Provider/Model 为目录 select 并绑定 data.*Options", () => {
    const [, providerField, modelField] = catalogData.editControls;
    assert.equal(providerField.type, "select");
    assert.equal(providerField.bind, "data.edit.provider");
    // select 只能写 bind：同时写 value 会让 App 2.3.3 控件构建失败（整块降级为「这部分无法显示」）。
    assert.equal(providerField.value, undefined);
    // 动态子树不会被 App/kit 二次解析绑定，options 必须直接是解析好的数组。
    assert.deepEqual(providerField.options, [{ label: "p1", value: "p1" }, { label: "p2", value: "p2" }]);
    assert.equal(providerField.onChange, "selectProvider");
    assert.equal(typeof panel.actions[providerField.onChange], "function");
    assert.equal(modelField.type, "select");
    assert.equal(modelField.bind, "data.edit.model");
    assert.equal(modelField.value, undefined);
    assert.deepEqual(modelField.options, [{ label: "Model Three · m3", value: "m3" }]);
    assert.equal(modelField.onChange, "selectModel");
    assert.equal(typeof panel.actions[modelField.onChange], "function");
  });

  softCatalogAssert("data 视图推理强度为 select 并绑定 data.effortOptions", () => {
    const effortField = catalogData.editControls[5];
    assert.equal(effortField.type, "select");
    assert.equal(effortField.bind, "data.edit.reasoningEffort");
    assert.deepEqual(effortField.options, [
      { label: "默认（不指定）", value: "default" },
      { label: "low", value: "low" },
      { label: "medium", value: "medium" },
      { label: "high", value: "high" },
    ]);
  });

  softCatalogAssert("data 已输出目录选项（provider/model/新增表单）", () => {
    assert.deepEqual(catalogData.providerOptions, [{ label: "p1", value: "p1" }, { label: "p2", value: "p2" }]);
    assert.deepEqual(catalogData.modelOptions, [{ label: "Model Three · m3", value: "m3" }]);
    assert.deepEqual(catalogData.newProviderOptions, [{ label: "p1", value: "p1" }, { label: "p2", value: "p2" }]);
    const [newProviderField, newModelField] = catalogData.newControls;
    assert.equal(newProviderField.type, "select");
    assert.equal(newProviderField.bind, "data.newProvider");
    assert.deepEqual(newProviderField.options, [{ label: "p1", value: "p1" }, { label: "p2", value: "p2" }]);
    assert.equal(newProviderField.onChange, "selectNewProvider");
    assert.equal(newModelField.type, "select");
    assert.equal(newModelField.bind, "data.newModel");
    assert.deepEqual(newModelField.options, []);
    assert.equal(newModelField.onChange, "selectNewModel");
    assert.deepEqual(catalogData.newControls[3].options, [{ label: "默认（不指定）", value: "default" }]);
    assert.equal(typeof panel.actions.selectNewProvider, "function");
    assert.equal(typeof panel.actions.selectNewModel, "function");
  });

  softCatalogAssert("data.effortOptions 首项为默认哨兵值且含当前模型档位", () => {
    // 空串选项会被 App 跳过，默认项用哨兵值承载（保存前映射回空串）。
    assert.equal(catalogData.effortOptions[0].value, "default");
    assert.match(catalogData.effortOptions[0].label, /默认/);
    assert.deepEqual(catalogData.effortOptions.slice(1), [
      { label: "low", value: "low" },
      { label: "medium", value: "medium" },
      { label: "high", value: "high" },
    ]);
  });

  // 根因回归：select 同时写 bind 与 value 会让 App 2.3.3 构建失败并降级为「这部分无法显示」。
  softCatalogAssert("解析后的目录视图：每个 select 都只写 bind，不得同时写 value", () => {
    const selects = [];
    const walk = (node) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== "object") return;
      if (node.type === "select") selects.push(node);
      walk(node.children);
    };
    walk(resolveView(modelConfigView(), catalogData));
    assert.equal(selects.length, 8, "目录视图应有 8 个 select（路由 / 角色 / 编辑 3 个 / 新增 3 个）");
    for (const node of selects) {
      assert.equal(typeof node.bind, "string", `select「${node.label}」缺少 bind`);
      assert.equal(node.value, undefined, `select「${node.label}」同时写了 bind 与 value`);
    }
  });

  // 根因回归：动态子树 stack.children = { $: "data.editControls" } 不会被 resolveBindings 二次解析，
  // select 的 options 若写成 { $: "data.xxxOptions" } 会保持为 map → !Array.isArray(options) → 整块 broken。
  softCatalogAssert("带目录数据时 kit panel 校验零 broken、零 placeholder", () => {
    if (!checkView) return;
    const result = checkView(modelConfigView(), { budget: "panel", data: catalogData, lang: "zh" });
    const broken = result.issues.filter(({ kind }) => kind === "broken");
    assert.equal(broken.length, 0, `目录视图不得有 broken 节点：${JSON.stringify(broken)}`);
    assert.equal(result.placeholders, 0, "目录视图不得有 placeholder 节点");
    assert.ok(result.ok, `kit panel check failed: ${JSON.stringify(result.issues)}`);
    assert.ok(result.components <= 120, `kit panel nodes: ${result.components}`);
    assert.ok(result.bytes <= 32768, `kit panel bytes: ${result.bytes}`);
  });

  softCatalogAssert("动态子树（editControls / newControls）内不残留 { $: ... } 绑定", () => {
    const hasBinding = (value) => {
      if (Array.isArray(value)) return value.some(hasBinding);
      if (!value || typeof value !== "object") return false;
      if (typeof value.$ === "string") return true;
      return Object.values(value).some(hasBinding);
    };
    assert.equal(hasBinding(catalogData.editControls), false, "editControls 内仍有绑定对象");
    assert.equal(hasBinding(catalogData.newControls), false, "newControls 内仍有绑定对象");
  });

  // Provider 联动：p2 -> p1，原 model 不在 p1 目录时收敛到 p1 首个模型。
  const patchP1 = await panel.actions.selectProvider({}, { value: { value: "p1" } });
  assert.equal(patchP1.type, "patch");
  assert.equal(patchP1.id, "model-config");
  assert.equal(patchP1.data.edit.provider, "p1");
  assert.equal(patchP1.data.edit.model, "m1", "原 model 不在新 Provider 目录时应改为首个模型");
  assert.equal(patchP1.data.edit.maxTokens, 2048, "联动不得丢 maxTokens");
  assert.deepEqual(patchP1.data.providerOptions, [{ label: "p1", value: "p1" }, { label: "p2", value: "p2" }]);
  assert.deepEqual(patchP1.data.modelOptions, [
    { label: "Model One · m1", value: "m1" },
    { label: "m2", value: "m2" },
  ]);
  assert.deepEqual(patchP1.data.effortOptions, [
    { label: "默认（不指定）", value: "default" },
    { label: "low", value: "low" },
    { label: "high", value: "high" },
  ], "推理强度选项应随 Provider/模型改为 m1 的档位");
  assert.equal(patchP1.data.editControls[1].type, "select");
  assert.equal(patchP1.data.editControls[2].bind, "data.edit.model");
  assert.equal(patchP1.data.editControls[2].value, undefined, "select 不得同时写 bind 与 value");
  assert.equal(patchP1.data.edit.model, "m1");
  assert.equal(patchP1.data.revision, undefined, "联动不得改写表单 revision");
  assert.equal(catalogWrites.length, 0, "联动不得写回配置");

  // 目录里没有该 Provider 时不猜模型，保留原值，但仍把当前值留在选项里。
  const patchP9 = await panel.actions.selectProvider({}, { value: { value: "p9", values: {
    "data.edit.provider": "p1", "data.edit.model": "m2",
  } } });
  assert.equal(patchP9.data.edit.provider, "p9");
  assert.equal(patchP9.data.edit.model, "m2", "目录无该 Provider 条目时保持原模型");
  assert.deepEqual(patchP9.data.providerOptions.map((option) => option.value), ["p1", "p2", "p9"]);
  assert.deepEqual(patchP9.data.modelOptions, [{ label: "m2", value: "m2" }]);

  // Model 联动：m2 在目录里没有 efforts，回退 llm.resolveModelInfo；
  // 当前值 high 不在档位里时也必须追加到选项，不能把它静默丢掉。
  const patchM2 = await panel.actions.selectModel({}, { value: {
    value: "m2",
    values: {
      "data.edit.provider": "p1", "data.edit.model": "m3",
      "data.edit.maxTokens": "4096", "data.edit.reasoningEffort": "high",
    },
  } });
  assert.equal(patchM2.data.edit.model, "m2");
  assert.equal(patchM2.data.edit.provider, "p1");
  assert.equal(patchM2.data.edit.maxTokens, 4096);
  assert.equal(patchM2.data.edit.reasoningEffort, "high");
  assert.ok(resolvedInfo.includes("p1/m2"), "目录缺 efforts 时应询问 resolveModelInfo");
  assert.deepEqual(patchM2.data.effortOptions, [
    { label: "默认（不指定）", value: "default" },
    { label: "minimal", value: "minimal" },
    { label: "low", value: "low" },
    { label: "high", value: "high" },
  ], "effortOptions 应按新模型 efforts 变化并保留当前值");
  assert.deepEqual(patchM2.data.modelOptions, [
    { label: "Model One · m1", value: "m1" },
    { label: "m2", value: "m2" },
  ]);
  assert.equal(patchM2.data.editControls[5].type, "select");
  assert.equal(patchM2.data.revision, undefined);
  assert.equal(catalogWrites.length, 0);

  // 新增表单联动：Provider 变化时 newModel 收敛并按该 Provider 刷新选项。
  const patchNewProvider = await panel.actions.selectNewProvider({}, { value: { value: "p2", values: {
    "data.newProvider": "p1", "data.newModel": "m1",
  } } });
  assert.equal(patchNewProvider.data.newProvider, "p2");
  assert.equal(patchNewProvider.data.newModel, "m3", "新表单 Model 收敛到新 Provider 首个模型");
  assert.deepEqual(patchNewProvider.data.newProviderOptions, [{ label: "p1", value: "p1" }, { label: "p2", value: "p2" }]);
  assert.deepEqual(patchNewProvider.data.newModelOptions, [{ label: "Model Three · m3", value: "m3" }]);

  const patchNewModel = await panel.actions.selectNewModel({}, { value: { value: "m1", values: {
    "data.newProvider": "p1", "data.newModel": "m3",
  } } });
  assert.equal(patchNewModel.data.newModel, "m1");
  assert.deepEqual(patchNewModel.data.newModelOptions, [
    { label: "Model One · m1", value: "m1" },
    { label: "m2", value: "m2" },
  ]);
  assert.equal(catalogWrites.length, 0, "新增表单联动不得写回配置");

  // 联动后的编辑值要能正常保存：只改这一条路由，其它字段与 outputContract 原样保留。
  const savedCatalog = await panel.actions.save({}, { value: { revision: 21, values: {
    "data.selectedRoute": "route0",
    "data.edit.provider": patchP1.data.edit.provider,
    "data.edit.model": patchP1.data.edit.model,
    "data.edit.maxTokens": patchP1.data.edit.maxTokens,
    "data.edit.reasoningEffort": patchP1.data.edit.reasoningEffort,
  } } });
  assert.deepEqual(savedCatalog, [{ type: "refresh", id: "model-config" }, { type: "toast", text: "模型路由已保存。" }]);
  assert.equal(catalogWrites.length, 1);
  assert.deepEqual(catalogWrites[0].skills, [{ ...route, provider: "p1", model: "m1", reasoningEffort: "high" }]);

  // 目录不可用（抛错 / 返回空 / 宿主没有 llm）时视图回退手输，且联动不写回配置。
  for (const [label, broken] of [
    ["listProviders 抛错", { listProviders() { throw new Error("no llm"); } }],
    ["listProviders 返回空", { listProviders: () => [] }],
    ["宿主没有 llm", undefined],
  ]) {
    currentLlm = broken;
    const fallback = await readPanelData();
    assert.equal(fallback.status, "ready", label);
    assert.deepEqual(
      fallback.editControls.map((node) => node.type),
      ["text", "textField", "textField", "number", "text", "textField"],
      `${label}：视图应回退 textField`,
    );
    assert.deepEqual(fallback.providerOptions, [], label);
    assert.deepEqual(fallback.modelOptions, [], label);
    assert.deepEqual(fallback.newControls.map((node) => node.type), ["textField", "textField"], label);
    assert.equal(fallback.editControls[3].placeholder, "留空使用默认", `${label}：placeholder 含默认值`);
    assert.match(fallback.editControls[4].text, /token/, `${label}：muted 说明 maxTokens 用途`);
    assert.equal(fallback.editControls[5].placeholder, "留空使用模型默认值", label);
    assert.deepEqual((await panel.actions.selectProvider({}, { value: { value: "p1" } })).data, {}, label);
    assert.deepEqual((await panel.actions.selectModel({}, { value: { value: "m1" } })).data, {}, label);
    assert.deepEqual((await panel.actions.selectNewProvider({}, { value: { value: "p1" } })).data, {}, label);
    assert.deepEqual((await panel.actions.selectNewModel({}, { value: { value: "m1" } })).data, {}, label);
    assert.equal(catalogWrites.length, 1, `${label}：联动不得写回配置`);
  }
  currentLlm = undefined;

  // 哨兵值回归：下拉里选「默认（不指定）」提交的是哨兵值，保存必须映射回空串，不能把哨兵写进配置。
  {
    const effortDefaultValue = catalogData.effortOptions[0].value;
    assert.equal(effortDefaultValue, "default", "默认项必须是哨兵值，空串选项会被 App 跳过");
    const beforeEdit = await readPanelData();
    const savedEffortDefault = await panel.actions.save({}, { value: { revision: beforeEdit.revision, values: {
      "data.selectedRoute": "route0",
      "data.edit.provider": "p1",
      "data.edit.model": "m1",
      "data.edit.maxTokens": 2048,
      "data.edit.reasoningEffort": effortDefaultValue,
    } } });
    assert.deepEqual(savedEffortDefault, [{ type: "refresh", id: "model-config" }, { type: "toast", text: "模型路由已保存。" }]);
    assert.equal(catalogWrites.at(-1).skills[0].reasoningEffort, "", "哨兵值必须映射回空串");
    const beforeAdd = await readPanelData();
    const savedNewRoleDefault = await panel.actions.save({}, { value: { revision: beforeAdd.revision, values: {
      "data.selectedRole": "co-explorer",
      "data.newProvider": "p1",
      "data.newModel": "m1",
      "data.newReasoningEffort": effortDefaultValue,
    } } });
    assert.deepEqual(savedNewRoleDefault, [{ type: "refresh", id: "model-config" }, { type: "toast", text: "模型路由已保存。" }]);
    assert.deepEqual(catalogWrites.at(-1).skills.at(-1), { name: "co-explorer", provider: "p1", model: "m1" },
      "哨兵值不得写进新增路由的推理强度");
    assert.equal(catalogWrites.length, 3);
  }

  if (catalogViewFailures.length > 0) {
    console.error(`catalog view: ${catalogViewFailures.length} 项不满足（panel.data 未把目录交给 panelData）`);
    for (const { label, message } of catalogViewFailures) console.error(`  FAIL ${label}: ${message}`);
    process.exitCode = 1;
  } else {
    console.log("catalog view: select 联动、目录选项与无目录回退全部通过");
  }
}

console.log("dsh-go model-config checks passed; empty-skills add, 8/18-route budgets, selected-route and add saves preserve other routes and outputContract, provider/model/effort 目录联动");
