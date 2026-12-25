import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DatabaseFileError, isDamageCode, openDatabase, openThreadConnection, migrate } from '../../src/db/index.js';
import { MIGRATIONS } from '../../src/db/migrations.js';
import { KINDS, SEED } from '../../src/todo/rules.js';
import { fixture, freshDbFile, lockFileFromAnotherThread, migrated } from '../helpers.js';

const PAGE = 4096;

/** What a refusal of a damaged file looks like: the workbench's own error, saying so. */
const damaged = (words = /database file is damaged/) => (err) => err instanceof DatabaseFileError && words.test(err.message);

/** The names of the tables of a database, in order. */
const tablesOf = (db) => db.prepare("select name from sqlite_master where type = 'table' order by name").all().map((r) => r.name);

test('migrate applies every migration once and records it', () => {
  const db = openDatabase(':memory:');
  assert.deepEqual(migrate(db).applied, MIGRATIONS.map((m) => m.id));
  assert.deepEqual(migrate(db).applied, []);
  const tables = tablesOf(db);
  for (const t of ['account', 'audit_log', 'schema_migrations', 'sessions', 'settings']) assert.ok(tables.includes(t), t);
});

test('the second migration makes the tables the messages are kept in', () => {
  const db = migrated();
  for (const t of ['attachments', 'categories', 'category_items', 'conversations', 'messages', 'messages_fts', 'people', 'stars', 'sync_state']) {
    assert.ok(tablesOf(db).includes(t), t);
  }
  const columns = (table) => db.prepare(`pragma table_info(${table})`).all().map((c) => c.name);
  // `read_seq` and `peer_id` came with the third migration, `new_since` with the fifth (see the tests after this one).
  assert.deepEqual(columns('conversations'), ['id', 'channel', 'ext_id', 'type', 'title', 'category_id', 'pinned', 'muted', 'last_read_at', 'last_msg_at', 'updated_at', 'read_seq', 'peer_id', 'new_since']);
  assert.deepEqual(columns('people'), ['id', 'channel', 'ext_id', 'name', 'dept', 'is_self']);
  assert.deepEqual(columns('messages'), ['id', 'channel', 'conv_id', 'ext_uid', 'sender_id', 'sender_name', 'sent_at', 'type', 'text', 'meta_json', 'quote_json', 'mentions_json', 'at_me', 'is_self', 'is_revoked', 'html_sanitized', 'archive_id', 'synced_at']);
  assert.deepEqual(columns('attachments'), ['id', 'message_id', 'kind', 'filename', 'ext', 'mime', 'size', 'md5', 'source', 'local_path', 'part_ref', 'cid', 'width', 'height']);
  assert.deepEqual(columns('stars'), ['message_id', 'at']);
  assert.deepEqual(columns('sync_state'), ['channel', 'cursor', 'last_run_at', 'last_ok_at', 'last_error', 'status', 'progress', 'detail']);
  // The index of the messages is a full-text table of the seven fields a search can hit.
  assert.deepEqual(db.prepare("select name from pragma_table_info('messages_fts')").all().map((c) => c.name), ['body', 'voice', 'ocr', 'quote_text', 'attach', 'person', 'conv']);
  // It keeps no copy of the text: the terms are all it holds, a quarter of the database otherwise. A row can still be taken out of it by its id.
  assert.equal(db.prepare("select count(*) as n from sqlite_master where name = 'messages_fts_content'").get().n, 0);
  const put = db.prepare('INSERT INTO messages_fts (rowid, body) VALUES (?, ?)');
  put.run(1, '安 全 生 产');
  put.run(2, '安 排 完 成');
  db.exec('DELETE FROM messages_fts WHERE rowid = 1');
  assert.deepEqual(db.prepare('SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?').all('"安 全"').map((row) => row.rowid), []);
  // The same message cannot be in a channel twice, nor a conversation, nor a person.
  const unique = (table) => db.prepare(`pragma index_list(${table})`).all().filter((i) => i.unique).length;
  assert.ok(unique('messages') >= 1 && unique('conversations') >= 1 && unique('people') >= 1);
});

test('the third migration keeps where each conversation was read to and who is at the other end, and the indexes the pages read by', () => {
  const db = migrated();
  const columns = (table) => db.prepare(`pragma table_info(${table})`).all().map((c) => ({ name: c.name, notNull: c.notnull, default: c.dflt_value }));
  const added = columns('conversations').slice(-3, -1);
  assert.deepEqual(added, [
    { name: 'read_seq', notNull: 1, default: '0' },
    { name: 'peer_id', notNull: 0, default: null },
  ]);
  // `peer_id` points at a contact: a conversation cannot name one that is not there.
  assert.deepEqual(db.prepare('pragma foreign_key_list(conversations)').all().map((f) => [f.from, f.table]).sort(), [
    ['category_id', 'categories'],
    ['peer_id', 'people'],
  ]);
  const index = (name) => db.prepare(`pragma index_info(${name})`).all().map((c) => c.name);
  // As the sixth migration remade it, with the moment the message was sent in it (see the test of that migration).
  assert.deepEqual(index('messages_by_arrival'), ['conv_id', 'archive_id', 'sent_at', 'is_self', 'type', 'at_me']);
  assert.deepEqual(index('messages_by_sender'), ['sender_id', 'sent_at']);
  assert.deepEqual(index('conversations_by_peer'), ['peer_id']);
  // A conversation starts with everything in it after the moment it was made.
  const insert = db.prepare("INSERT INTO conversations (channel, ext_id, type, updated_at) VALUES ('wecom', 'c1', 'group', 1)");
  insert.run();
  const row = db.prepare("SELECT read_seq, peer_id FROM conversations WHERE ext_id = 'c1'").get();
  assert.equal(row.read_seq, 0);
  assert.equal(row.peer_id, null);
});

test('the fifth migration gives every conversation a floor under what is new, and none of them had one', () => {
  const db = migrated();
  const [floor] = db.prepare('pragma table_info(conversations)').all().slice(-1);
  assert.deepEqual({ name: floor.name, notNull: floor.notnull, default: floor.dflt_value }, { name: 'new_since', notNull: 1, default: '0' });
  db.prepare("INSERT INTO conversations (channel, ext_id, type, updated_at) VALUES ('qmx', 'g1', 'group', 1)").run();
  assert.equal(db.prepare("SELECT new_since FROM conversations WHERE ext_id = 'g1'").get().new_since, 0);
});

test('a database that has only the tables of the first version gets the new ones too', () => {
  // As the workbench of v0 left it: the first migration applied and recorded.
  const db = openDatabase(freshDbFile(path.join(fixture('db'), 'v0-only.db')));
  db.exec(MIGRATIONS[0].sql);
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(MIGRATIONS[0].id, Date.now());
  assert.deepEqual(migrate(db).applied, ['002_message_base', '003_reading', '004_feed_order', '005_new_since', '006_arrival_floor', '007_todos', '008_mail', '009_delegated', '010_ai_passes', '011_ask']);
  for (const t of ['conversations', 'messages', 'messages_fts', 'sync_state']) assert.ok(tablesOf(db).includes(t), t);
  db.close();
});

test('a database that the second version filled is added to without losing a row or what the owner chose', () => {
  // As the workbench of the first segment left it: the tables of the second migration, with messages in them.
  const db = openDatabase(freshDbFile(path.join(fixture('db'), 'v1a-first-segment.db')));
  db.exec(MIGRATIONS[1].sql);
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  for (const { id } of MIGRATIONS.slice(0, 2)) db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(id, Date.now());
  db.prepare("INSERT INTO conversations (channel, ext_id, type, title, pinned, last_msg_at, updated_at) VALUES ('wecom', 'c1', 'group', '安全生产群', 1, 500, 1)").run();
  db.prepare("INSERT INTO people (channel, ext_id, name) VALUES ('wecom', 'p1', '张三')").run();
  db.prepare("INSERT INTO messages (channel, conv_id, ext_uid, sender_id, sent_at, type, text, archive_id, synced_at) VALUES ('wecom', 1, 'a/1/1', 1, 500, 'text', '请查收', 1, 1)").run();
  assert.deepEqual(migrate(db).applied, ['003_reading', '004_feed_order', '005_new_since', '006_arrival_floor', '007_todos', '008_mail', '009_delegated', '010_ai_passes', '011_ask']);
  assert.deepEqual(JSON.parse(JSON.stringify(db.prepare('SELECT title, pinned, last_msg_at, read_seq, peer_id FROM conversations').all())), [{ title: '安全生产群', pinned: 1, last_msg_at: 500, read_seq: 0, peer_id: null }]);
  assert.equal(db.prepare('SELECT text FROM messages').get().text, '请查收');
  // The contact can now be named as the one at the other end.
  db.prepare("INSERT INTO conversations (channel, ext_id, type, title, updated_at, peer_id) VALUES ('wecom', 'c2', 'single', '张三', 1, 1)").run();
  assert.equal(db.prepare("SELECT peer_id FROM conversations WHERE ext_id = 'c2'").get().peer_id, 1);
  db.close();
});

test('a file database gets WAL, foreign keys and a 15 second busy timeout', () => {
  const db = openDatabase(freshDbFile(path.join(fixture('db'), 'unit.db')));
  assert.equal(db.prepare('pragma journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare('pragma foreign_keys').get().foreign_keys, 1);
  assert.equal(db.prepare('pragma busy_timeout').get().timeout, 15000);
  db.close();
});

test('a file that is not a database at all is refused and left untouched', () => {
  const file = path.join(fixture('db'), 'corrupt.db');
  const garbage = Buffer.from('this is not a sqlite database. '.repeat(300));
  writeFileSync(file, garbage);
  assert.throws(() => openDatabase(file), damaged());
  assert.deepEqual(readFileSync(file), garbage);
});

// A healthy database is never an empty file: SQLite writes its first page the
// moment a database takes WAL mode. One that exists and was empty used to be
// taken for a new one: the migrations ran on it again and what it had held was
// gone without a word.

test('a database file that exists and is empty is refused, and left as it is', () => {
  const file = path.join(fixture('db'), 'empty.db');
  for (const suffix of ['', '-wal', '-shm']) writeFileSync(file + suffix, Buffer.alloc(0));
  assert.throws(() => openDatabase(file), (err) => err instanceof DatabaseFileError && /database file is empty/.test(err.message));
  assert.equal(statSync(file).size, 0);
});

test('a database that was cut short, or had a page spoiled, is refused before anything is written to it', () => {
  const good = readFileSync(healthyFile('healthy.db'));
  assert.ok(good.length > 40 * PAGE, `the healthy file is only ${good.length} bytes`);
  const spoiled = Buffer.from(good);
  for (let i = 9 * PAGE; i < 10 * PAGE; i += 1) spoiled[i] = (i * 31 + 17) % 251;
  const zeroed = Buffer.from(good);
  zeroed.fill(0, 9 * PAGE, 10 * PAGE);
  // As a backup copy looks: no write-ahead log. Taking WAL mode writes the first page of such a file,
  // so the check has to come before that, or a damaged backup would be changed before it was refused.
  const spoiledBackup = Buffer.from(readFileSync(healthyBackupFile('healthy-backup.db')));
  for (let i = 9 * PAGE; i < 10 * PAGE; i += 1) spoiledBackup[i] = (i * 31 + 17) % 251;
  const cases = [
    ['cut', good.subarray(0, 20 * PAGE)],
    ['spoiled', spoiled],
    ['zeroed', zeroed],
    ['spoiled-backup', spoiledBackup],
  ];
  for (const [name, bytes] of cases) {
    const file = path.join(fixture('db'), `${name}.db`);
    for (const suffix of ['-wal', '-shm']) writeFileSync(file + suffix, Buffer.alloc(0));
    writeFileSync(file, bytes);
    assert.throws(() => openDatabase(file), damaged(), name);
    assert.deepEqual(readFileSync(file), Buffer.from(bytes), `${name}: the file was written to`);
  }
});

test('a fault that quick_check reports in words is refused too', () => {
  // Not every fault makes SQLite give up with an error; some it writes down.
  const bytes = Buffer.from(readFileSync(healthyBackupFile('freelist.db', true)));
  assert.ok(bytes.readUInt32BE(36) > 0, 'the file has free pages');
  // The header says there are none.
  bytes.writeUInt32BE(0, 36);
  const file = path.join(fixture('db'), 'freelist-fault.db');
  writeFileSync(file, bytes);
  assert.throws(() => openDatabase(file), damaged(/Freelist/));
  assert.deepEqual(readFileSync(file), bytes);
});

test('a damaged file is left exactly as it was, write-ahead log and all', () => {
  // As a process killed before a checkpoint leaves it: the first pages in the main file, later ones in the log.
  const live = healthyFile('log-source.db');
  const copy = path.join(fixture('db'), 'log-damaged.db');
  const db = openDatabase(live);
  const insert = db.prepare('insert into t (v) values (?)');
  for (let i = 0; i < 400; i += 1) insert.run(`${i}:`.padEnd(290, 'y'));
  for (const suffix of ['', '-wal', '-shm']) copyFileSync(live + suffix, copy + suffix);
  db.close();
  const main = readFileSync(copy);
  for (let i = 9 * PAGE; i < 10 * PAGE; i += 1) main[i] = (i * 31 + 17) % 251;
  writeFileSync(copy, main);
  const log = readFileSync(copy + '-wal');
  assert.ok(log.length > 0, 'there are frames in the log');
  assert.throws(() => openDatabase(copy), damaged());
  // A connection that could write would put the log into the file and remove it as it closes.
  assert.ok(existsSync(copy + '-wal'), 'the write-ahead log was removed');
  assert.equal(statSync(copy + '-wal').size, log.length, 'the write-ahead log was written to');
  assert.deepEqual(readFileSync(copy + '-wal'), log);
  assert.deepEqual(readFileSync(copy), main, 'the main file was written to');
});

test('a database whose pages are all still in its write-ahead log, as after a crash, is taken as it is', () => {
  // Nothing is closed before the copies are taken: that is what a process killed before its first checkpoint leaves.
  const live = healthyFile('crash-source.db', 50);
  const crashed = path.join(fixture('db'), 'crashed.db');
  const db = openDatabase(live);
  migrate(db);
  for (const suffix of ['', '-wal', '-shm']) copyFileSync(live + suffix, crashed + suffix);
  db.close();
  assert.ok(statSync(crashed).size > 0);
  const again = openDatabase(crashed);
  assert.deepEqual(migrate(again).applied, []);
  // The tables of the migrations are there, and the one the file came with.
  assert.deepEqual(tablesOf(again).filter((name) => name !== 't'), tablesOf(migrated()));
  assert.ok(again.prepare('select count(*) as n from t').get().n > 0);
  again.close();
});

// A database that is merely locked is well. Calling it damaged would send the
// owner to restore a backup for nothing, and lose what came after it.

test('a healthy database that is locked for a moment is waited for, not called damaged', async (t) => {
  const file = healthyBackupFile('locked-a-while.db');
  // A second held, and more than half of it asked for: a busy machine may take a moment to get from the lock to the call.
  await lockFileFromAnotherThread(t, file, 1000);
  const started = performance.now();
  const db = openDatabase(file, { busyTimeoutMs: 5000 });
  assert.ok(performance.now() - started >= 600, 'it waited for the lock instead of giving up');
  assert.deepEqual(migrate(db).applied, MIGRATIONS.map((m) => m.id));
  db.close();
});

test('a database that stays locked is reported as locked, not as damaged, and left as it is', async (t) => {
  const file = healthyBackupFile('locked-too-long.db');
  const before = readFileSync(file);
  await lockFileFromAnotherThread(t, file, 1500);
  assert.throws(
    () => openDatabase(file, { busyTimeoutMs: 200 }),
    (err) => !(err instanceof DatabaseFileError) && /database is locked/.test(err.message),
  );
  assert.deepEqual(readFileSync(file), before);
});

// Taking WAL mode needs the file to itself, and only happens on a first start
// or on a copy just put back, which is in rollback mode. What the workbench
// does meanwhile depends on what the other connection holds.

test('a read left open elsewhere is waited for at the step that takes WAL mode', async (t) => {
  // Readers are let in by a read, so the look passes; the switch waits for the busy timeout set before it. With the
  // timeout set after it, the switch failed at once.
  const file = healthyBackupFile('locked-at-wal.db');
  await lockFileFromAnotherThread(t, file, 1000, 'read');
  const started = performance.now();
  const db = openDatabase(file, { busyTimeoutMs: 5000 });
  assert.ok(performance.now() - started >= 600, 'it waited for the read instead of giving up');
  assert.equal(db.prepare('pragma journal_mode').get().journal_mode, 'wal');
  db.close();
});

test('a write in progress elsewhere is not waited for: SQLite answers locked at once', async (t) => {
  // Not something the timeout can change: SQLite gives up at once where waiting could deadlock two connections.
  const file = healthyBackupFile('locked-by-a-write.db');
  const before = readFileSync(file);
  await lockFileFromAnotherThread(t, file, 1000, 'write');
  const started = performance.now();
  assert.throws(() => openDatabase(file, { busyTimeoutMs: 5000 }), (err) => !(err instanceof DatabaseFileError) && /database is locked/.test(err.message));
  assert.ok(performance.now() - started < 600, 'it did not wait');
  assert.deepEqual(readFileSync(file), before);
});

test('an answer of SQLite that means damage is known by its low byte', () => {
  // node:sqlite hands out the extended code, whose upper bits only say where it came from.
  for (const code of [11, 267, 523, 779, 26]) assert.equal(isDamageCode(code), true, String(code));
  for (const code of [5, 8, 776, 10, 14, 19, 787, 2067, undefined]) assert.equal(isDamageCode(code), false, String(code));
});

test('a rollback-mode file with a hot journal is refused in the words of SQLite and left as it is', async (t) => {
  // A write that was cut off before its commit or its rollback. The workbench's own database is WAL and never
  // has one: this is a file put there by hand. Rolling the journal back means writing, which the look never does.
  const live = path.join(fixture('db'), 'hot-source.db');
  const hot = path.join(fixture('db'), 'hot.db');
  const writer = new DatabaseSync(live);
  t.after(() => writer.close());
  writer.exec('pragma cache_size = 2');
  writer.exec('drop table if exists t');
  writer.exec('create table t (v text)');
  writer.prepare('insert into t values (?)').run('before');
  writer.exec('BEGIN IMMEDIATE');
  const insert = writer.prepare('insert into t values (?)');
  // Well past two pages of cache, so that the journal is on disk in full, header and all.
  for (let i = 0; i < 400; i += 1) insert.run(`${i}:`.padEnd(290, 'y'));
  copyFileSync(live, hot);
  copyFileSync(`${live}-journal`, `${hot}-journal`);
  writer.exec('ROLLBACK');
  const before = [readFileSync(hot), readFileSync(`${hot}-journal`)];
  assert.equal(before[1].subarray(0, 8).toString('hex'), 'd9d505f920a163d7', 'the journal is one SQLite honours');
  assert.throws(() => openDatabase(hot), (err) => !(err instanceof DatabaseFileError) && err.errcode === 776 && /readonly/.test(err.message));
  assert.deepEqual([readFileSync(hot), readFileSync(`${hot}-journal`)], before);
});

test('a file that did not exist is opened as a new database, and is not left empty', () => {
  const file = path.join(fixture('db'), 'first.db');
  // The last run's file is moved aside by renaming it over the run before that, so this path does not exist again. Nothing is deleted.
  if (existsSync(file)) renameSync(file, path.join(fixture('db'), 'first-earlier.db'));
  assert.equal(existsSync(file), false);
  const db = openDatabase(file);
  migrate(db);
  db.close();
  assert.ok(statSync(file).size > PAGE);
  // The next start finds a database, not an empty file.
  const again = openDatabase(file);
  assert.deepEqual(migrate(again).applied, []);
  assert.deepEqual(tablesOf(again), tablesOf(migrated()));
  again.close();
});

test('freshDbFile gives a database with nothing in it, over whatever was there', () => {
  const file = freshDbFile(path.join(fixture('db'), 'unit.db'));
  const db = openDatabase(file);
  assert.deepEqual(migrate(db).applied, MIGRATIONS.map((m) => m.id));
  db.exec('create table leftover (x)');
  db.close();
  const again = openDatabase(freshDbFile(file));
  assert.deepEqual(migrate(again).applied, MIGRATIONS.map((m) => m.id));
  assert.equal(again.prepare("select count(*) as n from sqlite_master where name = 'leftover'").get().n, 0);
  again.close();
});

/** A healthy database file with a table of `rows` rows, closed. */
function healthyFile(name, rows = 3000) {
  const file = freshDbFile(path.join(fixture('db'), name));
  const db = openDatabase(file);
  fill(db, rows);
  db.close();
  return file;
}

/** The same, in rollback mode with no write-ahead log: what a backup copy looks like. With `free`, some rows are deleted again, so it has free pages. */
function healthyBackupFile(name, free = false) {
  const file = freshDbFile(path.join(fixture('db'), name));
  const db = new DatabaseSync(file);
  fill(db, 3000);
  if (free) db.exec('delete from t where rowid > 100');
  db.close();
  return file;
}

function fill(db, rows) {
  db.exec('create table t (v text)');
  const insert = db.prepare('insert into t (v) values (?)');
  // One transaction: a row at a time would put the file on disk for every row.
  db.exec('begin');
  for (let i = 0; i < rows; i += 1) insert.run(`${i}:`.padEnd(290, 'x'));
  db.exec('commit');
}

test('the connection of the importing thread has the two settings every connection of the workbench has, and takes the file as the main thread vouched for it', () => {
  const file = freshDbFile(path.join(fixture('db'), 'thread-connection.db'));
  const main = openDatabase(file);
  migrate(main);
  const thread = openThreadConnection(file);
  assert.equal(thread.prepare('pragma busy_timeout').get().timeout, 15000);
  assert.equal(thread.prepare('pragma foreign_keys').get().foreign_keys, 1);
  // It writes what the main thread reads: they share the file, not the connection.
  thread.prepare("INSERT INTO settings (key, value) VALUES ('from-the-thread', '1')").run();
  assert.equal(main.prepare("SELECT value FROM settings WHERE key = 'from-the-thread'").get().value, '1');
  thread.close();
  main.close();
});

test('the fourth migration makes the index the feed is read by: the time of a message and its id', () => {
  const db = migrated();
  db.close();
  const again = migrated();
  assert.deepEqual(again.prepare(`pragma index_info(messages_by_sent)`).all().map((c) => c.name), ['sent_at', 'id']);
  again.close();
});
test('the sixth migration remakes the index of the arrival number with the moment a message was sent in it, and nothing else moves', () => {
  // As the workbench of the first segment with the floor left it: five migrations applied and recorded, and messages in it.
  const db = openDatabase(freshDbFile(path.join(fixture('db'), 'before-the-index.db')));
  for (const { id, sql } of MIGRATIONS.slice(0, 5)) {
    db.exec(sql);
    db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
    db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(id, Date.now());
  }
  const index = () => db.prepare('pragma index_info(messages_by_arrival)').all().map((c) => c.name);
  assert.deepEqual(index(), ['conv_id', 'archive_id', 'is_self', 'type', 'at_me'], 'as the third migration made it');
  db.prepare("INSERT INTO conversations (channel, ext_id, type, title, pinned, last_msg_at, updated_at) VALUES ('wecom', 'c1', 'group', '安全生产群', 1, 500, 1)").run();
  db.prepare("INSERT INTO messages (channel, conv_id, ext_uid, sent_at, type, text, archive_id, synced_at) VALUES ('wecom', 1, 'a/1/1', 500, 'text', '请查收', 1, 1)").run();
  assert.deepEqual(migrate(db).applied, ['006_arrival_floor', '007_todos', '008_mail', '009_delegated', '010_ai_passes', '011_ask']);
  assert.deepEqual(index(), ['conv_id', 'archive_id', 'sent_at', 'is_self', 'type', 'at_me']);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'messages_by_arrival'").get().n, 1, 'one index of that name, not two');
  assert.deepEqual(db.prepare('SELECT text, pinned FROM messages m JOIN conversations c ON c.id = m.conv_id').all().map((row) => [row.text, row.pinned]), [['请查收', 1]], 'nothing else moved');
  db.close();
});
test('the seventh migration makes the tables of to-dos, and seeds the book of rules', () => {
  const db = migrated();
  for (const table of ['todos', 'todo_sources', 'todo_events', 'candidate_log', 'rules', 'senders_stats', 'ai_jobs', 'reminders', 'todo_state', 'todo_blacklist']) {
    assert.ok(tablesOf(db).includes(table), table);
  }
  const columns = (table) => db.prepare(`pragma table_info(${table})`).all().map((c) => c.name);
  assert.deepEqual(columns('todos'), ['id', 'status', 'title', 'kind', 'detail', 'due_at', 'due_text', 'priority', 'owner_is_me', 'deliverable', 'deliver_to', 'confidence', 'rule_score', 'tier', 'reason', 'basis', 'fingerprint', 'from_message_id', 'merged_into', 'snooze_until', 'done_at', 'dismissed_reason', 'created_at', 'updated_at', 'assignee', 'evidence_at']);
  assert.deepEqual(columns('candidate_log'), ['message_id', 'rule_score', 'tier', 'hits_json', 'due_at', 'due_text', 'fingerprint', 'scored_at', 'sent_at', 'attempts', 'errors', 'model_json', 'decided_at', 'todo_id', 'assignee', 'others']);
  assert.deepEqual(columns('rules'), ['id', 'kind', 'pattern', 'enabled', 'builtin', 'hits', 'confirmed', 'false_alarms', 'created_at']);
  assert.deepEqual(columns('reminders'), ['id', 'todo_id', 'kind', 'text', 'notify_at', 'status', 'created_at', 'sent_at']);
  assert.deepEqual(columns('ai_jobs'), ['id', 'kind', 'status', 'model', 'input_hash', 'items', 'input_tokens', 'output_tokens', 'took_ms', 'error', 'at', 'model_id']);
  // What a status or a role may be is the database's to say.
  const refused = (sql) => assert.throws(() => db.exec(sql), /CHECK/);
  refused("INSERT INTO todos (status, title, tier, created_at, updated_at) VALUES ('later', 'x', 'high', 1, 1)");
  refused("INSERT INTO todos (status, title, tier, created_at, updated_at) VALUES ('pending', 'x', 'surely', 1, 1)");
  refused("INSERT INTO rules (kind, pattern, created_at) VALUES ('mood', 'x', 1)");
  // The seed: four kinds, every word built in and on, no word twice.
  const byKind = db.prepare('SELECT kind, count(*) AS n, sum(builtin) AS builtin, sum(enabled) AS on_ FROM rules GROUP BY kind ORDER BY kind').all();
  assert.deepEqual(byKind.map((row) => [row.kind, Number(row.n) > 0, Number(row.builtin) === Number(row.n), Number(row.on_) === Number(row.n)]), [['ack', true, true, true], ['action', true, true, true], ['negation', true, true, true], ['time', true, true, true]]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM (SELECT kind, pattern FROM rules GROUP BY kind, pattern HAVING count(*) > 1)').get().n, 0, 'no word is in the book twice under one kind');
  // The seed is the rule book's own list, and nothing else.
  const inTheBook = new Set(db.prepare('SELECT kind, pattern FROM rules').all().map((row) => `${row.kind}:${row.pattern}`));
  const seeded = Object.entries(SEED).flatMap(([kind, words]) => words.map((word) => `${kind}:${word}`));
  assert.deepEqual([...inTheBook].sort(), [...new Set(seeded)].sort());
  assert.equal(new Set(seeded).size, seeded.length, 'no word is in the seed twice under one kind');
  for (const kind of KINDS) assert.ok(SEED[kind].length > 0, kind);
  for (const words of Object.values(SEED)) for (const word of words) assert.equal(word.trim(), word, JSON.stringify(word));
});

test('the eighth migration keeps every mail copy under its source key, joined to one logical message', () => {
  const db = migrated();
  assert.ok(MIGRATIONS.some((one) => one.id === '009_delegated'));
  assert.ok(tablesOf(db).includes('mail_meta'));
  const columns = db.prepare('pragma table_info(mail_meta)').all().map((column) => column.name);
  assert.deepEqual(columns, ['id', 'message_id', 'message_key', 'folder', 'uidvalidity', 'uid', 'subject', 'from_json', 'to_json', 'cc_json', 'in_reply_to', 'references_json', 'to_type', 'seen', 'eml_path', 'fetch_state', 'vanished_at', 'size', 'updated_at']);
  const indexes = db.prepare('pragma index_list(mail_meta)').all();
  const source = indexes.find((index) => index.unique === 1);
  assert.ok(source !== undefined);
  assert.deepEqual(db.prepare(`pragma index_info(${source.name})`).all().map((column) => column.name), ['folder', 'uidvalidity', 'uid']);
  for (const name of ['mail_meta_by_message', 'mail_meta_by_key']) assert.ok(indexes.some((index) => index.name === name), name);
  assert.deepEqual(db.prepare('pragma foreign_key_list(mail_meta)').all().map((row) => [row.from, row.table]), [['message_id', 'messages']]);
  db.prepare("INSERT INTO conversations (channel, ext_id, type, updated_at) VALUES ('mail', 'sender', 'single', 1)").run();
  db.prepare("INSERT INTO messages (channel, conv_id, ext_uid, sent_at, type, synced_at) VALUES ('mail', 1, 'key', 1, 'rich', 1)").run();
  const put = "INSERT INTO mail_meta (message_id, message_key, folder, uidvalidity, uid, updated_at) VALUES (1, 'key', 'INBOX', '7', 42, 1)";
  db.prepare(put).run();
  assert.throws(() => db.prepare(put).run(), /UNIQUE/);
  assert.throws(() => db.prepare("INSERT INTO mail_meta (message_id, message_key, folder, uidvalidity, uid, fetch_state, updated_at) VALUES (1, 'other', 'INBOX', '7', 43, 'everywhere', 1)").run(), /CHECK/);
});

test('the ninth migration lets a to-do name whom it was given to, a candidate keep whom a task was given to and that it was somebody else’s, and an event point at a message', () => {
  const db = migrated();
  for (const [table, column, type, notnull, dflt] of [
    ['todos', 'assignee', 'TEXT', 1, "''"],
    ['candidate_log', 'assignee', 'TEXT', 1, "''"],
    ['candidate_log', 'others', 'INTEGER', 1, '0'],
    ['todo_events', 'message_id', 'INTEGER', 0, null],
    ['todos', 'evidence_at', 'INTEGER', 0, null],
  ]) {
    const found = db.prepare(`pragma table_info(${table})`).all().find((one) => one.name === column);
    assert.deepEqual([found.type, found.notnull, found.dflt_value], [type, notnull, dflt], `${table}.${column}`);
  }
  assert.deepEqual(db.prepare('pragma foreign_key_list(todo_events)').all().map((row) => [row.from, row.table]), [['message_id', 'messages'], ['todo_id', 'todos']]);
  // A database from before: what it had stays, and the new columns are there with nothing in them.
  const old = new DatabaseSync(':memory:');
  old.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  for (const { id, sql } of MIGRATIONS.slice(0, 8)) {
    old.exec(sql);
    old.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(id, Date.now());
  }
  old.prepare("INSERT INTO conversations (channel, ext_id, type, updated_at) VALUES ('wecom', 'c', 'single', 1)").run();
  old.prepare("INSERT INTO messages (channel, conv_id, ext_uid, sent_at, type, synced_at) VALUES ('wecom', 1, 'm', 1, 'text', 1)").run();
  old.prepare("INSERT INTO todos (status, title, tier, created_at, updated_at) VALUES ('active', '提交报表', 'manual', 1, 1)").run();
  old.prepare("INSERT INTO todo_events (todo_id, action, at) VALUES (1, 'made', 1)").run();
  old.prepare("INSERT INTO candidate_log (message_id, rule_score, tier, scored_at) VALUES (1, 0.9, 'send', 1)").run();
  assert.deepEqual(migrate(old).applied, ['009_delegated', '010_ai_passes', '011_ask']);
  assert.deepEqual(old.prepare('SELECT id, title, assignee, evidence_at FROM todos').all().map((row) => ({ ...row })), [{ id: 1, title: '提交报表', assignee: '', evidence_at: null }]);
  assert.deepEqual(old.prepare('SELECT todo_id, action, message_id FROM todo_events').all().map((row) => ({ ...row })), [{ todo_id: 1, action: 'made', message_id: null }]);
  assert.deepEqual([{ ...old.prepare('SELECT assignee, others FROM candidate_log').get() }], [{ assignee: '', others: 0 }], 'nothing from before is read as somebody else\'s task');
  assert.throws(() => old.prepare('UPDATE candidate_log SET others = 2').run(), /CHECK/);
  assert.deepEqual(old.prepare('pragma index_info(candidate_log_others)').all().map((column) => column.name), ['others', 'decided_at'], 'the record is found through an index of its own');
  // A name that is not there is the empty one; an event may point at a message that is.
  old.prepare("UPDATE todos SET assignee = '张三' WHERE id = 1").run();
  old.prepare('UPDATE todo_events SET message_id = 1 WHERE todo_id = 1').run();
  assert.deepEqual([old.prepare('SELECT assignee FROM todos').get().assignee, old.prepare('SELECT message_id FROM todo_events').get().message_id], ['张三', 1]);
});

test('the tenth migration keeps a record of passed-over tries, and lets a call name the model of the list that was asked', () => {
  const db = migrated();
  assert.equal(MIGRATIONS.at(-1).id, '011_ask');
  assert.ok(tablesOf(db).includes('ai_passes'));
  assert.deepEqual(db.prepare('pragma table_info(ai_passes)').all().map((column) => column.name), ['id', 'at', 'purpose', 'model_id', 'model', 'kind', 'status', 'took_ms']);
  // The page asks for today's passes of one model: the rows of a day are found through an index of their own.
  assert.deepEqual(db.prepare('pragma index_list(ai_passes)').all().map((index) => index.name), ['ai_passes_by_time']);
  // A database from before: a call that was made then stays as it was, with no model of the list to its name.
  const old = new DatabaseSync(':memory:');
  old.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  for (const { id, sql } of MIGRATIONS.slice(0, 9)) {
    old.exec(sql);
    old.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(id, Date.now());
  }
  old.prepare("INSERT INTO ai_jobs (kind, status, model, input_hash, at) VALUES ('extract', 'ok', 'glm-5.4', 'h', 1)").run();
  assert.deepEqual(migrate(old).applied, ['010_ai_passes', '011_ask']);
  assert.deepEqual([{ ...old.prepare('SELECT model, model_id FROM ai_jobs').get() }], [{ model: 'glm-5.4', model_id: '' }]);
  old.prepare("INSERT INTO ai_jobs (kind, status, model, input_hash, at, model_id) VALUES ('extract', 'ok', 'm', 'i', 2, 'abc123')").run();
  assert.equal(old.prepare("SELECT model_id FROM ai_jobs WHERE input_hash = 'i'").get().model_id, 'abc123');
  old.prepare("INSERT INTO ai_passes (at, purpose, model_id, model, kind, status, took_ms) VALUES (3, 'extract', 'abc123', 'm', 'network', 0, 10700)").run();
  assert.deepEqual([{ ...old.prepare('SELECT * FROM ai_passes').get() }], [{ id: 1, at: 3, purpose: 'extract', model_id: 'abc123', model: 'm', kind: 'network', status: 0, took_ms: 10700 }]);
});

test('the eleventh migration keeps what was asked of the asking page: a question and its turns', () => {
  const db = migrated();
  assert.equal(MIGRATIONS.at(-1).id, '011_ask');
  for (const table of ['ask_threads', 'ask_turns']) assert.ok(tablesOf(db).includes(table), table);
  assert.deepEqual(db.prepare('pragma table_info(ask_threads)').all().map((column) => column.name), ['id', 'kind', 'title', 'created_at', 'updated_at']);
  assert.deepEqual(db.prepare('pragma table_info(ask_turns)').all().map((column) => column.name), ['id', 'thread_id', 'at', 'question', 'request', 'status', 'answer', 'model_id', 'model', 'sources', 'searched', 'error', 'input_tokens', 'output_tokens', 'took_ms']);
  // The page asks for the newest questions, the turns of one question and the turns of a day: each is found through an index of its own.
  assert.deepEqual(db.prepare('pragma index_list(ask_threads)').all().map((index) => index.name), ['ask_threads_by_time']);
  assert.deepEqual(db.prepare('pragma index_info(ask_threads_by_time)').all().map((column) => column.name), ['updated_at']);
  assert.deepEqual(db.prepare('pragma index_list(ask_turns)').all().map((index) => index.name).sort(), ['ask_turns_by_thread', 'ask_turns_by_time']);
  assert.deepEqual(db.prepare('pragma index_info(ask_turns_by_thread)').all().map((column) => column.name), ['thread_id', 'id']);
  assert.deepEqual(db.prepare('pragma index_info(ask_turns_by_time)').all().map((column) => column.name), ['at']);
  // A turn is of one question, and goes when the question goes.
  assert.deepEqual(db.prepare('pragma foreign_key_list(ask_turns)').all().map((row) => [row.from, row.table, row.on_delete]), [['thread_id', 'ask_threads', 'CASCADE']]);
  // What a kind and a status may be is the database's to say.
  db.prepare("INSERT INTO ask_threads (kind, title, created_at, updated_at) VALUES ('lookup', '巡检记录', 1, 1)").run();
  const refused = (sql) => assert.throws(() => db.exec(sql), /CHECK/);
  refused("INSERT INTO ask_threads (kind, title, created_at, updated_at) VALUES ('chat', '巡检记录', 1, 1)");
  refused("INSERT INTO ask_turns (thread_id, at, question, request, status) VALUES (1, 1, '巡检记录几号交', '{}', 'lost')");
  // A turn of a question that is not there is not kept.
  assert.throws(() => db.prepare("INSERT INTO ask_turns (thread_id, at, question, request, status) VALUES (99, 1, '巡检记录几号交', '{}', 'waiting')").run(), /FOREIGN KEY/);
  db.prepare("INSERT INTO ask_turns (thread_id, at, question, request, status) VALUES (1, 1, '巡检记录几号交', '{}', 'waiting')").run();
  db.prepare("INSERT INTO ask_turns (thread_id, at, question, request, status) VALUES (1, 2, '带照片吗', '{}', 'done')").run();
  db.exec('DELETE FROM ask_threads WHERE id = 1');
  assert.equal(db.prepare('SELECT count(*) AS n FROM ask_turns').get().n, 0, 'the turns go with their question');
  // A database from before: what it had stays, and the two tables are there with nothing in them.
  const old = new DatabaseSync(':memory:');
  old.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  for (const { id, sql } of MIGRATIONS.slice(0, 10)) {
    old.exec(sql);
    old.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(id, Date.now());
  }
  old.prepare("INSERT INTO ai_jobs (kind, status, model, input_hash, at) VALUES ('extract', 'ok', 'glm-5.4', 'h', 1)").run();
  assert.deepEqual(migrate(old).applied, ['011_ask']);
  assert.deepEqual([{ ...old.prepare('SELECT count(*) AS n FROM ai_jobs').get() }], [{ n: 1 }]);
  assert.deepEqual([old.prepare('SELECT count(*) AS n FROM ask_threads').get().n, old.prepare('SELECT count(*) AS n FROM ask_turns').get().n], [0, 0]);
});
