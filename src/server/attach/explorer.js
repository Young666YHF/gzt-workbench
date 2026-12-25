import { spawn as start } from 'node:child_process';

/**
 * "Open on this computer": the file of an attachment shown in its folder in
 * the Explorer of Windows, with the file chosen. Only for the one at the
 * desk (the route refuses everyone else), and only for a file that was found
 * where a file may be read (`locate.js`): the Explorer is given a real place
 * inside an allowed folder and nothing else.
 *
 * @param {string} file by its real place
 * @param {{ spawn?: typeof start }} [deps]
 * @returns {true}
 */
export function openInExplorer(file, { spawn = start } = {}) {
  // "/select," and then the path as an argument of its own: so that a path with spaces in it is not cut in two.
  const explorer = spawn('explorer.exe', ['/select,', file], { detached: true, stdio: 'ignore', windowsHide: true });
  // The Explorer is not the workbench's: it is not waited for, and it goes on when the workbench ends.
  // Its failing to start is heard here, later, and is not an uncaught error.
  explorer.on('error', () => {});
  explorer.unref();
  return true;
}
