/**
 * The only IMAP surface the mailbox sync can use. Every read is made by UID and every raw body by BODY.PEEK through
 * imapflow's download(). The original client, its logger and its error text never escape this module.
 */
import { ImapFlow } from 'imapflow';

export class MailError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'MailError';
    this.kind = kind;
  }
}

export const MAIL_AUTH_FAILED = 'mailbox authentication failed';

const MESSAGES = {
  auth: 'mailbox authentication failed',
  connection: 'mailbox connection failed',
  timeout: 'mailbox request timed out',
  server: 'mailbox server refused a read',
  refused: 'mailbox server refused to give one mail',
  gone: 'the mail is no longer on the server',
};

/**
 * Whether the client's command was refused by the server: it answered NO or BAD, and it was not a throttling (a
 * throttled server asks to try again: that is a failure of the round, not a refusal of this one mail). The rule the
 * library keeps for itself, where it does not hand it out.
 */
function refusedByServer(err) {
  return err instanceof Error && (err.responseStatus === 'NO' || err.responseStatus === 'BAD') && err.code !== 'ETHROTTLE';
}

/** Whether an error is the server's doing, or the line to it: a refused command, a refused password, a lost or quiet connection. Anything else is this computer's own. */
function fromServer(err) {
  if (!(err instanceof Error)) return false;
  const code = String(err.code ?? '');
  return err.authenticationFailed === true || err.responseStatus !== undefined || err.responseCode !== undefined || /timeout|timedout|SOCKET_TIMEOUT|NoConnection|ECONN|ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|ERR_STREAM/i.test(code);
}

function asMailError(err) {
  if (err instanceof MailError) return err;
  const code = String(err?.code ?? err?.name ?? '');
  if (err?.authenticationFailed === true || /AUTHENTICATIONFAILED/i.test(String(err?.serverResponseCode ?? err?.responseCode ?? ''))) return new MailError('auth', MESSAGES.auth);
  if (/timeout|timedout|SOCKET_TIMEOUT/i.test(code)) return new MailError('timeout', MESSAGES.timeout);
  if (/NoConnection|ECONN|ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|ERR_STREAM/i.test(code)) return new MailError('connection', MESSAGES.connection);
  return new MailError('server', MESSAGES.server);
}

function safeInteger(value) {
  const number = Number(value ?? 0);
  if (!Number.isSafeInteger(number) || number < 0) throw new MailError('server', 'mailbox sent an integer outside the safe range');
  return number;
}

function rowOf(message) {
  return {
    uid: safeInteger(message.uid),
    size: safeInteger(message.size),
    flags: [...(message.flags ?? [])].map(String),
    internalDate: message.internalDate instanceof Date ? message.internalDate : null,
    envelope: message.envelope ?? null,
    bodyStructure: message.bodyStructure ?? null,
  };
}

/**
 * Connects once, runs work with the small read-only surface, and always closes. An error listener is installed before
 * connect: The mail server reports an idle disconnect as an error event, which would otherwise end the whole process.
 */
export async function withMailClient({ config, password, clientFactory }, work) {
  if (typeof work !== 'function') throw new TypeError('mail work must be a function');
  const make = clientFactory ?? ((options) => new ImapFlow(options));
  let client = null;
  let lastError = null;
  try {
    client = make({
      host: config.host,
      port: config.port,
      secure: config.secure ?? true,
      auth: { user: config.user, pass: password },
      proxy: false,
      logger: false,
      connectionTimeout: config.connectionTimeout ?? 30000,
      socketTimeout: config.socketTimeout ?? 60000,
      disableAutoIdle: true,
      disableAutoEnable: true,
      disableCompression: true,
      disableIMAP4rev2: true,
      ...(config.tls === undefined ? {} : { tls: config.tls }),
    });
    client.on('error', (err) => {
      lastError = err;
    });
    await client.connect();

    const listFolders = async () => {
      // listOnly: one LIST (or XLIST, which the mail server advertises) and no LSUB or per-folder STATUS round trips.
      const listed = await client.list({ listOnly: true });
      const paths = [];
      const deniedName = /^(?:drafts?|junk|trash|deleted(?: messages)?|spam|草稿箱|垃圾箱|已删除|广告(?:文件夹)?)$/i;
      const deniedUse = new Set(['\\drafts', '\\junk', '\\trash', '\\deleted', '\\spam']);
      for (const entry of listed) {
        const path = String(entry.path ?? '');
        const name = String(entry.name ?? path).toLowerCase();
        const flags = new Set([...(entry.flags ?? []), entry.specialUse ?? ''].map((flag) => String(flag).toLowerCase()));
        if (path === '' || flags.has('\\noselect') || flags.has('\\nonexistent') || deniedName.test(name) || [...flags].some((flag) => deniedUse.has(flag))) continue;
        paths.push(path);
      }
      return [...new Set(paths)];
    };
    const open = async (folder) => {
      const box = await client.mailboxOpen(folder, { readOnly: true });
      return { path: String(box.path), uidValidity: safeInteger(box.uidValidity), uidNext: safeInteger(box.uidNext), messages: safeInteger(box.messages) };
    };
    const status = async (folder) => {
      const box = await client.status(folder, { uidNext: true, uidValidity: true, messages: true, unseen: true, size: true });
      // imapflow resolves false for a rejected STATUS, and also on some lost connections; neither is a reading.
      if (box === false) throw asMailError(lastError ?? new Error('status refused'));
      return {
        uidNext: safeInteger(box.uidNext),
        uidValidity: safeInteger(box.uidValidity),
        messages: safeInteger(box.messages),
        unseen: safeInteger(box.unseen),
        size: safeInteger(box.size),
      };
    };
    const searchAll = async (folder) => {
      await open(folder);
      const found = await client.search({ all: true }, { uid: true });
      // imapflow resolves false for a rejected SEARCH. That is a refusal and not "nothing here": read as an empty
      // mailbox, a day's reconcile would retire every copy in the folder.
      if (!Array.isArray(found)) throw new MailError('server', MESSAGES.server);
      return found.map(safeInteger);
    };
    const readHeaders = async (folder, from, to) => {
      await open(folder);
      const rows = [];
      const range = `${safeInteger(from)}:${safeInteger(to)}`;
      for await (const message of client.fetch(range, { uid: true, size: true, flags: true, internalDate: true, envelope: true, bodyStructure: true }, { uid: true })) rows.push(rowOf(message));
      return rows;
    };
    const readFlags = async (folder, sinceUid = 0) => {
      await open(folder);
      const rows = [];
      for await (const message of client.fetch('1:*', { uid: true, flags: true, size: true, internalDate: true }, { uid: true })) {
        const row = rowOf(message);
        if (row.uid > safeInteger(sinceUid)) rows.push(row);
      }
      return rows;
    };
    const fetchRaw = async (folder, uid) => {
      await open(folder);
      // download() uses BODY.PEEK[] and gives a stream. No maxBytes and no Buffer.concat here: large mail stays streamed.
      // A mail the server dropped between the listing and this moment: there is no stream to read. It is said by
      // its own error, so that the round passes it over instead of failing on it.
      // And one the server will not give (it answers NO or BAD to the read of it) is said by a kind of its own, here
      // where it is known to be about this one mail: a refusal met anywhere else is the round's to fail on.
      let download;
      try {
        download = await client.download(safeInteger(uid), '', { uid: true, chunkSize: 64 * 1024 });
      } catch (err) {
        if (refusedByServer(err)) throw new MailError('refused', MESSAGES.refused);
        throw err;
      }
      if (download?.content === undefined || download.content === null) throw new MailError('gone', MESSAGES.gone);
      return download.content;
    };
    return await work({ open, status, searchAll, readHeaders, readFlags, fetchRaw, listFolders });
  } catch (err) {
    if (err instanceof MailError) throw err;
    // Only what went wrong at the server, or on the line to it, is read as the mailbox's doing: an error the client
    // itself raised, or the very one it reported on its connection. A failure of this computer inside the work (a
    // full disk, a locked database) keeps its own words: whoever reads the log checks the machine, not the server.
    const cause = fromServer(err) ? err : lastError === err ? lastError : null;
    if (cause === null) throw err;
    throw asMailError(cause);
  } finally {
    if (client !== null) await client.logout().catch(() => {});
  }
}
