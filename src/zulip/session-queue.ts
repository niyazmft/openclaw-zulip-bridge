/**
 * Per-session dispatch queue (#297 follow-up).
 *
 * OpenClaw serializes runs **per session** (one Zulip topic, or one DM = one
 * session) and decides what to do with a message that arrives mid-run via
 * `messages.queue.mode`:
 *
 *   - `steer` (the host default) pushes it *into* the running turn;
 *   - `followup` waits until the run finishes;
 *   - `collect` waits and batches;
 *   - `interrupt` aborts the run.
 *
 * For a room with two people that default is wrong: teammate B's message
 * redirects teammate A's in-flight work. Both reference implementations we
 * compared behave like `followup` — OpenClaw's own Slack model serializes per
 * thread, and Buzz explicitly queues `@mention`s per channel with *"at most one
 * prompt in-flight per channel; subsequent @mentions queue until the agent
 * responds"*.
 *
 * The per-channel host knob (`messages.queue.byChannel.<channel>`) cannot be
 * used from a third-party channel: the host rejects an unknown channel id as
 * `Unrecognized key: "zulip"`. A per-message override is not exposed to channel
 * plugins either (`queueModeOverride` exists only on the host's internal /
 * gateway chat-send path). So the plugin queues **before** handing the message
 * to the host: the host then never sees two concurrent turns for one session,
 * which gives `followup` semantics for Zulip only, with nothing for a user to
 * type and no effect on other channels.
 *
 * Queuing here is what also makes the wait *visible*: because we know a message
 * is waiting, we can mark it (the `onQueued` hook adds a ⏳ reaction) instead of
 * leaving the person staring at silence — Zulip has no "queued input" surface.
 *
 * Failure policy: a capped queue **never drops a message**. Past the cap the
 * task is dispatched immediately (degrading to the host's own behaviour for
 * that one message, and reported through `onCapReached`) rather than being
 * silently discarded.
 *
 * Stall bound (#353): a task whose promise never settles would otherwise wedge
 * its session forever — every later message queues behind it and never runs.
 * After `maxActiveSeconds` the tail gate opens so the **followers** proceed;
 * the original task is not cancelled and its own promise still settles for its
 * caller. A stall never swallows a task's result or error.
 */

export type QueueMode = "off" | "followup";

export type SessionQueueConfig = {
  mode: QueueMode;
  /** Max messages waiting behind an active run for one session. */
  cap: number;
  /**
   * Release a session whose run has been active this long (#353). A task whose
   * promise never settles would otherwise wedge its topic forever: every later
   * message queues behind it and never runs.
   */
  maxActiveSeconds?: number;
};

/** Injectable clock/timers so the stall bound is testable without sleeping. */
export type QueueScheduler = {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
};

const defaultQueueScheduler: QueueScheduler = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
};

export type SessionQueueInput = {
  queueMode?: string;
  queueCap?: number;
  queueMaxActiveSeconds?: number;
};

export const DEFAULT_QUEUE_CAP = 20;
export const MAX_QUEUE_CAP = 500;
export const DEFAULT_QUEUE_MAX_ACTIVE_SECONDS = 1800;
export const MIN_QUEUE_MAX_ACTIVE_SECONDS = 30;
export const MAX_QUEUE_MAX_ACTIVE_SECONDS = 86_400;

/** Optional cross-process wrapper (e.g. a topic lock) around one turn (#354). */
export type SessionQueueWrap = <T>(
  sessionKey: string,
  run: () => Promise<T>,
) => Promise<T>;

export type SessionQueueHooks = {
  /** A message was queued behind an active run (`waiting` includes it). */
  onQueued?: (info: { sessionKey: string; waiting: number }) => void;
  /** A queued message's turn has come; the run is about to start. */
  onDequeued?: (info: { sessionKey: string }) => void;
  /** The queue was full, so this message was dispatched immediately. */
  onCapReached?: (info: { sessionKey: string; waiting: number; cap: number }) => void;
  /** A run outlived the stall bound, so its followers were released (#353). */
  onStalled?: (info: { sessionKey: string; activeSeconds: number }) => void;
  /** A queued turn was dropped instead of started because the queue shut down. */
  onCancelled?: (info: { sessionKey: string; waiting: number }) => void;
};

/** Thrown to a queued caller whose turn was cancelled at shutdown. */
export class DispatchCancelledError extends Error {
  constructor() {
    super("Zulip session queue is shutting down; the queued turn was not started.");
    this.name = "DispatchCancelledError";
  }
}

export function resolveSessionQueueConfig(input?: SessionQueueInput): SessionQueueConfig {
  const mode: QueueMode = input?.queueMode === "followup" ? "followup" : "off";
  const rawCap = input?.queueCap;
  const cap =
    typeof rawCap === "number" && Number.isFinite(rawCap)
      ? Math.min(Math.max(Math.round(rawCap), 1), MAX_QUEUE_CAP)
      : DEFAULT_QUEUE_CAP;
  const rawMaxActive = input?.queueMaxActiveSeconds;
  const maxActiveSeconds =
    typeof rawMaxActive === "number" && Number.isFinite(rawMaxActive)
      ? Math.min(
          Math.max(Math.round(rawMaxActive), MIN_QUEUE_MAX_ACTIVE_SECONDS),
          MAX_QUEUE_MAX_ACTIVE_SECONDS,
        )
      : DEFAULT_QUEUE_MAX_ACTIVE_SECONDS;
  return { mode, cap, maxActiveSeconds };
}

/**
 * Serializes tasks per session key.
 *
 * `run` resolves/rejects with the task's own result, so callers keep their
 * error handling (the monitor uses the dispatch result to decide terminal
 * status) — queuing must never swallow an error.
 */
export class SessionDispatchQueue {
  private readonly mode: QueueMode;
  private readonly cap: number;
  private readonly maxActiveMs: number;
  private readonly scheduler: QueueScheduler;
  private readonly hooks: SessionQueueHooks;
  private readonly wrap?: SessionQueueWrap;
  private readonly log?: (message: string, meta?: Record<string, unknown>) => void;
  /** Resolves when the session's most recently accepted task finishes. */
  private readonly tails = new Map<string, Promise<void>>();
  private readonly waiting = new Map<string, number>();
  private closed = false;

  constructor(opts: {
    config?: SessionQueueConfig;
    hooks?: SessionQueueHooks;
    log?: SessionDispatchQueue["log"];
    scheduler?: QueueScheduler;
    /** Cross-process coordination (topic lock), applied around each turn. */
    wrap?: SessionQueueWrap;
  }) {
    const config = opts.config ?? {
      mode: "off",
      cap: DEFAULT_QUEUE_CAP,
      maxActiveSeconds: DEFAULT_QUEUE_MAX_ACTIVE_SECONDS,
    };
    this.mode = config.mode;
    this.cap = config.cap;
    this.maxActiveMs =
      (config.maxActiveSeconds ?? DEFAULT_QUEUE_MAX_ACTIVE_SECONDS) * 1000;
    this.scheduler = opts.scheduler ?? defaultQueueScheduler;
    this.hooks = opts.hooks ?? {};
    this.wrap = opts.wrap;
    this.log = opts.log;
  }

  /** Runs one task through the optional cross-process wrapper. */
  private invoke<T>(sessionKey: string, task: () => Promise<T>): Promise<T> {
    return this.wrap ? this.wrap(sessionKey, task) : task();
  }

  /** Number of messages waiting behind a run for this session. */
  waitingCount(sessionKey: string): number {
    return this.waiting.get(sessionKey) ?? 0;
  }

  async run<T>(
    sessionKey: string,
    task: () => Promise<T>,
    /** Per-call hooks, e.g. to mark *this* message as waiting. Override the instance hooks. */
    callHooks?: SessionQueueHooks,
  ): Promise<T> {
    const onQueued = callHooks?.onQueued ?? this.hooks.onQueued;
    const onDequeued = callHooks?.onDequeued ?? this.hooks.onDequeued;
    const onCapReached = callHooks?.onCapReached ?? this.hooks.onCapReached;
    const onCancelled = callHooks?.onCancelled ?? this.hooks.onCancelled;

    if (this.closed) {
      onCancelled?.({ sessionKey, waiting: this.waitingCount(sessionKey) });
      throw new DispatchCancelledError();
    }
    if (this.mode === "off") {
      return this.invoke(sessionKey, task);
    }

    const previous = this.tails.get(sessionKey);
    if (!previous) {
      return this.start(sessionKey, task);
    }

    const waiting = (this.waiting.get(sessionKey) ?? 0) + 1;
    this.waiting.set(sessionKey, waiting);
    if (waiting > this.cap) {
      // Never drop a message: dispatch immediately instead. Degrades to the
      // host's behaviour for this message only, and says so.
      this.waiting.set(sessionKey, waiting - 1);
      this.log?.("zulip session queue at capacity; dispatching immediately", {
        sessionKey,
        waiting: waiting - 1,
        cap: this.cap,
      });
      onCapReached?.({ sessionKey, waiting: waiting - 1, cap: this.cap });
      return this.start(sessionKey, task);
    }

    onQueued?.({ sessionKey, waiting });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Chain onto the tail **at enqueue time**, not after the wait: reading the
    // tail later would make two followers wait on the same predecessor and then
    // run concurrently, breaking FIFO.
    const chained = (async () => {
      try {
        await previous;
      } finally {
        const remaining = Math.max(0, (this.waiting.get(sessionKey) ?? 1) - 1);
        if (remaining > 0) this.waiting.set(sessionKey, remaining);
        else this.waiting.delete(sessionKey);
      }
      if (this.closed) {
        // The gateway is stopping: do not start a queued turn that would be
        // abandoned mid-flight. The caller releases its dedupe claim so the
        // message can be processed after the restart (#372).
        onCancelled?.({ sessionKey, waiting });
        throw new DispatchCancelledError();
      }
      onDequeued?.({ sessionKey });
      // Arm the stall bound when this follower *starts*, not when it was
      // enqueued: a message that waited 25 minutes must still get its own
      // window, and its gate must not already be open.
      let result: Promise<T>;
      try {
        result = this.invoke(sessionKey, task);
      } catch (err) {
        result = Promise.reject(err);
      }
      this.armStall(sessionKey, result, release!);
      return result;
    })();
    // The tail is registered **now** (FIFO invariant): a second follower must
    // chain onto this message, not onto the run it is waiting for. The gate
    // stays unopened until the task actually starts, so a long wait does not
    // consume this task's stall window.
    // Followers wait on a settled gate only: a task's rejection must reach its
    // own caller, never the next message in line.
    const tail = Promise.race([chained, gate]).then(
      () => undefined,
      () => undefined,
    );
    this.setTail(sessionKey, tail);
    return chained;
  }

  private start<T>(sessionKey: string, task: () => Promise<T>): Promise<T> {
    let result: Promise<T>;
    try {
      result = this.invoke(sessionKey, task);
    } catch (err) {
      // A synchronous throw must not poison the session's chain.
      result = Promise.reject(err);
    }
    const gate = new Promise<void>((release) => {
      this.armStall(sessionKey, result, release);
    });
    this.setTail(
      sessionKey,
      Promise.race([result, gate]).then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }

  /** Total turns waiting behind an active run across every session. */
  waitingCountAll(): number {
    let total = 0;
    for (const count of this.waiting.values()) total += count;
    return total;
  }

  /**
   * Stop starting queued turns and wait (bounded) for active ones.
   *
   * A graceful gateway stop used to abandon both in-flight and queued turns
   * silently: the queued ones had already claimed their dedupe key, so after a
   * restart they were dropped as duplicates and never answered (#372). This
   * waits up to `timeoutMs` for active sessions, cancels anything still
   * queued, and reports what remained.
   */
  async shutdown(timeoutMs = 5000): Promise<{ pending: number; timedOut: boolean }> {
    this.closed = true;
    const tails = [...this.tails.values()];
    if (tails.length === 0) return { pending: this.waitingCountAll(), timedOut: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      // Deliberately **not** unref'd: the caller awaits this bound, and on
      // Node 22 an unref'd timer lets the event loop resolve while the promise
      // is still pending (the test runner reports that as a cancelled test).
      timer = setTimeout(() => resolve("timeout"), Math.max(1, timeoutMs));
    });
    const settled = Promise.all(tails.map((tail) => tail.catch(() => undefined))).then(
      () => "settled" as const,
    );
    const outcome = await Promise.race([settled, timeout]);
    if (timer) clearTimeout(timer);
    return { pending: this.waitingCountAll(), timedOut: outcome === "timeout" };
  }

  /** Opens the session's tail gate after the run outlives the stall bound. */
  private armStall(sessionKey: string, result: Promise<unknown>, release: () => void): void {
    const activeSince = this.scheduler.now();
    const timer = this.scheduler.setTimeout(() => {
      const activeSeconds = Math.max(
        1,
        Math.round((this.scheduler.now() - activeSince) / 1000),
      );
      this.log?.("zulip session queue released a stalled run", {
        sessionKey,
        activeSeconds,
      });
      this.hooks.onStalled?.({ sessionKey, activeSeconds });
      release();
    }, this.maxActiveMs);
    // Never let the stall bound keep the process (or a test runner) alive.
    (timer as { unref?: () => void }).unref?.();
    void result
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => this.scheduler.clearTimeout(timer));
  }

  /** Registers `tail` so later arrivals queue behind it. */
  private setTail(sessionKey: string, tail: Promise<void>): void {
    this.tails.set(sessionKey, tail);
    void tail.then(() => {
      // Only clear if nothing newer took over the slot.
      if (this.tails.get(sessionKey) === tail) {
        this.tails.delete(sessionKey);
        this.waiting.delete(sessionKey);
      }
    });
  }
}
