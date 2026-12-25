// The two steps in which a person types something of their own, through powershell.exe in a fixture root: signin and
// mail. The window is a real one (a stand-in of the workbench's command that stays open, as the real one does until a
// key is pressed); it is ended by each test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, renameSync } from 'node:fs';
import path from 'node:path';
import { SUFFIX, book, end, makeRoot, notes, powerShell, put, putNode, runSetup, settled, text, workbenchStandIn } from './helpers.js';
import { NO_DESKTOP, closeWindow, freePort, gone, healthOn, windowOf, withMailbox, withPassphrase, withoutPassphrase } from './stage.js';

const at = (root, relative) => path.join(root, ...relative.split('/'));
const stateOf = (root) => JSON.parse(text(at(root, '.gzt-setup/state.json')) ?? '{}');
const run = (root, ...args) => runSetup(root, [...args, '-TaskSuffix', SUFFIX], { timeout: 180000 });
/** The PATH of this process without the folders that hold a node.exe. */
const withoutNode = () => (process.env.PATH ?? '').split(';').filter((folder) => !existsSync(path.join(folder, 'node.exe'))).join(';');

/** Ends whatever window the root's state names, so that nothing a test opened is left on the desktop. */
async function closeOpenWindow(root) {
  const pid = windowOf(root);
  closeWindow(pid);
  if (pid !== undefined) await gone(pid);
}

test('signin: a window is opened once, -Done waits for it, and the fact ends the step', { timeout: 900000, skip: NO_DESKTOP }, async (t) => {
  const root = makeRoot('signin');
  putNode(root);
  t.after(() => closeOpenWindow(root));

  // No passphrase, no window: one is opened, and the person is told what to type in it.
  const first = await run(root, '-Step', 'signin');
  assert.equal(first.status, 2);
  assert.deepEqual(first.result, { step: 'signin', status: 'needs_user', message: '弹出了一个窗口。请在那个窗口里把登录口令输两遍；口令不要发到这里。输完以后告诉我。', next: '' });
  const window = windowOf(root);
  assert.ok(window, 'a window is open');
  assert.deepEqual(stateOf(root).steps.signin.status, 'needs_user');
  assert.equal(stateOf(root).window.step, 'signin');
  assert.equal(stateOf(root).window.pid, window);
  // It is a cmd.exe started with the workbench's own command, under a title of its own.
  const asked = powerShell(['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId = ${window}").CommandLine`], { timeout: 60000 });
  assert.ok(asked.stdout.includes(`call "${at(root, 'scripts/reset-password.cmd')}"`), asked.stdout);
  assert.ok(asked.stdout.includes('title "'), asked.stdout);
  // And nothing of it shows on the desktop of the machine the tests run on (the rehearsal hides it): a process with
  // no window has no main window handle.
  const shown = powerShell(['-NoProfile', '-Command', `(Get-Process -Id ${window}).MainWindowHandle`], { timeout: 60000 });
  assert.equal(shown.stdout.trim(), '0', 'the window of the rehearsal is not on the desktop');

  // Run again before the person is done: no second window.
  const again = await run(root, '-Step', 'signin');
  assert.equal(again.result.status, 'needs_user');
  assert.equal(again.result.message, '窗口还开着。请在那个窗口里把登录口令输两遍；口令不要发到这里。输完以后告诉我。');
  assert.equal(windowOf(root), window);

  // -Done while the window is open and the passphrase is not set: still waiting for the window.
  const waiting = await run(root, '-Step', 'signin', '-Done');
  assert.equal(waiting.status, 2);
  assert.equal(waiting.result.message, '还没有设置口令，那个窗口还开着。请在窗口里把口令输两遍，输完关掉窗口，再告诉我。');
  assert.equal(windowOf(root), window);

  // The window is gone and the passphrase is still not set: -Done opens a new one and says so.
  closeOpenWindow(root);
  const anew = await run(root, '-Step', 'signin', '-Done');
  assert.equal(anew.result.status, 'needs_user');
  assert.equal(anew.result.message, '上一次的窗口没有把口令设上，又弹出了一个新窗口。请在这个窗口里把口令输两遍；口令不要发到这里。输完以后告诉我。');
  const second = windowOf(root);
  assert.ok(second !== undefined && second !== window, 'another window is open');

  // The person has typed it (the window itself stays open until a key is pressed): -Done is ok.
  withPassphrase(root);
  const done = await run(root, '-Step', 'signin', '-Done');
  assert.equal(done.status, 0);
  assert.deepEqual(done.result, { step: 'signin', status: 'ok', message: '登录口令已经设置，那个窗口可以关了。', next: 'start' });
  assert.equal(stateOf(root).steps.signin.status, 'ok');
  assert.equal(stateOf(root).window, null, 'no window is waited for any more');

  // The fact holds: nothing is opened, with or without -Done.
  closeOpenWindow(root);
  const plain = await run(root, '-Step', 'signin');
  assert.equal(plain.result.status, 'ok');
  assert.equal(plain.result.message, '登录口令已经设置。');
  assert.equal((await run(root, '-Step', 'signin', '-Done')).result.status, 'ok');
  assert.equal(windowOf(root), undefined);
});

test('signin: a database that cannot be asked is a failure that repeats nothing of it; a database nobody set a passphrase in is no passphrase', { timeout: 600000, skip: NO_DESKTOP }, async (t) => {
  const root = makeRoot('signin-db');
  putNode(root);
  t.after(() => closeOpenWindow(root));
  put(at(root, 'data/gzt.db'), 'this is not a database: made-up-words-of-nobody');
  const broken = await run(root, '-Step', 'signin');
  assert.equal(broken.status, 1);
  assert.ok(broken.result.message.startsWith('读不到工作台的数据库：'), broken.result.message);
  assert.equal(broken.result.message.includes('made-up-words'), false);
  assert.equal(windowOf(root), undefined, 'no window for a database that cannot be asked');
  // The database as a start leaves it: no passphrase.
  renameSync(at(root, 'data/gzt.db'), at(root, 'data/gzt.db-moved'));
  withoutPassphrase(root);
  const empty = await run(root, '-Step', 'signin');
  assert.equal(empty.result.status, 'needs_user', empty.stdout);
});

test('signin without any Node to ask the database with fails and says which step comes first', { timeout: 300000 }, async () => {
  const root = makeRoot('signin-none');
  const answer = await runSetup(root, ['-Step', 'signin', '-TaskSuffix', SUFFIX], { env: { PATH: withoutNode() } });
  assert.equal(answer.result.status, 'fail');
  assert.equal(answer.result.message, '找不到 runtime\\node\\node.exe，安装脚本和工作台都要用它。先运行 -Step runtime。');
});

test('mail: the server is written first, a window is opened, and -Done ends by the fact', { timeout: 900000, skip: NO_DESKTOP }, async (t) => {
  const root = makeRoot('mail');
  putNode(root);
  t.after(() => closeOpenWindow(root));
  const first = await run(root, '-Step', 'mail', '-Server', 'imap.example.invalid');
  assert.equal(first.status, 2);
  assert.equal(first.result.message, '弹出了一个窗口。请在那个窗口里输入邮箱账号和邮箱的客户端专用字符串；这两样不要发到这里。输完以后告诉我。');
  // The settings were begun from the example, and the server is in them: the channel is still off and names no account.
  const settings = JSON.parse(text(at(root, 'config/app.json')));
  assert.deepEqual(settings, { ...JSON.parse(text('config/app.example.json')), mail: { ...JSON.parse(text('config/app.example.json')).mail, host: 'imap.example.invalid' } });
  const window = windowOf(root);
  assert.ok(window, 'a window is open');
  assert.equal(stateOf(root).window.step, 'mail');
  const asked = powerShell(['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId = ${window}").CommandLine`], { timeout: 60000 });
  assert.ok(asked.stdout.includes(`call "${at(root, 'scripts/set-mail.cmd')}"`), asked.stdout);
  // Run again: the same window, nothing more.
  const again = await run(root, '-Step', 'mail', '-Server', 'imap.example.invalid');
  assert.equal(again.result.status, 'needs_user');
  assert.equal(again.result.message, '窗口还开着。请在那个窗口里输入邮箱账号和邮箱的客户端专用字符串；这两样不要发到这里。输完以后告诉我。');
  assert.equal(windowOf(root), window);
  assert.equal((await run(root, '-Step', 'mail', '-Done')).result.message, '邮箱还没有接上，那个窗口还开着。请在窗口里输入账号和客户端专用字符串，输完关掉窗口，再告诉我。');
  closeOpenWindow(root);
  assert.equal((await run(root, '-Step', 'mail', '-Done')).result.message, '上一次的窗口没有把邮箱接上，又弹出了一个新窗口。请在这个窗口里输入账号和客户端专用字符串；这两样不要发到这里。输完以后告诉我。');

  // The person has typed it: the channel is on and names an account.
  put(at(root, 'config/app.json'), JSON.stringify({ ...settings, mail: { ...settings.mail, enabled: true, user: 'a.person@example.invalid' } }, null, 1));
  const done = await run(root, '-Step', 'mail', '-Done');
  assert.equal(done.status, 0, done.stdout);
  assert.deepEqual(done.result, { step: 'mail', status: 'ok', message: '邮箱已接上。工作台下一次启动时生效。', next: 'wecom' });
  assert.equal(done.stdout.includes('a.person'), false, 'the account is not said');
  assert.equal(done.stdout.includes('example.invalid'), false, 'nor the server');
  assert.equal(stateOf(root).window, null);
  // The fact holds: nothing is opened, and it is said that nothing is left to type.
  const plain = await run(root, '-Step', 'mail', '-Server', 'imap.example.invalid');
  assert.equal(plain.result.status, 'ok', plain.stdout);
  assert.equal(plain.result.message, '邮箱已经接上了，不用再输入。');
  // Without -Done the server is always wanted, the fact notwithstanding.
  const usage = await run(root, '-Step', 'mail');
  assert.equal(usage.status, 1);
  assert.equal(usage.result.message, '接邮箱要带上服务器地址：-Step mail -Server <地址>。');
});

test('mail -Done starts the workbench again when it runs, and says so when it cannot', { timeout: 600000 }, async (t) => {
  const root = makeRoot('mail-restart');
  putNode(root);
  const port = await freePort();
  const health = await healthOn(port);
  t.after(() => health.close());
  withMailbox(root, { port });
  const standIn = workbenchStandIn(root);
  t.after(() => end(standIn));
  await settled();
  const done = await run(root, '-Step', 'mail', '-Done');
  assert.deepEqual(done.result, { step: 'mail', status: 'ok', message: '邮箱已接上，工作台重新启动了。系统页的邮箱一路过几分钟会显示同步时间。', next: 'wecom' }, done.stdout);
  assert.notEqual(standIn.exitCode, null, 'the workbench that ran was ended');
  assert.equal(notes(root, 'ensure').length, 1, 'and the watchdog was asked to start it again');
  assert.deepEqual(health.asked, ['/api/health']);
  // Where the workbench cannot be started again, it is said that the mailbox is on all the same.
  await health.close();
  const second = workbenchStandIn(root);
  t.after(() => end(second));
  await settled();
  const failed = await run(root, '-Step', 'mail', '-Done');
  assert.equal(failed.status, 1);
  assert.equal(failed.result.message, `邮箱已接上，但工作台没有重新启动成功：看护脚本说启动了，但 http://127.0.0.1:${port}/api/health 没有应答。看一下 logs\\app.log。`);
});

test('mail leaves a config that is there as it is but for the server, and a file that cannot be read is refused', { timeout: 600000, skip: NO_DESKTOP }, async (t) => {
  const root = makeRoot('mail-kept');
  putNode(root);
  t.after(() => closeOpenWindow(root));
  const before = { port: 17809, mail: { enabled: false, host: '', user: 'a.person@example.invalid', folders: ['INBOX'] }, wecom: { enabled: true }, ai: { model: 'one-made-up' } };
  put(at(root, 'config/app.json'), JSON.stringify(before, null, 1));
  const answer = await run(root, '-Step', 'mail', '-Server', 'imap.example.invalid');
  assert.equal(answer.result.status, 'needs_user');
  assert.deepEqual(JSON.parse(text(at(root, 'config/app.json'))), { ...before, mail: { ...before.mail, host: 'imap.example.invalid' } });
  assert.equal(answer.stdout.includes('a.person'), false);
  assert.equal(answer.stdout.includes('one-made-up'), false);
  put(at(root, 'config/app.json'), '{ "mail": { broken');
  const broken = await run(root, '-Step', 'mail', '-Server', 'imap.example.invalid');
  assert.equal(broken.status, 1);
  assert.ok(broken.result.message.startsWith('邮箱服务器没有写进 config\\app.json：the file is not valid JSON (line 1, column'), broken.result.message);
  assert.equal(text(at(root, 'config/app.json')), '{ "mail": { broken');
});
