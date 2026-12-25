// The entry point against stand-ins: a fake debugging pipe, a fake client process, a free port.
import test from 'node:test';
import assert from 'node:assert/strict';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import vm from 'node:vm';
import { PassThrough } from 'node:stream';
import { tmpDir, freePort } from './helpers.js';

import * as sidecar from '../collector/sidecar.js';
import * as srv from '../collector/server.js';
import * as status from '../collector/status.js';

const TOKEN = 'S'.repeat(43);
const WS_URL = 'ws://127.0.0.1:1/agent';
const CDP_SECRET = 'fixture-cdp-error-must-not-be-logged';
const EXCEPTION_SECRET = 'fixture-exception-text-must-not-be-logged';
const SOURCE_SECRET = 'fixture-injected-source-must-not-be-logged';
const BOOTSTRAP = { token: TOKEN, wsUrl: WS_URL };
const SECRET_TEXTS = [TOKEN, CDP_SECRET, EXCEPTION_SECRET, SOURCE_SECRET];

const AGENT_SOURCE = '/* ' + SOURCE_SECRET + ' */ window.__fixture = { url: __GZT_QMX_AGENT_WS_URL__, token: __GZT_QMX_AGENT_TOKEN__ };';

function page(extra = '') {
  const context = { window: {} };
  vm.createContext(context);
  const run = (expression) => {
    const value = vm.runInContext(expression, context);
    return { value, context };
  };
  return { context, run, extra };
}


async function waitFor(predicate, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(predicate(), 'condition was not reached in time');
}

/** A stand-in for the client process that answers the debugging pipe like Chromium does. */
function fakeClient(options = {}) {
  const child = new EventEmitter();
  const frames = [];
  const evaluations = [];
  child.stderr = new PassThrough();
  const send = (msg) => child.stdio[4].write(JSON.stringify(msg) + '\0');
  const handle = (msg) => {
    frames.push(msg.method);
    if (options.silent) return;
    if (msg.method === 'Browser.getVersion') return send({ id: msg.id, result: { product: 'Chrome/126.0' } });
    if (msg.method === 'Target.getTargets') {
      return send({ id: msg.id, result: { targetInfos: [
        { type: 'page', targetId: 'T1', url: 'file:///fixture/index.html' },
        { type: 'page', targetId: 'T2', url: 'file:///fixture/preview.html' },
      ] } });
    }
    if (msg.method === 'Target.attachToTarget') return send({ id: msg.id, result: { sessionId: 'S-' + msg.params.targetId } });
    if (msg.method === 'Runtime.evaluate') {
      evaluations.push({ sessionId: msg.sessionId, expression: msg.params.expression });
      return send({ id: msg.id, result: { result: { value: options.evaluateValue === undefined ? 'ok' : options.evaluateValue } } });
    }
    return send({ id: msg.id, result: {} });
  };
  const fromSidecar = new PassThrough();   // what the collector writes into the pipe (duplex, like a real pipe end)
  fromSidecar.on('data', (chunk) => { for (const frame of chunk.toString().split('\0').filter(Boolean)) handle(JSON.parse(frame)); });
  child.stdio = [null, null, child.stderr, fromSidecar, new PassThrough()];
  return { child, frames, evaluations };
}

function harness(source) {
  const lines = [];
  const calls = [];
  let reply = { result: { result: { value: 'ok' } } };
  const sc = sidecar.createSidecar({ log: (...parts) => lines.push(parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')), agentSource: source, delays: { inject: 1, load: 1, created: 1, changed: 1 }, bootstrap: () => BOOTSTRAP });
  sc.state.cdp = { async send(method, params, sessionId) { calls.push({ method, params, sessionId }); return typeof reply === 'function' ? reply(method, params) : reply; } };
  return { sc, lines, calls, reply: (r) => { reply = r; } };
}

async function env(t, options = {}) {
  const dir = tmpDir('sidecar');
  const port = await freePort();
  const clientExe = path.join(dir, options.exeIn ? options.exeIn : 'client', 'client.exe');
  if (!options.exeMissing) { fs.mkdirSync(path.dirname(clientExe), { recursive: true }); fs.writeFileSync(clientExe, 'fixture', 'utf8'); }
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ clientExe, port, tapDir: path.join(dir, 'tap'), archiveDir: path.join(dir, 'archive'), token: TOKEN }), 'utf8');
  const lines = [];
  const spawned = [];
  const exits = [];
  let client = null;
  const deps = {
    log: (...parts) => lines.push(parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')),
    restrict: () => {},
    exit: (code) => { exits.push(code); },
    delays: { fast: [0], attempt: 15, slow: 15, hello: 30, inject: 5, load: 5 },
    spawn: (file, args, spawnOptions) => { spawned.push({ file, args, spawnOptions }); client = fakeClient(options.client); return client.child; },
  };
  t.after(async () => { await srv.stop(); });
  return { dir, port, clientExe, configPath, lines, spawned, exits, deps, client: () => client, statusFile: path.join(dir, 'archive', 'collector-status.json') };
}

async function runMain(e, configPath = e.configPath) {
  const code = await sidecar.main(['--config', configPath], e.deps);
  return code;
}

test('the injection wrapper starts the page script once, and reports a script that throws instead of a success', () => {
  const expression = sidecar.buildInjection(BOOTSTRAP, AGENT_SOURCE);
  const first = page();
  assert.equal(first.run(expression).value, 'ok');
  assert.equal(first.context.window.__fixture.url, WS_URL);
  assert.equal(first.context.window.__fixture.token, TOKEN);
  assert.equal(first.run(expression).value, 'already');

  const throwing = page();
  const failed = throwing.run(sidecar.buildInjection(BOOTSTRAP, 'throw new TypeError("' + EXCEPTION_SECRET + '");'));
  assert.match(failed.value, /^agent-error: TypeError: /);
  assert.equal(vm.runInContext('window.__GZT_QMX_COLLECTOR__', throwing.context), undefined, 'the mark was left behind, so no retry would be possible');
  // the mark was removed, so a later injection into the same page is possible
  assert.equal(throwing.run(sidecar.buildInjection(BOOTSTRAP, "'retry works'")).value, 'ok');

  const returning = page();
  assert.equal(returning.run(sidecar.buildInjection(BOOTSTRAP, 'return;')).value, 'ok');
});

test('injection counts as done only after a clean ok, and the log carries no secret', async (t) => {
  const failures = [
    ['CDP error', { error: { message: CDP_SECRET }, result: { result: { value: 'ok' } } }, false],
    ['CDP exception', { result: { result: { value: 'ok' }, exceptionDetails: { text: EXCEPTION_SECRET } } }, false],
    ['unexpected value', { result: { result: { value: 17 } } }, false],
    ['agent threw', { result: { result: { value: 'agent-error: TypeError: fixture' } } }, false],
  ];
  for (const [name, reply, injected] of failures) {
    await t.test(name, async () => {
      const h = harness(AGENT_SOURCE);
      h.reply(reply);
      assert.equal(await h.sc.injectAgent('S1', 'T1', 'file:///fixture/index.html'), injected);
      assert.equal(h.sc.state.injectedTargets.has('T1'), injected);
      assert.match(h.lines.join('\n'), /agent injection failed/);
      assert.equal(h.lines.join('\n').includes('agent injected'), false);
      for (const secret of SECRET_TEXTS) assert.equal(h.lines.join('\n').includes(secret), false);
      assert.deepEqual(Object.keys(h.calls[0].params).sort(), ['expression', 'returnByValue'], 'the credential travelled outside the page script');
    });
  }
  const ok = harness(AGENT_SOURCE);
  assert.equal(await ok.sc.injectAgent('S1', 'T1', 'file:///fixture/index.html'), true);
  assert.equal(ok.sc.state.injectedTargets.has('T1'), true);
  assert.match(ok.lines.join('\n'), /agent injected/);
  assert.deepEqual(ok.calls.map((c) => c.method), ['Runtime.evaluate']);
  assert.equal(ok.calls[0].sessionId, 'S1');
  assert.ok(ok.calls[0].params.expression.includes(JSON.stringify(TOKEN)), 'the page script did not receive its credential');
  await ok.sc.injectAgent('S1', 'T1', 'file:///fixture/index.html');
  assert.equal(ok.calls.length, 1, 'the same page was injected twice');
  for (const secret of SECRET_TEXTS) assert.equal(ok.lines.join('\n').includes(secret), false);
  assert.equal(ok.lines.join('\n').includes('file:///fixture'), false, 'the page address was logged');

  const other = harness(AGENT_SOURCE);
  await other.sc.injectAgent('S2', 'T2', 'file:///fixture/preview.html');
  assert.deepEqual(other.calls, [], 'a window that is not the main one was touched');
});

test('a page that loads again is injected again, and a closed page is forgotten', async () => {
  const h = harness(AGENT_SOURCE);
  await h.sc.injectAgent('S1', 'T1', 'file:///fixture/index.html');
  await h.sc.onCdpEvent({ method: 'Page.loadEventFired', sessionId: 'S1' });
  await waitFor(() => h.calls.length === 2);
  assert.equal(h.calls.length, 2, 'the page was injected more than once');
  assert.equal(h.sc.state.injectedTargets.has('T1'), true);
  await h.sc.onCdpEvent({ method: 'Target.targetDestroyed', params: { targetInfo: { targetId: 'T1' } } });
  assert.equal(h.sc.state.injectedTargets.has('T1'), false);
  assert.equal(h.sc.state.sessions.has('T1'), false);
});

test('main: the client is started with the debugging pipe, the page is injected, the exit is clean', async (t) => {
  const e = await env(t);
  e.deps.delays.hello = 60000;   // keep the re-scan out of this test
  const code = runMain(e);
  await waitFor(() => e.client() && e.client().evaluations.length === 1);
  assert.equal(e.spawned.length, 1);
  assert.equal(e.spawned[0].file, e.clientExe);
  assert.deepEqual(e.spawned[0].args, ['--remote-debugging-pipe']);
  assert.deepEqual(e.spawned[0].spawnOptions.stdio, ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']);
  assert.equal(e.spawned[0].spawnOptions.detached, false);
  assert.equal(e.spawned[0].spawnOptions.cwd, path.dirname(e.clientExe));
  assert.ok(e.client().child.listenerCount('error') >= 1, 'the client process has no error listener');
  assert.equal(srv.state.handshake.status, 'connected');
  assert.equal(srv.state.config.port, e.port);
  assert.ok(e.client().evaluations[0].expression.includes('ws://127.0.0.1:' + e.port + '/agent'));
  assert.ok(e.client().evaluations.every((item) => item.sessionId === 'S-T1'), 'a window other than the main one was injected');
  assert.ok(e.client().frames.includes('Page.enable'), 'page load events are not subscribed');
  assert.equal(e.client().frames.includes('Network.enable'), false);
  assert.equal(e.client().frames.includes('Input.insertText'), false);
  const statusNow = status.readStatus({ archiveDir: path.join(e.dir, 'archive') });
  assert.equal(statusNow.state, 'waiting_login');
  const log = e.lines.join('\n');
  assert.match(log, /agent injected into the main window/);
  assert.match(log, /client started with the debugging pipe/);
  for (const secret of SECRET_TEXTS) assert.equal(log.includes(secret), false);

  e.client().child.emit('exit', 0);
  await waitFor(() => e.exits.length === 1);
  assert.deepEqual(e.exits, [0]);
  assert.equal(await code, 0);
  await new Promise((r) => setTimeout(r, 50));
  await assert.rejects(new Promise((resolve, reject) => {
    const socket = net.connect(e.port, '127.0.0.1');
    socket.on('connect', () => { socket.destroy(); resolve(); });
    socket.on('error', reject);
  }));
});

test('main: what is missing or broken is reported in the status file, and nothing half-started is left', async (t) => {
  const missing = await env(t, { exeMissing: true });
  assert.equal(await runMain(missing), 1);
  assert.equal(missing.spawned.length, 0);
  assert.equal(status.readStatus({ archiveDir: path.join(missing.dir, 'archive') }).reason, status.reasonFor('error_client'));

  const taken = await env(t);
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(taken.port, '127.0.0.1', resolve));
  try {
    assert.equal(await runMain(taken), 1);
    assert.equal(taken.spawned.length, 0, 'the client was started although the service could not listen');
    const portStatus = status.readStatus({ archiveDir: path.join(taken.dir, 'archive') });
    assert.equal(portStatus.state, 'error');
    assert.equal(portStatus.reason, status.reasonFor('error_port'));
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }

  const broken = await env(t, { exeMissing: true });
  const noConfig = await sidecar.main([], broken.deps);
  assert.equal(noConfig, 2);
  assert.equal(await sidecar.main(['--config', path.join(broken.dir, 'nowhere.json')], broken.deps), 1);
  assert.equal(broken.spawned.length, 0);

  const failing = await env(t);
  const spawnError = failing.deps.spawn;
  failing.deps.spawn = (...args) => { const child = spawnError(...args); setImmediate(() => child.emit('error', new Error('fixture spawn failure'))); return child; };
  assert.equal(await runMain(failing), 1);
  assert.equal(status.readStatus({ archiveDir: path.join(failing.dir, 'archive') }).reason, status.reasonFor('error_spawn'));
});

test('main: while the pipe stays silent the handshake keeps retrying and the status stays truthful', async (t) => {
  const e = await env(t, { client: { silent: true } });
  const code = runMain(e);
  await waitFor(() => srv.state.handshake.attempts >= 4, 8000);
  assert.ok(e.client().frames.filter((m) => m === 'Browser.getVersion').length >= 3);
  assert.equal(srv.state.handshake.status, 'retrying');
  assert.equal(e.client().evaluations.length, 0);
  srv.state.startedAt -= 4 * 60000;
  assert.equal(srv.computeStatus().reason, status.reasonFor('error_handshake'));
  e.client().child.emit('exit', 1);
  await waitFor(() => e.exits.length === 1);
  assert.equal(await code, 0);
});

test('main: when no page answers, the pages are scanned and injected again', async (t) => {
  const e = await env(t);
  const code = runMain(e);
  await waitFor(() => e.client() && e.client().evaluations.length >= 3, 8000);
  assert.ok(e.client().frames.filter((m) => m === 'Target.getTargets').length >= 2);
  assert.ok(e.client().evaluations.every((item) => item.sessionId === 'S-T1'));
  e.client().child.emit('exit', 0);
  await waitFor(() => e.exits.length === 1);
  assert.equal(await code, 0);
});

test('the command line is --config <path> and nothing else', () => {
  assert.deepEqual(sidecar.parseArgs(['--config', 'c.json']), { config: 'c.json' });
  assert.throws(() => sidecar.parseArgs([]), /--config/);
  assert.throws(() => sidecar.parseArgs(['--config']), /--config/);
  assert.throws(() => sidecar.parseArgs(['--config', 'a', '--config', 'b']), /--config/);
  assert.throws(() => sidecar.parseArgs(['--port', '1']), /unknown/);
});

test('the log of the collector is a plain text file that starts anew when it has grown', () => {
  const file = path.join(tmpDir('sidecar-log'), 'nested', 'collector.log');
  const log = sidecar.createLog(file);
  log('first line', { a: 1 });
  log('second line');
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z first line {"a":1}\n\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z second line\n$/);
  fs.writeFileSync(file + '.1', 'older', 'utf8');
  fs.appendFileSync(file, 'x'.repeat(2 * 1024 * 1024), 'utf8');
  const original = console.log;
  console.log = () => {};   // the log helper also mirrors to the console
  try {
    sidecar.createLog(file)('after rotation');
  } finally {
    console.log = original;
  }
  assert.equal(fs.readFileSync(file, 'utf8').split(' ').slice(1).join(' ').trim(), 'after rotation');
  assert.ok(fs.statSync(file + '.1').size > 2 * 1024 * 1024);
  assert.equal(sidecar.clean('account 10010101 and ' + 'y'.repeat(300)).length, 160);
  assert.equal(sidecar.clean('account 10010101').includes('10010101'), false);
});
