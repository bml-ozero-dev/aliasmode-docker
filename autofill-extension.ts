import { join } from "node:path";
import {IDLE_BACKGROUND} from './page-idle-extension.mjs';

export const AUTOFILL_EXTENSION_REVISION = 4;
export const autofillExtensionDir = (userDataDir: string) => join(userDataDir, "aliasmode-autofill");

// Profile credentials use native menus and real key events.
export const AUTOFILL_MANIFEST = {
  manifest_version: 3,
  name: "AliasMode Autofill",
  version: "1.0.0",
  description: "Fill saved credentials from this AliasMode profile.",
  permissions: ["contextMenus", "debugger"],
  host_permissions: ["http://127.0.0.1/*"],
  background: { service_worker: "background.js" },
};

export const LOCAL_AUTOFILL_MANIFEST = {
  manifest_version: 3,
  name: "AliasMode Autofill",
  version: "1.3.0",
  description: "Automatically save and fill site passwords in this browser profile.",
  permissions: ["tabs", "scripting", "storage", "alarms", "downloads", "webRequest", "debugger", "contextMenus"],
  host_permissions: ["http://*/*", "https://*/*"],
  background: { service_worker: "background.js" },
  content_scripts: [
    {matches:["http://*/*","https://*/*"],js:["page-idle-main.js"],run_at:"document_start",world:"MAIN"},
    {matches:["http://*/*","https://*/*"],js:["page-idle-content.js"],run_at:"document_start"},
    {
    matches: ["http://*/*", "https://*/*"],
    js: ["content.js"],
    all_frames: true,
    run_at: "document_idle",
  }],
};

// Embedded source also ships inside the compiled desktop sidecar.
const SITE_VAULT_BACKGROUND = String.raw`
const usernames = new Map();
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !sender.tab || !sender.url) return;
  if (!["remember", "recall", "username"].includes(message?.operation)) return;
  (async () => {
    const origin = new URL(sender.url).origin;
    const key = sender.tab.id + ":" + origin;
    for (const [id, value] of usernames) if (Date.now() - value.time > 300000) usernames.delete(id);
    if (message.operation === "username") {
      if (typeof message.username === "string" && message.username.length <= 1024) {
        usernames.set(key, { value: message.username, time: Date.now() });
      }
      return { ok: true };
    }
    const username = message.username || usernames.get(key)?.value || "";
    const binding = await (await fetch(chrome.runtime.getURL("bind.json"), { cache: "no-store" })).json();
    const response = await fetch("http://127.0.0.1:" + binding.port + "/v1/" + message.operation, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + binding.token },
      body: JSON.stringify({ url: sender.url, field: message.field, username, password: message.password }),
      cache: "no-store",
    });
    return await response.json();
  })().then(reply, () => reply({ ok: false, error: "Open AliasMode to use autofill." }));
  return true;
});
chrome.tabs.onRemoved.addListener(tabId => {
  for (const key of usernames.keys()) if (key.startsWith(tabId + ":")) usernames.delete(key);
});
`;

export const AUTOFILL_BACKGROUND = String.raw`
const titles = { username: "Fill username", email: "Fill email", password: "Fill password", totp: "Fill 2FA code" };
let failure = "";
let queue = Promise.resolve();

async function call(operation, body) {
  const binding = await (await fetch(chrome.runtime.getURL("bind.json"), { cache: "no-store" })).json();
  const response = await fetch("http://127.0.0.1:" + binding.port + "/v1/" + operation, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + binding.token },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  return await response.json();
}

function create(item) {
  return new Promise((resolve, reject) => chrome.contextMenus.create(item, () => {
    if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
    else resolve();
  }));
}

async function rebuild() {
  const menu = await call("menu", {});
  // Keep the last good menu while AliasMode restarts.
  if (!menu?.ok) return;
  await chrome.contextMenus.removeAll();
  if (!menu.fields.length || !menu.sites.length) return;
  const scope = { contexts: ["editable"], documentUrlPatterns: menu.sites };
  await create({ id: "aliasmode", title: "AliasMode · " + menu.name, ...scope });
  if (failure) await create({ id: "failure", parentId: "aliasmode", title: failure, enabled: false, ...scope });
  for (const field of menu.fields) if (titles[field]) await create({ id: field, parentId: "aliasmode", title: titles[field], ...scope });
}

function refresh() {
  return (queue = queue.then(rebuild).catch(() => {}));
}

async function fill(info, tab) {
  if (!titles[info.menuItemId] || tab?.id === undefined) return;
  let result;
  try {
    const target = (await chrome.debugger.getTargets()).find((item) => item.tabId === tab.id && item.type === "page");
    result = target
      ? await call("type", { field: info.menuItemId, url: info.frameUrl || info.pageUrl, page: info.pageUrl, target: target.id })
      : { ok: false, error: "Reload the page and try again." };
  } catch {
    result = { ok: false, error: "Open AliasMode to use autofill." };
  }
  failure = result?.ok ? "" : "Last fill failed: " + (result?.error || "Autofill is unavailable. Check AliasMode.");
  await refresh();
  return result;
}

chrome.contextMenus.onClicked.addListener((info, tab) => { void fill(info, tab); });
// Wakes the worker at browser start; the refresh below runs on every wake.
chrome.runtime.onStartup.addListener(() => {});
refresh();
`;

export const LOCAL_AUTOFILL_BACKGROUND = AUTOFILL_BACKGROUND + SITE_VAULT_BACKGROUND + IDLE_BACKGROUND;

export const AUTOFILL_CONTENT = String.raw`
(() => {
  // Capture submitted credentials, never arbitrary typing or verification codes.
  // Exact page origins and browser-profile directories scope the encrypted vault.
  const touched = new WeakSet();
  const observed = new WeakSet();
  let lastSaved = "";
  let timer;
  function visible(input) {
    return input instanceof HTMLInputElement && !input.disabled && !input.readOnly && input.getClientRects().length > 0;
  }
  function loginFields(scope = document) {
    const inputs = Array.from(scope.querySelectorAll("input")).filter(visible);
    const passwords = inputs.filter(input => input.type === "password");
    const candidates = inputs.filter(input => ["text", "email", "tel"].includes(input.type) &&
      !/one-time-code|otp|verification|captcha|search/i.test([input.autocomplete, input.name, input.id].join(" ")));
    const username = candidates.find(input => /username|email/i.test(input.autocomplete)) ||
      candidates.find(input => input.type === "email" || /user|email|account|login|phone/i.test(input.name + " " + input.id)) ||
      (candidates.length === 1 ? candidates[0] : null);
    return { username, password: passwords.length === 1 && passwords[0].autocomplete !== "new-password" ? passwords[0] : null };
  }
  function notifyFailure() {
    if (document.querySelector("aliasmode-save-error")) return;
    const host = document.createElement("aliasmode-save-error");
    const root = host.attachShadow({ mode: "closed" });
    const label = document.createElement("div");
    label.textContent = "密码未保存，请确认多账号浏览器服务正在运行。";
    label.style.cssText = "position:fixed;bottom:20px;right:20px;padding:12px;background:#fff;color:#a02a2a;border:1px solid #a02a2a;z-index:2147483647;font:14px sans-serif";
    root.append(label); document.documentElement.append(host);
    setTimeout(() => host.remove(), 6000);
  }
  async function remember(scope) {
    const fields = loginFields(scope);
    const username = fields.username?.value || "";
    if (username) void chrome.runtime.sendMessage({ operation: "username", username }).catch(() => {});
    if (!fields.password?.value || (!touched.has(fields.password) && !touched.has(fields.username))) return;
    const password = fields.password.value;
    const key = location.origin + "\n" + username + "\n" + password;
    if (key === lastSaved) return;
    lastSaved = key;
    try {
      const result = await chrome.runtime.sendMessage({ operation: "remember", username, password });
      if (!result?.ok) { lastSaved = ""; notifyFailure(); }
    } catch { lastSaved = ""; notifyFailure(); }
  }
  async function recall() {
    const fields = loginFields();
    if (!fields.password || fields.password.value || observed.has(fields.password) || touched.has(fields.password)) return;
    observed.add(fields.password);
    const url = location.href;
    const username = fields.username?.value || "";
    let result;
    try { result = await chrome.runtime.sendMessage({ operation: "recall", username }); } catch { return; }
    if (!result?.ok || !result.login || url !== location.href || !fields.password.isConnected ||
        fields.password.value || touched.has(fields.password) || (fields.username?.value || "") !== username) return;
    const set = (input, value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    };
    if (fields.username && !fields.username.value) set(fields.username, result.login.username);
    set(fields.password, result.login.password);
  }
  document.addEventListener("input", event => {
    if (!event.isTrusted || !(event.target instanceof HTMLInputElement)) return;
    touched.add(event.target);
    if (["text", "email", "tel"].includes(event.target.type)) {
      const fields = loginFields(event.target.form || document);
      if (fields.username === event.target && event.target.value) {
        void chrome.runtime.sendMessage({ operation: "username", username: event.target.value }).catch(() => {});
        if (fields.password) observed.delete(fields.password);
        clearTimeout(timer); timer = setTimeout(recall, 400);
      }
    }
  }, true);
  document.addEventListener("submit", event => {
    if (event.isTrusted) void remember(event.target);
  }, true);
  document.addEventListener("click", event => {
    if (!event.isTrusted) return;
    const button = event.target.closest?.("button,input[type=submit],[role=button]");
    if (!button) return;
    const scope = button.form || document;
    if (button.form && !button.form.checkValidity()) return;
    if (button.type === "submit" || /^(sign\s*in|log\s*in|登录|登入|登錄|继续|下一步|next|continue)$/i.test((button.textContent || button.value || "").trim())) {
      void remember(scope);
    }
  }, true);
  document.addEventListener("keydown", event => {
    if (event.isTrusted && event.key === "Enter" && event.target instanceof HTMLInputElement &&
        (!event.target.form || event.target.form.checkValidity())) void remember(event.target.form || document);
  }, true);
  new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(recall, 150); })
    .observe(document.documentElement, { childList: true, subtree: true });
  void recall();
})();
`;
