import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spaceCjk } from '../../src/db/fts.js';
import { fixture, freshDbFile } from '../helpers.js';

/**
 * A small database with the tables, the columns, the index and the triggers
 * of the WeCom archive, for tests of the import. It stands where the tests
 * keep their files and is rebuilt in place each time; nothing is removed.
 *
 * The values are made up. The one account is the owner's, and the owner's
 * user id is the account id, as in the archive.
 */
export const ARCHIVE_ACCOUNT = '1680000000000001';
export const FIRST_SYNCED_AT = '2026-11-25 09:00:00';
export const FIRST_SEND_TIME = 1795400000;

const DDL = `
CREATE TABLE accounts (
  account_id TEXT PRIMARY KEY,
  data_dir TEXT NOT NULL,
  key_sha256_8 TEXT NOT NULL,
  db_x_hex TEXT NOT NULL,
  last_message_id INTEGER NOT NULL DEFAULT 0,
  last_small_message_id INTEGER NOT NULL DEFAULT 0,
  last_sync_at TEXT NOT NULL,
  total_messages INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE users (
  account_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  real_name TEXT NOT NULL DEFAULT '',
  english_name TEXT NOT NULL DEFAULT '',
  account TEXT NOT NULL DEFAULT '',
  position TEXT NOT NULL DEFAULT '',
  corp_id INTEGER NOT NULL DEFAULT 0,
  external_corp_name TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, user_id)
);
CREATE TABLE conversations (
  account_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  con_numeric_id INTEGER NOT NULL DEFAULT 0,
  conv_type TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  remark TEXT NOT NULL DEFAULT '',
  create_time INTEGER NOT NULL DEFAULT 0,
  last_message_time INTEGER NOT NULL DEFAULT 0,
  member_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, conversation_id)
);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  source_table TEXT NOT NULL DEFAULT 'message_table',
  message_id INTEGER NOT NULL,
  server_id INTEGER NOT NULL DEFAULT 0,
  sequence INTEGER NOT NULL DEFAULT 0,
  conversation_id TEXT NOT NULL,
  conversation_name TEXT NOT NULL DEFAULT '',
  sender_id INTEGER NOT NULL DEFAULT 0,
  sender_name TEXT NOT NULL DEFAULT '',
  send_time INTEGER NOT NULL DEFAULT 0,
  send_time_iso TEXT NOT NULL DEFAULT '',
  content_type INTEGER NOT NULL DEFAULT 0,
  msg_type TEXT NOT NULL DEFAULT '',
  flag INTEGER NOT NULL DEFAULT 0,
  is_revoked INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL DEFAULT '',
  quote_json TEXT NOT NULL DEFAULT '',
  mentions_json TEXT NOT NULL DEFAULT '',
  media_json TEXT NOT NULL DEFAULT '',
  local_path TEXT NOT NULL DEFAULT '',
  voice_text TEXT NOT NULL DEFAULT '',
  ocr_text TEXT NOT NULL DEFAULT '',
  fts_text TEXT NOT NULL DEFAULT '',
  synced_at TEXT NOT NULL,
  UNIQUE (account_id, source_table, message_id)
);
CREATE INDEX idx_messages_acct_time ON messages (account_id, send_time DESC);
CREATE INDEX idx_messages_acct_conv_time ON messages (account_id, conversation_id, send_time DESC);
CREATE INDEX idx_messages_acct_msgid ON messages (account_id, source_table, message_id DESC);
CREATE VIRTUAL TABLE messages_fts USING fts5(fts_text, content = 'messages', content_rowid = 'id', tokenize = 'unicode61');
CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts (rowid, fts_text) VALUES (new.id, new.fts_text);
END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, fts_text) VALUES ('delete', old.id, old.fts_text);
END;
CREATE TRIGGER messages_au AFTER UPDATE OF fts_text ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, fts_text) VALUES ('delete', old.id, old.fts_text);
  INSERT INTO messages_fts (rowid, fts_text) VALUES (new.id, new.fts_text);
END;
`;

/** What the archive writes into a message row, by default. */
const DEFAULTS = {
  account_id: ARCHIVE_ACCOUNT,
  source_table: 'message_table',
  server_id: 0,
  sequence: 0,
  conversation_id: 'R:1001',
  conversation_name: '',
  sender_id: 10001,
  sender_name: '',
  content_type: 2,
  msg_type: 'text',
  flag: 0,
  is_revoked: 0,
  text: '',
  quote_json: '',
  mentions_json: '',
  media_json: '',
  local_path: '',
  voice_text: '',
  ocr_text: '',
};
const COLUMNS = Object.keys(DEFAULTS).concat(['message_id', 'send_time', 'send_time_iso', 'synced_at']);

/** The index text the archive's sync script would write for a row. */
function indexText(fields) {
  let items = [];
  try {
    items = fields.media_json ? JSON.parse(fields.media_json) : [];
  } catch {
    // a column the archive could not read indexes nothing of its media
  }
  const names = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (item.name) names.push(item.name);
    if (item.title) names.push(item.title);
  }
  return spaceCjk([fields.text, fields.voice_text, fields.ocr_text, fields.sender_name, fields.conversation_name, ...names].filter(Boolean).join(' '));
}

/**
 * Makes the archive over whatever was there.
 * @param {string} name
 */
export function makeArchive(name) {
  const dir = fixture(`archive-${name}`);
  const file = freshDbFile(path.join(dir, 'wxwork_chat_archive.db'));
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(DDL);
  db.prepare("INSERT INTO accounts (account_id, data_dir, key_sha256_8, db_x_hex, last_sync_at) VALUES (?, ?, '00000000', '0000000000000000', ?)").run(
    ARCHIVE_ACCOUNT,
    `E:\\WXWork\\${ARCHIVE_ACCOUNT}\\Data`,
    FIRST_SYNCED_AT,
  );

  let nextMessageId = 1;
  let nextSendTime = FIRST_SEND_TIME;
  /** Every row written, as it was written: a re-import of the archive puts them all back under new row ids. */
  const rows = [];

  /** Writes one message the way the sync script does. Returns the row id. */
  const addMessage = (fields = {}) => {
    const full = {
      ...DEFAULTS,
      message_id: nextMessageId,
      send_time: nextSendTime,
      send_time_iso: new Date(nextSendTime * 1000).toISOString().slice(0, 19).replace('T', ' '),
      synced_at: FIRST_SYNCED_AT,
      ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
    };
    nextMessageId += 1;
    nextSendTime += 1;
    full.fts_text = indexText(full);
    const names = COLUMNS;
    db.prepare(`INSERT INTO messages (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => full[n]));
    const { id } = db.prepare('SELECT last_insert_rowid() AS id').get();
    rows.push({ ...full, id: Number(id) });
    return Number(id);
  };

  const addUser = (fields = {}) =>
    db
      .prepare('INSERT INTO users (account_id, user_id, name, real_name, english_name, account, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (account_id, user_id) DO UPDATE SET name = excluded.name, real_name = excluded.real_name, english_name = excluded.english_name, account = excluded.account, updated_at = excluded.updated_at')
      .run(fields.account_id ?? ARCHIVE_ACCOUNT, fields.user_id, fields.name ?? '', fields.real_name ?? '', fields.english_name ?? '', fields.account ?? '', fields.updated_at ?? FIRST_SYNCED_AT);

  const addConversation = (fields = {}) =>
    db
      .prepare('INSERT INTO conversations (account_id, conversation_id, conv_type, name, remark, member_count, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (account_id, conversation_id) DO UPDATE SET conv_type = excluded.conv_type, name = excluded.name, remark = excluded.remark, member_count = excluded.member_count, updated_at = excluded.updated_at')
      .run(fields.account_id ?? ARCHIVE_ACCOUNT, fields.conversation_id, fields.conv_type ?? '', fields.name ?? '', fields.remark ?? '', fields.member_count ?? 0, fields.updated_at ?? FIRST_SYNCED_AT);

  /**
   * A late update, in place, as the sync script makes it: a voice transcript
   * rewrites the index text, a revocation does not (the archive leaks there).
   */
  const touch = (id, change) => {
    if (change.revoke) {
      db.prepare("UPDATE messages SET content_type = 1011, msg_type = 'revoked', is_revoked = 1, text = '[已撤回消息]', synced_at = ? WHERE id = ?").run(change.synced_at, id);
      return;
    }
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
    // A transcript that arrives late becomes the text of the row as well.
    const merged = { ...row, voice_text: change.voice_text, text: change.voice_text };
    db.prepare('UPDATE messages SET text = ?, voice_text = ?, fts_text = ?, synced_at = ? WHERE id = ?').run(merged.text, merged.voice_text, indexText(merged), change.synced_at, id);
  };

  /** What a re-import of the archive does to the rows: all of them come back with other row ids. */
  const reimport = () => {
    db.exec('DELETE FROM messages');
    db.exec("DELETE FROM sqlite_sequence WHERE name = 'messages'");
    for (const row of [...rows].reverse()) {
      const names = COLUMNS;
      db.prepare(`INSERT INTO messages (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => row[n]));
    }
    // sqlite_sequence starts again from 1, so the next new row would take an id already used: move it past the re-imported rows.
    db.prepare("UPDATE sqlite_sequence SET seq = (SELECT max(id) FROM messages) WHERE name = 'messages'").run();
  };

  /** Notes the time of the archive's own last sync. */
  const setLastSyncAt = (at) => db.prepare('UPDATE accounts SET last_sync_at = ?').run(at);

  return { file, db, rows, addMessage, addUser, addConversation, touch, reimport, setLastSyncAt };
}
