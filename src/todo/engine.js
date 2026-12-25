/**
 * The engine that finds what the owner has to do (the spec's 8.1 and 8.2, and the design's sixteenth section,
 * items 10 to 16). It runs in the main thread: the rules score each new message as it comes, and what is worth
 * asking about goes to the model in batches every few minutes. Nothing here speaks to a channel, and no message
 * text is logged.
 *
 * The four ways back to the rules alone: the model is switched off, there is no key, the day's caps are spent,
 * or one batch's answer will not validate three times. A call that fails is none of them: the candidates wait,
 * and only after three failures do they become rule to-dos. A candidate is never left waiting for ever.
 */
import { createHash } from 'node:crypto';
import { inTransaction } from '../sync/store.js';
import { estimateTokens, fingerprintOf, OWN_WORDS, scoreMessage } from './rules.js';
import { coversBatch, extractInput, InvalidOutput, parseExtract } from './llm.js';
import { recipientOf } from './who.js';
import { createTodo } from './store.js';
import { sanitizeError } from '../logging/log.js';
import { attachAsDuplicate, findTwin } from './merge.js';

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
const MINUTE = 60 * 1000;
/** What the rules read: words, words with pictures, a file, a link, a card, a document, a voice with a transcript. */
const TYPES = new Set(['text', 'rich', 'file', 'link', 'card', 'doc', 'voice']);
/** Of one conversation, no more than this many messages go to the model in a minute. */
const PER_CONVERSATION_A_MINUTE = 10;
/** How an own message turns to somebody: the mark before a name, a word that faces people, or a body of people named. */
const TO_SOMEBODY = /[@＠]|你|您|各位|大家|诸位|同志们|同事们|同学们|各(?:部门|科室|班组|单位|组|处|室|中心)/u;
/** How an own message opens with somebody's name (two to four characters, the mark before it left out) and then a pause or a space. */
const OPENS_WITH_A_NAME = /^\s*[@＠]?[\p{Script=Han}]{2,4}(?:[，,：:、]|\s)/u;
/**
 * How the other side says that work given out is done (2026-12-19), and how it says it is not. Only the completed
 * forms count: a bare 「完成」 or 「搞定」 is as often a promise or a refusal (「周五前完成」, 「完成不了」), found in review.
 */
const SAYS_DONE = /已完成|完成了|完成啦|完成喽|搞定了|搞定啦|做好了|做好啦|已提交|提交了|提交啦|已发送|已发给|发出了|发你了|发您了|发过去了|已报送|已上报|报了|报啦|已交|交了|交啦|已反馈|反馈了|已回传|回传了|已办结|已处理|处理了|处理完毕|搞完了|弄好了|办好了|已办好/u;
/** How it says it is not done yet, or only asks; 「没问题」 and 「没关系」 say nothing of the kind. */
const NOT_DONE = /没(?![题关])|未|还没|尚未|不在|不行|没法|无法|不能|不了|来不及|预计|计划|打算|争取|尽量|稍后|晚点|待会|回头|吗|么|呢/u;
const bareName = (value) => [...String(value ?? '').replace(/^[@＠]/u, '').replace(/[\s\p{P}\p{S}]+/gu, '')].join('').toLowerCase();
/**
 * Whether words speak of a piece of work: a run of three of the title's characters, spaces left out, is in them. Two
 * are not enough to tell two pieces of one person's work apart ("提交" is in many titles), except as the whole of
 * a title that is only two characters long.
 */
const speaksOf = (words, title) => {
  const said = String(words ?? '').replace(/\s+/gu, '');
  const needle = String(title ?? '').replace(/\s+/gu, '');
  const run = Math.min(3, needle.length);
  for (let at = 0; at + run <= needle.length; at += 1) if (said.includes(needle.slice(at, at + run))) return true;
  return false;
};
/** Whether a message's sender is the person work was given to: the same name, or one holding the other (a display name often carries more). */
const samePerson = (sender, assignee) => {
  const said = bareName(sender);
  const given = bareName(assignee);
  return (given !== '' && said === given) || (given.length >= 2 && said.includes(given)) || (said.length >= 2 && given.includes(said));
};
/** The grey ones go only on a quiet day: fewer than this many calls, and fewer than 100,000 tokens. */
const QUIET_CALLS = 15;
const QUIET_TOKENS = 100000;

const clip = (text, count) => [...String(text ?? '')].slice(0, count).join('');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

export function createTodoEngine({ db, config, llm, now = Date.now, publish = () => {}, logger = console, setTimer = setTimeout, clearTimer = clearTimeout }) {
  // The models are asked through a chain (2026-12-21): it says whether anything can be asked, and is asked once for an answer. A bare call would only fail when the first round runs.
  if (typeof llm?.ready !== 'function' || typeof llm?.ask !== 'function') throw new TypeError('the engine is given a chain of models, with ready() and ask()');
  const ai = config.ai ?? {};
  const read = (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
  const write = (key, value) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  const settings = () => ({
    enabled: read('todo.enabled') !== 'false',
    role: read('todo.role') ?? '',
    excluded: JSON.parse(read('todo.excluded') ?? '[]'),
    autoActive: read('todo.autoActive') === 'true',
  });
  /** When the finding of to-dos began here; nothing sent more than seven days before it is looked at. */
  const installedAt = () => {
    const kept = read('todo.installedAt');
    if (kept !== null) return Number(kept);
    write('todo.installedAt', now());
    return now();
  };
  /**
   * When the reading of the owner's own messages began (2026-12-19): work the owner gives out is looked for from
   * then on, and nothing sent before it is read, so that the first round does not send a week of it. Five minutes
   * of room take in what was sent while the workbench was down.
   */
  const ownSince = () => {
    const kept = read('todo.ownSince');
    if (kept !== null) return Number(kept);
    write('todo.ownSince', now());
    return now();
  };

  let timer = null;
  let stopped = false;
  let running = null;
  let lastRunAt = null;
  let lastError = '';
  let lastOutcome = { scored: 0, sent: 0, made: 0 };

  const FULL_MESSAGE = `SELECT m.id, m.conv_id, m.text, m.sent_at, m.at_me, m.sender_id, m.sender_name AS sender, m.type, m.is_self, m.is_revoked,
      c.type AS convType, c.title AS title, c.muted, c.pinned, (SELECT count(*) FROM attachments a WHERE a.message_id = m.id) AS files
    FROM messages m JOIN conversations c ON c.id = m.conv_id`;

  /**
   * The other side's word that work given out is done (2026-12-19). A message from the person it was given to, in a
   * conversation where it was given, after that, which says it is done or carries a file, is kept as evidence and
   * the owner is told of it. It closes nothing: the loop is closed by the owner's word alone.
   *
   * It is read as a message is scored, again as one is read again after its words arrived, and once more as a piece
   * is filed: a dispatch and its answer can reach the database within one round, and the answer would be read
   * before the piece existed (found in review). What is to be told to the shell is returned, to be published once
   * the transaction around the writing has committed.
   */
  const givenHere = db.prepare(
    `SELECT t.id AS id, t.title AS title, t.assignee AS assignee,
       (SELECT max(m.sent_at) FROM todo_sources s JOIN messages m ON m.id = s.message_id WHERE s.todo_id = t.id AND m.conv_id = ?1 AND m.sent_at < ?2) AS givenAt
     FROM todos t
     WHERE t.assignee != '' AND t.status IN ('pending', 'active', 'snoozed')
       AND EXISTS (SELECT 1 FROM todo_sources s JOIN messages m ON m.id = s.message_id WHERE s.todo_id = t.id AND m.conv_id = ?1)`,
  );
  const keepEvidence = db.prepare(
    "INSERT INTO todo_events (todo_id, action, reason, at, message_id) SELECT ?, 'evidence', ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM todo_events WHERE todo_id = ? AND message_id = ?)",
  );
  const markEvidence = db.prepare('UPDATE todos SET evidence_at = ? WHERE id = ?');
  const firstNameOf = db.prepare('SELECT filename FROM attachments WHERE message_id = ? ORDER BY id LIMIT 1');
  /** What somebody else has said in a conversation since a moment: read as a piece is filed, for an answer that came first. */
  const saidAfter = db.prepare(
    `SELECT m.id, m.conv_id AS conv_id, m.text, m.sent_at AS sent_at, m.sender_name AS sender, m.is_revoked AS is_revoked,
       (SELECT count(*) FROM attachments a WHERE a.message_id = m.id) AS files
     FROM messages m WHERE m.conv_id = ? AND m.sent_at > ? AND m.is_self = 0 AND m.is_revoked = 0 ORDER BY m.id`,
  );
  const watchReply = (row) => {
    if (row.is_revoked === 1) return [];
    const text = String(row.text ?? '');
    const file = Number(row.files ?? 0) > 0;
    const said = file ? '对方发来了文件' : SAYS_DONE.test(text) && !NOT_DONE.test(text) ? '对方说已完成' : '';
    if (said === '') return [];
    // Only what was said after the work was given, in a conversation where it was given: the same words asked again
    // elsewhere are watched there too, from that ask on.
    const open = givenHere.all(row.conv_id, row.sent_at).filter((one) => one.givenAt !== null && samePerson(row.sender, one.assignee));
    if (open.length === 0) return [];
    // Several pieces of the same person's work may stand open in one conversation. The word is kept for the pieces
    // it speaks of (a run of the title in what was said, or in the name of the file), and, where it speaks of
    // none, for the latest given only: an answer most often answers the last ask.
    const words = [text, file ? firstNameOf.get(row.id)?.filename ?? '' : ''];
    const spoken = open.filter((one) => words.some((part) => speaksOf(part, one.title)));
    const latest = open.slice().sort((a, b) => b.givenAt - a.givenAt || b.id - a.id);
    const told = [];
    for (const one of spoken.length > 0 ? spoken : latest.slice(0, 1)) {
      const at = now();
      if (keepEvidence.run(one.id, said, at, row.id, one.id, row.id).changes === 0) continue;
      markEvidence.run(at, one.id);
      // What the shell is told: who, of what, and what was said.
      told.push({ id: one.id, title: one.title, assignee: one.assignee, reason: said });
    }
    return told;
  };

  /** Scores every message that has not been scored, by channel, from where that channel stopped. */
  async function score() {
    const floor = installedAt() - WEEK;
    const ownFloor = ownSince() - 5 * MINUTE;
    let { excluded } = settings();
    const rules = db.prepare('SELECT id, kind, pattern, enabled FROM rules').all();
    const senders = new Map(db.prepare('SELECT sender_id, confirmed, false_alarms FROM senders_stats').all().map((row) => [row.sender_id, row]));
    const blacklist = new Set(db.prepare('SELECT fingerprint FROM todo_blacklist').all().map((row) => row.fingerprint));
    const known = db.prepare('SELECT message_id FROM candidate_log WHERE message_id = ?');
    const hit = db.prepare('UPDATE rules SET hits = hits + 1 WHERE id = ?');
    const remember = db.prepare(`INSERT INTO candidate_log (message_id, rule_score, tier, hits_json, due_at, due_text, fingerprint, scored_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (message_id) DO UPDATE SET rule_score = excluded.rule_score, tier = excluded.tier, hits_json = excluded.hits_json,
        due_at = excluded.due_at, due_text = excluded.due_text, fingerprint = excluded.fingerprint, scored_at = excluded.scored_at`);
    const mark = db.prepare('INSERT INTO todo_state (channel, scored_to, updated_at) VALUES (?, ?, ?) ON CONFLICT (channel) DO UPDATE SET scored_to = excluded.scored_to, updated_at = excluded.updated_at');
    const byId = db.prepare(`${FULL_MESSAGE} WHERE m.id = ?`);

    const scoreOne = (row) => {
      const stats = senders.get(row.sender_id) ?? { confirmed: 0, false_alarms: 0 };
      const text = String(row.text ?? '');
      // The words of a message are read as of when they were said: "tomorrow" is the day after that, not after today.
      const result = scoreMessage(
        { type: row.type, text },
        {
          rules,
          atMe: row.at_me === 1,
          direct: row.convType === 'single',
          pinned: row.pinned === 1,
          withFile: row.files > 0,
          senderFalseAlarms: stats.false_alarms,
          senderConfirmed: stats.confirmed,
          now: row.sent_at,
        },
      );
      const fingerprint = fingerprintOf(text);
      // The grey zone is for what is said straight to the owner or names them: a group message that does neither
      // is sent only from 0.6 up (the design's sixteenth section, item 12).
      const mine = row.at_me === 1 || row.convType === 'single';
      const tier = blacklist.has(fingerprint) || result.score < 0.3 || (result.score < 0.6 && !mine) ? 'none' : result.score >= 0.6 ? 'send' : 'grey';
      if (known.get(row.id) === undefined) for (const one of result.hits) hit.run(one.id);
      remember.run(row.id, result.score, tier, JSON.stringify(result.hits), result.due?.at ?? null, result.due?.text ?? '', fingerprint, now());
      return 1;
    };

    /**
     * The owner's own message: a candidate only where it reads as a word to somebody (2026-12-19). The doing words
     * and the time words are the book's, read as said straight to somebody, for the owner is speaking to a person,
     * not to a room. The somebody is the mark before a name, a word turned to people, a name that opens the
     * message, or the direct chat itself, where whatever he asks is asked of the one other person. There a line
     * that names a day and says nothing more (「明天见」) is a candidate too, and the model turns it away: a doing
     * word asked for there would lose the asks that stand without one (「周报明天中午前给我」; decided in review,
     * 2026-12-19, on a count over two weeks of the real base and on what the model said of made-up lines). Which of them
     * really is work given out, and to whom, is the model's to say: the rule book's words for what is no to-do do
     * not vet them here, for 「请提交周报」 is an ordinary dispatch (found in review). What he said of his own words
     * before keeps them from being asked again, and only those. Nothing sent before the reading began is looked at.
     */
    const scoreOwn = (row) => {
      if (row.sent_at < ownFloor) return 0;
      const text = String(row.text ?? '');
      const result = scoreMessage({ type: row.type, text }, { rules, now: row.sent_at, direct: true });
      const fingerprint = fingerprintOf(text);
      const turned = TO_SOMEBODY.test(text) || OPENS_WITH_A_NAME.test(text) || row.convType === 'single';
      const given = result.clue && turned && !blacklist.has(OWN_WORDS + fingerprint);
      if (known.get(row.id) === undefined) for (const one of result.hits) hit.run(one.id);
      remember.run(row.id, result.score, given ? 'send' : 'none', JSON.stringify(result.hits), result.due?.at ?? null, result.due?.text ?? '', fingerprint, now());
      return 1;
    };

    let counted = 0;
    const channels = db.prepare('SELECT DISTINCT channel FROM messages').all().map((row) => row.channel);
    for (const channel of channels) {
      let after = db.prepare('SELECT scored_to AS after FROM todo_state WHERE channel = ?').get(channel)?.after ?? 0;
      // The water mark goes only as far as the rows that were actually read. If the process stops before the next
      // batch, those rows are still ahead of it and are read next time. `newest` is only this run's upper bound.
      const newest = db.prepare('SELECT max(id) AS id FROM messages WHERE channel = ?').get(channel)?.id ?? 0;
      // On the first run of a channel, the whole archive is behind it and all but its last week will never be
      // looked at. The first message that is recent enough is found in one pass, and the reading starts there.
      if (after === 0) {
        const firstKept = db.prepare('SELECT min(id) AS id FROM messages WHERE channel = ? AND sent_at >= ?').get(channel, floor)?.id;
        if (firstKept === undefined || firstKept === null) after = newest;
        else after = Math.max(after, firstKept - 1);
      }
      // Two hundred at a time, written before the next two hundred are read: a first run over a whole archive
      // never holds it in memory, and the event loop is given back between the batches.
      for (;;) {
        // Inclusion can rewind the stored water mark while this run yields between batches. Pick that rewind and
        // the new scope up before reading again; the old local cursor must never write over them.
        const stored = db.prepare('SELECT scored_to AS after FROM todo_state WHERE channel = ?').get(channel);
        if (stored !== undefined && stored.after < after) after = stored.after;
        excluded = settings().excluded;
        const rows = db.prepare(`${FULL_MESSAGE} WHERE m.channel = ? AND m.id > ? AND m.id <= ? ORDER BY m.id LIMIT 200`).all(channel, after, newest);
        if (rows.length === 0) break;
        const told = [];
        inTransaction(db, () => {
          for (const row of rows) {
            after = row.id;
            if (row.sent_at < floor || row.is_revoked === 1 || row.muted === 1 || row.convType === 'app') continue;
            if (excluded.includes(row.conv_id) || !TYPES.has(row.type)) continue;
            // What somebody else sent is read for what the owner has to do, and for a word that work given out is
            // done; what the owner sent, for work given out.
            if (row.is_self === 1) counted += scoreOwn(row);
            else {
              counted += scoreOne(row);
              told.push(...watchReply(row));
            }
          }
          mark.run(channel, after, now());
        });
        // Told only after the filing transaction has committed.
        for (const one of told) publish('todo.evidence', one);
        if (rows.length < 200) break;
        await new Promise((resolve) => setImmediate(resolve));
      }
      mark.run(channel, newest, now());
    }
    // A message whose words came after it was scored - an encrypted one that was filled in later - is scored again,
    // but only while it was never sent to the model and nothing was decided of it.
    const changed = db
      .prepare('SELECT m.id AS id, m.text AS text, c.fingerprint AS fingerprint FROM candidate_log c JOIN messages m ON m.id = c.message_id WHERE c.sent_at IS NULL AND c.decided_at IS NULL AND c.todo_id IS NULL AND c.rule_score < 0.6 AND m.synced_at > c.scored_at')
      .all();
    const told = [];
    inTransaction(db, () => {
      for (const row of changed) {
        if (fingerprintOf(row.text) === row.fingerprint) continue;
        const full = byId.get(row.id);
        if (full === undefined || excluded.includes(full.conv_id)) continue;
        if (full.is_self === 1) counted += scoreOwn(full);
        else {
          counted += scoreOne(full);
          // An answer whose words arrived late is watched as it is read again (found in review).
          told.push(...watchReply(full));
        }
      }
    });
    for (const one of told) publish('todo.evidence', one);
    return counted;
  }

  const WAITING = `SELECT c.message_id AS id, c.rule_score AS score, c.tier, c.due_at AS dueAt, c.due_text AS dueText, c.fingerprint AS fingerprint,
      c.attempts AS attempts, c.errors AS errors, m.conv_id AS convId, m.text AS text, m.sent_at AS sentAt, m.channel AS channel,
      m.is_revoked AS revoked, v.muted AS muted, v.type AS convType, v.title AS title, m.at_me AS atMe, m.is_self AS isSelf, m.sender_name AS sender
    FROM candidate_log c JOIN messages m ON m.id = c.message_id JOIN conversations v ON v.id = m.conv_id
    WHERE c.todo_id IS NULL AND c.decided_at IS NULL`;

  const decide = db.prepare('UPDATE candidate_log SET decided_at = ?, todo_id = ?, model_json = ? WHERE message_id = ?');
  // Decided with no to-do because the model read the task as somebody else's (2026-12-19): what it said is kept,
  // and whom it gave the task to where it named somebody, and the judgement is marked so that it is found again
  // even where nobody was named.
  const decideOthers = db.prepare("UPDATE candidate_log SET decided_at = ?, todo_id = NULL, model_json = ?, assignee = ?, others = 1 WHERE message_id = ?");
  // Whom the work of a message that made a to-do was given to.
  const given = db.prepare('UPDATE candidate_log SET assignee = ? WHERE message_id = ?');
  const sent = db.prepare('UPDATE candidate_log SET sent_at = ?, attempts = attempts + 1 WHERE message_id = ?');
  const failed = db.prepare('UPDATE candidate_log SET errors = errors + 1 WHERE message_id = ?');
  // The model written down is the one the provider names in its answer, as before; which model of the list was asked is written beside it (2026-12-21), for the provider's name is not always the list's.
  const job = db.prepare('INSERT INTO ai_jobs (kind, status, model, input_hash, items, input_tokens, output_tokens, took_ms, error, at, model_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const attachmentOf = (messageId) => db.prepare('SELECT filename, size FROM attachments WHERE message_id = ? ORDER BY id LIMIT 1').get(messageId) ?? null;
  // The messages beside one, as the model is shown them: under the sender's name, except the owner's own, which say so.
  const contextOf = (row) => {
    const said = (one) => ({ sender: one.isSelf === 1 ? '我' : one.sender, at: one.at, text: one.text });
    const before = db.prepare('SELECT sender_name AS sender, is_self AS isSelf, sent_at AS at, text FROM messages WHERE conv_id = ? AND id < ? AND is_revoked = 0 ORDER BY id DESC LIMIT 3').all(row.convId, row.id).reverse().map(said);
    const after = db.prepare('SELECT sender_name AS sender, is_self AS isSelf, sent_at AS at, text FROM messages WHERE conv_id = ? AND id > ? AND is_revoked = 0 ORDER BY id LIMIT 3').all(row.convId, row.id).map(said);
    return { before, after };
  };

  /** One round of asking and filing, after the scoring. */
  async function ask() {
    let at = now();
    const { enabled, role, autoActive, excluded } = settings();
    const inScope = (row) => row.revoked !== 1 && row.muted !== 1 && row.convType !== 'app' && !excluded.includes(row.convId);
    let dayStart = new Date(at).setHours(0, 0, 0, 0);
    // Only the finding's own calls are the day's calls (2026-12-21): a model tested from the page, and the questions of the page of asking later, are written to the same table and spend nothing here.
    const usageOn = (start) => db.prepare("SELECT count(*) AS calls, COALESCE(sum(input_tokens + output_tokens), 0) AS tokens FROM ai_jobs WHERE at >= ? AND kind = 'extract'").get(start);
    let used = usageOn(dayStart);
    // A long round can cross midnight. A call belongs to the day on which it was made, and the next batch reads
    // the new day's allowance instead of spending what was left of yesterday's.
    const syncDay = () => {
      at = now();
      const start = new Date(at).setHours(0, 0, 0, 0);
      if (start !== dayStart) {
        dayStart = start;
        used = usageOn(dayStart);
      }
      return at;
    };
    let made = 0;
    let asked = 0;
    const isBlacklisted = db.prepare('SELECT fingerprint FROM todo_blacklist WHERE fingerprint = ?');
    const currentScope = db.prepare('SELECT m.conv_id AS convId, m.is_revoked AS revoked, v.muted AS muted, v.type AS convType FROM messages m JOIN conversations v ON v.id = m.conv_id WHERE m.id = ?');
    const inScopeNow = (row) => {
      const current = currentScope.get(row.id);
      return current !== undefined && current.revoked !== 1 && current.muted !== 1 && current.convType !== 'app' && !settings().excluded.includes(current.convId);
    };

    const file = (row, item, tier, assignee = '') => {
      // An awaited answer carries a stale snapshot. Check it once before doing the work, then again under the same
      // write lock as the insert or merge: a sync worker can commit between an unlocked check and creation.
      if (!inScopeNow(row)) return;
      // What became of the message is written down with the name of whom the work was given to, where there is one.
      const settle = (todoId, json, when = at) => {
        decide.run(when, todoId, json, row.id);
        if (assignee !== '') given.run(assignee, row.id);
      };
      let created = null;
      // What the other side has said in that conversation after this ask, for a piece made or found now: an answer
      // can have reached the database before the piece existed (found in review).
      const answered = [];
      const lookBack = () => {
        if (assignee !== '') answered.push(...saidAfter.all(row.convId, row.sentAt).flatMap(watchReply));
      };
      inTransaction(db, () => {
        if (!inScopeNow(row)) return;
        // The owner can dismiss these words after they were queued, even while a call is on his way: his own words
        // under their own mark.
        if (isBlacklisted.get(row.isSelf === 1 ? OWN_WORDS + row.fingerprint : row.fingerprint) !== undefined) {
          settle(null, item === null ? '' : JSON.stringify(item), now());
          return;
        }
        // A title begins where the words begin: forty blank lines pasted before a sentence are no title.
        const words = clip(row.text.trim(), 40);
        const title = item === null || item.title === '' ? words : item.title;
        if (title === '') {
          // Nothing to show a to-do by: it is decided and not made, and does not hold up every later round.
          settle(null, item === null ? '' : JSON.stringify(item));
          return;
        }
        const dueAt = item?.dueAt ?? row.dueAt;
        const dueText = item !== null && item.dueAt !== null ? item.dueText : row.dueText;
        // Work given to somebody is the same work only as work given to the same somebody, and never as a to-do of
        // the owner's own (2026-12-19): the fingerprint leaves the name out, so the twin is looked for among to-dos
        // given to the same somebody.
        const twin = findTwin(db, { fingerprint: row.fingerprint, title, basis: item?.basis ?? '', at: row.sentAt, dueAt, attachment: attachmentOf(row.id), assignee });
        if (twin !== null) {
          attachAsDuplicate(db, twin, { messageId: row.id, dueAt, dueText, now: at });
          settle(twin, item === null ? '' : JSON.stringify(item));
          lookBack();
          return;
        }
        const id = createTodo(db, {
          title,
          kind: item?.kind ?? '',
          detail: item?.detail ?? '',
          dueAt,
          dueText,
          priority: item?.priority ?? '中',
          ownerIsMe: item?.ownerIsMe ?? true,
          // Whom the work was given to: a to-do with a name is the owner's to keep track of, not to do.
          assignee,
          deliverable: item?.deliverable ?? '',
          deliverTo: item?.deliverTo ?? '',
          confidence: item?.confidence ?? 0,
          ruleScore: row.score,
          tier,
          reason: item?.reason ?? '',
          basis: item?.basis ?? '',
          fingerprint: row.fingerprint,
          fromMessageId: row.id,
          sources: [{ messageId: row.id, role: 'origin' }],
          // Work given out always waits for the owner's "是", whoever sure the model is.
          status: assignee === '' && tier === 'high' && autoActive ? 'active' : 'pending',
          now: at,
        });
        settle(id, item === null ? '' : JSON.stringify(item));
        lookBack();
        created = { id, tier, channel: row.channel };
      });
      // Announce only after the filing transaction has committed.
      if (created !== null) {
        publish('todo.new', created);
        made += 1;
      }
      for (const one of answered) publish('todo.evidence', one);
    };

    /** What the rules alone make of the candidates that are strong enough. `keepWeak` leaves the grey ones waiting. */
    const fallback = (rows, keepWeak = false) => {
      for (const row of rows) {
        if (!inScopeNow(row)) continue;
        // Work the owner gave out is nobody's to-do without the model's reading of whom it was given to.
        if (row.isSelf === 1) {
          if (!keepWeak) decide.run(at, null, '', row.id);
          continue;
        }
        if (row.score >= 0.6) file(row, null, 'rule');
        else if (!keepWeak) decide.run(at, null, '', row.id);
      }
    };

    // A fingerprint blacklisted after its message was scored is decided without another call, and can never reach
    // the rule fallback below. The point-of-filing check above also covers a dismissal made during a call.
    for (const row of db.prepare(`${WAITING} AND EXISTS (SELECT 1 FROM todo_blacklist b WHERE b.fingerprint = CASE WHEN m.is_self = 1 THEN ? || c.fingerprint ELSE c.fingerprint END)`).all(OWN_WORDS)) decide.run(at, null, '', row.id);

    // What failed three times, or waited three rounds without ever being answered, waits no longer. A message now
    // outside the owner's scope keeps waiting instead: bringing it back must not turn a revocation into a to-do.
    fallback(db.prepare(`${WAITING} AND (c.errors >= 3 OR c.attempts >= 3)`).all().filter(inScope));
    // A candidate that has waited a week without being sent is not sent at all.
    for (const row of db.prepare(`${WAITING} AND c.scored_at < ?`).all(at - WEEK).filter(inScope)) decide.run(at, null, '', row.id);

    // The scope is looked at again here, not only when the message was scored: a group the owner has left out or
    // muted since, a message taken back since, is not sent. Such a one is left waiting, not decided: taken back
    // into the scope, it goes with the next round.
    const waiting = db
      .prepare(`${WAITING} AND c.tier IN ('send', 'grey') AND c.scored_at >= ? ORDER BY CASE c.tier WHEN 'send' THEN 0 ELSE 1 END, c.rule_score DESC, c.message_id`)
      .all(at - WEEK)
      .filter(inScope);
    // Whether a model can be asked is the chain's to say (2026-12-21): the list is the page's, and a model with a key of its own is enough.
    const off = !enabled || !llm.ready('extract');
    const spent = used.calls >= (ai.dailyCallCap ?? 30) || used.tokens >= (ai.dailyTokenCap ?? 200000);
    if (off || spent || waiting.length === 0) {
      fallback(waiting, true);
      return { sent: 0, made };
    }

    const quiet = used.calls < QUIET_CALLS && used.tokens < QUIET_TOKENS;
    const recent = new Map(
      db.prepare('SELECT m.conv_id AS convId, count(*) AS n FROM candidate_log c JOIN messages m ON m.id = c.message_id WHERE c.sent_at >= ? GROUP BY m.conv_id').all(at - MINUTE).map((row) => [row.convId, row.n]),
    );
    const batches = [];
    let batch = [];
    let tokens = 0;
    // The sure ones go first, and only then the grey ones: the two never share a call. What the owner gave out is
    // asked in a batch of its own in between: the model is asked another question of it (2026-12-19). The daily cap
    // is enforced again before each batch, not here: if midnight passes during the round, the later batches have a new day.
    const isOwn = (row) => row.isSelf === 1;
    const groups = [waiting.filter((row) => row.tier === 'send' && !isOwn(row)), waiting.filter((row) => row.tier === 'send' && isOwn(row)), waiting.filter((row) => row.tier === 'grey' && !isOwn(row))];
    for (const group of groups) {
      for (const row of group) {
        if (row.tier === 'grey' && !quiet) continue;
        const inMinute = recent.get(row.convId) ?? 0;
        if (inMinute >= PER_CONVERSATION_A_MINUTE) continue;
        // Each message tells the model which chat it is in, who sent it, whether it names the recipient and whether
        // the recipient sent it (2026-12-19).
        const payload = { id: row.id, where: row.title, sender: row.isSelf === 1 ? '我' : row.sender, at: row.sentAt, said: row.text, chat: row.convType === 'single' ? '单聊' : '群聊', atMe: row.atMe === 1, fromMe: row.isSelf === 1, ...contextOf(row) };
        const cost = estimateTokens(JSON.stringify(payload));
        if (batch.length >= (ai.batchItems ?? 10) || tokens + cost > (ai.batchTokens ?? 6000)) {
          if (batch.length > 0) batches.push(batch);
          batch = [];
          tokens = 0;
        }
        batch.push({ row, payload, cost });
        tokens += cost;
        recent.set(row.convId, inMinute + 1);
      }
      if (batch.length > 0) {
        batches.push(batch);
        batch = [];
        tokens = 0;
      }
    }

    const unsent = [];
    for (const one of batches) {
      syncDay();
      // The list may have been emptied while this round ran (the last model that could be asked was switched off on the page): the batch is not sent and is no call; it is made by the rules with the rest that was left, as when the model is off.
      if (!llm.ready('extract')) {
        unsent.push(...one.map((item) => item.row));
        continue;
      }
      // What this round has already spent counts before the next call is paid for: a round of many batches must not
      // run past the day's caps because they were read only once, at its beginning.
      if (used.calls >= (ai.dailyCallCap ?? 30) || used.tokens >= (ai.dailyTokenCap ?? 200000)) {
        unsent.push(...one.map((item) => item.row));
        continue;
      }
      const live = one.filter((item) => inScopeNow(item.row));
      if (live.length === 0) continue;
      const rows = live.map((item) => item.row);
      const payloads = live.map((item) => item.payload);
      const { system, user } = extractInput(payloads, { now: at, role, who: recipientOf(db) });
      const hash = sha256(`${system}${user}`);
      if (db.prepare("SELECT id FROM ai_jobs WHERE input_hash = ? AND at >= ? AND status != 'error'").get(hash, dayStart) !== undefined) {
        // The same input is not paid for twice. It counts as a wait, and three waits end in the rules.
        for (const row of rows) sent.run(at, row.id);
        fallback(rows.filter((row) => row.attempts + 1 >= 3));
        continue;
      }
      for (const row of rows) sent.run(at, row.id);
      let parsed = null;
      let invalid = 0;
      for (let attempt = 1; attempt <= 3 && parsed === null; attempt += 1) {
        syncDay();
        // A retry is a new transmission. If any row left the scope while the previous answer was on its way, stop
        // this batch rather than sending that text again; everything still in scope can be grouped afresh next round.
        if (rows.some((row) => !inScopeNow(row))) break;
        if (used.calls >= (ai.dailyCallCap ?? 30) || used.tokens >= (ai.dailyTokenCap ?? 200000)) break;
        const callAt = at;
        let answer;
        try {
          // An answer of a model that is not the last must be about every item of the batch, or the next model is asked for all of it: the chain judges that by this.
          answer = await llm.ask({ system, user, purpose: 'extract', check: (text) => coversBatch(text, rows.map((row) => ({ id: row.id }))) });
        } catch (err) {
          asked += 1;
          used.calls += 1;
          // The model that failed is named by the chain on the error; where none is named, none is written.
          job.run('extract', 'error', err?.model ?? '', hash, rows.length, 0, 0, 0, String(err?.kind ?? err?.name ?? 'error').slice(0, 40), callAt, err?.modelId ?? '');
          for (const row of rows) failed.run(row.id);
          syncDay();
          break;
        }
        asked += 1;
        used.calls += 1;
        used.tokens += answer.inputTokens + answer.outputTokens;
        // The answer is read against the clock when it arrived; the accounting line keeps the call's own start day.
        const answerAt = now();
        try {
          parsed = parseExtract(answer.text, payloads, { now: answerAt });
          job.run('extract', 'ok', answer.model, hash, rows.length, answer.inputTokens, answer.outputTokens, answer.tookMs, '', callAt, answer.modelId ?? '');
        } catch (err) {
          if (!(err instanceof InvalidOutput)) throw err;
          invalid += 1;
          job.run('extract', 'invalid', answer.model, hash, rows.length, answer.inputTokens, answer.outputTokens, answer.tookMs, 'the answer could not be read', callAt, answer.modelId ?? '');
        }
        syncDay();
      }
      if (parsed === null) {
        // Three answers that would not validate make the whole batch rule to-dos. A call that failed is not one
        // yet: only its third failure makes it one.
        if (invalid >= 3) fallback(rows);
        else fallback(rows.filter((row) => row.errors + 1 >= 3));
        continue;
      }
      for (const row of rows) {
        const item = parsed.get(row.id);
        if (item === undefined) continue; // an answer missing an item leaves it for the next round
        if (!item.needs) {
          decide.run(at, null, JSON.stringify(item), row.id);
          continue;
        }
        // Work the owner gave out (2026-12-19): a to-do only where the model says to whom it was given.
        const given = row.isSelf === 1 ? item.assignee : '';
        // A task the model says is somebody else's makes no to-do (2026-12-19): it used to go to 待确认 like any
        // other. Only where it names that somebody: measured with the model, told otherwise it set aside every
        // request that named nobody, and a task that names nobody is the recipient's to say yes or no to. The
        // record keeps what the model judged and whom it gave the task to. Not of the owner's own message: of
        // those the model is told to write ownerIsMe false always, and what is asked of them is whether work was
        // given out, and to whom. Nor where the message names the owner himself: whatever the model says, that one
        // is his to say yes or no to (found in review).
        if (row.isSelf !== 1 && row.atMe !== 1 && item.ownerIsMe === false && item.assignee !== '') {
          decideOthers.run(at, JSON.stringify(item), item.assignee ?? '', row.id);
          continue;
        }
        const ruleHigh = row.score >= 0.85;
        const modelHigh = item.confidence >= 0.9;
        const tier = ruleHigh && modelHigh ? 'high' : ruleHigh || modelHigh || row.score >= 0.6 || item.confidence >= 0.6 ? 'medium' : null;
        if (tier === null || (row.isSelf === 1 && given === '')) {
          decide.run(at, null, JSON.stringify(item), row.id);
          continue;
        }
        file(row, item, tier, given);
      }
    }
    fallback(unsent, true);
    return { sent: asked, made };
  }

  async function run() {
    if (running !== null) return running;
    running = (async () => {
      const scored = await score();
      const outcome = await ask();
      lastRunAt = now();
      lastOutcome = { scored, ...outcome };
      return lastOutcome;
    })();
    try {
      return await running;
    } catch (err) {
      lastError = String(err?.message ?? err).slice(0, 200);
      throw err;
    } finally {
      running = null;
    }
  }

  const later = () => {
    if (stopped) return;
    timer = setTimer(
      () => {
        run()
          .catch((err) => logger.error?.('the to-do round failed', { error: sanitizeError(err) }))
          .finally(later);
      },
      Math.max(1, Number(ai.intervalMinutes ?? 10)) * MINUTE,
    );
    timer?.unref?.();
  };

  return {
    /** Writes down when the finding began (once), runs a round, and keeps running one every few minutes. */
    start() {
      installedAt();
      stopped = false;
      void run().catch((err) => logger.error?.('the to-do round failed', { error: sanitizeError(err) }));
      later();
    },
    /** Stops the rounds, and waits for one that is going on: it must be over before the database closes under it. */
    async stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
      if (running !== null) await running.catch(() => {});
    },
    run,
    score,
    state: () => ({ installedAt: installedAt(), lastRunAt, lastError, outcome: lastOutcome, running: running !== null }),
  };
}
