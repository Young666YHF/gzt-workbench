// -Step update through powershell.exe in a fixture root: the new version is a zip made for the test and served by a
// server of its own; the list on GitHub is answered from a file; the workbench, the tasks and the health answer are
// the rehearsal's. What the swap keeps, what it puts aside, and what it puts back when something fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { SUFFIX, book, bookFile, end, filesUnder, githubFile, githubList, makeRoot, manifest, notes, put, runSetup, settled, sha256, tasksOf, text, workbenchStandIn, zipOf } from './helpers.js';
import { CHECK_STUB, NPM_STUB, QMX_LAUNCHER, QMX_TASKS, at, endQmxCollector, freePort, healthOn, qmxCollectorStandIn, withRuntimeNode } from './stage.js';

const REPO = 'example-owner/gzt';
/** The second of the two addresses of GitHub the update reads the list from. */
const apiList = (repo) => `https://api.github.com/repos/${repo}/contents/RELEASES.md`;
const WORKBENCH = `GztWorkbench${SUFFIX}`;
const COLLECTOR = `GztWecomArchive${SUFFIX}`;
const run = (root, ...args) => runSetup(root, [...args, '-TaskSuffix', SUFFIX], { timeout: 300000 });
const said = (answer) => answer.stdout.split(/\r?\n/u).filter((line) => line.startsWith('[gzt] ')).map((line) => line.slice('[gzt] '.length));
const versionOf = (root) => JSON.parse(text(at(root, 'package.json'))).version;
const updateFolders = (root) => filesUnder(path.join(root, '.gzt-setup')).filter((file) => file.startsWith('update-') || file.startsWith('update-')).filter((file) => /^update-[^/]+/u.test(file)).map((file) => file.split('/')[0]).filter((one, index, all) => all.indexOf(one) === index);
const there = (file) => text(file) !== undefined;

/** What the installed version has and the new one keeps: the folders that are the person's. */
function withKeptFolders(root, port) {
  put(at(root, 'runtime/python/python.exe'), 'a stand-in, not a program\n');
  mkdirSync(at(root, 'runtime/python/Lib/site-packages/Crypto'), { recursive: true });
  mkdirSync(at(root, 'node_modules/a-package-made-up'), { recursive: true });
  // The three parts of the runtime are installed as the list has them (the hashes the list of the fixtures gives), so
  // that the runtime is a no-op of the update unless a test changes them.
  const parts = { node: '22.23.4', python: '3.12.10', pycryptodome: '3.23.0' };
  put(at(root, '.gzt-setup/installed.json'), `${JSON.stringify({ schema: 1, components: Object.fromEntries(Object.entries(parts).map(([name, version]) => [name, { version, sha256: sha256(`made up for ${name}`), at: '2026-12-24T00:00:00+08:00' }])) }, null, 1)}\n`);
  put(at(root, 'web/dist/index.html'), '<!doctype html>\n');
  put(at(root, 'config/app.json'), JSON.stringify({ port, mail: { enabled: true, host: 'imap.example.invalid', user: 'a.person@example.invalid' } }, null, 1));
  put(at(root, 'secrets/secrets.json'), '{"mail":{"clientPassword":"made-up-for-the-test"}}\n');
  put(at(root, 'data/gzt.db'), 'a stand-in for the database');
  put(at(root, 'logs/app.log'), 'a line of the log\n');
  put(at(root, 'collectors/wecom/archive/wxwork_chat_archive.db'), 'a stand-in for the archive');
  put(at(root, 'collectors/wecom/archive/collector-status.json'), '{"state":"ok"}');
  put(at(root, 'collectors/wecom/keys/a-key-made-up.rawkey'), 'a stand-in for a key\n');
  put(at(root, 'collectors/qmx/config.json'), '{"a":"made-up setting"}\n');
  put(at(root, 'collectors/qmx/tap/0001.json'), '{}');
  put(at(root, 'collectors/legacy/kept.txt'), 'a folder the new version does not have\n');
}

/** What the installed version has and the new version drops. */
function withDroppedFiles(root) {
  put(at(root, 'src/boot.js'), '// the boot of the old version\n');
  put(at(root, 'src/old.js'), '// dropped by the new version\n');
  put(at(root, 'docs/old.md'), '# dropped\n');
  put(at(root, 'README.md'), '# the readme of the old version\n');
  put(at(root, 'collectors/wecom/old-helper.py'), '# dropped\n');
}

/** The zip of the new version: the installer and the stand-ins as a fixture root has them, with what the new version adds. */
function zipOfNew(version, { build = undefined, qmx = false } = {}) {
  const staging = withRuntimeNode('update-new-tree');
  put(at(staging, 'package.json'), `${JSON.stringify({ name: 'gzt', version, private: true, type: 'module', scripts: { 'check:deps': 'node scripts/check-native.js' } }, null, 2)}\n`);
  put(at(staging, 'src/boot.js'), '// the boot of the new version\n');
  put(at(staging, 'src/new.js'), '// new in the new version\n');
  put(at(staging, 'docs/new.md'), '# new\n');
  put(at(staging, 'collectors/wecom/wxwork_archive_sync.py'), '# the collector of the new version\n');
  put(at(staging, 'collectors/wecom/register-task.ps1'), text('collectors/wecom/register-task.ps1'));
  // With the channel of the chat client in the case, the new version brings its launcher: the stand-in, as the root has it.
  put(at(staging, 'collectors/qmx/launcher.ps1'), qmx ? QMX_LAUNCHER : '# the launcher, new in the new version\n');
  put(at(staging, 'collectors/fresh/collector.js'), '// a collector the new version brings\n');
  if (build !== undefined) put(at(staging, 'scripts/build.ps1'), build);
  const entries = [];
  for (const file of filesUnder(staging)) {
    const [top, ...rest] = file.split('/');
    if (['installer', 'scripts', 'config', 'package.json', 'src', 'docs', 'collectors'].includes(top)) entries.push({ name: file, data: readFileSync(at(staging, file)) });
  }
  return zipOf(entries);
}

/** Serves what the new version needs from this machine. */
async function serving(files) {
  const asked = [];
  const server = createServer((request, response) => {
    asked.push(request.url);
    const body = files[request.url];
    if (body === undefined) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
    response.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, asked, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** A root with the installed version (0.1.0), GitHub answering with the list of `version`, and the zip served on this machine. */
async function scene(t, { version = '0.2.0', build, running = false, remote, zipHash, zipVersion, qmx = false, book: more = {} } = {}) {
  // `zipVersion`: what the zip says of itself where it is not the version the list names.
  const zip = zipOfNew(zipVersion ?? version, { build, qmx });
  const port = await freePort();
  const health = await healthOn(port);
  const server = await serving({ [`/gzt-${version}.zip`]: zip, '/gzt-0.1.0.zip': Buffer.from('the old zip, never asked for') });
  t.after(async () => {
    await server.close();
    await health.close();
  });
  const root = withRuntimeNode('update');
  withKeptFolders(root, port);
  withDroppedFiles(root);
  const oldList = manifest({ repo: REPO, base: server.base, version: '0.1.0', hashes: { gzt: sha256('the old zip') }, mirrors: { gzt: [`${server.base}/gzt-0.1.0.zip`] } });
  put(at(root, '.gzt-setup/RELEASES.md'), oldList);
  const newList = remote ?? manifest({ repo: REPO, base: server.base, version, hashes: { gzt: zipHash ?? sha256(zip) }, mirrors: { gzt: [`${server.base}/gzt-${version}.zip`] } });
  put(at(root, '.gzt-setup/the-list-on-github.md'), newList);
  book(root, {
    tasks: { [WORKBENCH]: 'Ready', [COLLECTOR]: 'Ready' },
    freeMemoryBytes: 8 * 1024 * 1024 * 1024,
    web: { [githubList(REPO)]: at(root, '.gzt-setup/the-list-on-github.md'), [githubFile(REPO, version)]: 'unreachable', [githubFile(REPO, '0.1.0')]: 'unreachable' },
    ...more,
  });
  let standIn;
  if (running) {
    standIn = workbenchStandIn(root);
    await settled();
  }
  const answerBook = { root, oldList, newList, port, health, server, zip };
  return { ...answerBook, standInOf: () => standIn, end: async () => end(standIn) };
}

// The build of the new version that ends the update running it, as a crash or a power cut would, once: a stand-in for
// a run that is cut short after the tree was changed over.
const KILL_ONCE = `# A stand-in for the build that ends the update running it, once.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$once = Join-Path $root '.gzt-setup\\stub-build-kill-once'
if (Test-Path -LiteralPath $once) {
    [IO.File]::Move($once, ($once + '-used'))
    $mine = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $PID)
    Stop-Process -Id $mine.ParentProcessId -Force
    exit 1
}
Write-Output 'build ok'
exit 0
`;

test('update: the new version is fetched, told by its hash, and changed over; what is the person\'s stays; the old files are put aside', { timeout: 900000 }, async (t) => {
  const scene_ = await scene(t, { running: true });
  const { root, newList, port, health, server } = scene_;
  t.after(() => scene_.end());
  const before = {};
  for (const file of ['config/app.json', 'secrets/secrets.json', 'data/gzt.db', 'logs/app.log', 'collectors/wecom/archive/wxwork_chat_archive.db', 'collectors/wecom/archive/collector-status.json', 'collectors/qmx/config.json', 'collectors/qmx/tap/0001.json', 'collectors/legacy/kept.txt', 'runtime/node/node.exe', 'runtime/node/node_modules/npm/bin/npm-cli.js']) before[file] = readFileSync(at(root, file));

  const answer = await run(root, '-Step', 'update');
  assert.equal(answer.stderr, '', answer.stderr);
  assert.equal(answer.status, 0, answer.stdout);
  const folder = updateFolders(root);
  assert.equal(folder.length, 1, `one folder of this update:\n${folder.join('\n')}`);
  assert.deepEqual(answer.result, { step: 'update', status: 'ok', message: `更新完成：0.1.0 换成了 0.2.0。旧版本的文件都在 .gzt-setup\\${folder[0]}\\old 里，没有删；新版本用着没问题以后，可以把这个文件夹移进回收站。`, next: 'doctor' }, answer.stdout);
  assert.ok(said(answer).includes('有新版本：现在是 0.1.0，更新到 0.2.0。'));

  // The new version is in place.
  assert.equal(versionOf(root), '0.2.0');
  assert.equal(text(at(root, 'src/new.js')), '// new in the new version\n');
  assert.equal(text(at(root, 'src/boot.js')), '// the boot of the new version\n');
  assert.equal(text(at(root, 'collectors/wecom/wxwork_archive_sync.py')), '# the collector of the new version\n');
  assert.equal(there(at(root, 'collectors/qmx/launcher.ps1')), true);
  assert.equal(there(at(root, 'collectors/fresh/collector.js')), true);
  assert.equal(there(at(root, 'installer/setup.ps1')), true, 'the installer of the new version');
  assert.equal(text(at(root, '.gzt-setup/RELEASES.md')), newList, 'the list is the new one');
  assert.equal(text(at(root, '.gzt-setup/RELEASES.new.md')), newList);

  // What the new version dropped is out of the root, and in the folder of the old files.
  const old = at(root, `.gzt-setup/${folder[0]}/old`);
  for (const file of ['src/old.js', 'docs/old.md', 'README.md', 'collectors/wecom/old-helper.py', 'collectors/wecom/keys/a-key-made-up.rawkey', 'RELEASES.md']) {
    assert.equal(there(at(root, file)), false, `${file} is still in the root`);
    assert.equal(there(at(old, file)), true, `${file} is not in the folder of the old files`);
  }
  // What the new version has too: the old one of it is in the folder of the old files, the new one in the root.
  for (const file of ['installer/setup.ps1', 'installer/lib/common.ps1', 'scripts/build.ps1', 'package.json', 'collectors/wecom/wxwork_archive_sync.py']) {
    assert.equal(there(at(old, file)), true, `${file} is not in the folder of the old files`);
    assert.equal(there(at(root, file)), true, `${file} is not in the root`);
  }
  assert.equal(JSON.parse(text(at(old, 'package.json'))).version, '0.1.0');
  assert.equal(text(at(old, 'RELEASES.md')), scene_.oldList);

  // What is the person's is as it was, byte for byte.
  for (const [file, bytes] of Object.entries(before)) assert.deepEqual(readFileSync(at(root, file)), bytes, file);
  assert.equal(there(at(old, 'config')), false);
  assert.equal(there(at(old, 'data')), false);
  assert.equal(there(at(old, 'collectors/wecom/archive')), false);
  assert.equal(there(at(old, 'collectors/qmx/config.json')), false);
  assert.equal(there(at(old, 'collectors/qmx/tap')), false);
  assert.equal(there(at(old, 'collectors/legacy')), false);

  // Every move was written down before it was made, and the run says it finished.
  const moved = text(at(root, `.gzt-setup/${folder[0]}/moved.txt`)).trim().split('\n');
  assert.ok(moved.length >= 20, `${moved.length} moves written down`);
  for (const line of moved) assert.equal(line.split('\t').length, 2, line);
  assert.equal(there(at(root, `.gzt-setup/${folder[0]}/finished.txt`)), true);
  assert.equal(there(at(root, `.gzt-setup/${folder[0]}/rolled-back.txt`)), false);

  // The tasks are enabled again, and the workbench was stopped and started again.
  assert.deepEqual(tasksOf(root), { [WORKBENCH]: 'Ready', [COLLECTOR]: 'Ready' });
  assert.notEqual(scene_.standInOf().exitCode, null, 'the workbench that ran was stopped');
  assert.equal(notes(root, 'ensure').length, 1, 'and started again through the watchdog');
  assert.equal(health.asked.length, 1, 'its health answer was looked at');
  assert.deepEqual(server.asked, ['/gzt-0.2.0.zip'], 'the zip came once, from the mirror of this machine; GitHub was not asked for it');
  assert.equal(notes(root, 'npm').at(-1).parameters.cwd, root, 'the dependencies were installed for the new version');
  assert.equal(JSON.parse(text(at(root, '.gzt-setup/state.json'))).steps.update.status, 'ok');
  // What the person's settings hold is not said.
  assert.equal(answer.stdout.includes('a.person'), false);
  assert.equal(answer.stdout.includes('made-up-for-the-test'), false);
});

test('update: where there is nothing newer, nothing is done; where GitHub cannot be read or gives a broken list, it is said', { timeout: 600000 }, async (t) => {
  const same = await scene(t, { version: '0.1.0' });
  const current = await run(same.root, '-Step', 'update');
  assert.equal(current.status, 0, current.stdout);
  assert.deepEqual(current.result, { step: 'update', status: 'ok', message: '现在已经是最新版本（0.1.0），不用更新。', next: '' });
  assert.deepEqual(updateFolders(same.root), []);
  assert.deepEqual(same.server.asked, []);

  // A version that is lower than the installed one is not an update either (10 comes after 9).
  const lower = await scene(t, { remote: manifest({ repo: REPO, base: 'http://127.0.0.1:9', version: '0.1.0' }), version: '0.1.0' });
  assert.equal((await run(lower.root, '-Step', 'update')).result.status, 'ok');

  // GitHub cannot be reached: nothing is done, and the reason is in the sentence.
  const away = await scene(t);
  book(away.root, { web: { [githubList(REPO)]: 'unreachable', [apiList(REPO)]: 'unreachable' } });
  const offline = await run(away.root, '-Step', 'update');
  assert.equal(offline.status, 1);
  assert.equal(offline.result.message, `现在读不到 GitHub 上的清单（${REPO}）：the address could not be reached: ${githubList(REPO)}; the address could not be reached: https://api.github.com/repos/${REPO}/contents/RELEASES.md。看一下网络，再运行 -Step update。`);
  assert.equal(versionOf(away.root), '0.1.0');
  assert.deepEqual(updateFolders(away.root), []);

  // The second address of GitHub answers where the first does not.
  const second = await scene(t);
  const coded = Buffer.from(text(at(second.root, '.gzt-setup/the-list-on-github.md'))).toString('base64').replace(/(.{60})/gu, '$1\n');
  put(at(second.root, '.gzt-setup/the-answer-of-the-api.json'), JSON.stringify({ type: 'file', encoding: 'base64', content: coded }));
  book(second.root, { web: { [githubList(REPO)]: 'unreachable', [apiList(REPO)]: at(second.root, '.gzt-setup/the-answer-of-the-api.json'), [githubFile(REPO, '0.2.0')]: 'unreachable', [githubFile(REPO, '0.1.0')]: 'unreachable' } });
  put(at(second.root, '.gzt-setup/stub-build-exit.txt'), '1');
  const viaApi = await run(second.root, '-Step', 'update');
  assert.ok(viaApi.stdout.includes('有新版本：现在是 0.1.0，更新到 0.2.0。'), viaApi.stdout);

  // A list that cannot be read, and a zip that is not what its hash says.
  const broken = await scene(t, { remote: '| component | version | url | sha256 |\n|---|---|---|---|\n' });
  assert.equal((await run(broken.root, '-Step', 'update')).result.message, `GitHub 上的清单读不出来（the row gzt is not in the list）。过一会儿再运行 -Step update。`);
  // A zip that says of itself another version than the list names.
  const other = await scene(t, { zipVersion: '0.1.9' });
  const notVersion = await run(other.root, '-Step', 'update');
  assert.equal(notVersion.status, 1);
  assert.equal(notVersion.result.message, '工作台 0.2.0 的压缩包 解开以后不是清单说的那一版（0.2.0），或者里面没有 installer\\setup.ps1。');
  assert.equal(versionOf(other.root), '0.1.0', 'nothing was changed');
  assert.equal(updateFolders(other.root).length, 1, 'the zip was unzipped into its folder, and left there');

  const wrong = await scene(t, { zipHash: sha256('another zip, made up') });
  const refused = await run(wrong.root, '-Step', 'update');
  assert.equal(refused.result.status, 'fail');
  assert.ok(refused.result.message.includes('工作台 0.2.0 的压缩包 下载的文件和清单对不上，没有用它。'), refused.result.message);
  assert.equal(versionOf(wrong.root), '0.1.0');
  assert.deepEqual(tasksOf(wrong.root), { [WORKBENCH]: 'Ready', [COLLECTOR]: 'Ready' }, 'nothing was touched');
});

test('update: where the new version does not build, everything is put back, the tasks are enabled again and the workbench is started again', { timeout: 900000 }, async (t) => {
  const { root, oldList, port, health, standInOf, end } = await scene(t, { running: true });
  t.after(() => end());
  const before = {};
  for (const file of ['config/app.json', 'secrets/secrets.json', 'data/gzt.db', 'collectors/wecom/archive/wxwork_chat_archive.db', 'collectors/wecom/keys/a-key-made-up.rawkey', 'collectors/qmx/config.json']) before[file] = readFileSync(at(root, file));
  put(at(root, '.gzt-setup/stub-build-exit.txt'), '1');
  // (src\boot.js is the stand-in's own file, the one the installer knows its workbench by.)
  before['src/boot.js'] = readFileSync(at(root, 'src/boot.js'));
  const standIn = standInOf();
  const answer = await run(root, '-Step', 'update');
  assert.equal(answer.status, 1, answer.stdout);
  assert.equal(answer.stderr, '');
  assert.match(answer.result.message, /^更新没有做完，原来的版本 0\.1\.0 已经放回去了，照常可以用。没做完的原因：构建没有通过，上面是它的日志的最后几行（logs\\build\.err\.log）。.{0,40}$/u);
  const folder = updateFolders(root);
  assert.equal(folder.length, 1);
  assert.ok(said(answer).includes('更新没有做完，正在把原来的版本放回去。'));

  // The old version is back, whole.
  assert.equal(versionOf(root), '0.1.0');
  assert.equal(text(at(root, 'src/old.js')), '// dropped by the new version\n');
  assert.equal(there(at(root, 'src/new.js')), false);
  assert.equal(text(at(root, 'README.md')), '# the readme of the old version\n');
  assert.equal(text(at(root, '.gzt-setup/RELEASES.md')), oldList);
  for (const [file, bytes] of Object.entries(before)) assert.deepEqual(readFileSync(at(root, file)), bytes, file);
  // The new version's files are back where they were unzipped to, and nothing was removed.
  const work = at(root, `.gzt-setup/${folder[0]}`);
  assert.equal(there(at(work, 'new/package.json')), true);
  assert.equal(JSON.parse(text(at(work, 'new/package.json'))).version, '0.2.0');
  assert.equal(there(at(work, 'new/installer/setup.ps1')), true);
  assert.equal(there(at(work, 'new/collectors/wecom/wxwork_archive_sync.py')), true);
  assert.equal(there(at(work, 'rolled-back.txt')), true);
  assert.equal(there(at(work, 'finished.txt')), false);
  assert.equal(text(at(root, '.gzt-setup/RELEASES.new.md')) !== undefined, true);

  // The tasks are enabled again, and the workbench was started again (through the watchdog, whose stand-in answers).
  assert.deepEqual(tasksOf(root), { [WORKBENCH]: 'Ready', [COLLECTOR]: 'Ready' });
  assert.notEqual(standIn.exitCode, null, 'the workbench that ran was stopped for the swap');
  assert.equal(notes(root, 'ensure').length, 1);
  assert.equal(health.asked.length, 1);
  assert.equal((JSON.parse(text(at(root, '.gzt-setup/state.json')) ?? '{}')).steps?.update, undefined, 'a failed update is not written down as done');
});

test('update: the dependencies of the old version are brought back after a failed one, and said where that fails', { timeout: 900000 }, async (t) => {
  const { root } = await scene(t);
  // The dependencies of the new version are installed, and the build fails: the old dependencies are installed again.
  put(at(root, '.gzt-setup/stub-build-exit.txt'), '1');
  const answer = await run(root, '-Step', 'update');
  assert.equal(answer.result.status, 'fail');
  assert.equal(notes(root, 'npm').length, 2, 'once for the new version, once for the old one again');
  assert.equal(answer.result.message.includes('依赖没有能恢复'), false, answer.result.message);
  // Where npm fails, the dependencies cannot be brought back, and that is said.
  const failing = await scene(t);
  put(at(failing.root, '.gzt-setup/stub-npm-fail'), '');
  const failed = await run(failing.root, '-Step', 'update');
  assert.equal(failed.result.status, 'fail');
  assert.equal(failed.result.message, `更新没有做完，原来的版本 0.1.0 已经放回去了，照常可以用。没做完的原因：依赖没有装上。上面是 .gzt-setup\\deps.log 的最后 ${20} 行，完整的日志在那个文件里。依赖没有能恢复成原来版本的，运行一次 -Step deps。`);
  assert.equal(versionOf(failing.root), '0.1.0');
});

test('update that is cut short is put back by the next update, and the pre-check and the doctor say it is there', { timeout: 900000 }, async (t) => {
  const { root, health, standInOf, end } = await scene(t, { running: true, build: KILL_ONCE });
  t.after(() => end());
  put(at(root, '.gzt-setup/stub-build-kill-once'), '');
  const standIn = standInOf();
  const cut = await runSetup(root, ['-Step', 'update', '-TaskSuffix', SUFFIX], { timeout: 300000, tolerant: true });
  assert.equal(cut.result, undefined, 'the installer was ended before it could answer');
  assert.equal(cut.stdout.includes('gzt-result:'), false);
  // The root is half changed over: the new version is in it, the build never ended, and nothing says the update finished.
  assert.equal(versionOf(root), '0.2.0');
  assert.equal(there(at(root, 'src/old.js')), false);
  assert.equal(there(at(root, 'src/new.js')), true);
  assert.equal(notEnded(root).length, 1, 'one update that did not end');
  assert.deepEqual(tasksOf(root), { [WORKBENCH]: 'Disabled', [COLLECTOR]: 'Disabled' });
  assert.notEqual(standIn.exitCode, null, 'the workbench was stopped for the swap');

  // check and doctor stop on it.
  const checked = await run(root, '-Step', 'check');
  assert.equal(checked.result.status, 'fail');
  assert.ok(said(checked).some((line) => line.startsWith('上一次更新没有做完，记录在 .gzt-setup\\update-')));
  const reported = await run(root, '-Step', 'doctor');
  assert.equal(reported.result.status, 'fail');

  // The next update puts it back first, and then does the update again, to the end this time.
  const again = await run(root, '-Step', 'update');
  assert.equal(again.status, 0, again.stdout);
  assert.ok(said(again).some((line) => line.startsWith('上一次更新（.gzt-setup\\update-') && line.endsWith('）没有做完，先把它的改动退回去。')), again.stdout);
  assert.equal(versionOf(root), '0.2.0');
  assert.equal(there(at(root, 'src/old.js')), false);
  assert.equal(there(at(root, 'src/new.js')), true);
  assert.equal(notEnded(root).length, 0, 'no update is left unfinished');
  const folders = updateFolders(root).sort();
  assert.equal(folders.length, 2, `${folders.join(', ')}`);
  assert.equal(there(at(root, `.gzt-setup/${folders[0]}/rolled-back.txt`)), true, 'the one that was cut short was put back');
  assert.equal(there(at(root, `.gzt-setup/${folders[1]}/finished.txt`)), true, 'and the next one finished');
  assert.deepEqual(tasksOf(root), { [WORKBENCH]: 'Ready', [COLLECTOR]: 'Ready' });
  assert.equal(notes(root, 'ensure').length, 1, 'the workbench was started again at the end');
  assert.equal((await run(root, '-Step', 'check')).result.status, 'ok');
});

/** The folders of updates that began and did not end. */
function notEnded(root) {
  const setup = path.join(root, '.gzt-setup');
  return filesUnder(setup)
    .filter((file) => file.startsWith('update-'))
    .map((file) => file.slice(0, file.indexOf('/')))
    .filter((name, index, all) => all.indexOf(name) === index)
    .filter((name) => there(at(root, `.gzt-setup/${name}/moved.txt`)) && !there(at(root, `.gzt-setup/${name}/finished.txt`)) && !there(at(root, `.gzt-setup/${name}/rolled-back.txt`)));
}

test('update: where the capture of the chat client runs it is paused before the tree is changed over and started again after it; where it cannot be paused, the update is put back', { timeout: 900000 }, async (t) => {
  // The channel connected: its collector runs from this root, its two tasks are there, and its launcher is the stand-in.
  const withChannel = async (extra) => {
    const made = await scene(t, { running: true, qmx: true, book: { tasks: { [WORKBENCH]: 'Ready', [COLLECTOR]: 'Ready', [QMX_TASKS[0]]: 'Ready', [QMX_TASKS[1]]: 'Ready' }, qmx: { launcher: { note: { state: 'ok', reason: '' }, fail: false, start: false, ...extra } } } });
    const { root } = made;
    put(at(root, 'collectors/qmx/launcher.ps1'), QMX_LAUNCHER);
    // The place of the collector's entry, as the root has it where the channel was connected: the stand-in of the collector is named with it.
    put(at(root, 'collectors/qmx/collector/sidecar.js'), 'setInterval(() => {}, 1000);\n');
    const collector = qmxCollectorStandIn(root);
    // What the next scene needs first: every scene of this test is built in one and the same folder, and a stand-in process
    // that is still running is found under that folder's name. They are ended once the scene has said all it has to.
    let closing = null;
    const close = () => {
      closing ??= (async () => { await made.end(); await end(collector); endQmxCollector(root); })();
      return closing;
    };
    t.after(() => close());
    // What the launcher stand-in wrote had it started the collector: it is what -Pause ends.
    put(at(root, '.gzt-setup/qmx-collector-pid.txt'), `${collector.pid}`);
    await settled();
    return { ...made, collector, close };
  };

  const first = await withChannel();
  const { root, collector } = first;
  const answer = await run(root, '-Step', 'update');
  assert.equal(answer.stderr, '', answer.stderr);
  assert.equal(answer.status, 0, answer.stdout);
  assert.equal(answer.result.message, `更新完成：0.1.0 换成了 0.2.0。旧版本的文件都在 .gzt-setup\\${updateFolders(root)[0]}\\old 里，没有删；新版本用着没问题以后，可以把这个文件夹移进回收站。`, answer.stdout);
  // Paused before anything was changed over (before the dependencies and the build), started again after the workbench.
  const asked = notes(root).filter((one) => ['qmx-launcher', 'npm', 'ensure'].includes(one.script)).map((one) => (one.script === 'qmx-launcher' ? (one.parameters.pause ? 'paused' : 'resumed') : one.script));
  assert.deepEqual(asked, ['paused', 'npm', 'ensure', 'resumed']);
  assert.notEqual(collector.exitCode, null, 'the collector that ran code about to be changed over was left running');
  assert.deepEqual(tasksOf(root), { [WORKBENCH]: 'Ready', [COLLECTOR]: 'Ready', [QMX_TASKS[0]]: 'Ready', [QMX_TASKS[1]]: 'Ready' }, 'the tasks were not enabled again');
  const plan = JSON.parse(text(at(root, '.gzt-setup', updateFolders(root)[0], 'plan.json')));
  assert.equal(plan.qmxRan, true);
  assert.deepEqual(Object.keys(plan.enabled).sort(), ['qmxArchive', 'qmxWatchdog', 'wecom', 'workbench']);
  assert.deepEqual(plan.enabled, { workbench: true, wecom: true, qmxArchive: true, qmxWatchdog: true }, 'every task that was enabled is written down as enabled');
  await first.close();

  // Where the pause cannot be made, nothing is changed over: the old version is where it was, with its tasks.
  const second = await withChannel({ fail: true });
  const putBack = await run(second.root, '-Step', 'update');
  assert.equal(putBack.result.status, 'fail');
  assert.equal(putBack.result.message, '更新没有做完，原来的版本 0.1.0 已经放回去了，照常可以用。没做完的原因：量子密信采集器的启动器没有跑完：the stand-in of the launcher of the chat client was asked to fail', putBack.stdout);
  assert.equal(versionOf(second.root), '0.1.0');
  assert.deepEqual(tasksOf(second.root), { [WORKBENCH]: 'Ready', [COLLECTOR]: 'Ready', [QMX_TASKS[0]]: 'Ready', [QMX_TASKS[1]]: 'Ready' });
  // The capture was never paused, so the collector that ran before still runs: it was not asked to start a second time.
  assert.equal(second.collector.exitCode, null, 'the collector was ended although the pause failed');
  assert.deepEqual(notes(second.root, 'qmx-launcher').map((one) => one.parameters.pause), [true], 'the launcher was asked for more than the pause that failed');
  await second.close();

  // The launcher left the marker but could not end the collector (its code 2): the rollback turns the marker again, so that the
  // capture goes on once the collector ends, and the answer says why the update was put back (2026-12-28, found in review).
  const third = await withChannel({ pauseExit: 2 });
  const held = await run(third.root, '-Step', 'update');
  assert.equal(held.result.status, 'fail', held.stdout);
  assert.equal(held.result.message, '更新没有做完，原来的版本 0.1.0 已经放回去了，照常可以用。没做完的原因：量子密信采集器的启动器没有跑完：[qmx] the collector is still running: the capture is not paused', held.stdout);
  assert.equal(third.collector.exitCode, null, 'the collector that could not be paused was ended by something else');
  assert.deepEqual(notes(third.root, 'qmx-launcher').map((one) => (one.parameters.pause ? 'paused' : 'resumed')), ['paused', 'resumed'], 'the marker the failed pause left was not turned again');
  assert.equal(text(at(third.root, 'collectors/qmx/archive/collector-state.paused')), undefined, 'the pause marker is still there: the capture would stop for good once the collector ends');
  assert.deepEqual(tasksOf(third.root), { [WORKBENCH]: 'Ready', [COLLECTOR]: 'Ready', [QMX_TASKS[0]]: 'Ready', [QMX_TASKS[1]]: 'Ready' });
  await third.close();

  // Where the channel is not connected, the update is what it always was: nothing is asked of its launcher.
  const plain = await scene(t, { running: true });
  t.after(() => plain.end());
  assert.equal((await run(plain.root, '-Step', 'update')).result.status, 'ok');
  assert.deepEqual(notes(plain.root, 'qmx-launcher'), []);
});
