import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { attachmentUrl } from './wps-attachment-sync.ts';
import { MAX_RECORD_PACKED, type CloudProfileSummary } from './wps-cell-sync.ts';
import type { RemoteRecord } from './wps-session-sync.ts';

type Target = {fileId:string;sheetId:number};
type Invoke = (command:string[],args:any)=>Promise<any>;
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const validId=(value:unknown)=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(value);

// Authorization stays in the CLI's OS credential store. No secrets or payloads
// are placed in command arguments, trace files, or diagnostic messages.
export async function invokeWpsCli(command:string[],args:any,token?:string):Promise<any> {
  const localBin = join(import.meta.dir,'runtime','kdocs-cli',process.platform==='win32'?'kdocs-cli.exe':'kdocs-cli');
  const bin = existsSync(localBin) ? localBin : (process.platform==='win32' ? localBin : 'kdocs-cli');
  const child=Bun.spawn([bin,...command,'--compact','--timeout','15000'],
    {stdin:'pipe',stdout:'pipe',stderr:'pipe',windowsHide:true,env:token?{...process.env,KINGSOFT_DOCS_TOKEN:token}:process.env});
  let timedOut=false;
  const timer=setTimeout(()=>{timedOut=true;child.kill();},20000);
  try {
    child.stdin.write(JSON.stringify(args));child.stdin.end();
    const [out,,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
    if(timedOut)throw new Error('命令行同步超时，本机数据已保留；请核对云端状态后再重试');
    let result:any;try{result=JSON.parse(out);}catch{throw new Error('命令行同步未返回有效结果，请检查本机授权');}
    if(code!==0||result.code!==0||result.data?.code && result.data.code!==0)
      throw new Error('金山命令行请求失败，请检查授权和表格权限；本机数据已保留');
    return result.data?.detail ?? result.data?.data ?? result.data;
  } finally {clearTimeout(timer);}
}

export class WpsCliClient {
  readonly storage='cell';
  constructor(private target:Target,private invoke:Invoke=invokeWpsCli,private fetcher:typeof fetch=fetch){
    if(!target||typeof target.fileId!=='string'||!target.fileId||!Number.isSafeInteger(target.sheetId))throw new Error('命令行同步目标未配置');
  }
  private async rows(){
    const records:any[]=[],seen=new Set<string>();let offset='';
    do {
      const page=await this.invoke(['dbsheet','list-records'],{file_id:this.target.fileId,sheet_id:this.target.sheetId,page_size:100,offset,prefer_id:false,text_value:'original'});
      if(!Array.isArray(page?.records))throw new Error('云端环境名单不完整');
      records.push(...page.records);
      const next=page.offset||'';
      if(typeof next!=='string'||next&&seen.has(next))throw new Error('云端分页异常');
      if(next)seen.add(next);offset=next;
    }while(offset);
    return records;
  }
  private find(rows:any[],id:string){
    const matches=rows.filter(r=>r.fields?.['环境编号']===id);
    if(matches.length>1)throw new Error('云端同编号环境不唯一，已阻止覆盖');
    return matches[0];
  }
  private published(row:any,id:string){
    if(!row?.fields?.['版本'])return null;
    for(const bank of ['压缩数据','上一版本']){
      let value:any;try{value=JSON.parse(row.fields[bank]);}catch{continue;}
      if(value?.profileId===id&&value.version===row.fields['版本'])return {bank,value};
    }
    throw new Error('云端已发布版本信息不完整，原数据已保留');
  }
  async list():Promise<CloudProfileSummary[]> {
    const out:CloudProfileSummary[]=[],seen=new Set<string>();
    for(const row of await this.rows()){
      const f=row.fields;if(!f?.['版本'])continue;
      const id=f['环境编号'];
      if(!validId(id)||seen.has(id))throw new Error('云端环境名单重复或格式错误');
      seen.add(id);out.push({profileId:id,name:String(f['环境名称']||id),version:String(f['版本']),device:String(f['来源设备']||''),savedAt:String(f['保存时间']||'')});
    }
    return out;
  }
  private async download(id:string,m:any,attachmentId:string){
    if(!Number.isSafeInteger(m.length)||m.length<1||m.length>MAX_RECORD_PACKED||!/^[a-f0-9]{64}$/.test(m.sha256||''))throw new Error('文本附件校验信息不完整');
    const info=await this.invoke(['call','download_attachment'],{file_id:this.target.fileId,attachment_id:attachmentId});
    if(info?.name!==`${id}-${m.version}.txt`||Number(info.size)!==m.length)throw new Error('文本附件与环境版本不匹配');
    let url=attachmentUrl(info.download_url),response:Response|undefined;
    const signal=AbortSignal.timeout(20000);
    for(let i=0;i<4;i++){
      response=await this.fetcher(url,{redirect:'manual',signal});
      if(response.status>=300&&response.status<400){const next=response.headers.get('location');if(!next)throw new Error('附件下载跳转不完整');url=attachmentUrl(new URL(next,url).href);continue;}break;
    }
    if(!response?.ok||!response.body)throw new Error('附件下载失败，原云端版本已保留');
    const reader=response.body.getReader(),parts:Uint8Array[]=[];let bytes=0;
    for(;;){const item=await reader.read();if(item.done)break;bytes+=item.value.length;if(bytes>m.length){await reader.cancel();throw new Error('附件数据校验失败');}parts.push(item.value);}
    const packed=Buffer.concat(parts).toString('utf8');
    if(bytes!==m.length||hash(packed)!==m.sha256)throw new Error('附件数据校验失败，原云端版本已保留');
    return packed;
  }
  private async read(row:any,id:string):Promise<RemoteRecord>{
    const published=this.published(row,id);
    if(!published)return {profileId:id,version:'0',device:'',savedAt:'',chunks:[],locked:false,lockSupported:true};
    const {bank,value:m}=published;let packed=m.packed;
    if(m.format==='txt-v1'){
      const attachments=[...(row.fields[bank+'文本附件']||[]),...(row.fields['压缩数据文本附件']||[])];
      const file=attachments.find((a:any)=>a.fileName===`${id}-${m.version}.txt`);
      const attachmentId=m.attachmentId||file?.uploadId;
      if(typeof attachmentId!=='string'||!attachmentId)throw new Error('云端附件编号缺失');
      packed=await this.download(id,m,attachmentId);
    }else if(typeof packed!=='string'){
      if(!Number.isSafeInteger(m.parts)||m.parts<1||m.parts>8)throw new Error('旧版云端分段信息不完整');
      packed='';
      for(let i=1;i<=m.parts;i++){
        let part:any;try{part=JSON.parse(row.fields[`${bank}_${i}`]);}catch{throw new Error('旧版云端分段数据不完整');}
        if(part.profileId!==id||part.version!==m.version||part.index!==i||part.total!==m.parts||typeof part.data!=='string')throw new Error('旧版云端分段版本不一致');
        packed+=part.data;
      }
      if(packed.length!==m.length)throw new Error('旧版云端分段长度不完整');
    }
    if(typeof packed!=='string'||!packed.length||packed.length>MAX_RECORD_PACKED||packed.length%4||!/^[A-Za-z0-9+/]*={0,2}$/.test(packed)||m.sha256&&hash(packed)!==m.sha256)throw new Error('云端数据校验失败');
    return {profileId:id,version:m.version,device:String(row.fields['来源设备']||''),savedAt:String(row.fields['保存时间']||''),chunks:packed.match(/.{1,1800}/g)!,locked:m.locked===true,lockSupported:true};
  }
  async call(action:'read'|'save',id:string,extra:any={}):Promise<RemoteRecord>{
    if(!validId(id))throw new Error('环境编号格式错误');
    const row=this.find(await this.rows(),id);
    if(action==='read'){
      const current=this.published(row,id);
      // Only pull supplies a known version after verifying that local data exists.
      // Publication verification and explicit receive always read the full file.
      if(current && validId(extra.knownVersion) && extra.knownVersion!=='0' && current.value.version===extra.knownVersion)
        return {profileId:id,version:current.value.version,device:String(row.fields['来源设备']||''),savedAt:String(row.fields['保存时间']||''),chunks:[],locked:current.value.locked===true,lockSupported:true,unchanged:true};
      return this.read(row,id);
    }
    const previous=this.published(row,id),base=row?.fields?.['版本']||'0';
    if(extra.baseVersion!==base)throw new Error('云端版本已变化，已阻止覆盖');
    if(previous?.value.locked&&extra.lock!==true)throw new Error('云端版本已锁定，需要主动保存更新');
    const packed=extra.chunks?.join('');
    if(!validId(extra.version)||extra.version===base||typeof packed!=='string'||!packed.length||packed.length%4||!/^[A-Za-z0-9+/]*={0,2}$/.test(packed)||packed.length>MAX_RECORD_PACKED)throw new Error('文本附件格式或大小不符合要求');
    const filename=`${id}-${extra.version}.txt`;
    const upload=await this.invoke(['call','upload_attachment'],{file_id:this.target.fileId,filename,content_type:'text/plain',content_base64:Buffer.from(packed).toString('base64')});
    if(typeof upload?.object_id!=='string'||!upload.object_id)throw new Error('金山未返回附件编号，未发布新版本');
    const manifest={profileId:id,version:extra.version,baseVersion:base,name:extra.name||id,device:extra.device,savedAt:new Date().toISOString(),locked:extra.lock===true,format:'txt-v1',length:packed.length,sha256:hash(packed),attachmentId:upload.object_id};
    await this.download(id,manifest,upload.object_id);
    // Recheck after the slow upload. As with the old script, this is optimistic
    // conflict detection, not a distributed lock; account handoffs stay sequential.
    const latest=this.find(await this.rows(),id);
    if((latest?.fields?.['版本']||'0')!==base||latest?.id!==row?.id)throw new Error('云端版本已变化，已阻止覆盖');
    const bank=previous?.bank==='压缩数据'?'上一版本':'压缩数据';
    const attachment={fileName:filename,size:packed.length,source:'upload_ks3',type:'txt',uploadId:upload.object_id};
    // Retain existing attachment links. Cleanup is deliberately outside this change.
    const attachments=[...(latest?.fields?.['压缩数据文本附件']||[]),attachment];
    const fields={'环境编号':id,'环境名称':manifest.name,'版本':manifest.version,'来源设备':manifest.device,'保存时间':manifest.savedAt,[bank]:JSON.stringify(manifest),'压缩数据文本附件':attachments};
    await this.invoke(['dbsheet',latest?'update-records':'create-records'],{file_id:this.target.fileId,sheet_id:this.target.sheetId,prefer_id:false,records:[latest?{id:latest.id,fields}:{fields}]});
    const committed=this.find(await this.rows(),id);
    if(committed?.fields?.['版本']!==manifest.version||committed.fields[bank]!==JSON.stringify(manifest))throw new Error('云端发布结果未确认，请核对后再重试');
    return {profileId:id,version:manifest.version,device:manifest.device,savedAt:manifest.savedAt,chunks:extra.chunks,locked:manifest.locked,lockSupported:true};
  }
}
