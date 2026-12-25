/**
 * The arithmetic of the board (2026-12-22): what a month of the calendar holds, how its days are named and laid
 * out, how the days of the figures become ticks and axes, and what is said of a to-do finished on a day. Nothing
 * here asks the workbench anything or looks at the page: it is all worked out from what the three readings answer
 * (`/api/board/month`, `/api/board/day`, `/api/board/stats`), so that it can be measured without a browser.
 *
 * Days are the clock's own, as they are on the workbench: from midnight to midnight in the clock's own hours. China
 * has no summer time, so a day is twenty-four hours.
 */
import type { TodoStatus } from './todos.ts';

const DAY = 86_400_000;
const two = (number: number): string => String(number).padStart(2, '0');
/** The days of the week as the calendar writes them at the head of its columns; the week begins on Monday, while the clock counts from Sunday. */
export const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

export type BoardMessage = { channel: string; received: number; sent?: number };
/** One month of the calendar: only the days with something in them are in the answer. */
export type BoardMonth = { month: string; first: string; days: { day: string; done: number; messages: BoardMessage[] }[] };
/** What was finished on one day and what each to-do is now. */
export type BoardDone = { id: number; title: string; assignee: string; status: TodoStatus; dueAt: number | null; dueText: string };
/** One day of the calendar. */
export type BoardDay = { day: string; done: BoardDone[]; messages: { channel: string; received: number; sent: number }[] };
/** The rows the open to-dos are counted into, by how long they have waited. */
export type OpenAge = 'over14' | '8to14' | '4to7' | '1to3' | 'notDue' | 'noDue';
/** One day of the thirty the figures are drawn from. */
export type BoardStatDay = { day: string; created: number; done: number; messages: { channel: string; received: number }[] };
/** The thirty days, the rows of the open to-dos, the work given out and the conversations that came to the owner most. */
export type BoardStats = {
  from: string;
  to: string;
  days: BoardStatDay[];
  openAges: { bucket: OpenAge; count: number }[];
  given: { open: number; dueWithoutWord: number; mostPressing: { id: number; title: string; assignee: string; status: TodoStatus; dueAt: number | null; dueText: string; evidenceAt: number | null }[] };
  busiest: { conversationId: number; channel: string; title: string; received: number }[];
};
/** One day of the month on the calendar; `null` where the month has not begun yet in its first week. */
export type MonthCell = { key: string; number: number; today: boolean; future: boolean; weekend: boolean };

/** The day a moment is in, as the pages write it: `YYYY-MM-DD`. */
export const dayKey = (at: number): string => {
  const date = new Date(at);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
};

/** The month a moment is in: `YYYY-MM`. */
export const monthKey = (at: number): string => {
  const date = new Date(at);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}`;
};

/** The day a `YYYY-MM-DD` names, or null where it is not a real day. */
export function dayOf(key: unknown): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(typeof key === 'string' ? key : '');
  if (match === null) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? { year, month, day } : null;
}

/** The month a `YYYY-MM` names, or null where it is not one. */
export function monthOf(key: unknown): { year: number; month: number } | null {
  const match = /^(\d{4})-(\d{2})$/u.exec(typeof key === 'string' ? key : '');
  if (match === null) return null;
  const [year, month] = match.slice(1).map(Number);
  return month >= 1 && month <= 12 ? { year, month } : null;
}

/** The first and the last moment of a day, by the clock's own hours. Where the day is not a real one, the range is of naught: the pages drop such a day before they get here. */
export function dayRange(key: string): { since: number; until: number } {
  const day = dayOf(key);
  const since = day === null ? NaN : new Date(day.year, day.month - 1, day.day).getTime();
  return { since, until: since + DAY - 1 };
}

/** The month before or after one. */
export function shiftMonth(key: string, by: -1 | 1): string {
  const month = monthOf(key);
  if (month === null) return key;
  const date = new Date(month.year, month.month - 1 + by, 1);
  return monthKey(date.getTime());
}

/** A month as the calendar shows it: whole weeks from Monday, with nothing where the month has not begun or has ended. */
export function monthCells(month: string, today: string): (MonthCell | null)[] {
  const asked = monthOf(month);
  if (asked === null) return [];
  const first = new Date(asked.year, asked.month - 1, 1);
  const days = new Date(asked.year, asked.month, 0).getDate();
  const before = (first.getDay() + 6) % 7;
  const cells: (MonthCell | null)[] = [
    ...Array.from({ length: before }, () => null),
    ...Array.from({ length: days }, (_, index) => {
      const date = new Date(asked.year, asked.month - 1, index + 1);
      const key = dayKey(date.getTime());
      return { key, number: index + 1, today: key === today, future: key > today, weekend: date.getDay() === 0 || date.getDay() === 6 };
    }),
  ];
  while (cells.length % 7 !== 0) cells.push(null);
  return cells;
}

/** `2026年12月` */
export const monthWords = (month: string): string => {
  const asked = monthOf(month);
  return asked === null ? month : `${asked.year}年${asked.month}月`;
};

/** `12月17日`, the day without its weekday; a key that is no day is given back as it came. */
const dayDate = (key: string): string => {
  const day = dayOf(key);
  return day === null ? key : `${day.month}月${day.day}日`;
};

/** `12月17日 周四` */
export function dayWords(key: string): string {
  const day = dayOf(key);
  if (day === null) return key;
  return `${dayDate(key)} 周${WEEKDAYS[(new Date(day.year, day.month - 1, day.day).getDay() + 6) % 7]}`;
}

/** `12/17`, as the axis of a chart writes a day. */
export function dayLabel(key: string): string {
  const day = dayOf(key);
  return day === null ? key : `${day.month}/${day.day}`;
}

/** What a day of the calendar is called for whoever hears it: `今天，12月17日 周四，完成 3 件，收到 128 条`. */
export function cellName(cell: MonthCell, done: number, received: number): string {
  return `${cell.today ? '今天，' : ''}${dayWords(cell.key)}，完成 ${done} 件，收到 ${received} 条`;
}

/** The ticks of a count on an axis: whole numbers from naught to a top that is above the largest, in steps of one, two or five of a power of ten. */
export function ticks(max: number): number[] {
  const rough = Math.max(max, 1) / 4;
  // Counts are whole: below one the step stays one.
  const power = 10 ** Math.max(0, Math.floor(Math.log10(rough)));
  const step = [1, 2, 5, 10].map((one) => one * power).find((one) => one >= rough) ?? 10 * power;
  // The top is above the largest, never on it.
  const top = step * 4 === Math.max(max, 0) ? step * 5 : step * 4;
  const out: number[] = [];
  for (let value = 0; value <= top; value += step) out.push(value);
  return out;
}

/** The days that carry a date on the axis: the last one, and every `step`-th before it. */
export function axisDays(days: { day: string }[], step = 7): string[] {
  const out: string[] = [];
  for (let index = days.length - 1; index >= 0; index -= step) out.push(days[index].day);
  return out;
}

/** The rows of the open to-dos, in the order they are shown: the most overdue first. */
export const OPEN_AGES: { bucket: OpenAge; label: string }[] = [
  { bucket: 'over14', label: '逾期超过 14 天' },
  { bucket: '8to14', label: '逾期 8 到 14 天' },
  { bucket: '4to7', label: '逾期 4 到 7 天' },
  { bucket: '1to3', label: '逾期 1 到 3 天' },
  { bucket: 'notDue', label: '还没到期' },
  { bucket: 'noDue', label: '没写截止' },
];

/** Whether a row of the open to-dos is one of the overdue: those four are the point of the list, the other two the context. */
export const isOverdueAge = (bucket: OpenAge): boolean => bucket !== 'notDue' && bucket !== 'noDue';

const DONE_STATE: Record<TodoStatus, string> = {
  done: '已完成',
  active: '后来重开，现在进行中',
  pending: '后来撤回了完成，现在待确认',
  snoozed: '后来撤回了完成，现在已延后',
  cancelled: '已取消',
  merged: '已合并',
  expired: '已过期',
};

/** What a to-do that was finished on a day is now, in words. */
export const doneStateWords = (status: TodoStatus): string => DONE_STATE[status] ?? status;

/** The name of a to-do finished on a day; work given out says whom it was given to. */
export function doneNameWords(one: { title: string; assignee: string }): string {
  return one.assignee === '' ? one.title : `派给${one.assignee}的：${one.title}`;
}

/** What a channel's list of messages says was received on it; nothing where the channel is not in the list. */
export function receivedOf(messages: { channel: string; received: number }[], channel: string): number {
  return messages.find((one) => one.channel === channel)?.received ?? 0;
}

/** The address of the inbox that lists one day of one channel, without the notices (as the calendar counts what is received). The mail has none, and its view takes no channel. */
export const inboxOfDay = (day: string, channel: string): string => (channel === 'mail' ? `/inbox#view=mail&day=${day}` : `/inbox#view=all&channel=${channel}&day=${day}&noNotices=1`);

/**
 * The answer a reading holds, where it is the answer to what was asked for. The page keeps what it read before while
 * it reads again, so while another month is on its way, or has failed to come, what it holds is the month before.
 */
export function answerOf<T extends { month: string }>(data: T | null, month: string): T | null {
  return data !== null && data.month === month ? data : null;
}

/** What was received on all the channels of one day: the figure of the calendar. A day the answer does not hold received nothing. */
export function receivedIn(messages: BoardMessage[] | undefined): number {
  return (messages ?? []).reduce((sum, one) => sum + one.received, 0);
}

/** What the box over a day of the chart of to-dos says: `12月17日 周四：新建 2 件，完成 3 件`. */
export const madeDoneWords = (day: string, made: number, done: number): string => `${dayWords(day)}：新建 ${made} 件，完成 ${done} 件`;

/** What the box over a day of one of the small charts says: `12月13日：2 条`. It is short — the channel is the chart’s own title, right above it. */
export const dayCountWords = (day: string, count: number, unit: string): string => `${dayDate(day)}：${count} ${unit}`;

/** What is said under the work given out: `已到期还没有回音 3 件`. A real zero is a zero. */
export const dueWithoutWordWords = (count: number): string => `已到期还没有回音 ${count} 件`;

type Counts = { created: number; done: number; received: number };
const add = (into: Counts, one: BoardStatDay): Counts => ({
  created: into.created + one.created,
  done: into.done + one.done,
  received: into.received + one.messages.reduce((sum, channel) => sum + channel.received, 0),
});

/** The whole of the thirty days: each figure is its days added up. */
export function sumOf(days: BoardStatDay[]): Counts {
  return days.reduce(add, { created: 0, done: 0, received: 0 });
}

/** This week, from Monday to today: the week of the page of to-dos is not touched (it is seven days from now). */
export function thisWeek(days: BoardStatDay[], today: string): Counts {
  const day = dayOf(today);
  const monday = day === null ? today : dayKey(new Date(day.year, day.month - 1, day.day).getTime() - ((new Date(day.year, day.month - 1, day.day).getDay() + 6) % 7) * DAY);
  return days.filter((one) => one.day >= monday && one.day <= today).reduce(add, { created: 0, done: 0, received: 0 });
}

/** Which month the calendar shows, and which was the current one when it was put there. */
export type ChosenMonth = { month: string; wasNow: string };

/**
 * When the clock says another month: the calendar follows if it still shows the month that was current (the owner
 * never left this month), and stays where the owner put it otherwise.
 */
export function nextMonth(chosen: ChosenMonth, nowKey: string): ChosenMonth {
  if (chosen.month !== chosen.wasNow || nowKey === chosen.wasNow) return chosen;
  return { month: nowKey, wasNow: nowKey };
}
