// Sending a file that was found and may be read: how much, as a preview or as a download, the part of it that was
// asked for, the audit line of a download, and the answer written on the bare response.
import { sanitizeError } from '../../logging/log.js';
import { MISSING } from './locate.js';
import { inlineType } from './sniff.js';
import { parseRange, sendFile } from './send.js';

/**
 * Decides what is sent, file by file, and sends it:
 *
 * - from elsewhere, no file above the second limit (the page says to take it from the computer);
 * - by the browser or as a download (`sniff.js`): the eight kinds the spec names, when the name of the file and
 *   its first bytes agree, are shown, and only up to the limit of a preview; everything else is a download in a
 *   sandbox. `preview` false asks for a download whatever the file is (the original of a mail);
 * - the range that was asked for.
 *
 * A download is written to the audit once it is one: not asked about only, not a preview, and not when no part of
 * the file can be sent. From here the answer is written on the bare response.
 *
 * @param {import('fastify').FastifyRequest} req
 * @param {import('fastify').FastifyReply} reply
 * @param {{ attach: object, audit: Function, carry: Function, logger: { warn: Function } }} what the application holds
 * @param {{ found: { file: string, size: number }, ext?: string, filename: string, preview?: boolean,
 *           auditLine?: { action: string, detail: string, target: string | number } | null }} what was found and decided of it
 */
export async function deliverFile(req, reply, { attach, audit, carry, logger }, { found, ext = '', filename, preview = true, auditLine = null }) {
  // From elsewhere, a file above the limit is not sent: the page says to take it from the computer.
  if (req.gztKind !== 'local' && found.size > attach.remoteMaxBytes) {
    return reply.code(413).send({ error: 'too large', bytes: found.size, limitBytes: attach.remoteMaxBytes });
  }
  const shown = preview ? inlineType(found.file, ext) : null;
  const inline = shown !== null && found.size <= attach.previewMaxBytes;
  const range = parseRange(req.headers.range, found.size);
  if (!inline && req.method !== 'HEAD' && range !== 'unsatisfiable' && auditLine !== null) {
    // What was downloaded, by its id: never the name of the file, which may be private.
    audit(req, auditLine.action, auditLine.detail, auditLine.target);
  }
  // What every answer carries is put there first; after the first word nothing can be added to it.
  carry(reply);
  reply.hijack();
  try {
    await sendFile(reply.raw, {
      file: found.file,
      size: found.size,
      type: inline ? shown : null,
      inline,
      filename,
      range,
      head: req.method === 'HEAD',
      // What every answer of the workbench carries (the security headers among them), as far as this file does not answer for itself.
      carried: reply.getHeaders(),
    });
  } catch (err) {
    // The file went away between the look and the sending.
    logger.warn('an attachment could not be sent', { error: sanitizeError(err) });
    if (reply.raw.headersSent) reply.raw.destroy();
    else {
      carry(reply);
      reply.raw.setHeader('content-type', 'application/json; charset=utf-8');
      reply.raw.setHeader('cache-control', 'no-store');
      reply.raw.writeHead(404);
      reply.raw.end(JSON.stringify({ error: MISSING }));
    }
  }
  return undefined;
}
