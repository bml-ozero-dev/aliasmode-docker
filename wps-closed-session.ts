import { Database } from 'bun:sqlite';
import { createDecipheriv, createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const loginNames = new Set(['web_session','id_token','auth_token','sessionid','sessionid_ss','c_user','li_at','reddit_session']);
export type ClosedSessionCheck = { ok: boolean; reason?: string };
// Only inspect a closed profile. Never launch a browser or modify its cookie database.
export async function checkClosedSession(profileDir: string, bundle: string | null,
  unwrap?: (encrypted: Buffer) => Promise<Buffer>): Promise<ClosedSessionCheck> {
  const path = join(profileDir, 'Default', 'Network', 'Cookies');
  if (!existsSync(path)) return { ok: !bundle, reason:'找不到关闭后的凭证文件，已暂停交接并保留会话快照' };
  let key: Buffer | undefined;
  try {
    const db = new Database(path, { readonly: true });
    let rows: any[];
    try { rows = db.query('SELECT host_key,name,path,value,encrypted_value FROM cookies').all(); }
    finally { db.close(); }
    const captured = (JSON.parse(bundle || '{"cookies":[]}').cookies || []).filter((c: any) => loginNames.has(c.name));
    const native = rows.filter(c => loginNames.has(c.name));
    const expected = new Map(captured.map((c:any) => [JSON.stringify([c.domain,c.path || '/',c.name]),c.value]));
    const actual = new Map<string,string>();
    for (const c of native) {
      let value = c.value as string;
      const encrypted = Buffer.from(c.encrypted_value || []);
      if (!value && encrypted.length) {
        if (!['v10','v11'].includes(encrypted.subarray(0,3).toString())) throw new Error('unsupported protected cookie');
        if (!key) {
          const state = JSON.parse(readFileSync(join(profileDir,'Local State'),'utf8'));
          const wrapped = Buffer.from(state.os_crypt?.encrypted_key || '', 'base64');
          if (wrapped.subarray(0,5).toString() !== 'DPAPI') throw new Error('unsupported key');
          if (unwrap) key = await unwrap(wrapped.subarray(5));
          else {
            const child = Bun.spawn(['pwsh.exe','-NoProfile','-Command',
              "$ErrorActionPreference='Stop';$v=[Console]::In.ReadToEnd();$k=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($v),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Out.Write([Convert]::ToBase64String($k))"],
              { stdin:'pipe',stdout:'pipe',stderr:'pipe',windowsHide:true });
            child.stdin.write(wrapped.subarray(5).toString('base64')); child.stdin.end();
            const output = await new Response(child.stdout).text();
            if (await child.exited !== 0) throw new Error('key unavailable');
            key = Buffer.from(output.trim(),'base64');
          }
        }
        const decipher = createDecipheriv('aes-256-gcm',key,encrypted.subarray(3,15));
        decipher.setAuthTag(encrypted.subarray(-16));
        let plain = Buffer.concat([decipher.update(encrypted.subarray(15,-16)),decipher.final()]);
        if (plain.subarray(0,32).equals(createHash('sha256').update(c.host_key).digest())) plain = plain.subarray(32);
        value = plain.toString('utf8');
      }
      actual.set(JSON.stringify([c.host_key,c.path || '/',c.name]), value);
    }
    if (actual.size !== expected.size || [...actual].some(([k,v]) => expected.get(k) !== v))
      return { ok:false, reason:'关闭后的登录凭证与已保存快照不同，已暂停交接。请打开本机环境确认账号，再点击“确认登录正常并保存交接”。' };
    return { ok:true };
  } catch {
    return { ok:false, reason:'无法核对关闭后的登录凭证，已暂停交接并保留本机数据。请打开本机环境确认账号后再保存交接。' };
  } finally { key?.fill(0); }
}
