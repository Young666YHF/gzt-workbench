import { channelView } from './system.js';

/**
 * The stream of events: the one address a page keeps open to be told what
 * happens as it happens (see `events.js` for what a stream is made of).
 *
 * It is registered inside the plugin of `app.js` that insists on the session:
 * only a page that is signed in is told anything.
 *
 * A page that connects is told at once, to that page alone, how the sync of
 * each channel is going, as the system page shows it: it starts from what is
 * written down, and what comes after is what changed.
 *
 * The address answers to GET only. Asked about (HEAD), it is not there: a
 * stream that is begun and never written to would hold a place for good.
 */

/** The address of the stream of events. */
export function eventsRoutes(app, ctx) {
  const { hub, channels, now, carry = () => {} } = ctx;

  app.get('/api/events', { exposeHeadRoute: false }, async (req, reply) => {
    if (hub === undefined) return reply.code(503).send({ error: 'events unavailable' });
    // What every answer carries is put on the bare response before the stream begins: after that nothing can be added to it.
    carry(reply);
    // The stream is begun on the bare response, and it does not end until the page goes away or the workbench stops.
    // Begun only when there is room and a connection: refused, the answer is Fastify's as any other refusal is.
    const stream = hub.add(reply.raw);
    if (stream === null) return reply.code(503).send({ error: 'too many streams' });
    reply.hijack();
    // What is going on now is for this page alone: the pages already listening were told when they connected.
    for (const state of channels === undefined ? [] : channels()) stream.publish('sync.status', channelView(state, now));
    return undefined;
  });
}
