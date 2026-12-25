import { hasPassword } from '../auth/account.js';
import { inTransaction } from '../../sync/store.js';
import { listAudit, recordAudit } from '../audit.js';
import { todoUsage } from '../read/todos.js';
import { recipientOf } from '../../todo/who.js';
import { readCollectorStatus, STALE_AFTER_MS } from '../read/collectorStatus.js';
import { ID, NOTHING_ASKED } from './shared.js';

const DEFAULT_AUDIT_LIMIT = 50;
const MAX_AUDIT_LIMIT = 200;
const MB = 1_048_576;
const MS_PER_MINUTE = 60000;

/**
 * How old the archive's own last sync is, in whole minutes. The archive
 * notes it in local time, as this machine's clock reads it. Null when it
 * never ran, or wrote nothing that reads as a time.
 * @param {unknown} text
 * @param {() => number} now
 * @returns {number | null}
 */
function ageInMinutes(text, now) {
  if (typeof text !== 'string' || text === '') return null;
  const at = new Date(text.replace(' ', 'T'));
  if (Number.isNaN(at.getTime())) return null;
  return Math.max(0, Math.floor((now() - at.getTime()) / MS_PER_MINUTE));
}

/**
 * What the system page shows of one channel's sync: how it is going, how far
 * an import has got, and how old the archive's own last sync is. Of the mail
 * it says too, what only that channel has: until when a failed connection is
 * waited out, and whether the password was refused for good.
 * @param {{ channel: string, status: string, lastRunAt: number, lastOkAt: number, lastError: string, progress: number, detail?: object, cursor?: object, authStopped?: boolean }} state
 *   as the runner of the sync gives it
 * @param {() => number} now
 * @param {{ state: string, reason: string } | null} [collector] what the collector of the channel last wrote beside
 *   its archive, when it is not that all is well (`readCollectorStatus`); left out when there is nothing to say
 */
export function channelView(state, now, collector = null) {
  const detail = state.detail ?? {};
  const counted = Number.isSafeInteger(detail.messages);
  const waiting = state.cursor?.backoffUntil;
  return {
    channel: state.channel,
    status: state.status,
    lastRunAt: state.lastRunAt,
    lastOkAt: state.lastOkAt,
    lastError: state.lastError,
    // How far an import has got, from 0 to 1.
    progress: state.progress,
    counts: counted ? { messages: detail.messages, conversations: Number.isSafeInteger(detail.conversations) ? detail.conversations : 0 } : null,
    archiveAgeMin: ageInMinutes(detail.archiveSyncedAt, now),
    // Of the mail alone: until when a failed connection is waited out before it is tried again (given as it is kept:
    // the page tells it against now), and whether the password was refused once, after which nothing is tried again.
    ...(state.channel === 'mail' ? { backoffUntil: Number.isSafeInteger(waiting) && waiting > 0 ? waiting : null, authStopped: state.authStopped === true } : {}),
    ...(collector === null ? {} : { collector }),
  };
}

/** What the system page shows: process state, the channels and the audit trail. `runSync` asks every channel to run now and answers 'done', 'busy' or 'unavailable' (see `main.js`); without it there is no syncing to ask for. `models` is the chain that asks the models: whether anything can be asked is its to say. */
export function systemRoutes(app, { config, db, now, runtime, channels, runSync, engine, models }) {
  /** What the collector of a channel last wrote beside its archive; nothing of the mail, which has no collector. */
  const collectorOf = (channel) => (Object.hasOwn(STALE_AFTER_MS, channel) ? readCollectorStatus(config[channel].archivePath, { nowMs: now, staleAfterMs: STALE_AFTER_MS[channel] }) : null);
  /** How every channel is going, as the system page shows them; nothing when there is none to ask of. */
  const shown = () => (channels === undefined ? [] : channels().map((state) => channelView(state, now, collectorOf(state.channel))));

  app.get('/api/system/status', async () => {
    const memory = process.memoryUsage();
    return {
      version: runtime.version,
      startedAt: runtime.startedAt,
      uptimeSec: Math.max(0, Math.floor((now() - runtime.startedAt) / 1000)),
      rssMb: Math.round(memory.rss / MB),
      heapUsedMb: Math.round(memory.heapUsed / MB),
      memwatch: runtime.memwatch(),
      entrance: { publicEnabled: config.publicEntrance.enabled, maintenanceUntil: config.allowLocalUntil },
      node: process.version,
      account: { hasPassword: hasPassword(db) },
      // One failure must cost the others nothing: each channel says how its own sync is going.
      channels: shown(),
      // The lines the system page draws its bars against. They come from the
      // configuration, so the page never keeps a copy of its own.
      limits: { memWarnMb: config.memwatch.warnMb, memExitMb: config.memwatch.exitMb, uptimeDays: config.uptime.maxDays },
    };
  });

  app.get('/api/system/audit', async (req) => {
    const requested = Number.parseInt(req.query?.limit ?? String(DEFAULT_AUDIT_LIMIT), 10);
    const limit = Number.isFinite(requested) ? Math.min(MAX_AUDIT_LIMIT, Math.max(1, requested)) : DEFAULT_AUDIT_LIMIT;
    return { entries: listAudit(db, { limit }) };
  });

  app.post('/api/system/sync-now', { schema: { body: NOTHING_ASKED } }, async (req, reply) => {
    // Nothing to show of a channel, or no way to run one now: there is nothing this could answer.
    if (runSync === undefined || shown().length === 0) return reply.code(503).send({ error: 'sync unavailable' });
    // Every channel is asked to run now, and the runs are waited for: the answer says how each channel is once they have ended.
    // A run going on already in every channel is begun again in none, and that is said; the stream of events tells when those end.
    const came = await runSync();
    if (came === 'unavailable') return reply.code(503).send({ error: 'sync unavailable' });
    if (came !== 'done') return reply.code(409).send({ error: 'sync busy' });
    return { channels: shown() };
  });

  /* The finding of to-dos: its settings, what the model has cost today, and asking for a round now. */
  const read = (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
  const write = (key, value) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  const readExcluded = () => JSON.parse(read('todo.excluded') ?? '[]');

  /** Messages that arrived while a conversation was excluded were skipped. On inclusion, move its channel's water
   * mark back to the first recent one, so the next scoring round reads them instead of losing them for good. */
  const includeAgain = (ids) => {
    const installedAt = Number(read('todo.installedAt') ?? now());
    const floor = installedAt - 7 * 86400000;
    for (const id of ids) {
      const first = db.prepare('SELECT min(id) AS id FROM messages WHERE conv_id = ? AND sent_at >= ?').get(id, floor)?.id;
      if (!Number.isSafeInteger(first)) continue;
      const state = db.prepare('SELECT scored_to AS after FROM todo_state WHERE channel = (SELECT channel FROM conversations WHERE id = ?)').get(id);
      if (state === undefined || first > state.after) continue;
      db.prepare('UPDATE todo_state SET scored_to = ?, updated_at = ? WHERE channel = (SELECT channel FROM conversations WHERE id = ?) AND scored_to > ?').run(Math.max(0, first - 1), now(), id, Math.max(0, first - 1));
    }
  };

  app.get('/api/system/todo', async () => ({
    role: read('todo.role') ?? '',
    // Who the recipient is, as the model is told (2026-12-19): the name and the department on record for the owner.
    who: recipientOf(db),
    autoConfirm: read('todo.autoActive') === 'true',
    aiOn: read('todo.enabled') !== 'false',
    excluded: readExcluded(),
    // The twenty busiest conversations of the last thirty days, for choosing which are never read for to-dos.
    conversations: db
      .prepare('SELECT c.id AS id, c.channel AS channel, c.title AS title, count(m.id) AS messages FROM conversations c JOIN messages m ON m.conv_id = c.id WHERE m.sent_at >= ? GROUP BY c.id ORDER BY messages DESC, c.id LIMIT 20')
      .all(now() - 30 * 86400000)
      .map((row) => ({ ...row })),
  }));

  // The latest fifty tasks the model judged to be somebody else's (2026-12-19): no to-do was made of them, and
  // this record is all there is. The owner's own words are not among them: work he gave out that made no to-do
  // is not a task of somebody else's.
  app.get('/api/system/todo-others', async () => ({
    items: db
      .prepare(
        `SELECT c.message_id AS messageId, c.decided_at AS at, c.assignee AS assignee, c.model_json AS judged,
                m.conv_id AS conversationId, v.title AS conversationTitle, v.channel AS channel, m.sender_name AS senderName,
                m.sent_at AS sentAt, substr(m.text, 1, 200) AS text
         FROM candidate_log c JOIN messages m ON m.id = c.message_id JOIN conversations v ON v.id = m.conv_id
         WHERE c.todo_id IS NULL AND c.decided_at IS NOT NULL AND c.others = 1
         ORDER BY c.decided_at DESC, c.message_id DESC LIMIT 50`,
      )
      .all()
      .map((row) => {
        // What the model said of it: a title and a reason where it gave them, and nothing where it did not.
        let said = {};
        try {
          said = JSON.parse(row.judged ?? '{}') ?? {};
        } catch {
          said = {};
        }
        const { judged, ...rest } = row;
        return { ...rest, title: typeof said.title === 'string' ? said.title : '', reason: typeof said.reason === 'string' ? said.reason : '' };
      }),
  }));

  app.patch(
    '/api/system/todo',
    {
      schema: {
        body: {
          type: 'object',
          properties: {
            role: { type: 'string', maxLength: 500 },
            autoConfirm: { type: 'boolean' },
            aiOn: { type: 'boolean' },
            excluded: { type: 'array', items: ID, maxItems: 200, uniqueItems: true },
            exclude: { type: 'array', items: ID, maxItems: 200, uniqueItems: true },
            include: { type: 'array', items: ID, maxItems: 200, uniqueItems: true },
          },
          minProperties: 1,
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const changed = [];
      if (req.body.role !== undefined) {
        write('todo.role', req.body.role);
        changed.push('role');
      }
      if (req.body.autoConfirm !== undefined) {
        write('todo.autoActive', req.body.autoConfirm ? 'true' : 'false');
        changed.push('autoConfirm');
      }
      if (req.body.aiOn !== undefined) {
        write('todo.enabled', req.body.aiOn ? 'true' : 'false');
        changed.push('aiOn');
      }
      if (req.body.excluded !== undefined || req.body.exclude !== undefined || req.body.include !== undefined) {
        const before = readExcluded();
        const next = new Set(req.body.excluded ?? before);
        // A page sends only what it changed. Another open tab's exclusions are not replaced by its stale whole list.
        for (const id of req.body.include ?? []) next.delete(id);
        for (const id of req.body.exclude ?? []) next.add(id);
        const included = before.filter((id) => !next.has(id));
        inTransaction(db, () => {
          write('todo.excluded', JSON.stringify([...next].sort((a, b) => a - b)));
          // Both commit or neither does: a retry after a failed rewind still sees the conversation as excluded.
          includeAgain(included);
        });
        changed.push('excluded');
      }
      // One line for each thing changed, and none of the words of the job description.
      for (const key of changed) recordAudit(db, { at: now(), actor: 'owner', action: 'todo.settings', target: key });
      return { changed };
    },
  );

  // Whether a model can be asked is the chain's to say (2026-12-21): a model added on the page with a key of its own is enough, where the one key alone is not.
  app.get('/api/system/usage', async () => todoUsage(db, { config, now: now(), ready: models === undefined ? undefined : () => models.chain.ready('extract') }));

  app.post('/api/system/todo-run', { schema: { body: NOTHING_ASKED } }, async (req, reply) => {
    if (engine === undefined) return reply.code(503).send({ error: 'todo unavailable' });
    if (engine.state().running) return reply.code(409).send({ error: 'todo busy' });
    return await engine.run();
  });
}
