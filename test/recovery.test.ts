import test from "node:test";
import assert from "node:assert/strict";
import {
  RECOVERY_MAX_DISPATCH,
  recoverInterruptedMessages,
} from "../src/zulip/recovery.ts";

// #347: recovery used to scan DMs only and had no cap, so a stream mention that
// arrived during a restart was never answered, and a crash window with many
// stale 👀 reactions started that many concurrent runs on a freshly booted host.

const BOT = { email: "bot@example.com", id: "1" };
const START = "eyes";
const END = "check";
const ERROR = "warning";

function stale(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    sender_email: "alice@example.com",
    sender_id: 7,
    reactions: [{ emoji_name: START, user: { email: BOT.email, id: Number(BOT.id) } }],
    ...overrides,
  };
}

function fakeClient(byOperand: Record<string, unknown[]>) {
  const calls: string[] = [];
  return {
    calls,
    client: {
      request: async (path: string) => {
        const qs = new URLSearchParams(path.split("?")[1] ?? "");
        const narrow = JSON.parse(qs.get("narrow") ?? "[]") as Array<{ operand: string }>;
        const operand = narrow[0]?.operand ?? "";
        calls.push(operand);
        return { result: "success", messages: byOperand[operand] ?? [] };
      },
    } as never,
  };
}

function params(client: unknown, handled: any[], logs: Array<[string, any]>) {
  return {
    client: client as never,
    botEmail: BOT.email,
    botUserId: BOT.id,
    botUsername: "bot",
    baseUrl: "https://zulip.example.com",
    accountId: "default",
    reactionStart: START,
    reactionSuccess: END,
    reactionError: ERROR,
    logVerboseMessage: () => {},
    logger: {
      info: (msg: string, data?: any) => logs.push([msg, data]),
      error: () => {},
    },
    handleMessage: async (m: any) => {
      handled.push(m);
    },
  };
}

test("recovery scans DMs and stream mentions and preserves stream/topic", async () => {
  const handled: any[] = [];
  const logs: Array<[string, any]> = [];
  const { client, calls } = fakeClient({
    private: [],
    mentioned: [stale(900, { stream_id: 42, subject: "release-plan" })],
  });
  const recovered = await recoverInterruptedMessages(params(client, handled, logs));
  assert.equal(recovered, 1);
  assert.deepEqual(calls, ["private", "mentioned"]);
  assert.equal(handled[0].stream_id, 42);
  assert.equal(handled[0].subject, "release-plan");
  assert.equal(
    handled[0]._recoveryFreshSession,
    true,
    "the monitor must start a fresh session for a recovery",
  );
  assert.equal(handled[0]._recoveryBypassDedupe, true, "the dedupe gate must not eat a recovery");
});

test("recovery caps re-dispatches and says why", async () => {
  const handled: any[] = [];
  const logs: Array<[string, any]> = [];
  const many = Array.from({ length: RECOVERY_MAX_DISPATCH + 3 }, (_, i) => stale(1000 + i));
  const { client } = fakeClient({ private: many, mentioned: [] });
  const recovered = await recoverInterruptedMessages(params(client, handled, logs));
  assert.equal(recovered, RECOVERY_MAX_DISPATCH);
  assert.equal(handled.length, RECOVERY_MAX_DISPATCH);
  const cap = logs.find(([msg]) => msg === "zulip recovery: dispatch cap reached");
  assert.ok(cap, "hitting the cap must be logged");
  assert.equal(cap?.[1]?.cap, RECOVERY_MAX_DISPATCH);
});

test("recovery skips answered, unmarked and bot-authored messages", async () => {
  const handled: any[] = [];
  const logs: Array<[string, any]> = [];
  const { client } = fakeClient({
    private: [
      stale(1, { reactions: [] }), // never started
      stale(2, { reactions: [{ emoji_name: END, user: { email: BOT.email, id: 1 } }] }), // done
      { id: 3, sender_email: BOT.email, sender_id: 1, reactions: [] }, // bot's own
    ],
    mentioned: [],
  });
  const recovered = await recoverInterruptedMessages(params(client, handled, logs));
  assert.equal(recovered, 0);
  assert.equal(handled.length, 0);
});
