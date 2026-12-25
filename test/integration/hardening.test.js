import test from 'node:test';
import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LOCAL, PASSPHRASE, boot, client, setTestPassphrase } from '../helpers/app.js';
import { fixture } from '../helpers.js';

const REMOTE = { host: 'evil.example' };
const JSON_TYPE = { 'content-type': 'application/json' };
const auditCount = (db) => db.prepare('SELECT count(*) AS n FROM audit_log').get().n;

// The router decodes a path before it matches a route. Every check in front
// of a route must therefore go by the route that was matched, never by the
// address as it was written.

test('an API path written with percent-encoding needs a session like any other', async (t) => {
  const { app } = await boot(t);
  for (const [method, url] of [
    ['GET', '/%61pi/system/status'],
    ['GET', '/%61%70%69/system/status'],
    ['GET', '/%61pi/system/audit'],
    ['POST', '/%61pi/auth/logout'],
    ['POST', '/%61pi/auth/revoke-all'],
  ]) {
    const res = await app.inject({ method, url, headers: LOCAL, payload: method === 'POST' ? {} : undefined });
    assert.equal(res.statusCode, 401, `${method} ${url}`);
    assert.equal(res.json().error, 'unauthenticated', `${method} ${url}`);
    assert.equal(res.headers['cache-control'], 'no-store', `${method} ${url}`);
  }
});

test('a sign-in attempt through a percent-encoded path meets every check a plain one meets', async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  const url = '/%61pi/auth/login';
  const attempts = [
    { payload: `passphrase=${PASSPHRASE}` },
    { payload: JSON.stringify({ passphrase: PASSPHRASE }), headers: JSON_TYPE },
    { payload: JSON.stringify({ passphrase: PASSPHRASE }), headers: { ...JSON_TYPE, 'x-gzt': '1' } },
  ];
  const expected = [
    [415, 'json required'],
    [403, 'x-gzt header missing'],
    [403, 'csrf'],
  ];
  for (const [i, attempt] of attempts.entries()) {
    const res = await app.inject({ method: 'POST', url, headers: { ...LOCAL, ...attempt.headers }, payload: attempt.payload });
    assert.equal(res.statusCode, expected[i][0], `attempt ${i + 1}`);
    assert.equal(res.json().error, expected[i][1], `attempt ${i + 1}`);
  }
  // Not one of them reached the passphrase check, so none counts against the person at the keyboard.
  assert.equal(auditCount(db), 0);
});

test('an address under /api/ that no route answers says nothing without a session, however it is spelled', async (t) => {
  const dist = fixture('dist-hardening');
  mkdirSync(dist, { recursive: true });
  writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>gzt</title>');
  const { app, db } = await boot(t, { staticDir: dist });
  const addresses = ['/api/nope', '/%61pi/nope', '/%61pi/system/status/', '/api%2Fsystem%2Fstatus'];
  for (const url of addresses) {
    const res = await app.inject({ method: 'GET', url, headers: LOCAL });
    assert.equal(res.statusCode, 401, url);
    assert.equal(res.body, '{"error":"unauthenticated"}', url);
  }
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  for (const url of addresses) {
    const res = await c.get(url);
    assert.equal(res.statusCode, 404, url);
    assert.deepEqual(res.json(), { error: 'not found' }, url);
  }
  // An address that is not under /api/ still gets the app shell.
  assert.equal((await app.inject({ method: 'GET', url: '/%73ystem', headers: LOCAL })).statusCode, 200);
});

test('a signed-in caller is served through a percent-encoded path, under the same rules', async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  const c = client(app);
  // The CSRF token comes from GET /api/auth/session; the sign-in itself goes through the encoded address.
  const session = await c.get('/%61pi/auth/session');
  assert.equal(session.statusCode, 200);
  assert.equal(session.headers['cache-control'], 'no-store');
  const login = await c.send('POST', '/%61pi/auth/login', JSON.stringify({ passphrase: PASSPHRASE }), { 'content-type': 'application/json', 'x-gzt': '1', 'x-csrf-token': session.json().csrfToken });
  assert.equal(login.statusCode, 200);
  assert.equal(login.json().authenticated, true);
  const status = await c.get('/%61pi/system/status');
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().version, '0.0.0-test');
  // A state-changing call still needs the X-Gzt header and the token, encoded address or not.
  const bare = await c.send('POST', '/%61pi/auth/logout', '{}', { 'content-type': 'application/json' });
  assert.equal(bare.statusCode, 403);
  assert.equal(bare.json().error, 'x-gzt header missing');
  const stillIn = await c.get('/api/system/status');
  assert.equal(stillIn.statusCode, 200);
});

test('a request whose target is an absolute URL is refused before it reaches any route', async (t) => {
  const { app } = await boot(t);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address();
  const raw = (request) => new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => socket.write(request));
    let data = '';
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
  for (const target of ['http://evil.example/api/system/status', 'https://127.0.0.1:17800/api/system/audit', '*']) {
    const response = await raw(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:17800\r\nConnection: close\r\n\r\n`);
    assert.equal(response.split(' ')[1], '400', target);
  }
});

test('the one route a remote caller may use is found by its route, whatever its spelling', async (t) => {
  const { app } = await boot(t);
  for (const url of ['/api/health', '/%61pi/health']) {
    assert.equal((await app.inject({ method: 'GET', url, headers: REMOTE })).statusCode, 200, url);
  }
  for (const url of ['/api/system/status', '/%61pi/system/status', '/%61pi/auth/session']) {
    const res = await app.inject({ method: 'GET', url, headers: REMOTE });
    assert.equal(res.statusCode, 403, url);
    assert.equal(res.json().error, 'remote access disabled', url);
  }
});

const BROWSER = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };

// Someone who typed localhost:17800, or 127.0.0.1 without the port, opened the
// workbench in a browser and was answered with a line of JSON. A page
// navigation now gets a sentence that names the right address.

test('a browser navigation with the wrong Host gets a sentence, never JSON, the app shell or an asset', async (t) => {
  const dist = fixture('dist-wrong-host');
  mkdirSync(path.join(dist, 'assets'), { recursive: true });
  writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>gzt</title>');
  writeFileSync(path.join(dist, 'assets', 'app-abc123.js'), 'console.log(1)');
  const { app } = await boot(t, { staticDir: dist });
  for (const host of ['localhost:17800', '127.0.0.1', '[::1]:17800', 'evil.example']) {
    const res = await app.inject({ method: 'GET', url: '/', headers: { host, ...BROWSER } });
    assert.equal(res.statusCode, 403, host);
    assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8', host);
    assert.match(res.body, /http:\/\/127\.0\.0\.1:17800/, host);
    assert.ok(!res.body.includes('<'), host);
    assert.equal(res.headers['x-content-type-options'], 'nosniff', host);
    assert.equal(res.headers['cache-control'], 'no-store', host);
    // The same address answers in two forms, so nothing in between may keep one form for both.
    assert.equal(res.headers.vary, 'accept', host);
  }
  // Asking for a page changes nothing else: the address is still refused, and nothing of the app is served.
  for (const url of ['/system', '/%61pi/system/status', '/%61pi/auth/session', '/assets/app-abc123.js']) {
    const res = await app.inject({ method: 'GET', url, headers: { host: 'localhost:17800', ...BROWSER } });
    assert.equal(res.statusCode, 403, url);
    assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8', url);
    assert.ok(!res.body.includes('console.log') && !res.body.includes('doctype'), url);
  }
  assert.equal((await app.inject({ method: 'GET', url: '/%61pi/health', headers: { host: 'localhost:17800', ...BROWSER } })).statusCode, 200);
});

test('with the wrong Host, what asks for an answer gets the error code; the form follows what was asked for, not the address', async (t) => {
  const { app } = await boot(t);
  for (const accept of [undefined, '*/*', 'application/json']) {
    const headers = accept === undefined ? { host: 'localhost:17800' } : { host: 'localhost:17800', accept };
    const res = await app.inject({ method: 'GET', url: '/api/auth/session', headers });
    assert.equal(res.statusCode, 403, String(accept));
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8', String(accept));
    assert.equal(res.headers.vary, 'accept', String(accept));
    assert.equal(res.headers['cache-control'], 'no-store', String(accept));
    assert.deepEqual(res.json(), { error: 'remote access disabled' }, String(accept));
  }
  // A request that says it wants a page is given the sentence, whatever its address.
  const page = await app.inject({ method: 'GET', url: '/api/auth/session', headers: { host: 'localhost:17800', accept: 'text/html' } });
  assert.equal(page.statusCode, 403);
  assert.equal(page.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(page.headers.vary, 'accept');
  assert.match(page.body, /http:\/\/127\.0\.0\.1:17800/);
  assert.ok(!page.body.includes('{'), page.body);
});

test('the sentence names the port of the configuration, not one written into the code', async (t) => {
  const { app } = await boot(t, { configOverrides: { port: 17899 } });
  const res = await app.inject({ method: 'GET', url: '/', headers: { host: 'localhost:17899', accept: 'text/html' } });
  assert.equal(res.statusCode, 403);
  assert.match(res.body, /http:\/\/127\.0\.0\.1:17899/);
  assert.ok(!res.body.includes('17800'));
});

test('the health check is not counted against the global limit when it comes from this machine', async (t) => {
  const { app } = await boot(t);
  let last;
  for (let i = 0; i < 305; i += 1) last = await app.inject({ method: 'GET', url: '/%61pi/health', headers: LOCAL });
  assert.equal(last.statusCode, 200);
  assert.equal(last.body, '{"ok":true}');
  // Every other route still is.
  let other;
  for (let i = 0; i < 301; i += 1) other = await app.inject({ method: 'GET', url: '/api/auth/session', headers: LOCAL });
  assert.equal(other.statusCode, 429);
});
