import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixture, freshDbFile } from '../helpers.js';

/**
 * A small database with the tables, the columns and the indexes of the
 * archive of Quantum Secret Message (collectors/qmx), for
 * tests of its import. It stands where the tests keep their files and is
 * rebuilt in place each time; nothing is removed.
 *
 * The values are made up. The one owner is `ME`.
 */

export const ME = 'me-0000000000000001';
/** The moment the rows of a fresh archive say they were written. */
export const STAMP = '2026-12-09 09:00:00';
export const FIRST_SENT = 1796800000000;

const DDL = `
CREATE TABLE me (
  user_id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  org_id TEXT NOT NULL DEFAULT '',
  org_name TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  electron_version TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
CREATE TABLE people (
  user_id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  dept_name TEXT NOT NULL DEFAULT '',
  dept_short TEXT NOT NULL DEFAULT '',
  position TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
CREATE TABLE conversations (
  conversation_id TEXT PRIMARY KEY,
  conversation_type INTEGER NOT NULL DEFAULT 1,
  conv_type_name TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  name_source TEXT NOT NULL DEFAULT '',
  member_count INTEGER NOT NULL DEFAULT 0,
  first_message_time INTEGER NOT NULL DEFAULT 0,
  last_message_time INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_uid TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL,
  conversation_type INTEGER NOT NULL DEFAULT 3,
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL DEFAULT '',
  sent_time INTEGER NOT NULL,
  sent_time_ms INTEGER NOT NULL,
  sent_time_iso TEXT NOT NULL,
  is_self INTEGER NOT NULL DEFAULT 0,
  object_name TEXT NOT NULL DEFAULT '',
  msg_type TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  at_me INTEGER NOT NULL DEFAULT 0,
  at_all INTEGER NOT NULL DEFAULT 0,
  quote_text TEXT NOT NULL DEFAULT '',
  source_channel TEXT NOT NULL DEFAULT '',
  extra_json TEXT NOT NULL DEFAULT '',
  fts_text TEXT NOT NULL DEFAULT '',
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_messages_conv_time ON messages(conversation_id, sent_time DESC, id DESC);
CREATE INDEX idx_messages_updated_at ON messages(updated_at);
CREATE VIRTUAL TABLE messages_fts USING fts5(fts_text, content = 'messages', content_rowid = 'id', tokenize = 'unicode61');
CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts (rowid, fts_text) VALUES (new.id, new.fts_text);
END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, fts_text) VALUES ('delete', old.id, old.fts_text);
END;
CREATE TABLE sync_state (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE run_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_type TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  status TEXT NOT NULL,
  inserted INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  detail_json TEXT NOT NULL DEFAULT ''
);
CREATE TABLE health (
  component TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  last_heartbeat_at TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
`;

/** What the archive writes into a message row, by default. */
const DEFAULTS = {
  conversation_id: 'g-001',
  conversation_type: 3,
  sender_id: 'u-1001',
  sender_name: '',
  is_self: 0,
  object_name: 'LZ:TextMsg',
  msg_type: 'text',
  text: '',
  at_me: 0,
  at_all: 0,
  quote_text: '',
  source_channel: 'engine',
  extra_json: '',
  first_seen_at: STAMP,
  updated_at: STAMP,
};
const COLUMNS = Object.keys(DEFAULTS).concat(['message_uid', 'sent_time', 'sent_time_ms', 'sent_time_iso']);

/**
 * Makes the archive over whatever was there.
 * @param {string} name
 */
export function makeQmxArchive(name) {
  const dir = fixture(`qmx-archive-${name}`);
  const file = freshDbFile(path.join(dir, 'zdxlz_chat_archive.db'));
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(DDL);
  db.prepare("INSERT INTO me (user_id, name, updated_at) VALUES (?, '', ?)").run(ME, STAMP);
  db.prepare("INSERT INTO health (component, status, last_heartbeat_at, updated_at) VALUES ('tap', 'ok', ?, ?)").run(STAMP, STAMP);

  let nextUid = 1;
  let nextSent = FIRST_SENT;
  /** Every row written, as it was written: a re-import of the archive puts them all back under new row ids. */
  const rows = [];

  /** Writes one message the way the archive's sync does. Returns the row id. */
  const addMessage = (fields = {}) => {
    const sent = fields.sent_time_ms ?? nextSent;
    nextSent = Math.max(nextSent, sent) + 1000;
    const full = {
      ...DEFAULTS,
      message_uid: `uid-${String(nextUid).padStart(16, '0')}`,
      sent_time: Math.floor(sent / 1000),
      sent_time_ms: sent,
      sent_time_iso: new Date(sent).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }),
      ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
    };
    nextUid += 1;
    db.prepare(`INSERT INTO messages (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`).run(...COLUMNS.map((n) => full[n]));
    const { id } = db.prepare('SELECT last_insert_rowid() AS id').get();
    rows.push({ ...full, id: Number(id) });
    return Number(id);
  };

  const addPerson = (fields = {}) =>
    db
      .prepare('INSERT INTO people (user_id, name, dept_name, position, source, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET name = excluded.name, dept_name = excluded.dept_name, position = excluded.position, updated_at = excluded.updated_at')
      .run(fields.user_id, fields.name ?? '', fields.dept_name ?? '', fields.position ?? '', fields.source ?? 'local_contacts', fields.updated_at ?? STAMP);

  const addConversation = (fields = {}) =>
    db
      .prepare('INSERT INTO conversations (conversation_id, conversation_type, conv_type_name, name, name_source, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (conversation_id) DO UPDATE SET conversation_type = excluded.conversation_type, name = excluded.name, updated_at = excluded.updated_at')
      .run(fields.conversation_id, fields.conversation_type ?? 3, fields.conv_type_name ?? '', fields.name ?? '', fields.name_source ?? 'snapshot', fields.updated_at ?? STAMP);

  /**
   * A late change to a row, in place, as the archive makes it: an encrypted message whose words arrive later from the
   * application's side, a `truncated` row that a full one replaced. `updated_at` says when, as the archive writes it.
   */
  const touch = (id, change) => {
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
    const merged = { ...row, ...Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined)) };
    const names = COLUMNS;
    db.prepare(`UPDATE messages SET ${names.map((one) => `${one} = ?`).join(', ')} WHERE id = ?`).run(...names.map((n) => merged[n]), id);
    const kept = rows.find((one) => one.id === id);
    if (kept !== undefined) Object.assign(kept, merged);
  };

  /** What a re-import of the archive does to the rows: all of them come back with other row ids. */
  const reimport = () => {
    db.exec('DELETE FROM messages');
    db.exec("DELETE FROM sqlite_sequence WHERE name = 'messages'");
    for (const row of [...rows].reverse()) {
      db.prepare(`INSERT INTO messages (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`).run(...COLUMNS.map((n) => row[n]));
    }
    // sqlite_sequence starts again from 1, so the next new row would take an id already used: move it past the re-imported rows.
    db.prepare("UPDATE sqlite_sequence SET seq = (SELECT max(id) FROM messages) WHERE name = 'messages'").run();
  };

  /** Notes when the small assistant's tap last said it was there. */
  const setTap = (at) => db.prepare("INSERT INTO health (component, status, last_heartbeat_at, updated_at) VALUES ('tap', 'ok', ?, ?) ON CONFLICT (component) DO UPDATE SET last_heartbeat_at = excluded.last_heartbeat_at, updated_at = excluded.updated_at").run(at, at);

  return { file, db, rows, addMessage, addPerson, addConversation, touch, reimport, setTap };
}
