import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {lingxingState,validateRepairTarget,mergeOriginalLogin} from './original-login-state.mjs';
import {persistRemoteCookies,backupRemoteProfile,resetRemote} from './remote-control.mjs';
import {processJson,worker} from './uploaded-connector.mjs';
import {prepareNativeIdle} from './native-idle.mjs';
const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),root=path.join(process.env.ACCOUNT_BROWSER_DATA||'/data/account-browser','remote-original-login'),bunBin=process.platform==='win32'?path.join(app,'runtime/bun-windows-x64/bun.exe'):(process.env.BUN_BIN||'bun');
function operation(input){return new Promise((resolve,reject)=>{const child=spawn(bunBin,[path.join(app,'remote-original-login.ts')],{windowsHide:true,stdio:['pipe','pipe','ignore']});let out='';child.stdout.on('data',chunk=>out+=chunk);const timer=setTimeout(()=>{child.kill();reject(Error('恢复未返回确认；请核对原请求，不要重新发送'))},90000);child.once('error',error=>{clearTimeout(timer);reject(error)});child.once('exit',()=>{clearTimeout(timer);try{const result=JSON.parse(out);if(!result.ok)throw Error(result.error);resolve(result)}catch(error){reject(error)}});child.stdin.end(JSON.stringify(input));});}
export function originalLoginRepair({lifecycle,send}){
 const pending=new Map();
 return async(req,res,url)=>{
  if(url.pathname!=='/uploaded/original-login')return false;
  try{
   const permit=JSON.parse(fs.readFileSync(path.join(root,'permit.json'),'utf8'));
   if(!['GET','POST'].includes(req.method)||permit.expires<Date.now()||req.headers['x-original-login-key']!==permit.key||new URL(req.headers.origin||'http://invalid').host!==req.headers.host)throw Error('本次原账号恢复授权无效');
   const context=validateRepairTarget(lifecycle.contexts?.get(permit.targetId),permit.targetId);
   if(req.method==='GET'){let available=false;try{const response=await fetch(context.endpoint+'/json/version',{signal:AbortSignal.timeout(2000)});available=response.ok}catch{}const result=available?await operation({action:'inspect',endpoint:context.endpoint}):{ok:true,dormant:true,pages:[]};send(res,200,{...result,sourceAccountId:context.sourceAccountId,targetId:context.id});return true;}
   let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>8*1024*1024)throw Error('恢复资料超过限制');}
   const input=JSON.parse(raw);if(input.requestId!==permit.requestId||input.profileId!=='d6upjbtu')throw Error('恢复请求与原账号不符');
   const state=lingxingState(input.state),digest=crypto.createHash('sha256').update(JSON.stringify(state)).digest('hex');
   const folder=path.join(root,permit.requestId);fs.mkdirSync(folder,{recursive:true});const recordFile=path.join(folder,'result.json');
   if(fs.existsSync(recordFile)){const prior=JSON.parse(fs.readFileSync(recordFile,'utf8'));if(prior.digest!==digest)throw Error('同一请求的来源资料发生变化，未重复恢复');if(prior.status==='complete'){send(res,200,prior.result);return true;}if(!pending.has(permit.requestId))throw Error('原请求已登记但未确认完成，请先核对恢复记录');}
   if(!pending.has(permit.requestId)){
    fs.writeFileSync(recordFile,JSON.stringify({status:'running',digest,targetId:context.id,sourceAccountId:'d6upjbtu',at:new Date().toISOString()}),{mode:0o600});
    const task=(async()=>{try{
     fs.writeFileSync(path.join(folder,'source.json'),JSON.stringify(state),{mode:0o600});
     let available=false;try{const response=await fetch(context.endpoint+'/json/version',{signal:AbortSignal.timeout(2000)});available=response.ok}catch{}
     let result;
     if(available){result=await operation({action:'restore',endpoint:context.endpoint,state,backupDir:folder});}
     else{
      await backupRemoteProfile(context.id);
      const original=(await processJson(['read','d6upjbtu'])).seed;
      const pref=lifecycle.preferences[context.id];
      const seed={...mergeOriginalLogin(original,state),accountId:context.id,sourceAccountId:'d6upjbtu',restoreSession:true,urls:pref?.urls?.length?pref.urls:original.urls,nativeIdleExtensionPath:prepareNativeIdle(context.id)};
      const info=await worker(seed);if(info.accountId!==context.id)throw Error('重新连接的账号编号不符');
      Object.assign(context,{endpoint:info.endpoint,stream:info.stream,bridge:info.bridge,nativeIdleExtensionId:info.nativeIdleExtensionId,retired:false});
      await resetRemote(context.endpoint,seed.urls);
      result=await operation({action:'verify',endpoint:context.endpoint});
     }
     await persistRemoteCookies(context.endpoint,context.id);
     const saved=path.join(root,'d6upjbtu.json');if(fs.existsSync(saved))fs.copyFileSync(saved,path.join(folder,'original-login-before.json'));
     fs.writeFileSync(saved+'.tmp',JSON.stringify({profileId:'d6upjbtu',capturedAt:new Date().toISOString(),state}),{mode:0o600});fs.renameSync(saved+'.tmp',saved);
     context.originalLoginRestoredAt=new Date().toISOString();lifecycle.write();
     const value={...result,profileId:'d6upjbtu',targetId:context.id,requestId:permit.requestId};fs.writeFileSync(recordFile,JSON.stringify({status:'complete',digest,result:value}),{mode:0o600});return value;
    }catch(error){fs.writeFileSync(recordFile,JSON.stringify({status:'failed',digest,error:error.message}),{mode:0o600});throw error;}})();pending.set(permit.requestId,task);
   }
   send(res,200,await pending.get(permit.requestId));
  }catch(error){send(res,409,{ok:false,error:error.message||'原领星登录恢复未确认'});}
  return true;
 };
}
