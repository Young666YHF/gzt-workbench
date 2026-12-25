import path from 'node:path';
import { appendStartupFailure, sanitizeError } from '../logging/log.js';
import { assertRuntimeSupported } from './runtime.js';

/**
 * Process body, in order: check the runtime, then load and run the server.
 *
 * The check comes before anything that needs node:sqlite is loaded: the
 * fallback node.exe is nvm's switch and may be another version. Whatever stops
 * the workbench from starting, here or in the modules it loads, is written to
 * logs/app.log: the process normally has no visible console.
 *
 * @param {{ rootDir: string, argv?: string[], version?: string,
 *           loadSqlite?: () => Promise<unknown>, loadMain?: () => Promise<{ main: Function }>,
 *           report?: (text: string) => void }} options
 * @returns {Promise<number>} the process exit code
 */
export async function start({
  rootDir,
  argv = [],
  version = process.version,
  loadSqlite = () => import('node:sqlite'),
  loadMain = () => import('./main.js'),
  report = (text) => console.error(text),
}) {
  const sqliteAvailable = await loadSqlite().then(
    () => true,
    () => false,
  );

  try {
    assertRuntimeSupported({ version, sqliteAvailable });
    const { main } = await loadMain();
    return await main({ rootDir, argv });
  } catch (err) {
    appendStartupFailure(path.join(rootDir, 'logs'), 'startup failed', { error: sanitizeError(err) });
    report(`gzt cannot start: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
