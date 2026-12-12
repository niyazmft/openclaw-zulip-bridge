import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { topicLockKey, withTopicLock } from "../src/zulip/topic-lock.ts";

async function tmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "zulip-topic-lock-"));
}

test("topicLockKey: stable and distinct per realm/stream/topic (#354)", () => {
  const a = topicLockKey({ realm: "https://zulip.example", streamId: "1", topic: "main" });
  const b = topicLockKey({ realm: "https://zulip.example", streamId: "1", topic: "main" });
  const c = topicLockKey({ realm: "https://zulip.example", streamId: "1", topic: "other" });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[a-f0-9]{40}$/);
});

test("withTopicLock: two runs in one topic serialize (#354)", async () => {
  const dir = await tmpDir();
  const order: string[] = [];
  const run = (name: string, holdMs: number) =>
    withTopicLock({
      dir,
      key: "k",
      run: async () => {
        order.push(`start:${name}`);
        await new Promise((resolve) => setTimeout(resolve, holdMs));
        order.push(`end:${name}`);
      },
    });
  await Promise.all([run("a", 30), run("b", 1)]);
  // The lock guarantees mutual exclusion, not arrival order. Assert each run is
  // contiguous (no interleaving), which is the property that matters.
  assert.equal(order.length, 4);
  for (const name of ["a", "b"]) {
    const start = order.indexOf(`start:${name}`);
    const end = order.indexOf(`end:${name}`);
    assert.equal(end, start + 1, `${name} ran without interleaving`);
  }
});

test("withTopicLock: a bounded wait proceeds without the lock and says so (#354)", async () => {
  const dir = await tmpDir();
  const logs: string[] = [];
  let release!: () => void;
  const held = withTopicLock({
    dir,
    key: "k",
    run: () => new Promise<void>((resolve) => {
      release = resolve;
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 5));

  const started = Date.now();
  const outcome = await withTopicLock({
    dir,
    key: "k",
    waitMs: 50,
    log: (message) => logs.push(message),
    run: async () => "ran-without-lock",
  });
  assert.equal(outcome, "ran-without-lock");
  assert.ok(Date.now() - started < 2000, "the bound is small in the test");
  assert.ok(logs.some((line) => /wait bound/.test(line)));
  release();
  await held;
});

test("withTopicLock: a stale lock is reclaimed (#354)", async () => {
  const dir = await tmpDir();
  const key = "stale";
  const lock = path.join(dir, `${key}.lock`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(lock, "crashed holder");
  const old = new Date(Date.now() - 120_000);
  await fs.utimes(lock, old, old);

  const logs: string[] = [];
  const outcome = await withTopicLock({
    dir,
    key,
    log: (message) => logs.push(message),
    run: async () => "ran",
  });
  assert.equal(outcome, "ran");
  await assert.rejects(fs.stat(lock), /ENOENT/);
  assert.ok(logs.some((line) => /reclaimed/.test(line)));
});

test("withTopicLock: the lock is released after a run, even on error (#354)", async () => {
  const dir = await tmpDir();
  await assert.rejects(
    withTopicLock({
      dir,
      key: "err",
      run: async () => {
        throw new Error("boom");
      },
    }),
    /boom/,
  );
  const outcome = await withTopicLock({ dir, key: "err", run: async () => "next" });
  assert.equal(outcome, "next");
});

test("withTopicLock: a live long run keeps the lock past staleMs (#385)", async () => {
  const dir = await tmpDir();
  const events: string[] = [];
  const first = withTopicLock({
    dir,
    key: "long",
    staleMs: 200,
    waitMs: 3000,
    run: async () => {
      events.push("a:start");
      await new Promise((resolve) => setTimeout(resolve, 600));
      events.push("a:end");
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = withTopicLock({
    dir,
    key: "long",
    staleMs: 200,
    waitMs: 3000,
    run: async () => {
      events.push("b:start");
      events.push("b:end");
    },
  });

  await Promise.all([first, second]);

  assert.deepEqual(
    events,
    ["a:start", "a:end", "b:start", "b:end"],
    "the heartbeat must prevent a live holder from being reclaimed",
  );
});

test("withTopicLock: release does not delete a lock it no longer owns (#385)", async () => {
  const dir = await tmpDir();
  const lock = path.join(dir, "owned.lock");
  let release!: () => void;
  const held = withTopicLock({
    dir,
    key: "owned",
    run: () => new Promise<void>((resolve) => {
      release = resolve;
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  // Simulate a reclaimer replacing the lock while the original holder runs.
  await fs.writeFile(lock, "reclaimer-token");
  release();
  await held;

  assert.equal(await fs.readFile(lock, "utf8"), "reclaimer-token");
});
