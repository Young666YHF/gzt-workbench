import { SAID_YES } from '../../todo/store.js';
import { RefusedError } from './errors.js';
import { NOT_A_MESSAGE } from './filters.js';

/**
 * What the board reads (2026-12-22): a month of the calendar, one day of it, and the thirty days the figures are
 * drawn from. Three rules, each said once here and nowhere else:
 *
 * - A day is the clock's own: from midnight to midnight in the clock's own hours. China has no summer time, so a
 *   day is twenty-four hours and a day of the month is counted from its first midnight. Messages are counted by when
 *   they were sent (`sent_at`), so a message fetched late is of the day it was sent on.
 * - Finished is read from the events: a `done` event on a day says that to-do was finished that day, once however
 *   many times it was finished that day. The row itself would follow a reopening. Made is read from the row, by when
 *   it was made, whatever it is now and whoever it is for; both count work given out too.
 * - Received is what others sent on a channel that day, in every conversation of it, less the notices of the system
 *   and the placeholders of messages taken back. What the owner sent is "sent". This is not the rule of what is new
 *   (`read/counts.js`): nothing here asks whether a conversation was read, or whether the owner was named.
 *
 * The days are grouped in SQLite, not one row at a time in JavaScript. `node:sqlite` binds a JavaScript number as a
 * REAL, so `(sent_at - ?) / 86400000` would be a division of reals and group nothing: the bound moment is cast, and
 * the division of two integers is a whole one.
 *
 * Every reading starts from an index where the table is large (`messages_by_sent` for a range of `sent_at`). The
 * tables of to-dos are small and read whole.
 */

const DAY = 86_400_000;
const OPEN = "('pending', 'active', 'snoozed')";
/** The owner's own to-dos: work given out (`src/todo/store.js`, 2026-12-19) is the owner's to keep track of, and is counted on its own. */
const OWN = "assignee = ''";
const GIVEN = "assignee != ''";
/** The three channels, in the order the pages list them. */
const CHANNELS = ['wecom', 'mail', 'qmx'];
/** The rows the open to-dos are counted into, by how long they have waited, in the order they are shown. */
const OPEN_AGES = ['over14', '8to14', '4to7', '1to3', 'notDue', 'noDue'];

const two = (number) => String(number).padStart(2, '0');
/** The first moment of a day, month or year, by the clock's own hours. */
const startOf = (year, month, day = 1) => new Date(year, month - 1, day).getTime();
/** The first moment of the day a moment is in. Exported for the facts of a summary (2026-12-22). */
export const startOfDay = (at) => {
  const date = new Date(at);
  return startOf(date.getFullYear(), date.getMonth() + 1, date.getDate());
};
/** The day a moment is in, as the pages write it: `YYYY-MM-DD`. */
export const dayKey = (at) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
};
/** The month a moment is in: `YYYY-MM`. */
export const monthKey = (at) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}`;
};

/** The day a `YYYY-MM-DD` names, or null where it is not a real day (a month of thirteen, the 30th of February, another shape). */
export function dayOf(key) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(String(key ?? ''));
  if (match === null) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? { year, month, day } : null;
}

/** The month a `YYYY-MM` names, or null where it is not one. */
export function monthOf(key) {
  const match = /^(\d{4})-(\d{2})$/u.exec(String(key ?? ''));
  if (match === null) return null;
  const [year, month] = match.slice(1).map(Number);
  return month >= 1 && month <= 12 ? { year, month } : null;
}

/** The number of the day, from the first one of the range, of a moment: whole, as the division of two integers is in SQLite. */
const BY_DAY = (column) => `CAST((${column} - CAST(@from AS INTEGER)) / 86400000 AS INTEGER)`;

/** The statements of the board, by name: the tests look at their plans through this. */
export const BOARD_SQL = Object.freeze({
  /** Finished on each day of a range: once for each to-do on each day. */
  monthDone: `SELECT ${BY_DAY('e.at')} AS day, count(DISTINCT e.todo_id) AS done FROM todo_events e WHERE e.action = 'done' AND e.at >= @from AND e.at < @until GROUP BY day`,
  /** What came in and went out on each day of a range, on each channel. */
  monthMessages: `SELECT ${BY_DAY('m.sent_at')} AS day, m.channel, sum(m.is_self = 0) AS received, sum(m.is_self = 1) AS sent FROM messages m WHERE m.sent_at >= @from AND m.sent_at < @until AND ${NOT_A_MESSAGE} GROUP BY day, m.channel`,
  /** What was finished in a range, and what each to-do is now, in the order they were finished. */
  dayDone: `SELECT t.id, t.title, t.assignee, t.status, t.due_at AS dueAt, t.due_text AS dueText FROM todo_events e JOIN todos t ON t.id = e.todo_id WHERE e.action = 'done' AND e.at >= @from AND e.at < @until GROUP BY t.id ORDER BY min(e.at), t.id`,
  /** What came in and went out in a range, on each channel. */
  dayMessages: `SELECT m.channel, sum(m.is_self = 0) AS received, sum(m.is_self = 1) AS sent FROM messages m WHERE m.sent_at >= @from AND m.sent_at < @until AND ${NOT_A_MESSAGE} GROUP BY m.channel`,
  /** Made on each day of a range, by when it was made. */
  made: `SELECT ${BY_DAY('created_at')} AS day, count(*) AS made FROM todos WHERE created_at >= @from AND created_at < @until GROUP BY day`,
  /**
   * The owner's own open to-dos by how long they have waited. A to-do overdue for less than a day is of the first row
   * with those overdue one to three days; the lines are at four, eight and fifteen whole days, so that one overdue
   * exactly so many days is of the row that says so. The rows of the overdue use the WHERE the page of to-dos counts
   * the overdue by (`read/todos.js`), and add up to that count.
   */
  openAges: `SELECT CASE WHEN due_at IS NULL THEN 'noDue' WHEN due_at >= CAST(@now AS INTEGER) THEN 'notDue'
              WHEN CAST(@now AS INTEGER) - due_at < 4 * 86400000 THEN '1to3' WHEN CAST(@now AS INTEGER) - due_at < 8 * 86400000 THEN '4to7'
              WHEN CAST(@now AS INTEGER) - due_at < 15 * 86400000 THEN '8to14' ELSE 'over14' END AS bucket, count(*) AS count
            FROM todos WHERE status IN ${OPEN} AND ${OWN} GROUP BY bucket`,
  /** Work given out that is open: what the page of to-dos counts as delegated (`read/todos.js`). */
  givenOpen: `SELECT count(*) AS n FROM todos WHERE status IN ('active', 'snoozed') AND ${GIVEN} AND ${SAID_YES}`,
  /** Of that, what is due by the end of today and the other side has not yet said a word about. */
  givenDueWithoutWord: `SELECT count(*) AS n FROM todos WHERE status IN ('active', 'snoozed') AND ${GIVEN} AND ${SAID_YES} AND due_at IS NOT NULL AND due_at < @endOfToday AND evidence_at IS NULL`,
  /** Of that, the first five to ask after: those with a due time before those without, those with no word back before those with one, then by when they are due. */
  givenMostPressing: `SELECT id, title, assignee, status, due_at AS dueAt, due_text AS dueText, evidence_at AS evidenceAt FROM todos WHERE status IN ('active', 'snoozed') AND ${GIVEN} AND ${SAID_YES} ORDER BY (due_at IS NULL), (evidence_at IS NOT NULL), due_at, id LIMIT 5`,
  /** The conversations others wrote to the owner most in a range: groups and single chats, five at the most, the one made first where two are alike. */
  busiest: `SELECT c.id AS conversationId, c.channel, c.title, count(*) AS received FROM messages m JOIN conversations c ON c.id = m.conv_id
            WHERE m.sent_at >= @from AND m.sent_at < @until AND m.is_self = 0 AND ${NOT_A_MESSAGE} AND c.type IN ('group', 'single')
            GROUP BY c.id ORDER BY received DESC, c.id LIMIT 5`,
});

/**
 * The first moment the calendar can show a day from: when the finding of to-dos was installed; without that, when
 * the oldest to-do was made; without any, today. Read from the table, not through the engine, which writes the
 * setting when it finds none.
 */
function firstMoment(db, now) {
  const kept = db.prepare("SELECT value FROM settings WHERE key = 'todo.installedAt'").get()?.value;
  const installedAt = Number(kept);
  if (kept !== undefined && Number.isSafeInteger(installedAt) && installedAt > 0) return startOfDay(installedAt);
  const oldest = db.prepare('SELECT min(created_at) AS at FROM todos').get()?.at;
  return typeof oldest === 'number' ? startOfDay(oldest) : startOfDay(now);
}

/** The first month the calendar may show: `YYYY-MM`. */
export function earliestMonth(db, now = Date.now()) {
  return monthKey(firstMoment(db, now));
}

/** Whether a month or a day, written as the pages write it, is before the first one the calendar shows. */
const beforeTheFirst = (db, key, now) => key < dayKey(firstMoment(db, now));

/**
 * A month of the calendar.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ month: string, now?: number }} options `month` is `YYYY-MM`
 * @returns {{ month: string, first: string, days: { day: string, done: number, messages: { channel: string, received: number, sent: number }[] }[] }}
 *   `first` is the first month that may be asked for. `days` holds only the days with something in them, in order,
 *   and `messages` only the channels with something on that day, in the order the pages list them.
 * @throws {RefusedError} where `month` is not a month, is before the first one or after this one
 */
export function boardMonth(db, { month, now = Date.now() }) {
  const asked = monthOf(month);
  if (asked === null) throw new RefusedError('a month');
  const first = earliestMonth(db, now);
  // Keys of this shape are in calendar order.
  if (month < first || month > monthKey(now)) throw new RefusedError('a month');
  const from = startOf(asked.year, asked.month);
  const until = asked.month === 12 ? startOf(asked.year + 1, 1) : startOf(asked.year, asked.month + 1);
  const byDay = new Map();
  const rowOf = (index) => {
    const day = dayKey(from + Number(index) * DAY);
    let row = byDay.get(day);
    if (row === undefined) {
      row = { day, done: 0, messages: [] };
      byDay.set(day, row);
    }
    return row;
  };
  for (const row of db.prepare(BOARD_SQL.monthDone).all({ from, until })) rowOf(row.day).done = Number(row.done);
  for (const row of db.prepare(BOARD_SQL.monthMessages).all({ from, until })) {
    rowOf(row.day).messages.push({ channel: row.channel, received: Number(row.received), sent: Number(row.sent) });
  }
  const days = [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
  for (const row of days) row.messages.sort((a, b) => CHANNELS.indexOf(a.channel) - CHANNELS.indexOf(b.channel));
  return { month, first, days };
}

/**
 * One day of the calendar: what was finished then and what each to-do is now, and what came in and went out on each
 * of the three channels.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ day: string, now?: number }} options `day` is `YYYY-MM-DD`
 * @returns {{ day: string, done: { id: number, title: string, assignee: string, status: string, dueAt: number | null, dueText: string }[], messages: { channel: string, received: number, sent: number }[] }}
 * @throws {RefusedError} where `day` is not a real day, is before the first one or after today
 */
export function boardDay(db, { day, now = Date.now() }) {
  const asked = dayOf(day);
  if (asked === null || beforeTheFirst(db, day, now) || day > dayKey(now)) throw new RefusedError('a day');
  const from = startOf(asked.year, asked.month, asked.day);
  const until = from + DAY;
  const counted = new Map(db.prepare(BOARD_SQL.dayMessages).all({ from, until }).map((row) => [row.channel, row]));
  return {
    day,
    done: db.prepare(BOARD_SQL.dayDone).all({ from, until }).map((row) => ({ ...row })),
    messages: CHANNELS.map((channel) => {
      const row = counted.get(channel);
      return { channel, received: Number(row?.received ?? 0), sent: Number(row?.sent ?? 0) };
    }),
  };
}

/**
 * The thirty days the figures of the board are drawn from: today and the twenty-nine before it, every day in its
 * place, zeros included.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ now?: number }} [options]
 * @returns {{ from: string, to: string,
 *   days: { day: string, created: number, done: number, messages: { channel: string, received: number }[] }[],
 *   openAges: { bucket: string, count: number }[],
 *   given: { open: number, dueWithoutWord: number, mostPressing: { id: number, title: string, assignee: string, status: string, dueAt: number | null, dueText: string, evidenceAt: number | null }[] },
 *   busiest: { conversationId: number, channel: string, title: string, received: number }[] }}
 */
export function boardStats(db, { now = Date.now() } = {}) {
  const today = startOfDay(now);
  const from = today - 29 * DAY;
  const days = Array.from({ length: 30 }, (_, index) => ({ day: dayKey(from + index * DAY), created: 0, done: 0, messages: CHANNELS.map((channel) => ({ channel, received: 0 })) }));
  for (const row of db.prepare(BOARD_SQL.made).all({ from, until: now })) days[Number(row.day)].created += Number(row.made);
  for (const row of db.prepare(BOARD_SQL.monthDone).all({ from, until: now })) days[Number(row.day)].done += Number(row.done);
  for (const row of db.prepare(BOARD_SQL.monthMessages).all({ from, until: now })) {
    const counted = days[Number(row.day)].messages.find((one) => one.channel === row.channel);
    // A channel the pages do not list is not drawn.
    if (counted !== undefined) counted.received += Number(row.received);
  }
  const ages = new Map(db.prepare(BOARD_SQL.openAges).all({ now }).map((row) => [row.bucket, Number(row.count)]));
  return {
    from: dayKey(from),
    to: dayKey(now),
    days,
    openAges: OPEN_AGES.map((bucket) => ({ bucket, count: ages.get(bucket) ?? 0 })),
    given: {
      open: Number(db.prepare(BOARD_SQL.givenOpen).get().n),
      dueWithoutWord: Number(db.prepare(BOARD_SQL.givenDueWithoutWord).get({ endOfToday: today + DAY }).n),
      mostPressing: db.prepare(BOARD_SQL.givenMostPressing).all().map((row) => ({ ...row })),
    },
    busiest: db.prepare(BOARD_SQL.busiest).all({ from, until: now }).map((row) => ({ ...row })),
  };
}
