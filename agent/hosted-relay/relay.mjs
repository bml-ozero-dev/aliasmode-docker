import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile,rename,open,unlink} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {composeDialogue,archiveConclusion} from './dialogue.mjs';
import {normalizeEcho} from './page-command.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const norm=normalizeEcho;
const required=(s,name,max=24000)=>{if(typeof s!=='string'||!s.trim()||s.length>max)throw Error(`无效${name}`);return s.trim();};
const actions=new Set(['执行','暂停','取消','恢复']);

export function parseOrders(text){
 const orders=[];let fence=null,lines=null;
 for(const raw of text.split(/\r?\n/)){
  const line=raw.trim();
  if(/^(?:```|~~~)/.test(line)){const token=line.slice(0,3);if(!fence)fence=token;else if(fence===token)fence=null;continue;}
  if(fence||line.startsWith('>'))continue;
  if(line==='【交给执行助手】'){if(lines)throw Error('工作单标记嵌套');lines=[];continue;}
  if(line==='【交接结束】'){
   if(!lines)throw Error('缺少开始标记');
   const fields={};let key;
   for(const entry of lines){const m=entry.match(/^(任务编号|操作|内容|完成标准)[：:](.*)$/);
    if(m){key=m[1];if(Object.hasOwn(fields,key))throw Error('工作单字段重复');fields[key]=m[2].trim();}
    else if(key)fields[key]+='\n'+entry;else if(entry)throw Error('工作单包含无归属字段');
   }
   const id=required(fields['任务编号'],'任务编号',80);
   if(!/^[\p{L}\p{N}_.-]+$/u.test(id))throw Error('任务编号包含非法字符');
   const action=required(fields['操作'],'操作',10);if(!actions.has(action))throw Error('未知操作');
   const content=required(fields['内容'],'内容',16000);
   const completion=action==='执行'?required(fields['完成标准'],'完成标准',2000):(fields['完成标准']||'');
   orders.push({id,action,content,completion});lines=null;continue;
  }
  if(lines)lines.push(raw);
 }
 if(lines)throw Error('工作单尚未完整闭合');
 return orders;
}

export class Relay{
 constructor(root){this.root=resolve(root);this.path=join(this.root,'relay-state.json');}
 async status(){return JSON.parse(await readFile(this.path,'utf8'));}
 async prepareDialogue(input){return this.transact(s=>{
  const exchange=composeDialogue(s,input);
  return {state:s,value:{args:{taskId:s.binding.taskId,requestId:exchange.requestId,prompt:exchange.prompt},topicId:exchange.topicId,round:exchange.round,escalateToUser:exchange.escalateToUser}};
 });}
 async transact(fn){
  await mkdir(this.root,{recursive:true});let lock;
  try{lock=await open(join(this.root,'relay.lock'),'wx');}catch(e){if(e.code==='EEXIST')throw Error('账本正在处理；中断锁需要核对，禁止自动抢占');throw e;}
  try{
   await lock.writeFile(JSON.stringify({pid:process.pid,at:new Date().toISOString()}));
   let s;try{s=await this.status();}catch(e){if(e.code!=='ENOENT')throw e;}
   const result=await fn(s);
   if(result.state){result.state.updatedAt=new Date().toISOString();const temp=this.path+'.'+randomUUID()+'.tmp';await writeFile(temp,JSON.stringify(result.state,null,2),'utf8');await rename(temp,this.path);}
   return result.value;
  }finally{await lock.close();await unlink(join(this.root,'relay.lock'));}
 }
 async init(binding){
  for(const k of ['profileId','taskId','conversationUrl','ownerChat','authorization'])required(binding[k],k);
  if(!/^https:\/\/claude\.ai\/chat\/[a-f0-9-]{36}$/.test(binding.conversationUrl))throw Error('无效对话地址');
  return this.transact(s=>{if(s){if(JSON.stringify(s.binding)!==JSON.stringify(binding))throw Error('已有绑定，不可替换');return {value:s};}
   const state={version:1,binding,paused:false,problem:null,lastOrder:0,messages:[],orders:[],controls:[],observation:null};return {state,value:state};});
 }
 async ingest(snapshot){return this.transact(async s=>{
  if(!s)throw Error('尚未绑定');if(snapshot.url!==s.binding.conversationUrl)throw Error('对话地址不匹配');
  if(!Array.isArray(snapshot.messages)||!Number.isFinite(Date.parse(snapshot.observedAt)))throw Error('观测格式无效');
  const evidenceFile='observation-'+randomUUID()+'.json';await writeFile(join(this.root,evidenceFile),JSON.stringify(snapshot,null,2),'utf8');
  s.observation={at:snapshot.observedAt,busy:!!snapshot.busy,draft:!!snapshot.draft,evidenceFile};
  const total=snapshot.totalMessages,tail=Math.max(0,...snapshot.messages.map(m=>m.order));
  const numbers=snapshot.messages.map(m=>m.order).sort((a,b)=>a-b);
  if(!Number.isSafeInteger(total)||total<1||numbers.length!==total||numbers.some((n,i)=>n!==i+1)||tail!==total||total<s.lastOrder){
   if(!s.problem||s.problem.startsWith('历史缺口'))s.problem='历史缺口：当前观测没有完整覆盖对话最新消息';
   return {state:s,value:this.summary(s)};
  }
  if(s.problem?.startsWith('历史缺口'))s.problem=null;
  const sorted=[...snapshot.messages].sort((a,b)=>a.order-b.order);
  for(const m of sorted){
   if(!Number.isSafeInteger(m.order)||m.order<1||!['user','assistant'].includes(m.role)||typeof m.text!=='string'){s.problem='消息结构未知，停止接单';break;}
   const prior=s.messages.find(x=>x.order===m.order),digest=hash(m.role+'\0'+m.text);
   if(prior){if(prior.hash!==digest){s.problem=`已处理消息被改写：${m.order}`;break;}
    if(m.commandText!==undefined){const commandHash=hash(m.role+'\0'+m.commandText);if(prior.commandHash&&prior.commandHash!==commandHash){s.problem=`已处理消息的执行格式被改写：${m.order}`;break;}Object.assign(prior,{commandText:m.commandText,commandHash,excludedBlockCount:m.excludedBlockCount||0});}
    continue;}
   if(m.order!==s.lastOrder+1){s.problem=`历史缺口：需要第 ${s.lastOrder+1} 条消息，当前从 ${m.order} 开始`;break;}
   if(m.role==='assistant'&&(!m.finished||snapshot.busy))break;
   s.messages.push({...m,hash:digest,...(m.commandText!==undefined?{commandHash:hash(m.role+'\0'+m.commandText)}:{})});s.lastOrder=m.order;
   if(m.role==='user'){
    const text=m.text.trim();
    if(/^(暂停|停止|先停一下|停一下|取消全部|停止监听)[。！!\s]*$/.test(text)){s.paused=true;s.pauseSource='user';}
    if(/^(继续|恢复|继续执行)[。！!\s]*$/.test(text)){s.paused=false;s.pauseSource=null;}
    const body=norm(text.replace(/^\[协作请求:[^\]]+\]\s*/,''));
    for(const exchange of s.dialogue?.exchanges||[])if(norm(exchange.prompt)===body)exchange.userMessageOrder=m.order;
    for(const order of s.orders){const report=order.report;if(report&&norm(text.replace(/^\[协作请求:[^\]]+\]\s*/,''))===norm(report.prompt)){report.status='delivered';report.deliveredAt=snapshot.observedAt;report.messageOrder=m.order;const exchange=s.dialogue?.exchanges.find(e=>e.requestId===report.requestId);if(exchange)exchange.userMessageOrder=m.order;}}
    continue;
   }
   const previousUser=s.messages.filter(x=>x.role==='user'&&x.order<m.order).at(-1);
   const exchange=s.dialogue?.exchanges.find(e=>e.userMessageOrder===previousUser?.order);
   if(exchange)archiveConclusion(s,exchange.requestId,m.text,m.order);
   let parsed;try{parsed=parseOrders(m.commandText??m.text);}catch(e){s.problem=e.message;break;}
   for(const command of parsed){
    if(command.action!=='执行'){
     s.controls.push({...command,messageOrder:m.order});
     if(command.action==='暂停'){s.paused=true;if(s.pauseSource!=='user')s.pauseSource='assistant';}
     if(command.action==='恢复'&&s.pauseSource!=='user'){s.paused=false;s.pauseSource=null;}
     if(command.action==='取消'){const target=s.orders.find(o=>o.id===command.id);if(target){target.cancelRequested=true;if(target.status==='pending')target.status='cancelled';}}
     continue;
    }
    const digest=hash(JSON.stringify(command)),existing=s.orders.find(o=>o.id===command.id);
    if(existing){if(existing.hash!==digest)s.problem=`任务编号内容冲突：${command.id}`;continue;}
    const cancelled=s.controls.some(c=>c.action==='取消'&&c.id===command.id);
    s.orders.push({...command,hash:digest,status:cancelled?'cancelled':'pending',cancelRequested:cancelled,messageOrder:m.order,createdAt:snapshot.observedAt});
   }
  }
  return {state:s,value:this.summary(s)};
 });}
 summary(s){return {binding:s.binding,paused:s.paused,problem:s.problem,lastOrder:s.lastOrder,observation:s.observation,orders:s.orders.map(({id,status,cancelRequested,report})=>({id,status,cancelRequested:!!cancelRequested,reportStatus:report?.status||null}))};}
 available(s){return !s.paused&&!s.problem&&s.observation&&!s.observation.busy&&!s.observation.draft&&Date.now()-Date.parse(s.observation.at)<120000&&Date.now()-Date.parse(s.observation.at)>=-10000;}
 async claim(){return this.transact(s=>{
  const order=this.available(s)&&!s.orders.some(o=>o.status==='running')?s.orders.find(o=>o.status==='pending'):null;
  if(order){order.status='running';order.startedAt=new Date().toISOString();}
  return {state:s,value:{order:order||null,summary:this.summary(s),userContext:order?s.messages.filter(m=>m.role==='user'):[]}};
 });}
 async finish(id,result){return this.transact(s=>{
  const order=s.orders.find(o=>o.id===id);if(!order||order.status!=='running')throw Error('任务必须先领取，禁止重复完成');
  if(!['completed','blocked','cancelled','failed'].includes(result.status))throw Error('结果状态无效');
  required(result.summary,'结果摘要',16000);if(!Array.isArray(result.evidence)||!result.evidence.length||result.evidence.some(x=>typeof x!=='string'||!x.trim()))throw Error('需要实际验证证据');
  if(JSON.stringify(result).length>20000)throw Error('结果过长，请引用本地证据文件');
  order.status=result.status;order.result=result;order.finishedAt=new Date().toISOString();
  const requestId='relay-report-'+hash(s.binding.taskId+'\0'+id).slice(0,40);
  const body=`【执行助手回报】\n任务编号：${id}\n状态：${({completed:'已完成',blocked:'受阻',cancelled:'已取消',failed:'失败'})[result.status]}\n结果：${result.summary}\n验证：\n${result.evidence.map(x=>'- '+x).join('\n')}\n【回报结束】`;
  const options=result.dialogue||{};
  const prompt=composeDialogue(s,{topicId:options.topicId||id,requestId,purpose:options.purpose||'审查本次实际执行结果并向用户解释',authorization:options.authorization||'讨论',materials:body,source:`本地执行账本，任务${id}的结果与验证证据`,...(options.questions?{questions:options.questions}:{}),disagreement:!!options.disagreement,decisionArea:options.decisionArea||'技术实现'}).prompt;
  order.report={requestId,prompt,status:'queued'};return {state:s,value:order};
 });}
 async prepareReport(id){return this.transact(s=>{
  const order=s.orders.find(o=>o.id===id),report=order?.report;if(!report)throw Error('没有已保存的回报');
  if(!this.available(s)||report.status!=='queued')return {value:{dispatch:false,status:report.status,summary:this.summary(s)}};
  if(s.orders.some(o=>o.report?.status==='sending'&&o.id!==id))return {value:{dispatch:false,status:'other_send_unknown'}};
  report.status='sending';report.preparedAt=new Date().toISOString();
  const args={taskId:s.binding.taskId,requestId:report.requestId,prompt:report.prompt};
  return {state:s,value:{dispatch:true,args}};
 });}
 async receipt(id,result){return this.transact(s=>{
  const order=s.orders.find(o=>o.id===id),report=order?.report;if(!report)throw Error('无发送记录');
  if(result.taskId!==s.binding.taskId||result.requestId!==report.requestId||result.conversationUrl!==s.binding.conversationUrl)throw Error('回执归属不匹配');
  report.receipt=result;
  if(result.status==='not_sent')report.status='not_sent';
  // Completion acknowledgement is evidence of matching submitted request; an unknown response remains sending.
  if(result.status==='completed'&&result.verifiedLive===true){report.status='delivered';report.deliveredAt=new Date().toISOString();}
  return {state:s,value:report};
 });}
}
