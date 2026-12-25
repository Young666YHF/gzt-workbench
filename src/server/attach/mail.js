// Where the files of mail attachments are: taken out of the message's original on demand and kept in a cache.
//
// A mail attachment is not a file of its own on this computer. Its original is (data/mail/…), and the attachment is
// one MIME part of it, named by the part id the parser gave it. The first time a part is asked for it is taken out
// into the cache (data/attachments/mail by default, a folder attachments may be read from) and written whole; from
// then on it is a file like any other, and is sent by the same rules as a file of WeCom's.
//
// The cache has a limit. It is never emptied by the program — nothing is deleted — so when it is full nothing more
// is taken out, and what is in it still is served. Clearing it is a person's doing, through the Recycle Bin. A part
// that could not be written whole leaves its partial file in the cache's `tmp` folder: it is written over by the
// next attempt at the same part, and it is not counted.
import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { extractMailPart } from '../../sync/mail/extract.js';
import { AttachmentError, MISSING, NOT_ON_THIS_COMPUTER, resolveAttachmentFile } from './locate.js';

/** The answer when the cache holds all it may, and the part is not in it. */
export const CACHE_FULL = 'attachment cache full';
/** What one part may hold at the most when the database says nothing of its size. */
const MAX_UNSIZED_PART = 256 * 1024 * 1024;

const notOnThisComputer = () => {
  throw new AttachmentError(NOT_ON_THIS_COMPUTER);
};

/**
 * What stands in for the files of mail when the workbench was given no settings of mail: no original is on this
 * computer, so there is nothing to take a part out of.
 */
export const NO_MAIL_FILES = Object.freeze({
  originalOf: notOnThisComputer,
  fileOf: async () => notOnThisComputer(),
});

const hash = (text) => createHash('sha256').update(text).digest('hex');

/**
 * @param {{ db: import('node:sqlite').DatabaseSync, mail: { dataDir: string, cacheDir: string, attachmentCacheMaxBytes: number } }} options
 */
export function createMailAttachments({ db, mail }) {
  const cacheDir = path.resolve(mail.cacheDir);
  const dataDir = path.resolve(mail.dataDir);
  const maxBytes = mail.attachmentCacheMaxBytes;
  /** How much the cache holds. Counted from the folder the first time it is asked in this process, then kept as parts are added. */
  let used = null;
  /** The parts being taken out now, by the file each is written to. */
  const taking = new Map();

  const count = () => {
    let total = 0;
    try {
      for (const name of readdirSync(cacheDir)) {
        if (name === 'tmp') continue;
        const found = statSync(path.join(cacheDir, name));
        if (found.isFile()) total += found.size;
      }
    } catch {
      // No folder yet: the cache holds nothing.
    }
    return total;
  };

  /**
   * The original of a message: a copy's file, inside the mail folder, once everything is resolved to its real
   * place. Nothing outside that folder is read, whatever the row says. A copy the server has dropped still counts:
   * the workbench keeps originals on purpose after the server has let the mail go.
   * @returns {{ file: string, size: number, name: string }}
   * @throws {AttachmentError} when no original is on this computer
   */
  const originalOf = (messageId) => {
    const copies = db.prepare("SELECT eml_path AS emlPath, uidvalidity, uid FROM mail_meta WHERE message_id = ? AND eml_path != ''").all(Number(messageId));
    for (const copy of copies) {
      try {
        const found = resolveAttachmentFile(copy.emlPath, [dataDir]);
        return { ...found, name: `${copy.uidvalidity}-${copy.uid}.eml` };
      } catch {
        // A copy whose file is gone or is somewhere it may not be read from is as good as no copy.
      }
    }
    throw new AttachmentError(NOT_ON_THIS_COMPUTER);
  };

  /**
   * Takes one part out of its original into the cache. Its room is counted against the limit before the first
   * byte is written: parts asked for at the same time cannot each spend the same room.
   * @throws {AttachmentError} when there is no such part, when it cannot be written, or the cache is full
   */
  const take = async (original, attachment, target) => {
    if (used === null) used = count();
    // A size the database gives is the limit of the part, zero too: an empty part needs no room at all.
    const size = Number.isSafeInteger(attachment.size) && attachment.size >= 0 ? attachment.size : MAX_UNSIZED_PART;
    if (used + size > maxBytes) throw new AttachmentError(CACHE_FULL);
    used += size;
    try {
      await extractMailPart(original.file, attachment.part_ref, target, { maxBytes: size, tmpDir: path.join(cacheDir, 'tmp') });
    } catch {
      used -= size;
      throw new AttachmentError(MISSING);
    }
    used += statSync(target).size - size;
  };

  /**
   * The file of one mail attachment: from the cache when it is there, else taken out of the original now.
   * A part is taken out once however many ask for it at the same time: the others wait for that and read what it
   * wrote. Two writings into the one partial slot would answer one of them with nothing, or with half a file.
   * @param {{ message_id: number, part_ref: string, size: number }} attachment
   * @returns {Promise<{ file: string, size: number, ext: string }>}
   * @throws {AttachmentError} when there is no original, no such part, or the cache is full
   */
  const fileOf = async (attachment) => {
    const original = originalOf(attachment.message_id);
    const target = path.join(cacheDir, `${hash(`${original.file}\0${attachment.part_ref}`)}.bin`);
    const cached = () => {
      try {
        return resolveAttachmentFile(target, [cacheDir]);
      } catch {
        return null;
      }
    };
    const there = cached();
    // The original is looked at first, on purpose: a cache made while it was there is not served once it is gone.
    if (there !== null) return there;
    if (!taking.has(target)) {
      taking.set(target, take(original, attachment, target).finally(() => taking.delete(target)));
    }
    // A part that could not be taken out is refused alike to everyone asking for it.
    await taking.get(target);
    const written = cached();
    if (written === null) throw new AttachmentError(MISSING);
    return written;
  };

  return { originalOf, fileOf };
}
