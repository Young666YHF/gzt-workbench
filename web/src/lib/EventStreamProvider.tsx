import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createEventStream, type EventStream } from './eventStream.ts';

/**
 * The one stream of events every page with a session shares, and the way a
 * page listens to it.
 *
 * The stream is opened when the provider is on screen and closed when it is
 * gone, so that a page never holds a stream of the workbench's eight by
 * itself. A page listens with `useEvent`; it is told each event of that name
 * as it comes, by the latest handler it gave.
 */
const EventContext = createContext<EventStream | null>(null);

export function EventStreamProvider({ children }: { children: ReactNode }) {
  // Made once the provider is on screen, and closed when it is not: what is made while rendering may be thrown away unmounted.
  const [stream, setStream] = useState<EventStream | null>(null);
  useEffect(() => {
    const made = createEventStream('/api/events');
    setStream(made);
    return () => made.close();
  }, []);
  return <EventContext.Provider value={stream}>{children}</EventContext.Provider>;
}

/**
 * Has `handler` told of each event of `name` while the page that asks is on screen.
 * The handler is always the latest one the page gave, so a page does not have to listen again when it changes.
 * Without a provider above (a page shown on its own) nothing is heard.
 */
export function useEvent<T = unknown>(names: string | string[], handler: (data: T) => void): void {
  const stream = useContext(EventContext);
  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  });
  // The names by their content, so that a list written in place does not listen again on every render.
  const listened = typeof names === 'string' ? names : names.join('|');
  useEffect(() => {
    if (stream === null) return;
    const offs = (typeof names === 'string' ? [names] : names).map((name) => stream.on(name, (data) => latest.current(data as T)));
    return () => {
      for (const off of offs) off();
    };
    // `listened` stands for the names.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream, listened]);
}
