import { PassThrough, Readable, Writable } from 'node:stream';

// Consoles for the tests of the hidden prompts (set-password, set-secret), as the person at the window sees them.

/** A screen that keeps what was written to it, and lets a test wait for a line of it. */
function screen() {
  let written = '';
  const waiting = [];
  const output = new Writable({
    write(chunk, _encoding, done) {
      written += chunk.toString();
      for (const check of waiting.splice(0)) check();
      done();
    },
  });
  return {
    output,
    written: () => written,
    /** Resolves once `text` has appeared on the screen. */
    waitFor: (text) =>
      new Promise((resolve) => {
        const check = () => {
          if (written.includes(text)) resolve();
          else waiting.push(check);
        };
        check();
      }),
  };
}

/** A console that is not a terminal, as when the script is run by a test: each `send` delivers one line. */
export function scriptedConsole() {
  const input = new Readable({ read() {} });
  const { output, written, waitFor } = screen();
  return { input, output, written, waitFor, send: (line) => input.push(`${line}\n`), end: () => input.push(null) };
}

/** A terminal as readline sees one: raw-mode input that is a TTY, and a screen. `key` presses keys. */
export function terminal() {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  const { output, written, waitFor } = screen();
  output.isTTY = true;
  output.columns = 80;
  return { input, output, written, waitFor, key: (keys) => input.write(keys) };
}
