/**
 * The models the workbench asks, in the order the owner wants them asked (the list is the page's, and each model serves
 * the purposes it is said to serve). Whoever asks is given
 * one `ask`: it asks once and reads one answer, and does not know how many models were tried before it.
 *
 * The first model that answers usefully is heard, with its own answer. One that is not the last is passed over the
 * moment it is of no use: its call fails for any reason (unreachable, too slow, refused with any status, sent
 * elsewhere by a redirect, an answer that cannot be read), or its answer is not about what was asked (the caller's
 * `check` says so). It is then left alone for a while, and what hears of it is told once for each failure.
 * The last model is never judged and never let to rest: its answer and its failure reach the caller exactly as they
 * are, with the model of the list named on the failure.
 *
 * How long a passed-over model is left alone grows with each failure in a row: ten minutes, then twice as long each
 * time. A model that never answered is asked again sooner (an hour at the most) than one that answered and was of no
 * use (six hours at the most): the first costs nothing but the wait, the second costs tokens out of the day's
 * allowance. One answer clears the count.
 *
 * What is remembered is kept in memory, by the clock the workbench is given: a fresh process asks every model again.
 */
const MINUTE = 60 * 1000;

export const REST_BASE_MS = 10 * MINUTE;
export const REST_UNREACHED_MS = 60 * MINUTE;
export const REST_USELESS_MS = 6 * 60 * MINUTE;

/** The failures that cost tokens: the model answered, and the answer was of no use. */
const SPENT = new Set(['shape', 'unreadable']);

/**
 * @typedef {{ id: string, model: string, baseUrl: string,
 *             ask(input: { system: string, user: string }): Promise<{ text: string, inputTokens: number, outputTokens: number, tookMs: number, model: string }> }} ModelStep
 */

/**
 * @param {{ steps: (purpose: string) => ModelStep[], now?: () => number, onPassed?: (note: object) => void, onHeard?: (id: string) => void }} options
 *     `steps(purpose)` gives the models to ask for that purpose, in their order, the last being heard whatever it
 *     answers. `onPassed` hears of each failure of a model that is not the last: `{ purpose, modelId, model, kind,
 *     status, tookMs, restingUntil }`, with the kind of the failure or "unreadable", and never a key, a header, a
 *     body or the words of an error. `onHeard` is told the id of the model that answered. Neither may change what
 *     becomes of the question.
 *
 * What is given for one call (2026-12-22) reaches every step as it was given: `limits` (`timeoutMs`, `maxTokens` as
 * ceilings on the model's own, `temperature`) and a `signal` that gives the call up. A call that answered and was passed
 * over spent its tokens all the same: it is handed back with the answer in `passed`, by the model and by what it spent.
 * A call that failed before it answered spent nothing that is known, and is not among them. A call that answered and
 * could not be read (cut by the limit of the output, without a word) is among them too, by its kind; and when the last
 * model fails, the list is handed back on its error as `passed` (2026-12-23). A call given up by whoever asked (`signal`)
 * is thrown at once: the model after it is not asked, and nobody is let to rest.
 */
export function createModelChain({ steps, now = Date.now, onPassed = () => {}, onHeard = () => {} }) {
  if (typeof steps !== 'function') throw new TypeError('createModelChain needs the models as a function of the purpose');
  /** What is remembered of each model, by purpose and id: how many times in a row it failed, until when it rests, and the kind of its last failure. */
  const memory = new Map();
  const key = (purpose, id) => `${purpose}\n${id}`;

  /** A model that is not the last was of no use: it is left alone for longer each time, and said of. */
  const pass = (step, purpose, kind, status, tookMs) => {
    const id = key(purpose, step.id);
    const failures = (memory.get(id)?.failures ?? 0) + 1;
    const rest = Math.min(REST_BASE_MS * 2 ** (failures - 1), SPENT.has(kind) ? REST_USELESS_MS : REST_UNREACHED_MS);
    const restingUntil = now() + rest;
    memory.set(id, { id: step.id, purpose, failures, restingUntil, kind });
    try {
      onPassed({ purpose, modelId: step.id, model: step.model, kind, status, tookMs, restingUntil });
    } catch {
      // What hears of this is told all the same: the next model is asked.
    }
  };

  /** Forgets a model in every purpose: it is asked again at once, and its failures are counted from the start. */
  const forget = (id) => {
    for (const kept of [...memory.keys()]) if (kept.endsWith(`\n${id}`)) memory.delete(kept);
  };

  return {
    /** Whether anything would be asked for this purpose. */
    ready: (purpose) => steps(purpose).length > 0,

    /**
     * Asks the models of the purpose in their order and answers with the first useful answer, with `modelId` added.
     * `check(text)` says whether an earlier model's answer is about what was asked; the last model's is never checked.
     * @throws {TypeError} when no model is there to ask
     */
    async ask({ system, user, purpose, check = () => true, limits = {}, signal }) {
      const list = steps(purpose, limits);
      if (!Array.isArray(list) || list.length === 0) throw new TypeError('no model is there to ask');
      /** The calls of this ask that answered and were passed over, with what each spent. */
      const passed = [];
      // What was not given is not handed over as a key: a step is asked with the question alone, as it always was.
      const given = Object.fromEntries(Object.entries({ ...limits, signal }).filter(([, value]) => value !== undefined));
      for (const [index, step] of list.entries()) {
        const last = index === list.length - 1;
        const id = key(purpose, step.id);
        // A model that failed lately is not asked: the later batches of a round go straight on.
        if (!last && now() < (memory.get(id)?.restingUntil ?? 0)) continue;
        const started = now();
        let answer;
        let useless = false;
        try {
          answer = await step.ask({ system, user, ...given });
          useless = !last && check(answer.text) === false;
        } catch (err) {
          // A call given up by whoever asked (the workbench is stopping) is no failure of the model: it is not passed
          // over to the next one, nobody is let to rest, and nothing is said of it (2026-12-23, found in review).
          if (given.signal?.aborted === true) throw err;
          if (last) {
            // The very same error, with the model of the list named on it: whoever asked writes down which one failed.
            if (err !== null && typeof err === 'object' && err.modelId === undefined) {
              try {
                err.modelId = step.id;
                err.model = step.model;
              } catch {
                // An error that will take nothing new is thrown as it is.
              }
            }
            // What the models before it answered and spent is not lost with its failure (2026-12-23): it is handed back on the error.
            if (passed.length > 0 && err !== null && typeof err === 'object') {
              try {
                err.passed = passed;
              } catch {
                // An error that will take nothing new is thrown as it is, without the list.
              }
            }
            throw err;
          }
          const kind = String(err?.kind ?? err?.name ?? 'error').slice(0, 40);
          pass(step, purpose, kind, Number(err?.status ?? 0), now() - started);
          // A call that answered and could not be read (cut by the limit of the output, without a word) spent its tokens all the same.
          if (err?.spent !== null && typeof err?.spent === 'object') {
            const tookMs = now() - started;
            passed.push({ modelId: step.id, model: step.model, kind, inputTokens: Number(err.spent.inputTokens) || 0, outputTokens: Number(err.spent.outputTokens) || 0, tookMs });
          }
          continue;
        }
        if (useless) {
          const tookMs = now() - started;
          pass(step, purpose, 'unreadable', 200, tookMs);
          passed.push({ modelId: step.id, model: step.model, kind: 'unreadable', inputTokens: Number(answer.inputTokens) || 0, outputTokens: Number(answer.outputTokens) || 0, tookMs });
          continue;
        }
        memory.delete(id);
        try {
          onHeard(step.id);
        } catch {
          // What hears of an answer changes nothing of it.
        }
        return { ...answer, modelId: step.id, passed };
      }
      // Not reached: the last model either answers or fails.
      throw new Error('no model was asked');
    },

    /** What is remembered of the models that failed and have not answered since: `{ id, purpose, failures, restingUntil, kind }`. */
    state: () => [...memory.values()],

    /** Asks a model again at once, and counts its failures from the start. */
    resume: forget,
    /** The same, for a model whose line in the list was changed: what was remembered of it is of the model it was. */
    forget,
  };
}
