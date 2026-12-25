#!/usr/bin/env node
// Process entry point. Everything it does is in server/start.js, which can be
// tested; this file only hands it the project root and the arguments.
//
// If even that module fails to load, the reason is still written to the log:
// the process normally has no visible console, and the watchdog only notes
// that it exited at once.
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

try {
  const { start } = await import('./server/start.js');
  process.exitCode = await start({ rootDir, argv: process.argv.slice(2) });
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  try {
    const logs = path.join(rootDir, 'logs');
    mkdirSync(logs, { recursive: true });
    appendFileSync(path.join(logs, 'app.log'), `${JSON.stringify({ time: new Date().toISOString(), level: 'error', msg: 'startup failed', error: message.slice(0, 200) })}\n`);
  } catch {
    // nothing more can be done: the console is not visible either
  }
  console.error(`gzt cannot start: ${message}`);
  process.exitCode = 1;
}
