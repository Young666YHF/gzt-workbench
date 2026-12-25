import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const SCRIPT_ROOTS = ['scripts', 'collectors', 'installer'];
const WINDOWS_SCRIPT_EXTENSIONS = new Set(['.ps1', '.cmd', '.vbs']);

/** Line feeds that no carriage return precedes: a file with only CRLF has none. */
function bareLineFeeds(bytes) {
  let count = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] === 0x0a && (i === 0 || bytes[i - 1] !== 0x0d)) count += 1;
  }
  return count;
}

/** Every Windows script under a root, in full depth; nothing when the root is not there. */
function windowsScripts(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      found.push(...windowsScripts(full));
    } else if (WINDOWS_SCRIPT_EXTENSIONS.has(path.extname(entry.name))) found.push(full);
  }
  return found;
}

// .gitattributes pins the Windows scripts to CRLF: cmd, wscript and PowerShell
// read them from the working tree, and a file written with bare line feeds runs
// differently from what a fresh checkout would give.
test('every Windows script has CRLF line endings in the working tree', () => {
  const scripts = SCRIPT_ROOTS.flatMap(windowsScripts);
  assert.ok(scripts.length >= 8, `expected the Windows scripts in ${SCRIPT_ROOTS.join(', ')}, found ${scripts.join(', ')}`);
  for (const file of scripts) {
    const bare = bareLineFeeds(readFileSync(file));
    assert.equal(bare, 0, `${file}: ${bare} line feed(s) not preceded by a carriage return`);
  }
});
