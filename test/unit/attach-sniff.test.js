import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inlineType } from '../../src/server/attach/sniff.js';
import { fixture } from '../helpers.js';

/** Where the sample files are written. Written again each time in place: nothing is ever removed. */
const DIR = fixture('attach/sniff');
mkdirSync(DIR, { recursive: true });

/** Writes a sample file and gives its place. @param {string} name @param {Buffer | string} content */
const sample = (name, content) => {
  const file = path.join(DIR, name);
  writeFileSync(file, content);
  return file;
};

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const GIF = Buffer.from('GIF89a' + '\u0000\u0000\u0000');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x1c, 0x00, 0x00, 0x00]), Buffer.from('WEBP'), Buffer.from('VP8 ')]);
const MP4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypisom'), Buffer.from([0x00, 0x00, 0x02, 0x00])]);
const MP3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
const MP3_BARE = Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00]);
const PDF = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n');

test('the eight kinds a browser may show are known by the name of the file and by what is in it, both', () => {
  const cases = [
    ['a.png', PNG, 'png', 'image/png'],
    ['b.jpg', JPG, 'jpg', 'image/jpeg'],
    ['c.jpeg', JPG, 'jpeg', 'image/jpeg'],
    ['d.gif', GIF, 'gif', 'image/gif'],
    ['e.webp', WEBP, 'webp', 'image/webp'],
    ['f.mp4', MP4, 'mp4', 'video/mp4'],
    ['g.mp3', MP3, 'mp3', 'audio/mpeg'],
    ['h.mp3', MP3_BARE, 'mp3', 'audio/mpeg'],
    ['i.pdf', PDF, 'pdf', 'application/pdf'],
  ];
  for (const [name, content, ext, mime] of cases) {
    const file = sample(name, content);
    assert.deepEqual({ ...inlineType(file, ext) }, { mime, transcode: false }, `${name} with the extension ${ext}`);
    // The extension of the path is taken when the row has none.
    assert.equal(inlineType(file, '').mime, mime, `${name} by the extension of its path`);
    // In any case.
    assert.equal(inlineType(file, ext.toUpperCase()).mime, mime, `${name} in capitals`);
  }
});

test('a text is a text when it is no binary, in whatever way its words are written', () => {
  const utf8 = sample('notes.txt', '你好，世界\nsecond line\n');
  assert.deepEqual({ ...inlineType(utf8, 'txt') }, { mime: 'text/plain; charset=utf-8', transcode: true });
  // The same words the way many programs of this country write them (gb18030).
  const gb = sample('notes-gb.txt', Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0xca, 0xc0, 0xbd, 0xe7, 0x0a]));
  assert.equal(inlineType(gb, 'txt').mime, 'text/plain; charset=utf-8');
  const empty = sample('empty.txt', '');
  assert.equal(inlineType(empty, 'txt').mime, 'text/plain; charset=utf-8');
  // With no extension on the row, from the path; and in capitals.
  assert.equal(inlineType(utf8, '').mime, 'text/plain; charset=utf-8');
  assert.equal(inlineType(utf8, 'TXT').mime, 'text/plain; charset=utf-8');
});

test('anything else is not shown by the browser from the workbench, whatever its name says', () => {
  // A page that says it is a picture, a text that is a program, a text with nothing of a text in it.
  assert.equal(inlineType(sample('lie.png', '<html><script>alert(1)</script></html>'), 'png'), null);
  assert.equal(inlineType(sample('lie.txt', '<script>alert(1)</script>'), 'txt')?.mime, 'text/plain; charset=utf-8', 'a text that is a page is still only a text: the browser shows the words');
  assert.equal(inlineType(sample('program.txt', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100, 0x00), Buffer.from('This program cannot be run')]), 'txt')), null, 'a program: zeros right behind its first two letters');
  assert.equal(inlineType(sample('nul.txt', 'looks like text\u0000but has a NUL'), 'txt'), null, 'a NUL anywhere in the first look');
  // A picture under the name of another kind of picture.
  assert.equal(inlineType(sample('not-a-jpg.jpg', PNG), 'jpg'), null);
  assert.equal(inlineType(sample('not-a-pdf.pdf', Buffer.from('%PDF')), 'pdf'), null, 'too short to be a PDF');
  // The kinds the spec leaves out: a page of vector pictures, a page of a web server, a shortcut, a mail, encrypted cache.
  for (const [name, ext] of [
    ['vector.svg', 'svg'],
    ['page.html', 'html'],
    ['page.htm', 'htm'],
    ['page.xhtml', 'xhtml'],
    ['script.js', 'js'],
    ['page.mht', 'mht'],
    ['link.lnk', 'lnk'],
    ['tool.exe', 'exe'],
    ['cache.dat', 'dat'],
    ['archive.zip', 'zip'],
    ['sheet.xlsx', 'xlsx'],
    ['document.docx', 'docx'],
    ['audio.silk', 'silk'],
    ['nothing', ''],
  ]) {
    assert.equal(inlineType(sample(name, 'anything at all'), ext), null, name);
  }
});

test('the other kinds are known by what is in them too, not by their name alone', () => {
  for (const [name, ext] of [
    ['not-a-webp.webp', 'webp'],
    ['not-an-mp4.mp4', 'mp4'],
    ['not-a-gif.gif', 'gif'],
  ]) {
    assert.equal(inlineType(sample(name, PNG), ext), null, name);
  }
  for (const [name, content] of [
    ['not-mp3-a.mp3', PNG],
    ['not-mp3-b.mp3', Buffer.from([0xff, 0xfa, 0x00])],
  ]) {
    assert.equal(inlineType(sample(name, content), 'mp3'), null, name);
  }
  // And a file too short to hold what it says it is.
  assert.equal(inlineType(sample('short.mp4', Buffer.from([0, 0, 0, 0x18, 0x66])), 'mp4'), null);
  assert.equal(inlineType(sample('short.webp', Buffer.from('RIFF')), 'webp'), null);
  assert.equal(inlineType(sample('short.gif', 'GIF'), 'gif'), null);
});

test('a photo under its other name is known by what is in it too', () => {
  assert.equal(inlineType(sample('not-a-jpeg.jpeg', PNG), 'jpeg'), null);
  assert.equal(inlineType(sample('not-a-photo.jpg', PNG), 'jpg'), null);
});

test('an extension that happens to be the name of something every object has is no kind of file', () => {
  // Whoever sends a file may call it anything: "report.constructor", "x.__proto__", "a.valueOf".
  for (const ext of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty', 'CONSTRUCTOR', 'propertyIsEnumerable', '__defineGetter__', 'isPrototypeOf']) {
    assert.equal(inlineType(sample(`odd-${ext}`, PNG), ext), null, ext);
    assert.equal(inlineType(sample(`odd-by-path.${ext}`, PNG), ''), null, `${ext} by the name of the file`);
  }
});
