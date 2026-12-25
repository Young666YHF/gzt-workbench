// One MIME part of an original, taken out as a stream and written whole to a file. Nothing of the other parts is kept.
import { createReadStream, statSync } from 'node:fs';
import path from 'node:path';
import mailparser from 'mailparser';
import { writeRawAtomically } from './files.js';

const { MailParser } = mailparser;

/**
 * Takes the part whose id is `partRef` out of the original and writes it to `target` (through a partial file and a
 * rename, so a target that exists is whole). The other parts are read through and dropped.
 * @param {string} emlPath the original
 * @param {string} partRef the id the parser gave the part
 * @param {string} target where the part is written
 * @param {{ maxBytes?: number, tmpDir?: string }} [options] `tmpDir` holds the partial file while it is being written
 * @returns {Promise<number>} how many bytes the part holds
 * @rejects with a fixed message: the original could not be read, there is no such part, or the part is too large
 */
export function extractMailPart(emlPath, partRef, target, { maxBytes = Number.MAX_SAFE_INTEGER, tmpDir = path.join(path.dirname(target), 'tmp') } = {}) {
  return new Promise((resolve, reject) => {
    let source;
    try {
      source = createReadStream(emlPath);
    } catch {
      reject(new Error('the original could not be read'));
      return;
    }
    const parser = new MailParser({ skipHtmlToText: true, skipTextToHtml: true });
    let settled = false;
    let taken = false;
    let reading = false;
    const fail = (message) => {
      if (settled) return;
      settled = true;
      source.destroy();
      parser.destroy();
      reject(new Error(message));
    };
    const reader = () => {
      if (reading || settled) return;
      reading = true;
      let data;
      while ((data = parser.read()) !== null) {
        if (data.type !== 'attachment') continue;
        const part = data;
        if (!taken && String(part.partId ?? '') === String(partRef)) {
          taken = true;
          // The parser waits here while the part is written: the next part is not asked for until this one is on disk.
          writeRawAtomically(tmpDir, target, part.content, { maxBytes })
            .then(() => {
              part.release?.();
              reading = false;
              reader();
            })
            .catch((err) => {
              fail(err instanceof Error && err.message === 'the raw message is too large' ? 'the part is too large' : 'the part could not be written');
            });
          return;
        }
        part.content.on('error', () => fail('the original could not be read'));
        part.content.on('readable', () => {
          while (part.content.read() !== null) {}
        });
        part.content.on('end', () => {
          part.release?.();
          reading = false;
          reader();
        });
        return;
      }
      reading = false;
    };
    parser.on('readable', reader);
    parser.on('error', () => fail('the original could not be read'));
    source.on('error', () => fail('the original could not be read'));
    parser.on('end', () => {
      if (settled) return;
      settled = true;
      if (!taken) {
        reject(new Error('no such part'));
        return;
      }
      try {
        resolve(statSync(target).size);
      } catch {
        reject(new Error('the part could not be written'));
      }
    });
    source.pipe(parser);
  });
}
