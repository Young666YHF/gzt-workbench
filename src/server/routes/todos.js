import { listTodos, todoDetail, todosOverview } from '../read/todos.js';
import { cancelTodo, confirmTodo, createTodo, doneTodo, editTodo, ignoreTodo, mergeTodo, reopenTodo, snoozeTodo, TodoError, undoTodo } from '../../todo/store.js';
import { fingerprintOf } from '../../todo/rules.js';
import { byId, CURSOR, FLAG, ID, LIMIT, notFound, NOTHING_ASKED, reading } from './shared.js';

/**
 * The addresses of to-dos: the list, one with where it came from, the overview, making one by hand, and what the
 * owner does with one. They are registered inside the plugin that insists on the session, the X-Gzt header and,
 * for what changes something, the token. A to-do that is not there is 404; a state that does not allow the act is
 * 409, and a reason outside the five is refused by the schema as an invalid request.
 */

const TITLE = { type: 'string', minLength: 1, maxLength: 200 };
const MOMENT = { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }] };
const LIST = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['pending', 'active', 'done', 'cancelled', 'expired', 'closed'] },
    snoozed: FLAG,
    /** A window of the clock: what is due by the end of today, or in the week after it. */
    due: { type: 'string', enum: ['today', 'week'] },
    limit: LIMIT,
    cursor: CURSOR,
  },
  additionalProperties: false,
};
const MADE = {
  type: 'object',
  // `assignee` names whom the work was given to: a to-do so named is the owner's to keep track of (2026-12-19).
  properties: { title: TITLE, messageId: ID, dueAt: { type: 'integer', minimum: 0 }, dueText: { type: 'string', maxLength: 60 }, assignee: { type: 'string', minLength: 1, maxLength: 50, pattern: '\\S' } },
  required: ['title'],
  additionalProperties: false,
};
const CHANGED = { type: 'object', properties: { title: TITLE, dueAt: MOMENT, dueText: { type: 'string', maxLength: 60 } }, additionalProperties: false };
const SNOOZED = { type: 'object', properties: { until: { anyOf: [{ type: 'string', enum: ['1h', 'tonight', 'tomorrow'] }, { type: 'integer', minimum: 0 }] } }, required: ['until'], additionalProperties: false };
const DISMISSED = {
  type: 'object',
  properties: { reason: { type: 'string', enum: ['notice', 'done', 'duplicate', 'not_mine', 'unrelated'] } },
  required: ['reason'],
  additionalProperties: false,
};
const MERGED = { type: 'object', properties: { into: ID }, required: ['into'], additionalProperties: false };
const CANCELLED = { type: 'object', properties: { reason: { type: 'string', maxLength: 60 } }, additionalProperties: false };

export function todoRoutes(app, ctx) {
  const { db, now, reminders, hub } = ctx;
  /** What the owner just did is told to the stream of events, so that every open page - and the number beside "待办" - follows it. */
  const tell = (event, data) => hub?.publish(event, data);
  const changed = (id) => {
    const shown = detail(Number(id));
    tell('todo.changed', { id: Number(id), status: shown.status });
    return shown;
  };

  /** An act of the owner's, answered for what cannot be done. Anything else is not the page's doing. */
  const acting = (reply, work) => {
    try {
      return work();
    } catch (err) {
      if (!(err instanceof TodoError)) throw err;
      if (err.code === 'not found') return notFound(reply);
      return reply.code(409).send({ error: err.code === 'too late' ? 'too late' : 'wrong state' });
    }
  };
  const detail = (id) => todoDetail(db, id, now());
  /** One of the acts that takes no body but the to-do's number. */
  const simple = (name, act) =>
    app.post(`/api/todos/:id/${name}`, { schema: { params: byId, body: NOTHING_ASKED } }, async (req, reply) =>
      acting(reply, () => {
        act(req.params.id);
        return changed(req.params.id);
      }),
    );

  app.get('/api/todos', { schema: { querystring: LIST } }, async (req, reply) => reading(reply, () => listTodos(db, req.query, now())));
  app.get('/api/todos/overview', async () => todosOverview(db, now()));
  app.get('/api/todos/:id', { schema: { params: byId } }, async (req, reply) => detail(req.params.id) ?? notFound(reply));

  // A to-do of the owner's own words, or of a message's: it is running at once, and its making is audited.
  app.post('/api/todos', { schema: { body: MADE } }, async (req, reply) =>
    acting(reply, () => {
      const messageId = req.body.messageId ?? null;
      const message = messageId === null ? undefined : db.prepare('SELECT text FROM messages WHERE id = ?').get(messageId);
      if (messageId !== null && message === undefined) return notFound(reply);
      // The mark before a name is not part of it, as in what the model answers; a mark alone, or spaces alone (a
      // full-width one passes the pattern), is no name (found in review on 2026-12-19: it made an ordinary to-do of the owner's own).
      const assignee = String(req.body.assignee ?? '').trim().replace(/^[@＠]/u, '').trim();
      if (req.body.assignee !== undefined && assignee === '') return reply.code(400).send({ error: 'invalid request' });
      const id = createTodo(db, {
        title: req.body.title.trim(),
        dueAt: req.body.dueAt ?? null,
        dueText: req.body.dueText ?? '',
        assignee,
        status: 'active',
        tier: 'manual',
        fingerprint: messageId === null ? '' : fingerprintOf(message.text),
        fromMessageId: messageId,
        sources: messageId === null ? [] : [{ messageId, role: 'manual' }],
        now: now(),
        actor: 'owner',
      });
      reminders?.scheduleFor(id);
      const made = detail(id);
      tell('todo.new', { id, tier: 'manual', channel: '', status: made.status });
      return made;
    }),
  );

  simple('confirm', (id) => confirmTodo(db, id, { now: now() }));
  simple('done', (id) => doneTodo(db, id, { now: now() }));
  simple('reopen', (id) => reopenTodo(db, id, { now: now() }));
  simple('undo', (id) => undoTodo(db, id, { now: now() }));

  app.post('/api/todos/:id/cancel', { schema: { params: byId, body: CANCELLED } }, async (req, reply) =>
    acting(reply, () => {
      cancelTodo(db, req.params.id, { now: now(), reason: req.body.reason ?? '' });
      return changed(req.params.id);
    }),
  );
  app.post('/api/todos/:id/snooze', { schema: { params: byId, body: SNOOZED } }, async (req, reply) =>
    acting(reply, () => {
      snoozeTodo(db, req.params.id, { until: req.body.until, now: now() });
      return changed(req.params.id);
    }),
  );
  app.post('/api/todos/:id/ignore', { schema: { params: byId, body: DISMISSED } }, async (req, reply) =>
    acting(reply, () => {
      ignoreTodo(db, req.params.id, req.body.reason, { now: now() });
      return changed(req.params.id);
    }),
  );
  app.post('/api/todos/:id/merge', { schema: { params: byId, body: MERGED } }, async (req, reply) =>
    acting(reply, () => {
      mergeTodo(db, req.params.id, req.body.into, { now: now() });
      tell('todo.changed', { id: Number(req.params.id), status: 'merged' });
      return changed(req.body.into);
    }),
  );
  app.patch('/api/todos/:id', { schema: { params: byId, body: CHANGED } }, async (req, reply) =>
    acting(reply, () => {
      editTodo(db, req.params.id, { title: req.body.title, dueAt: req.body.dueAt, dueText: req.body.dueText }, { now: now() });
      return changed(req.params.id);
    }),
  );
}
