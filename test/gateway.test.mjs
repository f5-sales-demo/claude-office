import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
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

test('LiteLLM Gateway mode', { timeout: 25_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-office-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cert = path.join(dir, 'localip.pem');
  const key = path.join(dir, 'localip.key');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '90', '-nodes',
    '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
  { stdio: 'ignore' });
  fs.copyFileSync(cert, path.join(dir, 'localhost.pem'));
  fs.copyFileSync(key, path.join(dir, 'localhost.key'));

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
  const httpPort = await freePort();
  const httpsPort = await freePort();
  const env = {
    PATH: '/usr/bin:/bin',
    CLAUDE_OFFICE_DIR: dir,
    CLAUDE_OFFICE_HTTP_PORT: String(httpPort),
    CLAUDE_OFFICE_HTTPS_PORT: String(httpsPort),
    NODE_EXTRA_CA_CERTS: cert,
    NODE_OPTIONS: '--dns-result-order=ipv4first',
  };
  const cli = (...args) => run(command, [...baseArgs, ...args], { env, timeout: 5_000 });
  const request = (target, options = {}) => fetch(`http://127.0.0.1:${httpPort}${target}`, {
    ...options, signal: AbortSignal.timeout(3_000),
  });

  async function withProxy(check) {
    const child = spawn(command, [...baseArgs, 'run'], { env, signal: t.signal });
    try {
      let output = '';
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error(`proxy exited (${code}): ${output}`)));
        child.stderr.on('data', (chunk) => { output += chunk; });
        child.stdout.on('data', (chunk) => {
          output += chunk;
          if (output.includes('add-in Gateway URL:')) resolve();
        });
      });
      await check();
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
    }
  }

  await assert.rejects(cli('set-upstream', origin, '--unknown'), { code: 1 });
  await cli('set-upstream', origin, '--litellm-anthropic');
  assert.equal((await cli('url')).stdout.trim(), `https://127-0-0-1.local-ip.sh:${httpsPort}/anthropic`);
  assert.match((await cli('doctor')).stdout, /HTTP 401 .*authentication required/);
  html = true;
  assert.match((await cli('doctor')).stdout, /HTTP 200 .*unexpected HTML/);
  html = false;

  await withProxy(async () => {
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

  await cli('set-upstream', origin);
  assert.match((await cli('url')).stdout, /<PATH>/);
  await withProxy(async () => {
    for (const target of ['/v1/models', '/anthropic/v1/models', '/v1/messages']) {
      const response = await request(target, { method: target.endsWith('/messages') ? 'POST' : 'GET' });
      assert.equal(response.status, 404);
      assert.equal(lastRequest.url, target);
    }
  });
});
