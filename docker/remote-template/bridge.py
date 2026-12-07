"""Loopback-only bridge for the dedicated, unauthenticated test browser, never real profiles."""
import hashlib, json, pathlib, threading, time, urllib.request, urllib.parse, uuid, subprocess, os, base64, ctypes, re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import websocket
from email.parser import BytesParser
from email.policy import default as email_policy
from file_chooser import ChooserWatch

ROOT=pathlib.Path('/home/selkies-dual60-check/dual60')
UPLOAD=ROOT/'uploads'; UPLOAD.mkdir(exist_ok=True)
DOWNLOAD=pathlib.Path('/home/selkies-dual60-check/dual60/downloads'); DOWNLOAD.mkdir(exist_ok=True)
ORIGIN='http://127.0.0.1:14792'
LOCK=threading.Lock()
INPUT_LOCK=threading.Lock()
INCOMING_CLIPBOARD_OWNER=0
CHOOSER=None

def clipboard_owner():
    x=ctypes.CDLL('libX11.so.6')
    x.XOpenDisplay.argtypes=[ctypes.c_char_p];x.XOpenDisplay.restype=ctypes.c_void_p
    x.XInternAtom.argtypes=[ctypes.c_void_p,ctypes.c_char_p,ctypes.c_int];x.XInternAtom.restype=ctypes.c_ulong
    x.XGetSelectionOwner.argtypes=[ctypes.c_void_p,ctypes.c_ulong];x.XGetSelectionOwner.restype=ctypes.c_ulong
    x.XCloseDisplay.argtypes=[ctypes.c_void_p]
    d=x.XOpenDisplay(b':184')
    if not d:return 0
    try:return x.XGetSelectionOwner(d,x.XInternAtom(d,b'CLIPBOARD',0))
    finally:x.XCloseDisplay(d)

def native_paste(raw,mimetype,window=None):
    global INCOMING_CLIPBOARD_OWNER
    environment={**os.environ,'DISPLAY':':184','XAUTHORITY':'/home/selkies-dual60-check/.Xauthority'}
    with INPUT_LOCK:
        if window:
            found=subprocess.run(['xdotool','search','--onlyvisible','--class','google-chrome'],env=environment,capture_output=True,text=True,timeout=3)
            best=None;score=float('inf')
            for identity in found.stdout.split():
                geometry=subprocess.run(['xdotool','getwindowgeometry','--shell',identity],env=environment,capture_output=True,text=True,timeout=3)
                values=dict(line.split('=',1) for line in geometry.stdout.splitlines() if '=' in line)
                distance=abs(int(values.get('X',0))-float(window['x']))+abs(int(values.get('Y',0))-float(window['y']))
                if distance<score:best=identity;score=distance
            if best:subprocess.run(['xdotool','windowfocus','--sync',best],env=environment,check=True,timeout=3)
        subprocess.run(['xclip','-display',':184','-selection','clipboard','-t',mimetype],input=raw,env=environment,check=True,timeout=5,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        subprocess.run(['xdotool','key','--clearmodifiers','ctrl+v'],env=environment,check=True,timeout=5,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        INCOMING_CLIPBOARD_OWNER=clipboard_owner()

def native_type(text,window=None,key=None):
    if key is not None:
        if not re.fullmatch(r'(ctrl\+)?(alt\+)?(shift\+)?(?:[a-z0-9]|plus|minus|equal|BackSpace|Delete|Return|Tab|Escape|Left|Right|Up|Down|Home|End|Prior|Next)',key):raise ValueError('按键无效')
    elif not text or len(text)>10000 or any(ord(char)<32 or ord(char)>126 for char in text):raise ValueError('普通按键内容无效')
    environment={**os.environ,'DISPLAY':':184','XAUTHORITY':'/home/selkies-dual60-check/.Xauthority'}
    with INPUT_LOCK:
        if window:
            found=subprocess.run(['xdotool','search','--onlyvisible','--class','google-chrome'],env=environment,capture_output=True,text=True,timeout=3)
            best=None;score=float('inf')
            for identity in found.stdout.split():
                state=subprocess.run(['xdotool','getwindowgeometry','--shell',identity],env=environment,capture_output=True,text=True,timeout=3)
                values=dict(line.split('=',1) for line in state.stdout.splitlines() if '=' in line)
                distance=abs(int(values.get('X',0))-float(window['x']))+abs(int(values.get('Y',0))-float(window['y']))
                if distance<score:best=identity;score=distance
            if best:subprocess.run(['xdotool','windowfocus','--sync',best],env=environment,check=True,timeout=3)
        command=['xdotool','key','--clearmodifiers',key] if key is not None else ['xdotool','type','--clearmodifiers','--delay','0','--',text]
        subprocess.run(command,env=environment,check=True,timeout=5,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)

def outgoing_clipboard(metadata=False):
    environment={**os.environ,'DISPLAY':':184','XAUTHORITY':'/home/selkies-dual60-check/.Xauthority'}
    def read(target):
        result=subprocess.run(['xclip','-display',':184','-selection','clipboard','-out','-target',target],env=environment,capture_output=True,timeout=3)
        if result.returncode: return b''
        if len(result.stdout)>32*1024*1024:raise ValueError('复制内容超过32兆字节')
        return result.stdout
    with INPUT_LOCK:
        if INCOMING_CLIPBOARD_OWNER and clipboard_owner()==INCOMING_CLIPBOARD_OWNER:return {'kind':'empty','id':'incoming'}
        targets=read('TARGETS').decode('utf-8','replace').splitlines()
        if not targets:return {'kind':'empty','id':'empty'}
        timestamp=read('TIMESTAMP') if 'TIMESTAMP' in targets else b''
        if 'image/png' in targets:
            raw=read('image/png')
            if not raw:return {'kind':'empty','id':'empty'}
            result={'kind':'image','mime':'image/png','id':hashlib.sha256(b'image/png'+raw+timestamp).hexdigest(),'bytes':len(raw)}
            if not metadata:result['data']=base64.b64encode(raw).decode('ascii')
            return result
        text_target=next((t for t in ('UTF8_STRING','text/plain;charset=utf-8','text/plain') if t in targets),None)
        raw=read(text_target) if text_target else b''
        html=read('text/html') if 'text/html' in targets else b''
        if not raw and not html:return {'kind':'empty','id':'empty'}
        result={'kind':'html' if html else 'text','id':hashlib.sha256(raw+b'\0'+html+timestamp).hexdigest(),'bytes':len(raw)+len(html)}
        if not metadata:
            result['text']=raw.decode('utf-8','replace')
            if html:result['html']=html.decode('utf-8','replace')
        return result

def cdp(method, params=None, window=None):
    with LOCK:
        with urllib.request.urlopen('http://127.0.0.1:19283/json/list',timeout=5) as response:
            pages=json.load(response)
        # This port belongs exclusively to the new test browser. Never discover other ports.
        candidates=[p for p in pages if p.get('type')=='page']
        page=candidates[0]
        if window and len(candidates)>1:
            best=float('inf')
            for candidate in candidates:
                probe=websocket.create_connection(candidate['webSocketDebuggerUrl'],timeout=5,suppress_origin=True)
                try:
                    probe.send(json.dumps({'id':1,'method':'Browser.getWindowForTarget','params':{'targetId':candidate['id']}}))
                    while True:
                        answer=json.loads(probe.recv())
                        if answer.get('id')==1:break
                    bounds=answer['result']['bounds']
                    probe.send(json.dumps({'id':2,'method':'Runtime.evaluate','params':{'expression':'({visible:document.visibilityState==="visible",focused:document.hasFocus()})','returnByValue':True}}))
                    while True:
                        state=json.loads(probe.recv())
                        if state.get('id')==2:break
                    visibility=state.get('result',{}).get('result',{}).get('value',{})
                    score=(abs(bounds.get('left',0)-float(window['x']))+abs(bounds.get('top',0)-float(window['y'])))*1000+(0 if visibility.get('visible') else 100)+(0 if visibility.get('focused') else 1)
                    if score<best:best=score;page=candidate
                finally:probe.close()
        sock=websocket.create_connection(page['webSocketDebuggerUrl'],timeout=10,suppress_origin=True)
        try:
            sock.send(json.dumps({'id':1,'method':method,'params':params or {}}))
            while True:
                result=json.loads(sock.recv())
                if result.get('id')==1:
                    if 'error' in result: raise RuntimeError(str(result['error']))
                    return result.get('result',{})
        finally: sock.close()

def log(data):
    with (ROOT/'bridge-events.jsonl').open('a',encoding='utf-8') as output:
        output.write(json.dumps({'time':time.time(),**data},ensure_ascii=False)+'\n')

def file_id(file):
    state=file.stat()
    return hashlib.sha256((file.name+'|'+str(state.st_mtime_ns)+'|'+str(state.st_size)).encode()).hexdigest()

def upload_parts(content_type,raw):
    message=BytesParser(policy=email_policy).parsebytes(('Content-Type: '+content_type+'\r\nMIME-Version: 1.0\r\n\r\n').encode()+raw)
    if not message.is_multipart():raise ValueError('上传格式无效')
    folder=UPLOAD/uuid.uuid4().hex;folder.mkdir(mode=0o700);files=[]
    for part in message.iter_parts():
        name=part.get_filename()
        if name is None:continue
        safe=pathlib.Path(name.replace('\\','/')).name
        if safe in ('','.','..'):raise ValueError('文件名无效')
        sub=folder/str(len(files));sub.mkdir(mode=0o700);file=sub/safe;file.write_bytes(part.get_payload(decode=True));files.append(file)
    if not files:raise ValueError('没有选中文件')
    return files

def dispatch_drop(files,x,y,window):
    metrics=cdp('Runtime.evaluate',{'expression':'JSON.stringify({scale:outerWidth/innerWidth,top:outerHeight-innerHeight*(outerWidth/innerWidth),width:innerWidth,height:innerHeight})','returnByValue':True},window)
    metrics=json.loads(metrics['result']['value']);x/=metrics['scale'];y=(y-metrics['top'])/metrics['scale']
    if not 0<=x<metrics['width'] or not 0<=y<metrics['height']:raise ValueError('请拖到远程网页内容区域')
    data={'items':[],'files':[str(file) for file in files],'dragOperationsMask':1}
    for kind in ('dragEnter','dragOver','drop'):cdp('Input.dispatchDragEvent',{'type':kind,'x':x,'y':y,'data':data},window)


from responsive_screen import screen_size,screen_capacity
PANE_ORDER=[]
VIEWPORT=list(screen_size())
CAPACITY=list(screen_capacity())
def native_visibility(win,visible):
    found=subprocess.run(['xdotool','search','--class','google-chrome'],capture_output=True,text=True,timeout=3)
    best=None;score=float('inf')
    for identity in found.stdout.split():
        state=subprocess.run(['xdotool','getwindowgeometry','--shell',identity],capture_output=True,text=True,timeout=3)
        values=dict(line.split('=',1) for line in state.stdout.splitlines() if '=' in line)
        if int(values.get('WIDTH',0))<200 or int(values.get('HEIGHT',0))<200:continue
        distance=abs(int(values.get('X',0))-win.get('left',0))+abs(int(values.get('Y',0))-win.get('top',0))
        if distance<score:best=identity;score=distance
    if best:subprocess.run(['xdotool','windowmap' if visible else 'windowunmap',best],check=True,timeout=3)

def windows():
    with urllib.request.urlopen('http://127.0.0.1:19283/json/list',timeout=5) as response:pages=json.load(response)
    found={}
    for page in pages:
        if page.get('type')!='page':continue
        info=cdp('Browser.getWindowForTarget',{'targetId':page['id']})
        found[info['windowId']]={'id':info['windowId'],**info['bounds']}
    if not PANE_ORDER:PANE_ORDER.extend(win['id'] for win in sorted(found.values(),key=lambda w:w.get('left',0)))
    for identity in found:
        if identity not in PANE_ORDER:PANE_ORDER.append(identity)
    return sorted(found.values(),key=lambda w:PANE_ORDER.index(w['id']))

class Handler(BaseHTTPRequestHandler):
    def headers_for(self,status,kind,size):
        self.send_response(status)
        self.send_header('Content-Type',kind)
        self.send_header('Content-Length',str(size))
        self.send_header('Cache-Control','no-store')
        if self.headers.get('Origin')==ORIGIN:
            self.send_header('Access-Control-Allow-Origin',ORIGIN)
            self.send_header('Vary','Origin')

    def reply(self,status,value):
        data=json.dumps(value,ensure_ascii=False).encode()
        self.headers_for(status,'application/json; charset=utf-8',len(data))
        self.end_headers(); self.wfile.write(data)

    def do_OPTIONS(self):
        if self.headers.get('Origin')!=ORIGIN:return self.reply(403,{'error':'来源不匹配'})
        self.headers_for(204,'text/plain',0)
        self.send_header('Access-Control-Allow-Methods','GET,POST,OPTIONS')
        self.send_header('Access-Control-Allow-Headers','Content-Type')
        self.end_headers()

    def do_GET(self):
        if self.headers.get('Host')!='127.0.0.1:14793':return self.reply(403,{'error':'主机不匹配'})
        path=urllib.parse.urlsplit(self.path)
        if path.path=='/windows':return self.reply(200,{'windows':windows(),'width':VIEWPORT[0],'height':VIEWPORT[1],'maxWidth':CAPACITY[0],'maxHeight':CAPACITY[1]})
        if path.path=='/health':return self.reply(200,{'ready':True})
        if path.path=='/file-chooser':return self.reply(200,{'task':CHOOSER.get() if CHOOSER else None})
        if path.path=='/clipboard':
            try:return self.reply(200,outgoing_clipboard(urllib.parse.parse_qs(path.query).get('meta')==['1']))
            except Exception:return self.reply(503,{'error':'远程复制内容暂时不可用'})
        if path.path=='/downloads':
            files=[{'name':p.name,'size':p.stat().st_size,'id':file_id(p)} for p in DOWNLOAD.iterdir() if p.is_file() and not p.name.endswith(('.crdownload','.tmp'))]
            return self.reply(200,{'files':files})
        if path.path=='/download':
            identity=urllib.parse.parse_qs(path.query).get('id',[''])[0]
            file=next((p for p in DOWNLOAD.iterdir() if p.is_file() and not p.name.endswith(('.crdownload','.tmp')) and file_id(p)==identity),None)
            if file is None:return self.reply(404,{'error':'文件不存在'})
            name=file.name
            raw=file.read_bytes()
            self.headers_for(200,'application/octet-stream',len(raw))
            self.send_header('Content-Disposition',"attachment; filename=download.txt; filename*=UTF-8''"+urllib.parse.quote(name))
            self.end_headers();self.wfile.write(raw)
            log({'action':'download-to-client','name':name,'bytes':len(raw),'sha256':hashlib.sha256(raw).hexdigest()})
            return
        self.reply(404,{'error':'不存在'})

    def do_POST(self):
        if self.headers.get('Host')!='127.0.0.1:14793' or self.headers.get('Origin')!=ORIGIN:return self.reply(403,{'error':'来源不匹配'})
        try:
            size=int(self.headers.get('Content-Length','-1'))
            if not 0<=size<=64*1024*1024:return self.reply(413,{'error':'文件大小不符合试用限制'})
            raw=self.rfile.read(size)
            if len(raw)!=size:raise ValueError('上传未完成')
            path=urllib.parse.urlsplit(self.path)
            if path.path=='/picker-cancel':
                CHOOSER.cancel(json.loads(raw)['id']);return self.reply(200,{'ok':True})
            if path.path in ('/picker-files','/drop-files'):
                query=urllib.parse.parse_qs(path.query);files=upload_parts(self.headers.get('Content-Type',''),raw)
                if path.path=='/picker-files':CHOOSER.apply(query['id'][0],files)
                else:dispatch_drop(files,float(query['x'][0]),float(query['y'][0]),{'x':query['wx'][0],'y':query['wy'][0]})
                result=[{'name':file.name,'bytes':file.stat().st_size,'sha256':hashlib.sha256(file.read_bytes()).hexdigest()} for file in files]
                log({'action':'picker-files' if path.path=='/picker-files' else 'drop-files','files':result})
                return self.reply(200,{'ok':True,'files':result})
            if path.path=='/key':
                request=json.loads(raw);native_type(None,request.get('window'),request['key'])
                log({'action':'editing-key-commit'})
                return self.reply(200,{'ok':True})
            if path.path=='/pointer':
                request=json.loads(raw);start=request['from'];end=request['to']
                points=[int(round(float(point[key]))) for point in (start,end) for key in ('x','y')]
                if any(point<0 or point>32767 for point in points):raise ValueError('点击位置无效')
                environment={**os.environ,'DISPLAY':':184','XAUTHORITY':'/home/selkies-dual60-check/.Xauthority'}
                with INPUT_LOCK:
                    command=['xdotool','mousemove',str(points[0]),str(points[1]),'mousedown','1','mousemove',str(points[2]),str(points[3]),'mouseup','1']
                    try:subprocess.run(command,env=environment,check=True,timeout=5,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
                    finally:subprocess.run(['xdotool','mouseup','1'],env=environment,timeout=2,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
                return self.reply(200,{'ok':True})
            if path.path=='/type':
                request=json.loads(raw)
                native_type(request['text'],request.get('window'))
                log({'action':'key-text-commit','characters':len(request['text'])})
                return self.reply(200,{'ok':True})
            if path.path=='/text':
                request=json.loads(raw);text=request['text']
                if not isinstance(text,str) or len(text)>100000:raise ValueError('文本大小不符合试用限制')
                native_paste(text.encode('utf-8'),'UTF8_STRING',request.get('window'))
                log({'action':'text-commit','characters':len(text)})
                return self.reply(200,{'ok':True})
            if path.path=='/layout':
                request=json.loads(raw)
                native_width,native_height=screen_size()
                screen_width=max(640,min(CAPACITY[0],int(request.get('width',VIEWPORT[0]))))
                screen_height=max(400,min(CAPACITY[1],int(request.get('height',VIEWPORT[1]))))
                VIEWPORT[:]=[screen_width,screen_height]
                current=windows()
                count=1
                total=min(screen_width-32,2600 if count==2 else 1408)
                width=(total-16*(count-1))//count
                left=(screen_width-(width*count+16*(count-1)))//2
                for i,win in enumerate(current[:2]):
                    if i>=count:native_visibility(win,False);continue
                    native_visibility(win,True)
                    cdp('Browser.setWindowBounds',{'windowId':win['id'],'bounds':{'left':left+i*(width+16),'top':16,'width':width,'height':screen_height-32,'windowState':'normal'}})
                return self.reply(200,{'ready':True,'ok':True,'windows':windows(),'width':screen_width,'height':screen_height})
            if path.path=='/paste-image':
                query=urllib.parse.parse_qs(path.query)
                from PIL import Image
                import io
                image=Image.open(io.BytesIO(raw))
                if image.width*image.height>16000000:raise ValueError('图片尺寸超过试用限制')
                saved=UPLOAD/(uuid.uuid4().hex+'.png');image.save(saved,format='PNG')
                window={'x':query.get('wx',['0'])[0],'y':query.get('wy',['0'])[0]}
                native_paste(saved.read_bytes(),'image/png',window)
                log({'action':'paste-image','bytes':size})
                return self.reply(200,{'ok':True})
            if path.path=='/drop':
                query=urllib.parse.parse_qs(path.query)
                name=query.get('name',['file'])[0]
                safe=pathlib.Path(name.replace('\\','/')).name
                if safe in ('','.','..'):raise ValueError('文件名无效')
                folder=UPLOAD/uuid.uuid4().hex;folder.mkdir(mode=0o700)
                saved=folder/safe
                saved.write_bytes(raw)
                x,y=float(query['x'][0]),float(query['y'][0])
                window={'x':query.get('wx',['0'])[0],'y':query.get('wy',['0'])[0]}
                metrics=cdp('Runtime.evaluate',{'expression':'JSON.stringify({scale:outerWidth/innerWidth,top:outerHeight-innerHeight*(outerWidth/innerWidth),width:innerWidth,height:innerHeight})','returnByValue':True},window)
                metrics=json.loads(metrics['result']['value'])
                x/=metrics['scale'];y=(y-metrics['top'])/metrics['scale']
                if not 0<=x<metrics['width'] or not 0<=y<metrics['height']:raise ValueError('请拖到远程网页内容区域')
                data={'items':[],'files':[str(saved)],'dragOperationsMask':1}
                for kind in ('dragEnter','dragOver','drop'):
                    cdp('Input.dispatchDragEvent',{'type':kind,'x':x,'y':y,'data':data},window)
                result={'ok':True,'name':name,'bytes':size,'sha256':hashlib.sha256(raw).hexdigest()}
                log({'action':'drop-to-remote-page',**result})
                return self.reply(200,result)
            self.reply(404,{'error':'不存在'})
        except Exception as error:
            log({'action':'error','detail':str(error)})
            self.reply(500,{'error':str(error)})

if __name__=='__main__':
    CHOOSER=ChooserWatch(19283)
    subprocess.run(['xdotool','keyup','Control_L','Control_R','Shift_L','Shift_R','Alt_L','Alt_R','Super_L','Super_R'],env={**os.environ,'DISPLAY':':184','XAUTHORITY':'/home/selkies-dual60-check/.Xauthority'},stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=3)
    # Keep the configuring browser connection alive: Chromium resets its download policy on detach.
    with urllib.request.urlopen('http://127.0.0.1:19283/json/version',timeout=5) as response:
        browser_info=json.load(response)
    download_socket=websocket.create_connection(browser_info['webSocketDebuggerUrl'],timeout=10,suppress_origin=True)
    download_socket.send(json.dumps({'id':1,'method':'Browser.setDownloadBehavior','params':{'behavior':'allow','downloadPath':str(DOWNLOAD),'eventsEnabled':True}}))
    while True:
        message=json.loads(download_socket.recv())
        if message.get('id')==1:
            if 'error' in message:raise RuntimeError(str(message['error']))
            break
    def download_events():
        download_socket.settimeout(1)
        while True:
            try:
                event=json.loads(download_socket.recv())
                if event.get('method')=='Browser.downloadProgress' and event.get('params',{}).get('state')=='completed':log({'action':'server-download-completed','bytes':event['params'].get('receivedBytes')})
            except websocket.WebSocketTimeoutException:continue
            except Exception as error:
                log({'action':'download-connection-error','detail':str(error)})
                break
    threading.Thread(target=download_events,daemon=True).start()
    ThreadingHTTPServer(('127.0.0.1',14793),Handler).serve_forever()
