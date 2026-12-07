import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { personalConnector } from './personal-connector.mjs';
import { personalRuntime } from './personal-runtime.mjs';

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

function makeReq(method, pathname, { host = '127.0.0.1:14800', origin = `http://${host}`, headers = {}, body } = {}) {
  const raw = body !== undefined ? JSON.stringify(body) : '';
  const req = Readable.from(raw ? [Buffer.from(raw)] : []);
  req.method = method;
  req.url = pathname;
  req.headers = { host, ...(origin ? { origin } : {}), ...headers };
  return req;
}

test('personalConnector injects Mihomo proxy into launch seed and fails closed on proxy error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mihomo-connector-'));
  const prevFixture = process.env.UPLOADED_REMOTE_FIXTURE;
  const fixturePath = path.join(dir, 'fixture.json');
  fs.writeFileSync(
    fixturePath,
    JSON.stringify({
      state: {
        csrf: 'csrf-1',
        profiles: [{ profileId: 'acc1', name: 'Account 1', cloudSaved: true }],
      },
      shared: { startupPages: { acc1: ['https://example.com'] } },
      seed: {
        accountId: 'acc1',
        name: 'Account 1',
        version: 'v1',
        profile: { ua: '', timezone: 'Asia/Tokyo', screenWidth: 1920, screenHeight: 1080, proxy: null, fingerprintSeed: 1 },
        session: { cookies: [{ name: 'sid', value: '1', domain: 'example.com', path: '/' }], origins: [] },
        extensions: [],
        urls: ['https://example.com'],
      },
    }),
  );
  process.env.UPLOADED_REMOTE_FIXTURE = fixturePath;

  try {
    const sessions = new Map();
    const leases = new Map();
    const accounts = new Map();
    const lifecycle = personalRuntime({
      sessions,
      leases,
      accounts,
      send: () => {},
      storeFile: path.join(dir, 'contexts.json'),
      idleMs: 180000,
      checkIdleMs: 60000,
      probeEndpoint: async () => true,
      closeEndpoint: async () => {},
      persistCookies: async () => ({ cookieCount: 0 }),
      inspectNativeIdle: async () => ({ safe: true, reasons: [] }),
    });

    let launchedSeed = null;
    const handler = personalConnector({
      root: path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
      config: { originalRuntimeDescriptor: path.join(dir, 'missing-runtime.json') },
      accounts,
      sessions,
      leases,
      lifecycle,
      resolveProxy: async () => ({
        type: 'http',
        host: '127.0.0.1',
        port: '50430',
        user: 'account-browser',
        pass: 'secret',
      }),
      launchWorker: async (seed, opts) => {
        launchedSeed = seed;
        const child = new EventEmitter();
        opts.onSpawn?.(child);
        return {
          accountId: seed.accountId,
          endpoint: 'http://127.0.0.1:21002',
          stream: 'http://127.0.0.1:21000',
          bridge: 'http://127.0.0.1:21001',
          browserStarted: false,
          restoredSession: false,
        };
      },
      resetPages: async () => {},
    });

    const owner = { id: 'owner1', csrf: 'csrf-owner' };
    const req = makeReq('POST', '/uploaded/open', {
      headers: { 'x-wps-sync-key': 'csrf-1' },
      body: { profileId: 'acc1' },
    });
    const res = makeRes();
    await handler(req, res, new URL('http://127.0.0.1:14800/uploaded/open'), owner);
    assert.equal(res.statusCode, 200);
    assert.equal(launchedSeed.profile.proxy.host, '127.0.0.1');
    assert.equal(launchedSeed.profile.proxy.port, '50430');

    // Cross-site POST to /local/mihomo-bind must be blocked with 403
    const badReq = makeReq('POST', '/local/mihomo-bind', {
      origin: 'https://evil.example',
      headers: { 'sec-fetch-site': 'cross-site' },
      body: { profileId: 'acc1', target: 'NodeA' },
    });
    const badRes = makeRes();
    await handler(badReq, badRes, new URL('http://127.0.0.1:14800/local/mihomo-bind'), owner);
    assert.equal(badRes.statusCode, 403);

    // Fail-closed: when Mihomo proxy resolution throws, browser does not launch
    const failHandler = personalConnector({
      root: path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
      config: { originalRuntimeDescriptor: path.join(dir, 'missing-runtime.json') },
      accounts: new Map(),
      sessions: new Map(),
      leases: new Map(),
      lifecycle,
      resolveProxy: async () => {
        throw Error('该账号已绑定 Mihomo 代理，但 Mihomo 内核未运行，已阻止直连启动');
      },
      launchWorker: async () => {
        throw Error('should not launch');
      },
      resetPages: async () => {},
    });
    const failReq = makeReq('POST', '/uploaded/open', {
      headers: { 'x-wps-sync-key': 'csrf-1' },
      body: { profileId: 'acc1' },
    });
    const failRes = makeRes();
    await failHandler(failReq, failRes, new URL('http://127.0.0.1:14800/uploaded/open'), owner);
    assert.equal(failRes.statusCode, 409);
    assert.match(failRes.json().error, /已阻止直连启动/);
  } finally {
    if (prevFixture === undefined) delete process.env.UPLOADED_REMOTE_FIXTURE;
    else process.env.UPLOADED_REMOTE_FIXTURE = prevFixture;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
