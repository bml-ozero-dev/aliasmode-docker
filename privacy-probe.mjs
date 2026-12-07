import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { assessContextConsistency } from "./privacy-policy.mjs";

// Serialized unchanged into each browser realm; do not read account pages.
function realmFingerprint() {
  const n = globalThis.navigator;
  return { userAgent: n.userAgent, platform: n.platform, hardwareConcurrency: n.hardwareConcurrency,
    deviceMemory: n.deviceMemory, language: n.language, languages: Array.from(n.languages),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, uaPlatform: n.userAgentData?.platform };
}

export async function captureContextConsistency(page) {
  try {
    const samples = await page.evaluate(async source => {
      const samples = [];
      try { samples.push({ kind: "page", status: "complete", values: (0, eval)(`(${source})()`) }); }
      catch { samples.push({ kind: "page", status: "error" }); }
      const frame = document.createElement("iframe");
      try {
        document.body.appendChild(frame);
        samples.push({ kind: "frame", status: "complete", values: frame.contentWindow.eval(`(${source})()`) });
      } catch { samples.push({ kind: "frame", status: "error" }); }
      finally { frame.remove(); }
      let worker, url, timer;
      try {
        url = URL.createObjectURL(new Blob([`try { postMessage({status:"complete",values:(${source})()}); } catch { postMessage({status:"error"}); }`], { type: "text/javascript" }));
        samples.push(await new Promise(resolve => {
          worker = new Worker(url);
          worker.onmessage = event => resolve({ kind: "worker", ...event.data });
          worker.onerror = () => resolve({ kind: "worker", status: "error" });
          timer = setTimeout(() => resolve({ kind: "worker", status: "timeout" }), 2000);
        }));
      } catch { samples.push({ kind: "worker", status: "error" }); }
      finally { clearTimeout(timer); worker?.terminate(); if (url) URL.revokeObjectURL(url); }
      return samples;
    }, realmFingerprint.toString());
    return assessContextConsistency(samples);
  } catch { return { status: "unknown", differences: [] }; }
}

/** A synthetic public page attempts only our nonce-protected local receivers.
 * Generic network errors and timeouts are not evidence of permission blocking.
 * No account page, external endpoint, or intercepted target request is used.
 */
export async function captureLocalNetworkBoundary(context) {
  const token = randomUUID();
  const counts = { loopback: 0, local: 0 };
  const localAddress = Object.values(networkInterfaces()).flat().find(address => address
    && !address.internal && address.family === "IPv4"
    && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address.address))?.address;
  const server = createServer((req, res) => {
    const kind = req.url?.split("/")[2];
    if (!req.url?.startsWith(`/${token}/`)) { res.writeHead(404).end(); return; }
    if (Object.hasOwn(counts, kind)) counts[kind]++;
    res.writeHead(200, { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", "Connection": "close" });
    res.end(token);
  });
  let page, session;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, localAddress ? "0.0.0.0" : "127.0.0.1", resolve);
    });
    const port = server.address().port;
    const control = await fetch(`http://127.0.0.1:${port}/${token}/control`, { signal: AbortSignal.timeout(2000) });
    if (await control.text() !== token) throw new Error("local receiver control failed");
    const targets = [{ kind: "loopback", url: `http://127.0.0.1:${port}/${token}/loopback` }];
    if (localAddress) targets.push({ kind: "local", url: `http://${localAddress}:${port}/${token}/local` });
    page = await context.newPage();
    session = await context.newCDPSession(page);
    const requests = new Map();
    const failures = new Map();
    session.on("Network.requestWillBeSent", event => {
      const target = targets.find(target => target.url === event.request.url);
      if (target) requests.set(event.requestId, target.kind);
    });
    session.on("Network.loadingFailed", event => {
      failures.set(event.requestId, event.corsErrorStatus?.corsError || event.errorText || "unknown");
    });
    await session.send("Network.enable");
    const origin = `https://${token}.invalid/?__aliasmode_fingerprint__=1`;
    await page.route(origin, route => route.fulfill({
      status: 200, contentType: "text/html", headers: { "cache-control": "no-store" },
      body: "<!doctype html><meta charset=utf-8><title>Privacy boundary check</title>",
    }));
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 5000 });
    const outcomes = await page.evaluate(async targets => Promise.all(targets.map(async target => {
      try {
        await fetch(target.url, { mode: "no-cors", cache: "no-store", signal: AbortSignal.timeout(2500) });
        return { kind: target.kind, outcome: "received" };
      } catch (error) {
        return { kind: target.kind, outcome: error?.name === "TimeoutError" ? "timeout" : "rejected" };
      }
    })), targets);
    // Flush protocol events before closing the page; do not infer a cause from ERR_FAILED.
    await session.send("Runtime.evaluate", { expression: "0" });
    return { status: "complete", receiverVerified: true, targets: outcomes.map(target => ({
      ...target, receiverRequests: counts[target.kind],
      reason: [...requests].filter(([, kind]) => kind === target.kind).map(([id]) => failures.get(id)).find(Boolean) || "unknown",
    })) };
  } finally {
    try { if (session) await session.detach(); }
    finally {
      try { if (page) await page.close(); }
      finally {
        server.closeAllConnections();
        if (server.listening) await new Promise(resolve => server.close(resolve));
      }
    }
  }
}

// Only a loopback receiver is contacted. A broken policy cannot expose a real
// account or send the probe to an external STUN service.
export async function captureWebRtcBoundary(page) {
  const socket = createSocket("udp4");
  let directUdpPackets = 0;
  let listening = false;
  try {
    await new Promise((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, "127.0.0.1", () => { listening = true; resolve(); });
    });
    const port = socket.address().port;
    const control = Buffer.from(randomUUID());
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("local UDP receiver unavailable")), 1000);
      socket.on("message", packet => {
        if (packet.equals(control)) { clearTimeout(timer); resolve(); }
        else directUdpPackets++;
      });
      socket.send(control, port, "127.0.0.1", error => { if (error) { clearTimeout(timer); reject(error); } });
    });
    const result = await page.evaluate(async port => {
      if (typeof RTCPeerConnection !== "function") return { status: "unsupported", candidateTypes: [] };
      const pc = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${port}` }] });
      const candidateTypes = [];
      let timer;
      try {
        const gathered = new Promise(resolve => {
          pc.onicecandidate = event => {
            if (event.candidate) candidateTypes.push(event.candidate.type || event.candidate.candidate.match(/ typ (\w+)/)?.[1] || "unknown");
            else resolve("complete");
          };
          pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") resolve("complete"); };
          timer = setTimeout(() => resolve("timeout"), 3000);
        });
        pc.createDataChannel("privacy-probe");
        await pc.setLocalDescription(await pc.createOffer());
        return { status: await gathered, candidateTypes };
      } catch { return { status: "error", candidateTypes }; }
      finally { clearTimeout(timer); pc.close(); }
    }, port);
    // Allow already-sent packets to reach the receiving socket before counting.
    await new Promise(resolve => setTimeout(resolve, 100));
    return { ...result, receiverVerified: true, directUdpPackets };
  } finally {
    if (listening) await new Promise(resolve => socket.close(resolve));
    else socket.close();
  }
}

/** Receive real browser requests; intercepted requests are not wire evidence. */
export async function capturePrivateFingerprint(context, script, timeout = 15000) {
  const token = randomUUID();
  const languages = {};
  const resources = {
    document: ["text/html", `<!doctype html><meta charset="utf-8"><title>Privacy check</title><link rel="stylesheet" href="style"><script src="script"></script><img src="image"><span style="font-family:probe">probe</span>`],
    style: ["text/css", "@font-face{font-family:probe;src:url(font)}"],
    script: ["text/javascript", "globalThis.privacyScriptLoaded=true"],
    image: ["image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'],
    font: ["font/woff2", "probe"],
    fetch: ["text/plain", "ok"],
  };
  const server = createServer((req, res) => {
    const key = req.url?.split("?")[0].slice(`/${token}/`.length);
    if (!req.url?.startsWith(`/${token}/`) || !resources[key]) { res.writeHead(404).end(); return; }
    languages[key] = req.headers["accept-language"] ?? "";
    res.writeHead(200, { "content-type": resources[key][0], "cache-control": "no-store", "connection": "close" });
    res.end(resources[key][1]);
  });
  let page;
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const url = `http://127.0.0.1:${server.address().port}/${token}/document?__aliasmode_fingerprint__=1`;
    page = await context.newPage();
    await page.goto(url, { waitUntil: "load", timeout });
    await page.evaluate(async () => {
      await fetch("fetch", { cache: "no-store" });
      await document.fonts.ready;
    });
    const sample = await page.evaluate(script);
    const contextConsistency = context.browser()?.browserType().name() === "chromium"
      ? await captureContextConsistency(page) : undefined;
    const webRtcBoundary = await captureWebRtcBoundary(page);
    const localNetworkBoundary = context.browser()?.browserType().name() === "chromium"
      ? await captureLocalNetworkBoundary(context) : undefined;
    return { ...sample, contextConsistency, acceptLanguage: languages.document, requestLanguages: languages, webRtcBoundary, localNetworkBoundary };
  } finally {
    try { if (page) await page.close(); }
    finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
}
