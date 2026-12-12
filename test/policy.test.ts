import test from "node:test";
import assert from "node:assert/strict";
import {
  decidePolicy,
  isChannelCommandAuthorized,
  oncharGateDrops,
  resolveEffectiveAllowlists,
  shouldEngageTopic,
} from "../src/zulip/policy.ts";

test("Policy Logic: DM - open allows everyone", () => {
  const result = decidePolicy({
    kind: 'dm',
    senderId: 'user1',
    senderName: 'User One',
    dmPolicy: 'open',
    groupPolicy: 'allowlist',
    senderAllowedForCommands: false,
    groupAllowedForCommands: false,
    effectiveGroupAllowFromLength: 0,
    shouldRequireMention: false,
    wasMentioned: false,
    isControlCommand: false,
    commandAuthorized: false,
    oncharTriggered: false,
    canDetectMention: true
  });
  assert.strictEqual(result.shouldDrop, false);
});

test("Policy Logic: DM - disabled drops everyone", () => {
  const result = decidePolicy({
    kind: 'dm',
    senderId: 'user1',
    senderName: 'User One',
    dmPolicy: 'disabled',
    groupPolicy: 'allowlist',
    senderAllowedForCommands: true,
    groupAllowedForCommands: true,
    effectiveGroupAllowFromLength: 0,
    shouldRequireMention: false,
    wasMentioned: false,
    isControlCommand: false,
    commandAuthorized: false,
    oncharTriggered: false,
    canDetectMention: true
  });
  assert.strictEqual(result.shouldDrop, true);
  assert.strictEqual(result.reason, "dmPolicy=disabled");
});

test("Policy Logic: DM - allowlist drops if not allowed", () => {
  const result = decidePolicy({
    kind: 'dm',
    senderId: 'user1',
    senderName: 'User One',
    dmPolicy: 'allowlist',
    groupPolicy: 'allowlist',
    senderAllowedForCommands: false,
    groupAllowedForCommands: false,
    effectiveGroupAllowFromLength: 0,
    shouldRequireMention: false,
    wasMentioned: false,
    isControlCommand: false,
    commandAuthorized: false,
    oncharTriggered: false,
    canDetectMention: true
  });
  assert.strictEqual(result.shouldDrop, true);
  assert.strictEqual(result.reason, "dmPolicy=allowlist");
});

test("Policy Logic: DM - allowlist allows if allowed", () => {
  const result = decidePolicy({
    kind: 'dm',
    senderId: 'user1',
    senderName: 'User One',
    dmPolicy: 'allowlist',
    groupPolicy: 'allowlist',
    senderAllowedForCommands: true,
    groupAllowedForCommands: false,
    effectiveGroupAllowFromLength: 0,
    shouldRequireMention: false,
    wasMentioned: false,
    isControlCommand: false,
    commandAuthorized: true,
    oncharTriggered: false,
    canDetectMention: true
  });
  assert.strictEqual(result.shouldDrop, false);
});

test("Policy Logic: DM - pairing triggers pairing if not allowed", () => {
  const result = decidePolicy({
    kind: 'dm',
    senderId: 'user1',
    senderName: 'User One',
    dmPolicy: 'pairing',
    groupPolicy: 'allowlist',
    senderAllowedForCommands: false,
    groupAllowedForCommands: false,
    effectiveGroupAllowFromLength: 0,
    shouldRequireMention: false,
    wasMentioned: false,
    isControlCommand: false,
    commandAuthorized: false,
    oncharTriggered: false,
    canDetectMention: true
  });
  assert.strictEqual(result.shouldDrop, true);
  assert.strictEqual(result.shouldPair, true);
  assert.strictEqual(result.reason, "pairing");
});

test("Policy Logic: Group - disabled drops everyone", () => {
  const result = decidePolicy({
    kind: 'channel',
    senderId: 'user1',
    senderName: 'User One',
    dmPolicy: 'open',
    groupPolicy: 'disabled',
    senderAllowedForCommands: true,
    groupAllowedForCommands: true,
    effectiveGroupAllowFromLength: 1,
    shouldRequireMention: true,
    wasMentioned: true,
    isControlCommand: false,
    commandAuthorized: false,
    oncharTriggered: false,
    canDetectMention: true
  });
  assert.strictEqual(result.shouldDrop, true);
  assert.strictEqual(result.reason, "groupPolicy=disabled");
});

test("Policy Logic: Group - open allows everyone if mentioned", () => {
  const result = decidePolicy({
    kind: 'channel',
    senderId: 'user1',
    senderName: 'User One',
    dmPolicy: 'open',
    groupPolicy: 'open',
    senderAllowedForCommands: false,
    groupAllowedForCommands: false,
    effectiveGroupAllowFromLength: 0,
    shouldRequireMention: true,
    wasMentioned: true,
    isControlCommand: false,
    commandAuthorized: false,
    oncharTriggered: false,
    canDetectMention: true
  });
  assert.strictEqual(result.shouldDrop, false);
});

test("Policy Logic: Group - open drops if not mentioned", () => {
  const result = decidePolicy({
    kind: 'channel',
    senderId: 'user1',
    senderName: 'User One',
    dmPolicy: 'open',
    groupPolicy: 'open',
    senderAllowedForCommands: false,
    groupAllowedForCommands: false,
    effectiveGroupAllowFromLength: 0,
    shouldRequireMention: true,
    wasMentioned: false,
    isControlCommand: false,
    commandAuthorized: false,
    oncharTriggered: false,
    canDetectMention: true
  });
  assert.strictEqual(result.shouldDrop, true);
  assert.strictEqual(result.reason, "mention required");
});

test("Policy Logic: Group - allowlist drops if not in allowlist", () => {
  const result = decidePolicy({
    kind: 'channel',
    senderId: 'user1',
    senderName: 'User One',
    dmPolicy: 'open',
    groupPolicy: 'allowlist',
    senderAllowedForCommands: false,
    groupAllowedForCommands: false,
    effectiveGroupAllowFromLength: 1, // list is not empty
    shouldRequireMention: true,
    wasMentioned: true,
    isControlCommand: false,
    commandAuthorized: false,
    oncharTriggered: false,
    canDetectMention: true
  });
  assert.strictEqual(result.shouldDrop, true);
  assert.strictEqual(result.reason, "not in groupAllowFrom");
});

test("Policy Logic: Group - allowlist allows if in allowlist", () => {
  const result = decidePolicy({
    kind: 'channel',
    senderId: 'user1',
    senderName: 'User One',
    dmPolicy: 'open',
    groupPolicy: 'allowlist',
    senderAllowedForCommands: false,
    groupAllowedForCommands: true,
    effectiveGroupAllowFromLength: 1,
    shouldRequireMention: true,
    wasMentioned: true,
    isControlCommand: false,
    commandAuthorized: false,
    oncharTriggered: false,
    canDetectMention: true
  });
  assert.strictEqual(result.shouldDrop, false);
});

test("Policy Logic: Group - allowlist drops if allowlist is empty", () => {
  const result = decidePolicy({
    kind: 'channel',
    senderId: 'user1',
    senderName: 'User One',
    dmPolicy: 'open',
    groupPolicy: 'allowlist',
    senderAllowedForCommands: true,
    groupAllowedForCommands: true,
    effectiveGroupAllowFromLength: 0,
    shouldRequireMention: true,
    wasMentioned: true,
    isControlCommand: false,
    commandAuthorized: false,
    oncharTriggered: false,
    canDetectMention: true
  });
  assert.strictEqual(result.shouldDrop, true);
  assert.strictEqual(result.reason, "no group allowlist");
});

test("Policy Logic: Group - bypassed mention for authorized control command", () => {
  const result = decidePolicy({
    kind: 'channel',
    senderId: 'user1',
    senderName: 'User One',
    dmPolicy: 'open',
    groupPolicy: 'open',
    senderAllowedForCommands: true,
    groupAllowedForCommands: true,
    effectiveGroupAllowFromLength: 0,
    shouldRequireMention: true,
    wasMentioned: false,
    isControlCommand: true,
    commandAuthorized: true,
    oncharTriggered: false,
    canDetectMention: true
  });
  assert.strictEqual(result.shouldDrop, false);
});

test("Policy Logic: Group - onchar triggered bypasses mention", () => {
  const result = decidePolicy({
    kind: 'channel',
    senderId: 'user1',
    senderName: 'User One',
    dmPolicy: 'open',
    groupPolicy: 'open',
    senderAllowedForCommands: false,
    groupAllowedForCommands: false,
    effectiveGroupAllowFromLength: 0,
    shouldRequireMention: true,
    wasMentioned: false,
    isControlCommand: false,
    commandAuthorized: false,
    oncharTriggered: true,
    canDetectMention: true
  });
  assert.strictEqual(result.shouldDrop, false);
});

test("Policy Logic: Group - cannot detect mention does not drop if mentioned but undetected", () => {
  // If we can't detect mentions (no botUsername and no mentionRegexes), we shouldn't drop
  // because we don't know if it was mentioned or not.
  const result = decidePolicy({
    kind: 'channel',
    senderId: 'user1',
    senderName: 'User One',
    dmPolicy: 'open',
    groupPolicy: 'open',
    senderAllowedForCommands: false,
    groupAllowedForCommands: false,
    effectiveGroupAllowFromLength: 0,
    shouldRequireMention: true,
    wasMentioned: false,
    isControlCommand: false,
    commandAuthorized: false,
    oncharTriggered: false,
    canDetectMention: false
  });
  assert.strictEqual(result.shouldDrop, false);
});

// ── #335: a DM pairing approval is not a stream grant ──────────────────────

test("resolveEffectiveAllowlists merges the pairing store into the DM list only", () => {
  const merged = resolveEffectiveAllowlists({
    configAllowFrom: ["owner@example.com"],
    configGroupAllowFrom: ["team@example.com"],
    storeAllowFrom: ["paired@example.com"],
  });
  assert.deepEqual(merged.allowFrom, ["owner@example.com", "paired@example.com"]);
  assert.deepEqual(merged.groupAllowFrom, ["team@example.com"], "the store must not widen stream access");
});

test("resolveEffectiveAllowlists keeps an empty stream list empty", () => {
  const merged = resolveEffectiveAllowlists({
    configAllowFrom: [],
    configGroupAllowFrom: [],
    storeAllowFrom: ["paired@example.com"],
  });
  assert.deepEqual(merged.allowFrom, ["paired@example.com"]);
  assert.deepEqual(merged.groupAllowFrom, [], "pairing alone authorises no stream");
});

test("resolveEffectiveAllowlists keeps the caller's DM fallback intact", () => {
  // The monitor passes the DM list when no groupAllowFrom is configured.
  const merged = resolveEffectiveAllowlists({
    configAllowFrom: ["owner@example.com"],
    configGroupAllowFrom: ["owner@example.com"],
    storeAllowFrom: ["paired@example.com"],
  });
  assert.deepEqual(merged.groupAllowFrom, ["owner@example.com"]);
});

test("resolveEffectiveAllowlists de-duplicates and preserves order", () => {
  const merged = resolveEffectiveAllowlists({
    configAllowFrom: ["a@example.com", "b@example.com"],
    configGroupAllowFrom: [],
    storeAllowFrom: ["b@example.com", "c@example.com"],
  });
  assert.deepEqual(merged.allowFrom, ["a@example.com", "b@example.com", "c@example.com"]);
});

// ── #349: engagement clears the mention gate only ──────────────────────────
const groupCtx = (overrides: Record<string, unknown> = {}) => ({
  kind: "channel" as const,
  senderId: "alice@example.com",
  senderName: "Alice",
  dmPolicy: "pairing",
  groupPolicy: "open",
  senderAllowedForCommands: false,
  groupAllowedForCommands: false,
  effectiveGroupAllowFromLength: 0,
  shouldRequireMention: true,
  wasMentioned: false,
  isControlCommand: false,
  commandAuthorized: false,
  oncharTriggered: false,
  canDetectMention: true,
  ...overrides,
});

test("a non-mentioned message in a channel needs a mention", () => {
  const result = decidePolicy(groupCtx());
  assert.equal(result.shouldDrop, true);
  assert.equal(result.reason, "mention required");
});

test("an engaged follow-up clears the mention gate", () => {
  const result = decidePolicy(groupCtx({ engagedFollowUp: true }));
  assert.equal(result.shouldDrop, false);
});

test("engagement does not bypass the allowlist or the command gate", () => {
  const allowlisted = decidePolicy(
    groupCtx({
      groupPolicy: "allowlist",
      effectiveGroupAllowFromLength: 1,
      engagedFollowUp: true,
    }),
  );
  assert.equal(allowlisted.shouldDrop, true, "not in groupAllowFrom still drops");

  const command = decidePolicy(
    groupCtx({ isControlCommand: true, engagedFollowUp: true }),
  );
  assert.equal(command.shouldDrop, true, "an unauthorised control command still drops");
});

test("soft gate dispatches an unmentioned message as observed traffic", () => {
  const result = decidePolicy(groupCtx({ softGate: true }));
  assert.equal(result.shouldDrop, false, "observed traffic is dispatched, not dropped");
  assert.equal(result.observed, true);
});

test("soft gate does not mark an addressed message", () => {
  const mentioned = decidePolicy(groupCtx({ softGate: true, wasMentioned: true }));
  assert.equal(mentioned.shouldDrop, false);
  assert.notEqual(mentioned.observed, true);

  const engaged = decidePolicy(groupCtx({ softGate: true, engagedFollowUp: true }));
  assert.notEqual(engaged.observed, true);
});

test("a pairing-only sender is not command-authorized in a stream (#378)", () => {
  // The host gate is true because the store-widened DM list matched, but there
  // is no static DM grant and no stream grant: a pairing approval must not
  // authorise `/new` in a stream.
  assert.equal(
    isChannelCommandAuthorized({
      gateAuthorized: true,
      groupAllowed: false,
      staticDmAllowed: false,
    }),
    false,
  );
  assert.equal(
    isChannelCommandAuthorized({
      gateAuthorized: true,
      groupAllowed: true,
      staticDmAllowed: false,
    }),
    true,
  );
  assert.equal(
    isChannelCommandAuthorized({
      gateAuthorized: true,
      groupAllowed: false,
      staticDmAllowed: true,
    }),
    true,
  );
  assert.equal(
    isChannelCommandAuthorized({
      gateAuthorized: false,
      groupAllowed: true,
      staticDmAllowed: true,
    }),
    false,
  );
});

test("soft gate is a dispatch decision, never an authorisation bypass", () => {
  const allowlisted = decidePolicy(
    groupCtx({
      softGate: true,
      groupPolicy: "allowlist",
      effectiveGroupAllowFromLength: 1,
    }),
  );
  assert.equal(allowlisted.shouldDrop, true, "not in groupAllowFrom still drops");

  const command = decidePolicy(
    groupCtx({ softGate: true, isControlCommand: true }),
  );
  assert.equal(command.shouldDrop, true, "an unauthorised control command still drops");
});

test("the onchar gate exempts engaged and observed traffic (#388)", () => {
  const base = {
    enabled: true,
    isReactionTrigger: false,
    oncharTriggered: false,
    wasMentioned: false,
    isControlCommand: false,
    engagedFollowUp: false,
    observed: false,
  };
  assert.equal(oncharGateDrops(base), true, "plain unaddressed onchar traffic drops");
  assert.equal(oncharGateDrops({ ...base, engagedFollowUp: true }), false);
  assert.equal(oncharGateDrops({ ...base, observed: true }), false);
  assert.equal(oncharGateDrops({ ...base, wasMentioned: true }), false);
  assert.equal(oncharGateDrops({ ...base, isControlCommand: true }), false);
  assert.equal(oncharGateDrops({ ...base, isReactionTrigger: true }), false);
  assert.equal(oncharGateDrops({ ...base, oncharTriggered: true }), false);
  assert.equal(oncharGateDrops({ ...base, enabled: false }), false);
});

test("a soft-gated message does not engage the topic (#388)", () => {
  assert.equal(
    shouldEngageTopic({ enabled: true, hasTarget: true, botSender: false, observed: false }),
    true,
  );
  assert.equal(
    shouldEngageTopic({ enabled: true, hasTarget: true, botSender: false, observed: true }),
    false,
  );
  assert.equal(
    shouldEngageTopic({ enabled: true, hasTarget: true, botSender: true, observed: false }),
    false,
  );
  assert.equal(
    shouldEngageTopic({ enabled: false, hasTarget: true, botSender: false, observed: false }),
    false,
  );
  assert.equal(
    shouldEngageTopic({ enabled: true, hasTarget: false, botSender: false, observed: false }),
    false,
  );
});
