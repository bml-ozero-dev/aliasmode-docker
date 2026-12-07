"""Dedicated Linux graphical worker; accepts one validated uploaded-account seed on stdin."""
import os,sys,json,pathlib,hashlib,subprocess,shutil,socket,time,urllib.request,signal,tempfile
from remote_restore_policy import needs_session_restore
BASE=pathlib.Path('/var/lib/account-browser-remote')
def alive(url):
 try:
  with urllib.request.urlopen(url,timeout=2) as r:return r.status==200
 except Exception:return False
def emit(value):print(json.dumps(value),flush=True)

def load_native_idle(endpoint,directory):
 import websocket
 with urllib.request.urlopen(endpoint+'/json/version',timeout=5) as r:browser=json.load(r)
 ws=websocket.create_connection(browser['webSocketDebuggerUrl'],timeout=8,suppress_origin=True)
 try:
  ws.send(json.dumps({'id':1,'method':'Extensions.loadUnpacked','params':{'path':directory}}))
  while True:
   result=json.loads(ws.recv())
   if result.get('id')==1:break
  if result.get('error'):raise RuntimeError('原生页面休眠扩展加载失败：'+result['error'].get('message',''))
  ws.send(json.dumps({'id':2,'method':'Extensions.getExtensions'}))
  while True:
   verified=json.loads(ws.recv())
   if verified.get('id')==2:break
  if not any(e.get('id')==result.get('result',{}).get('id') and e.get('enabled') for e in verified.get('result',{}).get('extensions',[])):
   raise RuntimeError('原生休眠扩展加载后未启用，未打开业务网页')
  return result.get('result',{}).get('id')
 finally:ws.close()
def reserve(seed):
 import fcntl
 identity=seed['accountId'];key=hashlib.sha256(identity.encode()).hexdigest()[:16];user='ar-'+key
 with (BASE/'registry.lock').open('a') as lock:
  fcntl.flock(lock,fcntl.LOCK_EX);file=BASE/'registry.json';db=json.loads(file.read_text()) if file.exists() else {}
  if identity not in db:
   used={v['slot'] for v in db.values()};slot=0
   while True:
    if slot not in used:
     sockets=[]
     try:
      for port in [21000+slot*3,21001+slot*3,21002+slot*3]:
       s=socket.socket();s.bind(('127.0.0.1',port));sockets.append(s)
      break
     except OSError:pass
     finally:
      for s in sockets:s.close()
    slot+=1
    if slot>1000:raise RuntimeError('远程环境资源已满')
   db[identity]={'accountId':identity,'user':user,'slot':slot,'streamPort':21000+slot*3,'bridgePort':21001+slot*3,'cdpPort':21002+slot*3,'display':300+slot,'initialized':False}
   temp=BASE/'registry.tmp';temp.write_text(json.dumps(db));os.chmod(temp,0o600);temp.replace(file)
  return db[identity]
def update(info):
 import fcntl
 with (BASE/'registry.lock').open('a') as lock:
  fcntl.flock(lock,fcntl.LOCK_EX);f=BASE/'registry.json';db=json.loads(f.read_text());db[info['accountId']]=info;t=BASE/'registry.tmp';t.write_text(json.dumps(db));os.chmod(t,0o600);t.replace(f)
def download_patch(text, start, replacement, end=None):
 if text.count(start)!=1 or (end is not None and text.count(end)!=1):
  raise RuntimeError('远程下载模板版本不符：'+start.strip())
 first=text.index(start)
 last=text.index(end) if end is not None else first+len(start)
 if last<=first:raise RuntimeError('远程下载模板顺序不符：'+start.strip())
 return text[:first]+replacement+text[last:]

def patch_download_bridge(code):
 code=download_patch(code,'from file_chooser import ChooserWatch\n',
  'from file_chooser import ChooserWatch\nfrom remote_download_manager import DownloadManager\n')
 code=download_patch(code,"DOWNLOAD=pathlib.Path('/home/selkies-dual60-check/dual60/downloads'); DOWNLOAD.mkdir(exist_ok=True)\n",
  "DOWNLOAD=ROOT/'downloads'\nDOWNLOADS=None\n")
 code=download_patch(code,'def file_id(file):\n','','def upload_parts(content_type,raw):\n')
 code=download_patch(code,'class Handler(BaseHTTPRequestHandler):\n','''class DownloadServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

class Handler(BaseHTTPRequestHandler):
    download_origin = ORIGIN

    def serve_download(self,path,head=False):
        identity=urllib.parse.parse_qs(path.query).get('id',[''])[0]
        DOWNLOADS.serve_file(self,identity,head=head)

    def do_HEAD(self):
        if self.headers.get('Host')!='127.0.0.1:14793':
            self.headers_for(403,'text/plain',0);return self.end_headers()
        path=urllib.parse.urlsplit(self.path)
        if path.path=='/download':return self.serve_download(path,head=True)
        self.headers_for(404,'text/plain',0);self.end_headers()

''')
 code=download_patch(code,"        if path.path=='/downloads':\n",'''        if path.path=='/downloads':return self.reply(200,DOWNLOADS.listing())
        if path.path=='/download':return self.serve_download(path)
        if path.path=='/downloads/events':return DOWNLOADS.serve_events(self)
        self.reply(404,{'error':'不存在'})

''','    def do_POST(self):\n')
 tail="    ThreadingHTTPServer(('127.0.0.1',14793),Handler).serve_forever()\n"
 code=download_patch(code,'    # Keep the configuring browser connection alive: Chromium resets its download policy on detach.\n',
  '    DOWNLOADS=DownloadManager(DOWNLOAD,19283,log)\n    DOWNLOADS.start()\n',tail)
 return download_patch(code,tail,"    DownloadServer(('127.0.0.1',14793),Handler).serve_forever()\n")

def patch_download_client(js):
 old_start="  const downloadStore='remote-downloads:'+api;"
 old_end='  downloads();setInterval(downloads,700);\n'
 js=download_patch(js,old_start,'  accountRemoteDownloads(api, toolbar, status);\n',old_end)
 js=download_patch(js,old_end,'')
 client=pathlib.Path(__file__).with_name('remote-download-client.js').read_text(encoding='utf-8')
 return client+'\n'+js

def configure_download_preferences(profile, downloads, idle_path, user):
 default=profile/'Default';default.mkdir(parents=True,exist_ok=True)
 prefs=default/'Preferences';values=json.loads(prefs.read_text(encoding='utf-8')) if prefs.exists() else {}
 values.setdefault('download',{}).update(default_directory=str(downloads),prompt_for_download=False,directory_upgrade=True)
 if idle_path:values.setdefault('extensions',{}).setdefault('ui',{})['developer_mode']=True
 with tempfile.NamedTemporaryFile(mode='w',encoding='utf-8',dir=default,delete=False) as temp:
  pending=pathlib.Path(temp.name)
  try:
   json.dump(values,temp);temp.close();pending.replace(prefs)
  finally:pending.unlink(missing_ok=True)
 subprocess.run(['chown','-R',user+':'+user,str(profile)],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)

def run():
 BASE.mkdir(mode=0o700,exist_ok=True)
 seed=json.loads(pathlib.Path(sys.argv[1]).read_text(encoding='utf-8-sig'));info=reserve(seed);home=pathlib.Path('/home')/info['user'];root=home/'remote';children=[];chrome=None
 response={**info,'stream':'http://127.0.0.1:'+str(info['streamPort']),'bridge':'http://127.0.0.1:'+str(info['bridgePort']),'endpoint':'http://127.0.0.1:'+str(info['cdpPort'])}
 browser_running=alive(response['endpoint']+'/json/version');saved_cookie_names=set();saved_cookie_mtime_ms=0
 if seed.get('originalLoginRevision') and not browser_running:
  saved=home/'browser-profile'/'.remote-session-cookies.json'
  if saved.exists():
   try:
    saved_cookie_names={c['name'] for c in json.loads(saved.read_text()) if c.get('value') and (not c.get('expires') or c['expires']<0 or c['expires']>time.time())}
    saved_cookie_mtime_ms=saved.stat().st_mtime*1000
   except (OSError,ValueError,TypeError,KeyError):pass
 restore_required=needs_session_restore(info,seed,browser_running,saved_cookie_names,saved_cookie_mtime_ms)
 if info['initialized'] and not restore_required and browser_running and alive(response['bridge']+'/windows') and alive(response['stream']+'/'):
  response.update(browserStarted=False,restoredSession=False)
  emit({'stage':'ready',**response});return
 try:
  subprocess.run(['id',info['user']],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True)
 except subprocess.CalledProcessError:subprocess.run(['useradd','-m','-s','/bin/bash',info['user']],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
 import pwd
 uid=pwd.getpwnam(info['user']).pw_uid;display_pid=None
 from remote_external_handler import configure
 configure(home,uid)
 for proc in pathlib.Path('/proc').iterdir():
  if not proc.name.isdigit():continue
  try:
   args=(proc/'cmdline').read_bytes().split(b'\0')
   if proc.stat().st_uid==uid and args[:2]==[b'Xvfb',(':'+str(info['display'])).encode()]:display_pid=int(proc.name);break
  except (FileNotFoundError,PermissionError,ProcessLookupError):pass
 if display_pid and os.stat('/proc/self/ns/mnt').st_ino!=os.stat('/proc/'+str(display_pid)+'/ns/mnt').st_ino:
  os.execvp('nsenter',['nsenter','--target',str(display_pid),'--mount','python3',__file__,sys.argv[1]])
 root.mkdir(exist_ok=True);os.chmod(home,0o700);(home/'.runtime').mkdir(exist_ok=True);os.chmod(home/'.runtime',0o700)
 downloads=root/'downloads'
 if downloads.is_symlink():raise RuntimeError('远程下载目录无效')
 downloads.mkdir(mode=0o700,exist_ok=True)
 template=pathlib.Path('/opt/account-browser-remote/template');code=patch_download_bridge((template/'bridge.py').read_text(encoding='utf-8'))
 for old,new in [('/home/selkies-dual60-check/dual60',str(root)),('/home/selkies-dual60-check',str(home)),('14792',str(info['streamPort'])),('14793',str(info['bridgePort'])),('19283',str(info['cdpPort'])),(':184',':'+str(info['display']))]:code=code.replace(old,new)
 start=(seed.get('urls') or ['about:blank'])[0]
 code=code.replace('http://127.0.0.1:18763/?pane=2',(seed.get('urls') or [start])[-1 if len(seed.get('urls',[]))>1 else 0])
 code=code.replace('2600 if count==2 else 1408','2600 if count==2 else 3808')
 (root/'bridge.py').write_text(code,encoding='utf-8')
 shutil.copy2(pathlib.Path(__file__).with_name('remote-download-manager.py'),root/'remote_download_manager.py')
 for name in ['file_chooser.py','responsive_screen.py']:shutil.copy2(template/name,root/name)
 if seed.get('nativeIdleExtensionPath'):
  shutil.copy2(pathlib.Path(__file__).with_name('remote-native-idle-guard.py'),root/'native_idle_guard.py')
  chooser=(root/'file_chooser.py').read_text()
  anchor='    def watch(self):\n        while True:\n            try:\n'
  replacement=anchor+"                from native_idle_guard import keep_attachment\n                if not keep_attachment("+repr(seed['nativeIdleExtensionPath']+'/remote-state.json')+','+repr(seed['accountId'])+") and not self.get():\n                    for session in list(self.sessions.values()):session.close()\n                    self.sessions.clear();time.sleep(.35);continue\n"
  if anchor not in chooser:raise RuntimeError('文件选择器休眠适配版本不符')
  (root/'file_chooser.py').write_text(chooser.replace(anchor,replacement,1))
 if not(root/'www').exists():shutil.copytree(template/'www',root/'www')
 shutil.copy2(template/'www/selkies-core.js',root/'www/selkies-core.js')
 js=patch_download_client((template/'www/dual60-bridge.js').read_text(encoding='utf-8')).replace('14793',str(info['bridgePort']))
 js=pathlib.Path(__file__).with_name('remote-display-policy.js').read_text()+'\n'+js
 js=js.replace('maxWidth=1440,maxHeight=1100','maxWidth=3840,maxHeight=2160')
 for old_plan in ("const scale=Math.min(1,maxWidth/innerWidth,maxHeight/(innerHeight-48)),width=Math.max(640,Math.floor(innerWidth*scale/2)*2),height=Math.max(400,Math.floor((innerHeight-48)*scale/2)*2),two=innerWidth>=1360,key=width+':'+height+':'+two;","const scale=Math.min(1,maxWidth/innerWidth,maxHeight/(innerHeight-48)),width=Math.max(640,Math.floor(innerWidth*scale/2)*2),height=Math.max(400,Math.floor((innerHeight-48)*scale/2)*2),two=false,key=width+':'+height+':'+two;"):
  js=js.replace(old_plan,"const {width,height,two}=accountRemoteDisplayPlan(innerWidth,innerHeight,maxWidth,maxHeight),key=width+':'+height+':'+two;")
 js=js.replace('two?2600:1408','two?2600:3808')
 js=js.replace("const video=document.querySelector('#videoStream');if(!video||!video.videoWidth)return null;const r=video.getBoundingClientRect(),scale=Math.min(r.width/video.videoWidth,r.height/video.videoHeight),left=r.left+(r.width-video.videoWidth*scale)/2,top=r.top+(r.height-video.videoHeight*scale)/2;const p={x:(x-left)/scale,y:(y-top)/scale};return p.x>=0&&p.y>=0&&p.x<video.videoWidth&&p.y<video.videoHeight?p:null","const s=accountRemoteSurface();if(!s)return null;const r=s.el.getBoundingClientRect();if(!r.width||!r.height)return null;const scale=Math.min(r.width/s.w,r.height/s.h),left=r.left+(r.width-s.w*scale)/2,top=r.top+(r.height-s.h*scale)/2;const p={x:(x-left)/scale,y:(y-top)/scale};return p.x>=0&&p.y>=0&&p.x<s.w&&p.y<s.h?p:null")
 js=js.replace("const video=document.querySelector('#videoStream'),mismatch=!video||Math.abs(video.videoWidth-width)>2||Math.abs(video.videoHeight-height)>2;","const s=accountRemoteTargetSurface(),mismatch=!s||Math.abs(s.w-width)>2||Math.abs(s.h-height)>2;")
 js=js.replace("function fitVideo(){const v=document.querySelector('#videoStream');if(!v?.videoWidth)return;const scale=Math.min(innerWidth/v.videoWidth,(innerHeight-48)/v.videoHeight),w=v.videoWidth*scale,h=v.videoHeight*scale;for(const [name,value] of Object.entries({width:w+'px',height:h+'px',left:(innerWidth-w)/2+'px',top:(innerHeight-48-h)/2+'px'}))v.style.setProperty(name,value,'important')}","function fitVideo(){const s=accountRemoteSurface();if(!s)return;const scale=Math.min(innerWidth/s.w,(innerHeight-48)/s.h),w=s.w*scale,h=s.h*scale;for(const [name,value] of Object.entries({position:'absolute',width:w+'px',height:h+'px',left:(innerWidth-w)/2+'px',top:(innerHeight-48-h)/2+'px'}))s.el.style.setProperty(name,value,'important')}")
 (root/'www/dual60-bridge.js').write_text(js,encoding='utf-8')
 extdirs=[]
 for ext in seed.get('extensions',[]):
  extroot=root/'extensions'/ext['id'];extroot.mkdir(parents=True,exist_ok=True);extdirs.append(str(extroot))
  for file in ext['files']:
   rel=pathlib.PurePosixPath(file['path']);assert not rel.is_absolute() and '..' not in rel.parts
   dest=extroot/str(rel);dest.parent.mkdir(parents=True,exist_ok=True)
   import base64
   dest.write_bytes(base64.b64decode(file['base64']))
 subprocess.run(['chown','-R',info['user']+':'+info['user'],str(root),str(home/'.runtime')],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
 env={**os.environ,'DISPLAY':':'+str(info['display']),'XAUTHORITY':str(home/'.Xauthority'),'XDG_RUNTIME_DIR':str(home/'.runtime'),'TZ':seed['profile'].get('timezone') or 'UTC'};env.pop('WAYLAND_DISPLAY',None)
 def launch(args,name):
  log=(root/(name+'.log')).open('ab');p=subprocess.Popen(['runuser','-u',info['user'],'--',*args],env=env,cwd=root,stdin=subprocess.DEVNULL,stdout=log,stderr=log,close_fds=True);children.append(p);return p
 try:
  app_dir=pathlib.Path(__file__).resolve().parent
  def _wsl_to_win(p):
   s=str(p)
   return s[5].upper()+':'+s[6:] if s.startswith('/mnt/') and len(s)>6 and s[6]=='/' else s
  proxy=seed['profile'].get('proxy');proxy_port=None
  if proxy and not alive(response['endpoint']+'/json/version'):
   win_bun=app_dir/'runtime'/'bun-windows-x64'/'bun.exe'
   if win_bun.exists() and str(app_dir).startswith('/mnt/'):
    # The source loopback belongs to Windows, not to this Linux network namespace.
    relay=subprocess.Popen([str(win_bun),_wsl_to_win(app_dir/'remote-proxy.ts')],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
    children.append(relay);relay.stdin.write(json.dumps(proxy).encode());relay.stdin.close()
    ready=json.loads(relay.stdout.readline());relay.stdout.close()
    if not ready.get('port'):raise RuntimeError('原账号代理转接启动失败，未改成直连')
    tunnel=subprocess.Popen(['python3',str(app_dir/'remote-proxy-transport.py'),str(ready['port'])],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
    children.append(tunnel);proxy_port=json.loads(tunnel.stdout.readline())['port'];tunnel.stdout.close()
   else:
    bun_bin=os.environ.get('BUN_BIN','bun')
    relay=subprocess.Popen([bun_bin,str(app_dir/'remote-proxy.ts')],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
    children.append(relay);relay.stdin.write(json.dumps(proxy).encode());relay.stdin.close()
    ready=json.loads(relay.stdout.readline());relay.stdout.close()
    if not ready.get('port'):raise RuntimeError('原账号代理转接启动失败，未改成直连')
    proxy_port=ready['port']
  if not display_pid:
   pathlib.Path('/tmp/.X11-unix').mkdir(parents=True,exist_ok=True)
   subprocess.run(['mount','--make-rprivate','/'],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
   subprocess.run(['mount','-t','tmpfs','-o','mode=1777','tmpfs','/tmp/.X11-unix'],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
   launch(['Xvfb',env['DISPLAY'],'-screen','0','3840x2160x24','-ac','-nolisten','tcp','-noreset'],'display');time.sleep(.6)
  args=['google-chrome','--in-process-gpu','--disable-gpu-sandbox','--disable-gpu','--ozone-platform=x11','--disable-dev-shm-usage','--no-first-run','--no-default-browser-check','--disable-features=Translate','--enable-smooth-scrolling','--user-data-dir='+str(home/'browser-profile'),'--remote-debugging-port='+str(info['cdpPort']),'--remote-debugging-address=127.0.0.1','--force-device-scale-factor=1','--hide-crash-restore-bubble','--window-size=696,1068','--window-position=16,16','--lang=zh-CN']
  if os.environ.get('CHROME_NO_SANDBOX')=='1':args.append('--no-sandbox')
  idle_path=seed.get('nativeIdleExtensionPath')
  if idle_path:
   idle_root=os.environ.get('REMOTE_IDLE_ROOT') or str(pathlib.Path(os.environ.get('ACCOUNT_BROWSER_DATA','/data/account-browser'))/'remote-personal'/'native-idle')
   if len(idle_root)>2 and idle_root[1]==':':idle_root='/mnt/'+idle_root[0].lower()+idle_root[2:].replace('\\','/')
   expected=str(pathlib.Path(idle_root)/seed['accountId'])
   if idle_path!=expected:raise RuntimeError('休眠扩展路径不符')
   args.append('--enable-unsafe-extension-debugging')
  if seed['profile'].get('ua'):args.append('--user-agent='+seed['profile']['ua'])
  if proxy_port:args.extend(['--proxy-server=http://127.0.0.1:'+str(proxy_port),'--proxy-bypass-list=<-loopback>','--force-webrtc-ip-handling-policy=disable_non_proxied_udp'])
  if extdirs and not idle_path:args.extend(['--load-extension='+','.join(extdirs),'--disable-extensions-except='+','.join(extdirs)])
  browser_alive=alive(response['endpoint']+'/json/version')
  if not browser_alive:
   configure_download_preferences(home/'browser-profile',downloads,idle_path,info['user'])
   for lock_name in ('SingletonLock','SingletonCookie','SingletonSocket'):
    try:(home/'browser-profile'/lock_name).unlink()
    except FileNotFoundError:pass
  args.append('about:blank');chrome=launch(args,'browser') if not browser_alive else None
  for _ in range(100):
   if alive(response['endpoint']+'/json/version'):break
   if chrome and chrome.poll() is not None:raise RuntimeError('远程浏览器启动失败')
   time.sleep(.15)
  else:raise RuntimeError('远程浏览器启动超时')
  if idle_path:response['nativeIdleExtensionId']=load_native_idle(response['endpoint'],idle_path)
  response.update(browserStarted=chrome is not None,restoredSession=False)
  if restore_required:
   emit({'stage':'browser-ready',**response});ackfile=pathlib.Path(sys.argv[1]+'.ack')
   for _ in range(900):
    if ackfile.exists():break
    time.sleep(.2)
   ack=json.loads(ackfile.read_text() if ackfile.exists() else '{}')
   if ack.get('stage')!='restore-done':raise RuntimeError('上传版本恢复未确认')
   info['initialized']=True;info['version']=seed['version']
   if seed.get('originalLoginRevision'):info['originalLoginRevision']=seed['originalLoginRevision']
   update(info)
   response['restoredSession']=True
  if not alive(response['bridge']+'/windows'):launch(['python3','bridge.py'],'bridge')
  if not alive(response['stream']+'/'):launch(['/opt/xpra-quality-research/squashfs-root/usr/conda/bin/selkies','--addr=127.0.0.1','--port='+str(info['streamPort']),'--web-root='+str(root/'www'),'--enable-basic-auth=false','--enable-https=false','--audio-enabled=false','--microphone-enabled=false','--webcam-enabled=false','--gamepad-enabled=false','--enable-clipboard=false','--enable-resize=true','--use-css-scaling=true','--force-aligned-resolution=false','--ui-show-sidebar=false','--encoder=h264enc,jpeg','--framerate=60-60','--video-bitrate=16000'],'stream')
  for _ in range(100):
   if alive(response['stream']+'/') and alive(response['bridge']+'/windows'):break
   time.sleep(.2)
  else:raise RuntimeError('远程画面连接尚未就绪')
  emit({'stage':'ready',**response})
  while (chrome.poll() is None if chrome else alive(response['endpoint']+'/json/version')):time.sleep(1)
 finally:
  for child in reversed(children):
   if child.poll() is None:
    child.terminate()
    try:child.wait(timeout=3)
    except subprocess.TimeoutExpired:pass
if __name__=='__main__':
 try:run()
 except Exception as e:emit({'stage':'error','error':str(e) if isinstance(e,(RuntimeError,AssertionError)) else '远程环境准备失败'});sys.exit(1)
