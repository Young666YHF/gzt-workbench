// -Step wecom through powershell.exe in a fixture root, against a stand-in of the collector that writes each of its
// notes in turn. What the collector prints is never shown by the installer; the facts come from the note.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import path from 'node:path';
import { SUFFIX, book, bookFile, end, makeRoot, notes, put, putNode, runSetup, settled, tasksOf, text, workbenchStandIn } from './helpers.js';
import { COLLECTOR, REASONS, freePort, healthOn, shortCollectorWait, wecomRoot } from './stage.js';

const at = (root, relative) => path.join(root, ...relative.split('/'));
const said = (answer) => answer.stdout.split(/\r?\n/u).filter((line) => line.startsWith('[gzt] ')).map((line) => line.slice('[gzt] '.length));
const run = (root, ...args) => runSetup(root, [...args, '-TaskSuffix', SUFFIX], { timeout: 180000 });
const TASK = `GztWecomArchive${SUFFIX}`;
// A channel that could not be connected leaves no recurring task behind: each failure's message ends with this.
const TAKEN_AWAY = ' 采集器的计划任务没有留下，已经撤掉。';
const enabled = (root) => JSON.parse(text(at(root, 'config/app.json')) ?? '{}').wecom?.enabled;
/** The marks the stand-in prints, which must never reach the installer's output. */
const MARKS = ['ACCOUNT-MARKER-7f3a', 'TRACEBACK-MARKER', 'a-file.py', 'SYNC OK'];

/** One run of the step with the collector writing `collector`; says of the output that none of the collector's is in it. */
async function collecting(t, name, collector, args = []) {
  const root = wecomRoot(name, collector);
  putNode(root);
  const answer = await run(root, '-Step', 'wecom', ...args);
  for (const mark of MARKS) {
    assert.equal(answer.stdout.includes(mark), false, `${name}: the collector's "${mark}" is in the output`);
    assert.equal(answer.stderr.includes(mark), false, `${name}: the collector's "${mark}" is in the error stream`);
  }
  assert.equal(answer.stderr, '', `${name}: the error stream holds something`);
  // It was kept, though, where a person can read it: the log of the run.
  assert.ok(text(at(root, '.gzt-setup/wecom-run.log')).includes('ACCOUNT-MARKER-7f3a'), `${name}: the log of the run holds what the collector printed`);
  const asked = notes(root, 'wecom-register-task').map((one) => one.parameters);
  assert.deepEqual(asked[0], { Action: 'install', PythonW: at(root, 'runtime/python/pythonw.exe'), TaskName: TASK }, `${name}: the task was registered first, with the name and the interpreter of this root`);
  if (answer.result.status === 'fail') {
    // A channel that could not be connected leaves no recurring task behind.
    assert.deepEqual(asked.slice(1).map((one) => [one.Action, one.TaskName]), [['uninstall', TASK]], `${name}: and is taken away again when it did not connect`);
    assert.equal(tasksOf(root)[TASK], undefined, `${name}: no task is left`);
  } else {
    assert.equal(asked.length, 1, `${name}: only the registration, nothing taken away`);
    assert.equal(tasksOf(root)[TASK], 'Ready');
  }
  return { root, answer };
}

test('wecom: the collector answers ok, and the channel is switched on', { timeout: 600000 }, async (t) => {
  const { root, answer } = await collecting(t, 'wecom-ok', { state: 'ok' });
  assert.deepEqual(answer.result, { step: 'wecom', status: 'ok', message: '企业微信这一路接上了：采集器采到了，通道已经打开。工作台启动以后，这一路开始同步。', next: 'autostart' }, answer.stdout);
  assert.equal(enabled(root), true);
  assert.equal(JSON.parse(text(at(root, '.gzt-setup/state.json'))).steps.wecom.status, 'ok');
  assert.deepEqual(said(answer).slice(0, 2), [`计划任务 ${TASK} 登记好了，每 15 分钟采一次。`, '企业微信采集器跑第一次，请稍等。']);
  // The collector was run once, by hand, from the root, named with its script and --verbose: what the rehearsal put in
  // front (its stand-in) stands where the installer gives the embedded Python its -X utf8.
  assert.deepEqual(notes(root, 'collector').map((one) => one.parameters.argv), [[at(root, 'collectors/wecom/wxwork_archive_sync.py'), '--verbose']]);
  assert.equal(notes(root, 'collector')[0].parameters.cwd, root);
  assert.deepEqual(notes(root, 'collector')[0].parameters.flags, ['--require', at(root, '.gzt-setup/collector-stand-in.cjs')]);
  // A task that was there is said to be there.
  const known = wecomRoot('wecom-ok-again', { state: 'ok' });
  book(known, { tasks: { [TASK]: 'Ready' }, collector: { state: 'ok' }, collectorStub: at(known, '.gzt-setup/collector-stand-in.cjs') });
  const again = await run(known, '-Step', 'wecom');
  assert.equal(again.result.status, 'ok', again.stdout);
  assert.equal(said(again)[0], `计划任务 ${TASK} 以前就登记过，这次重新登记了一遍。`);
  });

test('wecom: a client that is not open or not signed in is something for the person to do, and the channel stays off', { timeout: 900000 }, async (t) => {
  for (const state of ['waiting_client', 'no_account', 'key_not_found']) {
    const { root, answer } = await collecting(t, `wecom-${state}`, { state, reason: REASONS[state] });
    assert.equal(answer.status, 2, `${state}: ${answer.stdout}`);
    assert.equal(answer.result.status, 'needs_user', state);
    assert.equal(answer.result.message, `${REASONS[state]}。请打开企业微信并登录，弄好了告诉我。`, state);
    assert.equal(enabled(root), undefined, `${state}: the channel was not switched on`);
  }
});

test('wecom: a client version the collector cannot read is a failure in the collector\'s own words', { timeout: 600000 }, async (t) => {
  const { root, answer } = await collecting(t, 'wecom-unsupported', { state: 'key_not_found', reason: REASONS.unsupported });
  assert.equal(answer.status, 1);
  assert.equal(answer.result.message, REASONS.unsupported + TAKEN_AWAY, 'the reason, as it stands, with the note that no task is left');
  assert.equal(enabled(root), undefined);
});

test('wecom: an error, a note that is not there or is from a run before, a run that does not end, and a state nobody knows', { timeout: 900000 }, async (t) => {
  const cases = [
    ['wecom-error', { state: 'error', reason: REASONS.error, exit: 1 }, `企业微信采集器出错了：${REASONS.error}`],
    ['wecom-none', { state: 'none', exit: 0 }, '企业微信采集器跑完了，但没有写出这一回的结果（collectors\\wecom\\archive\\collector-status.json）。过一会儿运行 -Step wecom -Done 再试。'],
    ['wecom-stale', { state: 'ok', stale: true, exit: 1 }, '企业微信采集器跑完了，但没有写出这一回的结果（collectors\\wecom\\archive\\collector-status.json）。过一会儿运行 -Step wecom -Done 再试。'],
    ['wecom-unknown', { state: 'degraded', reason: '部分会话收不到正文。', exit: 0 }, '企业微信采集器的结果里写着不认识的状态（degraded）：部分会话收不到正文。'],
  ];
  for (const [name, collector, message] of cases) {
    const { root, answer } = await collecting(t, name, collector);
    assert.equal(answer.status, 1, `${name}: ${answer.stdout}`);
    assert.equal(answer.result.message, message + TAKEN_AWAY, name);
    assert.equal(enabled(root), undefined, `${name}: the channel was not switched on`);
  }
  // A run that does not end is given up on.
  const root = wecomRoot('wecom-sleep', { state: 'ok', sleep: 20000 });
  shortCollectorWait(root);
  const slow = await run(root, '-Step', 'wecom');
  assert.equal(slow.result.status, 'fail', slow.stdout);
  assert.equal(slow.result.message, '企业微信采集器跑了 10 分钟还没有结束，就把它结束了。过一会儿运行 -Step wecom -Done 再试。' + TAKEN_AWAY);
  assert.equal(enabled(root), undefined);
  assert.equal(slow.stdout.includes('ACCOUNT-MARKER'), false);
});

test('wecom -Done is the same step, and where the workbench runs it is started again', { timeout: 600000 }, async (t) => {
  const { root } = await collecting(t, 'wecom-restart', { state: 'ok' }, ['-Done']);
  const port = await freePort();
  const health = await healthOn(port);
  t.after(() => health.close());
  put(at(root, 'config/app.json'), JSON.stringify({ port, wecom: { enabled: false } }));
  const standIn = workbenchStandIn(root);
  t.after(() => end(standIn));
  await settled();
  const answer = await run(root, '-Step', 'wecom');
  assert.deepEqual(answer.result, { step: 'wecom', status: 'ok', message: '企业微信这一路接上了：采集器采到了，通道已经打开。工作台已经重新启动。', next: 'autostart' }, answer.stdout);
  assert.notEqual(standIn.exitCode, null, 'the workbench that ran was ended');
  assert.equal(notes(root, 'ensure').length, 1, 'and the watchdog was asked to start it again');
  const settings = JSON.parse(text(at(root, 'config/app.json')));
  assert.deepEqual(settings, { port, wecom: { enabled: true } }, 'the channel was switched on and nothing else was written');
});

test('wecom without the embedded Python or the collector is a failure that names the step or the command', { timeout: 600000 }, async () => {
  const bare = makeRoot('wecom-bare');
  const noPython = await run(bare, '-Step', 'wecom');
  assert.equal(noPython.result.status, 'fail');
  assert.equal(noPython.result.message, '找不到 runtime\\python 里的 python.exe 或 pythonw.exe，企业微信采集器要用它们。先运行 -Step runtime。');
  const root = wecomRoot('wecom-noscript');
  const moved = `${at(root, 'collectors/wecom/wxwork_archive_sync.py')}-moved`;
  renameSync(at(root, 'collectors/wecom/wxwork_archive_sync.py'), moved);
  const noScript = await run(root, '-Step', 'wecom');
  assert.equal(noScript.result.status, 'fail');
  assert.equal(noScript.result.message, '找不到 collectors\\wecom\\wxwork_archive_sync.py。压缩包没有解压完整，把开头第三条命令重做一遍。');
});
