import path from 'node:path';
import { loadConfig } from '../../src/server/config.js';
import { buildApp } from '../../src/server/app.js';
import { createAccessVerifier } from '../../src/server/auth/access-jwt.js';
import { createLoginGate } from '../../src/server/auth/login.js';
import { hashPassword } from '../../src/server/auth/password.js';
import { migrated } from '../helpers.js';

export const LOCAL = { host: '127.0.0.1:17800' };
export const PASSPHRASE = 'correct horse battery staple';
const silent = { info() {}, warn() {}, error() {} };

/**
 * `channels` gives what the system page shows of each channel's sync; a test that names none has none.
 * `openInExplorer` takes the place of the one that opens a window on this computer: a test never opens one.
 * `hub` is the hub of events the stream of events is served from; `runSync` is what "sync now" asks for. Without them both addresses say 503.
 * `externalImages` takes the place of the proxy of the outside pictures of mail, which otherwise asks real names: a test gives one that finds them on this machine.
 * `models` is the list of the models and the chain that asks them (the page keeps the one); without it the addresses of the models say 503, and the usage is read from the key alone.
 * `ask` is the engine of the asking page; without it its six addresses say 503.
 * `logger` takes the place of the silent one, for a test that reads what was said.
 */
export async function boot(t, { now = () => Date.now(), configOverrides = {}, access, staticDir, db = migrated(), channels, openInExplorer, hub, runSync, engine, reminders, externalImages, models, ask, logger = silent } = {}) {
  const loaded = loadConfig(path.resolve('data/tmp/test/cfg-app'), { now });
  const config = {
    ...loaded,
    ...configOverrides,
    // Mail is off in every test unless that test explicitly switches it on; no default configuration may touch the network.
    mail: { ...loaded.mail, ...configOverrides.mail, enabled: configOverrides.mail?.enabled ?? false },
  };
  // No test reads the owner's archives (as `configFor` in helpers/live.js does): a channel points at no archive unless a test names one.
  for (const channel of ['wecom', 'qmx']) if (config[channel] !== undefined) config[channel] = { ...config[channel], archivePath: path.join(config.rootDir, 'no-archive', `${channel}.db`) };
  const app = await buildApp({
    config, db, logger, staticDir, channels, openInExplorer, hub, runSync, engine, reminders, externalImages, models, asking: ask,
    access: access ?? createAccessVerifier({ enabled: false, teamDomain: '', aud: '', email: '', jwks: { keys: [] } }),
    loginGate: createLoginGate({ now }), now,
    runtime: { version: '0.0.0-test', startedAt: 0, memwatch: () => 'ok' },
  });
  t.after(() => app.close());
  return { app, db, config };
}

export function setTestPassphrase(db, passphrase = PASSPHRASE) {
  const { salt, hash, n } = hashPassword(passphrase);
  db.prepare('insert or replace into account (id, salt, hash, scrypt_n, updated_at) values (1, ?, ?, ?, ?)').run(salt, hash, n, Date.now());
}

/** 像浏览器一样带着 cookie 罐发请求；post 之前先取一次 CSRF 令牌。 */
export function client(app, headers = LOCAL) {
  const jar = new Map();
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  async function send(method, url, payload, extra = {}) {
    const res = await app.inject({ method, url, payload, headers: { ...headers, cookie: cookie(), ...extra } });
    for (const c of res.cookies) jar.set(c.name, c.value);
    return res;
  }
  /** A request that changes something: JSON, the header of the workbench, and the token taken first. */
  async function write(method, url, body, extra = {}) {
    const s = await send('GET', '/api/auth/session', undefined, extra);
    return send(method, url, JSON.stringify(body ?? {}), { 'content-type': 'application/json', 'x-gzt': '1', 'x-csrf-token': s.json().csrfToken, ...extra });
  }
  const post = (url, body, extra) => write('POST', url, body, extra);
  return {
    send,
    post,
    patch: (url, body, extra) => write('PATCH', url, body, extra),
    del: (url, extra) => write('DELETE', url, {}, extra),
    get: (url, extra) => send('GET', url, undefined, extra),
    cookie,
  };
}
