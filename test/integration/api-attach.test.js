import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { boot, client, LOCAL, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { makeSeeder } from '../helpers/seed.js';
import { fixture, migrated } from '../helpers.js';
import { PERMISSIONS_POLICY } from '../../src/server/security.js';

const BASE = 1796300000000;
const MB = 1024 * 1024;
/** The folder files may be read from, and one that may not be. Written again each time in place: nothing is ever removed. */
const FILES = fixture('attach/api');
const OUTSIDE = fixture('attach/api-outside');
for (const dir of [FILES, OUTSIDE]) mkdirSync(dir, { recursive: true });
const write = (dir, name, content) => {
  const file = path.join(dir, name);
  writeFileSync(file, content);
  return file;
};
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0]);
const PDF = Buffer.from('%PDF-1.7\n1 0 obj\nendobj\n');
const PAGE = Buffer.from('<html><script>alert(1)</script></html>');
const VECTOR = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const PROGRAM = Buffer.from('MZ\u0000\u0000');
// "你好，世界" the way programs of this country write it.
const GB_TEXT = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0xca, 0xc0, 0xbd, 0xe7, 0x0a]);
const PADDING = Buffer.alloc(4096, 7);
const PICTURE = write(FILES, 'picture.png', PNG);
const PHOTO = write(FILES, 'photo.jpg', JPG);
const PAPER = write(FILES, 'paper.pdf', PDF);
const LIE = write(FILES, 'lie.png', PAGE);
const NOTE = write(FILES, 'note.txt', GB_TEXT);
const TOOL = write(FILES, 'tool.exe', PROGRAM);
const BIG = write(FILES, 'big.png', Buffer.concat([PNG, PADDING]));
const VECTOR_FILE = write(FILES, 'vector.svg', VECTOR);
const SECRET = write(OUTSIDE, 'secret.png', PNG);
// A page of vector pictures under the name of a picture; a program under the name of a text; an extension that is anything at all; a file with nothing in it.
const VECTOR_AS_PNG = write(FILES, 'vector.png', VECTOR);
const PROGRAM_AS_TXT = write(FILES, 'program.txt', PROGRAM);
const ODD = write(FILES, 'report.constructor', PNG);
const EMPTY = write(FILES, 'empty.bin', Buffer.alloc(0));
// In the folder above the one that may be read.
const ABOVE = write(fixture('attach'), 'api-above.png', PNG);
// A link inside the folder that leads out of it.
try {
  symlinkSync(OUTSIDE, path.join(FILES, 'escape'), 'junction');
} catch (err) {
  if (err.code !== 'EEXIST') throw err;
}
const ESCAPE = path.join(FILES, 'escape', 'secret.png');
const plain = (value) => JSON.parse(JSON.stringify(value));
const auditsOf = (db, action) => plain(db.prepare('SELECT target, detail FROM audit_log WHERE action = ? ORDER BY id').all(action));
const kindOfAnswer = (answer) => answer.headers['content-disposition']?.split('; ')[0];

/** A workbench with a session, on a database with one attachment of each case, in a folder of its own for this run. */
async function signedIn(t, { attach = {}, configOverrides = {}, access } = {}) {
  const db = migrated();
  const s = makeSeeder(db);
  const bob = s.person('Bob');
  const room = s.conversation({ title: 'Room', type: 'group' });
  const one = (name, attachments) => s.message(room, { text: `[${name}]`, from: bob, at: BASE, attachments });
  const messages = {
    picture: one('picture', [{ kind: 'image', name: 'picture.png', size: PNG.length, local_path: PICTURE }]),
    photo: one('photo', [{ kind: 'image', name: 'photo.jpg', size: JPG.length, local_path: PHOTO }]),
    paper: one('paper', [{ kind: 'file', name: 'paper.pdf', size: PDF.length, local_path: PAPER }]),
    lie: one('lie', [{ kind: 'image', name: 'lie.png', size: PAGE.length, local_path: LIE }]),
    note: one('note', [{ kind: 'file', name: 'note.txt', size: GB_TEXT.length, local_path: NOTE }]),
    tool: one('tool', [{ kind: 'file', name: 'tool.exe', size: PROGRAM.length, local_path: TOOL }]),
    vector: one('vector', [{ kind: 'file', name: 'vector.svg', size: VECTOR.length, local_path: VECTOR_FILE }]),
    missing: one('missing', [{ kind: 'image', name: 'missing.png', size: 5, local_path: path.join(FILES, 'never-downloaded.png') }]),
    // The computer never downloaded it: the row has no place at all.
    undownloaded: one('undownloaded', [{ kind: 'image', name: 'never-on-this-computer.png', size: 5 }]),
    escape: one('escape', [{ kind: 'image', name: 'secret.png', size: PNG.length, local_path: ESCAPE }]),
    outside: one('outside', [{ kind: 'image', name: 'secret.png', size: PNG.length, local_path: SECRET }]),
    big: one('big', [{ kind: 'image', name: 'big.png', size: PNG.length + PADDING.length, local_path: BIG }]),
    // No name on the row: the kind is told by the file's name on the disk.
    byPath: one('byPath', [{ kind: 'image', size: JPG.length, local_path: PHOTO }]),
    svgPng: one('svgPng', [{ kind: 'image', name: 'vector.png', size: VECTOR.length, local_path: VECTOR_AS_PNG }]),
    programTxt: one('programTxt', [{ kind: 'file', name: 'program.txt', size: PROGRAM.length, local_path: PROGRAM_AS_TXT }]),
    odd: one('odd', [{ kind: 'file', name: 'report.constructor', size: PNG.length, local_path: ODD }]),
    empty: one('empty', [{ kind: 'file', name: 'empty.bin', size: 0, local_path: EMPTY }]),
    // Not paths a file may be asked by: a share on another machine, a stream behind the name of a file, a file in the folder above.
    unc: one('unc', [{ kind: 'image', name: 'far.png', size: PNG.length, local_path: '\\\\server\\share\\far.png' }]),
    stream: one('stream', [{ kind: 'image', name: 'hidden.png', size: PNG.length, local_path: `${PICTURE}:hidden` }]),
    above: one('above', [{ kind: 'image', name: 'api-above.png', size: PNG.length, local_path: ABOVE }]),
  };
  // The one attachment of each message, by its id.
  const attachments = Object.fromEntries(Object.entries(messages).map(([name, id]) => [name, s.attachmentsOf(id)[0].id]));
  const { app } = await boot(t, {
    db,
    access,
    configOverrides: { attach: { roots: [FILES], previewMaxBytes: 20 * MB, remoteMaxBytes: 200 * MB, ...attach }, ...configOverrides },
  });
  t.after(() => db.close());
  setTestPassphrase(db);
  const c = client(app);
  const login = await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' });
  assert.equal(login.statusCode, 200);
  return { c, app, db, attachments };
}

test('a picture, a photo and a document that are what they say are shown by the browser itself', async (t) => {
  const { c, db, attachments } = await signedIn(t);
  const picture = await c.get(`/api/attach/${attachments.picture}`);
  assert.equal(picture.statusCode, 200);
  assert.equal(picture.headers['content-type'], 'image/png');
  assert.equal(picture.headers['content-disposition'], `inline; filename="picture.png"; filename*=UTF-8''picture.png`);
  assert.equal(picture.headers['accept-ranges'], 'bytes');
  assert.equal(picture.headers['cache-control'], 'no-store');
  assert.equal(picture.headers['x-content-type-options'], 'nosniff');
  // The headers every answer of the workbench carries are on this one too, and no sandbox: a sandbox would keep the browser from showing it.
  assert.match(picture.headers['content-security-policy'], /default-src 'self'/);
  assert.ok(!picture.headers['content-security-policy'].includes('sandbox'));
  assert.equal(picture.headers['permissions-policy'], PERMISSIONS_POLICY, 'though the answer is written on the bare response');
  // And the session slides with this answer as with every other: the very cookie a usual answer sends.
  const usual = await c.get('/api/conversations?limit=1');
  assert.ok(usual.headers['set-cookie'] !== undefined);
  assert.deepEqual([].concat(picture.headers['set-cookie']), [].concat(usual.headers['set-cookie']));
  assert.equal(picture.headers['content-length'], String(PNG.length));
  assert.equal(picture.rawPayload.equals(PNG), true, 'the file as it is, byte for byte');

  const photo = await c.get(`/api/attach/${attachments.photo}`);
  assert.equal(photo.headers['content-type'], 'image/jpeg');
  const paper = await c.get(`/api/attach/${attachments.paper}`);
  assert.deepEqual([paper.headers['content-type'], kindOfAnswer(paper)], ['application/pdf', 'inline']);
  assert.equal(paper.rawPayload.equals(PDF), true);
  // With no name on the row, the file is told by its name on the disk, and called by it.
  const byPath = await c.get(`/api/attach/${attachments.byPath}`);
  assert.equal(byPath.headers['content-type'], 'image/jpeg');
  assert.equal(kindOfAnswer(byPath), 'inline');
  assert.equal(byPath.headers['content-disposition'], `inline; filename="photo.jpg"; filename*=UTF-8''photo.jpg`);
  // A preview is no download: nothing is written to the audit.
  assert.deepEqual(auditsOf(db, 'attach.download'), []);
});

test('what is not what its name says, and what the browser may not show, comes as a download in a sandbox', async (t) => {
  const { c, db, attachments } = await signedIn(t);
  const answers = {};
  for (const name of ['lie', 'tool', 'vector']) {
    const answer = await c.get(`/api/attach/${attachments[name]}`);
    answers[name] = answer;
    assert.equal(answer.statusCode, 200, name);
    assert.equal(answer.headers['content-type'], 'application/octet-stream', name);
    assert.equal(kindOfAnswer(answer), 'attachment', name);
    assert.equal(answer.headers['content-security-policy'], 'sandbox', name);
    assert.equal(answer.headers['x-content-type-options'], 'nosniff', name);
    assert.equal(answer.headers['cache-control'], 'no-store', name);
  }
  const lie = answers.lie;
  assert.equal(lie.rawPayload.equals(PAGE), true, 'the file as it is: it is the browser that is kept from running it');
  // By the name the database keeps for it, not the one on the disk.
  assert.equal(lie.headers['content-disposition'], `attachment; filename="lie.png"; filename*=UTF-8''lie.png`);
  // Each download is written to the audit: which attachment, which message, what kind, what extension, how big. Never the name.
  assert.deepEqual(auditsOf(db, 'attach.download'), [
    { target: String(attachments.lie), detail: `message 4 image png ${PAGE.length}` },
    { target: String(attachments.tool), detail: `message 6 file exe ${PROGRAM.length}` },
    { target: String(attachments.vector), detail: `message 7 file svg ${VECTOR.length}` },
  ]);
});

test('a page of vector pictures under the name of a picture, a program under the name of a text, and an extension that is anything at all come as downloads in a sandbox', async (t) => {
  const { c, db, attachments } = await signedIn(t);
  for (const name of ['svgPng', 'programTxt', 'odd']) {
    const answer = await c.get(`/api/attach/${attachments[name]}`);
    assert.equal(answer.statusCode, 200, name);
    assert.equal(answer.headers['content-type'], 'application/octet-stream', name);
    assert.equal(kindOfAnswer(answer), 'attachment', name);
    assert.equal(answer.headers['content-security-policy'], 'sandbox', name);
  }
  assert.equal(auditsOf(db, 'attach.download').length, 3);
});

test('a file with nothing in it is sent whole, as nothing; no part of it can be asked for, and none is written down as sent', async (t) => {
  const { c, db, attachments } = await signedIn(t);
  const empty = await c.get(`/api/attach/${attachments.empty}`);
  assert.deepEqual([empty.statusCode, kindOfAnswer(empty), empty.headers['content-length'], empty.rawPayload.length], [200, 'attachment', '0', 0]);
  const none = await c.get(`/api/attach/${attachments.empty}`, { range: 'bytes=0-' });
  assert.equal(none.statusCode, 416);
  assert.equal(none.rawPayload.length, 0);
  // Written down once: the file that was sent, and not the part that could not be.
  assert.deepEqual(auditsOf(db, 'attach.download'), [{ target: String(attachments.empty), detail: 'message 17 file bin 0' }]);
});

test('a download of which no part can be sent is not written down as one', async (t) => {
  const { c, db, attachments } = await signedIn(t);
  const none = await c.get(`/api/attach/${attachments.tool}?download=1`, { range: 'bytes=99999-' });
  assert.equal(none.statusCode, 416);
  assert.deepEqual(auditsOf(db, 'attach.download'), [], 'nothing was sent, so nothing is written');
});

test('a share on another machine, a stream behind the name of a file, and the folder above the allowed one are refused as a file that is not there is', async (t) => {
  const { c, db, attachments } = await signedIn(t);
  const answers = [];
  for (const name of ['missing', 'unc', 'stream', 'above']) {
    const answer = await c.get(`/api/attach/${attachments[name]}`);
    assert.equal(answer.statusCode, 404, name);
    answers.push([answer.json(), Object.keys(answer.headers).sort()]);
  }
  // One answer for all: nothing says which of them is somewhere.
  for (const [body, names] of answers.slice(1)) {
    assert.deepEqual(body, { error: 'file missing' });
    assert.deepEqual(names, answers[0][1]);
  }
  assert.deepEqual(auditsOf(db, 'attach.download'), []);
});

test('a text written the other way is shown as the words it says', async (t) => {
  const { c, attachments } = await signedIn(t);
  const note = await c.get(`/api/attach/${attachments.note}`);
  assert.equal(note.statusCode, 200);
  assert.equal(note.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(kindOfAnswer(note), 'inline');
  assert.equal(note.rawPayload.toString('utf8'), '你好，世界\n');
  assert.equal(note.headers['content-length'], String(Buffer.byteLength('你好，世界\n')));
});

test('asked for as a download a picture comes as one; asked about only, nothing of the file comes; asked for a part, the part comes', async (t) => {
  const { c, db, attachments } = await signedIn(t);
  const download = await c.get(`/api/attach/${attachments.picture}?download=1`);
  assert.equal(download.statusCode, 200);
  assert.equal(kindOfAnswer(download), 'attachment');
  assert.equal(download.headers['content-security-policy'], 'sandbox');
  assert.equal(download.rawPayload.equals(PNG), true);
  assert.equal(auditsOf(db, 'attach.download').length, 1, 'and written to the audit as a download');
  // Only 0 and 1 are the word; nothing else of the address is taken.
  for (const query of ['?download=2', '?download=yes', '?else=1', '?download=1&download=0']) {
    assert.equal((await c.get(`/api/attach/${attachments.picture}${query}`)).statusCode, 400, query);
  }

  const about = await c.send('HEAD', `/api/attach/${attachments.picture}`);
  assert.equal(about.statusCode, 200);
  assert.equal(about.headers['content-type'], 'image/png');
  assert.equal(about.headers['content-length'], String(PNG.length));
  assert.equal(about.body, '');

  const part = await c.get(`/api/attach/${attachments.picture}`, { range: 'bytes=2-5' });
  assert.equal(part.statusCode, 206);
  assert.equal(part.headers['content-range'], `bytes 2-5/${PNG.length}`);
  assert.equal(part.headers['content-length'], '4');
  assert.equal(part.rawPayload.equals(PNG.subarray(2, 6)), true);
  // Past the file.
  const none = await c.get(`/api/attach/${attachments.picture}`, { range: 'bytes=9999-' });
  assert.equal(none.statusCode, 416);
  assert.equal(none.headers['content-range'], `bytes */${PNG.length}`);
  // A download in parts, as a program that takes a big file in pieces asks for it.
  const piece = await c.get(`/api/attach/${attachments.picture}?download=1`, { range: 'bytes=0-3' });
  assert.equal(piece.statusCode, 206);
  assert.equal(piece.headers['content-security-policy'], 'sandbox');
  assert.equal(auditsOf(db, 'attach.download').length, 2, 'the whole of it once, and the part of it once');

  // Asked about a download only: answered, and no download written to the audit.
  const aboutDownload = await c.send('HEAD', `/api/attach/${attachments.lie}`);
  assert.equal(aboutDownload.statusCode, 200);
  assert.equal(kindOfAnswer(aboutDownload), 'attachment');
  assert.equal(aboutDownload.body, '');
  assert.equal(auditsOf(db, 'attach.download').length, 2);
});

test('a file that is not there to be read is not found, and nothing says whether it is somewhere else', async (t) => {
  const { c, db, attachments } = await signedIn(t);
  const never = await c.get(`/api/attach/${attachments.undownloaded}`);
  assert.equal(never.statusCode, 404);
  assert.deepEqual(never.json(), { error: 'file not on this computer' });
  assert.equal(never.headers['cache-control'], 'no-store');
  // Gone from the disk, outside the folders by its path, and through a link out of them: one answer for all three.
  const answers = [];
  for (const name of ['missing', 'outside', 'escape']) {
    const answer = await c.get(`/api/attach/${attachments[name]}`);
    assert.equal(answer.statusCode, 404, name);
    answers.push([answer.statusCode, answer.json(), Object.keys(answer.headers).sort()]);
  }
  assert.deepEqual(
    answers.map(([status, body]) => [status, body]),
    [
      [404, { error: 'file missing' }],
      [404, { error: 'file missing' }],
      [404, { error: 'file missing' }],
    ],
  );
  assert.deepEqual(answers[0][2], answers[1][2]);
  assert.deepEqual(answers[0][2], answers[2][2]);
  // No attachment of that id, and no id at all.
  assert.deepEqual((await c.get('/api/attach/99999')).json(), { error: 'not found' });
  assert.equal((await c.get('/api/attach/abc')).statusCode, 400);
  assert.equal((await c.get('/api/attach/0')).statusCode, 400);
  assert.deepEqual(auditsOf(db, 'attach.download'), [], 'nothing was sent, so nothing is written');
});

test('a file too big to preview comes as a download; from elsewhere a file too big to send is refused, and its size is said', async (t) => {
  const limits = { previewMaxBytes: 100, remoteMaxBytes: 3000 };
  const { c, attachments } = await signedIn(t, { attach: limits });
  const big = await c.get(`/api/attach/${attachments.big}`);
  assert.equal(big.statusCode, 200);
  assert.equal(kindOfAnswer(big), 'attachment', 'more than a preview may be');
  assert.equal(big.headers['content-security-policy'], 'sandbox');
  // All of it: the picture and the padding.
  assert.equal(big.rawPayload.length, PNG.length + PADDING.length);
  // A small one is still shown.
  assert.equal(kindOfAnswer(await c.get(`/api/attach/${attachments.picture}`)), 'inline');

  // The same files, asked for from somewhere else: the public entrance on, and a token the verifier takes.
  const elsewhere = await signedIn(t, {
    attach: limits,
    configOverrides: { publicEntrance: { enabled: true, teamDomain: 'https://team.example.com', aud: 'gzt', email: 'me@example.com' } },
    access: { verify: async () => ({ email: 'me@example.com' }) },
  });
  const remote = client(elsewhere.app, { host: 'workbench.example', 'cf-access-jwt-assertion': 'a token the verifier takes' });
  assert.equal((await remote.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' })).statusCode, 200);
  const refused = await remote.get(`/api/attach/${elsewhere.attachments.big}`);
  assert.equal(refused.statusCode, 413);
  assert.deepEqual(plain(refused.json()), { error: 'too large', bytes: PNG.length + PADDING.length, limitBytes: 3000 });
  assert.equal(refused.headers['cache-control'], 'no-store');
  // A file that is not too big is sent from elsewhere as it is here.
  assert.equal(kindOfAnswer(await remote.get(`/api/attach/${elsewhere.attachments.picture}`)), 'inline');
  // But nothing is shown in the Explorer of this computer for someone elsewhere.
  const local = await remote.post(`/api/attach/${elsewhere.attachments.picture}/open-local`, {});
  assert.equal(local.statusCode, 403);
  assert.deepEqual(local.json(), { error: 'local only' });
});

test('the folders files may come from are the configuration\'s: where none of them holds the file, it is missing', async (t) => {
  const OTHER = fixture('attach/api-other');
  mkdirSync(OTHER, { recursive: true });
  write(OTHER, 'own.png', PNG);
  const { c, attachments } = await signedIn(t, { attach: { roots: [path.join(FILES, 'no-such-folder'), OTHER] } });
  // The folder of these files is not among the allowed ones now.
  assert.deepEqual((await c.get(`/api/attach/${attachments.picture}`)).json(), { error: 'file missing' });
});

test('at this desk a file is shown in the Explorer of the computer with its folder; a file that is not there is not', async (t) => {
  const { db, attachments } = await signedIn(t);
  const shownToTheExplorer = [];
  const { app } = await boot(t, { db, openInExplorer: (file) => shownToTheExplorer.push(file), configOverrides: { attach: { roots: [FILES] } } });
  const atDesk = client(app);
  assert.equal((await atDesk.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' })).statusCode, 200);
  const shown = await atDesk.post(`/api/attach/${attachments.picture}/open-local`, {});
  assert.equal(shown.statusCode, 200);
  assert.deepEqual(shown.json(), { opened: true });
  // The real place of the file, and nothing else, is what the Explorer is given.
  assert.equal(shownToTheExplorer.length, 1);
  assert.equal(readFileSync(shownToTheExplorer[0]).equals(PNG), true);
  // What is not on the disk, or not allowed, opens no window.
  for (const name of ['missing', 'outside', 'escape', 'undownloaded']) {
    const answer = await atDesk.post(`/api/attach/${attachments[name]}/open-local`, {});
    assert.equal(answer.statusCode, 404, name);
  }
  assert.deepEqual((await atDesk.post('/api/attach/9999/open-local', {})).json(), { error: 'not found' });
  assert.equal((await atDesk.post(`/api/attach/${attachments.picture}/open-local`, { anywhere: true })).statusCode, 400);
  assert.equal(shownToTheExplorer.length, 1);
});

test('the attachments are for a session only, and what changes something asks for the token of it', async (t) => {
  const { c, app, attachments } = await signedIn(t);
  const stranger = client(app);
  assert.equal((await stranger.get(`/api/attach/${attachments.picture}`)).statusCode, 401);
  const noToken = await c.send('POST', `/api/attach/${attachments.picture}/open-local`, '{}', { 'content-type': 'application/json', 'x-gzt': '1' });
  assert.equal(noToken.statusCode, 403);
});

test('a file is not counted against the limit of everything: nine hundred of them, whole or asked about only, leave the rest answered and spend the quota of the files', { timeout: 60000 }, async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  // Files that are not there: each is refused as such, whether asked for whole or asked about only, and none of them
  // is a request as far as the limit of everything goes (three hundred). The nine hundred and first finds the quota of the files spent.
  for (const method of ['GET', 'HEAD']) {
    for (let i = 0; i < 450; i += 1) {
      const answer = await c.send(method, '/api/attach/9999');
      assert.deepEqual([answer.statusCode, method], [404, method], `${method} file ${i + 1}`);
    }
  }
  assert.equal((await c.get('/api/attach/9999')).statusCode, 429);
  // It is the quota of the files that is spent, and it alone: the rest is answered.
  assert.equal((await c.get('/api/system/status')).statusCode, 200);
  assert.equal((await c.get('/api/conversations')).statusCode, 200);
});

test('files have a limit of their own: what opens one on this computer spends it too, and nothing else is held by it', { timeout: 60000 }, async (t) => {
  const { app, db } = await boot(t, { configOverrides: { rateLimit: { attachPerMinute: 5 } } });
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  for (let i = 0; i < 5; i += 1) assert.equal((await c.get('/api/attach/9999')).statusCode, 404, `file ${i + 1}`);
  // What opens a file on this computer spends the quota of the files, and finds it spent.
  assert.equal((await c.post('/api/attach/9999/open-local', {})).statusCode, 429);
  const refused = await c.get('/api/attach/9999');
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.headers['content-type'], 'application/json; charset=utf-8');
  // One error code like every other refusal, and the wait in a form a page can count down from.
  const { retryAfterSec, ...rest } = refused.json();
  assert.deepEqual(rest, { error: 'rate limited' });
  assert.ok(Number.isInteger(retryAfterSec) && retryAfterSec > 0 && retryAfterSec <= 60, `retryAfterSec ${retryAfterSec}`);
  assert.equal(Number(refused.headers['retry-after']), retryAfterSec);
  // The quota of the files is not the limit of everything: every other call is still answered.
  assert.equal((await c.get('/api/system/status')).statusCode, 200);
  assert.equal((await c.get('/api/conversations')).statusCode, 200);
});

test('what opens a file on this computer is counted against the limit of everything, as any other call', { timeout: 60000 }, async (t) => {
  const { app, db } = await boot(t);
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE });
  const { csrfToken } = (await c.get('/api/auth/session')).json();
  const open = () => c.send('POST', '/api/attach/9999/open-local', '{}', { 'content-type': 'application/json', 'x-gzt': '1', 'x-csrf-token': csrfToken });
  // The sign-in cost two of the three hundred (the token, and the sign-in) and the token one more; the rest are calls to open a file
  // that is not there, far under the quota of the files.
  for (let i = 0; i < 297; i += 1) assert.equal((await open()).statusCode, 404, `call ${i + 1}`);
  assert.equal((await open()).statusCode, 429);
  assert.equal((await c.get('/api/system/status')).statusCode, 429);
});
test('a file asked for without a session spends the quota of the files: the refusal is not to be had over and over for nothing', { timeout: 60000 }, async (t) => {
  const { app, db } = await boot(t, { configOverrides: { rateLimit: { attachPerMinute: 5 } } });
  // Asked straight, with no cookie at all: not even an empty one.
  const stranger = () => app.inject({ url: '/api/attach/9999', headers: { host: LOCAL.host } });
  for (let i = 0; i < 5; i += 1) {
    const answer = await stranger();
    assert.deepEqual([answer.statusCode, answer.headers['x-ratelimit-remaining']], [401, String(4 - i)], `file ${i + 1}`);
  }
  const spent = await stranger();
  assert.equal(spent.statusCode, 429);
  assert.deepEqual(Object.keys(spent.json()).sort(), ['error', 'retryAfterSec']);
  assert.deepEqual([spent.headers['x-ratelimit-limit'], spent.headers['x-ratelimit-remaining'], spent.headers['retry-after'] === String(spent.json().retryAfterSec)], ['5', '0', true]);
  // It is the quota of the files alone that is spent: the limit of everything was not touched by them.
  setTestPassphrase(db);
  const c = client(app);
  assert.equal((await c.post('/api/auth/login', { passphrase: PASSPHRASE })).statusCode, 200);
  assert.equal((await c.get('/api/system/status')).statusCode, 200);
  // From the same address a file is refused until the minute is over, and what opens one on this computer too.
  assert.equal((await c.get('/api/attach/9999')).statusCode, 429);
  const { csrfToken } = (await c.get('/api/auth/session')).json();
  const open = await c.send('POST', '/api/attach/9999/open-local', '{}', { 'content-type': 'application/json', 'x-gzt': '1', 'x-csrf-token': csrfToken });
  assert.equal(open.statusCode, 429);
});
test('a file asked for from elsewhere spends the quota of the files of that address, and of that address alone', { timeout: 60000 }, async (t) => {
  const { app } = await boot(t, {
    configOverrides: { rateLimit: { attachPerMinute: 5 }, publicEntrance: { enabled: true, teamDomain: 'https://team.example.com', aud: 'gzt', email: 'me@example.com' } },
    access: { verify: async () => ({ email: 'me@example.com' }) },
  });
  // From somewhere else, through the entrance: without a session, and with no cookie at all.
  const elsewhere = (ip) => app.inject({ url: '/api/attach/9999', headers: { host: 'workbench.example', 'cf-access-jwt-assertion': 'a token the verifier takes', 'cf-connecting-ip': ip } });
  for (let i = 0; i < 5; i += 1) {
    const answer = await elsewhere('203.0.113.9');
    assert.deepEqual([answer.statusCode, answer.headers['x-ratelimit-remaining']], [401, String(4 - i)], `file ${i + 1}`);
  }
  assert.equal((await elsewhere('203.0.113.9')).statusCode, 429);
  // Another address has a quota of its own, and so has this desk.
  assert.equal((await elsewhere('203.0.113.10')).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/attach/9999', headers: { host: LOCAL.host } })).statusCode, 401);
});
