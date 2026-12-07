import { existsSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

type Login = { username: string; password: string };
type Vault = Record<string, Login[]>;

export function loginOrigin(value: unknown): string | null {
  try {
    const url = new URL(String(value));
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
}

/** The existing Windows credential helper uses current-user DPAPI and restricted ACLs. */
async function protect(action: "read" | "store", path: string, value = ""): Promise<string> {
  if (process.platform !== "win32") throw new Error("本机密码保护仅支持 Windows（视窗系统）");
  const child = Bun.spawn(["pwsh.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-File",
    join(import.meta.dir, "wps-sync-credential.ps1"), "-Action", action, "-Path", path],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
  child.stdin.write(value);
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 10000);
  try {
    const [output, , code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error("本机密码保护操作失败");
    return output;
  } finally { clearTimeout(timer); }
}

export class SitePasswords {
  private queues = new Map<string, Promise<unknown>>();

  private async serialized<T>(directory: string, action: (path: string, data: Vault) => Promise<T>): Promise<T> {
    const previous = this.queues.get(directory) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const path = join(directory, ".aliasmode-local-passwords.dpapi");
      const data: Vault = existsSync(path) ? JSON.parse(await protect("read", path)) : {};
      return action(path, data);
    });
    this.queues.set(directory, next);
    try { return await next; }
    finally { if (this.queues.get(directory) === next) this.queues.delete(directory); }
  }

  async save(directory: string, origin: string, login: Login): Promise<void> {
    if (!loginOrigin(origin) || typeof login?.username !== "string" || !login.username.trim() ||
        typeof login.password !== "string" || !login.password || login.username.length > 1024 || login.password.length > 8192) {
      throw new Error("登录字段无效");
    }
    await this.serialized(directory, async (path, data) => {
      // Keep other accounts and the previous password when a failed login is submitted.
      const entries = data[origin] ?? [];
      data[origin] = [{ username: login.username, password: login.password },
        ...entries.filter(item => item.username !== login.username || item.password !== login.password)].slice(0, 50);
      const temporary = path + ".tmp";
      try {
        await protect("store", temporary, JSON.stringify(data));
        renameSync(temporary, path);
      } finally { rmSync(temporary, { force: true }); }
    });
  }

  async load(directory: string, origin: string, username = ""): Promise<Login | null> {
    return this.serialized(directory, async (_path, data) => {
      const entries = data[origin] ?? [];
      if (username) return entries.find(item => item.username === username) ?? null;
      return new Set(entries.map(item => item.username)).size === 1 ? entries[0]! : null;
    });
  }
}
