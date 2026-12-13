import fs from "node:fs/promises";
import { writeStateFile } from "./fs-utils.js";
import path from "node:path";
import type { PluginRuntime } from "openclaw/plugin-sdk/channel-core";
import { resolveZulipStatePath } from "./data-dir.js";

export type DedupeStoreOpts = {
  accountId: string;
  runtime: PluginRuntime;
  ttlMs: number;
  maxSize: number;
};

const SAVE_DEBOUNCE_MS = 5000; // Save at most once every 5 seconds

export class ZulipDedupeStore {
  private accountId: string;
  private runtime: PluginRuntime;
  private ttlMs: number;
  private maxSize: number;
  private cache = new Map<string, number>();
  private persistenceDirChecked = false;
  // ⚡ Bolt: Simple timeout-based debounce - no promises to avoid memory leaks
  private dirty = false;
  private saveTimeout: NodeJS.Timeout | null = null;

  constructor(opts: DedupeStoreOpts) {
    this.accountId = opts.accountId;
    this.runtime = opts.runtime;
    this.ttlMs = opts.ttlMs;
    this.maxSize = opts.maxSize;
  }

  private getPersistencePath(): string {
    const safeAccountId = this.accountId.replace(/[^a-z0-9]/gi, "_");
    // Shared resolver so dedupe/queue/audit agree on one directory
    // (see ./data-dir.ts for the Termux/container rationale).
    return resolveZulipStatePath(this.runtime, `zulip_dedupe_${safeAccountId}.json`);
  }

  /**
   * Loads the persisted dedupe state from disk.
   */
  async load(): Promise<void> {
    try {
      const p = this.getPersistencePath();
      const data = await fs.readFile(p, "utf8");
      const entries = JSON.parse(data) as [string, number][];
      this.cache = new Map(entries);
      this.prune(Date.now());
    } catch (err) {
      // Ignore errors (file not found, etc.)
    }
  }

  /**
   * Saves the current dedupe state to disk.
   */
  async save(): Promise<void> {
    try {
      const p = this.getPersistencePath();
      if (!this.persistenceDirChecked) {
        await fs.mkdir(path.dirname(p), { recursive: true }).catch(() => {});
        this.persistenceDirChecked = true;
      }
      const entries = Array.from(this.cache.entries());
      await writeStateFile(p, JSON.stringify(entries));
      this.dirty = false;
    } catch (err) {
      this.runtime.error?.(
        `zulip dedupe store [${this.accountId}]: failed to save: ${String(err)}`,
      );
    }
  }

  /**
   */
  private scheduleSave(): void {
    this.dirty = true;

    // Clear existing timeout and schedule new one
    if (this.saveTimeout) {
      clearTimeout(this.saveTimeout);
    }

    this.saveTimeout = setTimeout(() => {
      this.saveTimeout = null;
      void this.save();
    }, SAVE_DEBOUNCE_MS);
  }

  /**
   */
  async flush(): Promise<void> {
    if (this.saveTimeout) {
      clearTimeout(this.saveTimeout);
      this.saveTimeout = null;
    }
    if (this.dirty) {
      await this.save();
    }
  }

  /**
   * Checks if a key has been seen recently.
   * Returns true if it was already in the cache (and not expired), false otherwise.
   * If it's a new key, it's added to the cache and persisted (debounced).
   */
  async check(key: string, now = Date.now()): Promise<boolean> {
    if (!key) {
      return false;
    }

    const existing = this.cache.get(key);
    if (existing !== undefined && (this.ttlMs <= 0 || now - existing < this.ttlMs)) {
      this.touch(key, now);
      return true;
    }

    this.touch(key, now);
    this.prune(now);
    // Don't await - let it run in background with debounce
    this.scheduleSave();
    return false;
  }

  /**
   * Non-mutating duplicate check. Lets a caller short-circuit expensive work
   * (the reaction path resolves a user and a message over the API before the
   * normal dedupe check) without claiming the key, so the real claim still
   * happens on the path that dispatches.
   */
  has(key: string, now = Date.now()): boolean {
    if (!key) return false;
    const seen = this.cache.get(key);
    return seen !== undefined && (this.ttlMs <= 0 || now - seen < this.ttlMs);
  }

  /**
   * Forget a key that was claimed but never turned into a run (a queued turn
   * cancelled at shutdown, #372). Persisted on the normal debounce so a restart
   * can process the message again instead of dropping it as a duplicate.
   */
  release(key: string): void {
    if (!key) return;
    if (this.cache.delete(key)) {
      this.scheduleSave();
    }
  }

  private touch(key: string, now: number) {
    this.cache.delete(key);
    this.cache.set(key, now);
  }

  private prune(now: number) {
    const cutoff = this.ttlMs > 0 ? now - this.ttlMs : undefined;
    if (cutoff !== undefined) {
      for (const [entryKey, entryTs] of this.cache.entries()) {
        if (entryTs < cutoff) {
          this.cache.delete(entryKey);
        } else {
          // Entries are ordered by insertion/touch, so we can break early.
          break;
        }
      }
    }

    if (this.maxSize > 0) {
      while (this.cache.size > this.maxSize) {
        const oldestKey = this.cache.keys().next().value as string | undefined;
        if (oldestKey === undefined) {
          break;
        }
        this.cache.delete(oldestKey);
      }
    }
  }
}
