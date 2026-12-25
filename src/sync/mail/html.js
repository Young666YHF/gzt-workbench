import sanitizeHtml from 'sanitize-html';
import { convert } from 'html-to-text';

const MB = 1024 * 1024;
const MAX_HTML = 2 * MB;
export const MAX_SANITIZED = 10 * MB;
const MAX_TEXT = 2 * MB;

/**
 * Sanitizes the owner's mail without ever leaving an external image in a loadable img/src attribute.
 * `maxBytes` is the gate on what it is given: raw HTML of a mail (2 MB by default), or, at the storage boundary,
 * the page already sanitized (10 MB, which is also the gate on what comes out). Sanitizing grows markup, so the
 * second gate is not the first one.
 */
export function sanitizeMailHtml(input, { maxBytes = MAX_HTML } = {}) {
  const source = String(input ?? '');
  if (Buffer.byteLength(source) > maxBytes) return { html: '', externalImages: [], tooLarge: true };
  const externalImages = [];
  const html = sanitizeHtml(source, {
    allowedTags: [
      'a', 'abbr', 'address', 'article', 'aside', 'b', 'blockquote', 'br', 'caption', 'center', 'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'details', 'div', 'dl', 'dt', 'em',
      'figcaption', 'figure', 'font', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'html', 'body', 'i', 'img', 'kbd', 'li', 'mark', 'ol', 'p', 'pre', 'q', 's', 'samp', 'small',
      'span', 'strike', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul',
    ],
    allowedAttributes: {
      a: ['href', 'title', 'target', 'rel'],
      img: ['src', 'alt', 'title', 'width', 'height'],
      span: ['data-external-image'],
      td: ['colspan', 'rowspan', 'align'],
      th: ['colspan', 'rowspan', 'align'],
      col: ['span', 'width'],
      colgroup: ['span', 'width'],
      '*': ['title'],
    },
    allowedSchemesByTag: { a: ['http', 'https', 'mailto'], img: ['cid'] },
    allowProtocolRelative: false,
    transformTags: {
      a: (_tag, attributes) => ({ tagName: 'a', attribs: { ...attributes, target: '_blank', rel: 'noopener noreferrer' } }),
      img: (_tag, attributes) => {
        const src = String(attributes.src ?? '');
        if (/^cid:/i.test(src)) return { tagName: 'img', attribs: { src, alt: String(attributes.alt ?? ''), title: String(attributes.title ?? ''), width: String(attributes.width ?? ''), height: String(attributes.height ?? '') } };
        if (/^https?:\/\//i.test(src)) {
          const index = externalImages.push(src) - 1;
          return { tagName: 'span', attribs: { 'data-external-image': String(index) }, text: '' };
        }
        return { tagName: 'span', attribs: {}, text: '' };
      },
    },
  });
  if (Buffer.byteLength(html) > MAX_SANITIZED) return { html: '', externalImages: [], tooLarge: true };
  return { html, externalImages, tooLarge: false };
}

function clipped(text) {
  if (Buffer.byteLength(text) <= MAX_TEXT) return text;
  let out = '';
  let bytes = 0;
  for (const character of text) {
    const next = Buffer.byteLength(character);
    if (bytes + next > MAX_TEXT) break;
    out += character;
    bytes += next;
  }
  return out.trimEnd();
}

export function clipMailText(input) {
  const raw = String(input ?? '');
  const text = clipped(raw);
  return { text, truncated: Buffer.byteLength(raw) > MAX_TEXT };
}

/** Plain text for lists, search and the to-do engine. Links keep their words, not their href; pictures are skipped. */
export function mailTextResult(input) {
  const { html, tooLarge } = sanitizeMailHtml(input);
  if (tooLarge) return { text: '', truncated: false };
  const text = convert(html, {
    wordwrap: false,
    selectors: [
      { selector: 'a', options: { ignoreHref: true } },
      { selector: 'img', format: 'skip' },
    ],
  }).trim();
  return clipMailText(text);
}

export function mailText(input) {
  return mailTextResult(input).text;
}
