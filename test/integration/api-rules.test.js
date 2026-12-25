import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, client, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { migrated } from '../helpers.js';

/** The book of rules over the API: what is listed, added, switched, deleted, and tried. */

async function signedIn(t) {
  const db = migrated();
  const { app } = await boot(t, { db });
  t.after(() => db.close());
  setTestPassphrase(db);
  const c = client(app);
  assert.equal((await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' })).statusCode, 200);
  return { c, db, app };
}

test('the rules are listed, added, switched off, changed and deleted; the built-in ones can be switched off only', async (t) => {
  const { c, db } = await signedIn(t);
  const list = await c.get('/api/rules');
  assert.equal(list.statusCode, 200);
  assert.ok(list.json().items.length > 50);
  assert.ok(list.json().items.every((row) => row.builtin && row.on));
  const builtin = list.json().items.find((row) => row.kind === 'action' && row.pattern === '提交');
  // A built-in word cannot be rewritten nor deleted, but it can be switched off.
  assert.equal((await c.patch(`/api/rules/${builtin.id}`, { pattern: '交上去' })).statusCode, 409);
  assert.equal((await c.del(`/api/rules/${builtin.id}`)).statusCode, 409);
  const off = await c.patch(`/api/rules/${builtin.id}`, { on: false });
  assert.deepEqual([off.json().on, off.json().pattern], [false, '提交']);
  const on = await c.patch(`/api/rules/${builtin.id}`, { on: true });
  assert.equal(on.json().on, true);
  // One of the owner's own, added twice, changed, then deleted.
  const made = await c.post('/api/rules', { kind: 'action', pattern: '阅知' });
  assert.equal(made.statusCode, 201);
  assert.deepEqual([made.json().builtin, made.json().on], [false, true]);
  assert.equal((await c.post('/api/rules', { kind: 'action', pattern: '阅知' })).statusCode, 409);
  assert.equal((await c.post('/api/rules', { kind: 'not a kind', pattern: 'x' })).statusCode, 400);
  const id = made.json().id;
  const renamed = await c.patch(`/api/rules/${id}`, { pattern: '知悉' });
  assert.equal(renamed.json().pattern, '知悉');
  assert.equal((await c.patch(`/api/rules/${id}`, { pattern: '提交' })).statusCode, 409, 'another word of the same kind is a duplicate');
  assert.equal((await c.del(`/api/rules/${id}`)).statusCode, 200);
  assert.equal((await c.del(`/api/rules/${id}`)).statusCode, 404);
  assert.equal((await c.patch('/api/rules/99999', { on: false })).statusCode, 404);
  // Every change of the book is one line in the audit.
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'rule.changed'").get().n, 5);
});

test('the rules are for a session only, and changing one asks for the token', async (t) => {
  const { app, c } = await signedIn(t);
  assert.equal((await client(app).get('/api/rules')).statusCode, 401, 'no session, no book');
  assert.equal((await client(app).post('/api/rules/test', { text: '请周五前提交' })).statusCode, 401);
  const bare = await c.send('POST', '/api/rules/test', JSON.stringify({ text: '请周五前提交' }), { 'content-type': 'application/json', 'x-gzt': '1' });
  assert.equal(bare.statusCode, 403, 'a change without the token is refused');
  assert.equal((await c.post('/api/rules/test', { text: 'x'.repeat(5001) })).statusCode, 400);
});

test('a sentence is tried against the rules without the model being asked', async (t) => {
  const { c, db } = await signedIn(t);
  const tried = await c.post('/api/rules/test', { text: '请于本周五17:00前提交报表', direct: true });
  assert.equal(tried.statusCode, 200);
  assert.deepEqual([tried.json().score, tried.json().clue], [0.9, true]);
  assert.deepEqual(tried.json().hits.map((hit) => hit.pattern).sort(), ['本周', '周五', '提交', '请'].sort());
  assert.equal(tried.json().due.text, '本周五 17:00');
  const nothing = await c.post('/api/rules/test', { text: '收到' });
  assert.deepEqual([nothing.json().score, nothing.json().clue, nothing.json().due], [0, false, null]);
  // Switching a word off changes what a sentence scores, at once.
  const rule = db.prepare("SELECT id FROM rules WHERE kind = 'action' AND pattern = '提交'").get();
  await c.patch(`/api/rules/${rule.id}`, { on: false });
  const weaker = await c.post('/api/rules/test', { text: '请于本周五17:00前提交报表', direct: true });
  assert.equal(weaker.json().score, 0.8);
  // Nothing was written down by trying, and no call to a model was made.
  assert.equal(db.prepare('SELECT count(*) AS n FROM ai_jobs').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM todos').get().n, 0);
  assert.equal((await c.post('/api/rules/test', { text: '' })).statusCode, 200);
});
