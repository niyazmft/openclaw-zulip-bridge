import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

const monitorPath = path.resolve(process.cwd(), "src/zulip/monitor.ts");

test("monitor regression: removed SDK cleanup helper is not referenced", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  assert.equal(source.includes("clearHistoryEntriesIfEnabled"), false);
});

test("monitor regression: the event queue is not deleted on shutdown", async () => {
  // Deleting the queue while the persisted queue id survives made every restart
  // start with a guaranteed "bad event queue" error, a 1s stall, and a window
  // where inbound messages were lost.
  const source = await fs.readFile(monitorPath, "utf8");
  assert.equal(source.includes("deleteZulipQueue(client, queue.queueId)"), false);
  assert.equal(source.includes("deleteZulipQueue,"), false);
});

test("monitor regression: reaction triggers go through the rate-limited gate", async () => {
  // #337: the reaction path called `handleMessage` directly, bypassing the
  // per-sender limiter while comments claimed otherwise.
  const source = await fs.readFile(monitorPath, "utf8");
  assert.match(source, /processMessage\(\s*buildReactionTriggerMessage/, "reaction triggers must dispatch via processMessage");
  assert.equal(/await handleMessage\(\s*buildReactionTriggerMessage/.test(source), false);
  assert.match(source, /createSenderRateLimiter\(/, "one shared limiter");
});

test("monitor regression: the pairing store never widens stream access", async () => {
  // #335: the store used to be unioned into effectiveGroupAllowFrom as well.
  const source = await fs.readFile(monitorPath, "utf8");
  assert.match(source, /resolveEffectiveAllowlists\(/);
  assert.equal(/effectiveGroupAllowFrom = Array\.from\(new Set\(\[\.\.\.configGroupAllowFromFallback, \.\.\.storeAllowFrom\]\)\)/.test(source), false);
});

test("monitor regression: a silent run marks ⚠️ and says so (#345)", async () => {
  // A green ✅ with nothing in the room reads as "ignored". The audit line
  // (`deliver_empty`) is durable but invisible, so the room gets a counterpart.
  const source = await fs.readFile(monitorPath, "utf8");
  assert.match(source, /const silentRun =/);
  assert.match(source, /No reply was produced for this request/);
  assert.match(source, /if \(dispatchError \|\| silentRun\)/);
  assert.match(source, /dispatchOutcome\?\.deliveredAny/);
});

test("monitor regression: engagement is consulted before the policy gate (#349)", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  assert.match(source, /resolveEngagementConfig\(/);
  assert.match(source, /engagedFollowUp/);
  assert.match(source, /isBotSender\(/);
  assert.match(source, /isStopPhrase\(/);
  assert.match(source, /TopicEngagementStore/);
  // The bot must never engage a topic.
  assert.match(source, /engagementTargetKey && !botSender/);
});
