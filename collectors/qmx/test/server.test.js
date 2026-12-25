// The local service on a free port with a temporary config and a stand-in tap.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir, freePort } from './helpers.js';

import * as srv from '../collector/server.js';
import * as status from '../collector/status.js';

const TOKEN = 'A'.repeat(43);
const WRONG = 'B'.repeat(43);
const ORIGIN = 'file://';

function fakeTap() {
  const calls = { messages: [], hellos: [], started: 0, stopped: 0 };
  return {
    calls,
    onMessage(msg, meta) { calls.messages.push({ msg, meta }); return true; },
    onHello(info) { calls.hellos.push(info); },
    start() { calls.started++; },
    stop() { calls.stopped++; },
    writeHeartbeat() {},
    flushSync() {},
    getStatus() { return { enabled: true, seq: calls.messages.length, written: calls.messages.length, queued: 0, dropped: 0, errors: 0 }; },
  };
}

function fixture() {
  const dir = tmpDir('server');
  const configPath = path.join(dir, 'config.json');
  return { dir, configPath };
}

async function start(t, extra = {}) {
  const f = fixture();
  const port = await freePort();
  const config = { clientExe: '', port, tapDir: path.join(f.dir, 'tap'), archiveDir: path.join(f.dir, 'archive'), token: TOKEN, backfill: { enabled: false }, ...extra };
  fs.writeFileSync(f.configPath, JSON.stringify(config), 'utf8');
  const tap = fakeTap();
  const server = await srv.startServer(srv.loadConfig(f.configPath), { tap, statusIntervalMs: 60000 });
  t.after(async () => { await srv.stop(); });
  return { ...f, port, tap, server, base: 'http://127.0.0.1:' + port, config: srv.state.config };
}

function request(f, options = {}) {
  const body = options.body === undefined ? null : String(options.body);
  const headers = { Host: options.host || '127.0.0.1:' + f.port };
  if (options.token !== undefined) headers.Authorization = 'Bearer ' + options.token;
  if (options.origin !== undefined) headers.Origin = options.origin;
  if (options.contentType !== undefined) headers['Content-Type'] = options.contentType;
  if (body !== null) headers['Content-Length'] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: f.port, path: options.path || '/api/state', method: options.method || 'GET', headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function rawUpgrade(f, options = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(f.port, '127.0.0.1');
    const key = Buffer.from('fixture-websocket').toString('base64');
    let text = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('upgrade timeout')); }, 4000);
    socket.on('connect', () => {
      const lines = [`GET ${options.path || '/agent'} HTTP/1.1`, `Host: ${options.host || '127.0.0.1:' + f.port}`, 'Upgrade: websocket', 'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13'];
      if (options.origin !== undefined) lines.push('Origin: ' + options.origin);
      if (options.protocols && options.protocols.length) lines.push('Sec-WebSocket-Protocol: ' + options.protocols.join(', '));
      socket.write(lines.join('\r\n') + '\r\n\r\n');
    });
    socket.on('data', (chunk) => {
      if (text.includes('\r\n\r\n')) return;
      text += chunk.toString('utf8');
      const end = text.indexOf('\r\n\r\n');
      if (end < 0) return;
      clearTimeout(timer);
      const head = text.slice(0, end);
      resolve({ status: Number((head.match(/^HTTP\/1\.1 (\d+)/) || [])[1]), head, socket });
    });
    socket.on('error', (error) => { clearTimeout(timer); reject(error); });
  });
}

async function closeRaw(result) {
  if (!result || result.socket.destroyed) return;
  const closed = new Promise((resolve) => result.socket.on('close', resolve));
  result.socket.destroy();
  await closed;
}

function openWebSocket(url, protocols) {
  const ws = new WebSocket(url, protocols);
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', () => reject(new Error('websocket open failed')), { once: true });
  });
}

function closeWebSocket(ws) {
  if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    ws.addEventListener('close', resolve, { once: true });
    if (ws.readyState === WebSocket.CONNECTING) ws.addEventListener('open', () => ws.close(), { once: true });
    else ws.close();
  });
}

async function waitFor(predicate, ms = 4000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(predicate(), 'condition was not reached in time');
}

async function nextMessage(ws) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no reply from the service')), 4000);
    ws.addEventListener('message', (event) => { clearTimeout(timer); resolve(JSON.parse(String(event.data))); }, { once: true });
  });
}

function currentStatus(f) {
  srv.refreshStatus();
  return status.readStatus({ archiveDir: path.join(f.dir, 'archive') });
}

test('the service refuses to listen without a usable credential', async () => {
  const f = fixture();
  for (const token of ['', 'short', WRONG.slice(1)]) {
    fs.writeFileSync(f.configPath, JSON.stringify({ port: 1, tapDir: 'tap', archiveDir: 'archive', token }), 'utf8');
    assert.throws(() => srv.loadConfig(f.configPath), /token/);
  }
  assert.throws(() => srv.loadConfig(path.join(f.dir, 'missing.json')), /config/);
  fs.writeFileSync(f.configPath, '{', 'utf8');
  assert.throws(() => srv.loadConfig(f.configPath), /config/);
  for (const bad of [{ port: 0 }, { port: 70000 }, { port: 'x' }, { tapDir: '' }, { archiveDir: undefined }]) {
    fs.writeFileSync(f.configPath, JSON.stringify({ port: 17999, tapDir: 'tap', archiveDir: 'archive', token: TOKEN, ...bad }), 'utf8');
    assert.throws(() => srv.loadConfig(f.configPath), /config/);
  }
});

test('HTTP gates: no credential, wrong credential, foreign Host and foreign Origin are refused', async (t) => {
  const f = await start(t);
  const cases = [
    [{}, 401], [{ token: WRONG }, 401], [{ token: TOKEN, host: 'fixture.invalid' }, 403],
    [{ token: TOKEN, origin: 'https://fixture.invalid' }, 403], [{ token: TOKEN, origin: 'http://127.0.0.1:9999' }, 403],
  ];
  for (const [options, expected] of cases) {
    const response = await request(f, options);
    assert.equal(response.status, expected, JSON.stringify(options));
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    assert.equal(response.text.includes(TOKEN), false);
  }
});

test('with the credential, /api/state holds only the host, the handshake and the tap', async (t) => {
  const f = await start(t);
  const response = await request(f, { token: TOKEN });
  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(JSON.parse(response.text)).sort(), ['archiveTap', 'handshake', 'host']);
  const body = JSON.parse(response.text);
  assert.deepEqual(body.archiveTap, f.tap.getStatus());
  assert.equal(body.host.connected, false);
  assert.equal(body.host.myUserId, null);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.equal(response.headers['x-frame-options'], 'DENY');
  assert.equal(response.text.includes(TOKEN), false);
});

test('nothing else is served: no sending, no documents, no logs, no page', async (t) => {
  const f = await start(t);
  for (const p of ['/api/send/test', '/api/send/notice', '/api/doc/read', '/api/doc/append', '/api/toggle', '/api/logs', '/api/config', '/api/contacts/search', '/api/corpus', '/api/tracking', '/', '/index.html', '/api/archive/nothing']) {
    const response = await request(f, { path: p, token: TOKEN });
    assert.equal(response.status, 404, p);
  }
  assert.equal((await request(f, { path: '/api/state', token: TOKEN, method: 'POST', contentType: 'application/json', body: '{}' })).status, 405);
  assert.equal((await request(f, { path: '/api/archive/history-page', token: TOKEN })).status, 400);
  assert.equal((await request(f, { path: '/api/archive/contacts-local', token: TOKEN })).status, 502, 'no agent connected');
  const text = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'collector', 'server.js'), 'utf8');
  assert.equal(/readFile[Ss]ync\([^)]*(index\.html|PANEL)/.test(text), false);
});

test('the agent socket: refused without the per-start credential, and the config credential does not open it', async (t) => {
  const f = await start(t);
  const bootstrap = srv.agentBootstrap(ORIGIN + '/fixture/index.html');
  const refused = [
    [{}, 401], [{ protocols: ['gzt-qmx-agent', 'auth.' + TOKEN] }, 401], [{ protocols: ['gzt-qmx-agent'] }, 401],
    [{ protocols: ['gzt-qmx-agent', 'auth.' + bootstrap.token], origin: 'https://unregistered.invalid' }, 403],
    [{ protocols: ['gzt-qmx-agent', 'auth.' + bootstrap.token], origin: 'null' }, 403],
    [{ protocols: ['gzt-qmx-agent', 'auth.' + bootstrap.token], host: 'fixture.invalid' }, 403],
    [{ path: '/ws', protocols: ['gzt-qmx-agent', 'auth.' + bootstrap.token] }, 403],
  ];
  for (const [options, expected] of refused) {
    const result = await rawUpgrade(f, options);
    await closeRaw(result);
    assert.equal(result.status, expected, JSON.stringify(options));
    assert.equal(result.head.includes(bootstrap.token), false);
  }
  assert.equal(srv.state.agents.size, 0);
});

test('a registered agent connects, and the service tells waiting, ok and degraded apart', async (t) => {
  const f = await start(t);
  const bootstrap = srv.agentBootstrap(ORIGIN + '/fixture/index.html');
  assert.equal(bootstrap.wsUrl, 'ws://127.0.0.1:' + f.port + '/agent');
  const ws = await openWebSocket(bootstrap.wsUrl, ['gzt-qmx-agent', 'auth.' + bootstrap.token]);
  try {
    assert.equal(ws.protocol, 'gzt-qmx-agent');
    ws.send(JSON.stringify({ type: 'hello', title: 'fixture page title', myUserId: null, versions: { app: '3.17.2', electron: '31.7.6' }, hasCtx: true }));
    await waitFor(() => srv.state.host.connected);
    assert.equal(f.tap.calls.started, 1);
    assert.equal(f.tap.calls.hellos.length, 0, 'an unknown account was written to me.json');
    assert.equal(currentStatus(f).state, 'waiting_login');

    ws.send(JSON.stringify({ type: 'message', msg: { targetId: 'c1', messageUId: 'M0', text: 'before login' } }));
    await waitFor(() => srv.state.stats.receivedWithoutIdentity === 1);
    assert.equal(f.tap.calls.messages.length, 0, 'a message was archived before the user was known');

    ws.send(JSON.stringify({ type: 'hello', myUserId: 'u1', versions: { app: '3.17.2', electron: '31.7.6' }, appLayer: null }));
    await waitFor(() => srv.state.host.myUserId === 'u1');
    assert.equal(f.tap.calls.hellos.length, 1);
    assert.equal(f.tap.calls.hellos[0].myUserId, 'u1');
    assert.equal(Object.prototype.hasOwnProperty.call(f.tap.calls.hellos[0], 'title'), false);
    const ok = currentStatus(f);
    assert.equal(ok.state, 'ok');
    assert.equal(ok.clientVersion, '3.17.2');

    ws.send(JSON.stringify({ type: 'message', msg: { targetId: 'c1', messageUId: 'M1', text: 'fixture text' } }));
    ws.send(JSON.stringify({ type: 'msgstatus', msg: { messageUId: 'M1', hasRead: '1' } }));
    ws.send(JSON.stringify({ type: 'dbg', msg: 'x'.repeat(500) }));
    ws.send(JSON.stringify({ type: 'ping' }));
    ws.send(JSON.stringify({ type: 'unknown', msg: { text: 'never archived' } }));
    await waitFor(() => f.tap.calls.messages.length === 1);
    assert.deepEqual(Object.keys(f.tap.calls.messages[0].msg), ['targetId', 'messageUId', 'text']);
    assert.equal(f.tap.calls.messages[0].meta.myUserId, 'u1');
    assert.equal(srv.state.logs.at(-1).detail.length, 160);

    ws.send(JSON.stringify({ type: 'status', appLayer: false }));
    await waitFor(() => srv.state.host.appLayer === false);
    const degraded = currentStatus(f);
    assert.equal(degraded.state, 'degraded');
    assert.equal(degraded.reason, '部分会话收不到正文');
  } finally {
    await closeWebSocket(ws);
  }
  await waitFor(() => srv.state.host.connected === false);
  assert.equal(srv.state.host.myUserId, null);
  assert.equal(currentStatus(f).state, 'waiting_login');
});

test('the three archive queries go to the agent and come back', async (t) => {
  const f = await start(t);
  const bootstrap = srv.agentBootstrap(ORIGIN + '/fixture/index.html');
  const ws = await openWebSocket(bootstrap.wsUrl, ['gzt-qmx-agent', 'auth.' + bootstrap.token]);
  try {
    ws.send(JSON.stringify({ type: 'hello', myUserId: 'u1' }));
    await waitFor(() => srv.state.host.myUserId === 'u1');
    const asked = [];
    const answer = async (data) => {
      const m = await nextMessage(ws);
      asked.push({ type: m.type, rid: m.rid, count: m.count });
      ws.send(JSON.stringify({ rid: m.rid, data }));
    };
    const pendingContacts = request(f, { path: '/api/archive/contacts-local', token: TOKEN });
    await answer({ ok: true, count: 1, users: [{ userId: 'u2' }] });
    assert.equal((await pendingContacts).status, 200);
    const pendingSnapshot = request(f, { path: '/api/archive/conversations', token: TOKEN });
    await answer({ ok: true, count: 0, convs: [] });
    assert.equal((await pendingSnapshot).status, 200);
    const pendingPage = request(f, { path: '/api/archive/history-page?targetId=c1&conversationType=3&count=500', token: TOKEN });
    await answer({ ok: false, error: 'fixture', messages: [] });
    const page = await pendingPage;
    assert.equal(page.status, 200);
    assert.equal(JSON.parse(page.text).ok, false);
    assert.deepEqual(asked, [{ type: 'archive:contactsLocal', rid: 'r1', count: undefined }, { type: 'archive:convSnapshot', rid: 'r2', count: undefined }, { type: 'archive:historyPage', rid: 'r3', count: 20 }]);
  } finally {
    await closeWebSocket(ws);
  }
  const failed = await request(f, { path: '/api/archive/conversations', token: TOKEN });
  assert.equal(failed.status, 502);
  assert.equal(failed.text.includes('u1'), false);
});

test('restart rotates the per-start credential, keeps the configured one, and stopping closes the listener', async (t) => {
  const f = await start(t);
  const before = srv.agentBootstrap(ORIGIN + '/fixture/index.html').token;
  await srv.stop();
  assert.equal(f.tap.calls.stopped, 1);
  await assert.rejects(request(f, { token: TOKEN }), /ECONNREFUSED/);
  const server = await srv.startServer(srv.state.config, { tap: f.tap, statusIntervalMs: 60000 });
  assert.equal(server.listening, true);
  assert.equal(srv.state.config.token, TOKEN);
  const after = srv.agentBootstrap(ORIGIN + '/fixture/index.html').token;
  assert.match(after, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(after, before);
  const stale = await rawUpgrade(f, { protocols: ['gzt-qmx-agent', 'auth.' + before] });
  await closeRaw(stale);
  assert.equal(stale.status, 401);
  assert.equal((await request(f, { token: TOKEN })).status, 200);
  await srv.stop();
  await assert.rejects(request(f, { token: TOKEN }), /ECONNREFUSED/);
});

test('the status tells a broken start from a login that is still missing', async (t) => {
  const f = await start(t);
  const minutes = (n) => Date.now() + n * 60000;
  const at = (state) => srv.computeStatus(minutes(state));
  srv.state.handshake.status = 'connecting';
  assert.equal(at(2).state, 'waiting_login');
  assert.equal(at(4).reason, status.reasonFor('error_handshake'));
  srv.state.handshake.status = 'connected';
  assert.equal(at(9).state, 'waiting_login');
  assert.equal(at(11).reason, status.reasonFor('error_no_page'));
  srv.state.host.connected = true;
  assert.equal(at(11).state, 'waiting_login');
  srv.state.host.myUserId = 'u1';
  assert.equal(at(11).state, 'ok');
  srv.state.host.appLayer = false;
  assert.equal(at(11).state, 'degraded');
  srv.state.host.appLayer = true;
  assert.equal(at(11).state, 'ok');
  const statusFile = path.join(f.dir, 'archive', 'collector-status.json');
  const before = fs.readFileSync(statusFile, 'utf8');
  for (let i = 0; i < 12; i++) srv.computeStatus(minutes(i));
  assert.equal(fs.readFileSync(statusFile, 'utf8'), before, 'computeStatus wrote a file');
});
