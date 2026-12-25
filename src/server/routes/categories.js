import { CategoryError, categoryDetail, categoryMessages, createCategory, deleteCategory, listCategories, patchCategory } from '../read/categories.js';
import { byId, CURSOR, invalid, LIMIT, notFound, reading } from './shared.js';

/**
 * The addresses of the categories: the list of them, adding one, one with
 * the conversations in it, the messages of one, changing one, deleting one.
 *
 * They are registered inside the plugin of `app.js` that insists on the
 * session, the X-Gzt header and, for what changes something, the token of the
 * session.
 *
 * What cannot be done is a conflict, said in two words and nothing more: the
 * name is taken (`duplicate name`), or it is one of the seven the workbench
 * came with and cannot be deleted (`builtin`).
 */

/** A category's name: one to thirty characters, and not only space. */
const NAME = { type: 'string', minLength: 1, maxLength: 30, pattern: '\\S' };
/** A colour: none, or `#` and six hex digits. */
const COLOR = { type: 'string', pattern: '^(#[0-9a-fA-F]{6})?$' };
const MADE = { type: 'object', properties: { name: NAME, color: COLOR }, required: ['name'], additionalProperties: false };
const CHANGED = { type: 'object', properties: { name: NAME, color: COLOR }, minProperties: 1, additionalProperties: false };
/** How a page of the conversations of a category is cut. */
const PAGE = { type: 'object', properties: { limit: LIMIT, cursor: CURSOR }, additionalProperties: false };

/** The addresses of the categories. */
export function categoryRoutes(app, ctx) {
  const { db, hasFile } = ctx;

  /** Asks for a change, and answers for what cannot be done. Anything else is not the page's doing and goes on to the log. */
  const changing = (reply, work) => {
    try {
      return work();
    } catch (err) {
      if (err instanceof CategoryError) return reply.code(409).send({ error: err.code });
      throw err;
    }
  };

  app.get('/api/categories', async () => listCategories(db));

  app.post('/api/categories', { schema: { body: MADE } }, async (req, reply) =>
    changing(reply, () => {
      // The room the owner left around the name is not part of it.
      const name = req.body.name.trim();
      return createCategory(db, { name, color: req.body.color });
    }),
  );

  app.get('/api/categories/:id', { schema: { params: byId, querystring: PAGE } }, async (req, reply) => {
    const detail = reading(reply, () => categoryDetail(db, req.params.id, req.query));
    return detail === null ? notFound(reply) : detail;
  });

  app.patch('/api/categories/:id', { schema: { params: byId, body: CHANGED } }, async (req, reply) =>
    changing(reply, () => {
      const name = req.body.name === undefined ? undefined : req.body.name.trim();
      const changed = patchCategory(db, req.params.id, { name, color: req.body.color });
      return changed === null ? notFound(reply) : changed;
    }),
  );

  app.delete('/api/categories/:id', { schema: { params: byId } }, async (req, reply) => {
    const deleted = changing(reply, () => deleteCategory(db, req.params.id));
    return deleted === null ? notFound(reply) : { id: req.params.id, deleted: true };
  });

  app.get('/api/categories/:id/messages', { schema: { params: byId, querystring: PAGE } }, async (req, reply) => {
    const page = reading(reply, () => categoryMessages(db, req.params.id, { ...req.query, hasFile }));
    return page === null ? notFound(reply) : page;
  });
}
