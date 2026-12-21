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
import { pipeline, Transform } from 'node:stream';

const VERSION = '0.3.3'; // x-release-please-version

const DIR = process.env.CLAUDE_OFFICE_DIR
  || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'claude-office');
const CONFIG_FILE = path.join(DIR, 'config.json');
const PUB_CERT = path.join(DIR, 'localip.pem');
const PUB_KEY = path.join(DIR, 'localip.key');
const SELF_CERT = path.join(DIR, 'localhost.pem');
const SELF_KEY = path.join(DIR, 'localhost.key');

// Public, non-sensitive constants (safe to ship):
const LOCALIP_CERT_URL = 'https://local-ip.sh/server.pem';
const LOCALIP_KEY_URL = 'https://local-ip.sh/server.key';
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
const MAX_INSPECTION_BYTES = 64 * 1024;
const TOKEN_CACHE_SIZE = 2048;
const REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade']);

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
  catch { die(`invalid upstream URL: ${input}`); }
  if (u.pathname !== '/' && u.pathname !== '') {
    log(`note: using origin ${u.origin} (path "${u.pathname}" is supplied by the add-in URL instead)`);
  }
  return u.origin;
}

// ---- certificate provisioning ------------------------------------------------
function certDaysLeft(file) {
  try { return (new Date(new crypto.X509Certificate(fs.readFileSync(file)).validTo) - Date.now()) / 86400000; }
  catch { return -1; }
}

async function provisionPublicCert() {
  ensureDir();
  const fresh = fs.existsSync(PUB_CERT) && fs.existsSync(PUB_KEY) && certDaysLeft(PUB_CERT) > 30;
  if (fresh) return;
  try {
    const [cert, key] = await Promise.all([
      fetch(LOCALIP_CERT_URL).then((r) => { if (!r.ok) throw new Error(`cert HTTP ${r.status}`); return r.text(); }),
      fetch(LOCALIP_KEY_URL).then((r) => { if (!r.ok) throw new Error(`key HTTP ${r.status}`); return r.text(); }),
    ]);
    if (!cert.includes('BEGIN CERTIFICATE') || !key.includes('PRIVATE KEY')) throw new Error('unexpected download content');
    tls.createSecureContext({ cert, key }); // throws if key/cert mismatch
    fs.writeFileSync(PUB_CERT, cert);
    fs.writeFileSync(PUB_KEY, key, { mode: 0o600 });
    log('provisioned public *.local-ip.sh certificate');
  } catch (e) {
    log(`public cert fetch failed: ${e.message} (keeping existing / self-signed fallback)`);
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

function loadCtx(certF, keyF) {
  if (fs.existsSync(certF) && fs.existsSync(keyF)) {
    try { return tls.createSecureContext({ cert: fs.readFileSync(certF), key: fs.readFileSync(keyF) }); } catch { /* fall through */ }
  }
  return null;
}

// ---- request handling --------------------------------------------------------
function corsHeaders(req, cfg) {
  const origin = req.headers.origin;
  const allowed = origin && cfg.allowedOriginSuffixes.some((s) => {
    try { return new URL(origin).hostname.endsWith(s); } catch { return false; }
  });
  const h = {
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': req.headers['access-control-request-headers']
      || 'x-api-key, anthropic-version, anthropic-beta, content-type, authorization',
    'access-control-max-age': '600',
    vary: 'Origin',
  };
  // Only reflect origins on the allowlist (the Claude add-in origins). Other origins
  // get no Access-Control-Allow-Origin, so the browser blocks the cross-origin read.
  if (allowed) { h['access-control-allow-origin'] = origin; h['access-control-allow-credentials'] = 'true'; }
  if (allowed && cfg.litellmAnthropic) {
    h['access-control-expose-headers'] = 'request-id, x-request-id, anthropic-request-id, x-litellm-call-id';
  }
  return h;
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
  return !headers['content-encoding'] || headers['content-encoding'] === 'identity';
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

async function inspectSearchError(response) {
  if (!identityEncoded(response.headers) || !response.headers['content-type']?.startsWith('application/json') ||
      Number(response.headers['content-length']) > MAX_INSPECTION_BYTES) return {};

  const chunks = [];
  let size = 0;
  for await (const chunk of response.iterator({ destroyOnReturn: false })) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_INSPECTION_BYTES) return { prefix: Buffer.concat(chunks, size) };
  }
  const prefix = Buffer.concat(chunks, size);
  try {
    const { error } = JSON.parse(prefix);
    const invalidSearch = error?.type === 'invalid_request_error' &&
      /Invalid `?encrypted_content`? in `?search_result`? block/i.test(error.message);
    const requestId = typeof error?.message === 'string' ? error.message.match(/\breq_[A-Za-z0-9]{8,80}\b/)?.[0] : undefined;
    return { prefix, invalidSearch, requestId };
  } catch {
    return { prefix };
  }
}

function restoreStreamModel(model, deployment) {
  let prefix = Buffer.alloc(0);
  let found = false;
  return new Transform({
    transform(chunk, encoding, callback) {
      if (found) { callback(null, chunk); return; }
      prefix = Buffer.concat([prefix, chunk]);
      let end;
      while ((end = prefix.indexOf('\n')) !== -1) {
        const line = prefix.subarray(0, end + 1);
        prefix = prefix.subarray(end + 1);
        if (line.length <= MAX_INSPECTION_BYTES && line.subarray(0, 5).toString() === 'data:') {
          let event;
          try { event = JSON.parse(line.subarray(5)); } catch { /* forward SSE comments and other data unchanged */ }
          if (event?.type === 'message_start') {
            found = true;
            if (event.message?.model === deployment) {
              event.message.model = model;
              const newline = line.at(-2) === 13 ? '\r\n' : '\n';
              this.push(`data: ${JSON.stringify(event)}${newline}`);
            } else {
              this.push(line);
            }
            callback(null, prefix);
            prefix = Buffer.alloc(0);
            return;
          }
        }
        this.push(line);
      }
      if (prefix.length > MAX_INSPECTION_BYTES) {
        found = true;
        this.push(prefix);
        prefix = Buffer.alloc(0);
      }
      callback();
    },
    flush(callback) { callback(null, prefix); },
  });
}

function makeHandler(cfg) {
  const upstreamHost = new URL(cfg.upstream).hostname;
  const upstreamPort = new URL(cfg.upstream).port || 443;
  const routes = new Map(Object.entries(cfg.modelDeployments || {}));
  const searchDeployments = new Map();

  async function handle(req, res) {
    if (req.method === 'OPTIONS') { res.writeHead(204, corsHeaders(req, cfg)); res.end(); return; }
    const target = upstreamPath(req, cfg);
    const messages = cfg.litellmAnthropic && req.method === 'POST' && target.split('?', 1)[0] === LITELLM_MESSAGES;
    const headers = { ...req.headers };
    for (const k of Object.keys(headers)) if (HOP.has(k)) delete headers[k];
    headers.host = upstreamHost;
    headers.origin = cfg.upstream; // an origin the gateway accepts
    delete headers.referer;

    let upstreamRequest;
    res.once('close', () => { if (!res.writableFinished) upstreamRequest?.destroy(); });

    let body, payload, deployments;
    const requestBytes = Number(headers['content-length']);
    if (messages && routes.size && identityEncoded(headers) && Number.isSafeInteger(requestBytes) &&
        requestBytes > 0 && requestBytes <= MAX_ROUTING_BODY && headers['content-type']?.startsWith('application/json')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      body = Buffer.concat(chunks);
      try { payload = JSON.parse(body); } catch { /* the gateway handles invalid JSON */ }
      if (payload?.stream === true && Array.isArray(payload.messages)) deployments = routes.get(payload.model);
    }
    if (res.destroyed) return;

    const send = (deployment) => new Promise((resolve, reject) => {
      const routed = deployment ? Buffer.from(JSON.stringify({ ...payload, model: deployment })) : body;
      const options = deployment ? { ...headers, 'content-length': routed.length, 'accept-encoding': 'identity' } : headers;
      upstreamRequest = https.request({ host: upstreamHost, port: upstreamPort, method: req.method,
        path: target, headers: options, servername: upstreamHost }, resolve);
      upstreamRequest.on('error', reject);
      if (routed) upstreamRequest.end(routed);
      else req.pipe(upstreamRequest);
    });

    const tokens = deployments ? searchTokenKeys(payload) : [];
    let deployment = deployments?.[0];
    for (const token of tokens) {
      if (searchDeployments.has(token)) { deployment = searchDeployments.get(token); break; }
    }
    const alternate = deployments?.find((id) => id !== deployment);
    const started = Date.now();
    let upstream = await send(deployment);
    let inspection = {};
    if (upstream.statusCode === 400 && messages) {
      inspection = await inspectSearchError(upstream);
      if (inspection.invalidSearch && alternate && tokens.size && !res.destroyed) {
        log(`Messages status=400 reason=encrypted_search_deployment request_id=${inspection.requestId || '-'} retry=alternate`);
        deployment = alternate;
        upstream = await send(deployment);
        inspection = upstream.statusCode === 400 ? await inspectSearchError(upstream) : {};
        if (upstream.statusCode < 300) log(`Messages status=${upstream.statusCode} recovered=encrypted_search_deployment`);
      }
    }
    if (messages && upstream.statusCode >= 400) {
      const requestId = upstream.headers['request-id'] || upstream.headers['x-request-id'];
      const safeId = inspection.requestId || (/^req_[A-Za-z0-9]{8,80}$/.test(requestId) ? requestId : '-');
      log(`Messages status=${upstream.statusCode} request_id=${safeId} bytes=${Number.isSafeInteger(requestBytes) ? requestBytes : '-'} elapsed_ms=${Date.now() - started}`);
    }
    const restore = deployment && identityEncoded(upstream.headers) && upstream.headers['content-type']?.startsWith('text/event-stream');
    if (restore && upstream.statusCode < 300 && upstream.headers['x-litellm-model-id'] === deployment) {
      for (const token of tokens) {
        searchDeployments.delete(token);
        searchDeployments.set(token, deployment);
        if (searchDeployments.size > TOKEN_CACHE_SIZE) searchDeployments.delete(searchDeployments.keys().next().value);
      }
    }

    const out = {};
    for (const [k, v] of Object.entries(upstream.headers)) {
      if (HOP.has(k) || k.startsWith('access-control-')) continue;
      out[k] = v;
    }
    if (restore) delete out['content-length'];
    Object.assign(out, corsHeaders(req, cfg));
    res.writeHead(upstream.statusCode, out);
    if (upstream.readableEnded) { res.end(inspection.prefix); return; }
    if (inspection.prefix) res.write(inspection.prefix);
    const complete = (err) => { if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') log(`upstream response error: ${err.code || 'stream error'}`); };
    if (restore) pipeline(upstream, restoreStreamModel(payload.model, deployment), res, complete);
    else pipeline(upstream, res, complete);
  }

  return (req, res) => {
    handle(req, res).catch((err) => {
      if (res.destroyed) return;
      log(`upstream error: ${err.message}`);
      if (!res.headersSent) res.writeHead(502, corsHeaders(req, cfg));
      res.end(JSON.stringify({ error: 'proxy_upstream_error', detail: err.message }));
    });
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
  await provisionPublicCert();
  provisionSelfSigned();
  const publicCtx = loadCtx(PUB_CERT, PUB_KEY);
  const selfCtx = loadCtx(SELF_CERT, SELF_KEY);
  if (!publicCtx && !selfCtx) die('no TLS certificate available (public fetch failed and openssl missing).');
  log(`TLS: public *.local-ip.sh ${publicCtx ? 'loaded' : 'MISSING'}, self-signed localhost ${selfCtx ? 'loaded' : 'MISSING'}`);

  const def = publicCtx
    ? { cert: fs.readFileSync(PUB_CERT), key: fs.readFileSync(PUB_KEY) }
    : { cert: fs.readFileSync(SELF_CERT), key: fs.readFileSync(SELF_KEY) };
  const tlsOptions = {
    ...def,
    SNICallback: (name, cb) => cb(null, (name && name.endsWith('.local-ip.sh') && publicCtx) ? publicCtx : (selfCtx || publicCtx)),
  };
  const handler = makeHandler(cfg);
  const onClientError = (err, sock) => { log(`client error: ${err.message}`); try { sock.destroy(); } catch { /* noop */ } };

  const httpsServer = https.createServer(tlsOptions, handler).on('clientError', onClientError);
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
  setInterval(() => { provisionPublicCert().catch(() => {}); }, REFRESH_MS).unref();
}

async function cmdSetUpstream(arg, flags) {
  const litellmAnthropic = flags.length === 1 && flags[0] === '--litellm-anthropic';
  if (!arg || arg.startsWith('-') || (flags.length && !litellmAnthropic)) {
    die('usage: claude-office set-upstream <https-origin> [--litellm-anthropic]');
  }
  const origin = normalizeOrigin(arg);
  if (litellmAnthropic && !origin.startsWith('https://')) die('LiteLLM Anthropic mode requires an HTTPS gateway origin.');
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
  console.log(`public cert:     ${fs.existsSync(PUB_CERT) ? `present, ~${Math.round(certDaysLeft(PUB_CERT))}d left` : 'absent'}`);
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
