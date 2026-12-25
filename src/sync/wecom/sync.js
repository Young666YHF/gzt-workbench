import { allConversations, allUsers, checkArchiveSchema, lastSyncedAt, lastWrittenAt, maxMessageId, newRows, updatedRows } from './archive.js';
import { conversationOf, MAP_VERSION, messageOf, personFromUser, personOf, WECOM } from './map.js';
import { inTransaction, readSyncState, upsertConversations, upsertMessages, upsertPeople, writeSyncState } from '../store.js';

/**
 * One run of the WeCom sync: the new rows since the cursor, batch by batch,
 * and every five minutes the rows the archive wrote again behind the cursor
 * (and those it wrote again under a moment that may still be being written).
 *
 * It runs in a worker thread, on the workbench's own database, and it is the
 * only writer of messages. Each batch is one transaction that ends with the
 * cursor, so a thread stopped in the middle of an import, by the watchdog,
 * by the memory limit or by a shutdown, leaves a database that says exactly
 * how far it got: the next run goes on from there, and nothing comes in
 * twice or is left out.
 *
 * Names are read from the archive's tables when those change and kept in the
 * workbench's own tables; a message is written with the name its sender has
 * at that moment, and keeps it.
 *
 * The first time the archive is caught up with is the moment of installation:
 * every conversation is then marked as read up to that row, so that "new" on
 * a page means "since the workbench was installed", not "since the beginning
 * of the archive". A conversation that begins afterwards starts with nothing
 * read.
 *
 * The whole archive is read again from the first row, and every row rewritten
 * in place, when the mapping is not the one the rows were written with (a
 * database filled by an earlier version is then brought up to date), and
 * when the archive was imported anew and its ids mean other rows. Nothing
 * that is not in a row is touched by the first: a star, what the owner chose
 * for a conversation. By the second, where each conversation was read to is
 * set again to the last row, since the old numbers mean nothing; and a row
 * the re-import left out, which is not written again, is left without an
 * arrival number: by its old one it would be new for ever, and that number
 * may be the one of a row still to come.
 *
 * The key of the row at the cursor is on record beside the cursor, and
 * written down with it as the cursor moves. By it the next run tells a
 * re-import from a run that was stopped while bringing rows in; and a
 * reading of everything after a re-import that was cut short is known for
 * what it is, and begun again.
 */

const DEFAULT_BATCH_ROWS = 5000;
const NAMES_BATCH_ROWS = 5000;
const DEFAULT_LATE_POLL_MS = 300000;

/** @returns {Promise<void>} a turn to the event loop, between two batches */
const breathe = () => new Promise((resolve) => setImmediate(resolve));

/** @param {string} a @param {string} b two times as the archive writes them @returns {string} the later one */
const laterTime = (a, b) => (a >= b ? a : b);

/**
 * The moment the name tables of the archive were last written to, as one
 * string: when it is not what the cursor remembers, they are read again.
 * @param {import('node:sqlite').DatabaseSync} archive
 * @returns {string}
 */
function namesStamp(archive) {
  const users = archive.prepare('SELECT max(updated_at) AS at FROM users').get().at ?? '';
  const conversations = archive.prepare('SELECT max(updated_at) AS at FROM conversations').get().at ?? '';
  return `${users}|${conversations}`;
}

/** Copies the conversations and the contacts of the archive into the workbench's tables. */
function refreshNames(db, archive, at) {
  let people = [];
  for (const user of allUsers(archive)) {
    people.push(personFromUser(user));
    if (people.length >= NAMES_BATCH_ROWS) {
      inTransaction(db, () => upsertPeople(db, people));
      people = [];
    }
  }
  if (people.length > 0) inTransaction(db, () => upsertPeople(db, people));
  // A single chat the archive knows of, before any message of it is here, is given the contact at its other end when the table has them.
  const personId = db.prepare('SELECT id FROM people WHERE channel = ? AND ext_id = ?');
  let conversations = [];
  const keep = () => inTransaction(db, () => upsertConversations(db, conversations));
  for (const stored of allConversations(archive)) {
    const conversation = conversationOf({ account_id: stored.account_id, conversation_id: stored.conversation_id }, stored);
    const peer = conversation.peerExtId === null ? undefined : personId.get(WECOM, conversation.peerExtId)?.id;
    conversations.push({ ...conversation, lastMsgAt: 0, updatedAt: at, peerId: peer === undefined ? null : Number(peer) });
    if (conversations.length >= NAMES_BATCH_ROWS) {
      keep();
      conversations = [];
    }
  }
  if (conversations.length > 0) keep();
}

/**
 * The names the workbench has, by the id each is known by here.
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{ conversations: Map<string, { type: string, title: string }>, users: Map<string, string> }}
 */
function namesKept(db) {
  const conversations = new Map(db.prepare("SELECT ext_id, type, title FROM conversations WHERE channel = 'wecom'").all().map((row) => [row.ext_id, row]));
  const users = new Map(db.prepare("SELECT ext_id, name FROM people WHERE channel = 'wecom'").all().map((row) => [row.ext_id, row.name]));
  return { conversations, users };
}

/**
 * Writes one batch of archive rows. The sender of each row and the contact at
 * the other end of its conversation are put here first, then the
 * conversation, so that each can point at the other; a conversation the
 * archive's table does not know is made from what the message says of it. The
 * caller has the transaction.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object[]} rows
 * @param {ReturnType<namesKept>} names
 * @param {number} at
 * @returns {{ written: number, conversations: number[] }} how many messages were written, and the conversations they went to
 */
function writeBatch(db, rows, names, at) {
  const conversations = new Map();
  const people = new Map();
  for (const row of rows) {
    const kept = names.conversations.get(`${row.account_id}:${row.conversation_id}`);
    // A conversation already here has its title as it was read from the archive; the type is by the id either way.
    const conversation = conversationOf(row, kept === undefined ? undefined : { name: kept.title });
    const sentAt = Number(row.send_time) * 1000;
    const known = conversations.get(conversation.extId);
    if (known === undefined) conversations.set(conversation.extId, { ...conversation, lastMsgAt: sentAt, updatedAt: at });
    else known.lastMsgAt = Math.max(known.lastMsgAt, sentAt);
    if (row.sender_id !== '0') {
      const extId = `${row.account_id}:${row.sender_id}`;
      // The table's name, and only where there is none the name the message carried.
      const named = names.users.get(extId) || row.sender_name;
      // Someone put here already without a name (the owner wrote to them first in this batch, and the table has nothing) is named by this row.
      if (!people.has(extId) || people.get(extId).name === '') people.set(extId, personOf(row.account_id, row.sender_id, named));
    }
    // Whoever is at the other end of a single chat is a contact, named when the table has them: the page of contacts lists them.
    if (conversation.peerExtId !== null && !people.has(conversation.peerExtId)) {
      people.set(conversation.peerExtId, personOf(row.account_id, conversation.peerExtId.slice(row.account_id.length + 1), names.users.get(conversation.peerExtId) || ''));
    }
  }
  // The contacts first: a single chat points at the one at its other end.
  const peopleIds = upsertPeople(db, [...people.values()]);
  const convIds = upsertConversations(
    db,
    [...conversations.values()].map((conversation) => ({ ...conversation, peerId: conversation.peerExtId === null ? null : peopleIds.get(conversation.peerExtId) })),
  );
  const messages = rows.map((row) => {
    const convKey = `${row.account_id}:${row.conversation_id}`;
    const userKey = `${row.account_id}:${row.sender_id}`;
    return messageOf(row, {
      convId: convIds.get(convKey),
      conversationTitle: conversations.get(convKey).title,
      senderId: row.sender_id === '0' ? null : peopleIds.get(userKey),
      senderName: names.users.get(userKey) || row.sender_name,
    });
  });
  return { written: upsertMessages(db, messages, { syncedAt: at }), conversations: [...convIds.values()] };
}

/** How many conversations a run names to the page: enough for it to know what to read again. */
const NAMED_CONVERSATIONS = 100;

/**
 * How long after a moment stamped on a row the run of the archive that wrote
 * it may still be going on. The longest run seen takes under a minute; a look
 * behind the cursor is five minutes apart, so one more look covers it.
 */
const YOUNG_MS = 10 * 60 * 1000;

/** A moment as the archive stamps it, in milliseconds; 0 for one that does not read as a time. @param {unknown} text */
const momentOf = (text) => {
  const ms = new Date(String(text).replace(' ', 'T')).getTime();
  return Number.isNaN(ms) ? 0 : ms;
};

/**
 * The business key of the archive's row with this id: the account, the table
 * and the message id. '' when there is no such row. The row at the cursor is
 * the same row from one run to the next, unless the archive was imported
 * anew: then the ids mean other rows than before.
 * @param {import('node:sqlite').DatabaseSync} archive
 * @param {number} id
 * @returns {string}
 */
function keyAt(archive, id) {
  const row = archive.prepare('SELECT account_id, source_table, message_id FROM messages WHERE id = ?').get(id);
  return row === undefined ? '' : `${row.account_id}/${row.source_table}/${row.message_id}`;
}

/**
 * @param {{ db: import('node:sqlite').DatabaseSync, archive: import('node:sqlite').DatabaseSync,
 *           now?: () => number, batchRows?: number, latePollMs?: number, stopAfterBatches?: number,
 *           onProgress?: (progress: { done: number, total: number }) => void }} options
 * @returns {Promise<{ written: number, lateScanned: number, caughtUp: boolean, conversations: number[] }>}
 *   `conversations` are the conversations the messages of this run went to, each once, at most a hundred
 * @throws {import('./archive.js').ArchiveSchemaError} when the archive no
 *   longer has what is read; nothing is written then
 */
export async function runWecomSync({ db, archive, now = Date.now, batchRows = DEFAULT_BATCH_ROWS, latePollMs = DEFAULT_LATE_POLL_MS, stopAfterBatches = Infinity, onProgress = () => {} }) {
  // First of all: an archive changed under the workbench is not read at all.
  checkArchiveSchema(archive);
  const at = now();
  const cursor = { lastId: 0, lateCheckedAt: 0, lateAfterId: 0, namesAt: '', ...readSyncState(db, WECOM).cursor };
  const result = { written: 0, lateScanned: 0, caughtUp: true, conversations: [] };
  // Two things have every row read again and made again. The rows here were made by another version of the mapping.
  const remap = cursor.mapVersion !== MAP_VERSION && cursor.lastId > 0;
  // And the archive was imported anew, so that its ids mean other rows than the ones written under them: found by the row at the cursor being another row.
  const renumbered = cursor.topKey !== undefined && keyAt(archive, cursor.lastId) !== cursor.topKey;
  const reread = remap || renumbered;
  // Rows written from here on are as the mapping makes them now; written with the first batch, so that an import cut short is gone on with and not begun again.
  if (!remap) cursor.mapVersion = MAP_VERSION;
  /** Notes the conversations a batch wrote to, each once, up to the hundred the page is told of. */
  const noteConversations = (ids) => {
    for (const id of ids) {
      if (result.conversations.length >= NAMED_CONVERSATIONS) return;
      if (!result.conversations.includes(id)) result.conversations.push(id);
    }
  };

  const stamp = namesStamp(archive);
  if (stamp !== cursor.namesAt) {
    refreshNames(db, archive, at);
    cursor.namesAt = stamp;
    inTransaction(db, () => writeSyncState(db, WECOM, { cursor }));
  }
  const names = namesKept(db);

  // Everything is read again from the first row on. The cursor is not set back before the names are written down with it:
  // a cursor set back under the key of the row from before would be read by the next run as a re-import.
  if (reread) cursor.lastId = 0;

  // The rows after the cursor, in batches; each batch ends with the cursor written.
  const total = maxMessageId(archive);
  const progress = () => (total === 0 ? 1 : Math.min(1, cursor.lastId / total));
  let batches = 0;
  for (;;) {
    const rows = [...newRows(archive, cursor.lastId, batchRows)];
    if (rows.length === 0) break;
    inTransaction(db, () => {
      const batch = writeBatch(db, rows, names, at);
      result.written += batch.written;
      noteConversations(batch.conversations);
      cursor.lastId = rows[rows.length - 1].id;
      // The key of the row at the cursor is written down with it: without it a run stopped here is taken by the next for a re-import,
      // which reads everything again and takes everything as read. After a re-import it is not written down until the reading is complete:
      // the key of the row from before is what makes the next run see that the reading was cut short, and begin it again.
      if (!renumbered) cursor.topKey = keyAt(archive, cursor.lastId);
      writeSyncState(db, WECOM, { cursor, progress: progress() });
    });
    batches += 1;
    onProgress({ done: cursor.lastId, total });
    // A short batch was the last. A long one may have more behind it: a run told to stop stops here, short of the end.
    if (rows.length < batchRows) break;
    if (batches >= stopAfterBatches) {
      result.caughtUp = false;
      break;
    }
    await breathe();
  }

  // Behind the cursor, the rows the archive wrote again: a transcript that
  // came late, a message revoked. The moment looked from is where the last
  // look ended, and it does not move when new rows come in: one run of the
  // archive's own sync stamps everything it writes with the same moment, so a
  // row taken back in the same run as a new message carries a moment the
  // cursor already knows, and would never be "later" than one taken from the
  // new rows. The new rows are looked at again with it; written again, a row
  // is what the archive has.
  //
  // The rows equal to the moment are taken as well while it is young enough
  // for that run to be still going on. Older, they are left alone: after a
  // re-import every row carries one moment, and to take it each time would be
  // to write the whole archive again every five minutes.
  //
  // Where a look has got to is on record with each batch it writes, so that
  // one cut short goes on from there and not from the start.
  //
  // A look is of what the archive had written when it began: it takes nothing
  // written under a later moment, and where it ends is that moment at most.
  // The archive writes while a look goes on, and a row the look has read
  // already, written again under a moment newer than where the look began,
  // would be behind where the look ended, and never looked at. The moment is
  // on record with how far the look got, so that one cut short is gone on
  // with to the same end. And a look gone on with is followed by one more,
  // equal to where it ended: the rows behind where the earlier run stopped
  // were read before it stopped, and what was written to them under the same
  // moment since is not behind it.
  //
  // The moment to look from, when it is not known yet, is where the archive
  // has got to now that everything is read: the first look takes what comes
  // after that, and not the whole archive over again. A run that read
  // everything again does not look behind the cursor at all.
  if (result.caughtUp && !reread && cursor.lateSince === undefined) cursor.lateSince = lastWrittenAt(archive);
  if (result.caughtUp && !reread && at - cursor.lateCheckedAt >= latePollMs) {
    const since = cursor.lateSince;
    const withEqual = cursor.lateAgain === true;
    let afterId = cursor.lateAfterId ?? 0;
    const goneOn = afterId > 0;
    const ceiling = goneOn && cursor.lateCeiling !== undefined ? cursor.lateCeiling : lastWrittenAt(archive);
    let seen = since;
    for (;;) {
      const rows = [...updatedRows(archive, afterId, cursor.lastId, since, ceiling, batchRows, withEqual)];
      if (rows.length === 0) break;
      inTransaction(db, () => {
        const batch = writeBatch(db, rows, names, at);
        result.written += batch.written;
        noteConversations(batch.conversations);
        afterId = rows[rows.length - 1].id;
        for (const row of rows) seen = laterTime(seen, row.synced_at);
        cursor.lateAfterId = afterId;
        cursor.lateCeiling = ceiling;
        writeSyncState(db, WECOM, { cursor });
      });
      result.lateScanned += rows.length;
      onProgress({ done: cursor.lastId, total });
      if (rows.length < batchRows) break;
      await breathe();
    }
    cursor.lateSince = seen;
    // Still under the same moment, the archive may write again: one more look takes it. One that was gone on with gets one more as well, whatever its age.
    cursor.lateAgain = goneOn || at - momentOf(seen) < YOUNG_MS;
    cursor.lateAfterId = 0;
    cursor.lateCheckedAt = at;
  }

  const messages = Number(db.prepare("SELECT count(*) AS n FROM messages WHERE channel = 'wecom'").get().n);
  const conversations = Number(db.prepare("SELECT count(*) AS n FROM conversations WHERE channel = 'wecom'").get().n);
  inTransaction(db, () => {
    if (result.caughtUp) {
      if (renumbered) {
        // A row of this channel not written in this run is one the re-import left out. It keeps what it says, but not its arrival number.
        db.prepare('UPDATE messages SET archive_id = 0 WHERE channel = ? AND synced_at != ?').run(WECOM, at);
        // The ids mean other rows now, and nothing is new by the old numbers: everything there is taken as read up to its last row.
        db.prepare('UPDATE conversations SET read_seq = ? WHERE channel = ?').run(cursor.lastId, WECOM);
        cursor.sinceId = cursor.lastId;
      } else if (cursor.sinceId === undefined) {
        // The first time the archive is caught up with is the moment of installation: nothing before it is new, and what the owner has not read after it is.
        db.prepare('UPDATE conversations SET read_seq = ? WHERE channel = ? AND read_seq = 0').run(cursor.lastId, WECOM);
        cursor.sinceId = cursor.lastId;
      }
      if (reread) {
        // Everything was read in this run: the next look behind the cursor starts from where the archive has got to, and is not due until its turn comes.
        cursor.lateSince = lastWrittenAt(archive);
        cursor.lateAgain = at - momentOf(cursor.lateSince) < YOUNG_MS;
        cursor.lateAfterId = 0;
        cursor.lateCeiling = undefined;
        cursor.lateCheckedAt = at;
      }
      cursor.topKey = keyAt(archive, cursor.lastId);
    }
    // A remap that got to the end has remade every row; one cut short has left the rest as they were, and is begun again by the next run.
    if (result.caughtUp) cursor.mapVersion = MAP_VERSION;
    writeSyncState(db, WECOM, {
      cursor,
      progress: progress(),
      detail: { messages, conversations, archiveSyncedAt: lastSyncedAt(archive) ?? '' },
    });
  });
  return result;
}
