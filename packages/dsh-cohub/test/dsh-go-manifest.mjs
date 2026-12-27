import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const reviewSource = readFileSync(new URL("../src/review-command.ts", import.meta.url), "utf8");
const panelSource = readFileSync(new URL("../src/dsh-go-model-config.ts", import.meta.url), "utf8");
const indexSource = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const capsule = packageJson.dshGo?.contributes?.["composer.actions"]?.find(({ id }) => id === "review");
const modelPanel = packageJson.dshGo?.contributes?.panels?.find(({ id }) => id === "model-config");
const modelSetting = packageJson.dshGo?.contributes?.["settings.items"]?.find(({ id }) => id === "model-config-entry");

assert.equal(packageJson.dshGo?.v, 1);
assert.equal(capsule?.label, "复盘对话");
assert.deepEqual(capsule?.effect, { type: "command", name: "cohub-review" });
assert.match(reviewSource, /name:\s*"cohub-review"/);
assert.equal(modelPanel?.title?.zh, "模型配置");
assert.equal(modelPanel?.icon, "model");
assert.deepEqual(modelPanel?.placement, ["features", "session.tab", "plugin"]);
assert.equal(modelSetting?.group, "ai");
assert.equal(modelSetting?.kind, "panel");
assert.equal(modelSetting?.label?.zh, "CoHub 模型配置");
assert.equal(modelSetting?.panel, modelPanel.id);
const ids = Object.values(packageJson.dshGo.contributes).flat().map(({ id }) => id);
assert.equal(new Set(ids).size, ids.length, "贡献 ID 跨插槽不得重复");
assert.match(panelSource, /ctx\.inject\(\["dshGo"\]/);
assert.match(panelSource, /ctx\.get\("settings"\)/);
assert.match(indexSource, /registerModelConfigPanel\(ctx\)/);
assert.match(panelSource, /settings\.mutate\(\s*"cohub"/);
assert.match(panelSource, /path:\s*\["skills"\]/);
assert.match(panelSource, /\.\.\.route/);

console.log("dsh-go review capsule and model-config panel manifest are valid");
