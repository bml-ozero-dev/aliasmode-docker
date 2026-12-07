import {chromium} from 'playwright-core';
import {restoreOriginStorage} from './session';
import {lingxingState,lingxingDomain} from './remote-entry/original-login-state.mjs';
import {lingxingRestoreStrategy} from './remote-entry/lingxing-restore-strategy.mjs';
import {mkdirSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
export async function restoreReviewedLingxing(endpoint:string,seed:any){
 const browser=await chromium.connectOverCDP(endpoint,{timeout:15000});
 try{
  const context=browser.contexts()[0];if(!context)throw Error('原远程环境尚未就绪');
  const pages=await Promise.all(context.pages().map(async page=>{
   let target=false;try{target=lingxingDomain(new URL(page.url()).hostname)}catch{}
   const view=await page.evaluate(()=>({text:document.body?.innerText||'',dirty:[...document.querySelectorAll('input,textarea,[contenteditable=true]')].some((e:any)=>e.isContentEditable?!!e.innerText.trim():!!e.value&&!['hidden','checkbox','radio','button','submit'].includes(e.type))}));
   return {page,url:page.url(),lingxing:target,dirty:view.dirty,authenticated:target&&view.text.includes('超级管理员'),login:target&&(page.url().includes('/login')||/验证码登录|账号登录|Account Login|SMS login/.test(view.text))};
  }));
  const strategy=lingxingRestoreStrategy(pages);
  if(strategy==='blocked-input')throw Error('原页面存在输入或草稿，未覆盖登录资料');
  if(strategy==='blocked-unknown')throw Error('原领星页面状态未确认，未覆盖登录资料');
  if(strategy==='keep-current')return;
  const state=lingxingState(seed.session),before=await context.storageState({indexedDB:true});
  const root=(process.env.ACCOUNT_BROWSER_DATA||'/data/account-browser')+'/remote-original-login/launch-backups';mkdirSync(root,{recursive:true});
  writeFileSync(root+'/'+randomUUID()+'.json',JSON.stringify({accountId:seed.accountId,capturedAt:new Date().toISOString(),state:before}),{mode:0o600});
  const targets=pages.filter(page=>page.lingxing);
  try{
   for(const target of targets)await target.page.goto('about:blank');
   await restoreOriginStorage(context,state.origins);await context.clearCookies({domain:/(^|\.)lingxing\.com$/});await context.addCookies(state.cookies);
  }catch(error){await restoreOriginStorage(context,before.origins.filter(o=>lingxingDomain(new URL(o.origin).hostname)));await context.clearCookies({domain:/(^|\.)lingxing\.com$/});await context.addCookies(before.cookies.filter(c=>lingxingDomain(c.domain)));for(const target of targets)await target.page.goto(target.url,{waitUntil:'domcontentloaded'});throw error;}
  for(const target of targets)await target.page.goto(target.url,{waitUntil:'domcontentloaded',timeout:45000});
 }finally{await browser.close();}
}
