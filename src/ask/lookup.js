import { performance } from 'node:perf_hooks';

import { cutAround } from './answer.js';
import { spanRange, within } from './plan.js';
import { NOT_A_MESSAGE } from '../server/read/filters.js';
import { askingExpression, askSearch, messagesById, namesAmong, wordsOfMessage } from '../server/read/ask.js';
import { TooLongSearch, cjkCharacters, spaceCjk } from '../db/fts.js';

/**
 * The finding of a lookup of the asking page (2026-12-22): the plan a model made is searched for, and what is found is
 * ordered here, not by the index.
 *
 * The index is asked for the newest matches of each search, in the columns a message speaks in (`read/ask.js`). It is
 * not asked what matches best: on this index that is the shortest row, and a group's "收到" would stand before the
 * message that says something. So a handful of each conversation are kept, and the twenty are taken in this order:
 * found by more searches, saying the words itself, not a word or two, newer.
 *
 * A search that finds nothing is let go of, for no message holds all its words as the model wrote them (measured on the
 * made-up corpus with the model in use, 2026-12-22: 「会议 12月15日」, where the message says 「今天下午」; 「培训 通知」,
 * where no message has both; 「考勤汇总表」, where the file is 「考勤汇总.xlsx」). Of several words each end is tried alone:
 * both are taken when together they are few, else the one that found fewer. Of one word the names of the conversations
 * are tried, and then its last character is let go of. The searches of a turn are made in passes — every search as it
 * was made and with its ends, then without the days the model named, then with a character let go — so that what
 * matters most everywhere is asked before anything is let go of anywhere.
 *
 * The index is read on the one thread that answers every page: between two searches the event loop is let go, a turn
 * asks sixteen times at the most, and stops letting go of words once the searches have taken a second altogether.
 */

export const MOST_HITS = 20;
export const MOST_CANDIDATES = 60;
export const PER_CONVERSATION = 5;
export const MOST_OF_ONE = 8;
export const MOST_SEARCHES = 4;
export const MOST_RELAXATIONS = 2;
export const MOST_QUERIES = 16;
export const QUERY_BUDGET_MS = 1000;
export const MOST_TODOS = 5;
export const NEIGHBOURS = 2;
export const NEIGHBOUR_CHARACTERS = 150;
export const NEIGHBOUR_GAP_MS = 86_400_000;
/** A word or two alone (收到, 好的): taken only to fill the twenty. */
export const SHORT_CHARACTERS = 4;

const OPEN_OR_DONE = "('pending', 'active', 'snoozed', 'done')";
const yieldOnce = () => new Promise((resolve) => setImmediate(resolve));

/** The first `most` of each conversation, in the order given. */
const ofEachConversation = (items, most) => {
  const counts = new Map();
  return items.filter((one) => {
    const count = counts.get(one.conversation.id) ?? 0;
    if (count >= most) return false;
    counts.set(one.conversation.id, count + 1);
    return true;
  });
};

/** What a message says that the page shows, without its spaces: by its length a word or two alone is known. */
const shown = (message) => wordsOfMessage(message).replace(/\s/gu, '');
const isShort = (message) => [...shown(message)].length <= SHORT_CHARACTERS && (message.attachments ?? []).length === 0;
/** Whether a message says every one of the words in what it says of its own. */
const saysItself = (message, words) => {
  const said = wordsOfMessage(message).toLowerCase();
  return words.every((word) => said.includes(word.toLowerCase()));
};
/** The expression of a search, or '' where it asks for more than the index reads at once. */
const expressionOf = (words, options) => {
  try {
    return askingExpression(words, options);
  } catch (err) {
    if (!(err instanceof TooLongSearch)) throw err;
    return '';
  }
};
/** Whether a word can lose its last character: more than two characters, and Chinese characters alone (a name of a file or of a model is not cut). */
const cuttable = (word) => [...word].length > 2 && [...word].length === cjkCharacters(spaceCjk(word));

/**
 * Finds what may answer a lookup.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ plan: { searches: { words: string[], since: string | null, until: string | null }[] }, channel: string, span: string,
 *           now: number, excluded?: number[], yieldTo?: () => Promise<unknown> }} options `plan` as `parsePlan` or
 *   `fallbackPlan` gives it; `channel` and `span` are what the page chose; `excluded` the conversations the owner left out
 * @returns {Promise<{ hits: { message: object, conversation: object, found: number, body: string }[],
 *   around: { message: object, conversation: object, of: number, body: string }[], todos: { id: number, title: string, status: string, dueText: string }[],
 *   searched: { words: string[], found: number, everywhere?: boolean }[], queries: number, ms: number, outside: boolean,
 *   askedOf: { since: string, until: string } | null, dateMiss: boolean }>}
 *   `hits` are the twenty at the most, each with how many searches `found` it and its `body` cut for the model;
 *   `around` is what was said beside them, each with `of`, the number of its hit; `searched` is every search as it was
 *   made; `outside` says every search was of a day outside the time the page chose, and `askedOf` what was asked of;
 *   `dateMiss` says the days the model named held nothing while the same words held something without them.
 */
export async function findForAsking(db, { plan, channel, span, now, excluded = [], yieldTo = yieldOnce }) {
  const range = spanRange(span, now);
  const searches = [];
  const outside = [];
  for (const search of plan.searches.slice(0, MOST_SEARCHES)) {
    // A word of one character is not searched for: it is in half of what was ever said.
    const words = search.words.filter((word) => [...word].length > 1);
    if (words.length === 0) continue;
    const window = within(search, range);
    if (window.empty) {
      outside.push(search);
      continue;
    }
    searches.push({ search, words, window });
  }
  const found = { hits: [], around: [], todos: [], searched: [], queries: 0, ms: 0, outside: searches.length === 0 && outside.length > 0, askedOf: null, dateMiss: false };
  if (outside.length > 0) {
    const days = outside.flatMap((one) => [one.since, one.until]).filter((day) => day !== null).sort();
    found.askedOf = { since: days[0] ?? null, until: days.at(-1) ?? null };
  }
  if (searches.length === 0) return found;

  const named = namesAmong(db, searches.flatMap((one) => one.words));
  const pool = new Map();
  /** One search of the index. Before every one but the first the thread is let go. Null where the turn has asked enough. */
  const run = async (words, window, options = {}) => {
    const expression = expressionOf(words, { named, ...options });
    if (expression === '') return [];
    if (found.queries >= MOST_QUERIES) return null;
    if (found.queries > 0) await yieldTo();
    const began = performance.now();
    // No end of the time is the end of everything (`askSearch` counts a null as no moment at all).
    const items = askSearch(db, { expression, limit: MOST_CANDIDATES, channel: channel === 'all' ? '' : channel, since: window.since ?? 0, until: window.until ?? Number.MAX_SAFE_INTEGER, excluded }).items;
    found.queries += 1;
    found.ms += performance.now() - began;
    return ofEachConversation(items, PER_CONVERSATION);
  };
  /** Whether another search may be made to let go of a word or of the days: the first search of each is always made. */
  const room = () => found.queries < MOST_QUERIES && found.ms < QUERY_BUDGET_MS;
  /**
   * How close a message is to the person one of the words of its search names: said in the single chat with that
   * person (3), said by that person (2), else anywhere (1). 「周编造让我发什么给他」 is answered in the chat with 周编造,
   * not in what 周编造 said in groups; 0 where no word names a person. The chat and the sender are the person's by the
   * whole name: a name that is the beginning of another (林远, 林远山) took the other's chat for the person's own
   * (2026-12-23, found in review; on the live base 2,234 names of people begin another).
   */
  const nearness = (one, words) =>
    words.reduce((best, word) => {
      if (!named.includes(word)) return best;
      if (one.conversation.type === 'single' && String(one.conversation.title ?? '') === word) return Math.max(best, 3);
      if (String(one.message.sender?.name ?? '') === word) return Math.max(best, 2);
      return Math.max(best, 1);
    }, 0);
  const take = (items, words) => {
    for (const one of items) {
      const kept = pool.get(one.message.id);
      if (kept === undefined) pool.set(one.message.id, { ...one, found: 1, own: saysItself(one.message, words), near: nearness(one, words), words });
      else {
        kept.found += 1;
        kept.own = kept.own || saysItself(kept.message, words);
        kept.near = Math.max(kept.near, nearness(kept, words));
      }
    }
  };
  /** One search of the index as it was made, written down among the searches made. */
  const made = async (words, window, options = {}) => {
    const items = (await run(words, window, options)) ?? [];
    found.searched.push({ words, found: items.length, ...(options.everywhere ? { everywhere: true } : {}) });
    return items;
  };
  /**
   * Each search after a pass: the words it was planned with; `whole` is what it found as it was made; `sides` is
   * what was tried alone for it, each with what it found; `undated` is what it found without the days the model named,
   * by the words `undatedBy`.
   */
  const stateOf = new Map();
  /**
   * What a search takes in the end, each with the words that found it: what it found as it was made, or — failing
   * that — its sides that found something. Both sides when together they are few enough for the twenty, so that nothing
   * is lost by choosing. Otherwise a side that is a person's name, for the question is about that person (a person is
   * in many messages, and would lose to any common word); otherwise the one that found fewer, for a word that is in
   * fewer messages is the one that says more (「培训 通知」: the training, not every notice).
   */
  const settled = (state) => {
    if (state.whole.length > 0) return [{ items: state.whole, words: state.words }];
    const sides = state.sides.filter((one) => one.items.length > 0);
    if (sides.length < 2) return sides;
    const [first, last] = sides;
    if (first.items.length + last.items.length <= MOST_HITS) return sides;
    const name = sides.filter((one) => named.includes(one.words[0]));
    if (name.length === 1) return name;
    return [first.items.length <= last.items.length ? first : last];
  };

  // The first pass: every search as the model made it. One that finds nothing is made with each of its ends alone (the
  // first word, which the model said can be let go, and the last, which it said matters most); a search of one word is
  // made once more with the names of conversations too, for a group is named for what it is about.
  for (const { search, words, window } of searches) {
    const state = { words, window, sides: [], named: false };
    stateOf.set(search, state);
    state.whole = await made(words, window);
    if (state.whole.length > 0 || !room()) continue;
    if (words.length === 1) {
      state.named = true;
      state.sides = [{ words, items: await made(words, window, { everywhere: true }) }];
      continue;
    }
    for (const end of words[0] === words.at(-1) ? [words[0]] : [words[0], words.at(-1)]) {
      if (state.sides.length > 0 && !room()) break;
      state.sides.push({ words: [end], items: await made([end], window) });
    }
  }
  // The second pass: a search the model gave days to, in which nothing was found, is made once more without the days,
  // within the time of the page, and the model that answers is told that the day held nothing. When the words as they
  // were paired still find nothing (the model counted the day wrong, and no message says the day), each end is tried
  // alone without the day.
  for (const { search } of searches) {
    const state = stateOf.get(search);
    if (settled(state).length > 0 || (search.since === null && search.until === null) || !room()) continue;
    const without = within({ since: null, until: null }, range);
    state.undated = await made(state.words, without);
    for (const side of state.sides) {
      // A search of one word was made without its day already, by that word.
      if (state.undated.length > 0 || !room() || side.words.join('\n') === state.words.join('\n')) break;
      const items = await made(side.words, without);
      if (items.length > 0) {
        state.undated = items;
        state.undatedBy = side.words;
      }
    }
    if (state.undated.length > 0) found.dateMiss = true;
  }
  // The third pass: a word that found nothing lets go of its last character, twice at the most and down to two
  // (「考勤汇总表」 finds 「考勤汇总.xlsx」), where it is Chinese characters alone: a name of a file or of a model is not cut.
  for (const { search } of searches) {
    const state = stateOf.get(search);
    if ((state.undated?.length ?? 0) > 0) continue;
    // A search that was given days, and found nothing in them, lets go of its character without the days as well
    // (2026-12-23, found in review): the word and the day can both be wrong at once.
    const loose = state.undated === undefined ? state.window : within({ since: null, until: null }, range);
    for (const side of state.sides) {
      for (let cut = 0; side.items.length === 0 && cuttable(side.words[0]) && cut < MOST_RELAXATIONS && room(); cut += 1) {
        const word = [...side.words[0]].slice(0, -1).join('');
        const items = await made([word], loose);
        side.words = [word];
        side.items = items;
        if (items.length > 0 && state.undated !== undefined) {
          // Found without the days it was asked for: said of as such.
          state.undated = items;
          state.undatedBy = [word];
          found.dateMiss = true;
        }
      }
    }
  }
  // What each search takes goes into the pool, in the order of the searches.
  for (const { search } of searches) {
    const state = stateOf.get(search);
    const takes = settled(state);
    if (takes.length > 0) for (const one of takes) take(one.items, one.words);
    else take(state.undated ?? [], state.undatedBy ?? state.words);
  }
  // Nothing at all: once, the first search is made with the names of the conversations too, unless it was made so
  // already (a search of one word).
  if (pool.size === 0 && room() && !stateOf.get(searches[0].search).named) {
    const { words, window } = searches[0];
    const items = (await run(words, window, { everywhere: true })) ?? [];
    found.searched.push({ words, found: items.length, everywhere: true });
    take(items, words);
  }

  // The twenty: by how many searches found each, then by how close it is to the person a search named, then by saying
  // the words itself, then by not being a word or two, then by being newer.
  const ordered = [...pool.values()].sort(
    (a, b) =>
      b.found - a.found || b.near - a.near || Number(b.own) - Number(a.own) || Number(isShort(a.message)) - Number(isShort(b.message)) || b.message.sentAt - a.message.sentAt || b.message.id - a.message.id,
  );
  const ofOne = new Map();
  for (const one of ordered) {
    const count = ofOne.get(one.conversation.id) ?? 0;
    if (count >= MOST_OF_ONE) continue;
    ofOne.set(one.conversation.id, count + 1);
    found.hits.push({ message: one.message, conversation: one.conversation, found: one.found, body: cutAround(wordsOfMessage(one.message), one.words) });
    if (found.hits.length === MOST_HITS) break;
  }
  found.around = saidBeside(db, found.hits);
  found.todos = todosMatching(db, found.searched.map((one) => one.words));
  return found;
}

/** Before a hit: the newest ones that are older, as the conversation page reads them. */
const OLDER = `SELECT m.id, m.sent_at FROM messages m WHERE m.conv_id = ? AND (m.sent_at, m.id) < (?, ?) AND m.is_revoked = 0 AND ${NOT_A_MESSAGE} ORDER BY m.sent_at DESC, m.id DESC LIMIT ?`;
/** After a hit: the oldest ones that are newer. */
const NEWER = `SELECT m.id, m.sent_at FROM messages m WHERE m.conv_id = ? AND (m.sent_at, m.id) > (?, ?) AND m.is_revoked = 0 AND ${NOT_A_MESSAGE} ORDER BY m.sent_at ASC, m.id ASC LIMIT ?`;

/** How many are read on either side of a hit to find two worth sending: a notice is often followed by five or ten 「收到」, and what goes on from it stands behind them. */
const READ_BESIDE = 6;

/**
 * What was said just before and just after each hit, by the time it was sent, two either side at the most and none a
 * day away from it: a message that only makes sense with what stands beside it is read with it. Of what stands there,
 * what says something is taken before a word or two alone (「收到」), which fills the two only where nothing else does;
 * for the message that goes on from a hit often stands behind a few acknowledgements. A message is taken once, and
 * never one of the hits.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ message: object }[]} hits in their order
 */
function saidBeside(db, hits) {
  const older = db.prepare(OLDER);
  const newer = db.prepare(NEWER);
  const taken = new Set(hits.map((one) => Number(one.message.id)));
  const candidates = [];
  hits.forEach((hit, at) => {
    // Either side the nearest first.
    const beside = (statement, before) =>
      statement
        .all(hit.message.conversationId, hit.message.sentAt, hit.message.id, READ_BESIDE)
        .filter((row) => Math.abs(Number(row.sent_at) - hit.message.sentAt) <= NEIGHBOUR_GAP_MS)
        .map((row) => ({ at, before, of: hit.message.id, id: Number(row.id), sentAt: Number(row.sent_at) }));
    candidates.push(...beside(older, true), ...beside(newer, false));
  });
  if (candidates.length === 0) return [];
  const read = new Map(messagesById(db, candidates.map((one) => one.id)).map((one) => [Number(one.message.id), one]));
  const rows = [];
  const counts = new Map();
  for (const says of [true, false]) {
    for (const one of candidates) {
      const found = read.get(one.id);
      const side = `${one.of}:${one.before ? 'before' : 'after'}`;
      if (found === undefined || taken.has(one.id) || (counts.get(side) ?? 0) >= NEIGHBOURS || isShort(found.message) === says) continue;
      taken.add(one.id);
      counts.set(side, (counts.get(side) ?? 0) + 1);
      rows.push({ ...one, found });
    }
  }
  // In the order of the hits; before a hit the oldest first, as they were said; then what came after.
  rows.sort((a, b) => a.at - b.at || Number(b.before) - Number(a.before) || a.sentAt - b.sentAt);
  return rows.map((one) => ({ message: one.found.message, conversation: one.found.conversation, of: one.of, body: cutAround(wordsOfMessage(one.found.message), [], { most: NEIGHBOUR_CHARACTERS, before: 0 }) }));
}

/**
 * The to-dos, open or finished, whose title or detail has every word of one of the searches made, each once, five at
 * the most, the open ones first.
 */
function todosMatching(db, searched) {
  const groups = [];
  for (const words of searched) {
    if (!groups.some((one) => one.join('\n') === words.join('\n'))) groups.push(words);
  }
  if (groups.length === 0) return [];
  const where = groups.map((words) => `(${words.map(() => 'instr(lower(title || char(10) || detail), lower(?)) > 0').join(' AND ')})`).join(' OR ');
  return db
    .prepare(`SELECT id, title, status, due_text AS dueText FROM todos WHERE status IN ${OPEN_OR_DONE} AND (${where}) ORDER BY (status = 'done'), id DESC LIMIT ?`)
    .all(...groups.flat(), MOST_TODOS)
    .map((row) => ({ ...row }));
}
