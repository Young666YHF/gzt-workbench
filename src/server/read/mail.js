// What the mail document is: the sanitized page of one message, with every inline picture pointed at a token of
// its own, and the policy that keeps the document a sandbox whatever embeds it.
import { createHash } from 'node:crypto';
import { signResourceToken } from '../auth/resource-token.js';
import { registeredImages } from './external-image.js';

// A page of mail is written for a light ground: the colors the message chose were taken out with its styles.
const STYLE =
  'html{color:#1f2328;background:#fff}' +
  'body{margin:0;padding:16px;font:15px/1.65 "Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;word-break:break-word}' +
  'img{max-width:100%;height:auto}' +
  'table{border-collapse:collapse;max-width:100%}td,th{border:1px solid #d5d9df;padding:4px 8px}' +
  'blockquote{margin:8px 0;padding:4px 12px;border-left:3px solid #d5d9df;color:#5a616b}' +
  'pre,code{font-family:Consolas,"Courier New",monospace;font-size:13px;background:#f3f5f7}pre{padding:8px;overflow:auto}' +
  'a{color:#1d5fbf}' +
  // An outside picture, held back until the person asks for it: a small outlined place that says so.
  'span[data-external-image]{display:inline-block;min-width:112px;min-height:32px;margin:2px 0;padding:0 10px;border:1px dashed #c3c8cf;border-radius:4px;background:#f6f8fa;color:#5a616b;font-size:12px;line-height:30px;text-align:center;vertical-align:middle}' +
  'span[data-external-image]::before{content:"外部图片未显示"}' +
  'span[data-missing-picture]{display:inline-block;width:32px;height:18px;border:1px dashed #c3c8cf;border-radius:3px;vertical-align:middle}';
/** The one stylesheet the document is allowed: named in its policy by this hash, so `unsafe-inline` is never said. */
const STYLE_HASH = createHash('sha256').update(STYLE).digest('base64');

/**
 * The origins a mail document may take a picture from, and may be embedded by: the workbench's own, written in
 * full with its scheme and its port (the one spelling the origin rule answers as local, and the public address).
 * They are written out rather than as `'self'`: the document is sandboxed, and what `'self'` names for a document
 * without an origin of its own is each browser's reading.
 * @param {{ host: string, port: number, publicUrl: string }} config
 * @returns {string[]}
 */
export function mailOrigins(config) {
  const origins = [`http://${config.host}:${config.port}`];
  try {
    origins.push(new URL(config.publicUrl).origin);
  } catch {
    // No public address that reads as one: the local origin stands alone.
  }
  return [...new Set(origins)];
}

/**
 * The policy of a mail document. `sandbox` makes it one whatever the element that embeds it says: no origin of its
 * own, so no session cookie and no storage it can read; no scripts, no forms, no frames inside it; pictures from
 * the workbench only, where the proxy decides what an outside picture may be.
 * @param {string[]} origins as `mailOrigins` gives them
 * @returns {string}
 */
export function mailPolicy(origins) {
  return [
    'sandbox allow-popups allow-popups-to-escape-sandbox',
    "default-src 'none'",
    "script-src 'none'",
    `style-src 'sha256-${STYLE_HASH}'`,
    `img-src ${origins.join(' ')}`,
    "font-src 'none'",
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${origins.join(' ')}`,
  ].join('; ');
}

/** The few characters sanitize-html writes as entities inside an attribute. */
const unescapeAttribute = (value) =>
  value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// Two hundred pictures of either kind is all one page carries. The rest are said missing (inline) or held back
// (outside), never left for a browser to resolve by itself: a mail with more parts than that is not built part by part.
const MOST_PICTURES = 200;

/**
 * The document of one mail for the session `sessionHash`, or null when there is no such mail or it has no page.
 * Every inline picture is given an address of its own with a token that names that one attachment, this message
 * and this session, and is good for ten minutes.
 *
 * The outside pictures of the mail (which the sanitizer wrote out as empty placeholders, numbered as it registered
 * them) are left out, and shown as held back — unless the person asked to see them: then each placeholder is
 * pointed at the workbench's proxy, by a token that names that one address, this message and this session.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} messageId
 * @param {{ sessionHash: string, key: Uint8Array, now: number, external?: boolean }} options `external`: the person asked to see the outside pictures
 * @returns {Promise<string | null>}
 */
export async function mailPage(db, messageId, { sessionHash, key, now, external = false }) {
  const message = db.prepare("SELECT id, html_sanitized AS html, meta_json AS meta FROM messages WHERE channel = 'mail' AND id = ?").get(Number(messageId));
  if (message === undefined || message.html === '') return null;
  const pictures = db.prepare("SELECT id, cid FROM attachments WHERE message_id = ? AND cid != '' ORDER BY id LIMIT ?").all(message.id, MOST_PICTURES + 1);
  // The id is matched without regard to letter case, as mail readers read it: the page of a mail and the header of
  // its part are written by different programs.
  const addressOf = new Map();
  for (const picture of pictures.slice(0, MOST_PICTURES)) {
    const token = await signResourceToken({ sessionHash, messageId: message.id, kind: 'cid', attachmentId: picture.id, url: '' }, { key, now });
    addressOf.set(String(picture.cid).toLowerCase(), `/api/mail/${message.id}/cid/${picture.id}?token=${encodeURIComponent(token)}`);
  }
  let body = String(message.html).replace(/<img\b[^>]*>/gi, (tag) => {
    const cid = /\bsrc="cid:([^"]*)"/i.exec(tag);
    if (cid === null) return tag;
    const address = addressOf.get(unescapeAttribute(cid[1]).toLowerCase());
    // A picture the original does not have (or whose part is gone, or which is past the page's cap) is left out altogether, not left to be guessed at.
    if (address === undefined) return '<span data-missing-picture="1"></span>';
    return tag.replace(/\bsrc="cid:[^"]*"/i, () => `src="${address}"`);
  });
  if (external) {
    // The address comes from what the message registered, never from the page: a number the mail wrote itself, for
    // a picture that is not its own, finds nothing here and stays as it is.
    const images = registeredImages(message.meta).slice(0, MOST_PICTURES);
    const addresses = new Map();
    // Only the placeholders that are actually in the page get a token, each in one pass of the text, not one pass each.
    const wanted = new Set();
    body.replace(/<span data-external-image="(\d+)"><\/span>/g, (tag, indexText) => {
      if (Number(indexText) < images.length) wanted.add(Number(indexText));
      return tag;
    });
    for (const index of wanted) {
      // The address is not put in the token: it is what the message registered under that number, and the route reads
      // it from there. A long address would make a token longer than its address takes.
      const token = await signResourceToken({ sessionHash, messageId: message.id, kind: 'ext', attachmentId: index, url: '' }, { key, now });
      addresses.set(index, `<img src="/api/mail/${message.id}/ext/${index}?token=${encodeURIComponent(token)}" alt="">`);
    }
    body = body.replace(/<span data-external-image="(\d+)"><\/span>/g, (tag, indexText) => addresses.get(Number(indexText)) ?? tag);
  }
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    // Whoever follows a link learns from which page he came: of a mail, nothing.
    '<meta name="referrer" content="no-referrer">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<base target="_blank">',
    `<style>${STYLE}</style>`,
    '</head>',
    `<body><div class="mail-body">${body}</div></body>`,
    '</html>',
    '',
  ].join('\n');
}
