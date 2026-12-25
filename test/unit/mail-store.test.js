import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { mailIsVanished, markMailCopyVanished, upsertMail } from '../../src/sync/mail/store.js';
import { parseMailFile } from '../../src/sync/mail/parse.js';
import { sanitizeMailHtml } from '../../src/sync/mail/html.js';
import { migrated, fixture } from '../helpers.js';
import { multipartMail, plainMail } from '../helpers/mail-fixtures.js';

const NOW = new Date(2026, 11, 9, 10).getTime();
const OWNER = 'owner@example.com';
const copy = (extra = {}) => ({ folder: 'INBOX', uidvalidity: '7', uid: 42, seen: false, emlPath: 'data/mail/safe/7-42.eml', fetchState: 'stored', size: 100, archiveId: 1, ...extra });

async function parsedMultipart(name = 'store.eml') {
  const file = path.join(fixture('mail-store'), name);
  writeFileSync(file, multipartMail());
  return parseMailFile(file);
}

async function parsedPlain(name = 'store-plain.eml') {
  const file = path.join(fixture('mail-store'), name);
  writeFileSync(file, plainMail());
  return parseMailFile(file);
}

test('a mail becomes one logical message, a sender conversation, indexed text and stable attachments', async () => {
  const db = migrated();
  const parsed = await parsedMultipart();
  const made = upsertMail(db, parsed, copy(), { now: NOW, owner: OWNER });
  assert.ok(made.messageId > 0 && made.conversationId > 0);
  assert.equal(made.changed, true);
  const message = db.prepare('SELECT * FROM messages').get();
  assert.equal(message.channel, 'mail');
  assert.equal(message.type, 'rich');
  assert.equal(message.html_sanitized.includes('请于明天17:00前'), true);
  assert.equal(message.archive_id, 1);
  const conversation = db.prepare('SELECT * FROM conversations').get();
  assert.equal(conversation.type, 'group', 'more than one recipient');
  assert.equal(conversation.ext_id, 'sender@example.com');
  const people = db.prepare('SELECT ext_id, is_self FROM people ORDER BY ext_id').all();
  assert.ok(people.some((one) => one.ext_id === 'sender@example.com'));
  assert.ok(people.some((one) => one.ext_id === OWNER && one.is_self === 1));
  const attachments = db.prepare('SELECT filename, part_ref, cid, source FROM attachments ORDER BY id').all();
  assert.equal(attachments.length, 2);
  assert.ok(attachments.some((one) => one.filename === '报表-终版.xlsx' && one.part_ref !== '' && one.source === 'mail'));
  assert.ok(attachments.some((one) => one.cid === 'made-up-pixel'));
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH '报 表'").get().n > 0, true);
  const again = upsertMail(db, parsed, copy({ archiveId: 99 }), { now: NOW + 1000, owner: OWNER });
  assert.deepEqual(again, { messageId: made.messageId, conversationId: made.conversationId, changed: false });
  assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get().n, 2, 're-reading does not duplicate attachments');
  assert.equal(db.prepare('SELECT archive_id FROM messages').get().archive_id, 1, 'or change arrival');
  db.close();
});

test('what the pages show of a copy says whether its mail changed: its words, its page, its meta, whether the server has it read, its files. Not where the original lies, how far the copy got, or how big it is', async () => {
  const parsedOf = async (name, make) => {
    const file = path.join(fixture('mail-store'), name);
    writeFileSync(file, make());
    return parseMailFile(file);
  };
  const withFile = await parsedOf('store-shown-with-file.eml', () => multipartMail());
  const withoutFile = await parsedOf('store-shown-without-file.eml', () => multipartMail({ attachment: false }));
  // The copy as a round leaves it when it cannot afford the original yet, and then as the round after stores it.
  const says = (later, laterCopy = {}) => {
    const db = migrated();
    upsertMail(db, withFile, copy({ fetchState: 'headers', emlPath: '', size: 100 }), { now: NOW, owner: OWNER });
    const again = upsertMail(db, later, copy({ fetchState: 'stored', emlPath: 'data/mail/safe/7-42.eml', size: 40 * 1024 * 1024, ...laterCopy }), { now: NOW + 1000, owner: OWNER });
    db.close();
    return again.changed;
  };
  assert.equal(says(withFile), false, 'the original coming, and how big it is, is no news of the mail');
  assert.equal(says({ ...withFile, text: `${withFile.text} made-up other words` }), true, 'other words are');
  assert.equal(says({ ...withFile, html: '<p>made-up other page</p>' }), true, 'another page is');
  assert.equal(says({ ...withFile, inReplyTo: '<made-up-other@example.com>' }), true, 'other meta is');
  assert.equal(says(withFile, { seen: true }), true, 'that the server has it read is');
  assert.equal(says(withoutFile), true, 'other files are');
});

test('an original becoming available is reported apart from whether the mail is news, even when another folder brings it', async () => {
  const parsed = {
    ...(await parsedPlain('store-original-arrival.eml')),
    messageId: '', inReplyTo: '', references: [], attachments: [], text: '', html: '', subject: '只有主题',
  };
  const header = { ...parsed, text: parsed.subject };
  const db = migrated();
  const first = upsertMail(db, header, copy({ fetchState: 'headers', emlPath: '' }), { now: NOW, owner: OWNER });
  assert.equal(first.changed, true, 'the header itself is a new logical mail');
  assert.notEqual(first.originalArrived, true, 'there is no original yet');
  const arrived = upsertMail(db, parsed, copy({ fetchState: 'stored', emlPath: 'data/mail/safe/7-42.eml' }), { now: NOW + 1000, owner: OWNER });
  assert.equal(arrived.changed, false, 'the subject-only words and all other shown fields are unchanged');
  assert.equal(arrived.originalArrived, true, 'but an open row can now offer the original');
  assert.equal(db.prepare('SELECT text FROM messages WHERE id = ?').get(first.messageId).text, '只有主题');
  db.close();

  const secondDb = migrated();
  const identifiedHeader = { ...header, messageId: 'shared@example.com' };
  const identifiedFull = { ...parsed, messageId: 'shared@example.com' };
  const head = upsertMail(secondDb, identifiedHeader, copy({ fetchState: 'headers', emlPath: '' }), { now: NOW, owner: OWNER });
  const otherFolder = upsertMail(secondDb, identifiedFull, copy({ folder: 'Archive', uid: 9, fetchState: 'stored', emlPath: 'data/mail/safe/7-9.eml' }), { now: NOW + 1000, owner: OWNER });
  assert.equal(otherFolder.messageId, head.messageId);
  assert.equal(otherFolder.changed, false, 'another copy of the same words is not new mail');
  assert.equal(otherFolder.originalArrived, true, 'the first original may arrive under another folder');
  secondDb.close();
});

test('folder copies and a UIDVALIDITY change reuse the same Message-ID; one copy can vanish without losing the others', async () => {
  const db = migrated();
  const parsed = await parsedMultipart('store-copies.eml');
  const first = upsertMail(db, parsed, copy(), { now: NOW, owner: OWNER });
  const favorite = upsertMail(db, parsed, copy({ folder: 'Favorites', uid: 9, archiveId: 2 }), { now: NOW + 1000, owner: OWNER });
  const changedValidity = upsertMail(db, parsed, copy({ uidvalidity: '8', archiveId: 3 }), { now: NOW + 2000, owner: OWNER });
  assert.equal(favorite.messageId, first.messageId);
  assert.equal(favorite.changed, false, 'another copy of the same words is not a changed message');
  assert.equal(changedValidity.messageId, first.messageId);
  assert.equal(changedValidity.changed, false);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM mail_meta').get().n, 3);
  markMailCopyVanished(db, copy(), { now: NOW + 3000 });
  assert.equal(mailIsVanished(db, first.messageId), false);
  markMailCopyVanished(db, copy({ folder: 'Favorites', uid: 9 }), { now: NOW + 4000 });
  markMailCopyVanished(db, copy({ uidvalidity: '8' }), { now: NOW + 5000 });
  assert.equal(mailIsVanished(db, first.messageId), true);
  upsertMail(db, parsed, copy(), { now: NOW + 6000, owner: OWNER });
  assert.equal(mailIsVanished(db, first.messageId), false, 'a copy seen again makes the message present');
  db.close();
});

test('direct, group and own mail choose their type and peer; without a readable body the subject is the text', async () => {
  const db = migrated();
  const direct = await parsedPlain();
  const one = upsertMail(db, direct, copy(), { now: NOW, owner: OWNER });
  assert.equal(db.prepare('SELECT type FROM conversations WHERE id = ?').get(one.conversationId).type, 'single');
  assert.equal(db.prepare('SELECT type FROM messages WHERE id = ?').get(one.messageId).type, 'text');
  const own = { ...direct, messageId: 'own@example.com', from: [{ name: 'Owner', address: OWNER }], to: [{ name: 'Receiver', address: 'receiver@example.com' }], cc: [] };
  const sent = upsertMail(db, own, copy({ folder: 'Sent', uid: 1 }), { now: NOW + 1000, owner: OWNER });
  assert.equal(db.prepare('SELECT is_self FROM messages WHERE id = ?').get(sent.messageId).is_self, 1);
  assert.equal(db.prepare('SELECT ext_id FROM conversations WHERE id = ?').get(sent.conversationId).ext_id, 'receiver@example.com', 'sent mail is grouped by its recipient, not by the owner');
  const empty = upsertMail(db, { ...direct, messageId: 'empty@example.com', text: '', html: '', subject: '只有主题' }, copy({ uid: 2 }), { now: NOW + 2000, owner: OWNER });
  assert.equal(db.prepare('SELECT text FROM messages WHERE id = ?').get(empty.messageId).text, '只有主题');
  db.close();
});

test('the store sanitizes HTML again at its own boundary, even if a caller bypassed parseMailFile', async () => {
  const db = migrated();
  const parsed = { ...(await parsedPlain('store-xss.eml')), html: '<img src="cid:made-up-pixel" onerror="alert(1)"><script>alert(1)</script><a href="javascript:alert(1)">bad</a><a href="https://example.com">safe</a>' };
  const made = upsertMail(db, parsed, copy(), { now: NOW, owner: OWNER });
  const html = db.prepare('SELECT html_sanitized AS html FROM messages WHERE id = ?').get(made.messageId).html;
  assert.equal(html.includes('onerror'), false);
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('javascript:'), false);
  assert.match(html, /target="_blank" rel="noopener noreferrer"/);
  db.close();
});

test('a page that grew past two megabytes in sanitizing keeps its place at the storage boundary: the raw mail was within its limit', async () => {
  const db = migrated();
  const parsed = await parsedPlain('store-grown.eml');
  // A link grows when it is made safe (each gains two attributes): a raw page under the limit of the raw mail, and a
  // safe page over it.
  const MB = 1024 * 1024;
  const raw = `<p>${'<a href=/x>go</a>'.repeat(60000)}</p>`;
  const once = sanitizeMailHtml(raw);
  assert.equal(once.tooLarge, false, 'the first pass takes it: the raw page is under two megabytes');
  assert.ok(Buffer.byteLength(raw) < 2 * MB && Buffer.byteLength(once.html) > 2 * MB, `${Buffer.byteLength(raw)} raw, ${Buffer.byteLength(once.html)} safe`);
  const made = upsertMail(db, { ...parsed, html: once.html }, copy(), { now: NOW, owner: OWNER });
  assert.equal(made.changed, true);
  const message = db.prepare('SELECT type, html_sanitized AS html, meta_json AS meta FROM messages WHERE id = ?').get(made.messageId);
  assert.equal(message.type, 'rich', 'the mail keeps its page');
  assert.equal(message.html, once.html, 'as the first pass made it');
  assert.equal(JSON.parse(message.meta).htmlTooLarge, false, 'and is not said to be too large');
  db.close();
});

test('without Message-ID the first source key is the logical key; another source cannot be assumed to be the same mail', async () => {
  const db = migrated();
  const parsed = { ...(await parsedPlain('store-no-id.eml')), messageId: '' };
  const first = upsertMail(db, parsed, copy(), { now: NOW, owner: OWNER });
  const other = upsertMail(db, parsed, copy({ folder: 'Favorites', uid: 9 }), { now: NOW + 1000, owner: OWNER });
  assert.notEqual(other.messageId, first.messageId);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
  db.close();
});
