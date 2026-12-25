import { resourceKey, verifyResourceToken } from '../auth/resource-token.js';
import { deliverFile } from '../attach/deliver.js';
import { AttachmentError } from '../attach/locate.js';
import { CACHE_FULL, NO_MAIL_FILES } from '../attach/mail.js';
import { ExternalImageError, NO_OUTSIDE_PICTURES, QUOTA, REFUSED, registeredImages } from '../read/external-image.js';
import { mailboxPage } from '../read/mailbox.js';
import { mailOrigins, mailPage, mailPolicy } from '../read/mail.js';
import { byId, CURSOR, FLAG, LIMIT, notFound, reading } from './shared.js';

/**
 * The addresses of mail: its list, the page of one mail, its original and its pictures.
 *
 * - `GET /api/mail`: the list of mail for the "邮件" view of the inbox, newest first, narrowed by what is asked for.
 * - `GET /api/mail/:id/html`: the document that is shown in a sandboxed frame. It is asked for with the session
 *   like anything else; inside the frame there is no session, so every picture in it carries a token. The outside
 *   pictures are held back (each is an empty placeholder) unless the address is asked for as `?external=1`.
 * - `GET /api/mail/:id/cid/:n?token=…`: one inline picture by its token, and by nothing else. It is the one
 *   address a request without a session may ask, and only with a token that names exactly this picture, this
 *   message and a session that still exists. No token, a bad token or an expired one is refused as no session is.
 * - `GET /api/mail/:id/ext/:n?token=…`: one outside picture, by the same rule, fetched by the workbench from the
 *   address the page of the mail registered under that number — never from an address of the asking.
 * - `GET /api/mail/:id/raw`: the original to download, named by its server numbers, never by a subject.
 *
 * No path ever comes from a page: the original is found through the database and must be inside the mail folder,
 * and an attachment is one MIME part of it, found through the database by its part id.
 */

/** The address of one inline picture: `n` is the attachment's id in the workbench. */
export const CID_ROUTE = '/api/mail/:id/cid/:n';
/** The address of one outside picture: `n` is the number the page of the mail registered it under. */
export const EXT_ROUTE = '/api/mail/:id/ext/:n';
/** The addresses that take a resource token in place of a session. They check the token themselves. */
export const MAIL_TOKEN_ROUTES = new Set([CID_ROUTE, EXT_ROUTE]);

const BOTH_IDS = { type: 'object', properties: { id: byId.properties.id, n: byId.properties.id }, required: ['id', 'n'], additionalProperties: false };
/** An outside picture is named by the number the page of the mail registered it under: those begin at zero. */
const REGISTERED_IDS = { type: 'object', properties: { id: byId.properties.id, n: { type: 'integer', minimum: 0, maximum: 1000000 } }, required: ['id', 'n'], additionalProperties: false };
/** The token of one picture. Not required: a request without one is "no session" (401), not a malformed one (400). */
const TOKEN_ASKED = { type: 'object', properties: { token: { type: 'string', minLength: 1, maxLength: 4096 } }, additionalProperties: false };
/** `external=1` asks for the outside pictures of the mail to be shown. Nothing else is taken. */
const EXTERNAL_ASKED = { type: 'object', properties: { external: { type: 'string', enum: ['1'] } }, additionalProperties: false };
/** What narrows the list of mail. The channel is not asked for: the list is of mail alone. */
const MAILBOX_ASKED = {
  type: 'object',
  properties: { unread: FLAG, starred: FLAG, with: { type: 'string', enum: ['attach'] }, since: { type: 'integer', minimum: 0 }, until: { type: 'integer', minimum: 0 }, limit: LIMIT, cursor: CURSOR },
  additionalProperties: false,
};

/** The answer to a request that proves no session and no usable token: the same words as any request without a session. */
const noSession = (reply) => reply.code(401).send({ error: 'unauthenticated' });
/** The answer to a token that is good, but for something else than what was asked for. */
const notYours = (reply) => reply.code(403).send({ error: 'forbidden' });
/** The answer for a file that cannot be had: 404, or 503 when the cache of mail parts is full. */
const noFile = (reply, error) => reply.code(error.code === CACHE_FULL ? 503 : 404).send({ error: error.code });

/** The addresses of mail. */
export function mailRoutes(app, ctx) {
  const { db, config, now, audit, carry, attach, logger, mailFiles = NO_MAIL_FILES, externalImages = NO_OUTSIDE_PICTURES } = ctx;
  const policy = mailPolicy(mailOrigins(config));
  const key = () => resourceKey(db);

  /** What a token must have named for the address it is used at, and the session it must still belong to. */
  const admit = async (req, reply, kind) => {
    const claims = await verifyResourceToken(req.query.token, { key: key(), now: now() });
    if (claims === null || claims.kind !== kind) {
      noSession(reply);
      return null;
    }
    if (Number(claims.messageId) !== Number(req.params.id) || Number(claims.attachmentId) !== Number(req.params.n)) {
      notYours(reply);
      return null;
    }
    // The session the token was made for is looked up, and is not slid: a request that carries no session must
    // not make the workbench write. A session that ended takes its tokens with it.
    const session = db.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(claims.sessionHash);
    if (session === undefined || session.expires_at <= now()) {
      noSession(reply);
      return null;
    }
    // A request that does carry a session must be the one the token was made for.
    if (req.gztSession !== undefined && req.gztSession.tokenHash !== claims.sessionHash) {
      notYours(reply);
      return null;
    }
    return claims;
  };

  /** The file behind one attachment row, or the refusal already sent. */
  const pictureFile = async (reply, attachment) => {
    try {
      return await mailFiles.fileOf(attachment);
    } catch (err) {
      if (!(err instanceof AttachmentError)) throw err;
      noFile(reply, err);
      return null;
    }
  };

  app.get('/api/mail', { schema: { querystring: MAILBOX_ASKED } }, async (req, reply) => reading(reply, () => mailboxPage(db, req.query)));

  app.get('/api/mail/:id/html', { schema: { params: byId, querystring: EXTERNAL_ASKED } }, async (req, reply) => {
    const page = await mailPage(db, req.params.id, { sessionHash: req.gztSession.tokenHash, key: key(), now: now(), external: req.query.external === '1' });
    if (page === null) return notFound(reply);
    // The document's policy stands in place of the workbench's: it is sandboxed, and may be embedded by the
    // workbench alone. X-Frame-Options has no words for "these origins and nobody else", so it is not sent.
    reply.header('content-security-policy', policy).removeHeader('x-frame-options');
    return reply.type('text/html; charset=utf-8').send(page);
  });

  app.get(
    CID_ROUTE,
    {
      schema: { params: BOTH_IDS, querystring: TOKEN_ASKED },
    },
    async (req, reply) => {
      if ((await admit(req, reply, 'cid')) === null) return undefined;
      const attachment = db.prepare("SELECT id, message_id, part_ref, filename, ext, kind, size FROM attachments WHERE id = ? AND message_id = ? AND cid != ''").get(req.params.n, req.params.id);
      if (attachment === undefined) return notFound(reply);
      const found = await pictureFile(reply, attachment);
      if (found === null) return undefined;
      // A sandboxed document has no origin of its own, so "same-origin only" (helmet's default) would block every
      // picture in it. The token already protects the picture; CORP buys nothing here.
      reply.header('cross-origin-resource-policy', 'cross-origin');
      return deliverFile(req, reply, { attach, audit, carry, logger }, {
        found,
        ext: attachment.ext || found.ext,
        filename: attachment.filename !== '' ? attachment.filename : `cid-${attachment.id}`,
        // A part with a content id is a picture only when its bytes are one; anything else is a download in a sandbox.
        auditLine: { action: 'attach.download', detail: `message ${attachment.message_id} ${attachment.kind} ${attachment.ext} ${found.size}`.replace(/ {2,}/g, ' '), target: attachment.id },
      });
    },
  );

  app.get(EXT_ROUTE, { schema: { params: REGISTERED_IDS, querystring: TOKEN_ASKED } }, async (req, reply) => {
    const claims = await admit(req, reply, 'ext');
    if (claims === null) return undefined;
    // Only a picture the page of this mail registered, at the number it registered it: never an address of the asking.
    // The token names that number and no address: the address is read from what the mail registered, here.
    const message = db.prepare("SELECT meta_json AS meta FROM messages WHERE channel = 'mail' AND id = ?").get(req.params.id);
    const url = message === undefined ? undefined : registeredImages(message.meta)[Number(req.params.n)];
    if (url === undefined) return notFound(reply);
    try {
      const { type, bytes } = await externalImages.load(url);
      // A picture, and never a page of its own: sent as what its bytes are, and with nothing above them.
      // The document that asks for it is sandboxed, and so has no origin of its own.
      reply.header('content-security-policy', 'sandbox').header('cross-origin-resource-policy', 'cross-origin');
      return reply.type(type).send(bytes);
    } catch (err) {
      if (!(err instanceof ExternalImageError)) throw err;
      // The reason is for the log alone. The answer is one of two fixed sentences, without the address.
      logger.warn('an outside picture was not loaded', { reason: err.reason });
      return reply.code(err.code === REFUSED ? 502 : 429).send({ error: err.code });
    }
  });

  app.get('/api/mail/:id/raw', { schema: { params: byId } }, async (req, reply) => {
    let original;
    try {
      original = mailFiles.originalOf(req.params.id);
    } catch (err) {
      if (!(err instanceof AttachmentError)) throw err;
      return noFile(reply, err);
    }
    return deliverFile(req, reply, { attach, audit, carry, logger }, {
      found: original,
      filename: original.name,
      // The original is a file to keep, never a page to show: always a download, in a sandbox.
      preview: false,
      auditLine: { action: 'mail.raw', detail: `message ${Number(req.params.id)} ${original.size}`, target: Number(req.params.id) },
    });
  });
}
