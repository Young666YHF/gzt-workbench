/**
 * The stream of events of a workbench on a real port, as a page reads it:
 * frames of `event:` and `data:` lines, each ended by an empty line.
 */

/**
 * Opens the stream of events of the workbench on `port`. `cookie` is what a
 * page that is signed in sends; without it the workbench answers 401.
 * @param {number} port
 * @param {string} [cookie]
 * @returns {Promise<Response>}
 */
export async function openEvents(port, cookie) {
  return fetch(`http://127.0.0.1:${port}/api/events`, { headers: cookie === undefined ? {} : { cookie } });
}

/**
 * What a frame says: the name of the event and its data. A line that only
 * keeps the stream open (`: keep-alive`) has a comment and no event; so has the
 * first line of a stream, which says when to ask again (`retry`).
 * @param {string} text one frame, with the empty line that ends it
 */
export function frameOf(text) {
  const frame = { event: null, data: null, comment: null, lines: text.split('\n').filter(Boolean) };
  for (const line of frame.lines) {
    if (line.startsWith(':')) frame.comment = line.slice(1).trim();
    else if (line.startsWith('event:')) frame.event = line.slice(6).trim();
    else if (line.startsWith('data:')) frame.data = JSON.parse(line.slice(5).trim());
  }
  return frame;
}

/**
 * Reads a stream of events a page has opened, frame by frame. Several frames
 * may come in one piece of the stream, and one in several: the reader keeps
 * what is cut in between.
 * @param {Response} res the answer of `/api/events`
 * @param {{ timeoutMs?: number }} [options] how long to wait for the frames asked for
 */
export function frameReader(res, { timeoutMs = 10000 } = {}) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  /** What has come of the stream that is not a whole frame yet. */
  let pending = '';
  /** Every frame taken so far. */
  const soFar = [];

  return {
    soFar,
    /** The next `count` frames, after those taken already. Throws when they do not come in time, or when the stream ends first. */
    async take(count) {
      const wanted = soFar.length + count;
      const deadline = Date.now() + timeoutMs;
      while (soFar.length < wanted) {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`only ${soFar.length} of ${count} frame(s) came; the last of the stream: ${JSON.stringify(pending.slice(-300))}`);
        let wait;
        const chunk = await Promise.race([reader.read(), new Promise((resolve) => { wait = setTimeout(() => resolve(null), left); })]);
        clearTimeout(wait);
        if (chunk === null) continue;
        if (chunk.done) throw new Error(`the stream ended after ${soFar.length} of ${count} frame(s); the last of the stream: ${JSON.stringify(pending.slice(-300))}`);
        pending += decoder.decode(chunk.value, { stream: true });
        for (let cut = pending.indexOf('\n\n'); cut !== -1; cut = pending.indexOf('\n\n')) {
          soFar.push(frameOf(pending.slice(0, cut + 2)));
          pending = pending.slice(cut + 2);
        }
      }
      return soFar.slice(-count);
    },
    /** The next piece of the stream as it is: `done` once the workbench has ended the stream. */
    read: () => reader.read(),
    /** Closes the stream from the side of the page. */
    cancel: () => reader.cancel(),
  };
}
