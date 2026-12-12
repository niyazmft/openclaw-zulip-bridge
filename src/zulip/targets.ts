/**
 * One target grammar for every Zulip send/read path (#375).
 *
 * Three parsers used to disagree: `parseZulipTarget` (send.ts) split the topic
 * on `[:#/]`, `parseSendTarget` (actions-utils.ts) required `stream:name:topic`
 * and rejected the forms the plugin's own hint advertises, and
 * `splitStreamTarget` could not parse the canonical `stream:NAME:TOPIC` form at
 * all. A topic containing `:`, `#` or `/` was silently truncated and the reply
 * landed in a different topic.
 *
 * Grammar:
 * - `stream:<name>` or `stream:<name>:<topic>` — the **first** colon after
 *   `stream:` separates the stream from the topic; the topic keeps every later
 *   `:`, `#` and `/`.
 * - `#<name>`, `#<name>:<topic>`, `#<name>/<topic>` — the first `:` or `/`
 *   separates; later separators stay in the topic.
 * - `user:<email>[,<email>…]`, `dm:…`, `zulip:…`, `@<email>`, or a bare value
 *   containing `@`.
 * - Anything else is a bare stream name (no topic).
 *
 * A stream name containing `:` cannot be represented in the flat `stream:`
 * form — the first separator is taken as the boundary. `opts.topic` protects a
 * topic, but not a stream name; such a stream must be addressed by a target
 * whose stream portion contains no ':' (or by a future structured target).
 */

export type ZulipTarget =
  | { kind: "stream"; stream: string; topic?: string }
  | { kind: "user"; emails: string[] };

const STREAM_PREFIX = "stream:";
const USER_PREFIXES = ["user:", "dm:", "zulip:"];

function parseEmailList(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Splits a prefixed stream target remainder at the **earliest** ':' or '/'.
 *
 * The earliest separator matters for the `#name/topic` form: a topic such as
 * `PR #1: draft` contains ':', but the '/' before it is the real boundary. The
 * canonical `stream:NAME:TOPIC` form has no earlier '/', so its first ':' wins
 * and every later ':', '#' or '/' stays in the topic.
 *
 * The legacy ` topic: …` suffix is deliberately **not** applied here: it is
 * ambiguous with a topic that literally contains " topic: " and would corrupt
 * the stream. `parseZulipTarget` applies it only to bare input.
 */
function splitStreamRemainder(
  rest: string,
  allowSlash: boolean,
): { stream: string; topic?: string } {
  const colon = rest.indexOf(":");
  const slash = allowSlash ? rest.indexOf("/") : -1;
  let sep: number;
  if (colon === -1) sep = slash;
  else if (slash === -1) sep = colon;
  else sep = Math.min(colon, slash);

  const stream = (sep === -1 ? rest : rest.slice(0, sep)).trim();
  const topic = sep === -1 ? undefined : rest.slice(sep + 1).trim();
  if (!stream) throw new Error("Stream name is required for Zulip sends");
  return { stream, topic: topic || undefined };
}

export function parseZulipTarget(raw: string): ZulipTarget {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    throw new Error("Recipient is required for Zulip sends");
  }
  const lower = trimmed.toLowerCase();

  if (lower.startsWith(STREAM_PREFIX)) {
    const rest = trimmed.slice(STREAM_PREFIX.length).trim();
    if (!rest) {
      throw new Error("Stream name is required for Zulip sends");
    }
    return { kind: "stream", ...splitStreamRemainder(rest, true) };
  }

  if (trimmed.startsWith("#")) {
    const rest = trimmed.slice(1).trim();
    if (!rest) {
      throw new Error("Stream name is required for Zulip sends");
    }
    return { kind: "stream", ...splitStreamRemainder(rest, true) };
  }

  for (const prefix of USER_PREFIXES) {
    if (lower.startsWith(prefix)) {
      const emails = parseEmailList(trimmed.slice(prefix.length));
      if (emails.length === 0) {
        throw new Error("Email is required for Zulip direct messages");
      }
      return { kind: "user", emails };
    }
  }

  if (trimmed.startsWith("@")) {
    const emails = parseEmailList(trimmed.slice(1));
    if (emails.length === 0) {
      throw new Error("Email is required for Zulip direct messages");
    }
    return { kind: "user", emails };
  }

  if (trimmed.includes("@")) {
    return { kind: "user", emails: [trimmed] };
  }

  // Bare input keeps the legacy ` topic: …` form so the send and read paths
  // agree on what a bare target means. Prefixed input deliberately does not
  // (see `splitStreamRemainder`).
  const topicMatch = /(?:^|\s)topic:\s*(.+)$/i.exec(trimmed);
  if (topicMatch) {
    const stream = trimmed.slice(0, topicMatch.index).trim();
    const topic = topicMatch[1].trim();
    if (stream) {
      return { kind: "stream", stream, topic: topic || undefined };
    }
  }

  return { kind: "stream", stream: trimmed };
}
