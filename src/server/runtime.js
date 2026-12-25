/**
 * Checks that the process runs on the runtime the project is pinned to. The
 * scripts find node.exe through `scripts/node-path.ps1` (or `.cmd`): the copy
 * named in config\node.txt, the one installed beside the workbench in
 * runtime\node, then whatever is on PATH, which may be another version.
 * node:sqlite is only usable on the pinned one.
 *
 * @param {{ version: string, sqliteAvailable: boolean }} runtime
 * @throws {Error} with "22." in the message on any other major version, and
 *   with "node:sqlite" when the module cannot be loaded
 */
export function assertRuntimeSupported({ version, sqliteAvailable }) {
  if (!/^v22\./.test(version)) {
    throw new Error(`gzt needs Node 22.x (the copy in runtime\\node, the one named in config\\node.txt, or one on PATH), got ${version}`);
  }
  if (!sqliteAvailable) {
    throw new Error(`this Node build (${version}) cannot load node:sqlite; start the workbench with a Node 22.x that can`);
  }
}
