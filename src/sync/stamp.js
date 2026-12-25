import { statSync } from 'node:fs';
import path from 'node:path';

/**
 * A stamp of the program files a run of an import is made of.
 *
 * The main thread keeps the files it started with in its memory. The thread
 * of each run loads them again from the disk. When the files are changed
 * under a workbench that is running (an update applied before it was
 * stopped), the thread then runs other code against a database the main
 * thread never migrated: found so with a column that was not there, and the
 * channel failed with that for an hour. The main thread stamps the files
 * when it starts and gives the stamp to every thread; a thread that finds
 * another stamp does not run, and says what to do.
 *
 * Which files there are is each channel's own: the list of the WeCom thread
 * is with that channel (`wecom/files.js`), and every other channel keeps its
 * own.
 */

/** One file, by its size and the moment it was last written. */
const stampOf = (file) => {
  const { size, mtimeMs } = statSync(file);
  return `${size}:${Math.floor(mtimeMs)}`;
};

/**
 * @param {string} folder the folder the files are in
 * @param {string[]} files their names, relative to the folder
 * @returns {string}
 */
export function codeStamp(folder, files) {
  return files.map((name) => `${name}=${stampOf(path.join(folder, name))}`).join('|');
}

/**
 * The first of the files that is not what the remembered stamp says it was.
 * @param {string} remembered what `codeStamp` gave when the workbench started
 * @param {string} folder
 * @param {string[]} files
 * @returns {string | null} the file's name, or null when all are as they were
 */
export function changedFile(remembered, folder, files) {
  const known = new Map(String(remembered).split('|').map((part) => part.split('=')));
  return files.find((name) => known.get(name) !== stampOf(path.join(folder, name))) ?? null;
}
