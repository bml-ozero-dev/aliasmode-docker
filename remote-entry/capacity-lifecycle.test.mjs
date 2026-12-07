import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { createCapacityGate } from './company-capacity.mjs';
import { personalRuntime } from './personal-runtime.mjs';
import { personalConnector } from './personal-connector.mjs';
import { workspaceId } from './personal-identity.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'remote-entry-test-'));
}

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headers = headers;
    },
    end(chunk = '') {
      this.body += String(chunk);
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

function makeReq(method, pathname, { host = '127.0.0.1:14800', headers = {}, body } = {}) {
  const raw = body !== undefined ? JSON.stringify(body) : '';
  const req = Readable.from(raw ? [Buffer.from(raw)] : []);
  req.method = method;
  req.url = pathname;
  req.headers = { host, origin: `http://${host}`, ...headers };
  return req;
}

test('createCapacityGate enforces perOwner=2, total, memory, pending and input boundaries', () => {
  const contexts = new Map();
  let freeBytes = 30 * 1024 ** 3;
  const gate = createCapacityGate({
    contexts,
    total: 3,
    perOwner: 2,
    reserveBytes: 24 * 1024 ** 3,
    freeMemory: () => freeBytes,
  });

  assert.throws(() => gate.acquire('', 'u1'), /启动环境编号无效/);
  assert.throws(() => gate.acquire('a1', ''), /当前浏览器身份无效/);

  const rel1 = gate.acquire('a1', 'u1');
  assert.throws(() => gate.acquire('a1', 'u1'), /正在启动/);
  contexts.set('a1', { id: 'a1', owner: 'u1', retired: false });
  rel1();

  const rel2 = gate.acquire('a2', 'u1');
  // 1 warm + 1 pending = 2 => blocks 3rd for u1
  assert.throws(() => gate.acquire('a3', 'u1'), /已打开两个环境/);
  contexts.set('a2', { id: 'a2', owner: 'u1', retired: false });
  rel2();

  // Different owner can still open 1 (total=3)
  const relB1 = gate.acquire('b1', 'u2');
  contexts.set('b1', { id: 'b1', owner: 'u2', retired: false });
  relB1();

  // Total limit reached (3)
  assert.throws(() => gate.acquire('b2', 'u2'), /已达上限/);

  // Retiring a1 frees both global and u1 slot
  contexts.get('a1').retired = true;

  // Low memory blocks new launch
  freeBytes = 10 * 1024 ** 3;
  assert.throws(() => gate.acquire('a3', 'u1'), /可用内存不足/);

  freeBytes = 30 * 1024 ** 3;
  const rel3 = gate.acquire('a3', 'u1');
  rel3();
});

test('personalRuntime reconciles dead persisted contexts on startup and preserves alive idleAt', async () => {
  const dir = makeTempDir();
  try {
    const storeFile = path.join(dir, 'contexts-14800.json');
    const oldIdleAt = Date.now() - 120_000;
    fs.writeFileSync(storeFile, JSON.stringify({
      contexts: [
        { id: 'pw_dead_connrefused', owner: 'o1', sourceAccountId: 's1', endpoint: 'http://127.0.0.1:21002', retired: false, idleAt: oldIdleAt },
        { id: 'pw_dead_http500', owner: 'o1', sourceAccountId: 's2', endpoint: 'http://127.0.0.1:21005', retired: false, idleAt: oldIdleAt },
        { id: 'pw_alive', owner: 'o1', sourceAccountId: 's3', endpoint: 'http://127.0.0.1:21008', retired: false, idleAt: oldIdleAt },
      ],
      preferences: {},
    }));

    const sessions = new Map();
    const leases = new Map();
    const accounts = new Map();
    const lifecycle = personalRuntime({
      sessions,
      leases,
      accounts,
      send: () => {},
      storeFile,
      idleMs: 180_000,
      probeEndpoint: async endpoint => {
        if (endpoint.endsWith(':21002')) {
          const err = new Error('connect ECONNREFUSED');
          err.cause = { code: 'ECONNREFUSED' };
          throw err;
        }
        if (endpoint.endsWith(':21005')) return false;
        return true;
      },
    });

    await lifecycle.reconcile();
    assert.equal(lifecycle.contexts.get('pw_dead_connrefused').retired, true);
    assert.equal(lifecycle.contexts.get('pw_dead_connrefused').idleAt, 0);
    assert.equal(lifecycle.contexts.get('pw_dead_http500').retired, true);
    assert.equal(lifecycle.contexts.get('pw_alive').retired, false);
    assert.equal(lifecycle.contexts.get('pw_alive').idleAt, oldIdleAt);
    lifecycle.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('personalRuntime cleans up stale lease on dead browser during reconcile and release', async () => {
  const dir = makeTempDir();
  try {
    const storeFile = path.join(dir, 'contexts.json');
    const sessions = new Map();
    const leases = new Map();
    const accounts = new Map();
    let aliveSet = new Set(['http://127.0.0.1:21002', 'http://127.0.0.1:21005']);

    const lifecycle = personalRuntime({
      sessions,
      leases,
      accounts,
      send: () => {},
      storeFile,
      idleMs: 180_000,
      probeEndpoint: async ep => {
        if (aliveSet.has(ep)) return true;
        const err = new Error('connect ECONNRESET');
        err.cause = { code: 'ECONNRESET' };
        throw err;
      },
      persistCookies: async () => {
        throw new Error('CDP unreachable');
      },
      closeEndpoint: async () => {},
    });

    lifecycle.contexts.set('pw_c1', { id: 'pw_c1', owner: 'o1', endpoint: 'http://127.0.0.1:21002', retired: false, idleAt: Date.now() });
    lifecycle.contexts.set('pw_c2', { id: 'pw_c2', owner: 'o1', endpoint: 'http://127.0.0.1:21005', retired: false, idleAt: Date.now() });
    const s1 = { token: 'a'.repeat(48), owner: 'o1', accountId: 'pw_c1', connections: 1 };
    const s2 = { token: 'b'.repeat(48), owner: 'o1', accountId: 'pw_c2', connections: 0 };
    lifecycle.decorate(s1);
    lifecycle.decorate(s2);
    sessions.set(s1.token, s1);
    sessions.set(s2.token, s2);
    leases.set('pw_c1', s1.token);
    leases.set('pw_c2', s2.token);

    // Chrome crashes while lease s1 is active, and s2 is releasing
    aliveSet.clear();

    await lifecycle.reconcile();
    assert.equal(lifecycle.contexts.get('pw_c1').retired, true);
    assert.equal(leases.has('pw_c1'), false);
    assert.equal(sessions.has(s1.token), false);

    // Explicitly verify release() on dead browser does not hang or keep lease
    lifecycle.contexts.get('pw_c2').retired = false;
    sessions.set(s2.token, s2);
    leases.set('pw_c2', s2.token);
    await lifecycle.stop(s2);
    assert.equal(lifecycle.contexts.get('pw_c2').retired, true);
    assert.equal(leases.has('pw_c2'), false);
    assert.equal(sessions.has(s2.token), false);

    lifecycle.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('personalRuntime periodic cleanup retires idle browsers and recovers protected check errors when browser stopped', async () => {
  const dir = makeTempDir();
  try {
    const storeFile = path.join(dir, 'contexts.json');
    const sessions = new Map();
    const leases = new Map();
    const accounts = new Map();
    const closed = [];
    let alive = true;

    const lifecycle = personalRuntime({
      sessions,
      leases,
      accounts,
      send: () => {},
      storeFile,
      idleMs: 100,
      checkIdleMs: 50,
      probeEndpoint: async () => alive,
      closeEndpoint: async (_ep, id) => {
        closed.push(id);
        alive = false;
      },
      inspectNativeIdle: async () => false,
    });

    // Context without nativeIdleExtensionId should retire automatically after idleMs
    lifecycle.contexts.set('pw_auto', {
      id: 'pw_auto',
      owner: 'o1',
      endpoint: 'http://127.0.0.1:21011',
      retired: false,
      idleAt: Date.now() - 200,
    });

    await new Promise(r => setTimeout(r, 150));
    assert.deepEqual(closed, ['pw_auto']);
    assert.equal(lifecycle.contexts.get('pw_auto').retired, true);

    // Protected context whose inspectNativeIdle throws after browser died should still be marked retired
    alive = false;
    lifecycle.contexts.set('pw_prot', {
      id: 'pw_prot',
      owner: 'o1',
      endpoint: 'http://127.0.0.1:21014',
      nativeIdleExtensionId: 'ext123',
      retired: false,
      idleAt: Date.now() - 200,
    });
    await lifecycle.retire(lifecycle.contexts.get('pw_prot'));
    assert.equal(lifecycle.contexts.get('pw_prot').retired, true);

    lifecycle.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('personalConnector integrates reconcile, close endpoint, worker exit detection and 2-slot capacity', async () => {
  const dir = makeTempDir();
  const prevFixture = process.env.UPLOADED_REMOTE_FIXTURE;
  try {
    const fixtureFile = path.join(dir, 'fixture.json');
    let currentSeedId = 'acc1';
    const writeFixture = id => {
      currentSeedId = id;
      fs.writeFileSync(fixtureFile, JSON.stringify({
        state: {
          csrf: 'wps-csrf',
          profiles: [
            { profileId: 'acc1', name: 'A1', cloudSaved: true },
            { profileId: 'acc2', name: 'A2', cloudSaved: true },
            { profileId: 'acc3', name: 'A3', cloudSaved: true },
          ],
        },
        shared: {
          startupPages: {
            acc1: ['https://example.com/1'],
            acc2: ['https://example.com/2'],
            acc3: ['https://example.com/3'],
          },
        },
        seed: { accountId: id, urls: ['https://example.com'] },
      }));
    };
    process.env.UPLOADED_REMOTE_FIXTURE = fixtureFile;
    process.env.REMOTE_IDLE_ROOT = path.join(dir, 'native-idle');

    const sessions = new Map();
    const leases = new Map();
    const accounts = new Map();
    const aliveEndpoints = new Set();
    const workerChildren = new Map();
    let nextPort = 21000;

    const lifecycle = personalRuntime({
      sessions,
      leases,
      accounts,
      send: (res, status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      },
      storeFile: path.join(dir, 'contexts.json'),
      idleMs: 180_000,
      probeEndpoint: async ep => aliveEndpoints.has(ep),
      closeEndpoint: async ep => {
        aliveEndpoints.delete(ep);
      },
      persistCookies: async () => {},
    });

    const capacity = createCapacityGate({
      contexts: lifecycle.contexts,
      total: 10,
      perOwner: 2,
      reserveBytes: 0,
      freeMemory: () => 64 * 1024 ** 3,
    });

    const connector = personalConnector({
      root: path.dirname(fileURLToPath(import.meta.url)),
      config: { originalRuntimeDescriptor: path.join(dir, 'unused.json') },
      accounts,
      sessions,
      leases,
      lifecycle,
      capacity,
      probeAlive: async c => aliveEndpoints.has(c.endpoint),
      resetPages: async () => {},
      launchWorker: async (seed, opts) => {
        const port = (nextPort += 3);
        const endpoint = `http://127.0.0.1:${port + 2}`;
        aliveEndpoints.add(endpoint);
        const child = new EventEmitter();
        workerChildren.set(seed.sourceAccountId, { child, endpoint });
        opts?.onSpawn?.(child);
        return {
          accountId: seed.accountId,
          endpoint,
          stream: `http://127.0.0.1:${port}`,
          bridge: `http://127.0.0.1:${port + 1}`,
          browserStarted: false,
          restoredSession: false,
        };
      },
    });

    const owner = { id: 'owner1', csrf: 'owner-csrf' };

    async function openAccount(profileId) {
      writeFixture(profileId);
      const req = makeReq('POST', '/uploaded/open', {
        headers: { 'x-wps-sync-key': 'wps-csrf' },
        body: { profileId },
      });
      const res = makeRes();
      await connector(req, res, new URL('http://127.0.0.1:14800/uploaded/open'), owner);
      return res;
    }

    // Open acc1 and acc2
    assert.equal((await openAccount('acc1')).statusCode, 200);
    assert.equal((await openAccount('acc2')).statusCode, 200);

    // 3rd account blocked while 2 are live
    const blocked = await openAccount('acc3');
    assert.equal(blocked.statusCode, 409);
    assert.match(blocked.json().error, /已打开两个环境/);

    // Simulate acc1 worker crashing/exiting unexpectedly
    const w1 = workerChildren.get('acc1');
    aliveEndpoints.delete(w1.endpoint);
    w1.child.emit('exit', 1);

    // Opening acc3 reconciles dead acc1 and succeeds immediately
    const opened3 = await openAccount('acc3');
    assert.equal(opened3.statusCode, 200);

    // Now acc2 and acc3 are warm (2/2). Close acc2 explicitly via /uploaded/close
    const closeReq = makeReq('POST', '/uploaded/close', {
      headers: { 'x-personal-csrf': owner.csrf },
      body: { profileId: 'acc2' },
    });
    const closeRes = makeRes();
    await connector(closeReq, closeRes, new URL('http://127.0.0.1:14800/uploaded/close'), owner);
    assert.equal(closeRes.statusCode, 200);

    // Runtime check shows 1 warm (acc3)
    const rtReq = makeReq('GET', '/uploaded/runtime');
    const rtRes = makeRes();
    await connector(rtReq, rtRes, new URL('http://127.0.0.1:14800/uploaded/runtime'), owner);
    const rt = rtRes.json();
    assert.equal(rt.limits.ownerWarm, 1);
    assert.equal(rt.contexts.find(c => c.sourceAccountId === 'acc2').warm, false);
    assert.equal(rt.contexts.find(c => c.sourceAccountId === 'acc3').warm, true);

    // Reopening acc1 succeeds now that acc2 was closed
    const reopened1 = await openAccount('acc1');
    assert.equal(reopened1.statusCode, 200);
    assert.equal(workspaceId(owner.id, 'acc1').startsWith('pw_acc1_'), true);

    lifecycle.dispose();
  } finally {
    if (prevFixture === undefined) delete process.env.UPLOADED_REMOTE_FIXTURE;
    else process.env.UPLOADED_REMOTE_FIXTURE = prevFixture;
    delete process.env.REMOTE_IDLE_ROOT;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('personalRuntime viewer close action forces immediate close and timeout probing handles transient vs persistent timeouts', async () => {
  const dir = makeTempDir();
  try {
    const storeFile = path.join(dir, 'contexts.json');
    const sessions = new Map();
    const leases = new Map();
    const accounts = new Map();
    const probeCounts = new Map();
    const closedIds = [];

    const lifecycle = personalRuntime({
      sessions,
      leases,
      accounts,
      send: (res, status, body, type = 'application/json; charset=utf-8') => {
        res.writeHead(status, { 'Content-Type': type });
        res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
      },
      storeFile,
      idleMs: 180_000,
      probeEndpoint: async ep => {
        const count = (probeCounts.get(ep) || 0) + 1;
        probeCounts.set(ep, count);
        if (ep.endsWith(':21020')) {
          if (count === 1) throw new DOMException('Timed out', 'TimeoutError');
          return true;
        }
        if (ep.endsWith(':21023')) {
          throw new DOMException('Timed out', 'TimeoutError');
        }
        return true;
      },
      closeEndpoint: async (_ep, id) => {
        closedIds.push(id);
      },
      persistCookies: async () => {},
      inspectNativeIdle: async () => false,
    });

    lifecycle.contexts.set('pw_flaky', { id: 'pw_flaky', owner: 'o1', endpoint: 'http://127.0.0.1:21020', retired: false, idleAt: Date.now() });
    lifecycle.contexts.set('pw_hung', { id: 'pw_hung', owner: 'o1', endpoint: 'http://127.0.0.1:21023', retired: false, idleAt: Date.now() });
    lifecycle.contexts.set('pw_view', {
      id: 'pw_view',
      owner: 'o1',
      endpoint: 'http://127.0.0.1:21026',
      nativeIdleExtensionId: 'ext-view',
      retired: false,
      idleAt: Date.now(),
    });

    const token = 'c'.repeat(48);
    const sView = { token, owner: 'o1', accountId: 'pw_view', connections: 1 };
    lifecycle.decorate(sView);
    sessions.set(token, sView);
    leases.set('pw_view', token);

    await lifecycle.reconcile();
    assert.equal(lifecycle.contexts.get('pw_flaky').retired, false);
    assert.equal(lifecycle.contexts.get('pw_hung').retired, true);

    const req = makeReq('POST', `/uploaded/viewer/${token}`, {
      body: { action: 'close', key: sView.viewerKey },
    });
    const res = makeRes();
    const handled = await lifecycle.handle(req, res, new URL(`http://127.0.0.1:14800/uploaded/viewer/${token}`), { id: 'o1' });
    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(closedIds, ['pw_view']);
    assert.equal(lifecycle.contexts.get('pw_view').retired, true);
    assert.equal(leases.has('pw_view'), false);
    assert.equal(sessions.has(token), false);

    lifecycle.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
