import {discardReason} from './page-idle-policy.mjs';

// No page text, credentials, input values or response bodies leave these probes.
export function contentProbe(){
 if(globalThis.__aliasmodeIdleProbe)return;
 let lastActivity=Date.now(),dirty=false;
 const known=!globalThis.__aliasmodeIdleLegacy&&document.readyState==='loading';
 for(const type of ['pointerdown','keydown','wheel','touchstart','input','change'])addEventListener(type,event=>{
  if(event.isTrusted)lastActivity=Date.now();
  if(type==='input'||type==='change')dirty=true;
  if(type==='pointerdown'&&event.target?.closest?.('button,[role="button"]'))dirty=true;
 },{capture:true,passive:true});
 globalThis.__aliasmodeIdleProbe=()=>{
  const fields=[...document.querySelectorAll('input,textarea,select,[contenteditable]:not([contenteditable="false"])')];
  const filled=fields.some(e=>e.matches('select')||e.type==='file'&&e.files?.length||e.matches('[contenteditable]')&&e.textContent.trim()||!['hidden','button','submit','reset','checkbox','radio'].includes(e.type)&&String(e.value??'').length>0||['checkbox','radio'].includes(e.type)&&e.checked!==e.defaultChecked);
  const media=[...document.querySelectorAll('video,audio')].some(e=>!e.paused&&!e.ended);
  const shadowUnknown=typeof chrome.dom?.openOrClosedShadowRoot!=='function'||[...document.querySelectorAll('*')].some(e=>e instanceof HTMLElement&&chrome.dom.openOrClosedShadowRoot(e));
  const blocked=filled||media||shadowUnknown||!!document.querySelector('iframe,frame,canvas,[aria-busy="true"],[data-is-streaming="true"],button[aria-label="Stop response"],button[aria-label="停止生成"]');
  return {known,lastActivity,dirty,blocked};
 };
}

export function mainProbe(){
 if(globalThis.__aliasmodeIdleMain)return;
 let beforeUnload=typeof window.onbeforeunload==='function',backgroundWork=false,shadow=false;
 const known=!globalThis.__aliasmodeIdleLegacy&&document.readyState==='loading';
 const original=EventTarget.prototype.addEventListener;
 EventTarget.prototype.addEventListener=function(type,...args){if(this===window&&type==='beforeunload')beforeUnload=true;return Reflect.apply(original,this,[type,...args]);};
 const attach=Element.prototype.attachShadow;
 Element.prototype.attachShadow=function(...args){shadow=true;return Reflect.apply(attach,this,args);};
 for(const name of ['Worker','SharedWorker','WebSocket','EventSource','RTCPeerConnection','AudioContext']){
  const ctor=globalThis[name];if(typeof ctor==='function')globalThis[name]=new Proxy(ctor,{construct(target,args,newTarget){backgroundWork=true;return Reflect.construct(target,args,newTarget);}});
 }
 globalThis.__aliasmodeIdleMain=()=>({known,blocked:beforeUnload||shadow||backgroundWork||!!navigator.serviceWorker?.controller||typeof window.onbeforeunload==='function'});
}

export function backgroundMain(reason,remoteState=null){
 if(globalThis.__aliasmodeIdleInstalled)return;
 globalThis.__aliasmodeIdleInstalled=true;
 const version='2026-11-02.1',prefix=chrome.runtime.getURL('idle-sleep.html');
 let busy=false,awakeEpoch=0,activity={},placeholders={},events=[],network={},replaced={},pendingWake=null,diagnostics={};
 const ready=chrome.storage.session.get('idleState').then(x=>{activity=x.idleState?.activity??{};placeholders=x.idleState?.placeholders??{};network=x.idleState?.network??{};replaced=x.idleState?.replaced??{};pendingWake=x.idleState?.pendingWake??null;awakeEpoch=x.idleState?.awakeEpoch??0;});
 const persist=()=>chrome.storage.session.set({idleState:{activity,placeholders,network,replaced,pendingWake,awakeEpoch}});
 chrome.webRequest.onBeforeRequest.addListener(d=>{if(d.tabId>=0)void ready.then(()=>{network[d.requestId]=d.tabId;return persist();});},{urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']});
 const networkEnd=d=>{void ready.then(()=>{delete network[d.requestId];return persist();});};
 chrome.webRequest.onCompleted.addListener(networkEnd,{urls:['<all_urls>']});
 chrome.webRequest.onErrorOccurred.addListener(networkEnd,{urls:['<all_urls>']});
 const record=async(event,tabId,detail)=>{events.push({at:Date.now(),event,tabId,detail});events=events.slice(-80);await chrome.storage.local.set({pageIdle:{version,idleMs:180000,events}});};
 const request=async(config,operation,extra={})=>{
  if(config.remote&&remoteState){
   const snapshot=await(await fetch(chrome.runtime.getURL('remote-state.json'),{cache:'no-store'})).json();
   const state=remoteState(snapshot,config.profileId);
   if(operation==='release')await chrome.storage.local.set({remoteIdle:{at:Date.now(),discarded:extra.discarded??[],idleMs:180000}});
   return {...state,ok:state.enabled&&!state.blocked,id:'remote-native-idle',expires:Date.now()+5000};
  }
  const r=await fetch(config.url,{method:'POST',headers:{'content-type':'application/json','x-page-idle-token':config.token},body:JSON.stringify({profileId:config.profileId,operation,...extra}),signal:AbortSignal.timeout(5000)});
  if(!r.ok)throw Error('保护服务不可用');return r.json();
 };
 const probe=async id=>{
  const [a,b]=await Promise.all([
   chrome.scripting.executeScript({target:{tabId:id},func:()=>globalThis.__aliasmodeIdleProbe?.()??{known:false}}),
   chrome.scripting.executeScript({target:{tabId:id},world:'MAIN',func:()=>globalThis.__aliasmodeIdleMain?.()??{known:false}})
  ]);
  const x=a[0]?.result,y=b[0]?.result;
  return {...x,known:x?.known===true&&y?.known===true,blocked:x?.blocked||y?.blocked,lastActivity:Math.max(x?.lastActivity??Date.now(),activity[id]??0)};
 };
 const restorePlaceholder=async(id,original)=>{
  try{const t=await chrome.tabs.get(Number(id));let target=t.url?.startsWith(prefix+'#')?Number(t.url.slice(prefix.length+1)):null;for(let i=0;i<200&&replaced[target];i++)target=replaced[target];if(target===original){await chrome.tabs.update(original,{active:true});await chrome.tabs.remove(Number(id));}}catch{}
  delete placeholders[id];await persist();
 };
 async function tick(){
  if(busy)return;busy=true;
  try{
   await ready;
   const config=await(await fetch(chrome.runtime.getURL('page-idle.json'),{cache:'no-store'})).json();
   if(!config.enabled)return;
   let tabs=await chrome.tabs.query({});
   const state=await request(config,'state',{awakeEpoch,discarded:tabs.filter(t=>t.discarded).map(t=>t.id),restoring:!!pendingWake,replaced,version});
   if(remoteState)diagnostics={at:Date.now(),state,network:Object.values(network),reasons:{}};
   if(!state.enabled)return;
   if(config.remote&&state.viewerVisible){for(const[id,original]of Object.entries(placeholders))await restorePlaceholder(id,original);tabs=await chrome.tabs.query({});}
   if(state.wakeEpoch>awakeEpoch||pendingWake){
    pendingWake={epoch:Math.max(state.wakeEpoch,pendingWake?.epoch??0),ids:[...new Set([...(pendingWake?.ids??[]),...tabs.filter(t=>t.discarded).map(t=>t.id)])]};await persist();
    await Promise.all(pendingWake.ids.map(id=>
     new Promise((resolve,reject)=>{
      const done=()=>{clearTimeout(timer);chrome.tabs.onUpdated.removeListener(updated);resolve();};
      const timer=setTimeout(()=>{chrome.tabs.onUpdated.removeListener(updated);reject(Error('恢复超时'));},25000);
      const updated=(target,change)=>{if(target===id&&change.status==='complete')done();};
      chrome.tabs.onUpdated.addListener(updated);
      chrome.tabs.get(id).then(t=>{if(t.discarded)return chrome.tabs.reload(id);if(t.status==='complete')done();}).catch(e=>{clearTimeout(timer);chrome.tabs.onUpdated.removeListener(updated);reject(e);});
     })
    ));
    for(const [id,original]of Object.entries(placeholders))await restorePlaceholder(id,original);
    awakeEpoch=pendingWake.epoch;pendingWake=null;await persist();await request(config,'state',{awakeEpoch,discarded:[],restoring:false,replaced,version});
    await record('restored',null,'自动化使用前恢复');return;
   }
   if(state.blocked||state.active)return;
   if(Date.now()-state.lastActivity<180000)return;
   if((await chrome.downloads.search({state:'in_progress'})).length)return;
   for(const tab of tabs){
    if(!/^https?:/.test(tab.url??'')||tab.discarded)continue;
    if(Object.values(network).includes(tab.id))continue;
    const actualWindow=await chrome.windows.get(tab.windowId),win=config.remote?{...actualWindow,focused:state.viewerVisible}:actualWindow,p=await probe(tab.id);
    const why=reason({tab,window:win,probe:p,now:Date.now(),lastActivity:state.lastActivity,protectedUrls:state.protectedUrls});
    if(remoteState)diagnostics.reasons[tab.id]=why;
    if(why)continue;
    const lease=await request(config,'acquire');if(!lease.ok)continue;
    let placeholder;
    try{
     const current=await chrome.tabs.get(tab.id),actual=await chrome.windows.get(tab.windowId),w=config.remote?{...actual,focused:lease.viewerVisible}:actual,q=await probe(tab.id);
     if(Object.values(network).includes(tab.id))continue;
     // Native discard can crash a browser if a client emulates a viewport on
     // the replacement WebContents. Never discard an attached page target.
     if((await chrome.debugger.getTargets()).some(t=>t.tabId===tab.id&&t.attached))continue;
     if(current.url!==tab.url||reason({tab:current,window:w,probe:q,now:Date.now(),lastActivity:lease.lastActivity,protectedUrls:lease.protectedUrls}))continue;
     if(lease.expires-Date.now()<3000)continue;
     if(current.active){
      placeholder=await chrome.tabs.create({windowId:tab.windowId,url:prefix+'#'+tab.id,active:true});
      placeholders[placeholder.id]=tab.id;await persist();
      if(config.remote?lease.viewerVisible:(await chrome.windows.get(tab.windowId)).focused){await restorePlaceholder(placeholder.id,tab.id);continue;}
     }
     const final=await probe(tab.id);
     if(config.remote){const fresh=await request(config,'acquire');if(!fresh.ok||(current.active&&fresh.viewerVisible)||Date.now()-fresh.lastActivity<180000){if(placeholder)await restorePlaceholder(placeholder.id,tab.id);continue;}}
     const attached=(await chrome.debugger.getTargets()).some(t=>t.tabId===tab.id&&t.attached);
     if(attached||Object.values(network).includes(tab.id)||final.dirty||final.blocked||Date.now()-final.lastActivity<180000||lease.expires-Date.now()<2000){if(placeholder)await restorePlaceholder(placeholder.id,tab.id);continue;}
     const result=await chrome.tabs.discard(tab.id);
     if(result?.id!==undefined&&result.id!==tab.id){replaced[tab.id]=result.id;if(placeholder)placeholders[placeholder.id]=result.id;await persist();}
     if(result?.discarded)await record('discarded',tab.id,'连续闲置三分钟，原生卸载');
     else if(placeholder)await restorePlaceholder(placeholder.id,tab.id);
    }catch(e){if(placeholder)await restorePlaceholder(placeholder.id,tab.id);await record('kept',tab.id,'卸载失败，保留页面');}
    finally{const discarded=(await chrome.tabs.query({})).filter(t=>t.discarded).map(t=>t.id);await request(config,'release',{id:lease.id,discarded}).catch(()=>{});}
   }
  }catch(e){if(remoteState)diagnostics.error=e.message;/* Protection service failures never authorize a discard. */}
  finally{if(remoteState){try{const tabs=await chrome.tabs.query({}),downloads=await chrome.downloads.search({state:'in_progress'});await chrome.storage.local.set({nativeIdleOverview:{at:Date.now(),idleMs:180000,discarded:tabs.filter(t=>t.discarded).length,safeToClose:!downloads.length&&tabs.every(t=>t.discarded||t.url?.startsWith(prefix+'#'))}});}catch{}}busy=false;}
 }
 chrome.tabs.onActivated.addListener(({tabId})=>{const at=Date.now();void ready.then(()=>{activity[tabId]=at;return persist();});});
 chrome.tabs.onReplaced.addListener((added,removed)=>{void ready.then(()=>{replaced[removed]=added;activity[added]=activity[removed]??0;delete activity[removed];for(const key of Object.keys(placeholders))if(placeholders[key]===removed)placeholders[key]=added;for(const key of Object.keys(network))if(network[key]===removed)network[key]=added;if(pendingWake)pendingWake.ids=pendingWake.ids.map(id=>id===removed?added:id);return persist();});});
 chrome.tabs.onRemoved.addListener(id=>{void ready.then(()=>{delete activity[id];delete placeholders[id];for(const [key,value]of Object.entries(network))if(value===id)delete network[key];if(pendingWake)pendingWake.ids=pendingWake.ids.filter(target=>target!==id);return persist();});});
 chrome.windows.onFocusChanged.addListener(async id=>{if(id<0)return;await ready;if(remoteState){try{const config=await(await fetch(chrome.runtime.getURL('page-idle.json'),{cache:'no-store'})).json();if(!(await request(config,'state')).viewerVisible)return;}catch{return;}}for(const [pid,original]of Object.entries(placeholders)){try{if((await chrome.tabs.get(Number(pid))).windowId===id)await restorePlaceholder(pid,original);}catch{}}});
 chrome.alarms.create('aliasmode-page-idle',{periodInMinutes:0.5});
 chrome.alarms.onAlarm.addListener(a=>{if(a.name==='aliasmode-page-idle')void tick();});
 // Alarms revive an idle service worker; this timer gives prompt automation wake-up.
 setInterval(()=>void tick(),5000);
 globalThis.__aliasmodeIdleInspect=async()=>({version,idleMs:180000,awakeEpoch,events,placeholders,...(remoteState?{diagnostics}:{}),tabs:await chrome.tabs.query({})});
 void tick();
}

export const IDLE_CONTENT=`(${contentProbe.toString()})();`;
export const IDLE_MAIN=`(${mainProbe.toString()})();`;
export const IDLE_BACKGROUND=`\n// PAGE_IDLE_GUARD_BEGIN\n(${backgroundMain.toString()})(${discardReason.toString()});\n`;
export const IDLE_SLEEP_HTML='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>页面已休眠</title><body><p>闲置页面已释放内存，原标签页和账号资料保留。</p><p>选择原标签页即可恢复。</p></body></html>';
