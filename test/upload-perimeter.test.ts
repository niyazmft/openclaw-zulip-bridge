import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { uploadZulipFile, type ZulipClient } from "../src/zulip/client.ts";
import { clearZulipRuntime, setZulipRuntime } from "../src/runtime.ts";

/**
 * Regression coverage for #377: the upload perimeter.
 * - config backup names were not in the exact-name denylist;
 * - O_NOFOLLOW only refused a symlink at the final component;
 * - a local path was read whole with no mediaMaxMb cap.
 */

function installDataDir(dataDir: string) {
  setZulipRuntime({
    config: { current: () => ({}) },
    logging: { getChildLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) },
    log: () => {},
    error: () => {},
    paths: { dataDir },
  } as never);
}

function fakeClient(): ZulipClient {
  return {
    baseUrl: "https://upload.example.com",
    authHeader: "",
    fetchImpl: async () =>
      new Response(JSON.stringify({ result: "success", uri: "/user_uploads/file" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  } as never;
}

test("a config backup name is refused (#377)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-upload-backup-"));
  try {
    installDataDir(dataDir);
    const file = path.join(dataDir, "openclaw.json.bak");
    await fs.writeFile(file, "credential-bearing backup");

    await assert.rejects(uploadZulipFile(fakeClient(), file), /sensitive path/i);
  } finally {
    clearZulipRuntime();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("an intermediate symlink into credentials/ is refused (#377)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-upload-cred-"));
  const link = path.join(os.tmpdir(), `zulip-upload-link-${process.pid}-${Date.now()}`);
  try {
    installDataDir(dataDir);
    await fs.mkdir(path.join(dataDir, "credentials"));
    await fs.writeFile(
      path.join(dataDir, "credentials", "zulip-default-allowFrom.json"),
      "[]",
    );
    await fs.symlink(path.join(dataDir, "credentials"), link);

    await assert.rejects(
      uploadZulipFile(fakeClient(), path.join(link, "zulip-default-allowFrom.json")),
      /sensitive path/i,
    );
  } finally {
    clearZulipRuntime();
    await fs.rm(link, { force: true });
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("an intermediate symlink outside the allowed roots is refused (#377)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-upload-out-"));
  const outside = await fs.mkdtemp(path.join(os.homedir(), ".zulip-upload-test-"));
  const link = path.join(os.tmpdir(), `zulip-upload-escape-${process.pid}-${Date.now()}`);
  try {
    installDataDir(dataDir);
    await fs.writeFile(path.join(outside, "private.txt"), "not allowed");
    await fs.symlink(outside, link);

    await assert.rejects(
      uploadZulipFile(fakeClient(), path.join(link, "private.txt")),
      /unauthorized path/i,
    );
  } finally {
    clearZulipRuntime();
    await fs.rm(link, { force: true });
    await fs.rm(outside, { recursive: true, force: true });
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("a local file over the media cap is refused before it is read (#377)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-upload-size-"));
  const file = path.join(dataDir, "large.bin");
  try {
    installDataDir(dataDir);
    await fs.writeFile(file, "0123456789");

    await assert.rejects(
      uploadZulipFile(fakeClient(), file, { maxBytes: 5 }),
      (err: Error & { reason?: string }) => {
        assert.match(err.message, /too large/i);
        assert.equal(err.reason, "too-large");
        return true;
      },
    );
  } finally {
    clearZulipRuntime();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("a regular file within the roots and the cap still uploads (#377)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-upload-ok-"));
  const file = path.join(dataDir, "ok.txt");
  try {
    installDataDir(dataDir);
    await fs.writeFile(file, "hello");

    const result = await uploadZulipFile(fakeClient(), file, { maxBytes: 1024 });
    assert.equal(result.url, "https://upload.example.com/user_uploads/file");
  } finally {
    clearZulipRuntime();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
