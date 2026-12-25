/**
 * What the system page shows of the models it may ask (2026-12-21): the list, and of each model whether it has a key,
 * whether it rests, what it answered today and how often it was passed over. A key is never among it, only whether
 * there is one. A call is matched to a model of the list by the id written with it; a call from before those were
 * written is matched by the name the provider gave.
 *
 * Since 2026-12-22 two purposes ask the models, the finding of to-dos and the asking page, and the page tells them
 * apart: what each answered today and what each spent, and a rest that is the asking's alone. When a model last
 * answered and when it was last passed over are said of either purpose alike.
 */

const openQuestion = (modelId, model) => "(model_id = ? OR (model_id = '' AND model = ?))";

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ store: object, chain: object, now?: number }} options `now` is the time the page is read at, as a number
 */
export function modelsView(db, { store, chain, now = Date.now() }) {
  const { source, models } = store.list();
  // What is remembered of the models the finding and the asking ask: the page watches that chain, and a rest is told apart by its purpose.
  const memory = chain.state();
  const restingOf = (purpose) => new Map(memory.filter((one) => one.purpose === purpose).map((one) => [one.id, one]));
  const resting = restingOf('extract');
  const asking = restingOf('ask');
  const dayStart = new Date(now).setHours(0, 0, 0, 0);
  // What the calls of a purpose answered today, and what they spent. A call the chain passed over is no answer: it has
  // its line, and what it spent is counted by the asking page, which has an allowance of its own.
  const answeredOn = db.prepare(`SELECT count(*) AS calls, COALESCE(sum(input_tokens + output_tokens), 0) AS tokens FROM ai_jobs WHERE at >= ? AND kind = ? AND status = 'ok' AND ${openQuestion()}`);
  // The last answer is of either purpose: the page says of a model when it last answered at all. (A test of the model is no answer.)
  const lastOk = db.prepare(`SELECT max(at) AS at FROM ai_jobs WHERE kind IN ('extract', 'ask') AND status = 'ok' AND ${openQuestion()}`);
  // What was passed over is counted for both purposes alike: the page says how often a model was of no use.
  const passed = db.prepare("SELECT count(*) AS calls FROM ai_passes WHERE at >= ? AND purpose IN ('extract', 'ask') AND model_id = ?");
  const lastFailureOf = db.prepare('SELECT at, kind, status FROM ai_passes WHERE purpose = ? AND model_id = ? ORDER BY id DESC LIMIT 1');
  /** The latest of the failures of both purposes; null where there was none. */
  const latest = (...rows) => rows.filter((row) => row !== undefined).sort((one, other) => Number(other.at) - Number(one.at))[0] ?? null;
  return {
    source,
    models: models.map((entry) => {
      const hasKey = store.hasKey(entry);
      const kept = resting.get(entry.id);
      const restingUntil = kept !== undefined && kept.restingUntil > now ? kept.restingUntil : null;
      const today = answeredOn.get(dayStart, 'extract', entry.id, entry.model);
      const ofAsking = answeredOn.get(dayStart, 'ask', entry.id, entry.model);
      const askKept = asking.get(entry.id);
      const askFailed = lastFailureOf.get('ask', entry.id);
      const failed = latest(lastFailureOf.get('extract', entry.id), askFailed);
      return {
        ...entry,
        hasKey,
        state: !entry.enabled ? 'off' : !hasKey ? 'no key' : restingUntil !== null ? 'resting' : 'ready',
        restingUntil,
        today: {
          answered: Number(today.calls),
          asked: Number(ofAsking.calls),
          tokens: Number(today.tokens),
          askedTokens: Number(ofAsking.tokens),
          passed: Number(passed.get(dayStart, entry.id).calls),
        },
        lastOkAt: lastOk.get(entry.id, entry.model).at ?? null,
        lastFailure: failed === null ? null : { at: failed.at, kind: failed.kind, status: failed.status },
        // The asking page has a rest of its own: the same model may be asked for the finding and left alone for questions.
        askRestingUntil: askKept !== undefined && askKept.restingUntil > now ? askKept.restingUntil : null,
        askLastFailure: askFailed === undefined ? null : { at: askFailed.at, kind: askFailed.kind, status: askFailed.status },
      };
    }),
  };
}
