import {chromium} from 'playwright-core';
import {lingxingState,lingxingDomain} from './remote-entry/original-login-state.mjs';
import {readFileSync,writeFileSync,copyFileSync,mkdirSync,existsSync} from 'node:fs';
import {join} from 'node:path';
const input=await Bun.stdin.json(),root=join(process.env.ACCOUNT_BROWSER_DATA||'/data/account-browser','remote-original-login');let browser;
try{
 browser=await chromium.connectOverCDP(input.endpoint,{timeout:15000});const context=browser.contexts()[0];if(!context)throw Error('原领星环境尚未就绪');
 const summary=async()=>Promise.all(context.pages().map(async page=>{const text=await page.locator('body').innerText().catch(()=>'');return {url:page.url(),title:await page.title().catch(()=>''),authenticated:text.includes('超级管理员'),login:page.url().includes('/login')};}));
 if(input.action==='status'){console.log(JSON.stringify({ok:true,pages:await summary()}));}
 else{
  for(const page of context.pages()){
   if(page.url()==='about:blank')continue;
   if(!lingxingDomain(new URL(page.url()).hostname))throw Error('环境含其他站点页面，未关闭或覆盖');
   const dirty=await page.evaluate(()=>[...document.querySelectorAll('textarea,[contenteditable=true],input')].some((e:any)=>{if(!e.getClientRects().length)return false;if(e.isContentEditable)return !!e.innerText.trim();if(e.tagName==='TEXTAREA')return !!e.value;if(['hidden','checkbox','radio','button','submit'].includes(e.type))return false;return !!e.value&&!e.readOnly&&(e===document.activeElement||e.closest('form')&&e.value!==e.defaultValue);}));
   if(dirty)throw Error('原页面仍有输入或草稿，先保留现状，未执行关闭重开');
  }
  if(input.action==='preflight'){
   const pages=await summary();if(!pages.some(page=>page.authenticated))throw Error('当前实际页面登录未确认，未执行关闭重开');
   console.log(JSON.stringify({ok:true,pages}));
  }else{
  const before=[...context.pages()],proofs=[];
  for(const url of ['https://erp.lingxing.com/erp/home','https://ads.lingxing.com/amazon/search-performance-report']){
   const page=await context.newPage();try{
    await page.goto(url,{waitUntil:'domcontentloaded',timeout:45000});
    await page.getByText('超级管理员',{exact:true}).first().waitFor({timeout:25000});
    if(page.url().includes('/login'))throw Error('领星仍要求登录，未覆盖已有状态');
    proofs.push({url:page.url(),title:await page.title(),authenticated:true});
    if(input.action==='capture'){
     const full=await context.storageState({indexedDB:true}),state=lingxingState(full);
     const file=join(root,'d6upjbtu.json');
     if(existsSync(file)){
      const previous=JSON.parse(readFileSync(file,'utf8')).state;
      for(const name of ['uid','company_id']){
       const old=previous.cookies?.find((c:any)=>c.name===name&&c.domain==='erp.lingxing.com')?.value;
       const current=state.cookies.find((c:any)=>c.name===name&&c.domain==='erp.lingxing.com')?.value;
       if(old&&current&&old!==current)throw Error('当前登录与原领星账号身份不符，未覆盖原资料');
      }
     }
     if(proofs.length===2){
      mkdirSync(input.backupDir,{recursive:true});
      writeFileSync(join(input.backupDir,'authenticated-browser.json'),JSON.stringify(full),{mode:0o600});
      if(existsSync(file))copyFileSync(file,join(input.backupDir,'reviewed-login-before.json'));
      writeFileSync(file+'.tmp',JSON.stringify({profileId:'d6upjbtu',status:'ready',capturedAt:new Date().toISOString(),source:'14800-existing-account',state}),{mode:0o600});
      await import('node:fs').then(fs=>fs.renameSync(file+'.tmp',file));
     }
    }
   }finally{await page.close();}
  }
  const after=context.pages();if(before.length!==after.length||before.some(page=>!after.includes(page)))throw Error('原页面列表发生变化，停止后续操作');
  if(input.action==='verify'){
   const output=join(root,'acceptance');mkdirSync(output,{recursive:true});const screenshot=join(output,'实际登录页面.png');
   const page=context.pages().find(page=>page.url().includes('ads.lingxing.com'))||context.pages()[0];if(page)await page.screenshot({path:screenshot});
   console.log(JSON.stringify({ok:true,proofs,pages:await summary(),screenshot}));
  }else console.log(JSON.stringify({ok:true,proofs,pages:await summary(),originalPagesPreserved:true}));
  }
 }
}catch(error){console.log(JSON.stringify({ok:false,error:error instanceof Error?error.message:'领星登录验收未确认'}));process.exitCode=1;}finally{await browser?.close();}
