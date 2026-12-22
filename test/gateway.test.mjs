import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import tls from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const proxy = fileURLToPath(new URL('../proxy.mjs', import.meta.url));
const binary = process.env.CLAUDE_OFFICE_TEST_BINARY;
const command = binary || process.execPath;
const baseArgs = binary ? [] : [proxy];
const addInOrigin = 'https://pivot.claude.ai';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await promisify(server.close.bind(server))();
  return port;
}

function certificate(dir, name, { days = 90, san = 'DNS:localhost' } = {}) {
  const cert = path.join(dir, `${name}.pem`);
  const key = path.join(dir, `${name}.key`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', String(days), '-nodes',
    '-keyout', key, '-out', cert, '-subj', '/CN=claude-office-test-' + name, '-addext', `subjectAltName=${san}`],
  { stdio: 'ignore' });
  return { cert, key };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-office-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { cert, key } = certificate(dir, 'localip');
  fs.copyFileSync(cert, path.join(dir, 'localhost.pem'));
  fs.copyFileSync(key, path.join(dir, 'localhost.key'));
  return {
    dir, cert, key,
    env: {
      PATH: '/usr/bin:/bin',
      CLAUDE_OFFICE_DIR: dir,
      NODE_EXTRA_CA_CERTS: cert,
      NODE_OPTIONS: '--dns-result-order=ipv4first',
    },
  };
}

function cli(env, ...args) {
  return run(command, [...baseArgs, ...args], { env, timeout: 5_000 });
}

function httpsRequest(port, cert, target, {
  method, headers, body, upload, timeout = 3_000, servername = 'localhost', ca = fs.readFileSync(cert),
} = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', servername, port, path: target,
      ca, agent: false, method, headers, signal: AbortSignal.timeout(timeout) }, (res) => {
      if (res.statusCode === 204) res.resume();
      resolve(new Response(res.statusCode === 204 ? null : Readable.toWeb(res), {
        status: res.statusCode, headers: res.headers,
      }));
    });
    req.on('error', reject);
    if (upload) Promise.resolve(upload(req)).catch((err) => req.destroy(err));
    else req.end(body);
  });
}

async function withProxy(t, env, port, check) {
  const child = spawn(command, [...baseArgs, 'run'], { env, signal: t.signal });
  try {
    let stdout = '';
    let stderr = '';
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => reject(new Error(`proxy exited (${code}): ${stdout}${stderr}`)));
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.includes(`add-in Gateway URL: https://127-0-0-1.local-ip.sh:${port}`)) resolve();
      });
    });
    await check(() => stdout + stderr);
    return { stdout, stderr };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
}

test('LiteLLM Gateway mode over HTTPS', { timeout: 25_000 }, async (t) => {
  const { cert, key, env } = fixture(t);

  const catalog = { object: 'list', data: [{ id: 'test-model', object: 'model' }] };
  const start = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_test"}}\n\n';
  const stop = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  let lastRequest;
  let finishStream;
  let html = false;
  const gateway = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      lastRequest = { method: req.method, url: req.url, headers: req.headers, body };
      if (req.method === 'GET' && req.url.split('?')[0] === '/openai/v1/models') {
        if (html) {
          res.writeHead(200, { 'content-type': 'text/html' }).end('<html></html>');
        } else if (req.headers['x-api-key'] === 'fixture' || req.headers.authorization === 'Bearer fixture') {
          res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'catalog-id' }).end(JSON.stringify(catalog));
        } else {
          res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
        }
      } else if (req.method === 'POST' && req.url.split('?')[0] === '/anthropic/v1/messages') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'provider-id' }).write(start);
        finishStream = () => res.end(stop);
      } else {
        res.writeHead(404).end();
      }
    });
  });
  const gatewayPort = await listen(gateway);
  t.after(() => {
    gateway.closeAllConnections();
    return promisify(gateway.close.bind(gateway))();
  });
  const origin = `https://localhost:${gatewayPort}`;

  await assert.rejects(cli(env, 'set-upstream', origin, '--unknown'), { code: 1 });
  await cli(env, 'set-upstream', origin, '--litellm-anthropic');
  const savedUrl = (await cli(env, 'url')).stdout.trim();
  const httpsPort = Number(new URL(savedUrl).port);
  assert.ok(httpsPort >= 1 && httpsPort <= 65535);
  assert.equal(savedUrl, `https://127-0-0-1.local-ip.sh:${httpsPort}/anthropic`);
  const request = (target, options) => httpsRequest(httpsPort, cert, target, options);
  const beforeStart = (await cli(env, 'doctor')).stdout;
  assert.match(beforeStart, new RegExp(`https port:\\s+${httpsPort} \\(available\\)`));
  assert.match(beforeStart, /http port:\s+disabled/);
  assert.match(beforeStart, /local proxy:\s+unavailable/);
  assert.match(beforeStart, /HTTP 401 .*authentication required/);
  html = true;
  assert.match((await cli(env, 'doctor')).stdout, /HTTP 200 .*unexpected HTML/);
  html = false;

  const { stdout } = await withProxy(t, env, httpsPort, async () => {
    const trustedHost = { ...env, CLAUDE_OFFICE_HOSTNAME: 'localhost' };
    const running = (await cli(trustedHost, 'doctor')).stdout;
    assert.match(running, new RegExp(`https port:\\s+${httpsPort} \\(in use\\)`));
    assert.match(running, /local proxy:\s+ready \(HTTPS and Office preflight passed\)/);
    assert.match((await cli(env, 'doctor')).stdout, /local proxy:\s+unavailable/);
    const otherService = { ...trustedHost, CLAUDE_OFFICE_HTTPS_PORT: String(gatewayPort) };
    assert.match((await cli(otherService, 'doctor')).stdout, /local proxy:\s+unexpected Office preflight \(HTTP 404\)/);
    for (const [prefix, auth] of [['/anthropic', { 'x-api-key': 'fixture' }], ['', { authorization: 'Bearer fixture' }]]) {
      const models = await request(`${prefix}/v1/models?after_id=a%2fb&limit=1`, {
        headers: { origin: addInOrigin, ...auth },
      });
      assert.equal(models.status, 200);
      assert.deepEqual(await models.json(), catalog);
      assert.equal(lastRequest.url, '/openai/v1/models?after_id=a%2fb&limit=1');
      assert.equal(lastRequest.headers.origin, origin);
      assert.equal(models.headers.get('x-request-id'), 'catalog-id');
      assert.match(models.headers.get('access-control-expose-headers'), /\bx-request-id\b/);

      const headers = { origin: addInOrigin, 'content-type': 'application/json',
        'anthropic-version': '2023-06-01', 'anthropic-beta': 'fixture-beta', ...auth };
      const body = JSON.stringify({ model: 'test-model', stream: true });
      const messages = await request(`${prefix}/v1/messages?beta=true`, { method: 'POST', headers, body });
      assert.equal(messages.status, 200);
      assert.equal(messages.headers.get('content-type'), 'text/event-stream');
      assert.equal(messages.headers.get('request-id'), 'provider-id');
      assert.equal(messages.headers.get('access-control-allow-origin'), addInOrigin);
      assert.equal(lastRequest.url, '/anthropic/v1/messages?beta=true');
      for (const name of ['anthropic-version', 'anthropic-beta', ...Object.keys(auth)]) {
        assert.equal(lastRequest.headers[name], headers[name]);
      }
      assert.equal(lastRequest.body, body);
      const reader = messages.body.getReader();
      let received = '';
      while (received.length < start.length) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        received += Buffer.from(chunk.value).toString();
      }
      assert.equal(received, start);
      finishStream();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        received += Buffer.from(chunk.value).toString();
      }
      assert.equal(received, start + stop);
    }

    const unauthorized = await request('/anthropic/v1/models', { headers: { origin: addInOrigin } });
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get('access-control-allow-origin'), addInOrigin);
    assert.deepEqual(await unauthorized.json(), { error: 'unauthorized' });
    lastRequest = null;
    const preflight = await request('/anthropic/v1/messages', { method: 'OPTIONS', headers: {
      origin: addInOrigin, 'access-control-request-headers': 'x-api-key,anthropic-beta',
    } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), addInOrigin);
    assert.equal(preflight.headers.get('access-control-allow-headers'), 'x-api-key,anthropic-beta');
    assert.equal(lastRequest, null);
    const otherOrigin = await request('/v1/models', { headers: { origin: 'https://example.org' } });
    assert.equal(otherOrigin.headers.get('access-control-allow-origin'), null);
    assert.equal(otherOrigin.status, 403);
    assert.equal(lastRequest, null);
    await otherOrigin.text();

    for (const [method, target] of [['POST', '/v1/models'], ['GET', '/v1/messages'],
      ['GET', '/anthropic/v1/models/'], ['GET', '/custom/v1/models']]) {
      const response = await request(target, { method });
      assert.equal(response.status, 404);
      assert.equal(lastRequest.url, target);
    }
  });
  assert.match(stdout, /\[claude-office\] \d{4}-\d\d-\d\dT[\d:.]+Z starting proxy on HTTPS port/);
  assert.match(stdout, /\[claude-office\] \d{4}-\d\d-\d\dT[\d:.]+Z add-in Gateway URL/);

  await withProxy(t, env, httpsPort, async () => {
    assert.equal((await cli(env, 'url')).stdout.trim(), savedUrl);
    const response = await request('/anthropic/v1/models', { headers: { 'x-api-key': 'fixture' } });
    assert.deepEqual(await response.json(), catalog);
  });

  await cli(env, 'set-upstream', origin);
  assert.match((await cli(env, 'url')).stdout, new RegExp(`:${httpsPort}<PATH>`));
  await withProxy(t, env, httpsPort, async () => {
    for (const target of ['/v1/models', '/anthropic/v1/models', '/v1/messages']) {
      const response = await request(target, { method: target.endsWith('/messages') ? 'POST' : 'GET' });
      assert.equal(response.status, 404);
      assert.equal(lastRequest.url, target);
    }
  });
});

test('persistent port settings and loopback bind failures', { timeout: 25_000 }, async (t) => {
  const { env, cert, dir } = fixture(t);
  const configFile = path.join(dir, 'config.json');
  const saved = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const occupied = net.createServer((socket) => socket.destroy());
  const busyPort = await listen(occupied);
  const upstream = `https://127.0.0.1:${busyPort}`;
  t.after(() => promisify(occupied.close.bind(occupied))());

  const foreground = { ...env, CLAUDE_OFFICE_UPSTREAM: upstream };
  await assert.rejects(cli(foreground, 'run'), { code: 1, stderr: /set-ports --https-port auto/ });
  const explicit = { ...foreground, CLAUDE_OFFICE_HTTPS_PORT: String(await freePort()) };
  await withProxy(t, explicit, explicit.CLAUDE_OFFICE_HTTPS_PORT, async () => {
    assert.equal((await httpsRequest(explicit.CLAUDE_OFFICE_HTTPS_PORT, cert, '/', { method: 'OPTIONS' })).status, 204);
  });

  // An existing installation can pin its URL without changing its gateway or routing mode.
  fs.writeFileSync(configFile, JSON.stringify({ upstream, litellmAnthropic: true }));
  assert.match((await cli(env, 'doctor')).stdout, /https port:\s+unconfigured/);
  assert.match((await cli(explicit, 'set-ports', '--https-port', String(busyPort))).stdout, /brew services restart claude-office/);
  assert.deepEqual(saved(), { upstream, litellmAnthropic: true, httpsPort: busyPort, httpPort: 'off' });
  assert.match((await cli(env, 'url')).stdout, new RegExp(`:${busyPort}/anthropic`));
  assert.match((await cli(explicit, 'url')).stdout, new RegExp(`:${explicit.CLAUDE_OFFICE_HTTPS_PORT}/anthropic`));
  assert.match((await cli(env, 'doctor')).stdout, new RegExp(`https port:\\s+${busyPort} \\(in use\\)`));

  await assert.rejects(cli(env, 'run'), (err) => {
    assert.equal(err.code, 1);
    assert.match(err.stderr, new RegExp(`could not listen on HTTPS port ${busyPort}`));
    assert.match(err.stderr, /claude-office set-ports --https-port auto/);
    assert.doesNotMatch(err.stdout, /add-in Gateway URL/);
    return true;
  });
  assert.equal(saved().httpsPort, busyPort);
  for (const args of [[], ['--https-port'], ['--http-port', 'off', '--http-port', 'off'], ['--unknown', '1234']]) {
    await assert.rejects(cli(env, 'set-ports', ...args), { code: 1, stderr: /usage: claude-office set-ports/ });
  }
  for (const port of ['0', '65536', '-1', '3.5', '0x20']) {
    await assert.rejects(cli(env, 'set-ports', '--https-port', port), { code: 1, stderr: /integer from 1 to 65535/ });
  }
  await assert.rejects(cli(env, 'set-ports', '--http-port', String(busyPort)), { code: 1, stderr: /ports must be different/ });
  await assert.rejects(cli({ ...env, CLAUDE_OFFICE_HTTP_PORT: 'auto' }, 'run'), { code: 1, stderr: /invalid HTTP port/ });
  assert.deepEqual(saved(), { upstream, litellmAnthropic: true, httpsPort: busyPort, httpPort: 'off' });

  await cli(env, 'set-ports', '--https-port', 'auto', '--http-port', String(busyPort));
  const { httpsPort } = saved();
  assert.notEqual(httpsPort, busyPort);
  const { stderr } = await withProxy(t, env, httpsPort, async () => {
    assert.equal((await httpsRequest(httpsPort, cert, '/', { method: 'OPTIONS' })).status, 204);
  });
  assert.match(stderr, new RegExp(`could not listen on optional HTTP port ${busyPort}`));
  assert.match((await cli(env, 'doctor')).stdout, new RegExp(`http port:\\s+${busyPort} \\(in use\\)`));
  assert.match((await cli({ ...env, CLAUDE_OFFICE_HTTP_PORT: 'off' }, 'doctor')).stdout, /http port:\s+disabled/);

  await cli(env, 'set-ports', '--http-port', 'off');
  const httpPort = await freePort();
  await withProxy(t, { ...env, CLAUDE_OFFICE_HTTP_PORT: String(httpPort) }, httpsPort, async () => {
    const response = await fetch(`http://127.0.0.1:${httpPort}/`, { method: 'OPTIONS', signal: AbortSignal.timeout(3_000) });
    assert.equal(response.status, 204);
  });
  assert.deepEqual(saved(), { upstream, litellmAnthropic: true, httpsPort, httpPort: 'off' });
});

test('LiteLLM streaming Messages retain the issuing search deployment', { timeout: 25_000 }, async (t) => {
  const { cert, key, env, dir } = fixture(t);
  const alias = 'fixture-model';
  const primary = 'primary-id';
  const alternate = 'alternate-id';
  const encrypted = 'opaque-fixture-not-for-logs';
  const requestId = 'req_fixture012345';
  const received = [];
  const gateway = https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    received.push({ path: req.url, body, token: req.headers['x-api-key'] });
    if (body.messages.at(-1).content === 'another invalid request' || (body.messages.length > 1 && body.model !== alternate)) {
      const message = body.messages.at(-1).content === 'another invalid request'
        ? 'Invalid max_tokens'
        : 'messages.1.content.0: Invalid `encrypted_content` in `search_result` block';
      res.writeHead(400, { 'content-type': 'application/json', 'request-id': requestId });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message } }));
      return;
    }
    const start = `event: message_start\r\ndata: ${JSON.stringify({ type: 'message_start', message: { model: body.model } })}\r\n\r\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-litellm-model-id': body.model });
    res.write(start.slice(0, 42));
    setImmediate(() => res.end(start.slice(42) + 'event: message_stop\ndata: {"type":"message_stop"}\n\n'));
  });
  const gatewayPort = await listen(gateway);
  t.after(() => {
    gateway.closeAllConnections();
    return promisify(gateway.close.bind(gateway))();
  });
  await assert.rejects(cli(env, 'set-model-deployments', alias, primary), { code: 1 });
  await cli(env, 'set-upstream', `https://localhost:${gatewayPort}`, '--litellm-anthropic');
  await assert.rejects(cli(env, 'set-model-deployments', alias, primary, primary), { code: 1 });
  await cli(env, 'set-model-deployments', alias, primary, alternate);
  const port = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'))).httpsPort;
  const ask = (messages, stream = true) => httpsRequest(port, cert, '/v1/messages?beta=true', {
    method: 'POST', headers: { origin: addInOrigin, 'content-type': 'application/json', 'x-api-key': 'private-token-fixture' },
    body: JSON.stringify({ model: alias, stream, messages }),
  });
  const first = [{ role: 'user', content: 'Search the web.' }];
  const history = [
    ...first,
    { role: 'assistant', content: [{ type: 'web_search_tool_result', content: [{ type: 'web_search_result', encrypted_content: encrypted }] }] },
    { role: 'user', content: 'Use the previous result.' },
  ];
  const { stdout } = await withProxy(t, env, port, async () => {
    const fresh = await ask(first);
    assert.equal(fresh.status, 200);
    assert.match(await fresh.text(), /"model":"fixture-model"/);
    const recovered = await ask(history);
    assert.equal(recovered.status, 200);
    assert.match(await recovered.text(), /"model":"fixture-model"/);
    assert.match(await (await ask(history)).text(), /"model":"fixture-model"/);
    const bad = await ask([...history.slice(0, 2), { role: 'user', content: 'another invalid request' }]);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.message, 'Invalid max_tokens');
    await (await ask(first, false)).text();
  });
  assert.deepEqual(received.map(({ body }) => body.model), [primary, primary, alternate, alternate, alternate, alias]);
  assert.deepEqual(received[1].body.messages, history);
  assert.deepEqual(received[2].body.messages, history);
  assert.ok(received.every(({ path, token }) => path === '/anthropic/v1/messages?beta=true' && token === 'private-token-fixture'));
  assert.match(stdout, /reason=encrypted_search_deployment .*retry=alternate/);
  assert.match(stdout, /status=400 request_id=req_fixture012345 bytes=\d+ elapsed_ms=\d+/);
  assert.doesNotMatch(stdout, /private-token-fixture|opaque-fixture-not-for-logs|Invalid max_tokens/);
  await cli(env, 'set-model-deployments', alias);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'))).modelDeployments, {});
});

const alias = 'fixture-alias';
const primary = 'fixture-primary';
const alternate = 'fixture-alternate';
const requestId = 'req_fixture012345';
const secretKey = 'private-api-key-fixture';
const messagePath = '/v1/messages';
const json = 'application/json';
const sse = 'text/event-stream';
const stopEvent = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
const byteLimit = 16 * 1024 * 1024;
const rejection = 'messages.1.content.0: Invalid `encrypted_content` in `search_result` block';

function payload(token, padding) {
  return JSON.stringify({
    model: alias, stream: true,
    messages: token ? [{
      role: 'assistant', content: [{
        type: 'web_search_tool_result', content: [{ type: 'web_search_result', encrypted_content: token }],
      }],
    }] : [],
    ...(padding !== undefined && { padding }),
  });
}

function responseStart(model) {
  return `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model } })}\n\n`;
}

function invalidSearch(message = rejection) {
  return JSON.stringify({ error: { type: 'invalid_request_error', message } });
}

async function collect(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function waitFor(check, message) {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail(typeof message === 'function' ? message() : message);
}

async function gatewayFixture(t, handle, options = {}) {
  const f = options.fixture || fixture(t);
  const gateway = options.server || https.createServer({
    cert: fs.readFileSync(f.cert), key: fs.readFileSync(f.key),
  }, (req, res) => {
    Promise.resolve(handle(req, res)).catch((err) => res.destroy(err));
  });
  const sockets = new Set();
  gateway.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const gatewayPort = await listen(gateway);
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return promisify(gateway.close.bind(gateway))();
  });
  const upstream = `https://localhost:${gatewayPort}`;
  const port = await freePort();
  fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({
    upstream, httpsPort: port, litellmAnthropic: true, modelDeployments: { [alias]: [primary, alternate] },
  }));
  const request = (target, opts) => httpsRequest(port, f.cert, target, opts);
  const ask = (body, { headers, ...opts } = {}) => request(messagePath, {
    method: 'POST', body, ...opts,
    headers: { origin: addInOrigin, 'content-type': json, 'x-api-key': secretKey, ...headers },
  });
  return { ...f, port, upstream, ask, request };
}

test('TLS handshake deadline and pre-header transport failure', { timeout: 12_000 }, async (t) => {
  let closeImmediately = false;
  let closed = 0;
  const server = net.createServer((socket) => {
    socket.on('close', () => closed++);
    socket.resume();
    if (closeImmediately) socket.destroy();
  });
  const { env, port, request } = await gatewayFixture(t, null, { server });
  await withProxy(t, { ...env, CLAUDE_OFFICE_CONNECT_TIMEOUT_MS: '400' }, port, async (logs) => {
    const stalled = await request('/');
    assert.equal(stalled.status, 504);
    assert.equal((await stalled.json()).error, 'proxy_upstream_timeout');
    await waitFor(() => closed === 1, 'TLS handshake socket was not closed');
    assert.match(logs(), /phase=connect .*status=504/);
    closeImmediately = true;
    const broken = await request('/');
    assert.equal(broken.status, 502);
    assert.deepEqual(await broken.json(), { error: 'proxy_upstream_error' });
    assert.match(logs(), /phase=connect .*status=502/);
  });
});

test('response headers deadline starts after the upload', { timeout: 12_000 }, async (t) => {
  let closed = false;
  const { env, port, request, ask } = await gatewayFixture(t, async (req, res) => {
    res.on('close', () => { if (req.url === '/stall') closed = true; });
    const body = await collect(req);
    if (req.url === '/anthropic/v1/messages') res.end(body);
  });
  await withProxy(t, { ...env, CLAUDE_OFFICE_HEADERS_TIMEOUT_MS: '500' }, port, async (logs) => {
    const slow = await ask(undefined, { headers: { 'content-type': 'text/plain' }, upload: async (req) => {
      req.write('slow');
      await delay(750);
      req.end(' upload');
    } });
    assert.equal(slow.status, 200);
    assert.equal(await slow.text(), 'slow upload');
    const response = await request('/stall');
    assert.equal(response.status, 504);
    await response.text();
    await waitFor(() => closed, 'upstream request remained open');
    assert.match(logs(), /phase=response_headers .*status=504/);
  });
});

test('stream idle deadline, active SSE and client cancellation', { timeout: 12_000 }, async (t) => {
  const closed = new Set();
  const { env, port, request } = await gatewayFixture(t, async (req, res) => {
    res.on('close', () => closed.add(req.url));
    res.writeHead(200, { 'content-type': sse }).write(': live\n\n');
    if (req.url !== '/active') return;
    for (let i = 0; i < 5; i++) {
      await delay(150);
      res.write(': live\n\n');
    }
    res.end(stopEvent);
  });
  await withProxy(t, { ...env, CLAUDE_OFFICE_IDLE_TIMEOUT_MS: '500' }, port, async (logs) => {
    const active = await request('/active');
    assert.equal(await active.text(), ': live\n\n'.repeat(6) + stopEvent);
    const stalled = await request('/idle');
    assert.equal(stalled.status, 200);
    assert.equal(await stalled.text(), ': live\n\n');
    await waitFor(() => closed.has('/idle'), 'idle stream did not close upstream');
    assert.match(logs(), /phase=response_body .*reason=timeout/);
    const cancelled = await request('/cancel');
    await cancelled.body.cancel();
    await waitFor(() => closed.has('/cancel'), 'client cancellation did not close upstream');
  });
});

test('fixed-length and chunked JSON are pinned and uninspectable uploads survive unchanged', { timeout: 25_000 }, async (t) => {
  const received = [];
  const { env, port, ask } = await gatewayFixture(t, async (req, res) => {
    const body = await collect(req);
    received.push({ length: body.length, hash: createHash('sha256').update(body).digest('hex'), headers: req.headers,
      model: body.length < 1024 && !req.headers['content-encoding'] ? JSON.parse(body).model : undefined });
    res.end('ok');
  });
  const small = payload();
  const atLimit = payload(undefined, 'p'.repeat(byteLimit - Buffer.byteLength(payload(undefined, ''))));
  const overLimit = atLimit + ' ';
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  const chunked = { upload: (req) => { req.write(small.slice(0, 8)); req.end(small.slice(8)); } };
  const compressed = gzipSync(small);
  await withProxy(t, env, port, async (logs) => {
    assert.equal(await (await ask(small)).text(), 'ok');
    assert.equal(await (await ask(undefined, chunked)).text(), 'ok');
    assert.deepEqual(received.slice(0, 2).map((r) => r.model), [primary, primary]);
    for (const [body, options] of [
      [atLimit, {}],
      [overLimit, {}],
      [overLimit, { upload: async (req) => {
        for (let offset = 0; offset < overLimit.length; offset += 128 * 1024) {
          if (!req.write(overLimit.slice(offset, offset + 128 * 1024))) await once(req, 'drain');
        }
        req.end();
      } }],
      [compressed, { headers: { 'content-encoding': 'gzip' } }],
      [small, { headers: { 'content-type': 'text/plain' } }],
    ]) {
      assert.equal(await (await ask(options.upload ? undefined : body, { timeout: 8_000, ...options })).text(), 'ok');
    }
    assert.equal(received[2].hash, hash(atLimit.replace(alias, primary)));
    for (const index of [3, 4]) {
      assert.equal(received[index].length, Buffer.byteLength(overLimit));
      assert.equal(received[index].hash, hash(overLimit));
    }
    assert.equal(received[5].hash, hash(compressed));
    assert.equal(received[6].hash, hash(small));
    assert.match(logs(), /pinning=skipped reason=body_limit/);
    assert.match(logs(), /pinning=skipped reason=content_encoding/);
    assert.match(logs(), /pinning=skipped reason=content_type/);
  });
});

test('shared upload inspection budget releases reservations on cancellation', { timeout: 18_000 }, async (t) => {
  const models = [];
  const { env, port, ask } = await gatewayFixture(t, async (req, res) => {
    try {
      models.push(JSON.parse(await collect(req)).model);
      res.end('ok');
    } catch { /* intentionally cancelled uploads */ }
  });
  await withProxy(t, env, port, async (logs) => {
    const requests = Array.from({ length: 4 }, () => https.request({
      host: '127.0.0.1', servername: 'localhost', ca: fs.readFileSync(env.NODE_EXTRA_CA_CERTS), port,
      path: messagePath, method: 'POST', agent: false,
      headers: { 'content-type': json, 'content-length': byteLimit },
    }));
    try {
      await Promise.all(requests.map((req) => new Promise((resolve, reject) => {
        req.once('error', reject);
        req.write('{', resolve);
      })));
      // The sockets are independent. Give the listener time to receive each partial upload.
      await delay(200);
      assert.equal(await (await ask(payload())).text(), 'ok');
      assert.deepEqual(models, [alias]);
      assert.match(logs(), /pinning=skipped reason=inspection_budget/);
    } finally {
      await Promise.all(requests.map((req) => new Promise((resolve) => {
        req.once('close', resolve);
        req.destroy();
      })));
    }
    await delay(100);
    assert.equal(await (await ask(payload())).text(), 'ok');
    assert.deepEqual(models, [alias, primary]);
  });
});

test('bounded plain and gzip 400 inspection retries only the encrypted-search rejection', { timeout: 20_000 }, async (t) => {
  const seen = new Map();
  const cases = new Map([
    ['plain', { tries: 2, final: 200 }],
    ['gzip', { tries: 2, final: 200, gzip: true }],
    ['litellm-envelope', { tries: 2, final: 200, gzip: true, wrapped: true }],
    ['litellm-unrelated', { tries: 1, final: 400, wrapped: true, message: 'Invalid max_tokens' }],
    ['both-reject', { tries: 2, final: 400 }],
    ['unrelated', { tries: 1, final: 400, message: 'Invalid max_tokens' }],
    ['lookalike', { tries: 1, final: 400, message: 'Review Invalid encrypted_content in search_result block details' }],
    ['malformed-gzip', { tries: 1, final: 400, gzip: true, wire: Buffer.from('not a gzip') }],
    ['decoded-limit', { tries: 1, final: 400, gzip: true, pad: 64 * 1024 }],
    ['wire-limit', { tries: 1, final: 400, pad: 64 * 1024 }],
    ['gzip-wire-limit', { tries: 1, final: 400, gzip: true, wire: Buffer.alloc(64 * 1024 + 1) }],
    ['unauthorized', { tries: 1, final: 401 }],
    ['rate-limited', { tries: 1, final: 429 }],
    ['unavailable', { tries: 1, final: 503 }],
  ]);
  const wireFor = (spec) => {
    const provider = { type: 'error', error: { type: 'invalid_request_error', message: spec.message || rejection },
      request_id: 'req_wrappedFixture' };
    const message = spec.wrapped ? `litellm.BadRequestError: Azure_aiException - ${JSON.stringify(provider)}\n\nPrivate gateway routing details mentioning ${rejection}` : spec.message;
    const bytes = Buffer.from(invalidSearch(message) + ' '.repeat(spec.pad || 0));
    return spec.wire || (spec.gzip ? gzipSync(bytes) : bytes);
  };
  const { env, port, ask } = await gatewayFixture(t, async (req, res) => {
    const name = req.headers['x-fixture-case'];
    const spec = cases.get(name);
    const { model } = JSON.parse(await collect(req));
    const attempts = seen.get(name) || [];
    attempts.push(model);
    seen.set(name, attempts);
    if (spec.final === 200 && model === alternate) {
      res.writeHead(200, { 'content-type': sse, 'x-litellm-model-id': model }).end(responseStart(model) + stopEvent);
      return;
    }
    const status = spec.final === 200 ? 400 : spec.final;
    res.writeHead(status, { 'content-type': json, ...(!spec.wrapped && { 'request-id': requestId }),
      ...(spec.gzip && { 'content-encoding': 'gzip' }), ...(status === 429 && { 'retry-after': '12' }) });
    const wire = wireFor(spec);
    res.write(wire.subarray(0, 7));
    res.end(wire.subarray(7));
  });
  await withProxy(t, env, port, async (logs) => {
    for (const [name, spec] of cases) {
      await t.test(name, async () => {
        const response = await ask(payload(`opaque-search-fixture-${name}`), { headers: { 'x-fixture-case': name } });
        assert.equal(response.status, spec.final);
        if (spec.final === 200) assert.match(await response.text(), new RegExp(alias));
        else assert.deepEqual(Buffer.from(await response.arrayBuffer()), wireFor(spec));
        assert.deepEqual(seen.get(name), spec.tries === 2 ? [primary, alternate] : [primary]);
        if (spec.final === 429) assert.equal(response.headers.get('retry-after'), '12');
        if (spec.gzip && spec.final !== 200) assert.equal(response.headers.get('content-encoding'), 'gzip');
      });
    }
    assert.match(logs(), /reason=encrypted_search_deployment request_id=req_wrappedFixture retry=alternate/);
    assert.doesNotMatch(logs(), /private-api-key-fixture|opaque-search-fixture|Invalid max_tokens|Private gateway routing details/);
  });
});

test('SSE restores multiline aliases and commits affinity only after a verified message_stop', { timeout: 20_000 }, async (t) => {
  const attempts = new Map();
  const multiline = (model) =>
    `event: message_start\r\n: preserve this comment\r\ndata: {"type":"message_start",\r\ndata: "message":{"model":"${model}"}}\r\n\r\n`;
  const delta = 'event: content_block_delta\r\ndata: {"type":"content_block_delta",\r\ndata: "delta":{"text":"hello ☃"}}\r\n\r\n';
  const error = 'event: error\ndata: {"type":"error","error":{"message":"private-api-key-fixture"}}\n\n';
  const scenarios = ['completed', 'sse-error', 'header-mismatch', 'body-mismatch', 'premature-eof', 'cut-off-transport'];
  const { env, port, ask } = await gatewayFixture(t, async (req, res) => {
    const name = req.headers['x-fixture-case'];
    const { model } = JSON.parse(await collect(req));
    const models = attempts.get(name) || [];
    models.push(model);
    attempts.set(name, models);
    if (models.length === 1) {
      res.writeHead(400, { 'content-type': json }).end(invalidSearch());
      return;
    }
    if (models.length > 2) {
      res.writeHead(200, { 'content-type': sse, 'x-litellm-model-id': model }).end(responseStart(model) + stopEvent);
      return;
    }
    const actualModel = name === 'body-mismatch' ? primary : model;
    const headerModel = name === 'header-mismatch' ? primary : model;
    const start = Buffer.from(multiline(actualModel) + delta);
    res.writeHead(200, { 'content-type': sse, 'x-litellm-model-id': headerModel });
    for (let offset = 0; offset < start.length; offset += 7) {
      res.write(start.subarray(offset, offset + 7));
      await delay(2);
    }
    if (name === 'cut-off-transport') res.destroy();
    else res.end(name === 'sse-error' ? error + stopEvent : name === 'premature-eof' ? '' : stopEvent);
  });
  await withProxy(t, env, port, async (logs) => {
    for (const name of scenarios) {
      await t.test(name, async () => {
        const askScenario = () => ask(payload(`opaque-search-fixture-${name}`), { headers: { 'x-fixture-case': name } });
        const before = (logs().match(/recovered=encrypted_search_deployment/g) || []).length;
        const response = await askScenario();
        assert.equal(response.status, 200);
        const text = await response.text();
        assert.match(text, /"model":"fixture-alias"/);
        assert.match(text, /: preserve this comment\r\n/);
        assert.ok(text.includes(delta));
        if (name === 'sse-error') assert.ok(text.endsWith(error + stopEvent));
        if (name === 'completed') {
          assert.ok(text.endsWith(stopEvent));
          await waitFor(() => (logs().match(/recovered=encrypted_search_deployment/g) || []).length === before + 1,
            'completed recovery was not logged');
        }
        await (await askScenario()).text();
        assert.deepEqual(attempts.get(name), [primary, alternate, name === 'completed' ? alternate : primary]);
        assert.equal((logs().match(/recovered=encrypted_search_deployment/g) || []).length, before + Number(name === 'completed'));
      });
    }
    assert.doesNotMatch(logs(), /private-api-key-fixture|opaque-search-fixture/);
  });
});

test('HTTPS upstream, authority, connection headers, Vary and browser origin checks', { timeout: 15_000 }, async (t) => {
  const received = [];
  const { env, port, upstream, request } = await gatewayFixture(t, (req, res) => {
    received.push(req.headers);
    res.writeHead(200, { connection: 'Keep-Alive, X-Internal-Response', 'x-internal-response': 'removed',
      'keep-alive': 'timeout=2', vary: req.url === '/wildcard' ? '*' : req.url === '/append' ? 'Accept-Encoding' : 'Accept-Encoding, oRiGiN',
      'access-control-allow-origin': '*' }).end('ok');
  });
  for (const url of ['http://example.com', 'ftp://example.com', 'https://private-user:private-password@example.com']) {
    await assert.rejects(cli(env, 'set-upstream', url), (err) => err.code === 1 &&
      /HTTPS/.test(err.stderr) && !/private-user|private-password/.test(err.stderr));
    await assert.rejects(cli({ ...env, CLAUDE_OFFICE_UPSTREAM: url }, 'run'), { code: 1 });
  }
  await withProxy(t, env, port, async () => {
    const allowed = await request('/', { headers: { origin: addInOrigin, connection: 'keep-alive, X-Internal-Request',
      'x-internal-request': 'removed', 'x-api-key': secretKey } });
    assert.equal(await allowed.text(), 'ok');
    assert.equal(received[0].host, new URL(upstream).host);
    assert.equal(received[0].origin, upstream);
    assert.equal(received[0]['x-internal-request'], undefined);
    assert.equal(received[0]['x-api-key'], secretKey);
    assert.equal(allowed.headers.get('x-internal-response'), null);
    assert.equal(allowed.headers.get('access-control-allow-origin'), addInOrigin);
    assert.equal(allowed.headers.get('vary'), 'Accept-Encoding, oRiGiN');

    for (const origin of ['https://evilclaude.ai', 'https://claude.ai.example.org', 'http://pivot.claude.ai', 'null']) {
      for (const method of ['GET', 'OPTIONS']) {
        const denied = await request('/', { method, headers: { origin } });
        assert.equal(denied.status, 403);
        assert.equal(denied.headers.get('access-control-allow-origin'), null);
        await denied.text();
      }
    }
    assert.equal(received.length, 1);
    const local = await request('/wildcard');
    assert.equal(await local.text(), 'ok');
    assert.equal(local.headers.get('vary'), '*');
    assert.equal(local.headers.get('access-control-allow-origin'), null);
    assert.equal(received.length, 2);
    const subdomain = await request('/append', { headers: { origin: 'https://office.claude.ai' } });
    assert.equal(await subdomain.text(), 'ok');
    assert.equal(subdomain.headers.get('access-control-allow-origin'), 'https://office.claude.ai');
    assert.equal(subdomain.headers.get('vary'), 'Accept-Encoding, Origin');
  });
});

test('TLS renewal changes new handshakes while retaining an active stream and a usable certificate on failure', { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  const servername = '127-0-0-1.local-ip.sh';
  const old = certificate(f.dir, 'old', { days: 2, san: 'DNS:*.local-ip.sh' });
  const next = certificate(f.dir, 'next', { days: 2, san: 'DNS:*.local-ip.sh' });
  const other = certificate(f.dir, 'other', { days: 90, san: 'DNS:*.local-ip.sh' });
  fs.copyFileSync(old.cert, f.cert);
  fs.copyFileSync(old.key, f.key);
  f.env.NODE_EXTRA_CA_CERTS = path.join(f.dir, 'upstream.pem');
  fs.copyFileSync(path.join(f.dir, 'localhost.pem'), f.env.NODE_EXTRA_CA_CERTS);
  let mode = 'fetch-failure';
  let finishStream;
  let failures = 0;
  let mismatches = 0;
  const gateway = https.createServer({
    cert: fs.readFileSync(path.join(f.dir, 'localhost.pem')), key: fs.readFileSync(path.join(f.dir, 'localhost.key')),
  }, (req, res) => {
    if (req.url === '/stream') {
      res.writeHead(200, { 'content-type': sse }).write(': old connection\n\n');
      finishStream = () => res.end(stopEvent);
    } else if (mode === 'fetch-failure') {
      failures++;
      res.writeHead(503).end();
    } else if (req.url === '/server.pem') {
      res.end(fs.readFileSync(mode === 'mismatch' ? other.cert : next.cert));
    } else {
      if (mode === 'mismatch') mismatches++;
      res.end(fs.readFileSync(next.key));
    }
  });
  const { env, port, upstream } = await gatewayFixture(t, null, { fixture: f, server: gateway });
  const ca = [old.cert, next.cert].map((file) => fs.readFileSync(file));
  const fingerprint = (cert) => new X509Certificate(fs.readFileSync(cert)).fingerprint256;
  async function handshake(name = servername) {
    const socket = tls.connect({ host: '127.0.0.1', port, servername: name, ca,
      checkServerIdentity: (host, cert) => name ? tls.checkServerIdentity(host, cert) : undefined });
    try {
      await once(socket, 'secureConnect');
      return socket.getPeerCertificate().fingerprint256;
    } finally { socket.destroy(); }
  }
  await withProxy(t, { ...env, CLAUDE_OFFICE_CERT_ORIGIN: upstream, CLAUDE_OFFICE_CERT_REFRESH_MS: '250' }, port, async (logs) => {
    assert.equal(await handshake(), fingerprint(old.cert));
    assert.equal(await handshake(''), fingerprint(old.cert));
    const stream = await httpsRequest(port, f.cert, '/stream', { ca, servername, timeout: 7_000 });
    assert.ok(failures > 0);
    const triedAtStartup = failures;
    mode = 'valid';
    await waitFor(() => logs().includes('renewed public'), () => 'no successful live certificate renewal\n' + logs());
    assert.equal(await handshake(), fingerprint(next.cert));
    assert.equal(await handshake(''), fingerprint(next.cert));
    mode = 'mismatch';
    await waitFor(() => mismatches > 0 && logs().split('public cert fetch failed').length > 2, 'no mismatched renewal attempt');
    assert.equal(await handshake(), fingerprint(next.cert));
    mode = 'fetch-failure';
    await waitFor(() => failures > triedAtStartup && logs().split('public cert fetch failed').length > 3, 'no failed renewal fetch');
    assert.equal(await handshake(), fingerprint(next.cert));
    finishStream();
    assert.equal(await stream.text(), ': old connection\n\n' + stopEvent);
  });
});
