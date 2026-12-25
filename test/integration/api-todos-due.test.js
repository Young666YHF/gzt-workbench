import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, client, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { migrated } from '../helpers.js';

/**
 * The list of to-dos cut to a window of the clock, over the address of the list. The reading itself is measured in
 * `read-todos.test.js`; what is pinned here is that the address takes the two names, hands them on, and refuses any
 * other. The clock is Wednesday, 2026-12-09, ten in the morning.
 */

const NOW = new Date(2026, 11, 9, 10, 0).getTime();
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

/** A signed-in caller, and four to-dos made by hand: one overdue since last week, one due today, one due tomorrow, one without a due time. */
async function signedIn(t) {
  const db = migrated();
  const { app } = await boot(t, { db, now: () => NOW });
  t.after(() => db.close());
  setTestPassphrase(db);
  const c = client(app);
  assert.equal((await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' })).statusCode, 200);
  for (const one of [
    { title: '上周就到期的事', dueAt: NOW - 2 * DAY },
    { title: '今天的事', dueAt: NOW + 3 * HOUR },
    { title: '明天的事', dueAt: NOW + DAY },
    { title: '没写截止的事' },
  ]) {
    assert.equal((await c.post('/api/todos', one)).statusCode, 200);
  }
  return { c, app };
}

const titles = (answer) => answer.json().items.map((row) => row.title);

test('the list of to-dos is cut to a window of the clock by its name', async (t) => {
  const { c } = await signedIn(t);
  const today = await c.get('/api/todos?due=today');
  assert.equal(today.statusCode, 200);
  assert.deepEqual(titles(today), ['上周就到期的事', '今天的事'], 'what is overdue and what is due today');
  assert.equal(today.json().next, null);
  assert.deepEqual(titles(await c.get('/api/todos?due=week')), ['明天的事'], 'what is due after today, within the week');
  assert.deepEqual(titles(await c.get('/api/todos')), ['上周就到期的事', '没写截止的事', '今天的事', '明天的事'], 'and the whole list is still read without a window, in its own order');
  // A window is paged like any list: the cursor is handed back and taken.
  const first = await c.get('/api/todos?due=today&limit=1');
  assert.equal(first.statusCode, 200);
  assert.equal(first.json().next !== null, true);
  const second = await c.get(`/api/todos?due=today&limit=1&cursor=${encodeURIComponent(first.json().next)}`);
  assert.deepEqual(titles(second), ['今天的事']);
  assert.equal(second.json().next, null);
  // And it goes with a state.
  assert.deepEqual(titles(await c.get('/api/todos?due=today&status=pending')), []);
  assert.deepEqual(titles(await c.get('/api/todos?due=today&status=active')), ['上周就到期的事', '今天的事']);
});

test('a window that is not one of the two is an invalid request, and is for a session only', async (t) => {
  const { c, app } = await signedIn(t);
  for (const query of ['due=month', 'due=toString', 'due=', 'due=today&due=week', 'due=1']) {
    const answer = await c.get(`/api/todos?${query}`);
    assert.deepEqual([answer.statusCode, answer.json()], [400, { error: 'invalid request' }], query);
  }
  assert.equal((await client(app).get('/api/todos?due=today')).statusCode, 401);
});
