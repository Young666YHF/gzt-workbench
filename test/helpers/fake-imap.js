// A small loopback IMAP server for the client tests. Every message and credential is made up.
import { createServer } from 'node:net';

const RAW = Buffer.from('From: Sender <sender@example.com>\r\nTo: Owner <owner@example.com>\r\nSubject: Made up report\r\nMessage-ID: <made-up@example.com>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nPlease submit the made-up report.\r\n', 'utf8');
const ENVELOPE = '("Wed, 09 Dec 2026 10:00:00 +0800" "Made up report" (("Sender" NIL "sender" "example.com")) NIL NIL (("Owner" NIL "owner" "example.com")) NIL NIL NIL "<made-up@example.com>")';
const BODY = '("TEXT" "PLAIN" NIL NIL NIL "7BIT" 20 1)';
/** The mailboxes the fake server lists: ordinary ones, and the ones a sync must leave alone (by flag or by name). */
const FOLDERS = [
  ['INBOX', '\\HasNoChildren'],
  ['Sent', '\\HasNoChildren \\Sent'],
  ['收藏', '\\HasNoChildren'],
  ['自建文件夹', '\\HasNoChildren'],
  ['草稿箱', '\\HasNoChildren \\Drafts'],
  ['已删除', '\\HasNoChildren \\Trash'],
  ['Drafts', '\\HasNoChildren'],
  ['Trash', '\\HasNoChildren'],
  ['广告文件夹', '\\HasNoChildren'],
  // An ordinary name that only the server's flag marks as drafts.
  ['Misc', '\\HasNoChildren \\Drafts'],
];

/** Starts a server and returns its address, the commands seen and its close function. No network outside loopback. */
export async function fakeImap(options = {}) {
  const commands = [];
  const sockets = new Set();
  let logins = 0;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    // STATUS commands on this connection, counted for options.failStatusAt.
    let statuses = 0;
    let pending = '';
    socket.write('* OK [CAPABILITY IMAP4rev1 ID XLIST] made-up server ready\r\n');
    socket.on('data', (chunk) => {
      pending += chunk;
      for (;;) {
        const end = pending.indexOf('\r\n');
        if (end < 0) break;
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const match = /^(\S+)\s+([^\s]+)(?:\s+([\s\S]*))?$/.exec(line);
        if (match === null) continue;
        const [, tag, rawCommand, args = ''] = match;
        const command = rawCommand.toUpperCase();
        commands.push({ tag, command, args });
        const ok = (text = 'done') => socket.write(`${tag} OK ${text}\r\n`);
        if (command === 'CAPABILITY') {
          socket.write('* CAPABILITY IMAP4rev1 ID XLIST\r\n');
          ok();
        } else if (command === 'ID') {
          socket.write('* ID NIL\r\n');
          ok();
        } else if (command === 'LOGIN') {
          logins += 1;
          if (options.rejectAuth === true) socket.write(`${tag} NO [AUTHENTICATIONFAILED] made-up refusal text\r\n`);
          else ok('logged in');
        } else if (command === 'LIST' || command === 'XLIST') {
          // LIST "" "" is the hierarchy probe: the delimiter and an empty root, no mailbox.
          if (args === '"" ""') {
            socket.write(`* ${command} (\\Noselect) "/" ""\r\n`);
          } else {
            for (const [name, flags] of FOLDERS) socket.write(`* ${command} (${flags}) "/" "${name}"\r\n`);
          }
          ok();
        } else if (command === 'LSUB') {
          socket.write('* LSUB () "/" "INBOX"\r\n');
          ok();
        } else if (command === 'EXAMINE') {
          socket.write('* 1 EXISTS\r\n* 1 RECENT\r\n* OK [UIDVALIDITY 7] made-up\r\n* OK [UIDNEXT 43] made-up\r\n');
          ok('[READ-WRITE] the fake server deliberately does not claim read-only');
        } else if (command === 'STATUS') {
          if (options.hangStatus === true) continue;
          if (options.refuseStatus === true) {
            socket.write(`${tag} NO made-up response text\r\n`);
            continue;
          }
          // The n-th STATUS of this connection is refused (options.failStatusAt, counted over every folder): a round that
          // gets that far fails there, after whatever it did before.
          statuses += 1;
          if (options.failStatusAt === statuses) {
            socket.write(`${tag} NO made-up response text\r\n`);
            continue;
          }
          socket.write('* STATUS "INBOX" (UIDNEXT 43 UIDVALIDITY 7 MESSAGES 1 UNSEEN 0 SIZE 262144)\r\n');
          ok();
          if (options.dropAfterStatus === true) setImmediate(() => socket.destroy());
        } else if (command === 'UID' && args.startsWith('SEARCH')) {
          socket.write('* SEARCH 42\r\n');
          ok();
        } else if (command === 'UID' && args.startsWith('FETCH')) {
          if (/BODY\.PEEK\[\]/.test(args)) {
            // A server that will not give this one original answers NO to the read of it (options.refuseBody, looked at each
            // time it is asked, so that a test can have it give the mail later).
            if (options.refuseBody === true) {
              socket.write(`${tag} NO made-up: this one is not given\r\n`);
              continue;
            }
            const prefix = Buffer.from(`* 1 FETCH (UID 42 BODY[] {${RAW.length}}\r\n`);
            socket.write(Buffer.concat([prefix, RAW, Buffer.from(')\r\n')]));
            ok();
          } else {
            socket.write(`* 1 FETCH (UID 42 FLAGS (\\Seen) RFC822.SIZE ${RAW.length} INTERNALDATE "09-Dec-2026 10:00:00 +0800" ENVELOPE ${ENVELOPE} BODYSTRUCTURE ${BODY})\r\n`);
            ok();
          }
        } else if (command === 'LOGOUT') {
          socket.write('* BYE made-up goodbye\r\n');
          ok();
          socket.end();
        } else {
          socket.write(`${tag} BAD unsupported made-up command\r\n`);
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    host: '127.0.0.1',
    port,
    commands,
    raw: RAW,
    logins: () => logins,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
