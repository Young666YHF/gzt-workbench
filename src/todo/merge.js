/**
 * One thing sent on two channels is one to-do (the spec's 8.3, and the design's sixteenth section, item 16).
 * v1c asks no model about it: the fingerprint of the words, or titles that say the same in other words, or the
 * same file under another day's name, within forty-eight hours each way of the message the to-do came from.
 * Splitting a merged one, and asking the model about the pairs we cannot tell, are for v2.
 */
import { plainOf } from './rules.js';
import { dropPlanned } from './store.js';

const HOUR = 60 * 60 * 1000;
const WINDOW = 48 * HOUR;

/** The words of a title, for comparing two titles: no spacing, signs or case. */
export function normalize(text) {
  return plainOf(text).replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
}

/** The pairs of neighbouring characters of a text: what two titles are compared by. A single character is one. */
export function bigrams(text) {
  const words = [...normalize(text)];
  if (words.length <= 1) return new Set(words.length === 0 ? [] : [words[0]]);
  const pairs = new Set();
  for (let index = 0; index + 1 < words.length; index += 1) pairs.add(words[index] + words[index + 1]);
  return pairs;
}

/** How alike two titles are, from 0 to 1: twice the pairs they share over the pairs they have between them. */
export function similarity(one, other) {
  const first = bigrams(one);
  const second = bigrams(other);
  if (first.size === 0 || second.size === 0) return 0;
  let shared = 0;
  for (const pair of first) if (second.has(pair)) shared += 1;
  return (2 * shared) / (first.size + second.size);
}

/** A file's name without what a day or a version adds to it, so that the same file sent again is known. */
export function fileKey(filename) {
  return String(filename ?? '')
    .toLowerCase()
    .replace(/\d{4}[-_年.]?\d{1,2}[-_月.]?\d{1,2}日?/gu, '')
    .replace(/[vV]_?\d+(?:\.\d+)*/gu, '')
    .replace(/[（(]\d+[)）]/gu, '')
    .replace(/[\s_\-]+/gu, '')
    .replace(/\.(?=\.)/gu, '');
}

/** The numbers a text carries, in order: what tells the first report from the second, or one day from another. */
const numbersOf = (text) => String(text ?? '').match(/\d+(?:\.\d+)?/gu) ?? [];

/** Whether a due moment is only the end of a day, as the rules read a day named without a time. */
function endOfDay(at) {
  const date = new Date(at);
  return (date.getHours() === 17 && date.getMinutes() === 30) || (date.getHours() === 23 && date.getMinutes() === 59);
}

/**
 * The open to-do this message belongs to, or null. Open means waiting to be confirmed, running or postponed;
 * a finished or dismissed one is not a twin, and the thing starts again.
 *
 * Two titles alone can be nearly the same for two different things - "提交安全生产报表" and "提交安全生产月报"
 * share most of their pairs of characters. Where both rest on a quoted sentence, the likeness is asked of the
 * title and that sentence together; where either has none, of the title alone.
 *
 * A twin is always of the same kind (2026-12-19): work given to somebody is the same work only as work given
 * to the same somebody, and never as a to-do of the owner's own. The fingerprint leaves the name out, so without
 * this the same words to two people would read as one thing said twice.
 */
export function findTwin(db, { fingerprint = '', title = '', basis = '', at, dueAt, attachment = null, assignee = '' }) {
  if (at === undefined || at === null) return null;
  const rows = db
    .prepare(
      `SELECT t.id AS id, t.title AS title, t.basis AS basis, t.due_at AS dueAt, t.fingerprint AS fingerprint, m.id AS messageId,
              a.filename AS filename, a.size AS size
       FROM todos t
       JOIN todo_sources s ON s.todo_id = t.id
       JOIN messages m ON m.id = s.message_id
       LEFT JOIN attachments a ON a.message_id = m.id
       WHERE t.status IN ('pending', 'active', 'snoozed') AND t.assignee = ? AND m.sent_at BETWEEN ? AND ?
       ORDER BY t.id`,
    )
    .all(assignee, at - WINDOW, at + WINDOW);
  const wanted = attachment === null ? null : { name: fileKey(attachment.filename), size: Number(attachment.size) };
  let byTitle = null;
  let byFile = null;
  for (const row of rows) {
    if (fingerprint !== '' && row.fingerprint === fingerprint) return row.id;
    if (byTitle === null) {
      const bothQuoted = basis.trim() !== '' && String(row.basis ?? '').trim() !== '';
      const mine = bothQuoted ? `${title} ${basis}` : title;
      const theirs = bothQuoted ? `${row.title} ${row.basis}` : row.title;
      // Nearly the same words are not the same thing when a number differs (the first report and the second) or
      // when the two are due a half a day apart.
      const numbersDiffer = numbersOf(mine).length > 0 && numbersOf(theirs).length > 0 && numbersOf(mine).join(',') !== numbersOf(theirs).join(',');
      const dueApart = dueAt !== undefined && dueAt !== null && row.dueAt !== null && Math.abs(row.dueAt - dueAt) > 12 * HOUR;
      if (!numbersDiffer && !dueApart && similarity(mine, theirs) >= 0.7) byTitle = row.id;
    }
    if (byFile === null && wanted !== null && wanted.name !== '' && row.filename !== null && fileKey(row.filename) === wanted.name && Number(row.size) === wanted.size) byFile = row.id;
  }
  return byTitle ?? byFile;
}

/**
 * Adds a message to a to-do as another place the same thing was said. If the new message says the due time more
 * clearly - there was none, or there was only the end of a day and now there is a time of day - the to-do takes
 * it, and the change is written down.
 */
export function attachAsDuplicate(db, todoId, { messageId, dueAt = null, dueText = '', now = Date.now() }) {
  db.prepare('INSERT OR IGNORE INTO todo_sources (todo_id, message_id, role, at) VALUES (?, ?, ?, ?)').run(Number(todoId), Number(messageId), 'duplicate', now);
  db.prepare('INSERT INTO todo_events (todo_id, action, reason, at) VALUES (?, ?, ?, ?)').run(Number(todoId), 'duplicate', String(messageId), now);
  db.prepare('UPDATE candidate_log SET todo_id = ? WHERE message_id = ?').run(Number(todoId), Number(messageId));
  const row = db.prepare('SELECT due_at AS dueAt, due_text AS dueText FROM todos WHERE id = ?').get(Number(todoId));
  if (row === undefined) return;
  const clearer = dueAt !== null && (row.dueAt === null || (!endOfDay(dueAt) && endOfDay(row.dueAt)));
  if (clearer) {
    db.prepare('UPDATE todos SET due_at = ?, due_text = ?, updated_at = ? WHERE id = ?').run(dueAt, String(dueText ?? '').slice(0, 60), now, Number(todoId));
    // What was planned to be said of the old time is dropped; the next tick plans for the clearer one.
    dropPlanned(db, Number(todoId));
    db.prepare('INSERT INTO todo_events (todo_id, action, reason, at) VALUES (?, ?, ?, ?)').run(Number(todoId), 'due_updated', String(dueText ?? '').slice(0, 60), now);
  }
}
