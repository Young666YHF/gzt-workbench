import { closeSync, openSync, readSync } from 'node:fs';
import path from 'node:path';

/**
 * Whether a browser may show a file itself, and then as what.
 *
 * The spec's rule: only eight kinds, and only when the name of the file and
 * what is in it agree: png, jpg, gif, webp, mp4, mp3, pdf and txt. Everything
 * else, and any file that says one thing in its name and another in its
 * first bytes, is a download: a page of vector pictures or of a web server,
 * shown from the workbench's own address, could run a program there.
 *
 * A text is the one kind with nothing to recognize it by. It is a text when
 * its first bytes hold no NUL, the mark of a program; the way its words are
 * written (utf-8, or the gb18030 of many programs of this country) is found
 * when it is sent, and it is always sent as utf-8.
 */

/** How much of the start of a file is looked at. */
const LOOK_BYTES = 8192;

/**
 * The eight kinds: what they are called, and how they begin. A map, not an
 * object: an extension is whatever the sender of a file wrote after the dot,
 * and "constructor" or "__proto__" must name no kind.
 */
const KINDS = new Map([
  ['png', { mime: 'image/png', starts: [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]] }],
  ['jpg', { mime: 'image/jpeg', starts: [[0xff, 0xd8, 0xff]] }],
  ['jpeg', { mime: 'image/jpeg', starts: [[0xff, 0xd8, 0xff]] }],
  ['gif', { mime: 'image/gif', starts: [[0x47, 0x49, 0x46, 0x38]] }],
  ['webp', { mime: 'image/webp', at: [[0, 'RIFF'], [8, 'WEBP']] }],
  ['mp4', { mime: 'video/mp4', at: [[4, 'ftyp']] }],
  ['mp3', { mime: 'audio/mpeg', starts: [[0x49, 0x44, 0x33], [0xff, 0xfb], [0xff, 0xf3], [0xff, 0xf2]] }],
  ['pdf', { mime: 'application/pdf', at: [[0, '%PDF-']] }],
  ['txt', { mime: 'text/plain; charset=utf-8', text: true }],
]);

/** The first bytes of the file. @param {string} file @returns {Buffer} */
function readHead(file) {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(LOOK_BYTES);
    return buffer.subarray(0, readSync(fd, buffer, 0, LOOK_BYTES, 0));
  } finally {
    closeSync(fd);
  }
}

const beginsWith = (head, bytes) => head.length >= bytes.length && head.subarray(0, bytes.length).equals(Buffer.from(bytes));
const hasAt = (head, at, text) => head.subarray(at, at + text.length).toString('latin1') === text;

/**
 * @param {string} file by its real place
 * @param {string} ext the extension of its name, without the dot, in any case
 * @param {{ readHead?: (file: string) => Buffer }} [deps]
 * @returns {{ mime: string, transcode: boolean } | null} null when the browser must not show it
 */
export function inlineType(file, ext, { readHead: look = readHead } = {}) {
  // The extension of the row, and where the row has none, the one of the file's name.
  const name = String(ext ?? '') === '' ? path.extname(file).slice(1) : String(ext);
  const kind = KINDS.get(name.toLowerCase());
  if (kind === undefined) return null;
  let head;
  try {
    head = look(file);
  } catch {
    return null;
  }
  if (kind.text) return head.includes(0) ? null : { mime: kind.mime, transcode: true };
  // The name and the content must agree: both are looked at, and both must be right.
  if (kind.starts !== undefined && !kind.starts.some((bytes) => beginsWith(head, bytes))) return null;
  if (kind.at !== undefined && !kind.at.every(([at, text]) => hasAt(head, at, text))) return null;
  return { mime: kind.mime, transcode: false };
}

/** The four kinds of picture, as the table above tells them. */
const PICTURES = [...KINDS.values()].filter((kind) => kind.mime.startsWith('image/'));

/**
 * What kind of picture the first bytes hold, by those bytes alone and by nothing a sender said: the outside
 * picture of a mail comes under a name nobody checked. A page of vector pictures (SVG) is not among them.
 * @param {Buffer} head
 * @returns {string | null} the type to send it as, or null when it is none of the four
 */
export function pictureType(head) {
  const kind = PICTURES.find((one) => (one.starts === undefined || one.starts.some((bytes) => beginsWith(head, bytes))) && (one.at === undefined || one.at.every(([at, text]) => hasAt(head, at, text))));
  return kind === undefined ? null : kind.mime;
}
