import { spaceCjk } from '../../db/fts.js';
import { parseJson } from '../json.js';

/**
 * What a row of the WeCom archive becomes in the workbench.
 *
 * Pure functions: they take a row as `archive.js` reads it and give plain
 * objects for `store.js` to write. What they leave out is as deliberate as
 * what they keep: the address of the CDN, the file id and the index text of
 * the archive never leave this module, and a revoked message is a placeholder
 * whatever the archive still holds of what it said.
 */

export const WECOM = 'wecom';

/**
 * The version of what this module makes of a row. When it changes, the sync
 * reads the whole archive again and rewrites every row in place, so that a
 * database filled by an earlier version is brought up to date without anyone
 * having to mend it by hand. It is raised whenever a row made now would differ
 * from a row made before: the second version keeps the text read off an image
 * and the contact at the other end of a single chat; the third keeps no text
 * of a voice that has no transcript, where the archive puts "[语音 4s]".
 */
export const MAP_VERSION = 3;

/** What stands in the place of a message that was taken back. */
export const REVOKED_TEXT = '[已撤回消息]';

/** Kinds of media items that are a file of their own. */
const FILE_KINDS = new Set(['image', 'file', 'video']);
/** Kinds that are not a file however much they look like one: a voice is SILK, which no browser plays; the rest is a card, an address or a picture on a CDN. */
const NOT_A_FILE = new Set(['voice', 'emoji', 'card', 'link']);

/** @param {unknown} value @returns {string} */
const text_ = (value) => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));
/** @param {unknown} value @returns {number} a whole number, 0 for anything else */
const count = (value) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
};

/**
 * The type of a conversation by the prefix of its id, as the archive's own
 * types line up with them: `R:` a room, `S:` a single chat, `Y:` and the
 * approval inbox the notices of applications, everything else "other".
 * @param {string} conversationId
 * @returns {'group' | 'single' | 'app' | 'other'}
 */
export function conversationType(conversationId) {
  const id = text_(conversationId);
  if (id.startsWith('R:')) return 'group';
  if (id.startsWith('S:')) return 'single';
  if (id.startsWith('Y:') || id.startsWith('AP')) return 'app';
  return 'other';
}

/**
 * Who is at the other end of a single chat of the owner's: the id of a single
 * chat is the two parties around an underscore, in either order. The owner's
 * chat with themselves has the owner there. A pair without the owner is no
 * single chat of theirs, and names nobody.
 * @param {string} accountId
 * @param {string} conversationId
 * @returns {string | null} the other party's user id as text
 */
function peerOf(accountId, conversationId) {
  const pair = text_(conversationId).slice(2);
  const mine = `${accountId}_`;
  if (pair.startsWith(mine)) return pair.slice(mine.length) || null;
  if (pair.endsWith(`_${accountId}`)) return pair.slice(0, -(accountId.length + 1)) || null;
  return null;
}

/**
 * @param {{ account_id: string, conversation_id: string, conversation_name?: string }} row a message row, or anything with its ids
 * @param {{ conv_type?: string, name?: string, remark?: string } | undefined} stored the archive's conversation row, when it has one
 * @returns {{ channel: string, extId: string, type: 'group' | 'single' | 'app' | 'other', title: string, peerExtId: string | null }}
 *   `peerExtId` is the contact at the other end, when the conversation is a single chat of the owner's
 */
export function conversationOf(row, stored) {
  const snapshot = text_(row.conversation_name);
  const title = stored === undefined || stored === null ? snapshot : text_(stored.conv_type) === 'room' ? text_(stored.remark) || text_(stored.name) || snapshot : text_(stored.name) || snapshot;
  const type = conversationType(row.conversation_id);
  const peer = type === 'single' ? peerOf(text_(row.account_id), row.conversation_id) : null;
  return { channel: WECOM, extId: `${row.account_id}:${row.conversation_id}`, type, title, peerExtId: peer === null ? null : `${row.account_id}:${peer}` };
}

/**
 * @param {string} accountId
 * @param {string} userId as text: the ids of external contacts are larger than a number keeps exact
 * @param {string} name
 * @returns {{ channel: string, extId: string, name: string, dept: string, isSelf: 0 | 1 }}
 */
export function personOf(accountId, userId, name) {
  return { channel: WECOM, extId: `${accountId}:${userId}`, name: text_(name), dept: '', isSelf: accountId === userId ? 1 : 0 };
}

/**
 * A contact from the archive's table, by the first of its names that is
 * there: the same choice its own sync script makes.
 * @param {{ account_id: string, user_id: string, name?: string, real_name?: string, english_name?: string, account?: string }} user
 */
export function personFromUser(user) {
  return personOf(user.account_id, user.user_id, [user.name, user.real_name, user.english_name, user.account].map(text_).find(Boolean) ?? '');
}

/** The media items of a row: an array of objects, or nothing when the column is not that. @returns {object[]} */
function mediaItems(mediaJson) {
  let items;
  try {
    items = parseJson(mediaJson);
  } catch {
    // A column that cannot be read costs its items and nothing else.
    return [];
  }
  return Array.isArray(items) ? items.filter((item) => item !== null && typeof item === 'object') : [];
}

/** @param {unknown} url @returns {string} the address when it is http or https and nothing but that; '' otherwise */
function webAddress(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  // Whitespace or control characters inside would make it another address to a browser.
  if (!/^https?:\/\/\S+$/i.test(trimmed) || /[\s\u0000-\u001f]/.test(trimmed)) return '';
  return trimmed;
}

/** @param {string} filename @returns {string} the extension in small letters, nothing for a name without one */
function extensionOf(filename) {
  const match = /\.([A-Za-z0-9]{1,12})$/.exec(filename);
  return match === null ? '' : match[1].toLowerCase();
}

/**
 * What a link, a card, a voice or a video holds beyond its text: only what
 * may be shown in a browser. An address is kept for a link and a card, and
 * only when it is http or https: the picture of an emoji sits on a CDN the
 * page may not load from, and is not an address to open.
 * @param {object[]} items
 * @returns {Record<string, string | number>}
 */
function metaOf(items) {
  const meta = {};
  for (const item of items) {
    for (const key of ['title', 'desc', 'app', 'source']) {
      if (typeof item[key] === 'string' && item[key] !== '' && meta[key] === undefined) meta[key] = item[key];
    }
    if ((item.kind === 'link' || item.kind === 'card') && meta.url === undefined) {
      const url = webAddress(item.url);
      if (url !== '') meta.url = url;
    }
    for (const key of ['duration', 'width', 'height']) {
      if (count(item[key]) > 0 && meta[key] === undefined) meta[key] = count(item[key]);
    }
  }
  return meta;
}

/**
 * @param {object} row a message row as `archive.js` reads it
 * @param {{ convId: number, conversationTitle: string, senderId: number | null, senderName: string }} spot
 *   where the sync has put the conversation and the sender
 * @returns {object} a message for `store.js`, with the text of its seven index fields
 */
export function messageOf(row, spot) {
  const revoked = Number(row.is_revoked) === 1;
  const items = revoked ? [] : mediaItems(row.media_json);
  const files = items.filter((item) => !NOT_A_FILE.has(item.kind) && (FILE_KINDS.has(item.kind) || (text_(item.name) !== '' && text_(item.local_path) !== '')));
  // The archive puts on the row the first path any of its items has, whatever its kind. A path that belongs to a voice, an emoji, a card or a link of this message is no file's.
  const rowPath = text_(row.local_path);
  const notAFilePath = items.some((item) => NOT_A_FILE.has(item.kind) && text_(item.local_path) === rowPath && rowPath !== '');
  const attachments = files.map((item, index) => ({
    kind: text_(item.kind) || 'file',
    filename: text_(item.name),
    ext: extensionOf(text_(item.name)),
    mime: '',
    size: count(item.size),
    md5: text_(item.md5),
    source: WECOM,
    local_path: text_(item.local_path) || (files.length === 1 && !notAFilePath ? rowPath : ''),
    part_ref: String(index),
    cid: '',
    width: count(item.width),
    height: count(item.height),
  }));

  let quote = null;
  let mentions = [];
  if (!revoked) {
    try {
      const parsed = parseJson(row.quote_json);
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.text === 'string') {
        quote = { sender_name: text_(parsed.sender_name), sent_at: count(parsed.send_time) * 1000, text: parsed.text };
      }
    } catch {
      // a column that cannot be read quotes nothing
    }
    try {
      const parsed = parseJson(row.mentions_json);
      if (Array.isArray(parsed)) {
        mentions = parsed
          .filter((mention) => mention !== null && typeof mention === 'object')
          .map((mention) => {
            const userId = typeof mention.user_id === 'string' ? mention.user_id : String(count(mention.user_id));
            if (userId === row.account_id) return { name: text_(mention.name), me: true };
            return userId === '0' ? { name: text_(mention.name), me: false } : { name: text_(mention.name), me: false, user_id: userId };
          });
      }
    } catch {
      // a column that cannot be read mentions nobody
    }
  }

  // What a voice says is its transcript, and nothing when there is none: the archive then puts "[语音 4s]" in the
  // place of the text, which is no transcript. The page says of such a voice that it cannot be played (the spec's 7.5),
  // and the filter of transcripts does not find it.
  const voice = !revoked && text_(row.msg_type) === 'voice';
  const transcript = voice ? text_(row.voice_text) : '';
  const text = revoked ? REVOKED_TEXT : voice ? transcript : text_(row.text);
  // Of a revoked message the transcript and the image text are taken back with the words.
  const kept = (value) => (revoked ? '' : text_(value));
  // The text read off an image is shown under the picture, and is what made a search find it.
  const ocr = kept(row.ocr_text);
  return {
    channel: WECOM,
    convId: spot.convId,
    extUid: `${row.account_id}/${row.source_table}/${row.message_id}`,
    senderId: spot.senderId,
    senderName: spot.senderName,
    sentAt: count(row.send_time) * 1000,
    type: revoked ? 'revoked' : text_(row.msg_type) || 'other',
    text,
    // Nothing is kept of a revoked message: no items, and no text of the image.
    meta: ocr === '' ? metaOf(items) : { ...metaOf(items), ocr },
    quote,
    mentions,
    atMe: mentions.some((mention) => mention.me) ? 1 : 0,
    isSelf: row.sender_id === row.account_id ? 1 : 0,
    isRevoked: revoked ? 1 : 0,
    archiveId: count(row.id),
    attachments,
    fts: {
      body: spaceCjk(text),
      voice: spaceCjk(transcript),
      ocr: spaceCjk(ocr),
      quote_text: spaceCjk(quote === null ? '' : quote.text),
      attach: spaceCjk(attachments.map((attachment) => attachment.filename).join(' ')),
      person: spaceCjk(spot.senderName),
      conv: spaceCjk(spot.conversationTitle),
    },
  };
}
