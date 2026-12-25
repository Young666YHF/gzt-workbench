import test from 'node:test';
import assert from 'node:assert/strict';
import { mailText, sanitizeMailHtml } from '../../src/sync/mail/html.js';

test('mail HTML keeps ordinary formatting but drops executable and active content, styles and dangerous addresses', () => {
  const input = '<!doctype html><html><head><style>p{color:red}</style><script>alert(1)</script></head><body onload="alert(1)"><form action="https://evil.example"><input value="x"></form><iframe src="https://evil.example"></iframe><p style="color:red" onclick="alert(1)">Hello <strong>owner</strong></p><a href="javascript:alert(1)">bad</a><a href="https://example.com/path" target="self">good</a></body></html>';
  const { html, externalImages, tooLarge } = sanitizeMailHtml(input);
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('alert(1)'), false);
  assert.equal(html.includes('<iframe'), false);
  assert.equal(html.includes('<form'), false);
  assert.equal(html.includes('<style'), false);
  assert.equal(html.includes('style='), false);
  assert.equal(html.includes('onclick'), false);
  assert.equal(html.includes('javascript:'), false);
  assert.match(html, /<a href="https:\/\/example\.com\/path" target="_blank" rel="noopener noreferrer">good<\/a>/);
  assert.deepEqual(externalImages, []);
  assert.equal(tooLarge, false);
});

test('cid images stay as cid references; external images become numbered placeholders and are never fetched', () => {
  const { html, externalImages } = sanitizeMailHtml('<p>A</p><img src="cid:made-up-pixel" alt="inside"><img src="https://images.example/pixel.png" alt="outside" srcset="https://images.example/2x.png 2x"><img src="data:image/png;base64,AAAA">');
  assert.match(html, /src="cid:made-up-pixel"/);
  assert.match(html, /data-external-image="0"/);
  assert.deepEqual(externalImages, ['https://images.example/pixel.png']);
  assert.equal(html.includes('https://images.example'), false, 'the HTML itself does not ask a browser for the remote picture');
  assert.equal(html.includes('data:image'), false);
  assert.equal(html.includes('srcset'), false);
});

test('HTML over two megabytes is not sanitized, and mail text has no script or remote image; long text is cut at two megabytes', () => {
  const large = `<p>${'x'.repeat(2 * 1024 * 1024 + 1)}</p>`;
  const result = sanitizeMailHtml(large);
  assert.deepEqual(result, { html: '', externalImages: [], tooLarge: true });
  assert.equal(mailText('<script>bad</script><p>Hello <a href="https://example.com">owner</a></p><img src="https://images.example/pixel.png">'), 'Hello owner');
  const long = mailText(`<p>${'请'.repeat(600000)}</p>`);
  assert.ok(Buffer.byteLength(long) <= 2 * 1024 * 1024);
  assert.ok(long.length > 0);
});
