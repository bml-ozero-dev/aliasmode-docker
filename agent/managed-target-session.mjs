import WebSocket from 'ws';import {randomUUID} from 'node:crypto';
// This transport lives inside the formal account manager. The endpoint is
// obtained solely from its runtime, never from a business caller or URL guess.
const allowed=new Set(['Target.getTargetInfo','Target.attachToTarget','Target.detachFromTarget','Page.enable','Page.getFrameTree','Page.reload','Runtime.enable','Runtime.evaluate','Runtime.callFunctionOn','Runtime.releaseObject']);
export async function connectManagedSocket(endpoint){
 const ws=new WebSocket(endpoint,{handshakeTimeout:5000,maxPayload:2000000}),pending=new Map(),listeners=new Set();let seq=0;
 const fail=message=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error(message));}pending.clear();};
 ws.on('message',data=>{let m;try{m=JSON.parse(data.toString());}catch{return;}if(m.id){const p=pending.get(m.id);if(!p)return;pending.delete(m.id);clearTimeout(p.timer);m.error?p.reject(Error('后台协议失败：'+p.method)):p.resolve(m.result);}else for(const f of listeners)f(m);});
 ws.on('error',()=>fail('受管后台连接错误'));ws.on('close',()=>{fail('受管后台连接断开');for(const f of listeners)f({method:'transport.closed'});});
 await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',()=>reject(Error('受管后台握手失败')));});
 return {onEvent:f=>{listeners.add(f);return()=>listeners.delete(f);},call(method,params={},sessionId){
  if(!allowed.has(method))return Promise.reject(Error('后台方法不在固定允许范围'));
  return new Promise((resolve,reject)=>{if(ws.readyState!==WebSocket.OPEN){reject(Error('受管后台连接已断开'));return;}const id=++seq,timer=setTimeout(()=>{pending.delete(id);reject(Error('后台协议等待超时：'+method));},8000);pending.set(id,{resolve,reject,timer,method});ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}),e=>{if(e){pending.delete(id);clearTimeout(timer);reject(Error('后台协议发送失败：'+method));}});});
 },close(){fail('受管后台连接释放');ws.close();}};
}
export async function openManagedTarget(g,{status,connect=connectManagedSocket}={}){
 const current=await status(g.profileId);if(current?.running!==true||current.engine==='firefox'||current.profileId&&current.profileId!==g.profileId)throw Error('指定账号环境未运行');
 const u=new URL(current.ws);if(!['ws:','wss:'].includes(u.protocol)||!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||u.username||u.password)throw Error('管理器未提供本机受管连接');
 const rpc=await connect(current.ws);let sessionId,objectId,mainFrame,context,invalid=false,closed=false,bound=false,queue=Promise.resolve();const contexts=new Map(),requests=new Set(),trace=[];
 const call=(method,params={},session)=>{trace.push(method);return rpc.call(method,params,session);};
 const removeListener=rpc.onEvent(m=>{
  if(m.method==='transport.closed'){invalid=true;return;}
  if(m.method==='Target.detachedFromTarget'&&m.params?.sessionId===sessionId){invalid=true;return;}
  if(m.sessionId!==sessionId)return;
  if(m.method==='Runtime.executionContextCreated')contexts.set(m.params.context.id,m.params.context);
  if(m.method==='Runtime.executionContextsCleared'){contexts.clear();if(bound)invalid=true;}
  if(m.method==='Runtime.executionContextDestroyed'){contexts.delete(m.params.executionContextId);if(bound&&(m.params.executionContextId===context?.id||m.params.executionContextUniqueId===context?.uniqueId))invalid=true;}
  if(bound&&m.method==='Page.frameNavigated'&&m.params.frame.id===mainFrame)invalid=true;
 });
 const correct=info=>{const loc=new URL(info.url);if(info.targetId!==g.targetId||info.type!=='page'||loc.origin!==g.origin||loc.pathname!==g.path)throw Error('指定受管目标身份或位置不一致');};
 async function release(){if(closed)return;closed=true;await queue;removeListener();if(objectId)await call('Runtime.releaseObject',{objectId},sessionId).catch(()=>{});if(sessionId)await call('Target.detachFromTarget',{sessionId}).catch(()=>{});}
 try{
  correct((await call('Target.getTargetInfo',{targetId:g.targetId})).targetInfo);
  ({sessionId}=await call('Target.attachToTarget',{targetId:g.targetId,flatten:true}));
  await call('Page.enable',{},sessionId);mainFrame=(await call('Page.getFrameTree',{},sessionId)).frameTree.frame.id;
  await call('Runtime.enable',{},sessionId);
  const candidates=[...contexts.values()].filter(c=>c.auxData?.isDefault===true&&c.auxData?.frameId===mainFrame);
  if(candidates.length!==1||typeof candidates[0].uniqueId!=='string'||!candidates[0].uniqueId)throw Error('指定原页没有唯一主文档上下文');context=candidates[0];bound=true;
  const result=await call('Runtime.evaluate',{expression:'document',uniqueContextId:context.uniqueId,returnByValue:false,silent:true},sessionId);
  if(result.exceptionDetails||!result.result?.objectId||invalid)throw Error('原文档绑定失败');objectId=result.result.objectId;
  correct((await call('Target.getTargetInfo',{targetId:g.targetId})).targetInfo);
  const lease={profileId:g.profileId,targetId:g.targetId,origin:g.origin,path:g.path,bindingNonce:g.requestId,leaseId:randomUUID(),managerEpoch:randomUUID(),documentId:context.uniqueId,expiresAt:Date.now()+300000};
  const checkScope=x=>{if(['profileId','targetId','origin','path','bindingNonce','leaseId','managerEpoch','documentId'].some(k=>x[k]!==lease[k]))throw Error('原页绑定不属于此请求');};
  const validate=async()=>{if(invalid||closed||Date.now()>=lease.expiresAt)throw Error('原文档绑定已失效');const s=await status(g.profileId);if(!s.running||s.ws!==current.ws||s.profileId&&s.profileId!==g.profileId||invalid||closed)throw Error('受管连接代次已改变');correct((await call('Target.getTargetInfo',{targetId:g.targetId})).targetInfo);};
  await validate();
  const proxy={evaluateLease(request){const job=queue.then(async()=>{checkScope(request);if(typeof request.requestId!=='string'||!request.requestId||requests.has(request.requestId)||typeof request.script!=='string'||request.script.length>60000)throw Error('重复或无效执行请求');await validate();requests.add(request.requestId);
    try{const result=await call('Runtime.callFunctionOn',{objectId,functionDeclaration:'function(args){if(this!==document||location.origin!==args.origin||location.pathname!==args.path)throw Error("原文档已改变");return (0,eval)(args.script);}',arguments:[{value:{origin:g.origin,path:g.path,script:request.script}}],awaitPromise:true,returnByValue:true,silent:true,userGesture:false},sessionId);if(result.exceptionDetails){const detail=result.exceptionDetails.exception?.description?.split('\n')[0];throw Error(detail||'原页固定操作失败');}await validate();return {...lease,requestId:request.requestId,value:result.result?.value};}catch(e){invalid=true;throw e;}
   });queue=job.catch(()=>{});return job;},async releaseLease(scope){checkScope(scope);await release();}};
  return {proxy,lease,browser:{close:async()=>{await release();rpc.close();}},trace};
 }catch(e){await release();rpc.close();throw e;}
}

export async function diagnoseManagedTarget(g,{status,connect=connectManagedSocket}={}){
 const s=await status(g.profileId);if(!s?.running||s.profileId&&s.profileId!==g.profileId)throw Error('指定账号未运行');const u=new URL(s.ws);if(!['ws:','wss:'].includes(u.protocol)||!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||u.username||u.password)throw Error('无有效受管连接');
 const rpc=await connect(s.ws),contexts=[];let sessionId,waitingForDebugger=null;
 const off=rpc.onEvent(m=>{if(m.method==='Target.attachedToTarget'&&m.params?.targetInfo?.targetId===g.targetId)waitingForDebugger=m.params.waitingForDebugger;if(m.sessionId===sessionId&&m.method==='Runtime.executionContextCreated')contexts.push({id:m.params.context.id,uniqueId:m.params.context.uniqueId,origin:m.params.context.origin,auxData:m.params.context.auxData});});
 try{const {targetInfo}=await rpc.call('Target.getTargetInfo',{targetId:g.targetId});const loc=new URL(targetInfo.url);if(targetInfo.targetId!==g.targetId||targetInfo.type!=='page'||loc.origin!==g.origin||loc.pathname!==g.path)throw Error('目标身份改变');({sessionId}=await rpc.call('Target.attachToTarget',{targetId:g.targetId,flatten:true}));
  const results=await Promise.allSettled([rpc.call('Runtime.enable',{},sessionId),rpc.call('Page.getFrameTree',{},sessionId)]);
  return {targetId:g.targetId,profileId:g.profileId,waitingForDebugger,contexts,checks:results.map((r,i)=>({method:i?'Page.getFrameTree':'Runtime.enable',status:r.status,...(r.status==='fulfilled'?{mainFrameId:r.value.frameTree?.frame?.id}:{error:r.reason.message})})),sent:false,scope:'只诊断目标和上下文，不执行网页脚本或发送问题'};
 }finally{off();if(sessionId)await rpc.call('Target.detachFromTarget',{sessionId}).catch(()=>{});rpc.close();}
}

export async function refreshManagedTarget(g,{status,connect=connectManagedSocket,beforeReload}={}){
 let rpc,sessionId,dispatched=false;const trace=[];
 try{
  if(typeof beforeReload!=='function')throw Error('缺少刷新持久意图');
  const s=await status(g.profileId);if(!s?.running||s.profileId&&s.profileId!==g.profileId)throw Error('指定账号未运行');
  const u=new URL(s.ws);if(!['ws:','wss:'].includes(u.protocol)||!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||u.username||u.password)throw Error('无有效受管连接');rpc=await connect(s.ws);
  const call=(method,params={},session)=>{trace.push(method);return rpc.call(method,params,session);};
  const {targetInfo}=await call('Target.getTargetInfo',{targetId:g.targetId}),loc=new URL(targetInfo.url);
  if(targetInfo.targetId!==g.targetId||targetInfo.type!=='page'||loc.origin!==g.origin||loc.pathname!==g.path)throw Error('指定原页身份或位置改变，未刷新');
  ({sessionId}=await call('Target.attachToTarget',{targetId:g.targetId,flatten:true}));
  await beforeReload();dispatched=true;await call('Page.reload',{ignoreCache:false},sessionId);
  return {status:'refresh_requested',refreshDispatched:true,profileId:g.profileId,targetId:g.targetId,trace,sent:false,boundary:'仅表示刷新指令已获回执；页面是否恢复须另行只读核对'};
 }catch(e){return {status:dispatched?'unknown':'blocked',refreshDispatched:dispatched,error:e.message,profileId:g.profileId,targetId:g.targetId,trace,sent:false};}
 finally{if(sessionId)await rpc.call('Target.detachFromTarget',{sessionId}).catch(()=>{});rpc?.close();}
}
