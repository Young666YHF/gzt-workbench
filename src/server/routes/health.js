/**
 * GET /api/health: the one route that answers anybody, local or remote.
 * It says only whether the process is alive and its database is reachable.
 */
export function healthRoutes(app, { db }) {
  app.get('/api/health', async (_req, reply) => {
    try {
      db.prepare('SELECT 1 AS ok').get();
    } catch {
      return reply.code(503).send({ ok: false });
    }
    return { ok: true };
  });
}
