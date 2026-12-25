import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { NO_MAIL_FILES } from '../../src/server/attach/mail.js';
import { AttachmentError, NOT_ON_THIS_COMPUTER } from '../../src/server/attach/locate.js';
import { extractMailPart } from '../../src/sync/mail/extract.js';
import { parseMailFile } from '../../src/sync/mail/parse.js';
import { fixture, putAside } from '../helpers.js';
import { madeUpBytes, multipartMail, PIXEL } from '../helpers/mail-fixtures.js';

const SHEET = Buffer.from('made-up spreadsheet bytes');

async function original(name = 'extract.eml') {
  const dir = fixture('mail-extract');
  const file = path.join(dir, name);
  writeFileSync(file, multipartMail());
  return { file, parsed: await parseMailFile(file), out: path.join(dir, 'out', name) };
}

test('one MIME part is taken out of the original by its id and written whole to an atomic file', async () => {
  const { file, parsed, out } = await original();
  const sheet = parsed.attachments.find((one) => one.filename === '报表-终版.xlsx');
  const pixel = parsed.attachments.find((one) => one.cid === 'made-up-pixel');
  assert.equal(await extractMailPart(file, sheet.part, out), SHEET.length);
  assert.deepEqual(readFileSync(out), SHEET);
  assert.equal(await extractMailPart(file, pixel.part, `${out}.png`), PIXEL.length);
  assert.deepEqual(readFileSync(`${out}.png`), PIXEL);
});

test('a part larger than one read, its base64 in lines as mail servers write it, is taken out whole under the limit the first parsing gave', async () => {
  const dir = fixture('mail-extract');
  const file = path.join(dir, 'extract-large.eml');
  const bytes = madeUpBytes(700 * 1024 + 2);
  writeFileSync(file, multipartMail({ attachmentBytes: bytes, wrap: true }));
  const parsed = await parseMailFile(file);
  const sheet = parsed.attachments.find((one) => one.filename === '报表-终版.xlsx');
  // The workbench takes a part out under the size it wrote down when the mail came: that size is the part's own.
  assert.equal(sheet.size, bytes.length);
  const out = path.join(dir, 'out', 'extract-large.eml');
  assert.equal(await extractMailPart(file, sheet.part, out, { maxBytes: sheet.size }), bytes.length);
  assert.deepEqual(readFileSync(out), bytes);
  assert.equal(parsed.attachments.find((one) => one.cid === 'made-up-pixel').size, PIXEL.length);
});

test('a part that is not in the original, a missing original and a part over the limit are refused and leave no file, and a file that is there is not passed off as the part', async () => {
  const { file, parsed } = await original('extract-refused.eml');
  const sheet = parsed.attachments.find((one) => one.filename === '报表-终版.xlsx');
  // A folder of this test's own, empty at the start: the run before, or the run of a changed program, may have
  // written the very file that must be absent here.
  const out = path.join(fixture('mail-extract'), 'refused');
  putAside(out);
  const part = path.join(out, 'part.bin');
  await assert.rejects(extractMailPart(file, 'no-such-part', part), /no such part/);
  await assert.rejects(extractMailPart(path.join(fixture('mail-extract'), 'nowhere.eml'), sheet.part, part), /could not be read/);
  await assert.rejects(extractMailPart(file, sheet.part, part, { maxBytes: 10 }), /too large/);
  assert.equal(existsSync(part), false, 'a refused extraction leaves no file to be served later');
  // Asked for a part that is not there, where a file of another part stands: that file is not passed off as it.
  const kept = path.join(out, 'kept.bin');
  assert.equal(await extractMailPart(file, sheet.part, kept), SHEET.length);
  await assert.rejects(extractMailPart(file, 'no-such-part', kept), /no such part/);
  assert.deepEqual(readFileSync(kept), SHEET);
});

test('without settings of mail there are no files of mail: no original is on this computer', async () => {
  const notHere = (err) => err instanceof AttachmentError && err.code === NOT_ON_THIS_COMPUTER;
  assert.throws(() => NO_MAIL_FILES.originalOf(1), notHere);
  await assert.rejects(NO_MAIL_FILES.fileOf({ message_id: 1, part_ref: '1', size: 1 }), notHere);
});
