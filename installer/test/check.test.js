// -Step check through powershell.exe, in a fixture root: what passes, and each line it fails with.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, renameSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { ORDER, REQUIRED, SUFFIX, book, end, makeRoot, put, runSetup, settled, stateFile, tasksOf, text, workbenchStandIn } from './helpers.js';

const MB = 1024 * 1024;
const SUFFIXED = ['-TaskSuffix', SUFFIX];
/** Every step of the order of a first install, and of what is run when it is wanted; qmx (the channel of the chat client) is a step of its own. */
const STEPS = ORDER.map(([one]) => one).concat(['stop', 'update', 'uninstall']);
/** The names the usage sentence lists: every step there is. */
const LISTED = STEPS.concat(['qmx']);

/** Says of one run what is true of every run of the installer, and answers the run. @param {Awaited<ReturnType<runSetup>>} run @param {string} name */
function wholesome(run, name) {
  assert.equal(run.stderr, '', `${name}: the error stream holds something:\n${run.stderr}`);
  assert.deepEqual(Object.keys(run.result).sort(), ['message', 'next', 'status', 'step'], name);
  assert.ok(run.stdout.trimEnd().endsWith(`gzt-result: ${JSON.stringify(run.result)}`), `${name}: the answer is the last line, once\n${run.stdout}`);
  for (const line of run.stdout.split(/\r?\n/u).filter((one) => one !== '' && !one.startsWith('gzt-result:'))) {
    assert.ok(line.startsWith('[gzt] '), `${name}: a line for nobody:\n${line}`);
  }
  return run;
}

/** The answer is a failure with exit code 1, and its sentence says what it is about. */
function failed(run, about, name) {
  wholesome(run, name);
  assert.equal(run.status, 1, `${name}: exit code`);
  assert.equal(run.result.status, 'fail', `${name}: ${run.result.message}`);
  assert.equal(run.result.next, '', name);
  for (const words of [].concat(about)) assert.ok(run.result.message.includes(words), `${name}: the sentence does not say "${words}": ${run.result.message}`);
  return run;
}

/** The answer is ok with exit code 0. */
function passed(run, name) {
  wholesome(run, name);
  assert.equal(run.status, 0, `${name}: exit code`);
  assert.equal(run.result.status, 'ok', `${name}: ${run.result.message}`);
  return run;
}

/** The lines of a run that are for the person, without the mark. */
const said = (run) => run.stdout.split(/\r?\n/u).filter((line) => line.startsWith('[gzt] ')).map((line) => line.slice('[gzt] '.length));

test('check passes on a root that came out of the bootstrap whole, and names the step after it', { timeout: 240000 }, async () => {
  const root = makeRoot('check-pass');
  const run = passed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), 'check');
  assert.deepEqual(run.result, { step: 'check', status: 'ok', message: run.result.message, next: 'runtime' });
  assert.ok(said(run)[0].includes(root), 'the root is named first');
  assert.equal((await runSetup(root, ['-Step', 'CHECK', ...SUFFIXED])).result.status, 'ok', 'the name of a step is asked for in any case');
  // It is read-only: nothing was written down for a later run.
  assert.equal(text(stateFile(root)), undefined, 'check wrote the progress file');
});

test('each file the pre-check wants is asked for: one missing is the zip that did not come out whole', { timeout: 300000 }, async (t) => {
  for (const file of REQUIRED) {
    await t.test(file, async () => {
      const root = makeRoot('check-file-missing');
      // Moved aside, not removed: nothing is ever removed, not by a test either.
      const aside = `${path.join(root, file)}-moved`;
      mkdirSync(path.dirname(aside), { recursive: true });
      renameSync(path.join(root, file), aside);
      const name = file.replaceAll('/', '\\');
      const run = failed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), [name, '第三条命令'], file);
      assert.ok(said(run).some((line) => line.startsWith(`缺文件 ${name}。压缩包没有解压完整，把开头第三条命令（下载、核对、解压）重做一遍。`)), run.stdout);
    });
  }
});

test('the list of the bootstrap: one that is missing, and one that cannot be read', { timeout: 240000 }, async () => {
  const root = makeRoot('check-manifest');
  const list = path.join(root, '.gzt-setup', 'RELEASES.md');
  renameSync(list, `${list}-moved`);
  failed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), ['RELEASES.md', '第二条命令'], 'missing');
  put(list, '| component | version | url | sha256 |\n|---|---|---|---|\n| gzt | 0.1.0 | https://example.invalid/x.zip | not-a-hash |\n');
  const broken = failed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), ['RELEASES.md', '第二条命令', '64 hexadecimal'], 'broken');
  assert.equal(text(stateFile(root)), undefined, 'still read-only');
});

test('what the machine is asked, and each answer that stops the pre-check', { timeout: 300000 }, async (t) => {
  const cases = [
    ['an old system', { OsMajor: 6, Is64Bit: true }, '64'],
    ['a 32-bit system', { Is64Bit: false }, '64'],
    ['an old PowerShell', { PowerShellMajor: 4, PowerShellMinor: 0 }, 'PowerShell'],
    ['a session without a desktop', { Interactive: false }, '窗口'],
    ['a root on a network drive', { DriveNetwork: true }, '网络'],
    ['a drive with little room', { DriveFreeBytes: 500 * MB }, 'MB'],
    ['a machine short of memory', null, '关掉一些程序'],
  ];
  for (const [name, facts, words] of cases) {
    await t.test(name, async () => {
      const root = makeRoot('check-machine');
      book(root, facts === null ? { freeMemoryBytes: 600 * MB } : { facts });
      const run = failed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), words, name);
      // Everything else is in order: the problem once, and the sentence of the answer.
      // The root, what stands so far (nothing), the problem once, and the sentence of the answer.
      const lines = said(run);
      assert.equal(lines.length, 4, `${name}: the root, what stands, the problem, the sentence\n${run.stdout}`);
      assert.ok(lines[2].includes(words), `${name}: ${lines[2]}`);
      assert.ok(lines[3].startsWith(lines[2]), `${name}: the sentence of the answer carries the problem`);
    });
  }
});

test('a port of the workbench that another program owns fails the pre-check and names the way out; the workbench of this root on it does not', { timeout: 300000 }, async (t) => {
  const root = makeRoot('check-port');
  const port = 18700;
  put(path.join(root, 'config', 'app.json'), `{"port": ${port}}\n`);
  const others = { portOwners: { [port]: [4242] }, processes: { 4242: { name: 'chat-client.exe', commandLine: '"C:\\Program Files\\Chat\\chat-client.exe" --minimized' } } };
  book(root, others);
  const taken = failed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), [String(port), 'chat-client.exe', '-Step configure -Port '], 'taken');
  assert.ok(said(taken).some((line) => line.startsWith(`端口 ${port} 被别的程序占着（chat-client.exe (pid 4242)）`)), taken.stdout);
  // The way out is a port, and another one than the one that is taken.
  const way = /-Step configure -Port (\d+)/u.exec(taken.result.message);
  assert.ok(way, 'a free port is named');
  assert.notEqual(Number(way[1]), port);

  const standIn = workbenchStandIn(root);
  t.after(() => end(standIn));
  await settled();
  const mine = { name: 'node.exe', commandLine: `"${process.execPath}" --disable-warning=ExperimentalWarning --max-old-space-size=192 "${path.join(root, 'src', 'boot.js')}"` };
  // The same port with this root's workbench on it: said, and no problem.
  book(root, { portOwners: { [port]: [standIn.pid] }, processes: { [standIn.pid]: mine } });
  const ours = passed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), 'ours');
  assert.ok(said(ours).includes(`端口 ${port} 上是这个目录自己的工作台，不用处理。`), ours.stdout);
  // The same port, with the workbench of another root on it: another program.
  book(root, { ...others, portOwners: { [port]: [standIn.pid] }, processes: { [standIn.pid]: { name: 'node.exe', commandLine: '"node.exe" "D:\\elsewhere\\src\\boot.js"' } } });
  failed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), [`端口 ${port} 被别的程序占着`], 'another root');
  // A program the system cannot name is still a program on the port.
  book(root, { portOwners: { [port]: [4242] } });
  failed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), ['不知道是哪个程序'], 'unnamed');
});

test('a path with a space and characters outside ASCII passes, with one word of warning', { timeout: 240000 }, async () => {
  const root = makeRoot('根目录 with space');
  const run = passed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), 'space');
  assert.deepEqual(said(run).filter((line) => line.includes('提醒')), [`提醒：安装目录的路径里有空格或中文（${root}）。能用，但建议换一个只有字母和数字的路径。`]);
  const plain = passed(await runSetup(makeRoot('check-plain-path'), ['-Step', 'check', ...SUFFIXED]), 'plain');
  assert.equal(said(plain).some((line) => line.includes('提醒')), false, plain.stdout);
});

test('the pre-check says which steps stand, and stops on an update that was cut short until it is put back', { timeout: 240000 }, async () => {
  const root = makeRoot('check-state');
  assert.ok(said(passed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), 'none')).includes('还没有做完的步骤。'));
  put(stateFile(root), JSON.stringify({ schema: 1, taskSuffix: SUFFIX, steps: { runtime: { at: '2026-01-01T00:00:00+08:00', status: 'ok' }, signin: { at: '2026-01-01T00:01:00+08:00', status: 'needs_user' } }, window: null }));
  assert.ok(said(passed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), 'done')).includes('已经做完的步骤：runtime (ok), signin (needs_user)。'));
  // A file of progress that cannot be read is as good as none.
  put(stateFile(root), '{ not json');
  assert.ok(said(passed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), 'unreadable')).includes('还没有做完的步骤。'));
  const cut = path.join(root, '.gzt-setup', 'update-20260101-000000-01');
  put(path.join(cut, 'moved.txt'), '');
  const cutShort = failed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), ['update-20260101-000000-01', '-Step update'], 'cut short');
  assert.ok(said(cutShort).includes('上一次更新没有做完，记录在 .gzt-setup\\update-20260101-000000-01 里。先运行 -Step update，它会把那一次的改动退回去，再重新更新。'), cutShort.stdout);
  put(path.join(cut, 'finished.txt'), '');
  passed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), 'finished');
});

test('what cannot be meant on the command line is refused with the sentence that says so', { timeout: 400000 }, async (t) => {
  const root = makeRoot('check-usage');
  const cases = [
    { args: [], words: ['没有给 -Step'], lists: true },
    { args: ['nope'], words: ['没有「nope」这一步'], lists: true },
    { args: ['models'], words: ['没有「models」这一步'], lists: true },
    { args: ['check', '-Done'], words: ['-Done 只跟在 signin、mail、wecom 和 qmx 后面'], lists: true },
    { args: ['check', '-Server', 'imap.example.invalid'], words: ['-Server 只跟在 mail 后面'], lists: true },
    { args: ['check', '-Port', '17801'], words: ['-Port 只跟在 configure 后面'], lists: true },
    { args: ['configure', '-Port', 'abc'], words: ['「abc」'] },
    { args: ['configure', '-Port', '70000'], words: ['「70000」'] },
    { args: ['configure', '-Port', '0'], words: ['「0」'] },
    { args: ['configure', '-Port', '-1'], words: ['-1'] },
    { args: ['mail'], words: ['-Step mail -Server <地址>'] },
    { args: ['check', '-TaskSuffix', 'bad/suffix'], words: ['-TaskSuffix'] },
  ];
  for (const one of cases) {
    await t.test(one.args.join(' ') || '(no step)', async () => {
      const own = one.args.includes('-TaskSuffix');
      const run = failed(await runSetup(root, [...(one.args.length === 0 ? [] : ['-Step', ...one.args]), ...(own ? [] : SUFFIXED)]), one.words, 'usage');
      if (one.lists) for (const name of LISTED) assert.ok(run.result.message.includes(name), `the steps are listed: ${name} is missing`);
      // Refused before anything was done: no progress was written.
      assert.equal(text(stateFile(root)), undefined, 'a command line that cannot be meant wrote the progress file');
    });
  }
  // The channel of the chat client is a step of its own now: on a root without its collector it says what is missing.
  const qmx = failed(await runSetup(root, ['-Step', 'qmx', ...SUFFIXED]), ['找不到 collectors\\qmx\\collector\\provision.js'], 'qmx');
  assert.equal(qmx.result.message.includes('没有「qmx」这一步'), false);
  // What only the steps of that channel take is refused with every other.
  for (const one of [
    { args: ['check', '-ClientExe', 'D:\\apps\\chat.exe'], words: ['-ClientExe 只跟在 qmx 后面'], lists: true },
    { args: ['check', '-WithQmx'], words: ['-WithQmx 只跟在 stop 和 start 后面'], lists: true },
    { args: ['qmx', '-WithQmx'], words: ['-WithQmx 只跟在 stop 和 start 后面'], lists: true },
    { args: ['stop', '-ClientExe', 'D:\\apps\\chat.exe'], words: ['-ClientExe 只跟在 qmx 后面'], lists: true },
  ]) {
    await t.test(one.args.join(' '), async () => {
      const refused = failed(await runSetup(root, ['-Step', ...one.args, ...SUFFIXED]), one.words, 'usage');
      if (one.lists) for (const name of LISTED) assert.ok(refused.result.message.includes(name), `the steps are listed: ${name} is missing`);
      assert.equal(text(stateFile(root)), undefined, 'a command line that cannot be meant wrote the progress file');
    });
  }
  // And -WithQmx is for a root where that channel is connected.
  const notConnected = failed(await runSetup(root, ['-Step', 'stop', '-WithQmx', ...SUFFIXED]), ['量子密信这一路还没有接上，-WithQmx 用不上'], 'with the channel not connected');
  assert.equal(notConnected.result.message.includes('工作台已经停下'), false, 'the step did not run');
});

test('a root works with one suffix of tasks from its first step on', { timeout: 240000 }, async () => {
  const root = makeRoot('check-suffix');
  book(root, { tasks: { [`GztWorkbench${SUFFIX}`]: 'Ready' } });
  put(stateFile(root), JSON.stringify({ schema: 1, taskSuffix: SUFFIX, steps: { runtime: { at: '2026-01-01T00:00:00+08:00', status: 'ok' } }, window: null }));
  const other = failed(await runSetup(root, ['-Step', 'stop']), [`这个目录是带着任务后缀「${SUFFIX}」装的，这次给的是「(none)」`, `-TaskSuffix ${SUFFIX}`], 'another suffix');
  assert.equal(other.stdout.includes('工作台已经停下'), false, 'the step did not run');
  assert.deepEqual(tasksOf(root), { [`GztWorkbench${SUFFIX}`]: 'Ready' }, 'the tasks were not touched');
  // The same suffix is the one it works with.
  passed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), 'the same suffix');
});

test('a root that works without a suffix is not reached with one', { timeout: 240000 }, async () => {
  // Without the rehearsal the system is really asked, so the step is one that asks nothing.
  const root = makeRoot('check-suffix-none', { rehearsal: false });
  put(stateFile(root), JSON.stringify({ schema: 1, taskSuffix: '', steps: { runtime: { at: '2026-01-01T00:00:00+08:00', status: 'ok' } }, window: null }));
  const run = failed(await runSetup(root, ['-Step', 'qmx', ...SUFFIXED]), [`这次给的是「${SUFFIX}」`], 'a suffix on a root without one');
  assert.equal(run.result.message.includes('量子密信'), false, 'refused before the step ran');
});

test('when a step throws, the run still ends with its one line, and the reason is in it', { timeout: 240000 }, async () => {
  const root = makeRoot('check-throws');
  const common = path.join(root, 'installer', 'lib', 'common.ps1');
  put(common, `${text(common)}\nfunction Get-FreeMemoryBytes { throw 'a failure made up for the rehearsal' }\n`, { crlf: true });
  failed(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), ['安装脚本自己出错了，这一步没有做完：', 'a failure made up for the rehearsal'], 'throws');
  // A copy of the installer with a file of its own missing answers with the same shape, in the last resort.
  renameSync(path.join(root, 'installer', 'lib', 'common.ps1'), path.join(root, 'installer', 'lib', 'common-moved.ps1'));
  const broken = await runSetup(root, ['-Step', 'check', ...SUFFIXED]);
  wholesome(broken, 'no lib\\common.ps1');
  assert.equal(broken.status, 1);
  assert.equal(broken.result.status, 'fail');
  assert.match(broken.result.message, /installer could not start/iu);
  // Should a function inside the installer put out something besides its answer, nothing of it reaches the output:
  // the run still ends with its one line, and says that it failed.
  const stray = makeRoot('check-stray');
  const again = path.join(stray, 'installer', 'lib', 'common.ps1');
  put(again, `${text(again)}\nfunction Get-FreeMemoryBytes { 'a stray line made up for the rehearsal'; return 8589934592 }\n`, { crlf: true });
  const kept = await runSetup(stray, ['-Step', 'check', ...SUFFIXED]);
  wholesome(kept, 'stray');
  assert.equal(kept.status, 1);
  assert.equal(kept.result.status, 'fail');
  assert.equal(kept.stdout.includes('a stray line'), false, 'the stray line was kept back');
});

test('the installer as it is, with the real questions, answers in the same shape', { timeout: 240000 }, async () => {
  const root = makeRoot('check-real', { rehearsal: false });
  // On a port of the test's own: 17800 may be the workbench that really runs on this machine, and it is not asked.
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  put(path.join(root, 'config', 'app.json'), `{"port": ${port}}\n`);
  const run = wholesome(await runSetup(root, ['-Step', 'check', ...SUFFIXED]), 'real');
  assert.ok(['ok', 'fail'].includes(run.result.status), run.result.message);
  assert.equal(run.stdout.includes('被别的程序占着'), false, 'nothing of another workbench is said');
  assert.equal(run.status, run.result.status === 'ok' ? 0 : 1);
});
