#!/usr/bin/env node
// claude-office — a local CORS-injecting reverse proxy that lets the Claude for
// Office (PowerPoint/Word/Excel) add-in talk to a self-hosted, Anthropic-compatible
// LLM gateway that only permits CORS from its own origin.
//
// The add-in's task pane runs in a WebView served from https://pivot.claude.ai.
// When it calls a gateway whose CORS policy rejects that origin, the browser
// aborts with "Load failed".
// This proxy listens locally, answers the CORS preflight, rewrites the outbound
// Origin so the gateway/WAF accepts it, and injects Access-Control-* headers on
// the way back. TLS is terminated with a publicly-trusted *.local-ip.sh cert on
// the hostname 127-0-0-1.local-ip.sh (which resolves to 127.0.0.1), so no local
// certificate trust step is needed.
//
// You must configure YOUR OWN gateway origin — this ships with no endpoint:
//   claude-office set-upstream https://your-gateway.internal.example
//
// Config resolution: env CLAUDE_OFFICE_UPSTREAM > config.json > (error).
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { gunzipSync } from 'node:zlib';

const VERSION = '0.3.4'; // x-release-please-version

const DIR = process.env.CLAUDE_OFFICE_DIR
  || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'claude-office');
const CONFIG_FILE = path.join(DIR, 'config.json');
const PUB_BUNDLE = path.join(DIR, 'localip-pair.json');
const PUB_CERT = path.join(DIR, 'localip.pem');
const PUB_KEY = path.join(DIR, 'localip.key');
const SELF_CERT = path.join(DIR, 'localhost.pem');
const SELF_KEY = path.join(DIR, 'localhost.key');

// Public, non-sensitive constants (safe to ship):
const LOCALIP_ORIGIN = 'https://local-ip.sh';
const LOOPBACK = '127.0.0.1';
const OFFICE_ORIGIN = 'https://pivot.claude.ai';
const AUTO_PORT_COMMAND = 'claude-office set-ports --https-port auto';
const RESTART_COMMAND = 'brew services restart claude-office';
const SET_PORTS_USAGE = 'claude-office set-ports [--https-port <number|auto>] [--http-port <number|off>]';
const SET_DEPLOYMENTS_USAGE = 'claude-office set-model-deployments <model> [<primary-id> [<recovery-id>]]';
const DEFAULTS = {
  hostname: '127-0-0-1.local-ip.sh', // resolves to 127.0.0.1, matches *.local-ip.sh cert
  allowedOriginSuffixes: ['pivot.claude.ai', 'claude.ai'], // add-in task pane (pivot.claude.ai) + OAuth (claude.ai)
  litellmAnthropic: false,
};
const LITELLM_MODELS = '/openai/v1/models';
const LITELLM_MESSAGES = '/anthropic/v1/messages';
const MAX_ROUTING_BODY = 16 * 1024 * 1024;
const ROUTING_BUDGET = 64 * 1024 * 1024;
const MAX_INSPECTION_BYTES = 64 * 1024;
const TOKEN_CACHE_SIZE = 2048;
const REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

const logLine = (m) => `[claude-office] ${new Date().toISOString()} ${m}`;
const log = (m) => console.log(logLine(m));
const die = (m) => { console.error(logLine(m)); process.exit(1); };

function ensureDir() { fs.mkdirSync(DIR, { recursive: true }); }
function readConfigFile() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('expected a JSON object');
    return cfg;
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    die(`cannot read ${CONFIG_FILE}: ${err.message}`);
  }
}

function writeConfigFile(cfg) {
  ensureDir();
  const pending = fs.mkdtempSync(path.join(DIR, '.config-'));
  try {
    const file = path.join(pending, 'config.json');
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(file, CONFIG_FILE);
  } finally {
    fs.rmSync(pending, { recursive: true, force: true });
  }
}

function parsePort(value, name) {
  const port = Number(value);
  if ((typeof value !== 'number' && typeof value !== 'string') || !/^\d+$/.test(String(value)) ||
      !Number.isInteger(port) || port < 1 || port > 65535) {
    die(`invalid ${name}: expected an integer from 1 to 65535`);
  }
  return port;
}

function parseHttpPort(value = 'off') {
  return value === 'off' ? 'off' : parsePort(value, "HTTP port (or 'off')");
}

function checkDistinctPorts(httpsPort, httpPort) {
  if (httpsPort === httpPort) die('HTTPS and HTTP ports must be different.');
}

function requireHttpsPort(cfg) {
  if (cfg.httpsPort === undefined) {
    die(`no HTTPS port configured. Run: ${AUTO_PORT_COMMAND}\n` +
      '  For a foreground run, you can also set CLAUDE_OFFICE_HTTPS_PORT.');
  }
}

async function listen(server, port) {
  server.listen(port, LOOPBACK);
  await once(server, 'listening');
}

async function allocatePort(excluded) {
  const server = net.createServer((socket) => socket.destroy());
  try {
    await listen(server, 0);
    const { port } = server.address();
    if (excluded.includes(port)) return await allocatePort(excluded);
    return port;
  } finally {
    server.close();
  }
}

function resolveConfig() {
  const file = readConfigFile();
  const cfg = { ...DEFAULTS, ...file };
  const raw = process.env.CLAUDE_OFFICE_UPSTREAM || file.upstream || '';
  cfg.upstream = raw ? normalizeOrigin(raw) : '';
  if (file.upstream !== cfg.upstream) delete cfg.modelDeployments;
  const httpsPort = process.env.CLAUDE_OFFICE_HTTPS_PORT || file.httpsPort;
  cfg.httpsPort = httpsPort === undefined ? undefined : parsePort(httpsPort, 'HTTPS port');
  cfg.httpPort = parseHttpPort(process.env.CLAUDE_OFFICE_HTTP_PORT || file.httpPort);
  checkDistinctPorts(cfg.httpsPort, cfg.httpPort);
  if (process.env.CLAUDE_OFFICE_HOSTNAME) cfg.hostname = process.env.CLAUDE_OFFICE_HOSTNAME;
  return cfg;
}

function normalizeOrigin(input) {
  let u;
  try { u = new URL(input.includes('://') ? input : `https://${input}`); }
  catch { die('invalid upstream URL: expected an HTTPS origin'); }
  if (u.protocol !== 'https:' || u.username || u.password) die('upstream URL must be an HTTPS origin without credentials');
  if (u.pathname !== '/') log('note: the add-in URL supplies the gateway path');
  return u.origin;
}

function duration(name, fallback) {
  const value = Number(process.env[`CLAUDE_OFFICE_${name}_MS`]);
  return Number.isInteger(value) && value > 0 && value <= 2 ** 31 - 1 ? value : fallback;
}

// ---- certificate provisioning ------------------------------------------------
function certificatePair(cert, key) {
  const context = tls.createSecureContext({ cert, key });
  const certificate = new crypto.X509Certificate(cert);
  return { cert, key, context, validFrom: Date.parse(certificate.validFrom), validTo: Date.parse(certificate.validTo) };
}

function loadPair(certFile, keyFile) {
  try { return certificatePair(fs.readFileSync(certFile), fs.readFileSync(keyFile)); }
  catch { return null; }
}

function loadPublicPair() {
  try {
    const { cert, key } = JSON.parse(fs.readFileSync(PUB_BUNDLE, 'utf8'));
    return certificatePair(cert, key);
  } catch {
    return loadPair(PUB_CERT, PUB_KEY);
  }
}

function storePublicPair({ cert, key }) {
  let pending;
  try {
    pending = fs.mkdtempSync(path.join(DIR, '.tls-'));
    const file = path.join(pending, 'pair.json');
    fs.writeFileSync(file, JSON.stringify({ cert, key }), { mode: 0o600 });
    fs.renameSync(file, PUB_BUNDLE);
  } catch {
    log('could not cache public certificate');
  } finally {
    if (pending) fs.rmSync(pending, { force: true, recursive: true });
  }
}

async function renewPublicPair(active, origin) {
  if (active && active.validFrom <= Date.now() && active.validTo - Date.now() > 30 * 86400000) return null;
  ensureDir();
  try {
    const signal = AbortSignal.timeout(10_000);
    const get = async (name) => {
      const response = await fetch(`${origin}/${name}`, { signal });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('certificate source returned an error');
      }
      return response.text();
    };
    const [cert, key] = await Promise.all([get('server.pem'), get('server.key')]);
    if (cert === active?.cert && key === active?.key) return null;
    const pair = certificatePair(cert, key);
    if (pair.validFrom > Date.now() || pair.validTo <= Date.now()) throw new Error('invalid certificate validity');
    return pair;
  } catch {
    log('public cert fetch failed (keeping existing / self-signed fallback)');
    return null;
  }
}

function provisionSelfSigned() {
  if (fs.existsSync(SELF_CERT) && fs.existsSync(SELF_KEY)) return;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '800', '-nodes',
      '-keyout', SELF_KEY, '-out', SELF_CERT, '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
      '-addext', 'extendedKeyUsage=serverAuth', '-addext', 'basicConstraints=critical,CA:FALSE'], { stdio: 'ignore' });
    fs.chmodSync(SELF_KEY, 0o600);
    log('generated self-signed localhost certificate (fallback)');
  } catch (e) {
    log(`self-signed generation skipped (openssl unavailable): ${e.message}`);
  }
}

// ---- request handling --------------------------------------------------------
function officeOrigin(origin, suffixes) {
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin && suffixes.some((suffix) =>
      url.hostname === suffix || url.hostname.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

function corsHeaders(req, allowed, litellm, vary) {
  const fields = vary?.split(',').map((field) => field.trim().toLowerCase());
  const h = {
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': req.headers['access-control-request-headers']
      || 'x-api-key, anthropic-version, anthropic-beta, content-type, authorization',
    'access-control-max-age': '600',
    vary: !vary ? 'Origin' : fields.includes('*') || fields.includes('origin') ? vary : `${vary}, Origin`,
  };
  if (allowed) {
    h['access-control-allow-origin'] = req.headers.origin;
    h['access-control-allow-credentials'] = 'true';
    if (litellm) h['access-control-expose-headers'] = 'request-id, x-request-id, anthropic-request-id, x-litellm-call-id';
  }
  return h;
}

function endToEndHeaders(headers) {
  const connection = Array.isArray(headers.connection) ? headers.connection.join(',') : headers.connection;
  const named = new Set(connection?.split(',').map((name) => name.trim().toLowerCase()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP.has(name) && !named.has(name)));
}

function mediaType(headers) {
  return headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
}

function upstreamPath(req, cfg) {
  if (!cfg.litellmAnthropic) return req.url;
  const queryStart = req.url.indexOf('?');
  const pathname = queryStart === -1 ? req.url : req.url.slice(0, queryStart);
  const query = queryStart === -1 ? '' : req.url.slice(queryStart);
  if (req.method === 'GET' && (pathname === '/anthropic/v1/models' || pathname === '/v1/models')) {
    return LITELLM_MODELS + query;
  }
  if (req.method === 'POST' && pathname === '/v1/messages') {
    return LITELLM_MESSAGES + query;
  }
  return req.url;
}

function identityEncoded(headers) {
  return !headers['content-encoding'] || headers['content-encoding'].trim().toLowerCase() === 'identity';
}

function searchTokenKeys(payload) {
  const keys = new Set();
  for (const message of payload.messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block?.type !== 'web_search_tool_result' || !Array.isArray(block.content)) continue;
      for (const result of block.content) {
        if (result?.type === 'web_search_result' && typeof result.encrypted_content === 'string' && result.encrypted_content) {
          keys.add(crypto.createHash('sha256').update(payload.model).update('\0').update(result.encrypted_content).digest('hex'));
        }
      }
    }
  }
  return keys;
}

function searchError(bytes) {
  let { error } = JSON.parse(bytes);
  let requestId;
  if (error?.type !== 'invalid_request_error' || typeof error.message !== 'string') return {};
  // LiteLLM's Azure Anthropic adapter embeds the original provider envelope
  // before a blank line and gateway routing diagnostics.
  const wrapped = /^litellm\.BadRequestError: Azure_aiException - (\{[\s\S]*?\})(?=(?:\r?\n){2}|$)/.exec(error.message);
  if (wrapped) {
    const provider = JSON.parse(wrapped[1]);
    error = provider.error;
    requestId = provider.request_id;
  }
  const invalidSearch = error?.type === 'invalid_request_error' && typeof error.message === 'string' &&
    /^(?:messages(?:\.\d+|\.content)+:\s*)?Invalid `?encrypted_content`? in `?search_result`? block\.?$/i.test(error.message.trim());
  return { invalidSearch, requestId };
}

async function inspectSearchError(headers, next) {
  const gzip = headers['content-encoding']?.trim().toLowerCase() === 'gzip';
  if ((!gzip && !identityEncoded(headers)) || mediaType(headers) !== 'application/json' ||
      Number(headers['content-length']) > MAX_INSPECTION_BYTES) return {};

  const prefix = [];
  let size = 0;
  for (;;) {
    const { value, done } = await next();
    if (done) break;
    prefix.push(value);
    size += value.length;
    if (size > MAX_INSPECTION_BYTES) return { prefix };
  }
  try {
    const wire = Buffer.concat(prefix, size);
    const bytes = gzip ? gunzipSync(wire, { maxOutputLength: MAX_INSPECTION_BYTES }) : wire;
    return { prefix, ...searchError(bytes) };
  } catch {
    return { prefix };
  }
}

function streamModel(model, deployment) {
  let parts = [];
  let size = 0;
  let lineSize = 0;
  let lineFirst;
  let oversized = false;
  let valid = true;
  let started = false;
  let stopped = false;

  function rewriteFrame(frame) {
    const lines = frame.toString().match(/[^\n]*\n/g);
    const data = [];
    let eventName = '';
    for (const line of lines) {
      const field = line.replace(/\r?\n$/, '');
      if (field === 'data' || field.startsWith('data:')) data.push(field.slice(5).replace(/^ /, ''));
      if (field.startsWith('event:')) eventName = field.slice(6).replace(/^ /, '');
    }
    let event;
    try { event = JSON.parse(data.join('\n')); } catch { /* non-JSON frames still pass through */ }
    if (eventName === 'error' || event?.type === 'error') valid = false;
    if (eventName === 'message_stop' || event?.type === 'message_stop') {
      if (!started || stopped || event?.type !== 'message_stop' || (eventName && eventName !== 'message_stop')) valid = false;
      stopped = true;
    }
    if (eventName !== 'message_start' && event?.type !== 'message_start') return frame;
    if (started || stopped || (eventName && eventName !== 'message_start') ||
        event?.type !== 'message_start' || event.message?.model !== deployment) valid = false;
    started = true;
    if (event?.type !== 'message_start' || typeof event.message?.model !== 'string') return frame;
    event.message.model = model;
    let emitted = false;
    return lines.map((line) => {
      if (!/^data(?::|\r?\n)/.test(line)) return line;
      if (emitted) return '';
      emitted = true;
      return `data: ${JSON.stringify(event)}${line.endsWith('\r\n') ? '\r\n' : '\n'}`;
    }).join('');
  }

  return {
    *filter(chunk) {
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(10, offset);
        const end = newline < 0 ? chunk.length : newline + 1;
        const part = chunk.subarray(offset, end);
        if (!lineSize) lineFirst = part[0];
        lineSize += part.length;
        offset = end;
        if (!oversized && size + part.length > MAX_INSPECTION_BYTES) {
          oversized = true;
          valid = false;
          yield* parts;
          parts = [];
        }
        if (oversized) yield part;
        else {
          parts.push(part);
          size += part.length;
        }
        if (newline < 0) break;
        const blank = lineSize === 1 || (lineSize === 2 && lineFirst === 13);
        lineSize = 0;
        if (!blank) continue;
        if (!oversized) yield rewriteFrame(Buffer.concat(parts, size));
        parts = [];
        size = 0;
        oversized = false;
      }
    },
    finish: () => parts,
    completed: () => valid && started && stopped && size === 0,
  };
}

class UpstreamFailure extends Error {
  constructor(phase, timeout = false) {
    super(timeout ? 'upstream timeout' : 'upstream transport failure');
    this.phase = phase;
    this.timeout = timeout;
  }
}

function sendUpstream(options, body, signal, deadlines) {
  return new Promise((resolve, reject) => {
    let phase = 'connect';
    let uploaded = false;
    let timer;
    const stop = () => clearTimeout(timer);
    const arm = (ms) => {
      stop();
      timer = setTimeout(() => outgoing.destroy(new UpstreamFailure(phase, true)), ms);
    };
    const waitForHeaders = () => {
      if (uploaded && phase === 'upload') {
        phase = 'response_headers';
        arm(deadlines.headers);
      }
    };
    const connected = () => {
      if (phase !== 'connect') return;
      stop();
      phase = 'upload';
      waitForHeaders();
    };

    const outgoing = https.request({ ...options, signal }, (response) => {
      stop();
      phase = 'response_body';
      resolve(response);
    });
    arm(deadlines.connect);
    outgoing.once('socket', (socket) => {
      if (outgoing.reusedSocket || socket.authorized) connected();
      else socket.once('secureConnect', connected);
    });
    outgoing.once('finish', () => {
      uploaded = true;
      waitForHeaders();
    });
    outgoing.on('error', (err) => {
      stop();
      reject(err instanceof UpstreamFailure ? err : new UpstreamFailure(phase));
    });
    outgoing.once('close', stop);
    if (Buffer.isBuffer(body) || !body) outgoing.end(body);
    else if (body.pipe) body.pipe(outgoing);
    else {
      (async () => {
        const closed = new AbortController();
        outgoing.once('close', () => closed.abort());
        for await (const chunk of body) {
          if (outgoing.destroyed) return;
          if (!outgoing.write(chunk)) await once(outgoing, 'drain', { signal: closed.signal });
        }
        outgoing.end();
      })().catch(() => outgoing.destroy());
    }
  });
}

function upstreamReader(response, timeout) {
  const iterator = response[Symbol.asyncIterator]();
  let done = false;
  return {
    async next() {
      if (done) return { done };
      let timer;
      try {
        const chunk = await Promise.race([
          iterator.next(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new UpstreamFailure('response_body', true)), timeout);
          }),
        ]);
        done = chunk.done;
        return chunk;
      } catch (err) {
        throw err instanceof UpstreamFailure ? err : new UpstreamFailure('response_body');
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

async function* replayUpload(buffer, overflow, iterator) {
  if (buffer.length) yield buffer;
  yield overflow;
  for (;;) {
    const { value, done } = await iterator.next();
    if (done) return;
    yield value;
  }
}

async function inspectUpload(req, limit) {
  const buffer = Buffer.allocUnsafe(limit);
  const iterator = req.iterator({ destroyOnReturn: false });
  let length = 0;
  for (;;) {
    const { value, done } = await iterator.next();
    if (done) return { body: buffer.subarray(0, length) };
    if (length + value.length > limit) return { body: replayUpload(buffer.subarray(0, length), value, iterator), oversized: true };
    value.copy(buffer, length);
    length += value.length;
  }
}

function makeHandler(cfg) {
  const upstreamOrigin = new URL(cfg.upstream);
  const host = upstreamOrigin.hostname.replace(/^\[|\]$/g, '');
  const upstreamOptions = {
    host, port: upstreamOrigin.port || 443, servername: net.isIP(host) ? '' : host,
  };
  const deadlines = {
    connect: duration('CONNECT_TIMEOUT', 10_000),
    headers: duration('HEADERS_TIMEOUT', 120_000),
    idle: duration('IDLE_TIMEOUT', 120_000),
  };
  const routes = new Map(Object.entries(cfg.modelDeployments || {}));
  const searchDeployments = new Map();
  let reserved = 0;

  return async (req, res) => {
    const origin = req.headers.origin;
    const allowed = officeOrigin(origin, cfg.allowedOriginSuffixes);
    const cors = (vary) => corsHeaders(req, allowed, cfg.litellmAnthropic, vary);
    if (origin !== undefined && !allowed) { res.writeHead(403, cors()).end(); return; }
    if (req.method === 'OPTIONS') { res.writeHead(204, cors()).end(); return; }

    const client = new AbortController();
    res.once('close', () => { if (!res.writableFinished) client.abort(); });
    req.once('error', () => client.abort());
    const target = upstreamPath(req, cfg);
    const messages = cfg.litellmAnthropic && req.method === 'POST' && target.split('?', 1)[0] === LITELLM_MESSAGES;
    const headers = endToEndHeaders(req.headers);
    headers.host = upstreamOrigin.host;
    headers.origin = upstreamOrigin.origin;
    delete headers.referer;
    const requestBytes = Number(headers['content-length']);
    let reservation = 0;
    let upstream;
    try {
      let body = req;
      let payload, deployments;
      if (messages && routes.size) {
        let skip;
        const limit = Number.isSafeInteger(requestBytes) ? requestBytes : MAX_ROUTING_BODY;
        if (!identityEncoded(req.headers)) skip = 'content_encoding';
        else if (mediaType(req.headers) !== 'application/json') skip = 'content_type';
        else if (limit > MAX_ROUTING_BODY) skip = 'body_limit';
        else if (reserved + limit > ROUTING_BUDGET) skip = 'inspection_budget';
        else if (limit > 0) {
          reservation = limit;
          reserved += reservation;
          const inspected = await inspectUpload(req, limit);
          body = inspected.body;
          if (inspected.oversized) skip = 'body_limit';
          else {
            try { payload = JSON.parse(body); } catch { /* the gateway handles invalid JSON */ }
            if (payload?.stream === true && Array.isArray(payload.messages)) deployments = routes.get(payload.model);
          }
        }
        if (skip) log(`Messages pinning=skipped reason=${skip}`);
      }
      if (client.signal.aborted || res.destroyed) return;

      const tokens = deployments ? searchTokenKeys(payload) : new Set();
      let deployment = deployments?.[0];
      for (const token of tokens) {
        if (searchDeployments.has(token)) { deployment = searchDeployments.get(token); break; }
      }
      const alternate = deployments?.find((id) => id !== deployment);
      const send = () => {
        const routed = deployment ? Buffer.from(JSON.stringify({ ...payload, model: deployment })) : body;
        const outbound = deployment ? { ...headers, 'content-length': routed.length, 'accept-encoding': 'identity' } : headers;
        if (req.headers['transfer-encoding'] && outbound['content-length'] === undefined) outbound['transfer-encoding'] = 'chunked';
        return sendUpstream({ ...upstreamOptions, method: req.method, path: target, headers: outbound },
          routed, client.signal, deadlines);
      };
      const started = Date.now();
      upstream = await send();
      let reader = upstreamReader(upstream, deadlines.idle);
      let incoming = endToEndHeaders(upstream.headers);
      const inspect = () => upstream.statusCode === 400 && alternate && tokens.size
        ? inspectSearchError(incoming, reader.next) : {};
      let inspection = await inspect();
      const safeRequestId = () => [incoming['request-id'], incoming['x-request-id'], inspection.requestId]
        .find((id) => typeof id === 'string' && /^req_[A-Za-z0-9]{8,80}$/.test(id)) || '-';
      let retried = false;
      if (inspection.invalidSearch && !client.signal.aborted) {
        log(`Messages status=400 reason=encrypted_search_deployment request_id=${safeRequestId()} retry=alternate`);
        deployment = alternate;
        retried = true;
        upstream = await send();
        reader = upstreamReader(upstream, deadlines.idle);
        incoming = endToEndHeaders(upstream.headers);
        inspection = await inspect();
      }
      const status = upstream.statusCode;
      if (messages && status >= 400) {
        log(`Messages status=${status} request_id=${safeRequestId()} bytes=${Number.isSafeInteger(requestBytes) ? requestBytes : '-'} elapsed_ms=${Date.now() - started}`);
      }
      const stream = deployment && status === 200 && identityEncoded(upstream.headers) && mediaType(upstream.headers) === 'text/event-stream'
        ? streamModel(payload.model, deployment) : null;
      const receivedDeployment = incoming['x-litellm-model-id'];
      for (const name of Object.keys(incoming)) if (name.startsWith('access-control-')) delete incoming[name];
      // Streamed bodies need independent framing so the proxy can end a stalled response.
      if (req.method !== 'HEAD' && status !== 304) delete incoming['content-length'];
      res.writeHead(status, { ...incoming, ...cors(incoming.vary) });
      res.flushHeaders();
      const write = async (chunk) => {
        if (!res.write(chunk)) await once(res, 'drain', { signal: client.signal });
      };
      for (const chunk of inspection.prefix || []) await write(chunk);
      for (;;) {
        const { value, done } = await reader.next();
        if (done) break;
        if (stream) for (const chunk of stream.filter(value)) await write(chunk);
        else await write(value);
      }
      if (stream) for (const partial of stream.finish()) await write(partial);
      if (stream?.completed() && receivedDeployment === deployment && !client.signal.aborted) {
        for (const token of tokens) {
          searchDeployments.delete(token);
          searchDeployments.set(token, deployment);
          if (searchDeployments.size > TOKEN_CACHE_SIZE) searchDeployments.delete(searchDeployments.keys().next().value);
        }
        if (retried) log(`Messages status=${status} recovered=encrypted_search_deployment`);
      }
      res.end();
    } catch (err) {
      if (client.signal.aborted || res.destroyed) return;
      const phase = err.phase || 'upload';
      if (res.headersSent) {
        log(`upstream failure phase=${phase} reason=${err.timeout ? 'timeout' : 'transport'}`);
        res.end();
      } else {
        const code = err.timeout ? 504 : 502;
        log(`upstream failure phase=${phase} reason=${err.timeout ? 'timeout' : 'transport'} status=${code}`);
        res.writeHead(code, { ...cors(), 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: err.timeout ? 'proxy_upstream_timeout' : 'proxy_upstream_error' }));
      }
    } finally {
      reserved -= reservation;
      if (upstream && !upstream.readableEnded) upstream.destroy();
    }
  };
}

// ---- commands ----------------------------------------------------------------
function gatewayUrl(cfg) {
  return `https://${cfg.hostname}:${cfg.httpsPort}${cfg.litellmAnthropic ? '/anthropic' : '<PATH>'}`;
}

async function cmdRun() {
  const cfg = resolveConfig();
  if (!cfg.upstream) {
    die('no upstream gateway configured.\n' +
      '  Set it with:  claude-office set-upstream https://your-gateway.internal.example\n' +
      '  or export CLAUDE_OFFICE_UPSTREAM. This tool ships with no default endpoint.');
  }
  requireHttpsPort(cfg);
  log(`starting proxy on HTTPS port ${cfg.httpsPort}`);
  const certOrigin = normalizeOrigin(process.env.CLAUDE_OFFICE_CERT_ORIGIN || LOCALIP_ORIGIN);
  let publicPair = loadPublicPair();
  const renewed = await renewPublicPair(publicPair, certOrigin);
  if (renewed) {
    storePublicPair(renewed);
    publicPair = renewed;
  }
  provisionSelfSigned();
  const selfPair = loadPair(SELF_CERT, SELF_KEY);
  if (!publicPair && !selfPair) die('no TLS certificate available (public fetch failed and openssl missing).');
  log(`TLS: public *.local-ip.sh ${publicPair ? 'loaded' : 'MISSING'}, self-signed localhost ${selfPair ? 'loaded' : 'MISSING'}`);

  const handler = makeHandler(cfg);
  const onClientError = (_err, socket) => { log('client connection error'); socket.destroy(); };
  const createHttpsServer = (pair) => {
    const { cert, key } = pair || selfPair;
    return https.createServer({
      cert, key,
      SNICallback: (name, cb) => {
        const selected = name?.endsWith('.local-ip.sh') ? publicPair || selfPair : selfPair || publicPair;
        cb(null, selected.context);
      },
    }, handler).on('clientError', onClientError);
  };

  let httpsServer = createHttpsServer(publicPair);
  try {
    await listen(httpsServer, cfg.httpsPort);
  } catch (err) {
    const override = process.env.CLAUDE_OFFICE_HTTPS_PORT ? '\n  Unset CLAUDE_OFFICE_HTTPS_PORT to use the saved port.' : '';
    die(`could not listen on HTTPS port ${cfg.httpsPort}: ${err.message}\n` +
      `  Run: ${AUTO_PORT_COMMAND}\n  Then run: ${RESTART_COMMAND} (or restart a foreground run).${override}`);
  }
  log(`HTTPS on https://localhost:${cfg.httpsPort} -> ${cfg.upstream}`);
  if (cfg.httpPort !== 'off') {
    const httpServer = http.createServer(handler).on('clientError', onClientError);
    try {
      await listen(httpServer, cfg.httpPort);
      log(`HTTP  on http://localhost:${cfg.httpPort}  -> ${cfg.upstream}`);
    } catch (err) {
      console.warn(logLine(`could not listen on optional HTTP port ${cfg.httpPort}: ${err.message}`));
    }
  }
  log(`add-in Gateway URL: ${gatewayUrl(cfg)}`);
  let refreshing = false;
  setInterval(async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      const pair = await renewPublicPair(publicPair, certOrigin);
      if (pair) {
        if (typeof httpsServer.setSecureContext === 'function') {
          httpsServer.setSecureContext({ cert: pair.cert, key: pair.key });
        } else {
          // Bun's HTTPS server takes TLS options at bind time. close() leaves active responses draining.
          const replacement = createHttpsServer(pair);
          httpsServer.close();
          try {
            await listen(replacement, cfg.httpsPort);
            httpsServer = replacement;
          } catch {
            httpsServer = createHttpsServer(publicPair);
            await listen(httpsServer, cfg.httpsPort);
            throw new Error('replacement HTTPS listener could not bind');
          }
        }
        publicPair = pair;
        storePublicPair(pair);
        log('renewed public *.local-ip.sh certificate');
      }
    } catch {
      log('public cert activation failed' + (httpsServer.listening ? ' (keeping current TLS configuration)' : ' (HTTPS listener unavailable)'));
    } finally {
      refreshing = false;
    }
  }, duration('CERT_REFRESH', REFRESH_MS)).unref();
}

async function cmdSetUpstream(arg, flags) {
  const litellmAnthropic = flags.length === 1 && flags[0] === '--litellm-anthropic';
  if (!arg || arg.startsWith('-') || (flags.length && !litellmAnthropic)) {
    die('usage: claude-office set-upstream <https-origin> [--litellm-anthropic]');
  }
  const origin = normalizeOrigin(arg);
  const cfg = readConfigFile();
  const httpPort = parseHttpPort(cfg.httpPort);
  cfg.httpsPort = cfg.httpsPort === undefined
    ? await allocatePort([httpPort])
    : parsePort(cfg.httpsPort, 'HTTPS port');
  checkDistinctPorts(cfg.httpsPort, httpPort);
  if (cfg.upstream !== origin) delete cfg.modelDeployments;
  cfg.upstream = origin;
  if (litellmAnthropic) cfg.litellmAnthropic = true;
  else delete cfg.litellmAnthropic;
  writeConfigFile(cfg);
  log(`upstream set to ${origin} on HTTPS port ${cfg.httpsPort} (config: ${CONFIG_FILE})`);
  restartService();
}

async function cmdSetPorts(args) {
  const ports = {};
  if (!args.length) die(`usage: ${SET_PORTS_USAGE}`);
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = args.slice(i, i + 2);
    if ((flag !== '--https-port' && flag !== '--http-port') || !value || value.startsWith('--') || flag in ports) {
      die(`usage: ${SET_PORTS_USAGE}`);
    }
    ports[flag] = value;
  }
  const cfg = readConfigFile();
  const httpPort = parseHttpPort(ports['--http-port'] ?? cfg.httpPort);
  const rawHttpsPort = ports['--https-port'] ?? cfg.httpsPort;
  let httpsPort;
  if (ports['--https-port'] === 'auto') {
    httpsPort = await allocatePort([httpPort, Number(cfg.httpsPort)]);
  } else if (rawHttpsPort !== undefined) {
    httpsPort = parsePort(rawHttpsPort, 'HTTPS port');
  }
  checkDistinctPorts(httpsPort, httpPort);
  cfg.httpsPort = httpsPort;
  cfg.httpPort = httpPort;
  writeConfigFile(cfg);
  log(`saved ports (HTTPS: ${httpsPort ?? 'unconfigured'}, HTTP: ${httpPort})`);
  log(`apply on restart: ${RESTART_COMMAND} (or restart a foreground run)`);
}

function cmdSetModelDeployments(model, ids) {
  const identifier = /^[A-Za-z0-9_][A-Za-z0-9_./:-]{0,159}$/;
  if (!model || !identifier.test(model) || ids.length > 2 ||
      ids.some((id) => !identifier.test(id) || id === model) || new Set(ids).size !== ids.length) {
    die(`usage: ${SET_DEPLOYMENTS_USAGE}`);
  }
  const cfg = readConfigFile();
  if (!cfg.litellmAnthropic) die('Configure LiteLLM Anthropic routing before setting model deployments.');
  cfg.modelDeployments = { ...cfg.modelDeployments };
  if (ids.length) cfg.modelDeployments = { ...cfg.modelDeployments, [model]: ids };
  else delete cfg.modelDeployments[model];
  writeConfigFile(cfg);
  log(`saved deployment settings for ${model}`);
  log(`apply on restart: ${RESTART_COMMAND} (or restart a foreground run)`);
}

// Best-effort (re)start of the Homebrew background service so a changed upstream
// takes effect immediately — the running proxy only reads the upstream at startup.
// `brew services restart` also starts it if it was stopped. Degrades gracefully
// when Homebrew isn't present (e.g. the binary is run standalone).
function restartService() {
  try {
    execFileSync('brew', ['services', 'restart', 'claude-office'], { stdio: 'ignore' });
    log('requested a background service restart (brew)');
  } catch {
    log('to run it in the background:  brew services start claude-office');
  }
}

function cmdConfig() {
  const cfg = resolveConfig();
  const masked = { ...cfg };
  console.log(JSON.stringify(masked, null, 2));
  console.log(`# config file: ${CONFIG_FILE}${process.env.CLAUDE_OFFICE_UPSTREAM ? '\n# (upstream overridden by CLAUDE_OFFICE_UPSTREAM env)' : ''}`);
}

function cmdUrl() {
  const cfg = resolveConfig();
  requireHttpsPort(cfg);
  console.log(gatewayUrl(cfg));
  if (!cfg.litellmAnthropic) {
    console.log('# append your gateway\'s API path (e.g. /anthropic) — the same path your gateway serves.');
  }
}

async function portStatus(port) {
  if (port === undefined) return 'unconfigured';
  if (port === 'off') return 'disabled';
  const probe = net.createServer((socket) => socket.destroy());
  try {
    await listen(probe, port);
    return `${port} (available)`;
  } catch (err) {
    return `${port} (${err.code === 'EADDRINUSE' ? 'in use' : `unavailable: ${err.message}`})`;
  } finally {
    probe.close();
  }
}

async function localProxyStatus(cfg) {
  if (cfg.httpsPort === undefined) return 'unconfigured';
  try {
    const response = await new Promise((resolve, reject) => {
      const request = https.request({
        host: LOOPBACK,
        port: cfg.httpsPort,
        servername: cfg.hostname,
        method: 'OPTIONS',
        headers: {
          Host: `${cfg.hostname}:${cfg.httpsPort}`,
          Origin: OFFICE_ORIGIN,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'x-api-key',
        },
        signal: AbortSignal.timeout(2_000),
      }, (res) => {
        res.resume();
        resolve(res);
      });
      request.on('error', reject);
      request.end();
    });
    if (response.statusCode === 204 &&
        response.headers['access-control-allow-origin'] === OFFICE_ORIGIN &&
        response.headers['access-control-allow-methods']?.split(/,\s*/).includes('GET') &&
        response.headers['access-control-allow-headers'] === 'x-api-key') {
      return 'ready (HTTPS and Office preflight passed)';
    }
    return `unexpected Office preflight (HTTP ${response.statusCode})`;
  } catch (err) {
    return `unavailable (${err.code || err.message})`;
  }
}

async function cmdDoctor() {
  const cfg = resolveConfig();
  console.log(`upstream:        ${cfg.upstream || '(NOT SET — run: claude-office set-upstream <url>)'}`);
  console.log(`https port:      ${await portStatus(cfg.httpsPort)}`);
  console.log(`http port:       ${await portStatus(cfg.httpPort)}`);
  console.log(`hostname:        ${cfg.hostname}`);
  const publicPair = loadPublicPair();
  console.log(`public cert:     ${publicPair ? `present, ~${Math.round((publicPair.validTo - Date.now()) / 86400000)}d left` : 'absent'}`);
  console.log(`self-signed:     ${fs.existsSync(SELF_CERT) ? 'present' : 'absent'}`);
  console.log(`local proxy:     ${await localProxyStatus(cfg)}`);
  if (cfg.upstream) {
    try {
      if (cfg.litellmAnthropic) {
        const r = await fetch(cfg.upstream + LITELLM_MODELS, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
        const contentType = r.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        let result = r.ok && contentType === 'application/json' ? 'JSON response' : 'unexpected response';
        if (contentType === 'text/html') result = 'unexpected HTML from model discovery';
        else if (r.status === 401 || r.status === 403) result = 'authentication required (doctor sends no token)';
        await r.body?.cancel();
        console.log(`model discovery: HTTP ${r.status} — ${result}`);
      } else {
        const r = await fetch(cfg.upstream, { method: 'HEAD' });
        console.log(`upstream reachable: HTTP ${r.status}`);
      }
    } catch (e) { console.log(`upstream reachable: NO (${e.message}) — are you on VPN?`); }
  }
}

function cmdHelp() {
  console.log(`claude-office — local CORS proxy for the Claude for Office add-in

Usage:
  claude-office set-upstream <https-origin> [--litellm-anthropic]
                                     Configure your gateway and optionally enable LiteLLM routing
  ${SET_PORTS_USAGE}
                                     Save listener settings (first setup assigns HTTPS; HTTP defaults to off)
  ${SET_DEPLOYMENTS_USAGE}
                                     Pin a LiteLLM model for streaming Messages, or clear its pin
  claude-office run                  Start the proxy (used by 'brew services')
  claude-office url                  Print the add-in Gateway URL
  claude-office config              Show resolved config
  claude-office doctor              Check local HTTPS, Office preflight, and gateway reachability
  claude-office version             Print the version

Configure your own gateway; nothing is hardcoded:
  claude-office set-upstream https://your-gateway.internal.example`);
}

const [cmd, ...args] = process.argv.slice(2);
switch (cmd || 'run') {
  case 'run': await cmdRun(); break;
  case 'set-upstream': await cmdSetUpstream(args[0], args.slice(1)); break;
  case 'set-ports': await cmdSetPorts(args); break;
  case 'set-model-deployments': cmdSetModelDeployments(args[0], args.slice(1)); break;
  case 'config': cmdConfig(); break;
  case 'url': cmdUrl(); break;
  case 'doctor': await cmdDoctor(); break;
  case 'version': case '--version': case '-v': console.log(`claude-office ${VERSION}`); break;
  case 'help': case '-h': case '--help': cmdHelp(); break;
  default: console.error(`unknown command: ${cmd}`); cmdHelp(); process.exit(1);
}
