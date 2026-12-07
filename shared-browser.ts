import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import type { ProfileStore } from './store.ts';
import { profileDataDirectory } from './profile-directory';
import { profilePurpose } from './profile-purpose';
import { safeExtensionPath } from './local-transfer.ts';
import { isSafeProfileId } from './profile-id.ts';
import { normalizeBookmarkTree, emptyBookmarkTree, flattenBookmarkTree, mergeBookmarkTrees, importBookmarkTree, nativeBookmarkFile, type BookmarkTree } from './shared-bookmark-tree.ts';

export const SHARED_BROWSER_ID = 'shared-browser-library-v1';
export type SharedBookmark = { name: string; url: string };
export type SharedContent = { extensionIds: string[]; bookmarks: SharedBookmark[]; bookmarkTree?:BookmarkTree; savedPages: Record<string,string>; startupPages?:Record<string,string[]> };
type SharedState = SharedContent & { cloudVersion: string; dirty: boolean; savedAt: string; status: string; changedAt?:number };
type ExtensionPackage = { id: string; name: string; files: {path:string;base64:string}[] };
export function sharedPageUrl(value: unknown): string {
  if(typeof value!=='string'||value.length>8192)throw new Error('网页地址无效');
  const u=new URL(value);
  if(!['https:','http:'].includes(u.protocol)||u.username||u.password)throw new Error('只支持不含账号密码的网页地址');
  return u.href;
}
export function validateSharedContent(value:any): SharedContent {
  if(!value||!Array.isArray(value.extensionIds)||value.extensionIds.length>200||!Array.isArray(value.bookmarks)||(!value.bookmarkTree&&value.bookmarks.length>2000)||!value.savedPages||typeof value.savedPages!=='object'||Array.isArray(value.savedPages))throw new Error('共用资料格式不正确');
  const extensionIds=[...new Set<string>(value.extensionIds)];
  if(extensionIds.some(id=>typeof id!=='string'||!isSafeProfileId(id)))throw new Error('扩展编号无效');
  const bookmarkTree=value.bookmarkTree===undefined?undefined:normalizeBookmarkTree(value.bookmarkTree);
  const bookmarks=bookmarkTree?flattenBookmarkTree(bookmarkTree):value.bookmarks.map((b:any)=>{
    if(typeof b?.name!=='string'||!b.name.trim()||b.name.length>200)throw new Error('收藏名称无效');
    return {name:b.name.trim(),url:sharedPageUrl(b.url)};
  });
  const savedPages:Record<string,string>=Object.create(null);
  if(Object.keys(value.savedPages).length>2000)throw new Error('保存页过多');
  for(const [id,url]of Object.entries(value.savedPages)){
    if(!isSafeProfileId(id)||['__proto__','constructor','prototype'].includes(id))throw new Error('环境编号无效');
    savedPages[id]=sharedPageUrl(url);
  }
  const startupPages:Record<string,string[]>=Object.create(null);
  if(value.startupPages!==undefined){
    if(!value.startupPages||typeof value.startupPages!=='object'||Array.isArray(value.startupPages)||Object.keys(value.startupPages).length>2000)throw new Error('固定网页设置无效');
    for(const [id,urls]of Object.entries(value.startupPages)){
      if(!isSafeProfileId(id)||['__proto__','constructor','prototype'].includes(id)||!Array.isArray(urls)||urls.length<1||urls.length>8)throw new Error('每个环境请填写一至八个固定网页');
      startupPages[id]=[...new Set(urls.map(sharedPageUrl))];
    }
  }
  return {extensionIds,bookmarks,...(bookmarkTree?{bookmarkTree}:{}),savedPages,...(Object.keys(startupPages).length?{startupPages}:{})};
}
function packFiles(root:string,prefix='',budget={bytes:0,count:0}):ExtensionPackage['files']{
  return readdirSync(join(root,prefix),{withFileTypes:true}).flatMap(entry=>{
    const path=safeExtensionPath(prefix?`${prefix}/${entry.name}`:entry.name);
    if(entry.isSymbolicLink())throw new Error('扩展包含链接，不能上传');
    if(entry.isDirectory())return packFiles(root,path,budget);
    if(!entry.isFile())throw new Error('扩展文件类型不支持');
    const bytes=readFileSync(join(root,path));budget.bytes+=bytes.length;
    if(++budget.count>10000||budget.bytes>12*1024*1024)throw new Error('共用扩展超过同步容量');
    return [{path,base64:bytes.toString('base64')}];
  });
}
const SHARED_FOLDER='共用收藏夹';
export class SharedBrowserLibrary {
  private path:string;
  constructor(readonly root:string,private store:ProfileStore){this.path=join(root,'shared-browser.json');}
  read():SharedState {
    if(existsSync(this.path))return JSON.parse(readFileSync(this.path,'utf8'));
    return {extensionIds:this.store.listExtensions().map(e=>e.id),bookmarks:[],savedPages:{},cloudVersion:'0',dirty:false,savedAt:'',status:'尚未上传共用资料'};
  }
  private write(value:SharedState){mkdirSync(this.root,{recursive:true});writeFileSync(this.path+'.tmp',JSON.stringify(value,null,2));renameSync(this.path+'.tmp',this.path);}
  /** Only mutate the field the operator edited, using the latest local state. */
  setExtensions(extensionIds:unknown){this.save({...this.read(),extensionIds});}
  bookmarkRevision(){const state=this.read();return createHash('sha256').update(JSON.stringify([state.bookmarkTree||null,state.bookmarks])).digest('hex');}
  setBookmarkTree(tree:unknown,expectedRevision:unknown){
    if(typeof expectedRevision!=='string'||expectedRevision!==this.bookmarkRevision())throw new Error('收藏已在其他位置变化，请刷新后再修改；本次未覆盖。');
    const normalized=normalizeBookmarkTree(tree),current=this.read();
    this.createBackup('网页编辑收藏前');
    this.save({...current,bookmarkTree:normalized});
  }
  createBackup(reason:string){
    const id='b-'+randomUUID(),dir=join(this.root,'shared-backups');
    const backup={format:'account-browser-shared-backup-v1',id,createdAt:new Date().toISOString(),reason,payload:this.package()};
    mkdirSync(dir,{recursive:true});
    const target=join(dir,id+'.json');writeFileSync(target+'.tmp',JSON.stringify(backup),{mode:0o600});renameSync(target+'.tmp',target);
    return {id,createdAt:backup.createdAt,reason};
  }
  getBackup(id:string){
    if(!/^b-[0-9a-f-]{36}$/.test(id))throw new Error('备份编号无效');
    const value=JSON.parse(readFileSync(join(this.root,'shared-backups',id+'.json'),'utf8'));
    if(value.format!=='account-browser-shared-backup-v1'||value.id!==id||value.payload?.format!==SHARED_BROWSER_ID)throw new Error('备份文件无效');
    return value;
  }
  listBackups(){
    const dir=join(this.root,'shared-backups');if(!existsSync(dir))return [];
    return readdirSync(dir).filter(name=>/^b-[0-9a-f-]{36}\.json$/.test(name)).map(name=>{
      try{const b=this.getBackup(name.slice(0,-5));return {id:b.id,createdAt:b.createdAt,reason:b.reason};}catch{return null;}
    }).filter((value):value is {id:string;createdAt:string;reason:string}=>value!==null).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  }
  restoreBackup(id:string){
    const backup=this.getBackup(id),current=this.read();
    this.receive(backup.payload,current.cloudVersion,current.savedAt,true);
  }
  save(value:unknown){
    const current=this.read();
    const content=validateSharedContent({...value as any,...(current.bookmarkTree&&!(value as any)?.bookmarkTree?{bookmarkTree:current.bookmarkTree}:{}),...(current.startupPages&&(value as any)?.startupPages===undefined?{startupPages:current.startupPages}:{})});
    for(const id of content.extensionIds)if(!this.store.getExtension(id))throw new Error('选中的扩展尚未安装');
    const changed=JSON.stringify(content)!==JSON.stringify(validateSharedContent(current));
    if(!changed)return;
    this.write({...current,...content,dirty:true,changedAt:Date.now(),status:'本机已保存，停止修改一分钟后自动上传'});
  }
  autoUploadDue(now=Date.now()){
    const state=this.read();if(!state.dirty)return false;
    if(!Number.isFinite(state.changedAt)){this.write({...state,changedAt:now});return false;}
    return now-state.changedAt!>=60000;
  }
  setSavedPage(id:string,url:string){if(!this.store.getProfile(id))throw new Error('环境不存在');const s=this.read();if(s.startupPages?.[id]?.length)return;this.save({...s,savedPages:{...s.savedPages,[id]:sharedPageUrl(url)}});}
  setStartupPages(id:string,urls:string[]){if(!this.store.getProfile(id))throw new Error('环境不存在');const s=this.read();this.save({...s,startupPages:{...s.startupPages,[id]:urls}});}
  startupUrls(id:string){const s=this.read();return s.startupPages?.[id]?.slice()||(s.savedPages[id]?[s.savedPages[id]]:[]);}
  extensionIds(){return this.read().extensionIds.filter(id=>!!this.store.getExtension(id));}
  package(){
    const content=validateSharedContent(this.read());
    const extensions=content.extensionIds.map(id=>{const e=this.store.getExtension(id);if(!e)throw new Error('共用扩展缺失，未上传');return {...e,files:packFiles(e.loadDir)};}).map(({id,name,files})=>({id,name,files}));
    return {format:'shared-browser-library-v1',content,extensions};
  }
  uploaded(version:string,savedAt:string,content?:SharedContent){const current=this.read();const dirty=!!content&&JSON.stringify(validateSharedContent(current))!==JSON.stringify(content);this.write({...current,cloudVersion:version,dirty,savedAt,status:dirty?'上传期间有新收藏，等待继续上传':'共用资料已上传'});}
  receive(payload:any,version:string,savedAt:string,restoring=false){
    if(payload?.format!=='shared-browser-library-v1'||!Array.isArray(payload.extensions)||payload.extensions.length>200)throw new Error('云端共用资料格式错误');
    if(!restoring&&this.read().bookmarkTree&&!payload.content?.bookmarkTree)throw new Error('云端收藏来自旧版程序，已保留本机完整收藏夹，请先更新其他电脑');
    if(!restoring&&this.read().startupPages&&!payload.content?.startupPages)throw new Error('云端缺少固定网页设置，已保留本机设置，请先更新其他电脑');
    const content=validateSharedContent(payload.content), ids=new Set<string>();let count=0,bytes=0;
    const packages:ExtensionPackage[]=payload.extensions;
    for(const ext of packages){
      if(!isSafeProfileId(ext.id)||ids.has(ext.id)||typeof ext.name!=='string'||!Array.isArray(ext.files))throw new Error('云端扩展信息不正确');
      ids.add(ext.id);const files=new Set<string>();
      for(const f of ext.files){const path=safeExtensionPath(f.path).toLowerCase();if(files.has(path)||typeof f.base64!=='string'||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(f.base64))throw new Error('云端扩展文件无效');files.add(path);bytes+=Buffer.byteLength(f.base64,'base64');if(++count>10000||bytes>12*1024*1024)throw new Error('云端扩展超过同步容量');}
      const manifest=ext.files.find(f=>f.path==='manifest.json');if(!manifest||![2,3].includes(JSON.parse(Buffer.from(manifest.base64,'base64').toString()).manifest_version))throw new Error('云端扩展缺少有效清单');
    }
    if(ids.size!==content.extensionIds.length||content.extensionIds.some(id=>!ids.has(id)))throw new Error('云端扩展资料不完整');
    if(!isSafeProfileId(version))throw new Error('云端版本无效');
    // Synchronous snapshot + replacement: no await can admit a newer local edit between them.
    this.createBackup(restoring?'恢复备份前':'接收云端前');
    const installVersion=restoring?randomUUID():version;
    for(const ext of packages){const dir=join(this.root,'extensions',`shared-${ext.id}-${installVersion}`);mkdirSync(dir,{recursive:true});for(const f of ext.files){const dest=join(dir,safeExtensionPath(f.path));mkdirSync(join(dest,'..'),{recursive:true});writeFileSync(dest,Buffer.from(f.base64,'base64'));}this.store.addExtension({id:ext.id,name:ext.name,loadDir:dir});}
    this.write({...content,cloudVersion:version,dirty:restoring,savedAt,...(restoring?{changedAt:Date.now()}:{}),status:restoring?'已恢复本机备份，等待上传':'已接收云端共用资料'});
  }
  importBookmarks(){
    const temporary=new Set(this.store.listAgentTemporary());
    for(const profile of this.store.listProfiles())this.captureBookmarks(profileDataDirectory(join(this.root,'profiles'),profile.id,profilePurpose(profile,temporary.has(profile.id))));
    return this.read().bookmarks.length;
  }
  captureBookmarks(userDataDir:string){
    const file=join(userDataDir,'Default','Bookmarks');if(!existsSync(file))return false;
    const current=normalizeBookmarkTree(JSON.parse(readFileSync(file,'utf8')));
    const observedPath=join(userDataDir,'shared-bookmarks-tree-observed.json');
    const state=this.read();
    let tree:BookmarkTree;
    if(!state.bookmarkTree){
      tree=current;
      const urls=new Set(flattenBookmarkTree(tree).map(b=>b.url));
      const missing=state.bookmarks.filter(b=>!urls.has(b.url));
      if(missing.length){const additions=normalizeBookmarkTree({roots:{bookmark_bar:{name:'书签栏',type:'folder',children:missing.map(b=>({...b,type:'url'}))}}});tree=importBookmarkTree(additions,tree);}
    }else if(existsSync(observedPath)){
      const before=normalizeBookmarkTree(JSON.parse(readFileSync(observedPath,'utf8')));
      tree=mergeBookmarkTrees(before,current,state.bookmarkTree);
    }else tree=importBookmarkTree(current,state.bookmarkTree);
    const changed=JSON.stringify(tree)!==JSON.stringify(state.bookmarkTree);
    if(changed)this.save({...state,bookmarkTree:tree});
    writeFileSync(observedPath+'.tmp',JSON.stringify(current));renameSync(observedPath+'.tmp',observedPath);
    return changed;
  }
  prepareBookmarks(userDataDir:string){
    this.captureBookmarks(userDataDir);
    const dir=join(userDataDir,'Default');mkdirSync(dir,{recursive:true});const file=join(dir,'Bookmarks');
    const original=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null;
    let state=this.read();
    if(!state.bookmarkTree){
      const tree=emptyBookmarkTree();
      tree.roots.bookmark_bar!.children=normalizeBookmarkTree({roots:{bookmark_bar:{name:'书签栏',type:'folder',children:state.bookmarks.map(b=>({...b,type:'url'}))}}}).roots.bookmark_bar!.children;
      this.save({...state,bookmarkTree:tree});state=this.read();
    }
    const identities=(original?.roots?.bookmark_bar?.children||[]).filter((n:any)=>n.type==='url'&&/https?:\/\/(127\.0\.0\.1|localhost):\d+\/(card|local\/wps-review)(\?|$)/.test(n.url));
    if(original&&!existsSync(join(dir,'Bookmarks.before-shared-tree')))writeFileSync(join(dir,'Bookmarks.before-shared-tree'),JSON.stringify(original));
    const data=nativeBookmarkFile(state.bookmarkTree!,identities);
    writeFileSync(file+'.tmp',JSON.stringify(data));renameSync(file+'.tmp',file);
    writeFileSync(join(userDataDir,'shared-bookmarks-tree-observed.json'),JSON.stringify(normalizeBookmarkTree(data)));
    const prefsFile=join(dir,'Preferences');const prefs=existsSync(prefsFile)?JSON.parse(readFileSync(prefsFile,'utf8')):{};
    prefs.bookmark_bar={...prefs.bookmark_bar,show_on_all_tabs:true};writeFileSync(prefsFile,JSON.stringify(prefs));
  }
}
