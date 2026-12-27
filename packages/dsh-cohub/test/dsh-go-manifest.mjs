import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const reviewSource = readFileSync(new URL("../src/review-command.ts", import.meta.url), "utf8");
const panelSource = readFileSync(new URL("../src/dsh-go-model-config.ts", import.meta.url), "utf8");
const indexSource = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const capsule = packageJson.dshGo?.contributes?.["composer.actions"]?.find(({ id }) => id === "review");
const modelPanel = packageJson.dshGo?.contributes?.panels?.find(({ id }) => id === "model-config");

assert.equal(packageJson.dshGo?.v, 1);
assert.equal(capsule?.label, "复盘对话");
assert.deepEqual(capsule?.effect, { type: "command", name: "cohub-review" });
assert.match(reviewSource, /name:\s*"cohub-review"/);
assert.equal(modelPanel?.title?.zh, "模型配置");
assert.equal(modelPanel?.icon, "model");
assert.deepEqual(modelPanel?.placement, ["features", "session.tab"]);
assert.match(panelSource, /ctx\.inject\(\["dshGo"\]/);
assert.match(panelSource, /ctx\.get\("settings"\)/);
assert.match(indexSource, /registerModelConfigPanel\(ctx\)/);
assert.match(panelSource, /settings\.mutate\(\s*"cohub"/);
assert.match(panelSource, /path:\s*\["skills"\]/);
assert.match(panelSource, /\.\.\.route/);

console.log("dsh-go review capsule and model-config panel manifest are valid");
