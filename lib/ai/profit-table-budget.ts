/**
 * Shared pacing for Deriv account-history requests.
 * `portfolio`, `profit_table` and `statement` share one API rate-limit bucket.
 * All calls from this app must pass through this queue so separate hooks do
 * not unknowingly spend the same account quota at the same time.
 */
let queue: Promise<void> = Promise.resolve();
let nextAllowedAt = 0;
let blockedUntil = 0;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitError(error: unknown): boolean {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : JSON.stringify(error ?? '');
  return /rate.?limit|too many requests|reached the limit|request limit/i.test(message);
}

/** Serializes account-history calls and leaves a generous gap between requests. */
export function sendAccountHistoryRequest<T>(request: () => Promise<T>): Promise<T> {
  const task = queue.then(async () => {
    const allowedAt = Math.max(nextAllowedAt, blockedUntil);
    const delay = allowedAt - Date.now();
    if (delay > 0) await wait(delay);

    nextAllowedAt = Date.now() + 6_000;
    try {
      return await request();
    } catch (error) {
      if (isRateLimitError(error)) {
        blockedUntil = Date.now() + 60_000;
      }
      throw error;
    }
  });

  queue = task.then(() => undefined, () => undefined);
  return task;
}

/** Backwards-compatible alias for the closed-positions hook. */
export const sendProfitTableRequest = sendAccountHistoryRequest;
