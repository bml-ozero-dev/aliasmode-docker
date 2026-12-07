import {fileURLToPath} from 'node:url';
import http from 'node:http';import fs from 'node:fs';import path from 'node:path';import {spawn} from 'node:child_process';
import {readSavedRemoteCookies,persistRemoteCookies,backupRemoteCookies,closeRemote,restoreRemoteCookies,resetRemote,markRemoteLoginRevision} from './remote-control.mjs';
import {worker,processJson} from './uploaded-connector.mjs';
const app=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const root=path.join(process.env.ACCOUNT_BROWSER_DATA||'/data/account-browser','remote-original-login');
const configFile=path.join(root,'14800-acceptance-permit.json'),config=JSON.parse(fs.readFileSync(configFile,'utf8')),folder=path.join(root,config.requestId);
fs.mkdirSync(folder,{recursive:true});const journal=path.join(folder,'result.json'),leaseFile=path.join(root,'14800-restart-lease.json');
let current=fs.existsSync(journal)?JSON.parse(fs.readFileSync(journal,'utf8')):{phase:'idle'},pending=false,finished=false;
const record=value=>{current={...current,...value,at:new Date().toISOString()};fs.writeFileSync(journal,JSON.stringify(current),{mode:0o600});};
function send(res,code,value){res.writeHead(code,{'Content-Type':'application/json;charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));}
async function endpoint(){const data=await readSavedRemoteCookies('d6upjbtu');if(data.endpoint!==config.endpoint)throw Error('原账号连接发生变化，未操作其他环境');return data.endpoint;}
function inspect(action,point){return new Promise((resolve,reject)=>{const child=spawn(app+'/runtime/bun-windows-x64/bun.exe',[app+'/remote-lingxing-acceptance.ts'],{windowsHide:true,stdio:['pipe','pipe','ignore']});let out='';child.stdout.on('data',v=>out+=v);const timer=setTimeout(()=>{child.kill();reject(Error('原验收请求未返回确认，请检查原记录'))},120000);child.once('error',error=>{clearTimeout(timer);reject(error)});child.once('exit',()=>{clearTimeout(timer);try{const result=JSON.parse(out);if(!result.ok)throw Error(result.error);resolve(result)}catch(error){reject(error)}});child.stdin.end(JSON.stringify({action,endpoint:point,backupDir:folder}));});}
const server=http.createServer(async(req,res)=>{
 try{
  const permit=JSON.parse(fs.readFileSync(configFile,'utf8'));
  if(permit.expires<Date.now()||req.headers['x-lingxing-acceptance-key']!==permit.key||req.headers.origin!=='http://127.0.0.1:'+config.port)throw Error('本次领星验收授权已失效');
  const url=new URL(req.url,'http://127.0.0.1:'+config.port);
  if(req.method==='GET'&&url.pathname==='/status'){send(res,200,pending?current:{...current,live:await inspect('status',await endpoint())});return;}
  if(req.method!=='POST')throw Error('不支持的验收请求');
  let text='';for await(const chunk of req){text+=chunk;if(text.length>2048)throw Error('请求过大');}
  const input=JSON.parse(text);if(input.requestId!==config.requestId)throw Error('不是本次原领星验收请求');
  if(input.action==='finish'){
   if(current.phase!=='complete')throw Error('真实重开验收未完成，不能收尾');
   finished=true;permit.expires=0;fs.writeFileSync(configFile,JSON.stringify(permit),{mode:0o600});send(res,200,{ok:true,finished:true});server.close();return;
  }
  if(pending){send(res,202,current);return;}
  if(input.action==='capture'){
   if(current.capture){send(res,200,current);return;}
   if(current.phase==='failed')throw Error('原请求已有失败记录，需先核对，不自动重放');
   pending=true;record({phase:'capturing'});
   try{const point=await endpoint(),capture=await inspect('capture',point);await backupRemoteCookies('d6upjbtu');await persistRemoteCookies(point,'d6upjbtu');record({phase:'captured',capture});send(res,200,current);}finally{pending=false;}return;
  }
  if(input.action==='retry-restart'){
   if(current.phase!=='failed'||current.error!==input.expectedError||input.expectedPhase!=='failed')throw Error('原失败记录不符，未重放');
   const live=await inspect('status',await endpoint());if(!live.pages.some(page=>page.authenticated))throw Error('原浏览器登录状态未确认，不重放关闭');
   record({previousFailures:[...(current.previousFailures||[]),{phase:current.phase,error:current.error,at:current.at}],phase:'captured',error:null});
  }
  if(['restart','retry-restart'].includes(input.action)){
   if(current.phase==='complete'){send(res,200,current);return;}
   if(current.phase!=='captured')throw Error('原登录尚未保存，不能重开');
   pending=true;
   const previousWslEnv=process.env.WSLENV;
   try{
    const point=await endpoint();const preflight=await inspect('preflight',point);
    const seed=(await processJson(['read','d6upjbtu'])).seed;
    if(seed.accountId!=='d6upjbtu'||!seed.originalLoginRevision)throw Error('保存的原账号登录版本未确认');
    seed.urls=preflight.pages.map(page=>page.login?'https://erp.lingxing.com/erp/home':page.url).filter(url=>url.startsWith('https://'));
    if(!seed.urls.length)throw Error('原页面清单为空，未替换成空白页面');
    record({preservedUrls:seed.urls});
    fs.writeFileSync(leaseFile,JSON.stringify({accountId:'d6upjbtu',key:config.key,expires:Date.now()+10*60*1000,ownerChat:config.ownerChat}),{mode:0o600});
    process.env.ACCOUNT_REMOTE_MAINTENANCE_KEY=config.key;
    process.env.WSLENV=[...(previousWslEnv||'').split(':').filter(Boolean),'ACCOUNT_REMOTE_MAINTENANCE_KEY'].join(':');
    record({phase:'closing'});await closeRemote(point,'d6upjbtu');
    record({phase:'opening'});
    const info=await worker(seed,{onSpawn(child){const hold=setInterval(()=>{},60000);child.once('exit',()=>{clearInterval(hold);if(finished)server.close();});}});
    if(info.accountId!=='d6upjbtu'||info.endpoint!==point)throw Error('重新打开的环境不是原领星资料目录');
    if(!info.restoredSession)await restoreRemoteCookies(point,'d6upjbtu');
    await resetRemote(point,seed.urls);record({phase:'verifying'});
    const verification=await inspect('verify',point);await persistRemoteCookies(point,'d6upjbtu');await markRemoteLoginRevision('d6upjbtu',seed.originalLoginRevision);
    record({phase:'complete',verification,reopened:{accountId:info.accountId,browserStarted:info.browserStarted,endpointUnchanged:info.endpoint===config.endpoint},normalEntry:'http://127.0.0.1:14800/'});send(res,200,current);
   }finally{pending=false;delete process.env.ACCOUNT_REMOTE_MAINTENANCE_KEY;if(previousWslEnv===undefined)delete process.env.WSLENV;else process.env.WSLENV=previousWslEnv;try{fs.unlinkSync(leaseFile)}catch{}}
   return;
  }
  throw Error('不支持的验收动作');
 }catch(error){if(pending||['capturing','closing','opening','verifying'].includes(current.phase)){pending=false;record({phase:'failed',error:error.message});}send(res,409,{ok:false,error:error.message,phase:current.phase});}
});
server.listen(config.port,'127.0.0.1');
setTimeout(()=>server.close(),Math.max(1000,config.expires-Date.now())).unref();
