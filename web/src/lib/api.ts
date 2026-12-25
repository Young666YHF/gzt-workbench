/**
 * Every call to the workbench API goes through here.
 *
 * All requests carry the X-Gzt header the server insists on. A request that
 * changes something (a POST, a PATCH, a DELETE) also carries JSON and the
 * CSRF token from GET /api/auth/session, and sends `{}` when it has nothing
 * to say: the server answers 415 to a change that does not come as JSON.
 */

/** A refusal other than "no session". `code` is the server's `error` field, '' when it sent none. */
export class ApiError extends Error {
  status: number;
  code: string;
  retryAfterSec?: number;

  constructor(status: number, code: string, retryAfterSec?: number) {
    super(code ? `${status} ${code}` : String(status));
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

/** The server answered 401. `code` tells "bad passphrase" (login) from "unauthenticated" (no session). */
export class NotAuthenticatedError extends ApiError {
  constructor(code: string) {
    super(401, code);
    this.name = 'NotAuthenticatedError';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** One of the four ways of asking; every one but GET changes something. */
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

/** What a call may be told besides what it carries: a signal that gives it up. A call given up on ends in an AbortError, which is no failure of the workbench. */
export type Asking = { signal?: AbortSignal };

async function request<T>(method: Method, path: string, body?: unknown, csrfToken?: string, asking: Asking = {}): Promise<T> {
  const headers: Record<string, string> = { 'X-Gzt': '1' };
  const changes = method !== 'GET';
  if (changes) {
    headers['Content-Type'] = 'application/json';
    headers['x-csrf-token'] = csrfToken ?? '';
  }
  const res = await fetch(path, {
    method,
    headers,
    body: changes ? JSON.stringify(body ?? {}) : undefined,
    credentials: 'same-origin',
    cache: 'no-store',
    signal: asking.signal,
  });

  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // an empty or non-JSON body: the status alone says what happened
  }
  const code = isRecord(data) && typeof data.error === 'string' ? data.error : '';
  if (res.status === 401) throw new NotAuthenticatedError(code);
  if (!res.ok) {
    const retryAfterSec = isRecord(data) && typeof data.retryAfterSec === 'number' ? data.retryAfterSec : undefined;
    throw new ApiError(res.status, code, retryAfterSec);
  }
  return data as T;
}

export function apiGet<T>(path: string): Promise<T> {
  return request<T>('GET', path);
}

/** Asks the workbench something in the body (a search, a sign-in). `asking` may give the call up. */
export function apiPost<T>(path: string, body: unknown, csrfToken: string, asking: Asking = {}): Promise<T> {
  return request<T>('POST', path, body, csrfToken, asking);
}

export function apiPatch<T>(path: string, body: unknown, csrfToken: string): Promise<T> {
  return request<T>('PATCH', path, body, csrfToken);
}

/** Removes something: a star. The body is empty, and JSON all the same. */
export function apiDelete<T>(path: string, csrfToken: string): Promise<T> {
  return request<T>('DELETE', path, undefined, csrfToken);
}
