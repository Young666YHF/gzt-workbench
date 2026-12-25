import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pagerReducer } from '../../web/src/lib/pager.ts';
import { cameToTheMail, mailboxOfHash, mailboxPath, mailLead, mailParties, mailReading, mailSrc, mailWithoutWords, mailWords, outsideOf, readInList, readMailAgain, strongerOf } from '../../web/src/lib/mailbox.ts';

// How the list of mail and one mail are asked for and spoken of. What stands on the page is read from the page's
// own source: nothing here opens a browser.

/** The source of a page, as the build reads it. */
const page = (file) => readFileSync(new URL(`../../web/src/${file}`, import.meta.url), 'utf8');

test('the address of a page of the list of mail carries only what the address takes', () => {
  assert.equal(mailboxPath({}), '/api/mail');
  assert.equal(mailboxPath({ unread: true, starred: false, with: 'attach', since: 1700000000000 }, { limit: 50, cursor: '1700000000000.7' }), '/api/mail?unread=1&with=attach&since=1700000000000&limit=50&cursor=1700000000000.7');
  // A flag that is not on, a word that is not one of the list, a moment that is not one, and an empty cursor: nothing is sent for them.
  assert.equal(mailboxPath({ unread: '1', starred: '1', with: 'image', since: -1, until: 1.5 }, { cursor: '' }), '/api/mail');
  assert.equal(mailboxPath({ starred: true, until: 1700000009000 }, { limit: 0 }), '/api/mail?starred=1&until=1700000009000');
});

test('what the list of mail was last asked for is read from its bookmark, and nothing else is', () => {
  assert.deepEqual(mailboxOfHash({ unread: '1', starred: '0', attach: '1', view: 'mail' }), { unread: true, with: 'attach' });
  // The name the list's own address takes is not the name the page keeps.
  assert.deepEqual(mailboxOfHash({ starred: '1', with: 'attach' }), { starred: true });
  assert.deepEqual(mailboxOfHash({}), {});
});

test('who a mail is between, as the list writes it: who sent it, and who it was sent to', () => {
  const sender = { id: 3, name: '张三', isSelf: 0 };
  assert.deepEqual(mailParties({ isSelf: 0, sender, to: [{ name: '', address: 'owner@example.com' }], cc: [] }), { from: '张三', to: '发给 owner' });
  // A few are named, then how many; those copied are counted.
  assert.deepEqual(
    mailParties({ isSelf: 0, sender, to: [{ name: '李四', address: 'l@example.com' }, { name: '王五', address: 'w@example.com' }, { name: '', address: 'z@example.com' }, { name: '', address: 'v@example.com' }], cc: [{ name: '', address: 'c@example.com' }, { name: '', address: 'd@example.com' }] }),
    { from: '张三', to: '发给 李四、王五、z 等 4 人，抄送 2 人' },
  );
  assert.deepEqual(mailParties({ isSelf: 0, sender, to: [{ name: '', address: '' }, { name: '赵六', address: 'z6@example.com' }], cc: [] }), { from: '张三', to: '发给 赵六' }, 'an address that is nothing is nobody');
  // The owner's own mail: "我" sent it.
  assert.deepEqual(mailParties({ isSelf: 1, sender: { id: 1, name: '', isSelf: 1 }, to: [{ name: '李四', address: 'l@example.com' }], cc: [] }), { from: '我', to: '发给 李四' });
  // Nothing the workbench knows of.
  assert.deepEqual(mailParties({ isSelf: 0, sender: { id: null, name: '', isSelf: 0 }, to: [], cc: [] }), { from: '（没有名字）', to: '' });
  assert.deepEqual(mailParties({ isSelf: 0, sender, to: [], cc: [{ name: '', address: 'c@example.com' }] }), { from: '张三', to: '抄送 1 人' });
});

test('the words of a mail are what it says; a mail that says nothing has none, its subject standing where they would', () => {
  assert.equal(mailWords({ text: '请于明天17:00前提交。', meta: { subject: '安全报表' } }), '请于明天17:00前提交。');
  assert.equal(mailWords({ text: '安全报表', meta: { subject: '安全报表' } }), '');
  assert.equal(mailWords({ text: '安全报表' }), '安全报表', 'without a subject to compare, the words are the words');
  assert.equal(mailWords({ text: '', meta: { subject: '' } }), '');
});

test('how one mail can be read: by its words, always; by its page only when it has one; its outside pictures only when asked for', () => {
  assert.deepEqual(mailReading({ type: 'text' }), { page: false, outside: 0 });
  assert.deepEqual(mailReading({ type: 'rich', meta: { externalImages: ['https://images.example/a.png', 'https://images.example/b.png'] } }), { page: true, outside: 2 });
  assert.equal(outsideOf({ meta: { externalImages: 'https://images.example/a.png' } }), 0, 'what is not a list is nothing');
  assert.equal(outsideOf({}), 0);
  assert.equal(mailSrc(12, false), '/api/mail/12/html');
  assert.equal(mailSrc(12, true), '/api/mail/12/html?external=1');
});

test('the page of a mail is sandboxed by the frame that shows it, with no origin of its own, and is not asked for until the owner switches to it', () => {
  const body = page('pages/conversation/MailBody.tsx');
  // The frame itself says what the document may do, as the answer does: no "allow-same-origin" in what it is told, whatever else.
  assert.match(body, /sandbox="allow-popups allow-popups-to-escape-sandbox"/);
  assert.equal(/sandbox="[^"]*allow-same-origin/.test(body), false);
  // Its address is made in one place, with the outside pictures only for an asking.
  assert.match(body, /src=\{mailSrc\(message\.id, outside\)\}/);
  assert.equal(/external=1/.test(body), false, 'and the asking is written in one place only (see mailSrc)');
  // It begins with the words; the page is put in their place only once the owner asks for it.
  assert.match(body, /\{shown \? \(/);
  assert.match(body, /\{words === '' \? '（无正文）' : words\}/);
  // The way to the page is offered only for a mail that has one; the way to its outside pictures only once that page is shown, and only for a mail that has some.
  assert.match(body, /\{reading\.page && \(/);
  assert.match(body, /\{shown && reading\.outside > 0 && \(/);
  assert.match(body, /outside \? '不显示外部图片' : `显示外部图片（\$\{reading\.outside\}）`/);
  // No word of a script: the frame is a document of the workbench's own making.
  assert.equal(body.includes('<script'), false);
  // It takes the width it is given and scrolls inside: the page never runs sideways on a phone.
  assert.match(body, /const FRAME = 'mt-1 block h-\[28rem\] w-full max-w-full rounded-card border border-border bg-raised'/);
});

test('a mail in a conversation is shown as the page shows mail: its subject, its words or its page, and the files that are not in its page', () => {
  const row = page('pages/conversation/MessageRow.tsx');
  assert.match(row, /const mail = message\.channel === 'mail'/);
  assert.match(row, /\{mail && <MailSubject message=\{message\} \/>}/);
  // The words of the page itself are not put there for a mail: the mail's own way of being read stands in their place.
  assert.match(row, /\{shown && words !== '' && !mail && <p/);
  // How the page is shown or hidden is the row's own (there is a test of it below).
  assert.match(row, /\{mail && shown && \(\s*<MailBody\s+message=\{message\}\s+reading=\{reading\}\s+shown=\{pageShown\}\s+outside=\{outside\}\s+clipped=\{clipped\}\s+onShow=/);
  assert.match(row, /onOutside=\{setOutside\}\s*\/>\s*\)\}/);
  // What is shown is kept here, once: the words or the page, the outside pictures or not.
  // What may be shown is read from the mail itself: whether it has a page, and how many outside pictures that page holds.
  assert.match(row, /const reading = mailReading\(message\);/);
  assert.match(row, /const \[pageShown, setPageShown\] = useState\(false\)/);
  assert.match(row, /const \[outside, setOutside\] = useState\(false\)/);
  // A picture that stands in the mail's page is shown beside the words, and not again beside the page.
  assert.match(row, /const inPage = new Set\(pageShown \? message\.attachments\.filter\(\(one\) => one\.inline === 1\) : \[\]\)/);
  assert.equal((row.match(/!inPage\.has\(one\)/g) ?? []).length, 2, 'neither as a picture nor as a file');
  // Nothing of the mail's page is put into the page's own document.
  assert.equal(row.includes('html_sanitized'), false);
  assert.equal(row.includes('external=1'), false);
});

test('the list of mail stands in the "邮件" view of the inbox, with the filters of its own and the count of the unread', () => {
  const inbox = page('pages/InboxPage.tsx');
  assert.match(inbox, /<MailList list=\{mailbox\} unread=\{unread\} \/>/);
  // And the end of the day the address names (2026-12-22): without it the list of one day would run on past that day.
  assert.match(inbox, /usePager<MailLine, MailboxPage>\(mailboxPath\(\{ \.\.\.mailboxOfHash\(hash\), since, until \}\), \(one\) => String\(one\.id\), 50, \(page\) => setUnread\(page\.unread\)\)/);
  assert.equal(inbox.includes('集团邮箱还没有接入'), false, 'the sentence of what was not connected is gone');
  // Its filters: the unread, the starred, those with an attachment (each written with its name, to be found again), and how far back.
  assert.match(inbox, /const MAIL_CHIPS: \{ key: 'unread' \| 'starred' \| 'attach'; label: string \}\[\] = \[\s*\{ key: 'unread', label: '未读' \},\s*\{ key: 'starred', label: '标星' \},\s*\{ key: 'attach', label: '带附件' \},\s*\]/);
  assert.match(inbox, /<span key=\{one\.key\} data-mail-filter=\{one\.key\}>/);
  assert.equal(inbox.includes('data-mail-filter="time"'), true);
  // And no channel: the view is of mail alone.
  assert.match(inbox, /\{view !== 'mail' && \(\s*<div role="group" aria-label="渠道"/);
  // New mail is told of as it is for the other lists.
  assert.match(inbox, /view === 'mail' \? mailbox\.reload : conversations\.reload/);
  // The third channel stands with the other two wherever a channel may be chosen.
  assert.match(inbox, /\{SYNCED\.map\(\(one\) => \(/);
  const search = page('pages/SearchPage.tsx');
  assert.match(search, /\.\.\.SYNCED\.map\(\(one\) => \(\{ value: one\.id, label: one\.name \}\)\)/);
});

test('a line of the list of mail shows the subject, who it is between, when, and the beginning of what it says; an unread one is marked, and one without words says so', () => {
  const list = page('pages/inbox/MailList.tsx');
  assert.match(list, /line\.subject === '' \? '（没有主题）' : line\.subject/);
  assert.match(list, /const \{ from, to \} = mailParties\(line\)/);
  assert.match(list, /line\.unread === 1/);
  // The beginning, or that there is nothing; and what it carries.
  assert.match(list, /line\.preview === '' \? '（无正文）' : line\.preview/);
  assert.match(list, /\{line\.attachments > 0 && \(/);
  assert.match(list, /附件 \{line\.attachments\} 个/);
  // An unread mail is marked, and the mark is said in words to whoever cannot see it.
  assert.match(list, /\{unread && \(/);
  assert.match(list, /<span className="sr-only">未读<\/span>/);
  assert.match(list, /unread \? 'font-medium text-ink' : ''/);
  // How many are unread is said above the list, when there are any.
  assert.match(list, /\{unread !== null && unread > 0 && <p/);
  // It leads to the conversation, opened around this mail, and keeps the list's filters in the address for the way back.
  assert.match(list, /to=\{`\/c\/\$\{line\.conversationId\}\$\{toHash\(\{ \.\.\.readHash\(hash\), view: 'mail', around: line\.id \}\)\}`\}/);
  // No body is put on a line: the page asks the list for none.
  assert.equal(/line\.text/.test(list), false);
});

test('a line of another list (the stream of everything, a search) leads with a mail as the list of mail does: its subject, then the first paragraphs of what it says', () => {
  assert.deepEqual(mailLead({ text: '第一段\n\n  第二段  \n第三段\n第四段', meta: { subject: '会议纪要' } }), { subject: '会议纪要', said: '第一段\n第二段\n第三段' });
  assert.deepEqual(mailLead({ text: '会议纪要', meta: { subject: '会议纪要' } }), { subject: '会议纪要', said: '' });
  assert.deepEqual(mailLead({ text: '\n\n' }), { subject: '', said: '' });
  const feed = page('pages/inbox/FeedList.tsx');
  assert.match(feed, /const mail = message\.channel === 'mail' \? mailLead\(message\) : null/);
  assert.match(feed, /\{mail && <span className="block text-sm font-medium leading-5 break-words">\{mail\.subject === '' \? '（没有主题）' : mail\.subject\}<\/span>\}/);
  // What it says, under the subject, cut to a few lines; never more than that line needs.
  assert.match(feed, /mail === null \? previewOf\(message, \{ paragraphs: 3, fileNames: false \}\) : mail\.said === '' \? '（无正文）' : mail\.said/);
  // The conversation of a mail is with its sender, whose name is already on the line: it is not written a second time.
  assert.match(feed, /\{!sameSpeaker && !mail && where && conversation\.type !== 'single' &&/);
});

test('nothing the mail pages add asks for a width a phone has no room for', () => {
  // A fixed width (other than none), or a line that may not break, is what runs a page sideways: neither is written in the mail's own pages.
  for (const file of ['pages/inbox/MailList.tsx', 'pages/conversation/MailBody.tsx']) {
    const source = page(file);
    assert.equal(/(?:^|[\s"'`])(?:w|min-w)-\[(?!0(?![\d.]))/.test(source), false, file);
    assert.equal(source.includes('whitespace-nowrap'), false, file);
  }
  // The frame takes the width it is given and no more; the words break where they must.
  const body = page('pages/conversation/MailBody.tsx');
  assert.match(body, /const FRAME = 'mt-1 block h-\[28rem\] w-full max-w-full /);
  assert.match(body, /const WORDS = 'text-sm leading-6 break-words whitespace-pre-wrap'/);
  // On a line of the list the column of words gives way (min-w-0), and every long piece in it is cut rather than widened.
  const list = page('pages/inbox/MailList.tsx');
  assert.match(list, /<span className="min-w-0 flex-1">/);
  assert.match(list, /max-w-\[42%\] truncate text-sm/);
  // Who it was sent to, and the subject.
  assert.equal((list.match(/min-w-0 truncate text-xs text-muted/g) ?? []).length, 1);
  assert.match(list, /<span className="min-w-0 truncate">\{line\.subject === '' \? '（没有主题）' : line\.subject\}<\/span>/);
  assert.match(list, /mt-0\.5 line-clamp-2 text-sm leading-5 break-words text-muted/);
});

test('the words of a mail are known to be none when its text is only its subject: a page then knows to read it again when told of new mail', () => {
  assert.equal(mailWithoutWords({ channel: 'mail', text: '安全生产报表', meta: { subject: '安全生产报表' } }), true);
  assert.equal(mailWithoutWords({ channel: 'mail', text: '请于明天17:00前提交。', meta: { subject: '安全生产报表' } }), false);
  assert.equal(mailWithoutWords({ channel: 'wecom', text: '安全生产报表', meta: { subject: '安全生产报表' } }), false, 'of the other channels a text is a text');
  assert.equal(mailWithoutWords({ channel: 'mail', text: '', meta: { subject: '' } }), true);
});

test('a mail that was only a header when its conversation was opened is read again where it stands when its body arrives', () => {
  const source = page('pages/conversation/ConversationPage.tsx');
  assert.match(source, /const rereadWordless = \(\) => \{/);
  assert.match(source, /if \(!mailWithoutWords\(message\)\) continue;/);
  assert.match(source, /readMailAgain\(message\.id\)\s*\.then\(\(fresh\) => talk\.patch\(message\.id, fresh\)\)/);
  // Asked for when a round says mail came to this conversation (a body is mail that came, though it adds no line), and when the stream is up again: what came while it was down was told to nobody.
  assert.match(source, /if \(data\.conversationIds\?\.includes\(id\) === true\) \{\s*follow\(\);\s*rereadWordless\(\);\s*\}/);
  assert.match(source, /useEvent\(STREAM_OPENED, \(\) => \{\s*follow\(\);\s*rereadWordless\(\);\s*\}\);/);
  // An original-only arrival adds no line and is not new mail: it rereads only wordless rows of the named conversation, without follow().
  assert.match(source, /useEvent<\{ conversationIds\?: number\[\] \}>\('mail\.original', \(data\) => \{\s*if \(data\.conversationIds\?\.includes\(id\) === true\) rereadWordless\(\);\s*\}\);/);
});

test('a mail read again takes what the address of a message answers: the message itself, under message, and nothing of the conversation beside it', async (t) => {
  // The address answers { message, conversation }: test/integration/api-info.test.js holds the real one to that shape.
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (path) => {
    asked.push(path);
    return new Response(JSON.stringify({ message: { id: 7, channel: 'mail', text: '请于明天17:00前提交。', meta: { subject: '安全生产报表' } }, conversation: { id: 3, title: '张三' } }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = real;
  });
  const fresh = await readMailAgain(7);
  // The message alone. Put on the row of the mail, it takes the place of what the page held of it; the conversation beside it is not put there.
  assert.deepEqual(asked, ['/api/messages/7']);
  assert.deepEqual(fresh, { id: 7, channel: 'mail', text: '请于明天17:00前提交。', meta: { subject: '安全生产报表' } });
});

test('the way to the original of a mail is offered when its original is on this computer', () => {
  const source = page('pages/conversation/MailBody.tsx');
  assert.match(source, /\{message\.original === 1 && \(/);
  // The row of ways stands for a mail that has an original even when it has no page of its own (a mail whose words are all it can show).
  assert.match(source, /\{\(reading\.page \|\| message\.original === 1\) && \(/);
  // A way to take the file, and nothing else: no script of the page's own stands between the owner and it.
  // It is a download and not a navigation: when the answer is not the file (a session that ended, an original that is not here after all), the tab does not leave the workbench for a line of JSON.
  assert.match(source, /<a href=\{`\/api\/mail\/\$\{message\.id\}\/raw`\} download className=\{secondaryButton\}>\s*下载原件\s*<\/a>/);
  assert.ok(source.includes('下载原件'));
  // It is asked for with the session, as anything else of the workbench: no address of it is put together anywhere else.
  assert.equal(/api\/mail\/[^`'"\s]*raw/.test(page('pages/conversation/MessageRow.tsx')), false);
});

test('hiding the page of a mail forgets that its outside pictures were asked for: each showing begins with them held back', () => {
  const source = page('pages/conversation/MessageRow.tsx');
  assert.match(source, /onShow=\{\(shown\) => \{\s*setPageShown\(shown\);\s*if \(!shown\) setOutside\(false\);\s*\}\}/);
});

test('mail that came while another view was on screen is kept for the list of mail at the moment it comes, and told when its view is opened', () => {
  const inbox = page('pages/InboxPage.tsx');
  assert.match(inbox, /const mailStale = useRef<'' \| 'new' \| 'read'>\(''\)/);
  // Kept at the moment it comes, in a listener of the inbox's own: the reading again below waits half a second and takes only the last of a burst, so a round of another channel that ends right after would displace it.
  assert.match(inbox, /const keepForMail = \(why: 'new' \| 'read', data: unknown\) => \{\s*if \(!cameToTheMail\(data\)\) return;\s*mailCame\.current = strongerOf\(mailCame\.current, why\);\s*if \(viewNow\.current !== 'mail'\) mailStale\.current = strongerOf\(mailStale\.current, why\);\s*\};/);
  assert.match(inbox, /useEvent\('message\.new', \(data\) => keepForMail\('new', data\)\);/);
  assert.match(inbox, /useEvent\('mail\.restated', \(data\) => keepForMail\('read', data\)\);/);
  // The stream that dropped and is up again: what came while it was down was told to nobody, and may be mail.
  assert.match(inbox, /useEvent\(STREAM_OPENED, \(\) => keepForMail\('new', \{\}\)\);/);
  // A mail event that came while the list of mail was on screen, and the owner left that view before the list could be read again for it (half a second): kept when the reading again finds another list on screen.
  assert.match(inbox, /const mailCame = useRef<'' \| 'new' \| 'read'>\(''\)/);
  assert.match(inbox, /mailCame\.current = strongerOf\(mailCame\.current, why\);/);
  // The reason survives a scrolled list and a different view's reload; only mail's own actual reload consumes it.
  assert.match(inbox, /mailStale\.current = mailPendingAfterReread\(viewNow\.current, nearTop, mailCame\.current, mailStale\.current\);/);
  assert.match(inbox, /if \(view === 'mail'\) \{\s*mailCame\.current = '';\s*mailStale\.current = '';\s*\}\s*reloadList\(\);/);
  assert.match(inbox, /if \(viewNow\.current !== 'mail'\) mailStale\.current = strongerOf\(mailStale\.current, mailCame\.current\);\s*mailCame\.current = '';/);
  // The list on screen is read again half a second after the last of the events, where the top of it is; otherwise the bar above it says which of the two it was.
  assert.match(inbox, /useRefreshOn\(\['message\.new', STREAM_OPENED\], \(\) => rereadShown\(CAME\)\);/);
  assert.match(inbox, /useRefreshOn\('mail\.restated', \(\) => rereadShown\(CHANGED_ON_SERVER\)\);/);
  // Near the top, reload immediately and never put up the stale bar; away from the top, keep the pending reason and show the bar.
  assert.match(inbox, /mailCame\.current = '';\s*if \(nearTop\) reloadList\(\);\s*else setStale\(words\);/);
  // Told when the view is opened: the list is read again from its top, whatever place the list before left in the box the three views share, and no bar is left over it.
  assert.match(inbox, /if \(view !== 'mail' \|\| mailStale\.current === ''\) return;\s*mailStale\.current = '';\s*setStale\(''\);\s*mailbox\.reload\(\);\s*if \(listElement\.current !== null\) listElement\.current\.scrollTop = 0;/);
  // The bar says which of the two it is, in its own words.
  assert.match(inbox, /\{stale !== '' && \(/);
  assert.match(inbox, /\{stale\}\s*<\/button>/);
  assert.match(page('pages/BoardPage.tsx'), /const EVENTS = \['sync\.status', 'message\.new', 'mail\.restated', STREAM_OPENED\];/);
});

test('what came to the mail is told by its event: one that names no channel may have brought mail (the stream coming back hands on an empty answer); one that names another channel did not', () => {
  assert.equal(cameToTheMail({}), true, 'the stream is back: what came while it was down may be mail');
  assert.equal(cameToTheMail({ channel: 'mail', added: 1, conversationIds: [4] }), true);
  assert.equal(cameToTheMail({ channel: 'wecom', added: 1, conversationIds: [4] }), false);
  assert.equal(cameToTheMail('made up'), false, 'what is not an answer names nothing');
  assert.equal(cameToTheMail(undefined), false, 'and neither does no answer at all');
});

test('of two reasons to read the list of mail again the stronger stands: mail that came over a change of what is read, and either over none', () => {
  assert.equal(strongerOf('', ''), '');
  assert.equal(strongerOf('', 'read'), 'read');
  assert.equal(strongerOf('read', ''), 'read');
  assert.equal(strongerOf('read', 'read'), 'read');
  assert.equal(strongerOf('read', 'new'), 'new');
  assert.equal(strongerOf('new', 'read'), 'new');
  assert.equal(strongerOf('new', 'new'), 'new');
});

test('a mail event stays pending while its scrolled list has not reloaded, across leaving and returning to the view', async () => {
  const { mailPendingAfterReread } = await import('../../web/src/lib/mailbox.ts');
  assert.equal(typeof mailPendingAfterReread, 'function');
  // The event arrives while mail is scrolled down: keep it for a later return even though the generic bar is shown.
  const scrolled = mailPendingAfterReread('mail', false, 'new', '');
  assert.equal(scrolled, 'new');
  // Leaving for another list and reloading that list must not consume mail's pending reason.
  assert.equal(mailPendingAfterReread('conversations', true, '', scrolled), 'new');
  assert.equal(mailPendingAfterReread('all', true, 'read', scrolled), 'new');
  // Only an actual first-page reload of mail consumes it.
  assert.equal(mailPendingAfterReread('mail', true, '', scrolled), '');
  // A new event is stronger than a read-state event while the list remains scrolled.
  assert.equal(mailPendingAfterReread('mail', false, 'read', 'new'), 'new');
  assert.equal(mailPendingAfterReread('mail', false, 'new', 'read'), 'new');
});

test('a mail attachment offers no way to open a folder on this computer: it is a part of its original, not a file in a folder of its own', () => {
  assert.match(page('pages/conversation/AttachmentCard.tsx'), /\{mayOpenHere && \(\s*<button type="button" onClick=\{\(\) => void openHere\(\)\}/);
  // Not offered where the message stands, nor among the files of the conversation.
  assert.match(page('pages/conversation/MessageRow.tsx'), /<AttachmentCard key=\{one\.id\} attachment=\{one\} mayOpenHere=\{message\.channel !== 'mail'\} \/>/);
  assert.match(page('pages/conversation/ConversationInfo.tsx'), /<AttachmentCard attachment=\{attachment\} mayOpenHere=\{message\.channel !== 'mail'\} \/>/);
});

test('a conversation of mail read beside the list changes the lines of its mails where they are: the list is not read again and keeps its place, and how many are unread is asked of the workbench', () => {
  const line = (id, conversationId, unread) => ({ id, conversationId, unread });
  // Every mail of the conversation that was unread, by the key the list knows a line; nothing of another conversation, nor of a mail already read.
  assert.deepEqual(readInList([line(1, 7, 1), line(2, 7, 0), line(3, 8, 1), line(4, 7, 1)], 7), [
    ['1', { unread: 0 }],
    ['4', { unread: 0 }],
  ]);
  assert.deepEqual(readInList([line(3, 8, 1)], 7), []);
  // Put into the list as a change to rows: the other rows, and where the next page begins, are as they were.
  const before = { items: [line(1, 7, 1), line(2, 7, 0), line(3, 8, 1), line(4, 7, 1)], next: '0.1700000000000.9', loading: false, failed: false, loaded: true, appending: false };
  const keyOf = (one) => String(one.id);
  let after = before;
  for (const [key, change] of readInList(before.items, 7)) after = pagerReducer(after, { type: 'patch', key, change }, keyOf);
  assert.deepEqual([after.items, after.next], [[line(1, 7, 0), line(2, 7, 0), line(3, 8, 1), line(4, 7, 0)], '0.1700000000000.9']);
  const inbox = page('pages/InboxPage.tsx');
  assert.match(inbox, /for \(const \[key, line\] of readInList\(mailLines\.current, change\.read\)\) mailbox\.patch\(key, line\);/);
  // How many are unread is of the whole mailbox, and not of what is on screen: the workbench is asked, and for one mail only.
  assert.match(inbox, /apiGet<MailboxPage>\(mailboxPath\(\{\}, \{ limit: 1 \}\)\)\s*\.then\(\(page\) => setUnread\(page\.unread\)\)/);
  // A star changes its line where it is.
  assert.match(inbox, /mailbox\.patch\(String\(change\.star\.id\), \{ starred: change\.star\.starred \}\);/);
  // Nothing of it reads the list again.
  const changed = inbox.slice(inbox.indexOf('const mailChanged = useCallback'), inbox.indexOf('const inbox = useMemo'));
  assert.equal(changed.length > 0 && !/mailbox\.reload\(\)/.test(changed), true);
  // The conversation beside the list tells it: after the workbench took the conversation as read, and after a star was taken. Of mail alone.
  const conversation = page('pages/conversation/ConversationPage.tsx');
  assert.equal((conversation.match(/if \(live\.current\.conversation\?\.channel === 'mail'\) inbox\?\.mailChanged\(/g) ?? []).length, 2, 'after it was taken as read, and after a star');
  assert.match(conversation, /inbox\?\.mailChanged\(\{ read: id \}\);/);
  assert.match(conversation, /inbox\?\.mailChanged\(\{ star: \{ id: messageId, starred: starred \? 1 : 0 \} \}\);/);
  assert.match(page('pages/inbox/InboxContext.tsx'), /mailChanged: \(change: MailChange\) => void;/);
  // And the list gives that way around, with its other two: a conversation that is not given it cannot tell.
  assert.match(inbox, /const inbox = useMemo\(\(\) => \(\{ patch, reload, mailChanged \}\), \[patch, reload, mailChanged\]\);/);
});

test('a long sender name is cut, in the stream and in a conversation, instead of widening the row', () => {
  assert.match(page('pages/inbox/FeedList.tsx'), /min-w-0 max-w-\[60%\] truncate/);
  assert.match(page('pages/conversation/MessageRow.tsx'), /\(several \|\| mine\) && <span className="min-w-0 truncate text-xs font-medium text-ink">\{name\}<\/span>/);
});
