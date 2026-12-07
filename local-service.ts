import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ProfileStore } from "./store.ts";
import { Launcher } from "./launcher.ts";
import { serveDashboard } from "./web.ts";
import { statePaths, ensureStateDirectories } from "./paths.ts";
import { AppConfigStore } from "./app-config.ts";
import { LifecycleAdmissionController } from "./lifecycle-admission.ts";
import { ManagedDesktopRuntime } from "./desktop-runtime.ts";
import { localRoutes } from "./local-routes.ts";
import { ALIASMODE_VERSION } from "./version.ts";
import { ShadowsocksBridge } from "./local-shadowsocks.ts";
import { MihomoBridge } from "./local-mihomo.ts";
import { makeWpsSyncRuntime } from "./wps-sync-runtime.ts";
import { SharedBrowserLibrary } from "./shared-browser.ts";
import { loadBasicPrivacy } from "./basic-privacy.ts";
import { AutofillBridge } from "./autofill-bridge.ts";

const paths = statePaths(process.env.ACCOUNT_BROWSER_DATA || "/data/account-browser");
ensureStateDirectories(paths);
mkdirSync(join(paths.root, "logs"), { recursive: true });
const logFile = join(paths.root, "logs", `aliasmode-${new Date().toISOString().slice(0, 10)}.log`);
function log(message: string) {
  const safe = message.replace(/(https?|socks5):\/\/[^\s/@]+@/gi, "$1://[redacted]@").replace(/[\r\n]+/g, " ");
  const line = `${new Date().toISOString()} ${safe}\n`;
  appendFileSync(logFile, line); process.stdout.write(line);
}
const settings = JSON.parse(readFileSync(join(paths.root, "runtime-config.json"), "utf8"));
const runtimePins = process.env.ACCOUNT_BROWSER_RUNTIME_PINS
  ? JSON.parse(readFileSync(process.env.ACCOUNT_BROWSER_RUNTIME_PINS, "utf8"))
  : {};
const basicPrivacy = loadBasicPrivacy(join(paths.root, "basic-privacy.json"));
const store = new ProfileStore(paths.database);
const appConfig = new AppConfigStore(paths.config);
appConfig.write({ version: 1, mode: "local", localAnalytics: false });
const admission = new LifecycleAdmissionController();
const shadowsocks = new ShadowsocksBridge(paths.root, log);
const mihomo = new MihomoBridge(paths.root, log);
process.once("exit", () => {
  shadowsocks.killOnExit();
  mihomo.killOnExit();
});
await shadowsocks.startAll();
await mihomo.start();
const sharedLibrary = new SharedBrowserLibrary(paths.root, store);
const autofill = new AutofillBridge(store, undefined, true);
autofill.listen();
const launcher = new Launcher({ localService: true, store, sharedLibrary, autofill, basicPrivacy, dataRoot: paths.profiles,
  binaryPath: settings.browserPath, expectedBinarySha256: settings.browserSha256 ?? runtimePins.chromeSha256,
  firefoxBinaryPath: settings.firefoxBinaryPath ?? runtimePins.firefox?.path,
  expectedFirefoxBinarySha256: settings.firefoxBinarySha256 ?? runtimePins.firefox?.sha256,
  nativeSchedulingProfiles: settings.nativeSchedulingProfiles,
  baseArgs: [`--aliasmode-launcher-pid=${process.pid}`,
    ...(process.platform === "linux" && (process.getuid?.() === 0 || process.env.CHROME_NO_SANDBOX === "1")
      ? ["--no-sandbox"] : [])], log });
await launcher.reconcileOrphans();
await launcher.certifySurvivors();
const wpsSync = await makeWpsSyncRuntime({ root: paths.root, store, launcher, log, sharedLibrary });
const nonce = randomBytes(32).toString("hex");
const instance = randomBytes(32).toString("hex");
let managed: ManagedDesktopRuntime;
let stopping = false;
const descriptorPath = join(paths.root, "agent-runtime.json");
async function shutdown() {
  if (stopping) return;
  stopping = true; log("正在关闭浏览器并保存会话");
  try {
    wpsSync.beforeShutdown();
    await managed.shutdown();
    autofill.close();
    await wpsSync.drain();
    await shadowsocks.stopAll();
    await mihomo.stop();
    rmSync(descriptorPath, { force: true });
    log("服务已停止"); process.exit(0);
  } catch {
    await shadowsocks.stopAll();
    await mihomo.stop();
    log("停止未完成：浏览器关闭或会话保存未确认"); process.exit(1);
  }
}
const existingLocalRoutes = localRoutes({ store, launcher, paths, admission, nonce, shadowsocks, mihomo, shutdown: () => void shutdown() });
const listenHost = process.env.LOCAL_SERVICE_HOST || settings.host || "0.0.0.0";
const server = serveDashboard({ launcher, store, paths, port: settings.port,
  hostname: listenHost, appConfig, companyWorkspace: true, lifecycleAdmission: admission, agentNonce: nonce,
  health: { version: ALIASMODE_VERSION, root: paths.root, instance }, log,
  extraRequest: async req => await wpsSync.request(req) ?? await existingLocalRoutes(req) });
managed = new ManagedDesktopRuntime({
  // Agent WebSockets remain connected while the desktop is open; close them on shutdown.
  server: { stop: () => server.stop(true), stopScripts: () => server.stopScripts() },
  admission, store, launcher, shutdownTimeoutMs: 45000,
});
let startedAt: string;
if (process.platform === "win32") {
  const identity = Bun.spawnSync(["pwsh.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    `[System.Diagnostics.Process]::GetProcessById(${process.pid}).StartTime.ToFileTimeUtc()`], { stdout: "pipe", stderr: "pipe", windowsHide: true });
  startedAt = identity.stdout.toString().trim();
  if (identity.exitCode !== 0 || !/^\d+$/.test(startedAt)) throw new Error("无法建立本机控制接口的进程身份");
} else {
  startedAt = String(Date.now());
}
writeFileSync(descriptorPath, JSON.stringify({ protocol: "aliasmode-runtime-v1", appVersion: ALIASMODE_VERSION,
  generation: instance, nonce, port: server.port, desktopPid: process.pid, sidecarPid: process.pid,
  desktopStartedAt: startedAt, readiness: "local", createdAt: Date.now() }), { mode: 0o600 });
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
log(wpsSync.status().enabled ? "本地服务已就绪，多维表格账号同步已启用" : "本地服务已就绪，多维表格账号同步待配置");
