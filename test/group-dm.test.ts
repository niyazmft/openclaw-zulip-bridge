import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveDmConversationId,
  resolveDmRecipients,
} from "../src/zulip/dm-recipients.ts";
import { sendMessageZulip } from "../src/zulip/send.ts";
import { clearZulipRuntime, setZulipRuntime } from "../src/runtime.ts";

// #346: a group DM is one conversation. The reply used to go to the asker only,
// so the rest of the group never saw it and the conversation forked.

test("resolveDmRecipients returns every member of a group DM", () => {
  const recipients = resolveDmRecipients(
    {
      display_recipient: [
        { id: 1, email: "bot@example.com" },
        { id: 2, email: "alice@example.com" },
        { id: 3, email: "bob@example.com" },
      ],
    },
    "bot@example.com",
  );
  assert.deepEqual(recipients, ["alice@example.com", "bob@example.com"]);
});

test("resolveDmRecipients keeps the bot out and falls back to the sender", () => {
  assert.deepEqual(
    resolveDmRecipients(
      { display_recipient: [{ email: "bot@example.com" }], sender_email: "alice@example.com" },
      "bot@example.com",
    ),
    ["alice@example.com"],
  );
  assert.deepEqual(
    resolveDmRecipients({ sender_email: "alice@example.com" }, "bot@example.com"),
    ["alice@example.com"],
  );
});

test("resolveDmRecipients accepts the comma-separated id form", () => {
  assert.deepEqual(
    resolveDmRecipients({ display_recipient: "22,33,44" }, "11"),
    ["22", "33", "44"],
  );
});

test("resolveDmConversationId is stable for one group and differs between groups", () => {
  const bot = "bot@example.com";
  const conversation = (emails: string[]) => ({
    display_recipient: [{ email: bot }, ...emails.map((email) => ({ email }))],
  });

  // Same participant set, different order/payload → one session.
  const ab = resolveDmConversationId(conversation(["alice@example.com", "bob@example.com"]), bot);
  const ba = resolveDmConversationId(conversation(["bob@example.com", "alice@example.com"]), bot);
  assert.equal(ab, ba);
  assert.equal(ab, "alice@example.com,bob@example.com");

  // The same person in a different group must not share that session.
  const ac = resolveDmConversationId(conversation(["alice@example.com", "carol@example.com"]), bot);
  assert.notEqual(ab, ac);

  // A 1:1 DM keeps the sender as the key, so existing DM sessions stay stable.
  assert.equal(
    resolveDmConversationId(conversation(["alice@example.com"]), bot, "fallback"),
    "alice@example.com",
  );
});

// sendMessageZulip caches clients by url+email+apiKey, so each test uses its own.
let unique = 0;
function installRuntime() {
  unique += 1;
  const cfg = {
    channels: {
      zulip: {
        url: `https://groupdm${unique}.example.com`,
        email: `bot${unique}@example.com`,
        apiKey: `unique-secret-value-${unique}-abcdef`,
      },
    },
  };
  setZulipRuntime({
    config: { current: () => cfg },
    logging: { getChildLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }), shouldLogVerbose: () => false },
    log: () => {},
    error: () => {},
    paths: { dataDir: "/tmp" },
    channel: {
      text: { resolveMarkdownTableMode: () => "off", convertMarkdownTables: (t: string) => t },
      activity: { record: () => {} },
    },
  } as never);
  return cfg;
}

test("a group-DM reply addresses every recipient", async () => {
  installRuntime();
  const realFetch = globalThis.fetch;
  let sentTo: string[] = [];
  globalThis.fetch = (async (_url: unknown, init: { body?: string }) => {
    const body = new URLSearchParams(String(init?.body ?? ""));
    sentTo = JSON.parse(body.get("to") ?? "[]");
    return new Response(JSON.stringify({ result: "success", id: 99 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as never;
  try {
    await sendMessageZulip("user:alice@example.com,bob@example.com,carol@example.com", "hello group");
    assert.deepEqual(sentTo, [
      "alice@example.com",
      "bob@example.com",
      "carol@example.com",
    ]);
  } finally {
    globalThis.fetch = realFetch;
    clearZulipRuntime();
  }
});

test("a 1:1 DM still addresses one recipient", async () => {
  installRuntime();
  const realFetch = globalThis.fetch;
  let sentTo: string[] = [];
  globalThis.fetch = (async (_url: unknown, init: { body?: string }) => {
    const body = new URLSearchParams(String(init?.body ?? ""));
    sentTo = JSON.parse(body.get("to") ?? "[]");
    return new Response(JSON.stringify({ result: "success", id: 100 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as never;
  try {
    await sendMessageZulip("user:alice@example.com", "hello you");
    assert.deepEqual(sentTo, ["alice@example.com"]);
  } finally {
    globalThis.fetch = realFetch;
    clearZulipRuntime();
  }
});
