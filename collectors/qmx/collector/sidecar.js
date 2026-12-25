/**
 * Entry point of the capture-only collector:  node sidecar.js --config <path>
 *
 * 1. starts the local service on 127.0.0.1:<port> (see server.js);
 * 2. starts the client with --remote-debugging-pipe and holds the other end of that pipe;
 * 3. speaks the DevTools protocol over the pipe, finds the main window and injects agent.js;
 * 4. injects again when the page loads again, and scans again when no page ever answers.
 *
 * When this process ends, the pipe closes and the client exits by itself; the login stays.
 * The log holds fixed text only: no message text, no names, no page addresses, no credentials.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as srv from './server.js';
import { writeStatus, reasonFor } from './status.js';
import { restrictToOwner } from './provision.js';

const AGENT_PATH = path.join(import.meta.dirname, 'agent.js');
const SENTINEL = '__GZT_QMX_COLLECTOR__';
const MAIN_PAGE = /index\.html/;        // only the main window; preview and sub-windows are left alone
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_DELAYS = {
  fast: [0, 3000, 5000, 8000, 12000, 15000, 20000, 25000, 30000],   // back-off before the first handshake gives up
  attempt: 4000,       // how long one pipe message may take
  slow: 60000,         // retry interval once the first round failed
  hello: 180000,       // no page has answered for this long: scan and inject again
  inject: 1500,        // wait after attaching, for the page to settle
  created: 1500,
  changed: 300,
  load: 800,
};

/** Keeps a log line short and free of long digit runs, which could be account or user identifiers. */
function clean(text) {
  return String(text === undefined || text === null ? '' : text).replace(/\d{6,}/g, '#').slice(0, 160);
}

function createLog(file) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, file + '.1');
  } catch {}
  return (...parts) => {
    const line = new Date().toISOString() + ' ' + parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
    try { console.log(line); } catch {}
    try { fs.appendFileSync(file, line + '\n'); } catch {}
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config' && argv[i + 1] && !argv[i + 1].startsWith('--') && !out.config) out.config = argv[++i];
    else throw new Error('usage: node sidecar.js --config <path> (unknown or bad argument ' + argv[i] + ')');
  }
  if (!out.config) throw new Error('usage: node sidecar.js --config <path>');
  return out;
}

/** The script that is evaluated in the page: the page script itself inside a guard that reports how it went. */
function buildInjection(bootstrap, code) {
  return `(function () {
  if (window.${SENTINEL}) return 'already';
  window.${SENTINEL} = 1;
  try {
    // The page script runs in a function of its own, so that it may return early.
    (function () {
${code}
    })();
  } catch (e) {
    delete window.${SENTINEL};
    return 'agent-error: ' + String((e && e.name) || 'Error') + ': ' + String((e && e.message) || '').slice(0, 80);
  }
  return 'ok';
})()`
    .split('__GZT_QMX_AGENT_WS_URL__').join(JSON.stringify(bootstrap.wsUrl))
    .split('__GZT_QMX_AGENT_TOKEN__').join(JSON.stringify(bootstrap.token));
}

/* ---------------- the DevTools protocol over the pipe (JSON frames separated by NUL) ---------------- */
class CdpPipe {
  constructor(readable, writable) {
    this.r = readable;
    this.w = writable;
    this.idSeq = 0;
    this.pending = new Map();
    this.eventHandler = null;
    this.buffer = '';
    this.destroyed = false;
    if (typeof readable.setEncoding === 'function') readable.setEncoding('utf8');
    this._onData = (chunk) => {
      if (this.destroyed) return;
      this.buffer += typeof chunk === 'string' ? chunk : String(chunk);
      let i;
      while ((i = this.buffer.indexOf('\0')) >= 0) {
        const frame = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        if (!frame.trim()) continue;
        let msg;
        try { msg = JSON.parse(frame); } catch { this.note('a frame from the pipe could not be parsed'); continue; }
        if (msg && msg.id !== undefined && this.pending.has(msg.id)) {
          const done = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          done(msg);
        } else if (this.eventHandler) {
          try { this.eventHandler(msg); } catch { this.note('a frame from the pipe could not be handled'); }
        }
      }
    };
    this._onErr = () => { if (!this.destroyed) this.note('the pipe reported a stream error'); };
    this.note = () => {};
    readable.on('data', this._onData);
    readable.on('error', this._onErr);
    writable.on('error', this._onErr);
  }
  destroy() {
    this.destroyed = true;
    try { this.r.removeListener('data', this._onData); } catch {}
    try { this.r.removeListener('error', this._onErr); } catch {}
    try { this.w.removeListener('error', this._onErr); } catch {}
    for (const [, done] of this.pending) { try { done({ error: { message: 'pipe closed' } }); } catch {} }
    this.pending.clear();
  }
  send(method, params = {}, sessionId, timeoutMs = 5000) {
    return new Promise((resolve) => {
      if (this.destroyed) return resolve({ error: { message: 'pipe closed' } });
      const id = ++this.idSeq;
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ error: { message: 'timeout' } }); }, timeoutMs);
      this.pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
      try {
        this.w.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ error: { message: 'pipe write failed' } });
      }
    });
  }
}

/** bootstrap is what gives the page script its per-start credential (the service, by default). */
function createSidecar({ log = () => {}, agentSource = '', delays = {}, bootstrap = srv.agentBootstrap } = {}) {
  const wait = { ...DEFAULT_DELAYS, ...delays };
  const state = { child: null, cdp: null, sessions: new Map(), injectedTargets: new Set(), targetUrls: new Map() };

  /** Puts the page script into one page. Resolves true when the script is running there. */
  async function injectAgent(sessionId, targetId, url) {
    if (!MAIN_PAGE.test(String(url || ''))) return false;
    if (state.injectedTargets.has(targetId)) return true;
    try {
      const credentials = bootstrap(url);
      const r = await state.cdp.send('Runtime.evaluate', { expression: buildInjection(credentials, agentSource), returnByValue: true }, sessionId);
      const value = r && r.result && r.result.result && r.result.result.value;
      const failed = Boolean(r && r.error) || Boolean(r && r.result && r.result.exceptionDetails)
        || typeof value !== 'string' || (value !== 'ok' && value !== 'already');
      if (failed) {
        log('agent injection failed', { pipeError: Boolean(r && r.error), pageException: Boolean(r && r.result && r.result.exceptionDetails), result: clean(value || typeof value) });
        return false;
      }
      state.sessions.set(targetId, sessionId);
      state.targetUrls.set(targetId, url);
      state.injectedTargets.add(targetId);
      if (value === 'ok') log('agent injected into the main window');
      return true;
    } catch (e) {
      log('agent injection failed', { result: clean(e && e.message) });
      return false;
    }
  }

  async function onCdpEvent(msg) {
    const { method, params, sessionId } = msg || {};
    if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
      const t = params && params.targetInfo;
      if (!t || t.type !== 'page') return;
      state.targetUrls.set(t.targetId, t.url);
      if (method === 'Target.targetInfoChanged' && state.injectedTargets.has(t.targetId)) return;
      try {
        const r = await state.cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
        if (r.error || !r.result) return log('warn', 'a page could not be attached');
        const sid = r.result.sessionId;
        state.sessions.set(t.targetId, sid);
        // Page events tell when the page loads again, as it does after a login
        await state.cdp.send('Page.enable', {}, sid);
        setTimeout(() => injectAgent(sid, t.targetId, t.url), method === 'Target.targetCreated' ? wait.created : wait.changed);
      } catch {
        log('warn', 'a page could not be attached');
      }
    } else if (method === 'Page.loadEventFired' && sessionId) {
      // The page loaded again; its script is gone with the old page
      for (const [targetId, sid] of state.sessions) {
        if (sid === sessionId) {
          state.injectedTargets.delete(targetId);
          setTimeout(() => injectAgent(sid, targetId, state.targetUrls.get(targetId)), wait.load);
          break;
        }
      }
    } else if (method === 'Target.targetDestroyed') {
      const t = params && params.targetInfo;
      if (t) {
        state.injectedTargets.delete(t.targetId);
        state.sessions.delete(t.targetId);
        state.targetUrls.delete(t.targetId);
      }
    }
  }

  /** Attaches to every page that exists now and injects into the main window. */
  async function attachExistingPages(scanAgain) {
    const cdp = state.cdp;
    if (!cdp) return;
    if (scanAgain) state.injectedTargets.clear();
    const found = await cdp.send('Target.getTargets', {});
    for (const t of (found.result && found.result.targetInfos) || []) {
      if (t.type !== 'page') continue;
      try {
        const r = await cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
        if (r.error || !r.result) continue;
        state.sessions.set(t.targetId, r.result.sessionId);
        state.targetUrls.set(t.targetId, t.url);
        await cdp.send('Page.enable', {}, r.result.sessionId);
        setTimeout(() => injectAgent(r.result.sessionId, t.targetId, t.url), wait.inject);
      } catch { log('warn', 'a page could not be attached'); }
    }
  }

  return { state, injectAgent, onCdpEvent, attachExistingPages };
}

/* ---------------- main ---------------- */
async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log || (() => {});
  const exit = deps.exit || ((code) => { process.exit(code); });
  const delays = { ...DEFAULT_DELAYS, ...(deps.delays || {}) };
  const timers = new Set();
  let stopped = false;
  let helloTimer = null;
  const sleep = (ms) => new Promise((resolve) => { const timer = setTimeout(() => { timers.delete(timer); resolve(); }, ms); timers.add(timer); });
  const finish = (code) => {
    if (stopped) return code;
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    if (helloTimer) { clearInterval(helloTimer); helloTimer = null; }
    try { srv.stopSync(); } catch {}   // the listener closes and the tap is flushed before the process ends
    exit(code);
    return code;
  };

  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    log('fatal: ' + e.message);
    return 2;
  }
  let config;
  try {
    config = srv.loadConfig(args.config);
  } catch {
    log('fatal: the config could not be read (usage: node sidecar.js --config <path>)');
    return 1;
  }
  const reportError = (key) => { try { writeStatus(config, 'error', reasonFor(key)); } catch {} };

  let agentSource;
  try {
    agentSource = deps.agentSource !== undefined ? deps.agentSource : fs.readFileSync(AGENT_PATH, 'utf8');
  } catch {
    log('fatal: the page script is missing');
    reportError('error_config');
    return 1;
  }
  if (!config.clientExe || !fs.existsSync(config.clientExe)) {
    log('fatal: the client executable is missing');
    reportError('error_client');
    return 1;
  }

  // 1. the local service. If it cannot listen, nothing else is started.
  try {
    await srv.startServer(config, {
      restrict: deps.restrict || ((dir) => restrictToOwner(dir, { inherit: true })),
      onLog: (kind, detail) => log('service ' + kind + ': ' + detail),
    });
  } catch (e) {
    const key = e && (e.code === 'EADDRINUSE' || e.code === 'EACCES') ? 'error_port' : 'error';
    log('fatal: the local service could not listen' + (e && e.code ? ' (' + e.code + ')' : ''));
    reportError(key);
    return 1;
  }

  // 2. the client, with this process holding the two pipe ends
  const sidecar = createSidecar({ log, agentSource, delays });
  let child;
  try {
    child = (deps.spawn || spawn)(config.clientExe, ['--remote-debugging-pipe'], {
      cwd: path.dirname(config.clientExe),
      // [stdin, stdout, stderr, pipe the client reads from, pipe the client writes to]
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
      detached: false,
    });
  } catch (e) {
    log('fatal: the client could not be started: ' + clean(e && e.message));
    reportError('error_spawn');
    srv.stopSync();
    return 1;
  }
  sidecar.state.child = child;
  log('client started with the debugging pipe');

  let stderrMentions = 0;
  try { if (child.stderr && child.stderr.setEncoding) child.stderr.setEncoding('utf8'); } catch {}
  if (child.stderr && child.stderr.on) child.stderr.on('data', (d) => { if (/remote|debug|NODE_OPTION/i.test(String(d))) stderrMentions++; });

  const ended = new Promise((resolve) => {
    child.on('exit', (code) => {
      log('client exited, code ' + code);
      if (stderrMentions) log('the client wrote ' + stderrMentions + ' line(s) about the debugging switch to stderr');
      resolve(finish(0));
    });
    child.on('error', (e) => {
      log('fatal: client process error: ' + clean((e && e.code) || (e && e.message)));
      reportError('error_spawn');
      resolve(finish(1));
    });
  });

  // 3. and 4. run alongside; they stop by themselves once the client has exited
  (async () => {
    try {
      const pipes = new CdpPipe(child.stdio[4], child.stdio[3]);   // the client reads fd3 and writes fd4
      pipes.note = (text) => log('warn', text);
      sidecar.state.cdp = pipes;
      pipes.eventHandler = sidecar.onCdpEvent;
      srv.state.handshake = { status: 'connecting', attempts: 0, lastAttemptAt: 0, connectedAt: 0, note: 'back-off' };
      const attempt = async (pipe) => {
        srv.state.handshake.attempts++;
        srv.state.handshake.lastAttemptAt = Date.now();
        return pipe.send('Browser.getVersion', {}, undefined, delays.attempt);
      };
      let version = { error: { message: 'not started' } };
      for (let i = 0; i < delays.fast.length && !stopped; i++) {
        if (delays.fast[i] > 0) await sleep(delays.fast[i]);
        if (stopped) return;
        version = await attempt(pipes);
        if (!version.error) break;
        log('pipe handshake attempt ' + (i + 1) + ' of ' + delays.fast.length + ' failed');
      }
      if (version.error && !stopped) {
        // One try with the two pipe ends the other way round
        srv.state.handshake.note = 'trying the pipe the other way round once';
        const swapped = new CdpPipe(child.stdio[3], child.stdio[4]);
        swapped.note = (text) => log('warn', text);
        const other = await swapped.send('Browser.getVersion', {}, undefined, delays.attempt);
        if (!other.error) {
          pipes.destroy();
          sidecar.state.cdp = swapped;
          swapped.eventHandler = sidecar.onCdpEvent;
          version = other;
        } else {
          swapped.destroy();
        }
      }
      while (version.error && !stopped) {
        srv.state.handshake.status = 'retrying';
        srv.state.handshake.note = 'retrying slowly';
        srv.log('warn', 'the debugging pipe is not answering; retrying every minute');
        await sleep(delays.slow);
        if (stopped) return;
        version = await attempt(sidecar.state.cdp);
      }
      if (stopped) return;
      srv.state.handshake.status = 'connected';
      srv.state.handshake.connectedAt = Date.now();
      srv.state.handshake.note = (version.result && version.result.product) || 'ok';
      log('pipe handshake ok after ' + srv.state.handshake.attempts + ' attempt(s)');

      await sidecar.state.cdp.send('Target.setDiscoverTargets', { discover: true });
      await sidecar.attachExistingPages(false);
      // Until a page answers, scan and inject again now and then
      helloTimer = setInterval(() => {
        if (stopped || srv.state.host.connected) return;
        log('no page has answered yet; scanning and injecting again');
        sidecar.attachExistingPages(true);
      }, delays.hello);
      if (helloTimer.unref) helloTimer.unref();
    } catch (e) {
      log('error: ' + clean(e && e.message));
    }
  })();

  return ended;
}

/** True when this file is what Node was started with: the launcher or a person runs it by path. */
function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  const started = path.resolve(entry);
  const here = import.meta.filename;
  return process.platform === "win32" ? started.toLowerCase() === here.toLowerCase() : started === here;
}

if (isEntryPoint()) {
  main().then((code) => { process.exitCode = code; }, () => { process.exitCode = 1; });
}

export { parseArgs, buildInjection, createLog, createSidecar, main, CdpPipe, clean, AGENT_PATH };
