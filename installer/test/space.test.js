// A root whose path has a space and characters outside ASCII: the whole way of an install is walked in it, as far as
// a rehearsal can (the runtime is the Node the tests run on, the collector and the scripts of the workbench are
// stand-ins), to see that every path the installer builds survives both.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { SUFFIX, book, notes, powerShell, put, putNode, runSetup, tasksOf, text } from './helpers.js';
import { CHECK_STUB, NPM_STUB, NO_DESKTOP, at, closeWindow, freePort, healthOn, wecomRoot, withPassphrase } from './stage.js';

const NAME = '路径 with space';
const run = (root, ...args) => runSetup(root, [...args, '-TaskSuffix', SUFFIX], { timeout: 240000 });
const said = (answer) => answer.stdout.split(/\r?\n/u).filter((line) => line.startsWith('[gzt] ')).map((line) => line.slice('[gzt] '.length));
const settings = (root) => JSON.parse(text(at(root, 'config/app.json')));
const windowPid = (root) => JSON.parse(text(at(root, '.gzt-setup/state.json')) ?? '{}').window?.pid;

test('the steps of an install in their order, in a root whose path has a space and characters outside ASCII', { timeout: 900000 }, async (t) => {
  const root = wecomRoot(NAME, { state: 'ok' });
  putNode(root);
  put(at(root, 'runtime/node/node_modules/npm/bin/npm-cli.js'), NPM_STUB);
  put(at(root, 'scripts/check-native.js'), CHECK_STUB);
  book(root, { collector: { state: 'ok' }, collectorStub: at(root, '.gzt-setup/collector-stand-in.cjs'), freeMemoryBytes: 8 * 1024 * 1024 * 1024 });
  const port = await freePort();
  const health = await healthOn(port);
  t.after(() => health.close());
  t.after(() => closeWindow(windowPid(root)));
  assert.ok(root.includes(' ') && /[^\x00-\x7f]/u.test(root), root);

  const pre = await run(root, '-Step', 'check');
  assert.equal(pre.result.status, 'ok', pre.stdout);
  assert.ok(said(pre).some((line) => line.startsWith('提醒：安装目录的路径里有空格或中文')));

  const configured = await run(root, '-Step', 'configure', '-Port', String(port));
  assert.equal(configured.result.status, 'ok', configured.stdout);
  assert.equal(settings(root).port, port);

  assert.equal((await run(root, '-Step', 'deps')).result.status, 'ok');
  assert.equal(notes(root, 'npm')[0].parameters.cwd, root);
  assert.equal((await run(root, '-Step', 'build')).result.status, 'ok');
  assert.equal((await run(root, '-Step', 'acl')).result.status, 'ok');

  // A window opened on a path with a space: the command of the window carries the path as one argument.
  const signed = await run(root, '-Step', 'signin');
  if (NO_DESKTOP) {
    assert.equal(signed.result.status, 'fail');
    assert.ok(signed.result.message.includes('不能弹出窗口'), signed.result.message);
  } else {
    assert.equal(signed.result.status, 'needs_user', signed.stdout);
    // The answer has characters outside ASCII in it: the child of the test is asked to write UTF-8.
    const asked = powerShell(['-NoProfile', '-Command', `[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter "ProcessId = ${windowPid(root)}").CommandLine`], { timeout: 60000 });
    assert.ok(asked.stdout.includes(`call "${at(root, 'scripts/reset-password.cmd')}"`), asked.stdout);
    closeWindow(windowPid(root));
  }
  withPassphrase(root);
  assert.equal((await run(root, '-Step', 'signin', '-Done')).result.status, 'ok');

  const started = await run(root, '-Step', 'start');
  assert.equal(started.result.status, 'ok', started.stdout);
  assert.equal(text(at(root, '.gzt-setup/stub-browser.log')), `http://127.0.0.1:${port}/\n`);

  const mailed = await run(root, '-Step', 'mail', '-Server', 'imap.example.invalid');
  assert.equal(mailed.result.status, NO_DESKTOP ? 'fail' : 'needs_user', mailed.stdout);
  closeWindow(windowPid(root));

  // The collector is run once from a path with a space, and what it prints is kept in a file of this root.
  const connected = await run(root, '-Step', 'wecom');
  assert.equal(connected.result.status, 'ok', connected.stdout);
  assert.equal(settings(root).wecom.enabled, true);
  assert.deepEqual(notes(root, 'collector')[0].parameters.argv, [at(root, 'collectors/wecom/wxwork_archive_sync.py'), '--verbose']);
  assert.ok(text(at(root, '.gzt-setup/wecom-run.log')).includes('ACCOUNT-MARKER-7f3a'));
  // (The real collector makes the archive; the stand-in only writes its note.)
  put(at(root, 'collectors/wecom/archive/wxwork_chat_archive.db'), 'a stand-in for the archive');

  assert.equal((await run(root, '-Step', 'autostart')).result.status, 'ok');
  const sound = await run(root, '-Step', 'doctor');
  assert.equal(sound.result.status, 'ok', sound.stdout);
  assert.equal(sound.stdout.includes('%USERPROFILE%'), false, 'the root is not under a profile, and nothing pretends it is');

  const stopped = await run(root, '-Step', 'stop');
  assert.equal(stopped.result.status, 'ok', stopped.stdout);
  assert.deepEqual(tasksOf(root), { [`GztWorkbench${SUFFIX}`]: 'Disabled', [`GztWecomArchive${SUFFIX}`]: 'Disabled' });
  // The health answer is the test's own server, which a stop does not end: what the report names first is the task.
  assert.equal((await run(root, '-Step', 'doctor')).result.message, `体检没有通过：计划任务 GztWorkbench${SUFFIX} 停用着`);
  const steps = JSON.parse(text(at(root, '.gzt-setup/state.json'))).steps;
  assert.deepEqual(Object.keys(steps).sort(), ['acl', 'autostart', 'build', 'configure', 'deps', 'mail', 'signin', 'start', 'stop', 'wecom'].sort());
});
