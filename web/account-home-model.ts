import type { UiProfile } from './api';
import { profilePurpose, type ProfilePurpose } from '../profile-purpose';
export const DEFAULT_HOME_SCOPE = 'cloud';
export const HOME_SCOPES = [['cloud','云端已保存'],['operator','操控专用'],['temporary','临时调用'],['all','全部'],['local','仅本地'],['attention','待处理']] as const;
export function homePurpose(row:HomeRow):ProfilePurpose{return row.local?.purpose||profilePurpose(row.local);}
export type SyncProfile = { profileId:string; name:string; cloudSaved?:boolean|null; cloudBackupAt?:string; localExists?:boolean; running?:boolean; generation?:{debugPort:number;startedAt:number}|null; version?:string; lastSaved?:string; lastPulled?:string; locked?:boolean; pending?:boolean; reviewRequired?:boolean; localCaptureRequired?:boolean; uploadNeedsOpen?:boolean; status?:string; hasConfirmedBackup?:boolean };
export type SyncState = { csrf:string; enabled:boolean; configured:boolean; catalogStatus?:string; lastCatalogAt?:string; profiles:SyncProfile[] };
export type HomeRow = { id:string; name:string; group:string; local?:UiProfile; sync?:SyncProfile };
export function uploadPlan(p:SyncProfile){
 if(p.localExists===false)return 'unavailable';
 if(p.running)return p.generation?'current':'wait';
 return p.localCaptureRequired||p.uploadNeedsOpen?'open':'saved';
}
export function mergeHomeRows(local:UiProfile[], sync:SyncProfile[]):HomeRow[]{
 const index=new Map(sync.map(p=>[p.profileId,p]));
 const rows=local.map(p=>({id:p.id,name:p.name,group:p.group||'',local:p,sync:index.get(p.id)}));
 const ids=new Set(local.map(p=>p.id));
 // Sync history also contains removed test runs; only backed-up records are accounts here.
 const cloudOnly=sync.filter(p=>!ids.has(p.profileId)&&(p.cloudSaved===true||(p.cloudSaved==null&&!!p.cloudBackupAt)));
 return [...rows,...cloudOnly.map(p=>({id:p.profileId,name:p.name||p.profileId,group:'',sync:p}))];
}
export function describeHomeSync(p?:SyncProfile){
 const result={label:'云端待核对',hint:'尚未确认，不能视作未保存',tone:'muted',attention:true};
 if(!p||p.cloudSaved==null)return result;
 if(/你已标记登录异常/.test(p.status||''))return {...result,label:'已暂停交接',hint:'保留本机数据，登录恢复后再保存',tone:'warning'};
 if(p.localCaptureRequired||/失败|超时|错误|不是支持|不支持|不完整|不一致|过大|冲突|未通过/.test(p.status||''))return {...result,label:'需要处理',hint:p.status||'本机保存待检查',tone:'danger'};
 if(p.localExists===false)return {...result,label:p.cloudSaved?'云端有保存版本':'云端待核对',hint:p.cloudSaved?'接收到本机后再打开':'尚未确认，不能视作未保存',tone:'blue'};
 if(p.reviewRequired&&p.lastPulled)return {...result,label:'已接收，待检查登录',hint:'确认前不回传、不继续覆盖',tone:'warning'};
 if(p.pending)return {...result,label:'本机有更新',hint:p.cloudSaved?'已有云端备份，最新变化待上传':'本机修改尚未上传',tone:'warning'};
 if(p.cloudSaved)return {...result,label:'已保存到云端',hint:p.locked?'日常变化仍在本机，需主动更新':'有备份不代表最新变化已上传',tone:'blue',attention:!!p.reviewRequired};
 return {...result,label:'尚未上传',hint:'仅在本机，登录使用后再保存',tone:'muted'};
}
export function compactHomeSync(p?:SyncProfile){
 const full=describeHomeSync(p);
 if(!p||p.cloudSaved==null)return {...full,label:'待核对'};
 // This column answers whether a cloud backup exists, not whether a new upload is ready.
 if(p.localExists===false&&full.tone==='danger')return {...full,label:'备份异常'};
 if(p.cloudSaved)return {...full,label:'已备份',tone:'muted',hint:'云端已有备份。'+(full.attention?'更新前请查看详情：'+full.hint:full.hint)};
 return {...full,label:'未同步',tone:'muted'};
}
export function matchesHomeScope(row:HomeRow,scope:string){
 if(scope==='operator'||scope==='temporary')return homePurpose(row)===scope;
 if(scope==='local')return !!row.local&&row.sync?.cloudSaved===false;
 if(scope==='cloud')return homePurpose(row)==='formal'&&row.sync?.cloudSaved===true;
 if(scope==='attention')return describeHomeSync(row.sync).attention;
 return true;
}
