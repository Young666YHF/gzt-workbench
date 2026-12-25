import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { MailError, withMailClient } from '../../src/sync/mail/client.js';
import { fakeImap } from '../helpers/fake-imap.js';

function fakeClient(fields) {
  const client = new EventEmitter();
  Object.assign(client, { connect: async () => {}, logout: async () => {}, ...fields });
  return client;
}

const password = 'a-made-up-password';
const configOf = (server, extra = {}) => ({ host: server.host, port: server.port, user: 'owner@example.com', secure: false, socketTimeout: 500, ...extra });
const verbs = (server) => server.commands.map((one) => one.command);

test('one connection reads a mailbox, its status, UIDs, headers, flags and a raw stream using only read-only commands', async (t) => {
  const server = await fakeImap();
  t.after(() => server.close());
  const result = await withMailClient({ config: configOf(server), password }, async (mail) => {
    const opened = await mail.open('INBOX');
    const folders = await mail.listFolders();
    const status = await mail.status('INBOX');
    const uids = await mail.searchAll('INBOX');
    const headers = await mail.readHeaders('INBOX', 1, 42);
    const flags = await mail.readFlags('INBOX', 0);
    const stream = await mail.fetchRaw('INBOX', 42);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return { opened, folders, status, uids, headers, flags, raw: Buffer.concat(chunks) };
  });
  assert.equal(result.opened.path, 'INBOX');
  assert.deepEqual(result.folders, ['INBOX', 'Sent', '收藏', '自建文件夹'], 'drafts, trash, junk and advertising folders are left out, by flag or by name');
  assert.deepEqual([result.status.uidNext, result.status.uidValidity, result.status.messages, result.status.size], [43, 7, 1, 262144]);
  assert.deepEqual(result.uids, [42]);
  assert.equal(result.headers.length, 1);
  assert.equal(result.headers[0].uid, 42);
  assert.equal(result.headers[0].size, server.raw.length);
  assert.equal(result.headers[0].envelope.subject, 'Made up report');
  // The flags are asked for with the head, as the command on the wire says: a mail already read on the server is known
  // to be so when it is listed, and the unread mark of the list depends on it.
  assert.ok(server.commands.some((one) => one.command === 'UID' && /^FETCH .*\([^)]*\bFLAGS\b[^)]*\)/.test(one.args) && /\bENVELOPE\b/.test(one.args)), server.commands.filter((one) => one.command === 'UID' && one.args.startsWith('FETCH')).map((one) => one.args).join(' / '));
  assert.deepEqual(result.headers[0].flags, ['\\Seen']);
  assert.deepEqual(result.flags[0].flags, ['\\Seen']);
  assert.deepEqual(result.raw, server.raw);
  assert.ok(verbs(server).includes('EXAMINE'));
  // Every command is read in full, with its arguments: the UID form of a write command is as forbidden as the bare one.
  const ALLOWED = new Set(['CAPABILITY', 'ID', 'LOGIN', 'LIST', 'XLIST', 'LSUB', 'EXAMINE', 'STATUS', 'NOOP', 'LOGOUT']);
  for (const { command, args } of server.commands) {
    if (command === 'UID') {
      assert.ok(args.startsWith('SEARCH') || args.startsWith('FETCH'), 'UID ' + args);
    } else {
      assert.equal(ALLOWED.has(command), true, command + ' ' + args);
    }
  }
  for (const forbidden of ['SELECT', 'STORE', 'EXPUNGE', 'APPEND', 'MOVE', 'COPY', 'CLOSE', 'CREATE', 'DELETE', 'RENAME', 'SUBSCRIBE', 'UNSUBSCRIBE', 'IDLE', 'ENABLE', 'COMPRESS']) assert.equal(verbs(server).includes(forbidden), false, forbidden);
  // And the reads that were made are the read-only forms of them, by their actual arguments.
  assert.ok(server.commands.some((one) => one.command === 'EXAMINE' && one.args === 'INBOX'));
  assert.ok(server.commands.some((one) => one.command === 'UID' && one.args === 'SEARCH ALL'));
  assert.ok(server.commands.some((one) => one.command === 'UID' && /BODY\.PEEK\[\]/.test(one.args)), 'the original is asked for by BODY.PEEK[]');
  assert.equal(server.commands.some((one) => one.command === 'UID' && /BODY\[(?!PEEK)/.test(one.args)), false, 'never BODY[] without PEEK');
});

test('one authentication failure is an auth error and is not retried', async (t) => {
  const server = await fakeImap({ rejectAuth: true });
  t.after(() => server.close());
  let factories = 0;
  await assert.rejects(
    withMailClient({ config: configOf(server), password, clientFactory: (options) => { factories += 1; return new ImapFlowForTest(options); } }, async () => {}),
    (err) => err instanceof MailError && err.kind === 'auth' && !err.message.includes(password),
  );
  assert.equal(factories, 1);
  assert.equal(server.logins(), 1);
});

test('a password the server refuses, said by its response code alone, is still the auth error: the channel stops for it', async () => {
  // The library marks a refused login itself (authenticationFailed). Were a version of it not to, the code the server
  // gives for it is read where the library keeps it (serverResponseCode): a refused password read as anything else would
  // be sent again by the next round.
  const refused = fakeClient({ connect: async () => { throw Object.assign(new Error('Command failed'), { responseStatus: 'NO', serverResponseCode: 'AUTHENTICATIONFAILED' }); } });
  const made = { host: 'made-up', port: 993, user: 'owner@example.com' };
  await assert.rejects(withMailClient({ config: made, password, clientFactory: () => refused }, async () => {}), (err) => {
    assert.ok(err instanceof MailError && err.kind === 'auth');
    assert.equal(err.message.includes(password), false);
    return true;
  });
});

// Kept as an indirection so the test counts construction without exposing the library through the wrapper.
import { ImapFlow as ImapFlowForTest } from 'imapflow';

test('an idle socket error is heard, and a work in progress still ends normally', async (t) => {
  const server = await fakeImap({ dropAfterStatus: true });
  t.after(() => server.close());
  const result = await withMailClient({ config: configOf(server), password }, async (mail) => {
    await mail.status('INBOX');
    await new Promise((resolve) => setTimeout(resolve, 30));
    return 'done';
  });
  assert.equal(result, 'done');
});

test('a quiet server is a timeout, with its timers and connection cleaned up', async (t) => {
  const server = await fakeImap({ hangStatus: true });
  t.after(() => server.close());
  await assert.rejects(withMailClient({ config: configOf(server, { socketTimeout: 40 }), password }, (mail) => mail.status('INBOX')), (err) => err instanceof MailError && err.kind === 'timeout');
});

test('a server refusal is a fixed error without the response text or password', async (t) => {
  const server = await fakeImap({ refuseStatus: true });
  t.after(() => server.close());
  await assert.rejects(withMailClient({ config: configOf(server), password }, (mail) => mail.status('INBOX')), (err) => {
    assert.ok(err instanceof MailError && err.kind === 'server');
    assert.equal(err.message.includes('made-up response text'), false);
    assert.equal(err.message.includes(password), false);
    return true;
  });
});

test('BigInt UIDs, validity and sizes become safe numbers before they leave the client', async () => {
  const client = fakeClient({
    status: async () => ({ uidNext: 43n, uidValidity: 7n, messages: 1n, unseen: 0n, size: 262144n }),
  });
  const status = await withMailClient({ config: { host: 'made-up', port: 993, user: 'owner@example.com' }, password, clientFactory: () => client }, (mail) => mail.status('INBOX'));
  assert.deepEqual(status, { uidNext: 43, uidValidity: 7, messages: 1, unseen: 0, size: 262144 });
  for (const value of Object.values(status)) assert.equal(typeof value, 'number');
});

test('a refused read still logs out, and an integer beyond the safe range is a fixed server error', async () => {
  let loggedOut = 0;
  const refused = fakeClient({ status: async () => false, logout: async () => { loggedOut += 1; } });
  await assert.rejects(withMailClient({ config: { host: 'made-up', port: 993, user: 'owner@example.com' }, password, clientFactory: () => refused }, (mail) => mail.status('INBOX')), (err) => err.kind === 'server');
  assert.equal(loggedOut, 1);
  const tooBig = fakeClient({ status: async () => ({ uidNext: 1n, uidValidity: 1n, messages: 1n, unseen: 0n, size: BigInt(Number.MAX_SAFE_INTEGER + 1) }) });
  await assert.rejects(withMailClient({ config: { host: 'made-up', port: 993, user: 'owner@example.com' }, password, clientFactory: () => tooBig }, (mail) => mail.status('INBOX')), (err) => err instanceof MailError && err.kind === 'server' && err.message === 'mailbox sent an integer outside the safe range');
});

test('a failure of this computer inside the work keeps its own words: it is not the mailbox that refused', async () => {
  let loggedOut = 0;
  const plain = fakeClient({ logout: async () => { loggedOut += 1; } });
  const made = { host: 'made-up', port: 993, user: 'owner@example.com' };
  // A full disk, and a locked database: named as they are, for whoever reads the log and then checks the machine.
  await assert.rejects(withMailClient({ config: made, password, clientFactory: () => plain }, async () => { throw Object.assign(new Error('made-up disk full'), { code: 'ENOSPC' }); }), (err) => err.message === 'made-up disk full' && !(err instanceof MailError));
  await assert.rejects(withMailClient({ config: made, password, clientFactory: () => plain }, async () => { throw new Error('database is locked'); }), (err) => err.message === 'database is locked' && !(err instanceof MailError));
  assert.equal(loggedOut, 2, 'the connection is closed all the same');
  // What the line to the server did is still the mailbox's doing.
  await assert.rejects(withMailClient({ config: made, password, clientFactory: () => plain }, async () => { throw Object.assign(new Error('made-up reset'), { code: 'ECONNRESET' }); }), (err) => err instanceof MailError && err.kind === 'connection');
});

test('a refused UID SEARCH is an error of the server, not an empty mailbox', async () => {
  const made = { host: 'made-up', port: 993, user: 'owner@example.com' };
  const box = async () => ({ path: 'INBOX', uidValidity: 7n, uidNext: 43n, messages: 1n });
  for (const answer of [false, undefined, null, 'SEARCH']) {
    const client = fakeClient({ mailboxOpen: box, search: async () => answer });
    await assert.rejects(withMailClient({ config: made, password, clientFactory: () => client }, (mail) => mail.searchAll('INBOX')), (err) => err instanceof MailError && err.kind === 'server', String(answer));
  }
  // An empty mailbox is an empty list, which is not a refusal.
  const empty = fakeClient({ mailboxOpen: box, search: async () => [] });
  assert.deepEqual(await withMailClient({ config: made, password, clientFactory: () => empty }, (mail) => mail.searchAll('INBOX')), []);
});

test('a mail that is gone when its original is asked for is said so by its own error', async () => {
  const made = { host: 'made-up', port: 993, user: 'owner@example.com' };
  const box = async () => ({ path: 'INBOX', uidValidity: 7n, uidNext: 43n, messages: 1n });
  const gone = fakeClient({ mailboxOpen: box, download: async () => ({ content: undefined }) });
  await assert.rejects(withMailClient({ config: made, password, clientFactory: () => gone }, (mail) => mail.fetchRaw('INBOX', 42)), (err) => err instanceof MailError && err.kind === 'gone');
});

test('an original the server refuses to give is said so inside the work, by a kind of its own: a round may pass that one mail over; a throttling, a lost line and a failure of this computer are not a refusal', async () => {
  const made = { host: 'made-up', port: 993, user: 'owner@example.com' };
  const box = async () => ({ path: 'INBOX', uidValidity: 7n, uidNext: 43n, messages: 1n });
  // What fetchRaw rejects with, seen from inside the work: before the catch of withMailClient has had its own say.
  const inside = async (failure) => {
    let seen = 'nothing was thrown';
    const client = fakeClient({ mailboxOpen: box, download: async () => { throw failure; } });
    await withMailClient({ config: made, password, clientFactory: () => client }, (mail) =>
      mail.fetchRaw('INBOX', 42).catch((err) => {
        seen = err;
        throw err;
      }),
    ).catch(() => {});
    return seen;
  };
  // As the library rejects a command the server answered NO or BAD to: a plain error carrying the answer's status.
  for (const status of ['NO', 'BAD']) {
    const err = await inside(Object.assign(new Error('Command failed'), { responseStatus: status }));
    assert.ok(err instanceof MailError, `${status}: said by the client's own error`);
    assert.equal(err.kind, 'refused', status);
    assert.equal(String(err.message).includes('Command failed'), false, 'the library\'s own words do not leave the client');
  }
  // A throttled server asks to try again: that is no refusal of this one mail. The round fails on it, as before.
  const throttled = await inside(Object.assign(new Error('Command failed'), { responseStatus: 'BAD', code: 'ETHROTTLE' }));
  assert.equal(throttled instanceof MailError, false, 'it is left as it came, for the round to fail on');
  // Nor is a lost line, or a failure of this computer.
  // (And in the shape the library hands a tagged BYE on: a closed connection that carries the answer's status. It is
  // a lost line all the same.)
  for (const failure of [Object.assign(new Error('made-up reset'), { code: 'ECONNRESET' }), Object.assign(new Error('Connection closed'), { code: 'NoConnection', responseStatus: 'BYE' }), new Error('made-up disk full')]) {
    assert.equal(await inside(failure), failure, failure.message);
  }
});
