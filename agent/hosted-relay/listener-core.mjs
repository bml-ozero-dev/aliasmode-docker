import {readFile,writeFile,rename,mkdir,open,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
export async function atomicJson(path,value){const temp=path+'.'+randomUUID()+'.tmp';await writeFile(temp,JSON.stringify(value,null,2),'utf8');await rename(temp,path);}
export function validateComplete(s){
 if(!s||!Number.isSafeInteger(s.totalMessages)||s.totalMessages<1||!Array.isArray(s.messages)||s.messages.length!==s.totalMessages)throw Error('观测不完整');
 const sorted=[...s.messages].sort((a,b)=>a.order-b.order);
 if(sorted.some((m,i)=>m.order!==i+1||!['user','assistant'].includes(m.role)||typeof m.text!=='string'))throw Error('观测序号或身份不完整');
 return {...s,messages:sorted};
}
export function mergeSamples(samples){
 const first=samples[0],map=new Map();if(!first)throw Error('没有观测');
 for(const s of samples){
  if(s.url!==first.url||s.totalMessages!==first.totalMessages||s.busy!==first.busy||s.draft!==first.draft)throw Error('采集期间状态变化，丢弃本轮');
  for(const m of s.messages){const prior=map.get(m.order);if(prior&&JSON.stringify(prior)!==JSON.stringify(m))throw Error('采集期间正文变化，丢弃本轮');map.set(m.order,m);}
 }
 return validateComplete({...samples.at(-1),hasEarlier:false,messages:[...map.values()]});
}
export function actionableKey(s){
 if(s.problem||!s.observation||s.observation.busy||s.observation.draft)return null;
 const control=s.orders.filter(o=>o.status==='running'&&(o.cancelRequested||s.paused)).map(o=>o.id);
 if(control.length)return 'control:'+control.join(',')+':'+s.paused;
 if(s.paused)return null;
 if(s.orders.some(o=>o.status==='running'))return null;
 const pending=s.orders.filter(o=>o.status==='pending').map(o=>o.id);
 if(pending.length)return 'task:'+pending.join(',');
 // The already-awake executor owns its report. Finishing a job must not wake a second turn.
 return null;
}
export class WakeLedger{
 constructor(root){this.root=root;this.path=join(root,'listener-wakes.json');}
 async read(){try{return JSON.parse(await readFile(this.path,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;return {version:1,completed:[],pending:null};}}
 async locked(fn){await mkdir(this.root,{recursive:true});const path=join(this.root,'listener-wakes.lock');const lock=await open(path,'wx');try{return await fn();}finally{await lock.close();await unlink(path);}}
 async dispatch(key,send){return this.locked(async()=>{
  const s=await this.read();if(!key||s.completed.some(e=>e.key===key))return null;
  // A recovered fault notice carries no work. Retain its uncertain receipt without
  // replaying it, and let a distinct business/control event use the delivery slot.
  const obsolete=s.pending?.key.startsWith('fault:')&&/^(task|control):/.test(key)?s.pending:null;
  if(s.pending&&!obsolete)return null;
  const event={id:randomUUID(),key,status:'sending',createdAt:new Date().toISOString()};
  if(obsolete)s.completed.push({...obsolete,deliveryStatus:obsolete.status,status:'superseded',supersededBy:event.id,supersededAt:event.createdAt});
  s.pending=event;await atomicJson(this.path,s);
  try{event.receipt=await send(event);event.status='queued';}catch(e){event.status='unknown';event.error=String(e.message).slice(0,500);}
  await atomicJson(this.path,s);return event;
 });}
 async ack(id){return this.locked(async()=>{const s=await this.read();if(s.completed.some(e=>e.id===id))return s;
  if(s.pending?.id!==id)throw Error('唤醒事件归属不匹配');s.pending.status='acknowledged';s.pending.acknowledgedAt=new Date().toISOString();s.completed.push(s.pending);s.pending=null;await atomicJson(this.path,s);return s;
 });}
}
export const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
