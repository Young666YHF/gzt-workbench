/**
 * Who the recipient is, as the workbench knows them (2026-12-19): the first name and the first department on record
 * for the owner, on any channel. The model was never told who "the recipient" was, and judged a rule that names a
 * person in the dark; the system page shows the same, so that the owner sees what the model is told.
 *
 * Nothing is invented where nothing is recorded: both are empty then, and the prompt says that the name is not
 * recorded.
 */

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{ name: string, dept: string }}
 */
export function recipientOf(db) {
  const rows = db.prepare('SELECT name, dept FROM people WHERE is_self = 1 ORDER BY id').all();
  const first = (field) => rows.map((row) => String(row[field] ?? '').trim()).find((value) => value !== '') ?? '';
  return { name: first('name'), dept: first('dept') };
}
