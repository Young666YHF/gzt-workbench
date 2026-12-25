import test from 'node:test';
import assert from 'node:assert/strict';
import { assertRuntimeSupported } from '../../src/server/runtime.js';

test('the runtime must be Node 22 with node:sqlite available', () => {
  assert.doesNotThrow(() => assertRuntimeSupported({ version: 'v22.23.4', sqliteAvailable: true }));
  assert.throws(() => assertRuntimeSupported({ version: 'v18.18.0', sqliteAvailable: false }), /22\./);
  assert.throws(() => assertRuntimeSupported({ version: 'v21.0.0', sqliteAvailable: true }), /22\./);
  assert.throws(() => assertRuntimeSupported({ version: 'v22.23.4', sqliteAvailable: false }), /node:sqlite/);
});

test('what is said of a wrong runtime names where to find the right one, never a path of one machine', () => {
  // The sentence goes into logs that are sent around when someone asks for help.
  const said = (runtime) => { try { assertRuntimeSupported(runtime); return ''; } catch (err) { return err instanceof Error ? err.message : ''; } };
  const version = said({ version: 'v18.18.0', sqliteAvailable: false });
  assert.match(version, /runtime\\node/);
  assert.match(version, /config\\node\.txt/);
  const sqlite = said({ version: 'v22.23.4', sqliteAvailable: false });
  assert.match(sqlite, /node:sqlite/);
  for (const sentence of [version, sqlite]) assert.equal(/[A-Za-z]:[\\/]/.test(sentence), false, sentence);
});
