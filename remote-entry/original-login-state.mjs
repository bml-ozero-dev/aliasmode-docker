import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const privateRoot=path.join(process.env.ACCOUNT_BROWSER_DATA||path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..','..','..','data','account-browser'),'remote-original-login');
export const accountLoginRules={
 d6upjbtu:{domains:['lingxing.com'],tokens:['authToken','auth-token','auth_token'],probeUrl:'https://erp.lingxing.com/'},
 '3vga43ad':{domains:['douyin.com'],tokens:['sessionid','sessionid_ss','sid_tt'],probeUrl:'https://www.douyin.com/user/self'},
 '1741fab9':{domains:['claude.ai','anthropic.com'],tokens:['sessionKey'],probeUrl:'https://claude.ai/new'},
 ui2zv6mz:{domains:['xiaohongshu.com'],tokens:['web_session'],probeUrl:'https://www.xiaohongshu.com/explore'},
 gr0cl03y:{domains:['xiaohongshu.com'],tokens:['web_session'],probeUrl:'https://www.xiaohongshu.com/explore'},
 c5u6rjhi:{domains:['douyin.com','jinritemai.com'],tokens:['sessionid','sid_tt'],probeUrl:'https://fxg.jinritemai.com/ffa/mshop/homepage/index'},
 gzt8c50q:{domains:['douyin.com','jinritemai.com','douyinec.com'],tokens:['sessionid','sid_tt'],probeUrl:'https://compass.jinritemai.com/talent/personal/live-management'},
 '5k1rh9r8':{domains:['jinritemai.com','douyinec.com'],tokens:['sessionid','sid_tt'],probeUrl:'https://buyin.jinritemai.com/dashboard/live/control'}
};
export function accountDomain(id,domain){const host=String(domain).replace(/^\./,'');return !!accountLoginRules[id]?.domains.some(root=>host===root||host.endsWith('.'+root));}
export function sourceLoginState(id,state){
 const rule=accountLoginRules[id];if(!rule)throw Error('这个账号不在已授权登录恢复范围');
 const cookies=(state?.cookies||[]).filter(c=>accountDomain(id,c.domain)&&c.value&&(!c.expires||c.expires<0||c.expires>Date.now()/1000));
 if(!cookies.some(c=>rule.tokens.includes(c.name)))throw Error('原账号没有可用登录凭证，未覆盖远程资料');
 const origins=(state.origins||[]).filter(o=>{try{const u=new URL(o.origin);return u.protocol==='https:'&&accountDomain(id,u.hostname)}catch{return false}});
 return {cookies,origins};
}
export function classifyLoginObservation(id,{url='',text='',composerCount=0}){
 if(/电脑设备登录超限|请重新登录|扫码登录|验证码登录|登录后|请先登录/.test(text)||/\/(?:login|auth)(?:\/|\?|$)/.test(url))return 'logged-out';
 if(id==='1741fab9'&&url.startsWith('https://claude.ai/')&&composerCount>0)return 'authenticated';
 if(id==='3vga43ad'&&/批量管理|私密作品|搜索你发布的作品/.test(text))return 'authenticated';
 if(id==='d6upjbtu'&&/超级管理员/.test(text))return 'authenticated';
 if(['c5u6rjhi','gzt8c50q','5k1rh9r8'].includes(id)){
  if(url.startsWith('https://www.douyinec.com/')||(/立即入驻/.test(text)&&/登录/.test(text)))return 'logged-out';
  if(/直播中控台|数据概览|账号概览|待发货|今日成交金额/.test(text))return 'authenticated';
 }
 return 'unknown';
}
export const lingxingDomain=domain=>/(^|\.)lingxing\.com$/.test(String(domain).replace(/^\./,''));
export function lingxingState(state){
 const cookies=(state?.cookies||[]).filter(c=>lingxingDomain(c.domain)&&c.value&&(!c.expires||c.expires<0||c.expires>Date.now()/1000));
 if(!cookies.some(c=>['authToken','auth-token','auth_token'].includes(c.name)))throw Error('原账号没有有效领星登录凭证，未覆盖远程资料');
 const origins=(state.origins||[]).filter(o=>{try{const u=new URL(o.origin);return u.protocol==='https:'&&lingxingDomain(u.hostname)}catch{return false}});
 return {cookies,origins};
}
export function mergeOriginalLogin(seed,state){
 const id=seed.sourceAccountId||seed.accountId,clean=sourceLoginState(id,state),old=seed.session||{};
 return {...seed,session:{...old,cookies:[...(old.cookies||[]).filter(c=>!accountDomain(id,c.domain)),...clean.cookies],origins:[...(old.origins||[]).filter(o=>{try{return !accountDomain(id,new URL(o.origin).hostname)}catch{return true}}),...clean.origins]}};
}
export function savedOriginalLogin(seed,storageRoot=privateRoot){
 const id=seed.sourceAccountId||seed.accountId;if(!accountLoginRules[id])return seed;
 const file=path.join(storageRoot,id+'.json');if(!fs.existsSync(file))return seed;
 const saved=JSON.parse(fs.readFileSync(file,'utf8'));if(saved.profileId!==id)throw Error('已核对登录资料与账号编号不符');
 if(saved.status==='blocked')throw Error(saved.reason||'原账号登录需要确认，未创建空白远程环境');
 const restored=mergeOriginalLogin(seed,saved.state);
 return id==='d6upjbtu'?{...restored,originalLoginRevision:createHash('sha256').update(JSON.stringify(saved.state)).digest('hex'),reviewedLoginCapturedAt:Date.parse(saved.capturedAt)||0,loginCookieNames:accountLoginRules[id].tokens}:restored;
}
export function validateRepairTarget(context,id,source='d6upjbtu'){
 if(!accountLoginRules[source]||!context||context.id!==id||context.sourceAccountId!==source||!id.startsWith('pw_'+source+'_'))throw Error('目标不是已确认的原账号远程环境');
 const endpoint=new URL(context.endpoint);
 if(endpoint.protocol!=='http:'||endpoint.hostname!=='127.0.0.1'||!/^21\d{3}$/.test(endpoint.port)||endpoint.username||endpoint.password||endpoint.pathname!=='/')throw Error('远程连接与已确认目标不符');
 return context;
}
