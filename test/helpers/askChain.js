/**
 * The chain of models as a stand-in, for the tests of the asking page (2026-12-22): it answers by a script, so that no
 * model is spoken to and every prompt can be read.
 */

/** A step of the event loop. */
export const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A reply the stand-in holds back until the test lets it go: it gives up when the engine stops the call.
 * `entered` is a promise that resolves once the call is waiting.
 */
export function hold() {
  let open;
  let entered;
  const opened = new Promise((resolve) => {
    open = resolve;
  });
  const inHand = new Promise((resolve) => {
    entered = resolve;
  });
  return {
    entered: inHand,
    open: () => open(),
    wait: (signal) =>
      new Promise((resolve, reject) => {
        entered();
        signal.addEventListener('abort', () => reject(new Error('the call was given up')), { once: true });
        opened.then(resolve, reject);
      }),
  };
}

/**
 * The chain of models as a stand-in. `models` is a list of `{ id, replies }`, a reply for each call of that model:
 * `{ text, inputTokens?, outputTokens?, fail?, wait? }`. `text` may be a function of what the model is given. A reply
 * that fails, or whose text the caller's `check` says is of no use, moves the chain on to the next model, as the real
 * one does; the last model's answer and failure reach the caller as they are. Everything the chain is given is noted
 * in `asked` (with the text it answered), and what was passed over in `passed`. `setReady` empties or fills the list.
 */
export function standIn(models) {
  const asked = [];
  const passed = [];
  let ready = true;
  return {
    asked,
    passed,
    ready: () => ready,
    setReady: (value) => {
      ready = value;
    },
    async ask({ system, user, purpose, check, limits, signal }) {
      const spent = [];
      for (const [index, model] of models.entries()) {
        const last = index === models.length - 1;
        const reply = model.replies.shift();
        // A model that has said all its script has is of no use, as one that cannot be reached.
        if (reply === undefined) {
          if (last) throw new Error(`the stand-in model ${model.id} was asked once more than its script says`);
          continue;
        }
        if (reply.wait !== undefined) await reply.wait(signal);
        const size = { inputTokens: reply.inputTokens ?? 100, outputTokens: reply.outputTokens ?? 50, tookMs: 0 };
        if (reply.fail !== undefined) {
          // A call that answered and could not be read spent its tokens all the same (2026-12-23): it is among the passed.
          if (!last) {
            if (reply.fail.spent !== undefined) {
              passed.push({ modelId: model.id, model: model.id, kind: String(reply.fail.kind ?? 'error'), ...reply.fail.spent, tookMs: 0 });
              spent.push(passed.at(-1));
            }
            continue;
          }
          // What the models before it spent is handed back on the error, as the real chain does (2026-12-23).
          throw Object.assign(reply.fail, reply.fail.modelId === undefined ? { modelId: model.id, model: model.id } : {}, spent.length === 0 ? {} : { passed: spent });
        }
        const text = typeof reply.text === 'function' ? reply.text({ system, user }) : reply.text;
        asked.push({ model: model.id, system, user, text, purpose, check, limits });
        if (!last && check(text) === false) {
          passed.push({ modelId: model.id, model: model.id, kind: 'unreadable', ...size });
          spent.push(passed.at(-1));
          continue;
        }
        return { text, model: `served as ${model.id}`, ...size, modelId: model.id, passed: spent };
      }
      throw new Error('not reached: the last model answers or fails');
    },
  };
}
