import assert from 'node:assert/strict';
import {once} from 'node:events';
import http from 'node:http';
import test from 'node:test';
import {proxySession} from './session-proxy.mjs';

async function listening(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function gateway(t, backend, kind = 'bridge', rewrite = null) {
  return listening(t, (req, res) => proxySession(req, res, {
    account:{bridge:backend, stream:backend}, kind, tail:req.url,
    common:{'X-Frame-Options':'DENY', 'Cache-Control':'no-store'}, rewrite,
    unavailable:() => res.writeHead(502).end()
  }));
}

test('download forwards Range and starts streaming before upstream completes', {timeout:5000}, async t => {
  let finish;
  const backend = await listening(t, (req, res) => {
    assert.equal(req.url, '/download?id=test');
    assert.equal(req.headers.range, 'bytes=1-6');
    assert.equal(req.headers.cookie, undefined);
    res.writeHead(206, {
      'Content-Type':'application/octet-stream', 'Content-Length':'6', 'Content-Range':'bytes 1-6/8',
      'Content-Disposition':'attachment; filename="table.xlsx"', 'X-Frame-Options':'DENY'
    });
    if (req.method === 'HEAD') { res.end(); return; }
    finish = () => res.end('def');
    res.write('abc');
  });
  const base = await gateway(t, backend);
  const request = http.get(base + '/download?id=test', {headers:{Range:'bytes=1-6', Cookie:'private=1'}});
  const [response] = await once(request, 'response', {signal:t.signal});
  assert.equal(response.statusCode, 206);
  assert.equal(response.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(response.headers['content-range'], 'bytes 1-6/8');
  assert.equal(response.headers['content-disposition'], 'attachment; filename="table.xlsx"');
  const [chunk] = await once(response, 'data', {signal:t.signal});
  assert.equal(chunk.toString(), 'abc');
  const end = once(response, 'data', {signal:t.signal});
  finish();
  assert.equal((await end)[0].toString(), 'def');
  const head = await fetch(base + '/download?id=test', {method:'HEAD', headers:{Range:'bytes=1-6'}, signal:t.signal});
  assert.equal(head.status, 206);
  assert.equal(head.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(head.headers.get('content-length'), '6');
  assert.equal(await head.text(), '');
});

test('SSE headers flush before events and disconnect closes upstream', {timeout:5000}, async t => {
  let sendEvent, closed;
  const upstreamClosed = new Promise(resolve => { closed = resolve; });
  const backend = await listening(t, (req, res) => {
    assert.equal(req.url, '/downloads/events');
    res.on('close', closed);
    res.writeHead(200, {'Content-Type':'text/event-stream; charset=utf-8'});
    res.flushHeaders();
    sendEvent = () => res.write('event: init\ndata: {"files":[]}\n\n');
  });
  const base = await gateway(t, backend);
  const request = http.get(base + '/downloads/events');
  const [response] = await once(request, 'response', {signal:t.signal});
  assert.equal(response.headers['x-accel-buffering'], 'no');
  assert.equal(response.headers['x-frame-options'], 'DENY');
  const data = once(response, 'data', {signal:t.signal});
  sendEvent();
  assert.equal((await data)[0].toString(), 'event: init\ndata: {"files":[]}\n\n');
  request.destroy();
  await upstreamClosed;
});

test('view rewrite preserves default frame policy and recalculates content length', {timeout:5000}, async t => {
  const backend = await listening(t, (req, res) => {
    res.writeHead(200, {'Content-Type':'text/html', 'Content-Length':4, 'X-Frame-Options':'SAMEORIGIN'});
    res.end('view');
  });
  const base = await gateway(t, backend, 'view', text => text + ' rewritten');
  const response = await fetch(base + '/', {signal:t.signal});
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(await response.text(), 'view rewritten');
});
