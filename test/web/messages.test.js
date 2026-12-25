import test from 'node:test';
import assert from 'node:assert/strict';
import { bodyWords, lineOf, previewOf, wordsShown } from '../../web/src/lib/messages.ts';

const one = (fields) => ({ type: 'text', text: '', attachments: [], meta: {}, ...fields });

test('one line stands for a message of any kind', () => {
  // A list line is the first paragraph; a feed row may have more of them.
  assert.equal(previewOf(one({ text: ' 请查收\n附件 ' })), '请查收');
  assert.equal(previewOf(one({ text: ' 请查收\n附件\n\n第三段\n第四段' }), { paragraphs: 3 }), '请查收\n附件\n第三段');
  // A message of which no words were kept says so in a list too, as it does in its conversation: never an empty line.
  assert.equal(previewOf(one({ type: 'text' })), '（没有文字）');
  assert.equal(previewOf(one({ type: 'text', text: '   \n  ' })), '（没有文字）');
  // A text that is only an address, or whose lines all begin with one, has words: the list says them as they stand, not that there are none.
  assert.equal(previewOf(one({ type: 'text', text: 'https://x.example/a' })), 'https://x.example/a');
  assert.equal(previewOf(one({ type: 'text', text: '  https://x.example/notice 请周五前填写\n' })), 'https://x.example/notice 请周五前填写');
  // Where words were kept, they are the line, as before.
  assert.equal(previewOf(one({ type: 'text', text: 'https://a.example/x\n请填写' })), '请填写');
  // An address the archive writes into a line around what it is about is left out of the line.
  assert.equal(previewOf(one({ type: 'other', text: 'https://meeting.example.com/a | 林远的快速会议 | https://pic.example.com/x' })), '林远的快速会议');
  assert.equal(previewOf(one({ type: 'link', text: '月度物资领用 | [表格] | https://doc.example.com/sheet' })), '月度物资领用 | [表格]');
  assert.equal(previewOf(one({ type: 'image', attachments: [{ filename: 'a.png' }] })), '[图片]');
  assert.equal(previewOf(one({ type: 'image', meta: { ocr: '培训通知' } })), '[图片]');
  // The archive keeps a placeholder in the text of an image; the line says the same without it.
  assert.equal(previewOf(one({ type: 'image', text: '[图片: 截图.png]' })), '[图片]');
  assert.equal(previewOf(one({ type: 'file', attachments: [{ filename: '报表.xlsx' }] })), '[文件] 报表.xlsx');
  assert.equal(previewOf(one({ type: 'file' })), '[文件]');
  // Where chips under the line already name the files, the line does not name them again.
  assert.equal(previewOf(one({ type: 'file', attachments: [{ filename: '报表.xlsx' }] }), { fileNames: false }), '[文件]');
  assert.equal(previewOf(one({ type: 'mixed', text: '收到', attachments: [{ filename: '表.xlsx' }, { kind: 'image' }] }), { fileNames: false }), '收到 [文件] [图片]');
  assert.equal(previewOf(one({ type: 'mixed', text: '收到', attachments: [{ filename: '图.png' }] })), '收到 [文件] 图.png');
  // What the archive writes of a mixed message names its attachments on their own lines; the line says them once, its own way.
  assert.equal(previewOf(one({ type: 'mixed', text: '[图片: 截图.png]\n请扫码答题', attachments: [{ kind: 'image', filename: '截图.png' }] })), '请扫码答题 [图片]');
  assert.equal(
    previewOf(one({ type: 'mixed', attachments: [{ kind: 'image' }, { kind: 'file', filename: '表.xlsx' }, { kind: 'video' }] })),
    '[图片] [文件] 表.xlsx [视频]',
  );
  assert.equal(previewOf(one({ type: 'link', meta: { title: '通知', url: 'https://x.example/a' } })), '通知');
  assert.equal(previewOf(one({ type: 'link', meta: { desc: '关于开展检查' } })), '关于开展检查');
  assert.equal(previewOf(one({ type: 'link', meta: {} })), '[链接]');
  assert.equal(previewOf(one({ type: 'card', meta: { app: '文档', title: '有人在文档里@我' } })), '文档：有人在文档里@我');
  assert.equal(previewOf(one({ type: 'card', meta: {} })), '[卡片]');
  assert.equal(previewOf(one({ type: 'voice', text: '明天九点开会' })), '明天九点开会');
  assert.equal(previewOf(one({ type: 'voice' })), '[语音]');
  assert.equal(previewOf(one({ type: 'video' })), '[视频]');
  assert.equal(previewOf(one({ type: 'emoji', meta: { desc: '微笑' } })), '[表情] 微笑');
  assert.equal(previewOf(one({ type: 'emoji' })), '[表情]');
  assert.equal(previewOf(one({ type: 'revoked', text: '[已撤回消息]' })), '[已撤回消息]');
  assert.equal(previewOf(one({ type: 'revoked', text: '原文不该出现' })), '[已撤回消息]');
  assert.equal(previewOf(one({ type: 'forward' })), '[转发]');
  assert.equal(previewOf(one({ type: 'forward', text: '[合并转发: 林远]\n林远: [文件: 手册.docx]\n林远: [文件: 表.xlsx]' })), '[合并转发: 林远]');
  assert.equal(previewOf(one({ type: 'meeting' })), '[会议]');
  assert.equal(previewOf(one({ type: 'system', text: '张三加入了群聊' })), '张三加入了群聊');
  assert.equal(previewOf(one({ type: 'somethingnew', text: 'x' })), 'x');
  assert.equal(previewOf(one({ type: 'somethingnew' })), '[somethingnew]');
  assert.equal(previewOf(one({ type: '' })), '（没有文字）');
});

test('a conversation line says who sent it in a group, and nobody in a single chat', () => {
  const last = { id: 1, type: 'text', text: '报表在这里', senderName: '张三', sentAt: 1, isSelf: 0, isRevoked: 0 };
  assert.equal(lineOf({ type: 'group', lastMessage: last }), '张三：报表在这里');
  assert.equal(lineOf({ type: 'group', lastMessage: { ...last, isSelf: 1 } }), '我：报表在这里');
  assert.equal(lineOf({ type: 'group', lastMessage: { ...last, senderName: '' } }), '报表在这里');
  assert.equal(lineOf({ type: 'group', lastMessage: { ...last, isRevoked: 1, text: '[已撤回消息]' } }), '张三：[已撤回消息]');
  assert.equal(lineOf({ type: 'single', lastMessage: last }), '报表在这里');
  assert.equal(lineOf({ type: 'app', lastMessage: last }), '报表在这里');
  // A mixed message of attachments and no words: the list is told none of its attachments, so the group's row has no line but who sent it is not said alone.
  assert.equal(lineOf({ type: 'group', lastMessage: { ...last, type: 'mixed', text: '' } }), '');
  // One that names a file: the file is the line.
  assert.equal(lineOf({ type: 'group', lastMessage: { ...last, type: 'mixed', text: '', filename: '表.xlsx' } }), '张三：[文件] 表.xlsx');
  assert.equal(lineOf({ type: 'single', lastMessage: null }), '');
  // The last message is a file: the line names it.
  assert.equal(lineOf({ type: 'group', lastMessage: { ...last, type: 'file', text: '[文件: 报表.xlsx]', filename: '报表.xlsx' } }), '张三：[文件] 报表.xlsx');
  assert.equal(lineOf({ type: 'single', lastMessage: { ...last, type: 'file', text: '', filename: '' } }), '[文件]', 'a file whose name is not known is still a file');
  // The last message has no words: the line says so.
  assert.equal(lineOf({ type: 'group', lastMessage: { ...last, text: '' } }), '张三：（没有文字）');
  assert.equal(lineOf({ type: 'single', lastMessage: { ...last, text: '  ' } }), '（没有文字）');
});
test('a picture, a file or a film shows its words when it carries nothing; a sticker never does', () => {
  assert.equal(wordsShown(one({ type: 'image', attachments: [{ kind: 'image' }] })), false);
  assert.equal(wordsShown(one({ type: 'image' })), true);
  assert.equal(wordsShown(one({ type: 'file', attachments: [{ kind: 'file' }] })), false);
  assert.equal(wordsShown(one({ type: 'file' })), true);
  assert.equal(wordsShown(one({ type: 'video', attachments: [{ kind: 'video' }] })), false);
  assert.equal(wordsShown(one({ type: 'video' })), true);
  assert.equal(wordsShown(one({ type: 'emoji', attachments: [{ kind: 'image' }] })), false);
  assert.equal(wordsShown(one({ type: 'emoji' })), false);
  assert.equal(wordsShown(one({ type: 'text' })), true);
});

test('a file of which nothing is on this computer is named in a line by its name', () => {
  assert.equal(previewOf(one({ type: 'file', meta: { filename: '安全生产报表.xlsx' } })), '[文件] 安全生产报表.xlsx');
  assert.equal(previewOf(one({ type: 'file' })), '[文件]');
  // A name that is nothing is no name.
  assert.equal(previewOf(one({ type: 'file', meta: { filename: '' } })), '[文件]');
  // Nothing else names such a file (no chips stand under its row), so the line names it wherever chips would spare it the names of files that are on this computer.
  assert.equal(previewOf(one({ type: 'file', meta: { filename: '安全生产报表.xlsx' } }), { fileNames: false }), '[文件] 安全生产报表.xlsx');
});

test('the words a body shows: its own; or what it is when it carries nothing; or that it has none at all', () => {
  assert.deepEqual(bodyWords(one({ type: 'text', text: '你好\n再见' })), { words: '你好\n再见', standsIn: false });
  // A message of which the archive kept no words says so, in the place of its words: never an empty bubble.
  assert.deepEqual(bodyWords(one({ type: 'text' })), { words: '（没有文字）', standsIn: true });
  assert.deepEqual(bodyWords(one({ type: 'text', text: '  \n ' })), { words: '（没有文字）', standsIn: true });
  assert.deepEqual(bodyWords(one({ type: 'other' })), { words: '（没有文字）', standsIn: true });
  // What carries nothing says what it is: a picture, a file that names itself, a film.
  assert.deepEqual(bodyWords(one({ type: 'image' })), { words: '[图片]', standsIn: true });
  assert.deepEqual(bodyWords(one({ type: 'video' })), { words: '[视频]', standsIn: true });
  assert.deepEqual(bodyWords(one({ type: 'file', meta: { filename: '报表.xlsx' } })), { words: '[文件] 报表.xlsx', standsIn: true });
  // Carrying something, its words are left out: what it carries is shown.
  assert.deepEqual(bodyWords(one({ type: 'image', attachments: [{ kind: 'image' }] })), { words: '', standsIn: false });
  assert.deepEqual(bodyWords(one({ type: 'file', attachments: [{ kind: 'file' }], meta: { filename: '报表.xlsx' } })), { words: '', standsIn: false });
  // A voice message and a sticker have lines of their own in the body; a link, a card or a meeting a block.
  assert.deepEqual(bodyWords(one({ type: 'voice' })), { words: '', standsIn: false });
  assert.deepEqual(bodyWords(one({ type: 'emoji' })), { words: '', standsIn: false });
  assert.deepEqual(bodyWords(one({ type: 'card', meta: { title: '会议' } })), { words: '', standsIn: false });
  // A voice message that was transcribed is its words.
  assert.deepEqual(bodyWords(one({ type: 'voice', text: '安全第一' })), { words: '安全第一', standsIn: false });
});
