import { searchExpression } from '../../db/fts.js';
import { searchMessages } from '../read/search.js';
import { FILTERS, invalid, isGiven, LIMIT, reading } from './shared.js';

/**
 * The search of the pages. One address, and a POST: the words go in the body
 * so that they stay out of the browser's history and of the logs of anything
 * between the browser and the workbench.
 *
 * It is limited on its own, thirty a minute (see `app.js`): a search reads
 * the index for every word, and the three hundred a minute of everything
 * else would let one page squeeze the whole archive through in a quarter of
 * an hour.
 */

/** How far into the matches a page may begin: no further than are looked through. */
const MOST_OFFSET = 200;

/** What a search is made of: the words, and any filter of the feed, and how a page is cut. */
const SEARCH = {
  type: 'object',
  properties: {
    q: { type: 'string', minLength: 1, maxLength: 200 },
    ...FILTERS,
    sort: { type: 'string', enum: ['time', 'rank'] },
    limit: LIMIT,
    offset: { type: 'integer', minimum: 0, maximum: MOST_OFFSET },
  },
  required: ['q'],
  additionalProperties: false,
};

/** The addresses of the search. Registered in a scope of its own, with the limiter of its own. */
export function searchRoutes(app, ctx) {
  const { db, hasFile } = ctx;

  // The validator makes a number into a string where a string is wanted, as it does for the values of an address.
  // In a JSON body that is not a spelling but a mistake: the words are refused before the validator gets to them.
  app.addHook('preValidation', async (req, reply) => {
    if (req.body === undefined) return undefined;
    if (req.body === null || typeof req.body !== 'object' || Array.isArray(req.body) || typeof req.body.q !== 'string') return invalid(reply);
    return undefined;
  });

  app.post('/api/search', { schema: { body: SEARCH } }, async (req, reply) => {
    const { q, since, until } = req.body;
    return reading(reply, () => {
      // A word with no letter or digit in it has nothing to look for: the index is not asked.
      if (searchExpression(q) === '') return invalid(reply);
      if (isGiven(since) && isGiven(until) && since >= until) return invalid(reply);
      return searchMessages(db, { ...req.body, hasFile });
    });
  });
}
