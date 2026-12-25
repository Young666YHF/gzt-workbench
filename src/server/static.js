import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import fastifyStatic from '@fastify/static';

const IMMUTABLE_MAX_AGE = '365 days';
const NO_BUILD_MESSAGE = '前端还没有构建：在项目根目录运行 scripts\\build.ps1';

const isReadMethod = (method) => method === 'GET' || method === 'HEAD';

/**
 * The files of the build the pages ask for by a fixed name (everything else
 * is hashed or the shell), each with the caching that suits it: the manifest
 * and the service worker are asked for as they are (a browser would keep an
 * old worker for a day otherwise); the icons change with the mark alone.
 */
const NAMED = [
  { route: '/manifest.webmanifest', type: 'application/manifest+json; charset=utf-8', cacheControl: 'no-cache' },
  { route: '/sw.js', type: 'text/javascript; charset=utf-8', cacheControl: 'no-cache' },
  { route: '/icons/icon-192.png', type: 'image/png', cacheControl: 'public, max-age=2592000' },
  { route: '/icons/icon-512.png', type: 'image/png', cacheControl: 'public, max-age=2592000' },
];

/**
 * Serves the built front-end from `distDir` and returns the function that
 * answers with it.
 *
 * - Files under /assets/ (hashed names) are cached for a year, immutable.
 * - The manifest, the service worker and the two icons are served when the
 *   build has them (`NAMED`), each with its own caching; without them, 404.
 * - Every other GET that is not an API path and does not name a file answers
 *   with index.html, never cached, so the app's own routes work on a refresh.
 *   A file that is not there (favicon.ico, a missing asset) answers 404.
 * - Without a build the pages answer 503 with a note saying how to build.
 *
 * Static files need no session; the origin rule applies to them like to
 * everything else.
 *
 * @param {import('fastify').FastifyInstance} app
 * @param {{ distDir: string }} options
 * @returns {(req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => Promise<unknown>} the handler for addresses that are not API paths
 */
export function attachStatic(app, { distDir }) {
  const built = existsSync(path.join(distDir, 'index.html'));
  const assetsDir = path.join(distDir, 'assets');
  if (built && existsSync(assetsDir)) {
    app.register(fastifyStatic, {
      root: assetsDir,
      prefix: '/assets/',
      cacheControl: true,
      maxAge: IMMUTABLE_MAX_AGE,
      immutable: true,
    });
  } else if (built) {
    // A build without hashed files has nothing to serve from a folder. The
    // plugin is registered for reply.sendFile alone, which the shell needs.
    app.register(fastifyStatic, { root: distDir, serve: false });
  }

  for (const { route, type, cacheControl } of NAMED) {
    app.get(route, (req, reply) => {
      // Looked for as it is asked for, not when the workbench started: a build that came since is served too.
      const target = path.join(distDir, route.slice(1));
      if (!existsSync(target)) return reply.code(404).type('text/plain; charset=utf-8').send('not found');
      return reply.header('cache-control', cacheControl).type(type).send(createReadStream(target));
    });
  }

  return (req, reply) => {
    const pathname = req.url.split('?')[0];
    // Only app routes get the shell. A path that names a file is a missing file.
    const looksLikeFile = path.extname(pathname) !== '';
    if (isReadMethod(req.method) && !looksLikeFile) {
      if (!built) return reply.code(503).type('text/plain; charset=utf-8').send(NO_BUILD_MESSAGE);
      reply.header('cache-control', 'no-store');
      return reply.sendFile('index.html', { root: distDir, cacheControl: false });
    }
    return reply.code(404).type('text/plain; charset=utf-8').send('not found');
  };
}
