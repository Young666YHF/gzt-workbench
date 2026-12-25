/**
 * One stream of events, as every page shares it.
 *
 * The workbench tells how the sync of each channel is going, and when
 * messages came, over `/api/events` (see `src/server/routes/events.js`). A
 * page asks here for the events it cares about, and is told each one parsed.
 *
 * Nothing here is thrown at a page: a frame that is not JSON reaches nobody,
 * a listener that fails does not keep the others from hearing the frame, and
 * a stream that cannot be opened is simply one nobody hears. The browser
 * tries the stream again by itself when it drops. A stream the workbench
 * refused (it has eight, and none to spare for a ninth tab) the browser gives
 * up for good: that one is asked for again here after a while.
 */

export type Handler = (data: unknown) => void;

/** What carries the stream: the browser's EventSource, or whatever a test puts in its place. `readyState` is EventSource's own (0 while it connects, 1 open, 2 given up for good). */
export type Source = new (url: string) => {
  addEventListener(name: string, handler: (event: { data: string }) => void): void;
  removeEventListener(name: string, handler: (event: { data: string }) => void): void;
  close(): void;
  readyState?: number;
};

/** How long to wait before a stream the workbench refused is asked for again: long enough for a tab that holds one to be closed, short enough for the page to follow what comes before long. */
export const ASK_AGAIN_MS = 30000;

/** EventSource's own word for a source it will not try again. */
const GIVEN_UP = 2;

export type EventStream = {
  /**
   * Has `handler` told of each event of this name; gives back what ends that.
   * Under `STREAM_OPENED` it is told whenever the stream is up again after it dropped.
   */
  on(name: string, handler: Handler): () => void;
  close(): void;
};

/**
 * The name under which a page hears that the stream is up again after it
 * dropped: what came while it was down is for the page to ask for again. Its
 * first opening is no news (a page reads what it needs when it comes on
 * screen), and is not told.
 */
export const STREAM_OPENED = 'stream.open';

const tell = (handlers: Set<Handler>, data: unknown): void => {
  for (const one of [...handlers]) {
    try {
      one(data);
    } catch {
      // a listener's failure is not the stream's
    }
  }
};

export function createEventStream(url: string, Source: Source = EventSource): EventStream {
  /** By event name: who is told, and the one listener the source knows for them all (`listener`). */
  const listened = new Map<string, { handlers: Set<Handler>; listener: (event: { data: string }) => void }>();
  const opened: Set<Handler> = new Set();
  let dropped = false;
  let open = true;
  let source: InstanceType<Source> | null = null;
  let again: ReturnType<typeof setTimeout> | null = null;

  // The source says "open" and "error" with nothing in their data: what is passed on is an empty answer, for the fact alone.
  const onOpen = () => {
    if (!dropped) return;
    dropped = false;
    tell(opened, {});
  };
  const onError = () => {
    dropped = true;
    // A source the browser gave up is tried by nobody unless it is tried here; one that only dropped is the browser's to try again.
    if (!open || again !== null || source?.readyState !== GIVEN_UP) return;
    again = setTimeout(connect, ASK_AGAIN_MS);
  };
  /** Makes the source and listens to it, with all that is listened for. */
  const connect = () => {
    again = null;
    if (!open) return;
    source?.close();
    try {
      source = new Source(url);
    } catch {
      // Nobody hears anything until the browser has the stream.
      source = null;
      return;
    }
    source.addEventListener('open', onOpen);
    source.addEventListener('error', onError);
    for (const [name, { listener }] of listened) source.addEventListener(name, listener);
  };
  connect();

  const on = (name: string, handler: Handler): (() => void) => {
    if (!open) return () => {};
    if (name === STREAM_OPENED) {
      opened.add(handler);
      return () => {
        opened.delete(handler);
      };
    }
    let entry = listened.get(name);
    if (entry === undefined) {
      const handlers = new Set<Handler>();
      const listener = (event: { data: string }) => {
        let data: unknown;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        tell(handlers, data);
      };
      entry = { handlers, listener };
      listened.set(name, entry);
      source?.addEventListener(name, listener);
    }
    entry.handlers.add(handler);
    return () => {
      entry?.handlers.delete(handler);
    };
  };

  const close = (): void => {
    if (!open) return;
    open = false;
    if (again !== null) clearTimeout(again);
    again = null;
    for (const [name, { listener }] of listened) source?.removeEventListener(name, listener);
    listened.clear();
    source?.removeEventListener('open', onOpen);
    source?.removeEventListener('error', onError);
    opened.clear();
    source?.close();
  };

  return { on, close };
}
