import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Where the file of an attachment is, once it is sure that it may be read.
 *
 * The database keeps where the archive put a file (E:\WXWork\…). What is
 * kept is a string that came from another program, so it is not taken at its
 * word: the file must be a plain file of a drive, inside one of the folders
 * the configuration allows, once everything is resolved to its real place.
 * A link inside an allowed folder that leads out of it is resolved to where
 * it leads, and refused.
 *
 * Nothing of this says where a file is to anyone: the answers are two, and
 * the same whatever went wrong.
 */

/** The answer when the row has no place at all: the computer never downloaded the file. */
export const NOT_ON_THIS_COMPUTER = 'file not on this computer';
/** The answer for everything else: outside the folders, not there, not a file. */
export const MISSING = 'file missing';

export class AttachmentError extends Error {
  /**
   * @param {string} code one of the two answers
   */
  constructor(code) {
    super(code);
    this.name = 'AttachmentError';
    this.code = code;
  }
}

/** Windows does not know case in names; the comparison of places does not either, there. */
const fold = process.platform === 'win32' ? (text) => text.toLowerCase() : (text) => text;

/**
 * A path of one drive, from its root: `D:\…` or `D:/…`. Not a share on
 * another machine, not a path without a drive, and nothing behind the colon
 * of the drive (a stream hidden behind a file's name).
 * @param {unknown} file
 * @returns {boolean}
 */
function isAFilesPath(file) {
  return typeof file === 'string' && /^[a-zA-Z]:[\\/]/.test(file) && !file.slice(3).includes(':');
}

/** The real place of what a path leads to, as the system knows it. @param {string} file */
const realPlace = (file) => realpathSync.native(file);
/** What a place is: a file, a folder, how big. @param {string} file */
const whatIs = (file) => statSync(file);

/**
 * @param {unknown} localPath what the database keeps
 * @param {string[]} roots the folders that may be read
 * @param {{ realpath?: (file: string) => string, stat?: (file: string) => { isFile(): boolean, isDirectory(): boolean, size: number } }} [deps]
 *   how places are looked at; a test puts functions of its own in their place
 * @returns {{ file: string, size: number, ext: string }} the file by its real place, its size, and the extension of its name in small letters
 * @throws {AttachmentError}
 */
export function resolveAttachmentFile(localPath, roots, { realpath = realPlace, stat = whatIs } = {}) {
  if (localPath === '' || localPath === undefined || localPath === null) throw new AttachmentError(NOT_ON_THIS_COMPUTER);
  // Refused before anything is asked of the system: a share on another machine would be asked of the network.
  if (!isAFilesPath(localPath)) throw new AttachmentError(MISSING);
  let real;
  let size;
  try {
    real = realpath(localPath);
    const found = stat(real);
    if (!found.isFile()) throw new Error('not a file');
    size = found.size;
  } catch {
    throw new AttachmentError(MISSING);
  }
  const folded = fold(real);
  const inside = roots.some((root) => {
    // The real place of the folder: where there is none (a drive that is offline, or a "folder" that is a file), nothing is inside it.
    let folder;
    try {
      folder = realpath(root);
      if (!stat(folder).isDirectory()) throw new Error('no folder');
    } catch {
      return false;
    }
    // Compared with the separator behind the folder: a folder whose name begins with another's is not inside it.
    // The root of a drive ends with the separator already: F:\ is not F:\\.
    const base = fold(folder);
    return folded.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
  });
  if (!inside) throw new AttachmentError(MISSING);
  const ext = path.extname(real).slice(1).toLowerCase();
  return { file: real, size, ext };
}
