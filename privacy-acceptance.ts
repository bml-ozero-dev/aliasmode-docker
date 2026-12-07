import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { chromium } from "playwright-core";
import { ProfileStore } from "./store.ts";
import { Launcher } from "./launcher.ts";
import { captureFingerprint } from "./fingerprint-capture.ts";
import { observedFromSample, compareAttestation } from "./fingerprint-attestation.ts";
import { auditTemporaryEnvironmentIsolation, auditLocalWebSocket } from "./privacy-audit.mjs";
import { ShadowsocksBridge } from "./local-shadowsocks.ts";

// Explicit acceptance command, never run against account pages or profile data.
// Requires the existing local service (and its managed proxy bridge) to be running.
const args = process.argv.slice(2);
const option = (name: string) => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };
const data = option("--data-root") ?? process.env.ACCOUNT_BROWSER_DATA ?? "/data/account-browser";
const proxyId = option("--proxy-profile");
if (!proxyId) throw new Error("请指定用于临时验收的代理环境编号。");
const settings = JSON.parse(readFileSync(join(data, "runtime-config.json"), "utf8"));
const db = new Database(join(data, "profiles.sqlite"), { readonly: true });
const row: any = db.query("SELECT proxy_json FROM profiles WHERE id = ? AND trashed_at = 0").get(proxyId);
db.close();
if (!row?.proxy_json) throw new Error("指定环境没有代理配置。");
const proxy = JSON.parse(row.proxy_json);
const bridge = args.includes("--standalone") ? new ShadowsocksBridge(data, () => {}) : undefined;
if (bridge) process.once("exit", () => bridge.killOnExit());
const directory = join(data, "privacy-audit"); mkdirSync(directory, { recursive: true });
const scratch = mkdtempSync(join(directory, "temporary-"));
const store = new ProfileStore(":memory:");
let sample: any;
const launcher = new Launcher({ store, dataRoot: scratch, binaryPath: settings.browserPath,
  expectedBinarySha256: settings.browserSha256, headless: true, portRange: { start: 9530, end: 9535 },
  captureFingerprint: async ws => { sample = await captureFingerprint(ws); return sample; }, log() {} });
const opened = new Set<string>();
const browsers: any[] = [];
const contexts: any[] = [];
const report: any = { ok: false, checks: [], limitations: ["temporary environments only", "no account login", "no audio/video capture"] };
let stage = "start";
try {
  if (bridge) await bridge.startAll();
  let firstSample: any;
  for (const mode of ["direct", "proxy"]) {
    stage = `${mode}-start`;
    const id = `audit${mode}`;
    store.upsertProfile({ id, name: "隐私验收临时环境", accId: "", group: "", platform: "", username: "", password: "", twofa: "",
      proxy: mode === "proxy" ? proxy : null, ua: "", timezone: mode === "proxy" ? "America/New_York" : "Asia/Shanghai",
      screenWidth: 1920, screenHeight: 1080, fingerprintSeed: 1729, platformOs: "windows", cookies: [], seeded: false, engine: "chromium" });
    opened.add(id);
    const launch = await launcher.start(id, [], { headless: true, resetStorage: false });
    if (mode === "direct") firstSample = sample;
    report.checks.push({ mode, gate: "passed", consistency: sample.contextConsistency,
      localNetwork: sample.localNetworkBoundary, geolocation: sample.geolocationPermission,
      mediaPermissions: sample.mediaPermissions, rtc: mode === "proxy" ? sample.webRtcBoundary : "direct policy" });
    const browser = await chromium.connectOverCDP(launch.ws); browsers.push(browser);
    contexts.push(browser.contexts()[0]);
    stage = `${mode}-local-websocket`;
    const websocket = await auditLocalWebSocket(contexts.at(-1));
    report.checks.push({ mode, websocket });
    if (websocket.status !== "blocked") throw new Error("本机长连接保护未确认。");
  }
  stage = "environment-isolation";
  const isolation = await auditTemporaryEnvironmentIsolation(...contexts);
  report.checks.push({ isolation });
  if (Object.values(isolation.storage).some(value => value !== "isolated")) throw new Error("环境存储隔离未通过。");
  if (isolation.media.afterGrant.status === "shared") throw new Error("临时环境之间出现相同的媒体设备标识。");
  if (isolation.media.afterGrant.status !== "isolated") report.limitations.push("media identifiers unavailable; isolation unconfirmed");
  stage = "direct-relaunch";
  await launcher.stop("auditdirect"); opened.delete("auditdirect");
  await browsers[0].close(); browsers[0] = null;
  opened.add("auditdirect");
  await launcher.start("auditdirect", [], { headless: true, resetStorage: false });
  const stability = compareAttestation(observedFromSample(firstSample), observedFromSample(sample));
  report.checks.push({ relaunch: stability.verdict, changedFields: stability.differences.map(d => d.field) });
  if (stability.verdict !== "match") throw new Error("同一内核与配置下重启后指纹发生变化。");
  report.ok = true;
} catch (error) {
  report.failedStage = stage;
  report.error = String((error as Error).message).replace(/(?:https?|socks5):\/\/[^\s]+/g, "[address omitted]").slice(0, 250);
  if (sample?.contextConsistency) report.lastConsistency = sample.contextConsistency;
  process.exitCode = 1;
} finally {
  for (const id of opened) await launcher.stop(id).catch(() => false);
  for (const browser of browsers) if (browser) await browser.close().catch(() => {});
  if (bridge) await bridge.stopAll();
  store.close();
  writeFileSync(join(directory, "latest.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
