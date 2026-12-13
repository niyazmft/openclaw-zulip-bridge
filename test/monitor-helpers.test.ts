import assert from "node:assert";
import { test, describe } from "node:test";
import {
  combineAbortSignals,
  formatInboundFromLabel,
  isMonitoredStream,
  maskPII,
  pruneMapBySize,
  MAX_TRACKED_SENDERS,
  trackConversationMetadata,
} from "../src/zulip/monitor-helpers.ts";

describe("isMonitoredStream", () => {
  test("accepts each configured stream and rejects streams outside the allowlist", () => {
    const streams = ["engineering", "operations"];
    assert.equal(isMonitoredStream("engineering", streams), true);
    assert.equal(isMonitoredStream("operations", streams), true);
    assert.equal(isMonitoredStream("general", streams), false);
  });

  test("accepts every stream only for the explicit wildcard", () => {
    assert.equal(isMonitoredStream("general", ["*"]), true);
    assert.equal(isMonitoredStream("general", []), false);
  });

  test("matches case-insensitively and ignores incidental whitespace", () => {
    // Other stream comparisons (overrides, engagement, client lookup) normalize
    // case, so the allowlist must too (#372).
    assert.equal(isMonitoredStream("General", ["general"]), true);
    assert.equal(isMonitoredStream("general", [" General "]), true);
    assert.equal(isMonitoredStream("GENERAL", ["General"]), true);
    assert.equal(isMonitoredStream("other", ["general"]), false);
  });
});

describe("combineAbortSignals", () => {
  test("aborts when either signal aborts (#372)", () => {
    const host = new AbortController();
    const internal = new AbortController();
    const combined = combineAbortSignals(host.signal, internal.signal);
    assert.equal(combined.aborted, false);
    host.abort();
    assert.equal(combined.aborted, true);

    const host2 = new AbortController();
    const internal2 = new AbortController();
    const combined2 = combineAbortSignals(host2.signal, internal2.signal);
    internal2.abort();
    assert.equal(combined2.aborted, true);
  });

  test("an already-aborted input aborts the combination", () => {
    const aborted = new AbortController();
    aborted.abort();
    assert.equal(combineAbortSignals(aborted.signal, new AbortController().signal).aborted, true);
  });

  test("with no signals it returns a live signal", () => {
    assert.equal(combineAbortSignals().aborted, false);
  });
});

describe("maskPII", () => {
  test("returns empty string for null, undefined, or empty", () => {
    assert.strictEqual(maskPII(null), "");
    assert.strictEqual(maskPII(undefined), "");
    assert.strictEqual(maskPII(""), "");
    assert.strictEqual(maskPII("   "), "");
  });

  test("masks emails correctly", () => {
    assert.strictEqual(maskPII("alice@example.com"), "a***@example.com");
    assert.strictEqual(maskPII("a@b.com"), "***@b.com");
  });

  test("masks numeric IDs correctly", () => {
    assert.strictEqual(maskPII("1"), "**");
    assert.strictEqual(maskPII("12"), "**");
    assert.strictEqual(maskPII("123"), "1***3");
    assert.strictEqual(maskPII("12345"), "1***5");
    assert.strictEqual(maskPII("123456"), "12***56");
  });

  test("masks user: prefixed strings", () => {
    assert.strictEqual(maskPII("user:alice@example.com"), "user:a***@example.com");
    assert.strictEqual(maskPII("user:12345"), "user:1***5");
  });

  test("masks stream: prefixed strings", () => {
    assert.strictEqual(maskPII("stream:general"), "stream:ge***");
    assert.strictEqual(maskPII("stream:my"), "stream:***");
    assert.strictEqual(maskPII("stream:general:topic"), "stream:ge***:to***ic");
  });

  test("masks generic strings", () => {
    assert.strictEqual(maskPII("ab"), "**");
    assert.strictEqual(maskPII("abcde"), "ab***de");
  });
});

describe("formatInboundFromLabel", () => {
  describe("when isGroup is true", () => {
    test("uses groupLabel and groupId when provided", () => {
      const result = formatInboundFromLabel({
        isGroup: true,
        groupLabel: "My Group",
        groupId: "123",
        directLabel: "Ignored"
      });
      assert.equal(result, "My Group id:123");
    });

    test("trims whitespace from groupLabel and groupId", () => {
      const result = formatInboundFromLabel({
        isGroup: true,
        groupLabel: "  My Group  ",
        groupId: "  123  ",
        directLabel: "Ignored"
      });
      assert.equal(result, "My Group id:123");
    });

    test("falls back to groupFallback if groupLabel is missing or blank", () => {
      const result = formatInboundFromLabel({
        isGroup: true,
        groupLabel: "   ",
        groupId: "123",
        groupFallback: "Fallback Group",
        directLabel: "Ignored"
      });
      assert.equal(result, "Fallback Group id:123");
    });

    test("falls back to 'Group' if groupLabel and groupFallback are missing or blank", () => {
      const result = formatInboundFromLabel({
        isGroup: true,
        groupLabel: "   ",
        groupId: "123",
        directLabel: "Ignored"
      });
      assert.equal(result, "Group id:123");
    });

    test("omits id section if groupId is absent or blank", () => {
      const result = formatInboundFromLabel({
        isGroup: true,
        groupLabel: "My Group",
        groupId: "   ",
        directLabel: "Ignored"
      });
      assert.equal(result, "My Group");
    });

    test("handles only groupFallback", () => {
      const result = formatInboundFromLabel({
        isGroup: true,
        groupFallback: "Fallback",
        directLabel: "Ignored"
      });
      assert.equal(result, "Fallback");
    });
  });

  describe("when isGroup is false", () => {
    test("returns directLabel if directId is absent", () => {
      const result = formatInboundFromLabel({
        isGroup: false,
        directLabel: "Alice"
      });
      assert.equal(result, "Alice");
    });

    test("trims whitespace from directLabel", () => {
      const result = formatInboundFromLabel({
        isGroup: false,
        directLabel: "  Alice  "
      });
      assert.equal(result, "Alice");
    });

    test("returns only directLabel if directId matches directLabel", () => {
      const result = formatInboundFromLabel({
        isGroup: false,
        directLabel: "Alice",
        directId: "Alice"
      });
      assert.equal(result, "Alice");
    });

    test("trims whitespace before comparing directId and directLabel", () => {
      const result = formatInboundFromLabel({
        isGroup: false,
        directLabel: " Alice ",
        directId: "  Alice  "
      });
      assert.equal(result, "Alice");
    });

    test("appends directId if it differs from directLabel", () => {
      const result = formatInboundFromLabel({
        isGroup: false,
        directLabel: "Alice",
        directId: "alice@example.com"
      });
      assert.equal(result, "Alice id:alice@example.com");
    });

    test("omits id section if directId is only whitespace", () => {
      const result = formatInboundFromLabel({
        isGroup: false,
        directLabel: "Alice",
        directId: "   "
      });
      assert.equal(result, "Alice");
    });
  });
});

describe("maskPII hardening (#343)", () => {
  test("masks IPv4 addresses", () => {
    assert.strictEqual(maskPII("10.0.0.5"), "10.***.***.5");
    assert.strictEqual(maskPII("192.168.1.20"), "192.***.***.20");
    assert.strictEqual(maskPII("169.254.169.254"), "169.***.***.254");
  });

  test("masks IPv6 addresses", () => {
    assert.strictEqual(maskPII("::1"), "***", "a 3-character address has nothing safe to keep");
    assert.strictEqual(maskPII("fe80::1ff:fe23:4567:890a"), "fe***");
  });

  test("masks API-key-shaped tokens", () => {
    assert.strictEqual(maskPII("sk-abcdefghijklmnopqrstuvwx"), "sk-a***wx");
    assert.strictEqual(maskPII("ghp_abcdefghijklmnopqrstuvwxyz"), "ghp_***yz");
    assert.strictEqual(maskPII("xoxb-123456789012-abcdefghij"), "xoxb***ij");
    assert.strictEqual(maskPII("AKIAIOSFODNN7EXAMPLE"), "AKIA***LE");
    assert.strictEqual(maskPII("0123456789abcdef0123456789abcdef"), "0123***ef");
  });

  test("leaves ordinary words alone", () => {
    assert.strictEqual(maskPII("general"), "ge***al");
  });
});

// ── #348: bookkeeping maps are bounded ─────────────────────────────────────
describe("pruneMapBySize (#348)", () => {
  test("evicts the oldest insertions down to the cap", () => {
    const map = new Map<string, number>();
    for (let i = 0; i < 10; i += 1) map.set(`k${i}`, i);
    assert.equal(pruneMapBySize(map, 4), 6);
    assert.equal(map.size, 4);
    assert.deepEqual([...map.keys()], ["k6", "k7", "k8", "k9"]);
  });

  test("trackConversationMetadata keeps each map under the cap", () => {
    const messageCounts = new Map<string, number>();
    const lastMessageTimes = new Map<string, number>();
    const lastTopicCache = new Map<string, string>();
    for (let i = 0; i < MAX_TRACKED_SENDERS + 5; i += 1) {
      messageCounts.set(`old-${i}`, i);
      lastMessageTimes.set(`old-${i}`, i);
      lastTopicCache.set(`old-${i}`, "topic");
    }
    trackConversationMetadata({
      sessionKey: "fresh",
      channelId: "1",
      topic: "general",
      isDM: false,
      now: 1,
      messageCounts,
      lastMessageTimes,
      lastTopicCache,
    });
    assert.ok(messageCounts.size <= MAX_TRACKED_SENDERS);
    assert.ok(lastMessageTimes.size <= MAX_TRACKED_SENDERS);
    assert.ok(lastTopicCache.size <= MAX_TRACKED_SENDERS);
  });
});
