import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MemoryLeakBlockedError,
  checkMemoryLeak,
  enforceNoMemoryLeak,
  loadMemoryValues,
  redactMemoryValues,
} from "../src/zulip/memory-guard.ts";
import { resetAuditLoggers } from "../src/zulip/audit-log.ts";
import { clearZulipRuntime, setZulipRuntime } from "../src/runtime.ts";
import {
  MEMORY_LEAK_NOTICE,
  sendMemoryRefusalNotice,
} from "../src/zulip/memory-notice.ts";

const USER_MD = `# User
Name: Niyaz Almufti
Location: Istanbul
Languages: Turkish, Arabic, English
Email: niyaz@example.com
GitHub: @niyazmft
`;

const MEMORY_MD = `# Notes
Preferred editor: Neovim
Home city: Istanbul
`;

function makeDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zulip-memory-guard-"));
  fs.mkdirSync(path.join(dir, "workspace"), { recursive: true });
  fs.writeFileSync(path.join(dir, "workspace", "USER.md"), USER_MD);
  fs.writeFileSync(path.join(dir, "workspace", "MEMORY.md"), MEMORY_MD);
  return dir;
}

function cleanup(dir: string) {
  resetAuditLoggers();
  clearZulipRuntime();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

test("loadMemoryValues extracts distinctive high- and soft-sensitivity values", () => {
  const dir = makeDataDir();
  try {
    const values = loadMemoryValues({ dataDir: dir });
    const kinds = new Set(values.map((value) => value.kind));
    assert.ok(kinds.has("email"));
    assert.ok(kinds.has("handle"));
    assert.ok(kinds.has("name"));
    assert.ok(kinds.has("label"));
    assert.ok(values.some((value) => value.value === "niyaz@example.com" && value.high));
    assert.ok(values.some((value) => value.value === "@niyazmft" && value.high));
  } finally {
    cleanup(dir);
  }
});

test("a high-sensitivity value blocks on its own; one ordinary value does not", () => {
  const dir = makeDataDir();
  try {
    assert.equal(
      checkMemoryLeak({ text: "mail niyaz@example.com", dataDir: dir }).blocked,
      true,
    );
    assert.equal(checkMemoryLeak({ text: "ping @niyazmft", dataDir: dir }).blocked, true);
    assert.equal(
      checkMemoryLeak({ text: "Hi Niyaz", dataDir: dir }).blocked,
      false,
      "a first name alone must not block a greeting",
    );
    assert.equal(
      checkMemoryLeak({ text: "Niyaz Almufti", dataDir: dir }).blocked,
      false,
      "one ordinary value is below the cluster threshold",
    );
  } finally {
    cleanup(dir);
  }
});

test("two or more ordinary memory values block (a memory dump)", () => {
  const dir = makeDataDir();
  try {
    const result = checkMemoryLeak({
      text: "Niyaz Almufti lives in Istanbul and speaks Turkish, Arabic and English.",
      dataDir: dir,
    });
    assert.equal(result.blocked, true);
    assert.ok(result.leaks.length >= 2);
  } finally {
    cleanup(dir);
  }
});

test("DMs, opt-out and missing files leave a send unaffected", () => {
  const dir = makeDataDir();
  try {
    const text = "niyaz@example.com / @niyazmft";
    assert.equal(
      checkMemoryLeak({ text, to: "user:a@example.com", dataDir: dir }).blocked,
      false,
      "DMs are exempt",
    );
    assert.equal(
      checkMemoryLeak({ text, targetKind: "user", dataDir: dir }).blocked,
      false,
    );
    assert.equal(
      checkMemoryLeak({ text, dataDir: dir, enabled: false }).blocked,
      false,
      "blockMemoryLeaks:false opts out",
    );
    assert.equal(
      checkMemoryLeak({ text, dataDir: path.join(dir, "missing") }).blocked,
      false,
      "missing files leave the guard inert",
    );
  } finally {
    cleanup(dir);
  }
});

test("redactMemoryValues removes the value from edits", () => {
  const dir = makeDataDir();
  try {
    const values = loadMemoryValues({ dataDir: dir });
    const { text, redacted } = redactMemoryValues(
      "Niyaz Almufti — niyaz@example.com",
      values,
    );
    assert.ok(redacted >= 1);
    assert.equal(text.includes("niyaz@example.com"), false);
    assert.equal(text.includes("Niyaz Almufti"), false);
    assert.match(text, /\[redacted\]/);
  } finally {
    cleanup(dir);
  }
});

test("enforceNoMemoryLeak requests the generic notice, audits kinds/count only, and throws", async () => {
  const dir = makeDataDir();
  let notified: { stream: string; topic: string } | undefined;

  try {
    setZulipRuntime({
      config: { current: () => ({}) },
      logging: { getChildLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) },
      log: () => {},
      error: () => {},
      paths: { dataDir: dir },
    } as never);
    resetAuditLoggers();

    await assert.rejects(
      enforceNoMemoryLeak({
        text: "Niyaz Almufti, niyaz@example.com, @niyazmft",
        to: "stream:main:general",
        targetKind: "stream",
        stream: "main",
        topic: "general",
        notify: async (stream, topic) => {
          notified = { stream, topic };
        },
        cfg: {},
        accountId: "default",
        dataDir: dir,
        runtime: undefined,
        source: "reply",
      }),
      (err: Error) => {
        assert.ok(err instanceof MemoryLeakBlockedError);
        assert.equal(err.message.includes("niyaz@example.com"), false);
        assert.equal(err.message.includes("Niyaz Almufti"), false);
        return true;
      },
    );

    assert.deepEqual(notified, { stream: "main", topic: "general" });

    const auditPath = path.join(dir, "audit", "default.audit.log");
    let audit = "";
    for (let i = 0; i < 40; i += 1) {
      try {
        audit = fs.readFileSync(auditPath, "utf8");
        if (audit.includes("\n")) break;
      } catch {
        // not written yet
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.match(audit, /memory_leak_blocked/);
    assert.match(audit, /"kinds":/);
    assert.match(audit, /"count":/);
    assert.equal(audit.includes("niyaz@example.com"), false);
    assert.equal(audit.includes("Niyaz Almufti"), false);
  } finally {
    cleanup(dir);
  }
});

test("the refusal notice is generic and carries no memory value", async () => {
  const sent: string[] = [];
  const client = {
    baseUrl: "https://memory.example.com",
    authHeader: "dGVzdDp0ZXN0",
    fetchImpl: async (_url: string, init: { body?: unknown }) => {
      sent.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ result: "success", id: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  } as never;

  await sendMemoryRefusalNotice(client, "main", "general");
  assert.equal(sent.length, 1);
  const notice = decodeURIComponent(sent[0].replace(/\+/g, " "));
  assert.equal(notice.includes(MEMORY_LEAK_NOTICE), true);
  assert.doesNotMatch(notice, /niyaz@example\.com|Niyaz Almufti/);
});
