/* Independent trial bridge; only the dedicated loopback test browser is reachable. */
(() => {
  window.__trialBridgeVersion=8;
  const api = 'http://127.0.0.1:14793';
  const clipboardOwners=new WeakSet();
  function ownLegacyClipboard(){if(typeof client!=='object'||!client.id_to_window||clipboardOwners.has(client))return;for(const key of ['clipboard_enabled','clipboard_poll'])Object.defineProperty(client,key,{configurable:true,get:()=>false,set:()=>{}});clipboardOwners.add(client)}
  ownLegacyClipboard();setInterval(ownLegacyClipboard,250);
  const layoutStyle=document.createElement('style');
  layoutStyle.textContent='#float_menu{display:none!important}body,#screen{background:#f4f5f6!important}#trial-toolbar{position:fixed;inset:0 0 auto;height:48px;box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;padding:0 20px;background:#fff;border-bottom:1px solid #dedfe1;box-shadow:none;z-index:100000;font:14px system-ui;color:#333}#trial-toolbar button{font:inherit;color:inherit;border:1px solid #d6d8db;background:#fff;border-radius:5px;padding:5px 12px;cursor:pointer}#trial-toolbar button:hover{background:#f4f5f6}#trial-toolbar button:focus-visible{outline:2px solid #2763d5;outline-offset:2px}';
  layoutStyle.textContent+='.video-container{position:fixed!important;inset:48px 0 0!important;height:calc(100vh - 48px)!important}';document.head.append(layoutStyle);
  const toolbar=document.createElement('header');toolbar.id='trial-toolbar';toolbar.setAttribute('aria-label','远程浏览器控制');
  const toolbarLabel=document.createElement('span');toolbarLabel.textContent='远程浏览器 · 60帧远程浏览器';
  const fullscreen=document.createElement('button');fullscreen.type='button';fullscreen.textContent='全屏';fullscreen.setAttribute('aria-label','切换全屏');
  fullscreen.onclick=async()=>{try{if(document.fullscreenElement)await document.exitFullscreen();else await document.documentElement.requestFullscreen()}catch(error){fullscreen.title='当前浏览器无法进入全屏'}};
  document.addEventListener('fullscreenchange',()=>{fullscreen.textContent=document.fullscreenElement?'退出全屏':'全屏'});
  const original=document.createElement('button');original.textContent='原试用';original.onclick=()=>location.assign('http://127.0.0.1:14778/');toolbar.append(toolbarLabel,original,fullscreen);document.body.append(toolbar);
  const badge = document.createElement('div');
  badge.setAttribute('role', 'status');
  Object.assign(badge.style, {position:'fixed',bottom:'10px',right:'14px',zIndex:99999,padding:'8px 12px',font:'14px system-ui',background:'#fff',color:'#252525',border:'1px solid #ccc',pointerEvents:'none'});
  badge.textContent='独立账号会话'; document.body.append(badge);
  const status = message => badge.textContent=message;
  async function post(path, body, json=false) {
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),json?10000:120000);
    let response;try{response=await fetch(api+path,{method:'POST',body,headers:json?{'Content-Type':'application/json'}:{},signal:controller.signal})}finally{clearTimeout(timer)}
    const result=await response.json(); if(!response.ok)throw Error(result.error); return result;
  }
  const input=document.createElement('textarea');input.id='pasteboard';
  input.readOnly=false;input.setAttribute('aria-label','远程中文输入');
  Object.assign(input.style,{position:'fixed',width:'1px',height:'1px',padding:'0',border:'0',opacity:'0.01',zIndex:'-1',resize:'none'});
  document.body.append(input);
  let composing=false, queue=Promise.resolve(),pendingWork=0,remoteCopySession=false;
  window.addEventListener('blur',()=>{remoteCopySession=false});
  document.addEventListener('visibilitychange',()=>{if(document.hidden)remoteCopySession=false});
  function enqueue(action){pendingWork++;const work=queue.then(action);queue=work.catch(()=>{}).finally(()=>pendingWork--);return work}
  let selectedWindow=null,remoteWindows=[],screenWidth=1440,screenHeight=1100;
  const activeWindow=()=>{const win=remoteWindows.find(w=>w.id===selectedWindow?.id);return win?{x:win.left,y:win.top}:null};
  function screenPoint(x,y){const video=document.querySelector('#videoStream');if(!video||!video.videoWidth)return null;const r=video.getBoundingClientRect(),scale=Math.min(r.width/video.videoWidth,r.height/video.videoHeight),left=r.left+(r.width-video.videoWidth*scale)/2,top=r.top+(r.height-video.videoHeight*scale)/2;const p={x:(x-left)/scale,y:(y-top)/scale};return p.x>=0&&p.y>=0&&p.x<video.videoWidth&&p.y<video.videoHeight?p:null}
  function windowAt(p){return p&&remoteWindows.find(w=>p.x>=w.left&&p.x<w.left+w.width&&p.y>=w.top&&p.y<w.top+w.height)}
  const remoteView={point(e){const p=screenPoint(e.clientX,e.clientY),win=windowAt(p);return win?{win,native:p}:null},focus(e,p){selectedWindow=p.win;input.style.left=e.clientX+'px';input.style.top=e.clientY+'px';setTimeout(()=>input.focus({preventScroll:true}),0)}};
  const printable=e=>e.key.length===1||e.key==='Process'||e.key==='Unidentified'||e.isComposing;
  const editKeys={Backspace:'BackSpace',Delete:'Delete',Enter:'Return',Tab:'Tab',Escape:'Escape',ArrowLeft:'Left',ArrowRight:'Right',ArrowUp:'Up',ArrowDown:'Down',Home:'Home',End:'End',PageUp:'Prior',PageDown:'Next'};
  for(const type of ['keydown','keyup','keypress'])window.addEventListener(type,e=>{
    if(e.target===input&&['Control','Shift','Alt','Meta','AltGraph','CapsLock','NumLock'].includes(e.key)){e.stopImmediatePropagation();return}
    if(e.target!==input||composing||e.isComposing||e.keyCode===229)return;
    const modified=e.ctrlKey||e.metaKey;if(modified&&e.key.toLowerCase()==='v')return;
    const base=editKeys[e.key]||((modified||e.altKey)&&/^[a-z0-9]$/i.test(e.key)?e.key.toLowerCase():(modified||e.altKey)?({'+':'plus','-':'minus','=':'equal'}[e.key]||null):null);
    const key=base?[modified?'ctrl':null,e.altKey?'alt':null,e.shiftKey?'shift':null,base].filter(Boolean).join('+'):null;
    if(!key)return;e.preventDefault();e.stopImmediatePropagation();
    if(type==='keydown'){const hint=activeWindow(),copy=key==='ctrl+c'||key==='ctrl+x';if(copy)remoteCopySession=true;enqueue(()=>post('/key',JSON.stringify({key,window:hint}),true)).then(()=>{if(copy)setTimeout(()=>readRemoteClipboard(true),150)}).catch(error=>status('按键传入失败：'+error.message))}
  },true);
  for(const type of ['keydown','keyup','keypress']) window.addEventListener(type,e=>{if(e.target!==input)return;if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='l')e.preventDefault();if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='v'){e.stopImmediatePropagation();return}if(printable(e)&&!e.ctrlKey&&!e.altKey&&!e.metaKey)e.stopImmediatePropagation()},true);
  function sendText(text,method='paste'){const hint=activeWindow();return enqueue(()=>post(method==='type'?'/type':'/text',JSON.stringify({text,window:hint}),true)).then(()=>status('文字已传入远程网页')).catch(e=>status('输入失败：'+e.message))}
  function commit(method='paste'){
    if(composing||!input.value)return;
    const text=input.value; input.value='';
    sendText(text,method);
  }
  window.addEventListener('paste',e=>{
    if(e.target!==input||!e.clipboardData)return;
    if(remoteCopySession){e.preventDefault();e.stopImmediatePropagation();input.value='';composing=false;const hint=activeWindow();enqueue(()=>post('/key',JSON.stringify({key:'ctrl+v',window:hint}),true)).catch(error=>status('粘贴失败：'+error.message));return}
    const files=[...e.clipboardData.files],text=e.clipboardData.getData('text/plain');
    if(!files.length&&!text)return;
    e.preventDefault();e.stopImmediatePropagation();input.value='';composing=false;
    const image=files.find(file=>file.type.startsWith('image/'));
    if(image){const hint=activeWindow()||{x:0,y:0};enqueue(()=>post('/paste-image?'+new URLSearchParams({wx:hint.x,wy:hint.y}),image)).then(()=>status('图片已粘贴到远程网页')).catch(error=>status('图片粘贴失败：'+error.message))}
    else if(text)sendText(text);
    else status('其他文件请直接拖入远程网页');
  },true);
  window.addEventListener('beforeinput',e=>{if(e.target===input)e.stopImmediatePropagation()},true);
  input.addEventListener('compositionstart',()=>{composing=true});
  input.addEventListener('compositionend',()=>{composing=false;setTimeout(commit,0)});
  window.addEventListener('input',e=>{if(e.target!==input)return;e.stopImmediatePropagation();composing=Boolean(e.isComposing);if(!composing)commit(e.inputType==='insertText'&&/^[\x20-\x7e]+$/.test(e.data||'')?'type':'paste')},true);
  document.addEventListener('pointerup',e=>{if(e.button!==0)return;const p=screenPoint(e.clientX,e.clientY),win=windowAt(p);if(!win)return;selectedWindow=win;input.style.left=e.clientX+'px';input.style.top=e.clientY+'px';setTimeout(()=>input.focus({preventScroll:true}),0)},true);
  let deferredPointer=null,suppressMouseUp=false;
  window.addEventListener('pointerdown',e=>{if(e.button!==0||!pendingWork)return;const p=remoteView.point(e);if(!p)return;deferredPointer=p;e.preventDefault();e.stopImmediatePropagation()},true);
  for(const type of ['pointermove','mousemove','mousedown'])window.addEventListener(type,e=>{if(deferredPointer){e.preventDefault();e.stopImmediatePropagation()}},true);
  window.addEventListener('pointerup',e=>{if(!deferredPointer||e.button!==0)return;const start=deferredPointer,end=remoteView.point(e)||start;deferredPointer=null;suppressMouseUp=true;setTimeout(()=>{suppressMouseUp=false},0);e.preventDefault();e.stopImmediatePropagation();remoteView.focus(e,end);enqueue(()=>post('/pointer',JSON.stringify({from:start.native,to:end.native}),true)).then(()=>setTimeout(()=>readRemoteClipboard(false),150)).catch(error=>status('点击传入失败：'+error.message))},true);
  window.addEventListener('mouseup',e=>{if(suppressMouseUp){suppressMouseUp=false;e.preventDefault();e.stopImmediatePropagation()}},true);
  window.addEventListener('pointercancel',()=>{deferredPointer=null});
  document.addEventListener('dragover',e=>{if(e.dataTransfer?.types.includes('Files')){e.preventDefault();e.stopImmediatePropagation();e.dataTransfer.dropEffect='copy'}},true);
  document.addEventListener('drop',async e=>{
    if(!e.dataTransfer?.files.length)return;
    e.preventDefault(); e.stopImmediatePropagation();
    const p=screenPoint(e.clientX,e.clientY),win=windowAt(p);
    if(!win)return status('请拖到远程网页内容区域');
    const x=p.x-win.left,y=p.y-win.top,hint={x:win.left,y:win.top};
    const form=new FormData();for(const file of e.dataTransfer.files)form.append('files',file,file.name);
    status('正在上传文件');
    try{await post('/drop-files?'+new URLSearchParams({x,y,wx:hint.x,wy:hint.y}),form);status('文件已拖入远程网页')}catch(error){status('上传失败：'+error.message)}
  },true);
  const localPicker=document.createElement('input');localPicker.type='file';localPicker.style.display='none';document.body.append(localPicker);
  const pickerButton=document.createElement('button');pickerButton.type='button';pickerButton.textContent='选择本地文件';pickerButton.hidden=true;toolbar.insertBefore(pickerButton,fullscreen);
  let chooserTask=null,shownChooser='',pollingChooser=false;
  function openLocalPicker(){if(!chooserTask)return;localPicker.value='';localPicker.multiple=chooserTask.multiple;localPicker.accept=chooserTask.accept||'';try{if(chooserTask.directory)throw Error('文件夹暂未支持');if(localPicker.showPicker)localPicker.showPicker();else localPicker.click()}catch(error){status('请点上方的选择本地文件按钮')}}
  pickerButton.onclick=openLocalPicker;
  localPicker.onchange=async()=>{const task=chooserTask;if(!task)return;if(!localPicker.files.length){await post('/picker-cancel',JSON.stringify({id:task.id}),true);return}const form=new FormData();for(const file of localPicker.files)form.append('files',file,file.name);try{await post('/picker-files?id='+encodeURIComponent(task.id),form);status('本地文件已交给远程网页');chooserTask=null;pickerButton.hidden=true}catch(error){status('文件选择失败：'+error.message)}};
  localPicker.addEventListener('cancel',()=>{if(chooserTask)post('/picker-cancel',JSON.stringify({id:chooserTask.id}),true).catch(()=>{});chooserTask=null;pickerButton.hidden=true});
  async function pollChooser(){if(pollingChooser)return;pollingChooser=true;try{const r=await(await fetch(api+'/file-chooser')).json();chooserTask=r.task;pickerButton.hidden=!chooserTask;if(chooserTask&&shownChooser!==chooserTask.id&&document.hasFocus()){shownChooser=chooserTask.id;openLocalPicker()}}catch(e){}finally{pollingChooser=false}}
  setInterval(pollChooser,250);
  const downloadStore='remote-downloads:'+api;let storedDownloads;try{storedDownloads=JSON.parse(sessionStorage.getItem(downloadStore)||'null')}catch(e){}
  const seen=new Set(storedDownloads?.seen||[]); let initialized=!!storedDownloads?.initialized, busy=false;
  function rememberDownloads(){try{sessionStorage.setItem(downloadStore,JSON.stringify({initialized,seen:[...seen].slice(-1000)}))}catch(e){}}
  async function downloads(){
    if(busy)return;busy=true;
    try{
      const response=await fetch(api+'/downloads');if(!response.ok)throw Error('连接不可用');
      const {files}=await response.json();
      for(const file of files){
        if(seen.has(file.id))continue;
        if(!initialized){seen.add(file.id);continue}
        const a=document.createElement('a');const response=await fetch(api+'/download?id='+encodeURIComponent(file.id));if(!response.ok)throw Error('下载失败');const objectUrl=URL.createObjectURL(await response.blob());a.href=objectUrl;a.download=file.name;setTimeout(()=>URL.revokeObjectURL(objectUrl),60000);
        document.body.append(a);a.click();a.remove();seen.add(file.id);rememberDownloads();status('下载已交给本地浏览器：'+file.name);
      }
      initialized=true;rememberDownloads();
    }catch(error){status('文件连接失败：'+error.message)}finally{busy=false}
  }
  downloads();setInterval(downloads,700);
  let lastRemoteClipboard=null,pendingRemoteClipboard=null,readingRemoteClipboard=false;
  const copyOut=document.createElement('button');copyOut.type='button';copyOut.textContent='复制到本地';copyOut.title='取出远程刚复制的文字或图片';toolbar.insertBefore(copyOut,fullscreen);
  async function writeRemoteClipboard(payload){
    if(!navigator.clipboard||typeof ClipboardItem==='undefined')throw Error('当前浏览器不支持图片剪贴板');
    const formats={};
    if(payload.kind==='image'){const bytes=Uint8Array.from(atob(payload.data),c=>c.charCodeAt(0));formats['image/png']=new Blob([bytes],{type:'image/png'})}
    else {formats['text/plain']=new Blob([payload.text||''],{type:'text/plain'});if(payload.html)formats['text/html']=new Blob([payload.html],{type:'text/html'})}
    await navigator.clipboard.write([new ClipboardItem(formats)]);remoteCopySession=false;lastRemoteClipboard=payload.id;pendingRemoteClipboard=null;status(payload.kind==='image'?'图片已复制到本地，可直接粘贴':'文字已复制到本地');
  }
  async function readRemoteClipboard(force=false){
    if(readingRemoteClipboard){if(force){await new Promise(resolve=>setTimeout(resolve,80));return readRemoteClipboard(true)}return}if(!document.hasFocus())return;readingRemoteClipboard=true;
    try{const meta=await(await fetch(api+'/clipboard?meta=1')).json();if(meta.error)throw Error(meta.error);if(meta.kind==='empty'||(!force&&(lastRemoteClipboard===null||meta.id===lastRemoteClipboard))){lastRemoteClipboard=meta.id;return}
      const payload=await(await fetch(api+'/clipboard')).json();if(payload.error)throw Error(payload.error);if(payload.kind==='empty')return;pendingRemoteClipboard=payload;
      try{await writeRemoteClipboard(payload)}catch(error){status('远程内容已就绪，请点“复制到本地”完成')}
    }catch(error){if(force)status('复制失败：'+error.message)}finally{readingRemoteClipboard=false}
  }
  copyOut.onclick=async()=>{try{if(pendingRemoteClipboard)await writeRemoteClipboard(pendingRemoteClipboard);else await readRemoteClipboard(true)}catch(error){status('复制失败：'+error.message)}};
  fetch(api+'/clipboard?meta=1').then(r=>r.json()).then(r=>{lastRemoteClipboard=r.id}).catch(()=>{});
  document.addEventListener('pointerup',e=>{if(e.button===0&&!toolbar.contains(e.target))setTimeout(()=>readRemoteClipboard(false),350)},true);
  // These are client window-decoration icons, never images inside remote websites.
  const iconFallback='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="white" stroke="#596579"/><path d="M2 6h12" stroke="#596579"/></svg>');
  function repairDecorationIcons(){document.querySelectorAll('img.windowicon').forEach(icon=>{icon.alt='';if(!icon.getAttribute('src')||(icon.complete&&!icon.naturalWidth))if(icon.src!==iconFallback)icon.src=iconFallback})}
  document.addEventListener('error',e=>{if(e.target.matches?.('img.windowicon')&&e.target.src!==iconFallback)e.target.src=iconFallback},true);
  new MutationObserver(repairDecorationIcons).observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['src']});repairDecorationIcons();
  let layoutKey='',busyLayout=false,resolutionKey='',resolutionSent=0,maxWidth=1440,maxHeight=1100;
  async function arrange(){
    const scale=Math.min(1,maxWidth/innerWidth,maxHeight/(innerHeight-48)),width=Math.max(640,Math.floor(innerWidth*scale/2)*2),height=Math.max(400,Math.floor((innerHeight-48)*scale/2)*2),two=false,key=width+':'+height+':'+two;
    const video=document.querySelector('#videoStream'),mismatch=!video||Math.abs(video.videoWidth-width)>2||Math.abs(video.videoHeight-height)>2;
    if(window.enable_resize===true&&(resolutionKey!==key||(mismatch&&Date.now()-resolutionSent>1800))){window.postMessage({type:'setUseCssScaling',value:true,persist:false},location.origin);window.postMessage({type:'setManualResolution',width,height},location.origin);resolutionKey=key;resolutionSent=Date.now()}
    if(mismatch||busyLayout)return;
    busyLayout=true;try{
      const observed=await(await fetch(api+'/windows')).json();remoteWindows=observed.windows;screenWidth=observed.width;screenHeight=observed.height;maxWidth=observed.maxWidth;maxHeight=observed.maxHeight;
      const count=two?2:1,total=Math.min(width-32,two?2600:1408),panel=Math.floor((total-16*(count-1))/count),left=Math.floor((width-(panel*count+16*(count-1)))/2);
      const matches=remoteWindows.length>=count&&remoteWindows.slice(0,count).every((w,i)=>w.left===left+i*(panel+16)&&w.top===16&&w.width===panel&&w.height===height-32);
      if(key===layoutKey&&matches)return;
      const r=await post('/layout',JSON.stringify({two,width,height}),true);remoteWindows=r.windows;screenWidth=r.width;screenHeight=r.height;if(r.ready)layoutKey=key;
    }catch(e){status('布局连接失败：'+e.message)}finally{busyLayout=false}
  }
  function fitVideo(){const v=document.querySelector('#videoStream');if(!v?.videoWidth)return;const scale=Math.min(innerWidth/v.videoWidth,(innerHeight-48)/v.videoHeight),w=v.videoWidth*scale,h=v.videoHeight*scale;for(const [name,value] of Object.entries({width:w+'px',height:h+'px',left:(innerWidth-w)/2+'px',top:(innerHeight-48-h)/2+'px'}))v.style.setProperty(name,value,'important')}setInterval(fitVideo,250);window.addEventListener('resize',fitVideo);arrange();setInterval(arrange,600);window.addEventListener('resize',arrange);
  setInterval(async()=>{try{const r=await(await fetch(api+'/windows')).json();remoteWindows=r.windows}catch(e){}},1500);
})();
