import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createFileCheck } from '../../src/server/read/files.js';
import { fixture } from '../helpers.js';

const ROOT = fixture('attach/files-root');
const OUTSIDE = fixture('attach/files-outside');
// A folder whose name begins with the allowed folder's name: a prefix match is not enough.
const SIBLING = fixture('attach/files-root-sibling');
for (const dir of [ROOT, path.join(ROOT, 'folder'), OUTSIDE, SIBLING]) mkdirSync(dir, { recursive: true });
const INSIDE = path.join(ROOT, 'a.txt');
const BEYOND = path.join(OUTSIDE, 'b.txt');
const NEXT_DOOR = path.join(SIBLING, 'c.txt');
const ABOVE = path.join(ROOT, '..', 'files-above.txt');
// Written again each time in place: nothing is ever removed.
writeFileSync(INSIDE, 'in the allowed folder');
writeFileSync(BEYOND, 'outside it');
writeFileSync(NEXT_DOOR, 'a name that begins the same way');
writeFileSync(ABOVE, 'in the folder above the allowed one');
// A link inside the allowed folder that leads outside it, as a junction does.
try {
  symlinkSync(OUTSIDE, path.join(ROOT, 'escape'), 'junction');
} catch (err) {
  if (err.code !== 'EEXIST') throw err;
}
// A stream of the file behind its name, as NTFS keeps them: it is there, and it is not the file.
try {
  writeFileSync(`${INSIDE}:hidden`, 'a stream behind the name');
} catch {
  // a file system without streams: there is none to be found, which is the answer wanted all the same
}
const THROUGH = path.join(ROOT, 'escape', 'b.txt');

/** A check of a file that counts what it is asked, and answers as told: it throws when the file is not there. */
function counted(answer = () => true) {
  const asked = [];
  return {
    asked,
    locate: (file) => {
      asked.push(file);
      if (!answer()) throw new Error('not there');
    },
  };
}

test('a file under an allowed folder is looked for; one anywhere else is not, and is said to be missing', () => {
  const { asked, locate } = counted();
  const check = createFileCheck({ roots: [ROOT], locate });
  assert.equal(check(INSIDE), true);
  assert.deepEqual(asked, [INSIDE]);
  for (const file of [BEYOND, NEXT_DOOR, path.join(ROOT, '..', 'files-outside', 'b.txt'), 'data/a.txt', '', undefined, null]) {
    assert.equal(check(file), false, String(file));
  }
  assert.equal(asked.length, 1, 'a path outside the allowed folders is not looked for at all');
});

test('the spelling of the path does not matter: another case, another slash', () => {
  const { locate } = counted();
  const check = createFileCheck({ roots: [ROOT.toUpperCase().replace(/\\/g, '/')], locate });
  assert.equal(check(INSIDE.toLowerCase().replace(/\\/g, '/')), true);
  assert.equal(check(INSIDE.replace(/\\/g, '/') + path.sep + '..' + path.sep + 'a.txt'), true);
});

test('a file is said to be there only where the address of attachments would send it from', () => {
  const check = createFileCheck({ roots: [ROOT] });
  assert.equal(check(INSIDE), true);
  // A folder, a file through a link out of the folders, one in the folder above, one that is gone, a stream behind the name of one,
  // a path that is not of a drive, and a share on another machine: the address of attachments refuses every one, so the page is told the file is missing.
  const notThere = [
    [path.join(ROOT, 'folder'), 'a folder is no file'],
    [THROUGH, 'through a link that leads out of the folders'],
    [ABOVE, 'in the folder above the allowed one'],
    [path.join(ROOT, 'gone.txt'), 'gone'],
    [`${INSIDE}:hidden`, 'a stream behind the name'],
    ['a.txt', 'a path that is not of a drive'],
    ['\\\\server\\share\\a.txt', 'a share on another machine'],
  ];
  for (const [file, why] of notThere) assert.equal(check(file), false, why);
  assert.equal(check(INSIDE), true, 'and the file itself is still there');
});

test('the answer is kept for half a minute and asked for again after it', () => {
  let clock = 1_000_000;
  let there = true;
  let asks = 0;
  const { locate } = counted(() => (asks += 1, there));
  const check = createFileCheck({ roots: [ROOT], now: () => clock, ttlMs: 30000, locate });
  assert.equal(check(INSIDE), true);
  clock += 10000;
  assert.equal(check(INSIDE), true);
  assert.equal(asks, 1);
  // The file went away meanwhile: found so once the kept answer is over.
  there = false;
  clock += 21000;
  assert.equal(check(INSIDE), false);
  assert.equal(asks, 2);
  // And it stays missing without asking again.
  assert.equal(check(INSIDE), false);
  assert.equal(asks, 2);
});

test('a clock that went backwards does not keep an answer for ever', () => {
  let clock = 1_000_000;
  let asks = 0;
  const { locate } = counted(() => (asks += 1, true));
  const check = createFileCheck({ roots: [ROOT], now: () => clock, ttlMs: 30000, locate });
  check(INSIDE);
  clock -= 5000;
  check(INSIDE);
  assert.equal(asks, 2);
});

test('when the store is full it is emptied', () => {
  const files = ['one.txt', 'two.txt', 'three.txt', 'four.txt'].map((name) => path.join(ROOT, name));
  for (const file of files) writeFileSync(file, 'x');
  const { asked, locate } = counted();
  const check = createFileCheck({ roots: [ROOT], max: 3, locate });
  for (const file of files.slice(0, 3)) assert.equal(check(file), true);
  // The fourth path does not fit: the store is emptied before it is looked for.
  assert.equal(check(files[3]), true);
  assert.equal(check(files[0]), true);
  assert.deepEqual(asked, [...files, files[0]], 'the first path is looked for again, since it is no longer kept');
});
