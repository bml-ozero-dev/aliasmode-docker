import {randomUUID} from 'node:crypto';
// Internal helper for fixed background tools, not a public arbitrary-script tool.
// Its manager provider reuses an already-managed Browser; it cannot connect,
// launch, select a profile, take snapshots, or accept a caller-supplied endpoint.
export function createManagedBackgroundProxy({getManagedBrowser,now=Date.now}){
 if(typeof getManagedBrowser!=='function')throw Error('缺少正式管理器连接提供方');
 const leases=new Map(),occupied=new Set();
 const identity=['profileId','targetId','origin','path','bindingNonce'];
 const atLocation=(page,b)=>{try{const u=new URL(page.url());return u.origin===b.origin&&u.pathname===b.path&&!page.isClosed();}catch{return false;}};
 async function managed(profileId){const value=await getManagedBrowser(profileId);if(value?.profileId!==profileId||value.running!==true||!value.browser||typeof value.connectionEpoch!=='string'||!value.connectionEpoch)throw Error('管理器未提供这个账号的既有连接');return value;}
 function owned(scope){const item=leases.get(scope?.leaseId);if(!item||identity.some(k=>scope[k]!==item.receipt[k]))throw Error('绑定不属于本次请求');return item;}
 async function validate(item){
  if(item.invalid||item.closed||now()>=item.receipt.expiresAt||!atLocation(item.page,item.receipt))throw Error('页面绑定失效，未自动恢复');
  const current=await managed(item.receipt.profileId);
  if(current.browser!==item.browser||current.connectionEpoch!==item.connectionEpoch||item.invalid||item.closed||!atLocation(item.page,item.receipt)){item.invalid=true;throw Error('管理器连接或原页已改变');}
 }
 return {
  // Transport guarantees only; future production wiring must audit the fixed
  // business scripts too. These flags alone are not proof of real UI behavior.
  async capabilities(){return {targetBackgroundV1:true,neverActivate:true,neverCreatePage:true,neverRevive:true,releaseDoesNotClosePage:true};},
  async bindExisting(request){
   if(!request||Object.keys(request).some(k=>!identity.includes(k))||identity.some(k=>typeof request[k]!=='string'||!request[k])||request.origin!=='https://www.amazon.com'||!request.path.startsWith('/')||request.path.includes('?'))throw Error('必须明确账号、页面和绑定请求；不能传入浏览器地址');
   const key=request.profileId+'\0'+request.targetId;if(occupied.has(key))throw Error('该页面已有后台绑定');occupied.add(key);
   let item,metadata;
   try{
    const connection=await managed(request.profileId);
    const candidates=connection.browser.contexts().flatMap(context=>context.pages().filter(page=>atLocation(page,request)).map(page=>({page,context})));
    // URL is only a preliminary filter. The exact target id is verified below.
    // Ambiguity fails without inspecting or attaching to unrelated candidates.
    if(candidates.length!==1)throw Error('管理器尚无精确目标映射，当前同址页面不能唯一定位；未选择其他页面');
    const {page,context}=candidates[0];item={page,browser:connection.browser,connectionEpoch:connection.connectionEpoch,key,invalid:false,closed:false,queue:Promise.resolve(),requests:new Set()};
    item.invalidate=()=>{item.invalid=true;};item.navigate=frame=>{if(frame===page.mainFrame())item.invalid=true;};
    page.on('close',item.invalidate);page.on('crash',item.invalidate);page.on('framenavigated',item.navigate);
    metadata=await context.newCDPSession(page);const {targetInfo}=await metadata.send('Target.getTargetInfo');
    if(targetInfo?.targetId!==request.targetId||targetInfo.type!=='page'||!atLocation({url:()=>targetInfo.url,isClosed:()=>false},request)||item.invalid||!atLocation(page,request))throw Error('原页目标或位置不匹配');
    item.document=await page.evaluateHandle('document');
    const receipt={...request,leaseId:randomUUID(),managerEpoch:randomUUID(),documentId:randomUUID(),expiresAt:now()+300000,capability:'target-background-v1'};item.receipt=Object.freeze(receipt);
    await validate(item);leases.set(receipt.leaseId,item);return {...receipt};
   }catch(e){occupied.delete(key);if(item){item.page.off('close',item.invalidate);item.page.off('crash',item.invalidate);item.page.off('framenavigated',item.navigate);await item.document?.dispose().catch(()=>{});}throw e;}
   finally{await metadata?.detach().catch(()=>{});}
  },
  async inspectLease(scope){const item=owned(scope);await validate(item);return {...item.receipt,alive:true};},
  evaluateLease(request){
   let item;try{item=owned(request);}catch(e){return Promise.reject(e);}
   const job=item.queue.then(async()=>{
    if(typeof request.requestId!=='string'||!request.requestId||item.requests.has(request.requestId)||typeof request.script!=='string'||!request.script.trim()||request.script.length>60000)throw Error('执行请求无效或重复，未执行');
    if(request.managerEpoch!==item.receipt.managerEpoch||request.documentId!==item.receipt.documentId)throw Error('执行上下文不匹配');
    await validate(item);item.requests.add(request.requestId);
    try{
     // A JSHandle is tied to the original execution context. Navigation either
     // destroys it or fails this same-call identity check before the script runs.
     const value=await item.document.evaluate((boundDocument,args)=>{
      if(boundDocument!==document||location.origin!==args.origin||location.pathname!==args.path)throw Error('绑定文档已改变，未执行');
      return (0,eval)(args.script);
     },{origin:item.receipt.origin,path:item.receipt.path,script:request.script});
     await validate(item);return {...item.receipt,requestId:request.requestId,ok:true,value};
    }
    catch(e){item.invalid=true;throw e;}
   });item.queue=job.catch(()=>{});return job;
  },
  async releaseLease(scope){
   const item=owned(scope);item.closed=true;await item.queue;
   item.page.off('close',item.invalidate);item.page.off('crash',item.invalidate);item.page.off('framenavigated',item.navigate);
   await item.document.dispose().catch(()=>{});
   leases.delete(item.receipt.leaseId);occupied.delete(item.key);
   // The manager retains ownership of its Browser and user pages. No close,
   // detach of that shared connection, page creation, or activation is performed.
   return {released:true};
  }
 };
}
