// Binary stdio transport to the Windows loopback relay, without exposing a LAN listener.
import net from 'node:net';
const port=Number(process.argv[2]);
if(!Number.isInteger(port)||port<1||port>65535)process.exit(1);
const socket=net.connect({host:'127.0.0.1',port,allowHalfOpen:true});
socket.on('connect',()=>{process.stdin.pipe(socket);socket.pipe(process.stdout)});
socket.on('error',()=>process.exit(1));
socket.on('close',()=>process.exit(0));
