/** Windows-side relay: reuse the existing tested authentication and SOCKS implementation. */
import {startProxyRelay} from './proxy-relay';
if(import.meta.main){try{
 const proxy=await Bun.stdin.json();
 if(!['http','socks5'].includes(proxy.type))throw Error('unsupported proxy');
 const relay=await startProxyRelay({...proxy,port:Number(proxy.port)},{log:()=>{}});
 console.log(JSON.stringify({port:relay.port}));
 for(const signal of ['SIGTERM','SIGINT'] as const)process.on(signal,()=>{relay.close();process.exit(0)});
}catch{console.log(JSON.stringify({error:'代理转接启动失败，未改成直连'}));process.exitCode=1}}
