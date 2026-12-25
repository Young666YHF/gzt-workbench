import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// These are wiring contracts for the page changes that have no browser walk-through while the development
// instance is stopped. The words and calculations themselves are exercised in the other web test files.
const read = (path) => readFileSync(new URL(`../../web/src/${path}`, import.meta.url), 'utf8');

test('trying a rule has the same error path as the other rule acts, and the same length limit as the address', () => {
  const source = read('pages/system/RulesSection.tsx');
  const start = source.indexOf('const trySentence = async () => {');
  const body = source.slice(start, source.indexOf('\n  return (', start));
  assert.notEqual(start, -1);
  assert.match(body, /setRefusal\(outcome\.ok \? null : refusalWords\(outcome\.error\)/);
  assert.match(source, /void trySentence\(\)/);
  assert.match(source, /maxLength=\{5000\}/);
});

test('a read response can land only if it is still the newest read', () => {
  // Every block's reads go through this one (the home page's two lists, the page of to-dos, the rest of the pages).
  const source = read('lib/useApi.ts');
  const start = source.indexOf('function useRead<T>(');
  const body = source.slice(start, source.indexOf('export function useApi', start));
  assert.notEqual(start, -1);
  assert.match(body, /if \(id === latest\.current\) setState\(/, 'a late answer may not write');
  assert.match(body, /if \(id !== latest\.current \|\| quietOn\(err, refresh\)\) return;/, 'nor a late failure, and a session that ended is the sign-in page\'s business');
  assert.match(body, /\}, \[path, read, refresh\]\);/, 'a read of another path is another read');
  assert.match(body, /return \(\) => \{\s*latest\.current \+= 1;/, 'and one on its way when the block goes is forgotten');
  // The two ways of reading differ in nothing but what they ask for.
  assert.match(source, /return useRead<T>\(path, apiGet\);/);
  assert.match(source, /return useRead<T\[\]>\(path, wholeOf\);/);
});

test('a rule refusal whose words claim a refresh reloads the rules too', () => {
  const source = read('pages/system/RulesSection.tsx');
  assert.match(source, /if \(outcome\.ok \|\| refusalNeedsReload\(outcome\.error\)\) rules\.reload\(\)/);
});

test('the scope page sends the delta it computed, not its stale whole list', () => {
  assert.match(read('pages/system/ScopeSection.tsx'), /change\.run\('PATCH', '\/api\/system\/todo', scopeChange\(settings\.data\?\.excluded \?\? \[\], chosen\)\)/);
});

test('a failed read of the home page says so and offers a retry even while the old rows stay on screen', () => {
  const today = read('pages/BoardPage.tsx');
  assert.match(today, /\{read\.failed \? <BlockError/);
  assert.match(today, /\{overview\.failed \? <BlockError/);
  // Rows of the time before that stay on screen are said to be old, and the way on says what else is not listed here.
  assert.match(today, /failure=\{failedListFailure\(read\)\}/);
  assert.match(today, /没写截止时间和七天以后才到期的/);
});

test('the home page lists what is due by the end of today and in the week after, whole, and reads both again with its figures', () => {
  const today = read('pages/BoardPage.tsx');
  assert.match(today, /useWholeList<Todo>\('\/api\/todos\?due=today'\)/);
  assert.match(today, /useWholeList<Todo>\('\/api\/todos\?due=week'\)/);
  // Not the first three any more: everything there is, over as many pages as it takes.
  assert.doesNotMatch(today, /limit=3/);
  assert.equal((today.match(/<DueList /g) ?? []).length, 2, 'a list for each window');
  // Read again together with the figures, when the stream speaks and when the minute is up: the rows under a figure
  // must never be those of another minute than the figure.
  const start = today.indexOf('function ToDo() {');
  const body = today.slice(start, today.indexOf('function Channels(', start));
  const again = body.match(/(?:useRefreshOn|useMinuteRefresh)\([\s\S]*?\n  \}\);/g) ?? [];
  assert.equal(again.length, 2);
  for (const one of again) for (const name of ['overview', 'today', 'week']) assert.match(one, new RegExp(`${name}\\.reload\\(\\)`), name);
  // A row says when the to-do is due and in what state it is, and is the way into its detail. The row is a thing of its own since 2026-12-22 (it can be finished or put off where it stands).
  const row = read('pages/board/DueRow.tsx');
  assert.match(row, /<DueLine todo=\{todo\} now=\{now\} \/>/);
  assert.match(row, /postponedWords\(todo, now\) \|\| STATUS_WORDS\[todo\.status\]/);
  assert.match(row, /to=\{`\/todos#\$\{todo\.id\}`\}/);
  assert.match(today, /<DueRow key=\{todo\.id\} /, 'and the two lists are made of these rows');
});

test('a refusal that says the list was updated really reads the list again', () => {
  const source = read('pages/todos/TodosPage.tsx');
  assert.match(source, /if \(said !== null\) \{\s*reload\(\);\s*setSeen/);
});

test('to-do pages and the navigation count follow the clock, not only the stream of events', () => {
  assert.match(read('pages/todos/TodosPage.tsx'), /useMinuteRefresh\(\(\) =>/);
  assert.match(read('pages/BoardPage.tsx'), /useMinuteRefresh\(\(\) =>/);
  assert.match(read('lib/TodoCountProvider.tsx'), /useMinuteRefresh\(reload\)/);
  assert.match(read('lib/useApi.ts'), /setInterval\(\(\) => latest\.current\(\), MINUTE\)/);
});

test('the columns of the to-dos page have explicit shrinkable columns on a phone', () => {
  const source = read('pages/todos/TodosPage.tsx');
  // Without grid-cols-1 the base auto track grows to the rows' min-content width (measured 644 px in a 375 px window).
  // One column on a phone, two from @4xl, three from @6xl (the third is work given out, 2026-12-19).
  assert.match(source, /className="grid grid-cols-1 items-start gap-4 @4xl:grid-cols-2 @6xl:grid-cols-3"/);
  assert.match(source, /className="@container min-w-0 outline-none"/);
});
