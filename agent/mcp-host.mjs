import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { discoverRuntime } from "./runtime-client.mjs";
import { PlaywrightToolProxy } from "./playwright-proxy.mjs";
import { AgentBrowserToolProxy } from "./agent-browser-proxy.mjs";
import { ClaudeTasks, CLAUDE_TOOLS } from "./claude-tasks.mjs";
import { ClaudePageDriver } from "./claude-page.mjs";
import { keepBrowserWithManager } from "./browser-ownership.mjs";
import { FileUploads, UPLOAD_TOOL } from "./file-upload.mjs";
import { AmazonBackgroundRead, AMAZON_BACKGROUND_READ_TOOL } from "./amazon-background-read.mjs";
import { AmazonBackgroundContinue, AMAZON_BACKGROUND_CONTINUE_TOOLS } from "./amazon-background-continue.mjs";
import {TemporaryTasks, TEMPORARY_TOOLS} from './temporary-tasks.mjs';

const VERSION = process.env.ALIASMODE_APP_VERSION || "0.1.0-beta.32";
const EMPTY_SCHEMA = { type: "object", properties: {}, additionalProperties: false };
const FIREFOX_FILTERED_TOOLS = new Set(["browser_close", "browser_install", "browser_pdf_save"]);

function firefoxTools(tools) {
  return tools.filter((tool) => !FIREFOX_FILTERED_TOOLS.has(tool.name) && !/pdf/i.test(tool.name));
}

function safeBrowserResult(value) {
  if (value?.engine !== "firefox") return value;
  const {
    profileId, running, state, engine, capabilities, headless, alreadyOpen,
    ownedByConnection, attachedExisting, selected, closed, sync, deleted, detached,
  } = value;
  return {
    ...(profileId !== undefined ? { profileId } : {}),
    ...(running !== undefined ? { running } : {}),
    ...(state !== undefined ? { state } : {}),
    engine,
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(headless !== undefined ? { headless } : {}),
    ...(alreadyOpen !== undefined ? { alreadyOpen } : {}),
    ...(ownedByConnection !== undefined ? { ownedByConnection } : {}),
    ...(attachedExisting !== undefined ? { attachedExisting } : {}),
    ...(selected !== undefined ? { selected } : {}),
    ...(closed !== undefined ? { closed } : {}),
    ...(sync !== undefined ? { sync } : {}),
    ...(deleted !== undefined ? { deleted } : {}),
    ...(detached !== undefined ? { detached } : {}),
  };
}
const PROFILE_ID = { type: "string", minLength: 1 };
const PROXY_REPLACEMENT_ROW = {
  type: "object",
  properties: {
    profileId: PROFILE_ID,
    username: { type: "string", minLength: 1, maxLength: 255 },
    expectedVersion: { type: "integer", minimum: 1 },
    proxy: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["http", "https", "socks5"] },
        host: { type: "string" },
        port: { type: "string" },
        user: { type: "string" },
        pass: { type: "string" },
      },
      required: ["type", "host", "port", "user", "pass"],
      additionalProperties: false,
    },
  },
  required: ["proxy"],
  oneOf: [
    { required: ["profileId"], not: { required: ["username"] } },
    { required: ["username"], not: { required: ["profileId"] } },
  ],
  additionalProperties: false,
};

function diagnose(message) {
  if (process.env.ALIASMODE_MCP_DIAGNOSTICS === "1") {
    process.stderr.write(`[aliasmode-mcp-host] ${message}\n`);
  }
}

function toolAnnotations(title, { readOnly = false, destructive = false, openWorld = false } = {}) {
  return {
    title,
    readOnlyHint: readOnly,
    destructiveHint: destructive,
    openWorldHint: openWorld,
  };
}

const ALIAS_TOOLS = [
  {
    name: "aliasmode_profiles_list",
    description: "List AliasMode profiles and their current browser state. Cloud profiles include expectedVersion and permission for editing.",
    annotations: toolAnnotations("List AliasMode profiles"),
    inputSchema: EMPTY_SCHEMA,
  },
  {
    name: "aliasmode_profiles_replace_proxies",
    description: "Dry-run or apply bulk proxy replacements to closed AliasMode Cloud profiles. Apply always preflights first.",
    annotations: toolAnnotations("Replace AliasMode profile proxies", { destructive: true }),
    inputSchema: {
      type: "object",
      properties: {
        dryRun: { type: "boolean", default: true },
        replacements: {
          type: "array",
          minItems: 1,
          items: PROXY_REPLACEMENT_ROW,
        },
        csv: { type: "string", minLength: 1 },
      },
      oneOf: [
        { required: ["replacements"], not: { required: ["csv"] } },
        { required: ["csv"], not: { required: ["replacements"] } },
      ],
      additionalProperties: false,
    },
  },
  {
    name: "aliasmode_profile_create",
    description: "Create a persistent AliasMode profile, or an explicit temporary profile.",
    annotations: toolAnnotations("Create an AliasMode profile"),
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        group: { type: "string" },
        platform: { type: "string" },
        engine: { type: "string", enum: ["chromium", "firefox"] },
        screen: { type: "string" },
        proxy: {
          anyOf: [
            { type: "null" },
            {
              type: "object",
              properties: {
                type: { type: "string", enum: ["http", "https", "socks5"] },
                host: { type: "string" },
                port: { type: "string" },
                user: { type: "string" },
                pass: { type: "string" },
              },
              additionalProperties: false,
            },
          ],
        },
        temporary: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
  },
  {
    name: "aliasmode_profile_update",
    description: "Edit a closed AliasMode Cloud profile by ID using expectedVersion from aliasmode_profiles_list. Only supplied fields change; empty strings clear fields. Sessions and cookies are preserved. Returns confirmation, not credentials.",
    annotations: toolAnnotations("Edit an AliasMode Cloud profile", { destructive: true }),
    inputSchema: {
      type: "object",
      properties: {
        profileId: PROFILE_ID,
        expectedVersion: { type: "integer", minimum: 0 },
        set: {
          type: "object",
          properties: {
            name: { type: "string" },
            group: { type: "string" },
            platform: { type: "string" },
            username: { type: "string" },
            password: { type: "string" },
            email: { type: "string" },
            emailPassword: { type: "string" },
            twofa: { type: "string" },
            proxy: { type: "string", description: "host:port:user:pass, or an empty string to remove the proxy" },
            proxyType: { type: "string" },
            resolution: { type: "string", description: "WIDTH*HEIGHT" },
            extensions: { type: "array", items: { type: "string" } },
            tags: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
          },
          minProperties: 1,
          additionalProperties: false,
        },
      },
      required: ["profileId", "expectedVersion", "set"],
      additionalProperties: false,
    },
  },
  {
    name: "aliasmode_profile_delete",
    description: "Delete a closed AliasMode profile.",
    annotations: toolAnnotations("Delete an AliasMode profile", { destructive: true }),
    inputSchema: {
      type: "object",
      properties: { profileId: PROFILE_ID },
      required: ["profileId"],
      additionalProperties: false,
    },
  },
  {
    name: "aliasmode_browser_open",
    description: "Open an AliasMode browser and select it for Playwright actions.",
    annotations: toolAnnotations("Open an AliasMode browser", { destructive: true, openWorld: true }),
    inputSchema: {
      type: "object",
      properties: {
        profileId: PROFILE_ID,
        headless: { type: "boolean", default: false },
        startupUrls: {
          type: "array",
          items: { type: "string", pattern: "^https?://" },
        },
        select: { type: "boolean", default: true },
      },
      required: ["profileId"],
      additionalProperties: false,
    },
  },
  {
    name: "aliasmode_browser_select",
    description: "Select an open AliasMode browser for subsequent Playwright actions.",
    annotations: toolAnnotations("Select an AliasMode browser", { destructive: true }),
    inputSchema: {
      type: "object",
      properties: { profileId: PROFILE_ID },
      required: ["profileId"],
      additionalProperties: false,
    },
  },
  {
    name: "aliasmode_browser_status",
    description: "Get the selected browser state, or the state of one profile.",
    annotations: toolAnnotations("Get AliasMode browser status", { destructive: true }),
    inputSchema: {
      type: "object",
      properties: { profileId: PROFILE_ID },
      additionalProperties: false,
    },
  },
  {
    name: "aliasmode_browser_close",
    description: "Safely capture and close one AliasMode browser.",
    annotations: toolAnnotations("Close an AliasMode browser", { destructive: true }),
    inputSchema: {
      type: "object",
      properties: { profileId: PROFILE_ID },
      additionalProperties: false,
    },
  },
  {
    name: "browser_close",
    description: "Safely capture and close the selected AliasMode browser.",
    annotations: toolAnnotations("Close the selected AliasMode browser", { destructive: true }),
    inputSchema: EMPTY_SCHEMA,
  },
];

function toolResult(value) {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

function safeError(error) {
  const message = error instanceof Error ? error.message : "AliasMode operation failed";
  return message.replace(/wss?:\/\/\S+/gi, "CDP endpoint").slice(0, 500);
}

function errorResult(error) {
  return {
    isError: true,
    content: [{ type: "text", text: safeError(error) }],
  };
}

function profileInput(args) {
  const { temporary = false, ...input } = args;
  return { input, temporary };
}

export async function createAliasModeMcp(options = {}) {
  const playwright = options.playwright ?? new PlaywrightToolProxy(VERSION);
  await playwright.initialize();
  const primary = options.agentBrowser ?? new AgentBrowserToolProxy();
  await primary.initialize();
  diagnose(`primary initialized tools=${primary.listTools().length}`);
  const discover = options.discover ?? discoverRuntime;
  const discovered = options.discovered ?? await discover(options.runtime);
  let runtime = discovered.client;
  const temporary = options.temporaryTasks ?? new TemporaryTasks({runtime:()=>runtime,
    root:join(dirname(process.env.ALIASMODE_RUNTIME_DESCRIPTOR || '/data/account-browser/agent-runtime.json'),'temporary-tasks')});
  const uploads = options.fileUploads ?? new FileUploads({
    status: profileId => runtime.call("browser.status", { profileId }),
  });
  const backgroundRead = options.backgroundRead ?? new AmazonBackgroundRead({
    status: profileId => runtime.call("browser.status", { profileId }),
  });
  const backgroundContinue = options.backgroundContinue ?? new AmazonBackgroundContinue({
    status: profileId => runtime.call("browser.status", { profileId }),
  });
  const claude = options.claudeTasks ?? new ClaudeTasks({
    requireOwnerChat:true,
    retirementIntervalMs:30000,
    driver: new ClaudePageDriver(profileId => runtime.call("browser.status", { profileId }), undefined,
      async args => keepBrowserWithManager(runtime,await runtime.call("browser.open", args))),
  });
  const server = new Server(
    { name: "aliasmode", version: VERSION },
    { capabilities: { tools: {} } },
  );
  let selectedProfileId;
  let selectedEngine;
  let selectedFirefoxTools = [];
  const ownedProfileIds = new Set();
  let closing;
  let reconnecting;

  const ensureRuntime = async () => {
    if (closing) throw new Error("AliasMode adapter is shutting down");
    if (!runtime.closed) return;
    if (!reconnecting) {
      reconnecting = (async () => {
        // A new runtime connection does not inherit selection or ownership.
        selectedProfileId = undefined;
        selectedEngine = undefined;
        selectedFirefoxTools = [];
        ownedProfileIds.clear();
        await primary.detachAll();
        await playwright.detach();
        const next = await discover({
          ...options.runtime,
          waitMs: Math.min(options.runtime?.waitMs ?? 10_000, 10_000),
          launchIfMissing: false,
        });
        if (closing) {
          next.client.close();
          throw new Error("AliasMode adapter is shutting down");
        }
        runtime = next.client;
      })().finally(() => { reconnecting = undefined; });
    }
    await reconnecting;
  };

  const selectedTools = () => selectedEngine === "firefox" ? selectedFirefoxTools : playwright.listTools();

  const selectBrowser = async (profileId, knownStatus) => {
    const next = (playwright._selectionTail ?? Promise.resolve()).catch(() => {}).then(async () => {
    const status = knownStatus ?? await runtime.call("browser.status", { profileId });
    if (!status.running) throw new Error("open this AliasMode profile before selecting it");
    // Status is checked every time; a browser restart gets a new endpoint.
    if (selectedProfileId === profileId && selectedEngine === "chromium" &&
        status.engine !== "firefox" && status.ws &&
        await (playwright.isHealthy?.(status.ws) ?? playwright.isAttached?.(status.ws))) {
      return { profileId, selected: true, running: true, port: status.port, headless: status.headless };
    }
    const wasChromium = selectedEngine === "chromium";
    if (wasChromium) await playwright.detach();
    selectedProfileId = undefined;
    selectedEngine = undefined;
    selectedFirefoxTools = [];
    if (status.engine === "firefox") {
      const result = await runtime.call("firefox.tools.list", { profileId });
      selectedFirefoxTools = firefoxTools(result.tools ?? []);
      selectedProfileId = profileId;
      selectedEngine = "firefox";
      return safeBrowserResult({ ...status, selected: true });
    }
    if (!status.ws) throw new Error("open this AliasMode profile before selecting it");
    await playwright.attach(status.ws);
    selectedProfileId = profileId;
    selectedEngine = "chromium";
    return {
      profileId,
      selected: true,
      running: true,
      port: status.port,
      headless: status.headless,
    };
    });
    playwright._selectionTail = next;
    return next;
  };

  const closeBrowser = async (profileId) => {
    const target = profileId || selectedProfileId;
    if (!target) throw new Error("select an open AliasMode browser first");
    const selected = target === selectedProfileId;
    const engine = selectedEngine;
    // Capture the lifecycle identity before controller cleanup. A wedged page
    // can also wedge a controller's detach; it must not prevent an explicit
    // close from reaching the owner, which checks this exact generation.
    const before = await runtime.call("browser.status", { profileId: target });
    let controllerCleanupFailed = false;
    try { await primary.detach(target); } catch { controllerCleanupFailed = true; }
    if (selected) {
      try { await playwright.detach(); } catch { controllerCleanupFailed = true; }
    }
    if (controllerCleanupFailed && before.running && !before.ws && before.engine !== "firefox") {
      throw new Error("浏览器身份无法确认，未执行恢复关闭");
    }
    try {
      const result = await runtime.call("browser.close", {
        profileId: target,
        ...(before.ws ? { expectedEndpoint: before.ws } : {}),
      });
      if (result.closed !== true) throw new Error("浏览器关闭未确认，保留连接记录");
      primary.forgetClosed?.(target, before.ws);
      ownedProfileIds.delete(target);
      if (selected) {
        selectedProfileId = undefined;
        selectedEngine = undefined;
        selectedFirefoxTools = [];
      }
      return safeBrowserResult(result);
    } catch (error) {
      if (selected) {
        const status = await runtime.call("browser.status", { profileId: target }).catch(() => undefined);
        if (status?.running) {
          if (engine === "firefox") await selectBrowser(target, status).catch(() => {});
          else if (status.ws) await playwright.attach(status.ws).catch(() => {});
        }
      }
      throw error;
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await ensureRuntime();
    return { tools: [...ALIAS_TOOLS, ...TEMPORARY_TOOLS, UPLOAD_TOOL, AMAZON_BACKGROUND_READ_TOOL, ...AMAZON_BACKGROUND_CONTINUE_TOOLS, ...CLAUDE_TOOLS, ...primary.listTools(), ...selectedTools().map(tool => ({
      ...tool, description: `兼容补充工具；支持的普通网页操作优先使用带明确账号编号的主控制工具。${tool.description ?? ""}`,
    }))] };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name;
    const args = request.params.arguments ?? {};
    try {
      // Reconnect before dispatch only. Never replay a request that may have run.
      await ensureRuntime();
      if(TEMPORARY_TOOLS.some(tool=>tool.name===name))return toolResult(await temporary[name.slice('temporary_task_'.length)](args));
      if (name === AMAZON_BACKGROUND_READ_TOOL.name) {
        return toolResult(await backgroundRead.read(args));
      }
      if (name === 'aliasmode_amazon_continue_once') return toolResult(await backgroundContinue.start(args));
      if (name === 'aliasmode_amazon_continue_read') return toolResult(await backgroundContinue.read(args));
      if (name === 'aliasmode_amazon_continue_diagnose') return toolResult(await backgroundContinue.diagnose(args));
      if (name === 'aliasmode_amazon_refresh_bound') return toolResult(await backgroundContinue.refresh(args));
      if (name === 'aliasmode_amazon_continue_inspect') return toolResult(await backgroundContinue.inspect(args));
      if (name === UPLOAD_TOOL.name) {
        return toolResult(await uploads.upload(args));
      }
      if (CLAUDE_TOOLS.some(tool => tool.name === name)) {
        const action = name.slice("claude_task_".length);
        return toolResult(await claude[action](args, { signal: extra.signal }));
      }
      if (primary.hasTool(name)) {
        if (typeof args.profileId !== "string" || !args.profileId.trim()) throw new Error("必须明确指定账号环境");
        const status = await runtime.call("browser.status", { profileId: args.profileId });
        return await primary.callTool(name, args, status);
      }
      if (name === "aliasmode_profiles_list") {
        return toolResult(await runtime.call("profiles.list"));
      }
      if (name === "aliasmode_profiles_replace_proxies") {
        return toolResult(await runtime.call("profiles.replaceProxies", args));
      }
      if (name === "aliasmode_profile_create") {
        return toolResult(await runtime.call("profiles.create", profileInput(args)));
      }
      if (name === "aliasmode_profile_update") {
        return toolResult(await runtime.call("profiles.update", args));
      }
      if (name === "aliasmode_profile_delete") {
        return toolResult(await runtime.call("profiles.delete", { profileId: args.profileId }));
      }
      if (name === "aliasmode_browser_open") {
        const opened = await keepBrowserWithManager(runtime,await runtime.call("browser.open", {
          profileId: args.profileId,
          ...(args.headless !== undefined ? { headless: args.headless } : {}),
          ...(args.startupUrls ? { startupUrls: args.startupUrls } : {}),
        }));
        if (opened.ownedByConnection) ownedProfileIds.add(args.profileId);
        if (args.select !== false) {
          try {
            await selectBrowser(args.profileId, {
              running: true,
              ...(opened.engine === "firefox"
                ? { engine: "firefox", capabilities: opened.capabilities, headless: opened.headless }
                : { ws: opened.ws, port: opened.port, headless: opened.headless }),
            });
          } catch (error) {
            if (opened.ownedByConnection) {
              const closed = await runtime.call("browser.close", { profileId: args.profileId })
                .then(() => true, () => false);
              if (closed) ownedProfileIds.delete(args.profileId);
            }
            throw error;
          }
        }
        return toolResult(safeBrowserResult({
          profileId: opened.profileId,
          ...(opened.engine === "firefox"
            ? { engine: "firefox", capabilities: opened.capabilities }
            : { port: opened.port }),
          headless: opened.headless,
          alreadyOpen: opened.alreadyOpen,
          ...(opened.pageIdle ? {pageIdle:opened.pageIdle} : {}),
          selected: args.select !== false,
        }));
      }
      if (name === "aliasmode_browser_select") {
        return toolResult(await selectBrowser(args.profileId));
      }
      if (name === "aliasmode_browser_status") {
        const profileId = args.profileId || selectedProfileId;
        if (!profileId) throw new Error("select an open AliasMode browser first");
        const status = await runtime.call("browser.status", { profileId });
        const { ws: _ws, firefoxOwner: _firefoxOwner, ...safeStatus } = safeBrowserResult(status);
        return toolResult({ ...safeStatus, selected: profileId === selectedProfileId });
      }
      if (name === "aliasmode_browser_close" || name === "browser_close") {
        return toolResult(await closeBrowser(args.profileId));
      }
      if (!selectedProfileId) throw new Error("select an open AliasMode browser first");
      if (!selectedTools().some((tool) => tool.name === name)) {
        throw new Error(`unknown AliasMode tool: ${name}`);
      }
      if (selectedEngine === "firefox") {
        return await runtime.call("firefox.tools.call", {
          profileId: selectedProfileId,
          name,
          arguments: args,
        });
      }
      return await playwright.callTool(name, args);
    } catch (error) {
      return errorResult(error);
    }
  });

  const close = async () => {
    if (closing) return closing;
    closing = (async () => {
      diagnose("close started");
      await temporary.disconnect();
      await claude.close?.();
      await backgroundContinue.close();
      await primary.close();
      await playwright.detach();
      diagnose("playwright detached");
      await reconnecting?.catch(() => {});
      for (const profileId of [...ownedProfileIds]) {
        diagnose("owned browser close started");
        const closed = await runtime.call("browser.close", { profileId })
          .then(() => true, () => false);
        diagnose(`owned browser close finished closed=${closed}`);
        if (closed) ownedProfileIds.delete(profileId);
      }
      runtime.close();
      diagnose("runtime closed");
    })();
    return closing;
  };
  server.onclose = () => { void close(); };
  return { server, close };
}

export function sanitizeEnvironment(env = process.env) {
  const allowed = new Set([
    "APPDATA", "HOME", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "PATH",
    "ALIASMODE_APP_VERSION", "ALIASMODE_DESKTOP_EXE", "ALIASMODE_MCP_DIAGNOSTICS",
    "ALIASMODE_RUNTIME_DESCRIPTOR",
    "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE",
  ]);
  for (const key of Object.keys(env)) {
    if (!allowed.has(key.toUpperCase())) delete env[key];
  }
}

async function main() {
  sanitizeEnvironment();
  const desktopExecutable = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "AliasMode.exe",
  );
  const host = await createAliasModeMcp({ runtime: { desktopExecutable } });
  let shuttingDown = false;
  const shutdown = (event = "signal") => {
    if (shuttingDown) return;
    shuttingDown = true;
    diagnose(`shutdown requested event=${event}`);
    void host.close().finally(() => {
      diagnose("shutdown complete");
      process.exit(0);
    });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.stdin.once("end", () => shutdown("stdin-end"));
  process.stdin.once("close", () => shutdown("stdin-close"));
  await host.server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`AliasMode MCP could not start: ${safeError(error)}`);
    console.error("Run AliasMode setup again or open the app once.");
    process.exit(1);
  });
}
