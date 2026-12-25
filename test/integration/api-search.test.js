import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, client, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { makeSeeder } from '../helpers/seed.js';
import { migrated } from '../helpers.js';

const BASE = 1796300000000;
const SECOND = 1000;
const plain = (value) => JSON.parse(JSON.stringify(value));
const invalid = { error: 'invalid request' };

/** A workbench with a passphrase and a session, on a database with something to find. */
async function signedIn(t) {
  const db = migrated();
  const s = makeSeeder(db);
  const lao = s.person('老王');
  const room = s.conversation({ title: 'Room', type: 'group' });
  const ids = {
    notice: s.message(room, { text: '安全生产通知', from: lao, at: BASE + 1 * SECOND }),
    other: s.message(room, { text: '安排完成', from: lao, at: BASE + 2 * SECOND }),
    later: s.message(room, { text: '安全检查在周五', from: lao, at: BASE + 3 * SECOND }),
  };
  s.state({ lastId: 3 });
  const { app } = await boot(t, { db });
  t.after(() => db.close());
  setTestPassphrase(db);
  const c = client(app);
  const login = await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' });
  assert.equal(login.statusCode, 200);
  return { c, app, db, room, ids };
}

test('the words of a search travel in the body of a POST, and only to a session', async (t) => {
  const { c, app, room, ids } = await signedIn(t);
  // Without a session: nothing.
  assert.equal((await client(app).post('/api/search', { q: '安全' })).statusCode, 401);
  // In an address there is no search: the words would stay in the browser's history and in the logs of a proxy.
  const inAddress = await c.get('/api/search?q=' + encodeURIComponent('安全'));
  assert.equal(inAddress.statusCode, 404);
  assert.deepEqual(inAddress.json(), { error: 'not found' });

  const answer = await c.post('/api/search', { q: '安全' });
  assert.equal(answer.statusCode, 200);
  assert.equal(answer.headers['cache-control'], 'no-store');
  const found = answer.json();
  assert.deepEqual(Object.keys(found).sort(), ['items', 'total', 'truncated']);
  assert.deepEqual(
    plain(found.items.map((item) => [item.message.id, item.hits, item.conversation.id, item.conversation.title])),
    [
      [ids.later, ['text'], room, 'Room'],
      [ids.notice, ['text'], room, 'Room'],
    ],
  );
  assert.deepEqual([found.total, found.truncated], [2, false]);
  assert.deepEqual(Object.keys(found.items[0]).sort(), ['conversation', 'hits', 'message']);
  // With filters and a page.
  const narrowed = await c.post('/api/search', { q: '安全', since: BASE + 2 * SECOND, sort: 'rank', limit: 1 });
  assert.deepEqual(narrowed.json().items.map((item) => item.message.id), [ids.later]);
  assert.equal(narrowed.json().total, 1);
  assert.deepEqual((await c.post('/api/search', { q: '安全', conversationId: 9999 })).json(), { items: [], total: 0, truncated: false });
});

test('what is not a search is an invalid request', async (t) => {
  const { c } = await signedIn(t);
  const notSearches = [
    {},
    { q: '' },
    { q: '   ' },
    { q: '！！！' },
    { q: '安'.repeat(201) },
    { q: '安全', words: 'x' },
    { q: '安全', offset: 201 },
    { q: '安全', offset: -1 },
    { q: '安全', limit: 101 },
    { q: '安全', sort: 'newest' },
    { q: '安全', with: 'anything' },
    { q: '安全', since: 10, until: 10 },
    { q: '安全', since: 11, until: 10 },
    { q: 5 },
    { q: ['安全', '通知'] },
    { q: null },
  ];
  // And a body that is no object at all.
  for (const body of ['null', '5', '[1]', '"安全"']) {
    const answer = await c.send('POST', '/api/search', body, { 'content-type': 'application/json', 'x-gzt': '1', 'x-csrf-token': (await c.get('/api/auth/session')).json().csrfToken });
    assert.equal(answer.statusCode, 400, body);
    assert.deepEqual(answer.json(), invalid, body);
  }
  for (const body of notSearches) {
    const answer = await c.post('/api/search', body);
    assert.equal(answer.statusCode, 400, JSON.stringify(body));
    assert.deepEqual(answer.json(), invalid, JSON.stringify(body));
  }
  // An interval that is an interval is one.
  assert.equal((await c.post('/api/search', { q: '安全', since: 10, until: 11 })).statusCode, 200);
});

test('the search has a limit of its own, thirty a minute, and the rest of the workbench goes on', async (t) => {
  const { c } = await signedIn(t);
  for (let i = 0; i < 30; i += 1) assert.equal((await c.post('/api/search', { q: '安全' })).statusCode, 200, `search ${i + 1}`);
  // Each search costs two requests of the workbench's three hundred: the token, and the search.
  const refused = await c.post('/api/search', { q: '安全' });
  assert.equal(refused.statusCode, 429);
  const body = refused.json();
  assert.equal(body.error, 'rate limited');
  assert.ok(Number.isSafeInteger(body.retryAfterSec) && body.retryAfterSec >= 1 && body.retryAfterSec <= 60, String(body.retryAfterSec));
  assert.equal(Object.keys(body).sort().join(','), 'error,retryAfterSec');
  // The list is read as before: the limit is the search's alone.
  assert.equal((await c.get('/api/conversations')).statusCode, 200);
  assert.equal((await c.get('/api/system/status')).statusCode, 200);
  // And the search is still refused, not merely once.
  assert.equal((await c.post('/api/search', { q: '通知' })).statusCode, 429);
});

test('a search asks for the token of the session, as everything that is posted', async (t) => {
  const { c } = await signedIn(t);
  const answer = await c.send('POST', '/api/search', JSON.stringify({ q: '安全' }), { 'content-type': 'application/json', 'x-gzt': '1' });
  assert.equal(answer.statusCode, 403);
  assert.deepEqual(answer.json(), { error: 'csrf' });
});

test('a search for more than twelve Chinese characters is refused: the index would hold every page for seconds to look for it', async (t) => {
  const { c } = await signedIn(t);
  const twelve = await c.post('/api/search', { q: '的'.repeat(12) });
  assert.equal(twelve.statusCode, 200);
  assert.deepEqual(twelve.json(), { items: [], total: 0, truncated: false });
  const thirteen = await c.post('/api/search', { q: '的'.repeat(13) });
  assert.equal(thirteen.statusCode, 400);
  assert.deepEqual(thirteen.json(), invalid);
});
