import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createConnection, createServer, isIP } from "node:net";
import { join } from "node:path";

export type MihomoProxyObject = Record<string, unknown> & {
  name: string;
  type: string;
  server: string;
  port: number;
};

export interface MihomoCustomNode {
  id: string;
  name: string;
  type: string;
  server: string;
  port: number;
  proxy: MihomoProxyObject;
  addedAt: string;
}

export interface MihomoBinding {
  profileId: string;
  target: string; // node/group name, or "__RULE__" to follow Clash rules
  localPort: number;
  localPassword: string;
  updatedAt: string;
}

export interface MihomoPersistedState {
  version: 1;
  subscriptionUrl: string;
  lastSubscriptionAt: string | null;
  defaultProxy: string;
  defaultPort: number | null;
  defaultPassword: string;
  nodes: MihomoCustomNode[];
  bindings: Record<string, MihomoBinding>;
}

export interface MihomoRuntimeProxyInfo {
  name: string;
  type: string;
  now?: string;
  all?: string[];
  alive?: boolean;
  delay?: number | null;
}

export const MIHOMO_RULE_TARGET = "__RULE__";
const PORT_MIN = 50430;
const PORT_MAX = 50630;
const LOCAL_USER = "account-browser";

const SS_METHODS = new Set([
  "aes-128-gcm",
  "aes-192-gcm",
  "aes-256-gcm",
  "chacha20-ietf-poly1305",
  "xchacha20-ietf-poly1305",
  "2022-blake3-aes-128-gcm",
  "2022-blake3-aes-256-gcm",
  "2022-blake3-chacha20-poly1305",
  "rc4-md5",
  "aes-128-cfb",
  "aes-256-cfb",
]);

function cleanName(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 120);
  return cleaned || fallback;
}

function decodeBase64Flexible(value: string): string {
  const normalized = value.trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4;
  const padded = pad === 0 ? normalized : normalized + "=".repeat(4 - pad);
  const bytes = Buffer.from(padded, "base64");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function assertHostPort(server: string, port: number): { server: string; port: number } {
  const host = server.replace(/^\[|\]$/g, "").trim();
  if (!host || /[\s\\/%]/.test(host) || (!isIP(host) && !/^[a-zA-Z0-9.-]+$/.test(host))) {
    throw new Error(`服务器地址格式不正确: ${server}`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`端口格式不正确: ${port}`);
  }
  return { server: host, port };
}

function splitCsvParam(value: string | null): string[] | undefined {
  if (!value) return undefined;
  const list = value.split(",").map((v) => v.trim()).filter(Boolean);
  return list.length ? list : undefined;
}

function parseBoolParam(value: string | null): boolean {
  if (!value) return false;
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function decodeQueryValue(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function parseShareUri(rawInput: string): MihomoProxyObject {
  const line = rawInput.trim();
  if (!line || line.length > 16384) throw new Error("代理链接为空或过长");

  if (line.startsWith("ss://")) {
    const raw = line.slice(5);
    const hashIdx = raw.indexOf("#");
    const bodyWithQuery = hashIdx < 0 ? raw : raw.slice(0, hashIdx);
    const name = hashIdx >= 0 ? cleanName(decodeQueryValue(raw.slice(hashIdx + 1)), "Shadowsocks") : "Shadowsocks";
    const qIdx = bodyWithQuery.indexOf("?");
    let body = qIdx < 0 ? bodyWithQuery : bodyWithQuery.slice(0, qIdx);
    const query = qIdx >= 0 ? new URLSearchParams(bodyWithQuery.slice(qIdx + 1)) : null;

    if (!body.includes("@")) {
      body = decodeBase64Flexible(body.replace(/\/$/, ""));
    }
    const at = body.lastIndexOf("@");
    if (at < 1) throw new Error("SS 链接缺少服务器地址");
    let userinfo = body.slice(0, at);
    if (!userinfo.includes(":")) {
      userinfo = decodeBase64Flexible(userinfo);
    } else {
      userinfo = decodeQueryValue(userinfo);
    }
    const colon = userinfo.indexOf(":");
    const method = userinfo.slice(0, colon);
    const password = userinfo.slice(colon + 1);
    if (colon < 1 || !SS_METHODS.has(method) || !password) {
      throw new Error(`SS 加密方式或密码不支持: ${method}`);
    }
    const addr = new URL("tcp://" + body.slice(at + 1));
    const { server, port } = assertHostPort(addr.hostname, Number(addr.port));
    const obj: MihomoProxyObject = {
      name,
      type: "ss",
      server,
      port,
      cipher: method,
      password,
      udp: true,
    };
    const pluginRaw = query?.get("plugin");
    if (pluginRaw) {
      const parts = pluginRaw.split(";");
      const pluginName = parts[0]?.trim();
      const opts: Record<string, string | boolean> = {};
      for (const item of parts.slice(1)) {
        const eq = item.indexOf("=");
        if (eq > 0) opts[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
        else if (item.trim()) opts[item.trim()] = true;
      }
      if (pluginName === "obfs-local" || pluginName === "simple-obfs") {
        obj.plugin = "obfs";
        obj["plugin-opts"] = {
          mode: opts["obfs"] || "http",
          ...(opts["obfs-host"] ? { host: opts["obfs-host"] } : {}),
        };
      } else if (pluginName === "v2ray-plugin") {
        obj.plugin = "v2ray-plugin";
        obj["plugin-opts"] = {
          mode: opts["mode"] || "websocket",
          tls: Boolean(opts["tls"]),
          ...(opts["host"] ? { host: opts["host"] } : {}),
          ...(opts["path"] ? { path: opts["path"] } : {}),
        };
      }
    }
    return obj;
  }

  if (line.startsWith("vmess://")) {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(decodeBase64Flexible(line.slice(8)));
    } catch {
      throw new Error("VMess 链接解码失败");
    }
    const { server, port } = assertHostPort(String(data.add ?? ""), Number(data.port));
    const uuid = String(data.id ?? "").trim();
    if (!uuid) throw new Error("VMess 缺少 uuid");
    const name = cleanName(String(data.ps ?? ""), `${server}:${port}`);
    const net = String(data.net ?? "tcp").toLowerCase();
    const tls = String(data.tls ?? "").toLowerCase() === "tls" || data.tls === true;
    const obj: MihomoProxyObject = {
      name,
      type: "vmess",
      server,
      port,
      uuid,
      alterId: Number(data.aid ?? 0) || 0,
      cipher: String(data.scy || "auto"),
      udp: true,
      ...(tls ? { tls: true } : {}),
      ...(data.sni ? { servername: String(data.sni) } : {}),
      ...(data.fp ? { "client-fingerprint": String(data.fp) } : {}),
      ...(net && net !== "tcp" ? { network: net } : {}),
    };
    if (net === "ws") {
      obj["ws-opts"] = {
        path: String(data.path || "/"),
        ...(data.host ? { headers: { Host: String(data.host) } } : {}),
      };
    } else if (net === "grpc") {
      obj["grpc-opts"] = {
        "grpc-service-name": String(data.path || ""),
      };
    } else if (net === "h2") {
      obj["h2-opts"] = {
        path: String(data.path || "/"),
        ...(data.host ? { host: [String(data.host)] } : {}),
      };
    }
    return obj;
  }

  if (line.startsWith("vless://")) {
    const u = new URL(line);
    const { server, port } = assertHostPort(u.hostname, Number(u.port));
    const uuid = decodeQueryValue(u.username);
    if (!uuid) throw new Error("VLESS 缺少 uuid");
    const q = u.searchParams;
    const security = (q.get("security") || "").toLowerCase();
    const network = (q.get("type") || "tcp").toLowerCase();
    const name = cleanName(decodeQueryValue(u.hash.replace(/^#/, "")), `${server}:${port}`);
    const obj: MihomoProxyObject = {
      name,
      type: "vless",
      server,
      port,
      uuid,
      udp: true,
      ...(security === "tls" || security === "reality" ? { tls: true } : {}),
      ...(q.get("sni") ? { servername: q.get("sni")! } : {}),
      ...(q.get("fp") ? { "client-fingerprint": q.get("fp")! } : {}),
      ...(q.get("flow") ? { flow: q.get("flow")! } : {}),
      ...(parseBoolParam(q.get("allowInsecure")) ? { "skip-cert-verify": true } : {}),
      ...(splitCsvParam(q.get("alpn")) ? { alpn: splitCsvParam(q.get("alpn")) } : {}),
      ...(network !== "tcp" ? { network } : {}),
    };
    if (security === "reality") {
      obj["reality-opts"] = {
        "public-key": q.get("pbk") || "",
        ...(q.get("sid") ? { "short-id": q.get("sid")! } : {}),
      };
    }
    if (network === "ws") {
      obj["ws-opts"] = {
        path: q.get("path") || "/",
        ...(q.get("host") ? { headers: { Host: q.get("host")! } } : {}),
      };
    } else if (network === "grpc") {
      obj["grpc-opts"] = {
        "grpc-service-name": q.get("serviceName") || "",
      };
    }
    return obj;
  }

  if (line.startsWith("trojan://")) {
    const u = new URL(line);
    const { server, port } = assertHostPort(u.hostname, Number(u.port));
    const password = decodeQueryValue(u.username);
    if (!password) throw new Error("Trojan 缺少密码");
    const q = u.searchParams;
    const network = (q.get("type") || "tcp").toLowerCase();
    const name = cleanName(decodeQueryValue(u.hash.replace(/^#/, "")), `${server}:${port}`);
    const sni = q.get("sni") || q.get("peer");
    const obj: MihomoProxyObject = {
      name,
      type: "trojan",
      server,
      port,
      password,
      udp: true,
      ...(sni ? { sni } : {}),
      ...(parseBoolParam(q.get("allowInsecure")) ? { "skip-cert-verify": true } : {}),
      ...(q.get("fp") ? { "client-fingerprint": q.get("fp")! } : {}),
      ...(splitCsvParam(q.get("alpn")) ? { alpn: splitCsvParam(q.get("alpn")) } : {}),
      ...(network !== "tcp" ? { network } : {}),
    };
    if (network === "ws") {
      obj["ws-opts"] = {
        path: q.get("path") || "/",
        ...(q.get("host") ? { headers: { Host: q.get("host")! } } : {}),
      };
    } else if (network === "grpc") {
      obj["grpc-opts"] = {
        "grpc-service-name": q.get("serviceName") || "",
      };
    }
    return obj;
  }

  if (line.startsWith("hysteria2://") || line.startsWith("hy2://")) {
    const normalized = line.startsWith("hy2://") ? "hysteria2://" + line.slice(6) : line;
    const u = new URL(normalized);
    const { server, port } = assertHostPort(u.hostname, Number(u.port || 443));
    const password = decodeQueryValue(u.username);
    if (!password) throw new Error("Hysteria2 缺少认证密码");
    const q = u.searchParams;
    const name = cleanName(decodeQueryValue(u.hash.replace(/^#/, "")), `${server}:${port}`);
    return {
      name,
      type: "hysteria2",
      server,
      port,
      password,
      ...(q.get("sni") ? { sni: q.get("sni")! } : {}),
      ...(parseBoolParam(q.get("insecure")) ? { "skip-cert-verify": true } : {}),
      ...(q.get("obfs") ? { obfs: q.get("obfs")! } : {}),
      ...(q.get("obfs-password") ? { "obfs-password": q.get("obfs-password")! } : {}),
      ...(q.get("mport") ? { ports: q.get("mport")! } : {}),
    };
  }

  if (line.startsWith("socks5://") || line.startsWith("socks://") || line.startsWith("http://") || line.startsWith("https://")) {
    const u = new URL(line);
    const type = u.protocol.startsWith("socks") ? "socks5" : "http";
    const { server, port } = assertHostPort(u.hostname, Number(u.port));
    const name = cleanName(decodeQueryValue(u.hash.replace(/^#/, "")), `${server}:${port}`);
    return {
      name,
      type,
      server,
      port,
      ...(u.username ? { username: decodeQueryValue(u.username) } : {}),
      ...(u.password ? { password: decodeQueryValue(u.password) } : {}),
      ...(u.protocol === "https:" ? { tls: true } : {}),
      ...(type === "socks5" ? { udp: true } : {}),
    };
  }

  throw new Error("不支持的代理协议；支持 ss / vmess / vless / trojan / hysteria2 / socks5 / http");
}

export function parseShareUriBatch(text: string): MihomoProxyObject[] {
  let content = text.trim();
  if (!content) throw new Error("代理内容为空");
  const schemeRe = /^(ss|vmess|vless|trojan|hysteria2|hy2|socks5|socks|http|https):\/\//i;
  if (!schemeRe.test(content) && !content.includes("\n")) {
    content = decodeBase64Flexible(content);
  }
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  const out: MihomoProxyObject[] = [];
  const usedNames = new Set<string>();
  for (const line of lines) {
    if (!schemeRe.test(line)) continue;
    const item = parseShareUri(line);
    let candidate = item.name;
    let suffix = 2;
    while (usedNames.has(candidate)) {
      candidate = `${item.name} (${suffix++})`;
    }
    item.name = candidate;
    usedNames.add(candidate);
    out.push(item);
  }
  if (!out.length) throw new Error("未解析出任何有效的代理节点链接");
  return out;
}

export function looksLikeClashYaml(text: string): boolean {
  return /^(proxies|proxy-groups|proxy-providers|rules|mixed-port|port|mode)\s*:/m.test(text);
}

const STRIP_TOP_LEVEL_KEYS = new Set([
  "port",
  "socks-port",
  "mixed-port",
  "redir-port",
  "tproxy-port",
  "tun",
  "external-controller",
  "external-controller-tls",
  "secret",
  "listeners",
  "allow-lan",
  "bind-address",
]);

function splitTopLevelSections(yamlText: string): {
  preamble: string[];
  sections: Array<{ key: string; lines: string[] }>;
} {
  const lines = yamlText.replace(/^\uFEFF/, "").split(/\r?\n/);
  const preamble: string[] = [];
  const sections: Array<{ key: string; lines: string[] }> = [];
  let current: { key: string; lines: string[] } | null = null;

  for (const line of lines) {
    const match = /^([A-Za-z0-9_-]+)\s*:/.exec(line);
    if (match) {
      current = { key: match[1]!, lines: [line] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  return { preamble, sections };
}

export interface RuntimeYamlOptions {
  controllerAddr: string;
  secret: string;
  extraProxies: MihomoProxyObject[];
  listeners: Array<{
    name: string;
    type: "mixed";
    listen: "127.0.0.1";
    port: number;
    udp: boolean;
    proxy?: string;
    users: Array<{ username: string; password: string }>;
  }>;
}

export function buildRuntimeYaml(baseYaml: string, opts: RuntimeYamlOptions): string {
  const { preamble, sections } = splitTopLevelSections(baseYaml);
  const kept: Array<{ key: string; lines: string[] }> = [];
  let hasProxies = false;
  let hasProxyGroups = false;
  let hasMode = false;
  let hasRules = false;

  for (const sec of sections) {
    if (STRIP_TOP_LEVEL_KEYS.has(sec.key)) continue;
    if (sec.key === "proxies") hasProxies = true;
    if (sec.key === "proxy-groups") hasProxyGroups = true;
    if (sec.key === "mode") hasMode = true;
    if (sec.key === "rules") hasRules = true;
    kept.push(sec);
  }

  const out: string[] = [...preamble];
  if (!hasMode) out.push("mode: rule");

  for (const sec of kept) {
    if (sec.key === "proxies" && opts.extraProxies.length > 0) {
      const header = sec.lines[0]!.trim();
      if (/^proxies\s*:\s*\[\s*\]\s*(#.*)?$/.test(header) || /^proxies\s*:\s*(null|~)?\s*(#.*)?$/.test(header)) {
        out.push("proxies:");
        for (const line of sec.lines.slice(1)) {
          if (line.trim() && !line.trim().startsWith("#")) out.push(line);
        }
      } else {
        out.push(...sec.lines);
      }
      for (const proxy of opts.extraProxies) {
        out.push(`  - ${JSON.stringify(proxy)}`);
      }
      continue;
    }
    if (sec.key === "proxy-groups" && opts.extraProxies.length > 0) {
      const names = opts.extraProxies.map((p) => p.name);
      const patched: string[] = [];
      let inProxyGroup = false;
      let injected = false;
      for (const line of sec.lines) {
        patched.push(line);
        if (/^\s*-\s*name\s*:\s*["']?PROXY["']?\s*(#.*)?$/.test(line)) {
          inProxyGroup = true;
          continue;
        }
        if (inProxyGroup && /^\s*-\s*name\s*:/.test(line)) {
          inProxyGroup = false;
        }
        if (inProxyGroup && !injected && /^\s*proxies\s*:\s*\[(.*)\]\s*(#.*)?$/.test(line)) {
          const inner = line.replace(/^\s*proxies\s*:\s*\[/, "").replace(/\]\s*(#.*)?$/, "").trim();
          const merged = [...names, ...(inner ? inner.split(",").map((s) => s.trim()).filter(Boolean) : [])];
          patched[patched.length - 1] = `    proxies: ${JSON.stringify(merged)}`;
          injected = true;
          inProxyGroup = false;
        } else if (inProxyGroup && !injected && /^\s*proxies\s*:\s*(#.*)?$/.test(line)) {
          for (const name of names) {
            patched.push(`      - ${JSON.stringify(name)}`);
          }
          injected = true;
          inProxyGroup = false;
        }
      }
      out.push(...patched);
      continue;
    }
    out.push(...sec.lines);
  }

  if (!hasProxies && opts.extraProxies.length > 0) {
    out.push("proxies:");
    for (const proxy of opts.extraProxies) {
      out.push(`  - ${JSON.stringify(proxy)}`);
    }
  }

  if (!hasProxyGroups) {
    const names = opts.extraProxies.map((p) => p.name);
    out.push("proxy-groups:");
    out.push(`  - ${JSON.stringify({ name: "PROXY", type: "select", proxies: [...names, "DIRECT"] })}`);
  }

  if (!hasRules) {
    out.push("rules:");
    out.push("  - MATCH,PROXY");
  }

  out.push("allow-lan: false");
  out.push(`external-controller: ${JSON.stringify(opts.controllerAddr)}`);
  out.push(`secret: ${JSON.stringify(opts.secret)}`);
  if (opts.listeners.length > 0) {
    out.push("listeners:");
    for (const listener of opts.listeners) {
      out.push(`  - ${JSON.stringify(listener)}`);
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n") + "\n";
}

function portAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

function portListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
    s.setTimeout(250, () => done(false));
  });
}

async function findFreePort(used: Set<number>, start = PORT_MIN, end = PORT_MAX): Promise<number> {
  for (let port = start; port <= end; port++) {
    if (used.has(port)) continue;
    if (await portAvailable(port)) return port;
  }
  throw new Error(`没有可用的 Mihomo 本地端口 (${start}-${end})`);
}

export function resolveMihomoBinary(explicit?: string): string | null {
  const candidates = [
    explicit,
    process.env.MIHOMO_BIN,
    process.platform === "win32"
      ? join(import.meta.dir, "runtime", "mihomo", "mihomo.exe")
      : join(import.meta.dir, "runtime", "mihomo", "mihomo"),
    "/usr/local/bin/mihomo",
    "/usr/bin/mihomo",
  ].filter((v): v is string => Boolean(v && v.trim()));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  if (process.platform !== "win32") {
    const check = Bun.spawnSync(["which", "mihomo"], { stdout: "pipe", stderr: "ignore" });
    const found = check.stdout.toString().trim();
    if (check.exitCode === 0 && found) return found;
  }
  return null;
}

export class MihomoBridge {
  readonly root: string;
  readonly configPath: string;
  readonly statePath: string;
  readonly runtimePath: string;
  private binPath: string | null;
  private binArgs: string[];
  private state: MihomoPersistedState;
  private child: ReturnType<typeof Bun.spawn> | null = null;
  private controllerPort = 0;
  private controllerSecret = randomBytes(24).toString("hex");
  private lastError: string | null = null;
  private version: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    dataRoot: string,
    private log: (message: string) => void,
    options: { binPath?: string; binArgs?: string[]; configPath?: string; templatePath?: string } = {},
  ) {
    this.root = process.env.MIHOMO_DATA_DIR?.trim() || join(dataRoot, "mihomo");
    mkdirSync(this.root, { recursive: true });
    this.configPath = options.configPath || process.env.MIHOMO_CONFIG_FILE?.trim() || join(this.root, "config.yaml");
    this.statePath = join(this.root, "state.json");
    this.runtimePath = join(this.root, "runtime.yaml");
    this.binPath = resolveMihomoBinary(options.binPath);
    this.binArgs = options.binArgs ?? [];

    const template =
      options.templatePath || join(import.meta.dir, "packaging", "mihomo-template.yaml");
    if (!existsSync(this.configPath) && existsSync(template)) {
      mkdirSync(join(this.configPath, ".."), { recursive: true });
      writeFileSync(this.configPath, readFileSync(template, "utf8"), { mode: 0o600 });
    }

    this.state = this.loadState();
    if (this.binPath) {
      try {
        const res = Bun.spawnSync([this.binPath, ...this.binArgs, "-v"], { stdout: "pipe", stderr: "pipe", windowsHide: true });
        if (res.exitCode === 0) {
          this.version = res.stdout.toString().trim().split(/\r?\n/)[0] || null;
        }
      } catch {}
    }
  }

  private loadState(): MihomoPersistedState {
    const empty: MihomoPersistedState = {
      version: 1,
      subscriptionUrl: process.env.MIHOMO_SUBSCRIPTION_URL?.trim() || "",
      lastSubscriptionAt: null,
      defaultProxy: process.env.MIHOMO_DEFAULT_PROXY?.trim() || "",
      defaultPort: null,
      defaultPassword: randomBytes(24).toString("hex"),
      nodes: [],
      bindings: {},
    };
    if (!existsSync(this.statePath)) return empty;
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf8"));
      return {
        ...empty,
        ...parsed,
        nodes: Array.isArray(parsed?.nodes) ? parsed.nodes : [],
        bindings: parsed?.bindings && typeof parsed.bindings === "object" ? parsed.bindings : {},
      };
    } catch {
      return empty;
    }
  }

  private saveState(next: MihomoPersistedState) {
    const temp = this.statePath + ".tmp";
    writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(temp, this.statePath);
    this.state = next;
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.queue.then(fn);
    this.queue = task.catch(() => {});
    return task;
  }

  private readBaseYaml(): string {
    if (existsSync(this.configPath)) return readFileSync(this.configPath, "utf8");
    return "mode: rule\nproxies: []\nproxy-groups:\n  - name: PROXY\n    type: select\n    proxies: [DIRECT]\nrules:\n  - MATCH,PROXY\n";
  }

  private usedPorts(): Set<number> {
    const used = new Set<number>();
    if (this.state.defaultPort) used.add(this.state.defaultPort);
    for (const b of Object.values(this.state.bindings)) used.add(b.localPort);
    return used;
  }

  private buildListeners(state: MihomoPersistedState): RuntimeYamlOptions["listeners"] {
    const listeners: RuntimeYamlOptions["listeners"] = [];
    if (state.defaultProxy && state.defaultPort) {
      listeners.push({
        name: "mihomo-default",
        type: "mixed",
        listen: "127.0.0.1",
        port: state.defaultPort,
        udp: true,
        ...(state.defaultProxy !== MIHOMO_RULE_TARGET ? { proxy: state.defaultProxy } : {}),
        users: [{ username: LOCAL_USER, password: state.defaultPassword }],
      });
    }
    for (const binding of Object.values(state.bindings)) {
      listeners.push({
        name: `acc-${binding.profileId}`,
        type: "mixed",
        listen: "127.0.0.1",
        port: binding.localPort,
        udp: true,
        ...(binding.target && binding.target !== MIHOMO_RULE_TARGET ? { proxy: binding.target } : {}),
        users: [{ username: LOCAL_USER, password: binding.localPassword }],
      });
    }
    return listeners;
  }

  private validateConfigText(yamlText: string): void {
    if (!this.binPath) throw new Error("未找到 mihomo 内核程序");
    const testPath = join(this.root, "validate.yaml");
    writeFileSync(testPath, yamlText, { mode: 0o600 });
    const res = Bun.spawnSync([this.binPath, ...this.binArgs, "-t", "-d", this.root, "-f", testPath], {
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    if (res.exitCode !== 0) {
      const msg = (res.stderr.toString() || res.stdout.toString()).trim();
      throw new Error(`Mihomo 配置校验失败: ${msg.slice(0, 400) || "未知配置错误"}`);
    }
  }

  private async applyAndStart(baseYaml: string, nextState: MihomoPersistedState): Promise<void> {
    if (!this.binPath) {
      this.lastError = "未检测到 mihomo 内核（请在 Docker 环境运行或安装 mihomo）";
      return;
    }

    if (nextState.defaultProxy && !nextState.defaultPort) {
      nextState.defaultPort = await findFreePort(this.usedPorts());
    }

    const ctrlPort = await findFreePort(this.usedPorts(), 50700, 50850);
    const runtimeYaml = buildRuntimeYaml(baseYaml, {
      controllerAddr: `127.0.0.1:${ctrlPort}`,
      secret: this.controllerSecret,
      extraProxies: nextState.nodes.map((n) => n.proxy),
      listeners: this.buildListeners(nextState),
    });

    this.validateConfigText(runtimeYaml);

    await this.stopChildOnly();
    writeFileSync(this.runtimePath, runtimeYaml, { mode: 0o600 });
    this.controllerPort = ctrlPort;

    const child = Bun.spawn([this.binPath, ...this.binArgs, "-d", this.root, "-f", this.runtimePath], {
      stdout: "ignore",
      stderr: "pipe",
      windowsHide: true,
    });
    this.child = child;

    const requiredPorts = [ctrlPort, ...this.buildListeners(nextState).map((l) => l.port)];
    for (let i = 0; i < 60; i++) {
      if (child.exitCode !== null) break;
      const checks = await Promise.all(requiredPorts.map((p) => portListening(p)));
      if (checks.every(Boolean)) {
        this.lastError = null;
        this.log(`Mihomo 代理内核已就绪：控制端口 ${ctrlPort}，监听端口 ${requiredPorts.length - 1} 个`);
        return;
      }
      await Bun.sleep(100);
    }

    let stderrMsg = "";
    try {
      if (child.stderr) {
        const reader = child.stderr.getReader();
        const chunk = await Promise.race([reader.read(), Bun.sleep(150).then(() => ({ value: undefined }))]);
        if (chunk?.value) stderrMsg = new TextDecoder().decode(chunk.value).trim();
      }
    } catch {}
    await this.stopChildOnly();
    const err = `Mihomo 内核启动超时或端口被占用${stderrMsg ? `: ${stderrMsg.slice(0, 240)}` : ""}`;
    this.lastError = err;
    throw new Error(err);
  }

  private async stopChildOnly(): Promise<void> {
    const current = this.child;
    this.child = null;
    if (!current) return;
    if (current.exitCode === null) {
      current.kill();
      await current.exited;
    }
  }

  async start(): Promise<void> {
    return this.runSerialized(async () => {
      if (!this.binPath) {
        this.lastError = "未检测到 mihomo 内核";
        this.log("Mihomo 内核未安装，跳过本地 Mihomo 启动");
        return;
      }
      const envSub = process.env.MIHOMO_SUBSCRIPTION_URL?.trim();
      if (envSub && (!this.state.lastSubscriptionAt || envSub !== this.state.subscriptionUrl)) {
        try {
          await this.syncSubscriptionUnlocked(envSub, false);
        } catch (err) {
          this.log(`Mihomo 启动同步订阅失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      try {
        await this.applyAndStart(this.readBaseYaml(), { ...this.state });
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.log(`Mihomo 启动失败（已保留原有配置）: ${this.lastError}`);
      }
    });
  }

  async stop(): Promise<void> {
    await this.runSerialized(async () => {
      await this.stopChildOnly();
    });
  }

  killOnExit(): void {
    if (this.child && this.child.exitCode === null) {
      this.child.kill();
    }
  }

  isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null && this.controllerPort > 0);
  }

  private async controllerRequest(path: string, init: RequestInit = {}): Promise<any> {
    if (!this.isRunning()) throw new Error("Mihomo 内核未运行");
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.controllerSecret}`);
    const res = await fetch(`http://127.0.0.1:${this.controllerPort}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 204) return { ok: true };
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    if (!res.ok) throw new Error(data?.message || `Mihomo 接口错误 (${res.status})`);
    return data;
  }

  async listControllerProxies(): Promise<MihomoRuntimeProxyInfo[]> {
    if (!this.isRunning()) return [];
    try {
      const data = await this.controllerRequest("/proxies");
      const raw = (data?.proxies && typeof data.proxies === "object" ? data.proxies : {}) as Record<string, any>;
      return Object.entries(raw)
        .filter(([name]) => !["REJECT", "COMPATIBLE", "PASS"].includes(name))
        .map(([name, info]) => {
          const history = Array.isArray(info?.history) ? info.history : [];
          const last = history.length ? history[history.length - 1] : null;
          return {
            name,
            type: String(info?.type || ""),
            ...(info?.now ? { now: String(info.now) } : {}),
            ...(Array.isArray(info?.all) ? { all: info.all.map(String) } : {}),
            ...(typeof info?.alive === "boolean" ? { alive: info.alive } : {}),
            delay: typeof last?.delay === "number" ? last.delay : null,
          };
        });
    } catch {
      return [];
    }
  }

  async status() {
    const proxies = await this.listControllerProxies();
    return {
      available: Boolean(this.binPath),
      running: this.isRunning(),
      version: this.version,
      error: this.lastError,
      configPath: this.configPath,
      subscriptionUrl: this.state.subscriptionUrl,
      lastSubscriptionAt: this.state.lastSubscriptionAt,
      defaultProxy: this.state.defaultProxy,
      defaultPort: this.state.defaultPort,
      configYaml: this.readBaseYaml(),
      customNodes: this.state.nodes.map((n) => ({
        id: n.id,
        name: n.name,
        type: n.type,
        server: n.server,
        port: n.port,
        addedAt: n.addedAt,
      })),
      bindings: Object.values(this.state.bindings).map((b) => ({
        profileId: b.profileId,
        target: b.target,
        localPort: b.localPort,
        updatedAt: b.updatedAt,
      })),
      proxies,
    };
  }

  async saveConfigYaml(yamlText: string): Promise<void> {
    if (typeof yamlText !== "string" || !yamlText.trim() || yamlText.length > 2 * 1024 * 1024) {
      throw new Error("配置内容为空或超过 2MB 限制");
    }
    await this.runSerialized(async () => {
      await this.applyAndStart(yamlText, { ...this.state });
      const temp = this.configPath + ".tmp";
      writeFileSync(temp, yamlText, { mode: 0o600 });
      renameSync(temp, this.configPath);
    });
  }

  private async syncSubscriptionUnlocked(rawUrl: string, startAfter = true): Promise<{ mode: "yaml" | "nodes"; count: number }> {
    let url: URL;
    try {
      url = new URL(rawUrl.trim());
    } catch {
      throw new Error("订阅链接格式不正确");
    }
    if (!["http:", "https:"].includes(url.protocol)) {
      throw new Error("订阅链接只支持 http 或 https");
    }
    const res = await fetch(url.href, {
      headers: { "User-Agent": "clash.meta/1.19.34" },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`拉取订阅失败 (HTTP ${res.status})`);
    const text = await res.text();
    if (!text.trim() || text.length > 4 * 1024 * 1024) {
      throw new Error("订阅内容为空或过大");
    }

    const now = new Date().toISOString();
    if (looksLikeClashYaml(text)) {
      const nextState: MihomoPersistedState = {
        ...this.state,
        subscriptionUrl: url.href,
        lastSubscriptionAt: now,
      };
      if (startAfter) {
        await this.applyAndStart(text, nextState);
      } else {
        this.validateConfigText(
          buildRuntimeYaml(text, {
            controllerAddr: "127.0.0.1:50799",
            secret: this.controllerSecret,
            extraProxies: nextState.nodes.map((n) => n.proxy),
            listeners: [],
          }),
        );
      }
      const temp = this.configPath + ".tmp";
      writeFileSync(temp, text, { mode: 0o600 });
      renameSync(temp, this.configPath);
      this.saveState(nextState);
      return { mode: "yaml", count: 1 };
    }

    const parsed = parseShareUriBatch(text);
    const nextNodes: MihomoCustomNode[] = parsed.map((proxy) => ({
      id: randomUUID(),
      name: proxy.name,
      type: proxy.type,
      server: proxy.server,
      port: proxy.port,
      proxy,
      addedAt: now,
    }));
    const nextState: MihomoPersistedState = {
      ...this.state,
      subscriptionUrl: url.href,
      lastSubscriptionAt: now,
      nodes: nextNodes,
    };
    if (startAfter) {
      await this.applyAndStart(this.readBaseYaml(), nextState);
    }
    this.saveState(nextState);
    return { mode: "nodes", count: nextNodes.length };
  }

  async importSubscription(rawUrl: string): Promise<{ mode: "yaml" | "nodes"; count: number }> {
    return this.runSerialized(() => this.syncSubscriptionUnlocked(rawUrl, true));
  }

  async importShareUris(rawText: string): Promise<MihomoCustomNode[]> {
    const parsed = parseShareUriBatch(rawText);
    return this.runSerialized(async () => {
      const existingNames = new Set(this.state.nodes.map((n) => n.name));
      const added: MihomoCustomNode[] = [];
      const now = new Date().toISOString();
      for (const item of parsed) {
        let name = item.name;
        let idx = 2;
        while (existingNames.has(name)) {
          name = `${item.name} (${idx++})`;
        }
        existingNames.add(name);
        const proxy: MihomoProxyObject = { ...item, name };
        added.push({
          id: randomUUID(),
          name,
          type: proxy.type,
          server: proxy.server,
          port: proxy.port,
          proxy,
          addedAt: now,
        });
      }
      const nextState: MihomoPersistedState = {
        ...this.state,
        nodes: [...this.state.nodes, ...added],
      };
      await this.applyAndStart(this.readBaseYaml(), nextState);
      this.saveState(nextState);
      return added;
    });
  }

  async removeCustomNode(nodeId: string): Promise<void> {
    return this.runSerialized(async () => {
      const nextNodes = this.state.nodes.filter((n) => n.id !== nodeId);
      if (nextNodes.length === this.state.nodes.length) throw new Error("节点不存在");
      const nextState: MihomoPersistedState = { ...this.state, nodes: nextNodes };
      await this.applyAndStart(this.readBaseYaml(), nextState);
      this.saveState(nextState);
    });
  }

  async bindAccount(profileId: string, target: string): Promise<MihomoBinding | null> {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(profileId)) {
      throw new Error("账号编号格式无效");
    }
    const cleanTarget = target.trim();
    return this.runSerialized(async () => {
      const nextBindings = { ...this.state.bindings };
      if (!cleanTarget) {
        if (!nextBindings[profileId]) return null;
        delete nextBindings[profileId];
        const nextState: MihomoPersistedState = { ...this.state, bindings: nextBindings };
        await this.applyAndStart(this.readBaseYaml(), nextState);
        this.saveState(nextState);
        return null;
      }

      const prev = nextBindings[profileId];
      const used = this.usedPorts();
      if (prev) used.delete(prev.localPort);
      const localPort = prev?.localPort || (await findFreePort(used));
      const localPassword = prev?.localPassword || randomBytes(24).toString("hex");
      const binding: MihomoBinding = {
        profileId,
        target: cleanTarget,
        localPort,
        localPassword,
        updatedAt: new Date().toISOString(),
      };
      nextBindings[profileId] = binding;
      const nextState: MihomoPersistedState = { ...this.state, bindings: nextBindings };
      await this.applyAndStart(this.readBaseYaml(), nextState);
      this.saveState(nextState);
      return binding;
    });
  }

  async setDefaultProxy(target: string): Promise<{ defaultProxy: string; defaultPort: number | null }> {
    const cleanTarget = target.trim();
    return this.runSerialized(async () => {
      const nextState: MihomoPersistedState = {
        ...this.state,
        defaultProxy: cleanTarget,
        defaultPort: cleanTarget ? (this.state.defaultPort || (await findFreePort(this.usedPorts()))) : null,
      };
      await this.applyAndStart(this.readBaseYaml(), nextState);
      this.saveState(nextState);
      return { defaultProxy: nextState.defaultProxy, defaultPort: nextState.defaultPort };
    });
  }

  async selectGroupProxy(group: string, name: string): Promise<void> {
    await this.controllerRequest(`/proxies/${encodeURIComponent(group)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
  }

  async testProxyDelay(name: string, url = "https://www.gstatic.com/generate_204", timeout = 5000): Promise<{ delay: number }> {
    const query = new URLSearchParams({ url, timeout: String(timeout) });
    return await this.controllerRequest(`/proxies/${encodeURIComponent(name)}/delay?${query.toString()}`);
  }

  resolveProxyForAccount(profileId: string): {
    type: "http";
    host: "127.0.0.1";
    port: string;
    user: string;
    pass: string;
    target: string;
    running: boolean;
  } | null {
    const binding = this.state.bindings[profileId];
    if (binding) {
      return {
        type: "http",
        host: "127.0.0.1",
        port: String(binding.localPort),
        user: LOCAL_USER,
        pass: binding.localPassword,
        target: binding.target,
        running: this.isRunning(),
      };
    }
    if (this.state.defaultProxy && this.state.defaultPort) {
      return {
        type: "http",
        host: "127.0.0.1",
        port: String(this.state.defaultPort),
        user: LOCAL_USER,
        pass: this.state.defaultPassword,
        target: this.state.defaultProxy,
        running: this.isRunning(),
      };
    }
    return null;
  }
}
