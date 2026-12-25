import { cjkCharacters, HAS_TERM, MOST_CJK_CHARACTERS, spaceCjk, TooLongSearch } from '../../db/fts.js';
import { segmentsOf } from '../../ask/answer.js';
import { askingScope } from './filters.js';
import { CONVERSATION_COLUMNS, conversationBrief, loadMessages, MESSAGE_COLUMNS, MESSAGE_FROM } from './view.js';

/**
 * What the asking page reads itself (2026-12-22): a search of the index, and what a message says.
 *
 * The index is not asked to say what matches best. On this index "best" is the shortest row: every Chinese character
 * is a term of its own, so "收到" outranks a mail that says something, and a phrase costs by its first character
 * (measured by the fifth reader of the design, on fifty thousand rows). So a search of the asking page names the
 * columns a message speaks in, takes the newest matches, and leaves the order to the caller (`src/ask/lookup.js`).
 * The search of the pages (`read/search.js`) is not touched.
 *
 * Every statement here asks for the scope of what may be sent to a model (`askingScope`): the one rule of it is
 * beside the filters of the pages.
 *
 * What the page is shown of a question and of its turns is read here too (`askOverview`, `askThread`, `turnView`): the
 * sources of a turn as the messages and the to-dos stand now, and never from what is kept with the turn.
 */

/** The five columns in which a message says something of its own; the other two are its sender and its conversation. */
export const OWN_COLUMNS = ['body', 'voice', 'ocr', 'quote_text', 'attach'];
const WITH_NAMES = [...OWN_COLUMNS, 'person', 'conv'];
const ALL_TIME = Number.MAX_SAFE_INTEGER;

/**
 * The expression of a search of the asking page: each word a phrase that has to be there, in the columns named.
 * @param {string[]} words
 * @param {{ named?: string[], everywhere?: boolean }} [options] `named`: the words that are a contact's name, which
 *   are looked for in the sender and the conversation too; `everywhere`: all seven columns for every word.
 * @returns {string} empty where no word has a term to look for
 * @throws {TooLongSearch} when the words hold more than `MOST_CJK_CHARACTERS` Chinese characters in all
 */
export function askingExpression(words, { named = [], everywhere = false } = {}) {
  const phrases = [];
  let characters = 0;
  for (const word of words) {
    const spaced = spaceCjk(word);
    if (!HAS_TERM.test(spaced)) continue;
    characters += cjkCharacters(spaced);
    if (characters > MOST_CJK_CHARACTERS) throw new TooLongSearch();
    const columns = everywhere || named.includes(word) ? WITH_NAMES : OWN_COLUMNS;
    phrases.push(`{${columns.join(' ')}}: "${spaced.replace(/"/g, '""')}"`);
  }
  return phrases.join(' AND ');
}

/** The words that are the name of a contact, in the order given. @param {import('node:sqlite').DatabaseSync} db */
export function namesAmong(db, words) {
  const names = new Set(db.prepare('SELECT DISTINCT name FROM people').all().map((row) => row.name));
  return words.filter((word, at) => names.has(word) && words.indexOf(word) === at);
}

/** The statement of a search up to its scope: the index leads, and every match is read by its number. `c` is named for the scope that follows. */
const ASK_SEARCH_SQL = `SELECT m.id FROM messages_fts CROSS JOIN messages m ON m.id = messages_fts.rowid JOIN conversations c ON c.id = m.conv_id
  WHERE messages_fts MATCH ? AND m.sent_at >= ? AND m.sent_at <= ? AND (? = '' OR m.channel = ?) AND `;

/**
 * The whole statement of a search, with its values apart: the expression, the start and the end of the time, the channel
 * twice, the conversations left out, and how many to read. Exported for the tests that look at its plan.
 * @param {number[]} [excluded]
 * @returns {string}
 */
export const askSearchSql = (excluded = []) => `${ASK_SEARCH_SQL}${askingScope(excluded).where} ORDER BY m.sent_at DESC, m.id DESC LIMIT ?`;

/**
 * A search of the index, the newest matches first.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ expression: string, limit: number, channel?: string, since?: number, until?: number, excluded?: number[] }} options
 *   `expression` as `askingExpression` writes it; `channel` narrows to one channel ('' is any); `since` and `until`
 *   are moments, the last one in; `excluded` the conversations the owner left out.
 * @returns {{ items: { message: object, conversation: object }[], total: number }} `total` is how many were read, at most `limit`
 */
export function askSearch(db, { expression, limit, channel = '', since = 0, until = ALL_TIME, excluded = [] }) {
  if (expression === '') return { items: [], total: 0 };
  const scope = askingScope(excluded);
  const found = db
    .prepare(askSearchSql(excluded))
    .all(expression, since, until, channel, channel, ...scope.params, limit);
  if (found.length === 0) return { items: [], total: 0 };
  return { items: byNumbers(db, found.map((one) => Number(one.id))), total: found.length };
}

/** At the most this many numbers in one statement: what SQLite lets one statement hold is far above it. */
const MOST_NUMBERS = 500;

/**
 * Messages by their numbers in the order given: what the page is shown of each, beside its conversation. A number
 * that is nobody's is left out. No file is looked for: whether one is on this computer is no part of what a message says.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number[]} numbers
 * @returns {{ message: object, conversation: object }[]}
 */
function byNumbers(db, numbers) {
  const rows = [];
  for (let at = 0; at < numbers.length; at += MOST_NUMBERS) {
    const part = numbers.slice(at, at + MOST_NUMBERS);
    const marks = part.map(() => '?').join(', ');
    const found = new Map(db.prepare(`SELECT ${MESSAGE_COLUMNS}, ${CONVERSATION_COLUMNS} ${MESSAGE_FROM} JOIN conversations c ON c.id = m.conv_id WHERE m.id IN (${marks})`).all(...part).map((row) => [Number(row.id), row]));
    for (const number of part) if (found.has(number)) rows.push(found.get(number));
  }
  const messages = loadMessages(db, rows, { hasFile: () => false });
  return rows.map((row, at) => ({ message: messages[at], conversation: conversationBrief(row) }));
}

/**
 * Messages by their numbers, in the order given, as they stand now: a source of a turn is shown as it is, and one
 * that was taken back says so. A number that is nobody's is left out.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number[]} numbers
 */
export const messagesById = (db, numbers) => byNumbers(db, [...new Set(numbers.map(Number).filter((one) => Number.isSafeInteger(one) && one > 0))]);

/**
 * Messages by their numbers that may still be sent to a model: not taken back, and inside the one scope
 * (`askingScope`). What a turn cited is read again by this before it goes with a later turn, for what left the scope
 * while an answer was on its way is not sent again.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number[]} numbers
 * @param {{ excluded?: number[] }} [options]
 */
export function messagesInScope(db, numbers, { excluded = [] } = {}) {
  const wanted = [...new Set(numbers.map(Number).filter((one) => Number.isSafeInteger(one) && one > 0))];
  if (wanted.length === 0) return [];
  const scope = askingScope(excluded);
  const kept = new Set();
  for (let at = 0; at < wanted.length; at += MOST_NUMBERS) {
    const part = wanted.slice(at, at + MOST_NUMBERS);
    const marks = part.map(() => '?').join(', ');
    for (const row of db.prepare(`SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conv_id WHERE m.id IN (${marks}) AND m.is_revoked = 0 AND ${scope.where}`).all(...part, ...scope.params)) kept.add(Number(row.id));
  }
  return messagesById(db, wanted.filter((one) => kept.has(one)));
}

/**
 * What a message says, from every place a search can find it: its subject if it is a mail, its words, the title and
 * the description of a link, the words read off its picture, the words of the message it quotes, and the names of its
 * files. What is inside a file is not read. The places that are empty are left out.
 * @param {object} message as `messageView` gives it
 * @param {{ names?: boolean, conversation?: { title: string } | null }} [options] `names` with `conversation`: who sent it and in what conversation
 * @returns {string}
 */
export function wordsOfMessage(message, { names = false, conversation = null } = {}) {
  const meta = message.meta ?? {};
  const said = (value) => typeof value === 'string' && value !== '';
  const parts = [];
  if (message.channel === 'mail' && said(meta.subject)) parts.push(`主题：${meta.subject}`);
  if (said(message.text)) parts.push(message.text);
  if (said(meta.title)) parts.push(`链接：${meta.title}${said(meta.desc) ? ` — ${meta.desc}` : ''}`);
  if (said(meta.ocr)) parts.push(`图片上的字：${meta.ocr}`);
  if (message.quote !== null && message.quote !== undefined && said(message.quote.text)) parts.push(`引用：${said(message.quote.senderName) ? `${message.quote.senderName}：` : ''}${message.quote.text}`);
  const files = (message.attachments ?? []).map((one) => one.filename).filter(said);
  if (files.length > 0) parts.push(`文件：${files.join('、')}`);
  if (names) {
    parts.push(`发送人：${message.sender.isSelf ? '我' : message.sender.name}`);
    if (conversation !== null && said(conversation.title)) parts.push(`会话：${conversation.title}`);
  }
  return parts.join('\n');
}

/** How much of a message a source of the page shows. */
const SHOWN_CHARACTERS = 80;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * A message as a source of the page shows it: where it is from, who sent it, when, and the first of what it says from
 * every place a search finds it (its subject, its words, the names of its files). One that was taken back says nothing,
 * and says so.
 * @param {{ message: object, conversation: object }} one as `messagesById` gives it
 */
function sourceRow({ message, conversation }) {
  const revoked = Number(message.isRevoked) === 1;
  const said = revoked ? '' : [...wordsOfMessage(message).replace(/\s*\n\s*/gu, ' ')].slice(0, SHOWN_CHARACTERS).join('');
  return {
    id: Number(message.id),
    kind: 'message',
    conversationId: Number(conversation.id),
    channel: message.channel,
    conversationTitle: conversation.title,
    convType: conversation.type,
    sender: message.sender?.name ?? '',
    sentAt: Number(message.sentAt),
    text: said,
    revoked,
  };
}

/** To-dos by their numbers; a number that is nobody's is left out. */
function toDoRows(db, numbers) {
  const wanted = [...new Set(numbers.map(Number).filter((one) => Number.isSafeInteger(one) && one > 0))];
  const rows = new Map();
  for (let at = 0; at < wanted.length; at += MOST_NUMBERS) {
    const part = wanted.slice(at, at + MOST_NUMBERS);
    const marks = part.map(() => '?').join(', ');
    for (const row of db.prepare(`SELECT id, title, status, due_text AS dueText, assignee FROM todos WHERE id IN (${marks})`).all(...part)) {
      rows.set(Number(row.id), { id: Number(row.id), kind: 'todo', title: row.title, status: row.status, dueText: row.dueText ?? '', assignee: row.assignee ?? '' });
    }
  }
  return rows;
}

/**
 * A turn as the page shows it (2026-12-22). `parts` is the answer cut into its words and the numbers of its sources;
 * `sources` what it points at, read as it stands now; `request` is what the turn was asked with, without the number of
 * the turn it asks again.
 * @param {object} turn as `createAskStore().turn` gives it
 * @param {{ ahead?: number, messages?: Map<number, object>, toDos?: Map<number, object> }} [options] `ahead` how many turns
 *   are before it; `messages` and `toDos` what its sources point at, read already (`sourceRow`, a to-do)
 */
export function turnView(turn, { ahead = 0, messages = new Map(), toDos = new Map() } = {}) {
  const request = isObject(turn.request) ? turn.request : {};
  const sources = isObject(turn.sources) ? turn.sources : {};
  const { retryOf, ...shown } = request;
  const lookup = request.kind !== 'summary';
  const listed = (group) => (Array.isArray(sources[group]) ? sources[group] : []);
  // How many things were sent with the turn: a number above it is no source.
  const most = lookup ? ['messages', 'around', 'earlier', 'todos'].reduce((total, group) => total + listed(group).length, 0) : listed('facts').length;
  const message = (one) => {
    const row = messages.get(Number(one.id));
    if (row === undefined) return null;
    return { ...row, ...(one.n === undefined ? {} : { n: one.n }), ...(one.of === undefined ? {} : { of: Number(one.of) }), cited: one.cited === true };
  };
  const view = {
    id: turn.id,
    threadId: turn.threadId,
    at: turn.at,
    question: turn.question,
    kind: request.kind ?? '',
    status: turn.status,
    answer: turn.answer,
    parts: segmentsOf(turn.answer, most),
    model: turn.model,
    request: shown,
    ...(request.retryOf === undefined ? {} : { retryOf: request.retryOf }),
    searched: turn.searched,
    error: turn.error,
    tookMs: turn.tookMs,
    tokens: turn.inputTokens + turn.outputTokens,
    ahead,
  };
  if (lookup) {
    // Each row says its number too: the number the answer cites it by, as the turn numbered what it sent (messages found,
    // what was said beside them, what earlier turns cited, to-dos). What is gone is left out after it was counted, so
    // that no other row moves (2026-12-23, found in review: the to-dos were counted again, the first one low by one).
    let n = 0;
    const rows = (group) =>
      listed(group).map((one) => {
        n += 1;
        return message({ ...one, n });
      }).filter(Boolean);
    const found = rows('messages');
    const beside = rows('around');
    const citedBefore = rows('earlier');
    // The to-dos come after every message: the first of them is one past the last message. (Keeping the number with the
    // source was tried on 2026-12-23 and dropped: for a turn the engine wrote the count and the kept number are always the same.)
    const firstToDo = n + 1;
    view.sources = {
      messages: found,
      around: beside,
      earlier: citedBefore,
      todos: listed('todos')
        .map((one, at) => ({ one, n: firstToDo + at }))
        .filter(({ one }) => toDos.has(Number(one.id)))
        .map(({ one, n }) => ({ ...toDos.get(Number(one.id)), n, cited: one.cited === true })),
      none: sources.none !== false,
    };
    return view;
  }
  view.unmarked = Number(sources.unmarked) || 0;
  view.sources = {
    numbers: sources.numbers ?? null,
    facts: listed('facts')
      .map((fact) => {
        const of = { n: fact.n, group: fact.group, kind: fact.kind, cited: listed('cited').includes(fact.n) };
        if (fact.kind === 'numbers') return { ...of, id: null };
        if (fact.kind === 'todo') {
          const toDo = toDos.get(Number(fact.id));
          return toDo === undefined ? null : { ...toDo, ...of };
        }
        if (fact.kind === 'evidence') {
          const toDo = toDos.get(Number(fact.id));
          const answered = messages.get(Number(fact.messageId));
          return toDo === undefined || answered === undefined ? null : { ...toDo, ...of, message: answered };
        }
        // A message of the owner's own, or one sent to the owner.
        if (fact.kind !== 'message') return null;
        const row = messages.get(Number(fact.id));
        return row === undefined ? null : { ...row, ...of };
      })
      .filter(Boolean),
    cited: listed('cited'),
    brought: isObject(sources.brought) ? sources.brought : {},
  };
  return view;
}

/** Every number a thread's turns point at: of messages, and of to-dos. */
function pointedAt(turns) {
  const messages = new Set();
  const toDos = new Set();
  for (const turn of turns) {
    const sources = isObject(turn.sources) ? turn.sources : {};
    for (const group of ['messages', 'around', 'earlier']) for (const one of Array.isArray(sources[group]) ? sources[group] : []) messages.add(Number(one.id));
    for (const one of Array.isArray(sources.todos) ? sources.todos : []) toDos.add(Number(one.id));
    for (const fact of Array.isArray(sources.facts) ? sources.facts : []) {
      if (fact.kind === 'message') messages.add(Number(fact.id));
      else if (fact.kind === 'todo') toDos.add(Number(fact.id));
      else if (fact.kind === 'evidence') {
        toDos.add(Number(fact.id));
        messages.add(Number(fact.messageId));
      }
    }
  }
  return { messages: [...messages], toDos: [...toDos] };
}

/**
 * A question with its turns, as the page shows them; undefined where there is no such question. What the turns point
 * at is read once for the whole question.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ store: object, engine: object, id: number }} options
 */
export function askThread(db, { store, engine, id }) {
  const thread = store.thread(id);
  if (thread === undefined) return undefined;
  const turns = store.turnsOf(id);
  const at = pointedAt(turns);
  const messages = new Map(messagesById(db, at.messages).map((one) => [Number(one.message.id), sourceRow(one)]));
  const toDos = toDoRows(db, at.toDos);
  return { thread, turns: turns.map((turn) => turnView(turn, { ahead: engine.aheadOf(turn.id), messages, toDos })) };
}

/**
 * The overview of the page (2026-12-22): the settings, today's count against the allowance, whether anything would be
 * asked, the queue, and the newest questions.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ store: object, engine: object, before?: number }} options `before` a question's id: those older than it
 */
export function askOverview(db, { store, engine, before }) {
  const threads = store.history(before === undefined ? {} : { before });
  const oldest = threads.at(-1);
  const today = engine.today();
  return {
    settings: store.settings(),
    today: { asks: today.asks, tokens: today.tokens },
    ready: engine.ready(),
    queue: engine.state(),
    threads: threads.map((row) => ({ id: row.id, kind: row.kind, title: row.title, updatedAt: row.updatedAt, turns: row.turns, last: { status: row.lastStatus } })),
    // Whether older ones are had with `before` the last of these.
    more: oldest === undefined ? false : store.history({ before: oldest.id, limit: 1 }).length > 0,
  };
}
