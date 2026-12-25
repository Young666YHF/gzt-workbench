const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 300_000;
const RESET_AFTER_MS = 900_000;

/** Thrown by assertAllowed() while a delay is in force. */
export class LoginDelayedError extends Error {
  /** @param {number} retryAfterMs */
  constructor(retryAfterMs) {
    super(`login delayed for ${retryAfterMs} ms`);
    this.name = 'LoginDelayedError';
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * One fixed delay bucket for login attempts: the spec forbids keying it by
 * anything the client sends. Each failure doubles the delay (1 s up to 5 min).
 * Fifteen minutes without a failure, or one success, starts the count over.
 * There is no hard lock-out.
 *
 * @param {{ now: () => number }} options
 */
export function createLoginGate({ now }) {
  let failures = 0;
  let lastFailureAt = -Infinity;
  let delayedUntil = 0;

  // Failures older than a reset window no longer count towards the doubling.
  const forgetStaleFailures = (at) => {
    if (failures > 0 && at - lastFailureAt >= RESET_AFTER_MS) failures = 0;
  };

  const delayMs = () => {
    const at = now();
    forgetStaleFailures(at);
    return Math.max(0, delayedUntil - at);
  };

  return {
    /** Records a failure and returns the delay now in force. */
    registerFailure() {
      const at = now();
      forgetStaleFailures(at);
      failures += 1;
      const delay = Math.min(BASE_DELAY_MS * 2 ** (failures - 1), MAX_DELAY_MS);
      delayedUntil = at + delay;
      lastFailureAt = at;
      return delay;
    },
    registerSuccess() {
      failures = 0;
    },
    delayMs,
    /** Throws LoginDelayedError while a delay is in force. */
    assertAllowed() {
      const left = delayMs();
      if (left > 0) throw new LoginDelayedError(left);
    },
  };
}
