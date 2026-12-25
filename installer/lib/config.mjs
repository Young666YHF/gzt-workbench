#!/usr/bin/env node
// The one way the installer changes a JSON settings file: it merges one setting in and writes the file back as it
// read it, so that everything else in it stays where it was. It is run by the Node the workbench uses:
//
//   node config.mjs get <file> <dotted.key>                 answers the value as JSON; nothing where the key is not
//   node config.mjs set <file> <dotted.key> <value> [--json] writes the value; with --json it is read as JSON, so that
//                                                         a number, a false or an object goes in as what it is
//
// The file comes out as UTF-8 without a byte-order mark, through a fixed temporary slot that is renamed over it. What
// cannot be meant is refused, and then nothing is written:
//   exit 1  the file cannot be read, or does not hold an object (the reason names the place, never the content)
//   exit 2  the command line does not say what to do
//   exit 3  the key crosses something that is not an object
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const USAGE = 'usage: node config.mjs get <file> <dotted.key> | set <file> <dotted.key> <value> [--json]';
/** Names that are part of the language rather than of a settings file. */
const NOT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The file as an object, or nothing where there is no file. Exits where there is a file that does not hold an object. */
function read(file) {
  if (!existsSync(file)) return {};
  let text;
  let parsed;
  try {
    text = readFileSync(file, 'utf8');
    // A byte-order mark at the start, as some editors of Windows write, is not part of the JSON.
    parsed = JSON.parse(text.replace(/^\uFEFF/u, ''));
  } catch (err) {
    // Where the parser gave up, never in its own words: they quote what the file holds.
    const spot = err instanceof SyntaxError ? /line (\d+) column (\d+)/u.exec(err.message) : null;
    process.stderr.write(spot ? `the file is not valid JSON (line ${spot[1]}, column ${spot[2]})\n` : 'the file cannot be read\n');
    process.exit(1);
  }
  if (!isObject(parsed)) {
    process.stderr.write('the file does not hold an object with settings\n');
    process.exit(1);
  }
  return parsed;
}

/** The parts of a dotted key, each one a name; exits where one of them is not. */
function keyParts(dotted) {
  const parts = dotted.split('.');
  if (parts.some((part) => part === '' || NOT_KEYS.has(part))) {
    process.stderr.write('the key does not name a setting\n');
    process.exit(2);
  }
  return parts;
}

function main() {
  const args = process.argv.slice(2);
  const [action, file, dotted, ...rest] = args;
  if (!file || !dotted || (action !== 'get' && action !== 'set')) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const parts = keyParts(dotted);
  if (action === 'get') {
    if (rest.length > 0) {
      process.stderr.write(`${USAGE}\n`);
      return 2;
    }
    let node = read(file);
    for (const part of parts) {
      if (!isObject(node)) {
        node = undefined;
        break;
      }
      node = node[part];
    }
    if (node !== undefined) process.stdout.write(`${JSON.stringify(node, null, 2)}\n`);
    return 0;
  }
  if (rest.length < 1 || rest.length > 2 || (rest.length === 2 && rest[1] !== '--json')) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  let value = rest[0];
  if (rest.length === 2) {
    try {
      value = JSON.parse(rest[0]);
    } catch {
      process.stderr.write('the value is not JSON\n');
      return 2;
    }
  }
  const settings = read(file);
  let node = settings;
  for (const part of parts.slice(0, -1)) {
    if (node[part] === undefined) node[part] = {};
    if (!isObject(node[part])) {
      process.stderr.write('the key crosses something that is not an object\n');
      return 3;
    }
    node = node[part];
  }
  node[parts[parts.length - 1]] = value;
  mkdirSync(path.dirname(file), { recursive: true });
  const slot = `${file}.new`;
  writeFileSync(slot, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  renameSync(slot, file);
  return 0;
}

process.exitCode = main();
