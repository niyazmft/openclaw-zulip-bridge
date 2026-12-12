import test from "node:test";
import assert from "node:assert/strict";
import {
  splitStreamTarget,
  parseSendTarget,
  assertStringLength,
  resolveTopicName,
  parseBooleanValue,
  readBooleanParam,
  parseStringArrayParam,
  readRealmUpdateParams,
} from "../src/actions-utils.ts";

// ── splitStreamTarget ───────────────────────────────────────────────────────

test("splitStreamTarget: parses stream:name format", () => {
  const result = splitStreamTarget("stream:general");
  assert.equal(result.stream, "general");
  assert.equal(result.topic, undefined);
});

test("splitStreamTarget: parses stream:name/topic format", () => {
  const result = splitStreamTarget("stream:general/updates");
  assert.equal(result.stream, "general");
  assert.equal(result.topic, "updates");
});

test("splitStreamTarget: parses #name format", () => {
  const result = splitStreamTarget("#general");
  assert.equal(result.stream, "general");
  assert.equal(result.topic, undefined);
});

test("splitStreamTarget: parses #name/topic format", () => {
  const result = splitStreamTarget("#general/updates");
  assert.equal(result.stream, "general");
  assert.equal(result.topic, "updates");
});

test("splitStreamTarget: parses the canonical stream:NAME:TOPIC form (#375)", () => {
  const result = splitStreamTarget("stream:general:PR #371 review");
  assert.equal(result.stream, "general");
  assert.equal(result.topic, "PR #371 review");
});

test("splitStreamTarget: earliest separator wins for the # form (#375 review)", () => {
  const result = splitStreamTarget("#general/PR #1: draft");
  assert.equal(result.stream, "general");
  assert.equal(result.topic, "PR #1: draft");
});

test("splitStreamTarget: a canonical topic containing ' topic: ' keeps the stream (#375 review)", () => {
  const result = splitStreamTarget("stream:general:my topic: draft");
  assert.equal(result.stream, "general");
  assert.equal(result.topic, "my topic: draft");
});

test("splitStreamTarget: bare stream/topic keeps the legacy slash shorthand", () => {
  const result = splitStreamTarget("support/payroll");
  assert.equal(result.stream, "support");
  assert.equal(result.topic, "payroll");
});

test("splitStreamTarget: keeps ':' and '/' inside the topic (#375)", () => {
  const colon = splitStreamTarget("stream:general:CI: nightly");
  assert.equal(colon.stream, "general");
  assert.equal(colon.topic, "CI: nightly");

  const slash = splitStreamTarget("stream:general:deploy/docs");
  assert.equal(slash.stream, "general");
  assert.equal(slash.topic, "deploy/docs");
});

test("splitStreamTarget: parses the bare legacy topic: form", () => {
  // The legacy suffix is only applied to bare input; on a prefixed target it
  // would corrupt a topic that literally contains " topic: " (#375 review).
  const result = splitStreamTarget("general topic: updates");
  assert.equal(result.stream, "general");
  assert.equal(result.topic, "updates");
});

test("splitStreamTarget: trims whitespace", () => {
  const result = splitStreamTarget("  stream:  general  /  updates  ");
  assert.equal(result.stream, "general");
  assert.equal(result.topic, "updates");
});

test("splitStreamTarget: throws on empty input", () => {
  assert.throws(() => splitStreamTarget(""), /Stream is required/);
  assert.throws(() => splitStreamTarget("   "), /Stream is required/);
});

test("splitStreamTarget: throws on empty stream after prefix", () => {
  assert.throws(() => splitStreamTarget("stream:"), /Stream name is required/);
  assert.throws(() => splitStreamTarget("#"), /Stream name is required/);
});

// ── parseSendTarget ─────────────────────────────────────────────────────────

test("parseSendTarget: parses stream:name:topic format", () => {
  const result = parseSendTarget("stream:general:updates");
  assert.equal(result.kind, "stream");
  assert.equal(result.stream, "general");
  assert.equal(result.topic, "updates");
});

test("parseSendTarget: parses user:email format", () => {
  const result = parseSendTarget("user:test@example.com");
  assert.equal(result.kind, "user");
  assert.deepEqual(result.emails, ["test@example.com"]);
});

test("parseSendTarget: parses a multi-recipient user list (#346)", () => {
  const result = parseSendTarget("user:a@example.com,b@example.com, c@example.com");
  assert.equal(result.kind, "user");
  assert.deepEqual(result.emails, ["a@example.com", "b@example.com", "c@example.com"]);
});

test("parseSendTarget: defaults the topic when the stream has none (#375)", () => {
  const result = parseSendTarget("stream:general");
  assert.equal(result.kind, "stream");
  assert.equal(result.stream, "general");
  assert.equal(result.topic, "general");
});

test("parseSendTarget: preserves ':', '#' and '/' in the topic (#375)", () => {
  const cases: Array<[string, string]> = [
    ["stream:general:PR #371 review", "PR #371 review"],
    ["stream:general:CI: nightly", "CI: nightly"],
    ["stream:general:deploy/docs", "deploy/docs"],
    ["#general/PR #371 review", "PR #371 review"],
  ];
  for (const [raw, topic] of cases) {
    const result = parseSendTarget(raw);
    assert.equal(result.kind, "stream");
    assert.equal(result.stream, "general");
    assert.equal(result.topic, topic, raw);
  }
});

test("parseSendTarget: accepts the advertised #stream and @email forms (#375)", () => {
  const hash = parseSendTarget("#general/updates");
  assert.equal(hash.kind, "stream");
  assert.equal(hash.stream, "general");
  assert.equal(hash.topic, "updates");

  const bareHash = parseSendTarget("#general");
  assert.equal(bareHash.kind, "stream");
  assert.equal(bareHash.stream, "general");
  assert.equal(bareHash.topic, "general");

  const email = parseSendTarget("@a@example.com");
  assert.equal(email.kind, "user");
  assert.deepEqual(email.emails, ["a@example.com"]);
});

test("parseSendTarget: throws on empty input", () => {
  assert.throws(() => parseSendTarget(""), /Recipient is required/);
  assert.throws(() => parseSendTarget("   "), /Recipient is required/);
});

test("parseSendTarget: treats a bare value as a stream target", () => {
  const result = parseSendTarget("general");
  assert.equal(result.kind, "stream");
  assert.equal(result.stream, "general");
  assert.equal(result.topic, "general");
});

test("parseSendTarget: throws on empty email for user", () => {
  assert.throws(() => parseSendTarget("user:"), /Email is required/);
});

// ── assertStringLength ───────────────────────────────────────────────────────

test("assertStringLength: does not throw for short strings", () => {
  assert.doesNotThrow(() => assertStringLength("hello", "field"));
});

test("assertStringLength: does not throw at exact max", () => {
  assert.doesNotThrow(() => assertStringLength("x".repeat(10000), "field", 10000));
});

test("assertStringLength: throws for strings over max", () => {
  assert.throws(() => assertStringLength("x".repeat(10001), "field", 10000), /field must be/);
});

test("assertStringLength: uses default max of 10000", () => {
  assert.throws(() => assertStringLength("x".repeat(10001), "field"), /field must be/);
});

// ── resolveTopicName ─────────────────────────────────────────────────────────

test("resolveTopicName: adds checkmark prefix to unresolved topic", () => {
  const result = resolveTopicName("updates");
  assert.equal(result.topic, "✔ updates");
  assert.equal(result.alreadyResolved, false);
});

test("resolveTopicName: detects already resolved with ✔ prefix", () => {
  const result = resolveTopicName("✔ updates");
  assert.equal(result.topic, "✔ updates");
  assert.equal(result.alreadyResolved, true);
});

test("resolveTopicName: detects already resolved with ✅ prefix", () => {
  const result = resolveTopicName("✅ updates");
  assert.equal(result.topic, "✅ updates");
  assert.equal(result.alreadyResolved, true);
});

test("resolveTopicName: trims whitespace", () => {
  const result = resolveTopicName("  updates  ");
  assert.equal(result.topic, "✔ updates");
});

test("resolveTopicName: returns empty for empty input", () => {
  const result = resolveTopicName("");
  assert.equal(result.topic, "");
  assert.equal(result.alreadyResolved, false);
});

// ── parseBooleanValue ────────────────────────────────────────────────────────

test("parseBooleanValue: returns boolean as-is", () => {
  assert.equal(parseBooleanValue(true), true);
  assert.equal(parseBooleanValue(false), false);
});

test("parseBooleanValue: parses truthy numbers", () => {
  assert.equal(parseBooleanValue(1), true);
  assert.equal(parseBooleanValue(0), false);
});

test("parseBooleanValue: returns undefined for non-0/1 numbers", () => {
  assert.equal(parseBooleanValue(2), undefined);
  assert.equal(parseBooleanValue(-1), undefined);
});

test("parseBooleanValue: parses truthy strings", () => {
  assert.equal(parseBooleanValue("true"), true);
  assert.equal(parseBooleanValue("1"), true);
  assert.equal(parseBooleanValue("yes"), true);
  assert.equal(parseBooleanValue("y"), true);
  assert.equal(parseBooleanValue("on"), true);
  assert.equal(parseBooleanValue("TRUE"), true);
  assert.equal(parseBooleanValue("Yes"), true);
});

test("parseBooleanValue: parses falsy strings", () => {
  assert.equal(parseBooleanValue("false"), false);
  assert.equal(parseBooleanValue("0"), false);
  assert.equal(parseBooleanValue("no"), false);
  assert.equal(parseBooleanValue("n"), false);
  assert.equal(parseBooleanValue("off"), false);
});

test("parseBooleanValue: returns undefined for unknown strings", () => {
  assert.equal(parseBooleanValue("maybe"), undefined);
  assert.equal(parseBooleanValue(""), undefined);
});

test("parseBooleanValue: returns undefined for objects/arrays", () => {
  assert.equal(parseBooleanValue({}), undefined);
  assert.equal(parseBooleanValue([]), undefined);
});

// ── readBooleanParam ─────────────────────────────────────────────────────────

test("readBooleanParam: reads from first matching key", () => {
  const result = readBooleanParam({ inviteOnly: true }, "inviteOnly", "invite_only", "is_private");
  assert.equal(result, true);
});

test("readBooleanParam: tries fallback keys", () => {
  const result = readBooleanParam({ is_private: true }, "inviteOnly", "invite_only", "is_private");
  assert.equal(result, true);
});

test("readBooleanParam: returns undefined when no keys match", () => {
  const result = readBooleanParam({ other: true }, "inviteOnly", "invite_only");
  assert.equal(result, undefined);
});

test("readBooleanParam: returns undefined for empty params", () => {
  const result = readBooleanParam({}, "inviteOnly");
  assert.equal(result, undefined);
});

// ── parseStringArrayParam ────────────────────────────────────────────────────

test("parseStringArrayParam: returns array as-is", () => {
  const result = parseStringArrayParam({ users: ["alice", "bob"] }, "users");
  assert.deepEqual(result, ["alice", "bob"]);
});

test("parseStringArrayParam: splits comma-separated string", () => {
  const result = parseStringArrayParam({ users: "alice,bob,charlie" }, "users");
  assert.deepEqual(result, ["alice", "bob", "charlie"]);
});

test("parseStringArrayParam: splits newline-separated string", () => {
  const result = parseStringArrayParam({ users: "alice\nbob\ncharlie" }, "users");
  assert.deepEqual(result, ["alice", "bob", "charlie"]);
});

test("parseStringArrayParam: wraps single number in array", () => {
  const result = parseStringArrayParam({ users: 42 }, "users");
  assert.deepEqual(result, [42]);
});

test("parseStringArrayParam: returns empty array for empty string", () => {
  const result = parseStringArrayParam({ users: "" }, "users");
  assert.deepEqual(result, []);
});

test("parseStringArrayParam: returns undefined when key not present", () => {
  const result = parseStringArrayParam({ other: "value" }, "users");
  assert.equal(result, undefined);
});

test("parseStringArrayParam: trims whitespace from entries", () => {
  const result = parseStringArrayParam({ users: " alice , bob " }, "users");
  assert.deepEqual(result, ["alice", "bob"]);
});

test("parseStringArrayParam: filters empty entries", () => {
  const result = parseStringArrayParam({ users: "alice,,bob," }, "users");
  assert.deepEqual(result, ["alice", "bob"]);
});

// ── readRealmUpdateParams ────────────────────────────────────────────────────

test("readRealmUpdateParams: parses object settings", () => {
  const result = readRealmUpdateParams({
    settings: { name: "New Name", description: "New desc" },
  });
  assert.deepEqual(result, { name: "New Name", description: "New desc" });
});

test("readRealmUpdateParams: parses JSON string settings", () => {
  const result = readRealmUpdateParams({
    settings: '{"name": "New Name", "description": "New desc"}',
  });
  assert.deepEqual(result, { name: "New Name", description: "New desc" });
});

test("readRealmUpdateParams: throws on unsupported settings", () => {
  assert.throws(
    () => readRealmUpdateParams({ settings: { invite_required: true } }),
    /Unsupported organization setting/,
  );
});

test("readRealmUpdateParams: throws on empty settings", () => {
  assert.throws(
    () => readRealmUpdateParams({ settings: {} }),
    /at least one field/,
  );
});

test("readRealmUpdateParams: throws on missing settings", () => {
  assert.throws(
    () => readRealmUpdateParams({}),
    /settings are required/,
  );
});

test("readRealmUpdateParams: throws on invalid JSON string", () => {
  assert.throws(
    () => readRealmUpdateParams({ settings: "not json" }),
    /JSON object/,
  );
});

test("readRealmUpdateParams: throws on array settings", () => {
  assert.throws(
    () => readRealmUpdateParams({ settings: ["a", "b"] }),
    /key\/value object/,
  );
});
