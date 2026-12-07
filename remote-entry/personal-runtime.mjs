import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { closeRemote, persistRemoteCookies, connectControl } from './remote-control.mjs';
import { syncNativeIdle, nativeIdleSafeToClose } from './native-idle.mjs';

const DEAD_SOCKET_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ERR_INVALID_URL',
]);

async function defaultProbeEndpoint(endpoint) {
  const r = await fetch(endpoint + '/json/version', { signal: AbortSignal.timeout(1500) });
  await r.body?.cancel();
  return r.ok;
}

function isDeadSocketError(err) {
  const code = err?.cause?.code || err?.code;
  return typeof code === 'string' && DEAD_SOCKET_CODES.has(code);
}

export function personalRuntime({
  sessions,
  leases,
  accounts,
  send,
  storeFile,
  idleMs = 20 * 60 * 1000,
  maxIdle = 4,
  checkIdleMs = 10000,
  probeEndpoint = defaultProbeEndpoint,
  closeEndpoint = closeRemote,
  persistCookies = persistRemoteCookies,
  inspectNativeIdle = nativeIdleSafeToClose,
}) {
  const effectiveIdleMs = Number.isFinite(idleMs) && idleMs > 0 ? idleMs : 180000;
  const effectiveMaxIdle = Number.isFinite(maxIdle) && maxIdle >= 0 ? Math.floor(maxIdle) : 4;
  const effectiveCheckMs = Number.isFinite(checkIdleMs) && checkIdleMs >= 50 ? checkIdleMs : 10000;

  let saved = { contexts: [], preferences: {} };
  if (fs.existsSync(storeFile)) {
    try {
      saved = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    } catch {
      throw Error('个人会话索引读取失败，未覆盖');
    }
  }

  const contexts = new Map((saved.contexts || []).map(c => [c.id, c]));
  const preferences = saved.preferences || {};
  const timers = new Map();
  const retiring = new Map();
  const releasing = new Map();
  const now = Date.now();

  for (const c of contexts.values()) {
    accounts.set(c.id, c);
    c.opening = false;
    if (!c.retired) {
      if (!(Number.isFinite(c.idleAt) && c.idleAt > 0)) c.idleAt = now;
      if (!(Number.isFinite(c.nativeIdleActivity) && c.nativeIdleActivity > 0)) c.nativeIdleActivity = now;
    } else {
      c.idleAt = 0;
    }
  }

  const write = () => {
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    const tmp = storeFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ contexts: [...contexts.values()], preferences }), { mode: 0o600 });
    fs.renameSync(tmp, storeFile);
  };

  const cancel = s => {
    if (!s) return;
    clearTimeout(timers.get(s.token));
    timers.delete(s.token);
  };

  function clearLeaseAndSession(accountId) {
    let cleared = false;
    const token = leases.get(accountId);
    if (token) {
      const s = sessions.get(token);
      if (s) {
        cancel(s);
        sessions.delete(token);
      }
      leases.delete(accountId);
      cleared = true;
    }
    for (const [key, s] of sessions) {
      if (s.accountId === accountId) {
        cancel(s);
        sessions.delete(key);
        cleared = true;
      }
    }
    return cleared;
  }

  async function stopped(c) {
    if (!c?.endpoint) return true;
    try {
      const ok = await probeEndpoint(c.endpoint);
      return !ok;
    } catch (e) {
      if (isDeadSocketError(e)) return true;
    }
    try {
      const ok = await probeEndpoint(c.endpoint);
      return !ok;
    } catch {
      return true;
    }
  }

  function markRetired(c, warning) {
    c.idleAt = 0;
    c.retired = true;
    delete c.lastCloseError;
    if (warning) c.lastCloseWarning = warning;
    clearLeaseAndSession(c.id);
    try {
      syncNativeIdle(c, null);
    } catch {}
  }

  let activeReconcile = null;
  let queuedReconcile = null;

  async function runReconcilePass({ targetIds = null, waitRetiring = true } = {}) {
    if (waitRetiring && retiring.size) {
      const pendingRetires = targetIds
        ? [...retiring.entries()].filter(([id]) => targetIds.has(id)).map(([, task]) => task)
        : [...retiring.values()];
      if (pendingRetires.length) await Promise.allSettled(pendingRetires);
    }

    const candidates = [];
    let changed = false;

    for (const c of contexts.values()) {
      if (targetIds && !targetIds.has(c.id)) continue;
      if (c.retired || c.opening || retiring.has(c.id)) continue;
      const activeSession = sessions.get(leases.get(c.id));
      if (activeSession?.opening) continue;
      candidates.push(c);
    }

    if (candidates.length) {
      const checks = await Promise.all(
        candidates.map(async c => ({ c, dead: await stopped(c) }))
      );
      for (const { c, dead } of checks) {
        if (c.retired || c.opening || retiring.has(c.id)) continue;
        const activeSession = sessions.get(leases.get(c.id));
        if (activeSession?.opening) continue;
        if (dead) {
          markRetired(c, c.lastCloseWarning || '浏览器已退出，已校正回收状态');
          changed = true;
        } else if (!leases.has(c.id) && !(Number.isFinite(c.idleAt) && c.idleAt > 0)) {
          c.idleAt = Date.now();
          changed = true;
        }
      }
    }

    if (changed) write();
  }

  async function reconcile({ targetIds = null, waitRetiring = true } = {}) {
    if (targetIds) {
      return runReconcilePass({ targetIds, waitRetiring });
    }
    if (!activeReconcile) {
      activeReconcile = runReconcilePass({ waitRetiring }).finally(() => {
        activeReconcile = null;
      });
      return activeReconcile;
    }
    if (!queuedReconcile) {
      queuedReconcile = activeReconcile
        .catch(() => {})
        .then(() => reconcile({ waitRetiring }))
        .finally(() => {
          queuedReconcile = null;
        });
    }
    return queuedReconcile;
  }

  const idlePulse = setInterval(() => {
    for (const c of contexts.values()) {
      try {
        syncNativeIdle(c, sessions.get(leases.get(c.id)));
      } catch {}
    }
  }, 10000);
  idlePulse.unref();

  async function captureLastUrls(c) {
    try {
      const control = await connectControl(c.endpoint);
      try {
        const tabs = await control.call('Target.getTargets');
        c.lastUrls = tabs.targetInfos
          .filter(p => p.type === 'page' && /^https?:/.test(p.url))
          .map(p => p.url);
      } finally {
        control.close();
      }
    } catch {}
  }

  async function release(s) {
    if (!s || sessions.get(s.token) !== s) return;
    if (releasing.has(s.token)) return releasing.get(s.token);
    cancel(s);
    const task = (async () => {
      const c = contexts.get(s.accountId);
      if (c && !c.retired) {
        await captureLastUrls(c);
        try {
          await persistCookies(c.endpoint, c.id);
          c.idleAt = Date.now();
          c.nativeIdleActivity = Date.now();
          write();
        } catch (e) {
          if (await stopped(c)) {
            markRetired(c, '浏览器已退出，已校正回收状态');
            write();
            return;
          }
          throw e;
        }
      }
      sessions.delete(s.token);
      if (leases.get(s.accountId) === s.token) leases.delete(s.accountId);
      if (c) syncNativeIdle(c, null);
    })();
    releasing.set(s.token, task);
    try {
      await task;
    } finally {
      releasing.delete(s.token);
    }
  }

  async function retire(c, { force = false } = {}) {
    if (retiring.has(c.id)) return retiring.get(c.id);
    if (!force && leases.has(c.id)) return;
    const task = (async () => {
      if (await stopped(c)) {
        markRetired(c, '浏览器已退出，已校正回收状态');
        write();
        return;
      }
      if (!force && c.nativeIdleExtensionId) {
        let safe = false;
        try {
          safe = await inspectNativeIdle(c);
        } catch (e) {
          if (await stopped(c)) {
            markRetired(c, '浏览器已退出，已校正回收状态');
            write();
            return;
          }
          throw e;
        }
        if (!safe) return;
      }
      if (!force && (leases.has(c.id) || c.opening)) return;
      if (c.opening) return;
      try {
        await closeEndpoint(c.endpoint, c.id);
      } catch (e) {
        if (!await stopped(c)) throw e;
        c.lastCloseWarning = e.message;
      }
      markRetired(c, c.lastCloseWarning);
      write();
    })();
    retiring.set(c.id, task);
    try {
      await task;
    } finally {
      retiring.delete(c.id);
    }
  }

  async function closeContext(accountId, { force = true } = {}) {
    if (retiring.has(accountId)) await retiring.get(accountId).catch(() => {});
    const c = contexts.get(accountId);
    if (!c) {
      clearLeaseAndSession(accountId);
      return { ok: true, alreadyClosed: true };
    }
    const activeSession = sessions.get(leases.get(accountId));
    if (c.opening || activeSession?.opening) {
      throw Error('环境正在启动中，请稍候再关闭');
    }
    if (activeSession) {
      cancel(activeSession);
      if (releasing.has(activeSession.token)) {
        await releasing.get(activeSession.token).catch(() => {});
      }
    }
    if (c.retired) {
      clearLeaseAndSession(accountId);
      return { ok: true, alreadyClosed: true };
    }
    await captureLastUrls(c);
    await retire(c, { force });
    return { ok: true, retired: c.retired };
  }

  let cleaning = false;
  const cleanup = setInterval(() => {
    if (cleaning) return;
    cleaning = true;
    (async () => {
      await reconcile({ waitRetiring: false });
      const idle = [...contexts.values()]
        .filter(c => !leases.has(c.id) && !c.opening && !c.retired)
        .map(c => {
          if (!(Number.isFinite(c.idleAt) && c.idleAt > 0)) c.idleAt = Date.now();
          return c;
        })
        .sort((a, b) => a.idleAt - b.idleAt);
      for (let i = 0; i < idle.length; i++) {
        if (Date.now() - idle[i].idleAt > effectiveIdleMs || i < idle.length - effectiveMaxIdle) {
          await retire(idle[i]).catch(e => {
            idle[i].lastCloseError = e.message;
            write();
          });
        }
      }
    })()
      .catch(() => {})
      .finally(() => {
        cleaning = false;
      });
  }, effectiveCheckMs);
  cleanup.unref();

  function disconnected(s, delay = 6000) {
    if (!s.managed || sessions.get(s.token) !== s) return;
    if (!s.connections) {
      const c = contexts.get(s.accountId);
      if (c) {
        c.nativeIdleActivity = Date.now();
        syncNativeIdle(c, s);
      }
    }
    cancel(s);
    const timer = setTimeout(() => {
      timers.delete(s.token);
      if (s.opening) {
        disconnected(s);
        return;
      }
      if (!(s.connections > 0)) release(s).catch(() => disconnected(s, 15000));
    }, delay);
    timer.unref();
    timers.set(s.token, timer);
  }

  function viewerPulse(s, d) {
    const visibilityChanged = typeof s.viewerVisible === 'boolean' && s.viewerVisible !== (d.visible !== false);
    s.viewerVisible = d.visible !== false;
    s.viewerHeartbeat = Date.now();
    s.viewerStates ||= new Map();
    s.viewerStates.set(
      typeof d.viewer === 'string' && /^[a-f0-9-]{36}$/.test(d.viewer) ? d.viewer : 'legacy',
      { at: s.viewerHeartbeat, visible: s.viewerVisible }
    );
    const c = contexts.get(s.accountId);
    if (c) {
      if (d.active === true || d.action === 'attach' || visibilityChanged) {
        c.nativeIdleActivity = Date.now();
      }
      syncNativeIdle(c, s);
    }
  }

  // Reconcile persisted contexts against real live processes immediately on startup.
  if (contexts.size) reconcile({ waitRetiring: false }).catch(() => {});

  const lifecycle = {
    contexts,
    preferences,
    write,
    retiring,
    reconcile,
    retire,
    closeContext,
    onWorkerExit: id => reconcile({ targetIds: new Set([id]), waitRetiring: false }).catch(() => {}),
    stop: release,
    connected: cancel,
    opening: s => {
      if (s) {
        s.opening = true;
        cancel(s);
        return releasing.get(s.token);
      }
    },
    opened: s => {
      if (s) {
        s.opening = false;
        cancel(s);
      }
    },
    disconnected,
    decorate: s => {
      s.managed = true;
      s.viewerKey ||= crypto.randomBytes(24).toString('hex');
    },
    dispose: () => {
      clearInterval(idlePulse);
      clearInterval(cleanup);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
    async handle(req, res, url, owner) {
      const match = url.pathname.match(/^\/uploaded\/viewer\/([a-f0-9]{48})$/);
      if (!match) return false;
      const s = sessions.get(match[1]);
      if (!s || s.owner !== owner.id) {
        send(res, 403, { error: '这是其他浏览器的页面，不能进入' });
        return true;
      }
      if (req.method === 'GET') {
        send(res, 200, viewerScript(s), 'text/javascript; charset=utf-8');
        return true;
      }
      if (req.method !== 'POST' || !req.headers.origin || new URL(req.headers.origin).host !== req.headers.host) {
        send(res, 403, { error: '来源校验失败' });
        return true;
      }
      let raw = '';
      for await (const part of req) {
        raw += part;
        if (raw.length > 4096) throw Error('请求过大');
      }
      const d = JSON.parse(raw);
      if (d.key !== s.viewerKey) {
        send(res, 403, { error: '会话校验失败' });
        return true;
      }
      if (d.action === 'attach' || d.action === 'heartbeat') {
        viewerPulse(s, d);
        cancel(s);
        send(res, 200, { ok: true });
      } else if (d.action === 'detach') {
        s.viewerStates?.delete(d.viewer || 'legacy');
        disconnected(s);
        send(res, 200, { ok: true });
      } else if (d.action === 'release') {
        await release(s);
        send(res, 200, { ok: true });
      } else if (d.action === 'close') {
        await closeContext(s.accountId, { force: true });
        send(res, 200, { ok: true });
      } else {
        send(res, 400, { error: '不支持的操作' });
      }
      return true;
    },
  };
  return lifecycle;
}

function viewerScript(s) {
  return `(()=>{let active=true;const uuid=()=>typeof crypto?.randomUUID==='function'?crypto.randomUUID():(()=>{const b=crypto.getRandomValues(new Uint8Array(16));b[6]=b[6]&15|64;b[8]=b[8]&63|128;const h=[...b].map(x=>x.toString(16).padStart(2,'0')).join('');return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20)})(),viewer=uuid(),endpoint='/uploaded/viewer/${s.token}',key=${JSON.stringify(s.viewerKey)},payload=action=>JSON.stringify({action,key,viewer,visible:document.visibilityState==='visible',active}),post=action=>fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:payload(action),keepalive:true});post('attach').catch(()=>{});setInterval(()=>{post('heartbeat').then(()=>{active=false}).catch(()=>{})},10000);for(const event of ['pointerdown','keydown','wheel','touchstart','input'])addEventListener(event,e=>{if(e.isTrusted)active=true},{capture:true,passive:true});document.addEventListener('visibilitychange',()=>post('heartbeat').catch(()=>{}));addEventListener('pageshow',()=>post('attach').catch(()=>{}));addEventListener('pagehide',()=>navigator.sendBeacon(endpoint,new Blob([payload('detach')],{type:'text/plain'})));function install(){const toolbar=document.getElementById('trial-toolbar');if(!toolbar)return false;toolbar.style.gap='8px';const title=toolbar.querySelector('span');if(title){title.textContent='我的远程浏览器';title.style.marginRight='auto'}if(!document.getElementById('leave-personal')){const button=document.createElement('button');button.id='leave-personal';button.textContent='离开远程';button.title='自动断开，服务器暂时保留我的页面';const closeBtn=document.createElement('button');closeBtn.id='close-personal';closeBtn.textContent='关闭环境';closeBtn.title='保存登录资料并立即关闭远程浏览器，释放名额';button.onclick=async()=>{button.disabled=true;closeBtn.disabled=true;button.textContent='正在离开…';try{const r=await post('release');if(!r.ok)throw Error();window.close();location.assign('/')}catch{button.disabled=false;closeBtn.disabled=false;button.textContent='断开失败，重试'}};closeBtn.onclick=async()=>{button.disabled=true;closeBtn.disabled=true;closeBtn.textContent='正在关闭…';try{const r=await post('close'),d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||'关闭失败');window.close();location.assign('/')}catch(e){button.disabled=false;closeBtn.disabled=false;closeBtn.textContent='关闭失败，重试';closeBtn.title=e.message||'关闭失败'}};toolbar.append(button,closeBtn);const note=document.querySelector('#trial-note');if(note)note.textContent='每台浏览器独立页面 · 离开后短时保留，点击关闭环境可立即释放名额'}return true}if(!install()){const timer=setInterval(()=>{if(install())clearInterval(timer)},100);setTimeout(()=>clearInterval(timer),20000)}})();`;
}
