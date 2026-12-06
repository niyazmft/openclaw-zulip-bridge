import { test } from "node:test";
import assert from "node:assert";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readSafeLocalFile } from "../src/zulip/fs-utils.js";
import { createBotWorkspace } from "../src/zulip/workspace.js";

test("readSafeLocalFile rejects symlinks", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-symlink-test-"));
  const realFile = path.join(dir, "real.txt");
  const symlinkFile = path.join(dir, "link.txt");

  await fs.writeFile(realFile, "hello");
  await fs.symlink(realFile, symlinkFile);

  try {
    await assert.rejects(
      readSafeLocalFile(symlinkFile),
      /Symlinks are not allowed/,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("readSafeLocalFile allows regular files", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-symlink-test-"));
  const realFile = path.join(dir, "real.txt");

  await fs.writeFile(realFile, "hello world");

  try {
    const buffer = await readSafeLocalFile(realFile);
    assert.strictEqual(buffer.toString(), "hello world");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── #342: the bot workspace refuses to write through a symlink ──────────────
test("the bot workspace refuses to write through a symlinked target", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-ws-symlink-"));
  const outside = path.join(dir, "outside.txt");
  try {
    const workspace = createBotWorkspace(dir);
    await workspace.saveText("real.txt", "ok");
    await fs.symlink(outside, path.join(dir, "workspace", "link.txt"));

    await assert.rejects(
      workspace.saveText("link.txt", "should not land outside"),
      /Symlinks are not allowed in the workspace/,
    );
    await assert.rejects(fs.access(outside), "the symlink target must not be created");
    // Ordinary writes still work alongside the symlink.
    await workspace.saveText("other.txt", "fine");
    assert.equal(await workspace.readText("other.txt"), "fine");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
