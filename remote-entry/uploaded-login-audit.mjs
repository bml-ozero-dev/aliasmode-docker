import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {workspaceId} from './personal-identity.mjs';
import {sourceLoginState,mergeOriginalLogin,validateRepairTarget} from './original-login-state.mjs';
import {processJson,worker} from './uploaded-connector.mjs';
import {prepareNativeIdle} from './native-idle.mjs';
import {backupRemoteProfile,persistRemoteCookies,resetRemote} from './remote-control.mjs';
const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),root=path.join(process.env.ACCOUNT_BROWSER_DATA||path.resolve(app,'..','..','data','account-browser'),'remote-original-login'),bunBin=process.platform==='win32'?path.join(app,'runtime/bun-windows-x64/bun.exe'):(process.env.BUN_BIN||'bun');
const write=(file,value)=>{fs.writeFileSync(file+'.tmp',JSON.stringify(value),{mode:0o600});fs.renameSync(file+'.tmp',file);};
function operate(input){return new Promise((resolve,reject)=>{const child=spawn(bunBin,[path.join(app,'remote-account-login.ts')],{windowsHide:true,stdio:['pipe','pipe','ignore']});let text='';child.stdout.on('data',chunk=>text+=chunk);const timer=setTimeout(()=>{child.kill();reject(Error('原请求尚未确认，请检查记录，不要另建请求重发'))},90000);child.once('error',e=>{clearTimeout(timer);reject(e)});child.once('exit',()=>{clearTimeout(timer);try{const data=JSON.parse(text);if(!data.ok)throw Error(data.error);resolve(data)}catch(error){reject(error)}});child.stdin.end(JSON.stringify(input));});}
async function available(context){if(!context)return false;try{const response=await fetch(context.endpoint+'/json/version',{signal:AbortSignal.timeout(2000)});await response.body?.cancel();return response.ok}catch{return false}}
export function uploadedLoginAudit({lifecycle,accounts,send}){
 const pending=new Map();
 return async(req,res,url)=>{
  if(url.pathname!=='/uploaded/account-login-audit')return false;
  try{
   const permit=JSON.parse(fs.readFileSync(path.join(root,'audit-permit.json'),'utf8'));
   if(req.method!=='POST'||permit.expires<Date.now()||req.headers['x-original-login-key']!==permit.key||new URL(req.headers.origin||'http://invalid').host!==req.headers.host)throw Error('本次账号巡检授权无效');
   let raw='';for await(const part of req){raw+=part;if(raw.length>8192)throw Error('巡检请求过大');}
   const input=JSON.parse(raw),id=input.profileId,allowed=permit.profiles[id];
   if(!allowed||input.requestId!==allowed.requestId)throw Error('请求不属于本次已上传账号巡检');
   if(input.action==='validate-upload'){
    try{await processJson(['read',id]);send(res,200,{ok:true,profileId:id,uploadValid:true});}catch(error){send(res,200,{ok:true,profileId:id,uploadValid:false,reason:error.message});}return true;
   }
   const target=workspaceId(permit.owner,id);let context=lifecycle.contexts.get(target);
   if(context){validateRepairTarget(context,target,id);if(context.owner!==permit.owner)throw Error('原环境归属发生变化，未操作');}
   const live=await available(context);
   if(input.action==='inspect'){send(res,200,{ok:true,profileId:id,targetId:target,dormant:!live,...(live?await operate({action:'probe',profileId:id,endpoint:context.endpoint}):{})});return true;}
   if(!['repair','block'].includes(input.action))throw Error('不支持的巡检动作');
   const folder=path.join(root,allowed.requestId);fs.mkdirSync(folder,{recursive:true});const record=path.join(folder,'result.json');
   if(fs.existsSync(record)){const old=JSON.parse(fs.readFileSync(record,'utf8'));if(old.status==='complete'){send(res,200,old.result);return true;}if(!pending.has(allowed.requestId))throw Error('原巡检已有记录但未确认完成，请先核对原请求');}
   if(!pending.has(allowed.requestId)){
    write(record,{status:'running',profileId:id,targetId:target,action:input.action});
    const task=(async()=>{try{
     let proof=live?await operate({action:'probe',profileId:id,endpoint:context.endpoint}):null;
     let result,state;
     if(proof?.loginState==='authenticated'){
      const captured=await operate({action:'capture',profileId:id,endpoint:context.endpoint});state=captured.state;result={ok:true,profileId:id,targetId:target,status:'already-authenticated',proof:captured.proof};
     }else if(input.action==='block'){
      if(allowed.sourceVerified)throw Error('有效来源不能标记成需补登');
      const file=path.join(root,id+'.json');if(fs.existsSync(file))fs.copyFileSync(file,path.join(folder,'saved-before.json'));
      write(file,{profileId:id,status:'blocked',reason:allowed.reason,capturedAt:new Date().toISOString()});
      result={ok:true,profileId:id,status:'needs-attention',reason:allowed.reason,remotePreserved:true};
     }else{
      if(!allowed.sourceVerified)throw Error('原账号登录未通过核对，未覆盖远程资料');
      if(proof?.loginState==='unknown')throw Error('原远程页面状态不明确，保留当前资料，不自动覆盖');
      const source=path.join(root,'audit-sources',id+'.json');if(fs.statSync(source).mtimeMs<permit.sourceAfter)throw Error('登录快照早于本次巡检');state=sourceLoginState(id,JSON.parse(fs.readFileSync(source,'utf8')));
      if(live){proof=await operate({action:'restore',profileId:id,endpoint:context.endpoint,state,backupDir:folder});}
      else{
       if(context)await backupRemoteProfile(context.id);
       const original=(await processJson(['read',id])).seed,pref=lifecycle.preferences[target];
       const seed={...mergeOriginalLogin(original,state),accountId:target,sourceAccountId:id,restoreSession:true,urls:pref?.urls?.length?pref.urls:original.urls,nativeIdleExtensionPath:prepareNativeIdle(target)};
       const info=await worker(seed);if(info.accountId!==target)throw Error('启动环境不是原账号');
       context={...(context||{}),id:target,owner:permit.owner,sourceAccountId:id,name:seed.name,endpoint:info.endpoint,stream:info.stream,bridge:info.bridge,nativeIdleExtensionId:info.nativeIdleExtensionId,retired:false,idleAt:Date.now()};
       lifecycle.contexts.set(target,context);accounts.set(target,context);
       // worker confirmed the explicit verified source was restored; do not replay an older cookie file.
       proof=await operate({action:'probe',profileId:id,endpoint:context.endpoint});
       if(proof.loginState!=='authenticated'){
        proof=await operate({action:'restore',profileId:id,endpoint:context.endpoint,state,backupDir:folder});
       }
       await resetRemote(context.endpoint,seed.urls);
      }
      if(proof.loginState!=='authenticated')throw Error('真实页面登录未通过验证');
      result={ok:true,profileId:id,targetId:target,status:'repaired',proof};
     }
     if(state){const file=path.join(root,id+'.json');if(fs.existsSync(file))fs.copyFileSync(file,path.join(folder,'saved-before.json'));write(file,{profileId:id,status:'ready',capturedAt:new Date().toISOString(),state});await persistRemoteCookies(context.endpoint,context.id);context.originalLoginRestoredAt=new Date().toISOString();lifecycle.write();}
     write(record,{status:'complete',result});return result;
    }catch(error){write(record,{status:'failed',error:error.message});throw error;}})();pending.set(allowed.requestId,task);
   }
   send(res,200,await pending.get(allowed.requestId));
  }catch(error){send(res,409,{ok:false,error:error.message||'账号巡检未确认'});}
  return true;
 };
}
