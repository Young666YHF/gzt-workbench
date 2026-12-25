import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { migrate, openDatabase } from '../../src/db/index.js';
import { setPassword } from '../../src/server/auth/account.js';
import { revokeAllSessions } from '../../src/server/auth/session.js';
import { LOCAL, PASSPHRASE, boot, client, setTestPassphrase } from '../helpers/app.js';
import { fixture, freshDbFile } from '../helpers.js';

const NAME = '__Host-gzt';
const THIRTY_DAYS_SEC = 30 * 24 * 60 * 60;
const named = (res) => res.cookies.filter((cookie) => cookie.name === NAME);

test('the session cookie carries the session\'s 30 days, so it is still there after the browser was closed', async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  const login = await client(app).post('/api/auth/login', { passphrase: PASSPHRASE });
  const [cookie] = named(login);
  assert.equal(cookie.maxAge, THIRTY_DAYS_SEC);
  assert.equal(cookie.secure, true);
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.path, '/');
});

test('every authenticated answer sets the cookie again, so its clock slides with the session', async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  const c = client(app);
  const login = await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  const status = await c.get('/api/system/status');
  assert.equal(status.statusCode, 200);
  const [again] = named(status);
  assert.equal(again.value, named(login)[0].value);
  assert.equal(again.maxAge, THIRTY_DAYS_SEC);
});

test('an answer that needed no session sets no session cookie', async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  assert.deepEqual(named(await client(app).get('/api/system/status')), []);
  assert.deepEqual(named(await client(app).get('/api/auth/session')), []);
});

test('signing out takes the cookie away', async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  takenAway(await c.post('/api/auth/logout', {}));
});

test('a request whose session is over is refused, and the cookie is taken away', async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  revokeAllSessions(db);
  const refused = await c.get('/api/system/status');
  assert.equal(refused.statusCode, 401);
  takenAway(refused);
  // The same at an address no route answers.
  const cookie = `__Host-gzt=${'x'.repeat(43)}`;
  const unknown = await client(app).send('GET', '/api/nope', undefined, { cookie });
  assert.equal(unknown.statusCode, 401);
  takenAway(unknown);
});

test('the session check takes the cookie of a session that is over', async (t) => {
  // The first request a page makes is this one, so it is where a cookie left over
  // from a session that ended (a passphrase reset, say) is seen and taken away.
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  revokeAllSessions(db);
  const stale = await c.get('/api/auth/session');
  assert.equal(stale.statusCode, 200);
  assert.equal(stale.json().authenticated, false);
  takenAway(stale);
});

/** Asserts that this answer takes the session cookie away, in a form a browser will act on under the __Host- prefix's rules. */
function takenAway(res) {
  const [cookie] = named(res);
  assert.ok(cookie, 'no session cookie was taken away');
  assert.equal(cookie.value, '');
  assert.equal(cookie.maxAge, 0);
  assert.ok(cookie.expires && cookie.expires.getTime() <= 0, 'the cleared cookie is dated in the past');
  assert.equal(cookie.path, '/');
  assert.equal(cookie.secure, true);
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.sameSite, 'Lax');
  assert.equal(cookie.domain, undefined);
}

test('a request that carried no session cookie is refused without being given one', async (t) => {
  const { app } = await boot(t);
  const res = await app.inject({ method: 'GET', url: '/api/system/status', headers: { ...LOCAL, cookie: '__Host-gzt=' } });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(named(res), []);
});

test('a passphrase reset from another connection ends the sessions of the running app', async (t) => {
  // The app runs on a database file here, and the reset comes in through a second connection to that file,
  // which is what scripts\reset-password.cmd does while the workbench is running.
  const file = freshDbFile(path.join(fixture('cookie-app'), 'gzt.db'));
  const db = openDatabase(file);
  migrate(db);
  let time = Date.now();
  const { app } = await boot(t, { db, now: () => time });
  t.after(() => db.close());
  setTestPassphrase(db);
  const c = client(app);
  assert.equal((await c.post('/api/auth/login', { passphrase: PASSPHRASE })).statusCode, 200);
  assert.equal((await c.get('/api/system/status')).statusCode, 200);

  const cli = openDatabase(file);
  t.after(() => cli.close());
  setPassword(cli, { passphrase: 'a brand new passphrase x', now: time });

  assert.equal((await c.get('/api/system/status')).statusCode, 401);
  assert.equal((await c.post('/api/auth/login', { passphrase: PASSPHRASE })).statusCode, 401);
  // The wrong attempt above started the growing wait; it is given time to run out.
  time += 60_000;
  assert.equal((await c.post('/api/auth/login', { passphrase: 'a brand new passphrase x' })).statusCode, 200);
});
