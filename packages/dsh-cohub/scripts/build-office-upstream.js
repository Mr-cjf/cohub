/**
 * 把上游办公室闭包打成 CJS 工厂，再包装成 factory 作用域内的 `var OfficeUpstream`。
 *
 * 为什么不是 iife：Bun 的 iife 产物是 `(() => {...})();`，不回传 exports，
 * 无法拿到 OfficeRoot。CJS 产物是 `module.exports = …`，在宿主 factory 里
 * 用一个本地 module 对象求值即可拿到导出，同时 `require("react")` 自然落到
 * 宿主的 require 上 —— 只有一份 React。
 *
 * 产物 lib/office-upstream.js：
 *
 *   // BEGIN OFFICE_UPSTREAM
 *   const __cohubRequire = require;
 *   var OfficeUpstream = (function () {
 *     const require = __cohubRequire;
 *     var module = { exports: {} };
 *     var exports = module.exports;
 *     …
 *     return module.exports;
 *   })();
 *   // END OFFICE_UPSTREAM
 *
 * scripts/build-client.js 在 `var React = require("react")` 之后内联它。
 * 不 npm install；react/react-dom 一律 external。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = resolve(root, "src/client/office-upstream/index.ts");
const outDir = resolve(root, "lib");
const rawPath = resolve(outDir, "office-upstream.cjs.js");
const finalOut = resolve(outDir, "office-upstream.js");

mkdirSync(outDir, { recursive: true });

if (typeof Bun === "undefined") {
  throw new Error("请用 bun 运行：bun run build:office（Bun.build 不经过子进程，避免管道限制）");
}

const result = await Bun.build({
  entrypoints: [entry],
  outdir: outDir,
  naming: "office-upstream.cjs.[ext]",
  format: "cjs",
  target: "browser",
  jsx: { runtime: "classic", factory: "React.createElement", fragment: "React.Fragment" },
  external: ["react", "react-dom"],
  sourcemap: "none",
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  throw new Error("构建失败：Bun.build 报错，见上");
}
if (!existsSync(rawPath)) throw new Error(`构建失败：未产出 ${rawPath}`);

const raw = readFileSync(rawPath, "utf8");
if (!/require\(["']react["']\)/.test(raw)) {
  throw new Error("构建失败：产物里没有 require('react')，React 被误打包");
}
if (/^import\s/m.test(raw) || /^\s*export\s/m.test(raw)) {
  throw new Error("构建失败：CJS 产物里仍含 ESM 语法");
}

// 原样保留上游样式的声明与动效，CSS scope 限定在当前办公室内。
// 外部字体改成本地字体栈，避免宿主离线或 CSP 时请求 Google。
const upstreamCss = ["office.css", "rooms.css", "room-switcher.css"].map(name =>
  readFileSync(resolve(root,"vendor/claude-office/src/styles",name),"utf8")
    .replace(/@import[^;]+;/g, "").replace(/:root/g, ":scope")
).join("\n");
// 响应式适配层（本轮唯一新增）：视口层自身可横向滚动，场景保持上游 960 世界坐标。
// 放在 @scope 之外：视口不是场景根，上游 .room-container/.office-container 规则不得命中它。
// overflow-x:auto（不是 hidden）保证右侧工位可见可点；overscroll-behavior-x:contain 防止横滑穿透到宿主页面。
const viewportCss = ".cohub-office-scene{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;max-width:100%;overflow:hidden}.cohub-office-zoom{display:flex;align-items:center;gap:5px;flex-wrap:wrap;padding:0 0 8px;color:#e5d9bd;font:11px Consolas,'Microsoft YaHei',monospace}.cohub-office-zoom button{font:inherit;color:inherit;background:#242631;border:1px solid #55505a;border-radius:5px;min-width:30px;height:28px;padding:0 8px;cursor:pointer}.cohub-office-zoom button:disabled{opacity:.4;cursor:default}.cohub-office-zoom button[aria-pressed=true]{border-color:#d5b86b}.cohub-office-zoom output{min-width:42px;text-align:center}.cohub-upstream-office-viewport{position:relative;display:block;width:100%;flex:1;min-width:0;min-height:0;max-width:100%;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;background:#0a0a0f}.cohub-office-world-space{position:relative;margin-inline:auto;flex-shrink:0;overflow:hidden}.cohub-office-world-space>.cohub-upstream-office.office-container{position:absolute;left:0;top:0;margin:0}"
  + ".cohub-upstream-office-viewport:focus-visible,.cohub-office-zoom button:focus-visible{outline:2px solid #d5b86b;outline-offset:-2px}";
const officeCss = viewportCss + "\n" + "@scope (.cohub-upstream-office) {\n" + upstreamCss + "\n}\n" +
  ".cohub-upstream-office.office-container{position:relative;width:960px;height:717px;min-width:960px;margin-inline:auto;background:#0a0a0f;font-family:'JetBrains Mono',Consolas,'Microsoft YaHei',monospace;isolation:isolate}.cohub-upstream-office .room-background{width:100%;height:100%;object-fit:fill;background-size:100% 100%;pointer-events:none}.cohub-upstream-office .cohub-upstream-name{position:absolute;transform:translate(-50%,3px);z-index:98;font:9px/15px Consolas,'Microsoft YaHei',monospace;white-space:nowrap;max-width:90px;overflow:hidden;text-overflow:ellipsis;border:1px solid #544b38;background:#1b1816ed;color:#e5d9bd;padding:0 4px;border-radius:3px;cursor:pointer}.cohub-upstream-office .cohub-upstream-name[aria-pressed=true]{border-color:#d5b86b;color:#fff1bc}.cohub-upstream-office[data-motion=off] *{animation:none!important;transition:none!important}";

const finalText =
  "  // BEGIN OFFICE_UPSTREAM（生成物，勿手改：bun run build:office）\n" +
  "  const __cohubRequire = require;\n" +
  "  var OfficeUpstream = (function () {\n" +
  "    const require = __cohubRequire;\n" +
  "    var module = { exports: {} };\n" +
  "    var exports = module.exports;\n" +
  raw.trimEnd() +
  "\n    return Object.assign({}, module.exports, { officeCss: " + JSON.stringify(officeCss) + " });\n" +
  "  })();\n" +
  "  // END OFFICE_UPSTREAM\n";

writeFileSync(finalOut, finalText, "utf8");
console.log(
  `✅ built ${finalOut}（${Buffer.byteLength(finalText, "utf8")} 字节；react 为宿主外部依赖，无第二份 React）`,
);
