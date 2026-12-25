import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, client, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { makeSeeder } from '../helpers/seed.js';
import { migrated } from '../helpers.js';

const BASE = 1796300000000;
const SECOND = 1000;
const START = BASE + 100 * SECOND;

/**
 * A workbench with a passphrase and a session, on a database with the owner,
 * three people who have a single chat (one pinned, one muted), one who only
 * spoke in a group, and messages in each. `tick` moves the clock of the
 * workbench on by a second.
 */
async function signedIn(t, { channels = true } = {}) {
  let clock = START;
  const db = migrated();
  const s = makeSeeder(db);
  const me = s.person('Me', { self: true });
  const bob = s.person('Bob Stone', { dept: 'Network' });
  const ann = s.person('Ann Reed');
  const cy = s.person('Cyril');
  const dan = s.person('dan boone');
  const cyChat = s.conversation({ title: 'Cyril', type: 'single', peer: cy, pinned: 1, lastMsgAt: BASE + 1 * SECOND });
  const bobChat = s.conversation({ title: 'Bob Stone', type: 'single', peer: bob, lastMsgAt: BASE + 5 * SECOND });
  const annChat = s.conversation({ title: 'Ann Reed', type: 'single', peer: ann, lastMsgAt: BASE + 9 * SECOND, muted: 1 });
  const room = s.conversation({ title: 'Room', type: 'group', lastMsgAt: BASE + 8 * SECOND });
  const ids = {
    cyHey: s.message(cyChat, { text: 'hey', from: cy, at: BASE + 1 * SECOND }),
    bobHi: s.message(bobChat, { text: 'hi', from: bob, at: BASE + 4 * SECOND }),
    bobBye: s.message(bobChat, { text: 'bye', from: bob, at: BASE + 5 * SECOND }),
    danHere: s.message(room, { text: 'here', from: dan, at: BASE + 6 * SECOND }),
    meToo: s.message(room, { text: 'mine', from: me, at: BASE + 7 * SECOND }),
    bobThere: s.message(room, { text: 'me too', from: bob, at: BASE + 8 * SECOND }),
    annNote: s.message(annChat, { text: 'note', from: ann, at: BASE + 9 * SECOND }),
  };
  // The workbench was installed after the first two messages, and the sync has since read up to the last.
  db.prepare('UPDATE conversations SET read_seq = 2').run();
  s.state({ lastId: 7 });
  // What the runner of the sync gives of the one channel.
  const wecom = {
    channel: 'wecom',
    status: 'ok',
    lastRunAt: BASE,
    lastOkAt: BASE,
    lastError: '',
    progress: 1,
    detail: { messages: 7, conversations: 4, archiveSyncedAt: '2026-12-03 16:53:01' },
  };
  const { app } = await boot(t, { now: () => clock, db, channels: channels ? () => [wecom] : undefined });
  t.after(() => db.close());
  setTestPassphrase(db);
  const c = client(app);
  const login = await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' });
  assert.equal(login.statusCode, 200);
  return { c, app, db, wecom, me, bob, ann, cy, dan, cyChat, bobChat, annChat, room, ids, tick: () => (clock += SECOND) };
}

const invalid = { error: 'invalid request' };
const notFound = { error: 'not found' };

test('the people who have a single chat are listed to a session only, a page at a time; a word finds others and says how many matched', async (t) => {
  const { c, app, bob, ann, cy, dan, cyChat, bobChat, annChat } = await signedIn(t);
  assert.equal((await client(app).get('/api/people')).statusCode, 401);
  const list = await c.get('/api/people');
  assert.equal(list.statusCode, 200);
  assert.equal(list.headers['cache-control'], 'no-store');
  assert.deepEqual(Object.keys(list.json()).sort(), ['items', 'next', 'total', 'truncated']);
  // The pinned chat first, then by the time of the last message, newest first.
  assert.deepEqual(
    list.json().items.map((one) => [one.id, one.name, one.conversationId, one.newCount, one.pinned, one.muted]),
    [
      [cy, 'Cyril', cyChat, 0, 1, 0],
      [ann, 'Ann Reed', annChat, 1, 0, 1],
      [bob, 'Bob Stone', bobChat, 1, 0, 0],
    ],
  );
  assert.deepEqual([list.json().total, list.json().truncated, list.json().next], [3, false, null]);
  // Page by page.
  const first = await c.get('/api/people?limit=2');
  assert.equal(first.json().items.length, 2);
  assert.ok(first.json().next !== null);
  const second = await c.get(`/api/people?limit=2&cursor=${encodeURIComponent(first.json().next)}`);
  assert.deepEqual([second.json().items.map((one) => one.id), second.json().next, second.json().total], [[bob], null, 3]);
  // A word finds someone who only spoke in a group too, after those with a single chat; not paged.
  const found = await c.get('/api/people?q=bo');
  assert.deepEqual([found.json().items.map((one) => [one.id, one.name]), found.json().total, found.json().truncated, found.json().next], [
    [
      [bob, 'Bob Stone'],
      [dan, 'dan boone'],
    ],
    2,
    false,
    null,
  ]);
  const cut = await c.get('/api/people?q=bo&limit=1');
  assert.deepEqual([cut.json().items.map((one) => one.id), cut.json().total, cut.json().truncated, cut.json().next], [[bob], 2, true, null]);
  // By the channel.
  assert.deepEqual(await (await c.get('/api/people?channel=mail')).json(), { items: [], next: null, total: 0, truncated: false });
  assert.equal((await c.get('/api/people?channel=wecom')).json().total, 3);
});

test('what the addresses of the people do not take is refused, and what is not there is not found', async (t) => {
  const { c } = await signedIn(t);
  for (const address of [
    '/api/people?limit=101',
    '/api/people?limit=0',
    '/api/people?limit=abc',
    '/api/people?q=',
    '/api/people?q=' + '一'.repeat(101),
    '/api/people?channel=',
    '/api/people?pinned=1',
    '/api/people?cursor=nonsense',
    '/api/people?q=bo&cursor=1.1.1',
    '/api/people/abc',
    '/api/people/0',
    '/api/people/1/messages?limit=0',
    '/api/people/1/messages?limit=500',
    '/api/people/1/messages?cursor=nonsense',
    '/api/people/1/messages?q=x',
  ]) {
    const answer = await c.get(address);
    assert.equal(answer.statusCode, 400, address);
    assert.deepEqual(answer.json(), invalid, address);
  }
  for (const address of ['/api/people/9999', '/api/people/9999/messages']) {
    const answer = await c.get(address);
    assert.equal(answer.statusCode, 404, address);
    assert.deepEqual(answer.json(), notFound, address);
  }
});

test('the detail of a person is the person and the single chat with them; what they said anywhere comes page by page', async (t) => {
  const { c, bob, dan, me, bobChat, room, ids } = await signedIn(t);  const detail = await c.get(`/api/people/${bob}`);
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.headers['cache-control'], 'no-store');
  assert.deepEqual(Object.keys(detail.json()).sort(), ['conversation', 'person']);
  assert.deepEqual(detail.json().person, { id: bob, channel: 'wecom', name: 'Bob Stone', dept: 'Network' });
  // The summary of the single chat, as the page of the conversation gives it.
  assert.deepEqual(detail.json().conversation, (await c.get(`/api/conversations/${bobChat}`)).json().conversation);
  assert.deepEqual([detail.json().conversation.id, detail.json().conversation.newCount], [bobChat, 1]);
  // Without a single chat: the person alone.
  const alone = await c.get(`/api/people/${dan}`);
  assert.deepEqual(alone.json(), { person: { id: dan, channel: 'wecom', name: 'dan boone', dept: '' }, conversation: null });
  assert.equal((await c.get(`/api/people/${me}`)).json().conversation, null, 'the owner is a person too, by the id');

  const messages = await c.get(`/api/people/${bob}/messages`);
  assert.equal(messages.statusCode, 200);
  assert.equal(messages.headers['cache-control'], 'no-store');
  assert.deepEqual(Object.keys(messages.json()).sort(), ['items', 'next']);
  assert.deepEqual(
    messages.json().items.map((item) => [item.message.id, item.message.text, item.conversation.id, item.conversation.title]),
    [
      [ids.bobThere, 'me too', room, 'Room'],
      [ids.bobBye, 'bye', bobChat, 'Bob Stone'],
      [ids.bobHi, 'hi', bobChat, 'Bob Stone'],
    ],
  );
  assert.equal(messages.json().next, null);
  const part = (await c.get(`/api/people/${bob}/messages?limit=2`)).json();
  assert.deepEqual([part.items.map((item) => item.message.id), part.next], [[ids.bobThere, ids.bobBye], `${BASE + 5 * SECOND}.${ids.bobBye}`]);
  const rest = (await c.get(`/api/people/${bob}/messages?limit=2&cursor=${encodeURIComponent(part.next)}`)).json();
  assert.deepEqual([rest.items.map((item) => item.message.id), rest.next], [[ids.bobHi], null]);
  // Someone without a single chat still has what they said in a group, with the group it was said in.
  const dans = (await c.get(`/api/people/${dan}/messages`)).json();
  assert.deepEqual(
    dans.items.map((item) => [item.message.id, item.conversation.id, item.conversation.title]),
    [[ids.danHere, room, 'Room']],
  );
  assert.equal(dans.next, null);
});

test('the overview says what is new in each channel and how the sync of each channel is going, to a session only', async (t) => {
  const { c, app, db, bobChat, tick } = await signedIn(t);
  assert.equal((await client(app).get('/api/overview')).statusCode, 401);
  const answer = await c.get('/api/overview');
  assert.equal(answer.statusCode, 200);
  assert.equal(answer.headers['cache-control'], 'no-store');
  assert.deepEqual(Object.keys(answer.json()).sort(), ['channels', 'generatedAt', 'newCounts']);
  assert.equal(answer.json().generatedAt, START);
  // The channels as the page of the system has them.
  assert.deepEqual(answer.json().channels, (await c.get('/api/system/status')).json().channels);
  assert.deepEqual(
    answer.json().channels.map((one) => [one.channel, one.status, one.archiveAgeMin]),
    // How old the archive's own last sync is at the clock of the workbench, in whole minutes.
    [['wecom', 'ok', Math.floor((START - new Date('2026-12-03T16:53:01').getTime()) / 60000)]],
  );
  // One single chat with something new in it; the muted one apart.
  assert.deepEqual(answer.json().newCounts, [{ channel: 'wecom', conversations: 1, count: 1, mutedCount: 1 }]);
  // Reading it takes what was new away; the muted one is still apart.
  assert.equal((await c.post(`/api/conversations/${bobChat}/read`, {})).statusCode, 200);
  tick();
  const later = await c.get('/api/overview');
  assert.equal(later.json().generatedAt, START + SECOND);
  assert.deepEqual(later.json().newCounts, [{ channel: 'wecom', conversations: 0, count: 0, mutedCount: 1 }]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM conversations WHERE muted = 1').get().n, 1);
});

test('the overview of a workbench with no channel to show says so, and still counts what is there', async (t) => {
  const { c } = await signedIn(t, { channels: false });
  const answer = await c.get('/api/overview');
  assert.equal(answer.statusCode, 200);
  assert.deepEqual(answer.json().channels, []);
  assert.deepEqual(answer.json().newCounts, [{ channel: 'wecom', conversations: 1, count: 1, mutedCount: 1 }]);
});
