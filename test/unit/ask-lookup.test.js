import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FIXED_NOW, OWNER } from '../fixtures/ask-corpus.mjs';
import { migrated } from '../helpers.js';
import { writeCorpus } from '../helpers/corpus.js';
import { upsertMessages } from '../../src/sync/store.js';
import { spaceCjk } from '../../src/db/fts.js';
import { createTodo } from '../../src/todo/store.js';
import { MOST_HITS, MOST_OF_ONE, MOST_QUERIES, MOST_TODOS, PER_CONVERSATION, findForAsking } from '../../src/ask/lookup.js';
import { messagesById, messagesInScope, wordsOfMessage } from '../../src/server/read/ask.js';

/**
 * The finding of a lookup of the asking page (2026-12-22), on the made-up corpus with the noise of an office: what is
 * found and in what order, what is let go of, what is taken along beside, and how much of the index one turn may ask.
 * No model is spoken to: the plans are written here as models would answer.
 */

const DAY = 86_400_000;
const ids = (found) => found.hits.map((one) => one.message.id);
const aroundIds = (found) => found.around.map((one) => one.message.id);
const visible = (message) => [...wordsOfMessage(message).replace(/\s/gu, '')].length;
const search = (words, more = {}) => ({ words, since: null, until: null, ...more });
const plan = (...searches) => ({ searches });

function corpus(t) {
  const db = migrated();
  const written = writeCorpus(db);
  t.after(() => db.close());
  /** Finds with the plan, counting how often the index was let go between two searches. */
  const find = (searches, more = {}) => {
    let yields = 0;
    const found = findForAsking(db, { plan: searches, channel: 'all', span: 'all', now: FIXED_NOW, yieldTo: async () => { yields += 1; }, ...more });
    return found.then((value) => ({ ...value, yields }));
  };
  const mute = (title) => db.prepare("UPDATE conversations SET muted = 1 WHERE channel = 'wecom' AND title = ?").run(title);
  return { db, ...written, find, mute };
}

test('what was asked for is among the first twenty, with what was said just before and just after it', async (t) => {
  const { idOf, find } = corpus(t);
  const found = await find(plan(search(['整改', '报告'])));
  assert.ok(found.hits.length > 0 && found.hits.length <= MOST_HITS, `${found.hits.length} hits`);
  assert.ok(ids(found).includes(idOf.get('L01')));
  assert.ok(ids(found).includes(idOf.get('L06')));
  const ofL01 = found.around.filter((one) => one.of === idOf.get('L01')).map((one) => one.message.id);
  // The day before and a minute later are its neighbours; five days before and twenty-five hours after are not.
  assert.deepEqual(ofL01, [idOf.get('L03'), idOf.get('L02')]);
  const hit = found.hits.find((one) => one.message.id === idOf.get('L01'));
  assert.deepEqual([hit.found, hit.conversation.title], [1, '林远']);
  assert.match(hit.body, /提交整改报告/u);
  assert.deepEqual([found.outside, found.dateMiss, found.askedOf], [false, false, null]);
});

test('a message is found by its own words; the name of its group alone does not find it', async (t) => {
  const { idOf, conversationOf, find } = corpus(t);
  const own = await find(plan(search(['安全生产'])));
  assert.ok(own.hits.length > 0);
  for (const one of own.hits) assert.ok(wordsOfMessage(one.message).includes('安全生产'), one.message.text);
  assert.ok(own.hits.some((one) => one.conversation.id === conversationOf.get('safety')));
  assert.ok(ids(own).includes(idOf.get('K01')));
  const named = await find(plan(search(['冬季安全生产'])));
  assert.ok(named.hits.length > 0);
  assert.ok(named.hits.every((one) => one.conversation.id === conversationOf.get('safety') && one.message.text.includes('冬季安全生产')));
});

test('a word that is a contact’s name also finds what he sent and his chat; it does not find what somebody else said elsewhere', async (t) => {
  const { idOf, find } = corpus(t);
  const found = await find(plan(search(['林远', '报告'])));
  assert.ok(ids(found).includes(idOf.get('L01')));
  assert.ok(ids(found).includes(idOf.get('L06')));
  assert.ok(!ids(found).includes(idOf.get('N5-2')));
});

test('acknowledgements come last: a word or two alone is taken only to fill the twenty', async (t) => {
  const { find } = corpus(t);
  const found = await find(plan(search(['收到'])));
  assert.equal(found.hits.length, MOST_HITS);
  const lengths = found.hits.map((one) => (visible(one.message) <= 4 ? 0 : 1));
  assert.deepEqual(lengths, lengths.slice().sort((a, b) => b - a));
  assert.ok(lengths.includes(0) && lengths.includes(1));
});

test('no more than five of one conversation in a search, and eight in the twenty', async (t) => {
  const { conversationOf, find } = corpus(t);
  const ofOne = (found, at) => found.hits.filter((one) => one.conversation.id === at).length;
  const one = await find(plan(search(['整改'])));
  assert.ok(ofOne(one, conversationOf.get('safety')) <= PER_CONVERSATION);
  const found = await find(plan(search(['整改']), search(['通知'])));
  assert.equal(found.hits.length, MOST_HITS);
  const counts = new Map();
  for (const one of found.hits) counts.set(one.conversation.id, (counts.get(one.conversation.id) ?? 0) + 1);
  assert.ok([...counts.values()].every((count) => count <= MOST_OF_ONE));
});

test('a message two searches found stands before what one of them found', async (t) => {
  const { idOf, find } = corpus(t);
  const found = await find(plan(search(['整改报告']), search(['周五17:00前'])));
  const first = found.hits[0];
  assert.deepEqual([first.message.id, first.found], [idOf.get('L01'), 2]);
  assert.ok(found.hits.slice(1).every((one) => one.found === 1));
});

test('a search that found nothing is made with its first word alone and with its last; few together they are both taken, else the one that found fewer', async (t) => {
  const { idOf, find } = corpus(t);
  // The message that answers says 「今天下午3点」: the word of the day alone finds nothing, the other does.
  const meeting = await find(plan(search(['会议', '12月15日'], { since: '2026-12-15', until: '2026-12-15' })));
  assert.deepEqual(meeting.searched.map((one) => [one.words, one.found > 0]), [[['会议', '12月15日'], false], [['会议'], true], [['12月15日'], false]]);
  assert.ok(ids(meeting).includes(idOf.get('K01')));
  assert.deepEqual([meeting.queries, meeting.yields, meeting.dateMiss], [3, 2, false]);
  // Both alone find something, and together more than the twenty could hold: fewer is taken, for the word in fewer
  // messages is the one that says more. No message has both 「培训」 and 「通知」, and the notices say nothing of training.
  const training = await find(plan(search(['培训', '通知'])));
  assert.deepEqual([training.searched[0].found, training.searched[1].words, training.searched[2].words], [0, ['培训'], ['通知']]);
  assert.ok(training.searched[1].found + training.searched[2].found > 20 && training.searched[1].found < training.searched[2].found);
  assert.deepEqual(['M05', 'Q09', 'K01'].map((key) => ids(training).includes(idOf.get(key))), [true, true, false]);
  // Both alone find something, and little: both are taken, so that nothing is lost by choosing.
  const few = await find(plan(search(['批下来', '断开'])));
  assert.deepEqual([few.searched.map((one) => one.found), ids(few).length, ['M10', 'P06'].map((key) => ids(few).includes(idOf.get(key)))], [[0, 1, 1], 2, [true, true]]);
  assert.ok(few.hits.every((one) => one.found === 1));
  // An end that found nothing lets go of its last character (as a search of one word does), after every search was made
  // with its ends; what it then found stands beside what the other end found. The question says 「考勤汇总表」, the file is 「考勤汇总.xlsx」.
  const file = await find(plan(search(['考勤汇总表', '已发'])));
  assert.deepEqual([file.searched.map((one) => [one.words, one.found > 0]), ids(file).includes(idOf.get('P18'))], [
    [
      [['考勤汇总表', '已发'], false],
      [['考勤汇总表'], false],
      [['已发'], true],
      [['考勤汇总'], true],
    ],
    true,
  ]);
  assert.deepEqual([file.searched[2].found + file.searched[3].found <= 20, file.hits.find((one) => one.message.id === idOf.get('P18'))?.found], [true, 1]);
  // The same word twice is one word: it is not searched for again by itself; at the end, with nothing at all, the
  // first search is made once with the names of conversations, as for any turn.
  const twice = await find(plan(search(['kaoqin1.xlsx', 'kaoqin1.xlsx'])));
  assert.deepEqual([twice.searched.map((one) => [one.words, one.everywhere === true]), twice.queries], [[[['kaoqin1.xlsx', 'kaoqin1.xlsx'], false], [['kaoqin1.xlsx'], false], [['kaoqin1.xlsx', 'kaoqin1.xlsx'], true]], 3]);
  // What was found at once is not searched for again.
  const atOnce = await find(plan(search(['值班表'])));
  assert.deepEqual([atOnce.queries, atOnce.yields, ids(atOnce).includes(idOf.get('P01'))], [1, 0, true]);
});

test('the searches of a turn are made in passes: every search with its ends first, then without the days the model named, then with a character let go', async (t) => {
  const { find } = corpus(t);
  // Four searches of one word of five characters that nothing holds, three of them of a day. Sixteen searches are
  // theirs, in this order: each once and once with the names of conversations (eight); the day let go of, for each
  // search that named one (three); then a character let go of, from the first search on, until the sixteen are used.
  const none = ['不存在的词汇'];
  const day = { since: '2026-12-06', until: '2026-12-06' };
  const found = await find(plan(search(none, day), search(none, day), search(none, day), search(none)));
  assert.deepEqual(
    found.searched.map((one) => [one.words.join(''), one.everywhere === true]),
    [
      ['不存在的词汇', false],
      ['不存在的词汇', true],
      ['不存在的词汇', false],
      ['不存在的词汇', true],
      ['不存在的词汇', false],
      ['不存在的词汇', true],
      ['不存在的词汇', false],
      ['不存在的词汇', true],
      ['不存在的词汇', false],
      ['不存在的词汇', false],
      ['不存在的词汇', false],
      ['不存在的词', false],
      ['不存在的', false],
      ['不存在的词', false],
      ['不存在的', false],
      ['不存在的词', false],
    ],
  );
  assert.deepEqual([found.queries, found.searched.length, found.hits.length], [MOST_QUERIES, MOST_QUERIES, 0]);
});

test('a search of one word that found nothing is made once with the names of conversations, then lets go of its last character, twice at the most, down to two', async (t) => {
  const { idOf, conversationOf, find } = corpus(t);
  // The file is 「考勤汇总.xlsx」 and the question says 「考勤汇总表」.
  const file = await find(plan(search(['考勤汇总表'])));
  const tried = (one) => [one.words, one.found > 0, one.everywhere === true];
  assert.deepEqual([file.searched.map(tried), ids(file)], [
    [
      [['考勤汇总表'], false, false],
      [['考勤汇总表'], false, true],
      [['考勤汇总'], true, false],
    ],
    [idOf.get('P18')],
  ]);
  assert.equal(file.queries, 3);
  assert.deepEqual((await find(plan(search(['巡检记录表'])))).searched.map((one) => one.words), [['巡检记录表'], ['巡检记录表'], ['巡检记录']]);
  // A word that names a conversation finds its messages by the name before any character is let go of.
  const named = await find(plan(search(['整改群'])));
  assert.deepEqual([named.searched.map(tried), named.queries], [
    [
      [['整改群'], false, false],
      [['整改群'], true, true],
    ],
    2,
  ]);
  assert.ok(named.hits.length > 0 && named.hits.every((one) => one.conversation.id === conversationOf.get('safety')));
  // Twice at the most, and a word that is not Chinese characters alone is not cut.
  assert.deepEqual((await find(plan(search(['不存在的词汇'])))).searched.map((one) => [one.words, one.found]), [[['不存在的词汇'], 0], [['不存在的词汇'], 0], [['不存在的词'], 0], [['不存在的'], 0]]);
  assert.deepEqual((await find(plan(search(['kaoqin.xlsx'])))).searched.map((one) => [one.words, one.found]), [[['kaoqin.xlsx'], 0], [['kaoqin.xlsx'], 0]]);
  // A word of two characters has nothing to let go of: once in its own columns, once with the names.
  assert.deepEqual((await find(plan(search(['虚词'])))).searched.length, 2);
});

test('a turn asks the index sixteen times at the most', async (t) => {
  const { find } = corpus(t);
  // Three words of four characters: twelve, the most one search may hold.
  const none = ['不存在的', '没有的词', '还是没有'];
  const day = { since: '2026-12-06', until: '2026-12-06' };
  const found = await find(plan(search(none, day), search(none, day), search(none, day), search(none, day)));
  assert.deepEqual([found.queries, found.searched.length, found.hits.length], [MOST_QUERIES, MOST_QUERIES, 0]);
});

test('a search that found nothing anywhere is made once more with the names of conversations', async (t) => {
  const { idOf, conversationOf, find } = corpus(t);
  const found = await find(plan(search(['整改群'])));
  assert.equal(found.searched.at(-1).everywhere, true);
  assert.ok(found.hits.length > 0);
  assert.ok(found.hits.every((one) => one.conversation.id === conversationOf.get('safety')));
  assert.ok(!ids(found).includes(idOf.get('L01')));
  // A word that is in the subject of a mail and in its body: the body is cut from where it is in the body, and the
  // model is told what was asked of it, not the first four hundred characters of a mail of two thousand.
  const both = await find(plan(search(['办公网'])));
  const mail = both.hits.find((one) => one.message.id === idOf.get('M10'));
  assert.ok(mail !== undefined && mail.body.startsWith('主题：关于办公网络准入管理的通知') && mail.body.includes('未登记的设备接入办公网络将被自动断开'), mail?.body);
});

test('what was asked of a day outside the time the page chose is not searched for', async (t) => {
  const { find } = corpus(t);
  const found = await find(plan(search(['经营分析'], { since: '2026-12-09', until: '2026-12-09' })), { span: 'week' });
  assert.deepEqual([found.outside, found.queries, found.askedOf, found.hits], [true, 0, { since: '2026-12-09', until: '2026-12-09' }, []]);
  // Inside the page's time a day of the model narrows the search to that day.
  const inside = await find(plan(search(['会议'], { since: '2026-12-15', until: '2026-12-15' })), { span: 'week' });
  assert.equal(inside.outside, false);
  assert.ok(inside.hits.length > 0);
  assert.ok(inside.hits.every((one) => new Date(one.message.sentAt).getDate() === 15));
});

test('a day the model named on which nothing was said: the same words are searched for without the day', async (t) => {
  const { idOf, find } = corpus(t);
  const found = await find(plan(search(['会议'], { since: '2026-12-11', until: '2026-12-11' })));
  assert.equal(found.dateMiss, true);
  assert.ok(ids(found).includes(idOf.get('K01')));
  // That day in its own columns, that day with the names of conversations, then without the day.
  assert.deepEqual([found.searched.length, found.searched[1].everywhere, found.searched[2].words], [3, true, ['会议']]);
  const said = await find(plan(search(['例会'], { since: '2026-12-15', until: '2026-12-15' })));
  assert.equal(said.dateMiss, false);
  // The model counted the day wrong (上周三 is the 9th) and paired the word with it. Without the day the pair still
  // finds nothing (no message says the day), so the word is searched for alone without the day too.
  const wrongDay = await find(plan(search(['会议', '12月10日'], { since: '2026-12-10', until: '2026-12-10' })));
  assert.deepEqual([wrongDay.dateMiss, wrongDay.searched.map((one) => [one.words, one.found > 0])], [
    true,
    [
      [['会议', '12月10日'], false],
      [['会议'], false],
      [['12月10日'], false],
      [['会议', '12月10日'], false],
      [['会议'], true],
    ],
  ]);
  assert.ok(ids(wrongDay).includes(idOf.get('K08')));
});

test('a person’s name: a search with a name that finds nothing keeps the name, and what was said in the single chat with that person stands first', async (t) => {
  const { idOf, conversationOf, find } = corpus(t);
  // Three searches pair a name with a word the message that answers does not have; alone, the name finds more than the
  // word (a person is in many messages). The name is kept: it is what the question is about.
  const found = await find(plan(search(['周编造', '发给']), search(['周编造', '需要']), search(['周编造', '材料'])));
  assert.deepEqual(
    found.searched.map((one) => [one.words, one.found]),
    [
      [['周编造', '发给'], 0],
      [['周编造'], 22],
      [['发给'], 4],
      [['周编造', '需要'], 0],
      [['周编造'], 22],
      [['需要'], 1],
      [['周编造', '材料'], 2],
    ],
  );
  // The single chat with 周编造 stands before what 周编造 said in groups; before it only what more searches found.
  const zhou = conversationOf.get('zhou');
  assert.ok(found.hits.slice(1, 5).every((one) => one.conversation.id === zhou), 'the single chat stands before the groups');
  assert.ok(ids(found).slice(0, 5).includes(idOf.get('Z01')), 'the message that answers');
  assert.ok(found.hits.length > found.hits.filter((one) => one.conversation.id === zhou).length, 'and what was said in groups follows');
  // What was found by the word alone, from somebody else, is not taken.
  assert.ok(found.hits.every((one) => one.conversation.id === zhou || one.message.sender?.name === '周编造' || one.conversation.title.includes('周编造')));
});

test('the words just before and just after a hit, two either side by the time they were sent, none a day apart, and what says something before a word or two alone', async (t) => {
  const { idOf, find } = corpus(t);
  const found = await find(plan(search(['就按这一版推进'])));
  assert.deepEqual(ids(found), [idOf.get('Q03')]);
  // Before it: the two that say something, as they were said (a notice of the morning, and the message it is said of —
  // 「就按这一版推进」 answers the message three before it); after it: the acknowledgement that says a little more
  // (「收到，按时交」), and the plain one nearest to it. The eight other acknowledgements of the two messages are not.
  assert.deepEqual(aroundIds(found), [idOf.get('N10-3'), idOf.get('Q01'), idOf.get('Q01a2'), idOf.get('Q01a4')]);
  assert.ok(found.around.every((one) => one.of === idOf.get('Q03') && Math.abs(one.message.sentAt - found.hits[0].message.sentAt) <= DAY));
  const times = found.around.map((one) => one.message.sentAt - found.hits[0].message.sentAt);
  assert.deepEqual(times.slice(0, 2).sort((a, b) => a - b), times.slice(0, 2));
  assert.ok(times.slice(2).every((one) => one > 0));
  // What was said thirty hours after it is not taken.
  assert.ok(!aroundIds(found).includes(idOf.get('Q04')));
  // The other way round: a hit followed by three acknowledgements and then the message that goes on from it. The
  // message that says something is taken, and one acknowledgement; the rest of the acknowledgements are not.
  const first = await find(plan(search(['数据机房改造方案第二版'])));
  assert.deepEqual(ids(first), [idOf.get('Q01')]);
  const after = first.around.filter((one) => one.message.sentAt > first.hits[0].message.sentAt).map((one) => Number(one.message.id));
  assert.deepEqual(after, [idOf.get('Q02'), idOf.get('Q03')]);
  // A message that is a hit itself, or already a neighbour of another hit, is not sent twice.
  const both = await find(plan(search(['数据机房改造方案']), search(['就按这一版推进'])));
  assert.deepEqual(ids(both).slice().sort(), [idOf.get('Q01'), idOf.get('Q03')].sort());
  assert.ok(both.around.length > 0);
  assert.equal(new Set(aroundIds(both)).size, aroundIds(both).length);
  // A message that is a hit itself is not sent as a neighbour (2026-12-23: the line above said so and did not assert it).
  assert.ok(!aroundIds(both).some((id) => ids(both).includes(id)));
});

test('the to-dos whose title or detail has every word of a search are taken along, five at the most, each once', async (t) => {
  const { todoOf, find } = corpus(t);
  const found = await find(plan(search(['整改'])));
  const wanted = found.todos.map((one) => one.id);
  assert.ok(wanted.includes(todoOf.get('T01')) && wanted.includes(todoOf.get('T07')));
  assert.ok(wanted.length <= MOST_TODOS);
  assert.equal(new Set(wanted).size, wanted.length);
  assert.ok(found.todos.every((one) => one.title.includes('整改')));
});

test('the scope is asked of the hits and of their neighbours', async (t) => {
  const { idOf, conversationOf, find, mute } = corpus(t);
  const quiet = await find(plan(search(['整改', '报告'])));
  mute('林远');
  const muted = await find(plan(search(['整改', '报告'])));
  assert.ok(ids(quiet).includes(idOf.get('L01')));
  assert.ok(!ids(muted).includes(idOf.get('L01')) && !aroundIds(muted).includes(idOf.get('L01')));
  assert.ok(!aroundIds(muted).includes(idOf.get('L03')));
  const withIt = await find(plan(search(['整改', '通知'])));
  assert.ok(ids(withIt).includes(idOf.get('P13')));
  const leftOut = await find(plan(search(['整改', '通知'])), { excluded: [conversationOf.get('project')] });
  assert.ok(!ids(leftOut).includes(idOf.get('P13')));
  for (const [key, wordsOf] of [['A01', ['审批']], ['S01', ['加入了']], ['R01', ['撤回了']]]) {
    const found = await find(plan(search(wordsOf)));
    assert.ok(!ids(found).includes(idOf.get(key)) && !aroundIds(found).includes(idOf.get(key)), key);
  }
});

test('a word of one character is not searched for', async (t) => {
  const { find } = corpus(t);
  const found = await find(plan(search(['报']), search(['告'])));
  assert.deepEqual([found.queries, found.hits, found.searched], [0, [], []]);
});

test('the body of a hit is cut from where its words are, and a long mail says what was asked of it', async (t) => {
  const { idOf, find } = corpus(t);
  const found = await find(plan(search(['未登记的设备'])));
  const hit = found.hits.find((one) => one.message.id === idOf.get('M10'));
  assert.ok(hit !== undefined);
  assert.ok(hit.body.includes('未登记的设备接入办公网络将被自动断开'));
  assert.ok([...hit.body].length <= 400);
  // A file with no words beside it says its name.
  const file = await find(plan(search(['考勤汇总'])));
  assert.equal(file.hits[0].body, '文件：第四季度考勤汇总.xlsx');
});

test('messages are read again by their number, in the scope when they are to be sent again', async (t) => {
  const { db, idOf, conversationOf } = corpus(t);
  const wanted = [idOf.get('L01'), idOf.get('P18'), idOf.get('M09'), idOf.get('R01'), 999_999];
  const all = messagesById(db, wanted);
  assert.deepEqual(all.map((one) => one.message.id), wanted.slice(0, 4));
  assert.equal(all[1].conversation.id, conversationOf.get('project'));
  assert.equal(all[3].message.isRevoked, 1);
  db.prepare("UPDATE conversations SET muted = 1 WHERE channel = 'wecom' AND title = '林远'").run();
  assert.deepEqual(messagesInScope(db, wanted).map((one) => one.message.id), [idOf.get('P18'), idOf.get('M09')]);
  assert.deepEqual(messagesInScope(db, [idOf.get('P13')], { excluded: [conversationOf.get('project')] }), []);
});

/** `count` messages in one conversation, a minute apart, each saying `word` and its number: written for the bounds alone. */
function probe(db, conversationOf, { conv, channel, word, count }) {
  upsertMessages(
    db,
    Array.from({ length: count }, (_, index) => {
      const said = `第${index + 1}条说到${word}，这一句是为量边界写的。`;
      return {
        channel,
        convId: conversationOf.get(conv),
        extUid: `probe/${conv}/${word}/${index}`,
        senderId: null,
        senderName: '编造的探针',
        sentAt: FIXED_NOW - (count - index) * 60_000,
        type: 'text',
        text: said,
        meta: {},
        quote: null,
        mentions: [],
        atMe: 0,
        isSelf: 0,
        isRevoked: 0,
        archiveId: 0,
        attachments: [],
        fts: { body: spaceCjk(said), voice: '', ocr: '', quote_text: '', attach: '', person: spaceCjk('编造的探针'), conv: '' },
      };
    }),
    { syncedAt: FIXED_NOW },
  );
}

test('the bounds by their numbers: twenty hits, eight of one conversation, five to-dos', async (t) => {
  const { db, conversationOf, find } = corpus(t);
  // A word said in five conversations, six times in each: five of each are read, twenty-five, and twenty are taken.
  const groups = ['project', 'office', 'chat', 'safety', 'gear'];
  for (const conv of groups) probe(db, conversationOf, { conv, channel: 'wecom', word: '边界甲词', count: 6 });
  const many = await find(plan(search(['边界甲词'])));
  assert.deepEqual([many.hits.length, many.searched.map((one) => one.found)], [20, [25]]);
  assert.deepEqual(groups.map((conv) => many.hits.filter((hit) => hit.conversation.id === conversationOf.get(conv)).length), [4, 4, 4, 4, 4]);
  // Two words, each said six times in one conversation: ten are read, and eight of that conversation at the most.
  for (const word of ['边界乙词', '边界丙词']) probe(db, conversationOf, { conv: 'office', channel: 'wecom', word, count: 6 });
  const one = await find(plan(search(['边界乙词']), search(['边界丙词'])));
  assert.deepEqual([one.hits.length, one.hits.every((hit) => hit.conversation.id === conversationOf.get('office')), one.searched.map((that) => that.found)], [8, true, [5, 5]]);
  // Seven to-dos named alike, the newest taken first: five are taken along.
  const titles = ['一', '二', '三', '四', '五', '六', '七'].map((digit) => `编造的巡检事项${digit}`);
  for (const title of titles) createTodo(db, { title, status: 'active' });
  const todos = await find(plan(search(['巡检事项'])));
  assert.deepEqual([todos.todos.length, todos.todos.map((todo) => todo.title), todos.todos.every((todo) => todo.status === 'active')], [5, titles.slice(2).reverse(), true]);
});

test('among what one search found, as near to the person named, what says the name itself stands before what does not, older as it is', async (t) => {
  const { db, conversationOf, idOf, find } = corpus(t);
  // In the single chat with 林远, a minute before its newest message: one of the owner's own, and it says the name.
  const newest = messagesById(db, [idOf.get('L07')])[0].message.sentAt;
  const mine = newest - 60_000;
  const said = '林远要的巡检记录我下午发给他';
  upsertMessages(
    db,
    [
      {
        channel: 'wecom',
        convId: conversationOf.get('lin'),
        extUid: 'probe/lin/own',
        senderId: null,
        senderName: OWNER,
        sentAt: mine,
        type: 'text',
        text: said,
        meta: {},
        quote: null,
        mentions: [],
        atMe: 0,
        isSelf: 1,
        isRevoked: 0,
        archiveId: 0,
        attachments: [],
        fts: { body: spaceCjk(said), voice: '', ocr: '', quote_text: '', attach: '', person: '', conv: '' },
      },
    ],
    { syncedAt: FIXED_NOW },
  );
  const own = Number(db.prepare('SELECT id FROM messages WHERE ext_uid = ?').get('probe/lin/own').id);
  assert.ok(mine < newest && own !== idOf.get('L07'));
  const found = await find(plan(search(['林远'])));
  assert.deepEqual([ids(found)[0], ids(found)[1], found.hits[0].found, found.hits[0].conversation.id], [own, idOf.get('L07'), 1, conversationOf.get('lin')]);
  assert.ok(ids(found).includes(idOf.get('L01')), 'the rest of that chat is there too');
});

/** Messages written into one conversation for a test alone, each `{ text, at }`, by a made-up sender and found by their words. */
function written(db, conversationOf, conv, rows) {
  upsertMessages(
    db,
    rows.map(({ text, at }, index) => ({
      channel: 'wecom',
      convId: conversationOf.get(conv),
      extUid: `probe/${conv}/${index}/${at}`,
      senderId: null,
      senderName: '编造的探针',
      sentAt: at,
      type: 'text',
      text,
      meta: {},
      quote: null,
      mentions: [],
      atMe: 0,
      isSelf: 0,
      isRevoked: 0,
      archiveId: 0,
      attachments: [],
      fts: { body: spaceCjk(text), voice: '', ocr: '', quote_text: '', attach: '', person: spaceCjk('编造的探针'), conv: '' },
    })),
    { syncedAt: FIXED_NOW },
  );
}

test('a word or two alone is four characters or less by what a message shows: five say something, and stand before what is shorter even when they are older', async (t) => {
  const { db, conversationOf, find } = corpus(t);
  // The newest first: the word alone, four characters; five characters; a sentence.
  const texts = ['边界丁词', '边界丁词好', '边界丁词已经交了，请查收。'];
  written(
    db,
    conversationOf,
    'chat',
    texts.map((text, index) => ({ text, at: FIXED_NOW - (index + 1) * 60_000 })),
  );
  const idOfText = (text) => Number(db.prepare('SELECT id FROM messages WHERE text = ?').get(text).id);
  const found = await find(plan(search(['边界丁词'])));
  // What says something stands first, the newer of it; the word alone last, though it is the newest.
  assert.deepEqual(ids(found), [idOfText(texts[1]), idOfText(texts[2]), idOfText(texts[0])]);
});

test('a name that is the beginning of another name: what is the named person’s own stands before everything of the other (2026-12-23)', async (t) => {
  // Found in review on 2026-12-23: the nearness took any title or any sender that held the name, so 林远山’s chat ranked with 林远’s own.
  const { conversationOf, find } = corpus(t);
  // Last week, where the two said things on the same days: time alone would mix them.
  const found = await find(plan(search(['林远'])), { span: 'lastWeek' });
  const chat = (key) => found.hits.filter((hit) => hit.conversation.id === conversationOf.get(key)).map((hit) => found.hits.indexOf(hit));
  const [lin, linshan] = [chat('lin'), chat('linshan')];
  assert.ok(lin.length > 0 && linshan.length > 0, `both are found: ${lin.length} of 林远, ${linshan.length} of 林远山`);
  // The single chat with 林远 stands wholly before the single chat with 林远山, and before what 林远山 said anywhere.
  assert.ok(Math.max(...lin) < Math.min(...linshan), `林远 at ${lin.join(', ')}; 林远山 at ${linshan.join(', ')}`);
  // And what 林远 said in a group stands before what 林远山 said in one.
  const inGroups = (name) => found.hits.filter((hit) => hit.conversation.type === 'group' && hit.message.sender?.name === name).map((hit) => found.hits.indexOf(hit));
  assert.ok(inGroups('林远').length > 0 && inGroups('林远山').length > 0);
  assert.ok(Math.max(...inGroups('林远')) < Math.min(...inGroups('林远山')));
  // In all time the same: what is the other person’s own stands after what the one named said anywhere.
  const whole = await find(plan(search(['林远'])));
  const lastOfMine = Math.max(...whole.hits.filter((hit) => hit.message.sender?.name === '林远' || hit.conversation.id === conversationOf.get('lin')).map((hit) => whole.hits.indexOf(hit)));
  const firstOfHis = whole.hits.filter((hit) => hit.message.sender?.name === '林远山' || hit.conversation.id === conversationOf.get('linshan')).map((hit) => whole.hits.indexOf(hit));
  assert.ok(firstOfHis.length > 0 && lastOfMine < Math.min(...firstOfHis), `his at ${firstOfHis.join(', ')}, after mine at ${lastOfMine}`);
});

test('a word one character short of what was said, on a day that was counted wrong: the shorter word is looked for without the day too (2026-12-23)', async (t) => {
  // Found in review on 2026-12-23: the third pass, which lets the last character go, went back to the model’s days.
  const { find } = corpus(t);
  const found = await find(plan(search(['考勤汇总表'], { since: '2026-12-01', until: '2026-12-01' })));
  assert.deepEqual([found.searched.map((one) => one.words.join(' ')), found.hits.map((one) => one.body), found.dateMiss], [['考勤汇总表', '考勤汇总表', '考勤汇总表', '考勤汇总'], ['文件：第四季度考勤汇总.xlsx'], true]);
});
