import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, client, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { migrated } from '../helpers.js';
import { makeSeeder } from '../helpers/seed.js';
import { createTodo, doneTodo } from '../../src/todo/store.js';
import { dayRange } from '../../web/src/lib/board.ts';

/**
 * The three addresses of the board. The reading itself is measured in `read-board.test.js`; what is pinned here is
 * that the addresses take what they take, refuse everything else, and say nothing of any message. The clock is
 * Thursday, 2026-12-17, ten in the morning; the finding of to-dos was installed on the 5th.
 */

const NOW = new Date(2026, 11, 17, 10, 0).getTime();
const T = (date, hours) => new Date(2026, 11, date, hours).getTime();
/** What only the message says. */
const SAID = '这句话只在那一条消息里-7f3a';
const ADDRESSES = ['/api/board/month?month=2026-12', '/api/board/day?day=2026-12-16', '/api/board/stats'];

async function signedIn(t, seedMore = () => {}, clock = NOW) {
  const db = migrated();
  const seed = makeSeeder(db);
  const other = seed.person('Colleague');
  const chat = seed.conversation({ title: '工作群', type: 'group' });
  const made = [];
  /** A conversation of the WeCom channel, of any type. */
  // The seeder writes every conversation as the WeCom one: a conversation of another channel has its channel changed where it stands.
  const talk = (type, title, channel = 'wecom') => {
    const id = seed.conversation({ title, type });
    if (channel !== 'wecom') db.prepare('UPDATE conversations SET channel = ? WHERE id = ?').run(channel, id);
    return id;
  };
  /** One message from the colleague; its number is kept. */
  const say = (conv, fields) => {
    const id = seed.message(conv, { from: other, ...fields });
    db.prepare('UPDATE messages SET channel = (SELECT channel FROM conversations WHERE id = ?) WHERE id = ?').run(conv, id);
    made.push(id);
    return id;
  };
  say(chat, { text: SAID, at: T(16, 9) });
  seedMore({ chat, talk, say });
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('todo.installedAt', ?)").run(String(T(5, 9)));
  const todo = createTodo(db, { title: '交值班表', now: T(6, 9) });
  doneTodo(db, todo, { now: T(16, 10) });
  const { app } = await boot(t, { db, now: () => clock });
  t.after(() => db.close());
  setTestPassphrase(db);
  const c = client(app);
  assert.equal((await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' })).statusCode, 200);
  return { app, c, todo, made };
}

test('the board is read with a session only', async (t) => {
  const { app, c } = await signedIn(t);
  for (const url of ADDRESSES) {
    assert.equal((await client(app).get(url)).statusCode, 401, url);
    assert.equal((await c.get(url)).statusCode, 200, url);
  }
});

test('the month, the day and the stats are read over their addresses, by the clock the workbench is given', async (t) => {
  const { c, todo } = await signedIn(t);
  assert.deepEqual((await c.get('/api/board/month?month=2026-12')).json(), {
    month: '2026-12',
    first: '2026-12',
    days: [{ day: '2026-12-16', done: 1, messages: [{ channel: 'wecom', received: 1, sent: 0 }] }],
  });
  const day = (await c.get('/api/board/day?day=2026-12-16')).json();
  assert.deepEqual([day.day, day.done.map((one) => one.id), day.messages.map((one) => one.received)], ['2026-12-16', [todo], [1, 0, 0]]);
  const stats = (await c.get('/api/board/stats')).json();
  assert.deepEqual([stats.from, stats.to, stats.days.length, stats.days[29].day, stats.days[29].done], ['2026-11-18', '2026-12-17', 30, '2026-12-17', 0]);
  assert.deepEqual(stats.days.map((one) => one.day).slice(0, 2), ['2026-11-18', '2026-11-19']);
});

test('what is this month and what is today follow the clock the workbench is given, never the wall clock: by a clock seventy-two years on, that month and its days are answered', async (t) => {
  const far = new Date(2099, 0, 15, 10, 0).getTime();
  const { c } = await signedIn(t, () => {}, far);
  assert.deepEqual((await c.get('/api/board/month?month=2099-01')).json(), { month: '2099-01', first: '2026-12', days: [] });
  assert.deepEqual([(await c.get('/api/board/day?day=2099-01-15')).json().day, (await c.get('/api/board/day?day=2099-01-16')).statusCode], ['2099-01-15', 400]);
  // And by that clock this month of the wall clock is long before it: asked for by name, it is answered.
  assert.equal((await c.get('/api/board/month?month=2026-12')).statusCode, 200);
});

test('a month or a day that is missing, of the wrong shape, not real or out of range is an invalid request, and so is a parameter the address does not take', async (t) => {
  const { c } = await signedIn(t);
  for (const url of [
    '/api/board/month',
    '/api/board/month?month=2026-13',
    '/api/board/month?month=2026-1',
    '/api/board/month?month=abc',
    '/api/board/month?month=2026-11',
    '/api/board/month?month=2027-01',
    '/api/board/month?month=2026-12&extra=1',
    '/api/board/stats?foo=1',
    '/api/board/day',
    '/api/board/day?day=2026-02-30',
    '/api/board/day?day=20261216',
    '/api/board/day?day=2026-12-04',
    '/api/board/day?day=2026-12-18',
    '/api/board/day?day=2026-12-16&month=2026-12',
  ]) {
    const answer = await c.get(url);
    assert.deepEqual([answer.statusCode, answer.json()], [400, { error: 'invalid request' }], url);
  }
});

test('the answers of the board say nothing of any message', async (t) => {
  const { c } = await signedIn(t);
  for (const url of ADDRESSES) assert.equal((await c.get(url)).body.includes(SAID), false, url);
});

test('the feed of one day without the notices lists what the calendar counts as received: a notice in an application’s chat is a message, a notice of the system and a taken-back message are not', async (t) => {
  const notices = { ids: [] };
  const { c, made } = await signedIn(t, ({ chat, talk, say }) => {
    const app = talk('app', '应用通知');
    const mail = talk('single', '值班安排', 'mail');
    const qmx = talk('group', '科室群', 'qmx');
    say(chat, { text: '普通的一条', at: T(16, 10) });
    notices.app = say(app, { text: '应用通知里的一条', at: T(16, 11) });
    say(chat, { text: '某某加入了群聊', at: T(16, 12), type: 'system' });
    say(chat, { text: '[已撤回消息]', at: T(16, 13), revoked: true });
    say(mail, { text: '关于值班安排的通知', at: T(16, 14) });
    say(qmx, { text: '明早九点开会', at: T(16, 15) });
    say(qmx, { text: '某某加入了群聊', at: T(16, 16), type: 'system' });
  });
  const day = T(16, 0);
  const bounds = `since=${day}&until=${day + 86399999}&limit=100`;
  const ids = (answer) => answer.json().items.map((one) => Number(one.message.id)).sort((a, b) => a - b);
  assert.equal(ids(await c.get(`/api/feed?${bounds}`)).length, 8, 'without the switch the feed lists notices too');
  // The first three made: the one of the fixture, a plain one, the one in the application's chat.
  assert.deepEqual(ids(await c.get(`/api/feed?${bounds}&noNotices=1`)), [made[0], made[1], made[2], made[5], made[6]].sort((a, b) => a - b));
  // What the page works out for a day, and what the calendar counts, are one: on every channel the list of that day without the notices has as many rows as the calendar says were received and sent.
  const { since, until } = dayRange('2026-12-16');
  const ofDay = async (channel) => (await c.get(`/api/feed?since=${since}&until=${until}&channel=${channel}&noNotices=1&limit=100`)).json().items.length;
  const counted = (await c.get('/api/board/day?day=2026-12-16')).json();
  assert.deepEqual(counted.messages.map((one) => one.received), [3, 1, 1]);
  assert.deepEqual(await Promise.all(['wecom', 'mail', 'qmx'].map(ofDay)), counted.messages.map((one) => one.received + one.sent));
  assert.equal(notices.app, made[2]);
  assert.equal((await c.get('/api/board/day?day=2026-12-16')).json().messages[0].received, 3, 'what the calendar counts as received');
  // The switch is a flag: 0 is off, anything else is an invalid request.
  assert.equal(ids(await c.get(`/api/feed?${bounds}&noNotices=0`)).length, 8);
  assert.equal((await c.get(`/api/feed?${bounds}&noNotices=yes`)).statusCode, 400);
});

test('a search asked without the notices leaves out the notices of the system and the taken-back messages, as the feed does', async (t) => {
  const made = { plain: 0, notice: 0 };
  const { c } = await signedIn(t, ({ chat, say }) => {
    made.plain = say(chat, { text: '交值班表', at: T(16, 10) });
    made.notice = say(chat, { text: '交值班表', at: T(16, 12), type: 'system' });
  });
  const found = async (body) => (await c.post('/api/search', { q: '交值班表', ...body })).json().items.map((one) => one.message.id).sort((a, b) => a - b);
  const everything = await found({});
  assert.deepEqual(everything, [made.plain, made.notice], 'without the switch a notice of the system is found');
  assert.deepEqual(await found({ noNotices: 0 }), everything);
  assert.deepEqual(await found({ noNotices: 1 }), [made.plain]);
});
