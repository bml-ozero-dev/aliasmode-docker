import { networkInterfaces } from "node:os";
import { isIPv4 } from "node:net";

// One shared policy for both supported engines. Keep account storage untouched.
export const PRIVACY_REVISION = 9;
export const PRIVATE_LOCALE = "en-US";
export class PrivacyPolicyError extends Error {}

export function assessContextConsistency(samples) {
  const fields = ["userAgent", "platform", "hardwareConcurrency", "deviceMemory", "language", "languages", "timezone", "uaPlatform"];
  const required = ["page", "frame", "worker"];
  const collected = required.map(kind => samples?.find(sample => sample.kind === kind));
  if (collected.some(sample => sample?.status !== "complete" || fields.some(field => {
    const value = sample?.values?.[field];
    if (field === "languages") return !Array.isArray(value) || !value.length || value.some(v => typeof v !== "string" || !v);
    if (field === "hardwareConcurrency" || field === "deviceMemory") return !Number.isFinite(value) || value <= 0;
    return typeof value !== "string" || !value;
  }))) return { status: "unknown", differences: [] };
  const differences = [];
  for (const sample of collected.slice(1)) {
    for (const field of fields) {
      if (JSON.stringify(sample.values[field]) !== JSON.stringify(collected[0].values[field])) differences.push(`${sample.kind}.${field}`);
    }
  }
  return { status: differences.length ? "mismatch" : "complete", differences };
}

// IDs are temporary per-audit digests, never hardware identifiers stored on disk.
export function assessMediaIsolation(left, right) {
  if (left?.status !== "complete" || right?.status !== "complete"
    || !left.ids?.length || !right.ids?.length) return { status: "unknown" };
  return { status: left.ids.some(id => right.ids.includes(id)) ? "shared" : "isolated" };
}

// Shared privacy is independent of whether an environment uses a proxy.
export function hardenBrowserPreferences(prefs) {
  prefs.profile ??= {};
  prefs.profile.default_content_setting_values ??= {};
  Object.assign(prefs.profile.default_content_setting_values, {
    geolocation: 2,
    geolocation_with_options: { approximate: 2, precise: 2 },
    local_network_access: 2,
    local_network: 2,
    loopback_network: 2,
  });
  // Keep explicit site grants and stricter global blocks; never auto-grant media.
  for (const name of ["media_stream_mic", "media_stream_camera"]) {
    if (prefs.profile.default_content_setting_values[name] !== 2) {
      prefs.profile.default_content_setting_values[name] = 3;
    }
  }
  prefs.profile.content_settings ??= {};
  prefs.profile.content_settings.exceptions ??= {};
  prefs.profile.content_settings.exceptions.geolocation = {};
  prefs.profile.content_settings.exceptions.geolocation_with_options = {};
  for (const name of ["local_network_access", "local_network", "loopback_network"]) {
    prefs.profile.content_settings.exceptions[name] = {};
  }
  return prefs;
}

export function browserPrivacyFlags() {
  // Keep the stored seed/screen. Rendering, fonts, voices and media use native
  // backends instead of independently invented hardware identities or noise.
  return [
    // Reuse Chromium's native opt-outs (also used by Playwright's
    // chromiumSwitches.ts). These govern browser services, not site telemetry.
    // Keep certificate checks, Safe Browsing, updates and the sandbox enabled.
    "--metrics-recording-only",
    "--disable-breakpad",
    "--disable-background-networking",
    "--disable-features=OptimizationHints,NetworkTimeServiceQuerying",
    "--enable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets,LocalNetworkAccessChecksWebTransport,LocalNetworkAccessChecksWebRTC",
    "--disable-blink-features=LocalNetworkAccessForWebRTCOptOut",
    "--fingerprint-noise=false",
    "--fingerprint-gpu-backend=native",
    "--fingerprint-font-policy=native",
    "--fingerprint-audio-render=native",
  ];
}

// Chromium takes the last value of a repeated feature switch. An approved
// caller's BackForwardCache option must not erase our network/privacy features.
export function mergeBrowserFeatureFlags(args) {
  const prefix = "--disable-features=";
  const values = args.filter(arg => arg.startsWith(prefix))
    .flatMap(arg => arg.slice(prefix.length).split(",")).filter(Boolean);
  return values.length ? [...args.filter(arg => !arg.startsWith(prefix)),
    `${prefix}${[...new Set(values)].join(",")}`] : args;
}

export function hardenPreferences(prefs) {
  hardenBrowserPreferences(prefs);
  prefs.intl = { ...prefs.intl, accept_languages: "en-US,en", selected_languages: "en-US,en" };
  prefs.net = { ...prefs.net, network_prediction_options: 2 };
  prefs.webrtc = { ...prefs.webrtc, ip_handling_policy: "disable_non_proxied_udp" };
  return prefs;
}

export function assertBrowserPrivacySample(profile, sample) {
  const reject = message => { throw new PrivacyPolicyError(`${message}，已阻止打开账号页面。`); };
  if (!sample) reject("通用隐私检查未完成");
  if (sample.contextConsistency?.status !== "complete") reject("页面、内嵌页面与后台线程的一致性未确认");
  if (sample.geolocationPermission !== "denied") reject("定位权限保护未生效");
  for (const name of ["local-network", "loopback-network"]) {
    if (sample.networkPermissions?.[name] !== "denied") reject("本机或局域网访问保护未确认");
  }
  const boundary = sample.localNetworkBoundary;
  if (!boundary || boundary.receiverVerified !== true || boundary.status !== "complete"
    || !Array.isArray(boundary.targets) || !boundary.targets.some(target => target.kind === "loopback")) {
    reject("本机访问拦截实测未完成");
  }
  for (const target of boundary.targets) {
    if (!["loopback", "local"].includes(target.kind) || target.outcome !== "rejected"
      || target.receiverRequests !== 0 || target.reason !== "LocalNetworkAccessPermissionDenied") {
      reject("本机或局域网访问未确认由权限保护拦截");
    }
  }
  if (sample.screen?.width !== profile.screenWidth || sample.screen?.height !== profile.screenHeight) {
    reject("实际屏幕尺寸与保存的环境不一致");
  }
  const platforms = { windows: ["Win32", "Windows"], macos: ["MacIntel", "macOS"], linux: ["Linux x86_64", "Linux"] };
  const expected = platforms[profile.platformOs];
  if (expected && (sample.platform !== expected[0] || sample.uaDataPlatform !== expected[1])) {
    reject("浏览器设备平台信息不一致");
  }
  if (!Number.isInteger(sample.hardwareConcurrency) || sample.hardwareConcurrency < 1
    || !Number.isFinite(sample.deviceMemory) || sample.deviceMemory <= 0) reject("设备参数采集不完整");
  const major = sample.userAgent?.match(/Chrome\/(\d+)/)?.[1];
  if (!major || !sample.uaFullVersion || major !== sample.uaFullVersion.split(".")[0]) {
    reject("浏览器版本信息不一致或未采集到");
  }
}

export function chromiumPrivacyFlags(proxy, interfaces = networkInterfaces()) {
  // Direct profiles use normal DNS and do not opt into proxy-only restrictions.
  if (!proxy) return [];
  // Host comes from normalizeProxySpec; forbid rule syntax even for legacy data.
  if (!proxy?.host || /[\s,*~]/.test(proxy.host)) throw new PrivacyPolicyError("代理主机无效，无法应用域名解析保护。");
  // Exact numeric interface addresses need no DNS lookup. Let these reach the
  // native local-network permission check instead of the catch-all mapping.
  // Never use private-prefix wildcards: those also match public DNS names.
  const localAddresses = Object.values(interfaces).flatMap(entries => entries ?? [])
    .filter(entry => !entry.internal && entry.family === "IPv4" && isIPv4(entry.address)
      && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(entry.address))
    .map(entry => entry.address);
  const exclusions = [...new Set([proxy.host, ...localAddresses])].map(host => `EXCLUDE ${host}`).join(", ");
  return [
    `--fingerprint-locale=${PRIVATE_LOCALE}`, `--lang=${PRIVATE_LOCALE}`, "--accept-lang=en-US,en",
    // Private IP literals must be classified against the local network, not the
    // remote proxy's address space. Public-to-local requests are denied by the
    // mandatory LNA policy and live gate above; no public route bypass is added.
    "--proxy-bypass-list=10.0.0.0/8;172.16.0.0/12;192.168.0.0/16;fc00::/7",
    `--host-resolver-rules=MAP * ~NOTFOUND, ${exclusions}`,
    "--dns-prefetch-disable", "--disable-quic", "--disable-background-networking",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  ];
}

export function firefoxPrivacyConfig(config) {
  const next = { ...config };
  for (const key of Object.keys(next)) if (key.startsWith("geolocation:")) delete next[key];
  return { ...next, "locale:language": "en", "locale:region": "US", "locale:script": "Latn",
    "locale:all": "en-US, en", "navigator.language": "en-US", "navigator.languages": ["en-US", "en"] };
}

export function firefoxPrivacyPrefs() {
  return {
    "geo.enabled": false, "permissions.default.geo": 2,
    "intl.accept_languages": "en-US,en", "intl.locale.requested": "en-US",
    "network.dns.disablePrefetch": true, "network.prefetch-next": false,
    "network.dns.disablePrefetchFromHTTPS": true, "network.trr.mode": 5,
    "network.captive-portal-service.enabled": false, "network.connectivity-service.enabled": false,
    "network.predictor.enabled": false, "network.http.speculative-parallel-limit": 0,
    "network.proxy.socks_remote_dns": true, "network.proxy.failover_direct": false,
    "network.http.http3.enable": false,
    "media.peerconnection.ice.proxy_only": true,
    "media.peerconnection.ice.default_address_only": true,
    "media.peerconnection.ice.no_host": true,
  };
}

export function assertPrivateSample(profile, sample) {
  if (!sample) throw new PrivacyPolicyError("浏览器隐私检查未完成，已阻止打开账号页面。");
  const zone = value => { try { return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone; } catch { return null; } };
  if (!profile.timezone || !sample.timezone || !zone(profile.timezone) || zone(sample.timezone) !== zone(profile.timezone)) {
    throw new PrivacyPolicyError("浏览器时区与已确认的代理出口时区不一致，已阻止打开账号页面。");
  }
  if (sample.language !== PRIVATE_LOCALE || sample.languages?.[0] !== PRIVATE_LOCALE
    || sample.languages.some(value => !["en-US", "en"].includes(value))) {
    throw new PrivacyPolicyError("浏览器语言保护未生效，已阻止打开账号页面。");
  }
  for (const kind of ["document", "script", "style", "image", "font", "fetch"]) {
    const header = sample.requestLanguages?.[kind];
    if (!header) throw new PrivacyPolicyError("未采集到完整的实际请求语言，已阻止打开账号页面。");
    const requestedLanguages = header.split(",").map(value => value.trim().split(";")[0]);
    if (requestedLanguages[0] !== PRIVATE_LOCALE || requestedLanguages.some(value => !["en-US", "en"].includes(value))) {
      throw new PrivacyPolicyError("实际请求语言与环境设置不一致，已阻止打开账号页面。");
    }
  }
  assertClockConsistency(profile.timezone, sample.clockSamples);
  const rtc = sample.webRtcBoundary;
  if (!rtc || rtc.receiverVerified !== true || rtc.status !== "complete" || !Array.isArray(rtc.candidateTypes)) {
    throw new PrivacyPolicyError("实时通信防绕过检查未完成，已阻止打开账号页面。");
  }
  if (rtc.directUdpPackets !== 0 || rtc.candidateTypes.length !== 0) {
    throw new PrivacyPolicyError("实时通信出现未经代理的连接迹象，已阻止打开账号页面。");
  }
  if (sample.geolocationPermission !== "denied") throw new PrivacyPolicyError("浏览器定位权限未禁用，已阻止打开账号页面。");
}

export function assertClockConsistency(timezone, samples) {
  const epochs = [Date.UTC(2026, 0, 15, 12, 34, 56), Date.UTC(2026, 6, 15, 12, 34, 56)];
  if (!Array.isArray(samples) || samples.length !== 2) throw new PrivacyPolicyError("时间接口检查数据不完整，已阻止打开账号页面。");
  const normalize = value => String(value).replace(/[\u00a0\u202f]/g, " ");
  for (const [index, sample] of samples.entries()) {
    const epoch = epochs[index];
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(epoch).map(part => [part.type, part.value]));
    const expected = [parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second].map(Number);
    const offset = (epoch - Date.UTC(expected[0], expected[1] - 1, ...expected.slice(2))) / 60000;
    const gmt = sample.dateString?.match(/GMT([+-])(\d{2})(\d{2})/);
    const stringOffset = gmt ? (gmt[1] === "+" ? -1 : 1) * (Number(gmt[2]) * 60 + Number(gmt[3])) : NaN;
    const local = new Date(epoch).toLocaleString("en-US", { timeZone: timezone, hourCycle: "h23" });
    if (sample.epoch !== epoch || sample.offset !== offset || stringOffset !== offset
      || JSON.stringify(sample.parts) !== JSON.stringify(expected) || normalize(sample.localString) !== normalize(local)) {
      throw new PrivacyPolicyError("时间偏移或日期格式与代理时区不一致，已阻止打开账号页面。");
    }
  }
}
