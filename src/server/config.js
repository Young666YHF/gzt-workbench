import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { MIN_PASSPHRASE_LENGTH } from './auth/account.js';

/** Thrown when the configuration asks for something the spec forbids, or for something that cannot be read. */
export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

const HOST = '127.0.0.1';
const MAINTENANCE_MS = 30 * 60 * 1000;
const MAX_TIMEOUT_MS = 2_147_483_647;
/** The most days a timer can be given: Node fires a longer one every millisecond. */
const MAX_TIMER_DAYS = Math.floor(MAX_TIMEOUT_MS / 86_400_000);
/** Ten years is as long as the clock of a session, kept in a cookie, stays exact. */
const MAX_SESSION_DAYS = 3650;
const MAX_LOG_SLOTS = 100;
const MAX_PASSPHRASE_LENGTH = 1024;
const BYTES_PER_MB = 1024 * 1024;

const APP_FILE = 'config/app.json';
const SECRETS_FILE = 'secrets/secrets.json';

/**
 * Settings that count something (days, bytes, megabytes, slots, attempts),
 * each with the least and, where there is one, the most it may be. A slip in
 * config/app.json would not fail where the value is used: a backup would go
 * to a slot called NaN, a session would expire as it was made, the memory
 * watch would give up at its first reading, a timer given 25 days would run
 * the backup every millisecond, and a log with one slot would never rotate.
 */
const COUNTS = [
  ['port', 1, 65535],
  ['session.ttlDays', 1, MAX_SESSION_DAYS],
  // The floor of the spec: app.json may ask for a longer passphrase, never a shorter one.
  ['password.minLength', MIN_PASSPHRASE_LENGTH, MAX_PASSPHRASE_LENGTH],
  ['memwatch.warnMb', 1],
  ['memwatch.exitMb', 1],
  ['memwatch.consecutive', 1],
  ['memwatch.intervalMs', 1, MAX_TIMEOUT_MS],
  ['uptime.maxDays', 1, MAX_TIMER_DAYS],
  ['backup.slots', 1],
  ['backup.intervalDays', 1, MAX_TIMER_DAYS],
  ['logs.maxBytes', 1],
  // One slot leaves nothing to rotate to.
  ['logs.slots', 2, MAX_LOG_SLOTS],
  // The files a minute, on their own: at least one, and never more than a minute holds.
  ['rateLimit.attachPerMinute', 1, MAX_TIMEOUT_MS],
  // A run of a channel's sync no oftener than once a second, and never past what a timer can be given.
  ['wecom.pollMs', 1000, MAX_TIMEOUT_MS],
  ['wecom.latePollMs', 1000, MAX_TIMEOUT_MS],
  ['qmx.pollMs', 1000, MAX_TIMEOUT_MS],
  ['qmx.latePollMs', 1000, MAX_TIMEOUT_MS],
  ['attachments.previewMaxMb', 1],
  ['attachments.remoteMaxMb', 1],
  // The model that reads what may be a to-do: a call waits at least a second. Where a limit on its output is set
  // (`ai.maxTokens`), it is at least a thousand and twenty-four tokens (the spec's 2.6: less comes to nothing); since
  // 2026-12-28 it may be left out or null, and then the output is not limited here (`maySayNothing`). There is no
  // cap on the calls or the tokens of a day any more: the owner asked for none.
  ['ai.timeoutMs', 1000, MAX_TIMEOUT_MS],
  ['ai.maxTokens', 1024, MAX_TIMEOUT_MS],
  ['ai.batchTokens', 100, MAX_TIMEOUT_MS],
  ['ai.batchItems', 1, 50],
  ['ai.intervalMinutes', 1, MAX_TIMEOUT_MS],
  // A model asked first has a wait and an answer size of its own where it says them, counted as the one model's are.
  // Where it says nothing of them it takes the one model's, counted in the two rows above. To say of the size that it
  // has none, it writes null.
  ['ai.askedFirst[].timeoutMs', 1000, MAX_TIMEOUT_MS],
  ['ai.askedFirst[].maxTokens', 1024, MAX_TIMEOUT_MS],
  // Corporate mail: polling, raw-message and external-image limits (the spec's 6.1 and 5.5).
  ['mail.port', 1, 65535],
  ['mail.inboxPollMs', 1000, MAX_TIMEOUT_MS],
  ['mail.otherPollMs', 1000, MAX_TIMEOUT_MS],
  ['mail.largeBytes', 1, Number.MAX_SAFE_INTEGER],
  ['mail.dailyBytes', 1, Number.MAX_SAFE_INTEGER],
  ['mail.externalImageBytes', 1, Number.MAX_SAFE_INTEGER],
  ['mail.externalImageDailyBytes', 1, Number.MAX_SAFE_INTEGER],
  ['mail.externalImageTimeoutMs', 1000, MAX_TIMEOUT_MS],
  // Zero means the cache of mail parts is never added to: what is in it is served and nothing more is taken out.
  ['mail.attachmentCacheMaxBytes', 0, Number.MAX_SAFE_INTEGER],
];

/**
 * The wait and the size a model may be given, from the configuration file or from the page that keeps the list of
 * models (2026-12-21): the two rows above for a model asked first, by the same least and most. The size is the one
 * setting that may say nothing (`maySayNothing`): a model whose output is not limited.
 */
export const MODEL_RANGES = Object.freeze({
  timeoutMs: Object.freeze([1000, MAX_TIMEOUT_MS]),
  maxTokens: Object.freeze([1024, MAX_TIMEOUT_MS]),
});

/**
 * The settings that count something of which "nothing" is a whole answer (2026-12-28): left out or null, the setting
 * says none. It is a model's size, of the one model and of one asked first.
 */
const maySayNothing = (name) => name === 'ai.maxTokens' || name === 'ai.askedFirst[].maxTokens';

/**
 * Settings that name a folder or a file. One that read nothing at all used to
 * be taken for the project directory itself, and the logs, the backups and the
 * audit were written there.
 */
const PLACES = ['db.path', 'backup.dir', 'logs.dir', 'audit.dir', 'web.distDir', 'wecom.archivePath', 'qmx.archivePath', 'attachments.wxworkDir', 'attachments.dataDir', 'mail.dataDir', 'mail.tmpDir', 'mail.cacheDir'];

/** What a model asked first may say of itself; a key is not among them, for it belongs in the secrets file. */
const ASKED_FIRST_FIELDS = ['model', 'baseUrl', 'apiStyle', 'timeoutMs', 'maxTokens'];

/**
 * A wrong value as the log can keep it. The log drops whatever stands between
 * quotes, so a string is named without them: shown in quotes, it came out as
 * two empty quotes, and the reason said nothing.
 */
const shown = (value) => {
  if (typeof value === 'string') return value.trim() === '' ? 'an empty string' : `the string ${value}`;
  if (Array.isArray(value)) return 'an array';
  if (value !== null && typeof value === 'object') return 'an object';
  return value === undefined ? 'nothing' : String(value);
};

/**
 * A wrong value from the secrets file as the log can keep it: by its kind
 * alone, nothing of what it holds. That file holds tokens, and one pasted
 * into the wrong place stood in the error in full, and so in the log.
 */
const kindOf = (value) => {
  if (typeof value === 'string') return value.trim() === '' ? 'an empty string' : 'a string';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  return value === undefined ? 'nothing' : `a ${typeof value}`;
};

/** The value at a dotted path of a plain object, undefined where there is none. */
const at = (object, dotted) => dotted.split('.').reduce((node, key) => (node == null ? undefined : node[key]), object);
/**
 * An https address, and nothing with whitespace in it: where the model's key is sent must be such a one. Nor one
 * with a fragment, a query, or a name and a word in it: the first two have the question sent elsewhere or nowhere,
 * and the last carries a word in the address that is not the key's own. Says true or false and nothing else: what
 * the page sends is never repeated, not in an error and so not in the log (the errors below name a value, and are
 * for the configuration file at the start, which is the owner's to read).
 * @param {unknown} value
 */
export function isSecureAddress(value) {
  if (!isAddress(value)) return false;
  try {
    const { protocol, hash, search, username, password } = new URL(value);
    return protocol === 'https:' && hash === '' && search === '' && username === '' && password === '';
  } catch {
    return false;
  }
}
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isAddress = (value) => {
  if (typeof value !== 'string' || value === '') return false;
  // The URL parser drops whitespace without a word, and took a padded address for a good one.
  if (/\s/.test(value)) return false;
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * The settings held by one file, if there is one. Anything else in it is
 * refused by the file's name: read loosely, a file that was not an object was
 * skipped whole and the workbench ran on the defaults. `describe` names a
 * wrong value: by what it holds, or for the secrets file by its kind alone.
 * @throws {ConfigError}
 */
function readJson(rootDir, name, describe = shown) {
  const file = path.join(rootDir, ...name.split('/'));
  if (!existsSync(file)) return {};
  // Read outside the try: a file that cannot be read is another matter than one that cannot be parsed.
  const text = readFileSync(file, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    // Where the parser gave up, never in its own words: they quote what the file holds.
    const spot = /line (\d+) column (\d+)/.exec(err.message);
    throw new ConfigError(`${name} is not valid JSON${spot ? ` (line ${spot[1]}, column ${spot[2]})` : ''}`);
  }
  if (!isObject(parsed)) throw new ConfigError(`${name} must hold an object with settings, got ${describe(parsed)}`);
  return parsed;
}

/** Returns a new object: `overrides` on top of `base`, nested plain objects merged. */
function merge(base, overrides) {
  const out = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (isObject(value) && isObject(base[key])) out[key] = merge(base[key], value);
    else out[key] = value;
  }
  return out;
}

/**
 * The public entrance, each of its settings read for what it must be. Read
 * loosely, a switch that said "false" in quotes counted as on, and a team
 * domain that was no address only failed when the server first used it.
 * @throws {ConfigError}
 */
function readEntrance(secrets) {
  const entrance = secrets.publicEntrance;
  if (entrance === undefined) return {};
  if (!isObject(entrance)) throw new ConfigError(`publicEntrance must hold an object with the entrance settings, got ${kindOf(entrance)}`);
  if (entrance.enabled !== undefined && typeof entrance.enabled !== 'boolean') {
    throw new ConfigError(`publicEntrance.enabled must be true or false, got ${kindOf(entrance.enabled)}`);
  }
  // Empty is how the file is written before the day the entrance opens: nothing is configured, nothing to check.
  if (entrance.teamDomain !== undefined && entrance.teamDomain !== '' && !isAddress(entrance.teamDomain)) {
    throw new ConfigError(`publicEntrance.teamDomain must be an http or https address, got ${kindOf(entrance.teamDomain)}`);
  }
  for (const name of ['aud', 'email']) {
    if (entrance[name] !== undefined && typeof entrance[name] !== 'string') {
      throw new ConfigError(`publicEntrance.${name} must be a string, got ${kindOf(entrance[name])}`);
    }
  }
  return entrance;
}

/**
 * The model's key, from the secrets file: a string, without the room left
 * around it; nothing when there is none or it says nothing. A value of
 * another kind is refused by its kind alone, as everything in that file is.
 * @throws {ConfigError}
 */
function readAiKey(secrets) {
  if (secrets.ai === undefined) return '';
  if (!isObject(secrets.ai)) throw new ConfigError(`ai must hold an object with the model's key, got ${kindOf(secrets.ai)}`);
  const key = secrets.ai.apiKey;
  if (key === undefined) return '';
  if (typeof key !== 'string') throw new ConfigError(`ai.apiKey must be a string, got ${kindOf(key)}`);
  return key.trim();
}

/**
 * The keys of the addresses at which a listed model is asked (the one key above is for the one address):
 * a string by each address, without the room left around it. A value of another kind is refused by its kind alone.
 * @returns {Map<string, string>} by address, in lower case
 * @throws {ConfigError}
 */
function readAiKeys(secrets) {
  if (secrets.ai === undefined || secrets.ai.apiKeys === undefined) return new Map();
  const keys = secrets.ai.apiKeys;
  if (!isObject(keys)) throw new ConfigError(`ai.apiKeys must hold an object with a key for each address, got ${kindOf(keys)}`);
  const read = new Map();
  for (const [index, [address, key]] of Object.entries(keys).entries()) {
    // The entry is named by where it stands and by the kind of its value: an address in that file is a name someone
    // typed, and a key pasted where the address goes would be one.
    if (typeof key !== 'string') throw new ConfigError(`ai.apiKeys entry ${index + 1} must be a string, got ${kindOf(key)}`);
    read.set(address.toLowerCase(), key.trim());
  }
  return read;
}

/** The mailbox client password, kept apart from the server address and folders in config/app.json. */
function readMailPassword(secrets) {
  if (secrets.mail === undefined) return '';
  if (!isObject(secrets.mail)) throw new ConfigError(`mail must hold an object with the client password, got ${kindOf(secrets.mail)}`);
  const password = secrets.mail.clientPassword;
  if (password === undefined) return '';
  if (typeof password !== 'string') throw new ConfigError(`mail.clientPassword must be a string, got ${kindOf(password)}`);
  return password.trim();
}

/**
 * Reads a secrets file as the start would read it, all of it (2026-12-21): before the workbench writes that file
 * from the page, what it is about to write is held to this, so that a file it wrote itself can never keep the
 * workbench from starting. What is refused is said as the start says it, by kind alone.
 * @param {Record<string, unknown>} secrets
 * @throws {ConfigError}
 */
export function checkSecrets(secrets) {
  readEntrance(secrets);
  readAiKey(secrets);
  readAiKeys(secrets);
  readMailPassword(secrets);
}

/**
 * Loads the configuration of one project root. Sources, in order: defaults,
 * config/app.json, secrets/secrets.json (only publicEntrance and the keys of the models, `ai.apiKey` and the
 * keys by address in `ai.apiKeys`), then the command line (--allow-local). Relative paths are resolved against rootDir.
 *
 * Everything is read for what it must be, and anything else throws
 * ConfigError before the workbench runs on it: the host must be the loopback
 * address; the port and every setting that counts something a whole number in
 * the range the workbench can use; every setting that names a place a
 * non-empty path; the public address an http or https address with no
 * whitespace in it. Nothing written in the secrets file is ever repeated in
 * an error: the log would keep it.
 *
 * The heap cap of the spec (192 MB) is not a setting here: it is a flag on
 * the node command, written where node is started (package.json, the watchdog).
 * @param {string} rootDir
 * @param {{ argv?: string[], now?: () => number }} [options]
 * @returns {object}
 * @throws {ConfigError}
 */
export function loadConfig(rootDir, { argv = [], now = Date.now } = {}) {
  const app = readJson(rootDir, APP_FILE);
  const secrets = readJson(rootDir, SECRETS_FILE, kindOf);

  const merged = merge(
    {
      host: HOST,
      port: 17800,
      // The address the workbench is reached at from elsewhere, for the day the public entrance opens. Until the
      // owner names one it is the loopback address: it is written into a sentence and into the policy of mail
      // documents, and compared with nothing.
      publicUrl: 'http://127.0.0.1:17800',
      db: { path: 'data/gzt.db' },
      session: { ttlDays: 30 },
      password: { minLength: MIN_PASSPHRASE_LENGTH },
      memwatch: { warnMb: 150, exitMb: 250, consecutive: 3, intervalMs: 60000 },
      uptime: { maxDays: 7 },
      backup: { dir: 'data/backup', slots: 4, intervalDays: 7 },
      logs: { dir: 'logs', maxBytes: 5 * 1024 * 1024, slots: 5 },
      audit: { dir: 'logs' },
      web: { distDir: 'web/dist' },
      // A page asks for a file with every picture it shows. Files have a quota of their own,
      // and spend nothing of the limit of everything (300 a minute), which a page scrolling
      // through a day of pictures used to spend on them alone.
      rateLimit: { attachPerMinute: 900 },
      // The archive of WeCom is written by the collector that ships beside the workbench (collectors/wecom), which
      // reads the client on this machine. Nothing is read of it until the channel is switched on in config/app.json.
      // A run a minute; the rows the archive wrote again are looked for every five.
      wecom: { enabled: false, archivePath: 'collectors/wecom/archive/wxwork_chat_archive.db', pollMs: 60000, latePollMs: 300000 },
      // The archive of Quantum Secret Message is written by the collector beside it (collectors/qmx), and is asked as
      // often: that collector's task writes to it every minute. Off until it is switched on.
      qmx: { enabled: false, archivePath: 'collectors/qmx/archive/zdxlz_chat_archive.db', pollMs: 60000, latePollMs: 300000 },
      // A mailbox, read-only. The server and the account are the owner's to give in config/app.json when the channel
      // is switched on. An empty folder list discovers the safe folders, including custom ones.
      mail: {
        enabled: false,
        host: '',
        port: 993,
        secure: true,
        user: '',
        folders: [],
        inboxPollMs: 300000,
        otherPollMs: 1800000,
        largeBytes: 25 * BYTES_PER_MB,
        dailyBytes: 500 * BYTES_PER_MB,
        dataDir: 'data/mail',
        tmpDir: 'data/tmp/mail',
        // Mail attachments are parts of their originals: taken out into this cache when first asked for, never deleted by the program.
        cacheDir: 'data/attachments/mail',
        attachmentCacheMaxBytes: 512 * BYTES_PER_MB,
        externalImageBytes: 5 * BYTES_PER_MB,
        externalImageDailyBytes: 50 * BYTES_PER_MB,
        externalImageTimeoutMs: 10000,
      },
      // The originals of WeCom's files stay where the client keeps them; nothing is copied. `wxworkDir` is that
      // directory, named in config/app.json when the channel is switched on; until then it names a folder of the
      // workbench's own that holds nothing, so that no file can be read in its place.
      // A preview is sent to the browser only up to twenty megabytes; a request from elsewhere for more than two hundred is refused.
      attachments: { wxworkDir: 'data/attachments/wxwork', dataDir: 'data/attachments', previewMaxMb: 20, remoteMaxMb: 200 },
      // The model that reads what may be a to-do, asked by the Anthropic-compatible way unless configured otherwise.
      // It is the one asked last: `askedFirst` names the models asked before it, in their order. How long a model may
      // answer is not said here (2026-12-28): a model whose `maxTokens` is set is held to it, and any other is not
      // limited by the workbench. Nothing counts the calls or the tokens of a day. The keys are not here: they are in
      // secrets/secrets.json.
      ai: { baseUrl: 'https://open.bigmodel.cn/api/anthropic', model: 'glm-5.4', apiStyle: 'anthropic', timeoutMs: 60000, batchTokens: 6000, batchItems: 10, intervalMinutes: 10, askedFirst: [] },
    },
    app,
  );

  if (merged.host !== HOST) {
    throw new ConfigError(`host must be ${HOST}, got ${shown(merged.host)}: the workbench only listens on the loopback address`);
  }
  // Before anything in them is counted: a channel's settings that are not an object hold nothing to count.
  for (const channel of ['wecom', 'qmx']) {
    if (!isObject(merged[channel])) throw new ConfigError(`${channel} must hold an object with the settings of the channel, got ${shown(merged[channel])}`);
  }
  if (!isObject(merged.mail)) throw new ConfigError(`mail must hold an object with the settings of the channel, got ${shown(merged.mail)}`);
  // Before their numbers are counted: the models asked first are an array of objects.
  if (isObject(merged.ai)) {
    if (!Array.isArray(merged.ai.askedFirst)) throw new ConfigError(`ai.askedFirst must be an array, got ${shown(merged.ai.askedFirst)}`);
    merged.ai.askedFirst.forEach((one, index) => {
      if (!isObject(one)) throw new ConfigError(`ai.askedFirst[${index}] must hold an object with a model, got ${shown(one)}`);
    });
  }
  for (const [name, least, most] of COUNTS) {
    const counted = (value, setting) => {
      if (!Number.isSafeInteger(value) || value < least || value > (most ?? Infinity)) {
        const range = most === undefined ? `of at least ${least}` : `from ${least} to ${most}`;
        throw new ConfigError(`${setting} must be a whole number ${range}, got ${shown(value)}`);
      }
    };
    // A name with `[]` counts a setting of each element of an array. An element that says nothing of it takes the
    // default, which is counted in its own row.
    const each = name.indexOf('[]');
    if (each === -1) {
      const value = at(merged, name);
      // Left out or null where nothing is a whole answer.
      if (maySayNothing(name) && (value === undefined || value === null)) continue;
      counted(value, name);
      continue;
    }
    const list = at(merged, name.slice(0, each));
    const field = name.slice(each + '[]'.length + 1);
    if (Array.isArray(list)) list.forEach((one, index) => {
      if (isObject(one) && one[field] !== undefined && !(maySayNothing(name) && one[field] === null)) counted(one[field], `${name.slice(0, each)}[${index}].${field}`);
    });
  }
  if (merged.memwatch.exitMb <= merged.memwatch.warnMb) {
    throw new ConfigError(`memwatch.exitMb must be greater than memwatch.warnMb (${merged.memwatch.warnMb}), got ${merged.memwatch.exitMb}`);
  }
  for (const name of PLACES) {
    const value = at(merged, name);
    if (typeof value !== 'string' || value.trim() === '') throw new ConfigError(`${name} must be a non-empty path, got ${shown(value)}`);
  }
  if (!isAddress(merged.publicUrl)) throw new ConfigError(`publicUrl must be an http or https address, got ${shown(merged.publicUrl)}`);
  for (const channel of ['wecom', 'qmx']) {
    const settings = merged[channel];
    if (typeof settings.enabled !== 'boolean') throw new ConfigError(`${channel}.enabled must be true or false, got ${shown(settings.enabled)}`);
    if (settings.latePollMs < settings.pollMs) {
      throw new ConfigError(`${channel}.latePollMs must be at least ${channel}.pollMs (${settings.pollMs}), got ${shown(settings.latePollMs)}`);
    }
  }
  for (const key of ['enabled', 'secure']) {
    if (typeof merged.mail[key] !== 'boolean') throw new ConfigError(`mail.${key} must be true or false, got ${shown(merged.mail[key])}`);
  }
  for (const name of ['host', 'user']) {
    if (typeof merged.mail[name] !== 'string') throw new ConfigError(`mail.${name} must be a string, got ${shown(merged.mail[name])}`);
  }
  // The server and the account are wanted only of a channel that is switched on.
  if (merged.mail.enabled) {
    for (const name of ['host', 'user']) {
      if (merged.mail[name].trim() === '') throw new ConfigError(`mail.${name} must be a non-empty string when mail.enabled is true, got ${shown(merged.mail[name])}`);
    }
  }
  if (merged.mail.secure === false && merged.mail.host !== '127.0.0.1') {
    throw new ConfigError('mail.secure must stay true unless mail.host is 127.0.0.1');
  }
  if (!Array.isArray(merged.mail.folders) || merged.mail.folders.some((folder) => typeof folder !== 'string' || folder.trim() === '')) {
    throw new ConfigError(`mail.folders must be an array of non-empty strings, got ${shown(merged.mail.folders)}`);
  }
  // Where the model is asked takes the key on the way: only https, and never an address with room around it. The model's name is a word, not nothing.
  if (!['anthropic', 'openai'].includes(merged.ai.apiStyle)) throw new ConfigError(`ai.apiStyle must be anthropic or openai, got ${shown(merged.ai.apiStyle)}`);
  if (!isSecureAddress(merged.ai.baseUrl)) throw new ConfigError(`ai.baseUrl must be an https address, got ${shown(merged.ai.baseUrl)}`);
  if (typeof merged.ai.model !== 'string' || merged.ai.model.trim() === '') throw new ConfigError(`ai.model must be a non-empty string, got ${shown(merged.ai.model)}`);
  // The models asked first, in the order they are asked; the one model is asked last.
  // Each says its model; what it does not say of the rest it takes from the one model above. A key is never written here.
  const oneModel = `${new URL(merged.ai.baseUrl).host} ${merged.ai.model.trim()}`;
  const saidAlready = new Map();
  merged.ai.askedFirst.forEach((one, index) => {
    const place = `ai.askedFirst[${index}]`;
    for (const field of Object.keys(one)) {
      if (!ASKED_FIRST_FIELDS.includes(field)) throw new ConfigError(`${place} holds what is not read here: ${field}`);
    }
    if (typeof one.model !== 'string' || one.model.trim() === '') throw new ConfigError(`${place}.model must be a non-empty string, got ${shown(one.model)}`);
    const baseUrl = one.baseUrl === undefined ? merged.ai.baseUrl : one.baseUrl;
    if (!isSecureAddress(baseUrl)) throw new ConfigError(`${place}.baseUrl must be an https address, got ${shown(baseUrl)}`);
    if (one.apiStyle !== undefined && !['anthropic', 'openai'].includes(one.apiStyle)) throw new ConfigError(`${place}.apiStyle must be anthropic or openai, got ${shown(one.apiStyle)}`);
    const same = `${new URL(baseUrl).host} ${one.model.trim()}`;
    if (same === oneModel) throw new ConfigError(`${place} is the one model (ai.model at ai.baseUrl), which is asked last`);
    if (saidAlready.has(same)) throw new ConfigError(`${place} says the same model at the same address as ai.askedFirst[${saidAlready.get(same)}]`);
    saidAlready.set(same, index);
  });
  if (merged.attachments.remoteMaxMb < merged.attachments.previewMaxMb) {
    throw new ConfigError(
      `attachments.remoteMaxMb must be at least attachments.previewMaxMb (${merged.attachments.previewMaxMb}), got ${shown(merged.attachments.remoteMaxMb)}`,
    );
  }

  const resolve = (file) => path.resolve(rootDir, file);
  const entrance = readEntrance(secrets);
  const apiKey = readAiKey(secrets);
  const keysOfOtherAddresses = readAiKeys(secrets);
  const oneHost = new URL(merged.ai.baseUrl).host.toLowerCase();
  // On only when it says so, and says where and for whom. Whitespace alone says nothing.
  const says = (value) => typeof value === 'string' && value.trim() !== '';
  const completeEntrance = entrance.enabled === true && says(entrance.teamDomain) && says(entrance.aud) && says(entrance.email);

  return {
    rootDir,
    host: merged.host,
    port: merged.port,
    publicUrl: merged.publicUrl,
    db: { path: resolve(merged.db.path) },
    session: { ttlDays: merged.session.ttlDays },
    password: { minLength: merged.password.minLength },
    memwatch: { ...merged.memwatch },
    uptime: { ...merged.uptime },
    backup: { dir: resolve(merged.backup.dir), slots: merged.backup.slots, intervalDays: merged.backup.intervalDays },
    logs: { dir: resolve(merged.logs.dir), maxBytes: merged.logs.maxBytes, slots: merged.logs.slots },
    audit: { dir: resolve(merged.audit.dir) },
    web: { distDir: resolve(merged.web.distDir) },
    rateLimit: { attachPerMinute: merged.rateLimit.attachPerMinute },
    wecom: { enabled: merged.wecom.enabled, archivePath: resolve(merged.wecom.archivePath), pollMs: merged.wecom.pollMs, latePollMs: merged.wecom.latePollMs },
    qmx: { enabled: merged.qmx.enabled, archivePath: resolve(merged.qmx.archivePath), pollMs: merged.qmx.pollMs, latePollMs: merged.qmx.latePollMs },
    mail: {
      enabled: merged.mail.enabled,
      host: merged.mail.host,
      port: merged.mail.port,
      secure: merged.mail.secure,
      user: merged.mail.user,
      folders: [...merged.mail.folders],
      inboxPollMs: merged.mail.inboxPollMs,
      otherPollMs: merged.mail.otherPollMs,
      largeBytes: merged.mail.largeBytes,
      dailyBytes: merged.mail.dailyBytes,
      dataDir: resolve(merged.mail.dataDir),
      tmpDir: resolve(merged.mail.tmpDir),
      cacheDir: resolve(merged.mail.cacheDir),
      attachmentCacheMaxBytes: merged.mail.attachmentCacheMaxBytes,
      externalImageBytes: merged.mail.externalImageBytes,
      externalImageDailyBytes: merged.mail.externalImageDailyBytes,
      externalImageTimeoutMs: merged.mail.externalImageTimeoutMs,
      clientPassword: readMailPassword(secrets),
    },
    // The two folders a file may be read from, and how much of a file is sent to a browser (the spec's 5.6).
    attach: {
      roots: [resolve(merged.attachments.wxworkDir), resolve(merged.attachments.dataDir)],
      previewMaxBytes: merged.attachments.previewMaxMb * BYTES_PER_MB,
      remoteMaxBytes: merged.attachments.remoteMaxMb * BYTES_PER_MB,
    },
    publicEntrance: {
      enabled: completeEntrance,
      teamDomain: entrance.teamDomain ?? '',
      aud: entrance.aud ?? '',
      email: entrance.email ?? '',
    },
    // The key is kept where the configuration is held and goes from there to the one that calls the model: never into a log, an error or an answer.
    ai: {
      baseUrl: merged.ai.baseUrl,
      model: merged.ai.model,
      apiStyle: merged.ai.apiStyle,
      apiKey,
      timeoutMs: merged.ai.timeoutMs,
      // Null where the output of the model is not limited.
      maxTokens: merged.ai.maxTokens ?? null,
      batchTokens: merged.ai.batchTokens,
      batchItems: merged.ai.batchItems,
      intervalMinutes: merged.ai.intervalMinutes,
      // Each with the key of its own address: one given for it, or the one key when it is asked at the one address.
      // The key of one address is never sent to another, and a model with no key is not asked: the one that wires the
      // models says so at the start.
      askedFirst: merged.ai.askedFirst.map((one) => {
        const baseUrl = one.baseUrl === undefined ? merged.ai.baseUrl : one.baseUrl;
        const host = new URL(baseUrl).host.toLowerCase();
        return {
          model: one.model,
          baseUrl,
          apiStyle: one.apiStyle ?? merged.ai.apiStyle,
          timeoutMs: one.timeoutMs ?? merged.ai.timeoutMs,
          // What it says of its size it keeps, null too: that is its saying it has none.
          maxTokens: (one.maxTokens === undefined ? merged.ai.maxTokens : one.maxTokens) ?? null,
          apiKey: keysOfOtherAddresses.get(host) ?? (host === oneHost ? apiKey : ''),
        };
      }),
      // The keys of every address, handed over whole (2026-12-21): the page that keeps the list of models gives a model
      // added there the key of its own address after a restart as well. The one key belongs to the one model, wherever
      // `ai.baseUrl` says it is asked.
      apiKeys: keysOfOtherAddresses,
    },
    allowLocalUntil: argv.includes('--allow-local') ? now() + MAINTENANCE_MS : null,
  };
}
