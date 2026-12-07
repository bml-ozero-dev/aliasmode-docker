import { gzipSync, gunzipSync } from "node:zlib";
import { encryptTransfer, decryptTransfer } from "./local-transfer.ts";
import { validateWpsEndpoint, type RemoteRecord } from "./wps-session-sync.ts";

const PROTOCOL = "account-browser-wps-attachment-v2";
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_BYTES = 4 * Math.ceil(MAX_FILE_BYTES / 3);
const MAX_CONTENT_BYTES = 16 * 1024 * 1024;

export function encodePlainAttachment(payload: unknown): string {
  const plain=Buffer.from(JSON.stringify({format:'account-browser-plain-v1',payload}));
  if(plain.length>MAX_CONTENT_BYTES)throw new Error('环境内容超过附件容量，本机数据已保留');
  try{return gzipSync(plain).toString('base64');}finally{plain.fill(0);}
}

export async function encodeAttachment(payload: unknown, password: string): Promise<string> {
  const plain = Buffer.from(JSON.stringify(payload));
  if (plain.length > MAX_CONTENT_BYTES) throw new Error("环境内容超过附件试用容量，本机数据已保留");
  const compressed = gzipSync(plain); plain.fill(0);
  const sealed = await encryptTransfer({ format: "account-browser-compressed-v1", data: compressed.toString("base64") }, password);
  compressed.fill(0);
  const file = gzipSync(Buffer.from(JSON.stringify(sealed)));
  if (file.length > MAX_FILE_BYTES) throw new Error("压缩加密附件超过两兆字节，本机数据已保留");
  return file.toString("base64");
}

export async function decodeSessionTransfer(packed: string, password: string): Promise<any> {
  const sealed = JSON.parse(gunzipSync(Buffer.from(packed, "base64"), {maxOutputLength: MAX_CONTENT_BYTES}).toString());
  if(sealed?.format==='account-browser-plain-v1')return sealed.payload;
  const payload = await decryptTransfer(sealed, password);
  if (payload?.format !== "account-browser-compressed-v1") return payload;
  if (typeof payload.data !== "string" || payload.data.length > MAX_FILE_BYTES * 2) throw new Error("压缩附件格式不正确");
  const plain = gunzipSync(Buffer.from(payload.data, "base64"), {maxOutputLength: MAX_CONTENT_BYTES});
  try { return JSON.parse(plain.toString()); } finally { plain.fill(0); }
}

export function attachmentUrl(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("附件地址格式不正确"); }
  const roots = ["kdocs.cn", "wps.cn", "wpscdn.cn", "wpscdn.com", "kingsoft.com", "ksyun.com", "kdocscloud.com"];
  if (url.protocol !== "https:" || url.port || url.username || url.password ||
    !roots.some(root => url.hostname === root || url.hostname.endsWith("." + root))) throw new Error("附件地址不属于金山文件服务");
  return url.href;
}

export class WpsAttachmentClient {
  readonly storage = "attachment";
  private endpoint: string;
  constructor(endpoint: string, private token: string, private fetcher: typeof fetch = fetch) { this.endpoint = validateWpsEndpoint(endpoint); }
  async call(action: "read" | "save", profileId: string, extra: any = {}): Promise<RemoteRecord> {
    const args: any = {protocol:PROTOCOL,action,profileId};
    if (action === "save") {
      const packed = extra.chunks.join("");
      if (packed.length > MAX_TEXT_BYTES) throw new Error("压缩加密附件超过接收容量");
      Object.assign(args, {version:extra.version,baseVersion:extra.baseVersion,device:extra.device,name:extra.name || profileId,
        fileFormat:"text-base64-v1",fileBase64:Buffer.from(packed,"utf8").toString("base64")});
    }
    let response: Response;
    try { response = await this.fetcher(this.endpoint, {method:"POST",redirect:"error",signal:AbortSignal.timeout(action === "save" ? 60000 : 30000),
      headers:{"Content-Type":"application/json","AirScript-Token":this.token},body:JSON.stringify({Context:{argv:args}})}); }
    catch { throw new Error("云端附件连接失败或超时，本机数据已保留"); }
    if (!response.ok) throw new Error(`云端附件请求失败，状态码 ${response.status}`);
    const envelope: any = await response.json();
    let result = envelope?.data?.result;
    if (typeof result === "string") { try { result = JSON.parse(result); } catch { result = null; } }
    if (envelope.status !== "finished" || result?.protocol !== PROTOCOL) throw new Error("云端尚未安装附件同步脚本");
    if (!result.ok) {
      const messages: Record<string,string> = {conflict:"云端版本已变化，已阻止附件覆盖",upload:"金山脚本未能上传附件",read:"无法读取附件下载地址",write:"附件记录写入失败",isolation:"附件环境记录不唯一",format:"附件请求格式不正确",sheet:"无法创建附件数据表"};
      throw new Error(messages[result.code] || "云端附件脚本执行失败");
    }
    const r = result.record;
    if (!r || r.profileId !== profileId || typeof r.version !== "string" || !r.version || typeof r.device !== "string" || typeof r.savedAt !== "string") throw new Error("云端附件记录不完整");
    if (r.version === "0") return {...r,chunks:[]};
    const textFile = r.attachment?.fileName === `${profileId}-${r.version}.txt`;
    if (!r.attachment || (!textFile && r.attachment.fileName !== `${profileId}-${r.version}.abpack`)) throw new Error("附件与环境版本不匹配");
    const maxBytes = textFile ? MAX_TEXT_BYTES : MAX_FILE_BYTES;
    let url = attachmentUrl(r.attachment.url), downloaded: Response | undefined;
    for (let redirect = 0; redirect < 4; redirect++) {
      // The script authorization never accompanies file downloads.
      downloaded = await this.fetcher(url, {redirect:"manual",signal:AbortSignal.timeout(30000)});
      if (downloaded.status >= 300 && downloaded.status < 400) {
        const next = downloaded.headers.get("location"); if (!next) throw new Error("附件下载跳转不完整");
        url = attachmentUrl(new URL(next, url).href); continue;
      }
      break;
    }
    if (!downloaded?.ok || !downloaded.body) throw new Error("附件下载失败，本机数据已保留");
    if (Number(downloaded.headers.get("content-length")) > maxBytes) throw new Error("附件超过接收容量");
    const reader = downloaded.body.getReader(), parts: Uint8Array[] = []; let bytes = 0;
    for (;;) {
      const item = await reader.read(); if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > maxBytes) { await reader.cancel(); throw new Error("附件超过接收容量"); }
      parts.push(item.value);
    }
    if (!bytes || (Number(r.attachment.size) > 0 && Number(r.attachment.size) !== bytes)) throw new Error("附件下载不完整");
    const packed = Buffer.concat(parts).toString(textFile ? "utf8" : "base64");
    if (textFile && (packed.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(packed))) throw new Error("文本附件内容不完整");
    return {profileId:r.profileId,version:r.version,device:r.device,savedAt:r.savedAt,chunks:packed.match(/.{1,1800}/g)!};
  }
}
