"""Store session cookies only inside the validated account's private Linux profile."""
import sys,json,pathlib,os,pwd,time,shutil
from remote_maintenance_lease import blocks_save
request=json.load(sys.stdin);registry=json.loads(pathlib.Path('/var/lib/account-browser-remote/registry.json').read_text());info=registry[request['accountId']]
home=pathlib.Path('/home')/info['user'];target=home/'browser-profile'/'.remote-session-cookies.json'
def process_identity(pid):
 try:
  fields=pathlib.Path('/proc',str(pid),'stat').read_text().rsplit(')',1)[1].split()
  return None if fields[0]=='Z' else fields[19]
 except (OSError,IndexError):return None
DEFAULT_DATA=pathlib.Path(__file__).resolve().parent.parent.parent/'data'/'account-browser'
LEASE_PATH=pathlib.Path(os.environ.get('ACCOUNT_BROWSER_DATA') or DEFAULT_DATA)/'remote-original-login'/'14800-restart-lease.json'
if sys.argv[1]=='save':
 try:lease=json.loads(LEASE_PATH.read_text())
 except (OSError,ValueError):lease={}
 if blocks_save(request['accountId'],lease,time.time()*1000,os.environ.get('ACCOUNT_REMOTE_MAINTENANCE_KEY')):raise RuntimeError('原环境正在保存和重连，保留当前会话，未执行延迟关闭')
 cookies=request['cookies'];assert isinstance(cookies,list) and len(cookies)<=100000
 temp=target.with_suffix('.tmp');descriptor=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
 with os.fdopen(descriptor,'w') as stream:json.dump(cookies,stream)
 user=pwd.getpwnam(info['user']);os.chmod(temp,0o600);os.chown(temp,user.pw_uid,user.pw_gid);temp.replace(target)
 processes=[]
 for proc in pathlib.Path('/proc').iterdir():
  if not proc.name.isdigit():continue
  try:
   if proc.stat().st_uid!=user.pw_uid:continue
   args=(proc/'cmdline').read_bytes().split(b'\0');command=b' '.join(args)
   if ('--user-data-dir='+str(home/'browser-profile')).encode() in args:
    start=process_identity(int(proc.name))
    if start:processes.append({'pid':int(proc.name),'start':start})
  except (OSError,IndexError):pass
 print(json.dumps({'ok':True,'processes':processes}))
elif sys.argv[1]=='load':print(json.dumps({'cookies':json.loads(target.read_text()) if target.exists() else [],'endpoint':'http://127.0.0.1:'+str(info['cdpPort'])}))
elif sys.argv[1]=='backup':
 if target.exists():
  backup=target.with_name('.remote-session-cookies.before-repair-'+str(time.time_ns())+'.json');shutil.copy2(target,backup);os.chmod(backup,0o600)
 print(json.dumps({'ok':True}))
elif sys.argv[1]=='backup-profile':
 source=home/'browser-profile'
 if source.exists():
  assert source.resolve().parent==home.resolve()
  backup=home/('browser-profile.before-original-login-'+str(time.time_ns()))
  shutil.copytree(source,backup,symlinks=True);os.chmod(backup,0o700)
 print(json.dumps({'ok':True}))
elif sys.argv[1]=='wait':
 tracked=request.get('cookies',[])
 for _ in range(80):
  if not any(process_identity(p['pid'])==p['start'] for p in tracked):print(json.dumps({'ok':True}));break
  time.sleep(.1)
 else:raise RuntimeError('原远程进程尚未全部退出')
elif sys.argv[1]=='mark-revision':
 import fcntl,re
 lease=json.loads(LEASE_PATH.read_text())
 assert request['accountId']=='d6upjbtu' and lease['expires']>time.time()*1000 and lease['key']==os.environ.get('ACCOUNT_REMOTE_MAINTENANCE_KEY')
 revision=request['cookies']['revision'];assert isinstance(revision,str) and re.fullmatch('[a-f0-9]{64}',revision)
 base=pathlib.Path('/var/lib/account-browser-remote')
 with (base/'registry.lock').open('a') as lock:
  fcntl.flock(lock,fcntl.LOCK_EX);file=base/'registry.json';data=json.loads(file.read_text());data[request['accountId']]['originalLoginRevision']=revision
  temp=base/'registry.maintenance.tmp';temp.write_text(json.dumps(data));os.chmod(temp,0o600);temp.replace(file)
 print(json.dumps({'ok':True}))
else:raise ValueError('unsupported action')
