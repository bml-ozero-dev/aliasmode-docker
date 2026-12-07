import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Profile } from "./types.ts";

export const BASIC_PRIVACY_REVISION = 1;
export interface BasicPrivacyRule {
  profileId: string;
  mailHosts: string[];
  proxy: { type: string; host: string; port: string };
}
export interface BasicPrivacyConfig { version: 1; environments: BasicPrivacyRule[] }

export function parseBasicPrivacy(value: any): BasicPrivacyConfig {
  const bad = () => { throw new Error("专用环境防护配置无效，已停止加载"); };
  if (value?.version !== 1 || !Array.isArray(value.environments)) bad();
  const seen = new Set<string>();
  const environments = value.environments.map((entry: any) => {
    if (!entry || !/^[a-zA-Z0-9_-]+$/.test(entry.profileId) || seen.has(entry.profileId)) bad();
    seen.add(entry.profileId);
    if (!Array.isArray(entry.mailHosts) || !entry.mailHosts.length || entry.mailHosts.some((h: any) =>
      typeof h !== "string" || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(h))) bad();
    const p = entry.proxy;
    if (!p || !["http", "https", "socks5"].includes(p.type) || typeof p.host !== "string"
      || !p.host || /[\s,/*~]/.test(p.host) || !/^\d+$/.test(p.port) || +p.port < 1 || +p.port > 65535) bad();
    return { profileId: entry.profileId, mailHosts: [...new Set<string>(entry.mailHosts)],
      proxy: { type: p.type, host: p.host, port: String(p.port) } };
  });
  return { version: 1, environments };
}

export function loadBasicPrivacy(path: string): BasicPrivacyConfig {
  // This deployment requires this file: missing/corrupt policy must not silently disable protection.
  try { return parseBasicPrivacy(JSON.parse(readFileSync(path, "utf8"))); }
  catch { throw new Error("专用环境防护配置缺失或损坏，服务未启动"); }
}
export const basicPrivacyRule = (config: BasicPrivacyConfig | undefined, id: string) => config?.environments.find(e => e.profileId === id);

export function assertBasicPrivacy(profile: Profile, rule: BasicPrivacyRule | undefined): void {
  if (!rule) return;
  if ((profile.engine ?? "chromium") !== "chromium") throw new Error("该专用环境的防护只适用于当前谷歌内核，已阻止更换内核后直接打开");
  if (!profile.proxy || profile.proxyError || ["type", "host", "port"].some(k =>
    String((profile.proxy as any)[k]) !== String((rule.proxy as any)[k]))) {
    throw new Error("专用环境必须使用已指定代理，已阻止直连或未经确认的代理变更");
  }
}

export function applyBasicPrivacyPreferences(prefs: any, rule: BasicPrivacyRule): void {
  prefs.profile ??= {};
  prefs.profile.default_content_setting_values ??= {};
  Object.assign(prefs.profile.default_content_setting_values, { media_stream_mic: 2, media_stream_camera: 2 });
  prefs.profile.content_settings ??= {};
  const exceptions = prefs.profile.content_settings.exceptions ??= {};
  exceptions.media_stream_mic = {};
  exceptions.media_stream_camera = {};
  exceptions.images ??= {};
  for (const host of rule.mailHosts) {
    exceptions.images[`https://${host},*`] = { setting: 2 };
    exceptions.images[`http://${host},*`] = { setting: 2 };
  }
  prefs.net = { ...prefs.net, network_prediction_options: 2 };
  prefs.dns_over_https = { ...prefs.dns_over_https, mode: "off", templates: "" };
  prefs.webrtc = { ...prefs.webrtc, ip_handling_policy: "disable_non_proxied_udp" };
}

// Local parsing only; never fetch, expand, log, persist, or remove verification parameters.
export function verificationUrl(input: string): string {
  const text = typeof input === "string" ? input.trim() : "";
  const bad = () => { throw new Error("请粘贴官方邮件里的完整加密验证链接"); };
  if (!text || text.length > 32768 || /[\s\u0000-\u001f\u007f]/.test(text)) bad();
  let url: URL;
  try { url = new URL(text); } catch { return bad() as never; }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) bad();
  if (!["claude.ai", "claude.com", "anthropic.com"].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))) bad();
  return text;
}

// User disabled upload confirmation. Keep the legacy file inert for profiles
// whose already-loaded extension manifest still refers to upload.js.
export const UPLOAD_NOTICE = "";

export function preparePrivacyHelper(userDataDir: string, rule: BasicPrivacyRule): string {
  const dir = join(userDataDir, "account-privacy-helper");
  mkdirSync(dir, { recursive: true });
  const manifest = { manifest_version: 3, name: "专用环境隐私助手", version: "1.0.0",
    description: "在当前环境打开邮箱和验证链接。",
    action: { default_title: "邮箱与验证链接", default_popup: "popup.html" } };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, "upload.js"), UPLOAD_NOTICE);
  writeFileSync(join(dir, "popup.html"), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>邮箱与验证链接</title>
<style>body{font:14px system-ui;width:340px;padding:16px;color:#242424}h1{font-size:18px}p{line-height:1.6}button,textarea{box-sizing:border-box;width:100%;padding:10px;margin:6px 0}textarea{height:90px}#status{color:#a32323}</style>
<h1>邮箱与验证链接</h1><p>链接会在当前专用环境的新标签页打开。邮箱图片默认不加载；文字验证链接仍可使用。</p>
<button id="mail">打开阿里邮箱</button><label for="link">或粘贴官方邮件验证链接</label><textarea id="link" autocomplete="off" spellcheck="false"></textarea>
<button id="open">在当前环境完成验证</button><p id="status" role="status"></p>
<p>工具不预览或记录链接；浏览器仍有正常历史记录。网站仍会知道你完成了验证。</p><script src="popup.js"></script></html>`);
  writeFileSync(join(dir, "popup.js"), `const verificationUrl = ${verificationUrl.toString()};
const input = document.querySelector('#link'); const status = document.querySelector('#status');
document.querySelector('#mail').onclick = async () => { await chrome.tabs.create({url:${JSON.stringify(`https://${rule.mailHosts[0]}/`)}}); window.close(); };
document.querySelector('#open').onclick = async () => { try { const url = verificationUrl(input.value); input.value = ''; await chrome.tabs.create({url}); window.close(); } catch { status.textContent = '链接无效或不属于官方域名，请核对邮件来源。'; } };
window.addEventListener('pagehide', () => { input.value = ''; });`);
  return dir;
}
