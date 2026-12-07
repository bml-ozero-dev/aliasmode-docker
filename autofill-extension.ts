import { join } from "node:path";
import {IDLE_BACKGROUND} from './page-idle-extension.mjs';

export const AUTOFILL_EXTENSION_REVISION = 3;
export const autofillExtensionDir = (userDataDir: string) => join(userDataDir, "aliasmode-autofill");

export const AUTOFILL_MANIFEST = {
  manifest_version: 3,
  name: "AliasMode Autofill",
  version: "1.2.0",
  description: "Automatically save and fill site passwords in this browser profile.",
  permissions: ["tabs", "scripting", "storage", "alarms", "downloads", "webRequest", "debugger"],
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
export const AUTOFILL_BACKGROUND = String.raw`
const usernames = new Map();
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !sender.tab || !sender.url) return;
  if (!["fields", "fill", "remember", "recall", "username"].includes(message?.operation)) return;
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
` + IDLE_BACKGROUND;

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
  const labels = { username: "Username", email: "Email", password: "Password", totp: "2FA code" };
  let panel = null;
  let active = null;
  let revision = 0;

  function eligible(input) {
    return input instanceof HTMLInputElement && !input.disabled && !input.readOnly &&
      ["text", "email", "tel", "password", "number", "search", "url"].includes(input.type);
  }

  function preferred(input) {
    if (input.type === "password") return "password";
    const hints = [input.autocomplete, input.name, input.id, input.placeholder, input.getAttribute("aria-label")].join(" ").toLowerCase();
    if (/one-time-code|otp|verification|authentication|2fa|totp|challenge_response/.test(hints)) return "totp";
    if (input.type === "email" || /email/.test(hints)) return "email";
    return "username";
  }

  function hide() {
    revision++;
    if (panel) panel.remove();
    panel = null;
    active = null;
  }

  function send(operation, field) {
    return chrome.runtime.sendMessage({ operation, field });
  }

  async function show(input) {
    hide();
    if (!eligible(input)) return;
    active = input;
    const current = revision;
    let data;
    try { data = await send("fields"); } catch { return; }
    if (current !== revision || !input.isConnected || !input.matches(":focus") || !data?.ok || !data.fields.length) return;
    const host = document.createElement("aliasmode-autofill");
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = ":host{all:initial;position:fixed!important;left:0;top:0;z-index:2147483647!important;display:block!important}" +
      "*{box-sizing:border-box}section{width:240px;background:#fff;color:#172033;border:1px solid #dce1e8;border-radius:10px;box-shadow:0 6px 24px #0003;padding:6px;font:13px/1.4 system-ui,sans-serif}" +
      "header{padding:6px 8px 8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#5d6470;font-size:12px}" +
      "button{display:block;width:100%;border:0;border-radius:6px;background:transparent;color:inherit;text-align:left;font:inherit;padding:8px;cursor:pointer}" +
      "button:hover,button:focus-visible{background:#edf2ff;outline:2px solid #b8caff}" +
      "p{margin:6px 8px;color:#a02a2a;font-size:12px}";
    const section = document.createElement("section");
    section.setAttribute("aria-label", "AliasMode autofill");
    const header = document.createElement("header");
    header.textContent = "AliasMode · " + data.name;
    section.append(header);
    const first = preferred(input);
    const fields = data.fields.filter((field) => labels[field]);
    fields.sort((a, b) => (a === first ? -1 : b === first ? 1 : 0));
    let filling = false;
    for (const field of fields) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.field = field;
      button.textContent = "Fill " + labels[field];
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", async (event) => {
        if (!event.isTrusted || filling || current !== revision || !eligible(input)) return;
        const url = location.href;
        filling = true;
        let result;
        try { result = await send("fill", field); } catch { result = { ok: false }; }
        if (current !== revision || !input.isConnected || location.href !== url || !eligible(input)) return;
        if (!result?.ok) {
          section.querySelector("p")?.remove();
          const error = document.createElement("p");
          error.setAttribute("role", "status");
          error.textContent = result?.error || "Autofill is unavailable. Check AliasMode.";
          section.append(error);
          filling = false;
          return;
        }
        // Native setter bypasses React's own value tracker. Events update the app's state.
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, result.value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        hide();
        input.focus();
      });
      section.append(button);
    }
    root.append(style, section);
    panel = host;
    document.documentElement.append(host);
    const rect = input.getBoundingClientRect();
    const box = host.getBoundingClientRect();
    host.style.setProperty("left", Math.max(0, Math.min(rect.left, innerWidth - box.width)) + "px", "important");
    const top = rect.bottom + box.height <= innerHeight ? rect.bottom + 4 : rect.top - box.height - 4;
    host.style.setProperty("top", Math.max(0, top) + "px", "important");
  }

  document.addEventListener("focusin", (event) => {
    if (panel && event.composedPath().includes(panel)) return;
    const input = event.composedPath()[0];
    if (eligible(input)) void show(input);
    else hide();
  }, true);
  document.addEventListener("pointerdown", (event) => {
    if (panel && event.composedPath().includes(panel)) return;
    const input = event.composedPath()[0];
    if (input === active && panel) return;
    hide();
    if (eligible(input) && input.matches(":focus")) void show(input);
  }, true);
  document.addEventListener("focusout", () => queueMicrotask(() => {
    if (active && !active.matches(":focus") && document.activeElement !== panel) hide();
  }), true);
  document.addEventListener("keydown", (event) => { if (event.key === "Escape") hide(); }, true);
  document.addEventListener("scroll", hide, true);
  window.addEventListener("resize", hide);
  window.addEventListener("pagehide", hide);
  if (eligible(document.activeElement)) void show(document.activeElement);
})();
`;
