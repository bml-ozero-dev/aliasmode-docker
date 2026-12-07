import {chromium} from 'playwright-core';
import {restoreOriginStorage} from './session';
import {accountDomain,accountLoginRules,classifyLoginObservation,sourceLoginState} from './remote-entry/original-login-state.mjs';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const input=await Bun.stdin.json();
const rule=typeof input?.profileId==='string' && Object.hasOwn(accountLoginRules,input.profileId)
 ? accountLoginRules[input.profileId as keyof typeof accountLoginRules] : undefined;
let browser;
try{
 if(!rule)throw Error('账号不在已授权巡检范围');
 browser=await chromium.connectOverCDP(input.endpoint,{timeout:15000});const context=browser.contexts()[0];if(!context)throw Error('原远程环境尚未就绪');
 const observe=async()=>{
  const existingPages=await Promise.all(context.pages().filter(page=>{try{return accountDomain(input.profileId,new URL(page.url()).hostname)}catch{return false}}).map(async page=>{const text=await page.locator('body').innerText().catch(()=>'');const composerCount=await page.locator('[contenteditable=true]').count();return {url:page.url(),title:await page.title().catch(()=>''),loginState:classifyLoginObservation(input.profileId,{url:page.url(),text,composerCount})};}));
  const probe=await context.newPage();try{
   await probe.goto(rule.probeUrl,{waitUntil:'domcontentloaded',timeout:45000});
   let observation;
   for(let n=0;n<24;n++){
    const text=await probe.locator('body').innerText();const composerCount=await probe.locator('[contenteditable=true]').count();
    observation={url:probe.url(),title:await probe.title(),text:text.slice(0,800),loginState:classifyLoginObservation(input.profileId,{url:probe.url(),text,composerCount}),existingPages};
    if(observation.loginState!=='unknown')break;await new Promise(r=>setTimeout(r,500));
   }
   if(!observation)throw Error('未采集到登录状态');
   return observation;
  }finally{await probe.close();}
 };
 if(input.action==='probe'){console.log(JSON.stringify({ok:true,...await observe()}));}
 else if(input.action==='capture'){
  const proof=await observe();if(proof.loginState!=='authenticated')throw Error('原远程登录未验证，不导出凭证');
  console.log(JSON.stringify({ok:true,proof,state:sourceLoginState(input.profileId,await context.storageState({indexedDB:true}))}));
 }
 else if(input.action==='restore'){
  const state=sourceLoginState(input.profileId,input.state),targets=context.pages().filter(page=>{try{return accountDomain(input.profileId,new URL(page.url()).hostname)}catch{return false}});
  for(const page of targets){const data=await page.evaluate(()=>({text:document.body.innerText,dirty:[...document.querySelectorAll('textarea,input,[contenteditable=true]')].some((e:any)=>e.isContentEditable?e.innerText.trim():e.value&&e.type!=='hidden'&&e.type!=='checkbox'&&e.type!=='radio')}));if(data.dirty)throw Error('原远程页面存在输入或草稿，保留页面并停止恢复');}
  const before=await context.storageState({indexedDB:true});mkdirSync(input.backupDir,{recursive:true});writeFileSync(join(input.backupDir,'remote-before.json'),JSON.stringify(before),{mode:0o600});
  const oldUrls=targets.map(page=>({page,url:page.url()}));
  const domainPattern=new RegExp('(^|\\.)('+rule.domains.map(x=>x.replaceAll('.','\\.')).join('|')+')$');
  for(const {page} of oldUrls)await page.goto('about:blank');
  try{await restoreOriginStorage(context,state.origins);await context.clearCookies({domain:domainPattern});await context.addCookies(state.cookies);}
  catch(error){await restoreOriginStorage(context,before.origins.filter(o=>accountDomain(input.profileId,new URL(o.origin).hostname)));await context.clearCookies({domain:domainPattern});await context.addCookies(before.cookies.filter(c=>accountDomain(input.profileId,c.domain)));for(const {page,url} of oldUrls)await page.goto(url,{waitUntil:'domcontentloaded'});throw error;}
  for(const {page,url} of oldUrls)await page.goto(url,{waitUntil:'domcontentloaded',timeout:45000});
  const proof=await observe();if(proof.loginState!=='authenticated')throw Error('已恢复资料，但真实网站尚未确认登录');
  console.log(JSON.stringify({ok:true,...proof,backupSaved:true}));
 }else throw Error('不支持的账号检查操作');
}catch(error){console.log(JSON.stringify({ok:false,error:error instanceof Error?error.message:'账号登录检查失败'}));process.exitCode=1;}finally{await browser?.close();}
