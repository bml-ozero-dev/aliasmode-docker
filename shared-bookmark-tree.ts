import { createHash } from 'node:crypto';

export type BookmarkNode = { name:string; type:'url'|'folder'; guid:string; url?:string; children?:BookmarkNode[]; date_added?:string; meta_info?:Record<string,string> };
export type BookmarkTree = {version:1;roots:Record<string,BookmarkNode>};
export const BOOKMARK_ROOTS=['bookmark_bar','other','synced'] as const;
const equal=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const identity=(url:string)=>{try{const u=new URL(url);return ['127.0.0.1','localhost'].includes(u.hostname)&&['/card','/local/wps-review'].includes(u.pathname);}catch{return false;}};
function stableGuid(path:string){const h=createHash('sha256').update(path).digest('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;}

export function normalizeBookmarkTree(value:any):BookmarkTree{
  if(!value?.roots||typeof value.roots!=='object')throw new Error('收藏夹文件格式无效，原文件已保留');
  let count=0;const guids=new Set<string>();
  const visit=(raw:any,path:string,depth:number):BookmarkNode|null=>{
    if(++count>10000||depth>32||!raw||!['url','folder'].includes(raw.type)||typeof raw.name!=='string'||raw.name.length>4096)throw new Error('收藏夹层级或内容无效，原文件已保留');
    if(raw.type==='url'&&(typeof raw.url!=='string'||raw.url.length>16384))throw new Error('收藏地址无效，原文件已保留');
    if(raw.type==='url'&&identity(raw.url))return null;
    const guid=typeof raw.guid==='string'&&/^[a-f0-9-]{36}$/i.test(raw.guid)?raw.guid:stableGuid(path+'|'+raw.name+'|'+(raw.url||''));
    if(guids.has(guid))throw new Error('收藏夹记录重复，原文件已保留');guids.add(guid);
    const node:BookmarkNode={name:raw.name,type:raw.type,guid};
    if(typeof raw.date_added==='string')node.date_added=raw.date_added;
    if(raw.meta_info&&typeof raw.meta_info==='object'&&!Array.isArray(raw.meta_info)){
      node.meta_info={};for(const [key,val]of Object.entries(raw.meta_info))if(typeof val==='string')node.meta_info[key]=val;
    }
    if(raw.type==='url')node.url=raw.url;
    else{if(!Array.isArray(raw.children))throw new Error('收藏文件夹内容无效，原文件已保留');node.children=raw.children.map((n:any,i:number)=>visit(n,`${path}/${i}`,depth+1)).filter(Boolean);}
    return node;
  };
  const roots:Record<string,BookmarkNode>={};
  for(const key of BOOKMARK_ROOTS){const raw=value.roots[key]||{name:key,type:'folder',children:[]};if(raw.type!=='folder')throw new Error('收藏夹根目录无效');roots[key]=visit({...raw,guid:stableGuid('root/'+key)},key,0)!;}
  return {version:1,roots};
}

export function emptyBookmarkTree():BookmarkTree{return normalizeBookmarkTree({roots:{bookmark_bar:{name:'书签栏',type:'folder',children:[]},other:{name:'其他书签',type:'folder',children:[]},synced:{name:'移动设备书签',type:'folder',children:[]}}});}
export function flattenBookmarkTree(tree:BookmarkTree){const out:{name:string;url:string}[]=[];const visit=(n:BookmarkNode)=>{if(n.type==='url')out.push({name:n.name,url:n.url!});else n.children!.forEach(visit);};Object.values(tree.roots).forEach(visit);return out;}

export function importBookmarkTree(local:BookmarkTree,remote:BookmarkTree):BookmarkTree{
  const result=structuredClone(remote);
  const add=(incoming:BookmarkNode[],target:BookmarkNode[])=>{
    const used=new Set<BookmarkNode>();
    for(const node of incoming){
      const match=target.find(n=>!used.has(n)&&(n.guid===node.guid||(n.type===node.type&&n.name===node.name&&n.url===node.url)));
      if(match){used.add(match);if(node.type==='folder'&&match.type==='folder')add(node.children!,match.children!);}
      else{const copy=structuredClone(node);target.push(copy);used.add(copy);}
    }
  };
  BOOKMARK_ROOTS.forEach(key=>add(local.roots[key]!.children!,result.roots[key]!.children!));
  return normalizeBookmarkTree(result);
}

// Apply only this environment's edits to the latest common tree. A conflicting
// edit fails before any file is replaced, preserving both versions for review.
export function mergeBookmarkTrees(base:BookmarkTree,local:BookmarkTree,remote:BookmarkTree):BookmarkTree{
  const conflict=()=>{throw new Error('同一收藏在多个环境中发生冲突，各自文件已保留，请先统一该收藏后再同步');};
  const merge=(b:BookmarkNode|undefined,l:BookmarkNode|undefined,r:BookmarkNode|undefined):BookmarkNode|undefined=>{
    if(equal(l,b))return r;if(equal(r,b)||equal(l,r))return l;
    if(!l||!r||l.type!==r.type)return conflict();
    const result:any={};
    for(const key of ['name','type','guid','url','date_added','meta_info']as const){
      const bv=b?.[key],lv=l[key],rv=r[key];
      if(equal(lv,bv))result[key]=rv;else if(equal(rv,bv)||equal(lv,rv))result[key]=lv;else return conflict();
    }
    if(l.type==='folder'){
      const bm=new Map((b?.children||[]).map(n=>[n.guid,n])),lm=new Map(l.children!.map(n=>[n.guid,n])),rm=new Map(r.children!.map(n=>[n.guid,n]));
      const bOrder=[...bm.keys()],lOrder=[...lm.keys()],rOrder=[...rm.keys()];
      const commonOrder=(order:string[])=>order.filter(id=>bm.has(id)&&lm.has(id)&&rm.has(id));
      if(!equal(commonOrder(lOrder),commonOrder(bOrder))&&!equal(commonOrder(rOrder),commonOrder(bOrder))&&!equal(commonOrder(lOrder),commonOrder(rOrder)))return conflict();
      const order=equal(lOrder,bOrder)?rOrder:lOrder;
      result.children=[...new Set([...order,...rOrder,...bOrder])].map(id=>merge(bm.get(id),lm.get(id),rm.get(id))).filter(Boolean);
    }
    return result;
  };
  const result=emptyBookmarkTree();
  for(const key of BOOKMARK_ROOTS){
    // Root names and identifiers belong to the browser, not to a user edit.
    const canonical={name:remote.roots[key]!.name,guid:remote.roots[key]!.guid};
    result.roots[key]=merge({...base.roots[key]!,...canonical},{...local.roots[key]!,...canonical},remote.roots[key])!;
  }
  return normalizeBookmarkTree(result);
}

export function nativeBookmarkFile(tree:BookmarkTree,identityBookmarks:any[]=[]){
  const result=structuredClone(tree) as any;let id=0;
  result.roots.bookmark_bar.children.unshift(...identityBookmarks);
  const visit=(node:any)=>{node.id=String(++id);for(const child of node.children||[])visit(child);};
  BOOKMARK_ROOTS.forEach(key=>visit(result.roots[key]));return result;
}
