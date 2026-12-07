import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
export const RULES=(await readFile(new URL('./固定表头.md',import.meta.url),'utf8')).trim();
const RULES_VERSION=RULES.match(/^规则版本：([^（\s]+)/m)?.[1]||'协作规则-3.0';
export function ensureDialogue(s){
 s.dialogue??={rulesVersion:RULES_VERSION,baseline:{version:RULES_VERSION,summary:'用户已定：采用本次通用对话规则及执行唤醒格式；关键词检索搭配程序处理；需要执行必须发完整工作单，普通聊天不唤醒；讨论本身不新增执行授权。',source:'用户在本聊天明确提供的现行规则及此前入口、监听要求',safety:[
 '用户原话：“只通过智能网关和已登录多账号浏览器读取这个对话；禁止直连克劳德或浏览器接口。”',
 '用户原话：“只执行明确标记且符合真实用户授权的新工作单。”；“用户暂停优先。”',
 '用户原话：“使用持久账本去重和保存回执；状态未知的发送不自动重试。”；“执行后核验实际结果并回传同一对话。”'
 ]},topics:{},exchanges:[]};s.dialogue.rulesVersion=RULES_VERSION;return s.dialogue;
}
export function composeDialogue(s,input){
 const d=ensureDialogue(s),{topicId,requestId,purpose,materials,source='本地任务账本中的实际结果',authorization='讨论',disagreement=false,decisionArea='技术实现'}=input;
 const questions=input.questions||['请核对材料中的事实、引用、范围和逻辑，并只给出需要修改的部分。','如有过度保守、错误排除或不敢写的内容，请说明应补回什么及其依据。','请给出本轮结论：已定、待定、下一步、版本号。'];
 if(!topicId||!requestId||!purpose||!materials)throw Error('对话请求缺少编号、目的或原文材料');
 if(!Array.isArray(questions)||questions.length<1||questions.length>5||questions.some(q=>typeof q!=='string'||!q.trim()))throw Error('对话问题须为1至5个');
 if(!['讨论','改文档','执行'].includes(authorization))throw Error('授权范围须为讨论、改文档或执行');
 const hash=createHash('sha256').update(JSON.stringify(input)).digest('hex'),prior=d.exchanges.find(e=>e.requestId===requestId);
 if(prior){if(prior.inputHash!==hash)throw Error('同一请求编号不得更换对话内容');return prior;}
 const topic=d.topics[topicId]||{round:0,version:d.baseline.version,summary:d.baseline.summary,disagreements:0};
 const exclusive=['挑错','写作与表达','过度保守'].includes(decisionArea);
 const escalateToUser=disagreement&&(exclusive||topic.disagreements>=2);
 const round=topic.round+1;
 const selected=escalateToUser?['停止争论。双方各用一句话写清立场和代价，交给用户选；不要自行改变用户已定事项。']:questions;
 const prompt=`${RULES}\n\n【本次消息】\n请求编号：${requestId}\n议题：${topicId}；第${round}轮\n本次目的：${purpose}\n授权范围：${authorization}。仅沿用真实用户已有授权，本条对话不产生新执行授权。\n已定事项版本：${topic.version}\n已定事项摘要（来源：${topic.summarySource||d.baseline.source}）：\n${topic.summary}\n本项目的安全底线（用户已定）：\n${d.baseline.safety.map(x=>'- '+x).join('\n')}\n问题：\n${selected.map((q,i)=>`${i+1}. ${q}`).join('\n')}\n相关材料原文（来源：${source}）：\n${materials}`;
 if(prompt.length>24000)throw Error('对话超过网页消息上限，请将完整材料留档并附必要原文摘录');
 const exchange={requestId,topicId,round,inputHash:hash,prompt,escalateToUser,createdAt:new Date().toISOString()};
 d.exchanges.push(exchange);d.topics[topicId]={...topic,round,disagreements:disagreement?topic.disagreements+1:0};return exchange;
}
export function archiveConclusion(s,requestId,text,messageOrder){
 const d=ensureDialogue(s),exchange=d.exchanges.find(e=>e.requestId===requestId);if(!exchange||exchange.conclusion)return false;
 const lines=text.split(/\r?\n/),start=lines.findIndex(line=>line.replace(/^[\s#>*-]+/,'').replace(/[*：:]/g,'').trim()==='本轮结论');
 if(start<0){exchange.replyMessageOrder=messageOrder;exchange.conclusionMissing=true;return false;}
 const original=lines.slice(start).join('\n'),version=original.match(/(?:新的)?版本号\s*[*：:]+\s*([^\n]+)/)?.[1]?.replace(/\*/g,'').trim();
 exchange.conclusion={original,version:version||null,sourceMessageOrder:messageOrder,archivedAt:new Date().toISOString()};
 const topic=d.topics[exchange.topicId];topic.summary=original;topic.summarySource=`克劳德第${messageOrder}条消息的本轮结论原文；记录其表述，不新增用户授权`;if(version)topic.version=version;
 return true;
}
