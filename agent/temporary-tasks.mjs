import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, readdir, rename, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';

const schema = properties => ({type:'object', properties, additionalProperties:false});
const text = {type:'string', minLength:1, maxLength:20000};
const identity = {ownerChat:text, taskId:text};
export const TEMPORARY_TOOLS = [
  {name:'temporary_task_open', description:'普通临时网页任务入口。公共查询共用一个后台浏览器；指定 profileId 时复用原账号环境。保存任务归属和页面地址。工作台须 keepOpen。相同 requestId 不重复开页。', inputSchema:{...schema({ownerChat:text,requestId:text,purpose:text,url:text,profileId:text,keepOpen:{type:'boolean'}}),required:['ownerChat','requestId','purpose','url']}},
  {name:'temporary_task_action', description:'仅操作本任务准确持有的网页。read 读取文字；navigate、click、fill、press 按用户当前授权使用。不能操作其他任务或工作台。',inputSchema:{...schema({...identity,operation:{type:'string',enum:['read','navigate','click','fill','press']},value:{type:'string'},selector:{type:'string'}}),required:['ownerChat','taskId','operation']}},
  {name:'temporary_task_complete', description:'任务完成后先持久保存标题、地址和结果，再自动关闭本任务临时页。工作台和检测到未保存输入的页面保留。关闭失败保留原记录，可按同一编号核对。',inputSchema:{...schema({...identity,result:{type:'string'}}),required:['ownerChat','taskId','result']}},
  {name:'temporary_task_history',description:'只读列出本聊天的临时任务记录、原账号、页面地址及关闭状态，不唤醒网页。',inputSchema:{...schema({ownerChat:text,limit:{type:'integer',minimum:1,maximum:100}}),required:['ownerChat']},readOnly:true},
  {name:'temporary_task_reopen',description:'从记录按原账号和原地址重新打开临时任务；保留旧记录，生成关联的新记录。相同 requestId 不重复打开。',inputSchema:{...schema({...identity,requestId:text}),required:['ownerChat','taskId','requestId']}},
].map(({readOnly,...t})=>({...t,annotations:{title:t.description.split('。')[0],readOnlyHint:!!readOnly,destructiveHint:!readOnly,openWorldHint:!readOnly}}));

function webUrl(value) {
  const url = new URL(value);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password) throw Error('临时任务只接受不含凭据的网页地址');
  return url.href;
}
function protectedUrl(value) {
  const {hostname}=new URL(value);
  return /^127\./.test(hostname)||['localhost','[::1]'].includes(hostname)||hostname.endsWith('.localhost');
}
function hasUnsavedInput() {
  return [...document.querySelectorAll('input,textarea,[contenteditable="true"]')].some(element=>{
    if(element.isContentEditable)return !!element.textContent.trim();
    if(['checkbox','radio'].includes(element.type))return element.checked!==element.defaultChecked;
    return !['hidden','submit','button'].includes(element.type)&&element.value!==element.defaultValue;
  });
}
const digest = value => createHash('sha256').update(value).digest('hex');

export class TemporaryTasks {
  constructor({runtime,root,connect=endpoint=>chromium.connectOverCDP(endpoint)}) {
    this.runtime=runtime;
    this.root=root;
    this.connect=connect;
    this.connections=new Map();
  }
  async locked(id, operation) {
    if(id!=='shared-browser'&&!/^[a-f0-9]{64}$/.test(id))throw Error('任务编号无效');
    await mkdir(this.root,{recursive:true});
    this.db??=new DatabaseSync(join(this.root,'locks.sqlite'));
    this.db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS locks (id TEXT PRIMARY KEY, pid INTEGER, token TEXT)');
    const token=randomUUID(),started=Date.now();
    for(;;){
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const held=this.db.prepare('SELECT pid FROM locks WHERE id=?').get(id);
        if(held){let dead=false;try{process.kill(held.pid,0);}catch(e){dead=e.code==='ESRCH';}if(dead)this.db.prepare('DELETE FROM locks WHERE id=?').run(id);}
        const acquired=this.db.prepare('INSERT OR IGNORE INTO locks VALUES (?,?,?)').run(id,process.pid,token).changes===1;
        this.db.exec('COMMIT');
        if(acquired)break;
      }catch(e){this.db.exec('ROLLBACK');throw e;}
      if(Date.now()-started>15000)throw Error('同一任务仍在操作，请核对原任务，不重复发送');
      await delay(50);
    }
    try {return await operation();} finally {this.db.prepare('DELETE FROM locks WHERE id=? AND token=?').run(id,token);}
  }
  async save(record) {
    const path=join(this.root,record.id+'.json'), temporary=path+'.'+randomUUID()+'.tmp';
    await writeFile(temporary,JSON.stringify(record),{mode:0o600});
    await rename(temporary,path);
  }
  async get(ownerChat,id) {
    if(!/^[a-f0-9]{64}$/.test(id))throw Error('任务编号无效');
    const record=JSON.parse(await readFile(join(this.root,id+'.json'),'utf8'));
    if(record.ownerChat!==ownerChat)throw Error('该任务属于其他聊天');
    return record;
  }
  public(record) {const {endpoint,targetId,...safe}=record;return safe;}
  async sharedProfile() {
    return this.locked('shared-browser',async()=>{
      const path=join(this.root,'shared-browser.json');
      try {const saved=JSON.parse(await readFile(path,'utf8'));return saved.profileId;} catch(e){if(e.code!=='ENOENT')throw e;}
      const created=await this.runtime().call('profiles.create',{input:{name:'普通临时任务共用浏览器',group:'临时任务',platform:'',tags:['用途:临时调用']}});
      await writeFile(path,JSON.stringify({profileId:created.id}),{mode:0o600});
      return created.id;
    });
  }
  async browser(profileId) {
    const status=await this.runtime().call('browser.status',{profileId});
    const opened=status.running?status:await this.runtime().call('browser.open',{profileId,headless:true});
    if(opened.headless===false)throw Error('原账号正在可见窗口中使用，请选择后台账号环境');
    if(opened.engine==='firefox')throw Error('临时任务暂只支持本机铬浏览器账号');
    if(opened.ownedByConnection)await this.runtime().call('browser.detach',{profileId});
    let browser=this.connections.get(opened.ws);
    if(!browser?.isConnected()) {browser=await this.connect(opened.ws);this.connections.set(opened.ws,browser);}
    return {browser,endpoint:opened.ws};
  }
  async targetId(page) {
    const session=await page.context().newCDPSession(page);
    try{return (await session.send('Target.getTargetInfo')).targetInfo.targetId;}finally{await session.detach();}
  }
  async ownedPages(page) {
    const owned=[page];
    for(let i=0;i<owned.length;i++)for(const candidate of page.context().pages()){
      if(!owned.includes(candidate)&&await candidate.opener()===owned[i])owned.push(candidate);
    }
    return owned;
  }
  async findPage(record) {
    const status=await this.runtime().call('browser.status',{profileId:record.profileId});
    if(!status.running||status.ws!==record.endpoint)throw Error('原页面所属浏览器已结束或代次变化，请按记录重新打开');
    let browser=this.connections.get(status.ws);
    if(!browser?.isConnected()){browser=await this.connect(status.ws);this.connections.set(status.ws,browser);}
    for(const context of browser.contexts())for(const page of context.pages())if(await this.targetId(page)===record.targetId)return page;
    return null;
  }
  async open(args) {
    const url=webUrl(args.url), id=digest(args.ownerChat+'\0'+args.requestId);
    return this.locked(id,async()=>{
      try{
        const existing=await this.get(args.ownerChat,id);
        if(existing.initialUrl!==url||existing.purpose!==args.purpose||(args.profileId&&existing.profileId!==args.profileId))throw Error('请求编号已用于其他任务，请核对原记录');
        return this.public(existing);
      }catch(e){if(e.code!=='ENOENT')throw e;}
      const profileId=args.profileId||await this.sharedProfile();
      const record={id,ownerChat:args.ownerChat,requestId:args.requestId,purpose:args.purpose,profileId,url,initialUrl:url,keepOpen:args.keepOpen===true||protectedUrl(url),status:'opening',createdAt:new Date().toISOString(),...(args.parentId?{parentId:args.parentId}:{})};
      await this.save(record);
      let page;
      try {
        const {browser,endpoint}=await this.browser(profileId);
        page=await browser.contexts()[0].newPage();
        Object.assign(record,{endpoint,targetId:await this.targetId(page),status:'running'});
        await this.save(record);
        await page.goto(url,{waitUntil:'domcontentloaded',timeout:30000});
        record.title=await page.title();record.url=page.url();await this.save(record);
      } catch(e) {
        record.status=page?'running':'open_failed';record.error='页面打开未完成，请按原任务编号核对，不自动重发';await this.save(record);
      }
      return this.public(record);
    });
  }
  async action(args) {
    return this.locked(args.taskId,async()=>{
      const record=await this.get(args.ownerChat,args.taskId);
      if(!['running','retained'].includes(record.status))throw Error('该任务已结束，需从记录重新打开');
      const page=await this.findPage(record);
      if(!page)throw Error('原任务页面已经关闭，请按记录重新打开');
      let result;
      switch(args.operation){
        case 'read':result=(await page.locator('body').innerText({timeout:15000})).slice(0,24000);break;
        case 'navigate':await page.goto(webUrl(args.value),{waitUntil:'domcontentloaded',timeout:30000});record.keepOpen ||= protectedUrl(page.url());break;
        case 'click':await page.locator(args.selector).click({timeout:15000});break;
        case 'fill':await page.locator(args.selector).fill(args.value,{timeout:15000});break;
        case 'press':await page.locator(args.selector).press(args.value,{timeout:15000});break;
        default:throw Error('不支持的临时网页操作');
      }
      record.pages=await Promise.all((await this.ownedPages(page)).map(async p=>({url:p.url(),title:await p.title()})));
      record.keepOpen ||= record.pages.some(p=>/^https?:/.test(p.url)&&protectedUrl(p.url));
      record.url=page.url();record.title=await page.title();record.lastActivity=new Date().toISOString();await this.save(record);
      return {...this.public(record),...(result!==undefined?{text:result}:{})};
    });
  }
  async complete(args) {
    return this.locked(args.taskId,async()=>{
      const record=await this.get(args.ownerChat,args.taskId);
      if(record.status==='completed')return this.public(record);
      const page=await this.findPage(record);
      if(!page){
        if(record.status!=='closing')throw Error('原任务页面已经关闭，请按记录重新打开');
        record.status='completed';record.closedAt=new Date().toISOString();await this.save(record);return this.public(record);
      }
      const pages=await this.ownedPages(page);
      if(record.status!=='closing')record.pages=await Promise.all(pages.map(async p=>({url:p.url(),title:await p.title()})));
      record.keepOpen ||= record.pages.some(p=>/^https?:/.test(p.url)&&protectedUrl(p.url));
      record.title=await page.title();record.url=page.url();record.result=args.result;record.completedAt=new Date().toISOString();
      const dirty=(await Promise.all(pages.map(p=>p.evaluate(hasUnsavedInput)))).some(Boolean);
      if(record.keepOpen||dirty){record.status='retained';record.retainedReason=record.keepOpen?'工作台或明确保留':'检测到未保存输入';await this.save(record);return this.public(record);}
      record.status='closing';await this.save(record);
      for(const owned of pages.reverse())await owned.close({runBeforeUnload:false});
      record.status='completed';record.closedAt=new Date().toISOString();await this.save(record);
      return this.public(record);
    });
  }
  async history(args) {
    await mkdir(this.root,{recursive:true});
    const records=[];
    for(const name of await readdir(this.root))if(/^[a-f0-9]{64}\.json$/.test(name)){
      const record=JSON.parse(await readFile(join(this.root,name),'utf8'));
      if(record.ownerChat===args.ownerChat)records.push(this.public(record));
    }
    return {tasks:records.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,Math.min(args.limit||30,100))};
  }
  async reopen(args) {
    const original=await this.get(args.ownerChat,args.taskId);
    return this.open({ownerChat:args.ownerChat,requestId:args.requestId,profileId:original.profileId,url:original.url,purpose:original.purpose,keepOpen:original.keepOpen,parentId:original.id});
  }
  async disconnect() {for(const browser of this.connections.values())await browser.close().catch(()=>{});this.connections.clear();this.db?.close();this.db=undefined;}
}
