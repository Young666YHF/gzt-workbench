// -Step runtime against a server of the test's own, with zips made up for it: what is fetched, what is refused, where
// each thing is put, and what is written down. The zips hold stand-ins that are not programs, so the real check of
// the binaries is the last test's, and it runs only where GZT_INSTALLER_RUNTIME_DIR names the three real files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SUFFIX, makeRoot, manifest, put, putAside, runSetup, sha256, stage, text, trustBinaries, zipOf } from './helpers.js';

const run = (root, ...args) => runSetup(root, ['-Step', 'runtime', '-TaskSuffix', SUFFIX, ...args], { timeout: 240000 });
const installedFile = (root) => path.join(root, '.gzt-setup', 'installed.json');
const at = (root, relative) => path.join(root, ...relative.split('/'));
const installed = (root) => JSON.parse(text(installedFile(root)) ?? '{}');
const folders = (root, relative) => readdirSync(path.join(root, relative), { withFileTypes: true }).filter((one) => one.isDirectory()).map((one) => one.name);
/** What the person was told, without the mark. */
const said = (answer) => answer.stdout.split(/\r?\n/u).filter((line) => line.startsWith('[gzt] ')).map((line) => line.slice('[gzt] '.length));

/** The stand-ins, as the three archives are shaped: Node under a folder of its own, the others with their files at the top. */
const archives = {
  node: () => ({
    'node-v22.23.4-win-x64/node.exe': 'a stand-in for node.exe, not a program',
    'node-v22.23.4-win-x64/npm.cmd': '@echo off',
    'node-v22.23.4-win-x64/node_modules/npm/bin/npm-cli.js': '// a stand-in for npm',
  }),
  python: () => ({
    'python.exe': 'a stand-in for python.exe, not a program',
    'pythonw.exe': 'a stand-in for pythonw.exe, not a program',
    'python312.zip': 'a stand-in for the standard library',
    'python312._pth': 'python312.zip\r\n.\r\n# Uncomment to run site.main() automatically\r\n#import site\r\n',
  }),
  pycryptodome: () => ({
    'Crypto/Cipher/AES.pyd': 'a stand-in for AES.pyd, not a program',
    'pycryptodome-3.23.0.dist-info/METADATA': 'Name: pycryptodome\nVersion: 3.23.0\n',
  }),
};
const zipped = (name, entries = archives[name]()) => zipOf(Object.entries(entries).map(([file, data]) => ({ name: file, data })));
const FILE = { node: 'node-v22.23.4-win-x64.zip', python: 'python-3.12.10-embed-amd64.zip', pycryptodome: 'pycryptodome-3.23.0-cp37-abi3-win_amd64.whl' };

/** A server on the loopback address that answers each path with what `routes` says: a buffer, or a function giving one, or a status. */
async function serving(routes) {
  const hits = [];
  const server = createServer((request, response) => {
    hits.push(request.url);
    const route = routes[request.url];
    const status = route !== undefined && typeof route === 'object' && !Buffer.isBuffer(route) ? route.status : undefined;
    if (route === undefined || status !== undefined) {
      response.writeHead(status ?? 404);
      response.end();
      return;
    }
    const body = typeof route === 'function' ? route() : route;
    response.writeHead(200, { 'content-type': 'application/octet-stream', ...(Buffer.isBuffer(body) ? { 'content-length': body.length } : {}) });
    if (Buffer.isBuffer(body)) response.end(body);
    else body.on('error', () => response.destroy()).pipe(response);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, hits, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** What the three archives are to the installer, zipped and hashed. */
function made() {
  const zips = { node: zipped('node'), python: zipped('python'), pycryptodome: zipped('pycryptodome') };
  return { zips, hashes: Object.fromEntries(Object.entries(zips).map(([name, zip]) => [name, sha256(zip)])) };
}

test('the three parts are fetched from the list, put where they belong, the Python is told where its packages are, and their hashes are written down', { timeout: 300000 }, async (t) => {
  const parts = made();
  const server = await serving(Object.fromEntries(Object.keys(FILE).map((name) => [`/${FILE[name]}`, parts.zips[name]])));
  t.after(() => server.close());
  const root = makeRoot('runtime');
  trustBinaries(root);
  put(at(root, '.gzt-setup/RELEASES.md'), manifest({ base: server.base, hashes: parts.hashes }));
  const first = await run(root);
  assert.deepEqual(first.result, { step: 'runtime', status: 'ok', message: 'Node、Python 和 pycryptodome 都在 runtime\\ 里了。', next: 'deps' });
  assert.equal(first.stderr, '');
  // Each fetched once, from the address the list gives.
  assert.deepEqual(server.hits.sort(), Object.values(FILE).map((name) => `/${name}`).sort());
  // Node: the one folder of its zip is taken off.
  assert.equal(text(at(root, 'runtime/node/node.exe')), archives.node()['node-v22.23.4-win-x64/node.exe']);
  assert.deepEqual(folders(root, 'runtime/node'), ['node_modules']);
  // Python and the package.
  assert.equal(existsSync(at(root, 'runtime/python/python.exe')), true);
  assert.equal(text(at(root, 'runtime/python/Lib/site-packages/Crypto/Cipher/AES.pyd')), archives.pycryptodome()['Crypto/Cipher/AES.pyd']);
  assert.deepEqual(readdirSync(at(root, 'runtime/python/Lib/site-packages')).sort(), ['Crypto', 'pycryptodome-3.23.0.dist-info']);
  // The search path of the embedded Python: these five lines, CRLF, ASCII, no byte-order mark.
  const pth = readFileSync(at(root, 'runtime/python/python312._pth'));
  assert.equal(pth.toString('latin1'), 'python312.zip\r\n.\r\nLib\\site-packages\r\n# Uncomment to run site.main() automatically\r\nimport site\r\n');
  // Written down only as the list says.
  const known = installed(root);
  for (const [name, version] of [['node', '22.23.4'], ['python', '3.12.10'], ['pycryptodome', '3.23.0']]) {
    assert.deepEqual({ version: known.components[name].version, sha256: known.components[name].sha256 }, { version, sha256: parts.hashes[name] }, name);
  }
  assert.equal(JSON.parse(text(at(root, '.gzt-setup/state.json'))).steps.runtime.status, 'ok');
  assert.deepEqual(said(first).filter((line) => line.includes('检查通过')).length, 3);

  // Again: nothing is fetched, nothing is unzipped, and it says so.
  const again = await run(root);
  assert.equal(again.result.status, 'ok', again.stdout);
  assert.equal(server.hits.length, 3, 'nothing was fetched again');
  assert.deepEqual(said(again), ['Node 22.23.4 已经装好，和清单一致，不用再下载。', 'Python 3.12.10 已经装好，和清单一致，不用再下载。', 'pycryptodome 3.23.0 已经装好，和清单一致，不用再下载。', 'Node、Python 和 pycryptodome 都在 runtime\\ 里了。']);
  // Nothing is left in the folders of work and of what was put aside: this was a first install.
  assert.deepEqual(readdirSync(at(root, '.gzt-setup')).filter((name) => name.startsWith('left-')), []);
});

test('a file that is not what the list hashes is refused: nothing is unzipped, nothing is written down', { timeout: 300000 }, async (t) => {
  const parts = made();
  // The list hashes another Node than the one every address gives.
  const routes = { [`/${FILE.node}`]: parts.zips.node, '/mirror/node.zip': parts.zips.node };
  const server = await serving(routes);
  t.after(() => server.close());
  const root = makeRoot('runtime-hash');
  const list = manifest({ base: server.base, hashes: { ...parts.hashes, node: sha256('another node, made up') }, mirrors: { node: [`${server.base}/mirror/node.zip`] } });
  put(at(root, '.gzt-setup/RELEASES.md'), list);
  const answer = await run(root);
  assert.equal(answer.status, 1);
  assert.equal(answer.result.status, 'fail');
  assert.ok(answer.result.message.includes('下载的文件和清单对不上'), answer.result.message);
  assert.ok(answer.result.message.includes('没有解开它'), answer.result.message);
  // Both addresses were asked, and both gave a file: the mirror is tried for a bad file as well.
  assert.deepEqual([...server.hits].sort(), [`/${FILE.node}`, '/mirror/node.zip'].sort());
  assert.equal(existsSync(at(root, 'runtime')), false, 'nothing was unzipped');
  assert.equal(existsSync(installedFile(root)), false, 'no hash was written down');
  assert.equal(existsSync(at(root, '.gzt-setup/state.json')), false, 'the step is not written down as done');
  // What came is kept under a name of its own, so that a next run does not take it for the file.
  assert.equal(existsSync(at(root, `.gzt-setup/downloads/${FILE.node}.part`)), true);
  assert.equal(existsSync(at(root, `.gzt-setup/downloads/${FILE.node}`)), false);
});

test('where the address of the list does not answer, a mirror of the second table is asked, and it is said', { timeout: 300000 }, async (t) => {
  const parts = made();
  const routes = {
    [`/${FILE.node}`]: { status: 404 },
    '/one-mirror/node.zip': { status: 500 },
    '/second-mirror/node.zip': parts.zips.node,
    [`/${FILE.python}`]: parts.zips.python,
    [`/${FILE.pycryptodome}`]: parts.zips.pycryptodome,
  };
  const server = await serving(routes);
  t.after(() => server.close());
  const root = makeRoot('runtime-mirror');
  trustBinaries(root);
  put(at(root, '.gzt-setup/RELEASES.md'), manifest({ base: server.base, hashes: parts.hashes, mirrors: { node: [`${server.base}/one-mirror/node.zip`, `${server.base}/second-mirror/node.zip`] } }));
  const answer = await run(root);
  assert.equal(answer.result.status, 'ok', answer.stdout);
  assert.deepEqual(server.hits, [`/${FILE.node}`, '/one-mirror/node.zip', '/second-mirror/node.zip', `/${FILE.python}`, `/${FILE.pycryptodome}`]);
  assert.equal(existsSync(at(root, `.gzt-setup/downloads/${FILE.node}`)), true, 'what a mirror gave is the file of the list\'s name');
  assert.deepEqual(said(answer).filter((line) => line.includes('镜像站')), [`原来的地址下载不了 ${FILE.node}，换一个镜像站再试。`, `原来的地址下载不了 ${FILE.node}，换一个镜像站再试。`]);
  assert.equal(installed(root).components.node.sha256, parts.hashes.node);
});

test('where no address gives the file, the step fails and says it could not be downloaded', { timeout: 300000 }, async (t) => {
  const parts = made();
  const server = await serving({ '/mirror/node.zip': { status: 503 } });
  t.after(() => server.close());
  const root = makeRoot('runtime-none');
  put(at(root, '.gzt-setup/RELEASES.md'), manifest({ base: server.base, hashes: parts.hashes, mirrors: { node: [`${server.base}/mirror/node.zip`] } }));
  const answer = await run(root);
  assert.equal(answer.result.status, 'fail');
  assert.ok(answer.result.message.includes('Node 22.23.4 下载不下来'), answer.result.message);
  assert.equal(answer.result.message.includes('对不上'), false, 'nothing came, so nothing is compared');
  assert.equal(existsSync(installedFile(root)), false);
});

test('a file that is already in the folder of downloads with the hash of the list is not fetched again', { timeout: 300000 }, async (t) => {
  const parts = made();
  const server = await serving(Object.fromEntries(['python', 'pycryptodome'].map((name) => [`/${FILE[name]}`, parts.zips[name]])));
  t.after(() => server.close());
  const root = makeRoot('runtime-cached');
  trustBinaries(root);
  put(at(root, `.gzt-setup/downloads/${FILE.node}`), parts.zips.node);
  put(at(root, '.gzt-setup/RELEASES.md'), manifest({ base: server.base, hashes: parts.hashes }));
  const answer = await run(root);
  assert.equal(answer.result.status, 'ok', answer.stdout);
  assert.equal(server.hits.includes(`/${FILE.node}`), false);
  assert.ok(said(answer).includes(`Node 22.23.4 以前下载过，和清单对得上，不再下载。`));
});

test('a stand-in that is not the program the list names is put in its place, is not taken for it, and no hash is written down', { timeout: 300000 }, async (t) => {
  const parts = made();
  const server = await serving(Object.fromEntries(Object.keys(FILE).map((name) => [`/${FILE[name]}`, parts.zips[name]])));
  t.after(() => server.close());
  const root = makeRoot('runtime-fake');
  put(at(root, '.gzt-setup/RELEASES.md'), manifest({ base: server.base, hashes: parts.hashes }));
  // The check is the real one here: it asks the binary, and the binary is not one.
  const first = await run(root);
  assert.equal(first.result.status, 'fail', first.stdout);
  assert.ok(first.result.message.includes('Node 22.23.4 解开以后没有通过检查'), first.result.message);
  assert.equal(existsSync(installedFile(root)), false, 'no hash was written down');
  assert.equal(existsSync(at(root, '.gzt-setup/state.json')), false);
  assert.equal(text(at(root, 'runtime/node/node.exe')), archives.node()['node-v22.23.4-win-x64/node.exe'], 'the file was put in its place, and is not taken for the program');
  assert.equal(server.hits.includes(`/${FILE.python}`), false, 'the step stops at the first part that is not what it must be');
  // The next run does not take the folder that is there for an installed one either: it is put aside, and stays.
  const second = await run(root);
  assert.equal(second.result.status, 'fail');
  const left = readdirSync(at(root, '.gzt-setup')).filter((name) => name.startsWith('left-'));
  assert.equal(left.length, 1, `one folder of what was put aside:\n${left.join('\n')}`);
  assert.equal(existsSync(at(root, `.gzt-setup/${left[0]}/node/node.exe`)), true, 'what stood there was moved, not removed');
});

test('when the list changes a part, that part and the one inside it are fetched again, and the others are left alone', { timeout: 300000 }, async (t) => {
  const parts = made();
  const routes = Object.fromEntries(Object.keys(FILE).map((name) => [`/${FILE[name]}`, parts.zips[name]]));
  const server = await serving(routes);
  t.after(() => server.close());
  const root = makeRoot('runtime-changed');
  trustBinaries(root);
  put(at(root, '.gzt-setup/RELEASES.md'), manifest({ base: server.base, hashes: parts.hashes }));
  assert.equal((await run(root)).result.status, 'ok');
  // A new Python, at another address of the same server.
  const newer = { ...archives.python(), 'python.exe': 'a newer stand-in for python.exe' };
  routes['/python-3.12.11-embed-amd64.zip'] = zipped('python', newer);
  const list = text(at(root, '.gzt-setup/RELEASES.md'));
  const hash = sha256(routes['/python-3.12.11-embed-amd64.zip']);
  put(at(root, '.gzt-setup/RELEASES.md'), list.replace(`| python | 3.12.10 | ${server.base}/${FILE.python} | ${parts.hashes.python} |`, `| python | 3.12.11 | ${server.base}/python-3.12.11-embed-amd64.zip | ${hash} |`));
  assert.notEqual(text(at(root, '.gzt-setup/RELEASES.md')), list);
  server.hits.length = 0;
  const answer = await run(root);
  assert.equal(answer.result.status, 'ok', answer.stdout);
  // The package is put into the new Python from the copy that was fetched before: nothing else is fetched.
  assert.deepEqual(server.hits, ['/python-3.12.11-embed-amd64.zip']);
  assert.equal(text(at(root, 'runtime/python/python.exe')), newer['python.exe']);
  assert.equal(text(at(root, 'runtime/python/Lib/site-packages/Crypto/Cipher/AES.pyd')), archives.pycryptodome()['Crypto/Cipher/AES.pyd'], 'the package went into the new Python');
  const known = installed(root).components;
  assert.deepEqual([known.node.version, known.python.version, known.pycryptodome.version], ['22.23.4', '3.12.11', '3.23.0']);
  // The Python that was there is put aside and stays.
  const left = readdirSync(at(root, '.gzt-setup')).filter((name) => name.startsWith('left-'));
  assert.equal(existsSync(at(root, `.gzt-setup/${left[0]}/python/python.exe`)), true);
  assert.equal(text(at(root, `.gzt-setup/${left[0]}/python/python.exe`)), archives.python()['python.exe']);
});

test('a list that cannot be read fails the step with the sentence of the list', { timeout: 240000 }, async () => {
  const root = makeRoot('runtime-nolist');
  renameSync(at(root, '.gzt-setup/RELEASES.md'), at(root, '.gzt-setup/RELEASES-moved.md'));
  const answer = await run(root);
  assert.equal(answer.result.status, 'fail');
  assert.ok(answer.result.message.includes('第二条命令'), answer.result.message);
  assert.equal(existsSync(installedFile(root)), false);
});

// The real files, named by GZT_INSTALLER_RUNTIME_DIR: node-v22.23.4-win-x64.zip, python-3.12.10-embed-amd64.zip and
// pycryptodome-3.23.0-cp37-abi3-win_amd64.whl, as the three public addresses give them. The step is run for real, into
// a root of its own, and the binaries are asked what they are. The root keeps what a run before installed (it is
// large), so the step fetches on the first run and finds everything there on the next; with GZT_INSTALLER_RUNTIME_FRESH
// what was there is put aside first, and the files are fetched and unzipped again.
const RUNTIMES = process.env.GZT_INSTALLER_RUNTIME_DIR;

test('the real Node, Python and package: fetched, checked by the installer, and asked again here', { timeout: 900000, skip: RUNTIMES === undefined && 'GZT_INSTALLER_RUNTIME_DIR does not name the folder with the three real files' }, async (t) => {
  const file = (name) => path.join(RUNTIMES, FILE[name]);
  for (const name of Object.keys(FILE)) assert.equal(existsSync(file(name)), true, `${FILE[name]} is not in ${RUNTIMES}`);
  const fresh = process.env.GZT_INSTALLER_RUNTIME_FRESH !== undefined;
  const root = stage('runtime-real');
  if (fresh) {
    // The runtime and the folder of the installer's own notes are put aside whole; the root itself stays. (What is put
    // aside stays: a fresh run is asked for by hand, and each leaves one more copy beside the root.)
    putAside(path.join(root, 'runtime'));
    const left = path.join(stage('runtime-real-left'), new Date().toISOString().replace(/[^0-9]/gu, ''));
    if (existsSync(path.join(root, '.gzt-setup'))) {
      mkdirSync(left, { recursive: true });
      renameSync(path.join(root, '.gzt-setup'), path.join(left, '.gzt-setup'));
    }
  }
  const server = await serving(Object.fromEntries(Object.keys(FILE).map((name) => [`/${FILE[name]}`, () => createReadStream(file(name))])));
  t.after(() => server.close());
  const hashes = {};
  for (const name of Object.keys(FILE)) hashes[name] = await new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file(name)).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex'))).on('error', reject);
  });
  // Where the release tool keeps its record (the private tree only): the list of this rehearsal is the list that will be.
  const record = text('release/runtimes.json');
  if (record !== undefined) assert.deepEqual(hashes, Object.fromEntries(Object.keys(FILE).map((name) => [name, JSON.parse(record)[name].sha256])), 'the real files are the ones the release is built with');
  makeRoot('runtime-real', { aside: false, rehearsal: false });
  put(path.join(root, '.gzt-setup', 'RELEASES.md'), manifest({ base: server.base, hashes }));
  const answer = await runSetup(root, ['-Step', 'runtime', '-TaskSuffix', SUFFIX], { timeout: 600000 });
  assert.equal(answer.stderr, '');
  assert.deepEqual(answer.result, { step: 'runtime', status: 'ok', message: 'Node、Python 和 pycryptodome 都在 runtime\\ 里了。', next: 'deps' }, answer.stdout);
  assert.deepEqual(server.hits.sort(), fresh ? Object.values(FILE).map((name) => `/${name}`).sort() : []);
  assert.deepEqual(Object.fromEntries(Object.entries(installed(root).components).map(([name, one]) => [name, one.sha256])), hashes);
  // Asked again, by this test and not by the installer.
  const alone = { ...process.env, PATH: `${process.env.SystemRoot}\\System32` };
  const ask = (exe, args) => spawnSync(exe, args, { encoding: 'utf8', env: alone, timeout: 60000, windowsHide: true });
  const node = ask(path.join(root, 'runtime', 'node', 'node.exe'), ['--version']);
  assert.equal(node.stdout.trim(), 'v22.23.4');
  const pythonExe = path.join(root, 'runtime', 'python', 'python.exe');
  const imported = ask(pythonExe, ['-c', 'import sqlite3, winreg, msvcrt, ctypes, sys; from Crypto.Cipher import AES; print(sys.version.split()[0])']);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout.trim(), '3.12.10');
  const version = ask(pythonExe, ['--version']);
  assert.equal(version.stdout.trim() + version.stderr.trim(), 'Python 3.12.10');
  assert.equal(readFileSync(path.join(root, 'runtime', 'python', 'python312._pth')).toString('latin1'), 'python312.zip\r\n.\r\nLib\\site-packages\r\n# Uncomment to run site.main() automatically\r\nimport site\r\n');
});
