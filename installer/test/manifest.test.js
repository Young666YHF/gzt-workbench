// Read-Manifest, asked through PowerShell: the list the installer reads is written by release/tools/release-build.mjs,
// so the text given to it here is what that tool writes. Where the tool is not beside the tree (the public repository
// does not carry release/), a copy of its output stands in, and is held to the tool's answer wherever the tool is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { INSTALLER, HERE, powerShell, put, stage } from './helpers.js';

const DRIVER = path.join(HERE, 'drivers', 'read-manifest.ps1');
const LIB = path.join(INSTALLER, 'lib');

const tool = await import(pathToFileURL(path.resolve('release/tools/release-build.mjs')).href).catch((error) => {
  if (error.code === 'ERR_MODULE_NOT_FOUND') return null;
  throw error;
});

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const HASHES = { gzt: sha256('the tree, made up'), node: sha256('node, made up'), python: sha256('python, made up'), pycryptodome: sha256('the wheel, made up') };
const REPO = 'example-owner/gzt';

/** What releasesMarkdown is given for this test. */
const INPUT = {
  repo: REPO,
  version: '0.1.0',
  zipSha256: HASHES.gzt,
  runtimes: {
    node: { version: '22.23.4', url: 'https://nodejs.example/dist/v22.23.4/node-v22.23.4-win-x64.zip', sha256: HASHES.node, mirrors: ['https://mirror.example/node/node-v22.23.4-win-x64.zip'] },
    python: { version: '3.12.10', url: 'https://python.example/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip', sha256: HASHES.python, mirrors: ['https://mirror.example/python/python-3.12.10-embed-amd64.zip', 'https://second.example/python/python-3.12.10-embed-amd64.zip'] },
    pycryptodome: { version: '3.23.0', url: 'https://packages.example/pycryptodome-3.23.0-cp37-abi3-win_amd64.whl', sha256: HASHES.pycryptodome, mirrors: ['https://mirror.example/pycryptodome-3.23.0-cp37-abi3-win_amd64.whl'] },
  },
};

/** The list as the tool wrote it once, with the hashes left out: they are filled in from HASHES. */
const COPY = `# Releases

每个部件当前的版本、下载地址和 SHA-256。由发版脚本生成，不手改。

| component | version | url | sha256 |
|---|---|---|---|
| gzt | 0.1.0 | https://github.com/${REPO}/releases/download/v0.1.0/gzt-0.1.0.zip | __gzt__ |
| node | 22.23.4 | https://nodejs.example/dist/v22.23.4/node-v22.23.4-win-x64.zip | __node__ |
| python | 3.12.10 | https://python.example/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip | __python__ |
| pycryptodome | 3.23.0 | https://packages.example/pycryptodome-3.23.0-cp37-abi3-win_amd64.whl | __pycryptodome__ |

镜像站放的是同样的文件；下载来的东西好不好，由上面的哈希决定，不由镜像站决定。

| for | url |
|---|---|
| gzt | https://gh-proxy.com/https://github.com/${REPO}/releases/download/v0.1.0/gzt-0.1.0.zip |
| gzt | https://ghproxy.net/https://github.com/${REPO}/releases/download/v0.1.0/gzt-0.1.0.zip |
| node | https://mirror.example/node/node-v22.23.4-win-x64.zip |
| python | https://mirror.example/python/python-3.12.10-embed-amd64.zip |
| python | https://second.example/python/python-3.12.10-embed-amd64.zip |
| pycryptodome | https://mirror.example/pycryptodome-3.23.0-cp37-abi3-win_amd64.whl |
`.trimEnd() + '\n';
const filled = (template) => template.replace(/__([a-z]+)__/gu, (_match, name) => HASHES[name]);

test('the copy of the list in this file is what the release tool writes', { skip: tool === null && 'release/tools/release-build.mjs is not beside this tree' }, () => {
  assert.equal(tool.releasesMarkdown(INPUT), filled(COPY));
});

/** What Read-Manifest makes of a list. @param {string} list @returns {{ answer?: object, error?: string, status: number | null }} */
function read(list, name = 'one') {
  const dir = stage(`manifest-${name}`);
  const file = path.join(dir, 'RELEASES.md');
  put(file, list);
  const run = powerShell(['-File', DRIVER, '-Lib', LIB, '-File', file]);
  if (run.status === 0) return { answer: JSON.parse(run.stdout), status: run.status };
  return { error: run.stdout.replace(/^ERROR: /u, ''), status: run.status, stderr: run.stderr };
}

test('the four rows of the first table and the mirror rows of the second are read as the release tool writes them', { timeout: 120000 }, () => {
  const { answer, error } = read(filled(COPY));
  assert.equal(error, undefined, error);
  // A hash table has no order of its own: the four are asked for by name.
  assert.deepEqual(Object.keys(answer.Components).sort(), ['gzt', 'node', 'pycryptodome', 'python']);
  assert.deepEqual(Object.keys(answer.Mirrors).sort(), ['gzt', 'node', 'pycryptodome', 'python']);
  assert.deepEqual(answer.Components.gzt, { Version: '0.1.0', Url: `https://github.com/${REPO}/releases/download/v0.1.0/gzt-0.1.0.zip`, Sha256: HASHES.gzt });
  assert.deepEqual(answer.Components.pycryptodome, { Version: '3.23.0', Url: 'https://packages.example/pycryptodome-3.23.0-cp37-abi3-win_amd64.whl', Sha256: HASHES.pycryptodome });
  // Each mirror of the tree is the full address with the mirror in front; the order is the list's own.
  assert.deepEqual(answer.Mirrors.gzt, [`https://gh-proxy.com/https://github.com/${REPO}/releases/download/v0.1.0/gzt-0.1.0.zip`, `https://ghproxy.net/https://github.com/${REPO}/releases/download/v0.1.0/gzt-0.1.0.zip`]);
  assert.deepEqual(answer.Mirrors.python, ['https://mirror.example/python/python-3.12.10-embed-amd64.zip', 'https://second.example/python/python-3.12.10-embed-amd64.zip']);
  assert.deepEqual(answer.Mirrors.node, ['https://mirror.example/node/node-v22.23.4-win-x64.zip']);
  assert.deepEqual(answer.Mirrors.pycryptodome, ['https://mirror.example/pycryptodome-3.23.0-cp37-abi3-win_amd64.whl']);
});

test('a list with line endings of Windows and a byte-order mark reads the same', { timeout: 120000 }, () => {
  const crlf = `﻿${filled(COPY).replace(/\n/gu, '\r\n')}`;
  const plain = read(filled(COPY), 'plain');
  assert.equal(plain.error, undefined, plain.error);
  assert.deepEqual(read(crlf, 'crlf').answer, plain.answer);
});

test('each of the four rows is wanted: one missing is refused, and the row is named', { timeout: 240000 }, async (t) => {
  for (const name of ['gzt', 'node', 'python', 'pycryptodome']) {
    await t.test(name, () => {
      const without = filled(COPY).replace(new RegExp(`^\\| ${name} \\|.*\\n`, 'mu'), '');
      assert.notEqual(without, filled(COPY), 'the row was taken out');
      const { error, status } = read(without, `no-${name}`);
      assert.notEqual(status, 0);
      assert.match(error, new RegExp(`row ${name} is not in the list`, 'u'));
    });
  }
});

test('a hash that is not 64 hexadecimal characters is refused', { timeout: 120000 }, () => {
  for (const [name, bad] of [
    ['short', HASHES.node.slice(0, 63)],
    ['not-hex', `z${HASHES.node.slice(1)}`],
    ['empty', ''],
    ['cut-in-two', `${HASHES.node.slice(0, 32)} ${HASHES.node.slice(32)}`],
  ]) {
    const list = filled(COPY).replace(HASHES.node, () => bad);
    const { error, status } = read(list, `hash-${name}`);
    assert.notEqual(status, 0, `"${name}" was taken`);
    assert.match(error, /node/u);
  }
});

test('a list without the table, or a row without its address, is refused', { timeout: 120000 }, () => {
  assert.match(read('# Releases\n\nnothing here\n', 'empty').error ?? '', /table of components/u);
  const noUrl = filled(COPY).replace('https://nodejs.example/dist/v22.23.4/node-v22.23.4-win-x64.zip', '');
  assert.match(read(noUrl, 'no-url').error ?? '', /address of node/u);
  const plainHttp = filled(COPY).replace('https://nodejs.example/', 'http://nodejs.example/');
  assert.match(read(plainHttp, 'plain-http').error ?? '', /https/u);
  // ... while a rehearsal's own server on the loopback address is.
  const loopback = filled(COPY).replace('https://nodejs.example/', 'http://127.0.0.1:8080/');
  assert.equal(read(loopback, 'loopback').answer?.Components.node.Url, 'http://127.0.0.1:8080/dist/v22.23.4/node-v22.23.4-win-x64.zip');
});
