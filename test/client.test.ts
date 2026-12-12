import test from "node:test";
import assert from "node:assert/strict";
import {
  clampLongpollTimeoutSecs,
  createZulipClient,
  getZulipEventsWithRetry,
  registerZulipQueue,
  resolveZulipQueueRegistrationKey,
  resolveEventsTimeoutMs,
  zulipRequestWithRetry,
} from "../src/zulip/client.ts";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

test("getZulipEventsWithRetry retries once on 429 and then succeeds", async () => {
  let attempts = 0;
  const client = createZulipClient({
    baseUrl: "https://zulip.example.com",
    email: "bot@example.com",
    apiKey: "secret",
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) {
        return jsonResponse(
          { result: "error", msg: "rate limited" },
          { status: 429, headers: { "content-type": "application/json", "retry-after": "0" } },
        );
      }
      return jsonResponse({ result: "success", events: [{ id: 42, type: "message" }] });
    },
  });

  const payload = await getZulipEventsWithRetry(client, {
    queueId: "queue-1",
    lastEventId: 41,
    timeoutMs: 100,
    retryBaseDelayMs: 1,
  });

  assert.equal(attempts, 2);
  assert.equal(payload.result, "success");
  assert.deepEqual(payload.events?.map((event) => event.id), [42]);
});

// ── Long-poll timeout handling (issue #287) ─────────────────────────────────
// Without an explicit `timeout` the server may answer immediately with a
// heartbeat event, turning the poll loop into a tight re-poll loop: 33k-67k
// requests and tens of MB of logs per day for an idle channel.

test("getZulipEventsWithRetry never sends an unknown `timeout` param", async () => {
  let seenUrl = "";
  const client = createZulipClient({
    baseUrl: "https://zulip.example.com",
    email: "bot@example.com",
    apiKey: "secret",
    fetchImpl: async (url) => {
      seenUrl = String(url);
      return jsonResponse({ result: "success", events: [] });
    },
  });

  await getZulipEventsWithRetry(client, {
    queueId: "queue-1",
    lastEventId: 5,
    timeoutMs: 1000,
    timeoutSecs: 90,
  });

  const url = new URL(seenUrl);
  // Regression guard: `timeout` is not a documented /events parameter; sending
  // it is silently ignored by the server and gave a false sense of protection.
  assert.equal(url.searchParams.get("timeout"), null);
  assert.deepEqual(
    [...url.searchParams.keys()].sort(),
    ["dont_block", "last_event_id", "queue_id"],
  );
  assert.equal(url.searchParams.get("dont_block"), "false");
  assert.equal(url.searchParams.get("last_event_id"), "5");
});

test("resolveEventsTimeoutMs prefers the server window and adds a grace period", () => {
  assert.equal(resolveEventsTimeoutMs({ timeoutSecs: 60 }), 60_000 + 15_000);
  assert.equal(resolveEventsTimeoutMs({ timeoutSecs: 90 }), 90_000 + 15_000);
  // Clamped to Zulip's 90s ceiling.
  assert.equal(resolveEventsTimeoutMs({ timeoutSecs: 100000 }), 90_000 + 15_000);
  // Non-positive/unusable values fall back to the 90s default window.
  assert.equal(resolveEventsTimeoutMs({ timeoutSecs: 0 }), 90_000 + 15_000);
  assert.equal(resolveEventsTimeoutMs({ timeoutSecs: -5 }), 90_000 + 15_000);
  // Explicit millisecond budget is used verbatim when no server window is known.
  assert.equal(resolveEventsTimeoutMs({ timeoutMs: 5000 }), 5000);
  assert.equal(resolveEventsTimeoutMs({}), 90000);
});

test("getZulipEventsWithRetry omits timeout when not requested", async () => {
  let seenUrl = "";
  const client = createZulipClient({
    baseUrl: "https://zulip.example.com",
    email: "bot@example.com",
    apiKey: "secret",
    fetchImpl: async (url) => {
      seenUrl = String(url);
      return jsonResponse({ result: "success", events: [] });
    },
  });

  await getZulipEventsWithRetry(client, {
    queueId: "queue-1",
    lastEventId: 5,
    timeoutMs: 100,
  });

  assert.equal(new URL(seenUrl).searchParams.get("timeout"), null);
});

test("registerZulipQueue returns the server's long-poll timeout", async () => {
  let seenBody = "";
  const client = createZulipClient({
    baseUrl: "https://zulip.example.com",
    email: "bot@example.com",
    apiKey: "secret",
    fetchImpl: async (url, init) => {
      assert.match(String(url), /\/register$/);
      seenBody = String(init?.body ?? "");
      return jsonResponse({
        result: "success",
        queue_id: "queue-42",
        last_event_id: 7,
        event_queue_longpoll_timeout_seconds: 60,
      });
    },
  });

  const queue = await registerZulipQueue(client, { eventTypes: ["message"] });

  assert.equal(queue.queueId, "queue-42");
  assert.equal(queue.lastEventId, 7);
  assert.equal(queue.longpollTimeoutSecs, 60);
  assert.match(seenBody, /event_queue_longpoll_timeout_seconds=90/);
  // Zulip only returns `event_queue_longpoll_timeout_seconds` when the request
  // asks for the `realm` event type, so this must be present.
  assert.match(seenBody, /fetch_event_types=%5B%22realm%22%5D/);
});

test("registerZulipQueue falls back to 90s when the server omits the timeout", async () => {
  const client = createZulipClient({
    baseUrl: "https://zulip.example.com",
    email: "bot@example.com",
    apiKey: "secret",
    fetchImpl: async () => jsonResponse({ result: "success", queue_id: "q", last_event_id: 1 }),
  });

  const queue = await registerZulipQueue(client, {});
  assert.equal(queue.longpollTimeoutSecs, 90);
});

test("registerZulipQueue does not AND multiple configured streams into an impossible narrow", async () => {
  let seenBody = "";
  const client = createZulipClient({
    baseUrl: "https://zulip.example.com",
    email: "bot@example.com",
    apiKey: "***",
    fetchImpl: async (_url, init) => {
      seenBody = String(init?.body ?? "");
      return jsonResponse({ result: "success", queue_id: "q", last_event_id: 1 });
    },
  });

  await registerZulipQueue(client, { streams: ["engineering", "operations"] });

  const body = new URLSearchParams(seenBody);
  assert.equal(body.get("all_public_streams"), "true");
  assert.equal(body.get("narrow"), null);
});

test("resolveZulipQueueRegistrationKey invalidates queues from the old narrow strategy", () => {
  assert.equal(resolveZulipQueueRegistrationKey(["engineering"]), "all-public-post-filter-v1");
  assert.equal(resolveZulipQueueRegistrationKey(["*"]), "all-public-post-filter-v1");
  assert.equal(resolveZulipQueueRegistrationKey([]), "subscribed-post-filter-v1");
});

test("createZulipClient gates plain HTTP behind allowInsecureHttp", () => {
  const base = { email: "bot@example.com", apiKey: "secret" };
  assert.throws(
    () => createZulipClient({ ...base, baseUrl: "http://zulip.lan" }),
    /baseUrl is required/,
  );
  const client = createZulipClient({
    ...base,
    baseUrl: "http://zulip.lan",
    allowInsecureHttp: true,
  });
  assert.equal(client.baseUrl, "http://zulip.lan");
});

test("clampLongpollTimeoutSecs clamps to Zulip's 1..90s window", () => {
  assert.equal(clampLongpollTimeoutSecs(60), 60);
  assert.equal(clampLongpollTimeoutSecs(100000), 90);
  assert.equal(clampLongpollTimeoutSecs(0), 90);
  assert.equal(clampLongpollTimeoutSecs(-5), 90);
  assert.equal(clampLongpollTimeoutSecs(undefined), 90);
  assert.equal(clampLongpollTimeoutSecs("4.9"), 4);
});

// ── #384: retries need a timeout and must stop on abort ────────────────────

test("zulipRequestWithRetry times out a hung connection (#384)", async () => {
  const client = createZulipClient({
    baseUrl: "https://zulip.example.com",
    email: "bot@example.com",
    apiKey: "secret",
    fetchImpl: ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      })) as never,
  });

  const started = Date.now();
  await assert.rejects(
    zulipRequestWithRetry(
      client,
      "/messages",
      { method: "POST" },
      { timeoutMs: 50, maxRetries: 3, baseDelayMs: 1 },
    ),
    (err: Error) => err.name === "AbortError",
  );
  assert.ok(Date.now() - started < 2000, "the timeout must bound the call");
});

test("zulipRequestWithRetry does not retry after an abort (#384)", async () => {
  let calls = 0;
  const controller = new AbortController();
  controller.abort();
  const client = createZulipClient({
    baseUrl: "https://zulip.example.com",
    email: "bot@example.com",
    apiKey: "secret",
    fetchImpl: (async () => {
      calls += 1;
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    }) as never,
  });

  await assert.rejects(
    zulipRequestWithRetry(
      client,
      "/messages",
      { signal: controller.signal },
      { maxRetries: 3, baseDelayMs: 1 },
    ),
    /aborted/,
  );
  assert.equal(calls, 1, "an aborted signal must not be retried");
});
