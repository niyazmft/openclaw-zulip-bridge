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
 * form; internal callers pass the topic separately (`opts.topic`), and that
 * always wins. This is documented in the send path's comment.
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
 * Splits a stream target remainder. Order matters:
 * 1. the legacy ` topic: …` suffix (it may itself contain ':');
 * 2. the first ':' — the canonical `stream:NAME:TOPIC` separator;
 * 3. the first '/' — a legacy shorthand.
 *
 * Splitting on ':' before '/' is what lets a topic such as `deploy/docs` or
 * `PR #371 review` survive intact.
 */
function splitStreamRemainder(
  rest: string,
  allowSlash: boolean,
): { stream: string; topic?: string } {
  const topicMatch = /(?:^|\s)topic:\s*(.+)$/i.exec(rest);
  if (topicMatch) {
    const stream = rest.slice(0, topicMatch.index).trim();
    const topic = topicMatch[1].trim();
    if (!stream) throw new Error("Stream name is required for Zulip sends");
    return { stream, topic: topic || undefined };
  }

  let sep = rest.indexOf(":");
  if (sep === -1 && allowSlash) sep = rest.indexOf("/");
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

  return { kind: "stream", stream: trimmed };
}
