/**
 * What is said when a to-do is due, and the morning report (the spec's 8.4, and the design's sixteenth section,
 * item 17). In this version everything is inside the workbench: a card and a number on the tab, nothing pushed
 * to the desktop or the phone.
 *
 * A to-do waiting to be confirmed is spoken of at once, or at half past seven if it is the quiet hours. One with
 * a due time is spoken of on the morning of that day and two hours before, and every morning once it is overdue;
 * one without, a day after it was confirmed. The report goes out at nine, and one missed while the workbench was
 * off is made when it starts. Everything else missed while off is one line, not a crowd of lines.
 */
import { SAID_YES, snoozeUntil, statusOfEvents } from './store.js';

const DAY = 24 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const WEEK = 7 * DAY;

/** The sentence of the morning report, in the words of the spec; work given out and not yet closed is one more count after it (2026-12-19). */
export function digestWords({ today, overdue, addedYesterday, pendingYesterday, delegated = 0 }) {
  const given = delegated > 0 ? `；派出去还没闭环的 ${delegated} 件` : '';
  return `今天 ${today} 件、逾期 ${overdue} 件；昨天新增 ${addedYesterday} 条，其中 ${pendingYesterday} 条待确认${given}`;
}

/**
 * What a reminder says of work given out (2026-12-19): whom it was given to, and that the loop is not closed. Of a
 * to-do of the owner's own it says nothing: of those the page says a fixed sentence by kind, as it always did.
 */
export function givenWords(kind, todo) {
  if (todo === undefined || todo === null || !todo.assignee) return '';
  const work = `交给${todo.assignee}的「${todo.title}」`;
  if (kind === 'pending') return `有一件派给${todo.assignee}的活待你确认：${todo.title}`;
  if (kind === 'no_due') return `${work}还没写截止时间，也还没闭环`;
  if (kind === 'due_day') return `${work}今天到期，还没闭环`;
  if (kind === 'before_due') return `${work}两小时后到期，还没闭环`;
  if (kind === 'overdue') return `${work}已经逾期，还没闭环`;
  return '';
}

export function createReminders({ db, now = Date.now, publish = () => {}, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null;
  let missed = false;

  const has = db.prepare('SELECT id FROM reminders WHERE todo_id IS ? AND kind = ? AND notify_at = ?');
  const put = db.prepare('INSERT INTO reminders (todo_id, kind, text, notify_at, status, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  const send = db.prepare("UPDATE reminders SET status = 'sent', sent_at = ? WHERE id = ?");
  const saidOf = db.prepare('SELECT title, assignee FROM todos WHERE id = ?');
  // Said, and the sentence kept with the reminder for whoever opens the workbench later.
  const sayWith = (at, row) => {
    const text = givenWords(row.kind, row.todo_id === null ? undefined : saidOf.get(row.todo_id));
    db.prepare("UPDATE reminders SET status = 'sent', sent_at = ?, text = ? WHERE id = ?").run(at, text, row.id);
    publish('todo.due', { todoId: row.todo_id, kind: row.kind, text });
  };

  /** One reminder, unless that very one is already written down. A moment in the quiet hours is moved out of them. */
  function schedule(todoId, kind, at, when) {
    const notifyAt = snoozeUntil(when, at);
    if (has.get(todoId, kind, notifyAt) !== undefined) return;
    put.run(todoId, kind, '', notifyAt, 'pending', at);
  }

  /**
   * What a to-do is still to be spoken of about. What was already said is not scheduled again.
   *
   * The moment of a reminder is the to-do's own - when it was made, when it is due - and never the tick's:
   * a moment taken from the clock of the tick would be a new one every minute, and the to-do would be spoken of
   * once a minute for as long as it waited.
   */
  function plan(todo, at) {
    if (todo.status === 'pending') schedule(todo.id, 'pending', at, todo.created_at);
    if (todo.due_at === null) {
      if (todo.status === 'active') schedule(todo.id, 'no_due', at, todo.created_at + DAY);
      return;
    }
    if (!['pending', 'active'].includes(todo.status)) return;
    const morning = new Date(todo.due_at).setHours(9, 0, 0, 0);
    if (morning > at) schedule(todo.id, 'due_day', at, morning);
    if (todo.due_at - 2 * HOUR > at) schedule(todo.id, 'before_due', at, todo.due_at - 2 * HOUR);
    if (todo.due_at < at) {
      // Every morning at nine once it is overdue. This morning's nine, while it is still ahead or just now and
      // not said already; tomorrow's once today's is past or said.
      const morning = morningOf(at);
      const next = morning >= at && has.get(todo.id, 'overdue', morning) === undefined ? morning : morning + DAY;
      schedule(todo.id, 'overdue', at, next);
    }
  }

  const morningOf = (at) => new Date(at).setHours(9, 0, 0, 0);

  /** Today's report, at nine; if nine has gone by without it, now. */
  function planDigest(at) {
    const dayStart = new Date(at).setHours(0, 0, 0, 0);
    const todays = db.prepare("SELECT id FROM reminders WHERE kind = 'digest' AND notify_at >= ? AND notify_at < ?").get(dayStart, dayStart + DAY);
    if (todays !== undefined) return;
    schedule(null, 'digest', at, Math.max(at, morningOf(at)));
  }

  /** What the report says of this morning. */
  function numbers(at) {
    const dayStart = new Date(at).setHours(0, 0, 0, 0);
    const yesterday = dayStart - DAY;
    // What the owner has to do. Work given out is not his to do: what was added yesterday and what waits for his yes
    // are counted as they always were, and what he said yes to and has not closed is counted apart, after a semicolon.
    const open = "status IN ('pending', 'active', 'snoozed') AND assignee = ''";
    return {
      today: db.prepare(`SELECT count(*) AS n FROM todos WHERE ${open} AND due_at >= ? AND due_at < ?`).get(dayStart, dayStart + DAY).n,
      overdue: db.prepare(`SELECT count(*) AS n FROM todos WHERE ${open} AND due_at IS NOT NULL AND due_at < ?`).get(at).n,
      delegated: db.prepare(`SELECT count(*) AS n FROM todos WHERE status IN ('active', 'snoozed') AND assignee != '' AND ${SAID_YES}`).get().n,
      addedYesterday: db.prepare('SELECT count(*) AS n FROM todos WHERE created_at >= ? AND created_at < ?').get(yesterday, dayStart).n,
      pendingYesterday: db.prepare("SELECT count(*) AS n FROM todos WHERE status = 'pending' AND created_at >= ? AND created_at < ?").get(yesterday, dayStart).n,
    };
  }

  function tick() {
    const at = now();
    for (const todo of db.prepare("SELECT * FROM todos WHERE status IN ('pending', 'active', 'snoozed')").all()) plan(todo, at);
    planDigest(at);
    // What came due while its to-do was finished, dismissed, expired, merged or put off is neither said now nor
    // said late: it is dropped. A to-do that comes back from being put off has what lies ahead planned again.
    db.prepare(
      "UPDATE reminders SET status = 'sent', sent_at = ? WHERE status = 'pending' AND notify_at <= ? AND todo_id IN (SELECT id FROM todos WHERE status IN ('done', 'cancelled', 'expired', 'merged', 'snoozed'))",
    ).run(at, at);
    const due = db.prepare('SELECT * FROM reminders WHERE status = ? AND notify_at <= ? ORDER BY notify_at, id').all('pending', at);
    const reports = due.filter((row) => row.kind === 'digest');
    const rest = due.filter((row) => row.kind !== 'digest');
    for (const row of reports) {
      // The sentence is kept with the report it belongs to: whoever opens the workbench later reads it there.
      const sentence = digestWords(numbers(at));
      db.prepare("UPDATE reminders SET status = 'sent', sent_at = ?, text = ? WHERE id = ?").run(at, sentence, row.id);
      publish('todo.due', { kind: 'digest', text: sentence });
    }
    if (missed && rest.length > 1) {
      // What was missed while the workbench was off is one line, not many.
      for (const row of rest) send.run(at, row.id);
      publish('todo.due', { kind: 'missed', text: `你不在的时候有 ${rest.length} 条提醒` });
    } else {
      for (const row of rest) sayWith(at, row);
    }
    missed = false;
    // A postponed to-do comes back at its time, and one waiting a week past its due time is expired, never deleted -
    // but not work given out (2026-12-19, found in review): an expired one can be neither reopened nor undone, and a
    // dispatch of the owner's own would be in no list and no count from then on. It waits until he says yes or no.
    for (const row of db.prepare("SELECT id FROM todos WHERE status = 'snoozed' AND snooze_until <= ?").all(at)) {
      // It goes back to where it was before it was put off: one that was still waiting to be confirmed is
      // waiting again - being put off is not the owner's "yes".
      const back = db.prepare("SELECT action, reason FROM todo_events WHERE todo_id = ? AND id <= (SELECT max(id) FROM todo_events WHERE todo_id = ? AND action = 'snoozed') ORDER BY id").all(row.id, row.id);
      const status = back.length === 0 || statusOfEvents(back.slice(0, -1)) === 'active' ? 'active' : 'pending';
      db.prepare('UPDATE todos SET status = ?, snooze_until = NULL, updated_at = ? WHERE id = ?').run(status, at, row.id);
      db.prepare("INSERT INTO todo_events (todo_id, action, reason, at) VALUES (?, 'awakened', ?, ?)").run(row.id, status, at);
      publish('todo.changed', { id: row.id, status });
    }
    for (const row of db.prepare("SELECT id FROM todos WHERE status = 'pending' AND assignee = '' AND due_at IS NOT NULL AND due_at < ?").all(at - WEEK)) {
      db.prepare("UPDATE todos SET status = 'expired', updated_at = ? WHERE id = ?").run(at, row.id);
      db.prepare("INSERT INTO todo_events (todo_id, action, reason, at) VALUES (?, 'expired', '', ?)").run(row.id, at);
      publish('todo.changed', { id: row.id, status: 'expired' });
    }
  }

  return {
    /** A tick now, to say what was missed while off, and then one every minute. */
    start() {
      missed = true;
      tick();
      const later = () => {
        timer = setTimer(() => {
          tick();
          later();
        }, MINUTE);
        timer?.unref?.();
      };
      later();
    },
    stop() {
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
    tick,
    /** Called when a to-do is made, so that a new one is spoken of without waiting for the next tick. */
    scheduleFor(todoId) {
      const todo = db.prepare('SELECT * FROM todos WHERE id = ?').get(Number(todoId));
      if (todo !== undefined) plan(todo, now());
    },
  };
}
