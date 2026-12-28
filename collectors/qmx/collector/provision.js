/**
 * Creates or completes the collector's config file and the local credential in it, then
 * restricts the file to the current user. Prints one line: "provisioned" or "kept".
 *
 *   node provision.js --config <path> [--client-exe <path>] [--port <number>]
 *
 * --port is for where the default is taken by another program on this machine: the number given
 * is written into the config, in the place of what stood there.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const KEY_ORDER = ['clientExe', 'port', 'tapDir', 'archiveDir', 'token', 'backfill'];
const DEFAULTS = { clientExe: '', port: 17931, tapDir: 'tap', archiveDir: 'archive', token: '', backfill: { enabled: false } };

/** The port as the command line gives it, or an error saying what is wrong with it. */
function portOf(value) {
  const text = String(value).trim();
  if (!/^\d{1,5}$/u.test(text) || Number(text) < 1 || Number(text) > 65535) throw new Error('the port must be a whole number from 1 to 65535');
  return Number(text);
}

/** System tools are called by full path so that nothing earlier on PATH can answer for them. */
function systemProgram(name) {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return path.join(root, 'System32', name);
}

function defaultRun(file, args) {
  return spawnSync(file, args, { encoding: 'utf8', windowsHide: true });
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function newToken() {
  return crypto.randomBytes(32).toString('base64url');
}

/** The security identifier of the current user, read from whoami's CSV line. */
function ownerSid(opts = {}) {
  const run = opts.run || defaultRun;
  const result = run(systemProgram('whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
  const found = String((result && result.stdout) || '').match(/S-\d+(?:-\d+)+/g) || [];
  if (!result || result.error || result.status !== 0 || found.length !== 1) {
    throw new Error('could not read the user identifier (whoami exit code ' + (result && result.status) + ')');
  }
  return found[0];
}

/**
 * Removes inherited access and grants full control to the current user only.
 * `inherit` makes the grant apply to what is already inside a folder and to what comes later.
 */
function restrictToOwner(target, opts = {}) {
  const run = opts.run || defaultRun;
  const sid = ownerSid(opts);
  const grant = '*' + sid + (opts.inherit ? ':(OI)(CI)F' : ':F');
  const result = run(systemProgram('icacls.exe'), [target, '/inheritance:r', '/grant:r', grant]);
  if (!result || result.error || result.status !== 0) {
    throw new Error('icacls failed with exit code ' + (result && result.status) + ' for ' + path.basename(String(target)));
  }
  return sid;
}

function readConfig(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { existed: false, value: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('config file is not valid JSON: ' + file);
  }
  if (!isPlainObject(parsed)) throw new Error('config file is not a JSON object: ' + file);
  return { existed: true, value: parsed };
}

function provision(configPath, opts = {}) {
  if (!configPath || !String(configPath).trim()) throw new Error('--config <path> is required');
  const file = path.resolve(String(configPath).trim());
  const { existed, value: current } = readConfig(file);

  const next = {};
  next.clientExe = typeof current.clientExe === 'string' ? current.clientExe : DEFAULTS.clientExe;
  const givenExe = opts.clientExe === undefined || opts.clientExe === null ? '' : String(opts.clientExe).trim();
  if (givenExe) next.clientExe = path.resolve(givenExe);
  next.port = Number.isInteger(current.port) && current.port >= 1 && current.port <= 65535 ? current.port : DEFAULTS.port;
  // A port given is the port wanted, whatever the config says: the one there was found taken.
  if (opts.port !== undefined && opts.port !== null) next.port = portOf(opts.port);
  for (const key of ['tapDir', 'archiveDir']) {
    next[key] = typeof current[key] === 'string' && current[key].trim() ? current[key] : DEFAULTS[key];
  }
  next.token = TOKEN_PATTERN.test(current.token) ? current.token : newToken();
  next.backfill = { ...DEFAULTS.backfill, ...(isPlainObject(current.backfill) ? current.backfill : {}) };
  for (const key of Object.keys(current)) if (!Object.prototype.hasOwnProperty.call(next, key)) next[key] = current[key];

  let changed = !existed;
  for (const key of Object.keys(next)) {
    if (JSON.stringify(next[key]) !== JSON.stringify(current[key])) changed = true;
  }
  if (changed) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  }
  restrictToOwner(file, opts);
  return { output: changed ? 'provisioned' : 'kept', changed, config: next };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config' && argv[i + 1] && !argv[i + 1].startsWith('--')) out.config = argv[++i];
    else if (argv[i] === '--client-exe' && argv[i + 1]) out.clientExe = argv[++i];
    else if (argv[i] === '--port' && argv[i + 1] && !argv[i + 1].startsWith('--')) out.port = argv[++i];
    else throw new Error('unknown argument: ' + argv[i]);
  }
  return out;
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
    if (!args.config) throw new Error('--config <path> is required');
    // Read here, so that a port that cannot be used is said before the config is read or written.
    if (args.port !== undefined) args.port = portOf(args.port);
  } catch (e) {
    process.stderr.write('usage: node provision.js --config <path> [--client-exe <path>] [--port <number>]\n' + e.message + '\n');
    return 2;
  }
  try {
    const result = provision(args.config, { clientExe: args.clientExe, port: args.port });
    process.stdout.write(result.output + '\n');
    return 0;
  } catch (e) {
    // Long digit runs are masked: an error line must not carry an account or user identifier.
    process.stderr.write('provision failed: ' + String((e && e.message) || e).replace(/\d{6,}/g, '#') + '\n');
    return 1;
  }
}

/** True when this file is what Node was started with: the launcher or a person runs it by path. */
function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  const started = path.resolve(entry);
  const here = import.meta.filename;
  return process.platform === "win32" ? started.toLowerCase() === here.toLowerCase() : started === here;
}

if (isEntryPoint()) process.exitCode = main(process.argv.slice(2));

/** A fresh copy of what provision.js fills in when the config says nothing. */
function provisionDefaults() {
  return { clientExe: DEFAULTS.clientExe, port: DEFAULTS.port, tapDir: DEFAULTS.tapDir, archiveDir: DEFAULTS.archiveDir, token: '', backfill: { ...DEFAULTS.backfill } };
}

export { provision, provisionDefaults, ownerSid, restrictToOwner, systemProgram, portOf, TOKEN_PATTERN, KEY_ORDER, main };
