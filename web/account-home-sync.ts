import {uploadPlan,type SyncProfile,type SyncState} from './account-home-model';

export type SyncTarget={id:string;name:string};
export type SyncResult=SyncTarget&{kind:'saved'|'blocked'|'failed';message:string};
type Dependencies={read:()=>Promise<SyncState>;call:(path:string,body:object)=>Promise<any>;progress:(text:string)=>void;result:(result:SyncResult)=>void};

export async function uploadOneAccount(target:SyncTarget,deps:Pick<Dependencies,'read'|'call'|'progress'>&{open:(id:string)=>Promise<any>}){
 const state=await deps.read();
 if(!state.enabled)throw Error('请先连接云端');
 let p=state.profiles.find(p=>p.profileId===target.id);
 if(!p||p.localExists===false)throw Error('此账号尚未接收到本机，不能上传');
 if(uploadPlan(p)==='open'){
  const firstSave=p.cloudSaved===false&&!p.lastSaved&&!p.lastPulled&&!p.localCaptureRequired&&!/你已标记登录异常/.test(p.status||'');
  if(!firstSave)throw Error('云端备份仍在。更新前需先启动此账号，确认页面正常后再点“更新云端”。');
  deps.progress('正在准备新建账号 '+target.name+'，随后同步到云端');
  const opened=await deps.open(target.id);
  if(opened.ok===false)throw Error(opened.error||'账号未能启动，未同步');
  p=(await deps.read()).profiles.find(p=>p.profileId===target.id);
 }
 if(!p||p.localExists===false||uploadPlan(p)==='wait'||uploadPlan(p)==='open')throw Error('账号状态尚未就绪，未上传旧数据，请稍后再试');
 const current=uploadPlan(p)==='current';
 deps.progress('正在同步 '+target.name+' · 保存并回读核对');
 const data=await deps.call(current?'/local/wps-save-current':'/local/wps-lock',{
  profileId:target.id,confirmed:true,source:current?'running':'saved',
  ...(current?{reviewGeneration:p.generation}:{})
 });
 const saved=data.profiles?.find((v:SyncProfile)=>v.profileId===target.id);
 if(!saved?.locked||saved.reviewRequired||!saved.lastSaved)throw Error('云端保存结果尚未确认，请刷新状态核对，勿重复提交');
 return saved;
}

export function batchUploadBlock(p?:SyncProfile){
 if(!p||p.localExists===false)return '账号已不在本机，未上传';
 if(/你已标记登录异常/.test(p.status||''))return '已暂停同步，请先检查账号登录';
 if(p.reviewRequired&&p.lastPulled)return '接收的账号尚未确认登录，请先打开检查，再单独采集上传';
 if(uploadPlan(p)==='open')return '需先打开账号，再采集上传；现有备份已保留';
 if(uploadPlan(p)==='wait')return '账号正在启动或关闭，请稍后再同步';
 return null;
}

// Each account is independently verified; an error must not hide later results.
export async function syncLocalAccounts(targets:SyncTarget[],deps:Dependencies){
 const results:SyncResult[]=[];
 const record=(value:SyncResult)=>{results.push(value);deps.result(value)};
 const unique=[...new Map(targets.map(t=>[t.id,t])).values()];
 for(const [index,target] of unique.entries()){
  deps.progress(`正在同步 ${index+1} / ${unique.length} · ${target.name}`);
  try{
   const state=await deps.read();
   if(!state.enabled)throw Error('云端连接已断开，请检查连接设置');
   const p=state.profiles.find(p=>p.profileId===target.id);
   const reason=batchUploadBlock(p);
   if(reason){record({...target,kind:'blocked',message:reason});continue}
   const current=uploadPlan(p!)==='current';
   const data=await deps.call(current?'/local/wps-save-current':'/local/wps-lock',{
    profileId:target.id,confirmed:true,source:current?'running':'saved',
    ...(current?{reviewGeneration:p!.generation}:{})
   });
   const saved=data.profiles?.find((v:SyncProfile)=>v.profileId===target.id);
   if(!saved?.locked||saved.reviewRequired||!saved.lastSaved)throw Error('上传结果尚未确认，请刷新状态核对，勿重复提交');
   record({...target,kind:'saved',message:'已上传并回读核对'});
  }catch(error){record({...target,kind:'failed',message:error instanceof Error?error.message:String(error)})}
 }
 deps.progress('正在同步已保存的共用设置');
 try{
  const data=await deps.call('/local/wps-shared-upload',{});
  if(!data.cloudVersion||data.dirty)throw Error('共用设置上传结果尚未确认');
  record({id:'shared-settings',name:'共用设置',kind:'saved',message:'已上传保存的收藏、启动网页和扩展设置'});
 }catch(error){record({id:'shared-settings',name:'共用设置',kind:'failed',message:error instanceof Error?error.message:String(error)})}
 return results;
}

export function syncSummary(results:SyncResult[]){
 const accounts=results.filter(r=>r.id!=='shared-settings');
 const saved=accounts.filter(r=>r.kind==='saved').length;
 const blocked=accounts.filter(r=>r.kind==='blocked').length;
 const failed=accounts.filter(r=>r.kind==='failed').length;
 const shared=results.find(r=>r.id==='shared-settings');
 return `已上传 ${saved} 个账号${blocked?` · ${blocked} 个待处理`:''}${failed?` · ${failed} 个失败`:''}${shared?` · 共用设置${shared.kind==='saved'?'已上传':'未完成'}`:''}`;
}
