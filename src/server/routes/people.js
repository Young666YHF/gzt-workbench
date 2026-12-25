import { listPeople, personDetail, personMessages } from '../read/people.js';
import { byId, CURSOR, invalid, isGiven, LIMIT, NAME, notFound, reading } from './shared.js';

/**
 * The addresses of the people: the list of them, one with the single chat
 * they have with the owner, and what one of them said anywhere.
 *
 * They are registered inside the plugin of `app.js` that insists on the
 * session, the X-Gzt header and, for what changes something, the token of the
 * session.
 */

/** A word to find people by: looked for in their names. */
const WORD = { type: 'string', minLength: 1, maxLength: 100 };
/** How a page is cut. */
const PAGE = { type: 'object', properties: { limit: LIMIT, cursor: CURSOR }, additionalProperties: false };

/** The addresses of the people. */
export function peopleRoutes(app, ctx) {
  const { db, hasFile } = ctx;

  app.get(
    '/api/people',
    {
      schema: {
        querystring: { type: 'object', properties: { channel: NAME, q: WORD, limit: LIMIT, cursor: CURSOR }, additionalProperties: false },
      },
    },
    async (req, reply) => {
      const { q, cursor } = req.query;
      // The list narrowed by a word is not paged: a cursor with a word is not what the address takes.
      if (isGiven(q) && isGiven(cursor)) return invalid(reply);
      return reading(reply, () => listPeople(db, req.query));
    },
  );

  app.get('/api/people/:id', { schema: { params: byId } }, async (req, reply) => {
    const detail = personDetail(db, req.params.id);
    return detail === null ? notFound(reply) : detail;
  });

  app.get('/api/people/:id/messages', { schema: { params: byId, querystring: PAGE } }, async (req, reply) => {
    const page = reading(reply, () => personMessages(db, req.params.id, { ...req.query, hasFile }));
    return page === null ? notFound(reply) : page;
  });
}
