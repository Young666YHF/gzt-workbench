import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { Readable } from 'node:stream';
import { runMailSync } from '../../src/sync/mail/sync.js';
import { MailError } from '../../src/sync/mail/client.js';
import { mailIsVanished } from '../../src/sync/mail/store.js';
import { readSyncState } from '../../src/sync/store.js';
import { migrate, openDatabase } from '../../src/db/index.js';
import { fixture, freshDbFile } from '../helpers.js';
import { multipartMail, plainMail } from '../helpers/mail-fixtures.js';

const NOW = new Date(2026, 11, 9, 10).getTime();
const HOUR = 3600000;
const DAY = 24 * HOUR;

function rawFor(uid) {
  const text = plainMail(`请于本周五17:00前提交第 ${uid} 号报表`).toString('utf8')
    .replace('<plain@example.com>', `<mail-${uid}@example.com>`)
    .replace('Made up plain message', `Made up ${uid}`);
  return Buffer.from(text);
}

function fakeClient() {
  const state = {
    messages: new Map(),
    calls: { status: 0, headers: [], raw: [], flags: 0, search: 0 },
    uidValidity: 7,
    statusError: null,
    fetchError: null,
  };
  const add = (uid, extra = {}) => {
    const raw = rawFor(uid);
    state.messages.set(uid, { uid, raw, size: raw.length, flags: [], at: NOW - 60000, folder: extra.folder ?? 'INBOX', ...extra });
  };
  const header = (one) => ({
    uid: one.uid,
    size: one.size,
    flags: [...one.flags],
    internalDate: new Date(one.at),
    envelope: {
      subject: `Made up ${one.uid}`,
      from: one.from === undefined ? [{ name: 'Sender', address: 'sender@example.com' }] : one.from,
      ...(one.messageId === undefined ? {} : { messageId: one.messageId }),
      to: [{ name: 'Owner', address: 'owner@example.com' }],
      cc: [],
      ...(one.messageId === undefined ? { messageId: `mail-${one.uid}@example.com` } : {}),
      inReplyTo: '',
      references: [],
    },
    bodyStructure: null,
  });
  const client = {
    state,
    add,
    listFolders: async () => [...new Set([...state.messages.values()].map((one) => one.folder))],
    status: async (folder) => {
      state.calls.status += 1;
      if (state.statusError !== null) throw state.statusError;
      const rows = [...state.messages.values()].filter((one) => one.folder === folder);
      return { uidNext: rows.length === 0 ? 1 : Math.max(...rows.map((one) => one.uid)) + 1, uidValidity: state.uidValidity, messages: rows.length, unseen: rows.filter((one) => !one.flags.includes('\\Seen')).length, size: rows.reduce((sum, one) => sum + one.size, 0) };
    },
    readHeaders: async (folder, from, to) => {
      state.calls.headers.push([from, to]);
      return [...state.messages.values()].filter((one) => one.folder === folder && one.uid >= from && one.uid <= to).sort((a, b) => a.uid - b.uid).map(header);
    },
    fetchRaw: async (folder, uid) => {
      state.calls.raw.push(uid);
      const raw = [...state.messages.values()].find((one) => one.folder === folder && one.uid === uid).raw;
      return Readable.from([raw.subarray(0, 17), raw.subarray(17)]);
    },
    readFlags: async (folder) => {
      state.calls.flags += 1;
      return [...state.messages.values()].filter((one) => one.folder === folder).map(header);
    },
    searchAll: async (folder) => {
      state.calls.search += 1;
      return [...state.messages.values()].filter((one) => one.folder === folder).map((one) => one.uid);
    },
  };
  return client;
}

function setup(t, name, client) {
  const dir = fixture(name);
  const file = freshDbFile(path.join(dir, 'gzt.db'));
  const setupDb = openDatabase(file);
  migrate(setupDb);
  setupDb.close();
  const config = {
    folders: ['INBOX'],
    inboxPollMs: 300000,
    otherPollMs: 1800000,
    largeBytes: 25 * 1024 * 1024,
    dailyBytes: 500 * 1024 * 1024,
    dataDir: path.join(dir, 'mail'),
    tmpDir: path.join(dir, 'tmp'),
  };
  const db = openDatabase(file);
  t.after(() => db.close());
  let clock = NOW;
  const run = () => runMailSync({ config, password: 'made-up', dbPath: file, client, now: () => clock });
  return { db, config, run, move: (ms) => { clock += ms; }, clock: () => clock };
}

test('the first run stores raw messages and advances only over committed rows; an unchanged later run downloads nothing', async (t) => {
  const client = fakeClient();
  client.add(1);
  client.add(2);
  const { db, run, move } = setup(t, 'mail-sync-first', client);
  const first = await run();
  assert.deepEqual([first.written, first.caughtUp, first.conversations.length], [2, true, 1]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE channel = 'mail'").get().n, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta WHERE fetch_state = 'stored'").get().n, 2);
  assert.equal(readSyncState(db, 'mail').cursor.folders.INBOX.nextUid, 3);
  assert.deepEqual(client.state.calls.raw, [1, 2]);
  move(300000);
  const again = await run();
  assert.equal(again.written, 0);
  assert.deepEqual(client.state.calls.raw, [1, 2]);
});

test('a failure after the first message leaves it stored and resumes at the second, never skipping or re-downloading the first', async (t) => {
  const client = fakeClient();
  client.add(1);
  client.add(2);
  client.state.fetchError = new Error('made-up download failure');
  client.state.fetchErrorUid = 2;
  // Fail only the second download.
  const original = client.fetchRaw;
  client.fetchRaw = async (folder, uid) => {
    if (uid === 2 && client.state.fetchError !== null) {
      const error = client.state.fetchError;
      client.state.fetchError = null;
      throw error;
    }
    return original(folder, uid);
  };
  const { db, run } = setup(t, 'mail-sync-resume', client);
  await assert.rejects(run(), /made-up download failure/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
  assert.equal(readSyncState(db, 'mail').cursor.folders.INBOX.nextUid, 2);
  await run();
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
  assert.equal(client.state.calls.raw.filter((uid) => uid === 1).length, 1);
});

test('the 25MB boundary streams; a larger message is header-only this run and is fetched once on a later run', async (t) => {
  const client = fakeClient();
  client.add(1);
  const { db, config, run, move } = setup(t, 'mail-sync-large', client);
  client.state.messages.get(1).size = config.largeBytes;
  await run();
  assert.equal(db.prepare('SELECT fetch_state FROM mail_meta WHERE uid = 1').get().fetch_state, 'stored');
  client.add(2, { size: config.largeBytes + 1 });
  move(300000);
  await run();
  assert.equal(db.prepare('SELECT fetch_state FROM mail_meta WHERE uid = 2').get().fetch_state, 'headers');
  assert.equal(client.state.calls.raw.includes(2), false);
  move(300000);
  await run();
  assert.equal(db.prepare('SELECT fetch_state FROM mail_meta WHERE uid = 2').get().fetch_state, 'stored');
  assert.equal(client.state.calls.raw.filter((uid) => uid === 2).length, 1);
});

test('the daily byte cap leaves a pending original for the next day', async (t) => {
  const client = fakeClient();
  client.add(1);
  client.add(2);
  const { db, config, run, move } = setup(t, 'mail-sync-daily', client);
  // Room for exactly one of the two on the first day.
  config.dailyBytes = client.state.messages.get(1).size;
  await run();
  assert.deepEqual(db.prepare('SELECT uid, fetch_state FROM mail_meta ORDER BY uid').all().map((one) => [one.uid, one.fetch_state]), [[1, 'stored'], [2, 'headers']]);
  assert.deepEqual(client.state.calls.raw, [1]);
  move(HOUR);
  await run();
  assert.equal(client.state.calls.raw.length, 1, "the day's allowance is used up");
  move(DAY);
  await run();
  assert.equal(db.prepare('SELECT fetch_state FROM mail_meta WHERE uid = 2').get().fetch_state, 'stored');
  assert.deepEqual(client.state.calls.raw, [1, 2]);
});

test('FLAGS refresh read state, daily reconciliation marks vanished copies, and a later sighting revives one', async (t) => {
  const client = fakeClient();
  client.add(1);
  const { db, run, move } = setup(t, 'mail-sync-reconcile', client);
  await run();
  const id = db.prepare('SELECT id FROM messages').get().id;
  client.state.messages.get(1).flags = ['\\Seen'];
  move(1800000);
  await run();
  assert.equal(db.prepare('SELECT seen FROM mail_meta').get().seen, 1);
  client.state.messages.clear();
  move(DAY);
  await run();
  assert.equal(mailIsVanished(db, id), true);
  client.add(1, { flags: ['\\Seen'] });
  move(DAY);
  const revived = await run();
  assert.equal(mailIsVanished(db, id), false);
  assert.equal(revived.restated, 1, 'a copy present again changes what the pages show once');
});

test('a message the parser cannot read keeps its original, is marked failed, and neither blocks the folder nor is downloaded every round', async (t) => {
  const client = fakeClient();
  client.add(1);
  client.add(2);
  const good = client.fetchRaw;
  // The charset does not exist: the decoder answers NULs, which parseMailFile refuses.
  const broken = Buffer.from('Content-Type: text/plain; charset="made-up-unknown"\r\nContent-Transfer-Encoding: base64\r\n\r\nAAAA');
  client.fetchRaw = async (folder, uid) => {
    if (uid !== 1) return good(folder, uid);
    client.state.calls.raw.push(uid);
    return Readable.from([broken]);
  };
  const { db, run, move } = setup(t, 'mail-sync-unparsed', client);
  const out = await run();
  assert.deepEqual([out.written, out.unparsed], [2, 1]);
  const rows = db.prepare('SELECT uid, fetch_state, eml_path FROM mail_meta ORDER BY uid').all();
  assert.deepEqual(rows.map((one) => [one.uid, one.fetch_state]), [[1, 'failed'], [2, 'stored']]);
  assert.equal(existsSync(rows[0].eml_path), true, 'the original stays for download');
  assert.equal(readSyncState(db, 'mail').cursor.folders.INBOX.nextUid, 3, 'the cursor moves past it');
  assert.deepEqual(readSyncState(db, 'mail').detail, { messages: 2, conversations: 1, unparsed: 1 });
  move(300000);
  await run();
  assert.deepEqual(client.state.calls.raw, [1, 2], 'a failed original is not fetched again by every round');
});

test('a pending original the server no longer has is retired, not retried for ever; an empty folder is not asked for flags', async (t) => {
  const client = fakeClient();
  client.add(1, { size: 50 * 1024 * 1024 });
  const { db, run, move } = setup(t, 'mail-sync-pending-gone', client);
  await run();
  assert.equal(db.prepare('SELECT fetch_state FROM mail_meta').get().fetch_state, 'headers');
  const before = { ...client.state.calls };
  client.state.messages.clear();
  // A day on: the flags pass and the daily reconciliation are both due, and must still not ask an empty mailbox.
  move(DAY);
  const out = await run();
  assert.equal(out.written, 0);
  assert.equal(out.restated, 1, 'retiring the pending copy is still told when the whole folder is empty');
  assert.equal(client.state.calls.raw.length, before.raw.length, 'nothing is fetched');
  assert.equal(client.state.calls.flags, before.flags, 'there is nothing to read the flags of');
  assert.equal(client.state.calls.search, before.search, 'and nothing to search for');
  assert.equal(db.prepare('SELECT vanished_at IS NOT NULL AS gone FROM mail_meta').get().gone, 1);
  assert.equal(readSyncState(db, 'mail').cursor.folders.INBOX.nextUid, 2, 'a mailbox that emptied does not pull the cursor back');
});

test('a pending original dropped while its folder still has mail is retired after one search', async (t) => {
  const client = fakeClient();
  client.add(1, { size: 50 * 1024 * 1024 });
  client.add(2);
  const { db, run, move } = setup(t, 'mail-sync-pending-dropped', client);
  await run();
  client.state.messages.delete(1);
  move(300000);
  await run();
  assert.equal(client.state.calls.raw.includes(1), false, 'the dropped original is not fetched');
  assert.equal(db.prepare('SELECT vanished_at IS NOT NULL AS gone FROM mail_meta WHERE uid = 1').get().gone, 1);
  assert.equal(db.prepare('SELECT vanished_at IS NOT NULL AS gone FROM mail_meta WHERE uid = 2').get().gone, 0);
});

test('a UIDVALIDITY change re-reads the folder by Message-ID, links the new copies and retires the old numbers', async (t) => {
  const client = fakeClient();
  client.add(1);
  const { db, run, move } = setup(t, 'mail-sync-validity', client);
  await run();
  const firstId = db.prepare('SELECT id FROM messages').get().id;
  client.state.uidValidity = 8;
  client.add(2);
  move(300000);
  const out = await run();
  assert.equal(out.written, 1, 'the re-read copy is the same mail; only the second mail is new');
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
  assert.deepEqual(client.state.calls.headers, [[1, 1], [1, 2]]);
  const copies = db.prepare('SELECT uidvalidity, uid, message_id, vanished_at FROM mail_meta ORDER BY uidvalidity, uid').all();
  assert.deepEqual(copies.map((one) => [one.uidvalidity, one.uid, one.message_id, one.vanished_at === null]), [['7', 1, firstId, false], ['8', 1, firstId, true], ['8', 2, firstId + 1, true]]);
  assert.equal(mailIsVanished(db, firstId), false);
  assert.equal(readSyncState(db, 'mail').cursor.folders.INBOX.nextUid, 3);
});

test('when the server leaves the end of a header range out, the cursor waits behind it and the next round reads it again', async (t) => {
  const client = fakeClient();
  client.add(1);
  client.add(2);
  const read = client.readHeaders;
  client.readHeaders = async (folder, from, to) => {
    const rows = await read(folder, from, to);
    return client.state.calls.headers.length === 1 ? rows.filter((one) => one.uid === 1) : rows;
  };
  const { db, run, move } = setup(t, 'mail-sync-omitted', client);
  const first = await run();
  assert.deepEqual([first.written, first.caughtUp], [1, false]);
  assert.equal(readSyncState(db, 'mail').cursor.folders.INBOX.nextUid, 2, 'not UIDNEXT: the missing message is still ahead');
  move(300000);
  await run();
  assert.deepEqual(client.state.calls.headers, [[1, 2], [2, 2]]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
});

test('when the validity changes to an empty mailbox, the copies under the old numbers are retired', async (t) => {
  const client = fakeClient();
  client.add(1);
  const { db, run, move } = setup(t, 'mail-sync-validity-empty', client);
  await run();
  const id = db.prepare('SELECT id FROM messages').get().id;
  client.state.uidValidity = 9;
  client.state.messages.clear();
  move(300000);
  const retired = await run();
  assert.equal(mailIsVanished(db, id), true);
  assert.equal(readSyncState(db, 'mail').cursor.folders.INBOX.nextUid, 1);
  assert.equal(retired.restated, 1, 'and the round says that a copy changed, as the pages read their lists again for it');
});

test('when the server empties a folder, the copies under its numbers are retired, and the round says so', async (t) => {
  const client = fakeClient();
  client.add(1);
  client.add(2);
  const { db, run, move } = setup(t, 'mail-sync-emptied', client);
  await run();
  // The numbers of the folder are its own still; there is nothing under them any more.
  client.state.messages.clear();
  move(1800001);
  const emptied = await run();
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta WHERE uidvalidity = '7' AND vanished_at IS NOT NULL").get().n, 2, 'retired from the database alone: nothing is asked of a mailbox that has nothing');
  assert.equal(emptied.restated, 2, 'a change of read state as the pages read it, and said to be one');
});

test('a connection error backs off without another status call, and succeeds when the backoff ends', async (t) => {
  const client = fakeClient();
  client.add(1);
  client.state.statusError = new MailError('connection', 'mailbox connection failed');
  const { run, move } = setup(t, 'mail-sync-backoff', client);
  await assert.rejects(run(), (err) => err.kind === 'connection');
  assert.equal(client.state.calls.status, 1);
  client.state.statusError = null;
  move(60000);
  await assert.rejects(run(), (err) => err.kind === 'connection');
  assert.equal(client.state.calls.status, 1, 'no server call during backoff');
  move(240000);
  await run();
  assert.equal(client.state.calls.status, 2);
});

test('a mail with no From is stored under "（无发件人）" instead of stopping the folder: the mail after it is stored too', { timeout: 30000 }, async (t) => {
  const client = fakeClient();
  client.add(1, { from: [] });
  client.state.messages.get(1).raw = Buffer.from('To: Owner <owner@example.com>\r\nSubject: Made up 1\r\nMessage-ID: <mail-1@example.com>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nNothing from nobody.\r\n', 'utf8');
  client.add(2);
  const { db, run, move } = setup(t, 'mail-sync-no-from', client);
  const result = await run();
  assert.equal(result.written, 2, 'both are stored; one without a sender is not a reason to stop');
  assert.equal(result.caughtUp, true);
  assert.equal(db.prepare("SELECT title FROM conversations WHERE channel = 'mail' AND ext_id = '(no sender)'").get().title, '（无发件人）');
  const rows = db.prepare("SELECT id, text FROM messages WHERE channel = 'mail' ORDER BY id").all();
  assert.equal(rows.length, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta WHERE fetch_state = 'stored'").get().n, 2);
  // And the next folder syncs behind it.
  assert.equal(readSyncState(db, 'mail').cursor.folders.INBOX.nextUid, 3);
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta WHERE message_id = (SELECT id FROM messages WHERE channel = 'mail' ORDER BY id LIMIT 1) AND eml_path != ''").get().n, 1, 'the original is kept');
  const { mailboxPage } = await import('../../src/server/read/mailbox.js');
  const page = mailboxPage(db);
  assert.deepEqual(page.items.map((one) => one.subject).sort(), ['Made up 1', 'Made up 2'].sort());
  assert.equal(page.items.find((one) => one.subject === 'Made up 1').sender.name, '');
  // A header-only mail with no sender either: it is not a poison pill for the next round either.
  const big = client.add(3, { size: 40 * 1024 * 1024, from: [] });
  client.state.messages.get(3).size = 40 * 1024 * 1024;
  // The next poll is a few minutes later: without it the folder is not asked again at all.
  move(1800001);
  const later = await run();
  assert.equal(later.caughtUp, true);
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta WHERE fetch_state = 'headers'").get().n, 1);
  assert.equal(readSyncState(db, 'mail').cursor.folders.INBOX.nextUid, 4);
});

test('a deferred copy of an already stored mail takes away none of its words, its page or its files', { timeout: 30000 }, async (t) => {
  const client = fakeClient();
  client.add(1);
  // The stored copy has a body of its own, a page, an inline picture and an attached file.
  const full = multipartMail();
  client.state.messages.get(1).raw = full;
  client.state.messages.get(1).size = full.length;
  // The same mail again in another folder, whose original this round cannot afford.
  client.add(9, { folder: 'Favorites', messageId: 'made-up@example.com' });
  client.state.messages.get(9).raw = full;
  client.state.messages.get(9).size = full.length;
  const { db, config, run, move } = setup(t, 'mail-sync-deferred-duplicate', client);
  config.folders = ['INBOX'];
  config.dailyBytes = full.length + 20;
  await run();
  const before = db.prepare("SELECT text, html_sanitized, type, meta_json FROM messages WHERE channel = 'mail'").get();
  assert.ok(before.text.includes('请于明天17:00前'));
  assert.ok(before.html_sanitized.includes('请于明天17:00前'));
  const filesBefore = db.prepare("SELECT count(*) AS n FROM attachments").get().n;
  assert.equal(filesBefore, 2, 'the inline picture and the attached file');
  // A second copy of the same mail appears in another folder. Its original this round cannot be afforded, so it is
  // left header-only — and must not replace what the first gave.
  config.folders = ['INBOX', 'Favorites', '存档'];
  const again = await run();
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta").get().n, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta WHERE fetch_state = 'headers'").get().n, 1);
  const after = db.prepare("SELECT text, html_sanitized, type, meta_json FROM messages WHERE channel = 'mail'").get();
  assert.deepEqual(after, before, 'the mail keeps its body, its page and its meta');
  assert.equal(db.prepare("SELECT count(*) AS n FROM attachments").get().n, filesBefore, 'and its files');
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'attach:xlsx'").get().n > 0, true, 'and the words of its files in the index');
  // And it is not told of as new mail: a header copy is not new content.
  assert.equal(again.written, 0, 'nothing new to announce for a header-only copy');
  // A copy that fails parsing is no reason either: the first copy still reads as it did. The allowance is back for it.
  config.dailyBytes = 500 * 1024 * 1024;
  client.add(11, { folder: '存档', messageId: 'made-up@example.com' });
  // A mail whose text cannot be decoded at all: the parser refuses it, and the original is kept for download.
  client.state.messages.get(11).raw = Buffer.from('Content-Type: text/plain; charset="made-up-unknown"\r\nContent-Transfer-Encoding: base64\r\n\r\nAAAA');
  client.state.messages.get(11).size = client.state.messages.get(11).raw.length;
  // Its folder is polled on its own interval too: this round is after it.
  move(1800001);
  await run();
  assert.deepEqual(db.prepare("SELECT text, html_sanitized, type, meta_json FROM messages WHERE channel = 'mail'").get(), before);
  assert.equal(db.prepare("SELECT count(*) AS n FROM attachments").get().n, filesBefore);
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta WHERE fetch_state = 'failed'").get().n, 1, 'and the failed copy is kept as failed, not as the mail');
  // And once the allowance is there again, and the next poll comes, the deferred original arrives and the two copies agree.
  move(1800001);
  config.dailyBytes = 500 * 1024 * 1024;
  const arrived = await run();
  assert.equal(arrived.written, 0, 'a second copy of a mail that is already here is not news, although its original only came now');
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta WHERE fetch_state = 'stored'").get().n, 2);
  const healed = db.prepare("SELECT text, html_sanitized FROM messages WHERE channel = 'mail'").get();
  assert.equal(healed.text, before.text);
  assert.equal(healed.html_sanitized, before.html_sanitized);
});


test('a UIDVALIDITY change whose first round fails midway still retires the old copies once the folder is caught up', { timeout: 30000 }, async (t) => {
  const client = fakeClient();
  client.add(1, { flags: ['\\Seen'] });
  client.add(2, { flags: ['\\Seen'] });
  const { db, run, move } = setup(t, 'mail-sync-validity-interrupted', client);
  await run();
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta WHERE uidvalidity = '7' AND vanished_at IS NULL").get().n, 2);
  // The server gives the same mails new numbers, and the first read under them fails on the second.
  client.state.uidValidity = 8;
  client.state.fetchErrorUid = 2;
  const original = client.fetchRaw;
  let fail = true;
  client.fetchRaw = async (folder, uid) => {
    if (uid === 2 && fail) {
      fail = false;
      throw new Error('made-up failure after the first new header');
    }
    return original(folder, uid);
  };
  move(1800001);
  await assert.rejects(run(), /made-up failure after the first new header/);
  // The cursor holds the new validity already: a later round must not take that for "nothing to retire".
  assert.equal(readSyncState(db, 'mail').cursor.folders.INBOX.uidValidity, 8);
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta WHERE uidvalidity = '7' AND vanished_at IS NULL").get().n, 2, 'the old copies are still there while the folder is not caught up');
  move(1800001);
  const resumed = await run();
  const old = db.prepare("SELECT count(*) AS n FROM mail_meta WHERE uidvalidity = '7' AND vanished_at IS NULL").get().n;
  assert.equal(old, 0, 'the old numbers are retired once the folder is caught up, however many rounds that took');
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta WHERE uidvalidity = '7' AND vanished_at IS NOT NULL").get().n, 2, 'and they are marked, not deleted');
  assert.equal(resumed.restated, 2, 'the round says of it: what the pages read as read state changed');
  const live = db.prepare("SELECT count(*) AS n FROM mail_meta WHERE uidvalidity = '8' AND vanished_at IS NULL").get().n;
  assert.equal(live, 2);
});

test('a mail the server drops between the listing and the fetch is passed over: the round goes on, and the cursor passes it', { timeout: 30000 }, async (t) => {
  const client = fakeClient();
  client.add(1);
  client.add(2);
  // A large one, left header-only by the first round.
  client.add(3, { size: 40 * 1024 * 1024 });
  client.state.messages.get(3).size = 40 * 1024 * 1024;
  const original = client.fetchRaw;
  let drop = false;
  client.fetchRaw = async (folder, uid) => {
    if (drop && (uid === 1 || uid === 3)) throw new MailError('gone', 'made-up: no longer on the server');
    return original(folder, uid);
  };
  const { db, run, move } = setup(t, 'mail-sync-gone', client);
  // The first round lists uid 1 and finds it gone when its original is asked for.
  drop = true;
  client.state.messages.get(3).size = 100;
  const first = await run();
  assert.deepEqual([first.written, first.unparsed, first.caughtUp], [1, 0, true], 'the round is not failed by one mail that is not there');
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta WHERE uid = 1").get().n, 0, 'nothing is stored for a mail that is not there');
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta WHERE uid = 2").get().n, 1);
  assert.equal(readSyncState(db, 'mail').cursor.folders.INBOX.nextUid, 4, 'the cursor passes it');
  // And one that was header-only, and is gone when its original is finally asked for although the search still
  // lists it: the copy is retired, and the round goes on.
  const big = fakeClient();
  big.add(7, { size: 40 * 1024 * 1024 });
  big.state.messages.get(7).size = 40 * 1024 * 1024;
  const other = setup(t, 'mail-sync-gone-pending', big);
  await other.run();
  assert.equal(other.db.prepare("SELECT count(*) AS n FROM mail_meta WHERE uid = 7 AND fetch_state = 'headers'").get().n, 1);
  big.state.messages.get(7).size = 100;
  big.fetchRaw = async () => { throw new MailError('gone', 'made-up: no longer on the server'); };
  other.move(1800001);
  const later = await other.run();
  assert.equal(later.unparsed, 0);
  assert.equal(later.restated, 1, 'a copy retired is a change the pages show');
  assert.equal(other.db.prepare("SELECT count(*) AS n FROM mail_meta WHERE uid = 7 AND vanished_at IS NOT NULL").get().n, 1, 'the copy is retired');
  assert.equal(other.db.prepare("SELECT count(*) AS n FROM mail_meta WHERE uid = 7 AND fetch_state = 'headers' AND vanished_at IS NULL").get().n, 0);
});


test('a round says how many copies changed their read state, so that the pages can read their lists again', { timeout: 30000 }, async (t) => {
  const client = fakeClient();
  client.add(1);
  client.add(2);
  const { db, run, move } = setup(t, 'mail-sync-restated', client);
  assert.equal((await run()).restated, 0, 'new mail is not a change of read state: it is announced as new');
  // The owner reads one of them on the phone. The next flags pass sees it.
  move(1800001);
  client.state.messages.get(1).flags = ['\\Seen'];
  assert.equal((await run()).restated, 1);
  move(1800001);
  assert.equal((await run()).restated, 0, 'and nothing changed since');
  // Read again on the server: a change like any other.
  move(1800001);
  client.state.messages.get(1).flags = [];
  assert.equal((await run()).restated, 1);
  // A mail the server no longer has is retired by the next day's reconcile: its read state as the page reads it changed too.
  move(DAY);
  client.state.messages.delete(2);
  client.searchAll = async () => [1];
  assert.equal((await run()).restated, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_meta WHERE uid = 2 AND vanished_at IS NOT NULL").get().n, 1);
});

test('an original the server refuses to give holds back the mail behind it for nothing: its head is kept, the round goes on, and a later round asks for it again', { timeout: 30000 }, async (t) => {
  const client = fakeClient();
  client.add(1);
  client.add(2);
  // The server refuses the first mail's original in two rounds over, then gives it.
  let refusals = 2;
  const give = client.fetchRaw;
  client.fetchRaw = async (folder, uid) => {
    if (uid === 1 && refusals > 0) {
      refusals -= 1;
      throw new MailError('refused', 'mailbox server refused to give one mail');
    }
    return give(folder, uid);
  };
  const { db, run, move } = setup(t, 'mail-sync-refused', client);
  // The round is not failed by it. Both mails are new: each is announced once. And it says which mail it is.
  const first = await run();
  assert.deepEqual([first.written, first.caughtUp], [2, true]);
  const refusedId = db.prepare('SELECT message_id FROM mail_meta WHERE uid = 1').get().message_id;
  assert.deepEqual([Number(refusedId) > 0, first.refusedMessages], [true, [refusedId]]);
  // The mail behind it is stored whole. The refused one keeps its head, as a mail too large for the round keeps its.
  const rows = db.prepare('SELECT m.id, mm.uid, mm.fetch_state AS state FROM mail_meta mm JOIN messages m ON m.id = mm.message_id ORDER BY mm.uid').all();
  assert.deepEqual(rows.map((one) => [Number(one.uid), one.state]), [[1, 'headers'], [2, 'stored']]);
  assert.equal(db.prepare('SELECT text FROM messages WHERE id = ?').get(rows[0].id).text, 'Made up 1');
  assert.equal(readSyncState(db, 'mail').cursor.folders.INBOX.nextUid, 3, 'the cursor passes it');
  // A later round asks for that original again, and goes on without failing when it is refused again.
  move(300001);
  const second = await run();
  assert.deepEqual([second.written, second.refusedMessages], [0, [refusedId]]);
  assert.deepEqual(client.state.calls.raw, [2], 'the mail behind it was not asked for again, and the refused one was given nothing');
  // And stores it when the server gives it.
  move(300001);
  const third = await run();
  assert.deepEqual([third.written, third.refusedMessages], [1, []]);
  assert.deepEqual(client.state.calls.raw, [2, 1]);
  assert.equal(db.prepare('SELECT fetch_state AS state FROM mail_meta WHERE uid = 1').get().state, 'stored');
  assert.equal(db.prepare('SELECT text FROM messages WHERE id = ?').get(rows[0].id).text, '请于本周五17:00前提交第 1 号报表');
});

test('an original-only arrival is not new mail, but is reported so an open subject-only mail can be read again', { timeout: 30000 }, async (t) => {
  const client = fakeClient();
  const raw = Buffer.from([
    'From: Sender <sender@example.com>',
    'To: Owner <owner@example.com>',
    'Subject: Made up 1',
    'Date: Wed, 09 Dec 2026 10:00:00 +0800',
    'Content-Type: text/plain; charset=utf-8',
    '',
    '',
  ].join('\r\n'));
  client.add(1, { messageId: '', raw, size: raw.length });
  const give = client.fetchRaw;
  let refused = true;
  client.fetchRaw = async (folder, uid) => {
    if (refused) throw new MailError('refused', 'mailbox server refused to give one mail');
    return give(folder, uid);
  };
  const { db, run, move } = setup(t, 'mail-sync-original-only', client);
  const first = await run();
  assert.deepEqual([first.written, first.restated, first.originals], [1, 0, 0]);
  const before = db.prepare('SELECT m.id, m.text, mm.fetch_state AS state, mm.eml_path AS path FROM messages m JOIN mail_meta mm ON mm.message_id = m.id').get();
  assert.deepEqual([before.text, before.state, before.path], ['Made up 1', 'headers', '']);

  refused = false;
  move(300001);
  const second = await run();
  assert.deepEqual([second.written, second.restated, second.originals], [0, 0, 1]);
  assert.deepEqual(second.conversations, [first.conversations[0]], 'the event names the already-open conversation');
  const after = db.prepare('SELECT m.text, mm.fetch_state AS state, mm.eml_path AS path FROM messages m JOIN mail_meta mm ON mm.message_id = m.id').get();
  assert.equal(after.text, before.text, 'no shown words changed');
  assert.equal(after.state, 'stored');
  assert.notEqual(after.path, '', 'the original is now available');
});

test('a failed parse on a second folder copy reports the first original becoming available without calling it new mail', { timeout: 30000 }, async (t) => {
  const client = fakeClient();
  client.add(1);
  const give = client.fetchRaw;
  client.fetchRaw = async (folder, uid) => {
    if (uid === 1) throw new MailError('refused', 'mailbox server refused to give one mail');
    return give(folder, uid);
  };
  const { db, config, run, move } = setup(t, 'mail-sync-original-failed-second-copy', client);
  await run();
  const before = db.prepare('SELECT eml_path AS path FROM mail_meta WHERE uid = 1').get();
  assert.equal(before.path, '');
  client.add(2, { folder: '存档', messageId: 'mail-1@example.com', raw: Buffer.from('Content-Type: text/plain; charset="made-up-unknown"\r\nContent-Transfer-Encoding: base64\r\n\r\nAAAA') });
  config.folders = ['INBOX', '存档'];
  move(1800001);
  const out = await run();
  assert.equal(out.unparsed, 1);
  assert.deepEqual([out.written, out.originals], [0, 1], 'the failed second copy keeps an original for download but says nothing new');
  const copy = db.prepare("SELECT fetch_state AS state, eml_path AS path FROM mail_meta WHERE folder = '存档'").get();
  assert.equal(copy.state, 'failed');
  assert.notEqual(copy.path, '');
});

test('only a refusal is passed over: a line that is lost while an original is asked for fails the round, and nothing is stored for it', { timeout: 30000 }, async (t) => {
  for (const kind of ['connection', 'timeout', 'auth', 'server']) {
    const client = fakeClient();
    client.add(1);
    client.add(2);
    const give = client.fetchRaw;
    let asked = 0;
    client.fetchRaw = async (folder, uid) => {
      asked += 1;
      if (uid === 1) throw new MailError(kind, `made-up ${kind} failure`);
      return give(folder, uid);
    };
    const { db, run } = setup(t, `mail-sync-line-lost-${kind}`, client);
    await assert.rejects(run(), (err) => err instanceof MailError && err.kind === kind, kind);
    assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE channel = 'mail'").get().n, 0, kind);
    // Asked once, for the first mail; the second was never reached, and nothing was downloaded.
    assert.deepEqual([asked, client.state.calls.raw], [1, []], kind);
    assert.equal(readSyncState(db, 'mail').cursor.folders?.INBOX?.nextUid, undefined, `${kind}: the cursor did not move`);
  }
});

test('a copy whose original the server keeps refusing does not hold the only place a folder has for asking: the others take their turn', { timeout: 30000 }, async (t) => {
  const client = fakeClient();
  // A mail the server never gives, and a large one whose original the first round leaves for later.
  client.add(1);
  client.add(2, { size: 40 * 1024 * 1024 });
  client.state.messages.get(2).size = 40 * 1024 * 1024;
  const give = client.fetchRaw;
  client.fetchRaw = async (folder, uid) => {
    if (uid === 1) throw new MailError('refused', 'mailbox server refused to give one mail');
    return give(folder, uid);
  };
  const { db, run, move } = setup(t, 'mail-sync-refused-turn', client);
  const state = (uid) => db.prepare('SELECT fetch_state AS state FROM mail_meta WHERE uid = ?').get(uid)?.state;
  // The first round: one is refused, two is too large for the round. Both are only heads.
  const first = await run();
  assert.deepEqual([first.written, first.refusedMessages.length, state(1), state(2)], [2, 1, 'headers', 'headers']);
  // The round after asks for the refused one again (it is the older head), and it goes to the back of the line.
  move(1800001);
  const second = await run();
  assert.deepEqual([second.written, second.refusedMessages.length], [0, 1]);
  assert.deepEqual([state(1), state(2)], ['headers', 'headers']);
  // The round after that asks for the other one, and gets it.
  move(1800001);
  const third = await run();
  assert.deepEqual([third.written, third.refusedMessages.length], [1, 0], 'the large one is fetched; the refused one is not asked for in this round');
  assert.deepEqual([state(1), state(2)], ['headers', 'stored']);
  // And the one that is refused is asked for again the round after that.
  move(1800001);
  const fourth = await run();
  assert.deepEqual([fourth.written, fourth.refusedMessages.length], [0, 1]);
  assert.deepEqual(client.state.calls.raw, [2], 'the refused one was given nothing, ever');
});

test('a round that fails after it changed what is read says so with its failure: the pages are told of the change all the same', { timeout: 30000 }, async (t) => {
  const client = fakeClient();
  client.add(1);
  client.add(5, { folder: '存档' });
  const { config, db, run, move } = setup(t, 'mail-sync-restated-failed', client);
  config.folders = ['INBOX', '存档'];
  await run();
  // The owner reads the first mail on the phone; then, in the same round, the line drops before the second folder is asked.
  move(1800001);
  client.state.messages.get(1).flags = ['\\Seen'];
  const statusOf = client.status;
  client.status = async (folder) => {
    if (folder === '存档') throw new MailError('connection', 'mailbox connection failed');
    return statusOf(folder);
  };
  await assert.rejects(run(), (err) => err instanceof MailError && err.kind === 'connection' && err.restated === 1, 'the failure carries what the round had already changed');
  assert.equal(db.prepare('SELECT seen FROM mail_meta WHERE uid = 1').get().seen, 1, 'the change itself is committed');
  // A round that fails before it changes anything carries nothing.
  await assert.rejects(run(), (err) => err instanceof MailError && err.restated === undefined);
});

test('a failure while saving the backoff still carries the read-state change committed earlier in the round', { timeout: 30000 }, async (t) => {
  const client = fakeClient();
  client.add(1);
  client.add(5, { folder: '存档' });
  const { config, db, run, move } = setup(t, 'mail-sync-restated-backoff-save-fails', client);
  config.folders = ['INBOX', '存档'];
  await run();
  move(1800001);
  client.state.messages.get(1).flags = ['\\Seen'];
  const statusOf = client.status;
  client.status = async (folder) => {
    if (folder === '存档') throw new MailError('connection', 'mailbox connection failed');
    return statusOf(folder);
  };
  // writeSyncState uses INSERT ... ON CONFLICT DO UPDATE. This trigger fails only the catch block's save, after the
  // INBOX flags transaction has committed; ordinary saves still have backoffUntil = 0 and pass.
  db.exec(`CREATE TRIGGER fail_mail_backoff_save BEFORE UPDATE ON sync_state
    WHEN NEW.channel = 'mail' AND json_extract(NEW.cursor, '$.backoffUntil') > 0
    BEGIN SELECT RAISE(ABORT, 'made-up backoff save failed'); END`);
  await assert.rejects(run(), (err) => /made-up backoff save failed/.test(err.message) && err.restated === 1);
  assert.equal(db.prepare('SELECT seen FROM mail_meta WHERE uid = 1').get().seen, 1, 'the committed flags change is not rolled back');
});
