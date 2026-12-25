// Parse a raw message without simpleParser's attachment Buffer.concat. Text is kept; attachment bytes stream through.
import { createReadStream } from 'node:fs';
import mailparser from 'mailparser';
import { clipMailText, mailTextResult, sanitizeMailHtml } from './html.js';

const { MailParser } = mailparser;
const noBrackets = (value) => String(value ?? '').trim().replace(/^<|>$/g, '').trim();

function addresses(value) {
  const rows = Array.isArray(value) ? value.flatMap((one) => one?.value ?? []) : (value?.value ?? []);
  return rows.map((one) => ({ name: String(one?.name ?? ''), address: String(one?.address ?? '').toLowerCase() })).filter((one) => one.address !== '');
}

function references(value) {
  const rows = Array.isArray(value) ? value : String(value ?? '').split(/\s+/);
  return rows.map(noBrackets).filter(Boolean);
}

/** Reads one file with MailParser's public stream API. Attachments are consumed for size/hash and never accumulated. */
export async function parseMailFile(file) {
  return new Promise((resolve, reject) => {
    const parser = new MailParser({ skipHtmlToText: true, skipTextToHtml: true });
    const source = createReadStream(file);
    const attachments = [];
    let headers = null;
    let text = '';
    let html = '';
    let reading = false;
    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      source.destroy();
      parser.destroy();
      reject(new Error('the mail could not be parsed'));
    };
    const reader = () => {
      if (reading || settled) return;
      reading = true;
      let data;
      while ((data = parser.read()) !== null) {
        if (data.type === 'text') {
          if (typeof data.text === 'string') text = data.text;
          if (typeof data.html === 'string') html = data.html;
          continue;
        }
        if (data.type !== 'attachment') continue;
        const original = data;
        const kept = {
          part: String(data.partId ?? ''),
          filename: String(data.filename ?? ''),
          mime: String(data.contentType ?? 'application/octet-stream'),
          size: 0,
          md5: '',
          cid: String(data.cid ?? ''),
          related: data.related === true,
        };
        attachments.push(kept);
        data.content.on('error', fail);
        data.content.on('readable', () => {
          // Deliberately discard each chunk. Downloading an attachment later reparses only its own MIME part.
          while (data.content.read() !== null) {}
        });
        data.content.on('end', () => {
          kept.size = Number(original.size ?? 0);
          kept.md5 = String(original.checksum ?? '');
          original.release?.();
          reading = false;
          reader();
        });
        return;
      }
      reading = false;
    };
    parser.on('headers', (value) => {
      headers = value;
    });
    parser.on('readable', reader);
    parser.on('error', fail);
    source.on('error', fail);
    parser.on('end', () => {
      if (settled) return;
      settled = true;
      const rawHtml = typeof html === 'string' ? html : '';
      const safe = sanitizeMailHtml(rawHtml);
      const plain = text !== '' ? clipMailText(text) : mailTextResult(rawHtml);
      // A broken decoder can otherwise turn a few bytes into NULs and file that garbage as an ordinary message.
      if (plain.text.includes('\0')) {
        reject(new Error('the mail could not be parsed'));
        return;
      }
      const date = headers?.get('date');
      resolve({
        text: plain.text,
        textTruncated: plain.truncated,
        html: safe.html,
        externalImages: safe.externalImages,
        htmlTooLarge: safe.tooLarge,
        subject: String(headers?.get('subject') ?? ''),
        from: addresses(headers?.get('from')),
        to: addresses(headers?.get('to')),
        cc: addresses(headers?.get('cc')),
        messageId: noBrackets(headers?.get('message-id')),
        inReplyTo: noBrackets(headers?.get('in-reply-to')),
        references: references(headers?.get('references')),
        sentAt: date instanceof Date && Number.isFinite(date.getTime()) ? date.getTime() : 0,
        attachments,
      });
    });
    source.pipe(parser);
  });
}
