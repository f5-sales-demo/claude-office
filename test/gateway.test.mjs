import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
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

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-office-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cert = path.join(dir, 'localip.pem');
  const key = path.join(dir, 'localip.key');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '90', '-nodes',
    '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
  { stdio: 'ignore' });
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

function httpsRequest(port, cert, target, { method, headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', servername: 'localhost', port, path: target,
      ca: fs.readFileSync(cert), method, headers, signal: AbortSignal.timeout(3_000) }, (res) => {
      if (res.statusCode === 204) res.resume();
      resolve(new Response(res.statusCode === 204 ? null : Readable.toWeb(res), {
        status: res.statusCode, headers: res.headers,
      }));
    });
    req.on('error', reject);
    req.end(body);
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
    await check();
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
    await otherOrigin.body.cancel();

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
