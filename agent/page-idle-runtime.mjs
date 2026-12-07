import {readFile,writeFile} from 'node:fs/promises';
import {join,dirname,resolve} from 'node:path';import {createHash} from 'node:crypto';
import WebSocket from 'ws';import {IDLE_BACKGROUND,IDLE_CONTENT,IDLE_MAIN} from '../page-idle-extension.mjs';import {installPageIdleFiles} from '../page-idle-install.mjs';
const defaultConfig=process.env.PAGE_IDLE_CONFIG || join(process.env.ACCOUNT_BROWSER_DATA || '/data/account-browser', 'page-idle-config.json');
// Chromium components/crx_file/id_util.cc GenerateIdForPath: native Windows
// UTF-16 path bytes, uppercase drive letter, first 16 SHA-256 bytes, a-p alphabet.
export function unpackedExtensionId(path){
 const normalized=resolve(path).replace(/^[a-z]:/,s=>s.toUpperCase());
 return createHash('sha256').update(Buffer.from(normalized,process.platform==='win32'?'utf16le':'utf8')).digest('hex').slice(0,32).replace(/[0-9a-f]/g,x=>String.fromCharCode(97+parseInt(x,16)));
}
async function extensionSocket(endpoint){
 const url=new URL(endpoint);if(!['ws:','wss:'].includes(url.protocol)||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.username||url.password)throw Error('扩展维护需要管理器确认的本机连接');
 const ws=new WebSocket(endpoint),pending=new Map();let seq=0;
 const allowed=new Set(['Target.getTargets','Target.attachToTarget','Target.detachFromTarget','ServiceWorker.enable','ServiceWorker.startWorker','Runtime.evaluate','Runtime.runIfWaitingForDebugger']);
 ws.on('message',data=>{const m=JSON.parse(data.toString());if(m.id&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);clearTimeout(p.timer);m.error?p.reject(Error(m.error.message)):p.resolve(m.result);}});
 await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
 return {call(method,params={},sessionId){if(!allowed.has(method))throw Error('维护方法未授权');return new Promise((resolve,reject)=>{const id=++seq,timer=setTimeout(()=>{pending.delete(id);reject(Error('扩展维护等待超时'));},8000);pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));});},close(){for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('维护连接释放'));}pending.clear();ws.close();}};
}
export async function ensurePageIdleRuntime(opened,{profileRoot,configFile=defaultConfig,connect=extensionSocket}={}){
 let config;try{config=JSON.parse(await readFile(configFile,'utf8'));}catch{return {enabled:false};}
 if(!config.enabled||!opened.ws||!opened.profileId)return {enabled:false};
 if(!/^[\w-]+$/.test(opened.profileId))throw Error('无效账号环境');
 const root=profileRoot??join(process.env.ALIASMODE_RUNTIME_DESCRIPTOR?dirname(process.env.ALIASMODE_RUNTIME_DESCRIPTOR):'/data/account-browser','profiles',opened.profileId);
 const dir=join(root,'aliasmode-autofill'),manifestPath=join(dir,'manifest.json'),backgroundPath=join(dir,'background.js');
 const manifest=JSON.parse(await readFile(manifestPath,'utf8'));
 const base=(await readFile(backgroundPath,'utf8')).split('// PAGE_IDLE_GUARD_BEGIN')[0].trimEnd();
 const background=base+IDLE_BACKGROUND,hash=createHash('sha256').update(opened.ws+'\0'+background+'\0'+IDLE_CONTENT+'\0'+IDLE_MAIN).digest('hex');
 const receiptPath=join(dir,'page-idle-runtime.json');
 try{if(JSON.parse(await readFile(receiptPath,'utf8')).hash===hash&&manifest.version==='1.2.0')return {enabled:true,alreadyInstalled:true};}catch{}
 // Reloading an unpacked extension with developer mode off disables it in
 // Chromium. Never change that security setting or mutate its files implicitly.
 let profilePrefs;try{profilePrefs=JSON.parse(await readFile(join(root,'Default','Secure Preferences'),'utf8'));}catch{}
 if(profilePrefs?.extensions?.ui?.developer_mode!==true)return {enabled:false,pending:'developer-mode-required'};
 let prefs;try{prefs=JSON.parse(await readFile(join(root,'Default','Secure Preferences'),'utf8'));}catch{prefs={};}
 const entry=Object.entries(prefs.extensions?.settings??{}).find(([,v])=>v.path&&resolve(v.path)===resolve(dir));
 if(!entry&&manifest.key)throw Error('内置扩展身份尚未确认，保留原浏览器');
 const id=entry?.[0]??unpackedExtensionId(dir),scope=`chrome-extension://${id}/`;
 manifest.version='1.2.0';manifest.permissions=[...new Set([...(manifest.permissions??[]),'tabs','scripting','storage','alarms','downloads','webRequest','debugger'])];
 manifest.host_permissions=[...new Set([...(manifest.host_permissions??[]),'http://*/*','https://*/*'])];
 manifest.content_scripts=(manifest.content_scripts??[]).filter(x=>!x.js?.some(f=>f.startsWith('page-idle-')));
 manifest.content_scripts.push({matches:['http://*/*','https://*/*'],js:['page-idle-main.js'],run_at:'document_start',world:'MAIN'},{matches:['http://*/*','https://*/*'],js:['page-idle-content.js'],run_at:'document_start'});
 installPageIdleFiles(dir,opened.profileId,configFile);
 await writeFile(manifestPath,JSON.stringify(manifest));await writeFile(backgroundPath,background);
 const rpc=await connect(opened.ws);let pageSession,workerSession;
 try{
   const page=(await rpc.call('Target.getTargets')).targetInfos.find(t=>t.type==='page');if(!page)throw Error('没有可确认的原页面，暂不重载扩展');
   pageSession=(await rpc.call('Target.attachToTarget',{targetId:page.targetId,flatten:true})).sessionId;
   await rpc.call('ServiceWorker.enable',{},pageSession);await rpc.call('ServiceWorker.startWorker',{scopeURL:scope},pageSession);
   const target=()=>rpc.call('Target.getTargets').then(r=>r.targetInfos.find(t=>t.type==='service_worker'&&t.url===scope+'background.js'));
   let worker;for(let i=0;i<20&&!worker;i++){worker=await target();if(!worker)await new Promise(r=>setTimeout(r,100));}
   if(!worker)throw Error('内置扩展未启动，保留原页面');
   workerSession=(await rpc.call('Target.attachToTarget',{targetId:worker.targetId,flatten:true})).sessionId;
   await rpc.call('Runtime.runIfWaitingForDebugger',{},workerSession);
   const identity=await rpc.call('Runtime.evaluate',{expression:'chrome.runtime.getManifest().name',returnByValue:true},workerSession);
   if(identity.result?.value!==manifest.name)throw Error('扩展身份变化，未重载');
   await rpc.call('Runtime.evaluate',{expression:'chrome.runtime.reload()',returnByValue:true},workerSession).catch(e=>{if(!/closed|destroyed|target|timeout|超时/i.test(e.message))throw e;});
   workerSession=null;let verified=false,debugState='no-worker';
   for(let i=0;i<30;i++){
    await new Promise(r=>setTimeout(r,200));
    await rpc.call('ServiceWorker.startWorker',{scopeURL:scope},pageSession).catch(()=>{});
    const fresh=await target();if(!fresh)continue;
    const sid=(await rpc.call('Target.attachToTarget',{targetId:fresh.targetId,flatten:true})).sessionId;
    try{await rpc.call('Runtime.runIfWaitingForDebugger',{},sid);const info=await rpc.call('Runtime.evaluate',{expression:'({installed:globalThis.__aliasmodeIdleInstalled === true,version:chrome.runtime.getManifest().version})',returnByValue:true},sid);debugState=JSON.stringify(info.result?.value??info.exceptionDetails);verified=info.result?.value?.installed===true;}finally{await rpc.call('Target.detachFromTarget',{sessionId:sid}).catch(()=>{});}
    if(verified)break;
   }
   if(!verified)throw Error('扩展重载尚未确认，原页面保留；'+debugState);
   await writeFile(receiptPath,JSON.stringify({hash,installedAt:new Date().toISOString(),version:'2026-11-02.1'}));return {enabled:true,installed:true};
 }finally{if(workerSession)await rpc.call('Target.detachFromTarget',{sessionId:workerSession}).catch(()=>{});if(pageSession)await rpc.call('Target.detachFromTarget',{sessionId:pageSession}).catch(()=>{});rpc.close();}
}
