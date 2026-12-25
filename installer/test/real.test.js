// The installer with the workbench's own scripts instead of stand-ins, as far as this machine allows: the real
// lock-acl.ps1 on a root of the test's; and, where a variable says so (they are the heavier ones), the real build.ps1
// on a copy of the front-end, and the real watchdog (ensure.ps1) asked through -Step start to start a stand-in
// workbench. The workbench itself is never the real one, and nothing else of the machine's is asked or changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { SUFFIX, makeRoot, notes, powerShell, put, putNode, runSetup, text } from './helpers.js';
import { at, closeWindow, freePort, gone, withPassphrase } from './stage.js';

const real = (file) => readFileSync(path.resolve(file), 'utf8').replaceAll('\r\n', '\n');
const run = (root, ...args) => runSetup(root, [...args, '-TaskSuffix', SUFFIX], { timeout: 300000 });
const said = (answer) => answer.stdout.split(/\r?\n/u).filter((line) => line.startsWith('[gzt] ')).map((line) => line.slice('[gzt] '.length));

// A stand-in for the workbench that the real watchdog can start: node, named with the root's src\boot.js as the
// watchdog names the real one, reading its port from config\app.json as the real one does, and answering the health
// question. It writes its own process number into logs\stand-in.pid, so that the test can end it whatever happens.
const WORKBENCH = `import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let port = 17800;
try { port = JSON.parse(readFileSync(path.join(root, 'config', 'app.json'), 'utf8')).port ?? 17800; } catch {}
createServer((request, response) => {
  if (request.url === '/api/health') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ok":true}');
    return;
  }
  response.writeHead(404);
  response.end();
}).listen(port, '127.0.0.1', () => {
  mkdirSync(path.join(root, 'logs'), { recursive: true });
  writeFileSync(path.join(root, 'logs', 'stand-in.pid'), String(process.pid));
});
`;

test('acl with the workbench\'s own lock-acl.ps1 on a root of the test: the tree is locked to the person, the system and the administrators, and the step says so', { timeout: 300000 }, async () => {
  // No node.exe is linked into this root: a hard link is the same file, and icacls would change the permissions of it.
  const root = makeRoot('real-acl');
  put(at(root, 'scripts/lock-acl.ps1'), real('scripts/lock-acl.ps1'), { crlf: true });
  const answer = await run(root, '-Step', 'acl');
  assert.equal(answer.stderr, '');
  assert.deepEqual(answer.result, { step: 'acl', status: 'ok', message: '目录权限收紧好了：整棵安装目录只有本人、SYSTEM 和 Administrators 能读。', next: 'configure' });
  // What the script prints of the person (the identifier of their account, the root) is not repeated.
  assert.equal(/S-1-5-\d/u.test(answer.stdout), false, answer.stdout);
  assert.equal(answer.stdout.includes('current user sid'), false);
  // Asked of the system afterwards, in the child process itself, so that no account name has to be printed here.
  const asked = powerShell(['-NoProfile', '-Command', [
    `$acl = Get-Acl -LiteralPath '${root.replaceAll("'", "''")}'`,
    '$allowed = @([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value, "S-1-5-18", "S-1-5-32-544")',
    '$others = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | Where-Object { $allowed -notcontains $_.IdentityReference.Value })',
    `'protected=' + $acl.AreAccessRulesProtected + ' others=' + $others.Count`,
    `$file = Get-Acl -LiteralPath '${(root + path.sep + 'installer' + path.sep + 'setup.ps1').replaceAll("'", "''")}'`,
    `$otherFiles = @($file.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | Where-Object { $allowed -notcontains $_.IdentityReference.Value })`,
    `'fileOthers=' + $otherFiles.Count + ' fileInherits=' + (-not $file.AreAccessRulesProtected)`,
  ].join('; ')], { timeout: 60000 });
  assert.equal(asked.stderr.trim(), '');
  assert.deepEqual(asked.stdout.trim().split(/\r?\n/u), ['protected=True others=0', 'fileOthers=0 fileInherits=True']);
});

// The real build needs the front-end and its dependencies of this tree: run only where GZT_INSTALLER_REAL_BUILD says so.
const BUILD = process.env.GZT_INSTALLER_REAL_BUILD !== undefined;

/** A root with the front-end of this tree, a link to this tree's node_modules, and the workbench's real build.ps1. */
function buildRoot() {
  const root = makeRoot('real-build');
  cpSync('web', at(root, 'web'), { recursive: true, filter: (source) => !/[\\/]dist(?:[\\/]|$)/u.test(source) });
  for (const file of ['vite.config.ts', 'package.json', 'package-lock.json']) copyFileSync(file, at(root, file));
  // A junction, not a copy: the dependencies are where they are, and nothing of the build is written into them that
  // a build in this tree would not write.
  symlinkSync(path.resolve('node_modules'), at(root, 'node_modules'), 'junction');
  put(at(root, 'scripts/build.ps1'), real('scripts/build.ps1'), { crlf: true });
  putNode(root);
  return root;
}

test('build with the workbench\'s own build.ps1 on a copy of the front-end: built, and failed with what the compiler said', { timeout: 600000, skip: !BUILD && 'GZT_INSTALLER_REAL_BUILD is not set: this test builds the front-end for real' }, async () => {
  const root = buildRoot();
  const built = await run(root, '-Step', 'build');
  assert.equal(built.stderr, '');
  assert.equal(built.result.status, 'ok', built.stdout);
  assert.equal(built.result.next, 'acl');
  assert.match(built.result.message, /^构建完成。build ok; peak working set of a build step: \d+ MB \(vite\)$/u);
  assert.equal(existsSync(at(root, 'web/dist/index.html')), true, 'the pages were built into the root');
  // A page the front-end cannot compile: the step fails and shows what the compiler wrote, as the compiler wrote it.
  put(at(root, 'web/src/made-up-for-the-test.ts'), 'export const answer: number = "not a number";\n');
  mkdirSync(at(root, 'web/dist'), { recursive: true });
  const failed = await run(root, '-Step', 'build');
  assert.equal(failed.status, 1);
  assert.equal(failed.result.message, '构建没有通过，上面是它的日志的最后几行（logs\\build.err.log）。');
  const lines = said(failed);
  assert.ok(lines.includes('构建没有通过。下面是 logs\\build.err.log 的最后几行：'), failed.stdout);
  assert.ok(lines.some((line) => /^\s+web[\\/]src[\\/]made-up-for-the-test\.ts\(\d+,\d+\): error TS2322: Type 'string' is not assignable to type 'number'\./u.test(line)), failed.stdout);
});

// The real watchdog asks the system its two questions, which is slow on a machine that is short of memory, and starts
// a process: run only where GZT_INSTALLER_REAL_WATCHDOG says so.
const WATCHDOG = process.env.GZT_INSTALLER_REAL_WATCHDOG !== undefined;

test('start with the workbench\'s own watchdog (ensure.ps1): it starts a stand-in workbench on the port of config\\app.json, and stop ends it', { timeout: 600000, skip: !WATCHDOG && 'GZT_INSTALLER_REAL_WATCHDOG is not set: this test lets the real watchdog start a process' }, async (t) => {
  const root = makeRoot('real-watchdog');
  putNode(root);
  put(at(root, 'scripts/ensure.ps1'), real('scripts/ensure.ps1'), { crlf: true });
  put(at(root, 'src/boot.js'), WORKBENCH);
  withPassphrase(root);
  const port = await freePort();
  put(at(root, 'config/app.json'), `{"port": ${port}}\n`);
  t.after(async () => {
    const pid = Number(text(at(root, 'logs/stand-in.pid')));
    if (Number.isInteger(pid) && pid > 0) closeWindow(pid);
  });
  const answer = await run(root, '-Step', 'start');
  assert.equal(answer.stderr, '');
  assert.deepEqual(answer.result, { step: 'start', status: 'ok', message: `工作台在运行，浏览器打开的是 http://127.0.0.1:${port}/ 。`, next: 'mail' }, answer.stdout);
  assert.deepEqual(notes(root, 'ensure'), [], 'the stand-in of the watchdog did not run: the watchdog itself did');
  const pid = Number(text(at(root, 'logs/stand-in.pid')));
  assert.ok(Number.isInteger(pid) && pid > 0, 'the stand-in workbench is running');
  assert.match(text(at(root, 'logs/watchdog.log')), new RegExp(`started gzt \\(pid ${pid}\\); it answers the health check`, 'u'));
  // The port comes from config\\app.json: 17800 was never asked (nothing of this root listens there).
  assert.equal(answer.stdout.includes('17800'), false);
  // Stopped by the installer, which finds it as the watchdog names it.
  const stopped = await run(root, '-Step', 'stop');
  assert.equal(stopped.result.status, 'ok', stopped.stdout);
  await gone(pid);
});
