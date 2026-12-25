/*
 * The workbench's service worker. It keeps the shell (the one page every
 * address of the workbench answers with) and the hashed files under
 * /assets/, so that the workbench opens from a home screen while this
 * computer has no network.
 *
 * It has nothing to do with the data. Every request under /api/ is left to
 * the browser, whatever its method, as is every request that is not a GET of
 * this origin: data kept in a cache would be stale at best, and readable
 * from the cache without a session at worst. The shell holds no data, and
 * the sign-in page is the shell.
 *
 * A hashed file is answered from the cache when it is there and fetched
 * (then kept) when it is not. A page is asked of the network first; when the
 * network is down the page kept is answered. The page kept is the newest
 * that came, and the files of the page before it are dropped, so that what
 * is kept does not grow with every build.
 */

/** Where the page is kept, under the address every address of the workbench shares. */
const SHELL = '/';
const CACHE = 'gzt-shell-v1';

/**
 * What the page kept carries with it of the answer it came in. With the
 * workbench not answering, the page that opens is this one; the policy every
 * answer of the workbench has is held to it then as at any other time. What
 * is the answer's alone (a cookie, how long it may be kept) is not.
 */
const PAGE_HEADERS = ['content-security-policy', 'x-content-type-options', 'referrer-policy', 'permissions-policy', 'x-frame-options'];

/**
 * The path of an address as the workbench reads it: decoded, as its router
 * does before it tells one address from another. A path that cannot be
 * decoded is taken as it is written, as the workbench takes it.
 */
function pathOf(url) {
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname;
  }
}

// A new worker takes over at once from the one before it: the workbench is one page a person opens, not a site of many tabs that must finish what they were doing on the old one.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // The data is left alone under any spelling of its address, as the workbench's own router reads it.
  if (url.origin !== self.location.origin || pathOf(url).startsWith('/api/')) return;
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cachedFirst(request));
    return;
  }
  // Only a page is answered with the page kept: a file of its own (an icon, the manifest) is left to the browser.
  if (request.mode === 'navigate') event.respondWith(networkFirst(request));
});

/** A file of the build: from the cache when it is kept, else from the network, and kept there when the workbench has it. */
async function cachedFirst(request) {
  const cache = await self.caches.open(CACHE);
  const kept = await cache.match(request);
  if (kept !== undefined) return kept;
  const answer = await self.fetch(request);
  // What the workbench does not have is not kept: it is asked for again.
  if (answer.ok) await cache.put(request, answer.clone());
  return answer;
}

/**
 * A page: from the network while it answers, and kept as it comes; the page
 * kept when it does not. Only an answer that is a page is kept: the
 * worker's own file, the manifest, or something the workbench answers as
 * data, opened in a tab, is shown there and forgotten, and takes neither the
 * page's place nor its files away.
 */
async function networkFirst(request) {
  const cache = await self.caches.open(CACHE);
  try {
    const answer = await self.fetch(request);
    if (answer.ok && (answer.headers.get('content-type') ?? '').toLowerCase().startsWith('text/html')) await keepPage(cache, answer.clone());
    return answer;
  } catch {
    return (await cache.match(SHELL)) ?? Response.error();
  }
}

/** Keeps the page as it came, in place of the one kept before, and drops the files the page before it named and this one does not. */
async function keepPage(cache, page) {
  const html = await page.text();
  const headers = { 'content-type': 'text/html; charset=utf-8' };
  for (const name of PAGE_HEADERS) {
    const value = page.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  await cache.put(SHELL, new Response(html, { headers }));
  const named = new Set([...html.matchAll(/\/assets\/[^\s"'<>)]+/g)].map(([at]) => at));
  for (const key of await cache.keys()) {
    const { pathname } = new URL(key.url);
    if (pathname.startsWith('/assets/') && !named.has(pathname)) await cache.delete(key);
  }
}
