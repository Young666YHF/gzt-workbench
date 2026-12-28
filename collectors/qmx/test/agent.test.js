// The page script against stand-ins for the client: what it hands over, and what it never does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent, webpackFixture, TOKEN, WS_URL } from './agent-harness.js';

const SELF = '10000101';
const OTHER = '10000102';
const CH_NOTIFY = '__RC_CHANNEL_NOTIFICATION_FROM_MAIN__';
const CH_CALL = '__RC_CHANNEL_CALL_MAIN__';
const CH_RESULT = '__RC_CHANNEL_RESULT_FROM_MAIN__';

const tick = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
// Arrays built inside the page context belong to another realm; compare their JSON form instead.
const same = (a, b) => assert.equal(JSON.stringify(a), JSON.stringify(b));
const messages = (posted) => posted.filter((m) => m.type === 'message').map((m) => m.msg);

/** The script with a connected fixture socket, the engine bridge hooked and the user known. */
function attached(globals = {}) {
  const f = loadAgent(globals);
  f.api.AGENT.ws = f.socket;
  f.api.AGENT.myUserId = SELF;
  f.api.hookBridge();
  return f;
}

test('engine layer: messages that arrive through the bridge are handed over with their text', () => {
  const { fire, posted } = attached();
  fire(CH_NOTIFY, 0, 'batchMessage', { targetId: 'g1', conversationType: 3, senderUserId: OTHER, senderUserName: 'fixture name', objectName: 'LZ:TextMsg',
    content: JSON.stringify({ contentText: 'hello there', a: [{ i: OTHER }, { i: SELF }] }), sentTime: 1760000000000, messageUId: 'M1' });
  fire(CH_NOTIFY, 0, 'somethingElse', {});
  const msgs = messages(posted);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].text, 'hello there');
  assert.equal(msgs[0].messageUId, 'M1');
  assert.equal(msgs[0].targetId, 'g1');
  assert.equal(msgs[0].senderUserId, OTHER);
  assert.equal(msgs[0].atMe, true);
  assert.equal(Object.prototype.hasOwnProperty.call(msgs[0], 'contentRaw'), false);
});

test('engine layer: an encrypted message is handed over with empty text', () => {
  const { api } = attached();
  const nm = api.normalizeIncoming({ targetId: 'c1', conversationType: 1, senderUserId: OTHER, objectName: 'LZ:TextMsg', messageUId: 'M2',
    content: JSON.stringify({ contentText: 'cipher', extra: { encrypt_status: 2 } }) });
  assert.equal(nm.text, '');
  assert.equal(nm.messageUId, 'M2');
});

test('document cards, quoted messages and files are recognised and only named', () => {
  const { api } = attached();
  const card = { targetId: 'c1', conversationType: 1, senderUserId: OTHER, objectName: 'LZ:CardNotifyMsg', messageUId: 'M3',
    content: JSON.stringify({ messageType: 'onlineFile', fileId: 'F1', fileName: 'fixture sheet', ext: '.xlsx' }) };
  const doc = api.normalizeIncoming(card);
  assert.equal(doc.isDoc, true);
  assert.equal(doc.docId, 'F1');
  assert.equal(doc.docName, 'fixture sheet.xlsx');
  assert.equal(doc.text, '[在线文档] fixture sheet.xlsx');
  const nested = api.normalizeIncoming({ ...card, content: JSON.stringify({ content: JSON.stringify({ messageType: 'onlineFile', fileId: 'F2', fileName: 'inner', ext: '.docx' }) }) });
  assert.equal(nested.isDoc, true);
  assert.equal(nested.docName, 'inner.docx');
  const quote = api.normalizeIncoming({ targetId: 'c1', conversationType: 1, senderUserId: OTHER, objectName: 'LZ:ReferenceMsg', messageUId: 'M4',
    content: JSON.stringify({ contentText: 'my answer', referMsg: JSON.stringify({ contentText: 'the question' }) }) });
  assert.equal(quote.text, 'my answer');
  assert.equal(quote.quoteText, 'the question');
  const file = api.normalizeIncoming({ targetId: 'c1', conversationType: 1, senderUserId: OTHER, objectName: 'LZ:FileMsg', messageUId: 'M5',
    content: JSON.stringify({ id: 'F9', name: 'report.pdf' }) });
  assert.equal(file.fileName, 'report.pdf');
  assert.equal(Object.prototype.hasOwnProperty.call(file, 'fileId'), false);
});

test('nothing of the client is replaced or wrapped', () => {
  const { bridge, fire, api, bridgeCalls } = attached();
  const names = Object.getOwnPropertyNames(bridge);
  const sendBefore = bridge.send;
  fire(CH_NOTIFY, 0, 'batchMessage', { targetId: 'c1', objectName: 'LZ:TextMsg', content: '{}', messageUId: 'M6' });
  api.onOwnSent({ contentText: 'x', targetId: 'c1' });
  assert.equal(bridge.send, sendBefore);
  assert.deepEqual(Object.getOwnPropertyNames(bridge), names);
  same(bridgeCalls, []);
});

test('app layer and own sends: the one known module is subscribed, the module table is never searched', async () => {
  let receive;
  let ownSend;
  const lib = webpackFixture({ IMListenerManager: {
    onReceiveMessage(cb) { receive = cb; },
    onSendMessage(cb) { ownSend = cb; },
  } });
  const { api, posted, socket } = loadAgent({ 'webpackChunkzdxlz_app': lib.chunkArray });
  api.AGENT.ws = socket;
  api.AGENT.myUserId = SELF;
  assert.equal(await api.hookAppListener(), true);
  same(lib.required, [0x77c12]);
  same(lib.tableTouches, []);
  assert.equal(api.AGENT.appLayer, true);
  assert.equal(await api.hookAppListener(), true, 'a second call must still report success');
  assert.equal(lib.required.length, 2);

  receive({ targetId: 'g1', conversationType: 3, senderUserId: OTHER, senderName: 'fixture name', objectName: 'LZ:TextMsg', contentText: 'plain text', sentTime: 1760000000001, messageUId: 'A1' });
  ownSend({ targetId: 'g1', conversationType: 3, contentText: 'my own words', sentTime: 1760000000002, msgId: 77 });
  ownSend({ targetId: 'g1', contentText: '' });
  const msgs = messages(posted);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].text, 'plain text');
  assert.equal(msgs[0].appLevel, true);
  assert.equal(msgs[1].text, 'my own words');
  assert.equal(msgs[1].own, true);
  assert.equal(msgs[1].messageUId, 'own_77');
  assert.equal(msgs[1].senderUserId, SELF);
  same(posted.filter((m) => m.type === 'status').map((m) => m.appLayer), [true]);
});

test('app layer: the older event style is accepted too', async () => {
  let receive;
  const lib = webpackFixture({ IMListenerManager: { on(event, cb) { if (event === 'onReceiveMessage') receive = cb; } } });
  const { api, posted, socket } = loadAgent({ 'webpackChunkzdxlz_app': lib.chunkArray });
  api.AGENT.ws = socket;
  assert.equal(await api.hookAppListener(), true);
  receive({ targetId: 'c1', conversationType: 1, senderUserId: OTHER, objectName: 'LZ:TextMsg', contentText: 'event style', messageUId: 'A2' });
  assert.equal(messages(posted)[0].text, 'event style');
});

test('app layer: when the known module has no listener manager, the script says so and keeps the answer honest', async () => {
  for (const moduleForKnown of [{ somethingElse: {} }, undefined]) {
    const lib = webpackFixture(moduleForKnown);
    const { api, posted, socket } = loadAgent({ 'webpackChunkzdxlz_app': lib.chunkArray });
    api.AGENT.ws = socket;
    assert.equal(await api.hookAppListener(), false);
    assert.equal(api.AGENT.appLayer, false);
    same(posted.filter((m) => m.type === 'status').map((m) => m.appLayer), [false]);
    same(lib.required, [0x77c12]);
    same(lib.tableTouches, []);
  }
});

test('app layer: without the chunk array nothing is subscribed', async () => {
  const { api, posted, socket } = loadAgent();
  api.AGENT.ws = socket;
  assert.equal(await api.hookAppListener(), false);
  assert.equal(api.AGENT.wr, null);
  assert.equal(api.AGENT.appLayer, null);
  assert.equal(posted.filter((m) => m.type === 'status').length, 0, 'a report was sent before anything was known');
});

test('archive queries read local data and answer through the command channel', async () => {
  const asked = [];
  const { api, posted, fire, bridgeCalls } = attached({
    userCtx: { async list() { asked.push('list'); return [{ userId: OTHER, userName: 'fixture name', fullDepartmentName: 'fixture dept', phoneNumber: '12345678901', mobile: '12345678901' }]; } },
    conversationCtx: { async list() { return [{ targetId: 'c1', conversationType: 1, name: 'fixture chat', lastMessageTime: 1760000000000 }]; } },
  });
  await api.onCommand({ rid: 'r1', type: 'archive:contactsLocal' });
  const contacts = posted.find((m) => m.rid === 'r1');
  assert.equal(contacts.data.ok, true);
  same(contacts.data.users, [{ userId: OTHER, name: 'fixture name', deptName: 'fixture dept', deptShort: '', position: '' }]);
  same(asked, ['list']);
  assert.equal(JSON.stringify(contacts).includes('12345678901'), false);

  const snapshot = api.onCommand({ rid: 'r2', type: 'archive:convSnapshot' });
  await tick();
  const call = bridgeCalls[bridgeCalls.length - 1];
  same([call[0], call[2]], [CH_CALL, 'getConversationList']);
  assert.equal(call.length, 3, 'getConversationList was called with arguments');
  fire(CH_RESULT, 0, call[1], { data: [{ targetId: 'g1', conversationType: 3, name: 'fixture group' }] });
  await snapshot;
  const snap = posted.find((m) => m.rid === 'r2');
  assert.equal(snap.data.ok, true);
  same(snap.data.sources, ['engine:1', 'conversationCtx:1']);
  assert.equal(snap.data.convs.find((c) => c.targetId === 'g1').name, 'fixture group');

  const history = api.onCommand({ rid: 'r3', type: 'archive:historyPage', conversationType: 1, targetId: 'c1', timestamp: 0, count: 20 });
  await tick();
  const hcall = bridgeCalls[bridgeCalls.length - 1];
  same([hcall[0], hcall[2]], [CH_CALL, 'getHistoryMessage']);
  same(hcall.slice(3), [1, 'c1', 0, 20, 0, '', '', '']);
  fire(CH_RESULT, 0, hcall[1], { data: { list: [
    { targetId: 'c1', conversationType: 1, senderUserId: OTHER, objectName: 'LZ:TextMsg', content: JSON.stringify({ contentText: 'older message' }), sentTime: 1759990000000, messageUId: 'H1' },
    { targetId: 'c1', conversationType: 1, senderUserId: SELF, objectName: 'LZ:TxtMsg', content: JSON.stringify({ contentText: 'mine' }), sentTime: 1759990001000, messageUId: 'H2' },
    { targetId: 'c1', objectName: 'LZ:CardNotifyMsg', content: JSON.stringify({ messageType: 'onlineFile', fileId: 'D1', fileName: 'sheet', ext: '.xlsx' }), sentTime: 1759990002000, messageUId: 'H3' },
    { targetId: 'c1', objectName: 'LZ:TextMsg', content: '{}', sentTime: 1759990003000 },
  ] } });
  await history;
  const page = posted.find((m) => m.rid === 'r3');
  assert.equal(page.data.ok, true);
  assert.equal(page.data.via, 'bridge');
  assert.equal(page.data.rawCount, 4);
  assert.equal(page.data.count, 3);
  assert.equal(page.data.oldestTime, 1759990000000);
  assert.equal(page.data.hasMore, false, 'a page shorter than asked for is the end of the history');
  same(page.data.messages.map((m) => [m.messageUId, m.text, m.isSelf]), [['H1', 'older message', false], ['H2', 'mine', true], ['H3', '[在线文档] sheet.xlsx', false]]);

  const nothing = api.onCommand({ rid: 'r4', type: 'archive:historyPage', conversationType: 1, targetId: 'c1', timestamp: 0, count: 20 });
  for (let i = 0; i < 3; i++) {   // the engine is asked three times, in the three shapes the client knows
    await tick();
    fire(CH_RESULT, 0, bridgeCalls[bridgeCalls.length - 1][1]);   // an answer without any result
  }
  await nothing;
  const empty = posted.find((m) => m.rid === 'r4');
  assert.equal(empty.data.ok, false);
  same(empty.data.messages, []);
});

test('the local address book is reported as unavailable, not as empty, when it cannot be read', async () => {
  for (const globals of [{}, { userCtx: {} }, { userCtx: { async list() { throw new Error('fixture'); } } }]) {
    const { api, posted } = attached(globals);
    await api.onCommand({ rid: 'r1', type: 'archive:contactsLocal' });
    const reply = posted.find((m) => m.rid === 'r1');
    assert.equal(reply.data.ok, false);
    assert.equal(reply.data.count, 0);
  }
});

test('commands that could act on the client are ignored and never answered', async () => {
  const { api, posted, bridgeCalls } = attached();
  api.AGENT.wr = () => ({});
  const before = posted.length;
  for (const type of ['send', 'token:get', 'doc:open', 'doc:append', 'doc:sendDoc', 'doc:read', 'contacts:search', 'contacts:sync', 'user:dept', 'history:pull', 'context:fetch', 'conv:list', 'diag']) {
    await api.onCommand({ rid: 'x', type, targetId: 'c1', text: 'fixture', fileId: 'F1', docId: 'D1', q: 'fixture' });
  }
  assert.equal(posted.length, before);
  same(bridgeCalls, []);

  await api.onCommand({ rid: 'p', type: 'ping' });
  assert.equal(posted[posted.length - 1].rid, 'p');

  await api.onCommand({ rid: 'e', type: 'archive:historyPage', targetId: { toString() { throw new Error('secret page text'); } } });
  const failed = posted[posted.length - 1];
  assert.equal(failed.rid, 'e');
  assert.equal(failed.data, undefined);
  assert.match(failed.error, /^agent command failed: Error$/);
  assert.equal(JSON.stringify(failed).includes('secret page text'), false);
});

test('start: the script connects with the per-start credential and reports the layers as they come up', async () => {
  let receive;
  const lib = webpackFixture({ IMListenerManager: { onReceiveMessage(cb) { receive = cb; }, onSendMessage(cb) {} } });
  const f = loadAgent({ 'webpackChunkzdxlz_app': lib.chunkArray, configCtx: { async get() { return { id: SELF }; } } }, { startup: true });
  assert.equal(f.api, null);
  assert.equal(f.sockets.length, 1);
  assert.equal(f.sockets[0].url, WS_URL);
  same(f.sockets[0].protocols, ['gzt-qmx-agent', 'auth.' + TOKEN]);
  f.socket.onopen();
  await tick();
  const hello = f.posted.find((m) => m.type === 'hello');
  assert.equal(hello.myUserId, SELF);
  assert.equal(hello.appLayer, null);
  assert.equal(Object.prototype.hasOwnProperty.call(hello, 'title'), false);

  const first = f.timers.find((t) => t.ms === 1500);
  assert.ok(first, 'the app layer was never scheduled');
  first.fn();
  await tick();
  same(f.posted.filter((m) => m.type === 'status').map((m) => m.appLayer), [true]);
  receive({ targetId: 'c1', conversationType: 1, objectName: 'LZ:TextMsg', contentText: 'fixture text', messageUId: 'S1' });
  assert.equal(messages(f.posted).length, 1);
  assert.equal(JSON.stringify(f.posted).includes(TOKEN), false);
  same(lib.required, [0x77c12]);
  const diagnostics = JSON.stringify(f.posted.filter((m) => m.type === 'dbg'));
  assert.equal(diagnostics.includes('fixture text'), false, 'message text reached the diagnostics');
  assert.equal(diagnostics.includes('c1'), false, 'a conversation id reached the diagnostics');
});

test('who the user is: the account store of a real client keeps the user under loginUser, and is empty until the page is ready', () => {
  const f = loadAgent();
  same(f.api.resolveOwnId({ accountStore: { loginUser: { id: SELF, userId: SELF } } }), SELF);
  same(f.api.resolveOwnId({ accountStore: { loginUser: { user: { id: SELF } } } }), SELF);
  same(f.api.resolveOwnId({ accountStore: { loginUser: {} } }), null);
  // The names written from the other program are still read.
  same(f.api.resolveOwnId({ accountStore: { loginUserInfo: { userId: SELF } } }), SELF);
  same(f.api.resolveOwnId({ accountStore: { userInfo: { id: SELF } } }), SELF);
  // And the configuration of the main process comes first.
  same(f.api.resolveOwnId({ loginConfig: '{"id":"config"}', accountStore: { loginUser: { id: SELF } } }), 'config');
});

test('start: the account comes some seconds after the page; until it is known the script asks again, and then stops asking', async () => {
  // Seen on a real client on 2026-12-25: the account store existed two seconds after the page came up and was
  // empty; by the thirtieth second it held the user.
  const accountState = {};
  const app = { __vue_app__: { config: { globalProperties: { $pinia: { _s: new Map([['account-store', { $state: accountState }]]) } } } } };
  let receive;
  const lib = webpackFixture({ IMListenerManager: { onReceiveMessage(cb) { receive = cb; }, onSendMessage(cb) {} } });
  const f = loadAgent({ webpackChunkzdxlz_app: lib.chunkArray, document: { title: 'fixture page title', querySelector: () => app }, configCtx: { async get() { return null; } } }, { startup: true });
  f.socket.onopen();
  await tick();
  assert.equal(f.posted.find((m) => m.type === 'hello').myUserId, null, 'the account was known before the store held it');
  const asks = () => f.timers.filter((timer) => timer.ms === 2000);
  assert.equal(asks().length, 1, 'the account is not asked for again');
  asks()[0].fn();
  await tick();
  assert.equal(f.posted.some((m) => m.myUserId), false, 'an empty store gave an account');
  assert.equal(asks().length, 2, 'the account is not asked for a second time');
  // The client fills the store.
  accountState.loginUser = { id: SELF, userId: SELF };
  asks()[1].fn();
  await tick();
  const known = f.posted.filter((m) => m.myUserId === SELF);
  same(known.map((m) => m.type), ['hello']);
  assert.equal(f.posted.some((m) => m.type === 'dbg' && m.msg === 'the account of this computer is known now'), true, 'the log cannot say how it went');
  assert.equal(asks().length, 2, 'the account is still asked for although it is known');
  // Known now: a message that arrives is handed over.
  f.timers.find((timer) => timer.ms === 1500).fn();
  await tick();
  receive({ targetId: 'c1', conversationType: 1, objectName: 'LZ:TextMsg', contentText: 'fixture text', messageUId: 'S1' });
  assert.equal(messages(f.posted).length, 1);
  assert.equal(JSON.stringify(f.posted.filter((m) => m.type === 'dbg')).includes(SELF), false, 'the account reached the diagnostics');
});

test('start: a window without the engine bridge gets no script at all', () => {
  for (const f of [loadAgent({}, { startup: true, noBridge: true }), loadAgent({ __ContextBridge__: {} }, { startup: true })]) {
    assert.equal(f.sockets.length, 0);
    assert.equal(f.timers.length, 0);
    assert.equal(f.posted.length, 0);
  }
});
