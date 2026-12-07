import { chromium } from 'playwright-core';
import { chatUrl } from './claude-tasks.mjs';
import { ensureTaskBrowser } from './claude-recovery.mjs';
import { releaseCompletedPage } from './claude-completed-page.mjs';
import { ManagedCdpLeases } from './managed-cdp-leases.mjs';

// Runs inside the page. Use the editor's own transaction so its state, rendered
// text and send-button state agree, without focusing a native browser window.
export function fillBackgroundComposer({text,expectedUrl,requireEmpty}) {
  const editor=document.querySelector('[data-testid="chat-input"]');
  if(location.href!==expectedUrl || (requireEmpty&&document.querySelector('[role="article"]')))
    throw Error('新任务页面已切换，拒绝发送');
  if(!editor || editor.innerText.trim() || document.querySelector('button[aria-label="Stop response"], [data-is-streaming="true"]'))
    throw Error('网页正在生成或已有草稿，拒绝覆盖');
  const view=editor.editor?.view;
  if(!view || view.dom!==editor || editor.editor.isDestroyed || !view.state?.schema?.nodes?.paragraph || typeof view.dispatch!=='function')
    throw Error('当前编辑器不支持后台填写，未切换到前台输入');
  const {schema}=view.state;
  const paragraphs=text.replace(/\r\n?/g,'\n').split('\n').map(line=>schema.nodes.paragraph.create(null,line?schema.text(line):null));
  view.dispatch(view.state.tr.replaceWith(0,view.state.doc.content.size,paragraphs));
}

// Cleanup must not wait forever on an unresponsive page/CDP session.
async function cleanup(action) {
  let timer;
  try {await Promise.race([Promise.resolve().then(action).catch(()=>{}),new Promise(resolve=>{timer=setTimeout(resolve,750);})]);}
  finally {clearTimeout(timer);}
}

// Same account context, but never add automation tabs to a user's window.
export async function openBackgroundWindow(browser,context,url,targetId,signal,{headless=false}={}) {
  signal?.throwIfAborted();
  const session=await browser.newBrowserCDPSession();
  let created;
  try {
    created=await session.send('Target.createTarget',{url:'about:blank',newWindow:true,background:true,windowState:'minimized',focus:false});
    signal?.throwIfAborted();
    const deadline=Date.now()+5000;
    let page;
    while(!page && Date.now()<deadline){
      signal?.throwIfAborted();
      for(const candidate of context.pages())if(await targetId(candidate)===created.targetId){page=candidate;break;}
      if(!page)await new Promise(resolve=>setTimeout(resolve,50));
    }
    if(!page)throw Error('独立后台窗口未连接，未发送内容');
    if(!headless){
      const window=await session.send('Browser.getWindowForTarget',{targetId:created.targetId});
      if(window.bounds.windowState!=='minimized')throw Error('后台窗口未保持最小化，已停止');
    }
    signal?.throwIfAborted();
    // External scripts can delay DOMContentLoaded past a minute even after
    // the document arrives. Readiness is the visible composer checked below.
    await page.goto(url,{waitUntil:'commit',timeout:15000});
    signal?.throwIfAborted();
    return page;
  }catch(error){
    if(created)await cleanup(()=>session.send('Target.closeTarget',{targetId:created.targetId}));
    throw error;
  }finally{await cleanup(()=>session.detach());}
}

// Uses the same managed connection and patched Playwright as playwright-proxy.mjs.
// Recovery delegates startup to the existing managed runtime; never creates a profile.
export class ClaudePageDriver {
  constructor(status,connect=(...args)=>chromium.connectOverCDP(...args),start) {this.status=status;this.connect=connect;this.start=start;}
  async open(task,create,{signal,existingOnly=false}={}) {
    signal?.throwIfAborted();
    const status=existingOnly ? await this.status(task.profileId) : await ensureTaskBrowser(task,create,this);
    if(!status?.running)throw Error('原账号浏览器已关闭，回收检查不重新启动');
    signal?.throwIfAborted();
    const endpoint=new URL(status.ws);
    if(!['ws:','wss:'].includes(endpoint.protocol)||!['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname)||endpoint.username||endpoint.password)throw Error('浏览器连接不是受管理的本机入口');
    this.cdpLeases??=new ManagedCdpLeases();
    const lease=await this.cdpLeases.acquire(task.profileId,status.ws,this.connect);
    const browser=lease.browser;
    let createdPage;
    try {
      signal?.throwIfAborted();
      const context=browser.contexts()[0];if(!context)throw Error('浏览器上下文不可用');
      const targetId=async page=>{const session=await context.newCDPSession(page);try{return (await session.send('Target.getTargetInfo')).targetInfo.targetId;}finally{await session.detach();}};
      let page;
      if(create){page=await openBackgroundWindow(browser,context,'https://claude.ai/new',targetId,signal,{headless:status.headless===true});createdPage=page;}
      else {
        const matching=context.pages().filter(candidate=>candidate.url()===task.conversationUrl);
        if(matching.length>1)throw Error('同一任务对话存在重复页面，拒绝猜测目标');
        for(const candidate of context.pages())if(await targetId(candidate)===task.targetId){page=candidate;break;}
        if(!page&&existingOnly)throw Error('原任务页面已关闭，回收检查不借用或重建页面');
        if(page && task.conversationUrl && page.url()!==task.conversationUrl)throw Error('任务标签页已切换，拒绝操作');
        if(!page && chatUrl(task.conversationUrl)){
          page=matching[0];
          if(!page&&!existingOnly){page=await openBackgroundWindow(browser,context,task.conversationUrl,targetId,signal,{headless:status.headless===true});createdPage=page;}
        }
        if(!page)throw Error('原标签页丢失且没有确认的对话链接，不能自动重发');
      }
      await page.locator('[data-testid="chat-input"]').waitFor({state:'visible',timeout:90000});
      signal?.throwIfAborted();
      const allowed=()=>{
        const url=page.url();
        if(task.conversationUrl ? url!==task.conversationUrl : !(url==='https://claude.ai/new'||chatUrl(url)))throw Error('网页地址不匹配');
      };
      const read=async()=>{
        allowed();
        return page.evaluate(()=>({
          url:location.href,draft:document.querySelector('[data-testid="chat-input"]')?.innerText??'',
          busy:!!document.querySelector('button[aria-label="Stop response"], [data-is-streaming="true"]'),
          messages:[...document.querySelectorAll('[role="article"]')].flatMap(article=>{
            const user=article.querySelector('[data-testid="user-message"]');
            if(user)return [{role:'user',text:user.innerText}];
            const assistant=article.querySelector('[data-testid="assistant-message"]');
            if(!assistant)return [];
            const clone=assistant.cloneNode(true);
            clone.querySelectorAll('h2[data-find-omitted],button,[role="toolbar"],time').forEach(n=>n.remove());
            clone.querySelectorAll('p,li,pre,h1,h2,h3,h4,tr,blockquote').forEach(n=>n.append('\n'));
            return [{role:'assistant',text:clone.textContent.trim(),streaming:assistant.getAttribute('data-is-streaming')==='false'?false:true,
              finished:!!article.querySelector('[data-testid="action-bar-retry"]')}];
          })
        }));
      };
      const resolvedTargetId=await targetId(page);signal?.throwIfAborted();
      return {targetId:resolvedTargetId,created:!!createdPage,read,
        releaseCompleted:({signal:releaseSignal}={})=>releaseCompletedPage({page,context,browser,task,read,headless:status.headless===true,signal:signal&&releaseSignal?AbortSignal.any([signal,releaseSignal]):signal??releaseSignal}),close:async()=>{
        try {if(signal?.aborted&&createdPage)await cleanup(()=>createdPage.close());}
        finally {await lease.release();}
      },
        send:async(text,beforeClick,{resumeDraft=false}={})=>{
          signal?.throwIfAborted();
          allowed();const before=await read();
          const sameDraft=resumeDraft && before.draft.replace(/\s+/g,' ').trim()===text.replace(/\s+/g,' ').trim();
          if(before.busy||(before.draft.trim()&&!sameDraft))throw Error('网页正在生成或已有草稿，拒绝覆盖');
          if(create && (before.url!=='https://claude.ai/new'||before.messages.length))throw Error('新任务页面已切换，拒绝发送');
          const expectedUrl=task.conversationUrl??'https://claude.ai/new';
          const requireEmpty=!task.conversationUrl;
          if(!sameDraft)await page.evaluate(fillBackgroundComposer,{text,expectedUrl,requireEmpty});
          signal?.throwIfAborted();
          allowed();
          // The rich-text editor commits long fills asynchronously. Wait for
          // exact normalized content; never retry filling or clicking send.
          try {
            await page.waitForFunction(({expected})=>{
              const editor=document.querySelector('[data-testid="chat-input"]');
              const send=document.querySelector('[data-testid="chat-input-send"]');
              const norm=value=>value.replace(/\s+/g,' ').trim();
              return !!editor && norm(editor.innerText)===norm(expected) && !!send && !send.disabled;
            },{expected:text},{timeout:10000});
          } catch(error) {
            signal?.throwIfAborted();
            if(error.name==='TimeoutError')throw Error('输入内容校验失败');
            throw error;
          }
          signal?.throwIfAborted();
          allowed();
          await beforeClick();
          signal?.throwIfAborted();
          // Guard and click in one page task, after the durable send-intent write.
          // A tab navigation between async checks must not send to an old chat.
          await page.evaluate(({expectedUrl,requireEmpty,text})=>{
            const editor=document.querySelector('[data-testid="chat-input"]');
            const send=document.querySelector('[data-testid="chat-input-send"]');
            const norm=s=>s.replace(/\s+/g,' ').trim();
            if(location.href!==expectedUrl || (requireEmpty&&document.querySelector('[role="article"]'))
              || document.querySelector('button[aria-label="Stop response"], [data-is-streaming="true"]')
              || !editor || norm(editor.innerText)!==norm(text) || !send || send.disabled)throw Error('发送前页面校验失败');
            send.click();
          },{expectedUrl,requireEmpty,text});
          // Wait only for acknowledgement; later reads collect the answer. Never retry click.
          await page.waitForFunction(marker=>[...document.querySelectorAll('[data-testid="user-message"]')].some(e=>e.innerText.includes(marker)),text.split('\n')[0],{timeout:6000});
        }};
    }catch(e){if(/Target closed|browser has been closed|Connection closed|ECONN/i.test(e.message||''))lease.invalidate();try{if(createdPage)await cleanup(()=>createdPage.close());}finally{await cleanup(()=>lease.release());}throw e;}
  }
  async close(){await this.cdpLeases?.close();}
}
