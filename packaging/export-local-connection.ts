import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { encryptTransfer } from '../local-transfer.ts';

const [dataRoot, connectionPath, passwordPath, personalSeedPath] = process.argv.slice(2);
if (!dataRoot || !connectionPath || !passwordPath) throw new Error('需要数据目录、连接文件位置和独立口令文件位置');
const config = JSON.parse(readFileSync(join(dataRoot,'wps-sync.json'),'utf8'));
if (!config.enabled || config.storage !== 'cell') throw new Error('现有单格同步尚未配置');
const reader = Bun.spawn(['pwsh.exe','-NoProfile','-File',join(import.meta.dir,'..','wps-sync-credential.ps1'),'-Action','read','-Path',join(dataRoot,'wps-sync.secret.dpapi')],{stdout:'pipe',stderr:'pipe',windowsHide:true});
const raw = await new Response(reader.stdout).text();
if (await reader.exited !== 0) throw new Error('无法读取本机保护的连接授权');
const secret = JSON.parse(raw);
if(config.transport==='cli' && !secret.cliToken){
  const cliReader=Bun.spawn(['pwsh.exe','-NoProfile','-File',join(import.meta.dir,'..','wps-sync-credential.ps1'),'-Action','read','-Path',join(dataRoot,'wps-cli.secret.dpapi')],{stdout:'pipe',stderr:'pipe',windowsHide:true});
  const [cliToken]=await Promise.all([new Response(cliReader.stdout).text(),new Response(cliReader.stderr).text()]);
  if(await cliReader.exited!==0 || cliToken.length<30)throw new Error('缺少可移植的命令行授权，未生成个人包');
  secret.cliToken=cliToken;
}
const password = randomBytes(24).toString('base64url');
const connection = await encryptTransfer({protocol:'account-browser-wps-connection-v1',endpoint:config.endpoint,profileIds:[],autoDiscover:true,storage:config.storage,token:secret.token,password:secret.password,transport:config.transport,cliTarget:config.cliTarget,cliToken:secret.cliToken},password);
if(connectionPath!=='-')writeFileSync(connectionPath,JSON.stringify(connection),{mode:0o600});
if(passwordPath!=='-')writeFileSync(passwordPath,'第二台电脑首次导入连接文件时使用的保护口令：\r\n\r\n'+password+'\r\n\r\n请单独保管，不要和安装包一起公开分享。此文件不包含在安装包内。\r\n',{mode:0o600});
// This private seed grants access to the owner's cloud. Keep it outside application source.
if(personalSeedPath)writeFileSync(personalSeedPath,JSON.stringify({protocol:'account-browser-personal-seed-v1',key:password,connection}),{mode:0o600});
console.log(JSON.stringify({exported:true,encrypted:true,autoDiscover:true,passwordPrinted:false}));
