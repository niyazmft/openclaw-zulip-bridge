/**
 * Cross-process topic lock (#354).
 *
 * The session queue serializes turns **inside one process** (a `Map` of tails).
 * Two bots or two gateway instances in one topic still interleave turns and
 * harvest history the other is still writing, so this is the portable
 * equivalent of Hermes' `flock`: an `O_EXCL` lockfile (`wx`) with a bounded
 * retry.
 *
 * Invariants:
 * - **best-effort coordination, never a security boundary** — anything that can
 *   write the directory can break the lock, and the lock grants no authority;
 * - **never block indefinitely** — past `waitMs` the run proceeds without the
 *   lock and says so, so a stale lock cannot wedge a topic (the same failure
 *   mode #353 fixed inside one process);
 * - a lock older than `staleMs` is reclaimed, because a crashed process cannot
 *   release one.
 */
import { createHash } from "node:crypto";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_TOPIC_LOCK_WAIT_MS = 10_000;
export const DEFAULT_TOPIC_LOCK_STALE_MS = 60_000;
const RETRY_MIN_MS = 40;
const RETRY_JITTER_MS = 40;

/** Stable, filesystem-safe identity for (realm, stream, topic). */
export function topicLockKey(parts: {
  realm: string;
  streamId: string;
  topic: string;
}): string {
  return createHash("sha256")
    .update(`${parts.realm}\n${parts.streamId}\n${parts.topic}`)
    .digest("hex")
    .slice(0, 40);
}

export type TopicLockLogger = (
  message: string,
  meta?: Record<string, unknown>,
) => void;

/**
 * Runs `run` while holding the lock for `key`, waiting at most `waitMs`.
 *
 * Never throws for lock contention: on timeout it logs and runs anyway.
 * Filesystem errors other than an existing lock surface to the caller, so a
 * broken lock directory is visible instead of silently disabling coordination.
 */
export async function withTopicLock<T>(params: {
  dir: string;
  key: string;
  waitMs?: number;
  staleMs?: number;
  log?: TopicLockLogger;
  run: () => Promise<T>;
}): Promise<T> {
  const lockPath = path.join(params.dir, `${params.key}.lock`);
  const waitMs = params.waitMs ?? DEFAULT_TOPIC_LOCK_WAIT_MS;
  const staleMs = params.staleMs ?? DEFAULT_TOPIC_LOCK_STALE_MS;
  const deadline = Date.now() + waitMs;

  await mkdir(params.dir, { recursive: true, mode: 0o700 });

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let contended = false;
  while (!handle) {
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      contended = true;

      // A crashed holder cannot release its lock: reclaim a stale one.
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > staleMs) {
          params.log?.("zulip topic lock reclaimed after stale timeout", {
            key: params.key,
            ageMs: Date.now() - info.mtimeMs,
          });
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch {
        // The holder released it between open() and stat(); retry immediately.
        continue;
      }

      if (Date.now() >= deadline) {
        params.log?.("zulip topic lock wait bound reached; running without it", {
          key: params.key,
          waitMs,
        });
        return params.run();
      }
      const delay = RETRY_MIN_MS + Math.floor(Math.random() * RETRY_JITTER_MS);
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }

  if (contended) {
    params.log?.("zulip topic lock acquired after waiting", { key: params.key });
  }

  // Write an owner token and heartbeat the mtime. Without a heartbeat, any run
  // longer than `staleMs` (60 s by default) was treated as crashed and stolen
  // by the next process; on release the old holder then deleted whatever lock
  // was at the path, admitting a third process (#385).
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    await handle.writeFile(token, "utf8");
  } catch (err) {
    await handle.close().catch(() => undefined);
    await unlink(lockPath).catch(() => undefined);
    throw err;
  }
  const heartbeatMs = Math.max(20, Math.floor(staleMs / 3));
  const heartbeat = setInterval(() => {
    void handle.utimes(new Date(), new Date()).catch(() => undefined);
  }, heartbeatMs);

  try {
    return await params.run();
  } finally {
    clearInterval(heartbeat);
    await handle.close().catch(() => undefined);
    // Release only a lock this process still owns. An unconditional unlink
    // deleted a reclaimer's lock, so two later holders could both enter.
    const current = await readFile(lockPath, "utf8").catch(() => undefined);
    if (current === token) {
      await unlink(lockPath).catch(() => undefined);
    }
  }
}
