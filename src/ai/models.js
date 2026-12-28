/**
 * The models the workbench may ask, as the system page keeps them (2026-12-21): an ordered list, stored in the database,
 * with the key of each in the secrets file. Until the owner changes something on the page the list is the
 * configuration file's; the first change writes that list first, and from then on the file is not read.
 *
 * A key is never in the list and never in an answer: the page says whether there is one, and a key it sends is written
 * to the secrets file and not read back from anywhere but there. What the page sends is checked here, and whatever is
 * wrong with it is said one way only: "invalid request". A value the page sent is never repeated, in an error or
 * anywhere else, for a key can be pasted where an address goes.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { checkSecrets, isSecureAddress, MODEL_RANGES } from '../server/config.js';
import { readSecrets, writeSecret } from '../cli/set-secret.js';
import { inTransaction } from '../sync/store.js';
import { createLlm } from '../todo/llm.js';

/** The most models the list holds: beyond that nobody keeps the order in mind. */
export const MOST_MODELS = 8;
/** What a model may be asked for: the finding of to-dos, and the questions and summaries of the page of asking (2026-12-21: stored, not yet asked). */
export const PURPOSES = ['extract', 'ask'];

const SETTING = 'ai.models';
const STYLES = ['anthropic', 'openai'];
const MOST_LABEL = 40;
const MOST_MODEL = 120;
const MOST_ADDRESS = 2000;
const MOST_KEY = 4096;
const FIELDS = ['label', 'apiStyle', 'baseUrl', 'model', 'timeoutMs', 'maxTokens', 'enabled'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const both = () => ({ extract: true, ask: true });

/** A request the page made that is not made: answered by its status and its code, and by nothing of what was sent. `cause` is what went wrong, for the log alone. */
export class ModelRefusal extends Error {
  constructor(status, code, options) {
    super(code, options);
    this.name = 'ModelRefusal';
    this.status = status;
    this.code = code;
  }
}
const invalid = () => new ModelRefusal(400, 'invalid request');
const notWritten = (cause) => new ModelRefusal(500, 'secrets not written', cause === undefined ? undefined : { cause });

/** A host as the secrets file keeps it: in lower case, with its port; nothing where the address is not one. (The address parser gives the host in lower case by itself.) */
export const hostOf = (baseUrl) => {
  try {
    return new URL(baseUrl).host;
  } catch {
    return '';
  }
};

/** The id of a model of the configuration file: the same at every start, and never its place in the list. */
const fileIdOf = (host, model) => createHash('sha256').update(`${host}\n${model}`).digest('hex').slice(0, 12);

const inRange = (value, setting) => {
  const [least, most] = MODEL_RANGES[setting];
  return Number.isSafeInteger(value) && value >= least && value <= most;
};

/** Whether a model's size is as it is kept: a number in its range, or null where its output is not limited (2026-12-28). */
const sizeSound = (value) => value === null || inRange(value, 'maxTokens');

/** A model as it is kept and given out: these fields and no other, so that nothing sent with it is ever kept. */
const copy = (entry) => ({
  id: entry.id,
  label: entry.label,
  apiStyle: entry.apiStyle,
  baseUrl: entry.baseUrl,
  model: entry.model,
  timeoutMs: entry.timeoutMs,
  maxTokens: entry.maxTokens ?? null,
  enabled: entry.enabled,
  purposes: { extract: entry.purposes.extract === true, ask: entry.purposes.ask === true },
});

/** Whether a model is whole as it is kept. Says nothing of what is wrong with it. */
const whole = (entry) =>
  isObject(entry) && typeof entry.id === 'string' && entry.id !== '' &&
  typeof entry.label === 'string' && [...entry.label].length <= MOST_LABEL &&
  STYLES.includes(entry.apiStyle) &&
  typeof entry.baseUrl === 'string' && entry.baseUrl.length <= MOST_ADDRESS && isSecureAddress(entry.baseUrl) &&
  typeof entry.model === 'string' && entry.model.trim() !== '' && entry.model === entry.model.trim() && [...entry.model].length <= MOST_MODEL && !/[\r\n\t]/u.test(entry.model) &&
  inRange(entry.timeoutMs, 'timeoutMs') && sizeSound(entry.maxTokens) &&
  typeof entry.enabled === 'boolean' &&
  isObject(entry.purposes) && PURPOSES.every((purpose) => typeof entry.purposes[purpose] === 'boolean') && PURPOSES.some((purpose) => entry.purposes[purpose]);

/**
 * What the page sends for one model, read strictly: a field that is not read here, or a value of the wrong kind or
 * out of its range, is an invalid request, and nothing of it is repeated. Whole (`add`): a model's own settings, the
 * size among them or not (2026-12-28: a model whose output is not limited says none), and maybe a key; in part
 * (`update`): any of those, the switch, the purposes, and a key to set or to clear. The size may be given as null, which
 * is to say that the model has none.
 */
function readInput(body, { whole: all }) {
  if (!isObject(body)) throw invalid();
  const allowed = all ? ['label', 'apiStyle', 'baseUrl', 'model', 'timeoutMs', 'maxTokens', 'apiKey'] : [...FIELDS, 'purposes', 'apiKey', 'clearKey'];
  if (Object.keys(body).some((name) => !allowed.includes(name))) throw invalid();
  const given = {};
  if (body.label !== undefined) {
    if (typeof body.label !== 'string' || [...body.label.trim()].length > MOST_LABEL) throw invalid();
    given.label = body.label.trim();
  }
  if (body.apiStyle !== undefined) {
    if (!STYLES.includes(body.apiStyle)) throw invalid();
    given.apiStyle = body.apiStyle;
  }
  if (body.baseUrl !== undefined) {
    if (typeof body.baseUrl !== 'string' || body.baseUrl.length > MOST_ADDRESS || !isSecureAddress(body.baseUrl)) throw invalid();
    given.baseUrl = body.baseUrl;
  }
  if (body.model !== undefined) {
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (model === '' || [...model].length > MOST_MODEL || /[\r\n\t]/u.test(model)) throw invalid();
    given.model = model;
  }
  if (body.timeoutMs !== undefined) {
    if (!inRange(body.timeoutMs, 'timeoutMs')) throw invalid();
    given.timeoutMs = body.timeoutMs;
  }
  if (body.maxTokens !== undefined) {
    if (!sizeSound(body.maxTokens)) throw invalid();
    given.maxTokens = body.maxTokens;
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw invalid();
    given.enabled = body.enabled;
  }
  if (body.purposes !== undefined) {
    const purposes = body.purposes;
    if (!isObject(purposes) || Object.keys(purposes).some((purpose) => !PURPOSES.includes(purpose))) throw invalid();
    given.purposes = {};
    for (const purpose of PURPOSES) {
      if (purposes[purpose] === undefined) continue;
      if (typeof purposes[purpose] !== 'boolean') throw invalid();
      given.purposes[purpose] = purposes[purpose];
    }
  }
  if (body.apiKey !== undefined && body.clearKey !== undefined) throw invalid();
  if (body.apiKey !== undefined) {
    // A key is one word of what can be seen. An invisible mark (copied off a page with the key) or a letter outside ASCII would be kept, and every call would then fail as if the model could not be reached.
    if (typeof body.apiKey !== 'string' || !/^[\x21-\x7e]+$/u.test(body.apiKey) || body.apiKey.length > MOST_KEY) throw invalid();
    given.apiKey = body.apiKey;
  }
  if (body.clearKey !== undefined) {
    if (body.clearKey !== true) throw invalid();
    given.clearKey = true;
  }
  if (!all && Object.keys(given).length === 0) throw invalid();
  return given;
}

/**
 * @param {{ db: import('node:sqlite').DatabaseSync, config: object, now?: () => number, secretsFile: string,
 *           lockFile?: (file: string) => void, fetch?: Function }} options
 *     `config.ai` as `loadConfig` gives it: the one model with its key, the models asked first, and the keys of every
 *     other address. `lockFile` restricts the file to the owner, as the start does.
 */
export function createModelStore({ db, config, secretsFile, lockFile, fetch }) {
  const fetchOf = () => fetch ?? globalThis.fetch;
  /** The keys of the addresses other than the one's, by host. What the secrets file said at the start, and what it said when it was last written. */
  const keys = new Map(config.ai?.apiKeys ?? []);
  /** The one key and the address it belongs to: the one model's, wherever the configuration says that model is asked. */
  const one = { host: hostOf(config.ai?.baseUrl), key: String(config.ai?.apiKey ?? '') };

  const keyOf = (host) => keys.get(host) ?? (host === one.host ? one.key : '');
  const hasKey = (entry) => keyOf(hostOf(entry.baseUrl)) !== '';

  /**
   * The list as the configuration file gives it: those asked first, as they are listed, and then the one model. It is
   * made as the page keeps it: the name without the room around it, and a label no longer than a label may be (the file
   * is held only to a name that is not nothing; as it came it would be refused by the first change made on the page, for
   * every change keeps the whole list whole, found in review on 2026-12-22).
   */
  const fromFile = (ai = {}) =>
    [...(Array.isArray(ai.askedFirst) ? ai.askedFirst : []), ai].map((entry) => {
      const model = String(entry.model).trim();
      return { id: fileIdOf(hostOf(entry.baseUrl), model), label: [...model].slice(0, MOST_LABEL).join(''), apiStyle: entry.apiStyle, baseUrl: entry.baseUrl, model, timeoutMs: entry.timeoutMs, maxTokens: entry.maxTokens ?? null, enabled: true, purposes: both() };
    });

  /** The list, and where it comes from. Reads nothing from anywhere but the database, and writes nothing. */
  const list = () => {
    const kept = db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTING)?.value ?? null;
    if (kept !== null) {
      let stored = null;
      try {
        stored = JSON.parse(kept);
      } catch {
        stored = null;
      }
      // A list that was stored and cannot be read is as good as none: the file's is read, and the next change writes over it.
      // So is one with an entry that is not whole as the page keeps a model (an id and nothing else, say): the workbench
      // writes whole entries only, so it was put there by hand; read as it stands it stopped the finding of to-dos for
      // good, and the page could change nothing (found in review on 2026-12-22).
      if (Array.isArray(stored) && stored.every((entry) => isObject(entry) && whole(entry))) return { source: 'page', models: stored.map(copy) };
    }
    return { source: 'file', models: fromFile(config.ai) };
  };

  /**
   * Puts the key of one host into the secrets file, or takes it out (`''`), and never anywhere else. The file is read
   * from the disk as it is now: one a script wrote while the workbench ran is not put back from what was read at the
   * start. One host keeps one slot. What is about to be written is held to what the start reads, so that a file the
   * workbench wrote can never keep it from starting. All of it is one synchronous stretch: two requests cannot
   * interleave here, and the slot another write left behind is not touched.
   */
  const setKey = (host, key) => {
    if (host === '') throw notWritten();
    const slot = `${secretsFile}.new`;
    // Why is said for the log alone: a slot that is there is another program's, or the workbench's own from a write that could not restrict the file (then it holds nothing).
    if (existsSync(slot)) throw notWritten(new Error(`the slot of the secrets file is already there (${statSync(slot).size} bytes)`));
    let secrets;
    try {
      secrets = readSecrets(secretsFile);
      checkSecrets(secrets);
    } catch (err) {
      throw notWritten(err);
    }
    const ai = isObject(secrets.ai) ? { ...secrets.ai } : {};
    const others = isObject(ai.apiKeys) ? { ...ai.apiKeys } : {};
    // Whatever else stands for this host comes out first, in whatever writing of it.
    for (const name of Object.keys(others)) if (name.toLowerCase() === host) delete others[name];
    if (host === one.host) {
      if (key === '') delete ai.apiKey;
      else ai.apiKey = key;
    } else if (key !== '') {
      others[host] = key;
    }
    if (Object.keys(others).length === 0) delete ai.apiKeys;
    else ai.apiKeys = others;
    const next = { ...secrets, ai };
    try {
      checkSecrets(next);
      writeSecret(secretsFile, next, lockFile);
    } catch (err) {
      throw notWritten(err);
    }
    // From now on the file is what is held: a key another program put in is found, one it took out is gone.
    keys.clear();
    for (const [name, value] of Object.entries(next.ai.apiKeys ?? {})) keys.set(name.toLowerCase(), String(value).trim());
    one.key = typeof next.ai.apiKey === 'string' ? next.ai.apiKey.trim() : '';
  };

  /** Whether the list is one that can be kept: whole models, no id twice, no model twice at one host, and not too many. */
  const checked = (models) => {
    if (!Array.isArray(models) || models.length === 0 || models.length > MOST_MODELS) throw invalid();
    const ids = new Set();
    const places = new Set();
    for (const entry of models) {
      if (!whole(entry) || ids.has(entry.id)) throw invalid();
      const place = `${hostOf(entry.baseUrl)}\n${entry.model}`;
      if (places.has(place)) throw new ModelRefusal(409, 'model exists');
      ids.add(entry.id);
      places.add(place);
    }
  };

  /**
   * Changes the list as one thing: what is stored is read, changed and written down with what is said of it, or none
   * of it is. A key is written before the list, and after everything that could be refused was: a key left by a list
   * that was not changed harms nothing, a list changed around a key that was not written would say there is one.
   * `work` gives `{ models, keys: [[host, key]], notes: [{ action, id, detail }] }`.
   */
  const change = (work, { audit } = {}) => {
    const plan = work(list().models);
    checked(plan.models);
    for (const [host, key] of plan.keys) setKey(host, key);
    return inTransaction(db, () => {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(SETTING, JSON.stringify(plan.models.map(copy)));
      for (const note of plan.notes) audit?.(note.action, note.id, note.detail);
      return plan.models.map(copy);
    });
  };

  const entryOf = (id) => {
    const found = list().models.find((entry) => entry.id === id);
    if (found === undefined) throw new ModelRefusal(404, 'not found');
    return found;
  };

  /** The secrets the workbench holds, long enough to be told from a word: the keys of the addresses, the one model's, and the mail password (it lies in the same file). */
  const heldKeys = (...more) => [...keys.values(), one.key, String(config.mail?.clientPassword ?? ''), ...more].filter((key) => key.length >= 8);

  /**
   * A key is never taken for the name or the label of a model. A key pasted where the name goes cannot be told from a
   * long model name by its looks; what can be told is whether it is a key the workbench holds or the key sent with the
   * same request, and that is refused. A key pasted into the name alone is kept as the name (a known limit).
   */
  const namesNoKey = (given) => {
    const held = heldKeys(given.apiKey ?? '');
    for (const name of [given.label, given.model]) {
      if (name !== undefined && held.some((key) => name.includes(key))) throw invalid();
    }
  };

  return {
    list,
    hasKey,
    /**
     * Whether a text holds a key the workbench holds, or the mail password (2026-12-22). For what the owner writes on
     * a page and the workbench keeps or sends on: a question of the asking page, a note to a summary, the format of a
     * summary. A key pasted there must not reach a model, a log, a list or a file. Only the workbench's own secrets
     * are found: another key pasted alone cannot be told from a long name (a known limit).
     */
    containsKey: (text) => heldKeys().some((key) => String(text ?? '').includes(key)),
    /** One model by its id, as it is kept; never with a key. */
    entry: (id) => copy(entryOf(id)),

    /**
     * The client of one model, for a call that is not the finding of to-dos (a model tested from the page): that
     * model alone, whether it is on or not, with the key of its own host and the wait and the size the caller gives
     * (the size of a call is a ceiling on the model's own, where the model has one).
     * @throws {ModelRefusal} 404 where there is no such model, 409 where it has no key
     */
    client(id, { timeoutMs, maxTokens, plain = false } = {}) {
      const entry = entryOf(id);
      const key = keyOf(hostOf(entry.baseUrl));
      if (key === '') throw new ModelRefusal(409, 'no key');
      return createLlm({ baseUrl: entry.baseUrl, apiKey: key, model: entry.model, apiStyle: entry.apiStyle, timeoutMs: timeoutMs ?? entry.timeoutMs, maxTokens: maxTokens ?? entry.maxTokens, plain, fetch: fetchOf() });
    },

    /** Adds a model at the end of the list, on and serving both purposes. */
    add(input, { audit } = {}) {
      const given = readInput(input, { whole: true });
      if (['apiStyle', 'baseUrl', 'model', 'timeoutMs'].some((name) => given[name] === undefined)) throw invalid();
      namesNoKey(given);
      const { apiKey, ...own } = given;
      return change((models) => {
        let id = '';
        for (let try_ = 0; id === '' || models.some((entry) => entry.id === id); try_ += 1) {
          if (try_ >= 5) throw invalid();
          id = randomBytes(6).toString('hex');
        }
        // A name left empty is the model's own name.
        const added = copy({ id, ...own, label: own.label === undefined || own.label === '' ? own.model : own.label, enabled: true, purposes: both() });
        // The audit says of an addition whether a key came with it, as it says of a change: nothing of the model.
        return { models: [...models, added], keys: apiKey === undefined ? [] : [[hostOf(added.baseUrl), apiKey]], notes: [{ action: 'ai.model.added', id, detail: apiKey === undefined ? '' : 'key' }] };
      }, { audit }).at(-1);
    },

    /** Changes only what it is given. A name left empty is not a change of the name. */
    update(id, patch, { audit } = {}) {
      const given = readInput(patch, { whole: false });
      namesNoKey(given);
      return change((models) => {
        const was = models.find((entry) => entry.id === id);
        if (was === undefined) throw new ModelRefusal(404, 'not found');
        const { apiKey, clearKey, purposes, ...rest } = given;
        const next = { ...was, ...rest, purposes: { ...was.purposes, ...(purposes ?? {}) } };
        if (models.some((entry) => entry !== was && hostOf(entry.baseUrl) === hostOf(next.baseUrl) && entry.model === next.model)) throw new ModelRefusal(409, 'model exists');
        const changed = [...FIELDS, 'purposes'].filter((name) => JSON.stringify(next[name]) !== JSON.stringify(was[name]));
        const key = clearKey === true ? '' : apiKey;
        const keys = key === undefined ? [] : [[hostOf(next.baseUrl), key]];
        const notes = [...changed, ...(key === undefined ? [] : ['key'])].length === 0 ? [] : [{ action: 'ai.model.changed', id, detail: [...changed, ...(key === undefined ? [] : ['key'])].join(',') }];
        const kept = models.slice();
        kept[models.indexOf(was)] = copy(next);
        return { models: kept, keys, notes };
      }, { audit }).find((entry) => entry.id === id);
    },

    /** Removes a model. The last one is not removed: without it the list would be nothing, and the file would be read again as if nothing had been chosen. */
    remove(id, { audit } = {}) {
      change((models) => {
        const kept = models.filter((entry) => entry.id !== id);
        if (kept.length === models.length) throw new ModelRefusal(404, 'not found');
        if (kept.length === 0) throw new ModelRefusal(409, 'last model');
        return { models: kept, keys: [], notes: [{ action: 'ai.model.removed', id, detail: '' }] };
      }, { audit });
    },

    /** Puts a model before another (`beforeId`), or at the end (`null`). */
    move(id, beforeId, { audit } = {}) {
      change((models) => {
        const moving = models.find((entry) => entry.id === id);
        if (moving === undefined || (beforeId !== null && !models.some((entry) => entry.id === beforeId)) || beforeId === id) throw new ModelRefusal(404, 'not found');
        const rest = models.filter((entry) => entry.id !== id);
        const at = beforeId === null ? rest.length : rest.findIndex((entry) => entry.id === beforeId);
        return { models: [...rest.slice(0, at), moving, ...rest.slice(at)], keys: [], notes: [{ action: 'ai.model.moved', id, detail: beforeId === null ? 'last' : `before ${beforeId}` }] };
      }, { audit });
    },

    /** The models that would be asked for a purpose, in their order: on, with a key of their own host, and serving that purpose. */
    steps(purpose, limits = {}) {
      return list().models
        .filter((entry) => entry.enabled && entry.purposes[purpose] === true && hasKey(entry))
        .map((entry) => {
          // A purpose that is not the finding is asked plain (2026-12-22): its answer has no `basis` to keep whole. What is
          // given for one call (`limits`: a ceiling on the wait and the size, a temperature, a signal) goes to that call.
          const llm = createLlm({ baseUrl: entry.baseUrl, apiKey: keyOf(hostOf(entry.baseUrl)), model: entry.model, apiStyle: entry.apiStyle, timeoutMs: entry.timeoutMs, maxTokens: entry.maxTokens, plain: purpose !== 'extract', fetch: fetchOf() });
          return { id: entry.id, model: entry.model, baseUrl: entry.baseUrl, ask: (input) => llm.ask({ ...input, ...limits }) };
        });
    },
  };
}
