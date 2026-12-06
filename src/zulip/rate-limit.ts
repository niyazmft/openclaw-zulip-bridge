/**
 * Per-sender rate limiting, shared by every inbound turn.
 *
 * The limiter used to live inline in `processMessage`, so only plain messages
 * were counted. A reaction trigger called `handleMessage` directly — bypassing
 * it entirely — while three places (a comment, a UI hint and `AGENTS.md`)
 * claimed the per-sender budget applied (#337). Extracting it makes one gate
 * for both callers and gives the window logic a unit-testable seam.
 *
 * Ordering matters: the limiter must run **before** `sessionDispatchQueue`, so a
 * queued message is not counted twice (once on arrival, once on dispatch).
 */

export type SenderRateLimitVerdict = {
  allowed: boolean;
  /** Messages seen in the current window, including this one. */
  count: number;
  /** The configured ceiling; `0` disables limiting. */
  limit: number;
};

export type SenderRateLimiter = {
  readonly maxRate: number;
  /** Records one inbound turn for `senderId` and says whether it may proceed. */
  check(senderId: string): SenderRateLimitVerdict;
};

const WINDOW_MS = 60_000;
/** Beyond this many tracked senders, expired windows are swept (#348). */
const MAX_TRACKED_SENDERS = 10_000;

/**
 * Creates a sliding-window limiter keyed by sender.
 *
 * `now` is injectable so tests do not sleep; production uses the wall clock.
 */
export function createSenderRateLimiter(opts: {
  maxRate: number;
  now?: () => number;
}): SenderRateLimiter {
  const maxRate = Number.isFinite(opts.maxRate) ? Math.max(0, Math.floor(opts.maxRate)) : 0;
  const now = opts.now ?? Date.now;
  const counts = new Map<string, number>();
  const windowStartedAt = new Map<string, number>();

  return {
    maxRate,
    check(senderId: string): SenderRateLimitVerdict {
      if (!senderId || maxRate <= 0) {
        return { allowed: true, count: 0, limit: maxRate };
      }
      const at = now();
      const lastReset = windowStartedAt.get(senderId) ?? 0;
      if (at - lastReset > WINDOW_MS) {
        counts.set(senderId, 1);
        windowStartedAt.set(senderId, at);
        return { allowed: true, count: 1, limit: maxRate };
      }
      const count = (counts.get(senderId) ?? 0) + 1;
      counts.set(senderId, count);
      if (counts.size > MAX_TRACKED_SENDERS) {
        // Drop every sender whose window has expired; the map is otherwise an
        // unbounded per-person log on a long-lived gateway.
        for (const [key, startedAt] of windowStartedAt) {
          if (at - startedAt > WINDOW_MS) {
            windowStartedAt.delete(key);
            counts.delete(key);
          }
        }
      }
      return { allowed: count <= maxRate, count, limit: maxRate };
    },
  };
}
