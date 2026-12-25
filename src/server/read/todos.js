/**
 * What the pages of to-dos read: the list in the order of what is due (overdue first), one to-do with where it
 * came from, the counts of the overview, and what the model has cost today.
 */
import { limitOf, listKeyOf, parseListCursor } from './paging.js';
import { SAID_YES } from '../../todo/store.js';
import { RefusedError } from './errors.js';

const OPEN = "('pending', 'active', 'snoozed')";
/**
 * Work the owner gave out (2026-12-19) is a to-do with a name in `assignee`. It is the owner's to keep track of,
 * not to do: it stands in none of the counts and lists of what the owner has to do, and has counts of its own.
 */
const OWN = "assignee = ''";
const GIVEN = "assignee != ''";
/**
 * Whether the owner has said yes to a to-do, read from its events (`SAID_YES` in the store): what was made waiting
 * and never confirmed, put off or not, still waits for his yes (2026-12-19, found in review: cut by status alone, a
 * piece given out and put off stood with the confirmed ones; read as "ever confirmed", a yes taken back and then
 * put off did too, and a piece cancelled and reopened before it was ever confirmed stood in no list).
 */
const CONFIRMED = SAID_YES;
const WAITING = `(status = 'pending' OR (status = 'snoozed' AND NOT ${CONFIRMED}))`;
const DAY = 86400000;
const WEEK = 7 * DAY;
/** When today ends, by the clock's own hours: the overview counts what is due today up to here. */
const endOfToday = (now) => new Date(now).setHours(0, 0, 0, 0) + DAY;
/**
 * The two windows of the clock the home page lists, each beside the figures of the overview. `today` is what is
 * due before today ends: what is overdue and what is due today. `week` is what is due after today and before
 * seven days from now, where the overview counts its week to; what is due today stands in the first list only.
 */
const DUE = {
  today: (now) => ({ where: 'due_at < @dueUntil', dueUntil: endOfToday(now) }),
  week: (now) => ({ where: 'due_at >= @dueFrom AND due_at < @dueUntil', dueFrom: endOfToday(now), dueUntil: now + WEEK }),
};
/** The order of the list: what is overdue first, then what is due sooner; a to-do with no due time by when it was made. */
const ORDER = `CASE WHEN due_at IS NOT NULL AND due_at < @now AND status IN ${OPEN} THEN 0 ELSE 1 END`;
const SORTED = 'COALESCE(due_at, created_at)';
/**
 * The order of the list of what is finished, cancelled or expired: the last closed first (2026-12-21, the owner's
 * decision). A closed to-do's last change is its closing - every closing writes the two at one moment, and nothing
 * changes a closed to-do afterwards - and two closed at one moment stand the newer-made first. Before, that list
 * went by when the to-do was due or made, the earliest first, thirty on a page in the page, so the one just closed
 * stood wherever that time put it, and left the first page once thirty others were due or made earlier: which a
 * to-do made or due lately was, while an overdue one done just now stood first.
 */
const CLOSED_FIRST = 'updated_at DESC, id DESC';

const FIELDS = `id, status, title, kind, detail, due_at AS dueAt, due_text AS dueText, priority, owner_is_me AS ownerIsMe,
  deliverable, deliver_to AS deliverTo, confidence, rule_score AS ruleScore, tier, reason, basis, fingerprint,
  from_message_id AS fromMessageId, merged_into AS mergedInto, snooze_until AS snoozeUntil, done_at AS doneAt,
  dismissed_reason AS dismissedReason, created_at AS createdAt, updated_at AS updatedAt, assignee, evidence_at AS evidenceAt,
  (SELECT e.reason FROM todo_events e WHERE e.todo_id = todos.id AND e.action = 'evidence' ORDER BY e.id DESC LIMIT 1) AS evidenceReason,
  ${CONFIRMED} AS confirmed`;

/** A row of the list, with where it came from and whether it is overdue now. */
function shown(db, row, now) {
  const sources = db.prepare('SELECT DISTINCT m.channel AS channel FROM todo_sources s JOIN messages m ON m.id = s.message_id WHERE s.todo_id = ?').all(row.id);
  const origin = row.fromMessageId === null ? undefined : db.prepare('SELECT c.title AS title, m.sender_name AS sender, m.sent_at AS sentAt FROM messages m JOIN conversations c ON c.id = m.conv_id WHERE m.id = ?').get(row.fromMessageId);
  return {
    ...row,
    ownerIsMe: row.ownerIsMe === 1,
    confirmed: row.confirmed === 1,
    overdue: row.dueAt !== null && row.dueAt < now && ['pending', 'active', 'snoozed'].includes(row.status),
    channels: sources.map((one) => one.channel),
    sourceCount: db.prepare('SELECT count(*) AS n FROM todo_sources WHERE todo_id = ?').get(row.id).n,
    conversationTitle: origin?.title ?? null,
    senderName: origin?.sender ?? null,
    sentAt: origin?.sentAt ?? null,
  };
}

/**
 * A page of to-dos. `status` names one of the states; `snoozed` asks for the postponed ones; with neither, the
 * open ones. `due` cuts the list to one of the two windows of the clock (`today`, `week`), with or without a state.
 * The cursor is the last one of the page before. The list of what is finished (`status` of `closed`, with or
 * without a window of the clock) stands the last closed first (`CLOSED_FIRST`), unless the postponed are asked for
 * too; a state on its own, the postponed and every other list stand as `ORDER` and `SORTED` say.
 */
export function listTodos(db, { status, snoozed, due, limit, cursor } = {}, now = Date.now()) {
  const where = [];
  const closed = snoozed !== 1 && status === 'closed';
  // The moment is a parameter of the order of the other lists alone.
  const params = closed ? {} : { now };
  if (snoozed === 1) where.push("status = 'snoozed'");
  else if (status === 'closed') where.push("status IN ('done', 'cancelled', 'expired')");
  else if (status !== undefined && status !== '') {
    where.push('status = @status');
    params.status = status;
  } else where.push(`status IN ${OPEN}`);
  // A window that is not one of the two is refused. It is looked up among the two by name of their own: a name
  // every object has (`toString`) is not a window. A window holds what the owner has to do: work given out is
  // counted apart on the same page, not listed among it.
  if (due !== undefined) {
    const window = Object.hasOwn(DUE, due) ? DUE[due] : undefined;
    if (window === undefined) throw new RefusedError('a window');
    const { where: clause, ...bounds } = window(now);
    where.push(clause, OWN);
    Object.assign(params, bounds);
  }
  const after = cursor === undefined || cursor === null || cursor === '' ? null : parseListCursor(cursor);
  if (after !== null) {
    // What comes later in the order of the list than the last one of the page before.
    where.push(closed ? '(updated_at < @sortAt OR (updated_at = @sortAt AND id < @afterId))' : `(${ORDER} > @flag OR (${ORDER} = @flag AND ${SORTED} > @sortAt) OR (${ORDER} = @flag AND ${SORTED} = @sortAt AND id > @afterId))`);
    // The first part of the cursor (overdue or not) is of the other lists alone.
    if (!closed) params.flag = after.pinned;
    params.sortAt = after.lastMsgAt;
    params.afterId = after.id;
  } else if (cursor !== undefined && cursor !== null && cursor !== '') throw new RefusedError('not a cursor');
  const count = limitOf(limit);
  const rows = db.prepare(`SELECT ${FIELDS} FROM todos WHERE ${where.join(' AND ')} ORDER BY ${closed ? CLOSED_FIRST : `${ORDER}, ${SORTED}, id`} LIMIT @count`).all({ ...params, count: count + 1 });
  const page = rows.slice(0, count);
  const last = page.at(-1);
  return {
    items: page.map((row) => shown(db, row, now)),
    next: rows.length > count && last !== undefined ? listKeyOf(closed ? 1 : last.dueAt !== null && last.dueAt < now && ['pending', 'active', 'snoozed'].includes(last.status) ? 0 : 1, closed ? last.updatedAt : last.dueAt ?? last.createdAt, last.id) : null,
  };
}

/** One to-do, with the messages it came from (their conversation, channel, sender, time, the first two hundred characters) and its events. */
export function todoDetail(db, id, now = Date.now()) {
  const row = db.prepare(`SELECT ${FIELDS} FROM todos WHERE id = ?`).get(Number(id));
  if (row === undefined) return null;
  const sources = db
    .prepare(
      `SELECT s.message_id AS messageId, s.role, s.at, m.channel, m.conv_id AS conversationId, c.title AS conversationTitle,
              m.sender_name AS senderName, m.sent_at AS sentAt, substr(m.text, 1, 200) AS text
       FROM todo_sources s JOIN messages m ON m.id = s.message_id JOIN conversations c ON c.id = m.conv_id
       WHERE s.todo_id = ? ORDER BY s.at, s.message_id`,
    )
    .all(Number(id))
    .map((one) => ({ ...one }));
  const messageAt = messageAtOf(db);
  // An event may point at the message that caused it (2026-12-19): the other side's word that work given out is done.
  // The message comes along, as a source does, cut to its first two hundred characters.
  const events = db
    .prepare('SELECT action, reason, at, message_id AS messageId FROM todo_events WHERE todo_id = ? ORDER BY id')
    .all(Number(id))
    .map((one) => {
      const message = one.messageId === null || one.messageId === undefined ? undefined : messageAt.get(one.messageId);
      return { ...one, message: message === undefined ? null : { ...message } };
    });
  return { ...shown(db, row, now), sources, events };
}

const messageAtOf = (db) =>
  db.prepare(
    `SELECT m.id AS messageId, m.conv_id AS conversationId, c.title AS conversationTitle, m.sender_name AS senderName,
            m.sent_at AS sentAt, substr(m.text, 1, 200) AS text
     FROM messages m JOIN conversations c ON c.id = m.conv_id WHERE m.id = ?`,
  );

/** The counts of the overview, the last morning report, and the last things said. */
export function todosOverview(db, now = Date.now()) {
  const dayStart = new Date(now).setHours(0, 0, 0, 0);
  const count = (where, ...params) => db.prepare(`SELECT count(*) AS n FROM todos WHERE ${where}`).get(...params).n;
  const digest = db.prepare("SELECT sent_at AS at, text FROM reminders WHERE kind = 'digest' AND status = 'sent' ORDER BY sent_at DESC LIMIT 1").get();
  return {
    counts: {
      // What waits for the owner's "yes" counts as waiting, work given out among it, put off or not.
      pending: count(WAITING),
      active: count(`status = 'active' AND ${OWN}`),
      snoozed: count(`status = 'snoozed' AND ${OWN}`),
      overdue: count(`status IN ${OPEN} AND ${OWN} AND due_at IS NOT NULL AND due_at < ?`, now),
      today: count(`status IN ${OPEN} AND ${OWN} AND due_at >= ? AND due_at < ?`, dayStart, endOfToday(now)),
      week: count(`status IN ${OPEN} AND ${OWN} AND due_at >= ? AND due_at < ?`, now, now + WEEK),
      // Work given out that the owner said yes to and has not closed, and of that what is due by today.
      delegated: count(`status IN ('active', 'snoozed') AND ${GIVEN} AND ${CONFIRMED}`),
      delegatedDue: count(`status IN ('active', 'snoozed') AND ${GIVEN} AND ${CONFIRMED} AND due_at IS NOT NULL AND due_at < ?`, endOfToday(now)),
    },
    digest: digest === undefined ? null : { at: digest.at, text: digest.text },
    // The last things said, with what they said where they said something of their own (of work given out).
    recent: db.prepare("SELECT kind, todo_id AS todoId, sent_at AS at, text FROM reminders WHERE status = 'sent' AND kind != 'digest' ORDER BY sent_at DESC, id DESC LIMIT 10").all().map((row) => ({ ...row })),
  };
}

/**
 * What the model has cost today, and whether it can be called at all. Only the finding's own calls are counted
 * (2026-12-21): a model tested from the page, and the questions of the page of asking later, are written to the same
 * table and spend nothing here. `ready` says whether the chain of models has anything to ask; where no chain is
 * given, the one key is read as before.
 */
export function todoUsage(db, { config, now = Date.now(), ready }) {
  const dayStart = new Date(now).setHours(0, 0, 0, 0);
  const today = db.prepare("SELECT count(*) AS calls, COALESCE(sum(input_tokens + output_tokens), 0) AS tokens, COALESCE(sum(items), 0) AS items, max(at) AS lastCallAt FROM ai_jobs WHERE at >= ? AND kind = 'extract'").get(dayStart);
  const lastError = db.prepare("SELECT error FROM ai_jobs WHERE kind = 'extract' AND status != 'ok' ORDER BY id DESC LIMIT 1").get()?.error ?? '';
  const on = db.prepare("SELECT value FROM settings WHERE key = 'todo.enabled'").get()?.value !== 'false';
  const hasKey = ready === undefined ? String(config.ai?.apiKey ?? '') !== '' : ready() === true;
  const caps = { calls: config.ai?.dailyCallCap ?? 30, tokens: config.ai?.dailyTokenCap ?? 200000 };
  const state = !on ? 'off' : !hasKey ? 'no key' : today.calls >= caps.calls || today.tokens >= caps.tokens ? 'over the cap' : 'ok';
  return { on, hasKey, state, today: { calls: today.calls, tokens: today.tokens, items: today.items }, caps, lastCallAt: today.lastCallAt ?? null, lastError };
}
