import {createHash} from 'node:crypto';
import {readFile,writeFile,readdir,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
export const digest=x=>createHash('sha256').update(x).digest('hex');
export const normalizeEcho=x=>String(x).replace(/[\u200b-\u200d\ufeff]/g,'').replace(/\s+/g,' ').trim();
export const echoDigest=x=>digest(normalizeEcho(x));
const validUrl=x=>/^https:\/\/claude\.ai\/chat\/[a-f0-9-]{36}$/.test(x??'');
const labels={prepared:'待提交',not_sent:'尚未发送',awaiting_receipt:'提交过，等待页面回执',page_received:'原对话已出现消息',reply_completed:'回答已完成'};
export function describeDelivery(task,req,external){
 let receipt=external??req?.pageReceipt;
 const matching=r=>r&&r.taskId===task.taskId&&r.profileId===task.profileId&&r.requestId===req?.requestId&&r.url===task.conversationUrl&&validUrl(r.url);
 if(!matching(receipt))receipt=null;
 if(!receipt&&!req?.echoHash&&task.verifiedRequestId===req?.requestId&&task.verifiedAtMs&&['generating','completed'].includes(req.status)&&validUrl(task.conversationUrl))receipt={taskId:task.taskId,profileId:task.profileId,requestId:req.requestId,url:task.conversationUrl,observedAt:new Date(task.verifiedAtMs).toISOString(),source:'legacy_gateway'};
 let state=['prepared','not_sent'].includes(req?.status)?req.status:'awaiting_receipt';
 if(receipt)state=req.status==='completed'?'reply_completed':'page_received';
 return {state,label:labels[state],pageObserved:!!receipt,observedAt:receipt?.observedAt??null,source:receipt?.source??null,responseState:req?.status??'unknown',automaticResend:false};
}
export class ReceiptStore{
 constructor({root,profileId}){if(!root||!profileId)throw Error('缺少账号绑定');this.root=root;this.profileId=profileId;}
 async task(id){if(!/^[a-f0-9]{64}$/.test(id??''))throw Error('无效任务编号');const t=JSON.parse(await readFile(join(this.root,id+'.json'),'utf8'));if(t.taskId!==id||t.profileId!==this.profileId)throw Error('账号或任务不匹配');return t;}
 file(taskId,requestId){return join(this.root,'receipts',digest(this.profileId+'\0'+taskId+'\0'+requestId)+'.json');}
 async receipt(taskId,requestId){try{return JSON.parse(await readFile(this.file(taskId,requestId),'utf8'));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
 async observe(proof){
  const t=await this.task(proof.taskId),r=t.requests.find(x=>x.requestId===proof.requestId);
  if(!r||!validUrl(proof.url)||proof.url!==t.conversationUrl)throw Error('对话或请求不匹配');
  if(!r.echoHash)throw Error('历史请求缺少内容校验，保留原状态');
  if(proof.marker!==r.marker||proof.echoHash!==r.echoHash)throw Error('消息内容不匹配');
  const receipt={taskId:t.taskId,profileId:t.profileId,requestId:r.requestId,url:t.conversationUrl,echoHash:r.echoHash,observedAt:new Date().toISOString(),source:'extension'};
  await mkdir(join(this.root,'receipts'),{recursive:true});
  try{await writeFile(this.file(t.taskId,r.requestId),JSON.stringify(receipt),{flag:'wx',mode:0o600});}catch(e){if(e.code!=='EEXIST')throw e;const old=await this.receipt(t.taskId,r.requestId);if(old.echoHash!==r.echoHash)throw Error('已存回执冲突');}
  return {accepted:true,delivery:describeDelivery(t,r,await this.receipt(t.taskId,r.requestId))};
 }
 async list({offset=0,limit=20}={}){
  if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>50)throw Error('无效分页');
  const files=(await readdir(this.root)).filter(f=>/^[a-f0-9]{64}\.json$/.test(f)).sort();const selected=[];let unreadable=0;
  for(const f of files){try{const t=JSON.parse(await readFile(join(this.root,f),'utf8'));if(t.profileId===this.profileId)selected.push(t);}catch{unreadable++;}}
  selected.sort((a,b)=>(b.updatedAt??'').localeCompare(a.updatedAt??''));
  const tasks=[];
  for(const t of selected.slice(offset,offset+limit)){
   const requests=[];for(const r of (t.requests??[]).slice(-20))requests.push({requestId:r.requestId,marker:r.marker,echoHash:r.echoHash??null,delivery:describeDelivery(t,r,await this.receipt(t.taskId,r.requestId))});
   tasks.push({taskId:t.taskId,profileId:t.profileId,ownerChat:t.ownerChat??null,conversationUrl:t.conversationUrl,updatedAt:t.updatedAt,requestCount:t.requests?.length??0,showingRecent:20,requests});
  }
  return {profileId:this.profileId,tasks,total:selected.length,offset,nextOffset:offset+limit<selected.length?offset+limit:null,unreadable};
 }
}
