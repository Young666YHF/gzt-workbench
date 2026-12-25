import { allConversations, allPeople, checkQmxSchema, lastWrittenAt, maxMessageId, meOf, namesStamp, newRows, tapHeartbeat, updatedRows } from './archive.js';
import { conversationOf, MAP_VERSION, messageOf, personOf, QMX } from './map.js';
import { inTransaction, readSyncState, rekeyMessage, upsertConversations, upsertMessages, upsertPeople, writeSyncState } from '../store.js';

/**
 * One run of the Quantum Secret Message sync: the new rows since the cursor,
 * batch by batch, and every five minutes the rows the archive wrote again
 * behind the cursor — an encrypted message whose words came later, a row cut
 * short by a log that a whole one replaced.
 *
 * It runs in a worker thread, on the workbench's own database, and it is the
 * only writer of this channel's messages. Each batch is one transaction that
 * ends with the cursor, so a thread stopped in the middle of an import, by
 * the watchdog, by the memory limit or by a shutdown, leaves a database that
 * says exactly how far it got: the next run goes on from there, and nothing
 * comes in twice or is left out.
 *
 * Names are read from the archive's tables when those change and kept in the
 * workbench's own tables; a message is written with the name its sender has
 * at that moment, and keeps it.
 *
 * The first run to catch up with the archive marks every conversation that
 * nothing was read in yet as read up to its last row, so that "new" on a
 * page means "since the workbench was installed". The moment of installation (`startedAt`) is
 * when the first run began, and it is never moved. The archive is still
 * being filled with history, which comes in under row ids of its own, long
 * after the messages were sent; so every conversation of this channel gets
 * that moment as the floor under what is new (see `read/counts.js`), and
 * history brought in later never reads as news. A message sent after the
 * installation began is never taken for history, whatever run brings it in.
 *
 * The archive gives the owner's own send its real key while the row stands
 * where it is (it is kept under a provisional key until then). A row is known
 * here by its key, so a row given another key would be made twice: it is
 * given the new key here too, keeping its id, so that a star stays with it.
 * The cursor remembers the key of the row it stands on, and the two always
 * move together: a cursor left remembering a key its row no longer has would
 * be read by the next run as an archive imported anew, which is read again
 * from the first row.
 *
 * The whole archive is read again from the first row, and every row rewritten
 * in place, when the mapping is not the one the rows were written with, and
 * when the archive was imported anew and its ids mean other rows (the key of
 * the row at the cursor tells the two apart). Nothing that is not in a row is
 * touched by the first: a star, what the owner chose for a conversation. By
 * the second, where each conversation was read to is set again to the last
 * row, and a row the re-import left out is left without an arrival number.
 */

const DEFAULT_BATCH_ROWS = 5000;
const NAMES_BATCH_ROWS = 5000;
const DEFAULT_LATE_POLL_MS = 300000;
/** How many conversations a run names to the page. */
const NAMED_CONVERSATIONS = 100;
/** How much of an id is said of a sender nobody names. */
const TAIL = 4;
/** How the key of the owner's own send begins while the archive has no real key for it. */
const PROVISIONAL = 'own_';

/** @returns {Promise<void>} a turn to the event loop, between two batches */
const breathe = () => new Promise((resolve) => setImmediate(resolve));

/** @param {unknown} value @returns {string} */
const text_ = (value) => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));
/** @param {unknown} value @returns {number} a whole number, 0 for anything else */
const count = (value) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
};

/**
 * Copies the contacts and the conversations of the archive into the
 * workbench's tables. A private chat whose contact the table has is given
 * that contact as the one at its other end.
 */
function refreshNames(db, archive, at, me, startedAt) {
  let people = [];
  for (const person of allPeople(archive)) {
    people.push(personOf(person.user_id, { name: person.name, dept: person.dept_name, isSelf: me !== '' && person.user_id === me }));
    if (people.length >= NAMES_BATCH_ROWS) {
      inTransaction(db, () => upsertPeople(db, people));
      people = [];
    }
  }
  if (people.length > 0) inTransaction(db, () => upsertPeople(db, people));
  const personId = db.prepare('SELECT id FROM people WHERE channel = ? AND ext_id = ?');
  let conversations = [];
  const keep = () => inTransaction(db, () => upsertConversations(db, conversations));
  for (const stored of allConversations(archive)) {
    const conversation = conversationOf({ conversation_id: stored.conversation_id, conversation_type: stored.conversation_type }, stored);
    const peer = conversation.peerExtId === null ? undefined : personId.get(QMX, conversation.peerExtId)?.id;
    conversations.push({ ...conversation, lastMsgAt: 0, updatedAt: at, peerId: peer === undefined ? null : Number(peer), newSince: startedAt });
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
 * @returns {{ conversations: Map<string, { type: string, title: string }>, people: Map<string, { id: number, ext_id: string, name: string }> }}
 */
function namesKept(db) {
  const conversations = new Map(db.prepare("SELECT ext_id, type, title FROM conversations WHERE channel = 'qmx'").all().map((row) => [row.ext_id, row]));
  const people = new Map(db.prepare("SELECT id, ext_id, name FROM people WHERE channel = 'qmx'").all().map((row) => [row.ext_id, row]));
  return { conversations, people };
}

/** What is said of a sender nobody names: the tail of their id. @param {string} id */
const tailOf = (id) => `尾号${id.slice(-TAIL)}`;

/**
 * Writes one batch of archive rows. The sender of each row and the contact at
 * the other end of its conversation are put here first, then the
 * conversation, so that each can point at the other; a sender the archive's
 * table does not know is made from what the row says of them. The caller has
 * the transaction.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object[]} rows
 * @param {ReturnType<typeof namesKept>} names as the workbench has them; a sender made here is added to them
 * @param {string} me the id the archive knows the owner by; '' when it has not learned it
 * @param {number} at
 * @param {number} startedAt the moment of installation, the floor under what is new in every conversation of this channel
 * @param {number} cursorId the archive's row the cursor stands on (0 where that is not this batch's business)
 * @returns {{ written: number, conversations: number[], rekeyed: string | null }}
 *   `rekeyed` is the key given to the cursor's own row, when this batch gave it one
 */
function writeBatch(db, rows, names, me, at, startedAt, cursorId = 0) {
  const conversations = new Map();
  const strangers = new Map();
  let rekeyed = null;
  for (const row of rows) {
    const extId = text_(row.conversation_id);
    const kept = names.conversations.get(extId);
    const conversation = conversations.get(extId) ?? { ...conversationOf(row, kept === undefined ? undefined : { name: kept.title, type: kept.type }), lastMsgAt: 0, updatedAt: at, peerId: null, newSince: startedAt };
    conversation.lastMsgAt = Math.max(conversation.lastMsgAt, count(row.sent_time_ms));
    conversations.set(extId, conversation);
    const sender = text_(row.sender_id);
    if (sender !== '' && !names.people.has(sender) && !strangers.has(sender)) strangers.set(sender, personOf(sender, { name: text_(row.sender_name), isSelf: me !== '' && sender === me }));
  }
  for (const [extId, id] of upsertPeople(db, [...strangers.values()])) names.people.set(extId, { id: Number(id), ext_id: extId, name: text_(strangers.get(extId).name) });
  // The contact at the other end of each private chat: the chat's own id is the contact's.
  const peers = [...new Set([...conversations.values()].flatMap((one) => (one.peerExtId === null ? [] : [one.peerExtId])))];
  const peerIds = new Map();
  if (peers.length > 0) {
    for (const row of db.prepare(`SELECT id, ext_id FROM people WHERE channel = ? AND ext_id IN (${peers.map(() => '?').join(', ')})`).all(QMX, ...peers)) peerIds.set(row.ext_id, Number(row.id));
  }
  for (const conversation of conversations.values()) conversation.peerId = conversation.peerExtId === null ? null : (peerIds.get(conversation.peerExtId) ?? null);
  const convIds = upsertConversations(db, [...conversations.values()]);
  // A row kept here for this archive row under a provisional key is given the real key the archive brought to it
  // (`rekeyedAt`): the same message under its key of now, and not one more.
  const keptUnder = db.prepare('SELECT id, ext_uid, sent_at, is_self FROM messages WHERE conv_id = ? AND archive_id = ?');
  for (const row of rows) {
    const key = text_(row.message_uid);
    const kept = keptUnder.get(convIds.get(text_(row.conversation_id)), count(row.id));
    if (kept !== undefined && kept.ext_uid.startsWith(PROVISIONAL) && !key.startsWith(PROVISIONAL) && kept.sent_at === count(row.sent_time_ms) && kept.is_self === Number(row.is_self === 1)) {
      rekeyMessage(db, { id: kept.id, channel: QMX, key });
      // The row the cursor stands on: its key is the cursor's key, and the cursor is told (by the look, which is the only batch that reads that row).
      if (count(row.id) === cursorId) rekeyed = key;
    }
  }
  const messages = rows.map((row) => {
    const convKey = text_(row.conversation_id);
    const sender = text_(row.sender_id);
    const known = names.people.get(sender);
    return messageOf(row, {
      convId: convIds.get(convKey),
      conversationTitle: conversations.get(convKey).title,
      senderId: known === undefined ? null : known.id,
      // The name the contact has now, the one on the row when nobody has them, and the tail of the id when nobody names them and there is one.
      senderName: known?.name || text_(row.sender_name) || (sender === '' ? '' : tailOf(sender)),
      me,
    });
  });
  return { written: upsertMessages(db, messages, { syncedAt: at }), conversations: [...convIds.values()], rekeyed };
}

/**
 * The key of the archive's row with this id: its `message_uid`. '' when there
 * is no such row. The row at the cursor is the same row from one run to the
 * next, unless the archive was imported anew: then the ids mean other rows
 * than before.
 * @param {import('node:sqlite').DatabaseSync} archive
 * @param {number} id
 * @returns {string}
 */
function keyAt(archive, id) {
  const row = archive.prepare('SELECT message_uid FROM messages WHERE id = ?').get(id);
  return row === undefined ? '' : text_(row.message_uid);
}

/**
 * The archive keeps the owner's own send under a provisional key until the
 * real one comes to it, and then gives that key to the same row where it
 * stands. So the row at the cursor having another key does not always mean
 * that the archive was imported anew.
 *
 * It is the same row when the row kept here at the cursor's own place (its
 * arrival number is the cursor's) stands under the remembered key, is in the
 * conversation the archive's row is in, was sent at its moment and, like it,
 * is the owner's own; and only a provisional key is brought up to date, by one
 * that is not provisional, as the archive does it. Then the row here and the
 * cursor are given the new key together, so that a run stopped after this is
 * not read by the next as a re-import. The row and the cursor are given the
 * key together here and in the look behind the cursor (the archive can re-key
 * the cursor's row while a run is going on, after this check and before the
 * look reads that row), so the cursor never remembers a key its row does not
 * have. A row at the cursor's place under any other key is not that row: it
 * is one a reading of an archive imported anew wrote there.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {import('node:sqlite').DatabaseSync} archive
 * @param {{ topKey: string, lastId: number }} cursor
 * @returns {boolean}
 */
function rekeyedAt(db, archive, cursor) {
  if (!cursor.topKey.startsWith(PROVISIONAL)) return false;
  const there = archive.prepare('SELECT conversation_id, message_uid, sent_time_ms, is_self FROM messages WHERE id = ?').get(cursor.lastId);
  if (there === undefined || text_(there.message_uid).startsWith(PROVISIONAL)) return false;
  const key = text_(there.message_uid);
  // The row at the cursor's own place, under the key the cursor remembers.
  const kept = db
    .prepare(
      `SELECT m.id, m.sent_at, m.is_self FROM messages m JOIN conversations c ON c.id = m.conv_id
       WHERE m.channel = ? AND m.archive_id = ? AND c.ext_id = ? AND c.channel = ? AND m.ext_uid = ?`,
    )
    .get(QMX, cursor.lastId, text_(there.conversation_id), QMX, cursor.topKey);
  if (kept === undefined || kept.sent_at !== count(there.sent_time_ms) || kept.is_self !== Number(there.is_self === 1)) return false;
  inTransaction(db, () => {
    rekeyMessage(db, { id: kept.id, channel: QMX, key });
    cursor.topKey = key;
    writeSyncState(db, QMX, { cursor });
  });
  return true;
}

/**
 * @param {{ db: import('node:sqlite').DatabaseSync, archive: import('node:sqlite').DatabaseSync,
 *           now?: () => number, batchRows?: number, latePollMs?: number, stopAfterBatches?: number,
 *           onProgress?: (progress: { done: number, total: number }) => void }} options
 * @returns {Promise<{ written: number, lateScanned: number, caughtUp: boolean, conversations: number[] }>}
 *   `conversations` are the conversations the messages of this run went to, each once, at most a hundred
 * @throws {import('../open.js').ArchiveSchemaError} when the archive no
 *   longer has what is read; nothing is written then
 */
export async function runQmxSync({ db, archive, now = Date.now, batchRows = DEFAULT_BATCH_ROWS, latePollMs = DEFAULT_LATE_POLL_MS, stopAfterBatches = Infinity, onProgress = () => {} }) {
  // First of all: an archive changed under the workbench is not read at all.
  checkQmxSchema(archive);
  const at = now();
  const me = meOf(archive).userId;
  const cursor = { lastId: 0, lateSince: undefined, lateAfterId: 0, lateCeiling: undefined, lateCheckedAt: 0, namesAt: '', ...readSyncState(db, QMX).cursor };
  const result = { written: 0, lateScanned: 0, caughtUp: true, conversations: [] };
  // Two things have every row read again and made again. The rows here were made by another version of the mapping.
  const remap = cursor.mapVersion !== MAP_VERSION && cursor.lastId > 0;
  // A reading of everything again that an earlier run began, because the archive was imported anew, and did not finish (it was cut
  // short): it is begun again here, whatever the keys say, and ends as such a reading ends. The keys alone cannot tell: the row a cut
  // reading stopped at may carry the remembered key, or, the remembered key being provisional, pass for a re-key.
  const importing = cursor.rereading === true;
  // And the archive was imported anew, so that its ids mean other rows than the ones written under them: found by the row at the cursor being another row,
  // unless it is the same row under the key the archive brought to it. (Asked of a reading that is under way too: it changes nothing there, the reading is begun again.)
  const moved = cursor.topKey !== undefined && keyAt(archive, cursor.lastId) !== cursor.topKey;
  const rekeyed = moved && rekeyedAt(db, archive, cursor);
  const renumbered = importing || (moved && !rekeyed);
  // Said with the cursor from here on until the reading has got to its end: a run cut short leaves it, and the next run sees that the reading is not over.
  if (renumbered) cursor.rereading = true;
  const reread = remap || renumbered;
  // Rows written from here on are as the mapping makes them now; written with the first batch, so that an import cut short is gone on with and not begun again.
  if (!remap) cursor.mapVersion = MAP_VERSION;
  // The first run ever: this is the moment of installation, and it is never moved.
  const installing = !(count(cursor.startedAt) > 0);
  if (installing) cursor.startedAt = at;
  // Where the look behind the cursor begins, and when it is next due. Both are set before anything is read: everything is read as new rows in this run, so the look has nothing to add now, and a row written again while the run goes on is not behind where the next look begins.
  if (installing || reread || cursor.lateSince === undefined) {
    cursor.lateSince = lastWrittenAt(archive);
    cursor.lateCheckedAt = at;
    // A look that was cut short is not gone on with: the reading covered what it had not reached.
    cursor.lateAfterId = 0;
    delete cursor.lateCeiling;
  }
  /** Notes the conversations a batch wrote to, each once, up to the hundred the page is told of. */
  const noteConversations = (ids) => {
    for (const id of ids) {
      if (result.conversations.length >= NAMED_CONVERSATIONS) return;
      if (!result.conversations.includes(id)) result.conversations.push(id);
    }
  };

  const stamp = namesStamp(archive);
  if (stamp !== cursor.namesAt) {
    refreshNames(db, archive, at, me, cursor.startedAt);
    cursor.namesAt = stamp;
    inTransaction(db, () => writeSyncState(db, QMX, { cursor }));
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
      const batch = writeBatch(db, rows, names, me, at, cursor.startedAt);
      result.written += batch.written;
      noteConversations(batch.conversations);
      cursor.lastId = rows[rows.length - 1].id;
      // The key of the row at the cursor is written down with it: without it a run stopped here is taken by the next for a re-import,
      // which reads everything again and takes everything as read. After a re-import it is not written down until the reading is complete:
      // `rereading`, written with each batch, is what makes the next run see that the reading was cut short, and begin it again.
      if (!renumbered) cursor.topKey = text_(rows[rows.length - 1].message_uid);
      writeSyncState(db, QMX, { cursor, progress: progress() });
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

  // Behind the cursor, the rows the archive wrote again. Where the moment to look from is known from the start (the moment
  // of installation): every row written again from there on is looked for, those under the very moment the last look ended
  // on included, since the archive writes its moments to the second and one second can hold many rows — some of them
  // written after a look had gone past. A look is of what the archive had written when it began (`ceiling`), and where it ends
  // is that moment; so nothing is taken twice that need not be, and nothing written while the look goes on is behind where
  // the next one begins. Where a look has got to is on record with each batch it writes, so that one cut short goes on from
  // there and not from the start.
  // (A run that read everything again set both a moment ago: its look is not due.)
  if (result.caughtUp && at - cursor.lateCheckedAt >= latePollMs) {
    const goneOn = cursor.lateAfterId > 0;
    const ceiling = goneOn && cursor.lateCeiling !== undefined ? cursor.lateCeiling : lastWrittenAt(archive);
    let afterId = cursor.lateAfterId ?? 0;
    for (;;) {
      const rows = [...updatedRows(archive, afterId, cursor.lastId, cursor.lateSince, ceiling, batchRows)];
      if (rows.length === 0) break;
      inTransaction(db, () => {
        const batch = writeBatch(db, rows, names, me, at, cursor.startedAt, cursor.lastId);
        result.written += batch.written;
        result.lateScanned += rows.length;
        noteConversations(batch.conversations);
        afterId = rows[rows.length - 1].id;
        cursor.lateAfterId = afterId;
        cursor.lateCeiling = ceiling;
        // The look covers the row the cursor stands on. The archive may have given that row its real key while this run was going on,
        // after the run looked to see whether the row had moved: then this look gives the row here its key, and the cursor's key moves with it.
        if (batch.rekeyed !== null) cursor.topKey = batch.rekeyed;
        writeSyncState(db, QMX, { cursor });
      });
      onProgress({ done: cursor.lastId, total });
      if (rows.length < batchRows) break;
      await breathe();
    }
    cursor.lateSince = ceiling;
    cursor.lateAfterId = 0;
    cursor.lateCheckedAt = at;
  }

  const messages = Number(db.prepare("SELECT count(*) AS n FROM messages WHERE channel = 'qmx'").get().n);
  const conversations = Number(db.prepare("SELECT count(*) AS n FROM conversations WHERE channel = 'qmx'").get().n);
  inTransaction(db, () => {
    if (result.caughtUp) {
      // A remap that got to the end has remade every row; one cut short has left the rest as they were, and is begun again by the next run.
      cursor.mapVersion = MAP_VERSION;
      if (renumbered) {
        // A row of this channel not written in this run is one the re-import left out. It keeps what it says, but not its arrival number.
        db.prepare('UPDATE messages SET archive_id = 0 WHERE channel = ? AND synced_at != ?').run(QMX, at);
        // The ids mean other rows now, and nothing is new by the old numbers: everything there is taken as read up to its last row.
        db.prepare('UPDATE conversations SET read_seq = ? WHERE channel = ?').run(cursor.lastId, QMX);
        cursor.sinceId = cursor.lastId;
      } else if (cursor.sinceId === undefined) {
        // The first run to catch up with the archive takes everything as read: what the owner has not read since the installation is what is new.
        db.prepare('UPDATE conversations SET read_seq = ? WHERE channel = ? AND read_seq = 0').run(cursor.lastId, QMX);
        cursor.sinceId = cursor.lastId;
      }
      if (renumbered) cursor.topKey = keyAt(archive, cursor.lastId);
      // The reading is over: what follows are ordinary runs.
      delete cursor.rereading;
    }
    writeSyncState(db, QMX, {
      cursor,
      progress: progress(),
      // When the archive says the small assistant last handed something over: past ten minutes, the collecting has stopped.
      detail: { messages, conversations, archiveSyncedAt: tapHeartbeat(archive) ?? '' },
    });
  });
  return result;
}
