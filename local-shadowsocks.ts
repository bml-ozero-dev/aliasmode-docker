import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createServer, createConnection, isIP } from "node:net";

export interface ShadowsocksSpec { method: string; password: string; server: string; serverPort: number; name: string }
export interface ShadowsocksNode extends ShadowsocksSpec { id: string; localPort: number; localPassword: string; upstream?: ShadowsocksSpec }
const METHODS = new Set(["aes-128-gcm", "aes-192-gcm", "aes-256-gcm", "chacha20-ietf-poly1305", "xchacha20-ietf-poly1305", "2022-blake3-aes-128-gcm", "2022-blake3-aes-256-gcm", "2022-blake3-chacha20-poly1305"]);

function decodeBase64(value: string): string {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value) || value.replace(/=+$/, "").length % 4 === 1) throw new Error("代理链接编码无效");
  const bytes = Buffer.from(value, "base64url");
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("代理链接编码无效"); }
}

export function parseShadowsocks(input: unknown): ShadowsocksSpec {
  if (typeof input !== "string" || input.length > 16384 || !input.trim().startsWith("ss://")) throw new Error("请粘贴以 ss://（加密代理协议）开头的链接");
  const raw = input.trim().slice(5), marker = raw.indexOf("#");
  let body = marker < 0 ? raw : raw.slice(0, marker), name = "加密代理";
  try { if (marker >= 0) name = decodeURIComponent(raw.slice(marker + 1)).replace(/[\x00-\x1f\x7f]/g, "").slice(0, 160) || name; }
  catch { throw new Error("节点名称编码无效"); }
  if (body.includes("?")) throw new Error("此入口暂不支持附带混淆插件的代理链接");
  if (!body.includes("@")) body = decodeBase64(body.replace(/\/$/, ""));
  const at = body.lastIndexOf("@");
  if (at < 1) throw new Error("代理链接缺少服务器地址");
  let userinfo = body.slice(0, at);
  if (!userinfo.includes(":")) userinfo = decodeBase64(userinfo);
  else { try { userinfo = decodeURIComponent(userinfo); } catch { throw new Error("代理凭据编码无效"); } }
  const colon = userinfo.indexOf(":");
  const method = userinfo.slice(0, colon), password = userinfo.slice(colon + 1);
  if (colon < 1 || !METHODS.has(method) || !password || /[\x00\r\n]/.test(password)) throw new Error("代理加密方式或密码格式不支持");
  let address: URL;
  try { address = new URL("tcp://" + body.slice(at + 1)); } catch { throw new Error("服务器地址或端口格式不正确"); }
  const server = address.hostname.replace(/^\[|\]$/g, ""), serverPort = Number(address.port);
  if (!server || /[\s\\/%]/.test(server) || (!isIP(server) && !/^[a-zA-Z0-9.-]+$/.test(server)) || !Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535 || address.username || address.password || address.search || address.hash || (address.pathname && address.pathname !== "/")) throw new Error("服务器地址或端口格式不正确");
  return { method, password, server, serverPort, name };
}

export function singBoxConfig(node: ShadowsocksNode) {
  return {
    log: { disabled: true },
    dns: { servers: [{ type: "local", tag: "local-dns" }] },
    inbounds: [{ type: "mixed", tag: "browser-in", listen: "127.0.0.1", listen_port: node.localPort,
      set_system_proxy: false, users: [{ username: "account-browser", password: node.localPassword }] }],
    // sing-box's native detour carries the final exit through the front hop.
    // No selector or direct fallback: losing either hop must fail the request.
    outbounds: [{ type: "shadowsocks", tag: "encrypted-out", server: node.server, server_port: node.serverPort,
      method: node.method, password: node.password,
      ...(node.upstream ? { detour: "front-hop" } : { domain_resolver: "local-dns", connect_timeout: "10s" }) },
      ...(node.upstream ? [{ type: "shadowsocks", tag: "front-hop", server: node.upstream.server,
        server_port: node.upstream.serverPort, method: node.upstream.method, password: node.upstream.password,
        domain_resolver: "local-dns", connect_timeout: "10s" }] : [])],
    route: { final: "encrypted-out" },
  };
}

function available(port: number): Promise<boolean> {
  return new Promise(resolve => { const s = createServer(); s.once("error", () => resolve(false)); s.listen(port, "127.0.0.1", () => s.close(() => resolve(true))); });
}
function listening(port: number): Promise<boolean> {
  return new Promise(resolve => { const s = createConnection({ host: "127.0.0.1", port }); const done = (value: boolean) => { s.destroy(); resolve(value); }; s.once("connect", () => done(true)); s.once("error", () => done(false)); s.setTimeout(250, () => done(false)); });
}

export class ShadowsocksBridge {
  private nodes: ShadowsocksNode[];
  private children = new Map<string, ReturnType<typeof Bun.spawn>>();
  private importing: Promise<unknown> = Promise.resolve();
  private root: string;
  constructor(dataRoot: string, private log: (message: string) => void) {
    this.root = join(dataRoot, "shadowsocks"); mkdirSync(this.root, { recursive: true });
    const saved = join(this.root, "nodes.json");
    this.nodes = existsSync(saved) ? JSON.parse(readFileSync(saved, "utf8")) : [];
  }
  list() { return this.nodes.map(n => ({ id: n.id, name: n.name, port: n.localPort, running: this.children.get(n.id)?.exitCode === null })); }
  proxy(node: ShadowsocksNode) { return { type: "http" as const, host: "127.0.0.1", port: String(node.localPort), user: "account-browser", pass: node.localPassword }; }
  async startAll() { try { for (const node of this.nodes) await this.start(node); } catch (error) { await this.stopAll(); throw error; } }
  async importLink(uri: unknown): Promise<ShadowsocksNode> {
    const pending = this.importing.then(async () => {
      const spec = parseShadowsocks(uri);
      const existing = this.nodes.find(n => n.server === spec.server && n.serverPort === spec.serverPort && n.method === spec.method && n.password === spec.password);
      if (existing) { await this.start(existing); return existing; }
      let port = 50410;
      while (port < 50510 && (this.nodes.some(n => n.localPort === port) || !await available(port))) port++;
      if (port >= 50510) throw new Error("没有可用的本地代理端口");
      const node: ShadowsocksNode = { ...spec, id: randomUUID(), localPort: port, localPassword: randomBytes(24).toString("hex") };
      await this.start(node);
      try {
        const temp = join(this.root, "nodes.json.tmp");
        writeFileSync(temp, JSON.stringify([...this.nodes, node]), { mode: 0o600 });
        renameSync(temp, join(this.root, "nodes.json")); this.nodes.push(node); return node;
      } catch { const child = this.children.get(node.id); child?.kill(); if (child) await child.exited; this.children.delete(node.id); throw new Error("无法保存代理配置"); }
    });
    this.importing = pending.catch(() => {}); return pending;
  }
  private async start(node: ShadowsocksNode) {
    if (this.children.get(node.id)?.exitCode === null) return;
    if (!await available(node.localPort)) throw new Error(`本地端口 ${node.localPort} 已被占用，代理未启动`);
    const path = join(this.root, `${node.id}.json`);
    writeFileSync(path, JSON.stringify(singBoxConfig(node)), { mode: 0o600 });
    const singBoxBin = process.platform === "win32"
      ? join(import.meta.dir, "runtime/sing-box-1.14.2-windows-amd64/sing-box.exe")
      : (existsSync(join(import.meta.dir, "runtime/sing-box")) ? join(import.meta.dir, "runtime/sing-box") : "sing-box");
    const child = Bun.spawn([singBoxBin, "run", "-c", path], { stdout: "ignore", stderr: "ignore", windowsHide: true });
    this.children.set(node.id, child);
    for (let i = 0; i < 40; i++) {
      if (child.exitCode !== null) break;
      if (await listening(node.localPort)) { this.log(`加密代理转接已就绪：本机端口 ${node.localPort}`); return; }
      await Bun.sleep(100);
    }
    child.kill(); await child.exited; this.children.delete(node.id);
    throw new Error(`代理内核未就绪，端口 ${node.localPort}`);
  }
  async stopAll() {
    await this.importing;
    for (const child of this.children.values()) { if (child.exitCode === null) child.kill(); }
    await Promise.all([...this.children.values()].map(child => child.exited));
    this.children.clear(); this.log("本地加密代理转接已停止");
  }
  killOnExit() { for (const child of this.children.values()) { if (child.exitCode === null) child.kill(); } }
}
