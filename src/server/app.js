import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import csrfProtection from '@fastify/csrf-protection';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';

import { sanitizeError } from '../logging/log.js';
import { appendAuditFile, recordAudit } from './audit.js';
import { hashPassword } from './auth/password.js';
import { getSession } from './auth/session.js';
import { createFileCheck } from './read/files.js';
import { createExternalImage, NO_OUTSIDE_PICTURES } from './read/external-image.js';
import { createMailAttachments, NO_MAIL_FILES } from './attach/mail.js';
import { attachRoutes } from './routes/attach.js';
import { authRoutes, SESSION_COOKIE } from './routes/auth.js';
import { askRoutes } from './routes/ask.js';
import { boardRoutes } from './routes/board.js';
import { categoryRoutes } from './routes/categories.js';
import { eventsRoutes } from './routes/events.js';
import { healthRoutes } from './routes/health.js';
import { infoRoutes } from './routes/info.js';
import { mailRoutes, MAIL_TOKEN_ROUTES } from './routes/mail.js';
import { peopleRoutes } from './routes/people.js';
import { searchRoutes } from './routes/search.js';
import { systemRoutes } from './routes/system.js';
import { modelRoutes } from './routes/models.js';
import { todoRoutes } from './routes/todos.js';
import { ruleRoutes } from './routes/rules.js';
import { attachStatic } from './static.js';
import { PERMISSIONS_POLICY, classifyRequest, contentSecurityPolicyDirectives } from './security.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const HEALTH_ROUTE = '/api/health';
/** The only API routes a request may call without a session. */
const ROUTES_WITHOUT_SESSION = new Set([HEALTH_ROUTE, '/api/auth/session', '/api/auth/login']);
const MS_PER_DAY = 86_400_000;
const GLOBAL_REQUESTS_PER_MINUTE = 300;
/** The searches a minute, on their own (the spec's 5.4). */
const SEARCHES_PER_MINUTE = 30;
/** The changes of the asking page a minute, on their own (2026-12-22): a question reads the index and asks a model. */
const ASKS_PER_MINUTE = 30;
/**
 * The two addresses the page reads by itself are not counted in that limit: it reads the overview and the open question
 * again for every turn it is told of, and an owner who asked a few questions in a minute was refused the answer (seen
 * in the walk of 2026-12-22). They are cheap, and the limit of everything still holds them.
 */
const readsOfThePage = (req) => req.method === 'GET';
const BODY_LIMIT_BYTES = 262144;
const CSRF_ERROR_CODES = new Set(['FST_CSRF_MISSING_SECRET', 'FST_CSRF_INVALID_TOKEN']);
/** The code of the error the rate limiter is told to throw. */
const RATE_LIMITED = 'GZT_RATE_LIMITED';
/** What Fastify's validator throws when what a page sent is not what the address takes. */
const VALIDATION_FAILED = 'FST_ERR_VALIDATION';

const pathOf = (url) => url.split('?')[0];

/**
 * A bucket for each address, and for where the request came from. Through the
 * tunnel every request arrives from this machine's own address, so by the
 * address alone anyone out there would be spending the limit of the one at
 * the desk.
 * @param {import('fastify').FastifyRequest} req
 */
const limiterKey = (req) => `${req.gztKind}:${req.gztClientIp ?? req.ip}`;

/**
 * What a limiter throws. Left to itself it throws an error whose answer is
 * written by Fastify, in a shape of its own.
 * @param {unknown} _req
 * @param {{ ttl: number }} context
 */
const rateLimited = (_req, context) => {
  const err = new Error('rate limited');
  err.code = RATE_LIMITED;
  err.statusCode = 429;
  err.retryAfterSec = Math.max(1, Math.ceil(context.ttl / 1000));
  return err;
};

/**
 * Whether a browser asked for a page. A navigation sends `Accept:
 * text/html,…`; a call to the API does not.
 * @param {import('fastify').FastifyRequest} req
 */
const asksForPage = (req) => /(?:^|,)\s*text\/html(?:\s*;|\s*,|\s*$)/i.test(String(req.headers.accept ?? ''));

/**
 * The route the router matched, by its registered pattern ("/api/system/status");
 * undefined when no route answers the address.
 *
 * Every check in front of a route goes by this and by nothing else. The
 * router decodes a path before it matches it, so "/%61pi/system/status" and
 * "/api/system/status" are the same route, while `req.url` keeps the address
 * as it was written. A check that reads `req.url` sees something other than
 * what the route saw, and a request can take the check's side of that
 * difference: read from `req.url`, "/%61pi/system/status" did not look like
 * an API path at all and reached the route without a session.
 */
const matchedRoute = (req) => req.routeOptions?.url;

/** The address a file of an attachment is asked at. */
const FILE_ROUTE = '/api/attach/:id';
/** The address that opens a file of an attachment on this computer. */
const OPEN_FILE_ROUTE = '/api/attach/:id/open-local';

/**
 * Whether a request asks for a file itself, whole or about only. These have
 * the quota of the files (`rateLimit.attachPerMinute`, 900 by default) and
 * spend nothing of the limit of everything: a page asks for a file with every
 * picture it shows, and a feed that scrolls spends hundreds a minute.
 * @param {import('fastify').FastifyRequest} req
 */
// An inline picture of a mail is a file too: a mail with many of them must not spend what every other call lives on.
const asksForFile = (req) => (req.method === 'GET' || req.method === 'HEAD') && (matchedRoute(req) === FILE_ROUTE || MAIL_TOKEN_ROUTES.has(matchedRoute(req)));

/**
 * Whether a request is about a file of an attachment, and so spends the quota
 * of the files: the file itself, whole or about only, or opening it on this
 * computer. What opens a file on this computer is a call like any other too,
 * and is counted by the limit of everything as well.
 * @param {import('fastify').FastifyRequest} req
 */
const asksForAFile = (req) => asksForFile(req) || (req.method === 'POST' && matchedRoute(req) === OPEN_FILE_ROUTE);

/** Whether a value is of the kind a schema names. */
const isOfKind = (kind, value) =>
  kind === 'integer'
    ? Number.isInteger(value)
    : kind === 'number'
      ? typeof value === 'number'
      : kind === 'string'
        ? typeof value === 'string'
        : kind === 'boolean'
          ? typeof value === 'boolean'
          : kind === 'null'
            ? value === null
            : kind === 'array'
              ? Array.isArray(value)
              : kind === 'object'
                ? value !== null && typeof value === 'object' && !Array.isArray(value)
                : true;

/** The kinds a property of a body may be: one, or any of those it is given a choice of. */
const kindsOf = (property) => [].concat(property.anyOf ?? [{ type: property.type }]).flatMap((one) => [].concat(one.type ?? []));

/**
 * In the body of a request a value is what it says it is.
 *
 * The validator makes a number into a string where a string is wanted and a
 * truth into a number where one is: right in an address, where everything is
 * spelled, and wrong in a body, where the page says what it means, and a
 * value of another kind is a mistake to be refused, not guessed at.
 * @param {import('fastify').FastifyRequest} req
 * @param {import('fastify').FastifyReply} reply
 */
async function strictBody(req, reply) {
  if (SAFE_METHODS.has(req.method)) return undefined;
  const properties = req.routeOptions?.schema?.body?.properties;
  if (properties === undefined || req.body === null || typeof req.body !== 'object' || Array.isArray(req.body)) return undefined;
  for (const [name, value] of Object.entries(req.body)) {
    // A name the address does not take is the validator's to refuse.
    const kinds = Object.hasOwn(properties, name) ? kindsOf(properties[name]) : [];
    if (kinds.length > 0 && !kinds.some((kind) => isOfKind(kind, value))) return reply.code(400).send({ error: 'invalid request' });
  }
  return undefined;
}

/**
 * Builds the application. The returned instance is not listening.
 *
 * For every API request the checks run in this order and each one stops the
 * request before the next: the origin rule and the remote rule, the global
 * rate limit, the quota of the files (for a file of an attachment only), the
 * session, the content type, the X-Gzt header, and the CSRF
 * token. So a request that lacks the header is never counted as a guess of
 * the passphrase.
 *
 * @param {{ config: object, db: import('node:sqlite').DatabaseSync, logger: { error: Function },
 *           access: { verify(token: string): Promise<object | null> }, loginGate: object,
 *           now?: () => number, runtime: { version: string, startedAt: number, memwatch: () => string },
 *           staticDir?: string, channels?: () => object[], openInExplorer?: (file: string) => unknown,
 *           hub?: { add(res: object): boolean, publish(event: string, data: unknown): void, size(): number, close(): void },
 *           runSync?: () => Promise<object | null>, externalImages?: { load(url: string): Promise<object> },
 *           engine?: object, reminders?: object, models?: { store: object, chain: object }, asking?: object }} options
 *   `channels` gives the state of each channel's sync, for the system page; without it there are none to show.
 *   `openInExplorer` shows a file in its folder on this computer; a test puts a function of its own in its place.
 *   `hub` is where the events of the workbench are published, and serves the stream of events; `runSync` is what "sync now" asks for.
 *   Without them the two addresses answer 503.
 *   `externalImages` is the proxy of the outside pictures of mail; without it the workbench makes its own, which asks real names.
 *   `models` is the list of the models the system page keeps and the chain that asks them (2026-12-21); without it the addresses that keep the list answer 503.
 *   `asking` is the engine of the asking page (2026-12-22); without it its six addresses answer 503.
 */
export async function buildApp({ config, db, logger, access, loginGate, now = () => Date.now(), runtime, staticDir, channels, openInExplorer, hub, runSync, engine, reminders, externalImages, models, asking }) {
  // What a page sends to an address with a schema is checked against it. A name the address
  // does not take is refused, not dropped in silence: the default of the validator drops it.
  // On close, every connection is ended once the streams of events are (see the preClose hook below):
  // the server's own close leaves a connection that never asked for anything to the one who opened it,
  // and a browser keeps spare connections for the better part of a minute and a half.
  const app = Fastify({
    logger: false,
    trustProxy: false,
    bodyLimit: BODY_LIMIT_BYTES,
    forceCloseConnections: true,
    ajv: { customOptions: { removeAdditional: false } },
  });
  const ttlMs = () => config.session.ttlDays * MS_PER_DAY;
  // The cookie lives as long as the server-side session. Without a lifetime it
  // would be a browser-session cookie, gone the moment the browser is closed,
  // however long the session still had.
  const sessionCookieOptions = { path: '/', secure: true, httpOnly: true, sameSite: 'lax', maxAge: ttlMs() / 1000 };
  const readSession = (req) => getSession(db, req.cookies[SESSION_COOKIE], { ttlMs: ttlMs(), now: now() });
  /**
   * Takes away a session cookie that was sent and names no session the
   * workbench knows: sent again, it would only be refused again.
   */
  const clearSessionCookie = (req, reply) => {
    if (req.cookies[SESSION_COOKIE]) reply.clearCookie(SESSION_COOKIE, sessionCookieOptions);
  };
  /** Refuses a request that has no session. */
  const refuseWithoutSession = (req, reply) => {
    clearSessionCookie(req, reply);
    return reply.code(401).send({ error: 'unauthenticated' });
  };
  // Said to a person who opened the workbench at an address it does not
  // answer to. The right address comes from the configuration, never from the
  // request, which is not to be trusted at this point.
  const localUrl = `http://${config.host}:${config.port}`;
  const REFUSAL_TEXT = {
    'remote access disabled': `工作台只认 ${localUrl} 这一个地址，请用它打开。公网入口没有开。`,
    'access denied': `没有通过身份验证。在这台电脑上请用 ${localUrl} 打开；从别处来，先在 ${config.publicUrl} 重新登录。`,
  };
  /**
   * Refuses a request that is not local. A page navigation gets a sentence a
   * person can read; a call to the API gets the error code. It is the same
   * refusal either way, made before anything of the workbench is reached.
   */
  const refuseRemote = (req, reply, error) => {
    reply.header('cache-control', 'no-store').header('vary', 'accept');
    if (asksForPage(req)) return reply.code(403).type('text/plain; charset=utf-8').send(REFUSAL_TEXT[error]);
    return reply.code(403).send({ error });
  };

  /** Writes a download to the audit. `target` is what was downloaded, by its id: never its name, which may be private. */
  const audit = (req, action, detail = '', target = '') => {
    const entry = {
      at: now(),
      actor: 'user',
      action,
      target: String(target),
      ip: req.gztClientIp ?? req.ip,
      detail: String(detail).slice(0, 200),
    };
    recordAudit(db, entry);
    appendAuditFile(config.audit.dir, entry);
  };

  /**
   * Puts on the bare response what the answer was already given, for an
   * answer that is written on the bare response from here on (a file, a
   * stream): the security headers and the rest.
   *
   * The session cookie is not among what the reply holds: the plugin of the
   * cookies keeps it until it sends, and an answer written on the bare
   * response is never sent by it. So the cookie, which slides with every
   * answer that has a session, is written here as it goes on the wire.
   * @param {import('fastify').FastifyReply} reply
   */
  const carry = (reply) => {
    for (const [name, value] of Object.entries(reply.getHeaders())) reply.raw.setHeader(name, value);
    const session = reply.request.cookies?.[SESSION_COOKIE];
    if (session !== undefined && reply.request.gztSession !== undefined) {
      // Written as the plugin of the cookies writes it: `Max-Age`, then `Path`, `HttpOnly`, `Secure`, `SameSite`.
    reply.raw.setHeader('set-cookie', `${SESSION_COOKIE}=${encodeURIComponent(session)}; Max-Age=${ttlMs() / 1000}; Path=/; HttpOnly; Secure; SameSite=Lax`);
    }
  };

  /** What the route plugins share. */
  const ctx = {
    config,
    db,
    logger,
    now,
    runtime,
    staticDir,
    ttlMs,
    sessionCookieOptions,
    clearSessionCookie,
    audit,
    carry,
    loginGate,
    channels,
    // Whether the file of an attachment is on this computer: asked only of the folders the configuration allows.
    hasFile: createFileCheck({ roots: config.attach?.roots ?? [] }),
    // Where files of attachments may be read from, and how much of one is sent.
    attach: config.attach,
    // The mail's settings, and where the files of mail attachments are: taken out of their originals into a cache.
    mail: config.mail,
    mailFiles: config.mail === undefined ? NO_MAIL_FILES : createMailAttachments({ db, mail: config.mail }),
    // The proxy of the outside pictures of mail: it fetches an address only when a person asked to see it, from a public address only.
    externalImages: externalImages ?? (config.mail === undefined ? NO_OUTSIDE_PICTURES : createExternalImage({ db, config: config.mail, now })),
    openInExplorer,
    hub,
    runSync,
    engine,
    reminders,
    // The list of the models and the chain that asks them: the system page keeps the one and watches the other.
    models,
    // The engine of the asking page: it keeps a turn and answers it in the background.
    asking,
    noAccountHash: hashPassword('gzt: no passphrase is configured'),
  };

  // The streams of events are ended first, and gone from their connections, before any other connection is ended:
  // the last of what they were told must reach the page. Then the server is closed without waiting on anybody.
  if (hub !== undefined) app.addHook('preClose', async () => hub.close());

  app.setErrorHandler((err, req, reply) => {
    if (CSRF_ERROR_CODES.has(err.code)) return reply.code(403).send({ error: 'csrf' });
    // What a page sent is not what the address takes. Said as little as the other refusals do:
    // the validator's own words name what was sent, and that is the page's business to know.
    if (err.code === VALIDATION_FAILED) return reply.code(400).send({ error: 'invalid request' });
    // The rate limiter throws. Its answer is shaped like every other refusal
    // and keeps the limiter's own headers: a person who asked for a page gets
    // a sentence, a call gets the error code.
    if (err.code === RATE_LIMITED) {
      reply.header('cache-control', 'no-store').header('vary', 'accept');
      if (asksForPage(req)) {
        const wait = err.retryAfterSec === undefined ? '一分钟' : `${err.retryAfterSec} 秒`;
        return reply.code(429).type('text/plain; charset=utf-8').send(`请求太频繁：短时间内请求次数太多，${wait}后再试。`);
      }
      return reply.code(429).send({ error: 'rate limited', retryAfterSec: err.retryAfterSec });
    }
    if (err.statusCode && err.statusCode < 500) return reply.send(err);
    logger.error('request failed', { path: pathOf(req.url), error: sanitizeError(err) });
    return reply.code(err.statusCode ?? 500).send({ error: 'internal error' });
  });

  // Security headers are registered first, so even the early refusals below carry them.
  await app.register(helmet, {
    contentSecurityPolicy: { useDefaults: false, directives: contentSecurityPolicyDirectives() },
    referrerPolicy: { policy: ['no-referrer'] },
    frameguard: { action: 'deny' },
  });

  // The policy for what a page may ask of the browser goes with every answer from the first hook on, as the
  // security headers do: so that an answer written on the bare response (a file, a stream) carries it too.
  app.addHook('onRequest', async (req, reply) => {
    reply.header('permissions-policy', PERMISSIONS_POLICY);
  });

  app.addHook('onSend', (req, reply, payload, done) => {
    if (matchedRoute(req)?.startsWith('/api/')) reply.header('cache-control', 'no-store');
    done(null, payload);
  });

  // 1. Origin rule and remote rule.
  app.addHook('onRequest', async (req, reply) => {
    // Only an origin-form target ("/path") is served. An absolute URL or "*"
    // is what a proxy or a scanner writes, never a browser speaking to this
    // server directly; the router would still match the path inside it.
    if (!req.url.startsWith('/')) return reply.code(400).send({ error: 'bad request target' });
    req.gztKind = classifyRequest(req, config);
    // CF-Connecting-IP is trusted only after the access token was verified.
    req.gztClientIp = req.ip;
    if (req.gztKind === 'local' || matchedRoute(req) === HEALTH_ROUTE) return;

    if (!config.publicEntrance.enabled) return refuseRemote(req, reply, 'remote access disabled');

    const maintenanceActive = config.allowLocalUntil !== null && config.allowLocalUntil > now();
    if (maintenanceActive) return;

    const verified = await access.verify(req.headers['cf-access-jwt-assertion']);
    if (!verified) return refuseRemote(req, reply, 'access denied');
    const clientIp = req.headers['cf-connecting-ip'];
    req.gztClientIp = typeof clientIp === 'string' && clientIp.length > 0 ? clientIp : req.ip;
  });

  // 2. Global rate limit, keyed by the address the origin rule settled on.
  await app.register(rateLimit, {
    // The plugin attaches its check to each route as a route-level hook, and
    // those run after every application-level hook. So placed, a request that
    // the session check below refuses was never counted, and an address no
    // route answers was not counted at all. It is attached below as one hook
    // for the whole application instead, right after the origin rule.
    global: false,
    max: GLOBAL_REQUESTS_PER_MINUTE,
    timeWindow: '1 minute',
    keyGenerator: limiterKey,
    // The watchdog asks for the health route every five minutes. From this
    // machine that question is not counted: a health check refused for asking
    // too often would read as a workbench that hangs, and the watchdog would
    // restart a healthy process. From anywhere else it counts like the rest.
    // And a file is not counted either: it has the quota of the files (`asksForFile`).
    allowList: (req) => (req.gztKind === 'local' && matchedRoute(req) === HEALTH_ROUTE) || asksForFile(req),
    errorResponseBuilder: rateLimited,
  });
  app.addHook('onRequest', app.rateLimit());

  // 2b. The quota of the files, beside the limit of everything (the spec's 5.4; `rateLimit.attachPerMinute`, 900 by default).
  //     A page asks for a file with every picture it shows, and a feed that scrolls spends hundreds a minute: so a file
  //     spends nothing of that limit (see the allowList above) and has this quota of its own. What opens a file on this
  //     computer spends both.
  //     It is counted here, before the session is asked for. The plugin attaches its check to each route, and a route is
  //     asked after the hooks of the application: placed there, a file asked for over and over without a session was
  //     refused every time, and by neither limit. So its counter is used by hand, as the plugin itself uses it, in a hook
  //     of the whole application, and what it says of the quota is put on the answer as the plugin puts it.
  // A counter made by hand is given what the quota of everything was given, and that one lets a file through its allowList:
  // said here, that this one lets nothing through.
  const countFile = app.createRateLimit({ max: config.rateLimit.attachPerMinute, timeWindow: '1 minute', keyGenerator: limiterKey, allowList: null });
  app.addHook('onRequest', async (req, reply) => {
    if (!asksForAFile(req)) return;
    // When the quota is spent the count is already nothing: what is said of the quota is the same on every answer.
    const { max, remaining, ttlInSeconds, isExceeded } = await countFile(req);
    reply.header('x-ratelimit-limit', max).header('x-ratelimit-remaining', remaining).header('x-ratelimit-reset', ttlInSeconds);
    if (!isExceeded) return;
    reply.header('retry-after', ttlInSeconds);
    throw rateLimited(req, { ttl: ttlInSeconds * 1000 });
  });

  await app.register(cookie);
  await app.register(csrfProtection, { cookieOpts: { path: '/', httpOnly: true, sameSite: 'lax', secure: true } });

  // 3. Session, content type and X-Gzt header. 4. CSRF token.
  // These hooks sit in the same scope as the routes, so they run for exactly
  // the requests that reach one of these routes, whichever spelling of the
  // address got it there. They run after the hooks above, which the scope
  // inherits.
  await app.register(async (api) => {
    api.addHook('onRequest', async (req, reply) => {
      if (!ROUTES_WITHOUT_SESSION.has(matchedRoute(req))) {
        const session = readSession(req);
        if (!session) {
          // The pictures of a mail are asked for from a sandboxed frame, which has no session. Their address is
          // the only one that takes a resource token in place of a session: it checks the token itself, and
          // answers a request without one exactly as a request without a session is answered.
          if (MAIL_TOKEN_ROUTES.has(matchedRoute(req))) return;
          return refuseWithoutSession(req, reply);
        }
        req.gztSession = session;
        // The session's expiry slides forward with use; the cookie's is made to
        // slide with it, so a browser in regular use never has to sign in again.
        reply.setCookie(SESSION_COOKIE, req.cookies[SESSION_COOKIE], sessionCookieOptions);
      }

      if (SAFE_METHODS.has(req.method)) return;
      const contentType = String(req.headers['content-type'] ?? '').trim();
      if (!/^application\/json(\s*;|$)/i.test(contentType)) return reply.code(415).send({ error: 'json required' });
      if (req.headers['x-gzt'] !== '1') return reply.code(403).send({ error: 'x-gzt header missing' });
    });

    // Before the validator gets to a body and makes a truth into a number.
    api.addHook('preValidation', strictBody);

    api.addHook('onRequest', (req, reply, done) => {
      if (SAFE_METHODS.has(req.method)) return done();
      api.csrfProtection(req, reply, done);
    });

    healthRoutes(api, ctx);
    authRoutes(api, ctx);
    systemRoutes(api, ctx);
    modelRoutes(api, ctx);
    infoRoutes(api, ctx);
    categoryRoutes(api, ctx);
    peopleRoutes(api, ctx);
    todoRoutes(api, ctx);
    // The board: a month of the calendar, one day of it, and the thirty days of its figures (2026-12-22). Read only.
    boardRoutes(api, ctx);
    ruleRoutes(api, ctx);
    eventsRoutes(api, ctx);

    // 5. The search, with a limit of its own beside the one of everything.
    //    It sits in a scope of its own so that only the search is counted in
    //    it, and only once the checks above have let the request through.
    await api.register(async (search) => {
      await search.register(rateLimit, { global: true, max: SEARCHES_PER_MINUTE, timeWindow: '1 minute', keyGenerator: limiterKey, errorResponseBuilder: rateLimited });
      searchRoutes(search, ctx);
    });

    // 5b. The asking page (2026-12-22), with a limit of its own beside the one of everything, as the search: a question
    //     reads the index and asks a model. Thirty changes a minute; what the page reads by itself is not counted.
    await api.register(async (asking) => {
      await asking.register(rateLimit, { global: true, max: ASKS_PER_MINUTE, timeWindow: '1 minute', keyGenerator: limiterKey, allowList: readsOfThePage, errorResponseBuilder: rateLimited });
      askRoutes(asking, ctx);
    });

    // 6. The attachments. Their quota of its own is counted before the session is asked for (`countFile` above):
    //    so a feed that scrolls is answered, and cannot spend what every other call lives on.
    attachRoutes(api, ctx);

    // 7. The page, the original and the inline pictures of a mail. They are read like the attachments, file by
    //    file, from the originals in the mail folder; the pictures of a page are asked for with a resource token.
    mailRoutes(api, ctx);
  });

  const serveFrontEnd = staticDir === undefined ? null : attachStatic(app, { distDir: staticDir });
  app.setNotFoundHandler((req, reply) => {
    // The router decodes a path before it matches it, so "/%61pi/nope" and
    // "/api/nope" end up here alike. Decoded the same way, an address under
    // /api/ that no route answers is still under /api/: it says nothing to a
    // caller without a session.
    let pathname = pathOf(req.url);
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      // a malformed escape; it is no API address
    }
    if (pathname.startsWith('/api/')) {
      if (!readSession(req)) return refuseWithoutSession(req, reply);
      return reply.code(404).send({ error: 'not found' });
    }
    if (serveFrontEnd) return serveFrontEnd(req, reply);
    return reply.code(404).type('text/plain; charset=utf-8').send('not found');
  });

  return app;
}
