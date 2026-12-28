// -Step qmx (the channel of the chat client) through powershell.exe in a fixture root, against stand-ins of the
// collector's three programs: provision.js, register-task.ps1 and launcher.ps1. No client is started: where the real
// launcher starts the collector, the stand-in starts a stand-in process named as the real launcher names the real one,
// and where the real launcher pauses, the stand-in ends that process after asking of the table that it is still that
// process. The tasks are the rehearsal's; the client is where the book says it is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { SUFFIX, alive, book, end, notes, put, runSetup, settled, tasksOf, text, workbenchStandIn } from './helpers.js';
import { QMX_REASONS, QMX_TASKS, at, endQmxCollector, freePort, healthOn, launcherAsked, qmxCollectorStandIn, qmxRoot, shortQmxWait, withPassphrase, writeQmxNote } from './stage.js';

const run = (root, ...args) => runSetup(root, [...args, '-TaskSuffix', SUFFIX], { timeout: 180000 });
const said = (answer) => answer.stdout.split(/\r?\n/u).filter((line) => line.startsWith('[gzt] ')).map((line) => line.slice('[gzt] '.length));
const WORKBENCH = `GztWorkbench${SUFFIX}`;
const WECOM = `GztWecomArchive${SUFFIX}`;
const [ARCHIVE_TASK, WATCHDOG_TASK] = QMX_TASKS;
const CLIENT_NAME = '\u91cf\u5b50\u5bc6\u4fe1.exe';
// A channel that could not be connected leaves no recurring task behind: each failure's message ends with this.
const TAKEN_AWAY = ' 量子密信采集器的计划任务没有留下，已经撤掉。';
const OK_NEXT = '量子密信这一路接上了：采集器采到了，通道已经打开。工作台启动以后，这一路开始同步。';
const STOP_OK = '工作台已经停下，两个计划任务也停用了，不会再自己启动。要再用，运行 -Step start。';
const STOP_QMX = '量子密信的采集也暂停了：它的计划任务停用了，量子密信的窗口随之关闭，登录状态还在。还要用量子密信，从它自己的快捷方式打开，这时不采集。要连它一起再用，运行 -Step start -WithQmx。';
const UNINSTALL_OK = '两个计划任务撤掉了，工作台和采集器也停了。程序和数据都还在安装目录里；要清掉，把 docs\\privacy.md 表里的目录移进回收站。';
const OWN_CLIENT = '量子密信现在是自己打开的，采集器接不上。请先退出量子密信：点屏幕右下角托盘里的量子密信图标，选「退出」。退完以后告诉我，采集器会把它重新打开。量子密信的设置里如果有开机自动启动，请一并关掉：开着的话，每次登录它都先自己打开，采集要等你退出它一次才接得上。';
const RESUMED = { pause: false, resume: true, watchdog: false, status: false };
const PAUSED = { pause: true, resume: false, watchdog: false, status: false };
const settingsOf = (root) => JSON.parse(text(at(root, 'config/app.json')) ?? '{}');
const configOf = (root) => JSON.parse(text(at(root, 'collectors/qmx/config.json')) ?? '{}');
/** The number of the stand-in of the collector that the launcher stand-in started from this root, where there is one. */
const collectorOf = (root) => Number((text(at(root, '.gzt-setup', 'qmx-collector-pid.txt')) ?? '').trim()) || undefined;

/**
 * A root with the stand-ins of the collector and a client where the book says it is.
 * @param {string} name
 * @param {{ note?: object | 'none', fail?: boolean, start?: boolean, noteAfter?: number, pauseExit?: number, client?: string | null, tasks?: object, portOwners?: object, settings?: object }} [options]
 *   `client`: where the book says the client's program file is (null: nowhere); `note`: what the launcher stand-in writes;
 *   `start`: the launcher stand-in starts a stand-in for the collector; `noteAfter` and `pauseExit`: see qmxRoot
 */
function ready(name, { note = { state: 'ok', reason: '' }, fail = false, start = false, noteAfter = 0, pauseExit = 0, client, tasks, portOwners, settings } = {}) {
  const root = qmxRoot(name);
  const clientExe = client === undefined ? at(root, 'client with spaces', CLIENT_NAME) : client;
  if (clientExe !== null) put(clientExe, 'a stand-in, not a program\n');
  if (settings !== undefined) put(at(root, 'config/app.json'), `${JSON.stringify({ port: 17800, ...settings }, null, 1)}\n`);
  const write = (more = {}) => book(root, {
    ...(clientExe === null ? {} : { clients: { qmx: clientExe } }),
    ...(tasks === undefined ? {} : { tasks }),
    ...(portOwners === undefined ? {} : { portOwners }),
    qmx: { launcher: { note: note === 'none' ? {} : note, fail, start, noteAfter, pauseExit } },
    ...more,
  });
  write();
  return { root, clientExe, rebook: (more) => write(more) };
}

/** Says of one run that it ended cleanly, whatever it answered. */
function wholesome(answer, name) {
  assert.equal(answer.stderr, '', `${name}: the error stream holds something:\n${answer.stderr}`);
  assert.ok(answer.stdout.trimEnd().endsWith(`gzt-result: ${JSON.stringify(answer.result)}`), `${name}: the answer is the last line\n${answer.stdout}`);
  return answer;
}

/** Says that none of the collector's programs was asked. */
function askedNobody(root) {
  for (const script of ['qmx-provision', 'qmx-register-task', 'qmx-launcher']) assert.deepEqual(notes(root, script), [], script + ' was asked');
}

test('qmx: the client is looked for, the config is made, the two tasks are registered, the collector is started through its launcher, and the channel is switched on', { timeout: 600000 }, async () => {
  const { root, clientExe } = ready('qmx-ok');
  const answer = wholesome(await run(root, '-Step', 'qmx'), 'first');
  assert.equal(answer.status, 0, answer.stdout);
  assert.deepEqual(answer.result, { step: 'qmx', status: 'ok', message: OK_NEXT, next: 'autostart' }, answer.stdout);
  // What was said to the person, and then the answer once more.
  assert.deepEqual(said(answer).slice(0, 4), [
    `量子密信的程序文件：${clientExe}`,
    '量子密信采集器的配置建好了：collectors\\qmx\\config.json。',
    `计划任务 ${ARCHIVE_TASK} 和 ${WATCHDOG_TASK} 登记好了：前者每分钟归档一次，后者每 5 分钟看护一次。`,
    '启动量子密信采集器，由它打开量子密信。会弹出量子密信的窗口，第一次要等几秒到一分钟。',
  ]);
  assert.equal(said(answer)[4], OK_NEXT, 'the answer is said to the person once more, as the last line before the result');
  // The config: the client, the default port, and a credential that is never shown. (The stand-in records the arguments after the script.)
  assert.deepEqual(notes(root, 'qmx-provision').map((one) => one.parameters.argv), [['--config', at(root, 'collectors/qmx/config.json'), '--client-exe', clientExe, '--port', '17931']]);
  const config = configOf(root);
  assert.deepEqual([config.clientExe, config.port], [clientExe, 17931]);
  assert.match(config.token, /^[A-Za-z0-9_-]{43}$/u);
  for (const line of [answer.stdout, answer.stderr]) assert.equal(line.includes(config.token), false, 'the credential of the collector is in the output');
  // The two tasks, with the suffix of this root, through the collector's own script and with its own two interpreters.
  assert.deepEqual(notes(root, 'qmx-register-task').map((one) => one.parameters), [{ Action: 'install', PythonW: at(root, 'runtime/python/pythonw.exe'), Node: at(root, 'runtime/node/node.exe'), Root: root, TaskSuffix: SUFFIX }]);
  assert.deepEqual(tasksOf(root), { [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' });
  // The collector is asked for with -Resume: a pause from before is ended, and what was not paused is simply started.
  assert.deepEqual(launcherAsked(root), [RESUMED]);
  // The channel is switched on in the settings, and nothing else was written there.
  assert.deepEqual(settingsOf(root), { qmx: { enabled: true } });
  assert.equal(JSON.parse(text(at(root, '.gzt-setup/state.json'))).steps.qmx.status, 'ok');
});

test('qmx -Done is the same step, and where the workbench runs it is started again', { timeout: 600000 }, async (t) => {
  const port = await freePort();
  const health = await healthOn(port);
  t.after(() => health.close());
  const { root } = ready('qmx-restart', { settings: { port, qmx: { enabled: false } } });
  const standIn = workbenchStandIn(root);
  t.after(() => end(standIn));
  await settled();
  const answer = wholesome(await run(root, '-Step', 'qmx', '-Done'), 'restart');
  assert.deepEqual(answer.result, { step: 'qmx', status: 'ok', message: '量子密信这一路接上了：采集器采到了，通道已经打开。工作台已经重新启动。', next: 'autostart' }, answer.stdout);
  assert.notEqual(standIn.exitCode, null, 'the workbench that ran was not ended');
  assert.equal(notes(root, 'ensure').length, 1, 'and the watchdog was asked to start it again');
  assert.deepEqual(settingsOf(root), { port, qmx: { enabled: true } }, 'the channel was switched on and nothing else was written');
});

test('qmx -ClientExe names the program file of the client: the file itself, or the folder it is in; what is not there is refused', { timeout: 900000 }, async () => {
  // A name the installer's own list does not know: what the person says it is, it is.
  const other = ready('qmx-given-file', { client: null });
  const exe = at(other.root, 'elsewhere', 'chat-of-another-name.exe');
  put(exe, 'a stand-in, not a program\n');
  const file = wholesome(await run(other.root, '-Step', 'qmx', '-ClientExe', exe), 'file');
  assert.equal(file.result.status, 'ok', file.stdout);
  assert.equal(said(file)[0], `量子密信的程序文件：${exe}`);
  assert.equal(configOf(other.root).clientExe, exe);

  const folder = ready('qmx-given-folder', { client: null });
  const inside = at(folder.root, 'apps', 'chat', CLIENT_NAME);
  put(inside, 'a stand-in, not a program\n');
  const given = wholesome(await run(folder.root, '-Step', 'qmx', '-ClientExe', at(folder.root, 'apps', 'chat')), 'folder');
  assert.equal(given.result.status, 'ok', given.stdout);
  assert.equal(configOf(folder.root).clientExe, inside);

  const nowhere = ready('qmx-given-nowhere', { client: null });
  const missing = wholesome(await run(nowhere.root, '-Step', 'qmx', '-ClientExe', at(nowhere.root, 'nope', 'chat.exe')), 'nowhere');
  assert.equal(missing.status, 1);
  assert.equal(missing.result.message, `-ClientExe 指的位置没有量子密信的程序文件：${at(nowhere.root, 'nope', 'chat.exe')}`);
  askedNobody(nowhere.root);
});

test('qmx: where the client cannot be found it is for the person to say where it is, and nothing is made or registered', { timeout: 600000 }, async () => {
  const { root } = ready('qmx-unknown', { client: null });
  const answer = wholesome(await run(root, '-Step', 'qmx'), 'unknown');
  assert.equal(answer.status, 2);
  assert.equal(answer.result.status, 'needs_user');
  assert.equal(answer.result.message, `在这台电脑上找不到量子密信的程序文件（${CLIENT_NAME}）。两条路选一条：一是请用户打开一次量子密信，再运行 -Step qmx，它开着的时候认得出来；二是请用户在量子密信图标的右键菜单里点「打开文件所在的位置」，把看到的文件夹或快捷方式的路径告诉你，再运行 -Step qmx -ClientExe <路径>。`);
  askedNobody(root);
  assert.deepEqual(tasksOf(root), {});
  assert.equal(JSON.parse(text(at(root, '.gzt-setup/state.json'))).steps.qmx.status, 'needs_user');
});

test('qmx: where nobody is logged in yet it is for the person to do, and -Done after the login finds the collector that was started before', { timeout: 900000 }, async (t) => {
  const { root, clientExe, rebook } = ready('qmx-login', { note: { state: 'waiting_login', reason: QMX_REASONS.waiting_login } });
  shortQmxWait(root);
  const first = wholesome(await run(root, '-Step', 'qmx'), 'first');
  assert.equal(first.status, 2);
  assert.equal(first.result.message, `${QMX_REASONS.waiting_login}。请在量子密信的窗口里登录，登录以后告诉我。`);
  // The collector waits for the login: its tasks stay for it, and the channel is not switched on.
  assert.deepEqual(tasksOf(root), { [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' });
  assert.equal(text(at(root, 'config/app.json')), undefined, 'the channel was switched on before anything was captured');

  // The person logs in; the collector that was started says so from now on.
  const collector = qmxCollectorStandIn(root);
  t.after(() => end(collector));
  await settled();
  rebook({ qmx: { launcher: { note: { state: 'ok', reason: '' }, fail: false, start: false } } });
  const second = wholesome(await run(root, '-Step', 'qmx', '-Done'), 'second');
  assert.equal(second.status, 0, second.stdout);
  assert.deepEqual(second.result, { step: 'qmx', status: 'ok', message: OK_NEXT, next: 'autostart' }, second.stdout);
  // Nothing was made or registered a second time: the launcher was asked, and what the collector says was waited for.
  assert.equal(notes(root, 'qmx-provision').length, 1);
  assert.equal(notes(root, 'qmx-register-task').length, 1);
  assert.deepEqual(launcherAsked(root), [RESUMED, RESUMED]);
  assert.deepEqual(settingsOf(root), { qmx: { enabled: true } });
  // The collector ran already: no window was announced (found in review on 2026-12-28).
  assert.equal(said(second).includes('启动量子密信采集器，由它打开量子密信。会弹出量子密信的窗口，第一次要等几秒到一分钟。'), false, 'a window was announced where the launcher started nothing');
});

test('qmx: a client that is open on its own is something for the person to close; the tasks stay and the channel stays off', { timeout: 600000 }, async () => {
  const { root } = ready('qmx-own-client', { note: { state: 'not_managed', reason: QMX_REASONS.not_managed } });
  const answer = wholesome(await run(root, '-Step', 'qmx'), 'own client');
  assert.equal(answer.status, 2);
  assert.equal(answer.result.status, 'needs_user');
  assert.equal(answer.result.message, OWN_CLIENT);
  assert.deepEqual(tasksOf(root), { [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' }, 'the tasks were taken away from a collector that is to start once the client is closed');
  assert.equal(notes(root, 'qmx-register-task').length, 1);
  assert.equal(text(at(root, 'config/app.json')), undefined);
});

test('qmx: a client version the collector cannot read is a failure in the collector\'s own words, and no task is left', { timeout: 600000 }, async () => {
  const { root } = ready('qmx-unsupported', { note: { state: 'unsupported_version', reason: QMX_REASONS.unsupported } });
  const answer = wholesome(await run(root, '-Step', 'qmx'), 'unsupported');
  assert.equal(answer.status, 1);
  assert.equal(answer.result.message, `${QMX_REASONS.unsupported}。这一版量子密信先不要接，其余各步照常。${TAKEN_AWAY}`);
  assert.deepEqual(tasksOf(root), {});
  assert.deepEqual(notes(root, 'qmx-register-task').map((one) => one.parameters.Action), ['install', 'uninstall']);
  // The launcher opened the client without capture and started no collector: nothing is paused.
  assert.deepEqual(launcherAsked(root), [RESUMED]);
  assert.equal(text(at(root, 'config/app.json')), undefined);
});

test('qmx: an error, a state that captures only in part, and a collector that says nothing are failures that leave no task', { timeout: 900000 }, async (t) => {
  const cases = [
    ['qmx-error', { state: 'error', reason: QMX_REASONS.error }, false, `量子密信采集器没有采到（error）：${QMX_REASONS.error}`],
    ['qmx-degraded', { state: 'degraded', reason: QMX_REASONS.degraded }, false, `量子密信采集器没有采到（degraded）：${QMX_REASONS.degraded}`],
    ['qmx-silent', 'none', true, '量子密信采集器启动了，但两分钟里没有写出自己的状态（collectors\\qmx\\archive\\collector-status.json）。运行 -Step doctor 看一看。'],
  ];
  for (const [name, note, slow, message] of cases) {
    await t.test(name, async () => {
      const { root } = ready(name, { note });
      if (slow) shortQmxWait(root);
      const answer = wholesome(await run(root, '-Step', 'qmx'), name);
      assert.equal(answer.status, 1, answer.stdout);
      assert.equal(answer.result.message, message + TAKEN_AWAY, name);
      assert.deepEqual(tasksOf(root), {}, `${name}: a task is left`);
      assert.equal(text(at(root, 'config/app.json')), undefined, `${name}: the channel was switched on`);
    });
  }
  // A note that says ok, but of before the collector was started, is not taken as what the collector says now.
  await t.test('a note from before the collector was started', async () => {
    const { root } = ready('qmx-old-note', { note: 'none' });
    shortQmxWait(root);
    writeQmxNote(root, 'ok', '', new Date(Date.now() - 10 * 60000));
    const answer = wholesome(await run(root, '-Step', 'qmx'), 'old note');
    assert.equal(answer.status, 1, answer.stdout);
    assert.equal(answer.result.message, '量子密信采集器启动了，但两分钟里没有写出自己的状态（collectors\\qmx\\archive\\collector-status.json）。运行 -Step doctor 看一看。' + TAKEN_AWAY);
  });
});

test('qmx: a collector that was started is paused when the step fails after all: its own launcher ends it, so that the client closes and keeps its login', { timeout: 600000 }, async (t) => {
  const { root } = ready('qmx-paused-on-failure', { note: { state: 'error', reason: QMX_REASONS.error }, start: true });
  t.after(() => endQmxCollector(root));
  const answer = wholesome(await run(root, '-Step', 'qmx'), 'failure');
  assert.equal(answer.status, 1, answer.stdout);
  assert.equal(answer.result.message, `量子密信采集器没有采到（error）：${QMX_REASONS.error}${TAKEN_AWAY}`);
  // First the start, then the pause.
  assert.deepEqual(launcherAsked(root), [RESUMED, PAUSED]);
  assert.ok(said(answer).includes('量子密信的采集暂停了。'));
  assert.deepEqual(tasksOf(root), {});
  // The collector no longer runs, and nothing of the installer ended it: its process is not among what the rehearsal was asked to end.
  assert.equal(alive(collectorOf(root)), false, 'the collector started by the step still runs');
  assert.deepEqual(notes(root, 'process'), [], 'the installer ended a process itself');
});

test('qmx: already connected and capturing, nothing is made, registered or started a second time, and the workbench is not started again', { timeout: 600000 }, async (t) => {
  const { root } = ready('qmx-already', { settings: { qmx: { enabled: true } } });
  writeQmxNote(root, 'ok');
  const collector = qmxCollectorStandIn(root);
  t.after(() => end(collector));
  await settled();
  const answer = wholesome(await run(root, '-Step', 'qmx'), 'already');
  assert.equal(answer.status, 0, answer.stdout);
  assert.deepEqual(answer.result, { step: 'qmx', status: 'ok', message: '量子密信这一路已经接着，采集正常，不用再接。', next: 'autostart' }, answer.stdout);
  askedNobody(root);
  assert.deepEqual(notes(root, 'ensure'), [], 'the workbench was started again');
  assert.deepEqual(settingsOf(root), { port: 17800, qmx: { enabled: true } });

  // A note that is old says nothing of now, although the collector is still named in the table: the step looks again.
  const stale = ready('qmx-already-stale', { settings: { qmx: { enabled: true } } });
  writeQmxNote(stale.root, 'ok', '', new Date(Date.now() - 10 * 60000));
  const old = qmxCollectorStandIn(stale.root);
  t.after(() => end(old));
  await settled();
  const again = wholesome(await run(stale.root, '-Step', 'qmx'), 'stale');
  assert.equal(again.result.status, 'ok', again.stdout);
  assert.deepEqual(launcherAsked(stale.root), [RESUMED], 'the collector was not asked what it says');
});

test('qmx: the port of the collector is the one its config names where nothing took it, and another one where one is taken', { timeout: 900000 }, async (t) => {
  await t.test('the default port is free: it is written', async () => {
    const { root } = ready('qmx-port-default');
    const answer = await run(root, '-Step', 'qmx');
    assert.equal(answer.result.status, 'ok', answer.stdout);
    assert.deepEqual(notes(root, 'qmx-provision')[0].parameters.argv.slice(-2), ['--port', '17931']);
    assert.equal(configOf(root).port, 17931);
  });
  await t.test('another program holds the default port: one that is free is written, and it is said', async () => {
    const { root } = ready('qmx-port-taken', { portOwners: { 17931: [4242] } });
    const answer = wholesome(await run(root, '-Step', 'qmx'), 'taken');
    assert.equal(answer.result.status, 'ok', answer.stdout);
    const port = configOf(root).port;
    assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535 && port !== 17931, 'the port written: ' + port);
    assert.deepEqual(notes(root, 'qmx-provision')[0].parameters.argv.slice(-2), ['--port', String(port)]);
    assert.ok(said(answer).includes('本机端口 17931 被别的程序占着，量子密信采集器改用另一个端口。'));
  });
  await t.test('the config names a port nothing holds: it is kept and the file is not written again', async () => {
    const { root } = ready('qmx-port-kept');
    put(at(root, 'collectors/qmx/config.json'), `${JSON.stringify({ clientExe: at(root, 'client with spaces', CLIENT_NAME), port: 18555, tapDir: 'tap', archiveDir: 'archive', token: 'K'.repeat(43), backfill: { enabled: false } }, null, 2)}\n`);
    const answer = wholesome(await run(root, '-Step', 'qmx'), 'kept');
    assert.equal(answer.result.status, 'ok', answer.stdout);
    assert.deepEqual(notes(root, 'qmx-provision')[0].parameters.argv, ['--config', at(root, 'collectors/qmx/config.json'), '--client-exe', at(root, 'client with spaces', CLIENT_NAME)]);
    assert.ok(said(answer).includes('量子密信采集器的配置已经有了，里面的内容没有动。'));
    assert.equal(configOf(root).port, 18555);
  });
  await t.test('the port the config names was taken meanwhile: another one is written in its place, and the credential stays', async () => {
    const { root } = ready('qmx-port-retaken', { portOwners: { 18555: [4242] } });
    put(at(root, 'collectors/qmx/config.json'), `${JSON.stringify({ clientExe: at(root, 'client with spaces', CLIENT_NAME), port: 18555, tapDir: 'tap', archiveDir: 'archive', token: 'K'.repeat(43) })}\n`);
    const answer = wholesome(await run(root, '-Step', 'qmx'), 'retaken');
    assert.equal(answer.result.status, 'ok', answer.stdout);
    assert.notEqual(configOf(root).port, 18555);
    assert.ok(said(answer).includes('本机端口 18555 被别的程序占着，量子密信采集器改用另一个端口。'));
    assert.equal(configOf(root).token, 'K'.repeat(43), 'the credential of the collector was replaced for a change of port');
  });
});

test('qmx without the runtime, without a file of the collector, or with a program of it that fails, is a failure that names what is the matter', { timeout: 900000 }, async (t) => {
  await t.test('the runtime', async () => {
    const root = qmxRoot('qmx-bare');
    renameSync(at(root, 'runtime/python/pythonw.exe'), at(root, 'runtime/python/pythonw-moved.exe'));
    const answer = await run(root, '-Step', 'qmx');
    assert.equal(answer.result.status, 'fail');
    assert.equal(answer.result.message, '找不到 runtime\\node\\node.exe 或 runtime\\python\\pythonw.exe，量子密信采集器要用它们。先运行 -Step runtime。');
  });
  await t.test('a file of the collector', async () => {
    const root = qmxRoot('qmx-noscript');
    renameSync(at(root, 'collectors/qmx/leftovers.ps1'), at(root, 'collectors/qmx/leftovers-moved.ps1'));
    const answer = await run(root, '-Step', 'qmx');
    assert.equal(answer.result.status, 'fail');
    assert.equal(answer.result.message, '找不到 collectors\\qmx\\leftovers.ps1。压缩包没有解压完整，把开头第三条命令重做一遍。');
  });
  await t.test('the config cannot be made', async () => {
    const { root } = ready('qmx-provision-fails', { client: null });
    put(at(root, 'client with spaces', CLIENT_NAME), 'a stand-in, not a program\n');
    book(root, { qmx: { launcher: { note: { state: 'ok', reason: '' }, fail: false, start: false }, provision: { fail: true } } });
    const answer = wholesome(await run(root, '-Step', 'qmx', '-ClientExe', at(root, 'client with spaces', CLIENT_NAME)), 'provision');
    assert.equal(answer.status, 1);
    assert.equal(answer.result.message, '生成量子密信采集器的配置时出错了：provision failed: fixture failure');
    assert.deepEqual(notes(root, 'qmx-register-task'), [], 'tasks were registered although the collector has no config');
  });
  await t.test('the tasks cannot be registered: the collector is not started, and nothing has to be taken away', async () => {
    const { root } = ready('qmx-register-fails');
    const answer = await runSetup(root, ['-Step', 'qmx', '-TaskSuffix', SUFFIX], { env: { GZT_STUB_FAIL: 'qmx-register-task' } });
    assert.equal(answer.status, 1);
    assert.equal(answer.result.message, `登记量子密信采集器的计划任务 ${ARCHIVE_TASK} 时出错了：the stand-in of the task script of the chat client was asked to fail`);
    assert.deepEqual(launcherAsked(root), [], 'the collector was started although its tasks are not there');
    assert.deepEqual(tasksOf(root), {});
  });
  await t.test('the launcher fails after the tasks were registered: they are taken away', async () => {
    const { root } = ready('qmx-launcher-fails', { fail: true });
    const answer = wholesome(await run(root, '-Step', 'qmx'), 'launcher');
    assert.equal(answer.status, 1);
    assert.equal(answer.result.message, '量子密信采集器的启动器没有跑完：the stand-in of the launcher of the chat client was asked to fail' + TAKEN_AWAY);
    assert.deepEqual(tasksOf(root), {});
    assert.equal(text(at(root, 'config/app.json')), undefined);
  });
  await t.test('where they cannot be taken away, that is said instead', async () => {
    const { root } = ready('qmx-not-taken', { note: { state: 'error', reason: QMX_REASONS.error } });
    const answer = await runSetup(root, ['-Step', 'qmx', '-TaskSuffix', SUFFIX], { env: { GZT_STUB_FAIL: 'qmx-register-task-uninstall' } });
    assert.equal(answer.status, 1, answer.stdout);
    assert.equal(answer.result.message, `量子密信采集器没有采到（error）：${QMX_REASONS.error} 量子密信采集器的计划任务没能撤掉，它还在：the stand-in of the task script of the chat client was asked to fail`);
    assert.deepEqual(tasksOf(root), { [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' }, 'the answer says the tasks are there');
  });
});

test('stop -WithQmx pauses the capture through the launcher and disables its two tasks with the others; without it the capture keeps running, and that is said', { timeout: 900000 }, async (t) => {
  const four = { [WORKBENCH]: 'Ready', [WECOM]: 'Ready', [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' };
  // The channel connected first, with its collector running.
  const { root, rebook } = ready('qmx-stop', { start: true });
  t.after(() => endQmxCollector(root));
  assert.equal((await run(root, '-Step', 'qmx')).result.status, 'ok');
  const collector = collectorOf(root);
  assert.equal(alive(collector), true, 'the stand-in of the collector does not run after the step');
  rebook({ tasks: four });
  const answer = wholesome(await run(root, '-Step', 'stop', '-WithQmx'), 'stop');
  assert.deepEqual(answer.result, { step: 'stop', status: 'ok', message: `${STOP_OK} ${STOP_QMX}`, next: '' }, answer.stdout);
  assert.deepEqual(launcherAsked(root), [RESUMED, PAUSED]);
  assert.equal(alive(collector), false, 'the collector still runs after the stop');
  assert.deepEqual(tasksOf(root), { [WORKBENCH]: 'Disabled', [WECOM]: 'Disabled', [ARCHIVE_TASK]: 'Disabled', [WATCHDOG_TASK]: 'Disabled' });
  const lines = said(answer);
  assert.deepEqual(lines.filter((line) => line.startsWith('计划任务 ') && line.includes('停用了')), [WORKBENCH, WECOM, ARCHIVE_TASK, WATCHDOG_TASK].map((name) => `计划任务 ${name} 停用了。`));
  assert.ok(lines.includes('量子密信的采集暂停了。'));

  const kept = ready('qmx-stop-kept', { start: true, tasks: four });
  t.after(() => endQmxCollector(kept.root));
  assert.equal((await run(kept.root, '-Step', 'qmx')).result.status, 'ok');
  const running = collectorOf(kept.root);
  const plain = wholesome(await run(kept.root, '-Step', 'stop'), 'plain stop');
  assert.equal(plain.result.message, `${STOP_OK} 量子密信的采集没有停，量子密信照常开着。要一起停，运行 -Step stop -WithQmx。`);
  assert.deepEqual(launcherAsked(kept.root), [RESUMED], 'the capture was paused although it was not asked for');
  assert.equal(alive(running), true, 'the collector was ended although the capture was not to be stopped');
  assert.deepEqual(tasksOf(kept.root), { [WORKBENCH]: 'Disabled', [WECOM]: 'Disabled', [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' });

  // Where the channel is not connected, nothing is said of it: the sentence is the one it always was.
  const off = ready('qmx-stop-off', { settings: { qmx: { enabled: false } }, tasks: { [WORKBENCH]: 'Ready' } });
  const before = wholesome(await run(off.root, '-Step', 'stop'), 'off');
  assert.equal(before.result.message, STOP_OK);
});

test('start -WithQmx enables the two tasks again and starts the capture again; where that is for the person to do, the workbench is up all the same and it is said', { timeout: 900000 }, async (t) => {
  const port = await freePort();
  const health = await healthOn(port);
  t.after(() => health.close());
  const disabled = { [WORKBENCH]: 'Disabled', [ARCHIVE_TASK]: 'Disabled', [WATCHDOG_TASK]: 'Disabled' };
  const { root } = ready('qmx-start', { start: true, settings: { port, qmx: { enabled: true } }, tasks: disabled });
  t.after(() => endQmxCollector(root));
  withPassphrase(root);
  const answer = wholesome(await run(root, '-Step', 'start', '-WithQmx'), 'start');
  assert.deepEqual(answer.result, { step: 'start', status: 'ok', message: `工作台在运行，浏览器打开的是 http://127.0.0.1:${port}/ 。 量子密信的采集也恢复了。`, next: 'mail' }, answer.stdout);
  assert.deepEqual(tasksOf(root), { [WORKBENCH]: 'Ready', [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' });
  assert.deepEqual(launcherAsked(root), [RESUMED]);
  assert.ok(said(answer).includes(`计划任务 ${ARCHIVE_TASK} 原来是停用的，现在启用了。`));
  assert.equal(alive(collectorOf(root)), true, 'the capture was not started again');

  // The client was opened on its own in the meantime: the collector cannot take it, and the person is told what to do.
  const own = ready('qmx-start-own', { note: { state: 'not_managed', reason: QMX_REASONS.not_managed }, settings: { port, qmx: { enabled: true } }, tasks: disabled });
  withPassphrase(own.root);
  const blocked = wholesome(await run(own.root, '-Step', 'start', '-WithQmx'), 'own client');
  assert.equal(blocked.status, 2);
  assert.equal(blocked.result.status, 'needs_user');
  assert.equal(blocked.result.message, `工作台已经启动，但量子密信的采集没有恢复。 ${OWN_CLIENT}`);
  assert.equal(text(at(own.root, '.gzt-setup/stub-browser.log')), `http://127.0.0.1:${port}/\n`, 'the workbench was not opened in the browser');
  assert.deepEqual(tasksOf(own.root), { [WORKBENCH]: 'Ready', [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' }, 'the tasks were left disabled');

  // A task that is not there any more: the channel has to be connected again.
  const gone = ready('qmx-start-gone', { settings: { port, qmx: { enabled: true } }, tasks: { [WORKBENCH]: 'Ready', [WATCHDOG_TASK]: 'Disabled' } });
  withPassphrase(gone.root);
  const missing = wholesome(await run(gone.root, '-Step', 'start', '-WithQmx'), 'gone');
  assert.equal(missing.status, 1);
  assert.equal(missing.result.message, `工作台已经启动，但量子密信的采集没有恢复。 计划任务 ${ARCHIVE_TASK} 不在了。运行 -Step qmx 重新接量子密信这一路。`);
  assert.deepEqual(launcherAsked(gone.root), [], 'the capture was started although a task is missing');
  assert.equal(tasksOf(gone.root)[WATCHDOG_TASK], 'Disabled', 'the other task was enabled before the missing one was seen');
});

test('uninstall takes the two tasks of the chat client away too, pausing its capture first; where the pause fails they stay', { timeout: 900000 }, async (t) => {
  const { root, rebook } = ready('qmx-uninstall', { start: true });
  t.after(() => endQmxCollector(root));
  assert.equal((await run(root, '-Step', 'qmx')).result.status, 'ok');
  const collector = collectorOf(root);
  rebook({ tasks: { [WORKBENCH]: 'Ready', [WECOM]: 'Ready', [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' } });
  const answer = wholesome(await run(root, '-Step', 'uninstall'), 'uninstall');
  assert.equal(answer.result.message, `${UNINSTALL_OK} 量子密信的两个计划任务也撤掉了，采集停了，量子密信的窗口随之关闭，登录状态还在。`);
  assert.deepEqual(tasksOf(root), {});
  assert.equal(alive(collector), false, 'the collector still runs after the uninstall');
  // The pause is asked for before the tasks are taken away, so that the watchdog starts nothing in between.
  const order = notes(root).filter((one) => ['qmx-launcher', 'qmx-register-task', 'register-tasks', 'wecom-register-task'].includes(one.script)).map((one) => one.script);
  assert.deepEqual(order, ['qmx-register-task', 'qmx-launcher', 'register-tasks', 'wecom-register-task', 'qmx-launcher', 'qmx-register-task']);
  assert.deepEqual(notes(root, 'qmx-register-task').map((one) => one.parameters.Action), ['install', 'uninstall']);

  // Where nothing of the channel was ever registered, the sentence does not speak of it.
  const bare = ready('qmx-uninstall-bare', { tasks: { [WORKBENCH]: 'Ready' } });
  const plain = wholesome(await run(bare.root, '-Step', 'uninstall'), 'bare');
  assert.equal(plain.result.message, UNINSTALL_OK);
  assert.deepEqual(launcherAsked(bare.root), []);

  // The pause is what closes the client: where it fails nothing of the channel is taken away.
  const failing = ready('qmx-uninstall-fails', { fail: true, tasks: { [WORKBENCH]: 'Ready', [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' } });
  const failed = wholesome(await run(failing.root, '-Step', 'uninstall'), 'fails');
  assert.equal(failed.status, 1);
  assert.equal(failed.result.message, '量子密信采集器的启动器没有跑完：the stand-in of the launcher of the chat client was asked to fail');
  assert.deepEqual(tasksOf(failing.root), { [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' }, 'the tasks were taken away although the capture could not be paused');
});

test('doctor names the two tasks of the chat client where the channel is on, and says what is the matter with its collector', { timeout: 600000 }, async () => {
  const { root } = ready('qmx-doctor', { settings: { port: 17809, qmx: { enabled: true } }, tasks: { [WORKBENCH]: 'Ready', [ARCHIVE_TASK]: 'Ready' } });
  put(at(root, 'collectors/qmx/archive/zdxlz_chat_archive.db'), 'a stand-in for the archive');
  writeQmxNote(root, 'not_managed', QMX_REASONS.not_managed);
  const answer = wholesome(await run(root, '-Step', 'doctor'), 'doctor');
  assert.equal(answer.status, 1);
  const lines = said(answer);
  for (const line of [
    `计划任务 ${ARCHIVE_TASK}：已登记，启用着`,
    `计划任务 ${WATCHDOG_TASK}：没有登记`,
    `量子密信这一路：采集器没有采到（not_managed）。${QMX_REASONS.not_managed}`,
    '量子密信这一路：量子密信是自己打开的，先退出它，5 分钟内会自动重新接上。它的设置里如果有开机自动启动，请关掉。',
  ]) {
    assert.ok(lines.includes(line), `not said: ${line}\n${lines.join('\n')}`);
  }
  // The task of WeCom is named as it always is, and only named: that channel is off, so its being absent is no problem.
  assert.deepEqual(lines.filter((line) => line.startsWith('计划任务 ') && line.includes(WECOM)), [`计划任务 ${WECOM}：没有登记`]);
});

test('after a first run that waits for the person to log in (tasks there, collector running, channel off), stop -WithQmx pauses and plain stop says the capture goes on (2026-12-28, found in review)', { timeout: 900000 }, async (t) => {
  const four = { [WORKBENCH]: 'Ready', [WECOM]: 'Ready', [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' };
  const { root, rebook } = ready('qmx-stop-waiting', { note: { state: 'waiting_login', reason: QMX_REASONS.waiting_login }, start: true });
  t.after(() => endQmxCollector(root));
  shortQmxWait(root);
  assert.equal((await run(root, '-Step', 'qmx')).result.status, 'needs_user');
  const collector = collectorOf(root);
  assert.equal(alive(collector), true, 'the stand-in of the collector does not run after the step');
  assert.deepEqual(tasksOf(root), { [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' });
  // Nothing was asked of the channel: its two tasks stay and the collector goes on, and that is said whatever the setting says.
  rebook({ tasks: four });
  const plain = wholesome(await run(root, '-Step', 'stop'), 'plain stop');
  assert.equal(plain.result.message, `${STOP_OK} 量子密信的采集没有停，量子密信照常开着。要一起停，运行 -Step stop -WithQmx。`);
  assert.deepEqual(launcherAsked(root), [RESUMED], 'the capture was paused although it was not asked for');
  assert.deepEqual(tasksOf(root), { [WORKBENCH]: 'Disabled', [WECOM]: 'Disabled', [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' });
  // With the switch the pause is accepted, although the channel is not switched on yet.
  const withIt = wholesome(await run(root, '-Step', 'stop', '-WithQmx'), 'stop -WithQmx');
  assert.deepEqual(withIt.result, { step: 'stop', status: 'ok', message: `${STOP_OK} ${STOP_QMX}`, next: '' }, withIt.stdout);
  assert.deepEqual(launcherAsked(root), [RESUMED, PAUSED]);
  assert.equal(alive(collector), false, 'the collector still runs after the stop');
  assert.deepEqual(tasksOf(root), { [WORKBENCH]: 'Disabled', [WECOM]: 'Disabled', [ARCHIVE_TASK]: 'Disabled', [WATCHDOG_TASK]: 'Disabled' });
});

test('a note that says "paused", left by the stop before, is not taken for the collector’s answer to a start; nor is a note dated ahead (2026-12-28, found in review)', { timeout: 900000 }, async (t) => {
  const port = await freePort();
  const health = await healthOn(port);
  t.after(() => health.close());
  const disabled = { [WORKBENCH]: 'Disabled', [ARCHIVE_TASK]: 'Disabled', [WATCHDOG_TASK]: 'Disabled' };
  const started = `工作台在运行，浏览器打开的是 http://127.0.0.1:${port}/ 。 量子密信的采集也恢复了。`;
  // The collector writes its first note a moment after the launcher returned (a second and a half), as the real one does.
  const justStopped = ready('qmx-start-after-stop', { start: true, noteAfter: 1500, settings: { port, qmx: { enabled: true } }, tasks: disabled });
  t.after(() => endQmxCollector(justStopped.root));
  withPassphrase(justStopped.root);
  shortQmxWait(justStopped.root);
  // What the launcher wrote when the step before paused the capture, two seconds ago.
  writeQmxNote(justStopped.root, 'paused', QMX_REASONS.paused, new Date(Date.now() - 2000));
  const answer = wholesome(await run(justStopped.root, '-Step', 'start', '-WithQmx'), 'start');
  assert.deepEqual(answer.result, { step: 'start', status: 'ok', message: started, next: 'mail' }, answer.stdout);
  // A note dated years ahead (the calendar of another Windows, or a clock that was set back) says nothing of now either.
  const ahead = ready('qmx-start-ahead', { start: true, noteAfter: 1500, settings: { port, qmx: { enabled: true } }, tasks: disabled });
  t.after(() => endQmxCollector(ahead.root));
  withPassphrase(ahead.root);
  shortQmxWait(ahead.root);
  writeQmxNote(ahead.root, 'paused', QMX_REASONS.paused, new Date(Date.now() + 3 * 365 * 24 * 3600 * 1000));
  const again = wholesome(await run(ahead.root, '-Step', 'start', '-WithQmx'), 'start again');
  assert.deepEqual(again.result, { step: 'start', status: 'ok', message: started, next: 'mail' }, again.stdout);
});

test('what stop says of the chat client’s channel is what became of it: closed, still open, or never touched because nothing was capturing; and a pause that does not hold fails the stop (2026-12-28, found in review)', { timeout: 900000 }, async (t) => {
  const four = { [WORKBENCH]: 'Ready', [WECOM]: 'Ready', [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' };
  // The capture was paused by hand before, as the skill's page on the channels says how: the tasks are there, nothing runs.
  const byHand = ready('qmx-stop-by-hand', { tasks: four });
  put(at(byHand.root, 'collectors/qmx/archive/collector-state.paused'), 'paused by hand\n');
  writeQmxNote(byHand.root, 'paused', QMX_REASONS.paused);
  const plain = wholesome(await run(byHand.root, '-Step', 'stop'), 'plain stop');
  assert.equal(plain.result.message, `${STOP_OK} 量子密信的采集现在没有在跑，它的计划任务还开着，5 分钟内会自己恢复，量子密信的窗口也会重新打开。要一起停，运行 -Step stop -WithQmx。`);
  const untouched = wholesome(await run(byHand.root, '-Step', 'stop', '-WithQmx'), 'stop -WithQmx');
  assert.equal(untouched.result.message, `${STOP_OK} 量子密信这一路本来就没有在采集：暂停记号留下了，它的计划任务停用了，量子密信的窗口没有动。要连它一起再用，运行 -Step start -WithQmx。`);
  assert.ok(said(untouched).includes('量子密信这一路本来就没有在采集，暂停记号留下了。'), untouched.stdout);
  assert.deepEqual(tasksOf(byHand.root), { [WORKBENCH]: 'Disabled', [WECOM]: 'Disabled', [ARCHIVE_TASK]: 'Disabled', [WATCHDOG_TASK]: 'Disabled' });
  // Both tasks of the channel disabled, as a stop with the switch leaves them, and nothing capturing: a plain stop says
  // that, and not that the two tasks are still on (found in review on 2026-12-28, a second time).
  const again = wholesome(await run(byHand.root, '-Step', 'stop'), 'plain stop again');
  assert.equal(again.result.message, `${STOP_OK} 量子密信这一路的采集是暂停的，它的两个计划任务停用着。要连它一起再用，运行 -Step start -WithQmx。`);

  // The client the collector started did not close by itself (the launcher ends with 3): paused all the same, and said so.
  const open = ready('qmx-stop-open', { start: true, pauseExit: 3, tasks: four });
  t.after(() => endQmxCollector(open.root));
  assert.equal((await run(open.root, '-Step', 'qmx')).result.status, 'ok');
  const stillOpen = wholesome(await run(open.root, '-Step', 'stop', '-WithQmx'), 'still open');
  assert.equal(stillOpen.result.message, `${STOP_OK} 量子密信的采集暂停了：它的计划任务停用了。量子密信的窗口还没有自己关掉，可以直接关掉它，登录状态还在。要连它一起再用，运行 -Step start -WithQmx。`);
  assert.equal(alive(collectorOf(open.root)), false, 'the collector still runs after the stop');

  // The pause does not hold (the launcher ends with 2): the stop fails, the two tasks of the channel stay as they were, and the collector runs.
  const stuck = ready('qmx-stop-stuck', { start: true, pauseExit: 2, tasks: four });
  t.after(() => endQmxCollector(stuck.root));
  assert.equal((await run(stuck.root, '-Step', 'qmx')).result.status, 'ok');
  const failed = wholesome(await run(stuck.root, '-Step', 'stop', '-WithQmx'), 'stuck');
  assert.equal(failed.status, 1);
  assert.equal(failed.result.message, '量子密信采集器的启动器没有跑完：[qmx] the collector is still running: the capture is not paused.');
  assert.equal(alive(collectorOf(stuck.root)), true, 'the collector was ended although its launcher could not end it');
  assert.deepEqual(tasksOf(stuck.root), { [WORKBENCH]: 'Disabled', [WECOM]: 'Disabled', [ARCHIVE_TASK]: 'Ready', [WATCHDOG_TASK]: 'Ready' });
});

test('where the step fails after it started a collector and the collector cannot be paused, the tasks are taken away and that is said too (2026-12-28, found in review)', { timeout: 900000 }, async (t) => {
  const { root } = ready('qmx-stuck-on-failure', { note: { state: 'error', reason: QMX_REASONS.error }, start: true, pauseExit: 2 });
  t.after(() => endQmxCollector(root));
  const answer = wholesome(await run(root, '-Step', 'qmx'), 'failure');
  assert.equal(answer.status, 1, answer.stdout);
  assert.equal(answer.result.message, `量子密信采集器没有采到（error）：${QMX_REASONS.error}${TAKEN_AWAY} 量子密信的采集器停不下来，这一路还在采：量子密信采集器的启动器没有跑完：[qmx] the collector is still running: the capture is not paused.`);
  assert.deepEqual(tasksOf(root), {});
  assert.equal(alive(collectorOf(root)), true, 'the collector that could not be paused was ended by something else');
});

test('uninstall pauses a collector of the chat client’s channel that runs with no task of it there, and says nothing of tasks (2026-12-28, found in review)', { timeout: 900000 }, async (t) => {
  // What a first run that failed in the middle can leave: the collector, and no task.
  const { root } = ready('qmx-uninstall-collector', { tasks: { [WORKBENCH]: 'Ready' } });
  const stray = qmxCollectorStandIn(root);
  t.after(() => end(stray));
  await settled();
  const cleaned = wholesome(await run(root, '-Step', 'uninstall'), 'uninstall');
  assert.equal(cleaned.result.message, UNINSTALL_OK, cleaned.stdout);
  assert.deepEqual(launcherAsked(root), [PAUSED], 'the collector that runs was not paused');
  assert.ok(said(cleaned).includes('量子密信的采集暂停了。'), cleaned.stdout);
});
