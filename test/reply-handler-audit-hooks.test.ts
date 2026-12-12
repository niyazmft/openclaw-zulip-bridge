import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import { dispatchZulipReply } from "../src/zulip/reply-handler.js";
import {
  auditOutboundSend,
  clearOutboundSendTracker,
} from "../src/zulip/outbound-audit.js";
import { MemoryLeakBlockedError } from "../src/zulip/memory-guard.js";

// The action-path delivery tracker is process-wide; isolate every test.
beforeEach(() => clearOutboundSendTracker());

// Regression guard for #326 (cause 3).
//
// `onDeliverEmpty` used to be called inside the `if (trace) { … }` block, so it only
// fired when `activityTrace` was enabled — and that is off by default. On a default
// config a run that delivered nothing therefore left no record at all: no
// `deliver_payload` (nothing was delivered), no `deliver_empty` (unreachable). Since
// plugin child-logger output does not reach the host log on every host, the audit log
// is the only durable surface, and it could not tell a working channel from a silently
// broken one. These tests pin the hook to being independent of activity tracing.

/**
 * Minimal host surface for `dispatchZulipReply`, mirroring
 * `reply-handler-trace.test.ts`. `deliverText` undefined means the host never calls
 * the deliver callback; a string (including "") makes it deliver once.
 */
function makeCore(options?: {
  dispatchError?: unknown;
  deliverText?: string;
  deliverPayload?: Record<string, unknown>;
  chunks?: string[];
  /** Simulates the agent's `message` tool sending through the action path. */
  onDispatch?: () => void;
}) {
  const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  return {
    logging: { getChildLogger: () => noopLogger, shouldLogVerbose: () => false },
    log: () => {},
    error: () => {},
    paths: { dataDir: undefined },
    system: { enqueueSystemEvent: () => {} },
    channel: {
      reply: {
        createReplyDispatcherWithTyping: (args: any) => ({
          dispatcher: args,
          replyOptions: {},
          markDispatchIdle: () => {},
        }),
        dispatchReplyFromConfig: async ({ dispatcher }: any) => {
          if (options?.dispatchError) throw options.dispatchError;
          options?.onDispatch?.();
          if (options?.deliverPayload) {
            await dispatcher.deliver(options.deliverPayload);
          } else if (options?.deliverText !== undefined) {
            await dispatcher.deliver({ text: options.deliverText });
          }
        },
      },
      text: {
        convertMarkdownTables: (text: string) => text,
        resolveChunkMode: () => "length",
        chunkMarkdownTextWithMode: (text: string) => options?.chunks ?? [text],
        resolveMarkdownTableMode: () => "off",
      },
      activity: { record: () => {} },
      media: {},
    },
  } as any;
}

function makeParams(overrides: Record<string, unknown> = {}) {
  return {
    core: makeCore(),
    cfg: {},
    account: { accountId: "default", config: {} },
    route: { sessionKey: "zulip:default:stream:1:general" },
    client: {},
    ctxPayload: { Body: "please fix it", SessionKey: "zulip:default:stream:1:general" },
    isDM: false,
    senderId: "user@example.com",
    senderNumericId: 5,
    streamId: "1",
    topic: "general",
    messageId: "100",
    botUsername: "bot",
    onModelSelected: () => {},
    prefixOptions: {},
    tableMode: "off",
    textLimit: 4000,
    to: "stream:main:general",
    logVerboseMessage: () => {},
    ...overrides,
  } as any;
}

test("deliver_payload fires for an ordinary (non-command) delivered reply", async () => {
  // The dispatcher delivery is the most common outcome in the channel, so it has to
  // be audited. It used to be gated on `isCommandTurn`, which meant a normal reply
  // produced no outbound record while a *dropped* one produced `deliver_skipped` —
  // exactly the asymmetry that made a working reply look like silence (#326).
  const payloads: Array<{ textLen: number; isStatusNotice: boolean }> = [];
  await dispatchZulipReply(
    makeParams({
      core: makeCore({ deliverText: "here is the answer" }),
      isCommandTurn: false,
      onDeliverPayload: (info: any) => payloads.push(info),
    }),
  );

  assert.equal(payloads.length, 1, "an ordinary delivered reply must be audited");
  assert.equal(payloads[0].textLen, "here is the answer".length);
  assert.equal(payloads[0].isStatusNotice, false);
});

test("deliver_payload still reports command-turn status notices", async () => {
  const payloads: Array<{ isStatusNotice: boolean }> = [];
  await dispatchZulipReply(
    makeParams({
      core: makeCore({ deliverText: "New session started." }),
      isCommandTurn: true,
      onDeliverPayload: (info: any) => payloads.push(info),
    }),
  );

  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].isStatusNotice, false); // the fake core does not mark it
});

test("deliver_empty fires with activity tracing OFF (no traceManager)", async () => {
  const calls: Array<{ elapsedMs: number; isCommandTurn: boolean }> = [];
  await dispatchZulipReply(
    makeParams({ onDeliverEmpty: (info: any) => calls.push(info) }),
  );

  assert.equal(calls.length, 1, "a run that delivered nothing must be audited exactly once");
  assert.equal(typeof calls[0].elapsedMs, "number");
  assert.ok(calls[0].elapsedMs >= 0);
  assert.equal(calls[0].isCommandTurn, false);
});

test("deliver_empty carries the command-turn flag through", async () => {
  const calls: Array<{ isCommandTurn: boolean }> = [];
  await dispatchZulipReply(
    makeParams({
      isCommandTurn: true,
      onDeliverEmpty: (info: any) => calls.push(info),
    }),
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].isCommandTurn, true);
});

test("deliver_empty does not fire when a payload was delivered", async () => {
  const calls: unknown[] = [];
  await dispatchZulipReply(
    makeParams({
      core: makeCore({ deliverText: "here is the answer" }),
      // A payload reaching the channel is not delivery; the send has to succeed.
      sendText: async () => ({ messageId: "m-1", channelId: "1" }),
      onDeliverEmpty: (info: any) => calls.push(info),
    }),
  );

  assert.deepEqual(calls, [], "a delivered run must not look empty");
});

test("deliver_empty does not fire when the dispatch threw", async () => {
  const calls: unknown[] = [];
  const result = await dispatchZulipReply(
    makeParams({
      core: makeCore({ dispatchError: new Error("model exploded") }),
      onDeliverEmpty: (info: any) => calls.push(info),
    }),
  );

  assert.ok(result.dispatchError instanceof Error, "the dispatch error is still propagated");
  assert.deepEqual(calls, [], "a failed run is reported as a failure, not as empty");
});

test("deliver_empty does not fire when the run was aborted", async () => {
  const calls: unknown[] = [];
  const controller = new AbortController();
  controller.abort();

  await dispatchZulipReply(
    makeParams({
      abortSignal: controller.signal,
      onDeliverEmpty: (info: any) => calls.push(info),
    }),
  );

  assert.deepEqual(calls, [], "a cancelled run must not be reported as an empty one");
});

test("deliver_empty still fires when a trace is active (no double reporting)", async () => {
  // The hook moved out of the trace block; make sure it did not also stay inside it.
  const calls: unknown[] = [];
  const posts: string[] = [];
  const traceManager = {
    start: ({ target, title }: any) => {
      posts.push(title);
      return {
        id: "trace-1",
        sessionKey: "zulip:default:stream:1:general",
        finish: () => {},
        settle: async () => {},
        step: () => {},
        failStep: () => {},
      };
    },
    findBySessionKey: () => undefined,
    findByRunId: () => undefined,
    stop: () => {},
  };

  await dispatchZulipReply(
    makeParams({
      traceManager: traceManager as any,
      traceTitle: "no reply run",
      onDeliverEmpty: (info: any) => calls.push(info),
    }),
  );

  assert.equal(calls.length, 1, "exactly one deliver_empty, trace on or off");
});

// ── Cause 4: the auto-send fallback rescue ──────────────────────────────────

function makeFallbackParams(overrides: Record<string, unknown> = {}) {
  const sent: Array<{ to: string; text: string }> = [];
  const fallbackCalls: Array<{ textLen: number; chunks: number; isCommandTurn: boolean }> = [];
  const emptyCalls: unknown[] = [];
  return {
    sent,
    fallbackCalls,
    emptyCalls,
    params: makeParams({
      account: { accountId: "default", config: {}, autoSendOnMissingTool: true },
      route: {
        sessionKey: "zulip:default:stream:1:general",
        agentId: "enkidu",
        mainSessionKey: "zulip:default:stream:1:general",
      },
      sendText: async (to: string, text: string) => {
        sent.push({ to, text });
        return { messageId: `m-${sent.length}`, channelId: "1" };
      },
      fallbackReader: async () => ["rescued answer"],
      onDeliverFallback: (info: any) => fallbackCalls.push(info),
      onDeliverEmpty: (info: any) => emptyCalls.push(info),
      ...overrides,
    }),
  };
}

test("deliver_fallback fires when the auto-send rescue sends a reply", async () => {
  const { params, sent, fallbackCalls, emptyCalls } = makeFallbackParams();

  await dispatchZulipReply(params);

  assert.equal(sent.length, 1, "the rescue actually sent the text");
  assert.equal(sent[0].text, "rescued answer");
  assert.equal(fallbackCalls.length, 1, "the rescue must be audited");
  assert.equal(fallbackCalls[0].textLen, "rescued answer".length);
  assert.equal(fallbackCalls[0].chunks, 1);
  assert.equal(fallbackCalls[0].isCommandTurn, false);
  assert.deepEqual(
    emptyCalls,
    [],
    "a rescued run delivered something, so it must not also report empty",
  );
});

test("deliver_fallback carries the command-turn flag", async () => {
  const { params, fallbackCalls } = makeFallbackParams({ isCommandTurn: true });

  await dispatchZulipReply(params);

  assert.equal(fallbackCalls.length, 1);
  assert.equal(fallbackCalls[0].isCommandTurn, true);
});

test("deliver_fallback does not fire when the host delivered normally", async () => {
  const { params, fallbackCalls } = makeFallbackParams({
    core: makeCore({ deliverText: "delivered by the host" }),
  });

  await dispatchZulipReply(params);

  assert.deepEqual(fallbackCalls, [], "no rescue happened, so nothing to report");
});

// ── #374: a failed send must not be reported as delivered ───────────────────

test("a failed send is not reported as delivered (#374)", async () => {
  const emptyCalls: Array<{ deliveryError?: string }> = [];
  const result = await dispatchZulipReply(
    makeParams({
      core: makeCore({ deliverText: "the answer" }),
      sendText: async () => {
        throw new Error("Zulip API 500: send failed");
      },
      onDeliverEmpty: (info: any) => emptyCalls.push(info),
    }),
  );

  assert.equal(result.deliveredAny, false, "nothing landed, so nothing was delivered");
  assert.equal(emptyCalls.length, 1, "the failed run must be audited as empty");
  assert.match(String(emptyCalls[0].deliveryError), /Zulip API 500/);
});

test("a partial send failure is audited as deliver_partial (#374)", async () => {
  const partialCalls: any[] = [];
  const emptyCalls: unknown[] = [];
  let attempt = 0;
  const result = await dispatchZulipReply(
    makeParams({
      core: makeCore({ deliverText: "two chunks", chunks: ["one", "two"] }),
      sendText: async () => {
        attempt += 1;
        if (attempt === 2) throw new Error("Zulip API 500: second chunk failed");
        return { messageId: `m-${attempt}`, channelId: "1" };
      },
      onDeliverError: (info: any) => partialCalls.push(info),
      onDeliverEmpty: (info: any) => emptyCalls.push(info),
    }),
  );

  assert.equal(result.deliveredAny, true, "the first chunk landed");
  assert.equal(partialCalls.length, 1, "the failed second chunk must be audited");
  assert.match(String(partialCalls[0].error), /Zulip API 500/);
  assert.equal(partialCalls[0].deliveredAny, true);
  assert.deepEqual(emptyCalls, [], "this is not an empty run");
});

test("a failed send does not trigger the trajectory rescue (#374)", async () => {
  let readerCalled = false;
  const result = await dispatchZulipReply(
    makeParams({
      core: makeCore({ deliverText: "the answer" }),
      route: {
        sessionKey: "zulip:default:stream:1",
        mainSessionKey: "zulip:default:stream:1",
        agentId: "enkidu",
      },
      sendText: async () => {
        throw new Error("Zulip API 500: send failed");
      },
      fallbackReader: async () => {
        readerCalled = true;
        return ["rescued answer"];
      },
    }),
  );

  assert.equal(readerCalled, false, "a failed send must not be rescued into a duplicate reply");
  assert.equal(result.deliveredAny, false);
});

test("a failed rescue carries its delivery error (#374)", async () => {
  const emptyCalls: any[] = [];
  const { params } = makeFallbackParams({
    sendText: async () => {
      throw new Error("Zulip API 500: rescue failed");
    },
    onDeliverEmpty: (info: any) => emptyCalls.push(info),
  });

  const result = await dispatchZulipReply(params);

  assert.equal(result.deliveredAny, false);
  assert.equal(emptyCalls.length, 1);
  assert.match(String(emptyCalls[0].deliveryError), /rescue failed/);
});

test("a partial rescue send is recorded as delivered and audited (#374)", async () => {
  const fallbackCalls: any[] = [];
  const partialCalls: any[] = [];
  let attempt = 0;
  const { params } = makeFallbackParams({
    core: makeCore({ chunks: ["one", "two"] }),
    sendText: async () => {
      attempt += 1;
      if (attempt === 2) throw new Error("Zulip API 500: second rescue chunk failed");
      return { messageId: `m-${attempt}`, channelId: "1" };
    },
    onDeliverFallback: (info: any) => fallbackCalls.push(info),
    onDeliverError: (info: any) => partialCalls.push(info),
  });

  const result = await dispatchZulipReply(params);

  assert.equal(result.deliveredAny, true, "the first rescue chunk landed");
  assert.equal(fallbackCalls.length, 1, "the partial rescue is still recorded");
  assert.equal(fallbackCalls[0].chunks, 1);
  assert.equal(partialCalls.length, 1, "the failed second chunk is audited");
  assert.match(String(partialCalls[0].error), /second rescue chunk/);
});

// ── #379: the fallback must use the resolved per-topic key ──────────────────

test("fallback reads the resolved per-topic session key, not the channel base (#379)", async () => {
  let captured: string | undefined;
  const { params } = makeFallbackParams({
    route: {
      sessionKey: "zulip:default:stream:1",
      mainSessionKey: "zulip:default:stream:1",
      agentId: "enkidu",
    },
    ctxPayload: { Body: "x", SessionKey: "zulip:default:stream:1:thread:alpha" },
    fallbackReader: async (opts: any) => {
      captured = opts.sessionKey;
      return ["answer from alpha"];
    },
  });

  await dispatchZulipReply(params);

  assert.equal(captured, "zulip:default:stream:1:thread:alpha");
});

// ── #373: the thinking-placeholder edit is guarded too ──────────────────────

test("a reply delivered through the thinking placeholder is redacted (#373)", async () => {
  const secret = "SUPERSECRET-value-abcdef123456";
  const patches: Array<{ path: string; body: string }> = [];
  const client = {
    request: async (requestPath: string, init: any) => {
      if (String(requestPath).startsWith("/messages/")) {
        patches.push({ path: String(requestPath), body: String(init?.body ?? "") });
      }
      return { result: "success" };
    },
  };

  const result = await dispatchZulipReply(
    makeParams({
      cfg: { channels: { zulip: { apiKey: secret } } },
      account: { accountId: "default", config: { blockSecretLeaks: true }, apiKey: secret },
      client,
      placeholderMessageIdPromise: Promise.resolve("42"),
      core: makeCore({ deliverText: `here is the key ${secret}` }),
      sendText: async () => {
        throw new Error("must not send a second message when the placeholder edit works");
      },
    }),
  );

  assert.equal(result.deliveredAny, true);
  assert.equal(patches.length, 1, "one placeholder edit");
  assert.equal(patches[0].path, "/messages/42");
  assert.equal(
    patches[0].body.includes(secret),
    false,
    "the PATCH body must not carry the credential",
  );
  assert.match(decodeURIComponent(patches[0].body), /\[redacted\]/);
});

test("a media payload is sent, and the placeholder never carries the caption (#373/#374)", async () => {
  const secret = "SUPERSECRET-value-abcdef123456";
  const patches: Array<{ path: string; body: string }> = [];
  const sends: Array<{ text: string; mediaUrl?: string }> = [];
  const client = {
    request: async (requestPath: string, init: any) => {
      if (String(requestPath).startsWith("/messages/")) {
        patches.push({ path: String(requestPath), body: String(init?.body ?? "") });
      }
      return { result: "success" };
    },
  };

  const result = await dispatchZulipReply(
    makeParams({
      cfg: { channels: { zulip: { apiKey: secret } } },
      account: { accountId: "default", config: { blockSecretLeaks: true }, apiKey: secret },
      client,
      placeholderMessageIdPromise: Promise.resolve("77"),
      core: makeCore({
        deliverPayload: {
          text: `caption with ${secret}`,
          mediaUrl: "https://example.com/picture.png",
        },
      }),
      sendText: async (_to: string, text: string, opts: any) => {
        sends.push({ text, mediaUrl: opts?.mediaUrl });
        return { messageId: "m-media", channelId: "1" };
      },
    }),
  );

  assert.equal(result.deliveredAny, true);
  // The attachment must actually be transmitted: editing the placeholder alone
  // used to count as delivered without sending it (#374).
  assert.equal(sends.length, 1, "one media message");
  assert.equal(sends[0].mediaUrl, "https://example.com/picture.png");
  // The caption goes through `sendText` (guarded by sendMessageZulip in
  // production); the placeholder edit carries only a notice.
  assert.equal(patches.length, 1, "one placeholder notice");
  assert.equal(patches[0].path, "/messages/77");
  assert.equal(patches[0].body.includes(secret), false);
  assert.match(
    decodeURIComponent(patches[0].body.replace(/\+/g, " ")),
    /attachment sent/,
  );
});

// ── Action-path replies are deliveries too ─────────────────────────────────

test("an action-path reply counts as delivered and suppresses silent-run notices", async () => {
  clearOutboundSendTracker();
  const emptyCalls: unknown[] = [];
  const result = await dispatchZulipReply(
    makeParams({
      core: makeCore({
        onDispatch: () => {
          // What the agent's `message` tool does: send through the action path,
          // which never invokes the deliver callback.
          auditOutboundSend({
            accountId: "default",
            to: "stream:main:general",
            kind: "text",
            messageId: 999,
          });
        },
      }),
      onDeliverEmpty: (info: any) => emptyCalls.push(info),
    }),
  );

  assert.equal(result.deliveredAny, true, "the action send was a real reply");
  assert.deepEqual(emptyCalls, [], "a replied run must not be reported as silent");
});

test("a memory-guard refusal counts as delivered, so no silent-run notice is added", async () => {
  const emptyCalls: unknown[] = [];
  const result = await dispatchZulipReply(
    makeParams({
      core: makeCore({ deliverText: "Niyaz Almufti lives in Istanbul" }),
      sendText: async () => {
        // The guard already posted the generic notice before throwing.
        throw new MemoryLeakBlockedError([
          { value: "Niyaz Almufti", kind: "name", high: false },
          { value: "Istanbul", kind: "label", high: false },
        ]);
      },
      onDeliverEmpty: (info: any) => emptyCalls.push(info),
    }),
  );

  assert.equal(result.deliveredAny, true);
  assert.equal(result.dispatchError, undefined);
  assert.deepEqual(emptyCalls, [], "the generic notice is the reply; no second notice");
});

// ── Deliver suppression is behavioural, not just a source string (#392) ─────

test("a status notice is dropped on an agent run and delivered on a command turn", async () => {
  const skipped: any[] = [];
  const sent: string[] = [];
  const payload = { text: "New session started.", isStatusNotice: true };

  const agentRun = await dispatchZulipReply(
    makeParams({
      core: makeCore({ deliverPayload: payload }),
      sendText: async (_to: string, text: string) => {
        sent.push(text);
        return { messageId: "m-1", channelId: "1" };
      },
      onDeliverSkipped: (info: any) => skipped.push(info),
    }),
  );
  assert.equal(agentRun.deliveredAny, false);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].reason, "status notice");
  assert.deepEqual(sent, [], "a runtime status notice must not leak into the room");

  const commandRun = await dispatchZulipReply(
    makeParams({
      core: makeCore({ deliverPayload: payload }),
      isCommandTurn: true,
      sendText: async (_to: string, text: string) => {
        sent.push(text);
        return { messageId: "m-2", channelId: "1" };
      },
      onDeliverSkipped: (info: any) => skipped.push(info),
    }),
  );
  assert.equal(commandRun.deliveredAny, true);
  assert.deepEqual(sent, ["New session started."], "a command answer is a real reply");
});

// ── Failed runs ─────────────────────────────────────────────────────────────

test("dispatch_failed fires when the run errors, so silence is attributable", async () => {
  // Seen in the field as `SessionWorkStartInvalidatedError`: dispatch_turn, then
  // nothing. A failed run must name itself rather than looking like no reply.
  const failures: Array<{ error: string; cancelled: boolean; isCommandTurn: boolean }> = [];
  const emptyCalls: unknown[] = [];
  const result = await dispatchZulipReply(
    makeParams({
      core: makeCore({ dispatchError: new Error("SessionWorkStartInvalidatedError: retry") }),
      onDispatchError: (info: any) => failures.push(info),
      onDeliverEmpty: (info: any) => emptyCalls.push(info),
    }),
  );

  assert.ok(result.dispatchError instanceof Error, "the error is still propagated to the caller");
  assert.equal(failures.length, 1, "a failed run must be audited");
  assert.match(failures[0].error, /SessionWorkStartInvalidatedError/);
  assert.equal(failures[0].cancelled, false);
  assert.equal(failures[0].isCommandTurn, false);
  assert.deepEqual(emptyCalls, [], "an error is not an empty run");
});

test("dispatch_failed marks a cancelled run as cancelled", async () => {
  const failures: Array<{ cancelled: boolean }> = [];
  const controller = new AbortController();
  controller.abort();
  await dispatchZulipReply(
    makeParams({
      core: makeCore({ dispatchError: Object.assign(new Error("aborted"), { name: "AbortError" }) }),
      abortSignal: controller.signal,
      onDispatchError: (info: any) => failures.push(info),
    }),
  );

  assert.equal(failures.length, 1);
  assert.equal(failures[0].cancelled, true);
});

test("dispatch_failed does not fire on a successful run", async () => {
  const failures: unknown[] = [];
  await dispatchZulipReply(
    makeParams({
      core: makeCore({ deliverText: "fine" }),
      onDispatchError: (info: any) => failures.push(info),
    }),
  );
  assert.deepEqual(failures, []);
});

// ── #345: the caller needs the delivery outcome, not just the error ────────

test("the run boundary reports whether anything was delivered", async () => {
  const empty = await dispatchZulipReply(makeParams({}));
  assert.equal(empty.deliveredAny, false, "a silent run is reported as such");
  assert.equal(empty.dispatchError, undefined);
  assert.equal(empty.cancelled, false);

  const delivered = await dispatchZulipReply(
    makeParams({
      core: makeCore({ deliverText: "an answer" }),
      // `deliveredAny` now means a chunk actually landed, so the test has to
      // provide the sender that makes it land (#374).
      sendText: async () => ({ messageId: "m-1", channelId: "1" }),
    }),
  );
  assert.equal(delivered.deliveredAny, true);
});
