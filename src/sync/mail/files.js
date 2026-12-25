// Raw mail files: fixed names, a fixed partial slot, streaming, and no deletion.
import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const hash = (text) => createHash('sha256').update(text).digest('hex');

/** The original's path. A folder is a hash, so neither a folder name nor any later subject can become a path. */
export function mailPath(root, folder, uidvalidity, uid) {
  const validity = String(uidvalidity);
  if (!/^[A-Za-z0-9_-]+$/.test(validity)) throw new TypeError('uidvalidity must be a safe server identifier');
  if (!Number.isSafeInteger(uid) || uid <= 0) throw new TypeError('uid must be a positive safe integer');
  return path.join(path.resolve(root), hash(String(folder)).slice(0, 16), `${validity}-${uid}.eml`);
}

/** Streams into one fixed partial file, then renames over the target. A failed stream leaves both files in place. */
export async function writeRawAtomically(tmpRoot, target, source, { maxBytes = Infinity } = {}) {
  mkdirSync(tmpRoot, { recursive: true });
  mkdirSync(path.dirname(target), { recursive: true });
  const partial = path.join(path.resolve(tmpRoot), `${hash(path.resolve(target))}.partial`);
  let bytes = 0;
  const limit = new Transform({
    transform(chunk, encoding, done) {
      bytes += chunk.length;
      if (bytes > maxBytes) done(new Error('the raw message is too large'));
      else done(null, chunk);
    },
  });
  await pipeline(source, limit, createWriteStream(partial, { flags: 'w' }));
  renameSync(partial, target);
}
