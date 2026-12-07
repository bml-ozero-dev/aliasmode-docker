import {chromium} from 'playwright-core';
import {restoreOriginStorage} from './session';
import {lingxingState,lingxingDomain} from './remote-entry/original-login-state.mjs';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const input=await Bun.stdin.json();let browser;
try{
 browser=await chromium.connectOverCDP(input.endpoint,{timeout:15000});const context=browser.contexts()[0];if(!context)throw Error('目标远程浏览器尚未就绪');
 const pages=()=>context.pages().filter(p=>{try{return lingxingDomain(new URL(p.url()).hostname)}catch{return false}});
 const inspect=async()=>Promise.all(pages().map(async p=>({url:p.url(),title:await p.title(),passwordInputs:await p.locator('input[type=password]').count(),text:(await p.locator('body').innerText()).slice(0,550)})));
 if(input.action==='inspect'){
  const erp=await context.newPage();let erpResult;
  try{await erp.goto('https://erp.lingxing.com/',{waitUntil:'domcontentloaded',timeout:45000});await erp.getByText('超级管理员',{exact:true}).first().waitFor({timeout:20000});erpResult={url:erp.url(),title:await erp.title(),passwordInputs:await erp.locator('input[type=password]').count(),authenticated:true};}finally{await erp.close();}
  const output=join(process.env.ACCOUNT_BROWSER_DATA||'/data/account-browser','remote-original-login','acceptance');mkdirSync(output,{recursive:true});const screenshot=join(output,'领星远程登录已恢复.png');const first=pages()[0];if(first)await first.screenshot({path:screenshot,fullPage:false});
  console.log(JSON.stringify({ok:true,pages:await inspect(),erp:erpResult,screenshot}));
 }
 else if(input.action==='restore'){
  const state=lingxingState(input.state),targets=pages();
  if(!targets.length)throw Error('目标当前没有领星页面，未操作其他页面');
  for(const page of targets){const data=await page.evaluate(()=>({passwords:document.querySelectorAll('input[type=password]').length,login:/验证码登录|账号登录|Account Login|SMS login/.test(document.body.innerText),dirty:[...document.querySelectorAll('input,textarea')].some((e:any)=>e.value&&e.type!=='checkbox'&&e.type!=='hidden')}));if(!data.login||data.dirty)throw Error('领星页面已有登录或输入内容，保留原页面并停止自动恢复');}
  const before=await context.storageState({indexedDB:true});mkdirSync(input.backupDir,{recursive:true});writeFileSync(join(input.backupDir,'remote-before.json'),JSON.stringify(before),{mode:0o600});
  const urls=targets.map(p=>({page:p,url:p.url()}));
  for(const {page} of urls)await page.goto('about:blank');
  try{await restoreOriginStorage(context,state.origins);await context.clearCookies({domain:/(^|\.)lingxing\.com$/});await context.addCookies(state.cookies);}catch(error){await restoreOriginStorage(context,before.origins);await context.clearCookies();await context.addCookies(before.cookies);for(const {page,url} of urls)await page.goto(url,{waitUntil:'domcontentloaded'});throw error;}
  for(const {page,url} of urls)await page.goto(url,{waitUntil:'domcontentloaded',timeout:45000});
  for(let attempt=0;attempt<20;attempt++){const result=await inspect();if(result.length&&result.every(p=>!p.passwordInputs&&!/验证码登录|账号登录|Account Login|SMS login/.test(p.text)&&/超级管理员/.test(p.text))){console.log(JSON.stringify({ok:true,pages:result,cookieCount:state.cookies.length,originCount:state.origins.length,backupSaved:true}));break;}if(attempt===19)throw Error('登录资料已传入，但领星真实页面登录尚未验证');await new Promise(r=>setTimeout(r,500));}
 }else if(input.action==='verify'){
  for(let attempt=0;attempt<40;attempt++){const result=await inspect();if(result.length&&result.every(p=>!p.passwordInputs&&!/验证码登录|账号登录|Account Login|SMS login/.test(p.text)&&/超级管理员/.test(p.text))){console.log(JSON.stringify({ok:true,pages:result,profileBackupSaved:true}));break;}if(attempt===39)throw Error('原环境已恢复，但领星真实页面登录尚未验证');await new Promise(r=>setTimeout(r,500));}
 }else throw Error('不支持的恢复操作');
}catch(error){console.log(JSON.stringify({ok:false,error:error instanceof Error?error.message:'领星登录恢复失败'}));process.exitCode=1;}finally{await browser?.close();}
