// 测试生产闭包里的真实上游模块；React 使用已有 18.x，绝不伪造 hooks。
// React 解析顺序：显式 COHUB_TEST_REACT（指向已安装的 react 入口）→ 正常模块解析。
// 两者都失败时抛明确可操作错误（不退回任何个人目录绝对路径，也不打印 SKIP 冒充通过）。
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
const req=createRequire(import.meta.url);
const HINT='本包不安装 react；请把 COHUB_TEST_REACT 指向已安装的 react 入口（如 <node_modules>/react/index.js），'
  +'或让 react 处于正常模块解析可见范围（NODE_PATH / 上层 node_modules）。';
function loadReact():any {
  try { return req('react'); } catch (resolverError) {
    const explicit=process.env.COHUB_TEST_REACT;
    if(!explicit) {
      throw new Error('[native-office] 缺真实 React runtime：未解析到 react，且未设 COHUB_TEST_REACT。'+HINT,
        {cause: resolverError});
    }
    try { return req(explicit); } catch (explicitError) {
      throw new Error('[native-office] 缺真实 React runtime：COHUB_TEST_REACT='+explicit+' 无法加载。'+HINT,
        {cause: explicitError});
    }
  }
}
const React=loadReact();
export {React};
const text=readFileSync('lib/office-upstream.js','utf8');
export const native:any=new Function('require',text+'\nreturn OfficeUpstream;')((id:string)=>{
  if(id!=='react')throw Error('原生闭包请求额外 React runtime: '+id);
  return React;
});
export const room=native.ROOMS['main-office'];
export function environment(now=1000,roster=new Set<string>(),activeRoles=new Set<string>()) {
  return {now,live:true,random:()=>.5,roster,activeRoles,computePath:(from:any,to:any)=>native.findWaypointPath(from.x,from.y,to.x,to.y,room.waypoints)};
}
