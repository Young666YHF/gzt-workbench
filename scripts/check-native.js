#!/usr/bin/env node
// Reports every native binary (.node, .exe, .dll) under node_modules and
// every package that carries a lifecycle install script, then exits 1 when
// any of them belongs to a runtime dependency. Runtime dependencies must be
// pure JS: nothing is compiled when the workbench is installed, so a runtime dependency that carries a binary
// would fail on a machine that has no build tools.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NATIVE = new Set(['.node', '.exe', '.dll']);

const norm = (p) => path.resolve(p).toLowerCase().replace(/\\/g, '/');

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && NATIVE.has(path.extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

/** The package a file belongs to: the segment after the last node_modules. */
function packageOf(file) {
  const parts = norm(file).split('/');
  const i = parts.lastIndexOf('node_modules');
  if (i < 0 || i === parts.length - 1) return '';
  return parts[i + 1].startsWith('@') ? `${parts[i + 1]}/${parts[i + 2]}` : parts[i + 1];
}

function main() {
  let lock;
  try {
    lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  } catch {
    console.error('package-lock.json is missing or unreadable');
    return 1;
  }

  const native = walk(path.join(root, 'node_modules'), []);
  const withScripts = Object.entries(lock.packages ?? {})
    .filter(([, meta]) => meta.hasInstallScript)
    .map(([key]) => key.replace(/^.*node_modules\//, ''));

  // npm is the one that came with this very node, started without a shell: the copy in runtime\node is not on PATH,
  // and whatever `npm` answers to there may belong to another Node. Only where npm does not lie beside node is the
  // one on PATH asked, through a shell as before.
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  let listed;
  try {
    listed = existsSync(npmCli)
      ? execFileSync(process.execPath, [npmCli, 'ls', '--omit=dev', '--all', '--parseable'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      : execFileSync('npm', ['ls', '--omit=dev', '--all', '--parseable'], { cwd: root, encoding: 'utf8', shell: true, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    console.error('npm ls --omit=dev failed');
    return 1;
  }
  const prodDirs = listed
    .split(/\r?\n/)
    .map(norm)
    .filter((p) => p.includes('/node_modules/'));

  const offenders = new Set();
  for (const file of native) {
    if (prodDirs.some((dir) => norm(file).startsWith(dir + '/'))) offenders.add(packageOf(file));
  }
  for (const name of withScripts) {
    if (prodDirs.some((dir) => dir.endsWith(`/node_modules/${name.toLowerCase()}`))) offenders.add(name);
  }

  console.log(`native files: ${native.length}`);
  for (const file of native) console.log(`  ${packageOf(file).padEnd(44)} ${path.basename(file)}`);
  console.log(`lifecycle install scripts: ${withScripts.length ? withScripts.join(', ') : 'none'}`);
  if (offenders.size) {
    console.error(`in the runtime tree: ${[...offenders].join(', ')}`);
    return 1;
  }
  console.log('all under devDependencies');
  return 0;
}

process.exit(main());
