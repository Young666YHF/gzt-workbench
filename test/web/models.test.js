import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FROM_FILE_WORDS, MODEL_STYLES, hostShown, isTheLastAsking, isTheLastUsable, askingCount, askRestWords, cleanKey, modelRefusalWords, modelStateWords, moveTo, movedOrder, passKindWords, probeWords, sizePhrases, usableCount, usageWords } from '../../web/src/lib/models.ts';
import { formatClock, formatShortDateTime } from '../../web/src/lib/format.ts';
import { auditActionLabel, auditDetail, auditTarget } from '../../web/src/lib/system.ts';
import { refusalWords } from '../../web/src/lib/todos.ts';

// The page of the models (2026-12-21): the words each state is read in, where a model goes when it is moved, and the
// wiring of the form that takes a key. The behaviour was walked through in a real browser before the change was deployed.
const read = (path) => readFileSync(new URL(`../../web/src/${path}`, import.meta.url), 'utf8');
const refused = (status, code) => Object.assign(new Error(`${status} ${code}`), { status, code });

const NOW = new Date(2026, 11, 21, 10, 0).getTime();
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

test('the state of a model in words: off, without a key, resting until a time and why, or ready', () => {
  assert.deepEqual(modelStateWords({ enabled: false, hasKey: true, restingUntil: null }, NOW), { text: '已停用', reason: null, resting: false });
  assert.deepEqual(modelStateWords({ enabled: true, hasKey: false, restingUntil: null }, NOW), { text: '没有 key', reason: null, resting: false });
  const until = NOW + 10 * MINUTE;
  const failure = (kind, status) => ({ at: NOW - MINUTE, kind, status });
  // Why it rests follows until when, as the page has it; a refusal says with what it was refused.
  assert.deepEqual(modelStateWords({ enabled: true, hasKey: true, restingUntil: until, lastFailure: failure('network', 0) }, NOW), { text: `歇到 ${formatClock(until)}`, reason: '连不上', resting: true });
  assert.deepEqual(modelStateWords({ enabled: true, hasKey: true, restingUntil: until, lastFailure: failure('http', 429) }, NOW), { text: `歇到 ${formatClock(until)}`, reason: '被拒 429', resting: true });
  // Nothing is known of why (the row of its being passed over was not written): only until when.
  assert.deepEqual(modelStateWords({ enabled: true, hasKey: true, restingUntil: until }, NOW), { text: `歇到 ${formatClock(until)}`, reason: null, resting: true });
  // The time of its rest has passed: it will be asked again, and it is ready; what was, is not said.
  assert.deepEqual(modelStateWords({ enabled: true, hasKey: true, restingUntil: NOW, lastFailure: failure('network', 0) }, NOW), { text: '就绪', reason: null, resting: false });
  // A rest that ends on another day says which day.
  const late = new Date(2026, 11, 21, 23, 50).getTime();
  assert.equal(modelStateWords({ enabled: true, hasKey: true, restingUntil: late + 2 * HOUR }, late).text, `歇到 ${formatShortDateTime(late + 2 * HOUR)}`);
});

test('a failure in words', () => {
  assert.deepEqual(['network', 'timeout', 'http', 'shape', 'unreadable', 'redirect'].map(passKindWords), ['连不上', '超时', '被拒', '答的东西读不出来', '答的不是关于这一批的', '被转去了别的地址']);
  assert.equal(passKindWords('RangeError'), '出错（RangeError）');
});

test('the whole in words, by how many models would be asked', () => {
  assert.equal(usageWords('ok', 2), '可以用（按顺序问 2 个模型）');
  assert.equal(usageWords('ok', 1), '可以用（只问 1 个模型）');
  assert.equal(usageWords('ok', null), '可以用', 'the list is not read yet');
  assert.equal(usageWords('no key', 0), '没有可用的模型，只剩规则那一层');
  assert.equal(usageWords('off', null), '整体已关闭，只剩规则那一层');
});

test('how long a model is waited for and how much it may answer: two phrases, each kept whole on a line; and the two ways of asking it may be asked', () => {
  // A line ends between phrases and never inside one (seen on the phone's width: “最 / 多等 5 秒”): the page keeps each whole.
  assert.deepEqual(sizePhrases({ timeoutMs: 30000, maxTokens: 2048 }), ['最多等 30 秒', '最多答 2048 个 token']);
  assert.deepEqual(sizePhrases({ timeoutMs: 1500, maxTokens: 1024 }), ['最多等 1.5 秒', '最多答 1024 个 token']);
  // Where no limit is set on the model (2026-12-28), the second phrase says so and keeps its place in the line.
  assert.deepEqual(sizePhrases({ timeoutMs: 30000, maxTokens: null }), ['最多等 30 秒', '回答长短不限']);
  const kept = (phrase) => phrase.replaceAll(' ', '\u00a0');
  assert.match(read('pages/system/ModelsSection.tsx'), /<span className="whitespace-nowrap">\{phrase\}<\/span>/);
  assert.deepEqual(MODEL_STYLES.map((one) => [one.value, one.label]), [['anthropic', kept('Anthropic 方式')], ['openai', kept('OpenAI 方式')]], 'the two the workbench knows how to ask');
});

test('how many models would be asked for the finding: on, with a key, and serving the finding', () => {
  const model = (over) => ({ enabled: true, hasKey: true, purposes: { extract: true, ask: true }, ...over });
  assert.equal(usableCount([model({}), model({ enabled: false }), model({ hasKey: false }), model({ purposes: { extract: false, ask: true } })]), 1);
  assert.equal(usableCount([]), 0);
});

test('whether a model is the only one the finding could ask: then switching it off, or taking the finding from it, leaves the rules alone', () => {
  const model = (over) => ({ enabled: true, hasKey: true, purposes: { extract: true, ask: true }, ...over });
  const asked = model({});
  assert.equal(isTheLastUsable([asked, model({ enabled: false })], asked), true);
  assert.equal(isTheLastUsable([asked, model({ hasKey: false }), model({ purposes: { extract: false, ask: true } })], asked), true);
  assert.equal(isTheLastUsable([asked, model({})], asked), false, 'another would still be asked');
  // One that is not asked already takes nothing away, be it off, without a key, or not serving the finding.
  for (const notAsked of [model({ enabled: false }), model({ hasKey: false }), model({ purposes: { extract: false, ask: true } })]) {
    assert.equal(isTheLastUsable([asked, notAsked], notAsked), false);
  }
});

test('where a model goes when it is moved up or down: before the one above, or after the one below, and nowhere at the ends', () => {
  assert.deepEqual([moveTo(['a', 'b', 'c'], 0, 'up'), moveTo(['a', 'b', 'c'], 1, 'up'), moveTo(['a', 'b', 'c'], 1, 'down'), moveTo(['a', 'b', 'c'], 2, 'down')], [null, { id: 'b', beforeId: 'a' }, { id: 'b', beforeId: null }, null]);
  assert.deepEqual(moveTo(['a', 'b', 'c', 'd'], 1, 'down'), { id: 'b', beforeId: 'd' });
});

test('the order after a move, and whether the one asked last is another than it was', () => {
  assert.deepEqual(movedOrder(['a', 'b', 'c'], 'b', 'a'), ['b', 'a', 'c']);
  assert.deepEqual(movedOrder(['a', 'b', 'c', 'd'], 'b', 'd'), ['a', 'c', 'b', 'd']);
  assert.deepEqual(movedOrder(['a', 'b', 'c'], 'a', null), ['b', 'c', 'a']);
  const last = (order) => order.at(-1);
  // The last is never judged nor let to rest, so a move that makes another model the last is one to think about.
  assert.deepEqual([last(movedOrder(['a', 'b', 'c'], 'b', 'a')), last(movedOrder(['a', 'b', 'c'], 'c', 'a')), last(movedOrder(['a', 'b', 'c'], 'a', null))], ['c', 'b', 'a']);
});

test('what a test of a model says', () => {
  assert.equal(probeWords({ ok: true, tookMs: 1234, said: '收到' }), '通了，等了 1.2 秒，回：收到');
  assert.equal(probeWords({ ok: true, tookMs: 400, said: '收到' }), '通了，等了 0.4 秒，回：收到');
  assert.equal(probeWords({ ok: false, tookMs: 10_700, kind: 'network', status: 0 }), '没通：连不上');
  assert.equal(probeWords({ ok: false, tookMs: 300, kind: 'http', status: 429 }), '没通：被拒（429）');
});

test('the refusals of the list in words, and the one failure that is said too', () => {
  assert.equal(refusalWords(refused(409, 'model exists')), '这个地址上已经有这个模型了。');
  assert.equal(refusalWords(refused(409, 'last model')), '清单里只剩这一个，不能删；不想用就停用它。');
  assert.equal(refusalWords(refused(409, 'no key')), '这个模型还没有 key，先填一把再测。');
  assert.equal(refusalWords(refused(500, 'secrets not written')), 'key 没能写进本机的 secrets 文件，什么都没有改。');
  assert.equal(refusalWords(refused(404, 'not found')), '它已经不在了，列表已经更新。');
  // Any other failure of the workbench is said in the words of its cause, as everywhere.
  assert.equal(refusalWords(refused(500, 'internal error')), null);
});

test('what the page sent not well made is said as a fault of the request on the page of the models, where the form takes free text, and there alone', () => {
  // Seen in a browser (2026-12-22): a key pasted where the address goes was said to be a fault of the workbench, and sent to the log.
  const words = '有一处填得不对：地址只能是干净的 https 地址，不带 ?、# 和账号；key 里只能有英文字母、数字和符号。';
  assert.equal(modelRefusalWords(refused(400, 'invalid request')), words);
  assert.deepEqual([modelRefusalWords(refused(409, 'model exists')), modelRefusalWords(refused(500, 'internal error')), modelRefusalWords(refused(400, 'another code')), modelRefusalWords(null)], ['这个地址上已经有这个模型了。', null, null, null]);
  // The other pages go on as they did: a request that was not valid keeps the words of its failure.
  assert.equal(refusalWords(refused(400, 'invalid request')), null);
  // And the page of the models reads its refusals through it.
  const section = read('pages/system/ModelsSection.tsx');
  assert.equal(section.includes('modelRefusalWords(outcome.error)'), true);
  assert.equal(/\brefusalWords\(/.test(section), false);
});

test('the changes of the list are named in the audit', () => {
  assert.deepEqual(['ai.model.added', 'ai.model.changed', 'ai.model.removed', 'ai.model.moved'].map(auditActionLabel), ['添加模型', '改模型设置', '删除模型', '调整模型顺序']);
});

test('the host of an address as the page names it, and what is said of a list that is still the configuration file’s', () => {
  assert.equal(hostShown('https://home.example:8443/v1'), 'home.example:8443');
  assert.equal(hostShown('not an address'), 'not an address');
  assert.match(FROM_FILE_WORDS, /配置文件/);
  assert.match(FROM_FILE_WORDS, /以页面为准/);
});

test('the key field of the model form is masked by the page and is not a password field: the browser then keeps no password of it and fills nothing in, and the key is forgotten once it is sent', () => {
  // Seen in review (2026-12-22): a password field brings the browser's own "save this password?" along, whatever `autocomplete` says. That cannot be watched for in a browser that runs unattended, so the field is not a password field at all: its letters are masked by the page's own style sheet.
  const page = read('pages/system/ModelsSection.tsx');
  const form = page.slice(page.indexOf('function ModelForm('));
  assert.match(form, /id="model-key"\s+type="text"\s+autoComplete="off"/);
  assert.match(form, /className=\{`\$\{FIELD\} key-mask`\}/);
  assert.equal(/type="password"/.test(page), false);
  // Nothing in the form is filled in by the browser, or kept as what was typed there before.
  const inputs = form.match(/<input\b[\s\S]*?\/>/g) ?? [];
  assert.equal(inputs.length, 6);
  for (const input of inputs) assert.match(input, /autoComplete="off"/);
  // The mask is a class of the style sheet, never a style of the page.
  assert.match(read('styles.css'), /\.key-mask\s*\{\s*-webkit-text-security:\s*disc;/);
  assert.equal(/\bstyle=/.test(page), false, 'nothing is styled inline');
  // The key typed is held by the form alone, which is gone with the sheet: nothing above it keeps a key.
  assert.equal(/setKey|savedKey|lastKey/.test(page), false);
  assert.match(page, /const key = cleanKey\(value\.key\);\s+if \(key !== ''\) input\.apiKey = key;/);
});

test('a key as the page sends it: the room at its ends and the marks that cannot be seen come off; a room inside is left for the workbench to refuse and the page to name', () => {
  // Seen in review (2026-12-22): a key copied off a page can end in an invisible mark. The workbench refuses it (nothing outside what can be seen is a key); the page takes the mark off first, so that a right key is not refused for it.
  assert.equal(cleanKey('  sk-made-up-key\u200b\n'), 'sk-made-up-key');
  assert.equal(cleanKey('sk-\u2060made\u200b-up\ufeff'), 'sk-made-up');
  assert.equal(cleanKey('sk-made up'), 'sk-made up');
  assert.equal(cleanKey(''), '');
});

test('the section of the model reads the list itself, shows it above the usage, and reads both again when the models change', () => {
  const page = read('pages/system/AiSection.tsx');
  assert.match(page, /useApi<ModelsAnswer>\('\/api\/system\/models'\)/);
  assert.match(page, /<ModelsSection read=\{models\} onChanged=\{\(\) => usage\.reload\(\)\} \/>/);
  // Another page changed the list, or a run passed a model over: the list, and what depends on it, are read again.
  assert.match(page, /useRefreshOn\('ai\.models', \(\) => \{\s*models\.reload\(\);\s*usage\.reload\(\);/);
  // The sentence of the state of the whole counts the models that would be asked.
  assert.match(page, /usageWords\(data\.state, models\.data \? usableCount\(models\.data\.models\) : null\)/);
  assert.equal(/STATE_WORDS/.test(page), false);
  // A round asked for now changes what each model answered today: the list is read again with the usage.
  assert.match(page, /usage\.reload\(\);\s*models\.reload\(\);/);
});

test('how many models would be asked for the asking page: on, with a key, and serving the asking; and whether one is the last of them', () => {
  const model = (over) => ({ enabled: true, hasKey: true, purposes: { extract: true, ask: true }, ...over });
  const asked = model({});
  assert.equal(askingCount([asked, model({ enabled: false }), model({ hasKey: false }), model({ purposes: { extract: true, ask: false } })]), 1);
  assert.equal(isTheLastAsking([asked, model({ hasKey: false }), model({ purposes: { extract: true, ask: false } })], asked), true);
  assert.equal(isTheLastAsking([asked, model({})], asked), false, 'another would still be asked');
  // One that is not asked already takes nothing away, be it off, without a key, or not serving the asking.
  for (const notAsked of [model({ enabled: false }), model({ hasKey: false }), model({ purposes: { extract: true, ask: false } })]) {
    assert.equal(isTheLastAsking([asked, notAsked], notAsked), false);
  }
});

test('the rest of the asking page in words: until when and why, in the words of a failure; nothing where it does not rest', () => {
  const until = NOW + 10 * MINUTE;
  const failure = (kind, status) => ({ at: NOW - MINUTE, kind, status });
  assert.equal(askRestWords({ askRestingUntil: until, askLastFailure: failure('http', 429) }, NOW), `问答歇到 ${formatClock(until)}（被拒 429）`);
  assert.equal(askRestWords({ askRestingUntil: until, askLastFailure: failure('network', 0) }, NOW), `问答歇到 ${formatClock(until)}（连不上）`);
  // Nothing is known of why: only until when.
  assert.equal(askRestWords({ askRestingUntil: until, askLastFailure: null }, NOW), `问答歇到 ${formatClock(until)}`);
  // A rest that ends on another day says which day.
  const late = new Date(2026, 11, 21, 23, 50).getTime();
  assert.equal(askRestWords({ askRestingUntil: late + 2 * HOUR, askLastFailure: null }, late), `问答歇到 ${formatShortDateTime(late + 2 * HOUR)}`);
  // The time of its rest has passed, or it never rested: nothing is said.
  assert.deepEqual([askRestWords({ askRestingUntil: null, askLastFailure: failure('http', 429) }, NOW), askRestWords({ askRestingUntil: NOW, askLastFailure: null }, NOW)], [null, null]);
});

test('the section says the finding and the asking apart, lets the asking be taken from a model, and thinks about the last one first', () => {
  const section = read('pages/system/ModelsSection.tsx');
  assert.match(section, /今天识别 \{model\.today\.answered\} 次，问答 \{model\.today\.asked\} 次，被跳过 \{model\.today\.passed\} 次/);
  assert.match(section, /管问答/);
  assert.match(section, /purposes: \{ ask: on \}/);
  assert.match(section, /const TAKES_THE_ASKING_FROM_THE_LAST = '去掉以后没有模型管问答，问答页就用不了，直到你再勾上。';/);
  assert.match(section, /isTheLastAsking\(models, model\)/);
  // A rest that is the asking's alone is said in its own words, and "ask again now" is there for it too.
  assert.match(section, /askRestWords\(model, now\)/);
  // The section of the scope says that what is left out of the finding is left out of the asking too.
  assert.match(read('pages/system/ScopeSection.tsx'), /勾上的会话不抽待办，也不进问答；消息照样进信息页和搜索。静音的会话、应用通知类会话本来就不抽、也不进问答。/);
});

test('the doings of the asking page are named in the audit: what was changed, which question went, and how many turns went with it', () => {
  assert.deepEqual(['ask.settings', 'ask.thread.removed'].map(auditActionLabel), ['改问答设置', '删了一问']);
  assert.deepEqual(['3', ''].map((target) => auditTarget('ask.thread.removed', target)), ['第 3 问', '第 0 问']);
  assert.deepEqual(['2', ''].map((detail) => auditDetail(detail, 'ask.thread.removed')), ['2 轮', '']);
  assert.deepEqual(['dailyAsks', 'dailyTokens format', 'dailyAsks dailyTokens format'].map((detail) => auditDetail(detail, 'ask.settings')), ['每天轮数', '每天 token、总结格式', '每天轮数、每天 token、总结格式']);
  // Without the action that gives them their meaning, they are shown as written.
  assert.deepEqual([auditDetail('dailyAsks'), auditDetail('2')], ['dailyAsks', '2']);
});
