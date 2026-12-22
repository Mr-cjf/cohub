// 持久轻量回归：真实构建导出的 fit / clamp 与尺寸边界。
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..');
// React 入口：优先 COHUB_TEST_REACT（显式文件路径），否则按候选顺序解析已安装实例。
// 旧写法 `../../../deps-iso/...` 是 merged3 的目录布局，在 0.13.31 隔离根下不存在。
function loadReact(){
  const cands=[process.env.COHUB_TEST_REACT,
    path.resolve(root,'../../../../office-deployment-0.13.28/deps-iso/node_modules/react'),
    path.resolve(root,'../../../deps-iso/node_modules/react'),'react'].filter(Boolean);
  for(const c of cands){try{return require(c)}catch(e){if(c===process.env.COHUB_TEST_REACT)throw e}}
  throw new Error('office-zoom: 找不到 React（可用 COHUB_TEST_REACT 指定 index.js）');
}
const React=loadReact();
const bundle=fs.readFileSync(path.join(root,'lib/office-upstream.js'),'utf8');
const O=new Function('require',bundle+';return OfficeUpstream;')(name=>{if(name==='react')return React;throw Error(name)});
assert.equal(O.fitOfficeZoom(960,717),1);assert.equal(O.fitOfficeZoom(1920,1434),2);assert.equal(O.fitOfficeZoom(3000,3000),2.5);
assert.equal(O.fitOfficeZoom(320,717),1/3);assert.equal(O.fitOfficeZoom(960,358.5),.5);assert.equal(O.fitOfficeZoom(0,0),.1);
assert.equal(O.clampOfficeZoom(.1),.5);assert.equal(O.clampOfficeZoom(3),2.5);assert.equal(O.clampOfficeZoom(NaN),1);assert.equal(O.clampOfficeZoom(1.5),1.5);
console.log('office-zoom: 10 assertions PASS');
