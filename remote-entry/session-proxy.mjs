import http from 'node:http';

export function proxySession(req, res, {account, kind, tail, common, rewrite, unavailable}) {
  const upstream = new URL(kind === 'bridge' ? account.bridge : account.stream);
  const headers = {...req.headers, host:upstream.host, origin:account.stream};
  delete headers.cookie;
  delete headers['x-company-csrf'];
  delete headers['accept-encoding'];
  const failed = () => {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) res.destroy();
    else unavailable();
  };

  const request = http.request({hostname:upstream.hostname, port:upstream.port, path:tail, method:req.method, headers}, response => {
    response.on('error', failed);
    const outgoing = {...response.headers};
    for (const [name, value] of Object.entries(common)) outgoing[name.toLowerCase()] = value;
    delete outgoing['access-control-allow-origin'];
    delete outgoing['content-security-policy'];
    delete outgoing['set-cookie'];
    if (kind === 'bridge' && tail.split('?')[0] === '/download') {
      outgoing['x-frame-options'] = 'SAMEORIGIN';
    }
    if (rewrite) {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        if (res.destroyed) return;
        const content = rewrite(Buffer.concat(chunks).toString());
        delete outgoing['content-length'];
        delete outgoing['content-encoding'];
        res.writeHead(response.statusCode, outgoing);
        res.end(content);
      });
      return;
    }
    const eventStream = /^text\/event-stream(?:\s*;|$)/i.test(response.headers['content-type'] || '');
    if (eventStream) outgoing['x-accel-buffering'] = 'no';
    res.writeHead(response.statusCode, outgoing);
    if (eventStream) res.flushHeaders?.();
    response.pipe(res);
  });
  request.on('error', failed);
  req.on('close', () => {
    // Normal completion of the request body also emits close.
    if (!req.complete && !res.writableEnded) request.destroy();
  });
  res.on('close', () => {
    if (!res.writableEnded) request.destroy();
  });
  req.pipe(request);
}
