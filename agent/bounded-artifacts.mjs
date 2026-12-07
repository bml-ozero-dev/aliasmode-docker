import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
export const MAX_MESSAGES=500;
export const MAX_REQUESTS=200;
const installed=Symbol.for('aliasmode.boundedOfficialArtifacts.v1');
class RecentRequests extends Set{
 constructor(values){super();for(const value of values)this.add(value);}
 add(value){super.add(value);while(this.size>MAX_REQUESTS)this.delete(this.values().next().value);return this;}
}
export function boundTab(tab){
 if(!(tab._requests instanceof RecentRequests))tab._requests=new RecentRequests(tab._requests??[]);
 for(const name of ['_consoleMessages','_recentConsoleMessages']){
  const list=tab[name];if(Array.isArray(list)&&list.length>MAX_MESSAGES)list.splice(0,list.length-MAX_MESSAGES);
 }
}
export function installArtifactBounds(Tab){
 if(Tab.prototype[installed])return;
 const initialize=Tab.prototype._initialize,handle=Tab.prototype._handleConsoleMessage;
 if(typeof initialize!=='function'||typeof handle!=='function')throw Error('网页诊断记录结构发生变化，需要复核');
 Tab.prototype._initialize=async function(...args){boundTab(this);return initialize.apply(this,args);};
 Tab.prototype._handleConsoleMessage=function(...args){const result=handle.apply(this,args);boundTab(this);return result;};
 Object.defineProperty(Tab.prototype,installed,{value:true});
}
export function officialTabClass(){
 const require=createRequire(import.meta.url);
 const officialRequire=createRequire(require.resolve('@playwright/mcp'));
 const entry=officialRequire.resolve('playwright/lib/mcp/index');
 return require(join(dirname(entry),'browser/tab.js')).Tab;
}
export function boundOfficialArtifacts(){installArtifactBounds(officialTabClass());}
