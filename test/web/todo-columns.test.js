import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The shape of the page of to-dos since 2026-12-16: the confirmed to-dos and the ones waiting to be confirmed
// stand side by side, each whole; a postponed to-do is one of the confirmed ones, said so where it stands; the
// detail is a sheet over the lists; and the focus never falls to the page. Since 2026-12-19 work the owner gave
// out (待确认 里写着「我派的」的，确认以后）stands in a third list, with a way to enter one by hand. These are wiring contracts (the page has
// no browser test in the suite): the words and the reading of whole lists are measured in todos.test.js and
// pager.test.js, and the behaviour was walked through in a real browser before the change was deployed.
const read = (path) => readFileSync(new URL(`../../web/src/${path}`, import.meta.url), 'utf8');
const page = () => read('pages/todos/TodosPage.tsx');
const part = (from, until) => page().slice(page().indexOf(from), page().indexOf(until));

test('the open to-dos are read once, whole, and stand as three lists: the confirmed ones of the owner’s own on the left, the ones waiting in the middle, work given out on the right', () => {
  const source = page();
  assert.match(source, /useWholeList<Todo>\('\/api\/todos'\)/);
  assert.equal((source.match(/<Column\s/g) ?? []).length, 3);
  // Which list is which. A postponed to-do is one of the confirmed ones, so it stands with them and not apart. Work
  // given out waits with the others for the owner's yes, and confirmed stands apart: it is his to keep track of, not to do.
  // Cut by whether the owner said yes, not by status alone: a piece put off before he said yes still waits with the others (found in review).
  assert.match(source, /const mine = openTodos\.filter\(\(one\) => !isWaiting\(one\) && !isGiven\(one\)\);/);
  assert.match(source, /const waiting = openTodos\.filter\(\(one\) => isWaiting\(one\)\);/);
  assert.match(source, /const given = openTodos\.filter\(\(one\) => !isWaiting\(one\) && isGiven\(one\)\);/);
  assert.match(source, /<Column title="待办" todos=\{mine\} state=\{open\}/);
  assert.match(source, /<Column title="待确认" todos=\{waiting\} state=\{open\}/);
  assert.match(source, /<Column\s+title="我派出去的"\s+todos=\{given\}\s+state=\{open\}/);
  // Work given out can be entered by hand, from its own list. The way in stands at the right of the list's title, on
  // a row as tall in every list, so that the first rows of the three stand on one line; the form opens under the
  // title, and when it is over the focus comes back to the way in.
  assert.match(source, /<div className="flex min-h-9 items-center justify-between gap-3">/);
  assert.match(source, /action=\{entering \? undefined : <button type="button" className=\{secondaryButton\} ref=\{addGiven\} onClick=\{\(\) => setEntering\(true\)\}>补录一件<\/button>\}/);
  assert.match(source, /under=\{entering \? <MakeGiven act=\{act\} onDone=\{foldEntry\} \/> : null\}/);
  assert.match(source, /requestAnimationFrame\(\(\) => addGiven\.current\?\.focus\(\{ preventScroll: true \}\)\);/);
  const entryForm = read('pages/todos/MakeGiven.tsx');
  // The form is the form alone, and it says when it is over, both ways; nothing is sent with a null due time.
  assert.doesNotMatch(entryForm, />补录一件<\/button>/);
  assert.equal((entryForm.match(/onDone\(\);/g) ?? []).length, 2);
  assert.match(entryForm, /act\('\/api\/todos', givenEntry\(\{ assignee, title, due \}\)\)/);
  // A second submit while the first is on its way makes nothing (found in review), and a due time in the past is taken:
  // a piece entered after the fact is often already due.
  assert.match(entryForm, /if \(inFlight\.current\) return;\s*inFlight\.current = true;/);
  assert.doesNotMatch(entryForm, /min=\{/);
  // What the other side says of work given out reaches the page with the rest of the stream.
  assert.match(source, /const EVENTS = \['todo\.new', 'todo\.due', 'todo\.changed', 'todo\.evidence', STREAM_OPENED\];/);
  assert.doesNotMatch(source, /按状态筛选/);
  assert.doesNotMatch(source, /snoozed=1/);
});

test('the detail of a to-do is a sheet over the two columns, and the focus comes back to the row of that to-do', () => {
  const source = page();
  assert.match(source, /<Dialog label="待办详情" labelShown side onClose=\{close\} closeTo=\{backTo\}>/);
  assert.match(source, /<TodoDetailPanel id=\{selected\} todos=\{openTodos\} seen=\{seen\} onSelect=\{setSelected\} onRetry=\{\(\) => setSeen\(\(count\) => count \+ 1\)\} act=\{act\} \/>/);
  // The sheet has the heading and the way out; the detail brings neither a heading of its own nor a second way out.
  const detail = read('pages/todos/TodoDetail.tsx');
  assert.doesNotMatch(detail, /关闭/);
  // Trying again reads the to-do again, instead of closing the sheet, with the focus kept inside the sheet.
  assert.match(detail, /onRetry=\{\(\) => after\(onRetry\)\(\)\}/);
  // The row hands over the button that was pressed, and the page keeps it with the number of the to-do it opened.
  assert.match(read('pages/todos/TodoRow.tsx'), /onClick=\{\(event\) => onSelect\(event\.currentTarget\)\}/);
  assert.match(source, /opener\.current = \{ id, element \};/);
  // As the sheet closes, that button is used only if it is still in the page and opened the to-do shown; else the
  // to-do's own row wherever it stands now (it may have moved to the other column); else the first column.
  const close = part('const close = () => {', 'const openTodos');
  assert.match(close, /mine\.id === id && mine\.element\.isConnected/);
  assert.match(close, /a\[href="\/todos#\$\{id\}"\]/);
  assert.match(close, /querySelector<HTMLElement>\('\[data-stays\]'\)/);
});

test('an act pressed in a row hands the focus to its column first, so that it does not fall to the page when the row is rebuilt or gone', () => {
  const row = read('pages/todos/TodoRow.tsx');
  assert.match(row, /const hand = \(event: MouseEvent<HTMLButtonElement>\) => event\.currentTarget\.closest<HTMLElement>\('\[data-stays\]'\)\?\.focus\(\{ preventScroll: true \}\);/);
  // No act of a row is asked without the focus being handed over: "是", "完成", 重开, 撤销, the three postponements
  // and the five reasons go through `go`; the chosen time hands it over itself.
  assert.doesNotMatch(row, /onClick=\{\(\) => void act\(/);
  assert.equal((row.match(/onClick=\{go\(act, /g) ?? []).length, 6);
  assert.equal((row.match(/hand\(event\);/g) ?? []).length, 2);
  // The column and the folded list are what takes it: focusable, with no ring of their own.
  const source = page();
  assert.match(source, /<section aria-label=\{title\} data-stays tabIndex=\{-1\} className="@container min-w-0 outline-none">/);
  assert.match(source, /<div data-stays tabIndex=\{-1\} className="mt-4 outline-none">/);
});

test('inside the sheet an act hands the focus to the content of the sheet first, so that it does not fall behind the sheet', () => {
  const detail = read('pages/todos/TodoDetail.tsx');
  // The frame of the content takes the focus (three ways out of the panel, all in it), with no ring of its own.
  assert.match(detail, /const FRAME = \{ tabIndex: -1, className: 'flex flex-col gap-4 p-4 outline-none' \} as const;/);
  assert.equal((detail.match(/<div ref=\{root\} \{\.\.\.FRAME\}>/g) ?? []).length, 3);
  assert.doesNotMatch(detail, /onClick=\{\(\) => void (act|save|merge)\(/);
  assert.match(detail, /onSubmit=\{\(event\) => \{\s*event\.preventDefault\(\);\s*after\(save\)\(\);/);
});

test('a to-do row puts its actions beside the words only when the row itself is wide enough', () => {
  const source = read('pages/todos/TodoRow.tsx');
  // By the width of the row, not of the window: a column of the page is narrow on a wide screen.
  assert.match(source, /className="flex flex-col gap-3 @2xl:flex-row @2xl:items-start @2xl:justify-between"/);
  assert.match(source, /className="flex shrink-0 flex-wrap justify-start gap-2 @2xl:justify-end"/);
  const pageSource = page();
  // Written once, on the column every list of open to-dos is drawn through; each column is what its rows measure themselves by.
  assert.equal((pageSource.match(/className="@container min-w-0 outline-none"/g) ?? []).length, 1);
});

test('a postponed to-do says when it comes back, in the same words on the home page as on the page of to-dos', () => {
  for (const one of ['pages/todos/TodoRow.tsx', 'pages/board/DueRow.tsx']) assert.match(read(one), /postponedWords\(todo, now\) \|\| STATUS_WORDS\[todo\.status\]/, one);
});

test('the finished, cancelled and expired to-dos are folded under the two columns, and read only once asked for', () => {
  const source = page();
  assert.match(source, /aria-expanded=\{closedShown\}/);
  assert.match(source, /status=closed/);
  assert.match(source, /\{closedShown \? <ClosedList /);
});

test('the folded list does not say there are none when its reading failed', () => {
  const list = part('function ClosedList(', 'export function TodosPage()');
  // A first page that did not come is the error alone, as the open columns have it; rows of the time before are said to be old.
  assert.match(list, /failure=\{failedListFailure\(\{ data: pager\.items, failure: pager\.failure \}\)\}/);
  assert.match(list, /pager\.failure !== null && pager\.items\.length === 0 \? null : pager\.items\.length === 0 \?/);
});

test('the folded list puts its way of being read again into the hands of the page while it is on the page', () => {
  const list = part('function ClosedList(', 'export function TodosPage()');
  assert.match(list, /register\(\(\) => pager\.reload\(\)\);\s*return \(\) => register\(\(\) => \{\}\);/);
});

test('a to-do named in the address is opened, wherever it is in the lists', () => {
  assert.match(page(), /if \(location\.hash !== '' && Number\.isInteger\(named\) && named > 0\) setSelected\(named\);/);
});

test('the open to-dos, the figures and the finished ones are read again together when the stream speaks and when the minute is up', () => {
  const body = part('export function TodosPage() {', '\u0000');
  const again = body.match(/(?:useRefreshOn|useMinuteRefresh)\([\s\S]*?\n  \}\);/g) ?? [];
  assert.equal(again.length, 2);
  for (const one of again) assert.match(one, /setSeen\(\(count\) => count \+ 1\)/);
  const reload = body.slice(body.indexOf('const reload = useCallback('), body.indexOf('useRefreshOn('));
  for (const one of ['open.reload()', 'overview.reload()', 'closedReload.current']) assert.match(reload, new RegExp(one.replace('.', '\\.')));
});

test('a failed read is said once for the two columns, with the way to try again, even while the old rows stay on screen', () => {
  const body = part('export function TodosPage() {', '\u0000');
  assert.match(body, /\{open\.failed \? \(/);
  assert.match(body, /onRetry=\{open\.reload\}/);
  // Rows of the time before that stay on screen are said to be old; the function is measured in todos.test.js.
  assert.match(body, /failure=\{failedListFailure\(open\)\}/);
  assert.equal((body.match(/<BlockError/g) ?? []).length, 1, 'once for the page, not once in each column');
});

test('the two first columns stand side by side from a laptop window in, and one above the other under that; work given out stands under both there and beside them from a wide screen in', () => {
  assert.match(page(), /className="grid grid-cols-1 items-start gap-4 @4xl:grid-cols-2 @6xl:grid-cols-3"/);
  assert.match(page(), /<div className="min-w-0 @4xl:col-span-2 @6xl:col-span-1">\s*<Column\s+title="我派出去的"/);
});

test('a row says whom work was given to and when the other side said it is done, and its finishing button is called closing the loop there', () => {
  const row = read('pages/todos/TodoRow.tsx');
  assert.match(row, /\{isGiven\(todo\) \? <span className="text-xs text-ink">\{givenWords\(todo\)\}<\/span> : null\}/);
  assert.match(row, /\{evidenceWords\(todo\) !== '' \? <span className="text-xs text-data">\{evidenceWords\(todo\)\}<\/span> : null\}/);
  // The same act as before, with the focus handed over; only what it is called changes.
  assert.match(row, /onClick=\{go\(act, `\/api\/todos\/\$\{todo\.id\}\/done`\)\}>\s*\{finishWords\(todo\)\}/);
});

test('the detail of work given out says whom it was given to and shows the other side’s word with a way into the conversation; merging offers only to-dos of the same kind', () => {
  const detail = read('pages/todos/TodoDetail.tsx');
  assert.match(detail, /\{isGiven\(detail\) \? <p className="text-sm text-ink">\{givenWords\(detail\)\}<\/p> : null\}/);
  assert.match(detail, /\{evidenceWords\(detail\) !== '' \? <p className="text-sm text-data">\{evidenceWords\(detail\)\}<\/p> : null\}/);
  assert.match(detail, /onClick=\{after\(\(\) => act\(`\/api\/todos\/\$\{detail\.id\}\/done`\)\)\}>\s*\{finishWords\(detail\)\}/);
  // The other side's word is a line of its own, with the conversation it was said in as a link.
  assert.match(detail, /\{event\.reason\}\s*<Link to=\{`\/c\/\$\{event\.message\.conversationId\}`\} className="ml-2 underline underline-offset-4">/);
  assert.match(detail, /\{event\.message\.text\}/);
  // The same person only, as the workbench itself refuses any other merge; and each choice says whom it was given to.
  assert.match(detail, /const others = mergeChoices\(detail, todos\);/);
  assert.match(detail, /\{mergeLabel\(one\)\}/);
});

test('the choice of a merge does not outlive its merge or the to-do chosen, and is never wider than the sheet', () => {
  const detail = read('pages/todos/TodoDetail.tsx');
  assert.match(detail, /if \(outcome\.ok\) \{\s*setInto\(''\);\s*onSelect\(Number\(into\)\);\s*\}/);
  assert.match(detail, /disabled=\{into === '' \|\| chosen === undefined\}/);
  assert.match(detail, /aria-label="并进另一条"[\s\S]*?className="h-11 w-full min-w-0 rounded-control/);
});

test('every row has a link of its own name into its to-do', () => {
  assert.match(read('pages/todos/TodoRow.tsx'), /待办详情：\{todo\.title\}/);
});

test('a focus that loses its row to a reading of the lists goes to the column, not to the page', () => {
  // A to-do finished in the sheet, and the sheet closed before the lists were read again: the focus came back to the
  // row, and the reading takes the row away (seen in the browser on 2026-12-17: the focus fell to the body).
  const source = page();
  assert.match(source, /if \(back\.current !== null && !back\.current\.isConnected && document\.activeElement === document\.body\) \{/);
  assert.match(source, /document\.querySelector<HTMLElement>\('\[data-stays\]'\)\?\.focus\(\{ preventScroll: true \}\);\s*back\.current = null;/);
  // It runs as the open to-dos land, and it remembers the element as the sheet closes.
  assert.match(source, /\}, \[open\.data\]\);/);
  assert.match(source, /back\.current = backTo\.current;\s*setSelected\(null\);/);
});
