// start, stop and uninstall through powershell.exe in a fixture root. The workbench is a real stand-in process that
// the installer finds and ends as it would the real one; the health answer and the tasks are the test's own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import path from 'node:path';
import { SUFFIX, alive, book, bookFile, collectorStandIn, end, makeRoot, notes, put, putNode, runSetup, settled, tasksOf, text, workbenchStandIn } from './helpers.js';
import { freePort, healthOn, withPassphrase } from './stage.js';

const at = (root, relative) => path.join(root, ...relative.split('/'));
const said = (answer) => answer.stdout.split(/\r?\n/u).filter((line) => line.startsWith('[gzt] ')).map((line) => line.slice('[gzt] '.length));
const run = (root, ...args) => runSetup(root, [...args, '-TaskSuffix', SUFFIX], { timeout: 180000 });
const WORKBENCH = `GztWorkbench${SUFFIX}`;
const COLLECTOR = `GztWecomArchive${SUFFIX}`;

test('start fails before the passphrase is set, and after it starts the workbench, looks at the health answer and opens the browser', { timeout: 600000 }, async (t) => {
  const root = makeRoot('start');
  putNode(root);
  const early = await run(root, '-Step', 'start');
  assert.equal(early.status, 1);
  assert.equal(early.result.message, '还没有设置登录口令，工作台启动了也登不进去。先运行 -Step signin。');
  assert.deepEqual(notes(root, 'ensure'), [], 'nothing was started');

  withPassphrase(root);
  const port = await freePort();
  const health = await healthOn(port);
  t.after(() => health.close());
  put(at(root, 'config/app.json'), JSON.stringify({ port }));
  // After a stop the task is disabled: starting by hand enables it again.
  book(root, { tasks: { [WORKBENCH]: 'Disabled' } });
  const answer = await run(root, '-Step', 'start');
  assert.deepEqual(answer.result, { step: 'start', status: 'ok', message: `工作台在运行，浏览器打开的是 http://127.0.0.1:${port}/ 。`, next: 'mail' }, answer.stdout);
  assert.equal(answer.status, 0);
  assert.equal(tasksOf(root)[WORKBENCH], 'Ready', 'the task that was disabled is enabled');
  assert.ok(said(answer).includes(`计划任务 ${WORKBENCH} 原来是停用的，现在启用了。`));
  assert.equal(notes(root, 'ensure').length, 1, 'the watchdog was asked to start it');
  assert.equal(text(at(root, '.gzt-setup/stub-browser.log')), `http://127.0.0.1:${port}/\n`, 'the browser was opened on the workbench, on the address of this machine only');
  assert.equal(JSON.parse(text(at(root, '.gzt-setup/state.json'))).steps.start.status, 'ok');
});

test('start fails with what the watchdog wrote last, and where the watchdog says it started but nothing answers', { timeout: 600000 }, async (t) => {
  const root = makeRoot('start-fail');
  putNode(root);
  withPassphrase(root);
  const failing = await runSetup(root, ['-Step', 'start', '-TaskSuffix', SUFFIX], { env: { GZT_STUB_FAIL: 'ensure' } });
  assert.equal(failing.status, 1);
  // What the watchdog wrote last, its own timestamp included.
  assert.match(failing.result.message, /^工作台没有启动。看护脚本最后写的是：\d{4}-\d\d-\d\dT[0-9:+]+ port 17800 is owned by 'stand-in\.exe' \(pid 4242\), not by gzt: leaving it alone$/u);
  assert.equal(text(at(root, '.gzt-setup/stub-browser.log')), undefined, 'no browser was opened');
  // The watchdog says it started (its stand-in answers 0), and the health answer does not come.
  const port = await freePort();
  put(at(root, 'config/app.json'), JSON.stringify({ port }));
  const silent = await run(root, '-Step', 'start');
  assert.equal(silent.status, 1);
  assert.equal(silent.result.message, `看护脚本说启动了，但 http://127.0.0.1:${port}/api/health 没有应答。看一下 logs\\app.log。`);
  // Where there is no watchdog to ask, that is said too.
  renameSync(at(root, 'scripts/ensure.ps1'), at(root, 'scripts/ensure-moved.ps1'));
  const missing = await run(root, '-Step', 'start');
  assert.equal(missing.status, 1);
  assert.match(missing.result.message, /^工作台没有启动。看护脚本最后写的是：\d{4}-\d\d-\d\dT[0-9:+]+ port 17800 is owned by 'stand-in\.exe' \(pid 4242\), not by gzt: leaving it alone$/u);
  assert.equal(missing.stderr, '');
});

test('stop disables both tasks and ends the workbench and the collector of this root, and nothing else', { timeout: 600000 }, async (t) => {
  const root = makeRoot('stop');
  putNode(root);
  book(root, { tasks: { [WORKBENCH]: 'Ready', [COLLECTOR]: 'Ready' } });
  const workbench = workbenchStandIn(root);
  const collector = collectorStandIn(root);
  // A workbench of another root, which must be left running.
  const other = makeRoot('stop-other-root');
  const elsewhere = workbenchStandIn(other);
  t.after(() => end(workbench, collector, elsewhere));
  await settled();

  const answer = await run(root, '-Step', 'stop');
  assert.deepEqual(answer.result, { step: 'stop', status: 'ok', message: '工作台已经停下，两个计划任务也停用了，不会再自己启动。要再用，运行 -Step start。', next: '' }, answer.stdout);
  assert.deepEqual(tasksOf(root), { [WORKBENCH]: 'Disabled', [COLLECTOR]: 'Disabled' });
  assert.deepEqual(said(answer).filter((line) => line.startsWith('计划任务 ') && line.includes('停用了')), [`计划任务 ${WORKBENCH} 停用了。`, `计划任务 ${COLLECTOR} 停用了。`]);
  assert.notEqual(workbench.exitCode, null, 'the workbench of this root was ended');
  assert.notEqual(collector.exitCode, null, 'and its collector');
  assert.equal(elsewhere.exitCode, null, 'the workbench of another root was left alone');
  // With nothing registered and nothing running it is simply done, and the sentence says no task was disabled.
  book(root, { tasks: {} });
  const again = await run(root, '-Step', 'stop');
  assert.deepEqual(again.result, { step: 'stop', status: 'ok', message: '工作台已经停下，不会再自己启动（这个安装根没有登记过计划任务）。要再用，运行 -Step start。', next: '' }, again.stdout);
});

test('uninstall takes both tasks away through their own scripts and ends what runs; nothing else is touched', { timeout: 600000 }, async (t) => {
  const root = makeRoot('uninstall');
  book(root, { tasks: { [WORKBENCH]: 'Ready', [COLLECTOR]: 'Ready' } });
  const workbench = workbenchStandIn(root);
  t.after(() => end(workbench));
  await settled();
  const answer = await run(root, '-Step', 'uninstall');
  assert.deepEqual(answer.result, { step: 'uninstall', status: 'ok', message: '两个计划任务撤掉了，工作台和采集器也停了。程序和数据都还在安装目录里；要清掉，把 docs\\privacy.md 表里的目录移进回收站。', next: '' }, answer.stdout);
  assert.deepEqual(notes(root, 'register-tasks').map((one) => one.parameters), [{ Action: 'uninstall', TaskName: WORKBENCH }]);
  assert.deepEqual(notes(root, 'wecom-register-task').map((one) => one.parameters), [{ Action: 'uninstall', TaskName: COLLECTOR }]);
  assert.deepEqual(tasksOf(root), {});
  assert.notEqual(workbench.exitCode, null);
  // The program and the data are still there.
  for (const file of ['package.json', 'installer/setup.ps1', 'scripts/ensure.ps1', 'config/app.example.json', 'collectors/wecom/register-task.ps1']) assert.equal(text(at(root, file)) !== undefined, true, `${file} is gone`);
  // Where a task cannot be taken away, that is said.
  book(root, { tasks: { [WORKBENCH]: 'Ready' } });
  const failing = await runSetup(root, ['-Step', 'uninstall', '-TaskSuffix', SUFFIX], { env: { GZT_STUB_FAIL: 'register-tasks' } });
  assert.equal(failing.status, 1);
  assert.equal(failing.result.message, `撤掉计划任务 ${WORKBENCH} 时出错了：the stand-in of register-tasks was asked to fail`);
  // Where no task was ever registered, the sentence does not say two were taken away.
  book(root, { tasks: {} });
  const none = await run(root, '-Step', 'uninstall');
  assert.deepEqual(none.result, { step: 'uninstall', status: 'ok', message: '工作台和采集器停了。这个安装根没有登记过计划任务。程序和数据都还在安装目录里；要清掉，把 docs\\privacy.md 表里的目录移进回收站。', next: '' }, none.stdout);
});
