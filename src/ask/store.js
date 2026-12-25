import { inTransaction } from '../sync/store.js';
import { DEFAULT_FORMAT } from './summary.js';

/**
 * What the asking page keeps of what was asked (2026-12-22): the settings of the page in `settings`, a question and its
 * turns in the two tables of the eleventh migration, and today's count.
 *
 * A turn keeps the sources it cites as numbers alone. What a message said is never copied into it: the messages are
 * read again, and looked at again by the rule of what may be sent, before they go anywhere (the engine does that).
 * Nothing here speaks to a model, and nothing of what the page sends is ever repeated in a refusal.
 */

export const DEFAULT_ASK_SETTINGS = Object.freeze({ dailyAsks: 50, dailyTokens: 500_000, format: DEFAULT_FORMAT });
/** What a setting may be: the least and the most. */
export const ASK_RANGES = Object.freeze({ dailyAsks: Object.freeze([1, 200]), dailyTokens: Object.freeze([50_000, 2_000_000]) });
export const MOST_FORMAT_CHARACTERS = 500;
/** The questions the history holds at the most, at a time. */
export const MOST_THREADS = 100;
/** The turns one question holds at the most. */
export const MOST_TURNS = 30;
export const MOST_QUESTION_CHARACTERS = 500;
export const MOST_NOTE_CHARACTERS = 200;

const SETTING = 'ask.settings';
const SETTINGS = ['dailyAsks', 'dailyTokens', 'format'];
/** Marks a format may not hold: a format is text over lines, and anything else in it would only be by accident. */
const NOT_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\t]/u;

/** A request the page made that is not made: answered by its status and its code, and by nothing of what was sent. */
export class AskRefusal extends Error {
  constructor(status, code, options) {
    super(code, options);
    this.name = 'AskRefusal';
    this.status = status;
    this.code = code;
  }
}
const invalid = () => new AskRefusal(400, 'invalid request');

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const inRange = (value, setting) => {
  const [least, most] = ASK_RANGES[setting];
  return Number.isSafeInteger(value) && value >= least && value <= most;
};
/** Whether a text may be the format of a summary: something in it, no longer than a format may be, and no mark but its line ends. */
const formatSound = (format) => typeof format === 'string' && format.trim() !== '' && [...format].length <= MOST_FORMAT_CHARACTERS && !NOT_TEXT.test(format);

/**
 * What the page sends for the settings, read strictly: a field that is not read here, a value of the wrong kind or
 * out of its range, or nothing at all, is an invalid request.
 * @param {unknown} body
 * @returns {Partial<{ dailyAsks: number, dailyTokens: number, format: string }>}
 */
function readPatch(body) {
  if (!isObject(body)) throw invalid();
  if (Object.keys(body).some((name) => !SETTINGS.includes(name))) throw invalid();
  const given = {};
  for (const setting of ['dailyAsks', 'dailyTokens']) {
    if (body[setting] === undefined) continue;
    if (!inRange(body[setting], setting)) throw invalid();
    given[setting] = body[setting];
  }
  if (body.format !== undefined) {
    if (!formatSound(body.format)) throw invalid();
    // As a box of the page writes it, whatever its line ends are.
    given.format = body.format.trim().replace(/\r\n?/gu, '\n');
  }
  if (Object.keys(given).length === 0) throw invalid();
  return given;
}

/** What a row keeps as JSON, read back; nothing where there is nothing or it cannot be read. */
const readJson = (text) => {
  if (text === '' || text === null || text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const THREAD_COLUMNS = 'id, kind, title, created_at AS createdAt, updated_at AS updatedAt';
/** A turn's columns; `of` names the table they are of, where two are read together. */
const turnColumns = (of = '') =>
  `${of}id, ${of}thread_id AS threadId, ${of}at, ${of}question, ${of}request, ${of}status, ${of}answer, ${of}model_id AS modelId, ${of}model, ${of}sources, ${of}searched, ${of}error, ${of}input_tokens AS inputTokens, ${of}output_tokens AS outputTokens, ${of}took_ms AS tookMs`;
const TURN_COLUMNS = turnColumns();
/** The fields of a turn a change may name, and the column each is kept in. `request` and `sources` are kept as JSON. */
const TURN_FIELDS = Object.freeze({
  status: 'status',
  answer: 'answer',
  request: 'request',
  modelId: 'model_id',
  model: 'model',
  sources: 'sources',
  searched: 'searched',
  error: 'error',
  inputTokens: 'input_tokens',
  outputTokens: 'output_tokens',
  tookMs: 'took_ms',
});
const KEPT_AS_JSON = new Set(['request', 'sources']);
const threadOf = (row) => ({ ...row, id: Number(row.id), createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt) });
const turnOf = (row) => ({
  ...row,
  id: Number(row.id),
  threadId: Number(row.threadId),
  at: Number(row.at),
  request: readJson(row.request),
  sources: readJson(row.sources),
  searched: Number(row.searched),
  inputTokens: Number(row.inputTokens),
  outputTokens: Number(row.outputTokens),
  tookMs: Number(row.tookMs),
});

/**
 * @param {import('node:sqlite').DatabaseSync} db a database that has the eleventh migration
 */
export function createAskStore(db) {
  /** The settings as they are kept. A row that cannot be read, or that has one of the three missing or out of its range, is as good as none. */
  const settings = () => {
    const kept = db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTING)?.value ?? null;
    let stored = null;
    try {
      stored = JSON.parse(kept);
    } catch {
      stored = null;
    }
    if (isObject(stored) && SETTINGS.every((name) => (name === 'format' ? formatSound(stored.format) : inRange(stored[name], name)))) {
      return { dailyAsks: stored.dailyAsks, dailyTokens: stored.dailyTokens, format: stored.format };
    }
    return { ...DEFAULT_ASK_SETTINGS };
  };

  /**
   * Changes the settings as one thing: what is stored is read, changed and written down with what is said of it, or
   * none of it is. The audit says which of the settings were changed, and never what they are.
   * @param {unknown} patch
   * @param {{ audit?: (action: string, target: string, detail: string) => void }} [options]
   * @returns {{ dailyAsks: number, dailyTokens: number, format: string }}
   */
  const setSettings = (patch, { audit } = {}) => {
    const given = readPatch(patch);
    const next = { ...settings(), ...given };
    return inTransaction(db, () => {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(SETTING, JSON.stringify(next));
      audit?.('ask.settings', '', Object.keys(given).join(' '));
      return next;
    });
  };

  /** A question. Its time is the time it was made, and moves to the time of its last turn. */
  const makeThread = ({ kind, title, now }) =>
    Number(db.prepare('INSERT INTO ask_threads (kind, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(kind, String(title ?? ''), now, now).lastInsertRowid);

  /**
   * A turn of a question, waiting to be answered; it moves its question to the top of the history.
   * @param {number} threadId
   * @param {{ question: string, request: object, now: number }} turn `request` is kept as JSON: what the turn was asked with
   * @returns {number} the turn's id
   */
  const addTurn = (threadId, { question, request, now }) => {
    const id = Number(db.prepare("INSERT INTO ask_turns (thread_id, at, question, request, status) VALUES (?, ?, ?, ?, 'waiting')").run(threadId, now, question, JSON.stringify(request ?? null)).lastInsertRowid);
    db.prepare('UPDATE ask_threads SET updated_at = ? WHERE id = ?').run(now, threadId);
    return id;
  };

  /**
   * Changes only what it is given of a turn. A field a turn does not keep is a fault of the program, and is said so.
   * @param {number} id
   * @param {Partial<Record<keyof typeof TURN_FIELDS, unknown>>} fields
   */
  const updateTurn = (id, fields) => {
    const names = Object.keys(fields);
    if (names.length === 0 || names.some((name) => TURN_FIELDS[name] === undefined)) throw new TypeError('a turn is changed by its own fields only');
    const values = names.map((name) => (KEPT_AS_JSON.has(name) ? JSON.stringify(fields[name]) : fields[name]));
    db.prepare(`UPDATE ask_turns SET ${names.map((name) => `${TURN_FIELDS[name]} = ?`).join(', ')} WHERE id = ?`).run(...values, id);
  };

  const turn = (id) => {
    const row = db.prepare(`SELECT ${TURN_COLUMNS} FROM ask_turns WHERE id = ?`).get(id);
    return row === undefined ? undefined : turnOf(row);
  };
  const thread = (id) => {
    const row = db.prepare(`SELECT ${THREAD_COLUMNS} FROM ask_threads WHERE id = ?`).get(id);
    return row === undefined ? undefined : threadOf(row);
  };
  const turnsOf = (threadId) => db.prepare(`SELECT ${TURN_COLUMNS} FROM ask_turns WHERE thread_id = ? ORDER BY id`).all(threadId).map(turnOf);

  /**
   * The history: the questions by the time of their last turn, the newest first, each with how many turns it holds
   * and how its last one stands.
   * @param {{ before?: number, limit?: number }} [options] `before` a question's id: those that come after it in the
   *   list (the older ones); `limit` at the most `MOST_THREADS`
   */
  const history = ({ before, limit = MOST_THREADS } = {}) => {
    const most = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, MOST_THREADS) : MOST_THREADS;
    const columns = `${THREAD_COLUMNS},
      (SELECT count(*) FROM ask_turns t WHERE t.thread_id = h.id) AS turns,
      (SELECT t.status FROM ask_turns t WHERE t.thread_id = h.id ORDER BY t.id DESC LIMIT 1) AS lastStatus`;
    const order = 'ORDER BY h.updated_at DESC, h.id DESC LIMIT ?';
    const rows =
      before === undefined
        ? db.prepare(`SELECT ${columns} FROM ask_threads h ${order}`).all(most)
        : // Two that were last written to at the same moment are told apart by their number, so that one page ends where the next begins.
          db.prepare(`SELECT ${columns} FROM ask_threads h WHERE (h.updated_at, h.id) < (SELECT updated_at, id FROM ask_threads WHERE id = ?) ${order}`).all(before, most);
    return rows.map((row) => ({ ...threadOf(row), turns: Number(row.turns), lastStatus: row.lastStatus ?? '' }));
  };

  /**
   * Removes a question with all its turns, and says of it; says how many turns went. What cannot be said of is not
   * removed either: both are one transaction. A question that is not there is not said of.
   * @param {number} id
   * @param {{ audit?: (action: string, target: string, detail: string) => void }} [options]
   */
  const removeThread = (id, { audit } = {}) =>
    inTransaction(db, () => {
      const { changes } = db.prepare('DELETE FROM ask_turns WHERE thread_id = ?').run(id);
      const gone = db.prepare('DELETE FROM ask_threads WHERE id = ?').run(id).changes;
      if (Number(gone) === 1) audit?.('ask.thread.removed', String(id), String(changes));
      return Number(changes);
    });

  /** The turns that were not answered yet: waiting and being answered. */
  const unfinished = () => db.prepare(`SELECT ${TURN_COLUMNS} FROM ask_turns WHERE status IN ('waiting', 'working') ORDER BY id`).all().map(turnOf);
  /** Writes every turn not answered yet as failed, where the workbench stopped before it was; says how many. Each keeps when it was asked. */
  const failUnfinished = ({ error }) => Number(db.prepare("UPDATE ask_turns SET status = 'failed', error = ? WHERE status IN ('waiting', 'working')").run(error).changes);
  /** The last turn of a question that was answered (the draft a revision is written from). */
  const lastDone = (threadId, kind) => {
    const row = db.prepare(`SELECT ${turnColumns('t.')} FROM ask_turns t JOIN ask_threads h ON h.id = t.thread_id WHERE t.thread_id = ? AND h.kind = ? AND t.status = 'done' ORDER BY t.id DESC LIMIT 1`).get(threadId, kind);
    return row === undefined ? undefined : turnOf(row);
  };

  /** How many turns were asked since the day began, the failed ones left out (they may be asked again). */
  const askedToday = (dayStart) => Number(db.prepare("SELECT count(*) AS n FROM ask_turns WHERE at >= ? AND status != 'failed'").get(dayStart).n);
  /** What the asking used of a model since the day began: every call, answered or not. */
  const tokensToday = (dayStart) => Number(db.prepare("SELECT coalesce(sum(input_tokens + output_tokens), 0) AS n FROM ai_jobs WHERE kind = 'ask' AND at >= ?").get(dayStart).n);

  return { settings, setSettings, makeThread, addTurn, updateTurn, turn, thread, turnsOf, history, removeThread, unfinished, failUnfinished, lastDone, askedToday, tokensToday };
}
