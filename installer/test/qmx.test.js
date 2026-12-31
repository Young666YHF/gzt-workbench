// -Step qmx (local-DB read-only QMX collector) through powershell.exe in a fixture root.
// Runs against stand-ins for collectors\qmx\archiver\sync.py and register-task.ps1; never touches any client process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { SUFFIX, alive, book, end, notes, put, runSetup, settled, tasksOf, text, workbenchStandIn } from './helpers.js';
import { QMX_REASONS, QMX_TASKS, at, freePort, healthOn, qmxCollectorStandIn, qmxRoot, shortQmxWait, withPassphrase, writeQmxNote } from './stage.js';

const run = (root, ...args) => runSetup(root, [...args, '-TaskSuffix', SUFFIX], { timeout: 180000 });
const said = (answer) => answer.stdout.split(/\r?\n/u).filter((line) => line.startsWith('[gzt] ')).map((line) => line.slice('[gzt] '.length));
const WORKBENCH = `GztWorkbench${SUFFIX}`;
const WECOM = `GztWecomArchive${SUFFIX}`;
const [ARCHIVE_TASK, WATCHDOG_TASK] = QMX_TASKS;
const CLIENT_NAME = '\u91cf\u5b50\u5bc6\u4fe1.exe';
const TAKEN_AWAY = ' 量子密信采集器的计划任务没有留下，已经撤掉。';
const OK_NEXT = '量子密信这一路接上了：采集器采到了，通道已经打开。工作台启动以后，这一路开始同步。';
const STOP_OK = '工作台已经停下，两个计划任务也停用了，不会再自己启动。要再用，运行 -Step start。';
const STOP_QMX = '量子密信的归档任务也停用了，量子密信客户端照常用不受影响。要连它一起再用，运行 -Step start -WithQmx。';
const UNINSTALL_OK = '两个计划任务撤掉了，工作台和采集器也停了。程序和数据都还在安装目录里；要清掉，把 docs\\privacy.md 表里的目录移进回收站。';
const settingsOf = (root) => JSON.parse(text(at(root, 'config/app.json')) ?? '{}');

function ready(name, { collector = { state: 'ok', reason: '' }, tasks, settings } = {}) {
  const root = qmxRoot(name, collector);
  if (settings !== undefined) put(at(root, 'config/app.json'), `${JSON.stringify({ port: 17800, ...settings }, null, 1)}\n`);
  const standIn = at(root, '.gzt-setup/qmx-collector-stand-in.cjs');
  const write = (more = {}) => book(root, {
    qmxCollector: collector,
    collectorStub: standIn,
    ...(tasks === undefined ? {} : { tasks }),
    ...more,
  });
  write();
  return { root, rebook: (more) => write(more) };
}

function wholesome(answer, name) {
  assert.equal(answer.stderr, '', `${name}: stderr not empty:\n${answer.stderr}`);
  assert.ok(answer.stdout.trimEnd().endsWith(`gzt-result: ${JSON.stringify(answer.result)}`), `${name}: result is not last\n${answer.stdout}`);
  return answer;
}

test('qmx: registers single GztQmxArchive task, removes legacy watchdog, runs local-DB collector once, logs output privately, and enables channel', { timeout: 600000 }, async () => {
  const { root } = ready('qmx-ok', { tasks: { [WATCHDOG_TASK]: 'Ready' } });
  const answer = wholesome(await run(root, '-Step', 'qmx'), 'first');
  assert.equal(answer.status, 0, answer.stdout);
  assert.deepEqual(answer.result, { step: 'qmx', status: 'ok', message: OK_NEXT, next: 'autostart' }, answer.stdout);
  assert.deepEqual(tasksOf(root), { [ARCHIVE_TASK]: 'Ready' }, 'only GztQmxArchive remains and legacy watchdog is removed');
  assert.deepEqual(notes(root, 'qmx-register-task').map((o) => o.parameters), [
    { Action: 'install', PythonW: at(root, 'runtime/python/pythonw.exe'), Root: root, TaskSuffix: SUFFIX },
  ]);
  assert.deepEqual(notes(root, 'qmx-collector')[0].parameters.argv, [at(root, 'collectors/qmx/archiver/sync.py'), '--verbose']);
  // Output goes into .gzt-setup\qmx-run.log and never leaks to stdout
  const log = text(at(root, '.gzt-setup/qmx-run.log'));
  assert.ok(log.includes('QMX-LOG-MARKER') && log.includes('QMX-STDERR-MARKER'));
  assert.equal(answer.stdout.includes('QMX-LOG-MARKER'), false);
  assert.equal(answer.stdout.includes('QMX-STDERR-MARKER'), false);
  assert.deepEqual(settingsOf(root), { qmx: { enabled: true } });
  assert.equal(JSON.parse(text(at(root, '.gzt-setup/state.json'))).steps.qmx.status, 'ok');
});

test('qmx -Done restarts running workbench when collector succeeds', { timeout: 600000 }, async (t) => {
  const port = await freePort();
  const health = await healthOn(port);
  t.after(() => health.close());
  const { root } = ready('qmx-restart', { settings: { port, qmx: { enabled: false } } });
  const standIn = workbenchStandIn(root);
  t.after(() => end(standIn));
  await settled();
  const answer = wholesome(await run(root, '-Step', 'qmx', '-Done'), 'restart');
  assert.deepEqual(answer.result, { step: 'qmx', status: 'ok', message: '量子密信这一路接上了：采集器采到了，通道已经打开。工作台已经重新启动。', next: 'autostart' }, answer.stdout);
  assert.notEqual(standIn.exitCode, null);
  assert.equal(notes(root, 'ensure').length, 1);
  assert.deepEqual(settingsOf(root), { port, qmx: { enabled: true } });
});

test('qmx -ClientExe passes optional client exe path to sync.py and rejects missing paths', { timeout: 600000 }, async () => {
  const { root } = ready('qmx-client-exe');
  const exe = at(root, 'apps', 'chat', CLIENT_NAME);
  put(exe, 'stand-in\n');
  const ok = wholesome(await run(root, '-Step', 'qmx', '-ClientExe', at(root, 'apps', 'chat')), 'folder');
  assert.equal(ok.status, 0, ok.stdout);
  assert.deepEqual(notes(root, 'qmx-collector')[0].parameters.argv, [at(root, 'collectors/qmx/archiver/sync.py'), '--verbose', '--client-exe', exe]);

  const missing = ready('qmx-client-missing');
  const bad = wholesome(await run(missing.root, '-Step', 'qmx', '-ClientExe', at(missing.root, 'nope', 'chat.exe')), 'missing');
  assert.equal(bad.status, 1);
  assert.equal(bad.result.message, `-ClientExe 指的位置没有量子密信的程序文件：${at(missing.root, 'nope', 'chat.exe')}`);
  assert.deepEqual(tasksOf(missing.root), {});
});

test('qmx: no_account asks user to log in and keeps task; unsupported_version, error, missing/stale/future note and timeout fail and remove newly registered task', { timeout: 900000 }, async (t) => {
  await t.test('no_account returns needs_user and keeps task', async () => {
    const { root } = ready('qmx-no-account', { collector: { state: 'no_account', reason: QMX_REASONS.no_account, exit: 1 } });
    const answer = wholesome(await run(root, '-Step', 'qmx'), 'no_account');
    assert.equal(answer.status, 2);
    assert.equal(answer.result.status, 'needs_user');
    assert.equal(answer.result.message, `${QMX_REASONS.no_account}。请打开量子密信并登录，弄好了告诉我。`);
    assert.deepEqual(tasksOf(root), { [ARCHIVE_TASK]: 'Ready' });
    assert.equal(text(at(root, 'config/app.json')), undefined);
  });

  const failCases = [
    ['unsupported', { state: 'unsupported_version', reason: QMX_REASONS.unsupported, exit: 1 }, `${QMX_REASONS.unsupported}。这一版量子密信先不要接，其余各步照常。${TAKEN_AWAY}`],
    ['error', { state: 'error', reason: QMX_REASONS.error, exit: 1 }, `量子密信采集器没有采到（error）：${QMX_REASONS.error}${TAKEN_AWAY}`],
    ['none', { state: 'none', exit: 1 }, '量子密信采集器跑完了，但没有写出这一回的结果（collectors\\qmx\\archive\\collector-status.json）。过一会儿运行 -Step qmx -Done 再试。' + TAKEN_AWAY],
    ['stale', { state: 'ok', stale: true }, '量子密信采集器跑完了，但没有写出这一回的结果（collectors\\qmx\\archive\\collector-status.json）。过一会儿运行 -Step qmx -Done 再试。' + TAKEN_AWAY],
    ['future', { state: 'ok', future: true }, '量子密信采集器跑完了，但没有写出这一回的结果（collectors\\qmx\\archive\\collector-status.json）。过一会儿运行 -Step qmx -Done 再试。' + TAKEN_AWAY],
  ];
  for (const [label, collector, expectedMsg] of failCases) {
    await t.test(label, async () => {
      const { root } = ready(`qmx-${label}`, { collector });
      const answer = wholesome(await run(root, '-Step', 'qmx'), label);
      assert.equal(answer.status, 1, answer.stdout);
      assert.equal(answer.result.message, expectedMsg);
      assert.deepEqual(tasksOf(root), {});
    });
  }

  await t.test('timeout fails and removes task', async () => {
    const { root } = ready('qmx-timeout', { collector: { state: 'none', sleep: 10000 } });
    shortQmxWait(root);
    const answer = wholesome(await run(root, '-Step', 'qmx'), 'timeout');
    assert.equal(answer.status, 1);
    assert.equal(answer.result.message, '量子密信采集器跑了 10 分钟还没有结束，就把它结束了。过一会儿运行 -Step qmx -Done 再试。' + TAKEN_AWAY);
    assert.deepEqual(tasksOf(root), {});
  });
});

test('qmx refuses missing runtime/script and reports register/uninstall failures', { timeout: 600000 }, async (t) => {
  await t.test('missing pythonw', async () => {
    const { root } = ready('qmx-no-py');
    renameSync(at(root, 'runtime/python/pythonw.exe'), at(root, 'runtime/python/pythonw-moved.exe'));
    const answer = await run(root, '-Step', 'qmx');
    assert.equal(answer.result.status, 'fail');
    assert.equal(answer.result.message, '找不到 runtime\\python 里的 python.exe 或 pythonw.exe，量子密信采集器要用它们。先运行 -Step runtime。');
  });

  await t.test('register failure', async () => {
    const { root } = ready('qmx-reg-fail');
    const answer = await runSetup(root, ['-Step', 'qmx', '-TaskSuffix', SUFFIX], { env: { GZT_STUB_FAIL: 'qmx-register-task' } });
    assert.equal(answer.status, 1);
    assert.equal(answer.result.message, `登记量子密信采集器的计划任务 ${ARCHIVE_TASK} 时出错了：the stand-in of the task script of the chat client was asked to fail`);
    assert.deepEqual(notes(root, 'qmx-collector'), []);
  });

  await t.test('uninstall rollback failure is reported', async () => {
    const { root } = ready('qmx-unreg-fail', { collector: { state: 'error', reason: QMX_REASONS.error, exit: 1 } });
    const answer = await runSetup(root, ['-Step', 'qmx', '-TaskSuffix', SUFFIX], { env: { GZT_STUB_FAIL: 'qmx-register-task-uninstall' } });
    assert.equal(answer.status, 1);
    assert.equal(answer.result.message, `量子密信采集器没有采到（error）：${QMX_REASONS.error} 量子密信采集器的计划任务没能撤掉，它还在：the stand-in of the task script of the chat client was asked to fail`);
  });
});

test('stop -WithQmx disables QMX task and stops own sync.py without touching any client; start -WithQmx enables and verifies', { timeout: 900000 }, async (t) => {
  const { root } = ready('qmx-stop', { tasks: { [WORKBENCH]: 'Ready', [WECOM]: 'Ready', [ARCHIVE_TASK]: 'Ready' } });
  const runningSync = qmxCollectorStandIn(root);
  t.after(() => end(runningSync));
  await settled();

  const plain = wholesome(await run(root, '-Step', 'stop'), 'plain stop');
  assert.equal(plain.result.message, `${STOP_OK} 量子密信的归档任务没有停。要一起停，运行 -Step stop -WithQmx。`);
  assert.equal(tasksOf(root)[ARCHIVE_TASK], 'Ready');

  const withQmx = wholesome(await run(root, '-Step', 'stop', '-WithQmx'), 'stop -WithQmx');
  assert.deepEqual(withQmx.result, { step: 'stop', status: 'ok', message: `${STOP_OK} ${STOP_QMX}`, next: '' });
  assert.deepEqual(tasksOf(root), { [WORKBENCH]: 'Disabled', [WECOM]: 'Disabled', [ARCHIVE_TASK]: 'Disabled' });
  assert.notEqual(runningSync.exitCode, null, 'own sync.py process was stopped');

  const plainAgain = wholesome(await run(root, '-Step', 'stop'), 'plain stop after disabled');
  assert.equal(plainAgain.result.message, `${STOP_OK} 量子密信这一路的归档任务停用着。要连它一起再用，运行 -Step start -WithQmx。`);

  // start -WithQmx enables GztQmxArchive and runs sync.py once
  const port = await freePort();
  const health = await healthOn(port);
  t.after(() => health.close());
  put(at(root, 'config/app.json'), JSON.stringify({ port, qmx: { enabled: true } }));
  withPassphrase(root);
  const started = wholesome(await run(root, '-Step', 'start', '-WithQmx'), 'start -WithQmx');
  assert.deepEqual(started.result, { step: 'start', status: 'ok', message: `工作台在运行，浏览器打开的是 http://127.0.0.1:${port}/ 。 量子密信的采集也恢复了。`, next: 'mail' });
  assert.deepEqual(tasksOf(root), { [WORKBENCH]: 'Ready', [WECOM]: 'Disabled', [ARCHIVE_TASK]: 'Ready' });
});

test('uninstall removes GztQmxArchive (and any legacy watchdog) and stops own sync.py', { timeout: 600000 }, async (t) => {
  const { root } = ready('qmx-uninstall', { tasks: { [WORKBENCH]: 'Ready', [WECOM]: 'Ready', [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' } });
  const runningSync = qmxCollectorStandIn(root);
  t.after(() => end(runningSync));
  await settled();
  const answer = wholesome(await run(root, '-Step', 'uninstall'), 'uninstall');
  assert.equal(answer.result.message, `${UNINSTALL_OK} 量子密信的归档计划任务也撤掉了，量子密信客户端不受影响。`);
  assert.deepEqual(tasksOf(root), {});
  assert.notEqual(runningSync.exitCode, null);

  // Bare root without QMX says nothing of QMX
  const bare = ready('qmx-uninstall-bare', { tasks: { [WORKBENCH]: 'Ready' } });
  const plain = wholesome(await run(bare.root, '-Step', 'uninstall'), 'bare');
  assert.equal(plain.result.message, UNINSTALL_OK);
});
