// Made-up MIME messages for tests. No real mailbox content is used.
import { createHash } from 'node:crypto';
import iconv from 'iconv-lite';

export const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

/** As many bytes as asked for, that are nobody's: each block of 32 is the hash of the block before it. */
export function madeUpBytes(length) {
  const blocks = [];
  let block = createHash('sha256').update('made-up attachment bytes').digest();
  while (blocks.length * 32 < length) {
    blocks.push(block);
    block = createHash('sha256').update(block).digest();
  }
  return Buffer.concat(blocks).subarray(0, length);
}

/**
 * @param {object} [options]
 * @param {boolean} [options.wrap] the base64 in lines of 76 characters, as mail servers write it (the default is
 *   one long line, which is as valid)
 * @param {Buffer} [options.attachmentBytes] what the attachment holds
 * @param {Buffer[]} [options.extraAttachments] more attachments, each a file of its own
 * @param {string} [options.pictureCid] the content id of the inline picture
 */
export function multipartMail({ charset = 'utf-8', html = '<p>请于明天17:00前提交安全报表</p>', attachment = true, cid = true, wrap = false, attachmentBytes = Buffer.from('made-up spreadsheet bytes'), extraAttachments = [], pictureCid = 'made-up-pixel' } = {}) {
  const body = iconv.encode(html, charset);
  const filename = `=?UTF-8?B?${Buffer.from('报表-终版.xlsx').toString('base64')}?=`;
  const base64 = (bytes) => (wrap ? bytes.toString('base64').match(/.{1,76}/g).join('\r\n') : bytes.toString('base64'));
  const file = (name, bytes) => ['--made-up-boundary', 'Content-Type: application/octet-stream', 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename="${name}"`, '', base64(bytes)];
  const headers = [
    'From: Sender <sender@example.com>',
    'To: Owner <owner@example.com>, Other <other@example.com>',
    'Cc: Copy <copy@example.com>',
    `Subject: =?UTF-8?B?${Buffer.from('安全生产报表').toString('base64')}?=`,
    'Message-ID: <made-up@example.com>',
    'In-Reply-To: <previous@example.com>',
    'References: <first@example.com> <previous@example.com>',
    'Date: Wed, 09 Dec 2026 10:00:00 +0800',
    'MIME-Version: 1.0',
    'Content-Type: multipart/related; boundary="made-up-boundary"',
  ];
  const parts = [
    '--made-up-boundary',
    `Content-Type: text/html; charset=${charset}`,
    'Content-Transfer-Encoding: base64',
    '',
    base64(body),
  ];
  if (cid) parts.push('--made-up-boundary', 'Content-Type: image/png; name="pixel.png"', 'Content-Transfer-Encoding: base64', 'Content-Disposition: inline; filename="pixel.png"', `Content-ID: <${pictureCid}>`, '', base64(PIXEL));
  if (attachment) parts.push('--made-up-boundary', `Content-Type: application/octet-stream; name="${filename}"`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename="${filename}"`, '', base64(attachmentBytes));
  extraAttachments.forEach((bytes, index) => parts.push(...file(`made-up-${index + 1}.bin`, bytes)));
  parts.push('--made-up-boundary--', '');
  return Buffer.from([...headers, '', ...parts].join('\r\n'), 'utf8');
}

export function plainMail(text = '请于本周五17:00前提交报表') {
  return Buffer.from([
    'From: Sender <sender@example.com>',
    'To: Owner <owner@example.com>',
    'Subject: Made up plain message',
    'Message-ID: <plain@example.com>',
    'Date: Wed, 09 Dec 2026 10:00:00 +0800',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(text).toString('base64'),
    '',
  ].join('\r\n'));
}
