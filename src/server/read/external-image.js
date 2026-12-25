// The proxy of the outside pictures of a mail. It fetches one address that the page of a mail registered, for a
// person who asked to see it, and brings back a picture or a fixed refusal — never the address, never a word of
// what was answered.
//
// A mail chooses the address, so nothing about it is trusted. The name is resolved once, every address it resolves
// to must be public, and the connection is pinned to one of them: a second lookup would let the answer change
// between the check and the connection. A redirect is not followed, for the next address would go unchecked. What
// is received is cut at the size of one picture and at the deadline, and only what begins like a picture comes
// back, sent as what its bytes say it is.
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { pictureType } from '../attach/sniff.js';

/** The two answers a failure gives, and no others. */
export const REFUSED = 'external image refused';
export const QUOTA = 'external image quota';
/** Where the day's total is kept, so that a restart does not start it again. */
const DAY_SETTING = 'mail.externalImages';
/** Longer than any address of a picture, and no mistake. */
const MAX_ADDRESS = 4096;
/** What a server may say a picture is, for the bytes to be looked at at all. */
const SAID_PICTURE = /^image\/[a-z0-9.+-]+$/;

/** A refusal, with the reason for the log alone: the reason never leaves the workbench. */
export class ExternalImageError extends Error {
  /**
   * @param {string} code one of the two answers
   * @param {string} reason a few words for the log
   */
  constructor(code, reason) {
    super(code);
    this.code = code;
    this.reason = reason;
  }
}

const refuse = (reason) => new ExternalImageError(REFUSED, reason);

/**
 * An address as its bytes: four of IPv4, sixteen of IPv6, or null when it is none.
 * @param {unknown} text
 * @returns {Buffer | null}
 */
export function parseAddress(text) {
  // Written as it is, with nothing around it: a resolver and an address of the web never pad one.
  const value = String(text ?? '').toLowerCase();
  // A zone id names an interface of this machine: not an address to connect to from outside.
  if (value === '' || value.includes('%')) return null;
  return value.includes(':') ? parseIpv6(value) : parseIpv4(value);
}

function parseIpv4(text) {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const bytes = [];
  for (const part of parts) {
    // Written in full decimal, without a leading zero: a zero in front may mean octal to whoever reads it.
    if (!/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255) return null;
    bytes.push(Number(part));
  }
  return Buffer.from(bytes);
}

function parseIpv6(text) {
  const halves = text.split('::');
  if (halves.length > 2) return null;
  /** The groups of one side of `::`, with an IPv4 address at the end written as its two groups; null when it is not written rightly. */
  const groupsOf = (half) => {
    if (half === '') return [];
    const pieces = half.split(':');
    const groups = [];
    for (let index = 0; index < pieces.length; index += 1) {
      const piece = pieces[index];
      if (piece.includes('.')) {
        if (index !== pieces.length - 1) return null;
        const four = parseIpv4(piece);
        if (four === null) return null;
        groups.push(four[0] * 256 + four[1], four[2] * 256 + four[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
      groups.push(Number.parseInt(piece, 16));
    }
    return groups;
  };
  const left = groupsOf(halves[0]);
  const right = halves.length === 2 ? groupsOf(halves[1]) : [];
  if (left === null || right === null) return null;
  const missing = 8 - left.length - right.length;
  // Without `::` all eight groups are written; `::` stands for at least one.
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const bytes = Buffer.alloc(16);
  [...left, ...Array(missing).fill(0), ...right].forEach((group, index) => bytes.writeUInt16BE(group, index * 2));
  return bytes;
}

/**
 * Whether an address is one a picture may come from: not this machine, not a private network, and not what lies
 * beside them. Anything that is not an address is not public.
 *
 * - IPv4: refused are 0/8, 10/8, 127/8, 169.254/16, 100.64/10, 172.16/12 and 192.168/16 (the spec's list), and
 *   what is nowhere a picture comes from — 192.0.0/24, 198.18/15 (benchmarks, and what a proxy tool answers in
 *   the place of a real address), multicast 224/4, and 240/4 with the broadcast.
 * - IPv6: only the global unicast 2000::/3, without 6to4 (2002::/16, which carries an IPv4 address of its own).
 *   So refused are also the unspecified address, the loopback, unique local fc00::/7, link-local fe80::/10, every
 *   IPv4-mapped address (::ffff:0:0/96) and NAT64.
 * @param {unknown} text
 * @returns {boolean}
 */
export function isPublicAddress(text) {
  const bytes = parseAddress(text);
  if (bytes === null) return false;
  if (bytes.length === 4) {
    const [a, b, c] = bytes;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && c === 0) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    return a < 224;
  }
  // Global unicast is 2000::/3: the first three bits are 001.
  if ((bytes[0] & 0xe0) !== 0x20) return false;
  return !(bytes[0] === 0x20 && bytes[1] === 0x02);
}

/** What the system's resolver says, as a list. */
const systemResolve = (name) => lookup(name, { all: true, verbatim: true });

/**
 * Reads an address of a picture and settles the one address to connect to.
 *
 * The name is resolved once. Every address it resolves to must be public, or nothing is connected to: a name with
 * one public answer and one private would otherwise be a way in, depending on which answer is used. Where both
 * families are public, IPv4 is chosen: it is the one every network reaches.
 * @param {string | URL} url
 * @param {{ resolve?: (name: string) => Promise<{ address: string, family: number }[]>, allowed?: (address: string) => boolean }} [options]
 * @returns {Promise<{ address: string, family: number }>}
 * @throws {ExternalImageError} when the address is not one a picture may come from
 */
export async function chooseAddress(url, { resolve = systemResolve, allowed = isPublicAddress } = {}) {
  if (String(url).length > MAX_ADDRESS) throw refuse('address');
  let target;
  try {
    target = new URL(String(url));
  } catch {
    throw refuse('address');
  }
  if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.username !== '' || target.password !== '') throw refuse('address');
  const name = target.hostname.replace(/^\[|\]$/g, '');
  const literal = parseAddress(name);
  let answers;
  try {
    answers = literal === null ? await resolve(name) : [{ address: name }];
  } catch {
    throw refuse('address');
  }
  const good = [];
  for (const one of Array.isArray(answers) ? answers : []) {
    const address = String((typeof one === 'string' ? one : one?.address) ?? '');
    const bytes = parseAddress(address);
    if (bytes === null || allowed(address) !== true) throw refuse('address');
    good.push({ address, family: bytes.length === 4 ? 4 : 6 });
  }
  if (good.length === 0) throw refuse('address');
  return good.find((one) => one.family === 4) ?? good[0];
}

/**
 * Asks the server at the one address that was checked for the picture, and reads it whole.
 *
 * The connection is pinned: the only lookup it makes is answered with the address given here, so the name is not
 * resolved a second time between the check and the connection. The server is asked by the name of the address (in
 * the Host header, and in the handshake of https), as any other server asking for that name would be.
 *
 * A redirect is not followed. The answer must say it is a picture, and must not be packed on the way. The body is
 * read up to `limit` bytes and no further, and the whole exchange is given up when `timeoutMs` is over.
 * @param {string | URL} url
 * @param {{ address: string, family: number }} chosen as `chooseAddress` gives it
 * @param {{ timeoutMs: number, limit: number, onReceived?: (soFar: number) => void, tls?: object }} options
 *   `onReceived` is told how much has arrived, up to the limit, as the bytes come; `tls` is added to what https is given (the certificates to trust)
 * @returns {Promise<{ bytes: Buffer }>}
 * @throws {ExternalImageError} for every failure
 */
export function fetchPinned(url, chosen, { timeoutMs, limit, onReceived = () => {}, tls = {} }) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(String(url));
    } catch {
      reject(refuse('address'));
      return undefined;
    }
    const secure = target.protocol === 'https:';
    const name = target.hostname.replace(/^\[|\]$/g, '');
    let over = false;
    let timedOut = false;
    let arrived = 0;
    let kept = 0;
    const room = Buffer.allocUnsafe(limit);
    let request;
    /** The refusal for a line that went down: by the clock, or by whatever else broke it. */
    const cut = (otherwise) => refuse(timedOut ? 'time' : otherwise);
    const timer = setTimeout(() => {
      timedOut = true;
      request.destroy();
    }, timeoutMs);
    /** Ends the exchange: the line is cut, and nothing more is read or settled. */
    const end = (error, value) => {
      if (over) return undefined;
      over = true;
      clearTimeout(timer);
      request.destroy();
      return error === null ? resolve(value) : reject(error);
    };
    // The one lookup the connection makes answers with the address that was checked.
    const pinned = (_name, options, done) => {
      if (options !== null && typeof options === 'object' && options.all === true) done(null, [{ address: chosen.address, family: chosen.family }]);
      else done(null, chosen.address, chosen.family);
    };
    try {
      request = (secure ? https : http).request(
        {
          protocol: target.protocol,
          hostname: name,
          port: target.port === '' ? (secure ? 443 : 80) : Number(target.port),
          path: `${target.pathname}${target.search}`,
          method: 'GET',
          headers: { host: target.host, accept: 'image/png,image/jpeg,image/gif,image/webp', 'accept-encoding': 'identity' },
          // The name is said in the handshake, and never an address; for a literal address nothing is said.
          servername: parseAddress(name) === null ? name : '',
          lookup: pinned,
          autoSelectFamily: false,
          agent: false,
          ...tls,
        },
        (answer) => {
          const status = answer.statusCode ?? 0;
          if (status >= 300 && status < 400) return end(refuse('redirect'));
          if (status !== 200) return end(refuse('status'));
          // What the server says it sends decides whether the bytes are looked at; what they are decides what is sent on.
          const said = String(answer.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
          if (!SAID_PICTURE.test(said) || said === 'image/svg+xml') return end(refuse('picture'));
          const packing = String(answer.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
          if (packing !== '' && packing !== 'identity') return end(refuse('picture'));
          const length = Number(answer.headers['content-length']);
          if (Number.isFinite(length) && length > limit) return end(refuse('too large'));
          answer.on('data', (chunk) => {
            arrived += chunk.length;
            chunk.copy(room, kept, 0, Math.min(chunk.length, limit - kept));
            kept = Math.min(limit, kept + chunk.length);
            // Told as it comes, so that a line cut here is still counted for what arrived.
            onReceived(Math.min(arrived, limit));
            // Over the limit: cut now, whatever else was on its way.
            if (arrived > limit) end(refuse('too large'));
          });
          answer.on('aborted', () => end(cut('connection')));
          answer.on('error', () => end(cut('connection')));
          answer.on('end', () => end(null, { bytes: room.subarray(0, kept) }));
        },
      );
    } catch {
      clearTimeout(timer);
      return reject(refuse('address'));
    }
    request.on('error', () => end(cut('connection')));
    request.on('close', () => {
      if (!over) end(cut('connection'));
    });
    request.end();
    return undefined;
  });
}

/** The day a moment is in, as this computer writes it. */
const dayOf = (at) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

/**
 * The outside pictures the page of a mail registered, as the message keeps them: only addresses with http or https.
 * @param {unknown} meta the `meta` of a message
 * @returns {string[]}
 */
export function registeredImages(meta) {
  let kept;
  try {
    kept = JSON.parse(String(meta ?? '')).externalImages;
  } catch {
    return [];
  }
  if (!Array.isArray(kept)) return [];
  return kept.filter((one) => typeof one === 'string' && /^https?:\/\//i.test(one));
}

/**
 * @param {{ db: import('node:sqlite').DatabaseSync, config: { externalImageBytes: number, externalImageDailyBytes: number, externalImageTimeoutMs: number },
 *           now?: () => number, resolve?: Function, allowed?: (address: string) => boolean }} options
 * `resolve` and `allowed` are the system's resolver and the rule for addresses; a test puts its own in their place.
 */
export function createExternalImage({ db, config, now = Date.now, resolve, allowed }) {
  /** The day's total so far. Kept in the settings table, so that a restart does not start it again. */
  let state = readDay(db) ?? { day: dayOf(now()), bytes: 0 };
  /** The room promised to the pictures being fetched now: counted before the first byte, so that pictures asked for at the same time cannot each spend it. */
  let promised = 0;
  const save = () => {
    try {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(DAY_SETTING, JSON.stringify(state));
    } catch {
      // The count of this process still holds; the next fetch writes it again.
    }
  };

  /**
   * Waits for the name to be settled for no longer than the time one picture has in all. A name that resolves
   * slowly (or never) holds a request, and one of the few threads that read this computer's files.
   */
  const settledInTime = (promise, ms) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(refuse('time')), ms);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });

  /**
   * Fetches one address the page of a mail registered.
   * @param {string} url
   * @returns {Promise<{ type: string, bytes: Buffer }>}
   * @throws {ExternalImageError} `REFUSED` for anything about the address, the answer or the picture; `QUOTA` when the day's total is used up
   */
  const load = async (url) => {
    const chosen = await settledInTime(chooseAddress(url, { resolve, allowed }), config.externalImageTimeoutMs);
    const day = dayOf(now());
    if (state.day !== day) state = { day, bytes: 0 };
    const room = config.externalImageDailyBytes - state.bytes - promised;
    if (room <= 0) throw new ExternalImageError(QUOTA, 'quota');
    // No more than one picture holds, and no more than the day has left.
    const limit = Math.min(config.externalImageBytes, room);
    promised += limit;
    // How much of the day's total this picture took, told as the bytes come: of a picture that came whole and of one that was cut alike.
    let received = 0;
    try {
      const taken = await fetchPinned(url, chosen, { timeoutMs: config.externalImageTimeoutMs, limit, onReceived: (soFar) => { received = soFar; } });
      const type = pictureType(taken.bytes);
      if (type === null) throw refuse('picture');
      return { type, bytes: taken.bytes };
    } catch (err) {
      throw err instanceof ExternalImageError ? err : refuse('failed');
    } finally {
      promised -= limit;
      state = { day: state.day, bytes: state.bytes + received };
      save();
    }
  };
  return { load };
}

function readDay(db) {
  try {
    const kept = JSON.parse(db.prepare('SELECT value FROM settings WHERE key = ?').get(DAY_SETTING)?.value ?? 'null');
    if (kept === null || typeof kept !== 'object' || typeof kept.day !== 'string' || !Number.isSafeInteger(kept.bytes) || kept.bytes < 0) return null;
    return { day: kept.day, bytes: kept.bytes };
  } catch {
    return null;
  }
}

/** What stands in for the proxy when the workbench was given no settings of mail: every outside picture is refused. */
export const NO_OUTSIDE_PICTURES = Object.freeze({
  load: async () => {
    throw refuse('no settings of mail');
  },
});
