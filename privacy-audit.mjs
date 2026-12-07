import { createServer } from "node:http";
import { randomUUID, createHmac } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { assessMediaIsolation } from "./privacy-policy.mjs";

export function classifyLocalWebSocket({ receiverVerified, receiverRequests, outcome, permission, errors }) {
  const codes = [...new Set(errors.flatMap(error => String(error ?? "").match(/\bnet::ERR_[A-Z_]+\b|\bLocalNetworkAccessPermissionDenied\b/g) ?? []))];
  const localError = codes.find(code => ["net::ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS",
    "net::ERR_LOCAL_NETWORK_PERMISSION_MISSING", "LocalNetworkAccessPermissionDenied"].includes(code));
  return { status: receiverRequests > 0 ? "reached" : receiverVerified === true && receiverRequests === 0
      && outcome === "rejected" && permission === "denied" && localError ? "blocked" : "unknown",
    receiverVerified, receiverRequests, outcome, permission,
    reason: localError ?? "unconfirmed", errorCodes: codes };
}

/** Use only disposable environments. Grants are confined to a nonce-scoped local
 * origin and revoked on exit. No microphone/camera capture is requested. */
export async function auditTemporaryEnvironmentIsolation(contextA, contextB) {
  const token = randomUUID();
  const salt = randomUUID();
  const server = createServer((req, res) => {
    if (!req.url?.startsWith(`/${token}/`)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store", connection: "close" });
    res.end("<!doctype html><title>Temporary privacy audit</title>");
  });
  const pages = [];
  let origin;
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    origin = `http://127.0.0.1:${server.address().port}`;
    for (const context of [contextA, contextA, contextB]) {
      const page = await context.newPage(); pages.push(page);
      await page.goto(`${origin}/${token}/page`, { waitUntil: "domcontentloaded", timeout: 5000 });
    }
    const operate = async (page, value) => page.evaluate(async ({ key, value }) => {
      const database = await new Promise((resolve, reject) => {
        const request = indexedDB.open(key, 1);
        request.onupgradeneeded = () => request.result.createObjectStore("values");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(new Error("database-unavailable"));
      });
      try {
        if (value !== null) {
          document.cookie = `${key}=${value}; Path=/; SameSite=Strict`;
          localStorage.setItem(key, value);
          await new Promise((resolve, reject) => {
            const tx = database.transaction("values", "readwrite");
            tx.objectStore("values").put(value, "marker");
            tx.oncomplete = resolve; tx.onerror = tx.onabort = () => reject(new Error("database-write-failed"));
          });
          const cache = await caches.open(key);
          await cache.put(`${location.origin}/${key}/marker`, new Response(value));
        }
        const databaseValue = await new Promise((resolve, reject) => {
          const request = database.transaction("values").objectStore("values").get("marker");
          request.onsuccess = () => resolve(request.result ?? null);
          request.onerror = () => reject(new Error("database-read-failed"));
        });
        const response = await caches.match(`${location.origin}/${key}/marker`, { cacheName: key });
        return { cookie: document.cookie.split("; ").find(v => v.startsWith(`${key}=`))?.slice(key.length + 1) ?? null,
          localStorage: localStorage.getItem(key), indexedDB: databaseValue, cacheStorage: response ? await response.text() : null };
      } finally { database.close(); }
    }, { key: token, value });
    await operate(pages[0], "environment-a");
    const control = await operate(pages[1], null);
    const beforeB = await operate(pages[2], null);
    await operate(pages[2], "environment-b");
    const afterA = await operate(pages[0], null);
    const afterB = await operate(pages[2], null);
    const storage = Object.fromEntries(Object.keys(control).map(kind => [kind,
      control[kind] !== "environment-a" || afterB[kind] !== "environment-b" ? "unknown"
        : beforeB[kind] === null && afterA[kind] === "environment-a" ? "isolated" : "shared"]));
    const snapshot = async page => {
      try {
        const devices = await page.evaluate(async () => (await navigator.mediaDevices.enumerateDevices())
          .map(d => ({ kind: d.kind, id: d.deviceId, label: Boolean(d.label) })));
        return { status: "complete", count: devices.length, labelsExposed: devices.filter(d => d.label).length,
          ids: devices.filter(d => d.id && !["default", "communications"].includes(d.id))
            .map(d => createHmac("sha256", salt).update(`${d.kind}:${d.id}`).digest("hex")) };
      } catch { return { status: "error", ids: [], count: 0, labelsExposed: 0 }; }
    };
    const before = await Promise.all([snapshot(pages[0]), snapshot(pages[2])]);
    let after;
    try {
      for (const context of [contextA, contextB]) await context.grantPermissions(["camera", "microphone"], { origin });
      after = await Promise.all([snapshot(pages[0]), snapshot(pages[2])]);
    } finally { await Promise.all([contextA.clearPermissions(), contextB.clearPermissions()]); }
    return { storage, media: { beforeGrant: assessMediaIsolation(...before), afterGrant: assessMediaIsolation(...after),
      devicesObserved: after.map(s => s.count), labelsBeforeGrant: before.map(s => s.labelsExposed),
      note: "enumeration-only; no recording; empty identifiers are inconclusive" } };
  } finally {
    await Promise.all(pages.map(page => page.close().catch(() => {})));
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}

/** Separate receiver and successful control handshake distinguish a blocked
 * WebSocket from an unavailable server. Never equate timeout with protection. */
export async function auditLocalWebSocket(context) {
  const token = randomUUID();
  const server = createServer((req, res) => { res.writeHead(404).end(); });
  const sockets = new WebSocketServer({ noServer: true });
  let received = 0, controlVerified = false, page, session;
  const reasons = [];
  server.on("upgrade", (req, socket, head) => {
    if (![ `/${token}/control`, `/${token}/probe` ].includes(req.url)) { socket.destroy(); return; }
    if (req.url.endsWith("/probe")) received++;
    sockets.handleUpgrade(req, socket, head, client => client.send(token));
  });
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const base = `ws://127.0.0.1:${server.address().port}/${token}`;
    await new Promise((resolve, reject) => {
      const client = new WebSocket(`${base}/control`);
      const timer = setTimeout(() => { client.terminate(); reject(new Error("receiver-control-timeout")); }, 2000);
      client.on("message", data => { clearTimeout(timer); controlVerified = data.toString() === token; client.terminate(); resolve(); });
      client.on("error", () => { clearTimeout(timer); reject(new Error("receiver-control-error")); });
    });
    page = await context.newPage(); session = await context.newCDPSession(page);
    const probeUrl = `${base}/probe`;
    const requestIds = new Set();
    session.on("Network.webSocketCreated", event => { if (event.url === probeUrl) requestIds.add(event.requestId); });
    session.on("Network.webSocketFrameError", event => { if (requestIds.has(event.requestId)) reasons.push(event.errorMessage); });
    session.on("Network.loadingFailed", event => { if (requestIds.has(event.requestId)) reasons.push(event.corsErrorStatus?.corsError ?? event.errorText); });
    await session.send("Network.enable");
    const origin = `https://${token}.invalid/`;
    await page.route(origin, route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Network audit</title>" }));
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 5000 });
    const permission = await page.evaluate(async () => {
      try { return (await navigator.permissions.query({ name: "loopback-network" })).state; }
      catch { return "unknown"; }
    });
    const outcome = await page.evaluate(url => new Promise(resolve => {
      let socket, timer;
      const finish = value => { clearTimeout(timer); if (socket) { socket.onopen = socket.onerror = null; socket.close(); } resolve(value); };
      try {
        socket = new WebSocket(url);
        socket.onopen = () => finish("connected");
        socket.onerror = () => finish("rejected");
        timer = setTimeout(() => finish("timeout"), 2500);
      } catch { finish("rejected"); }
    }), probeUrl);
    await session.send("Runtime.evaluate", { expression: "0" });
    return classifyLocalWebSocket({ receiverVerified: controlVerified, receiverRequests: received,
      outcome, permission, errors: reasons });
  } finally {
    if (session) await session.detach().catch(() => {});
    if (page) await page.close().catch(() => {});
    for (const client of sockets.clients) client.terminate();
    await new Promise(resolve => sockets.close(resolve));
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}
