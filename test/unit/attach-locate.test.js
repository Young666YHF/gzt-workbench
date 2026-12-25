import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AttachmentError, resolveAttachmentFile } from '../../src/server/attach/locate.js';
import { fixture } from '../helpers.js';

/** Two folders that may be read, and one that may not. Written again each time in place: nothing is ever removed. */
const ROOT = fixture('attach/root');
const OTHER_ROOT = fixture('attach/other-root');
const OUTSIDE = fixture('attach/outside');
for (const dir of [ROOT, path.join(ROOT, 'deep'), OTHER_ROOT, path.join(OTHER_ROOT, 'in'), OUTSIDE]) mkdirSync(dir, { recursive: true });
const INSIDE = path.join(ROOT, 'a.txt');
const DEEP = path.join(ROOT, 'deep', 'b.txt');
const IN_OTHER = path.join(OTHER_ROOT, 'in', 'c.txt');
const BEYOND = path.join(OUTSIDE, 'secret.txt');
writeFileSync(INSIDE, 'in the folder');
writeFileSync(DEEP, 'deeper in the folder');
writeFileSync(IN_OTHER, 'in the other folder');
writeFileSync(BEYOND, 'outside both');
// A link inside the allowed folder that leads outside it, as a junction does.
const LINK = path.join(ROOT, 'to-outside');
try {
  symlinkSync(OUTSIDE, LINK, 'junction');
} catch (err) {
  // It is there from an earlier run: it is not replaced, only left as it is.
  if (err.code !== 'EEXIST') throw err;
}

const ROOTS = [ROOT, OTHER_ROOT];
/** A drive that is not there: as F: when the dock is unplugged. */
const NO_SUCH_ROOT = path.join(fixture('attach'), 'no-such-drive');

const refused = (code) => (err) => err instanceof AttachmentError && err.code === code;
const NOT_ON_THIS_COMPUTER = 'file not on this computer';
const MISSING = 'file missing';

test('a file in one of the allowed folders is found by its real place and its size', () => {
  const found = resolveAttachmentFile(INSIDE, ROOTS);
  assert.equal(found.file, realpathSync.native(INSIDE));
  assert.equal(found.size, statSync(INSIDE).size);
  assert.equal(found.ext, 'txt');
  assert.equal(resolveAttachmentFile(DEEP, ROOTS).size, statSync(DEEP).size);
  assert.equal(resolveAttachmentFile(IN_OTHER, ROOTS).file, realpathSync.native(IN_OTHER));
});

test('the spelling of the path and of the folder does not matter on this system: case and slashes', () => {
  const backslash = INSIDE.replace(/\//g, '\\');
  const otherCase = backslash.toUpperCase().replace(/A\.TXT$/, 'a.txt');
  assert.equal(resolveAttachmentFile(otherCase, ROOTS.map((root) => root.toUpperCase().replace(/\//g, '\\'))).size, statSync(INSIDE).size);
  // With a redundant step down and up.
  assert.equal(resolveAttachmentFile(path.join(ROOT, 'deep', '..', 'a.txt'), ROOTS).size, statSync(INSIDE).size);
});

test('anything that is not plainly a file in a folder is missing, and the folder it is in is told by nothing', () => {
  // No path at all: the computer never downloaded the file.
  assert.throws(() => resolveAttachmentFile('', ROOTS), refused(NOT_ON_THIS_COMPUTER));
  assert.throws(() => resolveAttachmentFile(undefined, ROOTS), refused(NOT_ON_THIS_COMPUTER));
  // Outside both folders, by a direct path, by a step out of a folder, and through a link that leads out.
  for (const file of [BEYOND, path.join(ROOT, '..', 'outside', 'secret.txt'), path.join(LINK, 'secret.txt'), path.join(ROOT, 'to-outside', 'secret.txt')]) {
    assert.throws(() => resolveAttachmentFile(file, ROOTS), refused(MISSING), file);
  }
  // A share on another machine, a stream behind a file's name, a relative path, a folder.
  for (const file of ['\\\\server\\share\\a.txt', '//server/share/a.txt', `${INSIDE}:stream`, 'attach/root/a.txt', 'a.txt', ROOT, path.join(ROOT, 'deep'), `${ROOT}\\`]) {
    assert.throws(() => resolveAttachmentFile(file, ROOTS), refused(MISSING), file);
  }
  // Not there at all.
  assert.throws(() => resolveAttachmentFile(path.join(ROOT, 'never-written.txt'), ROOTS), refused(MISSING));
});

test('a folder that is not there, as a drive that is offline, keeps the other folder working and makes its own files missing', () => {
  const gone = [NO_SUCH_ROOT, ROOT];
  assert.equal(resolveAttachmentFile(INSIDE, gone).size, statSync(INSIDE).size);
  assert.throws(() => resolveAttachmentFile(path.join(NO_SUCH_ROOT, 'x', 'a.png'), gone), refused(MISSING));
  // With no folder allowed, nothing is found.
  assert.throws(() => resolveAttachmentFile(INSIDE, []), refused(MISSING));
});

test('a "folder" that is a file is no folder: nothing is inside it', () => {
  assert.throws(() => resolveAttachmentFile(INSIDE, [INSIDE]), refused(MISSING));
  assert.throws(() => resolveAttachmentFile(DEEP, [DEEP]), refused(MISSING));
  // But a file is inside the folder it is in.
  assert.equal(resolveAttachmentFile(DEEP, [path.dirname(DEEP)]).size, statSync(DEEP).size);
});

test('a folder whose name begins with another\'s is not inside it', () => {
  const NEIGHBOUR = fixture('attach/root-neighbour');
  mkdirSync(path.join(NEIGHBOUR, 'deep'), { recursive: true });
  const inside = path.join(NEIGHBOUR, 'deep', 'b.txt');
  writeFileSync(inside, 'a file that looks near');
  // "attach/root-neighbour/deep/b.txt" begins with "attach/root": it is not in the folder "attach/root".
  assert.throws(() => resolveAttachmentFile(inside, [ROOT]), refused(MISSING));
  assert.equal(resolveAttachmentFile(DEEP, [ROOT]).size, statSync(DEEP).size, 'the one that is inside still is');
});

test('a file is given by where it really is, not by the way it was written', () => {
  // A link inside the folder that leads to another place inside it: the file is given by that place.
  const alias = path.join(ROOT, 'deep-alias');
  try {
    symlinkSync(path.join(ROOT, 'deep'), alias, 'junction');
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  const throughTheLink = resolveAttachmentFile(path.join(alias, 'b.txt'), ROOTS);
  assert.equal(throughTheLink.file, realpathSync.native(DEEP));
  assert.notEqual(throughTheLink.file.toLowerCase(), path.join(alias, 'b.txt').toLowerCase());
  assert.equal(throughTheLink.ext, 'txt');
  assert.equal(throughTheLink.size, statSync(DEEP).size);
});

/** A system of places as a test describes it: what each path leads to, and what is there. */
function fakeSystem({ places = {}, files = [], folders = [] } = {}) {
  const asked = [];
  const realpath = (file) => {
    asked.push(['realpath', file]);
    if (!(file in places)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return places[file];
  };
  const stat = (file) => {
    asked.push(['stat', file]);
    if (files.includes(file)) return { isFile: () => true, isDirectory: () => false, size: 10 };
    if (folders.includes(file)) return { isFile: () => false, isDirectory: () => true, size: 0 };
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  return { asked, realpath, stat };
}

test('a path that is not plainly of a drive is refused before anything is asked of the system: a share would be asked of the network', () => {
  const world = fakeSystem({ places: { 'D:\\allowed\\a.txt': 'D:\\allowed\\a.txt', 'D:\\allowed': 'D:\\allowed' }, files: ['D:\\allowed\\a.txt'], folders: ['D:\\allowed'] });
  // The one that is plainly of a drive is found.
  assert.equal(resolveAttachmentFile('D:\\allowed\\a.txt', ['D:\\allowed'], world).size, 10);
  assert.deepEqual(world.asked, [
    ['realpath', 'D:\\allowed\\a.txt'],
    ['stat', 'D:\\allowed\\a.txt'],
    ['realpath', 'D:\\allowed'],
    ['stat', 'D:\\allowed'],
  ]);
  // The others are refused without a question.
  for (const file of ['\\\\server\\share\\a.txt', '//server/share/a.txt', 'D:\\allowed\\a.txt:hidden', 'allowed\\a.txt', 'D:a.txt']) {
    const before = world.asked.length;
    assert.throws(() => resolveAttachmentFile(file, ['D:\\allowed'], world), refused(MISSING), file);
    assert.equal(world.asked.length, before, `nothing was asked of the system for ${file}`);
  }
});

test('a folder that cannot be found (a drive that is offline) or that is a file holds nothing, whatever is asked of it', () => {
  // The file is there by its path, but the folder it must be in cannot be found.
  const offline = fakeSystem({ places: { 'F:\\files\\a.png': 'F:\\files\\a.png' }, files: ['F:\\files\\a.png'] });
  assert.throws(() => resolveAttachmentFile('F:\\files\\a.png', ['F:\\files'], offline), refused(MISSING));
  // The "folder" is a file.
  const notAFolder = fakeSystem({ places: { 'D:\\allowed': 'D:\\allowed', 'D:\\allowed\\a.txt': 'D:\\allowed\\a.txt' }, files: ['D:\\allowed', 'D:\\allowed\\a.txt'] });
  assert.throws(() => resolveAttachmentFile('D:\\allowed\\a.txt', ['D:\\allowed'], notAFolder), refused(MISSING));
  // What the path leads to is a folder, not a file.
  const isAFolder = fakeSystem({ places: { 'D:\\allowed\\a.txt': 'D:\\allowed\\a.txt', 'D:\\allowed': 'D:\\allowed' }, folders: ['D:\\allowed\\a.txt', 'D:\\allowed'] });
  assert.throws(() => resolveAttachmentFile('D:\\allowed\\a.txt', ['D:\\allowed'], isAFolder), refused(MISSING));
  // And nothing is there at all by that path.
  const nowhere = fakeSystem({ places: { 'D:\\allowed': 'D:\\allowed' }, folders: ['D:\\allowed'] });
  assert.throws(() => resolveAttachmentFile('D:\\allowed\\gone.txt', ['D:\\allowed'], nowhere), refused(MISSING));
});

test('the extension of the file is given in small letters, whatever the name says', () => {
  const capitals = path.join(ROOT, 'CAPITAL.PNG');
  writeFileSync(capitals, 'a picture in capitals');
  assert.equal(resolveAttachmentFile(capitals, ROOTS).ext, 'png');
  // And a file with no extension at all has none.
  const none = path.join(ROOT, 'no-extension');
  writeFileSync(none, 'a file with no extension');
  assert.equal(resolveAttachmentFile(none, ROOTS).ext, '');
});

test('an allowed folder that is a whole drive holds every file of it, however the folder is written', () => {
  // One file at the root of F:, and the root itself; the system gives the root always the one way.
  const world = fakeSystem({ places: { 'F:\\a.txt': 'F:\\a.txt', 'F:\\': 'F:\\', 'F:/': 'F:\\' }, files: ['F:\\a.txt'], folders: ['F:\\'] });
  assert.equal(resolveAttachmentFile('F:\\a.txt', ['F:\\'], world).size, 10);
  assert.equal(resolveAttachmentFile('F:\\a.txt', ['F:/'], world).size, 10);
});
