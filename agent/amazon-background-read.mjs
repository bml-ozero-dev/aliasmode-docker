import fs from 'node:fs/promises';import path from 'node:path';import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
import {createManagedBackgroundProxy} from './managed-background-proxy.mjs';
const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export const AMAZON_BACKGROUND_READ_TOOL={name:'aliasmode_amazon_read_existing',description:'凭本机一次性授权，只读指定账号的明确亚马逊原页。不切换标签、不打开新页、不发送问题；授权使用后不自动重复。',inputSchema:{type:'object',properties:{profileId:{type:'string'},grantId:{type:'string'}},required:['profileId','grantId'],additionalProperties:false},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}};
// Fixed local reader, not supplied by callers or external page text. No relay
// installation, page-global writes, focus calls, input writes, or click calls.
const readScript=`(()=>{
 const roots=[...document.querySelectorAll('#rufus-react-renderer')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden';});
 if(roots.length!==1)throw Error('指定原页未找到唯一可见的购物助手');
 const root=roots[0],items=[...root.children].filter(e=>e.querySelector('.rufus-customer-text-wrap')?.textContent.trim());
 const turns=items.slice(0,8).map(e=>{const q=e.querySelector('.rufus-customer-text-wrap');const text=(e.innerText||e.textContent||'').trim();return {question:(q.innerText||q.textContent||'').trim(),text:text.slice(0,60000),truncated:text.length>60000,complete:!!e.querySelector('[data-section-class="FeedbackControls"]')};});
 const input=root.querySelector('textarea,input[type="text"]');
 return {url:location.origin+location.pathname,turns,turnCount:items.length,truncated:items.length>8,draftPresent:input?!!input.value:null};
})()`;
export class AmazonBackgroundRead{
 constructor({root,status,connect=(...args)=>chromium.connectOverCDP(...args),proxyFactory=createManagedBackgroundProxy}={}){this.root=root||path.resolve(app,'../../data/account-browser/background-read-grants');this.status=status;this.connect=connect;this.proxyFactory=proxyFactory;}
 async read(args){
  if(!args||Object.keys(args).some(k=>!['profileId','grantId'].includes(k))||typeof args.profileId!=='string'||!/^[a-f0-9-]{36}$/i.test(args.grantId||''))throw Error('只接受明确账号与本机只读授权编号');
  const {profileId,grantId}=args,grant=JSON.parse(await fs.readFile(path.join(this.root,grantId+'.json'),'utf8'));
  if(grant.profileId!==profileId||grant.mode!=='one-read'||grant.origin!=='https://www.amazon.com'||typeof grant.targetId!=='string'||!grant.targetId||typeof grant.path!=='string'||!grant.path.startsWith('/')||grant.path.includes('?')||!Number.isFinite(grant.expiresAt)||grant.expiresAt<=Date.now()||grant.expiresAt-grant.createdAt>1800000)throw Error('只读授权目标不符或已过期');
  const claim=await fs.open(path.join(this.root,grantId+'.claimed'),'wx');await claim.close();
  let browser,proxy,lease,endpoint,phase='status',readStarted=false;
  const persist=v=>fs.writeFile(path.join(this.root,grantId+'.receipt.json'),JSON.stringify(v,null,2));
  const info={grantId,profileId,targetId:grant.targetId,path:grant.path,at:new Date().toISOString(),sent:false};
  try{
   const initial=await this.status(profileId);
   if(initial?.running!==true||initial.engine==='firefox'||initial.profileId&&initial.profileId!==profileId)throw Error('授权账号环境当前未运行');
   const address=new URL(initial.ws);if(!['ws:','wss:'].includes(address.protocol)||!['127.0.0.1','localhost','[::1]'].includes(address.hostname)||address.username||address.password)throw Error('管理器没有提供有效本机连接');
   endpoint=initial.ws;phase='managed-connect';browser=await this.connect(endpoint,{timeout:10000});
   // Only inspect the explicitly authorized target. Missing targets never cause
   // a fallback to the currently active page or another Amazon page.
   phase='target-preflight';const metadata=await browser.newBrowserCDPSession();let targetInfo;
   try{({targetInfo}=await metadata.send('Target.getTargetInfo',{targetId:grant.targetId}));}catch{throw Error('授权的9002目标页面已不可用；未选择其他页面');}finally{await metadata.detach().catch(()=>{});}
   const location=new URL(targetInfo.url);
   if(targetInfo.targetId!==grant.targetId||targetInfo.type!=='page'||location.origin!==grant.origin||location.pathname!==grant.path)throw Error('授权目标的页面位置已变化；未读取正文');
   const epoch=grantId;
   proxy=this.proxyFactory({getManagedBrowser:async requested=>{
    if(requested!==profileId)throw Error('拒绝跨账号连接');
    const current=await this.status(profileId);
    if(!current.running||current.ws!==endpoint||current.profileId&&current.profileId!==profileId)throw Error('管理器连接代次已变化');
    return {profileId,browser,running:true,connectionEpoch:epoch};
   }});
   phase='document-bind';lease=await proxy.bindExisting({profileId,targetId:grant.targetId,origin:grant.origin,path:grant.path,bindingNonce:grantId});
   phase='fixed-read';readStarted=true;
   const result=await proxy.evaluateLease({...lease,requestId:grantId,script:readScript});
   const value=result.value,continuityMatch=value?.turns?.length===1&&value.turns[0].question===grant.expectedQuestion&&!value.truncated&&!value.turns[0].truncated;
   const receipt={...info,status:'read_complete',readStarted,continuityMatch,result:value,boundary:'一次固定脚本只读；没有续问、写入看板或证明整个流程完成'};
   await persist(receipt);return receipt;
  }catch(e){await persist({...info,status:'failed_or_unknown',phase,readStarted,error:e.message});throw e;}
  finally{if(lease)await proxy.releaseLease(lease).catch(()=>{});await browser?.close().catch(()=>{});}
 }
}
