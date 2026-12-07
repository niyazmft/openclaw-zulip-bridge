import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveStreamChatmode,
  resolveStreamOverrides,
} from "../src/zulip/stream-overrides.ts";

test("streamOverrides: absent or empty input is off", () => {
  assert.deepEqual(resolveStreamOverrides(undefined), {});
  assert.deepEqual(resolveStreamOverrides(null), {});
  assert.deepEqual(resolveStreamOverrides("   "), {});
  assert.deepEqual(resolveStreamOverrides({}), {});
});

test("streamOverrides: reads an object and a JSON string", () => {
  const expected = { "bot lab": { chatmode: "onmessage" } };
  assert.deepEqual(
    resolveStreamOverrides({ "bot lab": { chatmode: "onmessage" } }),
    expected,
  );
  assert.deepEqual(
    resolveStreamOverrides('{"bot lab": {"chatmode": "onmessage"}}'),
    expected,
  );
});

test("streamOverrides: matching is case-insensitive on the stream name", () => {
  const overrides = resolveStreamOverrides({ "Bot Lab": { chatmode: "onmessage" } });
  assert.equal(resolveStreamChatmode(overrides, "bot lab", "oncall"), "onmessage");
  assert.equal(resolveStreamChatmode(overrides, "BOT LAB", "oncall"), "onmessage");
});

test("streamOverrides: only chatmode is supported, and unknown keys are warned", () => {
  const warnings: string[] = [];
  const overrides = resolveStreamOverrides(
    { main: { chatmode: "onmessage", requireMention: false } },
    (warning) => warnings.push(warning),
  );
  assert.deepEqual(overrides, { main: { chatmode: "onmessage" } });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /requireMention is not supported/);
});

test("streamOverrides: malformed input is ignored and warned, never thrown", () => {
  const warnings: string[] = [];
  assert.deepEqual(
    resolveStreamOverrides("{not json", (warning) => warnings.push(warning)),
    {},
  );
  assert.deepEqual(
    resolveStreamOverrides(["onmessage"], (warning) => warnings.push(warning)),
    {},
  );
  assert.deepEqual(
    resolveStreamOverrides({ main: "onmessage" }, (warning) => warnings.push(warning)),
    {},
  );
  assert.equal(warnings.length, 3);
});

test("streamOverrides: an invalid chatmode is ignored", () => {
  const warnings: string[] = [];
  const overrides = resolveStreamOverrides(
    { main: { chatmode: "always" } },
    (warning) => warnings.push(warning),
  );
  assert.deepEqual(overrides, {});
  assert.match(warnings[0], /must be oncall, onmessage or onchar/);
});

test("resolveStreamChatmode: falls back when the stream has no override", () => {
  const overrides = resolveStreamOverrides({ main: { chatmode: "onmessage" } });
  assert.equal(resolveStreamChatmode(overrides, "other", "oncall"), "oncall");
  assert.equal(resolveStreamChatmode(overrides, "", "onchar"), "onchar");
  assert.equal(resolveStreamChatmode(overrides, undefined, undefined), undefined);
});
