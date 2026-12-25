import { TooLongSearch } from '../../db/fts.js';
import { RefusedError } from '../read/errors.js';

/**
 * What the routes of the pages share: the pieces of their schemas and the
 * shape of their refusals.
 *
 * What a page sends is checked against a schema before it reaches a reading
 * module. A name the address does not take, or a value outside what it takes,
 * is an invalid request; nothing of what was sent is said back, in the
 * validator's words or otherwise.
 */

/** Something named by its id in the workbench. */
export const ID = { type: 'integer', minimum: 1 };
/** A flag: 0 or 1. */
export const FLAG = { type: 'integer', enum: [0, 1] };
/** How many on a page: fifty unless asked otherwise, and never more than a hundred. */
export const LIMIT = { type: 'integer', minimum: 1, maximum: 100, default: 50 };
/** A cursor as a page hands it back. */
export const CURSOR = { type: 'string', minLength: 1, maxLength: 40 };
/** A short name: a channel, a type of message. */
export const NAME = { type: 'string', minLength: 1, maxLength: 20 };
/** Every filter of a list of messages, by the name the pages use (the spec's 7.1). */
export const FILTERS = {
  channel: NAME,
  convType: { type: 'string', enum: ['group', 'single', 'app', 'other'] },
  categoryId: ID,
  conversationId: ID,
  senderId: ID,
  type: NAME,
  with: { type: 'string', enum: ['attach', 'image', 'link', 'card', 'transcript'] },
  atMe: FLAG,
  starred: FLAG,
  toMe: FLAG,
  newOnly: FLAG,
  /** Without the notices of the system and the placeholders of messages taken back: the calendar of the board counts what is "received" so (2026-12-22). */
  noNotices: FLAG,
  since: { type: 'integer', minimum: 0 },
  until: { type: 'integer', minimum: 0 },
};

/** The address names one thing by its id. */
export const byId = { type: 'object', properties: { id: ID }, required: ['id'], additionalProperties: false };
/** Nothing of the address is taken. */
export const NOTHING_ASKED = { type: 'object', properties: {}, additionalProperties: false };

/** Whether something was sent at all. */
export const isGiven = (value) => value !== undefined && value !== null && value !== '';

export const notFound = (reply) => reply.code(404).send({ error: 'not found' });
export const invalid = (reply) => reply.code(400).send({ error: 'invalid request' });

/** The primary result code of a constraint the database would not let through (the low eight bits of the extended one node:sqlite gives). */
const SQLITE_CONSTRAINT = 19;
/** The one error of the database that is the page's doing: a value the database will not take, as a category that does not exist. */
const refusedByTheDatabase = (err) => err.code === 'ERR_SQLITE_ERROR' && (err.errcode & 0xff) === SQLITE_CONSTRAINT;

/**
 * Asks a reading module, and answers for what the page got wrong: a cursor
 * that is not one, a search too long to be looked for, or a value the
 * database will not take (a category that does not exist). Anything else is
 * not the page's doing: it goes on, to be said in the log and answered as a
 * failure, so that a locked or damaged database is never passed off as a
 * mistake of the page and never goes unseen.
 */
export const reading = (reply, work) => {
  try {
    return work();
  } catch (err) {
    if (err instanceof RefusedError || err instanceof TooLongSearch || refusedByTheDatabase(err)) return invalid(reply);
    throw err;
  }
};
