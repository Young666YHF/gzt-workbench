import test from 'node:test';
import assert from 'node:assert/strict';
import { createEventHub } from '../../src/server/events.js';
import { once } from 'node:events';
import { connect } from 'node:net';
import { startServer } from '../../src/server/main.js';
import { PERMISSIONS_POLICY } from '../../src/server/security.js';
import { makeArchive } from '../helpers/archive.js';
import { makeQmxArchive } from '../helpers/qmx-archive.js';
import { boot, client, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { freePort, onFreePort } from '../helpers/live.js';
import { frameReader, openEvents } from '../helpers/streams.js';

const silent = { info() {}, warn() {}, error() {} };

/** Signs a session in on a workbench that answers on a real port. Gives what a page has: a client, and its cookie for a real connection. */
async function signedIn(server, port) {
  setTestPassphrase(server.db);
  const c = client(server.app, { host: `127.0.0.1:${port}` });
  const login = await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' });
  assert.equal(login.statusCode, 200);
  return { c, cookie: c.cookie() };
}

/** A workbench with the real sync on an archive of the tests, listening, its first import made. */
async function listening(name, t) {
  const made = makeArchive(name);
  t.after(() => made.db.close());
  made.addMessage({ text: '第一条' });
  const { result: server, port } = await onFreePort(
    name,
    (config) => startServer({ config, logger: silent }),
    (config) => {
      config.wecom.archivePath = made.file;
    },
  );
  const [first] = await server.sync.start();
  assert.equal(first.status, 'ok');
  return { server, port, made };
}

test('without a hub of events there is no stream to ask for, and without a sync to run there is no syncing to ask for', async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  const stream = await c.get('/api/events');
  assert.equal(stream.statusCode, 503);
  assert.deepEqual(stream.json(), { error: 'events unavailable' });
  const now = await c.post('/api/system/sync-now', {});
  assert.equal(now.statusCode, 503);
  assert.deepEqual(now.json(), { error: 'sync unavailable' });
});

test('sync-now waits for the runs it begins and answers with how every channel stands then; a run going on in each channel already is begun again in none', async (t) => {
  const runs = [];
  const wecom = { channel: 'wecom', status: 'ok', lastRunAt: 1, lastOkAt: 2, lastError: '', progress: 1, detail: { messages: 3, conversations: 2 } };
  const qmx = { channel: 'qmx', status: 'idle', lastRunAt: 0, lastOkAt: 0, lastError: '', progress: 0, detail: {} };
  const { app, db } = await boot(t, {
    channels: () => [wecom, qmx],
    runSync: () =>
      new Promise((resolve) => {
        runs.push('begun');
        setTimeout(() => {
          runs.push('ended');
          resolve('done');
        }, 30);
      }),
  });
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  // To a session only, and with the token of the session.
  assert.equal((await client(app).post('/api/system/sync-now', {})).statusCode, 401);
  const withoutToken = await c.send('POST', '/api/system/sync-now', '{}', { 'content-type': 'application/json', 'x-gzt': '1' });
  assert.equal(withoutToken.statusCode, 403);
  assert.deepEqual(runs, [], 'nothing was run for what was refused');
  const answer = await c.post('/api/system/sync-now', {});
  assert.equal(answer.statusCode, 200);
  assert.equal(answer.headers['cache-control'], 'no-store');
  // How every channel is going, as the system page shows it.
  assert.deepEqual(answer.json(), {
    channels: [
      { channel: 'wecom', status: 'ok', lastRunAt: 1, lastOkAt: 2, lastError: '', progress: 1, counts: { messages: 3, conversations: 2 }, archiveAgeMin: null },
      { channel: 'qmx', status: 'idle', lastRunAt: 0, lastOkAt: 0, lastError: '', progress: 0, counts: null, archiveAgeMin: null },
    ],
  });
  assert.deepEqual(runs, ['begun', 'ended'], 'answered once the runs have ended');
  // The address takes nothing.
  const extra = await c.post('/api/system/sync-now', { channel: 'wecom' });
  assert.equal(extra.statusCode, 400);
  assert.deepEqual(extra.json(), { error: 'invalid request' });
  assert.deepEqual(runs, ['begun', 'ended'], 'nothing was run for what was refused');

  // A run going on already in every channel: none is begun again, and that is said.
  const busy = await boot(t, { channels: () => [wecom], runSync: () => Promise.resolve('busy') });
  setTestPassphrase(busy.db);
  const elsewhere = client(busy.app);
  await elsewhere.post('/api/auth/login', { passphrase: PASSPHRASE });
  const refused = await elsewhere.post('/api/system/sync-now', {});
  assert.equal(refused.statusCode, 409);
  assert.deepEqual(refused.json(), { error: 'sync busy' });

  // A workbench with no channel to show is none to ask: the answer could not say how the channels are.
  const channelless = await boot(t, { runSync: () => Promise.resolve('done') });
  setTestPassphrase(channelless.db);
  const nobody = client(channelless.app);
  await nobody.post('/api/auth/login', { passphrase: PASSPHRASE });
  const notShown = await nobody.post('/api/system/sync-now', {});
  assert.deepEqual([notShown.statusCode, notShown.json()], [503, { error: 'sync unavailable' }]);
  // And one whose channels cannot run on request.
  const unable = await boot(t, { channels: () => [wecom], runSync: () => Promise.resolve('unavailable') });
  setTestPassphrase(unable.db);
  const visitor = client(unable.app);
  await visitor.post('/api/auth/login', { passphrase: PASSPHRASE });
  const notNow = await visitor.post('/api/system/sync-now', {});
  assert.deepEqual([notNow.statusCode, notNow.json()], [503, { error: 'sync unavailable' }]);
});

test('the stream of events tells a page how the channel is going and when messages came, on the real wiring', { timeout: 60000 }, async (t) => {
  const { server, port, made } = await listening('api-events', t);
  const { c, cookie } = await signedIn(server, port);
  // To a session only.
  assert.equal((await openEvents(port)).status, 401);
  const usual = await c.get('/api/system/status');
  const res = await openEvents(port, cookie);
  let stopped = false;
  try {
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.ok(res.headers.get('content-security-policy') !== null, 'with the headers every answer carries');
    assert.equal(res.headers.get('permissions-policy'), PERMISSIONS_POLICY, 'though the answer is written on the bare response');
    // And the session slides with this answer as with every other: the very cookie a usual answer sends.
    assert.equal(res.headers.getSetCookie().length, 1);
    assert.equal(res.headers.getSetCookie()[0], usual.headers['set-cookie']);
    const stream = frameReader(res);
    // The stream begins with how the channel is going at the moment, and with when to ask again should the stream be lost.
    const [opening] = await stream.take(1);
    assert.deepEqual([opening.event, opening.data], ['sync.status', (await c.get('/api/system/status')).json().channels[0]]);
    assert.equal(opening.lines[0], 'retry: 3000');

    // A run that writes a message: how the channel is going, and that a message came.
    made.addMessage({ text: '第二条' });
    const [outcome] = await server.sync.runNow();
    assert.equal(outcome.written, 1);
    const [status, came] = await stream.take(2);
    assert.deepEqual([status.event, status.data.status], ['sync.status', 'ok']);
    const conversations = [Number(server.db.prepare('SELECT conv_id FROM messages LIMIT 1').get().conv_id)];
    assert.deepEqual(came, {
      event: 'message.new',
      data: { channel: 'wecom', added: 1, conversationIds: conversations },
      comment: null,
      lines: ['event: message.new', `data: ${JSON.stringify({ channel: 'wecom', added: 1, conversationIds: conversations })}`],
    });
    assert.deepEqual(came.data.conversationIds, outcome.conversations, 'the conversations the run says it wrote to');

    // A run that writes nothing: how the channel is going, and not that a message came.
    const [quiet] = await server.sync.runNow();
    assert.equal(quiet.written, 0);
    const [only] = await stream.take(1);
    assert.deepEqual([only.event, only.data.status], ['sync.status', 'ok']);

    // "Sync now" from the page: the run is made and waited for, and its end is on the stream too.
    // The answer says how each channel stands, the channel that ran among them.
    made.addMessage({ text: '第三条' });
    const answer = await c.post('/api/system/sync-now', {});
    assert.equal(answer.statusCode, 200);
    assert.deepEqual(answer.json().channels.map((one) => one.channel), ['wecom']);
    assert.equal(answer.json().channels[0].counts.messages, 3);
    assert.deepEqual(answer.json().channels[0], (await c.get('/api/system/status')).json().channels[0]);
    await stream.take(2);
    assert.deepEqual(
      stream.soFar.map((one) => one.event),
      ['sync.status', 'sync.status', 'message.new', 'sync.status', 'sync.status', 'message.new'],
    );

    // Another page connects: it is told how the channel is going; the page already listening is not told again.
    assert.equal(server.hub.size(), 1);
    const second = frameReader(await openEvents(port, cookie));
    assert.equal((await second.take(1))[0].event, 'sync.status');
    assert.equal(server.hub.size(), 2);
    const told = await Promise.race([stream.read().then(() => 'told', () => 'ended'), new Promise((resolve) => setTimeout(() => resolve('quiet'), 600))]);
    assert.equal(told, 'quiet', 'nothing came to the first page');
    assert.equal(stream.soFar.length, 6);
    await second.cancel();
    // The page that went away is let go of when its connection closes, which takes a moment.
    const goneBy = Date.now() + 10000;
    while (server.hub.size() > 1 && Date.now() < goneBy) await new Promise((resolve) => setTimeout(resolve, 20));

    // Stopping while the page keeps its stream open: the stream is ended first, and stopping does not wait on it.
    assert.equal(server.hub.size(), 1);
    const beganAt = Date.now();
    await server.stop();
    stopped = true;
    assert.ok(Date.now() - beganAt < 3000, `stopping took ${Date.now() - beganAt} milliseconds with a stream open`);
    assert.equal(server.hub.size(), 0);
    assert.equal((await stream.read()).done, true, 'the stream was ended by the workbench');
  } finally {
    await res.body.cancel().catch(() => {});
    if (!stopped) await server.stop();
  }
});

test('no more than eight streams are kept: the ninth is refused until one of them goes', { timeout: 60000 }, async (t) => {
  const { server, port } = await listening('api-events-many', t);
  const { cookie } = await signedIn(server, port);
  const open = [];
  try {
    for (let i = 0; i < 8; i += 1) {
      const one = await openEvents(port, cookie);
      assert.equal(one.status, 200, `stream ${i + 1}`);
      open.push(one);
    }
    const ninth = await openEvents(port, cookie);
    assert.equal(ninth.status, 503);
    assert.deepEqual(await ninth.json(), { error: 'too many streams' });
    assert.equal(server.hub.size(), 8);
    // One page goes away: its stream is let go of, and there is room for another.
    await open[2].body.cancel();
    const deadline = Date.now() + 10000;
    while (server.hub.size() > 7 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(server.hub.size(), 7, 'the stream of the page that went away was let go of');
    const again = await openEvents(port, cookie);
    assert.equal(again.status, 200);
    assert.equal(server.hub.size(), 8);
  } finally {
    for (const one of open) await one.body.cancel().catch(() => {});
    await server.stop();
  }
  assert.equal(server.hub.size(), 0);
});

test('the stream is asked for as a page asks, with GET: asked about only, it is not there, and it takes no place', { timeout: 60000 }, async (t) => {
  const { server, port } = await listening('api-events-head', t);
  const { cookie } = await signedIn(server, port);
  try {
    // A HEAD that began a stream would hold one of the eight places for good: nothing is ever written to a HEAD.
    const about = await fetch(`http://127.0.0.1:${port}/api/events`, { method: 'HEAD', headers: { cookie }, signal: AbortSignal.timeout(5000) });
    assert.equal(about.status, 404);
    assert.equal((await about.arrayBuffer()).byteLength, 0, 'nothing is written to a HEAD');
    assert.equal(server.hub.size(), 0);
  } finally {
    await server.stop();
  }
});

test('the app on its own ends the streams it was given when it is closed, and does not wait on them', { timeout: 30000 }, async (t) => {
  const hub = createEventHub();
  const state = { channel: 'wecom', status: 'ok', lastRunAt: 1, lastOkAt: 2, lastError: '', progress: 1, detail: {} };
  // On a port that was free a moment ago; the files of the suite run side by side, and another may take it first: then once more on another.
  let listening = null;
  for (let attempt = 0; listening === null; attempt += 1) {
    const port = await freePort();
    const { app, db } = await boot(t, { hub, channels: () => [state], configOverrides: { port } });
    try {
      await app.listen({ host: '127.0.0.1', port });
      listening = { app, db, port };
    } catch (err) {
      if (attempt >= 2 || err.code !== 'EADDRINUSE') throw err;
    }
  }
  const { app, db, port } = listening;
  setTestPassphrase(db);
  const c = client(app, { host: `127.0.0.1:${port}` });
  await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' });
  const res = await openEvents(port, c.cookie());
  try {
    const stream = frameReader(res);
    assert.equal((await stream.take(1))[0].event, 'sync.status');
    assert.equal(hub.size(), 1);
    const beganAt = Date.now();
    await app.close();
    assert.ok(Date.now() - beganAt < 2000, `closing took ${Date.now() - beganAt} milliseconds with a stream open`);
    assert.equal(hub.size(), 0, 'the hub was closed with the app');
    assert.equal((await stream.read()).done, true, 'and the stream with it');
  } finally {
    await res.body.cancel().catch(() => {});
  }
});

test('closing does not wait on a connection that never asked for anything, as the spare ones of a browser', { timeout: 30000 }, async (t) => {
  let listening = null;
  for (let attempt = 0; listening === null; attempt += 1) {
    const port = await freePort();
    const { app } = await boot(t, { configOverrides: { port } });
    try {
      await app.listen({ host: '127.0.0.1', port });
      listening = { app, port };
    } catch (err) {
      if (attempt >= 2 || err.code !== 'EADDRINUSE') throw err;
    }
  }
  const { app, port } = listening;
  // Two spare connections, as a browser keeps for its next requests: nothing was ever asked on them.
  const spares = [];
  try {
    for (let i = 0; i < 2; i += 1) {
      const spare = connect({ host: '127.0.0.1', port });
      await once(spare, 'connect');
      spares.push(spare);
    }
    const beganAt = Date.now();
    await app.close();
    assert.ok(Date.now() - beganAt < 3000, `closing took ${Date.now() - beganAt} milliseconds with two spare connections open`);
  } finally {
    for (const spare of spares) spare.destroy();
  }
});
test('with both channels on, the stream tells of each, and "sync now" answers with how each stands', { timeout: 60000 }, async (t) => {
  const wecomArchive = makeArchive('api-events-two');
  t.after(() => wecomArchive.db.close());
  wecomArchive.addMessage({ text: '企微的一条' });
  const qmxArchive = makeQmxArchive('api-events-two');
  t.after(() => qmxArchive.db.close());
  qmxArchive.addPerson({ user_id: 'u-1001', name: '张三' });
  qmxArchive.addMessage({ text: '密信的一句', sender_id: 'u-1001' });
  const { result: server, port } = await onFreePort(
    'api-events-two',
    (config) => startServer({ config, logger: silent }),
    (config) => {
      config.wecom.archivePath = wecomArchive.file;
      config.qmx.enabled = true;
      config.qmx.archivePath = qmxArchive.file;
    },
  );
  const { c, cookie } = await signedIn(server, port);
  const res = await openEvents(port, cookie);
  // Should the test not end by itself (a frame that never comes), the workbench is stopped all the same, and the file does not hang.
  t.signal.addEventListener('abort', () => {
    void res.body.cancel().catch(() => {});
    void server.stop();
  }, { once: true });
  try {
    const stream = frameReader(res);
    // Told at once how each channel stands.
    const opening = await stream.take(2);
    assert.deepEqual(
      opening.map((one) => [one.event, one.data.channel, one.data.status]),
      [
        ['sync.status', 'wecom', 'idle'],
        ['sync.status', 'qmx', 'idle'],
      ],
    );
    const outcomes = await server.sync.start();
    assert.deepEqual(
      outcomes.map((one) => [one.status, one.written]),
      [
        ['ok', 1],
        ['ok', 1],
      ],
    );
    // Both first runs ended: how each channel stands now is told, and that messages came in each.
    const told = await stream.take(4);
    assert.deepEqual(
      told.filter((one) => one.event === 'sync.status').map((one) => one.data.channel).sort(),
      ['qmx', 'wecom'],
    );
    assert.deepEqual(
      told.filter((one) => one.event === 'message.new').map((one) => one.data.channel).sort(),
      ['qmx', 'wecom'],
    );
    // "Sync now": both are asked, and the answer says how each stands.
    wecomArchive.addMessage({ text: '第二条' });
    const answer = await c.post('/api/system/sync-now', {});
    assert.equal(answer.statusCode, 200);
    const byChannel = Object.fromEntries(answer.json().channels.map((one) => [one.channel, one]));
    assert.deepEqual(
      [byChannel.wecom.counts.messages, byChannel.qmx.counts.messages],
      [2, 1],
    );
    assert.deepEqual(answer.json().channels, (await c.get('/api/system/status')).json().channels);
  } finally {
    await res.body.cancel().catch(() => {});
    await server.stop();
  }
});
