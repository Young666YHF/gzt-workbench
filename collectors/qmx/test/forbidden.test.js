// The collector must not be able to send anything, touch online documents, call a model,
// track read receipts, look people up or reach the network. A hit fails with file and line.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const COLLECTOR = path.resolve(import.meta.dirname, '..', 'collector');
const SCANNED = ['sidecar.js', 'server.js', 'agent.js', 'tap.js'];
const EXPECTED = ['agent.js', 'provision.js', 'server.js', 'sidecar.js', 'status.js', 'tap.js'];

const FORBIDDEN = [
  'sendTextMessage',
  'sendDocumentMessage',
  'forwardMessage',
  '/api/send',
  '/api/doc',
  'token:get',
  'searchContactList',
  'phone',
  'onMessageStatus',
  'corpus',
  'whitelist',
  'Network.enable',
  'Input.insertText',
  'clipboard',
  'read-tracking',
  'panel',
  'aiReply',
  'fetch(',
  'https.request',
  'http.request',
  'wr.m',
];

// What each file may import, and nothing else. Everything else is a capability the collector
// must not have. Built-in modules are written with the node: prefix; local ones with their extension.
const ALLOWED_IMPORTS = {
  'sidecar.js': ['node:child_process', 'node:fs', 'node:path', './provision.js', './server.js', './status.js'],
  'server.js': ['node:crypto', 'node:fs', 'node:http', 'node:path', './status.js', './tap.js'],
  'agent.js': [],
  'tap.js': ['node:fs', 'node:path'],
};

function readLines(name) {
  return fs.readFileSync(path.join(COLLECTOR, name), 'utf8').split(/\r?\n/);
}

test('the collector directory holds only the expected source files and no package of its own', () => {
  const present = fs.readdirSync(COLLECTOR).filter((name) => name.endsWith('.js')).sort();
  assert.deepEqual(present, EXPECTED);
  // The collector runs on the built-in modules of Node alone: nothing to install, so no package file,
  // and none is needed to say what kind of modules these are (the repository says it for all of them).
  assert.equal(fs.existsSync(path.join(COLLECTOR, '..', 'package.json')), false, 'collectors/qmx carries a package.json of its own');
});

test('the four collector sources contain none of the forbidden strings', async (t) => {
  for (const name of SCANNED) {
    await t.test(name, () => {
      const hits = [];
      readLines(name).forEach((line, at) => {
        for (const needle of FORBIDDEN) if (line.includes(needle)) hits.push({ line: at + 1, needle });
      });
      assert.deepEqual(hits, [], 'forbidden string in ' + name + ': ' + JSON.stringify(hits));
    });
  }
});

test('the four collector sources import only what their allow-list names, and load nothing at run time', async (t) => {
  for (const name of SCANNED) {
    await t.test(name, () => {
      const text = readLines(name).join('\n');
      // Static import statements only: no CommonJS loading and no dynamic import anywhere.
      assert.equal(/\brequire\s*\(/.test(text), false, name + ' loads a module with require()');
      assert.equal(/\bimport\s*\(/.test(text), false, name + ' loads a module at run time');
      const loaded = [...text.matchAll(/^\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm)].map((m) => m[1]);
      for (const id of loaded) {
        // Everything allowed is a built-in module with the node: prefix or a local file with its extension.
        assert.ok(ALLOWED_IMPORTS[name].includes(id), name + ' imports a module outside its allow-list: ' + id);
      }
    });
  }
});
