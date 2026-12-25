// One logical mail in messages, one row per folder copy in mail_meta. All writes of a copy share one transaction.
import { createHash } from 'node:crypto';
import { spaceCjk } from '../../db/fts.js';
import { inTransaction, upsertConversations, upsertMessages, upsertPeople } from '../store.js';
import { MAX_SANITIZED, sanitizeMailHtml } from './html.js';

const MAIL = 'mail';
const hash = (text) => createHash('sha256').update(text).digest('hex');
const addressOf = (one) => String(one?.address ?? '').trim().toLowerCase();
const sourceKey = (copy) => `${copy.folder}\0${copy.uidvalidity}\0${copy.uid}`;

/** The stable logical key: a normalized Message-ID, or the first source key only when the message has none. */
export function mailMessageKey(parsed, copy) {
  const id = String(parsed.messageId ?? '').trim().replace(/^<|>$/g, '').trim().toLowerCase();
  return hash(id === '' ? `source:${sourceKey(copy)}` : `id:${id}`);
}

function extension(filename) {
  return /\.([A-Za-z0-9]{1,12})$/.exec(filename)?.[1]?.toLowerCase() ?? '';
}

function attachmentRows(parsed) {
  return parsed.attachments.map((one) => ({
    kind: String(one.mime).startsWith('image/') ? 'image' : 'file',
    filename: String(one.filename ?? ''),
    ext: extension(String(one.filename ?? '')),
    mime: String(one.mime ?? 'application/octet-stream'),
    size: Number(one.size ?? 0),
    md5: String(one.md5 ?? ''),
    source: MAIL,
    local_path: '',
    part_ref: String(one.part ?? ''),
    cid: String(one.cid ?? ''),
    width: 0,
    height: 0,
  }));
}

/** What a mail whose sender names no address belongs with: the others that have none. A mail must still be read. */
const NO_SENDER = { name: '', address: '(no sender)' };
/** How that conversation is named: in Chinese, like every other name a page shows. */
const NO_SENDER_TITLE = '（无发件人）';

/** Writes one parsed copy. Repeating it changes neither arrival nor attachment ids. */
export function upsertMail(db, parsed, copy, { now = Date.now(), owner = '' } = {}) {
  const ownerAddress = String(owner).trim().toLowerCase();
  if (typeof copy.folder !== 'string' || copy.folder.trim() === '') throw new TypeError('a mail copy needs a folder');
  if (String(copy.uidvalidity ?? '') === '') throw new TypeError('a mail copy needs uidvalidity');
  if (!Number.isSafeInteger(copy.uid) || copy.uid <= 0) throw new TypeError('a mail copy needs a positive uid');
  const messageKey = mailMessageKey(parsed, copy);
  const extUid = `mail/${messageKey}`;
  // parseMailFile already sanitizes, but this exported boundary must be safe for every caller, including header imports.
  const safeHtml = sanitizeMailHtml(parsed.html ?? '', { maxBytes: MAX_SANITIZED });
  return inTransaction(db, () => {
    const beforeMessage = db.prepare('SELECT * FROM messages WHERE channel = ? AND ext_uid = ?').get(MAIL, extUid);
    const beforeCopy = db.prepare('SELECT * FROM mail_meta WHERE folder = ? AND uidvalidity = ? AND uid = ?').get(copy.folder, String(copy.uidvalidity), copy.uid);
    const beforeAttachments = beforeMessage === undefined ? [] : db.prepare('SELECT filename, mime, size, md5, part_ref, cid FROM attachments WHERE message_id = ? ORDER BY id').all(beforeMessage.id);
    // Whether any existing copy already made the original available. Ask before this copy is written: the first
    // original may arrive under another folder, and this is a page refresh, not a new-message count.
    const originalWasThere = beforeMessage === undefined || db.prepare("SELECT 1 FROM mail_meta WHERE message_id = ? AND eml_path != '' LIMIT 1").get(beforeMessage.id) !== undefined;

    const from = Array.isArray(parsed.from) ? parsed.from : [];
    const to = Array.isArray(parsed.to) ? parsed.to : [];
    const cc = Array.isArray(parsed.cc) ? parsed.cc : [];
    const sender = from[0] ?? { name: '', address: '' };
    const own = addressOf(sender) !== '' && addressOf(sender) === ownerAddress;
    // Sent mail belongs with its first recipient; grouping it by its sender would put every sent mail under "myself".
    // A received mail whose sender names no address (an automatic sender, or no From at all) belongs with the others
    // that have none: it is no reason to refuse the mail, or to stop a folder behind it.
    const peer = own ? (to[0] ?? sender) : addressOf(sender) === '' ? NO_SENDER : sender;
    const people = [...from, ...to, ...cc];
    const unique = new Map(people.filter((one) => addressOf(one) !== '').map((one) => [addressOf(one), { channel: MAIL, extId: addressOf(one), name: String(one.name ?? ''), isSelf: addressOf(one) === ownerAddress ? 1 : 0 }]));
    // The peer itself is a person too: the conversation is with it, even when no other address of the mail is known.
    if (!unique.has(addressOf(peer))) unique.set(addressOf(peer), { channel: MAIL, extId: addressOf(peer), name: String(peer.name ?? ''), isSelf: addressOf(peer) === ownerAddress ? 1 : 0 });
    const peopleIds = upsertPeople(db, [...unique.values()]);
    const recipients = [...to, ...cc];
    const direct = (to.length === 1 && addressOf(to[0]) === ownerAddress && cc.length === 0) || (own && recipients.length === 1);
    const type = direct ? 'single' : recipients.length > 1 ? 'group' : 'other';
    const conversationTitle = peer === NO_SENDER ? NO_SENDER_TITLE : String(peer.name ?? '') || addressOf(peer);
    const conversationId = upsertConversations(db, [{
      channel: MAIL,
      extId: addressOf(peer),
      type,
      title: conversationTitle,
      lastMsgAt: parsed.sentAt,
      updatedAt: now,
      peerId: peopleIds.get(addressOf(peer)) ?? null,
      newSince: 0,
    }]).get(addressOf(peer));
    const subject = String(parsed.subject ?? '');
    const text = String(parsed.text ?? '') || subject;
    const meta = {
      subject,
      messageId: String(parsed.messageId ?? ''),
      inReplyTo: String(parsed.inReplyTo ?? ''),
      references: Array.isArray(parsed.references) ? parsed.references : [],
      externalImages: Array.isArray(parsed.externalImages) ? parsed.externalImages.filter((one) => /^https?:\/\//i.test(String(one))) : safeHtml.externalImages,
      htmlTooLarge: parsed.htmlTooLarge === true || safeHtml.tooLarge,
      textTruncated: parsed.textTruncated === true,
    };
    const attachments = attachmentRows(parsed);
    const message = {
      channel: MAIL,
      convId: conversationId,
      extUid,
      senderId: peopleIds.get(addressOf(sender)) ?? peopleIds.get(addressOf(peer)),
      senderName: String(sender.name ?? '') || addressOf(sender),
      sentAt: parsed.sentAt,
      type: safeHtml.html === '' ? 'text' : 'rich',
      text,
      meta,
      quote: null,
      mentions: [],
      atMe: false,
      isSelf: own,
      isRevoked: false,
      archiveId: beforeMessage?.archive_id ?? copy.archiveId,
      attachments,
      fts: {
        body: spaceCjk(`${subject}\n${text}`),
        voice: '',
        ocr: '',
        quote_text: '',
        attach: spaceCjk(attachments.map((one) => one.filename).join('\n')),
        person: spaceCjk(`${sender.name ?? ''}\n${addressOf(sender)}`),
        conv: spaceCjk(conversationTitle),
      },
    };
    /** Writes this copy's row, with the headers it carries. */
    const writeCopy = (messageId) =>
      db.prepare(`INSERT INTO mail_meta (
          message_id, message_key, folder, uidvalidity, uid, subject, from_json, to_json, cc_json, in_reply_to, references_json,
          to_type, seen, eml_path, fetch_state, vanished_at, size, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
        ON CONFLICT (folder, uidvalidity, uid) DO UPDATE SET
          message_id = excluded.message_id, message_key = excluded.message_key, subject = excluded.subject,
          from_json = excluded.from_json, to_json = excluded.to_json, cc_json = excluded.cc_json,
          in_reply_to = excluded.in_reply_to, references_json = excluded.references_json, to_type = excluded.to_type,
          seen = excluded.seen, eml_path = excluded.eml_path, fetch_state = excluded.fetch_state,
          vanished_at = NULL, size = excluded.size, updated_at = excluded.updated_at`)
        .run(messageId, messageKey, copy.folder, String(copy.uidvalidity), copy.uid, subject, JSON.stringify(from), JSON.stringify(to), JSON.stringify(cc), String(parsed.inReplyTo ?? ''), JSON.stringify(meta.references), type, copy.seen === true ? 1 : 0, String(copy.emlPath ?? ''), String(copy.fetchState ?? 'stored'), Number(copy.size ?? 0), now);

    // A copy that has no original read yet (a header row, or one that failed) adds itself only, when the message is
    // here already. It carries nothing that could improve the message, and must not replace what another copy gave
    // it: a body, a page, files and the words to search by.
    if (beforeMessage !== undefined && (copy.fetchState === 'headers' || copy.fetchState === 'failed')) {
      writeCopy(Number(beforeMessage.id));
      // A failed parse can still bring the first original: the body is not improved, but an open row may now download it.
      const originalArrived = !originalWasThere && String(copy.emlPath ?? '') !== '';
      return { messageId: Number(beforeMessage.id), conversationId, changed: false, ...(originalArrived ? { originalArrived: true } : {}) };
    }

    upsertMessages(db, [message], { syncedAt: now });
    const messageId = Number(db.prepare('SELECT id FROM messages WHERE channel = ? AND ext_uid = ?').get(MAIL, extUid).id);
    db.prepare('UPDATE messages SET html_sanitized = ? WHERE id = ?').run(safeHtml.html, messageId);
    writeCopy(messageId);

    const attachmentShape = (one) => [one.filename, one.mime, one.size, one.md5, one.part_ref, one.cid];
    const after = {
      text,
      html: safeHtml.html,
      meta: JSON.stringify(meta),
      seen: copy.seen === true ? 1 : 0,
      emlPath: String(copy.emlPath ?? ''),
      fetchState: String(copy.fetchState ?? 'stored'),
      size: Number(copy.size ?? 0),
      attachments: attachments.map(attachmentShape),
    };
    let changed;
    if (beforeMessage === undefined) {
      changed = true; // a logical message that was not here before
    } else if (beforeCopy === undefined) {
      // Another folder's copy of a message already stored. It is new mail only if what it says differs from
      // what was stored: a second copy of the same words must not be counted (or announced) as a new message.
      const content = (textOf, html, metaJson, rows) => JSON.stringify([textOf, html, metaJson, rows]);
      changed = content(beforeMessage.text, beforeMessage.html_sanitized, beforeMessage.meta_json, beforeAttachments.map(attachmentShape)) !== content(text, after.html, after.meta, after.attachments);
    } else {
      // What the pages show of this copy's mail: its words, its page, its meta, whether the server has it read, and
      // its files. Where the original lies, how far this copy got and how big it is are not news: a second copy of a
      // mail that is already here is not announced again when its original arrives.
      const shown = ({ text, html, meta, seen, attachments }) => JSON.stringify([text, html, meta, seen, attachments]);
      const before = {
        text: beforeMessage.text,
        html: beforeMessage.html_sanitized,
        meta: beforeMessage.meta_json,
        seen: beforeCopy.seen,
        attachments: beforeAttachments.map(attachmentShape),
      };
      changed = shown(before) !== shown(after);
    }
    const originalArrived = beforeMessage !== undefined && !originalWasThere && after.emlPath !== '';
    return { messageId, conversationId, changed, ...(originalArrived ? { originalArrived: true } : {}) };
  });
}

/** Marks one source copy vanished; it never deletes the logical message or another folder's copy. */
export function markMailCopyVanished(db, copy, { now = Date.now() } = {}) {
  return inTransaction(db, () => db.prepare('UPDATE mail_meta SET vanished_at = ?, updated_at = ? WHERE folder = ? AND uidvalidity = ? AND uid = ?').run(now, now, copy.folder, String(copy.uidvalidity), copy.uid).changes > 0);
}

/** After a UIDVALIDITY change the old numbers address nothing on the server: those copies are retired, never deleted. */
export function retireMailValidity(db, folder, uidvalidity, { now = Date.now() } = {}) {
  return inTransaction(db, () => db.prepare('UPDATE mail_meta SET vanished_at = ?, updated_at = ? WHERE folder = ? AND uidvalidity = ? AND vanished_at IS NULL').run(now, now, folder, String(uidvalidity)).changes);
}

/** Reconciles one folder against UID SEARCH ALL, without deleting any row. A copy present again is made live first. */
export function reconcileMailCopies(db, folder, uidvalidity, presentUids, { now = Date.now() } = {}) {
  const present = new Set([...presentUids].map(Number));
  return inTransaction(db, () => {
    let changed = 0;
    for (const row of db.prepare('SELECT id, uid, vanished_at FROM mail_meta WHERE folder = ? AND uidvalidity = ?').all(folder, String(uidvalidity))) {
      if (present.has(Number(row.uid))) {
        // Only a copy the server actually has can come back. Count its revival once, not on every later reconcile.
        changed += db.prepare('UPDATE mail_meta SET vanished_at = NULL, updated_at = ? WHERE id = ? AND vanished_at IS NOT NULL').run(now, row.id).changes;
      } else {
        // An already vanished row is not changed again; in particular, a pending copy retired above is not counted twice.
        changed += db.prepare('UPDATE mail_meta SET vanished_at = ?, updated_at = ? WHERE id = ? AND vanished_at IS NULL').run(now, now, row.id).changes;
      }
    }
    return changed;
  });
}

/**
 * Marks when a copy was last asked for. The copies still waiting for their original are asked for oldest first, so
 * one that is put back (the server would not give it) goes behind the others, and they take their turn.
 */
export function touchMailCopy(db, copy, { now = Date.now() } = {}) {
  return db.prepare('UPDATE mail_meta SET updated_at = ? WHERE folder = ? AND uidvalidity = ? AND uid = ?').run(now, copy.folder, String(copy.uidvalidity), copy.uid).changes > 0;
}

/** True only when the logical message has at least one known copy and every copy has vanished. */
export function mailIsVanished(db, messageId) {
  const row = db.prepare('SELECT count(*) AS total, sum(CASE WHEN vanished_at IS NULL THEN 1 ELSE 0 END) AS live FROM mail_meta WHERE message_id = ?').get(Number(messageId));
  return row.total > 0 && row.live === 0;
}
