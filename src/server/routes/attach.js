import path from 'node:path';

import { CACHE_FULL, NO_MAIL_FILES } from '../attach/mail.js';
import { deliverFile } from '../attach/deliver.js';
import { openInExplorer as showInExplorer } from '../attach/explorer.js';
import { AttachmentError, NOT_ON_THIS_COMPUTER, resolveAttachmentFile } from '../attach/locate.js';
import { byId, NOTHING_ASKED, notFound } from './shared.js';

/**
 * The addresses of attachments: a file sent to the page, and a file shown in
 * its folder on this computer.
 *
 * An attachment is named by its id in the workbench and by nothing else: no
 * path ever comes from a page. What is sent is decided here, file by file:
 *
 * - where the file is (`locate.js` for a file of WeCom's: one of the allowed
 *   folders, once everything is resolved to its real place; `attach/mail.js`
 *   for a mail attachment: taken out of the message's original into the cache);
 * - how much: a preview up to the limit of the configuration, and to a request
 *   from elsewhere no file above a second limit;
 * - by the browser or as a download (`sniff.js`): the eight kinds the spec
 *   names, when the name of the file and its first bytes agree, are shown;
 *   everything else is a download in a sandbox.
 *
 * A download is written to the audit; a preview is not. What goes wrong with
 * a file is said in two words only (not on this computer, missing), the same
 * for a file that is somewhere it may not be read from as for one that is
 * gone. A full cache of mail parts is the third answer, and the only one that
 * is not the file's fault.
 */

/** The answer for a file that cannot be had: 404, or 503 when the cache of mail parts is full. */
const sayMissing = (reply, error) => reply.code(error.code === CACHE_FULL ? 503 : 404).send({ error: error.code });

/** The addresses of attachments. */
export function attachRoutes(app, ctx) {
  const { db, logger, audit, attach, mailFiles = NO_MAIL_FILES, openInExplorer = showInExplorer, carry = () => {} } = ctx;

  /** The attachment of an id with the message it is of, or null. */
  const attachmentOf = (id) =>
    db.prepare('SELECT a.id, a.kind, a.filename, a.ext, a.local_path, a.source, a.part_ref, a.size, m.id AS message_id FROM attachments a JOIN messages m ON m.id = a.message_id WHERE a.id = ?').get(id) ?? null;

  /** The file of an attachment where it may be read, or the answer that it cannot be had (already sent). */
  const fileOf = async (reply, attachment) => {
    if (attachment.source === 'mail') {
      // Of a mail attachment there is no file until it is taken out of the original; that is the mail cache's doing.
      try {
        return await mailFiles.fileOf(attachment);
      } catch (err) {
        if (!(err instanceof AttachmentError)) throw err;
        sayMissing(reply, err);
        return null;
      }
    }
    if (attachment.local_path === '') {
      sayMissing(reply, { code: NOT_ON_THIS_COMPUTER });
      return null;
    }
    try {
      return resolveAttachmentFile(attachment.local_path, attach.roots);
    } catch (err) {
      if (!(err instanceof AttachmentError)) throw err;
      sayMissing(reply, err);
      return null;
    }
  };

  /** Whether the one asking is at this desk. */
  const atTheDesk = (req) => req.gztKind === 'local';

  const send = async (req, reply) => {
    const attachment = attachmentOf(req.params.id);
    if (attachment === null) return notFound(reply);
    const found = await fileOf(reply, attachment);
    if (found === null) return undefined;
    return deliverFile(
      req,
      reply,
      { attach, audit, carry, logger },
      {
        found,
        // The extension the database keeps, and where it keeps none, the one of the file's name.
        ext: attachment.ext || found.ext,
        filename: attachment.filename !== '' ? attachment.filename : path.basename(found.file),
        preview: req.query.download !== 1,
        auditLine: { action: 'attach.download', detail: `message ${attachment.message_id} ${attachment.kind} ${attachment.ext} ${found.size}`.replace(/ {2,}/g, ' '), target: attachment.id },
      },
    );
  };

  app.get(
    '/api/attach/:id',
    {
      schema: {
        params: byId,
        querystring: { type: 'object', properties: { download: { type: 'integer', enum: [0, 1], default: 0 } }, additionalProperties: false },
      },
    },
    send,
  );

  app.post('/api/attach/:id/open-local', { schema: { params: byId, body: NOTHING_ASKED } }, async (req, reply) => {
    // The Explorer is this computer's: only the one at the desk may have a window opened on it.
    if (!atTheDesk(req)) return reply.code(403).send({ error: 'local only' });
    const attachment = attachmentOf(req.params.id);
    if (attachment === null) return notFound(reply);
    // A mail attachment is a part of its original, not a file in a folder of its own: there is nothing to show.
    if (attachment.source === 'mail') return reply.code(409).send({ error: 'inside original' });
    const found = await fileOf(reply, attachment);
    if (found === null) return undefined;
    openInExplorer(found.file);
    return { opened: true };
  });
}
