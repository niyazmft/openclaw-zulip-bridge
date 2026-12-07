/**
 * Sticky topic engagement (#349).
 *
 * A stream conversation is not conversable with a mention-only gate: the bot
 * answers one question and then goes silent until it is mentioned again. After a
 * mention, later messages in the same topic (or from the same person, per scope)
 * dispatch without a re-mention until an idle TTL.
 *
 * Invariants (mirroring #333):
 * - **Never an authorisation bypass.** Engagement only clears the *mention*
 *   gate; `decidePolicy`, the static and persisted allowlists, the command gate
 *   and the per-sender rate limit all still run for the sender.
 * - **A bot sender never engages a topic and never refreshes its window.**
 * - **Client-side filtering only** — never a server-side narrow (a per-topic
 *   narrow is unsatisfiable and fails silently; see AGENTS.md § Inbound stream
 *   delivery).
 * - The bridge cannot register slash commands, so `/unlisten` is a
 *   natural-language stop phrase.
 */

export type EngagementMode = "off" | "on";
export type EngagementScope = "topic" | "user";

export type EngagementConfig = {
  mode: EngagementMode;
  scope: EngagementScope;
  ttlMs: number;
  expiryNotice: boolean;
};

export const DEFAULT_ENGAGEMENT_TTL_MINUTES = 30;
const MIN_TTL_MINUTES = 1;
const MAX_TTL_MINUTES = 24 * 60;

/** Normalises the four knobs; off by default so existing installs do not change. */
export function resolveEngagementConfig(input: {
  engagementMode?: string;
  engagementScope?: string;
  engagementTtlMinutes?: number;
  engagementExpiryNotice?: boolean;
}): EngagementConfig {
  const rawMinutes = input.engagementTtlMinutes;
  const minutes =
    typeof rawMinutes === "number" && Number.isFinite(rawMinutes)
      ? Math.min(MAX_TTL_MINUTES, Math.max(MIN_TTL_MINUTES, Math.floor(rawMinutes)))
      : DEFAULT_ENGAGEMENT_TTL_MINUTES;
  return {
    mode: input.engagementMode === "on" ? "on" : "off",
    scope: input.engagementScope === "user" ? "user" : "topic",
    ttlMs: minutes * 60_000,
    expiryNotice: input.engagementExpiryNotice !== false,
  };
}

export type EngagementKeyInput = {
  stream: string;
  topic: string;
  senderId: string;
};

/** Scope decides what "the same conversation" means: the topic or the person. */
export function engagementKey(scope: EngagementScope, input: EngagementKeyInput): string {
  return scope === "user"
    ? `user:${input.senderId.trim().toLowerCase()}`
    : `topic:${input.stream.trim().toLowerCase()}:${input.topic.trim().toLowerCase()}`;
}

export type EngagementTarget = { to: string; topic?: string; accountId?: string };
export type EngagementEntry = { key: string; target: EngagementTarget; expiresAt: number };

/** Phrase set: the bridge has no slash commands, so these are natural language. */
const STOP_PHRASES = new Set([
  "/unlisten",
  "unlisten",
  "stop listening",
  "stop following",
  "unsubscribe",
  "stop watching",
]);

/** True when the message asks the bot to stop following the topic. */
export function isStopPhrase(text: string | undefined | null): boolean {
  const normalized = (text ?? "")
    .replace(/@\S+/g, " ")
    .replace(/[.!?]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/^please\s+/, "");
  return STOP_PHRASES.has(normalized);
}

/** True when the message was sent by the bot itself (never engages a topic). */
export function isBotSender(
  message: { sender_email?: string | null; sender_id?: number | string | null },
  botEmail: string,
  botUserId: string,
): boolean {
  const email = (message.sender_email ?? "").trim().toLowerCase();
  const id = String(message.sender_id ?? "");
  return (
    (email !== "" && email === botEmail.trim().toLowerCase()) ||
    (id !== "" && id === String(botUserId))
  );
}

/**
 * In-memory engagement windows.
 *
 * Deliberately not persisted: a restart ends a conversation, and re-engaging a
 * topic from a stale file would silently widen the mention gate. Expiry is lazy
 * (checked on inbound traffic), which avoids a background timer that a quiet
 * topic would keep alive.
 */
export class TopicEngagementStore {
  private entries = new Map<string, EngagementEntry>();

  /** Starts or refreshes a window for `key`. */
  engage(key: string, target: EngagementTarget, now: number, ttlMs: number): void {
    this.entries.set(key, { key, target, expiresAt: now + ttlMs });
  }

  isEngaged(key: string, now: number): boolean {
    const entry = this.entries.get(key);
    return Boolean(entry && entry.expiresAt > now);
  }

  clear(key: string): boolean {
    return this.entries.delete(key);
  }

  /** Removes every expired window and returns them, so the caller can post a notice. */
  expire(now: number): EngagementEntry[] {
    const expired: EngagementEntry[] = [];
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
        expired.push(entry);
      }
    }
    return expired;
  }

  size(): number {
    return this.entries.size;
  }
}
