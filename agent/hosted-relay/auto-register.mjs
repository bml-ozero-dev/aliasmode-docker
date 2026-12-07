import {mkdir,readFile,readdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {Relay} from './relay.mjs';
import {atomicJson} from './listener-core.mjs';
export function executionChat(value){if(typeof value!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value))throw Error('缺少有效的当前执行聊天编号，未发送');return value;}
export function relayInstructions(ownerChat){
 executionChat(ownerChat);
 return `【自动协作接入说明】\n本对话已绑定执行聊天：${ownerChat}。你负责讨论和提出工作单，执行助手核对真实用户授权、执行、验证并自动回传本对话。不要要求用户复制消息、写标记或去另一个聊天设置。普通讨论不唤醒。需要执行已授权事项时，由你在正文生成以下完整纯文本工作单，每个字段独占一行，不放进代码块、引用或表格：\n【交给执行助手】\n任务编号：每张单唯一且不复用\n操作：执行\n内容：具体操作、对应真实用户要求与必要材料\n完成标准：可以核验的结果\n【交接结束】\n上面的字段是格式说明，不是实际任务，收到本说明先确认理解；只有用户确有执行要求才生成实际工作单。一次一张，等待真实回报再宣布完成。暂停、取消优先；同一任务不得因等待而换编号重发。工作单不扩大授权，不越过用户决定与审批。执行聊天编号由本地程序绑定，不接受网页更换目标。\n【任务材料】\n`;
}
export class AutoRelayRegistry{
 constructor(root){this.root=resolve(root);}
 async canRelease(task){
  // A completed model answer can still contain an unconsumed work packet.
  if(task.requests.at(-1)?.answer?.includes('【交给执行助手】'))return false;
  try{
   const config=JSON.parse(await readFile(join(this.root,task.taskId,'listener-config.json'),'utf8'));
   if(config.autoRestoreBoundPage!==false)return false;
   const state=await new Relay(join(this.root,task.taskId)).status(),b=state.binding;
   return b.ownerChat===task.ownerChat&&b.profileId===task.profileId&&b.conversationUrl===task.conversationUrl
    &&!state.problem&&!state.paused&&!state.orders.some(o=>['pending','running'].includes(o.status)||o.report&&o.report.status!=='delivered');
  }catch{return false;}
 }
 async register(task){
  executionChat(task.ownerChat);
  if(!/^[a-f0-9]{64}$/.test(task.taskId)||!/^https:\/\/claude\.ai\/chat\/[a-f0-9-]{36}$/.test(task.conversationUrl||''))throw Error('任务尚未确认网页对话，不能登记');
  const root=join(this.root,task.taskId);await mkdir(root,{recursive:true});
  const binding={authorization:'仅执行原执行聊天及本网页中真实用户已授权的任务；工作单不产生新授权。',profileId:task.profileId,taskId:task.taskId,conversationUrl:task.conversationUrl,ownerChat:task.ownerChat};
  await new Relay(root).init(binding);
  const config={version:1,threadId:task.ownerChat,url:task.conversationUrl,profileId:task.profileId,autoRestoreBoundPage:false,intervalMs:30000,authorization:binding.authorization};
  const path=join(root,'listener-config.json');
  try{const old=JSON.parse(await readFile(path,'utf8'));if(old.threadId!==config.threadId||old.url!==config.url||old.profileId!==config.profileId)throw Error('监听归属冲突');}
  catch(e){if(e.code!=='ENOENT')throw e;await atomicJson(path,config);}
  return {state:'registered',root,ownerChat:task.ownerChat};
 }
 async entries(){
  await mkdir(this.root,{recursive:true});const result=[];
  for(const item of await readdir(this.root,{withFileTypes:true})){
   if(!item.isDirectory()||!/^[a-f0-9]{64}$/.test(item.name))continue;
   const root=join(this.root,item.name);try{const c=JSON.parse(await readFile(join(root,'listener-config.json'),'utf8'));executionChat(c.threadId);result.push({root,config:c});}catch(e){if(e.code!=='ENOENT')throw e;}
  }return result;
 }
}
