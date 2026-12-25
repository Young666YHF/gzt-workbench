// Shared helpers for the collector tests.
//
// Fixtures are kept under data/tmp/test/qmx of the repository (data/ is not tracked), one folder
// per test file, and that folder is used again on the next run. Nothing is ever deleted. What the
// run before left in a fixture folder is moved, file by file, into the folder next to it whose
// name ends in "-left", where it replaces what the run before that left. Empty folders stay.
// GZT_QMX_TEST_TMP points the fixtures somewhere else.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';

const HERE = import.meta.dirname;
const FIXTURE_ROOT = process.env.GZT_QMX_TEST_TMP
  ? path.resolve(process.env.GZT_QMX_TEST_TMP)
  : path.resolve(HERE, '..', '..', '..', 'data', 'tmp', 'test', 'qmx');
const TEST_FILE = path.basename(process.argv[1] || 'tests').replace(/\.js$/, '');
const used = new Map();

/** Moves every file under `dir` to the same place under `<root>-left`. Folders under `dir` stay, empty. */
function putAside(root, dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;   // nothing there yet
  }
  for (const entry of entries) {
    const from = path.join(dir, entry.name);
    if (entry.isDirectory()) { putAside(root, from); continue; }
    if (!entry.isFile()) continue;
    const to = path.join(root + '-left', path.relative(root, from));
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
    } catch (e) {
      // Left behind, the file from the last run would be read as if this run had written it.
      throw new Error('a file of the last run could not be put aside (' + ((e && e.code) || 'error') + '): ' + path.relative(FIXTURE_ROOT, from));
    }
  }
}

/**
 * A fixture folder for a test. The name is fixed, so the next run writes over this one; when a
 * test asks for the same name again in the same run, the second folder gets "-2" and so on.
 */
function tmpDir(name) {
  const slug = String(name).replace(/[^A-Za-z0-9._-]+/g, '-') || 'fixture';
  const count = (used.get(slug) || 0) + 1;
  used.set(slug, count);
  const dir = path.join(FIXTURE_ROOT, TEST_FILE, count === 1 ? slug : slug + '-' + count);
  putAside(dir, dir);
  fs.mkdirSync(dir, { recursive: true });
  // The long form of the path: on Windows the temporary folder often comes in 8.3 form, and
  // PowerShell expands it, so tests that hand paths back and forth compare the same form.
  return fs.realpathSync.native(dir);
}

function freePort() {
  // The probe stays referenced until it is closed: otherwise a test that awaits this with
  // nothing else going on can see the event loop end underneath it.
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

export { tmpDir, freePort, FIXTURE_ROOT };
