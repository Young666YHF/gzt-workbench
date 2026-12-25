// A server on this machine's loopback address, for the tests of the proxy of outside pictures: it answers as the
// test says, and counts what it was asked. No test asks anything outside this computer.
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PIXEL } from './mail-fixtures.js';

/**
 * A throwaway certificate, made for these tests alone, for a name that resolves nowhere: it protects nothing, and
 * no one trusts it but the test that hands it to the proxy. Made with
 * `openssl req -x509 -newkey rsa:2048 -nodes -keyout images-test-key.pem -out images-test-cert.pem -days 3650
 *  -subj "/CN=images.test" -addext "subjectAltName=DNS:images.test"` (good until December 2036).
 */
export const CERT = readFileSync(path.join('test/fixtures/tls/images-test-cert.pem'));
const KEY = readFileSync(path.join('test/fixtures/tls/images-test-key.pem'));

/** A picture of exactly `length` bytes: the made-up pixel, then padding that a browser ignores. */
export const pictureOf = (length) => Buffer.concat([PIXEL, Buffer.alloc(Math.max(0, length - PIXEL.length))]);

/** Answers with these bytes as this type. */
export const picture = (bytes, type = 'image/png') => (req, res) => {
  res.writeHead(200, { 'content-type': type, 'content-length': String(bytes.length) });
  res.end(bytes);
};

/**
 * Starts a server on 127.0.0.1, plain or with the test certificate, and stops it when the test is over.
 * The name it is asked by is `images.test`: reserved, and resolving nowhere, so that a request which reached the
 * server went to the address the test's own resolver gave, and to no second answer.
 * @returns {Promise<{ asked: { path: string, host?: string, name?: string }[], headers: import('node:http').IncomingHttpHeaders[], port: number,
 *            at: (path: string, options?: { secure?: boolean }) => string }>}
 *   `headers` is what each request carried, in the order they came.
 */
export async function serve(t, handler, { secure = false } = {}) {
  const asked = [];
  const headers = [];
  const take = (req, res) => {
    asked.push(secure ? { path: req.url, host: req.headers.host, name: req.socket.servername } : { path: req.url, host: req.headers.host });
    headers.push(req.headers);
    handler(req, res);
  };
  const server = secure ? https.createServer({ cert: CERT, key: KEY }, take) : http.createServer(take);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const port = server.address().port;
  return { asked, headers, port, at: (pathname, { secure: overSecure = secure } = {}) => `${overSecure ? 'https' : 'http'}://images.test:${port}${pathname}` };
}

/** Waits until `ready` says so, and says so itself if it never does. */
export async function settled(ready, ms = 5000) {
  const until = Date.now() + ms;
  while (!ready() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
  if (!ready()) throw new Error('it did not happen within the time given');
}
