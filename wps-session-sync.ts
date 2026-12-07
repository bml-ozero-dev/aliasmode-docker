import { createHash, randomUUID } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { encryptTransfer, decryptTransfer, validateTransfer, safeExtensionPath } from "./local-transfer.ts";
import { encodePortableProfile } from "./portable-profile.ts";
import type { ProfileStore } from "./store.ts";
import { encodeAttachment, encodePlainAttachment, decodeSessionTransfer } from "./wps-attachment-sync.ts";

export const WPS_SYNC_PROTOCOL = "account-browser-wps-v1";
export const WPS_CHUNK_SIZE = 1800;
const MAX_CHUNKS = 256;
export type RemoteRecord = { profileId: string; version: string; chunks: string[]; device: string; savedAt: string; locked?: boolean; lockSupported?: boolean; unchanged?: boolean };
type SessionClient = { storage?: string; call(action: "read" | "save", profileId: string, extra?: any): Promise<RemoteRecord> };
type SyncEntry = { version?: string; hash?: string; pending?: boolean; uploadedHash?: string; lastSaved?: string; cloudSavedAt?: string; lastPulled?: string; lastCheckedAt?: string; status?: string;
  reviewRequired?: boolean; localCaptureRequired?: boolean; confirmedAt?: string; guardVersion?: number; locked?: boolean };
export type SyncState = Record<string, SyncEntry>;
export function validateWpsEndpoint(value: string): string {
  let u: URL;
  try { u = new URL(value); } catch { throw new Error("脚本地址格式不正确"); }
  if (u.protocol !== "https:" || !["www.kdocs.cn", "kdocs.cn"].includes(u.hostname) || u.port || u.username || u.password || u.search || u.hash ||
      !/^\/api\/v3\/ide\/file\/[\w-]+\/script\/[\w-]+\/sync_task$/.test(u.pathname)) throw new Error("请使用金山文档的同步执行脚本地址");
  return u.href;
}
export class WpsSessionClient {
  private endpoint: string;
  constructor(endpoint: string, private token: string, private fetcher: typeof fetch = fetch) { this.endpoint = validateWpsEndpoint(endpoint); }
  async call(action: "read" | "save", profileId: string, extra: any = {}): Promise<RemoteRecord> {
    let response: Response;
    try { response = await this.fetcher(this.endpoint, { method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/json", "AirScript-Token": this.token },
      body: JSON.stringify({ Context: { argv: { protocol: WPS_SYNC_PROTOCOL, action, profileId, ...extra } } }) }); }
    catch { throw new Error("云端连接失败或超时，本机数据已保留"); }
    if (!response.ok) throw new Error(`云端请求失败，状态码 ${response.status}`);
    let envelope: any;
    try { envelope = await response.json(); } catch { throw new Error("云端返回格式异常"); }
    let r = envelope?.data?.result;
    if (typeof r === "string") { try { r = JSON.parse(r); } catch { r = null; } }
    if (envelope.status !== "finished" || envelope.error || r?.protocol !== WPS_SYNC_PROTOCOL)
      throw new Error("云端尚未安装账号同步脚本，请先更新云端脚本");
    if (!r.ok) {
      if (r.code === "conflict") throw new Error("云端版本已变化，已阻止覆盖；请交接后重新拉取");
      if (r.code === "history") throw new Error("同步历史容量已达到本试用版上限，本机数据已保留");
      throw new Error("云端账号同步脚本未通过检查，本机数据已保留");
    }
    const record = r.record;
    if (!record || record.profileId !== profileId || typeof record.version !== "string" || !record.version ||
        typeof record.device !== "string" || typeof record.savedAt !== "string" || !Array.isArray(record.chunks) ||
        record.chunks.length > MAX_CHUNKS || record.chunks.some((c: unknown) => typeof c !== "string" || !c.length || c.length > WPS_CHUNK_SIZE) ||
        (record.version !== "0" && !record.chunks.length)) throw new Error("云端加密数据不完整，本机数据已保留");
    return record;
  }
}
function extensionFiles(dir: string, prefix = "", budget = { bytes: 0, count: 0 }): Array<{ path: string; base64: string }> {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap(entry => {
    const path = safeExtensionPath(prefix ? `${prefix}/${entry.name}` : entry.name);
    if (entry.isSymbolicLink()) throw new Error("扩展文件不能包含符号链接");
    if (entry.isDirectory()) return extensionFiles(dir, path, budget);
    if (!entry.isFile()) throw new Error("扩展文件格式不支持");
    const data = readFileSync(join(dir, path)); budget.bytes += data.length;
    if (++budget.count > 1000 || budget.bytes > 2 * 1024 * 1024) throw new Error("扩展超过试用版同步容量，请改用加密迁移");
    return [{ path, base64: data.toString("base64") }];
  });
}
export class WpsSessionSync {
  private queues = new Map<string, Promise<any>>();
  private state: SyncState;
  constructor(private opts: { store: ProfileStore; root: string; device: string; password: string; client: SessionClient; profileIds: string[];
    isBusy: (id: string) => boolean; persist: (state: SyncState) => void; state: SyncState; log: (message: string) => void;
    installExtensions?: (extensions: any[]) => void }) { this.state = opts.state; }
  enabled(id: string) { return this.opts.profileIds.includes(id); }
  snapshot() { return this.opts.profileIds.map(id => ({ profileId: id, name: this.opts.store.getProfile(id)?.name || id, ...this.state[id], hasConfirmedBackup: existsSync(this.confirmedPath(id)) })); }
  blocked(id: string) { const s=this.entry(id); return !!(s.reviewRequired || s.localCaptureRequired); }
  protect(id: string, message: string, captureRequired = false) {
    const s=this.entry(id); s.reviewRequired=true; s.localCaptureRequired ||= captureRequired; s.guardVersion=1; s.status=message; this.flush();
  }
  captured(id: string) {
    if(this.entry(id).locked)return;
    const hash=createHash('sha256').update(JSON.stringify(this.payload(id))).digest('hex');
    if (hash !== this.entry(id).hash) { this.entry(id).pending=true; this.flush(); }
  }
  private confirmedPath(id: string) { return join(this.opts.root,'wps-sync-confirmed',`${id}.abpack`); }
  async confirm(id: string) {
    return this.serial(id, async () => {
      const payload=this.payload(id), snapshot=this.opts.store.getSessionSnapshotStatus(id);
      if (snapshot.source !== 'capture' || snapshot.lastCapture?.status !== 'saved') throw new Error('请先打开环境并采集当前登录状态');
      const file=this.confirmedPath(id); mkdirSync(join(this.opts.root,'wps-sync-confirmed'),{recursive:true});
      writeFileSync(file+'.tmp',JSON.stringify(await encryptTransfer(payload,this.opts.password))); renameSync(file+'.tmp',file);
      Object.assign(this.entry(id),{reviewRequired:false,localCaptureRequired:false,confirmedAt:new Date().toISOString(),guardVersion:1,status:'已确认登录正常，已保留可用备份'}); this.flush();
    });
  }
  async restoreConfirmed(id: string) {
    return this.serial(id,async()=>{
      if (this.opts.isBusy(id)) throw new Error('请先关闭环境再恢复备份');
      const decoded=validateTransfer(await decryptTransfer(JSON.parse(readFileSync(this.confirmedPath(id),'utf8')),this.opts.password));
      if(decoded.profiles.length!==1 || decoded.profiles[0]!.profile.id!==id)throw new Error('备份环境编号不匹配');
      if(decoded.extensions.length) {
        if(!this.opts.installExtensions)throw new Error('扩展安装不可用，未恢复备份');
        this.opts.installExtensions(decoded.extensions);
      }
      const p=decoded.profiles[0]!;
      this.opts.store.upsertProfiles([p.profile],new Map([[id,p.sessionBundle]]));
      Object.assign(this.entry(id),{reviewRequired:true,localCaptureRequired:false,pending:false,status:'已恢复确认可用的备份；打开后确认账号，再允许上传'});this.flush();
    });
  }
  private entry(id: string): SyncEntry { return this.state[id] ??= {}; }
  private flush() { this.opts.persist(this.state); }
  private serial<T>(id: string, action: () => Promise<T>): Promise<T> {
    if (!this.enabled(id)) return Promise.reject(new Error("环境未开启同步"));
    const next = (this.queues.get(id) ?? Promise.resolve()).then(action).catch(error => {
      this.entry(id).status = error instanceof Error ? error.message : "同步失败，本机数据已保留";
      this.flush(); this.opts.log(`账号同步 ${id}：${this.entry(id).status}`); throw error;
    });
    this.queues.set(id, next.catch(() => {})); return next;
  }
  private payload(id: string) {
    const store = this.opts.store, profile = store.getProfile(id), snapshot = store.getSessionSnapshotStatus(id);
    if (!profile || snapshot.status !== "saved" || snapshot.lastCapture?.status === "failed" || snapshot.restorePending)
      throw new Error("没有本次可用的登录会话，空状态不会上传");
    const session = store.getSessionBundle(id);
    if (!session) throw new Error("登录会话为空，不会上传");
    const portable = encodePortableProfile(profile, session);
    const extensions = (profile.extensions || []).map(extensionId => {
      const ext = store.getExtension(extensionId);
      if (!ext) throw new Error("所需扩展未安装，已阻止不完整的同步");
      return { id: ext.id, name: ext.name, files: extensionFiles(ext.loadDir) };
    });
    const payload = { version: 1, profiles: [portable], extensions };
    validateTransfer(payload); return payload;
  }
  async publish(id: string, lock = false) {
    return this.serial(id, async () => {
      if (this.blocked(id)) throw new Error('登录尚未确认或本机会话未完整保存，已禁止回传');
      if(this.entry(id).locked && !lock){this.entry(id).status='云端版本已锁定，本机变化不会自动上传';this.flush();return;}
      const payload = this.payload(id), hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex"), local = this.entry(id);
      if (local.hash === hash && !local.pending && !lock) return;
      local.pending = true; this.flush();
      const remote = await this.opts.client.call("read", id);
      if(lock && !remote.lockSupported)throw new Error('云端脚本尚未支持锁定，请先更新脚本；未上传新版本');
      if(remote.locked && !lock){Object.assign(local,{locked:true,pending:false,status:'云端版本已锁定，已阻止自动覆盖；本机数据保留'});this.flush();return;}
      // A previous ambiguous response can be recognized without another write.
      if (local.uploadedHash === hash && remote.device === this.opts.device && remote.chunks.length && (!lock || remote.locked)) {
        const decoded = await decodeSessionTransfer(remote.chunks.join(""), this.opts.password);
        if (createHash("sha256").update(JSON.stringify(decoded)).digest("hex") === hash) {
          Object.assign(local, { version: remote.version, hash, pending: false, locked:!!remote.locked, lastSaved: remote.savedAt, status: remote.locked?'云端版本已锁定，仅主动更新时替换':"自动保存成功" }); this.flush(); return;
        }
      }
      if (remote.version !== (local.version ?? "0")) throw new Error("云端版本已变化，已保留本机数据，未覆盖其他电脑");
      // The private TXT channel uses the user's requested compression-only format.
      const packed = this.opts.client.storage === 'cell' ? encodePlainAttachment(payload) : this.opts.client.storage === 'attachment' ? await encodeAttachment(payload, this.opts.password) :
        gzipSync(Buffer.from(JSON.stringify(await encryptTransfer(payload, this.opts.password)))).toString("base64");
      const chunks = packed.match(new RegExp(`.{1,${WPS_CHUNK_SIZE}}`, "g"))!;
      if (!["attachment","cell"].includes(this.opts.client.storage || '') && chunks.length > MAX_CHUNKS) throw new Error("账号数据超过试用版容量，请改用加密迁移");
      local.pending = true; local.uploadedHash = hash; this.flush();
      const saved = await this.opts.client.call("save", id, { chunks, version: randomUUID(), baseVersion: remote.version, device: this.opts.device, name: this.opts.store.getProfile(id)?.name, lock });
      if (saved.chunks.join("") !== packed) throw new Error("云端保存结果不一致，本机数据已保留");
      const verified = await this.opts.client.call('read',id);
      if(verified.version !== saved.version || verified.chunks.join('') !== packed || (lock && !verified.locked)) throw new Error('云端回读不一致，尚未完成交接；本机数据已保留');
      Object.assign(local, { version: saved.version, hash, pending: false, locked:!!verified.locked, lastSaved: saved.savedAt, status: verified.locked?'云端版本已锁定，仅主动更新时替换':"自动保存成功" });
      this.flush(); this.opts.log(`账号同步 ${id}：自动保存成功`);
    }).catch(error=>{
      // An ambiguous write must never trigger another automatic upload.
      this.entry(id).reviewRequired=true;
      this.entry(id).guardVersion=1;
      this.flush();
      throw error;
    });
  }
  async pull(id: string, receiveConfirmed = false) {
    return this.serial(id, async () => {
      if (this.opts.isBusy(id)) return;
      const local = this.entry(id);
      if (this.blocked(id) && !receiveConfirmed) return;
      if (local.pending && !receiveConfirmed) throw new Error("本机仍有待保存的登录状态，已阻止远端覆盖");
      const canReuse = !receiveConfirmed && !!local.version && local.version !== '0' &&
        !!this.opts.store.getProfile(id) && !!this.opts.store.getSessionBundle(id) && this.opts.store.getSessionSnapshotStatus(id).status === 'saved';
      const remote = await this.opts.client.call("read", id, canReuse ? {knownVersion:local.version} : {});
      if(remote.unchanged && (!canReuse || remote.version!==local.version))throw new Error('云端版本核对不一致，未使用缓存');
      local.lastCheckedAt = new Date().toISOString();
      local.cloudSavedAt = remote.savedAt;
      if (remote.version === "0") { local.version = "0"; local.status = "云端尚无会话，等待本机登录后保存"; this.flush(); return; }
      if (remote.version === local.version && canReuse) { local.locked=!!remote.locked;local.status=remote.unchanged?'云端版本未变化，使用本机数据（未下载附件）':remote.locked?'正在使用云端锁定版本，本机变化不会自动上传':"已是最新版本";this.flush(); return; }
      const payload = await decodeSessionTransfer(remote.chunks.join(""), this.opts.password), decoded = validateTransfer(payload);
      if (decoded.profiles.length !== 1 || decoded.profiles[0]!.profile.id !== id) throw new Error("加密包与账号环境不符，已阻止导入");
      const imported = decoded.profiles[0]!;
      const raw = JSON.parse(imported.sessionBundle);
      if (!raw.cookies.length && !(raw.origins || []).some((o: any) => o.localStorage?.length || o.indexedDB?.length)) throw new Error("远端会话为空，已阻止覆盖");
      if (this.opts.isBusy(id)) throw new Error("环境已打开，稍后再恢复会话");
      if (decoded.extensions.length) {
        if (!this.opts.installExtensions) throw new Error("扩展安装不可用，未导入会话");
        this.opts.installExtensions(decoded.extensions);
      }
      // Retain a full local pre-import copy so a previous login can be recovered.
      const existing = this.opts.store.getProfile(id), oldSession = this.opts.store.getSessionBundle(id);
      if (existing && oldSession) {
        const { writeFileSync, mkdirSync } = await import("node:fs");
        const dir = join(this.opts.root, "wps-sync-backups"); mkdirSync(dir, { recursive: true });
        const oldExtensions = (existing.extensions || []).map(extensionId => {
          const ext = this.opts.store.getExtension(extensionId);
          if (!ext) throw new Error("原环境扩展缺失，已阻止覆盖");
          return { id: ext.id, name: ext.name, files: extensionFiles(ext.loadDir) };
        });
        writeFileSync(join(dir, `${id}-before-import.json`), JSON.stringify(await encryptTransfer({ version: 1, profiles: [encodePortableProfile(existing, oldSession)], extensions: oldExtensions }, this.opts.password)));
      }
      this.opts.store.upsertProfiles([imported.profile], new Map([[id, imported.sessionBundle]]));
      Object.assign(local, { version: remote.version, hash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
        lastPulled: new Date().toISOString(), pending:false, locked:!!remote.locked, reviewRequired:true, localCaptureRequired:false, guardVersion:1, status: remote.locked?'已接收云端锁定版本，本机变化不会自动上传':"已接收环境；请确认登录正常，确认前不会回传或继续覆盖" });
      this.flush(); this.opts.log(`账号同步 ${id}：自动拉取成功`);
    });
  }
  async drain() { await Promise.allSettled([...this.queues.values()]); }
}
