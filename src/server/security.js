import { ConfigError } from './config.js';

/** Every spelling of "this connection came from this machine". */
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::ffff:127.0.0.1', '::1']);

/**
 * Decides whether a request reached us through the local entrance.
 * Only a connection from the loopback address whose Host header is exactly
 * `127.0.0.1:<port>` counts as local. Everything else is remote and has to
 * pass the remote rule, whatever headers it carries.
 * @param {import('fastify').FastifyRequest} req
 * @param {{ port: number }} config
 * @returns {'local' | 'remote'}
 */
export function classifyRequest(req, config) {
  const fromLoopback = LOOPBACK_ADDRESSES.has(req.ip);
  return fromLoopback && req.headers.host === `127.0.0.1:${config.port}` ? 'local' : 'remote';
}

/**
 * Refuses to run on any binding but the loopback address.
 * @param {{ address?: string } | null} address what `server.address()` returned
 * @throws {ConfigError} naming 127.0.0.1 for any other address
 */
export function assertLoopbackBound(address) {
  if (!address || address.address !== '127.0.0.1') {
    throw new ConfigError(`the server must be bound to 127.0.0.1, got ${address ? address.address : 'nothing'}`);
  }
}

/** The Content-Security-Policy the spec fixes: this site only, never framed. */
export function buildContentSecurityPolicy() {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

/** The same policy, in the object form helmet takes. */
export function contentSecurityPolicyDirectives() {
  /** @type {Record<string, string[]>} */
  const directives = {};
  for (const directive of buildContentSecurityPolicy().split('; ')) {
    const [name, ...values] = directive.split(' ');
    directives[name] = values;
  }
  return directives;
}

/** Every browser feature is switched off; this app uses none of them. */
export const PERMISSIONS_POLICY = [
  'accelerometer=()', 'autoplay=()', 'camera=()', 'display-capture=()', 'encrypted-media=()',
  'fullscreen=()', 'geolocation=()', 'gyroscope=()', 'magnetometer=()', 'microphone=()',
  'midi=()', 'payment=()', 'picture-in-picture=()', 'screen-wake-lock=()', 'usb=()',
  'xr-spatial-tracking=()',
].join(', ');
