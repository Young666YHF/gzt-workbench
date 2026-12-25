import test from 'node:test';
import assert from 'node:assert/strict';
import * as jose from 'jose';
import { createAccessVerifier } from '../../src/server/auth/access-jwt.js';
import { createSession, hashToken } from '../../src/server/auth/session.js';
import { LOCAL, PASSPHRASE, boot, client, setTestPassphrase } from '../helpers/app.js';

test('health answers 200 without a session, and 503 when the database is gone', async (t) => {
  const { app, db } = await boot(t);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/health', headers: LOCAL })).json(), { ok: true });
  db.close();
  const res = await app.inject({ method: 'GET', url: '/api/health', headers: LOCAL });
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.json(), { ok: false });
});

test('every API route other than health, session and login refuses a request without a session', async (t) => {
  const { app } = await boot(t);
  for (const [method, url] of [['GET', '/api/system/status'], ['GET', '/api/system/audit'], ['POST', '/api/auth/logout'], ['POST', '/api/auth/revoke-all']]) {
    assert.equal((await app.inject({ method, url, headers: LOCAL })).statusCode, 401, url);
  }
});

test('a Host that is not exactly 127.0.0.1:17800 is remote, and remote is refused while the public entrance is off', async (t) => {
  const { app } = await boot(t);
  for (const host of ['127.0.0.1', '127.0.0.1:80', 'localhost:17800', 'workbench.example', '[::1]:17800']) {
    const res = await app.inject({ method: 'GET', url: '/api/auth/session', headers: { host } });
    assert.equal(res.statusCode, 403, host);
    assert.equal(res.json().error, 'remote access disabled', host);
  }
  assert.equal((await app.inject({ method: 'GET', url: '/api/health', headers: { host: 'workbench.example' } })).statusCode, 200);
});

test('forged CF-Connecting-IP or X-Forwarded-For headers change nothing for a local request', async (t) => {
  const { app } = await boot(t);
  const res = await app.inject({ method: 'GET', url: '/api/auth/session', headers: { ...LOCAL, 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '198.51.100.7' } });
  assert.equal(res.statusCode, 200);
});

test('state-changing requests need JSON, the X-Gzt header and a CSRF token', async (t) => {
  const { app } = await boot(t);
  const c = client(app);
  const noHeader = await c.post('/api/auth/login', { passphrase: 'x'.repeat(16) }, { 'x-gzt': '' });
  assert.equal(noHeader.statusCode, 403);
  assert.equal(noHeader.json().error, 'x-gzt header missing');
  const noCsrf = await c.post('/api/auth/login', { passphrase: 'x'.repeat(16) }, { 'x-csrf-token': '' });
  assert.equal(noCsrf.statusCode, 403);
  assert.equal(noCsrf.json().error, 'csrf');
  const form = await c.post('/api/auth/login', { passphrase: 'x'.repeat(16) }, { 'content-type': 'application/x-www-form-urlencoded' });
  assert.equal(form.statusCode, 415);
});

test('login with the right passphrase sets a locked-down cookie and opens the system routes', async (t) => {
  let now = 1_700_000_000_000;
  const { app, db } = await boot(t, { now: () => now });
  setTestPassphrase(db);
  const c = client(app);
  assert.equal((await c.post('/api/auth/login', { passphrase: 'wrong passphrase xx' })).statusCode, 401);
  now += 1000;
  const ok = await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'edge' });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().authenticated, true);
  const set = ok.cookies.find((c2) => c2.name === '__Host-gzt');
  assert.equal(set.secure, true);
  assert.equal(set.httpOnly, true);
  assert.equal(set.sameSite, 'Lax');
  assert.equal(set.path, '/');
  assert.equal(set.domain, undefined);
  const status = await c.get('/api/system/status');
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().version, '0.0.0-test');
  assert.deepEqual(status.json().entrance, { publicEnabled: false, maintenanceUntil: null });
  assert.deepEqual(status.json().account, { hasPassword: true });
  const audit = await c.get('/api/system/audit');
  assert.deepEqual(audit.json().entries.map((e) => e.action).slice(0, 2), ['login.ok', 'login.fail']);
  assert.equal((await c.post('/api/auth/revoke-all', {})).statusCode, 200);
  assert.equal((await c.get('/api/system/status')).statusCode, 401);
});

test('a sign-in removes the sessions that expired before it; a refused request removes nothing', async (t) => {
  let now = 1_700_000_000_000;
  const { app, db } = await boot(t, { now: () => now });
  setTestPassphrase(db);
  const gone = createSession(db, { ttlMs: 1000, via: 'local', now: now - 5000 });
  const rows = () => db.prepare('SELECT token_hash FROM sessions').all().map((row) => row.token_hash);
  // Someone without a session cannot make the workbench write to its database.
  assert.equal((await client(app).get('/api/system/status')).statusCode, 401);
  assert.deepEqual(rows(), [hashToken(gone.token)]);
  now += 1000;
  assert.equal((await client(app).post('/api/auth/login', { passphrase: PASSPHRASE })).statusCode, 200);
  assert.equal(rows().length, 1);
  assert.ok(!rows().includes(hashToken(gone.token)));
});

test('a passphrase given with whitespace at either end is taken as the passphrase itself', async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  // The hidden prompt keeps a passphrase without its ends; the sign-in page reads it the same way.
  const res = await client(app).post('/api/auth/login', { passphrase: ` \t${PASSPHRASE} \n` });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().authenticated, true);
});

test('logout ends the session', async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  assert.equal((await c.post('/api/auth/logout', {})).statusCode, 200);
  assert.equal((await c.get('/api/system/status')).statusCode, 401);
});

test('wrong passphrases feed one fixed delay bucket, whatever headers the client sends', async (t) => {
  let now = 0;
  const { app, db } = await boot(t, { now: () => now });
  setTestPassphrase(db);
  for (const wait of [1000, 2000]) {
    const res = await client(app).post('/api/auth/login', { passphrase: 'nope'.padEnd(16, 'x') }, { 'cf-connecting-ip': `203.0.113.${wait}`, 'x-forwarded-for': `198.51.100.${wait}` });
    assert.equal(res.statusCode, 401);
    now += wait;
  }
  assert.equal((await client(app).post('/api/auth/login', { passphrase: 'nope'.padEnd(16, 'x') }, { 'cf-connecting-ip': '203.0.113.4' })).statusCode, 401);
  now += 3000;
  const blocked = await client(app).post('/api/auth/login', { passphrase: PASSPHRASE }, { 'cf-connecting-ip': '203.0.113.5' });
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.json().retryAfterSec, 1);
});

test('the global limit is 300 requests per minute per address, and the 301st gets the planned answer', async (t) => {
  const { app } = await boot(t);
  let last;
  for (let i = 0; i < 301; i += 1) last = await app.inject({ method: 'GET', url: '/api/auth/session', headers: LOCAL });
  assert.equal(last.statusCode, 429);
  assert.equal(last.headers['content-type'], 'application/json; charset=utf-8');
  // One error code like every other refusal, and the wait in a form a page can count down from.
  const { retryAfterSec, ...rest } = last.json();
  assert.deepEqual(rest, { error: 'rate limited' });
  assert.ok(Number.isInteger(retryAfterSec) && retryAfterSec > 0 && retryAfterSec <= 60, `retryAfterSec ${retryAfterSec}`);
  assert.equal(Number(last.headers['retry-after']), retryAfterSec);
  assert.equal(last.headers['cache-control'], 'no-store');
});

// The limit is global: a request that is going to be refused anyway is still a
// request. The limiter has to come before the checks that refuse, not after.

test('a request refused for want of a session is counted against the global limit, like any other', async (t) => {
  const { app } = await boot(t);
  let last;
  for (let i = 0; i < 300; i += 1) last = await app.inject({ method: 'GET', url: '/api/system/status', headers: LOCAL });
  assert.equal(last.statusCode, 401);
  assert.equal(last.headers['x-ratelimit-remaining'], '0');
  last = await app.inject({ method: 'GET', url: '/api/system/status', headers: LOCAL });
  assert.equal(last.statusCode, 429);
  assert.equal(last.json().error, 'rate limited');
  // It is still the limit speaking when the address is one no route answers.
  last = await app.inject({ method: 'GET', url: '/api/nope', headers: LOCAL });
  assert.equal(last.statusCode, 429);
  last = await app.inject({ method: 'GET', url: '/nowhere', headers: LOCAL });
  assert.equal(last.statusCode, 429);
});

test('a request the workbench refuses for its headers is counted too', async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  const c = client(app);
  assert.equal((await c.post('/api/auth/login', { passphrase: PASSPHRASE })).statusCode, 200);
  // A state-changing call without the X-Gzt header is refused by the header check.
  assert.equal((await c.send('POST', '/api/auth/logout', '{}', { 'content-type': 'application/json' })).statusCode, 403);
  for (let i = 0; i < 299; i += 1) await c.send('POST', '/api/auth/logout', '{}', { 'content-type': 'application/json' });
  const last = await c.send('POST', '/api/auth/logout', '{}', { 'content-type': 'application/json' });
  assert.equal(last.statusCode, 429);
});

test('what asks for a page is answered with a sentence when it runs into the limit; what asks for an answer, with the error code', async (t) => {
  const { app } = await boot(t);
  for (let i = 0; i < 300; i += 1) await app.inject({ method: 'GET', url: '/api/auth/session', headers: LOCAL });
  const page = await app.inject({ method: 'GET', url: '/system', headers: { ...LOCAL, accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
  assert.equal(page.statusCode, 429);
  assert.equal(page.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(page.headers.vary, 'accept');
  assert.equal(page.headers['cache-control'], 'no-store');
  // The sentence names the wait, and it is the one in the header, in seconds.
  const waitSeconds = Number(page.headers['retry-after']);
  assert.ok(Number.isInteger(waitSeconds) && waitSeconds >= 1 && waitSeconds <= 60, `retry-after: ${page.headers['retry-after']}`);
  assert.equal(page.body, `请求太频繁：短时间内请求次数太多，${waitSeconds} 秒后再试。`);
  const nowhere = await app.inject({ method: 'GET', url: '/nowhere', headers: { ...LOCAL, accept: 'text/html' } });
  assert.equal(nowhere.statusCode, 429);
  assert.match(nowhere.body, /^请求太频繁：短时间内请求次数太多，\d+ 秒后再试。$/);
  const call = await app.inject({ method: 'GET', url: '/api/auth/session', headers: LOCAL });
  assert.equal(call.statusCode, 429);
  assert.equal(call.json().error, 'rate limited');
  assert.equal(String(call.json().retryAfterSec), call.headers['retry-after']);
  assert.equal(call.headers.vary, 'accept');
  assert.equal(call.headers['cache-control'], 'no-store');
  // An address no route answers, asked for as anything but a page: the same shape.
  const plain = await app.inject({ method: 'GET', url: '/nowhere', headers: LOCAL });
  assert.equal(plain.statusCode, 429);
  assert.deepEqual(plain.json(), { error: 'rate limited', retryAfterSec: Number(plain.headers['retry-after']) });
  assert.equal(plain.headers['cache-control'], 'no-store');
});

test('the limit of one who comes from elsewhere is not the limit of the one at this desk', async (t) => {
  // Through the tunnel every request arrives from this machine's own address: the address alone would put them all in one bucket.
  const { app } = await boot(t, { configOverrides: { publicEntrance: { enabled: true, teamDomain: 'https://team.example.com', aud: 'gzt', email: 'me@example.com' } } });
  const elsewhere = { host: 'workbench.example' };
  for (let i = 0; i < 300; i += 1) await app.inject({ method: 'GET', url: '/api/health', headers: elsewhere });
  assert.equal((await app.inject({ method: 'GET', url: '/api/health', headers: elsewhere })).statusCode, 429);
  // The one at the desk still gets everything, the health check included.
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/session', headers: LOCAL })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/health', headers: LOCAL })).statusCode, 200);
});

test('responses carry the security headers and are never cached', async (t) => {
  const { app } = await boot(t);
  const res = await app.inject({ method: 'GET', url: '/api/auth/session', headers: LOCAL });
  const csp = res.headers['content-security-policy'];
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.ok(res.headers['permissions-policy']);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('maintenance mode never opens the door for remote requests while the public entrance is off', async (t) => {
  let now = 0;
  const { app } = await boot(t, { now: () => now, configOverrides: { allowLocalUntil: 10 * 60_000 } });
  now = 5 * 60_000;
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/session', headers: { host: 'evil.example' } })).statusCode, 403);
});

test('with the public entrance on, a remote request needs a valid Access token and then still a session', async (t) => {
  const { privateKey, publicKey } = await jose.generateKeyPair('RS256', { extractable: true });
  const team = 'https://team.example.com';
  const access = createAccessVerifier({ enabled: true, teamDomain: team, aud: 'gzt', email: 'me@example.com', jwks: jose.createLocalJWKSet({ keys: [await jose.exportJWK(publicKey)] }) });
  const { app, db } = await boot(t, { access, configOverrides: { publicEntrance: { enabled: true, teamDomain: team, aud: 'gzt', email: 'me@example.com' } } });
  setTestPassphrase(db);
  const token = await new jose.SignJWT({ email: 'me@example.com' }).setProtectedHeader({ alg: 'RS256' }).setIssuer(team).setAudience('gzt').setExpirationTime('5m').sign(privateKey);
  const remote = client(app, { host: 'workbench.example' });
  const auth = { 'cf-access-jwt-assertion': token };
  assert.equal((await remote.get('/api/auth/session')).statusCode, 403);
  assert.equal((await remote.get('/api/auth/session', auth)).statusCode, 200);
  assert.equal((await remote.get('/api/system/status', auth)).statusCode, 401);
  assert.equal((await remote.post('/api/auth/login', { passphrase: PASSPHRASE }, auth)).statusCode, 200);
  assert.equal((await remote.get('/api/system/status', auth)).statusCode, 200);
});

test('with the public entrance on, a browser navigation that carries no valid credential gets a sentence, an API call the error code', async (t) => {
  const { privateKey, publicKey } = await jose.generateKeyPair('RS256', { extractable: true });
  const team = 'https://team.example.com';
  const access = createAccessVerifier({ enabled: true, teamDomain: team, aud: 'gzt', email: 'me@example.com', jwks: jose.createLocalJWKSet({ keys: [await jose.exportJWK(publicKey)] }) });
  const { app } = await boot(t, { access, configOverrides: { publicUrl: 'https://workbench.example', publicEntrance: { enabled: true, teamDomain: team, aud: 'gzt', email: 'me@example.com' } } });
  const browser = { host: 'workbench.example', accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };
  const page = await app.inject({ method: 'GET', url: '/system', headers: browser });
  assert.equal(page.statusCode, 403);
  assert.equal(page.headers['content-type'], 'text/plain; charset=utf-8');
  assert.match(page.body, /http:\/\/127\.0\.0\.1:17800/);
  assert.match(page.body, /https:\/\/workbench\.example/);
  assert.ok(!page.body.includes('<'));
  const call = await app.inject({ method: 'GET', url: '/api/auth/session', headers: { ...browser, accept: '*/*' } });
  assert.equal(call.statusCode, 403);
  assert.deepEqual(call.json(), { error: 'access denied' });
  // A caller that presents a valid credential is served as before.
  const token = await new jose.SignJWT({ email: 'me@example.com' }).setProtectedHeader({ alg: 'RS256' }).setIssuer(team).setAudience('gzt').setExpirationTime('5m').sign(privateKey);
  assert.equal((await app.inject({ method: 'GET', url: '/system', headers: { ...browser, 'cf-access-jwt-assertion': token } })).statusCode, 404);
});
