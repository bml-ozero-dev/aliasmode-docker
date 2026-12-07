// The persistent browser belongs to the account manager, not to a short-lived
// tool transport. Explicit browser.close remains available through the gateway.
export async function keepBrowserWithManager(runtime,opened,installIdle=ensurePageIdleRuntime){
 if(opened.ownedByConnection){
  const result=await runtime.call('browser.detach',{profileId:opened.profileId});
  if(result?.detached!==true)throw Error('浏览器归属移交尚未确认，不能报告连接可回收');
  opened={...opened,ownedByConnection:false};
 }
 const idle=await installIdle(opened);
 if(idle?.enabled||idle?.pending)opened={...opened,pageIdle:idle};
 return opened;
}
import {ensurePageIdleRuntime} from './page-idle-runtime.mjs';
