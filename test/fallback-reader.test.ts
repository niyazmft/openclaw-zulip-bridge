import assert from "node:assert";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, describe, beforeEach, afterEach } from "node:test";
import { readLatestAssistantTexts } from "../src/zulip/fallback-reader.ts";

const AGENT_ID = "main";
const SESSION_KEY = "agent:main:zulip:channel:5:thread:cinemas around";

function mkTrajectoryLine(event: Record<string, unknown>): string {
  return JSON.stringify(event);
}

function artifactsEvent(opts: {
  sessionKey: string;
  assistantTexts: string[];
  ts?: string;
}): string {
  return mkTrajectoryLine({
    type: "trace.artifacts",
    sessionKey: opts.sessionKey,
    ts: opts.ts ?? new Date().toISOString(),
    data: {
      assistantTexts: opts.assistantTexts,
      didSendViaMessagingTool: false,
    },
  });
}

describe("readLatestAssistantTexts", () => {
  let tmpDir: string;
  let sessionsDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-fallback-test-"));
    sessionsDir = path.join(tmpDir, "agents", AGENT_ID, "sessions");
    await fs.mkdir(sessionsDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  test("returns null when sessions dir doesn't exist", async () => {
    const result = await readLatestAssistantTexts({
      dataDir: path.join(tmpDir, "nonexistent"),
      agentId: AGENT_ID,
      sessionKey: SESSION_KEY,
    });
    assert.strictEqual(result, null);
  });

  test("returns null when no trajectory files match", async () => {
    await fs.writeFile(
      path.join(sessionsDir, "abc.trajectory.jsonl"),
      artifactsEvent({ sessionKey: "different-key", assistantTexts: ["hi"] }),
    );
    const result = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: SESSION_KEY,
    });
    assert.strictEqual(result, null);
  });

  test("matches only the exact per-thread session key (#379)", async () => {
    const baseKey = "agent:main:zulip:channel:5";
    const threadKey = `${baseKey}:thread:large asian supermarkets`;
    await fs.writeFile(
      path.join(sessionsDir, "abc.trajectory.jsonl"),
      artifactsEvent({ sessionKey: threadKey, assistantTexts: ["thread reply"] }),
    );
    const exact = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: threadKey,
    });
    assert.deepStrictEqual(exact, ["thread reply"]);

    // The channel-base key must no longer match: that is what let any sibling
    // topic in the same stream supply the reply.
    const base = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: baseKey,
    });
    assert.strictEqual(base, null, "a channel-base key must not match every sibling thread");
  });

  test("does not deliver a sibling topic's assistant text (#379)", async () => {
    const baseKey = "agent:main:zulip:channel:5";
    const keyA = `${baseKey}:thread:alpha`;
    const keyB = `${baseKey}:thread:beta`;
    await fs.writeFile(
      path.join(sessionsDir, "abc.trajectory.jsonl"),
      [
        artifactsEvent({ sessionKey: keyA, assistantTexts: ["alpha answer"], ts: "2026-12-12T10:00:00.000Z" }),
        artifactsEvent({ sessionKey: keyB, assistantTexts: ["beta answer"], ts: "2026-12-12T10:01:00.000Z" }),
      ].join("\n"),
    );
    // The pre-change caller passed the channel-base key; the old prefix matcher
    // returned alpha here. It must now return nothing.
    const baseResult = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: baseKey,
    });
    assert.strictEqual(baseResult, null);

    // The exact key still resolves its own artifact.
    const exactResult = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: keyA,
    });
    assert.deepStrictEqual(exactResult, ["alpha answer"]);
  });

  test("returns the newest matching artifact across files, not the first in readdir order", async () => {
    const older = artifactsEvent({
      sessionKey: SESSION_KEY,
      assistantTexts: ["older"],
      ts: "2026-12-12T10:00:00.000Z",
    });
    const newer = artifactsEvent({
      sessionKey: SESSION_KEY,
      assistantTexts: ["newer"],
      ts: "2026-12-12T10:05:00.000Z",
    });
    // Deliberately write the newer text into a file whose name sorts last.
    await fs.writeFile(path.join(sessionsDir, "zzz-new.trajectory.jsonl"), newer);
    await fs.writeFile(path.join(sessionsDir, "aaa-old.trajectory.jsonl"), older);
    const result = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: SESSION_KEY,
      // Pin readdir order so the pre-change first-match implementation returns
      // the older artifact deterministically on every filesystem.
      fsImpl: {
        readdir: async () => ["aaa-old.trajectory.jsonl", "zzz-new.trajectory.jsonl"],
        stat: fs.stat,
        readFile: fs.readFile,
      } as any,
    });
    assert.deepStrictEqual(result, ["newer"]);
  });

  test("does NOT match a different base prefix that just happens to start similarly", async () => {
    const baseKey = "agent:main:zulip:channel:5";
    // Same prefix-but-different scope (numerical extension)
    const otherKey = "agent:main:zulip:channel:55:thread:other";
    await fs.writeFile(
      path.join(sessionsDir, "abc.trajectory.jsonl"),
      artifactsEvent({ sessionKey: otherKey, assistantTexts: ["wrong scope"] }),
    );
    const result = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: baseKey,
    });
    assert.strictEqual(result, null);
  });

  test("returns assistantTexts for matching session", async () => {
    const lines = [
      mkTrajectoryLine({ type: "session.started", sessionKey: SESSION_KEY }),
      artifactsEvent({
        sessionKey: SESSION_KEY,
        assistantTexts: ["Hello world", "Second message"],
      }),
      mkTrajectoryLine({ type: "session.ended", sessionKey: SESSION_KEY }),
    ];
    await fs.writeFile(
      path.join(sessionsDir, "abc.trajectory.jsonl"),
      lines.join("\n"),
    );
    const result = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: SESSION_KEY,
    });
    assert.deepStrictEqual(result, ["Hello world", "Second message"]);
  });

  test("ignores trajectory files older than maxAgeMs is DEPRECATED — scans all files", async () => {
    const filePath = path.join(sessionsDir, "old.trajectory.jsonl");
    await fs.writeFile(
      filePath,
      artifactsEvent({ sessionKey: SESSION_KEY, assistantTexts: ["stale"] }),
    );
    // Backdate the file.
    const oldTime = new Date(Date.now() - 10 * 60_000);
    await fs.utimes(filePath, oldTime, oldTime);
    // Without startTime we now scan all files, so the text is found.
    const result = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: SESSION_KEY,
      maxAgeMs: 30_000,
    });
    assert.deepStrictEqual(result, ["stale"]);
  });

  test("prefers the most recently modified matching file", async () => {
    const oldPath = path.join(sessionsDir, "old.trajectory.jsonl");
    const newPath = path.join(sessionsDir, "new.trajectory.jsonl");
    await fs.writeFile(
      oldPath,
      artifactsEvent({ sessionKey: SESSION_KEY, assistantTexts: ["old"] }),
    );
    // Sleep briefly so mtimes differ.
    await new Promise((r) => setTimeout(r, 10));
    await fs.writeFile(
      newPath,
      artifactsEvent({ sessionKey: SESSION_KEY, assistantTexts: ["new"] }),
    );
    const result = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: SESSION_KEY,
    });
    assert.deepStrictEqual(result, ["new"]);
  });

  test("skips stale events when startTime is provided", async () => {
    const now = Date.now();
    const staleEvent = artifactsEvent({
      sessionKey: SESSION_KEY,
      assistantTexts: ["stale reply"],
      ts: new Date(now - 60_000).toISOString(),
    });
    const freshEvent = artifactsEvent({
      sessionKey: SESSION_KEY,
      assistantTexts: ["fresh reply"],
      ts: new Date(now).toISOString(),
    });
    await fs.writeFile(
      path.join(sessionsDir, "abc.trajectory.jsonl"),
      [staleEvent, freshEvent].join("\n"),
    );
    const result = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: SESSION_KEY,
      startTime: new Date(now - 30_000).toISOString(),
    });
    assert.deepStrictEqual(result, ["fresh reply"]);
  });

  test("returns null when all matching events are before startTime", async () => {
    const now = Date.now();
    const staleEvent = artifactsEvent({
      sessionKey: SESSION_KEY,
      assistantTexts: ["stale reply"],
      ts: new Date(now - 60_000).toISOString(),
    });
    await fs.writeFile(
      path.join(sessionsDir, "abc.trajectory.jsonl"),
      staleEvent,
    );
    const result = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: SESSION_KEY,
      startTime: new Date(now - 30_000).toISOString(),
    });
    assert.strictEqual(result, null);
  });

  test("startTime allows matching events in older files", async () => {
    // File modified 10 minutes ago — but we now scan all files regardless of mtime.
    const now = Date.now();
    const filePath = path.join(sessionsDir, "old.trajectory.jsonl");
    await fs.writeFile(
      filePath,
      artifactsEvent({
        sessionKey: SESSION_KEY,
        assistantTexts: ["found via startTime"],
        ts: new Date(now - 30_000).toISOString(),
      }),
    );
    const oldTime = new Date(now - 10 * 60_000);
    await fs.utimes(filePath, oldTime, oldTime);

    // Without startTime we scan all files and find the match.
    const resultNoStart = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: SESSION_KEY,
      maxAgeMs: 60_000,
    });
    assert.deepStrictEqual(resultNoStart, ["found via startTime"]);

    // With startTime the event still matches.
    const resultWithStart = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: SESSION_KEY,
      maxAgeMs: 60_000,
      startTime: new Date(now - 60_000).toISOString(),
    });
    assert.deepStrictEqual(resultWithStart, ["found via startTime"]);
  });

  test("filters out non-string and empty entries", async () => {
    await fs.writeFile(
      path.join(sessionsDir, "abc.trajectory.jsonl"),
      mkTrajectoryLine({
        type: "trace.artifacts",
        sessionKey: SESSION_KEY,
        data: { assistantTexts: ["good", "", null, 42, "alsogood"] },
      }),
    );
    const result = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: SESSION_KEY,
    });
    assert.deepStrictEqual(result, ["good", "alsogood"]);
  });

  test("skips malformed JSON lines without failing", async () => {
    const lines = [
      "{not valid json",
      artifactsEvent({ sessionKey: SESSION_KEY, assistantTexts: ["ok"] }),
    ];
    await fs.writeFile(
      path.join(sessionsDir, "abc.trajectory.jsonl"),
      lines.join("\n"),
    );
    const result = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: SESSION_KEY,
    });
    assert.deepStrictEqual(result, ["ok"]);
  });
});

// ── #348: one runaway trajectory must not be slurped into memory ──────────
test("readLatestAssistantTexts skips a trajectory larger than the size guard", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-fallback-big-"));
  const sessionsDir = path.join(tmpDir, "agents", AGENT_ID, "sessions");
  await fs.mkdir(sessionsDir, { recursive: true });
  const file = path.join(sessionsDir, "big.trajectory.jsonl");
  await fs.writeFile(file, artifactsEvent({ sessionKey: SESSION_KEY, assistantTexts: ["x"] }));
  // Sparse file: the reader stats before reading, so content does not matter.
  await fs.truncate(file, 11 * 1024 * 1024);
  try {
    const result = await readLatestAssistantTexts({
      dataDir: tmpDir,
      agentId: AGENT_ID,
      sessionKey: SESSION_KEY,
    });
    assert.equal(result, null, "an oversized trajectory is skipped, not parsed");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
