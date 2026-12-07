// A connection is disposable; a user page is not. Only newly recorded, owned
// task targets are eligible. Historical targets deliberately fail closed.
export async function releaseCompletedPage({page,context,browser,task,read,signal,headless=false}) {
 const req=task.requests.at(-1);
 if(signal?.aborted||!task.ownedTargetId||task.ownedTargetId!==task.targetId||req?.status!=='completed'||!req.answer||context.pages().length<=1)return 'kept-protected';
 const session=await browser.newBrowserCDPSession();
 try {
  if(!headless){const window=await session.send('Browser.getWindowForTarget',{targetId:task.targetId});
  if(window.bounds.windowState!=='minimized')return 'kept-visible';}
  const live=await read(),users=live.messages.filter(m=>m.role==='user');
  if(signal?.aborted||live.url!==task.conversationUrl||live.busy||live.draft?.trim()||!users.at(-1)?.text.includes(req.marker))return 'kept-changed';
  const replies=live.messages.slice(live.messages.findLastIndex(m=>m.role==='user')+1).filter(m=>m.role==='assistant');
  if(!replies.length||replies.some(m=>m.streaming!==false||!m.finished)||replies.map(m=>m.text).join('\n\n')!==req.answer)return 'kept-changed';
  if(!headless){const current=await session.send('Browser.getWindowForTarget',{targetId:task.targetId});
  if(current.bounds.windowState!=='minimized'||signal?.aborted)return 'kept-visible';}
  if(signal?.aborted)return 'kept-protected';
  // Recheck mutable page state immediately before closing the exact Page.
  const safe=await page.evaluate(({url,marker})=>location.href===url&&document.querySelector('[data-testid="chat-input"]')?.innerText.trim()===''&&!document.querySelector('button[aria-label="Stop response"], [data-is-streaming="true"]')&&Array.from(document.querySelectorAll('[data-testid="user-message"]')).at(-1)?.textContent.includes(marker),{url:task.conversationUrl,marker:req.marker});
  if(!safe||signal?.aborted)return 'kept-changed';
  await page.close({runBeforeUnload:false});return 'closed';
 }finally{await session.detach();}
}
