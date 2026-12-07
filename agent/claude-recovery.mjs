// Recovery only reopens the already registered account, never sends a message.
const starts = new WeakMap();
const knownChat = value => /^https:\/\/claude\.ai\/chat\/[a-f0-9-]{36}$/.test(value ?? '');
export async function ensureTaskBrowser(task, create, driver) {
 let current = await driver.status(task.profileId);
 if (current?.engine === 'firefox') throw Error('克劳德任务不支持此浏览器引擎');
 if (current?.running) return current;
 if ((!create && !knownChat(task.conversationUrl)) || !driver.start) throw Error('请先打开已登录的克劳德账号浏览器');
 let profiles = starts.get(driver);
 if (!profiles) { profiles = new Map(); starts.set(driver, profiles); }
 let pending = profiles.get(task.profileId);
 if (!pending) {
  pending = (async () => {
   const latest = await driver.status(task.profileId);
   if (!latest?.running) await driver.start({profileId: task.profileId, headless: true});
   const ready = await driver.status(task.profileId);
   if (!ready?.running || ready.engine === 'firefox') throw Error('原账号浏览器尚未就绪，未发送任务');
   return ready;
  })();
  profiles.set(task.profileId, pending);
 }
 try { return await pending; }
 finally { if (profiles.get(task.profileId) === pending) profiles.delete(task.profileId); }
}
