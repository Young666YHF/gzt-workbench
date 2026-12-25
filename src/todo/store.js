/**
 * What a to-do is, and what the owner can do with it (the spec's 8.2 and 8.5). Every change is one transaction:
 * the row, its event, and - for an act of the owner's - one line in the audit with the to-do's number and no
 * words of it. The engine makes to-dos; the owner confirms, finishes, postpones, dismisses, edits, merges,
 * reopens and undoes.
 *
 * What the owner says of a to-do is counted for or against its sender and the rules that hit its message: a
 * confirmation and a finish for them, a false alarm against them. Three of the five reasons for "not a to-do"
 * also put the fingerprint of the words on the blacklist, so the same words are never a to-do again.
 */
import { inTransaction } from '../sync/store.js';
import { OWN_WORDS } from './rules.js';
import { recordAudit } from '../server/audit.js';

export class TodoError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'TodoError';
    this.code = code;
  }
}

const DAY = 24 * 60 * 60 * 1000;
const THIRTY_DAYS = 30 * DAY;
const OPEN = ['pending', 'active', 'snoozed'];
const TIERS = ['high', 'medium', 'rule', 'manual'];
/** The state a to-do is in after an act, for finding where an undo takes it back to. An undo keeps its own word. */
const AFTER = { made: 'pending', confirmed: 'active', done: 'done', cancelled: 'cancelled', ignored: 'cancelled', snoozed: 'snoozed', reopened: 'active', expired: 'expired', merged: 'merged' };
/** Why the owner said it is no to-do: a notice, already done, a duplicate, not the owner's, nothing to do with the owner. */
const REASONS = ['notice', 'done', 'duplicate', 'not_mine', 'unrelated'];
/** Three of them say the words themselves were no to-do: those fingerprints are blacklisted. "Done" and "duplicate" do not. */
const FALSE_ALARM = new Set(['notice', 'not_mine', 'unrelated']);

const clip = (text, count) => [...String(text)].slice(0, count).join('');

function read(db, id) {
  const row = db.prepare('SELECT * FROM todos WHERE id = ?').get(Number(id));
  if (row === undefined) throw new TodoError(`no to-do numbered ${id}`, 'not found');
  return row;
}

function mustBe(row, states) {
  if (!states.includes(row.status)) throw new TodoError(`a to-do that is ${row.status} cannot do that`, 'wrong state');
}

/**
 * One change of a to-do: its row, one event, and one audit line when an owner did it. `also` runs in the same
 * transaction. The event keeps its `reason`; the audit line carries only `detail`, which is a number or a fixed
 * word and never a sentence of anyone's (the spec's item 20).
 */
function change(db, row, { action, reason = '', at, actor = 'owner', ip = '', set = {}, detail = '', also }) {
  return inTransaction(db, () => {
    const columns = Object.keys(set);
    const assignments = columns.map((name) => `${name} = ?`).join(', ');
    db.prepare(`UPDATE todos SET updated_at = ?${assignments === '' ? '' : `, ${assignments}`} WHERE id = ?`).run(at, ...columns.map((name) => set[name]), row.id);
    db.prepare('INSERT INTO todo_events (todo_id, action, reason, at) VALUES (?, ?, ?, ?)').run(row.id, action, reason, at);
    if (actor !== '') recordAudit(db, { at, actor, action: `todo.${action}`, target: String(row.id), ip, detail });
    also?.();
  });
}

/**
 * Makes a to-do and its sources, in one transaction. The same message is never a source twice. `actor` is left
 * empty by the engine: making a to-do is the workbench's doing, and only the owner's own making is audited.
 */
export function createTodo(db, fields) {
  const {
    title,
    kind = '',
    detail = '',
    status = 'pending',
    dueAt = null,
    dueText = '',
    priority = '中',
    ownerIsMe = true,
    // Whom the work was given to, where the owner gave it out (2026-12-19): empty for the owner's own to-do.
    assignee = '',
    deliverable = '',
    deliverTo = '',
    confidence = 0,
    ruleScore = 0,
    tier = 'manual',
    reason = '',
    basis = '',
    fingerprint = '',
    fromMessageId = null,
    sources = [],
    now = Date.now(),
    actor = '',
    ip = '',
  } = fields;
  if (typeof title !== 'string' || title.trim() === '') throw new TodoError('a to-do needs a title', 'wrong state');
  if (!TIERS.includes(tier)) throw new TodoError(`no such tier: ${tier}`, 'wrong state');
  // The engine calls this inside its filing transaction, where the last scope check and the insert share one lock.
  // Everywhere else this opens the transaction itself, as before.
  const make = () => {
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO todos (status, title, kind, detail, due_at, due_text, priority, owner_is_me, assignee, deliverable, deliver_to, confidence, rule_score, tier, reason, basis, fingerprint, from_message_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(status, title.trim(), kind, detail, dueAt, dueText, priority, ownerIsMe ? 1 : 0, assignee, deliverable, deliverTo, confidence, ruleScore, tier, reason, basis, fingerprint, fromMessageId, now, now);
    const id = Number(lastInsertRowid);
    const putSource = db.prepare('INSERT OR IGNORE INTO todo_sources (todo_id, message_id, role, at) VALUES (?, ?, ?, ?)');
    const point = db.prepare('UPDATE candidate_log SET todo_id = ? WHERE message_id = ?');
    for (const source of sources) {
      putSource.run(id, Number(source.messageId), source.role ?? 'origin', now);
      point.run(id, Number(source.messageId));
    }
    // The event of the making keeps the state the to-do was made in: most wait to be confirmed, but one of the
    // owner's own, or a high one while automatic confirming is on, is running from the start.
    db.prepare('INSERT INTO todo_events (todo_id, action, reason, at) VALUES (?, ?, ?, ?)').run(id, 'made', status, now);
    if (actor !== '') recordAudit(db, { at: now, actor, action: 'todo.made', target: String(id), ip });
    return id;
  };
  return db.isTransaction ? make() : inTransaction(db, make);
}

/** What the owner said of a to-do, counted for or against its sender and the rules that hit its source messages. */
function countFeedback(db, todoId, kind) {
  const sources = db.prepare('SELECT message_id AS id FROM todo_sources WHERE todo_id = ?').all(todoId);
  for (const { id: messageId } of sources) {
    // Work the owner gave out comes from his own message: what he says of it is not counted for or against him as
    // a sender (2026-12-19).
    const sender = db.prepare('SELECT sender_id AS id, is_self AS isSelf FROM messages WHERE id = ?').get(messageId);
    if (sender !== undefined && sender.isSelf !== 1 && sender.id !== null && sender.id !== undefined) {
      db.prepare(`INSERT INTO senders_stats (sender_id, confirmed, false_alarms) VALUES (?, ?, ?) ON CONFLICT (sender_id) DO UPDATE SET ${kind} = ${kind} + 1`).run(sender.id, kind === 'confirmed' ? 1 : 0, kind === 'confirmed' ? 0 : 1);
    }
    const hits = db.prepare('SELECT hits_json AS hits FROM candidate_log WHERE message_id = ?').get(messageId)?.hits;
    if (hits === undefined) continue;
    for (const hit of JSON.parse(hits || '[]')) {
      if (Number.isInteger(hit?.id)) db.prepare(`UPDATE rules SET ${kind} = ${kind} + 1 WHERE id = ?`).run(hit.id);
    }
  }
}

/**
 * The key under which a to-do's words are kept off the lists (2026-12-19). The owner's own words - a dispatch of his
 * that he said was no to-do - are kept under a mark of their own: one list for both directions silenced the same
 * words in the other, and a request sent to him after he had dismissed the same words as his own dispatch made no
 * to-do (found in review).
 */
function blacklistKey(db, row) {
  if (row.fingerprint === '') return '';
  const own = db.prepare('SELECT 1 FROM todo_sources s JOIN messages m ON m.id = s.message_id WHERE s.todo_id = ? AND m.is_self = 1 LIMIT 1').get(row.id) !== undefined;
  return own ? OWN_WORDS + row.fingerprint : row.fingerprint;
}

/** Takes back what a dismissal counted, and lets its words through again unless another dismissal still bars them. */
function reverseDismissal(db, row, reason) {
  if (!REASONS.includes(reason)) return;
  const kind = FALSE_ALARM.has(reason) ? 'false_alarms' : 'confirmed';
  const sources = db.prepare('SELECT message_id AS id FROM todo_sources WHERE todo_id = ?').all(row.id);
  for (const { id: messageId } of sources) {
    const sender = db.prepare('SELECT sender_id AS id, is_self AS isSelf FROM messages WHERE id = ?').get(messageId);
    if (sender !== undefined && sender.isSelf !== 1 && sender.id !== null && sender.id !== undefined) db.prepare(`UPDATE senders_stats SET ${kind} = CASE WHEN ${kind} > 0 THEN ${kind} - 1 ELSE 0 END WHERE sender_id = ?`).run(sender.id);
    const hits = db.prepare('SELECT hits_json AS hits FROM candidate_log WHERE message_id = ?').get(messageId)?.hits;
    if (hits === undefined) continue;
    for (const hit of JSON.parse(hits || '[]')) {
      if (Number.isInteger(hit?.id)) db.prepare(`UPDATE rules SET ${kind} = CASE WHEN ${kind} > 0 THEN ${kind} - 1 ELSE 0 END WHERE id = ?`).run(hit.id);
    }
  }
  const key = blacklistKey(db, row);
  if (!FALSE_ALARM.has(reason) || key === '') return;
  // Under the same mark only: a dismissal of the same words in the other direction bars nothing here.
  const dismissed = db.prepare("SELECT id, fingerprint FROM todos WHERE id != ? AND fingerprint = ? AND status = 'cancelled' AND dismissed_reason IN ('notice', 'not_mine', 'unrelated')").all(row.id, row.fingerprint);
  if (!dismissed.some((other) => blacklistKey(db, other) === key)) db.prepare('DELETE FROM todo_blacklist WHERE fingerprint = ?').run(key);
}

/** Confirms a to-do that was waiting: it is running now. */
export function confirmTodo(db, id, { now = Date.now(), actor = 'owner', ip = '' } = {}) {
  const row = read(db, id);
  mustBe(row, ['pending']);
  change(db, row, { action: 'confirmed', at: now, actor, ip, set: { status: 'active' }, also: () => countFeedback(db, row.id, 'confirmed') });
}

/** Finishes one, from waiting, running or postponed. */
export function doneTodo(db, id, { now = Date.now(), actor = 'owner', ip = '', sourceMessageId = null } = {}) {
  const row = read(db, id);
  mustBe(row, OPEN);
  change(db, row, {
    action: 'done',
    at: now,
    actor,
    ip,
    set: { status: 'done', done_at: now },
    also: () => {
      countFeedback(db, row.id, 'confirmed');
      if (sourceMessageId !== null) db.prepare('INSERT OR IGNORE INTO todo_sources (todo_id, message_id, role, at) VALUES (?, ?, ?, ?)').run(row.id, Number(sourceMessageId), 'done', now);
    },
  });
}

/** Cancels one, with a word of why if the owner gave one. */
export function cancelTodo(db, id, { now = Date.now(), actor = 'owner', ip = '', reason = '' } = {}) {
  const row = read(db, id);
  mustBe(row, OPEN);
  change(db, row, { action: 'cancelled', reason: clip(reason, 60), at: now, actor, ip, set: { status: 'cancelled', done_at: null } });
}

/** Reopens a finished or cancelled one, within thirty days of its finishing or cancelling. */
export function reopenTodo(db, id, { now = Date.now(), actor = 'owner', ip = '' } = {}) {
  const row = read(db, id);
  mustBe(row, ['done', 'cancelled']);
  const last = db.prepare("SELECT action, reason, at FROM todo_events WHERE todo_id = ? AND action IN ('done', 'cancelled', 'ignored') ORDER BY id DESC LIMIT 1").get(row.id);
  if (last === undefined || now - last.at > THIRTY_DAYS) throw new TodoError('a finished or cancelled to-do can be reopened for thirty days only', 'too late');
  change(db, row, {
    action: 'reopened',
    at: now,
    actor,
    ip,
    set: { status: 'active', done_at: null, dismissed_reason: '', snooze_until: null },
    also: last.action === 'ignored' ? () => reverseDismissal(db, row, last.reason) : undefined,
  });
}

/** A moment in the quiet hours (22:00 to 7:30) is moved to half past seven in the morning. */
function outOfQuietHours(at) {
  const date = new Date(at);
  const minutes = date.getHours() * 60 + date.getMinutes();
  if (minutes >= 22 * 60) date.setDate(date.getDate() + 1);
  if (minutes >= 22 * 60 || minutes < 7 * 60 + 30) return date.setHours(7, 30, 0, 0);
  return at;
}

/** When a postponement ends: an hour, tonight at eight (tomorrow's eight once it is past), tomorrow at nine, or a moment of the owner's. */
export function snoozeUntil(choice, now = Date.now()) {
  let at;
  if (choice === '1h') at = now + 60 * 60 * 1000;
  else if (choice === 'tonight') {
    at = new Date(now).setHours(20, 0, 0, 0);
    if (at <= now) at += DAY;
  } else if (choice === 'tomorrow') {
    const date = new Date(now);
    date.setDate(date.getDate() + 1);
    at = date.setHours(9, 0, 0, 0);
  } else if (typeof choice === 'number' && Number.isFinite(choice)) at = choice;
  else throw new TodoError(`no such postponement: ${choice}`, 'wrong state');
  return outOfQuietHours(at);
}

/** Postpones one until then. A postponed one is not postponed again: it is woken or undone first. */
export function snoozeTodo(db, id, { until, now = Date.now(), actor = 'owner', ip = '' } = {}) {
  const row = read(db, id);
  mustBe(row, ['pending', 'active']);
  const at = snoozeUntil(until, now);
  change(db, row, { action: 'snoozed', reason: String(at), at: now, actor, ip, set: { status: 'snoozed', snooze_until: at } });
  return at;
}

/** Says a to-do is no to-do, with one of the five reasons. */
export function ignoreTodo(db, id, reason, { now = Date.now(), actor = 'owner', ip = '' } = {}) {
  const row = read(db, id);
  mustBe(row, OPEN);
  if (!REASONS.includes(reason)) throw new TodoError(`no such reason: ${reason}`, 'wrong state');
  const against = FALSE_ALARM.has(reason);
  change(db, row, {
    action: 'ignored',
    reason,
    detail: reason,
    at: now,
    actor,
    ip,
    set: { status: 'cancelled', dismissed_reason: reason, done_at: null },
    also: () => {
      countFeedback(db, row.id, against ? 'false_alarms' : 'confirmed');
      if (against && row.fingerprint !== '') db.prepare('INSERT OR IGNORE INTO todo_blacklist (fingerprint, at) VALUES (?, ?)').run(blacklistKey(db, row), now);
    },
  });
}

/** Changes a title, or a due time and the words it was said in. */
export function editTodo(db, id, { title, dueAt, dueText }, { now = Date.now(), actor = 'owner', ip = '' } = {}) {
  const row = read(db, id);
  mustBe(row, OPEN);
  const set = {};
  if (title !== undefined) {
    if (typeof title !== 'string' || title.trim() === '') throw new TodoError('a to-do needs a title', 'wrong state');
    set.title = clip(title.trim(), 200);
  }
  const dueChanged = dueAt !== undefined && dueAt !== row.due_at;
  if (dueAt !== undefined) {
    set.due_at = dueAt;
    // The wording is rewritten only when one is given: a call that names the time alone keeps the words the
    // message said. No time at all is no wording either.
    if (dueText !== undefined) set.due_text = clip(dueText, 60);
    else if (dueAt === null) set.due_text = '';
  }
  change(db, row, { action: 'edited', at: now, actor, ip, set, also: dueChanged ? () => dropPlanned(db, row.id) : undefined });
}

/** Merges one into another: its sources move, and it points at the one that is left. */
export function mergeTodo(db, id, intoId, { now = Date.now(), actor = 'owner', ip = '' } = {}) {
  const row = read(db, id);
  const into = read(db, intoId);
  if (row.id === into.id) throw new TodoError('a to-do cannot be merged into itself', 'wrong state');
  mustBe(row, OPEN);
  mustBe(into, OPEN);
  // Work given out is merged only with work given to the same person (2026-12-19, found in review): into a to-do of
  // the owner's own it would leave the list of work given out, and into a piece given to somebody else the other
  // side's word would be kept for neither.
  if (row.assignee !== into.assignee) throw new TodoError('only to-dos given to the same person, or to none, can be merged', 'wrong state');
  change(db, row, {
    action: 'merged',
    reason: String(into.id),
    detail: String(into.id),
    at: now,
    actor,
    ip,
    set: { status: 'merged', merged_into: into.id },
    also: () => {
      db.prepare('INSERT OR IGNORE INTO todo_sources (todo_id, message_id, role, at) SELECT ?, message_id, role, at FROM todo_sources WHERE todo_id = ?').run(into.id, row.id);
      db.prepare('DELETE FROM todo_sources WHERE todo_id = ?').run(row.id);
      db.prepare('UPDATE candidate_log SET todo_id = ? WHERE todo_id = ?').run(into.id, row.id);
    },
  });
}

/**
 * What was planned to be said of a to-do about its due time - the morning of the day, two hours before, the
 * mornings after it is overdue - is dropped when that time changes: the next tick plans for the new one.
 */
export function dropPlanned(db, todoId) {
  db.prepare("DELETE FROM reminders WHERE todo_id = ? AND status = 'pending' AND kind IN ('due_day', 'before_due', 'overdue', 'no_due')").run(Number(todoId));
}

/**
 * The state a to-do is in after a list of its events, by reading them. The making, an undo and an awakening
 * remember the state they led to; a making that remembers nothing (before this was written down) made one that
 * waits to be confirmed.
 */
export function statusOfEvents(events) {
  let status = 'pending';
  for (const one of events) {
    // An awakening from before its resulting state was written down always meant going back to running.
    status = one.action === 'awakened' ? one.reason || 'active' : one.action === 'undone' ? one.reason : one.action === 'made' && one.reason !== '' ? one.reason : (AFTER[one.action] ?? status);
  }
  return status;
}

/**
 * Whether the owner has said yes to a to-do, for the lists and the counts, read from its events in the order they
 * came as the awakening reads them. The latest act of his will decides: a making, a confirmation, a reopening, an
 * undo that took it back to somewhere else than postponed, or an awakening. A postponement is no act of will: it
 * keeps what was, so a piece put off while it still waited goes on waiting, and one whose yes he took back and
 * then put off waits again. A reopening is a yes, whatever it was before it was cancelled. An awakening from
 * before its state was written down always meant going back to running (2026-12-19, found in review: read as
 * "ever confirmed", both of those were miscounted). Names the table `todos`.
 */
export const SAID_YES = `COALESCE((SELECT CASE e.action WHEN 'made' THEN e.reason NOT IN ('', 'pending') WHEN 'awakened' THEN e.reason != 'pending' WHEN 'undone' THEN e.reason != 'pending' ELSE 1 END
  FROM todo_events e
  WHERE e.todo_id = todos.id AND (e.action IN ('made', 'confirmed', 'reopened', 'awakened') OR (e.action = 'undone' AND e.reason != 'snoozed'))
  ORDER BY e.id DESC LIMIT 1), 0)`;

/** Takes back the last act - a finish, a cancelling, a dismissing, a postponement or a confirmation - within thirty days of it. */
export function undoTodo(db, id, { now = Date.now(), actor = 'owner', ip = '' } = {}) {
  const row = read(db, id);
  const events = db.prepare('SELECT action, reason, at FROM todo_events WHERE todo_id = ? ORDER BY id').all(row.id);
  const last = events.at(-1);
  if (last === undefined || !['done', 'cancelled', 'ignored', 'snoozed', 'confirmed'].includes(last.action)) throw new TodoError('the last act cannot be undone', 'wrong state');
  if (now - last.at > THIRTY_DAYS) throw new TodoError('an act can be undone for thirty days only', 'too late');
  const before = statusOfEvents(events.slice(0, -1));
  change(db, row, {
    action: 'undone',
    reason: before,
    at: now,
    actor,
    ip,
    set: { status: before, done_at: before === 'done' ? row.done_at : null, dismissed_reason: '', snooze_until: before === 'snoozed' ? row.snooze_until : null },
    also: last.action === 'ignored' ? () => reverseDismissal(db, row, last.reason) : undefined,
  });
}
