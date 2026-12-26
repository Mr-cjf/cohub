import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const reviewSource = readFileSync(new URL("../src/review-command.ts", import.meta.url), "utf8");
const capsule = packageJson.dshGo?.contributes?.["composer.actions"]?.find(({ id }) => id === "review");

assert.equal(packageJson.dshGo?.v, 1);
assert.equal(capsule?.label, "复盘对话");
assert.deepEqual(capsule?.effect, { type: "command", name: "cohub-review" });
assert.match(reviewSource, /name:\s*"cohub-review"/);

console.log("dsh-go review capsule manifest is valid");
