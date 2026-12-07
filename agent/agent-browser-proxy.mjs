import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile, readFile, open, unlink } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export const AGENT_BROWSER_VERSION = "0.39.1";
const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NATIVE_BINARY = process.platform === "win32" && process.arch === "x64"
  ? "agent-browser-win32-x64.exe"
  : process.platform === "linux" && process.arch === "x64" ? "agent-browser-linux-x64" : undefined;
// Reuse the pinned upstream MCP service, including its schemas and result handling.
// Profile/session lifecycle stays owned by AliasMode, never by the upstream CLI.
const EXCLUDED = /^(agent_browser_(close|connect|read|batch|chat|install|upgrade|doctor|profiles|session|device|inspect|get_cdp_url|tools_profiles|remove_init_script)$|agent_browser_(auth|state|session|skills|plugin|dashboard|stream|react|set)_)/;
const MANAGED = new Set([
  "profileId", "session", "namespace", "extraArgs", "restore", "restoreSave",
  "restoreCheckUrl", "restoreCheckText", "restoreCheckFn", "allowedDomains",
  "caCert", "clearCaCert", "useSystemCa", "idleTimeout", "headed", "webgpu",
  "headers", "profile", "proxy", "executablePath", "engine",
]);

export function bindTool(tool) {
  const properties = Object.fromEntries(Object.entries(tool.inputSchema.properties ?? {})
    .filter(([key]) => !MANAGED.has(key)));
  properties.profileId = { type: "string", minLength: 1, description: "账号环境编号，每次明确指定。先用账号管理工具打开环境。" };
  return {
    ...tool,
    description: `首选浏览器控制：按明确账号执行。${tool.description ?? ""}`,
    inputSchema: { ...tool.inputSchema, properties,
      required: ["profileId", ...(tool.inputSchema.required ?? []).filter(key => !MANAGED.has(key))],
      additionalProperties: false },
  };
}

function validateValues(value) {
  // Upstream turns typed arguments into CLI tokens. Reject option-shaped values
  // so page text cannot override the account connection through flag parsing.
  if (typeof value === "string" && (/^--/.test(value) || /^-[a-zA-Z]$/.test(value) || value.includes("\0"))) {
    throw new Error("参数不能包含命令行开关；此类文字输入请使用兼容网页工具");
  }
  if (Array.isArray(value)) value.forEach(validateValues);
  else if (value && typeof value === "object") Object.values(value).forEach(validateValues);
}

export class AgentBrowserToolProxy {
  constructor(options = {}) {
    this.binary = NATIVE_BINARY && join(APP_ROOT, "runtime", "agent-browser", AGENT_BROWSER_VERSION, NATIVE_BINARY);
    this.dataRoot = options.dataRoot ?? join(
      process.env.ALIASMODE_RUNTIME_DESCRIPTOR ? dirname(process.env.ALIASMODE_RUNTIME_DESCRIPTOR)
        : resolve(APP_ROOT, "..", "..", "data", "account-browser"), "agent-browser");
    const runId = randomUUID();
    // Leave room for the session name within Linux's Unix socket path limit.
    this.runRoot = join(this.dataRoot, process.platform === "linux" ? runId.slice(0, 18) : runId);
    this.configPath = join(this.runRoot, "config.json");
    this.connect = options.connect;
    this.tools = [];
    this.sessions = new Map();
    this.queue = Promise.resolve();
  }

  async initialize() {
    if (this.client) return;
    if (!this.connect && (!this.binary || !existsSync(this.binary))) return;
    await mkdir(join(this.runRoot, "output"), { recursive: true });
    await writeFile(this.configPath, JSON.stringify({ pinTab: true, idleTimeout: "2m", restoreSave: "never", plugins: [] }));
    if (this.connect) this.client = await this.connect();
    else {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) =>
        value !== undefined && /^(SYSTEMROOT|SYSTEMDRIVE|WINDIR|PATH|PATHEXT|TEMP|TMP|USERPROFILE|APPDATA|LOCALAPPDATA)$/i.test(key)));
      Object.assign(env, {
        AGENT_BROWSER_CONFIG: this.configPath,
        AGENT_BROWSER_SOCKET_DIR: join(this.runRoot, "sockets"),
        AGENT_BROWSER_SCREENSHOT_DIR: join(this.runRoot, "output"),
        AGENT_BROWSER_DOWNLOAD_PATH: join(this.runRoot, "output"),
        AGENT_BROWSER_DEFAULT_TIMEOUT: "15000",
        AGENT_BROWSER_IDLE_TIMEOUT_MS: "120000",
        AGENT_BROWSER_RESTORE_SAVE: "never",
      });
      this.nativeEnv = env;
      this.client = new Client({ name: "aliasmode-agent-browser", version: AGENT_BROWSER_VERSION });
      this.transport = new StdioClientTransport({ command: this.binary, args: ["mcp", "--tools", "all"],
        env, cwd: join(this.runRoot, "output"), stderr: "pipe" });
      // Do not copy upstream diagnostics (which may contain page data) into logs.
      this.transport.stderr?.resume();
      try { await this.client.connect(this.transport); }
      catch (error) { await this.client.close().catch(() => {}); this.client = undefined; throw error; }
    }
    const tools = [];
    try {
      let cursor;
      do {
        const page = await this.client.listTools(cursor ? { cursor } : {});
        tools.push(...page.tools.filter(tool => !EXCLUDED.test(tool.name)).map(bindTool));
        cursor = page.nextCursor;
      } while (cursor);
    } catch (error) {
      await this.client.close().catch(() => {});
      this.client = undefined;
      throw error;
    }
    this.tools = tools;
  }

  listTools() { return this.tools; }
  hasTool(name) { return this.tools.some(tool => tool.name === name); }

  enqueue(operation) {
    if (this.closing) return Promise.reject(new Error("浏览器控制连接正在关闭"));
    const run = this.queue.then(operation);
    this.queue = run.catch(() => {});
    return run;
  }

  callTool(name, args, status) {
    return this.enqueue(async () => {
      const tool = this.tools.find(item => item.name === name);
      if (!tool) throw new Error("未开放的浏览器操作");
      if (typeof args.profileId !== "string" || !args.profileId.trim()) throw new Error("必须明确指定账号环境");
      for (const key of Object.keys(args)) {
        if (!Object.hasOwn(tool.inputSchema.properties, key)) throw new Error("不允许覆盖账号连接或传入未知参数");
      }
      validateValues(args);
      if (!status?.running) throw new Error("请先打开该账号环境");
      if (status.engine === "firefox") throw new Error("火狐环境请使用现有兼容网页工具");
      const endpoint = new URL(status.ws);
      if (!["ws:", "wss:"].includes(endpoint.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)
        || endpoint.username || endpoint.password) throw new Error("仅接入账号管理器提供的本机浏览器");
      const profileId = args.profileId;
      let binding = this.sessions.get(profileId);
      if (binding && binding.endpoint !== status.ws) { await this.detachOne(profileId); binding = undefined; }
      if (!binding || !await this.daemonRunning(binding)) {
        // A first strict attach creates an extra about:blank, even for tab list.
        // Adopt an existing tab once; every operation below then pins that binding.
        // Reconnecting an existing binding stays strict so a lost tab fails closed.
        const pinTab = !!binding;
        binding ??= { endpoint: status.ws, session: createHash("sha256").update(profileId + "\0" + status.ws).digest("hex").slice(0, 24) };
        // Track before connecting so a failed attach can still be cleaned up.
        this.sessions.set(profileId, binding);
        const result = await this.lifecycleTool("agent_browser_connect", {
          target: status.ws, session: binding.session, pinTab, timeoutMs: 20000,
          extraArgs: ["--config", this.configPath],
        });
        if (result.isError) {
          await this.detachOne(profileId);
          return result;
        }
      }
      const { profileId: _profile, ...input } = args;
      return await this.client.callTool({ name, arguments: {
        ...input, session: binding.session, timeoutMs: Math.min(input.timeoutMs ?? 25000, 45000),
        // Pin the endpoint on every call, including after upstream idle shutdown.
        extraArgs: ["--config", this.configPath, "--cdp", binding.endpoint, "--pin-tab"],
      } }, undefined, { timeout: 50000 });
    });
  }

  async daemonRunning(binding) {
    if (this.connect) return true;
    try {
      const pid = Number((await readFile(join(this.runRoot, "sockets", `${binding.session}.pid`), "utf8")).trim());
      if (!Number.isSafeInteger(pid) || pid <= 0) return false;
      process.kill(pid, 0);
      return true;
    } catch { return false; }
  }

  async lifecycleTool(name, args) {
    if (this.connect) return this.client.callTool({ name, arguments: args });
    // On Windows, a daemon spawned under upstream MCP can inherit output pipes.
    // Use files only for these two lifecycle calls so EOF cannot block MCP.
    const outputPath = join(this.runRoot, `${randomUUID()}.tmp`);
    const output = await open(outputPath, "wx");
    const cli = ["--config", this.configPath, "--session", args.session, "--json",
      ...(args.target ? ["--cdp", args.target] : []),
      ...(name === "agent_browser_connect" ? ["connect", args.target, args.pinTab ? "--pin-tab" : "--no-pin-tab"] : ["close"])];
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(this.binary, cli, { env: this.nativeEnv, cwd: join(this.runRoot, "output"),
          windowsHide: true, stdio: ["ignore", output.fd, "ignore"] });
        const timer = setTimeout(() => { child.kill(); reject(new Error("控制组件连接或断开超时，操作结果未确认")); }, args.timeoutMs);
        child.once("error", error => { clearTimeout(timer); reject(error); });
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
      const result = JSON.parse(await readFile(outputPath, "utf8"));
      return { ...(result.success === false ? { isError: true } : {}), content: [{ type: "text", text: JSON.stringify(result) }] };
    } finally { await output.close(); await unlink(outputPath).catch(() => {}); }
  }

  async detachOne(profileId) {
    const binding = this.sessions.get(profileId);
    if (!binding) return;
    const result = await this.lifecycleTool("agent_browser_close", {
      session: binding.session, target: binding.endpoint, timeoutMs: 8000, extraArgs: ["--config", this.configPath],
    });
    if (result.isError) throw new Error("主控制组件断开未确认，账号浏览器保持由原管理器负责");
    this.sessions.delete(profileId);
  }

  detach(profileId) { return this.enqueue(() => this.detachOne(profileId)); }
  // Only the lifecycle owner may confirm closure. Never discard a binding to
  // a different (replacement) browser generation or reuse a stale daemon.
  forgetClosed(profileId, endpoint) {
    if (endpoint && this.sessions.get(profileId)?.endpoint === endpoint) this.sessions.delete(profileId);
  }
  detachAll() {
    return this.enqueue(async () => {
      for (const id of [...this.sessions.keys()]) await this.detachOne(id);
    });
  }
  close() {
    if (this.closing) return this.closing;
    this.closing = this.queue.then(async () => {
      try { for (const id of [...this.sessions.keys()]) await this.detachOne(id); }
      finally { await this.client?.close(); }
    });
    return this.closing;
  }
}
