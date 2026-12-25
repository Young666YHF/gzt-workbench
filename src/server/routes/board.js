import { boardDay, boardMonth, boardStats } from '../read/board.js';
import { NOTHING_ASKED, reading } from './shared.js';

/**
 * The three addresses of the board (2026-12-22): a month of the calendar, one day of it, and the thirty days the
 * figures are drawn from. They answer GET only, and are registered inside the plugin that insists on the session.
 *
 * The month and the day are written as the pages write them (`YYYY-MM`, `YYYY-MM-DD`); the schema holds them to that
 * shape, takes nothing else, and the reading holds them to being real and in range (before the first month or day,
 * after this month or today). The figures take nothing at all. What is not so is an invalid request, and nothing of
 * it is said back.
 */

const SHAPE = {
  month: { type: 'string', pattern: '^[0-9]{4}-(0[1-9]|1[0-2])$' },
  day: { type: 'string', pattern: '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' },
};
const ASKED = (name) => ({ type: 'object', properties: { [name]: SHAPE[name] }, required: [name], additionalProperties: false });

export function boardRoutes(app, ctx) {
  const { db, now } = ctx;

  app.get('/api/board/month', { schema: { querystring: ASKED('month') } }, async (req, reply) => reading(reply, () => boardMonth(db, { month: req.query.month, now: now() })));

  app.get('/api/board/day', { schema: { querystring: ASKED('day') } }, async (req, reply) => reading(reply, () => boardDay(db, { day: req.query.day, now: now() })));

  app.get('/api/board/stats', { schema: { querystring: NOTHING_ASKED } }, async (req, reply) => reading(reply, () => boardStats(db, { now: now() })));
}
