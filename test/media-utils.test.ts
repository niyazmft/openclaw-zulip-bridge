import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_CONCURRENCY,
  downloadAttachments,
} from "../src/zulip/media-utils.ts";

// #348: a message with many links used to start one download per link, each
// buffering up to mediaMaxBytes. The fan-out is now capped in both dimensions.

const BASE = "https://zulip.example.com";

function core() {
  return {
    paths: { dataDir: "/tmp" },
    error: () => {},
    channel: {
      media: {
        saveMediaBuffer: async () => ({ path: "/tmp/saved.bin", contentType: "image/png" }),
      },
    },
  } as never;
}

test("attachment fan-out is capped in count and concurrency", async () => {
  const realFetch = globalThis.fetch;
  let active = 0;
  let peak = 0;
  let total = 0;
  globalThis.fetch = (async () => {
    active += 1;
    peak = Math.max(peak, active);
    total += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return new Response("png", {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  }) as never;

  try {
    const urls = Array.from(
      { length: MAX_ATTACHMENTS_PER_MESSAGE + 2 },
      (_, i) => `${BASE}/user_uploads/1/abc/file-${i}.png`,
    );
    const result = await downloadAttachments({
      core: core(),
      uploadUrls: urls,
      baseUrl: BASE,
      authHeader: "dGVzdDp0ZXN0",
      mediaMaxBytes: 1024,
      accountId: "default",
      messageId: "1",
    });
    assert.equal(total, MAX_ATTACHMENTS_PER_MESSAGE, "extras are dropped, not fetched");
    assert.ok(peak <= MAX_ATTACHMENT_CONCURRENCY, `peak concurrency ${peak} exceeded the cap`);
    assert.equal(result.mediaPaths.length, MAX_ATTACHMENTS_PER_MESSAGE);
  } finally {
    globalThis.fetch = realFetch;
  }
});
