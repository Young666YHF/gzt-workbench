// The steps between the runtime and the sign-in, through powershell.exe in a fixture root: deps, build, acl, configure
// and autostart. The scripts of the workbench are stand-ins that write down how they were asked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { SUFFIX, book, makeRoot, notes, put, putNode, runSetup, sha256, tasksOf, text } from './helpers.js';
import { CHECK_STUB as CHECK, NPM_STUB as NPM, withRuntimeNode as withNode } from './stage.js';

const MB = 1024 * 1024;
const at = (root, relative) => path.join(root, ...relative.split('/'));
const said = (answer) => answer.stdout.split(/\r?\n/u).filter((line) => line.startsWith('[gzt] ')).map((line) => line.slice('[gzt] '.length));
const step = (root, name, ...rest) => runSetup(root, ['-Step', name, '-TaskSuffix', SUFFIX, ...rest], { timeout: 180000 });


/** The PATH of this process without the folders that hold a node.exe. */
function withoutNode() {
  return (process.env.PATH ?? '').split(';').filter((folder) => !existsSync(path.join(folder, 'node.exe'))).join(';');
}

function okShape(answer, name, next) {
  assert.equal(answer.stderr, '', `${name}: the error stream holds something:\n${answer.stderr}`);
  assert.equal(answer.status, 0, `${name}: exit code\n${answer.stdout}`);
  assert.equal(answer.result.step, name);
  assert.equal(answer.result.status, 'ok', `${name}: ${answer.result.message}`);
  assert.equal(answer.result.next, next, name);
}

test('deps runs npm install and the check with the Node that was installed, and keeps what they wrote in a log', { timeout: 240000 }, async () => {
  const root = withNode('install-deps');
  const answer = await step(root, 'deps');
  okShape(answer, 'deps', 'build');
  assert.equal(answer.result.message, '依赖装好了，检查通过。');
  const asked = notes(root, 'npm');
  assert.equal(asked.length, 1, 'npm was run once');
  assert.deepEqual(asked[0].parameters.argv, ['install'], 'npm install, never npm ci');
  assert.equal(asked[0].parameters.cwd, root, 'from the root, where package.json is');
  assert.equal(asked[0].parameters.node.toLowerCase(), at(root, 'runtime/node/node.exe').toLowerCase(), 'by the Node beside the workbench');
  assert.equal(asked[0].parameters.pathFirst.toLowerCase(), at(root, 'runtime/node').toLowerCase(), 'which comes first in the PATH');
  // What npm wrote is in the log, not on the screen.
  assert.equal(text(at(root, '.gzt-setup/deps.log')).includes('npm line 1'), true);
  assert.equal(answer.stdout.includes('npm line'), false);
  assert.equal(JSON.parse(text(at(root, '.gzt-setup/state.json'))).steps.deps.status, 'ok');
});

test('deps fails when npm install fails, and shows the last twenty lines of the log', { timeout: 240000 }, async () => {
  const root = withNode('install-deps-fail');
  put(at(root, '.gzt-setup/stub-npm-fail'), '');
  const answer = await step(root, 'deps');
  assert.equal(answer.status, 1);
  assert.equal(answer.result.status, 'fail');
  assert.equal(answer.result.message, '依赖没有装上。上面是 .gzt-setup\\deps.log 的最后 20 行，完整的日志在那个文件里。');
  // What the log holds is twenty-six lines: the last twenty are the nineteenth of npm's, and its error.
  const lines = said(answer).filter((line) => line.startsWith('  npm'));
  assert.equal(lines.length, 20, `${lines.length} lines of npm on the screen\n${answer.stdout}`);
  assert.equal(lines[0], '  npm line 7');
  assert.equal(lines[19], '  npm ERR! code ECONNRESET');
  assert.equal(text(at(root, '.gzt-setup/state.json')), undefined, 'not written down as done');
});

test('deps fails when the check of the dependencies does not pass, and says what it wrote last', { timeout: 240000 }, async () => {
  const root = withNode('install-deps-check');
  put(at(root, '.gzt-setup/stub-check-native-fail'), '');
  const answer = await step(root, 'deps');
  assert.equal(answer.result.status, 'fail');
  assert.equal(answer.result.message, '依赖装上了，但 scripts\\check-native.js 没有通过。它最后写的是：in the runtime tree: a-package-made-up');
});

test('deps is not begun on a machine with less than 1 GB free, and does not run without the Node that was installed', { timeout: 240000 }, async () => {
  const root = withNode('install-deps-memory');
  // The line is the pre-check's and the build's: 1 GB. (2.5 GB is a rule of one machine, not of the installer.)
  book(root, { freeMemoryBytes: 900 * MB });
  const short = await step(root, 'deps');
  assert.equal(short.status, 2);
  assert.deepEqual(short.result, { step: 'deps', status: 'needs_user', message: '空闲内存只有 900 MB，装依赖至少要 1 GB。先关掉一些程序，再运行 -Step deps。', next: '' });
  assert.deepEqual(notes(root, 'npm'), [], 'npm was not started');
  // Above the line, though short of 2.5 GB, it is begun.
  book(root, { freeMemoryBytes: 2 * 1024 * MB });
  okShape(await step(root, 'deps'), 'deps', 'build');
  // Without the Node beside the workbench it is not started at all.
  const bare = makeRoot('install-deps-bare');
  const answer = await step(bare, 'deps');
  assert.equal(answer.result.status, 'fail');
  assert.equal(answer.result.message, '找不到 runtime\\node\\node.exe，安装脚本和工作台都要用它。先运行 -Step runtime。');
});

test('build: done, refused for want of memory, and failed with the last lines of its error log', { timeout: 300000 }, async () => {
  const root = makeRoot('install-build');
  const done = await step(root, 'build');
  okShape(done, 'build', 'acl');
  assert.equal(done.result.message, '构建完成。build ok; peak working set of a build step: 1 MB (vite)');
  // The build refuses by itself (exit code 2) while free memory is below 1 GB.
  put(at(root, '.gzt-setup/stub-build-exit.txt'), '2');
  const short = await step(root, 'build');
  assert.equal(short.status, 2);
  assert.deepEqual(short.result, { step: 'build', status: 'needs_user', message: '空闲内存不够构建。关掉一些程序，再运行 -Step build。', next: '' });
  // A build that fails.
  put(at(root, '.gzt-setup/stub-build-exit.txt'), '1');
  const failed = await step(root, 'build');
  assert.equal(failed.status, 1);
  assert.equal(failed.result.message, '构建没有通过，上面是它的日志的最后几行（logs\\build.err.log）。');
  assert.ok(said(failed).includes("  error TS2322: Type 'string' is not assignable to type 'number'."));
  assert.ok(said(failed).includes('构建没有通过。下面是 logs\\build.err.log 的最后几行：'), 'said before the lines');
  assert.ok(said(failed).indexOf('构建没有通过。下面是 logs\\build.err.log 的最后几行：') < said(failed).indexOf("  error TS2322: Type 'string' is not assignable to type 'number'."));
  // Where the build script itself is not there.
  const bare = makeRoot('install-build-bare');
  renameSync(at(bare, 'scripts/build.ps1'), at(bare, 'scripts/build-moved.ps1'));
  const missing = await step(bare, 'build');
  assert.equal(missing.status, 1);
  assert.equal(missing.result.status, 'fail', missing.stdout);
  assert.equal(missing.stderr, '');
});

test('acl: done, or the last line of what the script said', { timeout: 240000 }, async () => {
  const root = makeRoot('install-acl');
  const done = await step(root, 'acl');
  okShape(done, 'acl', 'configure');
  assert.equal(done.result.message, '目录权限收紧好了：整棵安装目录只有本人、SYSTEM 和 Administrators 能读。');
  assert.equal(notes(root, 'lock-acl').length, 1);
  const failing = await runSetup(root, ['-Step', 'acl', '-TaskSuffix', SUFFIX], { env: { GZT_STUB_FAIL: 'lock-acl' } });
  assert.equal(failing.result.status, 'fail');
  assert.equal(failing.result.message, '收紧目录权限时出错了：icacls grant on the root failed with exit code 5');
  // What the script prints about the person (the identifier of their account, the root) is not repeated on success.
  assert.equal(done.stdout.includes('sid'), false);
});

test('configure makes config\\app.json from the example when there is none, and says that every channel is off', { timeout: 240000 }, async () => {
  const root = makeRoot('install-configure');
  const answer = await step(root, 'configure');
  okShape(answer, 'configure', 'signin');
  assert.equal(answer.result.message, '配置好了。邮箱、企业微信、量子密信三路通道都还关着。');
  assert.equal(text(at(root, 'config/app.json')), text('config/app.example.json'), 'a copy of the example, byte for byte');
  assert.ok(said(answer).includes('由 config\\app.example.json 生成了 config\\app.json。'));
});

test('configure leaves a config\\app.json that is there as it is, and says which channels are on', { timeout: 240000 }, async () => {
  const root = makeRoot('install-configure-kept');
  const before = `${JSON.stringify({ port: 17809, mail: { enabled: true, host: 'imap.example.invalid', user: 'a.person@example.invalid' }, wecom: { enabled: false }, qmx: { enabled: false }, ai: { model: 'one-made-up' } }, null, 1)}\n`;
  put(at(root, 'config/app.json'), before);
  const answer = await step(root, 'configure');
  okShape(answer, 'configure', 'signin');
  assert.equal(text(at(root, 'config/app.json')), before, 'not one byte was written');
  assert.equal(answer.result.message, '配置好了。开着的通道：邮箱。关着的：企业微信、量子密信。');
  // Nothing of the settings that belong to the person is said: not the account, not the model.
  assert.equal(answer.stdout.includes('a.person'), false);
  assert.equal(answer.stdout.includes('example.invalid'), false);
  assert.equal(answer.stdout.includes('one-made-up'), false);
  assert.equal(answer.stdout.includes('17809'), false);
  assert.ok(said(answer).includes('config\\app.json 已经有了，里面的设置没有动。'));
});

test('configure -Port writes the port and, following it, the address the workbench is reached at; nothing else is touched', { timeout: 240000 }, async () => {
  const root = makeRoot('install-configure-port');
  putNode(root);
  const answer = await step(root, 'configure', '-Port', '17801');
  okShape(answer, 'configure', 'signin');
  const written = JSON.parse(text(at(root, 'config/app.json')));
  assert.deepEqual(written, { ...JSON.parse(text('config/app.example.json')), port: 17801, publicUrl: 'http://127.0.0.1:17801' });
  assert.ok(said(answer).includes('端口设成了 17801，工作台下一次启动时生效。'));
  // Into a file that is there.
  put(at(root, 'config/app.json'), '{"port": 17800, "mail": {"enabled": false, "host": "", "user": "a.person@example.invalid"}}');
  okShape(await step(root, 'configure', '-Port', '17802'), 'configure', 'signin');
  assert.deepEqual(JSON.parse(text(at(root, 'config/app.json'))), { port: 17802, publicUrl: 'http://127.0.0.1:17802', mail: { enabled: false, host: '', user: 'a.person@example.invalid' } });
  // An address that was there is the port's now as well: the workbench is reached at where it listens.
  put(at(root, 'config/app.json'), JSON.stringify({ port: 17802, publicUrl: 'https://elsewhere.example.invalid', mail: { enabled: false, host: '', user: '' } }));
  okShape(await step(root, 'configure', '-Port', '17803'), 'configure', 'signin');
  assert.deepEqual(JSON.parse(text(at(root, 'config/app.json'))), { port: 17803, publicUrl: 'http://127.0.0.1:17803', mail: { enabled: false, host: '', user: '' } });
});

test('configure -Port cannot be written without a Node, and a file that is not JSON is refused, not replaced', { timeout: 240000 }, async () => {
  const root = makeRoot('install-configure-none');
  // A PATH without any node.exe, as on a machine that has none of its own: the installer must not find another one.
  const bare = await runSetup(root, ['-Step', 'configure', '-Port', '17801', '-TaskSuffix', SUFFIX], { env: { PATH: withoutNode() } });
  assert.equal(bare.result.status, 'fail');
  assert.equal(bare.result.message, '找不到 node.exe，没法改 config\\app.json。先运行 -Step runtime，再运行这一步。');
  putNode(root);
  put(at(root, 'config/app.json'), '{ "port": 17800, broken');
  const broken = await step(root, 'configure', '-Port', '17801');
  assert.equal(text(at(root, 'config/app.json.new')), undefined, 'the slot of the write holds nothing after a refused one');
  assert.equal(broken.result.status, 'fail');
  assert.ok(broken.result.message.startsWith('写 config\\app.json 时出错了：the file is not valid JSON (line 1, column'), broken.result.message);
  assert.equal(text(at(root, 'config/app.json')), '{ "port": 17800, broken', 'left as it was');
});

test('autostart asks the workbench\'s script to register the task under the name with the suffix', { timeout: 240000 }, async () => {
  const root = makeRoot('install-autostart');
  const answer = await step(root, 'autostart');
  okShape(answer, 'autostart', 'doctor');
  assert.equal(answer.result.message, '开机自启动设置好了。');
  assert.deepEqual(notes(root, 'register-tasks').map((one) => one.parameters), [{ Action: 'install', TaskName: `GztWorkbench${SUFFIX}` }]);
  assert.deepEqual(tasksOf(root), { [`GztWorkbench${SUFFIX}`]: 'Ready' });
  assert.ok(said(answer).includes(`计划任务 GztWorkbench${SUFFIX} 登记好了：登录 30 秒后启动，之后每 5 分钟看护一次。`));
  const failing = await runSetup(root, ['-Step', 'autostart', '-TaskSuffix', SUFFIX], { env: { GZT_STUB_FAIL: 'register-tasks' } });
  assert.equal(failing.result.status, 'fail');
  assert.equal(failing.result.message, `登记计划任务 GztWorkbench${SUFFIX} 时出错了：the stand-in of register-tasks was asked to fail`);
});

test('the steps of an install in their order, each naming the next', { timeout: 400000 }, async () => {
  const root = withNode('install-order');
  book(root, { freeMemoryBytes: 8 * 1024 * MB });
  const done = [];
  let next = 'runtime';
  // runtime and signin are not in this file's rehearsal (they are elsewhere): the order is read from what each step answers.
  for (const name of ['deps', 'build', 'acl', 'configure', 'autostart']) {
    const answer = await step(root, name);
    okShape(answer, name, { deps: 'build', build: 'acl', acl: 'configure', configure: 'signin', autostart: 'doctor' }[name]);
    done.push(name);
  }
  const state = JSON.parse(text(at(root, '.gzt-setup/state.json')));
  assert.deepEqual(Object.keys(state.steps).sort(), [...done].sort());
  assert.equal(state.taskSuffix, SUFFIX, 'the suffix this root works with is written down');
});
