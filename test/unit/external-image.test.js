import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { migrated } from '../helpers.js';
import { PIXEL } from '../helpers/mail-fixtures.js';
import { CERT, picture, pictureOf, serve, settled } from '../helpers/loopback.js';
import {
  ExternalImageError, NO_OUTSIDE_PICTURES, QUOTA, REFUSED, chooseAddress, createExternalImage, fetchPinned, isPublicAddress, parseAddress, registeredImages,
} from '../../src/server/read/external-image.js';

// Every server in this file is on this machine's loopback address: no test asks anything outside this computer.
// The proxy is given two things in place of the real ones, where a name resolves to and what counts as a public
// address. The rule for addresses itself is tested as it is, in the two tests at the top.

const BASE = new Date(2026, 11, 10, 10).getTime();
const DAY = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;
const KEY = 'mail.externalImages';

const refused = (reason) => (err) => err instanceof ExternalImageError && err.code === REFUSED && (reason === undefined || err.reason === reason);
const quota = (err) => err instanceof ExternalImageError && err.code === QUOTA;

/** A resolver that answers with these addresses, and counts how often it was asked. */
const answering = (...addresses) => {
  const calls = [];
  return { calls, resolve: async (name) => { calls.push(name); return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })); } };
};

/** The workbench's proxy, with the resolver and the rule for addresses of the test's choosing. */
const proxy = (db, { config = {}, now = () => BASE, resolve, allowed = () => true } = {}) =>
  createExternalImage({
    db, now,
    config: { externalImageBytes: 5 * MB, externalImageDailyBytes: 50 * MB, externalImageTimeoutMs: 10000, ...config },
    resolve: resolve ?? (async () => [{ address: '127.0.0.1', family: 4 }]),
    allowed,
  });

const stored = (db) => JSON.parse(db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY)?.value ?? 'null');

test('an address is read as its bytes, or not at all', () => {
  assert.deepEqual([...parseAddress('192.168.1.5')], [192, 168, 1, 5]);
  assert.deepEqual([...parseAddress('2001:db8::1')], [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual([...parseAddress('::ffff:10.0.0.1')], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 10, 0, 0, 1]);
  assert.deepEqual([...parseAddress('::10.0.0.1')], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10, 0, 0, 1]);
  for (const text of ['', 'abc', '1.2.3', '1.2.3.4.5', '256.1.1.1', '01.2.3.4', ' 1.2.3.4', 'fe80::1%eth0', '1::2::3', '12345::', ':::', '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7:8:']) {
    assert.equal(parseAddress(text), null, JSON.stringify(text));
  }
});

test('this machine, private networks and what lies beside them are not public; the rest of IPv4 and the global part of IPv6 are', () => {
  const notPublic = [
    // The spec's list.
    '10.0.0.1', '10.255.255.254', '172.16.0.1', '172.31.255.254', '192.168.0.1', '192.168.255.255', '127.0.0.1', '127.255.255.255',
    '169.254.0.1', '169.254.255.255', '100.64.0.1', '100.127.255.254', '0.0.0.0', '0.1.2.3',
    '::', '::1', 'fc00::1', 'fdff::1', 'fe80::1', 'febf::1', '::ffff:10.0.0.1', '::ffff:127.0.0.1', '::ffff:8.8.8.8',
    // Not in the list, and nowhere a picture comes from: multicast, what is reserved, what is for benchmarks (and
    // what a proxy tool answers in its place of a real address), the addresses of the protocol itself.
    '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255', '198.18.0.1', '198.19.255.255', '192.0.0.1',
    'fec0::1', 'ff02::1', '::10.0.0.1', '64:ff9b::a00:1', '2002:a00:1::',
    // Not an address at all.
    'localhost', 'images.test', '1.2.3', '',
  ];
  const isPublic = [
    '8.8.8.8', '1.1.1.1', '9.9.9.9', '11.0.0.1', '126.255.255.255', '128.0.0.1', '172.15.255.255', '172.32.0.0', '192.169.0.1',
    '169.253.0.1', '169.255.0.1', '100.63.255.255', '100.128.0.0', '198.17.255.255', '198.20.0.1', '192.0.1.1', '223.255.255.255',
    '2001:4860:4860::8888', '2606:4700::1111', '2a00:1450:4001:81b::200e', '2400:3200::1', '3fff::1',
  ];
  for (const one of notPublic) assert.equal(isPublicAddress(one), false, one);
  for (const one of isPublic) assert.equal(isPublicAddress(one), true, one);
});

test('every address a name resolves to is looked at, the name is resolved once, and one address is chosen to connect to', async () => {
  const url = new URL('http://images.test/pixel.png');
  const mixed = answering('8.8.8.8', '10.0.0.1');
  await assert.rejects(chooseAddress(url, mixed), refused('address'));
  assert.deepEqual(mixed.calls, ['images.test'], 'the name was resolved once');
  for (const addresses of [['10.0.0.1', '8.8.8.8'], ['::1', '8.8.8.8'], ['::ffff:8.8.8.8', '8.8.8.8'], ['2606:4700::1111', '127.0.0.1'], ['198.18.0.5'], []]) {
    await assert.rejects(chooseAddress(url, answering(...addresses)), refused('address'), addresses.join(' '));
  }
  await assert.rejects(chooseAddress(url, { resolve: async () => { throw new Error('ENOTFOUND'); } }), refused('address'));
  // Where both are public, IPv4 is chosen: it is the one every network reaches.
  assert.deepEqual(await chooseAddress(url, answering('2606:4700::1111', '8.8.8.8', '1.1.1.1')), { address: '8.8.8.8', family: 4 });
  // A literal address is looked at as it is, and nothing is resolved.
  const never = { resolve: async () => { throw new Error('a literal address is not resolved'); } };
  assert.deepEqual(await chooseAddress(new URL('http://8.8.8.8/pixel.png'), never), { address: '8.8.8.8', family: 4 });
  assert.deepEqual(await chooseAddress(new URL('http://[2606:4700::1111]/pixel.png'), never), { address: '2606:4700::1111', family: 6 });
  await assert.rejects(chooseAddress(new URL('http://127.0.0.1/pixel.png'), never), refused('address'));
  await assert.rejects(chooseAddress(new URL('http://[::1]/pixel.png'), never), refused('address'));
});

test('a picture is taken from the address the resolver gave, once resolved, and the server is asked by its name', async (t) => {
  const site = await serve(t, picture(PIXEL));
  const loaded = await proxy(migrated()).load(site.at('/pixel.png'));
  assert.equal(loaded.type, 'image/png');
  assert.deepEqual(loaded.bytes, PIXEL);
  assert.deepEqual(site.asked, [{ path: '/pixel.png', host: `images.test:${site.port}` }]);
  // The workbench asks as itself and for a picture only: nothing of the person, nothing of the mail.
  assert.deepEqual(Object.keys(site.headers[0]).sort(), ['accept', 'accept-encoding', 'connection', 'host']);
  // Asked for by a literal address, it is that address and nothing resolved.
  const literal = await proxy(migrated()).load(`http://127.0.0.1:${site.port}/by-address.png`);
  assert.equal(literal.type, 'image/png');
  assert.equal(site.headers[1].host, `127.0.0.1:${site.port}`);
});

test('a redirect is refused, and is not followed', async (t) => {
  const site = await serve(t, (req, res) => (req.url === '/start.png' ? res.writeHead(302, { location: '/other.png' }).end() : picture(PIXEL)(req, res)));
  await assert.rejects(proxy(migrated()).load(site.at('/start.png')), refused('redirect'));
  assert.deepEqual(site.asked.map((one) => one.path), ['/start.png'], 'the other address was never asked');
  for (const status of [301, 303, 307, 308]) {
    const other = await serve(t, (req, res) => res.writeHead(status, { location: '/other.png' }).end());
    await assert.rejects(proxy(migrated()).load(other.at('/start.png')), refused('redirect'), String(status));
  }
});

test('what is not a picture is refused whatever it says it is, and a picture is served as what its bytes are', async (t) => {
  const HTML = Buffer.from('<html><body><script>alert(1)</script></body></html>');
  const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 0]);
  const GIF = Buffer.from('GIF89a\u0000\u0000\u0000');
  const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
  const wrong = {
    '/html.png': [HTML, 'text/html; charset=utf-8'],
    '/png-that-says-html.png': [PIXEL, 'text/html'],
    '/html-that-says-png.png': [HTML, 'image/png'],
    '/svg.png': [SVG, 'image/svg+xml'],
    '/svg-that-says-png.png': [SVG, 'image/png'],
    '/no-type.png': [PIXEL, null],
    '/text.png': [PIXEL, 'text/plain; charset=utf-8'],
    '/octet.png': [PIXEL, 'application/octet-stream'],
    '/json.png': [Buffer.from('{"made": "up"}'), 'application/json'],
    '/empty.png': [Buffer.alloc(0), 'image/png'],
    '/cut.png': [PIXEL.subarray(0, 4), 'image/png'],
    '/pdf.png': [Buffer.from('%PDF-1.4 made up'), 'image/png'],
    '/zip.png': [Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'image/png'],
    '/riff-but-not-webp.png': [Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WAVE')]), 'image/png'],
    '/jpeg-cut.png': [JPEG.subarray(0, 2), 'image/jpeg'],
  };
  const site = await serve(t, (req, res) => {
    const [bytes, type] = wrong[req.url];
    res.writeHead(200, type === null ? {} : { 'content-type': type, 'content-length': String(bytes.length) });
    res.end(bytes);
  });
  const load = proxy(migrated()).load;
  for (const pathname of Object.keys(wrong)) await assert.rejects(load(site.at(pathname)), refused('picture'), pathname);

  // By its bytes: a PNG that says it is a JPEG is a PNG.
  const said = await serve(t, (req, res) => picture({ '/png': PIXEL, '/jpeg': JPEG, '/gif': GIF, '/webp': WEBP }[req.url], 'image/jpeg')(req, res));
  assert.equal((await load(said.at('/png'))).type, 'image/png');
  assert.equal((await load(said.at('/jpeg'))).type, 'image/jpeg');
  assert.equal((await load(said.at('/gif'))).type, 'image/gif');
  assert.equal((await load(said.at('/webp'))).type, 'image/webp');
  // Packed on the way, it is not unpacked: what arrived is not the picture's bytes.
  const packed = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'image/png', 'content-encoding': 'gzip' });
    res.end(Buffer.from('made-up bytes that are not a picture'));
  });
  await assert.rejects(load(packed.at('/z.png')), refused());
});

test('a body over the limit is cut off at once, and the connection with the server is closed', async (t) => {
  const stream = { closed: false, written: 0 };
  const site = await serve(t, (req, res) => {
    const chunk = pictureOf(64 * 1024);
    res.writeHead(200, { 'content-type': 'image/png' });
    res.on('close', () => { stream.closed = true; });
    // For as long as the other end lets it go on.
    const write = () => { while (!res.destroyed) { stream.written += chunk.length; if (!res.write(chunk)) return; } };
    write();
    res.on('drain', write);
  });
  const load = proxy(migrated(), { config: { externalImageBytes: 4096 } }).load;
  await assert.rejects(load(site.at('/endless.png')), refused('too large'));
  await settled(() => stream.closed);
  const stopped = stream.written;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(stream.written, stopped, 'nothing more went out after the line was cut');
  assert.ok(stopped < 8 * MB, `the server was stopped early, after ${stopped} bytes, not at the end of an endless stream`);

  // Exactly the limit is a picture; one byte more is not.
  const exact = await serve(t, picture(pictureOf(4096)));
  assert.equal((await load(exact.at('/exact.png'))).bytes.length, 4096);
  const more = await serve(t, picture(pictureOf(4097)));
  await assert.rejects(load(more.at('/more.png')), refused('too large'));

  // A length above the limit is refused when it is said, before a byte of the body is read.
  const stalled = { closed: false };
  const said = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(1024 * 1024) });
    res.write(PIXEL);
    res.on('close', () => { stalled.closed = true; });
  });
  const began = Date.now();
  await assert.rejects(load(said.at('/said.png')), refused('too large'));
  assert.ok(Date.now() - began < 5000, 'not at the end of the ten seconds');
  await settled(() => stalled.closed);
});

test('a slow answer is given up when its time is over, and the connection is closed', async (t) => {
  const slow = { closed: false };
  const site = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.write(PIXEL);
    res.on('close', () => { slow.closed = true; });
    // And then nothing, for good.
  });
  const load = proxy(migrated(), { config: { externalImageTimeoutMs: 300 } }).load;
  const began = Date.now();
  await assert.rejects(load(site.at('/slow.png')), refused('time'));
  const took = Date.now() - began;
  assert.ok(took >= 250 && took < 5000, `${took} ms`);
  await settled(() => slow.closed);
  // A trickling answer is given up by the same clock, not by a count of bytes.
  const trickle = { closed: false };
  const dripping = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.write(PIXEL);
    res.on('close', () => { trickle.closed = true; });
    const timer = setInterval(() => res.write(Buffer.alloc(16)), 20);
    res.on('close', () => clearInterval(timer));
  });
  await assert.rejects(load(dripping.at('/drip.png')), refused('time'));
  await settled(() => trickle.closed);
});

test('a server that cannot be reached, or whose certificate is not trusted, is refused in the same words', async (t) => {
  const plain = await serve(t, picture(PIXEL));
  const secure = await serve(t, picture(PIXEL), { secure: true });
  const load = proxy(migrated()).load;
  await assert.rejects(load(plain.at('/pixel.png', { secure: true })), refused(), 'https asked of a server that speaks http');
  await assert.rejects(load(secure.at('/pixel.png')), refused(), 'a certificate that nobody vouched for');
  assert.equal(secure.asked.length, 0, 'it did not get past the handshake');
  // Nothing listens there.
  const gone = http.createServer();
  await new Promise((resolve) => gone.listen(0, '127.0.0.1', resolve));
  const unused = gone.address().port;
  await new Promise((resolve) => gone.close(resolve));
  await assert.rejects(load(`http://images.test:${unused}/pixel.png`), refused());
  // Not an address a picture may come from. The ones that could otherwise be asked for name the server above, which would answer a picture.
  for (const url of ['ftp://images.test/pixel.png', 'file:///c:/windows/win.ini', 'data:image/png;base64,AAAA', 'javascript:alert(1)', `http://user:made-up@images.test:${plain.port}/pixel.png`, `http://${encodeURIComponent('made-up')}@images.test:${plain.port}/pixel.png`, 'http://images.test:99999/x.png', `http://images.test:${plain.port}/pixel.png#fragment-and-more`.padEnd(5000, 'a'), 'not an address', '']) {
    await assert.rejects(load(url), refused('address'), JSON.stringify(url.slice(0, 50)));
  }
  assert.equal(plain.asked.length, 0, 'none of them was asked');
});

test('over https the server is asked by its name, and must prove that it is that name', async (t) => {
  const secure = await serve(t, picture(PIXEL), { secure: true });
  const pinned = { address: '127.0.0.1', family: 4 };
  const options = { timeoutMs: 5000, limit: MB, tls: { ca: CERT } };
  const taken = await fetchPinned(secure.at('/pixel.png'), pinned, options);
  assert.deepEqual(taken.bytes, PIXEL);
  assert.equal(secure.asked[0].name, 'images.test', 'the name was said in the handshake');
  assert.equal(secure.asked[0].host, `images.test:${secure.port}`);
  // The certificate is for images.test, and for nobody else.
  await assert.rejects(fetchPinned(secure.at('/pixel.png').replace('images.test', 'other.test'), pinned, options), refused());
  assert.equal(secure.asked.length, 1, 'the second did not get past the handshake');
});

test("the day's total is kept across restarts, counts what was received, and holds when pictures are asked for at the same time", async (t) => {
  const site = await serve(t, (req, res) => picture(pictureOf(Number(req.url.slice(1))))(req, res));
  let clock = BASE;
  const db = migrated();
  const config = { externalImageBytes: 1000, externalImageDailyBytes: 2500 };
  assert.equal(stored(db), null);
  const first = proxy(db, { config, now: () => clock });
  assert.equal((await first.load(site.at('/600'))).bytes.length, 600);
  assert.deepEqual(stored(db), { day: '2026-12-10', bytes: 600 });
  // A restart loses nothing of the count.
  const again = proxy(db, { config, now: () => clock });
  await again.load(site.at('/600'));
  await again.load(site.at('/600'));
  assert.equal(stored(db).bytes, 1800);
  // 700 is what is left of the day.
  // A picture that says it is 800 is refused before a byte of it is read, and counts nothing.
  await assert.rejects(again.load(site.at('/800')), refused('too large'));
  assert.equal(stored(db).bytes, 1800);
  // One that does not say its length is cut at what is left, and that is what it counts.
  const quiet = await serve(t, (req, res) => {
    const bytes = pictureOf(Number(req.url.slice(1)));
    res.writeHead(200, { 'content-type': 'image/png' });
    // In two goes, so that its length is not said.
    res.write(bytes.subarray(0, 1));
    res.end(bytes.subarray(1));
  });
  await assert.rejects(again.load(quiet.at('/800')), refused('too large'));
  assert.equal(stored(db).bytes, 2500);
  // Nothing is left: the next picture is not even asked for.
  const asked = site.asked.length + quiet.asked.length;
  await assert.rejects(again.load(quiet.at('/100')), quota);
  assert.equal(site.asked.length + quiet.asked.length, asked);
  // The next day begins at nothing.
  clock += DAY;
  assert.equal((await again.load(site.at('/100'))).bytes.length, 100);
  assert.deepEqual(stored(db), { day: '2026-12-11', bytes: 100 });
  // The limit of one picture holds the same way: refused before it is read when its length is said, counted up to what was allowed otherwise.
  await assert.rejects(again.load(site.at('/2500')), refused('too large'));
  assert.equal(stored(db).bytes, 100);
  await assert.rejects(again.load(quiet.at('/2500')), refused('too large'));
  assert.equal(stored(db).bytes, 1100);
  // Asked for at the same time: the day holds 1500 and each picture is 600. The room one takes is not taken by
  // another: the third gets what is left, 300, and a picture that says it is 600 is refused before a byte is read.
  const race = migrated();
  const racing = proxy(race, { config: { externalImageBytes: 600, externalImageDailyBytes: 1500 } });
  const answers = await Promise.allSettled([racing.load(site.at('/600')), racing.load(site.at('/600')), racing.load(site.at('/600'))]);
  assert.equal(answers.filter((one) => one.status === 'fulfilled').length, 2, 'two whole pictures');
  const cut = answers.filter((one) => one.status === 'rejected');
  assert.equal(cut.length, 1);
  assert.ok(refused('too large')(cut[0].reason), cut[0].reason?.code);
  assert.equal(stored(race).bytes, 1200);
  // What is left, 300, is there for the next asking; and then the day is used up.
  assert.equal((await racing.load(site.at('/300'))).bytes.length, 300);
  assert.equal(stored(race).bytes, 1500);
  const askedBefore = site.asked.length;
  await assert.rejects(racing.load(site.at('/100')), quota);
  assert.equal(site.asked.length, askedBefore, 'nothing was left, so nothing was asked');
});

test('what the page of a mail registered as outside pictures is read from what the message keeps', () => {
  assert.deepEqual(registeredImages('{"externalImages":["https://images.example/a.png","http://images.example/b.jpg"]}'), ['https://images.example/a.png', 'http://images.example/b.jpg']);
  assert.deepEqual(registeredImages('{"externalImages":[]}'), []);
  for (const meta of [null, undefined, '', 'not json', '{}', '{"externalImages":"https://images.example/a.png"}', '{"externalImages":[1,null,"ftp://x/"," javascript:alert(1)"]}']) {
    assert.deepEqual(registeredImages(meta), [], String(meta));
  }
});

test('without settings of mail there is no proxy: every outside picture is refused', async () => {
  await assert.rejects(NO_OUTSIDE_PICTURES.load('https://images.example/a.png'), refused());
});


test('the clock covers the name resolution too: a name that is never answered is given up when the time is over', async (t) => {
  const site = await serve(t, picture(PIXEL));
  let asked = 0;
  const db = migrated();
  const load = proxy(db, { config: { externalImageTimeoutMs: 200, externalImageDailyBytes: 1000 }, resolve: () => { asked += 1; return new Promise(() => {}); } }).load;
  const began = Date.now();
  await assert.rejects(load(site.at('/never-answered.png')), refused('time'));
  const took = Date.now() - began;
  assert.ok(took >= 150 && took < 5000, `${took} ms`);
  assert.equal(asked, 1);
  assert.equal(site.asked.length, 0, 'nothing was asked of any server');
  assert.equal(stored(db), null, 'and nothing was counted against the day');
});
