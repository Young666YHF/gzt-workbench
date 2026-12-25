import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { apiDelete, apiGet, apiPatch, apiPost, ApiError, NotAuthenticatedError } from '../../web/src/lib/api.ts';

/** A small stand-in for the workbench API. It records each request and answers as told, in order. */
async function fakeApi(t, replies) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const reply = replies.shift() ?? { status: 200, body: {} };
      res.writeHead(reply.status, { 'content-type': reply.raw === undefined ? 'application/json' : 'text/plain' });
      res.end(reply.raw === undefined ? JSON.stringify(reply.body) : reply.raw);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: (path) => `http://127.0.0.1:${server.address().port}${path}`, seen };
}

test('apiGet sends the X-Gzt header and returns the parsed body', async (t) => {
  const api = await fakeApi(t, [{ status: 200, body: { ok: true } }]);
  assert.deepEqual(await apiGet(api.url('/api/x')), { ok: true });
  assert.equal(api.seen[0].method, 'GET');
  assert.equal(api.seen[0].headers['x-gzt'], '1');
});

test('apiPost sends JSON, the X-Gzt header and the CSRF token', async (t) => {
  const api = await fakeApi(t, [{ status: 200, body: { authenticated: false } }]);
  assert.deepEqual(await apiPost(api.url('/api/auth/logout'), { a: 1 }, 'token-123'), { authenticated: false });
  const sent = api.seen[0];
  assert.equal(sent.method, 'POST');
  assert.equal(sent.body, '{"a":1}');
  assert.match(sent.headers['content-type'], /^application\/json/);
  assert.equal(sent.headers['x-gzt'], '1');
  assert.equal(sent.headers['x-csrf-token'], 'token-123');
});

test('a 401 raises NotAuthenticatedError, carrying the code the server gave', async (t) => {
  const api = await fakeApi(t, [{ status: 401, body: { error: 'unauthenticated' } }, { status: 401, body: { error: 'bad passphrase' } }]);
  await assert.rejects(apiGet(api.url('/api/system/status')), (err) => err instanceof NotAuthenticatedError && err.code === 'unauthenticated');
  await assert.rejects(apiPost(api.url('/api/auth/login'), {}, 'token'), (err) => err instanceof NotAuthenticatedError && err.code === 'bad passphrase');
});

test('a login delay is an ApiError naming the seconds to wait', async (t) => {
  const api = await fakeApi(t, [{ status: 429, body: { error: 'delayed', retryAfterSec: 42 } }]);
  await assert.rejects(apiPost(api.url('/api/auth/login'), {}, 'token'), (err) => (
    err instanceof ApiError && !(err instanceof NotAuthenticatedError) && err.status === 429 && err.code === 'delayed' && err.retryAfterSec === 42
  ));
});

test('every other refusal keeps its status and code, with or without a JSON body', async (t) => {
  const api = await fakeApi(t, [{ status: 403, body: { error: 'csrf' } }, { status: 503, raw: 'Service Unavailable' }]);
  await assert.rejects(apiPost(api.url('/api/auth/logout'), {}, 'stale'), (err) => err instanceof ApiError && err.status === 403 && err.code === 'csrf');
  await assert.rejects(apiGet(api.url('/api/health')), (err) => err instanceof ApiError && err.status === 503 && err.code === '');
});

test('every request that changes something is JSON and carries the token, with nothing to say too', async (t) => {
  const api = await fakeApi(t, [{ status: 200, body: { pinned: 1 } }, { status: 200, body: { starred: false } }, { status: 200, body: { authenticated: false } }]);
  assert.deepEqual(await apiPatch(api.url('/api/conversations/7'), { pinned: 1 }, 'tok'), { pinned: 1 });
  assert.deepEqual(await apiDelete(api.url('/api/star/9'), 'tok'), { starred: false });
  await apiPost(api.url('/api/auth/logout'), undefined, 'tok');
  assert.deepEqual(
    api.seen.map((one) => [one.method, one.body, one.headers['content-type'], one.headers['x-csrf-token'], one.headers['x-gzt']]),
    [
      ['PATCH', '{"pinned":1}', 'application/json', 'tok', '1'],
      ['DELETE', '{}', 'application/json', 'tok', '1'],
      ['POST', '{}', 'application/json', 'tok', '1'],
    ],
  );
});

test('a call given up on is given up as such, and is not a failure of the workbench', async (t) => {
  const api = await fakeApi(t, [{ status: 200, body: { late: true } }]);
  const control = new AbortController();
  const asking = apiPost(api.url('/api/search'), { q: '报表' }, 'tok', { signal: control.signal });
  control.abort();
  await assert.rejects(asking, (err) => err instanceof Error && err.name === 'AbortError');
});
