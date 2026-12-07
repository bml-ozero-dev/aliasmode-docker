import { createHash } from 'node:crypto';
import { validateWpsEndpoint, type RemoteRecord } from './wps-session-sync.ts';
import { attachmentUrl } from './wps-attachment-sync.ts';

export const WPS_CELL_PROTOCOL = 'account-browser-wps-cell-v1';
export const MAX_CELL_PACKED = 27000;
export const MAX_RECORD_PACKED = 2 * 1024 * 1024;
export type CloudProfileSummary = {profileId:string;name:string;version:string;device:string;savedAt:string};
export class WpsCellClient {
  readonly storage = 'cell';
  private endpoint: string;
  private tasks = new Map<string,string>();
  constructor(endpoint: string, private token: string, private fetcher: typeof fetch = fetch) {
    this.endpoint = validateWpsEndpoint(endpoint);
  }
  private async awaitTask(profileId:string,signal:AbortSignal):Promise<any> {
    const taskId=this.tasks.get(profileId)!;
    const url=new URL('/api/v3/script/task',this.endpoint);url.searchParams.set('task_id',taskId);
    for (;;) {
      const response=await this.fetcher(url.href,{redirect:'error',signal,headers:{'AirScript-Token':this.token}});
      if(!response.ok)throw new Error(`云端任务查询失败（${response.status}），结果未确认；已暂停自动重试`);
      const result:any=await response.json();
      if(result.status==='finished'||result.error){this.tasks.delete(profileId);return result;}
      await new Promise<void>((resolve,reject)=>{
        if(signal.aborted){reject(signal.reason);return;}
        const abort=()=>{clearTimeout(timer);reject(signal.reason)};
        const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve()},1500);
        signal.addEventListener('abort',abort,{once:true});
      });
    }
  }
  private async cloudCall(args:any):Promise<any> {
    const signal=AbortSignal.timeout(45000);
    if(this.tasks.has(args.profileId)) {
      const previous=await this.awaitTask(args.profileId,signal);
      if(previous.error)throw new Error('上次云端附件任务失败，本机数据已保留');
      // A read after an ambiguous save must observe that task before another write.
      if(args.action!=='read')throw new Error('上次任务已结束，请先核对云端版本再保存');
    }
    const response=await this.fetcher(this.endpoint.replace(/sync_task$/,'task'),
      {method:'POST',redirect:'error',signal,headers:{'Content-Type':'application/json','AirScript-Token':this.token},body:JSON.stringify({Context:{argv:args,sheet_name:'账号单格同步'}})});
    if(!response.ok)throw new Error(`云端附件请求失败，状态码 ${response.status}`);
    const envelope:any=await response.json();
    const taskId=envelope.task_id||envelope.data?.task_id;
    if(typeof taskId!=='string'||!taskId||taskId.length>4096)throw new Error('云端未返回有效任务编号，保存结果尚未确认');
    this.tasks.set(args.profileId,taskId);
    return this.awaitTask(args.profileId,signal);
  }
  async list(): Promise<CloudProfileSummary[]> {
    const profiles:CloudProfileSummary[]=[],seen=new Set<string>();
    let offset=0;
    while(true){
      let response:Response;
      try {
        response=await this.fetcher(this.endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),
          headers:{'Content-Type':'application/json','AirScript-Token':this.token},
          body:JSON.stringify({Context:{argv:{protocol:WPS_CELL_PROTOCOL,action:'list',offset}}})});
      } catch {throw new Error('获取云端环境名单失败，本机数据已保留');}
      if(!response.ok)throw new Error('获取云端环境名单失败，本机数据已保留');
      const envelope:any=await response.json();let result=envelope.data?.result;
      if(typeof result==='string'){try{result=JSON.parse(result);}catch{result=null;}}
      if(envelope.error||envelope.status!=='finished'||result?.protocol!==WPS_CELL_PROTOCOL||!result.catalogSupported)
        throw new Error('云端脚本尚未支持环境名单，请更新云端脚本');
      if(!result.ok||!Array.isArray(result.profiles)||result.profiles.length>100)throw new Error('云端环境名单不完整，未导入');
      for(const p of result.profiles){
        if(!p||typeof p.profileId!=='string'||!/^[A-Za-z0-9_-]{1,80}$/.test(p.profileId)||seen.has(p.profileId)||
          typeof p.name!=='string'||p.name.length>200||typeof p.version!=='string'||!p.version||p.version==='0'||
          typeof p.device!=='string'||typeof p.savedAt!=='string')throw new Error('云端环境名单重复或格式错误，未导入');
        seen.add(p.profileId);profiles.push(p);
      }
      if(result.nextOffset===null)return profiles;
      if(!Number.isSafeInteger(result.nextOffset)||result.nextOffset<=offset||result.nextOffset>offset+100)
        throw new Error('云端环境名单分页异常，未导入');
      offset=result.nextOffset;
    }
  }
  async call(action: 'read' | 'save', profileId: string, extra: any = {}): Promise<RemoteRecord> {
    const args: any = {protocol: WPS_CELL_PROTOCOL, action, profileId,clientVerify:true};
    if (action === 'save') {
      const packed = extra.chunks.join('');
      if (packed.length > MAX_RECORD_PACKED) throw new Error('文本附件超过两兆字节，本机数据已保留');
      Object.assign(args,{packed,sha256:createHash('sha256').update(packed).digest('hex'),version:extra.version,baseVersion:extra.baseVersion,device:extra.device,name:extra.name || profileId,lock:extra.lock===true});
    }
    let envelope: any;
    try {
      envelope=await this.cloudCall(args);
    } catch(error) {
      if(error instanceof Error && /^(云端|上次)/.test(error.message))throw error;
      throw new Error('云端附件等待超时，保存结果尚未确认；已暂停自动重试，本机数据已保留');
    }
    const unpack=(envelope:any)=>{
    if (envelope.error) throw new Error('云端附件脚本执行失败，本机数据已保留');
    let result = envelope.data?.result;
    if (typeof result === 'string') { try { result = JSON.parse(result); } catch { result = null; } }
    if (envelope.status !== 'finished' || result?.protocol !== WPS_CELL_PROTOCOL) throw new Error('云端尚未安装单格同步脚本');
    if (!result.ok) {
      if(result.code==='size'&&args.packed?.length>MAX_CELL_PACKED&&!result.segmentedSupported)throw new Error('云端脚本仍是单格版本，请更新云端脚本后重试；本机数据已保留');
      if(result.code==='locked')throw new Error('云端版本已锁定，自动上传被阻止；需要主动更新锁定版本');
      const errors: Record<string,string> = {upgrade:'请更新软件后再保存文本附件',conflict:'云端版本已变化，已阻止覆盖',size:'文本附件超过接收容量，本机数据已保留',read:'云端附件信息不完整',write:'云端附件写入失败',schema:'云端无法创建附件列，请检查表格编辑权限',format:'同步请求格式不正确',isolation:'云端环境记录不唯一'};
      throw new Error(errors[result.code] || '金山单格脚本执行失败');
    }
    return result;
    };
    let result=unpack(envelope);
    const download=async(r:any)=>{
      if(r.attachment){
        if(r.attachment.name!==`${profileId}-${r.version}.txt`||!Number.isSafeInteger(r.length)||r.length<1||r.length>MAX_RECORD_PACKED)throw new Error('文本附件与环境版本不匹配');
        let url=attachmentUrl(r.attachment.url),response:Response|undefined;
        const signal=AbortSignal.timeout(30000);
        for(let i=0;i<4;i++){
          response=await this.fetcher(url,{redirect:'manual',signal});
          if(response.status>=300&&response.status<400){const next=response.headers.get('location');if(!next)throw new Error('附件下载跳转不完整');url=attachmentUrl(new URL(next,url).href);continue;}break;
        }
        if(!response?.ok||!response.body)throw new Error('附件下载失败，原云端版本已保留');
        const reader=response.body.getReader(),parts:Uint8Array[]=[];let bytes=0;
        for(;;){const item=await reader.read();if(item.done)break;bytes+=item.value.length;if(bytes>r.length){await reader.cancel();throw new Error('附件数据校验失败');}parts.push(item.value);}
        if(bytes!==r.length)throw new Error('附件数据校验失败：长度不完整');
        r.packed=Buffer.concat(parts).toString('utf8');
      }
      if(typeof r.packed!=='string'||!r.packed.length||r.packed.length>MAX_RECORD_PACKED||r.packed.length%4||!/^[A-Za-z0-9+/]*={0,2}$/.test(r.packed))throw new Error('云端数据不完整');
      if((r.attachment||r.packed.length>MAX_CELL_PACKED||r.sha256!==undefined)&&(typeof r.sha256!=='string'||createHash('sha256').update(r.packed).digest('hex')!==r.sha256))throw new Error('云端数据校验失败，未恢复或覆盖本机数据');
    };
    if(action==='save'){
      if(!result.clientVerifySupported||!result.prepared||!result.record?.attachment)throw new Error('云端尚未支持附件核对后发布，请更新云端脚本');
      if(result.record.profileId!==profileId||result.record.version!==args.version||result.record.sha256!==args.sha256)throw new Error('云端待发布版本不匹配');
      await download(result.record);
      if(result.record.packed!==args.packed)throw new Error('云端数据校验失败，原版本已保留');
      const verifiedPacked=result.record.packed;
      result=unpack(await this.cloudCall({protocol:WPS_CELL_PROTOCOL,action:'commit',clientVerify:true,profileId,version:args.version,baseVersion:args.baseVersion,bank:result.bank,sha256:args.sha256,lock:args.lock}));
      if(result.record?.version!==args.version||result.record?.sha256!==args.sha256)throw new Error('云端发布结果不一致');
      result.record.packed=verifiedPacked;
    }
    const r = result.record;
    if (!r || r.profileId !== profileId || typeof r.version !== 'string' || !r.version || typeof r.device !== 'string' || typeof r.savedAt !== 'string') throw new Error('云端环境信息不完整');
    if (r.version === '0') return {...r,chunks:[],locked:false,lockSupported:result.lockSupported===true};
    if(action==='read')await download(r);
    return {profileId:r.profileId,version:r.version,device:r.device,savedAt:r.savedAt,chunks:r.packed.match(/.{1,1800}/g)!,locked:r.locked===true,lockSupported:result.lockSupported===true};
  }
}
