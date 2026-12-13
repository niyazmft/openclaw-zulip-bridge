import { test, describe } from "node:test";
import assert from "node:assert";
import { downloadZulipUpload } from "../src/zulip/uploads.js";

describe("Zulip Upload Path Traversal", () => {
  test("downloadZulipUpload should sanitize filenames from Content-Disposition", async (t) => {
    const mockUrl = "https://zulip.example.com/user_uploads/1/abc/test.png";
    const mockBaseUrl = "https://zulip.example.com";

    const originalFetch = global.fetch;
    // @ts-ignore
    global.fetch = async () => ({
      ok: true,
      headers: {
        get: (name: string) => {
          if (name.toLowerCase() === "content-type") return "image/png";
          if (name.toLowerCase() === "content-disposition") return 'attachment; filename="../../../../etc/passwd"';
          return null;
        }
      },
      arrayBuffer: async () => new ArrayBuffer(8)
    } as any);

    try {
      const result = await downloadZulipUpload(mockUrl, mockBaseUrl, "auth", 1024);
      assert.strictEqual(result.filename, "passwd", "Filename from Content-Disposition should be sanitized to basename");
    } finally {
      global.fetch = originalFetch;
    }
  });

  test("downloadZulipUpload should handle URL-based filenames correctly", async (t) => {
    // This URL is already "resolved" by the URL constructor in JS,
    // but we want to ensure the final filename extracted is just the basename.
    const mockUrl = "https://zulip.example.com/user_uploads/1/abc/test.png";
    const mockBaseUrl = "https://zulip.example.com";

    const originalFetch = global.fetch;
    // @ts-ignore
    global.fetch = async () => ({
      ok: true,
      headers: {
        get: (name: string) => {
          if (name.toLowerCase() === "content-type") return "image/png";
          return null;
        }
      },
      arrayBuffer: async () => new ArrayBuffer(8)
    } as any);

    try {
      const result = await downloadZulipUpload(mockUrl, mockBaseUrl, "auth", 1024);
      assert.strictEqual(result.filename, "test.png", "Filename from URL should be the basename");
    } finally {
      global.fetch = originalFetch;
    }
  });
});

// ── #341: a redirect is refused, not followed ──────────────────────────────
describe("Zulip upload download redirects", () => {
  test("downloadZulipUpload refuses a 3xx instead of following it", async () => {
    const mockUrl = "https://zulip.example.com/user_uploads/1/abc/test.png";
    const mockBaseUrl = "https://zulip.example.com";
    const originalFetch = global.fetch;
    const seen: Array<{ redirect?: string; hasSignal: boolean }> = [];
    // @ts-ignore
    global.fetch = async (_url: any, init: any) => {
      seen.push({ redirect: init?.redirect, hasSignal: Boolean(init?.signal) });
      return new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
    };
    try {
      await assert.rejects(
        downloadZulipUpload(mockUrl, mockBaseUrl, "auth", 1024),
        /redirects are not followed/,
      );
      assert.equal(seen.length, 1);
      assert.equal(seen[0].redirect, "manual", "the redirect must not be auto-followed");
      assert.equal(seen[0].hasSignal, true, "the request must carry a timeout signal");
    } finally {
      global.fetch = originalFetch;
    }
  });
});

// ── #405: the download cap is enforced while streaming ─────────────────────
describe("Zulip upload download size cap", () => {
  test("downloadZulipUpload stops a chunked body at the cap", async () => {
    const mockUrl = "https://zulip.example.com/user_uploads/1/abc/big.bin";
    const mockBaseUrl = "https://zulip.example.com";
    const originalFetch = global.fetch;
    let emitted = 0;
    // @ts-ignore
    global.fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (let i = 0; i < 4; i += 1) {
              emitted += 8;
              controller.enqueue(new Uint8Array(8));
            }
            controller.close();
          },
        }),
        { headers: { "content-type": "application/octet-stream" } },
      );
    try {
      await assert.rejects(
        downloadZulipUpload(mockUrl, mockBaseUrl, "auth", 16),
        /exceeds max size/,
      );
      assert.ok(emitted >= 24, "the stream was longer than the cap");
    } finally {
      global.fetch = originalFetch;
    }
  });

  test("downloadZulipUpload reads a streamed body under the cap", async () => {
    const mockUrl = "https://zulip.example.com/user_uploads/1/abc/ok.bin";
    const mockBaseUrl = "https://zulip.example.com";
    const originalFetch = global.fetch;
    // @ts-ignore
    global.fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.enqueue(new Uint8Array([4, 5]));
            controller.close();
          },
        }),
        { headers: { "content-type": "application/octet-stream" } },
      );
    try {
      const result = await downloadZulipUpload(mockUrl, mockBaseUrl, "auth", 16);
      assert.deepEqual([...result.buffer], [1, 2, 3, 4, 5]);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
