import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, mkdir, open, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_AGE_MS = 30 * 60 * 1000;
const UPLOAD_NOTICE = "文件可能包含位置、拍摄设备、作者或时间信息。请确认已检查文件内容和隐藏信息后继续；浏览器不会自动清理文件。继续上传吗？";
const ID = /^[a-f0-9-]{36}$/;
export const UPLOAD_TOOL = {
  name: "aliasmode_browser_upload_file",
  description: "将本机已明确授权的源文件附加到指定账号的指定网页。先使用本机授权命令建立一次性授权；不允许通过本工具扩大目录权限，不发送聊天消息。返回 input_set 仅表示文件已交给网页输入框，网站处理及发送须另行确认。",
  inputSchema: { type: "object", properties: {
    profileId: { type: "string", description: "授权绑定的账号环境编号。" },
    grantId: { type: "string", description: "本机源文件授权命令返回的一次性编号，30 分钟内有效。" },
  }, required: ["profileId", "grantId"], additionalProperties: false },
};

function pageAddress(value) {
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash)
    throw Error("必须提供不含凭据或片段的完整网页地址");
  return url.href;
}

async function fingerprint(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || /^\\\\|^\/\//.test(path))
    throw Error("只允许本机文件的绝对路径");
  const canonical = await realpath(path);
  const normalized = resolve(path);
  const samePath = process.platform === "win32"
    ? canonical.toLowerCase() === normalized.toLowerCase() : canonical === normalized;
  if (!samePath) throw Error("文件路径经过链接或重定向，请明确授权实际文件路径");
  const info = await stat(canonical);
  if (!info.isFile()) throw Error("只能上传普通文件，不能上传目录");
  if (info.size > MAX_BYTES) throw Error("单个源文件不能超过 50 兆字节");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(canonical)) hash.update(chunk);
  return { path: canonical, name: basename(canonical), size: info.size, sha256: hash.digest("hex") };
}

export class FileUploads {
  constructor(options = {}) {
    const data = process.env.ALIASMODE_RUNTIME_DESCRIPTOR
      ? dirname(process.env.ALIASMODE_RUNTIME_DESCRIPTOR)
      : resolve(APP_ROOT, "../../data/account-browser");
    this.root = options.root ?? join(data, "file-uploads");
    this.status = options.status;
    this.connect = options.connect ?? ((...args) => chromium.connectOverCDP(...args));
  }

  // Local-only authorization: deliberately NOT exposed as an MCP tool.
  // Call only for files and destination explicitly authorized by the user.
  async authorize({ profileId, pageUrl, selector, files, metadataReviewed = false }) {
    if (typeof profileId !== "string" || !profileId.trim()) throw Error("必须指定账号");
    const destination = pageAddress(pageUrl);
    if (typeof selector !== "string" || !selector.trim() || selector.length > 1000)
      throw Error("必须指定文件输入框");
    if (!Array.isArray(files) || !files.length || files.length > 5) throw Error("每次可授权 1 至 5 个文件");
    const approved = await Promise.all(files.map(fingerprint));
    if (new Set(approved.map(file => file.path.toLowerCase())).size !== approved.length)
      throw Error("文件不能重复");
    if (approved.reduce((sum, file) => sum + file.size, 0) > MAX_BYTES)
      throw Error("一次上传总大小不能超过 50 兆字节");
    const grant = { version: 1, grantId: randomUUID(), profileId, pageUrl: destination, selector,
      metadataReviewed: metadataReviewed === true,
      files: approved, createdAt: Date.now(), expiresAt: Date.now() + MAX_AGE_MS };
    await mkdir(join(this.root, "grants"), { recursive: true });
    await writeFile(join(this.root, "grants", `${grant.grantId}.json`), JSON.stringify(grant, null, 2),
      { flag: "wx", mode: 0o600 });
    await this.audit({ event: "authorized", grantId: grant.grantId, profileId, files: approved.map(f => f.name) });
    return { grantId: grant.grantId, profileId, pageUrl: destination, expiresAt: grant.expiresAt,
      files: approved.map(({ name, size }) => ({ name, size })) };
  }

  async audit(record) {
    await mkdir(this.root, { recursive: true });
    await appendFile(join(this.root, "uploads.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n",
      { mode: 0o600 });
  }

  async upload({ grantId, profileId }) {
    if (typeof grantId !== "string" || !ID.test(grantId)) throw Error("无效的授权编号");
    const grant = JSON.parse(await readFile(join(this.root, "grants", `${grantId}.json`), "utf8"));
    if (grant.version !== 1 || grant.grantId !== grantId || !Array.isArray(grant.files) || !grant.files.length)
      throw Error("授权文件无效");
    if (grant.profileId !== profileId) throw Error("账号与文件授权不一致");
    if (!Number.isFinite(grant.expiresAt) || grant.expiresAt <= Date.now() || grant.expiresAt - grant.createdAt > MAX_AGE_MS)
      throw Error("文件授权已过期，请重新确认文件");
    pageAddress(grant.pageUrl);
    for (const file of grant.files) {
      const current = await fingerprint(file.path);
      if (current.sha256 !== file.sha256 || current.size !== file.size)
        throw Error("源文件发生变化，请重新授权后上传");
    }
    // Retain the claim after an error: a website may have consumed the upload.
    // Retrying needs a new explicit grant, never automatic replay.
    const claim = await open(join(this.root, "grants", `${grantId}.claimed`), "wx", 0o600)
      .catch(error => { if (error.code === "EEXIST") throw Error("文件授权已使用或上传进行中"); throw error; });
    await claim.close();
    let browser, targetPage, dialogHandler, handedToInput = false;
    try {
      const status = await this.status(profileId);
      if (!status?.running || status.engine === "firefox" || (status.profileId && status.profileId !== profileId))
        throw Error("请先打开授权的受管理账号浏览器；当前入口支持谷歌内核");
      const endpoint = new URL(status.ws);
      if (!["ws:", "wss:"].includes(endpoint.protocol) ||
          !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) || endpoint.username || endpoint.password)
        throw Error("浏览器连接不是受管理的本机入口");
      browser = await this.connect(status.ws, { timeout: 10_000 });
      const pages = browser.contexts().flatMap(context => context.pages()).filter(page => page.url() === grant.pageUrl);
      if (pages.length !== 1) throw Error("找不到唯一的目标网页，请保留一个指定对话标签页");
      const page = pages[0];
      targetPage = page;
      const input = page.locator(grant.selector);
      if (await input.count() !== 1 || !await input.evaluate((element, multiple) =>
        element instanceof HTMLInputElement && element.type === "file" &&
        !element.disabled && (multiple <= 1 || element.multiple), grant.files.length))
        throw Error("目标不是唯一且可用的文件输入框");
      if (page.url() !== grant.pageUrl) throw Error("目标网页已变化，上传已停止");
      const dialogs = [];
      let confirmationDenied = false;
      dialogHandler = dialog => {
        const allowed = grant.metadataReviewed === true && page.url() === grant.pageUrl &&
          dialog.type() === "confirm" && dialog.message() === UPLOAD_NOTICE;
        if (!allowed) confirmationDenied = true;
        // Only the known upload notice may consume the explicit local review.
        // No general dialog auto-accept and no modification to the privacy helper.
        dialogs.push((allowed ? dialog.accept() : dialog.dismiss()).then(
          () => undefined, () => { confirmationDenied = true; }));
      };
      page.on("dialog", dialogHandler);
      await this.audit({ event: "started", grantId, profileId });
      await input.setInputFiles(grant.files.map(file => file.path), { timeout: 20_000 });
      handedToInput = true;
      await Promise.all(dialogs);
      if (confirmationDenied) throw Error("上传遇到未授权的确认提示；请检查页面后重新授权");
      if (page.url() !== grant.pageUrl) throw Error("上传后网页发生变化，网站接收结果未确认");
      const receipt = { grantId, profileId, pageUrl: grant.pageUrl, status: "input_set", sent: false,
        files: grant.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) };
      await writeFile(join(this.root, "grants", `${grantId}.receipt.json`), JSON.stringify(receipt, null, 2), { mode: 0o600 });
      await this.audit({ event: "input_set", grantId, profileId, files: receipt.files.map(file => file.name) });
      return receipt;
    } catch (error) {
      await this.audit({ event: handedToInput ? "acceptance_unknown" : "failed_or_unknown", grantId, profileId });
      throw error;
    } finally {
      if (dialogHandler) targetPage?.off("dialog", dialogHandler);
      // CDP disconnect only: never close the browser's contexts, pages or managed process.
      await browser?.close().catch(() => {});
    }
  }
}
