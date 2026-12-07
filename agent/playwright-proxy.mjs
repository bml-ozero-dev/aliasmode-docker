import process from "node:process";
import { pathToFileURL } from "node:url";
import { createConnection } from "@playwright/mcp";
import { chromium } from "playwright-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { boundOfficialArtifacts, boundTab, officialTabClass } from "./bounded-artifacts.mjs";

const CAPABILITIES = ["core", "core-tabs", "vision", "pdf", "testing", "tracing"];
const FILTERED_TOOLS = new Set(["browser_close", "browser_install"]);

export async function connectOfficial(version, contextGetter) {
  boundOfficialArtifacts();
  const server = await createConnection({ capabilities: CAPABILITIES }, contextGetter);
  const client = new Client(
    { name: "aliasmode-playwright-proxy", version },
    { capabilities: { roots: { listChanged: false } } },
  );
  client.setRequestHandler(ListRootsRequestSchema, async () => ({
    roots: [{ uri: pathToFileURL(process.cwd()).href, name: "workspace" }],
  }));
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const listed = await client.listTools();
    return {
      client,
      server,
      tools: listed.tools.filter((tool) => !FILTERED_TOOLS.has(tool.name)),
    };
  } catch (error) {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    throw error;
  }
}

export function nonClosingContext(context) {
  return new Proxy(context, {
    get(target, property) {
      if (property === "close") return async () => {};
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export class PlaywrightToolProxy {
  constructor(version, connectOverCDP = (...args) => chromium.connectOverCDP(...args), officialFactory = connectOfficial) {
    this.version = version;
    this.connectOverCDP = connectOverCDP;
    this.officialFactory = officialFactory;
    this.tools = [];
    this._connectionTail = Promise.resolve();
    this._activeCalls = new Set();
  }

  async initialize() {
    if (this.tools.length) return;
    const official = await (this.officialFactory ?? connectOfficial)(this.version, async () => {
      throw new Error("select an open AliasMode browser first");
    });
    this.tools = official.tools;
    await official.client.close().catch(() => {});
    await official.server.close().catch(() => {});
  }

  async attach(endpoint) {
    return this._serialize(async () => {
      if (this.isAttached(endpoint)) return;
      await this._detachNow();
      await this._attachNow(endpoint);
    });
  }

  isAttached(endpoint) {
    return this.endpoint === endpoint && !!this.officialClient && this.browser?.isConnected?.() === true;
  }

  async isHealthy(endpoint) {
    if (!this.isAttached(endpoint)) return false;
    if (Date.now() - (this._lastProbeAt ?? 0) < 5000) return true;
    let session, timer;
    try {
      await Promise.race([
        (async () => { session = await this.browser.newBrowserCDPSession(); await session.send("Browser.getVersion"); })(),
        new Promise((_, reject) => { timer=setTimeout(() => reject(Error("connection probe timeout")),2000); })
      ]);
      this._lastProbeAt = Date.now();
      this._probeFailures = 0;
      return true;
    } catch {
      this._probeFailures = (this._probeFailures ?? 0) + 1;
      // A busy browser may be slow once. Confirm failure on a later probe
      // before replacing a transport that still reports connected.
      this._lastProbeAt = Date.now() - 4000;
      return this.isAttached(endpoint) && this._probeFailures < 2;
    }
    finally { clearTimeout(timer); session?.detach().catch(() => {}); }
  }

  _serialize(operation) {
    const next = (this._connectionTail ?? Promise.resolve()).catch(() => {}).then(operation);
    this._connectionTail = next.catch(() => {});
    return next;
  }

  async _attachNow(endpoint) {
    const browser = await this.connectOverCDP(endpoint, { timeout: 30_000 });
    const context = browser.contexts()[0];
    if (!context) {
      await browser.close();
      throw new Error("AliasMode browser did not expose a persistent context");
    }

    try {
      const official = await (this.officialFactory ?? connectOfficial)(
        this.version,
        async () => nonClosingContext(context),
      );
      this.browser = browser;
      this.officialServer = official.server;
      this.officialClient = official.client;
      this.tools = official.tools;
      this.endpoint = endpoint;
      this.generation = (this.generation ?? 0) + 1;
      this._lastProbeAt = 0;
      this._probeFailures = 0;
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  }

  listTools() {
    return this.tools;
  }

  async callTool(name, args) {
    let tail;
    do { tail = this._connectionTail; await tail; } while (tail !== this._connectionTail);
    if (!this.officialClient) throw new Error("select an open AliasMode browser first");
    if (FILTERED_TOOLS.has(name)) throw new Error("AliasMode owns browser lifecycle operations");
    this._activeCalls ??= new Set();
    const pending = this.officialClient.callTool({ name, arguments: args ?? {} });
    this._activeCalls.add(pending);
    try { return await pending; } finally {
      this._activeCalls.delete(pending);
      for (const context of this.browser?.contexts?.() ?? []) for (const page of context.pages?.() ?? []) {
        const tab=officialTabClass().forPage(page);if(tab)boundTab(tab);
      }
    }
  }

  async detach() {
    return this._serialize(() => this._detachNow());
  }

  async _detachNow() {
    const active = [...(this._activeCalls ?? [])];
    if (active.length && this.browser?.isConnected?.() !== false) {
      let timer;
      try {
        const drained = await Promise.race([
          Promise.allSettled(active).then(() => true),
          new Promise(resolve => { timer=setTimeout(() => resolve(false),this.drainTimeoutMs ?? 20000); })
        ]);
        // Defer this disconnect; never abort an unrelated live browser task.
        if (!drained) throw Error("正在执行网页任务，暂缓断开连接");
      } finally { clearTimeout(timer); }
    }
    const client = this.officialClient;
    const server = this.officialServer;
    const browser = this.browser;
    this.officialClient = undefined;
    this.officialServer = undefined;
    this.browser = undefined;
    this.endpoint = undefined;
    this._lastProbeAt = 0;
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    // A CDP-connected Browser closes only its Playwright transport. The guarded
    // context close above prevents the official MCP server from closing AliasMode.
    await browser?.close().catch(() => {});
  }
}
