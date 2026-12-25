import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The wiring of work given out (2026-12-19) on the pages it touches besides the page of to-dos: the home page, the
// notice of the shell, and the system page. The words are measured in todos.test.js; the counting apart is measured
// in read-todos.test.js; and the behaviour was walked through in a real browser before the change was deployed.
const read = (path) => readFileSync(new URL(`../../web/src/${path}`, import.meta.url), 'utf8');

test('the home page says in one line how much work given out is not closed, with the way to its list, and only when there is some', () => {
  const source = read('pages/BoardPage.tsx');
  assert.match(source, /\{counts !== undefined && givenLine\(counts\) !== '' \? \(/);
  assert.match(source, /<Link to="\/todos" className=\{sentenceLink\}>\{givenLine\(counts\)\}<\/Link>/);
});

test('what the stream says of a reminder shows its own words where it has some, and the other side’s word that work is done is said to the owner', () => {
  const source = read('lib/TodoCountProvider.tsx');
  assert.match(source, /const own = \(said\.text \?\? ''\) !== '' \? String\(said\.text\) : '有一条待办到点了，去看看。';/);
  assert.match(source, /useEvent\('todo\.evidence',/);
  // Who, of what and what was said: the words are measured in todos.test.js.
  assert.match(source, /useEvent\('todo\.evidence', \(data\) => \{\s*reload\(\);\s*const said = data as \{ title\?: string; assignee\?: string; reason\?: string \};\s*show\(evidenceNotice\(said\)\);\s*\}\);/);
  assert.match(source, /import \{ evidenceNotice, nextNotice, type TodoOverview \} from '\.\/todos\.ts';/);
  // Both notices go by themselves, and a new one stays as long as the old one would have.
  // A notice that carries words is not pushed aside by the fixed sentence (the rule itself is measured in todos.test.js).
  assert.match(source, /const next = nextNotice\(shown\.current, words\);\s*if \(next === shown\.current\) return;/);
  assert.match(source, /timer\.current = setTimeout\(\(\) => \{\s*shown\.current = null;\s*setNotice\(null\);\s*\}, 12000\);/);
});

test('the form that enters work given out by hand says what it does not bring: no conversation, so no word of the other side is listened for', () => {
  assert.match(read('pages/todos/MakeGiven.tsx'), /补录的活不挂在会话上，对方在聊天里说完成不会提示；到期照常提醒。/);
});

test('the system page says who the model is told the recipient is, asks plainly for the job description, and keeps the record of what was judged somebody else’s', () => {
  const source = read('pages/system/AiSection.tsx');
  // Nothing is said of the recipient until the settings are read, and a reading that failed is said to have failed (found in review: 「未记录」 was shown meanwhile).
  assert.match(source, /whoWords\(settings\.data\.who\)/);
  assert.match(source, /settings\.failed \? \(\s*<BlockError failure=\{settings\.failure \?\? NOT_READ_SETTINGS\} onRetry=\{settings\.reload\} \/>\s*\)/);
  assert.match(source, /你的岗位说明/);
  // The name of the conversation a message is in is sent too, and the page says so.
  assert.match(source, /所在会话的名字/);
  assert.match(source, /useApi<OthersPage>\('\/api\/system\/todo-others'\)/);
  assert.match(source, /被判为别人的事/);
  // What the record holds is the model's own words of the message and whom it gave the task to, never a to-do.
  assert.match(source, /judgedWords\(one\)/);
});
