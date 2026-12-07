import { randomBytes, createCipheriv, createDecipheriv, scrypt } from "node:crypto";
import type { PortableProfile } from "./contracts/cloud-v1.ts";
import { decodePortableProfile } from "./portable-profile.ts";

export const MAX_TRANSFER_BYTES = 128 * 1024 * 1024;
const FORMAT = "account-browser-encrypted-v1";
const AAD = Buffer.from(FORMAT);

async function keyFor(password: string, salt: Buffer): Promise<Buffer> {
  if (typeof password !== "string" || password.length < 12 || password.length > 1024) {
    throw new Error("迁移密码需要 12 至 1024 个字符");
  }
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function encryptTransfer(payload: unknown, password: string) {
  const plain = Buffer.from(JSON.stringify(payload));
  if (plain.length > MAX_TRANSFER_BYTES) throw new Error("迁移包过大，请分批导出");
  const salt = randomBytes(16), iv = randomBytes(12);
  const key = await keyFor(password, salt);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(AAD);
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    return { format: FORMAT, salt: salt.toString("base64"), iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") };
  } finally { key.fill(0); plain.fill(0); }
}

export async function decryptTransfer(sealed: any, password: string): Promise<any> {
  if (sealed?.format !== FORMAT || typeof sealed.ciphertext !== "string" || sealed.ciphertext.length > MAX_TRANSFER_BYTES * 1.4) {
    throw new Error("不是支持的加密迁移包，或文件过大");
  }
  const salt = Buffer.from(String(sealed.salt), "base64");
  const iv = Buffer.from(String(sealed.iv), "base64");
  const tag = Buffer.from(String(sealed.tag), "base64");
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) throw new Error("迁移包格式错误");
  const key = await keyFor(password, salt);
  let plain: Buffer | undefined;
  try {
    const cipher = createDecipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(AAD); cipher.setAuthTag(tag);
    plain = Buffer.concat([cipher.update(Buffer.from(sealed.ciphertext, "base64")), cipher.final()]);
    return JSON.parse(plain.toString("utf8"));
  } catch { throw new Error("密码不正确，或迁移包已经损坏"); }
  finally { key.fill(0); plain?.fill(0); }
}

export function safeExtensionPath(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 220 || /[\\:\x00-\x1f]/.test(value)) throw new Error("扩展文件路径不安全");
  const parts = value.split("/");
  if (parts.some(p => !p || p === "." || p === ".." || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p))) {
    throw new Error("扩展文件路径不安全");
  }
  return value;
}

export function validateTransfer(payload: any) {
  if (payload?.version !== 1 || !Array.isArray(payload.profiles) || !payload.profiles.length || payload.profiles.length > 200 || !Array.isArray(payload.extensions)) {
    throw new Error("迁移内容格式错误");
  }
  const profiles = (payload.profiles as PortableProfile[]).map(decodePortableProfile);
  if (new Set(profiles.map((p: any) => p.profile.id)).size !== profiles.length) throw new Error("迁移包包含重复环境编号");
  const seen = new Set<string>();
  let totalBytes = 0, fileCount = 0;
  for (const ext of payload.extensions) {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(ext?.id) || seen.has(ext.id) || typeof ext.name !== "string" || !Array.isArray(ext.files)) throw new Error("扩展信息格式错误");
    seen.add(ext.id);
    const names = new Set<string>();
    for (const file of ext.files) {
      const path = safeExtensionPath(file.path).toLowerCase();
      if (names.has(path) || typeof file.base64 !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.base64)) throw new Error("扩展文件格式错误");
      names.add(path); totalBytes += Buffer.byteLength(file.base64, "base64");
      if (++fileCount > 10000 || totalBytes > MAX_TRANSFER_BYTES) throw new Error("扩展文件过多或过大");
    }
    if (!names.has("manifest.json")) throw new Error("扩展缺少安装清单");
  }
  for (const { profile } of profiles) {
    if (profile.engine === "firefox") throw new Error("此版本只安装了谷歌系浏览器内核");
    if (profile.extensions?.some((id: string) => !seen.has(id))) throw new Error("迁移包缺少已分配的扩展");
  }
  return { profiles, extensions: payload.extensions as Array<{ id: string; name: string; files: Array<{ path: string; base64: string }> }> };
}
