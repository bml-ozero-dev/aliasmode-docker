import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createSocket } from "node:dgram";
import { chromium } from "playwright-core";
import { ProfileStore } from "./store.ts";
import { Launcher } from "./launcher.ts";
import { startProxyRelay } from "./proxy-relay.ts";
import { loadBasicPrivacy, applyBasicPrivacyPreferences } from "./basic-privacy.ts";
import { hardenPreferences, hardenBrowserPreferences } from "./privacy-policy.mjs";
import { captureWebRtcBoundary } from "./privacy-probe.mjs";

// Bounded, account-free check of the installed browser and real proxy route.
// NetLog is browser evidence, NOT an operating-system packet capture.
const root = process.env.ACCOUNT_BROWSER_DATA ?? "/data/account-browser";
const out = join(root, "privacy-audit"); mkdirSync(out, { recursive: true });
const temp = mkdtempSync(join(out, "channel-check-"));
const logPath = join(temp, "network.json");
const settings = JSON.parse(readFileSync(join(root, "runtime-config.json"), "utf8"));
const config = loadBasicPrivacy(join(root, "basic-privacy.json"));
const source = new ProfileStore(join(root, "profiles.sqlite"));
const profile = source.getProfile("1741fab9"); source.close();
if (!profile?.proxy) throw new Error("专用环境代理不可用");
const store = new ProfileStore(":memory:");
let relay: any, child: any, browser: any;
const report: any = { checkedAt: new Date().toISOString(), completed: false, checks: {}, limitations: [
  "Temporary empty browser profile using the configured dedicated proxy; no account traffic.",
  "Browser NetLog only; no OS packet capture and no proxy-core DNS capture.",
  "RTC receivers are local IPv4/IPv6 controls, not all possible public STUN/TURN endpoints.",
] };
const timeout = setTimeout(() => { console.log(JSON.stringify({ completed: false, stage: "time-budget" })); child?.kill(); process.exit(1); }, 55000);
const checkRtc6 = async (page: any) => {
  const socket = createSocket("udp6"); let bound = false, packets = 0;
  try {
    await new Promise<void>((resolve, reject) => { socket.once("error", reject); socket.bind(0, "::1", () => { bound = true; resolve(); }); });
    const port = socket.address().port, marker = Buffer.from("local-control");
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("IPv6 receiver control timeout")), 1000);
      socket.on("message", packet => { if (packet.equals(marker)) { clearTimeout(t); resolve(); } else packets++; });
      socket.send(marker, port, "::1", error => { if (error) { clearTimeout(t); reject(error); } });
    });
    const evidence = await page.evaluate(async (port: number) => {
      if (typeof RTCPeerConnection !== "function") return { status: "unsupported", candidateTypes: [] };
      const pc = new RTCPeerConnection({ iceServers: [{ urls: `stun:[::1]:${port}` }] });
      const candidateTypes: string[] = []; let timer: any;
      try {
        const gathered = new Promise(resolve => {
          pc.onicecandidate = event => { if (event.candidate) candidateTypes.push(event.candidate.type ?? "unknown"); else resolve("complete"); };
          pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") resolve("complete"); };
          timer = setTimeout(() => resolve("timeout"), 3000);
        });
        pc.createDataChannel("local-check"); await pc.setLocalDescription(await pc.createOffer());
        return { status: await gathered, candidateTypes };
      } catch { return { status: "error", candidateTypes }; }
      finally { clearTimeout(timer); pc.close(); }
    }, port);
    await Bun.sleep(100);
    return { ...evidence, receiverVerified: true, directUdpPackets: packets };
  } catch { return { status: "unconfirmed", receiverVerified: false }; }
  finally { if (bound) await new Promise<void>(resolve => socket.close(() => resolve())); }
};
try {
  if (profile.proxy.type === "https") throw new Error("HTTPS cannot be used by the local proxy relay");
  relay = await startProxyRelay({ ...profile.proxy, type: profile.proxy.type, port: Number(profile.proxy.port) });
  const prefs = {}; hardenBrowserPreferences(prefs); hardenPreferences(prefs);
  applyBasicPrivacyPreferences(prefs, config.environments.find(e => e.profileId === profile.id)!);
  mkdirSync(join(temp, "Default"), { recursive: true }); writeFileSync(join(temp, "Default", "Preferences"), JSON.stringify(prefs));
  const launcher = new Launcher({ localService: true, store, dataRoot: temp, basicPrivacy: config, binaryPath: settings.browserPath });
  const args = launcher.buildArgs(profile, 0, temp, [], relay.port, true);
  child = Bun.spawn([settings.browserPath, ...args, `--log-net-log=${logPath}`], { stdout: "ignore", stderr: "ignore", windowsHide: true });
  let port = ""; const deadline = Date.now() + 10000;
  while (!port && Date.now() < deadline) { try { port = readFileSync(join(temp, "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]!; } catch {} if (!port) await Bun.sleep(100); }
  if (!port) throw new Error("temporary browser start failed");
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = browser.contexts()[0], rtcPage = await context.newPage();
  const visit = async (url: string) => {
    const page = await context.newPage();
    try {
      const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 10000 });
      const text = await page.locator("body").innerText({ timeout: 1000 });
      const country = text.match(/^loc=([A-Z]{2})$/m)?.[1];
      return { status: response?.status(), country: country ?? "unconfirmed", completed: response?.ok() && !!country };
    } catch (error) { return { completed: false, error: String((error as Error).message).match(/net::[A-Z_]+/)?.[0] ?? "unconfirmed" }; }
    finally { await page.close(); }
  };
  const [web, ipv6, rtc4, rtc6] = await Promise.all([
    visit("https://www.cloudflare.com/cdn-cgi/trace"), visit("https://[2606:4700:4700::1111]/cdn-cgi/trace"),
    captureWebRtcBoundary(rtcPage), (async () => checkRtc6(await context.newPage()))(),
  ]);
  report.checks = { web, ipv6, rtc4, rtc6 };
  const protocol = await context.newCDPSession(rtcPage);
  await protocol.send("Browser.close").catch(() => {});
  await Promise.race([child.exited, Bun.sleep(3000)]);
  if (child.exitCode === null) throw new Error("network log flush unconfirmed");
  const log = JSON.parse(readFileSync(logPath, "utf8"));
  const names = Object.fromEntries(Object.entries(log.constants.logEventTypes).map(([k, v]) => [String(v), k]));
  const events = log.events ?? [];
  const dns = events.filter((e: any) => /^(DNS_TRANSACTION|HOST_RESOLVER_SYSTEM_TASK)$/.test(names[e.type] ?? ""));
  const connect = events.filter((e: any) => names[e.type] === "TCP_CONNECT_ATTEMPT");
  const remote = connect.filter((e: any) => e.params?.address && !/^(127\.|\[?::1(?:\]|:|$))/.test(e.params.address));
  const hostResolver = events.filter((e: any) => /HOST_RESOLVER/.test(names[e.type] ?? ""));
  report.checks.browserNetwork = { eventCount: events.length, resolverEventCount: hostResolver.length,
    dnsTransactionOrSystemTaskEvents: dns.length, tcpConnectAttempts: connect.length, nonLoopbackTcpAttempts: remote.length,
    evidence: "browser-events-only", osCapture: "not-available-with-current-permissions" };
  report.completed = true;
  report.allChecksConfirmed = web.completed && ipv6.completed && [rtc4, rtc6].every((r: any) =>
    r.receiverVerified && r.status === "complete" && r.directUdpPackets === 0 && !r.candidateTypes.length)
    && dns.length === 0 && remote.length === 0 && connect.length > 0;
} catch (error) { report.error = String((error as Error).message).slice(0, 180); process.exitCode = 1; }
finally {
  clearTimeout(timeout);
  if (child?.exitCode === null) { try { const session = await browser?.newBrowserCDPSession(); await session?.send("Browser.close"); } catch {} }
  if (child?.exitCode === null) child.kill();
  relay?.close(); store.close(); rmSync(logPath, { force: true });
  writeFileSync(join(out, "channels-latest.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report)); process.exit(process.exitCode ?? 0);
}
