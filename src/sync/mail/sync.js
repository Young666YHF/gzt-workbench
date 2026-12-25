// One resumable, strictly read-only mailbox round. A new worker and a new IMAP connection run this each time.
import { statSync } from 'node:fs';
import { openThreadConnection } from '../../db/index.js';
import { inTransaction, readSyncState, writeSyncState } from '../store.js';
import { withMailClient, MailError } from './client.js';
import { mailPath, writeRawAtomically } from './files.js';
import { parseMailFile } from './parse.js';
import { markMailCopyVanished, reconcileMailCopies, retireMailValidity, touchMailCopy, upsertMail } from './store.js';

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MAX_BACKOFF = 60 * MINUTE;
const FLAGS_WINDOW = 60 * DAY;

const dayOf = (at) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

function headerParsed(header) {
  const envelope = header.envelope ?? {};
  const at = header.internalDate instanceof Date ? header.internalDate.getTime() : envelope.date instanceof Date ? envelope.date.getTime() : 0;
  return {
    text: String(envelope.subject ?? ''),
    html: '',
    subject: String(envelope.subject ?? ''),
    from: envelope.from ?? [],
    to: envelope.to ?? [],
    cc: envelope.cc ?? [],
    messageId: envelope.messageId ?? '',
    inReplyTo: envelope.inReplyTo ?? '',
    references: envelope.references ?? [],
    sentAt: Number.isFinite(at) ? at : 0,
    attachments: [],
  };
}

/**
 * Runs one round. `client` is an already connected fake in tests; production leaves it out and gets a fresh real
 * connection through withMailClient. The database is opened and closed here so the worker owns only this round.
 */
export async function runMailSync({ config, password, dbPath, client, now = Date.now }) {
  const db = openThreadConnection(dbPath);
  const stored = readSyncState(db, 'mail').cursor;
  const cursor = {
    folders: stored.folders ?? {},
    arrival: stored.arrival ?? 0,
    daily: stored.daily ?? { day: dayOf(now()), bytes: 0 },
    backoffUntil: stored.backoffUntil ?? 0,
    backoffMs: stored.backoffMs ?? 0,
  };
  const save = () => writeSyncState(db, 'mail', { cursor });
  // How many copies changed their read state as the pages read it: the server marked one seen or unseen, or one was
  // retired. Counted outside the work, so that a round that fails after it changed some says so with its failure.
  let restated = 0;
  try {
    if (cursor.backoffUntil > now()) {
      // Not a new failure: the same one is still being waited out, so the backoff must not grow again below.
      const waiting = new MailError('connection', 'mailbox connection is in backoff');
      waiting.inBackoff = true;
      throw waiting;
    }
    const connected = async (work) => client === undefined ? withMailClient({ config, password }, work) : work(client);
    return await connected(async (mail) => {
      const folders = config.folders.length > 0 ? [...config.folders] : await mail.listFolders();
      let written = 0;
      let originals = 0;
      let unparsed = 0;
      // The mails whose original the server would not give this round, by the workbench's number of the mail: said in
      // the log, so that a mail which shows nothing of itself can be found.
      const refusedMessages = [];

      const conversations = new Set();
      let caughtUp = true;
      const day = dayOf(now());
      if (cursor.daily.day !== day) cursor.daily = { day, bytes: 0 };
      const hour = new Date(now()).getHours();

      for (const folder of folders) {
        const state = cursor.folders[folder] ?? {};
        cursor.folders[folder] = state;
        const interval = folder === 'INBOX' && hour >= 7 && hour < 23 ? config.inboxPollMs : config.otherPollMs;
        if (state.lastAt !== undefined && now() - state.lastAt < interval) continue;

        // One original that was left header-only by an earlier run may be fetched now, the one that has waited longest:
        // a copy the server would not give is put back behind the others, and they take their turn. New large mail from
        // this same run is deliberately not in this query: it waits for a later round.
        const pending = db.prepare("SELECT mm.*, m.archive_id AS archiveId FROM mail_meta mm JOIN messages m ON m.id = mm.message_id WHERE mm.folder = ? AND mm.fetch_state = 'headers' AND mm.vanished_at IS NULL ORDER BY mm.updated_at, mm.id LIMIT 1").get(folder);
        const status = await mail.status(folder);
        /** 'stored'; 'deferred' (not this round: the day's allowance); 'unparsed' (the original is kept, the copy marked failed); 'vanished' (the server dropped it between the listing and the fetch); 'refused' (the server would not give it now: the copy stays as it is, and a later round asks again). */
        const fetchOne = async (copy) => {
          const remaining = Math.max(0, config.dailyBytes - cursor.daily.bytes);
          if (remaining === 0 || copy.size > remaining) return 'deferred';
          const target = mailPath(config.dataDir, copy.folder, copy.uidvalidity, copy.uid);
          let stream;
          try {
            stream = await mail.fetchRaw(copy.folder, copy.uid);
          } catch (err) {
            // Listed a moment ago and gone now: one mail is passed over, and the round goes on behind it.
            if (err instanceof MailError && err.kind === 'gone') return 'vanished';
            // The server refuses this one original, a mail it cannot give (the client says so by the kind 'refused'). That
            // is no failure of the round: the mail behind it waits for none of it, and a later round asks again. Any other
            // failure — a line that is down, a server that cannot be understood — fails the round where it is.
            if (err instanceof MailError && err.kind === 'refused') return 'refused';
            throw err;
          }
          try {
            await writeRawAtomically(config.tmpDir, target, stream, { maxBytes: remaining });
          } catch (err) {
            if (err instanceof Error && err.message === 'the raw message is too large') return 'deferred';
            throw err;
          }
          cursor.daily.bytes += statSync(target).size;
          let parsed;
          try {
            parsed = await parseMailFile(target);
          } catch {
            // Not a poison pill for the folder: the original stays for download, the copy says it failed, and the
            // cursor goes on. No later round fetches it again; a later parser may be given the file deliberately.
            copy.emlPath = target;
            if (copy.messageId !== undefined) {
              db.prepare("UPDATE mail_meta SET fetch_state = 'failed', eml_path = ?, updated_at = ? WHERE message_id = ? AND folder = ? AND uidvalidity = ? AND uid = ?").run(target, now(), copy.messageId, copy.folder, String(copy.uidvalidity), copy.uid);
            }
            unparsed += 1;
            return 'unparsed';
          }
          const result = upsertMail(db, parsed, { ...copy, emlPath: target, fetchState: 'stored' }, { now: now(), owner: config.user });
          written += result.changed ? 1 : 0;
          originals += result.originalArrived === true ? 1 : 0;
          conversations.add(result.conversationId);
          return 'stored';
        };
        if (pending !== undefined) {
          if (status.messages === 0) {
            restated += markMailCopyVanished(db, { folder, uidvalidity: pending.uidvalidity, uid: pending.uid }, { now: now() }) ? 1 : 0;
          } else {
            // The server may have dropped a header-only original since it was listed. Ask before fetching it, so
            // one that is gone is retired here instead of making every round fail.
            const stillThere = new Set(await mail.searchAll(folder));
            if (!stillThere.has(Number(pending.uid))) restated += markMailCopyVanished(db, { folder, uidvalidity: pending.uidvalidity, uid: pending.uid }, { now: now() }) ? 1 : 0;
            else {
              const fetched = await fetchOne({ folder, uidvalidity: pending.uidvalidity, uid: pending.uid, seen: pending.seen === 1, size: pending.size, archiveId: pending.archiveId, messageId: pending.message_id });
              // Listed by the search a moment ago and gone at the fetch: retired here and now.
              if (fetched === 'vanished') restated += markMailCopyVanished(db, { folder, uidvalidity: pending.uidvalidity, uid: pending.uid }, { now: now() }) ? 1 : 0;
              // Refused: the copy stays as it is and goes to the back of the line; a later round asks for the original again.
              else if (fetched === 'refused') {
                refusedMessages.push(Number(pending.message_id));
                touchMailCopy(db, pending, { now: now() });
              }
            }
          }
        }

        const previousValidity = state.uidValidity;
        const changedValidity = state.uidValidity !== undefined && Number(state.uidValidity) !== Number(status.uidValidity);
        if (changedValidity) {
          // The old numbers stay until every mail has been read under the new ones. Written into the cursor now, and
          // saved with the next row that is handled; a round that fails before then finds the change still to be made,
          // and makes it again. Retired once the folder is caught up, over as many rounds as that takes.
          if (!Array.isArray(state.retireValidities)) state.retireValidities = [];
          if (!state.retireValidities.includes(previousValidity)) state.retireValidities.push(previousValidity);
        }
        const from = changedValidity ? 1 : (state.nextUid ?? 1);
        const last = status.uidNext - 1;
        if (from <= last) {
          const headers = (await mail.readHeaders(folder, from, last)).sort((a, b) => a.uid - b.uid);
          for (const header of headers) {
            const copy = {
              folder,
              uidvalidity: String(status.uidValidity),
              uid: header.uid,
              seen: header.flags.includes('\\Seen'),
              size: header.size,
              archiveId: cursor.arrival + 1,
              emlPath: '',
              fetchState: 'headers',
            };
            cursor.arrival += 1;
            const fetched = header.size > config.largeBytes ? 'deferred' : await fetchOne(copy);
            if (fetched === 'vanished') {
              // The server dropped this mail between the listing and the fetch. Nothing is stored for it; the cursor
              // passes it like any handled row.
            } else if (fetched !== 'stored') {
              // Deferred: too large for this round, or the day's allowance is spent: keep the header, wait with the
              // original. Refused: the head is kept the same way, and a later round asks for the original again.
              // Unparsed: the original is on disk and the copy says so.
              const result = upsertMail(db, headerParsed(header), { ...copy, fetchState: fetched === 'unparsed' ? 'failed' : 'headers' }, { now: now(), owner: config.user });
              written += result.changed ? 1 : 0;
              originals += result.originalArrived === true ? 1 : 0;
              conversations.add(result.conversationId);
              if (fetched === 'refused') refusedMessages.push(Number(result.messageId));
            }
            // Only this successfully handled row moves the cursor. If the server omitted the end of the range,
            // nextUid stays behind and the next round reads it again.
            state.nextUid = header.uid + 1;
            state.uidValidity = status.uidValidity;
            save();
          }
          if (state.nextUid !== undefined && state.nextUid <= last) caughtUp = false;
          else if (Array.isArray(state.retireValidities) && state.retireValidities.length > 0) {
            // The whole folder has been read under the new numbers; only now do the old numbers stop counting.
            for (const validity of state.retireValidities) restated += retireMailValidity(db, folder, validity, { now: now() });
            state.retireValidities = [];
            save();
          }
        } else {
          // Nothing new behind the cursor. Only a new validity starts the cursor over; a mailbox that reports a
          // smaller UIDNEXT must not pull it back behind messages this database already has.
          state.nextUid = changedValidity ? status.uidNext : Math.max(from, status.uidNext);
          state.uidValidity = status.uidValidity;
          // Nothing new under the new numbers: the folder is read, and the old numbers stop counting now.
          for (const validity of state.retireValidities ?? []) restated += retireMailValidity(db, folder, validity, { now: now() });
          state.retireValidities = [];
        }

        if (status.messages === 0) {
          // A mailbox the server says is empty is not asked for the flags or the UIDs of messages it does not have
          // (FETCH 1:* is refused by some servers). What was known here under these numbers is retired from the
          // database alone.
          restated += reconcileMailCopies(db, folder, status.uidValidity, [], { now: now() });
          state.lastFlagsAt = now();
          state.lastReconcileDay = day;
        } else {
          if (state.lastFlagsAt === undefined || now() - state.lastFlagsAt >= config.otherPollMs) {
            const flags = await mail.readFlags(folder, 0);
            restated += inFlagsTransaction(db, flags, folder, status.uidValidity, now());
            state.lastFlagsAt = now();
          }
          if (state.lastReconcileDay !== day) {
            const present = await mail.searchAll(folder);
            restated += reconcileMailCopies(db, folder, status.uidValidity, present, { now: now() });
            state.lastReconcileDay = day;
          }
        }
        state.lastAt = now();
        save();
      }
      cursor.backoffUntil = 0;
      cursor.backoffMs = 0;
      // What the system page shows of this channel, counted from the database rather than kept as a counter.
      const count = (sql) => db.prepare(sql).get().n;
      writeSyncState(db, 'mail', {
        progress: 1,
        detail: {
          messages: count("SELECT count(*) AS n FROM messages WHERE channel = 'mail'"),
          conversations: count("SELECT count(*) AS n FROM conversations WHERE channel = 'mail'"),
          unparsed: count("SELECT count(*) AS n FROM mail_meta WHERE fetch_state = 'failed' AND vanished_at IS NULL"),
        },
      });
      save();
      return { written, originals, unparsed, restated, refusedMessages, conversations: [...conversations], caughtUp };
    });
  } catch (err) {
    const withRestated = (error) => {
      // What the round had already changed of read state stands in the database. It is said with whichever error
      // ultimately escapes: the next round does not count the committed change again.
      if (restated > 0 && error !== null && typeof error === 'object') error.restated = restated;
      return error;
    };
    if (err instanceof MailError && !err.inBackoff && (err.kind === 'connection' || err.kind === 'timeout')) {
      cursor.backoffMs = Math.min(MAX_BACKOFF, Math.max(config.inboxPollMs, cursor.backoffMs * 2, config.inboxPollMs));
      cursor.backoffUntil = now() + cursor.backoffMs;
      try {
        save();
      } catch (saveError) {
        throw withRestated(saveError);
      }
    }
    throw withRestated(err);
  } finally {
    db.close();
  }
}

function inFlagsTransaction(db, rows, folder, uidvalidity, at) {
  // The update statements are deliberately independent of message text and never write the server.
  return inTransaction(db, () => {
    let changed = 0;
    for (const row of rows) {
      const sentAt = row.internalDate instanceof Date ? row.internalDate.getTime() : 0;
      if (sentAt < at - FLAGS_WINDOW) continue;
      changed += db.prepare('UPDATE mail_meta SET seen = ?, updated_at = ? WHERE folder = ? AND uidvalidity = ? AND uid = ? AND seen != ?').run(row.flags.includes('\\Seen') ? 1 : 0, at, folder, String(uidvalidity), row.uid, row.flags.includes('\\Seen') ? 1 : 0).changes;
    }
    return changed;
  });
}
