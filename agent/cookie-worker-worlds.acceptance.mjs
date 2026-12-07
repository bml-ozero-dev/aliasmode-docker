import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from '../node_modules/playwright-core/index.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)).replaceAll('\\','/').replace(/\/$/,'');
const profile=await mkdtemp(join(process.env.ALIASMODE_ACCEPTANCE_WORK_DIR||tmpdir(),'cookie-world-fixture-'));
let context;
async function worker(endpoint,operation,payload={}) {
 const child=spawn(process.execPath,[root+'/playwright-worker.mjs'],{windowsHide:true,stdio:['pipe','pipe','pipe']});
 let out='',err='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>err+=b);
 child.stdin.end(JSON.stringify({version:1,operation,payload:{endpoint,connectTimeoutMs:10000,...payload}}));
 const timer=setTimeout(()=>child.kill(),15000);
 try {const status=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});assert.equal(status,0,err+out);const result=JSON.parse(out);assert.equal(result.ok,true);return result.result;}finally{clearTimeout(timer);}
}
async function worldCount(page) {
 const session=await context.newCDPSession(page);let utility=0;
 try {session.on('Runtime.executionContextCreated',e=>{if(e.context.name.includes('playwright'))utility++;});await session.send('Runtime.enable');return utility;}finally{await session.detach();}
}
try {
 context=await chromium.launchPersistentContext(profile,{executablePath:root+'/runtime/chromix/chrome.exe',headless:true,args:['--remote-debugging-port=0','--no-first-run'],timeout:20000});
 const page=context.pages()[0];await page.goto('about:blank');
 await context.addCookies([{name:'memory-test-login',value:'preserved',domain:'example.invalid',path:'/'}]);
 const portLines=(await readFile(profile+'/DevToolsActivePort','utf8')).trim().split(/\r?\n/);
 const endpoint='ws://127.0.0.1:'+portLines[0]+portLines[1];
 const before=await worldCount(page);
 const reads=[];for(let i=0;i<3;i++)reads.push(await worker(endpoint,'cookie-harvest',{urls:['https://example.invalid/']}));
 await worker(endpoint,'cookie-add',{cookies:[{name:'memory-test-added',value:'added',domain:'example.invalid',path:'/'}]});
 const after=await worldCount(page),cookies=await context.cookies('https://example.invalid/');
 assert(reads.every(cookies=>cookies.some(c=>c.name==='memory-test-login'&&c.value==='preserved')));
 assert(cookies.some(c=>c.name==='memory-test-login'&&c.value==='preserved'));
 assert(cookies.some(c=>c.name==='memory-test-added'&&c.value==='added'));
 assert.equal(await page.locator('body').count(),1);
 const evidence={at:new Date().toISOString(),scope:'独立空白浏览器及测试登录标记',before,after,delta:after-before,reads:3,writes:1,cookiesPreserved:true,ordinarySelectorWorks:true};
 if(process.env.ALIASMODE_ACCEPTANCE_OUTPUT)await writeFile(process.env.ALIASMODE_ACCEPTANCE_OUTPUT,JSON.stringify(evidence,null,2));
 console.log(JSON.stringify(evidence));
 assert.equal(after,before,'仅处理登录标记的短工作器不应给现有页面增加工具环境');
} finally {await context?.close();}
