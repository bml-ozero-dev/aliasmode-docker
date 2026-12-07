import fs from 'node:fs/promises';import path from 'node:path';import {createHash,randomUUID} from 'node:crypto';
import {createManagedBackgroundProxy} from './managed-background-proxy.mjs';
import {openManagedTarget,diagnoseManagedTarget,refreshManagedTarget} from './managed-target-session.mjs';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const schema={type:'object',properties:{profileId:{type:'string'},requestId:{type:'string'}},required:['profileId','requestId'],additionalProperties:false};
export const AMAZON_BACKGROUND_CONTINUE_TOOLS=[
 {name:'aliasmode_amazon_continue_once',description:'执行本机已落盘的单条研究续问；绑定原页和完整前序问答，不切页、不重发，不接受临时脚本或问题。',inputSchema:schema,annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:true}},
 {name:'aliasmode_amazon_continue_read',description:'只读核对指定续问结果并保存原答；发送结果未知时也绝不重新发送。',inputSchema:schema,annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true}},
 {name:'aliasmode_amazon_continue_diagnose',description:'只读诊断已记录请求的明确原页连接，不执行网页脚本、不提问、不切页。',inputSchema:schema,annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}},
 {name:'aliasmode_amazon_refresh_bound',description:'用户允许刷新后，仅后台刷新此请求已绑定的原页面一次。不切页、不重启浏览器、不发送问题；可能丢失未提交输入。',inputSchema:schema,annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:true}},
 {name:'aliasmode_amazon_continue_inspect',description:'只读核对已绑定原页的问答连续性与草稿状态。不发送、不切页，不消耗先前一次只读授权。',inputSchema:schema,annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}}
];
// Fixed DOM code adapted from this project's original relay. No global relay,
// focus, activation, navigation, screenshots, or input clearing is installed.
function snapshot(){
 const visible=e=>{const r=e?.getBoundingClientRect();return !!r&&r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden';};
 const unique=selector=>{const list=[...document.querySelectorAll(selector)].filter(visible);if(list.length!==1)throw Error('购物助手控件不是唯一可见对象：'+selector);return list[0];};
 const root=unique('#rufus-react-renderer'),input=unique('#rufus-text-area'),submit=unique('#rufus-submit-button');
 const items=[...root.children].filter(e=>e.querySelector('.rufus-customer-text-wrap')?.textContent.trim());
 if(items.length>8)throw Error('当前问题数量超过本次绑定范围');
 const turns=items.map(e=>{
  const q=e.querySelector('.rufus-customer-text-wrap'),text=(e.innerText||e.textContent||'').trim();if(text.length>60000)throw Error('原答超过读取边界');
  const clone=e.cloneNode(true);for(const n of clone.querySelectorAll('.rufus-customer-text-wrap,[data-section-class="CustomerText"],[data-section-class="FeedbackControls"],button,script,style,textarea,input,svg,.rufus-sr-only'))n.remove();
  for(const n of clone.querySelectorAll('div,p,li,br,h1,h2,h3,h4,tr'))n.append('\n');
  const sources=[...e.querySelectorAll('a[href]')].map(a=>({text:(a.innerText||a.textContent||'').trim(),url:a.href})).filter(s=>/^https?:\/\//.test(s.url));
  return {question:(q.innerText||q.textContent||'').trim(),text,complete:!!e.querySelector('[data-section-class="FeedbackControls"]'),sourceTurnId:e.id||null,answer:clone.textContent.trim().replace(/\n{3,}/g,'\n\n'),sources};
 });
 return {root,input,submit,value:{url:location.origin+location.pathname,turns,turnCount:items.length,busy:[...document.querySelectorAll('#rufus-conversation-loader-container')].some(visible),draftPresent:!!input.value}};
}
function prefix(value,g){
 if(value.url!=='https://www.amazon.com'+g.path||value.turns.length<g.expectedTurns.length)throw Error('前序页面或问答数量不一致');
 for(let i=0;i<g.expectedTurns.length;i++){const a=value.turns[i],b=g.expectedTurns[i];if(a.question!==b.question||a.text!==b.text||!a.complete)throw Error('前序问答已改变，未发送或接收其他对话');}
}
async function send(g){
 const before=snapshot();prefix(before.value,g);
 if(before.value.turnCount!==g.expectedTurns.length||before.value.busy)throw Error('原页正在生成或出现其他问题');
 if(before.value.draftPresent)throw Error('原页已有草稿，未覆盖');
 if(before.input.tagName!=='TEXTAREA'||before.input.disabled||before.input.readOnly||before.input.maxLength>0&&g.prompt.length>before.input.maxLength)throw Error('输入框不支持本次问题');
 const doc=document,url=location.href;
 Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(before.input,g.prompt);
 before.input.dispatchEvent(new Event('input',{bubbles:true}));before.input.dispatchEvent(new Event('change',{bubbles:true}));
 await new Promise(r=>setTimeout(r,180));
 const final=snapshot();prefix(final.value,g);
 if(document!==doc||location.href!==url||final.root!==before.root||final.input!==before.input||final.submit!==before.submit||!before.input.isConnected||!before.submit.isConnected||final.value.turnCount!==g.expectedTurns.length||final.value.busy||final.input.value!==g.prompt||final.submit.disabled||final.submit.getAttribute('aria-disabled')==='true')throw Error('发送前页面或输入状态改变，保留输入且不重发');
 // No await between the final checks and the one permitted click.
 final.submit.click();return {clicked:true,requestId:g.requestId,status:'waiting',previousCount:g.expectedTurns.length};
}
function read(g){const current=snapshot().value;prefix(current,g);const n=g.expectedTurns.length;if(current.turns.length>n+1||current.turns[n]&&current.turns[n].question!==g.prompt)throw Error('出现其他问题，拒绝混入本次回答');return current;}
export function continuationScript(action,grant){if(!['send','read','inspect'].includes(action))throw Error('不支持操作');const g={path:grant.path,prompt:grant.prompt,requestId:grant.requestId,expectedTurns:grant.expectedTurns};return `(()=>{const snapshot=${snapshot.toString()};const prefix=${prefix.toString()};${action==='inspect'?'return snapshot().value;':`return (${(action==='send'?send:read).toString()})(${JSON.stringify(g)});`}})()`;}

export class AmazonBackgroundContinue{
 constructor({root=path.join(process.env.ACCOUNT_BROWSER_DATA || '/data/account-browser', 'background-continuations'),status,connect,proxyFactory=createManagedBackgroundProxy}={}){Object.assign(this,{root,status,connect,proxyFactory});this.live=new Map();this.queues=new Map();}
 file(id,suffix){return path.join(this.root,id+suffix);}
 async save(id,value){const temp=this.file(id,'.receipt.'+randomUUID()+'.tmp'),handle=await fs.open(temp,'wx');try{await handle.writeFile(JSON.stringify(value,null,2));await handle.sync();}finally{await handle.close();}await fs.rename(temp,this.file(id,'.receipt.json'));}
 async load(args,{forSend=false}={}){
  if(!args||Object.keys(args).some(k=>!['profileId','requestId'].includes(k))||typeof args.profileId!=='string'||!/^[a-f0-9-]{36}$/i.test(args.requestId||''))throw Error('必须指定本机请求编号和账号');
  const g=JSON.parse(await fs.readFile(this.file(args.requestId,'.json'),'utf8'));
  if(g.requestId!==args.requestId||g.profileId!==args.profileId||g.mode!=='one-continue'||g.origin!=='https://www.amazon.com'||!/^[A-Za-z0-9_-]{1,128}$/.test(g.targetId||'')||typeof g.path!=='string'||!g.path.startsWith('/')||g.path.includes('?')||typeof g.prompt!=='string'||!g.prompt.trim()||g.prompt.length>4000||!Array.isArray(g.expectedTurns)||g.expectedTurns.length<1||g.expectedTurns.length>7||g.expectedTurns.some(t=>typeof t.question!=='string'||typeof t.text!=='string'||!t.text||t.text.length>60000||t.complete!==true)||!Number.isFinite(g.createdAt)||!Number.isFinite(g.expiresAt)||g.expiresAt<=g.createdAt||g.expiresAt-g.createdAt>1800000||forSend&&g.expiresAt<=Date.now())throw Error('请求目标、完整前序问答或有效期不合格');
  return g;
 }
 async open(g){
  if(!this.connect)return openManagedTarget(g,{status:this.status});
  const initial=await this.status(g.profileId);if(initial?.running!==true||initial.engine==='firefox'||initial.profileId&&initial.profileId!==g.profileId)throw Error('指定账号环境未运行');
  const u=new URL(initial.ws);if(!['ws:','wss:'].includes(u.protocol)||!['localhost','127.0.0.1','[::1]'].includes(u.hostname)||u.username||u.password)throw Error('管理器未提供本机连接');
  const browser=await this.connect(initial.ws,{timeout:10000});let proxy,lease;
  try{
   const metadata=await browser.newBrowserCDPSession();let info;try{info=(await metadata.send('Target.getTargetInfo',{targetId:g.targetId})).targetInfo;}finally{await metadata.detach().catch(()=>{});}
   const loc=new URL(info.url);if(info.targetId!==g.targetId||info.type!=='page'||loc.origin!==g.origin||loc.pathname!==g.path)throw Error('指定原页位置已改变');
   proxy=this.proxyFactory({getManagedBrowser:async profileId=>{const s=await this.status(profileId);if(profileId!==g.profileId||!s.running||s.ws!==initial.ws||s.profileId&&s.profileId!==g.profileId)throw Error('受管连接已改变');return {profileId,browser,running:true,connectionEpoch:g.requestId};}});
   lease=await proxy.bindExisting({profileId:g.profileId,targetId:g.targetId,origin:g.origin,path:g.path,bindingNonce:g.requestId});return {browser,proxy,lease};
  }catch(e){if(lease)await proxy.releaseLease(lease).catch(()=>{});await browser.close().catch(()=>{});throw e;}
 }
 async release(id){const c=this.live.get(id);if(c){this.live.delete(id);await c.proxy.releaseLease(c.lease).catch(()=>{});await c.browser.close().catch(()=>{});}}
 async start(args){
  const g=await this.load(args,{forSend:true}),id=g.requestId;
  const claim=await fs.open(this.file(id,'.claimed'),'wx');await claim.sync();await claim.close();
  const lock=this.file('target-'+hash([g.profileId,g.targetId]),'.lock');
  let c,dispatching=false,locked=false;
  const r={requestId:id,profileId:g.profileId,targetId:g.targetId,manifestHash:hash(g),prompt:g.prompt,status:'prepared',sent:false,at:new Date().toISOString()};
  await this.save(id,r);
  try{
   const handle=await fs.open(lock,'wx');await handle.writeFile(id);await handle.sync();await handle.close();locked=true;
   c=await this.open(g);this.live.set(id,c);r.documentId=c.lease.documentId;r.leaseId=c.lease.leaseId;r.transport='managed-exact-target';r.status='dispatching';await this.save(id,r);dispatching=true;
   const result=await c.proxy.evaluateLease({...c.lease,requestId:id,script:continuationScript('send',g)});
   if(result.value?.clicked!==true||result.value.requestId!==id)throw Error('发送回执不能确认');
   r.status='waiting';r.sent=true;r.sendReceipt=result.value;r.protocolTrace=c.trace?.slice();await this.save(id,r);return r;
  }catch(e){r.status=dispatching?'unknown':'blocked';r.sent=dispatching?null:false;r.error=e.message;await this.save(id,r);await this.release(id);if(locked&&!dispatching)await fs.unlink(lock).catch(()=>{});return r;}
 }
 read(args){const key=args?.requestId;const prior=this.queues.get(key)||Promise.resolve();const job=prior.then(()=>this.readInside(args));this.queues.set(key,job.catch(()=>{}));return job;}
 async readInside(args){
  const g=await this.load(args),id=g.requestId,r=JSON.parse(await fs.readFile(this.file(id,'.receipt.json'),'utf8'));
  if(r.manifestHash!==hash(g))throw Error('请求资料已改变');if(r.status==='complete'||r.status==='blocked')return {...r,fromArchive:true};
  let c=this.live.get(id),sameDocument=!!c;
  try{
   if(!c){c=await this.open(g);this.live.set(id,c);}
   const result=await c.proxy.evaluateLease({...c.lease,requestId:id+'-read-'+randomUUID(),script:continuationScript('read',g)}),value=result.value,turn=value.turns[g.expectedTurns.length];
   const signature=turn?hash(turn):null,stable=signature&&signature===r.lastSignature&&Date.now()-r.lastChangedAt>=2000;
   if(signature!==r.lastSignature){r.lastSignature=signature;r.lastChangedAt=Date.now();}
   r.snapshot=value;r.readAt=new Date().toISOString();r.sameDocumentVerified=sameDocument&&r.documentId===c.lease.documentId;r.protocolTrace=c.trace?.slice();
   r.status=turn?.complete&&turn.answer&&!value.busy&&!value.draftPresent&&stable&&r.sameDocumentVerified?'complete':'waiting';
   // A reconnect can only return observations, not retrospectively prove the
   // original execution context. It never enables another send.
   if(!r.sameDocumentVerified)r.status='unknown';
   if(r.status==='complete'){r.answer={...turn,requestId:id,status:'complete',pageUrl:value.url,accountContextMayInfluence:true,boundary:'既有会话续问原答，不证明新会话或本品事实'};r.answerHash=hash(r.answer);}
   await this.save(id,r);
   if(r.status==='complete'){await this.release(id);await fs.unlink(this.file('target-'+hash([g.profileId,g.targetId]),'.lock')).catch(()=>{});}
   return r;
  }catch(e){r.status='unknown';r.readError=e.message;await this.save(id,r);await this.release(id);return r;}
 }
 async close(){for(const id of [...this.live.keys()])await this.release(id);}
 async diagnose(args){const g=await this.load(args),r=await diagnoseManagedTarget(g,{status:this.status});await fs.writeFile(this.file(g.requestId,'.diagnostic.json'),JSON.stringify(r,null,2));return r;}
 async inspect(args){const g=await this.load(args),c=await this.open(g);try{const {value}=await c.proxy.evaluateLease({...c.lease,requestId:g.requestId+'-inspect-'+randomUUID(),script:continuationScript('inspect',g)});const continuityMatch=value.turnCount===g.expectedTurns.length&&value.turns.every((t,i)=>t.complete&&t.question===g.expectedTurns[i].question&&t.text===g.expectedTurns[i].text);const r={requestId:g.requestId,targetId:g.targetId,continuityMatch,readyToContinue:continuityMatch&&!value.busy&&!value.draftPresent,result:value,sent:false,at:new Date().toISOString()};await fs.writeFile(this.file(g.requestId,'.preflight.json'),JSON.stringify(r,null,2));return r;}finally{await c.proxy.releaseLease(c.lease).catch(()=>{});await c.browser.close().catch(()=>{});}}
 async refresh(args){const g=await this.load(args),file=this.file(g.requestId,'.refresh.json');const h=await fs.open(file,'wx');await h.writeFile(JSON.stringify({requestId:g.requestId,status:'prepared',at:new Date().toISOString()}));await h.sync();await h.close();const save=async value=>{const h=await fs.open(file,'w');try{await h.writeFile(JSON.stringify({requestId:g.requestId,at:new Date().toISOString(),...value},null,2));await h.sync();}finally{await h.close();}};const r=await refreshManagedTarget(g,{status:this.status,beforeReload:()=>save({status:'dispatching',profileId:g.profileId,targetId:g.targetId})});await save(r);return r;}
}
