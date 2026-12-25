import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const ORIGIN = 'https://127.0.0.1:17800';
const SHELL = '<!doctype html><title>gzt</title>';

/**
 * The workbench's service worker, run in a worker that is not there: `self`
 * with its listeners, a `caches` that keeps what it is given, and a `fetch`
 * that answers what the test tells it to (or nothing, when "the network is
 * down").
 */
function loadWorker() {
  const listeners = {};
  const kept = new Map();
  const fetched = [];
  let answer = () => new Response('from the network');
  // What is kept is kept by its full address, as the browser keeps it whether a string or a request names it (a string is read against the worker's own origin).
  const address = (key) => new URL(typeof key === 'string' ? key : key.url, ORIGIN).href;
  const cache = {
    match: async (key) => kept.get(address(key))?.clone(),
    put: async (key, response) => void kept.set(address(key), response.clone()),
    delete: async (key) => kept.delete(address(key)),
    keys: async () => [...kept.keys()].map((url) => ({ url })),
  };
  const worker = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (name, handler) => void (listeners[name] = handler),
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
    caches: { open: async () => cache },
    fetch: (request) => {
      fetched.push(request.url);
      return answer(request);
    },
  };
  const source = readFileSync(new URL('../../web/public/sw.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, { ...worker, self: worker, URL, Response }, { filename: 'sw.js' });

  /** Asks the worker for such a request, as the browser would. `taken` says whether it took charge of it; `answer` is what it answered, once it did. */
  const ask = (method, url, { navigate = false } = {}) => {
    const event = { request: { method, url, mode: navigate ? 'navigate' : 'no-cors' }, taken: false, answer: null };
    event.respondWith = (promise) => {
      event.taken = true;
      event.answer = promise;
    };
    listeners.fetch(event);
    return event;
  };
  return {
    ask,
    taken: (method, url, options) => ask(method, url, options).taken,
    answered: async (method, url, options) => {
      const event = ask(method, url, options);
      assert.equal(event.taken, true, `the worker left ${method} ${url} alone`);
      return event.answer;
    },
    text: async (method, url, options) => (await ask(method, url, options).answer).text(),
    fetched: () => fetched.length,
    /** What the network answers from now on; a function that throws is a network that is down. */
    network: (respond) => void (answer = respond),
    down: () => void (answer = () => Promise.reject(new TypeError('Failed to fetch'))),
    /** What is kept, by address. */
    stored: async () => (await cache.keys()).map((one) => new URL(one.url).pathname).sort(),
  };
}

test('the service worker never touches the data, caches the hashed files, and falls back for a page', async () => {
  const worker = loadWorker();
  assert.equal(worker.taken('GET', `${ORIGIN}/api/conversations?limit=50`), false);
  assert.equal(worker.taken('POST', `${ORIGIN}/api/search`), false);
  assert.equal(worker.taken('GET', `${ORIGIN}/api/events`), false);
  assert.equal(worker.taken('GET', 'https://elsewhere.example/assets/a.js'), false);
  assert.equal(worker.taken('POST', `${ORIGIN}/api/auth/login`), false);
  // An attachment opened in a tab of its own is asked as a page is: it is not the shell, and is never kept in place of it.
  assert.equal(worker.taken('GET', `${ORIGIN}/api/attach/103742`, { navigate: true }), false);
  // The workbench reads a path decoded before it tells an API address from another: so does the worker, whatever spelling the address has.
  assert.equal(worker.taken('GET', `${ORIGIN}/%61pi/system/status`, { navigate: true }), false);
  assert.equal(worker.taken('GET', `${ORIGIN}/api%2Fsystem%2Fstatus`, { navigate: true }), false);
  // A spelling that cannot be decoded is taken as it is written, as the workbench takes it: it is the address of the data all the same.
  assert.equal(worker.taken('GET', `${ORIGIN}/api/%E0%A4%A`, { navigate: true }), false);
  assert.equal(worker.taken('GET', `${ORIGIN}/assets/a-abc.js`), true);
  assert.equal(worker.taken('GET', `${ORIGIN}/inbox`, { navigate: true }), true);
  // Anything else of this origin that is not a page is left alone: an icon, the manifest.
  assert.equal(worker.taken('GET', `${ORIGIN}/icons/icon-192.png`), false);
});

test('a hashed file is asked for once and kept; what is not there is not kept', async () => {
  const worker = loadWorker();
  assert.equal(await worker.text('GET', `${ORIGIN}/assets/a-abc.js`), 'from the network');
  assert.equal(worker.fetched(), 1);
  assert.equal(await worker.text('GET', `${ORIGIN}/assets/a-abc.js`), 'from the network');
  assert.equal(worker.fetched(), 1);
  assert.deepEqual(await worker.stored(), ['/assets/a-abc.js']);
  // A file the workbench does not have is answered as missing and not kept, so that it is asked for again.
  worker.network(() => new Response('not found', { status: 404 }));
  await worker.answered('GET', `${ORIGIN}/assets/missing.js`);
  assert.deepEqual(await worker.stored(), ['/assets/a-abc.js']);
});

test('a page is asked of the network first and kept once, and is answered from what was kept when the network is down', async () => {
  const worker = loadWorker();
  worker.network(() => new Response(SHELL, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  assert.equal(await worker.text('GET', `${ORIGIN}/inbox`, { navigate: true }), SHELL);
  assert.deepEqual(await worker.stored(), ['/']);
  // Any address of the workbench is the same page, and the page kept is the newest one that came.
  const newer = '<!doctype html><title>gzt</title><script src="/assets/b-def456.js"></script>';
  worker.network(() => new Response(newer, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  await worker.answered('GET', `${ORIGIN}/c/139`, { navigate: true });
  assert.deepEqual(await worker.stored(), ['/']);
  worker.down();
  assert.equal(await worker.text('GET', `${ORIGIN}/topics/8`, { navigate: true }), newer);
});

test('the page kept carries with it the headers every answer of the workbench has, and nothing else of the answer', async () => {
  const worker = loadWorker();
  // The five the workbench sends with every answer that is a page (its policy, and what tells the browser how it may be framed).
  const policy = {
    'content-security-policy': "default-src 'self'; script-src 'self'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(), microphone=()',
    'x-frame-options': 'DENY',
  };
  worker.network(() => new Response(SHELL, { headers: { 'content-type': 'text/html; charset=utf-8', ...policy, 'cache-control': 'no-store', 'set-cookie': 'a=b' } }));
  await worker.answered('GET', `${ORIGIN}/inbox`, { navigate: true });
  worker.down();
  // With the workbench not answering, the page that opens is the one kept: the policy comes with it, for the page is held to it then as at any other time.
  const answer = await worker.answered('GET', `${ORIGIN}/inbox`, { navigate: true });
  assert.equal(await answer.text(), SHELL);
  assert.equal(answer.headers.get('content-type'), 'text/html; charset=utf-8');
  // …each of the five by name: one left out would let the page kept be framed, or ask for what the workbench never allows.
  assert.deepEqual(Object.keys(policy).map((name) => [name, answer.headers.get(name)]), Object.entries(policy));
  // …and nothing more: the kind of the page and the five, no other name.
  assert.deepEqual([...answer.headers.keys()].sort(), ['content-type', ...Object.keys(policy)].sort());
});

test('the kind of an answer is told whatever its case, and a policy the answer did not have is not written for it', async () => {
  const worker = loadWorker();
  // The workbench writes the kind in small letters; something between it and the browser may write it in others.
  worker.network(() => new Response(SHELL, { headers: { 'Content-Type': 'Text/HTML; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } }));
  await worker.answered('GET', `${ORIGIN}/inbox`, { navigate: true });
  worker.down();
  const answer = await worker.answered('GET', `${ORIGIN}/inbox`, { navigate: true });
  assert.equal(await answer.text(), SHELL);
  assert.equal(answer.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(answer.headers.get('x-content-type-options'), 'nosniff');
  // Of the policies the workbench's answers carry, this answer had one: the others are left out, not written as a word that names nothing.
  assert.equal(answer.headers.get('content-security-policy'), null);
  assert.equal(answer.headers.get('referrer-policy'), null);
});

test('an answer that is not a page is neither kept in place of the page, nor takes the files of the page away', async () => {
  const worker = loadWorker();
  worker.network(() => new Response(SHELL, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  await worker.answered('GET', `${ORIGIN}/inbox`, { navigate: true });
  await worker.answered('GET', `${ORIGIN}/assets/a-abc.js`);
  assert.deepEqual(await worker.stored(), ['/', '/assets/a-abc.js']);
  // The worker's own file or the manifest, opened in a tab of its own, and an answer of the workbench that is not a page.
  worker.network(() => new Response('self.addEventListener("fetch", () => {});', { headers: { 'content-type': 'text/javascript; charset=utf-8' } }));
  assert.equal(await worker.text('GET', `${ORIGIN}/sw.js`, { navigate: true }), 'self.addEventListener("fetch", () => {});');
  worker.network(() => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }));
  await worker.answered('GET', `${ORIGIN}/nowhere.json`, { navigate: true });
  assert.deepEqual(await worker.stored(), ['/', '/assets/a-abc.js']);
  worker.down();
  assert.equal(await worker.text('GET', `${ORIGIN}/inbox`, { navigate: true }), SHELL);
});

test('with nothing kept and the network down, the page is not answered with something else', async () => {
  const worker = loadWorker();
  worker.down();
  const answer = await worker.answered('GET', `${ORIGIN}/inbox`, { navigate: true });
  assert.equal(answer.type, 'error');
});

test('a page that the workbench could not answer is not kept in place of the one it could', async () => {
  const worker = loadWorker();
  worker.network(() => new Response(SHELL, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  await worker.answered('GET', `${ORIGIN}/`, { navigate: true });
  await worker.answered('GET', `${ORIGIN}/assets/a-abc.js`);
  // A build is being put in place: for a moment there is no page.
  worker.network(() => new Response('not built', { status: 503 }));
  await worker.answered('GET', `${ORIGIN}/`, { navigate: true });
  // …and what answers for the workbench then may say it is a page of its own: that takes neither the page's place nor its files.
  for (const status of [503, 404]) {
    const other = `<!doctype html><title>${status}</title>`;
    worker.network(() => new Response(other, { status, headers: { 'content-type': 'text/html; charset=utf-8' } }));
    assert.equal(await worker.text('GET', `${ORIGIN}/inbox`, { navigate: true }), other);
  }
  assert.deepEqual(await worker.stored(), ['/', '/assets/a-abc.js']);
  worker.down();
  assert.equal(await worker.text('GET', `${ORIGIN}/inbox`, { navigate: true }), SHELL);
});

test('a new page brings its own files, drops the ones the page before it named and no longer does, and keeps a file both name', async () => {
  const worker = loadWorker();
  const page = (files) => new Response(`${SHELL}${files.map((file) => `<script src="/assets/${file}"></script>`).join('')}`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  worker.network(() => page(['old-111.js', 'shared-000.js']));
  await worker.answered('GET', `${ORIGIN}/`, { navigate: true });
  await worker.answered('GET', `${ORIGIN}/assets/old-111.js`);
  await worker.answered('GET', `${ORIGIN}/assets/shared-000.js`);
  assert.deepEqual(await worker.stored(), ['/', '/assets/old-111.js', '/assets/shared-000.js']);
  worker.network(() => page(['new-333.js', 'shared-000.js']));
  await worker.answered('GET', `${ORIGIN}/inbox`, { navigate: true });
  // The file of the page before is not kept any more; the one both name is; the new one is kept as it is asked for.
  assert.deepEqual(await worker.stored(), ['/', '/assets/shared-000.js']);
  worker.network(() => new Response('new'));
  await worker.answered('GET', `${ORIGIN}/assets/new-333.js`);
  assert.deepEqual(await worker.stored(), ['/', '/assets/new-333.js', '/assets/shared-000.js']);
});

test('only a GET is taken charge of, even of a file under /assets/', async () => {
  const worker = loadWorker();
  assert.equal(worker.taken('HEAD', `${ORIGIN}/assets/a-abc.js`), false);
  assert.equal(worker.taken('POST', `${ORIGIN}/assets/a-abc.js`), false);
});
