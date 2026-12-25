#!/usr/bin/env node
// The one question the installer asks of the workbench's database: is the passphrase set? It is what ends the
// sign-in step, and what the doctor says of the login. Nothing else in the database is read.
//
//   node has-passphrase.mjs <data\gzt.db>
//
// Prints true or false. Where there is no file, or no table of the account yet (the workbench was never started
// and no passphrase was ever set), it is false. Where the file is there and cannot be asked, the process answers 1:
// the reason names the fault, never a row.
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const file = process.argv[2];
if (!file) {
  process.stderr.write('usage: node has-passphrase.mjs <database file>\n');
  process.exit(2);
}
if (!existsSync(file)) {
  process.stdout.write('false\n');
  process.exit(0);
}
let db;
try {
  // Read-only: the question changes nothing, not even a page of the log.
  db = new DatabaseSync(file, { readOnly: true });
  const present = db.prepare('SELECT 1 AS present FROM account WHERE id = 1').get();
  process.stdout.write(present ? 'true\n' : 'false\n');
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  if (/no such table: account/iu.test(message)) process.stdout.write('false\n');
  else {
    process.stderr.write(`the database cannot be asked: ${message}\n`);
    process.exitCode = 1;
  }
} finally {
  try {
    db?.close();
  } catch {
    // it could not be opened, or it is closed
  }
}
