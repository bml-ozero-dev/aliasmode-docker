"""Local file chooser handoff, scoped to one dedicated browser debugging port."""
import json,threading,time,uuid,urllib.request
import websocket

class PageSession:
    def __init__(self,page,owner):
        self.page=page;self.owner=owner;self.alive=True;self.sequence=0;self.pending={};self.lock=threading.Lock()
        self.socket=websocket.create_connection(page['webSocketDebuggerUrl'],timeout=1,suppress_origin=True)
        threading.Thread(target=self.receive,daemon=True).start()
        try:self.call('Page.enable');self.call('Page.setInterceptFileChooserDialog',{'enabled':True})
        except Exception:self.close();raise
    def call(self,method,params=None):
        with self.lock:
            self.sequence+=1;identity=self.sequence;entry={'event':threading.Event()};self.pending[identity]=entry
            self.socket.send(json.dumps({'id':identity,'method':method,'params':params or {}}))
        if not entry['event'].wait(7):
            with self.lock:self.pending.pop(identity,None)
            raise RuntimeError('文件选择器响应超时')
        result=entry.get('result',{})
        if 'error' in result:raise RuntimeError(str(result['error']))
        return result.get('result',{})
    def receive(self):
        try:
            while self.alive:
                try:message=json.loads(self.socket.recv())
                except websocket.WebSocketTimeoutException:continue
                if 'id' in message:
                    with self.lock:entry=self.pending.pop(message['id'],None)
                    if entry:entry['result']=message;entry['event'].set()
                elif message.get('method')=='Page.fileChooserOpened':threading.Thread(target=self.owner.opened,args=(self,message['params']),daemon=True).start()
        except Exception:pass
        finally:
            self.alive=False
            with self.lock:
                for entry in self.pending.values():entry['result']={'error':'页面连接已关闭'};entry['event'].set()
                self.pending.clear()
    def close(self):self.alive=False;self.socket.close()

class ChooserWatch:
    def __init__(self,port):
        self.port=port;self.sessions={};self.lock=threading.Lock();self.task=None
        threading.Thread(target=self.watch,daemon=True).start()
    def watch(self):
        while True:
            try:
                with urllib.request.urlopen(f'http://127.0.0.1:{self.port}/json/list',timeout=3) as response:pages=json.load(response)
                current={page['id']:page for page in pages if page.get('type')=='page'}
                for identity,session in list(self.sessions.items()):
                    if identity not in current or not session.alive:session.close();self.sessions.pop(identity,None)
                for identity,page in current.items():
                    if identity not in self.sessions:
                        try:self.sessions[identity]=PageSession(page,self)
                        except Exception:pass
            except Exception:pass
            time.sleep(.35)
    def opened(self,session,event):
        attributes={}
        try:
            node=session.call('DOM.describeNode',{'backendNodeId':event['backendNodeId']})['node'];raw=node.get('attributes',[]);attributes=dict(zip(raw[::2],raw[1::2]))
        except Exception:pass
        with self.lock:self.task={'id':uuid.uuid4().hex,'session':session,'node':event['backendNodeId'],'multiple':event.get('mode')=='selectMultiple','accept':attributes.get('accept',''),'directory':'webkitdirectory' in attributes,'created':time.time()}
    def get(self):
        with self.lock:
            task=self.task
            if not task or not task['session'].alive or time.time()-task['created']>600:return None
            return {key:task[key] for key in ('id','multiple','accept','directory')}
    def cancel(self,identity):
        with self.lock:
            if self.task and self.task['id']==identity:self.task=None
    def apply(self,identity,files):
        with self.lock:
            task=self.task
            if not task or task['id']!=identity:raise ValueError('文件选择已结束，请重新选择')
            if task['directory']:raise ValueError('试用暂不支持整个文件夹，请选择文件')
            if not task['multiple'] and len(files)>1:raise ValueError('此处仅允许选择一个文件')
        task['session'].call('DOM.setFileInputFiles',{'files':[str(file) for file in files],'backendNodeId':task['node']})
        self.cancel(identity)
