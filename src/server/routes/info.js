import { listConversations, conversationById, conversationDetail, markRead, patchConversation, topSeq } from '../read/conversations.js';
import { feedPage, getMessage, messagesPage } from '../read/messages.js';
import { overview } from '../read/overview.js';
import { CURSOR, FILTERS, byId, FLAG, ID, invalid, isGiven, LIMIT, NAME, NOTHING_ASKED, notFound, reading } from './shared.js';
import { channelView } from './system.js';

/**
 * The addresses of the information pages: the list of conversations, a
 * conversation and its messages, reading it, what the owner chooses for it,
 * the feed, one message, starring a message, and the overview of the home
 * page.
 *
 * They are registered inside the plugin of `app.js` that insists on the
 * session, the X-Gzt header and, for what changes something, the token of the
 * session.
 */

/** What may be changed for a conversation, and at least one of it. */
const CHANGES = {
  type: 'object',
  properties: { pinned: FLAG, muted: FLAG, categoryId: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] } },
  minProperties: 1,
  additionalProperties: false,
};

/** The message to star, in the body. */
const STAR = { type: 'object', properties: { messageId: ID }, required: ['messageId'], additionalProperties: false };
/** The message to unstar, in the address. */
const BY_MESSAGE = { type: 'object', properties: { messageId: ID }, required: ['messageId'], additionalProperties: false };

/** The addresses of the information pages. */
export function infoRoutes(app, ctx) {
  const { db, now, hasFile, channels } = ctx;

  /** Whether there is a message of this id. */
  const hasMessage = (id) => db.prepare('SELECT 1 FROM messages WHERE id = ?').get(id) !== undefined;

  app.get(
    '/api/conversations',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            channel: NAME,
            type: { type: 'string', enum: ['group', 'single', 'app', 'other'] },
            categoryId: ID,
            q: { type: 'string', minLength: 1, maxLength: 100 },
            state: { type: 'string', enum: ['all', 'unread', 'unmuted', 'pinned'] },
            limit: LIMIT,
            cursor: CURSOR,
          },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => reading(reply, () => listConversations(db, req.query)),
  );

  app.get('/api/conversations/:id', { schema: { params: byId } }, async (req, reply) => {
    const detail = conversationDetail(db, req.params.id);
    return detail === null ? notFound(reply) : detail;
  });

  app.patch('/api/conversations/:id', { schema: { params: byId, body: CHANGES } }, async (req, reply) =>
    reading(reply, () => {
      const changed = patchConversation(db, req.params.id, req.body);
      return changed === null ? notFound(reply) : { conversation: changed };
    }),
  );

  app.get(
    '/api/conversations/:id/messages',
    {
      schema: {
        params: byId,
        // One place to begin the page: before a key, around a message, or after a key. Not two.
        querystring: { type: 'object', properties: { before: CURSOR, around: { type: 'integer', minimum: 1 }, after: CURSOR, limit: LIMIT }, additionalProperties: false },
      },
    },
    async (req, reply) => {
      const { before, around, after } = req.query;
      if ([before, around, after].filter(isGiven).length > 1) return invalid(reply);
      return reading(reply, () => {
        const page = messagesPage(db, { conversationId: req.params.id, before, around, after, limit: req.query.limit, hasFile });
        return page === null ? notFound(reply) : page;
      });
    },
  );

  app.post('/api/conversations/:id/read', { schema: { params: byId, body: NOTHING_ASKED } }, async (req, reply) => {
    const conversation = conversationById(db, req.params.id);
    // Read to the moment the sync of its channel has got to.
    const marked = conversation === null ? null : markRead(db, req.params.id, { seq: topSeq(db, conversation.channel), at: now() });
    return marked === null ? notFound(reply) : marked;
  });

  app.get('/api/messages/:id', { schema: { params: byId } }, async (req, reply) => {
    const found = getMessage(db, req.params.id, { hasFile });
    return found === null ? notFound(reply) : found;
  });

  // Starring is asked for as often as the page likes: a message already starred stays starred, from the first time.
  app.post('/api/star', { schema: { body: STAR } }, async (req, reply) => {
    const { messageId } = req.body;
    if (!hasMessage(messageId)) return notFound(reply);
    db.prepare('INSERT OR IGNORE INTO stars (message_id, at) VALUES (?, ?)').run(messageId, now());
    return { messageId, starred: true };
  });

  app.delete('/api/star/:messageId', { schema: { params: BY_MESSAGE } }, async (req, reply) => {
    const { messageId } = req.params;
    // Of a message that is there, whether or not it was starred: the answer is the same.
    if (!hasMessage(messageId)) return notFound(reply);
    db.prepare('DELETE FROM stars WHERE message_id = ?').run(messageId);
    return { messageId, starred: false };
  });

  // The overview of the home page: what is new in each channel, and how the sync of each is going as the system page shows it.
  app.get('/api/overview', async () =>
    overview(db, {
      channels: (channels === undefined ? [] : channels()).map((state) => channelView(state, now)),
      now,
    }),
  );

  app.get(
    '/api/feed',
    { schema: { querystring: { type: 'object', properties: { ...FILTERS, limit: LIMIT, cursor: CURSOR }, additionalProperties: false } } },
    async (req, reply) => reading(reply, () => feedPage(db, { ...req.query, hasFile })),
  );
}
