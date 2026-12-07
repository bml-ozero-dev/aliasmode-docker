"""Release only this remote worker's idle chooser connections, never browser pages."""
import json,pathlib,time
def keep_attachment(state_file,workspace,now=None):
 try:
  s=json.loads(pathlib.Path(state_file).read_text());now=time.time()*1000 if now is None else now
  if s.get('workspace')!=workspace or not isinstance(s.get('at'),(int,float)) or not 0<=now-s['at']<=45000:return True
  if s.get('visible') is not False or s.get('blocked') is not False:return True
  return False
 except (OSError,ValueError,TypeError):return True
