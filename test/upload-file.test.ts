import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { uploadZulipFile, type ZulipClient } from "../src/zulip/client.js";
import { handleUploadFileAction } from "../src/actions-upload.js";
import {
  collectSendAttachmentSources,
  resolveAttachmentUrls,
} from "../src/actions-send.js";
import { setZulipRuntime } from "../src/runtime.js";
import { resetAuditLoggers } from "../src/zulip/audit-log.js";

function fakeClient(): { client: ZulipClient; calls: string[] } {
  const calls: string[] = [];
  const jsonResponse = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const client: ZulipClient = {
    baseUrl: "https://zulip.example.com",
    authHeader: "dGVzdDp0ZXN0",
    fetchImpl: (async (url: any) => {
      calls.push("fetch");
      const path = typeof url === "string" ? url : String(url);
      if (path.includes("/user_uploads")) {
        return jsonResponse({ result: "success", uri: "/user_uploads/abc/file.png" });
      }
      return jsonResponse({ result: "success", id: 1 });
    }) as typeof fetch,
    request: (async () => {
      calls.push("request");
      return { result: "success", id: 1, uri: "/user_uploads/abc/file.png" };
    }) as ZulipClient["request"],
  };
  return { client, calls };
}

// ── uploadZulipFile path allowlist ──────────────────────────────────────────

async function setMinimalRuntime() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-upload-rt-"));
  setZulipRuntime({ paths: { dataDir: dir } } as any);
  return dir;
}

test("uploadZulipFile rejects paths outside tmpdir/dataDir", async () => {
  await setMinimalRuntime();
  const { client } = fakeClient();
  // `passwd` is also a sensitive basename, and #338 runs the name denylist
  // before the root allowlist, so this may refuse for either reason.
  await assert.rejects(
    uploadZulipFile(client, "/etc/passwd"),
    /Refusing to upload (sensitive path|file from unauthorized path)/,
  );
});

test("uploadZulipFile rejects path traversal into system files", async () => {
  await setMinimalRuntime();
  const { client } = fakeClient();
  await assert.rejects(
    uploadZulipFile(client, "/tmp/../etc/passwd"),
    /Refusing to upload (sensitive path|file from unauthorized path)/,
  );
});

test("uploadZulipFile resolves relative paths against the agent workspace", async () => {
  const dataDir = await setMinimalRuntime();
  const { client } = fakeClient();
  // The agent's write tool saves into ~/.openclaw/workspace; the agent may
  // pass just the bare filename when attaching.
  const wsDir = path.join(dataDir, "workspace");
  await fs.mkdir(wsDir, { recursive: true });
  await fs.writeFile(path.join(wsDir, "haiku.txt"), "silent autumn rain", "utf8");
  try {
    const { url } = await uploadZulipFile(client, "haiku.txt");
    assert.match(url, /^https:\/\/zulip\.example\.com\/user_uploads\//);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("uploadZulipFile still refuses relative traversal outside the sandbox", async () => {
  await setMinimalRuntime();
  const { client } = fakeClient();
  await assert.rejects(
    uploadZulipFile(client, "../../etc/passwd"),
    /Refusing to upload|ENOENT|no such file/i,
  );
});

test("uploadZulipFile accepts a temp file and returns a base-relative URL", async () => {
  await setMinimalRuntime();
  const { client, calls } = fakeClient();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-upload-test-"));
  const filePath = path.join(dir, "report.txt");
  await fs.writeFile(filePath, "hello upload", "utf8");
  try {
    const { url } = await uploadZulipFile(client, filePath);
    assert.match(url, /^https:\/\/zulip\.example\.com\/user_uploads\//);
    assert.equal(calls.filter((c) => c === "fetch").length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── handleUploadFileAction (core `upload-file` action) ─────────────────────

function mockRuntimeFor(dataDir: string) {
  return {
    paths: { dataDir },
    config: {
      current: () => ({
        channels: {
          zulip: {
            accounts: {
              default: {
                url: "https://zulip.example.com",
                email: "bot@example.com",
                apiKey: "secret",
              },
            },
          },
        },
      }),
    },
    logging: {
      getChildLogger: () => ({ info: () => {}, error: () => {} }),
    },
    channel: {
      text: {
        resolveMarkdownTableMode: () => "none" as const,
        convertMarkdownTables: (m: string) => m,
        resolveChunkMode: () => "length" as const,
        chunkMarkdownTextWithMode: (t: string) => [t],
        resolveTextChunkLimit: () => 4000,
      },
      media: {},
      activity: { record: () => {} },
    },
  };
}

test("handleUploadFileAction stages, uploads, and sends the Zulip-hosted URL", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-upload-act-"));
  setZulipRuntime(mockRuntimeFor(dataDir) as any);

  // Global fetch mock backs sendMessageZulip's own client (send step).
  const fetchCalls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls.push("fetch");
    return new Response(
      JSON.stringify({ result: "success", id: 42 }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const { client, calls } = fakeClient();
    const result = (await handleUploadFileAction(client, {
      to: "stream:general",
      buffer: Buffer.from("file body").toString("base64"),
      filename: "report.txt",
      caption: "see attachment",
    })) as { success: boolean; messageId: string; url: string };

    assert.equal(result.success, true);
    assert.equal(result.messageId, "42");
    assert.match(result.url, /^https:\/\/zulip\.example\.com\/user_uploads\//);
    // Upload went through the client's fetch; the send went through global fetch.
    assert.ok(calls.some((c) => c === "fetch"));
    assert.ok(fetchCalls.length > 0);

    // Staged file is cleaned up after upload.
    const staged = path.join(dataDir, "workspace", "report.txt");
    await assert.rejects(fs.access(staged));
  } finally {
    globalThis.fetch = realFetch;
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("handleUploadFileAction sanitizes traversal filenames", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-upload-trav-"));
  setZulipRuntime(mockRuntimeFor(dataDir) as any);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ result: "success", id: 7 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

  try {
    const { client } = fakeClient();
    const result = (await handleUploadFileAction(client, {
      to: "stream:general",
      buffer: Buffer.from("x").toString("base64"),
      filename: "../../etc/evil.txt",
    })) as { success: boolean; url: string };
    assert.equal(result.success, true);
    // Nothing escaped the workspace.
    const escaped = path.resolve("/etc", "evil.txt");
    await assert.rejects(fs.access(escaped));
  } finally {
    globalThis.fetch = realFetch;
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("handleUploadFileAction requires a file source", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-upload-empty-"));
  setZulipRuntime(mockRuntimeFor(dataDir) as any);
  try {
    const { client } = fakeClient();
    await assert.rejects(
      handleUploadFileAction(client, { to: "stream:general" }),
      /requires a file source/,
    );
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

// ── send-with-attachments (#268) ─────────────────────────────────────────

test("collectSendAttachmentSources gathers top-level and structured sources", () => {
  const sources = collectSendAttachmentSources({
    mediaUrl: "/tmp/a.png",
    media: "/tmp/b.pdf",
    mediaUrls: ["/tmp/c.bin", "https://example.com/d.png", "/tmp/a.png"],
    attachments: [
      { media: "/etc/passwd", name: "passwd", type: "file" },
      { name: "no-media" },
      "not-an-object",
    ],
  });
  assert.deepEqual(sources, [
    "/tmp/a.png",
    "/tmp/b.pdf",
    "/tmp/c.bin",
    "https://example.com/d.png",
    "/etc/passwd",
  ]);
});

test("collectSendAttachmentSources returns empty for plain text sends", () => {
  assert.deepEqual(collectSendAttachmentSources({ to: "stream:general", message: "hi" }), []);
});

test("resolveAttachmentUrls passes http(s) through and uploads sandboxed locals", async () => {
  await setMinimalRuntime();
  const { client } = fakeClient();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-att-"));
  const filePath = path.join(dir, "colors.csv");
  await fs.writeFile(filePath, "color,hex\n", "utf8");
  try {
    const urls = await resolveAttachmentUrls(client, [
      "https://example.com/x.png",
      filePath,
    ]);
    assert.deepEqual(urls, [
      "https://example.com/x.png",
      "https://zulip.example.com/user_uploads/abc/file.png",
    ]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("resolveAttachmentUrls refuses sandbox-external paths and skips them", async () => {
  await setMinimalRuntime();
  const { client } = fakeClient();
  const urls = await resolveAttachmentUrls(client, ["/etc/passwd"]);
  assert.deepEqual(urls, []);
});

// ── Source regression tests ────────────────────────────────────────────────

test("actions source: upload-file is registered and routed (#268)", async () => {
  const fsmod = await import("node:fs/promises");
  const src = await fsmod.readFile(
    path.resolve(process.cwd(), "src/actions.ts"),
    "utf8",
  );
  assert.equal(src.includes('"upload-file"'), true);
  assert.equal(src.includes("handleUploadFileAction"), true);
});

test("send source: local mediaUrl attempts sandboxed upload instead of silent drop (#268)", async () => {
  const fsmod = await import("node:fs/promises");
  const src = await fsmod.readFile(
    path.resolve(process.cwd(), "src/zulip/send.ts"),
    "utf8",
  );
  assert.equal(src.includes("rejected local mediaUrl"), true);
  assert.equal(src.includes("uploadZulipFile(client, localPath"), true);
  assert.equal(src.includes("maxBytes"), true, "the local path honours mediaMaxMb (#377)");
  // Keep file:// handling present.
  assert.equal(src.includes("fileURLToPath(mediaUrl)"), true);
});
// ── uploadZulipFile sensitive-path denylist (config/credential exfiltration) ─

test("uploadZulipFile refuses to exfiltrate gateway config and credentials", async () => {
  const dataDir = await setMinimalRuntime();
  const { client } = fakeClient();
  const forbidden = [
    "openclaw.json",
    "credentials/zulip-default-allowFrom.json",
    "audit/default.audit.log",
    "agents/main/sessions/session.json",
    ".env",
  ];
  try {
    for (const rel of forbidden) {
      await assert.rejects(
        uploadZulipFile(client, path.join(dataDir, rel)),
        /Refusing to upload sensitive path/,
        "expected " + rel + " to be refused",
      );
    }
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("uploadZulipFile still allows a non-sensitive data-dir file", async () => {
  const dataDir = await setMinimalRuntime();
  const { client } = fakeClient();
  const file = path.join(dataDir, "media", "note.txt");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "hello", "utf8");
  try {
    const { url } = await uploadZulipFile(client, file);
    assert.match(url, /user_uploads/);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

// ── #338: the name denylist applies in every allowed root, not just dataDir ──

test("uploadZulipFile applies the name denylist outside the data dir", async () => {
  await setMinimalRuntime();
  const { client } = fakeClient();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-338-"));
  const names = [
    ".env",
    ".env.local",
    "host-tokens.txt",
    "openclaw.json",
    "zulip_dedupe_default.json",
    "zulip_queue_default.json",
    "zulip_traces_default.json",
    "session.audit.log",
    "db-password.txt",
    "provider_api_key.txt",
  ];
  try {
    for (const name of names) {
      const file = path.join(dir, name);
      await fs.writeFile(file, "value");
      await assert.rejects(
        uploadZulipFile(client, file),
        /Refusing to upload sensitive path/,
        `${name} must be refused from the tmpdir, not only from dataDir`,
      );
    }
    // An ordinary file in the same root is still accepted.
    const photo = path.join(dir, "photo.png");
    await fs.writeFile(photo, "png");
    const { url } = await uploadZulipFile(client, photo);
    assert.match(url, /user_uploads/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── #339: a host-resolved buffer cannot launder a refused path ─────────────

test("handleUploadFileAction validates the media path and ignores the buffer", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-339-"));
  setZulipRuntime(mockRuntimeFor(dataDir) as any);
  const realFetch = globalThis.fetch;
  let sendCalls = 0;
  globalThis.fetch = (async () => {
    sendCalls += 1;
    return new Response(JSON.stringify({ result: "success", id: 7 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-339-media-"));
  const sensitive = path.join(dir, "notes.txt"); // ordinary name...
  const good = path.join(dir, "photo.png");
  try {
    // ...but sensitive by content name when it is the *path* we must check.
    const secretPath = path.join(dir, "host-token.txt");
    await fs.writeFile(secretPath, "token");
    await fs.writeFile(good, "good");

    const { client, calls } = fakeClient();
    // A benign buffer must not make a refused path uploadable.
    await assert.rejects(
      handleUploadFileAction(
        client,
        {
          to: "stream:general",
          media: secretPath,
          filename: "photo.png",
          buffer: Buffer.from("benign").toString("base64"),
        },
        "default",
      ),
      /Refusing to upload sensitive path/,
    );
    assert.equal(sendCalls, 0, "nothing may be sent when the named path is refused");

    // A local media path is uploaded directly (the buffer is not trusted).
    const result = (await handleUploadFileAction(
      client,
      {
        to: "stream:general",
        media: good,
        filename: "photo.png",
        buffer: Buffer.from("different bytes").toString("base64"),
      },
      "default",
    )) as { url: string; success: boolean };
    assert.equal(result.success, true);
    assert.match(result.url, /^https:\/\/zulip\.example\.com\/user_uploads\//);
    assert.ok(calls.some((c) => c === "fetch"), "the named path was uploaded");
  } finally {
    globalThis.fetch = realFetch;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("handleUploadFileAction refuses a remote URL on an internal host", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-339-ssrf-"));
  setZulipRuntime(mockRuntimeFor(dataDir) as any);
  try {
    const { client } = fakeClient();
    await assert.rejects(
      handleUploadFileAction(
        client,
        {
          to: "stream:general",
          media: "http://169.254.169.254/latest/meta-data/",
          buffer: Buffer.from("x").toString("base64"),
        },
        "default",
      ),
      /internal host/,
    );
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

// ── #340: refusals are audited as media_upload_blocked ─────────────────────

async function readAuditFile(dataDir: string, accountId = "default"): Promise<string> {
  const file = path.join(dataDir, "audit", `${accountId}.audit.log`);
  for (let i = 0; i < 40; i += 1) {
    try {
      return await fs.readFile(file, "utf8");
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  return "";
}

test("a refused attachment is audited with a masked name and a reason", async () => {
  const dataDir = await setMinimalRuntime();
  resetAuditLoggers();
  const { client } = fakeClient();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-340-"));
  const sensitive = path.join(dir, ".env");
  const good = path.join(dir, "photo.png");
  try {
    await fs.writeFile(sensitive, "TOKEN");
    await fs.writeFile(good, "png");

    const urls = await resolveAttachmentUrls(client, [sensitive], { accountId: "default" });
    assert.deepEqual(urls, []);
    const log = await readAuditFile(dataDir);
    assert.match(log, /media_upload_blocked/);
    assert.match(log, /"reason":"sensitive-path"/);
    assert.match(log, /"source":"channel-action"/);
    assert.equal(log.includes(dir), false, "the full path must not be recorded");

    // An ordinary attachment produces no refusal event.
    resetAuditLoggers();
    await fs.rm(path.join(dataDir, "audit"), { recursive: true, force: true });
    await resolveAttachmentUrls(client, [good], { accountId: "default" });
    const after = await readAuditFile(dataDir);
    assert.equal(after.includes("media_upload_blocked"), false);
  } finally {
    resetAuditLoggers();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
