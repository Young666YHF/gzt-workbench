/**
 * The list of the models and the chain that asks them, wired together as the workbench has them (2026-12-21): one
 * place for the start and for a test to make them the same way. What is passed over is written down (the page's
 * account of a model) and told to the streams of events; what is remembered of a model that answered is told too.
 */
import path from 'node:path';
import { sanitizeError } from '../logging/log.js';
import { createModelChain } from './chain.js';
import { createModelStore } from './models.js';
import { createPasses, PASSES_KEPT_DAYS } from './passes.js';

const MS_PER_DAY = 86_400_000;

/**
 * @param {{ db: import('node:sqlite').DatabaseSync, config: object, logger: object, hub: { publish(event: string, data: unknown): void },
 *           now?: () => number, secretsFile?: string, lockFile?: (file: string) => void, fetch?: Function }} options
 *     `secretsFile` is the one of the project root unless given; `lockFile` and `fetch` are the start's own unless a test
 *     puts stand-ins in their place.
 * @returns {{ store: object, chain: object }}
 */
export function wireModels({ db, config, logger, hub, now = Date.now, secretsFile, lockFile, fetch }) {
  const store = createModelStore({ db, config, secretsFile: secretsFile ?? path.join(config.rootDir, 'secrets', 'secrets.json'), lockFile, fetch });
  // What was kept of the models that were passed over is kept for some days, and no longer.
  const passes = createPasses(db);
  passes.prune(now() - PASSES_KEPT_DAYS * MS_PER_DAY);
  const chain = createModelChain({
    steps: (purpose) => store.steps(purpose),
    now,
    onPassed: (note) => {
      logger.warn('a model asked first was of no use; the next one is asked', note);
      // The page's account of the model. A line that cannot be written costs nothing: the log has it, and the next model is asked all the same.
      try {
        passes.record(note, now());
      } catch (err) {
        logger.warn('a model that was passed over could not be written down', { error: sanitizeError(err) });
      }
      hub.publish('ai.models', { what: 'state', id: note.modelId });
    },
    onHeard: (id) => hub.publish('ai.models', { what: 'state', id }),
  });
  return { store, chain };
}
