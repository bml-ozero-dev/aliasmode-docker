// Preserve the visible message separately; only this text is eligible for command parsing.
export function excludeFormattedBlocks(text,blocks){
 const ranges=[];
 // Locate every excluded fragment in the original text. Removing a fragment
 // first can erase later identical/contained fragments and falsely block intake.
 for(const block of new Set(blocks)){
  if(!block?.trim())continue;
  let at=text.indexOf(block);if(at<0)throw Error('代码或引用结构无法安全排除，停止接单');
  while(at>=0){ranges.push([at,at+block.length]);at=text.indexOf(block,at+block.length);}
 }
 ranges.sort((a,b)=>a[0]-b[0]||b[1]-a[1]);
 const merged=[];
 for(const range of ranges){const last=merged.at(-1);if(last&&range[0]<=last[1])last[1]=Math.max(last[1],range[1]);else merged.push([...range]);}
 let result='',cursor=0;
 for(const [start,end] of merged){result+=text.slice(cursor,start)+'\n【代码或引用示例已排除】\n';cursor=end;}
 return result+text.slice(cursor);
}
export function normalizeEcho(text){
 return text.replace(/^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm,'')
  .replace(/^[ \t]*(?:[-*+]\s+|#{1,6}\s+|>\s*)/gm,'')
  .replace(/\s+/g,' ').trim();
}
