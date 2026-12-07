import fs from 'node:fs';
import path from 'node:path';
import {backgroundMain,IDLE_CONTENT,IDLE_MAIN,IDLE_SLEEP_HTML} from '../page-idle-extension.mjs';
import {discardReason} from '../page-idle-policy.mjs';
import {remoteIdleState} from './native-idle-state.mjs';
import {connectControl} from './remote-control.mjs';
import {fileURLToPath} from 'node:url';
const defaultDataRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..','..','..','data','account-browser');
const root=process.env.REMOTE_IDLE_ROOT||path.join(process.env.ACCOUNT_BROWSER_DATA||defaultDataRoot,'remote-personal/native-idle');
export const idleDir=id=>{if(!/^pw_[a-zA-Z0-9_-]+$/.test(id)&&!/^native_idle_qa_[a-zA-Z0-9_-]+$/.test(id))throw Error('原生休眠环境编号无效');return path.join(root,id)};
export function writeIdleState(id,{visible=false,blocked=false,lastActivity=Date.now(),protectedUrls=[]}={}){
 const dir=idleDir(id);fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,'remote-state.json'),tmp=file+'.tmp';
 fs.writeFileSync(tmp,JSON.stringify({workspace:id,at:Date.now(),visible,blocked,lastActivity,protectedUrls}),{mode:0o644});fs.renameSync(tmp,file);
}
export function prepareNativeIdle(id){
 const dir=idleDir(id);fs.mkdirSync(dir,{recursive:true});if(process.platform!=='win32'){try{fs.chmodSync(path.dirname(dir),0o755);fs.chmodSync(dir,0o755);}catch{}}
 const manifest={manifest_version:3,name:'远程页面原生休眠',version:'1.0.0',permissions:['tabs','scripting','storage','alarms','downloads','webRequest','debugger','dom'],host_permissions:['http://*/*','https://*/*'],background:{service_worker:'background.js'},content_scripts:[{matches:['http://*/*','https://*/*'],js:['page-idle-main.js'],run_at:'document_start',world:'MAIN'},{matches:['http://*/*','https://*/*'],js:['page-idle-content.js'],run_at:'document_start'}]};
 const files={'manifest.json':JSON.stringify(manifest),'background.js':`(${backgroundMain.toString()})(${discardReason.toString()},${remoteIdleState.toString()});`,'page-idle.json':JSON.stringify({enabled:true,remote:true,profileId:id}),'page-idle-content.js':IDLE_CONTENT,'page-idle-main.js':IDLE_MAIN,'idle-sleep.html':IDLE_SLEEP_HTML};
 for(const[name,value]of Object.entries(files))fs.writeFileSync(path.join(dir,name),value,{mode:0o644});
 writeIdleState(id,{blocked:true});
 return process.platform==='win32'?'/mnt/'+dir[0].toLowerCase()+dir.slice(2).replaceAll('\\','/'):dir;
}
export function syncNativeIdle(context,s){
 if(!context.nativeIdleExtensionId||context.retired)return;
 const connected=!!s?.connections;
 // Missing/stale viewer visibility means "possibly reading", never permission to discard.
 const viewers=s?.viewerStates?[...s.viewerStates.values()]:[{at:s?.viewerHeartbeat||0,visible:s?.viewerVisible!==false}];
 const visible=connected&&(!viewers.length||viewers.some(v=>Date.now()-v.at>45000||v.visible));
 writeIdleState(context.id,{visible,blocked:!!context.opening||!!s?.opening,lastActivity:context.nativeIdleActivity||context.idleAt||Date.now(),protectedUrls:context.protectedUrls||[]});
}
export async function nativeIdleSafeToClose(context){
 if(!context.nativeIdleExtensionId)return false;
 const c=await connectControl(context.endpoint);
 let sid;
 try{const{targetInfos}=await c.call('Target.getTargets');const worker=targetInfos.find(t=>t.type==='service_worker'&&t.url==='chrome-extension://'+context.nativeIdleExtensionId+'/background.js');if(!worker)return false;sid=(await c.call('Target.attachToTarget',{targetId:worker.targetId,flatten:true})).sessionId;const r=await c.call('Runtime.evaluate',{expression:"chrome.storage.local.get('nativeIdleOverview').then(x=>x.nativeIdleOverview)",returnByValue:true,awaitPromise:true},sid);const s=r.result?.value;return s?.safeToClose===true&&Date.now()-s.at<45000;}finally{if(sid)await c.call('Target.detachFromTarget',{sessionId:sid}).catch(()=>{});c.close();}
}
