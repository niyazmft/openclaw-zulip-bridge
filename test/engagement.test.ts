import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ENGAGEMENT_TTL_MINUTES,
  TopicEngagementStore,
  engagementKey,
  isBotSender,
  isStopPhrase,
  resolveEngagementConfig,
} from "../src/zulip/engagement.ts";

// #349: sticky topic engagement. It clears the *mention* gate only and is off
// by default; a bot sender never engages or refreshes a window.

test("resolveEngagementConfig is off by default and normalises the knobs", () => {
  const config = resolveEngagementConfig({});
  assert.equal(config.mode, "off");
  assert.equal(config.scope, "topic");
  assert.equal(config.ttlMs, DEFAULT_ENGAGEMENT_TTL_MINUTES * 60_000);
  assert.equal(config.expiryNotice, true);
});

test("resolveEngagementConfig clamps the TTL and honours on/user/notice-off", () => {
  assert.equal(
    resolveEngagementConfig({ engagementMode: "on", engagementTtlMinutes: 0 }).ttlMs,
    60_000,
  );
  assert.equal(
    resolveEngagementConfig({ engagementMode: "on", engagementTtlMinutes: 99_999 }).ttlMs,
    1440 * 60_000,
  );
  const config = resolveEngagementConfig({
    engagementMode: "on",
    engagementScope: "user",
    engagementExpiryNotice: false,
  });
  assert.equal(config.mode, "on");
  assert.equal(config.scope, "user");
  assert.equal(config.expiryNotice, false);
});

test("engagementKey is topic- or sender-scoped, case-insensitively", () => {
  assert.equal(
    engagementKey("topic", { stream: "Main", topic: "Release Plan", senderId: "a@x" }),
    "topic:main:release plan",
  );
  assert.equal(
    engagementKey("user", { stream: "Main", topic: "x", senderId: "Alice@X" }),
    "user:alice@x",
  );
});

test("isBotSender matches the bot email or numeric id", () => {
  assert.equal(isBotSender({ sender_email: "bot@x" }, "BOT@x", "1"), true);
  assert.equal(isBotSender({ sender_id: 1 }, "bot@x", "1"), true);
  assert.equal(isBotSender({ sender_email: "human@x", sender_id: 2 }, "bot@x", "1"), false);
});

test("isStopPhrase accepts the natural-language phrases, not ordinary chat", () => {
  assert.equal(isStopPhrase("/unlisten"), true);
  assert.equal(isStopPhrase("@bot stop listening!"), true);
  assert.equal(isStopPhrase("please stop following"), true);
  assert.equal(isStopPhrase("what does this error mean?"), false);
  assert.equal(isStopPhrase(""), false);
});

test("the store engages, refreshes, expires and clears one key", () => {
  const store = new TopicEngagementStore();
  const target = { to: "stream:main:x", topic: "x" };
  store.engage("k", target, 1_000, 60_000);
  assert.equal(store.isEngaged("k", 1_001), true);
  assert.equal(store.isEngaged("k", 61_000), false);

  // Refresh pushes the window out.
  store.engage("k", target, 30_000, 60_000);
  assert.equal(store.isEngaged("k", 80_000), true);

  assert.deepEqual(store.expire(91_000).map((e) => e.key), ["k"]);
  assert.equal(store.isEngaged("k", 91_001), false);
  assert.equal(store.size(), 0);

  store.engage("k", target, 1, 60_000);
  assert.equal(store.clear("k"), true);
  assert.equal(store.isEngaged("k", 2), false);
});
