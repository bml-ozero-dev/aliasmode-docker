import { readdirSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { hostname as osHostname, networkInterfaces } from "node:os";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { ProfileStore } from "./store.ts";
import type { Launcher } from "./launcher.ts";
import type { StatePaths } from "./paths.ts";
import type { LifecycleAdmissionController } from "./lifecycle-admission.ts";
import { encodePortableProfile } from "./portable-profile.ts";
import { encryptTransfer, decryptTransfer, validateTransfer, safeExtensionPath, MAX_TRANSFER_BYTES } from "./local-transfer.ts";
import type { ShadowsocksBridge } from "./local-shadowsocks.ts";
import type { MihomoBridge } from "./local-mihomo.ts";
import { buildNewProfile } from "./create.ts";
import { siteDataPage } from "./site-data.tsx";

function extensionFiles(root: string, prefix = "", budget = { bytes: 0, count: 0 }): Array<{path: string; base64: string}> {
  return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(entry => {
    if (entry.isSymbolicLink()) throw new Error("扩展含有符号链接，不能导出");
    const path = safeExtensionPath(prefix ? `${prefix}/${entry.name}` : entry.name);
    if (entry.isDirectory()) return extensionFiles(root, path, budget);
    if (!entry.isFile()) throw new Error("扩展含有不支持的文件类型");
    const bytes = readFileSync(join(root, path));
    budget.bytes += bytes.length; budget.count++;
    if (budget.bytes > MAX_TRANSFER_BYTES || budget.count > 10000) throw new Error("扩展过大，请分批迁移");
    return [{ path, base64: bytes.toString("base64") }];
  });
}

export function isAllowedLocalHost(rawHost: string): boolean {
  const host = rawHost.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host) return false;
  const zoneIdx = host.indexOf("%");
  const clean = zoneIdx >= 0 ? host.slice(0, zoneIdx) : host;
  if (clean === "localhost" || clean.endsWith(".localhost")) return true;
  const ipv4 = clean.startsWith("::ffff:") ? clean.slice(7) : clean;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ipv4)) {
    const octets = ipv4.split(".").map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return false;
    const [a, b] = octets as [number, number, number, number];
    if (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  } else {
    if (clean === "::1" || clean.startsWith("fe80:") || /^f[cd][0-9a-f]{2}:/.test(clean)) return true;
    const machine = osHostname().trim().toLowerCase();
    if (machine && (clean === machine || clean === `${machine}.local`)) return true;
    if (clean.endsWith(".local") || clean.endsWith(".internal") || clean.endsWith(".lan")) return true;
  }
  for (const entries of Object.values(networkInterfaces())) {
    for (const item of entries ?? []) {
      const addr = item.address.toLowerCase().split("%")[0];
      if (addr === clean || addr === ipv4) return true;
    }
  }
  return false;
}

export function localRoutes(opts: { store: ProfileStore; launcher: Launcher; paths: StatePaths; admission: LifecycleAdmissionController; nonce: string; shadowsocks?: ShadowsocksBridge; mihomo?: MihomoBridge; shutdown: () => void }) {
  const { store, launcher, paths, admission } = opts;
  return async (req: Request): Promise<Response | null> => {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/local/")) return null;
    const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
    if (!isAllowedLocalHost(url.hostname)) return json({ error: "仅限本机或局域网访问" }, 403);
    if (url.pathname === "/local/site-data.js" && req.method === "GET") {
      if (req.headers.get("sec-fetch-site") === "cross-site") return json({error:"仅限本机页面访问"}, 403);
      return new Response(Bun.file(join(import.meta.dir,"web","site-data.js")), {headers:{
        ...headers,"Content-Type":"text/javascript; charset=utf-8","Cross-Origin-Resource-Policy":"same-origin"
      }});
    }
    if (url.pathname === "/local/site-data" && req.method === "GET") {
      if (req.headers.get("sec-fetch-site") === "cross-site") return json({error:"仅限本机页面访问"}, 403);
      try {
        return new Response(siteDataPage(store, url.searchParams.get("profile") ?? ""), {headers: {
          ...headers, "Content-Type":"text/html; charset=utf-8", "Referrer-Policy":"no-referrer",
          "Content-Security-Policy":"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; form-action 'self'; base-uri 'none'"
        }});
      } catch {
        return json({error:"网站数据暂时无法读取"}, 500);
      }
    }
    if (url.pathname === "/local/proxy" && req.method === "GET") {
      return new Response(Bun.file(join(import.meta.dir, "web", "local-proxy.html")), { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/local/proxy-status" && req.method === "GET") {
      return json({
        nodes: opts.shadowsocks?.list() ?? [],
        mihomo: opts.mihomo ? await opts.mihomo.status() : null,
      });
    }
    if (url.pathname === "/local/mihomo-resolve" && req.method === "GET") {
      const profileId = url.searchParams.get("profileId") ?? "";
      if (!profileId || !opts.mihomo) return json({ proxy: null });
      const resolved = opts.mihomo.resolveProxyForAccount(profileId);
      if (!resolved) return json({ proxy: null });
      if (!resolved.running) {
        return json({ error: "该账号已绑定 Mihomo 代理，但 Mihomo 内核未运行，已阻止直连启动" }, 503);
      }
      return json({
        proxy: {
          type: resolved.type,
          host: resolved.host,
          port: resolved.port,
          user: resolved.user,
          pass: resolved.pass,
        },
        target: resolved.target,
      });
    }
    if (url.pathname === "/local/transfer" && req.method === "GET") {
      return new Response(Bun.file(join(import.meta.dir, "web", "local-transfer.html")), { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/local/transfer-capabilities" && req.method === "GET") return json({ configurationOnly: true, requireSession: true });
    if (url.pathname === "/local/shutdown" && req.method === "POST") {
      if (req.headers.get("authorization") !== `Bearer ${opts.nonce}`) return json({ error: "认证失败" }, 403);
      setTimeout(opts.shutdown, 100);
      return json({ ok: true });
    }
    const origin = req.headers.get("origin");
    if (req.method !== "POST" || !req.headers.get("content-type")?.startsWith("application/json") || (origin && origin !== url.origin) || req.headers.get("sec-fetch-site") === "cross-site") {
      return json({ error: "请求来源或格式不正确" }, 403);
    }
    try {
      const body = await req.json() as any;
      if (url.pathname === "/local/proxy-import") {
        const rawUri = typeof body.uri === "string" ? body.uri.trim() : "";
        const target = typeof body.profileId === "string" ? body.profileId : "";
        const timezone = typeof body.timezone === "string" ? body.timezone.trim() : "";
        if (timezone) { try { new Intl.DateTimeFormat("zh-CN", { timeZone: timezone }); } catch { throw new Error("时区不正确"); } }
        if (opts.mihomo && (opts.mihomo.isRunning() || !rawUri.startsWith("ss://"))) {
          return await admission.run({ kind: "cleanup", profileIds: target ? [target] : [] }, async () => {
            const existing = target ? store.getProfile(target) : null;
            if (target && existing && launcher.profileDeletionBlocked(target)) throw new Error("请先关闭目标环境，再分配代理");
            const added = await opts.mihomo!.importShareUris(rawUri);
            const first = added[0]!;
            const profile = existing ?? buildNewProfile({ name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : first.name, screen: "1920x1080" }, id => !!store.getProfile(id));
            const binding = await opts.mihomo!.bindAccount(profile.id, first.name);
            if (binding) {
              profile.proxy = { type: "http", host: "127.0.0.1", port: String(binding.localPort), user: "account-browser", pass: binding.localPassword };
            }
            if (timezone) profile.timezone = timezone;
            store.upsertProfile(profile);
            return json({ ok: true, profileId: profile.id, name: profile.name, localPort: binding?.localPort ?? null, mihomoTarget: first.name });
          });
        }
        if (!opts.shadowsocks) throw new Error("本地代理转接不可用");
        return await admission.run({ kind: "cleanup", profileIds: target ? [target] : [] }, async () => {
          const existing = target ? store.getProfile(target) : null;
          if (target && (!existing || launcher.profileDeletionBlocked(target))) throw new Error("请先关闭目标环境，再分配代理");
          const node = await opts.shadowsocks!.importLink(body.uri);
          const profile = existing ?? buildNewProfile({ name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : node.name, screen: "1920x1080" }, id => !!store.getProfile(id));
          profile.proxy = opts.shadowsocks!.proxy(node);
          if (timezone) profile.timezone = timezone;
          store.upsertProfile(profile);
          return json({ ok: true, profileId: profile.id, name: profile.name, localPort: node.localPort });
        });
      }
      if (url.pathname.startsWith("/local/mihomo-")) {
        if (!opts.mihomo) throw new Error("Mihomo 代理模块未启用");
        if (url.pathname === "/local/mihomo-config") {
          await opts.mihomo.saveConfigYaml(body.yaml);
          return json({ ok: true, mihomo: await opts.mihomo.status() });
        }
        if (url.pathname === "/local/mihomo-subscription") {
          const result = await opts.mihomo.importSubscription(String(body.url ?? ""));
          return json({ ok: true, ...result, mihomo: await opts.mihomo.status() });
        }
        if (url.pathname === "/local/mihomo-import-uri") {
          const added = await opts.mihomo.importShareUris(String(body.uri ?? ""));
          const profileId = typeof body.profileId === "string" ? body.profileId.trim() : "";
          const timezone = typeof body.timezone === "string" ? body.timezone.trim() : "";
          if (timezone) { try { new Intl.DateTimeFormat("zh-CN", { timeZone: timezone }); } catch { throw new Error("时区不正确"); } }
          let binding = null;
          if (profileId) {
            if (launcher.profileDeletionBlocked(profileId)) throw new Error("请先关闭目标环境，再绑定代理");
            binding = await opts.mihomo.bindAccount(profileId, added[0]!.name);
            const existing = store.getProfile(profileId);
            if (existing && binding) {
              existing.proxy = { type: "http", host: "127.0.0.1", port: String(binding.localPort), user: "account-browser", pass: binding.localPassword };
              if (timezone) existing.timezone = timezone;
              store.upsertProfile(existing);
            }
          }
          return json({ ok: true, added: added.map(n => ({ id: n.id, name: n.name, type: n.type, server: n.server, port: n.port })), binding, mihomo: await opts.mihomo.status() });
        }
        if (url.pathname === "/local/mihomo-delete-node") {
          await opts.mihomo.removeCustomNode(String(body.id ?? ""));
          return json({ ok: true, mihomo: await opts.mihomo.status() });
        }
        if (url.pathname === "/local/mihomo-bind") {
          const profileId = typeof body.profileId === "string" ? body.profileId.trim() : "";
          const target = typeof body.target === "string" ? body.target.trim() : "";
          const timezone = typeof body.timezone === "string" ? body.timezone.trim() : "";
          if (timezone) { try { new Intl.DateTimeFormat("zh-CN", { timeZone: timezone }); } catch { throw new Error("时区不正确"); } }
          if (profileId && launcher.profileDeletionBlocked(profileId)) throw new Error("请先关闭目标环境，再修改代理绑定");
          const binding = await opts.mihomo.bindAccount(profileId, target);
          const existing = store.getProfile(profileId);
          if (existing) {
            existing.proxy = binding ? { type: "http", host: "127.0.0.1", port: String(binding.localPort), user: "account-browser", pass: binding.localPassword } : null;
            if (timezone) existing.timezone = timezone;
            store.upsertProfile(existing);
          }
          return json({ ok: true, binding, mihomo: await opts.mihomo.status() });
        }
        if (url.pathname === "/local/mihomo-default") {
          const result = await opts.mihomo.setDefaultProxy(String(body.target ?? ""));
          return json({ ok: true, ...result, mihomo: await opts.mihomo.status() });
        }
        if (url.pathname === "/local/mihomo-select") {
          await opts.mihomo.selectGroupProxy(String(body.group ?? ""), String(body.name ?? ""));
          return json({ ok: true, mihomo: await opts.mihomo.status() });
        }
        if (url.pathname === "/local/mihomo-delay") {
          const result = await opts.mihomo.testProxyDelay(
            String(body.name ?? ""),
            typeof body.url === "string" && body.url.trim() ? body.url.trim() : undefined,
            typeof body.timeout === "number" ? body.timeout : undefined,
          );
          return json({ ok: true, ...result });
        }
      }
      if (url.pathname === "/local/export") {
        if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > 200 || body.ids.some((id: any) => typeof id !== "string")) throw new Error("请勾选要导出的环境");
        if (body.configurationOnly !== undefined && typeof body.configurationOnly !== "boolean") throw new Error("配置迁移选项不正确");
        if (body.requireSession !== undefined && typeof body.requireSession !== "boolean") throw new Error("会话迁移选项不正确");
        const configurationOnly = body.configurationOnly === true;
        const requireSession = body.requireSession === true;
        if (configurationOnly && requireSession) throw new Error("仅迁移环境配置不能同时要求迁移登录会话");
        const ids: string[] = [...new Set<string>(body.ids)];
        return await admission.run({ kind: "cleanup", profileIds: ids }, async () => {
          const snapshots = ids.map(id => store.getSessionSnapshotStatus(id));
          const profiles = ids.map(id => {
            if (launcher.profileDeletionBlocked(id)) throw new Error("请先在管理面板关闭所选环境，再导出");
            const profile = store.getProfile(id);
            if (!profile) throw new Error("所选环境不存在");
            const snapshot = store.getSessionSnapshotStatus(id);
            if (requireSession) {
              const nextStep = "请先在源环境确认登录并保存会话，确认采集成功后关闭环境再导出；只需配置时请选择“仅迁移环境配置”。";
              if (snapshot.lastCapture?.status === "failed") throw new Error(`环境 ${id} 最近采集失败，已保留旧快照但未生成登录会话迁移包。${nextStep}`);
              if (!store.getSessionBundle(id) || snapshot.status !== "saved") throw new Error(`环境 ${id} 没有可用的已保存会话快照，未生成登录会话迁移包。${nextStep}`);
            }
            if (configurationOnly) return encodePortableProfile({ ...profile, username: "", password: "", email: "", emailPassword: "", twofa: "", cookies: [] }, JSON.stringify({ cookies: [], origins: [] }));
            if (store.getSessionSnapshotStatus(id).status === "invalid") throw new Error("已保存会话损坏；请重新保存会话，或选择仅迁移环境配置");
            return encodePortableProfile(profile, store.getSessionBundle(id) ?? undefined);
          });
          const extensionIds = [...new Set(profiles.flatMap(p => p.profile.extensionAssignments))];
          const extensions = extensionIds.map(id => {
            const ext = store.getExtension(id);
            if (!ext) throw new Error("已分配的扩展不在本机，请先补装");
            return { id, name: ext.name, files: extensionFiles(ext.loadDir) };
          });
          const payload = { version: 1, createdAt: new Date().toISOString(), browser: "Chromix 152.0.7977.82", profiles, extensions };
          validateTransfer(payload);
          const sealed = await encryptTransfer(payload, body.password);
          const statuses = new Set(snapshots.map(snapshot => snapshot.status));
          const summary = {
            profiles: ids.length, configurationOnly,
            withStorage: configurationOnly ? 0 : snapshots.filter(s => s.status === "saved").length,
            missing: snapshots.filter(s => s.status === "missing").length,
            empty: snapshots.filter(s => s.status === "empty").length,
            expired: snapshots.filter(s => s.status === "all-cookies-expired").length,
            captureFailed: snapshots.filter(s => s.lastCapture?.status === "failed").length,
            restoreFailed: snapshots.filter(s => s.lastRestore?.status === "failed").length,
            unknownCaptureTime: snapshots.filter(s => s.capturedAt === null).length,
            currentCookieCount: configurationOnly ? 0 : snapshots.reduce((n, s) => n + s.currentCookieCount, 0),
            storageOriginCount: configurationOnly ? 0 : snapshots.reduce((n, s) => n + s.storageOriginCount, 0),
          };
          return new Response(JSON.stringify(sealed), { headers: { ...headers,
            ...(requireSession ? { "X-Account-Browser-Session-Required": "true" } : {}),
            "X-Account-Browser-Session-Status": configurationOnly ? "configuration-only" : statuses.size === 1 ? snapshots[0]!.status : "mixed",
            "X-Account-Browser-Session-Summary": JSON.stringify(summary),
            "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="browser-environments.abpack"' } });
        });
      }
      if (url.pathname === "/local/import") {
        const decoded = validateTransfer(await decryptTransfer(body.package, body.password));
        const ids = decoded.profiles.map(p => p.profile.id);
        return await admission.run({ kind: "cleanup", profileIds: ids }, async () => {
          if (ids.some(id => store.getProfile(id) || launcher.profileDeletionBlocked(id))) throw new Error("本机已有同编号环境，导入不会覆盖原数据；请在空白目标电脑导入");
          if (decoded.extensions.some(ext => store.getExtension(ext.id))) throw new Error("本机已有同编号扩展，导入不会覆盖，请先处理冲突");
          const staged: Array<{ id: string; dir: string }> = [];
          try {
            for (const ext of decoded.extensions) {
              const temp = mkdtempSync(join(paths.extensions, ".import-"));
              staged.push({ id: ext.id, dir: temp });
              for (const file of ext.files) {
                const target = join(temp, safeExtensionPath(file.path));
                mkdirSync(dirname(target), { recursive: true });
                writeFileSync(target, Buffer.from(file.base64, "base64"));
              }
              const manifest = JSON.parse(readFileSync(join(temp, "manifest.json"), "utf8"));
              if (![2, 3].includes(manifest.manifest_version)) throw new Error("扩展安装清单不兼容");
              const destination = join(paths.extensions, `import-${randomUUID()}`);
              renameSync(temp, destination); staged[staged.length - 1]!.dir = destination;
              store.addExtension({ id: ext.id, name: ext.name, loadDir: destination });
            }
            store.upsertProfiles(decoded.profiles.map(p => p.profile), new Map(decoded.profiles.map(p => [p.profile.id, p.sessionBundle])));
          } catch (error) {
            for (const entry of staged) { store.deleteExtension(entry.id); rmSync(entry.dir, { recursive: true, force: true }); }
            throw error;
          }
          return json({ ok: true, count: ids.length });
        });
      }
      return json({ error: "没有这个操作" }, 404);
    } catch (error) { return json({ error: error instanceof Error ? error.message : "迁移失败" }, 400); }
  };
}
