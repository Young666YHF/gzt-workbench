import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LOCAL, PASSPHRASE, boot, client, setTestPassphrase } from '../helpers/app.js';
import { fixture } from '../helpers.js';

/** A build as the tests need it: the shell and one hashed file, and optionally the manifest, the service worker and the icons. `name` picks the folder: nothing here is deleted, so a build that is to lack a file needs a folder of its own. */
function fakeDist({ manifest = false, worker = false, icons = false } = {}, name = 'dist') {
  const dist = fixture(name);
  mkdirSync(path.join(dist, 'assets'), { recursive: true });
  writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>gzt</title>');
  writeFileSync(path.join(dist, 'assets', 'app-abc123.js'), 'console.log(1)');
  if (manifest) writeFileSync(path.join(dist, 'manifest.webmanifest'), '{"name":"gzt"}');
  if (worker) writeFileSync(path.join(dist, 'sw.js'), 'self.addEventListener("fetch", () => {});');
  if (icons) {
    mkdirSync(path.join(dist, 'icons'), { recursive: true });
    writeFileSync(path.join(dist, 'icons', 'icon-192.png'), 'a png');
    writeFileSync(path.join(dist, 'icons', 'icon-512.png'), 'a png');
  }
  return dist;
}

test('hashed assets are immutable; the index and app routes are never cached; unknown API paths are 404', async (t) => {
  const { app, db } = await boot(t, { staticDir: fakeDist() });
  const index = await app.inject({ method: 'GET', url: '/', headers: LOCAL });
  assert.equal(index.statusCode, 200);
  assert.equal(index.headers['cache-control'], 'no-store');
  assert.match(index.headers['content-security-policy'], /default-src 'self'/);
  const asset = await app.inject({ method: 'GET', url: '/assets/app-abc123.js', headers: LOCAL });
  assert.equal(asset.statusCode, 200);
  assert.match(asset.headers['cache-control'], /immutable/);
  const route = await app.inject({ method: 'GET', url: '/system', headers: LOCAL });
  assert.equal(route.statusCode, 200);
  assert.equal(route.body, index.body);
  // Static files need no session, but the origin rule still applies to them.
  assert.equal((await app.inject({ method: 'GET', url: '/', headers: { host: 'evil.example' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/assets/app-abc123.js', headers: { host: 'evil.example' } })).statusCode, 403);
  // A missing asset is a 404, not the app shell.
  assert.equal((await app.inject({ method: 'GET', url: '/assets/missing-123.js', headers: LOCAL })).statusCode, 404);
  // An unknown API path is still an API path: anonymous callers are refused, signed-in ones get a JSON 404.
  assert.equal((await app.inject({ method: 'GET', url: '/api/nope', headers: LOCAL })).statusCode, 401);
  setTestPassphrase(db);
  const c = client(app);
  assert.equal((await c.post('/api/auth/login', { passphrase: PASSPHRASE })).statusCode, 200);
  const missing = await c.get('/api/nope');
  assert.equal(missing.statusCode, 404);
  assert.deepEqual(missing.json(), { error: 'not found' });
});

test('a missing file is a 404, not the app shell', async (t) => {
  const { app } = await boot(t, { staticDir: fakeDist() });
  for (const url of ['/favicon.ico', '/apple-touch-icon.png', '/assets/missing.js']) {
    const res = await app.inject({ method: 'GET', url, headers: LOCAL });
    assert.equal(res.statusCode, 404, url);
  }
});

test('without a build the root route says so and the API still works', async (t) => {
  const { app } = await boot(t, { staticDir: path.join(fixture('dist'), 'not-built') });
  const res = await app.inject({ method: 'GET', url: '/', headers: LOCAL });
  assert.equal(res.statusCode, 503);
  assert.equal((await app.inject({ method: 'GET', url: '/api/health', headers: LOCAL })).statusCode, 200);
});

test('the manifest, the service worker and the icons are served from the build, each with its own caching', async (t) => {
  const { app } = await boot(t, { staticDir: fakeDist({ manifest: true, worker: true, icons: true }) });
  const manifest = await app.inject({ url: '/manifest.webmanifest', headers: LOCAL });
  assert.equal(manifest.statusCode, 200);
  assert.match(manifest.headers['content-type'], /application\/manifest\+json/);
  assert.equal(manifest.headers['cache-control'], 'no-cache');
  const worker = await app.inject({ url: '/sw.js', headers: LOCAL });
  assert.deepEqual([worker.statusCode, worker.headers['cache-control']], [200, 'no-cache']);
  assert.match(worker.headers['content-type'], /javascript/);
  const icon = await app.inject({ url: '/icons/icon-192.png', headers: LOCAL });
  assert.equal(icon.statusCode, 200);
  assert.equal(icon.headers['content-type'], 'image/png');
  assert.match(icon.headers['cache-control'], /max-age=2592000/);
  assert.equal((await app.inject({ url: '/icons/icon-512.png', headers: LOCAL })).statusCode, 200);
  // Static files need no session, but the origin rule still applies to them.
  assert.equal((await app.inject({ url: '/sw.js', headers: { host: 'evil.example' } })).statusCode, 403);
  assert.equal((await app.inject({ url: '/manifest.webmanifest', headers: { host: 'evil.example' } })).statusCode, 403);
  // A build without them answers 404, as before. (Another folder: nothing here is deleted.)
  const bare = await boot(t, { staticDir: fakeDist({}, 'dist-without-worker') });
  for (const url of ['/sw.js', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png']) {
    assert.equal((await bare.app.inject({ url, headers: LOCAL })).statusCode, 404, url);
  }
});
