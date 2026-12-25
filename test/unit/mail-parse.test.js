import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseMailFile } from '../../src/sync/mail/parse.js';
import { fixture } from '../helpers.js';
import { multipartMail, plainMail } from '../helpers/mail-fixtures.js';

const put = (name, content) => {
  const file = path.join(fixture('mail-parse'), name);
  writeFileSync(file, content);
  return file;
};

test('a multipart HTML mail with legacy Chinese encodings, encoded attachment names and cid is parsed as a stream', async () => {
  for (const charset of ['utf-8', 'gb18030', 'gb2312']) {
    const parsed = await parseMailFile(put(`${charset}.eml`, multipartMail({ charset })));
    assert.equal(parsed.subject, '安全生产报表');
    assert.ok(parsed.text.includes('请于明天17:00前提交安全报表'), charset);
    assert.equal(parsed.from[0].address, 'sender@example.com');
    assert.deepEqual(parsed.to.map((one) => one.address), ['owner@example.com', 'other@example.com']);
    assert.equal(parsed.cc[0].address, 'copy@example.com');
    assert.equal(parsed.messageId, 'made-up@example.com');
    assert.equal(parsed.inReplyTo, 'previous@example.com');
    assert.deepEqual(parsed.references, ['first@example.com', 'previous@example.com']);
    assert.equal(parsed.sentAt, new Date('2026-12-09T10:00:00+08:00').getTime());
    const attachment = parsed.attachments.find((one) => one.filename === '报表-终版.xlsx');
    assert.ok(attachment !== undefined, charset);
    assert.ok(attachment.part !== '');
    assert.equal(attachment.mime, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.ok(attachment.size > 0);
    assert.equal(attachment.content, undefined, 'the parser does not collect attachment bytes in memory');
    const pixel = parsed.attachments.find((one) => one.cid === 'made-up-pixel');
    assert.ok(pixel !== undefined);
    assert.equal(pixel.related, true);
  }
});

test('plain text, no readable body, and an HTML with a script and an external image have distinct safe readings', async () => {
  const plain = await parseMailFile(put('plain.eml', plainMail()));
  assert.equal(plain.text, '请于本周五17:00前提交报表');
  assert.equal(plain.html, '');
  const empty = await parseMailFile(put('empty.eml', multipartMail({ html: '<img src="cid:made-up-pixel">', attachment: false })));
  assert.equal(empty.text, '');
  assert.equal(empty.subject, '安全生产报表');
  const made = await parseMailFile(put('html.eml', multipartMail({ html: '<script>alert(1)</script><p>请提交</p><img src="https://images.example/pixel.png">', attachment: false })));
  assert.equal(made.html.includes('<script'), false);
  assert.equal(made.text, '请提交');
  assert.deepEqual(made.externalImages, ['https://images.example/pixel.png']);
});

test('bad MIME throws a fixed parse error and leaves the original untouched; oversized content keeps the raw-download route meaningful', async () => {
  const broken = Buffer.from('Content-Type: text/plain; charset="made-up-unknown"\r\nContent-Transfer-Encoding: base64\r\n\r\nAAAA');
  const file = put('broken.eml', broken);
  await assert.rejects(parseMailFile(file), /could not be parsed/);
  assert.deepEqual(readFileSync(file), broken);
  const large = await parseMailFile(put('large-html.eml', multipartMail({ html: `x${'x'.repeat(2 * 1024 * 1024 + 1)}`, attachment: false, cid: false })));
  assert.equal(large.html, '');
  assert.equal(large.htmlTooLarge, true);
  const long = await parseMailFile(put('long-text.eml', plainMail('请'.repeat(700000))));
  assert.ok(Buffer.byteLength(long.text) <= 2 * 1024 * 1024);
  assert.equal(long.textTruncated, true);
});
