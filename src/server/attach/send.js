import { createReadStream, readFileSync } from 'node:fs';

/**
 * Sending a file to the browser, on the bare response: the headers a
 * download or a preview needs, the part of a file that was asked for, and
 * the one conversion the workbench makes (a text in another way of writing
 * its words is sent as utf-8).
 *
 * What is sent is always `no-store` and `nosniff`: the browser is never left
 * to guess what a file is. A download carries a sandbox besides, so that
 * nothing in it runs from the workbench's address even if a browser were to
 * show it. A preview carries none, since a sandbox would keep the browser
 * from showing it.
 */

/** What a file is when the page may not show it and nothing else is known. */
const UNKNOWN_TYPE = 'application/octet-stream';

/**
 * What the browser is told to call the file. No quotes, no line breaks and
 * no path in it: those would end the header or begin another. Of a name a
 * program of one set of characters cannot read, the letters it can.
 * @param {'inline' | 'attachment'} kind
 * @param {string} filename
 */
export function contentDisposition(kind, filename) {
  // Of a path only the name is kept.
  const name = String(filename ?? '')
    .replace(/[\u0000-\u001f\u007f"']/g, '')
    .split(/[\\/]/)
    .filter(Boolean)
    .at(-1);
  const shown = name === undefined || name === '' ? 'file' : name;
  const plain = shown.replace(/[^\w.-]/g, '_');
  // A half of a character, as a damaged name can hold, is told as the character for "unknown": it cannot be written as it is.
  return `${kind}; filename="${plain === '' ? 'file' : plain}"; filename*=UTF-8''${encodeURIComponent(shown.toWellFormed())}`;
}

/**
 * The range of bytes asked for, by the one form the workbench answers:
 * `bytes=a-b`. Anything else (several ranges, another unit, no sense) is no
 * range at all: the whole file is sent.
 * @param {unknown} header the Range header of the request
 * @param {number} size of the file
 * @returns {{ start: number, end: number } | 'unsatisfiable' | null} the end is the last byte sent
 */
export function parseRange(header, size) {
  const match = typeof header === 'string' ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (match === null || (match[1] === '' && match[2] === '')) return null;
  // Nothing can be a part of a file with nothing in it.
  if (size === 0) return 'unsatisfiable';
  let start;
  let end;
  if (match[1] === '') {
    // The last so many bytes.
    const length = Number(match[2]);
    if (length === 0) return 'unsatisfiable';
    start = Math.max(0, size - length);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Number(match[2]);
    if (start >= size) return 'unsatisfiable';
    // Not a range at all: ignored, as the spec of the header says of a range with its last byte before its first.
    if (end < start) return null;
  }
  return { start, end: Math.min(end, size - 1) };
}

/** The words of a text, from the way they are written: utf-8 if they are, else the gb18030 of many programs of this country. @param {Buffer} bytes */
export function decodeText(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('gb18030').decode(bytes);
  }
}

/**
 * Sends a file on the response.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {{ file: string, size: number, type: { mime: string, transcode: boolean } | null, inline: boolean, filename: string,
 *           range: { start: number, end: number } | 'unsatisfiable' | null, head: boolean, carried?: Record<string, unknown> }} what was decided of it.
 *   `carried` is what the response was already given (the headers every answer of the workbench has), sent with the file
 * @returns {Promise<void>} rejects when the file cannot be opened, before anything is said to have been sent
 */
export function sendFile(res, { file, size, type, inline, filename, range, head, carried = {} }) {
  const headers = {
    ...carried,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-disposition': contentDisposition(inline ? 'inline' : 'attachment', filename),
  };
  if (!inline) headers['content-security-policy'] = 'sandbox';

  // A text is read whole and sent converted: a range of its bytes would be a range of another text.
  if (type !== null && type.transcode && range !== 'unsatisfiable') {
    const body = Buffer.from(decodeText(readFileSync(file)), 'utf8');
    headers['content-type'] = type.mime;
    headers['content-length'] = String(body.length);
    res.writeHead(200, headers);
    if (!head) res.write(body);
    res.end();
    return Promise.resolve();
  }

  headers['content-type'] = type === null ? UNKNOWN_TYPE : type.mime;
  headers['accept-ranges'] = 'bytes';
  if (range === 'unsatisfiable') {
    headers['content-range'] = `bytes */${size}`;
    headers['content-length'] = '0';
    res.writeHead(416, headers);
    res.end();
    return Promise.resolve();
  }
  const start = range === null ? 0 : range.start;
  const end = range === null ? size - 1 : range.end;
  if (range !== null) headers['content-range'] = `bytes ${start}-${end}/${size}`;
  headers['content-length'] = String(Math.max(0, end - start + 1));

  // Opened before a word is said: a file that is not there is no answer at all, not an answer that never ends.
  // A whole file is read without bounds: a file with nothing in it has no last byte to name.
  const stream = range === null ? createReadStream(file) : createReadStream(file, { start, end });
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    // The browser went away: nothing more is read for it, whenever that is found out.
    const gone = () => {
      stream.destroy();
      finish();
    };
    stream.once('error', reject);
    stream.once('open', () => {
      stream.off('error', reject);
      // From here an error of the file cuts the answer off, or ends a sending that never began: it is not the caller's to hear of.
      stream.on('error', () => {
        res.destroy();
        finish();
      });
      // Gone before the file was open: nothing is said and nothing is read.
      if (res.destroyed || res.writableEnded) return gone();
      try {
        res.writeHead(range === null ? 200 : 206, headers);
      } catch (err) {
        // Nothing was said that can be taken back: the refusal goes to the caller, who answers for it.
        stream.destroy();
        reject(err);
        return;
      }
      res.once('close', gone);
      if (head) {
        stream.destroy();
        res.end();
        finish();
        return;
      }
      stream.on('data', (chunk) => {
        // As fast as the connection takes it, and no faster.
        if (!res.write(chunk)) stream.pause();
      });
      res.on('drain', () => stream.resume());
      stream.once('end', () => {
        res.end();
        finish();
      });
    });
  });
}
