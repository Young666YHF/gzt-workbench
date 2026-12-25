import test from 'node:test';
import assert from 'node:assert/strict';
import { openArchive, newRows } from '../../src/sync/wecom/archive.js';
import { conversationOf, messageOf, personFromUser, personOf } from '../../src/sync/wecom/map.js';
import { ARCHIVE_ACCOUNT, makeArchive } from '../helpers/archive.js';

/** Where the message lands: decided by the sync, not by the mapping. */
const SPOT = { convId: 7, conversationTitle: '安全生产群', senderId: 42, senderName: '张三' };

/** An archive to read real-shaped rows from: one per test, closed with it. */
function archiveOf(t, name) {
  const made = makeArchive(`map-${name}`);
  t.after(() => made.db.close());
  const archive = openArchive(made.file);
  t.after(() => archive.close());
  /** Writes a message and gives the row as the import reads it. */
  const rowOf = (fields) => {
    made.addMessage(fields);
    return [...newRows(archive, made.rows.at(-1).id - 1, 1)][0];
  };
  return { made, archive, rowOf };
}

test('a text message keeps its words, its time in milliseconds, and where it came from', (t) => {
  const { rowOf } = archiveOf(t, 'text');
  const row = rowOf({ text: '请今天下班前报送报表', conversation_name: '旧群名' });
  const message = messageOf(row, SPOT);
  assert.equal(message.channel, 'wecom');
  assert.equal(message.convId, 7);
  assert.equal(message.extUid, `${ARCHIVE_ACCOUNT}/message_table/1`);
  assert.equal(message.type, 'text');
  assert.equal(message.text, '请今天下班前报送报表');
  assert.equal(message.sentAt, row.send_time * 1000);
  assert.equal(message.senderId, 42);
  assert.equal(message.senderName, '张三');
  assert.equal(message.isSelf, 0);
  assert.equal(message.atMe, 0);
  assert.equal(message.isRevoked, 0);
  assert.equal(message.archiveId, 1);
  assert.deepEqual(message.attachments, []);
  assert.deepEqual(message.meta, {});
  assert.equal(message.quote, null);
  assert.deepEqual(message.mentions, []);
  assert.deepEqual(message.fts, {
    body: '请 今 天 下 班 前 报 送 报 表',
    voice: '',
    ocr: '',
    quote_text: '',
    attach: '',
    person: '张 三',
    conv: '安 全 生 产 群',
  });
});

test('an image that was downloaded on this computer keeps the place of the file, and the name goes into the index', (t) => {
  const { rowOf } = archiveOf(t, 'image');
  const message = messageOf(
    rowOf({
      msg_type: 'image',
      text: '[图片: 截图.png]',
      media_json: JSON.stringify([{ kind: 'image', name: '截图.png', size: 143000, width: 800, height: 600, md5: 'ab12', file_id: 'CDN-TOKEN-VALUE', local_path: 'E:\\WXWork\\x\\Cache\\Image\\2026-01\\a.png' }]),
    }),
    SPOT,
  );
  assert.deepEqual(message.attachments, [
    { kind: 'image', filename: '截图.png', ext: 'png', mime: '', size: 143000, md5: 'ab12', source: 'wecom', local_path: 'E:\\WXWork\\x\\Cache\\Image\\2026-01\\a.png', part_ref: '0', cid: '', width: 800, height: 600 },
  ]);
  assert.equal(message.fts.attach, '截 图 .png');
  // What must never reach a browser: the address of the CDN, the file id, the local path.
  const shown = JSON.stringify([message.meta, message.quote, message.mentions]);
  assert.ok(!shown.includes('CDN-TOKEN-VALUE') && !shown.includes('F:\\\\WXWork'));
});

test('an image that was never downloaded on this computer is still an attachment, without a file', (t) => {
  const { rowOf } = archiveOf(t, 'nodownload');
  const message = messageOf(rowOf({ msg_type: 'image', text: '[图片]', media_json: JSON.stringify([{ kind: 'image', size: 20000, md5: 'cd34', file_id: 'CDN-TOKEN-VALUE' }]) }), SPOT);
  assert.equal(message.attachments.length, 1);
  assert.equal(message.attachments[0].local_path, '');
  assert.equal(message.attachments[0].filename, '');
});

test('a file keeps its name whole and its extension small; a mixed message keeps each of its parts', (t) => {
  const { rowOf } = archiveOf(t, 'file');
  const file = messageOf(rowOf({ msg_type: 'file', text: '[文件: 报表 v2.XLSX]', media_json: JSON.stringify([{ kind: 'file', name: '报表 v2.XLSX', size: 5000, md5: 'ef56', file_id: 'X', local_path: 'E:\\WXWork\\x\\Cache\\File\\2026-02\\b.xlsx' }]) }), SPOT);
  assert.equal(file.attachments[0].ext, 'xlsx');
  assert.equal(file.attachments[0].filename, '报表 v2.XLSX');
  const mixed = messageOf(
    rowOf({
      msg_type: 'mixed',
      text: '请查收\n[图片: 图.png]\n[文件: 表.xlsx]',
      media_json: JSON.stringify([
        { kind: 'image', name: '图.png', size: 10, width: 1, height: 1, md5: '1' },
        { kind: 'file', name: '表.xlsx', size: 20, md5: '2' },
      ]),
    }),
    SPOT,
  );
  assert.deepEqual(mixed.attachments.map((a) => [a.kind, a.filename, a.part_ref]), [
    ['image', '图.png', '0'],
    ['file', '表.xlsx', '1'],
  ]);
});

test('a link and a card keep their title, description and http address, and nothing else of the item', (t) => {
  const { rowOf } = archiveOf(t, 'link');
  const link = messageOf(rowOf({ msg_type: 'link', text: '通知 | 关于开展检查 | https://example.com/a?b=1', media_json: JSON.stringify([{ kind: 'link', title: '通知', desc: '关于开展检查', url: 'https://example.com/a?b=1', name: 'example.com' }]) }), SPOT);
  assert.deepEqual(link.meta, { title: '通知', desc: '关于开展检查', url: 'https://example.com/a?b=1' });
  const card = messageOf(rowOf({ msg_type: 'card', text: '文档 | 有人在文档里@我 | https://doc.weixin.qq.com/x', media_json: JSON.stringify([{ kind: 'card', title: '文档', desc: '有人在文档里@我', app: '文档', url: 'https://doc.weixin.qq.com/x' }]) }), SPOT);
  assert.deepEqual(card.meta, { title: '文档', desc: '有人在文档里@我', app: '文档', url: 'https://doc.weixin.qq.com/x' });
});

test('an address that is not http or https is not kept', (t) => {
  const { rowOf } = archiveOf(t, 'scheme');
  for (const url of ['javascript:alert(1)', 'file:///C:/Windows/x.exe', 'ftp://x.example/a', 'https://a.example/ x', '/storage/emulated/0/x.png']) {
    const message = messageOf(rowOf({ msg_type: 'link', media_json: JSON.stringify([{ kind: 'link', title: 't', url }]) }), SPOT);
    assert.equal(message.meta.url, undefined, url);
    assert.equal(message.meta.title, 't');
  }
});

test('a voice message carries its transcript and how long it is; an emoji only its description', (t) => {
  const { rowOf } = archiveOf(t, 'voice');
  const voice = messageOf(rowOf({ msg_type: 'voice', text: '明天上午九点开会', voice_text: '明天上午九点开会', media_json: JSON.stringify([{ kind: 'voice', size: 9000, duration: 5, md5: '9', file_id: 'V', local_path: 'E:\\WXWork\\x\\Cache\\Voice\\2026-03\\c.silk' }]) }), SPOT);
  assert.equal(voice.text, '明天上午九点开会');
  assert.equal(voice.fts.voice, '明 天 上 午 九 点 开 会');
  assert.deepEqual(voice.meta, { duration: 5 });
  // The file is SILK, which no browser plays: it is not offered as one, not even when it was downloaded and named.
  assert.deepEqual(voice.attachments, []);
  assert.deepEqual(messageOf(rowOf({ msg_type: 'voice', text: '[语音 3s]', media_json: JSON.stringify([{ kind: 'voice', name: 'v.silk', size: 9, duration: 3, md5: '1', local_path: 'E:/WXWork/x/Cache/Voice/v.silk' }]) }), SPOT).attachments, []);
  // A voice with no transcript has none to show: what the archive puts in the place of its text ("[语音 3s]") is no transcript.
  // The page says of it that it cannot be played, and the filter of transcripts does not find it.
  const unsaid = messageOf(rowOf({ msg_type: 'voice', text: '[语音 3s]', voice_text: '', media_json: JSON.stringify([{ kind: 'voice', size: 9000, duration: 3, md5: '9', file_id: 'V' }]) }), SPOT);
  assert.deepEqual([unsaid.text, unsaid.fts.body, unsaid.fts.voice, unsaid.meta], ['', '', '', { duration: 3 }]);
  // A voice that was taken back keeps no transcript, as a message taken back keeps no words.
  const takenBack = messageOf(rowOf({ msg_type: 'voice', is_revoked: 1, text: '[已撤回消息]', voice_text: '明天上午九点开会' }), SPOT);
  assert.deepEqual([takenBack.type, takenBack.text, takenBack.fts.body, takenBack.fts.voice], ['revoked', '[已撤回消息]', '[ 已 撤 回 消 息 ]', '']);
  const emoji = messageOf(rowOf({ msg_type: 'emoji', text: '[表情: 微笑]', media_json: JSON.stringify([{ kind: 'emoji', md5: '7', url: 'https://wework.qpic.cn/zzz', desc: '微笑' }]) }), SPOT);
  assert.deepEqual(emoji.meta, { desc: '微笑' });
  assert.deepEqual(emoji.attachments, []);
  const video = messageOf(rowOf({ msg_type: 'video', text: '[视频 12s]', media_json: JSON.stringify([{ kind: 'video', name: 'v.mp4', size: 90000, duration: 12, width: 640, height: 480, md5: '8', thumb_url: 'https://wework.qpic.cn/t', file_id: 'W', local_path: 'E:\\WXWork\\x\\Cache\\Video\\2026-04\\v.mp4' }]) }), SPOT);
  assert.deepEqual(video.meta, { duration: 12, width: 640, height: 480 });
  assert.equal(video.attachments[0].kind, 'video');
  // A video that was never downloaded is still one, by its kind alone.
  const clip = messageOf(rowOf({ msg_type: 'video', text: '[视频 3s]', media_json: JSON.stringify([{ kind: 'video', size: 1000, duration: 3, md5: '3', thumb_url: 'https://wework.qpic.cn/t' }]) }), SPOT);
  assert.deepEqual(clip.attachments.map((a) => [a.kind, a.local_path]), [['video', '']]);
});

test('a message revoked is a placeholder, whatever the archive still holds of it', (t) => {
  const { rowOf } = archiveOf(t, 'revoked');
  const row = rowOf({
    msg_type: 'revoked',
    is_revoked: 1,
    text: '[已撤回消息]',
    // What a revocation that came late leaves in the archive: the media, the mention and the index text of the original.
    media_json: JSON.stringify([{ kind: 'image', name: 'secret.png', size: 10, md5: '1', file_id: 'F', local_path: 'E:\\WXWork\\x\\Cache\\Image\\secret.png' }]),
    mentions_json: JSON.stringify([{ user_id: ARCHIVE_ACCOUNT, name: 'me' }]),
    voice_text: 'the words that were taken back',
    quote_json: JSON.stringify({ sender_name: '李四', send_time: 1795400000, text: 'quoted before revocation' }),
  });
  assert.equal(row.is_revoked, 1);
  const message = messageOf(row, SPOT);
  assert.equal(message.isRevoked, 1);
  assert.equal(message.text, '[已撤回消息]');
  assert.equal(message.type, 'revoked');
  assert.deepEqual(message.attachments, []);
  assert.deepEqual(message.meta, {});
  assert.equal(message.quote, null);
  assert.deepEqual(message.mentions, []);
  assert.equal(message.atMe, 0);
  assert.deepEqual(message.fts, { body: '[ 已 撤 回 消 息 ]', voice: '', ocr: '', quote_text: '', attach: '', person: '张 三', conv: '安 全 生 产 群' });
});

test('@me is told by the owner id and by nothing else, and the identifiers in the mention are kept exact', (t) => {
  const { rowOf } = archiveOf(t, 'at');
  const at = messageOf(rowOf({ text: '@我 请看', mentions_json: JSON.stringify([{ user_id: 1680000000000001, name: '林远' }, { user_id: 0, name: '所有人' }, { user_id: 27182818284590452, name: '外部' }]) }), SPOT);
  assert.equal(at.atMe, 1);
  assert.deepEqual(at.mentions, [
    { name: '林远', me: true },
    { name: '所有人', me: false },
    { name: '外部', me: false, user_id: '27182818284590452' },
  ]);
  // "@所有人" is not "@me": its user id is 0.
  const all = messageOf(rowOf({ text: '@所有人 请看', mentions_json: JSON.stringify([{ user_id: 0, name: '所有人' }]) }), SPOT);
  assert.equal(all.atMe, 0);
  // Through JSON.parse the identifier is a number a few units off the one written, even where it prints the same.
  assert.notEqual(BigInt(JSON.parse('[{"user_id":27182818284590453}]')[0].user_id), 27182818284590453n);
  // The owner's own id beyond what a number keeps exact is told by the text of it: as a number it would be a few units off its own id, and "@me" would never be known.
  // The column is written by hand, since a number so large cannot be written exactly from a JavaScript value.
  const large = messageOf(rowOf({ account_id: '16812345678901234567', text: '@我 请看', mentions_json: '[{"user_id": 16812345678901234567, "name": "林远"}]' }), SPOT);
  assert.equal(large.atMe, 1);
  assert.deepEqual(large.mentions, [{ name: '林远', me: true }]);
  // And the same mention under an account whose id a number keeps exact is not "@me".
  assert.equal(messageOf(rowOf({ text: '@我 请看', mentions_json: '[{"user_id": 16812345678901234567, "name": "林远"}]' }), SPOT).atMe, 0);
});

test('what the owner sent is marked as theirs, and a large identifier is no owner', (t) => {
  const { rowOf } = archiveOf(t, 'self');
  // Told by the identifier, never by the name: a name on a row is a snapshot, and anyone may be called that.
  assert.equal(messageOf(rowOf({ text: '我来处理', sender_id: ARCHIVE_ACCOUNT }), SPOT).isSelf, 1);
  assert.equal(messageOf(rowOf({ text: '外部发来', sender_id: '27182818284590452' }), { ...SPOT, senderName: '我' }).isSelf, 0);
});

test('a quoted message keeps who said it, when, and the words; its media is not carried along', (t) => {
  const { rowOf } = archiveOf(t, 'quote');
  const message = messageOf(
    rowOf({ text: '收到', quote_json: JSON.stringify({ sender_id: 1680000000000001, sender_name: '李四', send_time: 1795400000, content_type: 2, text: '请回复', media: [{ kind: 'image', name: 'q.png', size: 5, md5: '1', file_id: 'Q' }] }) }),
    SPOT,
  );
  assert.deepEqual(message.quote, { sender_name: '李四', sent_at: 1795400000 * 1000, text: '请回复' });
  assert.equal(message.fts.quote_text, '请 回 复');
  assert.deepEqual(message.attachments, []);
});

test('a media column that cannot be read costs its attachments and nothing else', (t) => {
  const { rowOf } = archiveOf(t, 'broken');
  const message = messageOf(rowOf({ text: '还有正文', media_json: '[{"kind": "file", "name": "a.pdf"' }), SPOT);
  assert.equal(message.text, '还有正文');
  assert.deepEqual(message.attachments, []);
  assert.equal(message.mentions.length, 0);
});

test('a conversation is typed by its prefix and named by the table, falling back to the name on the message', () => {
  const row = { account_id: ARCHIVE_ACCOUNT, conversation_id: 'R:1001', conversation_name: '快照群名' };
  assert.deepEqual(conversationOf(row, { conv_type: 'room', name: '正式群名', remark: '' }), { channel: 'wecom', extId: `${ARCHIVE_ACCOUNT}:R:1001`, type: 'group', title: '正式群名', peerExtId: null });
  assert.deepEqual(conversationOf({ ...row, conversation_id: 'R:1002', conversation_name: '' }, { conv_type: 'room', name: '', remark: '备注名' }), { channel: 'wecom', extId: `${ARCHIVE_ACCOUNT}:R:1002`, type: 'group', title: '备注名', peerExtId: null });
  // A conversation the table does not know, as four of the archive's are not.
  assert.deepEqual(conversationOf({ ...row, conversation_id: 'Y:7' }, undefined), { channel: 'wecom', extId: `${ARCHIVE_ACCOUNT}:Y:7`, type: 'app', title: '快照群名', peerExtId: null });
  assert.equal(conversationOf({ ...row, conversation_id: 'APPROVAL' }, undefined).type, 'app');
  assert.equal(conversationOf({ ...row, conversation_id: 'S:1680000000000001_10001' }, { conv_type: 'single', name: '' }).title, '快照群名');
  assert.equal(conversationOf({ ...row, conversation_id: 'M:5' }, { conv_type: 'meeting', name: '' }).type, 'other');
});

test('a single chat knows the contact at the other end, whichever side the owner is on; any other conversation knows none', () => {
  const me = ARCHIVE_ACCOUNT;
  const other = '1680000000000100';
  const of_ = (conversation_id) => conversationOf({ account_id: me, conversation_id }, undefined).peerExtId;
  assert.equal(of_(`S:${me}_${other}`), `${me}:${other}`);
  assert.equal(of_(`S:${other}_${me}`), `${me}:${other}`);
  // The owner's chat with themselves has the owner at the other end.
  assert.equal(of_(`S:${me}_${me}`), `${me}:${me}`);
  // An identifier larger than a number keeps exact, and one with underscores inside is cut at the right places.
  assert.equal(of_(`S:${me}_27182818284590452`), `${me}:27182818284590452`);
  assert.equal(of_(`S:wm_abc_123_${me}`), `${me}:wm_abc_123`);
  assert.equal(of_('S:1_2'), null, 'a pair without the owner is no single chat of theirs');
  assert.equal(of_('S:onlyone'), null);
  for (const conversation_id of ['R:1001', 'Y:10067', 'APPROVAL', 'M:5', 'E:10223']) assert.equal(of_(conversation_id), null, conversation_id);
  // Only a single chat has an other end: a room whose id happens to be a pair with the owner in it names nobody.
  assert.equal(of_(`R:${me}_10001`), null);
});

test('the text read off an image is kept with the image for the page, as it is for the search; nothing is kept of a revoked message', (t) => {
  const { rowOf } = archiveOf(t, 'ocr');
  const picture = messageOf(rowOf({ msg_type: 'image', text: '[图片]', ocr_text: '安全生产培训通知' }), SPOT);
  assert.deepEqual(picture.meta, { ocr: '安全生产培训通知' });
  assert.equal(picture.fts.ocr, '安 全 生 产 培 训 通 知');
  const takenBack = messageOf(rowOf({ msg_type: 'image', text: '[图片]', ocr_text: '安全生产培训通知', is_revoked: 1 }), SPOT);
  assert.deepEqual(takenBack.meta, {});
});

test('a contact is named by the first of its names that is there, and the owner is known by id', () => {
  assert.deepEqual(personFromUser({ account_id: ARCHIVE_ACCOUNT, user_id: ARCHIVE_ACCOUNT, name: '林远', real_name: '', english_name: '', account: '' }), { channel: 'wecom', extId: `${ARCHIVE_ACCOUNT}:${ARCHIVE_ACCOUNT}`, name: '林远', dept: '', isSelf: 1 });
  assert.equal(personFromUser({ account_id: ARCHIVE_ACCOUNT, user_id: '10086', name: '', real_name: '王五', english_name: 'Wang Wu', account: 'wangwu' }).name, '王五');
  assert.equal(personFromUser({ account_id: ARCHIVE_ACCOUNT, user_id: '10086', name: '', real_name: '', english_name: 'Wang Wu', account: '' }).name, 'Wang Wu');
  assert.deepEqual(personOf(ARCHIVE_ACCOUNT, '10001', '张三'), { channel: 'wecom', extId: `${ARCHIVE_ACCOUNT}:10001`, name: '张三', dept: '', isSelf: 0 });
});

test("a file that was not downloaded does not take the path of a voice of the same message; the path of the row is the file's own when nothing else in the message has it", (t) => {
  const { rowOf } = archiveOf(t, 'row-path');
  const silk = 'E:/WXWork/x/Cache/Voice/2026-03/v.silk';
  // The archive puts on the row the first path any of its items has, whatever its kind.
  const mixed = messageOf(
    rowOf({ msg_type: 'mixed', text: '[图片]\n[语音 3s]', local_path: silk, media_json: JSON.stringify([{ kind: 'image', name: 'a.png', size: 5, md5: '1' }, { kind: 'voice', name: 'v.silk', size: 9, duration: 3, md5: '2', local_path: silk }]) }),
    SPOT,
  );
  assert.deepEqual(mixed.attachments.map((a) => [a.kind, a.local_path]), [['image', '']]);
  const picture = 'E:/WXWork/x/Cache/Image/2026-01/b.png';
  const alone = messageOf(rowOf({ msg_type: 'image', text: '[图片]', local_path: picture, media_json: JSON.stringify([{ kind: 'image', name: 'b.png', size: 5, md5: '3' }]) }), SPOT);
  assert.equal(alone.attachments[0].local_path, picture);
});
