export function formatInboundFromLabel(params: {
  isGroup: boolean;
  groupLabel?: string;
  groupId?: string;
  directLabel: string;
  directId?: string;
  groupFallback?: string;
}): string {
  if (params.isGroup) {
    const label = params.groupLabel?.trim() || params.groupFallback || "Group";
    const id = params.groupId?.trim();
    return id ? `${label} id:${id}` : label;
  }

  const directLabel = params.directLabel.trim();
  const directId = params.directId?.trim();
  if (!directId || directId === directLabel) {
    return directLabel;
  }
  return `${directLabel} id:${directId}`;
}

export function resolveThreadSessionKeys(params: {
  baseSessionKey: string;
  threadId?: string | null;
  parentSessionKey?: string;
  useSuffix?: boolean;
}): { sessionKey: string; parentSessionKey?: string } {
  const threadId = (params.threadId ?? "").trim();
  if (!threadId) {
    return { sessionKey: params.baseSessionKey, parentSessionKey: undefined };
  }
  const useSuffix = params.useSuffix ?? true;
  const sessionKey = useSuffix
    ? `${params.baseSessionKey}:thread:${threadId}`
    : params.baseSessionKey;
  return { sessionKey, parentSessionKey: params.parentSessionKey };
}

/**
 * Formats a log message with standardized, machine-parseable identifiers.
 */
export function formatZulipLog(message: string, fields: Record<string, unknown>): string {
  // This avoids intermediate array allocations and redundant iterations
  // caused by Object.entries().filter().map().join(), making it ~5x faster.
  let parts = "";
  for (const k of Object.keys(fields)) {
    const v = fields[k];
    if (v !== undefined && v !== null && v !== "") {
      parts += (parts ? " " : "") + k + "=" + (typeof v === "object" && !(v instanceof Error) ? JSON.stringify(v) : String(v));
    }
  }
  return parts ? `${message} [${parts}]` : message;
}

/**
 * Masks sensitive information (PII) like emails and numeric IDs for safe logging.
 */
export function maskPII(value: string | number | undefined | null): string {
  const str = String(value ?? "").trim();
  if (!str) {
    return "";
  }

  // Handle prefixed targets like user:email, dm:email, zulip:email, or stream:name
  if (str.startsWith("user:")) {
    return `user:${maskPII(str.slice(5))}`;
  }
  if (str.startsWith("dm:")) {
    return `dm:${maskPII(str.slice(3))}`;
  }
  if (str.startsWith("zulip:")) {
    const rest = str.slice(6);
    if (rest.startsWith("channel:")) {
      return `zulip:channel:${maskPII(rest.slice(8))}`;
    }
    return `zulip:${maskPII(rest)}`;
  }
  if (str.startsWith("stream:")) {
    const rest = str.slice(7);
    const parts = rest.split(/[:#/]/);
    const streamName = parts[0];
    const maskedStream = streamName.length > 2 ? `${streamName.slice(0, 2)}***` : "***";
    if (parts.length > 1) {
      const topic = parts.slice(1).join(":");
      return `stream:${maskedStream}:${maskPII(topic)}`;
    }
    return `stream:${maskedStream}`;
  }

  // Handle email
  if (str.includes("@")) {
    const [user, domain] = str.split("@");
    if (user && domain) {
      const maskedUser = user.length > 1 ? `${user[0]}***` : "***";
      return `${maskedUser}@${domain}`;
    }
  }

  // Handle IPv4 (e.g. a rejected mediaUrl/baseUrl host): keep the edges.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(str)) {
    const parts = str.split(".");
    return `${parts[0]}.***.***.${parts[3]}`;
  }

  // Handle IPv6, bare or with a zone/brackets stripped above.
  if (/^[0-9a-f:]+$/i.test(str) && str.includes(":")) {
    return str.length > 4 ? `${str.slice(0, 2)}***` : "***";
  }

  // Handle API-key-shaped tokens (provider keys, GitHub, Slack, AWS, Google).
  if (
    /^(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}$/.test(str) ||
    /^gh[pousr]_[A-Za-z0-9]{16,}$/.test(str) ||
    /^github_pat_[A-Za-z0-9_]{16,}$/.test(str) ||
    /^xox[abposr]-[A-Za-z0-9-]{10,}$/.test(str) ||
    /^AKIA[0-9A-Z]{12,}$/.test(str) ||
    /^AIza[0-9A-Za-z_-]{20,}$/.test(str) ||
    /^[A-Za-z0-9_-]{32,}$/.test(str)
  ) {
    return `${str.slice(0, 4)}***${str.slice(-2)}`;
  }

  // Handle numeric ID
  if (/^\d+$/.test(str)) {
    if (str.length <= 2) {
      return "**";
    }
    if (str.length <= 5) {
      return `${str[0]}***${str[str.length - 1]}`;
    }
    return `${str.slice(0, 2)}***${str.slice(-2)}`;
  }

  // Fallback for other strings that might be sensitive
  if (str.length <= 2) {
    return "**";
  }
  return `${str.slice(0, 2)}***${str.slice(-2)}`;
}

/**
 * Delays execution for a given number of milliseconds.
 */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Combine the host's abort signal with an internal one.
 *
 * `AbortSignal.any` exists on Node 20+, but the fallback keeps this working on
 * an embedded runtime and is trivially testable.
 */
export function combineAbortSignals(
  ...signals: Array<AbortSignal | undefined>
): AbortSignal {
  const usable = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (usable.length === 0) return new AbortController().signal;
  if (usable.length === 1) return usable[0];
  if (typeof (AbortSignal as unknown as { any?: unknown }).any === "function") {
    return (AbortSignal as unknown as { any: (list: AbortSignal[]) => AbortSignal }).any(usable);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  for (const signal of usable) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  return controller.signal;
}

/**
 * Return whether a stream event is inside the account's configured allowlist.
 *
 * Zulip stream names are matched case-insensitively (as
 * `resolveStreamChatmode` and the client's stream lookup already do), and a
 * config list can pick up incidental whitespace. Matching the raw strings made
 * `#General` fall outside a `streams: ["general"]` allowlist.
 */
export function isMonitoredStream(streamName: string, streams: string[]): boolean {
  const target = String(streamName ?? "").trim().toLowerCase();
  return streams.some((entry) => {
    const value = String(entry ?? "").trim().toLowerCase();
    return value === "*" || value === target;
  });
}

/**
 * Compute and track conversation metadata for inbound messages.
 */
export function trackConversationMetadata(params: {
  sessionKey: string;
  channelId: string;
  topic: string | undefined;
  isDM: boolean;
  now: number;
  messageCounts: Map<string, number>;
  lastMessageTimes: Map<string, number>;
  lastTopicCache: Map<string, string>;
}): {
  conversationTurn: number;
  sessionGapSeconds: number;
  topicChanged: boolean;
} {
  const { sessionKey, channelId, topic, isDM, now, messageCounts, lastMessageTimes, lastTopicCache } = params;

  const msgCount = (messageCounts.get(sessionKey) ?? 0) + 1;
  messageCounts.set(sessionKey, msgCount);
  const lastMsgTime = lastMessageTimes.get(sessionKey);
  const sessionGap = lastMsgTime ? now - lastMsgTime : 0;
  lastMessageTimes.set(sessionKey, now);

  let topicChanged = false;
  if (!isDM && topic) {
    const prevTopic = lastTopicCache.get(channelId);
    if (prevTopic !== undefined && prevTopic !== topic) {
      topicChanged = true;
    }
    lastTopicCache.set(channelId, topic);
  }

  // Bookkeeping maps were never deleted, so a long-lived gateway grew them
  // without bound (#348). Cap by insertion order *after* this turn's writes;
  // the rate limiter does the same for its own window map.
  pruneMapBySize(messageCounts, MAX_TRACKED_SENDERS);
  pruneMapBySize(lastMessageTimes, MAX_TRACKED_SENDERS);
  pruneMapBySize(lastTopicCache, MAX_TRACKED_SENDERS);

  return {
    conversationTurn: msgCount,
    sessionGapSeconds: Math.round(sessionGap / 1000),
    topicChanged,
  };
}

/** Cap a bookkeeping map, evicting the oldest insertions (Map order is insertion order). */
export function pruneMapBySize<K>(map: Map<K, unknown>, max: number): number {
  let evicted = 0;
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
    evicted += 1;
  }
  return evicted;
}

/** Per-sender bookkeeping never needs more than this many keys. */
export const MAX_TRACKED_SENDERS = 10_000;
