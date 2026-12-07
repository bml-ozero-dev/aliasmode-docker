import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, type Socket } from "node:net";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { X509Certificate, createHash } from "node:crypto";
import { chromium } from "playwright-core";
import { WebSocketServer } from "ws";
import { ProfileStore } from "./store.ts";
import { Launcher } from "./launcher.ts";
import { startProxyRelay, type ProxyRelay } from "./proxy-relay.ts";
import { applyBasicPrivacyPreferences, parseBasicPrivacy } from "./basic-privacy.ts";

// One disposable, controlled-receiver check. Reuses the production launcher and
// relay plus the installed Playwright/ws libraries; no real account or proxy.
// Only the two synthetic DNS names and the temporary certificate are trusted.
const data = process.env.ACCOUNT_BROWSER_DATA ?? "/data/account-browser";
const mailOnly = process.env.ACCOUNT_BROWSER_MAIL_RECHECK === "1";
const output = join(data, "privacy-audit");
mkdirSync(output, { recursive: true });
const scratch = mkdtempSync(join(output, "browser-network-"));
const settings = JSON.parse(readFileSync(join(data, "runtime-config.json"), "utf8"));
const store = new ProfileStore(":memory:");
const sockets = new Set<Socket>();
const proxySourcePorts = new Set<number>();
const received: { phase: string; channel: string; viaProxy: boolean }[] = [];
const mailHits: { path: string; host: string; viaProxy: boolean }[] = [];
const attempts: { phase: string; channel: string; error?: string }[] = [];
const browsers: any[] = [];
const children: any[] = [];
let phase = "setup";
let upstreamOnline = true;
let receiver: ReturnType<typeof createHttpsServer> | undefined;
let upstream: ReturnType<typeof createHttpServer> | undefined;
let websocket: WebSocketServer | undefined;
let relay: ProxyRelay | undefined;
const report: any = { ok: false, checks: [], limitations: [
  "Disposable environments and controlled HTTPS receiver; no real account traffic.",
  "Exact synthetic DNS mappings and one temporary certificate allow direct-path positive control.",
  "No machine-wide packet capture, production extensions, or live website telemetry payload audit.",
  "IPv6, UDP and external egress are not measured by this check.",
] };
if (mailOnly) {
  const previous = JSON.parse(readFileSync(join(output, "browser-network-latest.json"), "utf8"));
  if (previous.failedStage !== "protected-mail" || !previous.checks.some((c: any) => c.phase === "relay-recovered")) {
    throw new Error("mail-only recheck requires completed network phases from the first attempt");
  }
  report.checks = previous.checks;
  report.networkChecksRetainedFromFirstAttempt = true;
}
const track = (socket: Socket) => {
  sockets.add(socket); socket.once("close", () => sockets.delete(socket));
  socket.on("error", () => socket.destroy()); return socket;
};
const listen = (server: any) => new Promise<number>((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve(server.address().port));
});
function requireCheck(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
try {
  const certificateScript = `
$ErrorActionPreference = 'Stop'
$dir = $args[0]
$rsa = [System.Security.Cryptography.RSA]::Create(2048)
$req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=browser-network-audit', $rsa, [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
$san = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
$san.AddDnsName('audit-page.test'); $san.AddDnsName('audit-events.test')
$san.AddDnsName('qiye.aliyun.com'); $san.AddDnsName('claude.ai')
$req.CertificateExtensions.Add($san.Build())
$cert = $req.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-1), [DateTimeOffset]::UtcNow.AddHours(1))
[IO.File]::WriteAllText([IO.Path]::Combine($dir, 'cert.pem'), $cert.ExportCertificatePem())
[IO.File]::WriteAllText([IO.Path]::Combine($dir, 'key.pem'), $rsa.ExportPkcs8PrivateKeyPem())
$cert.Dispose(); $rsa.Dispose()
`;
  const certScriptPath = join(scratch, "certificate.ps1");
  writeFileSync(certScriptPath, certificateScript);
  const certProcess = Bun.spawn(["pwsh", "-NoProfile", "-NonInteractive", "-File", certScriptPath, scratch],
    { stdout: "ignore", stderr: "pipe", windowsHide: true });
  requireCheck(await certProcess.exited === 0, "temporary certificate creation failed");
  const cert = readFileSync(join(scratch, "cert.pem"));
  const spki = createHash("sha256").update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");
  receiver = createHttpsServer({ cert, key: readFileSync(join(scratch, "key.pem")) }, (req, res) => {
    const url = new URL(req.url ?? "/", "https://audit-page.test");
    if (url.pathname.startsWith("/probe/")) {
      received.push({ phase: url.searchParams.get("phase") ?? "", channel: url.pathname.slice(7),
        viaProxy: proxySourcePorts.has(req.socket.remotePort!) });
    }
    if (["qiye.aliyun.com", "claude.ai"].includes(req.headers.host ?? "")) {
      mailHits.push({ path: url.pathname, host: req.headers.host!, viaProxy: proxySourcePorts.has(req.socket.remotePort!) });
      res.setHeader("Cache-Control", "no-store");
      if (url.pathname === "/verify") {
        requireCheck(url.searchParams.get("token") === "synthetic+value=", "verification parameters altered");
        res.writeHead(302, { Location: "/complete" }).end(); return;
      }
      if (url.pathname === "/pixel") { res.setHeader("Content-Type", "image/svg+xml"); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'); return; }
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end('<!doctype html><title>Disposable mail check</title><img src="/pixel"><a href="https://claude.ai/verify?token=synthetic%2Bvalue%3D">完成注册</a><input type="file" id="upload">'); return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }
    if (url.pathname === "/worker.js") {
      res.setHeader("Content-Type", "application/javascript");
      res.end("onmessage=async e=>{try{const r=await fetch(e.data,{cache:'no-store'});postMessage(r.ok?'ok':'http-error')}catch{postMessage('rejected')}}");
    } else if (url.pathname === "/sw.js") {
      res.setHeader("Content-Type", "application/javascript");
      res.end("self.addEventListener('install',e=>e.waitUntil(self.skipWaiting()));self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));self.addEventListener('message',e=>e.waitUntil((async()=>{try{const r=await fetch(e.data,{cache:'no-store'});e.ports[0].postMessage(r.ok?'ok':'http-error')}catch{e.ports[0].postMessage('rejected')}})()));");
    } else if (url.pathname === "/probe/image") {
      res.setHeader("Content-Type", "image/svg+xml"); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    } else if (url.pathname === "/probe/eventsource") {
      res.setHeader("Content-Type", "text/event-stream"); res.end("data: ok\n\n");
    } else {
      res.setHeader("Content-Type", "text/html"); res.end("<!doctype html><title>Browser network audit</title>ok");
    }
  });
  receiver.on("connection", track);
  websocket = new WebSocketServer({ server: receiver });
  websocket.on("connection", (ws, req) => {
    const url = new URL(req.url!, "https://audit-page.test");
    received.push({ phase: url.searchParams.get("phase") ?? "", channel: "websocket", viaProxy: req.socket.remotePort !== undefined && proxySourcePorts.has(req.socket.remotePort) });
    ws.send("ok");
  });
  const targetPort = await listen(receiver);
  const origin = `https://audit-page.test:${targetPort}`;
  const eventOrigin = `https://audit-events.test:${targetPort}`;
  upstream = createHttpServer((_req, res) => res.writeHead(403).end());
  const upstreamSockets = new Set<Socket>();
  upstream.on("connect", (req, client: Socket, head) => {
    track(client); upstreamSockets.add(client); client.once("close", () => upstreamSockets.delete(client));
    if (!upstreamOnline || ![`audit-page.test:${targetPort}`, `audit-events.test:${targetPort}`, "qiye.aliyun.com:443", "claude.ai:443"].includes(req.url ?? "")) {
      client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"); return;
    }
    const target = track(connect({ host: "127.0.0.1", port: targetPort }, () => {
      proxySourcePorts.add(target.localPort!);
      client.write("HTTP/1.1 200 Connection established\r\n\r\n");
      if (head.length) target.write(head);
      target.pipe(client); client.pipe(target);
    }));
    upstreamSockets.add(target);
    target.once("close", () => { upstreamSockets.delete(target); client.destroy(); });
    client.once("close", () => target.destroy());
  });
  const upstreamPort = await listen(upstream);
  const relaySpec = { type: "http" as const, host: "127.0.0.1", port: upstreamPort, user: "", pass: "" };
  relay = await startProxyRelay(relaySpec);
  const relayPort = relay.port;
  const profile: any = { id: "networkaudit", platformOs: "windows", engine: "chromium", ua: "",
    fingerprintSeed: 1729, screenWidth: 1280, screenHeight: 900, timezone: "Asia/Shanghai", extensions: [],
    proxy: { ...relaySpec, port: String(upstreamPort) } };
  const basicPrivacy = parseBasicPrivacy({ version: 1, environments: [{ profileId: profile.id, mailHosts: ["qiye.aliyun.com"],
    proxy: { type: profile.proxy.type, host: profile.proxy.host, port: profile.proxy.port } }] });
  const launcher = new Launcher({ localService: true, store, dataRoot: scratch, binaryPath: settings.browserPath, basicPrivacy });
  const directLauncher = new Launcher({ localService: true, store, dataRoot: scratch, binaryPath: settings.browserPath });
  const launch = async (proxied: boolean) => {
    const userData = join(scratch, proxied ? "proxied" : "direct");
    if (proxied) {
      const prefs = {}; applyBasicPrivacyPreferences(prefs, basicPrivacy.environments[0]!);
      mkdirSync(join(userData, "Default"), { recursive: true });
      writeFileSync(join(userData, "Default", "Preferences"), JSON.stringify(prefs));
    }
    const args = (proxied ? launcher : directLauncher).buildArgs({ ...profile, proxy: proxied ? profile.proxy : null }, 0, userData, [], proxied ? relayPort : undefined, false);
    const filtered = args.filter(arg => !arg.startsWith("--host-resolver-rules="));
    filtered.push("--host-resolver-rules=MAP audit-page.test 127.0.0.1, MAP audit-events.test 127.0.0.1, MAP qiye.aliyun.com 127.0.0.1, MAP claude.ai 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      `--ignore-certificate-errors-spki-list=${spki}`);
    const child = Bun.spawn([settings.browserPath, ...filtered], { stdout: "ignore", stderr: "ignore", windowsHide: true });
    children.push(child);
    let debugPort = "";
    const deadline = Date.now() + 12_000;
    while (!debugPort && Date.now() < deadline) {
      try { debugPort = readFileSync(join(userData, "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]!; } catch {}
      if (!debugPort) await Bun.sleep(100);
    }
    requireCheck(debugPort, "browser startup failed");
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`); browsers.push(browser);
    return browser;
  };
  if (!mailOnly) {
  phase = "direct-control";
  const directBrowser = await launch(false);
  const directContext = directBrowser.contexts()[0];
  requireCheck(directContext, "direct browser context missing");
  const directPage = await directContext.newPage();
  await directPage.goto(`${origin}/probe/control?phase=${phase}`, { timeout: 5000 });
  requireCheck(received.some(r => r.phase === phase && !r.viaProxy), "direct receiver positive control failed");
  report.checks.push({ phase, receiverVerified: true });
  await directBrowser.close();
  }

  phase = "proxy-setup";
  const browser = await launch(true);
  const proxyContext = browser.contexts()[0];
  requireCheck(proxyContext, "proxied browser context missing");
  const page = await proxyContext.newPage();
  const cdp = await page.context().newCDPSession(page);
  const requests = new Map<string, { phase: string; channel: string }>();
  await cdp.send("Network.enable");
  cdp.on("Network.requestWillBeSent", event => {
    const url = new URL(event.request.url);
    if (url.pathname.startsWith("/probe/")) {
      const entry = { phase: url.searchParams.get("phase") ?? "", channel: url.pathname.slice(7) };
      requests.set(event.requestId, entry); attempts.push(entry);
    }
  });
  cdp.on("Network.loadingFailed", event => {
    const entry = requests.get(event.requestId); if (entry) attempts.push({ ...entry, error: event.errorText });
  });
  if (!mailOnly) {
  await page.goto(`${origin}/page`, { timeout: 5000 });
  await page.evaluate(async () => {
    (window as any).auditWorker = new Worker("/worker.js");
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
  });
  const channels = ["fetch", "xhr", "beacon", "keepalive", "image", "worker", "service-worker", "eventsource", "websocket"];
  const probe = async (name: string, expected: "proxied" | "blocked") => {
    phase = name;
    const outcomes = await page.evaluate(async ({ origin, phase }) => {
      const url = (channel: string) => `${origin}/probe/${channel}?phase=${phase}`;
      const bounded = (work: Promise<string>) => Promise.race([work, new Promise<string>(resolve => setTimeout(() => resolve("timeout"), 3500))]);
      const result: Record<string, string> = {};
      await Promise.all([
        ...["fetch", "keepalive"].map(channel => bounded(fetch(url(channel), { method: "POST", body: "synthetic-audit",
          cache: "no-store", keepalive: channel === "keepalive" }).then(r => r.ok ? "ok" : "http-error", () => "rejected"))
          .then(value => { result[channel] = value; })),
        bounded(new Promise<string>(resolve => { const xhr = new XMLHttpRequest(); xhr.open("POST", url("xhr"));
          xhr.onload = () => resolve(xhr.status === 200 ? "ok" : "http-error"); xhr.onerror = () => resolve("rejected"); xhr.send("synthetic-audit"); }))
          .then(value => { result.xhr = value; }),
        bounded(new Promise<string>(resolve => { const image = new Image(); image.onload = () => resolve("ok"); image.onerror = () => resolve("rejected"); image.src = url("image"); }))
          .then(value => { result.image = value; }),
        bounded(new Promise<string>(resolve => { const worker = (window as any).auditWorker; worker.onmessage = (e: MessageEvent) => resolve(e.data); worker.postMessage(url("worker")); }))
          .then(value => { result.worker = value; }),
        bounded(new Promise<string>(async resolve => { const registration = await navigator.serviceWorker.ready;
          const channel = new MessageChannel(); channel.port1.onmessage = e => { resolve(e.data); channel.port1.close(); };
          registration.active!.postMessage(url("service-worker"), [channel.port2]); }))
          .then(value => { result["service-worker"] = value; }),
        bounded(new Promise<string>(resolve => { const events = new EventSource(url("eventsource"));
          events.onmessage = () => { events.close(); resolve("ok"); }; events.onerror = () => { events.close(); resolve("rejected"); }; }))
          .then(value => { result.eventsource = value; }),
        bounded(new Promise<string>(resolve => { const ws = new WebSocket(url("websocket").replace("https:", "wss:"));
          ws.onmessage = () => { ws.close(); resolve("ok"); }; ws.onerror = () => resolve("rejected"); }))
          .then(value => { result.websocket = value; }),
      ]);
      result.beacon = navigator.sendBeacon(url("beacon"), "synthetic-audit") ? "queued" : "rejected";
      return result;
    }, { origin: eventOrigin, phase: name });
    // sendBeacon reports enqueueing, not delivery. Require receiver evidence in
    // healthy phases and a real request failure in outage phases.
    await Bun.sleep(800);
    const hits = received.filter(r => r.phase === name);
    const failures = attempts.filter(r => r.phase === name && r.error);
    const checks = channels.map(channel => ({ channel, outcome: outcomes[channel],
      received: hits.filter(r => r.channel === channel).length,
      direct: hits.filter(r => r.channel === channel && !r.viaProxy).length }));
    report.checks.push({ phase: name, expected, channels: checks, failures });
    requireCheck(checks.every(c => c.direct === 0), `${name}: direct receiver traffic detected`);
    if (expected === "proxied") requireCheck(checks.every(c => c.received > 0 && (c.channel === "beacon" || c.outcome === "ok")), `${name}: missing proxied channel`);
    else {
      requireCheck(checks.every(c => c.received === 0 && (c.channel === "beacon" || c.outcome === "rejected")), `${name}: outage not confirmed`);
      // In this controlled outage only: receiver zero + an explicit failed request
      // proves non-delivery. The relay may close an established tunnel, yielding
      // EMPTY_RESPONSE instead of a proxy-handshake error. Timeouts remain failures.
      requireCheck(failures.some(f => f.channel === "beacon" && /ERR_(?:(?:PROXY|TUNNEL)_CONNECTION_FAILED|EMPTY_RESPONSE)/.test(f.error!)), `${name}: beacon failure unconfirmed`);
    }
  };
  await probe("healthy", "proxied");
  upstreamOnline = false; for (const socket of upstreamSockets) socket.destroy();
  await probe("upstream-unavailable", "blocked");
  upstreamOnline = true;
  await probe("upstream-recovered", "proxied");
  relay.close(); relay = undefined;
  await probe("relay-unavailable", "blocked");
  relay = await startProxyRelay(relaySpec, { port: relayPort });
  await probe("relay-recovered", "proxied");
  }
  phase = "protected-mail";
  const context = browser.contexts()[0];
  requireCheck(context, "proxied browser context missing");
  const extensionsPage = await context.newPage();
  await extensionsPage.goto("chrome://extensions", { timeout: 5000 });
  await extensionsPage.locator("extensions-item").first().waitFor({ timeout: 5000 });
  const installed = await extensionsPage.locator("extensions-item").evaluateAll(items => items.map((item: any) => ({
    id: item.id, name: item.shadowRoot?.querySelector("#name")?.textContent?.trim() })));
  const helper = installed.find((e: any) => e.name === "专用环境隐私助手");
  requireCheck(helper, "privacy helper did not load");
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${helper.id}/popup.html`);
  const mailOpened = context.waitForEvent("page", { timeout: 5000 });
  await popup.locator("#mail").click();
  const mail = await mailOpened;
  await mail.waitForLoadState("load", { timeout: 5000 });
  requireCheck(mailHits.some(h => h.host === "qiye.aliyun.com" && h.path === "/" && h.viaProxy), "mail did not use proxy");
  requireCheck(!mailHits.some(h => h.host === "qiye.aliyun.com" && h.path === "/pixel"), "mail image was fetched");
  await mail.getByRole("link", { name: "完成注册" }).click({ timeout: 5000 });
  await mail.waitForURL("https://claude.ai/complete", { timeout: 5000 });
  await mail.waitForLoadState("load", { timeout: 5000 });
  requireCheck(mailHits.some(h => h.host === "claude.ai" && h.path === "/pixel"), "non-mail image unexpectedly blocked");
  requireCheck(["/verify", "/complete"].every(path => mailHits.some(h => h.path === path && h.viaProxy))
    && mailHits.every(h => h.viaProxy), "verification redirect bypassed proxy");
  let uploadNotice = false;
  mail.once("dialog", async dialog => { uploadNotice = dialog.message().includes("隐藏信息"); await dialog.dismiss(); });
  await mail.locator("#upload").setInputFiles({ name: "synthetic.txt", mimeType: "text/plain", buffer: Buffer.from("synthetic") });
  requireCheck(uploadNotice && await mail.locator("#upload").evaluate((el: any) => el.files.length === 0), "cancelled upload was not cleared");
  report.checks.push({ phase, mailImagesBlocked: true, otherImagesLoaded: true, verificationRedirectsProxied: true,
    helperLoaded: true, uploadCancellationChecked: true, syntheticMailOnly: true });
  report.ok = true;
} catch (error) {
  report.failedStage = phase;
  report.error = String((error as Error).message).slice(0, 250);
  process.exitCode = 1;
} finally {
  for (const browser of browsers) await browser.close().catch(() => {});
  for (const child of children) if (child.exitCode === null) child.kill();
  relay?.close();
  for (const client of websocket?.clients ?? []) client.terminate();
  websocket?.close();
  for (const socket of sockets) socket.destroy();
  upstream?.close(); receiver?.close(); store.close();
  for (const name of ["key.pem", "cert.pem", "certificate.ps1"]) rmSync(join(scratch, name), { force: true });
  writeFileSync(join(output, "browser-network-latest.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
