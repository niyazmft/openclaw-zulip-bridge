import test from "node:test";
import assert from "node:assert/strict";

import { zulipMessageActions } from "../src/actions.ts";
import {
  handlePinAction,
  handleReactAction,
  handleReadAction,
  handleSearchAction,
} from "../src/actions-messages.ts";
import {
  handleChannelCreateAction,
  handleChannelEditAction,
} from "../src/actions-admin.ts";
import { updateZulipMessageFlag } from "../src/zulip/client.ts";

/**
 * Regression coverage for the 2026-12 action-surface findings:
 * - #376: `describeMessageTool` must return `{ actions }`, not `ChannelMeta`.
 * - #381: read/search scope, destructive-edit confirmation, channel-create
 *   principals, boolean parsing and strict message ids.
 */

function cfgWith(streams: string[]) {
  return {
    channels: {
      zulip: {
        url: "https://action.example.com",
        email: "bot@example.com",
        apiKey: "test-key",
        streams,
      },
    },
  };
}

function fakeClient(response?: Record<string, unknown>) {
  const calls: Array<{ path: string; body?: string }> = [];
  const client = {
    baseUrl: "https://action.example.com",
    authHeader: "",
    fetchImpl: async () =>
      new Response(JSON.stringify(response ?? { result: "success" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    request: async (path: string, init?: { body?: string }) => {
      calls.push({ path, body: init?.body });
      return response ?? { result: "success", messages: [] };
    },
  };
  return { client: client as never, calls };
}

test("describeMessageTool returns the discovery shape the host reads (#376)", () => {
  const discovery = zulipMessageActions.describeMessageTool({
    cfg: cfgWith(["general"]),
  } as never);

  assert.ok(discovery, "a configured account must advertise actions");
  assert.ok(Array.isArray(discovery.actions), "actions must be an array");
  assert.ok(discovery.actions.includes("send"));
  assert.ok(discovery.actions.includes("read"));

  // `resolveZulipAccount` falls back to ZULIP_* env vars, which is a documented
  // deployment mode. Clear them so this asserts the intended "no account" case.
  const saved = {
    ZULIP_API_KEY: process.env.ZULIP_API_KEY,
    ZULIP_EMAIL: process.env.ZULIP_EMAIL,
    ZULIP_URL: process.env.ZULIP_URL,
    ZULIP_SITE: process.env.ZULIP_SITE,
    ZULIP_REALM: process.env.ZULIP_REALM,
  };
  for (const key of Object.keys(saved)) delete process.env[key];
  try {
    const empty = zulipMessageActions.describeMessageTool({ cfg: {} } as never);
    assert.deepEqual(empty?.actions, [], "no configured account means no actions");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value !== undefined) process.env[key] = value;
    }
  }
});

test("describeMessageTool advertises actions for a named-account-only config (#376 review)", () => {
  const cfg = {
    channels: {
      zulip: {
        accounts: {
          work: {
            url: "https://work.example.com",
            email: "bot@work.example.com",
            apiKey: "work-key",
          },
        },
      },
    },
  };
  const discovery = zulipMessageActions.describeMessageTool({ cfg } as never);
  assert.ok(discovery?.actions.includes("send"));
  assert.ok(discovery?.actions.includes("read"));
});

test("read is confined to the configured stream allowlist (#381)", async () => {
  const { client, calls } = fakeClient();

  await assert.rejects(
    handleReadAction(client, { to: "stream:exec:payroll" }, "default", cfgWith(["support"])),
    /outside the configured channels\.zulip\.streams allowlist/,
  );
  assert.deepEqual(calls, [], "an out-of-scope read must not reach the API");

  const ok = await handleReadAction(
    client,
    { to: "stream:support:help" },
    "default",
    cfgWith(["support"]),
  );
  assert.equal((ok as { ok?: boolean }).ok, true);
  assert.equal(calls.length, 1);
});

test("search requires and respects a stream when the allowlist is restricted (#381)", async () => {
  const { client } = fakeClient();

  await assert.rejects(
    handleSearchAction(client, { query: "salary" }, "default", cfgWith(["support"])),
    /requires a stream/,
  );
  await assert.rejects(
    handleSearchAction(client, { query: "salary", stream: "exec" }, "default", cfgWith(["support"])),
    /outside the configured/,
  );

  const ok = await handleSearchAction(
    client,
    { query: "salary", stream: "support" },
    "default",
    cfgWith(["support"]),
  );
  assert.equal((ok as { ok?: boolean }).ok, true);
});

test("read scope resolves a numeric stream id before checking the allowlist (#381 review)", async () => {
  const client = {
    baseUrl: "https://action.example.com",
    authHeader: "",
    fetchImpl: async () =>
      new Response(JSON.stringify({ result: "success" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    request: async (requestPath: string) => {
      if (requestPath.startsWith("/users/me/subscriptions")) {
        return {
          result: "success",
          subscriptions: [{ stream_id: 42, name: "support" }],
        };
      }
      return { result: "success", messages: [] };
    },
  } as never;

  const ok = await handleReadAction(client, { stream: "42" }, "default", cfgWith(["support"]));
  assert.equal((ok as { ok?: boolean }).ok, true);

  await assert.rejects(
    handleReadAction(client, { stream: "42" }, "default", cfgWith(["exec"])),
    /outside the configured/,
  );
  await assert.rejects(
    handleReadAction(client, { stream: "43" }, "default", cfgWith(["support"])),
    /not visible/,
  );
});

test("read scope uses the dispatched account's allowlist (#381 review)", async () => {
  const { client } = fakeClient();
  const multi = {
    channels: {
      zulip: {
        accounts: {
          work: {
            url: "https://work.example.com",
            email: "work@example.com",
            apiKey: "work-key",
            streams: ["work-stream"],
          },
          personal: {
            url: "https://personal.example.com",
            email: "personal@example.com",
            apiKey: "personal-key",
            streams: ["personal-stream"],
          },
        },
      },
    },
  };

  await assert.rejects(
    handleReadAction(client, { to: "stream:personal-stream:t" }, "work", multi),
    /outside the configured/,
  );
  const ok = await handleReadAction(
    client,
    { to: "stream:work-stream:t" },
    "work",
    multi,
  );
  assert.equal((ok as { ok?: boolean }).ok, true);
});

test("channel-edit requires confirm for a rename or privacy change (#381)", async () => {
  const account = { enableAdminActions: true, email: "bot@example.com" } as never;
  const { client } = fakeClient();

  await assert.rejects(
    handleChannelEditAction(client, { streamId: "5", newName: "renamed" }, account),
    /requires confirm: true/,
  );
  await assert.rejects(
    handleChannelEditAction(client, { streamId: "5", isPrivate: true }, account),
    /requires confirm: true/,
  );

  // A description-only edit is not privacy-relevant and needs no confirmation.
  await assert.doesNotReject(
    handleChannelEditAction(client, { streamId: "5", description: "new description" }, account),
  );
});

test("channel-create confirms web-public/default and keeps the bot subscribed (#381)", async () => {
  const account = { enableAdminActions: true, email: "bot@example.com" } as never;
  const { client, calls } = fakeClient();

  await assert.rejects(
    handleChannelCreateAction(client, { stream: "new-channel", isWebPublic: true }, account),
    /requires confirm: true/,
  );

  await handleChannelCreateAction(
    client,
    {
      stream: "new-channel",
      principals: ["alice@example.com"],
      confirm: true,
    },
    account,
  );
  const body = new URLSearchParams(calls[0].body);
  const principals = JSON.parse(body.get("principals") ?? "[]");
  assert.ok(principals.includes("alice@example.com"));
  assert.ok(principals.includes("bot@example.com"), "the creating bot must be subscribed");
});

test("react remove accepts a string boolean (#381)", async () => {
  const { client } = fakeClient();
  const result = (await handleReactAction(client, {
    messageId: "42",
    emoji: "thumbsup",
    remove: "true",
  })) as { removed?: boolean; added?: string };

  assert.equal(result.removed, true);
  assert.equal(result.added, undefined);
});

test("pin rejects malformed and unsafe message ids instead of truncating them (#381)", async () => {
  const { client } = fakeClient();
  await assert.rejects(handlePinAction(client, { messageId: "123abc" }, "pin"), /Invalid messageId/);
  await assert.rejects(
    handlePinAction(client, { messageId: "-5" }, "pin"),
    /Invalid messageId/,
  );
  await assert.rejects(
    updateZulipMessageFlag(client, {
      messageId: "9007199254740993",
      flag: "starred",
      op: "add",
    }),
    /Invalid messageId/,
  );
  await assert.rejects(
    updateZulipMessageFlag(client, { messageId: "1e3", flag: "starred", op: "add" }),
    /Invalid messageId/,
  );
});
