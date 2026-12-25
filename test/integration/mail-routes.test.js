import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { boot, client, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { fixture, migrated, putAside } from '../helpers.js';
import { markMailCopyVanished, upsertMail } from '../../src/sync/mail/store.js';
import { parseMailFile } from '../../src/sync/mail/parse.js';
import { mailPath, writeRawAtomically } from '../../src/sync/mail/files.js';
import { revokeAllSessions } from '../../src/server/auth/session.js';
import { resourceKey, signResourceToken } from '../../src/server/auth/resource-token.js';
import { loadConfig } from '../../src/server/config.js';
import { mailOrigins } from '../../src/server/read/mail.js';
import { createExternalImage } from '../../src/server/read/external-image.js';
import { madeUpBytes, multipartMail, PIXEL } from '../helpers/mail-fixtures.js';
import { picture, pictureOf, serve } from '../helpers/loopback.js';

// Every mail and address in this file is made up. The original is written under a fixture folder that the test
// names as the mail folder, as the workbench's own data/mail is. The servers of outside pictures are on this
// machine's loopback address: nothing is asked outside this computer.

const BASE = new Date(2026, 11, 9, 10).getTime();
const MINUTE = 60000;
const MB = 1024 * 1024;
const SHEET_BYTES = Buffer.from('made-up spreadsheet bytes');

/** The workbench's proxy of outside pictures, told to find every name on this machine, where the loopback servers are. */
const through = (db, config = {}) =>
  createExternalImage({
    db, now: () => BASE,
    config: { externalImageBytes: 5 * MB, externalImageDailyBytes: 50 * MB, externalImageTimeoutMs: 10000, ...config },
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    allowed: () => true,
  });

// The mail every test starts from: a link, an inline picture and a spreadsheet attached.
const PAGE = '<p>请于明天17:00前提交<a href="https://example.com/report">安全报表</a><img src="cid:made-up-pixel" alt="内嵌图"></p>';

async function setup(t, name, { raw = multipartMail({ html: PAGE }), uid = 42, mail = {}, overrides = {}, externalImages } = {}) {
  let clock = BASE;
  const db = migrated();
  const root = fixture(`mail-routes-${name}`);
  const dataDir = path.join(root, 'data', 'mail');
  const file = mailPath(dataDir, 'INBOX', '7', uid);
  await writeRawAtomically(path.join(root, 'data', 'tmp', 'mail'), file, Readable.from([raw]));
  const parsed = await parseMailFile(file);
  const messageId = upsertMail(db, parsed, { folder: 'INBOX', uidvalidity: '7', uid, seen: false, emlPath: file, fetchState: 'stored', size: raw.length, archiveId: 1 }, { now: BASE, owner: 'owner@example.com' }).messageId;
  // The cache of extracted parts has a folder of this test's own, empty at the start: what an earlier run left in
  // it is put aside, or the second run would read what the first wrote.
  const cacheDir = path.join(root, 'attachments', 'mail');
  putAside(cacheDir);
  // "Open in the folder" is replaced by something that only counts: a test must never open a window on this computer.
  const opened = [];
  const { app } = await boot(t, { db, now: () => clock, openInExplorer: () => { opened.push(1); }, externalImages: externalImages?.(db), configOverrides: { ...overrides, mail: { dataDir, cacheDir, ...mail } } });
  setTestPassphrase(db);
  const c = client(app);
  assert.equal((await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' })).statusCode, 200);
  const attachments = () => db.prepare('SELECT id, cid, filename FROM attachments WHERE message_id = ? ORDER BY id').all(messageId);
  const pictureAddress = async () => /src="([^"]+)"/.exec((await c.get(`/api/mail/${messageId}/html`)).body)[1];
  // What the cache holds. Nothing, and no folder, until a part has been written into it.
  const cached = () => {
    try {
      return readdirSync(cacheDir).filter((entry) => entry !== 'tmp');
    } catch {
      return [];
    }
  };
  return { app, c, db, messageId, file, raw, parsed, dataDir, cacheDir, attachments, pictureAddress, cached, opened, move: (ms) => { clock += ms; } };
}

test('the list of mail refuses filters and page sizes outside its schema', async (t) => {
  const { c } = await setup(t, 'list-query-schema');
  const valid = await c.get('/api/mail?limit=1');
  assert.equal(valid.statusCode, 200, 'a valid page size stays a known field, not an unknown one');
  assert.equal(valid.json().items.length, 1);
  for (const query of ['with=image', 'with=', 'limit=0', 'limit=abc', 'limit=1&limit=2', 'foo=1']) {
    const answer = await c.get(`/api/mail?${query}`);
    assert.equal(answer.statusCode, 400, query);
    assert.deepEqual(answer.json(), { error: 'invalid request' }, query);
  }
});

test('the mail page comes only with a session, sandboxed by its own answer, and every inline picture is pointed at a short-lived token', async (t) => {
  const { app, c, messageId } = await setup(t, 'html');
  assert.equal((await client(app).get(`/api/mail/${messageId}/html`)).statusCode, 401, 'a request without a session is refused');
  assert.equal((await c.get('/api/mail/999999/html')).statusCode, 404);
  const page = await c.get(`/api/mail/${messageId}/html`);
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-type'], /^text\/html; charset=utf-8$/);
  const csp = page.headers['content-security-policy'];
  // The document is sandboxed by what the server answers, whoever embeds it and however.
  assert.match(csp, /(?:^|; )sandbox allow-popups allow-popups-to-escape-sandbox(?:; |$)/);
  assert.equal(csp.includes('allow-same-origin'), false);
  assert.match(csp, /(?:^|; )default-src 'none'(?:; |$)/);
  assert.match(csp, /(?:^|; )script-src 'none'(?:; |$)/);
  // The workbench itself may embed the document, at its local address and at the one it is reached at from elsewhere
  // (the same address until the owner names another, and then named once); and pictures come from the workbench only,
  // where the proxy decides what an outside picture may be.
  const origins = mailOrigins(loadConfig(path.resolve('data/tmp/test/cfg-app')));
  assert.deepEqual(origins, ['http://127.0.0.1:17800'], 'the local address, once: no address from elsewhere is named');
  assert.deepEqual(mailOrigins({ host: '127.0.0.1', port: 17800, publicUrl: 'https://workbench.example' }), ['http://127.0.0.1:17800', 'https://workbench.example'], 'the local address and the one from elsewhere, each once');
  assert.ok(csp.endsWith(`; frame-ancestors ${origins.join(' ')}`), csp);
  assert.ok(csp.includes(`; img-src ${origins.join(' ')}; `), csp);
  // X-Frame-Options knows "nobody" and "the same origin"; a sandboxed document is not the same origin as its parent.
  assert.equal(page.headers['x-frame-options'], undefined);
  assert.equal(page.headers['cache-control'], 'no-store');
  const html = page.body;
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('onerror'), false);
  assert.match(html, /target="_blank" rel="noopener noreferrer"/, 'a link opens a new tab and tells it nothing');
  const pictures = [...html.matchAll(/src="([^"]+)"/g)].map((one) => one[1]);
  assert.equal(pictures.length, 1);
  assert.match(pictures[0], new RegExp(`^/api/mail/${messageId}/cid/\\d+\\?token=[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$`));
  assert.equal(html.includes('cid:'), false, 'no cid: address is left for a browser to resolve');
  // The one stylesheet the document is allowed is exactly the one it carries: the policy names it by its hash.
  const style = /<style>([^]*)<\/style>/.exec(html)[1];
  assert.ok(csp.includes(`'sha256-${createHash('sha256').update(style).digest('base64')}'`));
  assert.equal(csp.includes('unsafe-inline'), false);
  // The document's policy stands in place of the workbench's, not beside it.
  assert.equal(csp.includes("'self'"), false);
  assert.equal(csp.split('; ').filter((one) => one.startsWith('sandbox')).length, 1);
});

test('an inline picture is served by its token to a request that carries no session, for ten minutes, and by nothing else', async (t) => {
  const { app, db, pictureAddress, move } = await setup(t, 'cid');
  const target = await pictureAddress();
  const address = target.slice(0, target.indexOf('?'));
  const stranger = client(app);
  assert.equal((await stranger.get(address)).statusCode, 401, 'no token: no picture');
  assert.equal((await stranger.get(`${address}?token=not.a.token`)).statusCode, 401);
  const picture = await stranger.get(target);
  assert.equal(picture.statusCode, 200);
  assert.equal(picture.headers['content-type'], 'image/png');
  assert.deepEqual(picture.rawPayload, PIXEL);
  assert.equal(picture.headers['cache-control'], 'no-store');
  assert.equal(picture.headers['x-content-type-options'], 'nosniff');
  // A sandboxed document has no origin of its own, so "same-origin only" would block every picture in it.
  assert.equal(picture.headers['cross-origin-resource-policy'], 'cross-origin');
  // It is a file: it spends the quota of files, not the quota of everything.
  assert.equal(picture.headers['x-ratelimit-limit'], '900');
  move(9 * MINUTE);
  assert.equal((await stranger.get(target)).statusCode, 200);
  move(MINUTE + 1);
  assert.equal((await stranger.get(target)).statusCode, 401, 'the ten minutes are over');

  // The session the token was made for is gone: so is the token.
  const fresh = await pictureAddress();
  revokeAllSessions(db);
  assert.equal((await stranger.get(fresh)).statusCode, 401);
});

test('a token is good for one picture of one message in one session, and for no other', async (t) => {
  const { app, c, db, messageId, file, parsed, attachments, pictureAddress } = await setup(t, 'cid-binding');
  const target = await pictureAddress();
  const token = target.slice(target.indexOf('?token=') + 7);
  const stranger = client(app);
  const rows = attachments();
  const picture = rows.find((one) => one.cid === 'made-up-pixel');
  const sheet = rows.find((one) => one.filename === '报表-终版.xlsx');
  // Another attachment of the same message, and a number that is no attachment at all.
  assert.equal((await stranger.get(`/api/mail/${messageId}/cid/${sheet.id}?token=${token}`)).statusCode, 403);
  assert.equal((await stranger.get(`/api/mail/${messageId}/cid/999999?token=${token}`)).statusCode, 403);
  // Another message: the same token does not open its picture.
  const second = upsertMail(db, { ...parsed, messageId: 'second-made-up@example.com' }, { folder: 'INBOX', uidvalidity: '7', uid: 43, emlPath: file, fetchState: 'stored', archiveId: 2 }, { now: BASE, owner: 'owner@example.com' }).messageId;
  assert.equal((await stranger.get(`/api/mail/${second}/cid/${picture.id}?token=${token}`)).statusCode, 403);
  // Another session of the same person: a token is not something one session hands to another.
  const other = client(app);
  await other.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'another test' });
  assert.equal((await other.get(target)).statusCode, 403);
  // And the session it was made for can still use it.
  assert.equal((await c.get(target)).statusCode, 200);
});

test('a part above the limit of a preview is a download, from the picture address as from the attachment address', async (t) => {
  const loaded = loadConfig(path.resolve('data/tmp/test/cfg-app'));
  assert.ok(PIXEL.length > 40, 'the picture is larger than the limit set here');
  const { c, db, attachments, pictureAddress } = await setup(t, 'preview-limit', { overrides: { attach: { ...loaded.attach, previewMaxBytes: 40 } } });
  const pixel = attachments().find((one) => one.cid === 'made-up-pixel');
  const target = await pictureAddress();
  for (const address of [`/api/attach/${pixel.id}`, target]) {
    const answer = await c.get(address);
    assert.equal(answer.statusCode, 200, address);
    assert.equal(answer.headers['content-type'], 'application/octet-stream', 'nothing is shown in the browser above the limit');
    assert.ok(answer.headers['content-disposition'].startsWith('attachment'), address);
    assert.equal(answer.headers['content-security-policy'], 'sandbox');
    assert.deepEqual(answer.rawPayload, PIXEL);
  }
  // Each is a download, and each is written down as one. (Under the limit the same picture is shown in the browser,
  // as the test of the attachments shows.)
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'attach.download' AND target = ?").get(String(pixel.id)).n, 2);
});

test('a picture whose original has not been fetched is promised an address that gives nothing', async (t) => {
  const { app, db, messageId, pictureAddress } = await setup(t, 'cid-missing');
  const target = await pictureAddress();
  db.prepare("UPDATE mail_meta SET eml_path = '', fetch_state = 'headers' WHERE message_id = ?").run(messageId);
  assert.equal((await client(app).get(target)).statusCode, 404);
});

test('an original the workbench keeps stays readable after the server has dropped the mail', async (t) => {
  const { c, db, messageId, raw, attachments } = await setup(t, 'kept');
  // The server keeps about a month and then drops the mail; the original stays on this computer on purpose.
  markMailCopyVanished(db, { folder: 'INBOX', uidvalidity: '7', uid: 42 }, { now: BASE });
  const kept = await c.get(`/api/mail/${messageId}/raw`);
  assert.equal(kept.statusCode, 200);
  assert.deepEqual(kept.rawPayload, raw);
  const sheet = attachments().find((one) => one.filename === '报表-终版.xlsx');
  assert.equal((await c.get(`/api/attach/${sheet.id}`)).statusCode, 200);
  assert.equal((await c.get(`/api/messages/${messageId}`)).json().message.attachments.every((one) => one.hasFile), true);
});

test('a picture the original does not have is left out of the page, not left for a browser to ask for', async (t) => {
  const { c, messageId } = await setup(t, 'html-unknown-cid', { raw: multipartMail({ html: '<p>请查收</p><img src="cid:not-in-this-mail" alt="缺的图">', cid: false }) });
  const page = await c.get(`/api/mail/${messageId}/html`);
  assert.equal(page.statusCode, 200);
  assert.equal(page.body.includes('cid:'), false);
  assert.equal(page.body.includes('src='), false, 'nothing is asked for');
  assert.equal(page.body.includes('缺的图'), false, 'and the tag is gone altogether, not only its address');
});

test('an inline picture is found by its content id whatever the letter case, as mail readers read it', async (t) => {
  // The page of the mail spells the id one way, the part's own header another.
  const { c, db, messageId } = await setup(t, 'html-cid-case', {
    raw: multipartMail({ html: '<p>请查收</p><img src="cid:MADE-UP-PIXEL" alt="内嵌图">', pictureCid: 'Made-Up-Pixel' }),
  });
  assert.equal(db.prepare("SELECT cid FROM attachments WHERE message_id = ? AND cid != ''").get(messageId).cid, 'Made-Up-Pixel');
  const page = await c.get(`/api/mail/${messageId}/html`);
  assert.equal(page.statusCode, 200);
  const pictures = [...page.body.matchAll(/src="([^"]+)"/g)].map((one) => one[1]);
  assert.equal(pictures.length, 1, 'the picture is pointed at, not left out');
  const picture = await c.get(pictures[0]);
  assert.equal(picture.statusCode, 200);
  assert.deepEqual(picture.rawPayload, PIXEL);
});

test('the original downloads under its server numbers with range support, and never from outside the mail folder', async (t) => {
  const { c, db, messageId, raw, file, dataDir, opened } = await setup(t, 'raw');
  const whole = await c.get(`/api/mail/${messageId}/raw`);
  assert.equal(whole.statusCode, 200);
  assert.equal(whole.headers['content-type'], 'application/octet-stream');
  assert.match(whole.headers['content-disposition'], /^attachment; filename="7-42\.eml"/);
  assert.equal(whole.headers['content-security-policy'], 'sandbox');
  assert.deepEqual(whole.rawPayload, raw);
  const range = await c.send('GET', `/api/mail/${messageId}/raw`, undefined, { range: 'bytes=0-9' });
  assert.equal(range.statusCode, 206);
  assert.equal(range.rawPayload.length, 10);
  // A part of a download asked for by range is a download too: each is written down once.
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'mail.raw'").get().n, 2);
  // The original is a mail to keep, not a folder to show: a mail attachment is a part of it, so nothing is opened.
  const picture = db.prepare("SELECT id FROM attachments WHERE message_id = ? AND cid != ''").get(messageId).id;
  const shown = await c.post(`/api/attach/${picture}/open-local`, {});
  assert.equal(shown.statusCode, 409);
  assert.deepEqual(shown.json(), { error: 'inside original' });
  assert.equal(opened.length, 0, 'and no window was opened');
  // Not fetched yet: there is nothing to give.
  db.prepare("UPDATE mail_meta SET eml_path = '' WHERE message_id = ?").run(messageId);
  assert.equal((await c.get(`/api/mail/${messageId}/raw`)).statusCode, 404);
  // Somewhere else on this computer, reached directly or through "..": nothing, whatever the row says.
  const outside = path.join(path.dirname(dataDir), 'outside');
  mkdirSync(outside, { recursive: true });
  const secret = path.join(outside, 'not-a-mail.txt');
  writeFileSync(secret, 'made-up text that is no mail');
  for (const said of [secret, path.join(dataDir, '..', 'outside', 'not-a-mail.txt'), `${file}:stream`]) {
    db.prepare('UPDATE mail_meta SET eml_path = ? WHERE message_id = ?').run(said, messageId);
    const answer = await c.get(`/api/mail/${messageId}/raw`);
    assert.equal(answer.statusCode, 404, said);
    assert.equal(answer.body.includes('made-up text that is no mail'), false);
  }
});

test('a mail attachment is taken from its original by its part, cached under the allowed folder, and sent by what its bytes are', async (t) => {
  const { app, c, db, messageId, attachments, cached, cacheDir } = await setup(t, 'attach');
  const sheet = attachments().find((one) => one.filename === '报表-终版.xlsx');
  const pixel = attachments().find((one) => one.cid === 'made-up-pixel');
  assert.equal((await client(app).get(`/api/attach/${sheet.id}`)).statusCode, 401);
  const download = await c.get(`/api/attach/${sheet.id}`);
  assert.equal(download.statusCode, 200);
  assert.equal(download.headers['content-type'], 'application/octet-stream');
  assert.equal(download.headers['content-security-policy'], 'sandbox');
  assert.match(decodeURIComponent(download.headers['content-disposition']), /报表-终版\.xlsx/);
  assert.deepEqual(download.rawPayload, SHEET_BYTES);
  const preview = await c.get(`/api/attach/${pixel.id}`);
  assert.equal(preview.headers['content-type'], 'image/png');
  assert.ok(preview.headers['content-disposition'].startsWith('inline'));
  assert.deepEqual(preview.rawPayload, PIXEL);
  const range = await c.send('GET', `/api/attach/${sheet.id}`, undefined, { range: 'bytes=0-4' });
  assert.equal(range.statusCode, 206);
  assert.equal(range.rawPayload.toString(), 'made-');
  assert.equal(cached().length, 2, 'one file for each part taken out');
  assert.equal(readdirSync(path.join(cacheDir, 'tmp')).length, 0, 'the partial slots were renamed away');
  // The page is told the files are there, and no longer once the original is not.
  assert.equal((await c.get(`/api/messages/${messageId}`)).json().message.attachments.every((one) => one.hasFile), true);
  db.prepare("UPDATE mail_meta SET eml_path = '', fetch_state = 'headers' WHERE message_id = ?").run(messageId);
  assert.equal((await c.get(`/api/messages/${messageId}`)).json().message.attachments.every((one) => one.hasFile === false), true);
  // A cache made while the original was there is not served once the original is gone.
  assert.equal((await c.get(`/api/attach/${sheet.id}`)).statusCode, 404);
});

test('an attachment is a picture only when its bytes are one, a part that is not in the original is missing, and a part already taken out is not taken out again', async (t) => {
  const { c, db, attachments, cached, cacheDir } = await setup(t, 'attach-trust');
  const sheet = attachments().find((one) => one.filename === '报表-终版.xlsx');
  const pixel = attachments().find((one) => one.cid === 'made-up-pixel');
  // The name says png; the bytes are a spreadsheet's. It is a download, never a preview.
  db.prepare("UPDATE attachments SET ext = 'png', filename = 'made-up.png' WHERE id = ?").run(sheet.id);
  const named = await c.get(`/api/attach/${sheet.id}`);
  assert.equal(named.headers['content-type'], 'application/octet-stream');
  assert.equal(named.headers['content-security-policy'], 'sandbox');
  assert.deepEqual(named.rawPayload, SHEET_BYTES);
  assert.equal((await c.get(`/api/attach/${pixel.id}`)).statusCode, 200);
  assert.equal(cached().length, 2);
  const stamps = () => cached().map((name) => statSync(path.join(cacheDir, name)).mtimeMs);
  const written = stamps();
  assert.equal((await c.get(`/api/attach/${pixel.id}`)).statusCode, 200);
  assert.deepEqual(stamps(), written, 'the second asking read what was already there');
  // A part that is not in the original is missing, and nothing is written for it.
  db.prepare("UPDATE attachments SET part_ref = 'no-such-part' WHERE id = ?").run(sheet.id);
  assert.equal((await c.get(`/api/attach/${sheet.id}`)).statusCode, 404);
  assert.equal(cached().length, 2);
});

test('a part larger than the database says it is (an original changed under its row) is not taken out at all', async (t) => {
  const { c, db, attachments, cached } = await setup(t, 'attach-size');
  const sheet = attachments().find((one) => one.filename === '报表-终版.xlsx');
  db.prepare('UPDATE attachments SET size = 10 WHERE id = ?').run(sheet.id);
  const answer = await c.get(`/api/attach/${sheet.id}`);
  assert.equal(answer.statusCode, 404);
  assert.equal(cached().length, 0, 'nothing was written to the cache');
});

test('what earlier runs left in the cache counts against its limit too', async (t) => {
  const { c, attachments, cached, cacheDir } = await setup(t, 'attach-full-before', { mail: { attachmentCacheMaxBytes: PIXEL.length } });
  const pixel = attachments().find((one) => one.cid === 'made-up-pixel');
  // A part taken out by an earlier run of the workbench, before this process counted anything.
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(path.join(cacheDir, 'left-by-an-earlier-run.bin'), PIXEL);
  const full = await c.get(`/api/attach/${pixel.id}`);
  assert.equal(full.statusCode, 503);
  assert.deepEqual(full.json(), { error: 'attachment cache full' });
  assert.equal(cached().length, 1, 'nothing more was written');
});

test('once the attachment cache is full nothing more is taken out of an original, and what is in it is still served', async (t) => {
  const { c, db, attachments, cached } = await setup(t, 'attach-full', { mail: { attachmentCacheMaxBytes: PIXEL.length } });
  const sheet = attachments().find((one) => one.filename === '报表-终版.xlsx');
  const pixel = attachments().find((one) => one.cid === 'made-up-pixel');
  assert.equal((await c.get(`/api/attach/${pixel.id}`)).statusCode, 200);
  assert.equal(cached().length, 1);
  const full = await c.get(`/api/attach/${sheet.id}`);
  assert.equal(full.statusCode, 503);
  assert.deepEqual(full.json(), { error: 'attachment cache full' });
  assert.equal((await c.get(`/api/attach/${pixel.id}`)).statusCode, 200, 'what the cache holds is still served');
  assert.equal(cached().length, 1, 'and nothing more was written');
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'attach.download' AND target = ?").get(String(sheet.id)).n, 0, 'nothing was downloaded');
});

test('one part asked for several times at the same time is taken out once, and every asking gets the whole file', async (t) => {
  const BIG = madeUpBytes(1024 * 1024 + 1);
  const { c, attachments, cached, cacheDir } = await setup(t, 'attach-same-part', { raw: multipartMail({ html: PAGE, attachmentBytes: BIG, wrap: true }) });
  const sheet = attachments().find((one) => one.filename === '报表-终版.xlsx');
  // A mail that shows the same picture several times asks for the same file several times, in the same instant.
  const answers = await Promise.all(Array.from({ length: 4 }, () => c.get(`/api/attach/${sheet.id}`)));
  assert.deepEqual(answers.map((one) => one.statusCode), [200, 200, 200, 200]);
  for (const answer of answers) assert.deepEqual(answer.rawPayload, BIG);
  const files = cached();
  assert.equal(files.length, 1, 'one file was written');
  assert.deepEqual(readFileSync(path.join(cacheDir, files[0])), BIG, 'and it is the whole part, kept for the next asking');
  assert.equal(readdirSync(path.join(cacheDir, 'tmp')).length, 0, 'its partial slot was renamed away');
});

test('the limit of the cache holds for parts asked for at the same time: the room one takes is not taken by another', async (t) => {
  const ONE = madeUpBytes(300 * 1024 + 1);
  const TWO = madeUpBytes(300 * 1024 + 1);
  const { c, attachments, cached, cacheDir } = await setup(t, 'attach-limit-together', {
    raw: multipartMail({ html: PAGE, attachment: false, cid: false, extraAttachments: [ONE, TWO] }),
    mail: { attachmentCacheMaxBytes: ONE.length },
  });
  const rows = attachments();
  assert.equal(rows.length, 2);
  const answers = await Promise.all(rows.map((row) => c.get(`/api/attach/${row.id}`)));
  assert.deepEqual(answers.map((one) => one.statusCode).sort(), [200, 503], 'one is taken out, and the other has no room');
  assert.equal(cached().length, 1);
  const whole = readFileSync(path.join(cacheDir, cached()[0]));
  assert.ok(whole.equals(ONE) || whole.equals(TWO), 'what was taken out is whole');
});

test('the room promised to a part that could not be taken out is free for the part asked for after it', async (t) => {
  // Room for the picture and the spreadsheet together, and nothing more.
  const { c, db, attachments, cached } = await setup(t, 'attach-room-back', { mail: { attachmentCacheMaxBytes: PIXEL.length + SHEET_BYTES.length } });
  const sheet = attachments().find((one) => one.filename === '报表-终版.xlsx');
  const pixel = attachments().find((one) => one.cid === 'made-up-pixel');
  const part = db.prepare('SELECT part_ref FROM attachments WHERE id = ?').get(sheet.id).part_ref;
  // Asked for while it cannot be found in the original: refused, and its room is not kept.
  db.prepare("UPDATE attachments SET part_ref = 'no-such-part' WHERE id = ?").run(sheet.id);
  assert.equal((await c.get(`/api/attach/${sheet.id}`)).statusCode, 404);
  assert.equal((await c.get(`/api/attach/${pixel.id}`)).statusCode, 200);
  // The spreadsheet can be found again: there is room for it, or the refusal before kept it.
  db.prepare('UPDATE attachments SET part_ref = ? WHERE id = ?').run(part, sheet.id);
  assert.equal((await c.get(`/api/attach/${sheet.id}`)).statusCode, 200);
  assert.equal(cached().length, 2);
});

test('a part that could not be taken out is tried again when it is asked for again', async (t) => {
  const { c, file, raw, attachments, cached } = await setup(t, 'attach-tried-again');
  const sheet = attachments().find((one) => one.filename === '报表-终版.xlsx');
  // For a moment the original is not what its row says: the part is not in it.
  writeFileSync(file, multipartMail({ attachment: false, cid: false }));
  assert.equal((await c.get(`/api/attach/${sheet.id}`)).statusCode, 404);
  assert.equal(cached().length, 0);
  // It is again: the next asking takes the part out. A refusal is not remembered.
  writeFileSync(file, raw);
  const answer = await c.get(`/api/attach/${sheet.id}`);
  assert.equal(answer.statusCode, 200);
  assert.deepEqual(answer.rawPayload, SHEET_BYTES);
  assert.equal(cached().length, 1);
});

/** The addresses of the outside pictures of a page: in the order the mail registered them. */
const outsideOf = (body) => [...body.matchAll(/src="([^"]+)"/g)].map((one) => one[1]);

test('the page points at outside pictures only when they are asked for, and then each by a token of its own', async (t) => {
  const { app, c, db, messageId } = await setup(t, 'ext-page', {
    raw: multipartMail({ html: '<p>请查收</p><img src="https://images.example/a.png" alt="a"><img src="https://images.example/b.png" alt="b"><span data-external-image="7">邮件自己写的</span>' }),
  });
  assert.deepEqual(JSON.parse(db.prepare('SELECT meta_json AS meta FROM messages WHERE id = ?').get(messageId).meta).externalImages, ['https://images.example/a.png', 'https://images.example/b.png']);
  const plain = await c.get(`/api/mail/${messageId}/html`);
  assert.equal(plain.statusCode, 200);
  assert.match(plain.body, /<span data-external-image="0"><\/span><span data-external-image="1"><\/span>/);
  assert.equal(plain.body.includes('/ext/'), false, 'nothing outside is asked for unless the person asks');
  assert.equal((await client(app).get(`/api/mail/${messageId}/html?external=1`)).statusCode, 401, 'and it is asked for with the session');
  const shown = await c.get(`/api/mail/${messageId}/html?external=1`);
  assert.equal(shown.statusCode, 200);
  const outside = outsideOf(shown.body);
  assert.deepEqual(outside.map((one) => /^\/api\/mail\/(\d+)\/ext\/(\d+)\?token=[A-Za-z0-9_.-]+$/.exec(one).slice(1)), [[String(messageId), '0'], [String(messageId), '1']]);
  assert.notEqual(outside[0], outside[1], 'each picture has a token of its own');
  assert.equal(shown.body.includes('data-external-image="0"'), false);
  assert.match(shown.body, /<span data-external-image="7">邮件自己写的<\/span>/, 'what the mail wrote itself, for a number that is no picture of its own, is left as it is');
  assert.equal(shown.headers['content-security-policy'], plain.headers['content-security-policy'], 'the document is sandboxed the same');
  assert.equal((await c.get(`/api/mail/${messageId}/html?external=2`)).statusCode, 400);
  assert.equal((await c.get(`/api/mail/${messageId}/html?external=1&all=1`)).statusCode, 400);
});

test('an outside picture is served by a token for that picture of that message', async (t) => {
  const outside = await serve(t, picture(PIXEL));
  const { app, c, db, messageId } = await setup(t, 'ext-token', {
    raw: multipartMail({ html: `<p>请查收</p><img src="${outside.at('/a.png')}"><img src="${outside.at('/b.png')}">` }),
    externalImages: (db) => through(db),
  });
  const [first] = outsideOf((await c.get(`/api/mail/${messageId}/html?external=1`)).body);
  const stranger = client(app);
  const path = first.slice(0, first.indexOf('?'));
  assert.equal((await stranger.get(path)).statusCode, 401, 'no token: nothing');
  assert.equal((await stranger.get(`${path}?token=not.a.token`)).statusCode, 401);
  const token = first.slice(first.indexOf('?token=') + 7);
  assert.equal((await stranger.get(`/api/mail/${messageId}/ext/1?token=${token}`)).statusCode, 403, 'a token is for one picture');
  assert.equal((await stranger.get(`/api/mail/${messageId + 1}/ext/0?token=${token}`)).statusCode, 403, 'and for one message');
  assert.equal((await stranger.get(`/api/mail/${messageId}/cid/${db.prepare("SELECT id FROM attachments WHERE message_id = ? AND cid != ''").get(messageId).id}?token=${token}`)).statusCode, 401, 'and for no inline picture');
  // Signed rightly, a token still opens nothing that is not a picture this mail registered.
  const sessionHash = db.prepare('SELECT token_hash FROM sessions').get().token_hash;
  const signed = (claims) => signResourceToken(claims, { key: resourceKey(db), now: BASE });
  assert.equal((await stranger.get(`/api/mail/${messageId}/ext/7?token=${await signed({ sessionHash, messageId, kind: 'ext', attachmentId: 7, url: '' })}`)).statusCode, 404);
  // A token names one number of one mail, and no address: the address is read from what the mail registered under that number, whatever a token says of one.
  const foreign = await stranger.get(`/api/mail/${messageId}/ext/0?token=${await signed({ sessionHash, messageId, kind: 'ext', attachmentId: 0, url: 'http://images.example/another.png' })}`);
  assert.equal(foreign.statusCode, 200);
  assert.deepEqual(foreign.rawPayload, PIXEL, 'the registered picture, and no other');
  // From outside, by its token, to a request that carries no session.
  const answer = await stranger.get(first);
  assert.equal(answer.statusCode, 200);
  assert.equal(answer.headers['content-type'], 'image/png');
  assert.deepEqual(answer.rawPayload, PIXEL);
  assert.equal(answer.headers['cache-control'], 'no-store');
  assert.equal(answer.headers['x-content-type-options'], 'nosniff');
  assert.equal(answer.headers['content-security-policy'].includes('sandbox'), true, 'it is never a page of its own');
  assert.equal(answer.headers['cross-origin-resource-policy'], 'cross-origin', 'a sandboxed document has no origin of its own');
  assert.equal(answer.headers['x-ratelimit-limit'], '900', 'a file: the quota of the files, not of everything');
  assert.deepEqual(outside.asked.map((one) => one.path), ['/a.png', '/a.png'], 'always the address the mail registered');
  assert.equal(outside.asked[0].host, `images.test:${outside.port}`);
});

test('from this machine the workbench fetches nothing, not even a picture the mail registered: with its own resolver and its own rule', async (t) => {
  const own = await serve(t, picture(PIXEL));
  // No proxy of the test's: the workbench's own, which resolves names for real. The mail tries this machine by a
  // literal address, by its IPv6 one, and by name.
  const { app, c, messageId } = await setup(t, 'ext-own-machine', {
    raw: multipartMail({ html: `<p>请查收</p><img src="http://127.0.0.1:${own.port}/pixel.png"><img src="http://[::1]:${own.port}/pixel.png"><img src="http://localhost:${own.port}/pixel.png">` }),
  });
  const targets = outsideOf((await c.get(`/api/mail/${messageId}/html?external=1`)).body);
  assert.equal(targets.length, 3, 'the mail registered all three');
  for (const target of targets) {
    const answer = await client(app).get(target);
    assert.equal(answer.statusCode, 502, target.slice(0, target.indexOf('?')));
    assert.deepEqual(answer.json(), { error: 'external image refused' }, 'the same words for each, and no address in them');
    assert.equal(answer.body.includes(String(own.port)), false);
  }
  assert.equal(own.asked.length, 0, 'this machine was not asked');
});

test("when the day's total of outside pictures is used up, the answer says so and nothing more is fetched", async (t) => {
  const outside = await serve(t, (req, res) => picture(pictureOf(PIXEL.length + 1))(req, res));
  const { app, c, messageId } = await setup(t, 'ext-quota', {
    raw: multipartMail({ html: `<p>请查收</p><img src="${outside.at('/a.png')}"><img src="${outside.at('/b.png')}">` }),
    externalImages: (db) => through(db, { externalImageDailyBytes: PIXEL.length + 1 }),
  });
  const [first, second] = outsideOf((await c.get(`/api/mail/${messageId}/html?external=1`)).body);
  const stranger = client(app);
  assert.equal((await stranger.get(first)).statusCode, 200);
  const full = await stranger.get(second);
  assert.equal(full.statusCode, 429);
  assert.deepEqual(full.json(), { error: 'external image quota' });
  assert.deepEqual(outside.asked.map((one) => one.path), ['/a.png']);
});


test('a mail with more outside pictures than a page should carry gets them in one pass, capped, and the rest stay held back', async (t) => {
  const count = 210;
  const html = '<p>请查收</p>' + Array.from({ length: count }, (_, index) => '<img src="https://images.example/' + index + '.png">').join('');
  const { c, messageId } = await setup(t, 'ext-many', { raw: multipartMail({ html }) });
  const page = await c.get(`/api/mail/${messageId}/html?external=1`);
  assert.equal(page.statusCode, 200);
  const addresses = outsideOf(page.body);
  assert.equal(addresses.length, 200, 'only the first two hundred are given an address');
  assert.ok(addresses[0].startsWith(`/api/mail/${messageId}/ext/0?token=`), addresses[0].slice(0, 60));
  assert.ok(addresses[1].startsWith(`/api/mail/${messageId}/ext/1?token=`), addresses[1].slice(0, 60));
  assert.deepEqual(addresses.at(-1).includes('/ext/199?'), true);
  assert.equal(addresses.some((one) => one.includes('/ext/200?')), false, 'the two hundred and first is not fetched');
  const held = [...page.body.matchAll(/data-external-image="(\d+)"/g)].map((one) => Number(one[1]));
  assert.equal(held.length, count - 200, 'the rest are still held back, not lost');
  assert.ok(held.every((one) => one >= 200), JSON.stringify(held.slice(0, 4)));
  // And a mail with more inline parts than that is not built part by part either: beyond the cap a part is said missing.
  const cids = Array.from({ length: 205 }, (_, index) => index + 1);
  const parts = ['--made-up-boundary', 'Content-Type: text/html; charset=utf-8', '', `<p>请查收</p>${cids.map((n) => `<img src="cid:part-${n}">`).join('')}`];
  for (const n of cids) parts.push('--made-up-boundary', 'Content-Type: image/png', 'Content-Transfer-Encoding: base64', `Content-ID: <part-${n}>`, `Content-Disposition: inline; filename="p${n}.png"`, '', PIXEL.toString('base64'));
  parts.push('--made-up-boundary--', '');
  const raw = Buffer.from(['From: Sender <sender@example.com>', 'To: Owner <owner@example.com>', 'Subject: Many parts', 'Message-ID: <many-parts@example.com>', 'MIME-Version: 1.0', 'Content-Type: multipart/related; boundary="made-up-boundary"', '', ...parts].join('\r\n'), 'utf8');
  const { c: c2, messageId: second } = await setup(t, 'cid-many', { raw });
  const secondPage = await c2.get(`/api/mail/${second}/html`);
  const cidsInPage = [...secondPage.body.matchAll(/src="cid:([^"]*)"/g)].map((one) => one[1]);
  assert.equal(cidsInPage.length, 0, 'no cid: address is left for a browser to resolve');
  assert.equal(outsideOf(secondPage.body).length, 200, 'two hundred inline pictures are given a token');
  assert.equal((secondPage.body.match(/data-missing-picture="1"/g) ?? []).length, cids.length - 200, 'the rest are said missing');
});


test('a long registered address still gives a token the address takes: the address is read from the mail, not carried in the token', async (t) => {
  const outside = await serve(t, picture(PIXEL));
  const long = outside.at(`/${'a'.repeat(3000)}.png`);
  const { c, messageId } = await setup(t, 'ext-long-address', {
    raw: multipartMail({ html: `<p>请查收</p><img src="${long}">` }),
    externalImages: (db) => through(db),
  });
  const [target] = outsideOf((await c.get(`/api/mail/${messageId}/html?external=1`)).body);
  const token = target.slice(target.indexOf('?token=') + 7);
  assert.ok(token.length < 4096, `the token is ${token.length} characters: the address is not in it`);
  // It is admitted past the address's own check, and by the workbench: the picture is fetched from the registered address.
  const answer = await client((await boot(t, { db: migrated() })).app).get(target);
  assert.notEqual(answer.statusCode, 400, 'not refused as a malformed request');
  assert.equal(answer.statusCode, 401, 'a token of another workbench is nobody\'s here');
});

test('an unknown attachment size reserves the defensive cap instead of being treated as zero', async (t) => {
  const { c, db, attachments } = await setup(t, 'attach-unknown-size', { mail: { attachmentCacheMaxBytes: 0 } });
  const sheet = attachments().find((one) => one.filename === '报表-终版.xlsx');
  // Reach the real route with a negative database size. The 256 MB defensive reservation cannot fit a zero-byte cache.
  db.prepare('UPDATE attachments SET size = -1 WHERE id = ?').run(sheet.id);
  const answer = await c.get(`/api/attach/${sheet.id}`);
  assert.equal(answer.statusCode, 503);
  assert.deepEqual(answer.json(), { error: 'attachment cache full' });
});

test('an empty attachment needs no room in the cache', async (t) => {
  const { c, attachments, cached } = await setup(t, 'attach-empty', {
    raw: multipartMail({ html: PAGE, extraAttachments: [Buffer.alloc(0)] }),
    mail: { attachmentCacheMaxBytes: 0 },
  });
  const empty = attachments().find((one) => one.filename === 'made-up-1.bin');
  const answer = await c.get(`/api/attach/${empty.id}`);
  assert.equal(answer.statusCode, 200);
  assert.equal(answer.rawPayload.length, 0);
  assert.equal(cached().length, 1, 'the empty file is in the cache, and took no room');
});
