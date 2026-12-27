import assert from "node:assert/strict";
import {
  modelConfigView,
  readModelConfigSnapshot,
  registerModelConfigPanel,
} from "../src/dsh-go-model-config.ts";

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
assert.equal(data.route0.model, "deepseek-v4");
assert.equal(data.tone, "info");
dispose();

const draft = { revision: data.revision, route0: { provider: "other", model: "new-model", maxTokens: "4096", reasoningEffort: "low" } };
const saved = await panel.actions.save({}, { value: draft });
assert.deepEqual(saved, [{ type: "refresh", id: "model-config" }, { type: "toast", text: "模型路由已保存。" }]);
assert.deepEqual(writes, [["cohub", [{ op: "set", path: ["skills"], value: [{
  name: "co-fixer", provider: "other", model: "new-model", maxTokens: 4096,
  reasoningEffort: "low", outputContract: "strict",
}] }], 7]]);

// v2 表单把控件值按 bind 键放在 value.values 里，需要按 data.route0.<field> 读取。
const savedV2 = await panel.actions.save({}, { value: { revision: 7, values: {
  "data.route0.provider": "v2-provider",
  "data.route0.model": "v2-model",
  "data.route0.maxTokens": 3072,
  "data.route0.reasoningEffort": "medium",
} } });
assert.deepEqual(savedV2, [{ type: "refresh", id: "model-config" }, { type: "toast", text: "模型路由已保存。" }]);
assert.deepEqual(writes[1], ["cohub", [{ op: "set", path: ["skills"], value: [{
  name: "co-fixer", provider: "v2-provider", model: "v2-model", maxTokens: 3072,
  reasoningEffort: "medium", outputContract: "strict",
}] }], 7]);

// 未提交 maxTokens（空值）时保留原路由的 maxTokens，而不是清空。
const savedPreserve = await panel.actions.save({}, { value: { revision: 7, values: {
  "data.route0.provider": "v2-provider",
  "data.route0.model": "v2-model",
  "data.route0.maxTokens": "",
  "data.route0.reasoningEffort": "medium",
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
console.log("dsh-go model-config read/save/conflict/unsupported checks passed");
