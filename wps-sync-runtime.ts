import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { hostname } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import type { ProfileStore } from "./store.ts";
import { platformHomeUrl, type Launcher } from "./launcher.ts";
import { isSafeProfileId } from "./profile-id.ts";
import { profilePurpose } from './profile-purpose';
import { WpsSessionClient, WpsSessionSync, validateWpsEndpoint, type SyncState } from "./wps-session-sync.ts";
import { encryptTransfer, decryptTransfer, safeExtensionPath } from "./local-transfer.ts";
import { isAllowedLocalHost } from "./local-routes.ts";
import { WpsAttachmentClient } from "./wps-attachment-sync.ts";
import { WpsCellClient } from "./wps-cell-sync.ts";
import { WpsCliClient, invokeWpsCli } from "./wps-cli-sync.ts";
import { checkClosedSession } from "./wps-closed-session.ts";
import { SharedBrowserLibrary, SHARED_BROWSER_ID, sharedPageUrl } from "./shared-browser.ts";
import { runPlaywrightWorker } from "./playwright-runtime.ts";
import { callFirefoxOwner } from "./firefox-runtime.ts";
import { canonicalUserPageUrl } from "./session.ts";
import { encodeAttachment, decodeSessionTransfer } from "./wps-attachment-sync.ts";
import { readCredential, storeCredential } from "./wps-credential.ts";

export async function makeWpsSyncRuntime(opts: { root: string; store: ProfileStore; launcher: Launcher; log: (s: string) => void; sharedLibrary?: SharedBrowserLibrary }) {
  const configPath = join(opts.root, "wps-sync.json"), secretPath = join(opts.root, "wps-sync.secret.dpapi");
  const readJson = (p: string, fallback: any) => existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : fallback;
  const writeJson = (p: string, value: any) => { writeFileSync(p + ".tmp", JSON.stringify(value, null, 2)); renameSync(p + ".tmp", p); };
  const credential = async (action: "read" | "store", path: string, value = "") => {
    try {
      if (action === "store") { await storeCredential(path, value); return ""; }
      return await readCredential(path);
    } catch { throw new Error("无法读取本机保护的授权，请重新配置同步"); }
  };
  let config = readJson(configPath, { enabled: false, endpoint: "", profileIds: [], device: hostname() });
  const stateFile = (storage: string) => join(opts.root, storage === "cell" ? "wps-sync-state-cell.json" : storage === "attachment" ? "wps-sync-state-attachment.json" : "wps-sync-state.json");
  let statePath = stateFile(config.storage);
  let secrets = existsSync(secretPath) ? JSON.parse(await credential("read", secretPath)) : null;
  if(secrets && !secrets.cliToken && config.transport==='cli' && existsSync(join(opts.root,'wps-cli.secret.dpapi')))
    secrets.cliToken = await credential('read',join(opts.root,'wps-cli.secret.dpapi'));
  let sync: WpsSessionSync | null = null;
  let catalogClient: WpsCellClient | WpsCliClient | null = null;
  let catalogStatus = '等待获取云端环境名单', lastCatalogAt: string | null = null;
  let cloudCatalog: Map<string, {savedAt:string}> | null = null, catalogAvailable = false;
  let state: SyncState = readJson(statePath, {});
  const removedPath = join(opts.root, 'wps-sync-removed.json');
  const removed: Record<string, { name: string; removedAt: string }> = readJson(removedPath, {});
  const isRemoved = (id: string) => Object.hasOwn(removed, id);
  const isTemporary = (id:string) => profilePurpose(opts.store.getProfile(id)??undefined,opts.store.listAgentTemporary().includes(id))==='temporary';
  const reviewUrl = (id: string) => {
    const profile = opts.store.getProfile(id);
    const urls=opts.sharedLibrary?.startupUrls(id)||[];
    const home=platformHomeUrl(profile?.platform);return urls.length?urls:home?[home]:[];
  };
  const installExtensions = (extensions: any[]) => {
    for (const ext of extensions) {
      const current = opts.store.getExtension(ext.id);
      if (current) {
        if (ext.files.some((file: any) => !existsSync(join(current.loadDir, safeExtensionPath(file.path))) ||
            readFileSync(join(current.loadDir, safeExtensionPath(file.path))).toString("base64") !== file.base64)) throw new Error("本机同编号扩展与远端不同，已阻止覆盖");
        continue;
      }
      const dir = join(opts.root, "extensions", `wps-${ext.id}`); mkdirSync(dir, { recursive: true });
      for (const file of ext.files) { const p = join(dir, safeExtensionPath(file.path)); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, Buffer.from(file.base64, "base64")); }
      const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
      if (![2, 3].includes(manifest.manifest_version)) throw new Error("远端扩展格式不兼容");
      opts.store.addExtension({ id: ext.id, name: ext.name, loadDir: dir });
    }
  };
  const rebuild = () => {
    catalogClient = config.storage === 'cell' && secrets ? (config.transport === 'cli' ? new WpsCliClient(config.cliTarget,(command,args)=>invokeWpsCli(command,args,secrets.cliToken)) : new WpsCellClient(config.endpoint,secrets.token)) : null;
    sync = config.enabled && secrets ? new WpsSessionSync({ root: opts.root, store: opts.store, device: config.device, password: secrets.password,
      client: catalogClient || (config.storage === "attachment" ? new WpsAttachmentClient(config.endpoint, secrets.token) : new WpsSessionClient(config.endpoint, secrets.token)), profileIds: config.profileIds, state,
      isBusy: id => opts.launcher.profileDeletionBlocked(id), persist: value => { state = value; writeJson(statePath, value); }, log: opts.log, installExtensions }) : null;
    for (const id of config.profileIds) {
      if (sync && opts.store.getProfile(id) && state[id]?.guardVersion !== 1)
        sync.protect(id, '保护已开启：请先确认本机账号正常，再保存交接；确认前暂停上传和覆盖');
    }
  };
  rebuild();
  const shared = opts.sharedLibrary;
  let sharedQueue: Promise<unknown> = Promise.resolve();
  const sharedExclusive = <T>(action:()=>Promise<T>) => {
    const next=sharedQueue.then(action);sharedQueue=next.catch(()=>{});return next;
  };
  let sharedStatus='等待同步共用资料';
  const pullShared = (discardLocal=false) => sharedExclusive(async()=>{
    if(!shared||!catalogClient||!secrets)return;
    const local=shared.read();
    if(local.dirty&&!discardLocal){sharedStatus='本机共用资料待上传，未覆盖本机修改';return;}
    const remote=await catalogClient.call('read',SHARED_BROWSER_ID,discardLocal?{}:{knownVersion:local.cloudVersion});
    if(remote.version==='0'){sharedStatus='云端尚无共用资料';return;}
    if(remote.version===local.cloudVersion&&!discardLocal){sharedStatus='共用资料已同步';return;}
    const payload=await decodeSessionTransfer(remote.chunks.join(''),secrets.password);
    shared.receive(payload,remote.version,remote.savedAt);sharedStatus='已自动接收共用资料';
  });
  const uploadShared = async()=>{
    if(!shared||!catalogClient||!secrets)throw new Error('请先连接账号同步云端');
    const local=shared.read(),remote=await catalogClient.call('read',SHARED_BROWSER_ID);
    if(remote.version!==local.cloudVersion)throw new Error('云端共用资料已变化，请先接收最新版本再修改');
    const payload=shared.package();
    const packed=await encodeAttachment(payload,secrets.password);
    const saved=await catalogClient.call('save',SHARED_BROWSER_ID,{baseVersion:remote.version,version:randomUUID(),device:config.device,name:'共用扩展与收藏夹',chunks:packed.match(/.{1,1800}/g),lock:true});
    shared.uploaded(saved.version,saved.savedAt,payload.content);sharedStatus='共用资料已加密上传';
  };
  const collectLocalBookmarks=()=>{
    if(!shared)return;
    for(const profile of opts.store.listProfiles()){
      if(profile.engine==='firefox')continue;
      shared.captureBookmarks(opts.launcher.userDataDir(profile.id));
    }
  };
  let automaticRetryAfter=0;
  const syncBookmarks=(immediate=false)=>sharedExclusive(async()=>{
    if(!shared)return;
    collectLocalBookmarks();
    if(shared.read().dirty&&catalogClient&&secrets&&(immediate||(shared.autoUploadDue()&&Date.now()>=automaticRetryAfter))){
      if(!immediate)automaticRetryAfter=Date.now()+60000;
      await uploadShared();
    }
  });
  const selectedStartupPage=async(id:string)=>{
    const fixed=shared?.read().startupPages?.[id];if(fixed?.length)return fixed[0]!;
    const launch=opts.store.getLaunch(id);
    let selection:{urls:string[];activeUrl?:string|null};
    if(launch){
      const payload={kind:'startup-page',endpoint:launch.ws,connectTimeoutMs:5000};
      selection=launch.firefoxOwner
        ? await callFirefoxOwner(launch.firefoxOwner,'page',payload)
        : await runPlaywrightWorker('page',payload,{timeoutMs:8000});
    }else{
      const tabs=JSON.parse(opts.store.getSessionBundle(id)||'{}').tabs||[];
      selection={urls:[...new Set<string>(tabs.map(canonicalUserPageUrl).filter(Boolean))]};
    }
    const url=selection.activeUrl || (selection.urls.length===1?selection.urls[0]:!launch?shared?.read().savedPages[id]:null);
    if(!url)throw new Error('无法确定默认网页：请只保留需要的账号网页，或切换到该网页后再保存');
    return sharedPageUrl(url);
  };
  const saveStartupPage=(id:string,url:string)=>sharedExclusive(async()=>{
    if(!shared)throw new Error('共用资料未启用，未保存默认网页');
    shared.setSavedPage(id,url);
    await uploadShared();
  });
  const sharedView=()=>({...(shared?.read()||{}),bookmarkRevision:shared?.bookmarkRevision(),syncStatus:sharedStatus,csrf,backups:shared?.listBackups()||[],
    extensions:opts.store.listExtensions().map(({id,name})=>({id,name})),
    profiles:opts.store.listProfiles().map(p=>{let tabs:string[]=[];try{tabs=JSON.parse(opts.store.getSessionBundle(p.id)||'{}').tabs||[];}catch{}
      return {id:p.id,name:p.name,tabs:[...new Set(tabs)],running:!!opts.store.getLaunch(p.id)};})});
  const autoDiscover = () => config.storage === 'cell' && config.autoDiscover !== false;
  const enrollLocal = () => {
    if(!sync || !autoDiscover())return;
    let changed=false;
    for(const profile of opts.store.listProfiles()){
      if(isRemoved(profile.id)||isTemporary(profile.id))continue;
      if(!config.profileIds.includes(profile.id)){config.profileIds.push(profile.id);changed=true;}
      if(state[profile.id]?.guardVersion!==1)sync.protect(profile.id,'已自动加入同步；请确认登录正常并锁定云端，其他电脑随后自动接收');
    }
    if(changed)writeJson(configPath,config);
  };
  const discover = async () => {
    if(!sync || !autoDiscover() || !catalogClient)return;
    try {
      const profiles=(await catalogClient.list()).filter(p=>p.profileId!==SHARED_BROWSER_ID);
      cloudCatalog = new Map(profiles.map(p=>[p.profileId,{savedAt:p.savedAt}]));
      catalogAvailable = true;
      let changed=false;
      for(const profile of profiles){
        if(isRemoved(profile.profileId) || opts.store.isTrashed(profile.profileId))continue;
        if(!config.profileIds.includes(profile.profileId)){config.profileIds.push(profile.profileId);changed=true;}
      }
      if(changed)writeJson(configPath,config);
      lastCatalogAt=new Date().toISOString();catalogStatus=`已获取云端环境名单，共 ${profiles.length} 个已保存环境`;
    } catch(error) {catalogAvailable=false;catalogStatus=error instanceof Error?error.message:'获取云端环境名单失败';}
  };
  const csrf = randomBytes(24).toString("hex");
  const originalStart = opts.launcher.start.bind(opts.launcher), originalStop = opts.launcher.stop.bind(opts.launcher), originalCapture = opts.launcher.captureLocalSession.bind(opts.launcher);
  const pending = (id: string) => !!state[id]?.pending;
  const operations = new Map<string, Promise<any>>();
  const exclusive = <T>(id: string, action: () => Promise<T>): Promise<T> => {
    if (operations.has(id)) return Promise.reject(new Error('此环境正在保存或交接，请稍后再试'));
    const task = Promise.resolve().then(action).finally(() => operations.delete(id));
    operations.set(id,task); return task;
  };
  const waitExclusive = async <T>(id: string, action: () => Promise<T>): Promise<T> => {
    while (operations.has(id)) await operations.get(id)!.catch(() => {});
    if (stopping) throw new Error('程序正在停止，请启动后再保存');
    return exclusive(id, action);
  };
  const packingFailure = (error: unknown) => {
    const message = error instanceof Error ? error.message : '';
    const cookie = /^profile cookie (\d+) (.+)$/.exec(message);
    const fields: Record<string,string> = {name:'名称',value:'内容',domain:'域名',path:'路径',httpOnly:'仅限网络请求标记',secure:'安全连接标记',partitionKey:'分区键',_crHasCrossSiteAncestor:'跨站标记',expires:'过期时间'};
    let reason = '';
    if (cookie) {
      const field = /^(\w+) must be (.+)$/.exec(cookie[2]!);
      const detail = cookie[2] === 'requires a non-empty name or value' ? '名称和内容不能同时为空'
        : cookie[2] === 'requires non-empty domain and path' ? '域名和路径不能为空'
        : field && fields[field[1]!] ? fields[field[1]!]+'的数据类型不正确' : '记录格式不正确';
      reason = `：第 ${Number(cookie[1])+1} 条网站记录${detail}`;
    } else if (['没有本次可用的登录会话，空状态不会上传','登录会话为空，不会上传','所需扩展未安装，已阻止不完整的同步','迁移内容格式错误','扩展文件过多或过大','迁移包缺少已分配的扩展'].includes(message)) reason='：'+message;
    return '已读取窗口数据，但同步打包检查失败'+reason+'；未上传，已保留本机数据及上一份可用备份';
  };
  const closedReady = async (id: string) => {
    if (opts.launcher.profileDeletionBlocked(id)) return false;
    // A pending import has not been applied to the native directory yet.
    if (opts.store.getSessionSnapshotStatus(id).restorePending) return !state[id]?.localCaptureRequired;
    const result = await checkClosedSession(opts.launcher.userDataDir(id), opts.store.getSessionBundle(id));
    if (!result.ok) sync?.protect(id,result.reason!,true);
    return result.ok;
  };
  const capture = async (id: string) => {
    const saved = await originalCapture(id);
    if (sync?.enabled(id)) {
      if (!saved) sync.protect(id,'未能采集最新登录状态，已暂停交接并保留本机数据',true);
      else {
        try { sync.captured(id); }
        catch (error) { sync.protect(id,packingFailure(error),true); return false; }
      }
    }
    return saved;
  };
  opts.launcher.start = async (id, args, startOpts) => {
    if(isRemoved(id))throw new Error('此环境已移除，请先在自动同步页恢复');
    enrollLocal();
    if (!sync?.enabled(id)||isTemporary(id)) return originalStart(id,args,startOpts);
    return exclusive(id,async()=>{
      if (!opts.launcher.profileDeletionBlocked(id)) {
        const ready = await closedReady(id);
        if (state[id]?.localCaptureRequired && opts.store.getSessionSnapshotStatus(id).restorePending)
          throw new Error('本机最新状态尚未保存，已阻止旧会话恢复；请先恢复确认可用的备份');
        if (ready && !sync!.blocked(id)) {
          try { if (pending(id)) await sync!.publish(id); else await sync!.pull(id); }
          catch { if (!opts.store.getProfile(id)) throw new Error('无法拉取账号环境，请查看自动同步状态'); }
        }
      }
      return originalStart(id,args,startOpts);
    });
  };
  opts.launcher.captureLocalSession = id => { enrollLocal(); return sync?.enabled(id)&&!isTemporary(id) ? exclusive(id,()=>capture(id)) : originalCapture(id); };
  opts.launcher.stop = async (id, expected) => {
    enrollLocal();
    if (!sync?.enabled(id)||isTemporary(id)) return originalStop(id,expected);
    return exclusive(id,async()=>{
      const current = opts.store.getLaunch(id);
      if (expected && (current?.debugPort !== expected.debugPort || current?.startedAt !== expected.startedAt)) return false;
      if (current && !await capture(id)) throw new Error(state[id]?.status || '未能读取最新窗口数据，未关闭浏览器；请重试');
      const stopped = await originalStop(id,expected);
      if (stopped && await closedReady(id) && !sync!.blocked(id)) await sync!.publish(id).catch(()=>{});
      return stopped;
    });
  };
  let stopping = false, polling = false;
  let bookmarkSyncing=false;
  const bookmarkTimer=setInterval(()=>{
    if(stopping||bookmarkSyncing)return;
    bookmarkSyncing=true;
    void syncBookmarks().catch(error=>{sharedStatus=error instanceof Error?error.message:'收藏同步失败，本机文件已保留';}).finally(()=>{bookmarkSyncing=false;});
  },5000);
  const tick = async () => {
    if (stopping || polling || !sync) return;
    polling = true;
    try {
      enrollLocal();
      const bookmarksReady=await syncBookmarks().then(()=>true,error=>{sharedStatus=error instanceof Error?error.message:'收藏已保留在本机，等待同步';return false;});
      if(bookmarksReady)await pullShared().catch(error=>{sharedStatus=error instanceof Error?error.message:'共用资料接收失败，本机数据已保留';});
      await discover();
      for (const id of config.profileIds) {
        if (stopping) break;
        if (isRemoved(id) || operations.has(id) || opts.store.isTrashed(id) || isTemporary(id)) continue;
        await exclusive(id,async()=>{
          if (opts.store.getLaunch(id)) {
            // Running snapshots stay local. Only a closed, checked environment is handed off.
            await capture(id);
          } else if (!sync!.blocked(id) && await closedReady(id)) {
            if (pending(id)) await sync!.publish(id); else await sync!.pull(id);
          }
        }).catch(()=>{});
      }
    } finally { polling = false; }
  };
  const timer = setInterval(() => void tick(), 60000);
  // First pull precedes the first automatic upload, so startup never publishes an empty profile.
  const firstTick = setTimeout(() => void tick(), 1000);
  const status = () => { enrollLocal(); return { enabled: !!sync, configured: !!secrets, storage: config.storage || "chunks", device: config.device, profileIds: config.profileIds,
    profiles: (sync?.snapshot() || []).filter(p=>!isRemoved(p.profileId)&&!opts.store.isTrashed(p.profileId)).map(p=>({ ...p,
      cloudSaved: catalogAvailable && cloudCatalog ? (cloudCatalog.has(p.profileId) || !!(p.lastSaved && lastCatalogAt && Date.parse(p.lastSaved)>Date.parse(lastCatalogAt))) : null,
      cloudBackupAt: cloudCatalog?.get(p.profileId)?.savedAt || p.lastSaved || null,
      localExists:!!opts.store.getProfile(p.profileId), running:!!opts.store.getLaunch(p.profileId),
      uploadNeedsOpen:(()=>{const s=opts.store.getSessionSnapshotStatus(p.profileId);return !!p.localCaptureRequired || s.restorePending || s.source!=='capture' || s.status!=='saved' || s.lastCapture?.status!=='saved';})(),
      generation:opts.store.getLaunch(p.profileId) ? {debugPort:opts.store.getLaunch(p.profileId)!.debugPort,startedAt:opts.store.getLaunch(p.profileId)!.startedAt} : null })),
    removedProfiles:Object.entries(removed).map(([profileId,value])=>({profileId,...value})), csrf, transport:config.transport || 'script', cloudScriptRequired: config.transport !== 'cli', intervalSeconds: 60,
    autoDiscover:autoDiscover(),catalogStatus,lastCatalogAt }; };
  return {
    sync: () => sync,
    status,
    beforeShutdown: () => { stopping = true; clearInterval(timer); clearInterval(bookmarkTimer); clearTimeout(firstTick); },
    drain: async () => { await Promise.allSettled([...operations.values(),sharedQueue]); await sync?.drain(); },
    async request(req: Request): Promise<Response | null> {
      const url = new URL(req.url);
      if (!url.pathname.startsWith("/local/wps-")) return null;
      const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
      const json = (value: any, code = 200) => Response.json(value, { status: code, headers });
      if (!isAllowedLocalHost(url.hostname) || (req.headers.get("origin") && req.headers.get("origin") !== url.origin) || req.headers.get("sec-fetch-site") === "cross-site") return json({ error: "仅允许本机或局域网操作" }, 403);
      if(req.method==='GET'&&url.pathname==='/local/wps-shared')return new Response(Bun.file(join(import.meta.dir,'web','shared-browser.html')),{headers:{...headers,'Content-Type':'text/html; charset=utf-8'}});
      if(req.method==='GET'&&url.pathname==='/local/wps-shared-state')return json(sharedView());
      if(req.method==='GET'&&url.pathname==='/local/wps-shared-backup'){
        try{return json(shared?.getBackup(url.searchParams.get('id')||''));}catch{return json({error:'备份不存在或已损坏'},404);}
      }
      if (req.method === "GET" && url.pathname === "/local/wps-sync") return new Response(Bun.file(join(import.meta.dir, "web", "wps-sync.html")), { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
      if (req.method === "GET" && url.pathname === "/local/wps-review") return new Response(Bun.file(join(import.meta.dir, "web", "wps-review.html")), { headers: { ...headers, "Content-Type": "text/html; charset=utf-8", "Referrer-Policy":"no-referrer", "X-Frame-Options":"DENY" } });
      if (req.method === "GET" && url.pathname === "/local/wps-status") return json(status());
      if (req.method === "GET" && url.pathname === "/local/wps-script") {
        const code = readFileSync(join(import.meta.dir, "wps-cell-script.js"), "utf8");
        return new Response(code, { headers: { ...headers, "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": 'attachment; filename="wps-account-sync.js"' } });
      }
      if (req.method !== "POST" || req.headers.get("x-wps-sync-key") !== csrf || !req.headers.get("content-type")?.startsWith("application/json")) return json({ error: "本机请求校验失败" }, 403);
      try {
        if (Number(req.headers.get("content-length")) > 2 * 1024 * 1024) throw new Error("请求过大");
        const body = await req.json() as any;
        if(['/local/wps-save-current','/local/wps-handoff','/local/wps-lock','/local/wps-publish'].includes(url.pathname)&&isSafeProfileId(body?.profileId)&&isTemporary(body.profileId))throw new Error('请先将临时环境保留为正式项目，再上传云端');
        if(url.pathname==='/local/wps-shared-backup-create'){
          if(!shared)throw new Error('共用资料尚未启用');
          await sharedExclusive(async()=>{shared.createBackup('手动备份');});return json(sharedView());
        }
        if(url.pathname==='/local/wps-shared-pull'){await pullShared(body.discardLocal===true);return json(sharedView());}
        if(['/local/wps-shared-save','/local/wps-shared-bookmarks','/local/wps-shared-extensions','/local/wps-shared-restore','/local/wps-shared-upload','/local/wps-shared-import','/local/wps-shared-page'].includes(url.pathname)){
          if(!shared)throw new Error('共用资料尚未启用');
          await sharedExclusive(async()=>{
            if(url.pathname==='/local/wps-shared-save')shared.save(body);
            if(url.pathname==='/local/wps-shared-bookmarks')shared.setBookmarkTree(body.bookmarkTree,body.expectedRevision);
            if(url.pathname==='/local/wps-shared-extensions')shared.setExtensions(body.extensionIds);
            if(url.pathname==='/local/wps-shared-restore')shared.restoreBackup(body.backupId);
            if(url.pathname==='/local/wps-shared-import'){shared.createBackup('导入收藏前');shared.importBookmarks();}
            if(url.pathname==='/local/wps-shared-page')shared.setStartupPages(body.profileId,body.urls||[body.url]);
            await uploadShared();
          });return json(sharedView());
        }
        if(url.pathname==='/local/wps-shared-open'){
          if(!shared||!isSafeProfileId(body.profileId)||!opts.store.getProfile(body.profileId))throw new Error('环境不存在');
          const target=shared.startupUrls(body.profileId);if(!target.length)throw new Error('此环境尚未指定保存页');
          const existing=opts.store.getLaunch(body.profileId);
          if(existing)await opts.launcher.navigate(existing.ws,target);
          else await opts.launcher.start(body.profileId,target,{autoNavigate:true,restoreLastSession:false});
          return json({ok:true});
        }
        if (url.pathname === '/local/wps-save-current') {
          const id = body.profileId;
          if (!isSafeProfileId(id)) throw new Error('环境编号无效');
          enrollLocal();
          await waitExclusive(id,async()=>{
            if (isRemoved(id) || !sync?.enabled(id)) throw new Error('此环境未开启同步或已移除');
            if (config.storage !== 'cell') throw new Error('锁定版本需要使用账号单格同步');
            const launch=opts.store.getLaunch(id);
            if (!launch) throw new Error('当前没有运行中的账号窗口，未上传旧快照；请打开账号后保存');
            if (body.reviewGeneration && (body.reviewGeneration.debugPort !== launch.debugPort || body.reviewGeneration.startedAt !== launch.startedAt))
              throw new Error('账号窗口状态已变化，请按列表中的当前状态重新点击保存');
            sync.protect(id,'正在采集当前窗口的登录数据',true);
            const startupPage=await selectedStartupPage(id);
            if (!await capture(id)) throw new Error(state[id]?.status || '未能采集当前窗口的新数据，未上传');
            const current=opts.store.getLaunch(id);
            if (!current || current.debugPort !== launch.debugPort || current.startedAt !== launch.startedAt)
              throw new Error('采集期间账号窗口已变化，未上传');
            await saveStartupPage(id,startupPage);
            try { await sync.confirm(id); }
            catch(error) { sync.protect(id,packingFailure(error),true); throw new Error(state[id]!.status); }
            await sync.publish(id,true);
          });
          return json(status());
        }
        if (['/local/wps-open-review','/local/wps-remove','/local/wps-undo-remove'].includes(url.pathname)) {
          const id = body.profileId;
          if (!isSafeProfileId(id)) throw new Error('环境编号无效');
          if (url.pathname === '/local/wps-open-review') {
            if (isRemoved(id) || !opts.store.getProfile(id)) throw new Error('此环境尚未成功接收到本机，不能打开；可移除不需要的测试记录');
            const existing = opts.store.getLaunch(id);
            const target = existing ? [] : reviewUrl(id);
            // Only this explicit user action opens a single website. Background restore stays blank.
            if (!existing) await opts.launcher.start(id, target, {headless:false,autoNavigate:!!target.length,startupUrlsAsFallback:true});
            const launch = opts.store.getLaunch(id);
            if (!launch) throw new Error('账号窗口未能保持打开，请重试');
            const guideBase = url.port ? `http://127.0.0.1:${url.port}` : "http://127.0.0.1";
            const guideUrl = new URL('/local/wps-review', guideBase);
            guideUrl.searchParams.set('profileId',id);
            guideUrl.searchParams.set('startedAt',String(launch.startedAt));
            guideUrl.searchParams.set('debugPort',String(launch.debugPort));
            await exclusive(id, () => opts.launcher.bringToFront(id, body.guide === true || body.view === 'website'
              ? {url:guideUrl.href,view:body.view === 'website'?'website':'guide'} : undefined));
            return json({ok:true,profileId:id,name:opts.store.getProfile(id)!.name,
              generation:{debugPort:launch.debugPort,startedAt:launch.startedAt},
              message:existing?'已切换到账号窗口，请检查是否显示本人账号':target.length?'已打开账号网站，请检查是否显示本人账号':'已打开账号窗口；此环境尚无网站记录，请在窗口内打开要登录的网站'});
          }
          if (body.confirmed !== true) throw new Error('请先确认移除或恢复此环境');
          await exclusive(id, async () => {
            if (opts.launcher.profileDeletionBlocked(id)) throw new Error('此环境仍在运行，请先关闭账号窗口再移除或恢复');
            if (url.pathname === '/local/wps-remove') {
              if (isRemoved(id)) return;
              const profile = opts.store.getProfile(id);
              if (!profile && !config.profileIds.includes(id)) throw new Error('没有找到此环境');
              removed[id] = {name:profile?.name || id,removedAt:new Date().toISOString()};
              writeJson(removedPath,removed);
              try { if (profile && !opts.store.trashProfile(id)) throw new Error('未能移到回收站'); }
              catch(error) { delete removed[id];writeJson(removedPath,removed);throw error; }
              for(let i=config.profileIds.length-1;i>=0;i--)if(config.profileIds[i]===id)config.profileIds.splice(i,1);
              writeJson(configPath,config);
            } else {
              if (!isRemoved(id)) throw new Error('此环境不在已移除列表');
              if (opts.store.isTrashed(id) && !opts.store.restoreProfile(id)) throw new Error('恢复失败');
              delete removed[id];writeJson(removedPath,removed);
              if(!config.profileIds.includes(id))config.profileIds.push(id);
              writeJson(configPath,config);
              if(opts.store.getProfile(id))sync?.protect(id,'已恢复环境；请打开检查登录后再保存云端');
            }
          });
          return json(status());
        }
        if (url.pathname === "/local/wps-config") {
          if (polling || operations.size || config.profileIds.some((id: string) => opts.launcher.profileDeletionBlocked(id))) throw new Error("请先关闭同步环境，再修改配置");
          await sync?.drain();
          let endpoint = body.endpoint, token = body.token, password = body.password;
          if (body.reuseTrial === true) {
            const trialRoot = process.env.WPS_TRIAL_ROOT || join(opts.root, "wps-multitable-trial");
            endpoint = readJson(join(trialRoot, "config.json"), {}).webhook;
            token = await credential("read", join(trialRoot, "credential.dpapi"));
            password ||= secrets?.password || randomBytes(32).toString("base64url");
          }
          if (body.connection) {
            const connection = await decryptTransfer(body.connection, body.password);
            if (connection.protocol !== "account-browser-wps-connection-v1") throw new Error("不是账号同步连接文件");
            ({ endpoint, token, password } = connection); body.profileIds = connection.profileIds; body.storage = connection.storage || "chunks"; body.autoDiscover = connection.autoDiscover ?? body.storage === 'cell';
          }
          endpoint = validateWpsEndpoint(endpoint || config.endpoint);
          token ||= secrets?.token; password ||= secrets?.password;
          if (typeof token !== "string" || !token.trim() || token.length > 4096 || /[\r\n]/.test(token) || typeof password !== "string" || password.length < 12 || password.length > 1024) throw new Error("请填写有效授权和至少十二个字符的同步口令");
          const storage = ["cell", "attachment", "chunks"].includes(body.storage) ? body.storage : config.storage || "chunks";
          const discoverEnabled = storage === 'cell' && (body.autoDiscover ?? config.autoDiscover) !== false;
          if (!Array.isArray(body.profileIds) || (!body.profileIds.length && !discoverEnabled) || body.profileIds.some((id: any) => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id))) throw new Error("请选择需要同步的账号环境");
          const newSecrets = { ...secrets, token, password };
          await credential("store", secretPath, JSON.stringify(newSecrets));
          config = { ...config, enabled: body.enabled !== false, endpoint, storage, device: hostname(), profileIds: [...new Set(body.profileIds)], autoDiscover:discoverEnabled };
          secrets = newSecrets; statePath = stateFile(storage); state = readJson(statePath, {}); writeJson(configPath, config); rebuild();
          return json(status());
        }
        if (url.pathname === "/local/wps-sync-now") { await tick(); return json(status()); }
        if (['/local/wps-handoff','/local/wps-lock','/local/wps-protect','/local/wps-restore-confirmed','/local/wps-receive'].includes(url.pathname)) {
          enrollLocal();
          const id=body.profileId;
          if (isRemoved(id) || !sync?.enabled(id)) throw new Error('此环境未开启同步或已移除');
          await exclusive(id,async()=>{
            if (url.pathname === '/local/wps-protect') {
              sync!.protect(id,'你已标记登录异常；暂停上传和覆盖，保留本机数据及确认可用备份'); return;
            }
            if (url.pathname === '/local/wps-receive') {
              if (body.confirmed !== true || opts.launcher.profileDeletionBlocked(id)) throw new Error('请先关闭本机环境，再接收另一台电脑的交接');
              await sync!.pull(id,true); return;
            }
            if (url.pathname === '/local/wps-restore-confirmed') { await sync!.restoreConfirmed(id); return; }
            if(url.pathname==='/local/wps-lock' && config.storage!=='cell')throw new Error('锁定版本需要使用账号单格同步');
            if (body.confirmed !== true) throw new Error('请点击保存到云端，确认保存本机账号数据');
            const launch=opts.store.getLaunch(id);
            if (body.reviewGeneration && (!launch || body.reviewGeneration.debugPort !== launch.debugPort || body.reviewGeneration.startedAt !== launch.startedAt))
              throw new Error('账号窗口状态已变化，请按列表中的当前状态重新点击保存');
            if (body.source === 'saved' && opts.launcher.profileDeletionBlocked(id))
              throw new Error('账号窗口已打开，请点击“关闭并保存到云端”保存最新状态');
            if (!launch) {
              if (opts.launcher.profileDeletionBlocked(id)) throw new Error('账号窗口正在启动或关闭，请稍后保存');
              const snapshot=opts.store.getSessionSnapshotStatus(id);
              if (snapshot.restorePending || snapshot.source !== 'capture') throw new Error('本机还没有使用后保存的数据；云端接收的版本无需重复上传');
              if (snapshot.status !== 'saved' || snapshot.lastCapture?.status !== 'saved' || state[id]?.localCaptureRequired)
                throw new Error('本机没有完整保存的账号数据，未上传；请查看环境状态');
            }
            const startupPage=await selectedStartupPage(id);
            sync!.protect(id,'正在采集并核对交接数据');
            if (launch) {
              if (!await capture(id)) throw new Error(state[id]?.status || '未能读取最新窗口数据，未关闭浏览器；请重试');
              if (!await originalStop(id,launch)) throw new Error('浏览器尚未完全关闭，未上传');
            }
            if (!await closedReady(id)) throw new Error(state[id]?.status || '关闭后的数据核对未通过');
            await saveStartupPage(id,startupPage);
            await syncBookmarks(true);
            await sync!.confirm(id);
            await sync!.publish(id,url.pathname==='/local/wps-lock');
          });
          return json(status());
        }
        if (url.pathname === "/local/wps-publish") {
          if (isRemoved(body.profileId) || !sync?.enabled(body.profileId)) throw new Error("此环境未开启同步或已移除");
          if (opts.launcher.profileDeletionBlocked(body.profileId)) throw new Error("请先关闭环境，或等待使用中自动保存");
          await exclusive(body.profileId,async()=>{
            if (!await closedReady(body.profileId)) throw new Error(state[body.profileId]?.status || '本机保存核对未通过');
            await sync!.publish(body.profileId);
          }); return json(status());
        }
        if (url.pathname === "/local/wps-connection-export") {
          if (!secrets || !config.enabled) throw new Error("请先接入同步");
          const encrypted = await encryptTransfer({ protocol: "account-browser-wps-connection-v1", endpoint: config.endpoint, profileIds: autoDiscover()?[]:config.profileIds, autoDiscover:autoDiscover(), storage: config.storage || "chunks", ...secrets }, body.password);
          return new Response(JSON.stringify(encrypted), { headers: { ...headers, "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="account-sync-connection.abpack"' } });
        }
        return json({ error: "操作不存在" }, 404);
      } catch (error) { return json({ error: error instanceof Error ? error.message : "同步操作失败" }, 400); }
    },
  };
}
