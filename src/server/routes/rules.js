import { recordAudit } from '../audit.js';
import { KINDS, scoreMessage } from '../../todo/rules.js';
import { byId, notFound, NOTHING_ASKED } from './shared.js';

/**
 * The book of rules, and trying a sentence against it. The built-in words can be switched off, never deleted nor
 * rewritten; the owner's own words can be added, changed and deleted. Trying a sentence runs the rules only:
 * no model is asked, and nothing is written down.
 */

const KIND = { type: 'string', enum: KINDS };
const PATTERN = { type: 'string', minLength: 1, maxLength: 40, pattern: '\\S' };
const MADE = { type: 'object', properties: { kind: KIND, pattern: PATTERN }, required: ['kind', 'pattern'], additionalProperties: false };
const CHANGED = {
  type: 'object',
  properties: { on: { type: 'boolean' }, pattern: PATTERN },
  minProperties: 1,
  additionalProperties: false,
};
const TRIED = {
  type: 'object',
  properties: {
    text: { type: 'string', maxLength: 5000 },
    atMe: { type: 'boolean' },
    direct: { type: 'boolean' },
    pinned: { type: 'boolean' },
    withFile: { type: 'boolean' },
  },
  required: ['text'],
  additionalProperties: false,
};

const shown = (row) => ({ id: row.id, kind: row.kind, pattern: row.pattern, on: row.enabled === 1, builtin: row.builtin === 1, hits: row.hits, confirmed: row.confirmed, falseAlarms: row.false_alarms });

export function ruleRoutes(app, { db, now }) {
  const all = () => db.prepare('SELECT * FROM rules ORDER BY kind, id').all().map(shown);
  const read = (id) => db.prepare('SELECT * FROM rules WHERE id = ?').get(Number(id));
  const changed = (id, what) => recordAudit(db, { at: now(), actor: 'owner', action: 'rule.changed', target: String(id), detail: what });

  app.get('/api/rules', async () => ({ items: all() }));

  app.post('/api/rules', { schema: { body: MADE } }, async (req, reply) => {
    const kind = req.body.kind;
    const pattern = req.body.pattern.trim();
    const taken = db.prepare('SELECT id FROM rules WHERE kind = ? AND pattern = ?').get(kind, pattern);
    if (taken !== undefined) return reply.code(409).send({ error: 'duplicate' });
    const { lastInsertRowid } = db.prepare('INSERT INTO rules (kind, pattern, enabled, builtin, created_at) VALUES (?, ?, 1, 0, ?)').run(kind, pattern, now());
    changed(lastInsertRowid, 'made');
    return reply.code(201).send(shown(read(lastInsertRowid)));
  });

  app.patch('/api/rules/:id', { schema: { params: byId, body: CHANGED } }, async (req, reply) => {
    const row = read(req.params.id);
    if (row === undefined) return notFound(reply);
    if (row.builtin === 1 && req.body.pattern !== undefined) return reply.code(409).send({ error: 'builtin' });
    if (req.body.pattern !== undefined) {
      const pattern = req.body.pattern.trim();
      const taken = db.prepare('SELECT id FROM rules WHERE kind = ? AND pattern = ? AND id != ?').get(row.kind, pattern, row.id);
      if (taken !== undefined) return reply.code(409).send({ error: 'duplicate' });
      db.prepare('UPDATE rules SET pattern = ? WHERE id = ?').run(pattern, row.id);
      changed(row.id, 'pattern');
    }
    if (req.body.on !== undefined) {
      db.prepare('UPDATE rules SET enabled = ? WHERE id = ?').run(req.body.on ? 1 : 0, row.id);
      changed(row.id, req.body.on ? 'on' : 'off');
    }
    return shown(read(row.id));
  });

  app.delete('/api/rules/:id', { schema: { params: byId, body: NOTHING_ASKED } }, async (req, reply) => {
    const row = read(req.params.id);
    if (row === undefined) return notFound(reply);
    if (row.builtin === 1) return reply.code(409).send({ error: 'builtin' });
    db.prepare('DELETE FROM rules WHERE id = ?').run(row.id);
    changed(row.id, 'deleted');
    return { deleted: row.id };
  });

  // Trying a sentence is free and writes nothing: it is what the rules would make of it, here and now.
  app.post('/api/rules/test', { schema: { body: TRIED } }, async (req) => {
    const rules = db.prepare('SELECT id, kind, pattern, enabled FROM rules').all();
    const result = scoreMessage(
      { type: 'text', text: req.body.text },
      { rules, atMe: req.body.atMe === true, direct: req.body.direct === true, pinned: req.body.pinned === true, withFile: req.body.withFile === true, now: now() },
    );
    return { score: result.score, clue: result.clue, hits: result.hits, due: result.due };
  });
}
