import { spaceCjk } from '../../db/fts.js';
import { parseJson } from '../json.js';

/**
 * What a row of the archive of Quantum Secret Message becomes in the
 * workbench.
 *
 * Pure functions: they take a row as `archive.js` reads it and give plain
 * objects for `store.js` to write. The channel has words only (the spec's
 * 6.3): a picture, a file, a film, a voice or a sticker is a placeholder and,
 * where the archive kept it, a name. Nothing is read from this computer for
 * them and no attachment row is made, so no page asks for a file that is not
 * there. The index text of the archive never leaves this module: the
 * workbench builds its own.
 */

export const QMX = 'qmx';

/**
 * The version of what this module makes of a row. When it changes, the sync
 * reads the whole archive again and rewrites every row in place, so that a
 * database filled by an earlier version is brought up to date.
 */
// 2: the name of what a picture, a film, a voice or a sticker carries is kept in `meta.filename` too. It was in the index of
// every kind, and a search that found a word in it could not say so.
export const MAP_VERSION = 2;

/** What stands in the place of a message that was taken back. */
export const REVOKED_TEXT = '[已撤回消息]';

/** The type of the workbench for each type the archive names; a type never seen is a system message, so that it is seen and throws nothing. */
const TYPES = Object.freeze({
  text: 'text',
  // The archive keeps no words of what is replied to (its `quote_text` is always empty): a reply is shown as what it says.
  reference: 'text',
  // What a robot posts is read as words; the page is told it is a robot's.
  robot: 'text',
  image: 'image',
  file: 'file',
  video: 'video',
  voice: 'voice',
  sticker: 'emoji',
  // An on-line document is a card that names itself.
  doc: 'card',
  card: 'card',
  // A place: a placeholder, in the type the page shows as words.
  location: 'other',
  system: 'system',
  // Notices of the application (a call missed, a friend approved, a message blocked): grey lines.
  other: 'system',
  revoked: 'revoked',
});

/**
 * The type of the workbench for a type of the archive.
 * @param {unknown} msgType
 * @returns {string}
 */
export const TYPE_OF = (msgType) => {
  const name = text_(msgType);
  // Looked for among the names of the types, and nowhere else: a kind named like what every object has in it ("constructor") is none.
  return Object.hasOwn(TYPES, name) ? TYPES[name] : 'system';
};

/** @param {unknown} value @returns {string} */
function text_(value) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}
/** @param {unknown} value @returns {number} a whole number, 0 for anything else */
function count(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

/**
 * The type of a conversation by the number the archive gives it: `1` a
 * private chat, `3` a group, `8` a public account (notices of applications),
 * anything else "other".
 * @param {unknown} type
 * @returns {'group' | 'single' | 'app' | 'other'}
 */
export function conversationTypeOf(type) {
  const number = Number(type);
  if (number === 1) return 'single';
  if (number === 3) return 'group';
  if (number === 8) return 'app';
  return 'other';
}

const CONVERSATION_TYPES = new Set(['single', 'group', 'app', 'other']);

/**
 * @param {{ conversation_id: string, conversation_type?: unknown }} row a message row, or anything with the conversation's id
 * @param {{ name?: string, type?: string } | undefined} stored what is known of the conversation: its row in the archive's own table, or the row kept here
 * @returns {{ channel: string, extId: string, type: 'group' | 'single' | 'app' | 'other', title: string, peerExtId: string | null }}
 *   the id of a private chat is the id of the person at its other end (181 of the 182 private chats of the real
 *   archive, and the one exception is a chat nobody wrote in yet), so the peer is named by the chat's own id.
 *   A row that says none of the three types (the archive keeps 0 there when the source said nothing) is given
 *   the type known for the conversation elsewhere, and is "other" when nothing is
 */
export function conversationOf(row, stored) {
  const said = conversationTypeOf(row.conversation_type);
  const known = stored === undefined || stored === null ? '' : text_(stored.type);
  const type = said === 'other' && CONVERSATION_TYPES.has(known) ? known : said;
  const extId = text_(row.conversation_id);
  return { channel: QMX, extId, type, title: stored === undefined || stored === null ? '' : text_(stored.name), peerExtId: type === 'single' ? extId : null };
}

/**
 * @param {string} userId
 * @param {{ name?: unknown, dept?: unknown, isSelf?: boolean }} [who]
 * @returns {{ channel: string, extId: string, name: string, dept: string, isSelf: 0 | 1 }}
 */
export function personOf(userId, { name, dept, isSelf = false } = {}) {
  return { channel: QMX, extId: text_(userId), name: text_(name), dept: text_(dept), isSelf: isSelf ? 1 : 0 };
}

/** What a row's `extra_json` holds, when it holds an object; an empty object for anything else. @param {unknown} text */
function extraOf(text) {
  try {
    const extra = parseJson(text);
    return extra !== null && typeof extra === 'object' && !Array.isArray(extra) ? extra : {};
  } catch {
    // a column that cannot be read names nothing
    return {};
  }
}

/**
 * @param {object} row a message row as `archive.js` reads it
 * @param {{ convId: number, conversationTitle: string, senderId: number | null, senderName: string, me?: string }} spot
 *   where the sync has put the conversation and the sender, and the id the archive knows the owner by (`me`: empty
 *   when it has not learned it, and then the row's own word of who sent it is believed)
 * @returns {object} a message for `store.js`, with the text of its index fields
 */
export function messageOf(row, spot) {
  const archiveType = text_(row.msg_type);
  const kind = TYPE_OF(archiveType);
  const extra = extraOf(row.extra_json);
  let text = '';
  const meta = {};
  // What is said in the index of a message that says nothing on the page.
  let indexed = '';
  switch (kind) {
    case 'revoked':
      // A placeholder, whatever words are still on the row.
      text = REVOKED_TEXT;
      break;
    case 'image':
      // The words on the row are a file name, not something to read: the placeholder stands.
      text = '[图片]';
      break;
    case 'video':
      text = '[视频]';
      break;
    case 'file':
      if (text_(extra.fileName) !== '') meta.filename = text_(extra.fileName);
      indexed = text_(extra.fileName) === '' ? '[文件]' : `[文件] ${extra.fileName}`;
      break;
    case 'card':
      if (archiveType === 'doc') {
        meta.app = '在线文档';
        meta.title = text_(extra.docName) || text_(extra.fileName);
        indexed = text_(meta.title) === '' ? '[文档]' : `[文档] ${meta.title}`;
      } else if (text_(row.text) !== '') {
        meta.title = text_(row.text);
        indexed = `[卡片] ${meta.title}`;
      }
      break;
    case 'voice':
    case 'emoji':
      break;
    case 'text':
      text = text_(row.text);
      if (archiveType === 'robot') meta.bot = 1;
      break;
    default:
      // A system message keeps its words; a place with no words of its own is still a place.
      text = text_(row.text) || (kind === 'other' ? '[位置]' : '');
  }
  // The name of what the row carries is in the index of every kind (`attach` below), so it is kept in `meta` of every kind too:
  // then a search can say that the word was found in the name of a file. A document names itself by its title.
  if (kind !== 'card' && text_(meta.filename) === '' && text_(extra.fileName) !== '') meta.filename = text_(extra.fileName);
  if (kind !== 'file' && kind !== 'card') indexed = text;
  const senderName = text_(spot.senderName);
  return {
    channel: QMX,
    convId: spot.convId,
    extUid: text_(row.message_uid),
    senderId: spot.senderId ?? null,
    senderName,
    // In milliseconds: two messages of one second are told apart by them.
    sentAt: count(row.sent_time_ms),
    type: kind,
    text,
    meta,
    // The archive keeps no quote on a row (`quote_text` is always empty) and no list of who is mentioned.
    quote: null,
    mentions: [],
    atMe: Number(row.at_me) === 1 ? 1 : 0,
    isSelf: Number(row.is_self) === 1 || (text_(spot.me) !== '' && row.sender_id === spot.me) ? 1 : 0,
    isRevoked: kind === 'revoked' ? 1 : 0,
    archiveId: count(row.id),
    attachments: [],
    fts: {
      body: spaceCjk(indexed),
      voice: '',
      ocr: '',
      quote_text: '',
      attach: spaceCjk(text_(extra.fileName)),
      person: spaceCjk(senderName),
      conv: spaceCjk(text_(spot.conversationTitle)),
    },
  };
}
