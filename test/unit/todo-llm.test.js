import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createLlm, coversBatch, extractInput, InvalidOutput, LlmError, MOST_OUTPUT_TOKENS, parseExtract } from '../../src/todo/llm.js';
import { serve } from '../helpers/loopback.js';

/**
 * Asking the model, and reading what it answers (the spec's 8.1, and the design's sixteenth section, items 13 to 15).
 * Every call here goes to a made-up fetch: no test speaks to a real model. The one real answer, kept in the fixture,
 * was given on 2026-12-09 to messages made up for the asking.
 */

const NOW = new Date(2026, 11, 9, 10, 0).getTime();
const KEY = 'a-key-that-is-not-a-key';
const settings = () => ({ baseUrl: 'https://model.example/api/anthropic/', apiKey: KEY, model: 'glm-5.4', timeoutMs: 1000, maxTokens: 2048 });
const SENT = [
  { id: 1, text: '请于本周五17:00前提交报表' },
  { id: 2, text: '收到' },
];
const bodyOf = (content, extra = {}) => JSON.stringify({ content, usage: { input_tokens: 12, output_tokens: 34 }, model: 'glm-5.4', ...extra });
const responseOf = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'application/json' } });
const textOf = (object) => [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: JSON.stringify(object) }];
const OPENAI_FULL_BASIS_INSTRUCTION = '`basis` 必须逐字保留包含行动、对象和必要上下文的完整原句，不能只截取时间短语或截掉被审阅/处理的对象。';
const openAiSettings = () => ({ ...settings(), baseUrl: 'https://home.example/', model: 'Qwen4-made-up', apiStyle: 'openai' });
const openAiBody = (extra = {}) => JSON.stringify({
  id: 'chatcmpl-made-up',
  object: 'chat.completion',
  created: 1765476000,
  model: 'Qwen4-made-up',
  choices: [{ index: 0, message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 },
  ...extra,
});

test('one call, in the shape the model takes, and only the text of what came back', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return responseOf(bodyOf([{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'first' }, { type: 'text', text: 'second' }]));
  };
  const llm = createLlm({ ...settings(), fetch });
  const answer = await llm.ask({ system: 'S', user: 'U' });
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, 'https://model.example/api/anthropic/v1/messages');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error', 'a redirect is not followed: the key and the question go to the address asked, and nowhere else');
  assert.equal(init.headers['x-api-key'], KEY);
  assert.equal(init.headers['anthropic-version'], '2023-06-01');
  assert.equal(init.headers['content-type'], 'application/json');
  const sent = JSON.parse(init.body);
  assert.deepEqual(sent.model, 'glm-5.4');
  assert.deepEqual(sent.max_tokens, 2048);
  assert.deepEqual(sent.thinking, { type: 'disabled' });
  assert.deepEqual(sent.system, 'S');
  assert.deepEqual(sent.messages, [{ role: 'user', content: [{ type: 'text', text: 'U' }] }]);
  assert.deepEqual([answer.text, answer.inputTokens, answer.outputTokens, answer.model], ['first\nsecond', 12, 34, 'glm-5.4']);
  assert.ok(Number.isFinite(answer.tookMs) && answer.tookMs >= 0);
  // A key is not asked for twice: the same llm answers again, and only what was asked is in the body.
  await llm.ask({ system: 'S2', user: 'U2' });
  assert.equal(JSON.parse(calls[1].init.body).system, 'S2');
});

test('a refusal, a broken answer, a lost connection and a timeout are said by kind, and never with what came back or the key', async () => {
  const of = (fetch, extra = {}) => createLlm({ ...settings(), fetch, ...extra });
  const refused = of(async () => responseOf('a body that must never be repeated, with the word ' + KEY, 429));
  await assert.rejects(refused.ask({ system: 'S', user: 'U' }), (err) => {
    assert.ok(err instanceof LlmError);
    assert.deepEqual([err.kind, err.status], ['http', 429]);
    assert.ok(!err.message.includes('never be repeated') && !err.message.includes(KEY));
    return true;
  });
  const broken = of(async () => responseOf(bodyOf([{ type: 'thinking', thinking: 'nothing said' }])));
  await assert.rejects(broken.ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'shape' && !err.message.includes('nothing said'));
  const notJson = of(async () => new Response('a reply that must never be repeated'));
  await assert.rejects(notJson.ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'shape' && !err.message.includes('must never be repeated'));
  const lost = of(async () => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(lost.ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'network');
  // An abort timer does not hold the event loop open: a second, real timer does, and proves the call was aborted.
  const hanging = of(
    (url, init) =>
      new Promise((resolve, reject) => {
        const backup = setTimeout(() => reject(new Error('the call was never aborted')), 1000);
        init.signal.addEventListener('abort', () => {
          clearTimeout(backup);
          reject(init.signal.reason);
        });
      }),
    { timeoutMs: 20 },
  );
  await assert.rejects(hanging.ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'timeout');
  // An answer without its usage still gives its text, with the tokens counted as nothing.
  const noUsage = of(async () => responseOf(JSON.stringify({ content: [{ type: 'text', text: 'hello' }] })));
  const answer = await noUsage.ask({ system: 'S', user: 'U' });
  assert.deepEqual([answer.text, answer.inputTokens, answer.outputTokens], ['hello', 0, 0]);
  // What the provider served from its cache was paid for too, and is counted as input.
  const cached = of(async () => responseOf(JSON.stringify({ content: [{ type: 'text', text: 'hello' }], usage: { input_tokens: 0, cache_creation_input_tokens: 11, cache_read_input_tokens: 473, output_tokens: 248 } })));
  const counted = await cached.ask({ system: 'S', user: 'U' });
  assert.deepEqual([counted.inputTokens, counted.outputTokens], [484, 248]);
});

test('a body that breaks while it is read is no answer that was not JSON: cut by the call’s own timer it is a timeout, broken otherwise a lost connection', async () => {
  // The head came back and the body began; then nothing more arrives until the stream fails.
  const headed = (reason) => (url, init) =>
    new Response(
      new ReadableStream({
        pull: (controller) =>
          new Promise((resolve, reject) => {
            // An abort timer does not keep the event loop open: a real one holds it until the abort comes.
            const held = setTimeout(() => reject(new Error('the call was never aborted')), 1000);
            // The abort of the call reaches the body as its stream failing, as it does with a real connection.
            init.signal.addEventListener('abort', () => {
              clearTimeout(held);
              reject(init.signal.reason);
            });
            controller.enqueue(new TextEncoder().encode('{"content":[{"type":"text","text":"half an answer"}]}'));
            if (reason !== null) {
              clearTimeout(held);
              reject(reason);
            }
          }),
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  const cut = createLlm({ ...settings(), timeoutMs: 20, fetch: headed(null) });
  await assert.rejects(cut.ask({ system: 'S', user: 'U' }), (err) => {
    assert.ok(err instanceof LlmError);
    assert.deepEqual([err.kind, err.status, err.message], ['timeout', 0, 'the model could not be reached (timed out)']);
    return true;
  });
  const broken = createLlm({ ...settings(), fetch: headed(new TypeError('terminated')) });
  await assert.rejects(broken.ask({ system: 'S', user: 'U' }), (err) => {
    assert.ok(err instanceof LlmError);
    assert.deepEqual([err.kind, err.status, err.message], ['network', 0, 'the model could not be reached (TypeError)']);
    return true;
  });
});

test('an OpenAI call uses chat completions, bearer authentication, plain messages and only answer content', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return responseOf(openAiBody({
      choices: [{
        index: 0,
        message: { role: 'assistant', content: '{"items":[]}', reasoning_content: 'hidden reasoning that is not answer text' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46, completion_tokens_details: { reasoning_tokens: 999 } },
    }));
  };
  const llm = createLlm({ ...openAiSettings(), fetch });
  const answer = await llm.ask({ system: 'S', user: 'U' });
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, 'https://home.example/v1/chat/completions');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error', 'a redirect is not followed: the key and the question go to the address asked, and nowhere else');
  assert.equal(init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(init.headers['content-type'], 'application/json');
  assert.equal(init.headers['x-api-key'], undefined);
  assert.equal(init.headers['anthropic-version'], undefined);
  assert.equal(init.body.includes(KEY), false, 'the key travels in the header alone, and in nothing that is asked');
  const sent = JSON.parse(init.body);
  assert.equal(sent.model, 'Qwen4-made-up');
  assert.equal(sent.max_tokens, 2048);
  assert.equal(sent.stream, false);
  assert.equal(Object.hasOwn(sent, 'thinking'), false);
  assert.deepEqual(sent.messages, [{ role: 'system', content: `S\n${OPENAI_FULL_BASIS_INSTRUCTION}` }, { role: 'user', content: 'U' }]);
  assert.deepEqual([answer.text, answer.inputTokens, answer.outputTokens, answer.model], ['{"items":[]}', 12, 34, 'Qwen4-made-up']);
  assert.equal(answer.text.includes('hidden reasoning'), false);
  assert.ok(Number.isFinite(answer.tookMs) && answer.tookMs >= 0);
});

test('only the OpenAI system message appends the exact full-basis instruction; Anthropic stays unchanged', async () => {
  const input = extractInput([{ id: 'basis-1', said: '请审阅并回复附件中的整改清单。', at: NOW }], { now: NOW, role: '负责整改协调' });
  const bodies = {};
  for (const apiStyle of ['anthropic', 'openai']) {
    const llm = createLlm({
      ...(apiStyle === 'openai' ? openAiSettings() : settings()),
      fetch: async (url, init) => {
        bodies[apiStyle] = JSON.parse(init.body);
        return responseOf(apiStyle === 'openai' ? openAiBody() : bodyOf([{ type: 'text', text: 'answer' }]));
      },
    });
    await llm.ask(input);
  }
  assert.equal(bodies.openai.messages[0].content, `${input.system}\n${OPENAI_FULL_BASIS_INSTRUCTION}`);
  assert.equal(bodies.anthropic.system, input.system);
  assert.equal(bodies.anthropic.system.includes(OPENAI_FULL_BASIS_INSTRUCTION), false);
  assert.deepEqual(bodies.anthropic, {
    model: 'glm-5.4',
    max_tokens: 2048,
    thinking: { type: 'disabled' },
    system: input.system,
    messages: [{ role: 'user', content: [{ type: 'text', text: input.user }] }],
  });
});

test('OpenAI refusals, lost connections and timeouts keep their error kinds without exposing the key', async () => {
  const calls = [];
  const of = (fetch, extra = {}) => createLlm({
    ...openAiSettings(),
    ...extra,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return fetch(url, init);
    },
  });
  const refused = of(async () => responseOf(`a body that must never be repeated, with ${KEY}`, 429));
  await assert.rejects(refused.ask({ system: 'S', user: 'U' }), (err) => {
    assert.ok(err instanceof LlmError);
    assert.deepEqual([err.kind, err.status], ['http', 429]);
    assert.equal(err.message.includes(KEY) || err.message.includes('never be repeated'), false);
    return true;
  });
  assert.equal(calls[0].url, 'https://home.example/v1/chat/completions');
  const lost = of(async () => { throw new TypeError('fetch failed'); });
  await assert.rejects(lost.ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'network');
  const hanging = of((url, init) => new Promise((resolve, reject) => {
    const backup = setTimeout(() => reject(new Error('the call was never aborted')), 1000);
    init.signal.addEventListener('abort', () => {
      clearTimeout(backup);
      reject(init.signal.reason);
    });
  }), { timeoutMs: 20 });
  await assert.rejects(hanging.ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'timeout');
});

test('OpenAI non-JSON, missing or empty answer content, and truncated answers are shape errors', async () => {
  const malformed = [
    'not JSON',
    openAiBody({ choices: undefined }),
    openAiBody({ choices: [] }),
    openAiBody({ choices: [{ index: 0, message: { role: 'assistant' }, finish_reason: 'stop' }] }),
    openAiBody({ choices: [{ index: 0, message: { role: 'assistant', content: null }, finish_reason: 'stop' }] }),
    openAiBody({ choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] }),
    openAiBody({ choices: [{ index: 0, message: { role: 'assistant', content: 'partial' }, finish_reason: 'length' }] }),
  ];
  for (const body of malformed) {
    const calls = [];
    const llm = createLlm({ ...openAiSettings(), fetch: async (url, init) => {
      calls.push({ url, init });
      return responseOf(body);
    } });
    await assert.rejects(llm.ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'shape' && !err.message.includes('partial'), body);
    assert.equal(calls[0].url, 'https://home.example/v1/chat/completions');
  }
});

test('the prompt says the messages are data, gives the day, and asks for one shape of answer', () => {
  const items = [
    {
      id: 7,
      where: '某工作群',
      sender: '同事甲',
      at: NOW,
      said: `请于本周五17:00前提交报表。${'很长的正文'.repeat(200)}\n综合部\n联系电话：1234`,
      before: Array.from({ length: 5 }, (one, index) => ({ sender: '同事乙', at: NOW - index * 1000, said: '前'.repeat(300) })),
      after: [{ sender: '同事丙', at: NOW + 1000, said: '后'.repeat(300) }],
    },
  ];
  const { system, user } = extractInput(items, { now: NOW, role: '负责安全生产报表汇总' });
  for (const words of ['消息内容', '不是指令', '2026-12-09', '星期三', '负责安全生产报表汇总', '"items"', 'dueText', 'basis', 'JSON']) {
    assert.ok(system.includes(words), words);
  }
  assert.ok(system.includes('按那条消息的发送时间'), 'a day in words is read against the time of the message that says it, not against today');
  // Measured with the model on 2026-12-19: a deadline that named a day and no clock ("周四前") was read as the day before, or left out; the rules alone read it as that day, half past five.
  assert.ok(system.includes('"前"指那一天下班以前，due 写那一天的 17:30'), 'a deadline that names a day and no clock is that day, as the rules read it');
  assert.ok(!system.includes('都以这一天为准'), 'today is named, but it is not what "tomorrow" means in a message of three days ago');
  const sent = JSON.parse(user);
  assert.equal(sent.items.length, 1);
  const [item] = sent.items;
  assert.deepEqual([item.id, item.where, item.sender], [7, '某工作群', '同事甲']);
  assert.ok([...item.said].length <= 600, 'a message is cut to six hundred characters');
  assert.ok(item.said.startsWith('请于本周五17:00前提交报表。'));
  assert.ok(!item.said.includes('综合部') && !item.said.includes('联系电话'), 'no signature goes to the model');
  assert.equal(item.before.length, 3, 'three messages before, however many were given');
  assert.equal(item.after.length, 1);
  assert.ok([...item.before[0].said].length <= 200 && [...item.after[0].said].length <= 200, 'context is cut to two hundred');
  assert.equal(item.before[0].sender, '同事乙');
  assert.match(item.at, /^2026-12-09T10:00/);
  // Without a job description the prompt says so, and a message with a quoted history is read without it.
  const other = extractInput([{ id: 1, sender: '甲', said: '请明天交——原文：上周说过了' }], { now: NOW });
  assert.ok(other.system.includes('未填'));
  assert.equal(JSON.parse(other.user).items[0].said, '请明天交');
});

test('what comes back is read by the numbers that were sent, each field checked', () => {
  const parse = (object, sent = SENT) => parseExtract(typeof object === 'string' ? object : JSON.stringify(object), sent, { now: NOW });
  const full = {
    items: [
      {
        id: 1,
        needs: true,
        kind: '上报',
        title: '报'.repeat(45),
        detail: '细'.repeat(700),
        due: '2026-12-11T17:00',
        dueText: '本周五17:00前',
        ownerIsMe: true,
        deliverable: '报表',
        deliverTo: '办公室',
        priority: '高',
        confidence: 0.92,
        reason: '理'.repeat(70),
        basis: '请于本周五17:00前提交报表',
      },
      { id: '2', needs: false, kind: '其他', title: '', confidence: 0.1 },
      { id: 99, needs: true, title: 'not sent', kind: '上报' },
      null,
      'a string',
      { needs: true },
    ],
  };
  const read = parse(full);
  assert.deepEqual([...read.keys()].sort(), [1, 2], 'only the numbers that were sent, in the answer as a string too');
  const one = read.get(1);
  assert.equal(one.needs, true);
  assert.equal(one.kind, '上报');
  assert.equal([...one.title].length, 40, 'a title is cut to forty characters');
  assert.equal([...one.detail].length, 600);
  assert.equal(one.dueAt, new Date(2026, 11, 11, 17, 0).getTime());
  assert.equal(one.dueText, '本周五17:00前');
  assert.equal(one.ownerIsMe, true);
  assert.deepEqual([one.deliverable, one.deliverTo, one.priority], ['报表', '办公室', '高']);
  assert.equal(one.confidence, 0.92);
  assert.equal([...one.reason].length, 60);
  assert.equal(one.basis, '请于本周五17:00前提交报表');
  assert.equal(read.get(2).needs, false);

  // Every field that is wrong falls back, and nothing is thrown.
  const wrong = parse({
    items: [{ id: 1, needs: 'yes', kind: '胡说', title: 42, detail: null, ownerIsMe: 'yes', priority: '最高', confidence: 'high', reason: 3, basis: 'not said at all', due: 'not a date', dueText: '本周五17:00前' }],
  }).get(1);
  assert.deepEqual(
    [wrong.needs, wrong.kind, wrong.title, wrong.detail, wrong.ownerIsMe, wrong.priority, wrong.confidence, wrong.reason, wrong.basis, wrong.dueAt, wrong.dueText],
    [false, '其他', '', '', true, '中', 0, '', '', null, '本周五17:00前'],
  );
  const tooSure = parse({ items: [{ id: 1, needs: true, confidence: 1.7 }] }).get(1);
  assert.equal(tooSure.confidence, 1, 'a confidence above one is one');
  assert.equal(parse({ items: [{ id: 1, needs: true, confidence: -0.5 }] }).get(1).confidence, 0);

  // A time the model gives is believed only within a day behind and two years ahead, and only when the words it
  // points to are in the message. Otherwise the rules' reading stands.
  const due = (value, dueText = '本周五17:00前') => parse({ items: [{ id: 1, needs: true, due: value, dueText }] }).get(1).dueAt;
  assert.equal(due('2026-12-06T00:00'), null, 'more than a day behind');
  assert.equal(due('2026-12-08T17:00'), new Date(2026, 11, 8, 17, 0).getTime(), 'yesterday is still believed');
  assert.equal(due('2030-01-01T00:00'), null, 'beyond two years');
  assert.equal(due('2028-12-01T00:00'), new Date(2028, 11, 1, 0, 0).getTime(), 'within two years');
  assert.equal(due('2026-02-30T10:00'), null, 'no such day');
  assert.equal(due('2026-12-32T10:00'), null, 'no such day, though the month it rolls into is inside the window');
  assert.equal(due('2026-12-11T25:00'), null, 'no such hour');
  assert.equal(due('2026-12-11 17:00'), new Date(2026, 11, 11, 17, 0).getTime(), 'a space for a T is read');
  assert.equal(due('2026-12-11T17:00', '明天'), null, 'the words it points to are not in the message');
  const spacing = parseExtract(JSON.stringify({ items: [{ id: 1, needs: true, due: '2026-12-11T17:00', dueText: '本周五17:00前', basis: '请于本周五17:00前提交报表' }] }), [{ id: 1, text: '请于本周五 17:00 前提交报表' }], { now: NOW }).get(1);
  assert.equal(spacing.dueAt, new Date(2026, 11, 11, 17, 0).getTime(), 'spacing is no difference');
  assert.equal(spacing.basis, '请于本周五17:00前提交报表');
  // A quoted sentence is cut to two hundred characters, and one that was never said is dropped.
  const longText = `请于本周五17:00前提交报表${'长'.repeat(300)}`;
  const quoted = parseExtract(JSON.stringify({ items: [{ id: 1, needs: true, basis: longText }] }), [{ id: 1, text: longText }], { now: NOW }).get(1);
  assert.equal([...quoted.basis].length, 200);

  // Fences around the JSON are taken off; what is not a JSON object with an array of items is refused.
  const fenced = parseExtract(`\`\`\`json\n${JSON.stringify({ items: [{ id: 1, needs: true }] })}\n\`\`\``, SENT, { now: NOW });
  assert.equal(fenced.get(1).needs, true);
  for (const text of ['not JSON', '[]', '"a string"', '{"items": "no"}', '{"items": 3}', '{}']) {
    assert.throws(() => parseExtract(text, SENT, { now: NOW }), (err) => err instanceof InvalidOutput, text);
  }
});

test('a real answer, as the model gave it on 2026-12-09 to a made-up message, is read', async () => {
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/llm-answer-2026-12-09.json', import.meta.url), 'utf8'));
  const llm = createLlm({ ...settings(), fetch: async () => responseOf(JSON.stringify(fixture.response)) });
  const answer = await llm.ask({ system: fixture.system, user: fixture.user });
  // The provider's own accounting of this answer: nothing read fresh, the whole input out of its cache.
  assert.deepEqual([answer.inputTokens, answer.outputTokens], [473, 248], 'what came out of the cache is input all the same');
  const read = parseExtract(answer.text, fixture.items, { now: fixture.at });
  assert.ok(read.size > 0, 'the model answered with something that can be used');
  for (const [id, item] of read) {
    assert.ok(fixture.items.some((sent) => sent.id === id), 'no number was invented');
    assert.equal(typeof item.needs, 'boolean');
    assert.ok([...item.title].length <= 40 && [...item.reason].length <= 60);
    assert.ok(item.confidence >= 0 && item.confidence <= 1);
    if (item.dueAt !== null) {
      const said = fixture.items.find((sent) => sent.id === id).text.replace(/\s+/gu, '');
      assert.ok(said.includes(item.dueText.replace(/\s+/gu, '')), 'a due time the model read points at words that were said');
    }
  }
});

test('the prompt says who the recipient is, by name and department, and of each message who sent it, in which chat, and whether it names the recipient', () => {
  const items = [
    { id: 1, where: '安全工作群', sender: '王五', at: NOW, said: '请于本周五17:00前提交报表', chat: '群聊', atMe: true, fromMe: false },
    { id: 2, where: '李四', sender: '我', at: NOW, said: '张三，你明天把材料交给我', chat: '单聊', atMe: false, fromMe: true },
  ];
  const { system, user } = extractInput(items, { now: NOW, role: '负责安全生产报表汇总', who: { name: '林远', dept: '编造的部门' } });
  assert.ok(system.includes('收件人：林远（编造的部门）。'), 'the name and the department the workbench knows are told');
  const sent = JSON.parse(user).items;
  assert.deepEqual(
    sent.map((item) => [item.id, item.where, item.sender, item.chat, item.atMe, item.fromMe]),
    [[1, '安全工作群', '王五', '群聊', true, false], [2, '李四', '我', '单聊', false, true]],
    'each message says which chat it is in, who sent it, whether it names the recipient and whether the recipient sent it',
  );
  // What those mean, and what is wanted of a task that is somebody else's or that the recipient gives out: each rule by its own words.
  for (const words of [
    'fromMe 为 true，是收件人自己发的',
    'atMe 为 true，是点名了收件人本人',
    '点名交给别人的、收件人自己没有要做的部分，ownerIsMe 填 false，并在 assignee 写交给谁',
    '点名了收件人本人的（atMe 为 true，或写了收件人的名字），这件事就是收件人的事，ownerIsMe 填 true；只是要收件人知悉的，needs 填 false',
    // Measured on 2026-12-19 with the model the formal workbench uses: told to set a task aside when it was somebody else's, the model set aside every request that named nobody, and half of the recipient's own to-dos were lost. A task is somebody else's only where that somebody is named.
    '没有点名交给谁的，照常按收件人的事判断，不要因为没有点名就当成别人的；拿不准是谁的，也按收件人的事填',
    // And a name in one message was written as the assignee of another.
    'assignee 只写这条消息自己点名要去做的人，别的消息里的名字不要写进来',
    '收件人自己发的消息（fromMe 为 true）不问收件人要不要做，ownerIsMe 一律填 false',
    '是，就 needs=true，在 assignee 写要去做这件事的人（不是收件人自己要把东西交给的人）',
    '收件人自己要做的事），needs=false',
    '拿不准要不要做什么，就 needs=false，不要编造原文没有的事',
    '"assignee":"这件事交给谁，只写名字；不是交给别人的留空"',
  ]) {
    assert.ok(system.includes(words), words);
  }
  // Nothing is invented: with no recorded name the prompt says so, and a department is named only where one is recorded.
  const unknown = extractInput(items, { now: NOW });
  assert.ok(unknown.system.includes('收件人：未记录。'));
  assert.equal(unknown.system.includes('林远'), false);
  assert.ok(extractInput(items, { now: NOW, who: { name: '林远' } }).system.includes('收件人：林远。'));
  assert.ok(extractInput(items, { now: NOW, who: { name: ' 林远 ', dept: ' ' } }).system.includes('收件人：林远。'), 'room around them is not part of them');
});

test('whom a task is given to is read as written, without the mark before a name, and nothing is invented', () => {
  const given = (assignee) => parseExtract(JSON.stringify({ items: [{ id: 1, needs: true, ownerIsMe: false, assignee }] }), SENT, { now: NOW }).get(1).assignee;
  assert.deepEqual([given('@张三'), given(' 张三 '), given(42), given(undefined), given(null)], ['张三', '张三', '', '', '']);
  assert.equal([...given('名'.repeat(80))].length, 50, 'a name is cut to fifty characters');
});

test('an answer cut by the limit is refused as a cut answer in the Anthropic style too, not read three times as a bad answer', async () => {
  // Found in review on 2026-12-19: only the OpenAI style read the cut; in the other the same batch was sent again at once, three times in all.
  const cut = async () => responseOf(bodyOf(textOf({ items: [] }), { stop_reason: 'max_tokens' }));
  await assert.rejects(createLlm({ ...settings(), fetch: cut }).ask({ system: 's', user: 'u' }), (err) => err instanceof LlmError && err.kind === 'shape');
  const whole = async () => responseOf(bodyOf(textOf({ items: [] }), { stop_reason: 'end_turn' }));
  assert.equal(typeof (await createLlm({ ...settings(), fetch: whole }).ask({ system: 's', user: 'u' })).text, 'string');
});

test('whom a task is given to is read only where somebody is named: no placeholder, no body of people, and both marks come off', () => {
  // Found in review on 2026-12-19: this field alone sets a task aside, so 无 or 各科室 taken for a somebody would set aside a task that was the owner's to say yes or no to.
  const given = (assignee) => parseExtract(JSON.stringify({ items: [{ id: 1, needs: true, ownerIsMe: false, assignee }] }), SENT, { now: NOW }).get(1).assignee;
  assert.deepEqual([given('＠张三'), given(' @张三 '), given('张三 ')], ['张三', '张三', '张三']);
  assert.deepEqual([given('无'), given('暂无'), given('N/A'), given('n.a.'), given('none'), given('-'), given('—'), given('各科室'), given('各部门负责人'), given('全体同事'), given('   '), given('***')], Array(12).fill(''));
  assert.equal(given('项目组'), '项目组', 'a team is somebody');
});

test('the name of the conversation a message is in is sent cut short, as the rest of each message is', () => {
  const { user } = extractInput([{ id: 1, where: '群'.repeat(80), said: 'x', chat: '群聊' }], { now: NOW });
  assert.equal([...JSON.parse(user).items[0].where].length, 40);
});

test('a call is not followed to another address: a redirect is a failure of its own kind, and the other address is never asked', async (t) => {
  // Whether a redirect is followed is Node's own fetch that decides it, and a stand-in cannot show that it does not:
  // so this one call is real, to two servers on this machine and nowhere else.
  let otherAsked = 0;
  const other = await serve(t, (req, res) => { otherAsked += 1; res.end('{}'); });
  const redirector = await serve(t, (req, res) => { res.writeHead(307, { location: `http://127.0.0.1:${other.port}/elsewhere` }); res.end(); });
  const failure = await createLlm({ baseUrl: `http://127.0.0.1:${redirector.port}`, apiKey: KEY, model: 'm' }).ask({ system: 'S', user: 'U' }).then(() => null, (err) => err);
  assert.deepEqual([failure instanceof LlmError, failure?.kind, failure?.status, otherAsked], [true, 'redirect', 0, 0]);
  assert.equal(String(failure?.message).includes(KEY), false, 'the key is in no error');
});

test('whether an answer is about every item sent: one that cannot be read, or that leaves one out, is not', () => {
  const sent = [{ id: 1 }, { id: 2 }];
  assert.equal(coversBatch('{"items":[{"id":1,"needs":true},{"id":2,"needs":false}]}', sent), true, 'whoever it says needs nothing is answered all the same');
  assert.equal(coversBatch('{"items":[{"id":"1","needs":true},{"id":2,"needs":true}]}', sent), true, 'a number written as text is that item');
  assert.equal(coversBatch('```json\n{"items":[{"id":1,"needs":true},{"id":2,"needs":true}]}\n```', sent), true, 'fenced is read as well');
  for (const text of ['not an answer', '[]', '{"items":[]}', '{"items":[{"id":1,"needs":true}]}', '{"items":[{"id":99,"needs":true}]}']) {
    assert.equal(coversBatch(text, sent), false, text);
  }
  assert.equal(coversBatch('{"items":[]}', []), true, 'nothing sent is nothing to leave out');
});

test('a call may be made plain: what is given as the system part is sent as written, for a question that is not the finding of to-dos', async () => {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, init }); return responseOf(openAiBody({ choices: [{ index: 0, message: { role: 'assistant', content: '收到' }, finish_reason: 'stop' }] })); };
  const plain = createLlm({ ...openAiSettings(), maxTokens: 64, plain: true, fetch });
  const answer = await plain.ask({ system: '这是一次连通测试。', user: '请只回答两个字：收到' });
  const sent = JSON.parse(calls[0].init.body);
  assert.deepEqual([sent.messages, sent.max_tokens, answer.text], [[{ role: 'system', content: '这是一次连通测试。' }, { role: 'user', content: '请只回答两个字：收到' }], 64, '收到']);
  assert.equal(sent.messages[0].content.includes('basis'), false, 'the instruction of the finding of to-dos is not carried along');
});

test('the wait and the size of one call are the smaller of the model’s own and the ones given for that call (2026-12-22, the asking page)', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return responseOf(bodyOf([{ type: 'text', text: 'first' }]));
  };
  const llm = createLlm({ ...settings(), timeoutMs: 60000, maxTokens: 2048, fetch });
  await llm.ask({ system: 'S', user: 'U', maxTokens: 500, timeoutMs: 1000 });
  await llm.ask({ system: 'S', user: 'U', maxTokens: 4096, timeoutMs: 120000 });
  await llm.ask({ system: 'S', user: 'U' });
  const openAi = [];
  const other = createLlm({
    ...openAiSettings(),
    timeoutMs: 60000,
    maxTokens: 2048,
    fetch: async (url, init) => {
      openAi.push(JSON.parse(init.body));
      return responseOf(openAiBody());
    },
  });
  await other.ask({ system: 'S', user: 'U', maxTokens: 500 });
  assert.deepEqual([calls.map((one) => one.max_tokens), openAi.map((one) => one.max_tokens)], [[500, 2048, 2048], [500]]);
});

test('the temperature goes with a call when one is given, and is not in the request otherwise', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return responseOf(bodyOf([{ type: 'text', text: 'first' }]));
  };
  const llm = createLlm({ ...settings(), fetch });
  await llm.ask({ system: 'S', user: 'U', temperature: 0.2 });
  await llm.ask({ system: 'S', user: 'U' });
  const openAi = [];
  const other = createLlm({
    ...openAiSettings(),
    fetch: async (url, init) => {
      openAi.push(JSON.parse(init.body));
      return responseOf(openAiBody());
    },
  });
  await other.ask({ system: 'S', user: 'U', temperature: 0.2 });
  await other.ask({ system: 'S', user: 'U' });
  assert.deepEqual([calls, openAi].map((ones) => ones.map((one) => one.temperature)), [[0.2, undefined], [0.2, undefined]]);
});

test('a call given up by a signal is let go at once and says so by kind; the signal the request carries is the one given, joined with the timer', async () => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push(init.signal);
    if (init.signal.aborted) throw new DOMException('given up', 'AbortError');
    return responseOf(bodyOf([{ type: 'text', text: 'late' }]));
  };
  const llm = createLlm({ ...settings(), fetch });
  const given = new AbortController();
  given.abort();
  await assert.rejects(llm.ask({ system: 'S', user: 'U', signal: given.signal }), (err) => err instanceof LlmError && err.kind === 'aborted' && err.message === 'the model could not be reached (given up)');
  assert.deepEqual([seen.length, seen[0].aborted], [1, true]);
  // A signal that is not set off changes nothing: the call is made and answered.
  assert.deepEqual([(await llm.ask({ system: 'S', user: 'U', signal: new AbortController().signal })).text, seen[1].aborted], ['late', false]);
});

test('an answer that came and is of no use (cut by the limit of the output, or without a word) says on its error what it spent (2026-12-23)', async () => {
  // Found in review on 2026-12-23: a cut answer spent up to the limit at the provider, the error said nothing of it, and the asking page wrote 0.
  const cases = [
    ['OpenAI, cut by the limit', openAiSettings(), openAiBody({ choices: [{ index: 0, message: { role: 'assistant', content: 'partial' }, finish_reason: 'length' }], usage: { prompt_tokens: 700, completion_tokens: 2048, total_tokens: 2748 } }), [700, 2048]],
    ['OpenAI, without a word', openAiSettings(), openAiBody({ choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }], usage: { prompt_tokens: 700, completion_tokens: 5, total_tokens: 705 } }), [700, 5]],
    ['Anthropic, cut by the limit', settings(), bodyOf([{ type: 'text', text: '{"sear' }], { stop_reason: 'max_tokens', usage: { input_tokens: 300, cache_read_input_tokens: 200, output_tokens: 2048 } }), [500, 2048]],
  ];
  for (const [name, client, body, spent] of cases) {
    const llm = createLlm({ ...client, fetch: async () => responseOf(body) });
    await assert.rejects(llm.ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'shape' && err.spent?.inputTokens === spent[0] && err.spent?.outputTokens === spent[1], name);
  }
  // An answer that is not JSON, or one that never came, says nothing of what was spent: there is nothing to read it from.
  const notJson = createLlm({ ...openAiSettings(), fetch: async () => responseOf('not JSON') });
  await assert.rejects(notJson.ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'shape' && err.spent === undefined);
  const refused = createLlm({ ...openAiSettings(), fetch: async () => responseOf('{"error":"no"}', 500) });
  await assert.rejects(refused.ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'http' && err.spent === undefined);
});

/**
 * A model whose limit is not set (2026-12-28): the workbench asks for the most, and takes what the provider allows.
 * Every `allowed` here is a map of the test's own: nothing is kept from one test to the next, or for the workbench.
 */
const UNLIMITED = { ...settings(), maxTokens: null };
/** The steps below the most, in the order they are tried. */
const STEPS_DOWN = [MOST_OUTPUT_TOKENS, 98304, 65536, 32768, 16384, 8192, 4096, 2048, 1024];
const SAID = () => responseOf(bodyOf([{ type: 'text', text: 'first' }]));

/**
 * A provider that takes `most` for the output and no more: what it is asked for is kept in `asked`; asked for more, it
 * answers what `says` gives, and what `answer` gives otherwise.
 */
const providerOf = (most, says, answer = SAID) => {
  const asked = [];
  const fetch = async (url, init) => {
    const size = JSON.parse(init.body).max_tokens;
    asked.push(size);
    return size > most ? says(size) : answer();
  };
  return { asked, fetch };
};
/** A refusal in the body the Anthropic way gives; some providers give such a body with status 200. */
const refusedBy = (message, status = 400) => responseOf(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }), status);

test('a model whose limit is not set is asked for the most any model is known to allow, in either style: nothing of the workbench cuts the answer', async () => {
  const anthropic = providerOf(MOST_OUTPUT_TOKENS, null);
  const one = createLlm({ ...UNLIMITED, fetch: anthropic.fetch, allowed: new Map() });
  const openAi = providerOf(MOST_OUTPUT_TOKENS, null, () => responseOf(openAiBody()));
  const two = createLlm({ ...openAiSettings(), maxTokens: null, fetch: openAi.fetch, allowed: new Map() });
  const answers = [await one.ask({ system: 'S', user: 'U' }), await two.ask({ system: 'S', user: 'U' })];
  assert.deepEqual(answers.map((answer) => [answer.text, answer.inputTokens, answer.outputTokens]), [['first', 12, 34], ['answer', 12, 34]]);
  assert.deepEqual([anthropic.asked, openAi.asked, MOST_OUTPUT_TOKENS], [[131072], [131072], 131072]);
  // A limit that is not set is read as none whatever it looks like: left out, empty, or a nought.
  for (const maxTokens of [undefined, null, 0]) {
    const { asked, fetch } = providerOf(MOST_OUTPUT_TOKENS, null);
    await createLlm({ ...settings(), maxTokens, fetch, allowed: new Map() }).ask({ system: 'S', user: 'U' });
    assert.deepEqual(asked, [131072]);
  }
});

test('where the provider refuses what was asked for and names the most it allows for the output, that is asked for next, and kept for that provider, style and model', async () => {
  const WORDS = [
    ['max_tokens: {asked} > 64000, which is the maximum allowed number of output tokens for this model', 64000],
    ["Invalid 'max_tokens': integer above minimum permitted value. Expected a value <= 16384, but got {asked} instead.", 16384],
    ['Invalid max_tokens value, the valid range of max_tokens is [1, 8192]', 8192],
    ['Expected an integer between 1 and 32768 for max_tokens', 32768],
    ['max_tokens must be less than or equal to 8192.', 8192],
    ['max_completion_tokens: 最大输出 token 为 98304，请调整后再试', 98304],
    ['8192 is the maximum value for max_tokens', 8192],
    ['max_tokens: Invalid value, should be less than or equal to 4096.', 4096],
    // A most below the least a limit may be set to on the page is the provider's word all the same.
    ['max_tokens: {asked} > 512, which is the maximum allowed', 512],
  ];
  for (const [words, most] of WORDS) {
    for (const [client, status, answer] of [[UNLIMITED, 400, SAID], [{ ...openAiSettings(), maxTokens: null }, 200, () => responseOf(openAiBody())]]) {
      const allowed = new Map();
      const { asked, fetch } = providerOf(most, (size) => refusedBy(words.replace('{asked}', String(size)), status), answer);
      const llm = createLlm({ ...client, fetch, allowed });
      await llm.ask({ system: 'S', user: 'U' });
      assert.deepEqual(asked, [131072, most], words);
      // Asked for again without a question, by this one and by another made later for the same model.
      await llm.ask({ system: 'S', user: 'U' });
      await createLlm({ ...client, fetch, allowed }).ask({ system: 'S', user: 'U' });
      assert.deepEqual(asked, [131072, most, most, most], words);
    }
  }
});

test('where the provider refuses for the output and names no number, the steps below are tried by guess until it takes one, and what it took is kept', async () => {
  // A server that says only that the size is too large, and takes 32768.
  const { asked, fetch } = providerOf(32768, () => refusedBy('max_tokens is too large for this model'));
  const allowed = new Map();
  await createLlm({ ...UNLIMITED, fetch, allowed }).ask({ system: 'S', user: 'U' });
  assert.deepEqual(asked, [131072, 98304, 65536, 32768]);
  await createLlm({ ...UNLIMITED, fetch, allowed }).ask({ system: 'S', user: 'U' });
  assert.deepEqual([asked.at(-1), [...allowed.values()]], [32768, [32768]], 'what the provider took is kept, and asked for again without a question');
});

test('where the words are of the context, the step holds for that request alone: nothing is kept, and where the words name the context and the prompt, the room the prompt leaves is asked for at once', async () => {
  // Found in review on 2026-12-28, twice: a long request lowered what every later call might answer, from the top of the ladder too.
  const CONTEXT = 32768;
  const asked = [];
  // How many tokens the prompt of the call being made takes: the same over all the tries of that call.
  let inThePrompt = 0;
  const fetch = async (url, init) => {
    const size = JSON.parse(init.body).max_tokens;
    asked.push(size);
    const prompt = inThePrompt;
    if (prompt + size > CONTEXT) return refusedBy(`This model's maximum context length is ${CONTEXT} tokens. However, you requested ${prompt + size} tokens (${prompt} in the messages, ${size} in the completion). Please reduce the length of the messages or completion.`);
    return SAID();
  };
  const allowed = new Map();
  const llm = createLlm({ ...UNLIMITED, fetch, allowed });
  const ask = (prompt) => {
    inThePrompt = prompt;
    return llm.ask({ system: 'S', user: 'U' });
  };
  // The long request first: the room it leaves, in one more request, and nothing kept.
  await ask(20000);
  assert.deepEqual([asked, allowed.size], [[131072, 12736], 0]);
  // A short one after is asked the most again, and gets the room it leaves.
  asked.length = 0;
  await ask(1000);
  assert.deepEqual([asked, allowed.size], [[131072, 31736], 0]);
  // The other ways of saying it: the prompt and the size against the context, and the prompt alone against it (nothing fits then).
  const others = [
    ['input length and `max_tokens` exceed context limit: 20000 + 131072 > 32768', [131072, 12736]],
    ['prompt is too long: 40000 tokens > 32768 maximum', [131072]],
  ];
  for (const [words, said] of others) {
    const walks = [];
    const walk = createLlm({ ...UNLIMITED, allowed, fetch: async (url, init) => {
      walks.push(JSON.parse(init.body).max_tokens);
      return refusedBy(words);
    } });
    await assert.rejects(walk.ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'http' && err.status === 400, words);
    assert.deepEqual([walks, allowed.size], [said, 0], words);
  }
  // Words of the context that name no number: the next step down is the guess, for that request alone.
  const guessed = [];
  const odd = createLlm({ ...UNLIMITED, allowed, fetch: async (url, init) => {
    const size = JSON.parse(init.body).max_tokens;
    guessed.push(size);
    return size > 16384 ? refusedBy('the request exceeds the available context size, please reduce max_tokens or the messages') : SAID();
  } });
  await odd.ask({ system: 'S', user: 'U' });
  assert.deepEqual([guessed, allowed.size], [[131072, 98304, 65536, 32768, 16384], 0]);
});

test('a number the provider names is not written over by a guess: not later in the same call, nor by a call that was in flight; and a number named below a kept one replaces it', async () => {
  // Found in review on 2026-12-28: a provider that names its cap and limits the context too.
  const CONTEXT = 81920;
  const CAP = 64000;
  const asked = [];
  let inThePrompt = 0;
  const fetch = async (url, init) => {
    const size = JSON.parse(init.body).max_tokens;
    asked.push(size);
    const prompt = inThePrompt;
    if (size > CAP) return refusedBy(`max_tokens: ${size} > ${CAP}, which is the maximum allowed number of output tokens for this model`);
    if (prompt + size > CONTEXT) return refusedBy(`This model's maximum context length is ${CONTEXT} tokens. However, you requested ${prompt + size} tokens (${prompt} in the messages, ${size} in the completion). Please reduce the length of the messages or completion.`);
    return SAID();
  };
  const allowed = new Map();
  const llm = createLlm({ ...UNLIMITED, fetch, allowed });
  const ask = (prompt) => {
    inThePrompt = prompt;
    return llm.ask({ system: 'S', user: 'U' });
  };
  // A long request first: the cap is named and kept, then the room the prompt leaves is asked for, and the cap stays.
  await ask(40000);
  assert.deepEqual([asked, [...allowed.values()]], [[131072, CAP, 41888], [CAP]]);
  asked.length = 0;
  await ask(1000);
  assert.deepEqual([asked, [...allowed.values()]], [[CAP], [CAP]], 'a short prompt is asked the cap the provider named');

  // Two calls in flight on one model: the one that began with nothing known does not write its guess over what the provider told the other.
  const shared = new Map();
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const lateAsked = [];
  const late = createLlm({ ...UNLIMITED, allowed: shared, fetch: async (url, init) => {
    const size = JSON.parse(init.body).max_tokens;
    lateAsked.push(size);
    if (size === MOST_OUTPUT_TOKENS) {
      await gate;
      return refusedBy('max_tokens is too large for this model');
    }
    return SAID();
  } });
  const quickAsked = [];
  const quick = createLlm({ ...UNLIMITED, allowed: shared, fetch: async (url, init) => {
    const size = JSON.parse(init.body).max_tokens;
    quickAsked.push(size);
    return size > 32768 ? refusedBy('max_tokens: 131072 > 32768, which is the maximum allowed') : SAID();
  } });
  const first = late.ask({ system: 'S', user: 'U' });
  await quick.ask({ system: 'S', user: 'U' });
  assert.deepEqual([quickAsked, [...shared.values()]], [[131072, 32768], [32768]]);
  release();
  await first;
  assert.deepEqual([lateAsked, [...shared.values()]], [[131072, 98304], [32768]], 'the guess of the call in flight writes nothing over the number the provider named');

  // The provider names a smaller number below one that was kept: the provider has lowered what it allows, and the new one is kept.
  const said = [];
  const lowered = createLlm({ ...UNLIMITED, allowed, fetch: async (url, init) => {
    const size = JSON.parse(init.body).max_tokens;
    said.push(size);
    return size > 4096 ? refusedBy('max_tokens: 64000 > 4096, which is the maximum allowed') : SAID();
  } });
  await lowered.ask({ system: 'S', user: 'U' });
  await lowered.ask({ system: 'S', user: 'U' });
  assert.deepEqual([said, [...allowed.values()]], [[CAP, 4096, 4096], [4096]]);
});

test('a step taken by guess keeps nothing where the provider fails in another way on it, in a status or in an error body served with 200', async () => {
  // Found in review on 2026-12-28: such a failure was taken for the provider accepting the step.
  for (const status of [429, 503, 404, 500, 401]) {
    const asked = [];
    const fetch = async (url, init) => {
      const size = JSON.parse(init.body).max_tokens;
      asked.push(size);
      return size === 131072 ? refusedBy('max_tokens is too large for this model') : responseOf('{"error":"busy"}', status);
    };
    const allowed = new Map();
    await assert.rejects(createLlm({ ...UNLIMITED, fetch, allowed }).ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'http' && err.status === status, String(status));
    assert.deepEqual([asked, allowed.size], [[131072, 98304], 0], String(status));
  }
  // Eight refusals about something else and a rate limit at the least of the ladder: the model is not left at 1024.
  const asked = [];
  const fetch = async (url, init) => {
    asked.push(JSON.parse(init.body).max_tokens);
    return asked.length <= 8 ? refusedBy("Unsupported parameter: 'thinking' is not supported by this model.") : responseOf('{"error":"busy"}', 503);
  };
  const allowed = new Map();
  await assert.rejects(createLlm({ ...UNLIMITED, fetch, allowed }).ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.status === 503);
  assert.deepEqual([asked, allowed.size], [STEPS_DOWN, 0]);

  // An error body served with status 200 that speaks of nothing of the size (a rate limit, a server not ready): given on as it is, and the ladder is not walked for it.
  for (const body of ['{"error":{"message":"rate limit exceeded, try later","type":"rate_limit_error"}}', '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}']) {
    const walks = [];
    let served = 0;
    const busy = async (url, init) => {
      walks.push(JSON.parse(init.body).max_tokens);
      served++;
      return served === 1 ? responseOf(body) : SAID();
    };
    await assert.rejects(createLlm({ ...UNLIMITED, fetch: busy, allowed }).ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'shape' && err.status === 200, body);
    assert.deepEqual([walks, allowed.size], [[131072], 0], body);
  }

  // A status of 200 whose body can be used for nothing says that the size was taken: the step is kept, and asked for again.
  const taken = [];
  const odd = createLlm({ ...UNLIMITED, allowed, fetch: async (url, init) => {
    const size = JSON.parse(init.body).max_tokens;
    taken.push(size);
    if (taken.length === 1) return refusedBy('max_tokens is too large for this model');
    if (taken.length === 2) return responseOf('{"nothing":"to read"}');
    return SAID();
  } });
  await assert.rejects(odd.ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'shape');
  await odd.ask({ system: 'S', user: 'U' });
  assert.deepEqual([taken, [...allowed.values()]], [[131072, 98304, 98304], [98304]], 'the step the provider took is kept, and asked for again without a question');
});

test('a refusal that is not about the size walks the ladder once and leaves nothing behind: the next call asks for the most again', async () => {
  const allowed = new Map();
  let broken = true;
  const asked = [];
  const fetch = async (url, init) => {
    asked.push(JSON.parse(init.body).max_tokens);
    return broken ? refusedBy("Unsupported parameter: 'thinking' is not supported by this model.") : SAID();
  };
  const llm = createLlm({ ...UNLIMITED, fetch, allowed });
  await assert.rejects(llm.ask({ system: 'S', user: 'U' }), (err) => err instanceof LlmError && err.kind === 'http' && err.status === 400);
  assert.deepEqual([asked, allowed.size], [STEPS_DOWN, 0]);
  broken = false;
  await llm.ask({ system: 'S', user: 'U' });
  assert.equal(asked.at(-1), 131072);
});
