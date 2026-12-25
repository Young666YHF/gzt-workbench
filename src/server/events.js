/**
 * What the pages are told as it happens: one place where the workbench
 * publishes its events, and the streams that receive them.
 *
 * A stream is the answer to a page that asked for `/api/events` and that
 * never ends while the page is open: a stream of events in the form browsers
 * read (Server-Sent Events). Each frame is the name of an event on one line
 * and its data as one line of JSON, then an empty line. What is in the data
 * is the business of whoever publishes; here it is only carried.
 *
 * Not more than a few streams are kept: each is a connection held open, and a
 * page needs one. A connection that went away is let go of as soon as it is
 * written to, or as soon as it says it closed, whichever comes first; nothing
 * here ever throws for a page that is gone.
 */

/** How often a line is written to every stream, so that nothing between the workbench and the page takes an idle connection for a dead one. */
const DEFAULT_KEEP_ALIVE_MS = 25000;
/** The most streams at once: one to a page, and a few pages open. */
const DEFAULT_MAX_STREAMS = 8;
/** What a browser that lost the stream waits before it asks again. */
const RETRY_MS = 3000;
/** What is given for a connection that went as its answer began: it is told nothing, and nothing is written to it. */
const DEAD = Object.freeze({
  publish() {},
});

/**
 * @param {{ setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout, keepAliveMs?: number, maxStreams?: number }} [options]
 *   how time is kept: a test puts timers of its own in their place
 */
export function createEventHub({ setTimer = setTimeout, clearTimer = clearTimeout, keepAliveMs = DEFAULT_KEEP_ALIVE_MS, maxStreams = DEFAULT_MAX_STREAMS } = {}) {
  /** The responses of the pages listening. */
  const streams = new Set();
  /** The timer of the next line that keeps the streams open, while there are streams. */
  let timer = null;
  let closed = false;

  const stopTimer = () => {
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
  };

  const armTimer = () => {
    if (timer !== null || streams.size === 0) return;
    timer = setTimer(() => {
      timer = null;
      for (const res of [...streams]) write(res, ': keep-alive\n');
      armTimer();
    }, keepAliveMs);
  };

  /** Takes a stream away, and stops asking for time when it was the last. */
  const drop = (res) => {
    if (!streams.delete(res)) return;
    res.removeListener('close', gone);
    if (streams.size === 0) stopTimer();
  };

  /** Said by a response when its connection is gone. */
  function gone() {
    drop(this);
  }

  /**
   * Writes to one stream. A stream that cannot be written to any more is taken away instead, and nothing is thrown.
   * @param {import('node:http').ServerResponse} res
   * @param {string} piece
   */
  const write = (res, piece) => {
    if (res.writableEnded || res.destroyed) {
      drop(res);
      return;
    }
    try {
      res.write(piece);
    } catch {
      drop(res);
    }
  };

  /** One frame: the name of the event on a line, its data as one line of JSON, and the empty line that ends it. */
  const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  return {
    /**
     * Begins a stream on a response that has said nothing yet: its headers, and when to ask again.
     *
     * Null when there is no stream: as many are kept as are taken, the hub is
     * closed, or the connection is gone already. Nothing is written then, and
     * the caller answers as it answers any other refusal.
     *
     * If the connection goes after the answer began, what is given is a
     * stream that says nothing: an answer has begun, so no other may follow it.
     *
     * @param {import('node:http').ServerResponse} res
     * @returns {{ publish(event: string, data: unknown): void } | null} with which this one stream alone is told something
     */
    add(res) {
      if (closed || streams.size >= maxStreams) return null;
      // A connection that is gone already is no stream.
      if (res.writableEnded || res.destroyed) return null;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
      try {
        res.write(`retry: ${RETRY_MS}\n`);
      } catch {
        // The connection went between the look and the word.
        res.destroy();
        return DEAD;
      }
      // The page went away: its stream is let go of before anything more is written to it.
      res.on('close', gone);
      streams.add(res);
      armTimer();
      return { publish: (event, data) => write(res, frame(event, data)) };
    },
    /** Tells every stream. @param {string} event @param {unknown} data */
    publish(event, data) {
      const piece = frame(event, data);
      for (const res of [...streams]) write(res, piece);
    },
    /** How many streams are open. */
    size: () => streams.size,
    /**
     * Ends every stream and stops the timer. The hub takes in nothing after it.
     *
     * Resolves once every stream is gone from its connection too: the one
     * who closes the server next does not wait on a stream that is ended
     * but not yet gone.
     * @returns {Promise<void>}
     */
    close() {
      closed = true;
      stopTimer();
      const left = [...streams];
      const gone = left.map((res) =>
        new Promise((resolve) => {
          if (res.destroyed) {
            resolve();
          } else {
            res.once('close', resolve);
            try {
              res.end();
            } catch {
              // the connection was already gone
              res.off('close', resolve);
              resolve();
            }
          }
        }),
      );
      for (const res of left) drop(res);
      return Promise.all(gone).then(() => undefined);
    },
  };
}
