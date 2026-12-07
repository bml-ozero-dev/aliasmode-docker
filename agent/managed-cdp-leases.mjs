// Per-account leases: a completed read releases its lease, not the connection.
export class ManagedCdpLeases{
 constructor({idleMs=600000}={}){this.idleMs=idleMs;this.entries=new Map();this.pending=new Map();this.closing=false;this.opened=0;}
 async acquire(profileId,endpoint,connect){
  if(this.closing)throw Error('网页连接正在释放');
  const next=(this.pending.get(profileId)??Promise.resolve()).catch(()=>{}).then(async()=>{
   if(this.closing)throw Error('网页连接正在释放');
   let entry=this.entries.get(profileId);
   if(!entry||entry.endpoint!==endpoint||entry.browser.isConnected?.()!==true){
    if(entry){entry.retired=true;clearTimeout(entry.timer);if(!entry.active)await this.dispose(entry);}
    const browser=await connect(endpoint,{timeout:10000});this.opened++;
    entry={profileId,endpoint,browser,active:0,retired:this.closing||typeof browser.isConnected!=='function'};
    if(this.closing){await this.dispose(entry);throw Error('网页连接正在释放');}
    this.entries.set(profileId,entry);
   }
   clearTimeout(entry.timer);entry.active++;
   const held=entry;let released=false;
   return {browser:held.browser,release:async()=>{
    if(released)return;released=true;held.active--;
    if(held.active)return;
    if(held.retired||this.closing){await this.dispose(held);return;}
    held.timer=setTimeout(()=>{if(!held.active)void this.dispose(held);},this.idleMs);held.timer.unref?.();
   },invalidate:()=>{held.retired=true;}};
  });
  this.pending.set(profileId,next);
  try{return await next;}finally{if(this.pending.get(profileId)===next)this.pending.delete(profileId);}
 }
 async dispose(entry){
  if(entry.disposing)return entry.disposing;
  clearTimeout(entry.timer);entry.retired=true;
  if(this.entries.get(entry.profileId)===entry)this.entries.delete(entry.profileId);
  entry.disposing=entry.browser.close().catch(()=>{});return entry.disposing;
 }
 async close(){
  this.closing=true;
  const idle=[];for(const entry of this.entries.values()){entry.retired=true;clearTimeout(entry.timer);if(!entry.active)idle.push(this.dispose(entry));}
  await Promise.allSettled(idle);
 }
}
