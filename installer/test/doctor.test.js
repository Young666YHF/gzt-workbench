// -Step doctor through powershell.exe in a fixture root: everything in order, and each thing that is not; and that
// what comes out holds nothing that is the person's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, statSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SUFFIX, book, makeRoot, put, runSetup, text } from './helpers.js';
import { QMX_TASKS, REASONS, at, freePort, healthOn, withPassphrase, withRuntimeNode, withoutPassphrase } from './stage.js';

const WORKBENCH = `GztWorkbench${SUFFIX}`;
const COLLECTOR = `GztWecomArchive${SUFFIX}`;
const ACCOUNT = os.userInfo().username;
const said = (answer) => answer.stdout.split(/\r?\n/u).filter((line) => line.startsWith('[gzt] ')).map((line) => line.slice('[gzt] '.length));
const report = (root) => runSetup(root, ['-Step', 'doctor', '-TaskSuffix', SUFFIX], { timeout: 180000 });
const ARCHIVE = 'collectors/wecom/archive/wxwork_chat_archive.db';
const [ARCHIVE_TASK, WATCHDOG_TASK] = QMX_TASKS;

/** The note of a collector beside its archive. */
function note(root, channel, fields, folder = 'archive') {
  put(at(root, `collectors/${channel}/${folder}/collector-status.json`), JSON.stringify({ schema: 1, channel, clientVersion: '', at: new Date().toISOString(), ...fields }));
}

/** Four lines of the watchdog, as its own script writes them; the last two carry what is the person's. */
function watchdogLog(root) {
  put(
    at(root, 'logs/watchdog.log'),
    [
      `2026-12-24T10:00:00+08:00 started gzt (pid 4242); it answers the health check`,
      `2026-12-24T10:05:00+08:00 gzt (pid 4242) listens on 17800 but does not answer (asked 3 times): left alone this time`,
      `2026-12-24T10:10:00+08:00 note of ${path.join(os.homedir(), 'AppData', 'Local', 'Temp', 'one.log')} kept`,
      `2026-12-24T10:15:00+08:00 asked for ${process.env.USERDOMAIN ?? 'MACHINE'}\\${ACCOUNT}`,
    ].join('\n') + '\n',
  );
}

/** A root in which everything is in order, the health answer excepted (the test gives it on `port`). */
function soundRoot(name, port, { passphrase = true } = {}) {
  const root = withRuntimeNode(name);
  put(at(root, 'runtime/python/python.exe'), 'a stand-in, not a program\n');
  mkdirSync(at(root, 'node_modules'));
  put(at(root, 'web/dist/index.html'), '<!doctype html>\n');
  put(at(root, 'config/app.json'), JSON.stringify({ port, mail: { enabled: false, host: '', user: 'a.person@example.invalid' }, wecom: { enabled: true }, qmx: { enabled: false }, ai: { baseUrl: 'https://model.example.invalid', model: 'one-made-up' } }, null, 1));
  if (passphrase) withPassphrase(root);
  else withoutPassphrase(root);
  put(at(root, ARCHIVE), 'a stand-in for the archive');
  note(root, 'wecom', { state: 'ok', reason: '' });
  book(root, { tasks: { [WORKBENCH]: 'Ready', [COLLECTOR]: 'Ready' }, freeMemoryBytes: 3210 * 1024 * 1024 });
  watchdogLog(root);
  return root;
}

/** Nothing that is the person's is in what the installer wrote. */
function holdsNothingPersonal(answer) {
  for (const words of ['a.person', 'example.invalid', 'one-made-up', ACCOUNT, os.homedir().slice(3), process.env.USERDOMAIN ?? 'MACHINE']) {
    assert.equal(answer.stdout.toLowerCase().includes(words.toLowerCase()), false, `the report holds "${words}":\n${answer.stdout}`);
    assert.equal(answer.stderr.toLowerCase().includes(words.toLowerCase()), false, `the error stream holds "${words}":\n${answer.stderr}`);
  }
}

test('doctor on a root in which everything is in order: every line is there, and nothing that is the person\'s', { timeout: 300000 }, async (t) => {
  const port = await freePort();
  const health = await healthOn(port);
  t.after(() => health.close());
  const root = soundRoot('doctor-sound', port);
  const answer = await report(root);
  assert.equal(answer.status, 0, answer.stdout);
  assert.deepEqual(answer.result, { step: 'doctor', status: 'ok', message: '体检通过：工作台在运行，上面各项没有问题。', next: '' });
  const lines = said(answer);
  // When the archive was last written, in the time of this machine and to the minute. It is read from the file itself,
  // which is what the report reads: the run takes some seconds, and "now" taken after it may be the next minute already.
  const last = statSync(at(root, ARCHIVE)).mtime;
  const pad = (number) => String(number).padStart(2, '0');
  const written = `${last.getFullYear()}-${pad(last.getMonth() + 1)}-${pad(last.getDate())} ${pad(last.getHours())}:${pad(last.getMinutes())}`;
  const expected = [
    `安装目录：${root}`,
    '工作台版本：0.1.0（清单上的版本：0.1.0）',
    'Node：已安装，版本 v22.23.4',
    'Python：已安装',
    '依赖：已安装（node_modules 在）',
    '依赖检查（scripts\\check-native.js）：通过',
    '前端页面：已构建（web\\dist\\index.html 在）',
    '配置：config\\app.json 在。开着的通道：企业微信。关着的：邮箱、量子密信。',
    '登录口令：已设置',
    `端口 ${port}：工作台在运行，健康检查有应答`,
    `计划任务 ${WORKBENCH}：已登记，启用着`,
    `计划任务 ${COLLECTOR}：已登记，启用着`,
    `企业微信这一路：归档库 ${at(root, ARCHIVE)}，最后写入 ${written}`,
    '企业微信这一路：采集器最后一次运行采到了。',
    '看护日志（logs\\watchdog.log）的最后 3 行：',
    '  2026-12-24T10:05:00+08:00 gzt (pid 4242) listens on 17800 but does not answer (asked 3 times): left alone this time',
    `  2026-12-24T10:10:00+08:00 note of %USERPROFILE%\\AppData\\Local\\Temp\\one.log kept`,
    '  2026-12-24T10:15:00+08:00 asked for %USERDOMAIN%\\%USERNAME%',
    '空闲内存：3210 MB',
    '体检通过：工作台在运行，上面各项没有问题。',
  ];
  assert.deepEqual(lines, expected);
  holdsNothingPersonal(answer);
  // It is read-only: nothing was written down, and no page of a browser was asked for.
  assert.equal(text(at(root, '.gzt-setup/state.json')), undefined, 'the progress file was written');
  assert.equal(text(at(root, '.gzt-setup/stub-browser.log')), undefined, 'a browser was opened');
});

test('doctor says each thing that is not in order, and its summary names what comes first', { timeout: 600000 }, async (t) => {
  const port = await freePort();
  const health = await healthOn(port);
  t.after(() => health.close());
  const summary = '体检没有通过：';

  // Nothing answers on the port: the workbench is not running.
  await health.close();
  const silentRoot = soundRoot('doctor-silent', port);
  const silent = await report(silentRoot);
  assert.equal(silent.status, 1);
  assert.equal(silent.result.message, `${summary}工作台没有在运行，或者没有应答（端口 ${port}）`);
  assert.ok(said(silent).includes(`端口 ${port}：没有程序在监听，工作台没有在运行（运行 -Step start）`));

  // Another program owns the port.
  book(silentRoot, { portOwners: { [port]: [4242] }, processes: { 4242: { name: 'chat-client.exe', commandLine: '"C:\\Program Files\\Chat\\chat-client.exe"' } } });
  const taken = await report(silentRoot);
  assert.ok(said(taken).includes(`端口 ${port}：被别的程序占着（chat-client.exe (pid 4242)）`));
  assert.equal(taken.result.message, `${summary}工作台没有在运行，或者没有应答（端口 ${port}）`);

  // The workbench answers, and other things are not in order: said one by one, and the first is in the summary.
  const again = await healthOn(port);
  t.after(() => again.close());
  const root = soundRoot('doctor-broken', port, { passphrase: false });
  renameSync(at(root, 'runtime/node'), at(root, 'runtime/node-moved'));
  renameSync(at(root, 'node_modules'), at(root, 'node_modules-moved'));
  renameSync(at(root, 'web/dist/index.html'), at(root, 'web/dist/index-moved.html'));
  renameSync(at(root, ARCHIVE), `${at(root, ARCHIVE)}-moved`);
  note(root, 'wecom', { state: 'waiting_client', reason: REASONS.waiting_client });
  book(root, { tasks: { [COLLECTOR]: 'Disabled' }, portOwners: { [port]: [4242] }, processes: { 4242: { name: 'node.exe', commandLine: `"node.exe" "${at(root, 'src/boot.js')}"` } } });
  // ...with the health answer of the test, the port is this root's own workbench's.
  const broken = await report(root);
  assert.equal(broken.status, 1);
  const lines = said(broken);
  for (const line of [
    'Node：没有安装（运行 -Step runtime）',
    '依赖：没有安装（运行 -Step deps）',
    '依赖检查（scripts\\check-native.js）：没有跑，缺 Node 或依赖',
    '前端页面：没有构建（运行 -Step build）',
    '登录口令：还没有设置（运行 -Step signin）',
    `计划任务 ${COLLECTOR}：已停用`,
    `企业微信这一路：归档库还没有建出来（${at(root, ARCHIVE)}）`,
    `企业微信这一路：采集器没有采到（waiting_client）。${REASONS.waiting_client}`,
    '企业微信这一路：多半是还没有打开企业微信，或者还没有登录。打开并登录，15 分钟内会自动接上。',
  ]) {
    assert.ok(lines.includes(line), `${line}\n${broken.stdout}`);
  }
  assert.equal(broken.result.message, `${summary}Node 没有安装`);
  holdsNothingPersonal(broken);
});

test('doctor takes a collector that wrote nothing for half an hour as not running, and says of the tasks that are not there', { timeout: 300000 }, async (t) => {
  const port = await freePort();
  const health = await healthOn(port);
  t.after(() => health.close());
  const root = soundRoot('doctor-stale', port);
  note(root, 'wecom', { state: 'ok', reason: '', at: new Date(Date.now() - 60 * 60000).toISOString() });
  book(root, { tasks: {} });
  const answer = await report(root);
  assert.equal(answer.status, 1);
  assert.equal(answer.result.message, `体检没有通过：计划任务 ${COLLECTOR} 没有登记`);
  const lines = said(answer);
  assert.ok(lines.includes('企业微信这一路：采集器最后一次运行采到了。'), 'a note that is ok is ok, whenever it was written');
  renameSync(at(root, 'logs/watchdog.log'), at(root, 'logs/watchdog-moved.log'));
  note(root, 'wecom', { state: 'error', reason: REASONS.error, at: new Date(Date.now() - 60 * 60000).toISOString() });
  const stale = await report(root);
  assert.ok(said(stale).includes('企业微信这一路：采集器有 30 分钟没有写出新的结果了，多半是没有在运行。'));
  assert.ok(said(stale).includes('看护日志（logs\\watchdog.log）还没有内容。'));
});

test('doctor stops on an update that was cut short, and of a root that was only begun it says what is missing', { timeout: 300000 }, async () => {
  const bare = makeRoot('doctor-bare');
  const answer = await report(bare);
  assert.equal(answer.status, 1);
  const lines = said(answer);
  for (const line of ['工作台版本：0.1.0（清单上的版本：0.1.0）', 'Node：没有安装（运行 -Step runtime）', 'Python：没有安装（运行 -Step runtime）', '依赖：没有安装（运行 -Step deps）', '前端页面：没有构建（运行 -Step build）', '配置：没有 config\\app.json（运行 -Step configure）', `计划任务 ${WORKBENCH}：没有登记`, `计划任务 ${COLLECTOR}：没有登记`]) {
    assert.ok(lines.includes(line), `${line}\n${answer.stdout}`);
  }
  assert.ok(answer.result.message.startsWith('体检没有通过：工作台没有在运行，或者没有应答（端口 17800）'), answer.result.message);
  const cut = at(bare, '.gzt-setup/update-20260101-000000-01');
  put(path.join(cut, 'moved.txt'), `${at(bare, 'src/a.js')}\t${path.join(cut, 'old', 'src', 'a.js')}\n`);
  const unfinished = await report(bare);
  assert.ok(said(unfinished).includes('上一次更新没有做完，记录在 .gzt-setup\\update-20260101-000000-01 里。先运行 -Step update，它会把那一次的改动退回去，再重新更新。'));
});

/** The sound root with the channel of the chat client on too: its single archive task and its note in the state given. */
function qmxOn(root, state, reason = '') {
  const settings = JSON.parse(text(at(root, 'config/app.json')));
  settings.qmx = { enabled: true };
  put(at(root, 'config/app.json'), JSON.stringify(settings));
  book(root, { tasks: { [WORKBENCH]: 'Ready', [COLLECTOR]: 'Ready', [ARCHIVE_TASK]: 'Ready' }, freeMemoryBytes: 3210 * 1024 * 1024 });
  note(root, 'qmx', { state, reason });
}

test('doctor checks QMX single archive task, archive DB, and local-DB collector states', { timeout: 600000 }, async (t) => {
  const port = await freePort();
  const health = await healthOn(port);
  t.after(() => health.close());

  // Healthy QMX with single GztQmxArchive (no GztQmxWatchdog required)
  const healthyRoot = soundRoot('doctor-qmx-ok', port);
  put(at(healthyRoot, 'collectors/qmx/archive/zdxlz_chat_archive.db'), 'a stand-in for the archive');
  qmxOn(healthyRoot, 'ok');
  const okAns = await report(healthyRoot);
  assert.equal(okAns.status, 0, okAns.stdout);
  assert.ok(said(okAns).includes(`计划任务 ${ARCHIVE_TASK}：已登记，启用着`));
  assert.equal(said(okAns).some((line) => line.includes(WATCHDOG_TASK)), false, 'absent legacy watchdog is not reported');

  // no_account gives login hint; error gives no extra hint
  const hints = {
    no_account: '量子密信这一路：打开并登录量子密信，1 分钟内会自动接上。',
    error: null,
  };
  for (const [state, hint] of Object.entries(hints)) {
    const root = soundRoot(`doctor-qmx-${state}`, port);
    put(at(root, 'collectors/qmx/archive/zdxlz_chat_archive.db'), 'a stand-in for the archive');
    qmxOn(root, state, 'a reason made up for the test');
    const answer = await report(root);
    assert.equal(answer.status, 1);
    const saidOfIt = said(answer).filter((line) => line.startsWith('量子密信这一路：') && !line.includes('采集器没有采到') && !line.includes('归档库'));
    assert.deepEqual(saidOfIt, hint === null ? [] : [hint], `${state}\n${answer.stdout}`);
  }

  // Missing archive DB is reported as a problem immediately
  const missingDb = soundRoot('doctor-qmx-missing-db', port);
  qmxOn(missingDb, 'ok');
  const missAns = await report(missingDb);
  assert.equal(missAns.status, 1, missAns.stdout);
  assert.equal(missAns.result.message, '体检没有通过：量子密信这一路的归档库还没有建出来');
});
