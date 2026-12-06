import test from "node:test";
import assert from "node:assert/strict";
import { createSenderRateLimiter } from "../src/zulip/rate-limit.ts";

// #337: the limiter used to be inline in `processMessage`, so a reaction trigger
// (which called `handleMessage` directly) bypassed it entirely. Extracting it
// gives both callers one gate, and this seam.

test("allows up to the limit, then refuses, per sender", () => {
  const limiter = createSenderRateLimiter({ maxRate: 2, now: () => 1_000 });
  assert.equal(limiter.check("a@example.com").allowed, true);
  assert.equal(limiter.check("a@example.com").allowed, true);
  const third = limiter.check("a@example.com");
  assert.equal(third.allowed, false);
  assert.equal(third.count, 3);
  assert.equal(third.limit, 2);
});

test("senders do not share a budget", () => {
  const limiter = createSenderRateLimiter({ maxRate: 1, now: () => 1_000 });
  assert.equal(limiter.check("a@example.com").allowed, true);
  assert.equal(limiter.check("a@example.com").allowed, false);
  assert.equal(limiter.check("b@example.com").allowed, true);
});

test("the window resets after 60 seconds", () => {
  let at = 1_000;
  const limiter = createSenderRateLimiter({ maxRate: 1, now: () => at });
  assert.equal(limiter.check("a@example.com").allowed, true);
  assert.equal(limiter.check("a@example.com").allowed, false);
  at += 60_001;
  assert.equal(limiter.check("a@example.com").allowed, true);
});

test("maxRate 0 disables limiting", () => {
  const limiter = createSenderRateLimiter({ maxRate: 0, now: () => 1_000 });
  for (let i = 0; i < 100; i += 1) {
    assert.equal(limiter.check("a@example.com").allowed, true);
  }
});

test("an empty sender id is never limited (and never counted)", () => {
  const limiter = createSenderRateLimiter({ maxRate: 1, now: () => 1_000 });
  assert.equal(limiter.check("").allowed, true);
  assert.equal(limiter.check("").allowed, true);
  assert.equal(limiter.check("a@example.com").allowed, true);
});
