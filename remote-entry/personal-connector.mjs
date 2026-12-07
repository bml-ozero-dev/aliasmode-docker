import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { uploadedConnector, processJson, worker } from './uploaded-connector.mjs';
import { workspaceId } from './personal-identity.mjs';
import { startupUrls, resetRemote, restoreRemoteCookies, readSavedRemoteCookies, connectControl } from './remote-control.mjs';
import { shouldRestoreSavedCookies, portableCookies } from './login-policy.mjs';
import { prepareNativeIdle } from './native-idle.mjs';
import { savedOriginalLogin } from './original-login-state.mjs';

const planHash = urls => crypto.createHash('sha256').update(JSON.stringify(urls)).digest('hex');

export function personalConnector(options) {
  const {
    root,
    config,
    accounts,
    sessions,
    leases,
    lifecycle,
    launchWorker = worker,
    probeAlive,
    resetPages = resetRemote,
    resolveProxy,
  } = options;
  const legacy = uploadedConnector(options);
  const pending = new Map();
  let cached;
  let cacheAt = 0;

  const original = () => {
    const r = JSON.parse(fs.readFileSync(config.originalRuntimeDescriptor, 'utf8').replace(/^\uFEFF/, ''));
    return 'http://127.0.0.1:' + r.port;
  };

  async function resolveMihomoProxy(profileId) {
    if (resolveProxy) return resolveProxy(profileId);
    if (process.env.UPLOADED_REMOTE_FIXTURE) return null;
    const r = await fetch(original() + '/local/mihomo-resolve?profileId=' + encodeURIComponent(profileId), {
      signal: AbortSignal.timeout(4000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw Error(data.error || 'Mihomo 代理校验失败，已阻止直连启动');
    }
    return data.proxy || null;
  }

  async function metadata() {
    if (process.env.UPLOADED_REMOTE_FIXTURE) {
      return JSON.parse(fs.readFileSync(process.env.UPLOADED_REMOTE_FIXTURE, 'utf8')).state;
    }
    if (!cached || Date.now() - cacheAt > 2000) {
      const r = await fetch(original() + '/local/wps-status', { signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw Error('账号列表暂时不可用');
      cached = await r.json();
      cacheAt = Date.now();
    }
    return cached;
  }

  async function shared() {
    if (process.env.UPLOADED_REMOTE_FIXTURE) {
      return JSON.parse(fs.readFileSync(process.env.UPLOADED_REMOTE_FIXTURE, 'utf8')).shared || {};
    }
    const r = await fetch(original() + '/local/wps-shared-state', { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw Error('默认网页暂时无法读取');
    return r.json();
  }

  async function alive(c) {
    if (!c || c.retired || !c.endpoint) return false;
    if (probeAlive) return probeAlive(c);
    try {
      const r = await fetch(c.endpoint + '/json/version', { signal: AbortSignal.timeout(1500) });
      await r.body?.cancel();
      return r.ok;
    } catch {
      return false;
    }
  }

  async function readBody(req) {
    let raw = '';
    for await (const b of req) {
      raw += b;
      if (raw.length > 8192) throw Error('请求过大');
    }
    return JSON.parse(raw || '{}');
  }

  return async (req, res, url, owner) => {
    const send = (status, value, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
    };
    const p = url.pathname;

    if (p === '/_uploaded-entry.js') {
      send(
        200,
        fs.readFileSync(path.join(root, 'personal-entry.js'), 'utf8') +
          '\n' +
          fs.readFileSync(path.join(root, 'uploaded-entry.js'), 'utf8'),
        'text/javascript; charset=utf-8'
      );
      return true;
    }

    if (p === '/uploaded/runtime') {
      await lifecycle.reconcile?.();
      const all = [...lifecycle.contexts.values()];
      const contexts = all
        .filter(c => c.owner === owner.id)
        .map(c => ({
          sourceAccountId: c.sourceAccountId,
          connected: !!sessions.get(leases.get(c.id))?.connections,
          warm: !c.retired,
          opening: !!c.opening,
          idleAt: c.idleAt || 0,
        }));
      const defaults = {};
      for (const pref of Object.values(lifecycle.preferences)) {
        if (pref.owner === owner.id) defaults[pref.sourceAccountId] = pref.urls;
      }
      const limits = options.capacity?.limits
        ? {
            ...options.capacity.limits,
            ownerWarm: contexts.filter(c => c.warm).length,
            totalWarm: all.filter(c => !c.retired).length,
          }
        : undefined;
      send(200, { csrf: owner.csrf, contexts, defaults, ...(limits ? { limits } : {}) });
      return true;
    }

    if (p === '/uploaded/plan' && req.method === 'POST') {
      try {
        if (
          !req.headers.origin ||
          new URL(req.headers.origin).host !== req.headers.host ||
          req.headers['x-personal-csrf'] !== owner.csrf
        ) {
          throw Error('页面校验失败');
        }
        const data = await readBody(req);
        const state = await metadata();
        if (!state.profiles.some(r => r.profileId === data.profileId && r.cloudSaved)) {
          throw Error('账号尚未上传');
        }
        const urls = startupUrls(data.profileId, { startupPages: { [data.profileId]: data.urls } }, []);
        const id = workspaceId(owner.id, data.profileId);
        lifecycle.preferences[id] = {
          owner: owner.id,
          sourceAccountId: data.profileId,
          urls,
          revision: planHash(urls),
        };
        lifecycle.write();
        send(200, { ok: true });
      } catch (e) {
        send(409, { error: e.message });
      }
      return true;
    }

    if (p === '/uploaded/close' && req.method === 'POST') {
      try {
        if (
          !req.headers.origin ||
          new URL(req.headers.origin).host !== req.headers.host ||
          req.headers['x-personal-csrf'] !== owner.csrf
        ) {
          throw Error('页面校验失败');
        }
        const data = await readBody(req);
        if (typeof data.profileId !== 'string' || !data.profileId) {
          throw Error('缺少账号编号');
        }
        const id = workspaceId(owner.id, data.profileId);
        const context = lifecycle.contexts.get(id);
        if (context && context.owner !== owner.id) {
          throw Error('页面归属不符');
        }
        await lifecycle.closeContext?.(id, { force: true });
        send(200, { ok: true, profileId: data.profileId });
      } catch (e) {
        send(409, { error: e.message || '关闭远程环境失败' });
      }
      return true;
    }

    if (p === '/uploaded/open' && req.method === 'POST') {
      try {
        if (!req.headers.origin || new URL(req.headers.origin).host !== req.headers.host) {
          throw Error('请从账号页面进入');
        }
        const state = await metadata();
        if (req.headers['x-wps-sync-key'] !== state.csrf) {
          throw Error('页面校验已过期');
        }
        const data = await readBody(req);
        const source = data.profileId;
        const row = state.profiles?.find(r => r.profileId === source);
        if (!row?.cloudSaved) {
          throw Error('这个账号尚未上传，未接入远程');
        }
        const id = workspaceId(owner.id, source);
        let context = lifecycle.contexts.get(id);
        if (context && context.owner !== owner.id) {
          throw Error('页面归属不符');
        }
        const old = sessions.get(leases.get(id));
        if (old) await lifecycle.opening(old);

        if (!pending.has(id)) {
          const task = (async () => {
            if (lifecycle.retiring.has(id)) await lifecycle.retiring.get(id);
            context = lifecycle.contexts.get(id);
            if (context) context.opening = true;
            const warm = await alive(context);
            if (!warm) {
              if (context && !context.retired) {
                context.retired = true;
                context.idleAt = 0;
                context.lastCloseWarning = '浏览器已退出，已校正回收状态';
                lifecycle.write();
              }
              await lifecycle.reconcile?.();
              const releaseSlot = options.capacity?.acquire(id, owner.id);
              try {
                let seed;
                if (process.env.UPLOADED_REMOTE_FIXTURE) {
                  seed = JSON.parse(fs.readFileSync(process.env.UPLOADED_REMOTE_FIXTURE, 'utf8')).seed;
                  if (seed.accountId !== source) throw Error('测试账号编号不符');
                } else {
                  seed = (await processJson(['read', source])).seed;
                }
                if (!process.env.UPLOADED_REMOTE_FIXTURE) {
                  const current = await readSavedRemoteCookies(source).catch(() => ({ cookies: [] }));
                  if (current.endpoint) {
                    let control;
                    try {
                      control = await connectControl(current.endpoint);
                      current.cookies = (await control.call('Storage.getCookies')).cookies;
                    } catch {
                    } finally {
                      control?.close();
                    }
                  }
                  if (current.cookies.length) {
                    seed.session = { ...seed.session, cookies: portableCookies(current.cookies) };
                  }
                }
                if (!process.env.UPLOADED_REMOTE_FIXTURE) seed = savedOriginalLogin(seed);
                if (!lifecycle.preferences[id]) {
                  const urls = startupUrls(source, await shared(), seed.urls);
                  lifecycle.preferences[id] = {
                    owner: owner.id,
                    sourceAccountId: source,
                    urls,
                    revision: planHash(urls),
                  };
                }
                const mihomoProxy = await resolveMihomoProxy(source);
                seed = {
                  ...seed,
                  accountId: id,
                  sourceAccountId: source,
                  profile: mihomoProxy ? { ...seed.profile, proxy: mihomoProxy } : seed.profile,
                  urls: lifecycle.preferences[id].urls,
                  nativeIdleExtensionPath: prepareNativeIdle(id),
                };
                const info = await launchWorker(seed, {
                  onSpawn: child => {
                    child.once('exit', () => lifecycle.onWorkerExit?.(id));
                  },
                });
                if (info.accountId !== id) throw Error('独立环境编号不符');
                if (shouldRestoreSavedCookies(info)) await restoreRemoteCookies(info.endpoint, id);
                context = {
                  ...(context || {}),
                  id,
                  owner: owner.id,
                  sourceAccountId: source,
                  name: row.name,
                  endpoint: info.endpoint,
                  stream: info.stream,
                  bridge: info.bridge,
                  nativeIdleExtensionId: info.nativeIdleExtensionId,
                  retired: false,
                  opening: true,
                  idleAt: Date.now(),
                };
                lifecycle.contexts.set(id, context);
                accounts.set(id, context);
              } finally {
                releaseSlot?.();
              }
            }
            const pref = lifecycle.preferences[id];
            const changed = context.appliedRevision !== pref.revision;
            if (!warm || changed) {
              await resetPages(
                context.endpoint,
                changed ? pref.urls : context.lastUrls?.length ? context.lastUrls : pref.urls
              );
              context.appliedRevision = pref.revision;
            }
            context.opening = false;
            lifecycle.write();
            return { context, warm };
          })().finally(() => {
            if (context) context.opening = false;
          });
          pending.set(id, task);
          task.then(() => pending.delete(id), () => pending.delete(id));
        }

        const result = await pending.get(id);
        let session = sessions.get(leases.get(id));
        if (!session) {
          session = {
            token: crypto.randomBytes(24).toString('hex'),
            owner: owner.id,
            accountId: id,
            sourceAccountId: source,
            lastUse: Date.now(),
          };
          sessions.set(session.token, session);
          leases.set(id, session.token);
        }
        lifecycle.opened(session);
        lifecycle.decorate(session);
        lifecycle.disconnected(session, 30000);
        send(200, {
          ok: true,
          profileId: source,
          reused: result.warm,
          url: '/session/' + session.token + '/view/',
        });
      } catch (e) {
        send(409, { error: e.message || '我的远程页面暂时无法打开' });
      }
      return true;
    }

    const isLocalProxyPost =
      req.method === 'POST' &&
      (p === '/local/proxy-import' || p.startsWith('/local/mihomo-'));
    if (isLocalProxyPost) {
      if (
        !req.headers.origin ||
        new URL(req.headers.origin).host !== req.headers.host ||
        req.headers['sec-fetch-site'] === 'cross-site'
      ) {
        send(403, { error: '代理操作来源校验失败' });
        return true;
      }
      return legacy(req, res, url, owner);
    }

    if (req.method !== 'GET' && !p.startsWith('/session/') && !p.startsWith('/uploaded/')) {
      send(403, { error: '公司使用端只提供视频启动，账号和云端设置由服务器管理员维护' });
      return true;
    }
    return legacy(req, res, url, owner);
  };
}
