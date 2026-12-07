import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const FORMAT = "account-browser-local-cred-v1";

function ensureKey(dir: string): Buffer {
  const keyPath = join(dir, ".wps-credential.key");
  if (existsSync(keyPath)) {
    const raw = readFileSync(keyPath);
    if (raw.length === 32) return raw;
    throw new Error("本机授权密钥格式不正确");
  }
  const key = randomBytes(32);
  const tmp = keyPath + ".tmp";
  writeFileSync(tmp, key, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, keyPath);
  return key;
}

export async function storeCredential(filePath: string, plain: string): Promise<void> {
  if (!plain || !plain.trim()) throw new Error("授权内容为空");
  if (process.platform === "win32") {
    const child = Bun.spawn(
      ["pwsh.exe", "-NoLogo", "-NoProfile", "-File", join(import.meta.dir, "wps-sync-credential.ps1"), "-Action", "store", "-Path", filePath],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true },
    );
    child.stdin.write(plain);
    child.stdin.end();
    await new Response(child.stdout).text();
    await new Response(child.stderr).text();
    if (await child.exited !== 0) throw new Error("无法在本机保护连接授权");
    return;
  }
  const key = ensureKey(dirname(filePath));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(FORMAT));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plain, "utf8")), cipher.final()]);
  const payload = JSON.stringify({
    format: FORMAT,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  });
  const tmp = filePath + ".tmp";
  writeFileSync(tmp, payload, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, filePath);
}

export async function readCredential(filePath: string): Promise<string> {
  if (process.platform === "win32") {
    const child = Bun.spawn(
      ["pwsh.exe", "-NoLogo", "-NoProfile", "-File", join(import.meta.dir, "wps-sync-credential.ps1"), "-Action", "read", "-Path", filePath],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true },
    );
    const out = await new Response(child.stdout).text();
    if (await child.exited !== 0) throw new Error("无法读取本机已有的云端授权");
    return out;
  }
  const key = ensureKey(dirname(filePath));
  const sealed = JSON.parse(readFileSync(filePath, "utf8"));
  if (sealed?.format !== FORMAT) throw new Error("本机授权保护格式不匹配");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
  decipher.setAAD(Buffer.from(FORMAT));
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "base64")), decipher.final()]);
  return plain.toString("utf8");
}
