import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { contentDisposition, parseRange, sendFile } from '../../src/server/attach/send.js';
import { fixture } from '../helpers.js';

/** Where the sample files are written. Written again each time in place: nothing is ever removed. */
const DIR = fixture('attach/send');
mkdirSync(DIR, { recursive: true });
const sample = (name, content) => {
  const file = path.join(DIR, name);
  writeFileSync(file, content);
  return file;
};
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);

/** What the workbench answers on: the bare response a page gets, as the module writes to it. */
class Response extends EventEmitter {
  constructor() {
    super();
    this.status = null;
    this.headers = {};
    this.body = [];
    this.ended = false;
    this.destroyed = false;
  }
  writeHead(status, headers) {
    // As the real one: a header with nothing for its value is refused, and refused before anything is said.
    for (const [name, value] of Object.entries(headers)) {
      if (value === undefined || value === null) throw new TypeError(`Invalid value "${String(value)}" for header "${name}"`);
    }
    this.status = status;
    this.headers = { ...headers };
  }
  setHeader(name, value) {
    this.headers[name.toLowerCase()] = value;
  }
  write(chunk) {
    // As the real one: nothing is taken for a connection that is gone.
    if (this.destroyed) return false;
    this.body.push(Buffer.from(chunk));
    return true;
  }
  end(chunk) {
    if (chunk !== undefined) this.body.push(Buffer.from(chunk));
    this.ended = true;
  }
  destroy() {
    this.destroyed = true;
  }
  get bytes() {
    return Buffer.concat(this.body);
  }
}

test('the name of a file in the answer has no quotes, no line breaks and no path in it, and keeps its characters', () => {
  const shown = contentDisposition('attachment', '报表"v2"\r\n/\\最终版.xlsx');
  assert.equal(shown.split('; ')[0], 'attachment');
  // What stands between the quotes of the plain name has no quote, no line break and no path in it.
  const betweenQuotes = /filename="([^"]*)"/.exec(shown)?.[1];
  assert.ok(betweenQuotes !== undefined && betweenQuotes !== '' && !/["'\r\n\\/]/.test(betweenQuotes), shown);
  assert.ok(shown.includes(`filename*=UTF-8''${encodeURIComponent('最终版.xlsx')}`), shown);
  // The name for a program that reads nothing but one set of characters.
  assert.ok(/filename="[a-z0-9_.-]*"/i.test(shown), shown);
  // Inline, and a name with nothing left in it.
  assert.equal(contentDisposition('inline', 'a.png'), `inline; filename="a.png"; filename*=UTF-8''a.png`);
  assert.equal(contentDisposition('attachment', ''), `attachment; filename="file"; filename*=UTF-8''file`);
  assert.equal(contentDisposition('attachment', '"'), `attachment; filename="file"; filename*=UTF-8''file`);
  // Of a path only the name is kept; of a name a program of one set of characters cannot read, the letters it can.
  assert.equal(contentDisposition('attachment', '..\\..\\x'), `attachment; filename="x"; filename*=UTF-8''x`);
  assert.equal(contentDisposition('attachment', 'C:/files/someone/报表.xlsx'), `attachment; filename="__.xlsx"; filename*=UTF-8''${encodeURIComponent('报表.xlsx')}`);
  assert.equal(contentDisposition('attachment', undefined), `attachment; filename="file"; filename*=UTF-8''file`);
});

test('a range is read where it is one, and ignored where it is anything else', () => {
  assert.deepEqual({ ...parseRange('bytes=0-99', 1000) }, { start: 0, end: 99 });
  assert.deepEqual({ ...parseRange('bytes=500-', 1000) }, { start: 500, end: 999 });
  assert.deepEqual({ ...parseRange('bytes=-100', 1000) }, { start: 900, end: 999 });
  assert.deepEqual({ ...parseRange('bytes=900-5000', 1000) }, { start: 900, end: 999 }, 'an end past the file is the end of the file');
  // Past the file: not satisfiable.
  assert.equal(parseRange('bytes=1000-', 1000), 'unsatisfiable');
  assert.equal(parseRange('bytes=2000-3000', 1000), 'unsatisfiable');
  // Not one range of bytes: the whole file is sent.
  assert.equal(parseRange('bytes=0-50,100-150', 1000), null);
  assert.equal(parseRange('bytes=5-4', 1000), null);
  assert.equal(parseRange('items=0-1', 1000), null);
  assert.equal(parseRange('bytes=abc', 1000), null);
  assert.equal(parseRange(undefined, 1000), null);
  assert.equal(parseRange('', 1000), null);
});

test('a picture is sent inline with what a browser needs to show it, and without what would let a page do anything', async () => {
  const file = sample('a.png', PNG_BYTES);
  const res = new Response();
  await sendFile(res, { file, size: PNG_BYTES.length, type: { mime: 'image/png', transcode: false }, inline: true, filename: 'a.png', range: null, head: false });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'image/png');
  assert.equal(res.headers['content-disposition'], `inline; filename="a.png"; filename*=UTF-8''a.png`);
  assert.equal(res.headers['content-length'], String(PNG_BYTES.length));
  assert.equal(res.headers['accept-ranges'], 'bytes');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['content-security-policy'], undefined, 'a sandbox would keep the browser from showing it');
  assert.deepEqual(res.bytes, PNG_BYTES);
  assert.equal(res.ended, true);
});

test('anything else is sent as a download, with a sandbox on it, whatever the page asks for in its name', async () => {
  const bytes = Buffer.from('<html><script>alert(1)</script></html>');
  const file = sample('lie.png', bytes);
  const res = new Response();
  await sendFile(res, { file, size: bytes.length, type: null, inline: false, filename: 'lie.png', range: null, head: false });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/octet-stream');
  assert.equal(res.headers['content-disposition'].split('; ')[0], 'attachment');
  assert.equal(res.headers['content-security-policy'], 'sandbox');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(res.bytes, bytes);
});

test('a range is answered with that part of the file, and one past the file with where the file ends', async () => {
  // Every byte of its own: a part of it can be told from any other.
  const bytes = Buffer.from(Uint8Array.from({ length: 1000 }, (_, i) => i % 251));
  assert.notDeepEqual(bytes.subarray(0, 200), bytes.subarray(100, 300));
  const file = sample('part.bin', bytes);
  const part = new Response();
  await sendFile(part, { file, size: 1000, type: null, inline: false, filename: 'part.bin', range: { start: 100, end: 299 }, head: false });
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-range'], 'bytes 100-299/1000');
  assert.equal(part.headers['content-length'], '200');
  assert.deepEqual(part.bytes, bytes.subarray(100, 300));

  const none = new Response();
  await sendFile(none, { file, size: 1000, type: null, inline: false, filename: 'part.bin', range: 'unsatisfiable', head: false });
  assert.equal(none.status, 416);
  assert.equal(none.headers['content-range'], 'bytes */1000');
  assert.deepEqual(none.bytes, Buffer.alloc(0));
  assert.equal(none.ended, true);
});

test('asked about only, the file is not sent; and a text written the other way is sent as the words it says', async () => {
  const file = sample('a.png', PNG_BYTES);
  const head = new Response();
  await sendFile(head, { file, size: PNG_BYTES.length, type: { mime: 'image/png', transcode: false }, inline: true, filename: 'a.png', range: null, head: true });
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], String(PNG_BYTES.length));
  assert.deepEqual(head.bytes, Buffer.alloc(0));

  // "你好，世界" the way programs of this country write it.
  const gb = sample('notes-gb.txt', Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0xca, 0xc0, 0xbd, 0xe7, 0x0a]));
  const text = new Response();
  await sendFile(text, { file: gb, size: 11, type: { mime: 'text/plain; charset=utf-8', transcode: true }, inline: true, filename: 'notes-gb.txt', range: null, head: false });
  assert.equal(text.status, 200);
  assert.equal(text.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(text.headers['content-length'], String(Buffer.byteLength('你好，世界\n')));
  assert.equal(text.bytes.toString('utf8'), '你好，世界\n');
  // A text already in that way is sent as it is.
  const utf8 = sample('notes.txt', '你好，世界\n');
  const same = new Response();
  await sendFile(same, { file: utf8, size: 13, type: { mime: 'text/plain; charset=utf-8', transcode: true }, inline: true, filename: 'notes.txt', range: null, head: false });
  assert.equal(same.bytes.toString('utf8'), '你好，世界\n');
});

test('a file that goes away before it is sent is no answer with a lie in it', async () => {
  const res = new Response();
  await assert.rejects(
    sendFile(res, { file: path.join(DIR, 'never-written.png'), size: 10, type: null, inline: false, filename: 'x.png', range: null, head: false }),
    /ENOENT/,
  );
  assert.equal(res.status, null, 'nothing was said to have been sent');
});

test('what the response was already given is sent with the file, and what the file says is not replaced', async () => {
  const file = sample('carried.png', PNG_BYTES);
  const res = new Response();
  await sendFile(res, {
    file,
    size: PNG_BYTES.length,
    type: null,
    inline: false,
    filename: 'carried.png',
    range: null,
    head: false,
    // The headers every answer of the workbench has, and one that would say the wrong thing of a file.
    carried: { 'x-frame-options': 'DENY', 'cache-control': 'public, max-age=31536000' },
  });
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers['cache-control'], 'no-store', 'a file is never left in a cache');
  assert.equal(res.headers['content-security-policy'], 'sandbox');
});

test('of a path that ends with a separator the last name is kept', () => {
  assert.equal(contentDisposition('attachment', 'C:\\some folder\\'), `attachment; filename="some_folder"; filename*=UTF-8''some%20folder`);
});

test('a file with nothing in it is sent whole, as nothing; no part of it can be asked for', async () => {
  const empty = sample('empty.bin', Buffer.alloc(0));
  const res = new Response();
  await sendFile(res, { file: empty, size: 0, type: null, inline: false, filename: 'empty.bin', range: null, head: false });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-length'], '0');
  assert.equal(res.bytes.length, 0);
  assert.equal(res.ended, true);
  assert.equal(parseRange('bytes=-10', 0), 'unsatisfiable');
  assert.equal(parseRange('bytes=0-', 0), 'unsatisfiable');
  const none = new Response();
  await sendFile(none, { file: empty, size: 0, type: null, inline: false, filename: 'empty.bin', range: 'unsatisfiable', head: false });
  assert.equal(none.status, 416);
  // An empty text is shown as an empty text.
  const text = sample('empty.txt', Buffer.alloc(0));
  const shown = new Response();
  await sendFile(shown, { file: text, size: 0, type: { mime: 'text/plain; charset=utf-8', transcode: true }, inline: true, filename: 'empty.txt', range: null, head: false });
  assert.deepEqual([shown.status, shown.headers['content-length'], shown.bytes.length], [200, '0', 0]);
});

test('a connection that goes before the file is open is let go of, and the file with it: nothing is left waiting', async () => {
  const file = sample('slow.png', PNG_BYTES);
  const res = new Response();
  const sending = sendFile(res, { file, size: PNG_BYTES.length, type: null, inline: false, filename: 'slow.png', range: null, head: false });
  // The browser went away while the file was still being opened.
  res.destroy();
  res.emit('close');
  const outcome = await Promise.race([sending.then(() => 'settled', () => 'refused'), new Promise((resolve) => setTimeout(() => resolve('hung'), 2000))]);
  assert.equal(outcome, 'settled', 'the sending ends');
  assert.equal(res.status, null, 'and says nothing to a connection that is gone');
  assert.equal(res.bytes.length, 0);
});

test('a header that cannot be written refuses the file; it does not bring the workbench down', async () => {
  const file = sample('bad-type.png', PNG_BYTES);
  const res = new Response();
  await assert.rejects(sendFile(res, { file, size: PNG_BYTES.length, type: { mime: undefined, transcode: false }, inline: true, filename: 'a.png', range: null, head: false }), /content-type/);
});

test('of a name that holds a broken character the browser is told what it can read', () => {
  // A half of a character, as a damaged name can hold.
  const shown = contentDisposition('attachment', 'bad' + '\ud800' + 'name.txt');
  assert.equal(shown.split('; ')[0], 'attachment');
  assert.ok(shown.includes("filename*=UTF-8''bad%EF%BF%BDname.txt"), shown);
});
