import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { AuditLogger } from "../src/zulip/audit-logger.ts";

/**
 * Audit rotation is the only bound on the durable log, and its prune filter used
 * to be able to delete the live file. Nothing executed this path (#392).
 */
test("audit rotation keeps the live file and retains at most 3 rotated files (#392)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "zulip-audit-rotate-"));
  const logger = new AuditLogger(dataDir, "default");
  const payload = "x".repeat(1.1 * 1024 * 1024);

  try {
    for (let i = 0; i < 5; i += 1) {
      await logger.log({
        ts: new Date().toISOString(),
        event: "rotation_test",
        accountId: "default",
        seq: i,
        payload,
      });
    }

    const auditDir = path.join(dataDir, "audit");
    const files = await fs.readdir(auditDir);
    const live = "default.audit.log";
    assert.ok(files.includes(live), "the live log must never be pruned");

    const rotated = files.filter((name) => name.startsWith(`${live}.`));
    assert.ok(rotated.length <= 3, `kept ${rotated.length} rotated files, max is 3`);

    const liveContent = await fs.readFile(path.join(auditDir, live), "utf8");
    assert.match(liveContent, /"seq":4/, "the live file holds the newest event");
    assert.ok(!files.some((name) => name === live && rotated.includes(name)));
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
