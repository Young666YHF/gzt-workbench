/**
 * collector-status.json: one small file that tells the workbench whether this collector is
 * capturing, and if not, why. Written atomically (temporary file, then rename).
 */
import fs from 'node:fs';
import path from 'node:path';

const COLLECTOR_ROOT = path.resolve(import.meta.dirname, '..');
const REASONS_PATH = path.join(COLLECTOR_ROOT, 'status-reasons.json');
const STATUS_FILE = 'collector-status.json';
const SCHEMA = 1;
const CHANNEL = 'qmx';
const STATES = new Set(['ok', 'degraded', 'waiting_login', 'not_managed', 'unsupported_version', 'paused', 'error']);

let reasonTable = null;

function loadReasons() {
  if (reasonTable) return reasonTable;
  try {
    const parsed = JSON.parse(fs.readFileSync(REASONS_PATH, 'utf8'));
    reasonTable = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    reasonTable = {};
  }
  return reasonTable;
}

/** A relative path in the config is relative to the collector folder, wherever it is installed. */
function resolvePath(value) {
  const given = String(value || '').trim();
  if (!given) throw new Error('config has no archiveDir');
  return path.isAbsolute(given) ? path.normalize(given) : path.resolve(COLLECTOR_ROOT, given);
}

function statusPath(config) {
  if (!config || typeof config !== 'object') throw new Error('config has no archiveDir');
  return path.join(resolvePath(config.archiveDir), STATUS_FILE);
}

function pad(n) {
  return String(n).padStart(2, '0');
}

/** Local time, ISO 8601 with the UTC offset, to the second: 2026-12-24T15:04:05+08:00 */
function localIso(d) {
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    + sign + pad(Math.floor(abs / 60)) + ':' + pad(abs % 60);
}

function dottedVersion(value) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  return /^\d+(?:\.\d+){0,5}$/.test(text) ? text : '';
}

/**
 * The sentence shown to the user for a state. `key` is a state or the name of a more
 * specific entry in status-reasons.json; "{version}" is replaced by `version`.
 */
function reasonFor(key, version) {
  const table = loadReasons();
  const owned = Object.prototype.hasOwnProperty.call(table, key) ? String(table[key] || '') : '';
  const shown = version === undefined || version === null || version === '' ? '?' : String(version);
  return owned.replace('{version}', shown);
}

function writeStatus(config, state, reason, clientVersion) {
  if (!STATES.has(state)) throw new Error('unknown collector state: ' + String(state));
  const file = statusPath(config);
  const record = {
    schema: SCHEMA,
    channel: CHANNEL,
    state,
    reason: reason === undefined ? reasonFor(state, clientVersion) : String(reason || ''),
    clientVersion: dottedVersion(clientVersion),
    at: localIso(new Date()),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(record) + '\n', { encoding: 'utf8', flush: true });
  fs.renameSync(tmp, file);
  return record;
}

/** The record in the file, or null when it is missing, incomplete or not understood. */
function readStatus(config) {
  let text;
  try {
    text = fs.readFileSync(statusPath(config), 'utf8');
  } catch {
    return null;
  }
  try {
    const rec = JSON.parse(text);
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
    if (rec.schema !== SCHEMA || rec.channel !== CHANNEL) return null;
    if (!STATES.has(rec.state)) return null;
    for (const key of ['reason', 'clientVersion', 'at']) if (typeof rec[key] !== 'string') return null;
    if (rec.state !== 'ok' && !rec.reason) return null;
    return rec;
  } catch {
    return null;
  }
}

export { writeStatus, readStatus, reasonFor, statusPath, resolvePath, localIso, STATES, COLLECTOR_ROOT };
