import { createHash } from 'node:crypto';
import { sanitizeError } from '../../logging/log.js';
import { ModelRefusal } from '../../ai/models.js';
import { modelsView } from '../read/models.js';
import { MODEL_RANGES } from '../config.js';
import { NOTHING_ASKED } from './shared.js';

/**
 * The list of the models, as the system page keeps it (2026-12-21): read, a model added, changed, moved and removed,
 * one asked again at once, and one tested on its own. Whatever the page sends is held to the store of the list, which
 * says no more of what was wrong than "invalid request": a key can be pasted where an address goes, and what is
 * refused is never repeated, here or in the log. A key given from the page is written to the secrets file by the
 * store and is in no answer: the list says of a key only whether there is one.
 *
 * Each change is written to the audit table and to the file of the month, by the id of the model and the names of the
 * fields that changed, and is told to the streams of events, by that id and nothing else.
 */

const MOST_ID = 40;
const BY_ID = { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: MOST_ID } }, required: ['id'], additionalProperties: false };
const KEY = { type: 'string', minLength: 1, maxLength: 4096 };
/**
 * A model's own settings, as the page may send them; the store holds each to more than its kind. The size may be
 * left out, or sent as null: a model whose output is not limited (2026-12-28).
 */
const OWN = {
  label: { type: 'string', maxLength: 40 },
  apiStyle: { type: 'string', enum: ['anthropic', 'openai'] },
  baseUrl: { type: 'string', minLength: 1, maxLength: 2000 },
  model: { type: 'string', minLength: 1, maxLength: 120 },
  timeoutMs: { type: 'integer', minimum: MODEL_RANGES.timeoutMs[0], maximum: MODEL_RANGES.timeoutMs[1] },
  maxTokens: { type: ['integer', 'null'], minimum: MODEL_RANGES.maxTokens[0], maximum: MODEL_RANGES.maxTokens[1] },
};
const MADE = { type: 'object', properties: { ...OWN, apiKey: KEY }, required: ['apiStyle', 'baseUrl', 'model', 'timeoutMs'], additionalProperties: false };
const CHANGED = {
  type: 'object',
  properties: {
    ...OWN,
    enabled: { type: 'boolean' },
    purposes: { type: 'object', properties: { extract: { type: 'boolean' }, ask: { type: 'boolean' } }, additionalProperties: false },
    apiKey: KEY,
    clearKey: { type: 'boolean', enum: [true] },
  },
  minProperties: 1,
  additionalProperties: false,
};
/** Where a model goes: before the one named, or (`null`) at the end. */
const MOVED = { type: 'object', properties: { beforeId: { type: ['string', 'null'], minLength: 1, maxLength: MOST_ID } }, required: ['beforeId'], additionalProperties: false };

/**
 * What a model tested from the page is asked: a fixed sentence, and nothing of the recipient, of the owner's job or of
 * any message. It waits no longer than this, may answer no more than that, and what it answers is shown cut to this.
 */
const PROBE = Object.freeze({ system: '这是一次连通测试。', user: '请只回答两个字：收到' });
const PROBE_TIMEOUT_MS = 15000;
const PROBE_MAX_TOKENS = 64;
const PROBE_SHOWN = 20;
/** The call of a test is written down like any call, as one of its own kind; it says what was asked, as that column does for every call. */
const PROBE_HASH = createHash('sha256').update(`${PROBE.system}\n${PROBE.user}`).digest('hex');

const PLACES = [
  ['get', '/api/system/models'],
  ['post', '/api/system/models'],
  ['patch', '/api/system/models/:id'],
  ['delete', '/api/system/models/:id'],
  ['post', '/api/system/models/:id/move'],
  ['post', '/api/system/models/:id/test'],
  ['post', '/api/system/models/:id/resume'],
];

export function modelRoutes(app, { db, now, logger, hub, models, audit }) {
  // A workbench started without the list of the models has nothing at these addresses.
  if (models === undefined || models.store === undefined || models.chain === undefined) {
    for (const [method, url] of PLACES) app[method](url, async (req, reply) => reply.code(503).send({ error: 'models unavailable' }));
    return;
  }
  const { store, chain } = models;

  const view = () => modelsView(db, { store, chain, now: now() });
  const ids = () => store.list().models.map((one) => one.id);
  /** A change is told to the streams of events by the id of the model and nothing else; what was remembered of that model is of the model it was. */
  const told = (what, id) => {
    chain.forget(id);
    hub.publish('ai.models', { what, id });
  };
  const saidOf = (req) => (action, id, detail) => audit(req, action, detail, id);
  /** What the store refused is answered by its status and its code. What went wrong with the secrets file is said in the log, without the key. */
  const refuse = (reply, err) => {
    if (!(err instanceof ModelRefusal)) throw err;
    if (err.status === 500) logger.warn('a key given from the page could not be written to the secrets file', { error: sanitizeError(err.cause ?? err) });
    return reply.code(err.status).send({ error: err.code });
  };

  app.get('/api/system/models', async () => view());

  app.post('/api/system/models', { schema: { body: MADE } }, async (req, reply) => {
    try {
      const added = store.add(req.body, { audit: saidOf(req) });
      told('added', added.id);
      return reply.code(201).send({ model: view().models.find((one) => one.id === added.id) });
    } catch (err) {
      return refuse(reply, err);
    }
  });

  app.patch('/api/system/models/:id', { schema: { params: BY_ID, body: CHANGED } }, async (req, reply) => {
    try {
      store.update(req.params.id, req.body, { audit: saidOf(req) });
      told('changed', req.params.id);
      return { model: view().models.find((one) => one.id === req.params.id) };
    } catch (err) {
      return refuse(reply, err);
    }
  });

  app.post('/api/system/models/:id/move', { schema: { params: BY_ID, body: MOVED } }, async (req, reply) => {
    try {
      store.move(req.params.id, req.body.beforeId, { audit: saidOf(req) });
      told('moved', req.params.id);
      return { models: ids() };
    } catch (err) {
      return refuse(reply, err);
    }
  });

  app.delete('/api/system/models/:id', { schema: { params: BY_ID, body: NOTHING_ASKED } }, async (req, reply) => {
    try {
      store.remove(req.params.id, { audit: saidOf(req) });
      told('removed', req.params.id);
      return { models: ids() };
    } catch (err) {
      return refuse(reply, err);
    }
  });

  // Asking a model again now changes nothing of the list: it is not audited, only told.
  app.post('/api/system/models/:id/resume', { schema: { params: BY_ID, body: NOTHING_ASKED } }, async (req, reply) => {
    try {
      store.entry(req.params.id);
      chain.resume(req.params.id);
      hub.publish('ai.models', { what: 'state', id: req.params.id });
      return { model: view().models.find((one) => one.id === req.params.id) };
    } catch (err) {
      return refuse(reply, err);
    }
  });

  /**
   * Testing a model asks it alone, on or off. A test it answers asks it again in the finding at once; a test it fails
   * changes nothing there (a test is for the owner's eye, and must not make a model rest). Either way it is one line
   * of its own kind, that counts nowhere but on the page.
   */
  app.post('/api/system/models/:id/test', { schema: { params: BY_ID, body: NOTHING_ASKED } }, async (req, reply) => {
    const id = req.params.id;
    let entry;
    let client;
    try {
      entry = store.entry(id);
      client = store.client(id, { timeoutMs: PROBE_TIMEOUT_MS, maxTokens: PROBE_MAX_TOKENS, plain: true });
    } catch (err) {
      return refuse(reply, err);
    }
    const at = now();
    const put = db.prepare("INSERT INTO ai_jobs (kind, status, model, input_hash, items, input_tokens, output_tokens, took_ms, error, at, model_id) VALUES ('probe', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)");
    let outcome;
    try {
      const answer = await client.ask(PROBE);
      chain.resume(id);
      outcome = { ok: true, tookMs: answer.tookMs, said: [...answer.text.trim()].slice(0, PROBE_SHOWN).join('') };
      // The line names the model as the list has it: what the provider calls it is the provider's, and is not kept here.
      put.run('ok', entry.model, PROBE_HASH, answer.inputTokens, answer.outputTokens, answer.tookMs, '', at, id);
    } catch (err) {
      const kind = String(err?.kind ?? err?.name ?? 'error').slice(0, 40);
      outcome = { ok: false, tookMs: Math.max(0, now() - at), kind, status: Number(err?.status ?? 0) };
      put.run('error', entry.model, PROBE_HASH, 0, 0, outcome.tookMs, kind, at, id);
    }
    hub.publish('ai.models', { what: 'state', id });
    return outcome;
  });
}
