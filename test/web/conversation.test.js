import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachmentAction,
  attachmentRows,
  bodyOf,
  capMessages,
  cutOnPhone,
  groupMessages,
  keyOf,
  linkOf,
  markReadNow,
  mergeMessages,
  MOST_ON_PAGE,
  placeAfterPage,
  shownSize,
  wasAtBottom,
} from '../../web/src/lib/messages.ts';

const message = (id, day, hour) => ({ id, sentAt: new Date(2026, 11, day, hour, 0).getTime(), text: `m${id}` });
const NOW = new Date(2026, 11, 4, 23, 5).getTime();
const ids = (items) => items.map((one) => one.id);

test('messages fall into days, from old to new, and the mark of what was not read sits before the first new one', () => {
  const days = groupMessages([message(3, 3, 18), message(1, 4, 9), message(2, 4, 10)], { firstNew: { id: 2, sentAt: 0 }, now: NOW });
  assert.deepEqual(
    days.map((day) => [day.key, day.label, day.rows.map((row) => (row.kind === 'message' ? row.message.id : 'new'))]),
    [
      ['2026-12-03', '昨天', [3]],
      ['2026-12-04', '今天', [1, 'new', 2]],
    ],
  );
  // Newer than anything on the page: the mark is at the end. Older than anything: there is none.
  assert.equal(groupMessages([message(1, 4, 9)], { firstNew: { id: 99 }, now: NOW })[0].rows.at(-1).kind, 'first-new');
  assert.equal(groupMessages([message(1, 4, 9)], { firstNew: { id: 0 }, now: NOW })[0].rows.some((row) => row.kind === 'first-new'), false);
  // Nothing read yet: the mark is before the first message.
  assert.equal(groupMessages([message(1, 4, 9)], { firstNew: { id: 1 }, now: NOW })[0].rows[0].kind, 'first-new');
  // Nothing on the page: no day.
  assert.deepEqual(groupMessages([], { firstNew: { id: 1 }, now: NOW }), []);
  assert.deepEqual(groupMessages([message(1, 4, 9)], { firstNew: null, now: NOW })[0].rows.map((row) => row.kind), ['message']);
});

test('only the newest five hundred stay on the page', () => {
  const items = Array.from({ length: 600 }, (_, i) => message(i + 1, 4, 9));
  const kept = capMessages(items);
  assert.deepEqual([kept.items.length, kept.items[0].id, kept.dropped], [500, 101, 100]);
  assert.equal(MOST_ON_PAGE, 500);
  assert.equal(capMessages([message(1, 4, 9)]).dropped, 0);
});

test('a page of older messages goes above, one of newer below, and neither brings a message twice', () => {
  const none = { before: null, after: null };
  const first = mergeMessages({ items: [], more: none }, { items: [message(3, 4, 9), message(4, 4, 10)], more: { before: 'a', after: null } }, 'first');
  assert.deepEqual([ids(first.items), first.dropped], [[3, 4], 0]);
  const older = mergeMessages({ items: first.items, more: none }, { items: [message(1, 4, 8), message(2, 4, 8), message(3, 4, 9)], more: none }, 'older', 4);
  assert.deepEqual([ids(older.items), older.dropped], [[1, 2, 3, 4], 0]);
  const newer = mergeMessages({ items: older.items, more: none }, { items: [message(4, 4, 10), message(5, 4, 11)], more: none }, 'newer', 4);
  assert.deepEqual([ids(newer.items), newer.dropped], [[2, 3, 4, 5], 1]);
  // An older page that is longer than the page may hold leaves the newest of it and says how many went.
  const long = mergeMessages({ items: [], more: none }, { items: Array.from({ length: 7 }, (_, i) => message(i + 1, 4, 9)), more: none }, 'older', 3);
  assert.deepEqual([ids(long.items), long.dropped], [[5, 6, 7], 4]);
  // The first page again is that page, whole: what was on screen before is not left out of it.
  const again = mergeMessages({ items: [message(2, 4, 8), message(3, 4, 9)], more: none }, { items: [message(3, 4, 9), message(4, 4, 10)], more: { before: '1.3', after: null } }, 'first');
  assert.deepEqual([ids(again.items), again.more, again.dropped], [[3, 4], { before: '1.3', after: null }, 0]);
});

test('where the pages before and after begin comes from the page that says it: a newer page says nothing of the one before, an older page nothing of the one after', () => {
  const was = { items: [message(3, 4, 9), message(4, 4, 10)], more: { before: '1.3', after: null } };
  const newer = mergeMessages(was, { items: [message(5, 4, 11)], more: { before: null, after: '1.5' } }, 'newer');
  assert.deepEqual([ids(newer.items), newer.more], [[3, 4, 5], { before: '1.3', after: '1.5' }]);
  const older = mergeMessages({ items: newer.items, more: { before: '1.3', after: '1.5' } }, { items: [message(2, 4, 8)], more: { before: null, after: null } }, 'older');
  assert.deepEqual([ids(older.items), older.more], [[2, 3, 4, 5], { before: null, after: '1.5' }]);
  // Asked for around a message: both sides are said.
  const middle = mergeMessages({ items: [], more: { before: null, after: null } }, { items: [message(1, 4, 9)], more: { before: '0.0', after: '1.2' } }, 'first');
  assert.deepEqual(middle.more, { before: '0.0', after: '1.2' });
});

test('a message is known to the pages by its time and its number', () => {
  const one = message(7, 4, 9);
  assert.equal(keyOf(one), `${one.sentAt}.7`);
});

test('after a page came the view is at the bottom when it stood there to follow what came in and still does; otherwise it stays with the row under the eye', () => {
  const was = { follow: true, side: 'below', height: 1000, scrollTop: 300, eye: { id: '7', from: 76 } };
  const now = (where) => ({ clientHeight: 568, ...where });
  // Following, and still at the bottom when the page came: to the bottom of what there is now.
  assert.equal(placeAfterPage(was, now({ eye: 4345, scrollHeight: 1400, scrollTop: 300, atBottom: true })), 1400);
  // Meant to follow, but the owner had moved up from the bottom meanwhile: the page stays with the row under the eye, like any other, and that move stays made.
  assert.equal(placeAfterPage(was, now({ eye: 4345, scrollHeight: 1400, scrollTop: 200, atBottom: false })), 200 + 4345 - 76 - 100);
  const above = { ...was, follow: false, side: 'above' };
  // Above: the row under the eye stays under it, wherever the page put it; what was scrolled meanwhile stays scrolled (the row is that much further up).
  assert.equal(placeAfterPage(above, now({ eye: 4345, scrollHeight: 1600, scrollTop: 300, atBottom: false })), 300 + 4345 - 76);
  assert.equal(placeAfterPage(above, now({ eye: 4645, scrollHeight: 1900, scrollTop: 600, atBottom: false })), 600 + 4645 - 76 + 300);
  // It follows that row, not the height of the page: something that grew below it (a picture that finished loading) moves nothing.
  assert.equal(placeAfterPage(above, now({ eye: 4345, scrollHeight: 1900, scrollTop: 300, atBottom: false })), 300 + 4345 - 76);
  // Below: what came is under the fold, to be read by scrolling down, and the row under the eye does not move.
  const below = { ...was, follow: false, side: 'below' };
  assert.equal(placeAfterPage(below, now({ eye: 76, scrollHeight: 1600, scrollTop: 300, atBottom: false })), 300);
  // Unless something else moved it (rows that left the top of a full page, or a picture that finished loading above): it is brought back.
  assert.equal(placeAfterPage(below, now({ eye: -24, scrollHeight: 1600, scrollTop: 300, atBottom: false })), 200);
  assert.equal(placeAfterPage(below, now({ eye: 176, scrollHeight: 1600, scrollTop: 300, atBottom: false })), 400);
  // The box stood at its very bottom, and rows left its top, so the browser pulled it back to the new bottom: that is not the owner's scrolling, and the row is kept where it was.
  const stood = { ...below, scrollTop: 59352, eye: { id: '7', from: -56 } };
  const kept = placeAfterPage(stood, now({ eye: -8344, scrollHeight: 59065, scrollTop: 58497, atBottom: true }));
  assert.equal(kept, 58497 + (-8344 + 56));
  assert.equal(kept, 58497 - 8344 + 56);
  // With no row under the eye to hold on to, or when the row it held is gone from the page: what was added above is how far the page moves down, and a page from below moves nothing.
  assert.equal(placeAfterPage({ ...above, eye: null }, now({ eye: null, scrollHeight: 1600, scrollTop: 300, atBottom: false })), 300 + 600);
  assert.equal(placeAfterPage(above, now({ eye: null, scrollHeight: 1600, scrollTop: 300, atBottom: false })), 900);
  assert.equal(placeAfterPage({ ...below, eye: null }, now({ eye: null, scrollHeight: 1600, scrollTop: 300, atBottom: false })), 300);
});

test('the words of a message as its body shows them keep its paragraphs, and leave out only the lines that name an attachment and the font tags of bots', () => {
  assert.equal(bodyOf({ type: 'text', text: '第一段\n\n第二段\n  缩进的一行' }), '第一段\n\n第二段\n  缩进的一行');
  assert.equal(bodyOf({ type: 'mixed', text: '[图片: 截图.png]\n各位 下周三的例会改到二楼，请按时到\n[文件: a.pdf]' }), '各位 下周三的例会改到二楼，请按时到');
  // Only a mixed message has those lines: a text that names a file in passing is a paragraph.
  assert.equal(bodyOf({ type: 'text', text: '[文件: a.pdf]' }), '[文件: a.pdf]');
  assert.equal(bodyOf({ type: 'other', text: "**[<font color='orange'>新提醒</font>][<font color='blue'>合并通知</font>]** \n合并条数：5\n<font color='red'></font>" }), '**[新提醒][合并通知]** \n合并条数：5');
  // A paragraph is left as it is, with its window's line ends as one.
  assert.equal(bodyOf({ type: 'text', text: 'a\r\nb' }), 'a\nb');
  assert.equal(bodyOf({ type: 'text', text: '' }), '');
});

test('the box a picture is shown in keeps its shape, inside the box the page gives it; unknown sizes are left to the picture itself', () => {
  assert.deepEqual(shownSize(1600, 1024), { width: 288, height: 184 });
  assert.deepEqual(shownSize(735, 714), { width: 288, height: 280 });
  assert.deepEqual(shownSize(270, 480), { width: 180, height: 320 });
  // A small picture is not blown up.
  assert.deepEqual(shownSize(100, 50), { width: 100, height: 50 });
  assert.equal(shownSize(0, 0), null);
  assert.equal(shownSize(300, 0), null);
  assert.equal(shownSize(-5, 10), null);
});

test('a link, a card or a meeting is shown by where it leads, what it is called and what it says of itself', () => {
  // A link the archive took apart.
  assert.deepEqual(linkOf({ type: 'link', text: '月度物资领用 | [表格] | https://doc.weixin.qq.com/sheet/x', meta: { title: '月度物资领用', desc: '[表格]', url: 'https://doc.weixin.qq.com/sheet/x' } }), {
    url: 'https://doc.weixin.qq.com/sheet/x',
    title: '月度物资领用',
    desc: '[表格]',
  });
  // A card whose description is only its address, or says again its title, says nothing more.
  assert.deepEqual(linkOf({ type: 'card', text: '提醒 | https://wwcdn.weixin.qq.com/x.bin', meta: { title: '提醒', desc: 'https://wwcdn.weixin.qq.com/x.bin' } }), {
    url: 'https://wwcdn.weixin.qq.com/x.bin',
    title: '提醒',
    desc: '',
  });
  assert.equal(linkOf({ type: 'card', text: '', meta: { title: '提醒', desc: '提醒' } }).desc, '');
  // A meeting: its address is in its text, and its name is the last thing it says.
  assert.deepEqual(linkOf({ type: 'meeting', text: '[会议] https://work.weixin.qq.com/webapp/ti/2r | 某某 | https://wework.qpic.cn/a/0 | 某某的语音通话', meta: {} }), {
    url: 'https://work.weixin.qq.com/webapp/ti/2r',
    title: '某某的语音通话',
    desc: '',
  });
  // Only an address a browser may follow is a link.
  assert.deepEqual(linkOf({ type: 'link', text: 'javascript:alert(1)', meta: { url: 'javascript:alert(1)', title: '名字' } }), { url: null, title: '名字', desc: '' });
  assert.deepEqual(linkOf({ type: 'card', text: '', meta: {} }), { url: null, title: '', desc: '' });
  // What the text says is taken without the addresses in it: the last thing said is the name, not an address after it.
  assert.deepEqual(linkOf({ type: 'link', text: '名单在这里 https://x.example/a | 请查收 | https://x.example/a', meta: {} }), { url: 'https://x.example/a', title: '请查收', desc: '' });
  // The address the archive took leads; one in the text is only stood in for it.
  assert.deepEqual(linkOf({ type: 'card', text: '看这里 https://x.example/old', meta: { url: 'https://y.example/new', title: '提醒' } }), { url: 'https://y.example/new', title: '提醒', desc: '' });
});

test('what may be done with an attachment follows its kind, its name and whether the file is there', () => {
  const a = (fields) => ({ id: 1, kind: 'file', filename: 'x', ext: '', size: 1, width: 0, height: 0, hasFile: true, ...fields });
  assert.deepEqual(
    [['image', 'png'], ['image', 'webp'], ['video', 'mp4'], ['file', 'pdf'], ['file', 'txt'], ['file', 'xlsx'], ['file', ''], ['file', 'PDF'], ['file', 'mp3'], ['file', 'exe'], ['image', 'svg']].map(([kind, ext]) =>
      attachmentAction(a({ kind, ext })),
    ),
    ['image', 'image', 'video', 'open', 'open', 'download', 'download', 'open', 'open', 'download', 'download'],
  );
  assert.equal(attachmentAction(a({ ext: 'pdf', hasFile: false })), 'none');
  assert.equal(attachmentAction(a({ kind: 'image', ext: 'png', hasFile: false })), 'none');
  // It is what the archive says the attachment is, together with its name: a file named like a picture is still a file.
  assert.equal(attachmentAction(a({ kind: 'file', ext: 'png' })), 'download');
  assert.equal(attachmentAction(a({ kind: 'file', ext: 'mp4' })), 'download');
});

test('a conversation is taken as read only while the page is in front, and on new messages only from the bottom', () => {
  assert.equal(markReadNow('open', { visible: true, nearBottom: true }), true);
  assert.equal(markReadNow('open', { visible: false, nearBottom: true }), false);
  assert.equal(markReadNow('arrived', { visible: true, nearBottom: true }), true);
  assert.equal(markReadNow('arrived', { visible: true, nearBottom: false }), false);
  assert.equal(markReadNow('arrived', { visible: false, nearBottom: true }), false);
  assert.equal(markReadNow('shown', { visible: true, nearBottom: true }), true);
  assert.equal(markReadNow('shown', { visible: true, nearBottom: false }), false);
});

test('the owner was at the bottom as a page came when the bottom is no further than what that page added under their feet', () => {
  // Reading at the bottom of a page 4276 tall, 568 seen, scrolled to 3708; a page 58 tall comes from below.
  const was = { follow: true, side: 'below', height: 4276, scrollTop: 3708, eye: null };
  const now = (scrollHeight, scrollTop) => ({ eye: null, scrollHeight, scrollTop, clientHeight: 568, atBottom: false });
  assert.equal(wasAtBottom(was, now(4334, 3708), 40), true);
  // Nothing came: the bottom as it is.
  assert.equal(wasAtBottom(was, now(4276, 3680), 40), true);
  assert.equal(wasAtBottom(was, now(4276, 3600), 40), false);
  // The owner moved up by more than a hair while the page was on its way.
  assert.equal(wasAtBottom(was, now(4334, 3600), 40), false);
  // A page from above adds nothing under the feet: the bottom as it is now.
  const above = { follow: false, side: 'above', height: 4276, scrollTop: 3708, eye: { id: '9', from: 400 } };
  assert.equal(wasAtBottom(above, now(5000, 4432), 40), true);
  assert.equal(wasAtBottom(above, now(5000, 4300), 40), false);
});

test('a message is cut on a phone from four hundred characters, its own and those of the message it quotes, unless what it carries is shown instead', () => {
  const one = (length, rest = {}) => ({ type: 'text', text: 'x'.repeat(length), quote: null, ...rest });
  assert.equal(cutOnPhone(one(400)), false);
  assert.equal(cutOnPhone(one(401)), true);
  // Measured as it is: the end of a line at its end is a character (a pasted paragraph of four hundred with its line's end is four hundred and one).
  assert.equal(cutOnPhone(one(0, { text: `${'x'.repeat(400)}\n` })), true);
  // The words of the message it quotes count with its own.
  assert.equal(cutOnPhone(one(300, { quote: { text: 'y'.repeat(100) } })), false);
  assert.equal(cutOnPhone(one(300, { quote: { text: 'y'.repeat(101) } })), true);
  // Kinds whose text is only a name for what they carry, and kinds shown as a block that leads somewhere: never cut, however long.
  for (const type of ['image', 'file', 'video', 'emoji', 'link', 'card', 'meeting']) assert.equal(cutOnPhone(one(500, { type })), false, type);
  // Any other kind with words is cut as a text is.
  assert.equal(cutOnPhone(one(500, { type: 'recalled' })), true);
});

test('the files of a page of messages stand one under another, newest message first, each with the message it is of', () => {
  const message = (id, attachments) => ({ id, attachments });
  const page = [
    { message: message(3, [{ id: 31 }, { id: 32 }]), conversation: { id: 9 } },
    { message: message(2, []), conversation: { id: 9 } },
    { message: message(1, [{ id: 11 }]), conversation: { id: 9 } },
  ];
  assert.deepEqual(
    attachmentRows(page).map((one) => [one.message.id, one.attachment.id]),
    [[3, 31], [3, 32], [1, 11]],
  );
  assert.deepEqual(attachmentRows([]), []);
});
