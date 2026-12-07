export function discardReason({tab,window,probe,now,idleMs=180000,lastActivity=0,protectedUrls=[]}) {
 if(!probe?.known)return '旧页面或状态不明';
 if(probe.dirty||probe.blocked)return '有编辑内容或页面工作';
 if(!/^https?:\/\//.test(tab.url??''))return '内部页面';
 if(tab.discarded||tab.pinned||tab.audible||tab.autoDiscardable===false||tab.status!=='complete')return '浏览器保护';
 if(tab.active&&window.focused&&window.state!=='minimized')return '正在阅读';
 const identity=u=>String(u).split(/[?#]/)[0];
 if(protectedUrls.some(u=>identity(u)===identity(tab.url)))return '后台任务';
 if(!Number.isFinite(probe.lastActivity)||now-Math.max(probe.lastActivity,lastActivity,tab.lastAccessed??0)<idleMs)return '未满三分钟';
 return null;
}
