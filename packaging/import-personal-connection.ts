import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hostname } from 'node:os';
import { decryptTransfer } from '../local-transfer.ts';
import { validateWpsEndpoint } from '../wps-session-sync.ts';
import { storeCredential } from '../wps-credential.ts';

export async function importPersonalConnection(dataRoot: string, seedPath: string) {
  const configPath=join(dataRoot,'wps-sync.json'), secretPath=join(dataRoot,'wps-sync.secret.dpapi');
  // Updating an installation never changes its selected environments or authorization.
  if(existsSync(configPath) && existsSync(secretPath)) return { configured:true, preserved:true };
  if(existsSync(configPath) || existsSync(secretPath)) throw Error('现有连接资料不完整，已保留原资料，请先修复连接');
  if(!existsSync(seedPath)) throw Error('个人安装包缺少连接资料');
  const seed=JSON.parse(readFileSync(seedPath,'utf8').replace(/^\uFEFF/,''));
  let connection=seed;
  if(seed?.protocol==='account-browser-personal-seed-v1'){
    if(typeof seed.key!=='string')throw Error('个人连接资料格式不正确');
    connection=await decryptTransfer(seed.connection,seed.key);
  }
  if(connection?.protocol!=='account-browser-wps-connection-v1'||connection.storage!=='cell'||!Array.isArray(connection.profileIds)||(!connection.profileIds.length&&connection.autoDiscover!==true)||connection.profileIds.some((id:any)=>typeof id!=='string'||!/^[A-Za-z0-9_-]{1,80}$/.test(id))||typeof connection.token!=='string'||!connection.token.trim()||typeof connection.password!=='string'||connection.password.length<12)throw Error('个人连接资料不完整');
  const endpoint=validateWpsEndpoint(connection.endpoint);
  if(connection.transport==='cli' && (typeof connection.cliToken!=='string'||connection.cliToken.length<30||connection.cliToken.length>8192||/[\r\n]/.test(connection.cliToken)||typeof connection.cliTarget?.fileId!=='string'||!connection.cliTarget.fileId||!Number.isSafeInteger(connection.cliTarget.sheetId)))throw Error('命令行同步连接资料不完整');
  mkdirSync(dataRoot,{recursive:true});
  const temporary=secretPath+'.new';
  await storeCredential(temporary,JSON.stringify({token:connection.token,password:connection.password,...(connection.transport==='cli'?{cliToken:connection.cliToken}:{})}));
  try {
    writeFileSync(configPath+'.new',JSON.stringify({enabled:true,endpoint,storage:'cell',device:hostname(),profileIds:[...new Set(connection.profileIds)],autoDiscover:connection.autoDiscover!==false,...(connection.transport==='cli'?{transport:'cli',cliTarget:connection.cliTarget}:{})},null,2));
    renameSync(temporary,secretPath); renameSync(configPath+'.new',configPath);
  } catch { rmSync(configPath+'.new',{force:true});rmSync(temporary,{force:true});throw Error('保存个人连接失败，未启动同步'); }
  return {configured:true,preserved:false};
}
if(import.meta.main){
  const [dataRoot,seedPath]=process.argv.slice(2);
  try { if(!dataRoot||!seedPath)throw Error('缺少安装位置'); console.log(JSON.stringify(await importPersonalConnection(resolve(dataRoot),resolve(seedPath)))); }
  catch { console.error('个人连接接入未完成，原有账号数据未改动');process.exitCode=1; }
}
