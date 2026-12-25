import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { changedFile, codeStamp } from '../../src/sync/stamp.js';
import { FILES, FOLDER } from '../../src/sync/wecom/files.js';
import { FILES as QMX_FILES, FOLDER as QMX_FOLDER } from '../../src/sync/qmx/files.js';
import { FILES as MAIL_FILES, FOLDER as MAIL_FOLDER } from '../../src/sync/mail/stamp-files.js';
import { fixture } from '../helpers.js';

const HERE = FOLDER;

test('the stamp is made of the files a run of the import is made of, each by its size and the moment it was last written', () => {
  const stamp = codeStamp(HERE, FILES);
  for (const name of FILES) assert.ok(stamp.includes(`${name}=`), name);
  // The thread loads these anew at every run, while the main thread keeps the ones it started with.
  for (const name of ['worker.js', 'sync.js', '../store.js', 'map.js', '../../db/fts.js']) assert.ok(FILES.includes(name), name);
  // The same files give the same stamp.
  assert.equal(codeStamp(HERE, FILES), stamp);
});

test('a file that was written again is named, by a change of size or of the moment it was written; the others are not', () => {
  const dir = fixture('stamp');
  const files = ['a.js', 'b.js'];
  // Written again each time in place: nothing is ever removed.
  writeFileSync(path.join(dir, 'a.js'), 'one');
  writeFileSync(path.join(dir, 'b.js'), 'two');
  const stamp = codeStamp(dir, files);
  assert.equal(changedFile(stamp, dir, files), null);
  writeFileSync(path.join(dir, 'b.js'), 'two and more');
  assert.equal(changedFile(stamp, dir, files), 'b.js');
  // The same size, another moment: a file written again is a file that may have changed.
  const fresh = codeStamp(dir, ['a.js']);
  const later = new Date(Date.now() + 7000);
  utimesSync(path.join(dir, 'a.js'), later, later);
  assert.equal(changedFile(fresh, dir, ['a.js']), 'a.js');
});

/** Every local file a thread loads, through what they load, starting from its own file. */
function loadedBy(folder) {
  const loaded = new Set();
  const walk = (file) => {
    if (loaded.has(file)) return;
    loaded.add(file);
    for (const [, spec] of readFileSync(file, 'utf8').matchAll(/^import\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/gm)) walk(path.resolve(path.dirname(file), spec));
  };
  walk(path.join(folder, 'worker.js'));
  return loaded;
}

/** The channel's list holds to what its thread loads: nothing loaded is left out, and nothing listed is not loaded. */
function heldTo(channel, folder, files) {
  const loaded = loadedBy(folder);
  const relative = (file) => path.relative(folder, file).replace(/\\/g, '/');
  const stamped = files.map((name) => path.resolve(folder, name));
  assert.deepEqual([...loaded].filter((file) => !stamped.includes(file)).map(relative), [], `${channel}: loaded by the thread and not stamped`);
  assert.deepEqual(stamped.filter((file) => !loaded.has(file)).map(relative), [], `${channel}: stamped and not loaded by the thread`);
}

test('every file of the workbench that the WeCom thread of the import loads, through what they load, is in its stamp, and nothing else is', () => {
  heldTo('WeCom', HERE, FILES);
});

test('every file of the workbench that the QMX thread loads, through what they load, is in its stamp, and nothing else is', () => {
  assert.notEqual(QMX_FOLDER, HERE, 'a channel of its own, in a folder of its own');
  heldTo('QMX', QMX_FOLDER, QMX_FILES);
});

test('every file of the workbench that the mail thread loads, through what they load, is in its stamp, and nothing else is', () => {
  heldTo('mail', MAIL_FOLDER, MAIL_FILES);
});

test('a stamp that says nothing of a file, or nothing at all, names the first file', () => {
  assert.equal(changedFile('', HERE, ['worker.js']), 'worker.js');
  assert.equal(changedFile('nothing', HERE, ['worker.js']), 'worker.js');
  assert.equal(changedFile('sync.js=1:1', HERE, ['worker.js', 'sync.js']), 'worker.js');
});
