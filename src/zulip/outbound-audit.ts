import { getZulipRuntime } from "../runtime.js";
import { getAuditLogger } from "./audit-log.js";
import { maskPII } from "./monitor-helpers.js";

/**
 * Audits a send that did **not** go through the monitor's reply path (#326, cause 2).
 *
 * The agent's `message` tool (the normal way an agent replies when
 * `tools.profile: "full"`) reaches the host through the channel's outbound adapter
 * (`outbound.sendText` / `sendMedia` in `../channel.ts`), not through the reply
 * dispatcher. That path calls `sendMessageZulip` directly and previously wrote no
 * audit event at all, so from the audit log a successful `message`-tool reply and a
 * run that produced nothing were indistinguishable — the file could not tell a
 * working channel from a silently broken one.
 *
 * Invariants:
 * - **Never throws and never blocks the send.** The caller has already delivered;
 *   auditing is diagnostics, so a failure must not turn a good send into an error.
 * - **The target is masked** (`maskPII`) exactly like every other audit field; the
 *   message body is never recorded, only its length.
 */

export type OutboundAuditInput = {
  accountId?: string;
  to: string;
  kind: "text" | "media";
  text?: string;
  hasMedia?: boolean;
  /** Message id returned by Zulip, when the send succeeded. */
  messageId?: string | number;
  /** Which path sent it: the channel outbound adapter, or a message action. */
  source?: "channel-outbound" | "channel-action";
  topic?: string;
};

/**
 * Recent successful sends, keyed by account + target.
 *
 * The agent's `message` tool (and the CLI) reach Zulip through the channel's
 * **action** path, not the reply dispatcher, so the dispatcher's `deliveredAny`
 * never sees them. A run that replied through the action path was therefore
 * classified as a silent run: the monitor posted "No reply was produced" and
 * "I encountered an error" *after* a successful reply, and the trace said
 * "no reply sent" (found live on lab-openclaw).
 *
 * Keying by the target (`to`) avoids a concurrent turn in another topic
 * marking this one delivered. Entries are timestamped so only sends during the
 * current dispatch count.
 */
const recentOutboundSends = new Map<string, number>();
const MAX_TRACKED_TARGETS = 1000;
const TRACKED_SEND_TTL_MS = 30 * 60_000;

function outboundKey(accountId: string | undefined, to: string): string {
  return `${accountId?.trim() || "default"}\n${to.trim()}`;
}

function pruneOutboundTracker(now: number): void {
  if (recentOutboundSends.size <= MAX_TRACKED_TARGETS) return;
  for (const [key, at] of recentOutboundSends) {
    if (now - at > TRACKED_SEND_TTL_MS) recentOutboundSends.delete(key);
  }
  // Still over the cap (a burst of targets): drop the oldest half by insertion.
  if (recentOutboundSends.size > MAX_TRACKED_TARGETS) {
    const excess = recentOutboundSends.size - MAX_TRACKED_TARGETS;
    let dropped = 0;
    for (const key of recentOutboundSends.keys()) {
      recentOutboundSends.delete(key);
      if (++dropped >= excess) break;
    }
  }
}

/** True when a send to `to` succeeded at/after `sinceMs`. */
export function hasOutboundSendSince(
  accountId: string | undefined,
  to: string,
  sinceMs: number,
): boolean {
  const at = recentOutboundSends.get(outboundKey(accountId, to));
  return typeof at === "number" && at >= sinceMs;
}

/** Test helper: drop all tracked sends. */
export function clearOutboundSendTracker(): void {
  recentOutboundSends.clear();
}

/** Derives the target shape without parsing (and without echoing) the address. */
export function outboundTargetKind(to: string): "stream" | "dm" | "unknown" {
  const trimmed = to?.trim() ?? "";
  if (!trimmed) return "unknown";
  if (trimmed.startsWith("stream:") || trimmed.startsWith("#")) return "stream";
  if (trimmed.startsWith("user:") || trimmed.startsWith("@")) return "dm";
  return "unknown";
}

export function auditOutboundSend(input: OutboundAuditInput): void {
  try {
    const accountId = input.accountId?.trim() || "default";
    // Record before the audit write: this call only happens after the send
    // succeeded, and the dispatch boundary consults it (see above).
    const now = Date.now();
    recentOutboundSends.set(outboundKey(accountId, input.to), now);
    pruneOutboundTracker(now);
    // Resolve the data dir from the live runtime when there is one: in a gateway
    // the host provides `paths.dataDir`, and the monitor has usually registered this
    // same logger already. In the CLI fallback there is no runtime, and the shared
    // resolver's `~/.openclaw` is the right answer.
    const logger = getAuditLogger(accountId, { runtime: getZulipRuntime() });
    void logger.log({
      ts: new Date().toISOString(),
      event: "outbound_send",
      accountId,
      direction: "outbound",
      // Distinguishes this from `deliver_payload`, which is the reply-dispatcher path.
      // Both send paths matter: the host may deliver through `outbound.sendText`, but
      // the agent's `message` tool (and the CLI) go through the channel's `send`
      // *action*, which is a different code path entirely.
      source: input.source ?? "channel-outbound",
      kind: input.kind,
      targetKind: outboundTargetKind(input.to),
      target: maskPII(input.to),
      textLen: (input.text ?? "").length,
      hasMedia: String(input.hasMedia === true),
      ...(input.messageId !== undefined ? { messageId: String(input.messageId) } : {}),
    });
  } catch {
    // Diagnostics only — a broken audit write must never fail a delivered message.
  }
}

/** Path/URL shapes whose basename is safe to record. */
function maskedBasename(value: string): string {
  const raw = (value ?? "").trim();
  if (!raw) return "";
  let base = raw;
  try {
    base = raw.includes("://") ? new URL(raw).pathname.split("/").pop() ?? "" : raw;
  } catch {
    base = raw;
  }
  base = base.split(/[\\/]+/).filter(Boolean).pop() ?? base;
  return maskPII(base.slice(0, 64));
}

export type MediaUploadBlockedInput = {
  accountId?: string;
  /** The path or URL that was refused. Only its basename is recorded. */
  path: string;
  /** Why it was refused: `sensitive-path`, `unauthorized-path`, `symlink`, … */
  reason: string;
  source: "channel-action" | "upload-file" | "reply";
};

/**
 * Audits a refused upload (#340).
 *
 * The denylist exists to stop exfiltration, so a refusal is the one event that
 * must leave a durable record: without it an attempted exfiltration looked
 * identical to a message that never had an attachment. Emitted outside every
 * feature flag (the #326 lesson) through the shared per-account logger.
 *
 * The recorded name is the **basename only** — never a full home-directory path
 * and never file content.
 */
export function auditMediaUploadBlocked(input: MediaUploadBlockedInput): void {
  try {
    const accountId = input.accountId?.trim() || "default";
    const logger = getAuditLogger(accountId, { runtime: getZulipRuntime() });
    void logger.log({
      ts: new Date().toISOString(),
      event: "media_upload_blocked",
      accountId,
      direction: "outbound",
      source: input.source,
      reason: input.reason,
      name: maskedBasename(input.path),
    });
  } catch {
    // Diagnostics only — a refused upload was already refused.
  }
}
