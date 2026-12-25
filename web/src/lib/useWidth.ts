import { useEffect, useRef, useState, type RefObject } from 'react';

/**
 * The width in pixels of an element, kept up to date while it is on screen: `null` until the page has laid it out.
 *
 * A chart is drawn in the pixels of the place it stands in (a column of the page is narrow on a wide screen), so it
 * asks this first and is drawn again when the width changes. What it draws is never stretched: a bar is as thick, and
 * the type as large, as they were drawn.
 */
export function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number | null] {
  const place = useRef<T>(null);
  const [width, setWidth] = useState<number | null>(null);
  useEffect(() => {
    const element = place.current;
    if (element === null) return;
    const measure = () => setWidth(Math.round(element.getBoundingClientRect().width));
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(element);
    return () => watcher.disconnect();
  }, []);
  return [place, width];
}
