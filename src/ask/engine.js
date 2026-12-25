import { createHash } from 'node:crypto';

import { sanitizeError } from '../logging/log.js';
import { messagesById, messagesInScope, wordsOfMessage } from '../server/read/ask.js';
import { dayOf, startOfDay } from '../server/read/board.js';
import { inTransaction } from '../sync/store.js';
import { LlmError } from '../todo/llm.js';
import { recipientOf } from '../todo/who.js';
import { ANSWER_MAX_TOKENS, FALLBACK_NOT_FOUND_TEXT, NOT_A_LOOKUP_TEXT, NOT_FOUND_TEXT, citedIn, cutAround, isNothing, lookupInput, numberedLine, outsideText, uselessAnswer } from './answer.js';
import { findForAsking } from './lookup.js';
import { PLAN_MAX_TOKENS, SPANS, UnreadablePlan, fallbackPlan, momentOf, offeredDays, parsePlan, planInput, realDay } from './plan.js';
import { summaryFacts, summaryInput } from './summary.js';
import { AskRefusal, MOST_TURNS } from './store.js';

export { ANSWER_MAX_TOKENS };

/**
 * The engine of the asking page (2026-12-22): a turn is kept first and answered in the background, one turn at a
 * time, through the chain of models; when it is answered, or when it fails, that is written down and told to the
 * streams of events.
 *
 * What may be sent to a model is decided here, turn by turn, and is read again every time: a message that a turn
 * cites is read again before it goes with a later turn, and is left out when it was taken back or when its
 * conversation left the scope in the meantime. So is the answer of an earlier turn that quoted such a message.
 *
 * Nothing of what was asked or answered reaches the log or the events: numbers alone, and the kind of a failure.
 * The engine holds nothing that outlives a stop: a turn in hand then is left as it is, and the next start writes it
 * failed.
 */

/** The temperature of every call of the asking page. */
export const TEMPERATURE = 0.2;
/** The turns that may wait while one is being answered. */
export const MOST_QUEUED = 5;
/** Of the turns before one, how many the models are told of, and how many characters what is told of may hold. */
export const EARLIER_TURNS = 3;
export const EARLIER_CHARACTERS = 6000;

const DAY = 86_400_000;
const CHANNELS = ['all', 'wecom', 'mail', 'qmx'];
/**
 * The lines of a summary the page shows without a source of their own: its own "nothing" (with its full stop or
 * without, alone or after a heading) and a heading — with its colon, or a few words alone without one, not an item of a
 * list. The same rule as `lineKind` of the page (`web/src/lib/ask.ts`).
 */
const NOTHING_OF_A_LINE = /这段时间没有。?$/u;
const HEADING_OF_A_LINE = /^[\p{L}][\p{L}\p{N}\s（）()·、—-]{0,15}$/u;
const TRUNCATED = /truncated/iu;
const A_NUMBER = /[［\[][^［\[\]］\n]{1,40}[］\]]/gu;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clip = (text, most) => [...String(text ?? '')].slice(0, most).join('');

/** A failure of a turn that is the workbench's own, said by its kind alone. */
class TurnFailure extends Error {
  constructor(kind) {
    super(kind);
    this.name = 'TurnFailure';
    this.kind = kind;
  }
}
/** Thrown where the engine has stopped: nothing is written of it. */
const STOPPED = new TurnFailure('stopped');

/** The kind a failed turn is kept under. */
const failureKind = (err) => (err instanceof TurnFailure ? err.kind : err instanceof LlmError && TRUNCATED.test(err.message) ? 'too long' : 'failed');

/** Whether a model's plan can be read at all; anything else it did wrong is its not having answered. */
const reads = (text) => {
  try {
    parsePlan(text);
    return true;
  } catch {
    return false;
  }
};

/**
 * What the page sends for a turn, read strictly: the route has held it to its shape before, and what is not whole
 * here is a fault of the program.
 * @param {unknown} request
 * @returns {{ kind: 'lookup', channel: string, span: string, retryOf?: number } | { kind: 'summary', since?: string, until?: string, retryOf?: number }}
 */
function readRequest(request) {
  if (!isObject(request)) throw new TypeError('a turn is asked with a request: its kind and its scope');
  if (request.retryOf !== undefined && !(Number.isSafeInteger(request.retryOf) && request.retryOf > 0)) throw new TypeError('retryOf is the number of the turn that is asked again');
  const retryOf = request.retryOf === undefined ? {} : { retryOf: request.retryOf };
  if (request.kind === 'lookup') {
    if (!CHANNELS.includes(request.channel) || !SPANS.includes(request.span)) throw new TypeError('a lookup is asked with a channel and a span the page knows');
    return { kind: 'lookup', channel: request.channel, span: request.span, ...retryOf };
  }
  if (request.kind === 'summary') {
    // A revision carries no time of its own: it is written for the time of the first turn.
    if (request.since === undefined && request.until === undefined) return { kind: 'summary', ...retryOf };
    if (realDay(request.since) === null || realDay(request.until) === null) throw new TypeError('a summary is asked with two real days');
    return { kind: 'summary', since: request.since, until: request.until, ...retryOf };
  }
  throw new TypeError('the kind of a turn is a lookup or a summary');
}

/** A day as a question of the history is named by it: `12月14日`. */
const monthDay = (key) => {
  const { month, day } = dayOf(key);
  return `${Number(month)}月${Number(day)}日`;
};

/** What a new thread is called: a lookup by what was asked, a summary by its time. */
const titleOf = (request, question) => {
  if (request.kind === 'lookup') return String(question ?? '').replace(/\s+/gu, ' ').trim();
  const from = monthDay(request.since);
  const until = monthDay(request.until);
  // Inside one month the last day is named by its day alone.
  const sameMonth = request.since.slice(0, 7) === request.until.slice(0, 7);
  return `总结 ${from === until ? from : sameMonth ? `${from}到${Number(dayOf(request.until).day)}日` : `${from}到${until}`}`;
};

/** The messages a turn that was answered cited, by the numbers of its sources. */
const citedMessagesOf = (turn) => {
  const sources = isObject(turn?.sources) ? turn.sources : {};
  if (turn?.request?.kind === 'summary') {
    const cited = Array.isArray(sources.cited) ? sources.cited : [];
    return (Array.isArray(sources.facts) ? sources.facts : []).filter((fact) => fact.kind === 'message' && cited.includes(fact.n)).map((fact) => Number(fact.id));
  }
  return ['messages', 'around', 'earlier'].flatMap((group) => (Array.isArray(sources[group]) ? sources[group] : []).filter((item) => item.cited === true).map((item) => Number(item.id)));
};

const TODO_WORDS = { done: '已完成', pending: '待确认' };
const todoLine = (n, todo) => `[${n}] 待办：${todo.title}（${TODO_WORDS[todo.status] ?? '开着'}${todo.dueText ? `；截止 ${todo.dueText}` : ''}）`;

/**
 * @param {{ db: import('node:sqlite').DatabaseSync, chain: { ready(purpose: string): boolean, ask(input: object): Promise<object> }, store: ReturnType<import('./store.js').createAskStore>,
 *           logger: { info(message: string, fields?: object): void, warn(message: string, fields?: object): void, error?(message: string, fields?: object): void },
 *           hub: { publish(event: string, data: unknown): void }, now?: () => number, labelOf?: (modelId: string) => string }} options `labelOf` gives the name
 *           a model of the list goes by on the page; `now` is the clock the workbench is given.
 */
export function createAskEngine({ db, chain, store, logger, hub, now = Date.now, labelOf = () => '' }) {
  if (typeof chain?.ready !== 'function' || typeof chain?.ask !== 'function') throw new TypeError('the engine is given a chain of models, with ready() and ask()');

  /** The turns waiting to be answered, the first of them next. */
  const queue = [];
  let running = null;
  /** Stops the call that is being made. */
  let controller = null;
  let stopped = false;

  const read = (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
  /**
   * The owner as the finding of to-dos is told of them, and the conversations the owner left out of it: they are left
   * out of the asking too. A list that cannot be read stops the turn where it stands: nothing is sent while it cannot
   * be told what must be left out.
   */
  const owner = () => {
    let leftOut = null;
    try {
      leftOut = JSON.parse(read('todo.excluded') ?? '[]');
    } catch {
      leftOut = null;
    }
    if (!Array.isArray(leftOut)) throw new TypeError('the list of the conversations left out of the asking cannot be read');
    const role = read('todo.role');
    return {
      excluded: [...new Set(leftOut.map(Number).filter((one) => Number.isSafeInteger(one) && one > 0))],
      role: typeof role === 'string' ? role : '',
    };
  };

  /** The name a model of the list goes by; what the provider calls it where the list has no name for it. */
  const nameOf = (modelId, served = '') => {
    let label = '';
    try {
      label = labelOf(String(modelId ?? ''));
    } catch {
      label = '';
    }
    return typeof label === 'string' && label !== '' ? label : String(served ?? '');
  };

  const putJob = db.prepare('INSERT INTO ai_jobs (kind, status, model, input_hash, items, input_tokens, output_tokens, took_ms, error, at, model_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  /** Writes one call down; gives back the line it wrote. */
  const job = (status, { modelId = '', model = '', hash = '', items = 0, inputTokens = 0, outputTokens = 0, tookMs = 0, error = '' }) =>
    putJob.run('ask', status, nameOf(modelId, model), hash, items, Number(inputTokens) || 0, Number(outputTokens) || 0, Number(tookMs) || 0, error, now(), typeof modelId === 'string' ? modelId : '');

  const publish = (data) => {
    try {
      hub.publish('ask', data);
    } catch {
      // What hears of a turn changes nothing of it.
    }
  };

  /**
   * Writes down the models that answered and were passed over: their tokens are counted, and written as spent to no use
   * (or as what could not be read, where the answer was cut by the limit of the output or had no word).
   * @param {unknown} passed as the chain hands it back, with the answer or on the error of the last model
   */
  const ofPassed = (passed, hash, context) => {
    for (const one of Array.isArray(passed) ? passed : []) {
      job('invalid', { modelId: one.modelId, model: one.model, hash, inputTokens: one.inputTokens, outputTokens: one.outputTokens, tookMs: one.tookMs, error: one.kind === 'shape' ? 'the answer could not be read' : 'the answer was of no use' });
      context.spent.input += Number(one.inputTokens) || 0;
      context.spent.output += Number(one.outputTokens) || 0;
    }
  };

  /**
   * One call of a model through the chain, written down as it is made. Before it, the list is looked at again and the
   * day's tokens are set against the allowance: what is used, what this call says, and what it may answer at the most.
   * @param {{ dayStart: number, spent: { input: number, output: number }, modelId: string, model: string }} context
   * @param {{ system: string, user: string, maxTokens: number, check: (text: string) => boolean, items?: number }} input
   */
  const call = async (context, { system, user, maxTokens, check, items = 0 }) => {
    if (stopped) throw STOPPED;
    if (chain.ready('ask') !== true) throw new TurnFailure('no model');
    const cost = [...system].length + [...user].length + maxTokens;
    if (store.tokensToday(context.dayStart) + cost > store.settings().dailyTokens) throw new TurnFailure('ask limit');
    const hash = createHash('sha256').update(`${system}\n${user}`).digest('hex');
    controller = new AbortController();
    let answer;
    try {
      answer = await chain.ask({ system, user, purpose: 'ask', check, limits: { maxTokens, temperature: TEMPERATURE }, signal: controller.signal });
    } catch (err) {
      if (stopped) throw STOPPED;
      context.modelId = typeof err?.modelId === 'string' ? err.modelId : context.modelId;
      context.model = nameOf(context.modelId, err?.model ?? context.model);
      // The models passed over before it are written down all the same: the chain hands them back on the error.
      ofPassed(err?.passed, hash, context);
      // A call that answered and could not be read (cut by the limit of the output, without a word) spent its tokens all
      // the same (2026-12-23, found in review: it was written with 0, and the day's line was low by it).
      // What went wrong is kept by its kind alone: never the words of an error, which may hold what was sent.
      job('error', { modelId: context.modelId, model: context.model, hash, inputTokens: Number(err?.spent?.inputTokens) || 0, outputTokens: Number(err?.spent?.outputTokens) || 0, error: String(err?.kind ?? err?.name ?? 'error').slice(0, 40) });
      context.spent.input += Number(err?.spent?.inputTokens) || 0;
      context.spent.output += Number(err?.spent?.outputTokens) || 0;
      throw err;
    }
    if (stopped) throw STOPPED;
    // A model that was passed over answered all the same: its tokens are counted, and written down as spent to no use.
    ofPassed(answer.passed, hash, context);
    context.modelId = String(answer.modelId ?? '');
    context.model = nameOf(context.modelId, answer.model);
    context.spent.input += Number(answer.inputTokens) || 0;
    context.spent.output += Number(answer.outputTokens) || 0;
    const { lastInsertRowid } = job('ok', { modelId: context.modelId, model: context.model, hash, items, inputTokens: answer.inputTokens, outputTokens: answer.outputTokens, tookMs: answer.tookMs });
    return { ...answer, jobId: Number(lastInsertRowid) };
  };
  /** Writes a call that answered as spent to no use: what the last model answered could not be taken. */
  const ofNoUse = (answer) => {
    if (answer?.jobId !== undefined) db.prepare("UPDATE ai_jobs SET status = 'invalid', error = 'the answer was of no use' WHERE id = ?").run(answer.jobId);
  };

  /**
   * Of the turns of a thread before one that were answered: the last three, each with whether all it cited may be
   * sent again, and the messages they cited that may, read again as they stand now.
   */
  const before = (turn, excluded) => {
    const earlier = [];
    for (const one of store.turnsOf(turn.threadId)) {
      if (one.id < turn.id && one.status === 'done') earlier.push({ turn: one, cited: [...new Set(citedMessagesOf(one))] });
    }
    const sendable = new Set(messagesInScope(db, earlier.flatMap((one) => one.cited), { excluded }).map((one) => Number(one.message.id)));
    const again = [];
    // An answer that quoted a message that may no longer be sent is not told of either.
    for (const one of earlier) {
      one.whole = one.cited.every((id) => sendable.has(id));
      if (one.whole) for (const id of one.cited) if (!again.includes(id)) again.push(id);
    }
    return { turns: earlier.slice(-EARLIER_TURNS), messages: messagesById(db, again) };
  };

  /**
   * The draft of the turn before, with its numbers put on the facts as they are numbered now. The facts are gathered
   * anew for every turn, and one that came in between (a to-do finished, made or answered) moves every number after
   * it: a draft that kept its own would lead the model to cite another fact (2026-12-23, found in review). A number
   * whose fact is no longer among them, or stands in another group now, is taken out: the model cites that line anew
   * or leaves it. The digits may be full-width, as the reading of an answer takes them.
   * @param {string} draft the answer of the turn before
   * @param {object} before its sources, as the store keeps them (`facts`, each with the number it had then)
   * @param {{ lines: { n: number, group: string, kind: string, id: number | null, messageId?: number }[] }} facts as they stand now
   */
  const renumbered = (draft, before, facts) => {
    const keyOf = (fact) => `${fact.group}\n${fact.kind}\n${fact.id}\n${fact.messageId ?? ''}`;
    const nowOf = new Map(facts.lines.map((fact) => [keyOf(fact), fact.n]));
    const wasOf = new Map((Array.isArray(before?.facts) ? before.facts : []).filter(isObject).map((fact) => [Number(fact.n), keyOf(fact)]));
    return String(draft).replace(/\[[0-9０-９]+\]/gu, (mark) => {
      const number = Number([...mark.slice(1, -1)].map((one) => (one >= '０' && one <= '９' ? String(one.charCodeAt(0) - 0xff10) : one)).join(''));
      const again = wasOf.has(number) ? nowOf.get(wasOf.get(number)) : undefined;
      return again === undefined ? '' : `[${again}]`;
    });
  };

  /** What is told of the turns before, in the answering prompt: their question and their answer without its numbers, within `EARLIER_CHARACTERS`. */
  const talkOf = (turns) => {
    const said = [];
    let room = EARLIER_CHARACTERS;
    for (const one of turns) {
      const words = `第 ${said.length + 1} 轮。问：${clip(one.turn.question, 200)}${one.whole ? `\n答：${clip(one.turn.answer.replace(A_NUMBER, ''), 600)}` : ''}`;
      if ([...words].length > room) break;
      said.push(words);
      room -= [...words].length;
    }
    return said;
  };

  /**
   * A turn that looks a thing up: the plan (a model's, or the workbench's own where no model could), the search, and
   * the answer read for its sources.
   */
  async function lookUp(turn, context) {
    const { excluded } = owner();
    const at = now();
    const offered = offeredDays(at);
    const earlier = before(turn, excluded);
    let plan;
    let fallback = false;
    let planned = null;
    try {
      const input = planInput({
        question: turn.question,
        offered,
        channel: turn.request.channel,
        span: turn.request.span,
        earlier: earlier.turns.map((one) => ({ question: one.turn.question, words: (one.turn.request.words ?? []).flat(), answer: one.whole ? one.turn.answer : '' })),
      });
      planned = await call(context, { ...input, maxTokens: PLAN_MAX_TOKENS, check: reads });
      plan = parsePlan(planned.text);
    } catch (err) {
      // No model could plan: the question is paired off by the workbench.
      if (!(err instanceof UnreadablePlan)) throw err;
      ofNoUse(planned);
      plan = fallbackPlan(turn.question);
      fallback = true;
    }
    const kept = { ...turn.request, words: [], dates: null, ...(fallback ? { fallback: true } : {}) };
    const nothing = (answer) => ({ answer, request: kept, sources: { messages: [], around: [], earlier: [], todos: [], none: true }, searched: 0 });
    // No search was planned: by the workbench's own pairing nothing could be paired, and nothing was found (2026-12-23,
    // found in review: it was answered with the sentence for a model that says the question is not about messages).
    if (plan.searches.length === 0) return nothing(fallback ? FALLBACK_NOT_FOUND_TEXT : NOT_A_LOOKUP_TEXT);

    const found = await findForAsking(db, { plan, channel: turn.request.channel, span: turn.request.span, now: at, excluded });
    if (stopped) throw STOPPED;
    // Each search once, by its words as it was made.
    kept.words = [...new Set(found.searched.map((one) => one.words.join('\n')))].map((key) => key.split('\n'));
    const days = plan.searches.flatMap((one) => [one.since, one.until]).filter((day) => day !== null).sort();
    kept.dates = found.outside ? found.askedOf : days.length === 0 ? null : { since: days[0], until: days.at(-1) };
    // The days the model named held nothing and the words found something without them: kept with the turn, and said
    // to the answering model below (2026-12-23, found in review: the finding said it and nobody read it).
    if (found.dateMiss) kept.dayMiss = true;
    if (found.outside) return nothing(outsideText({ channel: turn.request.channel, span: turn.request.span, since: found.askedOf.since, until: found.askedOf.until }));

    // What earlier turns cited comes after what was found now, and none of it twice.
    const numbered = new Map();
    const lines = [];
    const lineOf = (one) => ({
      channel: one.message.channel,
      conversationTitle: one.conversation.title,
      convType: one.conversation.type,
      sender: one.message.sender?.name ?? '',
      fromMe: Number(one.message.sender?.isSelf) === 1,
      sentAt: one.message.sentAt,
      body: one.body,
    });
    const put = (one) => {
      const n = lines.length + 1;
      numbered.set(Number(one.message.id), n);
      lines.push(numberedLine(n, lineOf(one)));
    };
    found.hits.forEach(put);
    const around = [];
    for (const one of found.around) {
      if (numbered.has(Number(one.message.id))) continue;
      around.push({ id: Number(one.message.id), of: Number(one.of) });
      put(one);
    }
    // Nothing was found and nothing was cited before: there is nothing to ask of.
    if (found.hits.length === 0 && earlier.messages.length === 0) return nothing(fallback ? FALLBACK_NOT_FOUND_TEXT : NOT_FOUND_TEXT);
    // What is told of the turns before holds EARLIER_CHARACTERS at the most, under the heading it is given after:
    // what they answered, and then the messages they cited, the first cited first, until no more fits.
    const talk = earlier.messages.length > 0 ? ['（前几轮引到的消息排在本次消息后面；回答只标本次的编号。）', ...talkOf(earlier.turns)] : talkOf(earlier.turns);
    let room = EARLIER_CHARACTERS - talk.reduce((total, one) => total + [...one].length, 0) - [...'前几轮的话和回答：'].length;
    const again = [];
    for (const one of earlier.messages) {
      if (numbered.has(Number(one.message.id))) continue;
      const line = { ...one, body: cutAround(wordsOfMessage(one.message), []) };
      const size = [...numberedLine(0, lineOf(line))].length;
      if (size > room) break;
      room -= size;
      again.push(Number(one.message.id));
      put(line);
    }
    const todos = found.todos.map((todo) => {
      const n = lines.length + 1;
      lines.push(todoLine(n, todo));
      return { id: Number(todo.id), n };
    });
    const input = lookupInput({ question: turn.question, today: offered.today, lines, earlier: talk, dayMiss: found.dateMiss === true });
    const answer = await call(context, { ...input, maxTokens: ANSWER_MAX_TOKENS, items: again.length + around.length + found.hits.length, check: (text) => !uselessAnswer(text) });
    let text = String(answer.text ?? '').trim();
    if (uselessAnswer(text)) {
      ofNoUse(answer);
      throw new TurnFailure('unreadable');
    }
    // The model's own "nothing" is shown as the workbench's.
    if (isNothing(text)) text = NOT_FOUND_TEXT;
    const cited = citedIn(text, lines.length);
    const marks = (n) => cited.includes(n);
    context.searched = again.length + around.length + found.hits.length;
    return {
      answer: text,
      request: kept,
      sources: {
        messages: found.hits.map((one) => ({ id: Number(one.message.id), cited: marks(numbered.get(Number(one.message.id))) })),
        around: around.map((one) => ({ ...one, cited: marks(numbered.get(one.id)) })),
        earlier: again.map((id) => ({ id, cited: marks(numbered.get(id)) })),
        todos: todos.map((one) => ({ id: one.id, cited: marks(one.n) })),
        none: cited.length === 0,
      },
    };
  }

  /** A turn that writes a summary from the facts the workbench gathers, or a revision of the last one. */
  async function writeSummary(turn, context) {
    const { excluded, role } = owner();
    const first = store.turnsOf(turn.threadId)[0];
    // A revision is asked of the last draft that was answered. A turn that asks a failed first one again is not the
    // first of its thread, and is a first draft all the same (2026-12-23, found in review: it was written as a revision of nothing).
    const last = first !== undefined && first.id !== turn.id ? store.lastDone(turn.threadId, 'summary') : undefined;
    const revising = last !== undefined;
    const from = momentOf(turn.request.since);
    const until = momentOf(turn.request.until) + DAY;
    // A draft that quoted a message that may no longer be sent is not sent again either: the summary is written anew,
    // by what is asked of the revision. The draft that is sent again carries the numbers the facts have now.
    const cited = [...new Set(citedMessagesOf(last))];
    const facts = summaryFacts(db, { since: from, until, now: now(), excluded });
    const draft = last === undefined ? '' : messagesInScope(db, cited, { excluded }).length === cited.length ? renumbered(last.answer, last.sources, facts) : '（上一稿不提供了：请按事实重新写一篇，照下面这一句要求。）';
    const input = summaryInput({
      facts,
      format: store.settings().format,
      who: recipientOf(db),
      role,
      offered: offeredDays(now()),
      draft,
      // The first turn's question is the owner's note to the summary; a revision's is what it asks of the draft.
      note: first?.question ?? '',
      request: revising ? turn.question : '',
      since: from,
      until,
    });
    const most = facts.lines.length;
    const answer = await call(context, { ...input, maxTokens: ANSWER_MAX_TOKENS, items: facts.lines.filter((one) => one.kind === 'message').length, check: (text) => !uselessAnswer(text) && citedIn(text, most).length > 0 });
    const text = String(answer.text ?? '').trim();
    if (uselessAnswer(text)) {
      ofNoUse(answer);
      throw new TurnFailure('unreadable');
    }
    context.searched = facts.lines.filter((one) => one.kind === 'message').length;
    return {
      answer: text,
      sources: {
        numbers: facts.numbers,
        facts: facts.lines.map(({ n, group, kind, id, messageId }) => (messageId === undefined ? { n, group, kind, id } : { n, group, kind, id, messageId })),
        cited: citedIn(text, most),
        // The lines that say something, cite nothing, and are neither a heading nor the workbench's own "nothing": the
        // ones the page leaves out.
        unmarked: text
          .split('\n')
          .filter((line) => {
            const said = line.trim();
            return said !== '' && !NOTHING_OF_A_LINE.test(said) && !/[：:]$/u.test(said) && !HEADING_OF_A_LINE.test(said) && citedIn(said, most).length === 0;
          })
          .length,
        brought: facts.brought,
      },
    };
  }

  /** Answers one turn and writes it down; nothing that goes wrong here goes further. */
  async function run(turnId) {
    const started = now();
    const context = { dayStart: startOfDay(started), spent: { input: 0, output: 0 }, modelId: '', model: '', searched: 0 };
    const spent = () => ({ inputTokens: context.spent.input, outputTokens: context.spent.output });
    // The turn is read inside the try (2026-12-23, found in review): a read that throws must not skip the end that lets the next turn start.
    let turn = null;
    try {
      turn = store.turn(turnId);
      if (stopped || turn === undefined) return;
      store.updateTurn(turnId, { status: 'working' });
      publish({ what: 'turn', thread: turn.threadId, turn: turnId });
      // The day's turns are counted again as the turn begins: what was let in when there was room may have none now.
      if (store.askedToday(context.dayStart) > store.settings().dailyAsks) throw new TurnFailure('ask limit');
      const outcome = turn.request.kind === 'summary' ? await writeSummary(turn, context) : await lookUp(turn, context);
      if (stopped) return;
      store.updateTurn(turnId, {
        status: 'done',
        error: '',
        answer: outcome.answer,
        request: outcome.request ?? turn.request,
        sources: outcome.sources,
        searched: context.searched,
        modelId: context.modelId,
        model: context.model,
        ...spent(),
        tookMs: now() - started,
      });
      logger.info('a turn of the asking page was answered', { thread: turn.threadId, turn: turnId, kind: turn.request.kind, modelId: context.modelId, tookMs: now() - started, searched: context.searched, ...spent() });
      publish({ what: 'turn', thread: turn.threadId, turn: turnId });
    } catch (err) {
      // A turn that could not be read has nothing to be written of: it is said of, left as it stands, and the next start writes it.
      if (turn === null) {
        if (stopped || err === STOPPED) return;
        logger.error?.('a turn of the asking page could not be read when its time came', { turn: turnId, error: sanitizeError(err) });
        return;
      }
      if (stopped || err === STOPPED) return;
      const fields = { thread: turn.threadId, turn: turnId, error: failureKind(err) };
      // A fault of the program is said of by what it said, made safe for the log; a failure of a model by its kind alone.
      if (!(err instanceof TurnFailure) && !(err instanceof LlmError)) fields.cause = sanitizeError(err);
      try {
        store.updateTurn(turnId, { status: 'failed', error: fields.error, modelId: context.modelId, model: context.model, ...spent() });
      } catch (writeErr) {
        logger.error?.('a turn of the asking page failed and could not be written so', { turn: turnId, error: sanitizeError(writeErr) });
      }
      logger.warn('a turn of the asking page failed', fields);
      publish({ what: 'turn', thread: turn.threadId, turn: turnId });
    } finally {
      running = null;
      controller = null;
      pump();
    }
  }

  /** Starts the next turn where none is being answered. */
  function pump() {
    if (stopped || running !== null || queue.length === 0) return;
    running = queue.shift();
    const turnId = running;
    void run(turnId).catch((err) => {
      logger.error?.('a turn of the asking page failed in a way that left nothing written', { turn: turnId, error: sanitizeError(err) });
    });
  }

  /**
   * Keeps a turn and queues it. Nothing of it is sent here: the turn is answered in the background.
   * @param {{ threadId: number | null, question: string, request: object }} asked `threadId` null begins a thread
   * @returns {{ thread: object, turn: object }}
   * @throws {AskRefusal} 404 where the thread is not there; 409 `ask no model`, `ask busy`, `ask full`, `ask limit`
   */
  const ask = ({ threadId = null, question, request }) => {
    if (stopped) throw new AskRefusal(503, 'asking unavailable');
    if (chain.ready('ask') !== true) throw new AskRefusal(409, 'ask no model');
    const wanted = readRequest(request);
    const at = now();
    let thread = threadId === null ? undefined : store.thread(threadId);
    if (threadId !== null && thread === undefined) throw new AskRefusal(404, 'not found');
    // A summary is a thread of its own: asked of a lookup's thread, it begins one.
    if (thread !== undefined && thread.kind !== wanted.kind) thread = undefined;
    let turns = thread === undefined ? [] : store.turnsOf(thread.id);
    if (wanted.kind === 'summary' && wanted.since === undefined) {
      const first = turns[0];
      if (first?.request?.kind !== 'summary' || realDay(first.request.since) === null || realDay(first.request.until) === null) throw new TypeError('a revision is asked in the thread of the summary it revises');
      wanted.since = first.request.since;
      wanted.until = first.request.until;
    }
    // From here to the turn being written nothing lets the thread go: whether it is free and the turn being kept are one stretch.
    if (turns.some((one) => one.status === 'waiting' || one.status === 'working')) throw new AskRefusal(409, 'ask busy');
    if (turns.length >= MOST_TURNS) throw new AskRefusal(409, 'ask full');
    if (queue.length >= MOST_QUEUED) throw new AskRefusal(409, 'ask full');
    if (store.askedToday(startOfDay(at)) >= store.settings().dailyAsks) throw new AskRefusal(409, 'ask limit');
    const made = inTransaction(db, () => {
      const id = thread === undefined ? store.makeThread({ kind: wanted.kind, title: titleOf(wanted, question), now: at }) : thread.id;
      return { id, turnId: store.addTurn(id, { question: String(question ?? ''), request: wanted, now: at }) };
    });
    // Said of as it was kept, before anything is sent: a turn is queued, and answered in the background.
    const kept = store.turn(made.turnId);
    queue.push(made.turnId);
    pump();
    return { thread: store.thread(made.id), turn: kept };
  };

  return {
    /** Whether anything would be asked. */
    ready: () => chain.ready('ask') === true,
    ask,

    /**
     * Asks a failed turn again as it was: the same question and the same scope, as a new turn of the same thread.
     * @throws {AskRefusal} 404 where the turn is not a failed one of that thread
     */
    retry(threadId, turnId) {
      const failed = store.turn(turnId);
      if (failed === undefined || failed.threadId !== threadId || failed.status !== 'failed') throw new AskRefusal(404, 'not found');
      // What the turn found is not carried over: it is looked for again.
      const { words, dates, fallback, dayMiss, retryOf, ...scope } = failed.request ?? {};
      void [words, dates, fallback, dayMiss, retryOf];
      return { turn: ask({ threadId, question: failed.question, request: { ...scope, retryOf: turnId } }).turn };
    },

    /**
     * Removes a thread with all its turns. A thread with a turn not answered yet is not removed.
     * @param {number} threadId
     * @param {{ audit?: (action: string, target: string, detail: string) => void }} [options]
     * @returns {number} how many turns went
     * @throws {AskRefusal} 409 `ask busy`
     */
    remove(threadId, options) {
      if (store.turnsOf(threadId).some((one) => one.status === 'waiting' || one.status === 'working')) throw new AskRefusal(409, 'ask busy');
      const turns = store.removeThread(threadId, options);
      publish({ what: 'removed', thread: threadId });
      return turns;
    },

    /** Whether a turn is being answered, and how many wait. */
    state: () => ({ busy: running !== null, queued: queue.length }),

    /** How many turns are ahead of one: the one being answered and those before it in the queue; 0 where it is being answered or waits no more. */
    aheadOf: (turnId) => {
      const at = queue.indexOf(turnId);
      return at < 0 ? 0 : at + (running === null ? 0 : 1);
    },

    /** Stops: the call being made is given up, what waits is not started, and nothing more is written. */
    stop() {
      stopped = true;
      queue.length = 0;
      try {
        controller?.abort();
      } catch {
        // A call that cannot be given up ends by its own timer; nothing is written of it.
      }
    },

    /** At a start: writes every turn that was not answered when the workbench stopped as failed, and says how many. */
    settle() {
      const count = store.failUnfinished({ error: 'restarted' });
      if (count > 0) logger.info('turns of the asking page that were not answered when the workbench stopped are written as failed', { count });
      return count;
    },

    /** Today's count against the allowance. */
    today() {
      const dayStart = startOfDay(now());
      const { dailyAsks, dailyTokens } = store.settings();
      return { asks: store.askedToday(dayStart), tokens: store.tokensToday(dayStart), limit: { asks: dailyAsks, tokens: dailyTokens } };
    },
  };
}
