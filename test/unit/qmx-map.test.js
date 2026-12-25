import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationOf, conversationTypeOf, MAP_VERSION, messageOf, personOf, QMX, REVOKED_TEXT, TYPE_OF } from '../../src/sync/qmx/map.js';
import { ME, STAMP } from '../helpers/qmx-archive.js';

const SENT = 1796800000123;
const SPOT = { convId: 7, conversationTitle: '一组', senderId: 42, senderName: '张三', me: ME };

/** A row as the reader gives it, without an archive. */
const rowOf = (fields = {}) => ({
  id: 1,
  message_uid: 'uid-0000000000000001',
  conversation_id: 'g-001',
  conversation_type: 3,
  sender_id: 'u-1001',
  sender_name: '',
  sent_time_ms: SENT,
  is_self: 0,
  object_name: 'LZ:TextMsg',
  msg_type: 'text',
  text: '',
  at_me: 0,
  extra_json: '',
  updated_at: STAMP,
  ...fields,
});

/** What a message comes to, without the index text (which has its own test). */
const shown = (row) => {
  const { fts, ...rest } = messageOf(row, SPOT);
  return { ...rest, meta: { ...rest.meta } };
};

test('a text, a reply and a robot message are text; the robot says it is one', () => {
  assert.equal(shown(rowOf({ text: '请今天下班前报送。' })).type, 'text');
  assert.equal(shown(rowOf({ text: '请今天下班前报送。' })).text, '请今天下班前报送。');
  // The archive keeps no words of what is replied to: the reply is shown as what it says.
  const reply = shown(rowOf({ msg_type: 'reference', object_name: 'LZ:ReferenceMsg', text: '收到，下午交。' }));
  assert.deepEqual([reply.type, reply.text, reply.quote], ['text', '收到，下午交。', null]);
  const robot = shown(rowOf({ msg_type: 'robot', object_name: 'LZ:RobotMsg', text: '【审批 · 待办】你有一条待审批' }));
  assert.deepEqual([robot.type, robot.text, robot.meta], ['text', '【审批 · 待办】你有一条待审批', { bot: 1 }]);
  // A plain message carries no meta it does not need.
  assert.deepEqual(shown(rowOf({ text: '一' })).meta, {});
});

test('a picture, a film and a place are placeholders; a file keeps its name out of the text and in its meta', () => {
  assert.deepEqual(
    [shown(rowOf({ msg_type: 'image', object_name: 'LZ:ImageMsg', text: 'a1b2.jpg', extra_json: '{"fileName":"a1b2.jpg"}' })).text, shown(rowOf({ msg_type: 'image', text: 'a1b2.jpg' })).attachments],
    ['[图片]', []],
  );
  assert.equal(shown(rowOf({ msg_type: 'video', object_name: 'LZ:VideoMsg' })).text, '[视频]');
  assert.equal(shown(rowOf({ msg_type: 'location', object_name: 'LZ:LocationMsg', text: '' })).type, 'other');
  assert.equal(shown(rowOf({ msg_type: 'location', text: '' })).text, '[位置]');
  const file = shown(rowOf({ msg_type: 'file', object_name: 'LZ:FileMsg', extra_json: '{"fileName":"12月报表"}' }));
  assert.deepEqual([file.type, file.text, file.meta, file.attachments], ['file', '', { filename: '12月报表' }, []]);
  // A file whose name the archive did not keep, or keep as JSON, is a file all the same.
  assert.deepEqual(shown(rowOf({ msg_type: 'file', text: 'x' })).meta, {});
  assert.deepEqual(shown(rowOf({ msg_type: 'file', extra_json: '{"fileName":' })).meta, {});
  // The words of a picture on the row are a file name, not something to read twice: the placeholder stands.
  assert.equal(shown(rowOf({ msg_type: 'image', text: '现场照片.png' })).text, '[图片]');
});

test('a document is a card that names itself; a sticker is an emoji; a voice has no words', () => {
  const doc = shown(rowOf({ msg_type: 'doc', object_name: 'LZ:CardNotifyMsg', extra_json: '{"docId":"d1","docName":"值班表"}' }));
  assert.deepEqual([doc.type, doc.text, doc.meta], ['card', '', { app: '在线文档', title: '值班表' }]);
  assert.deepEqual(shown(rowOf({ msg_type: 'doc', extra_json: '{"docId":"d1","fileName":" unnamed.docx"}' })).meta, { app: '在线文档', title: ' unnamed.docx' });
  // A card with no name of its own says what it says, and a card with nothing at all is a card.
  assert.deepEqual(shown(rowOf({ msg_type: 'card', object_name: 'LZ:CardNotifyMsg', text: '名片' })).meta, { title: '名片' });
  assert.deepEqual(shown(rowOf({ msg_type: 'doc' })).meta, { app: '在线文档', title: '' });
  assert.deepEqual(shown(rowOf({ msg_type: 'card' })).meta, {});
  assert.deepEqual([shown(rowOf({ msg_type: 'sticker', object_name: 'LZ:StickerMsg' })).type, shown(rowOf({ msg_type: 'sticker' })).text], ['emoji', '']);
  assert.deepEqual([shown(rowOf({ msg_type: 'voice', object_name: 'LZ:VoiceMsg' })).type, shown(rowOf({ msg_type: 'voice' })).text], ['voice', '']);
});

test('what the archive calls system, other, or a kind never seen, is a system message; what was taken back is the placeholder', () => {
  const system = shown(rowOf({ msg_type: 'system', object_name: 'LZ:GroupSysMsg', text: '李四 加入了群聊' }));
  assert.deepEqual([system.type, system.text], ['system', '李四 加入了群聊']);
  assert.equal(shown(rowOf({ msg_type: 'system', object_name: 'RC:SRSMsg', text: '' })).text, '');
  // A kind this mapping has never heard of: a system message, so that it is seen and throws nothing.
  assert.deepEqual([shown(rowOf({ msg_type: 'poll', object_name: 'LZ:PollMsg', text: '投票' })).type, TYPE_OF('poll'), TYPE_OF('')], ['system', 'system', 'system']);
  // Taken back: the placeholder, whatever words are still on the row.
  const revoked = shown(rowOf({ msg_type: 'revoked', object_name: 'RC:RcCmd', text: '不该留下的话' }));
  assert.deepEqual([revoked.type, revoked.text, revoked.isRevoked], ['revoked', REVOKED_TEXT, 1]);
  assert.equal(REVOKED_TEXT, '[已撤回消息]');
});

test('the message says who sent it, when, whether it mentions the owner and whether it is the owner’s own', () => {
  const message = messageOf(rowOf({ id: 12, message_uid: 'uid-000000000000000c', text: '@我 请看', at_me: 1, sent_time_ms: SENT }), SPOT);
  assert.deepEqual(
    { ...message, fts: 'not looked at here', meta: { ...message.meta } },
    {
      channel: QMX,
      convId: 7,
      extUid: 'uid-000000000000000c',
      senderId: 42,
      senderName: '张三',
      // The milliseconds are kept: two messages of one second are told apart by them.
      sentAt: SENT,
      type: 'text',
      text: '@我 请看',
      meta: {},
      quote: null,
      mentions: [],
      atMe: 1,
      isSelf: 0,
      isRevoked: 0,
      archiveId: 12,
      attachments: [],
      fts: 'not looked at here',
    },
  );
  // The owner's own message, by what the archive says of it and by who sent it.
  assert.equal(messageOf(rowOf({ is_self: 1, sender_id: ME }), SPOT).isSelf, 1);
  assert.equal(messageOf(rowOf({ sender_id: ME }), SPOT).isSelf, 1, 'the row does not say so, the sender does');
  assert.equal(messageOf(rowOf({ is_self: 1, sender_id: ME }), { ...SPOT, me: '' }).isSelf, 1, 'when the archive has not learned the owner, the row is believed');
  assert.equal(messageOf(rowOf({ sender_id: ME }), { ...SPOT, me: '' }).isSelf, 0);
  // A row that is no row at all is still a message with nothing in it, not a crash.
  const bare = messageOf({}, { convId: 1, conversationTitle: '', senderId: null, senderName: '' });
  assert.deepEqual([bare.type, bare.sentAt, bare.archiveId, bare.atMe, bare.isSelf], ['system', 0, 0, 0, 0]);
});

test('the index text: the words, the file’s name, the sender and the conversation', () => {
  const of_ = (row) => JSON.parse(JSON.stringify(messageOf(row, SPOT).fts));
  assert.deepEqual(of_(rowOf({ text: '请报送安全生产报表' })), { body: '请 报 送 安 全 生 产 报 表', voice: '', ocr: '', quote_text: '', attach: '', person: '张 三', conv: '一 组' });
  assert.deepEqual(of_(rowOf({ msg_type: 'file', extra_json: '{"fileName":"12月报表.xlsx"}' })), { body: '[ 文 件 ] 12 月 报 表 .xlsx', voice: '', ocr: '', quote_text: '', attach: '12 月 报 表 .xlsx', person: '张 三', conv: '一 组' });
  assert.deepEqual(of_(rowOf({ msg_type: 'doc', extra_json: '{"docName":"值班表"}' })).body, '[ 文 档 ] 值 班 表');
  // Nothing is said in the index of a sticker or a voice; a message taken back says the placeholder it is shown as, as WeCom's does.
  for (const kind of ['sticker', 'voice']) assert.equal(of_(rowOf({ msg_type: kind })).body, '');
  assert.equal(of_(rowOf({ msg_type: 'revoked', text: '不该留下的话' })).body, '[ 已 撤 回 消 息 ]');
  assert.equal(of_(rowOf({ msg_type: 'image', text: '现场照片.png' })).body, '[ 图 片 ]');
});

test('a private chat’s peer is the chat’s own id; a group’s and a notice’s is nobody', () => {
  assert.deepEqual(conversationOf({ conversation_id: 'u-2001', conversation_type: 1 }, { name: '李四' }), { channel: QMX, extId: 'u-2001', type: 'single', title: '李四', peerExtId: 'u-2001' });
  assert.deepEqual(conversationOf({ conversation_id: 'g-001', conversation_type: 3 }, undefined), { channel: QMX, extId: 'g-001', type: 'group', title: '', peerExtId: null });
  assert.equal(conversationOf({ conversation_id: 'p-008', conversation_type: 8 }, { name: '通知号' }).peerExtId, null);
});

test('conversation types: 1 single, 3 group, 8 app, anything else other', () => {
  assert.deepEqual([1, 3, 8, 0, 6, undefined, '3'].map((one) => conversationTypeOf(one)), ['single', 'group', 'app', 'other', 'other', 'other', 'group']);
});

test('a person of Quantum Secret Message, with the owner marked', () => {
  assert.deepEqual(personOf('u-2001', { name: '李四', dept: '办公室' }), { channel: QMX, extId: 'u-2001', name: '李四', dept: '办公室', isSelf: 0 });
  assert.deepEqual(personOf(ME, { name: '', dept: '' }), { channel: QMX, extId: ME, name: '', dept: '', isSelf: 0 });
  assert.deepEqual(personOf(ME, { name: '我', isSelf: true }), { channel: QMX, extId: ME, name: '我', dept: '', isSelf: 1 });
});

test('the mapping has a version, and the channel is qmx', () => {
  assert.equal(QMX, 'qmx');
  // 2: the name of what a picture, a film, a voice or a sticker carries is kept in meta too (a database filled by version 1 is read again).
  assert.equal(MAP_VERSION, 2);
});
test('a row that says no type of its conversation takes the type kept for it; a row that says one is believed', () => {
  assert.equal(conversationOf({ conversation_id: 'g-001', conversation_type: 0 }, { type: 'group', title: '一组' }).type, 'group');
  assert.equal(conversationOf({ conversation_id: 'u-2002', conversation_type: 0 }, { type: 'single', title: '李四' }).peerExtId, 'u-2002', 'and so it is a private chat, whose peer is the chat’s own id');
  assert.equal(conversationOf({ conversation_id: 'g-001', conversation_type: 3 }, { type: 'single', title: '说错了' }).type, 'group', 'what the row says stands');
  assert.equal(conversationOf({ conversation_id: 'x-001', conversation_type: 0 }, undefined).type, 'other', 'nothing known of it: other');
  assert.equal(conversationOf({ conversation_id: 'x-001', conversation_type: 0 }, { type: 'other', title: '' }).type, 'other');
  assert.equal(conversationOf({ conversation_id: 'x-001', conversation_type: 0 }, { type: 'channel', title: '' }).type, 'other', 'a word that is not one of the four types names none');
  assert.deepEqual(conversationOf({ conversation_id: 'g-001', conversation_type: 0 }, { name: '只有名字' }), { channel: QMX, extId: 'g-001', type: 'other', title: '只有名字', peerExtId: null }, 'a stored row that says no type of it, as the archive’s own row does not, leaves it other');
});

test('a kind whose name is one every object has is a system message, not a function of the object', () => {
  for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf']) {
    assert.equal(TYPE_OF(name), 'system', name);
    assert.equal(TYPE_OF({ msg_type: name, message_uid: 'm' }.msg_type), 'system');
  }
  const row = { id: 1, message_uid: 'uid-1', conversation_id: 'g-001', conversation_type: 3, sender_id: 'u-1001', sender_name: '张三', sent_time_ms: 1, msg_type: 'constructor', text: 'x', extra_json: '', at_me: 0, is_self: 0 };
  const made = messageOf(row, { convId: 1, conversationTitle: '一组', senderId: 1, senderName: '张三', me: ME });
  assert.equal(made.type, 'system');
  assert.equal(made.fts.body, 'x', 'a system message keeps its words');
});
test('the name of what a picture, a film or a voice carries is kept in meta, as a file’s is: the index has it, and a search can then say where the word was found', () => {
  for (const msg_type of ['image', 'video', 'voice', 'emoji']) {
    const made = messageOf(rowOf({ msg_type, extra_json: '{"fileName":"安全培训.png"}' }), SPOT);
    assert.deepEqual([made.meta.filename, made.fts.attach.includes('安'), made.attachments.length], ['安全培训.png', true, 0], msg_type);
  }
  // Nothing of the kind carried: no name.
  assert.deepEqual(messageOf(rowOf({ msg_type: 'image' }), SPOT).meta, {});
  assert.deepEqual(messageOf(rowOf({ msg_type: 'image', extra_json: '{"fileName":""}' }), SPOT).meta, {});
});
