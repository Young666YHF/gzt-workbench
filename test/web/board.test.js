import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { axisDays, cellName, dayCountWords, dayKey, dayLabel, dayOf, dayRange, dayWords, doneNameWords, doneStateWords, answerOf, dueWithoutWordWords, inboxOfDay, isOverdueAge, madeDoneWords, monthCells, monthKey, monthOf, monthWords, nextMonth, OPEN_AGES, receivedIn, receivedOf, shiftMonth, sumOf, thisWeek, ticks, WEEKDAYS } from '../../web/src/lib/board.ts';
import { boxAt, columns, heightOf, rightBar, share, stepped, textWidth, upBar } from '../../web/src/lib/charts.ts';
import { backTo, cameFrom, readHash } from '../../web/src/lib/hashState.ts';
import { dayOfHash, fromHash } from '../../web/src/lib/filters.ts';
import { SNOOZE } from '../../web/src/lib/todos.ts';

// The board (2026-12-22): the arithmetic of its calendar and its figures, and the wiring of its page, of the rows of its
// two lists and of the sheet of one day. What it looks like is walked through in a real browser before the change is
// deployed; here are the numbers it must get right and the lines that must not be quietly rewritten.
const read = (path) => readFileSync(new URL(`../../web/src/${path}`, import.meta.url), 'utf8');
/** A moment on a day, ten in the morning unless said. */
const at = (year, month, day, hours = 10) => new Date(year, month - 1, day, hours).getTime();
const DAY = 86400000;

test('a moment is written as the pages write its day and its month, by the clock’s own hours; a day written so names its own midnight and its last millisecond', () => {
  assert.equal(dayKey(at(2026, 12, 17, 0)), '2026-12-17');
  assert.equal(dayKey(at(2026, 12, 17, 23) + 59 * 60000 + 59000), '2026-12-17');
  assert.equal(monthKey(at(2027, 1, 3)), '2027-01');
  assert.deepEqual(dayRange('2026-12-17'), { since: at(2026, 12, 17, 0), until: at(2026, 12, 18, 0) - 1 });
  assert.deepEqual(dayOf('2026-12-17'), { year: 2026, month: 12, day: 17 });
  assert.deepEqual(monthOf('2026-12'), { year: 2026, month: 12 });
});

test('a day or a month is read only where it is a real one, written as the pages write it', () => {
  for (const one of ['2026-02-30', '2026-1-1', '20261101', '2026-12-17 ', '', 'abc', '2025-02-29', '2026-12-00']) assert.equal(dayOf(one), null, one);
  // A year of two figures is not a day of that year: left to the clock it is a day of the 1900s, in the same month (found by a mutation of the year’s check).
  for (const one of ['0026-12-05', '0000-01-01']) assert.equal(dayOf(one), null, one);
  assert.equal(dayOf(undefined), null);
  assert.equal(dayOf('2024-02-29')?.day, 29, 'a leap year has it');
  for (const one of ['2026-13', '2026-00', '2026-1', '202612', 'abc', '']) assert.equal(monthOf(one), null, one);
  assert.equal(monthOf(undefined), null);
});

test('a month is shifted over the turn of the year', () => {
  assert.equal(shiftMonth('2026-12', 1), '2027-01');
  assert.equal(shiftMonth('2026-01', -1), '2025-12');
  assert.equal(shiftMonth('2026-12', -1), '2026-11');
});

test('a month is laid out from Monday with nothing before its first day and whole weeks; today, the days after it and the weekends are marked', () => {
  const cells = monthCells('2026-12', '2026-12-17');
  assert.equal(cells.length % 7, 0, 'whole weeks');
  assert.deepEqual(cells.slice(0, 3).map((one) => one?.key ?? null), [null, '2026-12-01', '2026-12-02'], 'the first of December 2026 is a Tuesday: one empty place before it');
  assert.equal(cells.filter((one) => one !== null).at(-1)?.key, '2026-12-31');
  assert.deepEqual(cells.slice(-3), [null, null, null], 'the month ends on a Thursday: the rest of its week is empty');
  assert.equal(cells.length, 35);
  assert.deepEqual(cells.filter((one) => one?.today).map((one) => one?.key), ['2026-12-17']);
  assert.equal(cells.find((one) => one?.key === '2026-12-18')?.future, true);
  assert.equal(cells.find((one) => one?.key === '2026-12-17')?.future, false);
  assert.equal(cells.find((one) => one?.key === '2026-12-16')?.future, false);
  assert.deepEqual(cells.filter((one) => one?.weekend).slice(0, 3).map((one) => one?.key), ['2026-12-05', '2026-12-06', '2026-12-12']);
  assert.deepEqual(cells.filter((one) => one !== null).map((one) => one.number).slice(0, 3), [1, 2, 3]);
  // A month that begins on a Monday begins at once; one of four whole weeks is four rows.
  assert.equal(monthCells('2027-02', '2027-02-01')[0]?.key, '2027-02-01', 'the first of February 2027 is a Monday');
  assert.equal(monthCells('2027-02', '2027-02-01').length, 28);
  // A month that is not one is no month.
  assert.deepEqual(monthCells('2026-13', '2026-12-17'), []);
});

test('a month and a day are said in words, and a day of the calendar is named for whoever hears it', () => {
  assert.equal(monthWords('2026-12'), '2026年12月');
  assert.equal(dayWords('2026-12-17'), '12月17日 周四');
  assert.equal(dayWords('2027-01-01'), '1月1日 周五');
  const cell = { key: '2026-12-17', number: 17, today: true, future: false, weekend: false };
  assert.equal(cellName(cell, 3, 128), '今天，12月17日 周四，完成 3 件，收到 128 条');
  assert.equal(cellName({ ...cell, today: false }, 0, 12), '12月17日 周四，完成 0 件，收到 12 条');
  assert.equal(dayLabel('2026-12-17'), '12/17');
  assert.equal(dayLabel('2027-01-05'), '1/5');
});

test('the ticks of a count are whole numbers from naught to a top above the largest, in three to five steps', () => {
  assert.deepEqual(ticks(0), [0, 1, 2, 3, 4]);
  assert.deepEqual(ticks(3), [0, 1, 2, 3, 4]);
  assert.deepEqual(ticks(4), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(ticks(5), [0, 2, 4, 6, 8]);
  assert.deepEqual(ticks(8), [0, 2, 4, 6, 8, 10]);
  assert.deepEqual(ticks(9), [0, 5, 10, 15, 20]);
  assert.deepEqual(ticks(21), [0, 10, 20, 30, 40]);
  assert.deepEqual(ticks(100), [0, 50, 100, 150, 200]);
  assert.deepEqual(ticks(101), [0, 50, 100, 150, 200]);
  for (const most of [0, 1, 2, 7, 16, 63, 570, 12535]) {
    const one = ticks(most);
    assert.ok(one.at(-1) > most, `${most}: the top is above the largest`);
    assert.ok(one.length >= 4 && one.length <= 6, `${most}: three to five steps`);
    assert.ok(one.every((n) => Number.isInteger(n) && n >= 0), `${most}: whole numbers`);
    assert.equal(one[0], 0, `${most}: from naught`);
  }
});

test('the days that carry a date on the axis are the last one and every seventh before it', () => {
  const days = Array.from({ length: 30 }, (_, index) => ({ day: dayKey(at(2026, 11, 18) + index * DAY) }));
  assert.deepEqual(axisDays(days), ['2026-12-17', '2026-12-10', '2026-12-03', '2026-11-26', '2026-11-19']);
  assert.deepEqual(axisDays(days.slice(-14)), ['2026-12-17', '2026-12-10'], 'fourteen days: the last one and one seventh before it');
  assert.deepEqual(axisDays(days.slice(-3)), ['2026-12-17']);
  assert.deepEqual(axisDays([]), []);
});

test('the open to-dos are said in six rows in their order, and a to-do finished on a day is said as what it is now', () => {
  assert.deepEqual(OPEN_AGES.map((one) => one.bucket), ['over14', '8to14', '4to7', '1to3', 'notDue', 'noDue']);
  assert.deepEqual(OPEN_AGES.map((one) => one.label), ['逾期超过 14 天', '逾期 8 到 14 天', '逾期 4 到 7 天', '逾期 1 到 3 天', '还没到期', '没写截止']);
  assert.deepEqual(['done', 'active', 'pending', 'snoozed', 'cancelled', 'merged', 'expired'].map((one) => doneStateWords(one)), ['已完成', '后来重开，现在进行中', '后来撤回了完成，现在待确认', '后来撤回了完成，现在已延后', '已取消', '已合并', '已过期']);
  assert.equal(doneNameWords({ title: '汇总各科室的表', assignee: '张三', status: 'done' }), '派给张三的：汇总各科室的表');
  assert.equal(doneNameWords({ title: '提交整改报告', assignee: '', status: 'done' }), '提交整改报告');
});

test('the week is counted from Monday to today, and a whole is its days added up', () => {
  const one = (day, created, done, received) => ({ day, created, done, messages: [{ channel: 'wecom', received }] });
  const days = [one('2026-12-13', 1, 0, 5), one('2026-12-14', 2, 1, 7), one('2026-12-15', 0, 0, 0), one('2026-12-16', 1, 2, 9), one('2026-12-17', 3, 1, 4)];
  assert.deepEqual(thisWeek(days, '2026-12-17'), { created: 6, done: 4, received: 20 }, 'Thursday: Monday to Thursday');
  assert.deepEqual(thisWeek(days, '2026-12-14'), { created: 2, done: 1, received: 7 }, 'on the Monday itself');
  assert.deepEqual(thisWeek([one('2026-12-20', 9, 9, 9)], '2026-12-20'), { created: 9, done: 9, received: 9 }, 'on a Sunday that Sunday alone is of this week');
  // The first week of 2027 begins on Monday the 28th of December: its days are of this week though they are of last year.
  assert.deepEqual(thisWeek([one('2027-01-01', 1, 2, 3), one('2026-12-31', 5, 5, 5), one('2026-12-27', 100, 100, 100)], '2027-01-01'), { created: 6, done: 7, received: 8 }, 'over the turn of the year');
  assert.deepEqual(sumOf(days), { created: 7, done: 4, received: 25 });
  assert.equal(receivedOf([{ channel: 'mail', received: 0 }, { channel: 'qmx', received: 12 }], 'qmx'), 12);
  assert.equal(receivedOf([], 'mail'), 0);
});

test('when midnight turns the month, the calendar follows if it still shows the month that was current, and stays where it was put otherwise', () => {
  assert.deepEqual(nextMonth({ month: '2026-12', wasNow: '2026-12' }, '2027-01'), { month: '2027-01', wasNow: '2027-01' });
  assert.deepEqual(nextMonth({ month: '2026-12', wasNow: '2026-12' }, '2026-12'), { month: '2026-12', wasNow: '2026-12' }, 'the month has not turned');
  assert.deepEqual(nextMonth({ month: '2026-11', wasNow: '2026-12' }, '2027-01'), { month: '2026-11', wasNow: '2026-12' }, 'put on another month: it stays there');
});

test('the four times a to-do can be put off to are those of the page of to-dos', () => {
  assert.deepEqual(SNOOZE.map((one) => one.label), ['1 小时后', '今晚 20:00', '明天 9:00', '选一个时间']);
});

test('the inbox takes one day and "without notices" from its address: both lists get the day’s bounds, the dropdown of time says so, and each can be taken off', () => {
  const page = read('pages/InboxPage.tsx');
  assert.match(page, /const day = dayOfHash\(hash\);/);
  assert.match(page, /const range = day === null \? null : dayRange\(day\);/);
  assert.match(page, /const since = range !== null \? range\.since : time === 'year' \? chosen\.current\.at - YEAR_MS : undefined;/);
  // Without a day the end of the address, if any, still stands as it did.
  assert.match(page, /const until = range !== null \? range\.until : feedFilters\.until;/);
  assert.match(page, /feedPath\(\{ \.\.\.feedFilters, since, until \}\)/);
  assert.match(page, /mailboxPath\(\{ \.\.\.mailboxOfHash\(hash\), since, until \}\)/);
  // The third choice of time is there only while a day is named; both views that list messages take it from one list.
  assert.match(page, /const times = \[\.\.\.\(day === null \? \[\] : \[\{ value: 'day', label: '指定的一天' \}\]\), \.\.\.TIMES\.map\(\(one\) => \(\{ value: one\.value, label: one\.label \}\)\)\];/);
  assert.equal((page.match(/options=\{times\} onChange=\{onTime\}/g) ?? []).length, 2, 'for the two views that list messages');
  assert.match(page, /setHash\(value === 'day' \? \{\} : \{ time: value, day: '' \}\)/, 'keeping the one day changes nothing; any other time leaves that day behind');
  assert.match(page, /setHash\(\{ day: '' \}\)/);
  assert.match(page, /setHash\(\{ noNotices: '' \}\)/);
  // The switches are chips only where the address already holds them.
  assert.match(page, /hash\.noNotices === '1'/);
  assert.match(page, /day !== null &&/);
  // The two choices of every list are not touched.
  assert.doesNotMatch(read('lib/filters.ts'), /value: 'day'/);
});

test('a conversation led to from the board comes back to the board, and one led to from anywhere else still to the inbox', () => {
  assert.equal(cameFrom({ from: '/' }), '/');
  assert.equal(backTo({ from: '/', around: '5' }), '/');
  assert.equal(cameFrom({ from: '/system' }), null);
  assert.equal(backTo({ from: '/todos', around: '5' }), '/inbox');
});

test('the board keeps the three blocks it had, in the order a phone shows them, with the calendar after the to-dos and the figures last; the home page is called the board everywhere a person reads its name', () => {
  const page = read('pages/BoardPage.tsx');
  const order = ['<ToDo ', '<Calendar ', '<WhatCameIn ', '<Channels ', '<Stats '].map((name) => page.indexOf(name));
  assert.ok(order.every((at) => at >= 0), 'every block is there');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'a phone reads them in this order');
  assert.match(page, /<PageHeader title="看板" \/>/);
  assert.equal(page.includes('title="今天"'), false);
  assert.match(page, /grid grid-cols-1 gap-3 @3xl:grid-cols-12 @3xl:items-start/, 'two columns from the tablet’s width, each as tall as its own content');
  // The sentence under the title (the spec’s 7.2) stays where it was, and is read from the same two addresses.
  assert.match(page, /<p aria-live="polite" className="mt-2 max-w-3xl text-base leading-6 text-muted">\s*\{lead\}\s*<\/p>/);
  assert.match(page, /headline\(overview\.data\.newCounts, status\.data\.channels\)/);
  assert.match(read('shell/AppShell.tsx'), /\{ to: '\/', label: '看板', icon: 'today' \}/);
  // Since 2026-12-22 the asking page is one of them.
  assert.match(read('pages/PlaceholderPage.tsx'), /这一版有看板、待办、信息、搜索、问答、分类、联系人和系统页。/);
  assert.match(read('pages/PlaceholderPage.tsx'), /label: '回到看板'/);
  assert.match(read('App.tsx'), /import \{ BoardPage \} from '\.\/pages\/BoardPage\.tsx';/);
  assert.match(read('App.tsx'), /<Route index element=\{<BoardPage \/>\} \/>/);
  assert.equal(/TodayPage/.test(read('App.tsx')), false);
});

test('the calendar and the figures are read again with the page, on the stream and on the clock, not on a timer of their own; the calendar starts all over for another month, and follows the month at midnight while it still shows the current one', () => {
  const page = read('pages/BoardPage.tsx');
  const start = page.indexOf('export function BoardPage() {');
  assert.ok(start >= 0);
  const body = page.slice(start);
  assert.match(body, /useApi<BoardMonth>\(`\/api\/board\/month\?month=\$\{month\}`\)/);
  assert.match(body, /useApi<BoardStats>\('\/api\/board\/stats'\)/);
  // Three hooks at the level of the page. A message or a sync reads again all that the page read. A change of a to-do, and the clock, read again the calendar and the figures only, as 「今天要做」 reads again its own: what came in and how the channels stand do not follow the clock (their “更新于” says when the last message or sync was), as before the board and as the design says (found in review).
  const again = body.match(/(?:useRefreshOn|useMinuteRefresh)\([\s\S]*?\n  \}\);/g) ?? [];
  assert.equal(again.length, 3);
  const all = body.match(/const reloadAll = \(\) => \{[\s\S]*?\n  \};/)?.[0] ?? '';
  for (const name of ['overview', 'unread', 'status']) assert.match(all, new RegExp(`${name}\\.reload\\(\\)`), name);
  assert.match(all, /reloadFigures\(\);/, 'and the calendar and the figures with them');
  const figures = body.match(/const reloadFigures = \(\) => \{[\s\S]*?\n  \};/)?.[0] ?? '';
  for (const name of ['calendar', 'stats']) assert.match(figures, new RegExp(`${name}\\.reload\\(\\)`), name);
  assert.equal((figures.match(/\w+\.reload\(\)/g) ?? []).length, 2, 'only those two');
  assert.match(body, /useRefreshOn\(EVENTS, \(\) => \{\s*reloadAll\(\);\s*\}\);/);
  assert.match(body, /useRefreshOn\(TO_DO_EVENTS, \(\) => \{\s*reloadFigures\(\);\s*\}\);/);
  const minute = body.match(/useMinuteRefresh\(\(\) => \{[\s\S]*?\n  \}\);/)?.[0] ?? '';
  assert.match(minute, /reloadFigures\(\);/, 'the clock reads again the calendar and the figures');
  for (const name of ['overview', 'unread', 'status']) assert.equal(minute.includes(`${name}.reload`), false, `${name} does not follow the clock`);
  assert.equal((body.match(/setInterval|setTimeout/g) ?? []).length, 0, 'no timer of its own');
  assert.match(body, /setChosen\(\(was\) => nextMonth\(was, monthKey\(Date\.now\(\)\)\)\)/);
  assert.match(body, /setNow\(Date\.now\(\)\)/);
  // The calendar is made anew for another month: nothing of the month before stays on screen while the new one is read or fails.
  assert.match(page, /<Calendar key=\{month\} /);
  assert.match(page, /today=\{dayKey\(now\)\}/);
  // The month the calendar is put on is remembered with the month that is current then: the rule above reads the two.
  assert.match(page, /onMonth=\{\(next\) => setChosen\(\{ month: next, wasNow: monthKey\(Date\.now\(\)\) \}\)\}/);
});

test('a row of the two lists can be finished or put off where it stands, the way the page of to-dos does it, and nothing else is done from here', () => {
  const row = read('pages/board/DueRow.tsx');
  // The row is still the way into the to-do’s detail, and says when it is due and in what state it is.
  assert.match(row, /to=\{`\/todos#\$\{todo\.id\}`\}/);
  assert.match(row, /<DueLine todo=\{todo\} now=\{now\} \/>/);
  assert.match(row, /postponedWords\(todo, now\) \|\| STATUS_WORDS\[todo\.status\]/);
  // The two acts, at the addresses of the page of to-dos, each asked for through the one way that lets no second press through.
  assert.match(row, /go\(`\/api\/todos\/\$\{todo\.id\}\/done`\)/);
  assert.match(row, /if \(busy\) return;/);
  // And when it is done the choices of putting off fold: a to-do put off is often still due in the week, and its row stays where it is (seen in a browser, 2026-12-22).
  assert.match(row, /if \(outcome\?\.ok\) setSnoozing\(false\);/);
  assert.match(row, /\{finishWords\(todo\)\}/);
  assert.match(row, /go\(`\/api\/todos\/\$\{todo\.id\}\/snooze`, \{ until: one\.value \}\)/);
  assert.match(row, /until: new Date\(custom\)\.getTime\(\)/);
  assert.match(row, /className=\{secondaryButton\}/);
  // Saying yes, saying no, reopening and undoing are the page of to-dos’s: the board leads there for them.
  for (const one of ['/confirm', '/ignore', '/reopen', '/undo', 'REASONS']) assert.equal(row.includes(one), false, one);
  // In flight the buttons keep the focus and say so; they are not disabled.
  assert.equal((row.match(/aria-disabled=\{busy \|\| undefined\}/g) ?? []).length, 4, 'finish, put off, the time picked by hand, and the choices of putting off');
  // The one button that can be disabled is the time picked by hand while none is picked: it cannot be asked at all then, as on the page of to-dos (found in review: pressed, it was sent and refused).
  assert.equal((row.match(/<button[^>]*\sdisabled=/g) ?? []).length, 1, 'one button of the row can be disabled');
  assert.match(row, /disabled=\{custom === ''\}\s+aria-disabled=\{busy \|\| undefined\}/);
  // Before an act the focus goes to the list the row stands in, where it stays when the row is gone.
  // The choices of putting off stand only while the row can still be put off: put off from another page, the button is gone and the choices must go with it (found in review).
  assert.match(row, /\{snoozing && canPutOff \? \(/);
  // Every open row (waiting, running, put off) can be finished; one not yet put off can be put off, as on the page of to-dos.
  assert.match(row, /const open = todo\.status === 'pending' \|\| todo\.status === 'active' \|\| todo\.status === 'snoozed';/);
  assert.match(row, /const canPutOff = todo\.status === 'active' \|\| todo\.status === 'pending';/);
  assert.match(row, /closest<HTMLElement>\('\[data-stays\]'\)\?\.focus\(\{ preventScroll: true \}\)/);
});

test('what the two lists do goes the way of the page of to-dos: the figures and the lists are read again, a refusal is said in its own words, and "the list was updated" is made true', () => {
  const page = read('pages/BoardPage.tsx');
  const start = page.indexOf('function ToDo() {');
  const body = page.slice(start, page.indexOf('function Channels(', start));
  assert.match(body, /const change = useChange\(\);/);
  assert.match(body, /const said = refusalWords\(outcome\.error\);/);
  assert.match(body, /if \(said !== null\) reread\(\);/);
  // The rows are used by the function of the lists, with what the block gives them.
  const list = page.slice(page.indexOf('function DueList('), start);
  assert.match(list, /<DueRow key=\{todo\.id\} todo=\{todo\} now=\{now\} act=\{act\} busy=\{busy\} \/>/);
  // The list is where the focus goes before an act of one of its rows.
  assert.match(list, /<section aria-label=\{title\} data-stays tabIndex=\{-1\} className="mt-4 outline-none">/);
  // The refusal is said once, above the lists, in the words of its cause.
  assert.match(body, /<p role="alert" className="pt-3 text-sm leading-6 text-negative">\s*\{refusal\}\s*<\/p>/);
  // The two hooks the wiring test counts are still the two: nothing else refreshes on a timer.
  assert.equal((body.match(/(?:useRefreshOn|useMinuteRefresh)\(/g) ?? []).length, 2);
});

test('what is due stands in two large figures — the overdue in the colour of what is wrong, what is due today in the colour of data, both in ink at naught — with the week and what waits for a yes smaller under them', () => {
  const page = read('pages/BoardPage.tsx');
  const start = page.indexOf('function ToDo() {');
  const body = page.slice(start, page.indexOf('function Channels(', start));
  // The four are the four of the page of to-dos, read from the same overview.
  assert.match(body, /<Figure lead label="逾期" value=\{counts\?\.overdue\} worn=\{\(counts\?\.overdue \?\? 0\) > 0 \? 'text-negative' : 'text-ink'\} \/>/);
  assert.match(body, /<Figure lead label="今天到期" value=\{counts\?\.today\} worn=\{\(counts\?\.today \?\? 0\) > 0 \? 'text-data' : 'text-ink'\} \/>/);
  assert.match(body, /<Figure label="本周" value=\{counts\?\.week\} \/>/);
  assert.match(body, /<Figure label="待确认" value=\{counts\?\.pending\} \/>/);
  // Half as large again as the rest, and not in figures of one width: a large number in those looks loose.
  assert.match(page, /lead \? `text-3xl leading-10 \$\{worn\}` : 'text-xl leading-7 tabular-nums text-ink'/);
  // A figure that is not there yet is a small grey dash, never a large one that reads as loading.
  assert.match(page, /const DASH = <span className="text-base text-muted">—<\/span>;/);
});

test('the calendar is a table that names the month and the weekdays; only a day with something in it is a button, named for whoever hears it, and today is marked', () => {
  const calendar = read('pages/board/Calendar.tsx');
  assert.match(calendar, /<table/);
  assert.match(calendar, /<caption className="sr-only">\{monthWords\(month\)\}的工作日历<\/caption>/);
  assert.match(calendar, /<th key=\{one\} scope="col"/);
  assert.match(calendar, /monthCells\(month, today\)/);
  assert.match(calendar, /cellName\(cell, done, received\)/);
  assert.match(calendar, /aria-current=\{cell\.today \? 'date' : undefined\}/);
  // A day with nothing in it, or one after today, is not a button at all — not a button that is disabled, which would be named "unavailable" as many times as the month has days.
  assert.match(calendar, /\{cell !== null && row !== undefined && done \+ received > 0 && !cell\.future \? \(/);
  const days = calendar.slice(calendar.indexOf('<tbody>'), calendar.indexOf('</tbody>'));
  assert.ok(days.length > 0);
  assert.equal(/<button[^>]*\sdisabled=/.test(days), false, 'no day is a disabled button');
  assert.equal((days.match(/<button/g) ?? []).length, 1, 'one kind of button in the days');
  // What the two numbers are is said once, over the table, and not as a caption that has to tell them apart.
  assert.match(calendar, /<span aria-hidden="true" className="size-2 bg-ink" \/>完成/);
  assert.match(calendar, /<span aria-hidden="true" className="size-2 bg-muted" \/>收到/);
  // The month is changed from the block’s head; going back ends at the first month the answer names, going forward at this month.
  assert.match(calendar, /onMonth\(shiftMonth\(month, -1\)\)/);
  assert.match(calendar, /onMonth\(shiftMonth\(month, 1\)\)/);
  // The page keeps what it read before while it reads again, so the answer of the month before is still in its hands while another month is read or fails to come. Only an answer that names the month asked for is drawn (drawn, it was a month of zeros under a notice that said "still the last one’s": seen in a browser, 2026-12-22).
  // The page keeps what it read before while it reads again, so the answer of the month before is still in its hands while another month is read or fails to come. Only an answer that names the month asked for is drawn (`answerOf`, measured among the numbers below); drawn, it was a month of zeros under a notice that said "still the last one's" (seen in a browser, 2026-12-22).
  assert.match(calendar, /const data = answerOf\(read\.data, month\);/);
  assert.equal((calendar.match(/read\.data/g) ?? []).length, 1, 'nothing else looks at the answer: it goes through answerOf alone');
  assert.match(calendar, /disabled=\{data === null \|\| month <= data\.first\}/);
  assert.match(calendar, /disabled=\{month >= monthKey\(Date\.now\(\)\)\}/);
  assert.match(calendar, /month !== monthKey\(Date\.now\(\)\) \? \(/, 'the way back to this month stands only away from it');
  assert.match(calendar, /回到本月/);
  // A day after today prints its number only: its two figures would be zeros, said as many times as the month has days left (seen in a browser, 2026-12-22).
  assert.match(calendar, /\{cell\?\.future \? null : \(/);
  // When the sheet of a day closes the focus comes back to the cell that opened it.
  assert.match(calendar, /opener\.current = event\.currentTarget;/);
  assert.match(calendar, /<DayDetail key=\{day\} day=\{day\} onClose=\{\(\) => setDay\(null\)\} closeTo=\{opener\} \/>/);
  // Never read (this month): why, with the way to try again. Read again and failed: what was there of this month stays, and it says so.
  assert.match(calendar, /\{read\.failed && data === null \? <BlockError/);
  assert.match(calendar, /日历没有刷新成功，下面还是上次的。/);
});

test('a day opens a sheet that says what was finished and how it stands now, what came in on each channel with the way to that day in the inbox, and lists the day’s messages', () => {
  const sheet = read('pages/board/DayDetail.tsx');
  assert.match(sheet, /<Dialog label=\{dayWords\(day\)\} labelShown side/);
  assert.match(sheet, /useApi<BoardDay>\(`\/api\/board\/day\?day=\$\{day\}`\)/);
  // The sheet is read again with the page behind it when a message comes, a sync ends or a to-do changes: a cell that changed under it, and a sheet that did not, would be two numbers on one screen saying different things (found in review).
  assert.match(sheet, /const AGAIN = \['sync\.status', 'message\.new', 'mail\.restated', 'todo\.new', 'todo\.due', 'todo\.changed', STREAM_OPENED\];/);
  assert.match(sheet, /useRefreshOn\(AGAIN, \(\) => \{\s*read\.reload\(\);\s*reread\.current\(\);\s*\}\);/);
  assert.match(sheet, /reread\.current = list\.reload;/);
  assert.match(sheet, /按那天点过完成的算，后来重开或取消的也列在这里。/);
  assert.match(sheet, /to=\{`\/todos#\$\{one\.id\}`\}/);
  assert.match(sheet, /doneNameWords\(one\)/);
  assert.match(sheet, /doneStateWords\(one\.status\)/);
  // The three channels, each one link whose name carries the channel, to that one day in the inbox without the notices.
  assert.match(sheet, /在信息页看这一天的\{SYNCED\.find\(\(it\) => it\.id === one\.channel\)\?\.name \?\? one\.channel\}/);
  // In two lines, the figures over the way in: on one line in a sheet 384 wide both were broken mid-word (seen in a browser, 2026-12-22).
  assert.match(sheet, /<span className="min-w-0 flex-1">\s*<span className="block text-sm leading-6 tabular-nums text-ink">/);
  // The three channels, each one link to that one day in the inbox; where it leads is the arithmetic of `inboxOfDay`, measured among the numbers below.
  assert.match(sheet, /to=\{inboxOfDay\(day, one\.channel\)\}/);
  // The day’s messages, the same rows the inbox’s "all" view has, led to from the board; read without the notices, as the figures count them.
  assert.match(sheet, /const \{ since, until \} = dayRange\(day\);/);
  // …and asked for a page at a time by the pager, which adds the size of the page itself: an address that carried it too was refused with a 400 (seen in a browser, 2026-12-22).
  assert.match(sheet, /usePager<FeedItem>\(feedPath\(\{ since, until, channel, noNotices: true \}\), \(one\) => String\(one\.message\.id\), PAGE\)/);
  assert.equal(/\{ limit: \d+ \}/.test(sheet), false, 'the address carries no size of a page of its own');
  assert.match(sheet, /<FeedList list=\{list\} from="\/" empty="这一天没有消息。" \/>/);
  // Another day or another channel is another list: nothing of the one before stays.
  assert.match(sheet, /key=\{`\$\{day\}:\$\{channel\}`\}/);
});

test('what a day received on all its channels is their figures added up; a day the answer does not hold received nothing', () => {
  assert.equal(receivedIn([{ channel: 'qmx', received: 12, sent: 3 }, { channel: 'mail', received: 0, sent: 5 }]), 12);
  assert.equal(receivedIn([]), 0);
  assert.equal(receivedIn(undefined), 0);
  assert.deepEqual(WEEKDAYS, ['一', '二', '三', '四', '五', '六', '日'], 'the week of the calendar begins on Monday');
});

test('thirty days across a chart: each day’s bars stand in the middle of their band, are never more than 24 wide, and leave air between the days; on a phone a band that has room for three still gives three', () => {
  const frame = { left: 32, top: 8, right: 4, bottom: 22 };
  // 626 wide (the card at 1440): a plot of 590, a band of 19.67: two bars of 6, two pixels between them, 5.67 of air.
  const wide = columns(626, 30, frame, 2);
  assert.equal(wide.band, 590 / 30);
  assert.deepEqual([wide.bar, wide.gap], [6, 2]);
  // The first day’s first bar, and the last day’s: inside the plot, and the last day’s second bar short of the right edge.
  assert.ok(wide.first(0) > frame.left && wide.first(0) - frame.left < 4, `${wide.first(0)}`);
  assert.ok(wide.first(29) + wide.bar + wide.gap + wide.bar <= 626 - frame.right, `${wide.first(29)}`);
  // A day is as wide as its band from the first day to the last.
  assert.ok(Math.abs(wide.first(1) - wide.first(0) - wide.band) < 1e-9);
  assert.ok(Math.abs(wide.centre(0) - (frame.left + wide.band / 2)) < 1e-9);
  // 303 wide (a phone): a plot of 277, a band of 9.23: two bars of three with two pixels between them.
  const phone = columns(303, 30, { left: 24, top: 8, right: 2, bottom: 20 }, 2);
  assert.deepEqual([phone.bar, phone.gap], [3, 2]);
  assert.ok(phone.first(0) >= 24 && phone.first(29) + 8 <= 301);
  // Few days, room to spare: the bar stops at 24 and the group stays in the middle of a wide band.
  const few = columns(600, 3, { left: 0, top: 0, right: 0, bottom: 0 }, 2);
  assert.deepEqual([few.band, few.bar, few.gap], [200, 24, 2]);
  assert.equal(few.first(0), 75);
  assert.equal(few.first(2), 475);
  // One series (a small chart): one bar, three quarters of its band at the most, a pixel of air at the least.
  assert.equal(columns(198, 30, { left: 32, top: 0, right: 4, bottom: 0 }, 1).bar, 4);
  assert.equal(columns(626, 30, { left: 32, top: 0, right: 4, bottom: 0 }, 1).bar, 14);
  assert.equal(columns(303, 30, { left: 24, top: 0, right: 2, bottom: 0 }, 1).bar, 6);
  // A band too narrow for two bars of three gives what it can, and one pixel at the least.
  assert.equal(columns(210, 30, { left: 0, top: 0, right: 0, bottom: 0 }, 2).bar, 2);
  assert.equal(columns(150, 30, { left: 0, top: 0, right: 0, bottom: 0 }, 2).bar, 1);
  assert.equal(columns(120, 30, { left: 0, top: 0, right: 0, bottom: 0 }, 2).bar, 1);
  // A chart nothing wide yet draws nothing that could stand outside it.
  assert.equal(columns(0, 30, frame, 2).bar, 1);
  assert.ok(columns(0, 30, frame, 2).first(0) >= 0);
});

test('how tall a value is for an axis, how long a bar of a list is beside the longest, and where the box of a day stands', () => {
  assert.equal(heightOf(0, 20, 170), 0);
  assert.equal(heightOf(20, 20, 170), 170, 'a value on the top tick reaches the top of the plot');
  assert.equal(heightOf(5, 20, 170), 42.5);
  assert.equal(heightOf(7, 0, 170), 0, 'an axis with no top draws nothing');
  assert.equal(share(0, 12, 300), 0);
  assert.equal(share(12, 12, 300), 300);
  assert.equal(share(3, 12, 300), 75);
  assert.equal(share(1, 12, 300), 25);
  assert.equal(share(5, 0, 300), 0);
  // The box is centred on the day and stays inside the chart, at either end.
  assert.equal(boxAt(300, 100, 626), 250);
  assert.equal(boxAt(10, 100, 626), 0);
  assert.equal(boxAt(620, 100, 626), 526);
});

test('a bar is square where it grows from and round at its end, as round as it has room for, and a bar with no length is no path', () => {
  assert.equal(upBar(10, 100, 8, 40, 4), 'M10,100 V64 A4,4 0 0 1 14,60 H14 A4,4 0 0 1 18,64 V100 Z');
  // Too thin or too short for the whole radius: as much of it as there is room for.
  assert.equal(upBar(10, 100, 3, 40, 4), 'M10,100 V61.5 A1.5,1.5 0 0 1 11.5,60 H11.5 A1.5,1.5 0 0 1 13,61.5 V100 Z');
  assert.equal(upBar(10, 100, 8, 2, 4), 'M10,100 V100 A2,2 0 0 1 12,98 H16 A2,2 0 0 1 18,100 V100 Z');
  assert.equal(upBar(10, 100, 8, 0), '');
  assert.equal(upBar(10, 100, 8, -3), '');
  assert.equal(rightBar(0, 10, 120, 6, 3), 'M0,10 H117 A3,3 0 0 1 120,13 V13 A3,3 0 0 1 117,16 H0 Z');
  assert.equal(rightBar(0, 10, 2, 6, 3), 'M0,10 H1 A1,1 0 0 1 2,11 V15 A1,1 0 0 1 1,16 H0 Z');
  assert.equal(rightBar(0, 10, 0, 6), '');
});

test('about how wide a line of small type is: a Chinese character as wide as the type is high, a digit or a space a little over half', () => {
  assert.equal(textWidth('新建', 12), 24);
  assert.equal(textWidth('12', 12), 13.44);
  // Six Chinese characters (72) and seven others, five figures and two spaces (7 × 6.72).
  assert.equal(textWidth('12月17日：新建 2 件', 12), 119.04);
});

test('what the charts and the lists of the board say: the box over a day, and the sentence under the work given out', () => {
  assert.equal(madeDoneWords('2026-12-17', 2, 3), '12月17日 周四：新建 2 件，完成 3 件');
  // The box of a small chart is short: its channel is the chart’s own title, right above it. A box with the channel’s name was wider than the chart (seen in a browser).
  assert.equal(dayCountWords('2026-12-13', 2, '条'), '12月13日：2 条');
  assert.equal(dayCountWords('2026-12-13', 0, '条'), '12月13日：0 条');
  assert.equal(dueWithoutWordWords(3), '已到期还没有回音 3 件');
  assert.equal(dueWithoutWordWords(0), '已到期还没有回音 0 件');
});

test('the charts are drawn in SVG by attributes and classes — no style of a tag, no SVG title — and a day is reached by the pointer and by the keyboard alike', () => {
  const charts = read('pages/board/charts.tsx');
  for (const name of ['DayColumns', 'SmallCharts', 'BarRows', 'DayTable']) assert.match(charts, new RegExp(`export function ${name}\\(`), name);
  assert.equal(/\bstyle=/.test(charts), false, 'no style of a tag: the policy of the page allows this site’s files only');
  assert.equal(/<title>/.test(charts), false, 'the box of a day is drawn by the page, so that the keyboard sees what the pointer sees');
  assert.equal(/<foreignObject/.test(charts), false);
  assert.match(charts, /viewBox=\{/);
  // The made in grey, the finished in data blue; the gridlines one step off the surface and the baseline a step darker.
  assert.match(charts, /className="fill-muted"/);
  assert.match(charts, /className="fill-data"/);
  assert.match(charts, /className="stroke-rule"/);
  assert.match(charts, /className="stroke-border"/);
  assert.match(charts, /ticks\(/);
  // Every seventh day is named under the first chart; every ninth under the small ones, where five would touch (seen in a browser: "12/15" against "12/22").
  assert.match(charts, /marks=\{axisDays\(days\)\}/);
  assert.match(charts, /marks=\{axisDays\(days, 9\)\}/);
  assert.match(charts, /axisDays\(/);
  // The hover layer: a whole day is the target, the pointer and the focus show the same thing, and it goes when they do.
  assert.match(charts, /onPointerEnter=\{\(\) => setOn\(index\)\}/);
  // A finger is gone from the screen the moment it has tapped: what it tapped stays until it taps elsewhere, or leaves the chart with the keyboard.
  assert.match(charts, /onPointerDown=\{\(\) => setOn\(index\)\}/);
  assert.match(charts, /onPointerLeave=\{\(event\) => \{\s*if \(event\.pointerType !== 'touch'\) setOn\(null\);\s*\}\}/);
  // And a finger dragged along the chart walks its days, while the page still scrolls along.
  assert.match(charts, /touch-pan-y/);
  assert.match(charts, /if \(event\.buttons === 0\) return;/);
  // A tap outside the chart puts its box away, whether or not that tap takes the focus elsewhere (what was tapped stayed for good, seen in a browser).
  assert.match(charts, /document\.addEventListener\('pointerdown', outside\)/);
  assert.match(charts, /onFocus=\{\(\) => setOn\(\(was\) => was \?\? count - 1\)\}/);
  assert.match(charts, /onBlur=\{\(\) => setOn\(null\)\}/);
  // Which day a key goes to is the arithmetic of `stepped` (lib/charts.ts), measured among the numbers above; the chart asks it, and stops the key’s own doing.
  // One stop of the keyboard for a whole chart: its days are reached with the arrows, not with a Tab each (thirty a chart would push the lists below out of reach).
  assert.equal((charts.match(/tabIndex=/g) ?? []).length, 1);
  assert.match(charts, /tabIndex=\{0\}/);
  assert.match(charts, /role="group"/);
  assert.match(charts, /aria-live="polite"/);
  // The day that is on is washed, and marked on the axis where the eye looks for a day: a short thick tick on the baseline. Not a ring around its column: in the small charts that read as a bar of its own (seen in a browser).
  assert.match(charts, /className="fill-active"/);
  assert.match(charts, /<rect x=\{x\} y=\{base - 1\.5\} width=\{band\} height=\{3\} rx=\{1\.5\} className="fill-ink" \/>/);
  assert.equal(/stroke-ink/.test(charts), false);
  // A box is never wider than the chart it is drawn in.
  assert.match(charts, /Math\.min\(textWidth\(text\) \+ 20, width\)/);
  // Every day is named in the middle of its own band, the last as the others, and the chart lets its names stand a little out of it: named from its end, the last crowded the one before (seen in a browser).
  assert.match(charts, /overflow="visible"/);
  assert.equal(/textAnchor=\{edge\}/.test(charts), false);
  // The table of every day, the twin of the charts: a table where the card is wide, two lines a day where it is not (the way of the system page); a date, the to-dos made and finished, and each channel by the name the pages give it.
  assert.match(charts, /<table className="hidden w-full text-sm @md:table">/);
  assert.match(charts, /<ul className="divide-y divide-rule @md:hidden">/);
  assert.match(charts, /const heads = \['日期', '新建', '完成', \.\.\.SYNCED\.map\(\(one\) => one\.name\)\];/);
  // What the page tells whoever hears it is words React writes, never HTML put together.
  assert.equal(/dangerouslySetInnerHTML|innerHTML/.test(charts), false);
});

test('a chart is drawn in the pixels of the place it stands in: its width is measured, and measured again when that changes; nothing is stretched', () => {
  const hook = read('lib/useWidth.ts');
  assert.match(hook, /new ResizeObserver\(/);
  assert.match(hook, /useState<number \| null>\(null\)/);
  assert.match(read('pages/board/charts.tsx'), /useWidth</);
  assert.equal(/preserveAspectRatio="none"/.test(read('pages/board/charts.tsx')), false);
});

test('the figures of the board: this week in three figures, the two charts, the three small lists, and the numbers of every day behind one button', () => {
  const stats = read('pages/board/Stats.tsx');
  assert.match(stats, /近 30 天/);
  assert.match(stats, /<button type="button" aria-expanded=\{open\}/);
  assert.match(stats, /看每天的数/);
  assert.match(stats, /收起每天的数/);
  assert.match(stats, /thisWeek\(data\.days, data\.to\)/);
  for (const label of ['本周完成', '本周新建', '本周收到']) assert.match(stats, new RegExp(label), label);
  assert.match(stats, /OPEN_AGES\.map\(/);
  // Which of the rows are the point is the arithmetic of `isOverdueAge`, measured among the numbers above; the list is told so row by row.
  assert.match(stats, /late: isOverdueAge\(one\.bucket\)/);
  // The two series of the first chart, in the order of its legend: the made in grey, the finished in data blue; and the heading of the open to-dos is its six rows added up.
  assert.match(stats, /key: 'made', label: '新建', values: data\.days\.map\(\(one\) => one\.created\), className: 'fill-muted' \}/);
  assert.match(stats, /key: 'done', label: '完成', values: data\.days\.map\(\(one\) => one\.done\), className: 'fill-data' \}/);
  assert.match(stats, /countUnit\(data\.openAges\.reduce\(\(sum, one\) => sum \+ one\.count, 0\), '件'\)/);
  assert.match(stats, /dueWithoutWordWords\(data\.given\.dueWithoutWord\)/);
  assert.match(stats, /都在待办页/);
  // A conversation led to from this list comes back to the board, as one led to from the sheet of a day does (found in review: it came back to the inbox).
  assert.match(stats, /to=\{`\/c\/\$\{one\.conversationId\}\$\{toHash\(\{ from: '\/' \}\)\}`\}/);
  // The work given out and the conversations that came most: the five the answer holds, and a sentence where there are none.
  assert.match(stats, /data\.given\.mostPressing\.map\(/);
  assert.match(stats, /data\.busiest\.map\(/);
  assert.match(stats, /还没有派出去的活。/);
  assert.match(stats, /这 30 天没有收到消息。/);
  // A conversation whose title is empty is named by its channel, as the block of what came in names it.
  assert.match(stats, /channelWord\(one\.channel\)/);
  // Never read: why, with the way to try again. Read again and failed: what was there stays, and it says so. (`data` is what was read.)
  assert.match(stats, /\{read\.failed && data === null \? <BlockError/);
  assert.match(stats, /数据看板没有刷新成功，下面还是上次的。/);
  // The order of what stands in the card, from the top.
  const order = ['aria-expanded', '本周完成', '每天新建和完成的待办', '每天收到的消息', '开着的待办', '我派出去的活', '找你最多的会话'].map((name) => stats.indexOf(name));
  assert.ok(order.every((at) => at >= 0), 'every part is there');
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  // The table of every day stands newest first (the table itself is `DayTable`, among the charts).
  assert.match(stats, /<DayTable days=\{\[\.\.\.data\.days\]\.reverse\(\)\} \/>/);
  // The card is measured for what stands in it, as the page is for its own layout.
  assert.match(stats, /className="@container"/);
  assert.equal(/\bstyle=/.test(stats), false);
  // No timer and no reading of its own: the figures are read again by the page (only the type of what was read comes from the reading hook’s file).
  assert.equal(/setInterval|setTimeout|useMinuteRefresh|useRefreshOn|useApi[<(]/.test(stats), false);
});

test('the day the arrows go to: a step left and right, Home to the first, End to the last, never past either, and nothing for any other key; from nowhere it starts, as the focus does, at the last day', () => {
  const last = 29;
  assert.deepEqual([stepped('ArrowLeft', 10, last), stepped('ArrowRight', 10, last), stepped('Home', 10, last), stepped('End', 10, last)], [9, 11, 0, 29]);
  assert.deepEqual([stepped('ArrowLeft', 0, last), stepped('ArrowRight', last, last)], [0, 29]);
  assert.deepEqual([stepped('ArrowLeft', null, last), stepped('ArrowRight', null, last), stepped('Home', null, last), stepped('End', null, last)], [28, 29, 0, 29]);
  for (const key of ['ArrowUp', 'ArrowDown', 'Tab', 'Enter', 'a', '']) assert.equal(stepped(key, 10, last), null, key);
  // A chart with no days has no day to go to.
  for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) assert.equal(stepped(key, null, -1), null, key);
});

test('the four rows of the overdue are the point of the list of open to-dos, and the two others are the context', () => {
  assert.deepEqual(OPEN_AGES.map((one) => isOverdueAge(one.bucket)), [true, true, true, true, false, false]);
});

test('the gridlines are hairlines and the baseline a step thicker; both kinds of chart let the names of their days stand a little out of them; the width of a chart is watched; the inbox says of its two new filters', () => {
  const charts = read('pages/board/charts.tsx');
  assert.match(charts, /y2=\{yOf\(tick\)\} strokeWidth=\{1\.5\} className="stroke-border" \/>/, 'the baseline');
  assert.match(charts, /y2=\{yOf\(tick\)\} strokeWidth=\{1\} className="stroke-rule" \/>/, 'a gridline');
  assert.equal((charts.match(/overflow="visible"/g) ?? []).length, 2, 'the first chart, and each small one');
  // The keyboard walks the days by the arithmetic above, not by a line of its own.
  assert.match(charts, /const to = stepped\(event\.key, on, count - 1\);/);
  // From 540 pixels of card the small charts stand side by side; how high each chart is.
  assert.match(charts, /const BESIDE = 540;/);
  assert.match(charts, /const height = beside \? 160 : each < 360 \? 180 : 150;/);
  assert.match(charts, /const height = width < 360 \? 180 : 200;/);
  assert.match(read('lib/useWidth.ts'), /watcher\.observe\(element\);/, 'measured again when the width changes');
  assert.match(charts, /return \(\) => document\.removeEventListener\('pointerdown', outside\);/, 'and taken off when the chart is gone');
  assert.match(read('lib/useWidth.ts'), /return \(\) => watcher\.disconnect\(\);/, 'and let go when the chart is gone');
  const inbox = read('pages/InboxPage.tsx');
  assert.match(inbox, />不含系统提示<\/Chip>/, 'the address’s switch is said on the page');
  assert.match(inbox, /\{dayWords\(day\)\}<\/Chip>/, 'and the day, in the words of the calendar');
  // Both are chips like the others: on by their look, and off when pressed again. No mark of a cross: the design check counts it as an emoji in the interface.
  assert.equal(inbox.includes(String.fromCodePoint(0x2715)), false);
});

test('the way from the sheet of a day into the inbox of that one day: every channel but the mail with the notices left out, and the inbox reads the address back as that day with the switch on', () => {
  const hashOf = (path) => readHash(path.slice(path.indexOf('#') + 1));
  assert.equal(inboxOfDay('2026-12-17', 'wecom'), '/inbox#view=all&channel=wecom&day=2026-12-17&noNotices=1');
  assert.equal(inboxOfDay('2026-12-17', 'qmx'), '/inbox#view=all&channel=qmx&day=2026-12-17&noNotices=1');
  assert.equal(inboxOfDay('2026-12-17', 'mail'), '/inbox#view=mail&day=2026-12-17');
  // And the inbox reads it back as it was meant: that one day (whose first and last moments it works out itself), on that channel, without the notices where the calendar counts so.
  for (const channel of ['wecom', 'qmx']) {
    const hash = hashOf(inboxOfDay('2026-12-17', channel));
    assert.deepEqual([dayOfHash(hash), fromHash('all', hash)], ['2026-12-17', { noNotices: true, channel }]);
  }
  assert.deepEqual(dayRange('2026-12-17'), { since: new Date(2026, 11, 17).getTime(), until: new Date(2026, 11, 18).getTime() - 1 });
  assert.equal(dayOfHash(hashOf(inboxOfDay('2026-12-17', 'mail'))), '2026-12-17');
});

test('the calendar draws an answer only when it names the month asked for: the answer of another month is as good as none while that month is on its way or has failed to come', () => {
  const december = { month: '2026-12', first: '2026-11', days: [] };
  assert.equal(answerOf(december, '2026-12'), december);
  assert.equal(answerOf(december, '2026-11'), null, 'November asked for, December still in hand');
  assert.equal(answerOf(null, '2026-12'), null);
});

test('the board leads to a summary of one of its days and of this week, by the workbench’s own navigation, and arriving there sends nothing', () => {
  // The first line of the sheet of a day: a secondary button that is a link of the workbench's own.
  const day = read('pages/board/DayDetail.tsx');
  assert.match(day, /to=\{`\/ask\$\{toHash\(\{ summary: day \}\)\}`\}/);
  assert.match(day, /总结这一天/);
  const head = day.slice(day.indexOf('<div className="p-4">'), day.indexOf('<div className="p-4">') + 700);
  assert.ok(head.includes('总结这一天') && !head.includes('<section'), 'the way to the summary stands before everything else in the sheet');
  // Under the three figures of this week: one link in a sentence.
  const stats = read('pages/board/Stats.tsx');
  assert.match(stats, /to=\{`\/ask\$\{toHash\(\{ summary: 'week' \}\)\}`\}/);
  assert.match(stats, /总结本周/);
  // Under a finger its reach is forty-four, as of everything that can be pressed (2026-12-23, found in review: it was a bare inline link).
  assert.match(stats, /<Link to=\{`\/ask\$\{toHash\(\{ summary: 'week' \}\)\}`\} className=\{sentenceLink\}>/u);
  // Not a whole page loaded anew, on either: no anchor of the browser's own.
  assert.equal(/<a\s+href=/u.test(day), false);
  assert.equal(/<a\s+href=/u.test(stats), false);
  // The asking page only fills itself in for what the address names, and the address keeps naming it: a refresh fills
  // it in again and sends nothing (walked on 2026-12-22: the address was made the start of the page at once, and a
  // refresh lost what the board had led to). From the moment a question is opened or begun the address is the page's own.
  const page = read('pages/ask/AskPage.tsx');
  assert.match(page, /if \(summary === undefined\) return;\s+arriveSummary\(summary\);\s+refill\(\);\s+\}, \[summary, refill\]\);/u);
  assert.match(page, /change\.thread === undefined \? readHash\(location\.hash\) : \{ \.\.\.readHash\(location\.hash\), summary: '' \}/u);
});
