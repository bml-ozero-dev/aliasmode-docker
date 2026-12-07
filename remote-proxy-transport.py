"""A private Linux loopback endpoint; every byte goes through the configured Windows relay."""
import asyncio,sys,json,os
from pathlib import Path

async def serve(port):
 script=Path(__file__).resolve().with_name('remote-proxy-pipe.mjs')
 windows_script=(await asyncio.create_subprocess_exec('wslpath','-w',str(script),stdout=asyncio.subprocess.PIPE))
 stdout,_=await windows_script.communicate()
 if windows_script.returncode:raise RuntimeError('Could not resolve the Windows relay script path')
 windows_script=stdout.decode().strip()
 async def handle(reader,writer):
  child=None
  try:
   child=await asyncio.create_subprocess_exec(os.environ.get('WINDOWS_NODE_BIN', 'node.exe'),windows_script,str(port),stdin=asyncio.subprocess.PIPE,stdout=asyncio.subprocess.PIPE,stderr=asyncio.subprocess.DEVNULL)
   async def pump(source,target):
    try:
     while True:
      chunk=await source.read(65536)
      if not chunk:break
      target.write(chunk);await target.drain()
    finally:
     try:target.write_eof()
     except (OSError,AttributeError,RuntimeError):pass
   await asyncio.wait_for(asyncio.gather(pump(reader,child.stdin),pump(child.stdout,writer)),timeout=600)
  except (OSError,asyncio.TimeoutError,ConnectionError):pass
  finally:
   writer.close()
   if child and child.returncode is None:child.terminate()
 server=await asyncio.start_server(handle,'127.0.0.1',0)
 print(json.dumps({'port':server.sockets[0].getsockname()[1]}),flush=True)
 async with server:await server.serve_forever()
if __name__=='__main__':asyncio.run(serve(int(sys.argv[1])))
