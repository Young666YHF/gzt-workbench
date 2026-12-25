/**
 * Local service of the capture-only collector, bound to 127.0.0.1:<port>.
 *
 * It takes three things only:
 *   - the /agent WebSocket, over which the script inside the client page reports the account,
 *     incoming messages and the user's own sends; every message is handed to the tap;
 *   - three read-only queries for the archive script (local address book, conversation names,
 *     one page of history), each forwarded to the client page;
 *   - GET /api/state, reduced to the host, the handshake and the tap.
 * Every 30 seconds it writes collector-status.json. There is no other route.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createArchiveTap } from './tap.js';
import { writeStatus, reasonFor } from './status.js';

const COLLECTOR_ROOT = path.resolve(import.meta.dirname, '..');
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const STATUS_INTERVAL_MS = 30000;
const HANDSHAKE_GRACE_MS = 3 * 60000;   // how long the debug channel may take before it counts as broken
const HELLO_GRACE_MS = 10 * 60000;      // how long the page may stay silent before it counts as unreachable
const AGENT_SUBPROTOCOL = 'gzt-qmx-agent';
const CLIENT_VERSION_ENV = 'GZT_QMX_CLIENT_VERSION';

const state = {
  startedAt: 0,
  agents: new Map(),        // id -> { ws, lastPong, connectedAt, hasCtx, closed }
  config: null,
  logs: [],                 // the last 200 events, fixed text only
  pending: new Map(),       // rid -> { resolve, reject, timer }
  host: { connected: false, connectedAt: 0, versions: null, myUserId: null, appLayer: null },
  handshake: { status: 'init', attempts: 0, lastAttemptAt: 0, connectedAt: 0, note: '' },
  stats: { received: 0, receivedWithoutIdentity: 0 },
  aclOk: true,
};

let currentAgentToken = '';
let currentServer = null;
let agentOrigins = new Set();
let tap = null;
let statusTimer = null;
let onLog = null;
const sockets = new Set();

function log(kind, detail) {
  const record = { t: Date.now(), kind, detail: String(detail).slice(0, 160) };
  state.logs.push(record);
  if (state.logs.length > 200) state.logs.splice(0, state.logs.length - 200);
  if (onLog) { try { onLog(kind, record.detail); } catch {} }
}

/* ---------------- config ---------------- */
function loadConfig(configPath) {
  const file = path.resolve(String(configPath || ''));
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('config file cannot be read as JSON: ' + file);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config file is not a JSON object: ' + file);
  const config = { ...raw };
  config.clientExe = typeof raw.clientExe === 'string' ? raw.clientExe.trim() : '';
  if (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) throw new Error('config has no usable port');
  // A relative path is relative to the collector folder, wherever it is installed
  for (const key of ['tapDir', 'archiveDir']) {
    const given = typeof raw[key] === 'string' ? raw[key].trim() : '';
    if (!given) throw new Error('config has no ' + key);
    config[key] = path.isAbsolute(given) ? path.normalize(given) : path.resolve(COLLECTOR_ROOT, given);
  }
  if (!TOKEN_PATTERN.test(raw.token)) throw new Error('config has no usable token: run provision.js first');
  config.backfill = raw.backfill && typeof raw.backfill === 'object' && !Array.isArray(raw.backfill) ? raw.backfill : { enabled: false };
  return config;
}

/* ---------------- credentials and request gates ---------------- */
function validToken(token) { return typeof token === 'string' && TOKEN_PATTERN.test(token); }
function tokenEqual(supplied, expected) {
  if (!validToken(supplied) || !validToken(expected)) return false;
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function listeningPort() {
  const address = currentServer && currentServer.address();
  return address && typeof address === 'object' ? address.port : (state.config ? state.config.port : 0);
}
function validHostHeader(req) { return req.headers.host === '127.0.0.1:' + listeningPort(); }
function validHttpOrigin(req) {
  const origin = req.headers.origin;
  return origin === undefined || (typeof origin === 'string' && origin === 'http://127.0.0.1:' + listeningPort());
}
function validBearer(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header);
  return !!match && tokenEqual(match[1], state.config.token);
}
function validWebSocketCredential(req, role, expectedToken) {
  const header = req.headers['sec-websocket-protocol'];
  if (typeof header !== 'string') return false;
  const protocols = header.split(',').map((x) => x.trim());
  if (protocols.length !== 2 || protocols[0] !== role) return false;
  const match = /^auth\.([A-Za-z0-9_-]{43})$/.exec(protocols[1]);
  return !!match && tokenEqual(match[1], expectedToken);
}
function validWebSocketOrigin(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  return typeof origin === 'string' && agentOrigins.has(origin);
}
function securityHeaders() {
  return { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' };
}
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { ...securityHeaders(), 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function rejectHttp(res, status) {
  const detail = status === 401 ? 'unauthorized' : (status === 403 ? 'forbidden' : (status === 405 ? 'method not allowed' : (status === 400 ? 'bad request' : 'not found')));
  return json(res, status, { error: detail });
}
function rejectUpgrade(socket, status) {
  const reason = status === 401 ? 'Unauthorized' : 'Forbidden';
  const response = `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nX-Frame-Options: DENY\r\n\r\n`;
  try { socket.end(response); } catch { try { socket.destroy(); } catch {} }
}
/** Gives the page script what it needs to connect: the per-start credential and the socket address. */
function agentBootstrap(pageUrl) {
  if (!currentAgentToken || !currentServer) throw new Error('agent service is not listening');
  const url = new URL(String(pageUrl || ''));
  let origin;
  if (url.protocol === 'file:') origin = 'file://';
  else if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== 'null') origin = url.origin;
  else throw new Error('agent page origin is not supported');
  const address = currentServer.address();
  if (!address || typeof address !== 'object') throw new Error('agent listener is not ready');
  agentOrigins.add(origin);
  return { token: currentAgentToken, wsUrl: 'ws://127.0.0.1:' + address.port + '/agent' };
}

/* ---------------- status file ---------------- */
function clientVersion() {
  const fromLauncher = String(process.env[CLIENT_VERSION_ENV] || '').trim();
  return fromLauncher || String((state.host.versions && state.host.versions.app) || '');
}
/** Which state to report, from what the service knows right now. Writes nothing. */
function computeStatus(now = Date.now()) {
  const since = now - state.startedAt;
  if (!state.host.connected) {
    if (state.handshake.status === 'connected') {
      return since > HELLO_GRACE_MS
        ? { state: 'error', reason: reasonFor('error_no_page') }
        : { state: 'waiting_login', reason: reasonFor('waiting_login') };
    }
    return since > HANDSHAKE_GRACE_MS
      ? { state: 'error', reason: reasonFor('error_handshake') }
      : { state: 'waiting_login', reason: reasonFor('waiting_login') };
  }
  if (!state.host.myUserId) return { state: 'waiting_login', reason: reasonFor('waiting_login') };
  if (state.host.appLayer === false) return { state: 'degraded', reason: reasonFor('degraded') };
  return { state: 'ok', reason: '' };
}
function refreshStatus() {
  if (!state.config) return null;
  const current = computeStatus();
  try {
    return writeStatus(state.config, current.state, current.reason, clientVersion());
  } catch {
    log('error', 'status file could not be written');
    return null;
  }
}

/* ---------------- calls into the client page ---------------- */
let ridSeq = 1;
function liveAgents() {
  // ws is a raw net.Socket: liveness is told by writable and destroyed, not by a ready state
  return [...state.agents.values()].filter((a) => a.ws && !a.ws.destroyed && a.ws.writable);
}
function agentCall(type, payload, timeoutMs = 15000, opts = {}) {
  return new Promise((resolve, reject) => {
    const agents = liveAgents();
    if (!agents.length) return reject(new Error('the client page is not connected'));
    // The page that has the engine context answers first
    agents.sort((a, b) => (b.hasCtx ? 1 : 0) - (a.hasCtx ? 1 : 0));
    const rid = 'r' + (ridSeq++);
    const timer = setTimeout(() => { state.pending.delete(rid); reject(new Error('the client page did not answer in time')); }, timeoutMs);
    state.pending.set(rid, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    const targets = opts.primaryOnly ? [agents[0]] : agents;
    for (const a of targets) { try { wsSend(a.ws, JSON.stringify({ type, rid, ...payload })); } catch {} }
  });
}

/* ---------------- what the page reports ---------------- */
function onIncomingMessage(msg) {
  // Nothing is archived until the account is known: without it, the user's own messages could not be told apart
  if (!state.host.myUserId) { state.stats.receivedWithoutIdentity++; return; }
  try { if (tap) tap.onMessage(msg, { myUserId: state.host.myUserId, connected: state.host.connected }); } catch {}
  state.stats.received++;
}

function onAgentFrame(rec, str) {
  const m = JSON.parse(str);
  rec.lastPong = Date.now();
  if (!m || typeof m !== 'object') return;
  if (m.type === 'hello' || m.type === 'status') {
    if (m.versions && typeof m.versions === 'object') state.host.versions = m.versions;
    if (m.appLayer === true || m.appLayer === false) state.host.appLayer = m.appLayer;
    const id = typeof m.myUserId === 'string' && m.myUserId ? m.myUserId : null;
    const wasUnknown = !state.host.myUserId;
    if (id) state.host.myUserId = id;
    state.host.connected = true;
    if (!state.host.connectedAt) state.host.connectedAt = Date.now();
    if (id && (m.type === 'hello' || wasUnknown)) { try { if (tap) tap.onHello({ myUserId: id, versions: state.host.versions }); } catch {} }
    if (m.type === 'hello') log('info', 'client page connected' + (id ? '' : ', account not known yet'));
    refreshStatus();
  } else if (m.type === 'ping') {
    // keep-alive
  } else if (m.type === 'dbg') {
    log('dbg', String(m.msg || ''));
  } else if (m.type === 'message') {
    onIncomingMessage(m.msg);
  } else if (m.rid && state.pending.has(m.rid)) {
    const p = state.pending.get(m.rid);
    state.pending.delete(m.rid);
    if (m.error) p.reject(new Error('the client page reported an error'));
    else p.resolve(m.data !== undefined ? m.data : m);
  }
  // Anything else, in particular read receipts, is not wanted here and is dropped.
}

/* ---------------- WebSocket framing (text frames, ping and pong, fragments) ---------------- */
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function acceptUpgrade(req, socket, protocol) {
  const key = req.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  // Only the role name is echoed, never the credential
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\nSec-WebSocket-Protocol: ' + protocol + '\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n\r\n');
  return socket;
}
function wsSend(socket, str) {
  try {
    const payload = Buffer.from(str, 'utf8');
    const len = payload.length;
    let header;
    if (len < 126) { header = Buffer.from([0x81, len]); }
    else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
    socket.write(Buffer.concat([header, payload]));
  } catch { /* socket closed */ }
}
function attachWS(socket, onMessage, onClose) {
  socket.setNoDelay(true);
  let buf = Buffer.alloc(0);
  let fragments = null, fragOpcode = 0;   // large messages from the page arrive as fragments
  socket.on('data', (chunk) => {
    try {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        const b0 = buf[0], b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (len > 8 << 20) return socket.destroy();
        let mask = null;
        if (masked) { if (buf.length < off + 4) return; mask = buf.subarray(off, off + 4); off += 4; }
        if (buf.length < off + len) return;
        let payload = buf.subarray(off, off + len);
        if (mask) { const out = Buffer.alloc(len); for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3]; payload = out; }
        buf = buf.subarray(off + len);
        if (opcode === 0x8) { try { socket.end(); } catch {} return onClose && onClose(); }
        if (opcode === 0x9) { // ping -> pong
          const p = Buffer.from(payload);
          const h = Buffer.from([0x8A, p.length]);
          socket.write(Buffer.concat([h, p])); continue;
        }
        if (!fin) {  // first or middle fragment: collect
          if (opcode !== 0x0) { fragOpcode = opcode; fragments = [payload]; }
          else if (fragments) fragments.push(payload);
          continue;
        }
        if (opcode === 0x0) {  // last fragment
          if (fragments) { fragments.push(payload); const full = Buffer.concat(fragments); fragments = null; if (fragOpcode === 0x1) onMessage(full.toString('utf8')); }
          continue;
        }
        if (opcode === 0x1) onMessage(payload.toString('utf8'));
      }
    } catch { /* a broken frame is ignored */ }
  });
  socket.on('close', () => onClose && onClose());
  socket.on('error', () => { try { socket.destroy(); } catch {} onClose && onClose(); });
}

function attachAgent(socket) {
  const aid = 'a' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  const rec = { ws: socket, lastPong: Date.now(), connectedAt: Date.now(), hasCtx: false, closed: false };
  state.agents.set(aid, rec);
  const onClose = () => {
    if (rec.closed) return;
    rec.closed = true;
    state.agents.delete(aid);
    if (!state.agents.size) {
      state.host.connected = false;
      state.host.connectedAt = 0;
      state.host.myUserId = null;
      state.host.appLayer = null;
      log('info', 'client page disconnected');
      refreshStatus();
    }
  };
  attachWS(socket, (str) => {
    try { onAgentFrame(rec, str); } catch { log('error', 'a message from the client page could not be handled'); }
  }, onClose);
}

/* ---------------- HTTP ---------------- */
async function callAgent(res, type, payload) {
  try {
    json(res, 200, await agentCall(type, payload, 30000, { primaryOnly: true }));
  } catch {
    json(res, 502, { error: 'the client page did not answer' });
  }
}
const ROUTES = new Map([
  ['/api/state', (req, res) => json(res, 200, { host: state.host, handshake: state.handshake, archiveTap: tap ? tap.getStatus() : null })],
  ['/api/archive/contacts-local', (req, res) => callAgent(res, 'archive:contactsLocal', {})],
  ['/api/archive/conversations', (req, res) => callAgent(res, 'archive:convSnapshot', {})],
  ['/api/archive/history-page', (req, res, url) => {
    const targetId = String(url.searchParams.get('targetId') || '');
    if (!targetId) return rejectHttp(res, 400);
    // One page holds at most 20 messages, however much is asked for
    const asked = Number(url.searchParams.get('count'));
    const count = Math.min(20, Math.max(1, Number.isFinite(asked) && asked > 0 ? Math.floor(asked) : 20));
    const type = Number(url.searchParams.get('conversationType'));
    const timestamp = Number(url.searchParams.get('timestamp'));
    return callAgent(res, 'archive:historyPage', {
      conversationType: Number.isFinite(type) && type > 0 ? type : 1,
      targetId,
      timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0,
      count,
    });
  }],
]);

function onHttp(req, res) {
  (async () => {
    if (!validHostHeader(req)) return rejectHttp(res, 403);
    if (!validHttpOrigin(req)) return rejectHttp(res, 403);
    const url = new URL(req.url, 'http://127.0.0.1');
    // Nothing is served outside the API: no page, no file
    if (!url.pathname.startsWith('/api/')) return rejectHttp(res, 404);
    if (!validBearer(req)) return rejectHttp(res, 401);
    if (req.method !== 'GET') return ROUTES.has(url.pathname) ? rejectHttp(res, 405) : rejectHttp(res, 404);
    const route = ROUTES.get(url.pathname);
    if (!route) return rejectHttp(res, 404);
    return await route(req, res, url);
  })().catch(() => { try { json(res, 500, { error: 'internal error' }); } catch {} });
}

function onUpgrade(req, socket) {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!validHostHeader(req)) return rejectUpgrade(socket, 403);
    if (url.pathname !== '/agent') return rejectUpgrade(socket, 403);
    if (!validWebSocketOrigin(req)) return rejectUpgrade(socket, 403);
    if (!validWebSocketCredential(req, AGENT_SUBPROTOCOL, currentAgentToken)) return rejectUpgrade(socket, 401);
    if (typeof req.headers['sec-websocket-key'] !== 'string' || !req.headers['sec-websocket-key']) return rejectUpgrade(socket, 401);
    acceptUpgrade(req, socket, AGENT_SUBPROTOCOL);
    attachAgent(socket);
  } catch { try { socket.destroy(); } catch {} }
}

/* ---------------- start and stop ---------------- */
/**
 * Starts listening. Resolves with the server once it listens; rejects (for example when the
 * port is taken) before anything else happens. `opts.tap` is a ready-made tap (tests),
 * `opts.restrict` narrows a folder to the current user, `opts.onLog` receives each event.
 */
async function startServer(config, opts = {}) {
  if (currentServer) throw new Error('the service is already running');
  currentAgentToken = crypto.randomBytes(32).toString('base64url');
  agentOrigins = new Set();
  state.config = config;
  state.startedAt = Date.now();
  state.host = { connected: false, connectedAt: 0, versions: null, myUserId: null, appLayer: null };
  state.handshake = { status: 'init', attempts: 0, lastAttemptAt: 0, connectedAt: 0, note: '' };
  tap = opts.tap || createArchiveTap({ tapDir: config.tapDir });
  onLog = typeof opts.onLog === 'function' ? opts.onLog : null;

  if (typeof opts.restrict === 'function') {
    for (const dir of [config.tapDir, config.archiveDir]) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        opts.restrict(dir);
      } catch {
        state.aclOk = false;
        log('error', 'a data folder could not be restricted to the current user');
      }
    }
  }

  const server = http.createServer(onHttp);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', onUpgrade);
  currentServer = server;
  await new Promise((resolve, reject) => {
    const onError = (e) => { reject(e); };
    server.once('error', onError);
    server.listen(config.port, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve();
    });
  }).catch((e) => {
    currentServer = null;
    tap = null;
    throw e;
  });

  tap.start(() => ({ connected: state.host.connected, myUserId: state.host.myUserId, handshake: state.handshake }));
  refreshStatus();
  if (statusTimer) clearInterval(statusTimer);
  statusTimer = setInterval(refreshStatus, opts.statusIntervalMs || STATUS_INTERVAL_MS);
  if (statusTimer.unref) statusTimer.unref();
  log('info', 'local service listening on port ' + config.port);
  return server;
}

let closing = null;   // resolves once the listener of the last stop has closed
/** Stops listening, ends the agent connections, writes the last status and flushes the tap. */
async function stop() {
  stopSync();
  if (closing) await closing;
}

/** The synchronous part of stop(), for the moment the process is about to exit. */
function stopSync() {
  if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
  const server = currentServer;
  currentServer = null;
  if (tap) { try { tap.stop(); } catch {} }
  if (!server) return;
  for (const socket of sockets) socket.destroy();
  closing = new Promise((resolve) => server.close(() => resolve()));
}

export { loadConfig, startServer, stop, stopSync, state, log, agentBootstrap, agentCall, onIncomingMessage, computeStatus, refreshStatus, TOKEN_PATTERN };
