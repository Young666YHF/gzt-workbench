import { momentOf, realDay, SPANS } from '../../ask/plan.js';
import { ASK_RANGES, AskRefusal, MOST_FORMAT_CHARACTERS, MOST_NOTE_CHARACTERS, MOST_QUESTION_CHARACTERS, createAskStore } from '../../ask/store.js';
import { askOverview, askThread, turnView } from '../read/ask.js';
import { ID, NOTHING_ASKED, byId, invalid, notFound } from './shared.js';

/**
 * The asking page over the API (2026-12-22): the overview, a question with its turns, a question begun, a turn added,
 * a question removed, and the settings of the page.
 *
 * A turn is only kept here and answered in the background (`src/ask/engine.js`): what comes back says that it was
 * kept. Whatever the page sends is held to its shape before anything is kept, and is answered by "invalid request"
 * alone: a key can be pasted into a question, and what is refused is never repeated, here or in the log. A key the
 * workbench holds is refused wherever the owner writes text that is kept or sent on.
 *
 * Each removal and each change of the settings is written to the audit table and to the file of the month, by the
 * number of the question and the names of the settings, in the same transaction as the change itself.
 */

const DAY = 86_400_000;
const CHANNELS = ['all', 'wecom', 'mail', 'qmx'];
/** The most days a time of a summary holds. */
const MOST_DAYS = 62;

const DAY_TEXT = { type: 'string', minLength: 10, maxLength: 10 };
/** What a turn is asked with. Its own kind decides which of the rest must be there; that is read in `scopeOf`. */
const REQUEST = {
  type: 'object',
  properties: { kind: { type: 'string', enum: ['lookup', 'summary'] }, channel: { type: 'string' }, span: { type: 'string' }, since: DAY_TEXT, until: DAY_TEXT, retryOf: ID },
  required: ['kind'],
  additionalProperties: false,
};
const QUESTION = { type: 'string', maxLength: MOST_QUESTION_CHARACTERS };
const BEGUN = { type: 'object', properties: { request: REQUEST, question: QUESTION }, required: ['request', 'question'], additionalProperties: false };
const ADDED = { type: 'object', properties: { request: REQUEST, question: QUESTION, retryOf: ID }, required: ['request', 'question'], additionalProperties: false };
const SETTINGS = {
  type: 'object',
  properties: {
    dailyAsks: { type: 'integer', minimum: ASK_RANGES.dailyAsks[0], maximum: ASK_RANGES.dailyAsks[1] },
    dailyTokens: { type: 'integer', minimum: ASK_RANGES.dailyTokens[0], maximum: ASK_RANGES.dailyTokens[1] },
    format: { type: 'string', maxLength: MOST_FORMAT_CHARACTERS },
  },
  minProperties: 1,
  additionalProperties: false,
};
const OLDER = { type: 'object', properties: { before: ID }, additionalProperties: false };

const PLACES = [
  ['get', '/api/ask'],
  ['get', '/api/ask/threads/:id'],
  ['post', '/api/ask/threads'],
  ['post', '/api/ask/threads/:id/turns'],
  ['delete', '/api/ask/threads/:id'],
  ['patch', '/api/ask/settings'],
];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string';
const isWhole = (value) => typeof value === 'number' && Number.isSafeInteger(value);
const retryOf = (request) => (request.retryOf === undefined ? {} : { retryOf: request.retryOf });

/** How many days a time holds, the first and the last in. */
const daysOf = (since, until) => Math.round((momentOf(until) - momentOf(since)) / DAY) + 1;

/**
 * What a turn is asked with, read by its kind. `of` is the kind of the thread the turn is added to; undefined where the
 * turn begins a thread of its own.
 * @param {unknown} request
 * @param {string} [of]
 * @returns {object | null} null where it is not whole
 */
function scopeOf(request, of) {
  if (!isObject(request)) return null;
  const names = Object.keys(request).filter((name) => name !== 'retryOf');
  if (request.kind === 'lookup') {
    if (names.some((name) => !['kind', 'channel', 'span'].includes(name)) || !CHANNELS.includes(request.channel) || !SPANS.includes(request.span)) return null;
    return { kind: 'lookup', channel: request.channel, span: request.span, ...retryOf(request) };
  }
  if (request.kind === 'summary') {
    if (names.some((name) => !['kind', 'since', 'until'].includes(name))) return null;
    // No time of its own: a revision of the summary of a thread of summaries.
    if (request.since === undefined && request.until === undefined) return of === 'summary' ? { kind: 'summary', ...retryOf(request) } : null;
    const since = realDay(request.since);
    const until = realDay(request.until);
    if (since === null || until === null || since > until || daysOf(since, until) > MOST_DAYS) return null;
    return { kind: 'summary', since, until, ...retryOf(request) };
  }
  return null;
}

/** Whether the question is one its kind takes: a lookup says something (not spaces alone), in five hundred characters at the most; a note to a summary two hundred; what a revision asks five hundred. */
const questionTaken = (question, scope) => {
  const size = [...question].length;
  // Spaces alone are nothing said (2026-12-23, found in review: the page cannot send them, a request made by hand could).
  if (scope.kind === 'lookup') return question.trim() !== '' && size >= 1 && size <= MOST_QUESTION_CHARACTERS;
  return size <= (scope.since === undefined ? MOST_QUESTION_CHARACTERS : MOST_NOTE_CHARACTERS);
};

export function askRoutes(app, ctx) {
  const { db, audit, models } = ctx;
  const engine = ctx.asking;
  // A workbench started without the engine of the asking page has nothing at these addresses.
  if (engine === undefined) {
    for (const [method, url] of PLACES) app[method](url, async (req, reply) => reply.code(503).send({ error: 'asking unavailable' }));
    return;
  }
  const store = createAskStore(db);
  /** Whether the text holds a key the workbench holds, or the mail password. */
  const holdsSecret = (text) => typeof models?.store?.containsKey === 'function' && models.store.containsKey(text) === true;
  /** What the engine refused is answered by its status and its code. */
  const refuse = (reply, err) => {
    if (!(err instanceof AskRefusal)) throw err;
    return reply.code(err.status).send({ error: err.code });
  };
  const saidOf = (req) => (action, target, detail) => audit(req, action, detail, target);
  /** A turn as the page shows it the moment it is kept. */
  const kept = (turn) => turnView(turn, { ahead: engine.aheadOf(turn.id) });

  // The validator makes a number into a string where a string is wanted, as it does for the values of an address. In a
  // JSON body that is not a spelling but a mistake, and in what a turn is asked with it would turn a list into a word:
  // the kinds are held here, before the validator gets to them.
  app.addHook('preValidation', async (req, reply) => {
    const body = req.body;
    if (!isObject(body)) return undefined;
    if ((body.question !== undefined && !isText(body.question)) || (body.retryOf !== undefined && !isWhole(body.retryOf))) return invalid(reply);
    if (isObject(body.request)) {
      if (['kind', 'channel', 'span', 'since', 'until'].some((name) => body.request[name] !== undefined && !isText(body.request[name]))) return invalid(reply);
      if (body.request.retryOf !== undefined && !isWhole(body.request.retryOf)) return invalid(reply);
    }
    return undefined;
  });

  app.get('/api/ask', { schema: { querystring: OLDER } }, async (req) => askOverview(db, { store, engine, before: req.query.before }));

  app.get('/api/ask/threads/:id', { schema: { params: byId } }, async (req, reply) => askThread(db, { store, engine, id: req.params.id }) ?? notFound(reply));

  app.post('/api/ask/threads', { schema: { body: BEGUN } }, async (req, reply) => {
    const scope = scopeOf(req.body.request);
    if (scope === null || !questionTaken(req.body.question, scope) || holdsSecret(req.body.question)) return invalid(reply);
    try {
      const made = engine.ask({ threadId: null, question: req.body.question, request: scope });
      return reply.code(202).send({ thread: made.thread, turn: kept(made.turn) });
    } catch (err) {
      return refuse(reply, err);
    }
  });

  app.post('/api/ask/threads/:id/turns', { schema: { params: byId, body: ADDED } }, async (req, reply) => {
    const thread = store.thread(req.params.id);
    if (thread === undefined) return notFound(reply);
    // A turn is of the kind of its thread: what is asked for in another kind begins a thread of its own.
    const scope = scopeOf(req.body.request, thread.kind);
    if (scope === null || scope.kind !== thread.kind || !questionTaken(req.body.question, scope) || holdsSecret(req.body.question)) return invalid(reply);
    try {
      const made = engine.ask({ threadId: thread.id, question: req.body.question, request: scope });
      return reply.code(202).send({ turn: kept(made.turn) });
    } catch (err) {
      return refuse(reply, err);
    }
  });

  app.delete('/api/ask/threads/:id', { schema: { params: byId, body: NOTHING_ASKED } }, async (req, reply) => {
    if (store.thread(req.params.id) === undefined) return notFound(reply);
    try {
      engine.remove(req.params.id, { audit: saidOf(req) });
      return {};
    } catch (err) {
      return refuse(reply, err);
    }
  });

  app.patch('/api/ask/settings', { schema: { body: SETTINGS } }, async (req, reply) => {
    if (req.body.format !== undefined && holdsSecret(req.body.format)) return invalid(reply);
    try {
      return { settings: store.setSettings(req.body, { audit: saidOf(req) }) };
    } catch (err) {
      return refuse(reply, err);
    }
  });
}
